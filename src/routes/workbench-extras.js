// Layer 3 HTTP routes: Prompt Library, System Health Doctor, ESM Architecture Graph & Symbol Index.

/**
 * Handle workbench extras API routes:
 * - GET    /api/prompts
 * - POST   /api/prompts
 * - DELETE /api/prompts/:id
 * - GET    /api/doctor
 * - GET    /api/workspace/arch-graph
 * - GET    /api/workspace/symbols
 *
 * @param {Record<string, any>} ctx
 * @returns {Promise<boolean>} true if route handled
 */
export async function handleWorkbenchExtrasRoutes({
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
  safeDecodeIdParam
}) {
  // --- Prompt & Persona Library ---
  if (pathname === '/api/prompts' && method === 'GET') {
    const rt = await getRuntime();
    const category = (url.searchParams.get('category') || '').trim().toLowerCase() || undefined;
    const query = (url.searchParams.get('q') || '').trim().slice(0, 200) || undefined;
    const templates = await rt.listPromptTemplates({ category, query });
    sendJson(response, 200, { templates });
    return true;
  }

  if (pathname === '/api/prompts' && method === 'POST') {
    const body = await readJsonBody(request);
    const rt = await getRuntime();
    const saved = await rt.savePromptTemplate({
      id: typeof body.id === 'string' ? body.id.trim() : undefined,
      name: typeof body.name === 'string' ? body.name : (typeof body.title === 'string' ? body.title : ''),
      category: typeof body.category === 'string' ? body.category : 'custom',
      description: typeof body.description === 'string' ? body.description : '',
      content: typeof body.content === 'string' ? body.content : '',
      tags: Array.isArray(body.tags) ? body.tags : [],
      isPersona: body.isPersona === true
    });
    sendJson(response, body.id ? 200 : 201, { ok: true, template: saved });
    return true;
  }

  const deletePromptMatch = /^\/api\/prompts\/([^/]+)$/.exec(pathname);
  if ((deletePromptMatch || rawPath.startsWith('/api/prompts/')) && method === 'DELETE') {
    if (hasTraversalPattern(rawPath) || !rawPath.startsWith('/api/prompts/')) {
      sendJson(response, 403, { error: 'Forbidden' });
      return true;
    }
    if (!deletePromptMatch) {
      sendJson(response, 404, { error: 'Not found' });
      return true;
    }
    const id = safeDecodeIdParam(deletePromptMatch[1], 'prompt id');
    const rt = await getRuntime();
    const result = await rt.deletePromptTemplate(id);
    if (!result?.deleted) {
      sendJson(response, 404, { ok: false, error: 'Prompt template not found' });
      return true;
    }
    sendJson(response, 200, result);
    return true;
  }

  // --- System Health Doctor (/doctor) ---
  if (pathname === '/api/doctor' && method === 'GET') {
    const rt = await getRuntime();
    const report = await rt.runHealthDoctor();
    sendJson(response, 200, report);
    return true;
  }

  // --- ESM 3-Layer Architecture Dependency Graph ---
  if (pathname === '/api/workspace/arch-graph' && method === 'GET') {
    const rt = await getRuntime();
    const maxFilesParam = url.searchParams.get('maxFiles');
    const opts = {};
    if (maxFilesParam !== null && maxFilesParam !== '') {
      const parsed = Number(maxFilesParam);
      if (!Number.isFinite(parsed) || parsed < 1) {
        sendJson(response, 400, { error: 'maxFiles must be a positive number' });
        return true;
      }
      opts.maxFiles = Math.min(400, Math.floor(parsed));
    }
    const graph = await rt.getArchitectureGraph(opts);
    sendJson(response, 200, graph);
    return true;
  }

  // --- Fast Workspace Symbol Index ---
  if (pathname === '/api/workspace/symbols' && method === 'GET') {
    const rt = await getRuntime();
    const query = (url.searchParams.get('q') || '').trim().slice(0, 120);
    const limitParam = url.searchParams.get('limit');
    let limit = 80;
    if (limitParam !== null && limitParam !== '') {
      const parsed = Number(limitParam);
      if (!Number.isFinite(parsed) || parsed < 1) {
        sendJson(response, 400, { error: 'limit must be a positive number' });
        return true;
      }
      limit = Math.min(200, Math.floor(parsed));
    }
    const data = await rt.searchWorkspaceSymbols({ query, limit });
    sendJson(response, 200, data);
    return true;
  }

  return false;
}
