import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { chromium } from 'playwright-core';
import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
import { discoverSkills } from '../src/runtime/skills.js';
import turnTimerExtension from '../extensions/turn-timer.js';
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

async function makeTempDir(prefix = 'q-v13-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanupTasks.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('v1.3 Fresh Features: Prompts, Doctor, Arch Graph, Symbols, Replay & Skills', () => {
  it('supports Prompt Library CRUD, built-in protection, Doctor diagnostics (redacted), Arch Graph, Symbol Index & Replay Export', async () => {
    const tmpDir = await makeTempDir('q-v13-api-');
    await mkdir(path.join(tmpDir, 'src', 'ai'), { recursive: true });
    await mkdir(path.join(tmpDir, 'src', 'core'), { recursive: true });
    await writeFile(
      path.join(tmpDir, 'src', 'ai', 'client.js'),
      'export function createAiClient() { return {}; }\n',
      'utf8'
    );
    await writeFile(
      path.join(tmpDir, 'src', 'core', 'engine.js'),
      'import { createAiClient } from "../ai/client.js";\nexport class CoreEngine { run() { return createAiClient(); } }\n',
      'utf8'
    );

    const secretKey = 'sk-super-secret-doctor-test-9999';
    const runtime = createAgentRuntime({
      config: {
        workspaceRoot: tmpDir,
        sessionDir: path.join(tmpDir, 'sessions'),
        sqliteDbPath: path.join(tmpDir, 'data', 'q.db'),
        sessionStore: 'sqlite',
        openAiBaseUrl: 'https://api.example.com/v1',
        openAiApiKey: secretKey,
        openAiModel: 'mock-v13-model',
        enabledToolPacks: ['files']
      },
      model: createMockModel(['Reply with </script><script>alert(1)</script> safe payload']),
      appRoot: tmpDir,
      workspaceRoot: tmpDir,
      autoTitle: false
    });
    const app = createAppServer({ runtime, publicDir: PUBLIC_DIR });
    cleanupTasks.push(() => app.close());
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    // 1. Prompt Library: built-ins + create + delete + protect built-in
    const listRes = await fetch(`${baseUrl}/api/prompts`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.ok(Array.isArray(listJson.templates) && listJson.templates.length >= 8);
    const firstBuiltin = listJson.templates.find((t) => t.builtin);
    assert.ok(firstBuiltin);

    const badDel = await fetch(`${baseUrl}/api/prompts/${encodeURIComponent(firstBuiltin.id)}`, { method: 'DELETE' });
    assert.equal(badDel.status, 400);

    const createRes = await fetch(`${baseUrl}/api/prompts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Custom Refactor Check',
        category: 'custom',
        description: 'Review {{target}} safely',
        content: 'Please audit {{target}} for {{concern}}.'
      })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.ok, true);
    assert.deepEqual(created.template.variables, ['target', 'concern']);

    const delRes = await fetch(`${baseUrl}/api/prompts/${encodeURIComponent(created.template.id)}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).deleted, true);

    // 2. System Health Doctor (never leaks raw API key)
    const docRes = await fetch(`${baseUrl}/api/doctor`);
    assert.equal(docRes.status, 200);
    const docRaw = await docRes.text();
    assert.equal(docRaw.includes(secretKey), false, 'Doctor report must NEVER leak raw API keys');
    const docJson = JSON.parse(docRaw);
    assert.ok(['healthy', 'warn', 'error'].includes(docJson.status));
    assert.ok(Array.isArray(docJson.checks) && docJson.checks.length >= 8);

    // 3. ESM Architecture Graph
    const archRes = await fetch(`${baseUrl}/api/workspace/arch-graph`);
    assert.equal(archRes.status, 200);
    const archJson = await archRes.json();
    assert.equal(archJson.nodeCount, 2);
    assert.equal(archJson.edgeCount, 1);
    assert.equal(archJson.layerViolations.length, 0);
    assert.equal(archJson.cycles.length, 0);

    // 4. Symbol Index
    const symRes = await fetch(`${baseUrl}/api/workspace/symbols?q=CoreEngine`);
    assert.equal(symRes.status, 200);
    const symJson = await symRes.json();
    assert.ok(symJson.symbols.length >= 1);
    assert.equal(symJson.symbols[0].name, 'CoreEngine');
    assert.equal(symJson.symbols[0].path, 'src/core/engine.js');

    // 5. Session Interactive Movie Replay Export
    await runtime.runStream({ sessionId: 'replay-1', message: 'Test </script> safety', mode: 'chat' });
    const replayRes = await fetch(`${baseUrl}/api/sessions/replay-1/export?format=replay&download=1`);
    assert.equal(replayRes.status, 200);
    assert.match(replayRes.headers.get('content-disposition') || '', /\.replay\.html"/);
    const replayHtml = await replayRes.text();
    assert.match(replayHtml, /^<!doctype html>/i);
    assert.equal(replayHtml.includes('</script><script>alert(1)</script>'), false, 'Script tags in session text must be escaped');
  });

  it('discovers new security-audit and perf-profiler skills and runs turn-timer extension safely', async () => {
    const skills = await discoverSkills(REPO_ROOT);
    const names = skills.map((s) => s.name);
    assert.ok(names.includes('security-audit'), 'Expected security-audit skill to be discovered');
    assert.ok(names.includes('perf-profiler'), 'Expected perf-profiler skill to be discovered');

    const handlers = new Map();
    turnTimerExtension({
      on(evt, fn) { handlers.set(evt, fn); }
    });
    assert.ok(handlers.has('tool_call'));
    assert.ok(handlers.has('tool_result'));
    assert.ok(handlers.has('session_start'));
    const res = handlers.get('tool_call')({ toolName: 'read' });
    assert.equal(res, undefined);
    const res2 = handlers.get('tool_result')({ toolName: 'read' });
    assert.equal(res2, undefined);
  });
});

describe('v1.3 Fresh Features: Headless Chrome E2E', () => {
  it('opens /prompts, /doctor + Arch Graph SVG, Tree DAG SVG, Ctrl+P @symbol jump, Zen Mode, and Replay export menu cleanly', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const tempRoot = await makeTempDir('q-v13-e2e-');
    const workspaceDir = path.join(tempRoot, 'workspace');
    const dataDir = path.join(tempRoot, 'data');
    const sessionDir = path.join(tempRoot, 'sessions');
    await mkdir(path.join(workspaceDir, 'src', 'ai'), { recursive: true });
    await mkdir(path.join(workspaceDir, 'src', 'core'), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(sessionDir, { recursive: true });

    await writeFile(
      path.join(workspaceDir, 'src', 'ai', 'helper.js'),
      'export function magicSparkHelper() { return 42; }\n',
      'utf8'
    );
    await writeFile(
      path.join(workspaceDir, 'src', 'core', 'runner.js'),
      'import { magicSparkHelper } from "../ai/helper.js";\nexport function runMagicWorkflow() { return magicSparkHelper(); }\n',
      'utf8'
    );

    const model = createMockModel(['Hello from v1.3 fresh workbench!']);
    const config = loadConfig({
      port: 0,
      sessionStore: 'sqlite',
      sqliteDbPath: path.join(dataDir, 'q.db'),
      sessionDir,
      workspaceRoot: workspaceDir,
      openAiModel: 'mock-v13-e2e',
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

    // 1. Send a message so we have a real session tree & session row
    await page.fill('#input', 'Say hi v1.3');
    await page.press('#input', 'Enter');
    await page.waitForFunction(
      () => document.body.innerText.includes('Hello from v1.3 fresh workbench!')
        && document.getElementById('status')?.textContent?.trim() === '就绪',
      null,
      { timeout: 10_000 }
    );

    // 2. Open /prompts via slash command and verify built-in templates render
    await page.fill('#input', '/prompts');
    await page.press('#input', 'Enter');
    const promptsModal = page.locator('#prompt-library-modal-overlay');
    await promptsModal.waitFor({ state: 'visible', timeout: 5_000 });
    await page.waitForFunction(
      () => document.querySelectorAll('#prompt-library-modal-overlay .agent-modal-card').length >= 4,
      null,
      { timeout: 5_000 }
    );
    await page.keyboard.press('Escape');
    await promptsModal.waitFor({ state: 'detached', timeout: 5_000 });

    // 3. Open /doctor via slash command -> verify checks -> switch to Arch Graph tab -> verify SVG
    await page.fill('#input', '/doctor');
    await page.press('#input', 'Enter');
    const doctorModal = page.locator('#doctor-modal-overlay');
    await doctorModal.waitFor({ state: 'visible', timeout: 5_000 });
    await page.waitForFunction(
      () => document.querySelectorAll('#doctor-modal-overlay .agent-modal-card').length >= 4,
      null,
      { timeout: 8_000 }
    );
    await doctorModal.locator('button', { hasText: 'ESM 架构依赖图' }).click();
    await doctorModal.locator('svg[role="img"][aria-label="工作区架构依赖图"]').waitFor({ state: 'visible', timeout: 5_000 });
    await page.keyboard.press('Escape');
    await doctorModal.waitFor({ state: 'detached', timeout: 5_000 });

    // 4. Open Session Tree tab -> toggle to SVG DAG view (`图形`) -> verify SVG renders
    await page.click('#open-tree-btn');
    const dagBtn = page.locator('.tree-view-btn[data-tree-view="dag"]');
    await dagBtn.waitFor({ state: 'visible', timeout: 5_000 });
    await dagBtn.click();
    await page.locator('#pane-tree svg[role="img"][aria-label="会话分支 DAG 图"]').waitFor({ state: 'visible', timeout: 5_000 });

    // 5. Ctrl+P -> @symbol jump -> jump to magicSparkHelper
    await page.keyboard.press('Control+p');
    const palInput = page.locator('#palette-input');
    await palInput.waitFor({ state: 'visible', timeout: 5_000 });
    await palInput.fill('@magicSparkHelper');
    const symItem = page.locator('#palette-list .palette-item', { hasText: 'magicSparkHelper' }).first();
    await symItem.waitFor({ state: 'visible', timeout: 5_000 });
    await symItem.click();
    await page.waitForFunction(
      () => document.getElementById('pane-preview')?.textContent?.includes('magicSparkHelper'),
      null,
      { timeout: 5_000 }
    );

    // 6. Toggle Zen Mode (Ctrl+Shift+Z) and exit with Escape
    await page.keyboard.press('Control+Shift+Z');
    await page.locator('#zen-exit-pill').waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(
      await page.evaluate(() => document.documentElement.classList.contains('is-zen-mode')),
      true
    );
    await page.keyboard.press('Escape');
    await page.locator('#zen-exit-pill').waitFor({ state: 'hidden', timeout: 5_000 });
    assert.equal(
      await page.evaluate(() => document.documentElement.classList.contains('is-zen-mode')),
      false
    );

    // 7. Verify Replay export option appears in session `···` overflow menu
    await page.locator('.session-item .session-more-btn').first().click({ force: true });
    const menu = page.locator('.session-action-menu');
    await menu.waitFor({ state: 'visible', timeout: 5_000 });
    assert.ok((await menu.innerText()).includes('导出交互回放 (.replay.html)'));
    await page.keyboard.press('Escape');

    assert.deepEqual(consoleErrors, []);
    assert.deepEqual(pageErrors, []);
  });
});
