// Layer 3 helper: runtime settings validation, metadata JSON persistence, search/CDP/model profile helpers.
import { randomUUID } from 'node:crypto';
import { resolveSearchProvider, SEARCH_PROVIDERS } from '../tools/pack-web.js';
import { validateCdpEndpoint } from '../tools/pack-cdp.js';
import { openSecret } from './secret-box.js';
import { redactSecrets } from './redaction-trace.js';

export const VALID_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const VALID_API_PROTOCOLS = new Set(['chat_completions', 'responses', 'anthropic_messages', 'gemini_native']);
export const META_MODEL_SETTINGS_KEY = 'model_settings';
export const META_MODEL_PROFILES_KEY = 'model_profiles';
export const META_PERMISSION_MODE_KEY = 'permission_mode';
export const META_WEB_SEARCH_CONFIG_KEY = 'web_search_config';
export const META_CDP_CONFIG_KEY = 'cdp_config';
export const META_RUNTIME_SETTINGS_KEY = 'runtime_settings';
export const DEFAULT_MAX_TOOL_ROUNDS = 0;
export const MIN_MAX_TOOL_ROUNDS = 10;
export const MAX_MAX_TOOL_ROUNDS = 1000;
export const MAX_EXEC_POLICY_RULES = 50;
const MAX_EXEC_POLICY_PREFIX_ITEMS = 12;
const MAX_EXEC_POLICY_REASON_LEN = 200;
const MAX_EXEC_POLICY_ID_LEN = 64;
const VALID_EXEC_POLICY_DECISIONS = new Set(['allow', 'prompt', 'forbidden']);
export const SEARCH_PROVIDER_SET = new Set(SEARCH_PROVIDERS);

export function normalizeBaseUrl(raw) {
  const str = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!str || /[\x00-\x1f\x7f]/.test(str)) {
    const err = new Error('Base URL must be a valid http:// or https:// URL.');
    err.statusCode = 400;
    err.code = 'INVALID_BASE_URL';
    throw err;
  }
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    const err = new Error('Base URL must be a valid http:// or https:// URL.');
    err.statusCode = 400;
    err.code = 'INVALID_BASE_URL';
    throw err;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error('Base URL must start with http:// or https://.');
    err.statusCode = 400;
    err.code = 'INVALID_BASE_URL';
    throw err;
  }
  if (parsed.username || parsed.password) {
    const err = new Error('Base URL must not embed credentials.');
    err.statusCode = 400;
    err.code = 'INVALID_BASE_URL';
    throw err;
  }
  return str;
}

export function urlOriginKey(rawUrl) {
  try {
    return new URL(String(rawUrl || '')).origin.toLowerCase();
  } catch {
    return '';
  }
}

export function maskApiKey(key) {
  const k = String(key ?? '').trim();
  if (!k) return '';
  if (k.length <= 8) return `${k.slice(0, 2)}***`;
  return `${k.slice(0, 3)}***${k.slice(-4)}`;
}

export function normalizeOptionalApiProtocol(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!normalized) return '';
  if (!VALID_API_PROTOCOLS.has(normalized)) {
    const err = new Error('apiProtocol must be "chat_completions", "responses", "anthropic_messages", or "gemini_native".');
    err.statusCode = 400;
    err.code = 'INVALID_API_PROTOCOL_SETTING';
    throw err;
  }
  return normalized;
}

export function sanitizeProfilePublic(profile) {
  return {
    id: profile.id,
    name: profile.name,
    baseUrl: profile.baseUrl,
    model: profile.model,
    apiProtocol: profile.apiProtocol || '',
    hasApiKey: Boolean(profile.apiKey),
    apiKeyMasked: maskApiKey(profile.apiKey),
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}

export function normalizeOptionalSessionMode(mode) {
  if (mode === undefined || mode === null || mode === '') return undefined;
  const normalized = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  if (normalized !== 'chat' && normalized !== 'project') {
    const err = new Error('Invalid mode. Must be "chat" or "project".');
    err.statusCode = 400;
    err.code = 'INVALID_SESSION_MODE';
    throw err;
  }
  return normalized;
}

/**
 * Normalize and validate a thinking level value.
 * @param {any} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function normalizeThinkingLevel(value, fallback = 'off') {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  return VALID_THINKING_LEVELS.has(normalized) ? normalized : fallback;
}

export function clampMaxToolRounds(raw, fallback = DEFAULT_MAX_TOOL_ROUNDS) {
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    const fb = Number(fallback);
    if (!Number.isFinite(fb) || fb <= 0) return 0;
    return Math.max(MIN_MAX_TOOL_ROUNDS, Math.min(MAX_MAX_TOOL_ROUNDS, Math.round(fb)));
  }
  const rounded = Math.round(num);
  if (rounded <= 0) return 0;
  return Math.max(MIN_MAX_TOOL_ROUNDS, Math.min(MAX_MAX_TOOL_ROUNDS, rounded));
}

export function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function isBlockedSearxngHost(rawHostname) {
  const host = String(rawHostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === '0.0.0.0' ||
    host === '::' ||
    host === '0:0:0:0:0:0:0:0' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'fd00:ec2::254'
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 169 && b === 254) return true;
    if (host === '0.0.0.0') return true;
  }
  const mappedHexMatch = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedHexMatch) {
    const hi = parseInt(mappedHexMatch[1], 16);
    const lo = parseInt(mappedHexMatch[2], 16);
    if (hi === 0xa9fe || (hi === 0 && lo === 0)) return true;
  }
  const mappedDotMatch = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (mappedDotMatch) {
    const a = Number(mappedDotMatch[1]);
    const b = Number(mappedDotMatch[2]);
    if (a === 169 && b === 254) return true;
    if (a === 0 && b === 0 && Number(mappedDotMatch[3]) === 0 && Number(mappedDotMatch[4]) === 0) return true;
  }
  if (host.includes(':')) {
    const firstHextetStr = host.split(':')[0];
    if (firstHextetStr) {
      const firstHextet = parseInt(firstHextetStr, 16);
      if (Number.isInteger(firstHextet) && firstHextet >= 0xfe80 && firstHextet <= 0xfebf) {
        return true;
      }
    }
  }
  return false;
}

export function normalizeSearxngUrlInput(rawUrl) {
  const str = String(rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!str) return '';
  if (/[\x00-\x1f\x7f]/.test(str)) {
    const err = new Error('SearXNG URL must not contain control characters.');
    err.statusCode = 400;
    err.code = 'INVALID_SEARCH_CONFIG';
    throw err;
  }
  const schemeEnd = str.indexOf('://');
  const authorityRest = schemeEnd >= 0 ? str.slice(schemeEnd + 3) : str;
  const authorityEnd = authorityRest.search(/[/?#]/);
  const rawAuthority = authorityEnd >= 0 ? authorityRest.slice(0, authorityEnd) : authorityRest;
  if (rawAuthority.includes('\\')) {
    const err = new Error('SearXNG URL authority must not contain backslashes.');
    err.statusCode = 400;
    err.code = 'INVALID_SEARCH_CONFIG';
    throw err;
  }
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    const err = new Error('SearXNG URL must be a valid http:// or https:// URL.');
    err.statusCode = 400;
    err.code = 'INVALID_SEARCH_CONFIG';
    throw err;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error('SearXNG URL must use http:// or https://.');
    err.statusCode = 400;
    err.code = 'INVALID_SEARCH_CONFIG';
    throw err;
  }
  if (parsed.username || parsed.password || rawAuthority.includes('@')) {
    const err = new Error('SearXNG URL must not embed credentials.');
    err.statusCode = 400;
    err.code = 'INVALID_SEARCH_CONFIG';
    throw err;
  }
  if (isBlockedSearxngHost(parsed.hostname)) {
    const err = new Error(`SearXNG URL host is blocked for security: ${parsed.hostname}`);
    err.statusCode = 400;
    err.code = 'INVALID_SEARCH_CONFIG';
    throw err;
  }
  return str;
}

export function readMetaJson(dbHandle, key, fallback) {
  try {
    const db = dbHandle?.db;
    if (!db) return fallback;
    const row = db.prepare('SELECT v FROM meta WHERE k = ?').get(key);
    if (!row?.v) return fallback;
    return JSON.parse(row.v);
  } catch {
    return fallback;
  }
}

export function writeMetaJson(dbHandle, key, value) {
  try {
    const db = dbHandle?.db;
    if (!db) return;
    db.prepare(`
      INSERT INTO meta (k, v) VALUES (?, ?)
      ON CONFLICT(k) DO UPDATE SET v = excluded.v
    `).run(key, JSON.stringify(value));
  } catch (err) {
    console.warn(`[runtime] Failed to persist meta "${key}": ${err?.message || err}`);
  }
}

export function normalizeValidatedCdpEndpoint(rawEndpoint, allowNonLoopback) {
  try {
    const validated = validateCdpEndpoint(rawEndpoint, { allowNonLoopback: Boolean(allowNonLoopback) });
    if (typeof validated === 'string' && validated.trim()) {
      return validated.trim();
    }
    if (validated && typeof validated === 'object') {
      if (validated.ok === false) {
        const err = new Error(validated.error || 'Invalid CDP endpoint.');
        err.statusCode = 400;
        err.code = 'INVALID_CDP_CONFIG';
        throw err;
      }
      const candidate = validated.endpoint || validated.url;
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
    }
    return String(rawEndpoint ?? '').trim();
  } catch (err) {
    if (err && typeof err === 'object' && !err.statusCode) {
      err.statusCode = 400;
      err.code = err.code || 'INVALID_CDP_CONFIG';
    }
    throw err;
  }
}

export function buildPublicSearchConfig(webSearchConfig, effectiveConfig) {
  let resolvedProvider = 'duckduckgo';
  try {
    resolvedProvider = resolveSearchProvider(effectiveConfig);
  } catch {
    resolvedProvider = 'duckduckgo';
  }
  return {
    provider: webSearchConfig.provider || 'auto',
    providers: [...SEARCH_PROVIDERS],
    resolvedProvider,
    hasTavilyApiKey: Boolean(webSearchConfig.tavilyApiKey),
    tavilyApiKeyMasked: maskApiKey(webSearchConfig.tavilyApiKey),
    tavilyEnvConfigured: Boolean(String(process.env.TAVILY_API_KEY || '').trim()),
    hasBraveApiKey: Boolean(webSearchConfig.braveApiKey),
    braveApiKeyMasked: maskApiKey(webSearchConfig.braveApiKey),
    braveEnvConfigured: Boolean(String(process.env.BRAVE_API_KEY || '').trim()),
    hasSerperApiKey: Boolean(webSearchConfig.serperApiKey),
    serperApiKeyMasked: maskApiKey(webSearchConfig.serperApiKey),
    serperEnvConfigured: Boolean(String(process.env.SERPER_API_KEY || '').trim()),
    searxngUrl: webSearchConfig.searxngUrl || '',
    searxngEnvConfigured: Boolean(String(process.env.SEARXNG_BASE_URL || '').trim())
  };
}

export function applySearchConfigPatch(currentConfig, patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    const err = new Error('Search config patch must be an object.');
    err.statusCode = 400;
    err.code = 'INVALID_SEARCH_CONFIG';
    throw err;
  }

  const next = { ...currentConfig };
  if (patch.provider !== undefined) {
    const provider = typeof patch.provider === 'string' ? patch.provider.trim().toLowerCase() : '';
    if (!SEARCH_PROVIDER_SET.has(provider)) {
      const err = new Error(`Invalid search provider. Must be one of: ${SEARCH_PROVIDERS.join(', ')}.`);
      err.statusCode = 400;
      err.code = 'INVALID_SEARCH_CONFIG';
      throw err;
    }
    next.provider = provider;
  }

  const applyApiKey = (field, clearField) => {
    if (patch[clearField] === true || patch[field] === null) {
      next[field] = '';
    } else if (typeof patch[field] === 'string' && patch[field].trim()) {
      next[field] = patch[field].trim();
    }
  };
  applyApiKey('tavilyApiKey', 'clearTavilyApiKey');
  applyApiKey('braveApiKey', 'clearBraveApiKey');
  applyApiKey('serperApiKey', 'clearSerperApiKey');

  if (patch.clearSearxngUrl === true || patch.searxngUrl === null || patch.searxngUrl === '') {
    next.searxngUrl = '';
  } else if (patch.searxngUrl !== undefined) {
    if (typeof patch.searxngUrl !== 'string') {
      const err = new Error('searxngUrl must be a string.');
      err.statusCode = 400;
      err.code = 'INVALID_SEARCH_CONFIG';
      throw err;
    }
    next.searxngUrl = normalizeSearxngUrlInput(patch.searxngUrl);
  }
  return next;
}

function invalidExecPolicyRulesError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = 'INVALID_EXEC_POLICY_RULES';
  return err;
}

/**
 * Validate and normalize custom Codex-style execpolicy prefix rules.
 *
 * @param {unknown} rawRules
 * @returns {Array<{ id: string, decision: 'allow' | 'prompt' | 'forbidden', prefix: string[], reason?: string }>}
 */
export function validateExecPolicyRules(rawRules) {
  if (!Array.isArray(rawRules)) {
    throw invalidExecPolicyRulesError('execPolicyRules must be an array.');
  }
  if (rawRules.length > MAX_EXEC_POLICY_RULES) {
    throw invalidExecPolicyRulesError(`execPolicyRules must contain at most ${MAX_EXEC_POLICY_RULES} rules.`);
  }

  const usedIds = new Set();
  const normalized = [];

  for (let i = 0; i < rawRules.length; i += 1) {
    const rule = rawRules[i];
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      throw invalidExecPolicyRulesError(`execPolicyRules[${i}] must be an object.`);
    }

    const decision = typeof rule.decision === 'string' ? rule.decision.trim().toLowerCase() : '';
    if (!VALID_EXEC_POLICY_DECISIONS.has(decision)) {
      throw invalidExecPolicyRulesError(`execPolicyRules[${i}].decision must be "allow", "prompt", or "forbidden".`);
    }

    if (
      !Array.isArray(rule.prefix) ||
      rule.prefix.length === 0 ||
      rule.prefix.length > MAX_EXEC_POLICY_PREFIX_ITEMS
    ) {
      throw invalidExecPolicyRulesError(
        `execPolicyRules[${i}].prefix must be an array with 1 to ${MAX_EXEC_POLICY_PREFIX_ITEMS} items.`
      );
    }

    const prefix = [];
    for (let j = 0; j < rule.prefix.length; j += 1) {
      const rawToken = rule.prefix[j];
      if (typeof rawToken !== 'string') {
        throw invalidExecPolicyRulesError(`execPolicyRules[${i}].prefix[${j}] must be a non-empty string.`);
      }
      if (/[\0\r\n]/.test(rawToken)) {
        throw invalidExecPolicyRulesError(`execPolicyRules[${i}].prefix[${j}] must be a single-line string without NUL/CR/LF.`);
      }
      const token = rawToken.trim();
      if (!token) {
        throw invalidExecPolicyRulesError(`execPolicyRules[${i}].prefix[${j}] must be a non-empty string.`);
      }
      prefix.push(token);
    }

    if (rule.reason !== undefined && rule.reason !== null && typeof rule.reason !== 'string') {
      throw invalidExecPolicyRulesError(`execPolicyRules[${i}].reason must be a string.`);
    }
    const reason = typeof rule.reason === 'string'
      ? rule.reason.replace(/[\0\r\n]+/g, ' ').trim().slice(0, MAX_EXEC_POLICY_REASON_LEN)
      : '';

    const rawId = typeof rule.id === 'string' ? rule.id.trim() : '';
    const sanitizedBase = rawId
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, MAX_EXEC_POLICY_ID_LEN) || `rule-${i + 1}`;
    let id = sanitizedBase;
    let suffix = 2;
    while (usedIds.has(id)) {
      const tag = `-${suffix}`;
      id = `${sanitizedBase.slice(0, MAX_EXEC_POLICY_ID_LEN - tag.length)}${tag}`;
      suffix += 1;
    }
    usedIds.add(id);

    /** @type {{ id: string, decision: 'allow' | 'prompt' | 'forbidden', prefix: string[], reason?: string }} */
    const entry = {
      id,
      decision: /** @type {'allow' | 'prompt' | 'forbidden'} */ (decision),
      prefix
    };
    if (reason) {
      entry.reason = reason;
    }
    normalized.push(entry);
  }

  return normalized;
}

export function applyRuntimeSettingsPatch(currentSettings, patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    const err = new Error('Runtime settings patch must be an object.');
    err.statusCode = 400;
    err.code = 'INVALID_RUNTIME_SETTINGS';
    throw err;
  }

  let nextMaxToolRounds = currentSettings.maxToolRounds;
  if (patch.maxToolRounds !== undefined) {
    if (
      patch.maxToolRounds === null ||
      patch.maxToolRounds === '' ||
      typeof patch.maxToolRounds === 'boolean' ||
      Array.isArray(patch.maxToolRounds)
    ) {
      const err = new Error(`maxToolRounds must be 0 (unlimited) or an integer between ${MIN_MAX_TOOL_ROUNDS} and ${MAX_MAX_TOOL_ROUNDS}.`);
      err.statusCode = 400;
      err.code = 'INVALID_MAX_TOOL_ROUNDS';
      throw err;
    }
    const n = Number(patch.maxToolRounds);
    if (!Number.isFinite(n) || n < 0) {
      const err = new Error(`maxToolRounds must be 0 (unlimited) or an integer between ${MIN_MAX_TOOL_ROUNDS} and ${MAX_MAX_TOOL_ROUNDS}.`);
      err.statusCode = 400;
      err.code = 'INVALID_MAX_TOOL_ROUNDS';
      throw err;
    }
    nextMaxToolRounds = clampMaxToolRounds(n, currentSettings.maxToolRounds);
  }

  let nextDeferred = Boolean(currentSettings.deferredToolsEnabled);
  if (patch.deferredToolsEnabled !== undefined) {
    if (typeof patch.deferredToolsEnabled !== 'boolean') {
      const err = new Error('deferredToolsEnabled must be a boolean.');
      err.statusCode = 400;
      err.code = 'INVALID_DEFERRED_TOOLS_SETTING';
      throw err;
    }
    nextDeferred = patch.deferredToolsEnabled;
  }

  const currentApiProtocol = VALID_API_PROTOCOLS.has(currentSettings.apiProtocol)
    ? currentSettings.apiProtocol
    : 'chat_completions';
  let nextApiProtocol = currentApiProtocol;
  if (patch.apiProtocol !== undefined) {
    if (!VALID_API_PROTOCOLS.has(patch.apiProtocol)) {
      const err = new Error('apiProtocol must be "chat_completions", "responses", "anthropic_messages", or "gemini_native".');
      err.statusCode = 400;
      err.code = 'INVALID_API_PROTOCOL_SETTING';
      throw err;
    }
    nextApiProtocol = patch.apiProtocol;
  }

  const currentExecPolicyRules = Array.isArray(currentSettings.execPolicyRules)
    ? currentSettings.execPolicyRules
    : [];
  let nextExecPolicyRules = currentExecPolicyRules;
  let execPolicyRulesChanged = false;
  if (patch.execPolicyRules !== undefined) {
    nextExecPolicyRules = validateExecPolicyRules(patch.execPolicyRules);
    execPolicyRulesChanged = JSON.stringify(nextExecPolicyRules) !== JSON.stringify(currentExecPolicyRules);
  }

  // Role-based model routing (research / worker / utility profile IDs)
  const sanitizeRouting = (raw) => {
    const src = raw && typeof raw === 'object' ? raw : {};
    const cleanId = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : null);
    return {
      researchProfileId: cleanId(src.researchProfileId),
      workerProfileId: cleanId(src.workerProfileId),
      utilityProfileId: cleanId(src.utilityProfileId)
    };
  };
  const currentRouting = sanitizeRouting(currentSettings.modelRouting);
  let nextRouting = currentRouting;
  if (patch.modelRouting !== undefined) {
    nextRouting = sanitizeRouting({ ...currentRouting, ...(patch.modelRouting && typeof patch.modelRouting === 'object' ? patch.modelRouting : {}) });
  }

  // Optional Docker sandbox config (preserves optional memoryLimit & pidsLimit when configured)
  const sanitizeDocker = (raw) => {
    const src = raw && typeof raw === 'object' ? raw : {};
    const img = typeof src.image === 'string' && /^[a-zA-Z0-9._/:@-]{1,128}$/.test(src.image.trim())
      ? src.image.trim()
      : 'node:22-slim';
    const out = {
      enabled: Boolean(src.enabled),
      image: img,
      networkDisabled: src.networkDisabled !== false,
      readOnlyRoot: src.readOnlyRoot === true
    };
    if (typeof src.memoryLimit === 'string' && /^\d+[mgk]$/i.test(src.memoryLimit.trim())) {
      out.memoryLimit = src.memoryLimit.trim();
    }
    if (src.pidsLimit !== undefined && src.pidsLimit !== null && src.pidsLimit !== '') {
      const pids = Number(src.pidsLimit);
      if (Number.isFinite(pids) && pids >= 16) {
        out.pidsLimit = Math.min(1024, Math.floor(pids));
      }
    }
    return out;
  };
  const currentDocker = sanitizeDocker(currentSettings.dockerSandbox);
  let nextDocker = currentDocker;
  if (patch.dockerSandbox !== undefined) {
    nextDocker = sanitizeDocker({
      ...currentDocker,
      ...(patch.dockerSandbox && typeof patch.dockerSandbox === 'object' ? patch.dockerSandbox : {})
    });
  }

  return {
    maxToolRounds: nextMaxToolRounds,
    deferredToolsEnabled: nextDeferred,
    deferredChanged: nextDeferred !== Boolean(currentSettings.deferredToolsEnabled),
    apiProtocol: nextApiProtocol,
    apiProtocolChanged: nextApiProtocol !== currentApiProtocol,
    execPolicyRules: nextExecPolicyRules,
    execPolicyRulesChanged,
    modelRouting: nextRouting,
    dockerSandbox: nextDocker
  };
}

export function parsePersistedModelProfiles(savedProfiles) {
  if (!Array.isArray(savedProfiles)) return [];
  return savedProfiles
    .filter((p) => p && typeof p.id === 'string' && typeof p.baseUrl === 'string' && typeof p.model === 'string')
    .map((p) => ({
      id: p.id,
      name: String(p.name || `${p.model}`).trim().slice(0, 80),
      baseUrl: p.baseUrl,
      model: p.model,
      apiProtocol: typeof p.apiProtocol === 'string' && VALID_API_PROTOCOLS.has(p.apiProtocol) ? p.apiProtocol : '',
      apiKey: typeof p.apiKey === 'string' ? openSecret(p.apiKey) : '',
      createdAt: p.createdAt || new Date().toISOString(),
      updatedAt: p.updatedAt || new Date().toISOString(),
    }));
}

export function buildModelProfileRecord({
  input = {},
  existingProfile = null,
  currentBaseUrl,
  currentApiKey,
  envBaseUrl,
  envApiKey
}) {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (!model) {
    const err = new Error('model is required');
    err.statusCode = 400;
    throw err;
  }
  const rawName = typeof input.name === 'string' ? input.name.trim() : '';
  let hostLabel = '';
  try { hostLabel = new URL(baseUrl).host; } catch { /* ignore */ }
  const name = (rawName || `${model}${hostLabel ? ` @ ${hostLabel}` : ''}`).slice(0, 80);
  const now = new Date().toISOString();

  let apiKey = existingProfile ? existingProfile.apiKey : '';
  if (input.clearApiKey === true) {
    apiKey = '';
  } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
    apiKey = input.apiKey.trim();
  } else if (existingProfile) {
    const originChanged = urlOriginKey(baseUrl) !== urlOriginKey(existingProfile.baseUrl);
    if (originChanged && input.useCurrentKey !== true) {
      apiKey = '';
    }
  } else {
    if (input.useCurrentKey === true || urlOriginKey(baseUrl) === urlOriginKey(currentBaseUrl)) {
      apiKey = currentApiKey || '';
    } else if (urlOriginKey(baseUrl) === urlOriginKey(envBaseUrl)) {
      apiKey = envApiKey || '';
    }
  }

  const apiProtocol = input.apiProtocol !== undefined
    ? normalizeOptionalApiProtocol(input.apiProtocol)
    : (existingProfile?.apiProtocol || '');

  return {
    id: existingProfile ? existingProfile.id : `mp_${randomUUID().slice(0, 8)}`,
    name,
    baseUrl,
    model,
    apiProtocol,
    apiKey,
    createdAt: existingProfile ? existingProfile.createdAt : now,
    updatedAt: now,
  };
}

async function readBoundedResponseText(resp, maxBytes = 256 * 1024) {
  if (!resp?.body || typeof resp.body.getReader !== 'function') {
    const raw = await resp.text();
    return raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      total += value.byteLength;
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Probe an OpenAI-compatible endpoint (`GET <baseUrl>/models`) with an 8s timeout.
 */
export async function probeModelConnection({
  baseUrl,
  apiKey,
  useCurrentKey = false,
  currentBaseUrl,
  currentApiKey,
  envBaseUrl,
  envApiKey
} = {}) {
  const targetBaseUrl = baseUrl !== undefined && String(baseUrl).trim()
    ? normalizeBaseUrl(baseUrl)
    : currentBaseUrl;

  let parsedTarget;
  try {
    parsedTarget = new URL(targetBaseUrl);
  } catch {
    const err = new Error('Base URL must be a valid http:// or https:// URL.');
    err.statusCode = 400;
    err.code = 'INVALID_BASE_URL';
    throw err;
  }
  if (isBlockedSearxngHost(parsedTarget.hostname)) {
    const err = new Error(`Model endpoint host is blocked for security: ${parsedTarget.hostname}`);
    err.statusCode = 400;
    err.code = 'BLOCKED_HOST';
    throw err;
  }

  let effectiveKey = '';
  if (typeof apiKey === 'string' && apiKey.trim()) {
    effectiveKey = apiKey.trim();
  } else if (useCurrentKey || urlOriginKey(targetBaseUrl) === urlOriginKey(currentBaseUrl)) {
    effectiveKey = currentApiKey || '';
  } else if (urlOriginKey(targetBaseUrl) === urlOriginKey(envBaseUrl)) {
    effectiveKey = envApiKey || '';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  timer.unref?.();
  const startedAt = Date.now();
  try {
    const resp = await fetch(`${targetBaseUrl}/models`, {
      method: 'GET',
      headers: {
        ...(effectiveKey ? { Authorization: `Bearer ${effectiveKey}` } : {}),
      },
      redirect: 'error',
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;
    const text = await readBoundedResponseText(resp, 256 * 1024);
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
    if (!resp.ok) {
      const msg = redactSecrets(json?.error?.message || json?.message || text.slice(0, 200) || `HTTP ${resp.status}`);
      return { ok: false, status: resp.status, latencyMs, models: [], error: msg };
    }
    const list = Array.isArray(json?.data)
      ? json.data
      : Array.isArray(json?.models)
        ? json.models
        : [];
    const models = [];
    for (const item of list) {
      const id = typeof item === 'string' ? item : item?.id || item?.name;
      if (typeof id === 'string' && id.trim() && !models.includes(id.trim())) {
        models.push(id.trim());
        if (models.length >= 100) break;
      }
    }
    return { ok: true, status: resp.status, latencyMs, models };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - startedAt,
      models: [],
      error: err?.name === 'AbortError' ? '连接超时 (8s)' : (err?.message || String(err)),
    };
  } finally {
    clearTimeout(timer);
  }
}
