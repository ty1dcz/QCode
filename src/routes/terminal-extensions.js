// Layer 3 Route Module: Extensions, Stateful Streaming/PTY Terminal Sessions,
// Subagent Control, and Local Model Auto-Discovery endpoints.
// Zero external dependencies.

/**
 * Handle `/api/extensions*`, `/api/terminal/sessions*`, `/api/subagents*`,
 * and `/api/models/discover`. Returns `true` if handled.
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
export async function handlePlatformControlRoutes({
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
}) {
  // --- Local Model Discovery ---
  if (pathname === '/api/models/discover' && method === 'GET') {
    const rt = await getRuntime();
    sendJson(response, 200, await rt.discoverLocalModels());
    return true;
  }

  // --- Dynamic Extensions Management API ---
  if (pathname === '/api/extensions' && method === 'GET') {
    const rt = await getRuntime();
    sendJson(response, 200, { extensions: await rt.listExtensions() });
    return true;
  }
  const toggleExtMatch = /^\/api\/extensions\/([^/]+)\/toggle$/.exec(pathname);
  if (toggleExtMatch && method === 'POST') {
    if (hasTraversalPattern(rawPath)) {
      sendJson(response, 403, { error: 'Forbidden' });
      return true;
    }
    const extId = safeDecodeIdParam(toggleExtMatch[1], 'extension id');
    const body = await readJsonBody(request);
    if (typeof body.enabled !== 'boolean') {
      sendJson(response, 400, { error: 'enabled (boolean) is required' });
      return true;
    }
    const rt = await getRuntime();
    sendJson(response, 200, await rt.setExtensionEnabled(extId, body.enabled));
    return true;
  }

  // --- Subagent Control API ---
  if (pathname === '/api/subagents' && method === 'GET') {
    const rt = await getRuntime();
    sendJson(response, 200, { subagents: rt.listActiveSubagents() });
    return true;
  }
  const abortSubagentMatch = /^\/api\/subagents\/([^/]+)\/abort$/.exec(pathname);
  if (abortSubagentMatch && method === 'POST') {
    if (hasTraversalPattern(rawPath)) {
      sendJson(response, 403, { error: 'Forbidden' });
      return true;
    }
    const subagentId = safeDecodeIdParam(abortSubagentMatch[1], 'subagent id');
    const rt = await getRuntime();
    const result = rt.abortSubagent(subagentId);
    if (!result.ok) {
      sendJson(response, 404, { error: 'Running subagent not found', subagentId });
      return true;
    }
    sendJson(response, 200, result);
    return true;
  }

  // --- Stateful Streaming / Optional PTY Terminal Sessions API ---
  if (pathname === '/api/terminal/sessions' && method === 'GET') {
    const rt = await getRuntime();
    sendJson(response, 200, { sessions: rt.terminalSessions.listSessions() });
    return true;
  }
  if (pathname === '/api/terminal/sessions' && method === 'POST') {
    const body = await readJsonBody(request);
    const rt = await getRuntime();
    const sess = rt.terminalSessions.createSession({
      cols: body.cols,
      rows: body.rows,
    });
    sendJson(response, 201, { session: sess.snapshot() });
    return true;
  }
  const termStreamMatch = /^\/api\/terminal\/sessions\/([^/]+)\/stream$/.exec(pathname);
  if (termStreamMatch && method === 'GET') {
    const id = safeDecodeIdParam(termStreamMatch[1], 'terminal session id');
    const rt = await getRuntime();
    const sess = rt.terminalSessions.getSession(id);
    if (!sess) {
      sendJson(response, 404, { error: 'Terminal session not found' });
      return true;
    }
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
    });
    sendEvent(response, { type: 'ready', session: sess.snapshot(), buffer: sess.getBuffer() });
    let cleanedUp = false;
    let unsub = () => {};
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      unsub();
      request.off?.('close', cleanup);
      request.off?.('aborted', cleanup);
      response.off?.('close', cleanup);
      if (!response.writableEnded && !response.destroyed) {
        response.end();
      }
    };
    unsub = sess.subscribe((ev) => {
      sendEvent(response, ev);
      if (ev?.type === 'exit') {
        cleanup();
      }
    });
    if (!sess.alive) {
      sendEvent(response, { type: 'exit', sessionId: id, exitCode: sess.exitCode ?? 0, timestamp: Date.now() });
      cleanup();
      return true;
    }
    request.on('close', cleanup);
    request.on('aborted', cleanup);
    response.on('close', cleanup);
    return true;
  }
  const termInputMatch = /^\/api\/terminal\/sessions\/([^/]+)\/input$/.exec(pathname);
  if (termInputMatch && method === 'POST') {
    const id = safeDecodeIdParam(termInputMatch[1], 'terminal session id');
    const body = await readJsonBody(request);
    const rt = await getRuntime();
    const sess = rt.terminalSessions.getSession(id);
    if (!sess) {
      sendJson(response, 404, { error: 'Terminal session not found' });
      return true;
    }
    if (typeof body.data !== 'string') {
      sendJson(response, 400, { error: 'data string is required' });
      return true;
    }
    const written = sess.write(body.data);
    sendJson(response, 200, { ok: Boolean(written) });
    return true;
  }
  const termResizeMatch = /^\/api\/terminal\/sessions\/([^/]+)\/resize$/.exec(pathname);
  if (termResizeMatch && method === 'POST') {
    const id = safeDecodeIdParam(termResizeMatch[1], 'terminal session id');
    const body = await readJsonBody(request);
    const rt = await getRuntime();
    const sess = rt.terminalSessions.getSession(id);
    if (!sess) {
      sendJson(response, 404, { error: 'Terminal session not found' });
      return true;
    }
    const resized = sess.resize(Number(body.cols) || 100, Number(body.rows) || 28);
    sendJson(response, 200, { ok: Boolean(resized), isPty: sess.isPty });
    return true;
  }
  const termDeleteMatch = /^\/api\/terminal\/sessions\/([^/]+)$/.exec(pathname);
  if (termDeleteMatch && method === 'DELETE') {
    const id = safeDecodeIdParam(termDeleteMatch[1], 'terminal session id');
    const rt = await getRuntime();
    const sess = rt.terminalSessions.getSession(id);
    if (!sess) {
      sendJson(response, 404, { error: 'Terminal session not found' });
      return true;
    }
    sess.kill();
    sendJson(response, 200, { ok: true, deleted: true, sessionId: id });
    return true;
  }

  return false;
}
