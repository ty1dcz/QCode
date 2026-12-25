// Layer 3: AgentRuntime — integrates config, AI client, agent core, JSONL session tree/store,
// AGENTS.md prompt loading, uploads/vision hydration, and modular tools/extensions.
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { createUserMessage } from '../ai/types.js';
import { ModelClient } from '../ai/model-client.js';
import { createCompactingTransform, defaultConvertToLlm, estimateTokens } from '../core/context.js';
import { Agent } from '../core/agent.js';
import { SessionTree } from './session-tree.js';
import { createSessionStore, SqliteSessionStore } from './session-store.js';
import { openAppDatabase } from './sqlite-db.js';
import { createMemoryRepository, createRenderJobStore } from './sqlite-store.js';
import { createMemoryExtension, formatMemoriesPromptSection } from './memory.js';
import { assembleSystemPrompt, loadContextFiles } from './prompt-loader.js';
import { createSkillsExtension } from './skills.js';
import { createTools } from '../tools/index.js';
import { hydrateAttachmentsForLlm, stripInlineDataForStorage } from './uploads.js';
import {
  PERMISSION_MODES,
  createPermissionManager,
  buildApprovalExtension,
  createSafetyGuardExtension
} from './permissions.js';
import { createCheckpointStore, captureToolBefore, captureToolAfter } from './checkpoints.js';
import { createProcessManager } from './process-manager.js';
import { SESSION_WORK_MODES, createPlanTodoManager, createPlanTodoTools } from './plan-todo.js';
import { createMcpManager } from './mcp-client.js';
import { createSubagentTool } from './subagent.js';
import { findRipgrepBinary } from '../tools/pack-coding.js';
import { buildExtractiveSummary, estimatePromptTokens, shouldAutoCompact, summarizeWithLlm } from './compactor.js';
import { resolveSearchProvider, SEARCH_PROVIDERS } from '../tools/pack-web.js';
import { DEFAULT_CDP_ENDPOINT, createCdpManager, validateCdpEndpoint } from '../tools/pack-cdp.js';
import { createUsageTracker } from './usage-tracker.js';
import { sealSecret, openSecret } from './secret-box.js';
import { createLspManager } from './lsp-client.js';
import { parseUnifiedDiffHunks, applySingleHunkRevert } from './hunk-patcher.js';
import {
  createAutomationManager,
  isRetryableModelError as baseIsRetryableModelError,
  probeOptionalRuntimeCapabilities
} from './automation.js';

const RUNTIME_RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const RUNTIME_RETRYABLE_STATUS_RE = /\b(?:408|429|500|502|503|504)\b/;
const RUNTIME_RETRYABLE_MESSAGE_RE = /terminated|fetch[\s_-]*failed|econnreset|etimedout|epipe|socket[\s_-]*hang[\s_-]*up|und_err_|other[\s_-]*side[\s_-]*closed|idle[\s_-]*timeout|rate[\s_-]*limit|overloaded|timeout|timed[\s_-]*out/i;
const RUNTIME_RETRYABLE_CODE_RE = /^(?:ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR_[A-Z0-9_]*)$/i;

/**
 * Resolve a non-zero token cap for `createCompactingTransform`, falling back to
 * 78% of the active model's context window when `compactTokenThreshold` is 0/unset.
 * @param {number | null | undefined} contextWindowTokens
 * @param {number | null | undefined} compactTokenThreshold
 * @returns {number}
 */
function resolveCompactMaxTokens(contextWindowTokens, compactTokenThreshold) {
  const ctxWindow = Math.max(1, Math.floor(Number(contextWindowTokens) || 128000));
  const rawThreshold = Number(compactTokenThreshold) || 0;
  if (rawThreshold > 0) {
    return Math.min(Math.floor(rawThreshold), ctxWindow);
  }
  return Math.max(1, Math.floor(ctxWindow * 0.78));
}

/**
 * Classify transient provider/network errors eligible for fallback retry.
 * Extends `automation.js`'s classifier with stream drops and HTTP 408 while walking `error.cause`.
 * @param {unknown} err
 * @returns {boolean}
 */
function isRetryableModelError(err) {
  if (baseIsRetryableModelError(err)) return true;
  if (!err) return false;
  if (typeof err === 'string') {
    return RUNTIME_RETRYABLE_STATUS_RE.test(err) || RUNTIME_RETRYABLE_MESSAGE_RE.test(err);
  }
  if (typeof err !== 'object') return false;
  const seen = new Set();
  let cur = /** @type {Record<string, any> | null | undefined} */ (err);
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    for (const status of [cur.status, cur.statusCode, cur.httpStatus, cur.response?.status]) {
      const num = Number(status);
      if (Number.isInteger(num) && RUNTIME_RETRYABLE_STATUSES.has(num)) return true;
    }
    for (const code of [cur.code, cur.errno]) {
      if (typeof code === 'string' && RUNTIME_RETRYABLE_CODE_RE.test(code.trim())) return true;
    }
    for (const text of [cur.name, cur.message, cur.error?.message]) {
      if (typeof text === 'string' && text && (RUNTIME_RETRYABLE_STATUS_RE.test(text) || RUNTIME_RETRYABLE_MESSAGE_RE.test(text))) {
        return true;
      }
    }
    cur = cur.cause;
  }
  return false;
}

/**
 * Enrich bare `terminated` / `fetch failed` error messages with `error.cause` code/message when absent.
 * @param {any} error
 * @returns {string}
 */
function formatRuntimeErrorMessage(error) {
  const base = String(error?.message ?? error ?? 'Unknown error').trim() || 'Unknown error';
  const lower = base.toLowerCase();
  if (lower === 'terminated' || lower === 'fetch failed') {
    const causeCode = typeof error?.cause?.code === 'string' ? error.cause.code.trim() : '';
    const causeMsg = typeof error?.cause?.message === 'string' ? error.cause.message.trim() : '';
    const details = [];
    if (causeCode && !lower.includes(causeCode.toLowerCase())) {
      details.push(causeCode);
    }
    if (causeMsg && !lower.includes(causeMsg.toLowerCase()) && causeMsg.toLowerCase() !== causeCode.toLowerCase()) {
      details.push(causeMsg);
    }
    if (details.length > 0) {
      return `${base} (${details.join(': ')})`;
    }
  }
  return base;
}

const VALID_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const META_MODEL_SETTINGS_KEY = 'model_settings';
const META_MODEL_PROFILES_KEY = 'model_profiles';
const META_WORKSPACES_KEY = 'workspaces';
const META_ACTIVE_WORKSPACE_KEY = 'active_workspace_id';
const META_PERMISSION_MODE_KEY = 'permission_mode';
const META_WEB_SEARCH_CONFIG_KEY = 'web_search_config';
const META_CDP_CONFIG_KEY = 'cdp_config';
const META_RUNTIME_SETTINGS_KEY = 'runtime_settings';
const MAX_SESSION_TRACES = 100;
const MIN_MAX_TOOL_ROUNDS = 10;
const MAX_MAX_TOOL_ROUNDS = 200;
const LEGACY_ALIAS_TOOLS = new Set(['read_text_file', 'write_text_file']);
const TRACE_SENSITIVE_KEY_RE = /^(?:api[_-]?key|x-api-key|x-auth-token|authorization|proxy-authorization|bearer|cookie|set-cookie|secret|password|passwd|credential|auth[_-]?header|token|access[_-]?token|refresh[_-]?token)$/i;
const MEMORY_BLOCK_STRIP_RE = /\n*<long_term_memory>\nSaved cross-session facts and user preferences\.[\s\S]*?<\/long_term_memory>\n*/g;
const CONTEXT_FILES_SECTION_RE = /\n*## Project Instructions \(AGENTS\.md\)\n[\s\S]*$/;
const TOOL_PACK_LOOKUP = new Map([
  ['read', 'core'],
  ['write', 'core'],
  ['edit', 'core'],
  ['apply_patch', 'core'],
  ['run_command', 'core'],
  ['tool_search', 'meta'],
  ['list_files', 'files'],
  ['search_files', 'files'],
  ['append_text_file', 'files'],
  ['get_file_info', 'files'],
  ['git_status', 'files'],
  ['git_diff', 'files'],
  ['read_text_file', 'legacy'],
  ['write_text_file', 'legacy'],
  ['glob', 'coding'],
  ['delete_file', 'coding'],
  ['move_file', 'coding'],
  ['start_background_command', 'coding'],
  ['process_status', 'coding'],
  ['process_input', 'coding'],
  ['process_kill', 'coding'],
  ['list_processes', 'coding'],
  ['git_log', 'coding'],
  ['git_blame', 'coding'],
  ['git_branch', 'coding'],
  ['git_stage', 'coding'],
  ['git_commit', 'coding'],
  ['web_fetch', 'web'],
  ['web_search', 'web'],
  ['get_weather', 'web'],
  ['get_current_time', 'data'],
  ['calculator', 'data'],
  ['read_json_file', 'data'],
  ['write_json_file', 'data'],
  ['read_csv_file', 'data'],
  ['sqlite_query', 'data'],
  ['get_diagnostics', 'intel'],
  ['find_symbols', 'intel'],
  ['find_references', 'intel'],
  ['todo_read', 'plan'],
  ['todo_write', 'plan'],
  ['submit_plan', 'plan'],
  ['memory_save', 'memory'],
  ['memory_search', 'memory'],
  ['memory_list', 'memory'],
  ['memory_delete', 'memory'],
  ['load_skill', 'skills'],
  ['spawn_subagent', 'subagent'],
]);
const SEARCH_PROVIDER_SET = new Set(SEARCH_PROVIDERS);
const APP_ROOT_WORKSPACE_ID = 'app_root';
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const CDP_TOOLS = new Set([
  'cdp_status',
  'cdp_tabs',
  'cdp_snapshot',
  'cdp_screenshot',
  'cdp_connect',
  'cdp_disconnect',
  'cdp_navigate',
  'cdp_click',
  'cdp_type',
  'cdp_eval',
]);
const CHAT_MODE_ALLOWED_TOOLS = new Set([
  'web_fetch',
  'web_search',
  'get_weather',
  'get_current_time',
  'calculator',
  'memory_save',
  'memory_search',
  'memory_list',
  'memory_delete',
]);

function isExistingDirectory(targetPath) {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function normalizeFsPath(targetPath) {
  let resolved = path.resolve(String(targetPath || ''));
  if (process.platform === 'win32') {
    if (/^\\\\\?\\[a-zA-Z]:$/.test(resolved)) {
      resolved = `${resolved}\\`;
    } else if (/^\\\\\?\\[a-zA-Z]:[\\/]/.test(resolved)) {
      resolved = resolved.slice(4);
    }
    if (/^[a-zA-Z]:$/.test(resolved)) {
      resolved = `${resolved}\\`;
    }
    return resolved.toLowerCase();
  }
  return resolved;
}

function sameFsPath(a, b) {
  return normalizeFsPath(a) === normalizeFsPath(b);
}

function assertAbsoluteLocalPath(rawInput, invalidMsg, relativeMsg) {
  const input = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!input || /[\x00-\x1f\x7f]/.test(input)) {
    const err = new Error(invalidMsg);
    err.statusCode = 400;
    err.code = 'INVALID_WORKSPACE_PATH';
    throw err;
  }

  if (process.platform === 'win32') {
    if (/^\\\\\?\\UNC[\\/]/i.test(input) || /^\/\/\?\/UNC[\\/]/i.test(input)) {
      const err = new Error('不支持网络共享 (UNC) 路径');
      err.statusCode = 400;
      err.code = 'INVALID_WORKSPACE_PATH';
      throw err;
    }
    const isExtendedLocalDrive = /^\\\\\?\\[a-zA-Z]:[\\/]/.test(input);
    if (!isExtendedLocalDrive && /^(\\\\|\/\/)/.test(input)) {
      const err = new Error('不支持网络共享 (UNC) 或设备路径');
      err.statusCode = 400;
      err.code = 'INVALID_WORKSPACE_PATH';
      throw err;
    }
    if (!isExtendedLocalDrive && !/^[a-zA-Z]:[\\/]/.test(input)) {
      const err = new Error(relativeMsg);
      err.statusCode = 400;
      err.code = 'INVALID_WORKSPACE_PATH';
      throw err;
    }
  } else if (!path.isAbsolute(input)) {
    const err = new Error(relativeMsg);
    err.statusCode = 400;
    err.code = 'INVALID_WORKSPACE_PATH';
    throw err;
  }

  let resolved = path.resolve(input);
  if (process.platform === 'win32' && /^\\\\\?\\[a-zA-Z]:$/.test(resolved)) {
    resolved = `${resolved}\\`;
  }
  return resolved;
}

function sanitizeWorkspaceDisplayName(raw, fallbackPath) {
  const cleaned = typeof raw === 'string'
    ? raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
    : '';
  if (cleaned) return cleaned.slice(0, 80);
  const fallback = String(path.basename(fallbackPath) || fallbackPath || '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim();
  return (fallback || 'workspace').slice(0, 80);
}

function validateWorkspaceName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name || name.length > 80) {
    const err = new Error('项目名称不能为空，且长度不能超过 80 个字符');
    err.statusCode = 400;
    err.code = 'INVALID_WORKSPACE_NAME';
    throw err;
  }
  if (
    name === '.' ||
    name === '..' ||
    /[\x00-\x1f\x7f<>:"/\\|?*]/.test(name) ||
    /[. ]$/.test(name) ||
    WINDOWS_RESERVED_NAME_RE.test(name)
  ) {
    const err = new Error('项目名称包含非法字符或为系统保留名');
    err.statusCode = 400;
    err.code = 'INVALID_WORKSPACE_NAME';
    throw err;
  }
  return name;
}

function normalizeBaseUrl(raw) {
  const str = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!str || /[\x00-\x1f\x7f]/.test(str)) {
    const err = new Error('Base URL must be a valid http:// or https:// URL.');
    err.statusCode = 400;
    err.code = 'INVALID_BASE_URL';
    throw err;
  }
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    const err = new Error('Base URL must be a valid http:// or https:// URL.');
    err.statusCode = 400;
    err.code = 'INVALID_BASE_URL';
    throw err;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error('Base URL must start with http:// or https://.');
    err.statusCode = 400;
    err.code = 'INVALID_BASE_URL';
    throw err;
  }
  if (parsed.username || parsed.password) {
    const err = new Error('Base URL must not embed credentials.');
    err.statusCode = 400;
    err.code = 'INVALID_BASE_URL';
    throw err;
  }
  return str;
}

function urlOriginKey(rawUrl) {
  try {
    return new URL(String(rawUrl || '')).origin.toLowerCase();
  } catch {
    return '';
  }
}

function maskApiKey(key) {
  const k = String(key ?? '').trim();
  if (!k) return '';
  if (k.length <= 8) return `${k.slice(0, 2)}***`;
  return `${k.slice(0, 3)}***${k.slice(-4)}`;
}

function sanitizeProfilePublic(profile) {
  return {
    id: profile.id,
    name: profile.name,
    baseUrl: profile.baseUrl,
    model: profile.model,
    hasApiKey: Boolean(profile.apiKey),
    apiKeyMasked: maskApiKey(profile.apiKey),
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}

function normalizeOptionalSessionMode(mode) {
  if (mode === undefined || mode === null || mode === '') return undefined;
  const normalized = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  if (normalized !== 'chat' && normalized !== 'project') {
    const err = new Error('Invalid mode. Must be "chat" or "project".');
    err.statusCode = 400;
    err.code = 'INVALID_SESSION_MODE';
    throw err;
  }
  return normalized;
}

/**
 * Normalize and validate a thinking level value.
 * @param {any} value
 * @param {string} [fallback]
 * @returns {string}
 */
function normalizeThinkingLevel(value, fallback = 'off') {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  return VALID_THINKING_LEVELS.has(normalized) ? normalized : fallback;
}

/**
 * Check whether an error represents a user/request abort.
 * @param {any} error
 * @returns {boolean}
 */
function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

/**
 * Convert an assistant/user/tool content value to a displayable string or pass through.
 * @param {any} content
 * @returns {string}
 */
function toText(content) {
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
function computeCacheRate(promptTokens, cachedTokens, cacheReadTokens) {
  const read = cachedTokens ?? cacheReadTokens ?? null;
  if (typeof promptTokens !== 'number' || promptTokens <= 0 || read === null || read === undefined) {
    return null;
  }
  const numRead = Number(read);
  if (!Number.isFinite(numRead) || numRead < 0) return null;
  return Math.min(100, Number(((numRead / promptTokens) * 100).toFixed(1)));
}

const MAX_HISTORY_TOOL_RESULT_CHARS = 16 * 1024;

/**
 * Cap a tool result preview string so `/api/history` payloads stay snappy.
 * @param {any} value
 * @param {number} [maxChars]
 * @returns {string}
 */
function capToolResultPreview(value, maxChars = MAX_HISTORY_TOOL_RESULT_CHARS) {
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
function shouldPersistMessage(msg) {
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

function isAssistantEntryWithToolCalls(entry) {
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
 * @param {SessionTree} tree
 * @param {number} [keepRecent]
 * @returns {{ hasSafeCut: boolean, droppedMessages: Array<Record<string, any>>, previousSummary: string }}
 */
function computeCompactionSlice(tree, keepRecent = 8) {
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

const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\btvly-[A-Za-z0-9_-]{8,}\b/gi,
  /\bBSA-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*)=([^\s"'&]+)/g
];

function redactSecrets(text) {
  let result = String(text ?? '');
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, (match, g1) => {
      if (/^Bearer\s+/i.test(match)) return 'Bearer [REDACTED]';
      if (/^Basic\s+/i.test(match)) return 'Basic [REDACTED]';
      if (match.includes('=') && g1) return `${g1}=[REDACTED]`;
      return '[REDACTED]';
    });
  }
  return result;
}

function clampMaxToolRounds(raw, fallback = 60) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return Math.max(MIN_MAX_TOOL_ROUNDS, Math.min(MAX_MAX_TOOL_ROUNDS, Math.round(Number(fallback) || 60)));
  return Math.max(MIN_MAX_TOOL_ROUNDS, Math.min(MAX_MAX_TOOL_ROUNDS, Math.round(num)));
}

function classifyToolPack(toolName) {
  const name = String(toolName || '').trim();
  if (name.startsWith('cs_demo_')) return 'cs-demo';
  if (CDP_TOOLS.has(name) || name.startsWith('cdp_')) return 'cdp';
  if (name.startsWith('mcp__')) return 'mcp';
  return TOOL_PACK_LOOKUP.get(name) || 'other';
}

function estimateTextTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  return Math.max(0, estimateTokens([{ role: 'user', content: s }]) - 4);
}

function estimateToolSchemaTokens(tools) {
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

function sanitizeTraceValue(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const redacted = redactSecrets(value);
    return redacted.length > 4000 ? `${redacted.slice(0, 3999)}…` : redacted;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return undefined;
  if (seen.has(value) || depth >= 6) return '[Truncated]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeTraceValue(item, seen, depth + 1));
  }
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (TRACE_SENSITIVE_KEY_RE.test(k)) {
      continue;
    }
    const sanitized = sanitizeTraceValue(v, seen, depth + 1);
    if (sanitized !== undefined) {
      out[k] = sanitized;
    }
  }
  return out;
}

function sanitizeTrace(rawTrace) {
  const base = rawTrace && typeof rawTrace === 'object' && !Array.isArray(rawTrace)
    ? sanitizeTraceValue(rawTrace)
    : { value: sanitizeTraceValue(rawTrace) };
  if (base && typeof base === 'object' && !Array.isArray(base)) {
    return {
      ...base,
      timestamp: base.timestamp ?? Date.now()
    };
  }
  return { timestamp: Date.now() };
}

function sanitizeToolResultDetails(details) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return details;
  if (!Array.isArray(details.activateTools)) return details;
  const hasObjects = details.activateTools.some((item) => item && typeof item === 'object');
  if (!hasObjects) return details;
  return {
    ...details,
    activateTools: details.activateTools
      .map((item) => (typeof item === 'string' ? item : item?.name))
      .filter(Boolean)
  };
}

function resolveCanonicalPathForGuard(targetPath) {
  const resolved = path.resolve(targetPath);
  const missingSegments = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = realpathSync(cursor);
      return missingSegments.length > 0
        ? path.join(real, ...missingSegments.reverse())
        : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isPathInsideAllowedRoot(targetPath, allowedRoot) {
  const canonicalTarget = resolveCanonicalPathForGuard(targetPath);
  const canonicalRoot = resolveCanonicalPathForGuard(allowedRoot);
  const rel = path.relative(
    process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot,
    process.platform === 'win32' ? canonicalTarget.toLowerCase() : canonicalTarget
  );
  return !rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel));
}

function extractPatchFilePaths(args) {
  if (!args || typeof args !== 'object') return [];
  const paths = [];
  const seen = new Set();
  const pushPath = (raw) => {
    if (typeof raw !== 'string') return;
    let cleaned = raw.trim().replace(/^["']|["']$/g, '');
    if (!cleaned || cleaned === '/dev/null' || cleaned.includes('\0')) return;
    if (cleaned.startsWith('a/') || cleaned.startsWith('b/')) {
      cleaned = cleaned.slice(2);
    }
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    paths.push(cleaned);
  };

  pushPath(args.path);
  pushPath(args.filePath);

  if (Array.isArray(args.files)) {
    for (const entry of args.files) {
      if (entry && typeof entry === 'object') {
        pushPath(entry.path);
        pushPath(entry.filePath);
        pushPath(entry.moveTo);
      }
    }
  }

  const patchText = [args.patch, args.input, args.diff, args.text]
    .find((val) => typeof val === 'string' && val.trim().length > 0);
  if (patchText) {
    for (const line of patchText.split(/\r?\n/)) {
      const codexMatch = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$/.exec(line);
      if (codexMatch) {
        pushPath(codexMatch[1]);
        continue;
      }
      const moveMatch = /^\*\*\*\s+Move\s+to:\s*(.+)$/.exec(line);
      if (moveMatch) {
        pushPath(moveMatch[1]);
        continue;
      }
      const gitDiffMatch = /^diff\s+--git\s+a\/(.+?)\s+b\/(.+)$/.exec(line);
      if (gitDiffMatch) {
        pushPath(gitDiffMatch[1]);
        pushPath(gitDiffMatch[2]);
        continue;
      }
      const headerMatch = /^(?:---|\+\+\+)\s+(?:[ab]\/)?([^\t\r\n]+)/.exec(line);
      if (headerMatch) {
        const candidate = headerMatch[1].trim();
        if (candidate && candidate !== '/dev/null') {
          pushPath(candidate);
        }
      }
    }
  }
  return paths;
}

function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function isBlockedSearxngHost(rawHostname) {
  const host = String(rawHostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === '0.0.0.0' ||
    host === '::' ||
    host === '0:0:0:0:0:0:0:0' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'fd00:ec2::254'
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 169 && b === 254) return true;
    if (host === '0.0.0.0') return true;
  }
  const mappedHexMatch = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedHexMatch) {
    const hi = parseInt(mappedHexMatch[1], 16);
    const lo = parseInt(mappedHexMatch[2], 16);
    if (hi === 0xa9fe || (hi === 0 && lo === 0)) return true;
  }
  const mappedDotMatch = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (mappedDotMatch) {
    const a = Number(mappedDotMatch[1]);
    const b = Number(mappedDotMatch[2]);
    if (a === 169 && b === 254) return true;
    if (a === 0 && b === 0 && Number(mappedDotMatch[3]) === 0 && Number(mappedDotMatch[4]) === 0) return true;
  }
  if (host.includes(':')) {
    const firstHextetStr = host.split(':')[0];
    if (firstHextetStr) {
      const firstHextet = parseInt(firstHextetStr, 16);
      if (Number.isInteger(firstHextet) && firstHextet >= 0xfe80 && firstHextet <= 0xfebf) {
        return true;
      }
    }
  }
  return false;
}

function normalizeSearxngUrlInput(rawUrl) {
  const str = String(rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!str) return '';
  if (/[\x00-\x1f\x7f]/.test(str)) {
    const err = new Error('SearXNG URL must not contain control characters.');
    err.statusCode = 400;
    err.code = 'INVALID_SEARCH_CONFIG';
    throw err;
  }
  const schemeEnd = str.indexOf('://');
  const authorityRest = schemeEnd >= 0 ? str.slice(schemeEnd + 3) : str;
  const authorityEnd = authorityRest.search(/[/?#]/);
  const rawAuthority = authorityEnd >= 0 ? authorityRest.slice(0, authorityEnd) : authorityRest;
  if (rawAuthority.includes('\\')) {
    const err = new Error('SearXNG URL authority must not contain backslashes.');
    err.statusCode = 400;
    err.code = 'INVALID_SEARCH_CONFIG';
    throw err;
  }
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    const err = new Error('SearXNG URL must be a valid http:// or https:// URL.');
    err.statusCode = 400;
    err.code = 'INVALID_SEARCH_CONFIG';
    throw err;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error('SearXNG URL must use http:// or https://.');
    err.statusCode = 400;
    err.code = 'INVALID_SEARCH_CONFIG';
    throw err;
  }
  if (parsed.username || parsed.password || rawAuthority.includes('@')) {
    const err = new Error('SearXNG URL must not embed credentials.');
    err.statusCode = 400;
    err.code = 'INVALID_SEARCH_CONFIG';
    throw err;
  }
  if (isBlockedSearxngHost(parsed.hostname)) {
    const err = new Error(`SearXNG URL host is blocked for security: ${parsed.hostname}`);
    err.statusCode = 400;
    err.code = 'INVALID_SEARCH_CONFIG';
    throw err;
  }
  return str;
}

/**
 * @typedef {Object} SessionState
 * @property {string} sessionId
 * @property {SessionTree} tree
 * @property {Agent | null} agent
 * @property {AbortController | null} controller
 * @property {boolean} isStreaming
 * @property {boolean} abortedByReset
 * @property {Promise<any> | null} activeRunPromise
 * @property {Promise<void>} persistChain
 * @property {{ steering: number, followUp: number }} queueCounts
 * @property {Set<string>} activatedToolNames
 * @property {((event: Record<string, any>) => void) | null} onEvent
 */

/**
 * Stateful runtime tying together all three pi-inspired layers.
 */
export class AgentRuntime {
  /**
   * @param {Object} [options]
   * @param {Partial<import('../config.js').AppConfig>} [options.config]
   * @param {{ stream: (opts: any) => AsyncIterable<any>, setModel?: (m: string) => void, setReasoningEffort?: (l: string) => void } | null} [options.model]
   * @param {any} [options.sessionStore]
   * @param {string} [options.workspaceRoot]
   * @param {string} [options.appRoot]
   * @param {'all' | string | string[]} [options.enabledPacks]
   * @param {Array<(api: any) => void>} [options.extensions]
   * @param {boolean} [options.includeLegacyAliases]
   * @param {string} [options.thinkingLevel]
   */
  constructor(options = {}) {
    this.config = options.config ? loadConfig(options.config) : loadConfig();
    this.workspaceRoot = path.resolve(options.workspaceRoot ?? this.config.workspaceRoot ?? process.cwd());
    this.appRoot = path.resolve(options.appRoot ?? this.workspaceRoot);
    this._defaultWorkspacesParent = path.join(this.appRoot, 'workspaces');
    /** @type {Array<{ id: string, name: string, path: string, createdAt: string, lastUsedAt: string }>} */
    this._workspaces = [];
    this._activeWorkspaceId = APP_ROOT_WORKSPACE_ID;
    this._workspaceSwitching = false;
    this._contextRebuildChain = Promise.resolve();
    this.enabledPacks = options.enabledPacks ?? this.config.enabledToolPacks ?? 'all';
    this.extensions = Array.isArray(options.extensions) ? options.extensions : [];
    this.includeLegacyAliases = options.includeLegacyAliases ?? true;

    this.thinkingLevel = normalizeThinkingLevel(
      options.thinkingLevel ?? this.config.thinkingLevel ?? process.env.THINKING_LEVEL,
      'off'
    );
    /** @type {Set<string>} */
    this._customModels = new Set();
    /** @type {Array<{ id: string, name: string, baseUrl: string, model: string, apiKey: string, createdAt: string, updatedAt: string }>} */
    this._modelProfiles = [];
    /** @type {string | null} */
    this._activeProfileId = null;
    this._envBaseUrl = this.config.openAiBaseUrl;
    this._envApiKey = this.config.openAiApiKey;

    this.model = options.model ?? new ModelClient({
      apiKey: this.config.openAiApiKey,
      baseUrl: this.config.openAiBaseUrl,
      model: this.config.openAiModel,
      reasoningEffort: this.thinkingLevel
    });
    if (typeof this.model?.setReasoningEffort === 'function') {
      this.model.setReasoningEffort(this.thinkingLevel);
    }

    this._resolvedSessionDir = path.resolve(this.appRoot, this.config.sessionDir || '.agent-sessions');
    this.outputDir = path.resolve(this.workspaceRoot, this.config.outputDir || 'outputs');
    this.outputDirLabel = (path.relative(this.workspaceRoot, this.outputDir) || this.outputDir).replace(/\\/g, '/');
    const requestedStore = options.sessionStore
      ? (options.sessionStore instanceof SqliteSessionStore ? 'sqlite' : 'jsonl')
      : (this.config.sessionStore === 'jsonl' ? 'jsonl' : 'sqlite');
    this.sessionStoreMode = requestedStore;
    this._ownsDb = false;
    /** @type {ReturnType<typeof openAppDatabase> | null} */
    this.dbHandle = null;

    if (options.sessionStore) {
      this.sessionStore = options.sessionStore;
      this.dbHandle = typeof options.sessionStore.getDbHandle === 'function'
        ? options.sessionStore.getDbHandle()
        : null;
    } else if (this.sessionStoreMode === 'sqlite') {
      this.dbHandle = openAppDatabase({
        dbPath: this.config.sqliteDbPath || undefined,
        workspaceRoot: this.appRoot,
      });
      this._ownsDb = true;
      this.sessionStore = createSessionStore({
        mode: 'sqlite',
        db: this.dbHandle,
        sessionDir: this._resolvedSessionDir,
        cwd: this.appRoot,
        workspaceRoot: this.appRoot,
      });
    } else {
      this.sessionStore = createSessionStore({
        mode: 'jsonl',
        sessionDir: this._resolvedSessionDir,
        cwd: this.appRoot,
      });
    }

    this.memoryStore = this.dbHandle ? createMemoryRepository(this.dbHandle) : null;
    this.renderJobStore = this.dbHandle ? createRenderJobStore(this.dbHandle) : null;
    this.permissionManager = createPermissionManager({
      initialMode: this.config.permissionMode || 'auto',
    });
    this.checkpointStore = createCheckpointStore({ dbHandle: this.dbHandle });
    this.processManager = createProcessManager();
    this.planTodoManager = createPlanTodoManager({ dbHandle: this.dbHandle });
    this.mcpManager = createMcpManager({
      dbHandle: this.dbHandle,
      onToolsChanged: () => this._scheduleMcpContextRebuild()
    });
    this.usageTracker = createUsageTracker({
      dbHandle: this.dbHandle,
      defaultContextWindow: this.config.contextWindowTokens
    });
    this._lspWorkspaceRoot = this.workspaceRoot;
    this.lspManager = createLspManager({ workspaceRoot: this.workspaceRoot });
    this.automationManager = createAutomationManager({
      dbHandle: this.dbHandle,
      onTriggerTask: (task) => this._handleScheduledTask(task)
    });
    this._webSearchConfig = {
      provider: 'auto',
      tavilyApiKey: '',
      braveApiKey: '',
      serperApiKey: '',
      searxngUrl: ''
    };
    this._cdpConfig = {
      endpoint: DEFAULT_CDP_ENDPOINT,
      allowInChat: false,
      allowNonLoopback: false
    };
    this.cdpManager = createCdpManager({
      getConfig: () => this._getEffectiveCdpConfig(),
      uploadsRoot: this.appRoot
    });
    /** @type {Map<string, { id: string, sessionId: string, workspaceRoot: string, label: string }>} */
    this._activeCheckpoints = new Map();
    /** @type {Map<string, (event: Record<string, any>) => void>} */
    this._activeSessionEmit = new Map();
    /** @type {WeakSet<object>} */
    this._approvedSubagentCtxs = new WeakSet();
    /** @type {Map<string, Array<Record<string, any>>>} */
    this._sessionTraces = new Map();
    this._deferredToolsEnabled = options.config?.deferredToolsEnabled !== undefined
      ? Boolean(options.config.deferredToolsEnabled)
      : true;
    /** @type {string | null} */
    this._lastActiveSessionId = null;
    /** @type {Array<{ path: string, dir: string, content: string }>} */
    this.contextFiles = [];
    /** @type {import('./extensions.js').ToolRegistry | null} */
    this.toolRegistry = null;
    /** @type {import('./extensions.js').ExtensionHost | null} */
    this.extensionHost = null;
    /** @type {Array<any>} */
    this.tools = [];
    /** @type {Array<any>} */
    this._hookedTools = [];
    /** @type {Map<string, any>} */
    this._hookedToolMap = new Map();
    /** @type {Array<any>} */
    this._activeProjectTools = [];
    /** @type {Array<any>} */
    this._activeProjectHookedTools = [];
    /** @type {Array<any>} */
    this._deferredTools = [];
    /** @type {Set<string>} */
    this._deferredToolNames = new Set();
    /** @type {Map<string, string>} */
    this._toolPackMap = new Map();
    /** @type {Array<any>} */
    this._chatHookedTools = [];
    /** @type {string[]} */
    this.resolvedEnabledPacks = [];
    this.systemPrompt = this.config.systemPrompt || '';
    this._chatSystemPrompt = this.config.systemPrompt || '';

    this._compactingTransform = createCompactingTransform({
      maxMessages: this.config.maxContextMessages,
      keepRecent: this.config.keepRecentMessages,
      maxTokens: resolveCompactMaxTokens(this.config.contextWindowTokens, this.config.compactTokenThreshold)
    });

    /** @type {Map<string, SessionState>} */
    this._sessions = new Map();
    this._initialized = false;
    /** @type {Promise<this> | null} */
    this._initPromise = null;
    this._closed = false;
  }

  /**
   * Initialize local JSONL session store, AGENTS.md context files,
   * modular tools/extensions, and the assembled system prompt.
   * Idempotent: safe to call multiple times.
   * @returns {Promise<this>}
   */
  async init() {
    if (this._initialized) return this;
    if (this._initPromise) return this._initPromise;

    this._initPromise = (async () => {
      await this.sessionStore.init();

      if (
        typeof this.sessionStore.migrateFromJsonlDir === 'function' &&
        !this.sessionStore.hasMigratedJsonl?.()
      ) {
        try {
          const mig = await this.sessionStore.migrateFromJsonlDir(this._resolvedSessionDir);
          if (mig?.imported > 0 || mig?.errors?.length > 0) {
            console.log(
              `[runtime] Migrated ${mig.imported} JSONL session(s) into SQLite (skipped=${mig.skipped}, errors=${mig.errors.length}).`
            );
          }
        } catch (error) {
          console.warn(`[runtime] JSONL migration warning: ${error?.message || error}`);
        }
      }

      this._loadPersistedModelState();
      this._loadPersistedWorkspaceState();
      this._loadPersistedPermissionMode();
      this._loadPersistedWebSearchConfig();
      this._loadPersistedCdpConfig();
      this._loadPersistedRuntimeSettings();
      await this._rebuildWorkspaceContext();

      this._initialized = true;
      return this;
    })();

    try {
      return await this._initPromise;
    } catch (error) {
      this._initPromise = null;
      throw error;
    }
  }

  /**
   * Build context files, tools, extensions, outputDir, and systemPrompt locally for `targetRoot`
   * without mutating runtime state so failed rebuilds leave the current workspace intact.
   * CS2 Demo tools stay rooted at `appRoot` so `tools-bin/`, `demos/`, `renders/`, and `bgm/` stay shared.
   * @param {string} targetRoot
   */
  async _buildWorkspaceContext(targetRoot) {
    const resolvedRoot = path.resolve(targetRoot);
    const outputDir = path.resolve(resolvedRoot, this.config.outputDir || 'outputs');
    const outputDirLabel = (path.relative(resolvedRoot, outputDir) || outputDir).replace(/\\/g, '/');
    const isExternalWorkspace = !sameFsPath(resolvedRoot, this.appRoot);

    const contextFiles = await loadContextFiles(resolvedRoot, {
      stopAtDir: isExternalWorkspace ? resolvedRoot : undefined
    });

    const extraSkillDirs = [];
    if (isExternalWorkspace) {
      extraSkillDirs.push(path.join(this.appRoot, 'skills'), path.join(this.appRoot, '.pi', 'skills'));
    }
    const builtinSkillsDir = (process.env.Q_BUILTIN_SKILLS_DIR || '').trim();
    if (builtinSkillsDir && isExistingDirectory(builtinSkillsDir)) {
      const resolvedBuiltin = path.resolve(builtinSkillsDir);
      if (!extraSkillDirs.some((d) => sameFsPath(d, resolvedBuiltin))) {
        extraSkillDirs.push(resolvedBuiltin);
      }
    }

    const baseApprovalExtension = buildApprovalExtension({
      permissionManager: this.permissionManager,
      getSessionId: (ctx) => ctx?.sessionId ?? this._lastActiveSessionId,
      getEmit: (ctx) => this._activeSessionEmit.get(ctx?.sessionId ?? this._lastActiveSessionId) || null,
      getPlanMode: (ctx) => this.planTodoManager.getWorkMode(ctx?.sessionId ?? this._lastActiveSessionId) === 'plan'
    });
    const approvalExtension = ({ on }) => {
      baseApprovalExtension({
        on: (eventName, handler) => on(eventName, (payload) => {
          if (payload?._subagentPreApproved) return undefined;
          if (payload?.toolName === 'tool_search') return undefined;
          if (payload?.toolName === 'apply_patch') {
            const sid = payload?.sessionId ?? this._lastActiveSessionId;
            const planMode = this.planTodoManager.getWorkMode(sid) === 'plan';
            if (planMode) {
              return {
                block: true,
                reason: 'Plan mode is active. File edits via apply_patch are blocked until the plan is approved.'
              };
            }
            const permMode = this.permissionManager.getMode();
            if (permMode === 'read-only') {
              return {
                block: true,
                reason: 'Read-only permission mode blocks apply_patch.'
              };
            }
            if (permMode === 'ask') {
              const emitFn = this._activeSessionEmit.get(sid) || undefined;
              return this.permissionManager.checkAndAwaitApproval({
                sessionId: sid,
                toolName: 'apply_patch',
                args: payload.args,
                mode: 'ask',
                planMode: false,
                emitEvent: emitFn,
                signal: payload.signal
              }).then((result) => (
                result?.allowed
                  ? undefined
                  : { block: true, reason: result?.reason || 'User denied apply_patch.' }
              ));
            }
            return undefined;
          }
          return handler(payload);
        })
      });
    };

    const patchGuardExtension = ({ on }) => {
      on('tool_call', (payload) => {
        if (payload?.toolName !== 'apply_patch') return undefined;
        const cwd = payload?.cwd ?? resolvedRoot;
        const targetPaths = extractPatchFilePaths(payload?.args);
        for (const rawPath of targetPaths) {
          const absTarget = path.isAbsolute(rawPath)
            ? path.resolve(rawPath)
            : path.resolve(cwd, rawPath);
          if (!isPathInsideAllowedRoot(absTarget, resolvedRoot)) {
            return {
              block: true,
              reason: `Blocked apply_patch path outside allowed workspace root: ${rawPath}`
            };
          }
        }
        return undefined;
      });
    };

    const toolSearchExtension = ({ registerTool }) => {
      registerTool({
        name: 'tool_search',
        label: 'Tool Search',
        description: 'Search deferred and active project tools by keyword or pack (e.g. "cs-demo", "cdp", "legacy", "render", "browser") and optionally activate matching tools for this session.',
        promptSnippet: 'Search deferred/active tools by query or pack and activate them on demand',
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Optional search keyword matching tool name, description, or pack.'
            },
            pack: {
              type: 'string',
              description: 'Optional pack filter (e.g. "cs-demo", "cdp", "legacy", "coding", "files", "web", "data", "intel", "mcp").'
            },
            activate: {
              type: 'boolean',
              description: 'When true (default), activate matching deferred tools for this session.'
            }
          }
        },
        execute: async (args = {}, ctx = {}) => {
          const sessionId = ctx?.sessionId ?? this._lastActiveSessionId;
          const state = sessionId ? this._sessions.get(sessionId) : null;
          const rawQuery = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';
          const rawPack = typeof args?.pack === 'string' ? args.pack.trim().toLowerCase() : '';
          const shouldActivate = args?.activate !== false;
          const terms = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];

          const candidates = [];
          for (const tool of this._hookedToolMap.values()) {
            if (!tool || tool.name === 'tool_search') continue;
            const pack = this._toolPackMap.get(tool.name) || classifyToolPack(tool.name);
            if (rawPack && pack.toLowerCase() !== rawPack) continue;

            const isDeferred = this._deferredToolNames.has(tool.name);
            const isActivated = Boolean(state?.activatedToolNames?.has(tool.name));
            if (terms.length === 0) {
              if (!rawPack && !isDeferred) continue;
              candidates.push({ tool, pack, isDeferred, isActivated, score: isDeferred ? 2 : 1 });
              continue;
            }

            const nameLower = tool.name.toLowerCase();
            const descLower = `${tool.description || ''} ${tool.promptSnippet || ''}`.toLowerCase();
            const packLower = pack.toLowerCase();
            let score = 0;
            let allMatch = true;
            for (const term of terms) {
              if (nameLower.includes(term)) {
                score += nameLower === term ? 10 : 5;
              } else if (packLower.includes(term)) {
                score += 4;
              } else if (descLower.includes(term)) {
                score += 2;
              } else {
                allMatch = false;
                break;
              }
            }
            if (allMatch && score > 0) {
              candidates.push({ tool, pack, isDeferred, isActivated, score: score + (isDeferred ? 1 : 0) });
            }
          }

          candidates.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
          const limited = candidates.slice(0, 25);

          const activatedNames = [];
          const activateTools = [];
          if (shouldActivate) {
            for (const item of limited) {
              const name = item.tool.name;
              const alreadyActive = !item.isDeferred || item.isActivated;
              if (alreadyActive) continue;
              if (state?.activatedToolNames) {
                state.activatedToolNames.add(name);
              }
              item.isActivated = true;
              activatedNames.push(name);
              const rawHooked = this._hookedToolMap.get(name);
              if (rawHooked) {
                activateTools.push({
                  ...rawHooked,
                  execute: (tArgs, tCtx = {}) => rawHooked.execute(tArgs, { ...tCtx, sessionId })
                });
              }
            }
          }

          const matches = limited.map((item) => {
            const firstLine = String(item.tool.description || item.tool.promptSnippet || '')
              .split(/\r?\n/)[0]
              .replace(/\s+/g, ' ')
              .trim();
            const desc = firstLine.length > 140 ? `${firstLine.slice(0, 139).trimEnd()}…` : firstLine;
            return {
              name: item.tool.name,
              pack: item.pack,
              deferred: item.isDeferred,
              activated: !item.isDeferred || item.isActivated,
              description: desc,
              parameters: Object.keys(item.tool.parameters?.properties || {})
            };
          });

          if (matches.length === 0) {
            return {
              content: `No matching tools found${rawQuery ? ` for "${rawQuery}"` : ''}${rawPack ? ` in pack "${rawPack}"` : ''}.`,
              details: { matches: [], activatedNames: [], activateTools: [] },
              isError: false
            };
          }

          const lines = matches.map((m) => {
            const stateTag = m.deferred ? (m.activated ? 'activated' : 'deferred') : 'active';
            const paramsStr = m.parameters.length > 0 ? `(${m.parameters.join(', ')})` : '()';
            return `- ${m.name}${paramsStr} [${m.pack}, ${stateTag}]: ${m.description}`;
          });
          const header = activatedNames.length > 0
            ? `Found ${matches.length} tool(s); activated ${activatedNames.length}: ${activatedNames.join(', ')}`
            : `Found ${matches.length} tool(s):`;

          return {
            content: `${header}\n${lines.join('\n')}`,
            details: { matches, activatedNames, activateTools },
            isError: false
          };
        }
      });
    };

    const planTodoExtension = ({ registerTool }) => {
      const planTodoTools = createPlanTodoTools({
        manager: this.planTodoManager,
        getSessionId: (ctx) => ctx?.sessionId ?? this._lastActiveSessionId,
        getEmit: (ctx) => this._activeSessionEmit.get(ctx?.sessionId ?? this._lastActiveSessionId) || null
      });
      for (const tool of planTodoTools) {
        registerTool(tool);
      }
    };

    const subagentExtension = ({ registerTool }) => {
      registerTool(createSubagentTool({
        getModel: () => this.model,
        getTools: () => this._hookedTools,
        getWorkspaceRoot: () => this.workspaceRoot,
        getThinkingLevel: () => this.thinkingLevel,
        getPermissionCheck: () => async (toolName, args, ctx) => {
          const sid = ctx?.sessionId ?? this._lastActiveSessionId;
          const emitFn = this._activeSessionEmit.get(sid) || undefined;
          const planMode = this.planTodoManager.getWorkMode(sid) === 'plan';
          const result = await this.permissionManager.checkAndAwaitApproval({
            sessionId: sid,
            toolName,
            args,
            planMode,
            emitEvent: emitFn,
            signal: ctx?.signal
          });
          if (result.allowed && ctx && typeof ctx === 'object') {
            this._approvedSubagentCtxs.add(ctx);
          }
          return result;
        }
      }));
    };

    const mcpExtension = ({ registerTool }) => {
      for (const tool of this.mcpManager.getRegisteredTools()) {
        registerTool(tool);
      }
    };

    const effectiveExtensions = [
      createSafetyGuardExtension({ allowedRoots: [resolvedRoot] }),
      patchGuardExtension,
      approvalExtension,
      planTodoExtension,
      subagentExtension,
      mcpExtension,
      toolSearchExtension,
      createSkillsExtension({ workspaceRoot: resolvedRoot, extraDirs: extraSkillDirs }),
      ...(this.memoryStore
        ? [createMemoryExtension({ memoryStore: this.memoryStore, getSessionId: (ctx) => ctx?.sessionId ?? this._lastActiveSessionId })]
        : []),
      ...this.extensions
    ];

    const { registry, host, tools, enabledPacks } = createTools({
      workspaceRoot: resolvedRoot,
      csDemoRoot: this.appRoot,
      enabledPacks: this.enabledPacks,
      gitPath: this.config.gitPath || undefined,
      chromePath: this.config.chromePath || undefined,
      getSearchConfig: () => this._getEffectiveSearchConfig(),
      includeLegacyAliases: this.includeLegacyAliases,
      processManager: this.processManager,
      cdpManager: this.cdpManager,
      uploadsRoot: this.appRoot,
      extensions: effectiveExtensions
    });

    const hookedTools = this._buildHookedTools(registry, host);
    const hookedToolMap = new Map(hookedTools.map((t) => [t.name, t]));
    const toolPackMap = new Map(tools.map((t) => [t.name, classifyToolPack(t.name)]));
    const cdpConnected = Boolean(
      typeof this.cdpManager?.isConnected === 'function'
        ? this.cdpManager.isConnected()
        : this.cdpManager?.getStatus?.()?.connected
    );
    const deferredToolNames = new Set();
    if (this._deferredToolsEnabled) {
      for (const tool of tools) {
        if (tool.name === 'tool_search' || tool.name === 'apply_patch') continue;
        const pack = toolPackMap.get(tool.name);
        if (pack === 'cs-demo') {
          deferredToolNames.add(tool.name);
        } else if (pack === 'cdp' && !cdpConnected) {
          deferredToolNames.add(tool.name);
        } else if (LEGACY_ALIAS_TOOLS.has(tool.name)) {
          deferredToolNames.add(tool.name);
        }
      }
    }
    const activeProjectTools = tools.filter((t) => !deferredToolNames.has(t.name));
    const activeProjectHookedTools = hookedTools.filter((t) => !deferredToolNames.has(t.name));
    const deferredTools = tools.filter((t) => deferredToolNames.has(t.name));

    const allowCdpInChat = Boolean(this._cdpConfig.allowInChat);
    const isAllowedInChat = (tool) => (
      CHAT_MODE_ALLOWED_TOOLS.has(tool.name) ||
      (allowCdpInChat && CDP_TOOLS.has(tool.name))
    );
    const chatTools = tools.filter(isAllowedInChat);
    const chatHookedTools = hookedTools.filter(isAllowedInChat);
    const rendersLine = isExternalWorkspace
      ? `- CS2 highlight videos, thumbnails, and storyboards stay in \`${path.join(this.appRoot, 'renders')}\` (handled automatically by \`cs_demo_render\`).`
      : '- CS2 highlight videos, thumbnails, and storyboards stay in `renders/` (handled automatically by `cs_demo_render`).';
    const bgmLine = isExternalWorkspace
      ? `- Original and uploaded BGM audio files stay in \`${path.join(this.appRoot, 'bgm')}\` (handled automatically by \`cs_demo_compose_bgm\`).`
      : '- Original and uploaded BGM audio files stay in `bgm/` (handled automatically by `cs_demo_compose_bgm`).';

    const outputPolicySection = {
      title: 'Default Output Directory',
      content: [
        `When generating any new standalone output file (reports, markdown, text, JSON, CSV, summaries, exported data, etc.) and the user did NOT specify an output path, ALWAYS save it under \`${outputDirLabel}/\` (for example \`${outputDirLabel}/report.md\` or \`${outputDirLabel}/export.json\`). Never scatter generated output files into the workspace root.`,
        rendersLine,
        bgmLine,
        '- Only write outside these folders when the user explicitly gives a target path or asks to edit existing project files.',
      ].join('\n'),
    };

    const explorationEfficiencySection = {
      title: 'Large Repository Exploration',
      content: [
        '- Prefer `search_files` / `glob` over blind recursive directory dumps to locate relevant files and symbols quickly.',
        '- Read targeted line ranges (`offset`/`limit`) instead of loading entire large files into context.',
        '- Batch independent read-only tool calls in parallel to minimize round trips and token growth.'
      ].join('\n'),
    };

    const extraPromptSections = [outputPolicySection, explorationEfficiencySection];
    if (deferredTools.length > 0) {
      /** @type {Map<string, string[]>} */
      const byPack = new Map();
      for (const tool of deferredTools) {
        const pack = toolPackMap.get(tool.name) || 'other';
        if (!byPack.has(pack)) byPack.set(pack, []);
        byPack.get(pack).push(tool.name);
      }
      const packLines = [...byPack.entries()].map(([pack, names]) => `- ${pack}: ${names.join(', ')}`);
      extraPromptSections.push({
        title: 'Deferred Tools (On-Demand)',
        content: [
          'The following domain/legacy tools are deferred to save context tokens. Call `tool_search({ query, pack, activate: true })` to inspect and activate them when needed:',
          ...packLines
        ].join('\n')
      });
    }
    extraPromptSections.push(...host.getPromptSections());

    const systemPrompt = assembleSystemPrompt({
      basePrompt: this.config.systemPrompt,
      contextFiles,
      tools: activeProjectTools,
      cwd: resolvedRoot,
      extraSections: extraPromptSections
    });

    const chatSystemPrompt = assembleSystemPrompt({
      basePrompt: this.config.systemPrompt,
      contextFiles: [],
      tools: chatTools,
      cwd: '',
      extraSections: [
        {
          title: 'Session Mode',
          content: allowCdpInChat
            ? 'You are in standalone chat mode (聊天). This conversation is NOT bound to any project workspace. Local filesystem, terminal, Git, data-file, and CS2 demo tools are disabled. CDP browser control tools (`cdp_*`) are enabled by user setting alongside web search/fetch, weather, time, calculator, and cross-session long-term memory tools. Do not claim to have read or modified local project files.'
            : 'You are in standalone chat mode (聊天). This conversation is NOT bound to any project workspace. Local filesystem, terminal, Git, data-file, and CS2 demo tools are disabled. Use only web search/fetch, weather, time, calculator, and cross-session long-term memory tools when helpful. Do not claim to have read or modified local project files.'
        }
      ]
    });

    return {
      workspaceRoot: resolvedRoot,
      outputDir,
      outputDirLabel,
      contextFiles,
      toolRegistry: registry,
      extensionHost: host,
      tools,
      resolvedEnabledPacks: enabledPacks,
      hookedTools,
      hookedToolMap,
      toolPackMap,
      activeProjectTools,
      activeProjectHookedTools,
      deferredTools,
      deferredToolNames,
      chatHookedTools,
      systemPrompt,
      chatSystemPrompt,
    };
  }

  _commitWorkspaceContext(built) {
    this.outputDir = built.outputDir;
    this.outputDirLabel = built.outputDirLabel;
    this.contextFiles = built.contextFiles;
    this.toolRegistry = built.toolRegistry;
    this.extensionHost = built.extensionHost;
    this.tools = built.tools;
    this.resolvedEnabledPacks = built.resolvedEnabledPacks;
    this._hookedTools = built.hookedTools;
    this._hookedToolMap = built.hookedToolMap;
    this._toolPackMap = built.toolPackMap;
    this._activeProjectTools = built.activeProjectTools;
    this._activeProjectHookedTools = built.activeProjectHookedTools;
    this._deferredTools = built.deferredTools;
    this._deferredToolNames = built.deferredToolNames;
    this._chatHookedTools = built.chatHookedTools;
    this.systemPrompt = built.systemPrompt;
    this._chatSystemPrompt = built.chatSystemPrompt;
    if (built.workspaceRoot && !sameFsPath(this._lspWorkspaceRoot, built.workspaceRoot)) {
      const oldLsp = this.lspManager;
      this.lspManager = createLspManager({ workspaceRoot: built.workspaceRoot });
      this._lspWorkspaceRoot = built.workspaceRoot;
      oldLsp?.shutdownAll?.().catch(() => {});
    }
  }

  /**
   * Serialize context rebuilds and workspace switches so concurrent MCP events
   * and `activateWorkspace` calls never race or commit a stale workspace root.
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  _runWithContextRebuildLock(fn) {
    const run = this._contextRebuildChain.then(fn, fn);
    this._contextRebuildChain = run.catch(() => {});
    return run;
  }

  /**
   * Reload context files, tools, extensions, outputDir, and systemPrompt for the active `workspaceRoot`.
   */
  async _rebuildWorkspaceContext(targetRoot) {
    return this._runWithContextRebuildLock(async () => {
      if (this._closed) return;
      const effectiveRoot = targetRoot ?? this.workspaceRoot;
      const built = await this._buildWorkspaceContext(effectiveRoot);
      if (this._closed) return;
      this._commitWorkspaceContext(built);
    });
  }

  /**
   * Schedule a serialized context rebuild after an MCP server update or unexpected exit.
   */
  _scheduleMcpContextRebuild() {
    if (this._closed) return;
    this._runWithContextRebuildLock(async () => {
      if (this._closed || !this._initialized) return;
      const built = await this._buildWorkspaceContext(this.workspaceRoot);
      if (this._closed) return;
      this._commitWorkspaceContext(built);
    }).catch((err) => {
      console.warn(`[runtime] Failed to rebuild workspace context after MCP change: ${err?.message || err}`);
    });
  }

  /** @returns {Promise<void>} */
  async _ensureInitialized() {
    if (!this._initialized) {
      await this.init();
    }
  }

  /**
   * Wrap registered tools so `tool_call` and `tool_result` extension hooks run cleanly.
   * @param {import('./extensions.js').ToolRegistry} registry
   * @param {import('./extensions.js').ExtensionHost} host
   */
  _buildHookedTools(registry, host) {
    return registry.list().map((tool) => ({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      promptSnippet: tool.promptSnippet,
      parameters: tool.parameters,
      execute: async (args, ctx = {}) => {
        const cwd = ctx?.cwd ?? this.workspaceRoot;
        const sessionId = ctx?.sessionId ?? this._lastActiveSessionId;
        const isSubagentPreApproved = Boolean(ctx && this._approvedSubagentCtxs.has(ctx));
        if (isSubagentPreApproved) {
          this._approvedSubagentCtxs.delete(ctx);
        }

        const callHook = await host.emitHook('tool_call', {
          toolName: tool.name,
          args,
          cwd,
          sessionId,
          signal: ctx?.signal,
          ...(isSubagentPreApproved ? { _subagentPreApproved: true } : {})
        });

        if (callHook?.block === true || callHook?.cancelled === true) {
          return {
            content: callHook.reason || `Tool call blocked by extension: ${tool.name}`,
            details: { blocked: true, toolName: tool.name },
            isError: true
          };
        }

        const effectiveArgs = callHook?.args !== undefined ? callHook.args : args;
        const sessionState = sessionId ? this._sessions.get(sessionId) : null;
        const sessionMode = sessionState?.tree?.getHeader?.()?.mode === 'chat' ? 'chat' : 'project';
        const activeCheckpoint = sessionId && sessionMode !== 'chat'
          ? (this._activeCheckpoints.get(sessionId) || null)
          : null;
        const activeEmit = sessionId ? (this._activeSessionEmit.get(sessionId) || null) : null;

        const beforeStates = [];
        if (activeCheckpoint) {
          if (tool.name === 'apply_patch') {
            for (const patchPath of extractPatchFilePaths(effectiveArgs)) {
              const bs = captureToolBefore({
                checkpointStore: this.checkpointStore,
                activeCheckpoint,
                toolName: 'edit',
                args: { path: patchPath },
                cwd
              });
              if (bs) beforeStates.push(bs);
            }
          } else {
            const bs = captureToolBefore({
              checkpointStore: this.checkpointStore,
              activeCheckpoint,
              toolName: tool.name,
              args: effectiveArgs,
              cwd
            });
            if (bs) beforeStates.push(bs);
          }
        }

        const result = await registry.execute(tool.name, effectiveArgs, {
          ...ctx,
          ...(sessionId ? { sessionId } : {})
        });

        for (const bs of beforeStates) {
          captureToolAfter({
            checkpointStore: this.checkpointStore,
            beforeState: bs,
            isError: Boolean(result?.isError),
            onEvent: activeEmit
          });
        }

        const resultHook = await host.emitHook('tool_result', {
          toolName: tool.name,
          args: effectiveArgs,
          result,
          isError: result.isError,
          cwd,
          sessionId
        });

        return resultHook?.result !== undefined ? resultHook.result : result;
      }
    }));
  }

  /**
   * Build display history entries along the active branch of a SessionTree.
   * @param {SessionTree} tree
   * @returns {{ sessionId: string, history: Array<{ role: string, content: string, entryId: string, parentId: string | null, toolNames?: string[], isError?: boolean, timestamp?: number }>, leafId: string | null }}
   */
  _formatHistory(tree) {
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

    const meta = this._getSessionMetaFromTree(tree);
    return {
      sessionId: tree.getHeader().id,
      history,
      leafId: tree.getLeafId(),
      mode: meta.mode,
      workspaceId: meta.workspaceId,
      workspaceName: meta.workspaceName
    };
  }

  _resolveWorkspaceDisplayName(mode, workspaceId, cwd = '') {
    if (mode === 'chat') return '聊天';
    if (workspaceId === APP_ROOT_WORKSPACE_ID) return 'Q 工作区 (本体)';
    if (workspaceId) {
      const found = this._workspaces.find((ws) => ws.id === workspaceId);
      if (found?.name) return found.name;
    }
    if (cwd) {
      return path.basename(cwd) || cwd;
    }
    return '项目空间';
  }

  _getSessionMetaFromTree(tree) {
    const header = tree?.getHeader?.() || {};
    const mode = header.mode === 'chat' ? 'chat' : 'project';
    const workspaceId = mode === 'chat' ? null : (header.workspaceId ?? null);
    const cwd = mode === 'chat' ? '' : (header.cwd || '');
    return {
      mode,
      workspaceId,
      workspaceName: this._resolveWorkspaceDisplayName(mode, workspaceId, cwd)
    };
  }

  _validateProjectWorkspaceId(rawWorkspaceId) {
    if (typeof rawWorkspaceId !== 'string') {
      const err = new Error('Invalid workspaceId. Must be a string.');
      err.statusCode = 400;
      err.code = 'INVALID_WORKSPACE_ID';
      throw err;
    }
    const trimmed = rawWorkspaceId.trim();
    if (!trimmed) {
      const err = new Error('Invalid workspaceId.');
      err.statusCode = 400;
      err.code = 'INVALID_WORKSPACE_ID';
      throw err;
    }
    if (trimmed === APP_ROOT_WORKSPACE_ID || this._workspaces.some((ws) => ws.id === trimmed)) {
      return trimmed;
    }
    const err = new Error(`Unknown workspaceId: ${trimmed}`);
    err.statusCode = 400;
    err.code = 'UNKNOWN_WORKSPACE_ID';
    throw err;
  }

  _createUnpersistedSessionTree(sessionId, defaults = {}) {
    const mode = defaults?.mode === 'chat' ? 'chat' : 'project';
    let workspaceId = null;
    if (mode === 'project') {
      if (defaults?.workspaceId !== undefined && defaults?.workspaceId !== null) {
        workspaceId = this._validateProjectWorkspaceId(defaults.workspaceId);
      } else {
        workspaceId = this._activeWorkspaceId;
      }
    }
    const sessionCwd = mode === 'chat' ? '' : this.workspaceRoot;
    return SessionTree.create(sessionId, sessionCwd, undefined, { mode, workspaceId });
  }

  /**
   * Return resolved mode and workspace metadata for a session without mutating in-memory state or firing hooks.
   * @param {string} sessionId
   * @returns {Promise<{ mode: 'chat' | 'project', workspaceId: string | null, workspaceName: string }>}
   */
  async getSessionMeta(sessionId) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim();
    const defaultMeta = () => {
      const workspaceId = this._activeWorkspaceId;
      return {
        mode: 'project',
        workspaceId,
        workspaceName: this._resolveWorkspaceDisplayName('project', workspaceId, this.workspaceRoot)
      };
    };
    if (!id) {
      return defaultMeta();
    }
    const existing = this._sessions.get(id);
    if (existing) {
      return this._getSessionMetaFromTree(existing.tree);
    }
    const existsInStore = typeof this.sessionStore.exists === 'function'
      ? await this.sessionStore.exists(id)
      : null;
    if (existsInStore === false) {
      return defaultMeta();
    }
    if (this.sessionStore instanceof SqliteSessionStore && this.dbHandle?.db) {
      const row = this.dbHandle.db
        .prepare('SELECT cwd, mode, workspace_id FROM sessions WHERE id = ?')
        .get(id);
      if (!row) {
        return defaultMeta();
      }
      const mode = row.mode === 'chat' ? 'chat' : 'project';
      const workspaceId = mode === 'chat' ? null : (row.workspace_id ?? null);
      const cwd = mode === 'chat' ? '' : (row.cwd || '');
      return {
        mode,
        workspaceId,
        workspaceName: this._resolveWorkspaceDisplayName(mode, workspaceId, cwd)
      };
    }
    const tree = await this.sessionStore.load(id);
    return this._getSessionMetaFromTree(tree);
  }

  /**
   * Ensure a session state exists in memory, loading from sessionStore if needed.
   * `defaults` are applied ONLY when the session does not yet exist in memory or storage.
   * @param {string} [sessionId]
   * @param {{ mode?: 'chat' | 'project', workspaceId?: string | null }} [defaults]
   * @returns {Promise<SessionState>}
   */
  async _getSessionState(sessionId, defaults = {}) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim() || randomUUID();
    const existing = this._sessions.get(id);
    if (existing) {
      const isEmptyTree = (tree) => (
        typeof tree?.getEntries === 'function'
          ? tree.getEntries().length === 0
          : (tree?.entries?.length ?? 0) === 0
      );
      if (isEmptyTree(existing.tree) && !existing.isStreaming && defaults?.mode) {
        const existsInStore = typeof this.sessionStore.exists === 'function'
          ? await this.sessionStore.exists(id)
          : null;
        if (
          existsInStore === false &&
          this._sessions.get(id) === existing &&
          isEmptyTree(existing.tree) &&
          !existing.isStreaming
        ) {
          existing.tree = this._createUnpersistedSessionTree(id, defaults);
          existing.agent = null;
        }
      }
      return existing;
    }

    const existsInStore = typeof this.sessionStore.exists === 'function'
      ? await this.sessionStore.exists(id)
      : null;

    let tree;
    let isNew;
    if (existsInStore === false) {
      tree = this._createUnpersistedSessionTree(id, defaults);
      isNew = true;
    } else {
      tree = await this.sessionStore.load(id);
      if (existsInStore === null && tree.entries.length === 0 && (defaults?.mode || defaults?.workspaceId !== undefined)) {
        tree = this._createUnpersistedSessionTree(id, defaults);
      }
      isNew = tree.entries.length === 0;
    }

    /** @type {SessionState} */
    const state = {
      sessionId: id,
      tree,
      agent: null,
      controller: null,
      isStreaming: false,
      abortedByReset: false,
      activeRunPromise: null,
      persistChain: Promise.resolve(),
      queueCounts: { steering: 0, followUp: 0 },
      activatedToolNames: new Set(),
      onEvent: null
    };
    this._sessions.set(id, state);

    if (this.extensionHost) {
      await this.extensionHost.emitHook('session_start', {
        sessionId: id,
        tree,
        isNew
      });
    }
    return state;
  }

  /**
   * Retrieve an existing session or initialize a new in-memory SessionTree.
   * @param {string} [sessionId]
   * @returns {Promise<{ sessionId: string, tree: SessionTree }>}
   */
  async getOrCreateSession(sessionId) {
    const state = await this._getSessionState(sessionId);
    return { sessionId: state.sessionId, tree: state.tree };
  }

  /**
   * Create and persist a brand new session.
   * @param {string} [cwd]
   * @param {{ mode?: 'chat' | 'project', workspaceId?: string | null }} [opts]
   * @returns {Promise<{ sessionId: string, mode: 'chat' | 'project', workspaceId: string | null, workspaceName: string, tree: SessionTree }>}
   */
  async createSession(cwd, opts = {}) {
    await this._ensureInitialized();
    const sessionId = randomUUID();
    const mode = normalizeOptionalSessionMode(opts?.mode) ?? 'project';
    let workspaceId = null;
    if (mode === 'project') {
      if (opts?.workspaceId === undefined) {
        workspaceId = this._activeWorkspaceId;
      } else if (opts.workspaceId === null) {
        workspaceId = null;
      } else {
        workspaceId = this._validateProjectWorkspaceId(opts.workspaceId);
      }
    }
    const sessionCwd = mode === 'chat' ? '' : (cwd || this.workspaceRoot);
    const tree = SessionTree.create(sessionId, sessionCwd, undefined, { mode, workspaceId });
    await this.sessionStore.saveTree(tree);

    /** @type {SessionState} */
    const state = {
      sessionId,
      tree,
      agent: null,
      controller: null,
      isStreaming: false,
      abortedByReset: false,
      activeRunPromise: null,
      persistChain: Promise.resolve(),
      queueCounts: { steering: 0, followUp: 0 },
      activatedToolNames: new Set(),
      onEvent: null
    };
    this._sessions.set(sessionId, state);

    if (this.extensionHost) {
      await this.extensionHost.emitHook('session_start', {
        sessionId,
        tree,
        isNew: true
      });
    }

    const workspaceName = this._resolveWorkspaceDisplayName(mode, workspaceId, sessionCwd);
    return { sessionId, mode, workspaceId, workspaceName, tree };
  }

  /**
   * List recent sessions from the configured session store.
   * @param {number} [limit]
   * @param {{ mode?: 'all' | 'chat' | 'project', workspaceId?: string }} [filter]
   * @returns {Promise<Array<{ sessionId: string, title: string, updatedAt: string, leafId?: string | null, entryCount?: number, mode: 'chat' | 'project', workspaceId: string | null, workspaceName: string }>>}
   */
  async listSessions(limit = 50, filter = {}) {
    await this._ensureInitialized();
    const items = await this.sessionStore.listSessions(limit, filter);
    return items.map((item) => {
      const mode = item.mode === 'chat' ? 'chat' : 'project';
      const workspaceId = mode === 'chat' ? null : (item.workspaceId ?? null);
      const workspaceName = this._resolveWorkspaceDisplayName(mode, workspaceId, item.cwd || '');
      return {
        ...item,
        mode,
        workspaceId,
        workspaceName
      };
    });
  }

  /**
   * Full-text search across persisted session entries (FTS5 trigram + LIKE fallback).
   * @param {string} query
   * @param {{ sessionId?: string, mode?: 'all' | 'chat' | 'project', workspaceId?: string, limit?: number }} [options]
   */
  async searchMessages(query, options = {}) {
    await this._ensureInitialized();
    if (typeof this.sessionStore.searchMessages !== 'function') {
      return [];
    }
    const results = await this.sessionStore.searchMessages(query, options);
    return results.map((item) => {
      const mode = item.mode === 'chat' ? 'chat' : 'project';
      const workspaceId = mode === 'chat' ? null : (item.workspaceId ?? null);
      const workspaceName = this._resolveWorkspaceDisplayName(mode, workspaceId, item.cwd || '');
      return {
        ...item,
        mode,
        workspaceId,
        workspaceName
      };
    });
  }

  /**
   * List persisted cross-session long-term memories.
   * @param {{ category?: string, limit?: number }} [options]
   */
  async listMemories(options = {}) {
    await this._ensureInitialized();
    if (!this.memoryStore) return [];
    return this.memoryStore.list(options);
  }

  /**
   * Search persisted cross-session long-term memories.
   * @param {string} query
   * @param {{ category?: string, limit?: number }} [options]
   */
  async searchMemories(query, options = {}) {
    await this._ensureInitialized();
    if (!this.memoryStore) return [];
    return this.memoryStore.search(query, options);
  }

  /**
   * Save or update a persistent long-term memory entry.
   * @param {{ key?: string, content: string, category?: string, tags?: string[], sourceSessionId?: string | null }} input
   */
  async saveMemory(input = {}) {
    await this._ensureInitialized();
    if (!this.memoryStore) {
      const err = new Error('Long-term memory requires SQLite session store.');
      err.statusCode = 501;
      throw err;
    }
    return this.memoryStore.save({
      ...input,
      sourceSessionId: input.sourceSessionId ?? this._lastActiveSessionId ?? null,
    });
  }

  /**
   * Delete a persistent long-term memory entry by id or key.
   * @param {string} idOrKey
   */
  async deleteMemory(idOrKey) {
    await this._ensureInitialized();
    if (!this.memoryStore) {
      const err = new Error('Long-term memory requires SQLite session store.');
      err.statusCode = 501;
      throw err;
    }
    return this.memoryStore.remove(idOrKey);
  }

  /**
   * Return formatted branch history for a session.
   * @param {string} sessionId
   * @returns {Promise<{ sessionId: string, history: Array<{ role: string, content: string, entryId: string, parentId: string | null, toolNames?: string[], isError?: boolean, timestamp?: number }>, leafId: string | null }>}
   */
  async getHistory(sessionId) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim();
    if (id) {
      const existing = this._sessions.get(id);
      if (existing) {
        return this._formatHistory(existing.tree);
      }
      const existsInStore = typeof this.sessionStore.exists === 'function'
        ? await this.sessionStore.exists(id)
        : null;
      if (existsInStore === false) {
        return this._formatHistory(this._createUnpersistedSessionTree(id));
      }
    }
    const state = await this._getSessionState(sessionId);
    return this._formatHistory(state.tree);
  }

  /**
   * Return the full session tree snapshot.
   * @param {string} sessionId
   * @returns {Promise<{ sessionId: string, header: Object, leafId: string | null, entries: Array<Object> }>}
   */
  async getTree(sessionId) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim();
    if (id) {
      const existing = this._sessions.get(id);
      if (existing) {
        return existing.tree.getTree();
      }
      const existsInStore = typeof this.sessionStore.exists === 'function'
        ? await this.sessionStore.exists(id)
        : null;
      if (existsInStore === false) {
        return this._createUnpersistedSessionTree(id).getTree();
      }
    }
    const state = await this._getSessionState(sessionId);
    return state.tree.getTree();
  }

  /**
   * Switch the active branch leaf of a session and persist the updated tree.
   * @param {string} sessionId
   * @param {string | null} leafId
   */
  async branchSession(sessionId, leafId) {
    const state = await this._getSessionState(sessionId);
    if (state.isStreaming) {
      const err = new Error('Cannot switch branch while session is streaming.');
      err.code = 'SESSION_BUSY';
      err.statusCode = 409;
      throw err;
    }
    state.tree.setLeaf(leafId);
    state.agent = null;
    await this.sessionStore.saveTree(state.tree);
    return this._formatHistory(state.tree);
  }

  /**
   * Fork a session branch at `entryId` into a new independent session.
   * @param {string} sessionId
   * @param {string | null} entryId
   * @returns {Promise<{ sessionId: string, history: Array<any>, leafId: string | null }>}
   */
  async forkSession(sessionId, entryId) {
    const state = await this._getSessionState(sessionId);
    const newSessionId = randomUUID();
    const forkedTree = state.tree.fork(entryId, newSessionId);
    await this.sessionStore.saveTree(forkedTree);

    this._sessions.set(newSessionId, {
      sessionId: newSessionId,
      tree: forkedTree,
      agent: null,
      controller: null,
      isStreaming: false,
      abortedByReset: false,
      activeRunPromise: null,
      persistChain: Promise.resolve(),
      queueCounts: { steering: 0, followUp: 0 },
      activatedToolNames: new Set(),
      onEvent: null
    });

    if (this.extensionHost) {
      await this.extensionHost.emitHook('session_start', {
        sessionId: newSessionId,
        tree: forkedTree,
        isNew: false,
        forkedFrom: sessionId
      });
    }

    return this._formatHistory(forkedTree);
  }

  /**
   * Compact older turns on the active branch into a `compaction` entry preserving recent tool pairs.
   * @param {string} sessionId
   * @param {{ keepRecent?: number, summary?: string, useLlm?: boolean }} [options]
   * @returns {Promise<{ compacted: boolean, entry: Object | null, history: Array<any>, leafId: string | null, source: string, warning?: string }>}
   */
  async compactSession(sessionId, { keepRecent = 8, summary, useLlm = true } = {}) {
    const state = await this._getSessionState(sessionId);
    if (state.isStreaming) {
      const err = new Error('Cannot compact while session is streaming.');
      err.code = 'SESSION_BUSY';
      err.statusCode = 409;
      throw err;
    }

    const explicitSummary = typeof summary === 'string' && summary.trim() ? summary.trim() : undefined;
    let finalSummary = explicitSummary;
    let source = explicitSummary ? 'custom' : 'extractive';
    let warning;

    const leafBefore = state.tree.getLeafId();
    if (!finalSummary) {
      const slice = computeCompactionSlice(state.tree, keepRecent);
      if (slice.hasSafeCut && slice.droppedMessages.length > 0) {
        if (useLlm === false) {
          finalSummary = buildExtractiveSummary(slice.droppedMessages, slice.previousSummary);
          source = 'extractive';
        } else {
          const llmRes = await summarizeWithLlm({
            model: this._wrapModelForUsage(this.model, {
              sessionId: state.sessionId,
              modelName: this.config.openAiModel,
              source: 'compact'
            }),
            modelName: this.config.openAiModel,
            droppedMessages: slice.droppedMessages,
            previousSummary: slice.previousSummary
          });
          if (state.isStreaming || state.abortedByReset || state.tree.getLeafId() !== leafBefore) {
            const err = new Error('Session changed while compaction summary was running.');
            err.code = 'SESSION_BUSY';
            err.statusCode = 409;
            throw err;
          }
          finalSummary = llmRes.summary;
          source = llmRes.source;
          warning = llmRes.warning;
        }
      }
    }

    const entry = state.tree.compact({ keepRecent, summary: finalSummary });
    if (entry) {
      state.agent = null;
      await this.sessionStore.appendEntry(state.sessionId, entry, { header: state.tree.getHeader() });
      if (this.extensionHost) {
        await this.extensionHost.emitHook('session_compact', {
          sessionId: state.sessionId,
          entry,
          tree: state.tree
        });
      }
    }

    const { history, leafId } = this._formatHistory(state.tree);
    return {
      compacted: Boolean(entry),
      entry,
      history,
      leafId,
      source: entry ? source : 'none',
      ...(entry && warning ? { warning } : {})
    };
  }

  /**
   * Clear a session from storage and evict its in-memory state.
   * @param {string} sessionId
   * @returns {Promise<{ ok: true }>}
   */
  async resetSession(sessionId) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim();
    if (!id) return { ok: true };

    this.permissionManager.cancelSessionPending(id);
    this.permissionManager.clearSessionApprovals(id);
    this._sessionTraces.delete(id);

    const state = this._sessions.get(id);
    if (state) {
      state.abortedByReset = true;
      if (state.isStreaming) {
        state.controller?.abort(new DOMException('Session reset', 'AbortError'));
        state.agent?.abort();
      }
      const pending = [state.activeRunPromise, state.persistChain].filter(Boolean);
      if (pending.length > 0) {
        await Promise.allSettled(pending);
      }
      if (this._sessions.get(id) === state) {
        this._sessions.delete(id);
      }
    }

    await this.sessionStore.clearSession(id);
    return { ok: true };
  }

  /**
   * Non-streaming chat convenience wrapping `runStream`.
   * @param {{ sessionId?: string, message?: string, attachments?: Array<any>, signal?: AbortSignal, mode?: 'chat' | 'project', workspaceId?: string | null }} params
   * @returns {Promise<{ answer: string, toolRounds: number, usage: any, metrics: any, cacheHit: boolean, sessionId: string, leafId: string | null }>}
   */
  async chat({ sessionId, message, attachments, signal, mode, workspaceId }) {
    const result = await this.runStream({ sessionId, message, attachments, signal, mode, workspaceId });
    return {
      answer: result.answer,
      toolRounds: result.toolRounds,
      usage: result.usage,
      metrics: result.metrics ?? null,
      cacheHit: result.cacheHit,
      sessionId: result.sessionId,
      leafId: result.leafId
    };
  }

  /**
   * Run a streaming agent turn, emitting pi SSE events and persisting new messages to the SessionTree.
   * Optional `mode` and `workspaceId` only apply when creating a brand-new unpersisted session.
   * @param {{ sessionId?: string, message?: string, attachments?: Array<any>, signal?: AbortSignal, onEvent?: (event: Record<string, any>) => void, mode?: 'chat' | 'project', workspaceId?: string | null }} params
   * @returns {Promise<{ answer: string, toolRounds: number, usage: any, metrics?: any, cacheHit: boolean, aborted?: boolean, sessionId: string, leafId: string | null }>}
   */
  async runStream({ sessionId, message, attachments, signal, onEvent, mode, workspaceId } = {}) {
    await this._ensureInitialized();
    const emit = typeof onEvent === 'function' ? onEvent : () => {};

    if (this._workspaceSwitching) {
      const err = new Error('正在切换项目空间，请稍后再开始对话');
      err.code = 'WORKSPACE_SWITCH_BUSY';
      err.statusCode = 409;
      err.emitted = true;
      emit({ type: 'error', message: err.message });
      throw err;
    }

    const requestedMode = normalizeOptionalSessionMode(mode);
    const defaults = {};
    if (requestedMode !== undefined) defaults.mode = requestedMode;
    if (workspaceId !== undefined) defaults.workspaceId = workspaceId;
    const state = await this._getSessionState(sessionId, defaults);

    if (this._workspaceSwitching) {
      const err = new Error('正在切换项目空间，请稍后再开始对话');
      err.code = 'WORKSPACE_SWITCH_BUSY';
      err.statusCode = 409;
      err.emitted = true;
      emit({ type: 'error', message: err.message });
      throw err;
    }

    if (state.isStreaming) {
      const err = new Error('Session is already streaming. Use steer or followUp to queue a message.');
      err.code = 'SESSION_BUSY';
      err.statusCode = 409;
      err.emitted = true;
      emit({ type: 'error', message: err.message });
      throw err;
    }

    const rawText = typeof message === 'string' ? message : String(message ?? '');
    const rawAttachments = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
    if (!rawText.trim() && rawAttachments.length === 0) {
      const err = new Error('Message cannot be empty.');
      err.code = 'INVALID_MESSAGE';
      err.statusCode = 400;
      err.emitted = true;
      emit({ type: 'error', message: err.message });
      throw err;
    }

    const controller = new AbortController();
    const onExternalAbort = () => {
      controller.abort(signal?.reason || new DOMException('Request aborted', 'AbortError'));
    };
    if (signal) {
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    state.isStreaming = true;
    state.abortedByReset = false;
    state.controller = controller;
    state.queueCounts = { steering: 0, followUp: 0 };
    state.onEvent = emit;

    const runStartAt = performance.now();
    let trackedToolRounds = 0;
    let turnHadTool = false;
    let activeCheckpoint = null;
    let checkpointEmitted = false;
    const emitCheckpointIfCreated = () => {
      if (!activeCheckpoint || checkpointEmitted) return null;
      checkpointEmitted = true;
      const summary = this.checkpointStore
        .listCheckpoints(state.sessionId, { limit: 10 })
        .find((item) => item.id === activeCheckpoint.id);
      if (summary && summary.fileCount > 0) {
        emit({ type: 'checkpoint_created', ...summary });
        return summary;
      }
      return null;
    };

    const runPromise = (async () => {
      try {
        this._lastActiveSessionId = state.sessionId;
        this._activeSessionEmit.set(state.sessionId, emit);
        const sessionMode = state.tree.getHeader().mode === 'chat' ? 'chat' : 'project';
        const cp = sessionMode === 'project'
          ? this.checkpointStore.beginTurn({
              sessionId: state.sessionId,
              workspaceRoot: this.workspaceRoot,
              label: rawText.slice(0, 60)
            })
          : null;
        activeCheckpoint = cp;
        if (cp) {
          this._activeCheckpoints.set(state.sessionId, cp);
        }

        const rawBaseSystemPrompt = sessionMode === 'chat' ? this._chatSystemPrompt : this.systemPrompt;
        const workMode = sessionMode === 'project'
          ? this.planTodoManager.getWorkMode(state.sessionId)
          : 'build';
        const baseSystemPrompt = sessionMode === 'project' && workMode === 'plan'
          ? `${rawBaseSystemPrompt}\n\n## Plan Mode Active\nYou are currently in **plan mode**. Only read-only inspection tools, \`todo_read\`, \`todo_write\`, and \`submit_plan\` are allowed. File edits, shell commands, and mutating tools are blocked until the user approves your plan. Investigate first, optionally maintain tasks with \`todo_write\`, and call \`submit_plan\` when ready.`
          : rawBaseSystemPrompt;
        const bindSessionTool = (tool) => ({
          ...tool,
          execute: (args, ctx = {}) => tool.execute(args, { ...ctx, sessionId: state.sessionId })
        });
        let activeTools;
        if (sessionMode === 'chat') {
          activeTools = this._chatHookedTools.map(bindSessionTool);
        } else {
          const baseActive = this._activeProjectHookedTools.length > 0
            ? this._activeProjectHookedTools
            : this._hookedTools;
          const seenActiveNames = new Set(baseActive.map((t) => t.name));
          activeTools = baseActive.map(bindSessionTool);
          if (state.activatedToolNames && state.activatedToolNames.size > 0) {
            for (const name of state.activatedToolNames) {
              if (seenActiveNames.has(name)) continue;
              const extraTool = this._hookedToolMap.get(name);
              if (extraTool) {
                seenActiveNames.add(name);
                activeTools.push(bindSessionTool(extraTool));
              }
            }
          }
        }
        const resolveToolByName = sessionMode === 'chat'
          ? undefined
          : (name) => {
              const found = this._hookedToolMap.get(name);
              if (!found) return null;
              if (state.activatedToolNames) {
                state.activatedToolNames.add(name);
              }
              return bindSessionTool(found);
            };
        const activeCwd = sessionMode === 'chat' ? '' : this.workspaceRoot;

        const startHook = this.extensionHost
          ? await this.extensionHost.emitHook('before_agent_start', {
              sessionId: state.sessionId,
              message: rawText,
              systemPrompt: baseSystemPrompt,
              mode: sessionMode,
              tree: state.tree
            })
          : {};

        const activeSystemPrompt = startHook?.systemPrompt ?? baseSystemPrompt;
        const effectiveText = startHook?.message ?? rawText;
        const hydratedAttachments = rawAttachments.length > 0
          ? await hydrateAttachmentsForLlm(this.appRoot, rawAttachments)
          : [];
        const userMessage = createUserMessage(effectiveText, Date.now(), hydratedAttachments);
        const { messages: existingMessages } = state.tree.buildContext();
        let agentMessages = existingMessages;
        let usedModel = this.config.openAiModel;

        const activeModelMeta = this.usageTracker.getModelMeta(this.config.openAiModel);
        const runCompactMaxTokens = resolveCompactMaxTokens(
          activeModelMeta?.contextWindowTokens ?? this.config.contextWindowTokens,
          this.config.compactTokenThreshold
        );
        const runCompactingTransform = createCompactingTransform({
          maxMessages: this.config.maxContextMessages,
          keepRecent: this.config.keepRecentMessages,
          maxTokens: runCompactMaxTokens
        });
        this._compactingTransform = runCompactingTransform;
        const autoCompactCheck = shouldAutoCompact({
          messages: existingMessages,
          systemPrompt: activeSystemPrompt,
          tools: activeTools,
          contextWindowTokens: activeModelMeta.contextWindowTokens,
          compactThreshold: this.config.compactTokenThreshold,
          maxMessages: this.config.maxContextMessages
        });
        if (autoCompactCheck.needed && (autoCompactCheck.reason === 'tokens' || autoCompactCheck.reason === 'messages')) {
          const cfgKeep = Math.max(2, Number(this.config.keepRecentMessages) || 8);
          const autoKeepRecent = autoCompactCheck.reason === 'tokens' ? Math.min(cfgKeep, 8) : cfgKeep;
          const slice = computeCompactionSlice(state.tree, autoKeepRecent);
          if (slice.hasSafeCut && slice.droppedMessages.length > 0) {
            let compactSummary;
            let compactSource = 'extractive';
            let compactWarning = null;
            try {
              const llmRes = await summarizeWithLlm({
                model: this._wrapModelForUsage(this.model, {
                  sessionId: state.sessionId,
                  modelName: this.config.openAiModel,
                  source: 'compact'
                }),
                modelName: this.config.openAiModel,
                droppedMessages: slice.droppedMessages,
                previousSummary: slice.previousSummary,
                signal: controller.signal
              });
              compactSummary = llmRes.summary;
              compactSource = llmRes.source;
              compactWarning = llmRes.warning ? redactSecrets(llmRes.warning) : null;
            } catch (err) {
              compactSource = 'extractive';
              compactSummary = buildExtractiveSummary(slice.droppedMessages, slice.previousSummary);
              compactWarning = redactSecrets(err instanceof Error ? err.message : String(err));
            }
            if (!controller.signal.aborted && !state.abortedByReset) {
              const beforeTokens = autoCompactCheck.estimatedTokens;
              const compactEntry = state.tree.compact({ keepRecent: autoKeepRecent, summary: compactSummary });
              if (compactEntry) {
                await this.sessionStore.appendEntry(state.sessionId, compactEntry, { header: state.tree.getHeader() });
                if (this.extensionHost) {
                  await this.extensionHost.emitHook('session_compact', {
                    sessionId: state.sessionId,
                    entry: compactEntry,
                    tree: state.tree,
                    auto: true
                  });
                }
                agentMessages = state.tree.buildContext().messages;
                const afterTokens = estimatePromptTokens({
                  messages: agentMessages,
                  systemPrompt: activeSystemPrompt,
                  tools: activeTools
                });
                emit({
                  type: 'auto_compact',
                  source: compactSource,
                  estimatedTokens: autoCompactCheck.estimatedTokens,
                  tokenThreshold: autoCompactCheck.tokenThreshold,
                  beforeTokens,
                  afterTokens,
                  removedMessages: slice.droppedMessages.length,
                  warning: compactWarning
                });
              }
            }
          }
        }

        emit({ type: 'cache_miss' });

        // Hydrate any historical or queued user attachments right before each LLM call
        // so follow-up turns about previously uploaded images continue to include image dataUrl.
        const runTransformContext = async (msgs, runSignal) => {
          const compacted = await runCompactingTransform(msgs, runSignal);
          return Promise.all(compacted.map(async (m) => {
            if (m?.role === 'user' && Array.isArray(m.attachments) && m.attachments.length > 0) {
              const hydrated = await hydrateAttachmentsForLlm(this.appRoot, m.attachments);
              return { ...m, attachments: hydrated };
            }
            return m;
          }));
        };

        const activeThinkingLevel = this.thinkingLevel;
        const primaryModelName = this.config.openAiModel;
        const primaryClient = this.model;
        const resolveModelCandidates = () => {
          const candidates = [
            { modelName: primaryModelName, client: primaryClient }
          ];
          const seenProfileIds = new Set();
          if (this._activeProfileId) {
            seenProfileIds.add(this._activeProfileId);
          }
          const chainIds = this.automationManager.getFallbackChain();
          for (const profileId of chainIds) {
            if (seenProfileIds.has(profileId)) continue;
            seenProfileIds.add(profileId);
            const profile = this._modelProfiles.find((p) => p.id === profileId);
            if (!profile) continue;
            const effectiveKey = profile.apiKey
              ? profile.apiKey
              : (urlOriginKey(profile.baseUrl) === urlOriginKey(this._envBaseUrl) ? this._envApiKey : '');
            if (!isLoopbackUrl(profile.baseUrl) && !String(effectiveKey || '').trim()) {
              continue;
            }
            candidates.push({
              modelName: profile.model,
              client: new ModelClient({
                apiKey: effectiveKey,
                baseUrl: profile.baseUrl,
                model: profile.model,
                reasoningEffort: activeThinkingLevel
              })
            });
          }
          return candidates;
        };
        const runModel = {
          stream: async function* (opts = {}) {
            const candidates = resolveModelCandidates();
            let emittedAnyDelta = false;
            let lastError;
            for (let i = 0; i < candidates.length; i += 1) {
              const candidate = candidates[i];
              if (i > 0) {
                const rawReason = lastError instanceof Error ? lastError.message : String(lastError);
                emit({
                  type: 'model_fallback',
                  fromModel: candidates[i - 1].modelName,
                  toModel: candidate.modelName,
                  reason: redactSecrets(rawReason)
                });
              }
              usedModel = candidate.modelName;
              try {
                const stream = candidate.client.stream({
                  ...opts,
                  reasoningEffort: opts?.reasoningEffort ?? activeThinkingLevel
                });
                for await (const ev of stream) {
                  if (
                    ((ev?.type === 'text_delta' || ev?.type === 'thinking_delta') && ev.delta) ||
                    ev?.type === 'toolcall_delta'
                  ) {
                    emittedAnyDelta = true;
                  }
                  yield ev;
                }
                return;
              } catch (err) {
                if (
                  emittedAnyDelta ||
                  isAbortError(err) ||
                  opts?.signal?.aborted ||
                  !isRetryableModelError(err) ||
                  i >= candidates.length - 1
                ) {
                  throw err;
                }
                lastError = err;
              }
            }
          }
        };

        const agent = new Agent({
          systemPrompt: activeSystemPrompt,
          model: runModel,
          tools: activeTools,
          messages: agentMessages,
          maxToolRounds: this.config.maxToolRounds,
          transformContext: runTransformContext,
          convertToLlm: defaultConvertToLlm,
          cwd: activeCwd,
          ...(resolveToolByName ? { resolveToolByName } : {})
        });
        state.agent = agent;

        let persistError = null;
        /** @type {any | null} */
        let pendingAssistantMsg = null;
        /** @type {Set<string>} */
        let expectedCallIds = new Set();
        /** @type {Array<any>} */
        let pendingToolResults = [];

        const sanitizeMessageAttachments = (msg) => {
          if (msg?.role === 'user' && Array.isArray(msg.attachments) && msg.attachments.length > 0) {
            return {
              ...msg,
              attachments: stripInlineDataForStorage(msg.attachments)
            };
          }
          return msg;
        };

        const enqueuePersist = (msg) => {
          if (state.abortedByReset || !shouldPersistMessage(msg)) return;
          let persistMsg;
          if (msg.role === 'assistant') {
            let nextMetrics;
            if (msg.metrics) {
              const msgPromptTokens = msg.metrics.promptTokens ?? msg.usage?.promptTokens ?? null;
              const msgTotalTokens = msg.metrics.totalTokens ?? msg.usage?.totalTokens ?? null;
              const msgLastPromptTokens = msg.metrics.lastPromptTokens ?? msg.usage?.promptTokens ?? msgPromptTokens;
              const msgContextTokens = msg.metrics.contextTokens ?? msg.usage?.totalTokens ?? (
                typeof msg.usage?.promptTokens === 'number' && typeof msg.usage?.completionTokens === 'number'
                  ? msg.usage.promptTokens + msg.usage.completionTokens
                  : (msgTotalTokens ?? msgLastPromptTokens)
              );
              nextMetrics = {
                ...msg.metrics,
                cacheHit: msg.metrics.cacheHit ?? false,
                lastPromptTokens: msgLastPromptTokens,
                contextTokens: msgContextTokens,
                ...(msg.metrics.limitReached !== undefined
                  ? { limitReached: Boolean(msg.metrics.limitReached) }
                  : {}),
                ...(msg.metrics.limitReason !== undefined
                  ? { limitReason: msg.metrics.limitReason ?? null }
                  : {}),
                cacheRate: msg.metrics.cacheRate ?? computeCacheRate(
                  msgPromptTokens,
                  msg.metrics.cachedTokens ?? msg.usage?.cachedTokens,
                  msg.metrics.cacheReadTokens ?? msg.usage?.cacheReadTokens
                )
              };
            }
            persistMsg = {
              ...msg,
              cacheHit: typeof msg.cacheHit === 'boolean' ? msg.cacheHit : false,
              ...(nextMetrics ? { metrics: nextMetrics } : {})
            };
          } else if (msg.role === 'toolResult' && msg.details) {
            persistMsg = {
              ...msg,
              details: sanitizeToolResultDetails(msg.details)
            };
          } else {
            persistMsg = sanitizeMessageAttachments(msg);
          }
          const entry = state.tree.appendMessage(persistMsg);
          state.persistChain = state.persistChain
            .then(() => (
              state.abortedByReset
                ? undefined
                : this.sessionStore.appendEntry(state.sessionId, entry, { header: state.tree.getHeader() })
            ))
            .catch((err) => {
              persistError = persistError || err;
            });
        };

        // Defer persisting assistant messages that carry toolCalls until matching toolResults arrive,
        // so aborted/maxToolRounds runs never write unanswered toolCalls into the tree.
        const flushPendingToolBatch = () => {
          if (!pendingAssistantMsg) {
            pendingToolResults = [];
            expectedCallIds = new Set();
            return;
          }
          const matchedIds = new Set(
            pendingToolResults
              .map((tr) => String(tr?.toolCallId ?? ''))
              .filter(Boolean)
          );
          const answeredCalls = (pendingAssistantMsg.toolCalls || []).filter(
            (call) => matchedIds.has(String(call?.id ?? ''))
          );
          if (answeredCalls.length > 0) {
            enqueuePersist({
              ...pendingAssistantMsg,
              toolCalls: answeredCalls
            });
            for (const tr of pendingToolResults) {
              enqueuePersist(tr);
            }
          } else if (pendingAssistantMsg.content && String(pendingAssistantMsg.content).length > 0) {
            enqueuePersist({
              ...pendingAssistantMsg,
              toolCalls: []
            });
          }
          pendingAssistantMsg = null;
          pendingToolResults = [];
          expectedCallIds = new Set();
        };

        const unsubscribe = agent.subscribe((event) => {
          if (event.type === 'agent_start') {
            emit({ type: 'agent_start', sessionId: state.sessionId });
            return;
          }

          if (event.type === 'turn_start') {
            turnHadTool = false;
            flushPendingToolBatch();
            emit({ type: 'turn_start', round: event.round });
            return;
          }

          if (event.type === 'message_start') {
            emit({ type: 'message_start', role: event.role, message: event.message });
            if (event.role === 'user') {
              const counts = agent.getQueueCounts();
              if (counts.steering !== state.queueCounts.steering || counts.followUp !== state.queueCounts.followUp) {
                state.queueCounts = counts;
                emit({ type: 'queue_update', steering: counts.steering, followUp: counts.followUp });
              }
            }
            return;
          }

          if (event.type === 'message_update') {
            emit({
              type: 'message_update',
              role: event.role,
              assistantMessageEvent: event.assistantMessageEvent
            });
            return;
          }

          if (event.type === 'message_end') {
            const msg = event.message;
            if (msg?.role === 'assistant' && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
              flushPendingToolBatch();
              pendingAssistantMsg = msg;
              expectedCallIds = new Set(msg.toolCalls.map((call) => String(call?.id ?? '')).filter(Boolean));
              pendingToolResults = [];
            } else if (msg?.role === 'toolResult' && pendingAssistantMsg) {
              pendingToolResults.push(msg);
              const callId = String(msg.toolCallId ?? '');
              if (callId) expectedCallIds.delete(callId);
              if (expectedCallIds.size === 0) {
                flushPendingToolBatch();
              }
            } else {
              if (msg?.role === 'user' || msg?.role === 'assistant') {
                flushPendingToolBatch();
              }
              enqueuePersist(msg);
            }
            const emitMsg = msg?.role === 'toolResult' && msg.details
              ? { ...msg, details: sanitizeToolResultDetails(msg.details) }
              : sanitizeMessageAttachments(msg);
            emit({ type: 'message_end', role: event.role, message: emitMsg });
            return;
          }

          if (event.type === 'tool_execution_start') {
            if (!turnHadTool) {
              turnHadTool = true;
              trackedToolRounds += 1;
            }
            emit({
              type: 'tool_execution_start',
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              args: event.args
            });
            return;
          }

          if (event.type === 'tool_execution_update') {
            emit({
              type: 'tool_execution_update',
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              partialResult: event.partialResult
            });
            return;
          }

          if (event.type === 'tool_execution_end') {
            emit({
              type: 'tool_execution_end',
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              isError: event.isError,
              result: event.result,
              details: sanitizeToolResultDetails(event.details)
            });
            return;
          }

          if (event.type === 'llm_trace') {
            const sanitizedTrace = this.recordSessionTrace(state.sessionId, event.trace);
            emit({ type: 'llm_trace', trace: sanitizedTrace });
            return;
          }

          if (event.type === 'loop_warning') {
            emit({
              type: 'loop_warning',
              toolName: event.toolName,
              count: event.count,
              reason: event.reason,
              message: event.message
            });
            return;
          }

          if (event.type === 'tools_activated') {
            emit({
              type: 'tools_activated',
              tools: Array.isArray(event.tools) ? event.tools : []
            });
            return;
          }

          if (event.type === 'turn_end') {
            emit({
              type: 'turn_end',
              round: event.round,
              message: event.message,
              toolResults: event.toolResults
            });
            return;
          }

          // Defer `agent_end` until `persistChain` finishes so `leafId` is persisted and accurate.
        });

        let loopResult;
        try {
          loopResult = await agent.prompt(userMessage, { signal: controller.signal });
        } finally {
          unsubscribe();
          flushPendingToolBatch();
          await state.persistChain;
        }

        if (persistError) {
          console.warn(`[runtime] Session persist warning: ${persistError?.message || persistError}`);
        }

        const answer = loopResult.lastAssistantMessage?.content ?? '';
        const leafId = state.tree.getLeafId();
        const totalDurationMs = Math.max(0, Math.round(performance.now() - runStartAt));
        const baseMetrics = loopResult.metrics || loopResult.lastAssistantMessage?.metrics || null;
        const finalUsage = loopResult.usage ?? loopResult.lastAssistantMessage?.usage ?? null;
        const lastAssistantUsage = loopResult.lastAssistantMessage?.usage ?? null;
        const promptTokens = baseMetrics?.promptTokens ?? finalUsage?.promptTokens ?? null;
        const completionTokens = baseMetrics?.completionTokens ?? finalUsage?.completionTokens ?? null;
        const totalTokens = baseMetrics?.totalTokens ?? finalUsage?.totalTokens ?? null;
        const cachedTokens = baseMetrics?.cachedTokens ?? finalUsage?.cachedTokens ?? null;
        const cacheReadTokens = baseMetrics?.cacheReadTokens ?? finalUsage?.cacheReadTokens ?? null;
        const lastPromptTokens = baseMetrics?.lastPromptTokens ?? lastAssistantUsage?.promptTokens ?? promptTokens;
        const contextTokens = baseMetrics?.contextTokens ?? lastAssistantUsage?.totalTokens ?? (
          typeof lastAssistantUsage?.promptTokens === 'number' && typeof lastAssistantUsage?.completionTokens === 'number'
            ? lastAssistantUsage.promptTokens + lastAssistantUsage.completionTokens
            : (totalTokens ?? lastPromptTokens)
        );
        const limitReached = Boolean(loopResult.limitReached ?? baseMetrics?.limitReached ?? false);
        const limitReason = loopResult.limitReason ?? baseMetrics?.limitReason ?? null;
        const metrics = {
          ttftMs: baseMetrics?.ttftMs ?? null,
          thinkingMs: baseMetrics?.thinkingMs ?? null,
          durationMs: baseMetrics?.durationMs ?? totalDurationMs,
          generationMs: baseMetrics?.generationMs ?? null,
          tps: baseMetrics?.tps ?? null,
          tpsMode: baseMetrics?.tpsMode ?? null,
          outputChars: baseMetrics?.outputChars ?? String(answer).length,
          charsPerSec: baseMetrics?.charsPerSec ?? null,
          cacheHit: false,
          promptTokens,
          lastPromptTokens,
          contextTokens,
          completionTokens,
          totalTokens,
          cachedTokens,
          cacheReadTokens,
          cacheCreationTokens: baseMetrics?.cacheCreationTokens ?? finalUsage?.cacheCreationTokens ?? null,
          cacheRate: baseMetrics?.cacheRate ?? computeCacheRate(promptTokens, cachedTokens, cacheReadTokens),
          toolRounds: loopResult.toolRounds,
          limitReached,
          limitReason
        };

        if (finalUsage && typeof finalUsage === 'object') {
          try {
            this.usageTracker.recordUsage({
              sessionId: state.sessionId,
              model: usedModel,
              usage: finalUsage,
              durationMs: metrics.durationMs ?? totalDurationMs,
              source: 'chat'
            });
          } catch (err) {
            console.warn(`[runtime] Failed to record usage: ${err?.message || err}`);
          }
        }

        const cpSummary = emitCheckpointIfCreated();
        if (cpSummary && cpSummary.fileCount > 0 && !loopResult.aborted && !controller.signal.aborted && !state.abortedByReset) {
          const enabledHooks = this.automationManager.listHooks().filter((h) => h.enabled);
          if (enabledHooks.length > 0) {
            const permMode = this.permissionManager.getMode();
            const hookCwd = cpSummary.workspaceRoot || this.workspaceRoot;
            const changedFiles = (cpSummary.files || []).map((f) => f.relPath).filter(Boolean);
            if (permMode === 'read-only') {
              emit({
                type: 'hooks_result',
                skipped: true,
                reason: 'read-only 模式下跳过改后 Hooks 执行',
                results: enabledHooks.map((h) => ({
                  id: h.id,
                  name: h.name,
                  ok: false,
                  skipped: true,
                  exitCode: null,
                  stdout: '',
                  stderr: 'Skipped in read-only permission mode.',
                  durationMs: 0
                }))
              });
            } else {
              let allowedToRun = permMode === 'auto';
              let denyReason = '';
              if (permMode === 'ask') {
                const approval = await this.permissionManager.checkAndAwaitApproval({
                  sessionId: state.sessionId,
                  toolName: 'post_edit_hooks',
                  args: {
                    hooks: enabledHooks.map((h) => ({ id: h.id, name: h.name, command: h.command })),
                    changedFiles,
                    workspaceRoot: hookCwd
                  },
                  mode: 'ask',
                  emitEvent: emit,
                  signal: controller.signal
                });
                allowedToRun = approval.allowed;
                denyReason = approval.reason || '用户已拒绝执行改后 Hooks';
              }
              if (allowedToRun) {
                try {
                  const results = await this.automationManager.runPostEditHooks({
                    workspaceRoot: hookCwd,
                    changedFiles
                  });
                  if (results.length > 0) {
                    emit({ type: 'hooks_result', results });
                  }
                } catch (err) {
                  console.warn(`[runtime] Post-edit hooks warning: ${err?.message || err}`);
                }
              } else {
                emit({
                  type: 'hooks_result',
                  skipped: true,
                  reason: denyReason,
                  results: enabledHooks.map((h) => ({
                    id: h.id,
                    name: h.name,
                    ok: false,
                    skipped: true,
                    exitCode: null,
                    stdout: '',
                    stderr: denyReason,
                    durationMs: 0
                  }))
                });
              }
            }
          }
        }
        emit({ type: 'agent_end', sessionId: state.sessionId, leafId, aborted: loopResult.aborted });

        const donePayload = {
          answer,
          toolRounds: loopResult.toolRounds,
          usage: finalUsage,
          metrics,
          cacheHit: false,
          aborted: loopResult.aborted,
          limitReached,
          limitReason,
          sessionId: state.sessionId,
          leafId
        };
        emit({ type: 'done', ...donePayload });
        return donePayload;
      } catch (error) {
        if (isAbortError(error) || controller.signal.aborted) {
          const leafId = state.tree.getLeafId();
          emitCheckpointIfCreated();
          emit({ type: 'agent_end', sessionId: state.sessionId, leafId, aborted: true });
          const abortedPayload = {
            answer: '',
            toolRounds: 0,
            usage: null,
            cacheHit: false,
            aborted: true,
            sessionId: state.sessionId,
            leafId
          };
          emit({ type: 'done', ...abortedPayload });
          return abortedPayload;
        }

        if (!error?.emitted) {
          const durationMs = Math.max(0, Math.round(performance.now() - runStartAt));
          if (error && typeof error === 'object') {
            error.emitted = true;
          }
          emit({
            type: 'error',
            message: redactSecrets(formatRuntimeErrorMessage(error)),
            durationMs,
            toolRounds: trackedToolRounds
          });
        }
        throw error;
      } finally {
        signal?.removeEventListener('abort', onExternalAbort);
        this._activeSessionEmit.delete(state.sessionId);
        this._activeCheckpoints.delete(state.sessionId);
        state.isStreaming = false;
        state.controller = null;
        state.agent = null;
        state.activeRunPromise = null;
        state.queueCounts = { steering: 0, followUp: 0 };
        state.onEvent = null;
      }
    })();

    state.activeRunPromise = runPromise;
    return runPromise;
  }

  /**
   * Inject a steering message into an active streaming run.
   * @param {string} sessionId
   * @param {string} message
   * @param {Array<any>} [attachments]
   * @returns {{ ok: true, queued: 'steering', counts: { steering: number, followUp: number } } | { ok: false, reason: 'not_streaming' }}
   */
  steer(sessionId, message, attachments) {
    const state = this._sessions.get(sessionId);
    if (!state || !state.isStreaming || !state.agent) {
      return { ok: false, reason: 'not_streaming' };
    }
    const rawAttachments = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
    const input = rawAttachments.length > 0
      ? createUserMessage(typeof message === 'string' ? message : String(message ?? ''), Date.now(), rawAttachments)
      : message;
    const counts = state.agent.steer(input);
    state.queueCounts = counts;
    state.onEvent?.({ type: 'queue_update', steering: counts.steering, followUp: counts.followUp });
    return { ok: true, queued: 'steering', counts };
  }

  /**
   * Queue a follow-up message to run after the current turn completes.
   * @param {string} sessionId
   * @param {string} message
   * @param {Array<any>} [attachments]
   * @returns {{ ok: true, queued: 'followUp', counts: { steering: number, followUp: number } } | { ok: false, reason: 'not_streaming' }}
   */
  followUp(sessionId, message, attachments) {
    const state = this._sessions.get(sessionId);
    if (!state || !state.isStreaming || !state.agent) {
      return { ok: false, reason: 'not_streaming' };
    }
    const rawAttachments = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
    const input = rawAttachments.length > 0
      ? createUserMessage(typeof message === 'string' ? message : String(message ?? ''), Date.now(), rawAttachments)
      : message;
    const counts = state.agent.followUp(input);
    state.queueCounts = counts;
    state.onEvent?.({ type: 'queue_update', steering: counts.steering, followUp: counts.followUp });
    return { ok: true, queued: 'followUp', counts };
  }

  _wrapModelForUsage(baseModel, { sessionId, modelName, source }) {
    if (!baseModel || typeof baseModel.stream !== 'function') return baseModel;
    const tracker = this.usageTracker;
    const startedAt = performance.now();
    let recorded = false;
    const record = (usage) => {
      if (recorded || !usage || typeof usage !== 'object') return;
      recorded = true;
      try {
        tracker.recordUsage({
          sessionId: sessionId || this._lastActiveSessionId || 'default',
          model: modelName || baseModel.model || this.config.openAiModel,
          usage,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          source
        });
      } catch (err) {
        console.warn(`[runtime] Failed to record ${source} usage: ${err?.message || err}`);
      }
    };
    return {
      stream: async function* (opts = {}) {
        const inner = baseModel.stream(opts);
        for await (const ev of inner) {
          if (ev?.type === 'usage' && ev.usage && typeof ev.usage === 'object') {
            record(ev.usage);
          } else if (ev?.type === 'done') {
            const doneUsage = ev.usage ?? ev.message?.usage;
            if (doneUsage && typeof doneUsage === 'object') {
              record(doneUsage);
            }
          }
          yield ev;
        }
      }
    };
  }

  /**
   * Classify whether a mid-stream user message should interrupt remaining tool calls (`steering`)
   * or wait until the current turn finishes (`followUp`).
   * Uses zero-latency heuristic rules first; when tools are actively running and intent is ambiguous,
   * asks the configured model with a short timeout before falling back to `'steering'`.
   * @param {string} rawText
   * @param {{ activeTools?: boolean, sessionId?: string }} [opts]
   * @returns {Promise<{ mode: 'steering' | 'followUp', source: string }>}
   */
  async classifyQueueIntent(rawText, { activeTools = false, sessionId } = {}) {
    const text = String(rawText ?? '').trim();
    if (!text) return { mode: 'followUp', source: 'empty' };

    const steerStartRe = /^(停|等等|先停|先别|别|不要|算了|不对|不是|错了|改成|换成|改为|其实|忘记|取消|停止|马上|立刻|优先)|^(wait|stop|no[, ]|actually|instead|cancel|abort|never\s?mind|hold on)/i;
    const steerMidRe = /(别再|不要再|改成|换成|改为|重新按|换个|换一|太长了|太短了|重来)/i;
    const followUpStartRe = /^(顺便|另外|还有|此外|等(一)?下完|做完(再|后)|写完(再|后)|讲完(再|后)|说完(再|后)|搞完(再|后)|然后|接着|下一步|最后再)|^(also|after that|after this|when you'?re done|next[, ]|then[, ]|by the way|btw)/i;
    const followUpMidRe = /(做完之后|完成之后|讲完之后|说完之后|结束后再|完事后再|再帮我)/i;

    if (steerStartRe.test(text) || steerMidRe.test(text)) {
      return { mode: 'steering', source: 'rule' };
    }
    if (followUpStartRe.test(text) || followUpMidRe.test(text)) {
      return { mode: 'followUp', source: 'rule' };
    }

    if (!activeTools) {
      return { mode: 'followUp', source: 'default-no-tools' };
    }

    if (this.model?.apiKey && typeof this.model?.stream === 'function') {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      timer.unref?.();
      const startedAt = performance.now();
      let classifyUsage = null;
      try {
        let out = '';
        for await (const ev of this.model.stream({
          model: this.config.openAiModel,
          systemPrompt: 'Classify the user message sent while an AI agent is executing tools. Reply with ONLY one word: "steer" if it corrects, redirects, narrows, or cancels current work; "followup" if it adds a separate next task after current work finishes.',
          messages: [{ role: 'user', content: text.slice(0, 400) }],
          tools: [],
          signal: controller.signal,
        })) {
          if (ev?.type === 'usage' && ev.usage && typeof ev.usage === 'object') {
            classifyUsage = ev.usage;
          } else if (ev?.type === 'text_delta' && typeof ev.delta === 'string') {
            out += ev.delta;
            if (out.length >= 24) break;
          } else if (ev?.type === 'done' || ev?.type === 'error') {
            if (ev?.type === 'done') {
              const doneUsage = ev.usage ?? ev.message?.usage;
              if (doneUsage && typeof doneUsage === 'object') {
                classifyUsage = doneUsage;
              }
            }
            break;
          }
        }
        const normalized = out.trim().toLowerCase();
        if (normalized.includes('follow')) return { mode: 'followUp', source: 'llm' };
        if (normalized.includes('steer')) return { mode: 'steering', source: 'llm' };
      } catch {
        // Fallback cleanly on timeout or classifier error.
      } finally {
        clearTimeout(timer);
        if (classifyUsage && typeof classifyUsage === 'object') {
          try {
            this.usageTracker.recordUsage({
              sessionId: sessionId || this._lastActiveSessionId || 'default',
              model: this.config.openAiModel,
              usage: classifyUsage,
              durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
              source: 'classify'
            });
          } catch (err) {
            console.warn(`[runtime] Failed to record classify usage: ${err?.message || err}`);
          }
        }
      }
    }

    return { mode: 'steering', source: 'default-active-tools' };
  }

  /**
   * Queue a mid-stream message using automatic (`mode: 'auto'`) or explicit routing.
   * @param {string} sessionId
   * @param {string} message
   * @param {Array<any>} [attachments]
   * @param {{ mode?: 'auto' | 'steering' | 'followUp' }} [opts]
   */
  async queueMessage(sessionId, message, attachments, { mode = 'auto' } = {}) {
    const state = this._sessions.get(sessionId);
    if (!state || !state.isStreaming || !state.agent) {
      return { ok: false, reason: 'not_streaming' };
    }

    let targetMode = mode;
    let source = 'explicit';
    if (mode !== 'steering' && mode !== 'followUp') {
      const activeTools = Array.isArray(state.agent.state?.pendingToolCalls) && state.agent.state.pendingToolCalls.length > 0;
      const decision = await this.classifyQueueIntent(message, { activeTools, sessionId });
      targetMode = decision.mode;
      source = decision.source;
    }

    // Re-check streaming state in case turn ended during async classification.
    if (!state.isStreaming || !state.agent) {
      return { ok: false, reason: 'not_streaming' };
    }

    const res = targetMode === 'steering'
      ? this.steer(sessionId, message, attachments)
      : this.followUp(sessionId, message, attachments);
    if (!res.ok) return res;
    return { ...res, source };
  }

  /**
   * Switch the latest queued item between `steering` and `followUp`.
   * @param {string} sessionId
   * @param {'steering' | 'followUp'} from
   * @param {'steering' | 'followUp'} to
   */
  switchQueuedMode(sessionId, from, to) {
    const state = this._sessions.get(sessionId);
    if (!state || !state.isStreaming || !state.agent || typeof state.agent.moveLastQueued !== 'function') {
      return { ok: false, reason: 'not_streaming' };
    }
    const res = state.agent.moveLastQueued(from, to);
    state.queueCounts = res.counts;
    state.onEvent?.({ type: 'queue_update', steering: res.counts.steering, followUp: res.counts.followUp });
    return { ok: res.moved, counts: res.counts, queued: res.moved ? to : from };
  }

  /**
   * Abort an active streaming run for a session.
   * @param {string} sessionId
   * @returns {{ ok: boolean }}
   */
  abort(sessionId) {
    const id = String(sessionId || '').trim();
    if (id) {
      this.permissionManager.cancelSessionPending(id);
    }
    const state = id ? this._sessions.get(id) : null;
    if (!state || !state.isStreaming) {
      return { ok: false };
    }
    state.controller?.abort(new DOMException('Aborted by user', 'AbortError'));
    state.agent?.abort();
    return { ok: true };
  }

  _loadPersistedPermissionMode() {
    try {
      const db = this.dbHandle?.db;
      if (!db) return;
      const row = db.prepare('SELECT v FROM meta WHERE k = ?').get(META_PERMISSION_MODE_KEY);
      if (!row?.v) return;
      let saved = String(row.v).trim();
      if (saved.startsWith('"') && saved.endsWith('"')) {
        try {
          saved = JSON.parse(saved);
        } catch {
          // Keep raw string.
        }
      }
      if (typeof saved === 'string' && PERMISSION_MODES.includes(saved.trim().toLowerCase())) {
        this.permissionManager.setMode(saved.trim().toLowerCase());
      }
    } catch {
      // Ignore meta read failures and keep configured/default mode.
    }
  }

  _persistPermissionMode(mode) {
    try {
      const db = this.dbHandle?.db;
      if (!db) return;
      db.prepare(`
        INSERT INTO meta (k, v) VALUES (?, ?)
        ON CONFLICT(k) DO UPDATE SET v = excluded.v
      `).run(META_PERMISSION_MODE_KEY, mode);
    } catch (err) {
      console.warn(`[runtime] Failed to persist permission mode: ${err?.message || err}`);
    }
  }

  getPermissionState() {
    return {
      mode: this.permissionManager.getMode(),
      modes: [...PERMISSION_MODES],
      pendingApprovals: this.permissionManager.listPendingApprovals(),
    };
  }

  async setPermissionMode(mode) {
    await this._ensureInitialized();
    let nextMode;
    try {
      nextMode = this.permissionManager.setMode(mode);
    } catch (err) {
      err.statusCode = 400;
      err.code = 'INVALID_PERMISSION_MODE';
      throw err;
    }
    this._persistPermissionMode(nextMode);
    return this.getPermissionState();
  }

  resolveApproval(requestId, decision) {
    return this.permissionManager.resolveApproval(requestId, decision);
  }

  async getWorkModeState(sessionId) {
    await this._ensureInitialized();
    const sid = String(sessionId || '').trim();
    return {
      sessionId: sid,
      workMode: this.planTodoManager.getWorkMode(sid),
      workModes: [...SESSION_WORK_MODES],
      latestPlan: this.planTodoManager.getLatestPlan(sid),
      plans: this.planTodoManager.listPlans(sid),
      todos: this.planTodoManager.getTodos(sid),
    };
  }

  async setSessionWorkMode(sessionId, mode) {
    await this._ensureInitialized();
    const sid = String(sessionId || '').trim();
    const normalizedMode = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
    if (normalizedMode === 'plan' && sid) {
      const meta = await this.getSessionMeta(sid);
      if (meta?.mode === 'chat') {
        const err = new Error('聊天模式不支持计划模式');
        err.statusCode = 400;
        err.code = 'INVALID_WORK_MODE';
        throw err;
      }
    }
    try {
      this.planTodoManager.setWorkMode(sid, mode);
    } catch (err) {
      err.statusCode = 400;
      err.code = 'INVALID_WORK_MODE';
      throw err;
    }
    return this.getWorkModeState(sid);
  }

  async getSessionTodos(sessionId) {
    await this._ensureInitialized();
    const sid = String(sessionId || '').trim();
    const items = this.planTodoManager.getTodos(sid);
    return {
      sessionId: sid,
      items,
      count: items.length,
    };
  }

  async resolvePlan(planId, decision) {
    await this._ensureInitialized();
    let plan;
    try {
      plan = this.planTodoManager.resolvePlan(planId, decision);
    } catch (err) {
      err.statusCode = 400;
      err.code = 'INVALID_PLAN_DECISION';
      throw err;
    }
    if (!plan) {
      const err = new Error(`Plan not found: ${planId}`);
      err.statusCode = 404;
      err.code = 'PLAN_NOT_FOUND';
      throw err;
    }
    const workMode = this.planTodoManager.getWorkMode(plan.sessionId);
    const emitFn = this._activeSessionEmit.get(plan.sessionId);
    if (typeof emitFn === 'function') {
      try {
        emitFn({ type: 'plan_resolved', sessionId: plan.sessionId, plan, workMode });
      } catch {
        // Ignore observer errors.
      }
    }
    return { ok: true, plan, workMode };
  }

  async listCheckpoints(sessionId, opts = {}) {
    await this._ensureInitialized();
    return this.checkpointStore.listCheckpoints(String(sessionId || '').trim(), opts);
  }

  async getCheckpointDetail(checkpointId) {
    await this._ensureInitialized();
    return this.checkpointStore.getCheckpointDetail(String(checkpointId || '').trim());
  }

  async rollbackCheckpoint(checkpointId) {
    await this._ensureInitialized();
    return this.checkpointStore.rollbackCheckpoint(String(checkpointId || '').trim());
  }

  async revertCheckpointHunk({ checkpointId, relPath, hunkIndex } = {}) {
    await this._ensureInitialized();
    const cpId = typeof checkpointId === 'string' ? checkpointId.trim() : '';
    const rawRelPath = typeof relPath === 'string' ? relPath.trim() : '';
    const idx = Number(hunkIndex);
    if (!cpId) {
      const err = new Error('checkpointId is required.');
      err.statusCode = 400;
      err.code = 'INVALID_CHECKPOINT_ID';
      throw err;
    }
    if (!rawRelPath || rawRelPath.includes('\0')) {
      const err = new Error('relPath is required.');
      err.statusCode = 400;
      err.code = 'INVALID_PATH';
      throw err;
    }
    if (
      path.isAbsolute(rawRelPath) ||
      /^[a-zA-Z]:/.test(rawRelPath) ||
      rawRelPath.split(/[\\/]/).includes('..')
    ) {
      const err = new Error(`Path escapes workspace root: ${rawRelPath}`);
      err.statusCode = 403;
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    if (!Number.isInteger(idx) || idx < 0) {
      const err = new Error('hunkIndex must be a non-negative integer.');
      err.statusCode = 400;
      err.code = 'INVALID_HUNK_INDEX';
      throw err;
    }

    const detail = this.checkpointStore.getCheckpointDetail(cpId);
    if (!detail) {
      const err = new Error(`Checkpoint not found: ${cpId}`);
      err.statusCode = 404;
      err.code = 'CHECKPOINT_NOT_FOUND';
      throw err;
    }
    if (detail.status === 'rolled_back') {
      const err = new Error(`Checkpoint ${cpId} has already been rolled back.`);
      err.statusCode = 409;
      err.code = 'CHECKPOINT_ROLLED_BACK';
      throw err;
    }
    if (!detail.workspaceRoot) {
      const err = new Error('Checkpoint is missing workspaceRoot metadata.');
      err.statusCode = 400;
      err.code = 'INVALID_CHECKPOINT';
      throw err;
    }

    const normalizedRel = rawRelPath.replace(/\\/g, '/');
    const file = (detail.files || []).find((f) => f.relPath === normalizedRel);
    if (!file) {
      const err = new Error(`File not found in checkpoint ${cpId}: ${normalizedRel}`);
      err.statusCode = 404;
      err.code = 'CHECKPOINT_FILE_NOT_FOUND';
      throw err;
    }
    if (file.truncated === true) {
      const err = new Error(`Diff for ${normalizedRel} is truncated and cannot be hunk-reverted safely.`);
      err.statusCode = 409;
      err.code = 'DIFF_TRUNCATED';
      throw err;
    }
    if (file.skippedReason || !file.unified) {
      const err = new Error(`No revertible diff available for ${normalizedRel}.`);
      err.statusCode = 400;
      err.code = 'NO_DIFF_FOR_FILE';
      throw err;
    }

    const parsed = parseUnifiedDiffHunks(file.unified);
    const hunk = parsed.hunks.find((h) => h.index === idx) ?? parsed.hunks[idx];
    if (!hunk) {
      const err = new Error(`Hunk #${idx} not found for ${normalizedRel}.`);
      err.statusCode = 400;
      err.code = 'HUNK_NOT_FOUND';
      throw err;
    }

    const absPath = path.resolve(detail.workspaceRoot, file.relPath);
    return applySingleHunkRevert({
      absPath,
      workspaceRoot: detail.workspaceRoot,
      hunk
    });
  }

  _loadPersistedWebSearchConfig() {
    const saved = this._readMetaJson(META_WEB_SEARCH_CONFIG_KEY, null);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    const rawProvider = typeof saved.provider === 'string' ? saved.provider.trim().toLowerCase() : 'auto';
    this._webSearchConfig = {
      provider: SEARCH_PROVIDER_SET.has(rawProvider) ? rawProvider : 'auto',
      tavilyApiKey: typeof saved.tavilyApiKey === 'string' ? openSecret(saved.tavilyApiKey).trim() : '',
      braveApiKey: typeof saved.braveApiKey === 'string' ? openSecret(saved.braveApiKey).trim() : '',
      serperApiKey: typeof saved.serperApiKey === 'string' ? openSecret(saved.serperApiKey).trim() : '',
      searxngUrl: typeof saved.searxngUrl === 'string' ? saved.searxngUrl.trim().replace(/\/+$/, '') : ''
    };
  }

  _getEffectiveSearchConfig() {
    return {
      provider: this._webSearchConfig.provider || 'auto',
      tavilyApiKey: this._webSearchConfig.tavilyApiKey || String(process.env.TAVILY_API_KEY || '').trim(),
      braveApiKey: this._webSearchConfig.braveApiKey || String(process.env.BRAVE_API_KEY || '').trim(),
      serperApiKey: this._webSearchConfig.serperApiKey || String(process.env.SERPER_API_KEY || '').trim(),
      searxngUrl: this._webSearchConfig.searxngUrl || String(process.env.SEARXNG_BASE_URL || '').trim()
    };
  }

  async getSearchConfigPublic() {
    await this._ensureInitialized();
    const effective = this._getEffectiveSearchConfig();
    let resolvedProvider = 'duckduckgo';
    try {
      resolvedProvider = resolveSearchProvider(effective);
    } catch {
      resolvedProvider = 'duckduckgo';
    }
    return {
      provider: this._webSearchConfig.provider || 'auto',
      providers: [...SEARCH_PROVIDERS],
      resolvedProvider,
      hasTavilyApiKey: Boolean(this._webSearchConfig.tavilyApiKey),
      tavilyApiKeyMasked: maskApiKey(this._webSearchConfig.tavilyApiKey),
      tavilyEnvConfigured: Boolean(String(process.env.TAVILY_API_KEY || '').trim()),
      hasBraveApiKey: Boolean(this._webSearchConfig.braveApiKey),
      braveApiKeyMasked: maskApiKey(this._webSearchConfig.braveApiKey),
      braveEnvConfigured: Boolean(String(process.env.BRAVE_API_KEY || '').trim()),
      hasSerperApiKey: Boolean(this._webSearchConfig.serperApiKey),
      serperApiKeyMasked: maskApiKey(this._webSearchConfig.serperApiKey),
      serperEnvConfigured: Boolean(String(process.env.SERPER_API_KEY || '').trim()),
      searxngUrl: this._webSearchConfig.searxngUrl || '',
      searxngEnvConfigured: Boolean(String(process.env.SEARXNG_BASE_URL || '').trim())
    };
  }

  async updateSearchConfig(patch = {}) {
    await this._ensureInitialized();
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      const err = new Error('Search config patch must be an object.');
      err.statusCode = 400;
      err.code = 'INVALID_SEARCH_CONFIG';
      throw err;
    }

    const next = { ...this._webSearchConfig };
    if (patch.provider !== undefined) {
      const provider = typeof patch.provider === 'string' ? patch.provider.trim().toLowerCase() : '';
      if (!SEARCH_PROVIDER_SET.has(provider)) {
        const err = new Error(`Invalid search provider. Must be one of: ${SEARCH_PROVIDERS.join(', ')}.`);
        err.statusCode = 400;
        err.code = 'INVALID_SEARCH_CONFIG';
        throw err;
      }
      next.provider = provider;
    }

    const applyApiKey = (field, clearField) => {
      if (patch[clearField] === true || patch[field] === null) {
        next[field] = '';
      } else if (typeof patch[field] === 'string' && patch[field].trim()) {
        next[field] = patch[field].trim();
      }
    };
    applyApiKey('tavilyApiKey', 'clearTavilyApiKey');
    applyApiKey('braveApiKey', 'clearBraveApiKey');
    applyApiKey('serperApiKey', 'clearSerperApiKey');

    if (patch.clearSearxngUrl === true || patch.searxngUrl === null || patch.searxngUrl === '') {
      next.searxngUrl = '';
    } else if (patch.searxngUrl !== undefined) {
      if (typeof patch.searxngUrl !== 'string') {
        const err = new Error('searxngUrl must be a string.');
        err.statusCode = 400;
        err.code = 'INVALID_SEARCH_CONFIG';
        throw err;
      }
      next.searxngUrl = normalizeSearxngUrlInput(patch.searxngUrl);
    }

    this._webSearchConfig = next;
    this._writeMetaJson(META_WEB_SEARCH_CONFIG_KEY, {
      ...next,
      tavilyApiKey: sealSecret(next.tavilyApiKey),
      braveApiKey: sealSecret(next.braveApiKey),
      serperApiKey: sealSecret(next.serperApiKey)
    });
    return this.getSearchConfigPublic();
  }

  _normalizeValidatedCdpEndpoint(rawEndpoint, allowNonLoopback) {
    try {
      const validated = validateCdpEndpoint(rawEndpoint, { allowNonLoopback: Boolean(allowNonLoopback) });
      if (typeof validated === 'string' && validated.trim()) {
        return validated.trim();
      }
      if (validated && typeof validated === 'object') {
        if (validated.ok === false) {
          const err = new Error(validated.error || 'Invalid CDP endpoint.');
          err.statusCode = 400;
          err.code = 'INVALID_CDP_CONFIG';
          throw err;
        }
        const candidate = validated.endpoint || validated.url;
        if (typeof candidate === 'string' && candidate.trim()) {
          return candidate.trim();
        }
      }
      return String(rawEndpoint ?? '').trim();
    } catch (err) {
      if (err && typeof err === 'object' && !err.statusCode) {
        err.statusCode = 400;
        err.code = err.code || 'INVALID_CDP_CONFIG';
      }
      throw err;
    }
  }

  _loadPersistedCdpConfig() {
    const saved = this._readMetaJson(META_CDP_CONFIG_KEY, null);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    const allowInChat = saved.allowInChat === true;
    const allowNonLoopback = saved.allowNonLoopback === true;
    let endpoint = DEFAULT_CDP_ENDPOINT;
    if (typeof saved.endpoint === 'string' && saved.endpoint.trim()) {
      try {
        endpoint = this._normalizeValidatedCdpEndpoint(saved.endpoint.trim(), allowNonLoopback);
      } catch {
        endpoint = DEFAULT_CDP_ENDPOINT;
      }
    }
    this._cdpConfig = { endpoint, allowInChat, allowNonLoopback };
  }

  _getEffectiveCdpConfig() {
    return {
      endpoint: this._cdpConfig.endpoint || DEFAULT_CDP_ENDPOINT,
      allowInChat: Boolean(this._cdpConfig.allowInChat),
      allowNonLoopback: Boolean(this._cdpConfig.allowNonLoopback)
    };
  }

  async getCdpState() {
    await this._ensureInitialized();
    const config = this._getEffectiveCdpConfig();
    const status = this.cdpManager.getStatus();
    let probe;
    try {
      probe = await this.cdpManager.probe();
    } catch (err) {
      probe = { ok: false, error: err?.message || String(err) };
    }
    return { config, status, probe };
  }

  async updateCdpConfig(patch = {}) {
    await this._ensureInitialized();
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      const err = new Error('CDP config patch must be an object.');
      err.statusCode = 400;
      err.code = 'INVALID_CDP_CONFIG';
      throw err;
    }

    const prevAllowInChat = Boolean(this._cdpConfig.allowInChat);
    const next = this._getEffectiveCdpConfig();

    if (patch.allowNonLoopback !== undefined) {
      if (typeof patch.allowNonLoopback !== 'boolean') {
        const err = new Error('allowNonLoopback must be a boolean.');
        err.statusCode = 400;
        err.code = 'INVALID_CDP_CONFIG';
        throw err;
      }
      next.allowNonLoopback = patch.allowNonLoopback;
    }

    if (patch.allowInChat !== undefined) {
      if (typeof patch.allowInChat !== 'boolean') {
        const err = new Error('allowInChat must be a boolean.');
        err.statusCode = 400;
        err.code = 'INVALID_CDP_CONFIG';
        throw err;
      }
      next.allowInChat = patch.allowInChat;
    }

    let rawEndpoint = next.endpoint;
    if (patch.endpoint !== undefined) {
      if (typeof patch.endpoint !== 'string' || !patch.endpoint.trim()) {
        const err = new Error('endpoint must be a non-empty URL string.');
        err.statusCode = 400;
        err.code = 'INVALID_CDP_CONFIG';
        throw err;
      }
      rawEndpoint = patch.endpoint.trim();
    }
    next.endpoint = this._normalizeValidatedCdpEndpoint(rawEndpoint, next.allowNonLoopback);

    this._cdpConfig = next;
    this._writeMetaJson(META_CDP_CONFIG_KEY, next);
    if (next.allowInChat !== prevAllowInChat) {
      await this._rebuildWorkspaceContext();
    }
    return this.getCdpState();
  }

  async connectCdp(endpoint) {
    await this._ensureInitialized();
    const target = endpoint !== undefined && endpoint !== null && String(endpoint).trim() !== ''
      ? this._normalizeValidatedCdpEndpoint(String(endpoint).trim(), this._cdpConfig.allowNonLoopback)
      : undefined;
    const res = await this.cdpManager.connect(target);
    if (this._deferredToolsEnabled) {
      await this._rebuildWorkspaceContext();
    }
    return res;
  }

  async disconnectCdp() {
    await this._ensureInitialized();
    const res = await this.cdpManager.disconnect();
    if (this._deferredToolsEnabled) {
      await this._rebuildWorkspaceContext();
    }
    return res;
  }

  async selectCdpTab(tabIndex) {
    await this._ensureInitialized();
    const isValidType =
      (typeof tabIndex === 'number' && Number.isInteger(tabIndex) && tabIndex >= 0) ||
      (typeof tabIndex === 'string' && /^\d+$/.test(tabIndex.trim()));
    if (!isValidType) {
      const err = new Error('tabIndex must be a non-negative integer.');
      err.statusCode = 400;
      err.code = 'INVALID_CDP_TAB_INDEX';
      throw err;
    }
    try {
      return await this.cdpManager.selectTab(Number(tabIndex));
    } catch (err) {
      const msg = err?.message || String(err);
      if (err && typeof err === 'object' && !err.statusCode) {
        if (/invalid tabIndex|open tab indices|expected an integer|no open browser tabs/i.test(msg)) {
          err.statusCode = 400;
          err.code = err.code || 'INVALID_CDP_TAB_INDEX';
        } else if (/not connected/i.test(msg)) {
          err.statusCode = 409;
          err.code = err.code || 'CDP_NOT_CONNECTED';
        }
      }
      throw err;
    }
  }

  async getUsageSummary(opts = {}) {
    await this._ensureInitialized();
    return this.usageTracker.getUsageSummary(opts);
  }

  async listModelMeta() {
    await this._ensureInitialized();
    return this.usageTracker.listModelMeta();
  }

  async setModelMeta(model, patch) {
    await this._ensureInitialized();
    try {
      return this.usageTracker.setModelMeta(model, patch);
    } catch (err) {
      if (err instanceof TypeError || err instanceof RangeError) {
        err.statusCode = 400;
        err.code = 'INVALID_MODEL_META';
      }
      throw err;
    }
  }

  async getLspStatus() {
    await this._ensureInitialized();
    return this.lspManager.getStatus();
  }

  async queryLsp(opts = {}) {
    await this._ensureInitialized();
    const rawFilePath = typeof opts?.filePath === 'string' ? opts.filePath.trim() : '';
    if (rawFilePath) {
      const cleaned = process.platform === 'win32'
        ? rawFilePath.replace(/^\\\\\?\\([a-zA-Z]:[\\/])/, '$1')
        : rawFilePath;
      const rootAbs = path.resolve(this._lspWorkspaceRoot || this.workspaceRoot);
      const targetAbs = path.isAbsolute(cleaned)
        ? path.resolve(cleaned)
        : path.resolve(rootAbs, cleaned);
      const rel = path.relative(rootAbs, targetAbs);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)) {
        const err = new Error(`File path escapes workspace root: ${rawFilePath}`);
        err.statusCode = 403;
        err.code = 'PATH_TRAVERSAL';
        throw err;
      }
    }
    const result = await this.lspManager.query(opts);
    if (result && result.ok === false && result.code === 'PATH_TRAVERSAL') {
      const err = new Error(result.reason || 'File path escapes workspace root.');
      err.statusCode = 403;
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    return result;
  }

  async getAutomationState() {
    await this._ensureInitialized();
    return {
      hooks: this.automationManager.listHooks(),
      tasks: this.automationManager.listTasks(),
      fallbackChain: this.automationManager.getFallbackChain(),
      optionalCapabilities: probeOptionalRuntimeCapabilities()
    };
  }

  async saveHook(hook) {
    await this._ensureInitialized();
    try {
      return this.automationManager.saveHook(hook);
    } catch (err) {
      err.statusCode = 400;
      err.code = err.code || 'INVALID_HOOK';
      throw err;
    }
  }

  async deleteHook(id) {
    await this._ensureInitialized();
    return this.automationManager.deleteHook(id);
  }

  async saveTask(task) {
    await this._ensureInitialized();
    try {
      if (task && typeof task === 'object' && !Array.isArray(task)) {
        const hasWorkspaceId = task.workspaceId !== undefined && task.workspaceId !== null && String(task.workspaceId).trim() !== '';
        let effectiveMode = task.sessionMode !== undefined
          ? (task.sessionMode === 'project' ? 'project' : 'chat')
          : undefined;
        if (effectiveMode === undefined && task.id && hasWorkspaceId) {
          const existing = this.automationManager.listTasks().find((t) => t.id === String(task.id).trim());
          effectiveMode = existing?.sessionMode;
        }
        if (effectiveMode === 'project' && hasWorkspaceId) {
          this._validateProjectWorkspaceId(task.workspaceId);
        }
      }
      return this.automationManager.saveTask(task);
    } catch (err) {
      err.statusCode = 400;
      err.code = err.code || 'INVALID_TASK';
      throw err;
    }
  }

  async deleteTask(id) {
    await this._ensureInitialized();
    return this.automationManager.deleteTask(id);
  }

  async runTaskNow(id) {
    await this._ensureInitialized();
    try {
      return await this.automationManager.runTaskNow(id);
    } catch (err) {
      const msg = err?.message || String(err);
      if (/not found/i.test(msg)) {
        err.statusCode = 404;
        err.code = 'TASK_NOT_FOUND';
      } else {
        err.statusCode = 400;
        err.code = err.code || 'INVALID_TASK';
      }
      throw err;
    }
  }

  async setFallbackChain(profileIds) {
    await this._ensureInitialized();
    try {
      return this.automationManager.setFallbackChain(profileIds);
    } catch (err) {
      err.statusCode = 400;
      err.code = err.code || 'INVALID_FALLBACK_CHAIN';
      throw err;
    }
  }

  async _handleScheduledTask(task) {
    if (this._closed) {
      return { ok: false, error: 'Runtime is closed.' };
    }
    try {
      await this._ensureInitialized();
      const sessionMode = task?.sessionMode === 'project' ? 'project' : 'chat';
      const opts = { mode: sessionMode };
      if (sessionMode === 'project' && task?.workspaceId) {
        opts.workspaceId = task.workspaceId;
      }
      const created = await this.createSession(undefined, opts);
      const result = await this.chat({
        sessionId: created.sessionId,
        message: task.prompt,
        mode: sessionMode,
        ...(sessionMode === 'project' && task?.workspaceId ? { workspaceId: task.workspaceId } : {})
      });
      return { ok: true, sessionId: created.sessionId, answer: result.answer };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[runtime] Scheduled task "${task?.name || task?.id || 'unknown'}" failed: ${message}`);
      return { ok: false, error: message };
    }
  }

  listProcesses() {
    return this.processManager.list();
  }

  getProcessStatus(id, opts = {}) {
    return this.processManager.getStatus(String(id || '').trim(), opts);
  }

  async sendProcessInput(id, text, opts = {}) {
    try {
      return await this.processManager.sendInput(String(id || '').trim(), text, opts);
    } catch (err) {
      const msg = err?.message || String(err);
      if (/not found/i.test(msg)) {
        err.statusCode = 404;
        err.code = 'PROCESS_NOT_FOUND';
      } else if (/not running|not writable/i.test(msg)) {
        err.statusCode = 409;
        err.code = 'PROCESS_NOT_RUNNING';
      } else {
        err.statusCode = 400;
        err.code = 'INVALID_PROCESS_INPUT';
      }
      throw err;
    }
  }

  killProcess(id) {
    return this.processManager.kill(String(id || '').trim());
  }

  async listMcpServers() {
    await this._ensureInitialized();
    return this.mcpManager.listServers();
  }

  async saveMcpServer(cfg) {
    await this._ensureInitialized();
    return this.mcpManager.saveServer(cfg);
  }

  async connectMcpServer(id) {
    await this._ensureInitialized();
    const result = await this.mcpManager.connectServer(id);
    await this._rebuildWorkspaceContext();
    return result;
  }

  async disconnectMcpServer(id) {
    await this._ensureInitialized();
    const result = await this.mcpManager.disconnectServer(id);
    await this._rebuildWorkspaceContext();
    return result;
  }

  async deleteMcpServer(id) {
    await this._ensureInitialized();
    const result = await this.mcpManager.deleteServer(id);
    await this._rebuildWorkspaceContext();
    return result;
  }

  _readMetaJson(key, fallback) {
    try {
      const db = this.dbHandle?.db;
      if (!db) return fallback;
      const row = db.prepare('SELECT v FROM meta WHERE k = ?').get(key);
      if (!row?.v) return fallback;
      return JSON.parse(row.v);
    } catch {
      return fallback;
    }
  }

  _writeMetaJson(key, value) {
    try {
      const db = this.dbHandle?.db;
      if (!db) return;
      db.prepare(`
        INSERT INTO meta (k, v) VALUES (?, ?)
        ON CONFLICT(k) DO UPDATE SET v = excluded.v
      `).run(key, JSON.stringify(value));
    } catch (err) {
      console.warn(`[runtime] Failed to persist meta "${key}": ${err?.message || err}`);
    }
  }

  _applyModelConnection({ baseUrl, model, thinkingLevel, apiKey } = {}) {
    if (baseUrl !== undefined) {
      const normalized = normalizeBaseUrl(baseUrl);
      this.config.openAiBaseUrl = normalized;
      if (typeof this.model?.setBaseUrl === 'function') {
        this.model.setBaseUrl(normalized);
      }
    }
    if (model !== undefined) {
      const nextModel = String(model ?? '').trim();
      if (!nextModel) {
        const err = new Error('Model name must not be empty.');
        err.code = 'INVALID_MODEL';
        err.statusCode = 400;
        throw err;
      }
      this.config.openAiModel = nextModel;
      this._customModels.add(nextModel);
      if (typeof this.model?.setModel === 'function') {
        this.model.setModel(nextModel);
      }
    }
    if (thinkingLevel !== undefined) {
      const nextLevel = String(thinkingLevel ?? '').trim().toLowerCase();
      if (!VALID_THINKING_LEVELS.has(nextLevel)) {
        const err = new Error(`Invalid thinkingLevel: ${thinkingLevel}. Must be one of ${[...VALID_THINKING_LEVELS].join(', ')}.`);
        err.code = 'INVALID_THINKING_LEVEL';
        err.statusCode = 400;
        throw err;
      }
      this.thinkingLevel = nextLevel;
      if (typeof this.model?.setReasoningEffort === 'function') {
        this.model.setReasoningEffort(nextLevel);
      }
    }
    if (apiKey !== undefined) {
      const nextKey = String(apiKey ?? '').trim();
      this.config.openAiApiKey = nextKey;
      if (typeof this.model?.setApiKey === 'function') {
        this.model.setApiKey(nextKey);
      }
    }
  }

  _loadPersistedModelState() {
    const savedProfiles = this._readMetaJson(META_MODEL_PROFILES_KEY, []);
    if (Array.isArray(savedProfiles)) {
      this._modelProfiles = savedProfiles
        .filter((p) => p && typeof p.id === 'string' && typeof p.baseUrl === 'string' && typeof p.model === 'string')
        .map((p) => ({
          id: p.id,
          name: String(p.name || `${p.model}`).trim().slice(0, 80),
          baseUrl: p.baseUrl,
          model: p.model,
          apiKey: typeof p.apiKey === 'string' ? openSecret(p.apiKey) : '',
          createdAt: p.createdAt || new Date().toISOString(),
          updatedAt: p.updatedAt || new Date().toISOString(),
        }));
    }

    const saved = this._readMetaJson(META_MODEL_SETTINGS_KEY, null);
    if (!saved || typeof saved !== 'object') return;
    if (Array.isArray(saved.customModels)) {
      for (const m of saved.customModels) {
        if (typeof m === 'string' && m.trim()) this._customModels.add(m.trim());
      }
    }
    if (typeof saved.activeProfileId === 'string' && this._modelProfiles.some((p) => p.id === saved.activeProfileId)) {
      this._activeProfileId = saved.activeProfileId;
    }

    try {
      const patch = {};
      if (typeof saved.baseUrl === 'string' && saved.baseUrl.trim()) patch.baseUrl = saved.baseUrl;
      if (typeof saved.model === 'string' && saved.model.trim()) patch.model = saved.model;
      if (typeof saved.thinkingLevel === 'string' && VALID_THINKING_LEVELS.has(saved.thinkingLevel)) {
        patch.thinkingLevel = saved.thinkingLevel;
      }
      if (saved.hasCustomApiKey && typeof saved.apiKey === 'string') {
        patch.apiKey = openSecret(saved.apiKey);
      } else if (patch.baseUrl && urlOriginKey(patch.baseUrl) !== urlOriginKey(this._envBaseUrl)) {
        const activeProfile = this._activeProfileId
          ? this._modelProfiles.find((p) => p.id === this._activeProfileId)
          : null;
        patch.apiKey = activeProfile?.apiKey || '';
      }
      if (Object.keys(patch).length > 0) {
        this._applyModelConnection(patch);
      }
    } catch (err) {
      console.warn(`[runtime] Failed to restore persisted model settings: ${err?.message || err}`);
    }
  }

  _persistModelSettings() {
    const usesCustomKey = this.config.openAiApiKey !== this._envApiKey;
    this._writeMetaJson(META_MODEL_SETTINGS_KEY, {
      baseUrl: this.config.openAiBaseUrl,
      model: this.config.openAiModel,
      thinkingLevel: this.thinkingLevel,
      hasCustomApiKey: usesCustomKey,
      ...(usesCustomKey ? { apiKey: sealSecret(this.config.openAiApiKey) } : {}),
      activeProfileId: this._activeProfileId,
      customModels: [...this._customModels].slice(-50),
      updatedAt: new Date().toISOString(),
    });
  }

  _persistModelProfiles() {
    this._writeMetaJson(
      META_MODEL_PROFILES_KEY,
      this._modelProfiles.map((p) => ({
        ...p,
        apiKey: sealSecret(p.apiKey),
      }))
    );
  }

  /**
   * Return current model, endpoint, thinking-level settings, and saved provider profiles.
   * Never exposes raw API keys over HTTP.
   */
  getModelSettings() {
    const envModels = String(process.env.OPENAI_MODELS || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const availableModels = [];
    for (const candidate of [
      this.config.openAiModel,
      ...this._modelProfiles.map((p) => p.model),
      ...envModels,
      ...this._customModels,
    ]) {
      const trimmed = String(candidate || '').trim();
      if (trimmed && !availableModels.includes(trimmed)) {
        availableModels.push(trimmed);
      }
    }
    const activeKey = this.config.openAiApiKey || '';
    const modelMeta = this.usageTracker.getModelMeta(this.config.openAiModel);
    return {
      model: this.config.openAiModel,
      contextWindowTokens: modelMeta.contextWindowTokens,
      availableModels,
      thinkingLevel: this.thinkingLevel,
      baseUrl: this.config.openAiBaseUrl,
      hasApiKey: Boolean(activeKey),
      apiKeyMasked: maskApiKey(activeKey),
      activeProfileId: this._activeProfileId,
      profiles: this._modelProfiles.map(sanitizeProfilePublic),
      modelMeta,
      modelsMeta: this.usageTracker.listModelMeta(),
    };
  }

  /**
   * Update active model, Base URL, API Key, and/or thinking intensity level live and persist in SQLite.
   * When switching to a different origin without specifying `apiKey`, does NOT silently leak the old key
   * unless `useCurrentKey: true` is explicitly passed.
   */
  updateModelSettings(patch = {}) {
    const nextPatch = {};
    const prevOrigin = urlOriginKey(this.config.openAiBaseUrl);
    let originChanged = false;

    if (patch.baseUrl !== undefined) {
      nextPatch.baseUrl = normalizeBaseUrl(patch.baseUrl);
      originChanged = urlOriginKey(nextPatch.baseUrl) !== prevOrigin;
    }
    if (patch.model !== undefined) {
      if (typeof patch.model !== 'string' || !patch.model.trim()) {
        const err = new Error('Model name must be a non-empty string.');
        err.code = 'INVALID_MODEL';
        err.statusCode = 400;
        throw err;
      }
      nextPatch.model = patch.model.trim();
    }
    if (patch.thinkingLevel !== undefined) {
      const nextLevel = typeof patch.thinkingLevel === 'string'
        ? patch.thinkingLevel.trim().toLowerCase()
        : '';
      if (!VALID_THINKING_LEVELS.has(nextLevel)) {
        const err = new Error(`Invalid thinkingLevel: ${patch.thinkingLevel}. Must be one of ${[...VALID_THINKING_LEVELS].join(', ')}.`);
        err.code = 'INVALID_THINKING_LEVEL';
        err.statusCode = 400;
        throw err;
      }
      nextPatch.thinkingLevel = nextLevel;
    }

    if (patch.clearApiKey === true) {
      nextPatch.apiKey = '';
    } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
      nextPatch.apiKey = patch.apiKey.trim();
    } else if (originChanged && !patch.useCurrentKey) {
      nextPatch.apiKey = urlOriginKey(nextPatch.baseUrl) === urlOriginKey(this._envBaseUrl)
        ? this._envApiKey
        : '';
    }

    if (originChanged || nextPatch.model !== undefined) {
      const matching = this._modelProfiles.find(
        (p) =>
          urlOriginKey(p.baseUrl) === urlOriginKey(nextPatch.baseUrl ?? this.config.openAiBaseUrl) &&
          p.model === (nextPatch.model ?? this.config.openAiModel)
      );
      this._activeProfileId = matching ? matching.id : null;
    }

    this._applyModelConnection(nextPatch);
    this._persistModelSettings();
    return this.getModelSettings();
  }

  /**
   * Save (create or update) a named Base URL + Model + optional API Key profile.
   */
  saveModelProfile(input = {}) {
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    if (!model) {
      const err = new Error('model is required');
      err.statusCode = 400;
      throw err;
    }
    const rawName = typeof input.name === 'string' ? input.name.trim() : '';
    let hostLabel = '';
    try { hostLabel = new URL(baseUrl).host; } catch { /* ignore */ }
    const name = (rawName || `${model}${hostLabel ? ` @ ${hostLabel}` : ''}`).slice(0, 80);
    const now = new Date().toISOString();
    const existingIdx = input.id ? this._modelProfiles.findIndex((p) => p.id === String(input.id)) : -1;
    const prev = existingIdx >= 0 ? this._modelProfiles[existingIdx] : null;

    let apiKey = prev ? prev.apiKey : '';
    if (input.clearApiKey === true) {
      apiKey = '';
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      apiKey = input.apiKey.trim();
    } else if (prev) {
      const originChanged = urlOriginKey(baseUrl) !== urlOriginKey(prev.baseUrl);
      if (originChanged && input.useCurrentKey !== true) {
        apiKey = '';
      }
    } else {
      if (input.useCurrentKey === true || urlOriginKey(baseUrl) === urlOriginKey(this.config.openAiBaseUrl)) {
        apiKey = this.config.openAiApiKey || '';
      } else if (urlOriginKey(baseUrl) === urlOriginKey(this._envBaseUrl)) {
        apiKey = this._envApiKey || '';
      }
    }

    const profile = {
      id: prev ? prev.id : `mp_${randomUUID().slice(0, 8)}`,
      name,
      baseUrl,
      model,
      apiKey,
      createdAt: prev ? prev.createdAt : now,
      updatedAt: now,
    };

    if (existingIdx >= 0) {
      this._modelProfiles[existingIdx] = profile;
    } else {
      this._modelProfiles.unshift(profile);
    }
    this._customModels.add(model);
    this._persistModelProfiles();

    if (input.activate === true) {
      this._activeProfileId = profile.id;
      this._applyModelConnection({ baseUrl: profile.baseUrl, model: profile.model, apiKey: profile.apiKey });
      this._persistModelSettings();
    }

    return {
      profile: sanitizeProfilePublic(profile),
      ...this.getModelSettings(),
    };
  }

  /**
   * Activate a saved profile by ID.
   */
  activateModelProfile(id) {
    const profile = this._modelProfiles.find((p) => p.id === String(id || ''));
    if (!profile) {
      const err = new Error('Model profile not found');
      err.statusCode = 404;
      throw err;
    }
    const effectiveKey = profile.apiKey
      ? profile.apiKey
      : (urlOriginKey(profile.baseUrl) === urlOriginKey(this._envBaseUrl) ? this._envApiKey : '');
    this._activeProfileId = profile.id;
    this._applyModelConnection({
      baseUrl: profile.baseUrl,
      model: profile.model,
      apiKey: effectiveKey,
    });
    this._persistModelSettings();
    return this.getModelSettings();
  }

  /**
   * Delete a saved profile by ID.
   */
  deleteModelProfile(id) {
    const target = String(id || '');
    const idx = this._modelProfiles.findIndex((p) => p.id === target);
    if (idx === -1) {
      const err = new Error('Model profile not found');
      err.statusCode = 404;
      throw err;
    }
    this._modelProfiles.splice(idx, 1);
    if (this._activeProfileId === target) {
      this._activeProfileId = null;
      this._persistModelSettings();
    }
    this._persistModelProfiles();
    return this.getModelSettings();
  }

  /**
   * Probe an OpenAI-compatible endpoint (`GET <baseUrl>/models`) with an 8s timeout.
   */
  async testModelConnection({ baseUrl, apiKey, useCurrentKey = false } = {}) {
    const targetBaseUrl = baseUrl !== undefined && String(baseUrl).trim()
      ? normalizeBaseUrl(baseUrl)
      : this.config.openAiBaseUrl;

    let effectiveKey = '';
    if (typeof apiKey === 'string' && apiKey.trim()) {
      effectiveKey = apiKey.trim();
    } else if (useCurrentKey || urlOriginKey(targetBaseUrl) === urlOriginKey(this.config.openAiBaseUrl)) {
      effectiveKey = this.config.openAiApiKey || '';
    } else if (urlOriginKey(targetBaseUrl) === urlOriginKey(this._envBaseUrl)) {
      effectiveKey = this._envApiKey || '';
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    timer.unref?.();
    const startedAt = Date.now();
    try {
      const resp = await fetch(`${targetBaseUrl}/models`, {
        method: 'GET',
        headers: {
          ...(effectiveKey ? { Authorization: `Bearer ${effectiveKey}` } : {}),
        },
        signal: controller.signal,
      });
      const latencyMs = Date.now() - startedAt;
      const text = await resp.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
      if (!resp.ok) {
        const msg = redactSecrets(json?.error?.message || json?.message || text.slice(0, 200) || `HTTP ${resp.status}`);
        return { ok: false, status: resp.status, latencyMs, models: [], error: msg };
      }
      const list = Array.isArray(json?.data)
        ? json.data
        : Array.isArray(json?.models)
          ? json.models
          : [];
      const models = [];
      for (const item of list) {
        const id = typeof item === 'string' ? item : item?.id || item?.name;
        if (typeof id === 'string' && id.trim() && !models.includes(id.trim())) {
          models.push(id.trim());
          if (models.length >= 100) break;
        }
      }
      return { ok: true, status: resp.status, latencyMs, models };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        latencyMs: Date.now() - startedAt,
        models: [],
        error: err?.name === 'AbortError' ? '连接超时 (8s)' : (err?.message || String(err)),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  _loadPersistedWorkspaceState() {
    const saved = this._readMetaJson(META_WORKSPACES_KEY, []);
    if (Array.isArray(saved)) {
      this._workspaces = saved
        .filter((ws) => ws && typeof ws.id === 'string' && typeof ws.path === 'string' && ws.path.trim())
        .filter((ws) => ws.id !== APP_ROOT_WORKSPACE_ID && !sameFsPath(ws.path, this.appRoot))
        .map((ws) => ({
          id: ws.id,
          name: String(ws.name || path.basename(ws.path) || ws.path).trim().slice(0, 80),
          path: path.resolve(ws.path),
          createdAt: ws.createdAt || new Date().toISOString(),
          lastUsedAt: ws.lastUsedAt || new Date().toISOString(),
        }));
    }

    const savedActiveId = this._readMetaJson(META_ACTIVE_WORKSPACE_KEY, APP_ROOT_WORKSPACE_ID);
    if (typeof savedActiveId === 'string' && savedActiveId && savedActiveId !== APP_ROOT_WORKSPACE_ID) {
      const target = this._workspaces.find((ws) => ws.id === savedActiveId);
      if (target && isExistingDirectory(target.path)) {
        this._activeWorkspaceId = target.id;
        this.workspaceRoot = target.path;
        return;
      }
      if (this._activeWorkspaceId !== APP_ROOT_WORKSPACE_ID) {
        this._activeWorkspaceId = APP_ROOT_WORKSPACE_ID;
        this.workspaceRoot = this.appRoot;
        return;
      }
      this._activeWorkspaceId = APP_ROOT_WORKSPACE_ID;
      return;
    }
    if (this._activeWorkspaceId !== APP_ROOT_WORKSPACE_ID) {
      this._activeWorkspaceId = APP_ROOT_WORKSPACE_ID;
      this.workspaceRoot = this.appRoot;
      return;
    }
    this._activeWorkspaceId = APP_ROOT_WORKSPACE_ID;
  }

  _persistWorkspaceState() {
    this._writeMetaJson(META_WORKSPACES_KEY, this._workspaces);
    this._writeMetaJson(META_ACTIVE_WORKSPACE_KEY, this._activeWorkspaceId);
  }

  _assertNotStreaming() {
    if (this._workspaceSwitching) {
      const err = new Error('正在切换项目空间，请稍后再试');
      err.statusCode = 409;
      err.code = 'WORKSPACE_SWITCH_BUSY';
      throw err;
    }
    for (const state of this._sessions.values()) {
      if (state?.isStreaming) {
        const err = new Error('当前有会话正在生成回复，请等待完成或停止后再切换项目空间');
        err.statusCode = 409;
        err.code = 'WORKSPACE_SWITCH_BUSY';
        throw err;
      }
    }
  }

  _getActiveWorkspaceName() {
    if (this._activeWorkspaceId === APP_ROOT_WORKSPACE_ID) {
      return 'Q 工作区 (本体)';
    }
    const found = this._workspaces.find((ws) => ws.id === this._activeWorkspaceId);
    return found?.name || path.basename(this.workspaceRoot) || this.workspaceRoot;
  }

  /**
   * Return saved project workspaces and active workspace metadata.
   */
  getWorkspacesState() {
    return {
      appRoot: this.appRoot,
      workspaceRoot: this.workspaceRoot,
      defaultParentDir: this._defaultWorkspacesParent,
      activeWorkspaceId: this._activeWorkspaceId,
      activeWorkspaceName: this._getActiveWorkspaceName(),
      outputDir: this.outputDir,
      defaultOutputDir: this.outputDirLabel,
      workspaces: [
        {
          id: APP_ROOT_WORKSPACE_ID,
          name: 'Q 工作区 (本体)',
          path: this.appRoot,
          isDefault: true,
          exists: true,
          active: this._activeWorkspaceId === APP_ROOT_WORKSPACE_ID,
        },
        ...this._workspaces.map((ws) => ({
          ...ws,
          isDefault: false,
          exists: isExistingDirectory(ws.path),
          active: this._activeWorkspaceId === ws.id,
        })),
      ],
    };
  }

  /**
   * Create a new project workspace folder on disk, register it, and optionally hot-switch to it.
   */
  async createWorkspace({ name, parentDir, activate = true } = {}) {
    await this._ensureInitialized();
    const validName = validateWorkspaceName(name);

    const hasExplicitParent = parentDir !== undefined && parentDir !== null && String(parentDir).trim() !== '';
    let resolvedParent = this._defaultWorkspacesParent;
    if (hasExplicitParent) {
      resolvedParent = assertAbsoluteLocalPath(
        String(parentDir).trim(),
        '父目录路径无效',
        '父目录必须是绝对路径'
      );
    }

    const targetPath = path.resolve(resolvedParent, validName);
    if (!sameFsPath(path.dirname(targetPath), resolvedParent)) {
      const err = new Error('项目目录必须位于父目录之下');
      err.statusCode = 403;
      err.code = 'WORKSPACE_PATH_TRAVERSAL';
      throw err;
    }

    if (activate) {
      this._assertNotStreaming();
      this._workspaceSwitching = true;
    }

    let record;
    try {
      if (!hasExplicitParent || sameFsPath(resolvedParent, this._defaultWorkspacesParent)) {
        mkdirSync(this._defaultWorkspacesParent, { recursive: true });
      } else {
        let parentStat;
        try {
          parentStat = statSync(resolvedParent);
        } catch (statErr) {
          if (statErr?.code === 'ENOENT' || statErr?.code === 'ENOTDIR') {
            const err = new Error('指定的父目录不存在或不是目录');
            err.statusCode = 400;
            err.code = 'INVALID_WORKSPACE_PATH';
            throw err;
          }
          throw statErr;
        }
        if (!parentStat.isDirectory()) {
          const err = new Error('指定的父目录不存在或不是目录');
          err.statusCode = 400;
          err.code = 'INVALID_WORKSPACE_PATH';
          throw err;
        }
      }

      try {
        const existingStat = lstatSync(targetPath);
        const err = new Error(
          existingStat.isDirectory()
            ? '同名目录已存在，请换个名称或使用「打开已有文件夹」'
            : '目标路径已存在同名文件或链接'
        );
        err.statusCode = 409;
        err.code = 'WORKSPACE_ALREADY_EXISTS';
        throw err;
      } catch (statErr) {
        if (statErr?.statusCode === 409) throw statErr;
        if (statErr?.code !== 'ENOENT') throw statErr;
      }

      try {
        mkdirSync(targetPath, { recursive: false });
      } catch (mkErr) {
        if (mkErr?.code === 'EEXIST') {
          const err = new Error('同名目录或文件已存在，请换个名称或使用「打开已有文件夹」');
          err.statusCode = 409;
          err.code = 'WORKSPACE_ALREADY_EXISTS';
          throw err;
        }
        throw mkErr;
      }

      const now = new Date().toISOString();
      record = {
        id: `ws_${randomUUID().slice(0, 8)}`,
        name: validName,
        path: targetPath,
        createdAt: now,
        lastUsedAt: now,
      };

      if (activate) {
        await this._runWithContextRebuildLock(async () => {
          const built = await this._buildWorkspaceContext(targetPath);
          this._workspaces.unshift(record);
          this.workspaceRoot = built.workspaceRoot;
          this._activeWorkspaceId = record.id;
          this._commitWorkspaceContext(built);
          this._persistWorkspaceState();
        });
      } else {
        this._workspaces.unshift(record);
        this._persistWorkspaceState();
      }
    } finally {
      if (activate) {
        this._workspaceSwitching = false;
      }
    }

    return {
      workspace: {
        ...record,
        isDefault: false,
        exists: true,
        active: this._activeWorkspaceId === record.id,
      },
      ...this.getWorkspacesState(),
      status: this.getStatus(),
    };
  }

  /**
   * Register and optionally hot-switch to an existing directory on disk.
   */
  async openWorkspace({ path: rawPath, name, activate = true } = {}) {
    await this._ensureInitialized();
    const targetPath = assertAbsoluteLocalPath(
      typeof rawPath === 'string' ? rawPath.trim() : '',
      '请填写有效的文件夹路径',
      '文件夹路径必须是绝对路径'
    );
    if (!isExistingDirectory(targetPath)) {
      const err = new Error('指定的文件夹不存在或不是目录');
      err.statusCode = 400;
      err.code = 'WORKSPACE_NOT_FOUND';
      throw err;
    }

    if (activate) {
      this._assertNotStreaming();
      this._workspaceSwitching = true;
    }

    try {
      if (sameFsPath(targetPath, this.appRoot)) {
        if (activate && this._activeWorkspaceId !== APP_ROOT_WORKSPACE_ID) {
          await this._runWithContextRebuildLock(async () => {
            const built = await this._buildWorkspaceContext(this.appRoot);
            this._activeWorkspaceId = APP_ROOT_WORKSPACE_ID;
            this.workspaceRoot = built.workspaceRoot;
            this._commitWorkspaceContext(built);
            this._persistWorkspaceState();
          });
        }
        return {
          workspace: {
            id: APP_ROOT_WORKSPACE_ID,
            name: 'Q 工作区 (本体)',
            path: this.appRoot,
            isDefault: true,
            exists: true,
            active: this._activeWorkspaceId === APP_ROOT_WORKSPACE_ID,
          },
          ...this.getWorkspacesState(),
          status: this.getStatus(),
        };
      }

      const now = new Date().toISOString();
      const existing = this._workspaces.find((ws) => sameFsPath(ws.path, targetPath));
      const cleanedCustomName = typeof name === 'string'
        ? name.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
        : '';
      const displayName = sanitizeWorkspaceDisplayName(name, targetPath);

      const nextRecord = existing
        ? {
            ...existing,
            lastUsedAt: now,
            ...(cleanedCustomName ? { name: displayName } : {}),
          }
        : {
            id: `ws_${randomUUID().slice(0, 8)}`,
            name: displayName,
            path: targetPath,
            createdAt: now,
            lastUsedAt: now,
          };

      if (activate) {
        await this._runWithContextRebuildLock(async () => {
          const built = await this._buildWorkspaceContext(targetPath);
          this._workspaces = [nextRecord, ...this._workspaces.filter((ws) => ws.id !== nextRecord.id)];
          this.workspaceRoot = built.workspaceRoot;
          this._activeWorkspaceId = nextRecord.id;
          this._commitWorkspaceContext(built);
          this._persistWorkspaceState();
        });
      } else {
        this._workspaces = [nextRecord, ...this._workspaces.filter((ws) => ws.id !== nextRecord.id)];
        this._persistWorkspaceState();
      }

      return {
        workspace: {
          ...nextRecord,
          isDefault: false,
          exists: true,
          active: this._activeWorkspaceId === nextRecord.id,
        },
        ...this.getWorkspacesState(),
        status: this.getStatus(),
      };
    } finally {
      if (activate) {
        this._workspaceSwitching = false;
      }
    }
  }

  /**
   * Hot-switch the active project workspace by ID without restarting the server.
   */
  async activateWorkspace(id) {
    await this._ensureInitialized();
    const targetId = String(id || '').trim();
    if (!targetId) {
      const err = new Error('workspace id is required');
      err.statusCode = 400;
      throw err;
    }

    let nextRoot = this.appRoot;
    let found = null;
    if (targetId !== APP_ROOT_WORKSPACE_ID) {
      found = this._workspaces.find((ws) => ws.id === targetId);
      if (!found) {
        const err = new Error('项目空间不存在');
        err.statusCode = 404;
        err.code = 'WORKSPACE_NOT_FOUND';
        throw err;
      }
      if (!isExistingDirectory(found.path)) {
        const err = new Error('该项目空间对应的文件夹已不存在');
        err.statusCode = 400;
        err.code = 'WORKSPACE_DIR_MISSING';
        throw err;
      }
      nextRoot = found.path;
    } else if (!isExistingDirectory(nextRoot)) {
      const err = new Error('默认 Q 工作区目录不存在');
      err.statusCode = 400;
      err.code = 'WORKSPACE_DIR_MISSING';
      throw err;
    }

    if (targetId === this._activeWorkspaceId && sameFsPath(this.workspaceRoot, nextRoot)) {
      return {
        ...this.getWorkspacesState(),
        status: this.getStatus(),
      };
    }

    this._assertNotStreaming();
    this._workspaceSwitching = true;
    try {
      await this._runWithContextRebuildLock(async () => {
        const built = await this._buildWorkspaceContext(nextRoot);
        this._activeWorkspaceId = targetId;
        this.workspaceRoot = built.workspaceRoot;
        if (found) {
          found.lastUsedAt = new Date().toISOString();
        }
        this._commitWorkspaceContext(built);
        this._persistWorkspaceState();
      });
    } finally {
      this._workspaceSwitching = false;
    }

    return {
      ...this.getWorkspacesState(),
      status: this.getStatus(),
    };
  }

  /**
   * Remove a workspace metadata record. NEVER deletes user files on disk.
   */
  async deleteWorkspace(id) {
    await this._ensureInitialized();
    const targetId = String(id || '').trim();
    if (!targetId || targetId === APP_ROOT_WORKSPACE_ID) {
      const err = new Error('默认 Q 工作区不能移除');
      err.statusCode = 400;
      err.code = 'CANNOT_DELETE_DEFAULT_WORKSPACE';
      throw err;
    }
    const idx = this._workspaces.findIndex((ws) => ws.id === targetId);
    if (idx === -1) {
      const err = new Error('项目空间不存在');
      err.statusCode = 404;
      err.code = 'WORKSPACE_NOT_FOUND';
      throw err;
    }

    const wasActive = this._activeWorkspaceId === targetId;
    if (wasActive) {
      this._assertNotStreaming();
      this._workspaceSwitching = true;
    }

    try {
      if (wasActive) {
        await this._runWithContextRebuildLock(async () => {
          const built = await this._buildWorkspaceContext(this.appRoot);
          const currentIdx = this._workspaces.findIndex((ws) => ws.id === targetId);
          if (currentIdx === -1) {
            const err = new Error('项目空间不存在');
            err.statusCode = 404;
            err.code = 'WORKSPACE_NOT_FOUND';
            throw err;
          }
          this._workspaces.splice(currentIdx, 1);
          this._activeWorkspaceId = APP_ROOT_WORKSPACE_ID;
          this.workspaceRoot = built.workspaceRoot;
          this._commitWorkspaceContext(built);
          this._persistWorkspaceState();
        });
      } else {
        const currentIdx = this._workspaces.findIndex((ws) => ws.id === targetId);
        if (currentIdx === -1) {
          const err = new Error('项目空间不存在');
          err.statusCode = 404;
          err.code = 'WORKSPACE_NOT_FOUND';
          throw err;
        }
        this._workspaces.splice(currentIdx, 1);
        this._persistWorkspaceState();
      }
    } finally {
      if (wasActive) {
        this._workspaceSwitching = false;
      }
    }

    return {
      deletedId: targetId,
      ...this.getWorkspacesState(),
      status: this.getStatus(),
    };
  }

  _loadPersistedRuntimeSettings() {
    const saved = this._readMetaJson(META_RUNTIME_SETTINGS_KEY, null);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    if (saved.maxToolRounds !== undefined) {
      const n = Number(saved.maxToolRounds);
      if (Number.isFinite(n)) {
        this.config.maxToolRounds = clampMaxToolRounds(n, this.config.maxToolRounds);
      }
    }
    if (typeof saved.deferredToolsEnabled === 'boolean') {
      this._deferredToolsEnabled = saved.deferredToolsEnabled;
    }
  }

  _persistRuntimeSettings() {
    this._writeMetaJson(META_RUNTIME_SETTINGS_KEY, {
      maxToolRounds: this.config.maxToolRounds,
      deferredToolsEnabled: Boolean(this._deferredToolsEnabled),
      updatedAt: new Date().toISOString()
    });
  }

  async getRuntimeSettings() {
    await this._ensureInitialized();
    return {
      maxToolRounds: this.config.maxToolRounds,
      deferredToolsEnabled: Boolean(this._deferredToolsEnabled)
    };
  }

  async updateRuntimeSettings(patch = {}) {
    await this._ensureInitialized();
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      const err = new Error('Runtime settings patch must be an object.');
      err.statusCode = 400;
      err.code = 'INVALID_RUNTIME_SETTINGS';
      throw err;
    }

    let nextMaxToolRounds = this.config.maxToolRounds;
    if (patch.maxToolRounds !== undefined) {
      if (
        patch.maxToolRounds === null ||
        patch.maxToolRounds === '' ||
        typeof patch.maxToolRounds === 'boolean' ||
        Array.isArray(patch.maxToolRounds)
      ) {
        const err = new Error(`maxToolRounds must be an integer between ${MIN_MAX_TOOL_ROUNDS} and ${MAX_MAX_TOOL_ROUNDS}.`);
        err.statusCode = 400;
        err.code = 'INVALID_MAX_TOOL_ROUNDS';
        throw err;
      }
      const n = Number(patch.maxToolRounds);
      if (!Number.isFinite(n)) {
        const err = new Error(`maxToolRounds must be an integer between ${MIN_MAX_TOOL_ROUNDS} and ${MAX_MAX_TOOL_ROUNDS}.`);
        err.statusCode = 400;
        err.code = 'INVALID_MAX_TOOL_ROUNDS';
        throw err;
      }
      nextMaxToolRounds = clampMaxToolRounds(n, this.config.maxToolRounds);
    }

    let nextDeferred = Boolean(this._deferredToolsEnabled);
    if (patch.deferredToolsEnabled !== undefined) {
      if (typeof patch.deferredToolsEnabled !== 'boolean') {
        const err = new Error('deferredToolsEnabled must be a boolean.');
        err.statusCode = 400;
        err.code = 'INVALID_DEFERRED_TOOLS_SETTING';
        throw err;
      }
      nextDeferred = patch.deferredToolsEnabled;
    }

    const deferredChanged = nextDeferred !== Boolean(this._deferredToolsEnabled);
    this.config.maxToolRounds = nextMaxToolRounds;
    this._deferredToolsEnabled = nextDeferred;
    this._persistRuntimeSettings();

    if (deferredChanged) {
      await this._rebuildWorkspaceContext();
    }

    return {
      ok: true,
      maxToolRounds: this.config.maxToolRounds,
      deferredToolsEnabled: Boolean(this._deferredToolsEnabled)
    };
  }

  recordSessionTrace(sessionId, trace) {
    const id = String(sessionId || '').trim() || 'default';
    const sanitized = sanitizeTrace(trace);
    let bucket = this._sessionTraces.get(id);
    if (!bucket) {
      bucket = [];
      this._sessionTraces.set(id, bucket);
    }
    bucket.push(sanitized);
    if (bucket.length > MAX_SESSION_TRACES) {
      bucket.splice(0, bucket.length - MAX_SESSION_TRACES);
    }
    return sanitized;
  }

  async getSessionTraces(sessionId) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim() || 'default';
    const traces = this._sessionTraces.get(id);
    return {
      sessionId: id,
      traces: traces ? [...traces] : []
    };
  }

  async clearSessionTraces(sessionId) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim() || 'default';
    this._sessionTraces.delete(id);
    return {
      ok: true,
      sessionId: id
    };
  }

  async getContextBreakdown(sessionId) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim() || 'default';
    let tree;
    let activatedNames = null;
    const existing = this._sessions.get(id);
    if (existing) {
      tree = existing.tree;
      activatedNames = existing.activatedToolNames || null;
    } else {
      const existsInStore = typeof this.sessionStore.exists === 'function'
        ? await this.sessionStore.exists(id)
        : null;
      tree = existsInStore === false
        ? this._createUnpersistedSessionTree(id)
        : await this.sessionStore.load(id);
    }

    const header = tree.getHeader?.() || {};
    const sessionMode = header.mode === 'chat' ? 'chat' : 'project';
    const modelMeta = this.usageTracker.getModelMeta(this.config.openAiModel);
    const contextWindowTokens = Number(modelMeta?.contextWindowTokens ?? this.config.contextWindowTokens) || 128000;

    // Prompt components (strip embedded contextFiles and longTermMemory blocks from systemPrompt to avoid double-counting)
    const rawPrompt = sessionMode === 'chat' ? this._chatSystemPrompt : this.systemPrompt;
    const memoryBlockText = this.memoryStore ? formatMemoriesPromptSection(this.memoryStore) : '';
    const contextFilesText = sessionMode === 'chat'
      ? ''
      : this.contextFiles.map((f) => String(f?.content || '')).filter(Boolean).join('\n\n');
    const strippedPrompt = String(rawPrompt || '')
      .replace(MEMORY_BLOCK_STRIP_RE, '\n\n')
      .replace(CONTEXT_FILES_SECTION_RE, '')
      .trim();

    const systemPromptTokens = estimateTextTokens(strippedPrompt);
    const contextFilesTokens = estimateTextTokens(contextFilesText);
    const longTermMemoryTokens = estimateTextTokens(memoryBlockText);

    // Active vs deferred tools
    let activeToolsList = [];
    let deferredToolsList = [];
    if (sessionMode === 'chat') {
      activeToolsList = this._chatHookedTools;
      deferredToolsList = [];
    } else {
      const baseActive = this._activeProjectHookedTools.length > 0
        ? this._activeProjectHookedTools
        : this._hookedTools;
      const activeNameSet = new Set(baseActive.map((t) => t.name));
      activeToolsList = [...baseActive];
      if (activatedNames && activatedNames.size > 0) {
        for (const name of activatedNames) {
          if (activeNameSet.has(name)) continue;
          const tool = this._hookedToolMap.get(name);
          if (tool) {
            activeNameSet.add(name);
            activeToolsList.push(tool);
          }
        }
      }
      deferredToolsList = this._deferredTools.filter((t) => !activeNameSet.has(t.name));
    }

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
      sessionId: id,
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

  /**
   * Return current runtime status summary.
   */
  getStatus() {
    const toolNames = this.toolRegistry ? this.toolRegistry.list().map((tool) => tool.name) : [];
    const contextFilePaths = this.contextFiles.map((file) => (
      path.relative(this.workspaceRoot, file.path) || file.path
    ));
    const processCount = this.processManager
      .list()
      .filter((proc) => proc.status === 'running')
      .length;
    const mcpConnectedCount = this.mcpManager
      .listServers()
      .filter((srv) => srv.connected)
      .length;
    const modelMeta = this.usageTracker.getModelMeta(this.config.openAiModel);
    let searchProvider = 'duckduckgo';
    try {
      searchProvider = resolveSearchProvider(this._getEffectiveSearchConfig());
    } catch {
      searchProvider = 'duckduckgo';
    }
    return {
      model: this.config.openAiModel,
      contextWindowTokens: modelMeta.contextWindowTokens,
      modelMeta,
      searchProvider,
      lspAvailable: this.lspManager.getStatus().available,
      optionalCapabilities: probeOptionalRuntimeCapabilities(),
      thinkingLevel: this.thinkingLevel,
      baseUrl: this.config.openAiBaseUrl,
      appRoot: this.appRoot,
      workspaceRoot: this.workspaceRoot,
      activeWorkspaceId: this._activeWorkspaceId,
      activeWorkspaceName: this._getActiveWorkspaceName(),
      defaultWorkspacesDir: this._defaultWorkspacesParent,
      outputDir: this.outputDir,
      defaultOutputDir: this.outputDirLabel,
      sessionStore: this.sessionStoreMode,
      sqliteDbPath: this.dbHandle?.dbPath || null,
      permissionMode: this.permissionManager.getMode(),
      processCount,
      mcpConnectedCount,
      cdpConnected: Boolean(this.cdpManager.getStatus().connected),
      cdpAllowInChat: Boolean(this._cdpConfig.allowInChat),
      ripgrepAvailable: Boolean(findRipgrepBinary()),
      features: {
        ftsSearch: typeof this.sessionStore?.searchMessages === 'function',
        memory: Boolean(this.memoryStore),
        persistentJobs: Boolean(this.renderJobStore),
      },
      toolCount: toolNames.length,
      tools: toolNames,
      activeToolCount: this._activeProjectHookedTools.length || toolNames.length,
      deferredToolCount: this._deferredToolNames.size,
      maxToolRounds: this.config.maxToolRounds,
      deferredToolsEnabled: Boolean(this._deferredToolsEnabled),
      chatToolCount: this._chatHookedTools.length,
      chatTools: this._chatHookedTools.map((tool) => tool.name),
      enabledPacks: this.resolvedEnabledPacks.length ? this.resolvedEnabledPacks : this.enabledPacks,
      contextFiles: contextFilePaths
    };
  }

  /**
   * Abort active runs and close storage backends cleanly.
   * @returns {Promise<void>}
   */
  async close() {
    if (this._closed) return;
    this._closed = true;

    this.permissionManager.cancelSessionPending();
    this.automationManager?.stopScheduler?.();

    if (this._initPromise) {
      try {
        await this._initPromise;
      } catch {
        // Init failed; proceed with cleanup of any opened resources.
      }
    }

    const pending = [];
    for (const state of this._sessions.values()) {
      state.abortedByReset = true;
      if (state.isStreaming) {
        state.controller?.abort(new DOMException('Runtime shutting down', 'AbortError'));
        state.agent?.abort();
      }
      if (state.activeRunPromise) pending.push(state.activeRunPromise);
      if (state.persistChain) pending.push(state.persistChain);
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
    this._sessions.clear();

    try {
      await this._contextRebuildChain;
    } catch {
      // Ignore rebuild failures during shutdown.
    }

    try {
      await this.processManager.shutdownAll();
    } catch (error) {
      console.warn(`[runtime] Error shutting down processes: ${error?.message || error}`);
    }
    try {
      await this.mcpManager.disconnectAll();
    } catch (error) {
      console.warn(`[runtime] Error disconnecting MCP servers: ${error?.message || error}`);
    }
    try {
      await this.cdpManager?.disconnect?.();
    } catch (error) {
      console.warn(`[runtime] Error disconnecting CDP: ${error?.message || error}`);
    }
    try {
      await this.lspManager?.shutdownAll?.();
    } catch (error) {
      console.warn(`[runtime] Error shutting down LSP servers: ${error?.message || error}`);
    }

    try {
      await this.sessionStore?.close?.();
    } catch (error) {
      console.warn(`[runtime] Error closing sessionStore: ${error?.message || error}`);
    }
    if (this._ownsDb && this.dbHandle) {
      try {
        this.dbHandle.close();
      } catch (error) {
        console.warn(`[runtime] Error closing SQLite DB: ${error?.message || error}`);
      }
      this.dbHandle = null;
    }
  }
}

/**
 * Factory creating a new AgentRuntime instance. Call `await runtime.init()` before use
 * (methods also lazily initialize on first call).
 * @param {ConstructorParameters<typeof AgentRuntime>[0]} [options]
 * @returns {AgentRuntime}
 */
export function createAgentRuntime(options = {}) {
  return new AgentRuntime(options);
}
