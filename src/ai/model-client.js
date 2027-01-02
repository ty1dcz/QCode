// Layer 1 (pi-ai): OpenAI 兼容、Anthropic Messages 与 Gemini Native 流式模型客户端。
import { createAssistantMessage, createTurnContextMeta, normalizeUsage } from './types.js';
import {
  buildAnthropicRequest,
  parseAnthropicSseStream,
  buildGeminiRequest,
  parseGeminiSseStream,
  detectProviderProtocol,
  discoverLocalModels
} from './provider-adapters.js';

export { detectProviderProtocol, discoverLocalModels };

const MISSING_KEY_NOTICE = '尚未配置 API Key。请点击底部模型名称按钮 → 填入 Base URL、模型名与 API Key 后点「保存并切换」（本地回环地址如 Ollama 可留空；也支持在 .env 中设置 OPENAI_API_KEY）。';
const VALID_REASONING_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const TRANSIENT_ERROR_PATTERNS = [
  'econnreset',
  'etimedout',
  'epipe',
  'socket hang up',
  'terminated',
  'fetch failed',
  'und_err_',
  'body timeout',
  'headers timeout',
  'other side closed',
  'stream idle timeout',
  'network'
];
const MAX_RETRY_AFTER_MS = 15_000;
const MAX_BACKOFF_DELAY_MS = 8_000;
const MAX_TURN_STATE_LENGTH = 512;
const MAX_PROMPT_CACHE_KEY_LENGTH = 128;
const MAX_RATE_LIMIT_TEXT_LENGTH = 64;
const VALID_API_PROTOCOLS = new Set(['chat_completions', 'responses', 'anthropic_messages', 'gemini_native']);
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 800;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;
const TURN_STATE_HEADER = 'x-codex-turn-state';
const PASSTHROUGH_RESPONSE_ITEM_TYPES = new Set(['function_call', 'function_call_output', 'reasoning', 'message']);

function createAbortError() {
  return new DOMException('Request aborted', 'AbortError');
}

function isAbortError(err, signal, depth = 0) {
  if (signal?.aborted) return true;
  if (!err || depth > 3) return false;
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return true;
  return err.cause ? isAbortError(err.cause, undefined, depth + 1) : false;
}

function sanitizeErrorFragment(value, maxLength = 200) {
  const normalized = String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9._-]{8,}/g, '[redacted]')
    .trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 3)}...`;
}

/**
 * 判断模型请求错误或 HTTP 状态码是否属于可重试的瞬态故障。
 * @param {any} err
 * @param {number | null | undefined} [statusCode]
 * @returns {boolean}
 */
export function isTransientModelError(err, statusCode) {
  if (isAbortError(err)) return false;

  const explicitStatus = Number.isFinite(statusCode) && Number(statusCode) > 0
    ? Number(statusCode)
    : null;
  if (explicitStatus !== null) {
    return TRANSIENT_HTTP_STATUSES.has(explicitStatus);
  }

  const embeddedStatus = Number.isFinite(err?.status) && Number(err.status) > 0
    ? Number(err.status)
    : Number.isFinite(err?.statusCode) && Number(err.statusCode) > 0
      ? Number(err.statusCode)
      : null;
  if (embeddedStatus !== null) {
    return TRANSIENT_HTTP_STATUSES.has(embeddedStatus);
  }

  let current = err;
  for (let depth = 0; current && depth <= 3; depth += 1) {
    const haystack = [current.code, current.name, current.message]
      .filter((part) => typeof part === 'string' && part.length > 0)
      .join(' ')
      .toLowerCase();
    if (haystack && TRANSIENT_ERROR_PATTERNS.some((pattern) => haystack.includes(pattern))) {
      return true;
    }
    current = current.cause;
  }

  return false;
}

/**
 * 将底层网络/流错误格式化为简洁、无密钥且保留 cause 详情的可读消息。
 * @param {any} err
 * @returns {string}
 */
export function formatModelNetworkError(err) {
  const base = sanitizeErrorFragment(err?.message || err || 'Unknown network error');
  const baseLower = base.toLowerCase();
  const cause = err?.cause;
  const causeCode = typeof cause?.code === 'string'
    ? sanitizeErrorFragment(cause.code, 64)
    : typeof err?.code === 'string'
      ? sanitizeErrorFragment(err.code, 64)
      : '';
  const causeMessage = typeof cause?.message === 'string'
    ? sanitizeErrorFragment(cause.message, 160)
    : '';

  const showCode = Boolean(causeCode) && !baseLower.includes(causeCode.toLowerCase());
  const showMessage = Boolean(causeMessage)
    && causeMessage.toLowerCase() !== baseLower
    && !baseLower.includes(causeMessage.toLowerCase())
    && (!causeCode || causeMessage.toLowerCase() !== causeCode.toLowerCase());

  if (showCode && showMessage) {
    return `${base} (${causeCode}: ${causeMessage})`;
  }
  if (showCode) {
    return `${base} (${causeCode})`;
  }
  if (showMessage) {
    return `${base} (${causeMessage})`;
  }
  return base;
}

/**
 * Case-insensitive header lookup supporting Fetch Headers and plain objects.
 * @param {Headers | Record<string, any> | null | undefined} headers
 * @param {string} name
 * @returns {string | null}
 */
function getHeaderCaseInsensitive(headers, name) {
  if (!headers || typeof headers !== 'object' || !name) return null;
  const target = name.toLowerCase();
  let value = null;
  if (typeof headers.get === 'function') {
    value = headers.get(name);
    if (value === undefined || value === null) {
      value = headers.get(target);
    }
  } else {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === target) {
        value = headers[key];
        break;
      }
    }
  }
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  return String(value);
}

/**
 * Validate and sanitize Codex sticky routing token (`x-codex-turn-state`).
 * Rejects control characters (including CR/LF), non-ASCII bytes, and oversized values.
 * @param {any} value
 * @returns {string | null}
 */
function sanitizeTurnState(value) {
  if (typeof value !== 'string') return null;
  if (/[\x00-\x1f\x7f]/.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TURN_STATE_LENGTH) return null;
  if (!/^[\x20-\x7e]+$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Validate and sanitize `prompt_cache_key`.
 * Rejects control characters (including CR/LF), non-ASCII bytes, and values longer than 128 chars.
 * @param {any} value
 * @returns {string | null}
 */
function sanitizePromptCacheKey(value) {
  if (typeof value !== 'string') return null;
  if (/[\x00-\x1f\x7f]/.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_PROMPT_CACHE_KEY_LENGTH) return null;
  if (!/^[\x20-\x7e]+$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Normalize API wire protocol selection.
 * @param {any} value
 * @returns {'chat_completions' | 'responses'}
 */
function normalizeApiProtocol(value) {
  const normalized = String(value ?? 'chat_completions').trim().toLowerCase();
  if (VALID_API_PROTOCOLS.has(normalized)) {
    return /** @type {'chat_completions' | 'responses'} */ (normalized);
  }
  return 'chat_completions';
}

function parseNonNegativeIntHeader(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!/^\d+$/.test(raw)) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function sanitizeHeaderText(value, maxLength = MAX_RATE_LIMIT_TEXT_LENGTH) {
  if (value === null || value === undefined) return null;
  const cleaned = String(value)
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length <= maxLength ? cleaned : cleaned.slice(0, maxLength);
}

/**
 * 解析 Retry-After 响应头，支持 delta-seconds（含小数）与 HTTP-date。
 * 有效值钳位到 0..15000ms；无效或负秒数返回 null。
 * @param {string | number | null | undefined} headerValue
 * @param {number} [nowMs]
 * @returns {number | null}
 */
export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (headerValue === null || headerValue === undefined) return null;
  if (typeof headerValue !== 'string' && typeof headerValue !== 'number') return null;
  const raw = String(headerValue).trim();
  if (!raw) return null;

  const baseNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  let ms = NaN;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    ms = Number(raw) * 1000;
  } else if (/^[+-]\d/.test(raw) || /^-?\d+(?:\.\d+)?e[+-]?\d+$/i.test(raw)) {
    return null;
  } else {
    const parsedDate = Date.parse(raw);
    if (Number.isFinite(parsedDate)) {
      ms = parsedDate - baseNow;
    }
  }
  if (!Number.isFinite(ms)) {
    return null;
  }
  return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, Math.round(ms)));
}

/**
 * 提取并清洗响应头中的 OpenAI 限流遥测字段；全部缺失时返回 null。
 * @param {Headers | Record<string, any> | null | undefined} headers
 * @returns {import('./types.js').RateLimitSnapshot | null}
 */
export function parseRateLimitHeaders(headers) {
  if (!headers || typeof headers !== 'object') return null;
  const remainingRequests = parseNonNegativeIntHeader(getHeaderCaseInsensitive(headers, 'x-ratelimit-remaining-requests'));
  const remainingTokens = parseNonNegativeIntHeader(getHeaderCaseInsensitive(headers, 'x-ratelimit-remaining-tokens'));
  const resetRequests = sanitizeHeaderText(getHeaderCaseInsensitive(headers, 'x-ratelimit-reset-requests'));
  const resetTokens = sanitizeHeaderText(getHeaderCaseInsensitive(headers, 'x-ratelimit-reset-tokens'));
  const limitRequests = parseNonNegativeIntHeader(getHeaderCaseInsensitive(headers, 'x-ratelimit-limit-requests'));
  const limitTokens = parseNonNegativeIntHeader(getHeaderCaseInsensitive(headers, 'x-ratelimit-limit-tokens'));

  if (
    remainingRequests === null
    && remainingTokens === null
    && resetRequests === null
    && resetTokens === null
    && limitRequests === null
    && limitTokens === null
  ) {
    return null;
  }

  return {
    remainingRequests,
    remainingTokens,
    resetRequests,
    resetTokens,
    limitRequests,
    limitTokens
  };
}

/**
 * 支持 AbortSignal 立即取消的异步等待。
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleepWithSignal(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  if (!ms || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function linkAbortController(parentSignal) {
  const controller = new AbortController();
  const onAbort = () => {
    controller.abort(parentSignal.reason ?? createAbortError());
  };
  if (parentSignal?.aborted) {
    onAbort();
  } else if (parentSignal) {
    parentSignal.addEventListener('abort', onAbort, { once: true });
  }
  const detach = () => {
    parentSignal?.removeEventListener('abort', onAbort);
  };
  return { controller, detach };
}

function formatIdleTimeoutSeconds(idleTimeoutMs) {
  const secs = idleTimeoutMs / 1000;
  return idleTimeoutMs % 1000 === 0 ? String(secs) : String(Number(secs.toFixed(2)));
}

/**
 * 为 SSE reader.read() 增加单块空闲超时保护。
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader
 * @param {number} idleTimeoutMs
 * @param {AbortController} attemptController
 * @returns {Promise<ReadableStreamReadResult<Uint8Array>>}
 */
async function readWithIdleTimeout(reader, idleTimeoutMs, attemptController) {
  if (!idleTimeoutMs || idleTimeoutMs <= 0) {
    return reader.read();
  }
  const readPromise = reader.read();
  // 防止超时先触发后，后续取消连接导致被竞速丢弃的 readPromise 抛出未处理拒绝。
  readPromise.catch(() => {});
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  try {
    return await Promise.race([
      readPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error(`Model stream idle timeout after ${formatIdleTimeoutSeconds(idleTimeoutMs)}s`);
          timeoutErr.name = 'StreamIdleTimeoutError';
          if (!attemptController.signal.aborted) {
            attemptController.abort(timeoutErr);
          }
          reject(timeoutErr);
        }, idleTimeoutMs);
      })
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * 规范化推理强度级别。
 * @param {string | undefined | null} level
 * @returns {'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'}
 */
function normalizeReasoningEffort(level) {
  const normalized = String(level ?? 'off').trim().toLowerCase();
  if (VALID_REASONING_EFFORTS.has(normalized)) {
    return /** @type {'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'} */ (normalized);
  }
  return 'off';
}

/**
 * 将工具定义转换为 OpenAI Chat Completions `function` 工具格式。
 * @param {Array<import('./types.js').ToolDefinition | Record<string, any>>} tools
 * @returns {Array<Record<string, any>> | undefined}
 */
function toOpenAiTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  return tools.map((tool) => {
    if (tool?.type === 'function' && tool.function?.name) {
      return tool;
    }
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || '',
        parameters: tool.parameters || { type: 'object', properties: {} }
      }
    };
  });
}

/**
 * 将工具定义转换为 OpenAI Responses API 扁平 `function` 工具格式。
 * @param {Array<import('./types.js').ToolDefinition | Record<string, any>>} tools
 * @returns {Array<Record<string, any>> | undefined}
 */
function toResponsesTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  /** @type {Array<Record<string, any>>} */
  const out = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    const source = tool.type === 'function' && tool.function && typeof tool.function === 'object'
      ? tool.function
      : tool;
    if (typeof source.name !== 'string' || !source.name.trim()) continue;
    /** @type {Record<string, any>} */
    const item = {
      type: 'function',
      name: source.name,
      description: source.description || '',
      parameters: source.parameters || { type: 'object', properties: {} }
    };
    if (typeof source.strict === 'boolean') {
      item.strict = source.strict;
    }
    out.push(item);
  }
  return out.length > 0 ? out : undefined;
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function toResponsesContentParts(content, textType) {
  if (typeof content === 'string') {
    return [{ type: textType, text: content }];
  }
  if (!Array.isArray(content)) {
    return [{ type: textType, text: content == null ? '' : String(content) }];
  }
  /** @type {Array<Record<string, any>>} */
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push({ type: textType, text: part });
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push({ type: textType, text: part.text });
    } else if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'input_image') {
      parts.push(part);
    } else if (part.type === 'image_url' && part.image_url) {
      const imageUrl = typeof part.image_url === 'string' ? part.image_url : part.image_url.url;
      if (imageUrl) {
        /** @type {Record<string, any>} */
        const imagePart = { type: 'input_image', image_url: imageUrl };
        if (typeof part.image_url === 'object' && typeof part.image_url.detail === 'string') {
          imagePart.detail = part.image_url.detail;
        }
        parts.push(imagePart);
      }
    }
  }
  return parts;
}

function extractToolCallOutputItem(item) {
  const rawArguments = typeof item?.arguments === 'string'
    ? item.arguments
    : (item?.arguments && typeof item.arguments === 'object' ? JSON.stringify(item.arguments) : '');
  return {
    rawArguments,
    arguments: safeParseArguments(rawArguments)
  };
}

/**
 * 构建 OpenAI Responses API 流式请求体（独立于默认 /v1/chat/completions 协议）。
 * @param {Object} [opts]
 * @param {string} [opts.model]
 * @param {string} [opts.systemPrompt]
 * @param {Array<Record<string, any>>} [opts.messages]
 * @param {Array<import('./types.js').ToolDefinition | Record<string, any>>} [opts.tools]
 * @param {boolean} [opts.parallelToolCalls]
 * @param {'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'} [opts.thinkingLevel]
 * @param {number} [opts.maxTokens]
 * @returns {Record<string, any>}
 */
export function toResponsesApiRequest({
  model,
  systemPrompt,
  messages = [],
  tools = [],
  parallelToolCalls,
  thinkingLevel,
  maxTokens
} = {}) {
  /** @type {string[]} */
  const instructionParts = [];
  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    instructionParts.push(systemPrompt.trim());
  }

  /** @type {Array<Record<string, any>>} */
  const input = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    if (!msg.role && typeof msg.type === 'string' && PASSTHROUGH_RESPONSE_ITEM_TYPES.has(msg.type)) {
      input.push(msg);
      continue;
    }

    if (msg.role === 'system') {
      const text = contentToText(msg.content).trim();
      if (text) instructionParts.push(text);
      continue;
    }

    if (msg.role === 'developer') {
      input.push({ role: 'developer', content: toResponsesContentParts(msg.content, 'input_text') });
      continue;
    }

    if (msg.role === 'user') {
      input.push({ role: 'user', content: toResponsesContentParts(msg.content, 'input_text') });
      continue;
    }

    if (msg.role === 'compactionSummary') {
      input.push({ role: 'user', content: [{ type: 'input_text', text: String(msg.summary ?? '') }] });
      continue;
    }

    if (msg.role === 'tool' || msg.role === 'toolResult') {
      const callId = msg.tool_call_id ?? msg.toolCallId ?? '';
      const output = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
      input.push({
        type: 'function_call_output',
        call_id: String(callId),
        output
      });
      continue;
    }

    if (msg.role === 'assistant') {
      const toolCalls = Array.isArray(msg.tool_calls)
        ? msg.tool_calls
        : (Array.isArray(msg.toolCalls) ? msg.toolCalls : []);
      const hasContent = typeof msg.content === 'string'
        ? msg.content.length > 0
        : (Array.isArray(msg.content) && msg.content.length > 0);
      if (hasContent || toolCalls.length === 0) {
        input.push({ role: 'assistant', content: toResponsesContentParts(msg.content, 'output_text') });
      }
      for (let i = 0; i < toolCalls.length; i += 1) {
        const tc = toolCalls[i];
        if (!tc || typeof tc !== 'object') continue;
        const callId = tc.call_id ?? tc.id ?? `call_${i + 1}`;
        const name = tc.function?.name ?? tc.name ?? '';
        const rawArgs = typeof tc.function?.arguments === 'string'
          ? tc.function.arguments
          : (typeof tc.rawArguments === 'string'
            ? tc.rawArguments
            : JSON.stringify(tc.function?.arguments ?? tc.arguments ?? {}));
        input.push({
          type: 'function_call',
          call_id: String(callId),
          name: String(name),
          arguments: rawArgs
        });
      }
    }
  }

  /** @type {Record<string, any>} */
  const request = {
    model,
    input,
    stream: true
  };
  if (instructionParts.length > 0) {
    request.instructions = instructionParts.join('\n\n');
  }
  const responsesTools = toResponsesTools(tools);
  if (responsesTools) {
    request.tools = responsesTools;
  }
  if (typeof parallelToolCalls === 'boolean') {
    request.parallel_tool_calls = parallelToolCalls;
  }
  const effort = normalizeReasoningEffort(thinkingLevel);
  if (effort !== 'off') {
    request.reasoning = { effort, summary: 'auto' };
  }
  if (Number.isFinite(maxTokens) && Number(maxTokens) > 0) {
    request.max_output_tokens = Math.floor(Number(maxTokens));
  }
  return request;
}

/**
 * 将单个 OpenAI Responses API SSE 事件映射为 Q 的标准化流事件；忽略无关事件返回 null。
 * @param {string | undefined | null} eventName
 * @param {string | Record<string, any> | null | undefined} payload
 * @returns {import('./types.js').ModelStreamEvent | null}
 */
export function parseResponsesSseEvent(eventName, payload) {
  let data = payload;
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (!trimmed || trimmed === '[DONE]') return null;
    try {
      data = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== 'object') return null;

  const resolvedEvent = typeof eventName === 'string' && eventName.trim()
    ? eventName.trim()
    : (typeof data.type === 'string' ? data.type.trim() : '');

  if (resolvedEvent === 'response.output_text.delta') {
    if (typeof data.delta !== 'string' || data.delta.length === 0) return null;
    return { type: 'text_delta', delta: data.delta };
  }

  if (resolvedEvent === 'response.reasoning_summary_text.delta') {
    if (typeof data.delta !== 'string' || data.delta.length === 0) return null;
    return { type: 'thinking_delta', delta: data.delta };
  }

  if (resolvedEvent === 'response.function_call_arguments.delta') {
    if (typeof data.delta !== 'string' || data.delta.length === 0) return null;
    /** @type {Extract<import('./types.js').ModelStreamEvent, { type: 'toolcall_delta' }>} */
    const evt = {
      type: 'toolcall_delta',
      index: Number.isInteger(data.output_index) ? data.output_index : 0,
      argumentsDelta: data.delta
    };
    const id = typeof data.call_id === 'string' && data.call_id
      ? data.call_id
      : (typeof data.item_id === 'string' && data.item_id ? data.item_id : '');
    if (id) evt.id = id;
    if (typeof data.name === 'string' && data.name) evt.name = data.name;
    return evt;
  }

  if (resolvedEvent === 'response.output_item.done') {
    const item = data.item;
    if (!item || typeof item !== 'object' || item.type !== 'function_call') return null;
    const index = Number.isInteger(data.output_index) ? data.output_index : 0;
    const { rawArguments, arguments: parsedArgs } = extractToolCallOutputItem(item);
    return {
      type: 'toolcall_done',
      index,
      toolCall: {
        id: String(item.call_id || item.id || `call_${index + 1}`),
        name: typeof item.name === 'string' ? item.name : '',
        arguments: parsedArgs,
        rawArguments
      }
    };
  }

  if (resolvedEvent === 'response.completed') {
    const response = data.response && typeof data.response === 'object' ? data.response : data;
    const usage = normalizeUsage(response.usage);
    const outputItems = Array.isArray(response.output) ? response.output : [];
    let content = '';
    let thinking = '';
    /** @type {import('./types.js').ToolCall[]} */
    const toolCalls = [];

    for (const item of outputItems) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part?.type === 'output_text' && typeof part.text === 'string') {
            content += part.text;
          }
        }
      } else if (item.type === 'reasoning' && Array.isArray(item.summary)) {
        for (const part of item.summary) {
          if (part?.type === 'summary_text' && typeof part.text === 'string') {
            thinking += part.text;
          }
        }
      } else if (item.type === 'function_call') {
        const { rawArguments, arguments: parsedArgs } = extractToolCallOutputItem(item);
        toolCalls.push({
          id: String(item.call_id || item.id || `call_${toolCalls.length + 1}`),
          name: typeof item.name === 'string' ? item.name : '',
          arguments: parsedArgs,
          rawArguments
        });
      }
    }

    /** @type {import('./types.js').StopReason} */
    let stopReason = 'stop';
    if (toolCalls.length > 0) {
      stopReason = 'toolUse';
    } else if (response.status === 'incomplete' && response.incomplete_details?.reason === 'max_output_tokens') {
      stopReason = 'length';
    } else if (response.status === 'incomplete' && response.incomplete_details?.reason === 'content_filter') {
      stopReason = 'error';
    } else if (response.status === 'failed') {
      stopReason = 'error';
    }

    /** @type {Extract<import('./types.js').ModelStreamEvent, { type: 'done' }>} */
    const doneEvent = {
      type: 'done',
      message: createAssistantMessage({
        content,
        toolCalls,
        usage,
        thinking: thinking || undefined,
        stopReason
      })
    };
    if (typeof response.id === 'string' && response.id) {
      doneEvent.responseId = response.id;
    }
    return doneEvent;
  }

  if (resolvedEvent === 'error' || resolvedEvent === 'response.failed') {
    const errObj = data.error && typeof data.error === 'object'
      ? data.error
      : (data.response?.error && typeof data.response.error === 'object' ? data.response.error : data);
    const message = sanitizeErrorFragment(errObj.message || data.message || 'Responses API error', 400);
    const rawCode = typeof errObj.code === 'string' && errObj.code.trim()
      ? errObj.code
      : (typeof data.code === 'string' && data.code.trim() ? data.code : '');
    const code = rawCode ? sanitizeErrorFragment(rawCode, 64) : '';
    return code
      ? { type: 'error', message, code }
      : { type: 'error', message };
  }

  return null;
}

/**
 * 安全解析工具调用的 JSON 参数字符串，失败时保留原始字符串到 `_raw`。
 * @param {string} raw
 * @returns {Record<string, any>}
 */
function safeParseArguments(raw) {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
    return { value: parsed, _raw: raw };
  } catch {
    return { _raw: raw };
  }
}

/**
 * @param {string | null | undefined} finishReason
 * @param {boolean} hasToolCalls
 * @returns {import('./types.js').StopReason}
 */
function mapStopReason(finishReason, hasToolCalls) {
  if (hasToolCalls || finishReason === 'tool_calls') return 'toolUse';
  if (finishReason === 'length') return 'length';
  if (finishReason === 'content_filter') return 'error';
  return 'stop';
}

/**
 * 从错误响应体中提取可读错误消息。
 * @param {Response} response
 * @returns {Promise<string>}
 */
async function readErrorMessage(response) {
  try {
    const text = await response.text();
    if (!text) return '';
    try {
      const data = JSON.parse(text);
      return data?.error?.message || data?.message || text;
    } catch {
      return text;
    }
  } catch {
    return '';
  }
}

export function isLoopbackBaseUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function normalizeClientBaseUrl(rawUrl) {
  const str = String(rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!str || /[\x00-\x1f\x7f]/.test(str)) {
    throw new Error('Base URL must be a valid http:// or https:// URL.');
  }
  const parsed = new URL(str);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL must start with http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Base URL must not embed credentials.');
  }
  return str;
}

/**
 * 统一的模型客户端，封装 OpenAI 兼容 Chat Completions 流式调用。
 */
export class ModelClient {
  /**
   * @param {Object} opts
   * @param {string} [opts.apiKey]
   * @param {string} [opts.baseUrl]
   * @param {string} [opts.model]
   * @param {number} [opts.temperature]
   * @param {'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'} [opts.reasoningEffort]
   * @param {'chat_completions' | 'responses'} [opts.apiProtocol]
   * @param {string} [opts.promptCacheKey]
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {number} [opts.maxRetries]
   * @param {number} [opts.retryBaseDelayMs]
   * @param {number} [opts.streamIdleTimeoutMs]
   */
  constructor({
    apiKey = '',
    baseUrl = 'https://api.openai.com/v1',
    model = 'gpt-4o-mini',
    temperature = 0.2,
    reasoningEffort = 'off',
    apiProtocol = 'chat_completions',
    promptCacheKey,
    fetchImpl = globalThis.fetch,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
    streamIdleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS
  } = {}) {
    this.apiKey = apiKey;
    this.baseUrl = String(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.model = model;
    this.temperature = temperature;
    this.reasoningEffort = normalizeReasoningEffort(reasoningEffort);
    this.apiProtocol = normalizeApiProtocol(apiProtocol);
    this.promptCacheKey = sanitizePromptCacheKey(promptCacheKey);
    this.fetchImpl = fetchImpl;
    this.maxRetries = Number.isFinite(maxRetries) ? Math.max(0, Math.floor(maxRetries)) : DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = Number.isFinite(retryBaseDelayMs) ? Math.max(0, retryBaseDelayMs) : DEFAULT_RETRY_BASE_DELAY_MS;
    this.streamIdleTimeoutMs = Number.isFinite(streamIdleTimeoutMs)
      ? Math.max(0, streamIdleTimeoutMs)
      : DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  }

  /**
   * 计算第 attempt 次瞬态重试前应等待的毫秒数。
   * @param {number} attempt
   * @param {string | null | undefined} [retryAfterHeader]
   * @param {number} [nowMs]
   * @returns {number}
   */
  _getRetryDelayMs(attempt, retryAfterHeader, nowMs = Date.now()) {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader, nowMs);
    if (retryAfterMs !== null) return retryAfterMs;
    return Math.min(MAX_BACKOFF_DELAY_MS, this.retryBaseDelayMs * (2 ** attempt));
  }

  /**
   * 动态切换模型名称。
   * @param {string} model
   */
  setModel(model) {
    const next = String(model ?? '').trim();
    if (!next) {
      throw new Error('Model name must not be empty.');
    }
    this.model = next;
  }

  /**
   * 动态切换 OpenAI 兼容接口 Base URL（仅允许 http/https）。
   * @param {string} baseUrl
   */
  setBaseUrl(baseUrl) {
    this.baseUrl = normalizeClientBaseUrl(baseUrl);
  }

  /**
   * 动态切换 API Key（本地回环地址允许为空）。
   * @param {string} apiKey
   */
  setApiKey(apiKey) {
    this.apiKey = String(apiKey ?? '').trim();
  }

  /**
   * 动态切换推理强度级别。
   * @param {string} level
   */
  setReasoningEffort(level) {
    this.reasoningEffort = normalizeReasoningEffort(level);
  }

  /**
   * 流式调用模型，产出 thinking_delta / text_delta / toolcall_delta / toolcall_done / done 事件。
   * @param {Object} opts
   * @param {Array<Record<string, any>>} [opts.messages] OpenAI wire format messages
   * @param {Array<import('./types.js').ToolDefinition | Record<string, any>>} [opts.tools]
   * @param {string} [opts.systemPrompt]
   * @param {'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'} [opts.reasoningEffort]
   * @param {'chat_completions' | 'responses'} [opts.apiProtocol]
   * @param {string} [opts.promptCacheKey]
   * @param {boolean} [opts.parallelToolCalls]
   * @param {string} [opts.turnState] Optional single-line non-CRLF `x-codex-turn-state` routing token
   * @param {AbortSignal} [opts.signal]
   * @param {(meta: import('./types.js').TurnContextMeta) => void} [opts.onMeta]
   * @returns {AsyncGenerator<import('./types.js').ModelStreamEvent, void, unknown>}
   */
  async *stream({
    messages = [],
    tools = [],
    systemPrompt,
    reasoningEffort,
    apiProtocol,
    promptCacheKey,
    parallelToolCalls,
    turnState,
    signal,
    onMeta
  } = {}) {
    const safeOnMeta = typeof onMeta === 'function' ? onMeta : null;
    const effectiveProtocol = apiProtocol !== undefined
      ? normalizeApiProtocol(apiProtocol)
      : this.apiProtocol;
    const isResponses = effectiveProtocol === 'responses';
    const isAnthropic = effectiveProtocol === 'anthropic_messages';
    const isGemini = effectiveProtocol === 'gemini_native';
    const openAiTools = (isResponses || isAnthropic || isGemini) ? undefined : toOpenAiTools(tools);
    const responsesTools = isResponses ? toResponsesTools(tools) : undefined;
    const toolCount = isResponses
      ? (responsesTools ? responsesTools.length : 0)
      : (isAnthropic || isGemini)
        ? (Array.isArray(tools) ? tools.length : 0)
        : (openAiTools ? openAiTools.length : 0);
    let lastHttpStatus = null;
    /** @type {string | null} */
    let lastTurnState = null;
    /** @type {import('./types.js').RateLimitSnapshot | null} */
    let lastRateLimits = null;
    let transientAttempt = 0;
    let requestChars = 0;
    let metaReported = false;
    const reportMeta = (override = {}) => {
      if (!safeOnMeta) return;
      metaReported = true;
      try {
        safeOnMeta(createTurnContextMeta({
          retryCount: override.retryCount ?? transientAttempt,
          httpStatus: override.httpStatus !== undefined ? override.httpStatus : lastHttpStatus,
          requestChars: override.requestChars ?? requestChars,
          toolCount: override.toolCount ?? toolCount,
          model: this.model,
          turnState: override.turnState !== undefined ? override.turnState : lastTurnState,
          rateLimits: override.rateLimits !== undefined ? override.rateLimits : lastRateLimits
        }));
      } catch {
        // Ignore diagnostic callback errors so streaming is unaffected.
      }
    };

    if (signal?.aborted) {
      reportMeta();
      throw new DOMException('Request aborted', 'AbortError');
    }

    if (!this.apiKey && !isLoopbackBaseUrl(this.baseUrl)) {
      // 没有 API Key 时返回可读提示，让网页仍然能正常启动和交互。
      reportMeta({ retryCount: 0, httpStatus: null, requestChars: 0 });
      yield { type: 'text_delta', delta: MISSING_KEY_NOTICE };
      yield {
        type: 'done',
        message: createAssistantMessage({
          content: MISSING_KEY_NOTICE,
          toolCalls: [],
          usage: null,
          stopReason: 'stop'
        })
      };
      return;
    }

    const effectiveEffort = reasoningEffort !== undefined
      ? normalizeReasoningEffort(reasoningEffort)
      : this.reasoningEffort;
    const effectivePromptCacheKey = promptCacheKey !== undefined
      ? sanitizePromptCacheKey(promptCacheKey)
      : this.promptCacheKey;

    /** @type {Record<string, any>} */
    let requestBody;
    /** @type {string} */
    let url;
    /** @type {Record<string, string>} */
    let headers;
    const validatedTurnState = sanitizeTurnState(turnState);

    if (isAnthropic) {
      const built = buildAnthropicRequest({
        baseUrl: this.baseUrl,
        apiKey: this.apiKey,
        model: this.model,
        systemPrompt,
        messages: Array.isArray(messages) ? [...messages] : [],
        tools,
        temperature: this.temperature,
        reasoningEffort: effectiveEffort
      });
      url = built.url;
      headers = built.headers;
      requestBody = built.body;
    } else if (isGemini) {
      const built = buildGeminiRequest({
        baseUrl: this.baseUrl,
        apiKey: this.apiKey,
        model: this.model,
        systemPrompt,
        messages: Array.isArray(messages) ? [...messages] : [],
        tools,
        temperature: this.temperature,
        reasoningEffort: effectiveEffort
      });
      url = built.url;
      headers = built.headers;
      requestBody = built.body;
    } else if (isResponses) {
      requestBody = toResponsesApiRequest({
        model: this.model,
        systemPrompt,
        messages: Array.isArray(messages) ? [...messages] : [],
        tools,
        parallelToolCalls,
        thinkingLevel: effectiveEffort
      });
      if (effectivePromptCacheKey) {
        requestBody.prompt_cache_key = effectivePromptCacheKey;
      }
      url = `${this.baseUrl}/responses`;
      headers = {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        ...(validatedTurnState ? { [TURN_STATE_HEADER]: validatedTurnState } : {})
      };
    } else {
      const wireMessages = Array.isArray(messages) ? [...messages] : [];
      if (systemPrompt && wireMessages[0]?.role !== 'system') {
        wireMessages.unshift({ role: 'system', content: systemPrompt });
      }
      requestBody = {
        model: this.model,
        messages: wireMessages,
        tools: openAiTools,
        temperature: this.temperature,
        stream: true,
        // OpenAI 兼容接口会在最后一个 SSE chunk 返回 usage；不支持时下面会自动重试。
        stream_options: { include_usage: true }
      };
      if (effectiveEffort && effectiveEffort !== 'off') {
        requestBody.reasoning_effort = effectiveEffort;
      }
      if (typeof parallelToolCalls === 'boolean') {
        requestBody.parallel_tool_calls = parallelToolCalls;
      }
      if (effectivePromptCacheKey) {
        requestBody.prompt_cache_key = effectivePromptCacheKey;
      }
      url = `${this.baseUrl}/chat/completions`;
      headers = {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        ...(validatedTurnState ? { [TURN_STATE_HEADER]: validatedTurnState } : {})
      };
    }

    let serializedBody = JSON.stringify(requestBody);
    requestChars = serializedBody.length;

    const redactSecretText = (value, maxLength = 400) => {
      let text = String(value ?? '');
      if (this.apiKey && this.apiKey.length >= 6) {
        text = text.replaceAll(this.apiKey, '[redacted]');
      }
      return sanitizeErrorFragment(text, maxLength);
    };

    try {
      while (true) {
        if (signal?.aborted) {
          throw createAbortError();
        }

        const { controller: attemptController, detach } = linkAbortController(signal);
        let shouldRetry = false;
        let retryDelayMs = 0;
        let retryReason = '';
        let retryResetThinking = false;

        try {
          let response;
          for (let stripAttempt = 0; stripAttempt < 5; stripAttempt += 1) {
            serializedBody = JSON.stringify(requestBody);
            requestChars = serializedBody.length;
            const requestHeaders = transientAttempt > 0
              ? { ...headers, Connection: 'close' }
              : { ...headers };
            try {
              response = await this.fetchImpl(url, {
                method: 'POST',
                headers: requestHeaders,
                signal: attemptController.signal,
                body: serializedBody
              });
            } catch (err) {
              lastHttpStatus = null;
              if (isAbortError(err, signal)) {
                throw err?.name === 'AbortError' ? err : createAbortError();
              }
              if (isTransientModelError(err) && transientAttempt < this.maxRetries) {
                shouldRetry = true;
                retryDelayMs = this._getRetryDelayMs(transientAttempt);
                retryReason = formatModelNetworkError(err);
                break;
              }
              throw new Error(formatModelNetworkError(err), { cause: err });
            }

            lastHttpStatus = Number.isFinite(response?.status) ? response.status : null;
            const responseTurnState = sanitizeTurnState(getHeaderCaseInsensitive(response?.headers, TURN_STATE_HEADER));
            if (responseTurnState) {
              lastTurnState = responseTurnState;
              headers[TURN_STATE_HEADER] = responseTurnState;
            }
            const responseRateLimits = parseRateLimitHeaders(response?.headers);
            if (responseRateLimits) {
              lastRateLimits = responseRateLimits;
            }
            if (response.ok) break;

            const errorText = await readErrorMessage(response);
            if (response.status === 400) {
              let stripped = false;
              const mentionsStreamOptions = /stream_options|include_usage/i.test(errorText);
              const mentionsReasoning = isResponses
                ? /\breasoning\b|reasoning\.(?:effort|summary)|invalid.*effort|enum/i.test(errorText)
                : /reasoning_effort|reasoning|invalid.*effort|enum/i.test(errorText);
              const mentionsParallelToolCalls = /parallel_tool_calls|parallel tool/i.test(errorText);
              const mentionsPromptCacheKey = /prompt_cache_key|prompt cache key/i.test(errorText);
              const mentionsGenericUnsupported = /unknown field|unsupported/i.test(errorText);
              const mentionsSpecificField = mentionsStreamOptions
                || mentionsReasoning
                || mentionsParallelToolCalls
                || mentionsPromptCacheKey;
              if (!isResponses && requestBody.stream_options && (mentionsStreamOptions || (!mentionsSpecificField && mentionsGenericUnsupported))) {
                delete requestBody.stream_options;
                stripped = true;
              }
              if (!isResponses && requestBody.reasoning_effort && (mentionsReasoning || (!mentionsSpecificField && mentionsGenericUnsupported))) {
                delete requestBody.reasoning_effort;
                stripped = true;
              }
              if (isResponses && requestBody.reasoning && (mentionsReasoning || (!mentionsSpecificField && mentionsGenericUnsupported))) {
                delete requestBody.reasoning;
                stripped = true;
              }
              if (typeof requestBody.parallel_tool_calls === 'boolean' && mentionsParallelToolCalls) {
                delete requestBody.parallel_tool_calls;
                stripped = true;
              }
              if (requestBody.prompt_cache_key && (mentionsPromptCacheKey || (!mentionsSpecificField && mentionsGenericUnsupported))) {
                delete requestBody.prompt_cache_key;
                stripped = true;
              }
              if (stripped) continue;
            }

            if (isTransientModelError(null, response.status) && transientAttempt < this.maxRetries) {
              shouldRetry = true;
              retryDelayMs = this._getRetryDelayMs(transientAttempt, getHeaderCaseInsensitive(response?.headers, 'retry-after'));
              retryReason = errorText || `HTTP ${response.status}`;
              break;
            }

            throw new Error(errorText || `Model request failed (${response.status})`);
          }

          if (!shouldRetry) {
            if (!response || !response.ok) {
              const errorText = response ? redactSecretText(await readErrorMessage(response), 600) : '';
              throw new Error(errorText || `Model request failed (${response?.status || 'unknown'})`);
            }

            if (!response.body) {
              throw new Error('Model response did not include a readable stream body.');
            }

            if (isAnthropic) {
              reportMeta();
              for await (const ev of parseAnthropicSseStream(response)) {
                yield ev;
              }
              return;
            }
            if (isGemini) {
              reportMeta();
              for await (const ev of parseGeminiSseStream(response)) {
                yield ev;
              }
              return;
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let content = '';
            let thinking = '';
            /** @type {import('./types.js').NormalizedUsage | null} */
            let usage = null;
            /** @type {string | null} */
            let finishReason = null;
            /** @type {Array<{ id: string, name: string, arguments: string }>} */
            const toolCallBuilders = [];
            /** @type {Map<number, { id: string, name: string, arguments: string }>} */
            const responseToolBuilders = new Map();
            /** @type {Map<number, import('./types.js').ToolCall>} */
            const completedResponseToolCalls = new Map();
            /** @type {Extract<import('./types.js').ModelStreamEvent, { type: 'done' }> | null} */
            let completedResponsesEvent = null;

            const assembleResponseToolCalls = () => {
              const indices = new Set([
                ...completedResponseToolCalls.keys(),
                ...responseToolBuilders.keys()
              ]);
              return Array.from(indices)
                .sort((a, b) => a - b)
                .map((index, pos) => {
                  const doneCall = completedResponseToolCalls.get(index);
                  if (doneCall) return doneCall;
                  const builder = responseToolBuilders.get(index);
                  return {
                    id: builder?.id || `call_${pos + 1}`,
                    name: builder?.name || '',
                    arguments: safeParseArguments(builder?.arguments || ''),
                    rawArguments: builder?.arguments || ''
                  };
                });
            };

            /**
             * 解析单个 SSE 事件块并返回需要向下游 yield 的增量事件。
             * @param {string} rawEvent
             * @returns {import('./types.js').ModelStreamEvent[]}
             */
            const parseEventBlock = (rawEvent) => {
              if (isResponses) {
                let eventName = '';
                /** @type {string[]} */
                const dataLines = [];
                for (const line of rawEvent.split(/\r?\n/)) {
                  if (line.startsWith('event:')) {
                    eventName = line.slice(6).trim();
                  } else if (line.startsWith('data:')) {
                    dataLines.push(line.slice(5).trim());
                  }
                }
                if (dataLines.length === 0) return [];
                const payload = dataLines.join('\n').trim();
                if (!payload || payload === '[DONE]') return [];

                const evt = parseResponsesSseEvent(eventName, payload);
                if (!evt) return [];

                if (evt.type === 'text_delta') {
                  content += evt.delta;
                  return [evt];
                }
                if (evt.type === 'thinking_delta') {
                  thinking += evt.delta;
                  return [evt];
                }
                if (evt.type === 'toolcall_delta') {
                  const current = responseToolBuilders.get(evt.index) || { id: '', name: '', arguments: '' };
                  if (evt.id) current.id = evt.id;
                  if (evt.name && !current.name) current.name = evt.name;
                  if (evt.argumentsDelta) current.arguments += evt.argumentsDelta;
                  responseToolBuilders.set(evt.index, current);
                  return [evt];
                }
                if (evt.type === 'toolcall_done') {
                  completedResponseToolCalls.set(evt.index, evt.toolCall);
                  responseToolBuilders.set(evt.index, {
                    id: evt.toolCall.id,
                    name: evt.toolCall.name,
                    arguments: evt.toolCall.rawArguments || ''
                  });
                  return [evt];
                }
                if (evt.type === 'error') {
                  const err = new Error(redactSecretText(evt.message || 'Responses API error', 400));
                  if (evt.code) {
                    /** @type {any} */ (err).code = redactSecretText(evt.code, 64);
                  }
                  throw err;
                }
                if (evt.type === 'done') {
                  if (evt.message.usage) usage = evt.message.usage;
                  const finalToolCalls = evt.message.toolCalls.length > 0
                    ? evt.message.toolCalls
                    : assembleResponseToolCalls();
                  const finalContent = content || evt.message.content;
                  const finalThinking = thinking || evt.message.thinking || '';
                  const stopReason = finalToolCalls.length > 0 ? 'toolUse' : evt.message.stopReason;
                  completedResponsesEvent = {
                    type: 'done',
                    message: createAssistantMessage({
                      content: finalContent,
                      toolCalls: finalToolCalls,
                      usage,
                      thinking: finalThinking || undefined,
                      stopReason
                    })
                  };
                  if (evt.responseId) {
                    completedResponsesEvent.responseId = evt.responseId;
                  }
                  return [];
                }
                return [];
              }

              const dataLines = rawEvent
                .split(/\r?\n/)
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trim());
              if (dataLines.length === 0) return [];

              const payload = dataLines.join('\n').trim();
              if (!payload || payload === '[DONE]') return [];

              let parsed;
              try {
                parsed = JSON.parse(payload);
              } catch {
                return [];
              }
              if (!parsed || typeof parsed !== 'object') return [];
              if (parsed.usage) usage = normalizeUsage(parsed.usage);

              const choice = parsed.choices?.[0];
              if (choice?.finish_reason) finishReason = choice.finish_reason;

              const delta = choice?.delta || {};
              /** @type {import('./types.js').ModelStreamEvent[]} */
              const emitted = [];

              const reasoningDelta = delta.reasoning_content ?? delta.reasoning ?? delta.thinking;
              if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
                thinking += reasoningDelta;
                emitted.push({ type: 'thinking_delta', delta: reasoningDelta });
              }

              if (delta.content) {
                content += delta.content;
                emitted.push({ type: 'text_delta', delta: delta.content });
              }

              // 工具调用的 name 和 arguments 也可能被拆成多段，需要拼接起来。
              for (const partial of delta.tool_calls || []) {
                const index = Number.isInteger(partial.index) ? partial.index : 0;
                const current = toolCallBuilders[index] || { id: '', name: '', arguments: '' };
                /** @type {{ type: 'toolcall_delta', index: number, id?: string, name?: string, argumentsDelta?: string }} */
                const deltaEvent = { type: 'toolcall_delta', index };

                if (partial.id) {
                  current.id = partial.id;
                  deltaEvent.id = partial.id;
                }
                if (partial.function?.name) {
                  current.name += partial.function.name;
                  deltaEvent.name = partial.function.name;
                }
                if (partial.function?.arguments) {
                  current.arguments += partial.function.arguments;
                  deltaEvent.argumentsDelta = partial.function.arguments;
                }

                toolCallBuilders[index] = current;
                emitted.push(deltaEvent);
              }

              return emitted;
            };

            let streamDone = false;
            let yieldedTextDelta = false;
            let yieldedThinkingDelta = false;
            /** @type {any} */
            let streamError = null;
            try {
              while (true) {
                if (signal?.aborted) {
                  throw createAbortError();
                }
                /** @type {ReadableStreamReadResult<Uint8Array>} */
                let chunk;
                try {
                  chunk = await readWithIdleTimeout(reader, this.streamIdleTimeoutMs, attemptController);
                } catch (err) {
                  streamError = err;
                  break;
                }
                const { value, done } = chunk;
                if (done) streamDone = true;
                buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
                const events = buffer.split(/\r?\n\r?\n/);
                buffer = events.pop() || '';
                for (const rawEvent of events) {
                  for (const evt of parseEventBlock(rawEvent)) {
                    if (evt.type === 'text_delta' && evt.delta) {
                      yieldedTextDelta = true;
                    } else if (evt.type === 'thinking_delta' && evt.delta) {
                      yieldedThinkingDelta = true;
                    }
                    yield evt;
                  }
                  if (completedResponsesEvent) break;
                }
                if (completedResponsesEvent || done) break;
              }

              if (!streamError && !completedResponsesEvent && buffer.trim()) {
                for (const evt of parseEventBlock(buffer)) {
                  if (evt.type === 'text_delta' && evt.delta) {
                    yieldedTextDelta = true;
                  } else if (evt.type === 'thinking_delta' && evt.delta) {
                    yieldedThinkingDelta = true;
                  }
                  yield evt;
                }
              }
            } finally {
              if (!streamDone) {
                await reader.cancel().catch(() => {});
              }
              try {
                reader.releaseLock();
              } catch {
                // reader may already be released or canceled
              }
            }

            if (streamError) {
              if (isAbortError(streamError, signal)) {
                throw streamError?.name === 'AbortError' ? streamError : createAbortError();
              }
              if (!yieldedTextDelta && isTransientModelError(streamError) && transientAttempt < this.maxRetries) {
                shouldRetry = true;
                retryDelayMs = this._getRetryDelayMs(transientAttempt);
                retryReason = formatModelNetworkError(streamError);
                retryResetThinking = yieldedThinkingDelta;
              } else {
                throw new Error(formatModelNetworkError(streamError), { cause: streamError });
              }
            } else if (isResponses) {
              reportMeta();
              if (completedResponsesEvent) {
                yield completedResponsesEvent;
              } else {
                const toolCalls = assembleResponseToolCalls();
                yield {
                  type: 'done',
                  message: createAssistantMessage({
                    content,
                    toolCalls,
                    usage,
                    thinking: thinking || undefined,
                    stopReason: toolCalls.length > 0 ? 'toolUse' : 'stop'
                  })
                };
              }
              return;
            } else {
              const toolCalls = toolCallBuilders
                .filter(Boolean)
                .map((builder, idx) => ({
                  id: builder.id || `call_${idx + 1}`,
                  name: builder.name,
                  arguments: safeParseArguments(builder.arguments),
                  rawArguments: builder.arguments
                }));

              reportMeta();
              yield {
                type: 'done',
                message: createAssistantMessage({
                  content,
                  toolCalls,
                  usage,
                  thinking: thinking || undefined,
                  stopReason: mapStopReason(finishReason, toolCalls.length > 0)
                })
              };
              return;
            }
          }
        } finally {
          detach();
        }

        if (shouldRetry) {
          transientAttempt += 1;
          yield {
            type: 'stream_retry',
            attempt: transientAttempt,
            maxRetries: this.maxRetries,
            reason: retryReason || 'transient stream error',
            resetThinking: retryResetThinking
          };
          await sleepWithSignal(retryDelayMs, signal);
          continue;
        }
        return;
      }
    } finally {
      if (!metaReported) {
        reportMeta();
      }
    }
  }

  /**
   * 非流式便捷方法：消费 stream() 并返回最终 AssistantAgentMessage。
   * @param {Object} opts
   * @param {Array<Record<string, any>>} [opts.messages]
   * @param {Array<import('./types.js').ToolDefinition | Record<string, any>>} [opts.tools]
   * @param {string} [opts.systemPrompt]
   * @param {AbortSignal} [opts.signal]
   * @returns {Promise<import('./types.js').AssistantAgentMessage>}
   */
  async chat(opts) {
    /** @type {import('./types.js').AssistantAgentMessage | null} */
    let finalMessage = null;
    for await (const event of this.stream(opts)) {
      if (event.type === 'done') {
        finalMessage = event.message;
      }
    }
    if (!finalMessage) {
      return createAssistantMessage({ content: '', toolCalls: [], usage: null, stopReason: 'stop' });
    }
    return finalMessage;
  }
}
