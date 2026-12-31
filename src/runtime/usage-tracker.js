// Per-model capability metadata (context window, Vision, Thinking, pricing)
// and SQLite token/cost usage tracking. Zero external dependencies.
import { randomUUID } from 'node:crypto';
import { normalizeUsage } from '../ai/types.js';

const META_MODEL_OVERRIDES_KEY = 'model_meta_overrides';
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128000;
const MIN_CONTEXT_WINDOW_TOKENS = 1024;
const MAX_CONTEXT_WINDOW_TOKENS = 10_000_000;
const DEFAULT_SUMMARY_DAYS = 30;
const MIN_SUMMARY_DAYS = 1;
const MAX_SUMMARY_DAYS = 365;
const MS_PER_DAY = 86_400_000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_USAGE_SOURCES = new Set(['chat', 'compact', 'classify', 'subagent']);
const DEFAULT_CACHE_CREATION_MULTIPLIER = 1.25;

/**
 * @typedef {Object} ModelMeta
 * @property {number} contextWindowTokens
 * @property {boolean} supportsVision
 * @property {boolean} supportsThinking
 * @property {number | null} inputPricePer1M
 * @property {number | null} outputPricePer1M
 * @property {number | null} cachedPricePer1M
 * @property {number | null} cacheCreationPricePer1M
 */

/**
 * @typedef {ModelMeta & { model: string, presetMatch: string | null, hasOverride: boolean }} ResolvedModelMeta
 */

const FALLBACK_MODEL_META = Object.freeze({
  contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
  supportsVision: false,
  supportsThinking: false,
  inputPricePer1M: null,
  outputPricePer1M: null,
  cachedPricePer1M: null,
  cacheCreationPricePer1M: null
});

/**
 * Built-in per-model capability and pricing presets (USD per 1M tokens).
 * Ordered with more specific patterns before broader family prefixes.
 * @type {Readonly<Record<string, Readonly<ModelMeta>>>}
 */
export const DEFAULT_MODEL_PRESETS = Object.freeze({
  'gpt-4o-mini': Object.freeze({
    contextWindowTokens: 128000,
    supportsVision: true,
    supportsThinking: false,
    inputPricePer1M: 0.15,
    outputPricePer1M: 0.60,
    cachedPricePer1M: 0.075,
    cacheCreationPricePer1M: null
  }),
  'gpt-4o': Object.freeze({
    contextWindowTokens: 128000,
    supportsVision: true,
    supportsThinking: false,
    inputPricePer1M: 2.50,
    outputPricePer1M: 10.00,
    cachedPricePer1M: 1.25,
    cacheCreationPricePer1M: null
  }),
  'gpt-4.1-mini': Object.freeze({
    contextWindowTokens: 1047576,
    supportsVision: true,
    supportsThinking: false,
    inputPricePer1M: 0.40,
    outputPricePer1M: 1.60,
    cachedPricePer1M: 0.10,
    cacheCreationPricePer1M: null
  }),
  'gpt-4.1': Object.freeze({
    contextWindowTokens: 1047576,
    supportsVision: true,
    supportsThinking: false,
    inputPricePer1M: 2.00,
    outputPricePer1M: 8.00,
    cachedPricePer1M: 0.50,
    cacheCreationPricePer1M: null
  }),
  'gpt-5': Object.freeze({
    contextWindowTokens: 400000,
    supportsVision: true,
    supportsThinking: true,
    inputPricePer1M: 1.25,
    outputPricePer1M: 10.00,
    cachedPricePer1M: 0.125,
    cacheCreationPricePer1M: null
  }),
  'o4-mini': Object.freeze({
    contextWindowTokens: 200000,
    supportsVision: true,
    supportsThinking: true,
    inputPricePer1M: 1.10,
    outputPricePer1M: 4.40,
    cachedPricePer1M: 0.275,
    cacheCreationPricePer1M: null
  }),
  'o3': Object.freeze({
    contextWindowTokens: 200000,
    supportsVision: true,
    supportsThinking: true,
    inputPricePer1M: 2.00,
    outputPricePer1M: 8.00,
    cachedPricePer1M: 0.50,
    cacheCreationPricePer1M: null
  }),
  'claude-opus-4': Object.freeze({
    contextWindowTokens: 200000,
    supportsVision: true,
    supportsThinking: true,
    inputPricePer1M: 15.00,
    outputPricePer1M: 75.00,
    cachedPricePer1M: 1.50,
    cacheCreationPricePer1M: 18.75
  }),
  'claude-sonnet-4': Object.freeze({
    contextWindowTokens: 200000,
    supportsVision: true,
    supportsThinking: true,
    inputPricePer1M: 3.00,
    outputPricePer1M: 15.00,
    cachedPricePer1M: 0.30,
    cacheCreationPricePer1M: 3.75
  }),
  'claude-3-7-sonnet': Object.freeze({
    contextWindowTokens: 200000,
    supportsVision: true,
    supportsThinking: true,
    inputPricePer1M: 3.00,
    outputPricePer1M: 15.00,
    cachedPricePer1M: 0.30,
    cacheCreationPricePer1M: 3.75
  }),
  'claude-3-5-haiku': Object.freeze({
    contextWindowTokens: 200000,
    supportsVision: true,
    supportsThinking: false,
    inputPricePer1M: 0.80,
    outputPricePer1M: 4.00,
    cachedPricePer1M: 0.08,
    cacheCreationPricePer1M: 1.00
  }),
  'claude-': Object.freeze({
    contextWindowTokens: 200000,
    supportsVision: true,
    supportsThinking: true,
    inputPricePer1M: 3.00,
    outputPricePer1M: 15.00,
    cachedPricePer1M: 0.30,
    cacheCreationPricePer1M: 3.75
  }),
  'gemini-2.5-pro': Object.freeze({
    contextWindowTokens: 1048576,
    supportsVision: true,
    supportsThinking: true,
    inputPricePer1M: 1.25,
    outputPricePer1M: 10.00,
    cachedPricePer1M: 0.31,
    cacheCreationPricePer1M: null
  }),
  'gemini-2.5-flash': Object.freeze({
    contextWindowTokens: 1048576,
    supportsVision: true,
    supportsThinking: true,
    inputPricePer1M: 0.30,
    outputPricePer1M: 2.50,
    cachedPricePer1M: 0.075,
    cacheCreationPricePer1M: null
  }),
  'gemini-2.5': Object.freeze({
    contextWindowTokens: 1048576,
    supportsVision: true,
    supportsThinking: true,
    inputPricePer1M: 1.25,
    outputPricePer1M: 10.00,
    cachedPricePer1M: 0.31,
    cacheCreationPricePer1M: null
  }),
  'gemini-2.0': Object.freeze({
    contextWindowTokens: 1048576,
    supportsVision: true,
    supportsThinking: true,
    inputPricePer1M: 0.10,
    outputPricePer1M: 0.40,
    cachedPricePer1M: 0.025,
    cacheCreationPricePer1M: null
  }),
  'gemini-': Object.freeze({
    contextWindowTokens: 1048576,
    supportsVision: true,
    supportsThinking: true,
    inputPricePer1M: 0.30,
    outputPricePer1M: 2.50,
    cachedPricePer1M: 0.075,
    cacheCreationPricePer1M: null
  }),
  'deepseek-reasoner': Object.freeze({
    contextWindowTokens: 128000,
    supportsVision: false,
    supportsThinking: true,
    inputPricePer1M: 0.55,
    outputPricePer1M: 2.19,
    cachedPricePer1M: 0.14,
    cacheCreationPricePer1M: null
  }),
  'deepseek-r1': Object.freeze({
    contextWindowTokens: 128000,
    supportsVision: false,
    supportsThinking: true,
    inputPricePer1M: 0.55,
    outputPricePer1M: 2.19,
    cachedPricePer1M: 0.14,
    cacheCreationPricePer1M: null
  }),
  'deepseek-': Object.freeze({
    contextWindowTokens: 128000,
    supportsVision: false,
    supportsThinking: false,
    inputPricePer1M: 0.27,
    outputPricePer1M: 1.10,
    cachedPricePer1M: 0.07,
    cacheCreationPricePer1M: null
  }),
  'qwen': Object.freeze({
    contextWindowTokens: 131072,
    supportsVision: false,
    supportsThinking: false,
    inputPricePer1M: 0.40,
    outputPricePer1M: 1.20,
    cachedPricePer1M: null,
    cacheCreationPricePer1M: null
  })
});

const PRESET_ENTRIES_BY_LENGTH = Object.entries(DEFAULT_MODEL_PRESETS)
  .map(([key, meta]) => ({
    key,
    lowerKey: key.toLowerCase(),
    meta,
    boundaryRe: key.length <= 3
      ? new RegExp(`(?:^|[^a-z0-9])${key.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[^a-z0-9]|$)`)
      : null
  }))
  .sort((a, b) => b.lowerKey.length - a.lowerKey.length);

const USAGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_records (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  model TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'chat',
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_records_created ON usage_records (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_records_session ON usage_records (session_id, created_at DESC);
`;

const PRICE_FIELDS = ['inputPricePer1M', 'outputPricePer1M', 'cachedPricePer1M', 'cacheCreationPricePer1M'];
const BOOLEAN_FIELDS = ['supportsVision', 'supportsThinking'];

function ensureUsageSchemaMigrations(db) {
  const columns = db.prepare('PRAGMA table_info(usage_records)').all();
  const columnNames = new Set(columns.map((col) => col.name));
  if (!columnNames.has('source')) {
    db.exec("ALTER TABLE usage_records ADD COLUMN source TEXT NOT NULL DEFAULT 'chat'");
  }
}

function normalizeSource(source) {
  if (typeof source !== 'string') return 'chat';
  const trimmed = source.trim().toLowerCase();
  return ALLOWED_USAGE_SOURCES.has(trimmed) ? trimmed : 'chat';
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function resolveOptionalDb(dbHandle) {
  if (!dbHandle) return null;
  const candidate = dbHandle?.db ?? dbHandle;
  if (candidate && typeof candidate.prepare === 'function' && typeof candidate.exec === 'function') {
    return candidate;
  }
  return null;
}

function normalizeModelKey(model) {
  return typeof model === 'string' ? model.trim().toLowerCase() : '';
}

function toNonNegInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.trunc(num);
}

function isValidPrice(value) {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function isValidContextWindow(value) {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_CONTEXT_WINDOW_TOKENS &&
    value <= MAX_CONTEXT_WINDOW_TOKENS
  );
}

function roundUsd(value) {
  return Number(value.toFixed(10));
}

function clampDays(days) {
  const num = Number(days);
  if (!Number.isFinite(num)) return DEFAULT_SUMMARY_DAYS;
  return Math.min(MAX_SUMMARY_DAYS, Math.max(MIN_SUMMARY_DAYS, Math.trunc(num)));
}

/**
 * Find the best matching preset entry for a model name.
 * Checks exact match, prefix match, then substring match (boundary-guarded for short keys like `o3`).
 * @param {string} model
 * @returns {{ key: string, meta: Readonly<ModelMeta> } | null}
 */
function matchModelPreset(model) {
  const lower = normalizeModelKey(model);
  if (!lower) return null;

  const slashIdx = lower.lastIndexOf('/');
  const base = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;

  for (const entry of PRESET_ENTRIES_BY_LENGTH) {
    if (base === entry.lowerKey || lower === entry.lowerKey) {
      return { key: entry.key, meta: entry.meta };
    }
  }
  for (const entry of PRESET_ENTRIES_BY_LENGTH) {
    if (base.startsWith(entry.lowerKey) || lower.startsWith(entry.lowerKey)) {
      return { key: entry.key, meta: entry.meta };
    }
  }
  for (const entry of PRESET_ENTRIES_BY_LENGTH) {
    if (entry.boundaryRe ? entry.boundaryRe.test(lower) : lower.includes(entry.lowerKey)) {
      return { key: entry.key, meta: entry.meta };
    }
  }
  return null;
}

/**
 * Validate and extract a partial model metadata override.
 * @param {unknown} patch
 * @returns {Partial<ModelMeta>}
 */
function validateMetaPatch(patch) {
  if (!isPlainObject(patch)) {
    throw new TypeError('Model metadata patch must be a plain object.');
  }

  /** @type {Partial<ModelMeta>} */
  const next = {};

  if (hasOwn(patch, 'contextWindowTokens') && patch.contextWindowTokens !== undefined) {
    if (!isValidContextWindow(patch.contextWindowTokens)) {
      throw new RangeError(
        `contextWindowTokens must be an integer between ${MIN_CONTEXT_WINDOW_TOKENS} and ${MAX_CONTEXT_WINDOW_TOKENS}.`
      );
    }
    next.contextWindowTokens = patch.contextWindowTokens;
  }

  for (const field of BOOLEAN_FIELDS) {
    if (hasOwn(patch, field) && patch[field] !== undefined) {
      if (typeof patch[field] !== 'boolean') {
        throw new TypeError(`${field} must be a boolean.`);
      }
      next[field] = patch[field];
    }
  }

  for (const field of PRICE_FIELDS) {
    if (hasOwn(patch, field) && patch[field] !== undefined) {
      if (!isValidPrice(patch[field])) {
        throw new RangeError(`${field} must be a non-negative finite number or null.`);
      }
      next[field] = patch[field];
    }
  }

  return next;
}

/**
 * Sanitize persisted override JSON, dropping malformed entries or fields safely.
 * @param {unknown} raw
 * @returns {Record<string, Partial<ModelMeta>>}
 */
function sanitizePersistedOverrides(raw) {
  /** @type {Record<string, Partial<ModelMeta>>} */
  const out = {};
  if (!isPlainObject(raw)) return out;

  for (const [key, value] of Object.entries(raw)) {
    const normalizedKey = normalizeModelKey(key);
    if (!normalizedKey || FORBIDDEN_KEYS.has(normalizedKey) || !isPlainObject(value)) continue;

    /** @type {Partial<ModelMeta>} */
    const clean = {};
    if (hasOwn(value, 'contextWindowTokens') && isValidContextWindow(value.contextWindowTokens)) {
      clean.contextWindowTokens = value.contextWindowTokens;
    }
    for (const field of BOOLEAN_FIELDS) {
      if (hasOwn(value, field) && typeof value[field] === 'boolean') {
        clean[field] = value[field];
      }
    }
    for (const field of PRICE_FIELDS) {
      if (hasOwn(value, field) && isValidPrice(value[field])) {
        clean[field] = value[field];
      }
    }
    if (Object.keys(clean).length > 0) {
      out[normalizedKey] = clean;
    }
  }
  return out;
}

/**
 * Normalize OpenAI, Anthropic, or already-normalized camelCase usage shapes.
 * @param {Record<string, any> | null | undefined} usage
 * @returns {{ promptTokens: number, completionTokens: number, cachedTokens: number, cacheCreationTokens: number, isAnthropicInput: boolean }}
 */
function normalizeTokenUsage(usage) {
  if (!usage || typeof usage !== 'object') {
    return {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      isAnthropicInput: false
    };
  }

  const normalized = normalizeUsage(usage) ?? {};
  const promptTokens = toNonNegInt(usage.promptTokens ?? normalized.promptTokens);
  const completionTokens = toNonNegInt(usage.completionTokens ?? normalized.completionTokens);
  const cachedTokens = toNonNegInt(
    usage.cachedTokens
      ?? usage.cacheReadTokens
      ?? normalized.cachedTokens
      ?? normalized.cacheReadTokens
  );
  const cacheCreationTokens = toNonNegInt(
    usage.cacheCreationTokens ?? normalized.cacheCreationTokens
  );

  // Anthropic's `input_tokens` excludes cached input tokens, unlike OpenAI's `prompt_tokens`.
  const raw = isPlainObject(usage.raw) ? usage.raw : usage;
  const isAnthropicInput =
    raw.prompt_tokens === undefined &&
    raw.input_tokens !== undefined &&
    (raw.cache_read_input_tokens !== undefined || raw.cache_creation_input_tokens !== undefined);

  return {
    promptTokens,
    completionTokens,
    cachedTokens,
    cacheCreationTokens,
    isAnthropicInput
  };
}

function createEmptyBucket() {
  return {
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
    unpricedCalls: 0,
    estimatedCostUsd: null
  };
}

function accumulateBucket(bucket, row) {
  bucket.calls += 1;
  bucket.promptTokens += row.prompt_tokens;
  bucket.completionTokens += row.completion_tokens;
  bucket.cachedTokens += row.cached_tokens;
  bucket.cacheCreationTokens += toNonNegInt(row.cache_creation_tokens);
  bucket.totalTokens += row.prompt_tokens + row.completion_tokens;
  if (typeof row.estimated_cost_usd === 'number' && Number.isFinite(row.estimated_cost_usd)) {
    bucket.estimatedCostUsd = (bucket.estimatedCostUsd ?? 0) + row.estimated_cost_usd;
  } else {
    bucket.unpricedCalls += 1;
  }
}

function finalizeBucket(bucket) {
  return {
    calls: bucket.calls,
    promptTokens: bucket.promptTokens,
    completionTokens: bucket.completionTokens,
    cachedTokens: bucket.cachedTokens,
    totalTokens: bucket.totalTokens,
    estimatedCostUsd: bucket.estimatedCostUsd === null ? null : roundUsd(bucket.estimatedCostUsd)
  };
}

function finalizeTotalsBucket(bucket) {
  return {
    ...finalizeBucket(bucket),
    cacheCreationTokens: bucket.cacheCreationTokens,
    unpricedCalls: bucket.unpricedCalls,
    hasPartialPricing: bucket.unpricedCalls > 0 && bucket.unpricedCalls < bucket.calls
  };
}

function finalizeSourceBucket(source, bucket) {
  return {
    source,
    calls: bucket.calls,
    totalTokens: bucket.totalTokens,
    estimatedCostUsd: bucket.estimatedCostUsd === null ? null : roundUsd(bucket.estimatedCostUsd)
  };
}

function mapAggregateRow(row) {
  return {
    calls: Number(row?.calls ?? 0),
    promptTokens: Number(row?.prompt_tokens ?? 0),
    completionTokens: Number(row?.completion_tokens ?? 0),
    cachedTokens: Number(row?.cached_tokens ?? 0),
    totalTokens: Number(row?.total_tokens ?? 0),
    estimatedCostUsd:
      row?.estimated_cost_usd === null || row?.estimated_cost_usd === undefined
        ? null
        : roundUsd(Number(row.estimated_cost_usd))
  };
}

function mapTotalsRow(row) {
  const calls = Number(row?.calls ?? 0);
  const unpricedCalls = Number(row?.unpriced_calls ?? 0);
  return {
    ...mapAggregateRow(row),
    cacheCreationTokens: Number(row?.cache_creation_tokens ?? 0),
    unpricedCalls,
    hasPartialPricing: unpricedCalls > 0 && unpricedCalls < calls
  };
}

function mapSourceRow(row) {
  return {
    source: String(row?.source || 'chat'),
    calls: Number(row?.calls ?? 0),
    totalTokens: Number(row?.total_tokens ?? 0),
    estimatedCostUsd:
      row?.estimated_cost_usd === null || row?.estimated_cost_usd === undefined
        ? null
        : roundUsd(Number(row.estimated_cost_usd))
  };
}

/**
 * Create a per-model capability metadata registry and token/cost usage tracker.
 * Falls back cleanly to pure in-memory storage when `dbHandle?.db` is omitted.
 *
 * @param {Object} [options]
 * @param {{ db?: import('node:sqlite').DatabaseSync } | import('node:sqlite').DatabaseSync | null} [options.dbHandle]
 * @param {number} [options.defaultContextWindow]
 */
export function createUsageTracker({
  dbHandle = null,
  defaultContextWindow = DEFAULT_CONTEXT_WINDOW_TOKENS
} = {}) {
  const db = resolveOptionalDb(dbHandle);
  const fallbackContextWindow = isValidContextWindow(defaultContextWindow)
    ? defaultContextWindow
    : DEFAULT_CONTEXT_WINDOW_TOKENS;

  if (db) {
    db.exec(USAGE_SCHEMA_SQL);
    ensureUsageSchemaMigrations(db);
  }

  /** @type {Record<string, Partial<ModelMeta>>} */
  let memoryOverrides = {};
  /** @type {Array<{ id: string, session_id: string, model: string, source: string, prompt_tokens: number, completion_tokens: number, cached_tokens: number, cache_creation_tokens: number, estimated_cost_usd: number | null, duration_ms: number, created_at: string }>} */
  const memoryRecords = [];

  const readOverrides = () => {
    if (!db) return memoryOverrides;
    try {
      const row = db.prepare('SELECT v FROM meta WHERE k = ?').get(META_MODEL_OVERRIDES_KEY);
      if (!row?.v) return {};
      return sanitizePersistedOverrides(JSON.parse(row.v));
    } catch {
      return {};
    }
  };

  const writeOverrides = (nextOverrides) => {
    if (!db) {
      memoryOverrides = nextOverrides;
      return;
    }
    db.prepare(`
      INSERT INTO meta (k, v) VALUES (?, ?)
      ON CONFLICT(k) DO UPDATE SET v = excluded.v
    `).run(META_MODEL_OVERRIDES_KEY, JSON.stringify(nextOverrides));
  };

  /**
   * Resolve effective metadata for a model by merging fallback, preset, and user override.
   * @param {string} model
   * @param {Record<string, Partial<ModelMeta>>} [overridesMap]
   * @returns {ResolvedModelMeta}
   */
  const resolveModelMeta = (model, overridesMap = readOverrides()) => {
    const trimmed = typeof model === 'string' ? model.trim() : '';
    const key = normalizeModelKey(trimmed);
    const matched = matchModelPreset(trimmed);
    const override = key && hasOwn(overridesMap, key) ? overridesMap[key] : undefined;

    const base = matched
      ? matched.meta
      : {
          ...FALLBACK_MODEL_META,
          contextWindowTokens: fallbackContextWindow
        };

    return {
      model: trimmed,
      contextWindowTokens: override && hasOwn(override, 'contextWindowTokens')
        ? override.contextWindowTokens
        : base.contextWindowTokens,
      supportsVision: override && hasOwn(override, 'supportsVision')
        ? override.supportsVision
        : base.supportsVision,
      supportsThinking: override && hasOwn(override, 'supportsThinking')
        ? override.supportsThinking
        : base.supportsThinking,
      inputPricePer1M: override && hasOwn(override, 'inputPricePer1M')
        ? override.inputPricePer1M
        : base.inputPricePer1M,
      outputPricePer1M: override && hasOwn(override, 'outputPricePer1M')
        ? override.outputPricePer1M
        : base.outputPricePer1M,
      cachedPricePer1M: override && hasOwn(override, 'cachedPricePer1M')
        ? override.cachedPricePer1M
        : base.cachedPricePer1M,
      cacheCreationPricePer1M: override && hasOwn(override, 'cacheCreationPricePer1M')
        ? override.cacheCreationPricePer1M
        : (base.cacheCreationPricePer1M ?? null),
      presetMatch: matched ? matched.key : null,
      hasOverride: Boolean(override)
    };
  };

  /**
   * Get merged capability & pricing metadata for a model.
   * @param {string} model
   * @returns {ResolvedModelMeta}
   */
  const getModelMeta = (model) => resolveModelMeta(model);

  /**
   * Validate, persist, and return merged metadata for a model.
   * @param {string} model
   * @param {Partial<ModelMeta>} patch
   * @returns {ResolvedModelMeta}
   */
  const setModelMeta = (model, patch) => {
    const trimmed = typeof model === 'string' ? model.trim() : '';
    const key = normalizeModelKey(trimmed);
    if (!key || FORBIDDEN_KEYS.has(key)) {
      throw new TypeError('Model name must be a valid non-empty string.');
    }
    const validatedPatch = validateMetaPatch(patch);
    const currentOverrides = readOverrides();
    const existing = hasOwn(currentOverrides, key) ? currentOverrides[key] : {};
    const mergedOverride = { ...existing, ...validatedPatch };
    const nextOverrides = {
      ...currentOverrides,
      [key]: mergedOverride
    };
    writeOverrides(nextOverrides);
    return resolveModelMeta(trimmed, nextOverrides);
  };

  /**
   * Return copies of presets, user overrides, and merged resolved model entries.
   * @returns {{ presets: Record<string, ModelMeta>, overrides: Record<string, Partial<ModelMeta>>, models: ResolvedModelMeta[], defaultContextWindow: number }}
   */
  const listModelMeta = () => {
    const overrides = readOverrides();
    /** @type {Record<string, ModelMeta>} */
    const presets = {};
    /** @type {Record<string, Partial<ModelMeta>>} */
    const overridesCopy = {};
    const seen = new Set();
    /** @type {ResolvedModelMeta[]} */
    const models = [];

    for (const [presetKey, presetMeta] of Object.entries(DEFAULT_MODEL_PRESETS)) {
      presets[presetKey] = { ...presetMeta };
      seen.add(normalizeModelKey(presetKey));
      models.push(resolveModelMeta(presetKey, overrides));
    }

    for (const [overrideKey, overrideValue] of Object.entries(overrides)) {
      overridesCopy[overrideKey] = { ...overrideValue };
      if (!seen.has(overrideKey)) {
        seen.add(overrideKey);
        models.push(resolveModelMeta(overrideKey, overrides));
      }
    }

    return {
      presets,
      overrides: overridesCopy,
      models,
      defaultContextWindow: fallbackContextWindow
    };
  };

  /**
   * Estimate USD cost for a usage payload given model pricing metadata.
   * Returns `null` if input or output pricing is unset.
   * @param {Record<string, any> | null | undefined} usage
   * @param {Partial<ModelMeta> | null | undefined} meta
   * @returns {number | null}
   */
  const computeCostUsd = (usage, meta) => {
    if (!meta || typeof meta !== 'object') return null;
    const inputPrice = meta.inputPricePer1M;
    const outputPrice = meta.outputPricePer1M;
    if (
      typeof inputPrice !== 'number' || !Number.isFinite(inputPrice) || inputPrice < 0 ||
      typeof outputPrice !== 'number' || !Number.isFinite(outputPrice) || outputPrice < 0
    ) {
      return null;
    }

    const cachedPrice =
      typeof meta.cachedPricePer1M === 'number' &&
      Number.isFinite(meta.cachedPricePer1M) &&
      meta.cachedPricePer1M >= 0
        ? meta.cachedPricePer1M
        : inputPrice;

    const cacheCreationPrice =
      typeof meta.cacheCreationPricePer1M === 'number' &&
      Number.isFinite(meta.cacheCreationPricePer1M) &&
      meta.cacheCreationPricePer1M >= 0
        ? meta.cacheCreationPricePer1M
        : inputPrice * DEFAULT_CACHE_CREATION_MULTIPLIER;

    const normalized = normalizeTokenUsage(usage);
    const nonCachedInputTokens = normalized.isAnthropicInput
      ? normalized.promptTokens
      : Math.max(0, normalized.promptTokens - normalized.cachedTokens - normalized.cacheCreationTokens);

    const cacheCreationCost = normalized.cacheCreationTokens > 0
      ? normalized.cacheCreationTokens * cacheCreationPrice
      : 0;

    const cost = (
      nonCachedInputTokens * inputPrice +
      normalized.cachedTokens * cachedPrice +
      cacheCreationCost +
      normalized.completionTokens * outputPrice
    ) / 1_000_000;

    return roundUsd(cost);
  };

  /**
   * Normalize and record a single LLM call's token usage and estimated cost.
   * @param {Object} params
   * @param {string} [params.sessionId]
   * @param {string} [params.model]
   * @param {Record<string, any> | null} [params.usage]
   * @param {number} [params.durationMs]
   * @param {'chat' | 'compact' | 'classify' | 'subagent' | string} [params.source]
   */
  const recordUsage = ({ sessionId, model, usage, durationMs = 0, source = 'chat' } = {}) => {
    const cleanSessionId = typeof sessionId === 'string' && sessionId.trim()
      ? sessionId.trim()
      : 'default';
    const cleanModel = typeof model === 'string' && model.trim()
      ? model.trim()
      : 'unknown';
    const cleanSource = normalizeSource(source);
    const normalized = normalizeTokenUsage(usage);
    const meta = getModelMeta(cleanModel);
    const estimatedCostUsd = computeCostUsd(usage, meta);
    const cleanDurationMs = toNonNegInt(durationMs);
    const id = randomUUID();
    const createdAt = new Date().toISOString();

    if (db) {
      db.prepare(`
        INSERT INTO usage_records (
          id,
          session_id,
          model,
          source,
          prompt_tokens,
          completion_tokens,
          cached_tokens,
          cache_creation_tokens,
          estimated_cost_usd,
          duration_ms,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        cleanSessionId,
        cleanModel,
        cleanSource,
        normalized.promptTokens,
        normalized.completionTokens,
        normalized.cachedTokens,
        normalized.cacheCreationTokens,
        estimatedCostUsd,
        cleanDurationMs,
        createdAt
      );
    } else {
      memoryRecords.push({
        id,
        session_id: cleanSessionId,
        model: cleanModel,
        source: cleanSource,
        prompt_tokens: normalized.promptTokens,
        completion_tokens: normalized.completionTokens,
        cached_tokens: normalized.cachedTokens,
        cache_creation_tokens: normalized.cacheCreationTokens,
        estimated_cost_usd: estimatedCostUsd,
        duration_ms: cleanDurationMs,
        created_at: createdAt
      });
    }

    return {
      id,
      sessionId: cleanSessionId,
      model: cleanModel,
      source: cleanSource,
      promptTokens: normalized.promptTokens,
      completionTokens: normalized.completionTokens,
      cachedTokens: normalized.cachedTokens,
      cacheCreationTokens: normalized.cacheCreationTokens,
      totalTokens: normalized.promptTokens + normalized.completionTokens,
      estimatedCostUsd,
      durationMs: cleanDurationMs,
      createdAt
    };
  };

  /**
   * Aggregate usage totals and breakdowns by day, model, session, and source.
   * @param {Object} [options]
   * @param {number} [options.days]
   * @param {string} [options.sessionId]
   */
  const getUsageSummary = ({ days = DEFAULT_SUMMARY_DAYS, sessionId } = {}) => {
    const clampedDays = clampDays(days);
    const cutoffIso = new Date(Date.now() - clampedDays * MS_PER_DAY).toISOString();
    const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';

    if (db) {
      const whereClause = cleanSessionId
        ? 'WHERE created_at >= ? AND session_id = ?'
        : 'WHERE created_at >= ?';
      const params = cleanSessionId ? [cutoffIso, cleanSessionId] : [cutoffIso];

      const totalsRow = db.prepare(`
        SELECT
          COUNT(*) AS calls,
          COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
          COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
          COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
          COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
          COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total_tokens,
          COUNT(*) - COUNT(estimated_cost_usd) AS unpriced_calls,
          SUM(estimated_cost_usd) AS estimated_cost_usd
        FROM usage_records
        ${whereClause}
      `).get(...params);

      const dayRows = db.prepare(`
        SELECT
          substr(created_at, 1, 10) AS day,
          COUNT(*) AS calls,
          COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
          COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
          COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
          COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total_tokens,
          SUM(estimated_cost_usd) AS estimated_cost_usd
        FROM usage_records
        ${whereClause}
        GROUP BY substr(created_at, 1, 10)
        ORDER BY day ASC
      `).all(...params);

      const modelRows = db.prepare(`
        SELECT
          model,
          COUNT(*) AS calls,
          COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
          COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
          COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
          COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total_tokens,
          SUM(estimated_cost_usd) AS estimated_cost_usd
        FROM usage_records
        ${whereClause}
        GROUP BY model
        ORDER BY total_tokens DESC, calls DESC, model ASC
      `).all(...params);

      const sessionRows = db.prepare(`
        SELECT
          session_id,
          COUNT(*) AS calls,
          COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
          COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
          COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
          COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total_tokens,
          SUM(estimated_cost_usd) AS estimated_cost_usd
        FROM usage_records
        ${whereClause}
        GROUP BY session_id
        ORDER BY total_tokens DESC, calls DESC, session_id ASC
      `).all(...params);

      const sourceRows = db.prepare(`
        SELECT
          source,
          COUNT(*) AS calls,
          COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total_tokens,
          SUM(estimated_cost_usd) AS estimated_cost_usd
        FROM usage_records
        ${whereClause}
        GROUP BY source
        ORDER BY total_tokens DESC, calls DESC, source ASC
      `).all(...params);

      return {
        totals: mapTotalsRow(totalsRow),
        byDay: dayRows.map((row) => ({ day: String(row.day), ...mapAggregateRow(row) })),
        byModel: modelRows.map((row) => ({ model: String(row.model), ...mapAggregateRow(row) })),
        bySession: sessionRows.map((row) => ({
          sessionId: String(row.session_id),
          ...mapAggregateRow(row)
        })),
        bySource: sourceRows.map(mapSourceRow)
      };
    }

    const totalsBucket = createEmptyBucket();
    /** @type {Map<string, ReturnType<typeof createEmptyBucket>>} */
    const dayMap = new Map();
    /** @type {Map<string, ReturnType<typeof createEmptyBucket>>} */
    const modelMap = new Map();
    /** @type {Map<string, ReturnType<typeof createEmptyBucket>>} */
    const sessionMap = new Map();
    /** @type {Map<string, ReturnType<typeof createEmptyBucket>>} */
    const sourceMap = new Map();

    for (const row of memoryRecords) {
      if (row.created_at < cutoffIso) continue;
      if (cleanSessionId && row.session_id !== cleanSessionId) continue;

      accumulateBucket(totalsBucket, row);

      const day = row.created_at.slice(0, 10);
      if (!dayMap.has(day)) dayMap.set(day, createEmptyBucket());
      accumulateBucket(dayMap.get(day), row);

      if (!modelMap.has(row.model)) modelMap.set(row.model, createEmptyBucket());
      accumulateBucket(modelMap.get(row.model), row);

      if (!sessionMap.has(row.session_id)) sessionMap.set(row.session_id, createEmptyBucket());
      accumulateBucket(sessionMap.get(row.session_id), row);

      const source = normalizeSource(row.source);
      if (!sourceMap.has(source)) sourceMap.set(source, createEmptyBucket());
      accumulateBucket(sourceMap.get(source), row);
    }

    const byDay = Array.from(dayMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, bucket]) => ({ day, ...finalizeBucket(bucket) }));

    const byModel = Array.from(modelMap.entries())
      .map(([model, bucket]) => ({ model, ...finalizeBucket(bucket) }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls || a.model.localeCompare(b.model));

    const bySession = Array.from(sessionMap.entries())
      .map(([sid, bucket]) => ({ sessionId: sid, ...finalizeBucket(bucket) }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls || a.sessionId.localeCompare(b.sessionId));

    const bySource = Array.from(sourceMap.entries())
      .map(([source, bucket]) => finalizeSourceBucket(source, bucket))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls || a.source.localeCompare(b.source));

    return {
      totals: finalizeTotalsBucket(totalsBucket),
      byDay,
      byModel,
      bySession,
      bySource
    };
  };

  return {
    getModelMeta,
    setModelMeta,
    listModelMeta,
    computeCostUsd,
    recordUsage,
    getUsageSummary
  };
}
