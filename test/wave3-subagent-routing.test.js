import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createSubagentTool } from '../src/runtime/subagent.js';
import { createWorktreeManager } from '../src/runtime/worktree-manager.js';
import { createTools } from '../src/tools/index.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
import { createMockModel } from './mock-model.js';

const tempDirs = [];

async function makeTempGitRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'q-wave3-wt-'));
  tempDirs.push(dir);
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  await fs.writeFile(path.join(dir, 'hello.txt'), 'main-branch-content\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Wave 3: Worktree-isolated subagents, role model routing & per-subagent abort', () => {
  it('runs a worker subagent inside an isolated Git worktree without touching the main working copy', async () => {
    const repoDir = await makeTempGitRepo();
    const wtRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'q-wave3-wt-store-'));
    tempDirs.push(wtRoot);
    const worktreeManager = createWorktreeManager({ storageRoot: wtRoot });

    const childModel = createMockModel([
      {
        content: '',
        toolCalls: [{ id: 'tc1', name: 'write', arguments: { path: 'isolated-note.txt', content: 'from-worktree\n' } }]
      },
      { content: 'Wrote isolated-note.txt in isolated worktree.' }
    ]);

    const events = [];
    const subTool = createSubagentTool({
      getModel: () => childModel,
      getTools: () => createTools({ workspaceRoot: repoDir, enabledPacks: 'files' }).tools,
      getToolsForCwd: (cwd) => createTools({ workspaceRoot: cwd, enabledPacks: 'files' }).tools,
      getWorkspaceRoot: () => repoDir,
      worktreeManager,
      getEmit: () => (ev) => events.push(ev)
    });

    const result = await subTool.execute({
      role: 'worker',
      task: 'Write isolated-note.txt',
      isolateWorktree: true
    }, { cwd: repoDir, sessionId: 's1' });

    assert.equal(result.isError, false);
    assert.ok(result.details.worktreeId);
    assert.ok(result.details.worktreeBranch);
    assert.match(result.content, /Worktree 隔离分支/);

    // Main working tree must NOT contain isolated-note.txt
    await assert.rejects(() => fs.access(path.join(repoDir, 'isolated-note.txt')));
    // Isolated worktree MUST contain isolated-note.txt
    const wtContent = await fs.readFile(path.join(result.details.worktreePath, 'isolated-note.txt'), 'utf8');
    assert.equal(wtContent, 'from-worktree\n');
    assert.ok(events.some((e) => e.type === 'subagent_start' && e.worktreeId === result.details.worktreeId));
    assert.ok(events.some((e) => e.type === 'subagent_end' && e.worktreeId === result.details.worktreeId));
  });

  it('persists role-based model routing & resolves role-specific model profiles cleanly', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'q-wave3-rt-'));
    tempDirs.push(tmpDir);
    const runtime = createAgentRuntime({
      config: {
        workspaceRoot: tmpDir,
        sessionDir: path.join(tmpDir, '.agent-sessions'),
        sessionStore: 'sqlite',
        dbPath: path.join(tmpDir, '.agent-data', 'q.db'),
        enabledToolPacks: 'files',
        openaiApiKey: 'test-key'
      },
      model: createMockModel([{ content: 'ok' }]),
      autoTitleEnabled: false
    });
    const app = createAppServer({ runtime });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      const saveProfRes = await fetch(`${base}/api/models/profiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Fast Researcher',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen2.5-coder:7b',
          activate: false
        })
      });
      assert.equal(saveProfRes.status, 201);
      const profPayload = await saveProfRes.json();
      const fastId = profPayload.profiles.find((p) => p.name === 'Fast Researcher')?.id;
      assert.ok(fastId);

      const settingsRes = await fetch(`${base}/api/runtime/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelRouting: { researchProfileId: fastId }
        })
      });
      assert.equal(settingsRes.status, 200);
      const settingsData = await settingsRes.json();
      assert.equal(settingsData.modelRouting.researchProfileId, fastId);

      const resolvedResearch = runtime.resolveModelForRole('research');
      assert.equal(resolvedResearch.model, 'qwen2.5-coder:7b');
      const resolvedWorker = runtime.resolveModelForRole('worker');
      assert.equal(resolvedWorker, runtime.model);

      // Verify GET /api/subagents & 404 on unknown abort
      const listSub = await (await fetch(`${base}/api/subagents`)).json();
      assert.deepEqual(listSub.subagents, []);
      const abortUnknown = await fetch(`${base}/api/subagents/sub_missing/abort`, { method: 'POST' });
      assert.equal(abortUnknown.status, 404);
    } finally {
      await app.close();
    }
  });
});
