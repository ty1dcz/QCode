// HTTP 服务入口：提供聊天、流式 SSE、会话树、工作台与控制 API，并安全托管 public 静态资源。
import http from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as defaultConfig, loadConfig } from './config.js';
import { createAgentRuntime } from './runtime/runtime.js';
import {
  listWorkspaceTree,
  readWorkspaceFile,
  writeWorkspaceFile,
  searchWorkspace,
  getGitOverview,
  getGitFileDiff,
  listSkillsAndContext,
  runTerminalCommand,
  computeSessionStats,
} from './runtime/workbench-api.js';
import { saveUpload, readUpload } from './runtime/uploads.js';
import { redactSecrets } from './runtime/redaction-trace.js';
import { createCsDemoRouter } from './cs-demo/http-routes.js';
import {
  hasTraversalPattern,
  serveStaticAsset,
} from './routes/static-assets.js';
import { handlePlatformControlRoutes } from './routes/terminal-extensions.js';
import { handleBestOfNRoutes } from './routes/best-of-n.js';
import { handleWorkbenchExtrasRoutes } from './routes/workbench-extras.js';
import { handleArenaRoutes } from './routes/arena.js';
import { handleComplexFeatureRoutes } from './routes/complex-features.js';
import { handleLifeOsRoutes } from './routes/life-os.js';

const DEFAULT_PUBLIC_DIR = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'public');
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB
const MAX_UPLOAD_BODY_BYTES = 15 * 1024 * 1024; // 15 MB (fits 10 MB binary as base64 + JSON envelope)
const SAFE_RASTER_MIME_RE = /^image\/(png|jpe?g|webp|gif)$/i;
const VALID_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   */
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

/**
 * Normalize sessionId safely for routing and runtime lookup.
 * @param {unknown} sessionId
 * @returns {string}
 */
function normalizeSessionId(sessionId = 'default') {
  return String(sessionId || 'default').trim() || 'default';
}

/**
 * Parse optional `mode` query parameter (`all`, `chat`, or `project`).
 * Throws HTTP 400 when present with an unsupported value.
 * @param {string | null} rawMode
 * @returns {'chat' | 'project' | undefined}
 */
function parseModeFilterParam(rawMode) {
  if (rawMode === null) return undefined;
  const normalized = rawMode.trim().toLowerCase();
  if (!normalized || normalized === 'all') return undefined;
  if (normalized === 'chat' || normalized === 'project') return normalized;
  throw new HttpError(400, 'Invalid mode. Must be "all", "chat", or "project".');
}

/**
 * Parse optional `mode` JSON body field (`chat` or `project`).
 * Throws HTTP 400 when provided with an unsupported value.
 * @param {unknown} rawMode
 * @returns {'chat' | 'project' | undefined}
 */
function parseOptionalSessionModeBody(rawMode) {
  if (rawMode === undefined || rawMode === null) return undefined;
  const normalized = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : '';
  if (normalized !== 'chat' && normalized !== 'project') {
    throw new HttpError(400, 'Invalid mode. Must be "chat" or "project".');
  }
  return normalized;
}

/**
 * Decode a URL path parameter safely, rejecting malformed encoding.
 * @param {string} raw
 * @returns {string}
 */
function safeDecodeParam(raw) {
  try {
    const decoded = decodeURIComponent(raw);
    if (decoded.includes('\0')) {
      throw new HttpError(400, 'Invalid path parameter');
    }
    return decoded;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'Malformed URL encoding in path parameter');
  }
}

/**
 * Decode a URL `:id` parameter and reject empty or whitespace-only values with 400.
 * @param {string} raw
 * @param {string} [label]
 * @returns {string}
 */
function safeDecodeIdParam(raw, label = 'id') {
  const decoded = safeDecodeParam(raw);
  if (!decoded.trim()) {
    throw new HttpError(400, `Invalid ${label}`);
  }
  return decoded;
}

function isSameFsPath(a, b) {
  let ra = resolve(String(a || ''));
  let rb = resolve(String(b || ''));
  if (process.platform === 'win32') {
    if (/^\\\\\?\\[a-zA-Z]:$/.test(ra)) ra = `${ra}\\`;
    else if (/^\\\\\?\\[a-zA-Z]:[\\/]/.test(ra)) ra = ra.slice(4);
    if (/^\\\\\?\\[a-zA-Z]:$/.test(rb)) rb = `${rb}\\`;
    else if (/^\\\\\?\\[a-zA-Z]:[\\/]/.test(rb)) rb = rb.slice(4);
    if (/^[a-zA-Z]:$/.test(ra)) ra = `${ra}\\`;
    if (/^[a-zA-Z]:$/.test(rb)) rb = `${rb}\\`;
    return ra.toLowerCase() === rb.toLowerCase();
  }
  return ra === rb;
}

/**
 * Parse the hostname portion of a `Host` header safely.
 * Returns `''` if missing, malformed, or containing unexpected URL delimiters.
 * @param {unknown} rawHost
 * @returns {string}
 */
function parseHostHeaderHostname(rawHost) {
  const host = String(rawHost || '').trim();
  if (!host || /[\s/\\@?#\x00-\x1f\x7f]/.test(host)) {
    return '';
  }
  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Normalize an explicitly configured server host into a URL hostname (excluding wildcards).
 * @param {unknown} rawHost
 * @returns {string}
 */
function normalizeConfiguredServerHostname(rawHost) {
  const trimmed = String(rawHost || '').trim().toLowerCase();
  if (!trimmed || trimmed === '0.0.0.0' || trimmed === '::' || trimmed === '[::]') {
    return '';
  }
  const candidate = trimmed.includes(':') && !trimmed.startsWith('[') ? `[${trimmed}]` : trimmed;
  return parseHostHeaderHostname(candidate);
}

/**
 * Guard state-changing local API requests against DNS rebinding and cross-origin CSRF.
 * Allows requests with no `Origin` header so Node/curl clients continue working.
 * Requires `Content-Type: application/json` except for empty bodies or the binary demo upload endpoint.
 * @param {http.IncomingMessage} request
 * @param {string} method
 * @param {{ pathname?: string, rawPath?: string, allowedHostnames?: Set<string> }} [options]
 */
function assertLocalMutationAllowed(request, method, { pathname = '', rawPath = '', allowedHostnames = LOOPBACK_HOSTNAMES } = {}) {
  const rawHost = String(request.headers.host || '').trim();
  const hostname = parseHostHeaderHostname(rawHost);
  if (!hostname || !allowedHostnames.has(hostname)) {
    throw new HttpError(403, 'Forbidden host');
  }

  const originHeader = request.headers.origin;
  if (originHeader !== undefined) {
    const rawOrigin = String(originHeader).trim();
    let parsedOrigin;
    try {
      parsedOrigin = new URL(rawOrigin);
    } catch {
      throw new HttpError(403, 'Cross-origin request forbidden');
    }
    const expectedProto = /** @type {any} */ (request.socket)?.encrypted ? 'https:' : 'http:';
    let expectedOrigin = '';
    try {
      expectedOrigin = rawHost ? new URL(`${expectedProto}//${rawHost}`).origin : '';
    } catch {
      expectedOrigin = '';
    }
    if (!expectedOrigin || parsedOrigin.origin !== expectedOrigin) {
      throw new HttpError(403, 'Cross-origin request forbidden');
    }
  }

  const isBinaryUpload = pathname === '/api/cs-demo/demos/upload' && rawPath === '/api/cs-demo/demos/upload';
  if (!isBinaryUpload) {
    const rawContentType = String(request.headers['content-type'] || '').trim();
    const contentLengthHeader = request.headers['content-length'];
    const transferEncoding = String(request.headers['transfer-encoding'] || '').trim();
    if (!rawContentType) {
      const isZeroLength =
        !transferEncoding &&
        (contentLengthHeader === undefined || String(contentLengthHeader).trim() === '0');
      if (!isZeroLength) {
        throw new HttpError(415, 'Content-Type must be application/json');
      }
    } else {
      const mediaType = rawContentType.split(';')[0].trim().toLowerCase();
      if (mediaType !== 'application/json') {
        throw new HttpError(415, `Unsupported Content-Type: ${mediaType}`);
      }
    }
  }
}

/**
 * Parse JSON request body with strict byte limit.
 * @param {http.IncomingMessage} request
 * @param {number} [maxBytes]
 * @returns {Promise<Record<string, any>>}
 */
async function readJsonBody(request, maxBytes = MAX_BODY_BYTES) {
  let totalBytes = 0;
  /** @type {Buffer[]} */
  const chunks = [];

  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      const limitLabel = maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))} MB` : `${maxBytes} bytes`;
      throw new HttpError(413, `Request body too large (max ${limitLabel})`);
    }
    chunks.push(buf);
  }

  if (totalBytes === 0) return {};

  const rawText = Buffer.concat(chunks).toString('utf8');
  if (!rawText.trim()) return {};

  try {
    const parsed = JSON.parse(rawText);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'JSON body must be an object');
    }
    return parsed;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'Invalid JSON body');
  }
}

/**
 * Send JSON response safely.
 * @param {http.ServerResponse} response
 * @param {number} status
 * @param {any} data
 */
function sendJson(response, status, data) {
  if (response.writableEnded || response.destroyed) return;
  if (response.headersSent) {
    try { response.end(); } catch {}
    return;
  }
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(data));
}

/**
 * Write a single SSE event line.
 * @param {http.ServerResponse} response
 * @param {any} event
 */
function sendEvent(response, event) {
  if (response.writableEnded || response.destroyed) return;
  response.write(`data: ${JSON.stringify(event)}\n\n`);
}

/**
 * Match `/api/sessions/:id/<action>` routes.
 * @param {string} pathname
 * @returns {{ id: string, action: string } | null}
 */
function matchSessionAction(pathname) {
  const match = /^\/api\/sessions\/([^/]+)\/(tree|branch|fork|compact|stats|title|meta|export)$/.exec(pathname);
  if (!match) return null;
  return {
    id: safeDecodeIdParam(match[1], 'session id'),
    action: match[2],
  };
}

/**
 * Create the HTTP application server around an AgentRuntime instance.
 * @param {{ runtime?: import('./runtime/runtime.js').AgentRuntime, config?: Record<string, any>, publicDir?: string }} [options]
 * @returns {{ server: http.Server, runtime: any, close: () => Promise<void> }}
 */
export function createAppServer({
  runtime,
  config = defaultConfig,
  publicDir = DEFAULT_PUBLIC_DIR,
} = {}) {
  const resolvedPublicDir = resolve(publicDir);
  const allowedHostnames = new Set(LOOPBACK_HOSTNAMES);
  const configuredHostname = normalizeConfiguredServerHostname(config?.host || process.env.HOST);
  if (configuredHostname) {
    allowedHostnames.add(configuredHostname);
  }
  let activeRuntime = runtime || null;
  let runtimeInitPromise = null;
  let csDemoRouter = null;

  async function getRuntime() {
    if (!activeRuntime) {
      if (!runtimeInitPromise) {
        runtimeInitPromise = (async () => {
          const rt = createAgentRuntime({ config });
          try {
            await rt.init();
            return rt;
          } catch (err) {
            await rt.close?.().catch(() => {});
            throw err;
          }
        })();
      }
      try {
        activeRuntime = await runtimeInitPromise;
      } catch (err) {
        runtimeInitPromise = null;
        throw err;
      }
    }
    return activeRuntime;
  }

  function getWorkspaceRoot(rt) {
    return rt?.workspaceRoot || config?.workspaceRoot || process.cwd();
  }

  function getAppRoot(rt) {
    return rt?.appRoot || config?.workspaceRoot || process.cwd();
  }

  function getCsDemoRouter(rt) {
    if (!csDemoRouter) {
      csDemoRouter = createCsDemoRouter({
        workspaceRoot: getAppRoot(rt),
        jobStore: rt?.renderJobStore || null,
      });
    }
    return csDemoRouter;
  }

  const server = http.createServer(async (request, response) => {
    try {
      const rawUrl = request.url || '/';
      const queryIndex = rawUrl.indexOf('?');
      const hashIndex = rawUrl.indexOf('#');
      let rawEnd = rawUrl.length;
      if (queryIndex !== -1 && queryIndex < rawEnd) rawEnd = queryIndex;
      if (hashIndex !== -1 && hashIndex < rawEnd) rawEnd = hashIndex;
      const rawPath = rawUrl.slice(0, rawEnd) || '/';

      const method = request.method || 'GET';
      const upperMethod = method.toUpperCase();
      let url;
      try {
        url = new URL(rawUrl, `http://${request.headers.host || 'localhost'}`);
      } catch {
        if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
          throw new HttpError(403, 'Forbidden host');
        }
        throw new HttpError(400, 'Malformed request URL');
      }
      const { pathname } = url;

      // Global DNS-rebinding guard for all `/api/*` requests, plus CSRF & Content-Type guard for mutations.
      const isApiRequest =
        pathname === '/api' ||
        pathname.startsWith('/api/') ||
        rawPath === '/api' ||
        rawPath.startsWith('/api/');
      if (isApiRequest) {
        const hostname = parseHostHeaderHostname(request.headers.host);
        if (!hostname || !allowedHostnames.has(hostname)) {
          throw new HttpError(403, 'Forbidden host');
        }
        if (upperMethod === 'OPTIONS') {
          response.writeHead(204, {
            Allow: 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
            'X-Content-Type-Options': 'nosniff',
          });
          return response.end();
        }
        if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
          assertLocalMutationAllowed(request, upperMethod, { pathname, rawPath, allowedHostnames });
        }
      }

      // --- Health & Tools ---
      if (pathname === '/api/health' && method === 'GET') {
        const rt = await getRuntime();
        return sendJson(response, 200, rt.getStatus());
      }

      if (pathname === '/api/tools' && method === 'GET') {
        const rt = await getRuntime();
        const status = rt.getStatus();
        return sendJson(response, 200, {
          tools: status.tools ?? [],
          enabledPacks: status.enabledPacks ?? 'all',
        });
      }

      // --- Model & Thinking-Level Settings ---
      if (pathname === '/api/models' && method === 'GET') {
        const rt = await getRuntime();
        return sendJson(response, 200, rt.getModelSettings());
      }

      if (pathname === '/api/models' && method === 'POST') {
        const body = await readJsonBody(request);
        /** @type {{ model?: string, thinkingLevel?: string, baseUrl?: string, apiKey?: string, clearApiKey?: boolean, useCurrentKey?: boolean, apiProtocol?: string }} */
        const patch = {};
        if (body.model !== undefined) {
          const modelName = typeof body.model === 'string' ? body.model.trim() : '';
          if (!modelName) {
            return sendJson(response, 400, { error: 'model must be a non-empty string' });
          }
          patch.model = modelName;
        }
        if (body.baseUrl !== undefined) {
          const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
          if (!baseUrl) {
            return sendJson(response, 400, { error: 'baseUrl must be a non-empty URL string' });
          }
          patch.baseUrl = baseUrl;
        }
        if (body.apiKey !== undefined) {
          if (typeof body.apiKey !== 'string') {
            return sendJson(response, 400, { error: 'apiKey must be a string' });
          }
          patch.apiKey = body.apiKey;
        }
        if (body.clearApiKey === true) patch.clearApiKey = true;
        if (body.useCurrentKey === true) patch.useCurrentKey = true;
        if (body.thinkingLevel !== undefined) {
          const level = typeof body.thinkingLevel === 'string' ? body.thinkingLevel.trim().toLowerCase() : '';
          if (!VALID_THINKING_LEVELS.has(level)) {
            return sendJson(response, 400, {
              error: `Invalid thinkingLevel. Must be one of: ${[...VALID_THINKING_LEVELS].join(', ')}`,
            });
          }
          patch.thinkingLevel = level;
        }
        if (body.apiProtocol !== undefined) {
          if (typeof body.apiProtocol !== 'string') {
            return sendJson(response, 400, { error: 'apiProtocol must be a string' });
          }
          patch.apiProtocol = body.apiProtocol;
        }
        const rt = await getRuntime();
        return sendJson(response, 200, rt.updateModelSettings(patch));
      }

      // --- Modular Platform Control Routes (local model discovery, extensions, subagents, stateful terminal) ---
      if (await handlePlatformControlRoutes({
        request,
        response,
        pathname,
        rawPath,
        method,
        getRuntime,
        readJsonBody,
        sendJson,
        sendEvent,
        hasTraversalPattern,
        safeDecodeIdParam,
      })) {
        return;
      }

      if (await handleBestOfNRoutes({
        request,
        response,
        pathname,
        rawPath,
        method,
        getRuntime,
        readJsonBody,
        sendJson,
        hasTraversalPattern,
        safeDecodeIdParam,
      })) {
        return;
      }

      if (await handleWorkbenchExtrasRoutes({
        request,
        response,
        url,
        pathname,
        rawPath,
        method,
        getRuntime,
        readJsonBody,
        sendJson,
        hasTraversalPattern,
        safeDecodeIdParam,
      })) {
        return;
      }

      if (await handleArenaRoutes({
        request,
        response,
        pathname,
        rawPath,
        method,
        getRuntime,
        readJsonBody,
        sendJson,
        sendEvent,
        hasTraversalPattern,
        safeDecodeIdParam,
      })) {
        return;
      }

      if (await handleComplexFeatureRoutes({
        request,
        response,
        url,
        pathname,
        rawPath,
        method,
        getRuntime,
        readJsonBody,
        sendJson,
        hasTraversalPattern,
        safeDecodeIdParam,
      })) {
        return;
      }

      if (await handleLifeOsRoutes({
        request,
        response,
        url,
        pathname,
        rawPath,
        method,
        getRuntime,
        readJsonBody,
        sendJson,
        sendEvent,
        hasTraversalPattern,
        safeDecodeIdParam,
      })) {
        return;
      }

      if (pathname === '/api/models/test' && method === 'POST') {
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        const result = await rt.testModelConnection({
          baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
          useCurrentKey: body.useCurrentKey === true,
        });
        return sendJson(response, 200, result);
      }

      if (pathname === '/api/models/profiles' && method === 'POST') {
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        const result = rt.saveModelProfile({
          id: typeof body.id === 'string' ? body.id.trim() : undefined,
          name: typeof body.name === 'string' ? body.name : undefined,
          baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : '',
          model: typeof body.model === 'string' ? body.model : '',
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
          apiProtocol: typeof body.apiProtocol === 'string' ? body.apiProtocol : undefined,
          clearApiKey: body.clearApiKey === true,
          useCurrentKey: body.useCurrentKey === true,
          activate: body.activate === true,
        });
        return sendJson(response, body.id ? 200 : 201, result);
      }

      const activateProfileMatch = /^\/api\/models\/profiles\/([^/]+)\/activate$/.exec(pathname);
      if (activateProfileMatch && method === 'POST') {
        const id = safeDecodeParam(activateProfileMatch[1]);
        const rt = await getRuntime();
        return sendJson(response, 200, rt.activateModelProfile(id));
      }

      if (pathname.startsWith('/api/models/profiles/') && method === 'DELETE') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/models/profiles/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const rawId = rawPath.slice('/api/models/profiles/'.length);
        if (!rawId || rawId.includes('/')) {
          return sendJson(response, 400, { error: 'Invalid profile id' });
        }
        const id = safeDecodeParam(rawId);
        const rt = await getRuntime();
        return sendJson(response, 200, rt.deleteModelProfile(id));
      }

      // --- Project Workspaces (Hot-Switchable) ---
      if (pathname === '/api/workspaces' && method === 'GET') {
        const rt = await getRuntime();
        return sendJson(response, 200, rt.getWorkspacesState());
      }

      if (pathname === '/api/workspaces/create' && method === 'POST') {
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        const result = await rt.createWorkspace({
          name: typeof body.name === 'string' ? body.name : '',
          parentDir: typeof body.parentDir === 'string' ? body.parentDir : undefined,
          activate: body.activate !== false,
        });
        return sendJson(response, 201, result);
      }

      if (pathname === '/api/workspaces/open' && method === 'POST') {
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        const result = await rt.openWorkspace({
          path: typeof body.path === 'string' ? body.path : '',
          name: typeof body.name === 'string' ? body.name : undefined,
          activate: body.activate !== false,
        });
        return sendJson(response, 200, result);
      }

      const activateWorkspaceMatch = /^\/api\/workspaces\/([^/]+)\/activate$/.exec(pathname);
      if (activateWorkspaceMatch && method === 'POST') {
        if (hasTraversalPattern(rawPath)) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeParam(activateWorkspaceMatch[1]);
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.activateWorkspace(id));
      }

      if ((rawPath.startsWith('/api/workspaces/') || pathname.startsWith('/api/workspaces/')) && method === 'PATCH') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/workspaces/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const rawId = rawPath.slice('/api/workspaces/'.length);
        if (!rawId || rawId.includes('/')) {
          return sendJson(response, 400, { error: 'Invalid workspace id' });
        }
        const id = safeDecodeParam(rawId);
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.renameWorkspace(id, typeof body.name === 'string' ? body.name : ''));
      }

      if ((rawPath.startsWith('/api/workspaces/') || pathname.startsWith('/api/workspaces/')) && method === 'DELETE') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/workspaces/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const rawId = rawPath.slice('/api/workspaces/'.length);
        if (!rawId || rawId.includes('/')) {
          return sendJson(response, 400, { error: 'Invalid workspace id' });
        }
        const id = safeDecodeParam(rawId);
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.deleteWorkspace(id));
      }

      // --- File & Image Uploads (rooted at appRoot) ---
      if (pathname === '/api/uploads' && method === 'POST') {
        const body = await readJsonBody(request, MAX_UPLOAD_BODY_BYTES);
        const rt = await getRuntime();
        const appRoot = getAppRoot(rt);
        const saved = await saveUpload(appRoot, {
          name: body.name,
          mimeType: body.mimeType,
          dataBase64: body.dataBase64,
          dataUrl: body.dataUrl,
        });
        return sendJson(response, 201, {
          id: saved.id,
          name: saved.name,
          mimeType: saved.mimeType,
          kind: saved.kind,
          size: saved.size,
          url: saved.url,
          ...(saved.textContent !== undefined ? { textContent: saved.textContent } : {}),
          ...(saved.truncated !== undefined ? { truncated: saved.truncated } : {}),
        });
      }

      if ((rawPath.startsWith('/api/uploads/') || pathname.startsWith('/api/uploads/')) && method === 'GET') {
        if (hasTraversalPattern(rawPath)) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const rawId = rawPath.slice('/api/uploads/'.length);
        if (!rawId || rawId.includes('/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const uploadId = safeDecodeParam(rawId);
        const rt = await getRuntime();
        const appRoot = getAppRoot(rt);
        const file = await readUpload(appRoot, uploadId);
        const mimeType = file.mimeType || 'application/octet-stream';
        /** @type {Record<string, string>} */
        const headers = {
          'Content-Type': mimeType,
          'Content-Length': String(file.buffer.length),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=86400',
        };
        if (!SAFE_RASTER_MIME_RE.test(mimeType)) {
          headers['Content-Security-Policy'] = 'sandbox';
        }
        response.writeHead(200, headers);
        return response.end(file.buffer);
      }

      // --- Chat (non-streaming) ---
      if (pathname === '/api/chat' && method === 'POST') {
        const body = await readJsonBody(request);
        const message = typeof body.message === 'string' ? body.message.trim() : '';
        const attachments = Array.isArray(body.attachments) ? body.attachments : [];
        if (!message && attachments.length === 0) {
          return sendJson(response, 400, { error: 'message or attachments is required' });
        }
        const mode = parseOptionalSessionModeBody(body.mode);
        const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId.trim()
          ? body.workspaceId.trim()
          : undefined;
        const rt = await getRuntime();
        const sessionId = normalizeSessionId(body.sessionId);
        const abortController = new AbortController();
        const onAbort = () => {
          if (!response.writableEnded && !abortController.signal.aborted) {
            abortController.abort();
          }
        };
        request.on('aborted', onAbort);
        response.on('close', onAbort);
        try {
          const result = await rt.chat({
            sessionId,
            message,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(mode !== undefined ? { mode } : {}),
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            signal: abortController.signal,
          });
          return sendJson(response, 200, result);
        } finally {
          request.off('aborted', onAbort);
          response.off('close', onAbort);
        }
      }

      // --- Chat (SSE streaming) ---
      if (pathname === '/api/chat/stream' && method === 'POST') {
        const body = await readJsonBody(request);
        const message = typeof body.message === 'string' ? body.message.trim() : '';
        const attachments = Array.isArray(body.attachments) ? body.attachments : [];
        if (!message && attachments.length === 0) {
          return sendJson(response, 400, { error: 'message or attachments is required' });
        }
        const mode = parseOptionalSessionModeBody(body.mode);
        const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId.trim()
          ? body.workspaceId.trim()
          : undefined;
        const rt = await getRuntime();
        const sessionId = normalizeSessionId(body.sessionId);

        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        response.flushHeaders?.();

        const abortController = new AbortController();
        const onClientDisconnect = () => {
          if (!response.writableEnded && !abortController.signal.aborted) {
            abortController.abort();
          }
        };
        request.on('aborted', onClientDisconnect);
        response.on('close', onClientDisconnect);

        let emittedDone = false;
        let emittedError = false;
        try {
          const result = await rt.runStream({
            sessionId,
            message,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(mode !== undefined ? { mode } : {}),
            ...(workspaceId !== undefined ? { workspaceId } : {}),
            signal: abortController.signal,
            onEvent: (event) => {
              if (event?.type === 'done') emittedDone = true;
              if (event?.type === 'error') emittedError = true;
              sendEvent(response, event);
            },
          });
          if (!emittedDone && !emittedError && !abortController.signal.aborted && result) {
            sendEvent(response, { type: 'done', ...result });
          }
        } catch (error) {
          if (!abortController.signal.aborted && !emittedError && !error?.emitted) {
            sendEvent(response, {
              type: 'error',
              message: redactSecrets(error?.message || 'Internal server error'),
            });
          }
        } finally {
          request.off('aborted', onClientDisconnect);
          response.off('close', onClientDisconnect);
          if (!response.writableEnded) {
            response.end();
          }
        }
        return;
      }

      // --- Steering / Follow-up / Abort ---
      if (pathname === '/api/chat/queue' && method === 'POST') {
        const body = await readJsonBody(request);
        const message = typeof body.message === 'string' ? body.message.trim() : '';
        const attachments = Array.isArray(body.attachments) ? body.attachments : [];
        if (!message && attachments.length === 0) {
          return sendJson(response, 400, { error: 'message or attachments is required' });
        }
        const rawMode = typeof body.mode === 'string' ? body.mode.trim() : 'auto';
        const mode = rawMode === 'steering' || rawMode === 'followUp' ? rawMode : 'auto';
        const rt = await getRuntime();
        const sessionId = normalizeSessionId(body.sessionId);
        const result = await rt.queueMessage(sessionId, message, attachments.length > 0 ? attachments : undefined, { mode });
        if (!result?.ok) {
          return sendJson(response, 409, {
            error: 'Session is not currently streaming',
            reason: result?.reason || 'not_streaming',
          });
        }
        return sendJson(response, 202, result);
      }

      if (pathname === '/api/chat/queue/switch' && method === 'POST') {
        const body = await readJsonBody(request);
        const from = body.from === 'steering' || body.from === 'followUp' ? body.from : null;
        const to = body.to === 'steering' || body.to === 'followUp' ? body.to : null;
        if (!from || !to) {
          return sendJson(response, 400, { error: 'from and to must be "steering" or "followUp"' });
        }
        const rt = await getRuntime();
        const sessionId = normalizeSessionId(body.sessionId);
        const result = rt.switchQueuedMode(sessionId, from, to);
        if (!result?.ok && result?.reason === 'not_streaming') {
          return sendJson(response, 409, {
            error: 'Session is not currently streaming',
            reason: 'not_streaming',
          });
        }
        return sendJson(response, 200, result);
      }

      if (pathname === '/api/chat/steer' && method === 'POST') {
        const body = await readJsonBody(request);
        const message = typeof body.message === 'string' ? body.message.trim() : '';
        const attachments = Array.isArray(body.attachments) ? body.attachments : [];
        if (!message && attachments.length === 0) {
          return sendJson(response, 400, { error: 'message or attachments is required' });
        }
        const rt = await getRuntime();
        const sessionId = normalizeSessionId(body.sessionId);
        const result = attachments.length > 0
          ? rt.steer(sessionId, message, attachments)
          : rt.steer(sessionId, message);
        if (!result?.ok) {
          return sendJson(response, 409, {
            error: 'Session is not currently streaming',
            reason: result?.reason || 'not_streaming',
          });
        }
        return sendJson(response, 202, {
          queued: result.queued || 'steering',
          counts: result.counts,
        });
      }

      if (pathname === '/api/chat/followup' && method === 'POST') {
        const body = await readJsonBody(request);
        const message = typeof body.message === 'string' ? body.message.trim() : '';
        const attachments = Array.isArray(body.attachments) ? body.attachments : [];
        if (!message && attachments.length === 0) {
          return sendJson(response, 400, { error: 'message or attachments is required' });
        }
        const rt = await getRuntime();
        const sessionId = normalizeSessionId(body.sessionId);
        const result = attachments.length > 0
          ? rt.followUp(sessionId, message, attachments)
          : rt.followUp(sessionId, message);
        if (!result?.ok) {
          return sendJson(response, 409, {
            error: 'Session is not currently streaming',
            reason: result?.reason || 'not_streaming',
          });
        }
        return sendJson(response, 202, {
          queued: result.queued || 'followUp',
          counts: result.counts,
        });
      }

      if (pathname === '/api/chat/abort' && method === 'POST') {
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        const sessionId = normalizeSessionId(body.sessionId);
        const result = rt.abort(sessionId);
        return sendJson(response, 200, { ok: Boolean(result?.ok) });
      }

      // --- Session Management ---
      if (pathname === '/api/reset' && method === 'POST') {
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        const sessionId = normalizeSessionId(body.sessionId);
        await rt.resetSession(sessionId);
        return sendJson(response, 200, { ok: true });
      }

      if (pathname === '/api/history' && method === 'GET') {
        const rt = await getRuntime();
        const sessionId = normalizeSessionId(url.searchParams.get('sessionId') || 'default');
        const result = await rt.getHistory(sessionId);
        return sendJson(response, 200, {
          sessionId: result.sessionId ?? sessionId,
          history: result.history ?? [],
          leafId: result.leafId ?? null,
          mode: result.mode ?? 'project',
          workspaceId: result.workspaceId ?? null,
          workspaceName: result.workspaceName ?? '项目空间',
          title: result.title ?? '新对话',
          titleSource: result.titleSource ?? 'auto',
        });
      }

      if (pathname === '/api/sessions/search' && method === 'GET') {
        const mode = parseModeFilterParam(url.searchParams.get('mode'));
        const rt = await getRuntime();
        const query = (url.searchParams.get('q') || '').trim().slice(0, 512);
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam ? Math.max(1, Math.min(100, Number(limitParam) || 20)) : 20;
        const sessionId = (url.searchParams.get('sessionId') || '').trim() || undefined;
        const workspaceId = (url.searchParams.get('workspaceId') || '').trim() || undefined;
        /** @type {{ sessionId?: string, limit: number, mode?: 'chat' | 'project', workspaceId?: string }} */
        const searchOpts = { sessionId, limit };
        if (mode) searchOpts.mode = mode;
        if (workspaceId) searchOpts.workspaceId = workspaceId;
        const results = query ? await rt.searchMessages(query, searchOpts) : [];
        return sendJson(response, 200, { query, results });
      }

      if (pathname === '/api/sessions' && method === 'GET') {
        const mode = parseModeFilterParam(url.searchParams.get('mode'));
        const rt = await getRuntime();
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam ? Math.max(1, Math.min(200, Number(limitParam) || 50)) : 50;
        const workspaceId = (url.searchParams.get('workspaceId') || '').trim() || undefined;
        const archivedParam = (url.searchParams.get('archived') || '').trim().toLowerCase();
        /** @type {{ mode?: 'chat' | 'project', workspaceId?: string, archived?: string }} */
        const filter = {};
        if (mode) filter.mode = mode;
        if (workspaceId) filter.workspaceId = workspaceId;
        if (archivedParam === 'all' || archivedParam === 'only' || archivedParam === 'exclude') {
          filter.archived = archivedParam;
        }
        const sessions = await rt.listSessions(limit, filter);
        return sendJson(response, 200, { sessions });
      }

      const deleteSessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (deleteSessionMatch && method === 'DELETE') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/sessions/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(deleteSessionMatch[1], 'session id');
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
        const rt = await getRuntime();
        const result = await rt.deleteSession(id, { force });
        if (!result?.deleted) {
          return sendJson(response, 404, { error: 'Session not found' });
        }
        return sendJson(response, 200, result);
      }

      if (pathname === '/api/sessions' && method === 'POST') {
        const body = await readJsonBody(request);
        /** @type {{ mode?: 'chat' | 'project', workspaceId?: string }} */
        const opts = {};
        const requestedMode = parseOptionalSessionModeBody(body.mode);
        if (requestedMode !== undefined) {
          opts.mode = requestedMode;
        }
        if (typeof body.workspaceId === 'string' && body.workspaceId.trim()) {
          opts.workspaceId = body.workspaceId.trim();
        }
        const rt = await getRuntime();
        const created = await rt.createSession(body.cwd, opts);
        return sendJson(response, 201, {
          sessionId: created.sessionId,
          mode: created.mode,
          workspaceId: created.workspaceId,
          workspaceName: created.workspaceName,
        });
      }

      // --- Cross-session Long-term Memory API ---
      if (pathname === '/api/memories/search' && method === 'GET') {
        const rt = await getRuntime();
        const query = (url.searchParams.get('q') || '').trim().slice(0, 512);
        const category = (url.searchParams.get('category') || '').trim().toLowerCase() || undefined;
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam ? Math.max(1, Math.min(100, Number(limitParam) || 20)) : 20;
        const memories = query ? await rt.searchMemories(query, { category, limit }) : [];
        return sendJson(response, 200, { query, memories });
      }

      if (pathname === '/api/memories' && method === 'GET') {
        const rt = await getRuntime();
        const category = (url.searchParams.get('category') || '').trim() || undefined;
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam ? Math.max(1, Math.min(200, Number(limitParam) || 50)) : 50;
        const memories = await rt.listMemories({ category, limit });
        return sendJson(response, 200, { memories });
      }

      if (pathname === '/api/memories' && method === 'POST') {
        const body = await readJsonBody(request);
        const content = typeof body.content === 'string' ? body.content.trim() : '';
        if (!content) {
          return sendJson(response, 400, { error: 'content is required' });
        }
        const key = typeof body.key === 'string' ? body.key.trim() || undefined : undefined;
        const category = typeof body.category === 'string' ? body.category.trim().toLowerCase() || 'general' : 'general';
        const tags = Array.isArray(body.tags)
          ? body.tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
          : [];
        const rt = await getRuntime();
        const memory = await rt.saveMemory({ key, content, category, tags });
        return sendJson(response, 201, { ok: true, memory });
      }

      if (pathname.startsWith('/api/memories/') && method === 'DELETE') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/memories/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const rawKey = rawPath.slice('/api/memories/'.length);
        if (!rawKey || rawKey.includes('/')) {
          return sendJson(response, 400, { error: 'Invalid memory id or key' });
        }
        const idOrKey = safeDecodeParam(rawKey);
        const rt = await getRuntime();
        const result = await rt.deleteMemory(idOrKey);
        if (!result?.deleted) {
          return sendJson(response, 404, { error: 'Memory not found' });
        }
        return sendJson(response, 200, { ok: true, deleted: true, id: result.id ?? null, key: result.key ?? null });
      }

      // --- Session Tree / Branch / Fork / Compact / Stats / Title ---
      const sessionRoute = matchSessionAction(pathname);
      if (sessionRoute) {
        if (hasTraversalPattern(rawPath)) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const { id, action } = sessionRoute;
        const rt = await getRuntime();

        if (action === 'title' && (method === 'PATCH' || method === 'PUT' || method === 'POST')) {
          if (hasTraversalPattern(rawPath)) {
            return sendJson(response, 403, { error: 'Forbidden' });
          }
          const body = await readJsonBody(request);
          const rawTitle = typeof body.title === 'string' ? body.title : '';
          if (!rawTitle.trim()) {
            return sendJson(response, 400, { error: 'title is required' });
          }
          try {
            const renamed = await rt.renameSession(id, rawTitle);
            return sendJson(response, 200, renamed);
          } catch (error) {
            if (error?.statusCode === 400) {
              return sendJson(response, 400, {
                error: error.message || 'Invalid session title',
                ...(error.code ? { code: error.code } : {}),
              });
            }
            throw error;
          }
        }

        if (action === 'meta' && (method === 'PATCH' || method === 'PUT' || method === 'POST')) {
          if (hasTraversalPattern(rawPath)) {
            return sendJson(response, 403, { error: 'Forbidden' });
          }
          const body = await readJsonBody(request);
          const patch = {};
          if (body.pinned !== undefined) patch.pinned = Boolean(body.pinned);
          if (body.archived !== undefined) patch.archived = Boolean(body.archived);
          if (body.tags !== undefined) {
            if (!Array.isArray(body.tags)) {
              return sendJson(response, 400, { error: 'tags must be an array of strings' });
            }
            patch.tags = body.tags;
          }
          const updated = await rt.updateSessionMeta(id, patch);
          return sendJson(response, 200, updated);
        }

        if (action === 'export' && method === 'GET') {
          if (hasTraversalPattern(rawPath)) {
            return sendJson(response, 403, { error: 'Forbidden' });
          }
          const format = (url.searchParams.get('format') || 'markdown').trim().toLowerCase();
          const includeThinking = url.searchParams.get('includeThinking') === '1' || url.searchParams.get('includeThinking') === 'true';
          const includeTools = url.searchParams.get('includeTools') !== '0' && url.searchParams.get('includeTools') !== 'false';
          const fullTree = url.searchParams.get('fullTree') === '1' || url.searchParams.get('fullTree') === 'true';
          const download = url.searchParams.get('download') === '1' || url.searchParams.get('download') === 'true';
          const exported = await rt.exportSession(id, {
            format,
            includeThinking,
            includeTools,
            fullTree,
          });
          const dispositionType = download ? 'attachment' : 'inline';
          response.writeHead(200, {
            'Content-Type': exported.contentType,
            'Content-Disposition': `${dispositionType}; filename="${exported.filename}"`,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
          });
          return response.end(exported.content);
        }

        if (action === 'tree' && method === 'GET') {
          const tree = await rt.getTree(id);
          return sendJson(response, 200, {
            sessionId: tree.sessionId ?? id,
            header: tree.header ?? null,
            leafId: tree.leafId ?? null,
            entries: tree.entries ?? [],
          });
        }

        if (action === 'stats' && method === 'GET') {
          const tree = await rt.getTree(id);
          return sendJson(response, 200, computeSessionStats(tree));
        }

        if (action === 'branch' && method === 'POST') {
          const body = await readJsonBody(request);
          const isNullRoot = body.leafId === null;
          const leafId = isNullRoot
            ? null
            : (typeof body.leafId === 'string' ? body.leafId.trim() : '');
          if (!isNullRoot && !leafId) {
            return sendJson(response, 400, { error: 'leafId is required' });
          }
          try {
            const result = await rt.branchSession(id, leafId);
            return sendJson(response, 200, {
              sessionId: id,
              history: result.history ?? [],
              leafId: result.leafId ?? leafId,
            });
          } catch (error) {
            if (/not found/i.test(error?.message || '')) {
              return sendJson(response, 404, { error: error.message });
            }
            throw error;
          }
        }

        if (action === 'fork' && method === 'POST') {
          const body = await readJsonBody(request);
          const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : '';
          if (!entryId) {
            return sendJson(response, 400, { error: 'entryId is required' });
          }
          try {
            const result = await rt.forkSession(id, entryId);
            return sendJson(response, 201, {
              sessionId: result.sessionId,
              history: result.history ?? [],
              leafId: result.leafId ?? null,
            });
          } catch (error) {
            if (/not found/i.test(error?.message || '')) {
              return sendJson(response, 404, { error: error.message });
            }
            throw error;
          }
        }

        if (action === 'compact' && method === 'POST') {
          const body = await readJsonBody(request);
          const options = {};
          if (body.keepRecent !== undefined) {
            const parsed = Number(body.keepRecent);
            if (!Number.isFinite(parsed) || parsed < 0) {
              return sendJson(response, 400, { error: 'keepRecent must be a non-negative number' });
            }
            options.keepRecent = Math.floor(parsed);
          }
          if (typeof body.summary === 'string' && body.summary.trim()) {
            options.summary = body.summary.trim();
          }
          if (body.useLlm !== undefined) {
            options.useLlm = Boolean(body.useLlm);
          }
          const result = await rt.compactSession(id, options);
          return sendJson(response, 200, {
            compacted: Boolean(result.compacted),
            entry: result.entry ?? null,
            history: result.history ?? [],
            leafId: result.leafId ?? null,
            source: result.source ?? null,
            ...(result.warning !== undefined ? { warning: result.warning } : {}),
          });
        }
      }

      // --- Pi Desktop Workbench v2 API ---
      if (pathname === '/api/workspace/tree' && method === 'GET') {
        const rt = await getRuntime();
        const workspaceRoot = getWorkspaceRoot(rt);
        const relPath = url.searchParams.get('path') || '';
        const depthParam = url.searchParams.get('depth');
        const options = {};
        if (depthParam !== null && depthParam !== '') {
          const parsedDepth = Number(depthParam);
          if (!Number.isFinite(parsedDepth) || parsedDepth < 1) {
            return sendJson(response, 400, { error: 'depth must be a positive number' });
          }
          options.maxDepth = Math.min(8, Math.floor(parsedDepth));
        }
        const tree = await listWorkspaceTree(workspaceRoot, relPath, options);
        return sendJson(response, 200, tree);
      }

      if (pathname === '/api/workspace/file' && method === 'GET') {
        const rt = await getRuntime();
        const workspaceRoot = getWorkspaceRoot(rt);
        const relPath = url.searchParams.get('path') || '';
        if (!relPath.trim()) {
          return sendJson(response, 400, { error: 'path is required' });
        }
        const fileData = await readWorkspaceFile(workspaceRoot, relPath);
        return sendJson(response, 200, fileData);
      }

      if (pathname === '/api/workspace/file' && method === 'POST') {
        const body = await readJsonBody(request, 2 * 1024 * 1024);
        const relPath = typeof body.path === 'string' ? body.path : '';
        if (!relPath.trim()) {
          return sendJson(response, 400, { error: 'path is required' });
        }
        if (typeof body.content !== 'string') {
          return sendJson(response, 400, { error: 'content string is required' });
        }
        const rt = await getRuntime();
        const workspaceRoot = getWorkspaceRoot(rt);
        const saved = await writeWorkspaceFile(workspaceRoot, relPath, body.content, {
          expectedMtimeMs: body.expectedMtimeMs ?? null,
        });
        return sendJson(response, 200, saved);
      }

      if (pathname === '/api/workspace/search' && method === 'GET') {
        const rt = await getRuntime();
        const workspaceRoot = getWorkspaceRoot(rt);
        const query = url.searchParams.get('q') || '';
        const limitParam = url.searchParams.get('limit');
        const options = {};
        if (limitParam !== null && limitParam !== '') {
          const parsedLimit = Number(limitParam);
          if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
            return sendJson(response, 400, { error: 'limit must be a positive number' });
          }
          options.limit = Math.min(200, Math.floor(parsedLimit));
        }
        const result = await searchWorkspace(workspaceRoot, query, options);
        return sendJson(response, 200, result);
      }

      if (pathname === '/api/workspace/git' && method === 'GET') {
        const rt = await getRuntime();
        const workspaceRoot = getWorkspaceRoot(rt);
        const overview = await getGitOverview(workspaceRoot, config?.gitPath);
        return sendJson(response, 200, overview);
      }

      if (pathname === '/api/workspace/git/diff' && method === 'GET') {
        const rt = await getRuntime();
        const workspaceRoot = getWorkspaceRoot(rt);
        const relPath = url.searchParams.get('path') || '';
        const diffData = await getGitFileDiff(workspaceRoot, relPath, config?.gitPath);
        return sendJson(response, 200, diffData);
      }

      if (pathname === '/api/workspace/skills' && method === 'GET') {
        const rt = await getRuntime();
        const workspaceRoot = getWorkspaceRoot(rt);
        const appRoot = getAppRoot(rt);
        const isExternal = !isSameFsPath(workspaceRoot, appRoot);
        const extraSkillDirs = isExternal
          ? [join(appRoot, 'skills'), join(appRoot, '.pi', 'skills')]
          : [];
        const builtinSkillsDir = (process.env.Q_BUILTIN_SKILLS_DIR || '').trim();
        if (builtinSkillsDir) {
          const resolvedBuiltin = resolve(builtinSkillsDir);
          if (!extraSkillDirs.some((d) => isSameFsPath(d, resolvedBuiltin))) {
            extraSkillDirs.push(resolvedBuiltin);
          }
        }
        const { skills } = await listSkillsAndContext(workspaceRoot, {
          extraSkillDirs,
          stopAtDir: isExternal ? workspaceRoot : undefined,
        });
        return sendJson(response, 200, { skills });
      }

      if (pathname === '/api/workspace/context' && method === 'GET') {
        const rt = await getRuntime();
        const workspaceRoot = getWorkspaceRoot(rt);
        const appRoot = getAppRoot(rt);
        const isExternal = !isSameFsPath(workspaceRoot, appRoot);
        const { contextFiles } = await listSkillsAndContext(workspaceRoot, {
          stopAtDir: isExternal ? workspaceRoot : undefined,
        });
        return sendJson(response, 200, { contextFiles });
      }

      if (pathname === '/api/terminal/exec' && method === 'POST') {
        const body = await readJsonBody(request);
        const command = typeof body.command === 'string' ? body.command.trim() : '';
        if (!command) {
          return sendJson(response, 400, { error: 'command is required' });
        }
        const cwdRel = typeof body.cwdRel === 'string' ? body.cwdRel : '';
        let timeoutMs;
        if (body.timeoutMs !== undefined) {
          const parsedTimeout = Number(body.timeoutMs);
          if (!Number.isFinite(parsedTimeout) || parsedTimeout < 1) {
            return sendJson(response, 400, { error: 'timeoutMs must be a positive number' });
          }
          timeoutMs = Math.min(120000, Math.floor(parsedTimeout));
        }

        const rt = await getRuntime();
        const workspaceRoot = getWorkspaceRoot(rt);
        const abortController = new AbortController();
        const onAbort = () => {
          if (!response.writableEnded && !abortController.signal.aborted) {
            abortController.abort();
          }
        };
        request.on('aborted', onAbort);
        response.on('close', onAbort);
        try {
          const result = await runTerminalCommand(workspaceRoot, command, {
            cwdRel,
            signal: abortController.signal,
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          });
          return sendJson(response, 200, result);
        } finally {
          request.off('aborted', onAbort);
          response.off('close', onAbort);
        }
      }

      // --- Runtime Settings ---
      if (pathname === '/api/runtime/settings' && method === 'GET') {
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.getRuntimeSettings());
      }

      if (pathname === '/api/runtime/settings' && method === 'POST') {
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.updateRuntimeSettings(body));
      }

      // --- Session Context Breakdown & LLM Traces ---
      const sessionContextBreakdownMatch = /^\/api\/sessions\/([^/]+)\/context-breakdown$/.exec(pathname);
      if (sessionContextBreakdownMatch && method === 'GET') {
        if (hasTraversalPattern(rawPath)) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(sessionContextBreakdownMatch[1], 'session id');
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.getContextBreakdown(id));
      }

      const sessionTracesMatch = /^\/api\/sessions\/([^/]+)\/traces$/.exec(pathname);
      if (sessionTracesMatch) {
        if (hasTraversalPattern(rawPath)) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(sessionTracesMatch[1], 'session id');
        const rt = await getRuntime();
        if (method === 'GET') {
          return sendJson(response, 200, await rt.getSessionTraces(id));
        }
        if (method === 'DELETE') {
          return sendJson(response, 200, await rt.clearSessionTraces(id));
        }
      }

      // --- Wave-1 Coding Agent APIs (Permissions, Approvals, Plan/Todo, Checkpoints, Processes, MCP) ---
      if (pathname === '/api/permissions' && method === 'GET') {
        const rt = await getRuntime();
        return sendJson(response, 200, rt.getPermissionState());
      }

      if (pathname === '/api/permissions' && method === 'POST') {
        const body = await readJsonBody(request);
        if (typeof body.mode !== 'string' || !body.mode.trim()) {
          return sendJson(response, 400, { error: 'mode must be a non-empty string' });
        }
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.setPermissionMode(body.mode));
      }

      const approvalMatch = /^\/api\/approvals\/([^/]+)$/.exec(pathname);
      if ((approvalMatch || rawPath.startsWith('/api/approvals/')) && method === 'POST') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/approvals/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        if (!approvalMatch) {
          return sendJson(response, 404, { error: 'Not found' });
        }
        const requestId = safeDecodeIdParam(approvalMatch[1], 'approval id');
        const body = await readJsonBody(request);
        const decision = typeof body.decision === 'string' ? body.decision.trim().toLowerCase() : '';
        if (decision !== 'allow' && decision !== 'allow_session' && decision !== 'deny') {
          return sendJson(response, 400, {
            error: 'Invalid decision. Must be "allow", "allow_session", or "deny".',
          });
        }
        const rt = await getRuntime();
        const result = rt.resolveApproval(requestId, decision);
        if (!result?.ok) {
          return sendJson(response, 404, { ok: false, error: result?.reason || 'Approval request not found' });
        }
        return sendJson(response, 200, result);
      }

      const sessionWorkModeMatch = /^\/api\/sessions\/([^/]+)\/work-mode$/.exec(pathname);
      if (sessionWorkModeMatch) {
        if (hasTraversalPattern(rawPath)) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(sessionWorkModeMatch[1], 'session id');
        const rt = await getRuntime();
        if (method === 'GET') {
          return sendJson(response, 200, await rt.getWorkModeState(id));
        }
        if (method === 'POST') {
          const body = await readJsonBody(request);
          const rawMode = body.workMode !== undefined ? body.workMode : body.mode;
          if (typeof rawMode !== 'string' || !rawMode.trim()) {
            return sendJson(response, 400, { error: 'mode must be "build" or "plan"' });
          }
          return sendJson(response, 200, await rt.setSessionWorkMode(id, rawMode));
        }
      }

      const sessionTodosMatch = /^\/api\/sessions\/([^/]+)\/todos$/.exec(pathname);
      if (sessionTodosMatch && method === 'GET') {
        if (hasTraversalPattern(rawPath)) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(sessionTodosMatch[1], 'session id');
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.getSessionTodos(id));
      }

      const resolvePlanMatch = /^\/api\/plans\/([^/]+)\/resolve$/.exec(pathname);
      if ((resolvePlanMatch || rawPath.startsWith('/api/plans/')) && method === 'POST') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/plans/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        if (!resolvePlanMatch) {
          return sendJson(response, 404, { error: 'Not found' });
        }
        const planId = safeDecodeIdParam(resolvePlanMatch[1], 'plan id');
        const body = await readJsonBody(request);
        const decision = typeof body.decision === 'string' ? body.decision.trim().toLowerCase() : '';
        if (decision !== 'approve' && decision !== 'reject') {
          return sendJson(response, 400, { error: 'Invalid decision. Must be "approve" or "reject".' });
        }
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.resolvePlan(planId, decision));
      }

      const sessionCheckpointsMatch = /^\/api\/sessions\/([^/]+)\/checkpoints$/.exec(pathname);
      if (sessionCheckpointsMatch && method === 'GET') {
        if (hasTraversalPattern(rawPath)) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(sessionCheckpointsMatch[1], 'session id');
        const limitParam = url.searchParams.get('limit');
        const opts = {};
        if (limitParam !== null && limitParam !== '') {
          const parsedLimit = Number(limitParam);
          if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
            return sendJson(response, 400, { error: 'limit must be a positive number' });
          }
          opts.limit = Math.min(200, Math.floor(parsedLimit));
        }
        const rt = await getRuntime();
        const checkpoints = await rt.listCheckpoints(id, opts);
        return sendJson(response, 200, { sessionId: id, checkpoints });
      }

      const rollbackCheckpointMatch = /^\/api\/checkpoints\/([^/]+)\/rollback$/.exec(pathname);
      if (rollbackCheckpointMatch && method === 'POST') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/checkpoints/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const checkpointId = safeDecodeIdParam(rollbackCheckpointMatch[1], 'checkpoint id');
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.rollbackCheckpoint(checkpointId));
      }

      const hunkRevertMatch = /^\/api\/checkpoints\/([^/]+)\/hunk-revert$/.exec(pathname);
      if (hunkRevertMatch && method === 'POST') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/checkpoints/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const checkpointId = safeDecodeIdParam(hunkRevertMatch[1], 'checkpoint id');
        const body = await readJsonBody(request);
        if (typeof body.relPath !== 'string' || !body.relPath.trim()) {
          return sendJson(response, 400, { error: 'relPath must be a non-empty string' });
        }
        const hunkIndex = Number(body.hunkIndex);
        if (!Number.isInteger(hunkIndex) || hunkIndex < 0) {
          return sendJson(response, 400, { error: 'hunkIndex must be a non-negative integer' });
        }
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.revertCheckpointHunk({
          checkpointId,
          relPath: body.relPath,
          hunkIndex,
        }));
      }

      const hunkApplyMatch = /^\/api\/checkpoints\/([^/]+)\/hunk-apply$/.exec(pathname);
      if (hunkApplyMatch && method === 'POST') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/checkpoints/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const checkpointId = safeDecodeIdParam(hunkApplyMatch[1], 'checkpoint id');
        const body = await readJsonBody(request);
        if (typeof body.relPath !== 'string' || !body.relPath.trim()) {
          return sendJson(response, 400, { error: 'relPath must be a non-empty string' });
        }
        const hunkIndex = Number(body.hunkIndex);
        if (!Number.isInteger(hunkIndex) || hunkIndex < 0) {
          return sendJson(response, 400, { error: 'hunkIndex must be a non-negative integer' });
        }
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.applyCheckpointHunk({
          checkpointId,
          relPath: body.relPath,
          hunkIndex,
        }));
      }

      const checkpointDetailMatch = /^\/api\/checkpoints\/([^/]+)$/.exec(pathname);
      if ((checkpointDetailMatch || rawPath.startsWith('/api/checkpoints/')) && method === 'DELETE') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/checkpoints/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        if (!checkpointDetailMatch) {
          return sendJson(response, 404, { error: 'Not found' });
        }
        const checkpointId = safeDecodeIdParam(checkpointDetailMatch[1], 'checkpoint id');
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.deleteCheckpoint(checkpointId));
      }

      if ((checkpointDetailMatch || rawPath.startsWith('/api/checkpoints/')) && method === 'GET') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/checkpoints/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        if (!checkpointDetailMatch) {
          return sendJson(response, 404, { error: 'Not found' });
        }
        const checkpointId = safeDecodeIdParam(checkpointDetailMatch[1], 'checkpoint id');
        const rt = await getRuntime();
        const detail = await rt.getCheckpointDetail(checkpointId);
        if (!detail) {
          return sendJson(response, 404, { error: 'Checkpoint not found', code: 'CHECKPOINT_NOT_FOUND' });
        }
        return sendJson(response, 200, detail);
      }

      if (pathname === '/api/processes' && method === 'GET') {
        const rt = await getRuntime();
        return sendJson(response, 200, { processes: rt.listProcesses() });
      }

      const processInputMatch = /^\/api\/processes\/([^/]+)\/input$/.exec(pathname);
      if (processInputMatch && method === 'POST') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/processes/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(processInputMatch[1], 'process id');
        const body = await readJsonBody(request);
        if (typeof body.text !== 'string') {
          return sendJson(response, 400, { error: 'text must be a string' });
        }
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.sendProcessInput(id, body.text, {
          appendNewline: body.appendNewline !== false,
        }));
      }

      const processKillMatch = /^\/api\/processes\/([^/]+)\/kill$/.exec(pathname);
      if (processKillMatch && method === 'POST') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/processes/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(processKillMatch[1], 'process id');
        const rt = await getRuntime();
        const summary = await rt.killProcess(id);
        if (!summary) {
          return sendJson(response, 404, { error: 'Process not found', code: 'PROCESS_NOT_FOUND' });
        }
        return sendJson(response, 200, { ok: true, process: summary });
      }

      const processStatusMatch = /^\/api\/processes\/([^/]+)$/.exec(pathname);
      if ((processStatusMatch || rawPath.startsWith('/api/processes/')) && method === 'GET') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/processes/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        if (!processStatusMatch) {
          return sendJson(response, 404, { error: 'Not found' });
        }
        const id = safeDecodeIdParam(processStatusMatch[1], 'process id');
        const tailParam = url.searchParams.get('tailBytes');
        const opts = {};
        if (tailParam !== null && tailParam !== '') {
          const parsedTail = Number(tailParam);
          if (!Number.isFinite(parsedTail) || parsedTail < 0) {
            return sendJson(response, 400, { error: 'tailBytes must be a non-negative number' });
          }
          opts.tailBytes = Math.floor(parsedTail);
        }
        const rt = await getRuntime();
        const status = rt.getProcessStatus(id, opts);
        if (!status) {
          return sendJson(response, 404, { error: 'Process not found', code: 'PROCESS_NOT_FOUND' });
        }
        return sendJson(response, 200, status);
      }

      if (pathname === '/api/mcp/servers' && method === 'GET') {
        const rt = await getRuntime();
        return sendJson(response, 200, { servers: await rt.listMcpServers() });
      }

      if (pathname === '/api/mcp/servers' && method === 'POST') {
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        /** @type {Record<string, any>} */
        const payload = {};
        for (const key of ['id', 'name', 'transport', 'command', 'args', 'env', 'url', 'headers', 'enabled']) {
          if (body[key] !== undefined) payload[key] = body[key];
        }
        const serverCfg = await rt.saveMcpServer(payload);
        return sendJson(response, body.id ? 200 : 201, { ok: true, server: serverCfg });
      }

      const mcpConnectMatch = /^\/api\/mcp\/servers\/([^/]+)\/connect$/.exec(pathname);
      if (mcpConnectMatch && method === 'POST') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/mcp/servers/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(mcpConnectMatch[1], 'MCP server id');
        const rt = await getRuntime();
        return sendJson(response, 200, { ok: true, server: await rt.connectMcpServer(id) });
      }

      const mcpDisconnectMatch = /^\/api\/mcp\/servers\/([^/]+)\/disconnect$/.exec(pathname);
      if (mcpDisconnectMatch && method === 'POST') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/mcp/servers/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(mcpDisconnectMatch[1], 'MCP server id');
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.disconnectMcpServer(id));
      }

      if ((rawPath.startsWith('/api/mcp/servers/') || pathname.startsWith('/api/mcp/servers/')) && method === 'DELETE') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/mcp/servers/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const rawId = rawPath.slice('/api/mcp/servers/'.length);
        if (!rawId || rawId.includes('/')) {
          return sendJson(response, 400, { error: 'Invalid MCP server id' });
        }
        const id = safeDecodeIdParam(rawId, 'MCP server id');
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.deleteMcpServer(id));
      }

      // --- Wave-2 Runtime APIs (Search Config, Usage & Model Meta, Fallback, LSP, Automation) ---
      if (pathname === '/api/search/config' && method === 'GET') {
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.getSearchConfigPublic());
      }

      if (pathname === '/api/search/config' && method === 'POST') {
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.updateSearchConfig(body));
      }

      if (pathname === '/api/usage' && method === 'GET') {
        const rt = await getRuntime();
        const daysParam = url.searchParams.get('days');
        const opts = {};
        if (daysParam !== null && daysParam !== '') {
          const parsedDays = Number(daysParam);
          if (!Number.isFinite(parsedDays) || parsedDays < 1) {
            return sendJson(response, 400, { error: 'days must be a positive number' });
          }
          opts.days = Math.floor(parsedDays);
        }
        const sessionId = (url.searchParams.get('sessionId') || '').trim();
        if (sessionId) opts.sessionId = sessionId;
        return sendJson(response, 200, await rt.getUsageSummary(opts));
      }

      if (pathname === '/api/models/meta' && method === 'GET') {
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.listModelMeta());
      }

      if (pathname === '/api/models/meta' && method === 'POST') {
        const body = await readJsonBody(request);
        const model = typeof body.model === 'string' ? body.model.trim() : '';
        if (!model) {
          return sendJson(response, 400, { error: 'model must be a non-empty string' });
        }
        let patch;
        if (body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)) {
          patch = body.patch;
        } else {
          patch = {};
          for (const key of [
            'contextWindowTokens',
            'supportsVision',
            'supportsThinking',
            'inputPricePer1M',
            'outputPricePer1M',
            'cachedPricePer1M',
            'cacheCreationPricePer1M',
          ]) {
            if (body[key] !== undefined) patch[key] = body[key];
          }
        }
        const rt = await getRuntime();
        const modelMeta = await rt.setModelMeta(model, patch);
        return sendJson(response, 200, { ok: true, modelMeta });
      }

      if (pathname === '/api/models/fallback' && method === 'POST') {
        const body = await readJsonBody(request);
        if (!Array.isArray(body.profileIds)) {
          return sendJson(response, 400, { error: 'profileIds must be an array' });
        }
        const rt = await getRuntime();
        const fallbackChain = await rt.setFallbackChain(body.profileIds);
        return sendJson(response, 200, { ok: true, fallbackChain });
      }

      // --- Git Worktree Isolation API ---
      if (pathname === '/api/worktrees' && method === 'GET') {
        const rt = await getRuntime();
        const repoRoot = url.searchParams.get('repoRoot') || undefined;
        const worktrees = await rt.listWorktrees({ repoRoot });
        return sendJson(response, 200, { worktrees });
      }

      if (pathname === '/api/worktrees' && method === 'POST') {
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        const worktree = await rt.createWorktree({
          ...(typeof body.repoRoot === 'string' && body.repoRoot.trim() ? { repoRoot: body.repoRoot.trim() } : {}),
          ...(typeof body.label === 'string' ? { label: body.label } : {}),
          ...(typeof body.baseRef === 'string' && body.baseRef.trim() ? { baseRef: body.baseRef.trim() } : {}),
        });
        return sendJson(response, 201, { ok: true, worktree });
      }

      const worktreeDiffMatch = /^\/api\/worktrees\/([^/]+)\/diff$/.exec(pathname);
      if (worktreeDiffMatch && method === 'GET') {
        if (hasTraversalPattern(rawPath)) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(worktreeDiffMatch[1], 'worktree id');
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.getWorktreeDiff(id));
      }

      const worktreeMergeMatch = /^\/api\/worktrees\/([^/]+)\/merge$/.exec(pathname);
      if (worktreeMergeMatch && method === 'POST') {
        if (hasTraversalPattern(rawPath)) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(worktreeMergeMatch[1], 'worktree id');
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        const result = await rt.mergeWorktree(id, {
          ...(typeof body.message === 'string' ? { message: body.message } : {}),
          deleteAfter: Boolean(body.deleteAfter),
        });
        return sendJson(response, 200, { ok: true, ...result });
      }

      const worktreeActivateMatch = /^\/api\/worktrees\/([^/]+)\/activate$/.exec(pathname);
      if (worktreeActivateMatch && method === 'POST') {
        if (hasTraversalPattern(rawPath)) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(worktreeActivateMatch[1], 'worktree id');
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.activateWorktree(id));
      }

      const worktreeIdMatch = /^\/api\/worktrees\/([^/]+)$/.exec(pathname);
      if (worktreeIdMatch && method === 'DELETE') {
        if (hasTraversalPattern(rawPath)) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(worktreeIdMatch[1], 'worktree id');
        const rt = await getRuntime();
        const result = await rt.discardWorktree(id);
        return sendJson(response, 200, { ok: true, ...result });
      }

      if (pathname === '/api/workbench/repo-map' && method === 'GET') {
        const rt = await getRuntime();
        const maxTokensRaw = url.searchParams.get('maxTokens');
        const maxFilesRaw = url.searchParams.get('maxFiles');
        const result = await rt.getRepoMap({
          subpath: url.searchParams.get('subpath') || '',
          focusQuery: url.searchParams.get('focus') || url.searchParams.get('focusQuery') || '',
          ...(maxTokensRaw !== null && maxTokensRaw !== '' ? { maxTokens: Number(maxTokensRaw) } : {}),
          ...(maxFilesRaw !== null && maxFilesRaw !== '' ? { maxFiles: Number(maxFilesRaw) } : {}),
        });
        return sendJson(response, 200, result);
      }

      if (pathname === '/api/lsp/status' && method === 'GET') {
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.getLspStatus());
      }

      if (pathname === '/api/lsp/query' && method === 'POST') {
        const body = await readJsonBody(request);
        if (typeof body.filePath !== 'string' || !body.filePath.trim()) {
          return sendJson(response, 400, { error: 'filePath must be a non-empty string' });
        }
        if (typeof body.action !== 'string' || !body.action.trim()) {
          return sendJson(response, 400, { error: 'action must be a non-empty string' });
        }
        const rt = await getRuntime();
        const result = await rt.queryLsp({
          ...(typeof body.language === 'string' && body.language.trim() ? { language: body.language } : {}),
          filePath: body.filePath,
          ...(body.line !== undefined ? { line: body.line } : {}),
          ...(body.character !== undefined ? { character: body.character } : {}),
          action: body.action,
        });
        const status = result && result.ok === false && result.code === 'PATH_TRAVERSAL' ? 403 : 200;
        return sendJson(response, status, result);
      }

      if (pathname === '/api/automation' && method === 'GET') {
        const hostname = parseHostHeaderHostname(request.headers.host);
        if (!hostname || !allowedHostnames.has(hostname)) {
          throw new HttpError(403, 'Forbidden host');
        }
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.getAutomationState());
      }

      if (pathname === '/api/automation/hooks' && method === 'POST') {
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        const hook = await rt.saveHook(body);
        return sendJson(response, body.id ? 200 : 201, { ok: true, hook });
      }

      if ((rawPath.startsWith('/api/automation/hooks/') || pathname.startsWith('/api/automation/hooks/')) && method === 'DELETE') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/automation/hooks/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const rawId = rawPath.slice('/api/automation/hooks/'.length);
        if (!rawId || rawId.includes('/')) {
          return sendJson(response, 400, { error: 'Invalid hook id' });
        }
        const id = safeDecodeIdParam(rawId, 'hook id');
        const rt = await getRuntime();
        const deleted = await rt.deleteHook(id);
        if (!deleted) {
          return sendJson(response, 404, { error: 'Hook not found' });
        }
        return sendJson(response, 200, { ok: true, deleted: true, id });
      }

      if (pathname === '/api/automation/tasks' && method === 'POST') {
        const body = await readJsonBody(request);
        const rt = await getRuntime();
        const task = await rt.saveTask(body);
        return sendJson(response, body.id ? 200 : 201, { ok: true, task });
      }

      const runTaskMatch = /^\/api\/automation\/tasks\/([^/]+)\/run$/.exec(pathname);
      if (runTaskMatch && method === 'POST') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/automation/tasks/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const id = safeDecodeIdParam(runTaskMatch[1], 'task id');
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.runTaskNow(id));
      }

      if ((rawPath.startsWith('/api/automation/tasks/') || pathname.startsWith('/api/automation/tasks/')) && method === 'DELETE') {
        if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/automation/tasks/')) {
          return sendJson(response, 403, { error: 'Forbidden' });
        }
        const rawId = rawPath.slice('/api/automation/tasks/'.length);
        if (!rawId || rawId.includes('/')) {
          return sendJson(response, 400, { error: 'Invalid task id' });
        }
        const id = safeDecodeIdParam(rawId, 'task id');
        const rt = await getRuntime();
        const deleted = await rt.deleteTask(id);
        if (!deleted) {
          return sendJson(response, 404, { error: 'Task not found' });
        }
        return sendJson(response, 200, { ok: true, deleted: true, id });
      }

      // --- CDP Browser Control API ---
      if (pathname === '/api/cdp/status' && method === 'GET') {
        const hostname = parseHostHeaderHostname(request.headers.host);
        if (!hostname || !allowedHostnames.has(hostname)) {
          throw new HttpError(403, 'Forbidden host');
        }
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.getCdpState());
      }

      if (pathname === '/api/cdp/config' && method === 'POST') {
        const body = await readJsonBody(request);
        /** @type {Record<string, any>} */
        const patch = {};
        if (body.endpoint !== undefined) patch.endpoint = body.endpoint;
        if (body.allowInChat !== undefined) patch.allowInChat = body.allowInChat;
        if (body.allowNonLoopback !== undefined) patch.allowNonLoopback = body.allowNonLoopback;
        const rt = await getRuntime();
        return sendJson(response, 200, await rt.updateCdpConfig(patch));
      }

      if (pathname === '/api/cdp/connect' && method === 'POST') {
        const body = await readJsonBody(request);
        if (body.endpoint !== undefined && body.endpoint !== null && typeof body.endpoint !== 'string') {
          return sendJson(response, 400, { error: 'endpoint must be a string' });
        }
        const endpoint = typeof body.endpoint === 'string' && body.endpoint.trim()
          ? body.endpoint.trim()
          : undefined;
        const rt = await getRuntime();
        const result = await rt.connectCdp(endpoint);
        return sendJson(response, 200, result && typeof result === 'object' ? { ok: true, ...result } : { ok: true });
      }

      if (pathname === '/api/cdp/disconnect' && method === 'POST') {
        const rt = await getRuntime();
        const result = await rt.disconnectCdp();
        return sendJson(response, 200, result && typeof result === 'object' ? { ok: true, ...result } : { ok: true });
      }

      if (pathname === '/api/cdp/tabs/select' && method === 'POST') {
        const body = await readJsonBody(request);
        const rawTabIndex = body.tabIndex;
        const validTabIndex =
          (typeof rawTabIndex === 'number' && Number.isInteger(rawTabIndex) && rawTabIndex >= 0) ||
          (typeof rawTabIndex === 'string' && /^\d+$/.test(rawTabIndex.trim()));
        if (!validTabIndex) {
          return sendJson(response, 400, { error: 'tabIndex must be a non-negative integer' });
        }
        const rt = await getRuntime();
        const result = await rt.selectCdpTab(Number(rawTabIndex));
        return sendJson(response, 200, result && typeof result === 'object' ? { ok: true, ...result } : { ok: true });
      }

      // --- CS2 Demo Studio API ---
      if (rawPath.startsWith('/api/cs-demo') || pathname.startsWith('/api/cs-demo')) {
        const rt = await getRuntime();
        const handled = await getCsDemoRouter(rt).handleRequest(request, response, url, {
          readJsonBody,
          sendJson,
        });
        if (handled) return;
      }

      // --- Hardened Static Assets ---
      if ((upperMethod === 'GET' || upperMethod === 'HEAD') && !pathname.startsWith('/api/')) {
        return await serveStaticAsset(request, response, rawPath, resolvedPublicDir, sendJson);
      }

      return sendJson(response, 404, { error: 'Not found' });
    } catch (error) {
      if (error instanceof HttpError) {
        return sendJson(response, error.status, { error: redactSecrets(error.message) });
      }
      if (typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600) {
        return sendJson(response, error.statusCode, {
          error: redactSecrets(error.message || 'Request failed'),
          ...(error.code ? { code: error.code } : {}),
        });
      }
      console.error('[server] Request error:', redactSecrets(error?.stack || error?.message || String(error)));
      return sendJson(response, 500, { error: redactSecrets(error?.message || 'Internal server error') });
    }
  });

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;

    const closeRuntimePromise = (async () => {
      const rt = activeRuntime || (runtimeInitPromise ? await runtimeInitPromise.catch(() => null) : null);
      if (rt && typeof rt.close === 'function') {
        await rt.close();
      }
    })();

    if (csDemoRouter && typeof csDemoRouter.close === 'function') {
      csDemoRouter.close();
    }

    const closeServerPromise = new Promise((res, rej) => {
      if (!server.listening) return res();
      server.close((err) => {
        if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') return rej(err);
        res();
      });
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });

    const [runtimeResult, serverResult] = await Promise.allSettled([
      closeRuntimePromise,
      closeServerPromise,
    ]);
    if (serverResult.status === 'rejected') throw serverResult.reason;
    if (runtimeResult.status === 'rejected') throw runtimeResult.reason;
  }

  return { server, runtime: activeRuntime, getRuntime, close };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const entry = resolve(process.argv[1]);
  const current = resolve(fileURLToPath(import.meta.url));
  if (process.platform === 'win32') {
    return entry.toLowerCase() === current.toLowerCase();
  }
  return entry === current;
}

if (isMainModule()) {
  const cfg = loadConfig();
  const runtime = createAgentRuntime({ config: cfg });
  await runtime.init();
  runtime.automationManager?.startScheduler?.();
  const { server, close } = createAppServer({ runtime, config: cfg });
  const port = Number(cfg.port) || 3000;
  const host = cfg.host || process.env.HOST || '127.0.0.1';

  server.listen(port, host, () => {
    const status = runtime.getStatus();
    const displayHost = host === '127.0.0.1' ? 'localhost' : host;
    console.log(
      `Agent UI: http://${displayHost}:${port} (host=${host}, store=${status.sessionStore}, tools=${status.toolCount})`
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down...`);
    const forceTimer = setTimeout(() => process.exit(1), 5000);
    forceTimer.unref();
    try {
      await close();
      process.exit(0);
    } catch (error) {
      console.error('[server] Shutdown error:', error);
      process.exit(1);
    }
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}
