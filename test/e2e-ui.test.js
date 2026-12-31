import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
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

async function waitForReadyStatus(page) {
  await page.waitForFunction(
    () => {
      const statusEl = document.getElementById('status');
      return statusEl && statusEl.textContent?.trim() === '就绪';
    },
    null,
    { timeout: 10_000 }
  );
}

/**
 * Wait until the workbench initial boot fetch has settled (`#status` shows "就绪").
 * @param {import('playwright-core').Page} page
 */
async function waitForAppReady(page) {
  await page.waitForSelector('#topbar-cdp-chip', { state: 'visible', timeout: 10_000 });
  await page.waitForSelector('#topbar-mode-badge', { state: 'visible', timeout: 10_000 });
  await waitForReadyStatus(page);
}

/**
 * Create an isolated temporary server/runtime backed by a fresh temp SQLite DB & workspace,
 * plus a headless Chrome page wired to collect console/page errors.
 */
async function createIsolatedE2E(options = {}) {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'q-e2e-ui-'));
  const workspaceDir = path.join(tempRoot, 'workspace');
  const dataDir = path.join(tempRoot, 'data');
  const sessionDir = path.join(tempRoot, 'sessions');
  const sqliteDbPath = path.join(dataDir, 'q.db');

  await mkdir(workspaceDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(sessionDir, { recursive: true });

  const model = options.model ?? createMockModel(options.scriptedTurns ?? ['E2E mock reply']);
  const enabledToolPacks = options.enabledToolPacks ?? ['files', 'data'];
  const config = loadConfig({
    port: 0,
    sessionStore: 'sqlite',
    sqliteDbPath,
    sessionDir,
    workspaceRoot: workspaceDir,
    openAiModel: 'mock-e2e-model',
    openAiBaseUrl: 'http://127.0.0.1:1/v1',
    openAiApiKey: '',
    contextWindowTokens: 128000,
    permissionMode: options.permissionMode ?? 'ask',
    enabledToolPacks,
    ...(options.maxToolRounds !== undefined ? { maxToolRounds: options.maxToolRounds } : {}),
    ...(options.deferredToolsEnabled !== undefined ? { deferredToolsEnabled: options.deferredToolsEnabled } : {}),
  });

  const runtime = createAgentRuntime({
    config,
    model,
    appRoot: workspaceDir,
    workspaceRoot: workspaceDir,
    enabledPacks: enabledToolPacks,
  });
  await runtime.init();

  const app = createAppServer({ runtime, config, publicDir: PUBLIC_DIR });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const failedResponses = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message || String(err));
  });
  page.on('response', (res) => {
    if (res.status() >= 400) {
      failedResponses.push(`${res.status()} ${res.url()}`);
    }
  });

  const cleanup = async () => {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    await app.close().catch(() => {});
    await rm(tempRoot, { recursive: true, force: true });
  };

  return {
    tempRoot,
    workspaceDir,
    sqliteDbPath,
    baseUrl,
    model,
    runtime,
    app,
    browser,
    context,
    page,
    consoleErrors,
    pageErrors,
    failedResponses,
    cleanup,
  };
}

function assertCleanPage(ctx) {
  assert.deepEqual(ctx.consoleErrors, [], `Unexpected console.error messages: ${JSON.stringify(ctx.consoleErrors)}`);
  assert.deepEqual(ctx.pageErrors, [], `Unexpected pageerror messages: ${JSON.stringify(ctx.pageErrors)}`);
  assert.deepEqual(ctx.failedResponses, [], `Unexpected HTTP >=400 responses: ${JSON.stringify(ctx.failedResponses)}`);
}

async function openSettingsModal(page) {
  await page.click('#open-settings');
  await page.waitForSelector('#settings-overlay:not([hidden])', { state: 'visible', timeout: 5_000 });
  await page.waitForSelector('#settings-body[data-active-tab="general"]', { state: 'visible', timeout: 5_000 });
  await page.waitForFunction(
    () => {
      const body = document.getElementById('settings-body');
      return body && body.textContent?.includes('SQLite') && !body.textContent?.includes('刷新中');
    },
    null,
    { timeout: 5_000 }
  );
}

async function selectSettingsTab(page, tabId) {
  const navItem = page.locator(`#settings-nav [data-settings-tab="${tabId}"]`);
  await navItem.waitFor({ state: 'visible', timeout: 5_000 });
  await navItem.click();
  await page.waitForSelector(`#settings-body[data-active-tab="${tabId}"]`, { state: 'visible', timeout: 5_000 });
}

async function readSettingsToolCount(page) {
  const text = await page.locator('#settings-body').evaluate((body) => {
    for (const row of body.querySelectorAll('.settings-kv')) {
      const k = row.querySelector('.settings-k')?.textContent?.trim();
      if (k === '已加载工具数') {
        return row.querySelector('.settings-v')?.textContent?.trim() || '';
      }
    }
    return '';
  });
  const match = /^(\d+)\s*个$/.exec(text);
  assert.ok(match, `Expected "已加载工具数" matching "<N> 个", got: ${JSON.stringify(text)}`);
  return Number(match[1]);
}

async function startMockHttpMcpServer() {
  const seenMethods = [];
  const server = http.createServer(async (req, res) => {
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
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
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
        serverInfo: { name: 'mock-e2e-mcp', version: '1.0.0' },
      };
    } else if (rpc.method === 'tools/list') {
      result = {
        tools: [
          {
            name: 'ping_e2e',
            description: 'Harmless E2E ping tool',
            inputSchema: {
              type: 'object',
              properties: {
                message: { type: 'string' },
              },
            },
          },
        ],
      };
    } else if (rpc.method === 'tools/call') {
      result = {
        content: [{ type: 'text', text: 'pong_e2e' }],
        isError: false,
      };
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } }));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Mcp-Session-Id': 'e2e-mcp-session-1',
    });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    seenMethods,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

describe('E2E UI regression (headless Chrome)', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx) {
      const toClose = ctx;
      ctx = null;
      await toClose.cleanup();
    }
  });

  it('loads cleanly with zero console/page errors, expected chrome labels, and no stale text', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // Ensure isolated SQLite DB is used (never live .agent-data/q.db)
    const health = await ctx.page.evaluate(() => fetch('/api/health').then((r) => r.json()));
    assert.equal(health.sessionStore, 'sqlite');
    assert.equal(path.resolve(health.sqliteDbPath), path.resolve(ctx.sqliteDbPath));
    assert.equal(health.permissionMode, 'ask');

    // Fresh launch defaults to 聊天 mode (no implicit project workspace)
    assert.equal((await ctx.page.locator('#new-project-btn').innerText()).trim(), '+ 项目');
    assert.equal(await ctx.page.locator('#topbar-cdp-chip').isVisible(), true);
    assert.equal((await ctx.page.locator('#topbar-mode-badge').innerText()).trim(), '聊天');
    assert.equal(await ctx.page.locator('.topbar-agent-controls').isHidden(), true);

    // Switching to 项目对话 reveals project topbar controls
    await ctx.page.click('.session-create-btn.is-project');
    await ctx.page.locator('#topbar-permission-chip').waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal((await ctx.page.locator('#topbar-permission-chip').innerText()).trim(), '询问');
    assert.equal((await ctx.page.locator('#topbar-workmode-chip').innerText()).trim(), '执行');
    assert.match((await ctx.page.locator('#topbar-tasks-chip').innerText()).trim(), /^任务\s+\d+$/);
    assert.equal((await ctx.page.locator('#topbar-checkpoints-chip').innerText()).trim(), '快照');

    // Sidebar session creation buttons (rendered with SVG plus icon + label span)
    const newChatBtn = ctx.page.locator('.session-create-btn.is-chat');
    const newProjectBtn = ctx.page.locator('.session-create-btn.is-project');
    assert.equal(await newChatBtn.isVisible(), true);
    assert.equal(await newChatBtn.locator('svg').count(), 1);
    assert.equal((await newChatBtn.innerText()).trim(), '聊天');
    assert.equal(await newProjectBtn.isVisible(), true);
    assert.equal(await newProjectBtn.locator('svg').count(), 1);
    assert.equal((await newProjectBtn.innerText()).trim(), '项目对话');

    // Sidebar filter strip
    const filterTexts = (await ctx.page.locator('.session-filter-strip .session-filter-btn').allInnerTexts())
      .map((s) => s.trim());
    assert.deepEqual(filterTexts, ['全部', '聊天', '当前项目']);

    // Initial dynamic context window label
    assert.equal((await ctx.page.locator('#context-usage-label').innerText()).trim(), '0%/128k');

    // Zero stale text anywhere in visible UI
    const visibleText = await ctx.page.evaluate(() => document.body.innerText);
    assert.ok(!visibleText.includes('纯聊天'), 'Visible UI must not contain stale text "纯聊天"');
    assert.ok(!visibleText.includes('JSONL 会话树'), 'Visible UI must not contain stale text "JSONL 会话树"');

    assertCleanPage(ctx);
  });

  it('opens workspace popover from "+ 项目", shows Q 工作区 (本体), and closes on Escape', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    await ctx.page.click('#new-project-btn');
    const popover = ctx.page.locator('.workspace-popover');
    await popover.waitFor({ state: 'visible', timeout: 5_000 });
    await ctx.page.waitForFunction(
      () => {
        const pop = document.querySelector('.workspace-popover');
        return pop && pop.textContent?.includes('Q 工作区 (本体)');
      },
      null,
      { timeout: 5_000 }
    );
    const popText = await popover.innerText();
    assert.ok(popText.includes('Q 工作区 (本体)'), `Expected "Q 工作区 (本体)" in popover, got: ${popText}`);

    await ctx.page.keyboard.press('Escape');
    await popover.waitFor({ state: 'detached', timeout: 5_000 });
    assertCleanPage(ctx);
  });

  it('switches between chat and project sessions, toggling mode badge and topbar chips', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // Click "+ 聊天" button
    await ctx.page.click('.session-create-btn.is-chat');
    const modeBadge = ctx.page.locator('#topbar-mode-badge');
    await modeBadge.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal((await modeBadge.innerText()).trim(), '聊天');

    // Execution and Ask chips are hidden in chat mode
    assert.equal(await ctx.page.locator('#topbar-workmode-chip').isHidden(), true);
    assert.equal(await ctx.page.locator('#topbar-permission-chip').isHidden(), true);
    assert.equal(await ctx.page.locator('.topbar-agent-controls').isHidden(), true);

    // Ensure no stale "纯聊天" text appears in chat mode either
    const chatVisibleText = await ctx.page.evaluate(() => document.body.innerText);
    assert.ok(!chatVisibleText.includes('纯聊天'), 'Chat mode visible UI must not contain stale text "纯聊天"');

    // Click "+ 项目对话" button to return chips and hide mode badge
    await ctx.page.click('.session-create-btn.is-project');
    await ctx.page.locator('#topbar-workmode-chip').waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await ctx.page.locator('#topbar-permission-chip').isVisible(), true);
    assert.equal(await modeBadge.isHidden(), true);

    assertCleanPage(ctx);
  });

  it('switches permission mode from 询问 to 只读 and back to 询问', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);
    await ctx.page.click('.session-create-btn.is-project');
    await ctx.page.locator('#topbar-permission-chip').waitFor({ state: 'visible', timeout: 5_000 });

    const permChip = ctx.page.locator('#topbar-permission-chip');
    assert.equal((await permChip.innerText()).trim(), '询问');

    // Open permission popover and select 只读
    await permChip.click();
    const popover = ctx.page.locator('.permission-popover');
    await popover.waitFor({ state: 'visible', timeout: 5_000 });
    await popover.locator('.permission-popover-option', { hasText: '只读' }).click();
    await popover.waitFor({ state: 'detached', timeout: 5_000 });
    await ctx.page.waitForFunction(
      () => document.getElementById('topbar-permission-chip')?.textContent?.trim() === '只读',
      null,
      { timeout: 5_000 }
    );

    // Switch back to 询问
    await permChip.click();
    await popover.waitFor({ state: 'visible', timeout: 5_000 });
    await popover.locator('.permission-popover-option', { hasText: '询问' }).click();
    await popover.waitFor({ state: 'detached', timeout: 5_000 });
    await ctx.page.waitForFunction(
      () => document.getElementById('topbar-permission-chip')?.textContent?.trim() === '询问',
      null,
      { timeout: 5_000 }
    );

    assertCleanPage(ctx);
  });

  it('toggles work mode from 执行 to 计划 and back to 执行', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);
    await ctx.page.click('.session-create-btn.is-project');
    await ctx.page.locator('#topbar-workmode-chip').waitFor({ state: 'visible', timeout: 5_000 });

    const workChip = ctx.page.locator('#topbar-workmode-chip');
    assert.equal((await workChip.innerText()).trim(), '执行');

    await workChip.click();
    await ctx.page.waitForFunction(
      () => document.getElementById('topbar-workmode-chip')?.textContent?.trim() === '计划',
      null,
      { timeout: 5_000 }
    );

    await workChip.click();
    await ctx.page.waitForFunction(
      () => document.getElementById('topbar-workmode-chip')?.textContent?.trim() === '执行',
      null,
      { timeout: 5_000 }
    );

    assertCleanPage(ctx);
  });

  it('renders SQLite/context/search rows in Settings and toggles MCP transport stdio <-> http', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    await openSettingsModal(ctx.page);
    const settingsText = await ctx.page.locator('#settings-body').innerText();
    assert.ok(settingsText.includes('SQLite'), 'Settings must show SQLite session store');
    assert.ok(!settingsText.includes('JSONL 会话树'), 'Settings must not show stale "JSONL 会话树"');
    assert.ok(!settingsText.includes('纯聊天'), 'Settings must not show stale "纯聊天"');
    assert.ok(settingsText.includes('上下文窗口'), 'Settings must show 上下文窗口 row');
    assert.ok(settingsText.includes('128k (128,000 tokens)'), `Expected 128k context window in Settings, got: ${settingsText}`);
    assert.ok(settingsText.includes('联网搜索提供方'), 'Settings must show 联网搜索提供方 row');

    // Verify left sidebar #settings-nav renders all peer category tabs
    const expectedNavTabs = [
      ['general', '常规与环境'],
      ['runtime', '权限与策略'],
      ['mcp', 'MCP 服务器'],
      ['cdp', 'CDP 浏览器'],
      ['search', '联网搜索'],
      ['automation', '自动化与 Hooks'],
      ['usage', '用量与模型'],
      ['updates', '软件更新'],
      ['shortcuts', '快捷键'],
    ];
    const navItems = ctx.page.locator('#settings-nav button.settings-nav-item[data-settings-tab]');
    assert.equal(await navItems.count(), expectedNavTabs.length, `Expected ${expectedNavTabs.length} peer tabs in #settings-nav`);
    for (const [tabId, label] of expectedNavTabs) {
      const item = ctx.page.locator(`#settings-nav button.settings-nav-item[data-settings-tab="${tabId}"]`);
      assert.equal(await item.isVisible(), true, `Expected Settings nav tab "${tabId}" to be visible`);
      const itemText = (await item.innerText()).trim();
      assert.ok(itemText.includes(label), `Expected Settings nav tab "${tabId}" to contain "${label}", got: ${itemText}`);
    }

    // Switch to MCP 服务器 tab inside unified Settings dialog (keeps #settings-overlay visible)
    await selectSettingsTab(ctx.page, 'mcp');
    assert.equal(await ctx.page.locator('#settings-overlay').isVisible(), true, 'Settings overlay must stay visible on MCP tab');
    const mcpPanel = ctx.page.locator('#settings-body .settings-mounted-panel[data-panel="mcp"]');
    await mcpPanel.waitFor({ state: 'visible', timeout: 5_000 });

    const transportSelect = mcpPanel.locator('select.agent-select');
    const cmdField = mcpPanel.locator('label.agent-form-field', { hasText: '命令 *' });
    const urlField = mcpPanel.locator('label.agent-form-field', { hasText: 'URL *' });

    // Default stdio
    assert.equal(await transportSelect.inputValue(), 'stdio');
    assert.equal(await cmdField.isVisible(), true);
    assert.equal(await urlField.isHidden(), true);

    // Switch stdio -> http
    await transportSelect.selectOption('http');
    assert.equal(await urlField.isVisible(), true);
    assert.equal(await cmdField.isHidden(), true);

    // Switch http -> stdio
    await transportSelect.selectOption('stdio');
    assert.equal(await cmdField.isVisible(), true);
    assert.equal(await urlField.isHidden(), true);

    // Seamlessly switch back to 常规与环境 tab without closing Settings
    await selectSettingsTab(ctx.page, 'general');
    assert.equal(await ctx.page.locator('#settings-overlay').isVisible(), true, 'Settings overlay must stay visible when returning to general');
    assert.ok(
      (await ctx.page.locator('#settings-body').innerText()).includes('SQLite'),
      'Returning to general tab must display SQLite overview'
    );

    // Verify sidebar quick-filter search matches by keyword, clears on first Escape, and Enter jumps to tab
    const searchInput = ctx.page.locator('#settings-search-input');
    await searchInput.fill('execpolicy');
    await ctx.page.waitForFunction(
      () => {
        const items = Array.from(document.querySelectorAll('#settings-nav button.settings-nav-item'));
        const visible = items.filter((el) => !el.hidden).map((el) => el.dataset.settingsTab);
        return visible.length === 1 && visible[0] === 'runtime';
      },
      null,
      { timeout: 5_000 }
    );
    // First Escape while filter has text clears the filter without closing Settings
    await searchInput.press('Escape');
    assert.equal(await searchInput.inputValue(), '');
    assert.equal(await ctx.page.locator('#settings-overlay').isVisible(), true);
    assert.equal(
      await ctx.page.locator('#settings-nav button.settings-nav-item:not([hidden])').count(),
      expectedNavTabs.length
    );

    // Filter + Enter jumps directly to the matching tab
    await searchInput.fill('快捷键');
    await searchInput.press('Enter');
    await ctx.page.waitForSelector('#settings-body[data-active-tab="shortcuts"]', { state: 'visible', timeout: 5_000 });
    assert.ok((await ctx.page.locator('#settings-body').innerText()).includes('Ctrl + ,'));

    // Escape closes Settings overlay cleanly, and Ctrl+, toggles Settings back open and closed
    await ctx.page.keyboard.press('Escape');
    await ctx.page.locator('#settings-overlay').waitFor({ state: 'hidden', timeout: 5_000 });

    await ctx.page.keyboard.press('Control+,');
    await ctx.page.locator('#settings-overlay').waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await searchInput.inputValue(), '');
    await ctx.page.keyboard.press('Control+,');
    await ctx.page.locator('#settings-overlay').waitFor({ state: 'hidden', timeout: 5_000 });
    assertCleanPage(ctx);
  });

  it('updates context window label dynamically when model meta is overridden', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);
    assert.equal((await ctx.page.locator('#context-usage-label').innerText()).trim(), '0%/128k');

    // Override model meta via embedded Usage tab inside Settings
    await openSettingsModal(ctx.page);
    await selectSettingsTab(ctx.page, 'usage');
    const usagePanel = ctx.page.locator('#settings-body .settings-mounted-panel[data-panel="usage"]');
    await usagePanel.waitFor({ state: 'visible', timeout: 5_000 });
    await ctx.page.waitForFunction(
      () => {
        const el = document.querySelector('#settings-body .agent-modal-meta');
        return Boolean(el && !el.textContent?.includes('正在加载'));
      },
      null,
      { timeout: 5_000 }
    );

    const ctxInput = usagePanel.locator('label.agent-form-field', { hasText: '上下文窗口 (Tokens)' }).locator('input');
    await ctxInput.fill('200000');
    await usagePanel.locator('button[type="submit"]', { hasText: '保存' }).click();

    await ctx.page.waitForFunction(
      () => document.getElementById('context-usage-label')?.textContent?.trim() === '0%/200k',
      null,
      { timeout: 5_000 }
    );

    // Switch directly back to general tab in-place and confirm updated dynamic context window
    await selectSettingsTab(ctx.page, 'general');
    assert.equal(await ctx.page.locator('#settings-overlay').isVisible(), true);
    await ctx.page.waitForFunction(
      () => document.getElementById('settings-body')?.textContent?.includes('200k (200,000 tokens)'),
      null,
      { timeout: 5_000 }
    );
    const settingsText = await ctx.page.locator('#settings-body').innerText();
    assert.ok(settingsText.includes('200k (200,000 tokens)'), `Expected updated 200k in Settings, got: ${settingsText}`);
    await ctx.page.keyboard.press('Escape');
    await ctx.page.locator('#settings-overlay').waitFor({ state: 'hidden', timeout: 5_000 });

    // Also verify override via API updates UI after reload
    const apiRes = await ctx.page.evaluate(async () => {
      const res = await fetch('/api/models/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'mock-e2e-model', contextWindowTokens: 1000000 }),
      });
      return { status: res.status, json: await res.json() };
    });
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.json.ok, true);

    await ctx.page.reload({ waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);
    assert.equal((await ctx.page.locator('#context-usage-label').innerText()).trim(), '0%/1M');

    assertCleanPage(ctx);
  });

  it('opens Usage, Search Config, Automation, Processes, and Checkpoints modals and closes each on Escape', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    const checkSettingsTab = async (tabId, expectedTitle, expectedTexts) => {
      await selectSettingsTab(ctx.page, tabId);
      const panel = ctx.page.locator(`#settings-body .settings-mounted-panel[data-panel="${tabId}"]`);
      await panel.waitFor({ state: 'visible', timeout: 5_000 });
      await ctx.page.waitForFunction(
        () => {
          const el = document.querySelector('#settings-body .agent-modal-meta');
          return Boolean(el && !el.textContent?.includes('正在加载') && !el.textContent?.includes('正在读取'));
        },
        null,
        { timeout: 5_000 }
      );
      const titleText = (await ctx.page.locator('#settings-pane-title').innerText()).trim();
      const bodyText = await ctx.page.locator('#settings-body').innerText();
      const combinedText = `${titleText}\n${bodyText}`;
      assert.ok(titleText.includes(expectedTitle), `Expected #settings-pane-title to include "${expectedTitle}", got: ${titleText}`);
      for (const snippet of expectedTexts) {
        assert.ok(combinedText.includes(snippet), `Expected "${snippet}" in Settings tab "${tabId}", got:\n${combinedText}`);
      }
      assert.ok(!combinedText.includes('加载失败'), `Settings tab "${tabId}" reported load failure:\n${combinedText}`);
      assert.ok(!combinedText.includes('纯聊天'), `Settings tab "${tabId}" contains stale text "纯聊天"`);
    };

    const checkModal = async (overlaySelector, expectedTexts, openFn) => {
      await openFn();
      const overlay = ctx.page.locator(overlaySelector);
      await overlay.waitFor({ state: 'visible', timeout: 5_000 });
      await ctx.page.waitForFunction(
        (sel) => {
          const el = document.querySelector(`${sel} .agent-modal-meta`);
          return el && !el.textContent?.includes('正在加载') && !el.textContent?.includes('正在读取');
        },
        overlaySelector,
        { timeout: 5_000 }
      );
      const text = await overlay.innerText();
      for (const snippet of expectedTexts) {
        assert.ok(text.includes(snippet), `Expected "${snippet}" in ${overlaySelector}, got:\n${text}`);
      }
      assert.ok(!text.includes('加载失败'), `Modal ${overlaySelector} reported load failure:\n${text}`);
      assert.ok(!text.includes('纯聊天'), `Modal ${overlaySelector} contains stale text "纯聊天"`);

      await ctx.page.keyboard.press('Escape');
      await overlay.waitFor({ state: 'detached', timeout: 5_000 });
    };

    // 1-3. Usage, Search Config, and Automation tabs inside unified Settings dialog
    await openSettingsModal(ctx.page);
    await checkSettingsTab('usage', '用量与模型配置', ['按模型统计', '按日趋势']);
    await checkSettingsTab('search', '联网搜索配置', ['搜索提供方', 'Tavily API Key', 'SearXNG Base URL']);
    await checkSettingsTab('automation', '自动化与故障转移', ['改后 Hooks', '定时任务', '模型故障转移链']);

    // Verify returning to general tab works before closing Settings on Escape
    await selectSettingsTab(ctx.page, 'general');
    assert.equal(await ctx.page.locator('#settings-overlay').isVisible(), true);
    assert.ok((await ctx.page.locator('#settings-body').innerText()).includes('SQLite'));
    await ctx.page.keyboard.press('Escape');
    await ctx.page.locator('#settings-overlay').waitFor({ state: 'hidden', timeout: 5_000 });

    // 4. Processes modal via topbar chip (project mode)
    await ctx.page.click('.session-create-btn.is-project');
    await ctx.page.locator('#topbar-tasks-chip').waitFor({ state: 'visible', timeout: 5_000 });
    await checkModal('#processes-modal-overlay', ['后台进程', '暂无后台进程记录'], async () => {
      await ctx.page.click('#topbar-tasks-chip');
    });

    // 5. Checkpoints modal via topbar chip
    await checkModal('#checkpoints-modal-overlay', ['文件快照与回滚', '当前会话尚无文件修改快照'], async () => {
      await ctx.page.click('#topbar-checkpoints-chip');
    });

    // 6. CDP Browser tab via topbar chip (opens unified Settings directly on cdp tab)
    await ctx.page.click('#topbar-cdp-chip');
    await ctx.page.waitForSelector('#settings-overlay:not([hidden])', { state: 'visible', timeout: 5_000 });
    await ctx.page.waitForSelector('#settings-body[data-active-tab="cdp"]', { state: 'visible', timeout: 5_000 });
    await ctx.page.locator('#settings-body .settings-mounted-panel[data-panel="cdp"]').waitFor({ state: 'visible', timeout: 5_000 });
    await ctx.page.waitForFunction(
      () => {
        const body = document.getElementById('settings-body');
        const refreshBtn = Array.from(body?.querySelectorAll('button') || [])
          .find((btn) => btn.textContent?.trim() === '刷新');
        return Boolean(body && body.textContent?.includes('127.0.0.1:9222') && refreshBtn && !refreshBtn.disabled);
      },
      null,
      { timeout: 5_000 }
    );
    const cdpTitle = (await ctx.page.locator('#settings-pane-title').innerText()).trim();
    const cdpText = `${cdpTitle}\n${await ctx.page.locator('#settings-body').innerText()}`;
    for (const snippet of ['CDP', '127.0.0.1:9222', '在聊天模式中允许使用 CDP 工具']) {
      assert.ok(cdpText.includes(snippet), `Expected "${snippet}" in Settings CDP tab, got:\n${cdpText}`);
    }
    assert.ok(!cdpText.includes('加载失败'), `Settings CDP tab reported load failure:\n${cdpText}`);
    assert.ok(!cdpText.includes('纯聊天'), 'Settings CDP tab contains stale text "纯聊天"');

    // Switching back to general tab works from CDP tab, and Escape hides Settings
    await selectSettingsTab(ctx.page, 'general');
    assert.equal(await ctx.page.locator('#settings-overlay').isVisible(), true);
    await ctx.page.waitForFunction(
      () => document.getElementById('settings-body')?.textContent?.includes('SQLite'),
      null,
      { timeout: 5_000 }
    );
    await ctx.page.keyboard.press('Escape');
    await ctx.page.locator('#settings-overlay').waitFor({ state: 'hidden', timeout: 5_000 });

    assertCleanPage(ctx);
  });

  it('surfaces 用量与模型窗口, 联网搜索配置, and 自动化 in Ctrl+K palette', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    await ctx.page.keyboard.press('Control+k');
    const paletteOverlay = ctx.page.locator('#palette-overlay');
    await paletteOverlay.waitFor({ state: 'visible', timeout: 5_000 });

    const listText = await ctx.page.locator('#palette-list').innerText();
    assert.ok(listText.includes('用量与模型窗口'), `Palette missing "用量与模型窗口":\n${listText}`);
    assert.ok(listText.includes('联网搜索配置'), `Palette missing "联网搜索配置":\n${listText}`);
    assert.ok(listText.includes('自动化'), `Palette missing "自动化":\n${listText}`);
    assert.ok(listText.includes('CDP'), `Palette missing "CDP":\n${listText}`);
    assert.ok(!listText.includes('纯聊天'), 'Palette must not contain stale text "纯聊天"');

    // Escape closes palette cleanly
    await ctx.page.keyboard.press('Escape');
    await paletteOverlay.waitFor({ state: 'hidden', timeout: 5_000 });
    assertCleanPage(ctx);
  });

  it('streams chat reply with TTFT/耗时 metrics and persists messages across reload', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const userText = 'E2E stream persistence prompt';
    const assistantChunks = ['Hello ', 'from ', 'streamed ', 'mock!'];
    const assistantText = assistantChunks.join('');

    ctx = await createIsolatedE2E({
      scriptedTurns: [
        {
          chunks: assistantChunks,
          delayMs: 25,
          usage: { promptTokens: 42, completionTokens: 12, totalTokens: 54 },
        },
      ],
    });
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // Default mode is 聊天
    assert.equal((await ctx.page.locator('#topbar-mode-badge').innerText()).trim(), '聊天');

    // Type message and submit via Enter
    const input = ctx.page.locator('#input');
    await input.fill(userText);
    await input.press('Enter');

    // Wait for streamed assistant message + visible metrics line containing TTFT and 耗时
    await ctx.page.waitForFunction(
      (expected) => {
        const messagesEl = document.getElementById('messages');
        const metricsEl = messagesEl?.querySelector('.message-metrics:not([hidden])');
        return Boolean(
          messagesEl?.innerText?.includes(expected) &&
          metricsEl &&
          metricsEl.textContent?.includes('TTFT') &&
          metricsEl.textContent?.includes('耗时')
        );
      },
      assistantText,
      { timeout: 10_000 }
    );

    const metricsText = await ctx.page.locator('#messages .message-metrics:not([hidden])').last().innerText();
    assert.ok(metricsText.includes('TTFT'), `Expected TTFT in metrics line, got: ${metricsText}`);
    assert.ok(metricsText.includes('耗时'), `Expected 耗时 in metrics line, got: ${metricsText}`);

    // Wait for run to finish cleanly before reloading
    await waitForReadyStatus(ctx.page);

    // Reload page and re-open the persisted session from the sidebar
    await ctx.page.reload({ waitUntil: 'networkidle' });
    await waitForReadyStatus(ctx.page);

    const sessionRow = ctx.page.locator('.session-item', { hasText: userText }).first();
    await sessionRow.waitFor({ state: 'visible', timeout: 5_000 });
    await sessionRow.locator('.session-item-main').click();

    await ctx.page.waitForFunction(
      ({ uText, aText }) => {
        const text = document.getElementById('messages')?.innerText || '';
        return text.includes(uText) && text.includes(aText);
      },
      { uText: userText, aText: assistantText },
      { timeout: 5_000 }
    );

    // Persisted session created from default 聊天 mode must remain 聊天 after reload
    const modeBadgeVisible = await ctx.page.locator('#topbar-mode-badge').isVisible();
    assert.equal(modeBadgeVisible, true, 'Expected persisted default 聊天 session to keep #topbar-mode-badge visible after reload');
    assert.equal((await ctx.page.locator('#topbar-mode-badge').innerText()).trim(), '聊天');

    assertCleanPage(ctx);
  });

  it('handles HITL approval card deny and allow-once flows for write tool calls', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const deniedRel = 'denied-e2e.txt';
    const allowedRel = 'allowed-e2e.txt';
    const allowedContent = 'approved content\nline two\n';

    ctx = await createIsolatedE2E({
      scriptedTurns: [
        {
          toolCalls: [
            {
              id: 'call_write_deny',
              name: 'write',
              arguments: { path: deniedRel, content: 'should not be created\n' },
            },
          ],
        },
        { content: 'Write denied as requested.' },
        {
          toolCalls: [
            {
              id: 'call_write_allow',
              name: 'write',
              arguments: { path: allowedRel, content: allowedContent },
            },
          ],
        },
        { content: 'Write allowed and completed.' },
      ],
    });
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // Switch to 项目对话 (ask mode)
    await ctx.page.click('.session-create-btn.is-project');
    await ctx.page.locator('#topbar-permission-chip').waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal((await ctx.page.locator('#topbar-permission-chip').innerText()).trim(), '询问');

    // --- Sub-flow 1: 拒绝 ---
    await ctx.page.locator('#input').fill('Create denied file');
    await ctx.page.click('#send-button');

    const denyCard = ctx.page.locator('.approval-card.is-pending');
    await denyCard.waitFor({ state: 'visible', timeout: 10_000 });
    await denyCard.locator('button', { hasText: '拒绝' }).click();

    await ctx.page.locator('.approval-card.is-resolved.is-denied').waitFor({ state: 'visible', timeout: 10_000 });
    const denyBadge = (await ctx.page.locator('.approval-card.is-denied .approval-status-badge').innerText()).trim();
    assert.equal(denyBadge, '已拒绝');

    await ctx.page.waitForFunction(
      () => document.getElementById('messages')?.innerText?.includes('Write denied as requested.'),
      null,
      { timeout: 10_000 }
    );
    await waitForReadyStatus(ctx.page);
    assert.equal(existsSync(path.join(ctx.workspaceDir, deniedRel)), false, 'Denied file must not exist on disk');

    // --- Sub-flow 2: 允许一次 ---
    await ctx.page.locator('#input').fill('Create allowed file');
    await ctx.page.click('#send-button');

    const allowCard = ctx.page.locator('.approval-card.is-pending');
    await allowCard.waitFor({ state: 'visible', timeout: 10_000 });
    await allowCard.locator('button', { hasText: '允许一次' }).click();

    await ctx.page.locator('.approval-card.is-resolved.is-allowed').waitFor({ state: 'visible', timeout: 10_000 });
    const allowBadge = (await ctx.page.locator('.approval-card.is-allowed .approval-status-badge').innerText()).trim();
    assert.equal(allowBadge, '已允许一次');

    const diffCard = ctx.page.locator(`.inline-diff-card[data-rel-path="${allowedRel}"]`);
    await diffCard.waitFor({ state: 'visible', timeout: 10_000 });

    const checkpointBar = ctx.page.locator('.checkpoint-bar');
    await checkpointBar.waitFor({ state: 'visible', timeout: 10_000 });

    await ctx.page.waitForFunction(
      () => document.getElementById('messages')?.innerText?.includes('Write allowed and completed.'),
      null,
      { timeout: 10_000 }
    );
    await waitForReadyStatus(ctx.page);

    const allowedAbs = path.join(ctx.workspaceDir, allowedRel);
    assert.equal(existsSync(allowedAbs), true, 'Allowed file must be created on disk');
    assert.equal(await readFile(allowedAbs, 'utf8'), allowedContent);

    assertCleanPage(ctx);
  });

  it('reverts a single inline diff hunk (撤销此块) and restores only that hunk on disk', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const relFile = 'multi-hunk.txt';
    const originalContent = [
      'line 1',
      'line 2 ORIGINAL',
      'line 3',
      'line 4',
      'line 5',
      'line 6',
      'line 7',
      'line 8',
      'line 9',
      'line 10',
      'line 11',
      'line 12 ORIGINAL',
      'line 13',
      'line 14',
    ].join('\n') + '\n';

    ctx = await createIsolatedE2E({
      scriptedTurns: [
        {
          toolCalls: [
            {
              id: 'call_edit_two_hunks',
              name: 'edit',
              arguments: {
                path: relFile,
                edits: [
                  { oldText: 'line 2 ORIGINAL', newText: 'line 2 UPDATED' },
                  { oldText: 'line 12 ORIGINAL', newText: 'line 12 UPDATED' },
                ],
              },
            },
          ],
        },
        { content: 'Edited multi-hunk.txt successfully.' },
      ],
    });

    const absFile = path.join(ctx.workspaceDir, relFile);
    await writeFile(absFile, originalContent, 'utf8');

    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    await ctx.page.click('.session-create-btn.is-project');
    await ctx.page.locator('#topbar-permission-chip').waitFor({ state: 'visible', timeout: 5_000 });

    await ctx.page.locator('#input').fill('Apply two edits to multi-hunk.txt');
    await ctx.page.click('#send-button');

    const pendingCard = ctx.page.locator('.approval-card.is-pending');
    await pendingCard.waitFor({ state: 'visible', timeout: 10_000 });
    await pendingCard.locator('button', { hasText: '允许一次' }).click();

    const diffCard = ctx.page.locator(`.inline-diff-card[data-rel-path="${relFile}"]`);
    await diffCard.waitFor({ state: 'visible', timeout: 10_000 });
    await ctx.page.locator('.checkpoint-bar').waitFor({ state: 'visible', timeout: 10_000 });
    await ctx.page.waitForFunction(
      () => document.getElementById('messages')?.innerText?.includes('Edited multi-hunk.txt successfully.'),
      null,
      { timeout: 10_000 }
    );
    await waitForReadyStatus(ctx.page);

    const editedOnDisk = await readFile(absFile, 'utf8');
    assert.ok(editedOnDisk.includes('line 2 UPDATED'), 'Expected first hunk edit on disk');
    assert.ok(editedOnDisk.includes('line 12 UPDATED'), 'Expected second hunk edit on disk');

    // Expand inline diff card and revert only the first hunk
    await diffCard.locator('summary.inline-diff-summary').click();
    const hunkBtns = diffCard.locator('.inline-diff-hunk-btn');
    await hunkBtns.first().waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await hunkBtns.count(), 2, 'Expected 2 separate diff hunks');

    const firstBtn = hunkBtns.nth(0);
    const secondBtn = hunkBtns.nth(1);
    assert.equal((await firstBtn.innerText()).trim(), '撤销此块');
    assert.equal((await secondBtn.innerText()).trim(), '撤销此块');

    await firstBtn.click();
    await ctx.page.waitForFunction(
      (sel) => {
        const btns = document.querySelectorAll(`${sel} .inline-diff-hunk-btn`);
        return btns.length >= 2 && btns[0].textContent?.trim() === '已撤销' && btns[0].disabled;
      },
      `.inline-diff-card[data-rel-path="${relFile}"]`,
      { timeout: 5_000 }
    );

    assert.equal((await firstBtn.innerText()).trim(), '已撤销');
    assert.equal(await firstBtn.isDisabled(), true);
    assert.equal((await secondBtn.innerText()).trim(), '撤销此块');
    assert.equal(await secondBtn.isDisabled(), false);

    const revertedOnDisk = await readFile(absFile, 'utf8');
    assert.ok(revertedOnDisk.includes('line 2 ORIGINAL'), 'First hunk must be reverted on disk');
    assert.ok(!revertedOnDisk.includes('line 2 UPDATED'), 'First hunk updated line must be removed');
    assert.ok(revertedOnDisk.includes('line 12 UPDATED'), 'Second hunk must remain applied on disk');

    assertCleanPage(ctx);
  });

  it('connects a remote Streamable HTTP MCP server and increments live tool count in Settings', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const mockMcp = await startMockHttpMcpServer();
    try {
      ctx = await createIsolatedE2E();
      await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
      await waitForAppReady(ctx.page);

      // Capture baseline tool count on general tab in Settings
      await openSettingsModal(ctx.page);
      const beforeToolCount = await readSettingsToolCount(ctx.page);

      // Switch to MCP 服务器 tab inside unified Settings dialog
      await selectSettingsTab(ctx.page, 'mcp');
      assert.equal(await ctx.page.locator('#settings-overlay').isVisible(), true);
      const mcpPanel = ctx.page.locator('#settings-body .settings-mounted-panel[data-panel="mcp"]');
      await mcpPanel.waitFor({ state: 'visible', timeout: 5_000 });

      // Configure remote HTTP MCP server
      await mcpPanel.locator('select.agent-select').selectOption('http');
      await mcpPanel.locator('label.agent-form-field', { hasText: '名称 *' }).locator('input').fill('E2E Mock HTTP');
      await mcpPanel.locator('label.agent-form-field', { hasText: 'URL *' }).locator('input').fill(mockMcp.url);
      await mcpPanel.locator('button[type="submit"]', { hasText: '保存' }).click();

      const serverCard = mcpPanel.locator('.agent-modal-card', { hasText: 'E2E Mock HTTP' });
      await serverCard.waitFor({ state: 'visible', timeout: 5_000 });
      assert.ok((await serverCard.innerText()).includes('未连接'));

      // Connect and verify 已连接 + 1 工具 + sidebar badge shows 1
      await serverCard.locator('button', { hasText: '连接' }).click();
      await ctx.page.waitForFunction(
        () => {
          const cards = Array.from(document.querySelectorAll('#settings-body .agent-modal-card'));
          const target = cards.find((c) => c.textContent?.includes('E2E Mock HTTP'));
          return Boolean(target && target.textContent?.includes('已连接') && target.textContent?.includes('1 工具'));
        },
        null,
        { timeout: 10_000 }
      );
      const connectedText = await serverCard.innerText();
      assert.ok(connectedText.includes('已连接'), `Expected 已连接 status, got: ${connectedText}`);
      assert.ok(connectedText.includes('1 工具'), `Expected 1 工具 status, got: ${connectedText}`);
      assert.ok(mockMcp.seenMethods.includes('initialize'), 'Mock MCP server should receive initialize');
      assert.ok(mockMcp.seenMethods.includes('tools/list'), 'Mock MCP server should receive tools/list');

      await ctx.page.waitForFunction(
        () => {
          const mcpNav = document.querySelector('#settings-nav [data-settings-tab="mcp"]');
          return Boolean(mcpNav && mcpNav.innerText?.includes('1'));
        },
        null,
        { timeout: 5_000 }
      );
      const mcpNavText = (await ctx.page.locator('#settings-nav [data-settings-tab="mcp"]').innerText()).trim();
      assert.ok(mcpNavText.includes('1'), `Expected MCP sidebar badge to show "1", got: ${mcpNavText}`);

      // Switch directly back to general tab and verify Settings tool count increased by 1
      await selectSettingsTab(ctx.page, 'general');
      assert.equal(await ctx.page.locator('#settings-overlay').isVisible(), true);
      await ctx.page.waitForFunction(
        (expectedCount) => {
          const body = document.getElementById('settings-body');
          return Boolean(
            body &&
            body.textContent?.includes(`${expectedCount} 个`) &&
            body.textContent?.includes('已连接 1 · 1 个工具')
          );
        },
        beforeToolCount + 1,
        { timeout: 5_000 }
      );
      const afterToolCount = await readSettingsToolCount(ctx.page);
      assert.equal(afterToolCount, beforeToolCount + 1, `Expected tool count to increase from ${beforeToolCount} to ${beforeToolCount + 1}, got ${afterToolCount}`);

      const settingsText = await ctx.page.locator('#settings-body').innerText();
      assert.ok(settingsText.includes('已连接 1 · 1 个工具'), `Expected MCP summary pill in Settings, got: ${settingsText}`);

      await ctx.page.keyboard.press('Escape');
      await ctx.page.locator('#settings-overlay').waitFor({ state: 'hidden', timeout: 5_000 });

      assertCleanPage(ctx);
    } finally {
      if (ctx) {
        const toClose = ctx;
        ctx = null;
        await toClose.cleanup();
      }
      await mockMcp.close();
    }
  });
});

describe('v1.0.2 UI E2E', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx) {
      const toClose = ctx;
      ctx = null;
      await toClose.cleanup();
    }
  });

  it('opens Context Breakdown card via clickable #context-usage-label and displays deferred savings', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E({
      enabledToolPacks: ['files', 'data', 'cdp', 'cs-demo'],
      deferredToolsEnabled: true,
    });
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // Switch to project mode so project deferred tool packs (cdp / cs-demo) apply
    await ctx.page.click('.session-create-btn.is-project');
    await ctx.page.locator('#topbar-permission-chip').waitFor({ state: 'visible', timeout: 5_000 });

    // Click #context-usage-label to open Inspector 「上下文」 tab
    const usageLabel = ctx.page.locator('#context-usage-label');
    assert.equal(await usageLabel.getAttribute('role'), 'button');
    await usageLabel.click();

    const contextTab = ctx.page.locator('.inspector-tab[data-tab="context"]');
    await ctx.page.waitForFunction(
      () => {
        const dock = document.getElementById('inspector-dock');
        const tab = document.querySelector('.inspector-tab[data-tab="context"]');
        return Boolean(
          dock &&
          !dock.hidden &&
          tab?.classList.contains('is-active') &&
          tab.getAttribute('aria-selected') === 'true'
        );
      },
      null,
      { timeout: 5_000 }
    );
    assert.equal(await contextTab.getAttribute('aria-selected'), 'true');

    const card = ctx.page.locator('#pane-context .ctx-breakdown-card');
    await card.waitFor({ state: 'visible', timeout: 5_000 });

    await ctx.page.waitForFunction(
      () => {
        const c = document.querySelector('#pane-context .ctx-breakdown-card');
        return Boolean(
          c &&
          c.querySelector('.ctx-breakdown-bar') &&
          c.querySelector('.ctx-breakdown-tools-meta') &&
          c.querySelector('.ctx-breakdown-saved-badge')
        );
      },
      null,
      { timeout: 5_000 }
    );

    const rowsCount = await card.locator('.ctx-breakdown-rows .ctx-breakdown-row').count();
    assert.ok(rowsCount > 0, 'Expected at least one context breakdown segment row');

    const savedBadgeText = (await card.locator('.ctx-breakdown-saved-badge').first().innerText()).trim();
    assert.match(savedBadgeText, /^已节省\s*~\S+\s*tok$/);

    const toolsMetaText = (await card.locator('.ctx-breakdown-tools-meta').innerText()).trim();
    assert.ok(toolsMetaText.includes('激活工具'), `Expected 激活工具 in meta row, got: ${toolsMetaText}`);
    assert.match(toolsMetaText, /延迟工具\s+[1-9]\d*/);

    // Refresh button inside breakdown card works cleanly
    await card.locator('button[title="刷新上下文拆解"]').click();
    await ctx.page.waitForFunction(
      () => Boolean(document.querySelector('#pane-context .ctx-breakdown-card .ctx-breakdown-bar')),
      null,
      { timeout: 5_000 }
    );

    assertCleanPage(ctx);
  });

  it('renders Request Trace Diagnostics in Stats tab with retry badge, cache 0% vs 未返回, refresh, and clear', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const baseModel = createMockModel([
      {
        chunks: ['Trace ', 'round one'],
        delayMs: 10,
        usage: {
          prompt_tokens: 120,
          completion_tokens: 20,
          total_tokens: 140,
          cached_tokens: 0,
        },
      },
      {
        chunks: ['Trace ', 'round two'],
        delayMs: 10,
        usage: {
          prompt_tokens: 80,
          completion_tokens: 15,
          total_tokens: 95,
        },
      },
    ]);

    let streamIdx = 0;
    const tracedModel = {
      ...baseModel,
      async *stream(opts) {
        const myIdx = streamIdx++;
        if (myIdx === 0) {
          opts?.onMeta?.({ retryCount: 2, httpStatus: 200, model: 'mock-e2e-model' });
        } else {
          opts?.onMeta?.({ httpStatus: 200, model: 'mock-e2e-model' });
        }
        yield* baseModel.stream(opts);
      },
    };

    ctx = await createIsolatedE2E({ model: tracedModel });
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // Turn 1: explicit cached_tokens=0 + retryCount=2
    await ctx.page.locator('#input').fill('First trace prompt');
    await ctx.page.locator('#input').press('Enter');
    await ctx.page.waitForFunction(
      () => document.getElementById('messages')?.innerText?.includes('Trace round one'),
      null,
      { timeout: 10_000 }
    );
    await waitForReadyStatus(ctx.page);

    // Turn 2: no cache field returned + no retries
    await ctx.page.locator('#input').fill('Second trace prompt');
    await ctx.page.locator('#input').press('Enter');
    await ctx.page.waitForFunction(
      () => document.getElementById('messages')?.innerText?.includes('Trace round two'),
      null,
      { timeout: 10_000 }
    );
    await waitForReadyStatus(ctx.page);

    // Open Inspector and switch to 「统计」 tab
    const dockOpen = await ctx.page.locator('#inspector-dock').evaluate((el) => !el.hidden);
    if (!dockOpen) {
      await ctx.page.click('#toggle-inspector');
    }
    await ctx.page.click('.inspector-tab[data-tab="stats"]');

    const traceCard = ctx.page.locator('#pane-stats .trace-card');
    await traceCard.waitFor({ state: 'visible', timeout: 5_000 });
    await ctx.page.waitForFunction(
      () => document.querySelectorAll('#pane-stats .trace-card .trace-item').length === 2,
      null,
      { timeout: 5_000 }
    );

    const cardText = await traceCard.innerText();
    assert.ok(cardText.includes('请求 Trace 诊断'), `Expected trace card title, got:\n${cardText}`);
    assert.ok(cardText.includes('2 条'), `Expected 2 条 badge, got:\n${cardText}`);

    const itemTexts = await traceCard.locator('.trace-item').allInnerTexts();
    const firstTraceItem = itemTexts.find((txt) => txt.includes('重试×2'));
    const secondTraceItem = itemTexts.find((txt) => !txt.includes('重试×'));

    assert.ok(firstTraceItem, `Expected a trace item with retry badge "重试×2", got:\n${itemTexts.join('\n---\n')}`);
    assert.ok(firstTraceItem.includes('缓存 0%'), `Expected explicit "缓存 0%" in retried trace item, got:\n${firstTraceItem}`);
    assert.ok(secondTraceItem, `Expected a trace item without retry badge, got:\n${itemTexts.join('\n---\n')}`);
    assert.ok(secondTraceItem.includes('缓存 未返回'), `Expected "缓存 未返回" when cache field omitted, got:\n${secondTraceItem}`);

    // Click Refresh button and verify traces persist
    await traceCard.locator('button', { hasText: '刷新' }).click();
    await ctx.page.waitForFunction(
      () => document.querySelectorAll('#pane-stats .trace-card .trace-item').length === 2,
      null,
      { timeout: 5_000 }
    );

    // Click Clear button and verify empty state
    await traceCard.locator('button', { hasText: '清空' }).click();
    await ctx.page.waitForFunction(
      () => {
        const card = document.querySelector('#pane-stats .trace-card');
        return Boolean(
          card &&
          card.textContent?.includes('0 条') &&
          card.textContent?.includes('当前会话暂无 LLM 请求 Trace')
        );
      },
      null,
      { timeout: 5_000 }
    );

    assertCleanPage(ctx);
  });

  it('validates maxToolRounds (0 or 10-1000) and persists runtime settings including deferredToolsEnabled across reload', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E({
      enabledToolPacks: ['files', 'data', 'cdp', 'cs-demo'],
      deferredToolsEnabled: true,
    });
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    await openSettingsModal(ctx.page);
    await selectSettingsTab(ctx.page, 'runtime');

    const card = ctx.page.locator('#settings-body .runtime-settings-card');
    await card.waitFor({ state: 'visible', timeout: 5_000 });

    const roundsInput = card.locator('input.runtime-settings-number');
    const saveBtn = card.locator('button', { hasText: '保存' });
    const deferCheckbox = card.locator('.runtime-settings-toggle input[type="checkbox"]');

    assert.equal(await deferCheckbox.isChecked(), true);

    // Out-of-range low value (5)
    await roundsInput.fill('5');
    await saveBtn.click();
    await card.locator('.runtime-settings-feedback.is-error').waitFor({ state: 'visible', timeout: 5_000 });
    assert.ok(
      (await card.locator('.runtime-settings-feedback.is-error').innerText()).includes('10–1000'),
      'Expected 10–1000 range validation error for value 5'
    );

    // Out-of-range high value (1500)
    await roundsInput.fill('1500');
    await saveBtn.click();
    await card.locator('.runtime-settings-feedback.is-error').waitFor({ state: 'visible', timeout: 5_000 });
    assert.ok(
      (await card.locator('.runtime-settings-feedback.is-error').innerText()).includes('10–1000'),
      'Expected 10–1000 range validation error for value 1500'
    );

    // Valid unlimited value (0) saves cleanly
    await roundsInput.fill('0');
    await saveBtn.click();
    await ctx.page.waitForFunction(
      () => {
        const fb = document.querySelector('#settings-body .runtime-settings-card .runtime-settings-feedback');
        return Boolean(fb && !fb.classList.contains('is-error') && fb.textContent?.includes('不限'));
      },
      null,
      { timeout: 5_000 }
    );

    // Valid value (42) saves cleanly
    await roundsInput.fill('42');
    await saveBtn.click();
    await ctx.page.waitForFunction(
      () => {
        const fb = document.querySelector('#settings-body .runtime-settings-card .runtime-settings-feedback');
        return Boolean(fb && !fb.classList.contains('is-error') && fb.textContent?.includes('42'));
      },
      null,
      { timeout: 5_000 }
    );

    // Toggle deferredToolsEnabled off
    await deferCheckbox.uncheck();
    await ctx.page.waitForFunction(
      () => {
        const fb = document.querySelector('#settings-body .runtime-settings-card .runtime-settings-feedback');
        return Boolean(fb && !fb.classList.contains('is-error') && fb.textContent?.includes('已关闭按需延迟加载'));
      },
      null,
      { timeout: 5_000 }
    );
    assert.equal(await deferCheckbox.isChecked(), false);

    // Reload page and confirm both settings persisted
    await ctx.page.reload({ waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);
    await openSettingsModal(ctx.page);
    await selectSettingsTab(ctx.page, 'runtime');

    const reloadedCard = ctx.page.locator('#settings-body .runtime-settings-card');
    await reloadedCard.waitFor({ state: 'visible', timeout: 5_000 });
    await ctx.page.waitForFunction(
      () => {
        const input = document.querySelector('#settings-body .runtime-settings-card input.runtime-settings-number');
        const cb = document.querySelector('#settings-body .runtime-settings-card .runtime-settings-toggle input[type="checkbox"]');
        return Boolean(input && input.value === '42' && cb && cb.checked === false);
      },
      null,
      { timeout: 5_000 }
    );

    assert.equal(await reloadedCard.locator('input.runtime-settings-number').inputValue(), '42');
    assert.equal(await reloadedCard.locator('.runtime-settings-toggle input[type="checkbox"]').isChecked(), false);

    assertCleanPage(ctx);
  });

  it('shows loop_warning and continues cleanly when clicking 「继续执行」 after repeated tool calls', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const targetFile = 'loop-target.txt';
    const repeatedTurns = Array.from({ length: 5 }, (_, idx) => ({
      toolCalls: [
        {
          id: `call_loop_read_${idx + 1}`,
          name: 'read',
          arguments: { path: targetFile },
        },
      ],
    }));

    const model = createMockModel([
      ...repeatedTurns,
      { content: 'Paused after detecting repeated read tool calls.' },
      (req) => {
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
        const userContent = typeof lastUser?.content === 'string'
          ? lastUser.content
          : JSON.stringify(lastUser?.content ?? '');
        assert.ok(userContent.includes('继续'), `Expected continue prompt to contain "继续", got: ${userContent}`);
        return { content: 'Resumed and completed cleanly!' };
      },
    ]);

    ctx = await createIsolatedE2E({
      model,
      enabledToolPacks: ['files', 'data'],
      permissionMode: 'ask',
    });
    await writeFile(path.join(ctx.workspaceDir, targetFile), 'hello loop check\n', 'utf8');

    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // Switch to project mode so the `read` tool is available
    await ctx.page.click('.session-create-btn.is-project');
    await ctx.page.locator('#topbar-permission-chip').waitFor({ state: 'visible', timeout: 5_000 });

    await ctx.page.locator('#input').fill('Inspect loop-target.txt');
    await ctx.page.click('#send-button');

    // Expect loop_warning inline notice (emitted at repeat count 3)
    const loopNotice = ctx.page.locator('#messages .inline-status-notice.tone-warn', { hasText: '循环防护提示' });
    await loopNotice.waitFor({ state: 'visible', timeout: 10_000 });

    // Expect wrap-up text and enabled 「继续执行」 button (loop_detected at repeat count 5)
    const continueBar = ctx.page.locator('#messages .limit-continue-bar.is-loop');
    await continueBar.waitFor({ state: 'visible', timeout: 10_000 });
    const continueBtn = continueBar.locator('button.limit-continue-btn');
    assert.equal((await continueBtn.innerText()).trim(), '继续执行');

    await ctx.page.waitForFunction(
      () => {
        const btn = document.querySelector('#messages .limit-continue-btn');
        const messagesText = document.getElementById('messages')?.innerText || '';
        return Boolean(
          btn &&
          !btn.disabled &&
          messagesText.includes('Paused after detecting repeated read tool calls.')
        );
      },
      null,
      { timeout: 10_000 }
    );

    // Persistent loop-pause banner text and preserved loop-paused status before clicking continue
    assert.equal(
      (await continueBar.locator('.limit-continue-text').innerText()).trim(),
      '检测到重复工具调用打转，已暂停总结'
    );
    await ctx.page.waitForFunction(
      () => document.getElementById('status')?.textContent?.trim() === '检测到重复工具调用打转，已暂停总结',
      null,
      { timeout: 10_000 }
    );

    // Clicking 「继续执行」 sends "继续" and completes cleanly
    await continueBtn.click();
    await ctx.page.waitForFunction(
      () => {
        const messagesText = document.getElementById('messages')?.innerText || '';
        const statusText = document.getElementById('status')?.textContent?.trim();
        return messagesText.includes('Resumed and completed cleanly!') && statusText === '就绪';
      },
      null,
      { timeout: 10_000 }
    );

    // Already-clicked continue button stays disabled after the resumed turn finishes
    assert.equal(await continueBtn.isDisabled(), true, 'Expected consumed continue button to remain disabled');
    assert.equal((await continueBtn.innerText()).trim(), '已继续');

    // Verify "继续" user message was sent and the mock model ran the resumed turn (5 reads + 1 wrap-up + 1 continue)
    const userMessages = await ctx.page.locator('#messages .message.user').allInnerTexts();
    assert.ok(userMessages.some((txt) => txt.includes('继续')), `Expected "继续" user message in chat, got: ${JSON.stringify(userMessages)}`);
    assert.equal(model.getCallCount(), 7, 'Expected 5 repeated tool calls + 1 wrap-up + 1 resumed turn');
    assertCleanPage(ctx);
  });
});

describe('v1.0.4 & P1 UI E2E', () => {
  let ctx = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup();
      ctx = null;
    }
  });

  it('persists apiProtocol (responses) and custom ExecPolicy rules across reload and deletion', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    await openSettingsModal(ctx.page);
    await selectSettingsTab(ctx.page, 'runtime');

    const protocolSelect = ctx.page.locator('#runtime-api-protocol-select');
    await protocolSelect.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await protocolSelect.inputValue(), 'chat_completions');

    // Switch API protocol to responses
    await protocolSelect.selectOption('responses');
    await ctx.page.waitForFunction(
      () => {
        const sel = document.getElementById('runtime-api-protocol-select');
        const fb = document.querySelector('#settings-body .runtime-settings-card .runtime-settings-feedback');
        return Boolean(
          sel &&
          !sel.disabled &&
          sel.value === 'responses' &&
          fb &&
          !fb.classList.contains('is-error') &&
          fb.textContent?.includes('Responses API')
        );
      },
      null,
      { timeout: 5_000 }
    );

    // Add a custom ExecPolicy rule via .exec-policy-form
    const policyForm = ctx.page.locator('#settings-body .exec-policy-form');
    await policyForm.waitFor({ state: 'visible', timeout: 5_000 });
    await policyForm.locator('.exec-policy-select').selectOption('allow');
    await policyForm.locator('.exec-policy-prefix-input').fill('mvn test');
    await policyForm.locator('.exec-policy-reason-input').fill('Allow maven tests');
    await policyForm.locator('.exec-policy-add-btn').click();

    const ruleItem = ctx.page.locator('#settings-body .exec-policy-list .exec-policy-item');
    await ruleItem.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal((await ruleItem.locator('.exec-policy-pill').innerText()).trim(), 'allow');
    assert.equal((await ruleItem.locator('.exec-policy-prefix').innerText()).trim(), 'mvn test');
    assert.equal((await ruleItem.locator('.exec-policy-reason').innerText()).trim(), 'Allow maven tests');
    await ctx.page.waitForFunction(
      () => {
        const fb = document.querySelector('#settings-body .exec-policy-feedback');
        return Boolean(fb && !fb.classList.contains('is-error') && fb.textContent?.includes('已添加规则'));
      },
      null,
      { timeout: 5_000 }
    );

    // Reload page and confirm both apiProtocol and ExecPolicy rule persisted
    await ctx.page.reload({ waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);
    await openSettingsModal(ctx.page);
    await selectSettingsTab(ctx.page, 'runtime');

    await ctx.page.waitForFunction(
      () => {
        const sel = document.getElementById('runtime-api-protocol-select');
        const items = document.querySelectorAll('#settings-body .exec-policy-list .exec-policy-item');
        return Boolean(
          sel &&
          sel.value === 'responses' &&
          items.length === 1 &&
          items[0].textContent?.includes('mvn test') &&
          items[0].textContent?.includes('Allow maven tests')
        );
      },
      null,
      { timeout: 5_000 }
    );
    const persistedItem = ctx.page.locator('#settings-body .exec-policy-list .exec-policy-item');
    assert.equal(await ctx.page.locator('#runtime-api-protocol-select').inputValue(), 'responses');
    assert.equal((await persistedItem.locator('.exec-policy-pill').innerText()).trim(), 'allow');
    assert.equal((await persistedItem.locator('.exec-policy-prefix').innerText()).trim(), 'mvn test');
    assert.equal((await persistedItem.locator('.exec-policy-reason').innerText()).trim(), 'Allow maven tests');

    // Delete the rule and verify empty list persists after reload
    await persistedItem.locator('.exec-policy-delete-btn').click();
    await ctx.page.locator('#settings-body .exec-policy-empty').waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await ctx.page.locator('#settings-body .exec-policy-list .exec-policy-item').count(), 0);

    await ctx.page.reload({ waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);
    await openSettingsModal(ctx.page);
    await selectSettingsTab(ctx.page, 'runtime');

    await ctx.page.locator('#settings-body .exec-policy-empty').waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await ctx.page.locator('#settings-body .exec-policy-list .exec-policy-item').count(), 0);
    assert.equal(await ctx.page.locator('#runtime-api-protocol-select').inputValue(), 'responses');
    assert.ok(
      (await ctx.page.locator('#settings-body .exec-policy-count').innerText()).trim().startsWith('0 /'),
      'Expected ExecPolicy count badge to reset to 0'
    );

    assertCleanPage(ctx);
  });

  it('renders trace usageKeys hint in Stats tab when cached_tokens is omitted', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const baseModel = createMockModel([
      {
        chunks: ['Usage ', 'keys check'],
        delayMs: 10,
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
        },
      },
    ]);

    const tracedModel = {
      ...baseModel,
      async *stream(opts) {
        opts?.onMeta?.({ httpStatus: 200, model: 'mock-e2e-model' });
        yield* baseModel.stream(opts);
      },
    };

    ctx = await createIsolatedE2E({ model: tracedModel });
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    await ctx.page.locator('#input').fill('Inspect usageKeys trace');
    await ctx.page.locator('#input').press('Enter');
    await ctx.page.waitForFunction(
      () => document.getElementById('messages')?.innerText?.includes('Usage keys check'),
      null,
      { timeout: 10_000 }
    );
    await waitForReadyStatus(ctx.page);

    const dockOpen = await ctx.page.locator('#inspector-dock').evaluate((el) => !el.hidden);
    if (!dockOpen) {
      await ctx.page.click('#toggle-inspector');
    }
    await ctx.page.click('.inspector-tab[data-tab="stats"]');

    const traceItem = ctx.page.locator('#pane-stats .trace-card .trace-item').first();
    await traceItem.waitFor({ state: 'visible', timeout: 5_000 });

    const itemText = await traceItem.innerText();
    assert.ok(itemText.includes('缓存 未返回'), `Expected "缓存 未返回" in trace item, got:\n${itemText}`);

    const keysEl = traceItem.locator('.trace-usage-keys');
    await keysEl.waitFor({ state: 'visible', timeout: 5_000 });
    const keysText = (await keysEl.innerText()).trim();
    assert.ok(keysText.startsWith('usage 字段:'), `Expected .trace-usage-keys to start with "usage 字段:", got: ${keysText}`);
    assert.ok(keysText.includes('prompt_tokens'), `Expected prompt_tokens in usageKeys hint, got: ${keysText}`);
    assert.ok(keysText.includes('completion_tokens'), `Expected completion_tokens in usageKeys hint, got: ${keysText}`);
    assert.ok(keysText.includes('total_tokens'), `Expected total_tokens in usageKeys hint, got: ${keysText}`);

    assertCleanPage(ctx);
  });

  it('isolates @ mention picker to project mode and manages removable @repomap chips', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // Ensure chat mode and verify typing "@" does NOT open .mention-popup
    await ctx.page.click('.session-create-btn.is-chat');
    const modeBadge = ctx.page.locator('#topbar-mode-badge');
    await modeBadge.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal((await modeBadge.innerText()).trim(), '聊天');

    const composerInput = ctx.page.locator('#input');
    await composerInput.click();
    await composerInput.pressSequentially('@');
    await ctx.page.waitForTimeout(300);
    assert.equal(await ctx.page.locator('.mention-popup').count(), 0, 'Mention popup must not open in chat mode');
    assert.equal(await ctx.page.locator('#autocomplete-menu').isHidden(), true, 'Autocomplete menu must stay hidden for @ in chat mode');

    // Switch to project mode and trigger @ mention popup
    await composerInput.fill('');
    await ctx.page.click('.session-create-btn.is-project');
    await ctx.page.locator('#topbar-permission-chip').waitFor({ state: 'visible', timeout: 5_000 });

    await composerInput.click();
    await composerInput.pressSequentially('@');

    const mentionPopup = ctx.page.locator('.mention-popup');
    await mentionPopup.waitFor({ state: 'visible', timeout: 5_000 });
    await ctx.page.waitForFunction(
      () => {
        const popup = document.querySelector('.mention-popup');
        return Boolean(
          popup &&
          popup.textContent?.includes('@git') &&
          popup.textContent?.includes('@repomap')
        );
      },
      null,
      { timeout: 5_000 }
    );

    const popupText = await mentionPopup.innerText();
    assert.ok(popupText.includes('@git'), `Expected @git in mention popup, got:\n${popupText}`);
    assert.ok(popupText.includes('@repomap'), `Expected @repomap in mention popup, got:\n${popupText}`);

    // Select @repomap and verify removable .mention-chip appears and can be cleared
    await mentionPopup.locator('.mention-item', { hasText: '@repomap' }).click();
    await mentionPopup.waitFor({ state: 'hidden', timeout: 5_000 });

    const repomapChip = ctx.page.locator('.mention-chip');
    await repomapChip.waitFor({ state: 'visible', timeout: 5_000 });
    assert.ok((await repomapChip.innerText()).includes('@repomap'), `Expected @repomap chip label, got: ${await repomapChip.innerText()}`);

    await repomapChip.locator('.mention-chip-remove').click();
    await ctx.page.waitForFunction(
      () => document.querySelectorAll('.mention-chip').length === 0,
      null,
      { timeout: 5_000 }
    );

    assertCleanPage(ctx);
  });

  it('renders collapsible subagent card for spawn_subagent and toggles Git Worktree modal via Ctrl+K', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const subagentTask = 'Inspect E2E workspace status';
    const subagentSummary = 'Subagent research finished cleanly.';
    const model = createMockModel([
      {
        toolCalls: [
          {
            id: 'call_sub_e2e_1',
            name: 'spawn_subagent',
            arguments: {
              role: 'research',
              task: subagentTask,
            },
          },
        ],
      },
      { content: subagentSummary },
      { content: 'Parent finished after subagent.' },
    ]);

    ctx = await createIsolatedE2E({
      model,
      enabledToolPacks: ['files', 'data'],
      permissionMode: 'auto',
    });
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // Switch to project mode so spawn_subagent is available
    await ctx.page.click('.session-create-btn.is-project');
    await ctx.page.locator('#topbar-permission-chip').waitFor({ state: 'visible', timeout: 5_000 });

    await ctx.page.locator('#input').fill('Delegate workspace inspection to subagent');
    await ctx.page.click('#send-button');

    await ctx.page.waitForFunction(
      () => document.getElementById('messages')?.innerText?.includes('Parent finished after subagent.'),
      null,
      { timeout: 10_000 }
    );
    await waitForReadyStatus(ctx.page);

    // Verify collapsible .subagent-card appears with status pill (已完成) and task text
    const subagentCard = ctx.page.locator('#messages details.subagent-card.is-done');
    await subagentCard.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal((await subagentCard.locator('.subagent-card-status').innerText()).trim(), '已完成');
    assert.ok(
      (await subagentCard.locator('.subagent-card-task').innerText()).includes(subagentTask),
      `Expected subagent card task text to include "${subagentTask}"`
    );

    // Verify card toggles open on summary click and displays child summary
    assert.equal(await subagentCard.getAttribute('open'), null, 'Expected subagent card to start collapsed');
    await subagentCard.locator('.subagent-card-summary').click();
    await ctx.page.waitForFunction(
      () => Boolean(document.querySelector('#messages details.subagent-card.is-done')?.hasAttribute('open')),
      null,
      { timeout: 5_000 }
    );
    assert.ok(
      (await subagentCard.locator('.subagent-card-summary-text').innerText()).includes(subagentSummary),
      `Expected subagent summary text "${subagentSummary}"`
    );
    assert.equal(model.getCallCount(), 3, 'Expected parent call + child subagent call + parent wrap-up call');

    // Open Ctrl+K palette, filter for Worktree, and launch Git Worktree 隔离管理 modal
    await ctx.page.keyboard.press('Control+k');
    const paletteOverlay = ctx.page.locator('#palette-overlay');
    await paletteOverlay.waitFor({ state: 'visible', timeout: 5_000 });

    await ctx.page.locator('#palette-input').fill('Worktree');
    const worktreePaletteItem = ctx.page.locator('#palette-list .palette-item', { hasText: 'Git Worktree 隔离管理' });
    await worktreePaletteItem.waitFor({ state: 'visible', timeout: 5_000 });
    await worktreePaletteItem.click();

    const worktreeOverlay = ctx.page.locator('#worktree-modal-overlay');
    await worktreeOverlay.waitFor({ state: 'visible', timeout: 5_000 });
    const createForm = worktreeOverlay.locator('form.agent-form-card');
    await createForm.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(
      (await createForm.locator('button[type="submit"]').innerText()).trim(),
      '创建隔离 Worktree'
    );

    // Wait for Worktree list load to settle (matching checkModal helper convention)
    // and ensure Escape closes the modal cleanly even immediately after launching from Ctrl+K.
    await ctx.page.waitForFunction(
      () => {
        const el = document.querySelector('#worktree-modal-overlay .agent-modal-meta');
        return Boolean(el && !el.textContent?.includes('正在加载') && !el.textContent?.includes('正在读取'));
      },
      null,
      { timeout: 5_000 }
    );

    // Close Worktree modal cleanly on Escape
    await ctx.page.keyboard.press('Escape');
    await worktreeOverlay.waitFor({ state: 'detached', timeout: 5_000 });

    assertCleanPage(ctx);
  });

  it('shows update badge dot, dynamic tooltip, and one-time toast when desktop updater reports new versions', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.addInitScript(() => {
      const listeners = [];
      let state = {
        status: 'available',
        currentVersion: '1.0.4',
        availableVersion: '1.0.5',
        supported: true,
        isPackaged: true,
        config: {
          sourceType: 'github',
          owner: 'ty1dcz',
          repo: 'QCode',
          hasToken: false,
          tokenSource: 'none',
          autoCheck: true,
          allowPrerelease: false,
        },
      };
      window.desktopAPI = {
        getUpdaterState: async () => ({ ...state }),
        checkForUpdates: async () => ({ ok: true, state: { ...state } }),
        downloadUpdate: async () => ({ ok: true, state: { ...state } }),
        installUpdate: async () => ({ ok: true }),
        saveUpdaterConfig: async () => ({ ok: true, state: { ...state } }),
        onUpdaterState: (cb) => {
          listeners.push(cb);
          return () => {};
        },
      };
      window.__emitUpdaterState = (next) => {
        state = { ...state, ...next };
        for (const cb of listeners) cb({ ...state });
      };
    });

    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // 1. Initial available state from getUpdaterState() lights up badge + tooltip + toast
    const settingsBadge = ctx.page.locator('#settings-update-badge');
    const sidebarBadge = ctx.page.locator('#sidebar-update-badge');
    await settingsBadge.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await settingsBadge.getAttribute('data-status'), 'available');
    assert.equal(await sidebarBadge.getAttribute('data-status'), 'available');
    assert.ok(
      (await ctx.page.locator('#open-settings').getAttribute('title'))?.includes('v1.0.5'),
      'Expected #open-settings title to mention v1.0.5'
    );
    await ctx.page.waitForFunction(
      () => document.body.innerText.includes('发现新版本 v1.0.5'),
      null,
      { timeout: 5_000 }
    );

    // Re-emitting the same available state must not duplicate the toast
    const toastCountBefore = await ctx.page.locator('.toast', { hasText: '发现新版本 v1.0.5' }).count();
    await ctx.page.evaluate(() => window.__emitUpdaterState({ status: 'available', availableVersion: '1.0.5' }));
    const toastCountAfter = await ctx.page.locator('.toast', { hasText: '发现新版本 v1.0.5' }).count();
    assert.equal(toastCountAfter, toastCountBefore, 'Expected duplicate available event not to stack duplicate toasts');

    // 2. Downloading state switches badge dot to amber (.is-downloading) and shows progress in tooltip
    await ctx.page.evaluate(() => window.__emitUpdaterState({ status: 'downloading', availableVersion: '1.0.5', progressPercent: 48 }));
    await ctx.page.waitForFunction(
      () => document.getElementById('settings-update-badge')?.classList.contains('is-downloading'),
      null,
      { timeout: 5_000 }
    );
    assert.ok(
      (await ctx.page.locator('#open-settings').getAttribute('title'))?.includes('48%'),
      'Expected downloading progress percentage in #open-settings title'
    );

    // 3. Downloaded state switches badge back to ready color and updates tooltip
    await ctx.page.evaluate(() => window.__emitUpdaterState({ status: 'downloaded', availableVersion: '1.0.5', progressPercent: 100 }));
    await ctx.page.waitForFunction(
      () => {
        const el = document.getElementById('settings-update-badge');
        return Boolean(el && !el.hidden && !el.classList.contains('is-downloading') && el.getAttribute('data-status') === 'downloaded');
      },
      null,
      { timeout: 5_000 }
    );
    assert.ok(
      (await ctx.page.locator('#open-settings').getAttribute('title'))?.includes('重启安装'),
      'Expected restart-to-install hint in #open-settings title'
    );

    // 4. not-available state hides both badges and restores default title
    await ctx.page.evaluate(() => window.__emitUpdaterState({ status: 'not-available', availableVersion: '' }));
    await settingsBadge.waitFor({ state: 'hidden', timeout: 5_000 });
    assert.equal(await sidebarBadge.isHidden(), true);
    assert.equal(await ctx.page.locator('#open-settings').getAttribute('title'), '设置与运行环境 (Ctrl+,)');

    assertCleanPage(ctx);
  });

  it('auto-refreshes File Explorer after a turn writes files into a previously empty workspace and formats 512000 as 512k', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const createdFile = 'explorer-created.txt';
    ctx = await createIsolatedE2E({
      permissionMode: 'auto',
      scriptedTurns: [
        {
          toolCalls: [
            {
              id: 'call_write_explorer_1',
              name: 'write',
              arguments: { path: createdFile, content: 'hello explorer\n' },
            },
          ],
        },
        { content: 'Created explorer-created.txt successfully.' },
      ],
    });
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // 1. Switch to project mode first, then open Explorer while workspace is empty -> shows 工作区为空
    await ctx.page.click('.session-create-btn.is-project');
    await ctx.page.locator('#topbar-permission-chip').waitFor({ state: 'visible', timeout: 5_000 });
    await ctx.page.click('.activity-btn[data-view="explorer"]');
    await ctx.page.waitForFunction(
      () => document.getElementById('panel-explorer')?.innerText?.includes('工作区为空'),
      null,
      { timeout: 5_000 }
    );

    // 2. Run a turn that writes a file while Explorer stays open
    await ctx.page.locator('#input').fill(`Write ${createdFile}`);
    await ctx.page.click('#send-button');
    await ctx.page.waitForFunction(
      () => document.getElementById('messages')?.innerText?.includes('Created explorer-created.txt successfully.'),
      null,
      { timeout: 10_000 }
    );
    await waitForReadyStatus(ctx.page);

    // Explorer must automatically show the new file without clicking manual refresh
    await ctx.page.waitForFunction(
      (name) => document.getElementById('panel-explorer')?.innerText?.includes(name),
      createdFile,
      { timeout: 5_000 }
    );

    // 3. Also verify switching away and writing externally refreshes on tab revisit after TTL
    const externalFile = 'external-created.txt';
    await ctx.page.click('.activity-btn[data-view="sessions"]');
    await writeFile(path.join(ctx.workspaceDir, externalFile), 'external\n', 'utf8');
    await ctx.page.waitForTimeout(2650);
    await ctx.page.click('.activity-btn[data-view="explorer"]');
    await ctx.page.waitForFunction(
      (name) => document.getElementById('panel-explorer')?.innerText?.includes(name),
      externalFile,
      { timeout: 5_000 }
    );

    // 4. Verify 512000 displays cleanly as 512k (not 500k)
    const apiRes = await ctx.page.evaluate(async () => {
      const res = await fetch('/api/models/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'mock-e2e-model', contextWindowTokens: 512000 }),
      });
      return res.status;
    });
    assert.equal(apiRes, 200);
    await ctx.page.reload({ waitUntil: 'networkidle' });
    await waitForReadyStatus(ctx.page);
    assert.equal((await ctx.page.locator('#context-usage-label').innerText()).trim(), '0%/512k');

    assertCleanPage(ctx);
  });

  it('supports /help & /settings [tab] slash commands, MCP lossless edit, Automation in-place edit, Usage presets, Search reset, ExecPolicy dedup, and modal focus trap', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // 1. Slash command /help renders markdown help (verifying leading-slash dispatch fix)
    const composerInput = ctx.page.locator('#input');
    await composerInput.fill('/help');
    await composerInput.press('Enter');
    await ctx.page.waitForFunction(
      () => {
        const text = document.getElementById('messages')?.innerText || '';
        return text.includes('可用斜杠命令') && text.includes('Ctrl+,');
      },
      null,
      { timeout: 5_000 }
    );

    // 2. Slash command /settings mcp opens unified Settings directly on MCP tab
    await composerInput.fill('/settings mcp');
    await composerInput.press('Enter');
    await ctx.page.waitForSelector('#settings-overlay:not([hidden])', { state: 'visible', timeout: 5_000 });
    await ctx.page.waitForSelector('#settings-body[data-active-tab="mcp"]', { state: 'visible', timeout: 5_000 });

    // 3. MCP lossless args with spaces + locked ID during edit
    const mcpPanel = ctx.page.locator('#settings-body .settings-mounted-panel[data-panel="mcp"]');
    await mcpPanel.waitFor({ state: 'visible', timeout: 5_000 });
    const mcpIdInput = mcpPanel.locator('label.agent-form-field', { hasText: 'ID（可选）' }).locator('input');
    const mcpNameInput = mcpPanel.locator('label.agent-form-field', { hasText: '名称 *' }).locator('input');
    const mcpCmdInput = mcpPanel.locator('label.agent-form-field', { hasText: '命令 *' }).locator('input');
    const mcpArgsInput = mcpPanel.locator('label.agent-form-field', { hasText: '参数（args）' }).locator('textarea');

    await mcpIdInput.fill('fs-spaced');
    await mcpNameInput.fill('Spaced Server');
    await mcpCmdInput.fill('node');
    await mcpArgsInput.fill('-y "C:\\My Folder\\server.js"');
    await mcpPanel.locator('button[type="submit"]').click();

    const mcpCard = mcpPanel.locator('.agent-modal-card', { hasText: 'Spaced Server' });
    await mcpCard.waitFor({ state: 'visible', timeout: 5_000 });
    await mcpCard.locator('button', { hasText: '编辑' }).click();

    assert.equal(await mcpCard.evaluate((el) => el.classList.contains('is-editing')), true);
    assert.equal(await mcpIdInput.evaluate((el) => el.readOnly), true, 'Expected MCP ID input to be readOnly while editing');
    const editedArgs = await mcpArgsInput.inputValue();
    assert.ok(editedArgs.includes('"C:\\My Folder\\server.js"') || editedArgs.includes('"C:\\\\My Folder\\\\server.js"'), `Expected quoted path in args, got: ${editedArgs}`);

    await mcpNameInput.fill('Spaced Server Updated');
    await mcpPanel.locator('button[type="submit"]', { hasText: '保存修改' }).click();
    await mcpPanel.locator('.agent-modal-card', { hasText: 'Spaced Server Updated' }).waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await mcpPanel.locator('.agent-modal-card').count(), 1, 'Editing existing MCP server must update in place without duplicating');
    assert.equal(await mcpIdInput.evaluate((el) => el.readOnly), false, 'Expected MCP ID input to unlock after save');

    // 4. Automation in-place editing for Post-Edit Hooks & Scheduled Tasks
    await selectSettingsTab(ctx.page, 'automation');
    const autoPanel = ctx.page.locator('#settings-body .settings-mounted-panel[data-panel="automation"]');
    await autoPanel.waitFor({ state: 'visible', timeout: 5_000 });
    await ctx.page.waitForFunction(
      () => !document.querySelector('#settings-body .agent-modal-meta')?.textContent?.includes('正在加载'),
      null,
      { timeout: 5_000 }
    );

    const hookForm = autoPanel.locator('form.agent-form-card').first();
    await hookForm.locator('label.agent-form-field', { hasText: 'Hook 名称' }).locator('input').fill('Lint Hook');
    await hookForm.locator('label.agent-form-field', { hasText: '命令 *' }).locator('input').fill('echo lint-v1');
    await hookForm.locator('button[type="submit"]').click();

    const hookCard = autoPanel.locator('.agent-modal-card', { hasText: 'Lint Hook' });
    await hookCard.waitFor({ state: 'visible', timeout: 5_000 });
    await hookCard.locator('button', { hasText: '编辑' }).click();
    assert.equal(await hookCard.evaluate((el) => el.classList.contains('is-editing')), true);
    await hookForm.locator('label.agent-form-field', { hasText: '命令 *' }).locator('input').fill('echo lint-v2');
    await hookForm.locator('button[type="submit"]', { hasText: '保存 Hook' }).click();
    await autoPanel.locator('.agent-modal-card', { hasText: 'echo lint-v2' }).waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await autoPanel.locator('.agent-section-box').first().locator('.agent-modal-card').count(), 1, 'Editing Hook must update in place');

    // 5. Usage Context Window preset pills (1M -> 1048576)
    await selectSettingsTab(ctx.page, 'usage');
    const usagePanel = ctx.page.locator('#settings-body .settings-mounted-panel[data-panel="usage"]');
    await usagePanel.waitFor({ state: 'visible', timeout: 5_000 });
    await ctx.page.waitForFunction(
      () => !document.querySelector('#settings-body .agent-modal-meta')?.textContent?.includes('正在加载'),
      null,
      { timeout: 5_000 }
    );
    const preset1M = usagePanel.locator('.ctx-preset-btn', { hasText: '1M' });
    await preset1M.click();
    const ctxInput = usagePanel.locator('label.agent-form-field', { hasText: '上下文窗口 (Tokens)' }).locator('input');
    assert.equal(await ctxInput.inputValue(), '1048576');
    assert.equal(await preset1M.evaluate((el) => el.classList.contains('is-active')), true);

    // 6. Search Config dirty reset & refresh button
    await selectSettingsTab(ctx.page, 'search');
    const searchPanel = ctx.page.locator('#settings-body .settings-mounted-panel[data-panel="search"]');
    await searchPanel.waitFor({ state: 'visible', timeout: 5_000 });
    await ctx.page.waitForFunction(
      () => !document.querySelector('#settings-body .agent-modal-meta')?.textContent?.includes('正在读取'),
      null,
      { timeout: 5_000 }
    );
    const searchResetBtn = searchPanel.locator('button', { hasText: '重置' });
    assert.equal(await searchResetBtn.isHidden(), true);
    const searxInput = searchPanel.locator('label.agent-form-field', { hasText: 'SearXNG Base URL' }).locator('input');
    await searxInput.fill('https://searx.local');
    await searchResetBtn.waitFor({ state: 'visible', timeout: 5_000 });
    await searchResetBtn.click();
    assert.equal(await searxInput.inputValue(), '');
    assert.equal(await searchResetBtn.isHidden(), true);

    // 7. ExecPolicy duplicate rule prevention
    await selectSettingsTab(ctx.page, 'runtime');
    const policyForm = ctx.page.locator('#settings-body .exec-policy-form');
    await policyForm.waitFor({ state: 'visible', timeout: 5_000 });
    await policyForm.locator('.exec-policy-select').selectOption('allow');
    await policyForm.locator('.exec-policy-prefix-input').fill('npm test');
    await policyForm.locator('.exec-policy-add-btn').click();
    await ctx.page.locator('#settings-body .exec-policy-list .exec-policy-item').waitFor({ state: 'visible', timeout: 5_000 });

    await policyForm.locator('.exec-policy-select').selectOption('allow');
    await policyForm.locator('.exec-policy-prefix-input').fill('npm   test');
    await policyForm.locator('.exec-policy-add-btn').click();
    await ctx.page.waitForFunction(
      () => {
        const fb = document.querySelector('#settings-body .exec-policy-feedback.is-error');
        return Boolean(fb && fb.textContent?.includes('已存在'));
      },
      null,
      { timeout: 5_000 }
    );
    assert.equal(await ctx.page.locator('#settings-body .exec-policy-list .exec-policy-item').count(), 1);

    // 8. Modal focus trap keeps Tab inside .settings-dialog
    await ctx.page.locator('#close-settings').focus();
    await ctx.page.keyboard.press('Tab');
    const focusInsideSettings = await ctx.page.evaluate(() => {
      const dialog = document.querySelector('#settings-overlay .settings-dialog');
      return Boolean(dialog && dialog.contains(document.activeElement));
    });
    assert.equal(focusInsideSettings, true, 'Tab from last focusable element must wrap inside Settings dialog');

    // Close and verify Chinese alias slash command /settings 自动化
    await ctx.page.keyboard.press('Escape');
    await ctx.page.locator('#settings-overlay').waitFor({ state: 'hidden', timeout: 5_000 });
    await composerInput.fill('/settings 自动化');
    await composerInput.press('Enter');
    await ctx.page.waitForSelector('#settings-body[data-active-tab="automation"]', { state: 'visible', timeout: 5_000 });
    await ctx.page.keyboard.press('Escape');
    await ctx.page.locator('#settings-overlay').waitFor({ state: 'hidden', timeout: 5_000 });

    assertCleanPage(ctx);
  });

  it('supports creating multiple project workspaces cleanly with live sync, sidebar grouping, explorer switcher, and reload persistence', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    ctx = await createIsolatedE2E();
    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // Starts in 聊天 mode
    assert.equal((await ctx.page.locator('#workspace-path').innerText()).trim(), '聊天 · 不绑定项目 ▾');

    // 1. Open "+ 项目", check empty-name inline error & live path preview
    await ctx.page.click('#new-project-btn');
    const popover = ctx.page.locator('.workspace-popover');
    await popover.waitFor({ state: 'visible', timeout: 5_000 });

    await popover.locator('button', { hasText: '创建并切换' }).click();
    const inlineErr = popover.locator('.workspace-inline-error');
    await inlineErr.waitFor({ state: 'visible', timeout: 5_000 });
    assert.match((await inlineErr.innerText()).trim(), /请输入项目名称/);

    const nameInput = popover.locator('input[placeholder*="项目名称"]');
    await nameInput.fill('multi-proj-a');
    assert.equal(await inlineErr.isHidden(), true, 'Inline error should clear when user types');
    const previewText = (await popover.locator('.workspace-path-preview').innerText()).trim();
    assert.match(previewText, /multi-proj-a/);

    // 2. Click "仅创建" -> keeps popover open, immediately updates list & clears input for next project
    await popover.locator('button', { hasText: '仅创建' }).click();
    await ctx.page.waitForFunction(
      () => {
        const rows = Array.from(document.querySelectorAll('.workspace-popover .workspace-row'));
        return rows.some((r) => r.textContent?.includes('multi-proj-a'));
      },
      null,
      { timeout: 5_000 }
    );
    assert.equal(await popover.isVisible(), true, 'Popover must stay open after 仅创建');
    assert.equal(await nameInput.inputValue(), '', 'Name input must reset after 仅创建');

    // 3. Create second project with "创建并切换" -> auto-leaves chat mode & binds fresh project session
    await nameInput.fill('multi-proj-b');
    await popover.locator('button', { hasText: '创建并切换' }).click();
    await popover.waitFor({ state: 'detached', timeout: 5_000 });

    await ctx.page.waitForFunction(
      () => {
        const pathEl = document.getElementById('workspace-path');
        const badge = document.getElementById('topbar-mode-badge');
        return Boolean(pathEl?.textContent?.includes('multi-proj-b') && badge?.hidden);
      },
      null,
      { timeout: 5_000 }
    );

    // Both projects must be visible as distinct project groups in Sessions sidebar (even multi-proj-a with 0 sessions)
    const sessionPanelText = await ctx.page.locator('#panel-sessions').innerText();
    assert.ok(sessionPanelText.includes('multi-proj-b'), `Expected multi-proj-b in sessions panel, got: ${sessionPanelText}`);
    assert.ok(sessionPanelText.includes('multi-proj-a'), `Expected multi-proj-a in sessions panel, got: ${sessionPanelText}`);
    assert.equal(await ctx.page.locator('#panel-sessions .session-group-project').count() >= 2, true);

    // 4. Reload page -> must STAY on multi-proj-b (not bounce back to chat or app_root)
    await ctx.page.reload({ waitUntil: 'networkidle' });
    await waitForReadyStatus(ctx.page);
    await ctx.page.waitForFunction(
      () => document.getElementById('workspace-path')?.textContent?.includes('multi-proj-b'),
      null,
      { timeout: 5_000 }
    );
    assert.equal(await ctx.page.locator('#topbar-mode-badge').isHidden(), true);

    // 5. Open Explorer -> permanent multi-project list displays all workspaces and switches in 1 click
    await ctx.page.click('.activity-btn[data-view="explorer"]');
    const explorerWsBox = ctx.page.locator('#panel-explorer .explorer-workspaces-box');
    await explorerWsBox.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await explorerWsBox.locator('.explorer-ws-row').count(), 3);
    assert.match((await ctx.page.locator('#panel-explorer .explorer-active-root').innerText()).trim(), /multi-proj-b/);

    await explorerWsBox.locator('.explorer-ws-row', { hasText: 'multi-proj-a' }).locator('.explorer-ws-pick').click();
    await ctx.page.waitForFunction(
      () => {
        const pathEl = document.getElementById('workspace-path');
        const activeRoot = document.querySelector('#panel-explorer .explorer-active-root');
        return Boolean(
          pathEl?.textContent?.includes('multi-proj-a') &&
          activeRoot?.textContent?.includes('multi-proj-a')
        );
      },
      null,
      { timeout: 5_000 }
    );

    // 5b. Preview file in multi-proj-a, then switch to multi-proj-b -> Preview clears and Terminal shows cwd badge + divider
    const projADir = path.join(ctx.workspaceDir, 'workspaces', 'multi-proj-a');
    await writeFile(path.join(projADir, 'hello-a.txt'), 'ONLY_IN_PROJ_A', 'utf8');
    await ctx.page.click('#panel-explorer .panel-icon-btn[title="刷新文件树"]');
    await ctx.page.locator('#panel-explorer .tree-row', { hasText: 'hello-a.txt' }).waitFor({ state: 'visible', timeout: 5_000 });
    await ctx.page.locator('#panel-explorer .tree-row', { hasText: 'hello-a.txt' }).click();
    await ctx.page.waitForFunction(
      () => document.getElementById('pane-preview')?.textContent?.includes('ONLY_IN_PROJ_A'),
      null,
      { timeout: 5_000 }
    );

    // Open terminal, verify cwd badge & run quick command
    await ctx.page.click('#toggle-terminal');
    await ctx.page.locator('#terminal-drawer').waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal((await ctx.page.locator('#terminal-cwd-badge').innerText()).trim(), 'multi-proj-a');
    await ctx.page.locator('#terminal-input').fill('echo term-marker-a');
    await ctx.page.locator('#terminal-input').press('Enter');
    await ctx.page.waitForFunction(
      () => document.getElementById('terminal-output')?.textContent?.includes('term-marker-a'),
      null,
      { timeout: 10_000 }
    );

    // Switch back to multi-proj-b -> preview clears, terminal badge updates & workspace divider appends
    await explorerWsBox.locator('.explorer-ws-row', { hasText: 'multi-proj-b' }).locator('.explorer-ws-pick').click();
    await ctx.page.waitForFunction(
      () => {
        const previewText = document.getElementById('pane-preview')?.textContent || '';
        const termBadge = document.getElementById('terminal-cwd-badge')?.textContent?.trim() || '';
        const termDivider = document.querySelector('#terminal-output .term-ws-divider')?.textContent || '';
        return (
          !previewText.includes('ONLY_IN_PROJ_A') &&
          termBadge === 'multi-proj-b' &&
          termDivider.includes('multi-proj-b')
        );
      },
      null,
      { timeout: 5_000 }
    );

    // 5c. Inline rename multi-proj-a -> "别名项目A" via Explorer rename button, then two-click confirm remove
    const rowA = explorerWsBox.locator('.explorer-ws-row', { hasText: 'multi-proj-a' });
    await rowA.hover();
    await rowA.locator('.explorer-ws-rename').click();
    const wsRenameInput = explorerWsBox.locator('.explorer-ws-rename-input');
    await wsRenameInput.waitFor({ state: 'visible', timeout: 5_000 });
    await wsRenameInput.fill('别名项目A');
    await wsRenameInput.press('Enter');
    await ctx.page.waitForFunction(
      () => document.querySelector('#panel-explorer .explorer-workspaces-box')?.textContent?.includes('别名项目A'),
      null,
      { timeout: 5_000 }
    );

    // Two-click confirmation on remove: 1st click shows "确认" without removing, 2nd click removes
    const renamedRow = explorerWsBox.locator('.explorer-ws-row', { hasText: '别名项目A' });
    await renamedRow.hover();
    await renamedRow.locator('.explorer-ws-del').click();
    assert.equal((await renamedRow.locator('.explorer-ws-del').innerText()).trim(), '确认');
    assert.equal(await explorerWsBox.locator('.explorer-ws-row').count(), 3);
    await renamedRow.locator('.explorer-ws-del').click();
    await ctx.page.waitForFunction(
      () => document.querySelectorAll('#panel-explorer .explorer-ws-row').length === 2,
      null,
      { timeout: 5_000 }
    );

    // 5d. Custom parentDir persists in localStorage across reload and can reset with "默认"
    await ctx.page.click('#new-project-btn');
    await popover.waitFor({ state: 'visible', timeout: 5_000 });
    const parentInput = popover.locator('input[placeholder="父目录绝对路径"]');
    const customParent = path.join(ctx.tempRoot, 'custom-parent');
    await mkdir(customParent, { recursive: true });
    await parentInput.fill(customParent);
    await ctx.page.keyboard.press('Escape');
    await popover.waitFor({ state: 'detached', timeout: 5_000 });

    await ctx.page.reload({ waitUntil: 'networkidle' });
    await waitForReadyStatus(ctx.page);
    await ctx.page.click('#new-project-btn');
    await popover.waitFor({ state: 'visible', timeout: 5_000 });
    assert.equal(await popover.locator('input[placeholder="父目录绝对路径"]').inputValue(), customParent);
    await popover.locator('button', { hasText: '默认' }).click();
    assert.notEqual(await popover.locator('input[placeholder="父目录绝对路径"]').inputValue(), customParent);
    await ctx.page.keyboard.press('Escape');
    await popover.waitFor({ state: 'detached', timeout: 5_000 });

    // Verify clean page across all normal multi-project creation, reload, rename, remove, and switching flows
    assertCleanPage(ctx);

    // 6. Duplicate creation (intentional 409) shows inline error right inside popover
    await ctx.page.click('#new-project-btn');
    await popover.waitFor({ state: 'visible', timeout: 5_000 });
    await popover.locator('input[placeholder*="项目名称"]').fill('multi-proj-b');
    await popover.locator('button', { hasText: '创建并切换' }).click();
    await popover.locator('.workspace-inline-error').waitFor({ state: 'visible', timeout: 5_000 });
    assert.match((await popover.locator('.workspace-inline-error').innerText()).trim(), /已存在/);

    await ctx.page.keyboard.press('Escape');
    await popover.waitFor({ state: 'detached', timeout: 5_000 });
    assert.deepEqual(ctx.pageErrors, []);
    assert.ok(
      ctx.failedResponses.every((entry) => String(entry).includes('409') && String(entry).includes('/api/workspaces/create')),
      `Unexpected failed responses: ${JSON.stringify(ctx.failedResponses)}`
    );
    assert.ok(
      ctx.consoleErrors.every((msg) => msg.includes('409')),
      `Unexpected console errors: ${JSON.stringify(ctx.consoleErrors)}`
    );
  });

  it('keeps multi-round tool calls collapsed by default, toggles on chevron click, and coalesces across reload', async () => {
    const model = createMockModel([
      {
        toolCalls: [
          {
            id: 'call_collapse_read_a',
            name: 'read',
            arguments: { path: 'a.txt' },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: 'call_collapse_read_b',
            name: 'read',
            arguments: { path: 'b.txt' },
          },
        ],
      },
      {
        chunks: ['所有文件已', '读取完成。'],
      },
    ]);

    ctx = await createIsolatedE2E({
      model,
      enabledToolPacks: ['files', 'data'],
      permissionMode: 'auto',
    });
    await writeFile(path.join(ctx.workspaceDir, 'a.txt'), 'alpha content\n', 'utf8');
    await writeFile(path.join(ctx.workspaceDir, 'b.txt'), 'beta content\n', 'utf8');

    await ctx.page.goto(ctx.baseUrl, { waitUntil: 'networkidle' });
    await waitForAppReady(ctx.page);

    // Switch to project mode so the `read` tool is available
    await ctx.page.click('.session-create-btn.is-project');
    await ctx.page.locator('#topbar-permission-chip').waitFor({ state: 'visible', timeout: 5_000 });

    await ctx.page.locator('#input').fill('Read a.txt and b.txt');
    await ctx.page.click('#send-button');

    await ctx.page.locator('#messages .message.assistant .assistant-content', { hasText: '所有文件已读取完成。' })
      .waitFor({ state: 'visible', timeout: 10_000 });
    await waitForReadyStatus(ctx.page);

    // 1. Live multi-round tool calls stay in ONE assistant message and ONE collapsed timeline
    assert.equal(await ctx.page.locator('#messages .message.assistant').count(), 1);
    const timeline = ctx.page.locator('#messages details.tool-timeline');
    assert.equal(await timeline.count(), 1);
    assert.equal(await timeline.isVisible(), true);
    assert.equal(await timeline.evaluate((el) => el.open), false, 'Tool timeline must be collapsed by default');
    assert.match((await timeline.locator('.tool-timeline-count').innerText()).trim(), /2\s*次/);
    assert.equal(await timeline.locator('.tool-chip').count(), 2);
    assert.equal(await timeline.locator('.tool-chip').first().isVisible(), false);

    // 2. Clicking the right-side chevron toggles expansion & reveals the 2 collapsed tool chips
    await timeline.locator('.tool-timeline-chevron').click();
    assert.equal(await timeline.evaluate((el) => el.open), true, 'Clicking chevron should expand tool timeline');
    assert.equal(await timeline.locator('.tool-chip').first().isVisible(), true);
    assert.equal(await timeline.locator('.tool-chip').nth(1).isVisible(), true);
    assert.equal(
      await timeline.locator('.tool-chip').first().evaluate((el) => el.open),
      false,
      'Individual tool chips should remain collapsed until clicked'
    );

    // Clicking chevron again collapses it
    await timeline.locator('.tool-timeline-chevron').click();
    assert.equal(await timeline.evaluate((el) => el.open), false, 'Clicking chevron again should collapse tool timeline');
    assert.equal(await timeline.locator('.tool-chip').first().isVisible(), false);

    // 3. Reloading history coalesces the 2 tool-only turns + final answer into ONE collapsed timeline
    await ctx.page.reload({ waitUntil: 'networkidle' });
    await waitForReadyStatus(ctx.page);
    await ctx.page.locator('#messages .message.assistant .assistant-content', { hasText: '所有文件已读取完成。' })
      .waitFor({ state: 'visible', timeout: 10_000 });

    assert.equal(await ctx.page.locator('#messages .message.assistant').count(), 1);
    const reloadedTimeline = ctx.page.locator('#messages details.tool-timeline');
    assert.equal(await reloadedTimeline.count(), 1);
    assert.equal(await reloadedTimeline.evaluate((el) => el.open), false, 'Reloaded tool timeline must stay collapsed by default');
    assert.match((await reloadedTimeline.locator('.tool-timeline-count').innerText()).trim(), /2\s*次/);
    assert.equal(await reloadedTimeline.locator('.tool-chip').count(), 2);

    await reloadedTimeline.locator('.tool-timeline-chevron').click();
    assert.equal(await reloadedTimeline.evaluate((el) => el.open), true);
    assert.equal(await reloadedTimeline.locator('.tool-chip').first().isVisible(), true);

    assertCleanPage(ctx);
  });
});
