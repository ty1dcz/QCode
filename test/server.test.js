import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

/**
 * Deterministic inline mock model conforming to Layer 1 `ModelClient` interface.
 * Supports optional tool calls and a gated turn for testing live steer/followup/abort.
 */
function createServerMockModel() {
  let gateResolver = null;
  let gateStartedResolver = null;
  let gateStartedPromise = null;

  const resetGate = () => {
    gateStartedPromise = new Promise((resolve) => {
      gateStartedResolver = resolve;
    });
  };
  resetGate();

  return {
    waitForGateStart: () => gateStartedPromise,
    releaseGate: () => {
      if (gateResolver) {
        gateResolver();
        gateResolver = null;
      }
    },
    async *stream({ messages, signal }) {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      const lastMsg = messages.at(-1);
      const lastTool = lastMsg && (lastMsg.role === 'tool' || lastMsg.role === 'toolResult') ? lastMsg : null;
      const text = lastUser?.content || '';

      if (text.includes('[[HOLD]]')) {
        if (gateStartedResolver) {
          gateStartedResolver();
          gateStartedResolver = null;
        }
        yield { type: 'text_delta', delta: 'holding...' };
        await new Promise((resolve) => {
          gateResolver = resolve;
          const onAbort = () => resolve();
          signal?.addEventListener('abort', onAbort, { once: true });
          if (signal?.aborted) resolve();
        });
        resetGate();
        const doneMsg = {
          role: 'assistant',
          content: signal?.aborted ? 'aborted' : 'holding...done',
          toolCalls: [],
          usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8, cachedTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
          stopReason: signal?.aborted ? 'aborted' : 'stop',
          timestamp: Date.now()
        };
        if (!signal?.aborted) {
          yield { type: 'text_delta', delta: 'done' };
        }
        yield { type: 'done', message: doneMsg };
        return;
      }

      if (text.includes('[[TOOL]]') && !lastTool) {
        const argsJson = JSON.stringify({ expression: '6*7' });
        yield { type: 'toolcall_delta', index: 0, id: 'call_calc_1', name: 'calculator', argumentsDelta: argsJson };
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call_calc_1', name: 'calculator', arguments: { expression: '6*7' } }],
            usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16, cachedTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
            stopReason: 'tool_calls',
            timestamp: Date.now()
          }
        };
        return;
      }

      const reply = lastTool
        ? `Tool result was: ${lastTool.content}`
        : `Echo: ${text}`;

      yield { type: 'text_delta', delta: reply.slice(0, 6) };
      yield { type: 'text_delta', delta: reply.slice(6) };
      yield {
        type: 'done',
        message: {
          role: 'assistant',
          content: reply,
          toolCalls: [],
          usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12, cachedTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
          stopReason: 'stop',
          timestamp: Date.now()
        }
      };
    }
  };
}

/**
 * Raw HTTP request helper that does NOT normalize path traversal segments.
 */
function rawGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: rawPath,
        method: 'GET'
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function parseSseEvents(rawText) {
  return rawText
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data:'))
    .map((block) => JSON.parse(block.slice(5).trim()));
}

async function createTestServer() {
  const sessionDir = await mkdtemp(path.join(tmpdir(), 'agent-server-test-'));
  const model = createServerMockModel();
  const config = loadConfig({
    port: 0,
    sessionStore: 'jsonl',
    sessionDir,
    enabledToolPacks: ['files', 'data']
  });
  const runtime = createAgentRuntime({
    config,
    model,
    workspaceRoot: REPO_ROOT,
    enabledPacks: ['files', 'data']
  });
  await runtime.init();
  const app = createAppServer({ runtime, config, publicDir: PUBLIC_DIR });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    app,
    model,
    sessionDir,
    port: addr.port,
    baseUrl,
    cleanup: async () => {
      model.releaseGate();
      await app.close();
      await rm(sessionDir, { recursive: true, force: true });
    }
  };
}

describe('HTTP Server integration', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup();
      ctx = null;
    }
  });

  it('serves health, tools, session CRUD, chat, history, and reset endpoints', async () => {
    ctx = await createTestServer();

    const healthRes = await fetch(`${ctx.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.sessionStore, 'jsonl');
    assert.equal('pgAvailable' in health, false);
    assert.ok(health.toolCount >= 4);

    const toolsRes = await fetch(`${ctx.baseUrl}/api/tools`);
    assert.equal(toolsRes.status, 200);
    const toolsData = await toolsRes.json();
    assert.ok(Array.isArray(toolsData.tools));
    assert.ok(toolsData.tools.some((t) => (typeof t === 'string' ? t : t.name) === 'calculator'));

    const createRes = await fetch(`${ctx.baseUrl}/api/sessions`, { method: 'POST' });
    assert.equal(createRes.status, 201);
    const { sessionId } = await createRes.json();
    assert.ok(sessionId);

    const chatRes = await fetch(`${ctx.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: 'Hello server' })
    });
    assert.equal(chatRes.status, 200);
    const chat = await chatRes.json();
    assert.equal(chat.answer, 'Echo: Hello server');
    assert.equal(chat.sessionId, sessionId);
    assert.ok(chat.leafId);

    const listRes = await fetch(`${ctx.baseUrl}/api/sessions`);
    assert.equal(listRes.status, 200);
    const list = await listRes.json();
    assert.ok(list.sessions.some((s) => s.sessionId === sessionId));

    const histRes = await fetch(`${ctx.baseUrl}/api/history?sessionId=${encodeURIComponent(sessionId)}`);
    assert.equal(histRes.status, 200);
    const hist = await histRes.json();
    assert.equal(hist.history.length, 2);
    assert.equal(hist.history[0].role, 'user');
    assert.equal(hist.history[1].role, 'assistant');
    assert.equal(hist.leafId, chat.leafId);

    const resetRes = await fetch(`${ctx.baseUrl}/api/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId })
    });
    assert.equal(resetRes.status, 200);
    assert.deepEqual(await resetRes.json(), { ok: true });

    const afterReset = await (await fetch(`${ctx.baseUrl}/api/history?sessionId=${encodeURIComponent(sessionId)}`)).json();
    assert.equal(afterReset.history.length, 0);
  });

  it('streams exact pi SSE event ordering on POST /api/chat/stream with tool execution', async () => {
    ctx = await createTestServer();
    const { sessionId } = await (await fetch(`${ctx.baseUrl}/api/sessions`, { method: 'POST' })).json();

    const streamRes = await fetch(`${ctx.baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: 'Compute [[TOOL]]' })
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') || '', /text\/event-stream/);

    const events = parseSseEvents(await streamRes.text());
    const types = events.map((e) => e.type);

    const expectedOrder = [
      'agent_start',
      'turn_start',
      'message_start',
      'message_end',
      'tool_execution_start',
      'tool_execution_end',
      'turn_end',
      'turn_start',
      'message_start',
      'message_update',
      'message_end',
      'turn_end',
      'agent_end',
      'done'
    ];

    let cursor = 0;
    for (const expectedType of expectedOrder) {
      const idx = types.indexOf(expectedType, cursor);
      assert.ok(idx >= 0, `Expected SSE event "${expectedType}" after index ${cursor}, got: ${JSON.stringify(types)}`);
      cursor = idx + 1;
    }

    const doneEvent = events.at(-1);
    assert.equal(doneEvent.type, 'done');
    assert.equal(doneEvent.sessionId, sessionId);
    assert.match(doneEvent.answer, /42/);
  });

  it('supports tree inspection, branch switching, fork, and compact endpoints', async () => {
    ctx = await createTestServer();
    const { sessionId } = await (await fetch(`${ctx.baseUrl}/api/sessions`, { method: 'POST' })).json();

    for (let i = 1; i <= 5; i += 1) {
      const r = await fetch(`${ctx.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, message: `Turn ${i}` })
      });
      assert.equal(r.status, 200);
    }

    const treeRes = await fetch(`${ctx.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/tree`);
    assert.equal(treeRes.status, 200);
    const tree = await treeRes.json();
    assert.equal(tree.sessionId, sessionId);
    assert.equal(tree.entries.length, 10);

    // Branch back to Turn 2 assistant entry.
    const targetEntry = tree.entries[3];
    const branchRes = await fetch(`${ctx.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leafId: targetEntry.id })
    });
    assert.equal(branchRes.status, 200);
    const branched = await branchRes.json();
    assert.equal(branched.leafId, targetEntry.id);
    assert.equal(branched.history.length, 4);

    // Switch back to latest leaf and compact.
    const latestEntry = tree.entries[9];
    await fetch(`${ctx.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leafId: latestEntry.id })
    });

    const compactRes = await fetch(`${ctx.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/compact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keepRecent: 4 })
    });
    assert.equal(compactRes.status, 200);
    const compacted = await compactRes.json();
    assert.equal(compacted.compacted, true);
    assert.equal(compacted.entry.type, 'compaction');

    // Fork from Turn 3 assistant entry.
    const forkRes = await fetch(`${ctx.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryId: tree.entries[5].id })
    });
    assert.equal(forkRes.status, 201);
    const forked = await forkRes.json();
    assert.notEqual(forked.sessionId, sessionId);
    assert.equal(forked.history.length, 6);
  });

  it('handles steer, followup, and abort when idle (409) and when active (202/200)', async () => {
    ctx = await createTestServer();
    const { sessionId } = await (await fetch(`${ctx.baseUrl}/api/sessions`, { method: 'POST' })).json();

    // Idle steer/followup return 409.
    const idleSteer = await fetch(`${ctx.baseUrl}/api/chat/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: 'Redirect!' })
    });
    assert.equal(idleSteer.status, 409);

    const idleFollow = await fetch(`${ctx.baseUrl}/api/chat/followup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: 'After!' })
    });
    assert.equal(idleFollow.status, 409);

    // Start a gated stream.
    const streamPromise = fetch(`${ctx.baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: '[[HOLD]] wait for me' })
    }).then((r) => r.text());

    await ctx.model.waitForGateStart();

    const activeSteer = await fetch(`${ctx.baseUrl}/api/chat/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: 'Urgent redirect' })
    });
    assert.equal(activeSteer.status, 202);
    const steerBody = await activeSteer.json();
    assert.equal(steerBody.queued, 'steering');

    const activeFollow = await fetch(`${ctx.baseUrl}/api/chat/followup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: 'Follow-up note' })
    });
    assert.equal(activeFollow.status, 202);
    const followBody = await activeFollow.json();
    assert.equal(followBody.queued, 'followUp');

    const abortRes = await fetch(`${ctx.baseUrl}/api/chat/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId })
    });
    assert.equal(abortRes.status, 200);
    const abortBody = await abortRes.json();
    assert.equal(abortBody.ok, true);

    const rawStream = await streamPromise;
    assert.ok(rawStream.length >= 0);
  });

  it('routes POST /api/chat/queue automatically between steering/followUp and switches queued mode', async () => {
    ctx = await createTestServer();
    const sessionId = 'queue-smart-1';

    const idleQueue = await fetch(`${ctx.baseUrl}/api/chat/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: '算了改成笑话' })
    });
    assert.equal(idleQueue.status, 409);

    const streamPromise = fetch(`${ctx.baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: '[[HOLD]] story time' })
    }).then((r) => r.text());
    await ctx.model.waitForGateStart();

    const steerRes = await fetch(`${ctx.baseUrl}/api/chat/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: '算了，改成讲笑话' })
    });
    assert.equal(steerRes.status, 202);
    const steerJson = await steerRes.json();
    assert.equal(steerJson.queued, 'steering');
    assert.equal(steerJson.source, 'rule');
    assert.equal(steerJson.counts.steering, 1);

    const followRes = await fetch(`${ctx.baseUrl}/api/chat/queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: '顺便再总结一下' })
    });
    assert.equal(followRes.status, 202);
    const followJson = await followRes.json();
    assert.equal(followJson.queued, 'followUp');
    assert.equal(followJson.source, 'rule');
    assert.equal(followJson.counts.followUp, 1);

    const switchRes = await fetch(`${ctx.baseUrl}/api/chat/queue/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, from: 'followUp', to: 'steering' })
    });
    assert.equal(switchRes.status, 200);
    const switchJson = await switchRes.json();
    assert.equal(switchJson.ok, true);
    assert.deepEqual(switchJson.counts, { steering: 2, followUp: 0 });

    await fetch(`${ctx.baseUrl}/api/chat/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId })
    });
    await streamPromise;
  });

  it('supports configuring Base URL, model, saved profiles, masking API keys, and testing /v1/models', async () => {
    // Ephemeral local OpenAI-compatible mock endpoint for GET /v1/models
    const mockProvider = http.createServer((req, res) => {
      if (req.url === '/v1/models' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-a' }, { id: 'mock-b' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => mockProvider.listen(0, '127.0.0.1', resolve));
    const providerPort = mockProvider.address().port;
    const providerUrl = `http://127.0.0.1:${providerPort}/v1`;

    try {
      ctx = await createTestServer();

      // Reject invalid URL protocol
      const badUrl = await fetch(`${ctx.baseUrl}/api/models`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl: 'file:///etc/passwd' })
      });
      assert.equal(badUrl.status, 400);

      // Test connection & discover remote models
      const testRes = await fetch(`${ctx.baseUrl}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl: providerUrl })
      });
      assert.equal(testRes.status, 200);
      const testJson = await testRes.json();
      assert.equal(testJson.ok, true);
      assert.deepEqual(testJson.models, ['mock-a', 'mock-b']);

      // Save profile with secret key & activate — response must NOT leak raw apiKey
      const saveRes = await fetch(`${ctx.baseUrl}/api/models/profiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Local Mock',
          baseUrl: providerUrl,
          model: 'mock-b',
          apiKey: 'sk-super-secret-9876',
          activate: true
        })
      });
      assert.equal(saveRes.status, 201);
      const saveText = await saveRes.text();
      assert.ok(!saveText.includes('sk-super-secret-9876'), 'Raw API key must never be returned over HTTP');
      const saveJson = JSON.parse(saveText);
      assert.equal(saveJson.model, 'mock-b');
      assert.equal(saveJson.baseUrl, providerUrl);
      assert.equal(saveJson.hasApiKey, true);
      assert.equal(saveJson.apiKeyMasked, 'sk-***9876');
      assert.equal(saveJson.profiles.length, 1);
      const profileId = saveJson.profile.id;

      // Switch model directly on same origin — preserves key
      const switchModel = await fetch(`${ctx.baseUrl}/api/models`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'mock-a' })
      });
      assert.equal(switchModel.status, 200);
      const switchJson = await switchModel.json();
      assert.equal(switchJson.model, 'mock-a');
      assert.equal(switchJson.hasApiKey, true);

      // Re-activate profile -> back to mock-b
      const reactivate = await fetch(`${ctx.baseUrl}/api/models/profiles/${profileId}/activate`, { method: 'POST' });
      assert.equal(reactivate.status, 200);
      assert.equal((await reactivate.json()).model, 'mock-b');

      // Delete profile
      const delRes = await fetch(`${ctx.baseUrl}/api/models/profiles/${profileId}`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      assert.equal((await delRes.json()).profiles.length, 0);
    } finally {
      await new Promise((resolve) => mockProvider.close(resolve));
    }
  });

  it('blocks path traversal attacks and never leaks package.json or source files', async () => {
    ctx = await createTestServer();

    const probes = [
      '/../package.json',
      '/public/%2e%2e/package.json',
      '/public/..%2fpackage.json',
      '/%2e%2e/src/server.js'
    ];

    for (const probe of probes) {
      const res = await rawGet(ctx.port, probe);
      assert.ok(
        res.status === 403 || res.status === 404,
        `Expected 403/404 for ${probe}, got ${res.status}`
      );
      assert.ok(!res.body.includes('"playwright-core"'), `Response leaked package.json for ${probe}`);
      assert.ok(!res.body.includes('createAppServer'), `Response leaked server.js for ${probe}`);
    }
  });
});
