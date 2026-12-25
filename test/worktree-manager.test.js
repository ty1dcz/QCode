import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWorktreeManager } from '../src/runtime/worktree-manager.js';

/**
 * Run Git in a test directory without shell interpolation.
 *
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
 * Resolve symlinks and Windows 8.3 short paths when comparing filesystem paths.
 *
 * @param {string} value
 * @returns {string}
 */
function canonicalPath(value) {
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Compare two filesystem paths canonically (and case-insensitively on Windows).
 *
 * @param {string} a
 * @param {string} b
 */
function samePath(a, b) {
  const ra = canonicalPath(a);
  const rb = canonicalPath(b);
  return process.platform === 'win32'
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb;
}

/**
 * Create a temporary Git repository initialized on branch `main` with a clean initial commit.
 */
async function createTempRepo() {
  const repoRoot = await mkdtemp(path.join(tmpdir(), 'q-wt-repo-'));
  git(repoRoot, ['init', '-b', 'main']);
  git(repoRoot, ['config', 'user.name', 'Q Test User']);
  git(repoRoot, ['config', 'user.email', 'q-test@example.com']);
  git(repoRoot, ['config', 'core.autocrlf', 'false']);
  await writeFile(path.join(repoRoot, 'hello.txt'), 'line 1\nline 2\n', 'utf8');
  git(repoRoot, ['add', 'hello.txt']);
  git(repoRoot, ['commit', '-m', 'Initial commit']);
  return repoRoot;
}

describe('Git Worktree Isolation Manager', () => {
  /** @type {string[]} */
  let tempDirs = [];

  const makeTempStorage = async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'q-wt-store-'));
    tempDirs.push(dir);
    return dir;
  };

  const makeTempRepo = async () => {
    const dir = await createTempRepo();
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    for (const dir of tempDirs.reverse()) {
      await rm(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  it('creates an isolated worktree outside the repo, isolates edits, and persists across manager restart', async () => {
    const repoRoot = await makeTempRepo();
    const storageRoot = await makeTempStorage();
    const manager = createWorktreeManager({ storageRoot });

    const wt = await manager.createWorktree({ repoRoot, label: 'refactor-auth' });

    assert.match(wt.id, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.equal(wt.label, 'refactor-auth');
    assert.ok(samePath(wt.repoRoot, repoRoot));
    assert.equal(wt.branch, `q-wt/${wt.id}`);
    assert.equal(wt.baseRef, 'HEAD');
    assert.equal(wt.status, 'active');
    assert.ok(typeof wt.createdAt === 'string' && wt.createdAt.length > 0);
    assert.equal(fs.existsSync(wt.path), true);

    // Stored under <storageRoot>/worktrees/<repoHash>/<id>
    const rel = path.relative(path.join(storageRoot, 'worktrees'), wt.path);
    const segments = rel.split(path.sep);
    assert.equal(segments.length, 2);
    assert.match(segments[0], /^[a-f0-9]{16}$/);
    assert.equal(segments[1], wt.id);

    // Manifest persisted inside <storageRoot>/worktrees/manifest.json
    const manifestPath = path.join(storageRoot, 'worktrees', 'manifest.json');
    assert.equal(fs.existsSync(manifestPath), true);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(manifest.worktrees.length, 1);
    assert.equal(manifest.worktrees[0].id, wt.id);

    // Edit tracked file and add untracked file inside the isolated worktree
    await writeFile(path.join(wt.path, 'hello.txt'), 'line 1\nline 2 modified\n', 'utf8');
    await writeFile(path.join(wt.path, 'added.txt'), 'new file content\n', 'utf8');

    // Main repository must be completely unaffected
    assert.equal(await readFile(path.join(repoRoot, 'hello.txt'), 'utf8'), 'line 1\nline 2\n');
    assert.equal(fs.existsSync(path.join(repoRoot, 'added.txt')), false);
    assert.equal(git(repoRoot, ['status', '--porcelain']), '');
    assert.equal(git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');

    // Simulate restart with a brand-new manager instance
    const restarted = createWorktreeManager({ storageRoot });
    const listed = await restarted.listWorktrees({ repoRoot });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, wt.id);
    assert.equal(listed[0].exists, true);
    assert.equal(listed[0].dirty, true);
    assert.equal(listed[0].changedFiles, 2);
  });

  it('reports added/modified files and unified diff in getWorktreeDiff and truncates cleanly at 64 KB UTF-8', async () => {
    const repoRoot = await makeTempRepo();
    const initialCommit = git(repoRoot, ['rev-parse', 'HEAD']);
    const storageRoot = await makeTempStorage();
    const manager = createWorktreeManager({ storageRoot });

    const wt = await manager.createWorktree({ repoRoot, label: 'diff-check' });
    await writeFile(path.join(wt.path, 'hello.txt'), 'line 1\nline 2 updated\n', 'utf8');
    await writeFile(path.join(wt.path, 'new-module.js'), 'export const value = 42;\n', 'utf8');

    const diffResult = await manager.getWorktreeDiff(wt.id);
    assert.equal(diffResult.id, wt.id);
    assert.equal(diffResult.branch, wt.branch);
    assert.equal(diffResult.baseCommit, initialCommit);
    assert.equal(diffResult.truncated, false);
    assert.ok(diffResult.changedFiles.includes('hello.txt'));
    assert.ok(diffResult.changedFiles.includes('new-module.js'));
    assert.match(diffResult.stat, /hello\.txt/);
    assert.match(diffResult.stat, /new-module\.js/);
    assert.match(diffResult.diff, /-line 2/);
    assert.match(diffResult.diff, /\+line 2 updated/);
    assert.match(diffResult.diff, /\+export const value = 42;/);

    // Oversized multi-byte UTF-8 diff must truncate cleanly <= 64 KB with no replacement characters
    const bigContent = '你好世界🚀'.repeat(8000) + '\n';
    await writeFile(path.join(wt.path, 'large.txt'), bigContent, 'utf8');
    const largeDiff = await manager.getWorktreeDiff(wt.id);
    assert.equal(largeDiff.truncated, true);
    assert.ok(Buffer.byteLength(largeDiff.diff, 'utf8') <= 64 * 1024);
    assert.equal(largeDiff.diff.includes('\uFFFD'), false);
    assert.ok(largeDiff.changedFiles.includes('large.txt'));
  });

  it('merges cleanly (keep and deleteAfter), rejects dirty base repo, and aborts cleanly on conflict', async () => {
    const repoRoot = await makeTempRepo();
    const storageRoot = await makeTempStorage();
    const manager = createWorktreeManager({ storageRoot });

    // 1. Clean merge keeping worktree
    const wt1 = await manager.createWorktree({ repoRoot, label: 'feat-one' });
    await writeFile(path.join(wt1.path, 'feat-one.txt'), 'feature one\n', 'utf8');

    // Reject merge when main repo has uncommitted changes
    const dirtyFile = path.join(repoRoot, 'uncommitted.txt');
    await writeFile(dirtyFile, 'wip\n', 'utf8');
    await assert.rejects(
      () => manager.mergeWorktree(wt1.id),
      (err) => err.statusCode === 409 && err.code === 'DIRTY_BASE_REPO'
    );
    await rm(dirtyFile);

    const merge1 = await manager.mergeWorktree(wt1.id, {
      message: 'Merge feat-one',
      deleteAfter: false
    });
    assert.equal(merge1.id, wt1.id);
    assert.equal(merge1.targetBranch, 'main');
    assert.equal(merge1.deleted, false);
    assert.equal(merge1.status, 'merged');
    assert.equal(await readFile(path.join(repoRoot, 'feat-one.txt'), 'utf8'), 'feature one\n');
    assert.equal(fs.existsSync(wt1.path), true);
    assert.equal(git(repoRoot, ['status', '--porcelain']), '');

    // Confirm --no-ff created a merge commit with 2 parents
    const parentLine = git(repoRoot, ['rev-list', '--parents', '-n', '1', 'HEAD']);
    assert.equal(parentLine.split(/\s+/).length, 3);

    // 2. Clean merge with deleteAfter: true removes folder + branch + manifest entry
    const wt2 = await manager.createWorktree({ repoRoot, label: 'feat-two' });
    await writeFile(path.join(wt2.path, 'feat-two.txt'), 'feature two\n', 'utf8');
    const merge2 = await manager.mergeWorktree(wt2.id, { deleteAfter: true });
    assert.equal(merge2.deleted, true);
    assert.equal(merge2.status, 'deleted');
    assert.equal(await readFile(path.join(repoRoot, 'feat-two.txt'), 'utf8'), 'feature two\n');
    assert.equal(fs.existsSync(wt2.path), false);
    const branchesAfterDelete = git(repoRoot, ['branch', '--list', wt2.branch]);
    assert.equal(branchesAfterDelete, '');
    const remaining = await manager.listWorktrees({ repoRoot });
    assert.equal(remaining.some((item) => item.id === wt2.id), false);

    // 3. Real merge conflict aborts cleanly leaving main repo completely clean
    const wtConflict = await manager.createWorktree({ repoRoot, label: 'conflict-case' });
    await writeFile(path.join(wtConflict.path, 'hello.txt'), 'worktree line\nline 2\n', 'utf8');

    // Advance main with a conflicting edit on the exact same line
    await writeFile(path.join(repoRoot, 'hello.txt'), 'main line\nline 2\n', 'utf8');
    git(repoRoot, ['add', 'hello.txt']);
    git(repoRoot, ['commit', '-m', 'Conflicting change on main']);

    await assert.rejects(
      () => manager.mergeWorktree(wtConflict.id),
      (err) => {
        assert.equal(err.statusCode, 409);
        assert.equal(err.code, 'MERGE_CONFLICT');
        assert.ok(Array.isArray(err.conflicts));
        assert.ok(err.conflicts.includes('hello.txt'));
        return true;
      }
    );

    // Main repo must be completely clean after automatic abort
    assert.equal(git(repoRoot, ['status', '--porcelain']), '');
    assert.equal(await readFile(path.join(repoRoot, 'hello.txt'), 'utf8'), 'main line\nline 2\n');
    assert.equal(fs.existsSync(path.join(repoRoot, '.git', 'MERGE_HEAD')), false);
    // Worktree remains intact for inspection or discard
    assert.equal(fs.existsSync(wtConflict.path), true);
  });

  it('discards a worktree by removing its folder, deleting its branch, and updating manifest', async () => {
    const repoRoot = await makeTempRepo();
    const storageRoot = await makeTempStorage();
    const manager = createWorktreeManager({ storageRoot });

    const wt = await manager.createWorktree({ repoRoot, label: 'throwaway' });
    await writeFile(path.join(wt.path, 'scratch.txt'), 'discard me\n', 'utf8');

    const res = await manager.discardWorktree(wt.id);
    assert.equal(res.id, wt.id);
    assert.equal(res.branch, wt.branch);
    assert.equal(res.removed, true);
    assert.equal(res.status, 'discarded');

    assert.equal(fs.existsSync(wt.path), false);
    assert.equal(git(repoRoot, ['branch', '--list', wt.branch]), '');
    assert.equal((await manager.listWorktrees({ repoRoot })).length, 0);
    assert.equal(git(repoRoot, ['status', '--porcelain']), '');
    assert.equal(await readFile(path.join(repoRoot, 'hello.txt'), 'utf8'), 'line 1\nline 2\n');
  });

  it('rejects invalid IDs, traversal attempts, unsafe refs/branches, non-Git dirs, and unknown IDs', async () => {
    const repoRoot = await makeTempRepo();
    const nonGitDir = await makeTempStorage();
    const storageRoot = await makeTempStorage();
    const manager = createWorktreeManager({ storageRoot });

    const invalidIds = [
      '',
      '../escape',
      '..\\escape',
      'a/b',
      'a\\b',
      'foo bar',
      'bad.dot',
      'bad;id',
      'CON',
      'a'.repeat(65)
    ];

    for (const badId of invalidIds) {
      await assert.rejects(
        () => manager.createWorktree({ repoRoot, id: badId }),
        (err) => err.statusCode === 400 && err.code === 'INVALID_WORKTREE_ID',
        `Expected INVALID_WORKTREE_ID on create for ${JSON.stringify(badId)}`
      );
      await assert.rejects(
        () => manager.getWorktreeDiff(badId),
        (err) => err.statusCode === 400 && err.code === 'INVALID_WORKTREE_ID',
        `Expected INVALID_WORKTREE_ID on diff for ${JSON.stringify(badId)}`
      );
      await assert.rejects(
        () => manager.mergeWorktree(badId),
        (err) => err.statusCode === 400 && err.code === 'INVALID_WORKTREE_ID',
        `Expected INVALID_WORKTREE_ID on merge for ${JSON.stringify(badId)}`
      );
      await assert.rejects(
        () => manager.discardWorktree(badId),
        (err) => err.statusCode === 400 && err.code === 'INVALID_WORKTREE_ID',
        `Expected INVALID_WORKTREE_ID on discard for ${JSON.stringify(badId)}`
      );
    }

    const invalidBranches = ['-flag', 'a..b', 'has space', 'bad\nbranch', 'foo.lock', 'a@{b}'];
    for (const badBranch of invalidBranches) {
      await assert.rejects(
        () => manager.createWorktree({ repoRoot, branch: badBranch }),
        (err) => err.statusCode === 400 && err.code === 'INVALID_BRANCH_NAME',
        `Expected INVALID_BRANCH_NAME for ${JSON.stringify(badBranch)}`
      );
    }

    const invalidBaseRefs = ['-flag', 'main..HEAD', 'bad ref', 'HEAD\0'];
    for (const badRef of invalidBaseRefs) {
      await assert.rejects(
        () => manager.createWorktree({ repoRoot, baseRef: badRef }),
        (err) => err.statusCode === 400 && err.code === 'INVALID_BASE_REF',
        `Expected INVALID_BASE_REF for ${JSON.stringify(badRef)}`
      );
    }

    await assert.rejects(
      () => manager.createWorktree({ repoRoot: nonGitDir }),
      (err) => err.statusCode === 400 && err.code === 'NOT_A_GIT_REPO'
    );

    await assert.rejects(
      () => manager.createWorktree({ repoRoot: path.join(nonGitDir, 'missing-dir') }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_REPO_ROOT'
    );

    await assert.rejects(
      () => manager.getWorktreeDiff('missing_wt_01'),
      (err) => err.statusCode === 404 && err.code === 'WORKTREE_NOT_FOUND'
    );
  });
});
