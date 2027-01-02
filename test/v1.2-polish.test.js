import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { chromium } from 'playwright-core';
import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
import { probeModelConnection } from '../src/runtime/runtime-settings.js';
import { recordTraceInMap } from '../src/runtime/redaction-trace.js';
import { searchWorkspace } from '../src/runtime/workbench-api.js';
import { createMockModel } from './mock-model.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

function findChromeExecutable() {
  const localChrome = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
    : null;
  const candidates = [
    process.env.CHROME_PATH,
    localChrome,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const CHROME_PATH = findChromeExecutable();

const cleanupTasks = [];
afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const fn = cleanupTasks.pop();
    await fn().catch(() => {});
  }
});

async function makeTempDir(prefix = 'q-v12-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanupTasks.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('v1.2 Polish: Protocols, Checkpoints, SSRF, Bounds & Search', () => {
  it('persists per-profile apiProtocol, applies on activation, and routes roles with profile protocol', async () => {
    const tmpDir = await makeTempDir('q-prof-proto-');
    const runtime = createAgentRuntime({
      config: {
        workspaceRoot: tmpDir,
        sessionDir: path.join(tmpDir, 'sessions'),
        sqliteDbPath: path.join(tmpDir, 'data', 'q.db'),
        sessionStore: 'sqlite',
        openAiBaseUrl: 'https://api.openai.com/v1',
        openAiApiKey: 'sk-test-main',
        openAiModel: 'gpt-4o-mini',
        enabledToolPacks: 'files'
      },
      autoTitle: false
    });
    cleanupTasks.push(() => runtime.close());
    await runtime.init();

    const savedAnthropic = runtime.saveModelProfile({
      name: 'Claude Primary',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-3-7-sonnet',
      apiKey: 'sk-ant-test',
      apiProtocol: 'anthropic_messages',
      activate: true
    });
    assert.equal(savedAnthropic.profile.apiProtocol, 'anthropic_messages');
    assert.equal(runtime.getModelSettings().apiProtocol, 'anthropic_messages');

    const savedGemini = runtime.saveModelProfile({
      name: 'Gemini Worker',
      baseUrl: 'https://generativelanguage.googleapis.com',
      model: 'gemini-2.5-pro',
      apiKey: 'AIzaTestKey1234567890123',
      apiProtocol: 'gemini_native',
      activate: false
    });
    assert.equal(savedGemini.profile.apiProtocol, 'gemini_native');

    await runtime.updateRuntimeSettings({
      modelRouting: { workerProfileId: savedGemini.profile.id }
    });
    const workerClient = runtime.resolveModelForRole('worker');
    assert.equal(workerClient.model, 'gemini-2.5-pro');
    assert.equal(workerClient.apiProtocol, 'gemini_native');
  });

  it('parses EMBEDDING_MODEL in loadConfig and preserves Docker memoryLimit/pidsLimit', async () => {
    const prevEmb = process.env.EMBEDDING_MODEL;
    process.env.EMBEDDING_MODEL = 'text-embedding-3-small';
    try {
      const cfg = loadConfig();
      assert.equal(cfg.embeddingModel, 'text-embedding-3-small');
    } finally {
      if (prevEmb === undefined) delete process.env.EMBEDDING_MODEL;
      else process.env.EMBEDDING_MODEL = prevEmb;
    }

    const tmpDir = await makeTempDir('q-docker-cfg-');
    const runtime = createAgentRuntime({
      config: {
        workspaceRoot: tmpDir,
        sessionDir: path.join(tmpDir, 'sessions'),
        sqliteDbPath: path.join(tmpDir, 'data', 'q.db'),
        sessionStore: 'sqlite',
        enabledToolPacks: 'files'
      },
      model: createMockModel(['ok']),
      autoTitle: false
    });
    cleanupTasks.push(() => runtime.close());
    await runtime.init();

    const updated = await runtime.updateRuntimeSettings({
      dockerSandbox: {
        enabled: true,
        image: 'node:22-alpine',
        memoryLimit: '2g',
        pidsLimit: 128
      }
    });
    assert.equal(updated.dockerSandbox.memoryLimit, '2g');
    assert.equal(updated.dockerSandbox.pidsLimit, 128);
    const reloaded = await runtime.getRuntimeSettings();
    assert.equal(reloaded.dockerSandbox.memoryLimit, '2g');
    assert.equal(reloaded.dockerSandbox.pidsLimit, 128);
  });

  it('supports checkpoint hunk undo -> redo round-trip, checkpoint deletion, and OPTIONS /api/*', async () => {
    const tmpDir = await makeTempDir('q-hunk-redo-');
    const targetFile = path.join(tmpDir, 'sample.txt');
    const initial = ['line 1', 'line 2 OLD', 'line 3', 'line 4'].join('\n') + '\n';
    await writeFile(targetFile, initial, 'utf8');

    const model = createMockModel([
      {
        toolCalls: [
          {
            id: 'call-edit-1',
            name: 'edit',
            arguments: {
              path: 'sample.txt',
              oldText: 'line 2 OLD',
              newText: 'line 2 NEW'
            }
          }
        ]
      },
      'Updated sample.txt cleanly.'
    ]);

    const runtime = createAgentRuntime({
      config: {
        workspaceRoot: tmpDir,
        sessionDir: path.join(tmpDir, 'sessions'),
        sqliteDbPath: path.join(tmpDir, 'data', 'q.db'),
        sessionStore: 'sqlite',
        enabledToolPacks: ['files'],
        openAiApiKey: 'test-key'
      },
      model,
      appRoot: tmpDir,
      workspaceRoot: tmpDir,
      autoTitle: false
    });
    const app = createAppServer({ runtime, publicDir: PUBLIC_DIR });
    cleanupTasks.push(() => app.close());
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    // OPTIONS /api/* returns 204 with Allow header
    const optRes = await fetch(`${baseUrl}/api/health`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);
    assert.match(optRes.headers.get('allow') || '', /DELETE/);

    // Trigger a real edit turn to create a checkpoint
    await runtime.runStream({ sessionId: 'cp-sess', message: 'edit sample.txt', mode: 'project' });
    assert.ok((await readFile(targetFile, 'utf8')).includes('line 2 NEW'));

    const cps = await runtime.listCheckpoints('cp-sess');
    assert.equal(cps.length, 1);
    const cpId = cps[0].id;

    // 1. Revert hunk #0 via HTTP
    const revRes = await fetch(`${baseUrl}/api/checkpoints/${cpId}/hunk-revert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relPath: 'sample.txt', hunkIndex: 0 })
    });
    assert.equal(revRes.status, 200);
    assert.ok((await readFile(targetFile, 'utf8')).includes('line 2 OLD'));

    // 2. Redo (apply forward) hunk #0 via HTTP
    const redoRes = await fetch(`${baseUrl}/api/checkpoints/${cpId}/hunk-apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relPath: 'sample.txt', hunkIndex: 0 })
    });
    assert.equal(redoRes.status, 200);
    const redoJson = await redoRes.json();
    assert.equal(redoJson.ok, true);
    assert.ok((await readFile(targetFile, 'utf8')).includes('line 2 NEW'));

    // 3. Delete checkpoint via HTTP DELETE
    const delRes = await fetch(`${baseUrl}/api/checkpoints/${cpId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.deleted, true);

    const delAgain = await fetch(`${baseUrl}/api/checkpoints/${cpId}`, { method: 'DELETE' });
    assert.equal(delAgain.status, 404);
  });

  it('supports searchMessages fallback in JSONL session store mode', async () => {
    const tmpDir = await makeTempDir('q-jsonl-search-');
    const runtime = createAgentRuntime({
      config: {
        workspaceRoot: tmpDir,
        sessionDir: path.join(tmpDir, 'sessions'),
        sessionStore: 'jsonl',
        enabledToolPacks: ['files'],
        openAiApiKey: 'test-key'
      },
      model: createMockModel(['Quantum entanglement is fascinating.']),
      appRoot: tmpDir,
      workspaceRoot: tmpDir,
      autoTitle: false
    });
    cleanupTasks.push(() => runtime.close());
    await runtime.init();

    await runtime.runStream({ sessionId: 'jsonl-1', message: 'Explain quantum physics', mode: 'chat' });
    const hits = await runtime.searchMessages('quantum entanglement');
    assert.ok(hits.length >= 1, 'Expected at least 1 hit from JSONL search fallback');
    assert.equal(hits[0].sessionId, 'jsonl-1');
    assert.equal(hits[0].role, 'assistant');
    assert.match(hits[0].snippet.toLowerCase(), /entanglement/);
  });

  it('blocks cloud metadata SSRF hosts in probeModelConnection', async () => {
    await assert.rejects(
      () => probeModelConnection({ baseUrl: 'http://169.254.169.254/v1' }),
      (err) => err?.statusCode === 400 && err?.code === 'BLOCKED_HOST'
    );
    await assert.rejects(
      () => probeModelConnection({ baseUrl: 'http://metadata.google.internal/v1' }),
      (err) => err?.statusCode === 400 && err?.code === 'BLOCKED_HOST'
    );
  });

  it('enforces bounded LRU session cap in recordTraceInMap', () => {
    const map = new Map();
    recordTraceInMap(map, 's1', { round: 1 }, 10, 3);
    recordTraceInMap(map, 's2', { round: 1 }, 10, 3);
    recordTraceInMap(map, 's3', { round: 1 }, 10, 3);
    // Touch s1 so s2 becomes oldest
    recordTraceInMap(map, 's1', { round: 2 }, 10, 3);
    // Insert s4 -> should evict s2, keeping s3, s1, s4
    recordTraceInMap(map, 's4', { round: 1 }, 10, 3);
    assert.equal(map.size, 3);
    assert.equal(map.has('s2'), false);
    assert.equal(map.has('s1'), true);
    assert.equal(map.has('s3'), true);
    assert.equal(map.has('s4'), true);
  });

  it('finds workspace matches accurately via searchWorkspace (rg or JS fallback)', async () => {
    const tmpDir = await makeTempDir('q-ws-search-');
    await mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await writeFile(path.join(tmpDir, 'src', 'hello.js'), 'const greeting = "NebulaSignal42";\n', 'utf8');
    const res = await searchWorkspace(tmpDir, 'nebulasignal42', { limit: 10 });
    assert.equal(res.matches.length, 1);
    assert.equal(res.matches[0].path, 'src/hello.js');
    assert.equal(res.matches[0].line, 1);
  });
});

describe('v1.2 Polish: Headless Chrome E2E interactive features', () => {
  it('supports in-chat Find Bar, code wrap toggle, inline hunk redo, model protocol selector, and memory tags/edit', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const tempRoot = await makeTempDir('q-v12-e2e-');
    const workspaceDir = path.join(tempRoot, 'workspace');
    const dataDir = path.join(tempRoot, 'data');
    const sessionDir = path.join(tempRoot, 'sessions');
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(sessionDir, { recursive: true });

    const relFile = 'redo-demo.txt';
    const absFile = path.join(workspaceDir, relFile);
    await writeFile(absFile, ['alpha', 'beta BEFORE', 'gamma', 'delta'].join('\n') + '\n', 'utf8');

    const model = createMockModel([
      {
        toolCalls: [
          {
            id: 'tc-redo-1',
            name: 'edit',
            arguments: {
              path: relFile,
              oldText: 'beta BEFORE',
              newText: 'beta AFTER'
            }
          }
        ]
      },
      'SearchNeedleAlpha appears here and SearchNeedleAlpha appears again.\n\n```js\nconst veryLongLine = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";\n```'
    ]);

    const config = loadConfig({
      port: 0,
      sessionStore: 'sqlite',
      sqliteDbPath: path.join(dataDir, 'q.db'),
      sessionDir,
      workspaceRoot: workspaceDir,
      openAiModel: 'mock-v12-model',
      openAiBaseUrl: 'http://127.0.0.1:1/v1',
      openAiApiKey: '',
      enabledToolPacks: ['files']
    });
    const runtime = createAgentRuntime({
      config,
      model,
      appRoot: workspaceDir,
      workspaceRoot: workspaceDir,
      enabledPacks: ['files'],
      autoTitle: false
    });
    await runtime.init();

    const app = createAppServer({ runtime, config, publicDir: PUBLIC_DIR });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    const browser = await chromium.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const consoleErrors = [];
    const pageErrors = [];
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', (e) => pageErrors.push(e.message || String(e)));

    cleanupTasks.push(async () => {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      await app.close().catch(() => {});
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForFunction(
      () => document.getElementById('status')?.textContent?.trim() === '就绪',
      null,
      { timeout: 10_000 }
    );

    // Create project session and trigger edit + markdown code block reply
    await page.click('.session-create-btn.is-project');
    await page.waitForSelector('#topbar-permission-chip', { state: 'visible', timeout: 5_000 });
    await page.fill('#input', 'Edit redo-demo.txt');
    await page.press('#input', 'Enter');
    await page.waitForFunction(
      () => document.body.innerText.includes('SearchNeedleAlpha')
        && document.getElementById('status')?.textContent?.trim() === '就绪',
      null,
      { timeout: 10_000 }
    );

    // 1. Code block word-wrap toggle
    const wrapBtn = page.locator('.code-block .code-wrap-btn').first();
    await wrapBtn.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal((await wrapBtn.innerText()).trim(), '换行');
    await wrapBtn.click();
    assert.equal((await wrapBtn.innerText()).trim(), '不换行');
    assert.equal(await wrapBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(
      await page.locator('.code-block').first().evaluate((el) => el.classList.contains('is-wrapped')),
      true
    );

    // 2. In-conversation Find Bar (Ctrl+Shift+F)
    await page.keyboard.press('Control+Shift+F');
    const findInput = page.locator('#chat-find-input');
    await findInput.waitFor({ state: 'visible', timeout: 5_000 });
    await findInput.fill('SearchNeedleAlpha');
    await page.waitForFunction(
      () => document.getElementById('chat-find-count')?.textContent?.trim() === '1 / 2',
      null,
      { timeout: 5_000 }
    );
    await findInput.press('Enter');
    assert.equal((await page.locator('#chat-find-count').innerText()).trim(), '2 / 2');
    await page.keyboard.press('Escape');
    await page.locator('#chat-find-bar').waitFor({ state: 'hidden', timeout: 5_000 });
    assert.equal(await page.locator('mark.chat-find-mark').count(), 0);

    // 3. Inline Diff Hunk Undo -> Redo round-trip
    const diffCard = page.locator(`.inline-diff-card[data-rel-path="${relFile}"]`);
    await diffCard.waitFor({ state: 'visible', timeout: 5_000 });
    await diffCard.locator('summary.inline-diff-summary').click();
    const revertBtn = diffCard.locator('.inline-diff-hunk-btn').first();
    const redoBtn = diffCard.locator('.inline-diff-hunk-redo-btn').first();
    await revertBtn.waitFor({ state: 'visible', timeout: 5_000 });
    await revertBtn.click();
    await redoBtn.waitFor({ state: 'visible', timeout: 5_000 });
    assert.ok((await readFile(absFile, 'utf8')).includes('beta BEFORE'));
    assert.equal((await revertBtn.innerText()).trim(), '已撤销');
    await redoBtn.click();
    await redoBtn.waitFor({ state: 'hidden', timeout: 5_000 });
    assert.equal((await revertBtn.innerText()).trim(), '撤销此块');
    assert.equal(await revertBtn.isDisabled(), false);
    assert.ok((await readFile(absFile, 'utf8')).includes('beta AFTER'));

    // 4. Model Popover: per-profile protocol selector + badge + Settings quick link
    await page.click('#model-pill');
    await page.locator('.model-cfg-toggle-btn').click();
    const protoSelect = page.locator('.model-protocol-select');
    await protoSelect.waitFor({ state: 'visible', timeout: 5_000 });
    await page.locator('.model-conn-form input[aria-label="Base URL"]').fill('https://api.anthropic.com');
    await page.locator('.model-conn-form input[aria-label="配置模型 ID"]').fill('claude-3-7-sonnet');
    await page.locator('.model-conn-form input[aria-label="配置备注名"]').fill('Claude Profile');
    await protoSelect.selectOption('anthropic_messages');
    await page.locator('.model-conn-form button[type="submit"]').click();
    await page.locator('.model-protocol-badge', { hasText: 'Anthropic' }).waitFor({ state: 'visible', timeout: 5_000 });
    await page.locator('.model-footer-link-btn', { hasText: '模型路由与策略' }).click();
    await page.waitForSelector('#settings-overlay:not([hidden])', { state: 'visible', timeout: 5_000 });
    await page.keyboard.press('Escape');
    await page.waitForSelector('#settings-overlay', { state: 'hidden', timeout: 5_000 });

    // 5. Long-Term Memory: create with tags + inline edit
    await page.click('.memory-dock-toggle');
    await page.click('.memory-add-toggle');
    await page.fill('.memory-add-form .memory-input[aria-label="记忆键名"]', 'code-style');
    await page.fill('.memory-add-form .memory-textarea', 'Always prefer ESM modules.');
    await page.fill('.memory-add-form .memory-tags-input', '规范, 偏好');
    await page.click('.memory-add-form .memory-save-btn');
    await page.locator('.memory-item', { hasText: 'Always prefer ESM modules.' }).waitFor({ state: 'visible', timeout: 5_000 });
    assert.ok((await page.locator('.memory-item .memory-tags').first().innerText()).includes('规范'));

    // Edit memory inline
    await page.locator('.memory-item .memory-edit-btn').first().click();
    const editTa = page.locator('.memory-edit-form .memory-textarea');
    await editTa.waitFor({ state: 'visible', timeout: 5_000 });
    await editTa.fill('Always prefer vanilla ESM with JSDoc.');
    await page.locator('.memory-edit-form .memory-tags-input').fill('架构, 规范');
    await page.locator('.memory-edit-form .memory-save-btn').click();
    await page.locator('.memory-item', { hasText: 'Always prefer vanilla ESM with JSDoc.' }).waitFor({ state: 'visible', timeout: 5_000 });
    assert.ok((await page.locator('.memory-item .memory-tags').first().innerText()).includes('架构'));

    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  });
});
