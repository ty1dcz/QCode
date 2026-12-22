import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
import {
  listWorkspaceTree,
  readWorkspaceFile,
  searchWorkspace,
  getGitOverview,
  getGitFileDiff,
  listSkillsAndContext,
  runTerminalCommand,
  computeSessionStats
} from '../src/runtime/workbench-api.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

/**
 * Resolve a usable git executable path, or return null if git is unavailable.
 */
async function findGitExecutable() {
  const candidates = [
    process.env.GIT_PATH,
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\bin\\git.exe',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe')
      : '',
    'git'
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate !== 'git' && !existsSync(candidate)) continue;
    try {
      await execFileAsync(candidate, ['--version'], { windowsHide: true, timeout: 5000 });
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

/**
 * Track temp directories created within a test suite and clean them up in `afterEach`.
 */
const tempDirs = [];
async function makeTempDir(prefix = 'wb-test-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const activeApps = [];
afterEach(async () => {
  while (activeApps.length > 0) {
    const app = activeApps.pop();
    if (app?.close) {
      await app.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Raw HTTP helper preserving unnormalized query strings and paths.
 */
function rawRequest(port, method, rawPath, bodyObj = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: rawPath,
        method,
        headers: reqHeaders
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = data ? JSON.parse(data) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, body: data, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

/**
 * Minimal mock model that returns deterministic metrics/usage/tool calls for stats tests.
 */
function createStatsMockModel() {
  return {
    async *stream({ messages }) {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      const lastMsg = messages.at(-1);
      const lastTool = lastMsg && (lastMsg.role === 'tool' || lastMsg.role === 'toolResult') ? lastMsg : null;
      const text = lastUser?.content || '';

      if (text.includes('[[CALC]]') && !lastTool) {
        yield {
          type: 'toolcall_delta',
          index: 0,
          id: 'call_wb_calc',
          name: 'calculator',
          argumentsDelta: JSON.stringify({ expression: '3*7' })
        };
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call_wb_calc', name: 'calculator', arguments: { expression: '3*7' } }],
            usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30, cachedTokens: 10 },
            stopReason: 'tool_calls',
            timestamp: Date.now()
          }
        };
        return;
      }

      const reply = lastTool ? `Result is ${lastTool.content}` : `Hello: ${text}`;
      yield { type: 'text_delta', delta: reply };
      yield {
        type: 'done',
        message: {
          role: 'assistant',
          content: reply,
          toolCalls: [],
          usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60, cachedTokens: 20 },
          stopReason: 'stop',
          timestamp: Date.now()
        }
      };
    }
  };
}

/**
 * Create an ephemeral HTTP server rooted at `workspaceRoot`.
 */
async function createTestAppServer(workspaceRoot, { gitPath } = {}) {
  const sessionDir = await makeTempDir('wb-sessions-');
  const config = loadConfig({
    port: 0,
    sessionStore: 'jsonl',
    sessionDir,
    enabledToolPacks: ['files', 'data'],
    workspaceRoot,
    ...(gitPath ? { gitPath } : {})
  });
  const runtime = createAgentRuntime({
    config,
    model: createStatsMockModel(),
    workspaceRoot,
    enabledPacks: ['files', 'data']
  });
  await runtime.init();
  const app = createAppServer({ config, runtime, publicDir: PUBLIC_DIR });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  activeApps.push(app);
  const address = app.server.address();
  return { app, server: app.server, port: address.port, runtime, config };
}

describe('workbench-api: listWorkspaceTree', () => {
  it('sorts directories first, respects maxDepth, and skips ignored directories', async () => {
    const root = await makeTempDir('wb-tree-');
    await mkdir(path.join(root, 'alpha-dir', 'nested'), { recursive: true });
    await mkdir(path.join(root, 'zeta-dir'), { recursive: true });
    await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await mkdir(path.join(root, '.git', 'objects'), { recursive: true });
    await mkdir(path.join(root, '.pgdata'), { recursive: true });
    await mkdir(path.join(root, '.agent-sessions'), { recursive: true });
    await mkdir(path.join(root, 'dist'), { recursive: true });
    await mkdir(path.join(root, 'desktop', 'node_modules', 'electron'), { recursive: true });

    await writeFile(path.join(root, 'a-file.txt'), 'hello', 'utf8');
    await writeFile(path.join(root, 'alpha-dir', 'inside.js'), 'export const x = 1;', 'utf8');
    await writeFile(path.join(root, 'alpha-dir', 'nested', 'deep.md'), '# deep', 'utf8');
    await writeFile(path.join(root, 'desktop', 'main.cjs'), '// ok', 'utf8');
    await writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), '// skip', 'utf8');
    await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main', 'utf8');
    await writeFile(path.join(root, 'desktop', 'node_modules', 'electron', 'x.js'), '// skip', 'utf8');

    const result = await listWorkspaceTree(root, '', { maxDepth: 2 });
    assert.equal(result.root, path.resolve(root));
    assert.equal(result.path, '');

    // Ensure directories precede files
    const firstFileIdx = result.entries.findIndex((e) => e.type === 'file');
    const lastDirIdx = result.entries.map((e) => e.type).lastIndexOf('dir');
    assert.ok(lastDirIdx >= 0 && firstFileIdx > lastDirIdx, 'directories should appear before files');

    const paths = result.entries.map((e) => e.path);
    assert.ok(paths.includes('alpha-dir'));
    assert.ok(paths.includes('zeta-dir'));
    assert.ok(paths.includes('alpha-dir/inside.js'));
    assert.ok(paths.includes('alpha-dir/nested'));
    assert.ok(!paths.includes('alpha-dir/nested/deep.md'), 'depth 3 entry should not appear when maxDepth=2');
    assert.ok(paths.includes('desktop/main.cjs'));
    assert.ok(paths.includes('a-file.txt'));

    // Ignored dirs must be skipped
    assert.ok(!paths.some((p) => p.startsWith('node_modules')));
    assert.ok(!paths.some((p) => p.startsWith('.git')));
    assert.ok(!paths.some((p) => p.startsWith('.pgdata')));
    assert.ok(!paths.some((p) => p.startsWith('.agent-sessions')));
    assert.ok(!paths.some((p) => p.startsWith('dist')));
    assert.ok(!paths.some((p) => p.includes('desktop/node_modules')));

    const insideEntry = result.entries.find((e) => e.path === 'alpha-dir/inside.js');
    assert.equal(insideEntry.ext, '.js');
    assert.equal(insideEntry.name, 'inside.js');
    assert.equal(insideEntry.size, Buffer.byteLength('export const x = 1;', 'utf8'));

    // Subpath listing works
    const sub = await listWorkspaceTree(root, 'alpha-dir', { maxDepth: 1 });
    assert.equal(sub.path, 'alpha-dir');
    assert.deepEqual(
      sub.entries.map((e) => e.path),
      ['alpha-dir/nested', 'alpha-dir/inside.js']
    );
  });

  it('enforces maxEntries cap', async () => {
    const root = await makeTempDir('wb-tree-cap-');
    for (let i = 0; i < 10; i += 1) {
      await writeFile(path.join(root, `file-${i}.txt`), `line ${i}`, 'utf8');
    }
    const result = await listWorkspaceTree(root, '', { maxEntries: 4, maxDepth: 1 });
    assert.equal(result.entries.length, 4);
  });

  it('rejects path traversal and null bytes with 403 PATH_TRAVERSAL', async () => {
    const root = await makeTempDir('wb-tree-trav-');
    await assert.rejects(
      () => listWorkspaceTree(root, '../outside'),
      (err) => err.code === 'PATH_TRAVERSAL' && err.statusCode === 403
    );
    await assert.rejects(
      () => listWorkspaceTree(root, 'sub/../../..'),
      (err) => err.code === 'PATH_TRAVERSAL' && err.statusCode === 403
    );
    await assert.rejects(
      () => listWorkspaceTree(root, 'bad\0path'),
      (err) => err.code === 'PATH_TRAVERSAL' && err.statusCode === 403
    );
  });

  it('returns 404 for missing dir and 400 when target is a file', async () => {
    const root = await makeTempDir('wb-tree-err-');
    await writeFile(path.join(root, 'plain.txt'), 'hi', 'utf8');

    await assert.rejects(
      () => listWorkspaceTree(root, 'does-not-exist'),
      (err) => err.code === 'ENOENT' && err.statusCode === 404
    );
    await assert.rejects(
      () => listWorkspaceTree(root, 'plain.txt'),
      (err) => err.code === 'ENOTDIR' && err.statusCode === 400
    );
  });
});

describe('workbench-api: readWorkspaceFile', () => {
  it('reads text file with CRLF normalization and accurate lineCount', async () => {
    const root = await makeTempDir('wb-read-');
    await writeFile(path.join(root, 'notes.md'), 'line 1\r\nline 2\r\nline 3\r\n', 'utf8');
    await writeFile(path.join(root, 'empty.txt'), '', 'utf8');

    const res = await readWorkspaceFile(root, 'notes.md');
    assert.equal(res.path, 'notes.md');
    assert.equal(res.name, 'notes.md');
    assert.equal(res.ext, '.md');
    assert.equal(res.content, 'line 1\nline 2\nline 3\n');
    assert.equal(res.lineCount, 3);
    assert.equal(res.truncated, false);
    assert.equal(res.isBinary, false);
    assert.ok(res.size > res.content.length);

    const emptyRes = await readWorkspaceFile(root, 'empty.txt');
    assert.equal(emptyRes.content, '');
    assert.equal(emptyRes.lineCount, 0);
    assert.equal(emptyRes.size, 0);
    assert.equal(emptyRes.isBinary, false);
    assert.equal(emptyRes.truncated, false);
  });

  it('truncates cleanly at maxBytes without corrupting UTF-8 multi-byte characters', async () => {
    const root = await makeTempDir('wb-read-cap-');
    const content = '你好世界'.repeat(50); // each char is 3 bytes in UTF-8 (600 bytes total)
    await writeFile(path.join(root, 'utf8.txt'), content, 'utf8');

    // Cut mid-character at byte 10 (9 bytes = 3 chars, byte 10 is continuation byte)
    const res = await readWorkspaceFile(root, 'utf8.txt', { maxBytes: 10 });
    assert.equal(res.truncated, true);
    assert.equal(res.isBinary, false);
    assert.equal(res.size, Buffer.byteLength(content, 'utf8'));
    assert.ok(Buffer.byteLength(res.content, 'utf8') <= 10);
    assert.ok(!res.content.includes('\uFFFD'), 'should not produce replacement character');
  });

  it('detects binary files containing null bytes in the first 8 KB', async () => {
    const root = await makeTempDir('wb-read-bin-');
    const binBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
    await writeFile(path.join(root, 'image.png'), binBuf);

    const res = await readWorkspaceFile(root, 'image.png');
    assert.equal(res.isBinary, true);
    assert.equal(res.content, '');
    assert.equal(res.lineCount, 0);
    assert.equal(res.truncated, false);
    assert.equal(res.size, binBuf.length);
  });

  it('rejects path traversal, empty paths, missing files, and directories', async () => {
    const root = await makeTempDir('wb-read-err-');
    await mkdir(path.join(root, 'subdir'));

    await assert.rejects(
      () => readWorkspaceFile(root, '../secret.txt'),
      (err) => err.code === 'PATH_TRAVERSAL' && err.statusCode === 403
    );
    await assert.rejects(
      () => readWorkspaceFile(root, ''),
      (err) => err.code === 'INVALID_PATH' && err.statusCode === 400
    );
    await assert.rejects(
      () => readWorkspaceFile(root, 'missing.txt'),
      (err) => err.code === 'ENOENT' && err.statusCode === 404
    );
    await assert.rejects(
      () => readWorkspaceFile(root, 'subdir'),
      (err) => err.code === 'EISDIR' && err.statusCode === 400
    );
  });

  it('rejects symlinks escaping workspace root when symlink creation is allowed', async (t) => {
    const root = await makeTempDir('wb-symlink-root-');
    const outside = await makeTempDir('wb-symlink-out-');
    const secretFile = path.join(outside, 'secret.txt');
    await writeFile(secretFile, 'top secret', 'utf8');

    try {
      await symlink(secretFile, path.join(root, 'escape-link.txt'));
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        t.skip('OS denied creating symlinks in test environment');
        return;
      }
      throw err;
    }

    await assert.rejects(
      () => readWorkspaceFile(root, 'escape-link.txt'),
      (err) => err.code === 'PATH_TRAVERSAL' && err.statusCode === 403
    );
  });
});

describe('workbench-api: searchWorkspace', () => {
  it('performs case-insensitive search with accurate 1-based line numbers and skips ignored/binary/oversized files', async () => {
    const root = await makeTempDir('wb-search-');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'node_modules', 'dep'), { recursive: true });
    await mkdir(path.join(root, '.git'), { recursive: true });

    await writeFile(
      path.join(root, 'src', 'index.js'),
      'const first = 1;\n// NeedleToken appears here\nconst third = "needletoken";\n',
      'utf8'
    );
    await writeFile(path.join(root, 'README.md'), 'No match on line 1\nNEEDLETOKEN in docs\n', 'utf8');
    await writeFile(path.join(root, 'node_modules', 'dep', 'lib.js'), 'needletoken ignored\n', 'utf8');
    await writeFile(path.join(root, '.git', 'config'), 'needletoken ignored\n', 'utf8');
    await writeFile(path.join(root, 'binary.dat'), Buffer.concat([Buffer.from('needletoken'), Buffer.from([0x00, 0x01])]));
    await writeFile(path.join(root, 'huge.txt'), `needletoken ${'x'.repeat(2048)}`, 'utf8');

    const res = await searchWorkspace(root, 'NeedleToken', { maxFileBytes: 1024 });
    assert.equal(res.query, 'NeedleToken');
    assert.deepEqual(res.matches, [
      { path: 'README.md', line: 2, text: 'NEEDLETOKEN in docs' },
      { path: 'src/index.js', line: 2, text: '// NeedleToken appears here' },
      { path: 'src/index.js', line: 3, text: 'const third = "needletoken";' }
    ]);

    const limited = await searchWorkspace(root, 'NeedleToken', { limit: 2, maxFileBytes: 1024 });
    assert.equal(limited.matches.length, 2);

    const empty = await searchWorkspace(root, '   ');
    assert.deepEqual(empty, { query: '', matches: [] });
  });
});

describe('workbench-api: getGitOverview & getGitFileDiff', () => {
  it('returns clean empty state gracefully for non-git directories', async () => {
    const root = await makeTempDir('wb-nongit-');
    const gitPath = await findGitExecutable();

    const overview = await getGitOverview(root, gitPath || undefined);
    assert.deepEqual(overview, {
      isRepo: false,
      branch: '',
      ahead: 0,
      behind: 0,
      changes: []
    });

    const diff = await getGitFileDiff(root, '', gitPath || undefined);
    assert.deepEqual(diff, { path: '', diff: '', truncated: false });
  });

  it('reports branch, modified/staged/untracked changes, and diffs in a real git repo', async (t) => {
    const gitPath = await findGitExecutable();
    if (!gitPath) {
      t.skip('git executable not available');
      return;
    }

    const root = await makeTempDir('wb-git-');
    const git = (...args) => execFileAsync(gitPath, args, { cwd: root, windowsHide: true });

    await git('init', '-b', 'main');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test User');

    await writeFile(path.join(root, 'app.js'), 'export const version = 1;\n', 'utf8');
    await writeFile(path.join(root, 'staged.js'), 'export const staged = false;\n', 'utf8');
    await git('add', 'app.js', 'staged.js');
    await git('commit', '-m', 'initial commit');

    // Modify unstaged file, stage another file, add untracked file
    await writeFile(path.join(root, 'app.js'), 'export const version = 2;\nconsole.log(version);\n', 'utf8');
    await writeFile(path.join(root, 'staged.js'), 'export const staged = true;\n', 'utf8');
    await git('add', 'staged.js');
    await writeFile(path.join(root, 'untracked.txt'), 'new file\n', 'utf8');

    const overview = await getGitOverview(root, gitPath);
    assert.equal(overview.isRepo, true);
    assert.equal(overview.branch, 'main');
    assert.equal(overview.ahead, 0);
    assert.equal(overview.behind, 0);

    const appChange = overview.changes.find((c) => c.path === 'app.js');
    const stagedChange = overview.changes.find((c) => c.path === 'staged.js');
    const untrackedChange = overview.changes.find((c) => c.path === 'untracked.txt');
    assert.ok(appChange && appChange.status === 'M' && appChange.workTreeStatus === 'M');
    assert.ok(stagedChange && stagedChange.status === 'M' && stagedChange.indexStatus === 'M');
    assert.ok(untrackedChange && untrackedChange.status === '?');

    // Unstaged single-file diff
    const appDiff = await getGitFileDiff(root, 'app.js', gitPath);
    assert.equal(appDiff.path, 'app.js');
    assert.equal(appDiff.truncated, false);
    assert.match(appDiff.diff, /-export const version = 1;/);
    assert.match(appDiff.diff, /\+export const version = 2;/);

    // Staged-only file falls back to `--cached`
    const stagedDiff = await getGitFileDiff(root, 'staged.js', gitPath);
    assert.equal(stagedDiff.path, 'staged.js');
    assert.match(stagedDiff.diff, /-export const staged = false;/);
    assert.match(stagedDiff.diff, /\+export const staged = true;/);

    // Full repo diff when relPath is empty
    const fullDiff = await getGitFileDiff(root, '', gitPath);
    assert.equal(fullDiff.path, '');
    assert.match(fullDiff.diff, /app\.js/);

    // Path traversal strictly rejected
    await assert.rejects(
      () => getGitFileDiff(root, '../outside.js', gitPath),
      (err) => err.code === 'PATH_TRAVERSAL' && err.statusCode === 403
    );
  });
});

describe('workbench-api: listSkillsAndContext', () => {
  it('discovers SKILL.md and AGENTS.md inside workspace root', async () => {
    const root = await makeTempDir('wb-skills-');
    // Put a .git dir marker so loadContextFiles stops at this temp repo root
    await mkdir(path.join(root, '.git'), { recursive: true });
    await mkdir(path.join(root, 'skills', 'demo-skill'), { recursive: true });

    await writeFile(
      path.join(root, 'skills', 'demo-skill', 'SKILL.md'),
      '---\nname: demo-skill\ndescription: A sample skill for testing\n---\n\nFollow the demo instructions.\n',
      'utf8'
    );
    await writeFile(
      path.join(root, 'AGENTS.md'),
      '# Workspace Rules\nAlways write crisp tests.\n',
      'utf8'
    );

    const res = await listSkillsAndContext(root);
    assert.equal(res.skills.length, 1);
    assert.equal(res.skills[0].name, 'demo-skill');
    assert.equal(res.skills[0].description, 'A sample skill for testing');
    assert.match(res.skills[0].body, /Follow the demo instructions/);

    assert.equal(res.contextFiles.length, 1);
    assert.ok(res.contextFiles[0].path.endsWith('AGENTS.md'));
    assert.match(res.contextFiles[0].content, /Always write crisp tests/);
    assert.ok(res.contextFiles[0].size > 0);
  });

  it('returns empty arrays gracefully when no skills or context files exist', async () => {
    const root = await makeTempDir('wb-empty-ctx-');
    await mkdir(path.join(root, '.git'), { recursive: true });

    const res = await listSkillsAndContext(root);
    assert.deepEqual(res, { skills: [], contextFiles: [] });
  });
});

describe('workbench-api: runTerminalCommand', () => {
  const isWin = process.platform === 'win32';

  it('captures stdout, stderr, exit code, durationMs, and supports cwdRel', async () => {
    const root = await makeTempDir('wb-term-');
    const sub = path.join(root, 'sub');
    await mkdir(sub, { recursive: true });

    const cmdOk = isWin
      ? 'Write-Output "OUT_OK"; [Console]::Error.WriteLine("ERR_OK"); Write-Output (Get-Location).Path'
      : 'echo OUT_OK; echo ERR_OK >&2; pwd';

    const ok = await runTerminalCommand(root, cmdOk, { cwdRel: 'sub', timeoutMs: 10000 });
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.timedOut, false);
    assert.equal(ok.aborted, false);
    assert.equal(ok.cwd, path.resolve(sub));
    assert.match(ok.stdout, /OUT_OK/);
    assert.match(ok.stderr, /ERR_OK/);
    assert.ok(ok.stdout.includes('sub'));
    assert.ok(ok.durationMs >= 0);

    const cmdFail = isWin ? 'exit 7' : 'exit 7';
    const fail = await runTerminalCommand(root, cmdFail, { timeoutMs: 10000 });
    assert.equal(fail.exitCode, 7);
    assert.equal(fail.timedOut, false);
    assert.equal(fail.aborted, false);
  });

  it('aborts cleanly via AbortSignal and marks aborted=true', async () => {
    const root = await makeTempDir('wb-term-abort-');
    const controller = new AbortController();
    const cmd = isWin ? 'Start-Sleep -Seconds 30' : 'sleep 30';

    const timer = setTimeout(() => controller.abort(), 250);
    try {
      const res = await runTerminalCommand(root, cmd, {
        signal: controller.signal,
        timeoutMs: 15000
      });
      assert.equal(res.aborted, true);
      assert.equal(res.timedOut, false);
      assert.ok(res.durationMs < 8000, `expected quick abort, took ${res.durationMs}ms`);
    } finally {
      clearTimeout(timer);
    }
  });

  it('handles already-aborted signal without spawning a process', async () => {
    const root = await makeTempDir('wb-term-preabort-');
    const controller = new AbortController();
    controller.abort();

    const res = await runTerminalCommand(root, 'echo should-not-run', { signal: controller.signal });
    assert.equal(res.aborted, true);
    assert.equal(res.exitCode, null);
    assert.equal(res.stdout, '');
  });

  it('enforces timeout and rejects cwdRel traversal and empty commands', async () => {
    const root = await makeTempDir('wb-term-err-');
    await assert.rejects(
      () => runTerminalCommand(root, 'echo hi', { cwdRel: '../outside' }),
      (err) => err.code === 'PATH_TRAVERSAL' && err.statusCode === 403
    );
    await assert.rejects(
      () => runTerminalCommand(root, '   '),
      (err) => err.code === 'INVALID_COMMAND' && err.statusCode === 400
    );

    const slowCmd = isWin ? 'Start-Sleep -Seconds 15' : 'sleep 15';
    const timed = await runTerminalCommand(root, slowCmd, { timeoutMs: 300 });
    assert.equal(timed.timedOut, true);
    assert.equal(timed.aborted, false);
    assert.ok(timed.durationMs < 8000);
  });
});

describe('workbench-api: computeSessionStats', () => {
  it('computes averages, cache hit rate, appCacheHits, series, and sorted tool counts', () => {
    const tree = {
      entries: [
        { type: 'session', id: 's1' },
        { type: 'message', id: 'u1', message: { role: 'user', content: 'first' } },
        {
          type: 'message',
          id: 'a1',
          message: {
            role: 'assistant',
            content: '',
            toolCalls: [
              { id: 't1', name: 'read' },
              { id: 't2', name: 'search' },
              { id: 't3', name: 'read' }
            ],
            usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, cachedTokens: 50 },
            metrics: { ttftMs: 200, tps: 40, durationMs: 1200 }
          }
        },
        { type: 'message', id: 'u2', message: { role: 'user', content: 'second' } },
        {
          type: 'message',
          id: 'a2',
          message: {
            role: 'assistant',
            content: 'cached reply',
            cacheHit: true,
            toolCalls: [],
            usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, cachedTokens: 100 },
            metrics: { ttftMs: 100, tps: 80, durationMs: 500 }
          }
        },
        { type: 'label', id: 'l1', label: 'note' }
      ]
    };

    const stats = computeSessionStats(tree);
    assert.equal(stats.turns, 2);
    assert.equal(stats.assistantCount, 2);
    assert.equal(stats.totalPromptTokens, 200);
    assert.equal(stats.totalCompletionTokens, 100);
    assert.equal(stats.totalTokens, 300);
    assert.equal(stats.totalCachedTokens, 150);
    assert.equal(stats.avgTtftMs, 150);
    assert.equal(stats.avgTps, 60);
    assert.equal(stats.cacheHitRate, 75);
    assert.equal(stats.appCacheHits, 1);
    assert.equal(stats.toolCallsCount, 3);
    assert.deepEqual(stats.toolCounts, [
      { name: 'read', count: 2 },
      { name: 'search', count: 1 }
    ]);
    assert.deepEqual(stats.series, [
      { index: 1, ttftMs: 200, tps: 40, cacheRate: 50, tokens: 150, durationMs: 1200, cacheHit: false },
      { index: 2, ttftMs: 100, tps: 80, cacheRate: 100, tokens: 150, durationMs: 500, cacheHit: true }
    ]);
  });

  it('handles empty/null input and raw message arrays gracefully', () => {
    const empty = computeSessionStats(null);
    assert.deepEqual(empty, {
      turns: 0,
      assistantCount: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalTokens: 0,
      totalCachedTokens: 0,
      avgTtftMs: null,
      avgTps: null,
      cacheHitRate: null,
      appCacheHits: 0,
      toolCallsCount: 0,
      toolCounts: [],
      series: []
    });

    const raw = computeSessionStats([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'yo', usage: { promptTokens: 10, completionTokens: 5 } }
    ]);
    assert.equal(raw.turns, 1);
    assert.equal(raw.assistantCount, 1);
    assert.equal(raw.totalTokens, 15);
    assert.equal(raw.cacheHitRate, 0);
  });
});

describe('HTTP workbench endpoints via createAppServer()', () => {
  it('serves tree, file, search, git, git/diff, skills, context, stats, and terminal/exec', async () => {
    const root = await makeTempDir('wb-http-');
    const gitPath = await findGitExecutable();
    await mkdir(path.join(root, '.git'), { recursive: true });
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'skills', 'http-skill'), { recursive: true });
    await mkdir(path.join(root, 'node_modules', 'ignored'), { recursive: true });

    await writeFile(path.join(root, 'src', 'hello.js'), 'export const greet = "WorkbenchNeedle";\n', 'utf8');
    await writeFile(path.join(root, 'node_modules', 'ignored', 'x.js'), 'WorkbenchNeedle\n', 'utf8');
    await writeFile(path.join(root, 'AGENTS.md'), '# HTTP Test Rules\nKeep endpoints safe.\n', 'utf8');
    await writeFile(
      path.join(root, 'skills', 'http-skill', 'SKILL.md'),
      '---\nname: http-skill\ndescription: Skill for HTTP test\n---\n\nHTTP skill body.\n',
      'utf8'
    );

    const { port } = await createTestAppServer(root, { gitPath: gitPath || undefined });

    // GET /api/workspace/tree
    const treeRes = await rawRequest(port, 'GET', '/api/workspace/tree?depth=2');
    assert.equal(treeRes.status, 200);
    assert.ok(Array.isArray(treeRes.json.entries));
    assert.ok(treeRes.json.entries.some((e) => e.path === 'src/hello.js'));
    assert.ok(!treeRes.json.entries.some((e) => e.path.startsWith('node_modules')));

    // Traversal on /api/workspace/tree -> 403
    const treeTrav = await rawRequest(port, 'GET', '/api/workspace/tree?path=..%2F..');
    assert.equal(treeTrav.status, 403);

    // GET /api/workspace/file
    const fileRes = await rawRequest(port, 'GET', '/api/workspace/file?path=src%2Fhello.js');
    assert.equal(fileRes.status, 200);
    assert.equal(fileRes.json.name, 'hello.js');
    assert.equal(fileRes.json.lineCount, 1);
    assert.match(fileRes.json.content, /WorkbenchNeedle/);

    // Traversal / missing / bad param on /api/workspace/file
    const fileTrav = await rawRequest(port, 'GET', '/api/workspace/file?path=..%2Fsecret.txt');
    assert.equal(fileTrav.status, 403);
    const fileMissing = await rawRequest(port, 'GET', '/api/workspace/file?path=nope.js');
    assert.equal(fileMissing.status, 404);
    const fileNoParam = await rawRequest(port, 'GET', '/api/workspace/file');
    assert.equal(fileNoParam.status, 400);

    // GET /api/workspace/search
    const searchRes = await rawRequest(port, 'GET', '/api/workspace/search?q=workbenchneedle&limit=10');
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.json.matches.length, 1);
    assert.equal(searchRes.json.matches[0].path, 'src/hello.js');
    assert.equal(searchRes.json.matches[0].line, 1);

    // GET /api/workspace/git & /api/workspace/git/diff
    const gitRes = await rawRequest(port, 'GET', '/api/workspace/git');
    assert.equal(gitRes.status, 200);
    assert.equal(typeof gitRes.json.isRepo, 'boolean');
    assert.ok(Array.isArray(gitRes.json.changes));

    const diffRes = await rawRequest(port, 'GET', '/api/workspace/git/diff');
    assert.equal(diffRes.status, 200);
    assert.equal(typeof diffRes.json.diff, 'string');
    const diffTrav = await rawRequest(port, 'GET', '/api/workspace/git/diff?path=..%2Fescape');
    assert.equal(diffTrav.status, 403);

    // GET /api/workspace/skills & /api/workspace/context
    const skillsRes = await rawRequest(port, 'GET', '/api/workspace/skills');
    assert.equal(skillsRes.status, 200);
    assert.ok(Array.isArray(skillsRes.json.skills));
    assert.equal(skillsRes.json.skills.length, 1);
    assert.equal(skillsRes.json.skills[0].name, 'http-skill');

    const ctxRes = await rawRequest(port, 'GET', '/api/workspace/context');
    assert.equal(ctxRes.status, 200);
    assert.ok(Array.isArray(ctxRes.json.contextFiles));
    assert.equal(ctxRes.json.contextFiles.length, 1);
    assert.match(ctxRes.json.contextFiles[0].content, /Keep endpoints safe/);

    // GET /api/sessions/:id/stats after running a tool-calling turn via /api/chat/stream
    const sessRes = await rawRequest(port, 'POST', '/api/sessions', {});
    assert.equal(sessRes.status, 201);
    const sessionId = sessRes.json.sessionId;
    assert.ok(sessionId);

    const chatRes = await rawRequest(port, 'POST', '/api/chat/stream', {
      sessionId,
      message: 'Please run [[CALC]]'
    });
    assert.equal(chatRes.status, 200);

    const statsRes = await rawRequest(port, 'GET', `/api/sessions/${encodeURIComponent(sessionId)}/stats`);
    assert.equal(statsRes.status, 200);
    assert.ok(statsRes.json.assistantCount >= 2);
    assert.equal(statsRes.json.toolCallsCount, 1);
    assert.deepEqual(statsRes.json.toolCounts, [{ name: 'calculator', count: 1 }]);
    assert.ok(statsRes.json.totalTokens > 0);
    assert.ok(Array.isArray(statsRes.json.series) && statsRes.json.series.length >= 2);

    // POST /api/terminal/exec
    const termCmd = process.platform === 'win32' ? 'Write-Output "HTTP_TERM_OK"' : 'echo HTTP_TERM_OK';
    const termRes = await rawRequest(port, 'POST', '/api/terminal/exec', {
      command: termCmd,
      cwdRel: 'src',
      timeoutMs: 10000
    });
    assert.equal(termRes.status, 200);
    assert.equal(termRes.json.exitCode, 0);
    assert.match(termRes.json.stdout, /HTTP_TERM_OK/);

    // Traversal & validation on POST /api/terminal/exec
    const termTrav = await rawRequest(port, 'POST', '/api/terminal/exec', {
      command: 'echo bad',
      cwdRel: '../outside'
    });
    assert.equal(termTrav.status, 403);

    const termBad = await rawRequest(port, 'POST', '/api/terminal/exec', {
      command: ''
    });
    assert.equal(termBad.status, 400);
  });

  it('serves real git diff over HTTP when workspace is a git repository', async (t) => {
    const gitPath = await findGitExecutable();
    if (!gitPath) {
      t.skip('git executable not available');
      return;
    }

    const root = await makeTempDir('wb-http-git-');
    const git = (...args) => execFileAsync(gitPath, args, { cwd: root, windowsHide: true });
    await git('init', '-b', 'main');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test User');
    await writeFile(path.join(root, 'tracked.txt'), 'before\n', 'utf8');
    await git('add', 'tracked.txt');
    await git('commit', '-m', 'init');
    await writeFile(path.join(root, 'tracked.txt'), 'after\n', 'utf8');

    const { port } = await createTestAppServer(root, { gitPath });

    const gitRes = await rawRequest(port, 'GET', '/api/workspace/git');
    assert.equal(gitRes.status, 200);
    assert.equal(gitRes.json.isRepo, true);
    assert.equal(gitRes.json.branch, 'main');
    assert.ok(gitRes.json.changes.some((c) => c.path === 'tracked.txt' && c.status === 'M'));

    const diffRes = await rawRequest(port, 'GET', '/api/workspace/git/diff?path=tracked.txt');
    assert.equal(diffRes.status, 200);
    assert.match(diffRes.json.diff, /-before/);
    assert.match(diffRes.json.diff, /\+after/);
  });
});
