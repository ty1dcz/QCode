// Clean fetch & SSE client wrappers for all existing and Pi Desktop Workbench v2 endpoints.

export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   * @param {any} [data]
   */
  constructor(message, status, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = data?.code || null;
    this.data = data;
  }
}

async function requestJson(url, options = {}) {
  const { body, headers, signal, method = 'GET' } = options;
  const fetchOptions = {
    method,
    signal,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(headers || {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };

  const response = await fetch(url, fetchOptions);
  const contentType = response.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');
  const data = isJson ? await response.json().catch(() => null) : null;

  if (!response.ok) {
    const message =
      data?.error || data?.message || response.statusText || `HTTP ${response.status}`;
    throw new ApiError(message, response.status, data);
  }

  return data;
}

function encodeId(id) {
  return encodeURIComponent(String(id ?? ''));
}

function buildQuery(params) {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      qs.set(key, String(value));
    }
  }
  const str = qs.toString();
  return str ? `?${str}` : '';
}

// --- Existing Core Agent API ---

export function getHealth() {
  return requestJson('/api/health');
}

export function listWorkspaces() {
  return requestJson('/api/workspaces');
}

export function createWorkspace({ name, parentDir, activate = true } = {}) {
  const body = { name, activate };
  if (parentDir !== undefined && String(parentDir).trim() !== '') {
    body.parentDir = String(parentDir).trim();
  }
  return requestJson('/api/workspaces/create', {
    method: 'POST',
    body,
  });
}

export function openWorkspace({ path, name, activate = true } = {}) {
  const body = { path, activate };
  if (name !== undefined && String(name).trim() !== '') {
    body.name = String(name).trim();
  }
  return requestJson('/api/workspaces/open', {
    method: 'POST',
    body,
  });
}

export function activateWorkspace(id) {
  return requestJson(`/api/workspaces/${encodeId(id)}/activate`, {
    method: 'POST',
  });
}

export function renameWorkspace(id, name) {
  return requestJson(`/api/workspaces/${encodeId(id)}`, {
    method: 'PATCH',
    body: { name },
  });
}

export function deleteWorkspace(id) {
  return requestJson(`/api/workspaces/${encodeId(id)}`, {
    method: 'DELETE',
  });
}

export function getModels() {
  return requestJson('/api/models');
}

export function discoverLocalModels() {
  return requestJson('/api/models/discover');
}

export function updateModels({ model, thinkingLevel, baseUrl, apiKey, apiProtocol, clearApiKey, useCurrentKey } = {}) {
  const body = {};
  if (model !== undefined) body.model = model;
  if (thinkingLevel !== undefined) body.thinkingLevel = thinkingLevel;
  if (baseUrl !== undefined) body.baseUrl = baseUrl;
  if (apiKey !== undefined) body.apiKey = apiKey;
  if (apiProtocol !== undefined) body.apiProtocol = apiProtocol;
  if (clearApiKey === true) body.clearApiKey = true;
  if (useCurrentKey === true) body.useCurrentKey = true;
  return requestJson('/api/models', {
    method: 'POST',
    body,
  });
}

export function testModelConnection({ baseUrl, apiKey, useCurrentKey } = {}) {
  const body = {};
  if (baseUrl !== undefined) body.baseUrl = baseUrl;
  if (apiKey !== undefined) body.apiKey = apiKey;
  if (useCurrentKey === true) body.useCurrentKey = true;
  return requestJson('/api/models/test', {
    method: 'POST',
    body,
  });
}

export function saveModelProfile({ id, name, baseUrl, model, apiKey, apiProtocol, clearApiKey, useCurrentKey, activate = true } = {}) {
  const body = { baseUrl, model, activate };
  if (id !== undefined) body.id = id;
  if (name !== undefined) body.name = name;
  if (apiKey !== undefined) body.apiKey = apiKey;
  if (apiProtocol !== undefined) body.apiProtocol = apiProtocol;
  if (clearApiKey === true) body.clearApiKey = true;
  if (useCurrentKey === true) body.useCurrentKey = true;
  return requestJson('/api/models/profiles', {
    method: 'POST',
    body,
  });
}

export function activateModelProfile(id) {
  return requestJson(`/api/models/profiles/${encodeId(id)}/activate`, {
    method: 'POST',
  });
}

export function deleteModelProfile(id) {
  return requestJson(`/api/models/profiles/${encodeId(id)}`, {
    method: 'DELETE',
  });
}

export function getTools() {
  return requestJson('/api/tools');
}

export function listSessions(limit = 50, filter = {}) {
  const opts = filter && typeof filter === 'object' ? filter : {};
  return requestJson(`/api/sessions${buildQuery({
    limit,
    mode: opts.mode,
    workspaceId: opts.workspaceId,
    archived: opts.archived,
  })}`);
}

export function deleteSession(sessionId, { force = false } = {}) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}${buildQuery({ force: force ? '1' : '' })}`, {
    method: 'DELETE',
  });
}

export function updateSessionMeta(sessionId, { pinned, archived, tags } = {}) {
  const body = {};
  if (pinned !== undefined) body.pinned = Boolean(pinned);
  if (archived !== undefined) body.archived = Boolean(archived);
  if (tags !== undefined) body.tags = tags;
  return requestJson(`/api/sessions/${encodeId(sessionId)}/meta`, {
    method: 'PATCH',
    body,
  });
}

export function getExportSessionUrl(sessionId, { format = 'markdown', download = true, includeThinking = false } = {}) {
  return `/api/sessions/${encodeId(sessionId)}/export${buildQuery({
    format,
    download: download ? '1' : '0',
    includeThinking: includeThinking ? '1' : '',
  })}`;
}

export function createSession(opts) {
  let body = {};
  if (typeof opts === 'string') {
    if (opts) body = { cwd: opts };
  } else if (opts && typeof opts === 'object') {
    if (opts.mode === 'chat' || opts.mode === 'project') body.mode = opts.mode;
    if (opts.workspaceId !== undefined) body.workspaceId = opts.workspaceId;
    if (opts.cwd) body.cwd = opts.cwd;
  }
  return requestJson('/api/sessions', {
    method: 'POST',
    body,
  });
}

export function getHistory(sessionId) {
  return requestJson(`/api/history${buildQuery({ sessionId })}`);
}

export function resetSession(sessionId) {
  return requestJson('/api/reset', {
    method: 'POST',
    body: { sessionId },
  });
}

export function getTree(sessionId) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}/tree`);
}

export function branchSession(sessionId, leafId) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}/branch`, {
    method: 'POST',
    body: { leafId },
  });
}

export function forkSession(sessionId, entryId) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}/fork`, {
    method: 'POST',
    body: { entryId },
  });
}

export function compactSession(sessionId, opts = {}) {
  const body = opts && typeof opts === 'object' ? { ...opts } : {};
  return requestJson(`/api/sessions/${encodeId(sessionId)}/compact`, {
    method: 'POST',
    body,
  });
}

export function renameSession(sessionId, title) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}/title`, {
    method: 'PATCH',
    body: { title },
  });
}

export function queueChat(sessionId, message, attachments, mode = 'auto') {
  const body = { sessionId, message, mode };
  if (Array.isArray(attachments) && attachments.length > 0) {
    body.attachments = attachments;
  }
  return requestJson('/api/chat/queue', {
    method: 'POST',
    body,
  });
}

export function switchQueuedMode(sessionId, from, to) {
  return requestJson('/api/chat/queue/switch', {
    method: 'POST',
    body: { sessionId, from, to },
  });
}

export function steerChat(sessionId, message, attachments) {
  const body = { sessionId, message };
  if (Array.isArray(attachments) && attachments.length > 0) {
    body.attachments = attachments;
  }
  return requestJson('/api/chat/steer', {
    method: 'POST',
    body,
  });
}

export function followUpChat(sessionId, message, attachments) {
  const body = { sessionId, message };
  if (Array.isArray(attachments) && attachments.length > 0) {
    body.attachments = attachments;
  }
  return requestJson('/api/chat/followup', {
    method: 'POST',
    body,
  });
}

export function abortChat(sessionId) {
  return requestJson('/api/chat/abort', {
    method: 'POST',
    body: { sessionId },
  });
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new ApiError('请选择要上传的文件', 400));
      return;
    }
    if (typeof FileReader === 'undefined') {
      reject(new ApiError('当前环境不支持 FileReader', 0));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new ApiError(reader.error?.message || '读取文件失败', 0));
    reader.onabort = () => reject(new ApiError('文件读取已取消', 0));
    reader.readAsDataURL(file);
  });
}

/**
 * Upload an image or file attachment via `POST /api/uploads`.
 * @param {File | Blob & { name?: string }} file
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ id: string, name: string, mimeType: string, kind: 'image'|'file', size: number, url: string, textContent?: string, truncated?: boolean }>}
 */
export async function uploadFile(file, options = {}) {
  const dataUrl = await readFileAsDataUrl(file);
  const name = (file && typeof file.name === 'string' && file.name.trim()) ? file.name.trim() : 'upload';
  const mimeType = (file && typeof file.type === 'string' && file.type.trim()) ? file.type.trim() : 'application/octet-stream';
  return requestJson('/api/uploads', {
    method: 'POST',
    signal: options.signal,
    body: {
      name,
      mimeType,
      dataUrl,
    },
  });
}

/**
 * List CS2 `.dem` replays discovered in workspace `demos/` and Steam `replays/`.
 * @returns {Promise<{ demos: Array<{ id: string, name: string, path: string, size: number, mtimeMs: number, source: string }> }>}
 */
export async function listCsDemos() {
  return requestJson('/api/cs-demo/demos');
}

/**
 * Stream a raw binary CS2 `.dem` file directly into workspace `demos/` (no base64 inflation).
 * @param {File | Blob & { name?: string }} file
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ ok: boolean, demo: { id: string, name: string, path: string, size: number, mtimeMs: number, source: string } }>}
 */
export async function uploadCsDemo(file, options = {}) {
  const name = (file && typeof file.name === 'string' && file.name.trim()) ? file.name.trim() : 'demo.dem';
  const response = await fetch(`/api/cs-demo/demos/upload?fileName=${encodeURIComponent(name)}`, {
    method: 'POST',
    signal: options.signal,
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(name),
    },
    body: file,
  });
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await response.json().catch(() => null) : null;
  if (!response.ok) {
    const message = data?.error || data?.message || response.statusText || `HTTP ${response.status}`;
    throw new ApiError(message, response.status, data);
  }
  return data;
}

/**
 * Parse a single SSE block into a JSON payload object, or null if empty/comment/invalid.
 * @param {string} rawBlock
 * @returns {any | null}
 */
function parseSseBlock(rawBlock) {
  const lines = rawBlock.split(/\r?\n/);
  const dataLines = [];
  let eventName = '';

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      let value = line.slice(5);
      if (value.startsWith(' ')) value = value.slice(1);
      dataLines.push(value);
    }
  }

  if (!dataLines.length) return null;
  const rawData = dataLines.join('\n').trim();
  if (!rawData || rawData === '[DONE]') return null;

  try {
    const parsed = JSON.parse(rawData);
    if (eventName && parsed && typeof parsed === 'object' && !parsed.type) {
      return { type: eventName, ...parsed };
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Stream chat responses over SSE with robust chunk boundary and EOF flushing.
 * @param {{ sessionId: string, message: string, attachments?: any[], mode?: 'chat' | 'project', signal?: AbortSignal, onEvent?: (event: any) => void }} params
 * @returns {Promise<any | null>} Returns the final `done` event payload if received.
 */
export async function streamChat({ sessionId, message, attachments, mode, signal, onEvent }) {
  const body = { sessionId, message };
  if (mode === 'chat' || mode === 'project') {
    body.mode = mode;
  }
  if (Array.isArray(attachments) && attachments.length > 0) {
    body.attachments = attachments;
  }
  const response = await fetch('/api/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    const errData = await response.json().catch(() => null);
    throw new ApiError(
      errData?.error || errData?.message || response.statusText || '请求失败',
      response.status,
      errData
    );
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    throw new ApiError('浏览器不支持流式响应读取', 0);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastDone = null;

  const dispatchBlock = (block) => {
    const event = parseSseBlock(block);
    if (!event) return;
    if (event.type === 'done') lastDone = event;
    if (typeof onEvent === 'function') onEvent(event);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: true });
      }
      if (done) {
        buffer += decoder.decode();
      }

      // Split on complete SSE blank-line delimiters (CRLF or LF), keeping trailing fragment.
      const boundary = /\r?\n\r?\n/;
      let match = boundary.exec(buffer);
      while (match) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        dispatchBlock(block);
        match = boundary.exec(buffer);
      }

      if (done) {
        if (buffer.trim()) {
          dispatchBlock(buffer);
          buffer = '';
        }
        break;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore if already released.
    }
  }

  return lastDone;
}

// --- New Pi Desktop Workbench v2 API ---

export function getWorkspaceTree(path = '', depth) {
  return requestJson(`/api/workspace/tree${buildQuery({ path, depth })}`);
}

export function getWorkspaceFile(path) {
  return requestJson(`/api/workspace/file${buildQuery({ path })}`);
}

export function saveWorkspaceFile(path, content, { expectedMtimeMs = null } = {}) {
  return requestJson('/api/workspace/file', {
    method: 'POST',
    body: { path, content, expectedMtimeMs },
  });
}

export function searchWorkspace(query, limit) {
  return requestJson(`/api/workspace/search${buildQuery({ q: query, limit })}`);
}

export function getGitOverview() {
  return requestJson('/api/workspace/git');
}

export function getGitDiff(path = '') {
  return requestJson(`/api/workspace/git/diff${buildQuery({ path })}`);
}

export function getWorkspaceSkills() {
  return requestJson('/api/workspace/skills');
}

export function getWorkspaceContext() {
  return requestJson('/api/workspace/context');
}

export function getRepoMap({ subpath, focusQuery, maxTokens, maxFiles } = {}) {
  return requestJson(`/api/workbench/repo-map${buildQuery({
    subpath,
    focusQuery,
    maxTokens,
    maxFiles,
  })}`);
}

export function getSessionStats(sessionId) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}/stats`);
}

export function execTerminal(command, { cwdRel = '', signal, timeoutMs } = {}) {
  const body = { command, cwdRel };
  if (timeoutMs !== undefined) body.timeoutMs = timeoutMs;
  return requestJson('/api/terminal/exec', {
    method: 'POST',
    body,
    signal,
  });
}

// --- SQLite FTS5 Session Search, Long-Term Memory & CS Demo Job Recovery API ---

export function searchSessions(query, { limit = 20, sessionId, mode, workspaceId, signal } = {}) {
  const safeMode = mode === 'chat' || mode === 'project' ? mode : undefined;
  return requestJson(`/api/sessions/search${buildQuery({ q: query, limit, sessionId, mode: safeMode, workspaceId })}`, {
    signal,
  });
}

export function listMemories({ category, limit = 50, signal } = {}) {
  return requestJson(`/api/memories${buildQuery({ category, limit })}`, {
    signal,
  });
}

export function searchMemories(query, { category, limit = 20, signal } = {}) {
  return requestJson(`/api/memories/search${buildQuery({ q: query, category, limit })}`, {
    signal,
  });
}

export function saveMemory({ key, content, category = 'general', tags = [] } = {}) {
  const body = { content, category, tags };
  if (key !== undefined && key !== null && String(key).trim() !== '') {
    body.key = String(key).trim();
  }
  return requestJson('/api/memories', {
    method: 'POST',
    body,
  });
}

export function deleteMemory(idOrKey) {
  return requestJson(`/api/memories/${encodeId(idOrKey)}`, {
    method: 'DELETE',
  });
}

export function resumeCsDemoJob(jobId) {
  return requestJson(`/api/cs-demo/jobs/${encodeId(jobId)}/resume`, {
    method: 'POST',
  });
}

export function clearCsDemoJobs() {
  return requestJson('/api/cs-demo/jobs', {
    method: 'DELETE',
  });
}

// --- Coding-Agent Permissions, Plan/Todo, Checkpoints, Processes & MCP API ---

export function getPermissions() {
  return requestJson('/api/permissions');
}

export function setPermissionMode(mode) {
  return requestJson('/api/permissions', {
    method: 'POST',
    body: { mode },
  });
}

export function resolveApproval(requestId, decision) {
  return requestJson(`/api/approvals/${encodeId(requestId)}`, {
    method: 'POST',
    body: { decision },
  });
}

export function getWorkMode(sessionId) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}/work-mode`);
}

export function setWorkMode(sessionId, mode) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}/work-mode`, {
    method: 'POST',
    body: { mode },
  });
}

export function getSessionTodos(sessionId) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}/todos`);
}

export function resolvePlan(planId, decision) {
  return requestJson(`/api/plans/${encodeId(planId)}/resolve`, {
    method: 'POST',
    body: { decision },
  });
}

export function listCheckpoints(sessionId) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}/checkpoints`);
}

export function getCheckpointDetail(checkpointId) {
  return requestJson(`/api/checkpoints/${encodeId(checkpointId)}`);
}

export function rollbackCheckpoint(checkpointId) {
  return requestJson(`/api/checkpoints/${encodeId(checkpointId)}/rollback`, {
    method: 'POST',
  });
}

export function listExtensions() {
  return requestJson('/api/extensions');
}

export function toggleExtension(id, enabled) {
  return requestJson(`/api/extensions/${encodeId(id)}/toggle`, {
    method: 'POST',
    body: { enabled: Boolean(enabled) },
  });
}

export function createTerminalSession({ cols = 100, rows = 28 } = {}) {
  return requestJson('/api/terminal/sessions', {
    method: 'POST',
    body: { cols, rows },
  });
}

export function sendTerminalInput(sessionId, data) {
  return requestJson(`/api/terminal/sessions/${encodeId(sessionId)}/input`, {
    method: 'POST',
    body: { data: String(data ?? '') },
  });
}

export function killTerminalSession(sessionId) {
  return requestJson(`/api/terminal/sessions/${encodeId(sessionId)}`, {
    method: 'DELETE',
  });
}

export function listSubagents() {
  return requestJson('/api/subagents');
}

export function abortSubagent(subagentId) {
  return requestJson(`/api/subagents/${encodeId(subagentId)}/abort`, {
    method: 'POST',
  });
}

export function listProcesses() {
  return requestJson('/api/processes');
}

export function getProcessDetail(id) {
  return requestJson(`/api/processes/${encodeId(id)}`);
}

export function sendProcessInput(id, text, appendNewline = true) {
  return requestJson(`/api/processes/${encodeId(id)}/input`, {
    method: 'POST',
    body: { text, appendNewline },
  });
}

export function killProcess(id) {
  return requestJson(`/api/processes/${encodeId(id)}/kill`, {
    method: 'POST',
  });
}

export function listMcpServers() {
  return requestJson('/api/mcp/servers');
}

export function saveMcpServer(cfg) {
  return requestJson('/api/mcp/servers', {
    method: 'POST',
    body: cfg,
  });
}

export function connectMcpServer(id) {
  return requestJson(`/api/mcp/servers/${encodeId(id)}/connect`, {
    method: 'POST',
  });
}

export function disconnectMcpServer(id) {
  return requestJson(`/api/mcp/servers/${encodeId(id)}/disconnect`, {
    method: 'POST',
  });
}

export function deleteMcpServer(id) {
  return requestJson(`/api/mcp/servers/${encodeId(id)}`, {
    method: 'DELETE',
  });
}

// --- Wave-2: Web Search Config, Usage/Model Meta, Fallback, LSP, Hunk Revert & Automation API ---

export function getSearchConfig() {
  return requestJson('/api/search/config');
}

export function saveSearchConfig(cfg = {}) {
  const body = {};
  if (cfg.provider !== undefined) body.provider = cfg.provider;
  if (cfg.tavilyApiKey !== undefined) body.tavilyApiKey = cfg.tavilyApiKey;
  if (cfg.braveApiKey !== undefined) body.braveApiKey = cfg.braveApiKey;
  if (cfg.serperApiKey !== undefined) body.serperApiKey = cfg.serperApiKey;
  if (cfg.searxngUrl !== undefined) body.searxngUrl = cfg.searxngUrl;
  if (cfg.clearTavilyApiKey === true) body.clearTavilyApiKey = true;
  if (cfg.clearBraveApiKey === true) body.clearBraveApiKey = true;
  if (cfg.clearSerperApiKey === true) body.clearSerperApiKey = true;
  return requestJson('/api/search/config', {
    method: 'POST',
    body,
  });
}

export function getUsage({ days = 30, sessionId } = {}) {
  return requestJson(`/api/usage${buildQuery({ days, sessionId })}`);
}

export function getModelsMeta() {
  return requestJson('/api/models/meta');
}

export function saveModelMeta(payload = {}) {
  const body = { model: payload.model };
  if (payload.contextWindowTokens !== undefined) {
    body.contextWindowTokens = payload.contextWindowTokens;
  }
  if (payload.supportsVision !== undefined) {
    body.supportsVision = payload.supportsVision;
  }
  if (payload.supportsThinking !== undefined) {
    body.supportsThinking = payload.supportsThinking;
  }
  if (payload.inputPricePer1M !== undefined) {
    body.inputPricePer1M = payload.inputPricePer1M;
  }
  if (payload.outputPricePer1M !== undefined) {
    body.outputPricePer1M = payload.outputPricePer1M;
  }
  if (payload.cachedPricePer1M !== undefined) {
    body.cachedPricePer1M = payload.cachedPricePer1M;
  }
  if (payload.cacheCreationPricePer1M !== undefined) {
    body.cacheCreationPricePer1M = payload.cacheCreationPricePer1M;
  }
  return requestJson('/api/models/meta', {
    method: 'POST',
    body,
  });
}

export function setModelFallback(profileIds) {
  return requestJson('/api/models/fallback', {
    method: 'POST',
    body: { profileIds: Array.isArray(profileIds) ? profileIds : [] },
  });
}

export function getLspStatus() {
  return requestJson('/api/lsp/status');
}

export function revertCheckpointHunk(checkpointId, { relPath, hunkIndex }) {
  return requestJson(`/api/checkpoints/${encodeId(checkpointId)}/hunk-revert`, {
    method: 'POST',
    body: { relPath, hunkIndex },
  });
}

export function applyCheckpointHunk(checkpointId, { relPath, hunkIndex }) {
  return requestJson(`/api/checkpoints/${encodeId(checkpointId)}/hunk-apply`, {
    method: 'POST',
    body: { relPath, hunkIndex },
  });
}

export function deleteCheckpoint(checkpointId) {
  return requestJson(`/api/checkpoints/${encodeId(checkpointId)}`, {
    method: 'DELETE',
  });
}

export function getAutomation() {
  return requestJson('/api/automation');
}

export function saveAutomationHook(hook) {
  return requestJson('/api/automation/hooks', {
    method: 'POST',
    body: hook,
  });
}

export function deleteAutomationHook(id) {
  return requestJson(`/api/automation/hooks/${encodeId(id)}`, {
    method: 'DELETE',
  });
}

export function saveAutomationTask(task) {
  return requestJson('/api/automation/tasks', {
    method: 'POST',
    body: task,
  });
}

export function deleteAutomationTask(id) {
  return requestJson(`/api/automation/tasks/${encodeId(id)}`, {
    method: 'DELETE',
  });
}

export function runAutomationTask(id) {
  return requestJson(`/api/automation/tasks/${encodeId(id)}/run`, {
    method: 'POST',
  });
}

// --- CDP Browser Control API ---

export function getCdpStatus() {
  return requestJson('/api/cdp/status');
}

export function saveCdpConfig({ endpoint, allowInChat, allowNonLoopback } = {}) {
  const body = {};
  if (endpoint !== undefined) body.endpoint = String(endpoint).trim();
  if (allowInChat !== undefined) body.allowInChat = Boolean(allowInChat);
  if (allowNonLoopback !== undefined) body.allowNonLoopback = Boolean(allowNonLoopback);
  return requestJson('/api/cdp/config', {
    method: 'POST',
    body,
  });
}

export function connectCdp(endpoint) {
  const body = {};
  if (endpoint !== undefined && String(endpoint).trim() !== '') {
    body.endpoint = String(endpoint).trim();
  }
  return requestJson('/api/cdp/connect', {
    method: 'POST',
    body,
  });
}

export function disconnectCdp() {
  return requestJson('/api/cdp/disconnect', {
    method: 'POST',
  });
}

export function selectCdpTab(tabIndex) {
  return requestJson('/api/cdp/tabs/select', {
    method: 'POST',
    body: { tabIndex },
  });
}

// --- Context Breakdown, LLM Traces & Runtime Settings API ---

export function getContextBreakdown(sessionId) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}/context-breakdown`);
}

export function getSessionTraces(sessionId) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}/traces`);
}

export function clearSessionTraces(sessionId) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}/traces`, {
    method: 'DELETE',
  });
}

export function getRuntimeSettings() {
  return requestJson('/api/runtime/settings');
}

export function saveRuntimeSettings(patch = {}) {
  const body = {};
  if (patch && typeof patch === 'object') {
    if (patch.maxToolRounds !== undefined) body.maxToolRounds = patch.maxToolRounds;
    if (patch.deferredToolsEnabled !== undefined) {
      body.deferredToolsEnabled = Boolean(patch.deferredToolsEnabled);
    }
    if (patch.apiProtocol !== undefined) {
      body.apiProtocol = String(patch.apiProtocol);
    }
    if (patch.execPolicyRules !== undefined) {
      body.execPolicyRules = patch.execPolicyRules;
    }
    if (patch.modelRouting !== undefined) {
      body.modelRouting = patch.modelRouting;
    }
    if (patch.dockerSandbox !== undefined) {
      body.dockerSandbox = patch.dockerSandbox;
    }
  }
  return requestJson('/api/runtime/settings', {
    method: 'POST',
    body,
  });
}

// --- Git Worktree Isolation API ---

export function listWorktrees(repoRoot) {
  const trimmed = typeof repoRoot === 'string' ? repoRoot.trim() : '';
  return requestJson(`/api/worktrees${buildQuery({ repoRoot: trimmed || undefined })}`);
}

export function createWorktree({ repoRoot, label, baseRef } = {}) {
  const body = {};
  if (repoRoot !== undefined && repoRoot !== null && String(repoRoot).trim() !== '') {
    body.repoRoot = String(repoRoot).trim();
  }
  if (label !== undefined && label !== null && String(label).trim() !== '') {
    body.label = String(label).trim();
  }
  if (baseRef !== undefined && baseRef !== null && String(baseRef).trim() !== '') {
    body.baseRef = String(baseRef).trim();
  }
  return requestJson('/api/worktrees', {
    method: 'POST',
    body,
  });
}

export function getWorktreeDiff(id) {
  return requestJson(`/api/worktrees/${encodeId(id)}/diff`);
}

export function mergeWorktree(id, { message, deleteAfter } = {}) {
  const body = {};
  if (message !== undefined && message !== null && String(message).trim() !== '') {
    body.message = String(message).trim();
  }
  if (deleteAfter !== undefined) {
    body.deleteAfter = Boolean(deleteAfter);
  }
  return requestJson(`/api/worktrees/${encodeId(id)}/merge`, {
    method: 'POST',
    body,
  });
}

export function activateWorktree(id) {
  return requestJson(`/api/worktrees/${encodeId(id)}/activate`, {
    method: 'POST',
  });
}

export function discardWorktree(id) {
  return requestJson(`/api/worktrees/${encodeId(id)}`, {
    method: 'DELETE',
  });
}

// --- Multi-Agent Best-of-N Parallel Comparison API ---

export function listBestOfNRuns() {
  return requestJson('/api/best-of-n');
}

export function startBestOfNRun({ task, count, candidates, maxRounds, repoRoot } = {}) {
  const body = { task };
  if (count !== undefined) body.count = count;
  if (Array.isArray(candidates)) body.candidates = candidates;
  if (maxRounds !== undefined) body.maxRounds = maxRounds;
  if (repoRoot) body.repoRoot = repoRoot;
  return requestJson('/api/best-of-n', {
    method: 'POST',
    body,
  });
}

export function getBestOfNRun(runId) {
  return requestJson(`/api/best-of-n/${encodeId(runId)}`);
}

export function pickBestOfNWinner(runId, { candidateId, message, discardOthers = true } = {}) {
  const body = { candidateId, discardOthers };
  if (message) body.message = message;
  return requestJson(`/api/best-of-n/${encodeId(runId)}/pick`, {
    method: 'POST',
    body,
  });
}

export function discardBestOfNRun(runId) {
  return requestJson(`/api/best-of-n/${encodeId(runId)}/discard`, {
    method: 'POST',
  });
}

export function abortBestOfNRun(runId) {
  return requestJson(`/api/best-of-n/${encodeId(runId)}/abort`, {
    method: 'POST',
  });
}

// --- Prompt Library, System Health Doctor, Architecture Graph & Symbol Index API ---

export function listPrompts({ category, query } = {}) {
  return requestJson(`/api/prompts${buildQuery({ category, q: query })}`);
}

export function savePrompt(payload = {}) {
  return requestJson('/api/prompts', {
    method: 'POST',
    body: payload,
  });
}

export function deletePrompt(id) {
  return requestJson(`/api/prompts/${encodeId(id)}`, {
    method: 'DELETE',
  });
}

export function getHealthDoctor() {
  return requestJson('/api/doctor');
}

export function getArchGraph({ maxFiles } = {}) {
  return requestJson(`/api/workspace/arch-graph${buildQuery({ maxFiles })}`);
}

export function searchWorkspaceSymbols({ query = '', limit = 60, signal } = {}) {
  return requestJson(`/api/workspace/symbols${buildQuery({ q: query, limit })}`, { signal });
}

// --- Live Side-by-Side Chat Arena API ---

export function getArenaLeaderboard() {
  return requestJson('/api/arena/leaderboard');
}

export function listArenaRuns() {
  return requestJson('/api/arena/runs');
}

export function pickArenaWinner(arenaId, { winner, commit = true } = {}) {
  return requestJson(`/api/arena/${encodeId(arenaId)}/pick`, {
    method: 'POST',
    body: { winner, commit: commit !== false },
  });
}

export function abortArena(arenaId) {
  return requestJson(`/api/arena/${encodeId(arenaId)}/abort`, {
    method: 'POST',
    body: {},
  });
}

// --- FlowRec Multi-Step Playbooks API ---

export function listPlaybooks() {
  return requestJson('/api/playbooks');
}

export function savePlaybook(payload = {}) {
  return requestJson('/api/playbooks', {
    method: 'POST',
    body: payload,
  });
}

export function deletePlaybook(id) {
  return requestJson(`/api/playbooks/${encodeId(id)}`, {
    method: 'DELETE',
  });
}

export function runPlaybookCheck({ command, timeoutMs, signal } = {}) {
  const body = { command: String(command ?? '') };
  if (timeoutMs !== undefined) body.timeoutMs = timeoutMs;
  return requestJson('/api/playbooks/run-check', {
    method: 'POST',
    body,
    signal,
  });
}

// --- Memory Atlas (Clustering, Dedupe, Merge & Vault) API ---

export function getMemoryClusters({ simThreshold, category } = {}) {
  return requestJson(`/api/memories/clusters${buildQuery({ simThreshold, category })}`);
}

export function findMemoryDuplicates({ threshold, maxPairs, category } = {}) {
  return requestJson(`/api/memories/dedupe${buildQuery({ threshold, maxPairs, category })}`);
}

export function mergeMemories({ keepId, dropIds, removeId, mergedContent, mergedTags } = {}) {
  const normalizedDropIds = Array.isArray(dropIds)
    ? dropIds
    : (removeId ? [removeId] : []);
  const body = { keepId, dropIds: normalizedDropIds };
  if (mergedContent !== undefined) body.mergedContent = mergedContent;
  if (mergedTags !== undefined) body.mergedTags = mergedTags;
  return requestJson('/api/memories/merge', {
    method: 'POST',
    body,
  });
}

export function exportMemories() {
  return requestJson('/api/memories/export');
}

export function importMemories({ payload, memories, dryRun = false } = {}) {
  const body = payload !== undefined
    ? { payload, dryRun: Boolean(dryRun) }
    : { memories: Array.isArray(memories) ? memories : [], dryRun: Boolean(dryRun) };
  return requestJson('/api/memories/import', {
    method: 'POST',
    body,
  });
}

// --- Read-Only Workspace SQLite Explorer API ---

export function queryWorkspaceSqlite({ path, table, sql, limit, signal } = {}) {
  return requestJson(`/api/workspace/sqlite${buildQuery({ path, table, sql, limit })}`, { signal });
}

// --- Non-Destructive Session Context Pruning API ---

export function pruneSessionContext(sessionId, { entryIds = [], toolCallIds = [], reason } = {}) {
  const body = { entryIds, toolCallIds };
  if (reason) body.reason = reason;
  return requestJson(`/api/sessions/${encodeId(sessionId)}/context-prune`, {
    method: 'POST',
    body,
  });
}

export function restoreSessionContext(sessionId, { restoreAll = false, entryIds = [], toolCallIds = [] } = {}) {
  return requestJson(`/api/sessions/${encodeId(sessionId)}/context-restore`, {
    method: 'POST',
    body: { restoreAll: Boolean(restoreAll), entryIds, toolCallIds },
  });
}

// --- Personal Life OS: Knowledge Studio, Focus/Habits Hub, Roundtable, MindMaps & Ledger API ---

export function listKbNotes({ query, tag } = {}) {
  return requestJson(`/api/kb/notes${buildQuery({ q: query, tag })}`);
}

export function saveKbNote(payload = {}) {
  return requestJson('/api/kb/notes', { method: 'POST', body: payload });
}

export function deleteKbNote(id) {
  return requestJson(`/api/kb/notes/${encodeId(id)}`, { method: 'DELETE' });
}

export function getKbGraph() {
  return requestJson('/api/kb/graph');
}

export function listKbCards({ deck, dueOnly } = {}) {
  return requestJson(`/api/kb/cards${buildQuery({ deck, dueOnly: dueOnly ? '1' : '' })}`);
}

export function saveKbCard(payload = {}) {
  return requestJson('/api/kb/cards', { method: 'POST', body: payload });
}

export function reviewKbCard(id, quality) {
  return requestJson(`/api/kb/cards/${encodeId(id)}/review`, {
    method: 'POST',
    body: { quality },
  });
}

export function deleteKbCard(id) {
  return requestJson(`/api/kb/cards/${encodeId(id)}`, { method: 'DELETE' });
}

export function getLifeDashboard() {
  return requestJson('/api/life/dashboard');
}

export function saveLifeHabit(payload = {}) {
  return requestJson('/api/life/habits', { method: 'POST', body: payload });
}

export function toggleLifeHabit(id, dayIso) {
  return requestJson(`/api/life/habits/${encodeId(id)}/toggle`, {
    method: 'POST',
    body: dayIso ? { dayIso } : {},
  });
}

export function deleteLifeHabit(id) {
  return requestJson(`/api/life/habits/${encodeId(id)}`, { method: 'DELETE' });
}

export function logLifeFocusSession(payload = {}) {
  return requestJson('/api/life/focus', { method: 'POST', body: payload });
}

export function saveLifeCapture(payload = {}) {
  return requestJson('/api/life/captures', { method: 'POST', body: payload });
}

export function deleteLifeCapture(id) {
  return requestJson(`/api/life/captures/${encodeId(id)}`, { method: 'DELETE' });
}

export function listRoundtablePresets() {
  return requestJson('/api/roundtable/presets');
}

export function listRoundtableRuns() {
  return requestJson('/api/roundtable/runs');
}

export function getRoundtableRun(id) {
  return requestJson(`/api/roundtable/runs/${encodeId(id)}`);
}

export function deleteRoundtableRun(id) {
  return requestJson(`/api/roundtable/runs/${encodeId(id)}`, { method: 'DELETE' });
}

export function abortRoundtable(id) {
  return requestJson(`/api/roundtable/${encodeId(id)}/abort`, { method: 'POST', body: {} });
}

export function listMindMaps() {
  return requestJson('/api/mindmaps');
}

export function getMindMap(id) {
  return requestJson(`/api/mindmaps/${encodeId(id)}`);
}

export function saveMindMap(payload = {}) {
  return requestJson('/api/mindmaps', { method: 'POST', body: payload });
}

export function deleteMindMap(id) {
  return requestJson(`/api/mindmaps/${encodeId(id)}`, { method: 'DELETE' });
}

export function listLedgerEntries({ month, type, category, limit } = {}) {
  return requestJson(`/api/ledger/entries${buildQuery({ month, type, category, limit })}`);
}

export function addLedgerEntry(payload = {}) {
  return requestJson('/api/ledger/entries', { method: 'POST', body: payload });
}

export function deleteLedgerEntry(id) {
  return requestJson(`/api/ledger/entries/${encodeId(id)}`, { method: 'DELETE' });
}

export function getLedgerSummary(month) {
  return requestJson(`/api/ledger/summary${buildQuery({ month })}`);
}

export function setLedgerBudget(monthIso, limitAmount) {
  return requestJson('/api/ledger/budget', {
    method: 'POST',
    body: { monthIso, limitAmount },
  });
}
