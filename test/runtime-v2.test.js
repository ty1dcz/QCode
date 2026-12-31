import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
import { createMockModel } from './mock-model.js';

const EXPECTED_CHAT_TOOLS = [
  'web_fetch',
  'web_search',
  'get_weather',
  'get_current_time',
  'calculator',
  'memory_save',
  'memory_search',
  'memory_list',
  'memory_delete',
].sort();

const EXPECTED_SEGMENT_KEYS = [
  'systemPrompt',
  'contextFiles',
  'longTermMemory',
  'activeTools',
  'conversation',
  'toolResults',
  'compaction',
];

function extractToolNames(tools = []) {
  return tools.map((t) => t?.name ?? t?.function?.name ?? '').filter(Boolean);
}

function buildTempConfig(appRoot, overrides = {}) {
  return loadConfig({
    port: 0,
    sessionStore: 'sqlite',
    sqliteDbPath: path.join(appRoot, 'app.db'),
    sessionDir: '.agent-sessions',
    outputDir: 'outputs',
    enabledToolPacks: 'all',
    workspaceRoot: appRoot,
    ...overrides,
  });
}

async function startTempServer(appServer) {
  await new Promise((resolve, reject) => {
    appServer.server.once('error', reject);
    appServer.server.listen(0, '127.0.0.1', () => {
      appServer.server.off('error', reject);
      resolve();
    });
  });
  const addr = appServer.server.address();
  assert.ok(addr && typeof addr === 'object');
  return `http://127.0.0.1:${addr.port}`;
}

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  const body = await res.json();
  return { status: res.status, body };
}

describe('Runtime v2 APIs (settings, context breakdown, traces, deferred tools, apply_patch guards)', () => {
  /** @type {Array<() => Promise<void> | void>} */
  let cleanups = [];

  async function makeTempDir(prefix = 'agent-runtime-v2-') {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }

  afterEach(async () => {
    const pending = cleanups.reverse();
    cleanups = [];
    for (const fn of pending) {
      await fn();
    }
  });

  it('validates, clamps (0 or 10..1000), persists across reopen, and applies live maxToolRounds / deferredToolsEnabled settings', async () => {
    const dir = await makeTempDir();
    const cfg = buildTempConfig(dir);

    const rt1 = createAgentRuntime({ config: cfg, model: createMockModel(['ok']) });
    await rt1.init();
    const app1 = createAppServer({ runtime: rt1, config: cfg });
    const baseUrl1 = await startTempServer(app1);
    cleanups.push(() => app1.close());

    // Initial defaults + /api/health exposure (0 = unlimited)
    const initial = await fetchJson(`${baseUrl1}/api/runtime/settings`);
    assert.equal(initial.status, 200);
    assert.equal(initial.body.maxToolRounds, 0);
    assert.equal(initial.body.deferredToolsEnabled, true);

    const health1 = await fetchJson(`${baseUrl1}/api/health`);
    assert.equal(health1.status, 200);
    assert.equal(health1.body.maxToolRounds, 0);
    assert.equal(health1.body.deferredToolsEnabled, true);

    // Clamping lower bound (5 -> 10), upper bound (2500 -> 1000), and explicit unlimited (0 -> 0)
    const low = await fetchJson(`${baseUrl1}/api/runtime/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxToolRounds: 5 }),
    });
    assert.equal(low.status, 200);
    assert.equal(low.body.ok, true);
    assert.equal(low.body.maxToolRounds, 10);
    assert.equal(rt1.config.maxToolRounds, 10);

    const high = await fetchJson(`${baseUrl1}/api/runtime/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxToolRounds: 2500 }),
    });
    assert.equal(high.status, 200);
    assert.equal(high.body.ok, true);
    assert.equal(high.body.maxToolRounds, 1000);
    assert.equal(rt1.config.maxToolRounds, 1000);

    const unlimited = await fetchJson(`${baseUrl1}/api/runtime/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxToolRounds: 0 }),
    });
    assert.equal(unlimited.status, 200);
    assert.equal(unlimited.body.ok, true);
    assert.equal(unlimited.body.maxToolRounds, 0);
    assert.equal(rt1.config.maxToolRounds, 0);

    // Negative and invalid types return 400
    const negativeRounds = await fetchJson(`${baseUrl1}/api/runtime/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxToolRounds: -1 }),
    });
    assert.equal(negativeRounds.status, 400);

    const badRounds = await fetchJson(`${baseUrl1}/api/runtime/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxToolRounds: 'nope' }),
    });
    assert.equal(badRounds.status, 400);

    const badDeferred = await fetchJson(`${baseUrl1}/api/runtime/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deferredToolsEnabled: 'yes' }),
    });
    assert.equal(badDeferred.status, 400);

    // Persist valid custom settings and reopen runtime against the same SQLite DB
    const badProtocol = await fetchJson(`${baseUrl1}/api/runtime/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiProtocol: 'invalid_proto' }),
    });
    assert.equal(badProtocol.status, 400);

    const updated = await fetchJson(`${baseUrl1}/api/runtime/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxToolRounds: 88, deferredToolsEnabled: false }),
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.body, {
      ok: true,
      maxToolRounds: 88,
      deferredToolsEnabled: false,
      apiProtocol: 'chat_completions',
      execPolicyRules: [],
      modelRouting: {
        researchProfileId: null,
        workerProfileId: null,
        utilityProfileId: null
      },
      dockerSandbox: {
        enabled: false,
        image: 'node:22-slim',
        networkDisabled: true,
        readOnlyRoot: false
      }
    });

    const healthUpdated = await fetchJson(`${baseUrl1}/api/health`);
    assert.equal(healthUpdated.body.maxToolRounds, 88);
    assert.equal(healthUpdated.body.deferredToolsEnabled, false);

    await app1.close();
    cleanups.pop();

    const rt2 = createAgentRuntime({ config: cfg, model: createMockModel(['ok']) });
    await rt2.init();
    const app2 = createAppServer({ runtime: rt2, config: cfg });
    const baseUrl2 = await startTempServer(app2);
    cleanups.push(() => app2.close());

    const reloaded = await fetchJson(`${baseUrl2}/api/runtime/settings`);
    assert.equal(reloaded.status, 200);
    assert.equal(reloaded.body.maxToolRounds, 88);
    assert.equal(reloaded.body.deferredToolsEnabled, false);
    assert.equal(rt2.config.maxToolRounds, 88);
  });

  it('returns all 7 context-breakdown segments with non-zero deferredSavedTokens when deferred tools are enabled', async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, 'AGENTS.md'), '# Project Rules\nAlways write concise, verified code.\n', 'utf8');
    const cfg = buildTempConfig(dir);

    const model = createMockModel([
      {
        content: 'Hello from project mode!',
        usage: { prompt_tokens: 420, completion_tokens: 18, total_tokens: 438 },
      },
    ]);
    const rt = createAgentRuntime({ config: cfg, model });
    await rt.init();
    await rt.saveMemory({ key: 'style', content: 'Prefer terse answers', category: 'preference' });
    await rt._rebuildWorkspaceContext();

    const app = createAppServer({ runtime: rt, config: cfg });
    const baseUrl = await startTempServer(app);
    cleanups.push(() => app.close());

    const createdProj = await fetchJson(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'project' }),
    });
    assert.equal(createdProj.status, 201);
    const projId = createdProj.body.sessionId;

    await rt.chat({ sessionId: projId, message: 'Summarize the rules please.' });

    const projBreakdown = await fetchJson(`${baseUrl}/api/sessions/${projId}/context-breakdown`);
    assert.equal(projBreakdown.status, 200);
    const data = projBreakdown.body;
    assert.equal(data.sessionId, projId);
    assert.ok(data.contextWindowTokens > 0);
    assert.equal(data.lastPromptTokens, 420);
    assert.equal(data.contextTokens, 438);
    assert.ok(data.totalEstimatedTokens > 0);
    assert.ok(data.deferredSavedTokens > 0, 'expected deferredSavedTokens > 0 when deferred enabled');
    assert.ok(data.activeToolCount > 0);
    assert.ok(data.deferredToolCount > 0);
    assert.ok(Array.isArray(data.deferredToolNames));
    assert.ok(data.deferredToolNames.some((n) => n.startsWith('cs_demo_')));
    assert.ok(data.deferredToolNames.some((n) => n.startsWith('cdp_')));
    assert.ok(data.deferredToolNames.includes('read_text_file'));
    assert.ok(data.deferredToolNames.includes('write_text_file'));

    assert.deepEqual(
      data.segments.map((s) => s.key),
      EXPECTED_SEGMENT_KEYS
    );
    for (const seg of data.segments) {
      assert.equal(typeof seg.label, 'string');
      assert.ok(seg.label.length > 0);
      assert.equal(typeof seg.tokens, 'number');
      assert.ok(seg.tokens >= 0);
      assert.equal(typeof seg.pct, 'number');
      assert.ok(seg.pct >= 0 && seg.pct <= 100);
    }
    const segByKey = Object.fromEntries(data.segments.map((s) => [s.key, s]));
    assert.ok(segByKey.systemPrompt.tokens > 0);
    assert.ok(segByKey.contextFiles.tokens > 0);
    assert.ok(segByKey.longTermMemory.tokens > 0);
    assert.ok(segByKey.activeTools.tokens > 0);
    assert.ok(segByKey.conversation.tokens > 0);

    // Chat mode has 0 deferred tools and strictly 9 active tools
    const createdChat = await fetchJson(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'chat' }),
    });
    const chatBreakdown = await fetchJson(`${baseUrl}/api/sessions/${createdChat.body.sessionId}/context-breakdown`);
    assert.equal(chatBreakdown.status, 200);
    assert.equal(chatBreakdown.body.activeToolCount, 9);
    assert.equal(chatBreakdown.body.deferredToolCount, 0);
    assert.equal(chatBreakdown.body.deferredSavedTokens, 0);
    assert.deepEqual(chatBreakdown.body.deferredToolNames, []);

    // Disabling deferredToolsEnabled drops deferredSavedTokens to 0 in project mode
    await fetchJson(`${baseUrl}/api/runtime/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deferredToolsEnabled: false }),
    });
    const fullBreakdown = await fetchJson(`${baseUrl}/api/sessions/${projId}/context-breakdown`);
    assert.equal(fullBreakdown.body.deferredToolCount, 0);
    assert.equal(fullBreakdown.body.deferredSavedTokens, 0);
    assert.ok(fullBreakdown.body.activeToolCount > data.activeToolCount);
  });

  it('records sanitized llm_trace entries in a 100-item ring buffer and clears cleanly via DELETE', async () => {
    const dir = await makeTempDir();
    const cfg = buildTempConfig(dir);
    const rt = createAgentRuntime({ config: cfg, model: createMockModel(['ok']) });
    await rt.init();
    const app = createAppServer({ runtime: rt, config: cfg });
    const baseUrl = await startTempServer(app);
    cleanups.push(() => app.close());

    const sid = 'trace-test-session';

    // Record 105 traces including secrets to test ring buffer cap and redaction
    for (let i = 0; i < 105; i += 1) {
      rt.recordSessionTrace(sid, {
        round: i,
        model: 'test-model',
        apiKey: 'sk-should-be-dropped',
        authorization: 'Bearer secret-token-12345',
        note: `Authorization: Bearer sk-abc1234567890 item-${i}`,
        promptTokens: 100 + i,
        completionTokens: 20,
      });
    }

    const got = await fetchJson(`${baseUrl}/api/sessions/${sid}/traces`);
    assert.equal(got.status, 200);
    assert.equal(got.body.sessionId, sid);
    assert.equal(got.body.traces.length, 100);
    assert.equal(got.body.traces[0].round, 5);
    assert.equal(got.body.traces[99].round, 104);

    // Ensure zero secrets leaked
    const serialized = JSON.stringify(got.body.traces);
    assert.ok(!serialized.includes('sk-should-be-dropped'));
    assert.ok(!serialized.includes('secret-token-12345'));
    assert.ok(!serialized.includes('sk-abc1234567890'));
    assert.equal(got.body.traces[99].apiKey, undefined);
    assert.equal(got.body.traces[99].authorization, undefined);
    assert.equal(got.body.traces[99].promptTokens, 204);

    // DELETE clears cleanly
    const del = await fetchJson(`${baseUrl}/api/sessions/${sid}/traces`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.deepEqual(del.body, { ok: true, sessionId: sid });

    const after = await fetchJson(`${baseUrl}/api/sessions/${sid}/traces`);
    assert.equal(after.status, 200);
    assert.deepEqual(after.body, { sessionId: sid, traces: [] });
  });

  it('activates deferred cs-demo / cdp tools via tool_search in project mode while keeping chat mode strictly at 9 tools', async () => {
    const dir = await makeTempDir();
    const cfg = buildTempConfig(dir);

    const model = createMockModel([
      // Project turn 1: model calls tool_search for cs_demo_list
      {
        content: '',
        toolCalls: [
          {
            id: 'call_search_1',
            name: 'tool_search',
            arguments: { query: 'cs_demo_list', pack: 'cs-demo', activate: true },
          },
        ],
      },
      // Project turn 1 (round 2): verify tool_search result activated cs_demo_list
      {
        content: 'Activated cs_demo_list.',
      },
      // Project turn 2: verify cs_demo_list remains active in tool schemas sent to model
      (req) => {
        const names = extractToolNames(req.tools);
        return {
          content: names.includes('cs_demo_list') ? 'persisted-active' : 'missing-active',
        };
      },
      // Chat turn 1: inspect tools sent to model in chat mode
      (req) => {
        const names = extractToolNames(req.tools).sort();
        return {
          content: JSON.stringify(names),
        };
      },
    ]);

    const rt = createAgentRuntime({ config: cfg, model });
    await rt.init();
    const app = createAppServer({ runtime: rt, config: cfg });
    const baseUrl = await startTempServer(app);
    cleanups.push(() => app.close());

    const projSession = await rt.createSession(dir, { mode: 'project' });
    const beforeBreakdown = await rt.getContextBreakdown(projSession.sessionId);
    assert.ok(beforeBreakdown.deferredToolNames.includes('cs_demo_list'));

    const res1 = await rt.runStream({
      sessionId: projSession.sessionId,
      message: 'Find the cs_demo_list tool',
    });
    assert.equal(res1.answer, 'Activated cs_demo_list.');

    // Round 0 must NOT have deferred cs_demo_list or cdp_status yet, MUST have tool_search
    const round0Names = extractToolNames(model.calls[0].tools);
    assert.ok(round0Names.includes('tool_search'));
    assert.ok(!round0Names.includes('cs_demo_list'));
    assert.ok(!round0Names.includes('cdp_status'));
    assert.ok(!round0Names.includes('read_text_file'));
    assert.ok(!round0Names.includes('write_text_file'));

    // Direct check of tool_search result shape (activateTools returns actual hooked tool objects)
    const state = rt._sessions.get(projSession.sessionId);
    assert.ok(state?.activatedToolNames.has('cs_demo_list'));
    const toolSearchTool = rt._hookedToolMap.get('tool_search');
    const cdpSearchRes = await toolSearchTool.execute(
      { query: 'cdp_status', pack: 'cdp', activate: true },
      { sessionId: projSession.sessionId, cwd: dir }
    );
    assert.equal(cdpSearchRes.isError, false);
    assert.ok(Array.isArray(cdpSearchRes.details?.activateTools));
    const cdpObj = cdpSearchRes.details.activateTools.find((t) => t?.name === 'cdp_status');
    assert.ok(cdpObj && typeof cdpObj.execute === 'function');
    assert.ok(state?.activatedToolNames.has('cdp_status'));

    // Subsequent project turn keeps activated tools active
    const res2 = await rt.runStream({
      sessionId: projSession.sessionId,
      message: 'Is cs_demo_list still active?',
    });
    assert.equal(res2.answer, 'persisted-active');

    const afterBreakdown = await rt.getContextBreakdown(projSession.sessionId);
    assert.ok(!afterBreakdown.deferredToolNames.includes('cs_demo_list'));
    assert.ok(!afterBreakdown.deferredToolNames.includes('cdp_status'));
    assert.equal(afterBreakdown.activeToolCount, beforeBreakdown.activeToolCount + 2);
    assert.equal(afterBreakdown.deferredToolCount, beforeBreakdown.deferredToolCount - 2);

    // Chat mode must remain strictly isolated to the exact 9 tools
    const chatSession = await rt.createSession(undefined, { mode: 'chat' });
    const chatRes = await rt.runStream({
      sessionId: chatSession.sessionId,
      message: 'What tools do you have?',
    });
    const chatToolNames = JSON.parse(chatRes.answer);
    assert.deepEqual(chatToolNames, EXPECTED_CHAT_TOOLS);
    assert.ok(!chatToolNames.includes('tool_search'));
    assert.ok(!chatToolNames.includes('apply_patch'));
  });

  it('enforces apply_patch safety-guard, plan-mode, read-only, and checkpoint tracking in runtime.js', async () => {
    const dir = await makeTempDir();
    const targetFile = path.join(dir, 'sample.txt');
    await writeFile(targetFile, 'line1\n', 'utf8');
    const cfg = buildTempConfig(dir);

    const mockApplyPatchExtension = ({ registerTool }) => {
      registerTool({
        name: 'apply_patch',
        description: 'Mock apply_patch tool',
        parameters: {
          type: 'object',
          properties: {
            patch: { type: 'string' },
          },
          required: ['patch'],
        },
        execute: async (args) => {
          const match = /^\*\*\* Update File:\s*(.+)$/m.exec(String(args?.patch || ''));
          if (match) {
            await writeFile(path.resolve(dir, match[1].trim()), 'line1\nline2\n', 'utf8');
          }
          return { content: 'patched', details: { ok: true }, isError: false };
        },
      });
    };

    const rt = createAgentRuntime({
      config: cfg,
      model: createMockModel(['done']),
      extensions: [mockApplyPatchExtension],
    });
    await rt.init();
    cleanups.push(() => rt.close());

    // apply_patch must stay active (not deferred) in project mode, excluded from chat mode
    assert.ok(!rt._deferredToolNames.has('apply_patch'));
    assert.ok(rt._activeProjectHookedTools.some((t) => t.name === 'apply_patch'));
    assert.ok(!rt._chatHookedTools.some((t) => t.name === 'apply_patch'));

    const applyPatchHooked = rt._hookedToolMap.get('apply_patch');
    const sess = await rt.createSession(dir, { mode: 'project' });

    // 1. Safety-guard blocks path escaping workspaceRoot
    const escapeRes = await applyPatchHooked.execute(
      { patch: '*** Update File: ../outside.txt\n@@\n-a\n+b\n' },
      { sessionId: sess.sessionId, cwd: dir }
    );
    assert.equal(escapeRes.isError, true);
    assert.match(escapeRes.content, /outside allowed workspace root/i);

    // 2. Plan mode blocks apply_patch
    await rt.setSessionWorkMode(sess.sessionId, 'plan');
    const planRes = await applyPatchHooked.execute(
      { patch: '*** Update File: sample.txt\n@@\n-line1\n+line2\n' },
      { sessionId: sess.sessionId, cwd: dir }
    );
    assert.equal(planRes.isError, true);
    assert.match(planRes.content, /plan mode/i);
    await rt.setSessionWorkMode(sess.sessionId, 'build');

    // 3. Read-only mode blocks apply_patch
    await rt.setPermissionMode('read-only');
    const roRes = await applyPatchHooked.execute(
      { patch: '*** Update File: sample.txt\n@@\n-line1\n+line2\n' },
      { sessionId: sess.sessionId, cwd: dir }
    );
    assert.equal(roRes.isError, true);
    assert.match(roRes.content, /read-only/i);

    // 4. Auto mode allows apply_patch and records checkpoint for rollback
    await rt.setPermissionMode('auto');
    const cp = rt.checkpointStore.beginTurn({
      sessionId: sess.sessionId,
      workspaceRoot: dir,
      label: 'patch test',
    });
    rt._activeCheckpoints.set(sess.sessionId, cp);
    try {
      const okRes = await applyPatchHooked.execute(
        { patch: '*** Update File: sample.txt\n@@\n-line1\n+line1\n+line2\n' },
        { sessionId: sess.sessionId, cwd: dir }
      );
      assert.equal(okRes.isError, false);
    } finally {
      rt._activeCheckpoints.delete(sess.sessionId);
    }
    assert.equal(await readFile(targetFile, 'utf8'), 'line1\nline2\n');
    const cps = await rt.listCheckpoints(sess.sessionId);
    assert.equal(cps.length, 1);
    assert.equal(cps[0].fileCount, 1);
    assert.equal(cps[0].files[0].relPath, 'sample.txt');

    await rt.rollbackCheckpoint(cps[0].id);
    assert.equal(await readFile(targetFile, 'utf8'), 'line1\n');
  });
});
