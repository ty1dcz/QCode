// SQLite persistence foundation using Node's built-in `node:sqlite` (`DatabaseSync`).
// Zero external npm dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DATA_URL_RE = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[^;,\s]+)*;base64,[A-Za-z0-9+/=_-]+/gi;
const PURE_BASE64_BLOB_RE = /^[A-Za-z0-9+/=\r\n\s_-]+$/;
const INLINE_BLOB_KEYS = new Set([
  'dataUrl',
  'data_url',
  'b64_json',
  'base64',
  'inlineData',
  'inline_data'
]);
const MAX_SEARCH_TEXT_CHARS = 256 * 1024;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  cwd TEXT NOT NULL,
  parent_session_id TEXT,
  title TEXT NOT NULL DEFAULT '新对话',
  title_source TEXT NOT NULL DEFAULT 'auto',
  leaf_id TEXT,
  entry_count INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'project',
  workspace_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  tags_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS session_entries (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  id TEXT NOT NULL,
  parent_id TEXT,
  type TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  search_text TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (session_id, id),
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_session_entries_seq
  ON session_entries (session_id, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS session_entries_fts USING fts5(
  session_id UNINDEXED,
  entry_id UNINDEXED,
  role UNINDEXED,
  content,
  tokenize='trigram'
);

CREATE TABLE IF NOT EXISTS render_jobs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  engine TEXT NOT NULL,
  demo_name TEXT NOT NULL,
  player TEXT,
  progress REAL NOT NULL DEFAULT 0,
  stage TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  params_json TEXT,
  output_path TEXT,
  output_url TEXT,
  thumbnail_url TEXT,
  storyboard_url TEXT,
  probe_json TEXT,
  clips_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  error TEXT
);

CREATE INDEX IF NOT EXISTS idx_render_jobs_created_at
  ON render_jobs (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_render_jobs_status
  ON render_jobs (status);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  content TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  tags_json TEXT NOT NULL DEFAULT '[]',
  source_session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  memory_id UNINDEXED,
  key,
  content,
  category,
  tags,
  tokenize='trigram'
);

CREATE TABLE IF NOT EXISTS memory_embeddings (
  memory_id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE
);
`;

/**
 * Escape SQLite LIKE wildcards (`\`, `%`, `_`).
 * Use together with `ESCAPE '\'`.
 * @param {unknown} s
 * @returns {string}
 */
export function escapeLikePattern(s) {
  return String(s ?? '').replace(/[\\%_]/g, '\\$&');
}

/**
 * Check whether a string looks like an inline base64 payload or data URL.
 * @param {string} value
 * @returns {boolean}
 */
function isInlineBase64Blob(value) {
  if (!value) return false;
  if (/^\s*data:[^,]+;base64,/i.test(value)) return true;
  if (value.length > 512 && !/\s{2,}/.test(value) && PURE_BASE64_BLOB_RE.test(value)) {
    const compact = value.replace(/\s+/g, '');
    return compact.length > 512 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(compact);
  }
  return false;
}

/**
 * Remove inline data URLs and null bytes from plain text before indexing.
 * @param {string} text
 * @returns {string}
 */
function cleanSearchString(text) {
  if (!text) return '';
  if (isInlineBase64Blob(text)) return '';
  return text.replace(DATA_URL_RE, '').replace(/\0/g, '');
}

/**
 * Collect searchable text fragments from a message content/value while skipping
 * inline base64/dataUrl blobs and avoiding deep cycles.
 * @param {unknown} value
 * @param {string[]} out
 * @param {Set<object>} seen
 * @param {number} depth
 */
function collectSearchFragments(value, out, seen, depth = 0) {
  if (value === null || value === undefined || depth > 8) return;
  if (typeof value === 'string') {
    const cleaned = cleanSearchString(value).trim();
    if (cleaned) out.push(cleaned);
    return;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return;
  }
  if (typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      collectSearchFragments(item, out, seen, depth + 1);
    }
    return;
  }

  const obj = /** @type {Record<string, unknown>} */ (value);
  if (obj.type === 'image' || obj.type === 'image_url') {
    if (typeof obj.text === 'string') {
      collectSearchFragments(obj.text, out, seen, depth + 1);
    }
    if (typeof obj.alt === 'string') {
      collectSearchFragments(obj.alt, out, seen, depth + 1);
    }
    return;
  }

  for (const [key, prop] of Object.entries(obj)) {
    if (INLINE_BLOB_KEYS.has(key)) continue;
    if (key === 'url' && typeof prop === 'string' && /^\s*data:/i.test(prop)) continue;
    if (key === 'type' || key === 'role' || key === 'timestamp' || key === 'id') continue;
    collectSearchFragments(prop, out, seen, depth + 1);
  }
}

/**
 * Extract searchable plain text and role from a session entry.
 * Handles `message`, `compaction`, `branch_summary`, and `label` entries,
 * skipping inline base64 / dataUrl blobs.
 * @param {any} entry
 * @returns {{ role: string, text: string }}
 */
export function extractEntrySearchText(entry) {
  if (!entry || typeof entry !== 'object') {
    return { role: '', text: '' };
  }

  /** @type {string[]} */
  const parts = [];
  const seen = new Set();
  let role = '';

  if (entry.type === 'message' && entry.message && typeof entry.message === 'object') {
    const msg = entry.message;
    role = typeof msg.role === 'string' ? msg.role : 'message';

    if (typeof msg.toolName === 'string' && msg.toolName.trim()) {
      parts.push(msg.toolName.trim());
    }
    collectSearchFragments(msg.content, parts, seen);
    if (typeof msg.summary === 'string') {
      collectSearchFragments(msg.summary, parts, seen);
    }

    if (Array.isArray(msg.attachments)) {
      for (const att of msg.attachments) {
        if (!att || typeof att !== 'object') continue;
        if (typeof att.name === 'string' && att.name.trim()) {
          parts.push(att.name.trim());
        }
        if (typeof att.textContent === 'string') {
          collectSearchFragments(att.textContent, parts, seen);
        }
      }
    }

    if (Array.isArray(msg.toolCalls)) {
      for (const call of msg.toolCalls) {
        if (!call || typeof call !== 'object') continue;
        if (typeof call.name === 'string' && call.name.trim()) {
          parts.push(call.name.trim());
        }
        if (call.arguments && typeof call.arguments === 'object') {
          collectSearchFragments(call.arguments, parts, seen);
        } else if (typeof call.arguments === 'string') {
          collectSearchFragments(call.arguments, parts, seen);
        }
      }
    }
  } else if (entry.type === 'compaction') {
    role = 'compaction';
    if (typeof entry.summary === 'string') {
      collectSearchFragments(entry.summary, parts, seen);
    }
  } else if (entry.type === 'branch_summary') {
    role = 'branch_summary';
    if (typeof entry.summary === 'string') {
      collectSearchFragments(entry.summary, parts, seen);
    }
  } else if (entry.type === 'label') {
    role = 'label';
    if (typeof entry.label === 'string') {
      collectSearchFragments(entry.label, parts, seen);
    }
  } else {
    return { role: '', text: '' };
  }

  let text = parts.join('\n').trim();
  if (text.length > MAX_SEARCH_TEXT_CHARS) {
    text = text.slice(0, MAX_SEARCH_TEXT_CHARS);
  }
  return { role, text };
}

/**
 * Open (or create) the application SQLite database using `node:sqlite`.
 * @param {Object} [options]
 * @param {string} [options.dbPath]
 * @param {string} [options.workspaceRoot]
 * @returns {{ db: DatabaseSync, dbPath: string, close: () => void }}
 */
export function openAppDatabase({ dbPath, workspaceRoot = process.cwd() } = {}) {
  const rawPath = typeof dbPath === 'string' ? dbPath.trim() : '';
  const isMemory = rawPath === ':memory:';
  const resolvedPath = isMemory
    ? ':memory:'
    : rawPath
      ? path.resolve(workspaceRoot, rawPath)
      : path.resolve(workspaceRoot, '.agent-data', 'q.db');

  if (!isMemory) {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }

  const db = new DatabaseSync(resolvedPath);

  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');

  if (!isMemory) {
    try {
      db.exec('PRAGMA journal_mode = WAL;');
    } catch {
      // Skip WAL pragma silently if filesystem/mode does not support it.
    }
  }

  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA_SQL);

  // Idempotent migration for pre-Scheme-A databases missing `mode` / `workspace_id`.
  const sessionColumns = new Set(
    db.prepare('PRAGMA table_info(sessions)').all().map((col) => col.name)
  );
  if (!sessionColumns.has('mode')) {
    db.exec("ALTER TABLE sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'project';");
  }
  if (!sessionColumns.has('workspace_id')) {
    db.exec('ALTER TABLE sessions ADD COLUMN workspace_id TEXT;');
  }
  if (!sessionColumns.has('title_source')) {
    db.exec("ALTER TABLE sessions ADD COLUMN title_source TEXT NOT NULL DEFAULT 'auto';");
  }
  if (!sessionColumns.has('pinned')) {
    db.exec('ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;');
  }
  if (!sessionColumns.has('archived')) {
    db.exec('ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;');
  }
  if (!sessionColumns.has('tags_json')) {
    db.exec("ALTER TABLE sessions ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';");
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_sessions_mode_ws ON sessions (mode, workspace_id, updated_at DESC);'
  );

  let closed = false;
  return {
    db,
    dbPath: resolvedPath,
    close() {
      if (closed) return;
      closed = true;
      if (typeof db.isOpen === 'boolean' && !db.isOpen) return;
      db.close();
    }
  };
}
