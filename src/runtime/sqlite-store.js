// SQLite-backed SessionStore, RenderJobStore, and MemoryRepository built on `node:sqlite`.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SessionTree, normalizeTitleSource, normalizeSessionTags } from './session-tree.js';
import {
  DEFAULT_SESSION_TITLE,
  MAX_SESSION_TITLE_LEN,
  normalizeManualTitle
} from './session-title.js';
import {
  escapeLikePattern,
  extractEntrySearchText,
  openAppDatabase
} from './sqlite-db.js';
import { fuseHybridMemoryResults } from './memory-semantic.js';

const DEFAULT_TITLE = DEFAULT_SESSION_TITLE;
const INTERRUPTED_MESSAGE = '服务重启导致渲染中断，可重试继续';
const MAX_MEMORY_CONTENT_CHARS = 8000;
const MAX_MEMORY_KEY_CHARS = 120;
const MAX_MEMORY_TAGS = 20;
const MAX_PROMPT_SUMMARY_CHARS = 2000;

function normalizeSessionMode(mode) {
  return mode === 'chat' ? 'chat' : 'project';
}

function normalizeWorkspaceId(workspaceId, mode) {
  if (mode === 'chat') return null;
  if (typeof workspaceId === 'string') {
    const trimmed = workspaceId.trim();
    return trimmed ? trimmed : null;
  }
  return null;
}

/**
 * Unwrap either an `openAppDatabase()` handle or a raw `DatabaseSync` instance.
 * @param {any} dbHandle
 * @returns {import('node:sqlite').DatabaseSync}
 */
function resolveRawDb(dbHandle) {
  const raw = dbHandle?.db ?? dbHandle;
  if (!raw || typeof raw.prepare !== 'function' || typeof raw.exec !== 'function') {
    throw new TypeError('Invalid SQLite database handle.');
  }
  return raw;
}

/**
 * Execute `fn` inside an atomic `BEGIN IMMEDIATE` transaction with rollback on error.
 * @template T
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {() => T} fn
 * @returns {T}
 */
function runInTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Preserve the original error if rollback cannot execute.
    }
    throw error;
  }
}

/**
 * Safely parse JSON with a fallback value.
 * @param {string | null | undefined} raw
 * @param {any} fallback
 * @returns {any}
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
 * Cleanly truncate text to a single-line title matching SessionTree semantics.
 * @param {any} value
 * @param {number} [maxLen]
 * @returns {string}
 */
function singleLineTruncate(value, maxLen = 60) {
  const normalized = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/**
 * Derive a session title from a user message entry when available.
 * @param {any} entry
 * @returns {string}
 */
function deriveTitleFromEntry(entry) {
  if (entry?.type !== 'message' || entry.message?.role !== 'user') return '';
  const content = entry.message.content;
  if (typeof content === 'string') {
    return singleLineTruncate(content, 60);
  }
  if (Array.isArray(content)) {
    const text = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join(' ');
    return singleLineTruncate(text, 60);
  }
  return '';
}

/**
 * Build a concise ~120-char single-line snippet centered around the match.
 * @param {string} text
 * @param {string} query
 * @param {number} [maxLen]
 * @returns {string}
 */
function buildSnippet(text, query, maxLen = 120) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  if (flat.length <= maxLen) return flat;

  const lowerFlat = flat.toLowerCase();
  const trimmed = String(query ?? '').trim();
  const lowerQuery = trimmed.toLowerCase();

  let matchIdx = lowerQuery ? lowerFlat.indexOf(lowerQuery) : -1;
  let matchLen = lowerQuery.length;

  if (matchIdx < 0 && trimmed) {
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      const idx = lowerFlat.indexOf(token.toLowerCase());
      if (idx >= 0) {
        matchIdx = idx;
        matchLen = token.length;
        break;
      }
    }
  }

  if (matchIdx < 0) {
    return `${flat.slice(0, maxLen - 1).trimEnd()}…`;
  }

  const contextBefore = Math.max(0, Math.floor((maxLen - Math.min(matchLen, maxLen)) / 2));
  let start = Math.max(0, matchIdx - contextBefore);
  let end = Math.min(flat.length, start + maxLen);
  if (end - start < maxLen && start > 0) {
    start = Math.max(0, end - maxLen);
  }

  const prefix = start > 0 ? '…' : '';
  const suffix = end < flat.length ? '…' : '';
  return `${prefix}${flat.slice(start, end).trim()}${suffix}`;
}

/**
 * Quote a token for FTS5 trigram phrase matching so punctuation never breaks syntax.
 * @param {string} token
 * @returns {string}
 */
const MAX_SEARCH_QUERY_CHARS = 512;
const MAX_SEARCH_TOKENS = 16;
const MAX_MEMORY_TAG_CHARS = 64;

function stripMemoryBlockTags(value) {
  let text = String(value ?? '').replace(/\s+/g, ' ').trim();
  let prev;
  do {
    prev = text;
    text = text.replace(/<\s*\/?\s*long_term_memory\b[^>]*>/gi, '');
  } while (text !== prev);
  return text.replace(/\s+/g, ' ').trim();
}

function normalizeSearchQuery(rawQuery) {
  return String(rawQuery ?? '').replace(/\0/g, '').trim().slice(0, MAX_SEARCH_QUERY_CHARS);
}

function tokenizeSearchQuery(trimmedQuery) {
  const seen = new Set();
  const tokens = [];
  for (const raw of trimmedQuery.split(/\s+/)) {
    if (!raw) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(raw);
    if (tokens.length >= MAX_SEARCH_TOKENS) break;
  }
  return tokens;
}

function quoteFtsToken(token) {
  return `"${token.replace(/"/g, '""')}"`;
}

/**
 * Build an FTS5 trigram MATCH expression when all tokens are at least 3 code points long.
 * Returns `null` when LIKE fallback should be used instead.
 * @param {string} trimmedQuery
 * @returns {string | null}
 */
function buildFtsMatchQuery(trimmedQuery) {
  if (Array.from(trimmedQuery).length < 3) return null;
  const tokens = tokenizeSearchQuery(trimmedQuery);
  if (!tokens.length || tokens.some((token) => Array.from(token).length < 3)) {
    return null;
  }
  return tokens.map(quoteFtsToken).join(' ');
}

/**
 * Extract role string from a stored JSON entry payload (used on LIKE fallback paths).
 * @param {string} payloadJson
 * @param {string} fallbackType
 * @returns {string}
 */
function extractRoleFromPayload(payloadJson, fallbackType) {
  const parsed = safeJsonParse(payloadJson, null);
  if (parsed?.type === 'message' && typeof parsed.message?.role === 'string') {
    return parsed.message.role;
  }
  return typeof parsed?.type === 'string' ? parsed.type : (fallbackType || '');
}

/**
 * SQLite-backed SessionStore implementing the full `JsonlSessionStore` contract
 * plus FTS5/LIKE message search and idempotent JSONL migration.
 */
export class SqliteSessionStore {
  /**
   * @param {Object} [options]
   * @param {{ db: import('node:sqlite').DatabaseSync, dbPath: string, close: () => void }} [options.db]
   * @param {string} [options.dbPath]
   * @param {string} [options.sessionDir]
   * @param {string} [options.cwd]
   * @param {string} [options.workspaceRoot]
   */
  constructor({
    db,
    dbPath,
    sessionDir = '.agent-sessions',
    cwd = process.cwd(),
    workspaceRoot
  } = {}) {
    this.cwd = cwd;
    this.workspaceRoot = workspaceRoot || cwd || process.cwd();
    this.sessionDir = path.resolve(this.workspaceRoot, sessionDir);
    this.dbPath = dbPath;
    this._dbHandle = db || null;
    this._ownsDb = !db;
  }

  /**
   * Lazily open the SQLite database handle if one was not injected.
   * @returns {{ db: import('node:sqlite').DatabaseSync, dbPath: string, close: () => void }}
   */
  _ensureDb() {
    if (!this._dbHandle) {
      this._dbHandle = openAppDatabase({
        dbPath: this.dbPath,
        workspaceRoot: this.workspaceRoot
      });
      this._ownsDb = true;
    }
    return this._dbHandle;
  }

  /**
   * Return the underlying `{ db, dbPath, close }` handle (opening lazily if needed).
   * @returns {{ db: import('node:sqlite').DatabaseSync, dbPath: string, close: () => void }}
   */
  getDbHandle() {
    return this._ensureDb();
  }

  async init() {
    this._ensureDb();
  }

  /**
   * @param {string} sessionId
   * @returns {boolean}
   */
  _existsSync(sessionId) {
    const { db } = this._ensureDb();
    const row = db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(String(sessionId));
    return Boolean(row);
  }

  /**
   * @param {string} sessionId
   * @returns {Promise<boolean>}
   */
  async exists(sessionId) {
    return this._existsSync(sessionId);
  }

  /**
   * @param {string} sessionId
   * @returns {Promise<SessionTree>}
   */
  async load(sessionId) {
    const id = String(sessionId);
    const { db } = this._ensureDb();
    const sessionRow = db
      .prepare('SELECT id, created_at, cwd, parent_session_id, title, title_source, leaf_id, mode, workspace_id, pinned, archived, tags_json FROM sessions WHERE id = ?')
      .get(id);

    if (!sessionRow) {
      return SessionTree.create(id, this.cwd);
    }

    const entryRows = db
      .prepare('SELECT payload_json FROM session_entries WHERE session_id = ? ORDER BY seq ASC')
      .all(id);

    const mode = normalizeSessionMode(sessionRow.mode);
    const workspaceId = normalizeWorkspaceId(sessionRow.workspace_id, mode);
    const cwd = mode === 'chat' ? '' : (sessionRow.cwd || this.cwd);
    const titleSource = normalizeTitleSource(sessionRow.title_source);
    const storedTitle = typeof sessionRow.title === 'string' ? sessionRow.title.trim() : '';
    const hasExplicitTitle =
      (titleSource === 'llm' || titleSource === 'manual') &&
      Boolean(storedTitle) &&
      storedTitle !== DEFAULT_TITLE;
    const pinned = Boolean(sessionRow.pinned);
    const archived = Boolean(sessionRow.archived);
    const tags = normalizeSessionTags(safeJsonParse(sessionRow.tags_json, []));

    const header = {
      type: 'session',
      version: 3,
      id: sessionRow.id,
      createdAt: sessionRow.created_at,
      cwd,
      mode,
      workspaceId,
      ...(sessionRow.parent_session_id ? { parentSessionId: sessionRow.parent_session_id } : {}),
      ...(hasExplicitTitle ? { title: storedTitle, titleSource } : {}),
      ...(pinned ? { pinned: true } : {}),
      ...(archived ? { archived: true } : {}),
      ...(tags.length > 0 ? { tags } : {})
    };

    const lines = [JSON.stringify(header), ...entryRows.map((row) => row.payload_json)];
    const tree = SessionTree.fromJsonl(lines.join('\n'), id, cwd);
    if (sessionRow.leaf_id === null) {
      tree.leafId = null;
    } else if (typeof sessionRow.leaf_id === 'string' && sessionRow.leaf_id && tree.byId?.has(sessionRow.leaf_id)) {
      tree.leafId = sessionRow.leaf_id;
    }
    return tree;
  }

  /**
   * Atomically replace a session's rows and FTS index entries.
   * @param {SessionTree} tree
   */
  _saveTreeSync(tree) {
    const { db } = this._ensureDb();
    const header = tree.getHeader();
    const sessionId = String(header.id);
    const now = new Date().toISOString();
    const derivedTitle = tree.getTitle() || DEFAULT_TITLE;
    const incomingTitleSource = normalizeTitleSource(header.titleSource);
    const incomingHeaderTitle = typeof header.title === 'string'
      ? normalizeManualTitle(header.title, MAX_SESSION_TITLE_LEN)
      : '';
    const leafId = tree.getLeafId() ?? null;
    const entries = Array.isArray(tree.entries) ? tree.entries : [];

    const mode = normalizeSessionMode(header.mode);
    const workspaceId = normalizeWorkspaceId(header.workspaceId, mode);
    const cwd = mode === 'chat' ? '' : (header.cwd || this.cwd);

    runInTransaction(db, () => {
      const existingRow = db
        .prepare('SELECT title, title_source, pinned, archived, tags_json FROM sessions WHERE id = ?')
        .get(sessionId);
      const existingTitleSource = normalizeTitleSource(existingRow?.title_source);
      const existingTitle = typeof existingRow?.title === 'string' ? existingRow.title.trim() : '';

      let title = derivedTitle;
      let titleSource = 'auto';
      if ((incomingTitleSource === 'llm' || incomingTitleSource === 'manual') && incomingHeaderTitle) {
        title = incomingHeaderTitle;
        titleSource = incomingTitleSource;
      } else if (
        (existingTitleSource === 'llm' || existingTitleSource === 'manual') &&
        existingTitle
      ) {
        title = existingTitle;
        titleSource = existingTitleSource;
      }

      const pinned = header.pinned !== undefined
        ? (header.pinned ? 1 : 0)
        : (existingRow?.pinned ? 1 : 0);
      const archived = header.archived !== undefined
        ? (header.archived ? 1 : 0)
        : (existingRow?.archived ? 1 : 0);
      const tagsJson = header.tags !== undefined
        ? JSON.stringify(normalizeSessionTags(header.tags))
        : (typeof existingRow?.tags_json === 'string' ? existingRow.tags_json : '[]');

      db.prepare(`
        INSERT INTO sessions (id, created_at, updated_at, cwd, parent_session_id, title, title_source, leaf_id, entry_count, mode, workspace_id, pinned, archived, tags_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          cwd = excluded.cwd,
          parent_session_id = excluded.parent_session_id,
          title = excluded.title,
          title_source = excluded.title_source,
          leaf_id = excluded.leaf_id,
          entry_count = excluded.entry_count,
          mode = excluded.mode,
          workspace_id = excluded.workspace_id,
          pinned = excluded.pinned,
          archived = excluded.archived,
          tags_json = excluded.tags_json
      `).run(
        sessionId,
        header.createdAt || now,
        now,
        cwd,
        header.parentSessionId ?? null,
        title,
        titleSource,
        leafId,
        entries.length,
        mode,
        workspaceId,
        pinned,
        archived,
        tagsJson
      );

      db.prepare('DELETE FROM session_entries WHERE session_id = ?').run(sessionId);
      db.prepare('DELETE FROM session_entries_fts WHERE session_id = ?').run(sessionId);

      const insertEntry = db.prepare(`
        INSERT INTO session_entries (session_id, seq, id, parent_id, type, timestamp, payload_json, search_text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertFts = db.prepare(`
        INSERT INTO session_entries_fts (session_id, entry_id, role, content)
        VALUES (?, ?, ?, ?)
      `);

      for (let seq = 0; seq < entries.length; seq += 1) {
        const entry = entries[seq];
        const { role, text } = extractEntrySearchText(entry);
        insertEntry.run(
          sessionId,
          seq,
          String(entry.id),
          entry.parentId ?? null,
          String(entry.type),
          Number(entry.timestamp) || Date.now(),
          JSON.stringify(entry),
          text
        );
        if (text) {
          insertFts.run(sessionId, String(entry.id), role, text);
        }
      }
    });
  }

  /**
   * @param {SessionTree} tree
   * @returns {Promise<void>}
   */
  async saveTree(tree) {
    this._saveTreeSync(tree);
  }

  /**
   * Append a single entry and update `sessions` and `session_entries_fts` atomically.
   * @param {string} sessionId
   * @param {Object} entry
   * @param {{ header?: Object }} [meta]
   * @returns {Promise<void>}
   */
  async appendEntry(sessionId, entry, meta = {}) {
    const { db } = this._ensureDb();
    const id = String(sessionId);
    const now = new Date().toISOString();

    runInTransaction(db, () => {
      let existing = db
        .prepare('SELECT id, title, title_source, leaf_id FROM sessions WHERE id = ?')
        .get(id);

      if (!existing) {
        const header = meta.header || {};
        const mode = normalizeSessionMode(header.mode);
        const workspaceId = normalizeWorkspaceId(header.workspaceId, mode);
        const cwd = mode === 'chat' ? '' : (header.cwd || this.cwd);
        const headerTitleSource = normalizeTitleSource(header.titleSource);
        const headerTitle = typeof header.title === 'string'
          ? normalizeManualTitle(header.title, MAX_SESSION_TITLE_LEN)
          : '';
        const hasExplicitHeaderTitle =
          (headerTitleSource === 'llm' || headerTitleSource === 'manual') && Boolean(headerTitle);
        const initialTitle = hasExplicitHeaderTitle ? headerTitle : DEFAULT_TITLE;
        const initialTitleSource = hasExplicitHeaderTitle ? headerTitleSource : 'auto';

        db.prepare(`
          INSERT INTO sessions (id, created_at, updated_at, cwd, parent_session_id, title, title_source, leaf_id, entry_count, mode, workspace_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        `).run(
          id,
          header.createdAt || now,
          now,
          cwd,
          header.parentSessionId ?? null,
          initialTitle,
          initialTitleSource,
          null,
          mode,
          workspaceId
        );
        existing = { id, title: initialTitle, title_source: initialTitleSource, leaf_id: null };
      }

      const seqRow = db
        .prepare('SELECT COALESCE(MAX(seq), -1) + 1 AS next_seq FROM session_entries WHERE session_id = ?')
        .get(id);
      const nextSeq = Number(seqRow?.next_seq) || 0;

      const { role, text } = extractEntrySearchText(entry);
      const entryId = String(entry.id);

      db.prepare(`
        INSERT INTO session_entries (session_id, seq, id, parent_id, type, timestamp, payload_json, search_text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        nextSeq,
        entryId,
        entry.parentId ?? null,
        String(entry.type),
        Number(entry.timestamp) || Date.now(),
        JSON.stringify(entry),
        text
      );

      if (text) {
        db.prepare(`
          INSERT INTO session_entries_fts (session_id, entry_id, role, content)
          VALUES (?, ?, ?, ?)
        `).run(id, entryId, role, text);
      }

      const countRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM session_entries WHERE session_id = ?')
        .get(id);
      const entryCount = Number(countRow?.cnt) || 0;
      const nextLeafId = entry.type === 'label' ? (existing.leaf_id ?? null) : entryId;
      const existingTitleSource = normalizeTitleSource(existing.title_source);
      let nextTitle = existing.title || DEFAULT_TITLE;
      if (existingTitleSource === 'auto' && (!nextTitle || nextTitle === DEFAULT_TITLE)) {
        const derived = deriveTitleFromEntry(entry);
        if (derived) nextTitle = derived;
      }

      db.prepare(`
        UPDATE sessions
        SET updated_at = ?, leaf_id = ?, entry_count = ?, title = ?, title_source = ?
        WHERE id = ?
      `).run(now, nextLeafId, entryCount, nextTitle, existingTitleSource, id);
    });
  }

  /**
   * Update a session's title and title source without changing `updated_at`.
   * @param {string} sessionId
   * @param {string} title
   * @param {{ source?: 'auto' | 'llm' | 'manual', onlyIfAuto?: boolean }} [options]
   * @returns {Promise<{ updated: boolean, sessionId: string, title?: string, titleSource?: 'auto' | 'llm' | 'manual', reason?: 'not_found' | 'locked' }>}
   */
  async updateTitle(sessionId, title, { source = 'manual', onlyIfAuto = false } = {}) {
    const cleanTitle = normalizeManualTitle(title, MAX_SESSION_TITLE_LEN);
    if (!cleanTitle) {
      throw new Error('Session title cannot be empty.');
    }
    const safeSource = normalizeTitleSource(source);
    const id = String(sessionId);
    const { db } = this._ensureDb();

    return runInTransaction(db, () => {
      const row = db
        .prepare('SELECT id, title, title_source FROM sessions WHERE id = ?')
        .get(id);
      if (!row) {
        return { updated: false, sessionId: id, reason: 'not_found' };
      }
      const currentSource = normalizeTitleSource(row.title_source);
      if (onlyIfAuto && currentSource !== 'auto') {
        return {
          updated: false,
          sessionId: id,
          title: row.title || DEFAULT_TITLE,
          titleSource: currentSource,
          reason: 'locked'
        };
      }
      db.prepare('UPDATE sessions SET title = ?, title_source = ? WHERE id = ?').run(
        cleanTitle,
        safeSource,
        id
      );
      return {
        updated: true,
        sessionId: id,
        title: cleanTitle,
        titleSource: safeSource
      };
    });
  }

  /**
   * @param {number} [limit]
   * @param {{ mode?: 'all' | 'chat' | 'project', workspaceId?: string }} [filter]
   * @returns {Promise<Array<{ sessionId: string, title: string, titleSource: 'auto' | 'llm' | 'manual', updatedAt: string, leafId: string | null, entryCount: number, mode: 'chat' | 'project', workspaceId: string | null, cwd: string }>>}
   */
  async listSessions(limit = 50, filter = {}) {
    const { db } = this._ensureDb();
    const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 50)), 200);
    const opts = filter && typeof filter === 'object' ? filter : {};
    const where = [];
    const params = [];

    const rawMode = typeof opts.mode === 'string' ? opts.mode.trim().toLowerCase() : '';
    if (rawMode === 'chat' || rawMode === 'project') {
      where.push('mode = ?');
      params.push(rawMode);
    }

    if (typeof opts.workspaceId === 'string' && opts.workspaceId.trim()) {
      where.push('workspace_id = ?');
      params.push(opts.workspaceId.trim());
    }

    const archivedFilter = typeof opts.archived === 'string'
      ? opts.archived.trim().toLowerCase()
      : (opts.includeArchived ? 'all' : 'exclude');
    if (archivedFilter === 'only' || archivedFilter === 'true') {
      where.push('archived = 1');
    } else if (archivedFilter !== 'all') {
      where.push('archived = 0');
    }

    let sql = `
      SELECT id, title, title_source, updated_at, leaf_id, entry_count, mode, workspace_id, cwd, pinned, archived, tags_json
      FROM sessions
    `;
    if (where.length > 0) {
      sql += ` WHERE ${where.join(' AND ')}`;
    }
    sql += ' ORDER BY pinned DESC, updated_at DESC, rowid DESC LIMIT ?';
    params.push(safeLimit);

    const rows = db.prepare(sql).all(...params);

    return rows.map((row) => {
      const mode = normalizeSessionMode(row.mode);
      const workspaceId = normalizeWorkspaceId(row.workspace_id, mode);
      return {
        sessionId: row.id,
        title: row.title || DEFAULT_TITLE,
        titleSource: normalizeTitleSource(row.title_source),
        updatedAt: row.updated_at,
        leafId: row.leaf_id ?? null,
        entryCount: Number(row.entry_count) || 0,
        mode,
        workspaceId,
        cwd: mode === 'chat' ? '' : (row.cwd || ''),
        pinned: Boolean(row.pinned),
        archived: Boolean(row.archived),
        tags: normalizeSessionTags(safeJsonParse(row.tags_json, []))
      };
    });
  }

  /**
   * Update session metadata (`pinned`, `archived`, `tags`) without altering `updated_at`.
   * @param {string} sessionId
   * @param {{ pinned?: boolean, archived?: boolean, tags?: string[] }} patch
   * @returns {Promise<{ updated: boolean, sessionId: string, pinned?: boolean, archived?: boolean, tags?: string[], reason?: 'not_found' }>}
   */
  async updateSessionMeta(sessionId, patch = {}) {
    const id = String(sessionId);
    const { db } = this._ensureDb();
    return runInTransaction(db, () => {
      const row = db
        .prepare('SELECT id, pinned, archived, tags_json FROM sessions WHERE id = ?')
        .get(id);
      if (!row) {
        return { updated: false, sessionId: id, reason: 'not_found' };
      }
      const nextPinned = patch.pinned !== undefined ? Boolean(patch.pinned) : Boolean(row.pinned);
      const nextArchived = patch.archived !== undefined ? Boolean(patch.archived) : Boolean(row.archived);
      const nextTags = patch.tags !== undefined
        ? normalizeSessionTags(patch.tags)
        : normalizeSessionTags(safeJsonParse(row.tags_json, []));
      db.prepare('UPDATE sessions SET pinned = ?, archived = ?, tags_json = ? WHERE id = ?').run(
        nextPinned ? 1 : 0,
        nextArchived ? 1 : 0,
        JSON.stringify(nextTags),
        id
      );
      return {
        updated: true,
        sessionId: id,
        pinned: nextPinned,
        archived: nextArchived,
        tags: nextTags
      };
    });
  }

  /**
   * Permanently delete a session and its associated entries/FTS rows.
   * @param {string} sessionId
   * @returns {Promise<{ deleted: boolean, sessionId: string }>}
   */
  async deleteSession(sessionId) {
    const { db } = this._ensureDb();
    const id = String(sessionId);
    const deleted = runInTransaction(db, () => {
      const existing = db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id);
      db.prepare('DELETE FROM session_entries_fts WHERE session_id = ?').run(id);
      db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
      const cleanupTable = (sql) => {
        try { db.prepare(sql).run(id); } catch { /* Table may not exist yet if feature unused. */ }
      };
      cleanupTable('DELETE FROM checkpoint_files WHERE checkpoint_id IN (SELECT id FROM checkpoints WHERE session_id = ?)');
      cleanupTable('DELETE FROM checkpoints WHERE session_id = ?');
      cleanupTable('DELETE FROM session_todos WHERE session_id = ?');
      cleanupTable('DELETE FROM session_plans WHERE session_id = ?');
      return Boolean(existing);
    });
    return { deleted, sessionId: id };
  }

  /**
   * @param {string} sessionId
   * @returns {Promise<void>}
   */
  async clearSession(sessionId) {
    await this.deleteSession(sessionId);
  }

  /**
   * Full-text search across session entries using FTS5 trigram for >= 3-char queries
   * and escaped case-insensitive LIKE for 1-2 char queries (or mixed short tokens).
   * @param {string} query
   * @param {{ sessionId?: string, mode?: 'all' | 'chat' | 'project', workspaceId?: string, limit?: number }} [options]
   * @returns {Array<{ sessionId: string, title: string, entryId: string, role: string, snippet: string, timestamp: number, mode: 'chat' | 'project', workspaceId: string | null, cwd: string }>}
   */
  searchMessages(query, { sessionId, mode, workspaceId, limit = 30 } = {}) {
    const trimmed = normalizeSearchQuery(query);
    if (!trimmed) return [];

    const { db } = this._ensureDb();
    const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 30)), 100);
    const filterSessionId = typeof sessionId === 'string' && sessionId.trim()
      ? sessionId.trim()
      : null;
    const rawMode = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
    const filterMode = rawMode === 'chat' || rawMode === 'project' ? rawMode : null;
    const filterWorkspaceId = typeof workspaceId === 'string' && workspaceId.trim()
      ? workspaceId.trim()
      : null;

    const ftsQuery = buildFtsMatchQuery(trimmed);
    if (ftsQuery) {
      try {
        const params = [ftsQuery];
        let sql = `
          SELECT e.session_id, s.title, s.mode, s.workspace_id, s.cwd, e.id AS entry_id, session_entries_fts.role, e.search_text, e.timestamp
          FROM session_entries_fts
          JOIN session_entries e
            ON e.session_id = session_entries_fts.session_id
           AND e.id = session_entries_fts.entry_id
          JOIN sessions s
            ON s.id = e.session_id
          WHERE session_entries_fts MATCH ?
        `;
        if (filterSessionId) {
          sql += ' AND e.session_id = ?';
          params.push(filterSessionId);
        }
        if (filterMode) {
          sql += ' AND s.mode = ?';
          params.push(filterMode);
        }
        if (filterWorkspaceId) {
          sql += ' AND s.workspace_id = ?';
          params.push(filterWorkspaceId);
        }
        sql += ' ORDER BY e.timestamp DESC LIMIT ?';
        params.push(safeLimit);

        const rows = db.prepare(sql).all(...params);
        return rows.map((row) => {
          const rowMode = normalizeSessionMode(row.mode);
          const rowWorkspaceId = normalizeWorkspaceId(row.workspace_id, rowMode);
          return {
            sessionId: row.session_id,
            title: row.title || DEFAULT_TITLE,
            entryId: row.entry_id,
            role: row.role || '',
            snippet: buildSnippet(row.search_text, trimmed, 120),
            timestamp: Number(row.timestamp) || 0,
            mode: rowMode,
            workspaceId: rowWorkspaceId,
            cwd: rowMode === 'chat' ? '' : (row.cwd || '')
          };
        });
      } catch {
        // Fall through to escaped LIKE search on unexpected FTS errors.
      }
    }

    const tokens = tokenizeSearchQuery(trimmed);
    const likeClauses = [];
    const params = [];
    for (const token of tokens) {
      likeClauses.push("LOWER(e.search_text) LIKE '%' || LOWER(?) || '%' ESCAPE '\\'");
      params.push(escapeLikePattern(token));
    }

    let sql = `
      SELECT e.session_id, s.title, s.mode, s.workspace_id, s.cwd, e.id AS entry_id, e.type, e.payload_json, e.search_text, e.timestamp
      FROM session_entries e
      JOIN sessions s ON s.id = e.session_id
      WHERE e.search_text <> '' AND ${likeClauses.join(' AND ')}
    `;
    if (filterSessionId) {
      sql += ' AND e.session_id = ?';
      params.push(filterSessionId);
    }
    if (filterMode) {
      sql += ' AND s.mode = ?';
      params.push(filterMode);
    }
    if (filterWorkspaceId) {
      sql += ' AND s.workspace_id = ?';
      params.push(filterWorkspaceId);
    }
    sql += ' ORDER BY e.timestamp DESC LIMIT ?';
    params.push(safeLimit);

    const rows = db.prepare(sql).all(...params);
    return rows.map((row) => {
      const rowMode = normalizeSessionMode(row.mode);
      const rowWorkspaceId = normalizeWorkspaceId(row.workspace_id, rowMode);
      return {
        sessionId: row.session_id,
        title: row.title || DEFAULT_TITLE,
        entryId: row.entry_id,
        role: extractRoleFromPayload(row.payload_json, row.type),
        snippet: buildSnippet(row.search_text, trimmed, 120),
        timestamp: Number(row.timestamp) || 0,
        mode: rowMode,
        workspaceId: rowWorkspaceId,
        cwd: rowMode === 'chat' ? '' : (row.cwd || '')
      };
    });
  }

  /**
   * Idempotently import `*.jsonl` sessions from `sessionDir` into SQLite.
   * Never modifies or deletes existing `.jsonl` files.
   * @param {string} [sessionDir]
   * @returns {{ imported: number, skipped: number, errors: Array<{ file: string, error: string }> }}
   */
  hasMigratedJsonl() {
    const { db } = this._ensureDb();
    const row = db.prepare("SELECT v FROM meta WHERE k = 'last_jsonl_migration'").get();
    return Boolean(row?.v);
  }

  migrateFromJsonlDir(sessionDir = this.sessionDir) {
    const resolvedDir = path.resolve(this.workspaceRoot, sessionDir || this.sessionDir);
    const { db } = this._ensureDb();

    let fileNames;
    try {
      fileNames = fs.readdirSync(resolvedDir);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { imported: 0, skipped: 0, errors: [] };
      }
      throw error;
    }

    let imported = 0;
    let skipped = 0;
    /** @type {Array<{ file: string, error: string }>} */
    const errors = [];

    for (const fileName of fileNames) {
      if (!fileName.endsWith('.jsonl')) continue;
      const fullPath = path.join(resolvedDir, fileName);
      try {
        const text = fs.readFileSync(fullPath, 'utf8');
        const fallbackId = fileName.slice(0, -'.jsonl'.length);
        const tree = SessionTree.fromJsonl(text, fallbackId, this.cwd);
        const sid = tree.getHeader().id;
        if (this._existsSync(sid)) {
          skipped += 1;
          continue;
        }
        this._saveTreeSync(tree);
        imported += 1;
      } catch (error) {
        errors.push({
          file: fileName,
          error: error?.message || String(error)
        });
      }
    }

    const migrationMeta = JSON.stringify({
      at: new Date().toISOString(),
      dir: resolvedDir,
      imported,
      skipped,
      errorCount: errors.length
    });
    db.prepare(`
      INSERT INTO meta (k, v) VALUES ('last_jsonl_migration', ?)
      ON CONFLICT(k) DO UPDATE SET v = excluded.v
    `).run(migrationMeta);

    return { imported, skipped, errors };
  }

  /**
   * Close the database handle only when owned by this store instance.
   * @returns {Promise<void>}
   */
  async close() {
    if (this._ownsDb && this._dbHandle) {
      this._dbHandle.close();
      this._dbHandle = null;
    }
  }
}

/**
 * Map a `render_jobs` row to its JS object representation.
 * @param {any} row
 * @returns {Record<string, any>}
 */
function rowToRenderJob(row) {
  return {
    id: row.id,
    status: row.status,
    engine: row.engine,
    demoName: row.demo_name,
    player: row.player ?? null,
    progress: Number(row.progress) || 0,
    stage: row.stage,
    message: row.message ?? '',
    params: safeJsonParse(row.params_json, null),
    outputPath: row.output_path ?? null,
    outputUrl: row.output_url ?? null,
    thumbnailUrl: row.thumbnail_url ?? null,
    storyboardUrl: row.storyboard_url ?? null,
    probe: safeJsonParse(row.probe_json, null),
    clips: safeJsonParse(row.clips_json, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at ?? null,
    error: row.error ?? null
  };
}

/**
 * Create a SQLite-backed repository for CS2 Demo render jobs.
 * @param {{ db: import('node:sqlite').DatabaseSync } | import('node:sqlite').DatabaseSync} dbHandle
 */
export function createRenderJobStore(dbHandle) {
  const db = resolveRawDb(dbHandle);

  /**
   * @param {string} id
   * @returns {Record<string, any> | null}
   */
  function getJob(id) {
    const key = String(id ?? '');
    if (!key) return null;
    const row = db.prepare('SELECT * FROM render_jobs WHERE id = ?').get(key);
    return row ? rowToRenderJob(row) : null;
  }

  /**
   * Insert or update a render job. When both `params` and `job.params` are omitted
   * (`undefined`), preserves any existing `params_json` on update.
   * @param {Record<string, any>} job
   * @param {any} [params]
   * @returns {Record<string, any>}
   */
  function upsertJob(job, params) {
    if (!job || !job.id) {
      throw new Error('Render job requires an id.');
    }
    const id = String(job.id);
    const now = new Date().toISOString();
    const hasExplicitParams = params !== undefined || job.params !== undefined;
    const rawParams = params !== undefined ? params : job.params;
    const paramsJson = rawParams != null ? JSON.stringify(rawParams) : null;
    const probeJson = job.probe != null ? JSON.stringify(job.probe) : null;
    const clipsJson = JSON.stringify(Array.isArray(job.clips) ? job.clips : []);

    const paramsUpdateClause = hasExplicitParams
      ? 'params_json = excluded.params_json,'
      : 'params_json = COALESCE(excluded.params_json, render_jobs.params_json),';

    db.prepare(`
      INSERT INTO render_jobs (
        id, status, engine, demo_name, player, progress, stage, message,
        params_json, output_path, output_url, thumbnail_url, storyboard_url,
        probe_json, clips_json, created_at, updated_at, finished_at, error
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        engine = excluded.engine,
        demo_name = excluded.demo_name,
        player = excluded.player,
        progress = excluded.progress,
        stage = excluded.stage,
        message = excluded.message,
        ${paramsUpdateClause}
        output_path = excluded.output_path,
        output_url = excluded.output_url,
        thumbnail_url = excluded.thumbnail_url,
        storyboard_url = excluded.storyboard_url,
        probe_json = excluded.probe_json,
        clips_json = excluded.clips_json,
        updated_at = excluded.updated_at,
        finished_at = excluded.finished_at,
        error = excluded.error
    `).run(
      id,
      String(job.status ?? 'queued'),
      String(job.engine ?? 'auto'),
      String(job.demoName ?? job.demo_name ?? ''),
      job.player ?? null,
      Number.isFinite(Number(job.progress)) ? Number(job.progress) : 0,
      String(job.stage ?? job.status ?? 'queued'),
      String(job.message ?? ''),
      paramsJson,
      job.outputPath ?? null,
      job.outputUrl ?? null,
      job.thumbnailUrl ?? null,
      job.storyboardUrl ?? null,
      probeJson,
      clipsJson,
      job.createdAt || now,
      job.updatedAt || now,
      job.finishedAt ?? null,
      job.error ?? null
    );

    return /** @type {Record<string, any>} */ (getJob(id));
  }

  /**
   * List render jobs newest first.
   * @param {number} [limit]
   * @returns {Array<Record<string, any>>}
   */
  function listJobs(limit = 50) {
    const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 50)), 200);
    const rows = db
      .prepare('SELECT * FROM render_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(safeLimit);
    return rows.map(rowToRenderJob);
  }

  /**
   * @param {string} id
   * @returns {boolean}
   */
  function deleteJob(id) {
    const key = String(id ?? '');
    if (!key) return false;
    const result = db.prepare('DELETE FROM render_jobs WHERE id = ?').run(key);
    return Number(result.changes) > 0;
  }

  /**
   * Atomically mark any queued or running render jobs as interrupted after restart.
   * @returns {number} Number of jobs updated.
   */
  function markActiveInterrupted() {
    const now = new Date().toISOString();
    const result = db.prepare(`
      UPDATE render_jobs
      SET status = 'interrupted',
          stage = 'interrupted',
          error = ?,
          message = ?,
          updated_at = ?,
          finished_at = ?
      WHERE status IN ('queued', 'running')
    `).run(INTERRUPTED_MESSAGE, INTERRUPTED_MESSAGE, now, now);
    return Number(result.changes) || 0;
  }

  /**
   * Delete terminal render jobs (`done`, `error`, `cancelled`, `interrupted`).
   * @returns {number} Number of jobs deleted.
   */
  function clearTerminalJobs() {
    const result = db.prepare(`
      DELETE FROM render_jobs
      WHERE status IN ('done', 'error', 'cancelled', 'interrupted')
    `).run();
    return Number(result.changes) || 0;
  }

  return {
    upsertJob,
    getJob,
    listJobs,
    deleteJob,
    markActiveInterrupted,
    clearTerminalJobs
  };
}

/**
 * Normalize memory tags: trim, deduplicate, cap to 20 items.
 * @param {any} tags
 * @returns {string[]}
 */
function normalizeTags(tags) {
  const raw = Array.isArray(tags)
    ? tags
    : typeof tags === 'string'
      ? tags.split(',')
      : [];
  /** @type {string[]} */
  const result = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = String(item ?? '').trim().slice(0, MAX_MEMORY_TAG_CHARS);
    if (!clean) continue;
    const norm = clean.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    result.push(clean);
    if (result.length >= MAX_MEMORY_TAGS) break;
  }
  return result;
}

/**
 * Generate a stable, bounded key when caller omits one.
 * @param {string} content
 * @returns {string}
 */
function generateMemoryKey(content) {
  const slug = content
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const suffix = randomUUID().slice(0, 8);
  return (slug ? `mem-${slug}-${suffix}` : `mem-${suffix}`).slice(0, MAX_MEMORY_KEY_CHARS);
}

/**
 * Map a `memories` row to its JS object representation.
 * @param {any} row
 */
function rowToMemory(row) {
  return {
    id: row.id,
    key: row.key,
    content: row.content,
    category: row.category,
    tags: safeJsonParse(row.tags_json, []),
    sourceSessionId: row.source_session_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/**
 * Create a SQLite-backed long-term memory repository with FTS5 + LIKE search.
 * @param {{ db: import('node:sqlite').DatabaseSync } | import('node:sqlite').DatabaseSync} dbHandle
 */
export function createMemoryRepository(dbHandle) {
  const db = resolveRawDb(dbHandle);

  /**
   * Upsert a memory by `key` and refresh its FTS5 index atomically.
   * @param {Object} params
   * @param {string} [params.key]
   * @param {string} params.content
   * @param {string} [params.category]
   * @param {string[] | string} [params.tags]
   * @param {string | null} [params.sourceSessionId]
   */
  function save({
    key,
    content,
    category = 'general',
    tags = [],
    sourceSessionId = null
  } = {}) {
    const cleanContent = String(content ?? '').trim().slice(0, MAX_MEMORY_CONTENT_CHARS);
    if (!cleanContent) {
      throw new Error('Memory content is required.');
    }

    const cleanKey = (
      typeof key === 'string' && key.trim() ? key.trim() : generateMemoryKey(cleanContent)
    ).slice(0, MAX_MEMORY_KEY_CHARS);
    const cleanCategory = (
      typeof category === 'string' && category.trim() ? category.trim().toLowerCase() : 'general'
    ).slice(0, 60);
    const cleanTags = normalizeTags(tags);
    const tagsJson = JSON.stringify(cleanTags);
    const tagsText = cleanTags.join(' ');
    const cleanSource = sourceSessionId != null && String(sourceSessionId).trim()
      ? String(sourceSessionId).trim()
      : null;
    const now = new Date().toISOString();

    return runInTransaction(db, () => {
      const existing = db
        .prepare('SELECT id, created_at FROM memories WHERE key = ?')
        .get(cleanKey);

      const id = existing ? existing.id : randomUUID();
      const createdAt = existing ? existing.created_at : now;

      if (existing) {
        db.prepare(`
          UPDATE memories
          SET content = ?, category = ?, tags_json = ?, source_session_id = ?, updated_at = ?
          WHERE id = ?
        `).run(cleanContent, cleanCategory, tagsJson, cleanSource, now, id);
        // Invalidate stale semantic embedding when content/category/tags change.
        try {
          db.prepare('DELETE FROM memory_embeddings WHERE memory_id = ?').run(id);
        } catch {
          // Table may not exist on older handle fixtures.
        }
      } else {
        db.prepare(`
          INSERT INTO memories (id, key, content, category, tags_json, source_session_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, cleanKey, cleanContent, cleanCategory, tagsJson, cleanSource, createdAt, now);
      }

      db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id);
      db.prepare(`
        INSERT INTO memories_fts (memory_id, key, content, category, tags)
        VALUES (?, ?, ?, ?, ?)
      `).run(id, cleanKey, cleanContent, cleanCategory, tagsText);

      return {
        id,
        key: cleanKey,
        content: cleanContent,
        category: cleanCategory,
        tags: cleanTags,
        sourceSessionId: cleanSource,
        createdAt,
        updatedAt: now
      };
    });
  }

  /**
   * Search memories with FTS5 trigram for >= 3-char queries and escaped LIKE fallback.
   * @param {string} query
   * @param {{ category?: string, limit?: number }} [options]
   */
  function search(query, { category, limit = 20 } = {}) {
    const trimmed = normalizeSearchQuery(query);
    if (!trimmed) return [];

    const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 20)), 100);
    const cleanCategory = typeof category === 'string' && category.trim()
      ? category.trim().toLowerCase()
      : null;

    const ftsQuery = buildFtsMatchQuery(trimmed);
    if (ftsQuery) {
      try {
        const params = [ftsQuery];
        let sql = `
          SELECT m.*
          FROM memories_fts
          JOIN memories m ON m.id = memories_fts.memory_id
          WHERE memories_fts MATCH ?
        `;
        if (cleanCategory) {
          sql += ' AND m.category = ?';
          params.push(cleanCategory);
        }
        sql += ' ORDER BY m.updated_at DESC, m.rowid DESC LIMIT ?';
        params.push(safeLimit);

        return db.prepare(sql).all(...params).map(rowToMemory);
      } catch {
        // Fall through to escaped LIKE search on unexpected FTS errors.
      }
    }

    const tokens = tokenizeSearchQuery(trimmed);
    const clauses = [];
    const params = [];
    for (const token of tokens) {
      const escaped = escapeLikePattern(token);
      clauses.push(
        "(LOWER(m.key) LIKE '%' || LOWER(?) || '%' ESCAPE '\\'" +
        " OR LOWER(m.content) LIKE '%' || LOWER(?) || '%' ESCAPE '\\'" +
        " OR LOWER(m.category) LIKE '%' || LOWER(?) || '%' ESCAPE '\\'" +
        " OR LOWER(COALESCE(f.tags, '')) LIKE '%' || LOWER(?) || '%' ESCAPE '\\')"
      );
      params.push(escaped, escaped, escaped, escaped);
    }

    let sql = `
      SELECT m.*
      FROM memories m
      LEFT JOIN memories_fts f ON f.memory_id = m.id
      WHERE ${clauses.join(' AND ')}
    `;
    if (cleanCategory) {
      sql += ' AND m.category = ?';
      params.push(cleanCategory);
    }
    sql += ' ORDER BY m.updated_at DESC, m.rowid DESC LIMIT ?';
    params.push(safeLimit);

    return db.prepare(sql).all(...params).map(rowToMemory);
  }

  /**
   * List memories sorted by `updated_at DESC`.
   * @param {{ category?: string, limit?: number }} [options]
   */
  function list({ category, limit = 50 } = {}) {
    const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 50)), 200);
    const cleanCategory = typeof category === 'string' && category.trim()
      ? category.trim().toLowerCase()
      : null;

    if (cleanCategory) {
      return db
        .prepare('SELECT * FROM memories WHERE category = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?')
        .all(cleanCategory, safeLimit)
        .map(rowToMemory);
    }

    return db
      .prepare('SELECT * FROM memories ORDER BY updated_at DESC, rowid DESC LIMIT ?')
      .all(safeLimit)
      .map(rowToMemory);
  }

  /**
   * Delete a memory by `id` or `key`.
   * @param {string} idOrKey
   * @returns {{ deleted: boolean, id: string | null, key: string | null }}
   */
  function remove(idOrKey) {
    const target = String(idOrKey ?? '').trim();
    if (!target) {
      return { deleted: false, id: null, key: null };
    }

    return runInTransaction(db, () => {
      const existing = db
        .prepare('SELECT id, key FROM memories WHERE id = ? OR key = ? LIMIT 1')
        .get(target, target);
      if (!existing) {
        return { deleted: false, id: null, key: null };
      }

      db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(existing.id);
      db.prepare('DELETE FROM memories WHERE id = ?').run(existing.id);
      return { deleted: true, id: existing.id, key: existing.key };
    });
  }

  /**
   * Format recent memories concisely for system prompt injection (max ~2000 chars total).
   * @param {number} [limit]
   * @returns {string}
   */
  function getPromptSummary(limit = 20) {
    const items = list({ limit });
    if (!items.length) return '';

    /** @type {string[]} */
    const lines = [];
    let totalLen = 0;

    for (const item of items) {
      const tags = Array.isArray(item.tags) ? item.tags.map(stripMemoryBlockTags).filter(Boolean) : [];
      const tagsPart = tags.length ? `, tags: ${tags.join(', ')}` : '';
      const datePart = typeof item.updatedAt === 'string' ? item.updatedAt.slice(0, 10) : '';
      const content = stripMemoryBlockTags(item.content);
      const prefix = `- [${stripMemoryBlockTags(item.category)}] ${stripMemoryBlockTags(item.key)} (id: ${stripMemoryBlockTags(item.id)}${tagsPart}${datePart ? `, updated: ${datePart}` : ''}): `;
      const separatorLen = lines.length > 0 ? 1 : 0;
      const remaining = MAX_PROMPT_SUMMARY_CHARS - totalLen - separatorLen;
      if (remaining <= prefix.length + 1) break;

      const maxContentLen = remaining - prefix.length;
      const snippet = content.length <= maxContentLen
        ? content
        : `${content.slice(0, Math.max(0, maxContentLen - 1)).trimEnd()}…`;
      const line = `${prefix}${snippet}`;
      lines.push(line);
      totalLen += separatorLen + line.length;
    }

    return lines.join('\n');
  }

  /**
   * Persist or update a dense embedding vector for a memory entry.
   * @param {string} memoryId
   * @param {number[]} vector
   * @param {string} [model]
   */
  function saveEmbedding(memoryId, vector, model = 'embedding') {
    const id = String(memoryId ?? '').trim();
    if (!id || !Array.isArray(vector) || vector.length === 0) return false;
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO memory_embeddings (memory_id, model, dims, vector_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(memory_id) DO UPDATE SET
        model = excluded.model,
        dims = excluded.dims,
        vector_json = excluded.vector_json,
        updated_at = excluded.updated_at
    `).run(id, String(model || 'embedding').slice(0, 120), vector.length, JSON.stringify(vector), now);
    return true;
  }

  /**
   * Load all persisted dense embeddings keyed by `memory_id`.
   * @returns {Map<string, number[]>}
   */
  function getEmbeddingsMap() {
    /** @type {Map<string, number[]>} */
    const map = new Map();
    try {
      const rows = db.prepare('SELECT memory_id, vector_json FROM memory_embeddings').all();
      for (const row of rows) {
        const parsed = safeJsonParse(row.vector_json, null);
        if (Array.isArray(parsed) && parsed.length > 0) {
          map.set(row.memory_id, parsed);
        }
      }
    } catch {
      // Table might not exist in legacy test fixtures; fail open cleanly.
    }
    return map;
  }

  /**
   * Hybrid lexical (FTS5/LIKE) + semantic (stored dense embeddings + offline CJK/Latin sparse vectors) search.
   * @param {string} query
   * @param {{ category?: string, limit?: number, queryEmbedding?: number[] | null, minScore?: number }} [options]
   */
  function searchHybrid(query, { category, limit = 20, queryEmbedding = null, minScore = 0.08 } = {}) {
    const trimmed = normalizeSearchQuery(query);
    if (!trimmed) return [];
    const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 20)), 100);
    const lexicalHits = search(trimmed, { category, limit: safeLimit });
    const allMemories = list({ category, limit: 200 });
    const embeddingsById = queryEmbedding ? getEmbeddingsMap() : new Map();
    return fuseHybridMemoryResults({
      query: trimmed,
      lexicalHits,
      allMemories,
      embeddingsById,
      queryEmbedding,
      limit: safeLimit,
      minScore
    });
  }

  return {
    save,
    search,
    searchHybrid,
    saveEmbedding,
    getEmbeddingsMap,
    list,
    remove,
    getPromptSummary
  };
}
