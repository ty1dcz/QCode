/**
 * Automation runtime: post-edit hooks, SQLite-backed scheduled tasks,
 * model fallback routing, and cached optional runtime capability probes.
 * Zero external dependencies.
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { DEFAULT_BLOCKED_PATTERNS } from '../../extensions/safety-guard.js';

const META_POST_EDIT_HOOKS_KEY = 'post_edit_hooks';
const META_MODEL_FALLBACK_CHAIN_KEY = 'model_fallback_chain';

const MAX_HOOKS = 10;
const MAX_HOOK_COMMAND_LENGTH = 500;
const MAX_NAME_LENGTH = 80;
const MAX_ID_LENGTH = 64;
const MAX_TASK_PROMPT_LENGTH = 4000;
const MAX_TASKS = 20;
const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
const MAX_HOOK_TIMEOUT_MS = 30_000;
const MAX_HOOK_OUTPUT_BYTES = 64 * 1024;
const HOOK_KILL_GRACE_MS = 1_000;

const SAFE_BASE_ENV_KEYS_LOWER = new Set([
  'path',
  'pathext',
  'systemroot',
  'comspec',
  'temp',
  'tmp',
  'tmpdir',
  'home',
  'userprofile',
  'appdata',
  'localappdata',
  'lang',
  'lc_all',
  'node_env',
  'number_of_processors'
]);

const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /\bBasic\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\btvly-[A-Za-z0-9_-]{8,}\b/g,
  /\b([A-Za-z0-9_]*KEY[A-Za-z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'`;,]+)/gi
];

const MIN_TASK_INTERVAL_MINUTES = 1;
const MAX_TASK_INTERVAL_MINUTES = 10_080;
const DEFAULT_TASK_INTERVAL_MINUTES = 60;
const SCHEDULER_TICK_MS = 30_000;

const MAX_FALLBACK_CHAIN = 5;
const DOCKER_PROBE_TIMEOUT_MS = 3_000;

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_STATUS_RE = /\b(?:429|500|502|503|504)\b/;
const RETRYABLE_MESSAGE_RE = /rate[\s_-]*limit|overloaded|timeout|timed[\s_-]*out|econnreset|etimedout/i;
const RETRYABLE_CODES = new Set(['ECONNRESET', 'ETIMEDOUT']);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  interval_minutes INTEGER NOT NULL DEFAULT 60,
  session_mode TEXT NOT NULL DEFAULT 'chat',
  workspace_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  last_status TEXT,
  created_at TEXT NOT NULL
);
`;

const requireFromHere = createRequire(import.meta.url);

/** @type {{ nodePty: boolean, docker: boolean, electronUpdater: boolean } | null} */
let cachedCapabilities = null;

/**
 * Resolve either an `openAppDatabase()` handle or a raw `DatabaseSync` instance.
 * @param {any} dbHandle
 * @returns {import('node:sqlite').DatabaseSync | null}
 */
function resolveDb(dbHandle) {
  const raw = dbHandle?.db ?? dbHandle;
  if (!raw || typeof raw.prepare !== 'function' || typeof raw.exec !== 'function') {
    return null;
  }
  if (typeof raw.isOpen === 'boolean' && !raw.isOpen) {
    return null;
  }
  return raw;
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
 * Match a shell command string against `DEFAULT_BLOCKED_PATTERNS`.
 * @param {string} command
 * @returns {{ id?: string, reason: string } | null}
 */
function matchBlockedCommand(command) {
  if (typeof command !== 'string' || !command) return null;
  for (const rule of DEFAULT_BLOCKED_PATTERNS) {
    if (rule.pattern.global || rule.pattern.sticky) {
      rule.pattern.lastIndex = 0;
    }
    if (rule.pattern.test(command)) {
      return rule;
    }
  }
  return null;
}

/**
 * Normalize a hook timeout in milliseconds to `[1, 30000]`.
 * @param {any} value
 * @param {number} [fallback]
 * @returns {number}
 */
function normalizeHookTimeout(value, fallback = DEFAULT_HOOK_TIMEOUT_MS) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(1, Math.floor(num)));
}

/**
 * Clamp scheduled task interval in minutes to `[1, 10080]`.
 * @param {any} value
 * @param {number} [fallback]
 * @returns {number}
 */
function clampIntervalMinutes(value, fallback = DEFAULT_TASK_INTERVAL_MINUTES) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(MAX_TASK_INTERVAL_MINUTES, Math.max(MIN_TASK_INTERVAL_MINUTES, Math.round(num)));
}

/**
 * Normalize a list of model profile IDs into a deduplicated array capped at 5 entries.
 * @param {any} raw
 * @returns {string[]}
 */
function normalizeFallbackChain(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  /** @type {string[]} */
  const result = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= MAX_FALLBACK_CHAIN) break;
  }
  return result;
}

/**
 * Convert a SQLite `scheduled_tasks` row into a normalized task object.
 * @param {Record<string, any>} row
 */
function mapTaskRow(row) {
  return {
    id: String(row.id),
    name: String(row.name),
    prompt: String(row.prompt),
    intervalMinutes: clampIntervalMinutes(row.interval_minutes),
    sessionMode: row.session_mode === 'project' ? 'project' : 'chat',
    workspaceId: typeof row.workspace_id === 'string' && row.workspace_id.trim()
      ? row.workspace_id.trim()
      : null,
    enabled: Boolean(row.enabled),
    lastRunAt: typeof row.last_run_at === 'string' && row.last_run_at ? row.last_run_at : null,
    lastStatus: typeof row.last_status === 'string' && row.last_status ? row.last_status : null,
    createdAt: typeof row.created_at === 'string' && row.created_at
      ? row.created_at
      : new Date().toISOString()
  };
}

/**
 * Create a shallow clone of a task object.
 * @param {ReturnType<typeof mapTaskRow>} task
 */
function cloneTask(task) {
  return { ...task };
}

/**
 * Resolve shell executable and arguments for executing a hook command string.
 * @param {string} command
 * @returns {{ executable: string, args: string[] }}
 */
function resolveShell(command) {
  if (process.platform === 'win32') {
    return {
      executable: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', command]
    };
  }
  return { executable: 'sh', args: ['-c', command] };
}

/**
 * Attempt to terminate a spawned hook process (including child tree on Windows).
 * @param {import('node:child_process').ChildProcess} child
 */
function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true
      });
      killer.on('error', () => {});
      killer.unref?.();
    } catch {
      // Fall through to child.kill().
    }
  }
  try {
    child.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
  } catch {
    // Process may have already exited.
  }
}

/**
 * Build a minimal safe baseline environment merged with explicit hook env vars
 * so host secrets (e.g. `OPENAI_API_KEY`, `TAVILY_API_KEY`, `BRAVE_API_KEY`, `SERPER_API_KEY`)
 * are never leaked to hook subprocesses.
 * @param {Record<string, string>} extraEnv
 * @returns {Record<string, string>}
 */
function buildChildEnv(extraEnv) {
  /** @type {Record<string, string>} */
  const base = {};
  for (const key of Object.keys(process.env)) {
    if (SAFE_BASE_ENV_KEYS_LOWER.has(key.toLowerCase())) {
      const value = process.env[key];
      if (typeof value === 'string') {
        base[key] = value;
      }
    }
  }
  return { ...base, ...extraEnv };
}

/**
 * Redact common credential patterns from hook stdout/stderr output.
 * @param {unknown} text
 * @returns {string}
 */
function redactSecrets(text) {
  let result = String(text ?? '');
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, (match, keyName) => {
      if (/^Bearer\s+/i.test(match)) return 'Bearer [REDACTED]';
      if (/^Basic\s+/i.test(match)) return 'Basic [REDACTED]';
      if (typeof keyName === 'string' && /KEY/i.test(keyName) && match.includes('=')) {
        return `${keyName}=[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return result;
}

/**
 * Append a Buffer chunk while capping total retained bytes.
 * @param {Buffer[]} chunks
 * @param {{ bytes: number, truncated: boolean }} state
 * @param {Buffer} chunk
 */
function appendCappedBuffer(chunks, state, chunk) {
  if (!chunk || chunk.length === 0) return;
  if (state.bytes >= MAX_HOOK_OUTPUT_BYTES) {
    state.truncated = true;
    return;
  }
  const remaining = MAX_HOOK_OUTPUT_BYTES - state.bytes;
  if (chunk.length > remaining) {
    chunks.push(chunk.subarray(0, remaining));
    state.bytes += remaining;
    state.truncated = true;
  } else {
    chunks.push(chunk);
    state.bytes += chunk.length;
  }
}

/**
 * Execute a single post-edit hook command sequentially with timeout and output caps.
 * @param {{ id: string, name: string, command: string, enabled: boolean, timeoutMs: number }} hook
 * @param {{ cwd: string, changedFiles: string[] }} context
 * @returns {Promise<{ id: string, name: string, ok: boolean, exitCode: number | null, stdout: string, stderr: string, durationMs: number }>}
 */
function executeHook(hook, { cwd, changedFiles }) {
  const blockedRule = matchBlockedCommand(hook.command);
  if (blockedRule) {
    return Promise.resolve({
      id: hook.id,
      name: hook.name,
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: `[safety-guard] ${blockedRule.reason}`,
      durationMs: 0
    });
  }

  const timeoutMs = normalizeHookTimeout(hook.timeoutMs);
  const { executable, args } = resolveShell(hook.command);
  const startedAt = Date.now();

  return new Promise((resolveResult) => {
    /** @type {Buffer[]} */
    const stdoutChunks = [];
    /** @type {Buffer[]} */
    const stderrChunks = [];
    const stdoutState = { bytes: 0, truncated: false };
    const stderrState = { bytes: 0, truncated: false };

    let settled = false;
    let timedOut = false;
    let spawnErrorMessage = '';
    /** @type {NodeJS.Timeout | null} */
    let timeoutTimer = null;
    /** @type {NodeJS.Timeout | null} */
    let forceSettleTimer = null;

    const finalize = (exitCode) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (forceSettleTimer) {
        clearTimeout(forceSettleTimer);
        forceSettleTimer = null;
      }

      let stdout = Buffer.concat(stdoutChunks).toString('utf8');
      if (stdoutState.truncated) {
        stdout += '\n[output truncated]';
      }
      stdout = redactSecrets(stdout);

      let stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (stderrState.truncated) {
        stderr += '\n[output truncated]';
      }
      if (timedOut) {
        stderr = stderr
          ? `${stderr}\nHook timed out after ${timeoutMs}ms.`
          : `Hook timed out after ${timeoutMs}ms.`;
      } else if (spawnErrorMessage) {
        stderr = stderr ? `${stderr}\n${spawnErrorMessage}` : spawnErrorMessage;
      }
      stderr = redactSecrets(stderr);

      const normalizedExitCode = timedOut || spawnErrorMessage
        ? null
        : (typeof exitCode === 'number' ? exitCode : null);

      resolveResult({
        id: hook.id,
        name: hook.name,
        ok: !timedOut && !spawnErrorMessage && normalizedExitCode === 0,
        exitCode: normalizedExitCode,
        stdout,
        stderr,
        durationMs: Math.max(0, Date.now() - startedAt)
      });
    };

    /** @type {import('node:child_process').ChildProcess} */
    let child;
    try {
      child = spawn(executable, args, {
        cwd,
        env: buildChildEnv({
          Q_WORKSPACE_ROOT: cwd,
          Q_CHANGED_FILES: JSON.stringify(changedFiles),
          Q_HOOK_ID: hook.id,
          Q_HOOK_NAME: hook.name
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (err) {
      spawnErrorMessage = err instanceof Error ? err.message : String(err);
      finalize(null);
      return;
    }

    child.stdout?.on('data', (chunk) => appendCappedBuffer(stdoutChunks, stdoutState, Buffer.from(chunk)));
    child.stderr?.on('data', (chunk) => appendCappedBuffer(stderrChunks, stderrState, Buffer.from(chunk)));

    child.once('error', (err) => {
      spawnErrorMessage = err instanceof Error ? err.message : String(err);
      finalize(null);
    });

    child.once('close', (code) => {
      finalize(code);
    });

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateChild(child);
      forceSettleTimer = setTimeout(() => finalize(null), HOOK_KILL_GRACE_MS);
      forceSettleTimer.unref?.();
    }, timeoutMs);
    timeoutTimer.unref?.();
  });
}

/**
 * Determine whether a scheduled task is due to execute at `nowMs`.
 * @param {ReturnType<typeof mapTaskRow>} task
 * @param {number} nowMs
 * @returns {boolean}
 */
function isTaskDue(task, nowMs) {
  if (!task.enabled) return false;
  if (!task.lastRunAt) return true;
  const lastMs = Date.parse(task.lastRunAt);
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs >= task.intervalMinutes * 60_000;
}

/**
 * Check whether an optional Node module is resolvable without executing it.
 * @param {string} moduleName
 * @returns {boolean}
 */
function canResolveModule(moduleName) {
  try {
    requireFromHere.resolve(moduleName);
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe whether Docker CLI is installed and runnable.
 * @returns {boolean}
 */
function canRunDocker() {
  try {
    const result = spawnSync('docker', ['--version'], {
      stdio: 'ignore',
      timeout: DOCKER_PROBE_TIMEOUT_MS,
      windowsHide: true
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

/**
 * Detect whether a model/provider error is transient and eligible for fallback retry.
 * Matches HTTP 429/500/502/503/504, rate limit, overloaded, timeout, ECONNRESET, and ETIMEDOUT.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isRetryableModelError(err) {
  if (!err) return false;

  if (typeof err === 'string') {
    return RETRYABLE_STATUS_RE.test(err) || RETRYABLE_MESSAGE_RE.test(err);
  }

  if (typeof err !== 'object') return false;
  const obj = /** @type {Record<string, any>} */ (err);

  const statuses = [
    obj.status,
    obj.statusCode,
    obj.httpStatus,
    obj.response?.status,
    obj.cause?.status,
    obj.cause?.statusCode
  ];
  for (const status of statuses) {
    const num = Number(status);
    if (Number.isInteger(num) && RETRYABLE_HTTP_STATUSES.has(num)) {
      return true;
    }
  }

  const codes = [obj.code, obj.cause?.code, obj.errno];
  for (const code of codes) {
    if (typeof code === 'string' && RETRYABLE_CODES.has(code.toUpperCase())) {
      return true;
    }
  }

  const texts = [
    obj.name,
    obj.message,
    obj.error?.message,
    obj.cause?.message
  ];
  for (const text of texts) {
    if (typeof text !== 'string' || !text) continue;
    if (RETRYABLE_STATUS_RE.test(text) || RETRYABLE_MESSAGE_RE.test(text)) {
      return true;
    }
  }

  return false;
}

/**
 * Probe optional runtime capabilities (cached, fast, non-throwing).
 * @returns {{ nodePty: boolean, docker: boolean, electronUpdater: boolean }}
 */
export function probeOptionalRuntimeCapabilities() {
  if (!cachedCapabilities) {
    cachedCapabilities = {
      nodePty: canResolveModule('node-pty'),
      docker: canRunDocker(),
      electronUpdater: canResolveModule('electron-updater')
    };
  }
  return { ...cachedCapabilities };
}

/**
 * Create an automation manager for post-edit hooks, scheduled tasks, and model fallback routing.
 * Falls back to in-memory storage when no SQLite database handle is supplied.
 *
 * @param {Object} [options]
 * @param {any} [options.dbHandle]
 * @param {(task: ReturnType<typeof mapTaskRow>) => any} [options.onTriggerTask]
 */
export function createAutomationManager({ dbHandle, onTriggerTask } = {}) {
  /** @type {Array<{ id: string, name: string, command: string, enabled: boolean, timeoutMs: number }>} */
  let memoryHooks = [];
  /** @type {Map<string, ReturnType<typeof mapTaskRow>>} */
  const memoryTasks = new Map();
  /** @type {string[]} */
  let memoryFallbackChain = [];

  /** @type {NodeJS.Timeout | null} */
  let schedulerTimer = null;
  const inFlightTaskIds = new Set();

  const ensureSchema = () => {
    const db = resolveDb(dbHandle);
    if (!db) return null;
    db.exec(SCHEMA_SQL);
    return db;
  };

  // Ensure tables exist immediately when backed by SQLite.
  try {
    ensureSchema();
  } catch {
    // Allow graceful fallback if DB is temporarily unavailable.
  }

  const readMetaJson = (key, fallback) => {
    const db = resolveDb(dbHandle);
    if (!db) return undefined;
    try {
      const row = db.prepare('SELECT v FROM meta WHERE k = ?').get(key);
      if (!row?.v) return fallback;
      return safeJsonParse(row.v, fallback);
    } catch {
      return fallback;
    }
  };

  const writeMetaJson = (key, value) => {
    const db = ensureSchema();
    if (!db) return false;
    db.prepare(`
      INSERT INTO meta (k, v) VALUES (?, ?)
      ON CONFLICT(k) DO UPDATE SET v = excluded.v
    `).run(key, JSON.stringify(value));
    return true;
  };

  const readHooks = () => {
    const raw = readMetaJson(META_POST_EDIT_HOOKS_KEY, []);
    const source = raw === undefined ? memoryHooks : (Array.isArray(raw) ? raw : []);
    /** @type {Array<{ id: string, name: string, command: string, enabled: boolean, timeoutMs: number }>} */
    const normalized = [];
    for (const item of source) {
      if (!item || typeof item !== 'object') continue;
      const command = typeof item.command === 'string' ? item.command.trim() : '';
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id || id.length > MAX_ID_LENGTH || !command || command.length > MAX_HOOK_COMMAND_LENGTH || command.includes('\0')) continue;
      const name = typeof item.name === 'string' && item.name.trim()
        ? item.name.trim().slice(0, MAX_NAME_LENGTH)
        : command.slice(0, 60);
      normalized.push({
        id,
        name,
        command,
        enabled: Boolean(item.enabled),
        timeoutMs: normalizeHookTimeout(item.timeoutMs)
      });
      if (normalized.length >= MAX_HOOKS) break;
    }
    return normalized;
  };

  const persistHooks = (hooks) => {
    if (!writeMetaJson(META_POST_EDIT_HOOKS_KEY, hooks)) {
      memoryHooks = hooks.map((h) => ({ ...h }));
    }
  };

  const listHooks = () => readHooks().map((hook) => ({ ...hook, command: redactSecrets(hook.command) }));

  const saveHook = (hook) => {
    if (!hook || typeof hook !== 'object') {
      throw new TypeError('Hook must be an object.');
    }

    const command = typeof hook.command === 'string' ? hook.command.trim() : '';
    if (!command || command.includes('\0')) {
      throw new Error('Hook command must be a non-empty string.');
    }
    if (command.length > MAX_HOOK_COMMAND_LENGTH) {
      throw new Error(`Hook command must not exceed ${MAX_HOOK_COMMAND_LENGTH} characters.`);
    }

    const blockedRule = matchBlockedCommand(command);
    if (blockedRule) {
      throw new Error(`Post-edit hook command blocked by safety guard: ${blockedRule.reason}`);
    }

    const hooks = readHooks();
    const rawId = typeof hook.id === 'string' ? hook.id.trim() : '';
    if (rawId.length > MAX_ID_LENGTH) {
      throw new Error(`Hook id must not exceed ${MAX_ID_LENGTH} characters.`);
    }
    const existingIndex = rawId ? hooks.findIndex((item) => item.id === rawId) : -1;
    const existing = existingIndex >= 0 ? hooks[existingIndex] : null;

    if (!existing && hooks.length >= MAX_HOOKS) {
      throw new Error(`Maximum of ${MAX_HOOKS} post-edit hooks allowed.`);
    }

    const id = existing ? existing.id : (rawId || randomUUID());
    const rawName = typeof hook.name === 'string' ? hook.name.trim() : '';
    if (rawName.length > MAX_NAME_LENGTH) {
      throw new Error(`Hook name must not exceed ${MAX_NAME_LENGTH} characters.`);
    }
    const name = rawName || (existing ? existing.name : command.slice(0, 60));
    const enabled = hook.enabled !== undefined
      ? Boolean(hook.enabled)
      : (existing ? existing.enabled : false);
    const timeoutMs = normalizeHookTimeout(
      hook.timeoutMs,
      existing ? existing.timeoutMs : DEFAULT_HOOK_TIMEOUT_MS
    );

    const saved = { id, name, command, enabled, timeoutMs };
    if (existingIndex >= 0) {
      hooks[existingIndex] = saved;
    } else {
      hooks.push(saved);
    }

    persistHooks(hooks);
    return { ...saved };
  };

  const deleteHook = (id) => {
    const targetId = typeof id === 'string' ? id.trim() : '';
    if (!targetId) return false;
    const hooks = readHooks();
    const next = hooks.filter((item) => item.id !== targetId);
    if (next.length === hooks.length) return false;
    persistHooks(next);
    return true;
  };

  const runPostEditHooks = async ({ workspaceRoot, changedFiles } = {}) => {
    const enabledHooks = readHooks().filter((hook) => hook.enabled);
    if (enabledHooks.length === 0) return [];

    const cwd = typeof workspaceRoot === 'string' && workspaceRoot.trim()
      ? resolve(workspaceRoot)
      : process.cwd();
    const files = Array.isArray(changedFiles)
      ? changedFiles.map((file) => String(file)).filter(Boolean)
      : [];

    /** @type {Array<{ id: string, name: string, ok: boolean, exitCode: number | null, stdout: string, stderr: string, durationMs: number }>} */
    const results = [];
    for (const hook of enabledHooks) {
      results.push(await executeHook(hook, { cwd, changedFiles: files }));
    }
    return results;
  };

  const getTaskById = (id) => {
    const db = ensureSchema();
    if (!db) {
      const task = memoryTasks.get(id);
      return task ? cloneTask(task) : null;
    }
    const row = db.prepare(`
      SELECT id, name, prompt, interval_minutes, session_mode, workspace_id,
             enabled, last_run_at, last_status, created_at
      FROM scheduled_tasks
      WHERE id = ?
    `).get(id);
    return row ? mapTaskRow(row) : null;
  };

  const listTasks = () => {
    const db = ensureSchema();
    if (!db) {
      return [...memoryTasks.values()]
        .sort((a, b) => (b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)))
        .map(cloneTask);
    }
    const rows = db.prepare(`
      SELECT id, name, prompt, interval_minutes, session_mode, workspace_id,
             enabled, last_run_at, last_status, created_at
      FROM scheduled_tasks
      ORDER BY created_at DESC, id ASC
    `).all();
    return rows.map(mapTaskRow);
  };

  const saveTask = (task) => {
    if (!task || typeof task !== 'object') {
      throw new TypeError('Task must be an object.');
    }

    const prompt = typeof task.prompt === 'string' ? task.prompt.trim() : '';
    if (!prompt) {
      throw new Error('Task prompt must be a non-empty string.');
    }
    if (prompt.length > MAX_TASK_PROMPT_LENGTH) {
      throw new Error(`Task prompt must not exceed ${MAX_TASK_PROMPT_LENGTH} characters.`);
    }

    const rawId = typeof task.id === 'string' ? task.id.trim() : '';
    if (rawId.length > MAX_ID_LENGTH) {
      throw new Error(`Task id must not exceed ${MAX_ID_LENGTH} characters.`);
    }
    const existing = rawId ? getTaskById(rawId) : null;
    if (!existing) {
      const dbForCount = ensureSchema();
      const taskCount = dbForCount
        ? Number(dbForCount.prepare('SELECT COUNT(*) AS cnt FROM scheduled_tasks').get()?.cnt ?? 0)
        : memoryTasks.size;
      if (taskCount >= MAX_TASKS) {
        throw new Error(`Maximum of ${MAX_TASKS} scheduled tasks allowed.`);
      }
    }
    const id = existing ? existing.id : (rawId || randomUUID());

    const rawName = typeof task.name === 'string' ? task.name.trim() : '';
    if (rawName.length > MAX_NAME_LENGTH) {
      throw new Error(`Task name must not exceed ${MAX_NAME_LENGTH} characters.`);
    }
    const name = rawName || (existing ? existing.name : prompt.slice(0, 60));
    const intervalMinutes = clampIntervalMinutes(
      task.intervalMinutes,
      existing ? existing.intervalMinutes : DEFAULT_TASK_INTERVAL_MINUTES
    );
    const sessionMode = task.sessionMode !== undefined
      ? (task.sessionMode === 'project' ? 'project' : 'chat')
      : (existing ? existing.sessionMode : 'chat');
    const workspaceId = task.workspaceId !== undefined
      ? (typeof task.workspaceId === 'string' && task.workspaceId.trim() ? task.workspaceId.trim() : null)
      : (existing ? existing.workspaceId : null);
    const enabled = task.enabled !== undefined
      ? Boolean(task.enabled)
      : (existing ? existing.enabled : false);
    const lastRunAt = task.lastRunAt !== undefined
      ? (typeof task.lastRunAt === 'string' && task.lastRunAt ? task.lastRunAt : null)
      : (existing ? existing.lastRunAt : null);
    const lastStatus = task.lastStatus !== undefined
      ? (typeof task.lastStatus === 'string' && task.lastStatus ? task.lastStatus : null)
      : (existing ? existing.lastStatus : null);
    const createdAt = existing ? existing.createdAt : new Date().toISOString();

    const saved = {
      id,
      name,
      prompt,
      intervalMinutes,
      sessionMode,
      workspaceId,
      enabled,
      lastRunAt,
      lastStatus,
      createdAt
    };

    const db = ensureSchema();
    if (!db) {
      memoryTasks.set(id, saved);
      return cloneTask(saved);
    }

    db.prepare(`
      INSERT INTO scheduled_tasks (
        id, name, prompt, interval_minutes, session_mode, workspace_id,
        enabled, last_run_at, last_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        prompt = excluded.prompt,
        interval_minutes = excluded.interval_minutes,
        session_mode = excluded.session_mode,
        workspace_id = excluded.workspace_id,
        enabled = excluded.enabled,
        last_run_at = excluded.last_run_at,
        last_status = excluded.last_status
    `).run(
      saved.id,
      saved.name,
      saved.prompt,
      saved.intervalMinutes,
      saved.sessionMode,
      saved.workspaceId,
      saved.enabled ? 1 : 0,
      saved.lastRunAt,
      saved.lastStatus,
      saved.createdAt
    );

    return cloneTask(saved);
  };

  const deleteTask = (id) => {
    const targetId = typeof id === 'string' ? id.trim() : '';
    if (!targetId) return false;
    const db = ensureSchema();
    if (!db) {
      return memoryTasks.delete(targetId);
    }
    const result = db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(targetId);
    return Number(result.changes) > 0;
  };

  const updateTaskRunState = (id, lastRunAt, lastStatus) => {
    const db = resolveDb(dbHandle);
    if (!db) {
      const existing = memoryTasks.get(id);
      if (existing) {
        existing.lastRunAt = lastRunAt;
        existing.lastStatus = lastStatus;
      }
      return;
    }
    try {
      db.prepare(`
        UPDATE scheduled_tasks
        SET last_run_at = ?, last_status = ?
        WHERE id = ?
      `).run(lastRunAt, lastStatus, id);
    } catch {
      // Ignore state update failure if DB was closed mid-run.
    }
  };

  const executeTask = async (task) => {
    if (inFlightTaskIds.has(task.id)) {
      return {
        ok: false,
        skipped: true,
        status: 'skipped: already running',
        task: cloneTask(task)
      };
    }

    inFlightTaskIds.add(task.id);
    const runAt = new Date().toISOString();
    updateTaskRunState(task.id, runAt, 'running');

    let ok = true;
    let status = 'ok';

    try {
      if (typeof onTriggerTask !== 'function') {
        ok = false;
        status = 'skipped: no handler';
      } else {
        const result = await onTriggerTask({ ...task, lastRunAt: runAt, lastStatus: 'running' });
        if (result && typeof result === 'object' && result.ok === false) {
          ok = false;
          status = result.error
            ? `error: ${String(result.error).slice(0, 200)}`
            : 'error';
        }
      }
    } catch (err) {
      ok = false;
      const message = err instanceof Error ? err.message : String(err);
      status = `error: ${message.slice(0, 200)}`;
    } finally {
      updateTaskRunState(task.id, runAt, status);
      inFlightTaskIds.delete(task.id);
    }

    const updated = getTaskById(task.id) ?? {
      ...task,
      lastRunAt: runAt,
      lastStatus: status
    };
    return { ok, status, task: updated };
  };

  const runDueTasks = async () => {
    const nowMs = Date.now();
    const dueTasks = listTasks().filter((task) => isTaskDue(task, nowMs));
    for (const task of dueTasks) {
      await executeTask(task);
    }
  };

  const runTaskNow = async (id) => {
    const targetId = typeof id === 'string' ? id.trim() : '';
    if (!targetId) {
      throw new Error('Task id must be a non-empty string.');
    }
    const task = getTaskById(targetId);
    if (!task) {
      throw new Error(`Scheduled task not found: ${targetId}`);
    }
    return executeTask(task);
  };

  const startScheduler = () => {
    if (schedulerTimer !== null) return;
    schedulerTimer = setInterval(() => {
      runDueTasks().catch(() => {
        // Individual task errors are recorded in `last_status`.
      });
    }, SCHEDULER_TICK_MS);
    schedulerTimer.unref?.();
  };

  const stopScheduler = () => {
    if (schedulerTimer === null) return;
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  };

  const getFallbackChain = () => {
    const raw = readMetaJson(META_MODEL_FALLBACK_CHAIN_KEY, []);
    const source = raw === undefined ? memoryFallbackChain : raw;
    return normalizeFallbackChain(source);
  };

  const setFallbackChain = (profileIds) => {
    if (!Array.isArray(profileIds)) {
      throw new TypeError('Fallback chain must be an array of profile IDs.');
    }
    const normalized = normalizeFallbackChain(profileIds);
    if (!writeMetaJson(META_MODEL_FALLBACK_CHAIN_KEY, normalized)) {
      memoryFallbackChain = [...normalized];
    }
    return [...normalized];
  };

  return {
    listHooks,
    saveHook,
    deleteHook,
    runPostEditHooks,
    listTasks,
    saveTask,
    deleteTask,
    startScheduler,
    stopScheduler,
    runTaskNow,
    getFallbackChain,
    setFallbackChain
  };
}
