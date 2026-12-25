/**
 * Human-in-the-Loop permission modes, tool risk classification, and approval manager.
 *
 * Reuses `DEFAULT_BLOCKED_PATTERNS` / `createSafetyGuardExtension` from
 * `extensions/safety-guard.js` so catastrophic shell commands are blocked even
 * before prompting the user.
 */

import { randomUUID } from 'node:crypto';
import {
  DEFAULT_BLOCKED_PATTERNS,
  createSafetyGuardExtension
} from '../../extensions/safety-guard.js';
import {
  SANDBOX_MODES,
  APPROVAL_POLICIES,
  mapPermissionToCodexPolicy,
  evaluateCommandPolicy
} from './exec-policy.js';

export {
  DEFAULT_BLOCKED_PATTERNS,
  createSafetyGuardExtension,
  SANDBOX_MODES,
  APPROVAL_POLICIES,
  mapPermissionToCodexPolicy,
  evaluateCommandPolicy
};

/**
 * Supported permission modes.
 * @type {ReadonlyArray<'read-only' | 'ask' | 'auto'>}
 */
export const PERMISSION_MODES = Object.freeze(['read-only', 'ask', 'auto']);

const PERMISSION_MODE_SET = new Set(PERMISSION_MODES);
const APPROVAL_DECISIONS = new Set(['allow', 'allow_session', 'deny']);
const SHELL_COMMAND_TOOLS = new Set(['run_command', 'start_background_command']);
const GIT_MUTATING_TOOLS = new Set(['git_stage', 'git_commit', 'git_branch']);
const CDP_MUTATING_TOOLS = new Set([
  'cdp_connect',
  'cdp_disconnect',
  'cdp_navigate',
  'cdp_click',
  'cdp_type',
  'cdp_eval'
]);
const PLAN_ALLOWED_TOOLS = new Set(['todo_write', 'update_plan', 'todo_read', 'submit_plan']);

/**
 * Tools that only inspect state and are always allowed in every mode (including `read-only` and `plan`).
 * @type {Set<string>}
 */
export const READ_ONLY_TOOLS = new Set([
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
  'repo_map',
  'view_image',
  'process_status',
  'list_processes',
  'todo_read',
  'cs_demo_env',
  'cs_demo_list',
  'cs_demo_analyze',
  'cs_demo_highlights',
  'cs_demo_render_plan',
  'cs_demo_probe',
  'cdp_status',
  'cdp_tabs',
  'cdp_snapshot',
  'cdp_screenshot'
]);

/**
 * Tools that create, modify, move, or delete files.
 * @type {Set<string>}
 */
export const MUTATING_FILE_TOOLS = new Set([
  'write',
  'edit',
  'write_text_file',
  'append_text_file',
  'write_json_file',
  'delete_file',
  'move_file'
]);

/**
 * High-risk execution, process, git-mutating, delegation, and rendering tools.
 * @type {Set<string>}
 */
export const HIGH_RISK_TOOLS = new Set([
  'run_command',
  'start_background_command',
  'process_input',
  'process_kill',
  'git_stage',
  'git_commit',
  'git_branch',
  'spawn_subagent',
  'cs_demo_render',
  'cs_demo_compose_bgm',
  'cs_demo_apply_bgm',
  'cdp_connect',
  'cdp_disconnect',
  'cdp_navigate',
  'cdp_click',
  'cdp_type',
  'cdp_eval'
]);

/**
 * Meta/planning/memory tools.
 * `todo_write` and `submit_plan` are allowed in `plan` and `ask` modes;
 * `memory_save` and `memory_delete` are blocked in `read-only`/`plan` modes
 * and require approval in `ask` mode.
 * @type {Set<string>}
 */
export const META_ALWAYS_ALLOWED = new Set([
  'todo_write',
  'submit_plan',
  'memory_save',
  'memory_delete'
]);

const SENSITIVE_KEY_RE = /(?:api[_-]?key|token|secret|password|passwd|authorization|cookie|private[_-]?key|credential)/i;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const BASIC_AUTH_RE = /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi;
const OPENAI_KEY_RE = /\bsk-[A-Za-z0-9_-]{16,}/g;
const GITHUB_TOKEN_RE = /\bghp_[A-Za-z0-9]{20,}/g;
const ENV_SECRET_RE = /([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*)=([^\s"'&]+)/g;

const RISK_LABELS = Object.freeze({
  read: '只读',
  write: '文件写入',
  shell: '命令/高风险操作',
  git: 'Git 修改',
  cdp: '浏览器控制 (CDP)',
  mcp: 'MCP 外部工具',
  meta: '元信息/记忆修改'
});

/**
 * Normalize a raw permission mode string to a valid entry in `PERMISSION_MODES`.
 *
 * @param {unknown} raw
 * @param {'read-only' | 'ask' | 'auto'} [fallback='auto']
 * @returns {'read-only' | 'ask' | 'auto'}
 */
export function normalizePermissionMode(raw, fallback = 'auto') {
  const safeFallback = PERMISSION_MODE_SET.has(fallback) ? fallback : 'auto';
  if (typeof raw !== 'string') return safeFallback;
  const normalized = raw.trim().toLowerCase();
  return PERMISSION_MODE_SET.has(normalized) ? /** @type {'read-only' | 'ask' | 'auto'} */ (normalized) : safeFallback;
}

/**
 * Classify a tool name into a coarse risk category.
 * Unknown tools fail closed as `'shell'`; any `mcp__*` tool returns `'mcp'`.
 *
 * @param {string} toolName
 * @returns {'read' | 'write' | 'shell' | 'git' | 'cdp' | 'mcp' | 'meta'}
 */
export function classifyToolRisk(toolName) {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  if (name.startsWith('mcp__')) return 'mcp';
  if (READ_ONLY_TOOLS.has(name)) return 'read';
  if (META_ALWAYS_ALLOWED.has(name)) return 'meta';
  if (MUTATING_FILE_TOOLS.has(name)) return 'write';
  if (GIT_MUTATING_TOOLS.has(name)) return 'git';
  if (CDP_MUTATING_TOOLS.has(name)) return 'cdp';
  if (HIGH_RISK_TOOLS.has(name)) return 'shell';
  if (name.startsWith('git_')) return 'git';
  return 'shell';
}

/**
 * Redact obvious bearer secrets inside a string and cap its length.
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
function redactAndCapString(text, maxLen) {
  const redacted = text
    .replace(BEARER_TOKEN_RE, 'Bearer [REDACTED]')
    .replace(BASIC_AUTH_RE, 'Basic [REDACTED]')
    .replace(OPENAI_KEY_RE, '[REDACTED]')
    .replace(GITHUB_TOKEN_RE, '[REDACTED]')
    .replace(ENV_SECRET_RE, '$1=[REDACTED]');
  if (redacted.length <= maxLen) return redacted;
  return maxLen > 1 ? `${redacted.slice(0, maxLen - 1)}…` : redacted.slice(0, maxLen);
}

/**
 * Recursively sanitize an arbitrary value for safe, bounded preview serialization.
 * @param {any} value
 * @param {number} maxLen
 * @param {WeakSet<object>} seen
 * @param {number} depth
 * @returns {any}
 */
function sanitizePreviewValue(value, maxLen, seen, depth) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactAndCapString(value, maxLen);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  if (depth >= 5) return Array.isArray(value) ? '[Array]' : '[Object]';

  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.slice(0, 20).map((item) => sanitizePreviewValue(item, maxLen, seen, depth + 1));
    if (value.length > 20) out.push(`…(+${value.length - 20})`);
    return out;
  }

  /** @type {Record<string, any>} */
  const out = {};
  const entries = Object.entries(value);
  for (let i = 0; i < Math.min(entries.length, 30); i += 1) {
    const [key, entryValue] = entries[i];
    out[key] = SENSITIVE_KEY_RE.test(key)
      ? '[REDACTED]'
      : sanitizePreviewValue(entryValue, maxLen, seen, depth + 1);
  }
  if (entries.length > 30) {
    out['…'] = `+${entries.length - 30} keys`;
  }
  return out;
}

/**
 * Produce a bounded, bearer-redacted JSON preview of tool arguments.
 *
 * @param {any} args
 * @param {number} [maxLen=600]
 * @returns {string}
 */
export function truncateArgsPreview(args, maxLen = 600) {
  const limit = Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : 600;
  if (args === undefined) return '{}';

  let serialized;
  try {
    const sanitized = sanitizePreviewValue(args, limit, new WeakSet(), 0);
    serialized = typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized);
  } catch {
    serialized = String(args);
  }

  if (typeof serialized !== 'string') return '';
  return redactAndCapString(serialized, limit);
}

/**
 * Match a shell tool invocation against `DEFAULT_BLOCKED_PATTERNS`.
 * @param {string} toolName
 * @param {any} args
 * @returns {{ id?: string, reason: string } | null}
 */
function matchBlockedCommand(toolName, args) {
  if (!args || typeof args !== 'object') return null;
  let command = '';
  if (SHELL_COMMAND_TOOLS.has(toolName)) {
    command = typeof args.command === 'string' ? args.command : '';
  } else if (toolName === 'process_input') {
    command = typeof args.text === 'string' ? args.text : '';
  } else {
    return null;
  }
  if (!command) return null;

  for (const rule of DEFAULT_BLOCKED_PATTERNS) {
    if (rule.pattern.global || rule.pattern.sticky) {
      rule.pattern.lastIndex = 0;
    }
    if (rule.pattern.test(command)) {
      return rule;
    }
  }
  return null;
}

/**
 * Build a stable map key for a session identifier.
 * @param {string | null | undefined} sessionId
 * @returns {string}
 */
function toSessionKey(sessionId) {
  return sessionId === undefined || sessionId === null || sessionId === ''
    ? '__default__'
    : String(sessionId);
}

/**
 * Invoke an optional event emitter without letting listener failures break approval flow.
 * @param {((event: any) => void) | undefined} emitEvent
 * @param {Record<string, any>} event
 */
function safeEmit(emitEvent, event) {
  if (typeof emitEvent !== 'function') return;
  try {
    emitEvent(event);
  } catch {
    // Ignore downstream observer errors.
  }
}

/**
 * Create a Human-in-the-Loop permission and approval manager.
 *
 * @param {{
 *   initialMode?: string,
 *   approvalTimeoutMs?: number,
 *   allowReadOnlyShell?: boolean,
 *   execPolicyRules?: Array<{ id?: string, decision: 'allow' | 'prompt' | 'forbidden', prefix: string[], reason?: string }>
 * }} [options]
 */
export function createPermissionManager({
  initialMode = 'auto',
  approvalTimeoutMs = 120_000,
  allowReadOnlyShell = false,
  execPolicyRules = []
} = {}) {
  let mode = normalizePermissionMode(initialMode, 'auto');
  const timeoutMs = Number.isFinite(approvalTimeoutMs) && approvalTimeoutMs > 0
    ? approvalTimeoutMs
    : 120_000;
  const defaultAllowReadOnlyShell = Boolean(allowReadOnlyShell);

  /**
   * Clone custom execpolicy prefix rules defensively so external mutations
   * cannot silently change live permission checks.
   * @param {any} rules
   * @returns {Array<{ id?: string, decision: 'allow' | 'prompt' | 'forbidden', prefix: string[], reason?: string }>}
   */
  function cloneExecPolicyRules(rules) {
    if (!Array.isArray(rules)) return [];
    return rules
      .filter((rule) => rule && typeof rule === 'object' && !Array.isArray(rule) && Array.isArray(rule.prefix))
      .map((rule) => ({
        ...rule,
        prefix: [...rule.prefix]
      }));
  }

  let currentExecPolicyRules = cloneExecPolicyRules(execPolicyRules);

  /** @type {Map<string, Set<string>>} */
  const sessionApprovals = new Map();

  /**
   * @type {Map<string, {
   *   requestId: string,
   *   sessionId: string | undefined,
   *   sessionKey: string,
   *   toolName: string,
   *   risk: 'read' | 'write' | 'shell' | 'git' | 'cdp' | 'mcp' | 'meta',
   *   argsPreview: string,
   *   reason: string,
   *   createdAt: string,
   *   settle: (decision: 'allow' | 'allow_session' | 'deny', denyReason?: string) => void
   * }>}
   */
  const pending = new Map();

  /**
   * Return the current default permission mode.
   * @returns {'read-only' | 'ask' | 'auto'}
   */
  function getMode() {
    return mode;
  }

  /**
   * Return the Codex-equivalent `{ sandboxMode, approvalPolicy }` for the current mode.
   * @returns {{ sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access', approvalPolicy: 'untrusted' | 'on-request' | 'never' }}
   */
  function getCodexPolicy() {
    return mapPermissionToCodexPolicy(mode);
  }

  /**
   * Return a defensive copy of the live custom execpolicy prefix rules.
   * @returns {Array<{ id?: string, decision: 'allow' | 'prompt' | 'forbidden', prefix: string[], reason?: string }>}
   */
  function getExecPolicyRules() {
    return cloneExecPolicyRules(currentExecPolicyRules);
  }

  /**
   * Hot-update the live custom execpolicy prefix rules without rebuilding the manager.
   * Throws `TypeError` if `nextRules` is not an array.
   *
   * @param {Array<{ id?: string, decision: 'allow' | 'prompt' | 'forbidden', prefix: string[], reason?: string }>} nextRules
   * @returns {Array<{ id?: string, decision: 'allow' | 'prompt' | 'forbidden', prefix: string[], reason?: string }>}
   */
  function setExecPolicyRules(nextRules) {
    if (!Array.isArray(nextRules)) {
      throw new TypeError('ExecPolicy rules must be an array.');
    }
    currentExecPolicyRules = cloneExecPolicyRules(nextRules);
    return getExecPolicyRules();
  }

  /**
   * Update the current default permission mode.
   * Throws `RangeError` if `nextMode` is not a valid mode.
   *
   * @param {string} nextMode
   * @returns {'read-only' | 'ask' | 'auto'}
   */
  function setMode(nextMode) {
    if (typeof nextMode !== 'string') {
      throw new RangeError(`Invalid permission mode: ${String(nextMode)}. Expected one of: ${PERMISSION_MODES.join(', ')}.`);
    }
    const normalized = nextMode.trim().toLowerCase();
    if (!PERMISSION_MODE_SET.has(normalized)) {
      throw new RangeError(`Invalid permission mode: ${nextMode}. Expected one of: ${PERMISSION_MODES.join(', ')}.`);
    }
    mode = /** @type {'read-only' | 'ask' | 'auto'} */ (normalized);
    return mode;
  }

  /**
   * Clear remembered `allow_session` grants for one session, or all sessions when omitted.
   * @param {string} [sessionId]
   */
  function clearSessionApprovals(sessionId) {
    if (sessionId === undefined) {
      sessionApprovals.clear();
      return;
    }
    sessionApprovals.delete(toSessionKey(sessionId));
  }

  /**
   * List currently pending approval requests (optionally filtered by `sessionId`).
   * @param {string} [sessionId]
   */
  function listPendingApprovals(sessionId) {
    const filterBySession = sessionId !== undefined && sessionId !== null && sessionId !== '';
    const key = filterBySession ? toSessionKey(sessionId) : null;
    const items = [];
    for (const entry of pending.values()) {
      if (key !== null && entry.sessionKey !== key) continue;
      items.push({
        requestId: entry.requestId,
        sessionId: entry.sessionId,
        toolName: entry.toolName,
        risk: entry.risk,
        argsPreview: entry.argsPreview,
        reason: entry.reason,
        createdAt: entry.createdAt
      });
    }
    return items;
  }

  /**
   * Resolve a pending approval request.
   *
   * @param {string} requestId
   * @param {'allow' | 'allow_session' | 'deny'} decision
   * @returns {{ ok: true, requestId: string, decision: 'allow' | 'allow_session' | 'deny' } | { ok: false, reason: string }}
   */
  function resolveApproval(requestId, decision) {
    if (!APPROVAL_DECISIONS.has(decision)) {
      return { ok: false, reason: `无效的审批决定: ${String(decision)}` };
    }
    const entry = pending.get(requestId);
    if (!entry) {
      return { ok: false, reason: '审批请求不存在或已处理' };
    }

    if (decision === 'allow_session') {
      const key = entry.sessionKey;
      if (!sessionApprovals.has(key)) {
        sessionApprovals.set(key, new Set());
      }
      sessionApprovals.get(key).add(entry.toolName);
    }

    entry.settle(decision, decision === 'deny' ? `用户已拒绝执行工具 "${entry.toolName}"。` : undefined);
    return { ok: true, requestId, decision };
  }

  /**
   * Cancel all pending approvals for a session (or all sessions when omitted).
   * @param {string} [sessionId]
   * @returns {number} Number of cancelled requests.
   */
  function cancelSessionPending(sessionId) {
    const cancelAll = sessionId === undefined;
    const key = cancelAll ? null : toSessionKey(sessionId);
    const toCancel = [];
    for (const entry of pending.values()) {
      if (cancelAll || entry.sessionKey === key) {
        toCancel.push(entry);
      }
    }
    for (const entry of toCancel) {
      entry.settle('deny', '会话已关闭或中止，已取消待审批操作。');
    }
    return toCancel.length;
  }

  /**
   * Check permission policy for a tool invocation and await user approval when in `'ask'` mode.
   *
   * @param {{
   *   sessionId?: string,
   *   toolName: string,
   *   args?: any,
   *   mode?: string,
   *   planMode?: boolean,
   *   allowReadOnlyShell?: boolean,
   *   customRules?: Array<{ id?: string, decision: 'allow' | 'prompt' | 'forbidden', prefix: string[], reason?: string }>,
   *   emitEvent?: (event: any) => void,
   *   signal?: AbortSignal
   * }} params
   * @returns {Promise<{ allowed: boolean, decision: 'allow' | 'allow_session' | 'deny', reason?: string }>}
   */
  async function checkAndAwaitApproval({
    sessionId,
    toolName,
    args,
    mode: overrideMode,
    planMode = false,
    allowReadOnlyShell: overrideAllowReadOnlyShell,
    customRules,
    emitEvent,
    signal
  } = {}) {
    const name = typeof toolName === 'string' ? toolName.trim() : '';
    const risk = classifyToolRisk(name);
    const effectiveMode = overrideMode !== undefined
      ? normalizePermissionMode(overrideMode, mode)
      : mode;
    const effectiveAllowReadOnlyShell = overrideAllowReadOnlyShell !== undefined
      ? Boolean(overrideAllowReadOnlyShell)
      : defaultAllowReadOnlyShell;
    const effectiveCustomRules = Array.isArray(customRules)
      ? customRules
      : currentExecPolicyRules;
    const isShellCommandTool = SHELL_COMMAND_TOOLS.has(name);
    const shellCommand = isShellCommandTool && typeof args?.command === 'string' ? args.command : '';

    if (planMode === true) {
      if (READ_ONLY_TOOLS.has(name) || PLAN_ALLOWED_TOOLS.has(name)) {
        return { allowed: true, decision: 'allow' };
      }
      return {
        allowed: false,
        decision: 'deny',
        reason: `当前处于规划模式（plan mode），已阻止工具 "${name}"（${RISK_LABELS[risk]}）。请先使用 submit_plan 提交计划并获批后再执行。`
      };
    }

    if (effectiveMode === 'read-only') {
      if (READ_ONLY_TOOLS.has(name)) {
        return { allowed: true, decision: 'allow' };
      }
      if (isShellCommandTool && effectiveAllowReadOnlyShell) {
        const blocked = matchBlockedCommand(name, args);
        const policy = evaluateCommandPolicy(shellCommand, {
          mode: effectiveMode,
          customRules: effectiveCustomRules
        });
        if (blocked && policy.decision === 'forbidden') {
          return {
            allowed: false,
            decision: 'deny',
            reason: `[safety-guard] blocked by execpolicy: ${blocked.reason}`
          };
        }
        if (blocked) {
          return {
            allowed: false,
            decision: 'deny',
            reason: `[safety-guard] ${blocked.reason}`
          };
        }
        if (policy.decision === 'forbidden') {
          return {
            allowed: false,
            decision: 'deny',
            reason: `blocked by execpolicy: ${policy.reason}`
          };
        }
        if (policy.decision === 'allow') {
          return { allowed: true, decision: 'allow' };
        }
      }
      return {
        allowed: false,
        decision: 'deny',
        reason: `当前处于只读模式（read-only），已阻止工具 "${name}"（${RISK_LABELS[risk]}）。请切换到 ask 或 auto 模式后重试。`
      };
    }

    if (effectiveMode === 'auto') {
      const blocked = matchBlockedCommand(name, args);
      if (isShellCommandTool) {
        const policy = evaluateCommandPolicy(shellCommand, {
          mode: effectiveMode,
          customRules: effectiveCustomRules
        });
        if (blocked && policy.decision === 'forbidden') {
          return {
            allowed: false,
            decision: 'deny',
            reason: `[safety-guard] blocked by execpolicy: ${blocked.reason}`
          };
        }
        if (blocked) {
          return {
            allowed: false,
            decision: 'deny',
            reason: `[safety-guard] ${blocked.reason}`
          };
        }
        if (policy.decision === 'forbidden') {
          return {
            allowed: false,
            decision: 'deny',
            reason: `blocked by execpolicy: ${policy.reason}`
          };
        }
        return { allowed: true, decision: 'allow' };
      }
      if (blocked) {
        return {
          allowed: false,
          decision: 'deny',
          reason: `[safety-guard] ${blocked.reason}`
        };
      }
      return { allowed: true, decision: 'allow' };
    }

    // 'ask' mode
    if (READ_ONLY_TOOLS.has(name) || PLAN_ALLOWED_TOOLS.has(name)) {
      return { allowed: true, decision: 'allow' };
    }

    const blocked = matchBlockedCommand(name, args);
    if (isShellCommandTool) {
      const policy = evaluateCommandPolicy(shellCommand, {
        mode: effectiveMode,
        customRules: effectiveCustomRules
      });
      if (blocked && policy.decision === 'forbidden') {
        return {
          allowed: false,
          decision: 'deny',
          reason: `[safety-guard] blocked by execpolicy: ${blocked.reason}`
        };
      }
      if (blocked) {
        return {
          allowed: false,
          decision: 'deny',
          reason: `[safety-guard] ${blocked.reason}`
        };
      }
      if (policy.decision === 'forbidden') {
        return {
          allowed: false,
          decision: 'deny',
          reason: `blocked by execpolicy: ${policy.reason}`
        };
      }
      if (policy.decision === 'allow') {
        return { allowed: true, decision: 'allow' };
      }
    } else if (blocked) {
      return {
        allowed: false,
        decision: 'deny',
        reason: `[safety-guard] ${blocked.reason}`
      };
    }

    const sessionKey = toSessionKey(sessionId);
    if (sessionApprovals.get(sessionKey)?.has(name)) {
      return { allowed: true, decision: 'allow_session' };
    }

    if (signal?.aborted) {
      return {
        allowed: false,
        decision: 'deny',
        reason: `操作已中止，已取消工具 "${name}" 的审批请求。`
      };
    }

    const requestId = randomUUID();
    const createdAt = new Date().toISOString();
    const argsPreview = truncateArgsPreview(args, 600);
    const reason = `工具 "${name}"（${RISK_LABELS[risk]}）需要你的确认后才能执行。`;

    return new Promise((resolve) => {
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timer;

      const onAbort = () => {
        settle('deny', `操作已中止，已拒绝执行工具 "${name}"。`);
      };

      /**
       * @param {'allow' | 'allow_session' | 'deny'} decision
       * @param {string} [denyReason]
       */
      const settle = (decision, denyReason) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        pending.delete(requestId);
        safeEmit(emitEvent, { type: 'approval_resolved', requestId, decision });

        if (decision === 'allow' || decision === 'allow_session') {
          resolve({ allowed: true, decision });
        } else {
          resolve({
            allowed: false,
            decision: 'deny',
            reason: denyReason || `用户已拒绝执行工具 "${name}"。`
          });
        }
      };

      pending.set(requestId, {
        requestId,
        sessionId,
        sessionKey,
        toolName: name,
        risk,
        argsPreview,
        reason,
        createdAt,
        settle
      });

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        settle('deny', `审批超时（${Math.round(timeoutMs / 1000)} 秒未响应），已自动拒绝工具 "${name}"。`);
      }, timeoutMs);
      timer.unref?.();

      safeEmit(emitEvent, {
        type: 'approval_required',
        requestId,
        sessionId,
        toolName: name,
        risk,
        argsPreview,
        reason,
        createdAt
      });
    });
  }

  return {
    getMode,
    setMode,
    getCodexPolicy,
    getExecPolicyRules,
    setExecPolicyRules,
    clearSessionApprovals,
    listPendingApprovals,
    resolveApproval,
    checkAndAwaitApproval,
    cancelSessionPending,
    truncateArgsPreview
  };
}

/**
 * Build an `ExtensionHost`-compatible extension that enforces permission modes
 * and awaits user approvals via a `tool_call` hook (alongside `safety-guard`).
 *
 * @param {{
 *   permissionManager: ReturnType<typeof createPermissionManager>,
 *   getSessionId?: (payload: any) => string | undefined,
 *   getEmit?: (payload: any) => ((event: any) => void) | undefined,
 *   getPlanMode?: (payload: any) => boolean
 * }} options
 * @returns {(api: { on: Function }) => void}
 */
export function buildApprovalExtension({
  permissionManager,
  getSessionId,
  getEmit,
  getPlanMode
} = {}) {
  if (!permissionManager || typeof permissionManager.checkAndAwaitApproval !== 'function') {
    throw new TypeError('buildApprovalExtension requires a valid permissionManager.');
  }

  return function approvalExtension({ on }) {
    on('tool_call', async (payload) => {
      // Preserve blocks emitted by earlier hooks such as safety-guard.
      if (payload?.block) return undefined;

      const sessionId = typeof getSessionId === 'function' ? getSessionId(payload) : payload?.sessionId;
      const emitEvent = typeof getEmit === 'function' ? getEmit(payload) : payload?.emitEvent;
      const planMode = typeof getPlanMode === 'function' ? Boolean(getPlanMode(payload)) : Boolean(payload?.planMode);
      const toolName = payload?.toolName;
      const args = payload?.args && typeof payload.args === 'object' ? payload.args : {};
      const mode = payload?.permissionMode ?? payload?.mode;
      const signal = payload?.signal;

      const result = await permissionManager.checkAndAwaitApproval({
        sessionId,
        toolName,
        args,
        mode,
        planMode,
        emitEvent,
        signal
      });

      if (!result.allowed) {
        return {
          block: true,
          reason: result.reason || `Tool "${toolName}" denied by permission policy.`
        };
      }

      return undefined;
    });
  };
}
