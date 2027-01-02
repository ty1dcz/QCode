// Layer 3 helper: compaction slicing, message formatting, token estimation, and context breakdown math.
import { estimateTokens } from '../core/context.js';
import {
  buildContextFromBranch,
  computeEffectivePrunedEntryIds,
  formatStubbedToolOutput,
  measureMessageContentLength,
  replayContextPruneState,
  resolveActiveBranchWindow
} from './session-tree.js';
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
 * Truncate text into a clean single-line preview.
 * @param {any} value
 * @param {number} [maxLen]
 * @returns {string}
 */
function buildSingleLinePreview(value, maxLen = 120) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/**
 * Normalize a prune state object (accepting Sets or string arrays).
 * @param {any} raw
 * @returns {{ prunedEntryIds: Set<string>, stubbedToolCallIds: Set<string> }}
 */
function normalizeMetricsPruneState(raw) {
  if (!raw || typeof raw !== 'object') {
    return { prunedEntryIds: new Set(), stubbedToolCallIds: new Set() };
  }
  const toSet = (val) => {
    const iterable = val instanceof Set ? Array.from(val) : (Array.isArray(val) ? val : []);
    const out = new Set();
    for (const item of iterable) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (trimmed) out.add(trimmed);
    }
    return out;
  };
  return {
    prunedEntryIds: toSet(raw.prunedEntryIds),
    stubbedToolCallIds: toSet(raw.stubbedToolCallIds)
  };
}

/**
 * Extract tool calls from an assistant message (canonical or legacy wire shape).
 * @param {any} msg
 * @returns {Array<any>}
 */
function extractAssistantToolCalls(msg) {
  if (!msg || msg.role !== 'assistant') return [];
  if (Array.isArray(msg.toolCalls)) return msg.toolCalls;
  if (Array.isArray(msg.tool_calls)) return msg.tool_calls;
  return [];
}

/**
 * Extract the trimmed toolCallId from a toolResult/tool message.
 * @param {any} msg
 * @returns {string}
 */
function extractToolResultCallId(msg) {
  if (!msg) return '';
  const raw = msg.toolCallId ?? msg.tool_call_id ?? '';
  return typeof raw === 'string' ? raw.trim() : String(raw).trim();
}

/**
 * Format a compact label for a tool_cluster turn block.
 * @param {string[]} toolNames
 * @param {number} callCount
 * @returns {string}
 */
function buildToolClusterLabel(toolNames, callCount) {
  if (toolNames.length === 0) {
    return callCount > 1 ? `Tools (${callCount})` : 'Tools';
  }
  if (toolNames.length === 1) {
    return callCount > 1 ? `Tools: ${toolNames[0]} ×${callCount}` : `Tool: ${toolNames[0]}`;
  }
  if (toolNames.length <= 3) {
    return `Tools: ${toolNames.join(', ')}`;
  }
  return `Tools: ${toolNames.slice(0, 2).join(', ')} +${toolNames.length - 2}`;
}

/**
 * Build a readable single-line preview for a tool_cluster turn block.
 * @param {any} assistantMsg
 * @param {Array<any>} calls
 * @param {Array<any>} matchedResults
 * @returns {string}
 */
function buildToolClusterPreview(assistantMsg, calls, matchedResults) {
  const assistantText = buildSingleLinePreview(toText(assistantMsg?.content), 80);
  if (assistantText) return assistantText;

  const callSummaries = [];
  for (const call of calls.slice(0, 3)) {
    const name = String(call?.name ?? call?.function?.name ?? 'tool').trim() || 'tool';
    const rawArgs = call?.arguments ?? call?.function?.arguments;
    const argText = typeof rawArgs === 'string'
      ? rawArgs
      : (rawArgs && typeof rawArgs === 'object' ? JSON.stringify(rawArgs) : '');
    const shortArg = buildSingleLinePreview(argText, 36);
    callSummaries.push(shortArg && shortArg !== '{}' ? `${name}(${shortArg})` : `${name}()`);
  }
  if (calls.length > 3) {
    callSummaries.push(`+${calls.length - 3} more`);
  }
  let preview = callSummaries.join(', ');
  if (matchedResults.length === 1) {
    const resPreview = buildSingleLinePreview(toText(matchedResults[0]?.message?.content), 48);
    if (resPreview) {
      preview = preview ? `${preview} → ${resPreview}` : resPreview;
    }
  } else if (matchedResults.length > 1) {
    preview = preview ? `${preview} (${matchedResults.length} results)` : `${matchedResults.length} tool results`;
  }
  return buildSingleLinePreview(preview, 120);
}

/**
 * Build granular turnBlocks (user, assistant, and atomic tool_cluster blocks) from active
 * post-compaction branch entries, including pruned blocks with `estimatedTokens: 0` and
 * `originalTokens` preserved so UIs can visualize and restore them.
 * @param {Array<any>} activeEntries
 * @param {{ prunedEntryIds: Set<string>, stubbedToolCallIds: Set<string> }} pruneState
 * @returns {{ turnBlocks: Array<{
 *   id: string,
 *   kind: 'user' | 'assistant' | 'tool_cluster',
 *   label: string,
 *   preview: string,
 *   estimatedTokens: number,
 *   originalTokens: number,
 *   entryIds: string[],
 *   toolCallIds: string[],
 *   toolNames: string[],
 *   pruned: boolean,
 *   stubbed: boolean,
 *   index: number
 * }>, prunedCount: number, stubbedCount: number }}
 */
function buildTurnBlocks(activeEntries, pruneState) {
  const safeEntries = Array.isArray(activeEntries) ? activeEntries : [];
  const { effectivePrunedEntryIds } = computeEffectivePrunedEntryIds(
    safeEntries,
    pruneState.prunedEntryIds
  );

  // Pair every assistant(toolCalls) entry with its matching toolResult entries.
  /** @type {Map<string, Array<any>>} */
  const resultsByAssistantId = new Map();
  /** @type {Map<string, string>} */
  const callIdToAssistantId = new Map();

  for (const entry of safeEntries) {
    if (!entry || entry.type !== 'message' || !entry.message) continue;
    const msg = entry.message;
    if (msg.role === 'assistant') {
      const calls = extractAssistantToolCalls(msg);
      if (calls.length > 0) {
        resultsByAssistantId.set(entry.id, []);
        for (const call of calls) {
          const cid = typeof call?.id === 'string' ? call.id.trim() : String(call?.id ?? '').trim();
          if (cid) callIdToAssistantId.set(cid, entry.id);
        }
      }
    } else if (msg.role === 'toolResult' || msg.role === 'tool') {
      const cid = extractToolResultCallId(msg);
      const ownerId = cid ? callIdToAssistantId.get(cid) : undefined;
      if (ownerId && resultsByAssistantId.has(ownerId)) {
        resultsByAssistantId.get(ownerId).push(entry);
      }
    }
  }

  /** @type {Array<any>} */
  const turnBlocks = [];
  let userSeq = 0;
  let assistantSeq = 0;
  let prunedCount = 0;
  /** @type {Set<string>} */
  const activeStubbedToolCallIds = new Set();

  for (const entry of safeEntries) {
    if (!entry || entry.type !== 'message' || !entry.message) continue;
    const msg = entry.message;

    if (msg.role === 'user') {
      userSeq += 1;
      const entryId = String(entry.id ?? `user_${userSeq}`);
      const originalTokens = estimateTokens([msg]);
      const pruned = effectivePrunedEntryIds.has(entryId);
      let preview = buildSingleLinePreview(toText(msg.content), 120);
      if (!preview && Array.isArray(msg.attachments) && msg.attachments.length > 0) {
        const names = msg.attachments.map((a) => a?.name || a?.kind || 'file').filter(Boolean);
        preview = buildSingleLinePreview(`[Attachments: ${names.join(', ')}]`, 120);
      }
      if (pruned) prunedCount += 1;
      turnBlocks.push({
        id: entryId,
        kind: 'user',
        label: `User #${userSeq}`,
        preview,
        estimatedTokens: pruned ? 0 : originalTokens,
        originalTokens,
        entryIds: [entryId],
        toolCallIds: [],
        toolNames: [],
        pruned,
        stubbed: false,
        index: turnBlocks.length
      });
      continue;
    }

    if (msg.role === 'assistant') {
      const calls = extractAssistantToolCalls(msg);
      const entryId = String(entry.id ?? `assistant_${turnBlocks.length}`);

      if (calls.length > 0) {
        const matchedResults = resultsByAssistantId.get(entry.id) || [];
        const entryIds = [entryId, ...matchedResults.map((r) => String(r.id))];

        /** @type {string[]} */
        const toolCallIds = [];
        const seenCallIds = new Set();
        /** @type {string[]} */
        const toolNames = [];
        const seenToolNames = new Set();

        for (const call of calls) {
          const cid = typeof call?.id === 'string' ? call.id.trim() : String(call?.id ?? '').trim();
          if (cid && !seenCallIds.has(cid)) {
            seenCallIds.add(cid);
            toolCallIds.push(cid);
          }
          const name = String(call?.name ?? call?.function?.name ?? '').trim();
          if (name && !seenToolNames.has(name)) {
            seenToolNames.add(name);
            toolNames.push(name);
          }
        }
        for (const resEntry of matchedResults) {
          const rName = String(resEntry?.message?.toolName ?? resEntry?.message?.name ?? '').trim();
          if (rName && !seenToolNames.has(rName)) {
            seenToolNames.add(rName);
            toolNames.push(rName);
          }
        }

        const pruned = entryIds.some((eid) => effectivePrunedEntryIds.has(eid));
        const stubbed = toolCallIds.some((cid) => pruneState.stubbedToolCallIds.has(cid));
        const originalMsgs = [msg, ...matchedResults.map((r) => r.message)];
        const originalTokens = estimateTokens(originalMsgs);

        let estimatedTokens = 0;
        if (!pruned) {
          const effectiveClusterMsgs = [
            msg,
            ...matchedResults.map((r) => {
              const cid = extractToolResultCallId(r.message);
              if (cid && pruneState.stubbedToolCallIds.has(cid)) {
                return {
                  ...r.message,
                  content: formatStubbedToolOutput(measureMessageContentLength(r.message.content))
                };
              }
              return r.message;
            })
          ];
          estimatedTokens = estimateTokens(effectiveClusterMsgs);
          for (const cid of toolCallIds) {
            if (pruneState.stubbedToolCallIds.has(cid)) {
              activeStubbedToolCallIds.add(cid);
            }
          }
        } else {
          prunedCount += 1;
        }

        turnBlocks.push({
          id: entryId,
          kind: 'tool_cluster',
          label: buildToolClusterLabel(toolNames, toolCallIds.length || calls.length),
          preview: buildToolClusterPreview(msg, calls, matchedResults),
          estimatedTokens,
          originalTokens,
          entryIds,
          toolCallIds,
          toolNames,
          pruned,
          stubbed,
          index: turnBlocks.length
        });
      } else {
        assistantSeq += 1;
        const originalTokens = estimateTokens([msg]);
        const pruned = effectivePrunedEntryIds.has(entryId);
        let preview = buildSingleLinePreview(toText(msg.content), 120);
        if (!preview && typeof msg.thinking === 'string' && msg.thinking.trim()) {
          preview = buildSingleLinePreview(msg.thinking, 120);
        }
        if (pruned) prunedCount += 1;
        turnBlocks.push({
          id: entryId,
          kind: 'assistant',
          label: `Assistant #${assistantSeq}`,
          preview,
          estimatedTokens: pruned ? 0 : originalTokens,
          originalTokens,
          entryIds: [entryId],
          toolCallIds: [],
          toolNames: [],
          pruned,
          stubbed: false,
          index: turnBlocks.length
        });
      }
      continue;
    }

    // toolResult entries are grouped into their owning assistant's tool_cluster above.
  }

  return {
    turnBlocks,
    prunedCount,
    stubbedCount: activeStubbedToolCallIds.size
  };
}

/**
 * Pure token breakdown calculation for a session's active context window.
 * Supports passing a `SessionTree` (`tree` / `sessionTree`), raw `branchEntries` with optional
 * `pruneState`, or a plain `messages` array for backward compatibility.
 * @param {Object} [params]
 * @param {string} [params.sessionId]
 * @param {import('./session-tree.js').SessionTree | null} [params.tree]
 * @param {import('./session-tree.js').SessionTree | null} [params.sessionTree]
 * @param {Array<any> | null} [params.branchEntries]
 * @param {{ prunedEntryIds?: Set<string> | string[], stubbedToolCallIds?: Set<string> | string[] } | null} [params.pruneState]
 * @param {Array<any> | null} [params.messages]
 * @param {number} [params.contextWindowTokens]
 * @param {string} [params.rawPrompt]
 * @param {string} [params.memoryBlockText]
 * @param {string} [params.contextFilesText]
 * @param {Array<any>} [params.activeToolsList]
 * @param {Array<any>} [params.deferredToolsList]
 */
export function calculateContextBreakdown({
  sessionId = '',
  tree = null,
  sessionTree = null,
  branchEntries = null,
  pruneState = null,
  messages: inputMessages = null,
  contextWindowTokens = 128000,
  rawPrompt = '',
  memoryBlockText = '',
  contextFilesText = '',
  activeToolsList = [],
  deferredToolsList = []
} = {}) {
  const safeActiveTools = Array.isArray(activeToolsList) ? activeToolsList : [];
  const safeDeferredTools = Array.isArray(deferredToolsList) ? deferredToolsList : [];
  const resolvedContextWindowTokens = Number.isFinite(Number(contextWindowTokens))
    ? Number(contextWindowTokens)
    : 128000;

  // Strip embedded contextFiles and longTermMemory blocks from systemPrompt to avoid double-counting
  const strippedPrompt = String(rawPrompt || '')
    .replace(MEMORY_BLOCK_STRIP_RE, '\n\n')
    .replace(CONTEXT_FILES_SECTION_RE, '')
    .trim();

  const systemPromptTokens = estimateTextTokens(strippedPrompt);
  const contextFilesTokens = estimateTextTokens(contextFilesText);
  const longTermMemoryTokens = estimateTextTokens(memoryBlockText);

  const activeToolsTokens = estimateToolSchemaTokens(safeActiveTools);
  const deferredSavedTokens = estimateToolSchemaTokens(safeDeferredTools);
  const deferredToolNames = safeDeferredTools.map((t) => t.name);

  const resolvedTree = tree || sessionTree || null;
  const hasExplicitBranchEntries = Array.isArray(branchEntries);
  const hasExplicitPruneState = pruneState !== null && pruneState !== undefined;

  /** @type {Array<any>} */
  let fullBranch = [];
  /** @type {Array<any>} */
  let activeEntries = [];
  /** @type {{ prunedEntryIds: Set<string>, stubbedToolCallIds: Set<string> }} */
  let resolvedPruneState = { prunedEntryIds: new Set(), stubbedToolCallIds: new Set() };
  /** @type {Array<any>} */
  let messages = [];

  if (hasExplicitBranchEntries) {
    fullBranch = branchEntries;
    resolvedPruneState = hasExplicitPruneState
      ? normalizeMetricsPruneState(pruneState)
      : (resolvedTree && typeof resolvedTree.getContextPruneState === 'function'
          ? resolvedTree.getContextPruneState()
          : replayContextPruneState(fullBranch));
    if (Array.isArray(inputMessages)) {
      messages = inputMessages;
      activeEntries = resolveActiveBranchWindow(fullBranch).activeEntries;
    } else {
      const built = buildContextFromBranch(fullBranch, resolvedPruneState);
      messages = built.messages;
      activeEntries = built.activeEntries;
    }
  } else if (resolvedTree) {
    fullBranch = typeof resolvedTree.getBranch === 'function' ? resolvedTree.getBranch() : [];
    resolvedPruneState = hasExplicitPruneState
      ? normalizeMetricsPruneState(pruneState)
      : (typeof resolvedTree.getContextPruneState === 'function'
          ? resolvedTree.getContextPruneState()
          : replayContextPruneState(fullBranch));
    if (Array.isArray(inputMessages)) {
      messages = inputMessages;
      activeEntries = typeof resolvedTree.getActiveBranchEntries === 'function'
        ? resolvedTree.getActiveBranchEntries()
        : resolveActiveBranchWindow(fullBranch).activeEntries;
    } else if (hasExplicitPruneState) {
      const built = buildContextFromBranch(fullBranch, resolvedPruneState);
      messages = built.messages;
      activeEntries = built.activeEntries;
    } else {
      const built = resolvedTree.buildContext();
      messages = Array.isArray(built?.messages) ? built.messages : [];
      activeEntries = Array.isArray(built?.activeEntries)
        ? built.activeEntries
        : (typeof resolvedTree.getActiveBranchEntries === 'function'
            ? resolvedTree.getActiveBranchEntries()
            : resolveActiveBranchWindow(fullBranch).activeEntries);
    }
  } else {
    const rawMessages = Array.isArray(inputMessages) ? inputMessages : [];
    resolvedPruneState = hasExplicitPruneState
      ? normalizeMetricsPruneState(pruneState)
      : { prunedEntryIds: new Set(), stubbedToolCallIds: new Set() };
    activeEntries = rawMessages
      .filter((msg) => msg && typeof msg === 'object' && msg.role !== 'compactionSummary')
      .map((msg, i) => ({
        id: String(msg.entryId ?? msg.id ?? `msg_${i}`),
        parentId: null,
        type: 'message',
        timestamp: typeof msg.timestamp === 'number' ? msg.timestamp : 0,
        message: msg
      }));
    if (hasExplicitPruneState && (resolvedPruneState.prunedEntryIds.size > 0 || resolvedPruneState.stubbedToolCallIds.size > 0)) {
      const pseudoBranch = rawMessages
        .filter((msg) => msg && typeof msg === 'object')
        .map((msg, i) => (
          msg.role === 'compactionSummary'
            ? {
                id: String(msg.entryId ?? msg.id ?? `compaction_${i}`),
                parentId: null,
                type: 'compaction',
                timestamp: typeof msg.timestamp === 'number' ? msg.timestamp : 0,
                summary: String(msg.summary ?? ''),
                firstKeptEntryId: null,
                ...(msg.tokensBefore !== undefined ? { tokensBefore: msg.tokensBefore } : {})
              }
            : {
                id: String(msg.entryId ?? msg.id ?? `msg_${i}`),
                parentId: null,
                type: 'message',
                timestamp: typeof msg.timestamp === 'number' ? msg.timestamp : 0,
                message: msg
              }
        ));
      messages = buildContextFromBranch(pseudoBranch, resolvedPruneState).messages;
    } else {
      messages = rawMessages;
    }
  }

  // Conversation, toolResults, and compaction messages from active context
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
  const metricsSource = fullBranch.length > 0
    ? fullBranch
    : messages.map((m) => ({ type: 'message', message: m }));
  for (let i = metricsSource.length - 1; i >= 0; i -= 1) {
    const entry = metricsSource[i];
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
  const pctDenominator = resolvedContextWindowTokens > 0
    ? resolvedContextWindowTokens
    : (totalEstimatedTokens > 0 ? totalEstimatedTokens : 1);

  const segments = rawSegments.map((seg) => ({
    key: seg.key,
    label: seg.label,
    tokens: seg.tokens,
    pct: Math.min(100, Number(((seg.tokens / pctDenominator) * 100).toFixed(1)))
  }));

  const { turnBlocks, prunedCount, stubbedCount } = buildTurnBlocks(activeEntries, resolvedPruneState);

  return {
    sessionId,
    contextWindowTokens: resolvedContextWindowTokens,
    lastPromptTokens,
    contextTokens,
    totalEstimatedTokens,
    deferredSavedTokens,
    activeToolCount: safeActiveTools.length,
    deferredToolCount: safeDeferredTools.length,
    deferredToolNames,
    segments,
    turnBlocks,
    prunedCount,
    stubbedCount
  };
}
