// Layer 3 Route Module: Best-of-N Parallel Candidate Comparison & Merge API.
// Zero external dependencies.
import { redactSecrets } from '../runtime/redaction-trace.js';
import { validateBestOfNId } from '../runtime/best-of-n.js';

/**
 * Resolve the Best-of-N manager from an AgentRuntime instance.
 * Supports `rt.bestOfNManager` (preferred) or `rt.bestOfN`.
 *
 * @param {any} rt
 */
function resolveBestOfNManager(rt) {
  const mgr = rt?.bestOfNManager || rt?.bestOfN || null;
  if (!mgr || typeof mgr.startRun !== 'function') {
    const err = /** @type {Error & { statusCode?: number, code?: string }} */ (
      new Error('Best-of-N engine is not initialized on this runtime.')
    );
    err.statusCode = 503;
    err.code = 'BEST_OF_N_UNAVAILABLE';
    throw err;
  }
  return mgr;
}

/**
 * Send structured error responses (preserving conflict / dirty file details while redacting secrets).
 *
 * @param {import('node:http').ServerResponse} response
 * @param {(res: any, status: number, data: any) => void} sendJson
 * @param {any} error
 */
function sendBestOfNError(response, sendJson, error) {
  const statusCode =
    typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
      ? error.statusCode
      : (typeof error?.status === 'number' && error.status >= 400 && error.status < 600
        ? error.status
        : 500);

  const payload = {
    error: redactSecrets(error?.message || 'Best-of-N request failed'),
    ...(typeof error?.code === 'string' && error.code ? { code: error.code } : {}),
    ...(Array.isArray(error?.conflicts) ? { conflicts: error.conflicts } : {}),
    ...(Array.isArray(error?.dirtyFiles) ? { dirtyFiles: error.dirtyFiles } : {})
  };
  sendJson(response, statusCode, payload);
}

/**
 * Handle `/api/best-of-n*` routes. Returns `true` if handled, `false` otherwise.
 *
 * Routes:
 * - `GET  /api/best-of-n`             -> `200 { runs }`
 * - `POST /api/best-of-n`             -> `202 { run }`
 * - `GET  /api/best-of-n/:id`         -> `200 { run }` | `404`
 * - `POST /api/best-of-n/:id/pick`    -> `200 { ok, run, mergeResult, discarded, warnings? }`
 * - `POST /api/best-of-n/:id/discard` -> `200 { ok, run, discarded, warnings? }`
 * - `POST /api/best-of-n/:id/abort`   -> `200 { ok, run }`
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
 * @param {(rawPath: string) => boolean} ctx.hasTraversalPattern
 * @param {(raw: string, label?: string) => string} ctx.safeDecodeIdParam
 * @returns {Promise<boolean>}
 */
export async function handleBestOfNRoutes({
  request,
  response,
  pathname,
  rawPath,
  method,
  getRuntime,
  readJsonBody,
  sendJson,
  hasTraversalPattern,
  safeDecodeIdParam
}) {
  const isBestOfNPath =
    pathname === '/api/best-of-n' ||
    pathname.startsWith('/api/best-of-n/') ||
    rawPath === '/api/best-of-n' ||
    rawPath.startsWith('/api/best-of-n/');

  if (!isBestOfNPath) {
    return false;
  }

  const upperMethod = String(method || 'GET').toUpperCase();

  try {
    // --- List runs ---
    if (pathname === '/api/best-of-n' && upperMethod === 'GET') {
      const rt = await getRuntime();
      const mgr = resolveBestOfNManager(rt);
      sendJson(response, 200, { runs: mgr.listRuns() });
      return true;
    }

    // --- Start parallel Best-of-N run ---
    if (pathname === '/api/best-of-n' && upperMethod === 'POST') {
      const body = await readJsonBody(request);
      const task = typeof body.task === 'string' ? body.task.trim() : '';
      if (!task) {
        sendJson(response, 400, { error: 'task must be a non-empty string', code: 'INVALID_TASK' });
        return true;
      }

      if (body.candidates !== undefined && body.candidates !== null) {
        if (!Array.isArray(body.candidates) || body.candidates.length < 2 || body.candidates.length > 4) {
          sendJson(response, 400, {
            error: 'candidates must be an array of 2 to 4 entries',
            code: 'INVALID_CANDIDATES'
          });
          return true;
        }
      } else if (body.count !== undefined && body.count !== null && body.count !== '') {
        const countNum = Number(body.count);
        if (!Number.isInteger(countNum) || countNum < 2 || countNum > 4) {
          sendJson(response, 400, {
            error: 'count must be an integer between 2 and 4',
            code: 'INVALID_CANDIDATE_COUNT'
          });
          return true;
        }
      }

      const rt = await getRuntime();
      const mgr = resolveBestOfNManager(rt);
      const run = await mgr.startRun({
        task,
        ...(body.candidates !== undefined ? { candidates: body.candidates } : {}),
        ...(body.count !== undefined ? { count: body.count } : {}),
        ...(body.maxRounds !== undefined ? { maxRounds: body.maxRounds } : {}),
        ...(typeof body.repoRoot === 'string' && body.repoRoot.trim()
          ? { repoRoot: body.repoRoot.trim() }
          : {})
      });
      sendJson(response, 202, { run });
      return true;
    }

    // Reject path traversal on any parameterized `/api/best-of-n/:id*` route.
    if (typeof hasTraversalPattern === 'function' && hasTraversalPattern(rawPath)) {
      sendJson(response, 403, { error: 'Forbidden', code: 'FORBIDDEN_PATH' });
      return true;
    }

    // --- Pick winner ---
    const pickMatch = /^\/api\/best-of-n\/([^/]+)\/pick$/.exec(pathname);
    if (pickMatch && upperMethod === 'POST') {
      const rawId = typeof safeDecodeIdParam === 'function'
        ? safeDecodeIdParam(pickMatch[1], 'best-of-n run id')
        : pickMatch[1];
      const runId = validateBestOfNId(rawId, 'INVALID_RUN_ID', 'best-of-n run id');
      const body = await readJsonBody(request);
      if (typeof body.candidateId !== 'string' || !body.candidateId.trim()) {
        sendJson(response, 400, {
          error: 'candidateId is required',
          code: 'INVALID_CANDIDATE_ID'
        });
        return true;
      }
      const candidateId = validateBestOfNId(
        body.candidateId.trim(),
        'INVALID_CANDIDATE_ID',
        'candidate id'
      );
      if (body.message !== undefined && body.message !== null && typeof body.message !== 'string') {
        sendJson(response, 400, {
          error: 'message must be a string',
          code: 'INVALID_COMMIT_MESSAGE'
        });
        return true;
      }
      const discardOthers = body.discardOthers === undefined ? true : Boolean(body.discardOthers);

      const rt = await getRuntime();
      const mgr = resolveBestOfNManager(rt);
      const result = await mgr.pickWinner(runId, candidateId, {
        ...(typeof body.message === 'string' ? { message: body.message } : {}),
        discardOthers
      });
      sendJson(response, 200, result);
      return true;
    }

    // --- Discard run ---
    const discardMatch = /^\/api\/best-of-n\/([^/]+)\/discard$/.exec(pathname);
    if (discardMatch && upperMethod === 'POST') {
      const rawId = typeof safeDecodeIdParam === 'function'
        ? safeDecodeIdParam(discardMatch[1], 'best-of-n run id')
        : discardMatch[1];
      const runId = validateBestOfNId(rawId, 'INVALID_RUN_ID', 'best-of-n run id');

      const rt = await getRuntime();
      const mgr = resolveBestOfNManager(rt);
      const result = await mgr.discardRun(runId);
      sendJson(response, 200, result);
      return true;
    }

    // --- Abort run ---
    const abortMatch = /^\/api\/best-of-n\/([^/]+)\/abort$/.exec(pathname);
    if (abortMatch && upperMethod === 'POST') {
      const rawId = typeof safeDecodeIdParam === 'function'
        ? safeDecodeIdParam(abortMatch[1], 'best-of-n run id')
        : abortMatch[1];
      const runId = validateBestOfNId(rawId, 'INVALID_RUN_ID', 'best-of-n run id');

      const rt = await getRuntime();
      const mgr = resolveBestOfNManager(rt);
      const result = await mgr.abortRun(runId);
      sendJson(response, 200, result);
      return true;
    }

    // --- Get single run ---
    const getMatch = /^\/api\/best-of-n\/([^/]+)$/.exec(pathname);
    if (getMatch && upperMethod === 'GET') {
      const rawId = typeof safeDecodeIdParam === 'function'
        ? safeDecodeIdParam(getMatch[1], 'best-of-n run id')
        : getMatch[1];
      const runId = validateBestOfNId(rawId, 'INVALID_RUN_ID', 'best-of-n run id');

      const rt = await getRuntime();
      const mgr = resolveBestOfNManager(rt);
      const run = mgr.getRun(runId);
      if (!run) {
        sendJson(response, 404, { error: 'Best-of-N run not found', code: 'RUN_NOT_FOUND' });
        return true;
      }
      sendJson(response, 200, { run });
      return true;
    }

    return false;
  } catch (error) {
    sendBestOfNError(response, sendJson, error);
    return true;
  }
}
