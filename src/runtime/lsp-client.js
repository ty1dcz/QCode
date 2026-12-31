// Zero-dependency LSP stdio JSON-RPC 2.0 client (Content-Length framing) and lazy server manager.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_DIAGNOSTICS_WAIT_MS = 300;

const MAX_HEADER_BYTES = 16 * 1024;
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;
const CLOSE_WAIT_TIMEOUT_MS = 1000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CRLF_CRLF = Buffer.from('\r\n\r\n', 'ascii');
const CLIENT_INFO = Object.freeze({ name: 'js-agent-starter', version: '1.0.0' });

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

const SERVER_BINARIES = Object.freeze({
  typescript: Object.freeze({
    baseName: 'typescript-language-server',
    args: Object.freeze(['--stdio'])
  }),
  python: Object.freeze({
    baseName: 'pyright-langserver',
    args: Object.freeze(['--stdio'])
  }),
  go: Object.freeze({
    baseName: 'gopls',
    args: Object.freeze(['serve'])
  }),
  rust: Object.freeze({
    baseName: 'rust-analyzer',
    args: Object.freeze([])
  }),
  cpp: Object.freeze({
    baseName: 'clangd',
    args: Object.freeze([])
  })
});

const LANGUAGE_SERVER_MAP = Object.freeze({
  typescript: 'typescript',
  ts: 'typescript',
  tsx: 'typescript',
  typescriptreact: 'typescript',
  javascript: 'typescript',
  js: 'typescript',
  jsx: 'typescript',
  javascriptreact: 'typescript',
  mjs: 'typescript',
  cjs: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  python: 'python',
  py: 'python',
  go: 'go',
  golang: 'go',
  rust: 'rust',
  rs: 'rust',
  c: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  cc: 'cpp',
  hpp: 'cpp',
  h: 'cpp'
});

const EXT_TO_LANGUAGE_ID = Object.freeze({
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescriptreact',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascriptreact',
  '.py': 'python',
  '.pyi': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp'
});

const EXT_TO_SERVER_KEY = Object.freeze({
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescript',
  '.js': 'typescript',
  '.mjs': 'typescript',
  '.cjs': 'typescript',
  '.jsx': 'typescript',
  '.py': 'python',
  '.pyi': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.c': 'cpp',
  '.h': 'cpp',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp'
});

/** @type {{ pathEnv: string, result: { typescript: string | null, python: string | null, go: string | null, rust: string | null, cpp: string | null } } | null} */
let cachedProbe = null;

/**
 * Create a structured Error with `code` and HTTP-friendly `statusCode`.
 * @param {string} message
 * @param {string} [code]
 * @param {number} [statusCode]
 * @returns {Error & { code: string, statusCode: number }}
 */
function createLspError(message, code = 'LSP_ERROR', statusCode = 500) {
  const err = /** @type {Error & { code: string, statusCode: number }} */ (new Error(message));
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

/**
 * Read an environment variable case-insensitively (for Windows `Path` vs `PATH`).
 * @param {string} name
 * @returns {string}
 */
function getEnvCaseInsensitive(name) {
  const target = name.toLowerCase();
  for (const key of Object.keys(process.env)) {
    if (key.toLowerCase() === target && typeof process.env[key] === 'string') {
      return process.env[key];
    }
  }
  return '';
}

/**
 * Build a minimal safe environment merged with explicit overrides.
 * @param {Record<string, string>} extraEnv
 * @returns {Record<string, string>}
 */
function buildChildEnv(extraEnv = {}) {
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
 * Validate optional env overrides.
 * @param {Record<string, string>} env
 * @returns {Record<string, string>}
 */
function sanitizeEnvMap(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    return {};
  }
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key || CONTROL_CHAR_RE.test(key) || key.includes('=')) {
      throw createLspError(`Invalid LSP environment variable name: ${key}`, 'INVALID_LSP_CONFIG', 400);
    }
    const strVal = String(value ?? '');
    if (strVal.includes('\0')) {
      throw createLspError(`Invalid LSP environment variable value for ${key}`, 'INVALID_LSP_CONFIG', 400);
    }
    out[key] = strVal;
  }
  return out;
}

/**
 * Check whether an error represents an abort.
 * @param {any} error
 * @returns {boolean}
 */
function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

/**
 * Check whether `candidate` is an existing executable file (regular file on Windows).
 * @param {string} candidate
 * @returns {boolean}
 */
function isExecutableFile(candidate) {
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Find an executable on PATH without spawning a shell.
 * On Windows, prefers `.cmd` for npm-installed language servers, then `.exe`, `.bat`, bare name.
 * @param {string} baseName
 * @param {string} pathEnv
 * @returns {string | null}
 */
function findOnPath(baseName, pathEnv) {
  if (!pathEnv) return null;
  const isWin = process.platform === 'win32';
  const candidates = isWin
    ? [`${baseName}.cmd`, `${baseName}.exe`, `${baseName}.bat`, baseName]
    : [baseName];

  const dirs = pathEnv
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  for (const dir of dirs) {
    for (const fileName of candidates) {
      const fullPath = path.join(dir, fileName);
      if (isExecutableFile(fullPath)) {
        return path.resolve(fullPath);
      }
    }
  }
  return null;
}

/**
 * Probe `PATH` for supported LSP servers (`typescript-language-server` and `pyright-langserver`).
 * Results are cached per `PATH` value unless `forceRefresh` is true.
 * @param {{ forceRefresh?: boolean }} [options]
 * @returns {{ typescript: string | null, python: string | null }}
 */
export function detectLspServers({ forceRefresh = false } = {}) {
  const pathEnv = getEnvCaseInsensitive('PATH');
  if (!forceRefresh && cachedProbe && cachedProbe.pathEnv === pathEnv) {
    return { ...cachedProbe.result };
  }

  const result = {
    typescript: findOnPath(SERVER_BINARIES.typescript.baseName, pathEnv),
    python: findOnPath(SERVER_BINARIES.python.baseName, pathEnv),
    go: findOnPath(SERVER_BINARIES.go.baseName, pathEnv),
    rust: findOnPath(SERVER_BINARIES.rust.baseName, pathEnv),
    cpp: findOnPath(SERVER_BINARIES.cpp.baseName, pathEnv)
  };
  cachedProbe = { pathEnv, result };
  return { ...result };
}

/**
 * Quote a single argument for `cmd.exe /d /s /c "..."` (used strictly for Windows `.cmd` wrappers).
 * Rejects CR/LF/NUL to prevent command injection.
 * @param {string} arg
 * @returns {string}
 */
function quoteCmdArg(arg) {
  const str = String(arg);
  if (str.includes('\0') || str.includes('\r') || str.includes('\n')) {
    throw createLspError('LSP command/arguments must not contain NUL, CR, or LF characters.', 'INVALID_LSP_CONFIG', 400);
  }
  if (str.length === 0) return '""';
  if (!/[\s"&|<>^()%]/.test(str)) return str;
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Build spawn invocation tuple without ever setting `shell: true`.
 * On Windows, invokes `cmd.exe /d /s /c` only when the executable extension is `.cmd`.
 * @param {string} command
 * @param {string[]} args
 * @returns {{ file: string, args: string[], verbatim: boolean }}
 */
function resolveSpawnInvocation(command, args) {
  if (process.platform === 'win32' && path.extname(command).toLowerCase() === '.cmd') {
    const comspec = getEnvCaseInsensitive('ComSpec') || 'cmd.exe';
    const parts = [quoteCmdArg(command), ...args.map(quoteCmdArg)];
    return {
      file: comspec,
      args: ['/d', '/s', '/c', `"${parts.join(' ')}"`],
      verbatim: true
    };
  }
  return { file: command, args: [...args], verbatim: false };
}

/**
 * Terminate a spawned child process (and its process tree on Windows when possible).
 * @param {import('node:child_process').ChildProcess | null} child
 */
function terminateChildProcess(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', () => {
        try { child.kill(); } catch { /* ignore */ }
      });
      killer.on('close', (code) => {
        if (code !== 0) {
          try { child.kill(); } catch { /* ignore */ }
        }
      });
      killer.unref?.();
      return;
    } catch {
      // Fall back to direct kill below.
    }
  }
  try {
    child.kill('SIGTERM');
    const fallback = setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, 500);
    fallback.unref?.();
  } catch {
    try { child.kill(); } catch { /* ignore */ }
  }
}

/**
 * Strip Windows extended-length path prefix (`\\?\`) when comparing paths.
 * @param {string} rawPath
 * @returns {string}
 */
function stripWinExtendedPrefix(rawPath) {
  let str = String(rawPath ?? '');
  if (process.platform === 'win32') {
    if (/^\\\\\?\\[a-zA-Z]:$/.test(str)) {
      str = `${str.slice(4)}\\`;
    } else if (/^\\\\\?\\[a-zA-Z]:[\\/]/.test(str)) {
      str = str.slice(4);
    }
    if (/^[a-zA-Z]:$/.test(str)) {
      str = `${str}\\`;
    }
  }
  return str;
}

/**
 * Convert a filesystem path to a canonical `file://` URI.
 * @param {string} filePath
 * @returns {string}
 */
function toFileUri(filePath) {
  if (typeof filePath === 'string' && filePath.startsWith('file://')) {
    return filePath;
  }
  return pathToFileURL(path.resolve(stripWinExtendedPrefix(filePath))).href;
}

/**
 * Normalize a URI into a stable lookup key (handling Windows drive-letter casing and percent encoding).
 * @param {string} uriOrPath
 * @returns {string}
 */
function normalizeUriKey(uriOrPath) {
  if (!uriOrPath || typeof uriOrPath !== 'string') return '';
  const rawUri = uriOrPath.startsWith('file://') ? uriOrPath : toFileUri(uriOrPath);
  if (rawUri.startsWith('file://')) {
    try {
      const fsPath = path.resolve(fileURLToPath(rawUri));
      return process.platform === 'win32' ? fsPath.toLowerCase() : fsPath;
    } catch {
      return process.platform === 'win32' ? rawUri.toLowerCase() : rawUri;
    }
  }
  return rawUri;
}

/**
 * Canonicalize a path for lexical/realpath containment checks.
 * @param {string} targetPath
 * @returns {string}
 */
function canonicalForCompare(targetPath) {
  const resolved = path.resolve(stripWinExtendedPrefix(targetPath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Check if `targetCmp` is strictly inside `rootCmp`.
 * @param {string} rootCmp
 * @param {string} targetCmp
 * @returns {boolean}
 */
function isStrictlyInsideDir(rootCmp, targetCmp) {
  const rel = path.relative(rootCmp, targetCmp);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel);
}

/**
 * Validate `filePath` is strictly inside `workspaceRoot` (lexical + `realpath` check).
 * @param {string} workspaceRoot
 * @param {string} filePath
 * @returns {{ absPath: string, relPath: string }}
 */
function resolveSafeWorkspaceFile(workspaceRoot, filePath) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || workspaceRoot.includes('\0')) {
    throw createLspError('Workspace root is required.', 'INVALID_PATH', 400);
  }
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    throw createLspError('File path is required.', 'INVALID_PATH', 400);
  }

  const rootAbs = path.resolve(stripWinExtendedPrefix(workspaceRoot));
  const cleanedTarget = stripWinExtendedPrefix(filePath);
  const absPath = path.isAbsolute(cleanedTarget)
    ? path.resolve(cleanedTarget)
    : path.resolve(rootAbs, cleanedTarget);

  const rootCmp = canonicalForCompare(rootAbs);
  const targetCmp = canonicalForCompare(absPath);
  if (!isStrictlyInsideDir(rootCmp, targetCmp)) {
    throw createLspError(`File path escapes workspace root: ${filePath}`, 'PATH_TRAVERSAL', 403);
  }

  let rootReal;
  try {
    rootReal = fs.realpathSync(rootAbs);
  } catch {
    throw createLspError(`Workspace root does not exist: ${workspaceRoot}`, 'INVALID_PATH', 400);
  }
  const rootRealCmp = canonicalForCompare(rootReal);

  let targetReal;
  try {
    targetReal = fs.realpathSync(absPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw createLspError(`File not found: ${filePath}`, 'FILE_NOT_FOUND', 404);
    }
    throw createLspError(`Cannot resolve file path: ${filePath}`, 'INVALID_PATH', 400);
  }

  if (!isStrictlyInsideDir(rootRealCmp, canonicalForCompare(targetReal))) {
    throw createLspError(`File path escapes workspace root via symlink: ${filePath}`, 'PATH_TRAVERSAL', 403);
  }

  const relPath = path.relative(rootAbs, absPath).split(path.sep).join('/');
  return { absPath: targetReal, relPath };
}

/**
 * Parse LSP frame headers from a raw header Buffer slice.
 * @param {Buffer} headerBuf
 * @returns {number}
 */
function parseContentLength(headerBuf) {
  const headerText = headerBuf.toString('ascii');
  const lines = headerText.split('\r\n');
  let contentLength = -1;

  for (const line of lines) {
    if (!line) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) {
      throw createLspError(`Malformed LSP header line: ${line}`, 'LSP_INVALID_HEADER', 502);
    }
    const name = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();
    if (name === 'content-length') {
      if (!/^\d+$/.test(value)) {
        throw createLspError(`Invalid LSP Content-Length header: ${value}`, 'LSP_INVALID_HEADER', 502);
      }
      contentLength = Number.parseInt(value, 10);
    }
  }

  if (contentLength < 0 || !Number.isSafeInteger(contentLength)) {
    throw createLspError('Missing LSP Content-Length header.', 'LSP_INVALID_HEADER', 502);
  }
  if (contentLength > MAX_MESSAGE_BYTES) {
    throw createLspError(`LSP message exceeds size limit (${contentLength} bytes).`, 'LSP_FRAME_TOO_LARGE', 502);
  }
  return contentLength;
}

/**
 * Hash text for change detection without keeping full document copies in memory.
 * @param {string} text
 * @returns {string}
 */
function hashText(text) {
  return createHash('sha1').update(text, 'utf8').digest('hex');
}

/**
 * Resolve URI and optional file path into a normalized URI string.
 * @param {{ uri?: string, filePath?: string }} doc
 * @returns {string}
 */
function resolveDocumentUri(doc) {
  if (doc?.uri && typeof doc.uri === 'string') return doc.uri;
  if (doc?.filePath && typeof doc.filePath === 'string') return toFileUri(doc.filePath);
  throw createLspError('Document `uri` or `filePath` is required.', 'INVALID_LSP_PARAMS', 400);
}

/**
 * Clamp LSP 0-based position coordinates to non-negative integers.
 * @param {unknown} value
 * @returns {number}
 */
function toNonNegativeInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.floor(num);
}

/**
 * Encode a JSON-RPC 2.0 object as an LSP `Content-Length:` framed UTF-8 Buffer.
 * @param {Record<string, any>} message
 * @returns {Buffer}
 */
function encodeLspFrame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
}

/**
 * Real LSP stdio JSON-RPC 2.0 client implementing UTF-8 byte-accurate `Content-Length:` framing.
 */
export class LspStdioClient {
  /**
   * @param {Object} options
   * @param {string} options.command
   * @param {string[]} [options.args]
   * @param {string} [options.cwd]
   * @param {Record<string, string>} [options.env]
   * @param {number} [options.requestTimeoutMs]
   * @param {(error: Error | null) => void} [options.onClose]
   * @param {(event: { uri: string, version: number | null, diagnostics: any[] }) => void} [options.onDiagnostics]
   */
  constructor({
    command,
    args = [],
    cwd,
    env = {},
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    onClose,
    onDiagnostics
  }) {
    if (typeof command !== 'string' || !command.trim() || CONTROL_CHAR_RE.test(command)) {
      throw createLspError('LSP server command must be a non-empty string without control characters.', 'INVALID_LSP_CONFIG', 400);
    }
    if (!Array.isArray(args) || args.some((a) => typeof a !== 'string' || a.includes('\0') || a.includes('\r') || a.includes('\n'))) {
      throw createLspError('LSP server args must be valid strings without NUL, CR, or LF.', 'INVALID_LSP_CONFIG', 400);
    }

    this.command = command.trim();
    this.args = [...args];
    this.cwd = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd) : undefined;
    this.env = sanitizeEnvMap(env);
    this.requestTimeoutMs = Number.isFinite(Number(requestTimeoutMs)) && Number(requestTimeoutMs) > 0
      ? Math.floor(Number(requestTimeoutMs))
      : DEFAULT_REQUEST_TIMEOUT_MS;
    this._onClose = typeof onClose === 'function' ? onClose : null;
    this._onDiagnostics = typeof onDiagnostics === 'function' ? onDiagnostics : null;

    /** @type {import('node:child_process').ChildProcess | null} */
    this._child = null;
    this._rxBuffer = Buffer.alloc(0);
    this._stderrTail = '';
    this._nextId = 1;
    this._closed = false;
    this._closeNotified = false;
    this._initialized = false;
    this._shutdownSent = false;
    this._exitSent = false;
    this._workspaceFolders = null;

    this.serverCapabilities = null;
    this.serverInfo = null;

    /** @type {Map<number | string, { resolve: (val: any) => void, reject: (err: Error) => void, cleanup: () => void }>} */
    this._pending = new Map();
    /** @type {Map<string, { uri: string, version: number | null, diagnostics: any[], seq: number }>} */
    this._diagnostics = new Map();
    /** @type {Map<string, Set<{ minSeq: number, resolve: (diagnostics: any[]) => void, timer: ReturnType<typeof setTimeout> }>>} */
    this._diagnosticWaiters = new Map();
    /** @type {Map<string, { uri: string, version: number, hash: string, languageId: string }>} */
    this._openDocs = new Map();
    /** @type {Promise<void> | null} */
    this._closePromise = null;
  }

  get pid() {
    return this._child?.pid ?? null;
  }

  get isRunning() {
    return Boolean(this._child && !this._closed && this._child.exitCode === null);
  }

  get isClosed() {
    return this._closed;
  }

  get isInitialized() {
    return this._initialized;
  }

  get stderrTail() {
    return this._stderrTail;
  }

  /**
   * Append stderr output into a bounded diagnostic tail buffer.
   * @param {Buffer | string} chunk
   */
  _appendStderr(chunk) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (!text) return;
    this._stderrTail += text;
    if (this._stderrTail.length > MAX_STDERR_BYTES) {
      this._stderrTail = this._stderrTail.slice(-MAX_STDERR_BYTES);
    }
  }

  /**
   * Reject all pending RPC requests and diagnostic waiters and mark client closed.
   * @param {Error} error
   * @param {boolean} [unexpected]
   */
  _failAllPending(error, unexpected = true) {
    this._closed = true;
    const pendingEntries = [...this._pending.values()];
    this._pending.clear();
    for (const entry of pendingEntries) {
      entry.cleanup();
      entry.reject(error);
    }

    for (const [key, waiters] of this._diagnosticWaiters.entries()) {
      const current = this._diagnostics.get(key)?.diagnostics ?? [];
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(current.slice());
      }
      waiters.clear();
    }
    this._diagnosticWaiters.clear();

    if (unexpected && !this._closeNotified && this._onClose) {
      this._closeNotified = true;
      try {
        this._onClose(error);
      } catch {
        // Ignore observer errors.
      }
    }
  }

  /**
   * Write a framed JSON-RPC 2.0 message to child stdin.
   * @param {Record<string, any>} message
   */
  _writeMessage(message) {
    const stdin = this._child?.stdin;
    if (this._closed || !stdin || stdin.destroyed || !stdin.writable) {
      throw createLspError('LSP stdio connection is closed.', 'LSP_DISCONNECTED', 503);
    }
    stdin.write(encodeLspFrame(message));
  }

  /**
   * Handle raw stdout bytes using byte-accurate `Buffer` accumulation so split headers,
   * split multi-byte UTF-8 characters, and coalesced multi-message chunks all parse cleanly.
   * @param {Buffer | string} chunk
   */
  _handleStdoutChunk(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    if (incoming.length === 0) return;

    this._rxBuffer = this._rxBuffer.length === 0
      ? incoming
      : Buffer.concat([this._rxBuffer, incoming]);

    while (!this._closed && this._rxBuffer.length > 0) {
      const headerEnd = this._rxBuffer.indexOf(CRLF_CRLF);
      if (headerEnd === -1) {
        if (this._rxBuffer.length > MAX_HEADER_BYTES) {
          const err = createLspError('LSP header exceeds maximum size.', 'LSP_INVALID_HEADER', 502);
          this._failAllPending(err, true);
          terminateChildProcess(this._child);
        }
        return;
      }

      if (headerEnd > MAX_HEADER_BYTES) {
        const err = createLspError('LSP header exceeds maximum size.', 'LSP_INVALID_HEADER', 502);
        this._failAllPending(err, true);
        terminateChildProcess(this._child);
        return;
      }

      let contentLength;
      try {
        contentLength = parseContentLength(this._rxBuffer.subarray(0, headerEnd));
      } catch (err) {
        this._failAllPending(/** @type {Error} */ (err), true);
        terminateChildProcess(this._child);
        return;
      }

      const bodyStart = headerEnd + CRLF_CRLF.length;
      const bodyEnd = bodyStart + contentLength;
      if (this._rxBuffer.length < bodyEnd) {
        // Wait for remaining UTF-8 bytes of the message body.
        return;
      }

      const bodyBuf = this._rxBuffer.subarray(bodyStart, bodyEnd);
      this._rxBuffer = bodyEnd === this._rxBuffer.length
        ? Buffer.alloc(0)
        : this._rxBuffer.subarray(bodyEnd);

      this._handleFrameBody(bodyBuf);
    }
  }

  /**
   * Decode and dispatch one complete LSP JSON-RPC 2.0 frame body.
   * @param {Buffer} bodyBuf
   */
  _handleFrameBody(bodyBuf) {
    let message;
    try {
      message = JSON.parse(bodyBuf.toString('utf8'));
    } catch {
      return;
    }

    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return;
    }

    const hasId = Object.hasOwn(message, 'id') && message.id !== null && message.id !== undefined;
    const isResponse = hasId && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'));

    if (isResponse) {
      const pending = this._pending.get(message.id);
      if (!pending) return;
      this._pending.delete(message.id);
      pending.cleanup();

      if (Object.hasOwn(message, 'error') && message.error) {
        const errMsg = typeof message.error.message === 'string'
          ? message.error.message
          : JSON.stringify(message.error);
        const err = createLspError(`LSP error: ${errMsg}`, 'LSP_RPC_ERROR', 502);
        err.rpcCode = message.error.code;
        err.data = message.error.data;
        pending.reject(err);
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (typeof message.method === 'string' && !hasId) {
      this._handleNotification(message.method, message.params);
      return;
    }

    if (typeof message.method === 'string' && hasId) {
      this._handleServerRequest(message.id, message.method, message.params);
    }
  }

  /**
   * Process server-initiated JSON-RPC notifications.
   * @param {string} method
   * @param {any} params
   */
  _handleNotification(method, params) {
    if (method === 'textDocument/publishDiagnostics' && params && typeof params === 'object') {
      const uri = typeof params.uri === 'string' ? params.uri : '';
      if (!uri) return;
      const key = normalizeUriKey(uri);
      const diagnostics = Array.isArray(params.diagnostics) ? params.diagnostics : [];
      const version = typeof params.version === 'number' ? params.version : null;
      const prevSeq = this._diagnostics.get(key)?.seq ?? 0;
      const nextSeq = prevSeq + 1;
      this._diagnostics.set(key, { uri, version, diagnostics, seq: nextSeq });

      const waiters = this._diagnosticWaiters.get(key);
      if (waiters && waiters.size > 0) {
        for (const waiter of [...waiters]) {
          if (nextSeq >= waiter.minSeq) {
            waiters.delete(waiter);
            clearTimeout(waiter.timer);
            waiter.resolve(diagnostics.slice());
          }
        }
        if (waiters.size === 0) {
          this._diagnosticWaiters.delete(key);
        }
      }

      if (this._onDiagnostics) {
        try {
          this._onDiagnostics({ uri, version, diagnostics: diagnostics.slice() });
        } catch {
          // Ignore observer errors.
        }
      }
    }
  }

  /**
   * Reply safely to common server-initiated requests so LSP servers do not deadlock.
   * @param {number | string} id
   * @param {string} method
   * @param {any} params
   */
  _handleServerRequest(id, method, params) {
    try {
      if (method === 'workspace/configuration') {
        const count = Array.isArray(params?.items) ? params.items.length : 0;
        this._writeMessage({ jsonrpc: '2.0', id, result: new Array(count).fill(null) });
      } else if (method === 'workspace/workspaceFolders') {
        this._writeMessage({ jsonrpc: '2.0', id, result: this._workspaceFolders });
      } else if (
        method === 'client/registerCapability' ||
        method === 'client/unregisterCapability' ||
        method === 'window/workDoneProgress/create' ||
        method === 'window/showMessageRequest'
      ) {
        this._writeMessage({ jsonrpc: '2.0', id, result: null });
      } else {
        this._writeMessage({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` }
        });
      }
    } catch {
      // Ignore write failures while shutting down.
    }
  }

  /**
   * Spawn the LSP server process without `shell: true`.
   */
  start() {
    if (this._child) return this;
    if (this._closed) {
      throw createLspError('LSP client has already been closed.', 'LSP_CLOSED', 409);
    }

    const invocation = resolveSpawnInvocation(this.command, this.args);
    const child = spawn(invocation.file, invocation.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: this.cwd,
      env: buildChildEnv(this.env),
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: invocation.verbatim
    });

    this._child = child;
    this._closed = false;

    child.stdin?.on('error', (err) => {
      if (!this._closed && err?.code !== 'EPIPE') {
        this._failAllPending(createLspError(`LSP stdin error: ${err?.message || err}`, 'LSP_STDIN_ERROR', 502), true);
      }
    });

    child.stdout?.on('data', (chunk) => {
      this._handleStdoutChunk(chunk);
    });
    child.stdout?.on('error', (err) => {
      if (!this._closed) {
        this._failAllPending(createLspError(`LSP stdout error: ${err?.message || err}`, 'LSP_STDOUT_ERROR', 502), true);
      }
    });

    child.stderr?.on('data', (chunk) => {
      this._appendStderr(chunk);
    });
    child.stderr?.on('error', () => {
      // Ignore stderr stream errors.
    });

    child.on('error', (err) => {
      this._failAllPending(
        createLspError(`Failed to start LSP server "${this.command}": ${err?.message || err}`, 'LSP_SPAWN_ERROR', 502),
        true
      );
    });

    child.on('close', (code, exitSignal) => {
      if (!this._closed) {
        const stderrInfo = this._stderrTail.trim();
        const suffix = stderrInfo ? ` (${stderrInfo.slice(-300)})` : '';
        const reason = `LSP server exited (code=${code ?? 'null'}, signal=${exitSignal ?? 'null'})${suffix}`;
        this._failAllPending(createLspError(reason, 'LSP_PROCESS_CLOSED', 502), true);
      } else if (!this._closeNotified && this._onClose) {
        this._closeNotified = true;
        try {
          this._onClose(null);
        } catch {
          // Ignore observer errors.
        }
      }
    });

    return this;
  }

  /**
   * Send a JSON-RPC 2.0 request and await its response.
   * @param {string} method
   * @param {any} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<any>}
   */
  request(method, params, { timeoutMs = this.requestTimeoutMs, signal } = {}) {
    if (!this._child || this._closed) {
      return Promise.reject(createLspError('LSP stdio connection is not active.', 'LSP_DISCONNECTED', 503));
    }
    if (signal?.aborted) {
      return Promise.reject(new DOMException('LSP request aborted', 'AbortError'));
    }

    const id = this._nextId;
    this._nextId += 1;
    const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.floor(Number(timeoutMs))
      : this.requestTimeoutMs;

    return new Promise((resolve, reject) => {
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        this._pending.delete(id);
        cleanup();
        reject(new DOMException('LSP request aborted', 'AbortError'));
      };

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this._pending.delete(id);
        cleanup();
        reject(createLspError(`LSP request "${method}" timed out after ${effectiveTimeout}ms.`, 'LSP_TIMEOUT', 504));
      }, effectiveTimeout);
      timer.unref?.();

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this._pending.set(id, {
        resolve: (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        },
        cleanup
      });

      try {
        /** @type {Record<string, any>} */
        const payload = { jsonrpc: '2.0', id, method };
        if (params !== undefined) {
          payload.params = params;
        }
        this._writeMessage(payload);
      } catch (err) {
        if (!settled) {
          settled = true;
          this._pending.delete(id);
          cleanup();
          reject(err);
        }
      }
    });
  }

  /**
   * Send a JSON-RPC 2.0 notification (no `id`).
   * @param {string} method
   * @param {any} [params]
   */
  notify(method, params) {
    /** @type {Record<string, any>} */
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) {
      payload.params = params;
    }
    this._writeMessage(payload);
  }

  /**
   * Start (if needed) and send LSP `initialize` request.
   * @param {Record<string, any>} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<any>}
   */
  async initialize(params = {}, options = {}) {
    if (!this._child) {
      this.start();
    }

    const rootDir = typeof params.workspaceRoot === 'string' && params.workspaceRoot.trim()
      ? path.resolve(params.workspaceRoot)
      : (this.cwd ?? process.cwd());
    const rootUri = params.rootUri !== undefined ? params.rootUri : toFileUri(rootDir);
    const rootPath = params.rootPath !== undefined ? params.rootPath : rootDir;
    const workspaceFolders = params.workspaceFolders !== undefined
      ? params.workspaceFolders
      : (rootUri ? [{ uri: rootUri, name: path.basename(rootDir) || rootDir }] : null);
    this._workspaceFolders = workspaceFolders;

    const initParams = {
      processId: params.processId !== undefined ? params.processId : process.pid,
      clientInfo: params.clientInfo ?? CLIENT_INFO,
      rootPath,
      rootUri,
      workspaceFolders,
      capabilities: params.capabilities ?? {
        textDocument: {
          definition: { dynamicRegistration: false },
          references: { dynamicRegistration: false },
          documentSymbol: {
            dynamicRegistration: false,
            hierarchicalDocumentSymbolSupport: true
          },
          publishDiagnostics: {
            relatedInformation: true
          }
        },
        workspace: {
          workspaceFolders: true,
          configuration: true
        }
      },
      ...(params.initializationOptions !== undefined
        ? { initializationOptions: params.initializationOptions }
        : {})
    };

    const result = await this.request('initialize', initParams, options);
    this.serverCapabilities = result?.capabilities ?? null;
    this.serverInfo = result?.serverInfo ?? null;
    return result;
  }

  /**
   * Send the LSP `initialized` notification.
   */
  initialized() {
    this.notify('initialized', {});
    this._initialized = true;
  }

  /**
   * Send `textDocument/didOpen` (or `didChange` if the same URI is already open with different text).
   * @param {{ uri?: string, filePath?: string, languageId: string, version?: number, text: string }} doc
   * @returns {{ uri: string, version: number, changed: boolean, opened: boolean }}
   */
  didOpen({ uri, filePath, languageId, version = 1, text }) {
    const resolvedUri = resolveDocumentUri({ uri, filePath });
    const key = normalizeUriKey(resolvedUri);
    const content = String(text ?? '');
    const digest = hashText(content);
    const existing = this._openDocs.get(key);

    if (existing) {
      if (existing.hash === digest) {
        return { uri: existing.uri, version: existing.version, changed: false, opened: false };
      }
      const nextVersion = existing.version + 1;
      this.notify('textDocument/didChange', {
        textDocument: { uri: existing.uri, version: nextVersion },
        contentChanges: [{ text: content }]
      });
      existing.version = nextVersion;
      existing.hash = digest;
      return { uri: existing.uri, version: nextVersion, changed: true, opened: false };
    }

    const docVersion = Number.isFinite(Number(version)) ? Math.floor(Number(version)) : 1;
    this.notify('textDocument/didOpen', {
      textDocument: {
        uri: resolvedUri,
        languageId: String(languageId || 'plaintext'),
        version: docVersion,
        text: content
      }
    });
    this._openDocs.set(key, {
      uri: resolvedUri,
      version: docVersion,
      hash: digest,
      languageId: String(languageId || 'plaintext')
    });
    return { uri: resolvedUri, version: docVersion, changed: true, opened: true };
  }

  /**
   * Request `textDocument/definition`.
   * @param {{ uri?: string, filePath?: string, line?: number, character?: number }} params
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  definition(params, options) {
    const uri = resolveDocumentUri(params);
    return this.request('textDocument/definition', {
      textDocument: { uri },
      position: {
        line: toNonNegativeInt(params?.line),
        character: toNonNegativeInt(params?.character)
      }
    }, options);
  }

  /**
   * Request `textDocument/references`.
   * @param {{ uri?: string, filePath?: string, line?: number, character?: number, includeDeclaration?: boolean }} params
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  references(params, options) {
    const uri = resolveDocumentUri(params);
    return this.request('textDocument/references', {
      textDocument: { uri },
      position: {
        line: toNonNegativeInt(params?.line),
        character: toNonNegativeInt(params?.character)
      },
      context: { includeDeclaration: params?.includeDeclaration !== false }
    }, options);
  }

  /**
   * Request `textDocument/documentSymbol`.
   * @param {{ uri?: string, filePath?: string }} params
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  documentSymbol(params, options) {
    const uri = resolveDocumentUri(params);
    return this.request('textDocument/documentSymbol', {
      textDocument: { uri }
    }, options);
  }

  /**
   * Get collected diagnostics for a document URI/path, or all documents when omitted.
   * @param {string} [uriOrFilePath]
   * @returns {any[] | Record<string, any[]>}
   */
  getDiagnostics(uriOrFilePath) {
    if (uriOrFilePath === undefined) {
      /** @type {Record<string, any[]>} */
      const out = {};
      for (const entry of this._diagnostics.values()) {
        out[entry.uri] = entry.diagnostics.slice();
      }
      return out;
    }
    const key = normalizeUriKey(uriOrFilePath);
    return this._diagnostics.get(key)?.diagnostics.slice() ?? [];
  }

  /**
   * Return the monotonic sequence number of the latest diagnostics notification for a URI/path.
   * @param {string} uriOrFilePath
   * @returns {number}
   */
  getDiagnosticsSeq(uriOrFilePath) {
    return this._diagnostics.get(normalizeUriKey(uriOrFilePath))?.seq ?? 0;
  }

  /**
   * Wait until a `publishDiagnostics` notification with `seq >= minSeq` arrives or timeout expires.
   * @param {string} uriOrFilePath
   * @param {{ timeoutMs?: number, minSeq?: number }} [options]
   * @returns {Promise<any[]>}
   */
  waitForDiagnostics(uriOrFilePath, { timeoutMs = DEFAULT_DIAGNOSTICS_WAIT_MS, minSeq = 1 } = {}) {
    const key = normalizeUriKey(uriOrFilePath);
    const existing = this._diagnostics.get(key);
    if (existing && existing.seq >= minSeq) {
      return Promise.resolve(existing.diagnostics.slice());
    }
    if (this._closed) {
      return Promise.resolve(existing?.diagnostics.slice() ?? []);
    }

    const waitMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 0
      ? Math.floor(Number(timeoutMs))
      : DEFAULT_DIAGNOSTICS_WAIT_MS;

    return new Promise((resolve) => {
      let waiters = this._diagnosticWaiters.get(key);
      if (!waiters) {
        waiters = new Set();
        this._diagnosticWaiters.set(key, waiters);
      }

      const waiter = {
        minSeq,
        resolve,
        timer: setTimeout(() => {
          const set = this._diagnosticWaiters.get(key);
          if (set) {
            set.delete(waiter);
            if (set.size === 0) this._diagnosticWaiters.delete(key);
          }
          resolve(this._diagnostics.get(key)?.diagnostics.slice() ?? []);
        }, waitMs)
      };
      waiter.timer.unref?.();
      waiters.add(waiter);
    });
  }

  /**
   * Send the LSP `shutdown` request.
   * @param {{ timeoutMs?: number }} [options]
   */
  async shutdown({ timeoutMs = 2000 } = {}) {
    if (!this._child || this._closed || this._shutdownSent) return null;
    this._shutdownSent = true;
    return this.request('shutdown', null, { timeoutMs });
  }

  /**
   * Send the LSP `exit` notification.
   */
  exit() {
    if (!this._child || this._closed || this._exitSent) return;
    this._exitSent = true;
    try {
      this.notify('exit');
    } catch {
      // Ignore write failures during exit.
    }
  }

  /**
   * Gracefully shut down (`shutdown` -> `exit`), wait briefly for close, and terminate if still alive.
   * Idempotent.
   * @returns {Promise<void>}
   */
  close() {
    if (this._closePromise) return this._closePromise;

    this._closePromise = (async () => {
      const child = this._child;
      if (!child) {
        this._closed = true;
        return;
      }

      if (!this._closed && child.exitCode === null) {
        if (!this._shutdownSent) {
          try {
            await this.shutdown({ timeoutMs: 1000 });
          } catch {
            // Proceed to exit/terminate even if server ignores shutdown.
          }
        }
        if (!this._exitSent) {
          this.exit();
        }
      }

      this._failAllPending(createLspError('LSP client closed.', 'LSP_CLOSED', 499), false);

      try {
        child.stdin?.end();
      } catch {
        // Ignore close errors.
      }

      if (child.exitCode === null) {
        await new Promise((resolve) => {
          let finished = false;
          const done = () => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            resolve(undefined);
          };
          const timer = setTimeout(() => {
            terminateChildProcess(child);
            done();
          }, CLOSE_WAIT_TIMEOUT_MS);
          timer.unref?.();
          child.once('close', done);
        });
      }

      if (!this._closeNotified && this._onClose) {
        this._closeNotified = true;
        try {
          this._onClose(null);
        } catch {
          // Ignore observer errors.
        }
      }
    })();

    return this._closePromise;
  }
}

/**
 * Resolve requested language or file extension to a supported LSP server key.
 * @param {string | undefined} language
 * @param {string | undefined} filePath
 * @returns {'typescript' | 'python' | null}
 */
function resolveServerKey(language, filePath) {
  if (typeof language === 'string' && language.trim()) {
    return LANGUAGE_SERVER_MAP[language.trim().toLowerCase()] ?? null;
  }
  if (typeof filePath === 'string' && filePath.trim()) {
    return EXT_TO_SERVER_KEY[path.extname(filePath).toLowerCase()] ?? null;
  }
  return null;
}

/**
 * Infer LSP `languageId` from explicit language or file extension.
 * @param {string | undefined} language
 * @param {string} filePath
 * @returns {string}
 */
function inferLanguageId(language, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (EXT_TO_LANGUAGE_ID[ext]) return EXT_TO_LANGUAGE_ID[ext];
  if (typeof language === 'string' && language.trim()) {
    const lower = language.trim().toLowerCase();
    if (lower === 'ts') return 'typescript';
    if (lower === 'js') return 'javascript';
    if (lower === 'py') return 'python';
    return lower;
  }
  return 'plaintext';
}

/**
 * Create a lazy LSP manager scoped to a workspace root.
 * @param {{ workspaceRoot: string, requestTimeoutMs?: number, diagnosticsWaitMs?: number }} options
 */
export function createLspManager({
  workspaceRoot,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  diagnosticsWaitMs = DEFAULT_DIAGNOSTICS_WAIT_MS
}) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || workspaceRoot.includes('\0')) {
    throw createLspError('workspaceRoot must be a non-empty string.', 'INVALID_LSP_CONFIG', 400);
  }
  const resolvedRoot = path.resolve(stripWinExtendedPrefix(workspaceRoot));

  /** @type {Map<'typescript' | 'python', LspStdioClient>} */
  const clients = new Map();
  /** @type {Map<'typescript' | 'python', Promise<LspStdioClient>>} */
  const starting = new Map();
  let disposed = false;

  /**
   * Lazily start and initialize the LSP client for `serverKey`.
   * @param {'typescript' | 'python'} serverKey
   * @param {string} binaryPath
   * @returns {Promise<LspStdioClient>}
   */
  async function ensureClient(serverKey, binaryPath) {
    const existing = clients.get(serverKey);
    if (existing && existing.isRunning && existing.isInitialized) {
      return existing;
    }
    const inflight = starting.get(serverKey);
    if (inflight) return inflight;

    const promise = (async () => {
      const spec = SERVER_BINARIES[serverKey];
      const client = new LspStdioClient({
        command: binaryPath,
        args: [...spec.args],
        cwd: resolvedRoot,
        requestTimeoutMs,
        onClose: () => {
          if (clients.get(serverKey) === client) {
            clients.delete(serverKey);
          }
        }
      });

      try {
        client.start();
        await client.initialize({ workspaceRoot: resolvedRoot });
        client.initialized();
        if (disposed) {
          await client.close();
          throw createLspError('LSP manager has been shut down.', 'LSP_CLOSED', 503);
        }
        clients.set(serverKey, client);
        return client;
      } catch (err) {
        await client.close();
        throw err;
      } finally {
        if (starting.get(serverKey) === promise) {
          starting.delete(serverKey);
        }
      }
    })();

    starting.set(serverKey, promise);
    return promise;
  }

  return {
    /**
     * Return detected server availability and currently running server keys.
     * @returns {{ available: { typescript: string | null, python: string | null }, running: string[] }}
     */
    getStatus() {
      const available = detectLspServers();
      const running = [];
      for (const [key, client] of clients.entries()) {
        if (client.isRunning) running.push(key);
      }
      return { available, running };
    },

    /**
     * Query an LSP server lazily for `definition`, `references`, `symbols`, or `diagnostics`.
     * Never throws when a language server is not installed.
     * @param {{ language?: string, filePath: string, line?: number, character?: number, action: 'definition' | 'references' | 'symbols' | 'diagnostics' }} params
     */
    async query({ language, filePath, line = 0, character = 0, action }) {
      const available = detectLspServers();
      const serverKey = resolveServerKey(language, filePath);
      if (!serverKey) {
        return {
          ok: false,
          available: false,
          reason: `Unsupported LSP language: ${language || path.extname(String(filePath || '')) || 'unknown'}`
        };
      }

      const validActions = new Set(['definition', 'references', 'symbols', 'diagnostics']);
      if (!validActions.has(action)) {
        return {
          ok: false,
          available: Boolean(available[serverKey]),
          language: serverKey,
          action,
          reason: `Unsupported LSP action: ${String(action)}`
        };
      }

      if (disposed) {
        return {
          ok: false,
          available: Boolean(available[serverKey]),
          language: serverKey,
          action,
          reason: 'LSP manager has been shut down.'
        };
      }

      const binaryPath = available[serverKey];
      if (!binaryPath) {
        return {
          ok: false,
          available: false,
          language: serverKey,
          action,
          reason: `${SERVER_BINARIES[serverKey].baseName} is not installed or not found on PATH.`
        };
      }

      /** @type {{ absPath: string, relPath: string }} */
      let safeFile;
      try {
        safeFile = resolveSafeWorkspaceFile(resolvedRoot, filePath);
      } catch (err) {
        return {
          ok: false,
          available: true,
          language: serverKey,
          action,
          reason: err?.message || String(err),
          code: err?.code
        };
      }

      let fileText;
      try {
        fileText = fs.readFileSync(safeFile.absPath, 'utf8');
      } catch (err) {
        return {
          ok: false,
          available: true,
          language: serverKey,
          action,
          reason: `Failed to read file: ${err?.message || err}`
        };
      }

      try {
        const client = await ensureClient(serverKey, binaryPath);
        const uri = toFileUri(safeFile.absPath);
        const languageId = inferLanguageId(language, safeFile.absPath);
        const prevSeq = client.getDiagnosticsSeq(uri);
        const docState = client.didOpen({ uri, languageId, text: fileText });

        if (action === 'diagnostics') {
          const minSeq = docState.opened || docState.changed ? prevSeq + 1 : Math.max(1, prevSeq);
          const diagnostics = await client.waitForDiagnostics(uri, {
            timeoutMs: diagnosticsWaitMs,
            minSeq
          });
          return {
            ok: true,
            available: true,
            language: serverKey,
            action,
            filePath: safeFile.absPath,
            relPath: safeFile.relPath,
            uri,
            diagnostics,
            result: diagnostics
          };
        }

        let result;
        if (action === 'definition') {
          result = await client.definition({ uri, line, character });
        } else if (action === 'references') {
          result = await client.references({ uri, line, character });
        } else {
          result = await client.documentSymbol({ uri });
        }

        return {
          ok: true,
          available: true,
          language: serverKey,
          action,
          filePath: safeFile.absPath,
          relPath: safeFile.relPath,
          uri,
          result
        };
      } catch (err) {
        if (isAbortError(err)) {
          return {
            ok: false,
            available: true,
            language: serverKey,
            action,
            reason: 'LSP request aborted.'
          };
        }
        return {
          ok: false,
          available: true,
          language: serverKey,
          action,
          reason: err?.message || String(err),
          code: err?.code
        };
      }
    },

    /**
     * Cleanly shut down all running and starting LSP servers.
     * @returns {Promise<void>}
     */
    async shutdownAll() {
      disposed = true;
      const inflight = [...starting.values()];
      starting.clear();
      for (const promise of inflight) {
        try {
          const client = await promise;
          await client.close();
        } catch {
          // Ignore startup failures during shutdown.
        }
      }

      const active = [...clients.values()];
      clients.clear();
      await Promise.all(active.map((client) => client.close().catch(() => {})));
    }
  };
}
