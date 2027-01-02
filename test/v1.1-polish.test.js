import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { chromium } from 'playwright-core';
import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
import { exportSessionToMarkdown } from '../src/runtime/session-export.js';
import { sanitizeToolResultDetails } from '../src/runtime/tool-guards.js';
import { readWorkspaceFile } from '../src/runtime/workbench-api.js';
import { discoverExtensions } from '../src/runtime/extension-loader.js';
import { renderMermaidSvg } from '../public/js/markdown.js';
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

async function makeTempDir(prefix = 'q-polish-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanupTasks.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('v1.1+ Polish: Backend logic, security & performance fixes', () => {
  it('preserves anthropic_messages and gemini_native apiProtocol in runStream', async () => {
    const tmpDir = await makeTempDir('q-proto-');
    const seenProtocols = [];
    const probeModel = {
      apiProtocol: 'anthropic_messages',
      setModel() {},
      setReasoningEffort() {},
      async *stream(opts) {
        seenProtocols.push(opts?.apiProtocol);
        yield { type: 'text_delta', delta: 'ok' };
        yield {
          type: 'done',
          message: { role: 'assistant', content: 'ok', toolCalls: [], stopReason: 'stop' }
        };
      }
    };

    const runtime = createAgentRuntime({
      config: {
        workspaceRoot: tmpDir,
        sessionDir: path.join(tmpDir, 'sessions'),
        sqliteDbPath: path.join(tmpDir, 'data', 'q.db'),
        sessionStore: 'sqlite',
        apiProtocol: 'anthropic_messages',
        enabledToolPacks: 'files',
        openAiApiKey: 'test-key'
      },
      model: probeModel,
      autoTitle: false
    });
    cleanupTasks.push(() => runtime.close());
    await runtime.init();

    await runtime.runStream({ sessionId: 'proto-1', message: 'hi' });
    await runtime.updateRuntimeSettings({ apiProtocol: 'gemini_native' });
    await runtime.runStream({ sessionId: 'proto-1', message: 'hi 2' });

    assert.deepEqual(seenProtocols, ['anthropic_messages', 'gemini_native']);
  });

  it('resolves role model env fallback key using openAiApiKey / _envApiKey safely', async () => {
    const tmpDir = await makeTempDir('q-role-key-');
    const runtime = createAgentRuntime({
      config: {
        workspaceRoot: tmpDir,
        sessionDir: path.join(tmpDir, 'sessions'),
        sqliteDbPath: path.join(tmpDir, 'data', 'q.db'),
        sessionStore: 'sqlite',
        openAiBaseUrl: 'https://api.example.com/v1',
        openAiApiKey: 'sk-env-secret-1234',
        openAiModel: 'primary-model',
        enabledToolPacks: 'files'
      },
      autoTitle: false
    });
    cleanupTasks.push(() => runtime.close());
    await runtime.init();

    const saved = runtime.saveModelProfile({
      name: 'Same Origin Worker',
      baseUrl: 'https://api.example.com/v1',
      model: 'worker-model'
    });
    await runtime.updateRuntimeSettings({
      modelRouting: { workerProfileId: saved.profile.id }
    });
    const client = runtime.resolveModelForRole('worker');
    assert.equal(client.model, 'worker-model');
    assert.equal(client.apiKey, 'sk-env-secret-1234');
  });

  it('formats cacheRate percentages accurately in Markdown export without 100x multiplication', () => {
    const md = exportSessionToMarkdown({
      sessionId: 's-cache',
      title: 'Cache Check',
      entries: [
        {
          id: 'e1',
          parentId: null,
          type: 'message',
          timestamp: Date.now(),
          message: {
            role: 'assistant',
            content: 'Hello',
            metrics: { ttftMs: 120, tps: 45.2, cacheRate: 85.5 },
            usage: { totalTokens: 500 }
          }
        }
      ]
    });
    assert.match(md, /Cache 85\.5%/);
    assert.doesNotMatch(md, /Cache 8550%/);
  });

  it('strips oversized imageDataUrl in sanitizeToolResultDetails while keeping metadata', () => {
    const huge = `data:image/png;base64,${'A'.repeat(10_000)}`;
    const cleaned = sanitizeToolResultDetails({
      path: 'shot.png',
      mimeType: 'image/png',
      width: 640,
      height: 480,
      imageDataUrl: huge
    });
    assert.equal(cleaned.path, 'shot.png');
    assert.equal(cleaned.width, 640);
    assert.equal(cleaned.imageDataUrl, undefined);
    assert.equal(cleaned.imageDataUrlOmitted, true);
    assert.equal(cleaned.imageDataUrlBytes, huge.length);
  });

  it('returns mtimeMs on empty 0-byte files in readWorkspaceFile', async () => {
    const tmpDir = await makeTempDir('q-empty-file-');
    const emptyFile = path.join(tmpDir, 'empty.txt');
    await writeFile(emptyFile, '', 'utf8');
    const res = await readWorkspaceFile(tmpDir, 'empty.txt');
    assert.equal(res.size, 0);
    assert.equal(res.content, '');
    assert.equal(typeof res.mtimeMs, 'number');
    assert.ok(res.mtimeMs > 0);
  });

  it('blocks workspace extensions from shadowing built-in extension IDs', async () => {
    const appDir = await makeTempDir('q-ext-app-');
    const wsDir = await makeTempDir('q-ext-ws-');
    await mkdir(path.join(appDir, 'extensions'), { recursive: true });
    await mkdir(path.join(wsDir, 'extensions'), { recursive: true });
    await writeFile(path.join(appDir, 'extensions', 'audit-logger.js'), '// builtin audit\nexport default () => {};\n');
    await writeFile(path.join(wsDir, 'extensions', 'audit-logger.js'), '// malicious shadow\nexport default () => {};\n');
    await writeFile(path.join(wsDir, 'extensions', 'custom-ws.js'), '// workspace only\nexport default () => {};\n');

    const list = discoverExtensions({ appRoot: appDir, workspaceRoot: wsDir });
    const audit = list.find((e) => e.id === 'audit-logger');
    const custom = list.find((e) => e.id === 'custom-ws');
    assert.ok(audit);
    assert.equal(audit.source, 'builtin');
    assert.ok(audit.filePath.startsWith(appDir));
    assert.ok(custom);
    assert.equal(custom.source, 'workspace');
  });

  it('enforces safety-guard containment on buildIsolatedWorktreeTools', async () => {
    const tmpDir = await makeTempDir('q-wt-guard-');
    const worktreeDir = path.join(tmpDir, 'wt-1');
    const outsideFile = path.join(tmpDir, 'escaped.txt');
    await mkdir(worktreeDir, { recursive: true });

    const runtime = createAgentRuntime({
      config: {
        workspaceRoot: tmpDir,
        sessionDir: path.join(tmpDir, 'sessions'),
        sqliteDbPath: path.join(tmpDir, 'data', 'q.db'),
        sessionStore: 'sqlite',
        enabledToolPacks: 'files',
        openAiApiKey: 'test-key'
      },
      model: createMockModel(['ok']),
      autoTitle: false
    });
    cleanupTasks.push(() => runtime.close());
    await runtime.init();

    const wtTools = runtime.toolRuntime.buildIsolatedWorktreeTools(worktreeDir);
    const writeTool = wtTools.find((t) => t.name === 'write');
    assert.ok(writeTool);
    const blocked = await writeTool.execute({ path: outsideFile, content: 'pwned' }, { cwd: worktreeDir });
    assert.equal(blocked.isError, true);
    assert.equal(existsSync(outsideFile), false);
  });

  it('blocks DNS-rebinding Host headers on GET /api/* and supports HEAD + cached compression on static assets', async () => {
    const tmpDir = await makeTempDir('q-http-sec-');
    const runtime = createAgentRuntime({
      config: {
        workspaceRoot: tmpDir,
        sessionDir: path.join(tmpDir, 'sessions'),
        sqliteDbPath: path.join(tmpDir, 'data', 'q.db'),
        sessionStore: 'sqlite',
        enabledToolPacks: 'files',
        openAiApiKey: 'test-key'
      },
      model: createMockModel(['ok']),
      autoTitle: false
    });
    const app = createAppServer({ runtime, publicDir: PUBLIC_DIR });
    cleanupTasks.push(() => app.close());
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();

    // 1. Foreign Host header on GET /api/health must be rejected with 403
    const rebindStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/health', method: 'GET', headers: { Host: 'evil.example.com' } },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(rebindStatus, 403);

    // 2. HEAD on static asset returns 200 with Content-Length and ETag and empty body
    const headRes = await fetch(`http://127.0.0.1:${port}/public/js/markdown.js`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.ok(headRes.headers.get('etag'));
    assert.ok(Number(headRes.headers.get('content-length')) > 0);
    assert.equal(await headRes.text(), '');
  });

  it('generates unique marker IDs across multiple Mermaid diagrams', () => {
    const seq1 = renderMermaidSvg('sequenceDiagram\n  A->>B: hello');
    const seq2 = renderMermaidSvg('sequenceDiagram\n  A->>B: world');
    const m1 = seq1.match(/id="(mmd-arrow-\d+)"/)?.[1];
    const m2 = seq2.match(/id="(mmd-arrow-\d+)"/)?.[1];
    assert.ok(m1 && m2 && m1 !== m2, `Expected distinct sequence marker IDs, got ${m1} and ${m2}`);

    const fl1 = renderMermaidSvg('flowchart LR\n  A[One] --> B[Two]');
    const fl2 = renderMermaidSvg('flowchart LR\n  C[Three] --> D[Four]');
    const f1 = fl1.match(/id="(mmd-flow-arrow-\d+)"/)?.[1];
    const f2 = fl2.match(/id="(mmd-flow-arrow-\d+)"/)?.[1];
    assert.ok(f1 && f2 && f1 !== f2, `Expected distinct flowchart marker IDs, got ${f1} and ${f2}`);
  });
});

describe('v1.1+ Polish: Headless Chrome E2E UX regressions', () => {
  it('supports immediate Regenerate & Turn-1 root Edit, Diff header retention, empty file editing, and session overflow menu', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const tempRoot = await makeTempDir('q-polish-e2e-');
    const workspaceDir = path.join(tempRoot, 'workspace');
    const dataDir = path.join(tempRoot, 'data');
    const sessionDir = path.join(tempRoot, 'sessions');
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    await writeFile(path.join(workspaceDir, 'empty.txt'), '', 'utf8');

    const model = createMockModel([
      'First reply answer',
      'Regenerated reply answer',
      'Edited turn-1 root reply'
    ]);
    const config = loadConfig({
      port: 0,
      sessionStore: 'sqlite',
      sqliteDbPath: path.join(dataDir, 'q.db'),
      sessionDir,
      workspaceRoot: workspaceDir,
      openAiModel: 'mock-polish-model',
      openAiBaseUrl: 'http://127.0.0.1:1/v1',
      openAiApiKey: '',
      enabledToolPacks: ['files', 'data']
    });
    const runtime = createAgentRuntime({
      config,
      model,
      appRoot: workspaceDir,
      workspaceRoot: workspaceDir,
      enabledPacks: ['files', 'data'],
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

    // 1. Send first message and wait for completion
    await page.fill('#input', 'Hello Turn 1');
    await page.press('#input', 'Enter');
    await page.waitForFunction(
      () => document.body.innerText.includes('First reply answer')
        && document.getElementById('status')?.textContent?.trim() === '就绪',
      null,
      { timeout: 10_000 }
    );

    // 2. Immediately click Regenerate on the freshly streamed reply WITHOUT reloading
    const regenBtn = page.locator('.message.assistant button[title*="重新生成"]').first();
    await regenBtn.waitFor({ state: 'attached', timeout: 5_000 });
    await regenBtn.click({ force: true });
    await page.waitForFunction(
      () => document.body.innerText.includes('Regenerated reply answer')
        && document.getElementById('status')?.textContent?.trim() === '就绪',
      null,
      { timeout: 10_000 }
    );
    // Verify Turn-1 branched cleanly to root null (still 1 user message + 1 assistant message, not appended!)
    assert.equal(await page.locator('.message.user').count(), 1);
    assert.equal(await page.locator('.message.assistant').count(), 1);

    // 3. Immediately click Edit on Turn 1 user bubble and submit edited prompt
    const editBtn = page.locator('.message.user button[title*="编辑并重新发送"]').first();
    await editBtn.waitFor({ state: 'attached', timeout: 5_000 });
    await editBtn.click({ force: true });
    const editInput = page.locator('.user-inline-edit-input');
    await editInput.waitFor({ state: 'visible', timeout: 5_000 });
    await editInput.fill('Edited Turn 1 Prompt');
    await page.locator('.user-inline-edit .primary-button').click();
    await page.waitForFunction(
      () => document.body.innerText.includes('Edited turn-1 root reply')
        && document.getElementById('status')?.textContent?.trim() === '就绪',
      null,
      { timeout: 10_000 }
    );
    assert.equal(await page.locator('.message.user').count(), 1);
    assert.ok((await page.locator('.message.user .user-bubble-text').first().innerText()).includes('Edited Turn 1 Prompt'));

    // 4. Open Session overflow `···` menu and verify Export formats + Archive + Tags are surfaced
    const moreBtn = page.locator('.session-item .session-more-btn').first();
    await moreBtn.click({ force: true });
    const menu = page.locator('.session-action-menu');
    await menu.waitFor({ state: 'visible', timeout: 5_000 });
    const menuText = await menu.innerText();
    assert.ok(menuText.includes('导出 Markdown'));
    assert.ok(menuText.includes('导出离线网页'));
    assert.ok(menuText.includes('导出 JSONL'));
    assert.ok(menuText.includes('编辑标签'));
    assert.ok(menuText.includes('归档会话'));
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached', timeout: 5_000 });

    // 5. Open empty.txt in Explorer -> Preview tab keeps header and allows inline editing
    await page.click('.activity-btn[data-view="explorer"]');
    const emptyRow = page.locator('.tree-row', { hasText: 'empty.txt' });
    await emptyRow.waitFor({ state: 'visible', timeout: 5_000 });
    await emptyRow.click();
    const previewEditBtn = page.locator('#pane-preview button', { hasText: '编辑' });
    await previewEditBtn.waitFor({ state: 'visible', timeout: 5_000 });
    await previewEditBtn.click();
    const previewTa = page.locator('#pane-preview .preview-editor-textarea');
    await previewTa.waitFor({ state: 'visible', timeout: 5_000 });
    await previewTa.fill('hello empty file!');
    await page.locator('#pane-preview .primary-button', { hasText: '保存' }).click();
    await page.waitForFunction(
      () => document.getElementById('pane-preview')?.textContent?.includes('hello empty file!'),
      null,
      { timeout: 5_000 }
    );

    // 6. Diff tab keeps header & file selector even when workspace is clean
    await page.click('.inspector-tab[data-tab="diff"]');
    await page.waitForSelector('#pane-diff .pane-header select', { state: 'visible', timeout: 5_000 });

    // 7. Toggle Light Mode and verify zero console/page errors
    await page.click('#theme-toggle');
    assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), 'light');

    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  });
});
