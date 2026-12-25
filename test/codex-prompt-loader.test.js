import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_PROJECT_DOC_MAX_BYTES,
  loadScopedAgentsInstructions,
  loadContextFiles,
  formatEnvironmentContext,
  assembleSystemPrompt
} from '../src/runtime/prompt-loader.js';

/**
 * Create a temporary directory cleaned up automatically after the test finishes.
 * @param {import('node:test').TestContext} t
 * @returns {Promise<string>}
 */
async function createTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-prompt-loader-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

describe('DEFAULT_PROJECT_DOC_MAX_BYTES', () => {
  test('matches Codex 32 KiB cumulative project doc budget', () => {
    assert.equal(DEFAULT_PROJECT_DOC_MAX_BYTES, 32768);
  });
});

describe('loadScopedAgentsInstructions', () => {
  test('single-root AGENTS.md and strict AGENTS.override.md precedence', async (t) => {
    const root = await createTempDir(t);
    await writeFile(path.join(root, 'AGENTS.md'), 'BASE_AGENTS');

    const baseOnly = await loadScopedAgentsInstructions(root, root);
    assert.deepEqual(baseOnly.map((f) => f.content), ['BASE_AGENTS']);
    assert.equal(path.basename(baseOnly[0].path), 'AGENTS.md');

    await writeFile(path.join(root, 'AGENTS.override.md'), 'OVERRIDE_AGENTS');
    const overridden = await loadScopedAgentsInstructions(root, root);
    assert.equal(overridden.length, 1);
    assert.equal(overridden[0].content, 'OVERRIDE_AGENTS');
    assert.equal(path.basename(overridden[0].path), 'AGENTS.override.md');

    // Empty AGENTS.override.md still takes precedence (does not fall back to AGENTS.md).
    await writeFile(path.join(root, 'AGENTS.override.md'), '   \n\t  ');
    const suppressed = await loadScopedAgentsInstructions(root, root);
    assert.deepEqual(suppressed, []);

    // Also works via loadContextFiles(workspaceRoot, { cwd }).
    await writeFile(path.join(root, 'AGENTS.override.md'), 'VIA_CONTEXT_OVERRIDE');
    const viaContext = await loadContextFiles(root, { cwd: root });
    assert.deepEqual(viaContext.map((f) => f.content), ['VIA_CONTEXT_OVERRIDE']);
  });

  test('ignores a directory named AGENTS.override.md when AGENTS.md exists', async (t) => {
    const root = await createTempDir(t);
    await mkdir(path.join(root, 'AGENTS.override.md'), { recursive: true });
    await writeFile(path.join(root, 'AGENTS.md'), 'REAL_AGENTS');

    const loaded = await loadScopedAgentsInstructions(root, root);
    assert.deepEqual(loaded.map((f) => f.content), ['REAL_AGENTS']);
  });

  test('multi-level root -> packages/app -> packages/app/sub ordering and per-dir single file rule', async (t) => {
    const outer = await createTempDir(t);
    const root = path.join(outer, 'workspace');
    const appDir = path.join(root, 'packages', 'app');
    const subDir = path.join(appDir, 'sub');
    const fileInSub = path.join(subDir, 'index.js');

    await mkdir(path.join(subDir, '.pi'), { recursive: true });
    await mkdir(path.join(root, '.pi'), { recursive: true });
    await writeFile(path.join(outer, 'AGENTS.md'), 'OUTER_MUST_NOT_LOAD');
    await writeFile(path.join(root, 'AGENTS.md'), 'ROOT_RULE');
    await writeFile(path.join(root, '.pi', 'AGENTS.md'), 'ROOT_PI_IGNORED_IN_SCOPED');
    await writeFile(path.join(appDir, 'AGENTS.md'), 'APP_BASE_IGNORED');
    await writeFile(path.join(appDir, 'AGENTS.override.md'), 'APP_OVERRIDE');
    await writeFile(path.join(subDir, 'AGENTS.md'), 'SUB_RULE');
    await writeFile(fileInSub, 'export const ok = true;\n');

    // Directory targetPath
    const fromDir = await loadScopedAgentsInstructions(root, subDir);
    assert.deepEqual(
      fromDir.map((f) => f.content),
      ['ROOT_RULE', 'APP_OVERRIDE', 'SUB_RULE']
    );
    assert.deepEqual(
      fromDir.map((f) => path.basename(f.path)),
      ['AGENTS.md', 'AGENTS.override.md', 'AGENTS.md']
    );

    // File targetPath resolves to its parent directory
    const fromFile = await loadScopedAgentsInstructions(root, fileInSub);
    assert.deepEqual(
      fromFile.map((f) => f.content),
      ['ROOT_RULE', 'APP_OVERRIDE', 'SUB_RULE']
    );

    // Non-existent nested path inside workspace still loads existing ancestors
    const fromMissing = await loadScopedAgentsInstructions(root, path.join(subDir, 'new-dir', 'draft.js'));
    assert.deepEqual(
      fromMissing.map((f) => f.content),
      ['ROOT_RULE', 'APP_OVERRIDE', 'SUB_RULE']
    );

    // loadContextFiles with cwd matches hierarchical behavior
    const viaContext = await loadContextFiles(root, { cwd: subDir });
    assert.deepEqual(
      viaContext.map((f) => f.content),
      ['ROOT_RULE', 'APP_OVERRIDE', 'SUB_RULE']
    );
  });

  test('respects inner .git root without escaping workspaceRoot', async (t) => {
    const outer = await createTempDir(t);
    const root = path.join(outer, 'ws');
    const repo = path.join(root, 'repo');
    const sub = path.join(repo, 'src');

    await mkdir(path.join(repo, '.git'), { recursive: true });
    await mkdir(sub, { recursive: true });
    await writeFile(path.join(outer, 'AGENTS.md'), 'OUTER_NOPE');
    await writeFile(path.join(root, 'AGENTS.md'), 'WS_RULE');
    await writeFile(path.join(repo, 'AGENTS.md'), 'REPO_RULE');
    await writeFile(path.join(sub, 'AGENTS.md'), 'SRC_RULE');

    const gitScoped = await loadScopedAgentsInstructions(root, sub);
    assert.deepEqual(gitScoped.map((f) => f.content), ['REPO_RULE', 'SRC_RULE']);

    const fullWorkspace = await loadScopedAgentsInstructions(root, sub, { stopAtGitRoot: false });
    assert.deepEqual(fullWorkspace.map((f) => f.content), ['WS_RULE', 'REPO_RULE', 'SRC_RULE']);

    // When .git lives above workspaceRoot, still never escape workspaceRoot.
    const repoSubRoot = await loadScopedAgentsInstructions(repo, sub);
    assert.deepEqual(repoSubRoot.map((f) => f.content), ['REPO_RULE', 'SRC_RULE']);
    const subOnlyRoot = await loadScopedAgentsInstructions(sub, sub);
    assert.deepEqual(subOnlyRoot.map((f) => f.content), ['SRC_RULE']);
  });

  test('enforces cumulative project_doc_max_bytes across chain and truncates cleanly', async (t) => {
    const root = await createTempDir(t);
    const appDir = path.join(root, 'packages', 'app');
    const deepDir = path.join(appDir, 'deep');
    await mkdir(deepDir, { recursive: true });

    await writeFile(path.join(root, 'AGENTS.md'), 'R'.repeat(20000));
    await writeFile(path.join(appDir, 'AGENTS.md'), 'A'.repeat(20000));
    await writeFile(path.join(deepDir, 'AGENTS.md'), 'D'.repeat(500));

    const loaded = await loadScopedAgentsInstructions(root, deepDir);
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].content.length, 20000);
    assert.equal(loaded[0].truncated, undefined);
    assert.equal(loaded[1].truncated, true);
    assert.ok(loaded[1].content.includes('[truncated: project_doc_max_bytes exceeded]'));
    assert.ok(!loaded[1].content.includes('D'));

    const totalBytes = loaded.reduce((sum, f) => sum + Buffer.byteLength(f.content, 'utf8'), 0);
    assert.ok(totalBytes <= DEFAULT_PROJECT_DOC_MAX_BYTES, `Expected <= 32768 bytes, got ${totalBytes}`);

    // maxBytes: 0 loads nothing
    assert.deepEqual(await loadScopedAgentsInstructions(root, deepDir, { maxBytes: 0 }), []);
  });

  test('truncates multi-byte CJK and emoji cleanly on UTF-8 char boundaries', async (t) => {
    const root = await createTempDir(t);
    await writeFile(path.join(root, 'AGENTS.md'), '你好世界😀'.repeat(40));

    for (const budget of [58, 59, 60, 61, 62, 63, 100]) {
      const loaded = await loadScopedAgentsInstructions(root, root, { maxBytes: budget });
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].truncated, true);
      assert.ok(loaded[0].content.includes('[truncated: project_doc_max_bytes exceeded]'));
      assert.ok(!loaded[0].content.includes('\uFFFD'), `Found replacement char for budget=${budget}`);
      const bytes = Buffer.byteLength(loaded[0].content, 'utf8');
      assert.ok(bytes <= budget, `Expected <= ${budget} bytes, got ${bytes}`);
    }
  });

  test('handles exact-budget boundary with deeper non-empty vs whitespace-only file', async (t) => {
    const root = await createTempDir(t);
    const sub = path.join(root, 'sub');
    await mkdir(sub, { recursive: true });

    await writeFile(path.join(root, 'AGENTS.md'), 'A'.repeat(100));
    await writeFile(path.join(sub, 'AGENTS.md'), '   \n  ');

    const withEmptySub = await loadScopedAgentsInstructions(root, sub, { maxBytes: 100 });
    assert.equal(withEmptySub.length, 1);
    assert.equal(withEmptySub[0].truncated, undefined);

    await writeFile(path.join(sub, 'AGENTS.md'), 'NON_EMPTY_CHILD');
    const withRealSub = await loadScopedAgentsInstructions(root, sub, { maxBytes: 100 });
    assert.equal(withRealSub.length, 2);
    assert.equal(withRealSub[0].content.length, 100);
    assert.equal(withRealSub[1].truncated, true);
    assert.ok(withRealSub[1].content.includes('[truncated: project_doc_max_bytes exceeded]'));
    assert.ok(!withRealSub[1].content.includes('NON_EMPTY_CHILD'));
  });

  test('handles tiny remaining budget and huge files safely without U+FFFD', async (t) => {
    const root = await createTempDir(t);
    const sub = path.join(root, 'sub');
    await mkdir(sub, { recursive: true });

    await writeFile(path.join(root, 'AGENTS.md'), 'X'.repeat(90));
    await writeFile(path.join(sub, 'AGENTS.md'), '中'.repeat(30));

    const tinyRem = await loadScopedAgentsInstructions(root, sub, { maxBytes: 100 });
    assert.equal(tinyRem.length, 2);
    assert.equal(tinyRem[1].truncated, true);
    assert.ok(tinyRem[1].content.includes('[truncated: project_doc_max_bytes exceeded]'));
    assert.ok(!tinyRem[1].content.includes('\uFFFD'));

    const hugeRoot = await createTempDir(t);
    const hugeBody = `${' '.repeat(70000)}${'汉'.repeat(450000)}`; // > 1.3 MiB UTF-8
    await writeFile(path.join(hugeRoot, 'AGENTS.md'), hugeBody);
    const hugeLoaded = await loadScopedAgentsInstructions(hugeRoot, hugeRoot, { maxBytes: 512 });
    assert.equal(hugeLoaded.length, 1);
    assert.equal(hugeLoaded[0].truncated, true);
    assert.ok(hugeLoaded[0].content.includes('[truncated: project_doc_max_bytes exceeded]'));
    assert.ok(!hugeLoaded[0].content.includes('\uFFFD'));
    assert.ok(Buffer.byteLength(hugeLoaded[0].content, 'utf8') <= 512);
  });

  test('blocks .. traversal, null bytes, and allows legitimate ..bar directory names', async (t) => {
    const outer = await createTempDir(t);
    const root = path.join(outer, 'repo');
    const dotDotBar = path.join(root, '..bar');
    await mkdir(dotDotBar, { recursive: true });
    await writeFile(path.join(outer, 'AGENTS.md'), 'OUTSIDE_SECRET');
    await writeFile(path.join(root, 'AGENTS.md'), 'INSIDE_ROOT');
    await writeFile(path.join(dotDotBar, 'AGENTS.md'), 'INSIDE_DOTDOTBAR');

    assert.deepEqual(await loadScopedAgentsInstructions(root, path.join(root, '..')), []);
    assert.deepEqual(await loadScopedAgentsInstructions(root, '../repo/../outside'), []);
    assert.deepEqual(await loadScopedAgentsInstructions(root, outer), []);
    assert.deepEqual(await loadScopedAgentsInstructions(root, `${root}\0evil`), []);
    assert.deepEqual(await loadScopedAgentsInstructions(`${root}\0evil`, root), []);
    assert.deepEqual(await loadContextFiles(root, { cwd: '../../outside' }), []);

    const dotDotBarLoaded = await loadScopedAgentsInstructions(root, dotDotBar);
    assert.deepEqual(dotDotBarLoaded.map((f) => f.content), ['INSIDE_ROOT', 'INSIDE_DOTDOTBAR']);
  });

  test('blocks escaping directory symlink/junction targetPath', async (t) => {
    const outer = await createTempDir(t);
    const root = path.join(outer, 'repo');
    const outsideDir = path.join(outer, 'outside');
    const linkPath = path.join(root, 'escape-dir');

    await mkdir(root, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(root, 'AGENTS.md'), 'ROOT_SAFE');
    await writeFile(path.join(outsideDir, 'AGENTS.md'), 'OUTSIDE_SECRET');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      await symlink(outsideDir, linkPath, linkType);
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
        t.skip(`OS denied symlink creation (${err.code})`);
        return;
      }
      throw err;
    }

    assert.deepEqual(await loadScopedAgentsInstructions(root, linkPath), []);
    assert.deepEqual(await loadScopedAgentsInstructions(root, path.join(linkPath, 'nested', 'file.js')), []);
  });

  test('blocks escaping file symlink for AGENTS.override.md / AGENTS.md', async (t) => {
    const outer = await createTempDir(t);
    const root = path.join(outer, 'repo');
    const secretFile = path.join(outer, 'secret.md');
    await mkdir(root, { recursive: true });
    await writeFile(secretFile, 'TOP_SECRET_OUTSIDE');
    await writeFile(path.join(root, 'AGENTS.md'), 'SAFE_AGENTS');

    const overrideLink = path.join(root, 'AGENTS.override.md');
    try {
      await symlink(secretFile, overrideLink, 'file');
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
        t.skip(`OS denied file symlink creation (${err.code})`);
        return;
      }
      throw err;
    }

    const loaded = await loadScopedAgentsInstructions(root, root);
    const combined = loaded.map((f) => f.content).join('\n');
    assert.ok(!combined.includes('TOP_SECRET_OUTSIDE'));
  });
});

describe('formatEnvironmentContext and assembleSystemPrompt', () => {
  test('formats XML cleanly, escapes special characters, and omits empty fields', () => {
    assert.equal(formatEnvironmentContext(), '');
    assert.equal(formatEnvironmentContext({ cwd: '   ', shell: undefined, platform: null, approvalPolicy: '' }), '');

    const xml = formatEnvironmentContext({
      cwd: 'D:\\repo\\a<b&c>"d\'e',
      workspaceName: 'demo & test',
      shell: 'powershell',
      platform: 'win32',
      sessionMode: 'project',
      approvalPolicy: 'on-request',
      sandboxMode: 'workspace-write',
      currentDate: '2026-12-25',
    });

    assert.equal(
      xml,
      [
        '<environment_context>',
        '  <cwd>D:\\repo\\a&lt;b&amp;c&gt;&quot;d&apos;e</cwd>',
        '  <workspace_name>demo &amp; test</workspace_name>',
        '  <shell>powershell</shell>',
        '  <platform>win32</platform>',
        '  <session_mode>project</session_mode>',
        '  <approval_policy>on-request</approval_policy>',
        '  <sandbox_mode>workspace-write</sandbox_mode>',
        '  <current_date>2026-12-25</current_date>',
        '</environment_context>'
      ].join('\n')
    );

    const partial = formatEnvironmentContext({ cwd: '/work', shell: '', currentDate: '2026-12-25' });
    assert.equal(
      partial,
      [
        '<environment_context>',
        '  <cwd>/work</cwd>',
        '  <current_date>2026-12-25</current_date>',
        '</environment_context>'
      ].join('\n')
    );
  });

  test('assembleSystemPrompt preserves exact output when environmentContext is omitted and accepts string or object', () => {
    const baseOptions = {
      basePrompt: 'System base.',
      cwd: '/work',
      tools: [{ name: 'read', description: 'Read file' }],
      extraSections: [{ title: 'Note', content: 'Keep it clean.' }]
    };

    const withoutEnv = assembleSystemPrompt(baseOptions);
    const withEmptyEnv = assembleSystemPrompt({ ...baseOptions, environmentContext: '' });
    const withEmptyObjEnv = assembleSystemPrompt({ ...baseOptions, environmentContext: {} });
    assert.equal(withEmptyEnv, withoutEnv);
    assert.equal(withEmptyObjEnv, withoutEnv);
    assert.ok(!withoutEnv.includes('<environment_context>'));

    const envXml = formatEnvironmentContext({ cwd: '/work', shell: 'pwsh', sandboxMode: 'read-only' });
    const withXmlString = assembleSystemPrompt({ ...baseOptions, environmentContext: envXml });
    const withEnvObj = assembleSystemPrompt({
      ...baseOptions,
      environmentContext: { cwd: '/work', shell: 'pwsh', sandboxMode: 'read-only' }
    });
    assert.equal(withXmlString, withEnvObj);
    assert.ok(withXmlString.includes(envXml));
    assert.ok(withXmlString.indexOf(envXml) < withXmlString.indexOf('## Active Tools'));
  });
});
