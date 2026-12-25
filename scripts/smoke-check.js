#!/usr/bin/env node
// End-to-end HTTP smoke check using an isolated temp SESSION_DIR, local JSONL storage,
// a deterministic mock model, and an ephemeral port (never touches port 3000).
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createAssistantMessage, normalizeUsage } from '../src/ai/types.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

/**
 * Tiny deterministic mock model implementing ModelClient.stream().
 */
function createMockModel() {
  let callCounter = 0;

  return {
    async *stream({ messages = [], tools = [] }) {
      callCounter += 1;
      const last = messages[messages.length - 1];
      const hasCalc = tools.some((tool) => tool?.name === 'calculator');
      const lastText = typeof last?.content === 'string'
        ? last.content
        : Array.isArray(last?.content)
          ? last.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join(' ')
          : '';

      // If this is a follow-up after a tool result, summarize deterministically.
      if (last?.role === 'tool') {
        const answer = `Tool result received: ${String(last.content || '').trim()}`;
        yield { type: 'text_delta', delta: answer };
        yield {
          type: 'done',
          message: createAssistantMessage({
            content: answer,
            toolCalls: [],
            usage: normalizeUsage({ prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }),
            stopReason: 'stop'
          })
        };
        return;
      }

      // Trigger one deterministic tool call during the streaming test when available.
      if (hasCalc && /stream-tool-check/i.test(lastText)) {
        const toolCallId = `mock_tc_${callCounter}`;
        yield {
          type: 'toolcall_delta',
          index: 0,
          id: toolCallId,
          name: 'calculator',
          argumentsDelta: '{"expression":"6*7"}'
        };
        yield {
          type: 'done',
          message: createAssistantMessage({
            content: '',
            toolCalls: [{ id: toolCallId, name: 'calculator', arguments: { expression: '6*7' } }],
            usage: normalizeUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }),
            stopReason: 'toolUse'
          })
        };
        return;
      }

      const chunks = ['Mock reply #', String(callCounter), ': ', lastText.slice(0, 48)];
      const fullText = chunks.join('');
      for (const delta of chunks) {
        yield { type: 'text_delta', delta };
      }
      yield {
        type: 'done',
        message: createAssistantMessage({
          content: fullText,
          toolCalls: [],
          usage: normalizeUsage({ prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }),
          stopReason: 'stop'
        })
      };
    }
  };
}

/**
 * Parse SSE response text into JSON event objects.
 * @param {string} raw
 * @returns {any[]}
 */
function parseSseEvents(raw) {
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    events.push(JSON.parse(payload));
  }
  return events;
}

/**
 * Run one named check and record pass/fail without aborting remaining checks unexpectedly.
 * @param {Array<{ name: string, ok: boolean, detail?: string }>} results
 * @param {string} name
 * @param {() => Promise<string | void>} fn
 */
async function check(results, name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail || '' });
  } catch (err) {
    results.push({ name, ok: false, detail: err?.message || String(err) });
  }
}

async function main() {
  const tempSessionDir = await mkdtemp(path.join(os.tmpdir(), 'agent-smoke-'));
  const results = [];
  let app = null;

  try {
    const config = loadConfig({
      port: 0,
      openAiApiKey: 'mock-key-for-smoke-check',
      sessionStore: 'sqlite',
      sqliteDbPath: path.join(tempSessionDir, 'q.db'),
      sessionDir: tempSessionDir,
      enabledToolPacks: 'data',
      workspaceRoot: REPO_ROOT
    });

    const runtime = createAgentRuntime({
      config,
      model: createMockModel(),
      workspaceRoot: REPO_ROOT,
      enabledPacks: 'data'
    });
    await runtime.init();

    app = createAppServer({ runtime, config, publicDir: PUBLIC_DIR });
    const server = app.server;

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    const addr = server.address();
    assert.ok(addr && typeof addr === 'object', 'Server failed to bind ephemeral port');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    let sessionId = '';
    let firstEntryId = '';
    let forkedSessionId = '';

    await check(results, 'GET /api/health', async () => {
      const res = await fetch(`${baseUrl}/api/health`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.sessionStore, 'sqlite');
      return `status=${res.status}, tools=${body.toolCount}`;
    });

    await check(results, 'GET /api/tools', async () => {
      const res = await fetch(`${baseUrl}/api/tools`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(Array.isArray(body.tools) && body.tools.length > 0, 'Expected non-empty tools list');
      const names = body.tools.map((t) => (typeof t === 'string' ? t : t?.name));
      assert.ok(names.includes('calculator'), 'Expected calculator tool in data pack');
      return `status=${res.status}, count=${body.tools.length}`;
    });

    await check(results, 'POST /api/sessions & GET /api/sessions', async () => {
      const createRes = await fetch(`${baseUrl}/api/sessions`, { method: 'POST' });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.ok(created.sessionId, 'Expected sessionId from POST /api/sessions');
      sessionId = created.sessionId;

      const listRes = await fetch(`${baseUrl}/api/sessions`);
      assert.equal(listRes.status, 200);
      const listed = await listRes.json();
      assert.ok(Array.isArray(listed.sessions), 'Expected sessions array');
      return `created=${sessionId}, list=${listed.sessions.length}`;
    });

    await check(results, 'POST /api/chat', async () => {
      const res = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, message: 'hello smoke check' })
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.sessionId, sessionId);
      assert.ok(typeof body.answer === 'string' && body.answer.includes('Mock reply'), `Unexpected answer: ${body.answer}`);
      assert.ok(body.leafId, 'Expected leafId');
      return `status=${res.status}, leaf=${String(body.leafId).slice(0, 10)}`;
    });

    await check(results, 'POST /api/chat/stream (SSE + tool call)', async () => {
      const res = await fetch(`${baseUrl}/api/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, message: 'stream-tool-check 6*7' })
      });
      assert.equal(res.status, 200);
      const contentType = res.headers.get('content-type') || '';
      assert.ok(contentType.includes('text/event-stream'), `Expected SSE content-type, got ${contentType}`);
      const raw = await res.text();
      const events = parseSseEvents(raw);
      const types = new Set(events.map((e) => e.type));
      assert.ok(types.has('agent_start'), 'Missing agent_start event');
      assert.ok(types.has('message_update'), 'Missing message_update event');
      assert.ok(types.has('tool_execution_start'), 'Missing tool_execution_start event');
      assert.ok(types.has('tool_execution_end'), 'Missing tool_execution_end event');
      assert.ok(types.has('done'), 'Missing done event');
      return `events=${events.length}, toolRounds=${events.find((e) => e.type === 'done')?.toolRounds}`;
    });

    await check(results, 'GET /api/sessions/:id/tree', async () => {
      // Add a couple more quick turns so compaction has safe boundaries to prune.
      for (let i = 1; i <= 5; i += 1) {
        const turnRes = await fetch(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, message: `extra turn ${i}` })
        });
        assert.equal(turnRes.status, 200);
      }

      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/tree`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.sessionId, sessionId);
      assert.ok(Array.isArray(body.entries) && body.entries.length >= 6, 'Expected tree entries');
      firstEntryId = body.entries[0].id;
      return `entries=${body.entries.length}, leaf=${String(body.leafId).slice(0, 10)}`;
    });

    await check(results, 'POST /api/sessions/:id/compact', async () => {
      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/compact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keepRecent: 4 })
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(typeof body.compacted, 'boolean');
      assert.equal(body.compacted, true, 'Expected session to compact with >= 14 entries and keepRecent=4');
      assert.ok(body.entry && body.entry.type === 'compaction', 'Expected compaction entry');
      return `compacted=${body.compacted}, keptHistory=${body.history?.length ?? 0}`;
    });

    await check(results, 'POST /api/sessions/:id/fork', async () => {
      assert.ok(firstEntryId, 'Missing entryId from tree check');
      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entryId: firstEntryId })
      });
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.ok(body.sessionId && body.sessionId !== sessionId, 'Expected distinct forked sessionId');
      forkedSessionId = body.sessionId;
      return `forked=${forkedSessionId}, history=${body.history?.length ?? 0}`;
    });

    await check(results, 'Path traversal guard', async () => {
      const res1 = await fetch(`${baseUrl}/../package.json`);
      const res2 = await fetch(`${baseUrl}/%2e%2e/package.json`);
      const res3 = await fetch(`${baseUrl}/public/%2e%2e/%2e%2e/package.json`);
      for (const [label, res] of [['/../package.json', res1], ['/%2e%2e/package.json', res2], ['/public/%2e%2e/%2e%2e/package.json', res3]]) {
        assert.ok(res.status === 403 || res.status === 404, `Expected 403/404 for ${label}, got ${res.status}`);
      }
      return `statuses=${res1.status},${res2.status},${res3.status}`;
    });
  } catch (err) {
    results.push({ name: 'Smoke check setup', ok: false, detail: err?.message || String(err) });
  } finally {
    if (app?.close) {
      await app.close().catch(() => {});
    }
    await rm(tempSessionDir, { recursive: true, force: true }).catch(() => {});
  }

  console.log('\n=== Smoke Check Report ===');
  let failures = 0;
  for (const item of results) {
    const badge = item.ok ? '[PASS]' : '[FAIL]';
    console.log(`${badge} ${item.name}${item.detail ? ` (${item.detail})` : ''}`);
    if (!item.ok) failures += 1;
  }
  console.log(`\nSummary: ${results.length - failures}/${results.length} passed`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  process.stderr.write(`Fatal smoke check error: ${err?.message || err}\n`);
  process.exitCode = 1;
});
