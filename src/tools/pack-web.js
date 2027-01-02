import { lookup } from 'node:dns/promises';
import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const MAX_FETCH_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SEARCH_TIMEOUT_MS = 10_000;
const DUCKDUCKGO_EMPTY_NOTE = 'No Instant Answer results found from DuckDuckGo. Configure Tavily, Brave, Serper, or SearXNG in Settings for full web search.';

export const SEARCH_PROVIDERS = Object.freeze(['auto', 'tavily', 'brave', 'serper', 'searxng', 'duckduckgo']);
const SEARCH_PROVIDER_SET = new Set(SEARCH_PROVIDERS);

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

function isBlockedIpv4(addr, { allowLoopback = false } = {}) {
  const octets = parseIpv4Octets(addr);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (!allowLoopback && a === 127) return true; // 127.0.0.0/8 loopback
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

function isBlockedIpv6(addr, { allowLoopback = false } = {}) {
  const words = expandIpv6ToWords(addr);
  if (!words) return false;
  if (words.every((w) => w === 0)) return true; // ::
  if (words.slice(0, 7).every((w) => w === 0) && words[7] === 1) return !allowLoopback; // ::1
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
    return isBlockedIpv4(`${a}.${b}.${c}.${d}`, { allowLoopback });
  }
  return false;
}

function isBlockedIp(addr, options = {}) {
  const family = isIP(addr);
  if (family === 4) return isBlockedIpv4(addr, options);
  if (family === 6) return isBlockedIpv6(addr, options);
  return false;
}

function isMetadataHostname(host) {
  return host === 'metadata.google.internal' || host.endsWith('.metadata.google.internal');
}

function normalizeHostname(hostname) {
  return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

async function assertResolvedHostAllowed(host, { allowLoopback = false, errorMessage } = {}) {
  if (isIP(host) !== 0) return;
  let addresses = [];
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    // Allow native fetch/browser to surface network/proxy errors if local DNS fails.
    return;
  }
  if (addresses.some((entry) => isBlockedIp(entry.address, { allowLoopback }))) {
    throw new Error(errorMessage || '不允许访问本机或链路本地地址。');
  }
}

/**
 * Validate URL is http or https and not targeting loopback, unspecified, metadata, or link-local hosts.
 * @param {string} url
 * @returns {URL}
 */
function parseAllowedUrl(url) {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('只允许访问 http 或 https 地址。');
  }
  const host = normalizeHostname(parsed.hostname);
  if (!host || host === 'localhost' || host.endsWith('.localhost') || isMetadataHostname(host) || isBlockedIp(host)) {
    throw new Error('不允许访问本机或链路本地地址。');
  }
  return parsed;
}

/**
 * Validate URL syntax and resolved DNS addresses against loopback/link-local SSRF targets.
 * @param {string} url
 * @returns {Promise<URL>}
 */
async function assertAllowedUrl(url) {
  const parsed = parseAllowedUrl(url);
  const host = normalizeHostname(parsed.hostname);
  await assertResolvedHostAllowed(host, {
    allowLoopback: false,
    errorMessage: '不允许访问本机或链路本地地址。'
  });
  return parsed;
}

/**
 * Combine an optional caller AbortSignal with a timeout signal.
 * @param {number} timeoutMs
 * @param {AbortSignal} [callerSignal]
 * @returns {AbortSignal}
 */
function buildFetchSignal(timeoutMs, callerSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  return callerSignal;
}

/**
 * Locate Chrome executable on disk honoring explicit option and `CHROME_PATH`.
 * @param {string} [chromePath]
 * @returns {string | undefined}
 */
function resolveChromeExecutable(chromePath) {
  const candidates = [
    chromePath,
    process.env.CHROME_PATH,
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate));
}

/**
 * Trim a string value, returning empty string for non-strings.
 * @param {unknown} value
 * @returns {string}
 */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Clamp requested search result count into [1, 20] (default 5).
 * @param {unknown} maxResults
 * @returns {number}
 */
function normalizeMaxResults(maxResults = 5) {
  const n = Number(maxResults);
  if (!Number.isFinite(n) || n <= 0) return 5;
  return Math.min(Math.max(Math.floor(n), 1), 20);
}

/**
 * Redact known secret values (raw and URL-encoded) from a string.
 * @param {unknown} text
 * @param {Array<string | undefined>} [secrets]
 * @returns {string}
 */
function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  const unique = [...new Set(secrets.map(cleanString).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  for (const secret of unique) {
    out = out.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  return out;
}

/**
 * Normalize raw provider result objects into `{ title, url, snippet }[]` capped at `maxResults`.
 * @param {any} items
 * @param {number} maxResults
 * @returns {Array<{ title: string, url: string, snippet: string }>}
 */
function normalizeSearchResults(items, maxResults) {
  const limit = normalizeMaxResults(maxResults);
  if (!Array.isArray(items)) return [];
  const results = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const title = cleanString(item.title);
    const url = cleanString(item.url);
    const snippet = cleanString(item.snippet);
    if (!title && !url) continue;
    results.push({ title, url, snippet });
    if (results.length >= limit) break;
  }
  return results;
}

/**
 * Parse a provider HTTP response as JSON, throwing a redacted error on failure.
 * @param {Response} response
 * @param {string} providerLabel
 * @param {Array<string | undefined>} secrets
 * @returns {Promise<any>}
 */
async function parseProviderJson(response, providerLabel, secrets = []) {
  if (response.type === 'opaqueredirect' || REDIRECT_STATUSES.has(response.status)) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`${providerLabel} search failed: unexpected redirect (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    let detail = '';
    try {
      const errText = await response.text();
      detail = errText.replace(/\s+/g, ' ').trim().slice(0, 300);
    } catch {
      detail = '';
    }
    const safeDetail = redactSecrets(detail, secrets);
    const suffix = safeDetail ? `: ${safeDetail}` : '';
    throw new Error(`${providerLabel} search failed (HTTP ${response.status})${suffix}`);
  }
  try {
    const text = await response.text();
    return JSON.parse(text);
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
    throw new Error(`${providerLabel} returned invalid JSON: ${msg}`);
  }
}

/**
 * Throw a redacted, timeout/abort-aware error for a search provider failure.
 * @param {string} providerLabel
 * @param {unknown} err
 * @param {Array<string | undefined>} secrets
 * @returns {never}
 */
function rethrowSearchError(providerLabel, err, secrets = []) {
  const name = err && typeof err === 'object' ? err.name : '';
  if (name === 'TimeoutError') {
    throw new Error(`${providerLabel} search timed out after ${SEARCH_TIMEOUT_MS / 1000}s.`);
  }
  if (name === 'AbortError') {
    throw new Error(`${providerLabel} search aborted.`);
  }
  const msg = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
  if (msg.startsWith(`${providerLabel} `)) {
    throw new Error(msg);
  }
  throw new Error(`${providerLabel} search failed: ${msg}`);
}

/**
 * Validate a SearXNG base URL (http/https only, no control chars, no backslashes or embedded credentials,
 * and no link-local, metadata, or unspecified hosts).
 * @param {unknown} baseUrl
 * @returns {string}
 */
function validateSearxngBaseUrl(baseUrl) {
  if (typeof baseUrl !== 'string') {
    throw new Error('SearXNG base URL is not configured (SEARXNG_BASE_URL).');
  }
  if (/[\u0000-\u001f\u007f]/.test(baseUrl)) {
    throw new Error('SearXNG base URL must not contain control characters.');
  }
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    throw new Error('SearXNG base URL is not configured (SEARXNG_BASE_URL).');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('SearXNG base URL is not a valid URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('SearXNG base URL must use http or https protocol.');
  }
  const afterScheme = trimmed.slice(parsed.protocol.length).replace(/^\/+/, '');
  const authorityEnd = afterScheme.search(/[/?#]/);
  const rawAuthority = authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;
  if (rawAuthority.includes('\\')) {
    throw new Error('SearXNG base URL must not contain backslashes in authority.');
  }
  if (parsed.username || parsed.password || rawAuthority.includes('@')) {
    throw new Error('SearXNG base URL must not contain embedded credentials.');
  }
  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    throw new Error('SearXNG base URL must have a valid hostname.');
  }
  if (isMetadataHostname(host) || isBlockedIp(host, { allowLoopback: true })) {
    throw new Error('SearXNG base URL must not target link-local, metadata, or unspecified addresses.');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Validate SearXNG base URL syntax and resolved DNS addresses against link-local, metadata, or unspecified IPs.
 * @param {unknown} baseUrl
 * @returns {Promise<string>}
 */
async function assertSafeSearxngBaseUrl(baseUrl) {
  const normalizedBase = validateSearxngBaseUrl(baseUrl);
  const host = normalizeHostname(new URL(normalizedBase).hostname);
  await assertResolvedHostAllowed(host, {
    allowLoopback: true,
    errorMessage: 'SearXNG base URL must not resolve to link-local, metadata, or unspecified addresses.'
  });
  return normalizedBase;
}

/**
 * Resolve which search provider should handle a query.
 * @param {{ provider?: string, tavilyApiKey?: string, braveApiKey?: string, serperApiKey?: string, searxngUrl?: string }} [cfg]
 * @returns {'tavily' | 'brave' | 'serper' | 'searxng' | 'duckduckgo'}
 */
export function resolveSearchProvider(cfg = {}) {
  const rawProvider = cfg?.provider;
  const explicit = rawProvider !== undefined && rawProvider !== null
    ? String(rawProvider).trim().toLowerCase()
    : '';
  if (explicit && explicit !== 'auto') {
    if (!SEARCH_PROVIDER_SET.has(explicit)) {
      throw new Error(`Unknown search provider "${String(rawProvider)}". Valid providers: ${SEARCH_PROVIDERS.join(', ')}.`);
    }
    return /** @type {'tavily' | 'brave' | 'serper' | 'searxng' | 'duckduckgo'} */ (explicit);
  }
  if (cleanString(cfg?.tavilyApiKey) || cleanString(process.env.TAVILY_API_KEY)) return 'tavily';
  if (cleanString(cfg?.braveApiKey) || cleanString(process.env.BRAVE_API_KEY)) return 'brave';
  if (cleanString(cfg?.serperApiKey) || cleanString(process.env.SERPER_API_KEY)) return 'serper';
  if (cleanString(cfg?.searxngUrl) || cleanString(process.env.SEARXNG_BASE_URL)) return 'searxng';
  return 'duckduckgo';
}

/**
 * Search using Tavily Search API.
 * @param {string} query
 * @param {{ apiKey?: string, maxResults?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ results: Array<{ title: string, url: string, snippet: string }> }>}
 */
export async function searchTavily(query, { apiKey, maxResults = 5, signal } = {}) {
  const q = cleanString(query);
  if (!q) throw new Error('Search query must be a non-empty string.');
  const key = cleanString(apiKey);
  if (!key) throw new Error('Tavily API key is not configured (TAVILY_API_KEY).');
  const limit = normalizeMaxResults(maxResults);
  const secrets = [key];
  const fetchSignal = buildFetchSignal(SEARCH_TIMEOUT_MS, signal);
  try {
    const response = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        query: q,
        max_results: limit
      }),
      redirect: 'manual',
      signal: fetchSignal
    });
    const data = await parseProviderJson(response, 'Tavily', secrets);
    const items = Array.isArray(data?.results)
      ? data.results.map((item) => ({
          title: item?.title,
          url: item?.url,
          snippet: item?.content || item?.snippet || ''
        }))
      : [];
    return { results: normalizeSearchResults(items, limit) };
  } catch (err) {
    rethrowSearchError('Tavily', err, secrets);
  }
}

/**
 * Search using Brave Search API.
 * @param {string} query
 * @param {{ apiKey?: string, maxResults?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ results: Array<{ title: string, url: string, snippet: string }> }>}
 */
export async function searchBrave(query, { apiKey, maxResults = 5, signal } = {}) {
  const q = cleanString(query);
  if (!q) throw new Error('Search query must be a non-empty string.');
  const key = cleanString(apiKey);
  if (!key) throw new Error('Brave API key is not configured (BRAVE_API_KEY).');
  const limit = normalizeMaxResults(maxResults);
  const secrets = [key];
  const url = new URL('https://api.search.brave.com/res/v1/web/search');
  url.searchParams.set('q', q);
  url.searchParams.set('count', String(limit));
  const fetchSignal = buildFetchSignal(SEARCH_TIMEOUT_MS, signal);
  try {
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Subscription-Token': key
      },
      redirect: 'manual',
      signal: fetchSignal
    });
    const data = await parseProviderJson(response, 'Brave', secrets);
    const items = Array.isArray(data?.web?.results)
      ? data.web.results.map((item) => ({
          title: item?.title,
          url: item?.url,
          snippet: item?.description || item?.snippet || ''
        }))
      : [];
    return { results: normalizeSearchResults(items, limit) };
  } catch (err) {
    rethrowSearchError('Brave', err, secrets);
  }
}

/**
 * Search using Serper (Google Search) API.
 * @param {string} query
 * @param {{ apiKey?: string, maxResults?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ results: Array<{ title: string, url: string, snippet: string }> }>}
 */
export async function searchSerper(query, { apiKey, maxResults = 5, signal } = {}) {
  const q = cleanString(query);
  if (!q) throw new Error('Search query must be a non-empty string.');
  const key = cleanString(apiKey);
  if (!key) throw new Error('Serper API key is not configured (SERPER_API_KEY).');
  const limit = normalizeMaxResults(maxResults);
  const secrets = [key];
  const fetchSignal = buildFetchSignal(SEARCH_TIMEOUT_MS, signal);
  try {
    const response = await fetch('https://google.serper.dev/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-API-KEY': key
      },
      body: JSON.stringify({
        q,
        num: limit
      }),
      redirect: 'manual',
      signal: fetchSignal
    });
    const data = await parseProviderJson(response, 'Serper', secrets);
    const items = Array.isArray(data?.organic)
      ? data.organic.map((item) => ({
          title: item?.title,
          url: item?.link || item?.url || '',
          snippet: item?.snippet || ''
        }))
      : [];
    return { results: normalizeSearchResults(items, limit) };
  } catch (err) {
    rethrowSearchError('Serper', err, secrets);
  }
}

/**
 * Search using a configured SearXNG instance.
 * @param {string} query
 * @param {{ baseUrl?: string, maxResults?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ results: Array<{ title: string, url: string, snippet: string }> }>}
 */
export async function searchSearxng(query, { baseUrl, maxResults = 5, signal } = {}) {
  const q = cleanString(query);
  if (!q) throw new Error('Search query must be a non-empty string.');
  const normalizedBase = await assertSafeSearxngBaseUrl(baseUrl);
  const limit = normalizeMaxResults(maxResults);
  const url = new URL(`${normalizedBase}/search`);
  url.searchParams.set('q', q);
  url.searchParams.set('format', 'json');
  const fetchSignal = buildFetchSignal(SEARCH_TIMEOUT_MS, signal);
  try {
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'js-agent-starter/1.0'
      },
      redirect: 'manual',
      signal: fetchSignal
    });
    const data = await parseProviderJson(response, 'SearXNG');
    const items = Array.isArray(data?.results)
      ? data.results.map((item) => ({
          title: item?.title,
          url: item?.url,
          snippet: item?.content || item?.snippet || ''
        }))
      : [];
    return { results: normalizeSearchResults(items, limit) };
  } catch (err) {
    rethrowSearchError('SearXNG', err);
  }
}

/**
 * Search using DuckDuckGo Instant Answer API fallback.
 * @param {string} query
 * @param {{ maxResults?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ results: Array<{ title: string, url: string, snippet: string }>, note?: string }>}
 */
export async function searchDuckDuckGo(query, { maxResults = 5, signal } = {}) {
  const q = cleanString(query);
  if (!q) throw new Error('Search query must be a non-empty string.');
  const limit = normalizeMaxResults(maxResults);
  const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1`;
  const fetchSignal = buildFetchSignal(SEARCH_TIMEOUT_MS, signal);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'js-agent-starter/1.0'
      },
      redirect: 'manual',
      signal: fetchSignal
    });
    const data = await parseProviderJson(response, 'DuckDuckGo');
    const items = [];
    const collect = (topics = []) => {
      if (!Array.isArray(topics)) return;
      topics.forEach((topic) => {
        if (!topic || typeof topic !== 'object') return;
        if (topic.Text && topic.FirstURL) {
          items.push({ title: topic.Text, url: topic.FirstURL, snippet: '' });
        }
        if (Array.isArray(topic.Topics)) collect(topic.Topics);
      });
    };
    collect(data?.RelatedTopics);
    if (data?.AbstractText) {
      items.unshift({
        title: data.Heading || q,
        url: data.AbstractURL || '',
        snippet: data.AbstractText
      });
    }
    const results = normalizeSearchResults(items, limit);
    if (results.length === 0) {
      return { results, note: DUCKDUCKGO_EMPTY_NOTE };
    }
    return { results };
  } catch (err) {
    rethrowSearchError('DuckDuckGo', err);
  }
}

/**
 * Format normalized search results into readable text for LLM consumption.
 * @param {{ provider: string, query: string, results: Array<{ title: string, url: string, snippet: string }>, note?: string }} payload
 * @returns {string}
 */
function formatSearchContent({ provider, query, results, note }) {
  if (results.length === 0) {
    const base = `No results found for "${query}" (provider: ${provider}).`;
    return note ? `${base}\n${note}` : base;
  }
  const lines = [`Search results for "${query}" (provider: ${provider}, count: ${results.length}):`];
  results.forEach((item, index) => {
    const title = item.title || item.url || '(untitled)';
    lines.push(`${index + 1}. ${title}`);
    if (item.url) lines.push(`   ${item.url}`);
    if (item.snippet) lines.push(`   ${item.snippet}`);
  });
  if (note) lines.push(`\nNote: ${note}`);
  return lines.join('\n');
}

/**
 * Create the web tool pack: `web_fetch`, `web_search`, `get_weather`.
 * @param {{ chromePath?: string, getSearchConfig?: () => Record<string, any> }} [options]
 */
export function createWebPack({ chromePath, getSearchConfig } = {}) {
  const fetchText = async (url, maxBytes = 50 * 1024, callerSignal) => {
    const signal = buildFetchSignal(15_000, callerSignal);
    let currentUrl = (await assertAllowedUrl(url)).toString();
    let response;
    for (let redirects = 0; redirects <= MAX_FETCH_REDIRECTS; redirects += 1) {
      response = await fetch(currentUrl, {
        headers: { 'User-Agent': 'js-agent-starter/1.0' },
        redirect: 'manual',
        signal
      });
      if (!REDIRECT_STATUSES.has(response.status)) {
        break;
      }
      const location = response.headers.get('location');
      if (!location) {
        break;
      }
      await response.body?.cancel?.().catch(() => {});
      if (redirects === MAX_FETCH_REDIRECTS) {
        throw new Error('重定向次数过多，已中止请求。');
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = (await assertAllowedUrl(nextUrl)).toString();
    }
    const maxReadBytes = Math.min(2 * 1024 * 1024, Math.max(maxBytes * 2, 64 * 1024));
    let text = '';
    let byteTruncated = false;
    if (response?.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      try {
        while (totalBytes < maxReadBytes) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const remaining = maxReadBytes - totalBytes;
          if (value.byteLength > remaining) {
            chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining));
            totalBytes += remaining;
            byteTruncated = true;
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          totalBytes += value.byteLength;
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }
      text = Buffer.concat(chunks, totalBytes).toString('utf8');
    } else {
      text = await response.text();
    }
    return {
      response,
      text: text.slice(0, maxBytes),
      truncated: byteTruncated || text.length > maxBytes
    };
  };

  const renderWebPage = async (url, waitMs = 1500, callerSignal) => {
    const initialUrl = (await assertAllowedUrl(url)).toString();
    if (callerSignal?.aborted) {
      throw new Error('web_fetch aborted.');
    }
    const executablePath = resolveChromeExecutable(chromePath);
    if (!executablePath) {
      throw new Error('没有找到 Chrome，请设置 CHROME_PATH。');
    }

    const browser = await chromium.launch({ headless: true, executablePath });
    if (callerSignal?.aborted) {
      await browser.close().catch(() => {});
      throw new Error('web_fetch aborted.');
    }
    const onAbort = () => {
      browser.close().catch(() => {});
    };
    if (callerSignal) callerSignal.addEventListener('abort', onAbort, { once: true });

    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      /** @type {Error | null} */
      let blockedNavError = null;
      await page.route('**/*', async (route) => {
        const req = route.request();
        const reqUrl = req.url();
        let parsedReq;
        try {
          parsedReq = new URL(reqUrl);
        } catch {
          await route.abort('blockedbyclient');
          return;
        }
        if (parsedReq.protocol === 'about:' || parsedReq.protocol === 'data:' || parsedReq.protocol === 'blob:') {
          await route.continue();
          return;
        }
        try {
          await assertAllowedUrl(reqUrl);
        } catch (err) {
          if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
            blockedNavError = err instanceof Error ? err : new Error(String(err));
          }
          await route.abort('blockedbyclient');
          return;
        }
        await route.continue();
      });

      try {
        await page.goto(initialUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      } catch (err) {
        if (blockedNavError) throw blockedNavError;
        throw err;
      }
      if (blockedNavError) throw blockedNavError;
      await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
      if (blockedNavError) throw blockedNavError;
      await page.waitForTimeout(Math.min(Math.max(Number(waitMs) || 1500, 0), 5_000));
      const finalUrl = page.url();
      if (/^https?:/i.test(finalUrl)) {
        await assertAllowedUrl(finalUrl);
      }
      const title = await page.title();
      const content = await page.locator('body').innerText({ timeout: 5_000 });
      return {
        url,
        finalUrl,
        title,
        content: content.slice(0, 100 * 1024),
        truncated: content.length > 100 * 1024
      };
    } finally {
      if (callerSignal) callerSignal.removeEventListener('abort', onAbort);
      await browser.close().catch(() => {});
    }
  };

  return [
    {
      name: 'web_fetch',
      label: 'Web Fetch',
      description: 'Fetch a webpage and execute JavaScript by default, useful for SPA pages. Set renderJavaScript false to get raw HTML.',
      promptSnippet: 'web_fetch: Fetch a webpage via headless Chrome (or raw HTML when renderJavaScript=false).',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          renderJavaScript: { type: 'boolean' },
          waitMs: { type: 'number' }
        },
        required: ['url'],
        additionalProperties: false
      },
      execute: async ({ url, renderJavaScript = true, waitMs = 1500 }, ctx = {}) => {
        if (renderJavaScript !== false) {
          return renderWebPage(url, waitMs, ctx?.signal);
        }
        const result = await fetchText(url, 50 * 1024, ctx?.signal);
        return {
          url,
          status: result.response.status,
          contentType: result.response.headers.get('content-type'),
          truncated: result.truncated,
          content: result.text
        };
      }
    },
    {
      name: 'web_search',
      label: 'Web Search',
      description: 'Search the public web using the configured provider (Tavily, Brave, Serper, SearXNG, or DuckDuckGo Instant Answer fallback).',
      promptSnippet: 'web_search: Search the web (supports auto, tavily, brave, serper, searxng, duckduckgo).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          maxResults: { type: 'number' },
          provider: {
            type: 'string',
            enum: [...SEARCH_PROVIDERS]
          }
        },
        required: ['query'],
        additionalProperties: false
      },
      execute: async ({ query, maxResults = 5, provider }, ctx = {}) => {
        const trimmedQuery = cleanString(query);
        let selectedProvider = 'auto';
        const secrets = [
          cleanString(process.env.TAVILY_API_KEY),
          cleanString(process.env.BRAVE_API_KEY),
          cleanString(process.env.SERPER_API_KEY)
        ].filter(Boolean);
        try {
          const rawLive = typeof getSearchConfig === 'function' ? (getSearchConfig() || {}) : {};
          const mergedConfig = {
            provider: provider !== undefined ? provider : (rawLive.provider ?? 'auto'),
            tavilyApiKey: cleanString(rawLive.tavilyApiKey) || cleanString(process.env.TAVILY_API_KEY),
            braveApiKey: cleanString(rawLive.braveApiKey) || cleanString(process.env.BRAVE_API_KEY),
            serperApiKey: cleanString(rawLive.serperApiKey) || cleanString(process.env.SERPER_API_KEY),
            searxngUrl: cleanString(rawLive.searxngUrl) || cleanString(process.env.SEARXNG_BASE_URL)
          };
          secrets.push(
            mergedConfig.tavilyApiKey,
            mergedConfig.braveApiKey,
            mergedConfig.serperApiKey
          );
          const safeQuery = redactSecrets(trimmedQuery, secrets);
          if (!trimmedQuery) {
            return {
              content: 'Search query must be a non-empty string.',
              details: { provider: 'auto', query: '', count: 0, results: [] },
              isError: true
            };
          }
          selectedProvider = resolveSearchProvider(mergedConfig);
          const limit = normalizeMaxResults(maxResults);
          let outcome;
          if (selectedProvider === 'tavily') {
            outcome = await searchTavily(trimmedQuery, {
              apiKey: mergedConfig.tavilyApiKey,
              maxResults: limit,
              signal: ctx?.signal
            });
          } else if (selectedProvider === 'brave') {
            outcome = await searchBrave(trimmedQuery, {
              apiKey: mergedConfig.braveApiKey,
              maxResults: limit,
              signal: ctx?.signal
            });
          } else if (selectedProvider === 'serper') {
            outcome = await searchSerper(trimmedQuery, {
              apiKey: mergedConfig.serperApiKey,
              maxResults: limit,
              signal: ctx?.signal
            });
          } else if (selectedProvider === 'searxng') {
            outcome = await searchSearxng(trimmedQuery, {
              baseUrl: mergedConfig.searxngUrl,
              maxResults: limit,
              signal: ctx?.signal
            });
          } else {
            outcome = await searchDuckDuckGo(trimmedQuery, {
              maxResults: limit,
              signal: ctx?.signal
            });
          }
          const results = (outcome.results || []).map((item) => ({
            title: redactSecrets(item.title, secrets),
            url: redactSecrets(item.url, secrets),
            snippet: redactSecrets(item.snippet, secrets)
          }));
          const note = outcome.note ? redactSecrets(outcome.note, secrets) : undefined;
          const details = {
            provider: selectedProvider,
            query: safeQuery,
            count: results.length,
            results,
            ...(note ? { note } : {})
          };
          return {
            content: redactSecrets(formatSearchContent(details), secrets),
            details,
            isError: false
          };
        } catch (err) {
          const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), secrets);
          const safeQuery = redactSecrets(trimmedQuery, secrets);
          return {
            content: `Web search failed (${selectedProvider}): ${safeMsg}`,
            details: {
              provider: selectedProvider,
              query: safeQuery,
              count: 0,
              results: [],
              note: safeMsg
            },
            isError: true
          };
        }
      }
    },
    {
      name: 'get_weather',
      label: 'Get Weather',
      description: 'Get current weather from wttr.in for a city or location.',
      promptSnippet: 'get_weather: Fetch current weather from wttr.in.',
      parameters: {
        type: 'object',
        properties: { location: { type: 'string' } },
        required: ['location'],
        additionalProperties: false
      },
      execute: async ({ location }, ctx = {}) => {
        const result = await fetchText(
          `https://wttr.in/${encodeURIComponent(location)}?format=j1`,
          100 * 1024,
          ctx?.signal
        );
        const data = JSON.parse(result.text);
        const current = data.current_condition?.[0];
        return {
          location,
          temperatureC: current?.temp_C,
          feelsLikeC: current?.FeelsLikeC,
          humidity: current?.humidity,
          description: current?.weatherDesc?.[0]?.value,
          windKph: current?.windspeedKmph
        };
      }
    }
  ];
}
