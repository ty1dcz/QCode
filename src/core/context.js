// Layer 2 (pi-agent-core): 上下文转换、工具配对保护、压缩与 token 估算。

/**
 * 将消息 content 规范化为字符串。
 * @param {any} content
 * @returns {string}
 */
function contentToString(content) {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return JSON.stringify(part);
      })
      .join('');
  }
  return JSON.stringify(content);
}

/**
 * 判断是否为工具结果消息（兼容 canonical `toolResult` 和旧格式 `tool`）。
 * @param {any} message
 * @returns {boolean}
 */
function isToolResultMessage(message) {
  return message?.role === 'toolResult' || message?.role === 'tool';
}

/**
 * 获取工具结果消息关联的 toolCallId。
 * @param {any} message
 * @returns {string}
 */
function getToolResultCallId(message) {
  return String(message?.toolCallId ?? message?.tool_call_id ?? '');
}

/**
 * 获取助手消息上的工具调用 ID 列表。
 * @param {any} message
 * @returns {string[]}
 */
function getAssistantToolCallIds(message) {
  if (message?.role !== 'assistant') return [];
  const calls = Array.isArray(message.toolCalls)
    ? message.toolCalls
    : (Array.isArray(message.tool_calls) ? message.tool_calls : []);
  return calls.map((call) => String(call?.id ?? '')).filter(Boolean);
}

/**
 * 清理消息序列中孤立的 toolResult 消息，防止头部截断或异常序列导致模型接口 400 错误。
 * @param {Array<import('../ai/types.js').AgentMessage | Record<string, any>>} messages
 * @returns {Array<import('../ai/types.js').AgentMessage | Record<string, any>>}
 */
export function sanitizeToolPairs(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return [];

  /** @type {Array<any>} */
  const result = [];
  /** @type {Set<string>} */
  let pendingCallIds = new Set();
  /** @type {Set<string>} */
  let answeredCallIds = new Set();
  /** @type {number} */
  let pendingAssistantIndex = -1;

  const flushPendingAssistant = () => {
    if (pendingAssistantIndex < 0) return;
    if (pendingCallIds.size > 0) {
      const assistantMsg = result[pendingAssistantIndex];
      const hasCanonicalCalls = Array.isArray(assistantMsg?.toolCalls);
      const calls = hasCanonicalCalls
        ? assistantMsg.toolCalls
        : (Array.isArray(assistantMsg?.tool_calls) ? assistantMsg.tool_calls : []);
      const keptCalls = calls.filter((call) => {
        const id = String(call?.id ?? '');
        return !id || answeredCallIds.has(id);
      });
      if (keptCalls.length !== calls.length) {
        const cloned = { ...assistantMsg };
        if (hasCanonicalCalls) {
          cloned.toolCalls = keptCalls;
        } else {
          cloned.tool_calls = keptCalls;
        }
        const hasContent = typeof cloned.content === 'string'
          ? cloned.content.length > 0
          : Boolean(cloned.content);
        if (keptCalls.length === 0 && !hasContent) {
          result.splice(pendingAssistantIndex, 1);
        } else {
          result[pendingAssistantIndex] = cloned;
        }
      }
    }
    pendingAssistantIndex = -1;
    pendingCallIds.clear();
    answeredCallIds.clear();
  };

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;

    if (isToolResultMessage(msg)) {
      const callId = getToolResultCallId(msg);
      if (pendingCallIds.size > 0 && (!callId || pendingCallIds.has(callId))) {
        result.push(msg);
        if (callId) {
          pendingCallIds.delete(callId);
          answeredCallIds.add(callId);
        }
      }
      // 没有对应前面 assistant.toolCalls 的 toolResult 直接丢弃。
      continue;
    }

    if (msg.role === 'assistant') {
      flushPendingAssistant();
      const callIds = getAssistantToolCallIds(msg);
      result.push(msg);
      if (callIds.length > 0) {
        pendingAssistantIndex = result.length - 1;
        pendingCallIds = new Set(callIds);
        answeredCallIds = new Set();
      }
      continue;
    }

    if (msg.role === 'user' || msg.role === 'compactionSummary' || msg.role === 'system') {
      flushPendingAssistant();
      result.push(msg);
      continue;
    }

    // custom 等非 LLM 控制消息不破坏当前工具调用批次。
    result.push(msg);
  }

  flushPendingAssistant();

  return result;
}

const IMAGE_TOKEN_ESTIMATE = 768;

/**
 * 判断消息 content 数组是否包含 OpenAI Vision image_url 块。
 * @param {any} content
 * @returns {boolean}
 */
function hasVisionContentParts(content) {
  return Array.isArray(content) && content.some(
    (part) => part && typeof part === 'object' && part.type === 'image_url' && part.image_url?.url
  );
}

/**
 * 将单个非图片附件格式化为文本块。
 * @param {Record<string, any>} att
 * @returns {string}
 */
function formatFileAttachment(att) {
  const name = String(att?.name || 'file').replace(/"/g, '&quot;');
  const mime = String(att?.mimeType || 'application/octet-stream').replace(/"/g, '&quot;');
  if (typeof att?.textContent === 'string' && att.textContent.length > 0) {
    return `<attached_file name="${name}" mime="${mime}">\n${att.textContent}\n</attached_file>`;
  }
  const metaParts = [];
  if (att?.path || att?.url) metaParts.push(String(att.path || att.url));
  if (typeof att?.size === 'number' && Number.isFinite(att.size)) metaParts.push(`${att.size} bytes`);
  else if (att?.mimeType) metaParts.push(String(att.mimeType));
  const detail = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : '';
  return `[Attached file: ${att?.name || 'file'}${detail}]`;
}

/**
 * 将用户消息及其附件转换为 OpenAI wire content（纯文本或多模态数组）。
 * @param {Record<string, any>} msg
 * @returns {string | Array<Record<string, any>>}
 */
function buildUserWireContent(msg) {
  const attachments = Array.isArray(msg.attachments) ? msg.attachments.filter(Boolean) : [];
  if (attachments.length === 0) {
    if (hasVisionContentParts(msg.content)) {
      return msg.content;
    }
    return contentToString(msg.content);
  }

  /** @type {string[]} */
  const textSections = [];
  const baseText = contentToString(msg.content);
  if (baseText) textSections.push(baseText);

  /** @type {string[]} */
  const imageUrls = [];

  for (const att of attachments) {
    if (att.kind === 'image') {
      const url = att.dataUrl || att.imageUrl;
      if (typeof url === 'string' && url.length > 0) {
        imageUrls.push(url);
      } else {
        textSections.push(`[Attached image: ${att.name || 'image'}]`);
      }
    } else {
      textSections.push(formatFileAttachment(att));
    }
  }

  const combinedText = textSections.join('\n\n');
  if (imageUrls.length > 0) {
    return [
      { type: 'text', text: combinedText || '请分析这张图片' },
      ...imageUrls.map((url) => ({
        type: 'image_url',
        image_url: { url }
      }))
    ];
  }

  return combinedText;
}

/**
 * 判断消息是否携带附件。
 * @param {any} message
 * @returns {boolean}
 */
function hasMessageAttachments(message) {
  return Array.isArray(message?.attachments) && message.attachments.some(Boolean);
}

const ENVIRONMENT_CONTEXT_BLOCK_RE = /<environment_context\b[^>]*>[\s\S]*?<\/environment_context>/gi;

/**
 * 归一化 `<environment_context>` 块文本用于精确去重。
 * @param {string} block
 * @returns {string}
 */
function normalizeEnvironmentContextBlock(block) {
  return String(block ?? '').replace(/\r\n/g, '\n').trim();
}

/**
 * 从文本中移除已出现在后续消息里的重复 `<environment_context>...</environment_context>` 块（从后向前保留最新副本）。
 * @param {string} text
 * @param {Set<string>} seenBlocks
 * @returns {{ text: string, changed: boolean }}
 */
function stripDuplicateEnvironmentContextFromText(text, seenBlocks) {
  if (typeof text !== 'string' || !text.includes('<environment_context')) {
    return { text, changed: false };
  }
  const matches = Array.from(text.matchAll(ENVIRONMENT_CONTEXT_BLOCK_RE));
  if (matches.length === 0) {
    return { text, changed: false };
  }

  /** @type {Array<{ start: number, end: number }>} */
  const removeRanges = [];
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const match = matches[i];
    const start = match.index ?? -1;
    if (start < 0) continue;
    const raw = match[0];
    const key = normalizeEnvironmentContextBlock(raw);
    if (seenBlocks.has(key)) {
      removeRanges.push({ start, end: start + raw.length });
    } else {
      seenBlocks.add(key);
    }
  }

  if (removeRanges.length === 0) {
    return { text, changed: false };
  }

  // removeRanges 已按从后向前的顺序排列。
  let next = text;
  for (const range of removeRanges) {
    next = next.slice(0, range.start) + next.slice(range.end);
  }
  next = next.replace(/\n{3,}/g, '\n\n').trim();
  return { text: next, changed: true };
}

/**
 * 获取助手消息中的工具调用元数据（兼容 canonical `toolCalls` 和旧格式 `tool_calls`）。
 * @param {any} message
 * @returns {Array<{ id: string, name: string }>}
 */
function getAssistantToolCallsMeta(message) {
  if (message?.role !== 'assistant') return [];
  const calls = Array.isArray(message.toolCalls)
    ? message.toolCalls
    : (Array.isArray(message.tool_calls) ? message.tool_calls : []);
  return calls
    .map((call) => ({
      id: String(call?.id ?? ''),
      name: String(call?.name ?? call?.function?.name ?? 'tool')
    }))
    .filter((entry) => entry.id.length > 0);
}

/**
 * 面向模型请求前规范化上下文（借鉴 openai/codex context_manager/normalize.rs）：
 * 1. 为悬空的 `assistant.toolCalls` 补齐合成错误 `toolResult`（在下一条 user/assistant/system/compactionSummary 前或末尾），不丢失任何实质性用户目标或助手推理；
 * 2. 丢弃无对应前置 `assistant.toolCalls` 的孤立 `toolResult`；
 * 3. 对重复且内容完全相同的 `<environment_context>...</environment_context>` 用户/自定义块去重，仅保留最新一份；
 * 4. 安全保留图片附件与多模态 `image_url` 内容块（不改动 token 估算规则）。
 * @param {Array<import('../ai/types.js').AgentMessage | Record<string, any>>} messages
 * @returns {Array<import('../ai/types.js').AgentMessage | Record<string, any>>}
 */
export function normalizeContextForModel(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return [];

  // Pass 1: 修复悬空 toolCalls 并丢弃孤立 toolResult。
  /** @type {Array<any>} */
  const paired = [];
  /** @type {Map<string, { id: string, name: string }>} */
  let pendingCalls = new Map();

  const flushPendingCalls = () => {
    if (pendingCalls.size === 0) return;
    for (const entry of pendingCalls.values()) {
      paired.push({
        role: 'toolResult',
        toolCallId: entry.id,
        toolName: entry.name,
        content: '[Tool result missing or aborted]',
        isError: true
      });
    }
    pendingCalls.clear();
  };

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;

    if (isToolResultMessage(msg)) {
      const callId = getToolResultCallId(msg);
      if (callId && pendingCalls.has(callId)) {
        paired.push(msg);
        pendingCalls.delete(callId);
      }
      // 无对应前置 assistant.toolCalls 的孤立 toolResult 直接丢弃。
      continue;
    }

    if (msg.role === 'assistant') {
      flushPendingCalls();
      paired.push(msg);
      for (const call of getAssistantToolCallsMeta(msg)) {
        pendingCalls.set(call.id, call);
      }
      continue;
    }

    if (msg.role === 'user' || msg.role === 'compactionSummary' || msg.role === 'system') {
      flushPendingCalls();
      paired.push(msg);
      continue;
    }

    // custom 等非 LLM 控制消息不打断当前工具批次。
    paired.push(msg);
  }

  flushPendingCalls();

  // Pass 2: 从后向前去重完全相同的 <environment_context>...</environment_context> 块，仅保留最新一份。
  /** @type {Set<string>} */
  const seenLlmEnvBlocks = new Set();
  /** @type {Set<string>} */
  const seenCustomOnlyEnvBlocks = new Set();
  /** @type {Array<any>} */
  const dedupedReversed = [];

  for (let i = paired.length - 1; i >= 0; i -= 1) {
    const msg = paired[i];
    const isUser = msg?.role === 'user';
    const isCustom = msg?.role === 'custom' && msg.displayOnly !== true;

    if (!isUser && !isCustom) {
      dedupedReversed.push(msg);
      continue;
    }

    // 区分会进入 LLM 的消息与未标记 includeInLlm 的普通 custom 消息，避免后者意外吞掉 user 的最新环境块。
    const seenSet = (isUser || msg.includeInLlm === true)
      ? seenLlmEnvBlocks
      : seenCustomOnlyEnvBlocks;

    if (typeof msg.content === 'string') {
      const { text, changed } = stripDuplicateEnvironmentContextFromText(msg.content, seenSet);
      if (!changed) {
        dedupedReversed.push(msg);
      } else if (text.length > 0 || hasMessageAttachments(msg)) {
        dedupedReversed.push({ ...msg, content: text });
      }
      continue;
    }

    if (Array.isArray(msg.content)) {
      let changed = false;
      /** @type {Array<any>} */
      const nextPartsReversed = [];
      for (let p = msg.content.length - 1; p >= 0; p -= 1) {
        const part = msg.content[p];
        if (typeof part === 'string') {
          const stripped = stripDuplicateEnvironmentContextFromText(part, seenSet);
          if (stripped.changed) {
            changed = true;
            if (stripped.text.length > 0) {
              nextPartsReversed.push(stripped.text);
            }
          } else {
            nextPartsReversed.push(part);
          }
        } else if (part && typeof part === 'object' && typeof part.text === 'string' && part.type !== 'image_url') {
          const stripped = stripDuplicateEnvironmentContextFromText(part.text, seenSet);
          if (stripped.changed) {
            changed = true;
            if (stripped.text.length > 0) {
              nextPartsReversed.push({ ...part, text: stripped.text });
            }
          } else {
            nextPartsReversed.push(part);
          }
        } else {
          // 保留 image_url 与其他非文本块原样不变。
          nextPartsReversed.push(part);
        }
      }

      if (!changed) {
        dedupedReversed.push(msg);
      } else if (nextPartsReversed.length > 0 || hasMessageAttachments(msg)) {
        dedupedReversed.push({ ...msg, content: nextPartsReversed.reverse() });
      }
      continue;
    }

    dedupedReversed.push(msg);
  }

  return dedupedReversed.reverse();
}

/**
 * 将 canonical AgentMessage[] 纯映射为 OpenAI Chat Completions wire format。
 * @param {Array<import('../ai/types.js').AgentMessage | Record<string, any>>} messages
 * @returns {Array<Record<string, any>>}
 */
export function defaultConvertToLlm(messages) {
  if (!Array.isArray(messages)) return [];

  /** @type {Array<Record<string, any>>} */
  const llmMessages = [];

  for (const msg of normalizeContextForModel(messages)) {
    if (!msg || typeof msg !== 'object') continue;

    if (msg.role === 'system') {
      llmMessages.push({
        role: 'system',
        content: contentToString(msg.content)
      });
      continue;
    }

    if (msg.role === 'user') {
      llmMessages.push({
        role: 'user',
        content: buildUserWireContent(msg)
      });
      continue;
    }

    if (msg.role === 'assistant') {
      const rawCalls = Array.isArray(msg.toolCalls)
        ? msg.toolCalls
        : (Array.isArray(msg.tool_calls) ? msg.tool_calls : []);
      const toolCalls = rawCalls.map((call) => {
        if (call?.type === 'function' && call.function) {
          return call;
        }
        const rawArgs = typeof call?.arguments === 'string'
          ? call.arguments
          : JSON.stringify(call?.arguments ?? {});
        return {
          id: call?.id || '',
          type: 'function',
          function: {
            name: call?.name || '',
            arguments: rawArgs
          }
        };
      });

      if (toolCalls.length > 0) {
        llmMessages.push({
          role: 'assistant',
          content: msg.content ? contentToString(msg.content) : null,
          tool_calls: toolCalls
        });
      } else {
        llmMessages.push({
          role: 'assistant',
          content: contentToString(msg.content)
        });
      }
      continue;
    }

    if (isToolResultMessage(msg)) {
      llmMessages.push({
        role: 'tool',
        tool_call_id: getToolResultCallId(msg),
        content: contentToString(msg.content)
      });
      continue;
    }

    if (msg.role === 'compactionSummary') {
      llmMessages.push({
        role: 'user',
        content: `[Context Summary]\n${String(msg.summary ?? '')}`
      });
      continue;
    }

    if (msg.role === 'custom') {
      // 默认跳过仅展示或未标记 includeInLlm 的自定义条目。
      if (msg.displayOnly === true || msg.includeInLlm !== true) {
        continue;
      }
      llmMessages.push({
        role: 'user',
        content: contentToString(msg.content)
      });
    }
  }

  return llmMessages;
}

const MAX_PRESERVED_USER_CHARS = 2000;
const ORIGINAL_GOAL_PREFIX = '[Original Goal]\n';
const CONTINUATION_MESSAGE_RE = /^(?:(?:ok|okay|yes|yep|yeah|sure|alright|fine|got\s+it|好|好的|行|可以|嗯|嗯嗯|哦|收到|明白|明白了|没问题|确认)[,，.。!！?？、~～…\s]+)?(?:continue|go\s+on|keep\s+going|proceed|resume|go\s+ahead|carry\s+on|next|please\s+continue|pls\s+continue|cont|ok|okay|yes|yep|yeah|sure|alright|fine|got\s+it|继续(?:吧|啊|呢|做|执行|完成)?|请继续|接着(?:做|来)?|好|好的|行|可以|嗯|嗯嗯|哦|收到|明白|明白了|没问题|确认|开始(?:吧)?|按这个来|就这样)$/i;

/**
 * 归一化空白用于比较与摘要包含检测。
 * @param {string} text
 * @returns {string}
 */
function normalizeWhitespace(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 去除 `[Original Goal]\n` 前缀，避免重复转换时叠加。
 * @param {string} text
 * @returns {string}
 */
function stripOriginalGoalPrefix(text) {
  return text.startsWith(ORIGINAL_GOAL_PREFIX) ? text.slice(ORIGINAL_GOAL_PREFIX.length) : text;
}

/**
 * 判断用户消息是否包含实质性任务说明（排除空消息和“继续/ok/continue”等简短续接词）。
 * @param {any} msg
 * @returns {boolean}
 */
export function isSubstantiveUserMessage(msg) {
  if (!msg || msg.role !== 'user') return false;
  if (Array.isArray(msg.attachments) && msg.attachments.some(Boolean)) {
    return true;
  }
  const raw = stripOriginalGoalPrefix(contentToString(msg.content))
    .replace(ENVIRONMENT_CONTEXT_BLOCK_RE, '')
    .trim();
  if (!raw) return false;
  const normalized = raw
    .replace(/^[\s,.!?;:'"`~()[\]{}，。！？；：、～…（）【】「」]+/, '')
    .replace(/[\s,.!?;:'"`~()[\]{}，。！？；：、～…（）【】「」]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return false;
  return !CONTINUATION_MESSAGE_RE.test(normalized);
}

/**
 * 判断既有压缩摘要是否已经覆盖了指定用户任务消息。
 * @param {string} summaryText
 * @param {any} msg
 * @returns {boolean}
 */
function summaryContainsGoal(summaryText, msg) {
  if (!summaryText) return false;
  const normSummary = normalizeWhitespace(summaryText);
  const normGoal = normalizeWhitespace(stripOriginalGoalPrefix(contentToString(msg?.content)));
  if (!normSummary || !normGoal) return false;
  if (normGoal.length <= 160) {
    return normSummary.includes(normGoal);
  }
  return normSummary.includes(normGoal.slice(0, 120));
}

/**
 * 安全克隆并按长度预算裁剪保留的用户任务消息，避免巨型 prompt 撑爆上下文。
 * @param {Record<string, any>} msg
 * @param {number} maxChars
 * @param {{ labelOriginal?: boolean }} [options]
 * @returns {Record<string, any>}
 */
function formatPreservedUserMessage(msg, maxChars, { labelOriginal = false } = {}) {
  const limit = Math.max(32, Math.floor(maxChars));

  if (typeof msg.content === 'string') {
    const prefix = labelOriginal && !msg.content.startsWith(ORIGINAL_GOAL_PREFIX)
      ? ORIGINAL_GOAL_PREFIX
      : '';
    if (prefix.length + msg.content.length <= limit) {
      return prefix ? { ...msg, content: `${prefix}${msg.content}` } : msg;
    }
    const bodyBudget = Math.max(1, limit - prefix.length - 1);
    return {
      ...msg,
      content: `${prefix}${msg.content.slice(0, bodyBudget).trimEnd()}…`
    };
  }

  if (Array.isArray(msg.content)) {
    const totalTextLen = msg.content.reduce((sum, part) => {
      if (typeof part === 'string') return sum + part.length;
      if (part && typeof part === 'object' && typeof part.text === 'string') return sum + part.text.length;
      return sum;
    }, 0);
    const firstText = msg.content.find(
      (part) => typeof part === 'string' || (part && typeof part === 'object' && typeof part.text === 'string')
    );
    const firstTextValue = typeof firstText === 'string' ? firstText : (firstText?.text ?? '');
    const needsPrefix = labelOriginal && !firstTextValue.startsWith(ORIGINAL_GOAL_PREFIX);
    const prefixLen = needsPrefix ? ORIGINAL_GOAL_PREFIX.length : 0;
    if (!needsPrefix && totalTextLen <= limit) {
      return msg;
    }
    let remaining = Math.max(1, limit - prefixLen);
    let prefixApplied = !needsPrefix;
    const nextParts = [];
    if (needsPrefix && firstText === undefined) {
      nextParts.push({ type: 'text', text: ORIGINAL_GOAL_PREFIX.trimEnd() });
      prefixApplied = true;
    }
    for (const part of msg.content) {
      if (typeof part === 'string') {
        const prefix = !prefixApplied ? ORIGINAL_GOAL_PREFIX : '';
        prefixApplied = true;
        if (remaining <= 0) continue;
        const body = part.length <= remaining ? part : `${part.slice(0, Math.max(1, remaining - 1)).trimEnd()}…`;
        remaining -= part.length;
        nextParts.push(`${prefix}${body}`);
      } else if (part && typeof part === 'object' && typeof part.text === 'string') {
        const prefix = !prefixApplied ? ORIGINAL_GOAL_PREFIX : '';
        prefixApplied = true;
        if (remaining <= 0) continue;
        const body = part.text.length <= remaining
          ? part.text
          : `${part.text.slice(0, Math.max(1, remaining - 1)).trimEnd()}…`;
        remaining -= part.text.length;
        nextParts.push({ ...part, text: `${prefix}${body}` });
      } else {
        nextParts.push(part);
      }
    }
    return { ...msg, content: nextParts };
  }

  const raw = contentToString(msg.content);
  const prefix = labelOriginal && !raw.startsWith(ORIGINAL_GOAL_PREFIX)
    ? ORIGINAL_GOAL_PREFIX
    : '';
  if (prefix.length + raw.length <= limit) {
    return { ...msg, content: `${prefix}${raw}` };
  }
  const bodyBudget = Math.max(1, limit - prefix.length - 1);
  return {
    ...msg,
    content: `${prefix}${raw.slice(0, bodyBudget).trimEnd()}…`
  };
}

/**
 * 创建一个只在干净轮次边界裁剪的上下文转换器，确保 assistant.toolCalls 与其 toolResult 永远不被拆散。
 * @param {Object} [opts]
 * @param {number} [opts.maxMessages]
 * @param {number} [opts.keepRecent]
 * @returns {(messages: Array<import('../ai/types.js').AgentMessage>, signal?: AbortSignal) => Array<import('../ai/types.js').AgentMessage>}
 */
export function createCompactingTransform({
  maxMessages = 40,
  keepRecent = 20,
  maxTokens = 0,
  keepTokens = 0,
  stickyCut = false
} = {}) {
  const maxLimit = Math.max(1, Number(maxMessages) || 40);
  const keepLimit = Math.max(1, Math.min(Number(keepRecent) || 20, maxLimit));
  const tokenLimit = Math.max(0, Math.floor(Number(maxTokens) || 0));
  const keepTokenLimit = tokenLimit > 0
    ? Math.min(tokenLimit, Math.max(1, Math.floor(Number(keepTokens) || Math.floor(tokenLimit * 0.5))))
    : 0;
  /** @type {any | null} */
  let frozenCutMsg = null;

  return (messages, _signal) => {
    if (!Array.isArray(messages) || messages.length === 0) return [];
    const cleaned = sanitizeToolPairs(messages);
    let cutIndex = -1;
    let exceedsMessages = cleaned.length > maxLimit;
    let exceedsTokens = false;

    if (stickyCut && frozenCutMsg !== null) {
      const frozenIdx = cleaned.indexOf(frozenCutMsg);
      if (frozenIdx > 0 && !isToolResultMessage(cleaned[frozenIdx])) {
        const keptSlice = cleaned.slice(frozenIdx);
        const keptWithinMessages = keptSlice.length <= maxLimit;
        const keptTokens = tokenLimit > 0 ? estimateTokens(keptSlice) : 0;
        const keptWithinTokens = tokenLimit <= 0 || keptTokens <= tokenLimit;
        if (keptWithinMessages && keptWithinTokens) {
          cutIndex = frozenIdx;
          exceedsMessages = true;
          exceedsTokens = tokenLimit > 0 && estimateTokens(cleaned) > tokenLimit;
        } else {
          frozenCutMsg = null;
        }
      } else {
        frozenCutMsg = null;
      }
    }

    if (cutIndex < 0) {
      exceedsMessages = cleaned.length > maxLimit;
      const currentTokens = tokenLimit > 0 ? estimateTokens(cleaned) : 0;
      exceedsTokens = tokenLimit > 0 && currentTokens > tokenLimit;

      if (!exceedsMessages && !exceedsTokens) {
        return cleaned;
      }

      cutIndex = exceedsMessages
        ? Math.max(0, cleaned.length - keepLimit)
        : Math.max(0, cleaned.length - 1);

      if (exceedsTokens && keepTokenLimit > 0) {
        // Walk backward accumulating tokens until keepTokenLimit is reached (keep at least 2 recent messages).
        let acc = 0;
        let tokenCut = cleaned.length;
        for (let i = cleaned.length - 1; i >= 0; i -= 1) {
          const msgTokens = estimateTokens([cleaned[i]]);
          if (cleaned.length - tokenCut >= 2 && acc + msgTokens > keepTokenLimit) {
            break;
          }
          acc += msgTokens;
          tokenCut = i;
        }
        cutIndex = exceedsMessages ? Math.max(cutIndex, tokenCut) : tokenCut;
      }

      // 如果切点落在 toolResult 上，向前移动到所属的 assistant.toolCalls 消息。
      while (cutIndex > 0 && isToolResultMessage(cleaned[cutIndex])) {
        cutIndex -= 1;
      }

      if (stickyCut && cutIndex > 0) {
        frozenCutMsg = cleaned[cutIndex];
      }
    }

    if (cutIndex === 0) {
      return cleaned;
    }

    // 尽量保留已有的系统消息、最新一条压缩摘要以及活跃的实质性用户任务提示，避免丢掉历史总结或 Turn 1 目标。
    /** @type {Array<any>} */
    const preservedPrefix = [];
    /** @type {any} */
    let latestCompaction = null;
    /** @type {Array<any>} */
    const droppedSubstantiveUsers = [];
    for (let i = 0; i < cutIndex; i += 1) {
      const msg = cleaned[i];
      if (msg.role === 'system') {
        preservedPrefix.push(msg);
      } else if (msg.role === 'compactionSummary') {
        latestCompaction = msg;
      } else if (isSubstantiveUserMessage(msg)) {
        droppedSubstantiveUsers.push(msg);
      }
    }
    if (latestCompaction) {
      preservedPrefix.push(latestCompaction);
    }

    const tail = cleaned.slice(cutIndex);
    const tailHasUser = tail.some((msg) => msg?.role === 'user');
    const tailHasSubstantiveUser = tail.some((msg) => isSubstantiveUserMessage(msg));

    if (droppedSubstantiveUsers.length > 0) {
      const maxPreservedChars = exceedsTokens && tokenLimit > 0
        ? Math.min(MAX_PRESERVED_USER_CHARS, Math.max(200, keepTokenLimit * 2))
        : MAX_PRESERVED_USER_CHARS;
      const latestCompactionSummary = latestCompaction ? String(latestCompaction.summary ?? '') : '';

      /** @type {Array<{ msg: any, labelOriginal: boolean }>} */
      const toPreserve = [];

      if (!latestCompaction) {
        const firstUser = droppedSubstantiveUsers[0];
        const lastUser = droppedSubstantiveUsers[droppedSubstantiveUsers.length - 1];
        const firstKey = normalizeWhitespace(stripOriginalGoalPrefix(contentToString(firstUser.content)));
        const lastKey = normalizeWhitespace(stripOriginalGoalPrefix(contentToString(lastUser.content)));

        if (!tailHasSubstantiveUser) {
          if (firstUser !== lastUser && firstKey && firstKey !== lastKey) {
            toPreserve.push({ msg: firstUser, labelOriginal: true });
          }
          toPreserve.push({ msg: lastUser, labelOriginal: false });
        } else if (!exceedsTokens) {
          const tailSubstantiveKeys = new Set(
            tail
              .filter((msg) => isSubstantiveUserMessage(msg))
              .map((msg) => normalizeWhitespace(stripOriginalGoalPrefix(contentToString(msg.content))))
              .filter(Boolean)
          );
          if (firstKey && !tailSubstantiveKeys.has(firstKey) && firstKey.length <= maxPreservedChars) {
            toPreserve.push({ msg: firstUser, labelOriginal: true });
          }
        }
      } else if (!tailHasSubstantiveUser && tailHasUser) {
        const uncovered = droppedSubstantiveUsers.filter(
          (msg) => !summaryContainsGoal(latestCompactionSummary, msg)
        );
        if (uncovered.length > 0) {
          const firstUser = uncovered[0];
          const lastUser = uncovered[uncovered.length - 1];
          const firstKey = normalizeWhitespace(stripOriginalGoalPrefix(contentToString(firstUser.content)));
          const lastKey = normalizeWhitespace(stripOriginalGoalPrefix(contentToString(lastUser.content)));
          if (firstUser !== lastUser && firstKey && firstKey !== lastKey) {
            toPreserve.push({ msg: firstUser, labelOriginal: true });
          }
          toPreserve.push({ msg: lastUser, labelOriginal: false });
        }
      }

      for (const { msg, labelOriginal } of toPreserve) {
        preservedPrefix.push(formatPreservedUserMessage(msg, maxPreservedChars, { labelOriginal }));
      }
    }

    return sanitizeToolPairs([...preservedPrefix, ...tail]);
  };
}

/**
 * 计算文本的加权字符单位（ASCII 计 1 单位 ≈ 0.25 token，CJK/非 ASCII 计 3 单位 ≈ 0.75 token）。
 * @param {string} text
 * @returns {number}
 */
function countWeightedChars(text) {
  let units = 0;
  for (let i = 0; i < text.length; i += 1) {
    units += text.charCodeAt(i) > 0x7f ? 3 : 1;
  }
  return units;
}

/**
 * 轻量字符级 token 估算器（ASCII 约 4 字符 ≈ 1 token，CJK/非 ASCII 约 0.75 token/字符，每条消息附带少量结构开销）。
 * @param {Array<import('../ai/types.js').AgentMessage | Record<string, any>>} messages
 * @returns {number}
 */
export function estimateTokens(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;

  let totalChars = 0;
  let overhead = 0;

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    overhead += 4;

    if (typeof msg.content === 'string') {
      totalChars += countWeightedChars(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (typeof part === 'string') {
          totalChars += countWeightedChars(part);
        } else if (part && typeof part === 'object') {
          if (part.type === 'image_url') {
            overhead += IMAGE_TOKEN_ESTIMATE;
          } else if (part.type === 'text' && typeof part.text === 'string') {
            totalChars += countWeightedChars(part.text);
          } else {
            totalChars += countWeightedChars(JSON.stringify(part));
          }
        }
      }
    } else if (msg.content !== undefined && msg.content !== null) {
      totalChars += countWeightedChars(contentToString(msg.content));
    }

    if (Array.isArray(msg.attachments)) {
      for (const att of msg.attachments) {
        if (!att || typeof att !== 'object') continue;
        if (att.kind === 'image') {
          overhead += IMAGE_TOKEN_ESTIMATE;
        } else {
          if (typeof att.name === 'string') totalChars += countWeightedChars(att.name);
          if (typeof att.textContent === 'string') totalChars += countWeightedChars(att.textContent);
        }
      }
    }

    if (typeof msg.summary === 'string') {
      totalChars += countWeightedChars(msg.summary);
    }

    const calls = Array.isArray(msg.toolCalls)
      ? msg.toolCalls
      : (Array.isArray(msg.tool_calls) ? msg.tool_calls : []);
    for (const call of calls) {
      const name = call?.name ?? call?.function?.name ?? '';
      const args = call?.arguments ?? call?.function?.arguments ?? '';
      totalChars += countWeightedChars(String(name));
      totalChars += countWeightedChars(typeof args === 'string' ? args : JSON.stringify(args ?? {}));
    }
  }

  return Math.ceil(totalChars / 4) + overhead;
}
