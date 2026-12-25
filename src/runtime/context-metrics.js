// Layer 3 helper: compaction slicing, message formatting, token estimation, and context breakdown math.
import { estimateTokens } from '../core/context.js';
import { stripInlineDataForStorage } from './uploads.js';

export const MEMORY_BLOCK_STRIP_RE = /\n*<long_term_memory>\nSaved cross-session facts and user preferences\.[\s\S]*?<\/long_term_memory>\n*/g;
export const CONTEXT_FILES_SECTION_RE = /\n*## Project Instructions \(AGENTS\.md\)\n[\s\S]*$/;
export const MAX_HISTORY_TOOL_RESULT_CHARS = 16 * 1024;

/**
 * Resolve a non-zero token cap for `createCompactingTransform`, falling back to
 * 78% of the active model's context window when `compactTokenThreshold` is 0/unset.
 * @param {number | null | undefined} contextWindowTokens
 * @param {number | null | undefined} compactTokenThreshold
 * @returns {number}
 */
export function resolveCompactMaxTokens(contextWindowTokens, compactTokenThreshold) {
  const ctxWindow = Math.max(1, Math.floor(Number(contextWindowTokens) || 128000));
  const rawThreshold = Number(compactTokenThreshold) || 0;
  if (rawThreshold > 0) {
    return Math.min(Math.floor(rawThreshold), ctxWindow);
  }
  return Math.max(1, Math.floor(ctxWindow * 0.78));
}

/**
 * Convert an assistant/user/tool content value to a displayable string or pass through.
 * @param {any} content
 * @returns {string}
 */
export function toText(content) {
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
 * Compute prompt cache hit rate percentage (0..100, 1 decimal) when token counts are available.
 * @param {number | null | undefined} promptTokens
 * @param {number | null | undefined} cachedTokens
 * @param {number | null | undefined} cacheReadTokens
 * @returns {number | null}
 */
export function computeCacheRate(promptTokens, cachedTokens, cacheReadTokens) {
  const read = cachedTokens ?? cacheReadTokens ?? null;
  if (typeof promptTokens !== 'number' || promptTokens <= 0 || read === null || read === undefined) {
    return null;
  }
  const numRead = Number(read);
  if (!Number.isFinite(numRead) || numRead < 0) return null;
  return Math.min(100, Number(((numRead / promptTokens) * 100).toFixed(1)));
}

/**
 * Cap a tool result preview string so `/api/history` payloads stay snappy.
 * @param {any} value
 * @param {number} [maxChars]
 * @returns {string}
 */
export function capToolResultPreview(value, maxChars = MAX_HISTORY_TOOL_RESULT_CHARS) {
  const text = toText(value);
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…[已截断，共 ${text.length} 字符]`;
}

/**
 * Determine whether a message should be persisted into the SessionTree.
 * Skips empty aborted/errored assistant shells so tree context stays clean.
 * @param {any} msg
 * @returns {boolean}
 */
export function shouldPersistMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.role === 'user' || msg.role === 'toolResult') return true;
  if (msg.role === 'assistant') {
    const hasToolCalls = Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0;
    const hasContent = Boolean(msg.content && String(msg.content).length > 0);
    if ((msg.stopReason === 'aborted' || msg.stopReason === 'error') && !hasContent && !hasToolCalls) {
      return false;
    }
    return true;
  }
  return false;
}

export function isAssistantEntryWithToolCalls(entry) {
  return (
    entry?.type === 'message' &&
    entry.message?.role === 'assistant' &&
    Array.isArray(entry.message.toolCalls) &&
    entry.message.toolCalls.length > 0
  );
}

/**
 * Mirror `SessionTree.compact` cut-boundary selection so LLM summarization runs on the exact
 * dropped message slice without splitting assistant tool calls from their tool results.
 * @param {import('./session-tree.js').SessionTree} tree
 * @param {number} [keepRecent]
 * @returns {{ hasSafeCut: boolean, droppedMessages: Array<Record<string, any>>, previousSummary: string }}
 */
export function computeCompactionSlice(tree, keepRecent = 8) {
  const branch = tree.getBranch();
  if (!branch.length) {
    return { hasSafeCut: false, droppedMessages: [], previousSummary: '' };
  }

  let windowStart = 0;
  let lastCompactionIdx = -1;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    if (branch[i].type === 'compaction') {
      lastCompactionIdx = i;
      break;
    }
  }
  const previousSummary = lastCompactionIdx >= 0
    ? String(branch[lastCompactionIdx].summary ?? '').trim()
    : '';
  if (lastCompactionIdx >= 0) {
    const keptId = branch[lastCompactionIdx].firstKeptEntryId;
    const keptIdx = keptId ? branch.findIndex((entry) => entry.id === keptId) : -1;
    windowStart = keptIdx >= 0 && keptIdx <= lastCompactionIdx ? keptIdx : lastCompactionIdx + 1;
  }

  const msgEntries = [];
  for (let i = windowStart; i < branch.length; i += 1) {
    if (branch[i].type === 'message') {
      msgEntries.push(branch[i]);
    }
  }

  if (msgEntries.length <= keepRecent) {
    return { hasSafeCut: false, droppedMessages: [], previousSummary };
  }

  let cutIdx = Math.max(1, msgEntries.length - Math.max(1, keepRecent));
  while (cutIdx > 0 && msgEntries[cutIdx]?.message?.role === 'toolResult') {
    cutIdx -= 1;
  }
  while (cutIdx > 0 && isAssistantEntryWithToolCalls(msgEntries[cutIdx - 1])) {
    cutIdx -= 1;
    while (cutIdx > 0 && msgEntries[cutIdx]?.message?.role === 'toolResult') {
      cutIdx -= 1;
    }
  }

  if (cutIdx <= 0) {
    let forwardIdx = Math.max(1, msgEntries.length - Math.max(1, keepRecent));
    while (
      forwardIdx < msgEntries.length &&
      (msgEntries[forwardIdx]?.message?.role === 'toolResult' ||
        isAssistantEntryWithToolCalls(msgEntries[forwardIdx - 1]))
    ) {
      forwardIdx += 1;
    }
    cutIdx = forwardIdx < msgEntries.length ? forwardIdx : 0;
  }

  if (cutIdx <= 0) {
    return { hasSafeCut: false, droppedMessages: [], previousSummary };
  }

  return {
    hasSafeCut: true,
    droppedMessages: msgEntries.slice(0, cutIdx).map((e) => e.message).filter(Boolean),
    previousSummary
  };
}

export function estimateTextTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  return Math.max(0, estimateTokens([{ role: 'user', content: s }]) - 4);
}

export function estimateToolSchemaTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  let total = 0;
  for (const tool of tools) {
    if (!tool) continue;
    const schema = {
      type: 'function',
      function: {
        name: tool.name || '',
        description: tool.description || '',
        parameters: tool.parameters || { type: 'object', properties: {} }
      }
    };
    total += estimateTextTokens(JSON.stringify(schema));
  }
  return total;
}

/**
 * Format display history entries along the active branch of a SessionTree.
 * @param {import('./session-tree.js').SessionTree} tree
 */
export function formatSessionHistoryEntries(tree) {
  const branch = tree.getBranch();
  /** @type {Map<string, any>} */
  const toolResultsByCallId = new Map();
  for (const entry of branch) {
    if (entry.type === 'message' && entry.message?.role === 'toolResult') {
      const tr = entry.message;
      const callId = String(tr.toolCallId ?? tr.tool_call_id ?? '');
      if (callId) toolResultsByCallId.set(callId, tr);
    }
  }

  /** @type {Array<{ role: string, content: string, entryId: string, parentId: string | null, toolNames?: string[], tools?: Array<{ toolCallId: string, toolName: string, args: any, result: string | null, isError: boolean, durationMs?: number }>, isError?: boolean, timestamp?: number }>} */
  const history = [];

  for (const entry of branch) {
    if (entry.type === 'label') continue;

    if (entry.type === 'compaction') {
      history.push({
        role: 'compactionSummary',
        content: String(entry.summary ?? ''),
        entryId: entry.id,
        parentId: entry.parentId ?? null,
        timestamp: entry.timestamp
      });
      continue;
    }

    if (entry.type === 'branch_summary') {
      history.push({
        role: 'branch_summary',
        content: String(entry.summary ?? ''),
        entryId: entry.id,
        parentId: entry.parentId ?? null,
        timestamp: entry.timestamp
      });
      continue;
    }

    if (entry.type === 'message' && entry.message) {
      const msg = entry.message;
      if (msg.role === 'user') {
        /** @type {any} */
        const item = {
          role: 'user',
          content: toText(msg.content),
          entryId: entry.id,
          parentId: entry.parentId ?? null,
          timestamp: entry.timestamp
        };
        if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
          item.attachments = stripInlineDataForStorage(msg.attachments);
        }
        history.push(item);
      } else if (msg.role === 'assistant') {
        const rawCalls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
        const toolNames = rawCalls.map((call) => call?.name).filter(Boolean);
        const tools = rawCalls.map((call) => {
          const toolCallId = String(call?.id ?? '');
          const toolName = String(call?.name ?? call?.function?.name ?? 'tool');
          const args = call?.arguments ?? call?.function?.arguments ?? {};
          const matched = toolCallId ? toolResultsByCallId.get(toolCallId) : null;
          /** @type {any} */
          const toolItem = {
            toolCallId,
            toolName,
            args,
            result: matched ? capToolResultPreview(matched.content) : null,
            isError: Boolean(matched?.isError)
          };
          const durationMs = matched?.details?.durationMs ?? matched?.durationMs;
          if (typeof durationMs === 'number' && Number.isFinite(durationMs)) {
            toolItem.durationMs = Math.round(durationMs);
          }
          if (matched?.details?.subagentId) {
            toolItem.details = {
              subagentId: String(matched.details.subagentId),
              ...(matched.details.status ? { status: String(matched.details.status) } : {}),
              ...(typeof matched.details.toolCount === 'number' ? { toolCount: matched.details.toolCount } : {}),
              ...(typeof matched.details.durationMs === 'number' ? { durationMs: Math.round(matched.details.durationMs) } : {}),
              ...(typeof matched.details.summary === 'string' ? { summary: matched.details.summary } : {}),
              ...(typeof matched.details.role === 'string' ? { role: matched.details.role } : {})
            };
          }
          return toolItem;
        });
        /** @type {any} */
        const item = {
          role: 'assistant',
          content: toText(msg.content),
          entryId: entry.id,
          parentId: entry.parentId ?? null,
          timestamp: entry.timestamp
        };
        if (toolNames.length > 0) item.toolNames = toolNames;
        if (tools.length > 0) item.tools = tools;
        if (typeof msg.thinking === 'string' && msg.thinking.length > 0) item.thinking = msg.thinking;
        if (msg.usage !== undefined && msg.usage !== null) item.usage = msg.usage;
        if (msg.metrics !== undefined && msg.metrics !== null) item.metrics = msg.metrics;
        if (typeof msg.cacheHit === 'boolean') item.cacheHit = msg.cacheHit;
        history.push(item);
      } else if (msg.role === 'toolResult') {
        /** @type {any} */
        const item = {
          role: 'toolResult',
          content: toText(msg.content),
          entryId: entry.id,
          parentId: entry.parentId ?? null,
          isError: Boolean(msg.isError),
          timestamp: entry.timestamp
        };
        if (msg.toolName) item.toolNames = [msg.toolName];
        history.push(item);
      } else if (msg.role === 'compactionSummary') {
        history.push({
          role: 'compactionSummary',
          content: String(msg.summary ?? ''),
          entryId: entry.id,
          parentId: entry.parentId ?? null,
          timestamp: entry.timestamp
        });
      } else if (msg.role === 'custom' && msg.display !== false) {
        history.push({
          role: 'custom',
          content: toText(msg.content),
          entryId: entry.id,
          parentId: entry.parentId ?? null,
          timestamp: entry.timestamp
        });
      }
    }
  }

  return history;
}

/**
 * Pure token breakdown calculation for a session's active context window.
 * @param {Object} params
 * @param {string} params.sessionId
 * @param {import('./session-tree.js').SessionTree} params.tree
 * @param {number} params.contextWindowTokens
 * @param {string} params.rawPrompt
 * @param {string} params.memoryBlockText
 * @param {string} params.contextFilesText
 * @param {Array<any>} params.activeToolsList
 * @param {Array<any>} params.deferredToolsList
 */
export function calculateContextBreakdown({
  sessionId,
  tree,
  contextWindowTokens,
  rawPrompt,
  memoryBlockText,
  contextFilesText,
  activeToolsList,
  deferredToolsList
}) {
  // Strip embedded contextFiles and longTermMemory blocks from systemPrompt to avoid double-counting
  const strippedPrompt = String(rawPrompt || '')
    .replace(MEMORY_BLOCK_STRIP_RE, '\n\n')
    .replace(CONTEXT_FILES_SECTION_RE, '')
    .trim();

  const systemPromptTokens = estimateTextTokens(strippedPrompt);
  const contextFilesTokens = estimateTextTokens(contextFilesText);
  const longTermMemoryTokens = estimateTextTokens(memoryBlockText);

  const activeToolsTokens = estimateToolSchemaTokens(activeToolsList);
  const deferredSavedTokens = estimateToolSchemaTokens(deferredToolsList);
  const deferredToolNames = deferredToolsList.map((t) => t.name);

  // Conversation, toolResults, and compaction messages from active context
  const { messages } = tree.buildContext();
  const conversationMsgs = [];
  const toolResultMsgs = [];
  const compactionMsgs = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'toolResult' || msg.role === 'tool') {
      toolResultMsgs.push(msg);
    } else if (msg.role === 'compactionSummary') {
      compactionMsgs.push(msg);
    } else {
      conversationMsgs.push(msg);
    }
  }

  const conversationTokens = estimateTokens(conversationMsgs);
  const toolResultsTokens = estimateTokens(toolResultMsgs);
  const compactionTokens = estimateTokens(compactionMsgs);

  // Extract last actual prompt/context token counts from the most recent assistant message
  let lastPromptTokens = null;
  let contextTokens = null;
  const branch = tree.getBranch();
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type !== 'message' || entry.message?.role !== 'assistant') continue;
    const m = entry.message;
    const lp = m.metrics?.lastPromptTokens ?? m.usage?.promptTokens ?? m.metrics?.promptTokens ?? null;
    const ct = m.metrics?.contextTokens ?? m.usage?.totalTokens ?? m.metrics?.totalTokens ?? null;
    if (lp !== null || ct !== null) {
      lastPromptTokens = typeof lp === 'number' ? lp : null;
      contextTokens = typeof ct === 'number' ? ct : null;
      break;
    }
  }

  const rawSegments = [
    { key: 'systemPrompt', label: 'System Prompt', tokens: systemPromptTokens },
    { key: 'contextFiles', label: 'Context Files (AGENTS.md)', tokens: contextFilesTokens },
    { key: 'longTermMemory', label: 'Long-Term Memory', tokens: longTermMemoryTokens },
    { key: 'activeTools', label: 'Active Tools', tokens: activeToolsTokens },
    { key: 'conversation', label: 'Conversation', tokens: conversationTokens },
    { key: 'toolResults', label: 'Tool Results', tokens: toolResultsTokens },
    { key: 'compaction', label: 'Compaction Summary', tokens: compactionTokens }
  ];

  const totalEstimatedTokens = rawSegments.reduce((sum, seg) => sum + seg.tokens, 0);
  const pctDenominator = contextWindowTokens > 0
    ? contextWindowTokens
    : (totalEstimatedTokens > 0 ? totalEstimatedTokens : 1);

  const segments = rawSegments.map((seg) => ({
    key: seg.key,
    label: seg.label,
    tokens: seg.tokens,
    pct: Math.min(100, Number(((seg.tokens / pctDenominator) * 100).toFixed(1)))
  }));

  return {
    sessionId,
    contextWindowTokens,
    lastPromptTokens,
    contextTokens,
    totalEstimatedTokens,
    deferredSavedTokens,
    activeToolCount: activeToolsList.length,
    deferredToolCount: deferredToolsList.length,
    deferredToolNames,
    segments
  };
}
