// Layer 3 Route Module: Dual-Model Chat Arena SSE Streaming, Leaderboard & Winner Selection API.
// Zero external dependencies.
import { redactSecrets } from '../runtime/redaction-trace.js';

const HEARTBEAT_INTERVAL_MS = 15_000;

/**
 * Send structured JSON error responses while redacting secrets.
 *
 * @param {import('node:http').ServerResponse} response
 * @param {(res: any, status: number, data: any) => void} sendJson
 * @param {any} error
 */
function sendArenaError(response, sendJson, error) {
  const statusCode =
    typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
      ? error.statusCode
      : (typeof error?.status === 'number' && error.status >= 400 && error.status < 600
        ? error.status
        : 500);

  const payload = {
    error: redactSecrets(error?.message || 'Arena request failed'),
    ...(typeof error?.code === 'string' && error.code ? { code: error.code } : {})
  };
  sendJson(response, statusCode, payload);
}

/**
 * Decode an `:id` path parameter via `safeDecodeIdParam` when provided.
 *
 * @param {string} rawId
 * @param {(raw: string, label?: string) => string} [safeDecodeIdParam]
 * @returns {string}
 */
function decodeArenaId(rawId, safeDecodeIdParam) {
  return typeof safeDecodeIdParam === 'function'
    ? safeDecodeIdParam(rawId, 'arena run id')
    : decodeURIComponent(rawId);
}

/**
 * Handle `/api/arena*` routes. Returns `true` if handled, `false` otherwise.
 *
 * Routes:
 * - `GET  /api/arena/leaderboard` -> `200` leaderboard payload
 * - `GET  /api/arena/runs`        -> `200 { runs }`
 * - `POST /api/arena/stream`      -> `200` SSE stream (`text/event-stream`)
 * - `POST /api/arena/:id/pick`    -> `200` winner pick result
 * - `POST /api/arena/:id/abort`   -> `200` abort result
 *
 * @param {Object} ctx
 * @param {import('node:http').IncomingMessage} ctx.request
 * @param {import('node:http').ServerResponse} ctx.response
 * @param {string} ctx.pathname
 * @param {string} ctx.rawPath
 * @param {string} ctx.method
 * @param {() => Promise<any>} ctx.getRuntime
 * @param {(req: any, maxBytes?: number) => Promise<Record<string, any>>} ctx.readJsonBody
 * @param {(res: any, status: number, data: any) => void} ctx.sendJson
 * @param {(res: any, event: any) => void} ctx.sendEvent
 * @param {(rawPath: string) => boolean} ctx.hasTraversalPattern
 * @param {(raw: string, label?: string) => string} ctx.safeDecodeIdParam
 * @returns {Promise<boolean>}
 */
export async function handleArenaRoutes({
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
  safeDecodeIdParam
}) {
  const isArenaPath =
    pathname === '/api/arena' ||
    pathname.startsWith('/api/arena/') ||
    rawPath === '/api/arena' ||
    rawPath.startsWith('/api/arena/');

  if (!isArenaPath) {
    return false;
  }

  const upperMethod = String(method || 'GET').toUpperCase();

  try {
    // --- Leaderboard ---
    if (pathname === '/api/arena/leaderboard' && upperMethod === 'GET') {
      const rt = await getRuntime();
      const leaderboard = await rt.getArenaLeaderboard();
      sendJson(response, 200, leaderboard);
      return true;
    }

    // --- List arena runs ---
    if (pathname === '/api/arena/runs' && upperMethod === 'GET') {
      const rt = await getRuntime();
      const runs = await rt.listArenaRuns();
      sendJson(response, 200, { runs });
      return true;
    }

    // --- Stream dual-model arena comparison ---
    if (pathname === '/api/arena/stream' && upperMethod === 'POST') {
      const body = await readJsonBody(request);
      const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) {
        sendJson(response, 400, { error: 'prompt must be a non-empty string', code: 'INVALID_PROMPT' });
        return true;
      }

      const rt = await getRuntime();

      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff'
      });
      response.flushHeaders?.();

      const controller = new AbortController();
      const onClose = () => {
        if (!response.writableEnded && !controller.signal.aborted) {
          controller.abort();
        }
      };
      request.on('close', onClose);

      const heartbeat = setInterval(() => {
        if (!response.writableEnded && !response.destroyed) {
          response.write(': ping\n\n');
        }
      }, HEARTBEAT_INTERVAL_MS);
      heartbeat.unref?.();

      try {
        await rt.streamChatArena({
          sessionId: body.sessionId,
          prompt,
          slotA: body.slotA,
          slotB: body.slotB,
          blindMode: Boolean(body.blindMode),
          signal: controller.signal,
          onEvent: (ev) => sendEvent(response, ev)
        });
      } catch (err) {
        if (!response.headersSent) {
          sendArenaError(response, sendJson, err);
        } else if (!response.writableEnded && !response.destroyed) {
          sendEvent(response, {
            type: 'arena_error',
            message: redactSecrets(err?.message || 'Arena stream failed')
          });
        }
      } finally {
        clearInterval(heartbeat);
        request.off('close', onClose);
        if (response.headersSent && !response.writableEnded) {
          response.end();
        }
      }
      return true;
    }

    // Reject path traversal on any parameterized `/api/arena/:id*` route.
    if (typeof hasTraversalPattern === 'function' && hasTraversalPattern(rawPath)) {
      sendJson(response, 403, { error: 'Forbidden', code: 'FORBIDDEN_PATH' });
      return true;
    }

    // --- Pick arena winner ---
    const pickMatch = /^\/api\/arena\/([^/]+)\/pick$/.exec(pathname);
    if (pickMatch && upperMethod === 'POST') {
      const id = decodeArenaId(pickMatch[1], safeDecodeIdParam);
      const body = await readJsonBody(request);
      const rt = await getRuntime();
      const result = await rt.pickArenaWinner(id, {
        winner: body.winner,
        commit: body.commit !== false
      });
      sendJson(response, 200, result);
      return true;
    }

    // --- Abort arena run ---
    const abortMatch = /^\/api\/arena\/([^/]+)\/abort$/.exec(pathname);
    if (abortMatch && upperMethod === 'POST') {
      const id = decodeArenaId(abortMatch[1], safeDecodeIdParam);
      const rt = await getRuntime();
      const result = await rt.abortChatArena(id);
      sendJson(response, 200, result);
      return true;
    }

    return false;
  } catch (error) {
    if (!response.headersSent) {
      sendArenaError(response, sendJson, error);
    } else if (!response.writableEnded && !response.destroyed) {
      sendEvent(response, {
        type: 'arena_error',
        message: redactSecrets(error?.message || 'Arena request failed')
      });
      response.end();
    }
    return true;
  }
}
