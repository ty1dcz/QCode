// Layer 2 (pi-agent-core): 无状态可组合的 Agent 核心循环。
import { createAssistantMessage, createToolResultMessage } from '../ai/types.js';
import { defaultConvertToLlm } from './context.js';

const STEERING_SKIP_REASON = 'Skipped due to queued user steering.';
const LOOP_SKIP_REASON = 'Skipped due to loop detection.';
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
    const wrapUpSource = transformContext
      ? await transformContext([...messages, wrapUpInstruction], signal)
      : [...messages, wrapUpInstruction];
    const wrapUpMessages = await convertToLlm(wrapUpSource);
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

        if (event.type === 'thinking_delta') {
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
      const baseLlmMessages = await convertToLlm(transformed);
      const llmMessages = pendingLoopNudge
        ? [...baseLlmMessages, { role: 'user', content: pendingLoopNudge }]
        : baseLlmMessages;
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

          if (event.type === 'thinking_delta') {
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

      if (toolRounds >= maxToolRounds) {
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

      for (const call of toolCalls) {
        safeEmit({
          type: 'tool_execution_start',
          toolCallId: call.id,
          toolName: call.name,
          args: call.arguments
        });

        /** @type {{ content: string, details: any, isError: boolean }} */
        let normalized;
        let executedCall = false;

        if (skipReason) {
          normalized = {
            content: skipReason,
            details: { skipped: true },
            isError: true
          };
        } else if (signal?.aborted) {
          aborted = true;
          normalized = {
            content: 'Aborted before tool execution.',
            details: { aborted: true },
            isError: true
          };
        } else {
          executedCall = true;
          lastNonSkippedToolName = call.name;
          const tool = toolMap.get(call.name);
          if (!tool || typeof tool.execute !== 'function') {
            normalized = {
              content: `Tool not found: ${call.name}`,
              details: { notFound: true },
              isError: true
            };
          } else {
            const { signal: toolSignal, cleanup } = createToolAbortSignal(signal, toolTimeoutMs);
            try {
              const rawResult = await tool.execute(call.arguments, {
                signal: toolSignal,
                cwd,
                activateTools: activateToolEntries,
                onUpdate: (partialResult) => {
                  safeEmit({
                    type: 'tool_execution_update',
                    toolCallId: call.id,
                    toolName: call.name,
                    partialResult
                  });
                }
              });
              normalized = normalizeToolOutput(rawResult);
            } catch (error) {
              if (signal?.aborted || isAbortError(error)) {
                aborted = signal?.aborted ? true : aborted;
              }
              normalized = {
                content: error?.message || String(error),
                details: { error: error?.name || 'Error' },
                isError: true
              };
            } finally {
              cleanup();
            }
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

        if (!aborted && !skipReason) {
          const queued = await drainQueue(getSteeringMessages);
          if (queued.length > 0) {
            midBatchSteering.push(...queued);
            skipReason = STEERING_SKIP_REASON;
          }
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
