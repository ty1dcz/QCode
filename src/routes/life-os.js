// Layer 3 Route Module: Life OS APIs (Knowledge Studio, Life Hub, Roundtable Council SSE,
// Interactive Mind Maps, and Personal Ledger).
// Zero external dependencies.
import { redactSecrets } from '../runtime/redaction-trace.js';
import { hasTraversalPattern as defaultHasTraversalPattern } from './static-assets.js';

const HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_LEDGER_LIMIT = 1000;

/**
 * Return true if `path` belongs to any Life OS API prefix.
 *
 * @param {string} path
 * @returns {boolean}
 */
function isLifeOsPath(path) {
  if (typeof path !== 'string' || !path) return false;
  return (
    path === '/api/kb' || path.startsWith('/api/kb/') ||
    path === '/api/life' || path.startsWith('/api/life/') ||
    path === '/api/roundtable' || path.startsWith('/api/roundtable/') ||
    path === '/api/mindmaps' || path.startsWith('/api/mindmaps/') ||
    path === '/api/ledger' || path.startsWith('/api/ledger/')
  );
}

/**
 * Send structured JSON error responses while redacting secrets.
 *
 * @param {import('node:http').ServerResponse} response
 * @param {(res: any, status: number, data: any) => void} sendJson
 * @param {any} error
 */
function sendLifeOsError(response, sendJson, error) {
  const statusCode =
    typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
      ? error.statusCode
      : (typeof error?.status === 'number' && error.status >= 400 && error.status < 600
        ? error.status
        : 500);

  const payload = {
    error: redactSecrets(error?.message || 'Life OS request failed'),
    ...(typeof error?.code === 'string' && error.code ? { code: error.code } : {})
  };
  sendJson(response, statusCode, payload);
}

/**
 * Decode an `:id` path parameter via `safeDecodeIdParam` when provided,
 * falling back to strict decoding that rejects malformed encoding, null bytes, and blank IDs.
 *
 * @param {string} rawId
 * @param {string} label
 * @param {(raw: string, label?: string) => string} [safeDecodeIdParam]
 * @returns {string}
 */
function decodeLifeOsId(rawId, label, safeDecodeIdParam) {
  if (typeof safeDecodeIdParam === 'function') {
    return safeDecodeIdParam(rawId, label);
  }
  let decoded;
  try {
    decoded = decodeURIComponent(rawId);
  } catch {
    const err = /** @type {Error & { statusCode?: number, code?: string }} */ (
      new Error(`Malformed URL encoding in ${label}`)
    );
    err.statusCode = 400;
    err.code = 'INVALID_PARAM';
    throw err;
  }
  if (!decoded.trim() || decoded.includes('\0')) {
    const err = /** @type {Error & { statusCode?: number, code?: string }} */ (
      new Error(`Invalid ${label}`)
    );
    err.statusCode = 400;
    err.code = 'INVALID_PARAM';
    throw err;
  }
  return decoded;
}

/**
 * Send a consistent delete response: 404 when not deleted, 200 otherwise.
 *
 * @param {import('node:http').ServerResponse} response
 * @param {(res: any, status: number, data: any) => void} sendJson
 * @param {any} result
 * @param {string} id
 * @param {string} notFoundMessage
 * @param {string} notFoundCode
 */
function sendDeleteResult(response, sendJson, result, id, notFoundMessage, notFoundCode) {
  const deleted = typeof result === 'object' && result !== null
    ? Boolean(result.deleted)
    : Boolean(result);
  if (!deleted) {
    sendJson(response, 404, {
      ok: false,
      deleted: false,
      error: notFoundMessage,
      code: notFoundCode,
      id
    });
    return;
  }
  sendJson(response, 200, typeof result === 'object' && result !== null ? result : { deleted: true, id });
}

/**
 * Handle Life OS HTTP routes across 5 feature groups.
 * Returns `true` if handled, `false` otherwise.
 *
 * Routes:
 * 1. Knowledge Studio (`/api/kb/*`):
 *    - `GET    /api/kb/notes`            -> `200 { notes }`
 *    - `POST   /api/kb/notes`            -> `200 { note }`
 *    - `DELETE /api/kb/notes/:id`        -> `200` | `404`
 *    - `GET    /api/kb/graph`            -> `200`
 *    - `GET    /api/kb/cards`            -> `200 { cards, stats }`
 *    - `POST   /api/kb/cards`            -> `200 { card, stats }`
 *    - `POST   /api/kb/cards/:id/review` -> `200`
 *    - `DELETE /api/kb/cards/:id`        -> `200` | `404`
 *
 * 2. Life Hub (`/api/life/*`):
 *    - `GET    /api/life/dashboard`         -> `200`
 *    - `POST   /api/life/habits`            -> `200 { habit }`
 *    - `POST   /api/life/habits/:id/toggle` -> `200`
 *    - `DELETE /api/life/habits/:id`        -> `200` | `404`
 *    - `POST   /api/life/focus`             -> `200`
 *    - `POST   /api/life/captures`          -> `200 { capture }`
 *    - `DELETE /api/life/captures/:id`      -> `200` | `404`
 *
 * 3. Roundtable Council (`/api/roundtable/*`):
 *    - `GET    /api/roundtable/presets`   -> `200 { presets }`
 *    - `GET    /api/roundtable/runs`      -> `200 { runs }`
 *    - `GET    /api/roundtable/runs/:id`  -> `200 { run }` | `404`
 *    - `DELETE /api/roundtable/runs/:id`  -> `200` | `404`
 *    - `POST   /api/roundtable/stream`    -> `200` SSE stream (`text/event-stream`)
 *    - `POST   /api/roundtable/:id/abort` -> `200`
 *
 * 4. Mind Maps (`/api/mindmaps*`):
 *    - `GET    /api/mindmaps`     -> `200 { maps }`
 *    - `POST   /api/mindmaps`     -> `200 { map }`
 *    - `GET    /api/mindmaps/:id` -> `200 { map }` | `404`
 *    - `DELETE /api/mindmaps/:id` -> `200` | `404`
 *
 * 5. Personal Ledger (`/api/ledger/*`):
 *    - `GET    /api/ledger/entries`     -> `200 { entries, categories }`
 *    - `POST   /api/ledger/entries`     -> `200 { entry, summary }`
 *    - `DELETE /api/ledger/entries/:id` -> `200` | `404`
 *    - `GET    /api/ledger/summary`     -> `200`
 *    - `POST   /api/ledger/budget`      -> `200`
 *    - `GET    /api/ledger/export.csv`  -> `200` CSV download (`text/csv; charset=utf-8`)
 *
 * @param {Object} ctx
 * @param {import('node:http').IncomingMessage} ctx.request
 * @param {import('node:http').ServerResponse} ctx.response
 * @param {URL} [ctx.url]
 * @param {string} ctx.pathname
 * @param {string} ctx.rawPath
 * @param {string} ctx.method
 * @param {() => Promise<any>} ctx.getRuntime
 * @param {(req: any, maxBytes?: number) => Promise<Record<string, any>>} ctx.readJsonBody
 * @param {(res: any, status: number, data: any) => void} ctx.sendJson
 * @param {(res: any, event: any) => void} ctx.sendEvent
 * @param {(rawPath: string) => boolean} [ctx.hasTraversalPattern]
 * @param {(raw: string, label?: string) => string} [ctx.safeDecodeIdParam]
 * @returns {Promise<boolean>}
 */
export async function handleLifeOsRoutes({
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
  safeDecodeIdParam
}) {
  const resolvedUrl = url || new URL(request?.url || pathname || '/', 'http://localhost');
  const resolvedPathname = pathname ?? resolvedUrl.pathname;
  const resolvedRawPath = rawPath ?? resolvedPathname;

  if (!isLifeOsPath(resolvedPathname) && !isLifeOsPath(resolvedRawPath)) {
    return false;
  }

  const checkTraversal = typeof hasTraversalPattern === 'function'
    ? hasTraversalPattern
    : defaultHasTraversalPattern;

  if (checkTraversal(resolvedRawPath)) {
    sendJson(response, 403, { error: 'Forbidden', code: 'FORBIDDEN_PATH' });
    return true;
  }

  const upperMethod = String(method || request?.method || 'GET').toUpperCase();

  try {
    // =========================================================================
    // 1. Knowledge Studio (/api/kb/*)
    // =========================================================================
    if (resolvedPathname === '/api/kb/notes' && upperMethod === 'GET') {
      const query = (resolvedUrl.searchParams.get('q') || '').trim().slice(0, 200) || undefined;
      const tag = (resolvedUrl.searchParams.get('tag') || '').trim().slice(0, 100) || undefined;
      const rt = await getRuntime();
      const result = await rt.listKbNotes({ query, tag });
      const notes = Array.isArray(result)
        ? result
        : (result && Array.isArray(result.notes) ? result.notes : result);
      sendJson(response, 200, { notes });
      return true;
    }

    if (resolvedPathname === '/api/kb/notes' && upperMethod === 'POST') {
      const body = await readJsonBody(request);
      const rt = await getRuntime();
      const saved = await rt.saveKbNote(body);
      const note = saved && typeof saved === 'object' && 'note' in saved && !('id' in saved)
        ? saved.note
        : saved;
      sendJson(response, 200, { note });
      return true;
    }

    const deleteKbNoteMatch = /^\/api\/kb\/notes\/([^/]+)$/.exec(resolvedPathname);
    if (deleteKbNoteMatch && upperMethod === 'DELETE') {
      const id = decodeLifeOsId(deleteKbNoteMatch[1], 'kb note id', safeDecodeIdParam);
      const rt = await getRuntime();
      const result = await rt.deleteKbNote(id);
      sendDeleteResult(response, sendJson, result, id, 'Knowledge note not found', 'KB_NOTE_NOT_FOUND');
      return true;
    }

    if (resolvedPathname === '/api/kb/graph' && upperMethod === 'GET') {
      const rt = await getRuntime();
      const graph = await rt.getKbGraph();
      sendJson(response, 200, graph);
      return true;
    }

    if (resolvedPathname === '/api/kb/cards' && upperMethod === 'GET') {
      const deck = (resolvedUrl.searchParams.get('deck') || '').trim().slice(0, 100) || undefined;
      const rawDueOnly = (resolvedUrl.searchParams.get('dueOnly') || '').trim().toLowerCase();
      const dueOnly = rawDueOnly === '1' || rawDueOnly === 'true';
      const rt = await getRuntime();
      const data = await rt.listKbCards({ deck, dueOnly });
      sendJson(response, 200, Array.isArray(data) ? { cards: data, stats: null } : data);
      return true;
    }

    if (resolvedPathname === '/api/kb/cards' && upperMethod === 'POST') {
      const body = await readJsonBody(request);
      const rt = await getRuntime();
      const result = await rt.saveKbCard(body);
      sendJson(
        response,
        200,
        result && typeof result === 'object' && 'card' in result ? result : { card: result }
      );
      return true;
    }

    const reviewKbCardMatch = /^\/api\/kb\/cards\/([^/]+)\/review$/.exec(resolvedPathname);
    if (reviewKbCardMatch && upperMethod === 'POST') {
      const id = decodeLifeOsId(reviewKbCardMatch[1], 'kb card id', safeDecodeIdParam);
      const body = await readJsonBody(request);
      const rt = await getRuntime();
      const result = await rt.reviewKbCard(id, body.quality);
      sendJson(response, 200, result);
      return true;
    }

    const deleteKbCardMatch = /^\/api\/kb\/cards\/([^/]+)$/.exec(resolvedPathname);
    if (deleteKbCardMatch && upperMethod === 'DELETE') {
      const id = decodeLifeOsId(deleteKbCardMatch[1], 'kb card id', safeDecodeIdParam);
      const rt = await getRuntime();
      const result = await rt.deleteKbCard(id);
      sendDeleteResult(response, sendJson, result, id, 'Flashcard not found', 'KB_CARD_NOT_FOUND');
      return true;
    }

    // =========================================================================
    // 2. Life Hub (/api/life/*)
    // =========================================================================
    if (resolvedPathname === '/api/life/dashboard' && upperMethod === 'GET') {
      const rt = await getRuntime();
      const dashboard = await rt.getLifeDashboard();
      sendJson(response, 200, dashboard);
      return true;
    }

    if (resolvedPathname === '/api/life/habits' && upperMethod === 'POST') {
      const body = await readJsonBody(request);
      const rt = await getRuntime();
      const saved = await rt.saveLifeHabit(body);
      const habit = saved && typeof saved === 'object' && 'habit' in saved && !('id' in saved)
        ? saved.habit
        : saved;
      sendJson(response, 200, { habit });
      return true;
    }

    const toggleHabitMatch = /^\/api\/life\/habits\/([^/]+)\/toggle$/.exec(resolvedPathname);
    if (toggleHabitMatch && upperMethod === 'POST') {
      const id = decodeLifeOsId(toggleHabitMatch[1], 'habit id', safeDecodeIdParam);
      const body = await readJsonBody(request);
      const rt = await getRuntime();
      const result = await rt.toggleLifeHabit(id, body?.dayIso);
      sendJson(response, 200, result);
      return true;
    }

    const deleteHabitMatch = /^\/api\/life\/habits\/([^/]+)$/.exec(resolvedPathname);
    if (deleteHabitMatch && upperMethod === 'DELETE') {
      const id = decodeLifeOsId(deleteHabitMatch[1], 'habit id', safeDecodeIdParam);
      const rt = await getRuntime();
      const result = await rt.deleteLifeHabit(id);
      sendDeleteResult(response, sendJson, result, id, 'Habit not found', 'LIFE_HABIT_NOT_FOUND');
      return true;
    }

    if (resolvedPathname === '/api/life/focus' && upperMethod === 'POST') {
      const body = await readJsonBody(request);
      const rt = await getRuntime();
      const result = await rt.logLifeFocusSession(body);
      sendJson(response, 200, result);
      return true;
    }

    if (resolvedPathname === '/api/life/captures' && upperMethod === 'POST') {
      const body = await readJsonBody(request);
      const rt = await getRuntime();
      const saved = await rt.saveLifeCapture(body);
      const capture = saved && typeof saved === 'object' && 'capture' in saved && !('id' in saved)
        ? saved.capture
        : saved;
      sendJson(response, 200, { capture });
      return true;
    }

    const deleteCaptureMatch = /^\/api\/life\/captures\/([^/]+)$/.exec(resolvedPathname);
    if (deleteCaptureMatch && upperMethod === 'DELETE') {
      const id = decodeLifeOsId(deleteCaptureMatch[1], 'capture id', safeDecodeIdParam);
      const rt = await getRuntime();
      const result = await rt.deleteLifeCapture(id);
      sendDeleteResult(response, sendJson, result, id, 'Capture not found', 'LIFE_CAPTURE_NOT_FOUND');
      return true;
    }

    // =========================================================================
    // 3. Roundtable Council (/api/roundtable/*)
    // =========================================================================
    if (resolvedPathname === '/api/roundtable/presets' && upperMethod === 'GET') {
      const rt = await getRuntime();
      const result = await rt.listRoundtablePresets();
      const presets = Array.isArray(result)
        ? result
        : (result && Array.isArray(result.presets) ? result.presets : result);
      sendJson(response, 200, { presets });
      return true;
    }

    if (resolvedPathname === '/api/roundtable/runs' && upperMethod === 'GET') {
      const rt = await getRuntime();
      const result = await rt.listRoundtableRuns();
      const runs = Array.isArray(result)
        ? result
        : (result && Array.isArray(result.runs) ? result.runs : result);
      sendJson(response, 200, { runs });
      return true;
    }

    const roundtableRunMatch = /^\/api\/roundtable\/runs\/([^/]+)$/.exec(resolvedPathname);
    if (roundtableRunMatch && upperMethod === 'GET') {
      const id = decodeLifeOsId(roundtableRunMatch[1], 'roundtable run id', safeDecodeIdParam);
      const rt = await getRuntime();
      const run = await rt.getRoundtableRun(id);
      if (!run) {
        sendJson(response, 404, { error: 'Roundtable run not found', code: 'ROUNDTABLE_RUN_NOT_FOUND' });
        return true;
      }
      sendJson(response, 200, { run });
      return true;
    }

    if (roundtableRunMatch && upperMethod === 'DELETE') {
      const id = decodeLifeOsId(roundtableRunMatch[1], 'roundtable run id', safeDecodeIdParam);
      const rt = await getRuntime();
      const result = await rt.deleteRoundtableRun(id);
      sendDeleteResult(response, sendJson, result, id, 'Roundtable run not found', 'ROUNDTABLE_RUN_NOT_FOUND');
      return true;
    }

    if (resolvedPathname === '/api/roundtable/stream' && upperMethod === 'POST') {
      const body = await readJsonBody(request);
      const topic = typeof body?.topic === 'string' ? body.topic.trim() : '';
      if (!topic) {
        sendJson(response, 400, { error: 'topic must be a non-empty string', code: 'INVALID_TOPIC' });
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
      const onRequestClose = () => {
        if (request?.complete && !request?.destroyed) return;
        if (!response.writableEnded && !controller.signal.aborted) {
          controller.abort();
        }
      };
      const onResponseClose = () => {
        if (!response.writableEnded && !controller.signal.aborted) {
          controller.abort();
        }
      };
      request?.on?.('close', onRequestClose);
      response?.on?.('close', onResponseClose);

      const heartbeat = setInterval(() => {
        if (!response.writableEnded && !response.destroyed) {
          response.write(': ping\n\n');
        }
      }, HEARTBEAT_INTERVAL_MS);
      heartbeat.unref?.();

      try {
        await rt.streamRoundtable({
          topic,
          presetId: body.presetId,
          customPersonas: body.customPersonas,
          rounds: body.rounds,
          signal: controller.signal,
          onEvent: (ev) => sendEvent(response, ev)
        });
      } catch (err) {
        if (!response.headersSent) {
          sendLifeOsError(response, sendJson, err);
        } else if (!response.writableEnded && !response.destroyed) {
          sendEvent(response, {
            type: 'roundtable_error',
            message: redactSecrets(err?.message || 'Roundtable stream failed')
          });
        }
      } finally {
        clearInterval(heartbeat);
        request?.off?.('close', onRequestClose);
        response?.off?.('close', onResponseClose);
        if (response.headersSent && !response.writableEnded) {
          response.end();
        }
      }
      return true;
    }

    const abortRoundtableMatch = /^\/api\/roundtable\/([^/]+)\/abort$/.exec(resolvedPathname);
    if (abortRoundtableMatch && upperMethod === 'POST') {
      const id = decodeLifeOsId(abortRoundtableMatch[1], 'roundtable run id', safeDecodeIdParam);
      const rt = await getRuntime();
      const result = await rt.abortRoundtable(id);
      sendJson(response, 200, result);
      return true;
    }

    // =========================================================================
    // 4. Mind Maps (/api/mindmaps*)
    // =========================================================================
    if (resolvedPathname === '/api/mindmaps' && upperMethod === 'GET') {
      const rt = await getRuntime();
      const result = await rt.listMindMaps();
      const maps = Array.isArray(result)
        ? result
        : (result && Array.isArray(result.maps) ? result.maps : result);
      sendJson(response, 200, { maps });
      return true;
    }

    if (resolvedPathname === '/api/mindmaps' && upperMethod === 'POST') {
      const body = await readJsonBody(request);
      const rt = await getRuntime();
      const saved = await rt.saveMindMap(body);
      const map = saved && typeof saved === 'object' && 'map' in saved && !('id' in saved)
        ? saved.map
        : saved;
      sendJson(response, 200, { map });
      return true;
    }

    const mindMapIdMatch = /^\/api\/mindmaps\/([^/]+)$/.exec(resolvedPathname);
    if (mindMapIdMatch && upperMethod === 'GET') {
      const id = decodeLifeOsId(mindMapIdMatch[1], 'mind map id', safeDecodeIdParam);
      const rt = await getRuntime();
      const map = await rt.getMindMap(id);
      if (!map) {
        sendJson(response, 404, { error: 'Mind map not found', code: 'MIND_MAP_NOT_FOUND' });
        return true;
      }
      sendJson(response, 200, { map });
      return true;
    }

    if (mindMapIdMatch && upperMethod === 'DELETE') {
      const id = decodeLifeOsId(mindMapIdMatch[1], 'mind map id', safeDecodeIdParam);
      const rt = await getRuntime();
      const result = await rt.deleteMindMap(id);
      sendDeleteResult(response, sendJson, result, id, 'Mind map not found', 'MIND_MAP_NOT_FOUND');
      return true;
    }

    // =========================================================================
    // 5. Personal Ledger (/api/ledger/*)
    // =========================================================================
    if (resolvedPathname === '/api/ledger/entries' && upperMethod === 'GET') {
      const month = (resolvedUrl.searchParams.get('month') || '').trim() || undefined;
      const type = (resolvedUrl.searchParams.get('type') || '').trim().toLowerCase() || undefined;
      const category = (resolvedUrl.searchParams.get('category') || '').trim() || undefined;
      const limitParam = resolvedUrl.searchParams.get('limit');
      /** @type {number | undefined} */
      let limit;
      if (limitParam !== null && limitParam.trim() !== '') {
        const parsed = Number(limitParam);
        if (!Number.isFinite(parsed) || parsed < 1) {
          sendJson(response, 400, { error: 'limit must be a positive number', code: 'INVALID_LIMIT' });
          return true;
        }
        limit = Math.min(MAX_LEDGER_LIMIT, Math.floor(parsed));
      }
      const rt = await getRuntime();
      const data = await rt.listLedgerEntries({ month, type, category, limit });
      sendJson(response, 200, Array.isArray(data) ? { entries: data, categories: [] } : data);
      return true;
    }

    if (resolvedPathname === '/api/ledger/entries' && upperMethod === 'POST') {
      const body = await readJsonBody(request);
      const rt = await getRuntime();
      const result = await rt.addLedgerEntry(body);
      sendJson(
        response,
        200,
        result && typeof result === 'object' && 'entry' in result ? result : { entry: result }
      );
      return true;
    }

    const deleteLedgerEntryMatch = /^\/api\/ledger\/entries\/([^/]+)$/.exec(resolvedPathname);
    if (deleteLedgerEntryMatch && upperMethod === 'DELETE') {
      const id = decodeLifeOsId(deleteLedgerEntryMatch[1], 'ledger entry id', safeDecodeIdParam);
      const rt = await getRuntime();
      const result = await rt.deleteLedgerEntry(id);
      sendDeleteResult(response, sendJson, result, id, 'Ledger entry not found', 'LEDGER_ENTRY_NOT_FOUND');
      return true;
    }

    if (resolvedPathname === '/api/ledger/summary' && upperMethod === 'GET') {
      const month = (resolvedUrl.searchParams.get('month') || '').trim() || undefined;
      const rt = await getRuntime();
      const summary = await rt.getLedgerSummary(month);
      sendJson(response, 200, summary);
      return true;
    }

    if (resolvedPathname === '/api/ledger/budget' && upperMethod === 'POST') {
      const body = await readJsonBody(request);
      const rt = await getRuntime();
      const result = await rt.setLedgerBudget(body.monthIso, body.limitAmount);
      sendJson(response, 200, result);
      return true;
    }

    if (resolvedPathname === '/api/ledger/export.csv' && upperMethod === 'GET') {
      const month = (resolvedUrl.searchParams.get('month') || '').trim() || undefined;
      const rt = await getRuntime();
      const csv = await rt.exportLedgerCsv(month);
      if (!response.writableEnded && !response.destroyed) {
        response.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="q-ledger.csv"',
          'X-Content-Type-Options': 'nosniff'
        });
        response.end(typeof csv === 'string' ? csv : String(csv ?? ''));
      }
      return true;
    }

    return false;
  } catch (error) {
    if (!response.headersSent) {
      sendLifeOsError(response, sendJson, error);
    } else if (!response.writableEnded && !response.destroyed) {
      sendEvent(response, {
        type: 'roundtable_error',
        message: redactSecrets(error?.message || 'Life OS request failed')
      });
      response.end();
    }
    return true;
  }
}
