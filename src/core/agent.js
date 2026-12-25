// Layer 2 (pi-agent-core): 有状态 Agent 封装，提供订阅、steering/followUp 队列与中断控制。
import { createUserMessage } from '../ai/types.js';
import { agentLoop } from './agent-loop.js';

/**
 * 将字符串、单条消息或消息数组规范化为 AgentMessage[]。
 * @param {string | import('../ai/types.js').AgentMessage | Array<string | import('../ai/types.js').AgentMessage>} input
 * @returns {import('../ai/types.js').AgentMessage[]}
 */
function normalizePromptInput(input) {
  if (Array.isArray(input)) {
    return input.map((item) => (typeof item === 'string' ? createUserMessage(item) : item));
  }
  if (typeof input === 'string') {
    return [createUserMessage(input)];
  }
  if (input && typeof input === 'object') {
    return [input];
  }
  return [];
}

/**
 * 有状态的 Agent 实例，封装 agentLoop 并维护消息、队列与运行态。
 */
export class Agent {
  /**
   * @param {Object} [options]
   * @param {string} [options.systemPrompt]
   * @param {{ stream: (opts: any) => AsyncIterable<import('../ai/types.js').ModelStreamEvent> } | null} [options.model]
   * @param {import('../ai/types.js').ToolDefinition[]} [options.tools]
   * @param {import('../ai/types.js').AgentMessage[]} [options.messages]
   * @param {number} [options.maxToolRounds]
   * @param {(messages: import('../ai/types.js').AgentMessage[], signal?: AbortSignal) => Promise<import('../ai/types.js').AgentMessage[]> | import('../ai/types.js').AgentMessage[]} [options.transformContext]
   * @param {(messages: import('../ai/types.js').AgentMessage[]) => Promise<Array<Record<string, any>>> | Array<Record<string, any>>} [options.convertToLlm]
   * @param {(name: string) => Promise<import('../ai/types.js').ToolDefinition | null | undefined> | import('../ai/types.js').ToolDefinition | null | undefined} [options.resolveToolByName]
   * @param {(tools: import('../ai/types.js').ToolDefinition[]) => Promise<void> | void} [options.onActivateTools]
   * @param {number} [options.toolTimeoutMs]
   * @param {(toolName: string, args: any) => boolean} [options.isParallelSafeTool]
   * @param {boolean} [options.parallelToolCalls]
   * @param {number} [options.maxParallelTools]
   * @param {string} [options.cwd]
   */
  constructor(options = {}) {
    this.maxToolRounds = options.maxToolRounds ?? 8;
    this.transformContext = options.transformContext;
    this.convertToLlm = options.convertToLlm;
    this.resolveToolByName = options.resolveToolByName;
    this.onActivateTools = options.onActivateTools;
    this.toolTimeoutMs = options.toolTimeoutMs;
    this.isParallelSafeTool = options.isParallelSafeTool;
    this.parallelToolCalls = options.parallelToolCalls;
    this.maxParallelTools = options.maxParallelTools;
    this.cwd = options.cwd ?? process.cwd();

    this.state = {
      systemPrompt: options.systemPrompt ?? '',
      model: options.model ?? null,
      tools: Array.isArray(options.tools) ? [...options.tools] : [],
      messages: Array.isArray(options.messages) ? [...options.messages] : [],
      isStreaming: false,
      pendingToolCalls: /** @type {Array<{ toolCallId: string, toolName: string, args: any }>} */ ([]),
      error: /** @type {Error | null} */ (null)
    };

    /** @type {Set<(event: Record<string, any>) => void>} */
    this._listeners = new Set();
    /** @type {import('../ai/types.js').AgentMessage[]} */
    this._steeringQueue = [];
    /** @type {import('../ai/types.js').AgentMessage[]} */
    this._followUpQueue = [];
    /** @type {AbortController | null} */
    this._activeController = null;
    this._generation = 0;
  }

  /**
   * 订阅 Agent 运行事件。
   * @param {(event: Record<string, any>) => void} listener
   * @returns {() => void} unsubscribe 函数
   */
  subscribe(listener) {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  /**
   * @param {Record<string, any>} event
   */
  _emit(event) {
    if (event.type === 'tool_execution_start') {
      this.state.pendingToolCalls.push({
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args
      });
    } else if (event.type === 'tool_execution_end') {
      this.state.pendingToolCalls = this.state.pendingToolCalls.filter(
        (item) => item.toolCallId !== event.toolCallId
      );
    }

    for (const listener of [...this._listeners]) {
      try {
        listener(event);
      } catch (err) {
        console.error('[Agent] subscriber error:', err);
      }
    }
  }

  /**
   * 执行一轮用户提示并驱动 agentLoop。
   * @param {string | import('../ai/types.js').AgentMessage | Array<string | import('../ai/types.js').AgentMessage>} input
   * @param {{ signal?: AbortSignal }} [opts]
   */
  async prompt(input, { signal } = {}) {
    if (this.state.isStreaming) {
      throw new Error('Agent is already running. Use steer() or followUp() to queue messages.');
    }

    const prompts = normalizePromptInput(input);
    const controller = new AbortController();
    const onExternalAbort = () => {
      controller.abort(signal?.reason || new DOMException('Request aborted', 'AbortError'));
    };

    if (signal) {
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const runGeneration = this._generation;
    this._activeController = controller;
    this.state.isStreaming = true;
    this.state.pendingToolCalls = [];
    this.state.error = null;

    try {
      const result = await agentLoop(
        prompts,
        {
          systemPrompt: this.state.systemPrompt,
          messages: this.state.messages,
          tools: this.state.tools
        },
        {
          model: this.state.model,
          maxToolRounds: this.maxToolRounds,
          transformContext: this.transformContext,
          convertToLlm: this.convertToLlm,
          resolveToolByName: this.resolveToolByName,
          onActivateTools: this.onActivateTools,
          toolTimeoutMs: this.toolTimeoutMs,
          isParallelSafeTool: this.isParallelSafeTool,
          parallelToolCalls: this.parallelToolCalls,
          maxParallelTools: this.maxParallelTools,
          cwd: this.cwd,
          getSteeringMessages: () => {
            const items = this._steeringQueue;
            this._steeringQueue = [];
            return items;
          },
          getFollowUpMessages: () => {
            const items = this._followUpQueue;
            this._followUpQueue = [];
            return items;
          }
        },
        controller.signal,
        (event) => this._emit(event)
      );

      if (this._generation === runGeneration) {
        this.state.messages = result.messages;
      }
      return result;
    } catch (error) {
      if (this._generation === runGeneration) {
        this.state.error = error instanceof Error ? error : new Error(String(error));
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
      if (this._activeController === controller) {
        this.state.isStreaming = false;
        this.state.pendingToolCalls = [];
        this._activeController = null;
      }
    }
  }

  /**
   * 排队 steering 消息（在当前工具执行完毕后打断后续工具并重新引导模型）。
   * @param {string | import('../ai/types.js').AgentMessage | Array<string | import('../ai/types.js').AgentMessage>} input
   * @returns {{ steering: number, followUp: number }}
   */
  steer(input) {
    this._steeringQueue.push(...normalizePromptInput(input));
    return this.getQueueCounts();
  }

  /**
   * 排队 followUp 消息（在当前任务完全结束、准备空闲时继续执行）。
   * @param {string | import('../ai/types.js').AgentMessage | Array<string | import('../ai/types.js').AgentMessage>} input
   * @returns {{ steering: number, followUp: number }}
   */
  followUp(input) {
    this._followUpQueue.push(...normalizePromptInput(input));
    return this.getQueueCounts();
  }

  /**
   * 获取当前待处理队列数量。
   * @returns {{ steering: number, followUp: number }}
   */
  getQueueCounts() {
    return {
      steering: this._steeringQueue.length,
      followUp: this._followUpQueue.length
    };
  }

  /**
   * 将最近一条排队消息在 `steering` 与 `followUp` 队列间切换。
   * @param {'steering' | 'followUp'} from
   * @param {'steering' | 'followUp'} to
   * @returns {{ moved: boolean, counts: { steering: number, followUp: number } }}
   */
  moveLastQueued(from, to) {
    if (from === to) return { moved: false, counts: this.getQueueCounts() };
    const src = from === 'steering' ? this._steeringQueue : from === 'followUp' ? this._followUpQueue : null;
    const dst = to === 'steering' ? this._steeringQueue : to === 'followUp' ? this._followUpQueue : null;
    if (!src || !dst || src.length === 0) {
      return { moved: false, counts: this.getQueueCounts() };
    }
    const item = src.pop();
    dst.push(item);
    return { moved: true, counts: this.getQueueCounts() };
  }

  /**
   * 中断当前活跃的运行。
   */
  abort() {
    this._activeController?.abort(new DOMException('Aborted by user', 'AbortError'));
  }

  /**
   * 替换内部消息列表。
   * @param {import('../ai/types.js').AgentMessage[]} msgs
   */
  replaceMessages(msgs) {
    this.state.messages = Array.isArray(msgs) ? [...msgs] : [];
  }

  /**
   * 重置消息、错误与排队状态。
   */
  reset() {
    this._generation += 1;
    this.abort();
    this.state.messages = [];
    this.state.pendingToolCalls = [];
    this.state.error = null;
    this._steeringQueue = [];
    this._followUpQueue = [];
  }

  /**
   * 更新可用工具列表。
   * @param {import('../ai/types.js').ToolDefinition[]} tools
   */
  setTools(tools) {
    this.state.tools = Array.isArray(tools) ? [...tools] : [];
  }

  /**
   * 更新系统提示词。
   * @param {string} prompt
   */
  setSystemPrompt(prompt) {
    this.state.systemPrompt = String(prompt ?? '');
  }
}
