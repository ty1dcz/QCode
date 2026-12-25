// Layer 1 (pi-ai): OpenAI 兼容流式模型客户端。
import { createAssistantMessage, normalizeUsage } from './types.js';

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
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 800;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;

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
 * 解析 Retry-After 响应头（仅接受 <= 15s 的合理等待时间）。
 * @param {string | null | undefined} headerValue
 * @returns {number | null}
 */
function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;
  const raw = String(headerValue).trim();
  if (!raw) return null;
  let ms = NaN;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    ms = Number(raw) * 1000;
  } else {
    const parsedDate = Date.parse(raw);
    if (Number.isFinite(parsedDate)) {
      ms = parsedDate - Date.now();
    }
  }
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_RETRY_AFTER_MS) {
    return null;
  }
  return Math.round(ms);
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

function isLoopbackBaseUrl(rawUrl) {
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
   * @returns {number}
   */
  _getRetryDelayMs(attempt, retryAfterHeader) {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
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
   * 流式调用模型，产出 thinking_delta / text_delta / toolcall_delta / done 事件。
   * @param {Object} opts
   * @param {Array<Record<string, any>>} [opts.messages] OpenAI wire format messages
   * @param {Array<import('./types.js').ToolDefinition | Record<string, any>>} [opts.tools]
   * @param {string} [opts.systemPrompt]
   * @param {'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'} [opts.reasoningEffort]
   * @param {AbortSignal} [opts.signal]
   * @param {(meta: { retryCount: number, httpStatus: number | null, requestChars: number, toolCount: number, model: string }) => void} [opts.onMeta]
   * @returns {AsyncGenerator<import('./types.js').ModelStreamEvent, void, unknown>}
   */
  async *stream({ messages = [], tools = [], systemPrompt, reasoningEffort, signal, onMeta } = {}) {
    const safeOnMeta = typeof onMeta === 'function' ? onMeta : null;
    const openAiTools = toOpenAiTools(tools);
    const toolCount = openAiTools ? openAiTools.length : 0;
    let lastHttpStatus = null;
    let transientAttempt = 0;
    let requestChars = 0;
    let metaReported = false;
    const reportMeta = (override = {}) => {
      if (!safeOnMeta) return;
      metaReported = true;
      try {
        safeOnMeta({
          retryCount: override.retryCount ?? transientAttempt,
          httpStatus: override.httpStatus !== undefined ? override.httpStatus : lastHttpStatus,
          requestChars: override.requestChars ?? requestChars,
          toolCount: override.toolCount ?? toolCount,
          model: this.model
        });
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

    const wireMessages = Array.isArray(messages) ? [...messages] : [];
    if (systemPrompt && wireMessages[0]?.role !== 'system') {
      wireMessages.unshift({ role: 'system', content: systemPrompt });
    }

    const effectiveEffort = reasoningEffort !== undefined
      ? normalizeReasoningEffort(reasoningEffort)
      : this.reasoningEffort;

    /** @type {Record<string, any>} */
    const requestBody = {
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

    const url = `${this.baseUrl}/chat/completions`;
    const headers = {
      'Content-Type': 'application/json',
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {})
    };

    let serializedBody = JSON.stringify(requestBody);
    requestChars = serializedBody.length;

    try {
      while (true) {
        if (signal?.aborted) {
          throw createAbortError();
        }

        const { controller: attemptController, detach } = linkAbortController(signal);
        let shouldRetry = false;
        let retryDelayMs = 0;

        try {
          let response;
          for (let stripAttempt = 0; stripAttempt < 3; stripAttempt += 1) {
            serializedBody = JSON.stringify(requestBody);
            requestChars = serializedBody.length;
            try {
              response = await this.fetchImpl(url, {
                method: 'POST',
                headers,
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
                break;
              }
              throw new Error(formatModelNetworkError(err), { cause: err });
            }

            lastHttpStatus = Number.isFinite(response?.status) ? response.status : null;
            if (response.ok) break;

            const errorText = await readErrorMessage(response);
            if (response.status === 400) {
              let stripped = false;
              if (requestBody.stream_options && /stream_options|include_usage|unknown field|unsupported/i.test(errorText)) {
                delete requestBody.stream_options;
                stripped = true;
              }
              if (requestBody.reasoning_effort && /reasoning_effort|reasoning|unknown field|unsupported|invalid.*effort|enum/i.test(errorText)) {
                delete requestBody.reasoning_effort;
                stripped = true;
              }
              if (stripped) continue;
            }

            if (isTransientModelError(null, response.status) && transientAttempt < this.maxRetries) {
              shouldRetry = true;
              retryDelayMs = this._getRetryDelayMs(transientAttempt, response.headers?.get?.('retry-after'));
              break;
            }

            throw new Error(errorText || `Model request failed (${response.status})`);
          }

          if (!shouldRetry) {
            if (!response || !response.ok) {
              const errorText = response ? await readErrorMessage(response) : '';
              throw new Error(errorText || `Model request failed (${response?.status || 'unknown'})`);
            }

            if (!response.body) {
              throw new Error('Model response did not include a readable stream body.');
            }

            // Chat Completions 的流式响应是 SSE，每一段数据以 data: 开头。
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let content = '';
            let thinking = '';
            /** @type {Array<{ id: string, name: string, arguments: string }>} */
            const toolCallBuilders = [];
            /** @type {import('./types.js').NormalizedUsage | null} */
            let usage = null;
            /** @type {string | null} */
            let finishReason = null;

            /**
             * 解析单个 SSE 事件块并返回需要向下游 yield 的增量事件。
             * @param {string} rawEvent
             * @returns {import('./types.js').ModelStreamEvent[]}
             */
            const parseEventBlock = (rawEvent) => {
              const dataLines = rawEvent
                .split(/\r?\n/)
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trim());
              if (dataLines.length === 0) return [];

              const payload = dataLines.join('\n').trim();
              if (!payload || payload === '[DONE]') return [];

              const parsed = JSON.parse(payload);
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
            let yieldedDelta = false;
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
                    if (evt.type === 'thinking_delta' || evt.type === 'text_delta' || evt.type === 'toolcall_delta') {
                      yieldedDelta = true;
                    }
                    yield evt;
                  }
                }
                if (done) break;
              }

              if (!streamError && buffer.trim()) {
                for (const evt of parseEventBlock(buffer)) {
                  if (evt.type === 'thinking_delta' || evt.type === 'text_delta' || evt.type === 'toolcall_delta') {
                    yieldedDelta = true;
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
              if (!yieldedDelta && isTransientModelError(streamError) && transientAttempt < this.maxRetries) {
                shouldRetry = true;
                retryDelayMs = this._getRetryDelayMs(transientAttempt);
              } else {
                throw new Error(formatModelNetworkError(streamError), { cause: streamError });
              }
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
