import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { ModelClient } from '../src/ai/model-client.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
import { createMockModel } from './mock-model.js';

const tempDirs = [];
const cleanups = [];

async function makeTempDir(prefix = 'wave2-test-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn();
    } catch {
      // Best-effort cleanup.
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/**
 * Start an isolated AgentRuntime + HTTP server using a fresh temp dir and SQLite DB.
 */
async function startIsolatedServer({
  workspaceRoot,
  dbPath,
  model,
  permissionMode = 'auto',
  enabledPacks = 'all',
  extraConfig = {}
} = {}) {
  const root = workspaceRoot || await makeTempDir();
  const resolvedDbPath = dbPath || path.join(root, 'test-q.db');
  const cfg = loadConfig({
    workspaceRoot: root,
    sessionStore: 'sqlite',
    sqliteDbPath: resolvedDbPath,
    sessionDir: path.join(root, '.agent-sessions'),
    outputDir: 'outputs',
    permissionMode,
    enabledToolPacks: enabledPacks,
    ...extraConfig
  });

  const runtime = createAgentRuntime({
    config: cfg,
    workspaceRoot: root,
    appRoot: root,
    enabledPacks,
    model: model || createMockModel(['ok'])
  });
  await runtime.init();

  const app = createAppServer({ runtime, config: cfg, publicDir: root });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.close();
  };
  cleanups.push(close);

  return { root, dbPath: resolvedDbPath, runtime, server: app.server, port, baseUrl, close };
}

async function apiJson(baseUrl, method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, ok: res.ok, body: json };
}

async function streamSse(baseUrl, urlPath, body, onEvent) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  assert.equal(res.status, 200, `Expected SSE 200 for ${urlPath}`);
  assert.ok(res.body, 'SSE response must have a readable body');

  const events = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const flushFrames = async () => {
    let sepIdx = buffer.indexOf('\n\n');
    while (sepIdx >= 0) {
      const frame = buffer.slice(0, sepIdx);
      buffer = buffer.slice(sepIdx + 2);
      for (const line of frame.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        const event = JSON.parse(raw);
        events.push(event);
        if (typeof onEvent === 'function') {
          await onEvent(event);
        }
      }
      sepIdx = buffer.indexOf('\n\n');
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    await flushFrames();
  }
  buffer += decoder.decode().replace(/\r\n/g, '\n');
  if (buffer.trim()) {
    buffer += '\n\n';
    await flushFrames();
  }
  return events;
}

function findHookedTool(runtime, name) {
  const tool = runtime._hookedTools.find((t) => t.name === name);
  assert.ok(tool, `Expected hooked tool "${name}" to exist`);
  return tool;
}

async function readHttpBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function listenHttpServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const close = () => new Promise((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
  });
  cleanups.push(close);
  return { server, port, url: `http://127.0.0.1:${port}`, close };
}

/**
 * Create a session populated with multiple user/assistant turns via `POST /api/chat`.
 */
async function populateSession(baseUrl, sessionId, turnCount, filler = '') {
  for (let i = 1; i <= turnCount; i += 1) {
    const res = await apiJson(baseUrl, 'POST', '/api/chat', {
      sessionId,
      message: `Turn ${i} request: remember decision-${i} ${filler}`.trim()
    });
    assert.equal(res.status, 200);
  }
}

/**
 * Save and restore specified environment variables around an async callback.
 */
async function withEnv(overrides, fn) {
  const saved = new Map();
  for (const [key, val] of Object.entries(overrides)) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, prev] of saved.entries()) {
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  }
}

describe('Wave-2: LLM Smart Compaction', () => {
  it('POST /api/sessions/:id/compact uses mock LLM stream -> source: "llm" and structured summary', async () => {
    const structuredSummary = [
      '## 目标',
      '- 实现智能上下文压缩测试',
      '## 已完成与改动文件',
      '- src/runtime/compactor.js',
      '## 关键决策与约束',
      '- 必须保留最近的工具调用配对',
      '## 待解决 / 下一步',
      '- 验证自动压缩事件'
    ].join('\n');

    const model = createMockModel([
      'Reply 1', 'Reply 2', 'Reply 3', 'Reply 4', 'Reply 5',
      structuredSummary
    ]);
    const { baseUrl } = await startIsolatedServer({ model });
    const sessionId = 'compact-llm-session';
    await populateSession(baseUrl, sessionId, 5);

    const res = await apiJson(baseUrl, 'POST', `/api/sessions/${sessionId}/compact`, {
      keepRecent: 2
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.compacted, true);
    assert.equal(res.body.source, 'llm');
    assert.ok(res.body.entry, 'Expected compaction entry');
    assert.equal(res.body.entry.summary, structuredSummary);
    assert.match(res.body.entry.summary, /## 目标/);
    assert.match(res.body.entry.summary, /## 已完成与改动文件/);
    assert.match(res.body.entry.summary, /## 关键决策与约束/);
    assert.match(res.body.entry.summary, /## 待解决 \/ 下一步/);
    assert.equal(model.getCallCount(), 6);
  });

  it('POST /api/sessions/:id/compact falls back to source: "extractive" when model fails', async () => {
    const model = createMockModel([
      'Reply 1', 'Reply 2', 'Reply 3', 'Reply 4', 'Reply 5',
      { error: new Error('503 Service Unavailable') }
    ]);
    const { baseUrl } = await startIsolatedServer({ model });
    const sessionId = 'compact-fallback-session';
    await populateSession(baseUrl, sessionId, 5);

    const res = await apiJson(baseUrl, 'POST', `/api/sessions/${sessionId}/compact`, {
      keepRecent: 2
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.compacted, true);
    assert.equal(res.body.source, 'extractive');
    assert.ok(res.body.warning, 'Expected fallback warning');
    assert.match(res.body.entry.summary, /## 目标/);
    assert.match(res.body.entry.summary, /压缩了/);
  });

  it('POST /api/sessions/:id/compact falls back to source: "extractive" when model has no API key (non-loopback)', async () => {
    const noKeyClient = new ModelClient({
      apiKey: '',
      baseUrl: 'https://api.example.invalid/v1',
      model: 'gpt-4o-mini'
    });
    const { baseUrl, runtime } = await startIsolatedServer({ model: createMockModel(['r1', 'r2', 'r3', 'r4', 'r5']) });
    const sessionId = 'compact-nokey-session';
    await populateSession(baseUrl, sessionId, 5);

    runtime.model = noKeyClient;
    const res = await apiJson(baseUrl, 'POST', `/api/sessions/${sessionId}/compact`, {
      keepRecent: 2
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.compacted, true);
    assert.equal(
      res.body.source,
      'extractive',
      `Expected extractive fallback when ModelClient has no API key, got source="${res.body.source}" summary=${JSON.stringify(res.body.entry?.summary)}`
    );
  });

  it('POST /api/sessions/:id/compact with useLlm: false uses extractive directly without calling model', async () => {
    const model = createMockModel(['r1', 'r2', 'r3', 'r4', 'r5']);
    const { baseUrl } = await startIsolatedServer({ model });
    const sessionId = 'compact-extractive-direct';
    await populateSession(baseUrl, sessionId, 5);
    const callsBefore = model.getCallCount();

    const res = await apiJson(baseUrl, 'POST', `/api/sessions/${sessionId}/compact`, {
      keepRecent: 2,
      useLlm: false
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.compacted, true);
    assert.equal(res.body.source, 'extractive');
    assert.equal(model.getCallCount(), callsBefore, 'Model must not be called when useLlm: false');
    assert.match(res.body.entry.summary, /## 目标/);
    assert.match(res.body.entry.summary, /压缩了/);
  });

  it('emits auto_compact SSE event in runStream when compactThreshold is exceeded', async () => {
    const model = createMockModel([
      'Ack 1', 'Ack 2', 'Ack 3', 'Ack 4', 'Ack 5',
      '## 目标\n- 自动压缩\n## 已完成与改动文件\n- 无\n## 关键决策与约束\n- 无\n## 待解决 / 下一步\n- 继续',
      'Final answer after auto compact'
    ]);
    const { baseUrl } = await startIsolatedServer({
      model,
      extraConfig: {
        contextWindowTokens: 4096,
        compactTokenThreshold: 200,
        keepRecentMessages: 2,
        maxContextMessages: 60
      }
    });
    const sessionId = 'auto-compact-stream';
    const filler = 'context-payload-'.repeat(25);
    await populateSession(baseUrl, sessionId, 3, filler);

    const events = await streamSse(baseUrl, '/api/chat/stream', {
      sessionId,
      message: 'Trigger auto compaction now'
    });
    const autoCompactEvent = events.find((e) => e.type === 'auto_compact');
    assert.ok(autoCompactEvent, `Expected auto_compact SSE event, saw: ${events.map((e) => e.type).join(', ')}`);
    assert.ok(['llm', 'extractive'].includes(autoCompactEvent.source));
    assert.ok(autoCompactEvent.estimatedTokens >= autoCompactEvent.tokenThreshold);
    assert.ok(events.some((e) => e.type === 'done'));
  });
});

describe('Wave-2: Multi-Provider Web Search', () => {
  it('GET/POST /api/search/config persists in SQLite, redacts keys, and supports clear*Key', async () => {
    await withEnv({
      TAVILY_API_KEY: undefined,
      BRAVE_API_KEY: undefined,
      SERPER_API_KEY: undefined,
      SEARXNG_BASE_URL: undefined
    }, async () => {
      const root = await makeTempDir();
      const dbPath = path.join(root, 'search-cfg.db');
      const first = await startIsolatedServer({ workspaceRoot: root, dbPath });

      const tavilySecret = 'tvly-super-secret-token-1234';
      const braveSecret = 'BSA-super-secret-token-5678';
      const serperSecret = 'serp-super-secret-token-9012';

      const initial = await apiJson(first.baseUrl, 'GET', '/api/search/config');
      assert.equal(initial.status, 200);
      assert.equal(initial.body.provider, 'auto');
      assert.equal(initial.body.resolvedProvider, 'duckduckgo');

      const updateRes = await apiJson(first.baseUrl, 'POST', '/api/search/config', {
        provider: 'brave',
        tavilyApiKey: tavilySecret,
        braveApiKey: braveSecret,
        serperApiKey: serperSecret,
        searxngUrl: 'https://searx.example.com/'
      });
      assert.equal(updateRes.status, 200);
      assert.equal(updateRes.body.provider, 'brave');
      assert.equal(updateRes.body.resolvedProvider, 'brave');
      assert.equal(updateRes.body.hasTavilyApiKey, true);
      assert.equal(updateRes.body.hasBraveApiKey, true);
      assert.equal(updateRes.body.hasSerperApiKey, true);
      assert.equal(updateRes.body.searxngUrl, 'https://searx.example.com');

      const serialized = JSON.stringify(updateRes.body);
      assert.equal(serialized.includes(tavilySecret), false, 'Raw Tavily key must never be returned');
      assert.equal(serialized.includes(braveSecret), false, 'Raw Brave key must never be returned');
      assert.equal(serialized.includes(serperSecret), false, 'Raw Serper key must never be returned');

      await first.close();

      // Reopen against the same SQLite DB and verify persistence + redaction.
      const second = await startIsolatedServer({ workspaceRoot: root, dbPath });
      const persisted = await apiJson(second.baseUrl, 'GET', '/api/search/config');
      assert.equal(persisted.status, 200);
      assert.equal(persisted.body.provider, 'brave');
      assert.equal(persisted.body.hasTavilyApiKey, true);
      assert.equal(persisted.body.hasBraveApiKey, true);
      assert.equal(persisted.body.hasSerperApiKey, true);
      assert.equal(persisted.body.searxngUrl, 'https://searx.example.com');
      const persistedText = JSON.stringify(persisted.body);
      assert.equal(persistedText.includes(tavilySecret), false);
      assert.equal(persistedText.includes(braveSecret), false);
      assert.equal(persistedText.includes(serperSecret), false);

      // Clear individual keys and SearXNG URL.
      const cleared = await apiJson(second.baseUrl, 'POST', '/api/search/config', {
        provider: 'auto',
        clearTavilyApiKey: true,
        clearBraveApiKey: true,
        clearSerperApiKey: true,
        clearSearxngUrl: true
      });
      assert.equal(cleared.status, 200);
      assert.equal(cleared.body.hasTavilyApiKey, false);
      assert.equal(cleared.body.hasBraveApiKey, false);
      assert.equal(cleared.body.hasSerperApiKey, false);
      assert.equal(cleared.body.searxngUrl, '');
      assert.equal(cleared.body.resolvedProvider, 'duckduckgo');
    });
  });

  it('web_search calls mocked globalThis.fetch across tavily, brave, serper, searxng, duckduckgo', async () => {
    await withEnv({
      TAVILY_API_KEY: undefined,
      BRAVE_API_KEY: undefined,
      SERPER_API_KEY: undefined,
      SEARXNG_BASE_URL: undefined
    }, async () => {
      const { runtime, baseUrl } = await startIsolatedServer();
      const cfgRes = await apiJson(baseUrl, 'POST', '/api/search/config', {
        tavilyApiKey: 'tvly-mock-key-1111',
        braveApiKey: 'brave-mock-key-2222',
        serperApiKey: 'serper-mock-key-3333',
        searxngUrl: 'https://searx.local.test'
      });
      assert.equal(cfgRes.status, 200);

      const webSearch = findHookedTool(runtime, 'web_search');
      const originalFetch = globalThis.fetch;
      const recorded = [];

      globalThis.fetch = async (input, init = {}) => {
        const url = typeof input === 'string' ? input : String(input?.url ?? input);
        recorded.push({ url, method: init.method || 'GET', headers: init.headers || {}, body: init.body });

        if (url.startsWith('https://api.tavily.com/search')) {
          return new Response(JSON.stringify({
            results: [{ title: 'Tavily Hit', url: 'https://tavily.example/1', content: 'Tavily snippet' }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.startsWith('https://api.search.brave.com/res/v1/web/search')) {
          return new Response(JSON.stringify({
            web: { results: [{ title: 'Brave Hit', url: 'https://brave.example/1', description: 'Brave snippet' }] }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.startsWith('https://google.serper.dev/search')) {
          return new Response(JSON.stringify({
            organic: [{ title: 'Serper Hit', link: 'https://serper.example/1', snippet: 'Serper snippet' }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.startsWith('https://searx.local.test/search')) {
          return new Response(JSON.stringify({
            results: [{ title: 'SearXNG Hit', url: 'https://searx.example/1', content: 'SearXNG snippet' }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.startsWith('https://api.duckduckgo.com/')) {
          return new Response(JSON.stringify({
            Heading: 'DDG Hit',
            AbstractURL: 'https://ddg.example/1',
            AbstractText: 'DDG abstract',
            RelatedTopics: []
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error(`Unexpected fetch URL in web_search test: ${url}`);
      };

      try {
        const cases = [
          { provider: 'tavily', expectedTitle: 'Tavily Hit', expectedUrlPart: 'api.tavily.com/search' },
          { provider: 'brave', expectedTitle: 'Brave Hit', expectedUrlPart: 'api.search.brave.com/res/v1/web/search' },
          { provider: 'serper', expectedTitle: 'Serper Hit', expectedUrlPart: 'google.serper.dev/search' },
          { provider: 'searxng', expectedTitle: 'SearXNG Hit', expectedUrlPart: 'searx.local.test/search' },
          { provider: 'duckduckgo', expectedTitle: 'DDG Hit', expectedUrlPart: 'api.duckduckgo.com/' }
        ];

        for (const c of cases) {
          const result = await webSearch.execute(
            { query: `test ${c.provider}`, provider: c.provider, maxResults: 3 },
            { cwd: runtime.workspaceRoot, sessionId: 'ws-test' }
          );
          assert.equal(result.isError, false, `Expected ${c.provider} to succeed: ${result.content}`);
          assert.equal(result.details.provider, c.provider);
          assert.equal(result.details.count, 1);
          assert.equal(result.details.results[0].title, c.expectedTitle);
          assert.ok(recorded.some((r) => r.url.includes(c.expectedUrlPart)), `Expected fetch to ${c.expectedUrlPart}`);
        }
      } finally {
        globalThis.fetch = originalFetch;
      }

      // Check auth headers sent to keyed providers.
      const tavilyCall = recorded.find((r) => r.url.includes('api.tavily.com/search'));
      assert.equal(tavilyCall.headers.Authorization, 'Bearer tvly-mock-key-1111');
      const braveCall = recorded.find((r) => r.url.includes('api.search.brave.com'));
      assert.equal(braveCall.headers['X-Subscription-Token'], 'brave-mock-key-2222');
      const serperCall = recorded.find((r) => r.url.includes('google.serper.dev'));
      assert.equal(serperCall.headers['X-API-KEY'], 'serper-mock-key-3333');
    });
  });
});

describe('Wave-2: Model Capabilities, Dynamic Context Window & Usage/Cost Tracker', () => {
  it('GET/POST /api/models/meta persists contextWindowTokens override and reflects immediately in /api/health & /api/models', async () => {
    const root = await makeTempDir();
    const dbPath = path.join(root, 'model-meta.db');
    const first = await startIsolatedServer({
      workspaceRoot: root,
      dbPath,
      extraConfig: { openAiModel: 'gpt-4o-mini' }
    });

    const metaBefore = await apiJson(first.baseUrl, 'GET', '/api/models/meta');
    assert.equal(metaBefore.status, 200);
    assert.ok(metaBefore.body.presets['gpt-4o-mini']);

    const setRes = await apiJson(first.baseUrl, 'POST', '/api/models/meta', {
      model: 'gpt-4o-mini',
      contextWindowTokens: 65536,
      supportsThinking: true,
      inputPricePer1M: 1.0,
      outputPricePer1M: 4.0,
      cachedPricePer1M: 0.5
    });
    assert.equal(setRes.status, 200);
    assert.equal(setRes.body.ok, true);
    assert.equal(setRes.body.modelMeta.contextWindowTokens, 65536);
    assert.equal(setRes.body.modelMeta.hasOverride, true);

    const health = await apiJson(first.baseUrl, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.contextWindowTokens, 65536);
    assert.equal(health.body.modelMeta.contextWindowTokens, 65536);

    const models = await apiJson(first.baseUrl, 'GET', '/api/models');
    assert.equal(models.status, 200);
    assert.equal(models.body.modelMeta.contextWindowTokens, 65536);
    assert.equal(models.body.modelsMeta.overrides['gpt-4o-mini'].contextWindowTokens, 65536);

    await first.close();

    // Verify override persists across runtime reopen.
    const second = await startIsolatedServer({
      workspaceRoot: root,
      dbPath,
      extraConfig: { openAiModel: 'gpt-4o-mini' }
    });
    const healthAfter = await apiJson(second.baseUrl, 'GET', '/api/health');
    assert.equal(healthAfter.status, 200);
    assert.equal(healthAfter.body.contextWindowTokens, 65536);
  });

  it('GET /api/usage aggregates runStream token usage and USD cost across models, days, and sessions', async () => {
    const model = createMockModel([
      {
        content: 'First answer',
        usage: { prompt_tokens: 1_000_000, completion_tokens: 500_000, prompt_tokens_details: { cached_tokens: 0 } }
      },
      {
        content: 'Second answer',
        usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, prompt_tokens_details: { cached_tokens: 500_000 } }
      }
    ]);
    const { baseUrl } = await startIsolatedServer({
      model,
      extraConfig: { openAiModel: 'gpt-4o-mini' }
    });

    // Set deterministic pricing for both models.
    const p1 = await apiJson(baseUrl, 'POST', '/api/models/meta', {
      model: 'gpt-4o-mini',
      inputPricePer1M: 0.2,
      outputPricePer1M: 0.8,
      cachedPricePer1M: 0.1
    });
    assert.equal(p1.status, 200);

    const p2 = await apiJson(baseUrl, 'POST', '/api/models/meta', {
      model: 'gpt-4o',
      inputPricePer1M: 2.0,
      outputPricePer1M: 10.0,
      cachedPricePer1M: 1.0
    });
    assert.equal(p2.status, 200);

    // Run turn 1 in session A with gpt-4o-mini -> cost = 1.0*0.2 + 0.5*0.8 = 0.6
    await streamSse(baseUrl, '/api/chat/stream', { sessionId: 'usage-s1', message: 'hi 1' });

    // Switch to gpt-4o and run turn 2 in session B -> cost = 0.5*2.0 + 0.5*1.0 + 1.0*10.0 = 11.5
    const switchRes = await apiJson(baseUrl, 'POST', '/api/models', { model: 'gpt-4o' });
    assert.equal(switchRes.status, 200);
    await streamSse(baseUrl, '/api/chat/stream', { sessionId: 'usage-s2', message: 'hi 2' });

    const summary = await apiJson(baseUrl, 'GET', '/api/usage?days=7');
    assert.equal(summary.status, 200);
    assert.equal(summary.body.totals.calls, 2);
    assert.equal(summary.body.totals.promptTokens, 2_000_000);
    assert.equal(summary.body.totals.completionTokens, 1_500_000);
    assert.equal(summary.body.totals.cachedTokens, 500_000);
    assert.equal(summary.body.totals.totalTokens, 3_500_000);
    assert.ok(Math.abs(summary.body.totals.estimatedCostUsd - 12.1) < 1e-6, `Expected $12.10, got ${summary.body.totals.estimatedCostUsd}`);

    assert.equal(summary.body.byDay.length, 1);
    assert.equal(summary.body.byModel.length, 2);
    assert.equal(summary.body.bySession.length, 2);

    const miniRow = summary.body.byModel.find((m) => m.model === 'gpt-4o-mini');
    const oRow = summary.body.byModel.find((m) => m.model === 'gpt-4o');
    assert.ok(miniRow && Math.abs(miniRow.estimatedCostUsd - 0.6) < 1e-6);
    assert.ok(oRow && Math.abs(oRow.estimatedCostUsd - 11.5) < 1e-6);

    const filtered = await apiJson(baseUrl, 'GET', '/api/usage?days=7&sessionId=usage-s1');
    assert.equal(filtered.status, 200);
    assert.equal(filtered.body.totals.calls, 1);
    assert.equal(filtered.body.bySession.length, 1);
    assert.equal(filtered.body.bySession[0].sessionId, 'usage-s1');
  });
});

describe('Wave-2: Remote MCP (Streamable HTTP & SSE)', () => {
  it('supports HTTP MCP CRUD, header redaction/preservation, SSRF blocking, connect, tool call, disconnect, delete', async () => {
    const receivedAuthHeaders = [];
    const seenMethods = [];
    const sessionIdValue = 'mock-mcp-sess-1';

    const mockMcp = await listenHttpServer(async (req, res) => {
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405);
        res.end();
        return;
      }
      receivedAuthHeaders.push(req.headers.authorization || '');
      const bodyText = await readHttpBody(req);
      const rpc = JSON.parse(bodyText);
      seenMethods.push(rpc.method);

      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }

      let result;
      if (rpc.method === 'initialize') {
        result = {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-http-mcp', version: '1.0.0' }
        };
      } else if (rpc.method === 'tools/list') {
        result = {
          tools: [
            {
              name: 'echo_sum',
              description: 'Echo message and sum a + b',
              inputSchema: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  a: { type: 'number' },
                  b: { type: 'number' }
                },
                required: ['message']
              }
            }
          ]
        };
      } else if (rpc.method === 'tools/call') {
        const args = rpc.params?.arguments || {};
        const total = (Number(args.a) || 0) + (Number(args.b) || 0);
        result = {
          content: [{ type: 'text', text: `${args.message}:${total}` }],
          isError: false
        };
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } }));
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sessionIdValue
      });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    });

    const { baseUrl, runtime } = await startIsolatedServer();
    const secretToken = 'Bearer mcp-top-secret-xyz-999';

    // Block metadata IP and file:// URLs.
    const blockedMeta = await apiJson(baseUrl, 'POST', '/api/mcp/servers', {
      name: 'blocked-meta',
      transport: 'http',
      url: 'http://169.254.169.254/latest/meta-data/'
    });
    assert.equal(blockedMeta.status, 400);

    const blockedFile = await apiJson(baseUrl, 'POST', '/api/mcp/servers', {
      name: 'blocked-file',
      transport: 'http',
      url: 'file:///etc/passwd'
    });
    assert.equal(blockedFile.status, 400);

    // Create remote HTTP MCP server with secret headers (omit id -> 201 Created).
    const created = await apiJson(baseUrl, 'POST', '/api/mcp/servers', {
      name: 'Remote Math',
      transport: 'http',
      url: `${mockMcp.url}/mcp`,
      headers: {
        Authorization: secretToken,
        'X-Custom-Tenant': 'acme-secret'
      }
    });
    assert.equal(created.status, 201);
    const serverId = created.body.server.id;
    assert.ok(serverId);
    assert.equal(created.body.server.transport, 'http');
    assert.deepEqual(created.body.server.headerKeys, ['Authorization', 'X-Custom-Tenant']);
    assert.equal(JSON.stringify(created.body).includes('mcp-top-secret-xyz-999'), false);
    assert.equal(JSON.stringify(created.body).includes('acme-secret'), false);
    assert.equal(created.body.server.connected, false);

    // Update name while omitting headers -> existing headers must be preserved.
    const updated = await apiJson(baseUrl, 'POST', '/api/mcp/servers', {
      id: serverId,
      name: 'Remote Math Renamed',
      transport: 'http',
      url: `${mockMcp.url}/mcp`
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.server.name, 'Remote Math Renamed');
    assert.deepEqual(updated.body.server.headerKeys, ['Authorization', 'X-Custom-Tenant']);

    // Explicitly connect & verify registered mcp__* tool.
    const connected = await apiJson(baseUrl, 'POST', `/api/mcp/servers/${serverId}/connect`);
    assert.equal(connected.status, 200);
    assert.equal(connected.body.server.connected, true);
    assert.equal(connected.body.server.toolCount, 1);
    const registeredName = connected.body.server.tools[0].registeredName;
    assert.match(registeredName, /^mcp__.*__echo_sum$/);
    assert.ok(receivedAuthHeaders.every((h) => h === secretToken), 'Preserved Authorization header must be sent');

    const toolsRes = await apiJson(baseUrl, 'GET', '/api/tools');
    assert.equal(toolsRes.status, 200);
    assert.ok(toolsRes.body.tools.includes(registeredName));

    // Call the registered MCP tool.
    const mcpTool = findHookedTool(runtime, registeredName);
    const callResult = await mcpTool.execute(
      { message: 'sum', a: 17, b: 25 },
      { cwd: runtime.workspaceRoot, sessionId: 'mcp-test' }
    );
    assert.equal(callResult.isError, false);
    assert.equal(callResult.content, 'sum:42');

    // Disconnect -> tool unregistered.
    const disc = await apiJson(baseUrl, 'POST', `/api/mcp/servers/${serverId}/disconnect`);
    assert.equal(disc.status, 200);
    const toolsAfterDisc = await apiJson(baseUrl, 'GET', '/api/tools');
    assert.equal(toolsAfterDisc.body.tools.includes(registeredName), false);

    // Delete -> removed from list.
    const del = await apiJson(baseUrl, 'DELETE', `/api/mcp/servers/${serverId}`);
    assert.equal(del.status, 200);
    assert.equal(del.body.deleted, true);

    const listAfterDel = await apiJson(baseUrl, 'GET', '/api/mcp/servers');
    assert.equal(listAfterDel.body.servers.length, 0);
    assert.ok(seenMethods.includes('initialize'));
    assert.ok(seenMethods.includes('tools/list'));
    assert.ok(seenMethods.includes('tools/call'));
  });

  it('supports legacy SSE MCP connect, tool call, disconnect, and delete', async () => {
    /** @type {import('node:http').ServerResponse | null} */
    let sseRes = null;
    const mockSseMcp = await listenHttpServer(async (req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && reqUrl.pathname === '/sse') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        sseRes = res;
        res.write(`event: endpoint\ndata: /messages?session=sse1\n\n`);
        req.on('close', () => {
          if (sseRes === res) sseRes = null;
        });
        return;
      }
      if (req.method === 'POST' && reqUrl.pathname === '/messages') {
        const bodyText = await readHttpBody(req);
        const rpc = JSON.parse(bodyText);
        if (rpc.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        let result;
        if (rpc.method === 'initialize') {
          result = {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-sse-mcp', version: '1.0.0' }
          };
        } else if (rpc.method === 'tools/list') {
          result = {
            tools: [
              {
                name: 'ping_sse',
                description: 'Ping over SSE',
                inputSchema: { type: 'object', properties: { tag: { type: 'string' } } }
              }
            ]
          };
        } else if (rpc.method === 'tools/call') {
          result = {
            content: [{ type: 'text', text: `pong:${rpc.params?.arguments?.tag || ''}` }],
            isError: false
          };
        }
        res.writeHead(202);
        res.end();
        sseRes?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result })}\n\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const { baseUrl, runtime } = await startIsolatedServer();
    const created = await apiJson(baseUrl, 'POST', '/api/mcp/servers', {
      name: 'Remote SSE',
      transport: 'sse',
      url: `${mockSseMcp.url}/sse`
    });
    assert.equal(created.status, 201);
    const serverId = created.body.server.id;

    const connected = await apiJson(baseUrl, 'POST', `/api/mcp/servers/${serverId}/connect`);
    assert.equal(connected.status, 200);
    assert.equal(connected.body.server.connected, true);
    const registeredName = connected.body.server.tools[0].registeredName;
    assert.match(registeredName, /^mcp__.*__ping_sse$/);

    const tool = findHookedTool(runtime, registeredName);
    const result = await tool.execute({ tag: 'ok' }, { cwd: runtime.workspaceRoot, sessionId: 'sse-test' });
    assert.equal(result.isError, false);
    assert.equal(result.content, 'pong:ok');

    await apiJson(baseUrl, 'POST', `/api/mcp/servers/${serverId}/disconnect`);
    await apiJson(baseUrl, 'DELETE', `/api/mcp/servers/${serverId}`);
    sseRes?.end();
  });
});

describe('Wave-2: LSP & Hunk-Level Revert', () => {
  it('GET /api/lsp/status returns clean { available, running }', async () => {
    const { baseUrl } = await startIsolatedServer();
    const res = await apiJson(baseUrl, 'GET', '/api/lsp/status');
    assert.equal(res.status, 200);
    assert.ok(res.body && typeof res.body === 'object');
    assert.ok(res.body.available && typeof res.body.available === 'object');
    assert.ok('typescript' in res.body.available);
    assert.ok('python' in res.body.available);
    assert.ok(Array.isArray(res.body.running));
  });

  it('POST /api/checkpoints/:id/hunk-revert reverts only hunk 0, returns 409 HUNK_MISMATCH on re-revert, and 403 on traversal', async () => {
    const root = await makeTempDir();
    const originalLines = Array.from({ length: 20 }, (_, i) => `line-${String(i + 1).padStart(2, '0')}: original`);
    const targetFile = path.join(root, 'multi.txt');
    await writeFile(targetFile, `${originalLines.join('\n')}\n`, 'utf8');

    const modifiedLines = [...originalLines];
    modifiedLines[1] = 'line-02: HUNK_ZERO_EDIT';
    modifiedLines[16] = 'line-17: HUNK_ONE_EDIT';
    const modifiedContent = `${modifiedLines.join('\n')}\n`;

    const model = createMockModel([
      { toolCalls: [{ id: 'tc_write_2hunk', name: 'write', arguments: { path: 'multi.txt', content: modifiedContent } }] },
      'Updated two distant lines.'
    ]);
    const { baseUrl } = await startIsolatedServer({ workspaceRoot: root, model });
    const sessionId = 'hunk-revert-session';

    const events = await streamSse(baseUrl, '/api/chat/stream', {
      sessionId,
      message: 'Edit line 2 and line 17'
    });
    const cpEvent = events.find((e) => e.type === 'checkpoint_created');
    assert.ok(cpEvent?.id, 'Expected checkpoint_created event');

    const detail = await apiJson(baseUrl, 'GET', `/api/checkpoints/${cpEvent.id}`);
    assert.equal(detail.status, 200);
    const fileEntry = detail.body.files.find((f) => f.relPath === 'multi.txt');
    assert.ok(fileEntry?.unified);
    const hunkCount = (fileEntry.unified.match(/^@@ /gm) || []).length;
    assert.equal(hunkCount, 2, `Expected 2 hunks in diff:\n${fileEntry.unified}`);

    // Revert hunk 0 ONLY.
    const revert0 = await apiJson(baseUrl, 'POST', `/api/checkpoints/${cpEvent.id}/hunk-revert`, {
      relPath: 'multi.txt',
      hunkIndex: 0
    });
    assert.equal(revert0.status, 200);
    assert.equal(revert0.body.ok, true);
    assert.equal(revert0.body.hunkIndex, 0);

    const afterText = await readFile(targetFile, 'utf8');
    assert.match(afterText, /line-02: original/);
    assert.equal(afterText.includes('HUNK_ZERO_EDIT'), false);
    assert.match(afterText, /line-17: HUNK_ONE_EDIT/);

    // Re-reverting the already-reverted (diverged) hunk 0 returns 409 HUNK_MISMATCH.
    const revertAgain = await apiJson(baseUrl, 'POST', `/api/checkpoints/${cpEvent.id}/hunk-revert`, {
      relPath: 'multi.txt',
      hunkIndex: 0
    });
    assert.equal(revertAgain.status, 409);
    assert.equal(revertAgain.body.code, 'HUNK_MISMATCH');

    // Path traversal relPath returns 403.
    const traversal = await apiJson(baseUrl, 'POST', `/api/checkpoints/${cpEvent.id}/hunk-revert`, {
      relPath: '../outside.txt',
      hunkIndex: 0
    });
    assert.equal(traversal.status, 403);
    assert.equal(traversal.body.code, 'PATH_TRAVERSAL');
  });
});

describe('Wave-2: Automation (Hooks, Scheduled Tasks, Fallback Chain, Capability Probes)', () => {
  it('POST/DELETE /api/automation/hooks rejects catastrophic commands and emits hooks_result on edit turn', async () => {
    const model = createMockModel([
      { toolCalls: [{ id: 'tc_hook_write', name: 'write', arguments: { path: 'hello.js', content: 'export const x = 1;\n' } }] },
      'Created hello.js'
    ]);
    const { baseUrl } = await startIsolatedServer({ model });

    const rejected = await apiJson(baseUrl, 'POST', '/api/automation/hooks', {
      name: 'bad-hook',
      command: 'Format-Volume -DriveLetter C -FileSystem NTFS',
      enabled: true
    });
    assert.equal(rejected.status, 400);

    const created = await apiJson(baseUrl, 'POST', '/api/automation/hooks', {
      name: 'echo-changed',
      command: 'node -e "console.log(\'hook-ran:\' + (process.env.Q_CHANGED_FILES || \'\'))"',
      enabled: true,
      timeoutMs: 10000
    });
    assert.equal(created.status, 201);
    const hookId = created.body.hook.id;
    assert.ok(hookId);

    const events = await streamSse(baseUrl, '/api/chat/stream', {
      sessionId: 'hooks-turn',
      message: 'Create hello.js'
    });
    const hooksEvent = events.find((e) => e.type === 'hooks_result');
    assert.ok(hooksEvent, `Expected hooks_result SSE event, saw: ${events.map((e) => e.type).join(', ')}`);
    assert.equal(hooksEvent.results.length, 1);
    assert.equal(hooksEvent.results[0].ok, true);
    assert.equal(hooksEvent.results[0].exitCode, 0);
    assert.match(hooksEvent.results[0].stdout, /hook-ran:.*hello\.js/);

    const del = await apiJson(baseUrl, 'DELETE', `/api/automation/hooks/${hookId}`);
    assert.equal(del.status, 200);
    assert.equal(del.body.deleted, true);
  });

  it('POST/DELETE /api/automation/tasks and POST /api/automation/tasks/:id/run records lastRunAt & lastStatus', async () => {
    const model = createMockModel(['Scheduled task finished cleanly.']);
    const { baseUrl } = await startIsolatedServer({ model });

    const created = await apiJson(baseUrl, 'POST', '/api/automation/tasks', {
      name: 'daily-check',
      prompt: 'Report status',
      intervalMinutes: 60,
      sessionMode: 'chat',
      enabled: false
    });
    assert.equal(created.status, 201);
    const taskId = created.body.task.id;
    assert.equal(created.body.task.lastRunAt, null);
    assert.equal(created.body.task.lastStatus, null);

    const runRes = await apiJson(baseUrl, 'POST', `/api/automation/tasks/${taskId}/run`);
    assert.equal(runRes.status, 200);
    assert.equal(runRes.body.ok, true);
    assert.equal(runRes.body.status, 'ok');
    assert.ok(runRes.body.task.lastRunAt);
    assert.equal(runRes.body.task.lastStatus, 'ok');

    const state = await apiJson(baseUrl, 'GET', '/api/automation');
    assert.equal(state.status, 200);
    const storedTask = state.body.tasks.find((t) => t.id === taskId);
    assert.ok(storedTask);
    assert.ok(storedTask.lastRunAt);
    assert.equal(storedTask.lastStatus, 'ok');

    const del = await apiJson(baseUrl, 'DELETE', `/api/automation/tasks/${taskId}`);
    assert.equal(del.status, 200);
    assert.equal(del.body.deleted, true);
  });

  it('POST /api/models/fallback retries fallback profile on retryable 503 and skips fallback on non-retryable 401', async () => {
    let fallbackHitCount = 0;
    const mockFallbackLlm = await listenHttpServer(async (req, res) => {
      if (req.url?.endsWith('/chat/completions') && req.method === 'POST') {
        fallbackHitCount += 1;
        await readHttpBody(req);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache'
        });
        const chunk = {
          id: 'chatcmpl-fb-1',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { content: 'Fallback succeeded' }, finish_reason: null }]
        };
        const end = {
          id: 'chatcmpl-fb-1',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.write(`data: ${JSON.stringify(end)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const err503 = Object.assign(new Error('Service temporarily unavailable (503)'), { status: 503 });
    const err401 = Object.assign(new Error('Invalid API key (401 Unauthorized)'), { status: 401 });
    const primaryModel = createMockModel([
      { error: err503 },
      { error: err401 }
    ]);

    const { baseUrl } = await startIsolatedServer({
      model: primaryModel,
      extraConfig: { openAiModel: 'primary-model', openAiBaseUrl: 'http://127.0.0.1:1/v1' }
    });

    // Save fallback profile targeting the local mock OpenAI-compatible SSE server.
    const profRes = await apiJson(baseUrl, 'POST', '/api/models/profiles', {
      name: 'Fallback Local Mock',
      baseUrl: `${mockFallbackLlm.url}/v1`,
      model: 'fallback-model',
      apiKey: 'sk-mock-fallback',
      activate: false
    });
    assert.equal(profRes.status, 201);
    const fbProfileId = profRes.body.profile.id;

    const fbRes = await apiJson(baseUrl, 'POST', '/api/models/fallback', {
      profileIds: [fbProfileId]
    });
    assert.equal(fbRes.status, 200);
    assert.deepEqual(fbRes.body.fallbackChain, [fbProfileId]);

    // 1. Retryable 503 before any token -> retries fallback profile and emits model_fallback.
    const events503 = await streamSse(baseUrl, '/api/chat/stream', {
      sessionId: 'fb-503',
      message: 'Trigger 503 fallback'
    });
    const fallbackEv = events503.find((e) => e.type === 'model_fallback');
    assert.ok(fallbackEv, `Expected model_fallback event, saw: ${events503.map((e) => e.type).join(', ')}`);
    assert.equal(fallbackEv.fromModel, 'primary-model');
    assert.equal(fallbackEv.toModel, 'fallback-model');
    assert.match(fallbackEv.reason, /503/);
    const done503 = events503.find((e) => e.type === 'done');
    assert.ok(done503);
    assert.equal(done503.answer, 'Fallback succeeded');
    assert.equal(fallbackHitCount, 1);

    // 2. Non-retryable 401 -> fails immediately without fallback.
    const events401 = await streamSse(baseUrl, '/api/chat/stream', {
      sessionId: 'fb-401',
      message: 'Trigger 401 no fallback'
    });
    assert.equal(events401.some((e) => e.type === 'model_fallback'), false, '401 must not trigger fallback');
    const errorEv = events401.find((e) => e.type === 'error');
    assert.ok(errorEv, 'Expected error event on 401');
    assert.match(errorEv.message, /401/);
    assert.equal(fallbackHitCount, 1, 'Fallback server must not be called on 401');
  });

  it('GET /api/automation returns optionalCapabilities booleans', async () => {
    const { baseUrl } = await startIsolatedServer();
    const res = await apiJson(baseUrl, 'GET', '/api/automation');
    assert.equal(res.status, 200);
    assert.ok(
      res.body.optionalCapabilities && typeof res.body.optionalCapabilities === 'object',
      `Expected optionalCapabilities on GET /api/automation, got keys: ${Object.keys(res.body).join(', ')}`
    );
    assert.equal(typeof res.body.optionalCapabilities.nodePty, 'boolean');
    assert.equal(typeof res.body.optionalCapabilities.docker, 'boolean');
    assert.equal(typeof res.body.optionalCapabilities.electronUpdater, 'boolean');
  });
});
