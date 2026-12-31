import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWorktreeManager } from '../src/runtime/worktree-manager.js';
import { createBestOfNManager, countUnifiedDiffStats } from '../src/runtime/best-of-n.js';
import { handleBestOfNRoutes } from '../src/routes/best-of-n.js';
import { createTools } from '../src/tools/index.js';
import { createMockModel } from './mock-model.js';

/**
 * Execute Git in a temporary test repo without shell interpolation.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  }).trim();
}

/**
 * Create a clean temporary Git repository initialized on `main`.
 */
async function createTempGitRepo() {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'q-bon-repo-'));
  git(repoRoot, ['init', '-b', 'main']);
  git(repoRoot, ['config', 'user.name', 'Q Test User']);
  git(repoRoot, ['config', 'user.email', 'q-test@example.com']);
  git(repoRoot, ['config', 'core.autocrlf', 'false']);
  await writeFile(
    path.join(repoRoot, 'app.js'),
    'export function greet(name) {\n  return `hello ${name}`;\n}\n',
    'utf8'
  );
  git(repoRoot, ['add', 'app.js']);
  git(repoRoot, ['commit', '-m', 'Initial commit']);
  return repoRoot;
}

describe('Best-of-N Parallel Engine & Routes', () => {
  /** @type {string[]} */
  let tempDirs = [];
  /** @type {Array<{ close?: () => Promise<void> }>} */
  let managers = [];

  const makeTempRepo = async () => {
    const dir = await createTempGitRepo();
    tempDirs.push(dir);
    return dir;
  };

  const makeTempStorage = async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'q-bon-store-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    for (const mgr of managers.reverse()) {
      await mgr.close?.();
    }
    managers = [];
    for (const dir of tempDirs.reverse()) {
      await rm(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  it('computes accurate unified diff additions/deletions including ++/-- edge cases', () => {
    const sample = [
      'diff --git a/app.js b/app.js',
      'index 1111111..2222222 100644',
      '--- a/app.js',
      '+++ b/app.js',
      '@@ -1,3 +1,4 @@',
      ' export function greet(name) {',
      '-  return `hello ${name}`;',
      '+  const clean = String(name || "world");',
      '+  return `hello ${clean} ++`;',
      ' }',
      '+// trailing note'
    ].join('\n');
    // Note: hunk has old=3 (2 ctx + 1 del), new=4 (2 ctx + 2 add); extra trailing line outside hunk counts if in next hunk.
    const stats = countUnifiedDiffStats(sample);
    assert.equal(stats.additions, 2);
    assert.equal(stats.deletions, 1);
  });

  it('runs 2 isolated candidates in parallel, captures diffs/stats, merges winner 2, and discards loser 1', async () => {
    const repoRoot = await makeTempRepo();
    const storageRoot = await makeTempStorage();
    const worktreeManager = createWorktreeManager({ storageRoot });

    // Barrier proves both candidates start concurrently before either finishes.
    let startedCount = 0;
    let releaseBarrier;
    const bothStarted = new Promise((resolve) => {
      releaseBarrier = resolve;
    });

    const waitForSibling = async () => {
      startedCount += 1;
      if (startedCount >= 2) {
        releaseBarrier();
      }
      await Promise.race([
        bothStarted,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Candidates did not start in parallel')), 4000)
        )
      ]);
    };

    /** @type {Set<string>} */
    const seenToolNames = new Set();

    const makeCandidateModel = (idx) => {
      const modelName = idx === 0 ? 'mock-model-a' : 'mock-model-b';
      const newFileName = idx === 0 ? 'helper-a.js' : 'helper-b.js';
      const updatedApp = idx === 0
        ? 'export function greet(name) {\n  return `Hello (A), ${name}!`;\n}\n'
        : 'import { formatName } from "./helper-b.js";\nexport function greet(name) {\n  return `Hello (B), ${formatName(name)}!`;\n}\n';
      const helperContent = idx === 0
        ? 'export const tag = "A";\n'
        : 'export function formatName(name) {\n  return String(name ?? "world").trim();\n}\n';

      const mock = createMockModel([
        {
          onStart: async (req) => {
            for (const tool of req.tools || []) {
              const name = tool?.function?.name || tool?.name;
              if (name) seenToolNames.add(name);
            }
            await waitForSibling();
          },
          toolCalls: [
            {
              id: `tc_write_app_${idx}`,
              name: 'write',
              arguments: { path: 'app.js', content: updatedApp }
            },
            {
              id: `tc_write_helper_${idx}`,
              name: 'write',
              arguments: { path: newFileName, content: helperContent }
            }
          ]
        },
        {
          content: idx === 0
            ? '方案 A 完成：采用最小保守修改更新了 app.js 并新增 helper-a.js。'
            : '方案 B 完成：提取 helper-b.js 格式化模块并重构 app.js。'
        }
      ]);
      return { model: modelName, stream: mock.stream };
    };

    const manager = createBestOfNManager({
      getWorkspaceRoot: () => repoRoot,
      getWorktreeManager: () => worktreeManager,
      resolveModel: (_profileId, ctx) => makeCandidateModel(ctx?.index ?? 0),
      getToolsForCwd: (cwd) => {
        const base = createTools({ workspaceRoot: cwd, enabledPacks: ['files'] }).tools;
        // Inject a dummy spawn_subagent tool to confirm Best-of-N strips it out.
        return [
          ...base,
          {
            name: 'spawn_subagent',
            description: 'should be filtered out',
            parameters: { type: 'object', properties: {} },
            execute: async () => ({ content: 'forbidden', isError: true })
          }
        ];
      }
    });
    managers.push(manager);

    const run = await manager.startRun({
      task: '改进 greet 函数并支持空值安全处理',
      candidates: [
        { label: '方案 A', strategyPrompt: '最小保守改动' },
        { label: '方案 B', strategyPrompt: '模块化重构' }
      ],
      maxRounds: 6,
      repoRoot,
      wait: true
    });

    assert.equal(run.status, 'completed');
    assert.equal(run.candidates.length, 2);
    assert.equal(startedCount, 2);
    assert.equal(seenToolNames.has('spawn_subagent'), false);

    const [cand1, cand2] = run.candidates;
    assert.equal(cand1.status, 'done');
    assert.equal(cand2.status, 'done');
    assert.equal(cand1.modelName, 'mock-model-a');
    assert.equal(cand2.modelName, 'mock-model-b');
    assert.ok(cand1.worktreeId && cand2.worktreeId);
    assert.notEqual(cand1.worktreeId, cand2.worktreeId);
    assert.notEqual(cand1.worktreePath, cand2.worktreePath);
    assert.ok(cand1.toolCount >= 2);
    assert.ok(cand2.toolCount >= 2);
    assert.ok(cand1.rounds >= 2);
    assert.ok(cand2.rounds >= 2);

    // Main repository must remain completely untouched while candidates sit in worktrees
    assert.equal(git(repoRoot, ['status', '--porcelain']), '');
    assert.equal(
      await readFile(path.join(repoRoot, 'app.js'), 'utf8'),
      'export function greet(name) {\n  return `hello ${name}`;\n}\n'
    );
    assert.equal(fs.existsSync(path.join(repoRoot, 'helper-a.js')), false);
    assert.equal(fs.existsSync(path.join(repoRoot, 'helper-b.js')), false);

    // Both candidates captured unified diffs and accurate +add / -del stats
    assert.ok(cand1.changedFiles.includes('app.js'));
    assert.ok(cand1.changedFiles.includes('helper-a.js'));
    assert.ok(cand1.additions >= 2);
    assert.ok(cand1.deletions >= 1);
    assert.match(cand1.diff, /Hello \(A\)/);
    assert.equal(cand1.diffTruncated, false);

    assert.ok(cand2.changedFiles.includes('app.js'));
    assert.ok(cand2.changedFiles.includes('helper-b.js'));
    assert.ok(cand2.additions >= 4);
    assert.ok(cand2.deletions >= 1);
    assert.match(cand2.diff, /Hello \(B\)/);
    assert.match(cand2.diff, /formatName/);
    assert.equal(cand2.diffTruncated, false);

    // Snapshot isolation: mutating snapshot must not affect stored run
    const snap = manager.getRun(run.id);
    assert.ok(snap);
    assert.equal('controllers' in snap, false);
    snap.candidates[0].label = 'MUTATED';
    assert.equal(manager.getRun(run.id).candidates[0].label, '方案 A');

    // Pick candidate 2 as winner: merge candidate 2 into main AND auto-discard candidate 1
    const picked = await manager.pickWinner(run.id, cand2.id, { discardOthers: true });
    assert.equal(picked.ok, true);
    assert.equal(picked.run.status, 'merged');
    assert.equal(picked.run.winnerId, cand2.id);
    assert.equal(picked.mergeResult.deleted, true);
    assert.equal(picked.discarded.length, 1);
    assert.equal(picked.discarded[0].candidateId, cand1.id);
    assert.equal(picked.discarded[0].ok, true);

    // Verify candidate 2 changes are now in main repo and candidate 1's files are NOT
    assert.equal(git(repoRoot, ['status', '--porcelain']), '');
    const mergedApp = await readFile(path.join(repoRoot, 'app.js'), 'utf8');
    assert.match(mergedApp, /Hello \(B\)/);
    assert.equal(fs.existsSync(path.join(repoRoot, 'helper-b.js')), true);
    assert.equal(fs.existsSync(path.join(repoRoot, 'helper-a.js')), false);

    // Verify BOTH worktrees and branches were cleaned up
    assert.equal(fs.existsSync(cand1.worktreePath), false);
    assert.equal(fs.existsSync(cand2.worktreePath), false);
    const remainingWorktrees = await worktreeManager.listWorktrees({ repoRoot });
    assert.equal(remainingWorktrees.length, 0);
  });

  it('discards all candidate worktrees cleanly via discardRun', async () => {
    const repoRoot = await makeTempRepo();
    const storageRoot = await makeTempStorage();
    const worktreeManager = createWorktreeManager({ storageRoot });

    const manager = createBestOfNManager({
      getWorkspaceRoot: () => repoRoot,
      getWorktreeManager: () => worktreeManager,
      resolveModel: (_profileId, ctx) => {
        const mock = createMockModel([
          {
            toolCalls: [
              {
                id: `tc_discard_${ctx.index}`,
                name: 'write',
                arguments: { path: `draft-${ctx.index}.txt`, content: `draft ${ctx.index}\n` }
              }
            ]
          },
          { content: `Draft ${ctx.index} done.` }
        ]);
        return { model: 'mock-discard', stream: mock.stream };
      },
      getToolsForCwd: (cwd) => createTools({ workspaceRoot: cwd, enabledPacks: ['files'] }).tools
    });
    managers.push(manager);

    const run = await manager.startRun({
      task: '生成草稿文件',
      count: 2,
      repoRoot,
      wait: true
    });

    assert.equal(run.status, 'completed');
    assert.equal((await worktreeManager.listWorktrees({ repoRoot })).length, 2);

    const discarded = await manager.discardRun(run.id);
    assert.equal(discarded.ok, true);
    assert.equal(discarded.run.status, 'discarded');
    assert.equal(discarded.discarded.length, 2);
    assert.ok(discarded.discarded.every((d) => d.ok));

    for (const cand of run.candidates) {
      assert.equal(fs.existsSync(cand.worktreePath), false);
    }
    assert.equal((await worktreeManager.listWorktrees({ repoRoot })).length, 0);
    assert.equal(git(repoRoot, ['status', '--porcelain']), '');
  });

  it('aborts an in-flight Best-of-N run cleanly via abortRun', async () => {
    const repoRoot = await makeTempRepo();
    const storageRoot = await makeTempStorage();
    const worktreeManager = createWorktreeManager({ storageRoot });

    const manager = createBestOfNManager({
      getWorkspaceRoot: () => repoRoot,
      getWorktreeManager: () => worktreeManager,
      resolveModel: () => {
        const mock = createMockModel([
          {
            content: 'slow response that should never complete',
            delayMs: 8000
          }
        ]);
        return { model: 'mock-slow', stream: mock.stream };
      },
      getToolsForCwd: (cwd) => createTools({ workspaceRoot: cwd, enabledPacks: ['files'] }).tools
    });
    managers.push(manager);

    const started = performance.now();
    const initialRun = await manager.startRun({
      task: '慢速候选任务',
      count: 2,
      repoRoot
    });

    assert.equal(initialRun.status, 'running');
    assert.equal(initialRun.candidates.length, 2);

    const abortResult = await manager.abortRun(initialRun.id);
    const elapsedMs = performance.now() - started;

    assert.equal(abortResult.ok, true);
    assert.equal(abortResult.run.status, 'aborted');
    assert.ok(abortResult.run.candidates.every((c) => c.status === 'aborted'));
    assert.ok(elapsedMs < 4000, `abortRun should finish promptly, took ${elapsedMs}ms`);

    // Clean up any worktrees created before abort
    const cleanup = await manager.discardRun(initialRun.id);
    assert.equal(cleanup.ok, true);
    assert.equal((await worktreeManager.listWorktrees({ repoRoot })).length, 0);
  });

  it('handles Best-of-N HTTP routes including validation, 202 start, pick, abort, discard, and traversal rejection', async () => {
    const repoRoot = await makeTempRepo();
    const storageRoot = await makeTempStorage();
    const worktreeManager = createWorktreeManager({ storageRoot });

    const manager = createBestOfNManager({
      getWorkspaceRoot: () => repoRoot,
      getWorktreeManager: () => worktreeManager,
      resolveModel: (_profileId, ctx) => {
        const mock = createMockModel([
          {
            toolCalls: [
              {
                id: `tc_route_${ctx.index}`,
                name: 'write',
                arguments: { path: `route-${ctx.index}.txt`, content: `from ${ctx.index}\n` }
              }
            ]
          },
          { content: `Candidate ${ctx.index} finished` }
        ]);
        return { model: 'mock-route', stream: mock.stream };
      },
      getToolsForCwd: (cwd) => createTools({ workspaceRoot: cwd, enabledPacks: ['files'] }).tools
    });
    managers.push(manager);

    const fakeRuntime = { bestOfNManager: manager };

    const invokeRoute = async ({ method, pathname, rawPath = pathname, body = {} }) => {
      let status = null;
      let payload = null;
      const handled = await handleBestOfNRoutes({
        request: {},
        response: {},
        pathname,
        rawPath,
        method,
        getRuntime: async () => fakeRuntime,
        readJsonBody: async () => body,
        sendJson: (_res, s, data) => {
          status = s;
          payload = data;
        },
        hasTraversalPattern: (p) => p.includes('..') || /%2e%2e/i.test(p),
        safeDecodeIdParam: (raw) => decodeURIComponent(raw)
      });
      return { handled, status, payload };
    };

    // Unrelated route returns handled: false
    const other = await invokeRoute({ method: 'GET', pathname: '/api/health' });
    assert.equal(other.handled, false);

    // Invalid POST body -> 400
    const badStart = await invokeRoute({
      method: 'POST',
      pathname: '/api/best-of-n',
      body: { task: '   ' }
    });
    assert.equal(badStart.handled, true);
    assert.equal(badStart.status, 400);

    // Path traversal rejected -> 403
    const traversal = await invokeRoute({
      method: 'GET',
      pathname: '/api/best-of-n/abc',
      rawPath: '/api/best-of-n/..%2fsecret'
    });
    assert.equal(traversal.handled, true);
    assert.equal(traversal.status, 403);

    // Unknown ID -> 404
    const notFound = await invokeRoute({
      method: 'GET',
      pathname: '/api/best-of-n/bon_nonexistent'
    });
    assert.equal(notFound.handled, true);
    assert.equal(notFound.status, 404);

    // Start run -> 202
    const started = await invokeRoute({
      method: 'POST',
      pathname: '/api/best-of-n',
      body: { task: '路由测试任务', count: 2, repoRoot }
    });
    assert.equal(started.handled, true);
    assert.equal(started.status, 202);
    assert.ok(started.payload?.run?.id);

    const runId = started.payload.run.id;

    // Poll GET /api/best-of-n/:id until completed
    let latestRun = started.payload.run;
    for (let i = 0; i < 60 && latestRun.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      const polled = await invokeRoute({
        method: 'GET',
        pathname: `/api/best-of-n/${runId}`
      });
      assert.equal(polled.status, 200);
      latestRun = polled.payload.run;
    }
    assert.equal(latestRun.status, 'completed');

    // GET /api/best-of-n lists runs
    const listRes = await invokeRoute({ method: 'GET', pathname: '/api/best-of-n' });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.payload.runs.length, 1);

    // Invalid POST /api/best-of-n/:id/pick missing candidateId -> 400
    const badPick = await invokeRoute({
      method: 'POST',
      pathname: `/api/best-of-n/${runId}/pick`,
      body: {}
    });
    assert.equal(badPick.status, 400);

    // POST /api/best-of-n/:id/pick merges candidate 0
    const pickRes = await invokeRoute({
      method: 'POST',
      pathname: `/api/best-of-n/${runId}/pick`,
      body: { candidateId: latestRun.candidates[0].id, discardOthers: true }
    });
    assert.equal(pickRes.status, 200);
    assert.equal(pickRes.payload.ok, true);
    assert.equal(pickRes.payload.run.status, 'merged');
    assert.equal(fs.existsSync(path.join(repoRoot, 'route-0.txt')), true);
    assert.equal(fs.existsSync(path.join(repoRoot, 'route-1.txt')), false);

    // Start a second run and exercise POST /abort and POST /discard routes
    const started2 = await invokeRoute({
      method: 'POST',
      pathname: '/api/best-of-n',
      body: { task: '路由中止与丢弃测试', count: 2, repoRoot }
    });
    assert.equal(started2.status, 202);
    const runId2 = started2.payload.run.id;

    const abortRes = await invokeRoute({
      method: 'POST',
      pathname: `/api/best-of-n/${runId2}/abort`
    });
    assert.equal(abortRes.status, 200);
    assert.equal(abortRes.payload.ok, true);

    const discardRes = await invokeRoute({
      method: 'POST',
      pathname: `/api/best-of-n/${runId2}/discard`
    });
    assert.equal(discardRes.status, 200);
    assert.equal(discardRes.payload.ok, true);
    assert.equal(discardRes.payload.run.status, 'discarded');
    assert.equal((await worktreeManager.listWorktrees({ repoRoot })).length, 0);
  });
});
