/**
 * Standalone SQLite metadata cache and search engine for CS2 `.dem` replays.
 * Zero external dependencies — uses built-in `node:sqlite` (`DatabaseSync`).
 * Zero imports from `src/runtime/` to avoid circular dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getMapMeta } from './map-data.js';
import { detectHighlights } from './highlights.js';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS demo_metadata_cache (
  path_key TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  mtime_ms REAL NOT NULL,
  file_name TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'workspace',
  map_name TEXT NOT NULL DEFAULT '',
  map_display_name TEXT NOT NULL DEFAULT '',
  tickrate REAL NOT NULL DEFAULT 64,
  total_rounds INTEGER NOT NULL DEFAULT 0,
  ct_score INTEGER NOT NULL DEFAULT 0,
  t_score INTEGER NOT NULL DEFAULT 0,
  total_kills INTEGER NOT NULL DEFAULT 0,
  duration_sec REAL NOT NULL DEFAULT 0,
  played_at_iso TEXT NOT NULL DEFAULT '',
  players_json TEXT NOT NULL DEFAULT '[]',
  highlight_tags_json TEXT NOT NULL DEFAULT '[]',
  economy_json TEXT NOT NULL DEFAULT '{}',
  search_text TEXT NOT NULL DEFAULT '',
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_demo_metadata_map ON demo_metadata_cache(map_name);
`;

const TAG_ALIASES = Object.freeze({
  WB: 'WALLBANG',
  NS: 'NOSCOPE',
  SMOKE: 'THRU_SMOKE',
  THRUSMOKE: 'THRU_SMOKE',
  THROUGH_SMOKE: 'THRU_SMOKE',
  FLASH: 'BLIND',
  FLASHED: 'BLIND',
  JUMP: 'AIRBORNE',
  AIR: 'AIRBORNE',
  OPENING: 'ENTRY',
  FIRST_KILL: 'ENTRY',
  CLUTCH_DEFUSE: 'DEFUSE',
});

/**
 * Normalize a filesystem path into a platform-appropriate cache primary key.
 * @param {string} filePath
 * @returns {string}
 */
function toPathKey(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Safely parse JSON with a fallback value.
 * @template T
 * @param {unknown} raw
 * @param {T} fallback
 * @returns {T}
 */
function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Normalize a highlight tag filter token.
 * @param {unknown} rawTag
 * @returns {string}
 */
function normalizeTag(rawTag) {
  const key = String(rawTag || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!key) return '';
  return TAG_ALIASES[key] || key;
}

/**
 * Convert a finite value to a rounded number.
 * @param {unknown} value
 * @param {number} [fallback=0]
 * @returns {number}
 */
function toFinite(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Compact player list from a parsed demo summary for cache storage and search.
 * @param {unknown} players
 * @returns {Array<{ steamId: string, name: string, team: string, kills: number, deaths: number, assists: number, adr: number, hsPercent: number, mvps: number }>}
 */
function compactPlayers(players) {
  if (!Array.isArray(players)) return [];
  return [...players]
    .filter((p) => p && typeof p === 'object')
    .sort((a, b) => (toFinite(b.kills) - toFinite(a.kills)) || (toFinite(b.damage) - toFinite(a.damage)))
    .map((p) => ({
      steamId: String(p.steamId || p.steamid || ''),
      name: String(p.name || ''),
      team: String(p.team || ''),
      kills: Math.round(toFinite(p.kills)),
      deaths: Math.round(toFinite(p.deaths)),
      assists: Math.round(toFinite(p.assists)),
      adr: Math.round(toFinite(p.adr) * 10) / 10,
      hsPercent: Math.round(toFinite(p.hsPercent) * 10) / 10,
      mvps: Math.round(toFinite(p.mvps)),
    }));
}

/**
 * Extract highlight tags and compact top highlight entries from a parsed summary
 * or caller-supplied `highlights` result.
 * @param {object} parsedSummary
 * @param {unknown} explicitHighlights
 * @returns {{ tags: string[], topHighlights: Array<{ id: string, roundNum: number, playerName: string, playerSteamId: string, killCount: number, score: number, tags: string[], title: string }> }}
 */
function extractHighlightsMeta(parsedSummary, explicitHighlights) {
  let clips = [];
  if (Array.isArray(explicitHighlights)) {
    clips = explicitHighlights;
  } else if (explicitHighlights && typeof explicitHighlights === 'object' && Array.isArray(explicitHighlights.clips)) {
    clips = explicitHighlights.clips;
  } else if (Array.isArray(parsedSummary?.highlights)) {
    clips = parsedSummary.highlights;
  } else if (
    parsedSummary
    && Array.isArray(parsedSummary.rounds)
    && Array.isArray(parsedSummary.kills)
    && parsedSummary.rounds.length > 0
  ) {
    try {
      const detected = detectHighlights(parsedSummary, { maxClips: 12 });
      clips = Array.isArray(detected?.clips) ? detected.clips : [];
    } catch {
      clips = [];
    }
  }

  const tagSet = new Set();
  if (Array.isArray(parsedSummary?.highlightTags)) {
    for (const t of parsedSummary.highlightTags) {
      const norm = normalizeTag(t);
      if (norm) tagSet.add(norm);
    }
  }

  const topHighlights = clips.slice(0, 8).map((clip) => {
    const clipTags = Array.isArray(clip?.tags)
      ? [...new Set(clip.tags.map(normalizeTag).filter(Boolean))]
      : [];
    for (const t of clipTags) tagSet.add(t);
    return {
      id: String(clip?.id || ''),
      roundNum: Math.round(toFinite(clip?.roundNum)),
      playerName: String(clip?.playerName || ''),
      playerSteamId: String(clip?.playerSteamId || ''),
      killCount: Math.round(toFinite(clip?.killCount)),
      score: Math.round(toFinite(clip?.score)),
      tags: clipTags,
      title: String(clip?.title || ''),
    };
  });

  // Also include tags from clips beyond the top 8 display slice.
  for (const clip of clips.slice(8)) {
    if (!Array.isArray(clip?.tags)) continue;
    for (const t of clip.tags) {
      const norm = normalizeTag(t);
      if (norm) tagSet.add(norm);
    }
  }

  return {
    tags: [...tagSet],
    topHighlights,
  };
}

/**
 * Extract lightweight economy metadata from a parsed demo summary.
 * @param {object} parsedSummary
 * @returns {Record<string, any>}
 */
function extractEconomyMeta(parsedSummary) {
  if (parsedSummary?.economy && typeof parsedSummary.economy === 'object' && !Array.isArray(parsedSummary.economy)) {
    return parsedSummary.economy;
  }
  const rounds = Array.isArray(parsedSummary?.rounds) ? parsedSummary.rounds : [];
  const pistolWinners = rounds
    .filter((r) => r && !r.isWarmup && r.isPistol)
    .map((r) => ({ roundNum: Math.round(toFinite(r.roundNum)), winnerTeam: String(r.winnerTeam || '') }));
  return pistolWinners.length > 0 ? { pistolRounds: pistolWinners } : {};
}

/**
 * Deserialize a SQLite row into a clean cached metadata object.
 * @param {Record<string, any> | undefined} row
 * @returns {DemoCachedMeta | null}
 */
function hydrateRow(row) {
  if (!row) return null;
  const playersRaw = safeJsonParse(row.players_json, []);
  const players = Array.isArray(playersRaw) ? playersRaw : [];

  const hlRaw = safeJsonParse(row.highlight_tags_json, []);
  let highlightTags = [];
  let topHighlights = [];
  if (Array.isArray(hlRaw)) {
    highlightTags = [...new Set(hlRaw.map(normalizeTag).filter(Boolean))];
  } else if (hlRaw && typeof hlRaw === 'object') {
    if (Array.isArray(hlRaw.tags)) {
      highlightTags = [...new Set(hlRaw.tags.map(normalizeTag).filter(Boolean))];
    }
    if (Array.isArray(hlRaw.topHighlights)) {
      topHighlights = hlRaw.topHighlights;
    }
  }

  const economyRaw = safeJsonParse(row.economy_json, {});
  const economy = economyRaw && typeof economyRaw === 'object' && !Array.isArray(economyRaw) ? economyRaw : {};
  const ctScore = Math.round(toFinite(row.ct_score));
  const tScore = Math.round(toFinite(row.t_score));

  return {
    pathKey: String(row.path_key || ''),
    filePath: String(row.file_path || ''),
    sizeBytes: Math.round(toFinite(row.size_bytes)),
    mtimeMs: toFinite(row.mtime_ms),
    fileName: String(row.file_name || ''),
    source: String(row.source || 'workspace'),
    mapName: String(row.map_name || ''),
    mapDisplayName: String(row.map_display_name || ''),
    tickrate: toFinite(row.tickrate, 64),
    totalRounds: Math.round(toFinite(row.total_rounds)),
    ctScore,
    tScore,
    score: `${ctScore}:${tScore}`,
    totalKills: Math.round(toFinite(row.total_kills)),
    durationSec: toFinite(row.duration_sec),
    playedAtIso: String(row.played_at_iso || ''),
    players,
    highlightTags,
    topHighlights,
    economy,
    searchText: String(row.search_text || ''),
    updatedAtMs: Math.round(toFinite(row.updated_at_ms)),
  };
}

/**
 * @typedef {object} DemoCachedMeta
 * @property {string} pathKey
 * @property {string} filePath
 * @property {number} sizeBytes
 * @property {number} mtimeMs
 * @property {string} fileName
 * @property {string} source
 * @property {string} mapName
 * @property {string} mapDisplayName
 * @property {number} tickrate
 * @property {number} totalRounds
 * @property {number} ctScore
 * @property {number} tScore
 * @property {string} score
 * @property {number} totalKills
 * @property {number} durationSec
 * @property {string} playedAtIso
 * @property {Array<{ steamId: string, name: string, team: string, kills: number, deaths: number, assists: number, adr: number, hsPercent: number, mvps: number }>} players
 * @property {string[]} highlightTags
 * @property {Array<{ id: string, roundNum: number, playerName: string, playerSteamId: string, killCount: number, score: number, tags: string[], title: string }>} topHighlights
 * @property {Record<string, any>} economy
 * @property {string} searchText
 * @property {number} updatedAtMs
 */

/**
 * @typedef {object} DemoIndexHandle
 * @property {(demoEntry: string | { path: string, size?: number, mtimeMs?: number }) => DemoCachedMeta | null} get
 * @property {(demoEntry: { path: string, name?: string, size?: number, mtimeMs?: number, source?: string, originLabel?: string, playedAtIso?: string }, parsedSummary: object, options?: { highlights?: unknown }) => DemoCachedMeta} upsert
 * @property {(validEntries: Iterable<string | { path: string }>) => { removedCount: number }} removeMissing
 * @property {() => void} close
 * @property {string} dbPath
 */

/**
 * Open (or create) the standalone CS2 demo metadata cache in SQLite (`node:sqlite`).
 * Defaults to `<workspaceRoot>/.agent-data/q.db` with WAL mode and `busy_timeout = 5000`.
 * Pass `dbPath: ':memory:'` for isolated in-memory unit tests.
 *
 * @param {{ workspaceRoot?: string, dbPath?: string }} [options]
 * @returns {DemoIndexHandle}
 */
export function openDemoIndex({ workspaceRoot = process.cwd(), dbPath } = {}) {
  const root = path.resolve(workspaceRoot);
  const rawPath = typeof dbPath === 'string' ? dbPath.trim() : '';
  const isMemory = rawPath === ':memory:';
  const resolvedPath = isMemory
    ? ':memory:'
    : rawPath
      ? path.resolve(root, rawPath)
      : path.resolve(root, '.agent-data', 'q.db');

  if (!isMemory) {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }

  const db = new DatabaseSync(resolvedPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  if (!isMemory) {
    try {
      db.exec('PRAGMA journal_mode = WAL;');
    } catch {
      // Skip WAL silently if filesystem does not support it.
    }
  }
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA_SQL);

  const selectStmt = db.prepare('SELECT * FROM demo_metadata_cache WHERE path_key = ?');
  const upsertStmt = db.prepare(`
    INSERT INTO demo_metadata_cache (
      path_key, file_path, size_bytes, mtime_ms, file_name, source,
      map_name, map_display_name, tickrate, total_rounds, ct_score, t_score,
      total_kills, duration_sec, played_at_iso, players_json,
      highlight_tags_json, economy_json, search_text, updated_at_ms
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?
    )
    ON CONFLICT(path_key) DO UPDATE SET
      file_path = excluded.file_path,
      size_bytes = excluded.size_bytes,
      mtime_ms = excluded.mtime_ms,
      file_name = excluded.file_name,
      source = excluded.source,
      map_name = excluded.map_name,
      map_display_name = excluded.map_display_name,
      tickrate = excluded.tickrate,
      total_rounds = excluded.total_rounds,
      ct_score = excluded.ct_score,
      t_score = excluded.t_score,
      total_kills = excluded.total_kills,
      duration_sec = excluded.duration_sec,
      played_at_iso = excluded.played_at_iso,
      players_json = excluded.players_json,
      highlight_tags_json = excluded.highlight_tags_json,
      economy_json = excluded.economy_json,
      search_text = excluded.search_text,
      updated_at_ms = excluded.updated_at_ms
  `);
  const listKeysStmt = db.prepare('SELECT path_key FROM demo_metadata_cache');
  const deleteStmt = db.prepare('DELETE FROM demo_metadata_cache WHERE path_key = ?');

  let closed = false;

  /**
   * Look up cached metadata for a demo entry. Invalidates automatically when
   * `size` or `mtimeMs` differs from the cached snapshot.
   * @param {string | { path: string, size?: number, mtimeMs?: number }} demoEntry
   * @returns {DemoCachedMeta | null}
   */
  const get = (demoEntry) => {
    const filePath = typeof demoEntry === 'string' ? demoEntry : demoEntry?.path;
    if (!filePath || typeof filePath !== 'string') return null;
    const row = selectStmt.get(toPathKey(filePath));
    if (!row) return null;

    if (demoEntry && typeof demoEntry === 'object') {
      if (Number.isFinite(demoEntry.size) && Math.round(demoEntry.size) !== Math.round(toFinite(row.size_bytes))) {
        return null;
      }
      if (Number.isFinite(demoEntry.mtimeMs) && Math.abs(demoEntry.mtimeMs - toFinite(row.mtime_ms)) > 1) {
        return null;
      }
    }
    return hydrateRow(row);
  };

  /**
   * Store or update parsed metadata for a demo entry.
   * @param {{ path: string, name?: string, size?: number, mtimeMs?: number, source?: string, originLabel?: string, playedAtIso?: string }} demoEntry
   * @param {object} parsedSummary
   * @param {{ highlights?: unknown }} [options]
   * @returns {DemoCachedMeta}
   */
  const upsert = (demoEntry, parsedSummary, options = {}) => {
    const filePath = path.resolve(String(demoEntry?.path || parsedSummary?.demoPath || ''));
    if (!filePath) {
      throw new Error('demoEntry.path is required to upsert demo metadata.');
    }
    const pathKey = toPathKey(filePath);
    const fileName = String(demoEntry?.name || parsedSummary?.fileName || path.basename(filePath));
    const sizeBytes = Math.round(toFinite(demoEntry?.size ?? parsedSummary?.fileSize));
    const mtimeMs = toFinite(demoEntry?.mtimeMs);
    const source = String(demoEntry?.source || 'workspace');
    const originLabel = String(demoEntry?.originLabel || source);

    const rawMapName = String(parsedSummary?.header?.mapName || parsedSummary?.mapName || '').trim();
    const mapMeta = rawMapName ? getMapMeta(rawMapName) : null;
    const mapName = rawMapName ? mapMeta.name : '';
    const mapDisplayName = rawMapName ? mapMeta.displayName : '';

    const tickrate = toFinite(parsedSummary?.header?.tickrate, 64) || 64;
    const rounds = Array.isArray(parsedSummary?.rounds) ? parsedSummary.rounds : [];
    const liveRounds = rounds.filter((r) => r && !r.isWarmup);
    const totalRounds = Math.round(toFinite(parsedSummary?.stats?.totalRounds, liveRounds.length));
    const ctScore = Math.round(toFinite(parsedSummary?.stats?.ctScore, liveRounds.filter((r) => r.winnerTeam === 'CT').length));
    const tScore = Math.round(toFinite(parsedSummary?.stats?.tScore, liveRounds.filter((r) => r.winnerTeam === 'T').length));
    const totalKills = Math.round(toFinite(parsedSummary?.stats?.totalKills));
    const durationSec = toFinite(parsedSummary?.stats?.totalDurationSec ?? parsedSummary?.header?.playbackTimeSec);

    const playedAtIso = String(
      parsedSummary?.playedAtIso
      || demoEntry?.playedAtIso
      || (mtimeMs > 0 ? new Date(mtimeMs).toISOString() : ''),
    );

    const players = compactPlayers(parsedSummary?.players);
    const { tags: highlightTags, topHighlights } = extractHighlightsMeta(parsedSummary, options?.highlights);
    const economy = extractEconomyMeta(parsedSummary);

    const searchParts = [
      fileName,
      source,
      originLabel,
      mapName,
      mapDisplayName,
      `${ctScore}:${tScore}`,
      `${ctScore}-${tScore}`,
      ...players.flatMap((p) => [p.name, p.steamId]),
      ...highlightTags,
      ...topHighlights.map((h) => h.title),
    ];
    const searchText = searchParts
      .map((part) => String(part || '').trim().toLowerCase())
      .filter(Boolean)
      .join(' ');

    const updatedAtMs = Date.now();
    const playersJson = JSON.stringify(players);
    const highlightTagsJson = JSON.stringify({ tags: highlightTags, topHighlights });
    const economyJson = JSON.stringify(economy);

    upsertStmt.run(
      pathKey,
      filePath,
      sizeBytes,
      mtimeMs,
      fileName,
      source,
      mapName,
      mapDisplayName,
      tickrate,
      totalRounds,
      ctScore,
      tScore,
      totalKills,
      durationSec,
      playedAtIso,
      playersJson,
      highlightTagsJson,
      economyJson,
      searchText,
      updatedAtMs,
    );

    return {
      pathKey,
      filePath,
      sizeBytes,
      mtimeMs,
      fileName,
      source,
      mapName,
      mapDisplayName,
      tickrate,
      totalRounds,
      ctScore,
      tScore,
      score: `${ctScore}:${tScore}`,
      totalKills,
      durationSec,
      playedAtIso,
      players,
      highlightTags,
      topHighlights,
      economy,
      searchText,
      updatedAtMs,
    };
  };

  /**
   * Remove cached metadata rows whose `path_key` is no longer present in `validEntries`.
   * @param {Iterable<string | { path: string }>} validEntries
   * @returns {{ removedCount: number }}
   */
  const removeMissing = (validEntries) => {
    const keepKeys = new Set();
    for (const item of validEntries || []) {
      const filePath = typeof item === 'string' ? item : item?.path;
      if (filePath && typeof filePath === 'string') {
        keepKeys.add(toPathKey(filePath));
      }
    }
    const existingRows = listKeysStmt.all();
    let removedCount = 0;
    for (const row of existingRows) {
      if (!keepKeys.has(row.path_key)) {
        deleteStmt.run(row.path_key);
        removedCount += 1;
      }
    }
    return { removedCount };
  };

  const close = () => {
    if (closed) return;
    closed = true;
    db.close();
  };

  return { get, upsert, removeMissing, close, dbPath: resolvedPath };
}

/**
 * Run a callback with either a caller-provided `DemoIndexHandle` (kept open)
 * or a short-lived handle opened for the call and closed on exit.
 * @template T
 * @param {{ workspaceRoot?: string, dbPath?: string, index?: DemoIndexHandle }} opts
 * @param {(index: DemoIndexHandle) => T | Promise<T>} fn
 * @returns {T | Promise<T>}
 */
function withIndex(opts, fn) {
  if (opts?.index) {
    return fn(opts.index);
  }
  const handle = openDemoIndex({ workspaceRoot: opts?.workspaceRoot, dbPath: opts?.dbPath });
  let isAsync = false;
  try {
    const result = fn(handle);
    if (result && typeof result.then === 'function') {
      isAsync = true;
      return result.finally(() => handle.close());
    }
    return result;
  } finally {
    if (!isAsync) handle.close();
  }
}

/**
 * Stateless helper to read cached metadata for a single demo entry.
 * @param {string | { path: string, size?: number, mtimeMs?: number }} demoEntry
 * @param {{ workspaceRoot?: string, dbPath?: string, index?: DemoIndexHandle }} [opts]
 * @returns {DemoCachedMeta | null}
 */
export function getCachedDemoMeta(demoEntry, opts = {}) {
  return withIndex(opts, (idx) => idx.get(demoEntry));
}

/**
 * Stateless helper to upsert cached metadata for a single demo entry.
 * @param {{ path: string, name?: string, size?: number, mtimeMs?: number, source?: string, originLabel?: string, playedAtIso?: string }} demoEntry
 * @param {object} parsedSummary
 * @param {{ workspaceRoot?: string, dbPath?: string, index?: DemoIndexHandle, highlights?: unknown }} [opts]
 * @returns {DemoCachedMeta}
 */
export function upsertDemoMeta(demoEntry, parsedSummary, opts = {}) {
  return withIndex(opts, (idx) => idx.upsert(demoEntry, parsedSummary, { highlights: opts?.highlights }));
}

/**
 * Parse and cache metadata for demo entries missing from the cache (or changed in size/mtime).
 * Errors on individual files are captured without failing the whole batch.
 *
 * @param {Array<{ path: string, name?: string, size?: number, mtimeMs?: number, source?: string, originLabel?: string }>} demoEntries
 * @param {{ workspaceRoot?: string, dbPath?: string, index?: DemoIndexHandle, parseFn?: (demoPath: string, entry: any) => any | Promise<any>, maxToIndex?: number }} [options]
 * @returns {Promise<{ indexed: number, skipped: number, failed: number, errors: Array<{ path: string, name: string, error: string }>, total: number }>}
 */
export async function indexDemoEntries(
  demoEntries,
  { workspaceRoot = process.cwd(), dbPath, index, parseFn, maxToIndex = 10 } = {},
) {
  const entries = Array.isArray(demoEntries) ? demoEntries : [];
  const cap = Number.isFinite(Number(maxToIndex)) ? Math.max(0, Math.floor(Number(maxToIndex))) : 10;

  return withIndex({ workspaceRoot, dbPath, index }, async (idx) => {
    let indexed = 0;
    let skipped = 0;
    let failed = 0;
    /** @type {Array<{ path: string, name: string, error: string }>} */
    const errors = [];
    let resolvedParseFn = typeof parseFn === 'function' ? parseFn : null;

    for (const entry of entries) {
      if (!entry || !entry.path) {
        skipped += 1;
        continue;
      }
      const cached = idx.get(entry);
      if (cached) {
        skipped += 1;
        continue;
      }
      if (indexed + failed >= cap) {
        skipped += 1;
        continue;
      }
      try {
        if (!resolvedParseFn) {
          const parserMod = await import('./parser.js');
          resolvedParseFn = (demoPath) => parserMod.parseDemoSummary(demoPath);
        }
        const parsed = await resolvedParseFn(entry.path, entry);
        if (!parsed || typeof parsed !== 'object') {
          throw new Error('Demo parser returned empty summary.');
        }
        idx.upsert(entry, parsed);
        indexed += 1;
      } catch (err) {
        failed += 1;
        errors.push({
          path: String(entry.path),
          name: String(entry.name || path.basename(String(entry.path))),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      indexed,
      skipped,
      failed,
      errors,
      total: entries.length,
    };
  });
}

/**
 * Enrich discovered demo entries with cached SQLite metadata and apply optional
 * `map`, `player`, `tag`, and tokenized free-text `query` filters.
 *
 * @param {object} options
 * @param {Array<Record<string, any>>} [options.demos=[]]
 * @param {string} [options.query]
 * @param {string} [options.map]
 * @param {string} [options.player]
 * @param {string} [options.tag]
 * @param {string} [options.workspaceRoot]
 * @param {string} [options.dbPath]
 * @param {DemoIndexHandle} [options.index]
 * @param {boolean} [options.indexMissing=false]
 * @param {number} [options.maxToIndex=5]
 * @param {(demoPath: string, entry: any) => any | Promise<any>} [options.parseFn]
 * @returns {Promise<{
 *   demos: Array<Record<string, any>>,
 *   totalCount: number,
 *   matchedCount: number,
 *   unindexedCount: number,
 *   hasActiveFilters: boolean,
 *   indexResult?: { indexed: number, skipped: number, failed: number, errors: Array<{ path: string, name: string, error: string }>, total: number }
 * }>}
 */
export async function enrichAndSearchDemos({
  demos = [],
  query,
  map,
  player,
  tag,
  workspaceRoot = process.cwd(),
  dbPath,
  index,
  indexMissing = false,
  maxToIndex = 5,
  parseFn,
} = {}) {
  const inputDemos = Array.isArray(demos) ? demos : [];
  const mapFilter = typeof map === 'string' ? map.trim().toLowerCase() : '';
  const mapFilterCompact = mapFilter.replace(/[\s_-]+/g, '');
  const playerFilter = typeof player === 'string' ? player.trim() : '';
  const playerFilterLower = playerFilter.toLowerCase();
  const tagFilter = normalizeTag(tag);
  const queryTokens = typeof query === 'string'
    ? query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    : [];
  const hasActiveFilters = Boolean(mapFilter || playerFilter || tagFilter || queryTokens.length > 0);

  return withIndex({ workspaceRoot, dbPath, index }, async (idx) => {
    let indexResult;
    if (indexMissing) {
      indexResult = await indexDemoEntries(inputDemos, {
        workspaceRoot,
        dbPath,
        index: idx,
        parseFn,
        maxToIndex,
      });
    }

    let unindexedCount = 0;
    const enriched = inputDemos.map((demo) => {
      const meta = idx.get(demo);
      if (!meta) {
        unindexedCount += 1;
        return {
          ...demo,
          indexed: false,
          mapName: '',
          mapDisplayName: '',
          tickrate: 0,
          ctScore: null,
          tScore: null,
          score: '',
          totalRounds: null,
          totalKills: null,
          durationSec: null,
          playedAtIso: demo.mtimeMs ? new Date(demo.mtimeMs).toISOString() : '',
          players: [],
          highlightTags: [],
          topHighlights: [],
          economy: {},
        };
      }
      return {
        ...demo,
        indexed: true,
        mapName: meta.mapName,
        mapDisplayName: meta.mapDisplayName,
        tickrate: meta.tickrate,
        ctScore: meta.ctScore,
        tScore: meta.tScore,
        score: meta.score,
        totalRounds: meta.totalRounds,
        totalKills: meta.totalKills,
        durationSec: meta.durationSec,
        playedAtIso: meta.playedAtIso,
        players: meta.players,
        highlightTags: meta.highlightTags,
        topHighlights: meta.topHighlights,
        economy: meta.economy,
        _searchText: meta.searchText,
      };
    });

    const filtered = enriched.filter((item) => {
      if (mapFilter) {
        if (!item.indexed) return false;
        const mn = item.mapName.toLowerCase();
        const md = item.mapDisplayName.toLowerCase();
        const mnCompact = mn.replace(/[\s_-]+/g, '');
        const mdCompact = md.replace(/[\s_-]+/g, '');
        const matchedMap = mn.includes(mapFilter)
          || md.includes(mapFilter)
          || (mapFilterCompact && (mnCompact.includes(mapFilterCompact) || mdCompact.includes(mapFilterCompact)));
        if (!matchedMap) return false;
      }

      if (playerFilter) {
        if (!item.indexed) return false;
        const matchedPlayer = item.players.some(
          (p) => p.steamId === playerFilter || String(p.name || '').toLowerCase().includes(playerFilterLower),
        );
        if (!matchedPlayer) return false;
      }

      if (tagFilter) {
        if (!item.indexed) return false;
        const hasTag = item.highlightTags.includes(tagFilter)
          || item.topHighlights.some((h) => Array.isArray(h.tags) && h.tags.includes(tagFilter));
        if (!hasTag) return false;
      }

      if (queryTokens.length > 0) {
        const haystack = [
          item._searchText || '',
          item.name || '',
          item.source || '',
          item.originLabel || '',
          item.mapName || '',
          item.mapDisplayName || '',
          item.score || '',
          item.score ? item.score.replace(':', '-') : '',
        ]
          .join(' ')
          .toLowerCase();
        for (const token of queryTokens) {
          const normalizedScoreToken = /^\d+-\d+$/.test(token) ? token.replace('-', ':') : token;
          if (!haystack.includes(token) && !haystack.includes(normalizedScoreToken)) {
            return false;
          }
        }
      }

      return true;
    }).map(({ _searchText, ...rest }) => rest);

    return {
      demos: filtered,
      totalCount: inputDemos.length,
      matchedCount: filtered.length,
      unindexedCount,
      hasActiveFilters,
      ...(indexResult ? { indexResult } : {}),
    };
  });
}
