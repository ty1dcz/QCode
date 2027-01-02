// Layer 1 (pi-ai): Native provider protocol adapters (Anthropic Messages API, Gemini Native API)
// and local model server auto-discovery (Ollama, LM Studio, OpenAI-compatible localhost).
// Zero external dependencies.
import { createAssistantMessage, normalizeUsage } from './types.js';

const ANTHROPIC_DEFAULT_VERSION = '2023-06-01';
const ANTHROPIC_MAX_TOKENS = 8192;
const ANTHROPIC_THINKING_BUDGETS = Object.freeze({
  minimal: 1024,
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
  max: 24576
});

const GEMINI_THINKING_BUDGETS = Object.freeze({
  minimal: 512,
  low: 1024,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
  max: 24576
});

/**
 * Infer a recommended protocol from Base URL and model name (advisory helper).
 * @param {string} baseUrl
 * @param {string} [model]
 * @returns {'chat_completions' | 'responses' | 'anthropic_messages' | 'gemini_native'}
 */
export function detectProviderProtocol(baseUrl = '', model = '') {
  const url = String(baseUrl || '').toLowerCase();
  const mdl = String(model || '').toLowerCase();
  if (url.includes('api.anthropic.com')) return 'anthropic_messages';
  if (url.includes('generativelanguage.googleapis.com')) return 'gemini_native';
  if (mdl.startsWith('claude-') && url.includes('anthropic')) return 'anthropic_messages';
  return 'chat_completions';
}

/**
 * Safely parse a JSON arguments string or return an object.
 * @param {any} raw
 * @returns {Record<string, any>}
 */
function safeParseObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

/**
 * Parse a `data:<mime>;base64,<data>` URL into `{ mimeType, data }`.
 * @param {string} dataUrl
 * @returns {{ mimeType: string, data: string } | null}
 */
function parseBase64DataUrl(dataUrl) {
  const m = /^data:([^;,]+);base64,(.+)$/i.exec(String(dataUrl || '').trim());
  if (!m) return null;
  return { mimeType: m[1].trim(), data: m[2].trim() };
}

/**
 * Convert OpenAI wire content into Anthropic content blocks.
 * @param {any} content
 * @returns {Array<Record<string, any>>}
 */
function toAnthropicContentBlocks(content) {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [];
  }
  if (!Array.isArray(content)) {
    const str = String(content ?? '');
    return str ? [{ type: 'text', text: str }] : [];
  }
  const blocks = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) blocks.push({ type: 'text', text: part });
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      const parsed = parseBase64DataUrl(url);
      if (parsed) {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: parsed.mimeType, data: parsed.data }
        });
      }
    }
  }
  return blocks;
}

/**
 * Build an Anthropic Messages API (`/v1/messages`) streaming request with automatic
 * `cache_control: { type: 'ephemeral' }` prompt caching breakpoints.
 *
 * @param {{
 *   baseUrl: string,
 *   apiKey?: string,
 *   model: string,
 *   systemPrompt?: string,
 *   messages?: Array<Record<string, any>>,
 *   tools?: Array<Record<string, any>>,
 *   temperature?: number,
 *   reasoningEffort?: string,
 *   maxTokens?: number
 * }} opts
 */
export function buildAnthropicRequest({
  baseUrl,
  apiKey,
  model,
  systemPrompt = '',
  messages = [],
  tools = [],
  temperature,
  reasoningEffort = 'off',
  maxTokens = ANTHROPIC_MAX_TOKENS
}) {
  const cleanBase = String(baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
  const url = cleanBase.endsWith('/messages')
    ? cleanBase
    : (cleanBase.endsWith('/v1') ? `${cleanBase}/messages` : `${cleanBase}/v1/messages`);

  const systemParts = [];
  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    systemParts.push(systemPrompt.trim());
  }

  /** @type {Array<{ role: 'user' | 'assistant', content: Array<Record<string, any>> }>} */
  const anthropicMessages = [];
  const pushRoleBlocks = (role, blocks) => {
    if (!blocks.length) return;
    const prev = anthropicMessages[anthropicMessages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      anthropicMessages.push({ role, content: [...blocks] });
    }
  };

  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (text) systemParts.push(text);
      continue;
    }
    if (msg.role === 'user') {
      const blocks = toAnthropicContentBlocks(msg.content);
      pushRoleBlocks('user', blocks.length ? blocks : [{ type: 'text', text: ' ' }]);
      continue;
    }
    if (msg.role === 'assistant') {
      const blocks = toAnthropicContentBlocks(msg.content);
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const fn = tc?.function || tc || {};
          blocks.push({
            type: 'tool_use',
            id: tc.id || `toolu_${Math.random().toString(36).slice(2, 10)}`,
            name: fn.name || 'tool',
            input: safeParseObject(fn.arguments)
          });
        }
      }
      if (blocks.length) pushRoleBlocks('assistant', blocks);
      continue;
    }
    if (msg.role === 'tool') {
      const resultText = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
      pushRoleBlocks('user', [{
        type: 'tool_result',
        tool_use_id: msg.tool_call_id || 'tool_call',
        content: resultText
      }]);
    }
  }

  // Inject ephemeral prompt cache breakpoint on the latest stable user turn (up to 4 total breakpoints)
  if (anthropicMessages.length >= 2) {
    for (let i = anthropicMessages.length - 2; i >= 0; i -= 1) {
      if (anthropicMessages[i].role === 'user' && anthropicMessages[i].content.length > 0) {
        const lastBlock = anthropicMessages[i].content[anthropicMessages[i].content.length - 1];
        if (lastBlock && typeof lastBlock === 'object') {
          lastBlock.cache_control = { type: 'ephemeral' };
        }
        break;
      }
    }
  }

  const anthropicTools = (Array.isArray(tools) ? tools : [])
    .filter((t) => t && (t.name || t.function?.name))
    .map((t) => ({
      name: t.name || t.function.name,
      description: t.description || t.function?.description || '',
      input_schema: t.parameters || t.function?.parameters || { type: 'object', properties: {} }
    }));
  if (anthropicTools.length > 0) {
    anthropicTools[anthropicTools.length - 1].cache_control = { type: 'ephemeral' };
  }

  const thinkingBudget = ANTHROPIC_THINKING_BUDGETS[String(reasoningEffort || 'off').toLowerCase()] || 0;
  const effectiveMaxTokens = thinkingBudget > 0
    ? Math.max(maxTokens, thinkingBudget + 4096)
    : maxTokens;

  /** @type {Record<string, any>} */
  const body = {
    model,
    max_tokens: effectiveMaxTokens,
    stream: true,
    messages: anthropicMessages
  };
  if (systemParts.length > 0) {
    body.system = [{
      type: 'text',
      text: systemParts.join('\n\n'),
      cache_control: { type: 'ephemeral' }
    }];
  }
  if (anthropicTools.length > 0) {
    body.tools = anthropicTools;
  }
  if (thinkingBudget > 0) {
    body.thinking = { type: 'enabled', budget_tokens: thinkingBudget };
  } else if (Number.isFinite(temperature)) {
    body.temperature = temperature;
  }

  /** @type {Record<string, string>} */
  const headers = {
    'Content-Type': 'application/json',
    'anthropic-version': ANTHROPIC_DEFAULT_VERSION,
    ...(apiKey ? { 'x-api-key': apiKey } : {})
  };

  return { url, headers, body };
}

/**
 * Parse an Anthropic Messages SSE response stream into canonical Q `ModelStreamEvent`s.
 * @param {Response} response
 * @returns {AsyncGenerator<import('./types.js').ModelStreamEvent, void, unknown>}
 */
export async function* parseAnthropicSseStream(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullText = '';
  let fullThinking = '';
  let stopReason = 'stop';
  /** @type {Record<string, any>} */
  const rawUsage = {};
  /** @type {Map<number, { id: string, name: string, argsText: string }>} */
  const toolBlocks = new Map();
  const completedTools = [];

  const processFrame = function* (frame) {
    const dataLines = [];
    for (const rawLine of frame.split(/\r?\n/)) {
      if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    const dataStr = dataLines.join('\n').trim();
    if (!dataStr || dataStr === '[DONE]') return;
    let payload;
    try {
      payload = JSON.parse(dataStr);
    } catch {
      return;
    }

    const evType = payload?.type;
    if (evType === 'message_start' && payload.message?.usage) {
      Object.assign(rawUsage, payload.message.usage);
    } else if (evType === 'content_block_start') {
      const idx = Number(payload.index) || 0;
      const block = payload.content_block;
      if (block?.type === 'tool_use') {
        toolBlocks.set(idx, {
          id: block.id || `toolu_${idx}`,
          name: block.name || 'tool',
          argsText: ''
        });
        yield { type: 'toolcall_delta', index: idx, id: block.id, name: block.name };
      }
    } else if (evType === 'content_block_delta') {
      const idx = Number(payload.index) || 0;
      const delta = payload.delta;
      if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
        fullText += delta.text;
        yield { type: 'text_delta', delta: delta.text };
      } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
        fullThinking += delta.thinking;
        yield { type: 'thinking_delta', delta: delta.thinking };
      } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const tb = toolBlocks.get(idx);
        if (tb) {
          tb.argsText += delta.partial_json;
          yield {
            type: 'toolcall_delta',
            index: idx,
            id: tb.id,
            name: tb.name,
            argumentsDelta: delta.partial_json
          };
        }
      }
    } else if (evType === 'content_block_stop') {
      const idx = Number(payload.index) || 0;
      const tb = toolBlocks.get(idx);
      if (tb) {
        const toolCall = {
          id: tb.id,
          name: tb.name,
          arguments: safeParseObject(tb.argsText)
        };
        completedTools.push(toolCall);
        yield { type: 'toolcall_done', index: idx, toolCall };
        toolBlocks.delete(idx);
      }
    } else if (evType === 'message_delta') {
      if (payload.usage && typeof payload.usage === 'object') {
        Object.assign(rawUsage, payload.usage);
      }
      const sr = payload.delta?.stop_reason;
      if (sr === 'tool_use') stopReason = 'toolUse';
      else if (sr === 'max_tokens') stopReason = 'length';
      else if (sr) stopReason = 'stop';
    } else if (evType === 'error') {
      const msg = payload.error?.message || 'Anthropic stream error';
      throw new Error(msg);
    }
  };

  let streamDone = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        streamDone = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';

      for (const frame of frames) {
        yield* processFrame(frame);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      yield* processFrame(buffer);
    }
  } finally {
    if (!streamDone) {
      await reader.cancel().catch(() => {});
    }
    try { reader.releaseLock(); } catch {}
  }

  for (const [idx, tb] of toolBlocks.entries()) {
    const toolCall = {
      id: tb.id,
      name: tb.name,
      arguments: safeParseObject(tb.argsText)
    };
    completedTools.push(toolCall);
    yield { type: 'toolcall_done', index: idx, toolCall };
  }

  if (completedTools.length > 0 && stopReason === 'stop') {
    stopReason = 'toolUse';
  }
  const hasUsage = Object.keys(rawUsage).length > 0;
  if (hasUsage && rawUsage.total_tokens === undefined) {
    const inp = Number(rawUsage.input_tokens) || 0;
    const out = Number(rawUsage.output_tokens) || 0;
    const cacheRead = Number(rawUsage.cache_read_input_tokens) || 0;
    const cacheCreate = Number(rawUsage.cache_creation_input_tokens) || 0;
    rawUsage.prompt_tokens = inp + cacheRead + cacheCreate;
    rawUsage.completion_tokens = out;
    rawUsage.total_tokens = rawUsage.prompt_tokens + out;
  }

  yield {
    type: 'done',
    message: createAssistantMessage({
      content: fullText,
      thinking: fullThinking || undefined,
      toolCalls: completedTools,
      usage: hasUsage ? normalizeUsage(rawUsage) : null,
      stopReason
    })
  };
}

/**
 * Strip unsupported JSON Schema keywords (`additionalProperties`, `$schema`) recursively for Gemini `functionDeclarations`.
 * @param {any} schema
 * @returns {any}
 */
function sanitizeGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$schema' || k === 'additionalProperties' || k === '$id') continue;
    out[k] = sanitizeGeminiSchema(v);
  }
  return out;
}

/**
 * Build a Gemini Native API (`:streamGenerateContent?alt=sse`) request.
 *
 * @param {{
 *   baseUrl: string,
 *   apiKey?: string,
 *   model: string,
 *   systemPrompt?: string,
 *   messages?: Array<Record<string, any>>,
 *   tools?: Array<Record<string, any>>,
 *   temperature?: number,
 *   reasoningEffort?: string
 * }} opts
 */
export function buildGeminiRequest({
  baseUrl,
  apiKey,
  model,
  systemPrompt = '',
  messages = [],
  tools = [],
  temperature,
  reasoningEffort = 'off'
}) {
  const rawBase = String(baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const cleanBase = /\/v1(?:beta|alpha)?$/i.test(rawBase) || /\/models$/i.test(rawBase)
    ? rawBase.replace(/\/models$/i, '')
    : (rawBase.includes('generativelanguage.googleapis.com') ? `${rawBase}/v1beta` : rawBase);
  const cleanModel = String(model || 'gemini-2.5-flash').replace(/^models\//, '');
  const url = `${cleanBase}/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`;

  const systemParts = [];
  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    systemParts.push(systemPrompt.trim());
  }

  /** @type {Map<string, string>} */
  const callIdToName = new Map();
  /** @type {Array<{ role: 'user' | 'model', parts: Array<Record<string, any>> }>} */
  const contents = [];
  const pushContent = (role, parts) => {
    if (!parts.length) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts: [...parts] });
    }
  };

  const toGeminiParts = (content) => {
    if (typeof content === 'string') {
      return content ? [{ text: content }] : [];
    }
    if (!Array.isArray(content)) return content ? [{ text: String(content) }] : [];
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') {
        if (item) parts.push({ text: item });
      } else if (item && typeof item === 'object') {
        if (item.type === 'text' && typeof item.text === 'string') {
          parts.push({ text: item.text });
        } else if (item.type === 'image_url') {
          const imgUrl = typeof item.image_url === 'string' ? item.image_url : item.image_url?.url;
          const parsed = parseBase64DataUrl(imgUrl);
          if (parsed) {
            parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.data } });
          }
        }
      }
    }
    return parts;
  };

  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (text) systemParts.push(text);
      continue;
    }
    if (msg.role === 'user') {
      const parts = toGeminiParts(msg.content);
      pushContent('user', parts.length ? parts : [{ text: '' }]);
      continue;
    }
    if (msg.role === 'assistant') {
      const parts = toGeminiParts(msg.content);
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const fn = tc?.function || tc || {};
          const name = fn.name || 'tool';
          if (tc.id) callIdToName.set(tc.id, name);
          parts.push({
            functionCall: {
              name,
              args: safeParseObject(fn.arguments)
            }
          });
        }
      }
      if (parts.length) pushContent('model', parts);
      continue;
    }
    if (msg.role === 'tool') {
      const name = msg.name || callIdToName.get(msg.tool_call_id) || 'tool';
      const rawText = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
      pushContent('user', [{
        functionResponse: {
          name,
          response: { result: rawText }
        }
      }]);
    }
  }

  /** @type {Record<string, any>} */
  const generationConfig = {};
  if (Number.isFinite(temperature)) {
    generationConfig.temperature = temperature;
  }
  const thinkingBudget = GEMINI_THINKING_BUDGETS[String(reasoningEffort || 'off').toLowerCase()] || 0;
  if (thinkingBudget > 0) {
    generationConfig.thinkingConfig = {
      includeThoughts: true,
      thinkingBudget
    };
  }

  /** @type {Record<string, any>} */
  const body = { contents };
  if (systemParts.length > 0) {
    body.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
  }
  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  const functionDeclarations = (Array.isArray(tools) ? tools : [])
    .filter((t) => t && (t.name || t.function?.name))
    .map((t) => ({
      name: t.name || t.function.name,
      description: t.description || t.function?.description || '',
      parameters: sanitizeGeminiSchema(t.parameters || t.function?.parameters || { type: 'object', properties: {} })
    }));
  if (functionDeclarations.length > 0) {
    body.tools = [{ functionDeclarations }];
  }

  /** @type {Record<string, string>} */
  const headers = {
    'Content-Type': 'application/json',
    ...(apiKey ? { 'x-goog-api-key': apiKey } : {})
  };

  return { url, headers, body };
}

/**
 * Parse a Gemini Native SSE response stream into canonical Q `ModelStreamEvent`s.
 * @param {Response} response
 * @returns {AsyncGenerator<import('./types.js').ModelStreamEvent, void, unknown>}
 */
export async function* parseGeminiSseStream(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullText = '';
  let fullThinking = '';
  let stopReason = 'stop';
  let lastUsageMetadata = null;
  const completedTools = [];
  let toolIndex = 0;

  const callPrefix = `gemini_call_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

  const processFrame = function* (frame) {
    const dataLines = [];
    for (const rawLine of frame.split(/\r?\n/)) {
      if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    const dataStr = dataLines.join('\n').trim();
    if (!dataStr || dataStr === '[DONE]') return;

    let payload;
    try {
      payload = JSON.parse(dataStr);
    } catch {
      return;
    }

    if (payload?.usageMetadata && typeof payload.usageMetadata === 'object') {
      lastUsageMetadata = payload.usageMetadata;
    }
    const candidate = Array.isArray(payload?.candidates) ? payload.candidates[0] : null;
    if (!candidate) return;

    const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      if (part.thought === true && typeof part.text === 'string' && part.text) {
        fullThinking += part.text;
        yield { type: 'thinking_delta', delta: part.text };
      } else if (typeof part.text === 'string' && part.text) {
        fullText += part.text;
        yield { type: 'text_delta', delta: part.text };
      } else if (part.functionCall && typeof part.functionCall === 'object') {
        const idx = toolIndex;
        toolIndex += 1;
        const callId = part.functionCall.id || `${callPrefix}_${idx + 1}`;
        const toolCall = {
          id: callId,
          name: String(part.functionCall.name || 'tool'),
          arguments: safeParseObject(part.functionCall.args)
        };
        completedTools.push(toolCall);
        yield {
          type: 'toolcall_delta',
          index: idx,
          id: toolCall.id,
          name: toolCall.name,
          argumentsDelta: JSON.stringify(toolCall.arguments)
        };
        yield { type: 'toolcall_done', index: idx, toolCall };
      }
    }

    if (candidate.finishReason === 'MAX_TOKENS') {
      stopReason = 'length';
    }
  };

  let streamDone = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        streamDone = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';

      for (const frame of frames) {
        yield* processFrame(frame);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      yield* processFrame(buffer);
    }
  } finally {
    if (!streamDone) {
      await reader.cancel().catch(() => {});
    }
    try { reader.releaseLock(); } catch {}
  }

  if (completedTools.length > 0) {
    stopReason = 'toolUse';
  }

  yield {
    type: 'done',
    message: createAssistantMessage({
      content: fullText,
      thinking: fullThinking || undefined,
      toolCalls: completedTools,
      usage: lastUsageMetadata ? normalizeUsage(lastUsageMetadata) : null,
      stopReason
    })
  };
}

/**
 * Probe common local loopback model runtimes (Ollama, LM Studio, local OpenAI-compatible servers).
 * Strictly limited to loopback (`127.0.0.1`) with short timeout so it never stalls or leaks credentials.
 *
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number, endpoints?: Array<{ provider: string, kind: 'ollama' | 'openai', probeUrl: string, baseUrl: string }> }} [options]
 * @returns {Promise<{ providers: Array<{ provider: string, baseUrl: string, reachable: boolean, models: Array<{ id: string, name: string, size?: number | null, apiProtocol: string, baseUrl: string, provider: string }> }> }>}
 */
export async function discoverLocalModels({
  fetchImpl = globalThis.fetch,
  timeoutMs = 1200,
  endpoints = [
    { provider: 'Ollama', kind: 'ollama', probeUrl: 'http://127.0.0.1:11434/api/tags', baseUrl: 'http://127.0.0.1:11434/v1' },
    { provider: 'LM Studio', kind: 'openai', probeUrl: 'http://127.0.0.1:1234/v1/models', baseUrl: 'http://127.0.0.1:1234/v1' },
    { provider: 'Local OpenAI (8000)', kind: 'openai', probeUrl: 'http://127.0.0.1:8000/v1/models', baseUrl: 'http://127.0.0.1:8000/v1' }
  ]
} = {}) {
  const safeTimeout = Math.min(5000, Math.max(200, Number(timeoutMs) || 1200));

  const probeOne = async (ep) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), safeTimeout);
    try {
      const res = await fetchImpl(ep.probeUrl, { method: 'GET', signal: ac.signal });
      if (!res?.ok) {
        return { provider: ep.provider, baseUrl: ep.baseUrl, reachable: false, models: [] };
      }
      const data = await res.json().catch(() => null);
      const models = [];
      if (ep.kind === 'ollama' && Array.isArray(data?.models)) {
        for (const m of data.models) {
          const id = String(m?.name || m?.model || '').trim();
          if (!id) continue;
          models.push({
            id,
            name: id,
            size: Number.isFinite(Number(m?.size)) ? Number(m.size) : null,
            apiProtocol: 'chat_completions',
            baseUrl: ep.baseUrl,
            provider: ep.provider
          });
        }
      } else if (Array.isArray(data?.data)) {
        for (const m of data.data) {
          const id = String(m?.id || '').trim();
          if (!id) continue;
          models.push({
            id,
            name: id,
            size: null,
            apiProtocol: 'chat_completions',
            baseUrl: ep.baseUrl,
            provider: ep.provider
          });
        }
      }
      return { provider: ep.provider, baseUrl: ep.baseUrl, reachable: true, models };
    } catch {
      return { provider: ep.provider, baseUrl: ep.baseUrl, reachable: false, models: [] };
    } finally {
      clearTimeout(timer);
    }
  };

  const providers = await Promise.all(endpoints.map(probeOne));
  return { providers };
}
