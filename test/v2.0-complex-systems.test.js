import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';

import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
import { analyzeArchitectureGraph } from '../src/runtime/arch-graph.js';
import { buildInteractiveReplayData } from '../src/cs-demo/replay-data.js';
import { hasAsymmetricNegation } from '../src/runtime/memory-atlas.js';
import { validateReadOnlySql } from '../src/routes/complex-features.js';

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
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function createMockModel(scripted = ['Hello from mock!']) {
  let idx = 0;
  return {
    model: 'mock-arena-primary',
    async *stream({ messages = [] } = {}) {
      const replyOrFn = scripted[Math.min(idx++, scripted.length - 1)];
      const spec = typeof replyOrFn === 'function' ? replyOrFn({ messages }) : replyOrFn;
      if (spec && spec.throwError) {
        throw new Error(spec.throwError);
      }
      const text = typeof spec === 'string' ? spec : String(spec?.text ?? '');
      yield { type: 'text_delta', text };
      yield {
        type: 'done',
        message: { role: 'assistant', content: text, toolCalls: [], timestamp: Date.now() },
        usage: { promptTokens: 40, completionTokens: 15, totalTokens: 55 }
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
      // ignore malformed chunk
    }
  }
  return events;
}

async function bootTestApp({ workspaceDir, model, enabledPacks = ['files'] }) {
  const tempRoot = await makeTempDir('q-v20-data-');
  const dataDir = path.join(tempRoot, 'data');
  const sessionDir = path.join(tempRoot, 'sessions');
  await mkdir(dataDir, { recursive: true });
  await mkdir(sessionDir, { recursive: true });

  const config = loadConfig({
    port: 0,
    sessionStore: 'sqlite',
    sqliteDbPath: path.join(dataDir, 'q.db'),
    sessionDir,
    workspaceRoot: workspaceDir,
    openAiModel: 'mock-v20-model',
    openAiBaseUrl: 'http://127.0.0.1:1/v1',
    openAiApiKey: '',
    enabledToolPacks: enabledPacks
  });

  const runtime = createAgentRuntime({
    config,
    model,
    appRoot: workspaceDir,
    workspaceRoot: workspaceDir,
    enabledPacks,
    autoTitle: false
  });
  await runtime.init();

  const app = createAppServer({ runtime, config, publicDir: PUBLIC_DIR });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  cleanupTasks.push(() => app.close());
  return { app, runtime, baseUrl };
}

describe('v2.0 Complex Subsystems: Backend, Security & Algorithms', () => {
  it('enforces 0 layer violations AND 0 circular dependencies across the real codebase', async () => {
    const graph = await analyzeArchitectureGraph(REPO_ROOT);
    assert.ok(graph.nodes.length >= 60, 'Expected full codebase architecture graph');
    assert.deepEqual(graph.layerViolations, [], 'Expected zero 3-layer architecture violations');
    assert.deepEqual(graph.cycles, [], 'Expected zero circular dependencies across entire repo');
  });

  it('produces valid matchKills, roundEconomy, and utilitySummary without NaN in CS2 replay-data', async () => {
    const parsed = {
      header: { mapName: 'de_mirage', tickrate: 64 },
      rounds: [
        { roundNum: 2, startTick: 6400, endTick: 12800, winner: 'CT', winReason: 'elimination', ctEquip: 22500, tEquip: 4200 },
        { roundNum: 1, startTick: 100, endTick: 6000, winner: 'T', winReason: 'bomb_exploded', ctEquip: 4000, tEquip: 4100 }
      ],
      kills: [
        { tick: 500, roundNum: 1, attackerName: 's1mple', attackerTeam: 'T', victimName: 'zywoo', victimTeam: 'CT', weapon: 'glock', headshot: true, victimX: -1200, victimY: -500 },
        { tick: 600, roundNum: 1, attackerName: 'bad', victimName: 'nan', victimX: Number.NaN, victimY: 100 },
        { tick: 7000, roundNum: 2, attackerName: 'zywoo', attackerTeam: 'CT', victimName: 's1mple', victimTeam: 'T', weapon: 'm4a1_silencer', headshot: false, victimX: -400, victimY: -1000 }
      ],
      grenades: [
        { tick: 6800, roundNum: 2, type: 'smoke', x: -500, y: -900 },
        { tick: 6900, roundNum: 2, type: 'flash', x: -510, y: -910, blindDuration: 2.4 }
      ]
    };
    const replay = await buildInteractiveReplayData('synthetic.dem', {
      summary: parsed,
      roundNum: 2,
      extractTicksFn: () => ({ rows: [] })
    });
    assert.equal(replay.matchKills.length, 2, 'NaN coordinate kill must be filtered out');
    for (const k of replay.matchKills) {
      assert.ok(Number.isFinite(k.nx) && k.nx >= 0 && k.nx <= 1);
      assert.ok(Number.isFinite(k.ny) && k.ny >= 0 && k.ny <= 1);
    }
    assert.equal(replay.roundEconomy.length, 2);
    assert.equal(replay.roundEconomy[0].round, 1);
    assert.equal(replay.roundEconomy[1].round, 2);
    assert.equal(replay.roundEconomy[1].ctBuy, 'FULL');
    assert.equal(replay.roundEconomy[1].tBuy, 'ECO');
    assert.equal(replay.utilitySummary.smokes, 1);
    assert.equal(replay.utilitySummary.flashes, 1);
    assert.ok(Number.isFinite(replay.utilitySummary.blindedTotalSec));
  });

  it('streams dual-model Chat Arena with blind mode, Elo persistence, 409 double-vote guard & atomic session commit', async () => {
    const workspaceDir = await makeTempDir('q-v20-arena-ws-');
    let callNum = 0;
    const model = {
      model: 'mock-arena-base',
      async *stream() {
        const myCall = ++callNum;
        const text = myCall === 1 ? 'Answer from Slot A!' : 'Answer from Slot B!';
        yield { type: 'text_delta', text };
        yield {
          type: 'done',
          message: { role: 'assistant', content: text, toolCalls: [], timestamp: Date.now() },
          usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 }
        };
      }
    };
    const { baseUrl, runtime } = await bootTestApp({ workspaceDir, model });

    const created = await runtime.createSession(undefined, { mode: 'chat' });
    const streamRes = await fetch(`${baseUrl}/api/arena/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: created.sessionId,
        prompt: 'Compare two concise explanations of SQLite WAL.',
        slotA: { model: 'model-alpha' },
        slotB: { model: 'model-beta' },
        blindMode: true
      })
    });
    assert.equal(streamRes.status, 200);
    const events = parseSseText(await streamRes.text());
    const startEv = events.find((e) => e.type === 'arena_start');
    const doneEv = events.find((e) => e.type === 'arena_done');
    assert.ok(startEv?.arenaId, 'Expected arena_start with arenaId');
    assert.equal(startEv.slotA?.model, null, 'Blind mode must hide modelA before voting');
    assert.equal(startEv.slotB?.model, null, 'Blind mode must hide modelB before voting');
    assert.ok(doneEv, 'Expected arena_done event');

    // Vote Winner A and commit atomically to session
    const pickRes = await fetch(`${baseUrl}/api/arena/${encodeURIComponent(startEv.arenaId)}/pick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ winner: 'A', commit: true })
    });
    assert.equal(pickRes.status, 200);
    const pickData = await pickRes.json();
    assert.equal(pickData.modelA, 'model-alpha');
    assert.equal(pickData.modelB, 'model-beta');
    assert.ok(pickData.committed, 'Expected winner turn committed to session');

    // Duplicate vote rejected with 409
    const dupRes = await fetch(`${baseUrl}/api/arena/${encodeURIComponent(startEv.arenaId)}/pick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ winner: 'B', commit: false })
    });
    assert.equal(dupRes.status, 409);

    // Elo leaderboard reflects the vote
    const lbRes = await fetch(`${baseUrl}/api/arena/leaderboard`);
    assert.equal(lbRes.status, 200);
    const lb = await lbRes.json();
    const alpha = lb.ratings.find((r) => r.model === 'model-alpha');
    const beta = lb.ratings.find((r) => r.model === 'model-beta');
    assert.ok(alpha && beta);
    assert.ok(alpha.elo > 1500 && beta.elo < 1500);

    // Winner messages are persisted cleanly in the session
    const histRes = await fetch(`${baseUrl}/api/history?sessionId=${encodeURIComponent(created.sessionId)}`);
    const hist = await histRes.json();
    assert.ok(hist.history.some((m) => m.role === 'user' && m.content.includes('SQLite WAL')));
    assert.ok(hist.history.some((m) => m.role === 'assistant' && m.content.includes('Answer from Slot')));
  });

  it('enforces atomic tool-pair closure on non-destructive context prune, stubbing, and restore', async () => {
    const workspaceDir = await makeTempDir('q-v20-prune-ws-');
    const { baseUrl, runtime } = await bootTestApp({ workspaceDir, model: createMockModel() });

    const created = await runtime.createSession(undefined, { mode: 'project' });
    const state = await runtime.sessionService._getSessionState(created.sessionId);
    const u1 = state.tree.appendMessage({ role: 'user', content: 'Inspect package.json', timestamp: Date.now() });
    const a1 = state.tree.appendMessage({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'tc_big_1', name: 'read', arguments: { path: 'package.json' } }],
      timestamp: Date.now()
    });
    const tr1 = state.tree.appendMessage({
      role: 'toolResult',
      toolCallId: 'tc_big_1',
      toolName: 'read',
      content: 'X'.repeat(4000),
      isError: false,
      timestamp: Date.now()
    });
    const a2 = state.tree.appendMessage({ role: 'assistant', content: 'Done reading package.json.', timestamp: Date.now() });
    await runtime.sessionStore.saveTree(state.tree);

    // 1. Stubbing tool output shrinks token estimate without mutating raw entry
    const stubRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(created.sessionId)}/context-prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolCallIds: ['tc_big_1'] })
    });
    assert.equal(stubRes.status, 200);
    const stubData = await stubRes.json();
    assert.equal(stubData.context.stubbedCount, 1);
    const builtAfterStub = state.tree.buildContext();
    const stubbedMsg = builtAfterStub.messages.find((m) => m.role === 'toolResult');
    assert.match(stubbedMsg.content, /已精简工具输出: 原长 4000 字符/);

    // 2. Pruning ONLY the toolResult entryId MUST atomically prune its paired assistant.toolCalls entry too!
    const pruneRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(created.sessionId)}/context-prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entryIds: [tr1.id] })
    });
    assert.equal(pruneRes.status, 200);
    const builtAfterPrune = state.tree.buildContext();
    assert.equal(builtAfterPrune.messages.some((m) => m.role === 'toolResult'), false, 'toolResult must be pruned');
    assert.equal(
      builtAfterPrune.messages.some((m) => m.role === 'assistant' && m.toolCalls?.length > 0),
      false,
      'Paired assistant.toolCalls MUST be pruned atomically with its toolResult'
    );
    assert.ok(builtAfterPrune.messages.some((m) => m.role === 'user' && m.content.includes('package.json')));
    assert.ok(builtAfterPrune.messages.some((m) => m.role === 'assistant' && m.content.includes('Done reading')));
    assert.ok(u1.id && a1.id && a2.id);

    // 3. Streaming guard returns 409
    state.isStreaming = true;
    const busyRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(created.sessionId)}/context-restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ restoreAll: true })
    });
    state.isStreaming = false;
    assert.equal(busyRes.status, 409);

    // 4. RestoreAll recovers all entries cleanly
    const restoreRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(created.sessionId)}/context-restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ restoreAll: true })
    });
    assert.equal(restoreRes.status, 200);
    const builtRestored = state.tree.buildContext();
    assert.equal(builtRestored.messages.length, 4);
    assert.equal(builtRestored.messages.find((m) => m.role === 'toolResult').content.length, 4000);
  });

  it('supports Playbooks CRUD, recursion/built-in/catastrophic-command guards, and Memory Atlas polarity-safe dedupe + vault import', async () => {
    const workspaceDir = await makeTempDir('q-v20-pb-atlas-ws-');
    const { baseUrl } = await bootTestApp({ workspaceDir, model: createMockModel() });

    // --- Playbooks ---
    const listRes = await fetch(`${baseUrl}/api/playbooks`);
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.ok(listData.playbooks.length >= 4, 'Expected built-in playbooks');

    // Reject self-recursive playbook
    const recRes = await fetch(`${baseUrl}/api/playbooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'self-loop',
        name: 'Looping Playbook',
        steps: [{ kind: 'slash', value: '/run self-loop' }]
      })
    });
    assert.equal(recRes.status, 400);

    // Create + Delete custom playbook
    const saveRes = await fetch(`${baseUrl}/api/playbooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Release Audit {{target}}',
        description: 'Check release artifacts',
        steps: [
          { kind: 'check', value: 'node -v' },
          { kind: 'prompt', value: 'Audit {{target}} carefully' }
        ]
      })
    });
    assert.equal(saveRes.status, 200);
    const savedPb = (await saveRes.json()).playbook;
    assert.ok(savedPb.id);
    assert.deepEqual(savedPb.variables, ['target']);

    // Built-in delete blocked
    const delBuiltin = await fetch(`${baseUrl}/api/playbooks/full-health-verify`, { method: 'DELETE' });
    assert.ok(delBuiltin.status === 400 || delBuiltin.status === 403);

    // Catastrophic check command blocked
    const badCheck = await fetch(`${baseUrl}/api/playbooks/run-check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'rm -rf /' })
    });
    assert.equal(badCheck.status, 400);

    // Safe check command succeeds
    const okCheck = await fetch(`${baseUrl}/api/playbooks/run-check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'node -e "console.log(12345)"' })
    });
    assert.equal(okCheck.status, 200);
    const okCheckData = await okCheck.json();
    assert.equal(okCheckData.result.ok, true);
    assert.match(okCheckData.result.stdout, /12345/);

    const delCustom = await fetch(`${baseUrl}/api/playbooks/${encodeURIComponent(savedPb.id)}`, { method: 'DELETE' });
    assert.equal(delCustom.status, 200);

    // --- Memory Atlas ---
    assert.equal(hasAsymmetricNegation('喜欢用 pnpm 管理依赖', '不要用 pnpm 管理依赖'), true);
    assert.equal(hasAsymmetricNegation('prefer tabs over spaces', 'never use tabs'), true);

    const postMem = async (payload) => {
      const r = await fetch(`${baseUrl}/api/memories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      assert.equal(r.status, 201);
      return (await r.json()).memory;
    };

    const m1 = await postMem({ key: 'pkg-pos', category: 'preference', content: '喜欢用 pnpm 管理依赖', tags: ['tooling'] });
    const m2 = await postMem({ key: 'pkg-neg', category: 'preference', content: '不要用 pnpm 管理依赖', tags: ['tooling'] });
    const m3 = await postMem({ key: 'style-1', category: 'preference', content: 'Always write vanilla ESM JavaScript with JSDoc comments', tags: ['code'] });
    const m4 = await postMem({ key: 'style-2', category: 'preference', content: 'Always write vanilla ESM JavaScript with JSDoc comments please', tags: ['js'] });

    const clusterRes = await fetch(`${baseUrl}/api/memories/clusters`);
    assert.equal(clusterRes.status, 200);
    const clusters = await clusterRes.json();
    assert.equal(clusters.totalMemories, 4);
    assert.ok(clusters.clusterCount >= 1);

    const dedupeRes = await fetch(`${baseUrl}/api/memories/dedupe`);
    assert.equal(dedupeRes.status, 200);
    const dedupe = await dedupeRes.json();
    // Contradictory pair (m1 vs m2) MUST NOT be flagged as duplicate!
    const hasNegPair = dedupe.pairs.some(
      (p) => (p.a.id === m1.id && p.b.id === m2.id) || (p.a.id === m2.id && p.b.id === m1.id)
    );
    assert.equal(hasNegPair, false, 'Polarity-opposite memories must NOT be flagged as duplicates');
    // Near-identical pair (m3 vs m4) MUST be flagged!
    const hasDupPair = dedupe.pairs.some(
      (p) => (p.a.id === m3.id && p.b.id === m4.id) || (p.a.id === m4.id && p.b.id === m3.id)
    );
    assert.equal(hasDupPair, true, 'Near-identical memories should be detected as duplicates');

    // Merge using removeId shape (matching UI modal)
    const mergeRes = await fetch(`${baseUrl}/api/memories/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keepId: m3.id, removeId: m4.id })
    });
    assert.equal(mergeRes.status, 200);
    const mergeData = await mergeRes.json();
    assert.deepEqual(mergeData.removedIds, [m4.id]);
    assert.ok(mergeData.memory.tags.includes('code') && mergeData.memory.tags.includes('js'));

    // Export + Dry-run import + Live import
    const exportRes = await fetch(`${baseUrl}/api/memories/export`);
    assert.equal(exportRes.status, 200);
    const vault = await exportRes.json();
    assert.equal(vault.schema, 'q-memory-vault/v1');
    assert.equal(vault.count, 3);

    const dryRes = await fetch(`${baseUrl}/api/memories/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dryRun: true,
        memories: [
          ...vault.memories,
          { key: 'brand-new-mem', category: 'project', content: 'Deploy via zero-downtime blue/green scripts', tags: ['ops'] }
        ]
      })
    });
    assert.equal(dryRes.status, 200);
    const dryData = await dryRes.json();
    assert.equal(dryData.dryRun, true);
    assert.equal(dryData.importedCount, 0);
    assert.equal(dryData.summary.add, 1);

    const liveRes = await fetch(`${baseUrl}/api/memories/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dryRun: false,
        memories: [{ key: 'brand-new-mem', category: 'project', content: 'Deploy via zero-downtime blue/green scripts', tags: ['ops'] }]
      })
    });
    assert.equal(liveRes.status, 200);
    const liveData = await liveRes.json();
    assert.equal(liveData.importedCount, 1);
  });

  it('browses workspace SQLite databases read-only while blocking writes and path traversal', async () => {
    const workspaceDir = await makeTempDir('q-v20-sqlite-ws-');
    const dbPath = path.join(workspaceDir, 'sample.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE metrics (id INTEGER PRIMARY KEY, name TEXT, score REAL, raw BLOB);
      INSERT INTO metrics (name, score, raw) VALUES ('alpha', 98.5, X'DEADBEEF'), ('beta', 87.2, NULL);
    `);
    db.close();

    assert.throws(() => validateReadOnlySql('DROP TABLE metrics'), /Forbidden|read-only/i);
    assert.throws(() => validateReadOnlySql('SELECT 1; DELETE FROM metrics'), /Multi-statement/i);
    assert.throws(() => validateReadOnlySql('PRAGMA user_version = 9'), /PRAGMA/i);

    const { baseUrl } = await bootTestApp({ workspaceDir, model: createMockModel() });

    const browseRes = await fetch(`${baseUrl}/api/workspace/sqlite?path=sample.db`);
    assert.equal(browseRes.status, 200);
    const browseData = await browseRes.json();
    assert.deepEqual(browseData.tables, ['metrics']);
    assert.equal(browseData.rows.length, 2);
    assert.equal(browseData.rows[0].raw, '[BLOB 4 bytes]');

    const sqlRes = await fetch(`${baseUrl}/api/workspace/sqlite?path=sample.db&sql=${encodeURIComponent('SELECT name, score FROM metrics WHERE score > 90')}`);
    assert.equal(sqlRes.status, 200);
    const sqlData = await sqlRes.json();
    assert.equal(sqlData.rows.length, 1);
    assert.equal(sqlData.rows[0].name, 'alpha');

    const writeRes = await fetch(`${baseUrl}/api/workspace/sqlite?path=sample.db&sql=${encodeURIComponent('DELETE FROM metrics')}`);
    assert.equal(writeRes.status, 400);

    const travRes = await fetch(`${baseUrl}/api/workspace/sqlite?path=${encodeURIComponent('../outside.db')}`);
    assert.equal(travRes.status, 403);
  });
});

describe('v2.0 Complex Subsystems: Headless Chrome E2E', () => {
  it('exercises Chat Arena, Split Diff + Review, Context Treemap, DataLens CSV/SQLite, Canvas Studio, Playbooks & Memory Atlas with 0 errors', async (t) => {
    if (!CHROME_PATH) {
      t.skip('No local Chrome binary found on this machine');
      return;
    }

    const workspaceDir = await makeTempDir('q-v20-e2e-ws-');
    // Initialize a real git repo with an uncommitted change so Diff tab has real multi-line hunks
    execFileSync('git', ['init'], { cwd: workspaceDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@q.local'], { cwd: workspaceDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Q Tester'], { cwd: workspaceDir, stdio: 'ignore' });

    await writeFile(
      path.join(workspaceDir, 'app.js'),
      'export function computePrice(qty, unit) {\n  return qty * unit;\n}\n',
      'utf8'
    );
    await writeFile(
      path.join(workspaceDir, 'metrics.csv'),
      'region,revenue,latency_ms\nEast,1200,42\nWest,1850,35\nNorth,940,51\n',
      'utf8'
    );
    const db = new DatabaseSync(path.join(workspaceDir, 'sample.db'));
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, value INTEGER); INSERT INTO items (label, value) VALUES (\'Widget\', 42), (\'Gadget\', 99);');
    db.close();

    execFileSync('git', ['add', 'app.js', 'metrics.csv'], { cwd: workspaceDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: workspaceDir, stdio: 'ignore' });

    // Modify app.js to produce a clean word-level diff
    await writeFile(
      path.join(workspaceDir, 'app.js'),
      'export function computePrice(qty, unit, tax = 0.1) {\n  return Math.round(qty * unit * (1 + tax));\n}\n',
      'utf8'
    );

    const model = createMockModel([
      [
        'Here is a live HTML preview:',
        '',
        '```html',
        '<!doctype html>',
        '<html lang="zh-CN">',
        '<head>',
        '  <meta charset="utf-8">',
        '  <title>Canvas Studio Demo</title>',
        '  <style>body { font-family: sans-serif; padding: 20px; }</style>',
        '</head>',
        '<body>',
        '  <h1>Canvas Hello</h1>',
        '  <p>Live interactive HTML artifact rendered in Canvas Studio.</p>',
        '  <button id="demo-btn">Click me</button>',
        '</body>',
        '</html>',
        '```'
      ].join('\n'),
      'Arena Response Alpha from dual model test!',
      'Arena Response Beta from dual model test!'
    ]);
    const { baseUrl } = await bootTestApp({ workspaceDir, model });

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

    // 1. Send prompt returning HTML artifact -> open Canvas Studio in Preview
    await page.fill('#input', 'Show me a canvas artifact');
    await page.press('#input', 'Enter');
    await page.waitForFunction(
      () => document.body.innerText.includes('Here is a live HTML preview')
        && document.getElementById('status')?.textContent?.trim() === '就绪',
      null,
      { timeout: 10_000 }
    );
    const previewArtifactBtn = page.locator('.artifact-preview-btn').first();
    await previewArtifactBtn.waitFor({ state: 'visible', timeout: 5_000 });
    await previewArtifactBtn.click();
    await page.locator('#pane-preview .canvas-studio').waitFor({ state: 'visible', timeout: 5_000 });
    await page.locator('#pane-preview .canvas-code-editor').waitFor({ state: 'visible', timeout: 5_000 });

    // 2. Context Treemap in #pane-context
    await page.click('.inspector-tab[data-tab="context"]');
    await page.locator('#pane-context svg[role="img"][aria-label="上下文 Token 占用树图"]').waitFor({ state: 'visible', timeout: 8_000 });

    // 3. Dual-Lens Split Diff + Word-LCS + Inline Batch Review Tray
    await page.click('.inspector-tab[data-tab="diff"]');
    await page.locator('#pane-diff .diff-review-bar').waitFor({ state: 'visible', timeout: 8_000 });
    await page.locator('#pane-diff .diff-mode-btn', { hasText: 'Split' }).click();
    await page.locator('#pane-diff .diff-split-grid').waitFor({ state: 'visible', timeout: 5_000 });
    const markCount = await page.locator('#pane-diff mark.diff-word-add, #pane-diff mark.diff-word-del').count();
    assert.ok(markCount > 0, 'Expected word-level LCS <mark> highlights in Split Diff');
    // Add an inline review comment -> verify sticky review tray compiles into composer
    await page.locator('#pane-diff .diff-comment-trigger').first().click({ force: true });
    const commentBox = page.locator('#pane-diff .diff-comment-textarea').first();
    await commentBox.waitFor({ state: 'visible', timeout: 5_000 });
    await commentBox.fill('请校验 tax 不能为负数');
    await page.locator('#pane-diff .diff-comment-save-btn').click();
    const tray = page.locator('#pane-diff .diff-review-tray');
    await tray.waitFor({ state: 'visible', timeout: 5_000 });
    await tray.locator('button', { hasText: '发送全部批注给 Q' }).click();
    const composerVal = await page.locator('#input').inputValue();
    assert.ok(composerVal.includes('请校验 tax 不能为负数'), 'Expected compiled review prompt in composer');
    await page.fill('#input', '');

    // 4. DataLens CSV Explorer & Read-Only SQLite Explorer via Explorer sidebar
    await page.click('.activity-btn[data-view="explorer"]');
    const csvNode = page.locator('#panel-explorer .tree-row[data-path="metrics.csv"]');
    await csvNode.waitFor({ state: 'visible', timeout: 8_000 });
    await csvNode.click();
    await page.locator('#pane-preview .data-explorer table').waitFor({ state: 'visible', timeout: 5_000 });
    await page.locator('#pane-preview .data-explorer button', { hasText: '迷你图表' }).click();
    await page.locator('#pane-preview .data-explorer svg').first().waitFor({ state: 'visible', timeout: 5_000 });

    const dbNode = page.locator('#panel-explorer .tree-row[data-path="sample.db"]');
    await dbNode.waitFor({ state: 'visible', timeout: 5_000 });
    await dbNode.click();
    await page.waitForFunction(
      () => document.getElementById('pane-preview')?.innerText?.includes('Widget'),
      null,
      { timeout: 8_000 }
    );

    // 5. Live Chat Arena (/arena): run dual-model battle, vote A, check Elo leaderboard
    await page.fill('#input', '/arena');
    await page.press('#input', 'Enter');
    const arenaModal = page.locator('#chat-arena-modal-overlay');
    await arenaModal.waitFor({ state: 'visible', timeout: 5_000 });
    await arenaModal.locator('.arena-prompt-textarea').fill('Explain JS closures in one sentence.');
    await arenaModal.locator('button', { hasText: '开始双路对战' }).click();
    const pickABtn = arenaModal.locator('button', { hasText: '采用 A 并写入对话' });
    await pickABtn.waitFor({ state: 'visible', timeout: 10_000 });
    await pickABtn.click();
    await arenaModal.locator('.arena-tab-btn', { hasText: '模型 Elo 排行榜' }).click();
    await page.waitForFunction(
      () => {
        const text = document.querySelector('#chat-arena-modal-overlay')?.innerText || '';
        return text.includes('mock-arena-primary') || text.includes('mock-v20-model');
      },
      null,
      { timeout: 5_000 }
    );
    await page.keyboard.press('Escape');
    await arenaModal.waitFor({ state: 'detached', timeout: 5_000 });
    await page.waitForFunction(
      () => document.body.innerText.includes('Arena Response'),
      null,
      { timeout: 5_000 }
    );

    // 6. Playbooks (/playbooks) & Memory Atlas (/atlas)
    await page.fill('#input', '/playbooks');
    await page.press('#input', 'Enter');
    const pbModal = page.locator('#playbooks-modal-overlay');
    await pbModal.waitFor({ state: 'visible', timeout: 5_000 });
    await page.waitForFunction(
      () => document.querySelectorAll('#playbooks-modal-overlay .agent-modal-card').length >= 4,
      null,
      { timeout: 5_000 }
    );
    await page.keyboard.press('Escape');
    await pbModal.waitFor({ state: 'detached', timeout: 5_000 });

    await page.fill('#input', '/atlas');
    await page.press('#input', 'Enter');
    const atlasModal = page.locator('#memory-atlas-modal-overlay');
    await atlasModal.waitFor({ state: 'visible', timeout: 5_000 });
    await atlasModal.locator('button', { hasText: '语义去重' }).click();
    await atlasModal.locator('button', { hasText: 'JSON 导入 / 导出' }).click();
    await page.keyboard.press('Escape');
    await atlasModal.waitFor({ state: 'detached', timeout: 5_000 });

    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join(' | ')}`);
    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join(' | ')}`);
  });
});
