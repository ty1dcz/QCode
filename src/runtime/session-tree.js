import { randomUUID } from 'node:crypto';
import {
  DEFAULT_SESSION_TITLE,
  MAX_SESSION_TITLE_LEN,
  normalizeManualTitle
} from './session-title.js';

/**
 * @typedef {'auto' | 'llm' | 'manual'} SessionTitleSource
 */

/**
 * @typedef {Object} SessionHeader
 * @property {'session'} type
 * @property {3} version
 * @property {string} id
 * @property {string} createdAt
 * @property {string} cwd
 * @property {'chat' | 'project'} mode
 * @property {string | null} workspaceId
 * @property {string} [parentSessionId]
 * @property {string} [title]
 * @property {SessionTitleSource} [titleSource]
 * @property {boolean} [pinned]
 * @property {boolean} [archived]
 * @property {string[]} [tags]
 */

/**
 * Normalize an array of session tags into deduplicated trimmed strings (max 12).
 * @param {any} raw
 * @returns {string[]}
 */
export function normalizeSessionTags(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  /** @type {string[]} */
  const tags = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.replace(/\s+/g, ' ').trim().slice(0, 32);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(cleaned);
    if (tags.length >= 12) break;
  }
  return tags;
}

/**
 * Normalize a session title source.
 * @param {any} source
 * @returns {SessionTitleSource}
 */
export function normalizeTitleSource(source) {
  if (source === 'llm' || source === 'manual') return source;
  return 'auto';
}

function normalizeSessionMode(mode) {
  return mode === 'chat' ? 'chat' : 'project';
}

function normalizeWorkspaceId(workspaceId, mode) {
  if (mode === 'chat') return null;
  if (typeof workspaceId === 'string') {
    const trimmed = workspaceId.trim();
    return trimmed ? trimmed : null;
  }
  return null;
}

/**
 * @typedef {Object} SessionEntryBase
 * @property {string} id
 * @property {string | null} parentId
 * @property {'message' | 'compaction' | 'branch_summary' | 'label' | 'custom'} type
 * @property {number} timestamp
 */

/**
 * @typedef {SessionEntryBase & { type: 'message', message: Object }} MessageEntry
 * @typedef {SessionEntryBase & { type: 'compaction', summary: string, firstKeptEntryId: string | null, tokensBefore?: number }} CompactionEntry
 * @typedef {SessionEntryBase & { type: 'branch_summary', fromId: string | null, summary: string }} BranchSummaryEntry
 * @typedef {SessionEntryBase & { type: 'label', targetId: string, label: string }} LabelEntry
 * @typedef {SessionEntryBase & { type: 'custom', customType: string, data: any }} CustomEntry
 * @typedef {MessageEntry | CompactionEntry | BranchSummaryEntry | LabelEntry | CustomEntry} SessionEntry
 */

/**
 * Safely parse a JSON string into an object for tool call arguments.
 * @param {any} raw
 * @returns {Object}
 */
function parseToolArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return structuredClone(raw);
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

/**
 * Lightweight character-based token estimate (~4 chars/token).
 * @param {Array<Object>} entries
 * @returns {number}
 */
function estimateEntriesTokens(entries) {
  let chars = 0;
  for (const entry of entries) {
    if (entry.type === 'message' && entry.message) {
      const msg = entry.message;
      if (typeof msg.content === 'string') chars += msg.content.length;
      if (typeof msg.summary === 'string') chars += msg.summary.length;
      if (Array.isArray(msg.toolCalls)) {
        chars += JSON.stringify(msg.toolCalls).length;
      }
    } else if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      chars += (entry.summary || '').length;
    }
  }
  return Math.ceil(chars / 4);
}

/**
 * Cleanly truncate text to a single-line summary.
 * @param {any} value
 * @param {number} maxLen
 * @returns {string}
 */
function singleLineTruncate(value, maxLen = 60) {
  const normalized = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/**
 * Normalize an array of non-empty trimmed string IDs with order-preserving deduplication.
 * @param {any} raw
 * @returns {string[]}
 */
function normalizeIdList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Measure the displayable text length of a message content field for tool output stubbing.
 * @param {any} content
 * @returns {number}
 */
export function measureMessageContentLength(content) {
  if (typeof content === 'string') return content.length;
  if (content === null || content === undefined) return 0;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return JSON.stringify(part);
      })
      .join('').length;
  }
  return JSON.stringify(content).length;
}

/**
 * Format the compact placeholder replacing a stubbed toolResult's content.
 * @param {number} origLen
 * @returns {string}
 */
export function formatStubbedToolOutput(origLen) {
  const safeLen = Number.isFinite(origLen) && origLen >= 0 ? Math.floor(origLen) : 0;
  return `[已精简工具输出: 原长 ${safeLen} 字符]`;
}

/**
 * Extract normalized tool calls array from an assistant message.
 * @param {any} msg
 * @returns {Array<any>}
 */
function getMessageToolCalls(msg) {
  if (!msg || msg.role !== 'assistant') return [];
  if (Array.isArray(msg.toolCalls)) return msg.toolCalls;
  if (Array.isArray(msg.tool_calls)) return msg.tool_calls;
  return [];
}

/**
 * Extract non-empty trimmed tool call IDs from an assistant message.
 * @param {any} msg
 * @returns {string[]}
 */
function getMessageToolCallIds(msg) {
  const calls = getMessageToolCalls(msg);
  /** @type {string[]} */
  const ids = [];
  for (const call of calls) {
    const raw = call?.id ?? '';
    const id = typeof raw === 'string' ? raw.trim() : String(raw).trim();
    if (id) ids.push(id);
  }
  return ids;
}

/**
 * Check whether a message is a toolResult (canonical or legacy role).
 * @param {any} msg
 * @returns {boolean}
 */
function isToolResultMsg(msg) {
  return msg?.role === 'toolResult' || msg?.role === 'tool';
}

/**
 * Extract the non-empty trimmed toolCallId from a toolResult message.
 * @param {any} msg
 * @returns {string}
 */
function getToolResultMsgCallId(msg) {
  if (!msg) return '';
  const raw = msg.toolCallId ?? msg.tool_call_id ?? '';
  return typeof raw === 'string' ? raw.trim() : String(raw).trim();
}

/**
 * Check whether an assistant message carries tool calls.
 * @param {SessionEntry | undefined} entry
 * @returns {boolean}
 */
function isAssistantWithToolCalls(entry) {
  return (
    entry?.type === 'message' &&
    entry.message?.role === 'assistant' &&
    getMessageToolCalls(entry.message).length > 0
  );
}

/**
 * Normalize an external prune state (accepting Sets or string arrays).
 * @param {any} raw
 * @returns {{ prunedEntryIds: Set<string>, stubbedToolCallIds: Set<string> }}
 */
function normalizePruneState(raw) {
  if (!raw || typeof raw !== 'object') {
    return { prunedEntryIds: new Set(), stubbedToolCallIds: new Set() };
  }
  const toSet = (val) => {
    if (val instanceof Set) return new Set(normalizeIdList(Array.from(val)));
    if (Array.isArray(val)) return new Set(normalizeIdList(val));
    return new Set();
  };
  return {
    prunedEntryIds: toSet(raw.prunedEntryIds),
    stubbedToolCallIds: toSet(raw.stubbedToolCallIds)
  };
}

/**
 * Replay `context_prune` and `context_restore` custom entries chronologically along a branch.
 * @param {Array<SessionEntry>} branch
 * @returns {{ prunedEntryIds: Set<string>, stubbedToolCallIds: Set<string> }}
 */
export function replayContextPruneState(branch) {
  /** @type {Set<string>} */
  const prunedEntryIds = new Set();
  /** @type {Set<string>} */
  const stubbedToolCallIds = new Set();

  if (!Array.isArray(branch)) {
    return { prunedEntryIds, stubbedToolCallIds };
  }

  for (const entry of branch) {
    if (!entry || entry.type !== 'custom') continue;
    const data = entry.data && typeof entry.data === 'object' ? entry.data : {};

    if (entry.customType === 'context_prune') {
      const entryIds = Array.isArray(data.prunedEntryIds)
        ? normalizeIdList(data.prunedEntryIds)
        : normalizeIdList(data.entryIds);
      const toolCallIds = Array.isArray(data.stubbedToolCallIds)
        ? normalizeIdList(data.stubbedToolCallIds)
        : normalizeIdList(data.toolCallIds);
      for (const id of entryIds) prunedEntryIds.add(id);
      for (const id of toolCallIds) stubbedToolCallIds.add(id);
    } else if (entry.customType === 'context_restore') {
      if (data.restoreAll === true) {
        prunedEntryIds.clear();
        stubbedToolCallIds.clear();
        continue;
      }
      const entryIds = Array.isArray(data.entryIds)
        ? normalizeIdList(data.entryIds)
        : normalizeIdList(data.prunedEntryIds);
      const toolCallIds = Array.isArray(data.toolCallIds)
        ? normalizeIdList(data.toolCallIds)
        : normalizeIdList(data.stubbedToolCallIds);
      for (const id of entryIds) prunedEntryIds.delete(id);
      for (const id of toolCallIds) stubbedToolCallIds.delete(id);
    }
  }

  return { prunedEntryIds, stubbedToolCallIds };
}

/**
 * Resolve the latest compaction boundary and return active post-compaction conversation entries.
 * @param {Array<SessionEntry>} branch
 * @returns {{ compactionEntry: CompactionEntry | null, startIdx: number, activeEntries: Array<SessionEntry> }}
 */
export function resolveActiveBranchWindow(branch) {
  if (!Array.isArray(branch) || branch.length === 0) {
    return { compactionEntry: null, startIdx: 0, activeEntries: [] };
  }

  /** @type {CompactionEntry | null} */
  let compactionEntry = null;
  let compactionIdx = -1;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    if (branch[i]?.type === 'compaction') {
      compactionEntry = /** @type {CompactionEntry} */ (branch[i]);
      compactionIdx = i;
      break;
    }
  }

  let startIdx = 0;
  if (compactionEntry) {
    const keptIdx = compactionEntry.firstKeptEntryId
      ? branch.findIndex((entry) => entry?.id === compactionEntry.firstKeptEntryId)
      : -1;
    startIdx = keptIdx >= 0 && keptIdx <= compactionIdx ? keptIdx : compactionIdx + 1;
  }

  /** @type {Array<SessionEntry>} */
  const activeEntries = [];
  for (let i = startIdx; i < branch.length; i += 1) {
    const entry = branch[i];
    if (!entry) continue;
    if ((entry.type === 'message' && entry.message) || entry.type === 'branch_summary') {
      activeEntries.push(entry);
    }
  }

  return { compactionEntry, startIdx, activeEntries };
}

/**
 * Compute atomic tool-cluster closure over `entries`: every assistant with `toolCalls`
 * and all matching `toolResult` entries form one atomic cluster. If ANY entry ID in a
 * cluster is pruned, expand `effectivePrunedEntryIds` to prune the ENTIRE cluster.
 * @param {Array<SessionEntry>} entries
 * @param {Set<string> | Iterable<string>} rawPrunedEntryIds
 * @returns {{
 *   effectivePrunedEntryIds: Set<string>,
 *   prunedToolCallIds: Set<string>
 * }}
 */
export function computeEffectivePrunedEntryIds(entries, rawPrunedEntryIds) {
  /** @type {Set<string>} */
  const effectivePrunedEntryIds = new Set(
    rawPrunedEntryIds ? normalizeIdList(Array.from(rawPrunedEntryIds)) : []
  );
  /** @type {Set<string>} */
  const prunedToolCallIds = new Set();

  if (!Array.isArray(entries) || entries.length === 0) {
    return { effectivePrunedEntryIds, prunedToolCallIds };
  }

  /** @type {Array<{ entryIds: string[], entryIdSet: Set<string>, toolCallIds: string[] }>} */
  const clusters = [];
  /** @type {Map<string, { entryIds: string[], entryIdSet: Set<string>, toolCallIds: string[] }>} */
  const callIdToCluster = new Map();

  for (const entry of entries) {
    if (!entry || entry.type !== 'message' || !entry.message) continue;
    const msg = entry.message;
    if (msg.role === 'assistant') {
      const callIds = getMessageToolCallIds(msg);
      if (callIds.length > 0) {
        const cluster = {
          entryIds: [entry.id],
          entryIdSet: new Set([entry.id]),
          toolCallIds: callIds
        };
        clusters.push(cluster);
        for (const cid of callIds) {
          callIdToCluster.set(cid, cluster);
        }
      }
    } else if (isToolResultMsg(msg)) {
      const cid = getToolResultMsgCallId(msg);
      if (cid && callIdToCluster.has(cid)) {
        const cluster = callIdToCluster.get(cid);
        if (!cluster.entryIdSet.has(entry.id)) {
          cluster.entryIdSet.add(entry.id);
          cluster.entryIds.push(entry.id);
        }
      }
    }
  }

  for (const cluster of clusters) {
    let clusterPruned = false;
    for (const eid of cluster.entryIds) {
      if (effectivePrunedEntryIds.has(eid)) {
        clusterPruned = true;
        break;
      }
    }
    if (clusterPruned) {
      for (const eid of cluster.entryIds) {
        effectivePrunedEntryIds.add(eid);
      }
      for (const cid of cluster.toolCallIds) {
        prunedToolCallIds.add(cid);
      }
    }
  }

  return { effectivePrunedEntryIds, prunedToolCallIds };
}

/**
 * Pure context builder along a root-to-leaf branch, applying compaction, atomic tool-cluster
 * pruning, orphan toolResult suppression, and non-destructive tool-output stubbing.
 * Never mutates the input entries or stored messages.
 * @param {Array<SessionEntry>} branch
 * @param {{ prunedEntryIds?: Set<string> | string[], stubbedToolCallIds?: Set<string> | string[] } | null} [pruneStateOverride]
 * @returns {{
 *   messages: Array<Object>,
 *   entries: Array<SessionEntry>,
 *   activeEntries: Array<SessionEntry>,
 *   compactionEntry: CompactionEntry | null,
 *   pruneState: { prunedEntryIds: Set<string>, stubbedToolCallIds: Set<string>, effectivePrunedEntryIds: Set<string> }
 * }}
 */
export function buildContextFromBranch(branch, pruneStateOverride = null) {
  const safeBranch = Array.isArray(branch) ? branch : [];
  const { compactionEntry, activeEntries } = resolveActiveBranchWindow(safeBranch);
  const basePruneState = pruneStateOverride
    ? normalizePruneState(pruneStateOverride)
    : replayContextPruneState(safeBranch);
  const { effectivePrunedEntryIds, prunedToolCallIds } = computeEffectivePrunedEntryIds(
    activeEntries,
    basePruneState.prunedEntryIds
  );

  /** @type {Array<Object>} */
  const messages = [];

  if (compactionEntry) {
    messages.push({
      role: 'compactionSummary',
      summary: compactionEntry.summary,
      ...(compactionEntry.tokensBefore !== undefined
        ? { tokensBefore: compactionEntry.tokensBefore }
        : {}),
      timestamp: compactionEntry.timestamp
    });
  }

  /** @type {Set<string>} */
  const emittedToolCallIds = new Set();

  for (const entry of activeEntries) {
    if (effectivePrunedEntryIds.has(entry.id)) continue;

    if (entry.type === 'message' && entry.message) {
      const msg = entry.message;
      if (msg.role === 'assistant') {
        for (const cid of getMessageToolCallIds(msg)) {
          emittedToolCallIds.add(cid);
        }
        messages.push(structuredClone(msg));
      } else if (isToolResultMsg(msg)) {
        const cid = getToolResultMsgCallId(msg);
        // Defensive tool-pair invariant: never emit an orphan toolResult whose
        // matching assistant toolCall was pruned or is absent from emitted messages.
        if (!cid || prunedToolCallIds.has(cid) || !emittedToolCallIds.has(cid)) {
          continue;
        }
        const cloned = structuredClone(msg);
        if (basePruneState.stubbedToolCallIds.has(cid)) {
          const origLen = measureMessageContentLength(cloned.content);
          cloned.content = formatStubbedToolOutput(origLen);
        }
        messages.push(cloned);
      } else {
        messages.push(structuredClone(msg));
      }
    } else if (entry.type === 'branch_summary') {
      messages.push({
        role: 'custom',
        customType: 'branch_summary',
        content: entry.summary,
        display: true,
        includeInLlm: true,
        timestamp: entry.timestamp
      });
    }
  }

  return {
    messages,
    entries: safeBranch,
    activeEntries,
    compactionEntry,
    pruneState: {
      prunedEntryIds: new Set(basePruneState.prunedEntryIds),
      stubbedToolCallIds: new Set(basePruneState.stubbedToolCallIds),
      effectivePrunedEntryIds: new Set(effectivePrunedEntryIds)
    }
  };
}

/**
 * Pick a safe compaction cut index inside `msgEntries` so an assistant message
 * carrying `toolCalls` is never split from its matching `toolResult` entries.
 * Returns 0 if no safe split exists before the kept window.
 * @param {Array<MessageEntry>} msgEntries
 * @param {number} keepRecent
 * @returns {number}
 */
function findSafeCompactionIndex(msgEntries, keepRecent) {
  if (msgEntries.length <= keepRecent) return 0;

  let cutIdx = Math.max(1, msgEntries.length - Math.max(1, keepRecent));

  // If the cut lands on a toolResult, walk backward to include its assistant tool call.
  while (cutIdx > 0 && msgEntries[cutIdx]?.message?.role === 'toolResult') {
    cutIdx -= 1;
  }

  // Also ensure the entry immediately before cutIdx is not an assistant tool-call message
  // whose tool results begin at cutIdx.
  while (cutIdx > 0 && isAssistantWithToolCalls(msgEntries[cutIdx - 1])) {
    cutIdx -= 1;
    while (cutIdx > 0 && msgEntries[cutIdx]?.message?.role === 'toolResult') {
      cutIdx -= 1;
    }
  }

  if (cutIdx > 0) return cutIdx;

  // Walking backward hit index 0 (single giant tool-heavy turn). Try walking forward.
  let forwardIdx = Math.max(1, msgEntries.length - Math.max(1, keepRecent));
  while (
    forwardIdx < msgEntries.length &&
    (msgEntries[forwardIdx]?.message?.role === 'toolResult' ||
      isAssistantWithToolCalls(msgEntries[forwardIdx - 1]))
  ) {
    forwardIdx += 1;
  }

  return forwardIdx < msgEntries.length ? forwardIdx : 0;
}

/**
 * Build a concise deterministic summary of compacted message entries.
 * @param {Array<MessageEntry>} compactedEntries
 * @returns {string}
 */
function buildDeterministicSummary(compactedEntries) {
  const userLines = [];
  const assistantLines = [];
  let toolCount = 0;
  let toolErrorCount = 0;

  for (const entry of compactedEntries) {
    const msg = entry.message;
    if (!msg) continue;
    if (msg.role === 'user') {
      const text = singleLineTruncate(msg.content, 120);
      if (text) userLines.push(`- ${text}`);
    } else if (msg.role === 'assistant') {
      const text = singleLineTruncate(msg.content, 120);
      if (text) assistantLines.push(`- ${text}`);
    } else if (msg.role === 'toolResult') {
      toolCount += 1;
      if (msg.isError) toolErrorCount += 1;
    }
  }

  const parts = [
    `Compressed ${compactedEntries.length} earlier messages (${userLines.length} user, ${assistantLines.length} assistant, ${toolCount} tool results${toolErrorCount ? `, ${toolErrorCount} errors` : ''}).`
  ];

  if (userLines.length) {
    parts.push('User requests:', ...userLines.slice(-6));
  }
  if (assistantLines.length) {
    parts.push('Assistant highlights:', ...assistantLines.slice(-4));
  }

  const summary = parts.join('\n');
  return summary.length > 1600 ? `${summary.slice(0, 1599)}…` : summary;
}

/**
 * Pure append-only session tree modeled on pi v3 JSONL sessions.
 */
export class SessionTree {
  /**
   * @param {Object} [options]
   * @param {string} [options.id]
   * @param {string} [options.cwd]
   * @param {'chat' | 'project'} [options.mode]
   * @param {string | null} [options.workspaceId]
   * @param {string} [options.parentSessionId]
   * @param {SessionHeader} [options.header]
   * @param {Array<SessionEntry>} [options.entries]
   * @param {string | null} [options.leafId]
   */
  constructor({ id, cwd, mode, workspaceId, parentSessionId, header, entries = [], leafId } = {}) {
    const resolvedId = header?.id || id || randomUUID();
    const resolvedMode = normalizeSessionMode(header?.mode ?? mode);
    const resolvedWorkspaceId = normalizeWorkspaceId(header?.workspaceId ?? workspaceId, resolvedMode);
    const rawCwd = header?.cwd !== undefined ? header.cwd : cwd;
    const resolvedCwd = resolvedMode === 'chat'
      ? ''
      : (rawCwd !== undefined && rawCwd !== null && rawCwd !== '' ? String(rawCwd) : process.cwd());
    const resolvedParentSessionId = header?.parentSessionId ?? parentSessionId;
    const resolvedTitle = typeof header?.title === 'string'
      ? normalizeManualTitle(header.title, MAX_SESSION_TITLE_LEN)
      : '';
    const resolvedTitleSource = normalizeTitleSource(header?.titleSource);

    /** @type {SessionHeader} */
    this.header = {
      type: 'session',
      version: 3,
      id: resolvedId,
      createdAt: header?.createdAt || new Date().toISOString(),
      cwd: resolvedCwd,
      mode: resolvedMode,
      workspaceId: resolvedWorkspaceId,
      ...(resolvedParentSessionId ? { parentSessionId: resolvedParentSessionId } : {}),
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      ...(resolvedTitleSource === 'llm' || resolvedTitleSource === 'manual'
        ? { titleSource: resolvedTitleSource }
        : {}),
      ...(header?.pinned ? { pinned: true } : {}),
      ...(header?.archived ? { archived: true } : {}),
      ...(Array.isArray(header?.tags) && header.tags.length > 0
        ? { tags: normalizeSessionTags(header.tags) }
        : {})
    };

    /** @type {Array<SessionEntry>} */
    this.entries = [];
    /** @type {Map<string, SessionEntry>} */
    this.byId = new Map();

    for (const raw of entries) {
      if (!raw || raw.type === 'session') continue;
      const entry = structuredClone(raw);
      if (!entry.id) entry.id = this._nextId();
      if (entry.parentId === undefined) entry.parentId = null;
      if (entry.timestamp === undefined) entry.timestamp = Date.now();
      this.entries.push(entry);
      this.byId.set(entry.id, entry);
    }

    if (leafId !== undefined) {
      if (leafId === null || this.byId.has(leafId)) {
        /** @type {string | null} */
        this.leafId = leafId;
      } else {
        this.leafId = this._inferLastNonLabelLeafId();
      }
    } else {
      this.leafId = this._inferLastNonLabelLeafId();
    }
  }

  /**
   * @param {string} [id]
   * @param {string} [cwd]
   * @param {string | null} [parentSessionId]
   * @param {{ mode?: 'chat' | 'project', workspaceId?: string | null }} [options]
   * @returns {SessionTree}
   */
  static create(id = randomUUID(), cwd = process.cwd(), parentSessionId = undefined, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    return new SessionTree({
      id,
      cwd,
      parentSessionId: parentSessionId || undefined,
      mode: opts.mode,
      workspaceId: opts.workspaceId
    });
  }

  /**
   * Rebuild a SessionTree from an array containing optional header + tree entries.
   * Rebuilds `leafId` to the last non-label entry.
   * @param {Array<Object>} entries
   * @returns {SessionTree}
   */
  static fromEntries(entries) {
    if (!Array.isArray(entries)) {
      throw new TypeError('SessionTree.fromEntries expects an array of entries.');
    }
    let header = null;
    const body = [];
    for (const entry of entries) {
      if (!entry) continue;
      if (entry.type === 'session') {
        header = entry;
      } else {
        body.push(entry);
      }
    }
    return new SessionTree({
      header: header || undefined,
      entries: body
    });
  }

  /**
   * Parse JSONL text into a SessionTree.
   * @param {string} text
   * @param {string} [fallbackId]
   * @param {string} [fallbackCwd]
   * @returns {SessionTree}
   */
  static fromJsonl(text, fallbackId = randomUUID(), fallbackCwd = process.cwd()) {
    const lines = String(text ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    let header = null;
    const body = [];
    for (let i = 0; i < lines.length; i += 1) {
      let parsed;
      try {
        parsed = JSON.parse(lines[i]);
      } catch (error) {
        throw new Error(`Invalid JSONL at line ${i + 1}: ${error.message}`);
      }
      if (parsed?.type === 'session') {
        header = parsed;
      } else if (parsed && typeof parsed === 'object') {
        body.push(parsed);
      }
    }

    return new SessionTree({
      id: header?.id || fallbackId,
      cwd: header?.cwd !== undefined ? header.cwd : fallbackCwd,
      header: header || undefined,
      entries: body
    });
  }

  /**
   * Convert a legacy flat `{ role, content, tool_calls?, tool_call_id?, name? }` array
   * into a linear SessionTree without losing assistant/tool pairing.
   * @param {string} id
   * @param {Array<Object>} messages
   * @param {string} [cwd]
   * @returns {SessionTree}
   */
  static fromLegacyMessages(id, messages, cwd = process.cwd()) {
    const tree = SessionTree.create(id, cwd);
    if (!Array.isArray(messages)) return tree;

    /** @type {Map<string, string>} */
    const toolNameByCallId = new Map();
    const baseTs = Date.now();

    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      if (!msg || typeof msg !== 'object') continue;
      const timestamp = typeof msg.timestamp === 'number' ? msg.timestamp : baseTs + i;

      if (msg.role === 'system') {
        // System prompt is assembled dynamically in Layer 3.
        continue;
      }

      if (msg.role === 'user') {
        tree.appendMessage({
          role: 'user',
          content: typeof msg.content === 'string' ? msg.content : String(msg.content ?? ''),
          timestamp
        });
        continue;
      }

      if (msg.role === 'assistant') {
        const rawCalls = Array.isArray(msg.toolCalls)
          ? msg.toolCalls
          : Array.isArray(msg.tool_calls)
            ? msg.tool_calls
            : [];

        const toolCalls = rawCalls.map((call, idx) => {
          const callId = call.id || `legacy_call_${i}_${idx}`;
          const name = call.name || call.function?.name || 'unknown_tool';
          const args = call.arguments !== undefined
            ? parseToolArgs(call.arguments)
            : parseToolArgs(call.function?.arguments);
          toolNameByCallId.set(callId, name);
          return { id: callId, name, arguments: args };
        });

        tree.appendMessage({
          role: 'assistant',
          content: typeof msg.content === 'string' ? msg.content : msg.content == null ? '' : String(msg.content),
          toolCalls,
          ...(msg.usage ? { usage: structuredClone(msg.usage) } : {}),
          ...(msg.stopReason ? { stopReason: msg.stopReason } : {}),
          timestamp
        });
        continue;
      }

      if (msg.role === 'tool' || msg.role === 'toolResult') {
        const toolCallId = msg.toolCallId || msg.tool_call_id || `legacy_call_${i}`;
        const toolName = msg.toolName || msg.name || toolNameByCallId.get(toolCallId) || 'unknown_tool';
        const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
        tree.appendMessage({
          role: 'toolResult',
          toolCallId,
          toolName,
          content,
          isError: Boolean(msg.isError),
          ...(msg.details !== undefined ? { details: structuredClone(msg.details) } : {}),
          timestamp
        });
        continue;
      }

      if (msg.role === 'compactionSummary' || msg.role === 'custom') {
        tree.appendMessage({ ...structuredClone(msg), timestamp });
      }
    }

    return tree;
  }

  /** @returns {string} */
  _nextId() {
    let candidate = randomUUID();
    while (this.byId.has(candidate)) {
      candidate = randomUUID();
    }
    return candidate;
  }

  /** @returns {string | null} */
  _inferLastNonLabelLeafId() {
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      if (this.entries[i].type !== 'label') {
        return this.entries[i].id;
      }
    }
    return null;
  }

  /**
   * Append an already-shaped entry (or finalize metadata) into the tree.
   * Does not move `leafId` for `label` entries.
   * @param {SessionEntry} entry
   * @returns {SessionEntry}
   */
  _pushEntry(entry) {
    this.entries.push(entry);
    this.byId.set(entry.id, entry);
    if (entry.type !== 'label') {
      this.leafId = entry.id;
    }
    return structuredClone(entry);
  }

  /**
   * Serialize header and all entries as JSONL.
   * @returns {string}
   */
  toJsonl() {
    const lines = [JSON.stringify(this.header)];
    for (const entry of this.entries) {
      lines.push(JSON.stringify(entry));
    }
    return `${lines.join('\n')}\n`;
  }

  /**
   * Append a canonical AgentMessage entry as a child of the current leaf.
   * @param {Object} message
   * @returns {MessageEntry}
   */
  appendMessage(message) {
    const cloned = structuredClone(message);
    if (cloned.timestamp === undefined) {
      cloned.timestamp = Date.now();
    }
    /** @type {MessageEntry} */
    const entry = {
      id: this._nextId(),
      parentId: this.leafId,
      type: 'message',
      timestamp: cloned.timestamp,
      message: cloned
    };
    return /** @type {MessageEntry} */ (this._pushEntry(entry));
  }

  /**
   * Append a compaction entry referencing the first kept entry along the branch.
   * @param {{ summary: string, firstKeptEntryId: string | null, tokensBefore?: number }} params
   * @returns {CompactionEntry}
   */
  appendCompaction({ summary, firstKeptEntryId, tokensBefore }) {
    if (firstKeptEntryId !== null && firstKeptEntryId !== undefined && !this.byId.has(firstKeptEntryId)) {
      throw new Error(`Compaction firstKeptEntryId not found: ${firstKeptEntryId}`);
    }
    /** @type {CompactionEntry} */
    const entry = {
      id: this._nextId(),
      parentId: this.leafId,
      type: 'compaction',
      timestamp: Date.now(),
      summary: String(summary ?? ''),
      firstKeptEntryId: firstKeptEntryId ?? null,
      ...(tokensBefore !== undefined ? { tokensBefore } : {})
    };
    return /** @type {CompactionEntry} */ (this._pushEntry(entry));
  }

  /**
   * Append a branch summary entry describing context from another branch.
   * @param {{ fromId: string | null, summary: string }} params
   * @returns {BranchSummaryEntry}
   */
  appendBranchSummary({ fromId = null, summary }) {
    /** @type {BranchSummaryEntry} */
    const entry = {
      id: this._nextId(),
      parentId: this.leafId,
      type: 'branch_summary',
      timestamp: Date.now(),
      fromId: fromId ?? null,
      summary: String(summary ?? '')
    };
    return /** @type {BranchSummaryEntry} */ (this._pushEntry(entry));
  }

  /**
   * Append a label targeting an existing entry. Does NOT move `leafId`.
   * @param {string} targetId
   * @param {string} label
   * @returns {LabelEntry}
   */
  appendLabel(targetId, label) {
    if (!this.byId.has(targetId)) {
      throw new Error(`Cannot label missing entry: ${targetId}`);
    }
    /** @type {LabelEntry} */
    const entry = {
      id: this._nextId(),
      parentId: this.leafId,
      type: 'label',
      timestamp: Date.now(),
      targetId,
      label: String(label ?? '')
    };
    return /** @type {LabelEntry} */ (this._pushEntry(entry));
  }

  /**
   * Append a custom extension entry.
   * @param {string} customType
   * @param {any} data
   * @returns {CustomEntry}
   */
  appendCustom(customType, data) {
    /** @type {CustomEntry} */
    const entry = {
      id: this._nextId(),
      parentId: this.leafId,
      type: 'custom',
      timestamp: Date.now(),
      customType: String(customType),
      data: structuredClone(data)
    };
    return /** @type {CustomEntry} */ (this._pushEntry(entry));
  }

  /**
   * Switch the active leaf pointer. Pass `null` to branch from root.
   * @param {string | null} entryId
   */
  setLeaf(entryId) {
    if (entryId === null) {
      this.leafId = null;
      return;
    }
    if (!this.byId.has(entryId)) {
      throw new Error(`Entry not found: ${entryId}`);
    }
    this.leafId = entryId;
  }

  /**
   * @param {string} entryId
   * @returns {SessionEntry | null}
   */
  getEntry(entryId) {
    const found = this.byId.get(entryId);
    return found ? structuredClone(found) : null;
  }

  /** @returns {string | null} */
  getLeafId() {
    return this.leafId;
  }

  /** @returns {SessionHeader} */
  getHeader() {
    return structuredClone(this.header);
  }

  /**
   * Walk from root to `leafId` (default: active leaf).
   * @param {string | null} [leafId]
   * @returns {Array<SessionEntry>}
   */
  getBranch(leafId = this.leafId) {
    if (!leafId) return [];
    const chain = [];
    const visited = new Set();
    let current = this.byId.get(leafId);
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      chain.push(current);
      current = current.parentId ? this.byId.get(current.parentId) : undefined;
    }
    chain.reverse();
    return chain.map((entry) => structuredClone(entry));
  }

  /**
   * Replay `context_prune` and `context_restore` custom entries chronologically along
   * the root-to-leaf branch and return the effective prune/stub ID sets.
   * @param {string | null} [leafId]
   * @returns {{ prunedEntryIds: Set<string>, stubbedToolCallIds: Set<string> }}
   */
  getContextPruneState(leafId = this.leafId) {
    return replayContextPruneState(this.getBranch(leafId));
  }

  /**
   * Non-destructively prune entries and/or stub toolResult outputs on the active branch
   * by appending an append-only `context_prune` custom entry.
   * @param {{ entryIds?: string[], toolCallIds?: string[], reason?: string }} [options]
   * @returns {{ entry: CustomEntry, state: { prunedEntryIds: Set<string>, stubbedToolCallIds: Set<string> } }}
   */
  pruneContext({ entryIds = [], toolCallIds = [], reason = '' } = {}) {
    const prunedEntryIds = normalizeIdList(entryIds);
    const stubbedToolCallIds = normalizeIdList(toolCallIds);
    if (prunedEntryIds.length === 0 && stubbedToolCallIds.length === 0) {
      throw new Error('pruneContext requires at least one non-empty entryId or toolCallId.');
    }
    const cleanedReason = typeof reason === 'string' ? reason.trim() : '';
    const data = {
      prunedEntryIds,
      stubbedToolCallIds,
      ...(cleanedReason ? { reason: cleanedReason } : {})
    };
    const entry = this.appendCustom('context_prune', data);
    const state = this.getContextPruneState();
    return { entry, state };
  }

  /**
   * Restore previously pruned entries and/or stubbed toolResult outputs on the active branch
   * by appending an append-only `context_restore` custom entry.
   * @param {{ restoreAll?: boolean, entryIds?: string[], toolCallIds?: string[] }} [options]
   * @returns {{ entry: CustomEntry, state: { prunedEntryIds: Set<string>, stubbedToolCallIds: Set<string> } }}
   */
  restoreContext({ restoreAll = false, entryIds = [], toolCallIds = [] } = {}) {
    const flagAll = Boolean(restoreAll);
    const cleanEntryIds = flagAll ? [] : normalizeIdList(entryIds);
    const cleanToolCallIds = flagAll ? [] : normalizeIdList(toolCallIds);
    if (!flagAll && cleanEntryIds.length === 0 && cleanToolCallIds.length === 0) {
      throw new Error('restoreContext requires restoreAll: true or at least one non-empty entryId or toolCallId.');
    }
    const data = flagAll
      ? { restoreAll: true, entryIds: [], toolCallIds: [] }
      : { restoreAll: false, entryIds: cleanEntryIds, toolCallIds: cleanToolCallIds };
    const entry = this.appendCustom('context_restore', data);
    const state = this.getContextPruneState();
    return { entry, state };
  }

  /**
   * Return the active post-compaction conversation entries (including pruned entries,
   * unmutated, with their real entry IDs) along the branch ending at `leafId`.
   * @param {string | null} [leafId]
   * @returns {Array<SessionEntry>}
   */
  getActiveBranchEntries(leafId = this.leafId) {
    const branch = this.getBranch(leafId);
    return resolveActiveBranchWindow(branch).activeEntries;
  }

  /**
   * Build LLM context along the active branch, applying the latest compaction entry,
   * atomic tool-cluster pruning, non-destructive tool-output stubbing, and branch summaries
   * while skipping label and control custom entries.
   * @param {string | null} [leafId]
   * @returns {{
   *   messages: Array<Object>,
   *   entries: Array<SessionEntry>,
   *   activeEntries: Array<SessionEntry>,
   *   compactionEntry: CompactionEntry | null,
   *   pruneState: { prunedEntryIds: Set<string>, stubbedToolCallIds: Set<string>, effectivePrunedEntryIds: Set<string> }
   * }}
   */
  buildContext(leafId = this.leafId) {
    const branch = this.getBranch(leafId);
    return buildContextFromBranch(branch);
  }

  /**
   * Return the title source (`'auto' | 'llm' | 'manual'`).
   * @returns {SessionTitleSource}
   */
  getTitleSource() {
    return normalizeTitleSource(this.header.titleSource);
  }

  /**
   * Update session header metadata (`pinned`, `archived`, `tags`).
   * @param {{ pinned?: boolean, archived?: boolean, tags?: string[] }} patch
   * @returns {{ pinned: boolean, archived: boolean, tags: string[] }}
   */
  setMeta(patch = {}) {
    if (patch.pinned !== undefined) {
      if (patch.pinned) this.header.pinned = true;
      else delete this.header.pinned;
    }
    if (patch.archived !== undefined) {
      if (patch.archived) this.header.archived = true;
      else delete this.header.archived;
    }
    if (patch.tags !== undefined) {
      const normalized = normalizeSessionTags(patch.tags);
      if (normalized.length > 0) this.header.tags = normalized;
      else delete this.header.tags;
    }
    return this.getMeta();
  }

  /**
   * Return normalized session metadata flags.
   * @returns {{ pinned: boolean, archived: boolean, tags: string[] }}
   */
  getMeta() {
    return {
      pinned: Boolean(this.header.pinned),
      archived: Boolean(this.header.archived),
      tags: normalizeSessionTags(this.header.tags)
    };
  }

  /**
   * Set an explicit title on the session header.
   * @param {string} title
   * @param {SessionTitleSource} [source]
   * @returns {string}
   */
  setTitle(title, source = 'manual') {
    const cleaned = normalizeManualTitle(title, MAX_SESSION_TITLE_LEN);
    if (!cleaned) {
      throw new Error('Session title cannot be empty.');
    }
    this.header.title = cleaned;
    this.header.titleSource = normalizeTitleSource(source);
    return cleaned;
  }

  /**
   * Return the explicit header title when set, otherwise derive a short display title
   * from the first user message.
   * @returns {string}
   */
  getTitle() {
    if (typeof this.header.title === 'string') {
      const explicit = this.header.title.trim();
      if (explicit && explicit !== DEFAULT_SESSION_TITLE) {
        return explicit;
      }
    }
    const extractUserText = (content) => {
      if (typeof content === 'string') return singleLineTruncate(content, MAX_SESSION_TITLE_LEN);
      if (Array.isArray(content)) {
        const joined = content
          .map((part) => {
            if (typeof part === 'string') return part;
            if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
            return '';
          })
          .filter(Boolean)
          .join(' ');
        return singleLineTruncate(joined, MAX_SESSION_TITLE_LEN);
      }
      return singleLineTruncate(content, MAX_SESSION_TITLE_LEN);
    };
    const branch = this.getBranch();
    for (const entry of branch) {
      if (entry.type === 'message' && entry.message?.role === 'user' && entry.message.content) {
        const derived = extractUserText(entry.message.content);
        if (derived) return derived;
      }
    }
    for (const entry of this.entries) {
      if (entry.type === 'message' && entry.message?.role === 'user' && entry.message.content) {
        const derived = extractUserText(entry.message.content);
        if (derived) return derived;
      }
    }
    return DEFAULT_SESSION_TITLE;
  }

  /**
   * Export full tree snapshot.
   * @returns {{ sessionId: string, header: SessionHeader, leafId: string | null, entries: Array<SessionEntry> }}
   */
  getTree() {
    return {
      sessionId: this.header.id,
      header: this.getHeader(),
      leafId: this.leafId,
      entries: this.entries.map((entry) => structuredClone(entry))
    };
  }

  /**
   * Fork ancestor path up to `entryId` into a new independent SessionTree
   * with remapped IDs and a clean v3 header.
   * @param {string | null} entryId
   * @param {string} [newSessionId]
   * @returns {SessionTree}
   */
  fork(entryId, newSessionId = randomUUID()) {
    const preservedTitle =
      typeof this.header.title === 'string' &&
      this.header.title.trim() &&
      (this.header.titleSource === 'llm' || this.header.titleSource === 'manual')
        ? { title: this.header.title.trim(), titleSource: this.header.titleSource }
        : {};

    if (entryId === null) {
      return new SessionTree({
        header: {
          type: 'session',
          version: 3,
          id: newSessionId,
          createdAt: new Date().toISOString(),
          cwd: this.header.cwd,
          mode: this.header.mode,
          workspaceId: this.header.workspaceId,
          parentSessionId: this.header.id,
          ...preservedTitle
        }
      });
    }
    if (!this.byId.has(entryId)) {
      throw new Error(`Cannot fork from missing entry: ${entryId}`);
    }

    const path = this.getBranch(entryId);
    /** @type {Map<string, string>} */
    const idMap = new Map();
    for (const entry of path) {
      idMap.set(entry.id, randomUUID());
    }

    const remapped = path.map((entry) => {
      const next = structuredClone(entry);
      next.id = idMap.get(entry.id);
      next.parentId = entry.parentId && idMap.has(entry.parentId) ? idMap.get(entry.parentId) : null;
      if (next.type === 'compaction' && next.firstKeptEntryId) {
        next.firstKeptEntryId = idMap.get(next.firstKeptEntryId) ?? null;
      }
      if (next.type === 'branch_summary' && next.fromId) {
        next.fromId = idMap.get(next.fromId) ?? null;
      }
      if (next.type === 'label' && next.targetId && idMap.has(next.targetId)) {
        next.targetId = idMap.get(next.targetId);
      }
      if (next.type === 'custom' && next.data && typeof next.data === 'object') {
        if (next.customType === 'context_prune' && Array.isArray(next.data.prunedEntryIds)) {
          next.data.prunedEntryIds = next.data.prunedEntryIds.map((id) => idMap.get(id) ?? id);
        } else if (next.customType === 'context_restore' && Array.isArray(next.data.entryIds)) {
          next.data.entryIds = next.data.entryIds.map((id) => idMap.get(id) ?? id);
        }
      }
      return next;
    });

    const newLeafId = idMap.get(entryId) ?? null;
    return new SessionTree({
      header: {
        type: 'session',
        version: 3,
        id: newSessionId,
        createdAt: new Date().toISOString(),
        cwd: this.header.cwd,
        mode: this.header.mode,
        workspaceId: this.header.workspaceId,
        parentSessionId: this.header.id,
        ...preservedTitle
      },
      entries: remapped,
      leafId: newLeafId
    });
  }

  /**
   * Append a compaction entry preserving the most recent `keepRecent` messages
   * without splitting any `assistant.toolCalls` from its `toolResult`s.
   * Returns `null` if there is nothing safe to compact.
   * @param {{ keepRecent?: number, summary?: string }} [options]
   * @returns {CompactionEntry | null}
   */
  compact({ keepRecent = 8, summary } = {}) {
    const branch = this.getBranch();
    if (!branch.length) return null;

    // Limit candidate window to entries from the latest compaction's firstKeptEntryId onward.
    let windowStart = 0;
    let lastCompactionIdx = -1;
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      if (branch[i].type === 'compaction') {
        lastCompactionIdx = i;
        break;
      }
    }
    if (lastCompactionIdx >= 0) {
      const keptId = branch[lastCompactionIdx].firstKeptEntryId;
      const keptIdx = keptId ? branch.findIndex((entry) => entry.id === keptId) : -1;
      windowStart = keptIdx >= 0 && keptIdx <= lastCompactionIdx ? keptIdx : lastCompactionIdx + 1;
    }

    /** @type {Array<MessageEntry>} */
    const msgEntries = [];
    for (let i = windowStart; i < branch.length; i += 1) {
      if (branch[i].type === 'message') {
        msgEntries.push(/** @type {MessageEntry} */ (branch[i]));
      }
    }

    const cutIdx = findSafeCompactionIndex(msgEntries, keepRecent);
    if (cutIdx <= 0) return null;

    const compactedEntries = msgEntries.slice(0, cutIdx);
    const firstKeptEntry = msgEntries[cutIdx];
    const finalSummary = summary && String(summary).trim()
      ? String(summary).trim()
      : buildDeterministicSummary(compactedEntries);
    const tokensBefore = estimateEntriesTokens(msgEntries);

    return this.appendCompaction({
      summary: finalSummary,
      firstKeptEntryId: firstKeptEntry.id,
      tokensBefore
    });
  }
}
