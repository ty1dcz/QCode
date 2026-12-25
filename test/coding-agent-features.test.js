import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createCompactingTransform, estimateTokens } from '../src/core/context.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
import { createMockModel } from './mock-model.js';

const tempDirs = [];
const cleanups = [];

async function makeTempDir(prefix = 'coding-agent-test-') {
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
 * Start a runtime + HTTP server bound strictly to an isolated temp directory and SQLite DB.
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

/**
 * Open an SSE POST stream and invoke `onEvent(event)` live as each frame arrives.
 */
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

async function waitFor(predicate, { timeoutMs = 15000, intervalMs = 40, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function runGitInit(repoDir) {
  execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, windowsHide: true, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, windowsHide: true, stdio: 'pipe' });
}

function verifyNoOrphanedToolPairs(messages) {
  let pendingCallIds = new Set();
  for (const msg of messages) {
    if (msg.role === 'toolResult' || msg.role === 'tool') {
      const id = String(msg.toolCallId ?? msg.tool_call_id ?? '');
      assert.ok(pendingCallIds.has(id), `Orphaned toolResult with id=${id}`);
      pendingCallIds.delete(id);
    } else if (msg.role === 'assistant') {
      assert.equal(pendingCallIds.size, 0, `Unanswered toolCalls remaining: ${[...pendingCallIds].join(',')}`);
      const calls = Array.isArray(msg.toolCalls) ? msg.toolCalls : (Array.isArray(msg.tool_calls) ? msg.tool_calls : []);
      pendingCallIds = new Set(calls.map((c) => String(c.id)));
    } else {
      assert.equal(pendingCallIds.size, 0, `Unanswered toolCalls before ${msg.role}: ${[...pendingCallIds].join(',')}`);
      pendingCallIds.clear();
    }
  }
  assert.equal(pendingCallIds.size, 0, `Unanswered toolCalls at end: ${[...pendingCallIds].join(',')}`);
}

describe('Coding agent end-to-end features', () => {
  it('safety guard is always-on even in permissionMode: "auto"', async () => {
    const { runtime } = await startIsolatedServer({ permissionMode: 'auto' });
    const runCommand = findHookedTool(runtime, 'run_command');

    const formatRes = await runCommand.execute(
      { command: 'Format-Volume -DriveLetter C -FileSystem NTFS' },
      { cwd: runtime.workspaceRoot, sessionId: 's-safety' }
    );
    assert.equal(formatRes.isError, true);
    assert.match(formatRes.content, /safety-guard/i);

    const rmRes = await runCommand.execute(
      { command: 'rm -rf /' },
      { cwd: runtime.workspaceRoot, sessionId: 's-safety' }
    );
    assert.equal(rmRes.isError, true);
    assert.match(rmRes.content, /safety-guard/i);
  });

  it('permissions: read-only blocks write & run_command; ask mode handles deny/allow/allow_session; POST /api/permissions persists across reopen', async () => {
    const root = await makeTempDir();
    const dbPath = path.join(root, 'persist.db');

    // 1. read-only mode blocks write & run_command.
    const roServer = await startIsolatedServer({ workspaceRoot: root, dbPath, permissionMode: 'read-only' });
    const writeToolRo = findHookedTool(roServer.runtime, 'write');
    const cmdToolRo = findHookedTool(roServer.runtime, 'run_command');

    const blockedWrite = await writeToolRo.execute(
      { path: 'blocked.txt', content: 'nope' },
      { cwd: root, sessionId: 's-ro' }
    );
    assert.equal(blockedWrite.isError, true);
    assert.equal(existsSync(path.join(root, 'blocked.txt')), false);

    const blockedCmd = await cmdToolRo.execute(
      { command: 'echo hi' },
      { cwd: root, sessionId: 's-ro' }
    );
    assert.equal(blockedCmd.isError, true);

    // 2. Switch to ask mode via POST /api/permissions and verify persistence across reopen.
    const setAsk = await apiJson(roServer.baseUrl, 'POST', '/api/permissions', { mode: 'ask' });
    assert.equal(setAsk.status, 200);
    assert.equal(setAsk.body.mode, 'ask');
    await roServer.close();

    // Reopen runtime against the exact same SQLite DB with default config 'auto'.
    const model = createMockModel([
      // Turn 1 (deny)
      { toolCalls: [{ id: 'tc_deny', name: 'write', arguments: { path: 'denied.txt', content: 'should not exist' } }] },
      'Denied acknowledged.',
      // Turn 2 (allow once)
      { toolCalls: [{ id: 'tc_allow1', name: 'write', arguments: { path: 'allowed1.txt', content: 'first write' } }] },
      'First write done.',
      // Turn 3 (allow_session — must still prompt because previous was single-use allow)
      { toolCalls: [{ id: 'tc_allow_s', name: 'write', arguments: { path: 'allowed2.txt', content: 'second write' } }] },
      'Second write done.',
      // Turn 4 (must NOT prompt because allow_session was granted for `write` in this session)
      { toolCalls: [{ id: 'tc_auto', name: 'write', arguments: { path: 'allowed3.txt', content: 'third write' } }] },
      'Third write done.'
    ]);
    const askServer = await startIsolatedServer({ workspaceRoot: root, dbPath, permissionMode: 'auto', model });

    const persisted = await apiJson(askServer.baseUrl, 'GET', '/api/permissions');
    assert.equal(persisted.status, 200);
    assert.equal(persisted.body.mode, 'ask', 'permissionMode should persist in SQLite across runtime reopen');

    const sessionId = 's-hitl-ask';

    // Turn 1: deny
    const turn1Approvals = [];
    const turn1Events = await streamSse(askServer.baseUrl, '/api/chat/stream', {
      sessionId,
      mode: 'project',
      message: 'write denied file'
    }, async (ev) => {
      if (ev.type === 'approval_required') {
        turn1Approvals.push(ev);
        const resolved = await apiJson(askServer.baseUrl, 'POST', `/api/approvals/${encodeURIComponent(ev.requestId)}`, {
          decision: 'deny'
        });
        assert.equal(resolved.status, 200);
        assert.equal(resolved.body.decision, 'deny');
      }
    });
    assert.equal(turn1Approvals.length, 1);
    assert.equal(turn1Approvals[0].toolName, 'write');
    assert.equal(existsSync(path.join(root, 'denied.txt')), false);
    const denyToolEnd = turn1Events.find((e) => e.type === 'tool_execution_end' && e.toolName === 'write');
    assert.equal(denyToolEnd?.isError, true);

    // Turn 2: allow (single-use)
    const turn2Approvals = [];
    await streamSse(askServer.baseUrl, '/api/chat/stream', {
      sessionId,
      message: 'write first file'
    }, async (ev) => {
      if (ev.type === 'approval_required') {
        turn2Approvals.push(ev);
        const resolved = await apiJson(askServer.baseUrl, 'POST', `/api/approvals/${encodeURIComponent(ev.requestId)}`, {
          decision: 'allow'
        });
        assert.equal(resolved.status, 200);
      }
    });
    assert.equal(turn2Approvals.length, 1);
    assert.equal(await readFile(path.join(root, 'allowed1.txt'), 'utf8'), 'first write');

    // Turn 3: allow_session (should still prompt once because Turn 2 used `allow`)
    const turn3Approvals = [];
    await streamSse(askServer.baseUrl, '/api/chat/stream', {
      sessionId,
      message: 'write second file'
    }, async (ev) => {
      if (ev.type === 'approval_required') {
        turn3Approvals.push(ev);
        const resolved = await apiJson(askServer.baseUrl, 'POST', `/api/approvals/${encodeURIComponent(ev.requestId)}`, {
          decision: 'allow_session'
        });
        assert.equal(resolved.status, 200);
      }
    });
    assert.equal(turn3Approvals.length, 1);
    assert.equal(await readFile(path.join(root, 'allowed2.txt'), 'utf8'), 'second write');

    // Turn 4: must NOT emit approval_required
    const turn4Approvals = [];
    await streamSse(askServer.baseUrl, '/api/chat/stream', {
      sessionId,
      message: 'write third file'
    }, async (ev) => {
      if (ev.type === 'approval_required') turn4Approvals.push(ev);
    });
    assert.equal(turn4Approvals.length, 0, 'allow_session should stop prompting on subsequent call in the same session');
    assert.equal(await readFile(path.join(root, 'allowed3.txt'), 'utf8'), 'third write');

    // Switch to read-only, reopen again, confirm persistence.
    const setRo = await apiJson(askServer.baseUrl, 'POST', '/api/permissions', { mode: 'read-only' });
    assert.equal(setRo.body.mode, 'read-only');
    await askServer.close();

    const reopenedRo = await startIsolatedServer({ workspaceRoot: root, dbPath, permissionMode: 'auto' });
    assert.equal(reopenedRo.runtime.getPermissionState().mode, 'read-only');
  });

  it('checkpoints: non-Git temp dir emits file_diff & checkpoint_created, serves unified diffs, and rolls back cleanly', async () => {
    const root = await makeTempDir('cp-nongit-');
    const existingPath = path.join(root, 'existing.txt');
    const createdPath = path.join(root, 'created.txt');
    await writeFile(existingPath, 'line 1\nline 2\nline 3\n', 'utf8');

    const model = createMockModel([
      {
        toolCalls: [
          { id: 'tc_new', name: 'write', arguments: { path: 'created.txt', content: 'brand new\nfile content\n' } },
          { id: 'tc_mod', name: 'edit', arguments: { path: 'existing.txt', oldText: 'line 2', newText: 'line 2 UPDATED' } }
        ]
      },
      'Both edits completed.'
    ]);

    const { baseUrl } = await startIsolatedServer({ workspaceRoot: root, model, permissionMode: 'auto' });
    const sessionId = 's-checkpoints';

    const events = await streamSse(baseUrl, '/api/chat/stream', {
      sessionId,
      mode: 'project',
      message: 'create and edit files'
    });

    const diffEvents = events.filter((e) => e.type === 'file_diff');
    const cpEvents = events.filter((e) => e.type === 'checkpoint_created');
    assert.equal(diffEvents.length, 2, 'Expected file_diff for created and modified files');
    assert.equal(cpEvents.length, 1, 'Expected one checkpoint_created event for the turn');

    assert.equal(existsSync(createdPath), true);
    assert.equal(await readFile(existingPath, 'utf8'), 'line 1\nline 2 UPDATED\nline 3\n');

    const cpId = cpEvents[0].id;
    const detail = await apiJson(baseUrl, 'GET', `/api/checkpoints/${encodeURIComponent(cpId)}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.fileCount, 2);

    const createdFile = detail.body.files.find((f) => f.relPath === 'created.txt');
    const existingFile = detail.body.files.find((f) => f.relPath === 'existing.txt');
    assert.ok(createdFile && createdFile.unified.includes('--- /dev/null') && createdFile.unified.includes('+brand new'));
    assert.ok(existingFile && existingFile.unified.includes('-line 2') && existingFile.unified.includes('+line 2 UPDATED'));

    const rollback = await apiJson(baseUrl, 'POST', `/api/checkpoints/${encodeURIComponent(cpId)}/rollback`, {});
    assert.equal(rollback.status, 200);
    assert.equal(rollback.body.ok, true);
    assert.deepEqual(rollback.body.restored, ['existing.txt']);
    assert.deepEqual(rollback.body.deleted, ['created.txt']);

    assert.equal(existsSync(createdPath), false, 'Rollback must delete newly created file');
    assert.equal(await readFile(existingPath, 'utf8'), 'line 1\nline 2\nline 3\n', 'Rollback must restore modified file');
  });

  it('token-budget compaction compacts below maxMessages when total tokens exceed 1024 without orphaning tool pairs', () => {
    const transform = createCompactingTransform({
      maxMessages: 100,
      keepRecent: 20,
      maxTokens: 500,
      keepTokens: 250
    });

    const messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'u1 ' + 'a'.repeat(1800) },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read', arguments: { path: 'x.js' } }] },
      { role: 'toolResult', toolCallId: 'c1', content: 'r1 ' + 'b'.repeat(1800) },
      { role: 'user', content: 'u2 ' + 'c'.repeat(1800) },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'read', arguments: { path: 'y.js' } }] },
      { role: 'toolResult', toolCallId: 'c2', content: 'r2 ' + 'd'.repeat(1800) },
      { role: 'assistant', content: 'final short answer' }
    ];

    assert.ok(messages.length < 100);
    const beforeTokens = estimateTokens(messages);
    assert.ok(beforeTokens > 1500, `Expected >1500 tokens, got ${beforeTokens}`);

    const compacted = transform(messages);
    const afterTokens = estimateTokens(compacted);
    assert.ok(compacted.length < messages.length, `Expected compaction to drop messages (${compacted.length} vs ${messages.length})`);
    assert.ok(afterTokens < beforeTokens, `Expected token reduction (${afterTokens} vs ${beforeTokens})`);
    assert.equal(compacted[0].role, 'system');
    verifyNoOrphanedToolPairs(compacted);
  });

  it('token-budget compaction honors maxTokens: 500 / keepTokens: 250 even when total tokens are between 500 and 1024', () => {
    const transform = createCompactingTransform({
      maxMessages: 100,
      keepRecent: 20,
      maxTokens: 500,
      keepTokens: 250
    });

    // ~800 tokens total across 6 messages (above maxTokens=500, below hardcoded 1024 floor in context.js).
    const messages = [
      { role: 'user', content: 'm1 ' + 'x'.repeat(500) },
      { role: 'assistant', content: 'a1 ' + 'y'.repeat(500) },
      { role: 'user', content: 'm2 ' + 'z'.repeat(500) },
      { role: 'assistant', content: '', toolCalls: [{ id: 'cp1', name: 'read', arguments: { path: 'a.js' } }] },
      { role: 'toolResult', toolCallId: 'cp1', content: 't1 ' + 'w'.repeat(500) },
      { role: 'assistant', content: 'done ' + 'v'.repeat(400) }
    ];

    const beforeTokens = estimateTokens(messages);
    assert.ok(beforeTokens > 500 && beforeTokens < 1024, `Expected 500 < tokens < 1024, got ${beforeTokens}`);

    const compacted = transform(messages);
    assert.ok(
      compacted.length < messages.length,
      `Expected compaction when tokens=${beforeTokens} > maxTokens=500 (keepTokens=250), but kept all ${compacted.length} messages`
    );
    verifyNoOrphanedToolPairs(compacted);
  });

  it('background process manager: tools and /api/processes* start, capture output, accept stdin, list, and kill cleanly', async () => {
    const root = await makeTempDir('proc-test-');
    const scriptPath = path.join(root, 'echo.mjs');
    await writeFile(
      scriptPath,
      [
        "import readline from 'node:readline';",
        "console.log('READY');",
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.on('line', (line) => console.log('ECHO:' + line));"
      ].join('\n'),
      'utf8'
    );

    const { runtime, baseUrl } = await startIsolatedServer({ workspaceRoot: root, permissionMode: 'auto' });
    const startTool = findHookedTool(runtime, 'start_background_command');
    const statusTool = findHookedTool(runtime, 'process_status');
    const inputTool = findHookedTool(runtime, 'process_input');
    const killTool = findHookedTool(runtime, 'process_kill');
    const listTool = findHookedTool(runtime, 'list_processes');

    const cmd = process.platform === 'win32'
      ? `& '${process.execPath.replace(/'/g, "''")}' echo.mjs`
      : `'${process.execPath}' echo.mjs`;

    const started = await startTool.execute({ command: cmd, label: 'echo-proc' }, { cwd: root });
    assert.equal(started.isError, false);
    const procId = started.details.id;
    assert.ok(procId);

    // Wait for READY via tool status.
    await waitFor(async () => {
      const s = await statusTool.execute({ id: procId }, { cwd: root });
      return s.details?.logs?.includes('READY');
    }, { label: 'READY output' });

    // List via tool & HTTP.
    const listedTool = await listTool.execute({}, { cwd: root });
    assert.equal(listedTool.isError, false);
    assert.ok(listedTool.details.processes.some((p) => p.id === procId));

    const listedHttp = await apiJson(baseUrl, 'GET', '/api/processes');
    assert.equal(listedHttp.status, 200);
    assert.ok(listedHttp.body.processes.some((p) => p.id === procId && p.status === 'running'));

    // Send stdin via tool and HTTP.
    const toolIn = await inputTool.execute({ id: procId, text: 'from-tool' }, { cwd: root });
    assert.equal(toolIn.isError, false);

    const httpIn = await apiJson(baseUrl, 'POST', `/api/processes/${encodeURIComponent(procId)}/input`, {
      text: 'from-http'
    });
    assert.equal(httpIn.status, 200);

    await waitFor(async () => {
      const s = await apiJson(baseUrl, 'GET', `/api/processes/${encodeURIComponent(procId)}`);
      return s.body?.logs?.includes('ECHO:from-tool') && s.body?.logs?.includes('ECHO:from-http');
    }, { label: 'ECHO stdin lines' });

    // Kill via HTTP first (and verify tool kill on already-killed is safe & idempotent).
    const killedHttp = await apiJson(baseUrl, 'POST', `/api/processes/${encodeURIComponent(procId)}/kill`, {});
    assert.equal(killedHttp.status, 200);
    assert.equal(killedHttp.body.process.status, 'killed');

    const killedAgain = await killTool.execute({ id: procId }, { cwd: root });
    assert.equal(killedAgain.isError, false);
    assert.equal(killedAgain.details.status, 'killed');
  });

  it('coding & intel packs: glob, move_file, delete_file, git_*, get_diagnostics, find_symbols, find_references', async () => {
    const root = await makeTempDir('coding-intel-');
    runGitInit(root);

    await writeFile(path.join(root, 'lib.js'), 'export function computeAnswer(x) {\n  return x * 2;\n}\n', 'utf8');
    await writeFile(path.join(root, 'app.js'), "import { computeAnswer } from './lib.js';\nconsole.log(computeAnswer(21));\n", 'utf8');
    await writeFile(path.join(root, 'broken.js'), 'function bad( {\n  return 1;\n', 'utf8');
    await writeFile(path.join(root, 'scratch.tmp'), 'delete me', 'utf8');

    const { runtime } = await startIsolatedServer({ workspaceRoot: root, permissionMode: 'auto' });
    const globTool = findHookedTool(runtime, 'glob');
    const moveTool = findHookedTool(runtime, 'move_file');
    const deleteTool = findHookedTool(runtime, 'delete_file');
    const gitStage = findHookedTool(runtime, 'git_stage');
    const gitCommit = findHookedTool(runtime, 'git_commit');
    const gitLog = findHookedTool(runtime, 'git_log');
    const gitBlame = findHookedTool(runtime, 'git_blame');
    const gitBranch = findHookedTool(runtime, 'git_branch');
    const getDiagnostics = findHookedTool(runtime, 'get_diagnostics');
    const findSymbols = findHookedTool(runtime, 'find_symbols');
    const findReferences = findHookedTool(runtime, 'find_references');

    // glob
    const globRes = await globTool.execute({ pattern: '*.js' }, { cwd: root });
    assert.equal(globRes.isError, false);
    assert.deepEqual(globRes.details.matches.sort(), ['app.js', 'broken.js', 'lib.js']);

    // move_file & delete_file
    const moveRes = await moveTool.execute({ from: 'scratch.tmp', to: 'nested/moved.tmp' }, { cwd: root });
    assert.equal(moveRes.isError, false);
    assert.equal(existsSync(path.join(root, 'scratch.tmp')), false);
    assert.equal(existsSync(path.join(root, 'nested/moved.tmp')), true);

    const delRes = await deleteTool.execute({ path: 'nested/moved.tmp' }, { cwd: root });
    assert.equal(delRes.isError, false);
    assert.equal(existsSync(path.join(root, 'nested/moved.tmp')), false);

    // git_stage, git_commit, git_log, git_blame, git_branch
    const stageRes = await gitStage.execute({ paths: ['lib.js', 'app.js'] }, { cwd: root });
    assert.equal(stageRes.isError, false);

    const commitRes = await gitCommit.execute({ message: 'initial commit' }, { cwd: root });
    assert.equal(commitRes.isError, false);

    const logRes = await gitLog.execute({ limit: 5 }, { cwd: root });
    assert.equal(logRes.isError, false);
    assert.equal(logRes.details.count, 1);
    assert.equal(logRes.details.commits[0].subject, 'initial commit');

    const blameRes = await gitBlame.execute({ path: 'lib.js', startLine: 1, endLine: 2 }, { cwd: root });
    assert.equal(blameRes.isError, false);
    assert.match(blameRes.content, /computeAnswer/);

    const createBr = await gitBranch.execute({ action: 'create', name: 'feature/test' }, { cwd: root });
    assert.equal(createBr.isError, false);
    const switchBr = await gitBranch.execute({ action: 'switch', name: 'feature/test' }, { cwd: root });
    assert.equal(switchBr.isError, false);
    const listBr = await gitBranch.execute({ action: 'list' }, { cwd: root });
    assert.equal(listBr.isError, false);
    assert.equal(listBr.details.current, 'feature/test');

    // get_diagnostics catches JS syntax error in broken.js
    const diagRes = await getDiagnostics.execute({}, { cwd: root });
    assert.equal(diagRes.isError, false);
    assert.equal(diagRes.details.ok, false);
    assert.ok(diagRes.details.errorCount >= 1);
    assert.ok(diagRes.details.diagnostics.some((d) => d.file === 'broken.js' && d.severity === 'error'));

    // find_symbols & find_references
    const symRes = await findSymbols.execute({ query: 'computeAnswer' }, { cwd: root });
    assert.equal(symRes.isError, false);
    assert.ok(symRes.details.symbols.some((s) => s.name === 'computeAnswer' && s.file === 'lib.js'));

    const refRes = await findReferences.execute({ symbol: 'computeAnswer' }, { cwd: root });
    assert.equal(refRes.isError, false);
    assert.ok(refRes.details.count >= 2);
    assert.ok(refRes.details.references.some((r) => r.file === 'lib.js'));
    assert.ok(refRes.details.references.some((r) => r.file === 'app.js'));
  });

  it('plan mode & todos: plan mode blocks write/run_command, allows todo_write/submit_plan, and approve flips back to build', async () => {
    const root = await makeTempDir('plan-mode-');
    const { runtime, baseUrl } = await startIsolatedServer({ workspaceRoot: root, permissionMode: 'auto' });
    const sessionId = 's-plan';

    const setPlan = await apiJson(baseUrl, 'POST', `/api/sessions/${sessionId}/work-mode`, { mode: 'plan' });
    assert.equal(setPlan.status, 200);
    assert.equal(setPlan.body.workMode, 'plan');

    const writeTool = findHookedTool(runtime, 'write');
    const cmdTool = findHookedTool(runtime, 'run_command');
    const todoWrite = findHookedTool(runtime, 'todo_write');
    const submitPlan = findHookedTool(runtime, 'submit_plan');

    // Blocked in plan mode.
    const blockedWrite = await writeTool.execute({ path: 'plan-blocked.txt', content: 'x' }, { cwd: root, sessionId });
    assert.equal(blockedWrite.isError, true);
    assert.equal(existsSync(path.join(root, 'plan-blocked.txt')), false);

    const blockedCmd = await cmdTool.execute({ command: 'echo blocked' }, { cwd: root, sessionId });
    assert.equal(blockedCmd.isError, true);

    // Allowed in plan mode.
    const todoRes = await todoWrite.execute(
      { items: [{ id: 't1', title: 'Inspect codebase', status: 'in_progress' }] },
      { cwd: root, sessionId }
    );
    assert.equal(todoRes.isError, false);

    const todosHttp = await apiJson(baseUrl, 'GET', `/api/sessions/${sessionId}/todos`);
    assert.equal(todosHttp.status, 200);
    assert.equal(todosHttp.body.count, 1);
    assert.equal(todosHttp.body.items[0].title, 'Inspect codebase');

    const planRes = await submitPlan.execute(
      { title: 'Add feature X', content: 'Step 1: edit file. Step 2: test.' },
      { cwd: root, sessionId }
    );
    assert.equal(planRes.isError, false);
    const planId = planRes.details.plan.id;
    assert.ok(planId);

    // Approve plan -> flips back to build.
    const resolved = await apiJson(baseUrl, 'POST', `/api/plans/${encodeURIComponent(planId)}/resolve`, {
      decision: 'approve'
    });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.ok, true);
    assert.equal(resolved.body.plan.status, 'approved');
    assert.equal(resolved.body.workMode, 'build');

    const modeAfter = await apiJson(baseUrl, 'GET', `/api/sessions/${sessionId}/work-mode`);
    assert.equal(modeAfter.body.workMode, 'build');

    // Now write succeeds.
    const allowedWrite = await writeTool.execute({ path: 'after-approve.txt', content: 'ok' }, { cwd: root, sessionId });
    assert.equal(allowedWrite.isError, false);
    assert.equal(await readFile(path.join(root, 'after-approve.txt'), 'utf8'), 'ok');
  });

  it('MCP stdio client: redacts env to envKeys, does not auto-connect, connects/calls/disconnects/deletes, and never leaks into chat mode', async () => {
    const root = await makeTempDir('mcp-test-');
    const mockMcpScript = path.join(root, 'mock-mcp.mjs');
    await writeFile(
      mockMcpScript,
      [
        "import readline from 'node:readline';",
        "const rl = readline.createInterface({ input: process.stdin });",
        "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-mcp', version: '1.0.0' } } });",
        "  } else if (msg.method === 'tools/list') {",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'Echo input text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } });",
        "  } else if (msg.method === 'tools/call') {",
        "    const envFlag = process.env.MCP_SECRET_TOKEN === 'top-secret-value-999' ? 'env-ok' : 'env-missing';",
        "    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `mcp:${msg.params?.arguments?.text}:${envFlag}` }] } });",
        "  }",
        "});"
      ].join('\n'),
      'utf8'
    );

    const chatModel = createMockModel(['chat reply']);
    const { runtime, baseUrl } = await startIsolatedServer({
      workspaceRoot: root,
      permissionMode: 'auto',
      model: chatModel
    });

    // Save server config with secret env value.
    const secretVal = 'top-secret-value-999';
    const saved = await apiJson(baseUrl, 'POST', '/api/mcp/servers', {
      id: 'mock_srv',
      name: 'Mock MCP',
      command: process.execPath,
      args: [mockMcpScript],
      env: { MCP_SECRET_TOKEN: secretVal }
    });
    // Note: server.js returns 200 when caller supplies explicit `id` (upsert), 201 when omitted.
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.server.envKeys, ['MCP_SECRET_TOKEN']);
    assert.equal(saved.body.server.connected, false, 'Saved MCP server MUST NOT auto-connect');
    assert.equal(JSON.stringify(saved.body).includes(secretVal), false, 'Secret env value must be redacted');

    // Verify list endpoint also redacts and is not connected.
    const listed = await apiJson(baseUrl, 'GET', '/api/mcp/servers');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.servers.length, 1);
    assert.equal(listed.body.servers[0].connected, false);
    assert.deepEqual(listed.body.servers[0].envKeys, ['MCP_SECRET_TOKEN']);
    assert.equal(JSON.stringify(listed.body).includes(secretVal), false);

    // Explicitly connect.
    const connected = await apiJson(baseUrl, 'POST', '/api/mcp/servers/mock_srv/connect', {});
    assert.equal(connected.status, 200);
    assert.equal(connected.body.server.connected, true);
    assert.equal(connected.body.server.toolCount, 1);

    const toolsAfterConnect = await apiJson(baseUrl, 'GET', '/api/tools');
    assert.equal(toolsAfterConnect.status, 200);
    const mcpToolName = toolsAfterConnect.body.tools.find((name) => name.startsWith('mcp__mock_srv__echo'));
    assert.ok(mcpToolName, `Expected mcp__mock_srv__echo tool in /api/tools, got: ${toolsAfterConnect.body.tools.filter((n) => n.startsWith('mcp__')).join(',')}`);

    // Invoke the live registered MCP tool.
    const mcpTool = findHookedTool(runtime, mcpToolName);
    const callRes = await mcpTool.execute({ text: 'hello' }, { cwd: root, sessionId: 's-mcp' });
    assert.equal(callRes.isError, false);
    assert.equal(callRes.content, 'mcp:hello:env-ok');

    // Strict chat-mode isolation EVEN WHILE MCP server is connected.
    const EXPECTED_CHAT_TOOLS = [
      'calculator',
      'get_current_time',
      'get_weather',
      'memory_delete',
      'memory_list',
      'memory_save',
      'memory_search',
      'web_fetch',
      'web_search'
    ];
    await apiJson(baseUrl, 'POST', '/api/chat', {
      sessionId: 's-chat-isolation',
      mode: 'chat',
      message: 'hello pure chat'
    });
    assert.equal(chatModel.calls.length, 1);
    const chatToolNames = chatModel.calls[0].tools.map((t) => t?.function?.name ?? t?.name).sort();
    assert.deepEqual(chatToolNames, EXPECTED_CHAT_TOOLS, `Chat mode leaked extra tools: ${chatToolNames.join(', ')}`);

    // Disconnect -> tool removed from /api/tools.
    const disc = await apiJson(baseUrl, 'POST', '/api/mcp/servers/mock_srv/disconnect', {});
    assert.equal(disc.status, 200);
    const toolsAfterDisconnect = await apiJson(baseUrl, 'GET', '/api/tools');
    assert.equal(toolsAfterDisconnect.body.tools.includes(mcpToolName), false);

    // Delete server config.
    const del = await apiJson(baseUrl, 'DELETE', '/api/mcp/servers/mock_srv');
    assert.equal(del.status, 200);
    assert.equal(del.body.deleted, true);
    const afterDel = await apiJson(baseUrl, 'GET', '/api/mcp/servers');
    assert.equal(afterDel.body.servers.length, 0);
  });

  it('sub-agent: spawn_subagent role="research" isolates child context to read-only tools and enforces maxDepth: 1', async () => {
    const root = await makeTempDir('subagent-test-');
    await writeFile(path.join(root, 'note.txt'), 'secret-note-42', 'utf8');

    const childModel = createMockModel([
      (req) => {
        const names = req.tools.map((t) => t?.function?.name ?? t?.name);
        // Assert strictly read-only tools (no write, edit, run_command, delete_file, spawn_subagent, etc.).
        assert.ok(names.includes('read'), 'research subagent should have read');
        assert.ok(names.includes('glob'), 'research subagent should have glob');
        for (const forbidden of ['write', 'edit', 'run_command', 'delete_file', 'move_file', 'git_commit', 'git_stage', 'todo_write', 'submit_plan', 'spawn_subagent', 'memory_save']) {
          assert.equal(names.includes(forbidden), false, `research subagent must NOT expose "${forbidden}"`);
        }
        return {
          toolCalls: [{ id: 'child_read_1', name: 'read', arguments: { path: 'note.txt' } }]
        };
      },
      (req) => {
        const toolMsg = req.messages.find((m) => m.role === 'tool' || m.role === 'toolResult');
        assert.ok(toolMsg && toolMsg.content.includes('secret-note-42'));
        return 'Summary: note contains secret-note-42';
      }
    ]);

    const { runtime } = await startIsolatedServer({
      workspaceRoot: root,
      permissionMode: 'auto',
      model: childModel
    });
    const spawnTool = findHookedTool(runtime, 'spawn_subagent');

    const res = await spawnTool.execute(
      { role: 'research', task: 'Read note.txt and report its contents.' },
      { cwd: root, sessionId: 's-subagent' }
    );
    assert.equal(res.isError, false);
    assert.match(res.content, /secret-note-42/);
    assert.equal(res.details.role, 'research');
    assert.equal(res.details.toolCalls, 1);

    // Enforce maxDepth: 1 when invoked at subagentDepth=1.
    const nested = await spawnTool.execute(
      { role: 'research', task: 'Should be blocked' },
      { cwd: root, sessionId: 's-subagent', subagentDepth: 1 }
    );
    assert.equal(nested.isError, true);
    assert.equal(nested.details.stopReason, 'max_depth');
  });

  it('chat-mode strict isolation: exposes strictly the 9 original safe tools in status and live turns', async () => {
    const model = createMockModel(['hi']);
    const { runtime, baseUrl } = await startIsolatedServer({ permissionMode: 'auto', model });

    const expected = [
      'calculator',
      'get_current_time',
      'get_weather',
      'memory_delete',
      'memory_list',
      'memory_save',
      'memory_search',
      'web_fetch',
      'web_search'
    ];

    const status = runtime.getStatus();
    assert.equal(status.chatToolCount, 9);
    assert.deepEqual([...status.chatTools].sort(), expected);

    await apiJson(baseUrl, 'POST', '/api/chat', {
      sessionId: 'pure-chat-session',
      mode: 'chat',
      message: 'just chatting'
    });
    assert.equal(model.calls.length, 1);
    const sentTools = model.calls[0].tools.map((t) => t?.function?.name ?? t?.name).sort();
    assert.deepEqual(sentTools, expected);
  });
});
