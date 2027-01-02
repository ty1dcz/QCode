import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
import { analyzeArchitectureGraph } from '../src/runtime/arch-graph.js';
import { extractWikiLinks, computeSm2Review } from '../src/runtime/knowledge-studio.js';
import { parseMarkdownToMindMap, mindMapToMarkdown } from '../src/runtime/mindmap-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome'
].filter(Boolean);

const CHROME_PATH = CHROME_CANDIDATES.find((p) => existsSync(p)) || null;

const tempDirs = [];
const cleanupTasks = [];

async function makeTempDir(prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const fn of cleanupTasks.reverse()) {
    try { await fn(); } catch {}
  }
  for (const dir of tempDirs.reverse()) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => {});
  }
});

function createMockModel() {
  let n = 0;
  return {
    model: 'mock-life-os',
    async *stream({ systemPrompt = '' } = {}) {
      n += 1;
      const isSynth = /主持人|综合|共识/.test(String(systemPrompt));
      const text = isSynth
        ? '### 核心共识\n- 保持长期主义并控制下行风险。\n### 关键分歧与风险\n- 节奏快慢的权衡。\n### 可执行下一步建议\n1. 本周先做一次低成本小步试错。'
        : `圆桌发言 #${n}：从我的视角来看，最重要的是先把目标拆解为可验证的小步骤，并保持生活节奏的平衡。`;
      yield { type: 'text_delta', text };
      yield {
        type: 'done',
        message: { role: 'assistant', content: text, toolCalls: [], timestamp: Date.now() },
        usage: { promptTokens: 28, completionTokens: 24, totalTokens: 52 }
      };
    }
  };
}

function parseSseText(rawText) {
  const events = [];
  for (const block of String(rawText || '').split(/\r?\n\r?\n/)) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart());
    if (!dataLines.length) continue;
    try {
      events.push(JSON.parse(dataLines.join('\n')));
    } catch {
      // ignore
    }
  }
  return events;
}

async function bootApp() {
  const tempRoot = await makeTempDir('q-v21-life-');
  const workspaceDir = path.join(tempRoot, 'ws');
  const dataDir = path.join(tempRoot, 'data');
  const sessionDir = path.join(tempRoot, 'sessions');
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(sessionDir, { recursive: true });

  const config = loadConfig({
    port: 0,
    sessionStore: 'sqlite',
    sqliteDbPath: path.join(dataDir, 'q.db'),
    sessionDir,
    workspaceRoot: workspaceDir,
    openAiModel: 'mock-life-os',
    openAiBaseUrl: 'http://127.0.0.1:1/v1',
    openAiApiKey: '',
    enabledToolPacks: ['files']
  });

  const runtime = createAgentRuntime({
    config,
    model: createMockModel(),
    appRoot: workspaceDir,
    workspaceRoot: workspaceDir,
    enabledPacks: ['files'],
    autoTitle: false
  });
  await runtime.init();

  const app = createAppServer({ runtime, config, publicDir: PUBLIC_DIR });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  cleanupTasks.push(() => app.close());
  return { baseUrl, runtime };
}

describe('v2.1 Personal Life OS: Backend Engines, SQLite & Architecture', () => {
  it('maintains 0 layer violations AND 0 circular dependencies after adding all 13 Life OS modules', async () => {
    const graph = await analyzeArchitectureGraph(REPO_ROOT);
    assert.deepEqual(graph.layerViolations, []);
    assert.deepEqual(graph.cycles, []);
  });

  it('supports Knowledge Studio wiki-links, graph, and SM-2 spaced repetition review via HTTP', async () => {
    assert.deepEqual(extractWikiLinks('See [[京都旅行]] and [[咖啡冲煮|手冲指南]]'), ['京都旅行', '咖啡冲煮']);
    const easyNext = computeSm2Review({ easeFactor: 2.5, intervalDays: 0, repetitions: 0, lapses: 0 }, 4);
    assert.equal(easyNext.intervalDays, 4);
    assert.equal(easyNext.repetitions, 1);

    const { baseUrl } = await bootApp();

    const n1Res = await fetch(`${baseUrl}/api/kb/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '京都旅行清单', content: '必去清水寺，顺便整理 [[手冲咖啡笔记]]', tags: ['旅行', '生活'] })
    });
    assert.equal(n1Res.status, 200);
    const n2Res = await fetch(`${baseUrl}/api/kb/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '手冲咖啡笔记', content: '水温 92 度，粉水比 1:15。', tags: ['生活'] })
    });
    assert.equal(n2Res.status, 200);

    const graphRes = await fetch(`${baseUrl}/api/kb/graph`);
    assert.equal(graphRes.status, 200);
    const graph = await graphRes.json();
    assert.equal(graph.nodes.length, 2);
    assert.ok(graph.edges.some((e) => e.kind === 'wiki'), 'Expected resolved [[wiki]] edge');

    const cardRes = await fetch(`${baseUrl}/api/kb/cards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deck: '日语', front: 'ありがとう', back: '谢谢 (Arigatou)', hint: '日常礼貌用语' })
    });
    assert.equal(cardRes.status, 200);
    const { card } = await cardRes.json();

    const reviewRes = await fetch(`${baseUrl}/api/kb/cards/${encodeURIComponent(card.id)}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ quality: 4 })
    });
    assert.equal(reviewRes.status, 200);
    const reviewed = await reviewRes.json();
    assert.equal(reviewed.card.repetitions, 1);
    assert.equal(reviewed.card.intervalDays, 4);
  });

  it('supports Life Hub habits + streaks + 91-day heatmap, focus sessions, and captures', async () => {
    const { baseUrl } = await bootApp();

    const hRes = await fetch(`${baseUrl}/api/life/habits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '每天阅读 30 分钟', icon: '📖', targetPerWeek: 5 })
    });
    assert.equal(hRes.status, 200);
    const { habit } = await hRes.json();

    const togRes = await fetch(`${baseUrl}/api/life/habits/${encodeURIComponent(habit.id)}/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(togRes.status, 200);
    const tog = await togRes.json();
    assert.equal(tog.checked, true);
    assert.equal(tog.habit.stats.currentStreak, 1);
    assert.equal(tog.habit.stats.heatmap90d.length, 91);

    const focRes = await fetch(`${baseUrl}/api/life/focus`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: '读完一章心理学', mode: 'focus', durationMin: 25 })
    });
    assert.equal(focRes.status, 200);

    const capRes = await fetch(`${baseUrl}/api/life/captures`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '周末去公园拍日落', tag: '灵感', pinned: true })
    });
    assert.equal(capRes.status, 200);

    const dashRes = await fetch(`${baseUrl}/api/life/dashboard`);
    assert.equal(dashRes.status, 200);
    const dash = await dashRes.json();
    assert.equal(dash.habits.length, 1);
    assert.equal(dash.focusStats.todayMinutes, 25);
    assert.equal(dash.captures.length, 1);
    assert.equal(dash.overallHeatmap90d.length, 91);
  });

  it('streams Roundtable Council multi-persona discussion + synthesis, MindMap CRUD & Personal Ledger CSV', async () => {
    const { baseUrl } = await bootApp();

    // Roundtable SSE
    const presetsRes = await fetch(`${baseUrl}/api/roundtable/presets`);
    assert.equal(presetsRes.status, 200);
    const { presets } = await presetsRes.json();
    assert.equal(presets.length, 6);

    const rtRes = await fetch(`${baseUrl}/api/roundtable/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: '30 岁要不要辞职去旅居半年？', presetId: 'life-decision', rounds: 1 })
    });
    assert.equal(rtRes.status, 200);
    const events = parseSseText(await rtRes.text());
    assert.ok(events.some((e) => e.type === 'roundtable_start'));
    assert.ok(events.filter((e) => e.type === 'speaker_done').length >= 3);
    assert.ok(events.some((e) => e.type === 'synthesis_done'));
    assert.ok(events.some((e) => e.type === 'roundtable_done'));

    const runsRes = await fetch(`${baseUrl}/api/roundtable/runs`);
    const { runs } = await runsRes.json();
    assert.equal(runs.length, 1);

    // MindMap
    const tree = parseMarkdownToMindMap('# 周末露营\n## 装备\n- 帐篷\n- 睡袋\n## 食材\n- 咖啡豆');
    assert.equal(tree.text, '周末露营');
    assert.equal(tree.children.length, 2);
    assert.ok(mindMapToMarkdown(tree).includes('帐篷'));

    const mmRes = await fetch(`${baseUrl}/api/mindmaps`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '周末露营', theme: 'forest', root: tree })
    });
    assert.equal(mmRes.status, 200);
    const { map } = await mmRes.json();
    assert.ok(map.id.startsWith('mm_'));

    // Personal Ledger + formula-safe CSV export
    const txRes = await fetch(`${baseUrl}/api/ledger/entries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'expense', amount: 48.5, category: 'food', note: '=SUM(A1) 午饭', dateIso: '2027-01-03' })
    });
    assert.equal(txRes.status, 200);
    const budRes = await fetch(`${baseUrl}/api/ledger/budget`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ monthIso: '2027-01', limitAmount: 2000 })
    });
    assert.equal(budRes.status, 200);

    const sumRes = await fetch(`${baseUrl}/api/ledger/summary?month=2027-01`);
    const sum = await sumRes.json();
    assert.equal(sum.totalExpense, 48.5);
    assert.equal(sum.budgetLimit, 2000);
    assert.equal(sum.byCategory.length, 1);

    const csvRes = await fetch(`${baseUrl}/api/ledger/export.csv?month=2027-01`);
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes('date,type,category,amount,currency,note'));
    assert.ok(csvText.includes("'=SUM(A1)"), 'CSV export must neutralize formula injection prefix');
  });
});

describe('v2.1 Personal Life OS: Headless Chrome E2E', () => {
  it('opens Explore Hub and exercises Knowledge/Cards, Focus/Habits/Audio, Roundtable SSE, MindMap SVG, Voice & Toolbox with 0 errors', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const { baseUrl } = await bootApp();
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
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForFunction(
      () => document.getElementById('status')?.textContent?.trim() === '就绪',
      null,
      { timeout: 10_000 }
    );

    // Seed 2 linked notes + 1 due card so Knowledge Graph & Flashcard Review render live data
    await fetch(`${baseUrl}/api/kb/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '京都行程', content: '参考 [[咖啡馆清单]] 与清水寺路线', tags: ['旅行'] })
    });
    await fetch(`${baseUrl}/api/kb/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '咖啡馆清单', content: '手冲浅烘豆推荐', tags: ['旅行', '生活'] })
    });
    await fetch(`${baseUrl}/api/kb/cards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deck: '英语', front: 'Serendipity', back: '意外发现珍奇事物的运气', hint: 'S...' })
    });

    // 1. Open Explore Hub Popover from Topbar -> Launch Knowledge Studio
    await page.click('#explore-hub-btn');
    const hubPop = page.locator('#explore-hub-popover');
    await hubPop.waitFor({ state: 'visible', timeout: 5_000 });
    await hubPop.locator('.explore-hub-item[data-hub-item="knowledge"]').click();

    const kbModal = page.locator('#knowledge-modal-overlay');
    await kbModal.waitFor({ state: 'visible', timeout: 5_000 });
    await kbModal.locator('button[data-kb-tab="cards"]').click();
    await kbModal.locator('button[data-kb-tab="graph"]').click();
    await kbModal.locator('svg[aria-label="双链知识图谱"]').waitFor({ state: 'visible', timeout: 5_000 });
    await page.keyboard.press('Escape');
    await kbModal.waitFor({ state: 'detached', timeout: 5_000 });

    // 2. Focus & Life Hub (/focus): verify 6 ambient channels + 90-day SVG heatmap + captures
    await page.fill('#input', '/focus');
    await page.press('#input', 'Enter');
    const lifeModal = page.locator('#life-hub-modal-overlay');
    await lifeModal.waitFor({ state: 'visible', timeout: 5_000 });
    await lifeModal.locator('canvas.life-audio-wave').waitFor({ state: 'visible', timeout: 5_000 });
    await lifeModal.locator('button[data-life-tab="habits"]').click();
    await lifeModal.locator('svg[aria-label="90天习惯打卡热力图"]').waitFor({ state: 'visible', timeout: 5_000 });
    await lifeModal.locator('button[data-life-tab="captures"]').click();
    await page.keyboard.press('Escape');
    await lifeModal.waitFor({ state: 'detached', timeout: 5_000 });

    // 3. Roundtable Council (/council): live SSE multi-persona discussion + synthesis
    await page.fill('#input', '/council');
    await page.press('#input', 'Enter');
    const rtModal = page.locator('#roundtable-modal-overlay');
    await rtModal.waitFor({ state: 'visible', timeout: 5_000 });
    await rtModal.locator('.rt-topic-input').fill('周末该在家休息还是去爬山？');
    await rtModal.locator('button', { hasText: '开始圆桌讨论' }).click();
    await page.waitForFunction(
      () => document.querySelector('#roundtable-modal-overlay')?.innerText?.includes('保持长期主义'),
      null,
      { timeout: 10_000 }
    );
    await page.keyboard.press('Escape');
    await rtModal.waitFor({ state: 'detached', timeout: 5_000 });

    // 4. Interactive Mind Map Studio (/mindmap): verify SVG canvas
    await page.fill('#input', '/mindmap');
    await page.press('#input', 'Enter');
    const mmModal = page.locator('#mindmap-modal-overlay');
    await mmModal.waitFor({ state: 'visible', timeout: 5_000 });
    await mmModal.locator('svg[aria-label="交互式思维导图画布"]').waitFor({ state: 'visible', timeout: 5_000 });
    await page.keyboard.press('Escape');
    await mmModal.waitFor({ state: 'detached', timeout: 5_000 });

    // 5. Voice Studio (/voice): verify modal & speaking presets
    await page.fill('#input', '/voice');
    await page.press('#input', 'Enter');
    const voiceModal = page.locator('#voice-studio-modal-overlay');
    await voiceModal.waitFor({ state: 'visible', timeout: 5_000 });
    await page.waitForFunction(
      () => document.querySelector('#voice-studio-modal-overlay')?.innerText?.includes('雅思'),
      null,
      { timeout: 5_000 }
    );
    await page.keyboard.press('Escape');
    await voiceModal.waitFor({ state: 'detached', timeout: 5_000 });

    // 6. Personal Toolbox & Ledger (/toolbox): verify all 3 tabs + Decision Wheel Canvas
    await page.fill('#input', '/toolbox');
    await page.press('#input', 'Enter');
    const tbModal = page.locator('#toolbox-modal-overlay');
    await tbModal.waitFor({ state: 'visible', timeout: 5_000 });
    await tbModal.locator('button[data-tb-tab="clock"]').click();
    await tbModal.locator('button[data-tb-tab="fun"]').click();
    await tbModal.locator('canvas.tb-wheel-canvas').waitFor({ state: 'visible', timeout: 5_000 });
    await page.keyboard.press('Escape');
    await tbModal.waitFor({ state: 'detached', timeout: 5_000 });

    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join(' | ')}`);
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join(' | ')}`);
  });
});
