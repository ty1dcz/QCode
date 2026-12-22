// Layer 1 (pi-ai): OpenAI 兼容流式模型客户端。
import { createAssistantMessage, normalizeUsage } from './types.js';

const MISSING_KEY_NOTICE = '尚未配置 API Key。请点击底部模型名称按钮 → 填入 Base URL、模型名与 API Key 后点「保存并切换」（本地回环地址如 Ollama 可留空；也支持在 .env 中设置 OPENAI_API_KEY）。';
const VALID_REASONING_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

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
   */
  constructor({
    apiKey = '',
    baseUrl = 'https://api.openai.com/v1',
    model = 'gpt-4o-mini',
    temperature = 0.2,
    reasoningEffort = 'off',
    fetchImpl = globalThis.fetch
  } = {}) {
    this.apiKey = apiKey;
    this.baseUrl = String(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.model = model;
    this.temperature = temperature;
    this.reasoningEffort = normalizeReasoningEffort(reasoningEffort);
    this.fetchImpl = fetchImpl;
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
   * @returns {AsyncGenerator<import('./types.js').ModelStreamEvent, void, unknown>}
   */
  async *stream({ messages = [], tools = [], systemPrompt, reasoningEffort, signal } = {}) {
    if (signal?.aborted) {
      throw new DOMException('Request aborted', 'AbortError');
    }

    if (!this.apiKey && !isLoopbackBaseUrl(this.baseUrl)) {
      // 没有 API Key 时返回可读提示，让网页仍然能正常启动和交互。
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
      tools: toOpenAiTools(tools),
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

    let response;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify(requestBody)
      });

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

      throw new Error(errorText || `Model request failed (${response.status})`);
    }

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
    try {
      while (true) {
        if (signal?.aborted) {
          throw new DOMException('Request aborted', 'AbortError');
        }
        const { value, done } = await reader.read();
        if (done) streamDone = true;
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() || '';
        for (const rawEvent of events) {
          for (const evt of parseEventBlock(rawEvent)) {
            yield evt;
          }
        }
        if (done) break;
      }

      if (buffer.trim()) {
        for (const evt of parseEventBlock(buffer)) {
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

    const toolCalls = toolCallBuilders
      .filter(Boolean)
      .map((builder, idx) => ({
        id: builder.id || `call_${idx + 1}`,
        name: builder.name,
        arguments: safeParseArguments(builder.arguments),
        rawArguments: builder.arguments
      }));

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
