// Layer 2 (pi-agent-core): 无状态可组合的 Agent 核心循环。
import { createAssistantMessage, createToolResultMessage } from '../ai/types.js';
import { defaultConvertToLlm } from './context.js';

const STEERING_SKIP_REASON = 'Skipped due to queued user steering.';
const LOOP_SKIP_REASON = 'Skipped due to loop detection.';
const MISSING_TOOL_RESULT_CONTENT = 'Tool call aborted or missing result.';
const DEFAULT_MAX_PARALLEL_TOOLS = 6;
const MIN_PARALLEL_TOOLS = 1;
const MAX_PARALLEL_TOOLS = 16;
const LOOP_EXEMPT_TOOLS = new Set(['process_status']);
const LOOP_WARNING_REPEAT_COUNT = 3;
const LOOP_STOP_REPEAT_COUNT = 5;
const LOOP_WARNING_ERROR_STREAK = 5;

/**
 * 递归规范化参数值：对象键按字典序排序、字符串压缩空白差异。
 * @param {any} value
 * @returns {any}
 */
function canonicalizeValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.trim().replace(/\s+/g, ' ');
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (typeof value === 'object') {
    /** @type {Record<string, any>} */
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return String(value);
}

/**
 * 计算工具调用的确定性签名。
 * @param {string} toolName
 * @param {any} args
 * @returns {string}
 */
function getToolCallSignature(toolName, args) {
  try {
    return `${String(toolName || '')}:${JSON.stringify(canonicalizeValue(args ?? {}))}`;
  } catch {
    return `${String(toolName || '')}:${String(args ?? '')}`;
  }
}

/**
 * 估算发送给模型的请求字符数（仅返回长度，不暴露原始内容）。
 * @param {string} systemPrompt
 * @param {any[]} llmMessages
 * @param {any[]} roundTools
 * @returns {number}
 */
function estimateRequestChars(systemPrompt, llmMessages, roundTools) {
  try {
    return JSON.stringify({
      systemPrompt: systemPrompt || '',
      messages: llmMessages || [],
      tools: roundTools || []
    }).length;
  } catch {
    return 0;
  }
}

/**
 * @param {number} maxToolRounds
 * @param {'max_rounds' | 'loop_detected'} [reason]
 * @param {{ toolName?: string, count?: number }} [detail]
 * @returns {string}
 */
function buildWrapUpInstruction(maxToolRounds, reason = 'max_rounds', detail = {}) {
  if (reason === 'loop_detected') {
    const toolLabel = detail.toolName ? ` "${detail.toolName}"` : '';
    const countLabel = detail.count ? ` ${detail.count} times` : ' repeatedly';
    return `Loop detection stopped this turn because tool${toolLabel} repeated${countLabel} with identical arguments or kept failing. Do NOT call any tools. Briefly explain what you attempted, why it appears stuck or blocked, your concrete findings so far, and the exact next step or question for the user.`;
  }
  return `You have reached the per-turn tool-call limit (${maxToolRounds} rounds). Do NOT call any tools. Briefly summarize your concrete findings so far, key files read, changes made (if any), and the exact next step so the user can reply "继续" to keep going.`;
}

/**
 * @param {number} maxToolRounds
 * @param {'max_rounds' | 'loop_detected'} [reason]
 * @param {{ toolName?: string, count?: number }} [detail]
 * @returns {string}
 */
function buildLimitFallbackText(maxToolRounds, reason = 'max_rounds', detail = {}) {
  if (reason === 'loop_detected') {
    const toolLabel = detail.toolName ? `（${detail.toolName}）` : '';
    const countLabel = detail.count ? `连续重复 ${detail.count} 次` : '重复调用';
    return `检测到工具${toolLabel}${countLabel}循环，已自动暂停本轮执行。已完成的所有工具结果均已保留，请调整方向、排查阻塞原因或回复“继续”。`;
  }
  return `已达到本轮工具调用上限（${maxToolRounds} 轮），已完成的所有工具结果均已保留。请回复“继续”，我将基于当前进度继续处理。`;
}

/**
 * @param {any} error
 * @returns {boolean}
 */
function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

/**
 * 将工具原始返回值规范化为 `{ content, details, isError }`。
 * @param {any} raw
 * @returns {{ content: string, details: any, isError: boolean }}
 */
function normalizeToolOutput(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const keys = Object.keys(raw);
    const isAlreadyNormalized = typeof raw.content === 'string'
      && ('isError' in raw || keys.every((k) => k === 'content' || k === 'details' || k === 'isError'));
    if (isAlreadyNormalized) {
      return {
        content: raw.content,
        details: raw.details ?? null,
        isError: Boolean(raw.isError)
      };
    }
    return {
      content: JSON.stringify(raw, null, 2),
      details: raw,
      isError: false
    };
  }
  if (typeof raw === 'string') {
    return { content: raw, details: null, isError: false };
  }
  return {
    content: raw === undefined || raw === null ? '' : String(raw),
    details: raw ?? null,
    isError: false
  };
}

/**
 * 累加多轮模型调用的 Usage 统计。
 * @param {import('../ai/types.js').NormalizedUsage | null} acc
 * @param {import('../ai/types.js').NormalizedUsage | null | undefined} next
 * @returns {import('../ai/types.js').NormalizedUsage | null}
 */
function mergeUsage(acc, next) {
  if (!next) return acc;
  if (!acc) return { ...next };

  const sum = (a, b) => {
    if (typeof a === 'number' && typeof b === 'number') return a + b;
    if (typeof b === 'number') return b;
    if (typeof a === 'number') return a;
    return null;
  };

  return {
    promptTokens: sum(acc.promptTokens, next.promptTokens),
    completionTokens: sum(acc.completionTokens, next.completionTokens),
    totalTokens: sum(acc.totalTokens, next.totalTokens),
    cachedTokens: sum(acc.cachedTokens, next.cachedTokens),
    cacheReadTokens: sum(acc.cacheReadTokens, next.cacheReadTokens),
    cacheCreationTokens: sum(acc.cacheCreationTokens, next.cacheCreationTokens),
    raw: next.raw
  };
}

/**
 * 规范化并发工具上限，默认 6，限制在 1..16。
 * @param {any} value
 * @returns {number}
 */
function clampMaxParallelTools(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_PARALLEL_TOOLS;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_MAX_PARALLEL_TOOLS;
  return Math.min(MAX_PARALLEL_TOOLS, Math.max(MIN_PARALLEL_TOOLS, Math.floor(n)));
}

/**
 * 提取 assistant 消息上的待配对 tool call 列表（兼容 canonical `toolCalls` 与 OpenAI wire `tool_calls`）。
 * @param {any} msg
 * @returns {Array<{ id: string, name: string, isWire: boolean }> | null}
 */
function getAssistantPendingCalls(msg) {
  if (msg?.role !== 'assistant') return null;
  const isCanonical = Array.isArray(msg.toolCalls);
  const rawCalls = isCanonical
    ? msg.toolCalls
    : (Array.isArray(msg.tool_calls) ? msg.tool_calls : []);
  if (rawCalls.length === 0) return null;
  return rawCalls.map((call) => ({
    id: String(call?.id ?? ''),
    name: String(call?.name ?? call?.function?.name ?? ''),
    isWire: !isCanonical
  }));
}

/**
 * 构造缺失或中断工具调用的配对占位结果（保留用户目标与 assistant 调用上下文）。
 * @param {{ id: string, name: string, isWire: boolean }} call
 * @returns {Record<string, any>}
 */
function buildMissingToolResultStub(call) {
  if (call.isWire) {
    return {
      role: 'tool',
      tool_call_id: call.id,
      content: MISSING_TOOL_RESULT_CONTENT
    };
  }
  return {
    role: 'toolResult',
    toolCallId: call.id,
    toolName: call.name,
    content: MISSING_TOOL_RESULT_CONTENT,
    isError: true
  };
}

/**
 * 校验并修复消息历史中的工具调用/结果配对不变量：
 * - 每个 `assistant.toolCalls[i].id`（或 wire `tool_calls[i].id`）在下一条 `assistant` / `user` / `system` / `compactionSummary` 消息或结尾前必须有匹配的 toolResult；缺失时补齐占位错误结果，绝不丢弃用户目标。
 * - 丢弃没有对应前置 `assistant` 调用（或重复）的孤立 toolResult。
 * - 已完全合法的历史直接返回原数组引用（零修改、零拷贝快路径）。
 * @template {Record<string, any>} T
 * @param {T[]} messages
 * @returns {Array<T | Record<string, any>>}
 */
export function ensurePairedToolHistory(messages) {
  if (!Array.isArray(messages)) return [];
  if (messages.length === 0) return messages;

  /** @type {Array<any> | null} */
  let out = null;
  const ensureOut = (upToIndex) => {
    if (out === null) {
      out = messages.slice(0, upToIndex);
    }
    return out;
  };

  /** @type {Array<{ id: string, name: string, isWire: boolean }>} */
  let pendingCalls = [];
  /** @type {Set<number>} */
  let answeredIndices = new Set();
  let unansweredCount = 0;

  const flushPending = (upToIndex) => {
    if (unansweredCount > 0) {
      const target = ensureOut(upToIndex);
      for (let k = 0; k < pendingCalls.length; k += 1) {
        if (!answeredIndices.has(k)) {
          target.push(buildMissingToolResultStub(pendingCalls[k]));
        }
      }
    }
    pendingCalls = [];
    answeredIndices = new Set();
    unansweredCount = 0;
  };

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') {
      ensureOut(i);
      continue;
    }

    if (msg.role === 'toolResult' || msg.role === 'tool') {
      const callId = String(msg.toolCallId ?? msg.tool_call_id ?? '');
      let matchIdx = -1;
      if (unansweredCount > 0) {
        for (let k = 0; k < pendingCalls.length; k += 1) {
          if (!answeredIndices.has(k) && pendingCalls[k].id === callId) {
            matchIdx = k;
            break;
          }
        }
      }
      if (matchIdx === -1) {
        ensureOut(i);
        continue;
      }
      answeredIndices.add(matchIdx);
      unansweredCount -= 1;
      if (out !== null) {
        out.push(msg);
      }
      continue;
    }

    if (msg.role === 'assistant') {
      flushPending(i);
      const calls = getAssistantPendingCalls(msg);
      if (calls) {
        pendingCalls = calls;
        answeredIndices = new Set();
        unansweredCount = calls.length;
      }
      if (out !== null) {
        out.push(msg);
      }
      continue;
    }

    if (msg.role === 'user' || msg.role === 'compactionSummary' || msg.role === 'system') {
      flushPending(i);
      if (out !== null) {
        out.push(msg);
      }
      continue;
    }

    // custom 等非 LLM 控制消息不打断当前待配对的工具批次。
    if (out !== null) {
      out.push(msg);
    }
  }

  flushPending(messages.length);
  return out ?? messages;
}

/**
 * 将单轮 toolCalls 划分为连续子批次：
 * - 连续 >= 2 个 parallel-safe 调用合并为一个并发批次；
 * - 非 parallel-safe 调用或孤立的单个调用保持串行屏障。
 * @param {import('../ai/types.js').ToolCall[]} toolCalls
 * @param {(call: import('../ai/types.js').ToolCall) => boolean} isParallelSafe
 * @returns {Array<{ parallel: boolean, calls: import('../ai/types.js').ToolCall[] }>}
 */
function partitionToolCallBatches(toolCalls, isParallelSafe) {
  /** @type {Array<{ parallel: boolean, calls: import('../ai/types.js').ToolCall[] }>} */
  const batches = [];
  let i = 0;
  while (i < toolCalls.length) {
    if (!isParallelSafe(toolCalls[i])) {
      batches.push({ parallel: false, calls: [toolCalls[i]] });
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < toolCalls.length && isParallelSafe(toolCalls[j])) {
      j += 1;
    }
    if (j - i >= 2) {
      batches.push({ parallel: true, calls: toolCalls.slice(i, j) });
    } else {
      batches.push({ parallel: false, calls: [toolCalls[i]] });
    }
    i = j;
  }
  return batches;
}

/**
 * 创建一个与父 AbortSignal 联动的批次级 AbortController，用于并发取消同批次调用。
 * @param {AbortSignal | undefined} parentSignal
 * @returns {{ controller: AbortController, signal: AbortSignal, cleanup: () => void }}
 */
function linkAbortSignal(parentSignal) {
  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort(parentSignal?.reason || new DOMException('Request aborted', 'AbortError'));
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  return {
    controller,
    signal: controller.signal,
    cleanup: () => {
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  };
}

/**
 * 创建一个带可选超时的工具执行 AbortSignal 包装器。
 * @param {AbortSignal | undefined} parentSignal
 * @param {number | undefined} timeoutMs
 * @returns {{ signal: AbortSignal | undefined, cleanup: () => void }}
 */
function createToolAbortSignal(parentSignal, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) {
    return { signal: parentSignal, cleanup: () => {} };
  }
  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort(parentSignal?.reason || new DOMException('Request aborted', 'AbortError'));
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Tool execution timed out after ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  };
}

/**
 * @param {(() => Promise<any[]> | any[]) | undefined} getter
 * @returns {Promise<import('../ai/types.js').AgentMessage[]>}
 */
async function drainQueue(getter) {
  if (typeof getter !== 'function') return [];
  const items = await getter();
  return Array.isArray(items) ? items.filter(Boolean) : [];
}

/**
 * @typedef {Object} AgentLoopContext
 * @property {string} [systemPrompt]
 * @property {import('../ai/types.js').AgentMessage[]} [messages]
 * @property {import('../ai/types.js').ToolDefinition[]} [tools]
 */

/**
 * @typedef {Object} AgentLoopConfig
 * @property {{ stream: (opts: any) => AsyncIterable<import('../ai/types.js').ModelStreamEvent> }} model
 * @property {number} [maxToolRounds]
 * @property {(messages: import('../ai/types.js').AgentMessage[], signal?: AbortSignal) => Promise<import('../ai/types.js').AgentMessage[]> | import('../ai/types.js').AgentMessage[]} [transformContext]
 * @property {(messages: import('../ai/types.js').AgentMessage[]) => Promise<Array<Record<string, any>>> | Array<Record<string, any>>} [convertToLlm]
 * @property {() => Promise<import('../ai/types.js').AgentMessage[]> | import('../ai/types.js').AgentMessage[]} [getSteeringMessages]
 * @property {() => Promise<import('../ai/types.js').AgentMessage[]> | import('../ai/types.js').AgentMessage[]} [getFollowUpMessages]
 * @property {(name: string) => Promise<import('../ai/types.js').ToolDefinition | null | undefined> | import('../ai/types.js').ToolDefinition | null | undefined} [resolveToolByName]
 * @property {(tools: import('../ai/types.js').ToolDefinition[]) => Promise<void> | void} [onActivateTools]
 * @property {number} [toolTimeoutMs]
 * @property {(toolName: string, args: any) => boolean} [isParallelSafeTool]
 * @property {boolean} [parallelToolCalls]
 * @property {number} [maxParallelTools]
 * @property {string} [cwd]
 */

/**
 * 执行完整的 Agent 循环：流式推理 -> 工具调用 -> steering 中断 -> followUp 续跑。
 * @param {import('../ai/types.js').AgentMessage[]} prompts
 * @param {AgentLoopContext} context
 * @param {AgentLoopConfig} config
 * @param {AbortSignal} [signal]
 * @param {(event: Record<string, any>) => void} [emit]
 * @returns {Promise<{
 *   messages: import('../ai/types.js').AgentMessage[],
 *   newMessages: import('../ai/types.js').AgentMessage[],
 *   toolRounds: number,
 *   usage: import('../ai/types.js').NormalizedUsage | null,
 *   metrics: import('../ai/types.js').AssistantMetrics,
 *   lastAssistantMessage: import('../ai/types.js').AssistantAgentMessage | null,
 *   aborted: boolean,
 *   limitReached: boolean,
 *   limitReason: 'max_rounds' | 'loop_detected' | null
 * }>}
 */
export async function agentLoop(prompts, context, config, signal, emit = () => {}) {
  const safeEmit = typeof emit === 'function' ? emit : () => {};
  const systemPrompt = context?.systemPrompt ?? '';
  const tools = Array.isArray(context?.tools) ? context.tools : [];
  /** @type {import('../ai/types.js').AgentMessage[]} */
  const messages = Array.isArray(context?.messages) ? [...context.messages] : [];
  /** @type {import('../ai/types.js').AgentMessage[]} */
  const newMessages = [];

  const model = config?.model;
  if (!model || typeof model.stream !== 'function') {
    throw new Error('agentLoop requires config.model with a stream() method.');
  }
  const maxToolRounds = config?.maxToolRounds ?? 8;
  const transformContext = config?.transformContext;
  const convertToLlm = config?.convertToLlm ?? defaultConvertToLlm;
  const getSteeringMessages = config?.getSteeringMessages;
  const getFollowUpMessages = config?.getFollowUpMessages;
  const resolveToolByName = typeof config?.resolveToolByName === 'function' ? config.resolveToolByName : null;
  const onActivateTools = typeof config?.onActivateTools === 'function' ? config.onActivateTools : null;
  const toolTimeoutMs = config?.toolTimeoutMs;
  const reasoningEffort = config?.reasoningEffort;
  const isParallelSafeTool = typeof config?.isParallelSafeTool === 'function' ? config.isParallelSafeTool : null;
  const parallelToolCalls = typeof config?.parallelToolCalls === 'boolean' ? config.parallelToolCalls : undefined;
  const maxParallelTools = clampMaxParallelTools(config?.maxParallelTools);
  const cwd = config?.cwd ?? process.cwd();

  /** @type {import('../ai/types.js').ToolDefinition[]} */
  const activeTools = [...tools];
  const toolMap = new Map(activeTools.map((tool) => [tool.name, tool]));

  /**
   * 运行中动态激活工具（去重后立即加入 activeTools / toolMap）。
   * @param {Array<string | import('../ai/types.js').ToolDefinition>} entries
   * @returns {Promise<string[]>}
   */
  const activateToolEntries = async (entries) => {
    if (!Array.isArray(entries) || entries.length === 0) return [];
    /** @type {import('../ai/types.js').ToolDefinition[]} */
    const newlyActivated = [];
    /** @type {string[]} */
    const activatedNames = [];
    for (const entry of entries) {
      /** @type {import('../ai/types.js').ToolDefinition | null | undefined} */
      let toolDef = null;
      if (typeof entry === 'string') {
        const name = entry.trim();
        if (!name || toolMap.has(name)) continue;
        if (resolveToolByName) {
          try {
            toolDef = await resolveToolByName(name);
          } catch {
            toolDef = null;
          }
        }
      } else if (entry && typeof entry === 'object' && typeof entry.name === 'string' && entry.name.trim()) {
        toolDef = entry;
      }
      if (!toolDef || typeof toolDef !== 'object' || typeof toolDef.name !== 'string') continue;
      const name = toolDef.name.trim();
      if (!name || toolMap.has(name)) continue;
      toolMap.set(name, toolDef);
      activeTools.push(toolDef);
      newlyActivated.push(toolDef);
      activatedNames.push(name);
    }
    if (activatedNames.length > 0) {
      if (onActivateTools) {
        try {
          await onActivateTools(newlyActivated);
        } catch {
          // Non-fatal activation callback error.
        }
      }
      safeEmit({ type: 'tools_activated', tools: activatedNames });
    }
    return activatedNames;
  };

  /** @param {import('../ai/types.js').AgentMessage[]} list */
  const appendMessages = (list) => {
    for (const msg of list) {
      messages.push(msg);
      newMessages.push(msg);
      safeEmit({ type: 'message_start', role: msg.role, message: msg });
      safeEmit({ type: 'message_end', role: msg.role, message: msg });
    }
  };

  let toolRounds = 0;
  let round = 0;
  /** @type {import('../ai/types.js').NormalizedUsage | null} */
  let usage = null;
  /** @type {number | null} */
  let lastPromptTokens = null;
  /** @type {number | null} */
  let lastCompletionTokens = null;
  /** @type {import('../ai/types.js').AssistantAgentMessage | null} */
  let lastAssistantMessage = null;
  let aborted = Boolean(signal?.aborted);
  let limitReached = false;
  /** @type {'max_rounds' | 'loop_detected' | null} */
  let limitReason = null;
  let agentEndedEmitted = false;
  /** @type {string | null} */
  let lastCallSignature = null;
  let sameCallStreak = 0;
  let consecutiveErrorStreak = 0;
  /** @type {string | null} */
  let pendingLoopNudge = null;
  const runStartAt = performance.now();
  /** @type {number | null} */
  let runFirstTokenAt = null;
  /** @type {number | null} */
  let runFirstThinkingAt = null;
  /** @type {number | null} */
  let runLastThinkingAt = null;

  /**
   * 记录累计 usage 以及最近一轮返回 usage 的单轮上下文 token。
   * @param {import('../ai/types.js').NormalizedUsage | null | undefined} nextUsage
   */
  const recordUsage = (nextUsage) => {
    if (!nextUsage) return;
    usage = mergeUsage(usage, nextUsage);
    if (typeof nextUsage.promptTokens === 'number' || typeof nextUsage.completionTokens === 'number') {
      lastPromptTokens = typeof nextUsage.promptTokens === 'number' ? nextUsage.promptTokens : null;
      lastCompletionTokens = typeof nextUsage.completionTokens === 'number' ? nextUsage.completionTokens : null;
    }
  };

  /**
   * @param {Object} opts
   * @param {number} opts.startAt
   * @param {number | null} opts.firstTokenAt
   * @param {number | null} [opts.firstThinkingAt]
   * @param {number | null} [opts.lastThinkingAt]
   * @param {number} opts.endAt
   * @param {import('../ai/types.js').NormalizedUsage | null | undefined} opts.usage
   * @param {number | null} [opts.lastPromptTokens]
   * @param {number | null} [opts.lastCompletionTokens]
   * @param {string} opts.content
   * @param {number} opts.toolRounds
   * @param {boolean} [opts.limitReached]
   * @param {'max_rounds' | 'loop_detected' | null} [opts.limitReason]
   * @returns {import('../ai/types.js').AssistantMetrics}
   */
  const buildMetrics = ({
    startAt,
    firstTokenAt,
    firstThinkingAt = null,
    lastThinkingAt = null,
    endAt,
    usage: u,
    lastPromptTokens: lp = u?.promptTokens ?? null,
    lastCompletionTokens: lc = u?.completionTokens ?? null,
    content,
    toolRounds: rounds,
    limitReached: hitLimit = false,
    limitReason: reason = null
  }) => {
    const durationMs = Math.max(0, Math.round(endAt - startAt));
    const ttftMs = firstTokenAt !== null ? Math.max(0, Math.round(firstTokenAt - startAt)) : null;
    const firstOutputAt = firstThinkingAt !== null && firstTokenAt !== null
      ? Math.min(firstThinkingAt, firstTokenAt)
      : (firstThinkingAt ?? firstTokenAt);
    const generationMs = firstOutputAt !== null ? Math.max(0, Math.round(endAt - firstOutputAt)) : durationMs;
    const thinkingMs = firstThinkingAt !== null
      ? Math.max(0, Math.round((lastThinkingAt ?? firstTokenAt ?? endAt) - firstThinkingAt))
      : null;
    const isBurstDelivery =
      firstOutputAt === null ||
      generationMs < 500 ||
      (durationMs >= 1000 && generationMs < durationMs * 0.1);
    const effectiveMs = isBurstDelivery ? durationMs : generationMs;
    const effectiveSec = effectiveMs > 0 ? effectiveMs / 1000 : 0;
    const tpsMode = isBurstDelivery ? 'e2e' : 'decode';
    const outputChars = typeof content === 'string' ? content.length : 0;
    const promptTokens = u?.promptTokens ?? null;
    const completionTokens = u?.completionTokens ?? null;
    const totalTokens = u?.totalTokens ?? null;
    const contextTokens = (typeof lp === 'number' || typeof lc === 'number')
      ? (lp ?? 0) + (lc ?? 0)
      : null;
    const cachedTokens = u?.cachedTokens ?? u?.cacheReadTokens ?? null;
    const cacheReadTokens = u?.cacheReadTokens ?? u?.cachedTokens ?? null;
    const cacheCreationTokens = u?.cacheCreationTokens ?? null;
    const cacheRate = typeof promptTokens === 'number' && promptTokens > 0 && typeof cacheReadTokens === 'number'
      ? Math.min(100, Number(((cacheReadTokens / promptTokens) * 100).toFixed(1)))
      : null;
    const tps = typeof completionTokens === 'number' && completionTokens > 0 && effectiveSec > 0
      ? Number((completionTokens / effectiveSec).toFixed(1))
      : null;
    const charsPerSec = outputChars > 0 && effectiveSec > 0
      ? Number((outputChars / effectiveSec).toFixed(1))
      : null;
    /** @type {import('../ai/types.js').AssistantMetrics} */
    const m = {
      ttftMs,
      durationMs,
      generationMs,
      tps,
      tpsMode,
      outputChars,
      charsPerSec,
      promptTokens,
      completionTokens,
      totalTokens,
      lastPromptTokens: lp,
      contextTokens,
      cachedTokens,
      cacheReadTokens,
      cacheCreationTokens,
      cacheRate,
      toolRounds: rounds
    };
    if (thinkingMs !== null) {
      m.thinkingMs = thinkingMs;
    }
    if (hitLimit) {
      m.limitReached = true;
    }
    m.limitReason = reason;
    return m;
  };

  /**
   * 发射单轮 LLM trace 遥测事件（不包含密钥或原始提示词文本）。
   * @param {Object} opts
   * @param {number} opts.roundNum
   * @param {string} opts.roundStartedIso
   * @param {import('../ai/types.js').AssistantMetrics} opts.roundMetrics
   * @param {Record<string, any>} opts.meta
   * @param {number} opts.approxRequestChars
   * @param {number} opts.toolCount
   * @param {import('../ai/types.js').AssistantAgentMessage | null} opts.assistantMessage
   * @param {any} opts.roundError
   * @param {'max_rounds' | 'loop_detected' | null} [opts.roundLimitReason]
   */
  const emitLlmTrace = ({
    roundNum,
    roundStartedIso,
    roundMetrics,
    meta,
    approxRequestChars,
    toolCount,
    assistantMessage,
    roundError,
    roundLimitReason = null
  }) => {
    const cachedTokens = roundMetrics?.cachedTokens ?? null;
    const rawUsageKeys = assistantMessage?.usage?.usageKeys;
    const usageKeys = Array.isArray(rawUsageKeys) && rawUsageKeys.length > 0
      ? rawUsageKeys.slice(0, 24)
      : undefined;
    safeEmit({
      type: 'llm_trace',
      trace: {
        id: `tr-${Date.now()}-${roundNum}`,
        round: roundNum,
        model: meta?.model || config?.model?.model || '',
        startedAt: roundStartedIso,
        durationMs: roundMetrics?.durationMs ?? 0,
        ttftMs: roundMetrics?.ttftMs ?? null,
        generationMs: roundMetrics?.generationMs ?? 0,
        tps: roundMetrics?.tps ?? null,
        tpsMode: roundMetrics?.tpsMode ?? 'e2e',
        promptTokens: roundMetrics?.promptTokens ?? null,
        completionTokens: roundMetrics?.completionTokens ?? null,
        cachedTokens,
        cacheRate: roundMetrics?.cacheRate ?? null,
        cacheReported: cachedTokens !== null,
        ...(usageKeys ? { usageKeys } : {}),
        retryCount: meta?.retryCount || 0,
        httpStatus: meta?.httpStatus ?? null,
        requestChars: meta?.requestChars || approxRequestChars,
        toolCount,
        stopReason: assistantMessage?.stopReason || (roundError ? 'error' : null),
        error: roundError ? String(roundError.message || roundError).slice(0, 300) : null,
        limitReason: roundLimitReason
      }
    });
  };

  /**
   * 当达到 maxToolRounds 或检测到重复循环时执行一次无工具收尾总结调用；内部提示词不会写入持久化消息列表。
   * @param {'max_rounds' | 'loop_detected'} [reason]
   * @param {{ toolName?: string, count?: number }} [detail]
   * @returns {Promise<void>}
   */
  const runWrapUpTurn = async (reason = 'max_rounds', detail = {}) => {
    if (signal?.aborted) {
      aborted = true;
      return;
    }

    round += 1;
    safeEmit({ type: 'turn_start', round });

    const wrapUpInstruction = {
      role: 'user',
      content: buildWrapUpInstruction(maxToolRounds, reason, detail),
      timestamp: Date.now()
    };
    const wrapUpSourceRaw = transformContext
      ? await transformContext([...messages, wrapUpInstruction], signal)
      : [...messages, wrapUpInstruction];
    const wrapUpSource = ensurePairedToolHistory(wrapUpSourceRaw);
    const wrapUpMessages = ensurePairedToolHistory(await convertToLlm(wrapUpSource));
    const wrapUpApproxChars = estimateRequestChars(systemPrompt, wrapUpMessages, []);
    /** @type {Record<string, any>} */
    let wrapUpMeta = {};
    const wrapUpStartedIso = new Date().toISOString();

    let wrapUpMessage = createAssistantMessage({
      content: '',
      toolCalls: [],
      usage: null,
      stopReason: 'stop'
    });
    const wrapUpStartAt = performance.now();
    /** @type {number | null} */
    let wrapUpFirstTokenAt = null;
    /** @type {number | null} */
    let wrapUpFirstThinkingAt = null;
    /** @type {number | null} */
    let wrapUpLastThinkingAt = null;
    let wrapUpThinking = '';
    safeEmit({ type: 'message_start', role: 'assistant', message: wrapUpMessage });

    try {
      /** @type {Record<string, any>} */
      const wrapUpStreamOpts = {
        messages: wrapUpMessages,
        tools: [],
        systemPrompt,
        signal,
        onMeta: (m) => {
          if (m && typeof m === 'object') {
            wrapUpMeta = { ...wrapUpMeta, ...m };
          }
        }
      };
      if (reasoningEffort !== undefined) {
        wrapUpStreamOpts.reasoningEffort = reasoningEffort;
      }
      for await (const event of model.stream(wrapUpStreamOpts)) {
        if (signal?.aborted) {
          aborted = true;
          wrapUpMessage = createAssistantMessage({
            content: wrapUpMessage.content,
            toolCalls: [],
            usage: wrapUpMessage.usage,
            thinking: wrapUpThinking || wrapUpMessage.thinking,
            stopReason: 'aborted'
          });
          break;
        }

        if (event.type === 'stream_retry') {
          if (event.resetThinking) {
            wrapUpThinking = '';
            wrapUpFirstThinkingAt = null;
            wrapUpLastThinkingAt = null;
            delete wrapUpMessage.thinking;
          }
          wrapUpFirstTokenAt = null;
          safeEmit({
            type: 'stream_retry',
            round,
            attempt: event.attempt,
            maxRetries: event.maxRetries,
            reason: event.reason,
            resetThinking: Boolean(event.resetThinking)
          });
        } else if (event.type === 'thinking_delta') {
          if (event.delta) {
            const now = performance.now();
            if (wrapUpFirstThinkingAt === null) {
              wrapUpFirstThinkingAt = now;
              if (runFirstThinkingAt === null) runFirstThinkingAt = now;
            }
            wrapUpLastThinkingAt = now;
            runLastThinkingAt = now;
            wrapUpThinking += event.delta;
            wrapUpMessage.thinking = wrapUpThinking;
          }
          safeEmit({
            type: 'message_update',
            role: 'assistant',
            assistantMessageEvent: event,
            message: wrapUpMessage
          });
        } else if (event.type === 'text_delta') {
          if (wrapUpFirstTokenAt === null && event.delta) {
            wrapUpFirstTokenAt = performance.now();
            if (runFirstTokenAt === null) runFirstTokenAt = wrapUpFirstTokenAt;
          }
          wrapUpMessage.content += event.delta;
          safeEmit({
            type: 'message_update',
            role: 'assistant',
            assistantMessageEvent: event,
            message: wrapUpMessage
          });
        } else if (event.type === 'done') {
          const doneMsg = event.message;
          wrapUpMessage = createAssistantMessage({
            content: doneMsg?.content ?? wrapUpMessage.content,
            toolCalls: [],
            usage: doneMsg?.usage ?? wrapUpMessage.usage,
            stopReason: doneMsg?.stopReason === 'toolUse' ? 'stop' : (doneMsg?.stopReason ?? 'stop'),
            errorMessage: doneMsg?.errorMessage,
            thinking: doneMsg?.thinking || wrapUpThinking || wrapUpMessage.thinking,
            ts: doneMsg?.timestamp
          });
          if (wrapUpMessage.thinking) {
            wrapUpThinking = wrapUpMessage.thinking;
          }
          safeEmit({
            type: 'message_update',
            role: 'assistant',
            assistantMessageEvent: { ...event, message: wrapUpMessage },
            message: wrapUpMessage
          });
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        aborted = true;
        const wrapUpRoundMetrics = buildMetrics({
          startAt: wrapUpStartAt,
          firstTokenAt: wrapUpFirstTokenAt,
          firstThinkingAt: wrapUpFirstThinkingAt,
          lastThinkingAt: wrapUpLastThinkingAt,
          endAt: performance.now(),
          usage: wrapUpMessage.usage,
          content: wrapUpMessage.content,
          toolRounds,
          limitReached: true,
          limitReason: reason
        });
        wrapUpMessage = createAssistantMessage({
          content: wrapUpMessage.content,
          toolCalls: [],
          usage: wrapUpMessage.usage,
          thinking: wrapUpThinking || wrapUpMessage.thinking,
          stopReason: 'aborted',
          metrics: wrapUpRoundMetrics
        });
        if (wrapUpMessage.content || wrapUpMessage.thinking) {
          messages.push(wrapUpMessage);
          newMessages.push(wrapUpMessage);
          lastAssistantMessage = wrapUpMessage;
        }
        safeEmit({ type: 'message_end', role: 'assistant', message: wrapUpMessage });
        emitLlmTrace({
          roundNum: round,
          roundStartedIso: wrapUpStartedIso,
          roundMetrics: wrapUpRoundMetrics,
          meta: wrapUpMeta,
          approxRequestChars: wrapUpApproxChars,
          toolCount: activeTools.length,
          assistantMessage: wrapUpMessage,
          roundError: error,
          roundLimitReason: reason
        });
        safeEmit({ type: 'turn_end', round, message: wrapUpMessage, toolResults: [] });
        return;
      }

      const fallbackContent = wrapUpMessage.content?.trim()
        ? wrapUpMessage.content
        : buildLimitFallbackText(maxToolRounds, reason, detail);
      const wrapUpRoundMetrics = buildMetrics({
        startAt: wrapUpStartAt,
        firstTokenAt: wrapUpFirstTokenAt,
        firstThinkingAt: wrapUpFirstThinkingAt,
        lastThinkingAt: wrapUpLastThinkingAt,
        endAt: performance.now(),
        usage: wrapUpMessage.usage,
        content: fallbackContent,
        toolRounds,
        limitReached: true,
        limitReason: reason
      });
      wrapUpMessage = createAssistantMessage({
        content: fallbackContent,
        toolCalls: [],
        usage: wrapUpMessage.usage,
        thinking: wrapUpThinking || wrapUpMessage.thinking,
        stopReason: 'stop',
        metrics: wrapUpRoundMetrics
      });
      messages.push(wrapUpMessage);
      newMessages.push(wrapUpMessage);
      lastAssistantMessage = wrapUpMessage;
      recordUsage(wrapUpMessage.usage);
      safeEmit({ type: 'message_end', role: 'assistant', message: wrapUpMessage });
      emitLlmTrace({
        roundNum: round,
        roundStartedIso: wrapUpStartedIso,
        roundMetrics: wrapUpRoundMetrics,
        meta: wrapUpMeta,
        approxRequestChars: wrapUpApproxChars,
        toolCount: activeTools.length,
        assistantMessage: wrapUpMessage,
        roundError: error,
        roundLimitReason: reason
      });
      safeEmit({ type: 'turn_end', round, message: wrapUpMessage, toolResults: [] });
      return;
    }

    const wrapUpEndAt = performance.now();
    if (aborted) {
      const wrapUpRoundMetrics = buildMetrics({
        startAt: wrapUpStartAt,
        firstTokenAt: wrapUpFirstTokenAt,
        firstThinkingAt: wrapUpFirstThinkingAt,
        lastThinkingAt: wrapUpLastThinkingAt,
        endAt: wrapUpEndAt,
        usage: wrapUpMessage.usage,
        content: wrapUpMessage.content,
        toolRounds,
        limitReached: true,
        limitReason: reason
      });
      wrapUpMessage = createAssistantMessage({
        content: wrapUpMessage.content,
        toolCalls: [],
        usage: wrapUpMessage.usage,
        thinking: wrapUpThinking || wrapUpMessage.thinking,
        stopReason: 'aborted',
        metrics: wrapUpRoundMetrics
      });
      if (wrapUpMessage.content || wrapUpMessage.thinking) {
        messages.push(wrapUpMessage);
        newMessages.push(wrapUpMessage);
        lastAssistantMessage = wrapUpMessage;
      }
      safeEmit({ type: 'message_end', role: 'assistant', message: wrapUpMessage });
      emitLlmTrace({
        roundNum: round,
        roundStartedIso: wrapUpStartedIso,
        roundMetrics: wrapUpRoundMetrics,
        meta: wrapUpMeta,
        approxRequestChars: wrapUpApproxChars,
        toolCount: activeTools.length,
        assistantMessage: wrapUpMessage,
        roundError: null,
        roundLimitReason: reason
      });
      safeEmit({ type: 'turn_end', round, message: wrapUpMessage, toolResults: [] });
      return;
    }

    const finalContent = wrapUpMessage.content?.trim()
      ? wrapUpMessage.content
      : buildLimitFallbackText(maxToolRounds, reason, detail);
    const wrapUpRoundMetrics = buildMetrics({
      startAt: wrapUpStartAt,
      firstTokenAt: wrapUpFirstTokenAt,
      firstThinkingAt: wrapUpFirstThinkingAt,
      lastThinkingAt: wrapUpLastThinkingAt,
      endAt: wrapUpEndAt,
      usage: wrapUpMessage.usage,
      content: finalContent,
      toolRounds,
      limitReached: true,
      limitReason: reason
    });
    wrapUpMessage = createAssistantMessage({
      content: finalContent,
      toolCalls: [],
      usage: wrapUpMessage.usage,
      stopReason: wrapUpMessage.stopReason === 'toolUse' ? 'stop' : wrapUpMessage.stopReason,
      errorMessage: wrapUpMessage.errorMessage,
      thinking: wrapUpThinking || wrapUpMessage.thinking,
      ts: wrapUpMessage.timestamp,
      metrics: wrapUpRoundMetrics
    });
    messages.push(wrapUpMessage);
    newMessages.push(wrapUpMessage);
    lastAssistantMessage = wrapUpMessage;
    recordUsage(wrapUpMessage.usage);
    safeEmit({ type: 'message_end', role: 'assistant', message: wrapUpMessage });
    emitLlmTrace({
      roundNum: round,
      roundStartedIso: wrapUpStartedIso,
      roundMetrics: wrapUpRoundMetrics,
      meta: wrapUpMeta,
      approxRequestChars: wrapUpApproxChars,
      toolCount: activeTools.length,
      assistantMessage: wrapUpMessage,
      roundError: null,
      roundLimitReason: reason
    });
    safeEmit({ type: 'turn_end', round, message: wrapUpMessage, toolResults: [] });
  };

  safeEmit({ type: 'agent_start' });

  try {
    const initialPrompts = Array.isArray(prompts) ? prompts : (prompts ? [prompts] : []);
    if (initialPrompts.length > 0) {
      appendMessages(initialPrompts);
    }

    while (true) {
      if (signal?.aborted) {
        aborted = true;
        break;
      }

      // 每次模型调用前先清空 steering 队列。
      const preTurnSteering = await drainQueue(getSteeringMessages);
      if (preTurnSteering.length > 0) {
        appendMessages(preTurnSteering);
      }

      round += 1;
      safeEmit({ type: 'turn_start', round });

      const transformed = transformContext
        ? await transformContext(messages.slice(), signal)
        : messages.slice();
      const pairedTransformed = ensurePairedToolHistory(transformed);
      const baseLlmMessages = await convertToLlm(pairedTransformed);
      const rawLlmMessages = pendingLoopNudge
        ? [...baseLlmMessages, { role: 'user', content: pendingLoopNudge }]
        : baseLlmMessages;
      const llmMessages = ensurePairedToolHistory(rawLlmMessages);
      pendingLoopNudge = null;
      const roundTools = activeTools.slice();
      const approxRequestChars = estimateRequestChars(systemPrompt, llmMessages, roundTools);
      /** @type {Record<string, any>} */
      let roundMeta = {};
      const roundStartedIso = new Date().toISOString();

      let assistantMessage = createAssistantMessage({
        content: '',
        toolCalls: [],
        usage: null,
        stopReason: 'stop'
      });
      const turnStartAt = performance.now();
      /** @type {number | null} */
      let firstTokenAt = null;
      /** @type {number | null} */
      let firstThinkingAt = null;
      /** @type {number | null} */
      let lastThinkingAt = null;
      let accumulatedThinking = '';
      let messageStarted = true;
      let messageEnded = false;
      safeEmit({ type: 'message_start', role: 'assistant', message: assistantMessage });

      try {
        /** @type {Record<string, any>} */
        const streamOpts = {
          messages: llmMessages,
          tools: roundTools,
          systemPrompt,
          signal,
          onMeta: (m) => {
            if (m && typeof m === 'object') {
              roundMeta = { ...roundMeta, ...m };
            }
          }
        };
        if (reasoningEffort !== undefined) {
          streamOpts.reasoningEffort = reasoningEffort;
        }
        if (typeof parallelToolCalls === 'boolean') {
          streamOpts.parallelToolCalls = parallelToolCalls;
        }
        for await (const event of model.stream(streamOpts)) {
          if (signal?.aborted) {
            aborted = true;
            assistantMessage = createAssistantMessage({
              content: assistantMessage.content,
              toolCalls: assistantMessage.toolCalls,
              usage: assistantMessage.usage,
              thinking: accumulatedThinking || assistantMessage.thinking,
              stopReason: 'aborted'
            });
            break;
          }

          if (event.type === 'stream_retry') {
            if (event.resetThinking) {
              accumulatedThinking = '';
              firstThinkingAt = null;
              lastThinkingAt = null;
              delete assistantMessage.thinking;
            }
            firstTokenAt = null;
            safeEmit({
              type: 'stream_retry',
              round,
              attempt: event.attempt,
              maxRetries: event.maxRetries,
              reason: event.reason,
              resetThinking: Boolean(event.resetThinking)
            });
          } else if (event.type === 'thinking_delta') {
            if (event.delta) {
              const now = performance.now();
              if (firstThinkingAt === null) {
                firstThinkingAt = now;
                if (runFirstThinkingAt === null) runFirstThinkingAt = now;
              }
              lastThinkingAt = now;
              runLastThinkingAt = now;
              accumulatedThinking += event.delta;
              assistantMessage.thinking = accumulatedThinking;
            }
            safeEmit({
              type: 'message_update',
              role: 'assistant',
              assistantMessageEvent: event,
              message: assistantMessage
            });
          } else if (event.type === 'text_delta') {
            if (firstTokenAt === null && event.delta) {
              firstTokenAt = performance.now();
              if (runFirstTokenAt === null) runFirstTokenAt = firstTokenAt;
            }
            assistantMessage.content += event.delta;
            safeEmit({
              type: 'message_update',
              role: 'assistant',
              assistantMessageEvent: event,
              message: assistantMessage
            });
          } else if (event.type === 'toolcall_delta') {
            if (firstTokenAt === null) {
              firstTokenAt = performance.now();
              if (runFirstTokenAt === null) runFirstTokenAt = firstTokenAt;
            }
            safeEmit({
              type: 'message_update',
              role: 'assistant',
              assistantMessageEvent: event,
              message: assistantMessage
            });
          } else if (event.type === 'done') {
            assistantMessage = event.message;
            if (event.message?.thinking) {
              accumulatedThinking = event.message.thinking;
            } else if (accumulatedThinking) {
              assistantMessage = createAssistantMessage({
                content: assistantMessage.content,
                toolCalls: assistantMessage.toolCalls,
                usage: assistantMessage.usage,
                stopReason: assistantMessage.stopReason,
                errorMessage: assistantMessage.errorMessage,
                thinking: accumulatedThinking,
                ts: assistantMessage.timestamp
              });
            }
            safeEmit({
              type: 'message_update',
              role: 'assistant',
              assistantMessageEvent: event,
              message: assistantMessage
            });
          }
        }
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) {
          aborted = true;
          const endAt = performance.now();
          const roundMetrics = buildMetrics({
            startAt: turnStartAt,
            firstTokenAt,
            firstThinkingAt,
            lastThinkingAt,
            endAt,
            usage: assistantMessage.usage,
            content: assistantMessage.content,
            toolRounds
          });
          assistantMessage = createAssistantMessage({
            content: assistantMessage.content,
            toolCalls: [],
            usage: assistantMessage.usage,
            thinking: accumulatedThinking || assistantMessage.thinking,
            stopReason: 'aborted',
            metrics: roundMetrics
          });
          if (assistantMessage.content || assistantMessage.thinking) {
            messages.push(assistantMessage);
            newMessages.push(assistantMessage);
            lastAssistantMessage = assistantMessage;
          }
          safeEmit({ type: 'message_end', role: 'assistant', message: assistantMessage });
          messageEnded = true;
          emitLlmTrace({
            roundNum: round,
            roundStartedIso,
            roundMetrics,
            meta: roundMeta,
            approxRequestChars,
            toolCount: roundTools.length,
            assistantMessage,
            roundError: error,
            roundLimitReason: null
          });
          safeEmit({ type: 'turn_end', round, message: assistantMessage, toolResults: [] });
          break;
        }

        const endAt = performance.now();
        const roundMetrics = buildMetrics({
          startAt: turnStartAt,
          firstTokenAt,
          firstThinkingAt,
          lastThinkingAt,
          endAt,
          usage: assistantMessage.usage,
          content: assistantMessage.content,
          toolRounds
        });
        assistantMessage = createAssistantMessage({
          content: assistantMessage.content,
          toolCalls: [],
          usage: assistantMessage.usage,
          thinking: accumulatedThinking || assistantMessage.thinking,
          stopReason: 'error',
          errorMessage: error?.message || String(error),
          metrics: roundMetrics
        });
        safeEmit({ type: 'message_end', role: 'assistant', message: assistantMessage });
        messageEnded = true;
        emitLlmTrace({
          roundNum: round,
          roundStartedIso,
          roundMetrics,
          meta: roundMeta,
          approxRequestChars,
          toolCount: roundTools.length,
          assistantMessage,
          roundError: error,
          roundLimitReason: null
        });
        safeEmit({ type: 'turn_end', round, message: assistantMessage, toolResults: [] });
        throw error;
      }

      const turnEndAt = performance.now();
      const roundMetrics = buildMetrics({
        startAt: turnStartAt,
        firstTokenAt,
        firstThinkingAt,
        lastThinkingAt,
        endAt: turnEndAt,
        usage: assistantMessage.usage,
        content: assistantMessage.content,
        toolRounds
      });
      assistantMessage = createAssistantMessage({
        content: assistantMessage.content,
        toolCalls: assistantMessage.toolCalls,
        usage: assistantMessage.usage,
        stopReason: assistantMessage.stopReason,
        errorMessage: assistantMessage.errorMessage,
        thinking: accumulatedThinking || assistantMessage.thinking,
        ts: assistantMessage.timestamp,
        metrics: roundMetrics
      });

      if (aborted) {
        if (assistantMessage.content) {
          messages.push(assistantMessage);
          newMessages.push(assistantMessage);
          lastAssistantMessage = assistantMessage;
        }
        if (messageStarted && !messageEnded) {
          safeEmit({ type: 'message_end', role: 'assistant', message: assistantMessage });
        }
        emitLlmTrace({
          roundNum: round,
          roundStartedIso,
          roundMetrics,
          meta: roundMeta,
          approxRequestChars,
          toolCount: roundTools.length,
          assistantMessage,
          roundError: null,
          roundLimitReason: null
        });
        safeEmit({ type: 'turn_end', round, message: assistantMessage, toolResults: [] });
        break;
      }

      messages.push(assistantMessage);
      newMessages.push(assistantMessage);
      lastAssistantMessage = assistantMessage;
      recordUsage(assistantMessage.usage);
      safeEmit({ type: 'message_end', role: 'assistant', message: assistantMessage });
      emitLlmTrace({
        roundNum: round,
        roundStartedIso,
        roundMetrics,
        meta: roundMeta,
        approxRequestChars,
        toolCount: roundTools.length,
        assistantMessage,
        roundError: null,
        roundLimitReason: null
      });

      const toolCalls = Array.isArray(assistantMessage.toolCalls) ? assistantMessage.toolCalls : [];

      if (toolCalls.length === 0) {
        safeEmit({ type: 'turn_end', round, message: assistantMessage, toolResults: [] });

        const postTurnSteering = await drainQueue(getSteeringMessages);
        if (postTurnSteering.length > 0) {
          appendMessages(postTurnSteering);
          continue;
        }

        const followUps = await drainQueue(getFollowUpMessages);
        if (followUps.length > 0) {
          appendMessages(followUps);
          continue;
        }

        break;
      }

      if (maxToolRounds > 0 && toolRounds >= maxToolRounds) {
        safeEmit({ type: 'turn_end', round, message: assistantMessage, toolResults: [] });
        limitReached = true;
        limitReason = 'max_rounds';
        await runWrapUpTurn('max_rounds');
        break;
      }

      toolRounds += 1;
      /** @type {import('../ai/types.js').ToolResultAgentMessage[]} */
      const toolResults = [];
      /** @type {import('../ai/types.js').AgentMessage[]} */
      const midBatchSteering = [];
      /** @type {string | null} */
      let skipReason = null;
      /** @type {{ toolName: string, count: number } | null} */
      let loopStopDetail = null;
      let lastNonSkippedToolName = '';

      /**
       * 判断单个工具调用是否可安全并发执行。
       * @param {import('../ai/types.js').ToolCall} call
       * @returns {boolean}
       */
      const isCallParallelSafe = (call) => {
        const tool = toolMap.get(call.name);
        if (tool?.parallelSafe === true) return true;
        if (isParallelSafeTool) {
          try {
            return Boolean(isParallelSafeTool(call.name, call.arguments));
          } catch {
            return false;
          }
        }
        return false;
      };

      /**
       * 执行单个工具调用（不发射终态事件，供串行与并发子批次复用）。
       * @param {import('../ai/types.js').ToolCall} call
       * @param {AbortSignal | undefined} execSignal
       * @param {any[] | null} bufferedUpdates
       * @returns {Promise<{ normalized: { content: string, details: any, isError: boolean }, executedCall: boolean }>}
       */
      const runSingleToolCall = async (call, execSignal, bufferedUpdates) => {
        if (skipReason) {
          return {
            normalized: {
              content: skipReason,
              details: { skipped: true },
              isError: true
            },
            executedCall: false
          };
        }
        if (execSignal?.aborted || signal?.aborted) {
          aborted = true;
          return {
            normalized: {
              content: 'Aborted before tool execution.',
              details: { aborted: true },
              isError: true
            },
            executedCall: false
          };
        }

        const tool = toolMap.get(call.name);
        if (!tool || typeof tool.execute !== 'function') {
          return {
            normalized: {
              content: `Tool not found: ${call.name}`,
              details: { notFound: true },
              isError: true
            },
            executedCall: true
          };
        }

        const { signal: toolSignal, cleanup } = createToolAbortSignal(execSignal, toolTimeoutMs);
        try {
          const rawResult = await tool.execute(call.arguments, {
            signal: toolSignal,
            cwd,
            activateTools: activateToolEntries,
            onUpdate: (partialResult) => {
              if (bufferedUpdates) {
                bufferedUpdates.push(partialResult);
              } else {
                safeEmit({
                  type: 'tool_execution_update',
                  toolCallId: call.id,
                  toolName: call.name,
                  partialResult
                });
              }
            }
          });
          return { normalized: normalizeToolOutput(rawResult), executedCall: true };
        } catch (error) {
          if (signal?.aborted || execSignal?.aborted || isAbortError(error)) {
            aborted = signal?.aborted ? true : aborted;
          }
          return {
            normalized: {
              content: error?.message || String(error),
              details: { error: error?.name || 'Error' },
              isError: true
            },
            executedCall: true
          };
        } finally {
          cleanup();
        }
      };

      /**
       * 按原始 toolCalls 顺序落盘结果、发射事件并更新循环检测状态。
       * @param {import('../ai/types.js').ToolCall} call
       * @param {{ content: string, details: any, isError: boolean }} normalized
       * @param {boolean} executedCall
       * @param {{ bufferedUpdates?: any[] | null, deferSteering?: boolean }} [opts]
       */
      const finalizeToolCall = async (call, normalized, executedCall, { bufferedUpdates = null, deferSteering = false } = {}) => {
        if (executedCall) {
          lastNonSkippedToolName = call.name;
        }
        if (bufferedUpdates && bufferedUpdates.length > 0) {
          for (const partialResult of bufferedUpdates) {
            safeEmit({
              type: 'tool_execution_update',
              toolCallId: call.id,
              toolName: call.name,
              partialResult
            });
          }
        }
        if (executedCall && Array.isArray(normalized.details?.activateTools) && normalized.details.activateTools.length > 0) {
          await activateToolEntries(normalized.details.activateTools);
        }

        const toolResultMsg = createToolResultMessage({
          toolCallId: call.id,
          toolName: call.name,
          content: normalized.content,
          isError: normalized.isError,
          details: normalized.details
        });

        messages.push(toolResultMsg);
        newMessages.push(toolResultMsg);
        toolResults.push(toolResultMsg);

        safeEmit({
          type: 'tool_execution_end',
          toolCallId: call.id,
          toolName: call.name,
          isError: normalized.isError,
          result: normalized.content,
          details: normalized.details
        });
        safeEmit({ type: 'message_start', role: 'toolResult', message: toolResultMsg });
        safeEmit({ type: 'message_end', role: 'toolResult', message: toolResultMsg });

        if (executedCall && !aborted && !LOOP_EXEMPT_TOOLS.has(call.name)) {
          const signature = getToolCallSignature(call.name, call.arguments);
          if (signature === lastCallSignature) {
            sameCallStreak += 1;
          } else {
            lastCallSignature = signature;
            sameCallStreak = 1;
          }

          if (sameCallStreak === LOOP_WARNING_REPEAT_COUNT) {
            const warningMsg = `[Loop Detection] Tool "${call.name}" has been called ${sameCallStreak} times in a row with identical arguments. Try a different tool, path, or strategy, or explain the blocker to the user.`;
            pendingLoopNudge = warningMsg;
            safeEmit({
              type: 'loop_warning',
              toolName: call.name,
              count: sameCallStreak,
              reason: 'repeated_call',
              message: warningMsg
            });
          } else if (sameCallStreak >= LOOP_STOP_REPEAT_COUNT && !loopStopDetail) {
            loopStopDetail = { toolName: call.name, count: sameCallStreak };
            skipReason = LOOP_SKIP_REASON;
          }
        }

        if (!deferSteering && !aborted && !skipReason) {
          const queued = await drainQueue(getSteeringMessages);
          if (queued.length > 0) {
            midBatchSteering.push(...queued);
            skipReason = STEERING_SKIP_REASON;
          }
        }
      };

      const canAttemptParallel = toolCalls.length >= 2
        && maxParallelTools > 1
        && (isParallelSafeTool !== null || toolCalls.some((call) => toolMap.get(call.name)?.parallelSafe === true));
      const batches = canAttemptParallel
        ? partitionToolCallBatches(toolCalls, isCallParallelSafe)
        : toolCalls.map((call) => ({ parallel: false, calls: [call] }));

      for (const batch of batches) {
        if (batch.parallel && !skipReason && !signal?.aborted && !aborted) {
          /** @type {Array<any[]>} */
          const updatesByIndex = batch.calls.map(() => []);
          /** @type {Array<{ normalized: { content: string, details: any, isError: boolean }, executedCall: boolean }>} */
          const outcomes = new Array(batch.calls.length);

          for (const call of batch.calls) {
            safeEmit({
              type: 'tool_execution_start',
              toolCallId: call.id,
              toolName: call.name,
              args: call.arguments
            });
          }

          const { signal: batchSignal, cleanup: cleanupBatchSignal } = linkAbortSignal(signal);
          try {
            let nextIndex = 0;
            const workerCount = Math.min(maxParallelTools, batch.calls.length);
            const workers = Array.from({ length: workerCount }, async () => {
              while (true) {
                const idx = nextIndex;
                if (idx >= batch.calls.length) return;
                nextIndex += 1;
                outcomes[idx] = await runSingleToolCall(batch.calls[idx], batchSignal, updatesByIndex[idx]);
              }
            });
            await Promise.all(workers);
          } finally {
            cleanupBatchSignal();
          }

          for (let idx = 0; idx < batch.calls.length; idx += 1) {
            const outcome = outcomes[idx] ?? {
              normalized: {
                content: 'Aborted before tool execution.',
                details: { aborted: true },
                isError: true
              },
              executedCall: false
            };
            await finalizeToolCall(batch.calls[idx], outcome.normalized, outcome.executedCall, {
              bufferedUpdates: updatesByIndex[idx],
              deferSteering: true
            });
          }

          if (!aborted && !skipReason) {
            const queued = await drainQueue(getSteeringMessages);
            if (queued.length > 0) {
              midBatchSteering.push(...queued);
              skipReason = STEERING_SKIP_REASON;
            }
          }
          continue;
        }

        for (const call of batch.calls) {
          safeEmit({
            type: 'tool_execution_start',
            toolCallId: call.id,
            toolName: call.name,
            args: call.arguments
          });
          const { normalized, executedCall } = await runSingleToolCall(call, signal, null);
          await finalizeToolCall(call, normalized, executedCall);
        }
      }

      if (!aborted && !loopStopDetail && midBatchSteering.length === 0 && toolResults.length > 0) {
        if (toolResults.every((r) => r.isError)) {
          consecutiveErrorStreak += 1;
          if (consecutiveErrorStreak === LOOP_WARNING_ERROR_STREAK && !pendingLoopNudge) {
            const toolLabel = lastNonSkippedToolName || toolResults[0]?.toolName || 'tool';
            const warningMsg = `[Loop Detection] Tool calls have failed ${consecutiveErrorStreak} consecutive rounds (latest: "${toolLabel}"). Try a different tool, path, or strategy, or explain the blocker to the user.`;
            pendingLoopNudge = warningMsg;
            safeEmit({
              type: 'loop_warning',
              toolName: toolLabel,
              count: consecutiveErrorStreak,
              reason: 'consecutive_errors',
              message: warningMsg
            });
          }
        } else {
          consecutiveErrorStreak = 0;
        }
      }

      if (midBatchSteering.length > 0) {
        appendMessages(midBatchSteering);
      }

      safeEmit({ type: 'turn_end', round, message: assistantMessage, toolResults });

      if (loopStopDetail) {
        limitReached = true;
        limitReason = 'loop_detected';
        await runWrapUpTurn('loop_detected', loopStopDetail);
        break;
      }

      if (aborted || signal?.aborted) {
        aborted = true;
        break;
      }
    }

    const metrics = buildMetrics({
      startAt: runStartAt,
      firstTokenAt: runFirstTokenAt,
      firstThinkingAt: runFirstThinkingAt,
      lastThinkingAt: runLastThinkingAt,
      endAt: performance.now(),
      usage,
      lastPromptTokens,
      lastCompletionTokens,
      content: lastAssistantMessage?.content || '',
      toolRounds,
      limitReached,
      limitReason
    });

    agentEndedEmitted = true;
    safeEmit({ type: 'agent_end', messages: newMessages, aborted, metrics, limitReached, limitReason });

    return {
      messages,
      newMessages,
      toolRounds,
      usage,
      metrics,
      lastAssistantMessage,
      aborted,
      limitReached,
      limitReason
    };
  } finally {
    if (!agentEndedEmitted) {
      safeEmit({ type: 'agent_end', messages: newMessages, aborted, limitReason });
    }
  }
}
