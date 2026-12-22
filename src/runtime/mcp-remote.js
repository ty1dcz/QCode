// Zero-dependency remote MCP (Model Context Protocol 2024-11-05) client supporting
// Streamable HTTP (JSON and SSE responses with Mcp-Session-Id) and legacy HTTP+SSE.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const MAX_URL_LENGTH = 4096;
const MAX_LIST_PAGES = 10;
const MAX_TOOLS_PER_SERVER = 500;
const MAX_TOOL_DESCRIPTION_CHARS = 512;
const MAX_SSE_BUFFER_CHARS = 16 * 1024 * 1024;
const MAX_SSE_DATA_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BODY_CHARS = 512;
const DELETE_TIMEOUT_MS = 2000;
const CLOSE_WAIT_TIMEOUT_MS = 1000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const VALID_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const NON_SECRET_HEADER_NAMES = new Set([
  'accept',
  'accept-language',
  'cache-control',
  'content-type',
  'user-agent'
]);
const CLIENT_INFO = Object.freeze({ name: 'js-agent-starter', version: '1.0.0' });
const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /\bBasic\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g
];

/**
 * Redact common credential patterns and explicit secret values from error messages before exposing them.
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
 * Recursively redact strings inside structured JSON-like error payloads while preserving primitives.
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
 * Check whether a fetch Response represents an HTTP redirect.
 * @param {Response} response
 * @returns {boolean}
 */
function isRedirectResponse(response) {
  return response.type === 'opaqueredirect' || REDIRECT_STATUSES.has(response.status);
}

/**
 * Create a structured MCP error with secret redaction applied to the message.
 * @param {string} message
 * @param {string} [code]
 * @param {number} [statusCode]
 * @param {Array<string | undefined>} [extraSecrets]
 * @returns {Error & { code: string, statusCode: number }}
 */
function createRemoteMcpError(message, code = 'MCP_REMOTE_ERROR', statusCode = 500, extraSecrets = []) {
  const err = /** @type {Error & { code: string, statusCode: number }} */ (
    new Error(redactSecrets(message, extraSecrets))
  );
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
 * Strip control characters, collapse whitespace, and cap length for untrusted MCP metadata strings.
 * @param {unknown} value
 * @param {number} [maxChars]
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

function parseIpv4Octets(addr) {
  const parts = addr.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isBlockedIpv4(addr) {
  const octets = parseIpv4Octets(addr);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  return false;
}

function expandIpv6ToWords(addr) {
  const zoneIdx = addr.indexOf('%');
  let raw = zoneIdx === -1 ? addr : addr.slice(0, zoneIdx);
  const lastColon = raw.lastIndexOf(':');
  if (lastColon !== -1 && raw.includes('.')) {
    const octets = parseIpv4Octets(raw.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    raw = `${raw.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = raw.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const parts = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (parts.length !== 8) return null;
  const words = [];
  for (const part of parts) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
    words.push(parseInt(part, 16));
  }
  return words;
}

function isBlockedIpv6(addr) {
  const words = expandIpv6ToWords(addr);
  if (!words) return false;
  if (words.every((w) => w === 0)) return true; // ::
  if (words.slice(0, 7).every((w) => w === 0) && words[7] === 1) return false; // ::1 explicitly allowed
  if ((words[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if (
    words[0] === 0xfd00
    && words[1] === 0x0ec2
    && words.slice(2, 7).every((w) => w === 0)
    && words[7] === 0x0254
  ) {
    return true; // fd00:ec2::254 AWS IMDSv2 IPv6
  }
  const isIpv4Embedded = (
    (words.slice(0, 5).every((w) => w === 0) && (words[5] === 0xffff || words[5] === 0))
    || (words.slice(0, 4).every((w) => w === 0) && words[4] === 0xffff && words[5] === 0)
  );
  if (isIpv4Embedded) {
    const a = (words[6] >> 8) & 0xff;
    const b = words[6] & 0xff;
    const c = (words[7] >> 8) & 0xff;
    const d = words[7] & 0xff;
    return isBlockedIpv4(`${a}.${b}.${c}.${d}`);
  }
  return false;
}

function isBlockedIp(addr) {
  const family = isIP(addr);
  if (family === 4) return isBlockedIpv4(addr);
  if (family === 6) return isBlockedIpv6(addr);
  return false;
}

function normalizeHost(hostname) {
  return String(hostname ?? '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

/**
 * Validate a remote MCP server URL.
 * Allows `http:` and `https:` (including `127.0.0.1`, `localhost`, and `[::1]`), while rejecting
 * control characters, embedded credentials, backslashes in authority, unspecified, link-local,
 * `169.254.0.0/16`, `fd00:ec2::254`, `::a9fe:a9fe`, `fe80::/10`, IPv4-mapped forms,
 * and `metadata.google.internal`.
 *
 * @param {string} rawUrl
 * @returns {string} Normalized URL string.
 */
export function validateRemoteMcpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw createRemoteMcpError('MCP 服务器 URL 必须是字符串。', 'INVALID_MCP_URL', 400);
  }
  if (CONTROL_CHAR_RE.test(rawUrl)) {
    throw createRemoteMcpError('MCP 服务器 URL 不能包含控制字符。', 'INVALID_MCP_URL', 400);
  }

  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    throw createRemoteMcpError('MCP 服务器 URL 不能为空且不能超过长度限制。', 'INVALID_MCP_URL', 400);
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createRemoteMcpError(`非法的 MCP 服务器 URL: "${trimmed}"。`, 'INVALID_MCP_URL', 400);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createRemoteMcpError(
      `不支持的 MCP URL 协议 "${parsed.protocol}"，仅允许 http: 或 https:。`,
      'INVALID_MCP_URL',
      400
    );
  }

  const afterScheme = trimmed.slice(parsed.protocol.length).replace(/^\/+/, '');
  const authorityEnd = afterScheme.search(/[/?#]/);
  const rawAuthority = authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;

  if (rawAuthority.includes('\\')) {
    throw createRemoteMcpError('MCP 服务器 URL 主机部分不能包含反斜杠。', 'INVALID_MCP_URL', 400);
  }
  if (parsed.username || parsed.password || rawAuthority.includes('@')) {
    throw createRemoteMcpError('MCP 服务器 URL 不能包含内嵌用户名或密码。', 'INVALID_MCP_URL', 400);
  }

  const normalizedHost = normalizeHost(parsed.hostname);

  if (!normalizedHost) {
    throw createRemoteMcpError('MCP 服务器 URL 缺少有效主机名。', 'INVALID_MCP_URL', 400);
  }

  if (
    normalizedHost === 'metadata.google.internal'
    || normalizedHost.endsWith('.metadata.google.internal')
    || isBlockedIp(normalizedHost)
  ) {
    throw createRemoteMcpError(
      `出于安全策略，禁止连接到元服务、链路本地或未指定地址 "${normalizedHost}"。`,
      'BLOCKED_MCP_HOST',
      400
    );
  }

  return parsed.toString();
}

/**
 * Validate a remote MCP server URL and verify its DNS resolution does not target
 * metadata, link-local, or unspecified IP ranges (loopback remains allowed).
 *
 * @param {string} rawUrl
 * @returns {Promise<string>} Normalized URL string.
 */
export async function assertSafeRemoteMcpUrl(rawUrl) {
  const normalized = validateRemoteMcpUrl(rawUrl);
  const host = normalizeHost(new URL(normalized).hostname);
  if (isIP(host) === 0) {
    let addresses = [];
    try {
      addresses = await lookup(host, { all: true, verbatim: true });
    } catch {
      // Allow fetch to surface network/proxy errors when local DNS lookup fails.
      return normalized;
    }
    if (addresses.some((entry) => isBlockedIp(entry.address))) {
      throw createRemoteMcpError(
        `出于安全策略，禁止连接到解析至元服务、链路本地或未指定地址的域名 "${host}"。`,
        'BLOCKED_MCP_HOST',
        400
      );
    }
  }
  return normalized;
}

/**
 * Return sorted header key names without exposing any header values.
 * @param {Record<string, any> | Headers | null | undefined} [headers]
 * @returns {string[]}
 */
export function redactHeaderValues(headers = {}) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    return [];
  }

  /** @type {Set<string>} */
  const keys = new Set();
  const rawKeys = typeof Headers !== 'undefined' && headers instanceof Headers
    ? Array.from(headers.keys())
    : Object.keys(headers);

  for (const rawKey of rawKeys) {
    const key = String(rawKey ?? '').trim();
    if (key) {
      keys.add(key);
    }
  }

  return Array.from(keys).sort();
}

/**
 * Validate and normalize a user-supplied HTTP header map.
 * Never includes header values in thrown error messages.
 * @param {any} rawHeaders
 * @returns {Record<string, string>}
 */
function normalizeHeaders(rawHeaders) {
  if (rawHeaders === undefined || rawHeaders === null) return {};
  if (typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
    throw createRemoteMcpError('MCP headers 必须是键值对象。', 'INVALID_MCP_HEADERS', 400);
  }

  /** @type {Record<string, string>} */
  const normalized = {};
  const entries = typeof Headers !== 'undefined' && rawHeaders instanceof Headers
    ? Array.from(rawHeaders.entries())
    : Object.entries(rawHeaders);

  for (const [rawKey, rawValue] of entries) {
    if (rawValue === undefined || rawValue === null) continue;
    const key = String(rawKey ?? '').trim();
    if (!key || !VALID_HEADER_NAME_RE.test(key)) {
      throw createRemoteMcpError(`非法的 HTTP Header 名称: "${key}"。`, 'INVALID_MCP_HEADERS', 400);
    }
    const value = String(rawValue);
    if (CONTROL_CHAR_RE.test(value)) {
      throw createRemoteMcpError(`HTTP Header "${key}" 的值不能包含控制字符。`, 'INVALID_MCP_HEADERS', 400);
    }
    normalized[key] = value;
  }

  return normalized;
}

/**
 * Merge user headers with protocol headers, removing case-insensitive collisions for overrides.
 * @param {Record<string, string>} baseHeaders
 * @param {Record<string, string | null | undefined>} overrides
 * @returns {Record<string, string>}
 */
function buildRequestHeaders(baseHeaders, overrides) {
  const overrideLower = new Set(
    Object.entries(overrides)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key]) => key.toLowerCase())
  );

  /** @type {Record<string, string>} */
  const merged = {};
  for (const [key, value] of Object.entries(baseHeaders)) {
    if (!overrideLower.has(key.toLowerCase())) {
      merged[key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined && value !== null) {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * Normalize clientInfo metadata safely.
 * @param {any} rawClientInfo
 * @returns {{ name: string, version: string, title?: string }}
 */
function normalizeClientInfo(rawClientInfo) {
  if (!rawClientInfo || typeof rawClientInfo !== 'object' || Array.isArray(rawClientInfo)) {
    return { ...CLIENT_INFO };
  }
  const name = typeof rawClientInfo.name === 'string' && rawClientInfo.name.trim()
    ? rawClientInfo.name.trim()
    : CLIENT_INFO.name;
  const version = typeof rawClientInfo.version === 'string' && rawClientInfo.version.trim()
    ? rawClientInfo.version.trim()
    : CLIENT_INFO.version;
  /** @type {{ name: string, version: string, title?: string }} */
  const info = { name, version };
  if (typeof rawClientInfo.title === 'string' && rawClientInfo.title.trim()) {
    info.title = rawClientInfo.title.trim();
  }
  return info;
}

/**
 * Create a JSON-RPC error object with redacted message text and data.
 * @param {any} rpcError
 * @param {Array<string | undefined>} [extraSecrets]
 * @returns {Error & { code: any, data: any }}
 */
function createJsonRpcError(rpcError, extraSecrets = []) {
  const rawMsg = typeof rpcError?.message === 'string'
    ? rpcError.message
    : JSON.stringify(rpcError);
  const err = /** @type {Error & { code: any, data: any }} */ (
    new Error(`MCP error: ${redactSecrets(rawMsg, extraSecrets)}`)
  );
  err.code = rpcError?.code;
  err.data = redactValue(rpcError?.data, extraSecrets);
  return err;
}

/**
 * Read a small redacted snippet from an HTTP error response body.
 * @param {Response} response
 * @param {Array<string | undefined>} [extraSecrets]
 * @returns {Promise<string>}
 */
async function readErrorBodySnippet(response, extraSecrets = []) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  try {
    while (text.length < MAX_ERROR_BODY_CHARS) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        text += decoder.decode(value, { stream: true });
      }
    }
    text += decoder.decode();
  } catch {
    // Ignore body read failures while formatting the HTTP error.
  } finally {
    reader.cancel().catch(() => {});
  }
  const trimmed = text.trim();
  if (!trimmed) return '';
  const clipped = trimmed.length > MAX_ERROR_BODY_CHARS
    ? `${trimmed.slice(0, MAX_ERROR_BODY_CHARS)}…`
    : trimmed;
  return redactSecrets(clipped, extraSecrets);
}

/**
 * Cancel a response body safely without throwing.
 * @param {Response | null | undefined} response
 */
async function cancelResponseBody(response) {
  try {
    await response?.body?.cancel();
  } catch {
    // Ignore cancellation failures.
  }
}

/**
 * Create an incremental Server-Sent Events (SSE) parser handling multi-line `data:` framing,
 * CR/LF/CRLF boundaries split across chunks, comments, and streaming UTF-8 byte chunks.
 *
 * @param {(event: { event: string, data: string }) => void} onEvent
 */
function createSseParser(onEvent) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let sawFirstChunk = false;
  let eventType = '';
  /** @type {string[]} */
  let dataLines = [];
  let dataBytes = 0;

  const processLine = (line) => {
    if (line === '') {
      if (dataLines.length > 0) {
        const payload = {
          event: eventType || 'message',
          data: dataLines.join('\n')
        };
        eventType = '';
        dataLines = [];
        dataBytes = 0;
        onEvent(payload);
      } else {
        eventType = '';
      }
      return;
    }

    if (line.startsWith(':')) {
      return;
    }

    const colonIndex = line.indexOf(':');
    let field;
    let value;
    if (colonIndex === -1) {
      field = line;
      value = '';
    } else {
      field = line.slice(0, colonIndex);
      value = line.slice(colonIndex + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
    }

    if (field === 'event') {
      eventType = value;
    } else if (field === 'data') {
      const addedBytes = Buffer.byteLength(value, 'utf8') + (dataLines.length > 0 ? 1 : 0);
      dataBytes += addedBytes;
      if (dataBytes > MAX_SSE_DATA_BYTES) {
        dataLines = [];
        dataBytes = 0;
        eventType = '';
        throw createRemoteMcpError('MCP SSE 事件数据超过大小限制 (4MB)。', 'MCP_FRAME_TOO_LARGE', 502);
      }
      dataLines.push(value);
    }
  };

  const drainBuffer = (flush = false) => {
    if (!sawFirstChunk && buffer.length > 0) {
      sawFirstChunk = true;
      if (buffer.charCodeAt(0) === 0xfeff) {
        buffer = buffer.slice(1);
      }
    }

    let lineStart = 0;
    let i = 0;
    while (i < buffer.length) {
      const ch = buffer.charCodeAt(i);
      if (ch === 10) {
        processLine(buffer.slice(lineStart, i));
        i += 1;
        lineStart = i;
      } else if (ch === 13) {
        if (i + 1 >= buffer.length && !flush) {
          // Wait for the next chunk to disambiguate lone CR vs split CRLF.
          break;
        }
        processLine(buffer.slice(lineStart, i));
        if (i + 1 < buffer.length && buffer.charCodeAt(i + 1) === 10) {
          i += 2;
        } else {
          i += 1;
        }
        lineStart = i;
      } else {
        i += 1;
      }
    }

    if (lineStart > 0) {
      buffer = buffer.slice(lineStart);
    }

    if (flush && buffer.length > 0) {
      processLine(buffer);
      buffer = '';
    }

    if (buffer.length > MAX_SSE_BUFFER_CHARS) {
      throw createRemoteMcpError('MCP SSE 响应行超过大小限制。', 'MCP_FRAME_TOO_LARGE', 502);
    }
  };

  return {
    /**
     * Feed a raw UTF-8 byte chunk into the parser.
     * @param {Uint8Array} chunk
     */
    push(chunk) {
      const decoded = decoder.decode(chunk, { stream: true });
      if (decoded) {
        buffer += decoded;
        drainBuffer(false);
      }
    },
    /**
     * Flush decoder and buffered lines at stream EOF.
     */
    end() {
      const tail = decoder.decode();
      if (tail) {
        buffer += tail;
      }
      drainBuffer(true);
    }
  };
}

/**
 * Create a composite AbortSignal that aborts when any provided signal aborts.
 * @param {Array<AbortSignal | undefined | null>} signals
 * @returns {{ signal: AbortSignal, cleanup: () => void }}
 */
function combineAbortSignals(signals) {
  const controller = new AbortController();
  /** @type {Array<{ signal: AbortSignal, handler: () => void }>} */
  const listeners = [];

  const cleanup = () => {
    for (const item of listeners) {
      item.signal.removeEventListener('abort', item.handler);
    }
    listeners.length = 0;
  };

  for (const sig of signals) {
    if (!sig) continue;
    if (sig.aborted) {
      controller.abort(sig.reason);
      return { signal: controller.signal, cleanup };
    }
    const handler = () => {
      cleanup();
      controller.abort(sig.reason);
    };
    sig.addEventListener('abort', handler, { once: true });
    listeners.push({ signal: sig, handler });
  }

  return { signal: controller.signal, cleanup };
}

/**
 * Extract JSON-RPC messages from a parsed JSON body (single object or batch array).
 * @param {any} parsed
 * @returns {Array<Record<string, any>>}
 */
function toMessageArray(parsed) {
  if (Array.isArray(parsed)) {
    return parsed.filter((item) => item && typeof item === 'object' && !Array.isArray(item));
  }
  if (parsed && typeof parsed === 'object') {
    return [parsed];
  }
  return [];
}

/**
 * Zero-dependency remote MCP client (`2024-11-05`) supporting Streamable HTTP and legacy HTTP+SSE.
 */
export class RemoteMcpClient {
  /**
   * @param {Object} options
   * @param {string} options.url
   * @param {'http' | 'sse'} [options.transport]
   * @param {Record<string, string>} [options.headers]
   * @param {number} [options.requestTimeoutMs]
   * @param {{ name: string, version: string, title?: string }} [options.clientInfo]
   * @param {(error: Error | null) => void} [options.onClose]
   */
  constructor({
    url,
    transport = 'http',
    headers = {},
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    clientInfo,
    onClose
  } = {}) {
    const normalizedTransport = String(transport ?? 'http').trim().toLowerCase();
    if (normalizedTransport !== 'http' && normalizedTransport !== 'sse') {
      throw createRemoteMcpError(
        `不支持的 MCP 传输类型 "${normalizedTransport}"，仅支持 "http" 或 "sse"。`,
        'INVALID_MCP_TRANSPORT',
        400
      );
    }

    this.url = typeof url === 'string' ? url : String(url ?? '');
    this.transport = normalizedTransport;
    this.headers = normalizeHeaders(headers);
    this.requestTimeoutMs = Number.isFinite(Number(requestTimeoutMs)) && Number(requestTimeoutMs) > 0
      ? Math.floor(Number(requestTimeoutMs))
      : DEFAULT_REQUEST_TIMEOUT_MS;
    this.clientInfo = normalizeClientInfo(clientInfo);
    /** @type {((error: Error | null) => void) | null} */
    this.onClose = typeof onClose === 'function' ? onClose : null;

    /** @type {string | null} */
    this.sessionId = null;
    this.serverInfo = null;
    this.serverCapabilities = null;

    /** @type {string | null} */
    this._endpointUrl = null;
    /** @type {string | null} */
    this._endpointOrigin = null;
    /** @type {string | null} */
    this._messageEndpoint = null;
    this._nextId = 1;
    this._connectStarted = false;
    this._connecting = false;
    this._connected = false;
    this._initialized = false;
    this._closed = false;
    this._closeNotified = false;

    this._closeController = new AbortController();
    /** @type {AbortController | null} */
    this._sseController = null;
    /** @type {Promise<void> | null} */
    this._sseTask = null;
    /** @type {Promise<void> | null} */
    this._closePromise = null;
    /** @type {((err: Error) => void) | null} */
    this._rejectEndpointWait = null;

    /** @type {Map<number | string, { resolve: (val: any) => void, reject: (err: Error) => void, cleanup: () => void }>} */
    this._pending = new Map();
  }

  /**
   * Collect configured header values (plus extracted auth tokens) for secret redaction.
   * @returns {string[]}
   */
  _getHeaderSecrets() {
    /** @type {string[]} */
    const secrets = [];
    for (const [key, value] of Object.entries(this.headers)) {
      if (typeof value !== 'string') continue;
      if (NON_SECRET_HEADER_NAMES.has(key.toLowerCase())) continue;
      const trimmed = value.trim();
      if (trimmed.length >= 4) {
        secrets.push(trimmed);
        const authMatch = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(trimmed);
        if (authMatch && authMatch[1].trim().length >= 4) {
          secrets.push(authMatch[1].trim());
        }
      }
    }
    return secrets;
  }

  /**
   * Redact secrets using both common patterns and configured header values.
   * @param {unknown} text
   * @returns {string}
   */
  _redact(text) {
    return redactSecrets(text, this._getHeaderSecrets());
  }

  /**
   * Create an error redacted with configured header values.
   * @param {string} message
   * @param {string} [code]
   * @param {number} [statusCode]
   */
  _createError(message, code = 'MCP_REMOTE_ERROR', statusCode = 500) {
    return createRemoteMcpError(message, code, statusCode, this._getHeaderSecrets());
  }

  /**
   * Capture `Mcp-Session-Id` from a successful HTTP response if valid.
   * @param {Response} response
   */
  _captureSessionId(response) {
    if (!response.ok) return;
    const rawSessionId = response.headers.get('mcp-session-id');
    if (typeof rawSessionId === 'string') {
      const trimmed = rawSessionId.trim();
      if (trimmed && !CONTROL_CHAR_RE.test(trimmed)) {
        this.sessionId = trimmed;
      }
    }
  }

  /**
   * Build headers including `Mcp-Session-Id` when tracked.
   * @param {Record<string, string | null | undefined>} overrides
   * @returns {Record<string, string>}
   */
  _buildHeaders(overrides = {}) {
    const withSession = this.sessionId
      ? { 'Mcp-Session-Id': this.sessionId, ...overrides }
      : { ...overrides };
    return buildRequestHeaders(this.headers, withSession);
  }

  /**
   * Resolve effective timeout in milliseconds for an operation.
   * @param {number | undefined} timeoutMs
   * @returns {number}
   */
  _resolveTimeout(timeoutMs) {
    return Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.floor(Number(timeoutMs))
      : this.requestTimeoutMs;
  }

  /**
   * Reject all pending requests, close active state, and notify `onClose` once on unexpected disconnect.
   * @param {Error} error
   * @param {boolean} [unexpected]
   */
  _failAllPending(error, unexpected = true) {
    const redactedError = error instanceof Error
      ? (error.message = this._redact(error.message), error)
      : this._createError(String(error), 'MCP_DISCONNECTED', 503);

    const wasConnected = this._connected;
    this._closed = true;
    this._connected = false;

    if (this._rejectEndpointWait) {
      const rejectEndpoint = this._rejectEndpointWait;
      this._rejectEndpointWait = null;
      rejectEndpoint(redactedError);
    }

    const entries = [...this._pending.values()];
    this._pending.clear();
    for (const entry of entries) {
      entry.cleanup();
      entry.reject(redactedError);
    }

    if (unexpected && wasConnected && !this._closeNotified && typeof this.onClose === 'function') {
      this._closeNotified = true;
      try {
        this.onClose(redactedError);
      } catch {
        // Ignore observer errors.
      }
    }
  }

  /**
   * Handle a single parsed JSON-RPC message (response or server-initiated request).
   * @param {Record<string, any>} message
   */
  _handleRpcMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;

    const hasId = Object.hasOwn(message, 'id') && message.id !== null && message.id !== undefined;
    const isResponse = hasId && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'));

    if (isResponse) {
      const pending = this._pending.get(message.id);
      if (!pending) return;
      this._pending.delete(message.id);
      pending.cleanup();

      if (Object.hasOwn(message, 'error') && message.error) {
        pending.reject(createJsonRpcError(message.error, this._getHeaderSecrets()));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    // Respond gracefully to server-initiated ping/unknown requests on legacy SSE transport.
    if (this.transport === 'sse' && this._messageEndpoint && hasId && typeof message.method === 'string') {
      const reply = message.method === 'ping'
        ? { jsonrpc: '2.0', id: message.id, result: {} }
        : {
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `Method not found: ${message.method}` }
        };
      assertSafeRemoteMcpUrl(this._messageEndpoint)
        .then((safeEndpoint) => fetch(safeEndpoint, {
          method: 'POST',
          headers: this._buildHeaders({
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream'
          }),
          body: JSON.stringify(reply),
          redirect: 'manual',
          signal: this._closeController.signal
        }))
        .then((res) => cancelResponseBody(res))
        .catch(() => {});
    }
  }

  /**
   * Open the legacy SSE stream, validate the emitted same-origin `endpoint` event,
   * and start consuming incoming JSON-RPC events in the background.
   * @param {string} validatedUrl
   * @param {number} timeoutMs
   * @param {AbortSignal | undefined} signal
   */
  async _openSseTransport(validatedUrl, timeoutMs, signal) {
    const sseController = new AbortController();
    this._sseController = sseController;

    const connectAttempt = combineAbortSignals([
      this._closeController.signal,
      sseController.signal,
      signal
    ]);

    let connectTimer = null;
    let timedOut = false;
    /** @type {() => void} */
    let clearConnectGuard = () => {};

    const setupConnectGuard = (onReject) => {
      const onCallerAbort = () => {
        onReject(signal?.reason || new DOMException('MCP SSE connection aborted', 'AbortError'));
      };
      const onCloseAbort = () => {
        onReject(createRemoteMcpError('MCP 连接已关闭。', 'MCP_DISCONNECTED', 503));
      };
      connectTimer = setTimeout(() => {
        timedOut = true;
        sseController.abort();
        onReject(createRemoteMcpError(`MCP SSE 连接超时 (${timeoutMs}ms)。`, 'MCP_TIMEOUT', 504));
      }, timeoutMs);
      connectTimer.unref?.();

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onCallerAbort, { once: true });
      }
      this._closeController.signal.addEventListener('abort', onCloseAbort, { once: true });

      clearConnectGuard = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onCallerAbort);
        }
        this._closeController.signal.removeEventListener('abort', onCloseAbort);
      };
    };

    let response;
    try {
      let rejectWait;
      const guardPromise = new Promise((_, reject) => {
        rejectWait = reject;
      });
      setupConnectGuard(rejectWait);

      response = await Promise.race([
        fetch(validatedUrl, {
          method: 'GET',
          headers: this._buildHeaders({
            Accept: 'text/event-stream',
            'Cache-Control': 'no-cache'
          }),
          redirect: 'manual',
          signal: connectAttempt.signal
        }),
        guardPromise
      ]);
      connectAttempt.cleanup();
    } catch (error) {
      connectAttempt.cleanup();
      clearConnectGuard();
      if (timedOut) {
        throw this._createError(`MCP SSE 连接超时 (${timeoutMs}ms)。`, 'MCP_TIMEOUT', 504);
      }
      if (signal?.aborted) {
        throw signal.reason || new DOMException('MCP SSE connection aborted', 'AbortError');
      }
      if (this._closed) {
        throw this._createError('MCP 连接已关闭。', 'MCP_DISCONNECTED', 503);
      }
      throw this._createError(
        `无法连接到 MCP SSE 服务器: ${error?.message || error}`,
        'MCP_CONNECT_ERROR',
        502
      );
    }

    if (signal?.aborted || this._closed) {
      clearConnectGuard();
      response.body?.cancel?.().catch(() => {});
      if (signal?.aborted) {
        throw signal.reason || new DOMException('MCP SSE connection aborted', 'AbortError');
      }
      throw this._createError('MCP 连接已关闭。', 'MCP_DISCONNECTED', 503);
    }

    if (isRedirectResponse(response)) {
      clearConnectGuard();
      await cancelResponseBody(response);
      throw this._createError(
        `出于安全策略，已拒绝 MCP SSE 重定向 (HTTP ${response.status})。`,
        'MCP_REDIRECT_BLOCKED',
        response.status >= 300 && response.status < 400 ? response.status : 502
      );
    }

    if (!response.ok) {
      clearConnectGuard();
      const snippet = await readErrorBodySnippet(response, this._getHeaderSecrets());
      const detail = snippet ? `: ${snippet}` : '';
      throw this._createError(
        `MCP SSE 连接失败 (HTTP ${response.status})${detail}`,
        'MCP_HTTP_ERROR',
        response.status
      );
    }

    this._captureSessionId(response);

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('text/event-stream') || !response.body) {
      clearConnectGuard();
      await cancelResponseBody(response);
      throw createRemoteMcpError(
        `MCP SSE 端点返回了无效的 Content-Type: "${contentType || 'unknown'}"。`,
        'MCP_INVALID_RESPONSE',
        502
      );
    }

    const endpointPromise = new Promise((resolve, reject) => {
      let settled = false;
      const resolveEndpoint = (endpointUrl) => {
        if (settled) return;
        settled = true;
        this._rejectEndpointWait = null;
        clearConnectGuard();
        resolve(endpointUrl);
      };
      const rejectEndpoint = (err) => {
        if (settled) return;
        settled = true;
        this._rejectEndpointWait = null;
        clearConnectGuard();
        reject(err);
      };

      this._rejectEndpointWait = rejectEndpoint;

      if (signal?.aborted) {
        rejectEndpoint(signal.reason || new DOMException('MCP SSE connection aborted', 'AbortError'));
        return;
      }

      if (connectTimer) {
        clearTimeout(connectTimer);
      }
      connectTimer = setTimeout(() => {
        timedOut = true;
        sseController.abort();
        rejectEndpoint(createRemoteMcpError(`等待 MCP SSE endpoint 事件超时 (${timeoutMs}ms)。`, 'MCP_TIMEOUT', 504));
      }, timeoutMs);
      connectTimer.unref?.();

      const onCallerAbort = () => {
        sseController.abort();
        rejectEndpoint(signal?.reason || new DOMException('MCP SSE connection aborted', 'AbortError'));
      };
      const onCloseAbort = () => {
        rejectEndpoint(createRemoteMcpError('MCP 连接已关闭。', 'MCP_DISCONNECTED', 503));
      };
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onCallerAbort, { once: true });
      }
      this._closeController.signal.addEventListener('abort', onCloseAbort, { once: true });

      const prevClear = clearConnectGuard;
      clearConnectGuard = () => {
        prevClear();
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onCallerAbort);
        }
        this._closeController.signal.removeEventListener('abort', onCloseAbort);
      };

      const reader = response.body.getReader();
      const parser = createSseParser(({ event, data }) => {
        if (event === 'endpoint') {
          if (this._messageEndpoint) return;
          try {
            const rawEndpoint = data.trim();
            if (!rawEndpoint) {
              throw createRemoteMcpError('MCP SSE endpoint 事件为空。', 'MCP_INVALID_ENDPOINT', 502);
            }
            const resolved = new URL(rawEndpoint, validatedUrl).toString();
            const safeEndpoint = validateRemoteMcpUrl(resolved);
            if (new URL(safeEndpoint).origin !== this._endpointOrigin) {
              throw createRemoteMcpError(
                'MCP SSE endpoint 事件必须与主连接同源。',
                'MCP_INVALID_ENDPOINT',
                502
              );
            }
            this._messageEndpoint = safeEndpoint;
            resolveEndpoint(safeEndpoint);
          } catch (err) {
            sseController.abort();
            rejectEndpoint(
              err instanceof Error
                ? (err.message = this._redact(err.message), err)
                : this._createError(String(err), 'MCP_INVALID_ENDPOINT', 502)
            );
          }
          return;
        }

        if (event !== 'message') return;
        const text = data.trim();
        if (!text) return;

        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          // Ignore non-JSON SSE keepalive/banner messages.
          return;
        }

        for (const msg of toMessageArray(parsed)) {
          this._handleRpcMessage(msg);
        }
      });

      const onSseAbort = () => {
        reader.cancel().catch(() => {});
      };
      sseController.signal.addEventListener('abort', onSseAbort, { once: true });

      this._sseTask = (async () => {
        let disconnectError = null;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
              parser.push(value);
            }
          }
          parser.end();
        } catch (err) {
          if (!this._closed && !sseController.signal.aborted && !isAbortError(err)) {
            disconnectError = createRemoteMcpError(
              `MCP SSE 流异常中断: ${err?.message || err}`,
              'MCP_SSE_CLOSED',
              502
            );
          }
        } finally {
          sseController.signal.removeEventListener('abort', onSseAbort);
          reader.cancel().catch(() => {});
        }

        if (!this._closed && !sseController.signal.aborted) {
          const finalErr = disconnectError || createRemoteMcpError('MCP SSE 连接已断开。', 'MCP_SSE_CLOSED', 502);
          if (!settled) {
            rejectEndpoint(finalErr);
          }
          this._failAllPending(finalErr, true);
        } else if (!settled && !this._closed && timedOut) {
          rejectEndpoint(createRemoteMcpError(`等待 MCP SSE endpoint 事件超时 (${timeoutMs}ms)。`, 'MCP_TIMEOUT', 504));
        }
      })();
    });

    await endpointPromise;
  }

  /**
   * Read an SSE response body for a single Streamable HTTP request until the matching JSON-RPC
   * response `id` is received.
   * @param {Response} response
   * @param {number | string} requestId
   * @param {AbortSignal} signal
   * @returns {Promise<any>}
   */
  async _readSseResponseForId(response, requestId, signal) {
    if (!response.body) {
      throw createRemoteMcpError('MCP SSE 响应体为空。', 'MCP_INVALID_RESPONSE', 502);
    }

    const reader = response.body.getReader();
    const onAbort = () => {
      reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });

    let found = false;
    let matchedMessage = null;

    const parser = createSseParser(({ event, data }) => {
      if (found || (event !== 'message' && event !== '')) return;
      const text = data.trim();
      if (!text) return;

      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }

      for (const msg of toMessageArray(parsed)) {
        const hasId = Object.hasOwn(msg, 'id') && msg.id === requestId;
        const isResponse = hasId && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'));
        if (isResponse) {
          found = true;
          matchedMessage = msg;
          return;
        }
      }
    });

    try {
      while (!found) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          parser.push(value);
        }
      }
      if (!found) {
        parser.end();
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      await reader.cancel().catch(() => {});
    }

    if (!found || !matchedMessage) {
      throw createRemoteMcpError(
        `MCP SSE 响应未包含匹配的 JSON-RPC id=${requestId}。`,
        'MCP_INVALID_RESPONSE',
        502
      );
    }

    if (Object.hasOwn(matchedMessage, 'error') && matchedMessage.error) {
      throw createJsonRpcError(matchedMessage.error, this._getHeaderSecrets());
    }
    return matchedMessage.result;
  }

  /**
   * Perform a Streamable HTTP JSON-RPC POST request and return its response result.
   * @param {Record<string, any>} payload
   * @param {AbortSignal} signal
   * @returns {Promise<any>}
   */
  async _postStreamableHttpRequest(payload, signal) {
    const endpoint = this._endpointUrl;
    if (!endpoint) {
      throw this._createError('MCP 客户端未连接。', 'MCP_DISCONNECTED', 503);
    }

    const safeEndpoint = await assertSafeRemoteMcpUrl(endpoint);
    const response = await fetch(safeEndpoint, {
      method: 'POST',
      headers: this._buildHeaders({
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      }),
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal
    });

    if (isRedirectResponse(response)) {
      await cancelResponseBody(response);
      throw this._createError(
        `出于安全策略，已拒绝 MCP HTTP 重定向 (HTTP ${response.status})。`,
        'MCP_REDIRECT_BLOCKED',
        response.status >= 300 && response.status < 400 ? response.status : 502
      );
    }

    if (!response.ok) {
      const snippet = await readErrorBodySnippet(response, this._getHeaderSecrets());
      const detail = snippet ? `: ${snippet}` : '';
      const err = this._createError(
        `MCP HTTP 请求失败 (HTTP ${response.status})${detail}`,
        'MCP_HTTP_ERROR',
        response.status
      );
      if (response.status === 404 && this.sessionId && this._connected) {
        this._failAllPending(err, true);
      }
      throw err;
    }

    this._captureSessionId(response);

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      return this._readSseResponseForId(response, payload.id, signal);
    }

    if (response.status === 202 || response.status === 204) {
      await cancelResponseBody(response);
      throw createRemoteMcpError(
        `MCP 服务器返回 HTTP ${response.status}，未包含 JSON-RPC 响应。`,
        'MCP_INVALID_RESPONSE',
        502
      );
    }

    const text = await response.text();
    if (!text.trim()) {
      throw createRemoteMcpError('MCP HTTP 响应体为空。', 'MCP_INVALID_RESPONSE', 502);
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw createRemoteMcpError('MCP HTTP 响应不是有效的 JSON。', 'MCP_INVALID_RESPONSE', 502);
    }

    const messages = toMessageArray(parsed);
    const matched = messages.find(
      (msg) => Object.hasOwn(msg, 'id')
        && msg.id === payload.id
        && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))
    );

    if (!matched) {
      throw createRemoteMcpError(
        `MCP HTTP 响应未包含匹配的 JSON-RPC id=${payload.id}。`,
        'MCP_INVALID_RESPONSE',
        502
      );
    }

    if (Object.hasOwn(matched, 'error') && matched.error) {
      throw createJsonRpcError(matched.error, this._getHeaderSecrets());
    }
    return matched.result;
  }

  /**
   * Validate URL, establish transport (Streamable HTTP or legacy SSE), and execute the
   * MCP handshake (`initialize` -> `notifications/initialized`).
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async connect({ timeoutMs, signal } = {}) {
    if (this._connectStarted) {
      throw createRemoteMcpError('MCP 客户端已启动。', 'MCP_ALREADY_CONNECTED', 409);
    }
    if (signal?.aborted) {
      throw signal.reason || new DOMException('MCP connection aborted', 'AbortError');
    }

    this._connectStarted = true;
    this._connecting = true;
    this._closed = false;

    const effectiveTimeout = this._resolveTimeout(timeoutMs);

    try {
      const validatedUrl = await assertSafeRemoteMcpUrl(this.url);
      this._endpointUrl = validatedUrl;
      this._endpointOrigin = new URL(validatedUrl).origin;

      if (this.transport === 'sse') {
        await this._openSseTransport(validatedUrl, effectiveTimeout, signal);
      }

      const initResult = await this.request(
        'initialize',
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: this.clientInfo
        },
        { timeoutMs: effectiveTimeout, signal }
      );

      if (!initResult || typeof initResult !== 'object') {
        throw this._createError('MCP initialize 响应格式无效。', 'MCP_INVALID_RESPONSE', 502);
      }

      this.serverInfo = initResult.serverInfo ?? null;
      this.serverCapabilities = initResult.capabilities ?? null;

      await this.notify('notifications/initialized', undefined, { timeoutMs: effectiveTimeout, signal });

      this._initialized = true;
      this._connected = true;
      return initResult;
    } catch (error) {
      await this.close();
      if (isAbortError(error)) {
        throw error;
      }
      if (error instanceof Error) {
        error.message = this._redact(error.message);
        throw error;
      }
      throw this._createError(String(error), 'MCP_CONNECT_ERROR', 502);
    } finally {
      this._connecting = false;
    }
  }

  /**
   * Send a JSON-RPC 2.0 notification (no `id`).
   * @param {string} method
   * @param {any} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async notify(method, params, { timeoutMs, signal } = {}) {
    if (this._closed || (!this._connected && !this._connecting)) {
      throw createRemoteMcpError('MCP 客户端未连接。', 'MCP_DISCONNECTED', 503);
    }

    const endpoint = this.transport === 'sse' ? this._messageEndpoint : this._endpointUrl;
    if (!endpoint) {
      throw createRemoteMcpError('MCP 通知端点未就绪。', 'MCP_DISCONNECTED', 503);
    }

    /** @type {Record<string, any>} */
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;

    const effectiveTimeout = this._resolveTimeout(timeoutMs);
    const localController = new AbortController();
    const combined = combineAbortSignals([
      this._closeController.signal,
      localController.signal,
      signal
    ]);
    const timer = setTimeout(() => {
      localController.abort();
    }, effectiveTimeout);
    timer.unref?.();

    try {
      const safeEndpoint = await assertSafeRemoteMcpUrl(endpoint);
      const response = await fetch(safeEndpoint, {
        method: 'POST',
        headers: this._buildHeaders({
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        }),
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: combined.signal
      });

      if (isRedirectResponse(response)) {
        await cancelResponseBody(response);
        throw this._createError(
          `出于安全策略，已拒绝 MCP 通知重定向 (${method}, HTTP ${response.status})。`,
          'MCP_REDIRECT_BLOCKED',
          response.status >= 300 && response.status < 400 ? response.status : 502
        );
      }

      if (!response.ok) {
        const snippet = await readErrorBodySnippet(response, this._getHeaderSecrets());
        const detail = snippet ? `: ${snippet}` : '';
        throw this._createError(
          `MCP 通知发送失败 (${method}, HTTP ${response.status})${detail}`,
          'MCP_HTTP_ERROR',
          response.status
        );
      }

      this._captureSessionId(response);
      await cancelResponseBody(response);
    } catch (error) {
      if (localController.signal.aborted && !signal?.aborted && !this._closed) {
        throw this._createError(
          `MCP 通知超时 (${method}, ${effectiveTimeout}ms)。`,
          'MCP_TIMEOUT',
          504
        );
      }
      if (signal?.aborted) {
        throw signal.reason || new DOMException(`MCP notification aborted: ${method}`, 'AbortError');
      }
      if (error instanceof Error) {
        error.message = this._redact(error.message);
        throw error;
      }
      throw this._createError(String(error), 'MCP_NOTIFY_ERROR', 502);
    } finally {
      clearTimeout(timer);
      combined.cleanup();
    }
  }

  /**
   * Send a JSON-RPC 2.0 request and wait for its matching response with timeout & abort handling.
   * @param {string} method
   * @param {any} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<any>}
   */
  request(method, params, { timeoutMs, signal } = {}) {
    if (this._closed || (!this._connected && !this._connecting)) {
      return Promise.reject(createRemoteMcpError('MCP 客户端未连接。', 'MCP_DISCONNECTED', 503));
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason || new DOMException(`MCP request aborted: ${method}`, 'AbortError'));
    }

    const effectiveTimeout = this._resolveTimeout(timeoutMs);
    const id = this._nextId;
    this._nextId += 1;

    /** @type {Record<string, any>} */
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;

    return new Promise((resolve, reject) => {
      let settled = false;
      const localController = new AbortController();
      const combined = combineAbortSignals([
        this._closeController.signal,
        localController.signal,
        signal
      ]);

      const onAbort = () => {
        if (settled) return;
        settled = true;
        this._pending.delete(id);
        cleanup();
        localController.abort();
        reject(signal?.reason || new DOMException(`MCP request aborted: ${method}`, 'AbortError'));
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this._pending.delete(id);
        cleanup();
        localController.abort();
        reject(createRemoteMcpError(`MCP 请求超时 (${method}, ${effectiveTimeout}ms)。`, 'MCP_TIMEOUT', 504));
      }, effectiveTimeout);
      timer.unref?.();

      const cleanup = () => {
        clearTimeout(timer);
        combined.cleanup();
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const settleResolve = (value) => {
        if (settled) return;
        settled = true;
        this._pending.delete(id);
        cleanup();
        resolve(value);
      };

      const settleReject = (err) => {
        if (settled) return;
        settled = true;
        this._pending.delete(id);
        cleanup();
        if (isAbortError(err)) {
          reject(err);
          return;
        }
        if (err instanceof Error) {
          err.message = this._redact(err.message);
          reject(err);
          return;
        }
        reject(this._createError(String(err), 'MCP_REQUEST_ERROR', 502));
      };

      this._pending.set(id, {
        resolve: settleResolve,
        reject: settleReject,
        cleanup
      });

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (this.transport === 'http') {
        this._postStreamableHttpRequest(payload, combined.signal).then(
          (result) => settleResolve(result),
          (err) => {
            if (settled) return;
            if (this._closed) {
              settleReject(createRemoteMcpError('MCP 连接已关闭。', 'MCP_DISCONNECTED', 503));
              return;
            }
            settleReject(err);
          }
        );
        return;
      }

      // Legacy SSE transport: POST to emitted message endpoint and resolve via SSE stream by `id`.
      const messageEndpoint = this._messageEndpoint;
      if (!messageEndpoint) {
        settleReject(createRemoteMcpError('MCP SSE 消息端点尚未就绪。', 'MCP_DISCONNECTED', 503));
        return;
      }

      assertSafeRemoteMcpUrl(messageEndpoint)
        .then((safeEndpoint) => {
          if (settled) return null;
          return fetch(safeEndpoint, {
            method: 'POST',
            headers: this._buildHeaders({
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream'
            }),
            body: JSON.stringify(payload),
            redirect: 'manual',
            signal: combined.signal
          });
        })
        .then(async (response) => {
          if (!response || settled) {
            if (response) await cancelResponseBody(response);
            return;
          }

          if (isRedirectResponse(response)) {
            await cancelResponseBody(response);
            settleReject(this._createError(
              `出于安全策略，已拒绝 MCP SSE POST 重定向 (HTTP ${response.status})。`,
              'MCP_REDIRECT_BLOCKED',
              response.status >= 300 && response.status < 400 ? response.status : 502
            ));
            return;
          }

          if (!response.ok) {
            const snippet = await readErrorBodySnippet(response, this._getHeaderSecrets());
            const detail = snippet ? `: ${snippet}` : '';
            settleReject(this._createError(
              `MCP SSE POST 请求失败 (HTTP ${response.status})${detail}`,
              'MCP_HTTP_ERROR',
              response.status
            ));
            return;
          }

          this._captureSessionId(response);

          const contentType = (response.headers.get('content-type') || '').toLowerCase();
          if (contentType.includes('application/json')) {
            const text = await response.text();
            if (settled || !text.trim()) return;
            try {
              const parsed = JSON.parse(text);
              for (const msg of toMessageArray(parsed)) {
                this._handleRpcMessage(msg);
              }
            } catch {
              // Ignore non-JSON body when awaiting SSE response.
            }
            return;
          }

          await cancelResponseBody(response);
        })
        .catch((err) => {
          if (settled) return;
          if (this._closed) {
            settleReject(this._createError('MCP 连接已关闭。', 'MCP_DISCONNECTED', 503));
            return;
          }
          if (err?.code === 'BLOCKED_MCP_HOST' || err?.code === 'INVALID_MCP_URL') {
            settleReject(err);
            return;
          }
          settleReject(this._createError(
            `MCP SSE POST 失败 (${method}): ${err?.message || err}`,
            'MCP_POST_ERROR',
            502
          ));
        });
    });
  }

  /**
   * Discover tools via paginated MCP `tools/list` (capped at 10 pages / 500 tools).
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   * @returns {Promise<Array<{ name: string, description: string, inputSchema: Record<string, any> }>>}
   */
  async listTools({ timeoutMs, signal } = {}) {
    /** @type {Array<{ name: string, description: string, inputSchema: Record<string, any> }>} */
    const discovered = [];
    /** @type {Set<string>} */
    const seenNames = new Set();
    /** @type {Set<string>} */
    const seenCursors = new Set();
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

      const nextCursor = typeof result?.nextCursor === 'string' && result.nextCursor
        ? result.nextCursor
        : '';
      if (!nextCursor || nextCursor === cursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return discovered;
  }

  /**
   * Invoke a remote MCP tool via `tools/call` with timeout and abort support.
   * @param {string} name
   * @param {Record<string, any>} [args]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async callTool(name, args = {}, { timeoutMs, signal } = {}) {
    const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    return this.request('tools/call', { name, arguments: safeArgs }, { timeoutMs, signal });
  }

  /**
   * Best-effort DELETE session, abort SSE stream, and reject all pending promises cleanly (idempotent).
   * @returns {Promise<void>}
   */
  close() {
    if (this._closePromise) return this._closePromise;

    const sessionId = this.sessionId;
    const deleteUrl = this._endpointUrl;
    this.sessionId = null;
    this._closeNotified = true;
    this._failAllPending(createRemoteMcpError('MCP 连接已关闭。', 'MCP_DISCONNECTED', 503), false);
    this._closeController.abort();
    this._sseController?.abort();

    this._closePromise = (async () => {
      if (sessionId && deleteUrl) {
        const delController = new AbortController();
        const delTimer = setTimeout(() => {
          delController.abort();
        }, DELETE_TIMEOUT_MS);
        delTimer.unref?.();
        try {
          const response = await fetch(deleteUrl, {
            method: 'DELETE',
            headers: buildRequestHeaders(this.headers, { 'Mcp-Session-Id': sessionId }),
            redirect: 'manual',
            signal: delController.signal
          });
          await cancelResponseBody(response);
        } catch {
          // Best-effort session teardown.
        } finally {
          clearTimeout(delTimer);
        }
      }

      if (this._sseTask) {
        let waitTimer;
        try {
          await Promise.race([
            this._sseTask.catch(() => {}),
            new Promise((resolve) => {
              waitTimer = setTimeout(resolve, CLOSE_WAIT_TIMEOUT_MS);
              waitTimer.unref?.();
            })
          ]);
        } finally {
          clearTimeout(waitTimer);
        }
      }
    })();

    return this._closePromise;
  }
}
