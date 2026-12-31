import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative as relativePath, resolve } from 'node:path';
import {
  detectCsDemoEnv,
  pickBestEncoder,
  listAvailableDemos,
  listDemoArchives,
  extractDemoArchive,
  enrichAndSearchDemos,
  upsertDemoMeta,
  listAvailableBgms,
  listBgmComposeStyles,
  analyzeStoryboardForBgm,
  composeOriginalBgm,
  saveComposedBgm,
  parseDemoSummary,
  detectHighlights,
  buildStoryboard,
  renderHighlightReel,
  applyBgmToRenderedVideo,
  probeVideo,
  buildCoachReport,
  buildSeasonMontagePlan,
} from '../cs-demo/index.js';

const MAX_SUMMARY_CACHE_ENTRIES = 4;
const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.webm']);
const PROGRESS_EMIT_STEP = 5;

/**
 * Check whether `targetPath` is strictly located inside `parentDir`.
 * @param {string} parentDir
 * @param {string} targetPath
 * @returns {boolean}
 */
function isStrictlyInside(parentDir, targetPath) {
  const rel = relativePath(parentDir, targetPath);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Format bytes into MB rounded to 2 decimals.
 * @param {number} bytes
 * @returns {number}
 */
function toMB(bytes) {
  return Math.round(((Number(bytes) || 0) / (1024 * 1024)) * 100) / 100;
}

/**
 * Clamp an optional finite integer into `[min, max]`.
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/**
 * Reject control characters, null bytes, or Windows drive-relative tricks.
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function assertCleanPathInput(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
    throw new Error(`Invalid ${label}: control characters are not allowed.`);
  }
  return trimmed;
}

/**
 * Resolve a demo reference strictly inside `<workspaceRoot>/demos/` or the set of
 * safe discovered Steam `replays/` `.dem` files. Never allows arbitrary filesystem paths.
 * @param {string} demoPath
 * @param {string} workspaceRoot
 * @returns {{ path: string, source: 'workspace' | 'steam', realPath: string, size: number, mtimeMs: number }}
 */
function resolveSafeDemoPath(demoPath, workspaceRoot) {
  const input = assertCleanPathInput(demoPath, 'demoPath');
  const root = resolve(workspaceRoot);
  const demosDir = resolve(root, 'demos');
  const discovered = listAvailableDemos({ workspaceRoot: root, includeSteamReplays: true });

  // 1. Exact match against discovered demos (covers workspace demos/ + safe Steam replays/).
  const normalizedInput = isAbsolute(input) ? resolve(input).toLowerCase() : null;
  const inputBaseLower = basename(input).toLowerCase();
  const discoveredMatch = discovered.find((item) => {
    if (item.id === input) return true;
    if (item.name.toLowerCase() === input.toLowerCase()) return true;
    if (normalizedInput && resolve(item.path).toLowerCase() === normalizedInput) return true;
    if (!input.includes('/') && !input.includes('\\') && item.name.toLowerCase() === inputBaseLower) return true;
    return false;
  });

  if (discoveredMatch) {
    if (extname(discoveredMatch.path).toLowerCase() !== '.dem') {
      throw new Error('Only .dem replay files are allowed.');
    }
    const realTarget = realpathSync(discoveredMatch.path);
    const info = statSync(realTarget);
    if (!info.isFile()) {
      throw new Error(`Demo path is not a file: ${discoveredMatch.name}`);
    }
    // Re-check containment for workspace entries to guard against symlink swaps.
    if (discoveredMatch.source === 'workspace' && existsSync(demosDir)) {
      const realDemosDir = realpathSync(demosDir);
      if (!isStrictlyInside(realDemosDir, realTarget)) {
        throw new Error('Access denied: workspace demo symlink escapes demos/ directory.');
      }
    }
    return {
      path: realTarget,
      realPath: realTarget,
      source: discoveredMatch.source === 'steam'
        ? 'steam'
        : discoveredMatch.source === 'external'
          ? 'external'
          : 'workspace',
      originLabel: discoveredMatch.originLabel || discoveredMatch.source,
      size: info.size,
      mtimeMs: info.mtimeMs,
    };
  }

  // 2. Relative path strictly inside <workspaceRoot>/demos/ (also strips optional leading demos/).
  if (isAbsolute(input) || /^[a-zA-Z]:/.test(input)) {
    throw new Error('Access denied: demoPath must be inside demos/ or match a discovered Steam replay from cs_demo_list.');
  }
  const stripped = input.replace(/^demos[\\/]/i, '');
  const segments = stripped.split(/[\\/]+/);
  if (segments.some((seg) => !seg || seg === '..' || seg === '.')) {
    throw new Error('Access denied: path traversal is not allowed in demoPath.');
  }
  if (extname(stripped).toLowerCase() !== '.dem') {
    throw new Error('Only .dem replay files are allowed.');
  }

  const candidate = resolve(demosDir, stripped);
  if (!isStrictlyInside(demosDir, candidate)) {
    throw new Error('Access denied: demoPath must stay inside demos/.');
  }
  if (!existsSync(demosDir) || !existsSync(candidate)) {
    throw new Error(`Demo file not found in demos/ or discovered Steam replays: ${basename(stripped)}`);
  }

  const realDemosDir = realpathSync(demosDir);
  const realTarget = realpathSync(candidate);
  if (!isStrictlyInside(realDemosDir, realTarget)) {
    throw new Error('Access denied: demoPath escapes demos/ directory.');
  }
  const info = statSync(realTarget);
  if (!info.isFile()) {
    throw new Error(`Demo path is not a file: ${basename(stripped)}`);
  }
  return {
    path: realTarget,
    realPath: realTarget,
    source: 'workspace',
    size: info.size,
    mtimeMs: info.mtimeMs,
  };
}

/**
 * Resolve a rendered video path strictly inside `<workspaceRoot>/renders/`.
 * Accepts relative names (e.g. `clip.mp4`, `samples/clip.mp4`, `renders/clip.mp4`)
 * or an absolute path only when its realpath stays strictly inside `renders/`.
 * @param {string} videoPath
 * @param {string} workspaceRoot
 * @returns {{ realPath: string, displayPath: string, fileName: string }}
 */
function resolveSafeRenderPath(videoPath, workspaceRoot) {
  const input = assertCleanPathInput(videoPath, 'videoPath');
  const root = resolve(workspaceRoot);
  const rendersDir = resolve(root, 'renders');

  if (!existsSync(rendersDir)) {
    throw new Error('No renders/ directory exists yet. Render a highlight video first.');
  }

  let candidate;
  if (isAbsolute(input)) {
    candidate = resolve(input);
  } else {
    if (/^[a-zA-Z]:/.test(input)) {
      throw new Error('Access denied: drive-relative paths are not allowed.');
    }
    const stripped = input.replace(/^renders[\\/]/i, '');
    const segments = stripped.split(/[\\/]+/);
    if (segments.some((seg) => !seg || seg === '..' || seg === '.')) {
      throw new Error('Access denied: path traversal is not allowed in videoPath.');
    }
    candidate = resolve(rendersDir, stripped);
  }

  if (!isStrictlyInside(rendersDir, candidate)) {
    throw new Error('Access denied: videoPath must stay strictly inside renders/.');
  }
  if (!ALLOWED_VIDEO_EXTENSIONS.has(extname(candidate).toLowerCase())) {
    throw new Error(`Unsupported video extension. Allowed: ${[...ALLOWED_VIDEO_EXTENSIONS].join(', ')}.`);
  }
  if (!existsSync(candidate)) {
    throw new Error(`Rendered video not found inside renders/: ${basename(candidate)}`);
  }

  const realRendersDir = realpathSync(rendersDir);
  const realTarget = realpathSync(candidate);
  if (!isStrictlyInside(realRendersDir, realTarget)) {
    throw new Error('Access denied: videoPath escapes renders/ directory.');
  }
  const info = statSync(realTarget);
  if (!info.isFile()) {
    throw new Error(`videoPath is not a file: ${basename(candidate)}`);
  }
  const rel = relativePath(root, realTarget);
  return {
    realPath: realTarget,
    displayPath: rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : join('renders', basename(realTarget)),
    fileName: basename(realTarget),
  };
}

/**
 * Validate an optional `outputName` basename so writes stay strictly inside `renders/`.
 * @param {unknown} outputName
 * @returns {string | undefined}
 */
function validateOutputName(outputName) {
  if (outputName === undefined || outputName === null || String(outputName).trim() === '') {
    return undefined;
  }
  const trimmed = assertCleanPathInput(outputName, 'outputName');
  if (
    trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes('..')
    || /^[a-zA-Z]:/.test(trimmed)
    || basename(trimmed) !== trimmed
  ) {
    throw new Error('Invalid outputName: provide a plain filename without slashes or "..".');
  }
  return trimmed;
}

/**
 * Format a compact player row for LLM tool responses.
 * @param {any} player
 */
function compactPlayer(player) {
  return {
    steamId: player.steamId,
    name: player.name,
    team: player.team,
    kills: player.kills,
    deaths: player.deaths,
    assists: player.assists,
    headshots: player.headshots,
    hsPercent: player.hsPercent,
    kdr: player.kdr,
    damage: player.damage,
    adr: player.adr,
    kast: player.kast,
    mvps: player.mvps,
    ...(player.utility ? { utility: player.utility } : {}),
  };
}

/**
 * Format a compact highlight or lowlight clip entry without verbose raw demo payloads.
 * @param {any} clip
 */
function compactClip(clip) {
  return {
    id: clip.id,
    rank: clip.rank,
    mode: clip.mode || 'highlights',
    score: clip.score,
    roundNum: clip.roundNum,
    playerSteamId: clip.playerSteamId,
    playerName: clip.playerName,
    team: clip.team,
    killCount: clip.killCount,
    tags: clip.tags,
    title: clip.title,
    subtitle: clip.subtitle,
    ...(clip.callout ? { callout: clip.callout } : {}),
    startTick: clip.startTick,
    endTick: clip.endTick,
    startSec: clip.startSec,
    endSec: clip.endSec,
    durationSec: clip.durationSec,
    ...(Array.isArray(clip.segments) && clip.segments.length > 1
      ? {
          splitPartCount: clip.segments.length,
          segments: clip.segments.map((s) => ({
            index: s.index,
            total: s.total,
            startTick: s.startTick,
            endTick: s.endTick,
            durationSec: s.durationSec,
            killCount: Array.isArray(s.kills) ? s.kills.length : 0,
          })),
        }
      : {}),
    kills: Array.isArray(clip.kills)
      ? clip.kills.map((k) => ({
          tick: k.tick,
          secInRound: k.secInRound,
          victimName: k.victimName,
          weapon: k.weapon,
          headshot: Boolean(k.headshot),
          wallbang: Boolean(k.wallbang),
          noscope: Boolean(k.noscope),
          thrusmoke: Boolean(k.thrusmoke),
          attackerblind: Boolean(k.attackerblind),
          airborne: Boolean(k.airborne),
          ...(k.attackerPlace ? { attackerPlace: k.attackerPlace } : {}),
          ...(k.victimPlace ? { victimPlace: k.victimPlace } : {}),
        }))
      : [],
  };
}

/**
 * Summarize an HLAE dry-run plan cleanly while keeping full `-insecure` launch & config previews.
 * @param {any} hlaePlan
 */
function compactHlaePlan(hlaePlan) {
  if (!hlaePlan) return null;
  return {
    dryRun: true,
    engine: hlaePlan.engine,
    mode: hlaePlan.mode || 'netcon-xml',
    clipCount: hlaePlan.clipCount,
    estimatedTotalDurationSec: hlaePlan.estimatedTotalDurationSec,
    safetyCheck: hlaePlan.safetyCheck,
    clips: Array.isArray(hlaePlan.clips)
      ? hlaePlan.clips.map((c) => ({
          clipId: c.clipId,
          mode: c.mode || 'netcon-xml',
          encoder: c.encoder,
          durationSec: c.durationSec,
          netconPort: c.netconPort,
          expectedOutputGlob: c.expectedOutputGlob,
          launchCommand: c.launchCommand,
          cfgFileName: c.cfgFileName,
          cfgText: c.cfgText,
          commandsXml: c.commandsXml,
          safetyCheck: c.safetyCheck,
          safetyNotes: c.safetyNotes,
        }))
      : [],
  };
}

/**
 * Build an abort tool result consistent with core tools.
 * @param {string} message
 */
function abortResult(message = 'CS2 highlight render cancelled.') {
  return {
    content: message,
    details: { ok: false, aborted: true },
    isError: true,
  };
}

/**
 * Create the CS2 demo analysis and highlight video rendering tool pack (10 tools):
 * `cs_demo_env`, `cs_demo_list`, `cs_demo_extract`, `cs_demo_analyze`, `cs_demo_highlights`,
 * `cs_demo_render_plan`, `cs_demo_render`, `cs_demo_compose_bgm`, `cs_demo_apply_bgm`, and `cs_demo_probe`.
 *
 * @param {{ workspaceRoot?: string }} [options]
 */
export function createCsDemoPack({ workspaceRoot = process.cwd() } = {}) {
  const root = resolve(workspaceRoot);
  /** @type {Map<string, any>} */
  const summaryCache = new Map();

  const getCachedSummary = (demoInfo, forceRefresh = false) => {
    const cacheKey = `${demoInfo.realPath}:${demoInfo.size}:${demoInfo.mtimeMs}`;
    if (!forceRefresh && summaryCache.has(cacheKey)) {
      const hit = summaryCache.get(cacheKey);
      // Promote LRU entry.
      summaryCache.delete(cacheKey);
      summaryCache.set(cacheKey, hit);
      return hit;
    }
    const parsed = parseDemoSummary(demoInfo.path);
    summaryCache.set(cacheKey, parsed);
    while (summaryCache.size > MAX_SUMMARY_CACHE_ENTRIES) {
      const oldestKey = summaryCache.keys().next().value;
      summaryCache.delete(oldestKey);
    }
    return parsed;
  };

  return [
    {
      name: 'cs_demo_env',
      label: 'CS2 Demo Env',
      description: 'Inspect FFmpeg, ffprobe, hardware encoders (NVENC/libx264), CS2, HLAE, @laihoe/demoparser2, radars, and demo directories.',
      promptSnippet: 'cs_demo_env: Check FFmpeg/ffprobe, NVENC/libx264, CS2, HLAE, demoparser2, and demo folders.',
      parameters: {
        type: 'object',
        properties: {
          forceRefresh: { type: 'boolean', description: 'Bypass short env probe cache.' },
        },
        additionalProperties: false,
      },
      execute: ({ forceRefresh = false } = {}) => {
        const env = detectCsDemoEnv({ workspaceRoot: root, forceRefresh: Boolean(forceRefresh) });
        const bgm = listAvailableBgms({ workspaceRoot: root });
        return {
          ffmpeg: env.ffmpeg,
          ffprobe: env.ffprobe,
          encoders: env.encoders,
          bestEncoder: env.bestEncoder || pickBestEncoder(env),
          cs2: env.cs2,
          hlae: env.hlae,
          demoparser: env.demoparser,
          cs2Running: Boolean(env.cs2Running),
          directories: env.directories,
          radars: env.radars,
          bgm: {
            bgmDir: bgm.bgmDir,
            presets: bgm.presets,
            composeStyles: listBgmComposeStyles(),
            files: bgm.files.map((f) => ({
              id: f.id,
              name: f.name,
              sizeBytes: f.sizeBytes,
              url: f.url || `/api/cs-demo/bgm/file/${encodeURIComponent(f.name)}`,
            })),
          },
        };
      },
    },
    {
      name: 'cs_demo_list',
      label: 'CS2 Demo List',
      description: 'List and search available .dem replays across demos/, Steam replays/, and configured Perfect World/5E/custom folders, enriched with SQLite match metadata (map, score, players, highlight tags) plus discoverable demo archives.',
      promptSnippet: 'cs_demo_list: List/search CS2 .dem replays (map/player/tag/query) and discover archives across demos/, Steam, Perfect World/5E folders.',
      parameters: {
        type: 'object',
        properties: {
          includeSteamReplays: { type: 'boolean', description: 'Include Steam CS2 replays/ folder (default: true).' },
          includeExtraDirs: { type: 'boolean', description: 'Include CS_DEMO_DIRS, cs-demo-dirs.json, and detected Perfect World/5E folders (default: true).' },
          includeArchives: { type: 'boolean', description: 'Also list discoverable .gz/.zip/.bz2 demo archives (default: true).' },
          query: { type: 'string', description: 'Optional free-text search across map, players, score (e.g. "13:11"), tags, and filenames.' },
          map: { type: 'string', description: 'Optional map filter (e.g. "ancient", "mirage", "dust2").' },
          player: { type: 'string', description: 'Optional player name substring or SteamID64.' },
          tag: { type: 'string', description: 'Optional highlight tag filter (e.g. "4K", "ACE", "CLUTCH").' },
          indexMissing: { type: 'boolean', description: 'Parse and cache unindexed demos in SQLite before searching (default: false).' },
          maxToIndex: { type: 'number', description: 'Max unindexed demos to parse when indexMissing=true (default: 5).' },
        },
        additionalProperties: false,
      },
      execute: async ({
        includeSteamReplays = true,
        includeExtraDirs = true,
        includeArchives = true,
        query,
        map,
        player,
        tag,
        indexMissing = false,
        maxToIndex = 5,
      } = {}) => {
        const env = detectCsDemoEnv({ workspaceRoot: root });
        const rawDemos = listAvailableDemos({
          workspaceRoot: root,
          includeSteamReplays: includeSteamReplays !== false,
          includeExtraDirs: includeExtraDirs !== false,
        });
        const searched = await enrichAndSearchDemos({
          demos: rawDemos,
          query,
          map,
          player,
          tag,
          workspaceRoot: root,
          indexMissing: Boolean(indexMissing),
          maxToIndex: clampInt(maxToIndex, 5, 1, 20),
          parseFn: (demoPath) => parseDemoSummary(demoPath),
        });
        const demos = searched.demos.map((item) => ({
          id: item.id,
          name: item.name,
          source: item.source,
          originLabel: item.originLabel || item.source,
          size: item.size,
          sizeMB: toMB(item.size),
          mtimeMs: item.mtimeMs,
          modifiedAt: new Date(item.mtimeMs).toISOString(),
          path: item.source === 'workspace' ? join('demos', item.name) : item.path,
          indexed: Boolean(item.indexed),
          ...(item.indexed
            ? {
                mapName: item.mapName,
                mapDisplayName: item.mapDisplayName,
                score: item.score,
                totalRounds: item.totalRounds,
                totalKills: item.totalKills,
                durationSec: item.durationSec,
                players: item.players,
                topHighlights: item.topHighlights,
                highlightTags: item.highlightTags,
              }
            : {}),
        }));
        const archives = includeArchives !== false
          ? listDemoArchives({
              workspaceRoot: root,
              includeSteamReplays: includeSteamReplays !== false,
              includeExtraDirs: includeExtraDirs !== false,
            }).map((a) => ({
              id: a.id,
              name: a.name,
              source: a.source,
              originLabel: a.originLabel || a.source,
              format: a.format,
              sizeMB: toMB(a.size),
              path: a.source === 'workspace' ? join('demos', a.name) : a.path,
            }))
          : [];
        return {
          count: demos.length,
          totalCount: searched.totalCount,
          unindexedCount: searched.unindexedCount,
          hasActiveFilters: searched.hasActiveFilters,
          ...(searched.indexResult ? { indexResult: searched.indexResult } : {}),
          demos,
          archives,
          directories: env.directories,
        };
      },
    },
    {
      name: 'cs_demo_extract',
      label: 'CS2 Demo Extract Archive',
      description: 'Safely extract a discovered .dem.gz / .gz / .dem.zip / .zip / .tar.bz2 demo archive into demos/, validating magic headers (PBDEMS2/HL2DEMO) and blocking zip-slip or decompression bombs without modifying the source archive.',
      promptSnippet: 'cs_demo_extract: Safely extract a demo archive (.gz/.zip/.tar.bz2) into demos/ with magic-header check.',
      parameters: {
        type: 'object',
        properties: {
          archivePath: { type: 'string', description: 'Archive id/name/path from cs_demo_list.archives.' },
        },
        required: ['archivePath'],
        additionalProperties: false,
      },
      execute: async ({ archivePath } = {}) => {
        const input = assertCleanPathInput(archivePath, 'archivePath');
        const archives = listDemoArchives({
          workspaceRoot: root,
          includeSteamReplays: true,
          includeExtraDirs: true,
        });
        const normInput = isAbsolute(input) ? resolve(input).toLowerCase() : null;
        const match = archives.find((a) =>
          a.id === input
          || a.name.toLowerCase() === input.toLowerCase()
          || (normInput && resolve(a.path).toLowerCase() === normInput),
        );
        if (!match) {
          throw new Error(`Archive not found in discovered demo directories: ${basename(input)}`);
        }
        const extracted = await extractDemoArchive({
          archivePath: match.path,
          workspaceRoot: root,
        });
        return {
          ok: extracted.ok,
          fileName: extracted.fileName,
          path: join('demos', extracted.fileName),
          format: extracted.format,
          sizeBytes: extracted.size,
          sizeMB: toMB(extracted.size),
          alreadyExists: Boolean(extracted.alreadyExists),
        };
      },
    },
    {
      name: 'cs_demo_analyze',
      label: 'CS2 Demo Analyze',
      description: 'Parse CS2 demo header, map, final score, round timeline with economy, bomb/near-defuse summary, utility summary, and full scoreboard (K/D/A/HS%/ADR/KAST/MVP/utility). Automatically updates SQLite demo search index.',
      promptSnippet: 'cs_demo_analyze: Parse map, score, economy, utility, rounds, and scoreboard stats from a .dem replay.',
      parameters: {
        type: 'object',
        properties: {
          demoPath: { type: 'string', description: 'Demo filename/id from cs_demo_list or relative path inside demos/.' },
          forceRefresh: { type: 'boolean', description: 'Re-parse demo instead of reading session cache.' },
        },
        required: ['demoPath'],
        additionalProperties: false,
      },
      execute: ({ demoPath, forceRefresh = false } = {}) => {
        const demoInfo = resolveSafeDemoPath(demoPath, root);
        const parsed = getCachedSummary(demoInfo, Boolean(forceRefresh));
        try {
          upsertDemoMeta(
            {
              path: demoInfo.realPath,
              name: parsed.fileName,
              size: demoInfo.size,
              mtimeMs: demoInfo.mtimeMs,
              source: demoInfo.source,
            },
            parsed,
            { workspaceRoot: root },
          );
        } catch {
          // Non-fatal index warmup failure.
        }
        const players = [...(parsed.players || [])]
          .sort((a, b) => (b.kills - a.kills) || (b.damage - a.damage))
          .map(compactPlayer);
        const rounds = (parsed.rounds || []).map((r) => ({
          roundNum: r.roundNum,
          startTick: r.startTick,
          endTick: r.endTick,
          winnerTeam: r.winnerTeam,
          reason: r.reason,
          isWarmup: Boolean(r.isWarmup),
          isPistol: Boolean(r.isPistol),
          bombPlanted: Boolean(r.bombPlanted),
          bombDefused: Boolean(r.bombDefused),
          bombExploded: Boolean(r.bombExploded),
          killsCount: r.killsCount,
          ...(r.economy ? { economy: r.economy } : {}),
          ...(r.nearDefuseMiss ? { nearDefuseMiss: r.nearDefuseMiss } : {}),
        }));
        const bombEvents = parsed.bombEvents || [];
        return {
          fileName: parsed.fileName,
          fileSize: parsed.fileSize,
          sizeMB: toMB(parsed.fileSize),
          source: demoInfo.source,
          originLabel: demoInfo.originLabel || demoInfo.source,
          header: parsed.header,
          stats: parsed.stats,
          players,
          rounds,
          bombSummary: {
            plants: bombEvents.filter((e) => e.type === 'planted').length,
            defuses: bombEvents.filter((e) => e.type === 'defused').length,
            explosions: bombEvents.filter((e) => e.type === 'exploded').length,
            nearDefuseMisses: (parsed.nearDefuseMisses || []).length,
          },
          nearDefuseMisses: parsed.nearDefuseMisses || [],
        };
      },
    },
    {
      name: 'cs_demo_highlights',
      label: 'CS2 Demo Highlights',
      description: 'Detect and score highlight moments (Ace/4K/3K/2K/Clutch/ECO_WIN/PISTOL/Knife/Zeus/Noscope/Smoke/Wallbang/Airborne/Blind/Defuse/Entry/FlashAssist) or lowlight fails (mode="lowlights": TEAM_KILL/SUICIDE/WHIFF/TEAM_FLASH/NEAR_DEFUSE/TEAM_DAMAGE/FIRST_DEATH) with map callouts.',
      promptSnippet: 'cs_demo_highlights: Detect highlights or mode="lowlights" fail reels with callouts and economy weighting.',
      parameters: {
        type: 'object',
        properties: {
          demoPath: { type: 'string', description: 'Demo filename/id from cs_demo_list or relative path inside demos/.' },
          mode: {
            type: 'string',
            enum: ['highlights', 'lowlights'],
            description: 'Detection mode: "highlights" (default) or "lowlights" (funny fail moments: TK, suicide, whiff, team flash, near defuse).',
          },
          player: { type: 'string', description: 'Optional SteamID64 exact match or case-insensitive name substring.' },
          minKills: { type: 'number', description: 'Minimum kills in highlight sequence (1-5, default: 1; ignored in lowlights mode).' },
          maxClips: { type: 'number', description: 'Maximum clips to return (1-20, default: 8).' },
          types: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional tag filters, e.g. ["ACE","4K","ECO_WIN","CLUTCH","KNIFE","NOSCOPE","SMOKE"] or lowlights ["TEAM_KILL","WHIFF","TEAM_FLASH","NEAR_DEFUSE","SUICIDE"].',
          },
          preRollSec: { type: 'number', description: 'Seconds before first highlight action (default: 4).' },
          postRollSec: { type: 'number', description: 'Seconds after last highlight action (default: 3).' },
          maxClipSec: { type: 'number', description: 'Maximum duration per clip in seconds (default: 35).' },
          maxTotalSec: { type: 'number', description: 'Maximum combined duration in seconds (default: 180).' },
          splitGapSec: { type: 'number', description: 'Split wide multi-kill rounds (e.g. 4K/5K) when consecutive kill gap exceeds this many seconds (0 disables; auto-defaults to 12 for 4K/5K/ACE).' },
        },
        required: ['demoPath'],
        additionalProperties: false,
      },
      execute: ({
        demoPath,
        mode = 'highlights',
        player,
        minKills = 1,
        maxClips = 8,
        types,
        preRollSec,
        postRollSec,
        maxClipSec,
        maxTotalSec,
        splitGapSec,
      } = {}) => {
        const demoInfo = resolveSafeDemoPath(demoPath, root);
        const parsed = getCachedSummary(demoInfo, false);
        const safeMode = String(mode || 'highlights').trim().toLowerCase() === 'lowlights' ? 'lowlights' : 'highlights';
        const clampedMinKills = safeMode === 'lowlights' ? 0 : clampInt(minKills, 1, 1, 5);
        const typeList = Array.isArray(types) && types.length > 0 ? types.map(String) : undefined;
        const autoSplit = safeMode === 'highlights' && (clampedMinKills >= 4 || (typeList && typeList.some((t) => /^(4K|5K|ACE)$/i.test(t))));
        const effectiveSplitGapSec = splitGapSec !== undefined
          ? Math.max(0, Number(splitGapSec) || 0)
          : autoSplit ? 12 : 0;
        const highlights = detectHighlights(parsed, {
          mode: safeMode,
          ...(player ? { player: String(player).trim() } : {}),
          minKills: clampedMinKills,
          maxClips: clampInt(maxClips, 8, 1, 20),
          ...(typeList ? { types: typeList } : {}),
          ...(preRollSec !== undefined ? { preRollSec: Number(preRollSec) } : {}),
          ...(postRollSec !== undefined ? { postRollSec: Number(postRollSec) } : {}),
          ...(maxClipSec !== undefined ? { maxClipSec: Number(maxClipSec) } : {}),
          ...(maxTotalSec !== undefined ? { maxTotalSec: Number(maxTotalSec) } : {}),
          ...(effectiveSplitGapSec > 0 ? { splitGapSec: effectiveSplitGapSec } : {}),
        });
        return {
          mode: safeMode,
          demo: {
            fileName: parsed.fileName,
            mapName: parsed.header?.mapName || 'unknown',
            tickrate: parsed.header?.tickrate || 64,
            totalRounds: parsed.stats?.totalRounds || 0,
            ctScore: parsed.stats?.ctScore || 0,
            tScore: parsed.stats?.tScore || 0,
          },
          filter: {
            mode: safeMode,
            player: player ? String(player).trim() : null,
            minKills: clampedMinKills,
            maxClips: clampInt(maxClips, 8, 1, 20),
            types: typeList || null,
            splitGapSec: effectiveSplitGapSec,
          },
          summary: highlights.summary,
          clips: (highlights.clips || []).map(compactClip),
        };
      },
    },
    {
      name: 'cs_demo_render_plan',
      label: 'CS2 Render Plan (Dry Run)',
      description: 'Generate a dry-run storyboard and (for engine="hlae") the exact -insecure CS2/HLAE launch command, .cfg, and mirv_cmd XML preview without launching CS2 or rendering video.',
      promptSnippet: 'cs_demo_render_plan: Dry-run storyboard + HLAE -insecure launch/.cfg/XML preview (no CS2 launch).',
      parameters: {
        type: 'object',
        properties: {
          demoPath: { type: 'string', description: 'Demo filename/id from cs_demo_list or relative path inside demos/.' },
          engine: {
            type: 'string',
            enum: ['hlae', 'radar', 'auto'],
            description: 'Preview engine: "hlae" (default, real first-person CS2 3D POV via -insecure), "radar" (optional 2D overview), or "auto".',
          },
          mode: {
            type: 'string',
            enum: ['highlights', 'lowlights'],
            description: 'Reel mode: "highlights" (default) or "lowlights" (funny fail reel).',
          },
          player: { type: 'string', description: 'Optional player SteamID64 or name substring.' },
          minKills: { type: 'number', description: 'Minimum kills per clip (1-5, default: 1).' },
          maxClips: { type: 'number', description: 'Maximum clips (1-12, default: 6).' },
          types: { type: 'array', items: { type: 'string' }, description: 'Optional highlight/lowlight tag filters.' },
          clipIds: { type: 'array', items: { type: 'string' }, description: 'Optional explicit clip IDs from cs_demo_highlights.' },
          width: { type: 'number', description: 'Output width in pixels (recommended: 1920 for crisp 1080p).' },
          height: { type: 'number', description: 'Output height in pixels (recommended: 1080 for crisp 1080p).' },
          fps: { type: 'number', description: 'Output frame rate (recommended: 60 for smooth FPS motion).' },
          quality: { type: 'string', enum: ['standard', 'high', 'ultra'], description: 'Encoding quality preset (default: "high", CRF/CQ 16).' },
          slowMo: { type: ['boolean', 'object'], description: 'Enable kill slow-motion in HLAE (true or { factor, preSec, postSec, lastKillOnly }).' },
          radarPip: { type: ['boolean', 'object'], description: 'Overlay 2D mini-radar PiP on HLAE 3D clips (true or { position, size, margin }).' },
          transition: { type: 'string', enum: ['none', 'fade', 'fadeblack', 'fadewhite', 'dissolve', 'wipeleft', 'circleopen'], description: 'Optional FFmpeg xfade transition between clips.' },
          titleCard: { type: ['boolean', 'object'], description: 'Optional intro title card overlay (true or { title, subtitle, durationSec }).' },
          aspect: { type: 'string', enum: ['16:9', '9:16'], description: 'Output aspect ratio (default: "16:9"; use "9:16" for vertical shorts).' },
          verticalMode: { type: 'string', enum: ['blur', 'crop'], description: '9:16 vertical framing mode (default: "blur").' },
          preRollSec: { type: 'number', description: 'Seconds before first action (default: 4).' },
          postRollSec: { type: 'number', description: 'Seconds after last action (default: 3).' },
          maxClipSec: { type: 'number', description: 'Max seconds per clip.' },
          maxTotalSec: { type: 'number', description: 'Max combined seconds.' },
          splitGapSec: { type: 'number', description: 'Split wide rounds when consecutive kill gap exceeds N seconds (auto-defaults to 12 for 4K/5K/ACE).' },
          bgm: { type: 'string', description: 'Optional BGM: "none", "compose" (AI original kill-synced track), built-in preset ("pulse", "cinematic", "tense", "auto"), or audio filename inside bgm/.' },
          bgmStyle: { type: 'string', description: 'Optional composition style when bgm="compose": "auto", "epic", "phonk", "trap", "synthwave", "cinematic", or "rock".' },
          bgmBpm: { type: 'number', description: 'Optional BPM override (70-180) when bgm="compose".' },
          bgmKey: { type: 'string', description: 'Optional musical root key override (e.g. "D", "F#", "A", "Bb") when bgm="compose".' },
          bgmScale: { type: 'string', description: 'Optional scale override ("minor", "major", "phrygian", "dorian", "harmonic_minor", "pentatonic_minor") when bgm="compose".' },
          bgmTitle: { type: 'string', description: 'Optional title for the composed BGM track.' },
          bgmVolume: { type: 'number', description: 'BGM mix volume 0..1 (default: 0.25).' },
          bgmDucking: { type: 'boolean', description: 'Lower BGM slightly during loud gunshots/action (default: true).' },
        },
        required: ['demoPath'],
        additionalProperties: false,
      },
      execute: async (args = {}, ctx = {}) => {
        const demoInfo = resolveSafeDemoPath(args.demoPath, root);
        const parsed = getCachedSummary(demoInfo, false);
        const plan = await renderHighlightReel({
          demoPath: demoInfo.path,
          workspaceRoot: root,
          engine: args.engine || 'hlae',
          mode: args.mode || 'highlights',
          player: args.player ? String(args.player).trim() : undefined,
          minKills: clampInt(args.minKills, 1, 1, 5),
          maxClips: clampInt(args.maxClips, 6, 1, 12),
          types: Array.isArray(args.types) && args.types.length > 0 ? args.types.map(String) : undefined,
          clipIds: Array.isArray(args.clipIds) && args.clipIds.length > 0 ? args.clipIds.map(String) : undefined,
          width: args.width ?? 1920,
          height: args.height ?? 1080,
          fps: args.fps ?? 60,
          quality: args.quality || 'high',
          slowMo: args.slowMo,
          radarPip: args.radarPip,
          transition: args.transition,
          titleCard: args.titleCard,
          aspect: args.aspect,
          verticalMode: args.verticalMode,
          preRollSec: args.preRollSec,
          postRollSec: args.postRollSec,
          maxClipSec: args.maxClipSec,
          maxTotalSec: args.maxTotalSec,
          splitGapSec: args.splitGapSec,
          bgm: args.bgm,
          bgmStyle: args.bgmStyle,
          bgmBpm: args.bgmBpm,
          bgmKey: args.bgmKey,
          bgmScale: args.bgmScale,
          bgmTitle: args.bgmTitle,
          bgmVolume: args.bgmVolume,
          bgmDucking: args.bgmDucking,
          parsedDemo: parsed,
          dryRun: true,
          signal: ctx?.signal,
        });
        return {
          dryRun: true,
          engine: plan.engine,
          mode: plan.mode,
          quality: plan.quality,
          aspect: plan.aspect,
          transition: plan.transition,
          slowMo: plan.slowMo,
          radarPip: plan.radarPip,
          titleCard: plan.titleCard,
          demoName: plan.demoName,
          mapName: plan.mapName,
          player: plan.player,
          encoder: plan.encoder,
          width: plan.width,
          height: plan.height,
          fps: plan.fps,
          splitGapSec: plan.splitGapSec,
          bgm: plan.bgm,
          summary: plan.highlights?.summary || null,
          storyboard: plan.storyboard,
          clips: (plan.clips || []).map(compactClip),
          ...(plan.hlaePlan ? { hlaePlan: compactHlaePlan(plan.hlaePlan) } : {}),
        };
      },
    },
    {
      name: 'cs_demo_render',
      label: 'CS2 Demo Render',
      description: 'Render a highlight reel MP4 into renders/ using engine="hlae" (default, real first-person CS2 3D POV in safe -insecure mode) or engine="radar" (optional 2D overview). Streams progress and honors AbortSignal.',
      promptSnippet: 'cs_demo_render: Render real first-person CS2 highlight MP4 to renders/ via safe -insecure hlae (default) or optional radar.',
      parameters: {
        type: 'object',
        properties: {
          demoPath: { type: 'string', description: 'Demo filename/id from cs_demo_list or relative path inside demos/.' },
          engine: {
            type: 'string',
            enum: ['hlae', 'radar', 'auto'],
            description: 'Render engine: "hlae" (default, real first-person CS2 3D POV via -insecure), "radar" (optional 2D overview), or "auto".',
          },
          mode: {
            type: 'string',
            enum: ['highlights', 'lowlights'],
            description: 'Reel mode: "highlights" (default) or "lowlights" (funny fail reel).',
          },
          player: { type: 'string', description: 'Optional player SteamID64 or name substring.' },
          minKills: { type: 'number', description: 'Minimum kills per clip (1-5, default: 1).' },
          maxClips: { type: 'number', description: 'Maximum clips (1-12, default: 6).' },
          types: { type: 'array', items: { type: 'string' }, description: 'Optional highlight/lowlight tag filters.' },
          clipIds: { type: 'array', items: { type: 'string' }, description: 'Optional explicit clip IDs from cs_demo_highlights.' },
          width: { type: 'number', description: 'Output width in pixels (default: 1920 for crisp 1080p).' },
          height: { type: 'number', description: 'Output height in pixels (default: 1080 for crisp 1080p).' },
          fps: { type: 'number', description: 'Output frame rate (default: 60 for smooth FPS motion).' },
          quality: { type: 'string', enum: ['standard', 'high', 'ultra'], description: 'Encoding quality preset (default: "high", CRF/CQ 16).' },
          slowMo: { type: ['boolean', 'object'], description: 'Enable kill slow-motion in HLAE (true or { factor, preSec, postSec, lastKillOnly }).' },
          radarPip: { type: ['boolean', 'object'], description: 'Overlay 2D mini-radar PiP on HLAE 3D clips (true or { position, size, margin }).' },
          transition: { type: 'string', enum: ['none', 'fade', 'fadeblack', 'fadewhite', 'dissolve', 'wipeleft', 'circleopen'], description: 'Optional FFmpeg xfade transition between clips.' },
          titleCard: { type: ['boolean', 'object'], description: 'Optional intro title card overlay (true or { title, subtitle, durationSec }).' },
          aspect: { type: 'string', enum: ['16:9', '9:16'], description: 'Output aspect ratio (default: "16:9"; use "9:16" for vertical shorts).' },
          verticalMode: { type: 'string', enum: ['blur', 'crop'], description: '9:16 vertical framing mode (default: "blur").' },
          outputName: { type: 'string', description: 'Optional output .mp4 filename (basename only, saved inside renders/).' },
          preRollSec: { type: 'number', description: 'Seconds before first action (default: 4).' },
          postRollSec: { type: 'number', description: 'Seconds after last action (default: 3).' },
          maxClipSec: { type: 'number', description: 'Max seconds per clip.' },
          maxTotalSec: { type: 'number', description: 'Max combined seconds.' },
          splitGapSec: { type: 'number', description: 'Split wide rounds when consecutive kill gap exceeds N seconds (auto-defaults to 12 for 4K/5K/ACE).' },
          bgm: { type: 'string', description: 'Optional BGM: "none", "compose" (AI original kill-synced track), built-in preset ("pulse", "cinematic", "tense", "auto"), or audio filename inside bgm/.' },
          bgmStyle: { type: 'string', description: 'Optional composition style when bgm="compose": "auto", "epic", "phonk", "trap", "synthwave", "cinematic", or "rock".' },
          bgmBpm: { type: 'number', description: 'Optional BPM override (70-180) when bgm="compose".' },
          bgmKey: { type: 'string', description: 'Optional musical root key override (e.g. "D", "F#", "A", "Bb") when bgm="compose".' },
          bgmScale: { type: 'string', description: 'Optional scale override ("minor", "major", "phrygian", "dorian", "harmonic_minor", "pentatonic_minor") when bgm="compose".' },
          bgmTitle: { type: 'string', description: 'Optional title for the composed BGM track.' },
          bgmVolume: { type: 'number', description: 'BGM mix volume 0..1 (default: 0.25).' },
          bgmDucking: { type: 'boolean', description: 'Lower BGM slightly during loud gunshots/action (default: true).' },
        },
        required: ['demoPath'],
        additionalProperties: false,
      },
      execute: async (args = {}, ctx = {}) => {
        if (ctx?.signal?.aborted) {
          return abortResult('CS2 highlight render aborted before starting.');
        }

        const demoInfo = resolveSafeDemoPath(args.demoPath, root);
        const safeOutputName = validateOutputName(args.outputName);
        const rawEngine = String(args.engine || 'hlae').trim().toLowerCase();
        if (rawEngine !== 'radar' && rawEngine !== 'hlae' && rawEngine !== 'auto') {
          throw new Error(`Invalid engine "${args.engine}". Use "hlae", "radar", or "auto".`);
        }

        const parsed = getCachedSummary(demoInfo, false);
        const onUpdate = typeof ctx?.onUpdate === 'function' ? ctx.onUpdate : null;
        let lastStage = '';
        let lastPercent = -PROGRESS_EMIT_STEP;

        try {
          const result = await renderHighlightReel({
            demoPath: demoInfo.path,
            workspaceRoot: root,
            engine: rawEngine,
            mode: args.mode || 'highlights',
            player: args.player ? String(args.player).trim() : undefined,
            minKills: clampInt(args.minKills, 1, 1, 5),
            maxClips: clampInt(args.maxClips, 6, 1, 12),
            types: Array.isArray(args.types) && args.types.length > 0 ? args.types.map(String) : undefined,
            clipIds: Array.isArray(args.clipIds) && args.clipIds.length > 0 ? args.clipIds.map(String) : undefined,
            width: args.width ?? 1920,
            height: args.height ?? 1080,
            fps: args.fps ?? 60,
            quality: args.quality || 'high',
            slowMo: args.slowMo,
            radarPip: args.radarPip,
            transition: args.transition,
            titleCard: args.titleCard,
            aspect: args.aspect,
            verticalMode: args.verticalMode,
            outputName: safeOutputName,
            preRollSec: args.preRollSec,
            postRollSec: args.postRollSec,
            maxClipSec: args.maxClipSec,
            maxTotalSec: args.maxTotalSec,
            splitGapSec: args.splitGapSec,
            bgm: args.bgm,
            bgmStyle: args.bgmStyle,
            bgmBpm: args.bgmBpm,
            bgmKey: args.bgmKey,
            bgmScale: args.bgmScale,
            bgmTitle: args.bgmTitle,
            bgmVolume: args.bgmVolume,
            bgmDucking: args.bgmDucking,
            parsedDemo: parsed,
            dryRun: false,
            signal: ctx?.signal,
            onProgress: (info) => {
              if (!onUpdate) return;
              const pct = Number(info?.percent) || 0;
              const stage = String(info?.stage || '');
              if (stage !== lastStage || pct >= 100 || pct - lastPercent >= PROGRESS_EMIT_STEP) {
                lastStage = stage;
                lastPercent = pct;
                onUpdate({
                  content: `[${pct}%] ${info?.message || stage}`,
                  details: info,
                });
              }
            },
          });

          return {
            ok: true,
            engine: result.engine,
            demoName: result.demoName,
            mapName: result.mapName,
            player: result.player,
            encoder: result.encoder,
            concatMethod: result.concatMethod,
            bgm: result.bgm,
            outputFileName: result.outputFileName,
            outputPath: join('renders', result.outputFileName),
            thumbnailPath: join('renders', result.thumbnailFileName),
            storyboardPath: join('renders', result.storyboardFileName),
            outputUrl: result.outputUrl,
            thumbnailUrl: result.thumbnailUrl,
            storyboardUrl: result.storyboardUrl,
            durationSec: result.durationSec,
            sizeBytes: result.sizeBytes,
            sizeMB: toMB(result.sizeBytes),
            probe: result.probe,
            clipCount: (result.clips || []).length,
            clips: result.clips || [],
          };
        } catch (err) {
          if (err?.name === 'AbortError' || ctx?.signal?.aborted) {
            return abortResult();
          }
          throw err;
        }
      },
    },
    {
      name: 'cs_demo_compose_bgm',
      label: 'CS2 Compose Original BGM',
      description: 'Compose and synthesize an original royalty-free 48kHz stereo WAV saved in bgm/. Supports custom melodyNotes, bassNotes, chordProgression, bpm, key, scale, and automatic kill-timestamp riser/sub-drop syncing from a demo.',
      promptSnippet: 'cs_demo_compose_bgm: Compose an original 48kHz stereo WAV into bgm/ (custom melody/chords or demo kill-sync).',
      parameters: {
        type: 'object',
        properties: {
          style: { type: 'string', description: 'Composition style: "auto", "epic", "phonk", "trap", "synthwave", "cinematic", or "rock".' },
          mood: { type: 'string', description: 'Alias for style (e.g. "epic", "phonk", "cinematic").' },
          title: { type: 'string', description: 'Optional track title.' },
          bpm: { type: 'number', description: 'Tempo in BPM (70-180).' },
          key: { type: 'string', description: 'Root musical key (e.g. "D", "F#", "A", "Bb", "C").' },
          scale: {
            type: 'string',
            enum: ['minor', 'major', 'phrygian', 'dorian', 'harmonic_minor', 'pentatonic_minor'],
            description: 'Musical scale.',
          },
          chordProgression: {
            type: 'array',
            items: { type: 'string' },
            description: 'Roman numeral chord progression (up to 8 bars), e.g. ["i","VI","III","VII"].',
          },
          melodyNotes: {
            type: 'array',
            items: { type: ['string', 'null'] },
            description: 'Custom 16th-note step melody array (e.g. ["D4", null, "F4", "A4", "-"]). Null or "-" represents rests.',
          },
          bassNotes: {
            type: 'array',
            items: { type: ['string', 'null'] },
            description: 'Optional custom 16th-note bassline array (e.g. ["D2", null, null, null]).',
          },
          drumDensity: { type: 'number', description: 'Drum density multiplier (0.2-1.5, default: 1.0).' },
          energyCurve: {
            type: 'string',
            enum: ['build', 'flat', 'wave', 'climax'],
            description: 'Overall arrangement energy curve (default: "climax").',
          },
          durationSec: { type: 'number', description: 'Track duration in seconds (2-300). Auto-derived when demoPath is provided.' },
          killTimestampsSec: {
            type: 'array',
            items: { type: 'number' },
            description: 'Explicit video-timeline kill timestamps (seconds) for riser/sub-drop sync.',
          },
          syncKills: { type: 'boolean', description: 'Enable risers and sub-drops synced to kills (default: true).' },
          seed: { type: ['number', 'string'], description: 'Optional deterministic seed for procedural melody/drums.' },
          fileName: { type: 'string', description: 'Optional plain .wav filename saved inside bgm/.' },
          demoPath: { type: 'string', description: 'Optional demo filename/id from cs_demo_list to auto-derive kill timestamps, duration, and style.' },
          player: { type: 'string', description: 'Optional player filter when deriving from demoPath.' },
          minKills: { type: 'number', description: 'Minimum kills per clip when deriving from demoPath (1-5, default: 1).' },
          types: { type: 'array', items: { type: 'string' }, description: 'Optional highlight tag filters when deriving from demoPath.' },
          clipIds: { type: 'array', items: { type: 'string' }, description: 'Optional explicit clip IDs when deriving from demoPath.' },
          splitGapSec: { type: 'number', description: 'Optional gap threshold to split wide rounds when deriving from demoPath (auto-defaults to 12 for 4K/5K/ACE).' },
        },
        additionalProperties: false,
      },
      execute: async (args = {}) => {
        let analyzed = null;
        let derivedDemoName = null;

        if (args.demoPath) {
          const demoInfo = resolveSafeDemoPath(args.demoPath, root);
          const parsed = getCachedSummary(demoInfo, false);
          derivedDemoName = parsed.fileName;
          const clampedMinKills = clampInt(args.minKills, 1, 1, 5);
          const typeList = Array.isArray(args.types) && args.types.length > 0 ? args.types.map(String) : undefined;
          const autoSplit = clampedMinKills >= 4 || (typeList && typeList.some((t) => /^(4K|5K|ACE)$/i.test(t)));
          const effectiveSplitGapSec = args.splitGapSec !== undefined
            ? Math.max(0, Number(args.splitGapSec) || 0)
            : autoSplit ? 12 : 0;
          const hasExplicitClipIds = Array.isArray(args.clipIds) && args.clipIds.length > 0;
          let highlights = detectHighlights(parsed, {
            ...(args.player ? { player: String(args.player).trim() } : {}),
            minKills: clampedMinKills,
            maxClips: hasExplicitClipIds ? 50 : 12,
            ...(typeList ? { types: typeList } : {}),
            ...(effectiveSplitGapSec > 0 ? { splitGapSec: effectiveSplitGapSec } : {}),
          });
          if (hasExplicitClipIds) {
            const wanted = new Set(args.clipIds.map(String));
            const filtered = highlights.clips.filter((c) => wanted.has(String(c.id)));
            if (filtered.length === 0) {
              throw new Error(`None of the requested clipIds (${args.clipIds.join(', ')}) matched detected highlights.`);
            }
            highlights = {
              clips: filtered,
              summary: {
                totalCandidates: highlights.summary.totalCandidates,
                selectedCount: filtered.length,
                totalDurationSec: Math.round(filtered.reduce((s, c) => s + (c.durationSec || 0), 0) * 100) / 100,
              },
            };
          }
          if (highlights.clips.length === 0) {
            throw new Error(`No highlights found in ${parsed.fileName} to derive BGM timings.`);
          }
          const storyboard = buildStoryboard(parsed, highlights);
          analyzed = analyzeStoryboardForBgm(storyboard);
        }

        const rawStyle = String(args.style || args.mood || '').trim().toLowerCase();
        const style = rawStyle && rawStyle !== 'auto'
          ? rawStyle
          : (analyzed?.recommendedStyle || 'epic');
        const durationSec = args.durationSec !== undefined && args.durationSec !== null
          ? Number(args.durationSec)
          : (analyzed?.durationSec ?? 20);
        const killTimestampsSec = Array.isArray(args.killTimestampsSec)
          ? args.killTimestampsSec
          : analyzed?.killTimestampsSec;

        const composed = composeOriginalBgm({
          durationSec,
          style,
          ...(args.title ? { title: String(args.title) } : {}),
          ...(args.bpm !== undefined ? { bpm: Number(args.bpm) } : {}),
          ...(args.key ? { key: String(args.key) } : {}),
          ...(args.scale ? { scale: String(args.scale) } : {}),
          ...(Array.isArray(args.chordProgression) && args.chordProgression.length > 0 ? { chordProgression: args.chordProgression } : {}),
          ...(Array.isArray(args.melodyNotes) && args.melodyNotes.length > 0 ? { melodyNotes: args.melodyNotes } : {}),
          ...(Array.isArray(args.bassNotes) && args.bassNotes.length > 0 ? { bassNotes: args.bassNotes } : {}),
          ...(args.drumDensity !== undefined ? { drumDensity: Number(args.drumDensity) } : {}),
          ...(args.energyCurve ? { energyCurve: args.energyCurve } : {}),
          ...(killTimestampsSec ? { killTimestampsSec } : {}),
          ...(args.syncKills !== undefined ? { syncKills: Boolean(args.syncKills) } : {}),
          ...(args.seed !== undefined ? { seed: args.seed } : {}),
        });

        const saved = saveComposedBgm({
          workspaceRoot: root,
          fileName: args.fileName,
          wavBuffer: composed.wavBuffer,
        });

        return {
          ok: true,
          id: saved.id,
          name: saved.name,
          fileName: saved.id,
          path: join('bgm', saved.id),
          url: saved.url,
          durationSec: composed.durationSec,
          sampleRate: composed.sampleRate,
          channels: composed.channels,
          sizeBytes: saved.sizeBytes,
          sizeMB: toMB(saved.sizeBytes),
          score: composed.score,
          ...(analyzed ? { demoAnalysis: { demoName: derivedDemoName, ...analyzed } } : {}),
        };
      },
    },
    {
      name: 'cs_demo_apply_bgm',
      label: 'CS2 Remix Video BGM',
      description: 'Remix an existing rendered MP4 inside renders/ with a preset, local audio file, or "compose" original kill-synced BGM in <1s (lossless video copy, no CS2 relaunch).',
      promptSnippet: 'cs_demo_apply_bgm: Remix an existing renders/*.mp4 with preset, local file, or "compose" BGM without relaunching CS2.',
      parameters: {
        type: 'object',
        properties: {
          videoPath: { type: 'string', description: 'Source .mp4 filename or relative subpath strictly inside renders/.' },
          outputName: { type: 'string', description: 'Optional output .mp4 basename inside renders/ (defaults to <stem>_bgm.mp4).' },
          bgm: { type: 'string', description: 'BGM selection: "compose" (default, AI original kill-synced track), "none", preset ("pulse", "cinematic", "tense", "auto"), or audio filename inside bgm/.' },
          bgmStyle: { type: 'string', description: 'Composition style when bgm="compose": "auto", "epic", "phonk", "trap", "synthwave", "cinematic", or "rock".' },
          bgmBpm: { type: 'number', description: 'Optional BPM override (70-180) when bgm="compose".' },
          bgmKey: { type: 'string', description: 'Optional musical root key override when bgm="compose".' },
          bgmScale: { type: 'string', description: 'Optional scale override ("minor", "major", "phrygian", "dorian", "harmonic_minor", "pentatonic_minor") when bgm="compose".' },
          bgmTitle: { type: 'string', description: 'Optional title for the composed BGM track.' },
          bgmSeed: { type: ['number', 'string'], description: 'Optional deterministic seed when bgm="compose".' },
          bgmVolume: { type: 'number', description: 'BGM mix volume 0..1 (default: 0.25).' },
          bgmDucking: { type: 'boolean', description: 'Lower BGM slightly during loud gunshots/action (default: true).' },
        },
        required: ['videoPath'],
        additionalProperties: false,
      },
      execute: async (args = {}, ctx = {}) => {
        if (ctx?.signal?.aborted) {
          return abortResult('BGM remix aborted before starting.');
        }
        const safeVideo = resolveSafeRenderPath(args.videoPath, root);
        if (extname(safeVideo.realPath).toLowerCase() !== '.mp4') {
          throw new Error('Only .mp4 rendered videos are supported for BGM remixing.');
        }
        const safeOutputName = validateOutputName(args.outputName);
        try {
          const result = await applyBgmToRenderedVideo({
            videoPath: safeVideo.realPath,
            outputName: safeOutputName,
            bgm: args.bgm || 'compose',
            bgmStyle: args.bgmStyle,
            bgmBpm: args.bgmBpm,
            bgmKey: args.bgmKey,
            bgmScale: args.bgmScale,
            bgmSeed: args.bgmSeed,
            bgmTitle: args.bgmTitle,
            bgmVolume: args.bgmVolume,
            bgmDucking: args.bgmDucking,
            workspaceRoot: root,
            signal: ctx?.signal,
          });
          const relStoryboard = result.storyboardPath
            ? relativePath(root, result.storyboardPath)
            : null;
          return {
            ok: true,
            outputFileName: result.outputFileName,
            outputPath: join('renders', result.outputFileName),
            outputUrl: result.outputUrl,
            storyboardPath: relStoryboard && !relStoryboard.startsWith('..') && !isAbsolute(relStoryboard)
              ? relStoryboard
              : null,
            durationSec: result.durationSec,
            sizeBytes: result.sizeBytes,
            sizeMB: toMB(result.sizeBytes),
            bgm: result.bgm,
            probe: result.probe,
          };
        } catch (err) {
          if (err?.name === 'AbortError' || ctx?.signal?.aborted) {
            return abortResult('BGM remix cancelled.');
          }
          throw err;
        }
      },
    },
    {
      name: 'cs_demo_probe',
      label: 'CS2 Video Probe',
      description: 'Inspect rendered video metadata inside renders/ using ffprobe (duration, format, codec, resolution, fps, audio, file size).',
      promptSnippet: 'cs_demo_probe: Inspect rendered MP4 metadata in renders/ via ffprobe.',
      parameters: {
        type: 'object',
        properties: {
          videoPath: { type: 'string', description: 'Video filename or relative subpath strictly inside renders/.' },
        },
        required: ['videoPath'],
        additionalProperties: false,
      },
      execute: async ({ videoPath } = {}) => {
        const safeVideo = resolveSafeRenderPath(videoPath, root);
        const env = detectCsDemoEnv({ workspaceRoot: root });
        if (!env.ffprobe?.available || !env.ffprobe.path) {
          throw new Error('ffprobe is not available. Place portable FFmpeg/ffprobe under tools-bin/ffmpeg/bin/ or set FFMPEG_PATH.');
        }
        const probe = await probeVideo(safeVideo.realPath, env.ffprobe.path);
        return {
          path: safeVideo.displayPath,
          fileName: safeVideo.fileName,
          format: probe.format,
          sizeBytes: probe.sizeBytes,
          sizeMB: toMB(probe.sizeBytes),
          durationSec: probe.durationSec,
          bitRate: probe.bitRate,
          video: probe.video,
          audio: probe.audio,
        };
      },
    },
    {
      name: 'cs_demo_coach_report',
      label: 'CS2 AI Coach Report',
      description: 'Generate a tactical esports coach review report for a CS2 .dem replay: opening duel winrate, trade rate, kill/death spatial heatmap zones, Top 3 mistake rounds, and coaching recommendations (Markdown + structured metrics).',
      promptSnippet: 'cs_demo_coach_report: Generate tactical CS2 esports coach review report (heat zones, opening duels, Top 3 mistake rounds).',
      parameters: {
        type: 'object',
        properties: {
          demoPath: { type: 'string', description: 'Demo filename or allowed path from cs_demo_list.' },
          player: { type: 'string', description: 'Optional target player name or SteamID64.' },
        },
        required: ['demoPath'],
        additionalProperties: false,
      },
      execute: async ({ demoPath, player } = {}) => {
        const safeDemo = resolveSafeDemoPath(demoPath, root);
        const summary = getCachedSummary(safeDemo.realPath);
        const report = buildCoachReport(summary, { player: player || '' });
        return {
          demo: safeDemo.displayPath,
          player: report.player,
          combat: report.combat,
          heatmaps: {
            topKillZones: report.heatmaps.kills.topZones,
            topDeathZones: report.heatmaps.deaths.topZones,
          },
          topMistakeRounds: report.topMistakeRounds,
          recommendations: report.recommendations,
          markdown: report.markdown,
        };
      },
    },
    {
      name: 'cs_demo_montage',
      label: 'CS2 Season Montage Planner',
      description: 'Plan a multi-demo CS2 season highlight montage across multiple .dem files: selects top ranked clips by player/minKills/tags and outputs cumulative timeline + beat-sync kill timestamps for unified BGM.',
      promptSnippet: 'cs_demo_montage: Build a multi-demo CS2 season montage timeline with beat-sync kill timestamps.',
      parameters: {
        type: 'object',
        properties: {
          demoPaths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of demo paths/filenames. Defaults to latest discovered demos.'
          },
          player: { type: 'string', description: 'Optional player name or SteamID64 filter.' },
          minKills: { type: 'number', minimum: 1, maximum: 5, description: 'Minimum kills per clip (default: 3).' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Optional highlight tags (e.g. AWP, CLUTCH, NOSCOPE, WALLBANG).' },
          maxClips: { type: 'number', minimum: 1, maximum: 24, description: 'Max clips in montage (default: 8).' },
        },
        additionalProperties: false,
      },
      execute: async ({ demoPaths, player, minKills = 3, tags = [], maxClips = 8 } = {}) => {
        let resolvedPaths = [];
        if (Array.isArray(demoPaths) && demoPaths.length > 0) {
          resolvedPaths = demoPaths.map((p) => resolveSafeDemoPath(p, root).realPath);
        } else {
          const all = listAvailableDemos({ workspaceRoot: root, includeSteamReplays: true });
          resolvedPaths = all.slice(0, 6).map((d) => d.path);
        }
        return buildSeasonMontagePlan({
          demoPaths: resolvedPaths,
          player: player || '',
          minKills,
          tags,
          maxClips,
          parseSummaryFn: (p) => getCachedSummary(p),
        });
      },
    },
  ];
}
