// Layer 2 (pi-agent-core): 无状态可组合的 Agent 核心循环。
import { createAssistantMessage, createToolResultMessage } from '../ai/types.js';
import { defaultConvertToLlm } from './context.js';

const STEERING_SKIP_REASON = 'Skipped due to queued user steering.';

/**
 * @param {number} maxToolRounds
 * @returns {string}
 */
function buildWrapUpInstruction(maxToolRounds) {
  return `You have reached the per-turn tool-call limit (${maxToolRounds} rounds). Do NOT call any tools. Briefly summarize your concrete findings so far, key files read, changes made (if any), and the exact next step so the user can reply "继续" to keep going.`;
}

/**
 * @param {number} maxToolRounds
 * @returns {string}
 */
function buildLimitFallbackText(maxToolRounds) {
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
 *   limitReached: boolean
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
  const toolTimeoutMs = config?.toolTimeoutMs;
  const reasoningEffort = config?.reasoningEffort;
  const cwd = config?.cwd ?? process.cwd();

  const toolMap = new Map(tools.map((tool) => [tool.name, tool]));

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
  let agentEndedEmitted = false;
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
    limitReached: hitLimit = false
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
    return m;
  };

  /**
   * 当达到 maxToolRounds 时执行一次无工具收尾总结调用；内部提示词不会写入持久化消息列表。
   * @returns {Promise<void>}
   */
  const runWrapUpTurn = async () => {
    if (signal?.aborted) {
      aborted = true;
      return;
    }

    round += 1;
    safeEmit({ type: 'turn_start', round });

    const wrapUpInstruction = {
      role: 'user',
      content: buildWrapUpInstruction(maxToolRounds),
      timestamp: Date.now()
    };
    const wrapUpSource = transformContext
      ? await transformContext([...messages, wrapUpInstruction], signal)
      : [...messages, wrapUpInstruction];
    const wrapUpMessages = await convertToLlm(wrapUpSource);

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
        signal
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
        wrapUpMessage = createAssistantMessage({
          content: wrapUpMessage.content,
          toolCalls: [],
          usage: wrapUpMessage.usage,
          thinking: wrapUpThinking || wrapUpMessage.thinking,
          stopReason: 'aborted',
          metrics: buildMetrics({
            startAt: wrapUpStartAt,
            firstTokenAt: wrapUpFirstTokenAt,
            firstThinkingAt: wrapUpFirstThinkingAt,
            lastThinkingAt: wrapUpLastThinkingAt,
            endAt: performance.now(),
            usage: wrapUpMessage.usage,
            content: wrapUpMessage.content,
            toolRounds,
            limitReached: true
          })
        });
        if (wrapUpMessage.content || wrapUpMessage.thinking) {
          messages.push(wrapUpMessage);
          newMessages.push(wrapUpMessage);
          lastAssistantMessage = wrapUpMessage;
        }
        safeEmit({ type: 'message_end', role: 'assistant', message: wrapUpMessage });
        safeEmit({ type: 'turn_end', round, message: wrapUpMessage, toolResults: [] });
        return;
      }

      const fallbackContent = wrapUpMessage.content?.trim()
        ? wrapUpMessage.content
        : buildLimitFallbackText(maxToolRounds);
      wrapUpMessage = createAssistantMessage({
        content: fallbackContent,
        toolCalls: [],
        usage: wrapUpMessage.usage,
        thinking: wrapUpThinking || wrapUpMessage.thinking,
        stopReason: 'stop',
        metrics: buildMetrics({
          startAt: wrapUpStartAt,
          firstTokenAt: wrapUpFirstTokenAt,
          firstThinkingAt: wrapUpFirstThinkingAt,
          lastThinkingAt: wrapUpLastThinkingAt,
          endAt: performance.now(),
          usage: wrapUpMessage.usage,
          content: fallbackContent,
          toolRounds,
          limitReached: true
        })
      });
      messages.push(wrapUpMessage);
      newMessages.push(wrapUpMessage);
      lastAssistantMessage = wrapUpMessage;
      recordUsage(wrapUpMessage.usage);
      safeEmit({ type: 'message_end', role: 'assistant', message: wrapUpMessage });
      safeEmit({ type: 'turn_end', round, message: wrapUpMessage, toolResults: [] });
      return;
    }

    const wrapUpEndAt = performance.now();
    if (aborted) {
      wrapUpMessage = createAssistantMessage({
        content: wrapUpMessage.content,
        toolCalls: [],
        usage: wrapUpMessage.usage,
        thinking: wrapUpThinking || wrapUpMessage.thinking,
        stopReason: 'aborted',
        metrics: buildMetrics({
          startAt: wrapUpStartAt,
          firstTokenAt: wrapUpFirstTokenAt,
          firstThinkingAt: wrapUpFirstThinkingAt,
          lastThinkingAt: wrapUpLastThinkingAt,
          endAt: wrapUpEndAt,
          usage: wrapUpMessage.usage,
          content: wrapUpMessage.content,
          toolRounds,
          limitReached: true
        })
      });
      if (wrapUpMessage.content || wrapUpMessage.thinking) {
        messages.push(wrapUpMessage);
        newMessages.push(wrapUpMessage);
        lastAssistantMessage = wrapUpMessage;
      }
      safeEmit({ type: 'message_end', role: 'assistant', message: wrapUpMessage });
      safeEmit({ type: 'turn_end', round, message: wrapUpMessage, toolResults: [] });
      return;
    }

    const finalContent = wrapUpMessage.content?.trim()
      ? wrapUpMessage.content
      : buildLimitFallbackText(maxToolRounds);
    wrapUpMessage = createAssistantMessage({
      content: finalContent,
      toolCalls: [],
      usage: wrapUpMessage.usage,
      stopReason: wrapUpMessage.stopReason === 'toolUse' ? 'stop' : wrapUpMessage.stopReason,
      errorMessage: wrapUpMessage.errorMessage,
      thinking: wrapUpThinking || wrapUpMessage.thinking,
      ts: wrapUpMessage.timestamp,
      metrics: buildMetrics({
        startAt: wrapUpStartAt,
        firstTokenAt: wrapUpFirstTokenAt,
        firstThinkingAt: wrapUpFirstThinkingAt,
        lastThinkingAt: wrapUpLastThinkingAt,
        endAt: wrapUpEndAt,
        usage: wrapUpMessage.usage,
        content: finalContent,
        toolRounds,
        limitReached: true
      })
    });
    messages.push(wrapUpMessage);
    newMessages.push(wrapUpMessage);
    lastAssistantMessage = wrapUpMessage;
    recordUsage(wrapUpMessage.usage);
    safeEmit({ type: 'message_end', role: 'assistant', message: wrapUpMessage });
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
      const llmMessages = await convertToLlm(transformed);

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
        const streamOpts = { messages: llmMessages, tools, systemPrompt, signal };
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
          assistantMessage = createAssistantMessage({
            content: assistantMessage.content,
            toolCalls: [],
            usage: assistantMessage.usage,
            thinking: accumulatedThinking || assistantMessage.thinking,
            stopReason: 'aborted',
            metrics: buildMetrics({
              startAt: turnStartAt,
              firstTokenAt,
              firstThinkingAt,
              lastThinkingAt,
              endAt,
              usage: assistantMessage.usage,
              content: assistantMessage.content,
              toolRounds
            })
          });
          if (assistantMessage.content || assistantMessage.thinking) {
            messages.push(assistantMessage);
            newMessages.push(assistantMessage);
            lastAssistantMessage = assistantMessage;
          }
          safeEmit({ type: 'message_end', role: 'assistant', message: assistantMessage });
          messageEnded = true;
          safeEmit({ type: 'turn_end', round, message: assistantMessage, toolResults: [] });
          break;
        }

        const endAt = performance.now();
        assistantMessage = createAssistantMessage({
          content: assistantMessage.content,
          toolCalls: [],
          usage: assistantMessage.usage,
          thinking: accumulatedThinking || assistantMessage.thinking,
          stopReason: 'error',
          errorMessage: error?.message || String(error),
          metrics: buildMetrics({
            startAt: turnStartAt,
            firstTokenAt,
            firstThinkingAt,
            lastThinkingAt,
            endAt,
            usage: assistantMessage.usage,
            content: assistantMessage.content,
            toolRounds
          })
        });
        safeEmit({ type: 'message_end', role: 'assistant', message: assistantMessage });
        messageEnded = true;
        safeEmit({ type: 'turn_end', round, message: assistantMessage, toolResults: [] });
        throw error;
      }

      const turnEndAt = performance.now();
      assistantMessage = createAssistantMessage({
        content: assistantMessage.content,
        toolCalls: assistantMessage.toolCalls,
        usage: assistantMessage.usage,
        stopReason: assistantMessage.stopReason,
        errorMessage: assistantMessage.errorMessage,
        thinking: accumulatedThinking || assistantMessage.thinking,
        ts: assistantMessage.timestamp,
        metrics: buildMetrics({
          startAt: turnStartAt,
          firstTokenAt,
          firstThinkingAt,
          lastThinkingAt,
          endAt: turnEndAt,
          usage: assistantMessage.usage,
          content: assistantMessage.content,
          toolRounds
        })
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
        safeEmit({ type: 'turn_end', round, message: assistantMessage, toolResults: [] });
        break;
      }

      messages.push(assistantMessage);
      newMessages.push(assistantMessage);
      lastAssistantMessage = assistantMessage;
      recordUsage(assistantMessage.usage);
      safeEmit({ type: 'message_end', role: 'assistant', message: assistantMessage });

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
        await runWrapUpTurn();
        break;
      }

      toolRounds += 1;
      /** @type {import('../ai/types.js').ToolResultAgentMessage[]} */
      const toolResults = [];
      /** @type {import('../ai/types.js').AgentMessage[]} */
      const midBatchSteering = [];
      /** @type {string | null} */
      let skipReason = null;

      for (const call of toolCalls) {
        safeEmit({
          type: 'tool_execution_start',
          toolCallId: call.id,
          toolName: call.name,
          args: call.arguments
        });

        /** @type {{ content: string, details: any, isError: boolean }} */
        let normalized;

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

        if (!aborted && !skipReason) {
          const queued = await drainQueue(getSteeringMessages);
          if (queued.length > 0) {
            midBatchSteering.push(...queued);
            skipReason = STEERING_SKIP_REASON;
          }
        }
      }

      if (midBatchSteering.length > 0) {
        appendMessages(midBatchSteering);
      }

      safeEmit({ type: 'turn_end', round, message: assistantMessage, toolResults });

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
      limitReached
    });

    agentEndedEmitted = true;
    safeEmit({ type: 'agent_end', messages: newMessages, aborted, metrics, limitReached });

    return {
      messages,
      newMessages,
      toolRounds,
      usage,
      metrics,
      lastAssistantMessage,
      aborted,
      limitReached
    };
  } finally {
    if (!agentEndedEmitted) {
      safeEmit({ type: 'agent_end', messages: newMessages, aborted });
    }
  }
}
