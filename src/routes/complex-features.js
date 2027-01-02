// Layer 3 Route Module: Playbooks, Memory Atlas, Read-Only Workspace SQLite Explorer,
// and Non-Destructive Session Context Pruning APIs.
// Zero external dependencies (Node built-ins + Layer 3 helpers only).
import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hasTraversalPattern as defaultHasTraversalPattern } from './static-assets.js';
import { redactSecrets } from '../runtime/redaction-trace.js';

const ALLOWED_SQLITE_EXTENSIONS = new Set(['.db', '.sqlite', '.sqlite3']);
const ALLOWED_SQL_START_RE = /^(?:SELECT|PRAGMA|EXPLAIN|WITH)\b/i;
const FORBIDDEN_SQL_KEYWORD_RE =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|LOAD_EXTENSION)\b/i;
const PRAGMA_STATEMENT_RE = /^(?:EXPLAIN\s+(?:QUERY\s+PLAN\s+)?)?PRAGMA\b/i;
const MAX_MEMORY_IMPORT_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SQLITE_LIMIT = 500;
const DEFAULT_SQLITE_LIMIT = 100;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Create a structured HTTP route error.
 * @param {number} statusCode
 * @param {string} message
 * @param {string} [code]
 * @returns {Error & { statusCode: number, code?: string }}
 */
function createRouteError(statusCode, message, code) {
  const err = /** @type {Error & { statusCode: number, code?: string }} */ (new Error(message));
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

/**
 * Default URL `:id` decoder used only when caller omits `safeDecodeIdParam`.
 * @param {string} raw
 * @param {string} [label]
 * @returns {string}
 */
function defaultSafeDecodeIdParam(raw, label = 'id') {
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw createRouteError(400, `Malformed URL encoding in ${label}`, 'INVALID_PARAM');
  }
  if (!decoded.trim() || decoded.includes('\0')) {
    throw createRouteError(400, `Invalid ${label}`, 'INVALID_PARAM');
  }
  return decoded;
}

/**
 * Resolve a required runtime method or throw HTTP 501.
 * @param {any} rt
 * @param {string} methodName
 * @returns {(...args: any[]) => any}
 */
function requireRuntimeMethod(rt, methodName) {
  if (!rt || typeof rt[methodName] !== 'function') {
    throw createRouteError(501, `Runtime does not support ${methodName}`, 'NOT_IMPLEMENTED');
  }
  return rt[methodName].bind(rt);
}

/**
 * Send a structured, secret-redacted JSON error response.
 * @param {import('node:http').ServerResponse} response
 * @param {(res: any, status: number, data: any) => void} sendJson
 * @param {any} error
 * @param {number} [fallbackStatus]
 */
function sendRouteError(response, sendJson, error, fallbackStatus = 500) {
  const explicitStatus =
    typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
      ? error.statusCode
      : (typeof error?.status === 'number' && error.status >= 400 && error.status < 600
        ? error.status
        : null);
  const status = explicitStatus ?? fallbackStatus;
  const payload = {
    error: redactSecrets(error?.message || 'Request failed'),
    ...(typeof error?.code === 'string' && error.code ? { code: error.code } : {})
  };
  sendJson(response, status, payload);
}

/**
 * Normalize a filesystem path for cross-platform containment checks.
 * @param {string} value
 * @returns {string}
 */
function normalizeFsPathForCompare(value) {
  let resolved = path.resolve(value);
  if (process.platform === 'win32') {
    if (/^\\\\\?\\[a-zA-Z]:/.test(resolved)) {
      resolved = resolved.slice(4);
    }
    return resolved.toLowerCase();
  }
  return resolved;
}

/**
 * Return true if `targetAbs` is equal to or inside `rootAbs`.
 * @param {string} rootAbs
 * @param {string} targetAbs
 * @returns {boolean}
 */
function isInsideRoot(rootAbs, targetAbs) {
  const rel = path.relative(
    normalizeFsPathForCompare(rootAbs),
    normalizeFsPathForCompare(targetAbs)
  );
  return (
    rel === '' ||
    (rel !== '..' &&
      !rel.startsWith(`..${path.sep}`) &&
      !rel.startsWith('../') &&
      !path.isAbsolute(rel))
  );
}

/**
 * Resolve a workspace-relative SQLite database path safely with symlink escape protection.
 * Rejects empty path (400), traversal/symlink escapes (403), disallowed extensions (400),
 * missing files (404), and non-regular files (400).
 *
 * @param {string} workspaceRoot
 * @param {string | null} rawPathParam
 * @returns {{ absPath: string, relPath: string }}
 */
function resolveSafeSqlitePath(workspaceRoot, rawPathParam) {
  if (typeof rawPathParam !== 'string' || !rawPathParam.trim()) {
    throw createRouteError(400, 'path query parameter is required', 'INVALID_PATH');
  }
  if (rawPathParam.includes('\0')) {
    throw createRouteError(403, 'Path traversal is not allowed', 'PATH_TRAVERSAL');
  }

  const trimmed = rawPathParam.trim();
  const segments = trimmed.split(/[\\/]/);
  if (segments.some((seg) => seg === '..')) {
    throw createRouteError(403, 'Path traversal is not allowed', 'PATH_TRAVERSAL');
  }

  const rootAbs = path.resolve(workspaceRoot || process.cwd());
  const targetAbs = path.resolve(rootAbs, trimmed);
  if (!isInsideRoot(rootAbs, targetAbs)) {
    throw createRouteError(403, 'Path escapes workspace root', 'PATH_TRAVERSAL');
  }

  let rootReal = rootAbs;
  try {
    rootReal = realpathSync(rootAbs);
  } catch {
    // Keep lexical rootAbs if workspace root cannot be resolved.
  }

  // Verify deepest existing ancestor cannot escape workspace via a symlinked directory.
  let cursor = targetAbs;
  while (isInsideRoot(rootAbs, cursor)) {
    try {
      const resolvedAncestor = realpathSync(cursor);
      if (!isInsideRoot(rootReal, resolvedAncestor)) {
        throw createRouteError(403, 'Path escapes workspace root via symlink', 'PATH_TRAVERSAL');
      }
      break;
    } catch (err) {
      if (err?.statusCode === 403) throw err;
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }

  // Detect dangling symlinks pointing outside workspace before falling through to 404.
  let targetLstat = null;
  try {
    targetLstat = lstatSync(targetAbs);
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
      throw createRouteError(403, 'Unable to access target path', 'PATH_ACCESS_DENIED');
    }
  }

  if (targetLstat?.isSymbolicLink()) {
    try {
      const linkReal = realpathSync(targetAbs);
      if (!isInsideRoot(rootReal, linkReal)) {
        throw createRouteError(403, 'Symlink escapes workspace root', 'PATH_TRAVERSAL');
      }
    } catch (err) {
      if (err?.statusCode === 403) throw err;
      try {
        const linkDest = readlinkSync(targetAbs);
        const resolvedDest = path.resolve(path.dirname(targetAbs), linkDest);
        if (!isInsideRoot(rootReal, resolvedDest) && !isInsideRoot(rootAbs, resolvedDest)) {
          throw createRouteError(403, 'Symlink escapes workspace root', 'PATH_TRAVERSAL');
        }
      } catch (readErr) {
        if (readErr?.statusCode === 403) throw readErr;
      }
    }
  }

  const requestedExt = path.extname(targetAbs).toLowerCase();
  if (!ALLOWED_SQLITE_EXTENSIONS.has(requestedExt)) {
    throw createRouteError(
      400,
      'Unsupported file extension. Only .db, .sqlite, and .sqlite3 files are allowed.',
      'INVALID_SQLITE_EXTENSION'
    );
  }

  let realTarget;
  try {
    realTarget = realpathSync(targetAbs);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw createRouteError(404, 'SQLite database file not found', 'FILE_NOT_FOUND');
    }
    throw createRouteError(403, 'Unable to resolve SQLite database path', 'PATH_ACCESS_DENIED');
  }

  if (!isInsideRoot(rootReal, realTarget)) {
    throw createRouteError(403, 'Path escapes workspace root via symlink', 'PATH_TRAVERSAL');
  }

  const realExt = path.extname(realTarget).toLowerCase();
  if (!ALLOWED_SQLITE_EXTENSIONS.has(realExt)) {
    throw createRouteError(
      400,
      'Resolved target file must have a .db, .sqlite, or .sqlite3 extension.',
      'INVALID_SQLITE_EXTENSION'
    );
  }

  let info;
  try {
    info = statSync(realTarget);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw createRouteError(404, 'SQLite database file not found', 'FILE_NOT_FOUND');
    }
    throw createRouteError(403, 'Unable to inspect SQLite database file', 'PATH_ACCESS_DENIED');
  }

  if (!info.isFile()) {
    throw createRouteError(400, 'Target path must be a regular SQLite file', 'NOT_A_FILE');
  }

  const relPath = path.relative(rootAbs, targetAbs).split(path.sep).join('/');
  return { absPath: realTarget, relPath };
}

/**
 * Strip SQL comments, single-quoted string literals, and double-quoted identifiers
 * for safe static inspection. Rejects unterminated quotes or block comments.
 *
 * @param {string} sql
 * @returns {string}
 */
function stripSqlLiteralsAndComments(sql) {
  let out = '';
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Line comment: -- ...
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '*' && sql[i + 1] === '/') {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw createRouteError(400, 'Unterminated SQL block comment', 'INVALID_SQL');
      }
      out += ' ';
      continue;
    }

    // Single-quoted string literal: '...' (with '' escape)
    if (ch === "'") {
      i += 1;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw createRouteError(400, 'Unterminated SQL string literal', 'INVALID_SQL');
      }
      out += " '' ";
      continue;
    }

    // Double-quoted identifier: "..." (with "" escape)
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw createRouteError(400, 'Unterminated SQL quoted identifier', 'INVALID_SQL');
      }
      out += ' "" ';
      continue;
    }

    out += ch;
  }
  return out;
}

/**
 * Strictly validate a single read-only SQL statement (SELECT, PRAGMA, EXPLAIN, or WITH).
 * Trims whitespace and strips a single trailing semicolon if present.
 * Returns the cleaned SQL statement or throws a 400 Error (`code: 'INVALID_SQL'`).
 *
 * @param {string} sql
 * @returns {string}
 */
export function validateReadOnlySql(sql) {
  if (typeof sql !== 'string') {
    throw createRouteError(400, 'SQL query must be a string', 'INVALID_SQL');
  }
  if (sql.includes('\0')) {
    throw createRouteError(400, 'SQL query contains invalid null byte', 'INVALID_SQL');
  }

  let cleaned = sql.trim();
  if (cleaned.endsWith(';')) {
    cleaned = cleaned.slice(0, -1).trim();
  }
  if (!cleaned) {
    throw createRouteError(400, 'SQL query must not be empty', 'INVALID_SQL');
  }

  const stripped = stripSqlLiteralsAndComments(cleaned).trim();
  if (!stripped) {
    throw createRouteError(400, 'SQL query must not be empty', 'INVALID_SQL');
  }

  if (stripped.includes(';')) {
    throw createRouteError(
      400,
      'Multi-statement SQL queries are not allowed',
      'INVALID_SQL'
    );
  }

  if (!ALLOWED_SQL_START_RE.test(stripped)) {
    throw createRouteError(
      400,
      'Only read-only SELECT, PRAGMA, EXPLAIN, or WITH statements are allowed',
      'INVALID_SQL'
    );
  }

  if (PRAGMA_STATEMENT_RE.test(stripped) && stripped.includes('=')) {
    throw createRouteError(
      400,
      'PRAGMA assignments are not allowed in read-only mode',
      'INVALID_SQL'
    );
  }

  const forbiddenMatch = FORBIDDEN_SQL_KEYWORD_RE.exec(stripped);
  if (forbiddenMatch) {
    throw createRouteError(
      400,
      `Forbidden SQL keyword "${forbiddenMatch[1].toUpperCase()}" in read-only mode`,
      'INVALID_SQL'
    );
  }

  return cleaned;
}

/**
 * Safely serialize SQLite cell values for JSON responses.
 * @param {unknown} value
 * @returns {unknown}
 */
function serializeSqliteValue(value) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array || ArrayBuffer.isView(value)) {
    return `[BLOB ${value.byteLength} bytes]`;
  }
  if (typeof value === 'bigint') {
    if (value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT) {
      return Number(value);
    }
    return String(value);
  }
  return value;
}

/**
 * Convert a SQLite row object into a plain JSON-safe object.
 * @param {Record<string, any>} row
 * @returns {Record<string, any>}
 */
function serializeSqliteRow(row) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = serializeSqliteValue(value);
  }
  return out;
}

/**
 * Extract statement column names safely when a query returns zero rows.
 * @param {any} stmt
 * @returns {string[]}
 */
function getStatementColumns(stmt) {
  if (stmt && typeof stmt.columns === 'function') {
    try {
      const cols = stmt.columns();
      if (Array.isArray(cols)) {
        return cols.map((col) => String(col?.name ?? '')).filter(Boolean);
      }
    } catch {
      // Fallback to empty column list on older runtimes.
    }
  }
  return [];
}

/**
 * Execute a read-only workspace SQLite browse or SQL query request.
 * @param {string} workspaceRoot
 * @param {URL} url
 */
function executeWorkspaceSqliteExplorer(workspaceRoot, url) {
  const rawPathParam = url.searchParams.get('path');
  const { absPath, relPath } = resolveSafeSqlitePath(workspaceRoot, rawPathParam);

  const rawLimit = url.searchParams.get('limit');
  let limit = DEFAULT_SQLITE_LIMIT;
  if (rawLimit !== null && rawLimit.trim() !== '') {
    const parsedLimit = Number(rawLimit);
    if (!Number.isFinite(parsedLimit)) {
      throw createRouteError(400, 'limit must be a finite number', 'INVALID_LIMIT');
    }
    limit = Math.min(MAX_SQLITE_LIMIT, Math.max(1, Math.floor(parsedLimit)));
  }

  const rawSql = url.searchParams.get('sql');
  const sqlParam = typeof rawSql === 'string' ? rawSql.trim() : '';
  const requestedTable = (url.searchParams.get('table') || '').trim();

  // Validate SQL before opening the database so invalid statements fail fast with 400.
  const validatedSql = sqlParam ? validateReadOnlySql(sqlParam) : null;

  /** @type {DatabaseSync | null} */
  let db = null;
  try {
    db = new DatabaseSync(absPath, { readOnly: true, readBigInts: true });

    const tableMeta = db
      .prepare(
        "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name"
      )
      .all()
      .map((row) => ({
        name: String(row.name),
        type: String(row.type)
      }));
    const tables = tableMeta.map((entry) => entry.name);

    /** @type {string | null} */
    let activeTable = null;
    /** @type {string[]} */
    let columns = [];
    /** @type {Array<Record<string, any>>} */
    let rows = [];
    let truncated = false;

    if (validatedSql) {
      if (requestedTable && tables.includes(requestedTable)) {
        activeTable = requestedTable;
      }
      const stmt = db.prepare(validatedSql);
      const allRows = stmt.all();
      truncated = allRows.length > limit;
      const sliced = truncated ? allRows.slice(0, limit) : allRows;
      rows = sliced.map(serializeSqliteRow);
      columns = rows.length > 0 ? Object.keys(rows[0]) : getStatementColumns(stmt);
    } else {
      if (requestedTable) {
        if (!tables.includes(requestedTable)) {
          throw createRouteError(400, `Table or view not found: ${requestedTable}`, 'INVALID_TABLE');
        }
        activeTable = requestedTable;
      } else {
        activeTable = tableMeta[0]?.name ?? null;
      }

      if (activeTable) {
        const quotedTable = activeTable.replace(/"/g, '""');
        const stmt = db.prepare(`SELECT * FROM "${quotedTable}" LIMIT ?`);
        const fetched = stmt.all(limit + 1);
        truncated = fetched.length > limit;
        const sliced = truncated ? fetched.slice(0, limit) : fetched;
        rows = sliced.map(serializeSqliteRow);
        if (rows.length > 0) {
          columns = Object.keys(rows[0]);
        } else {
          const stmtCols = getStatementColumns(stmt);
          if (stmtCols.length > 0) {
            columns = stmtCols;
          } else {
            const infoRows = db.prepare(`PRAGMA table_info("${quotedTable}")`).all();
            columns = infoRows.map((col) => String(col.name));
          }
        }
      }
    }

    return {
      path: relPath,
      tables,
      tableMeta,
      activeTable,
      columns,
      rows,
      truncated,
      rowCount: rows.length
    };
  } catch (error) {
    if (error?.statusCode >= 400 && error?.statusCode < 600) {
      throw error;
    }
    throw createRouteError(400, error?.message || 'SQLite query failed', 'SQLITE_ERROR');
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Classify errors from session context prune/restore routes into 404 / 409 / 400 / 500.
 * @param {any} error
 * @returns {number}
 */
function resolveSessionContextErrorStatus(error) {
  if (typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600) {
    return error.statusCode;
  }
  if (typeof error?.status === 'number' && error.status >= 400 && error.status < 600) {
    return error.status;
  }
  const code = String(error?.code || '').toUpperCase();
  const msg = String(error?.message || '');
  if (code === 'SESSION_NOT_FOUND' || code === 'NOT_FOUND' || /not\s*found/i.test(msg)) {
    return 404;
  }
  if (
    code === 'SESSION_STREAMING' ||
    code === 'CONFLICT' ||
    /stream(?:ing)?|busy|in\s*progress|active\s*run/i.test(msg)
  ) {
    return 409;
  }
  if (
    code.startsWith('INVALID_') ||
    /invalid|required|empty|must\s*be|cannot|tool[- ]?pair/i.test(msg)
  ) {
    return 400;
  }
  return 500;
}

/**
 * Handle complex feature HTTP routes:
 *
 * 1. Playbooks API:
 *    - `GET    /api/playbooks`
 *    - `POST   /api/playbooks`
 *    - `DELETE /api/playbooks/:id`
 *    - `POST   /api/playbooks/run-check`
 *
 * 2. Memory Atlas API:
 *    - `GET    /api/memories/clusters`
 *    - `GET    /api/memories/dedupe`
 *    - `POST   /api/memories/merge`
 *    - `GET    /api/memories/export`
 *    - `POST   /api/memories/import`
 *
 * 3. Read-Only Workspace SQLite Explorer:
 *    - `GET    /api/workspace/sqlite`
 *
 * 4. Non-Destructive Session Context Pruning API:
 *    - `POST   /api/sessions/:id/context-prune`
 *    - `POST   /api/sessions/:id/context-restore`
 *
 * @param {Object} ctx
 * @param {import('node:http').IncomingMessage} ctx.request
 * @param {import('node:http').ServerResponse} ctx.response
 * @param {URL} ctx.url
 * @param {string} ctx.pathname
 * @param {string} ctx.rawPath
 * @param {string} ctx.method
 * @param {() => Promise<any>} ctx.getRuntime
 * @param {(req: any, maxBytes?: number) => Promise<Record<string, any>>} ctx.readJsonBody
 * @param {(res: any, status: number, data: any) => void} ctx.sendJson
 * @param {(rawPath: string) => boolean} [ctx.hasTraversalPattern]
 * @param {(raw: string, label?: string) => string} [ctx.safeDecodeIdParam]
 * @returns {Promise<boolean>} true if route handled
 */
export async function handleComplexFeatureRoutes(ctx = {}) {
  const request = ctx.request ?? ctx.req;
  const response = ctx.response ?? ctx.res;
  const url = ctx.url || new URL(request?.url || ctx.pathname || '/', 'http://localhost');
  const pathname = ctx.pathname ?? url.pathname;
  const rawPath = ctx.rawPath ?? pathname;
  const method = String(ctx.method ?? request?.method ?? 'GET').toUpperCase();
  const getRuntime = typeof ctx.getRuntime === 'function'
    ? ctx.getRuntime
    : async () => ctx.runtime;
  const readJsonBody = ctx.readJsonBody;
  const sendJson = ctx.sendJson;
  const hasTraversalPattern = typeof ctx.hasTraversalPattern === 'function'
    ? ctx.hasTraversalPattern
    : defaultHasTraversalPattern;
  const safeDecodeIdParam = typeof ctx.safeDecodeIdParam === 'function'
    ? ctx.safeDecodeIdParam
    : defaultSafeDecodeIdParam;

  // =========================================================================
  // 1. Playbooks API
  // =========================================================================
  if (pathname === '/api/playbooks' && method === 'GET') {
    try {
      const rt = await getRuntime();
      const listPlaybooks = requireRuntimeMethod(rt, 'listPlaybooks');
      const raw = await listPlaybooks();
      const playbooks = Array.isArray(raw)
        ? raw
        : (raw && Array.isArray(raw.playbooks) ? raw.playbooks : []);
      sendJson(response, 200, { playbooks });
    } catch (error) {
      sendRouteError(response, sendJson, error, 500);
    }
    return true;
  }

  if (pathname === '/api/playbooks' && method === 'POST') {
    try {
      const body = await readJsonBody(request);
      const rt = await getRuntime();
      const savePlaybook = requireRuntimeMethod(rt, 'savePlaybook');
      const saved = await savePlaybook(body);
      const playbook =
        saved && typeof saved === 'object' && 'playbook' in saved && !('steps' in saved)
          ? saved.playbook
          : saved;
      sendJson(response, 200, { playbook });
    } catch (error) {
      sendRouteError(response, sendJson, error, 400);
    }
    return true;
  }

  if (pathname === '/api/playbooks/run-check' && method === 'POST') {
    let abortController = null;
    let onAbort = null;
    try {
      const body = await readJsonBody(request);
      const command = typeof body.command === 'string' ? body.command.trim() : '';
      if (!command) {
        sendJson(response, 400, { error: 'command must be a non-empty string', code: 'INVALID_COMMAND' });
        return true;
      }

      /** @type {number | undefined} */
      let timeoutMs;
      if (body.timeoutMs !== undefined && body.timeoutMs !== null && body.timeoutMs !== '') {
        const parsedTimeout = Number(body.timeoutMs);
        if (!Number.isFinite(parsedTimeout) || parsedTimeout < 1) {
          sendJson(response, 400, { error: 'timeoutMs must be a positive number', code: 'INVALID_TIMEOUT' });
          return true;
        }
        timeoutMs = Math.min(120000, Math.floor(parsedTimeout));
      }

      const rt = await getRuntime();
      const runPlaybookCheckStep = requireRuntimeMethod(rt, 'runPlaybookCheckStep');

      /** @type {Record<string, any>} */
      const stepArgs = { command };
      if (timeoutMs !== undefined) stepArgs.timeoutMs = timeoutMs;

      if (typeof request?.on === 'function' && typeof response?.on === 'function') {
        abortController = new AbortController();
        onAbort = () => {
          if (!response.writableEnded && !abortController.signal.aborted) {
            abortController.abort();
          }
        };
        request.on('aborted', onAbort);
        response.on('close', onAbort);
        stepArgs.signal = abortController.signal;
      }

      const result = await runPlaybookCheckStep(stepArgs);
      sendJson(response, 200, { result });
    } catch (error) {
      const msg = String(error?.message || '');
      const fallback =
        error?.code === 'CATASTROPHIC_COMMAND' ||
        /unsafe|blocked|forbidden|catastrophic|policy|command|invalid/i.test(msg)
          ? 400
          : 500;
      sendRouteError(response, sendJson, error, fallback);
    } finally {
      if (onAbort && typeof request?.off === 'function' && typeof response?.off === 'function') {
        request.off('aborted', onAbort);
        response.off('close', onAbort);
      }
    }
    return true;
  }

  const deletePlaybookMatch = /^\/api\/playbooks\/([^/]+)$/.exec(pathname);
  if ((deletePlaybookMatch || rawPath.startsWith('/api/playbooks/')) && method === 'DELETE') {
    if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/playbooks/')) {
      sendJson(response, 403, { error: 'Forbidden', code: 'FORBIDDEN_PATH' });
      return true;
    }
    if (!deletePlaybookMatch) {
      sendJson(response, 404, { error: 'Not found' });
      return true;
    }
    try {
      const id = safeDecodeIdParam(deletePlaybookMatch[1], 'playbook id');
      const rt = await getRuntime();
      const deletePlaybook = requireRuntimeMethod(rt, 'deletePlaybook');
      const result = await deletePlaybook(id);
      if (
        result === false ||
        result === null ||
        (result && typeof result === 'object' && result.deleted === false)
      ) {
        sendJson(response, 404, { error: 'Playbook not found', code: 'PLAYBOOK_NOT_FOUND', id });
        return true;
      }
      sendJson(response, 200, {
        ...(result && typeof result === 'object' ? result : {}),
        ok: true,
        id
      });
    } catch (error) {
      const code = String(error?.code || '').toUpperCase();
      const msg = String(error?.message || '');
      let fallback = 400;
      if (code === 'PLAYBOOK_NOT_FOUND' || /not\s*found/i.test(msg)) {
        fallback = 404;
      } else if (code === 'BUILTIN_PLAYBOOK_IMMUTABLE' || /built-?in|immutable|forbidden/i.test(msg)) {
        fallback = 403;
      }
      sendRouteError(response, sendJson, error, fallback);
    }
    return true;
  }

  // =========================================================================
  // 2. Memory Atlas API
  // =========================================================================
  if (pathname === '/api/memories/clusters' && method === 'GET') {
    try {
      const rt = await getRuntime();
      const getMemoryClusters = requireRuntimeMethod(rt, 'getMemoryClusters');
      /** @type {Record<string, any>} */
      const opts = {};
      const simRaw = url.searchParams.get('simThreshold') ?? url.searchParams.get('threshold');
      if (simRaw !== null && simRaw.trim() !== '') {
        const parsed = Number(simRaw);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          sendJson(response, 400, { error: 'simThreshold must be a number between 0 and 1' });
          return true;
        }
        opts.simThreshold = parsed;
      }
      const category = (url.searchParams.get('category') || '').trim().toLowerCase();
      if (category) opts.category = category;

      const data = Object.keys(opts).length > 0
        ? await getMemoryClusters(opts)
        : await getMemoryClusters();
      sendJson(response, 200, data);
    } catch (error) {
      sendRouteError(response, sendJson, error, 500);
    }
    return true;
  }

  if (pathname === '/api/memories/dedupe' && method === 'GET') {
    try {
      const rt = await getRuntime();
      const findMemoryDuplicates = requireRuntimeMethod(rt, 'findMemoryDuplicates');
      /** @type {Record<string, any>} */
      const opts = {};
      const thresholdRaw = url.searchParams.get('threshold');
      if (thresholdRaw !== null && thresholdRaw.trim() !== '') {
        const parsed = Number(thresholdRaw);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          sendJson(response, 400, { error: 'threshold must be a number between 0 and 1' });
          return true;
        }
        opts.threshold = parsed;
      }
      const maxPairsRaw = url.searchParams.get('maxPairs');
      if (maxPairsRaw !== null && maxPairsRaw.trim() !== '') {
        const parsed = Number(maxPairsRaw);
        if (!Number.isFinite(parsed) || parsed < 1) {
          sendJson(response, 400, { error: 'maxPairs must be a positive number' });
          return true;
        }
        opts.maxPairs = Math.min(200, Math.floor(parsed));
      }
      const category = (url.searchParams.get('category') || '').trim().toLowerCase();
      if (category) opts.category = category;

      const data = Object.keys(opts).length > 0
        ? await findMemoryDuplicates(opts)
        : await findMemoryDuplicates();
      sendJson(response, 200, data);
    } catch (error) {
      sendRouteError(response, sendJson, error, 500);
    }
    return true;
  }

  if (pathname === '/api/memories/merge' && method === 'POST') {
    try {
      const body = await readJsonBody(request);
      const keepId = typeof body.keepId === 'string' ? body.keepId.trim() : '';
      if (!keepId) {
        sendJson(response, 400, { error: 'keepId must be a non-empty string', code: 'INVALID_MERGE_REQUEST' });
        return true;
      }
      const rawDropList = Array.isArray(body.dropIds)
        ? body.dropIds
        : (typeof body.removeId === 'string' && body.removeId.trim() ? [body.removeId] : null);
      if (!rawDropList) {
        sendJson(response, 400, { error: 'dropIds (or removeId) must be provided', code: 'INVALID_MERGE_REQUEST' });
        return true;
      }
      const dropIds = [
        ...new Set(
          rawDropList
            .filter((item) => typeof item === 'string' && item.trim())
            .map((item) => item.trim())
        )
      ];
      if (dropIds.length === 0) {
        sendJson(response, 400, { error: 'dropIds must contain at least one memory ID', code: 'INVALID_MERGE_REQUEST' });
        return true;
      }
      if (body.mergedContent !== undefined && body.mergedContent !== null && typeof body.mergedContent !== 'string') {
        sendJson(response, 400, { error: 'mergedContent must be a string', code: 'INVALID_MERGE_REQUEST' });
        return true;
      }
      if (body.mergedTags !== undefined && body.mergedTags !== null && !Array.isArray(body.mergedTags)) {
        sendJson(response, 400, { error: 'mergedTags must be an array of strings', code: 'INVALID_MERGE_REQUEST' });
        return true;
      }

      const rt = await getRuntime();
      const mergeMemories = requireRuntimeMethod(rt, 'mergeMemories');
      const mergeInput = {
        keepId,
        dropIds,
        ...(typeof body.mergedContent === 'string' ? { mergedContent: body.mergedContent } : {}),
        ...(Array.isArray(body.mergedTags) ? { mergedTags: body.mergedTags } : {})
      };
      const result = await mergeMemories(mergeInput);
      sendJson(response, 200, {
        ...(result && typeof result === 'object' ? result : {}),
        memory: result?.memory ?? result ?? null,
        removedIds: Array.isArray(result?.removedIds) ? result.removedIds : []
      });
    } catch (error) {
      const msg = String(error?.message || '');
      const fallback = /not\s*found/i.test(msg) ? 404 : 400;
      sendRouteError(response, sendJson, error, fallback);
    }
    return true;
  }

  if (pathname === '/api/memories/export' && method === 'GET') {
    try {
      const rt = await getRuntime();
      const exportMemories = requireRuntimeMethod(rt, 'exportMemories');
      const exported = await exportMemories();
      const download =
        url.searchParams.get('download') === '1' ||
        url.searchParams.get('download') === 'true';
      if (download && typeof response?.setHeader === 'function') {
        response.setHeader('Content-Disposition', 'attachment; filename="q-memory-vault.json"');
      }
      sendJson(response, 200, exported);
    } catch (error) {
      sendRouteError(response, sendJson, error, 500);
    }
    return true;
  }

  if (pathname === '/api/memories/import' && method === 'POST') {
    try {
      const body = await readJsonBody(request, MAX_MEMORY_IMPORT_BODY_BYTES);
      const dryRunQuery = url.searchParams.get('dryRun');
      const queryDryRun = dryRunQuery === '1' || dryRunQuery === 'true';
      const hasEnvelope = Object.prototype.hasOwnProperty.call(body, 'payload');
      const payload = hasEnvelope ? body.payload : body;
      const dryRun = body.dryRun !== undefined ? Boolean(body.dryRun) : queryDryRun;

      if (
        !payload ||
        typeof payload !== 'object' ||
        (!Array.isArray(payload) && !Array.isArray(payload.memories))
      ) {
        sendJson(response, 400, {
          error: 'Import payload must be a memory vault object with a memories array',
          code: 'INVALID_IMPORT_PAYLOAD'
        });
        return true;
      }

      const rt = await getRuntime();
      const importMemories = requireRuntimeMethod(rt, 'importMemories');
      const result = await importMemories(payload, { dryRun });
      sendJson(response, 200, result);
    } catch (error) {
      sendRouteError(response, sendJson, error, 400);
    }
    return true;
  }

  // =========================================================================
  // 3. Read-Only Workspace SQLite Explorer
  // =========================================================================
  if (pathname === '/api/workspace/sqlite' && method === 'GET') {
    try {
      const rt = await getRuntime();
      const workspaceRoot = rt?.workspaceRoot || rt?.cwd || rt?.config?.workspaceRoot || process.cwd();
      const data = executeWorkspaceSqliteExplorer(workspaceRoot, url);
      sendJson(response, 200, data);
    } catch (error) {
      sendRouteError(response, sendJson, error, 400);
    }
    return true;
  }

  // =========================================================================
  // 4. Non-Destructive Session Context Pruning API
  // =========================================================================
  const contextPruneMatch = /^\/api\/sessions\/([^/]+)\/context-prune$/.exec(pathname);
  if (
    method === 'POST' &&
    (contextPruneMatch || /^\/api\/sessions\/.*\/context-prune$/.test(rawPath))
  ) {
    if (hasTraversalPattern(rawPath) || !contextPruneMatch) {
      sendJson(response, 403, { error: 'Forbidden', code: 'FORBIDDEN_PATH' });
      return true;
    }
    try {
      const sessionId = safeDecodeIdParam(contextPruneMatch[1], 'session id');
      const body = await readJsonBody(request);
      if (body.entryIds !== undefined && !Array.isArray(body.entryIds)) {
        sendJson(response, 400, { error: 'entryIds must be an array of strings', code: 'INVALID_PRUNE_TARGET' });
        return true;
      }
      if (body.toolCallIds !== undefined && !Array.isArray(body.toolCallIds)) {
        sendJson(response, 400, { error: 'toolCallIds must be an array of strings', code: 'INVALID_PRUNE_TARGET' });
        return true;
      }
      if (body.reason !== undefined && body.reason !== null && typeof body.reason !== 'string') {
        sendJson(response, 400, { error: 'reason must be a string', code: 'INVALID_PRUNE_REASON' });
        return true;
      }

      const entryIds = Array.isArray(body.entryIds)
        ? body.entryIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())
        : [];
      const toolCallIds = Array.isArray(body.toolCallIds)
        ? body.toolCallIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())
        : [];
      if (entryIds.length === 0 && toolCallIds.length === 0) {
        sendJson(response, 400, {
          error: 'At least one entryId or toolCallId is required',
          code: 'INVALID_PRUNE_TARGET'
        });
        return true;
      }

      const rt = await getRuntime();
      const pruneSessionContext = requireRuntimeMethod(rt, 'pruneSessionContext');
      const result = await pruneSessionContext(sessionId, {
        entryIds,
        toolCallIds,
        ...(typeof body.reason === 'string' && body.reason.trim() ? { reason: body.reason.trim() } : {})
      });
      if (result && typeof result === 'object' && result.ok === false) {
        const status = resolveSessionContextErrorStatus({
          statusCode: result.statusCode,
          code: result.code || result.reason,
          message: result.error || result.reason
        });
        sendJson(response, status, {
          error: redactSecrets(result.error || result.reason || 'Failed to prune session context'),
          ...(result.code ? { code: result.code } : {}),
          ...(result.reason ? { reason: result.reason } : {})
        });
        return true;
      }
      sendJson(response, 200, {
        ...(result && typeof result === 'object' ? result : {}),
        ok: true
      });
    } catch (error) {
      sendRouteError(response, sendJson, error, resolveSessionContextErrorStatus(error));
    }
    return true;
  }

  const contextRestoreMatch = /^\/api\/sessions\/([^/]+)\/context-restore$/.exec(pathname);
  if (
    method === 'POST' &&
    (contextRestoreMatch || /^\/api\/sessions\/.*\/context-restore$/.test(rawPath))
  ) {
    if (hasTraversalPattern(rawPath) || !contextRestoreMatch) {
      sendJson(response, 403, { error: 'Forbidden', code: 'FORBIDDEN_PATH' });
      return true;
    }
    try {
      const sessionId = safeDecodeIdParam(contextRestoreMatch[1], 'session id');
      const body = await readJsonBody(request);
      if (body.restoreAll !== undefined && typeof body.restoreAll !== 'boolean') {
        sendJson(response, 400, { error: 'restoreAll must be a boolean', code: 'INVALID_RESTORE_TARGET' });
        return true;
      }
      if (body.entryIds !== undefined && !Array.isArray(body.entryIds)) {
        sendJson(response, 400, { error: 'entryIds must be an array of strings', code: 'INVALID_RESTORE_TARGET' });
        return true;
      }
      if (body.toolCallIds !== undefined && !Array.isArray(body.toolCallIds)) {
        sendJson(response, 400, { error: 'toolCallIds must be an array of strings', code: 'INVALID_RESTORE_TARGET' });
        return true;
      }

      const restoreAll = body.restoreAll === true;
      const entryIds = Array.isArray(body.entryIds)
        ? body.entryIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())
        : [];
      const toolCallIds = Array.isArray(body.toolCallIds)
        ? body.toolCallIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())
        : [];
      if (!restoreAll && entryIds.length === 0 && toolCallIds.length === 0) {
        sendJson(response, 400, {
          error: 'Specify restoreAll: true or at least one entryId or toolCallId',
          code: 'INVALID_RESTORE_TARGET'
        });
        return true;
      }

      const rt = await getRuntime();
      const restoreSessionContext = requireRuntimeMethod(rt, 'restoreSessionContext');
      const result = await restoreSessionContext(sessionId, {
        restoreAll,
        entryIds,
        toolCallIds
      });
      if (result && typeof result === 'object' && result.ok === false) {
        const status = resolveSessionContextErrorStatus({
          statusCode: result.statusCode,
          code: result.code || result.reason,
          message: result.error || result.reason
        });
        sendJson(response, status, {
          error: redactSecrets(result.error || result.reason || 'Failed to restore session context'),
          ...(result.code ? { code: result.code } : {}),
          ...(result.reason ? { reason: result.reason } : {})
        });
        return true;
      }
      sendJson(response, 200, {
        ...(result && typeof result === 'object' ? result : {}),
        ok: true
      });
    } catch (error) {
      sendRouteError(response, sendJson, error, resolveSessionContextErrorStatus(error));
    }
    return true;
  }

  return false;
}
