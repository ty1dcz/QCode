// Layer 3 helper: retryable error classification, secret redaction, and per-session trace sanitization/ring buffer.
import { isRetryableModelError as baseIsRetryableModelError } from './automation.js';

export const RUNTIME_RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
export const RUNTIME_RETRYABLE_STATUS_RE = /\b(?:408|429|500|502|503|504)\b/;
export const RUNTIME_RETRYABLE_MESSAGE_RE = /terminated|fetch[\s_-]*failed|econnreset|etimedout|epipe|socket[\s_-]*hang[\s_-]*up|und_err_|other[\s_-]*side[\s_-]*closed|idle[\s_-]*timeout|rate[\s_-]*limit|overloaded|timeout|timed[\s_-]*out/i;
export const RUNTIME_RETRYABLE_CODE_RE = /^(?:ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR_[A-Z0-9_]*)$/i;

export const MAX_SESSION_TRACES = 100;
export const MAX_TRACE_SESSIONS = 100;
export const TRACE_SENSITIVE_KEY_RE = /^(?:api[_-]?key|x-api-key|x-auth-token|authorization|proxy-authorization|bearer|cookie|set-cookie|secret|password|passwd|credential|auth[_-]?header|token|access[_-]?token|refresh[_-]?token)$/i;

export const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\btvly-[A-Za-z0-9_-]{8,}\b/gi,
  /\bBSA-[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\b([A-Za-z0-9_]*(?:API[_-]?KEY|AUTH[_-]?TOKEN|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|CLIENT[_-]?SECRET|SECRET|PASSWORD|PASSWD)[A-Za-z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'`;,&]+)/gi,
  /([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'`;,&]+)/g
];

/**
 * Classify transient provider/network errors eligible for fallback retry.
 * Extends `automation.js`'s classifier with stream drops and HTTP 408 while walking `error.cause`.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isRetryableModelError(err) {
  if (baseIsRetryableModelError(err)) return true;
  if (!err) return false;
  if (typeof err === 'string') {
    return RUNTIME_RETRYABLE_STATUS_RE.test(err) || RUNTIME_RETRYABLE_MESSAGE_RE.test(err);
  }
  if (typeof err !== 'object') return false;
  const seen = new Set();
  let cur = /** @type {Record<string, any> | null | undefined} */ (err);
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    for (const status of [cur.status, cur.statusCode, cur.httpStatus, cur.response?.status]) {
      const num = Number(status);
      if (Number.isInteger(num) && RUNTIME_RETRYABLE_STATUSES.has(num)) return true;
    }
    for (const code of [cur.code, cur.errno]) {
      if (typeof code === 'string' && RUNTIME_RETRYABLE_CODE_RE.test(code.trim())) return true;
    }
    for (const text of [cur.name, cur.message, cur.error?.message]) {
      if (typeof text === 'string' && text && (RUNTIME_RETRYABLE_STATUS_RE.test(text) || RUNTIME_RETRYABLE_MESSAGE_RE.test(text))) {
        return true;
      }
    }
    cur = cur.cause;
  }
  return false;
}

/**
 * Enrich bare `terminated` / `fetch failed` error messages with `error.cause` code/message when absent.
 * @param {any} error
 * @returns {string}
 */
export function formatRuntimeErrorMessage(error) {
  const base = String(error?.message ?? error ?? 'Unknown error').trim() || 'Unknown error';
  const lower = base.toLowerCase();
  if (lower === 'terminated' || lower === 'fetch failed') {
    const causeCode = typeof error?.cause?.code === 'string' ? error.cause.code.trim() : '';
    const causeMsg = typeof error?.cause?.message === 'string' ? error.cause.message.trim() : '';
    const details = [];
    if (causeCode && !lower.includes(causeCode.toLowerCase())) {
      details.push(causeCode);
    }
    if (causeMsg && !lower.includes(causeMsg.toLowerCase()) && causeMsg.toLowerCase() !== causeCode.toLowerCase()) {
      details.push(causeMsg);
    }
    if (details.length > 0) {
      return `${base} (${details.join(': ')})`;
    }
  }
  return base;
}

/**
 * Check whether an error represents a user/request abort.
 * @param {any} error
 * @returns {boolean}
 */
export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

export function redactSecrets(text) {
  let result = String(text ?? '');
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, (match, g1) => {
      if (/^Bearer\s+/i.test(match)) return 'Bearer [REDACTED]';
      if (/^Basic\s+/i.test(match)) return 'Basic [REDACTED]';
      if (match.includes('=') && g1) return `${g1}=[REDACTED]`;
      return '[REDACTED]';
    });
  }
  return result;
}

export function sanitizeTraceValue(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const redacted = redactSecrets(value);
    return redacted.length > 4000 ? `${redacted.slice(0, 3999)}…` : redacted;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return undefined;
  if (seen.has(value) || depth >= 6) return '[Truncated]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeTraceValue(item, seen, depth + 1));
  }
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (TRACE_SENSITIVE_KEY_RE.test(k)) {
      continue;
    }
    const sanitized = sanitizeTraceValue(v, seen, depth + 1);
    if (sanitized !== undefined) {
      out[k] = sanitized;
    }
  }
  return out;
}

export function sanitizeTrace(rawTrace) {
  const base = rawTrace && typeof rawTrace === 'object' && !Array.isArray(rawTrace)
    ? sanitizeTraceValue(rawTrace)
    : { value: sanitizeTraceValue(rawTrace) };
  if (base && typeof base === 'object' && !Array.isArray(base)) {
    return {
      ...base,
      timestamp: base.timestamp ?? Date.now()
    };
  }
  return { timestamp: Date.now() };
}

/**
 * Append a sanitized trace to a per-session ring buffer map with bounded LRU session eviction.
 * @param {Map<string, Array<Record<string, any>>>} traceMap
 * @param {string} sessionId
 * @param {any} trace
 * @param {number} [maxTraces]
 * @param {number} [maxSessions]
 */
export function recordTraceInMap(
  traceMap,
  sessionId,
  trace,
  maxTraces = MAX_SESSION_TRACES,
  maxSessions = MAX_TRACE_SESSIONS
) {
  const id = String(sessionId || '').trim() || 'default';
  const sanitized = sanitizeTrace(trace);
  let bucket = traceMap.get(id);
  if (bucket) {
    // Refresh LRU recency.
    traceMap.delete(id);
    traceMap.set(id, bucket);
  } else {
    bucket = [];
    traceMap.set(id, bucket);
  }
  bucket.push(sanitized);
  if (bucket.length > maxTraces) {
    bucket.splice(0, bucket.length - maxTraces);
  }
  const sessionCap = Math.max(1, Math.floor(Number(maxSessions) || MAX_TRACE_SESSIONS));
  while (traceMap.size > sessionCap) {
    const oldestKey = traceMap.keys().next().value;
    if (oldestKey === undefined || oldestKey === id) break;
    traceMap.delete(oldestKey);
  }
  return sanitized;
}

/**
 * Read a shallow copy of traces recorded for a session.
 * @param {Map<string, Array<Record<string, any>>>} traceMap
 * @param {string} sessionId
 */
export function getTracesFromMap(traceMap, sessionId) {
  const id = String(sessionId || '').trim() || 'default';
  const traces = traceMap.get(id);
  return {
    sessionId: id,
    traces: traces ? [...traces] : []
  };
}

/**
 * Clear traces recorded for a session.
 * @param {Map<string, Array<Record<string, any>>>} traceMap
 * @param {string} sessionId
 */
export function clearTracesInMap(traceMap, sessionId) {
  const id = String(sessionId || '').trim() || 'default';
  traceMap.delete(id);
  return {
    ok: true,
    sessionId: id
  };
}
