// Codex protocol event adapter, redacted JSONL rollout exporter, and policy badge formatter.
// Design follows openai/codex (`codex-rs/protocol/src/protocol.rs` & rollout JSONL recorder).
import { redactSecrets, TRACE_SENSITIVE_KEY_RE } from './redaction-trace.js';

const PATCH_TOOLS = new Set(['apply_patch', 'edit', 'write']);
const EXEC_TOOLS = new Set(['run_command', 'start_background_command']);

const DATA_IMAGE_BASE64_RE = /data:(image\/[a-zA-Z0-9.+-]+);base64,[A-Za-z0-9+/=_-]*/gi;
const INLINE_COLON_SECRET_RE = /("?(?:api[_-]?key|x-api-key|x-auth-token|client[_-]?secret|access[_-]?token|refresh[_-]?token|authorization|proxy-authorization|passwd|password)"?\s*:\s*)("([^"]*)"|'([^']*)'|([^\s"',}\]]+))/gi;

const MAX_PREVIEW_CHARS = 500;
const MAX_REDACT_DEPTH = 10;

const MODE_LABELS = {
  agent: 'Agent',
  plan: 'Plan',
  chat: 'Chat',
  review: 'Review',
  ask: 'Ask',
  auto: 'Auto',
  code: 'Code'
};

const SANDBOX_LABELS = {
  'read-only': { label: 'Read-only', short: 'ro' },
  'workspace-write': { label: 'Workspace Write', short: 'ws-rw' },
  'danger-full-access': { label: 'Full Access', short: 'full' }
};

const APPROVAL_LABELS = {
  untrusted: { label: 'Ask Always', short: 'untrusted' },
  'on-failure': { label: 'On Failure', short: 'on-failure' },
  'on-request': { label: 'On Request', short: 'on-request' },
  never: { label: 'No Approval', short: 'auto' }
};

/**
 * Strip `data:image/...;base64,...` blobs and redact inline secrets.
 * @param {unknown} value
 * @param {(text: string) => string} [redactor]
 * @returns {string}
 */
function redactText(value, redactor = redactSecrets) {
  const fn = typeof redactor === 'function' ? redactor : redactSecrets;
  const raw = value === null || value === undefined ? '' : String(value);
  if (!raw) return '';

  const withoutImages = raw.replace(DATA_IMAGE_BASE64_RE, (_, mime) => `[image omitted: ${mime}]`);
  let redacted;
  try {
    redacted = String(fn(withoutImages));
  } catch {
    redacted = redactSecrets(withoutImages);
  }
  // Guard against any base64 image data URI that might remain if a custom redactor threw/altered input.
  redacted = redacted.replace(DATA_IMAGE_BASE64_RE, (_, mime) => `[image omitted: ${mime}]`);

  INLINE_COLON_SECRET_RE.lastIndex = 0;
  redacted = redacted.replace(INLINE_COLON_SECRET_RE, (match, prefix, rawVal, dqVal, sqVal) => {
    const inner = dqVal ?? sqVal ?? rawVal;
    if (/^\[REDACTED\]$/i.test(inner) || /^(?:Bearer|Basic)\s+\[REDACTED\]$/i.test(inner)) {
      return match;
    }
    if (rawVal.startsWith('"') && rawVal.endsWith('"')) return `${prefix}"[REDACTED]"`;
    if (rawVal.startsWith("'") && rawVal.endsWith("'")) return `${prefix}'[REDACTED]'`;
    return `${prefix}[REDACTED]`;
  });

  return redacted;
}

/**
 * Detect whether a plain object represents an embedded/base64 image payload and return its mime type.
 * @param {Record<string, any>} obj
 * @returns {string | null}
 */
function detectImageMime(obj) {
  const type = typeof obj.type === 'string' ? obj.type.toLowerCase() : '';
  const mime = typeof obj.mimeType === 'string'
    ? obj.mimeType
    : typeof obj.mime_type === 'string'
      ? obj.mime_type
      : typeof obj.mediaType === 'string'
        ? obj.mediaType
        : typeof obj.media_type === 'string'
          ? obj.media_type
          : typeof obj.source?.media_type === 'string'
            ? obj.source.media_type
            : '';

  if (type === 'image' || type === 'input_image' || type === 'image_url') {
    if (mime) return mime;
    const urlStr = typeof obj.image_url === 'string'
      ? obj.image_url
      : typeof obj.image_url?.url === 'string'
        ? obj.image_url.url
        : typeof obj.url === 'string'
          ? obj.url
          : '';
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,/i.exec(urlStr);
    return match ? match[1] : 'image/unknown';
  }

  if (mime.toLowerCase().startsWith('image/') && typeof obj.data === 'string') {
    return mime;
  }

  return null;
}

/**
 * Recursively redact strings, image base64 blobs, and sensitive object keys.
 * @param {unknown} value
 * @param {(text: string) => string} [redactor]
 * @param {WeakSet<object>} [seen]
 * @param {number} [depth]
 * @returns {any}
 */
function redactValue(value, redactor = redactSecrets, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value, redactor);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return undefined;
  if (seen.has(value) || depth >= MAX_REDACT_DEPTH) return '[Truncated]';

  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, redactor, seen, depth + 1));
  }

  const obj = /** @type {Record<string, any>} */ (value);
  const imageMime = detectImageMime(obj);
  if (imageMime && (typeof obj.data === 'string' || typeof obj.source?.data === 'string')) {
    return `[image omitted: ${imageMime}]`;
  }
  if (imageMime && (obj.type === 'image_url' || obj.type === 'input_image')) {
    const urlStr = typeof obj.image_url === 'string'
      ? obj.image_url
      : typeof obj.image_url?.url === 'string'
        ? obj.image_url.url
        : typeof obj.url === 'string'
          ? obj.url
          : '';
    if (/^data:image\//i.test(urlStr)) {
      return `[image omitted: ${imageMime}]`;
    }
  }

  /** @type {Record<string, any>} */
  const out = {};
  for (const key of Object.keys(obj)) {
    let raw;
    try {
      raw = obj[key];
    } catch {
      out[key] = '[Unreadable]';
      continue;
    }
    if (TRACE_SENSITIVE_KEY_RE.test(key)) {
      out[key] = '[REDACTED]';
      continue;
    }
    const sanitized = redactValue(raw, redactor, seen, depth + 1);
    if (sanitized !== undefined) {
      out[key] = sanitized;
    }
  }
  return out;
}

/**
 * Safely convert any tool/message content value into displayable text before redaction.
 * @param {unknown} content
 * @param {(text: string) => string} [redactor]
 * @returns {string}
 */
function contentToRedactedText(content, redactor = redactSecrets) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return redactText(content, redactor);
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(redactText(part, redactor));
      } else if (part && typeof part === 'object') {
        const mime = detectImageMime(part);
        if (mime) {
          parts.push(`[image omitted: ${mime}]`);
        } else if (typeof part.text === 'string') {
          parts.push(redactText(part.text, redactor));
        } else {
          parts.push(safeJsonStringify(redactValue(part, redactor)));
        }
      }
    }
    return parts.join('\n');
  }
  if (typeof content === 'object') {
    const mime = detectImageMime(/** @type {Record<string, any>} */ (content));
    if (mime) return `[image omitted: ${mime}]`;
    return safeJsonStringify(redactValue(content, redactor));
  }
  return redactText(content, redactor);
}

/**
 * Convert an arbitrary value to JSON without throwing on circular references.
 * @param {unknown} value
 * @returns {string}
 */
function safeJsonStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value ?? '');
  }
}

/**
 * Truncate already-redacted text to a compact preview string.
 * @param {string} text
 * @param {number} [maxLen]
 * @returns {string}
 */
function truncatePreview(text, maxLen = MAX_PREVIEW_CHARS) {
  const normalized = String(text ?? '').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 1))}…`;
}

/**
 * Preserve finite numeric values (including explicit `0`); coerce invalid/missing values to `null`.
 * @param {unknown} value
 * @returns {number | null}
 */
function toFiniteNumberOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

/**
 * Normalize an event timestamp into an ISO-8601 string.
 * @param {unknown} value
 * @returns {string}
 */
function toIsoTimestamp(value) {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return new Date().toISOString();
}

/**
 * Classify a tool name into a Codex protocol event family.
 * @param {string} toolName
 * @param {Record<string, any>} event
 * @returns {'patch' | 'exec' | 'mcp' | 'generic'}
 */
function classifyTool(toolName, event = {}) {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  if (PATCH_TOOLS.has(name)) return 'patch';
  if (EXEC_TOOLS.has(name)) return 'exec';
  if (name.startsWith('mcp__') || Boolean(event?.isMcp) || Boolean(event?.mcpServer) || Boolean(event?.serverName)) {
    return 'mcp';
  }
  return 'generic';
}

/**
 * Parse Q's `mcp__<server>__<tool>` naming convention into `{ server, tool }`.
 * @param {string} toolName
 * @param {Record<string, any>} event
 * @returns {{ server: string, tool: string }}
 */
function parseMcpInvocation(toolName, event = {}) {
  const explicitServer = typeof event?.mcpServer === 'string'
    ? event.mcpServer
    : typeof event?.serverName === 'string'
      ? event.serverName
      : '';
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  if (name.startsWith('mcp__')) {
    const rest = name.slice(5);
    const sepIdx = rest.indexOf('__');
    if (sepIdx !== -1) {
      return {
        server: explicitServer || rest.slice(0, sepIdx) || 'mcp',
        tool: rest.slice(sepIdx + 2) || name
      };
    }
  }
  return {
    server: explicitServer || 'mcp',
    tool: name || 'unknown'
  };
}

/**
 * Normalize a sandbox mode/policy into a Codex-compatible `sandbox_policy` object.
 * @param {unknown} sandboxMode
 * @returns {Record<string, any>}
 */
function normalizeSandboxPolicy(sandboxMode) {
  if (sandboxMode && typeof sandboxMode === 'object' && !Array.isArray(sandboxMode)) {
    return redactValue(sandboxMode);
  }
  const normalized = typeof sandboxMode === 'string' && sandboxMode.trim()
    ? sandboxMode.trim().toLowerCase()
    : 'workspace-write';
  if (normalized === 'workspace-write') {
    return { type: 'workspace-write', network_access: false };
  }
  return { type: normalized };
}

/**
 * Normalize an approval policy string.
 * @param {unknown} approvalPolicy
 * @returns {string}
 */
function normalizeApprovalPolicy(approvalPolicy) {
  if (typeof approvalPolicy === 'string' && approvalPolicy.trim()) {
    return approvalPolicy.trim().toLowerCase();
  }
  return 'on-request';
}

/**
 * Extract patch target summary metadata from patch/edit/write tool arguments.
 * @param {string} toolName
 * @param {any} args
 * @returns {Record<string, any>}
 */
function extractPatchChanges(toolName, args) {
  if (!args || typeof args !== 'object') return {};
  const changes = {};
  const targetPath = typeof args.path === 'string'
    ? args.path
    : typeof args.filePath === 'string'
      ? args.filePath
      : typeof args.file_path === 'string'
        ? args.file_path
        : '';
  if (targetPath) {
    changes[redactText(targetPath)] = {
      type: toolName === 'write' ? 'update' : 'modify'
    };
  }
  return changes;
}

/**
 * Safely read a property from an untrusted event object.
 * @param {any} obj
 * @param {string} key
 * @returns {any}
 */
function safeGet(obj, key) {
  try {
    return obj?.[key];
  } catch {
    return undefined;
  }
}

/**
 * Map a Q runtime/agent-loop event into a Codex-compatible protocol event.
 * Returns `null` cleanly for unknown or malformed events (never throws).
 * @param {any} qEvent
 * @param {{ turnId?: string | number | null, cwd?: string | null, sandboxMode?: string | Record<string, any> | null, approvalPolicy?: string | null }} [options]
 * @returns {Record<string, any> | null}
 */
export function mapToCodexEvent(qEvent, { turnId, cwd, sandboxMode, approvalPolicy } = {}) {
  try {
    if (!qEvent || typeof qEvent !== 'object' || Array.isArray(qEvent)) return null;
    const type = safeGet(qEvent, 'type');
    if (typeof type !== 'string' || !type) return null;

    const resolvedTurnId = turnId ?? safeGet(qEvent, 'turnId') ?? safeGet(qEvent, 'round') ?? null;
    const resolvedCwd = typeof cwd === 'string' && cwd.trim()
      ? redactText(cwd)
      : (typeof safeGet(qEvent, 'cwd') === 'string' ? redactText(safeGet(qEvent, 'cwd')) : null);

    switch (type) {
      case 'agent_start': {
        const out = {
          type: 'task_started',
          ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
          ...(safeGet(qEvent, 'sessionId') ? { session_id: String(safeGet(qEvent, 'sessionId')) } : {}),
          ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
          ...(sandboxMode !== undefined ? { sandbox_policy: normalizeSandboxPolicy(sandboxMode) } : {}),
          ...(approvalPolicy !== undefined ? { approval_policy: normalizeApprovalPolicy(approvalPolicy) } : {})
        };
        return out;
      }

      case 'message_update': {
        const nested = safeGet(qEvent, 'assistantMessageEvent');
        const deltaType = typeof safeGet(nested, 'type') === 'string'
          ? safeGet(nested, 'type')
          : '';
        const rawDelta = safeGet(nested, 'delta');
        if (deltaType === 'text_delta') {
          return {
            type: 'agent_message_delta',
            ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
            delta: redactText(rawDelta ?? '')
          };
        }
        if (deltaType === 'thinking_delta') {
          return {
            type: 'agent_reasoning_delta',
            ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
            delta: redactText(rawDelta ?? '')
          };
        }
        return null;
      }

      case 'tool_execution_start': {
        const toolName = typeof safeGet(qEvent, 'toolName') === 'string' ? safeGet(qEvent, 'toolName') : '';
        const callId = safeGet(qEvent, 'toolCallId') ?? safeGet(qEvent, 'call_id') ?? '';
        const args = redactValue(safeGet(qEvent, 'args') ?? {});
        const kind = classifyTool(toolName, qEvent);

        if (kind === 'patch') {
          return {
            type: 'patch_apply_begin',
            call_id: String(callId),
            ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
            tool_name: toolName,
            changes: extractPatchChanges(toolName, args),
            args
          };
        }
        if (kind === 'exec') {
          const commandSource = args && typeof args === 'object' ? (args.command ?? args.cmd ?? '') : '';
          const commandCwd = args && typeof args === 'object' && typeof args.cwd === 'string'
            ? args.cwd
            : resolvedCwd;
          return {
            type: 'exec_command_begin',
            call_id: String(callId),
            ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
            tool_name: toolName,
            command: typeof commandSource === 'string' ? commandSource : safeJsonStringify(commandSource),
            ...(commandCwd ? { cwd: commandCwd } : {}),
            args
          };
        }
        if (kind === 'mcp') {
          const { server, tool } = parseMcpInvocation(toolName, qEvent);
          return {
            type: 'mcp_tool_call_begin',
            call_id: String(callId),
            ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
            tool_name: toolName,
            invocation: { server, tool, arguments: args }
          };
        }
        return {
          type: 'tool_call_begin',
          call_id: String(callId),
          ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
          tool_name: toolName,
          args
        };
      }

      case 'tool_execution_end': {
        const toolName = typeof safeGet(qEvent, 'toolName') === 'string' ? safeGet(qEvent, 'toolName') : '';
        const callId = safeGet(qEvent, 'toolCallId') ?? safeGet(qEvent, 'call_id') ?? '';
        const isError = Boolean(safeGet(qEvent, 'isError'));
        const details = safeGet(qEvent, 'details');
        const durationCandidate = toFiniteNumberOrNull(safeGet(qEvent, 'durationMs'))
          ?? toFiniteNumberOrNull(safeGet(details, 'durationMs'));
        const durationMs = durationCandidate !== null ? Math.max(0, Math.round(durationCandidate)) : null;
        const resultText = contentToRedactedText(safeGet(qEvent, 'result'));
        const preview = truncatePreview(resultText);
        const kind = classifyTool(toolName, qEvent);

        const base = {
          call_id: String(callId),
          ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
          tool_name: toolName,
          isError,
          durationMs,
          preview,
          summary: preview
        };

        if (kind === 'patch') {
          return {
            type: 'patch_apply_end',
            ...base,
            success: !isError
          };
        }
        if (kind === 'exec') {
          const exitCode = toFiniteNumberOrNull(safeGet(qEvent, 'exitCode'))
            ?? toFiniteNumberOrNull(safeGet(details, 'exitCode'));
          return {
            type: 'exec_command_end',
            ...base,
            ...(exitCode !== null ? { exit_code: exitCode } : {})
          };
        }
        if (kind === 'mcp') {
          const { server, tool } = parseMcpInvocation(toolName, qEvent);
          return {
            type: 'mcp_tool_call_end',
            ...base,
            invocation: { server, tool }
          };
        }
        return {
          type: 'tool_call_end',
          ...base
        };
      }

      case 'approval_request':
      case 'approval_required': {
        const command = safeGet(qEvent, 'command');
        const argsPreview = safeGet(qEvent, 'argsPreview');
        return {
          type: 'exec_approval_request',
          ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
          call_id: String(safeGet(qEvent, 'requestId') ?? safeGet(qEvent, 'toolCallId') ?? safeGet(qEvent, 'call_id') ?? ''),
          tool_name: typeof safeGet(qEvent, 'toolName') === 'string' ? safeGet(qEvent, 'toolName') : '',
          ...(command !== undefined ? { command: contentToRedactedText(command) } : {}),
          ...(argsPreview !== undefined ? { args_preview: contentToRedactedText(argsPreview) } : {}),
          ...(safeGet(qEvent, 'risk') !== undefined ? { risk: String(safeGet(qEvent, 'risk')) } : {}),
          ...(safeGet(qEvent, 'reason') !== undefined ? { reason: redactText(safeGet(qEvent, 'reason')) } : {}),
          ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
          ...(approvalPolicy !== undefined ? { approval_policy: normalizeApprovalPolicy(approvalPolicy) } : {})
        };
      }

      case 'plan_update':
      case 'todo_update':
      case 'plan_submitted': {
        const items = Array.isArray(safeGet(qEvent, 'items'))
          ? safeGet(qEvent, 'items').map((item) => redactValue(item))
          : Array.isArray(safeGet(qEvent, 'plan')?.steps)
            ? safeGet(qEvent, 'plan').steps.map((step) => redactValue(step))
            : [];
        const rawExplanation = safeGet(qEvent, 'explanation') ?? safeGet(qEvent, 'plan')?.title;
        return {
          type: 'plan_update',
          ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
          ...(typeof rawExplanation === 'string' ? { explanation: redactText(rawExplanation) } : {}),
          plan: items,
          items
        };
      }

      case 'loop_warning': {
        return {
          type: 'warning',
          ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
          message: redactText(safeGet(qEvent, 'message') ?? ''),
          ...(safeGet(qEvent, 'toolName') ? { tool_name: String(safeGet(qEvent, 'toolName')) } : {}),
          ...(toFiniteNumberOrNull(safeGet(qEvent, 'count')) !== null ? { count: toFiniteNumberOrNull(safeGet(qEvent, 'count')) } : {}),
          ...(safeGet(qEvent, 'reason') ? { reason: String(safeGet(qEvent, 'reason')) } : {})
        };
      }

      case 'llm_trace': {
        const traceCandidate = safeGet(qEvent, 'trace');
        const trace = traceCandidate && typeof traceCandidate === 'object' ? traceCandidate : qEvent;
        const promptTokens = toFiniteNumberOrNull(safeGet(trace, 'promptTokens') ?? safeGet(trace, 'input_tokens'));
        const completionTokens = toFiniteNumberOrNull(safeGet(trace, 'completionTokens') ?? safeGet(trace, 'output_tokens'));
        const rawCached = safeGet(trace, 'cachedTokens')
          ?? safeGet(trace, 'cacheReadTokens')
          ?? safeGet(trace, 'cached_input_tokens');
        const cachedTokens = toFiniteNumberOrNull(rawCached);
        const totalTokens = toFiniteNumberOrNull(safeGet(trace, 'totalTokens') ?? safeGet(trace, 'total_tokens'))
          ?? (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
        const explicitCacheReported = safeGet(trace, 'cacheReported');
        const cacheReported = typeof explicitCacheReported === 'boolean'
          ? explicitCacheReported
          : cachedTokens !== null;
        const retryCount = toFiniteNumberOrNull(safeGet(trace, 'retryCount')) ?? 0;
        const httpStatus = toFiniteNumberOrNull(safeGet(trace, 'httpStatus'));
        const cacheRate = toFiniteNumberOrNull(safeGet(trace, 'cacheRate'));
        const rawError = safeGet(trace, 'error');

        return {
          type: 'token_count',
          ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
          ...(safeGet(trace, 'id') ? { trace_id: String(safeGet(trace, 'id')) } : {}),
          ...(toFiniteNumberOrNull(safeGet(trace, 'round')) !== null ? { round: toFiniteNumberOrNull(safeGet(trace, 'round')) } : {}),
          ...(safeGet(trace, 'model') ? { model: String(safeGet(trace, 'model')) } : {}),
          promptTokens,
          completionTokens,
          totalTokens,
          cachedTokens,
          cacheRate,
          cacheReported,
          retryCount,
          httpStatus,
          ...(toFiniteNumberOrNull(safeGet(trace, 'durationMs')) !== null ? { durationMs: toFiniteNumberOrNull(safeGet(trace, 'durationMs')) } : {}),
          ...(toFiniteNumberOrNull(safeGet(trace, 'ttftMs')) !== null ? { ttftMs: toFiniteNumberOrNull(safeGet(trace, 'ttftMs')) } : {}),
          ...(toFiniteNumberOrNull(safeGet(trace, 'tps')) !== null ? { tps: toFiniteNumberOrNull(safeGet(trace, 'tps')) } : {}),
          ...(safeGet(trace, 'stopReason') ? { stop_reason: String(safeGet(trace, 'stopReason')) } : {}),
          ...(rawError !== null && rawError !== undefined ? { error: redactText(rawError) } : {}),
          info: {
            total_token_usage: {
              input_tokens: promptTokens,
              output_tokens: completionTokens,
              cached_input_tokens: cachedTokens,
              total_tokens: totalTokens
            }
          }
        };
      }

      case 'subagent_start': {
        return {
          type: 'collab_agent_start',
          ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
          agent_id: String(safeGet(qEvent, 'subagentId') ?? safeGet(qEvent, 'agentId') ?? ''),
          ...(safeGet(qEvent, 'role') ? { role: String(safeGet(qEvent, 'role')) } : {}),
          ...(safeGet(qEvent, 'model') ? { model: String(safeGet(qEvent, 'model')) } : {}),
          ...(safeGet(qEvent, 'task') !== undefined ? { task: redactText(safeGet(qEvent, 'task')) } : {}),
          ...(toFiniteNumberOrNull(safeGet(qEvent, 'startedAt')) !== null ? { startedAt: toFiniteNumberOrNull(safeGet(qEvent, 'startedAt')) } : {})
        };
      }

      case 'subagent_progress': {
        return {
          type: 'collab_agent_progress',
          ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
          agent_id: String(safeGet(qEvent, 'subagentId') ?? safeGet(qEvent, 'agentId') ?? ''),
          ...(safeGet(qEvent, 'stage') ? { stage: String(safeGet(qEvent, 'stage')) } : {}),
          ...(safeGet(qEvent, 'toolName') ? { tool_name: String(safeGet(qEvent, 'toolName')) } : {}),
          ...(toFiniteNumberOrNull(safeGet(qEvent, 'toolCount')) !== null ? { toolCount: toFiniteNumberOrNull(safeGet(qEvent, 'toolCount')) } : {}),
          ...(safeGet(qEvent, 'statusText') !== undefined ? { status_text: redactText(safeGet(qEvent, 'statusText')) } : {})
        };
      }

      case 'subagent_end': {
        const isError = Boolean(safeGet(qEvent, 'isError'));
        return {
          type: 'collab_agent_end',
          ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
          agent_id: String(safeGet(qEvent, 'subagentId') ?? safeGet(qEvent, 'agentId') ?? ''),
          ...(safeGet(qEvent, 'status') ? { status: String(safeGet(qEvent, 'status')) } : {}),
          ...(toFiniteNumberOrNull(safeGet(qEvent, 'durationMs')) !== null ? { durationMs: toFiniteNumberOrNull(safeGet(qEvent, 'durationMs')) } : {}),
          ...(toFiniteNumberOrNull(safeGet(qEvent, 'toolCount')) !== null ? { toolCount: toFiniteNumberOrNull(safeGet(qEvent, 'toolCount')) } : {}),
          ...(safeGet(qEvent, 'summary') !== undefined ? { summary: truncatePreview(redactText(safeGet(qEvent, 'summary'))) } : {}),
          isError
        };
      }

      case 'agent_end': {
        const aborted = Boolean(safeGet(qEvent, 'aborted')) || safeGet(qEvent, 'stopReason') === 'aborted';
        const rawError = safeGet(qEvent, 'error');
        const hasError = Boolean(rawError) || Boolean(safeGet(qEvent, 'isError')) || safeGet(qEvent, 'stopReason') === 'error';

        if (aborted || hasError) {
          return {
            type: 'turn_aborted',
            ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
            reason: aborted ? 'interrupted' : 'error',
            aborted,
            ...(rawError !== undefined && rawError !== null ? { error: redactText(rawError) } : {}),
            ...(safeGet(qEvent, 'sessionId') ? { session_id: String(safeGet(qEvent, 'sessionId')) } : {}),
            ...(safeGet(qEvent, 'leafId') ? { leaf_id: String(safeGet(qEvent, 'leafId')) } : {})
          };
        }

        const metrics = safeGet(qEvent, 'metrics');
        return {
          type: 'task_complete',
          ...(resolvedTurnId !== null ? { turn_id: resolvedTurnId } : {}),
          ...(safeGet(qEvent, 'sessionId') ? { session_id: String(safeGet(qEvent, 'sessionId')) } : {}),
          ...(safeGet(qEvent, 'leafId') ? { leaf_id: String(safeGet(qEvent, 'leafId')) } : {}),
          ...(safeGet(qEvent, 'limitReached') !== undefined ? { limitReached: Boolean(safeGet(qEvent, 'limitReached')) } : {}),
          ...(safeGet(qEvent, 'limitReason') !== undefined ? { limitReason: safeGet(qEvent, 'limitReason') } : {}),
          ...(metrics && typeof metrics === 'object' ? { metrics: redactValue(metrics) } : {})
        };
      }

      default:
        return null;
    }
  } catch {
    return null;
  }
}

/**
 * Normalize message content parts into redacted Codex `response_item` content blocks.
 * @param {unknown} content
 * @param {string} partType
 * @param {(text: string) => string} redactor
 * @returns {Array<{ type: string, text: string }>}
 */
function buildMessageContentParts(content, partType, redactor) {
  const text = contentToRedactedText(content, redactor);
  if (!text) return [];
  return [{ type: partType, text }];
}

/**
 * Build a Codex-compatible, secret-redacted JSONL rollout transcript.
 * @param {{ id?: string, cwd?: string, mode?: string, model?: string, timestamp?: string | number }} [sessionMeta]
 * @param {Array<Record<string, any>>} [entries]
 * @param {{ sandboxMode?: string | Record<string, any>, approvalPolicy?: string, redactor?: (text: string) => string }} [options]
 * @returns {string}
 */
export function buildRolloutJsonl(sessionMeta = {}, entries = [], { sandboxMode, approvalPolicy, redactor } = {}) {
  const redactFn = typeof redactor === 'function' ? redactor : redactSecrets;
  const meta = sessionMeta && typeof sessionMeta === 'object' ? sessionMeta : {};
  const metaTs = toIsoTimestamp(meta.timestamp ?? meta.createdAt);
  const resolvedCwd = redactText(meta.cwd ?? '', redactFn);
  const resolvedModel = typeof meta.model === 'string' ? meta.model : '';
  const resolvedMode = typeof meta.mode === 'string' && meta.mode.trim() ? meta.mode.trim() : 'agent';
  const resolvedApproval = normalizeApprovalPolicy(approvalPolicy ?? meta.approvalPolicy ?? meta.approval_policy);
  const resolvedSandbox = normalizeSandboxPolicy(sandboxMode ?? meta.sandboxMode ?? meta.sandbox_policy);

  const lines = [];
  lines.push(JSON.stringify({
    timestamp: metaTs,
    type: 'session_meta',
    payload: {
      id: meta.id ? String(meta.id) : 'default',
      cwd: resolvedCwd,
      mode: resolvedMode,
      model: resolvedModel,
      originator: 'Q'
    }
  }));

  lines.push(JSON.stringify({
    timestamp: metaTs,
    type: 'turn_context',
    payload: {
      cwd: resolvedCwd,
      approval_policy: resolvedApproval,
      sandbox_policy: resolvedSandbox,
      model: resolvedModel
    }
  }));

  const stats = {
    item_count: 0,
    user_messages: 0,
    assistant_messages: 0,
    tool_calls: 0,
    tool_outputs: 0
  };
  let sawClosingEvent = false;

  const list = Array.isArray(entries) ? entries : [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const entryTs = toIsoTimestamp(entry.timestamp ?? entry.ts ?? metaTs);

    if (entry.type === 'response_item' || entry.type === 'event_msg' || entry.type === 'turn_context') {
      const sanitizedPayload = redactValue(entry.payload ?? {}, redactFn);
      if (entry.type === 'event_msg' && (sanitizedPayload?.type === 'task_complete' || sanitizedPayload?.type === 'turn_aborted')) {
        sawClosingEvent = true;
      }
      lines.push(JSON.stringify({
        timestamp: entryTs,
        type: entry.type,
        payload: sanitizedPayload
      }));
      stats.item_count += 1;
      continue;
    }

    if (entry.role === 'user') {
      const contentParts = buildMessageContentParts(entry.content, 'input_text', redactFn);
      if (Array.isArray(entry.attachments)) {
        for (const att of entry.attachments) {
          if (!att || typeof att !== 'object') continue;
          const mime = detectImageMime(att);
          if (mime) {
            contentParts.push({ type: 'input_text', text: `[image omitted: ${mime}]` });
          }
        }
      }
      lines.push(JSON.stringify({
        timestamp: entryTs,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: contentParts
        }
      }));
      stats.user_messages += 1;
      stats.item_count += 1;
      continue;
    }

    if (entry.role === 'assistant') {
      if (typeof entry.thinking === 'string' && entry.thinking.trim()) {
        lines.push(JSON.stringify({
          timestamp: entryTs,
          type: 'response_item',
          payload: {
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: redactText(entry.thinking, redactFn) }]
          }
        }));
        stats.item_count += 1;
      }

      const contentParts = buildMessageContentParts(entry.content, 'output_text', redactFn);
      const toolCalls = Array.isArray(entry.toolCalls) ? entry.toolCalls : [];
      if (contentParts.length > 0 || toolCalls.length === 0) {
        lines.push(JSON.stringify({
          timestamp: entryTs,
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: contentParts
          }
        }));
        stats.assistant_messages += 1;
        stats.item_count += 1;
      }

      for (const call of toolCalls) {
        if (!call || typeof call !== 'object') continue;
        const rawArgs = call.arguments ?? call.args ?? {};
        const argsStr = typeof rawArgs === 'string'
          ? redactText(rawArgs, redactFn)
          : safeJsonStringify(redactValue(rawArgs, redactFn));
        lines.push(JSON.stringify({
          timestamp: entryTs,
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: String(call.name ?? call.toolName ?? ''),
            call_id: String(call.id ?? call.call_id ?? call.toolCallId ?? ''),
            arguments: argsStr
          }
        }));
        stats.tool_calls += 1;
        stats.item_count += 1;
      }
      continue;
    }

    if (entry.role === 'toolResult' || entry.type === 'function_call_output') {
      const outputText = contentToRedactedText(entry.output ?? entry.content ?? entry.result ?? '', redactFn);
      lines.push(JSON.stringify({
        timestamp: entryTs,
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: String(entry.toolCallId ?? entry.call_id ?? ''),
          output: outputText,
          ...(entry.isError !== undefined ? { is_error: Boolean(entry.isError) } : {})
        }
      }));
      stats.tool_outputs += 1;
      stats.item_count += 1;
      continue;
    }

    if (entry.type === 'function_call') {
      const rawArgs = entry.arguments ?? entry.args ?? {};
      const argsStr = typeof rawArgs === 'string'
        ? redactText(rawArgs, redactFn)
        : safeJsonStringify(redactValue(rawArgs, redactFn));
      lines.push(JSON.stringify({
        timestamp: entryTs,
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: String(entry.name ?? entry.toolName ?? ''),
          call_id: String(entry.call_id ?? entry.toolCallId ?? entry.id ?? ''),
          arguments: argsStr
        }
      }));
      stats.tool_calls += 1;
      stats.item_count += 1;
      continue;
    }

    const mappedEvent = mapToCodexEvent(entry, {
      cwd: resolvedCwd,
      sandboxMode: resolvedSandbox,
      approvalPolicy: resolvedApproval
    });
    if (mappedEvent) {
      const redactedEvent = redactValue(mappedEvent, redactFn);
      if (redactedEvent.type === 'task_complete' || redactedEvent.type === 'turn_aborted') {
        sawClosingEvent = true;
      }
      lines.push(JSON.stringify({
        timestamp: entryTs,
        type: 'event_msg',
        payload: redactedEvent
      }));
      stats.item_count += 1;
    }
  }

  if (!sawClosingEvent) {
    lines.push(JSON.stringify({
      timestamp: toIsoTimestamp(),
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        ...stats
      }
    }));
  }

  return lines.join('\n');
}

/**
 * Return compact badge label metadata for UI/CLI policy diagnostics.
 * @param {{ mode?: string, sandboxMode?: string, approvalPolicy?: string }} [options]
 * @returns {{
 *   mode: string,
 *   sandboxMode: string,
 *   approvalPolicy: string,
 *   label: string,
 *   shortLabel: string,
 *   tone: 'safe' | 'caution' | 'danger',
 *   readOnly: boolean,
 *   requiresApproval: boolean
 * }}
 */
export function formatPolicyBadge({ mode = 'agent', sandboxMode = 'workspace-write', approvalPolicy = 'on-request' } = {}) {
  const normalizedMode = typeof mode === 'string' && mode.trim() ? mode.trim().toLowerCase() : 'agent';
  const normalizedSandbox = typeof sandboxMode === 'string' && sandboxMode.trim()
    ? sandboxMode.trim().toLowerCase()
    : 'workspace-write';
  const normalizedApproval = normalizeApprovalPolicy(approvalPolicy);

  const modeLabel = MODE_LABELS[normalizedMode]
    ?? (normalizedMode.charAt(0).toUpperCase() + normalizedMode.slice(1));
  const sandboxMeta = SANDBOX_LABELS[normalizedSandbox] ?? { label: normalizedSandbox, short: normalizedSandbox };
  const approvalMeta = APPROVAL_LABELS[normalizedApproval] ?? { label: normalizedApproval, short: normalizedApproval };

  const readOnly = normalizedSandbox === 'read-only';
  const requiresApproval = normalizedApproval !== 'never';
  const tone = normalizedSandbox === 'danger-full-access' || (!readOnly && !requiresApproval)
    ? 'danger'
    : readOnly
      ? 'safe'
      : 'caution';

  return {
    mode: normalizedMode,
    sandboxMode: normalizedSandbox,
    approvalPolicy: normalizedApproval,
    label: `${modeLabel} · ${sandboxMeta.label} · ${approvalMeta.label}`,
    shortLabel: `${sandboxMeta.short}/${approvalMeta.short}`,
    tone,
    readOnly,
    requiresApproval
  };
}
