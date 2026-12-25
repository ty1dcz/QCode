import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApplyPatchTool } from '../src/tools/apply-patch.js';
import {
  createCodingPack,
  DEFAULT_IGNORED_DIRS,
  findRipgrepBinary,
  resetRipgrepCache
} from '../src/tools/pack-coding.js';
import { createFilesPack } from '../src/tools/pack-files.js';

async function withTempDir(fn, prefix = 'apply-patch-test-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

describe('apply_patch tool', () => {
  it('is registered in createCodingPack()', () => {
    const pack = createCodingPack({ workspaceRoot: tmpdir() });
    const tool = pack.find((t) => t.name === 'apply_patch');
    assert.ok(tool, 'Expected apply_patch to be registered in createCodingPack()');
    assert.equal(typeof tool.execute, 'function');
  });

  it('applies Codex-style multi-file atomic patch (Add + Update + Delete)', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      await writeFile(path.join(dir, 'update.js'), 'const a = 1;\nconst b = 2;\nexport { a, b };\n', 'utf8');
      await writeFile(path.join(dir, 'obsolete.txt'), 'old line 1\nold line 2\n', 'utf8');

      const patch = [
        '*** Begin Patch',
        '*** Add File: nested/created.js',
        '+export function greet(name) {',
        '+  return `hello ${name}`;',
        '+}',
        '*** Update File: update.js',
        '@@',
        ' const a = 1;',
        '-const b = 2;',
        '+const b = 42;',
        '+const c = 3;',
        ' export { a, b };',
        '*** Delete File: obsolete.txt',
        '*** End Patch'
      ].join('\n');

      const res = await tool.execute({ patch });
      assert.equal(res.isError, false, res.content);

      // Verify disk state.
      assert.equal(
        await readFile(path.join(dir, 'nested/created.js'), 'utf8'),
        'export function greet(name) {\n  return `hello ${name}`;\n}\n'
      );
      assert.equal(
        await readFile(path.join(dir, 'update.js'), 'utf8'),
        'const a = 1;\nconst b = 42;\nconst c = 3;\nexport { a, b };\n'
      );
      assert.equal(existsSync(path.join(dir, 'obsolete.txt')), false);

      // Verify summary & details shape.
      assert.equal(res.details.files.length, 3);
      assert.deepEqual(
        res.details.files.map((f) => ({ path: f.path, action: f.action })),
        [
          { path: 'nested/created.js', action: 'add' },
          { path: 'update.js', action: 'update' },
          { path: 'obsolete.txt', action: 'delete' }
        ]
      );
      assert.equal(res.details.files[0].additions, 3);
      assert.equal(res.details.files[0].deletions, 0);
      assert.equal(res.details.files[1].additions, 2);
      assert.equal(res.details.files[1].deletions, 1);
      assert.equal(res.details.files[2].additions, 0);
      assert.equal(res.details.files[2].deletions, 2);
      assert.match(res.details.diff, /\+\+\+ b\/nested\/created\.js/);
      assert.match(res.details.diff, /-const b = 2;/);
      assert.match(res.details.diff, /\+const b = 42;/);
      assert.match(res.details.diff, /--- a\/obsolete\.txt/);
    });
  });

  it('supports structured files / hunks mode (add, update, delete, omitted action, sub-line edit)', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      await writeFile(path.join(dir, 'cfg.js'), 'export const port = 3000;\nexport const host = "localhost";\n', 'utf8');
      await writeFile(path.join(dir, 'drop.txt'), 'bye\n', 'utf8');

      const res = await tool.execute({
        files: [
          { path: 'added.txt', content: 'brand new\n' },
          {
            path: 'cfg.js',
            action: 'update',
            hunks: [
              { oldText: 'port = 3000', newText: 'port = 8080' },
              { oldText: '"localhost"', newText: '"127.0.0.1"' }
            ]
          },
          { path: 'drop.txt', action: 'delete' }
        ]
      });

      assert.equal(res.isError, false, res.content);
      assert.equal(await readFile(path.join(dir, 'added.txt'), 'utf8'), 'brand new\n');
      assert.equal(
        await readFile(path.join(dir, 'cfg.js'), 'utf8'),
        'export const port = 8080;\nexport const host = "127.0.0.1";\n'
      );
      assert.equal(existsSync(path.join(dir, 'drop.txt')), false);
      assert.equal(res.details.files.length, 3);
    });
  });

  it('preserves CRLF line endings when updating CRLF files with LF patch', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const file = path.join(dir, 'win.txt');
      await writeFile(file, 'line1\r\nline2\r\nline3\r\n', 'utf8');

      const res = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: win.txt',
          '@@',
          ' line1',
          '-line2',
          '+line2-updated',
          ' line3',
          '*** End Patch'
        ].join('\n')
      });

      assert.equal(res.isError, false, res.content);
      assert.equal(await readFile(file, 'utf8'), 'line1\r\nline2-updated\r\nline3\r\n');
    });
  });

  it('matches with trailing-whitespace tolerance and preserves original context trailing whitespace', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const file = path.join(dir, 'ws.js');
      await writeFile(file, 'const a = 1;   \nconst b = 2;\t \nconst c = 3;\n', 'utf8');

      const res = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: ws.js',
          '@@',
          ' const a = 1;',
          '-const b = 2;',
          '+const b = 200;',
          ' const c = 3;',
          '*** End Patch'
        ].join('\n')
      });

      assert.equal(res.isError, false, res.content);
      assert.equal(await readFile(file, 'utf8'), 'const a = 1;   \nconst b = 200;\nconst c = 3;\n');
    });
  });

  it('matches with common-indentation-shift tolerance and re-applies target indentation delta', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const file = path.join(dir, 'nested.js');
      const original = [
        'function outer() {',
        '  if (ready) {',
        '      const x = 1;',
        '      if (x > 0) {',
        '        return x;',
        '      }',
        '  }',
        '}',
        ''
      ].join('\n');
      await writeFile(file, original, 'utf8');

      // Patch written at 0-space base indent instead of 6-space base indent.
      const res = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: nested.js',
          '@@',
          ' const x = 1;',
          ' if (x > 0) {',
          '-  return x;',
          '+  const doubled = x * 2;',
          '+  return doubled;',
          ' }',
          '*** End Patch'
        ].join('\n')
      });

      assert.equal(res.isError, false, res.content);
      const expected = [
        'function outer() {',
        '  if (ready) {',
        '      const x = 1;',
        '      if (x > 0) {',
        '        const doubled = x * 2;',
        '        return doubled;',
        '      }',
        '  }',
        '}',
        ''
      ].join('\n');
      assert.equal(await readFile(file, 'utf8'), expected);
    });
  });

  it('rejects ambiguous matches with line-level context and writes zero files', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const file = path.join(dir, 'dup.js');
      const initial = 'alpha();\nrepeat();\nend();\n\nbeta();\nrepeat();\nend();\n';
      await writeFile(file, initial, 'utf8');

      const res = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: dup.js',
          '@@',
          '-repeat();',
          '+changed();',
          ' end();',
          '*** End Patch'
        ].join('\n')
      });

      assert.equal(res.isError, true);
      assert.match(res.content, /ambiguous/i);
      assert.match(res.content, /lines 2-3/);
      assert.match(res.content, /lines 6-7/);
      assert.equal(await readFile(file, 'utf8'), initial);

      // Structured mode ambiguity also reports line numbers.
      const structRes = await tool.execute({
        files: [
          { path: 'dup.js', action: 'update', hunks: [{ oldText: 'repeat();', newText: 'changed();' }] }
        ]
      });
      assert.equal(structRes.isError, true);
      assert.match(structRes.content, /ambiguous/i);
      assert.match(structRes.content, /line 2/);
      assert.match(structRes.content, /line 6/);
      assert.equal(await readFile(file, 'utf8'), initial);
    });
  });

  it('is strictly atomic: when file 2 fails, file 1 is untouched and no files are added/deleted', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const file1 = path.join(dir, 'one.txt');
      const file2 = path.join(dir, 'two.txt');
      await writeFile(file1, 'one = 1\n', 'utf8');
      await writeFile(file2, 'two = 2\n', 'utf8');

      const res = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Add File: should-not-exist.txt',
          '+hello',
          '*** Update File: one.txt',
          '@@',
          '-one = 1',
          '+one = 999',
          '*** Update File: two.txt',
          '@@',
          '-does_not_exist = 0',
          '+nope = 0',
          '*** End Patch'
        ].join('\n')
      });

      assert.equal(res.isError, true);
      assert.match(res.content, /two\.txt/);
      assert.match(res.content, /No files were modified/i);
      assert.equal(await readFile(file1, 'utf8'), 'one = 1\n');
      assert.equal(await readFile(file2, 'utf8'), 'two = 2\n');
      assert.equal(existsSync(path.join(dir, 'should-not-exist.txt')), false);
    });
  });

  it('blocks path traversal, null bytes, protected dirs (.git, .agent-data, .agent-uploads), and escaping symlinks', async () => {
    await withTempDir(async (dir) => {
      await withTempDir(async (outsideDir) => {
        const tool = createApplyPatchTool({ workspaceRoot: dir });
        const safeFile = path.join(dir, 'safe.txt');
        await writeFile(safeFile, 'keep me\n', 'utf8');
        await mkdir(path.join(dir, '.git'), { recursive: true });
        await writeFile(path.join(dir, '.git', 'config'), '[core]\n', 'utf8');
        await mkdir(path.join(dir, '.agent-data'), { recursive: true });
        await writeFile(path.join(dir, '.agent-data', 'state.db'), 'db\n', 'utf8');
        await mkdir(path.join(dir, '.agent-uploads'), { recursive: true });
        await writeFile(path.join(dir, '.agent-uploads', 'u.txt'), 'up\n', 'utf8');
        await writeFile(path.join(outsideDir, 'secret.txt'), 'secret\n', 'utf8');

        const cases = [
          { label: 'traversal', path: '../escape.txt' },
          { label: 'absolute outside', path: path.join(outsideDir, 'secret.txt') },
          { label: 'null byte', path: 'safe\0.txt' },
          { label: '.git dir', path: '.git/config' },
          { label: '.GIT case-insensitive', path: '.GIT/config' },
          { label: '.agent-data dir', path: '.agent-data/state.db' },
          { label: '.agent-uploads dir', path: '.agent-uploads/u.txt' }
        ];

        for (const c of cases) {
          const res = await tool.execute({
            files: [
              { path: 'safe.txt', action: 'update', hunks: [{ oldText: 'keep me', newText: 'mutated' }] },
              { path: c.path, action: 'add', content: 'pwned' }
            ]
          });
          assert.equal(res.isError, true, `Expected ${c.label} to be blocked`);
          assert.equal(await readFile(safeFile, 'utf8'), 'keep me\n', `${c.label} must not mutate safe.txt`);
        }

        // Symlink escape test (best-effort if OS allows symlink creation without admin).
        const linkPath = path.join(dir, 'link-outside.txt');
        let createdLink = false;
        try {
          await symlink(path.join(outsideDir, 'secret.txt'), linkPath, 'file');
          createdLink = true;
        } catch {
          // Windows without Developer Mode may disallow creating symlinks.
        }
        if (createdLink) {
          const symRes = await tool.execute({
            files: [{ path: 'link-outside.txt', action: 'update', hunks: [{ oldText: 'secret', newText: 'hacked' }] }]
          });
          assert.equal(symRes.isError, true);
          assert.equal(await readFile(path.join(outsideDir, 'secret.txt'), 'utf8'), 'secret\n');
        }
      }, 'apply-patch-outside-');
    });
  });

  it('rejects malformed input, overlapping hunks, and duplicate file operations', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const file = path.join(dir, 'a.txt');
      await writeFile(file, 'line1\nline2\nline3\n', 'utf8');

      // Neither patch nor files.
      assert.equal((await tool.execute({})).isError, true);
      // Both patch and files.
      assert.equal((await tool.execute({ patch: '*** Begin Patch\n*** End Patch', files: [] })).isError, true);
      // Overlapping hunks.
      const overlap = await tool.execute({
        files: [{
          path: 'a.txt',
          action: 'update',
          hunks: [
            { oldText: 'line1\nline2', newText: 'A\nB' },
            { oldText: 'line2\nline3', newText: 'B\nC' }
          ]
        }]
      });
      assert.equal(overlap.isError, true);
      assert.match(overlap.content, /overlapping/i);
      assert.equal(await readFile(file, 'utf8'), 'line1\nline2\nline3\n');

      // Duplicate ops on same file.
      const dup = await tool.execute({
        files: [
          { path: 'a.txt', action: 'update', hunks: [{ oldText: 'line1', newText: 'L1' }] },
          { path: 'a.txt', action: 'delete' }
        ]
      });
      assert.equal(dup.isError, true);
      assert.match(dup.content, /duplicate/i);
      assert.equal(await readFile(file, 'utf8'), 'line1\nline2\nline3\n');
    });
  });
});

describe('search_files ignore dirs, .gitignore fallback, and ripgrep cache', () => {
  it('DEFAULT_IGNORED_DIRS includes required heavy build/cache/internal directories', () => {
    const required = [
      '.git', 'node_modules', '.agent-data', '.agent-uploads',
      'target', 'dist', 'build', 'out', '.next', 'coverage',
      '__pycache__', '.venv', '.gradle', '.idea', '.mvn'
    ];
    for (const dirName of required) {
      assert.ok(DEFAULT_IGNORED_DIRS.has(dirName), `Missing ignored dir: ${dirName}`);
    }
  });

  it('findRipgrepBinary() and resetRipgrepCache() execute cleanly', () => {
    resetRipgrepCache();
    const first = findRipgrepBinary();
    assert.ok(first === null || typeof first === 'string');
    const second = findRipgrepBinary();
    assert.equal(second, first);
    resetRipgrepCache();
  });

  it('search_files skips target/, node_modules/, dist/, .gradle/, and .gitignore entries', async () => {
    await withTempDir(async (dir) => {
      await writeFile(
        path.join(dir, '.gitignore'),
        [
          '# comment line',
          '',
          '*.log',
          'ignored-dir/',
          'secret.env',
          '/root-only.txt',
          '!keep.log'
        ].join('\n'),
        'utf8'
      );

      // Visible files.
      await mkdir(path.join(dir, 'src'), { recursive: true });
      await writeFile(path.join(dir, 'src', 'App.java'), 'class App { String k = "NEEDLE_TOKEN"; }\n', 'utf8');
      await mkdir(path.join(dir, 'sub'), { recursive: true });
      await writeFile(path.join(dir, 'sub', 'root-only.txt'), 'NEEDLE_TOKEN in sub is allowed\n', 'utf8');

      // Ignored via DEFAULT_IGNORED_DIRS.
      for (const heavyDir of ['target', 'node_modules', 'dist', '.gradle', '__pycache__', '.idea']) {
        await mkdir(path.join(dir, heavyDir), { recursive: true });
        await writeFile(path.join(dir, heavyDir, 'hit.txt'), 'NEEDLE_TOKEN should be skipped\n', 'utf8');
      }

      // Ignored via .gitignore.
      await writeFile(path.join(dir, 'debug.log'), 'NEEDLE_TOKEN in log\n', 'utf8');
      await writeFile(path.join(dir, 'secret.env'), 'NEEDLE_TOKEN in env\n', 'utf8');
      await writeFile(path.join(dir, 'root-only.txt'), 'NEEDLE_TOKEN in root\n', 'utf8');
      await mkdir(path.join(dir, 'ignored-dir'), { recursive: true });
      await writeFile(path.join(dir, 'ignored-dir', 'inside.txt'), 'NEEDLE_TOKEN in ignored-dir\n', 'utf8');

      const filesTools = createFilesPack({ workspaceRoot: dir, includeLegacyAliases: false });
      const searchTool = filesTools.find((t) => t.name === 'search_files');
      assert.ok(searchTool);

      const queryRes = await searchTool.execute({ directory: '.', query: 'NEEDLE_TOKEN' });
      const queryNames = queryRes.results.map((r) => r.path.replace(/\\/g, '/')).sort();
      assert.deepEqual(queryNames, ['src/App.java', 'sub/root-only.txt']);

      const fileNameRes = await searchTool.execute({ directory: '.', fileName: 'hit.txt' });
      assert.equal(fileNameRes.results.length, 0);

      const logRes = await searchTool.execute({ directory: '.', fileName: '.log' });
      assert.equal(logRes.results.length, 0);

      const envRes = await searchTool.execute({ directory: '.', fileName: 'secret.env' });
      assert.equal(envRes.results.length, 0);

      // glob also skips heavy build dirs by default.
      const globTool = createCodingPack({ workspaceRoot: dir }).find((t) => t.name === 'glob');
      const globRes = await globTool.execute({ pattern: '**/hit.txt' });
      assert.equal(globRes.isError, false);
      assert.equal(globRes.details.count, 0);
    });
  });
});
