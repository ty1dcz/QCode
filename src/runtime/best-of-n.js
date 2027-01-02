// Layer 3: Best-of-N Parallel Candidate Engine.
// Runs N (2..4) isolated worker Agents concurrently in separate Git worktrees,
// captures unified diffs + stats for side-by-side review, and merges the chosen winner
// while discarding losing worktrees cleanly. Zero external dependencies.
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { Agent } from '../core/agent.js';
import { defaultConvertToLlm } from '../core/context.js';
import { isAbortError, redactSecrets } from './redaction-trace.js';

const MIN_CANDIDATES = 2;
const MAX_CANDIDATES = 4;
const DEFAULT_MAX_ROUNDS = 12;
const MAX_ALLOWED_ROUNDS = 25;
const MAX_RUN_HISTORY = 50;
const MAX_TASK_LENGTH = 32_000;
const MAX_LABEL_LENGTH = 120;
const MAX_STRATEGY_LENGTH = 4_000;
const MAX_SUMMARY_LENGTH = 4_000;
const MAX_COMMIT_MSG_LENGTH = 500;
const ABORT_WAIT_TIMEOUT_MS = 5_000;

const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SUBAGENT_TOOL_NAME = 'spawn_subagent';

const CANDIDATE_LETTERS = ['A', 'B', 'C', 'D'];

export const DEFAULT_STRATEGY_HINTS = Object.freeze([
  '方案 A：最小保守改动，优先保持现有结构与行为稳定',
  '方案 B：清晰模块化重构，注重可读性与可维护性',
  '方案 C：全面边界条件处理与健壮性增强',
  '方案 D：简洁高性能实现，尽量减少冗余开销'
]);

const READ_ONLY_TOOLS = new Set([
  'read',
  'read_text_file',
  'list_files',
  'glob',
  'search_files',
  'get_file_info',
  'git_status',
  'git_diff',
  'git_log',
  'git_blame',
  'read_json_file',
  'read_csv_file',
  'sqlite_query',
  'web_search',
  'web_fetch',
  'get_weather',
  'get_current_time',
  'calculator',
  'load_skill',
  'memory_search',
  'memory_list',
  'get_diagnostics',
  'find_symbols',
  'find_references',
  'process_status',
  'list_processes',
  'todo_read',
  'repo_map'
]);

/**
 * Create an HTTP-friendly Error with `statusCode` and `code`.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} code
 * @param {Record<string, any>} [extra]
 * @returns {Error & { statusCode: number, code: string } & Record<string, any>}
 */
function createBestOfNError(message, statusCode, code, extra = {}) {
  const err = /** @type {Error & { statusCode: number, code: string } & Record<string, any>} */ (
    new Error(message)
  );
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * Validate a run or candidate ID against strict safe identifier rules.
 * @param {unknown} rawId
 * @param {string} code
 * @param {string} label
 * @returns {string}
 */
export function validateBestOfNId(rawId, code = 'INVALID_ID', label = 'id') {
  if (
    typeof rawId !== 'string' ||
    !VALID_ID_RE.test(rawId) ||
    WINDOWS_RESERVED_NAME_RE.test(rawId)
  ) {
    throw createBestOfNError(
      `Invalid ${label}. Must match /^[a-zA-Z0-9_-]{1,64}$/ and not be a reserved name.`,
      400,
      code
    );
  }
  return rawId;
}

/**
 * Truncate text safely without exceeding `maxLength`.
 * @param {unknown} value
 * @param {number} maxLength
 * @returns {string}
 */
function truncateText(value, maxLength) {
  const text = String(value ?? '').trim();
  if (!text || text.length <= maxLength) return text;
  if (maxLength <= 1) return text.slice(0, maxLength);
  return `${text.slice(0, maxLength - 1)}…`;
}

/**
 * Sanitize a single-line human label (removes control characters).
 * @param {unknown} raw
 * @param {string} fallback
 * @returns {string}
 */
function sanitizeLabel(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_LABEL_LENGTH);
  return cleaned || fallback;
}

/**
 * Sanitize multi-line text while stripping null bytes and unsafe control chars (keeping \n and \t).
 * @param {unknown} raw
 * @param {number} maxLength
 * @returns {string}
 */
function sanitizeMultilineText(raw, maxLength) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim()
    .slice(0, maxLength);
}

/**
 * Clamp `maxRounds` into `[1, 25]`, defaulting to `12`.
 * @param {unknown} raw
 * @returns {number}
 */
function clampMaxRounds(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_MAX_ROUNDS;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw createBestOfNError('maxRounds must be a finite number.', 400, 'INVALID_MAX_ROUNDS');
  }
  return Math.min(MAX_ALLOWED_ROUNDS, Math.max(1, Math.floor(num)));
}

/**
 * Validate and normalize `candidates` array (length 2..4) or `count` (2..4).
 * @param {unknown} rawCandidates
 * @param {unknown} rawCount
 * @returns {Array<{ label: string, modelProfileId: string | null, strategyPrompt: string }>}
 */
function normalizeCandidateSpecs(rawCandidates, rawCount) {
  if (rawCandidates !== undefined && rawCandidates !== null) {
    if (!Array.isArray(rawCandidates)) {
      throw createBestOfNError(
        'candidates must be an array of 2 to 4 candidate specifications.',
        400,
        'INVALID_CANDIDATES'
      );
    }
    if (rawCandidates.length < MIN_CANDIDATES || rawCandidates.length > MAX_CANDIDATES) {
      throw createBestOfNError(
        `candidates must contain between ${MIN_CANDIDATES} and ${MAX_CANDIDATES} entries.`,
        400,
        'INVALID_CANDIDATES'
      );
    }
    return rawCandidates.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw createBestOfNError(
          `Candidate spec at index ${idx} must be an object.`,
          400,
          'INVALID_CANDIDATES'
        );
      }
      const fallbackLabel = `方案 ${CANDIDATE_LETTERS[idx] || idx + 1}`;
      const label = sanitizeLabel(item.label, fallbackLabel);
      let modelProfileId = null;
      if (item.modelProfileId !== undefined && item.modelProfileId !== null && item.modelProfileId !== '') {
        if (typeof item.modelProfileId !== 'string' || CONTROL_CHAR_RE.test(item.modelProfileId)) {
          throw createBestOfNError(
            `Invalid modelProfileId at candidate index ${idx}.`,
            400,
            'INVALID_MODEL_PROFILE_ID'
          );
        }
        const trimmedProfile = item.modelProfileId.trim().slice(0, 128);
        modelProfileId = trimmedProfile || null;
      }
      const strategyPrompt = sanitizeMultilineText(item.strategyPrompt, MAX_STRATEGY_LENGTH);
      return { label, modelProfileId, strategyPrompt };
    });
  }

  const resolvedCount = rawCount === undefined || rawCount === null || rawCount === ''
    ? MIN_CANDIDATES
    : Number(rawCount);
  if (
    !Number.isInteger(resolvedCount) ||
    resolvedCount < MIN_CANDIDATES ||
    resolvedCount > MAX_CANDIDATES
  ) {
    throw createBestOfNError(
      `count must be an integer between ${MIN_CANDIDATES} and ${MAX_CANDIDATES}.`,
      400,
      'INVALID_CANDIDATE_COUNT'
    );
  }

  return Array.from({ length: resolvedCount }, (_, idx) => ({
    label: `方案 ${CANDIDATE_LETTERS[idx] || idx + 1}`,
    modelProfileId: null,
    strategyPrompt: DEFAULT_STRATEGY_HINTS[idx] || ''
  }));
}

/**
 * Convert an assistant message's `content` into plain text.
 * @param {any} content
 * @returns {string}
 */
function contentToText(content) {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        try {
          return JSON.stringify(part);
        } catch {
          return String(part);
        }
      })
      .join('');
  }
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

/**
 * Parse a unified diff (and optional `git diff --stat` summary) to compute total added and deleted lines.
 * Handles hunk headers accurately even if added/deleted content itself begins with `++` or `--`.
 *
 * @param {string} diffText
 * @param {string} [statText]
 * @returns {{ additions: number, deletions: number }}
 */
export function countUnifiedDiffStats(diffText, statText = '') {
  let additions = 0;
  let deletions = 0;

  if (typeof diffText === 'string' && diffText) {
    const lines = diffText.split(/\r?\n/);
    let inHunk = false;
    let oldRem = 0;
    let newRem = 0;

    for (const line of lines) {
      if (!inHunk) {
        const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (hunkMatch) {
          oldRem = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
          newRem = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
          inHunk = oldRem > 0 || newRem > 0;
        }
        continue;
      }

      if (line.startsWith('\\')) {
        // "\ No newline at end of file" does not consume hunk line counts.
        continue;
      }

      if (line.startsWith('+') && newRem > 0) {
        additions += 1;
        newRem -= 1;
      } else if (line.startsWith('-') && oldRem > 0) {
        deletions += 1;
        oldRem -= 1;
      } else if (line.startsWith(' ') || line === '') {
        if (oldRem > 0) oldRem -= 1;
        if (newRem > 0) newRem -= 1;
      } else {
        // Unexpected header before counters drained (e.g., truncated diff); re-check as hunk header.
        const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (hunkMatch) {
          oldRem = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
          newRem = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
          inHunk = oldRem > 0 || newRem > 0;
        } else {
          inHunk = false;
          oldRem = 0;
          newRem = 0;
        }
        continue;
      }

      if (oldRem <= 0 && newRem <= 0) {
        inHunk = false;
      }
    }
  }

  // If diff was truncated, git diff --stat's summary line may have higher exact tracked counts.
  if (typeof statText === 'string' && statText) {
    const insMatch = /(\d+)\s+insertions?\(\+\)/.exec(statText);
    const delMatch = /(\d+)\s+deletions?\(-\)/.exec(statText);
    if (insMatch) additions = Math.max(additions, Number(insMatch[1]) || 0);
    if (delMatch) deletions = Math.max(deletions, Number(delMatch[1]) || 0);
  }

  return { additions, deletions };
}

/**
 * Normalize permission check callback return value into `{ allowed, reason }`.
 * @param {any} decision
 * @param {string} toolName
 * @returns {{ allowed: boolean, reason: string }}
 */
function normalizePermissionDecision(decision, toolName) {
  const defaultReason = `Best-of-N 候选 Agent 工具调用 "${toolName}" 被权限策略拒绝。`;
  if (decision === false) {
    return { allowed: false, reason: defaultReason };
  }
  if (decision && typeof decision === 'object') {
    if (
      decision.allowed === false ||
      decision.allow === false ||
      decision.block === true ||
      decision.cancelled === true
    ) {
      return {
        allowed: false,
        reason: typeof decision.reason === 'string' && decision.reason.trim()
          ? decision.reason.trim()
          : defaultReason
      };
    }
  }
  return { allowed: true, reason: '' };
}

/**
 * Build candidate worker tools rooted at the candidate's isolated worktree:
 * - Strictly excludes `spawn_subagent` (prevents recursive fan-out).
 * - Routes mutating tool calls through `permissionCheck` when provided.
 *
 * @param {Array<import('../ai/types.js').ToolDefinition>} rawTools
 * @param {{ permissionCheck: Function | null, candidateId: string, runId: string, worktreePath: string }} options
 * @returns {Array<import('../ai/types.js').ToolDefinition>}
 */
function buildCandidateTools(rawTools, { permissionCheck, candidateId, runId, worktreePath }) {
  if (!Array.isArray(rawTools)) return [];

  /** @type {Array<import('../ai/types.js').ToolDefinition>} */
  const wrapped = [];

  for (const tool of rawTools) {
    if (!tool || typeof tool.name !== 'string' || typeof tool.execute !== 'function') continue;
    const toolName = tool.name.trim();
    if (!toolName || toolName === SUBAGENT_TOOL_NAME) continue;

    const requiresPermissionCheck = !READ_ONLY_TOOLS.has(toolName) && typeof permissionCheck === 'function';

    wrapped.push({
      name: toolName,
      label: tool.label,
      description: tool.description,
      promptSnippet: tool.promptSnippet,
      parameters: tool.parameters,
      execute: async (args, toolCtx = {}) => {
        const nextCtx = {
          ...toolCtx,
          cwd: worktreePath,
          bestOfNRunId: runId,
          bestOfNCandidateId: candidateId,
          subagentDepth: 1,
          subagentRole: 'worker'
        };

        if (requiresPermissionCheck) {
          let decision;
          try {
            decision = await permissionCheck(toolName, args, nextCtx);
          } catch (error) {
            const msg = redactSecrets(error instanceof Error ? error.message : String(error));
            return {
              content: `Best-of-N 权限检查失败 (${toolName}): ${msg}`,
              details: { blocked: true, toolName, error: msg },
              isError: true
            };
          }

          const normalized = normalizePermissionDecision(decision, toolName);
          if (!normalized.allowed) {
            return {
              content: normalized.reason,
              details: { blocked: true, toolName },
              isError: true
            };
          }
        }

        return tool.execute(args, nextCtx);
      }
    });
  }

  return wrapped;
}

/**
 * Build system prompt for an isolated Best-of-N candidate worker.
 * @param {{ cwd: string, label: string, strategyPrompt: string }} params
 * @returns {string}
 */
function buildCandidateSystemPrompt({ cwd, label, strategyPrompt }) {
  const sections = [
    `You are an isolated Best-of-N candidate worker ("${label}") solving a coding task inside a dedicated Git worktree.`,
    `Workspace: ${cwd}`,
    '- Work strictly inside your assigned workspace using the provided tools.',
    '- Implement a complete, clean, directly reviewable solution in the workspace files.',
    '- Do not ask the user follow-up questions; report any blocker clearly.',
    '- Finish with a concise, factual summary of your approach, modified files, and verification performed.'
  ];
  if (strategyPrompt) {
    sections.push('', `Candidate Strategy Directive:\n${strategyPrompt}`);
  }
  return sections.join('\n');
}

/**
 * Resolve displayable model name from a model client or profile fallback.
 * @param {any} modelClient
 * @param {string | null} profileId
 * @returns {string}
 */
function extractModelName(modelClient, profileId) {
  if (typeof modelClient?.model === 'string' && modelClient.model.trim()) {
    return modelClient.model.trim();
  }
  if (typeof modelClient?.name === 'string' && modelClient.name.trim()) {
    return modelClient.name.trim();
  }
  if (typeof profileId === 'string' && profileId.trim()) {
    return profileId.trim();
  }
  return 'default';
}

/**
 * Create a clean, serializable deep snapshot of a run without internal controllers/promises.
 * @param {any} runState
 */
function snapshotRun(runState) {
  const run = runState.run;
  return {
    id: run.id,
    task: run.task,
    repoRoot: run.repoRoot,
    maxRounds: run.maxRounds,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    finishedAt: run.finishedAt,
    mergedAt: run.mergedAt,
    winnerId: run.winnerId,
    candidates: run.candidates.map((cand) => ({
      id: cand.id,
      index: cand.index,
      label: cand.label,
      modelProfileId: cand.modelProfileId,
      strategyPrompt: cand.strategyPrompt,
      modelName: cand.modelName,
      status: cand.status,
      worktreeId: cand.worktreeId,
      worktreeBranch: cand.worktreeBranch,
      worktreePath: cand.worktreePath,
      worktreeRemoved: Boolean(cand.worktreeRemoved),
      rounds: cand.rounds,
      toolCount: cand.toolCount,
      lastStage: cand.lastStage,
      durationMs: cand.durationMs,
      changedFiles: [...cand.changedFiles],
      additions: cand.additions,
      deletions: cand.deletions,
      diff: cand.diff,
      diffTruncated: Boolean(cand.diffTruncated),
      stat: cand.stat,
      summary: cand.summary,
      error: cand.error,
      startedAt: cand.startedAt,
      finishedAt: cand.finishedAt
    }))
  };
}

/**
 * Wait for a promise up to `timeoutMs` without rejecting if the timeout expires.
 * @param {Promise<any> | null} promise
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
async function awaitWithTimeout(promise, timeoutMs) {
  if (!promise) return;
  let timer = null;
  try {
    await Promise.race([
      promise.catch(() => {}),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Create a Best-of-N parallel candidate execution manager.
 *
 * @param {Object} options
 * @param {() => string} [options.getWorkspaceRoot]
 * @param {() => { createWorktree: Function, getWorktreeDiff: Function, mergeWorktree: Function, discardWorktree: Function }} [options.getWorktreeManager]
 * @param {(modelProfileId?: string | null, context?: { role: 'worker', runId: string, candidateId: string, label: string, index: number }) => ({ stream: (opts: any) => AsyncIterable<any>, model?: string, name?: string } | null | undefined)} [options.resolveModel]
 * @param {(cwd: string) => Array<import('../ai/types.js').ToolDefinition>} [options.getToolsForCwd]
 * @param {() => string | undefined} [options.getThinkingLevel]
 * @param {() => (((toolName: string, args: any, ctx: any) => any) | null | undefined)} [options.getPermissionCheck]
 */
export function createBestOfNManager({
  getWorkspaceRoot,
  getWorktreeManager,
  resolveModel,
  getToolsForCwd,
  getThinkingLevel,
  getPermissionCheck
} = {}) {
  /** @type {Map<string, any>} */
  const runs = new Map();
  let closed = false;

  const getWorktreeMgr = () => {
    const mgr = typeof getWorktreeManager === 'function' ? getWorktreeManager() : null;
    if (
      !mgr ||
      typeof mgr.createWorktree !== 'function' ||
      typeof mgr.getWorktreeDiff !== 'function' ||
      typeof mgr.mergeWorktree !== 'function' ||
      typeof mgr.discardWorktree !== 'function'
    ) {
      throw createBestOfNError(
        'Worktree manager is unavailable; Best-of-N requires Git worktree support.',
        503,
        'WORKTREE_MANAGER_UNAVAILABLE'
      );
    }
    return mgr;
  };

  const touchRun = (runState) => {
    runState.run.updatedAt = new Date().toISOString();
  };

  const pruneHistoryIfNeeded = () => {
    if (runs.size <= MAX_RUN_HISTORY) return;
    let wtMgr = null;
    try { wtMgr = getWorktreeMgr(); } catch { wtMgr = null; }
    for (const [id, state] of runs.entries()) {
      if (runs.size <= MAX_RUN_HISTORY) break;
      if (state.run.status !== 'running') {
        if (wtMgr && Array.isArray(state.run.candidates)) {
          for (const cand of state.run.candidates) {
            if (cand?.worktreeId && !cand.worktreeRemoved) {
              cand.worktreeRemoved = true;
              Promise.resolve(wtMgr.discardWorktree(cand.worktreeId)).catch(() => {});
            }
          }
        }
        runs.delete(id);
      }
    }
  };

  /**
   * Execute a single candidate inside its own isolated Git worktree and Agent loop.
   * @param {any} runState
   * @param {any} cand
   */
  const executeCandidate = async (runState, cand) => {
    const run = runState.run;
    const worktreeManager = getWorktreeMgr();
    const controller = runState.controllers.get(cand.id);
    const startedPerf = performance.now();

    if (closed || runState.aborted || runState.discarded || controller?.signal?.aborted) {
      cand.status = 'aborted';
      cand.lastStage = '已中止';
      cand.finishedAt = new Date().toISOString();
      touchRun(runState);
      return;
    }

    cand.startedAt = new Date().toISOString();
    cand.status = 'running';
    cand.lastStage = '正在创建隔离 Worktree…';
    touchRun(runState);

    let unsubscribe = null;
    let lastAssistantText = '';
    let lastStopReason = 'stop';

    try {
      const wt = await worktreeManager.createWorktree({
        repoRoot: run.repoRoot,
        label: `bon-${run.id}-${cand.index + 1}`
      });
      cand.worktreeId = wt.id;
      cand.worktreeBranch = wt.branch;
      cand.worktreePath = wt.path;
      touchRun(runState);

      if (closed || runState.discarded || runState.aborted || controller?.signal?.aborted) {
        cand.status = 'aborted';
        cand.lastStage = '已中止';
        cand.summary = '候选任务在启动阶段已中止。';
        if (runState.discarded && !cand.worktreeRemoved) {
          try {
            await worktreeManager.discardWorktree(wt.id);
            cand.worktreeRemoved = true;
          } catch {
            // Best-effort cleanup; discardRun will also retry.
          }
        }
        return;
      }

      const baseModel = typeof resolveModel === 'function'
        ? resolveModel(cand.modelProfileId, {
            role: 'worker',
            runId: run.id,
            candidateId: cand.id,
            label: cand.label,
            index: cand.index
          })
        : null;

      if (!baseModel || typeof baseModel.stream !== 'function') {
        throw createBestOfNError(
          '模型客户端不可用，无法启动候选 Agent。',
          503,
          'MODEL_UNAVAILABLE'
        );
      }

      cand.modelName = extractModelName(baseModel, cand.modelProfileId);

      const rawThinking = typeof getThinkingLevel === 'function' ? getThinkingLevel() : undefined;
      const thinkingLevel = typeof rawThinking === 'string' && rawThinking.trim()
        ? rawThinking.trim().toLowerCase()
        : undefined;

      const effectiveModel = thinkingLevel !== undefined
        ? {
            model: cand.modelName,
            stream: (opts = {}) => baseModel.stream({
              ...opts,
              reasoningEffort: opts?.reasoningEffort ?? thinkingLevel
            })
          }
        : baseModel;

      const permissionCheck = typeof getPermissionCheck === 'function' ? getPermissionCheck() : null;
      const rawTools = typeof getToolsForCwd === 'function' ? getToolsForCwd(wt.path) : [];
      const candidateTools = buildCandidateTools(rawTools, {
        permissionCheck: typeof permissionCheck === 'function' ? permissionCheck : null,
        candidateId: cand.id,
        runId: run.id,
        worktreePath: wt.path
      });

      const agent = new Agent({
        systemPrompt: buildCandidateSystemPrompt({
          cwd: wt.path,
          label: cand.label,
          strategyPrompt: cand.strategyPrompt
        }),
        model: effectiveModel,
        tools: candidateTools,
        messages: [],
        maxToolRounds: run.maxRounds,
        convertToLlm: defaultConvertToLlm,
        cwd: wt.path
      });
      runState.agents.set(cand.id, agent);

      cand.lastStage = '正在思考…';
      touchRun(runState);

      unsubscribe = agent.subscribe((event) => {
        if (event.type === 'turn_start') {
          cand.rounds = Math.max(cand.rounds + 1, Number(event.round) || 0);
          cand.lastStage = `第 ${cand.rounds} 轮思考…`;
          touchRun(runState);
        } else if (event.type === 'tool_execution_start') {
          cand.toolCount += 1;
          const toolName = typeof event.toolName === 'string' ? event.toolName : '';
          cand.lastStage = toolName ? `正在调用 ${toolName}` : '正在调用工具…';
          touchRun(runState);
        } else if (event.type === 'tool_execution_end') {
          const toolName = typeof event.toolName === 'string' ? event.toolName : '';
          cand.lastStage = toolName
            ? (event.isError ? `${toolName} 失败` : `${toolName} 完成`)
            : (event.isError ? '工具执行失败' : '工具执行完成');
          touchRun(runState);
        } else if (event.type === 'message_end' && event.role === 'assistant' && event.message) {
          const text = contentToText(event.message.content).trim();
          if (text) lastAssistantText = text;
          if (typeof event.message.stopReason === 'string' && event.message.stopReason) {
            lastStopReason = event.message.stopReason;
          }
        }
      });

      const result = await agent.prompt(run.task, { signal: controller.signal });
      const finalText = contentToText(result?.lastAssistantMessage?.content).trim() || lastAssistantText;
      const aborted = Boolean(result?.aborted || controller.signal.aborted || runState.aborted);
      const stopReason = aborted
        ? 'aborted'
        : (result?.lastAssistantMessage?.stopReason || lastStopReason || 'stop');

      cand.status = aborted ? 'aborted' : (stopReason === 'error' ? 'error' : 'done');
      cand.summary = redactSecrets(
        truncateText(
          finalText || (aborted ? '候选任务已中止。' : '(候选 Agent 未返回文本结论)'),
          MAX_SUMMARY_LENGTH
        )
      );
      if (cand.status === 'error') {
        cand.error = cand.summary || '候选 Agent 执行失败';
      }
      cand.lastStage = cand.status === 'done'
        ? '已完成'
        : (cand.status === 'aborted' ? '已中止' : '执行失败');
    } catch (error) {
      const aborted = Boolean(isAbortError(error) || controller?.signal?.aborted || runState.aborted);
      const cleanErrMsg = redactSecrets(error instanceof Error ? error.message : String(error));
      cand.status = aborted ? 'aborted' : 'error';
      cand.error = aborted ? null : cleanErrMsg;
      cand.summary = redactSecrets(
        truncateText(
          lastAssistantText || (aborted ? '候选任务已中止。' : `执行失败: ${cleanErrMsg}`),
          MAX_SUMMARY_LENGTH
        )
      );
      cand.lastStage = aborted ? '已中止' : '执行失败';
    } finally {
      if (typeof unsubscribe === 'function') {
        try {
          unsubscribe();
        } catch {
          // Ignore unsubscribe failures.
        }
      }
      runState.agents.delete(cand.id);

      // Capture worktree diff if worktree was created and run has not been discarded.
      if (cand.worktreeId && !cand.worktreeRemoved && !runState.discarded) {
        try {
          const diffInfo = await worktreeManager.getWorktreeDiff(cand.worktreeId);
          cand.changedFiles = Array.isArray(diffInfo?.changedFiles) ? [...diffInfo.changedFiles] : [];
          cand.diff = typeof diffInfo?.diff === 'string' ? diffInfo.diff : '';
          cand.diffTruncated = Boolean(diffInfo?.truncated);
          cand.stat = typeof diffInfo?.stat === 'string' ? diffInfo.stat : '';
          const stats = countUnifiedDiffStats(cand.diff, cand.stat);
          cand.additions = stats.additions;
          cand.deletions = stats.deletions;
        } catch (diffErr) {
          if (!cand.error && cand.status === 'done') {
            cand.error = redactSecrets(
              `读取 Worktree Diff 失败: ${diffErr instanceof Error ? diffErr.message : String(diffErr)}`
            );
          }
        }
      }

      cand.durationMs = Math.max(0, Math.round(performance.now() - startedPerf));
      cand.finishedAt = new Date().toISOString();
      touchRun(runState);
    }
  };

  /**
   * Start a new Best-of-N run with 2..4 isolated candidates running in parallel.
   * Returns initial snapshot immediately by default (`202`-friendly), or awaits completion when `{ wait: true }`.
   *
   * @param {Object} options
   * @param {string} options.task
   * @param {Array<{ label?: string, modelProfileId?: string | null, strategyPrompt?: string }>} [options.candidates]
   * @param {number} [options.count]
   * @param {number} [options.maxRounds=12]
   * @param {string} [options.repoRoot]
   * @param {boolean} [options.wait=false]
   */
  const startRun = async ({
    task,
    candidates,
    count,
    maxRounds = DEFAULT_MAX_ROUNDS,
    repoRoot,
    wait = false
  } = {}) => {
    if (closed) {
      throw createBestOfNError('Best-of-N manager is closed.', 503, 'MANAGER_CLOSED');
    }

    // Ensure worktree manager is ready before creating a run record.
    getWorktreeMgr();

    if (typeof task !== 'string') {
      throw createBestOfNError('task must be a non-empty string.', 400, 'INVALID_TASK');
    }
    const cleanTask = sanitizeMultilineText(task, MAX_TASK_LENGTH);
    if (!cleanTask) {
      throw createBestOfNError('task must be a non-empty string.', 400, 'INVALID_TASK');
    }

    const normalizedSpecs = normalizeCandidateSpecs(candidates, count);
    const clampedMaxRounds = clampMaxRounds(maxRounds);

    const rawRepoRoot = repoRoot !== undefined && repoRoot !== null && repoRoot !== ''
      ? repoRoot
      : (typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : process.cwd());
    if (typeof rawRepoRoot !== 'string' || !rawRepoRoot.trim() || CONTROL_CHAR_RE.test(rawRepoRoot)) {
      throw createBestOfNError('Invalid repoRoot.', 400, 'INVALID_REPO_ROOT');
    }
    const resolvedRepoRoot = path.resolve(rawRepoRoot.trim());

    const runId = `bon_${randomBytes(6).toString('hex')}`;
    const nowIso = new Date().toISOString();

    const runRecord = {
      id: runId,
      task: cleanTask,
      repoRoot: resolvedRepoRoot,
      maxRounds: clampedMaxRounds,
      status: 'running',
      createdAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null,
      mergedAt: null,
      winnerId: null,
      candidates: normalizedSpecs.map((spec, idx) => ({
        id: `cand_${idx + 1}_${randomBytes(4).toString('hex')}`,
        index: idx,
        label: spec.label,
        modelProfileId: spec.modelProfileId,
        strategyPrompt: spec.strategyPrompt,
        modelName: null,
        status: 'queued',
        worktreeId: null,
        worktreeBranch: null,
        worktreePath: null,
        worktreeRemoved: false,
        rounds: 0,
        toolCount: 0,
        lastStage: '等待启动',
        durationMs: 0,
        changedFiles: [],
        additions: 0,
        deletions: 0,
        diff: '',
        diffTruncated: false,
        stat: '',
        summary: '',
        error: null,
        startedAt: null,
        finishedAt: null
      }))
    };

    const controllers = new Map();
    for (const cand of runRecord.candidates) {
      controllers.set(cand.id, new AbortController());
    }

    const runState = {
      run: runRecord,
      controllers,
      agents: new Map(),
      aborted: false,
      discarded: false,
      completionPromise: null
    };

    runs.set(runId, runState);
    pruneHistoryIfNeeded();

    const completionPromise = Promise.allSettled(
      runRecord.candidates.map((cand) => executeCandidate(runState, cand))
    ).then(() => {
      if (runRecord.status === 'running') {
        const statuses = runRecord.candidates.map((c) => c.status);
        if (runState.discarded) {
          runRecord.status = 'discarded';
        } else if (runState.aborted || statuses.every((s) => s === 'aborted')) {
          runRecord.status = 'aborted';
        } else if (statuses.some((s) => s === 'done')) {
          runRecord.status = 'completed';
        } else {
          runRecord.status = 'failed';
        }
        runRecord.finishedAt = new Date().toISOString();
        touchRun(runState);
      }
    });

    runState.completionPromise = completionPromise;

    if (wait) {
      await completionPromise;
    }

    return snapshotRun(runState);
  };

  /**
   * List all tracked Best-of-N runs, newest first.
   */
  const listRuns = () => {
    return [...runs.values()]
      .sort((a, b) => String(b.run.createdAt).localeCompare(String(a.run.createdAt)))
      .map((state) => snapshotRun(state));
  };

  /**
   * Return a clean deep snapshot of a run by ID, or `null` if not found.
   * @param {string} runId
   */
  const getRun = (runId) => {
    const validRunId = validateBestOfNId(runId, 'INVALID_RUN_ID', 'run id');
    const state = runs.get(validRunId);
    return state ? snapshotRun(state) : null;
  };

  /**
   * Abort all running candidate controllers and agents for a run.
   * @param {string} runId
   */
  const abortRun = async (runId) => {
    const validRunId = validateBestOfNId(runId, 'INVALID_RUN_ID', 'run id');
    const state = runs.get(validRunId);
    if (!state) {
      throw createBestOfNError(`Best-of-N run not found: ${validRunId}`, 404, 'RUN_NOT_FOUND');
    }

    if (state.run.status !== 'running') {
      return {
        ok: true,
        alreadyFinished: true,
        run: snapshotRun(state)
      };
    }

    state.aborted = true;
    const reason = new DOMException('Best-of-N run aborted by user', 'AbortError');
    for (const controller of state.controllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
    }
    for (const agent of state.agents.values()) {
      try {
        agent.abort();
      } catch {
        // Ignore individual agent abort errors.
      }
    }
    for (const cand of state.run.candidates) {
      if (cand.status === 'queued') {
        cand.status = 'aborted';
        cand.lastStage = '已中止';
        cand.finishedAt = new Date().toISOString();
      }
    }
    touchRun(state);

    await awaitWithTimeout(state.completionPromise, ABORT_WAIT_TIMEOUT_MS);

    if (state.run.status === 'running') {
      state.run.status = 'aborted';
      state.run.finishedAt = new Date().toISOString();
      touchRun(state);
    }

    return {
      ok: true,
      run: snapshotRun(state)
    };
  };

  /**
   * Adopt and merge a winning candidate's worktree into the main repository,
   * optionally discarding all losing candidates' worktrees cleanly.
   *
   * @param {string} runId
   * @param {string} candidateId
   * @param {{ message?: string, discardOthers?: boolean }} [options]
   */
  const pickWinner = async (runId, candidateId, { message, discardOthers = true } = {}) => {
    const validRunId = validateBestOfNId(runId, 'INVALID_RUN_ID', 'run id');
    const validCandId = validateBestOfNId(candidateId, 'INVALID_CANDIDATE_ID', 'candidate id');

    const state = runs.get(validRunId);
    if (!state) {
      throw createBestOfNError(`Best-of-N run not found: ${validRunId}`, 404, 'RUN_NOT_FOUND');
    }

    const run = state.run;
    if (run.status === 'running') {
      throw createBestOfNError(
        'Cannot pick a winner while Best-of-N run is still running. Abort or wait for completion first.',
        409,
        'RUN_STILL_RUNNING'
      );
    }
    if (run.status === 'merged') {
      throw createBestOfNError(
        `Best-of-N run ${validRunId} has already merged candidate ${run.winnerId}.`,
        409,
        'RUN_ALREADY_MERGED'
      );
    }
    if (run.status === 'discarded') {
      throw createBestOfNError(
        `Best-of-N run ${validRunId} has already been discarded.`,
        409,
        'RUN_DISCARDED'
      );
    }

    const winner = run.candidates.find((c) => c.id === validCandId);
    if (!winner) {
      throw createBestOfNError(
        `Candidate not found in run ${validRunId}: ${validCandId}`,
        404,
        'CANDIDATE_NOT_FOUND'
      );
    }
    if (!winner.worktreeId || winner.worktreeRemoved) {
      throw createBestOfNError(
        `Candidate ${validCandId} does not have an active worktree to merge.`,
        409,
        'CANDIDATE_NO_WORKTREE'
      );
    }

    let commitMessage;
    if (message !== undefined && message !== null) {
      if (typeof message !== 'string' || message.includes('\0')) {
        throw createBestOfNError('Commit message must be a valid string.', 400, 'INVALID_COMMIT_MESSAGE');
      }
      const trimmed = message.trim().slice(0, MAX_COMMIT_MSG_LENGTH);
      if (trimmed) commitMessage = trimmed;
    }
    if (!commitMessage) {
      commitMessage = `Best-of-N (${run.id}): adopt ${winner.label}`;
    }

    const worktreeManager = getWorktreeMgr();
    const mergeResult = await worktreeManager.mergeWorktree(winner.worktreeId, {
      message: commitMessage,
      deleteAfter: true
    });
    winner.worktreeRemoved = Boolean(mergeResult?.deleted !== false);

    /** @type {Array<{ candidateId: string, worktreeId: string, ok: boolean, error?: string }>} */
    const discarded = [];
    /** @type {string[]} */
    const warnings = [];

    if (discardOthers !== false) {
      for (const other of run.candidates) {
        if (other.id === winner.id || !other.worktreeId || other.worktreeRemoved) continue;
        try {
          await worktreeManager.discardWorktree(other.worktreeId);
          other.worktreeRemoved = true;
          discarded.push({
            candidateId: other.id,
            worktreeId: other.worktreeId,
            ok: true
          });
        } catch (err) {
          if (err?.code === 'WORKTREE_NOT_FOUND') {
            other.worktreeRemoved = true;
            discarded.push({
              candidateId: other.id,
              worktreeId: other.worktreeId,
              ok: true
            });
          } else {
            const msg = redactSecrets(err instanceof Error ? err.message : String(err));
            warnings.push(`Failed to discard ${other.label} (${other.worktreeId}): ${msg}`);
            discarded.push({
              candidateId: other.id,
              worktreeId: other.worktreeId,
              ok: false,
              error: msg
            });
          }
        }
      }
    }

    run.status = 'merged';
    run.winnerId = winner.id;
    run.mergedAt = new Date().toISOString();
    if (!run.finishedAt) run.finishedAt = run.mergedAt;
    touchRun(state);

    return {
      ok: true,
      run: snapshotRun(state),
      mergeResult,
      discarded,
      ...(warnings.length > 0 ? { warnings } : {})
    };
  };

  /**
   * Abort a run (if still running) and discard every candidate's worktree cleanly.
   * @param {string} runId
   */
  const discardRun = async (runId) => {
    const validRunId = validateBestOfNId(runId, 'INVALID_RUN_ID', 'run id');
    const state = runs.get(validRunId);
    if (!state) {
      throw createBestOfNError(`Best-of-N run not found: ${validRunId}`, 404, 'RUN_NOT_FOUND');
    }

    state.discarded = true;
    if (state.run.status === 'running') {
      state.aborted = true;
      const reason = new DOMException('Best-of-N run discarded by user', 'AbortError');
      for (const controller of state.controllers.values()) {
        if (!controller.signal.aborted) {
          controller.abort(reason);
        }
      }
      for (const agent of state.agents.values()) {
        try {
          agent.abort();
        } catch {
          // Ignore individual agent abort errors.
        }
      }
      await awaitWithTimeout(state.completionPromise, ABORT_WAIT_TIMEOUT_MS);
    }

    const worktreeManager = getWorktreeMgr();
    /** @type {Array<{ candidateId: string, worktreeId: string, ok: boolean, error?: string }>} */
    const discarded = [];
    /** @type {string[]} */
    const warnings = [];

    for (const cand of state.run.candidates) {
      if (!cand.worktreeId || cand.worktreeRemoved) continue;
      try {
        await worktreeManager.discardWorktree(cand.worktreeId);
        cand.worktreeRemoved = true;
        discarded.push({
          candidateId: cand.id,
          worktreeId: cand.worktreeId,
          ok: true
        });
      } catch (err) {
        if (err?.code === 'WORKTREE_NOT_FOUND') {
          cand.worktreeRemoved = true;
          discarded.push({
            candidateId: cand.id,
            worktreeId: cand.worktreeId,
            ok: true
          });
        } else {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          warnings.push(`Failed to discard ${cand.label} (${cand.worktreeId}): ${msg}`);
          discarded.push({
            candidateId: cand.id,
            worktreeId: cand.worktreeId,
            ok: false,
            error: msg
          });
        }
      }
    }

    if (state.run.status !== 'merged') {
      state.run.status = 'discarded';
    }
    if (!state.run.finishedAt) {
      state.run.finishedAt = new Date().toISOString();
    }
    touchRun(state);

    return {
      ok: true,
      run: snapshotRun(state),
      discarded,
      ...(warnings.length > 0 ? { warnings } : {})
    };
  };

  /**
   * Abort all running Best-of-N jobs cleanly during runtime shutdown.
   */
  const close = async () => {
    closed = true;
    const reason = new DOMException('Best-of-N manager closing', 'AbortError');
    const pending = [];
    for (const state of runs.values()) {
      if (state.run.status === 'running') {
        state.aborted = true;
        for (const controller of state.controllers.values()) {
          if (!controller.signal.aborted) {
            controller.abort(reason);
          }
        }
        for (const agent of state.agents.values()) {
          try {
            agent.abort();
          } catch {
            // Ignore shutdown abort errors.
          }
        }
        if (state.completionPromise) {
          pending.push(awaitWithTimeout(state.completionPromise, ABORT_WAIT_TIMEOUT_MS));
        }
      }
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  };

  return {
    startRun,
    listRuns,
    getRun,
    abortRun,
    pickWinner,
    discardRun,
    close
  };
}
