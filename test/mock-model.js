// Reusable deterministic mock model provider matching Layer 1 (pi-ai) ModelClient contract.
import { createAssistantMessage, normalizeUsage } from '../src/ai/types.js';

/**
 * Abort-aware sleep helper for simulating streaming delays.
 * @param {number} ms
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<void>}
 */
function delay(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Request aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Request aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Best-effort deep clone for recorded request snapshots so later mutations cannot alter history.
 * @param {any} value
 * @returns {any}
 */
function snapshot(value) {
  if (value === undefined) return undefined;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

/**
 * Normalize a scripted turn specification into a concrete object.
 * @param {any} rawTurn
 * @param {{ messages: any[], tools: any[], systemPrompt?: string, signal?: AbortSignal }} req
 * @param {number} callIndex
 * @returns {Promise<Record<string, any>>}
 */
async function resolveTurn(rawTurn, req, callIndex) {
  const value = typeof rawTurn === 'function' ? await rawTurn(req, callIndex) : rawTurn;
  if (typeof value === 'string') {
    return { content: value };
  }
  if (!value || typeof value !== 'object') {
    return { content: '' };
  }
  return value;
}

/**
 * Create a deterministic scripted mock model matching `ModelClient`'s `stream()` and `chat()` API.
 *
 * Each element in `scriptedTurns` can be:
 * - a `string` (single assistant text response)
 * - a `function (request, callIndex) => turn | Promise<turn>`
 * - an object `{ content?, chunks?, toolCalls?, usage?, stopReason?, delayMs?, error?, errorMessage?, onStart?, beforeChunk? }`
 *
 * @param {Array<string | Record<string, any> | ((req: any, index: number) => any)>} [scriptedTurns]
 * @param {Object} [options]
 * @param {number} [options.defaultDelayMs]
 * @param {any} [options.fallbackTurn]
 */
export function createMockModel(scriptedTurns = [], options = {}) {
  const queue = Array.isArray(scriptedTurns) ? [...scriptedTurns] : [scriptedTurns];
  const defaultDelayMs = options.defaultDelayMs ?? 0;
  /** @type {Array<{ messages: any[], tools: any[], systemPrompt?: string, signal?: AbortSignal }>} */
  const calls = [];
  let callIndex = 0;

  /**
   * @param {Object} [opts]
   * @param {Array<any>} [opts.messages]
   * @param {Array<any>} [opts.tools]
   * @param {string} [opts.systemPrompt]
   * @param {AbortSignal} [opts.signal]
   * @returns {AsyncGenerator<import('../src/ai/types.js').ModelStreamEvent, void, unknown>}
   */
  async function* stream({ messages = [], tools = [], systemPrompt, signal } = {}) {
    const idx = callIndex;
    callIndex += 1;

    const record = {
      messages: snapshot(messages),
      tools: snapshot(tools),
      systemPrompt
    };
    calls.push(record);

    if (signal?.aborted) {
      throw new DOMException('Request aborted', 'AbortError');
    }

    const rawTurn = idx < queue.length
      ? queue[idx]
      : (options.fallbackTurn ?? { content: '' });
    const turn = await resolveTurn(rawTurn, { ...record, signal }, idx);

    if (typeof turn.onStart === 'function') {
      await turn.onStart({ ...record, signal }, idx);
    }

    if (turn.error) {
      if (turn.delayMs ?? defaultDelayMs) {
        await delay(turn.delayMs ?? defaultDelayMs, signal);
      }
      throw turn.error instanceof Error ? turn.error : new Error(String(turn.error));
    }

    const chunkDelayMs = turn.delayMs ?? defaultDelayMs;
    const chunks = Array.isArray(turn.chunks)
      ? turn.chunks
      : (typeof turn.content === 'string' && turn.content.length > 0 ? [turn.content] : []);

    let content = '';
    for (let i = 0; i < chunks.length; i += 1) {
      if (signal?.aborted) {
        throw new DOMException('Request aborted', 'AbortError');
      }
      if (typeof turn.beforeChunk === 'function') {
        await turn.beforeChunk(i, chunks[i], signal);
      }
      if (chunkDelayMs > 0) {
        await delay(chunkDelayMs, signal);
      }
      if (signal?.aborted) {
        throw new DOMException('Request aborted', 'AbortError');
      }
      const delta = String(chunks[i]);
      content += delta;
      yield { type: 'text_delta', delta };
    }

    const rawToolCalls = Array.isArray(turn.toolCalls) ? turn.toolCalls : [];
    const normalizedToolCalls = rawToolCalls.map((call, tcIndex) => {
      const id = call.id || `call_${idx + 1}_${tcIndex + 1}`;
      const name = call.name || '';
      const args = call.arguments && typeof call.arguments === 'object'
        ? call.arguments
        : {};
      const rawArguments = typeof call.rawArguments === 'string'
        ? call.rawArguments
        : JSON.stringify(args);
      return { id, name, arguments: args, rawArguments };
    });

    for (let tcIndex = 0; tcIndex < normalizedToolCalls.length; tcIndex += 1) {
      if (signal?.aborted) {
        throw new DOMException('Request aborted', 'AbortError');
      }
      if (chunkDelayMs > 0) {
        await delay(chunkDelayMs, signal);
      }
      const call = normalizedToolCalls[tcIndex];
      yield {
        type: 'toolcall_delta',
        index: tcIndex,
        id: call.id,
        name: call.name,
        argumentsDelta: call.rawArguments
      };
    }

    if (signal?.aborted) {
      throw new DOMException('Request aborted', 'AbortError');
    }

    const stopReason = turn.stopReason ?? (normalizedToolCalls.length > 0 ? 'toolUse' : 'stop');
    const usage = turn.usage ? normalizeUsage(turn.usage) : null;

    yield {
      type: 'done',
      message: createAssistantMessage({
        content,
        toolCalls: normalizedToolCalls,
        usage,
        stopReason,
        errorMessage: turn.errorMessage
      })
    };
  }

  /**
   * Collect `stream(opts)` and return the final AssistantAgentMessage.
   * @param {Object} opts
   * @returns {Promise<import('../src/ai/types.js').AssistantAgentMessage>}
   */
  async function chat(opts) {
    let finalMessage = null;
    for await (const event of stream(opts)) {
      if (event.type === 'done') {
        finalMessage = event.message;
      }
    }
    return finalMessage ?? createAssistantMessage({ content: '', toolCalls: [], usage: null, stopReason: 'stop' });
  }

  return {
    stream,
    chat,
    calls,
    getCallCount: () => calls.length,
    reset: () => {
      calls.length = 0;
      callIndex = 0;
    }
  };
}
