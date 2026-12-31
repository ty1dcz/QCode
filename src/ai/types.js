// Layer 1 (pi-ai): 规范化消息、Usage 和流事件类型与构造函数。

/**
 * @typedef {Object} NormalizedUsage
 * @property {number | null} promptTokens
 * @property {number | null} completionTokens
 * @property {number | null} totalTokens
 * @property {number | null} cachedTokens
 * @property {number | null} cacheReadTokens
 * @property {number | null} cacheCreationTokens
 * @property {Record<string, any>} raw
 * @property {string[]} [usageKeys] Non-enumerable sorted list of sanitized key names (no values, max 24).
 */

/**
 * @typedef {Object} ToolCall
 * @property {string} id
 * @property {string} name
 * @property {Record<string, any>} arguments
 * @property {string} [rawArguments]
 */

/**
 * @typedef {'stop' | 'toolUse' | 'length' | 'error' | 'aborted'} StopReason
 */

/**
 * @typedef {Object} MessageAttachment
 * @property {string} [id]
 * @property {string} [name]
 * @property {string} [mimeType]
 * @property {'image' | 'file'} kind
 * @property {number} [size]
 * @property {string} [url]
 * @property {string} [dataUrl]
 * @property {string} [imageUrl]
 * @property {string} [textContent]
 * @property {string} [path]
 * @property {boolean} [truncated]
 */

/**
 * @typedef {Object} UserAgentMessage
 * @property {'user'} role
 * @property {string | Array<any>} content
 * @property {MessageAttachment[]} [attachments]
 * @property {number} timestamp
 */

/**
 * @typedef {Object} AssistantMetrics
 * @property {number | null} ttftMs
 * @property {number} durationMs
 * @property {number} generationMs
 * @property {number | null} [thinkingMs]
 * @property {number | null} tps
 * @property {number} outputChars
 * @property {number | null} charsPerSec
 * @property {number | null} promptTokens
 * @property {number | null} completionTokens
 * @property {number | null} totalTokens
 * @property {number | null} cachedTokens
 * @property {number | null} cacheReadTokens
 * @property {number | null} cacheCreationTokens
 * @property {number | null} cacheRate
 * @property {number} toolRounds
 * @property {boolean} [cacheHit]
 * @property {number | null} [lastPromptTokens]
 * @property {number | null} [contextTokens]
 * @property {boolean} [limitReached]
 */

/**
 * @typedef {Object} AssistantAgentMessage
 * @property {'assistant'} role
 * @property {string} content
 * @property {ToolCall[]} toolCalls
 * @property {NormalizedUsage | null} usage
 * @property {StopReason} stopReason
 * @property {string} [errorMessage]
 * @property {string} [thinking]
 * @property {AssistantMetrics} [metrics]
 * @property {number} timestamp
 */

/**
 * @typedef {Object} ToolResultAgentMessage
 * @property {'toolResult'} role
 * @property {string} toolCallId
 * @property {string} toolName
 * @property {string} content
 * @property {boolean} isError
 * @property {any} details
 * @property {number} timestamp
 */

/**
 * @typedef {Object} CompactionSummaryMessage
 * @property {'compactionSummary'} role
 * @property {string} summary
 * @property {number | null} tokensBefore
 * @property {number} timestamp
 */

/**
 * @typedef {Object} CustomAgentMessage
 * @property {'custom'} role
 * @property {string} customType
 * @property {any} content
 * @property {boolean} display
 * @property {boolean} [displayOnly]
 * @property {boolean} [includeInLlm]
 * @property {number} timestamp
 */

/**
 * @typedef {UserAgentMessage | AssistantAgentMessage | ToolResultAgentMessage | CompactionSummaryMessage | CustomAgentMessage} AgentMessage
 */

/**
 * @typedef {Object} ToolDefinition
 * @property {string} name
 * @property {string} [label]
 * @property {string} description
 * @property {string} [promptSnippet]
 * @property {Record<string, any>} parameters
 * @property {(args: Record<string, any>, ctx?: { signal?: AbortSignal, onUpdate?: (partial: any) => void, cwd?: string }) => Promise<any> | any} [execute]
 */

/**
 * @typedef {Object} RateLimitSnapshot
 * @property {number | null} remainingRequests
 * @property {number | null} remainingTokens
 * @property {string | null} resetRequests
 * @property {string | null} resetTokens
 * @property {number | null} limitRequests
 * @property {number | null} limitTokens
 */

/**
 * @typedef {Object} TurnContextMeta
 * @property {number} retryCount
 * @property {number | null} httpStatus
 * @property {number} requestChars
 * @property {number} toolCount
 * @property {string} model
 * @property {string | null} turnState
 * @property {RateLimitSnapshot | null} rateLimits
 */

/**
 * @typedef {| { type: 'text_delta', delta: string }
 *   | { type: 'thinking_delta', delta: string }
 *   | { type: 'toolcall_delta', index: number, id?: string, name?: string, argumentsDelta?: string }
 *   | { type: 'toolcall_done', index: number, toolCall: ToolCall }
 *   | { type: 'stream_retry', attempt: number, maxRetries: number, reason: string, resetThinking?: boolean }
 *   | { type: 'error', message: string, code?: string }
 *   | { type: 'done', message: AssistantAgentMessage, responseId?: string }} ModelStreamEvent
 */

/**
 * 创建用户消息。
 * @param {string | Array<any>} content
 * @param {number} [ts]
 * @param {MessageAttachment[]} [attachments]
 * @returns {UserAgentMessage}
 */
export function createUserMessage(content, ts = Date.now(), attachments) {
  /** @type {UserAgentMessage} */
  const message = {
    role: 'user',
    content: content ?? '',
    timestamp: ts
  };
  if (Array.isArray(attachments) && attachments.length > 0) {
    message.attachments = attachments;
  }
  return message;
}

/**
 * 创建助手消息。
 * @param {Object} [opts]
 * @param {string} [opts.content]
 * @param {ToolCall[]} [opts.toolCalls]
 * @param {NormalizedUsage | null} [opts.usage]
 * @param {StopReason} [opts.stopReason]
 * @param {string} [opts.errorMessage]
 * @param {string} [opts.thinking]
 * @param {AssistantMetrics} [opts.metrics]
 * @param {number} [opts.ts]
 * @returns {AssistantAgentMessage}
 */
export function createAssistantMessage({
  content = '',
  toolCalls = [],
  usage = null,
  stopReason = 'stop',
  errorMessage,
  thinking,
  metrics,
  ts = Date.now()
} = {}) {
  /** @type {AssistantAgentMessage} */
  const message = {
    role: 'assistant',
    content: content ?? '',
    toolCalls: Array.isArray(toolCalls) ? toolCalls : [],
    usage: usage ?? null,
    stopReason,
    timestamp: ts
  };
  if (errorMessage !== undefined) {
    message.errorMessage = errorMessage;
  }
  if (thinking !== undefined && thinking !== '') {
    message.thinking = thinking;
  }
  if (metrics !== undefined) {
    message.metrics = metrics;
  }
  return message;
}

/**
 * 创建工具结果消息。
 * @param {Object} opts
 * @param {string} opts.toolCallId
 * @param {string} [opts.toolName]
 * @param {string} [opts.content]
 * @param {boolean} [opts.isError]
 * @param {any} [opts.details]
 * @param {number} [opts.ts]
 * @returns {ToolResultAgentMessage}
 */
export function createToolResultMessage({
  toolCallId,
  toolName = '',
  content = '',
  isError = false,
  details = null,
  ts = Date.now()
}) {
  return {
    role: 'toolResult',
    toolCallId,
    toolName,
    content: typeof content === 'string' ? content : JSON.stringify(content ?? ''),
    isError: Boolean(isError),
    details: details ?? null,
    timestamp: ts
  };
}

/**
 * 创建压缩摘要消息。
 * @param {Object} opts
 * @param {string} opts.summary
 * @param {number | null} [opts.tokensBefore]
 * @param {number} [opts.ts]
 * @returns {CompactionSummaryMessage}
 */
export function createCompactionSummaryMessage({
  summary,
  tokensBefore = null,
  ts = Date.now()
}) {
  return {
    role: 'compactionSummary',
    summary: String(summary ?? ''),
    tokensBefore: tokensBefore ?? null,
    timestamp: ts
  };
}

/**
 * 创建自定义扩展/应用消息。
 * @param {Object} opts
 * @param {string} opts.customType
 * @param {any} opts.content
 * @param {boolean} [opts.display]
 * @param {boolean} [opts.displayOnly]
 * @param {boolean} [opts.includeInLlm]
 * @param {number} [opts.ts]
 * @returns {CustomAgentMessage}
 */
export function createCustomMessage({
  customType,
  content,
  display = true,
  displayOnly,
  includeInLlm,
  ts = Date.now()
}) {
  /** @type {CustomAgentMessage} */
  const message = {
    role: 'custom',
    customType: String(customType ?? 'custom'),
    content,
    display: Boolean(display),
    timestamp: ts
  };
  if (displayOnly !== undefined) message.displayOnly = Boolean(displayOnly);
  if (includeInLlm !== undefined) message.includeInLlm = Boolean(includeInLlm);
  return message;
}

/**
 * 创建单次模型请求的标准化元数据快照（不包含任何鉴权请求头）。
 * @param {Object} [opts]
 * @param {number} [opts.retryCount]
 * @param {number | null} [opts.httpStatus]
 * @param {number} [opts.requestChars]
 * @param {number} [opts.toolCount]
 * @param {string} [opts.model]
 * @param {string | null} [opts.turnState]
 * @param {RateLimitSnapshot | null} [opts.rateLimits]
 * @returns {TurnContextMeta}
 */
export function createTurnContextMeta({
  retryCount = 0,
  httpStatus = null,
  requestChars = 0,
  toolCount = 0,
  model = '',
  turnState = null,
  rateLimits = null
} = {}) {
  return {
    retryCount: Number.isFinite(retryCount) ? Math.max(0, Math.floor(retryCount)) : 0,
    httpStatus: Number.isFinite(httpStatus) ? Number(httpStatus) : null,
    requestChars: Number.isFinite(requestChars) ? Math.max(0, Math.floor(requestChars)) : 0,
    toolCount: Number.isFinite(toolCount) ? Math.max(0, Math.floor(toolCount)) : 0,
    model: String(model ?? ''),
    turnState: typeof turnState === 'string' && turnState.length > 0 ? turnState : null,
    rateLimits: rateLimits && typeof rateLimits === 'object' ? rateLimits : null
  };
}

const MAX_USAGE_KEYS = 24;
const MAX_USAGE_KEY_LENGTH = 64;
const USAGE_KEY_DETAIL_CONTAINERS = ['prompt_tokens_details', 'input_tokens_details'];

function isSafeUsageKey(key) {
  if (typeof key !== 'string') return false;
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > MAX_USAGE_KEY_LENGTH) return false;
  if (/^sk-[A-Za-z0-9._-]{8,}$/i.test(trimmed)) return false;
  return /^[A-Za-z0-9_.-]+$/.test(trimmed);
}

/**
 * 提取 top-level 与 prompt_tokens_details / input_tokens_details 的键名集合（仅键名，不含值）。
 * @param {Record<string, any>} raw
 * @returns {string[]}
 */
function extractUsageKeys(raw) {
  /** @type {Set<string>} */
  const keys = new Set();
  for (const key of Object.keys(raw)) {
    if (isSafeUsageKey(key)) {
      keys.add(key);
    }
  }
  for (const containerKey of USAGE_KEY_DETAIL_CONTAINERS) {
    const nested = raw[containerKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      for (const subKey of Object.keys(nested)) {
        if (isSafeUsageKey(subKey)) {
          keys.add(`${containerKey}.${subKey}`);
        }
      }
    }
  }
  return Array.from(keys).sort().slice(0, MAX_USAGE_KEYS);
}

/**
 * 不同供应商对缓存 token 的字段命名不同，这里统一成应用自己的格式。
 * @param {Record<string, any> | null | undefined} raw
 * @returns {NormalizedUsage | null}
 */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const promptDetailsRaw = raw.prompt_tokens_details
    || raw.promptTokensDetails
    || raw.input_tokens_details
    || raw.inputTokensDetails;
  const promptDetails = promptDetailsRaw && typeof promptDetailsRaw === 'object' && !Array.isArray(promptDetailsRaw)
    ? promptDetailsRaw
    : {};
  const cacheReadTokens = raw.cache_read_input_tokens
    ?? raw.cache_read_tokens
    ?? raw.cache_read
    ?? raw.prompt_cache_hit_tokens
    ?? raw.cached_prompt_tokens
    ?? raw.cached_input_tokens
    ?? raw.cached_tokens
    ?? raw.cachedContentTokenCount
    ?? promptDetails.cache_read_input_tokens
    ?? promptDetails.prompt_cache_hit_tokens
    ?? promptDetails.cached_input_tokens
    ?? promptDetails.cached_tokens
    ?? promptDetails.cache_read
    ?? null;
  const cacheCreationTokens = raw.cache_creation_input_tokens
    ?? raw.cache_creation_tokens
    ?? promptDetails.cache_creation_input_tokens
    ?? null;
  const normalized = {
    promptTokens: raw.prompt_tokens ?? raw.input_tokens ?? raw.promptTokenCount ?? null,
    completionTokens: raw.completion_tokens ?? raw.output_tokens ?? raw.candidatesTokenCount ?? null,
    totalTokens: raw.total_tokens ?? raw.totalTokenCount ?? null,
    cachedTokens: cacheReadTokens,
    cacheReadTokens,
    cacheCreationTokens,
    raw
  };
  // 定义为不可枚举属性以兼容既有 assert.deepEqual(normalizeUsage({}), ...) 契约，
  // 调用方/Trace 可通过 usage.usageKeys 直接读取。
  Object.defineProperty(normalized, 'usageKeys', {
    value: extractUsageKeys(raw),
    enumerable: false,
    configurable: true,
    writable: false
  });
  return normalized;
}
