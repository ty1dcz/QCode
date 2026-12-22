// Zero-dependency MCP stdio/HTTP/SSE JSON-RPC 2.0 client and server manager.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { RemoteMcpClient, redactHeaderValues, validateRemoteMcpUrl } from './mcp-remote.js';
import { openStringMap, sealStringMap } from './secret-box.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const META_MCP_SERVERS_KEY = 'mcp_servers';
export const MAX_MCP_SERVERS = 20;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const MAX_ID_LENGTH = 64;
const MAX_NAME_LENGTH = 80;
const MAX_COMMAND_LENGTH = 1024;
const MAX_ARGS_COUNT = 64;
const MAX_ARG_LENGTH = 8192;
const MAX_ENV_KEYS = 64;
const MAX_ENV_KEY_LENGTH = 128;
const MAX_ENV_VALUE_LENGTH = 16_384;
const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;
const MAX_LIST_PAGES = 20;
const MAX_TOOLS_PER_SERVER = 200;
const MAX_TOOL_NAME_LENGTH = 64;
const MAX_TOOL_DESCRIPTION_CHARS = 512;
const MAX_TOOL_OUTPUT_CHARS = 200 * 1024;
const CLOSE_WAIT_TIMEOUT_MS = 1000;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SERVER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const VALID_TRANSPORTS = new Set(['stdio', 'http', 'sse']);
const VALID_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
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
const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /\bBasic\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g
];

/**
 * Redact common credential patterns and explicit secret values from error/stderr strings before exposing them.
 * @param {unknown} text
 * @param {Array<string | undefined>} [extraSecrets]
 * @returns {string}
 */
function redactSecrets(text, extraSecrets = []) {
  let result = String(text ?? '');
  if (Array.isArray(extraSecrets) && extraSecrets.length > 0) {
    const unique = [...new Set(
      extraSecrets
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .filter((value) => value.length >= 4)
    )].sort((a, b) => b.length - a.length);
    for (const secret of unique) {
      result = result.split(secret).join('[REDACTED]');
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) {
        result = result.split(encoded).join('[REDACTED]');
      }
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, (match) => {
      if (/^Bearer\s+/i.test(match)) return 'Bearer [REDACTED]';
      if (/^Basic\s+/i.test(match)) return 'Basic [REDACTED]';
      return '[REDACTED]';
    });
  }
  return result;
}

/**
 * Recursively redact strings inside structured JSON-RPC error payloads while preserving primitives.
 * @param {any} value
 * @param {Array<string | undefined>} [extraSecrets]
 * @param {WeakSet<object>} [seen]
 * @returns {any}
 */
function redactValue(value, extraSecrets = [], seen = new WeakSet()) {
  if (typeof value === 'string') return redactSecrets(value, extraSecrets);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, extraSecrets, seen));
  }
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = redactValue(val, extraSecrets, seen);
  }
  return out;
}

/**
 * Build a minimal safe baseline environment merged with explicit MCP server env vars
 * so host secrets (e.g. `OPENAI_API_KEY`) are never leaked to external subprocesses.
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
 * Create a 400 validation error matching repository conventions.
 * @param {string} message
 * @param {string} [code]
 * @param {number} [statusCode]
 */
function createMcpError(message, code = 'INVALID_MCP_SERVER_CONFIG', statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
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
      // Fallback below.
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
 * Sanitize an identifier segment for OpenAI-compatible tool names (`[a-zA-Z0-9_-]`).
 * @param {string} raw
 * @param {string} fallback
 * @param {number} maxLen
 * @returns {string}
 */
function sanitizeIdentifier(raw, fallback, maxLen) {
  const cleaned = String(raw ?? '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = cleaned || fallback;
  return base.length > maxLen ? base.slice(0, maxLen).replace(/_+$/g, '') || fallback : base;
}

/**
 * Build a ToolRegistry/OpenAI-safe unique tool name: `mcp__<safeServerId>__<safeToolName>`.
 * @param {string} serverId
 * @param {string} toolName
 * @param {Set<string>} usedNames
 * @returns {string}
 */
function buildRegisteredToolName(serverId, toolName, usedNames) {
  const safeServer = sanitizeIdentifier(serverId, 'server', 24);
  const safeTool = sanitizeIdentifier(toolName, 'tool', 33);
  let candidate = `mcp__${safeServer}__${safeTool}`;

  if (candidate.length > MAX_TOOL_NAME_LENGTH || usedNames.has(candidate)) {
    const hash = createHash('sha1').update(`${serverId}\0${toolName}`).digest('hex').slice(0, 6);
    const prefix = `mcp__${sanitizeIdentifier(serverId, 'srv', 18)}__`;
    const room = Math.max(4, MAX_TOOL_NAME_LENGTH - prefix.length - 1 - hash.length);
    const trimmedTool = sanitizeIdentifier(toolName, 'tool', room);
    candidate = `${prefix}${trimmedTool}_${hash}`;
  }

  let attempt = 1;
  let unique = candidate;
  while (usedNames.has(unique)) {
    const suffix = `_${attempt}`;
    unique = `${candidate.slice(0, Math.max(1, MAX_TOOL_NAME_LENGTH - suffix.length))}${suffix}`;
    attempt += 1;
  }
  usedNames.add(unique);
  return unique;
}

/**
 * Strip control characters, collapse whitespace, and cap length for untrusted MCP metadata strings.
 * @param {unknown} value
 * @param {number} maxChars
 * @returns {string}
 */
function sanitizeDescription(value, maxChars = MAX_TOOL_DESCRIPTION_CHARS) {
  const cleaned = String(value ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/**
 * Defensively clone a JSON-like schema value and ensure top-level object schema shape.
 * @param {any} inputSchema
 * @returns {Record<string, any>}
 */
function sanitizeParametersSchema(inputSchema) {
  if (!inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema)) {
    return { type: 'object', properties: {} };
  }
  let cloned;
  try {
    cloned = JSON.parse(JSON.stringify(inputSchema));
  } catch {
    return { type: 'object', properties: {} };
  }
  if (!cloned || typeof cloned !== 'object' || Array.isArray(cloned)) {
    return { type: 'object', properties: {} };
  }
  if (cloned.type !== 'object') {
    cloned.type = 'object';
  }
  if (!cloned.properties || typeof cloned.properties !== 'object' || Array.isArray(cloned.properties)) {
    cloned.properties = {};
  }
  return cloned;
}

/**
 * Generate a slug-based server id when omitted on creation.
 * @param {string} name
 * @param {Set<string>} existingIds
 * @returns {string}
 */
function generateServerId(name, existingIds) {
  const slug = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 32);
  const base = slug && /^[a-z0-9]/.test(slug) ? slug : `mcp-${randomUUID().slice(0, 8)}`;
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base.slice(0, 56)}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `mcp-${randomUUID().slice(0, 12)}`;
}

/**
 * Validate and normalize an MCP server env map.
 * @param {any} rawEnv
 * @returns {Record<string, string>}
 */
function validateEnvMap(rawEnv) {
  if (rawEnv === undefined || rawEnv === null) return {};
  if (typeof rawEnv !== 'object' || Array.isArray(rawEnv)) {
    throw createMcpError('MCP env 必须是键值对象。');
  }
  const entries = Object.entries(rawEnv);
  if (entries.length > MAX_ENV_KEYS) {
    throw createMcpError(`MCP env 键数量不能超过 ${MAX_ENV_KEYS} 个。`);
  }
  /** @type {Record<string, string>} */
  const env = {};
  for (const [rawKey, rawValue] of entries) {
    const key = String(rawKey ?? '');
    if (
      !key ||
      key.length > MAX_ENV_KEY_LENGTH ||
      key.includes('=') ||
      CONTROL_CHAR_RE.test(key)
    ) {
      throw createMcpError(`非法的环境变量名: "${rawKey}"。`);
    }
    if (typeof rawValue !== 'string' || rawValue.includes('\0') || rawValue.length > MAX_ENV_VALUE_LENGTH) {
      throw createMcpError(`环境变量 "${key}" 的值必须是合法字符串且不含空字节。`);
    }
    env[key] = rawValue;
  }
  return env;
}

/**
 * Validate and normalize an MCP server HTTP header map without leaking values in errors.
 * @param {any} rawHeaders
 * @returns {Record<string, string>}
 */
function validateHeadersMap(rawHeaders) {
  if (rawHeaders === undefined || rawHeaders === null) return {};
  if (typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
    throw createMcpError('MCP headers 必须是键值对象。');
  }
  const entries = Object.entries(rawHeaders);
  if (entries.length > MAX_ENV_KEYS) {
    throw createMcpError(`MCP headers 键数量不能超过 ${MAX_ENV_KEYS} 个。`);
  }
  /** @type {Record<string, string>} */
  const headers = {};
  for (const [rawKey, rawValue] of entries) {
    if (rawValue === undefined || rawValue === null) continue;
    const key = String(rawKey ?? '').trim();
    if (!key || key.length > MAX_ENV_KEY_LENGTH || !VALID_HEADER_NAME_RE.test(key)) {
      throw createMcpError(`非法的 HTTP Header 名称: "${key}"。`);
    }
    if (typeof rawValue !== 'string' || CONTROL_CHAR_RE.test(rawValue) || rawValue.length > MAX_ENV_VALUE_LENGTH) {
      throw createMcpError(`HTTP Header "${key}" 的值必须是合法字符串且不含控制字符。`);
    }
    headers[key] = rawValue;
  }
  return headers;
}

/**
 * Validate and normalize an MCP server config for create/update.
 * @param {any} input
 * @param {any | null} existing
 * @param {Set<string>} existingIds
 */
function normalizeServerConfig(input, existing, existingIds) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw createMcpError('MCP 服务器配置必须是对象。');
  }

  let id;
  if (input.id === undefined || input.id === null || input.id === '') {
    id = existing?.id || '';
  } else {
    if (typeof input.id !== 'string') {
      throw createMcpError('MCP 服务器 id 必须是字符串。');
    }
    id = input.id.trim();
    if (!id || id.length > MAX_ID_LENGTH || CONTROL_CHAR_RE.test(id) || !SERVER_ID_RE.test(id)) {
      throw createMcpError('MCP 服务器 id 只能包含字母、数字、点、下划线和连字符，且不能以符号开头。');
    }
  }

  const rawName = input.name !== undefined ? input.name : existing?.name;
  if (typeof rawName !== 'string') {
    throw createMcpError('MCP 服务器 name 不能为空。');
  }
  const name = rawName.trim();
  if (!name || name.length > MAX_NAME_LENGTH || CONTROL_CHAR_RE.test(name)) {
    throw createMcpError(`MCP 服务器 name 不能为空、不能包含控制字符，且长度不能超过 ${MAX_NAME_LENGTH}。`);
  }

  let transport;
  if (input.transport === undefined || input.transport === null || String(input.transport).trim() === '') {
    transport = existing?.transport && VALID_TRANSPORTS.has(existing.transport) ? existing.transport : 'stdio';
  } else {
    if (typeof input.transport !== 'string') {
      throw createMcpError('MCP 服务器 transport 必须是 "stdio"、"http" 或 "sse"。');
    }
    transport = input.transport.trim().toLowerCase();
    if (!VALID_TRANSPORTS.has(transport)) {
      throw createMcpError(`不支持的 MCP 传输类型 "${input.transport}"，仅支持 "stdio"、"http" 或 "sse"。`);
    }
  }

  const enabled = input.enabled !== undefined
    ? Boolean(input.enabled)
    : existing
      ? Boolean(existing.enabled)
      : true;

  if (!id) {
    id = generateServerId(name, existingIds);
  }

  const createdAt = existing?.createdAt
    || (typeof input.createdAt === 'string' && input.createdAt ? input.createdAt : new Date().toISOString());

  if (transport === 'http' || transport === 'sse') {
    const rawUrl = input.url !== undefined ? input.url : existing?.url;
    const url = validateRemoteMcpUrl(rawUrl);
    let originChanged = false;
    if (existing?.url) {
      try {
        originChanged = new URL(existing.url).origin !== new URL(url).origin;
      } catch {
        originChanged = true;
      }
    }
    const headers = input.headers !== undefined && input.headers !== null
      ? validateHeadersMap(input.headers)
      : (existing?.headers && !originChanged)
        ? { ...existing.headers }
        : {};

    return {
      id,
      name,
      transport,
      command: '',
      args: [],
      env: {},
      url,
      headers,
      enabled,
      createdAt
    };
  }

  const rawCommand = input.command !== undefined ? input.command : existing?.command;
  if (typeof rawCommand !== 'string') {
    throw createMcpError('MCP 服务器 command 不能为空。');
  }
  const command = rawCommand.trim();
  if (!command || command.length > MAX_COMMAND_LENGTH || CONTROL_CHAR_RE.test(command)) {
    throw createMcpError('MCP 服务器 command 不能为空且不能包含控制字符。');
  }

  let args;
  if (input.args === undefined) {
    args = existing ? [...existing.args] : [];
  } else if (input.args === null) {
    args = [];
  } else {
    if (!Array.isArray(input.args)) {
      throw createMcpError('MCP 服务器 args 必须是字符串数组。');
    }
    if (input.args.length > MAX_ARGS_COUNT) {
      throw createMcpError(`MCP 服务器 args 数量不能超过 ${MAX_ARGS_COUNT}。`);
    }
    args = input.args.map((arg, index) => {
      if (typeof arg !== 'string' || arg.includes('\0') || arg.length > MAX_ARG_LENGTH) {
        throw createMcpError(`MCP 服务器 args[${index}] 必须是合法字符串且不含空字节。`);
      }
      return arg;
    });
  }

  const env = input.env !== undefined && input.env !== null
    ? validateEnvMap(input.env)
    : existing
      ? { ...existing.env }
      : {};

  return {
    id,
    name,
    transport: 'stdio',
    command,
    args,
    env,
    enabled,
    createdAt
  };
}

/**
 * Restore persisted server configs safely, skipping malformed entries.
 * @param {any} raw
 * @returns {Array<{ id: string, name: string, transport: 'stdio' | 'http' | 'sse', command: string, args: string[], env: Record<string, string>, url?: string, headers?: Record<string, string>, enabled: boolean, createdAt: string }>}
 */
function sanitizePersistedConfigs(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {Array<{ id: string, name: string, transport: 'stdio' | 'http' | 'sse', command: string, args: string[], env: Record<string, string>, url?: string, headers?: Record<string, string>, enabled: boolean, createdAt: string }>} */
  const result = [];
  /** @type {Set<string>} */
  const seenIds = new Set();
  for (const item of raw) {
    if (result.length >= MAX_MCP_SERVERS) break;
    try {
      const normalized = normalizeServerConfig(item, null, seenIds);
      if (seenIds.has(normalized.id)) continue;
      seenIds.add(normalized.id);
      result.push(normalized);
    } catch {
      // Ignore corrupt persisted entries instead of breaking manager startup.
    }
  }
  return result;
}

/**
 * Format an MCP `tools/call` response into a normalized string without dumping huge binary blobs.
 * @param {any} result
 * @returns {string}
 */
function formatMcpCallContent(result) {
  /** @type {string[]} */
  const parts = [];
  const blocks = Array.isArray(result?.content) ? result.content : [];

  for (const block of blocks) {
    if (typeof block === 'string') {
      parts.push(block);
      continue;
    }
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'image') {
      parts.push(`[MCP image: ${block.mimeType || 'image'}]`);
    } else if (block.type === 'audio') {
      parts.push(`[MCP audio: ${block.mimeType || 'audio'}]`);
    } else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const res = block.resource;
      if (typeof res.text === 'string') {
        parts.push(res.uri ? `[${res.uri}]\n${res.text}` : res.text);
      } else {
        parts.push(`[MCP resource: ${res.uri || res.mimeType || 'binary'}]`);
      }
    } else if (typeof block.text === 'string') {
      parts.push(block.text);
    } else {
      try {
        parts.push(JSON.stringify(block));
      } catch {
        parts.push(String(block));
      }
    }
  }

  let output = parts.join('\n');
  if (!output && result?.structuredContent !== undefined) {
    try {
      output = JSON.stringify(result.structuredContent, null, 2);
    } catch {
      output = String(result.structuredContent);
    }
  }

  if (output.length > MAX_TOOL_OUTPUT_CHARS) {
    return `${output.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n…[输出已截断，共 ${output.length} 字符]`;
  }
  return output;
}

/**
 * Pure `node:child_process` stdio JSON-RPC 2.0 client supporting MCP protocol `'2024-11-05'`.
 */
export class StdioMcpClient {
  /**
   * @param {Object} options
   * @param {string} options.command
   * @param {string[]} [options.args]
   * @param {Record<string, string>} [options.env]
   * @param {number} [options.requestTimeoutMs]
   * @param {(error: Error | null) => void} [options.onClose]
   */
  constructor({
    command,
    args = [],
    env = {},
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    onClose
  }) {
    if (typeof command !== 'string' || !command.trim() || CONTROL_CHAR_RE.test(command)) {
      throw createMcpError('MCP 服务器 command 不能为空且不能包含控制字符。');
    }
    if (!Array.isArray(args) || args.some((a) => typeof a !== 'string' || a.includes('\0'))) {
      throw createMcpError('MCP 服务器 args 必须是合法字符串数组且不含空字节。');
    }

    this.command = command.trim();
    this.args = [...args];
    this.env = validateEnvMap(env);
    this.requestTimeoutMs = Number.isFinite(Number(requestTimeoutMs)) && Number(requestTimeoutMs) > 0
      ? Math.floor(Number(requestTimeoutMs))
      : DEFAULT_REQUEST_TIMEOUT_MS;
    this._onClose = typeof onClose === 'function' ? onClose : null;

    /** @type {import('node:child_process').ChildProcess | null} */
    this._child = null;
    this._decoder = new StringDecoder('utf8');
    this._stderrDecoder = new StringDecoder('utf8');
    this._stdoutBuffer = '';
    this._stderrTail = '';
    this._nextId = 1;
    this._closed = false;
    this._closeNotified = false;
    this._initialized = false;
    this.serverInfo = null;
    this.serverCapabilities = null;

    /** @type {Map<number | string, { resolve: (val: any) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout>, cleanup: () => void }>} */
    this._pending = new Map();
    /** @type {Promise<void> | null} */
    this._closePromise = null;
  }

  /**
   * Collect configured env values suitable for secret redaction.
   * @returns {string[]}
   */
  _getEnvSecrets() {
    return Object.values(this.env || {}).filter(
      (value) => typeof value === 'string' && value.trim().length >= 4
    );
  }

  /**
   * Append stderr output into a small diagnostic tail buffer (never parsed as JSON).
   * @param {Buffer | string} chunk
   */
  _appendStderr(chunk) {
    const text = Buffer.isBuffer(chunk) ? this._stderrDecoder.write(chunk) : String(chunk);
    if (!text) return;
    this._stderrTail += text;
    if (this._stderrTail.length > MAX_STDERR_BYTES) {
      this._stderrTail = this._stderrTail.slice(-MAX_STDERR_BYTES);
    }
  }

  /**
   * Reject all pending requests and mark client closed.
   * @param {Error} error
   * @param {boolean} [unexpected]
   */
  _failAllPending(error, unexpected = true) {
    this._closed = true;
    const entries = [...this._pending.values()];
    this._pending.clear();
    for (const entry of entries) {
      entry.cleanup();
      entry.reject(error);
    }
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
   * Write a newline-delimited JSON-RPC payload to child stdin.
   * @param {Record<string, any>} message
   */
  _writeMessage(message) {
    const stdin = this._child?.stdin;
    if (this._closed || !stdin || stdin.destroyed || !stdin.writable) {
      throw createMcpError('MCP stdio 连接已关闭。', 'MCP_DISCONNECTED', 503);
    }
    stdin.write(`${JSON.stringify(message)}\n`, 'utf8');
  }

  /**
   * Process a single line received from child stdout.
   * @param {string} rawLine
   */
  _handleStdoutLine(rawLine) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line) return;

    let message;
    try {
      message = JSON.parse(line);
    } catch {
      // Safely ignore non-JSON stdout banner/log lines.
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
        const envSecrets = this._getEnvSecrets();
        const errMsg = typeof message.error.message === 'string'
          ? message.error.message
          : JSON.stringify(message.error);
        const err = new Error(`MCP error: ${redactSecrets(errMsg, envSecrets)}`);
        err.code = message.error.code;
        err.data = redactValue(message.error.data, envSecrets);
        pending.reject(err);
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    // Respond gracefully to server-initiated requests (e.g. ping) without stalling.
    if (hasId && typeof message.method === 'string') {
      try {
        if (message.method === 'ping') {
          this._writeMessage({ jsonrpc: '2.0', id: message.id, result: {} });
        } else {
          this._writeMessage({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: `Method not found: ${message.method}` }
          });
        }
      } catch {
        // Ignore write errors if closing.
      }
    }
  }

  /**
   * Handle raw stdout chunks with split-chunk and multi-byte UTF-8 safety.
   * @param {Buffer} chunk
   */
  _handleStdoutChunk(chunk) {
    this._stdoutBuffer += this._decoder.write(chunk);
    if (this._stdoutBuffer.length > MAX_STDOUT_LINE_BYTES && !this._stdoutBuffer.includes('\n')) {
      const err = createMcpError('MCP stdout 单行响应超过大小限制。', 'MCP_FRAME_TOO_LARGE', 502);
      this._failAllPending(err, true);
      terminateChildProcess(this._child);
      return;
    }

    let newlineIdx = this._stdoutBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = this._stdoutBuffer.slice(0, newlineIdx);
      this._stdoutBuffer = this._stdoutBuffer.slice(newlineIdx + 1);
      this._handleStdoutLine(line);
      newlineIdx = this._stdoutBuffer.indexOf('\n');
    }
  }

  /**
   * Spawn the stdio process and run MCP handshake (`initialize` -> `notifications/initialized`).
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async connect({ timeoutMs, signal } = {}) {
    if (this._child) {
      throw createMcpError('MCP 客户端已启动。', 'MCP_ALREADY_CONNECTED', 409);
    }
    if (signal?.aborted) {
      throw new DOMException('MCP connection aborted', 'AbortError');
    }

    // Never pass `shell: true`: execute argv directly with hidden console window on Windows.
    const child = spawn(this.command, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildChildEnv(this.env)
    });
    this._child = child;
    this._closed = false;

    child.stdin?.on('error', (err) => {
      if (!this._closed && err?.code !== 'EPIPE') {
        const detail = redactSecrets(err?.message || err, this._getEnvSecrets());
        this._failAllPending(createMcpError(`MCP stdin 错误: ${detail}`, 'MCP_STDIN_ERROR', 502), true);
      }
    });

    child.stdout?.on('data', (chunk) => {
      this._handleStdoutChunk(chunk);
    });
    child.stdout?.on('error', (err) => {
      if (!this._closed) {
        const detail = redactSecrets(err?.message || err, this._getEnvSecrets());
        this._failAllPending(createMcpError(`MCP stdout 错误: ${detail}`, 'MCP_STDOUT_ERROR', 502), true);
      }
    });

    child.stderr?.on('data', (chunk) => {
      this._appendStderr(chunk);
    });
    child.stderr?.on('error', () => {
      // Ignore stderr stream errors safely.
    });

    child.on('error', (err) => {
      const detail = redactSecrets(err?.message || String(err), this._getEnvSecrets());
      this._failAllPending(createMcpError(`无法启动 MCP 服务器 "${this.command}": ${detail}`, 'MCP_SPAWN_ERROR', 502), true);
    });

    child.on('close', (code, exitSignal) => {
      const tail = this._decoder.end();
      if (tail) {
        this._stdoutBuffer += tail;
        if (this._stdoutBuffer.trim()) {
          const remaining = this._stdoutBuffer;
          this._stdoutBuffer = '';
          this._handleStdoutLine(remaining);
        }
      }
      const stderrTail = this._stderrDecoder.end();
      if (stderrTail) this._appendStderr(stderrTail);

      if (!this._closed) {
        const stderrInfo = redactSecrets(this._stderrTail.trim(), this._getEnvSecrets());
        const suffix = stderrInfo ? ` (${stderrInfo.slice(-300)})` : '';
        const reason = `MCP 进程已退出 (code=${code ?? 'null'}, signal=${exitSignal ?? 'null'})${suffix}`;
        this._failAllPending(createMcpError(reason, 'MCP_PROCESS_CLOSED', 502), true);
      } else if (!this._closeNotified && this._onClose) {
        this._closeNotified = true;
        try {
          this._onClose(null);
        } catch {
          // Ignore observer errors.
        }
      }
    });

    try {
      const initResult = await this.request(
        'initialize',
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO
        },
        { timeoutMs, signal }
      );
      if (!initResult || typeof initResult !== 'object') {
        throw createMcpError('MCP initialize 响应格式无效。', 'MCP_INVALID_RESPONSE', 502);
      }
      this.serverInfo = initResult.serverInfo ?? null;
      this.serverCapabilities = initResult.capabilities ?? null;
      this.notify('notifications/initialized');
      this._initialized = true;
      return initResult;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  /**
   * Send a JSON-RPC 2.0 notification (no `id`).
   * @param {string} method
   * @param {any} [params]
   */
  notify(method, params) {
    /** @type {Record<string, any>} */
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    this._writeMessage(payload);
  }

  /**
   * Send a JSON-RPC 2.0 request and wait for its matching response with timeout & abort handling.
   * @param {string} method
   * @param {any} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<any>}
   */
  request(method, params, { timeoutMs, signal } = {}) {
    if (this._closed || !this._child) {
      return Promise.reject(createMcpError('MCP 客户端未连接。', 'MCP_DISCONNECTED', 503));
    }
    if (signal?.aborted) {
      return Promise.reject(new DOMException(`MCP request aborted: ${method}`, 'AbortError'));
    }

    const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.floor(Number(timeoutMs))
      : this.requestTimeoutMs;
    const id = this._nextId;
    this._nextId += 1;

    /** @type {Record<string, any>} */
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;

    return new Promise((resolve, reject) => {
      let settled = false;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        this._pending.delete(id);
        cleanup();
        reject(signal?.reason || new DOMException(`MCP request aborted: ${method}`, 'AbortError'));
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this._pending.delete(id);
        cleanup();
        reject(createMcpError(`MCP 请求超时 (${method}, ${effectiveTimeout}ms)。`, 'MCP_TIMEOUT', 504));
      }, effectiveTimeout);
      timer.unref?.();

      const cleanup = () => {
        clearTimeout(timer);
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };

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
        timer,
        cleanup
      });

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        this._writeMessage(payload);
      } catch (err) {
        if (!settled) {
          settled = true;
          this._pending.delete(id);
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  /**
   * Discover tools via MCP `tools/list` (supports pagination via `nextCursor`).
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<Array<{ name: string, description: string, inputSchema: Record<string, any> }>>}
   */
  async listTools({ timeoutMs, signal } = {}) {
    /** @type {Array<{ name: string, description: string, inputSchema: Record<string, any> }>} */
    const discovered = [];
    /** @type {Set<string>} */
    const seenNames = new Set();
    /** @type {string | undefined} */
    let cursor;

    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const params = cursor ? { cursor } : undefined;
      const result = await this.request('tools/list', params, { timeoutMs, signal });
      const rawTools = Array.isArray(result?.tools) ? result.tools : [];

      for (const tool of rawTools) {
        if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string') continue;
        const name = tool.name.trim();
        if (!name || CONTROL_CHAR_RE.test(name) || seenNames.has(name)) continue;
        seenNames.add(name);
        discovered.push({
          name,
          description: sanitizeDescription(tool.description || ''),
          inputSchema: sanitizeParametersSchema(tool.inputSchema)
        });
        if (discovered.length >= MAX_TOOLS_PER_SERVER) {
          return discovered;
        }
      }

      const nextCursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : '';
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }

    return discovered;
  }

  /**
   * Invoke a remote MCP tool via `tools/call`.
   * @param {string} name
   * @param {Record<string, any>} [args]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async callTool(name, args = {}, { timeoutMs, signal } = {}) {
    const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    return this.request('tools/call', { name, arguments: safeArgs }, { timeoutMs, signal });
  }

  /**
   * Gracefully close stdio pipes and terminate the MCP child process (idempotent).
   * @returns {Promise<void>}
   */
  close() {
    if (this._closePromise) return this._closePromise;
    this._closed = true;
    this._closeNotified = true;
    this._failAllPending(createMcpError('MCP 连接已关闭。', 'MCP_DISCONNECTED', 503), false);

    const child = this._child;
    if (!child) {
      this._closePromise = Promise.resolve();
      return this._closePromise;
    }

    this._closePromise = new Promise((resolve) => {
      let done = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let waitTimer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (waitTimer) clearTimeout(waitTimer);
        resolve();
      };

      if (child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }

      waitTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stderr?.destroy(); } catch { /* ignore */ }
        try { child.stdin?.destroy(); } catch { /* ignore */ }
        finish();
      }, CLOSE_WAIT_TIMEOUT_MS);
      waitTimer.unref?.();
      child.once('close', finish);

      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
        // Ignore stdin close errors.
      }
      terminateChildProcess(child);
    });

    return this._closePromise;
  }
}

/**
 * Create an MCP server manager persisted in SQLite `meta` key `'mcp_servers'`
 * (with in-memory fallback when `dbHandle?.db` is absent).
 *
 * @param {{ dbHandle?: { db?: any } | null, requestTimeoutMs?: number, onToolsChanged?: () => void }} [options]
 */
export function createMcpManager({ dbHandle, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, onToolsChanged } = {}) {
  const getDb = () => dbHandle?.db ?? null;
  const notifyToolsChanged = () => {
    if (typeof onToolsChanged !== 'function') return;
    try {
      const result = onToolsChanged();
      if (result && typeof result.catch === 'function') {
        result.catch(() => {});
      }
    } catch {
      // Ignore observer errors.
    }
  };

  const readPersistedConfigs = () => {
    try {
      const db = getDb();
      if (!db) return null;
      const row = db.prepare('SELECT v FROM meta WHERE k = ?').get(META_MCP_SERVERS_KEY);
      if (!row?.v) return [];
      const parsed = JSON.parse(row.v);
      if (!Array.isArray(parsed)) return [];
      const unsealed = parsed.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        return {
          ...item,
          env: item.env && typeof item.env === 'object' && !Array.isArray(item.env)
            ? openStringMap(item.env)
            : item.env,
          headers: item.headers && typeof item.headers === 'object' && !Array.isArray(item.headers)
            ? openStringMap(item.headers)
            : item.headers
        };
      });
      return sanitizePersistedConfigs(unsealed);
    } catch {
      return [];
    }
  };

  /**
   * @param {Array<{ id: string, name: string, transport: 'stdio' | 'http' | 'sse', command: string, args: string[], env: Record<string, string>, url?: string, headers?: Record<string, string>, enabled: boolean, createdAt: string }>} nextConfigs
   */
  const persistConfigs = (nextConfigs) => {
    const db = getDb();
    if (!db) return;
    const sealedConfigs = nextConfigs.map((cfg) => ({
      ...cfg,
      env: sealStringMap(cfg.env),
      ...(cfg.headers !== undefined ? { headers: sealStringMap(cfg.headers) } : {})
    }));
    db.prepare(`
      INSERT INTO meta (k, v) VALUES (?, ?)
      ON CONFLICT(k) DO UPDATE SET v = excluded.v
    `).run(META_MCP_SERVERS_KEY, JSON.stringify(sealedConfigs));
  };

  /** @type {Array<{ id: string, name: string, transport: 'stdio' | 'http' | 'sse', command: string, args: string[], env: Record<string, string>, url?: string, headers?: Record<string, string>, enabled: boolean, createdAt: string }>} */
  let configs = readPersistedConfigs() ?? [];

  /**
   * Live connection state keyed by server id.
   * @type {Map<string, { client: StdioMcpClient | RemoteMcpClient | null, tools: Array<{ name: string, description: string, inputSchema: Record<string, any> }>, connected: boolean, error: string | null, generation: number }>}
   */
  const connections = new Map();

  const ensureConnectionEntry = (id) => {
    let entry = connections.get(id);
    if (!entry) {
      entry = { client: null, tools: [], connected: false, error: null, generation: 0 };
      connections.set(id, entry);
    }
    return entry;
  };

  const getConfigSecrets = (cfg) => {
    if (!cfg) return [];
    /** @type {string[]} */
    const secrets = [];
    for (const val of Object.values(cfg.env || {})) {
      if (typeof val === 'string' && val.trim().length >= 4) secrets.push(val);
    }
    for (const val of Object.values(cfg.headers || {})) {
      if (typeof val !== 'string') continue;
      const trimmed = val.trim();
      if (trimmed.length >= 4) {
        secrets.push(trimmed);
        const authMatch = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(trimmed);
        if (authMatch && authMatch[1].trim().length >= 4) {
          secrets.push(authMatch[1].trim());
        }
      }
    }
    return secrets;
  };

  /**
   * Build public server view with secret env/header values redacted (`envKeys`/`headerKeys` only).
   * @param {{ id: string, name: string, transport?: 'stdio' | 'http' | 'sse', command: string, args: string[], env: Record<string, string>, url?: string, headers?: Record<string, string>, enabled: boolean, createdAt: string }} cfg
   */
  const toPublicServer = (cfg) => {
    const conn = connections.get(cfg.id);
    const transport = cfg.transport || 'stdio';
    return {
      id: cfg.id,
      name: cfg.name,
      transport,
      command: cfg.command,
      args: [...cfg.args],
      envKeys: Object.keys(cfg.env || {}),
      url: transport === 'stdio' ? null : (cfg.url || null),
      headerKeys: redactHeaderValues(cfg.headers),
      enabled: Boolean(cfg.enabled),
      createdAt: cfg.createdAt,
      connected: Boolean(conn?.connected),
      toolCount: conn?.connected ? conn.tools.length : 0,
      error: conn?.error ? redactSecrets(conn.error, getConfigSecrets(cfg)) : null
    };
  };

  /**
   * List all configured MCP servers with redacted env keys and live connection status.
   */
  function listServers() {
    return configs.map(toPublicServer);
  }

  /**
   * Create or update an MCP server config without auto-connecting.
   * @param {Record<string, any>} config
   */
  function saveServer(config) {
    const requestedId = typeof config?.id === 'string' ? config.id.trim() : '';
    const existingIndex = requestedId ? configs.findIndex((item) => item.id === requestedId) : -1;
    const existing = existingIndex >= 0 ? configs[existingIndex] : null;

    if (!existing && configs.length >= MAX_MCP_SERVERS) {
      throw createMcpError(`MCP 服务器数量已达上限 (${MAX_MCP_SERVERS})。`, 'MCP_SERVER_LIMIT', 400);
    }

    const existingIds = new Set(configs.map((item) => item.id));
    const normalized = normalizeServerConfig(config, existing, existingIds);
    const nextConfigs = [...configs];

    if (existingIndex >= 0) {
      nextConfigs[existingIndex] = normalized;
    } else {
      nextConfigs.push(normalized);
    }

    persistConfigs(nextConfigs);
    configs = nextConfigs;

    // If updating an existing server, close any stale active connection rather than auto-reconnecting.
    if (existing) {
      const conn = connections.get(existing.id);
      if (conn?.client || conn?.connected) {
        const wasConnected = Boolean(conn.connected);
        conn.generation += 1;
        const staleClient = conn.client;
        conn.client = null;
        conn.tools = [];
        conn.connected = false;
        conn.error = null;
        staleClient?.close().catch(() => {});
        if (wasConnected) {
          notifyToolsChanged();
        }
      }
    }

    return toPublicServer(normalized);
  }

  /**
   * Disconnect a server connection if active.
   * @param {string} id
   */
  async function disconnectServer(id) {
    const targetId = String(id ?? '').trim();
    const conn = connections.get(targetId);
    if (!conn) return { ok: true, id: targetId };

    conn.generation += 1;
    const activeClient = conn.client;
    conn.client = null;
    conn.tools = [];
    conn.connected = false;
    conn.error = null;

    if (activeClient) {
      await activeClient.close();
    }
    return { ok: true, id: targetId };
  }

  /**
   * Disconnect all active MCP server connections.
   */
  async function disconnectAll() {
    const ids = [...connections.keys()];
    await Promise.allSettled(ids.map((id) => disconnectServer(id)));
    return { ok: true, disconnected: ids.length };
  }

  /**
   * Disconnect and remove an MCP server configuration.
   * @param {string} id
   */
  async function deleteServer(id) {
    const targetId = String(id ?? '').trim();
    await disconnectServer(targetId);
    connections.delete(targetId);

    const nextConfigs = configs.filter((item) => item.id !== targetId);
    const deleted = nextConfigs.length !== configs.length;
    if (deleted) {
      persistConfigs(nextConfigs);
      configs = nextConfigs;
    }
    return { ok: true, deleted, id: targetId };
  }

  /**
   * Explicitly spawn, initialize, and cache discovered tool schemas for a configured MCP server.
   * @param {string} id
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async function connectServer(id, { timeoutMs, signal } = {}) {
    const targetId = String(id ?? '').trim();
    const cfg = configs.find((item) => item.id === targetId);
    if (!cfg) {
      throw createMcpError(`未找到 MCP 服务器: "${targetId}"。`, 'MCP_SERVER_NOT_FOUND', 404);
    }

    await disconnectServer(targetId);

    const entry = ensureConnectionEntry(targetId);
    const generation = entry.generation + 1;
    entry.generation = generation;
    entry.error = null;

    const onClose = (closeErr) => {
      const current = connections.get(targetId);
      if (!current || current.generation !== generation) return;
      const wasConnected = Boolean(current.connected);
      current.client = null;
      current.tools = [];
      current.connected = false;
      current.error = closeErr?.message ? redactSecrets(closeErr.message, getConfigSecrets(cfg)) : null;
      if (wasConnected) {
        notifyToolsChanged();
      }
    };

    const transport = cfg.transport || 'stdio';
    const client = transport === 'http' || transport === 'sse'
      ? new RemoteMcpClient({
          url: cfg.url,
          transport,
          headers: cfg.headers,
          requestTimeoutMs: timeoutMs ?? requestTimeoutMs,
          onClose
        })
      : new StdioMcpClient({
          command: cfg.command,
          args: cfg.args,
          env: cfg.env,
          requestTimeoutMs: timeoutMs ?? requestTimeoutMs,
          onClose
        });

    try {
      await client.connect({ timeoutMs, signal });
      const tools = await client.listTools({ timeoutMs, signal });

      const current = connections.get(targetId);
      const stillExists = configs.some((item) => item.id === targetId);
      if (!current || current.generation !== generation || !stillExists) {
        await client.close();
        throw createMcpError(`MCP 服务器 "${targetId}" 连接已被取消。`, 'MCP_CONNECT_CANCELLED', 409);
      }

      current.client = client;
      current.tools = tools;
      current.connected = true;
      current.error = null;

      /** @type {Set<string>} */
      const usedNames = new Set();
      return {
        ...toPublicServer(cfg),
        tools: tools.map((tool) => ({
          name: tool.name,
          registeredName: buildRegisteredToolName(cfg.id, tool.name, usedNames),
          description: tool.description
        }))
      };
    } catch (error) {
      await client.close().catch(() => {});
      const current = connections.get(targetId);
      if (current && current.generation === generation) {
        current.client = null;
        current.tools = [];
        current.connected = false;
        current.error = redactSecrets(error?.message || String(error), getConfigSecrets(cfg));
      }
      throw error;
    }
  }

  /**
   * Return ToolRegistry-compatible tool objects for all currently connected MCP servers.
   */
  function getRegisteredTools() {
    /** @type {Array<import('../ai/types.js').ToolDefinition>} */
    const tools = [];
    /** @type {Set<string>} */
    const usedNames = new Set();

    for (const cfg of configs) {
      const conn = connections.get(cfg.id);
      if (!conn?.connected || !conn.client) continue;

      const serverLabel = sanitizeDescription(cfg.name || cfg.id, 40) || cfg.id;

      for (const tool of conn.tools) {
        const registeredName = buildRegisteredToolName(cfg.id, tool.name, usedNames);
        const cleanDesc = sanitizeDescription(tool.description || '');
        const description = cleanDesc
          ? `[MCP:${serverLabel}] ${cleanDesc}`
          : `[MCP:${serverLabel}] ${tool.name}`;
        const promptSnippet = `${registeredName}: ${description}`.slice(0, 200);
        const rawToolName = tool.name;
        const serverId = cfg.id;

        tools.push({
          name: registeredName,
          label: `${serverLabel}: ${rawToolName}`,
          description,
          promptSnippet,
          parameters: sanitizeParametersSchema(tool.inputSchema),
          execute: async (args = {}, ctx = {}) => {
            const activeConn = connections.get(serverId);
            if (!activeConn?.connected || !activeConn.client) {
              return {
                content: `MCP 服务器 "${serverLabel}" 当前未连接。`,
                details: { serverId, serverName: serverLabel, toolName: rawToolName, disconnected: true },
                isError: true
              };
            }

            try {
              const result = await activeConn.client.callTool(rawToolName, args, {
                timeoutMs: requestTimeoutMs,
                signal: ctx?.signal
              });
              const isError = Boolean(result?.isError);
              const content = formatMcpCallContent(result)
                || (isError ? `MCP 工具 "${rawToolName}" 执行失败。` : '(no output)');
              return {
                content,
                details: {
                  serverId,
                  serverName: serverLabel,
                  toolName: rawToolName,
                  isError,
                  blockCount: Array.isArray(result?.content) ? result.content.length : 0
                },
                isError
              };
            } catch (error) {
              const liveCfg = configs.find((item) => item.id === serverId);
              const message = redactSecrets(error instanceof Error ? error.message : String(error), getConfigSecrets(liveCfg));
              return {
                content: `MCP 工具调用失败 (${registeredName}): ${message}`,
                details: {
                  serverId,
                  serverName: serverLabel,
                  toolName: rawToolName,
                  error: message,
                  aborted: isAbortError(error)
                },
                isError: true
              };
            }
          }
        });
      }
    }

    return tools;
  }

  return {
    listServers,
    saveServer,
    deleteServer,
    connectServer,
    disconnectServer,
    disconnectAll,
    getRegisteredTools
  };
}
