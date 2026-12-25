// Zero-extra-dependency Chrome DevTools Protocol (CDP) browser control pack
// built on `playwright-core` so Q can attach to the user's running Chrome/Edge
// instance via either native `DevToolsActivePort` (`chrome://inspect/#remote-debugging`)
// or classic `--remote-debugging-port=9222`.
import { existsSync, readFileSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { mkdir } from 'node:fs/promises';
import { createConnection, isIP } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { saveUpload } from '../runtime/uploads.js';

export const DEFAULT_CDP_ENDPOINT = 'http://127.0.0.1:9222';

const PROBE_TIMEOUT_MS = 3_000;
const TCP_PROBE_TIMEOUT_MS = 400;
const CONNECT_TIMEOUT_MS = 8_000;
const WS_CONNECT_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 5_000;
const NAVIGATE_TIMEOUT_MS = 15_000;
const SCREENSHOT_TIMEOUT_MS = 10_000;

const MAX_SNAPSHOT_TEXT_BYTES = 12 * 1024;
const MAX_SNAPSHOT_ELEMENTS = 80;
const MAX_EVAL_RESULT_BYTES = 16 * 1024;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const VALID_WAIT_UNTIL = new Set(['load', 'domcontentloaded', 'networkidle', 'commit']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const SAFE_WS_PATH_RE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@/-]*$/;
const ACTIVE_PORT_WS_PATH_RE = /^\/devtools\/browser\/[A-Za-z0-9._-]+$/;
const AUTO_DETECTED_NOTE = '已检测到本机浏览器原生远程调试（DevToolsActivePort，直连 WebSocket 模式）。点击「连接」或调用 cdp_connect 时，浏览器可能会弹出「允许远程调试」确认框，点允许即可。';

const CDP_LAUNCH_HINTS = Object.freeze({
  inspectChrome: 'chrome://inspect/#remote-debugging',
  inspectEdge: 'edge://inspect/#remote-debugging',
  windowsChrome: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=9222 --user-data-dir="%TEMP%\\chrome-cdp"',
  windowsEdge: '"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --remote-debugging-port=9222 --user-data-dir="%TEMP%\\edge-cdp"',
  macChrome: 'open -a "Google Chrome" --args --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-cdp',
  linuxChrome: 'google-chrome --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-cdp'
});

/**
 * Format actionable instructions for enabling Chrome/Edge CDP remote debugging.
 * @returns {string}
 */
function formatLaunchHint() {
  return [
    'Option 1 (Recommended, no restart or custom address needed):',
    `  Open ${CDP_LAUNCH_HINTS.inspectChrome} (or ${CDP_LAUNCH_HINTS.inspectEdge}) and enable remote debugging. Q auto-discovers DevToolsActivePort and prompts the browser Allow dialog on connect.`,
    'Option 2 (Classic HTTP debugging port):',
    `  Chrome (Windows): ${CDP_LAUNCH_HINTS.windowsChrome}`,
    `  Edge   (Windows): ${CDP_LAUNCH_HINTS.windowsEdge}`,
    `  Chrome (macOS):   ${CDP_LAUNCH_HINTS.macChrome}`,
    `  Chrome (Linux):   ${CDP_LAUNCH_HINTS.linuxChrome}`
  ].join('\n');
}

/**
 * Normalize a hostname for security checks (lowercase, strip brackets and trailing dots).
 * @param {unknown} hostname
 * @returns {string}
 */
function normalizeHostname(hostname) {
  return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

/**
 * Parse a strict IPv4 address string into 4 numeric octets.
 * @param {string} addr
 * @returns {number[] | null}
 */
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

/**
 * Expand an IPv6 address (including IPv4-embedded forms) into 8 16-bit words.
 * @param {string} addr
 * @returns {number[] | null}
 */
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

/**
 * Return true if an IPv4 address is unspecified (0.0.0.0/8) or link-local/metadata (169.254.0.0/16).
 * @param {string} addr
 * @returns {boolean}
 */
function isUnsafeIpv4(addr) {
  const octets = parseIpv4Octets(addr);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

/**
 * Return true if an IPv6 address is unspecified, link-local, AWS IMDSv2, or embeds an unsafe IPv4 address.
 * @param {string} addr
 * @returns {boolean}
 */
function isUnsafeIpv6(addr) {
  const words = expandIpv6ToWords(addr);
  if (!words) return false;
  if (words.every((w) => w === 0)) return true; // ::
  if (words.slice(0, 7).every((w) => w === 0) && words[7] === 1) return false; // ::1 loopback is allowed here
  if ((words[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
  if (
    words[0] === 0xfd00
    && words[1] === 0x0ec2
    && words.slice(2, 7).every((w) => w === 0)
    && words[7] === 0x0254
  ) {
    return true; // fd00:ec2::254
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
    return isUnsafeIpv4(`${a}.${b}.${c}.${d}`);
  }
  return false;
}

/**
 * Return true if an IP literal targets link-local, metadata, or unspecified space.
 * @param {string} addr
 * @returns {boolean}
 */
function isUnsafeIp(addr) {
  const family = isIP(addr);
  if (family === 4) return isUnsafeIpv4(addr);
  if (family === 6) return isUnsafeIpv6(addr);
  return false;
}

/**
 * Return true if hostname is Google Cloud metadata service.
 * @param {string} host
 * @returns {boolean}
 */
function isMetadataHostname(host) {
  return host === 'metadata.google.internal' || host.endsWith('.metadata.google.internal');
}

/**
 * Extract the raw authority slice from a trimmed URL string.
 * @param {string} trimmed
 * @param {string} protocol
 * @returns {string}
 */
function extractRawAuthority(trimmed, protocol) {
  const afterScheme = trimmed.slice(protocol.length).replace(/^\/+/, '');
  const endIdx = afterScheme.search(/[/?#]/);
  return endIdx >= 0 ? afterScheme.slice(0, endIdx) : afterScheme;
}

/**
 * Validate a CDP endpoint URL.
 *
 * - For `http:` / `https:` (and bare `ws:` / `wss:` without a path), returns the normalized `http://` or `https://` origin.
 * - For `ws:` / `wss:` with a browser WebSocket path (e.g. `/devtools/browser/<id>`), preserves the `ws://` / `wss://` URL.
 * - Rejects control chars, backslashes, traversal, query/hash on WS paths, embedded credentials,
 *   `169.254.0.0/16`, `metadata.google.internal`, and unspecified/link-local IPs.
 * - Requires loopback host (`127.0.0.1`, `localhost`, `[::1]`) unless `allowNonLoopback === true`.
 *
 * @param {string} rawUrl
 * @param {{ allowNonLoopback?: boolean }} [options]
 * @returns {string}
 */
export function validateCdpEndpoint(rawUrl, { allowNonLoopback = false } = {}) {
  if (typeof rawUrl !== 'string') {
    throw new Error('CDP endpoint must be a non-empty URL string.');
  }
  if (CONTROL_CHAR_RE.test(rawUrl)) {
    throw new Error('CDP endpoint must not contain control characters.');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('CDP endpoint must be a non-empty URL string.');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid CDP endpoint URL: ${trimmed}`);
  }

  const isWsProtocol = parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
  let normalizedProtocol;
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    normalizedProtocol = parsed.protocol;
  } else if (parsed.protocol === 'ws:') {
    normalizedProtocol = 'http:';
  } else if (parsed.protocol === 'wss:') {
    normalizedProtocol = 'https:';
  } else {
    throw new Error(`CDP endpoint must use http, https, ws, or wss protocol (got ${parsed.protocol}).`);
  }

  const rawAuthority = extractRawAuthority(trimmed, parsed.protocol);
  if (rawAuthority.includes('\\')) {
    throw new Error('CDP endpoint must not contain backslashes in authority.');
  }
  if (parsed.username || parsed.password || rawAuthority.includes('@')) {
    throw new Error('CDP endpoint must not contain embedded credentials.');
  }

  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    throw new Error('CDP endpoint must include a valid hostname.');
  }
  if (isMetadataHostname(host) || isUnsafeIp(host)) {
    throw new Error('CDP endpoint must not target link-local, metadata, or unspecified addresses.');
  }
  if (!allowNonLoopback && !LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `CDP endpoint host "${host}" is not loopback. Use 127.0.0.1, localhost, or [::1], or explicitly set allowNonLoopback: true.`
    );
  }

  if (isWsProtocol && parsed.pathname && parsed.pathname !== '/') {
    const afterScheme = trimmed.slice(parsed.protocol.length).replace(/^\/+/, '');
    const pathStart = afterScheme.indexOf('/');
    const rawPathPart = pathStart >= 0 ? afterScheme.slice(pathStart).split(/[?#]/)[0] : '';
    if (parsed.search || parsed.hash) {
      throw new Error('CDP WebSocket endpoint must not include query parameters or hash fragments.');
    }
    if (
      rawPathPart.includes('\\')
      || rawPathPart.includes('..')
      || /%2e/i.test(rawPathPart)
      || parsed.pathname.includes('\\')
      || parsed.pathname.includes('..')
      || !SAFE_WS_PATH_RE.test(parsed.pathname)
    ) {
      throw new Error(`Invalid CDP WebSocket path: ${rawPathPart || parsed.pathname}`);
    }
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  }

  return `${normalizedProtocol}//${parsed.host}`;
}

/**
 * Return true if a validated CDP endpoint is a direct `ws://` / `wss://` WebSocket URL.
 * @param {string} endpoint
 * @returns {boolean}
 */
function isWsCdpEndpoint(endpoint) {
  return typeof endpoint === 'string' && /^wss?:\/\//i.test(endpoint);
}

/**
 * Parse a URL's effective port number and normalized hostname.
 * @param {string} endpoint
 * @returns {{ host: string, port: number } | null}
 */
function parseEndpointHostPort(endpoint) {
  try {
    const parsed = new URL(endpoint);
    const host = normalizeHostname(parsed.hostname);
    let port = parsed.port ? Number(parsed.port) : 0;
    if (!port) {
      port = (parsed.protocol === 'https:' || parsed.protocol === 'wss:') ? 443 : 80;
    }
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  } catch {
    return null;
  }
}

/**
 * Check whether a loopback TCP port is actively accepting connections.
 * @param {string} host
 * @param {number} port
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
function checkTcpPort(host, port, timeoutMs = TCP_PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/**
 * Parse a Chromium `DevToolsActivePort` file payload safely.
 * Returns null if the port or WebSocket browser path is malformed.
 * @param {string} rawText
 * @returns {{ port: number, wsPath: string, wsUrl: string } | null}
 */
export function parseDevToolsActivePort(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const lines = rawText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const portRaw = lines[0];
  if (!/^\d{1,5}$/.test(portRaw)) return null;
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const wsPath = lines[1];
  if (
    wsPath.length > 256
    || CONTROL_CHAR_RE.test(wsPath)
    || wsPath.includes('..')
    || !ACTIVE_PORT_WS_PATH_RE.test(wsPath)
  ) {
    return null;
  }
  const wsUrl = `ws://127.0.0.1:${port}${wsPath}`;
  try {
    return { port, wsPath, wsUrl: validateCdpEndpoint(wsUrl, { allowNonLoopback: false }) };
  } catch {
    return null;
  }
}

/**
 * Return standard platform-specific Chromium `DevToolsActivePort` file candidates.
 * @returns {Array<{ browser: string, filePath: string }>}
 */
export function getDefaultDevToolsActivePortCandidates() {
  const home = homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      { browser: 'Google Chrome', filePath: path.join(localAppData, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort') },
      { browser: 'Google Chrome Beta', filePath: path.join(localAppData, 'Google', 'Chrome Beta', 'User Data', 'DevToolsActivePort') },
      { browser: 'Google Chrome Canary', filePath: path.join(localAppData, 'Google', 'Chrome SxS', 'User Data', 'DevToolsActivePort') },
      { browser: 'Microsoft Edge', filePath: path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'DevToolsActivePort') },
      { browser: 'Chromium', filePath: path.join(localAppData, 'Chromium', 'User Data', 'DevToolsActivePort') },
      { browser: 'Brave', filePath: path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data', 'DevToolsActivePort') }
    ];
  }
  if (process.platform === 'darwin') {
    const appSupport = path.join(home, 'Library', 'Application Support');
    return [
      { browser: 'Google Chrome', filePath: path.join(appSupport, 'Google', 'Chrome', 'DevToolsActivePort') },
      { browser: 'Google Chrome Beta', filePath: path.join(appSupport, 'Google', 'Chrome Beta', 'DevToolsActivePort') },
      { browser: 'Google Chrome Canary', filePath: path.join(appSupport, 'Google', 'Chrome Canary', 'DevToolsActivePort') },
      { browser: 'Microsoft Edge', filePath: path.join(appSupport, 'Microsoft Edge', 'DevToolsActivePort') },
      { browser: 'Chromium', filePath: path.join(appSupport, 'Chromium', 'DevToolsActivePort') },
      { browser: 'Brave', filePath: path.join(appSupport, 'BraveSoftware', 'Brave-Browser', 'DevToolsActivePort') }
    ];
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [
    { browser: 'Google Chrome', filePath: path.join(configHome, 'google-chrome', 'DevToolsActivePort') },
    { browser: 'Google Chrome Beta', filePath: path.join(configHome, 'google-chrome-beta', 'DevToolsActivePort') },
    { browser: 'Google Chrome Canary', filePath: path.join(configHome, 'google-chrome-unstable', 'DevToolsActivePort') },
    { browser: 'Microsoft Edge', filePath: path.join(configHome, 'microsoft-edge', 'DevToolsActivePort') },
    { browser: 'Chromium', filePath: path.join(configHome, 'chromium', 'DevToolsActivePort') },
    { browser: 'Brave', filePath: path.join(configHome, 'BraveSoftware', 'Brave-Browser', 'DevToolsActivePort') }
  ];
}

/**
 * Auto-discover live local Chromium `DevToolsActivePort` WebSocket CDP endpoints.
 * Skips stale files whose loopback TCP port is no longer listening.
 * @param {{ candidates?: Array<{ browser: string, filePath: string }>, checkPort?: (host: string, port: number, timeoutMs?: number) => Promise<boolean> }} [options]
 * @returns {Promise<Array<{ browser: string, port: number, wsPath: string, wsUrl: string, endpoint: string, activePortFile: string, source: 'devtools-active-port' }>>}
 */
export async function discoverLocalCdpEndpoints({
  candidates = getDefaultDevToolsActivePortCandidates(),
  checkPort = checkTcpPort
} = {}) {
  /** @type {Array<{ browser: string, port: number, wsPath: string, wsUrl: string, endpoint: string, activePortFile: string, source: 'devtools-active-port' }>} */
  const found = [];
  const seen = new Set();

  for (const candidate of candidates) {
    if (!candidate?.filePath) continue;
    let raw = '';
    try {
      if (!existsSync(candidate.filePath)) continue;
      raw = readFileSync(candidate.filePath, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseDevToolsActivePort(raw);
    if (!parsed || seen.has(parsed.wsUrl)) continue;
    const alive = await checkPort('127.0.0.1', parsed.port, TCP_PROBE_TIMEOUT_MS).catch(() => false);
    if (!alive) continue;
    seen.add(parsed.wsUrl);
    found.push({
      browser: candidate.browser || 'Chromium',
      port: parsed.port,
      wsPath: parsed.wsPath,
      wsUrl: parsed.wsUrl,
      endpoint: parsed.wsUrl,
      activePortFile: candidate.filePath,
      source: 'devtools-active-port'
    });
  }

  return found;
}

/**
 * Validate a navigation target URL for `cdp_navigate`.
 * Allows `http:` and `https:` (including loopback dev servers), while rejecting
 * `file:`, `javascript:`, `data:`, control chars, backslashes in authority,
 * `169.254.0.0/16`, `metadata.google.internal`, and DNS records resolving to unsafe IPs.
 *
 * @param {string} rawUrl
 * @returns {Promise<string>}
 */
async function validateNavigateUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw new Error('URL must be a non-empty string.');
  }
  if (CONTROL_CHAR_RE.test(rawUrl)) {
    throw new Error('URL must not contain control characters.');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('URL must be a non-empty string.');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: ${trimmed}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Only http: and https: URLs are allowed (got ${parsed.protocol}).`);
  }

  const rawAuthority = extractRawAuthority(trimmed, parsed.protocol);
  if (rawAuthority.includes('\\')) {
    throw new Error('URL must not contain backslashes in authority.');
  }

  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    throw new Error('URL must include a valid hostname.');
  }
  if (isMetadataHostname(host) || isUnsafeIp(host)) {
    throw new Error('Navigation to link-local, metadata, or unspecified addresses is blocked.');
  }

  if (isIP(host) === 0 && !LOOPBACK_HOSTS.has(host)) {
    try {
      const addresses = await lookup(host, { all: true, verbatim: true });
      if (addresses.some((entry) => isUnsafeIp(entry.address))) {
        throw new Error('Navigation to link-local, metadata, or unspecified addresses is blocked.');
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('Navigation to link-local')) {
        throw err;
      }
      // Allow the browser to surface DNS/network/proxy errors directly.
    }
  }

  return parsed.toString();
}

/**
 * Slice a UTF-8 string so its encoded byte length does not exceed `maxBytes`.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string, bytes: number, truncated: boolean }}
 */
function capUtf8(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return { text, bytes: buf.length, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end).toString('utf8');
  return { text: sliced, bytes: Buffer.byteLength(sliced, 'utf8'), truncated: true };
}

/**
 * Safely serialize an arbitrary JS value to JSON text and cap it to `maxBytes` UTF-8 bytes.
 * @param {any} value
 * @param {number} maxBytes
 * @returns {{ text: string, bytes: number, truncated: boolean }}
 */
function stringifyCapped(value, maxBytes) {
  if (value === undefined) {
    return { text: 'undefined', bytes: 9, truncated: false };
  }
  const seen = new WeakSet();
  let raw;
  try {
    raw = JSON.stringify(value, (_key, item) => {
      if (typeof item === 'bigint') return `${item.toString()}n`;
      if (typeof item === 'function') return `[Function ${item.name || 'anonymous'}]`;
      if (typeof item === 'symbol') return item.toString();
      if (item instanceof Error) {
        return { name: item.name, message: item.message, stack: item.stack };
      }
      if (item && typeof item === 'object') {
        if (seen.has(item)) return '[Circular]';
        seen.add(item);
      }
      return item;
    }, 2);
  } catch {
    raw = String(value);
  }
  if (raw === undefined) {
    raw = String(value);
  }
  return capUtf8(raw, maxBytes);
}

/**
 * Clamp a numeric parameter into `[min, max]`, falling back to `fallback`.
 * @param {unknown} raw
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampNumber(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), min), max);
}

/**
 * Detect whether an error indicates a detached or unreachable CDP browser/page.
 * @param {unknown} err
 * @returns {boolean}
 */
function isDisconnectError(err) {
  const msg = String(err instanceof Error ? err.message : err || '');
  return /target page, context or browser has been closed|browser has been closed|disconnected|connection closed|econnrefused|session closed/i.test(msg);
}

/**
 * Return a clean error tool result object.
 * @param {string} message
 * @param {any} [details]
 * @returns {{ content: string, details: any, isError: true }}
 */
function toolError(message, details = null) {
  return { content: message, details, isError: true };
}

/**
 * Return a normalized success tool result object.
 * @param {string} content
 * @param {any} details
 * @returns {{ content: string, details: any, isError: false }}
 */
function toolOk(content, details) {
  return { content, details, isError: false };
}

/**
 * Create a lazy CDP browser connection manager backed by `playwright-core`.
 *
 * @param {{
 *   getConfig?: () => Record<string, any> | null | undefined,
 *   uploadsRoot?: string,
 *   discoverEndpoints?: () => Promise<Array<{ browser: string, port: number, wsPath: string, wsUrl: string, endpoint: string, activePortFile?: string, source: string }>>,
 *   connectOverCDP?: (endpoint: string, options?: Record<string, any>) => Promise<any>,
 *   checkPort?: (host: string, port: number, timeoutMs?: number) => Promise<boolean>
 * }} [options]
 */
export function createCdpManager({
  getConfig,
  uploadsRoot,
  discoverEndpoints = discoverLocalCdpEndpoints,
  connectOverCDP = (target, opts) => chromium.connectOverCDP(target, opts),
  checkPort = checkTcpPort
} = {}) {
  /** @type {import('playwright-core').Browser | null} */
  let browser = null;
  /** @type {string | null} */
  let connectedEndpoint = null;
  /** @type {string | null} */
  let browserVersion = null;
  let activeTabIndex = 0;
  /** @type {WeakMap<import('playwright-core').Page, string>} */
  const titleCache = new WeakMap();

  const readConfig = () => {
    try {
      return typeof getConfig === 'function' ? (getConfig() || {}) : {};
    } catch {
      return {};
    }
  };

  const resolveEndpointInput = (explicitEndpoint) => {
    if (typeof explicitEndpoint === 'string' && explicitEndpoint.trim()) {
      return explicitEndpoint.trim();
    }
    const cfg = readConfig();
    const configured = cfg.cdpEndpoint || cfg.endpoint || cfg.url || process.env.CDP_ENDPOINT;
    if (typeof configured === 'string' && configured.trim()) {
      return configured.trim();
    }
    return DEFAULT_CDP_ENDPOINT;
  };

  const isDefaultEndpointTarget = (explicitEndpoint, validatedOrigin) => {
    const hasExplicit = typeof explicitEndpoint === 'string' && explicitEndpoint.trim().length > 0;
    if (!hasExplicit) return validatedOrigin === DEFAULT_CDP_ENDPOINT;
    return validatedOrigin === DEFAULT_CDP_ENDPOINT;
  };

  const matchDiscoveredEndpoint = async (validatedOrigin, { allowAnyPort = false } = {}) => {
    const hp = parseEndpointHostPort(validatedOrigin);
    if (!hp || !LOOPBACK_HOSTS.has(hp.host)) return null;
    let discovered = [];
    try {
      discovered = await discoverEndpoints();
    } catch {
      discovered = [];
    }
    if (!Array.isArray(discovered) || discovered.length === 0) return null;
    const samePort = discovered.find((item) => Number(item?.port) === hp.port && typeof item?.wsUrl === 'string');
    if (samePort) return samePort;
    if (allowAnyPort) {
      return discovered.find((item) => typeof item?.wsUrl === 'string' && item.wsUrl.length > 0) || null;
    }
    return null;
  };

  const resolveAllowNonLoopback = () => {
    const cfg = readConfig();
    return Boolean(cfg.allowNonLoopback ?? cfg.cdpAllowNonLoopback ?? false);
  };

  const resetState = () => {
    browser = null;
    connectedEndpoint = null;
    browserVersion = null;
    activeTabIndex = 0;
  };

  const isConnected = () => {
    if (!browser) return false;
    try {
      if (browser.isConnected()) return true;
    } catch {
      // Fall through to reset.
    }
    resetState();
    return false;
  };

  const getAllPages = () => {
    if (!isConnected() || !browser) return [];
    const pages = [];
    for (const ctx of browser.contexts()) {
      for (const page of ctx.pages()) {
        if (!page.isClosed()) {
          pages.push(page);
        }
      }
    }
    return pages;
  };

  const syncTabsSnapshot = () => {
    const pages = getAllPages();
    if (pages.length === 0) {
      activeTabIndex = 0;
      return [];
    }
    if (activeTabIndex >= pages.length || activeTabIndex < 0) {
      activeTabIndex = 0;
    }
    return pages.map((page, index) => ({
      index,
      title: titleCache.get(page) || '',
      url: page.url(),
      active: index === activeTabIndex
    }));
  };

  const getStatus = () => {
    const connected = isConnected();
    const tabs = connected ? syncTabsSnapshot() : [];
    const fallbackEndpoint = (() => {
      try {
        return validateCdpEndpoint(resolveEndpointInput(), { allowNonLoopback: resolveAllowNonLoopback() });
      } catch {
        return resolveEndpointInput();
      }
    })();
    return {
      connected,
      endpoint: connected ? connectedEndpoint : fallbackEndpoint,
      browserVersion: connected ? browserVersion : null,
      tabCount: tabs.length,
      activeTabIndex: tabs.length > 0 ? activeTabIndex : 0,
      tabs
    };
  };

  const listTabs = async () => {
    if (!isConnected()) return [];
    const pages = getAllPages();
    if (pages.length === 0) {
      activeTabIndex = 0;
      return [];
    }
    if (activeTabIndex >= pages.length || activeTabIndex < 0) {
      activeTabIndex = 0;
    }
    const tabs = [];
    for (let index = 0; index < pages.length; index += 1) {
      const page = pages[index];
      let title = '';
      try {
        title = await page.title();
        titleCache.set(page, title);
      } catch {
        title = titleCache.get(page) || '';
      }
      tabs.push({
        index,
        title,
        url: page.url(),
        active: index === activeTabIndex
      });
    }
    return tabs;
  };

  const probe = async (endpoint) => {
    const rawEndpoint = resolveEndpointInput(endpoint);
    const allowNonLoopback = resolveAllowNonLoopback();
    let origin;
    try {
      origin = validateCdpEndpoint(rawEndpoint, { allowNonLoopback });
    } catch (err) {
      return {
        reachable: false,
        endpoint: rawEndpoint,
        browser: null,
        protocolVersion: null,
        tabs: [],
        connected: isConnected(),
        activeTabIndex,
        error: err instanceof Error ? err.message : String(err)
      };
    }

    if (isWsCdpEndpoint(origin)) {
      const hp = parseEndpointHostPort(origin);
      const reachable = hp ? await checkPort(hp.host, hp.port, PROBE_TIMEOUT_MS).catch(() => false) : false;
      return {
        reachable,
        endpoint: origin,
        transport: 'ws',
        source: 'explicit-ws',
        autoDetected: false,
        browser: null,
        protocolVersion: null,
        tabs: [],
        connected: isConnected(),
        activeTabIndex,
        ...(reachable
          ? { note: '已检测到直连 WebSocket CDP 端点。调用 cdp_connect 或点击「连接」时，浏览器可能会弹出「允许远程调试」确认框。' }
          : { error: `Unable to reach TCP port for ${origin}` })
      };
    }

    const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    const fetchJson = async (urlPath) => {
      const res = await fetch(`${origin}${urlPath}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        signal
      });
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        const httpErr = new Error(`HTTP ${res.status} from ${urlPath}`);
        /** @type {any} */ (httpErr).httpStatus = res.status;
        throw httpErr;
      }
      return res.json();
    };

    const [versionSettled, listSettled] = await Promise.allSettled([
      fetchJson('/json/version'),
      fetchJson('/json/list')
    ]);

    if (versionSettled.status !== 'fulfilled') {
      const err = versionSettled.reason;
      const isHttp404 = err?.httpStatus === 404;
      const allowAnyPort = isDefaultEndpointTarget(endpoint, origin);
      const discovered = await matchDiscoveredEndpoint(origin, { allowAnyPort });
      if (discovered) {
        return {
          reachable: true,
          endpoint: discovered.wsUrl,
          transport: 'ws',
          source: 'devtools-active-port',
          autoDetected: true,
          browser: discovered.browser || null,
          protocolVersion: null,
          tabs: [],
          connected: isConnected(),
          activeTabIndex,
          note: AUTO_DETECTED_NOTE
        };
      }
      const errMsg = err?.name === 'TimeoutError'
        ? `Timed out after ${PROBE_TIMEOUT_MS}ms connecting to ${origin}`
        : (err instanceof Error ? err.message : String(err));
      return {
        reachable: false,
        endpoint: origin,
        browser: null,
        protocolVersion: null,
        tabs: [],
        connected: isConnected(),
        activeTabIndex,
        error: isHttp404
          ? `${errMsg}（新版 Chrome 的 /json/version 会返回 404，需通过 DevToolsActivePort 的 ws:// 地址连接）`
          : errMsg
      };
    }

    const versionData = versionSettled.value || {};
    const browserName = typeof versionData.Browser === 'string' ? versionData.Browser : null;
    const protocolVersion = typeof versionData['Protocol-Version'] === 'string'
      ? versionData['Protocol-Version']
      : null;

    let tabs = [];
    let listError;
    if (listSettled.status === 'fulfilled' && Array.isArray(listSettled.value)) {
      const pageEntries = listSettled.value.filter((entry) => (
        entry && typeof entry === 'object' && (!entry.type || entry.type === 'page')
      ));
      tabs = pageEntries.map((entry, index) => ({
        index,
        id: typeof entry.id === 'string' ? entry.id : '',
        title: typeof entry.title === 'string' ? entry.title : '',
        url: typeof entry.url === 'string' ? entry.url : ''
      }));
    } else if (listSettled.status === 'rejected') {
      const err = listSettled.reason;
      listError = err instanceof Error ? err.message : String(err);
    }

    return {
      reachable: true,
      endpoint: origin,
      transport: 'http',
      source: 'http',
      autoDetected: false,
      browser: browserName,
      protocolVersion,
      tabs,
      connected: isConnected(),
      activeTabIndex,
      ...(listError ? { error: listError } : {})
    };
  };

  const disconnect = async () => {
    const previousEndpoint = connectedEndpoint || resolveEndpointInput();
    const currentBrowser = browser;
    resetState();
    if (!currentBrowser) {
      return {
        connected: false,
        detached: false,
        endpoint: previousEndpoint
      };
    }
    try {
      // For `connectOverCDP`, `browser.close()` detaches CDP cleanly without killing Chrome/Edge.
      await currentBrowser.close();
    } catch {
      // Browser may already have closed or detached.
    }
    return {
      connected: false,
      detached: true,
      endpoint: previousEndpoint
    };
  };

  const connect = async (endpoint) => {
    const rawEndpoint = resolveEndpointInput(endpoint);
    const validated = validateCdpEndpoint(rawEndpoint, { allowNonLoopback: resolveAllowNonLoopback() });
    let connectTarget = validated;
    let connectSource = isWsCdpEndpoint(validated) ? 'explicit-ws' : 'http';
    let connectTimeout = isWsCdpEndpoint(validated) ? WS_CONNECT_TIMEOUT_MS : CONNECT_TIMEOUT_MS;

    if (!isWsCdpEndpoint(validated)) {
      // Check classic HTTP /json/version first; on Chrome 136+ (404) or default endpoint failure,
      // fall back cleanly to the live local DevToolsActivePort WebSocket URL.
      let httpOk = false;
      try {
        const res = await fetch(`${validated}/json/version`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          redirect: 'manual',
          signal: AbortSignal.timeout(1_500)
        });
        httpOk = res.ok;
        await res.body?.cancel?.().catch(() => {});
      } catch {
        httpOk = false;
      }

      if (!httpOk) {
        const allowAnyPort = isDefaultEndpointTarget(endpoint, validated);
        const discovered = await matchDiscoveredEndpoint(validated, { allowAnyPort });
        if (discovered) {
          connectTarget = discovered.wsUrl;
          connectSource = 'devtools-active-port';
          connectTimeout = WS_CONNECT_TIMEOUT_MS;
        }
      }
    }

    if (isConnected() && connectedEndpoint === connectTarget) {
      const tabs = await listTabs();
      return {
        connected: true,
        reused: true,
        endpoint: connectTarget,
        source: connectSource,
        browserVersion,
        tabCount: tabs.length,
        activeTabIndex: tabs.length > 0 ? activeTabIndex : 0,
        tabs
      };
    }

    if (browser) {
      await disconnect();
    }

    const nextBrowser = await connectOverCDP(connectTarget, {
      timeout: connectTimeout
    });

    browser = nextBrowser;
    connectedEndpoint = connectTarget;
    activeTabIndex = 0;
    try {
      browserVersion = nextBrowser.version();
    } catch {
      browserVersion = null;
    }

    nextBrowser.on('disconnected', () => {
      if (browser === nextBrowser) {
        resetState();
      }
    });

    const tabs = await listTabs();
    return {
      connected: true,
      reused: false,
      endpoint: connectTarget,
      source: connectSource,
      browserVersion,
      tabCount: tabs.length,
      activeTabIndex: tabs.length > 0 ? activeTabIndex : 0,
      tabs
    };
  };

  const getActivePage = async () => {
    if (!isConnected() || !browser) {
      throw new Error('Not connected to a browser via CDP. Call cdp_connect first.');
    }
    let pages = getAllPages();
    if (pages.length === 0) {
      const context = browser.contexts()[0] || await browser.newContext();
      const created = await context.newPage();
      activeTabIndex = 0;
      return created;
    }
    if (activeTabIndex >= pages.length || activeTabIndex < 0) {
      activeTabIndex = 0;
    }
    return pages[activeTabIndex];
  };

  const selectTab = async (tabIndex) => {
    if (!isConnected() || !browser) {
      throw new Error('Not connected to a browser via CDP. Call cdp_connect first.');
    }
    const pages = getAllPages();
    if (pages.length === 0) {
      throw new Error('No open browser tabs available.');
    }
    const rawIsValid = (typeof tabIndex === 'number' && Number.isInteger(tabIndex))
      || (typeof tabIndex === 'string' && /^\d+$/.test(tabIndex.trim()));
    if (!rawIsValid) {
      throw new Error(`Invalid tabIndex ${String(tabIndex)}. Expected an integer index in 0..${pages.length - 1}.`);
    }
    const idx = Number(tabIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= pages.length) {
      throw new Error(`Invalid tabIndex ${String(tabIndex)}. Open tab indices: 0..${pages.length - 1}.`);
    }
    activeTabIndex = idx;
    const tabs = await listTabs();
    const connected = isConnected();
    return {
      connected,
      endpoint: connected ? connectedEndpoint : null,
      browserVersion: connected ? browserVersion : null,
      tabCount: tabs.length,
      activeTabIndex: tabs.length > 0 ? activeTabIndex : 0,
      tabs
    };
  };

  const openTab = async () => {
    if (!isConnected() || !browser) {
      throw new Error('Not connected to a browser via CDP. Call cdp_connect first.');
    }
    const context = browser.contexts()[0] || await browser.newContext();
    const created = await context.newPage();
    const pages = getAllPages();
    const idx = pages.indexOf(created);
    activeTabIndex = idx >= 0 ? idx : Math.max(0, pages.length - 1);
    return created;
  };

  const rememberTitle = (page, title) => {
    if (page && typeof title === 'string') {
      titleCache.set(page, title);
    }
  };

  return {
    uploadsRoot,
    probe,
    connect,
    disconnect,
    getActivePage,
    listTabs,
    getStatus,
    selectTab,
    openTab,
    rememberTitle,
    handlePotentialDisconnect: (err) => {
      if (isDisconnectError(err)) {
        resetState();
        return true;
      }
      return false;
    }
  };
}

/**
 * Strip ANSI SGR/CSI escape sequences (e.g. Playwright Call log styling) for clean UI display.
 * @param {unknown} text
 * @returns {string}
 */
function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_ESCAPE_RE, '');
}

/**
 * Format an error caught during a CDP tool call, resetting state if the browser detached.
 * @param {any} cdpManager
 * @param {unknown} err
 * @param {string} actionLabel
 * @param {{ includeLaunchHint?: boolean }} [options]
 * @returns {{ content: string, details: any, isError: true }}
 */
function formatActionError(cdpManager, err, actionLabel, { includeLaunchHint = false } = {}) {
  const detached = Boolean(cdpManager?.handlePotentialDisconnect?.(err));
  const rawMessage = stripAnsi(err instanceof Error ? err.message : String(err));
  const parts = [`${actionLabel} failed: ${rawMessage}`];
  if (detached) {
    parts.push('The browser CDP connection appears to have detached. Call cdp_connect to re-attach.');
  }
  if (includeLaunchHint) {
    parts.push(formatLaunchHint());
  }
  return toolError(parts.join('\n\n'), {
    error: rawMessage,
    detached,
    ...(includeLaunchHint ? { launchHints: CDP_LAUNCH_HINTS } : {})
  });
}

/**
 * Create the 10-tool CDP browser control pack.
 *
 * Read-only tools: `cdp_status`, `cdp_tabs`, `cdp_snapshot`, `cdp_screenshot`.
 * Mutating/high-risk tools: `cdp_connect`, `cdp_disconnect`, `cdp_navigate`, `cdp_click`, `cdp_type`, `cdp_eval`.
 *
 * @param {{ cdpManager?: ReturnType<typeof createCdpManager>, uploadsRoot?: string }} [options]
 */
export function createCdpPack({ cdpManager, uploadsRoot } = {}) {
  const manager = cdpManager || createCdpManager({ uploadsRoot });
  const resolveUploadsRoot = () => uploadsRoot || manager.uploadsRoot || process.cwd();

  const resolveTargetPage = async (tabIndex) => {
    if (tabIndex !== undefined && tabIndex !== null) {
      const selected = await manager.selectTab(tabIndex);
      if (selected && typeof selected.url === 'function' && typeof selected.evaluate === 'function') {
        return selected;
      }
      return manager.getActivePage();
    }
    return manager.getActivePage();
  };

  const isPageClosed = (page) => {
    try {
      return typeof page?.isClosed === 'function' && Boolean(page.isClosed());
    } catch {
      return false;
    }
  };

  const readPageUrl = (page) => {
    try {
      return typeof page?.url === 'function' ? String(page.url() || '') : '';
    } catch {
      return '';
    }
  };

  /** @type {Array<import('../runtime/extensions.js').ToolDefinition>} */
  return [
    // 1. Read-only: cdp_status
    {
      name: 'cdp_status',
      label: 'CDP Status',
      description: 'Probe Chrome/Edge DevTools Protocol (CDP) reachability (auto-discovers local DevToolsActivePort on Chrome 136+ as well as http://127.0.0.1:9222) and report connection status and open tabs.',
      promptSnippet: 'cdp_status: Auto-discover and probe local Chrome/Edge CDP endpoint, connection state, and tabs.',
      parameters: {
        type: 'object',
        properties: {
          endpoint: { type: 'string', description: 'Optional CDP endpoint URL (omit to auto-discover DevToolsActivePort or http://127.0.0.1:9222).' }
        },
        additionalProperties: false
      },
      execute: async ({ endpoint } = {}) => {
        const probeResult = await manager.probe(endpoint);
        const status = manager.getStatus();
        const lines = [];
        if (probeResult.reachable) {
          lines.push(`CDP reachable at ${probeResult.endpoint}${probeResult.autoDetected ? ' (auto-detected via DevToolsActivePort)' : ''}`);
          if (probeResult.browser) lines.push(`Browser: ${probeResult.browser}`);
          if (probeResult.protocolVersion) lines.push(`Protocol: ${probeResult.protocolVersion}`);
          lines.push(`Connected: ${status.connected ? 'yes' : 'no'} (activeTabIndex: ${status.activeTabIndex})`);
          lines.push(`Tabs: ${probeResult.tabs.length}`);
          for (const tab of probeResult.tabs.slice(0, 20)) {
            lines.push(`  [${tab.index}] ${tab.title || '(untitled)'} — ${tab.url}`);
          }
          if (probeResult.note) {
            lines.push(`Note: ${probeResult.note}`);
          }
          if (probeResult.error) {
            lines.push(`Note: ${probeResult.error}`);
          }
        } else {
          lines.push(`CDP unreachable at ${probeResult.endpoint}`);
          if (probeResult.error) lines.push(`Error: ${probeResult.error}`);
          lines.push(formatLaunchHint());
        }
        return toolOk(lines.join('\n'), {
          ...probeResult,
          connected: status.connected,
          browserVersion: status.browserVersion,
          ...(!probeResult.reachable ? { launchHints: CDP_LAUNCH_HINTS } : {})
        });
      }
    },

    // 2. Read-only: cdp_tabs
    {
      name: 'cdp_tabs',
      label: 'CDP Tabs',
      description: 'List open browser tabs with index, title, and URL.',
      promptSnippet: 'cdp_tabs: List open browser tabs (index, title, url).',
      parameters: {
        type: 'object',
        properties: {
          endpoint: { type: 'string', description: 'Optional CDP endpoint URL when not yet connected.' }
        },
        additionalProperties: false
      },
      execute: async ({ endpoint } = {}) => {
        const status = manager.getStatus();
        if (status.connected) {
          try {
            const tabs = await manager.listTabs();
            const updated = manager.getStatus();
            const lines = tabs.length === 0
              ? ['Connected via CDP, but no open tabs were found.']
              : [
                  `Open tabs (${tabs.length}, connected to ${updated.endpoint}):`,
                  ...tabs.map((t) => `${t.active ? '*' : ' '} [${t.index}] ${t.title || '(untitled)'} — ${t.url}`)
                ];
            return toolOk(lines.join('\n'), {
              connected: true,
              endpoint: updated.endpoint,
              activeTabIndex: updated.activeTabIndex,
              tabs
            });
          } catch (err) {
            return formatActionError(manager, err, 'cdp_tabs', { includeLaunchHint: true });
          }
        }

        const probeResult = await manager.probe(endpoint);
        if (!probeResult.reachable) {
          return toolError(
            `Not connected and CDP unreachable at ${probeResult.endpoint}: ${probeResult.error || 'no response'}\n\n${formatLaunchHint()}`,
            {
              connected: false,
              reachable: false,
              endpoint: probeResult.endpoint,
              error: probeResult.error || 'unreachable',
              launchHints: CDP_LAUNCH_HINTS
            }
          );
        }

        const lines = probeResult.tabs.length === 0
          ? [`CDP reachable at ${probeResult.endpoint} (not yet attached), but no page tabs were found.`]
          : [
              `Open tabs (${probeResult.tabs.length}, via probe at ${probeResult.endpoint} — call cdp_connect to attach):`,
              ...probeResult.tabs.map((t) => `  [${t.index}] ${t.title || '(untitled)'} — ${t.url}`)
            ];
        return toolOk(lines.join('\n'), {
          connected: false,
          reachable: true,
          endpoint: probeResult.endpoint,
          activeTabIndex: probeResult.activeTabIndex,
          tabs: probeResult.tabs
        });
      }
    },

    // 3. Read-only: cdp_snapshot
    {
      name: 'cdp_snapshot',
      label: 'CDP Snapshot',
      description: 'Return the active tab title, URL, compact visible text excerpt (capped at 12 KB), and up to 80 interactive elements with CSS selectors.',
      promptSnippet: 'cdp_snapshot: Read page title, URL, visible text (<= 12 KB), and up to 80 interactive elements.',
      parameters: {
        type: 'object',
        properties: {
          tabIndex: { type: 'number', description: 'Optional 0-based tab index to inspect.' },
          maxTextBytes: { type: 'number', description: 'Optional text cap in bytes (default and max: 12288).' },
          maxElements: { type: 'number', description: 'Optional interactive element cap (default and max: 80).' }
        },
        additionalProperties: false
      },
      execute: async ({ tabIndex, maxTextBytes, maxElements } = {}) => {
        let page = null;
        try {
          page = await resolveTargetPage(tabIndex);
          if (!page || isPageClosed(page)) {
            return toolError(
              'The target browser tab is closed. Call cdp_tabs to list open tabs and select an open tab.',
              { tabIndex: tabIndex ?? null, closed: true }
            );
          }
          const elementCap = clampNumber(maxElements, MAX_SNAPSHOT_ELEMENTS, 1, MAX_SNAPSHOT_ELEMENTS);
          const textCap = clampNumber(maxTextBytes, MAX_SNAPSHOT_TEXT_BYTES, 256, MAX_SNAPSHOT_TEXT_BYTES);

          const raw = await page.evaluate((limit) => {
            const currentHref = (typeof location !== 'undefined' && location.href) ? location.href : '';
            if (typeof document === 'undefined' || !document) {
              return {
                title: '',
                url: currentHref,
                text: '',
                elements: []
              };
            }

            const isVisible = (el) => {
              if (!el || typeof el.getBoundingClientRect !== 'function') return false;
              const style = (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function')
                ? window.getComputedStyle(el)
                : null;
              if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
                return false;
              }
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            };

            const escapeIdent = (val) => {
              if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
                return CSS.escape(val);
              }
              return String(val).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
            };

            const isUnique = (sel) => {
              try {
                return document.querySelectorAll(sel).length === 1;
              } catch {
                return false;
              }
            };

            const buildSelector = (el) => {
              if (el.id) {
                const byId = `#${escapeIdent(el.id)}`;
                if (isUnique(byId)) return byId;
              }
              const tag = el.tagName.toLowerCase();
              const attrCandidates = ['data-testid', 'name', 'aria-label', 'placeholder'];
              for (const attr of attrCandidates) {
                const val = el.getAttribute(attr);
                if (!val || val.length > 80) continue;
                const escapedVal = val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                const sel = `${tag}[${attr}="${escapedVal}"]`;
                if (isUnique(sel)) return sel;
              }
              const segments = [];
              let current = el;
              let depth = 0;
              while (current && current.nodeType === 1 && current !== document.body && depth < 5) {
                const curTag = current.tagName.toLowerCase();
                if (current.id) {
                  const idSel = `#${escapeIdent(current.id)}`;
                  segments.unshift(idSel);
                  const joined = segments.join(' > ');
                  if (isUnique(joined)) return joined;
                  break;
                }
                let nth = 1;
                let sibling = current.previousElementSibling;
                while (sibling) {
                  if (sibling.tagName === current.tagName) nth += 1;
                  sibling = sibling.previousElementSibling;
                }
                segments.unshift(`${curTag}:nth-of-type(${nth})`);
                const joined = segments.join(' > ');
                if (isUnique(joined)) return joined;
                current = current.parentElement;
                depth += 1;
              }
              return segments.join(' > ') || tag;
            };

            const compact = (str, maxLen) => String(str || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);

            const candidates = typeof document.querySelectorAll === 'function'
              ? Array.from(document.querySelectorAll('button, a, input, textarea, select, [role="button"]'))
              : [];
            const seen = new Set();
            const elements = [];
            for (const el of candidates) {
              if (elements.length >= limit) break;
              if (seen.has(el)) continue;
              seen.add(el);
              if (!isVisible(el)) continue;
              const tag = el.tagName.toLowerCase();
              const type = tag === 'input' ? (el.getAttribute('type') || 'text') : '';
              const role = el.getAttribute('role') || '';
              const label = compact(
                el.getAttribute('aria-label')
                || el.innerText
                || el.getAttribute('placeholder')
                || el.getAttribute('title')
                || (type && type !== 'password' ? el.value : '')
                || el.getAttribute('name')
                || '',
                120
              );
              const entry = {
                tag,
                selector: buildSelector(el),
                label
              };
              if (role) entry.role = role;
              if (type) entry.type = type;
              if (tag === 'a') {
                const href = el.getAttribute('href');
                if (href) entry.href = compact(href, 200);
              }
              if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
                entry.disabled = true;
              }
              elements.push(entry);
            }

            const rawText = document.body
              ? (document.body.innerText || '')
              : (document.documentElement ? (document.documentElement.innerText || '') : '');
            const normalizedText = rawText
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
              .join('\n');

            return {
              title: document.title || '',
              url: currentHref,
              text: normalizedText,
              elements
            };
          }, elementCap);

          const title = typeof raw?.title === 'string' ? raw.title : '';
          const url = typeof raw?.url === 'string' && raw.url ? raw.url : readPageUrl(page);
          const text = typeof raw?.text === 'string' ? raw.text : '';
          const elements = Array.isArray(raw?.elements) ? raw.elements : [];

          manager.rememberTitle(page, title);
          const cappedText = capUtf8(text, textCap);
          const status = manager.getStatus();

          const lines = [
            `Title: ${title || '(untitled)'}`,
            `URL: ${url || '(blank)'}`,
            `Active Tab: ${status.activeTabIndex}`,
            '',
            '--- Visible Text ---',
            cappedText.text || '(empty)',
            ...(cappedText.truncated ? [`[text truncated at ${cappedText.bytes} bytes]`] : []),
            '',
            `--- Interactive Elements (${elements.length}) ---`
          ];
          elements.forEach((el, idx) => {
            const meta = [el.tag, el.type ? `type=${el.type}` : '', el.role ? `role=${el.role}` : '', el.disabled ? 'disabled' : '']
              .filter(Boolean)
              .join(' ');
            const labelPart = el.label ? ` "${el.label}"` : '';
            const hrefPart = el.href ? ` -> ${el.href}` : '';
            lines.push(`[${idx}] (${meta})${labelPart}${hrefPart}  selector: ${el.selector}`);
          });

          return toolOk(lines.join('\n'), {
            title,
            url,
            activeTabIndex: status.activeTabIndex,
            text: cappedText.text,
            textBytes: cappedText.bytes,
            textTruncated: cappedText.truncated,
            elementCount: elements.length,
            elements
          });
        } catch (err) {
          if (page && isPageClosed(page) && manager.getStatus().connected) {
            return toolError(
              'The target browser tab was closed while capturing the snapshot. Call cdp_tabs to inspect open tabs.',
              { tabIndex: tabIndex ?? null, closed: true }
            );
          }
          return formatActionError(manager, err, 'cdp_snapshot');
        }
      }
    },

    // 4. Read-only: cdp_screenshot
    {
      name: 'cdp_screenshot',
      label: 'CDP Screenshot',
      description: 'Capture a PNG viewport screenshot of the active tab and save it to <uploadsRoot>/.agent-uploads/, returning its /api/uploads/<id> URL.',
      promptSnippet: 'cdp_screenshot: Capture PNG viewport screenshot of active tab and store it in .agent-uploads/.',
      parameters: {
        type: 'object',
        properties: {
          filename: { type: 'string', description: 'Optional screenshot filename (default: cdp-screenshot.png).' },
          tabIndex: { type: 'number', description: 'Optional 0-based tab index to capture.' }
        },
        additionalProperties: false
      },
      execute: async ({ filename, tabIndex } = {}) => {
        try {
          const page = await resolveTargetPage(tabIndex);
          const buffer = await page.screenshot({
            type: 'png',
            fullPage: false,
            timeout: SCREENSHOT_TIMEOUT_MS
          });
          const pageUrl = page.url();
          const title = await page.title().catch(() => '');
          manager.rememberTitle(page, title);

          const targetRoot = resolveUploadsRoot();
          await mkdir(targetRoot, { recursive: true });
          const rawName = typeof filename === 'string' && filename.trim()
            ? filename.trim()
            : `cdp-screenshot-${Date.now()}.png`;
          const safeName = rawName.toLowerCase().endsWith('.png') ? rawName : `${rawName}.png`;

          const saved = await saveUpload(targetRoot, {
            name: safeName,
            mimeType: 'image/png',
            dataBase64: buffer.toString('base64')
          });

          const content = [
            `Captured PNG screenshot (${saved.size} bytes) of ${title || '(untitled)'} (${pageUrl}).`,
            `URL: ${saved.url}`,
            `Stored Path: ${saved.storedPath}`
          ].join('\n');

          const attachment = {
            id: saved.id,
            name: saved.name,
            mimeType: 'image/png',
            kind: 'image',
            url: saved.url,
            size: saved.size
          };

          return toolOk(content, {
            id: saved.id,
            name: saved.name,
            mimeType: saved.mimeType,
            kind: saved.kind,
            size: saved.size,
            url: saved.url,
            storedPath: saved.storedPath,
            pageUrl,
            title,
            attachment
          });
        } catch (err) {
          return formatActionError(manager, err, 'cdp_screenshot');
        }
      }
    },

    // 5. Mutating / high-risk: cdp_connect
    {
      name: 'cdp_connect',
      label: 'CDP Connect',
      description: 'Attach to a running Chrome/Edge browser via CDP. Automatically discovers local DevToolsActivePort (Chrome 136+ `chrome://inspect/#remote-debugging`) or connects to http://127.0.0.1:9222 without killing the browser.',
      promptSnippet: 'cdp_connect: Auto-discover and attach to Chrome/Edge over CDP (optional endpoint, tabIndex).',
      parameters: {
        type: 'object',
        properties: {
          endpoint: { type: 'string', description: 'Optional CDP endpoint URL (omit to auto-discover DevToolsActivePort or http://127.0.0.1:9222).' },
          tabIndex: { type: 'number', description: 'Optional 0-based tab index to select after connecting.' }
        },
        additionalProperties: false
      },
      execute: async ({ endpoint, tabIndex } = {}) => {
        try {
          const result = await manager.connect(endpoint);
          let selectResult = null;
          if (tabIndex !== undefined && tabIndex !== null) {
            selectResult = await manager.selectTab(tabIndex);
          }
          const tabs = selectResult && Array.isArray(selectResult.tabs)
            ? selectResult.tabs
            : await manager.listTabs();
          const status = manager.getStatus();
          const activeTab = tabs.find((t) => t.active)
            || tabs[status.activeTabIndex]
            || null;
          const lines = [
            `${result.reused ? 'Already connected' : 'Connected'} to ${status.endpoint}${status.browserVersion ? ` (${status.browserVersion})` : ''}.`,
            `Open tabs: ${tabs.length} (activeTabIndex: ${status.activeTabIndex})`,
            activeTab
              ? `Selected tab [${activeTab.index}]: ${activeTab.title || '(untitled)'} — ${activeTab.url || '(blank)'}`
              : 'Selected tab: none (no open tabs).',
            ...tabs.slice(0, 20).map((t) => `${t.active ? '*' : ' '} [${t.index}] ${t.title || '(untitled)'} — ${t.url || '(blank)'}`)
          ];
          return toolOk(lines.join('\n'), {
            ...status,
            reused: result.reused,
            selectedTab: activeTab,
            tabs
          });
        } catch (err) {
          return formatActionError(manager, err, 'cdp_connect', { includeLaunchHint: true });
        }
      }
    },

    // 6. Mutating / high-risk: cdp_disconnect
    {
      name: 'cdp_disconnect',
      label: 'CDP Disconnect',
      description: 'Detach the CDP session without closing the user browser.',
      promptSnippet: 'cdp_disconnect: Detach from browser over CDP without closing Chrome/Edge.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      execute: async () => {
        const result = await manager.disconnect();
        const message = result.detached
          ? `Detached from browser CDP session (${result.endpoint}). Your browser remains open.`
          : 'Already disconnected from browser CDP session.';
        return toolOk(message, result);
      }
    },

    // 7. Mutating / high-risk: cdp_navigate
    {
      name: 'cdp_navigate',
      label: 'CDP Navigate',
      description: 'Navigate the active browser tab (or open a new tab) to a validated http/https URL. Rejects file:, javascript:, data:, and link-local/metadata addresses.',
      promptSnippet: 'cdp_navigate: Navigate active tab (or newTab:true) to a validated http/https URL.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Target http:// or https:// URL.' },
          newTab: { type: 'boolean', description: 'Open the URL in a new tab instead of navigating the active tab.' },
          tabIndex: { type: 'number', description: 'Optional 0-based tab index to navigate when newTab is false.' },
          waitUntil: {
            type: 'string',
            enum: ['load', 'domcontentloaded', 'networkidle', 'commit'],
            description: 'Navigation wait condition (default: domcontentloaded).'
          },
          timeoutMs: { type: 'number', description: 'Timeout in milliseconds (default: 15000).' }
        },
        required: ['url'],
        additionalProperties: false
      },
      execute: async ({ url, newTab = false, tabIndex, waitUntil = 'domcontentloaded', timeoutMs = NAVIGATE_TIMEOUT_MS } = {}) => {
        let validatedUrl;
        try {
          validatedUrl = await validateNavigateUrl(url);
        } catch (err) {
          return toolError(err instanceof Error ? err.message : String(err), { url });
        }

        try {
          const page = newTab ? await manager.openTab() : await resolveTargetPage(tabIndex);
          const safeWaitUntil = VALID_WAIT_UNTIL.has(waitUntil) ? waitUntil : 'domcontentloaded';
          const timeout = clampNumber(timeoutMs, NAVIGATE_TIMEOUT_MS, 1_000, 30_000);
          const response = await page.goto(validatedUrl, { waitUntil: safeWaitUntil, timeout });
          const finalUrl = page.url();
          if (/^https?:/i.test(finalUrl)) {
            try {
              await validateNavigateUrl(finalUrl);
            } catch (redirectErr) {
              return toolError(
                `Navigation redirected to a blocked URL (${finalUrl}): ${redirectErr instanceof Error ? redirectErr.message : String(redirectErr)}`,
                { requestedUrl: validatedUrl, finalUrl }
              );
            }
          }
          const title = await page.title().catch(() => '');
          manager.rememberTitle(page, title);
          const status = manager.getStatus();
          const httpStatus = response ? response.status() : null;

          const content = [
            `Navigated ${newTab ? 'new tab' : `tab [${status.activeTabIndex}]`} to ${finalUrl}${httpStatus !== null ? ` (HTTP ${httpStatus})` : ''}.`,
            `Title: ${title || '(untitled)'}`
          ].join('\n');

          return toolOk(content, {
            requestedUrl: validatedUrl,
            finalUrl,
            title,
            status: httpStatus,
            newTab: Boolean(newTab),
            activeTabIndex: status.activeTabIndex
          });
        } catch (err) {
          return formatActionError(manager, err, 'cdp_navigate');
        }
      }
    },

    // 8. Mutating / high-risk: cdp_click
    {
      name: 'cdp_click',
      label: 'CDP Click',
      description: 'Click an element in the active tab by CSS selector or visible text (5s default timeout).',
      promptSnippet: 'cdp_click: Click an element by CSS selector or visible text (timeout: 5000ms).',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector for the target element.' },
          text: { type: 'string', description: 'Visible text to locate and click if selector is not provided.' },
          exact: { type: 'boolean', description: 'Match visible text exactly (default: false).' },
          timeoutMs: { type: 'number', description: 'Timeout in milliseconds (default: 5000).' },
          tabIndex: { type: 'number', description: 'Optional 0-based tab index.' }
        },
        additionalProperties: false
      },
      execute: async ({ selector, text, exact = false, timeoutMs = ACTION_TIMEOUT_MS, tabIndex } = {}) => {
        const cleanSelector = typeof selector === 'string' ? selector.trim() : '';
        const cleanText = typeof text === 'string' ? text.trim() : '';
        if (!cleanSelector && !cleanText) {
          return toolError('Provide either a non-empty CSS selector or visible text to click.', null);
        }

        try {
          const page = await resolveTargetPage(tabIndex);
          const timeout = clampNumber(timeoutMs, ACTION_TIMEOUT_MS, 500, 15_000);
          const locator = cleanSelector
            ? page.locator(cleanSelector).first()
            : page.getByText(cleanText, { exact: Boolean(exact) }).first();
          await locator.click({ timeout });

          const url = page.url();
          const title = await page.title().catch(() => '');
          manager.rememberTitle(page, title);
          const targetDesc = cleanSelector ? `selector "${cleanSelector}"` : `text "${cleanText}"`;
          return toolOk(`Clicked ${targetDesc}. Current page: ${title || '(untitled)'} (${url}).`, {
            selector: cleanSelector || null,
            text: cleanText || null,
            exact: Boolean(exact),
            url,
            title
          });
        } catch (err) {
          return formatActionError(manager, err, 'cdp_click');
        }
      }
    },

    // 9. Mutating / high-risk: cdp_type
    {
      name: 'cdp_type',
      label: 'CDP Type',
      description: 'Fill an input or textarea element identified by CSS selector with text, optionally pressing Enter.',
      promptSnippet: 'cdp_type: Fill an input/textarea by CSS selector with text (optional pressEnter:true).',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector for the input or textarea.' },
          text: { type: 'string', description: 'Text to fill into the element.' },
          pressEnter: { type: 'boolean', description: 'Press Enter after typing (default: false).' },
          clear: { type: 'boolean', description: 'Clear existing content using fill() before typing (default: true).' },
          timeoutMs: { type: 'number', description: 'Timeout in milliseconds (default: 5000).' },
          tabIndex: { type: 'number', description: 'Optional 0-based tab index.' }
        },
        required: ['selector', 'text'],
        additionalProperties: false
      },
      execute: async ({ selector, text, pressEnter = false, clear = true, timeoutMs = ACTION_TIMEOUT_MS, tabIndex } = {}) => {
        const cleanSelector = typeof selector === 'string' ? selector.trim() : '';
        if (!cleanSelector) {
          return toolError('selector must be a non-empty string.', null);
        }
        if (typeof text !== 'string') {
          return toolError('text must be a string.', null);
        }

        try {
          const page = await resolveTargetPage(tabIndex);
          const timeout = clampNumber(timeoutMs, ACTION_TIMEOUT_MS, 500, 15_000);
          const locator = page.locator(cleanSelector).first();
          if (clear === false) {
            await locator.pressSequentially(text, { timeout });
          } else {
            await locator.fill(text, { timeout });
          }
          if (pressEnter) {
            await locator.press('Enter', { timeout });
          }
          const url = page.url();
          return toolOk(
            `Typed ${text.length} character(s) into "${cleanSelector}"${pressEnter ? ' and pressed Enter' : ''}.`,
            {
              selector: cleanSelector,
              length: text.length,
              cleared: clear !== false,
              pressEnter: Boolean(pressEnter),
              url
            }
          );
        } catch (err) {
          return formatActionError(manager, err, 'cdp_type');
        }
      }
    },

    // 10. Mutating / high-risk: cdp_eval
    {
      name: 'cdp_eval',
      label: 'CDP Eval',
      description: 'Evaluate a JavaScript expression in the active tab and return a JSON-safe result capped at 16 KB.',
      promptSnippet: 'cdp_eval: Evaluate JavaScript in the active tab (JSON-safe result capped at 16 KB).',
      parameters: {
        type: 'object',
        properties: {
          expression: { type: 'string', description: 'JavaScript expression to evaluate inside the active tab.' },
          tabIndex: { type: 'number', description: 'Optional 0-based tab index.' }
        },
        required: ['expression'],
        additionalProperties: false
      },
      execute: async ({ expression, tabIndex } = {}) => {
        if (typeof expression !== 'string' || !expression.trim()) {
          return toolError('expression must be a non-empty string.', null);
        }

        try {
          const page = await resolveTargetPage(tabIndex);
          // Evaluate via Playwright's Runtime.evaluate string form so strict page CSP does not block it.
          const rawValue = await page.evaluate(expression);
          const serialized = stringifyCapped(rawValue, MAX_EVAL_RESULT_BYTES);
          const content = serialized.truncated
            ? `${serialized.text}\n[result truncated at ${serialized.bytes} bytes]`
            : serialized.text;
          let safeResult = serialized.text;
          if (!serialized.truncated && rawValue !== undefined) {
            try {
              safeResult = JSON.parse(serialized.text);
            } catch {
              safeResult = serialized.text;
            }
          } else if (rawValue === undefined) {
            safeResult = null;
          }
          return toolOk(content, {
            url: page.url(),
            bytes: serialized.bytes,
            truncated: serialized.truncated,
            result: safeResult
          });
        } catch (err) {
          return formatActionError(manager, err, 'cdp_eval');
        }
      }
    }
  ];
}
