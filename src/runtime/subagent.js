// Isolated child Agent runner and `spawn_subagent` tool definition.
import { randomUUID } from 'node:crypto';
import { Agent } from '../core/agent.js';
import { defaultConvertToLlm } from '../core/context.js';

const DEFAULT_MAX_ROUNDS = 12;
const MAX_ALLOWED_ROUNDS = 25;
const SUBAGENT_TOOL_NAME = 'spawn_subagent';
const MAX_TASK_EVENT_LENGTH = 240;
const MAX_SUMMARY_EVENT_LENGTH = 500;

/**
 * Truncate text cleanly for telemetry payloads and compact history details.
 * @param {any} value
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
 * Generate a compact unique identifier for a subagent execution.
 * @returns {string}
 */
function generateSubagentId() {
  return `sub_${randomUUID().slice(0, 12)}`;
}

/**
 * Strict allowlist of read-only tools exposed to `'research'` subagents.
 * Excludes file mutations, shell commands, git writes, MCP tools, rendering,
 * memory writes, planning mutations, and `spawn_subagent`.
 */
const RESEARCH_READ_ONLY_TOOLS = new Set([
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
  'cs_demo_env',
  'cs_demo_list',
  'cs_demo_analyze',
  'cs_demo_highlights',
  'cs_demo_render_plan',
  'cs_demo_probe'
]);

/**
 * Convert message content into plain text.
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
 * Clamp `maxRounds` into `[1, 25]` with default `12`.
 * @param {any} value
 * @returns {number}
 */
function clampMaxRounds(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_MAX_ROUNDS;
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_MAX_ROUNDS;
  return Math.min(MAX_ALLOWED_ROUNDS, Math.max(1, Math.floor(num)));
}

/**
 * Determine whether a tool is strictly read-only for the `'research'` role.
 * @param {string} toolName
 * @returns {boolean}
 */
function isResearchAllowedTool(toolName) {
  if (!toolName || toolName === SUBAGENT_TOOL_NAME) return false;
  if (toolName.startsWith('mcp__')) return false;
  return RESEARCH_READ_ONLY_TOOLS.has(toolName);
}

/**
 * Build a concise system prompt tailored to the subagent role.
 * @param {'research' | 'worker'} role
 * @param {string} cwd
 * @returns {string}
 */
function buildSubagentSystemPrompt(role, cwd) {
  const workspaceLine = cwd ? `Workspace: ${cwd}` : '';
  if (role === 'worker') {
    return [
      'You are an isolated worker subagent executing a focused subtask for a parent agent.',
      workspaceLine,
      '- Complete only the assigned task using the available tools.',
      '- Do not ask the user follow-up questions; report any blocker clearly.',
      '- End with a concise, factual summary of changes made, checks run, and remaining issues.'
    ].filter(Boolean).join('\n');
  }

  return [
    'You are an isolated read-only research subagent investigating a focused question for a parent agent.',
    workspaceLine,
    '- Only inspect and gather facts using the provided read-only tools; do not attempt to modify files or run commands.',
    '- Verify claims directly from tool outputs and cite exact file paths or symbols.',
    '- End with a concise, structured summary containing only the findings needed by the parent agent.'
  ].filter(Boolean).join('\n');
}

/**
 * Normalize a permission check callback return value into `{ allowed, reason }`.
 * Supports boolean, `{ allowed, reason }`, `{ allow, reason }`, or `{ block/cancelled, reason }`.
 * @param {any} result
 * @param {string} toolName
 * @returns {{ allowed: boolean, reason: string }}
 */
function normalizePermissionDecision(result, toolName) {
  const defaultReason = `子 Agent 工具调用 "${toolName}" 被权限策略拒绝。`;
  if (result === false) {
    return { allowed: false, reason: defaultReason };
  }
  if (result && typeof result === 'object') {
    if (result.allowed === false || result.allow === false || result.block === true || result.cancelled === true) {
      return {
        allowed: false,
        reason: typeof result.reason === 'string' && result.reason.trim()
          ? result.reason.trim()
          : defaultReason
      };
    }
  }
  return { allowed: true, reason: '' };
}

/**
 * Filter and wrap tools for a child agent:
 * - Always excludes `spawn_subagent` (prevents fork bombs).
 * - `'research'` keeps only strict read-only tools (excludes mutating, shell, git write, MCP).
 * - `'worker'` keeps all non-recursive tools and routes mutating calls through `permissionCheck` if provided.
 *
 * @param {Array<import('../ai/types.js').ToolDefinition>} rawTools
 * @param {{ role: 'research' | 'worker', nextDepth: number, permissionCheck: Function | null, parentSessionId?: string }} options
 */
function buildChildTools(rawTools, { role, nextDepth, permissionCheck, parentSessionId }) {
  if (!Array.isArray(rawTools)) return [];

  /** @type {Array<import('../ai/types.js').ToolDefinition>} */
  const wrapped = [];

  for (const tool of rawTools) {
    if (!tool || typeof tool.name !== 'string' || typeof tool.execute !== 'function') continue;
    const toolName = tool.name.trim();
    if (!toolName || toolName === SUBAGENT_TOOL_NAME) continue;

    if (role === 'research' && !isResearchAllowedTool(toolName)) {
      continue;
    }

    const requiresPermissionCheck = role === 'worker' && !isResearchAllowedTool(toolName) && typeof permissionCheck === 'function';

    wrapped.push({
      name: toolName,
      label: tool.label,
      description: tool.description,
      promptSnippet: tool.promptSnippet,
      parameters: tool.parameters,
      execute: async (args, toolCtx = {}) => {
        const nextCtx = {
          ...toolCtx,
          ...(parentSessionId !== undefined && parentSessionId !== null && parentSessionId !== ''
            ? { sessionId: parentSessionId }
            : {}),
          subagentDepth: nextDepth,
          subagentRole: role
        };

        if (requiresPermissionCheck) {
          let decision;
          try {
            decision = await permissionCheck(toolName, args, nextCtx);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            return {
              content: `子 Agent 权限检查失败 (${toolName}): ${msg}`,
              details: { blocked: true, toolName, role, error: msg },
              isError: true
            };
          }

          const normalized = normalizePermissionDecision(decision, toolName);
          if (!normalized.allowed) {
            return {
              content: normalized.reason,
              details: { blocked: true, toolName, role },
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
 * Check whether an error represents an abort.
 * @param {any} error
 * @returns {boolean}
 */
function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

/**
 * Create the `spawn_subagent` tool for delegating isolated subtasks to a child `Agent`.
 * Supports role-based model routing (`getModel(role, modelProfileId)`), optional Git worktree
 * isolation (`isolateWorktree: true`), parallel execution for read-only / worktree-isolated
 * subtasks, and live per-subagent abort control via `activeSubagents`.
 *
 * @param {Object} options
 * @param {(role?: 'research' | 'worker', profileId?: string | null) => { stream: (opts: any) => AsyncIterable<any>, model?: string, name?: string } | null | undefined} options.getModel
 * @param {() => Array<import('../ai/types.js').ToolDefinition>} options.getTools
 * @param {(cwd: string) => Array<import('../ai/types.js').ToolDefinition>} [options.getToolsForCwd]
 * @param {() => string} [options.getWorkspaceRoot]
 * @param {() => string | undefined} [options.getThinkingLevel]
 * @param {() => (((toolName: string, args: any, ctx: any) => any) | null | undefined)} [options.getPermissionCheck]
 * @param {(ctx: any) => (((event: Record<string, any>) => void) | null | undefined)} [options.getEmit]
 * @param {any} [options.worktreeManager]
 * @param {Map<string, any>} [options.activeSubagents]
 * @param {number} [options.maxDepth=1]
 * @returns {import('../ai/types.js').ToolDefinition}
 */
export function createSubagentTool({
  getModel,
  getTools,
  getToolsForCwd,
  getWorkspaceRoot,
  getThinkingLevel,
  getPermissionCheck,
  getEmit,
  worktreeManager,
  activeSubagents,
  maxDepth = 1
} = {}) {
  const effectiveMaxDepth = Number.isFinite(Number(maxDepth))
    ? Math.max(0, Math.floor(Number(maxDepth)))
    : 1;

  return {
    name: SUBAGENT_TOOL_NAME,
    label: 'Spawn Subagent',
    description: 'Run an isolated child agent to complete a focused subtask without polluting the parent conversation history. Supports read-only research (can run in parallel) or worker subtasks (optionally isolated inside an automatic Git worktree via `isolateWorktree: true`).',
    promptSnippet: 'spawn_subagent: Delegate a focused research (read-only, parallel-safe) or worker (optional Git worktree isolation) subtask to an isolated child agent.',
    parameters: {
      type: 'object',
      properties: {
        role: {
          type: 'string',
          enum: ['research', 'worker'],
          description: 'Child agent role: "research" (default, read-only tools only) or "worker" (workspace tools excluding nested spawn_subagent; mutating calls route through permission checks).'
        },
        task: {
          type: 'string',
          description: 'Clear, self-contained task prompt describing what the child agent should do and what summary to return.'
        },
        isolateWorktree: {
          type: 'boolean',
          description: 'Optional (worker role): create a dedicated isolated Git worktree for this subtask so edits never touch the main working tree and multiple workers can run in parallel safely.'
        },
        modelProfileId: {
          type: 'string',
          description: 'Optional saved model profile ID to use for this subagent instead of the default/routed model.'
        },
        maxRounds: {
          type: 'number',
          minimum: 1,
          maximum: MAX_ALLOWED_ROUNDS,
          description: `Optional max tool-call rounds for the child agent (default: ${DEFAULT_MAX_ROUNDS}, capped at ${MAX_ALLOWED_ROUNDS}).`
        }
      },
      required: ['task'],
      additionalProperties: false
    },
    execute: async (args = {}, ctx = {}) => {
      const startedAt = performance.now();
      const startedEpochMs = Date.now();
      const emit = (payload) => {
        if (typeof getEmit !== 'function') return;
        try {
          const emitFn = getEmit(ctx);
          if (typeof emitFn === 'function') {
            emitFn(payload);
          }
        } catch {
          // Telemetry errors must never disrupt subagent execution.
        }
      };

      const rawRole = args?.role === undefined || args?.role === null || args?.role === ''
        ? 'research'
        : String(args.role).trim().toLowerCase();

      if (rawRole !== 'research' && rawRole !== 'worker') {
        return {
          content: `无效的子 Agent role: "${rawRole}"，仅支持 "research" 或 "worker"。`,
          details: { role: rawRole, rounds: 0, toolCalls: 0, durationMs: 0, stopReason: 'error' },
          isError: true
        };
      }
      /** @type {'research' | 'worker'} */
      const role = rawRole;

      const task = typeof args?.task === 'string' ? args.task.trim() : '';
      if (!task) {
        return {
          content: '子 Agent task 不能为空。',
          details: { role, rounds: 0, toolCalls: 0, durationMs: 0, stopReason: 'error' },
          isError: true
        };
      }

      const currentDepth = Number.isFinite(Number(ctx?.subagentDepth))
        ? Math.max(0, Math.floor(Number(ctx.subagentDepth)))
        : 0;

      if (currentDepth >= effectiveMaxDepth) {
        return {
          content: `已达到子 Agent 最大递归深度 (${effectiveMaxDepth})，禁止继续嵌套调用。`,
          details: {
            role,
            rounds: 0,
            toolCalls: 0,
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
            stopReason: 'max_depth'
          },
          isError: true
        };
      }

      const subagentId = generateSubagentId();
      const truncatedTask = truncateText(task, MAX_TASK_EVENT_LENGTH);

      if (ctx?.signal?.aborted) {
        const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
        const content = '子 Agent 任务在启动前已中止。';
        const summary = truncateText(content, MAX_SUMMARY_EVENT_LENGTH);
        emit({
          type: 'subagent_start',
          subagentId,
          task: truncatedTask,
          role,
          startedAt: startedEpochMs
        });
        emit({
          type: 'subagent_end',
          subagentId,
          status: 'aborted',
          durationMs,
          toolCount: 0,
          summary,
          isError: true
        });
        return {
          content,
          details: {
            subagentId,
            status: 'aborted',
            role,
            rounds: 0,
            toolCalls: 0,
            toolCount: 0,
            durationMs,
            summary,
            stopReason: 'aborted'
          },
          isError: true
        };
      }

      const requestedProfileId = typeof args?.modelProfileId === 'string' && args.modelProfileId.trim()
        ? args.modelProfileId.trim()
        : null;
      const baseModel = typeof getModel === 'function' ? getModel(role, requestedProfileId) : null;
      if (!baseModel || typeof baseModel.stream !== 'function') {
        return {
          content: '子 Agent 启动失败：模型客户端不可用。',
          details: {
            role,
            rounds: 0,
            toolCalls: 0,
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
            stopReason: 'error'
          },
          isError: true
        };
      }

      const modelName = typeof baseModel?.model === 'string' && baseModel.model.trim()
        ? baseModel.model.trim()
        : (typeof baseModel?.name === 'string' && baseModel.name.trim() ? baseModel.name.trim() : undefined);

      const maxRounds = clampMaxRounds(args?.maxRounds);
      let cwd = ctx?.cwd || (typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : '') || process.cwd();
      const isolateWorktree = Boolean(args?.isolateWorktree) && role === 'worker';
      /** @type {{ id: string, branch: string, path: string } | null} */
      let isolatedWorktree = null;

      if (isolateWorktree) {
        if (!worktreeManager || typeof worktreeManager.createWorktree !== 'function') {
          return {
            content: '子 Agent 无法启用 Git Worktree 隔离：当前工作区未启用 worktreeManager。',
            details: {
              subagentId,
              status: 'error',
              role,
              rounds: 0,
              toolCalls: 0,
              durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
              stopReason: 'error'
            },
            isError: true
          };
        }
        try {
          const wt = await worktreeManager.createWorktree({
            repoRoot: cwd,
            label: `subagent-${subagentId}: ${truncatedTask.slice(0, 80)}`
          });
          isolatedWorktree = { id: wt.id, branch: wt.branch, path: wt.path };
          cwd = wt.path;
        } catch (wtErr) {
          const msg = wtErr instanceof Error ? wtErr.message : String(wtErr);
          return {
            content: `创建子 Agent 隔离 Worktree 失败: ${msg}`,
            details: {
              subagentId,
              status: 'error',
              role,
              rounds: 0,
              toolCalls: 0,
              durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
              stopReason: 'error'
            },
            isError: true
          };
        }
      }

      const rawThinking = typeof getThinkingLevel === 'function' ? getThinkingLevel() : undefined;
      const thinkingLevel = typeof rawThinking === 'string' && rawThinking.trim()
        ? rawThinking.trim().toLowerCase()
        : undefined;
      const permissionCheck = typeof getPermissionCheck === 'function' ? getPermissionCheck() : null;
      const parentSessionId = ctx?.sessionId;
      const availableTools = (isolatedWorktree && typeof getToolsForCwd === 'function')
        ? getToolsForCwd(cwd)
        : (typeof getTools === 'function' ? getTools() : []);
      const childTools = buildChildTools(availableTools, {
        role,
        nextDepth: currentDepth + 1,
        permissionCheck: typeof permissionCheck === 'function' ? permissionCheck : null,
        parentSessionId
      });

      const childModel = thinkingLevel !== undefined
        ? {
            stream: (opts = {}) => baseModel.stream({
              ...opts,
              reasoningEffort: opts?.reasoningEffort ?? thinkingLevel
            })
          }
        : baseModel;

      const childAgent = new Agent({
        systemPrompt: buildSubagentSystemPrompt(role, cwd),
        model: childModel,
        tools: childTools,
        messages: [],
        maxToolRounds: maxRounds,
        convertToLlm: defaultConvertToLlm,
        cwd
      });

      // Linked AbortController so callers can abort this individual subagent without killing the parent run
      const childController = new AbortController();
      const onParentAbort = () => childController.abort(ctx?.signal?.reason || new DOMException('Parent aborted', 'AbortError'));
      if (ctx?.signal) {
        if (ctx.signal.aborted) onParentAbort();
        else ctx.signal.addEventListener('abort', onParentAbort, { once: true });
      }
      if (activeSubagents instanceof Map) {
        activeSubagents.set(subagentId, {
          subagentId,
          sessionId: parentSessionId || null,
          role,
          task: truncatedTask,
          model: modelName || null,
          worktreeId: isolatedWorktree?.id || null,
          worktreeBranch: isolatedWorktree?.branch || null,
          startedAt: startedEpochMs,
          abort: () => {
            if (childController.signal.aborted) return false;
            childController.abort(new DOMException('Subagent aborted by user', 'AbortError'));
            childAgent.abort();
            return true;
          }
        });
      }

      let rounds = 0;
      let toolCalls = 0;
      let lastAssistantText = '';
      let lastStopReason = 'stop';
      /** @type {Array<{ toolName: string, isError: boolean }>} */
      const traceSteps = [];

      emit({
        type: 'subagent_start',
        subagentId,
        task: truncatedTask,
        role,
        ...(modelName ? { model: modelName } : {}),
        ...(isolatedWorktree ? { worktreeId: isolatedWorktree.id, worktreeBranch: isolatedWorktree.branch } : {}),
        startedAt: startedEpochMs
      });

      const unsubscribe = childAgent.subscribe((event) => {
        if (event.type === 'turn_start') {
          rounds = Math.max(rounds + 1, Number(event.round) || 0);
          emit({
            type: 'subagent_progress',
            subagentId,
            stage: 'turn_start',
            toolCount: toolCalls,
            statusText: `第 ${rounds} 轮思考…`
          });
        } else if (event.type === 'tool_execution_start') {
          toolCalls += 1;
          const toolName = typeof event.toolName === 'string' ? event.toolName : undefined;
          emit({
            type: 'subagent_progress',
            subagentId,
            stage: 'tool_start',
            ...(toolName ? { toolName } : {}),
            toolCount: toolCalls,
            statusText: toolName ? `正在调用 ${toolName}` : '正在调用工具…'
          });
        } else if (event.type === 'tool_execution_end') {
          const toolName = typeof event.toolName === 'string' ? event.toolName : undefined;
          if (toolName && traceSteps.length < 40) {
            traceSteps.push({ toolName, isError: Boolean(event.isError) });
          }
          emit({
            type: 'subagent_progress',
            subagentId,
            stage: 'tool_end',
            ...(toolName ? { toolName } : {}),
            toolCount: toolCalls,
            statusText: toolName
              ? (event.isError ? `${toolName} 失败` : `${toolName} 完成`)
              : (event.isError ? '工具执行失败' : '工具执行完成')
          });
        } else if (event.type === 'message_end' && event.role === 'assistant' && event.message) {
          const text = contentToText(event.message.content).trim();
          if (text) lastAssistantText = text;
          if (typeof event.message.stopReason === 'string' && event.message.stopReason) {
            lastStopReason = event.message.stopReason;
          }
        }
      });

      const buildWorktreeSummary = async () => {
        if (!isolatedWorktree || !worktreeManager || typeof worktreeManager.getWorktreeDiff !== 'function') {
          return null;
        }
        try {
          const diffInfo = await worktreeManager.getWorktreeDiff(isolatedWorktree.id);
          const rawFiles = Array.isArray(diffInfo?.changedFiles)
            ? diffInfo.changedFiles
            : (Array.isArray(diffInfo?.files) ? diffInfo.files : []);
          return {
            worktreeId: isolatedWorktree.id,
            worktreeBranch: isolatedWorktree.branch,
            worktreePath: isolatedWorktree.path,
            changedFiles: rawFiles.map((f) => (typeof f === 'string' ? f : (f?.path || String(f)))).filter(Boolean),
            diffPreview: typeof diffInfo?.diff === 'string' ? diffInfo.diff.slice(0, 4000) : ''
          };
        } catch {
          return {
            worktreeId: isolatedWorktree.id,
            worktreeBranch: isolatedWorktree.branch,
            worktreePath: isolatedWorktree.path,
            changedFiles: [],
            diffPreview: ''
          };
        }
      };

      const cleanupEmptyWorktreeOnFailure = async (wtSummary) => {
        if (!isolatedWorktree || !worktreeManager || typeof worktreeManager.discardWorktree !== 'function') {
          return false;
        }
        const changed = Array.isArray(wtSummary?.changedFiles) ? wtSummary.changedFiles : [];
        if (changed.length > 0) return false;
        try {
          await worktreeManager.discardWorktree(isolatedWorktree.id);
          return true;
        } catch {
          return false;
        }
      };

      try {
        const result = await childAgent.prompt(task, { signal: childController.signal });
        const finalText = contentToText(result?.lastAssistantMessage?.content).trim() || lastAssistantText;
        const stopReason = result?.aborted || childController.signal.aborted
          ? 'aborted'
          : (result?.lastAssistantMessage?.stopReason || lastStopReason || 'stop');
        const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
        const status = stopReason === 'aborted'
          ? 'aborted'
          : (stopReason === 'error' ? 'error' : 'done');
        const isError = status !== 'done';
        let wtSummary = await buildWorktreeSummary();
        if (isError && wtSummary && (await cleanupEmptyWorktreeOnFailure(wtSummary))) {
          wtSummary = null;
        }

        let content = finalText
          || (stopReason === 'aborted'
            ? '子 Agent 任务已中止。'
            : '(子 Agent 未返回文本结论)');
        if (wtSummary) {
          const fileCount = wtSummary.changedFiles.length;
          content += `\n\n[Worktree 隔离分支: ${wtSummary.worktreeBranch} (${wtSummary.worktreeId}) · 变更文件 ${fileCount} 个]`;
        }
        const summary = truncateText(content, MAX_SUMMARY_EVENT_LENGTH);

        emit({
          type: 'subagent_end',
          subagentId,
          status,
          durationMs,
          toolCount: toolCalls,
          ...(modelName ? { model: modelName } : {}),
          ...(wtSummary ? { worktreeId: wtSummary.worktreeId, worktreeBranch: wtSummary.worktreeBranch, changedFiles: wtSummary.changedFiles } : {}),
          summary,
          isError
        });

        return {
          content,
          details: {
            subagentId,
            status,
            role,
            ...(modelName ? { model: modelName } : {}),
            rounds,
            toolCalls,
            toolCount: toolCalls,
            durationMs,
            summary,
            stopReason,
            steps: traceSteps,
            ...(wtSummary || {})
          },
          isError
        };
      } catch (error) {
        const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
        const message = error instanceof Error ? error.message : String(error);
        const aborted = isAbortError(error) || Boolean(childController.signal.aborted);
        const exceededLimit = /tool-call limit/i.test(message);
        const stopReason = aborted ? 'aborted' : (exceededLimit ? 'max_rounds' : 'error');
        const status = aborted ? 'aborted' : 'error';
        const wtSummary = await buildWorktreeSummary();

        const content = aborted
          ? (lastAssistantText ? `${lastAssistantText}\n\n[子 Agent 已中止]` : '子 Agent 任务已中止。')
          : exceededLimit
            ? (lastAssistantText
              ? `${lastAssistantText}\n\n[子 Agent 已达到最大工具调用轮数 (${maxRounds})]`
              : `子 Agent 已达到最大工具调用轮数 (${maxRounds})。`)
            : `子 Agent 执行失败: ${message}`;
        const summary = truncateText(content, MAX_SUMMARY_EVENT_LENGTH);

        emit({
          type: 'subagent_end',
          subagentId,
          status,
          durationMs,
          toolCount: toolCalls,
          ...(modelName ? { model: modelName } : {}),
          ...(wtSummary ? { worktreeId: wtSummary.worktreeId, worktreeBranch: wtSummary.worktreeBranch, changedFiles: wtSummary.changedFiles } : {}),
          summary,
          isError: true
        });

        return {
          content,
          details: {
            subagentId,
            status,
            role,
            ...(modelName ? { model: modelName } : {}),
            rounds,
            toolCalls,
            toolCount: toolCalls,
            durationMs,
            summary,
            stopReason,
            steps: traceSteps,
            ...(wtSummary || {})
          },
          isError: true
        };
      } finally {
        unsubscribe();
        if (ctx?.signal) {
          ctx.signal.removeEventListener('abort', onParentAbort);
        }
        if (activeSubagents instanceof Map) {
          activeSubagents.delete(subagentId);
        }
      }
    }
  };
}
