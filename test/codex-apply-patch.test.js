import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApplyPatchTool, parseCodexPatch } from '../src/tools/apply-patch.js';

async function withTempDir(fn, prefix = 'codex-apply-patch-test-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

describe('parseCodexPatch', () => {
  it('parses Add, Update, Update + Move to, pure Move to, Delete, and End of File', () => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: src/new.js',
      '+export const created = true;',
      '*** Update File: src/plain.js',
      '@@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      '*** End of File',
      '*** Update File: src/old.js',
      '*** Move to: src/moved/renamed.js',
      '@@',
      '-export const v = 1;',
      '+export const v = 2;',
      '*** Update File: src/pure-old.txt',
      '*** Move to: archive/pure-new.txt',
      '*** Delete File: src/obsolete.js',
      '*** End Patch'
    ].join('\n');

    const parsed = parseCodexPatch(patch);
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.ops.length, 5);

    assert.deepEqual(parsed.ops[0], {
      action: 'add',
      path: 'src/new.js',
      content: 'export const created = true;\n'
    });

    assert.deepEqual(parsed.ops[1], {
      action: 'update',
      path: 'src/plain.js',
      hunks: [
        {
          endOfFile: true,
          hunkOps: [
            { type: 'context', text: 'const a = 1;' },
            { type: 'remove', text: 'const b = 2;' },
            { type: 'add', text: 'const b = 3;' }
          ]
        }
      ]
    });

    assert.deepEqual(parsed.ops[2], {
      action: 'update',
      path: 'src/old.js',
      moveTo: 'src/moved/renamed.js',
      hunks: [
        {
          hunkOps: [
            { type: 'remove', text: 'export const v = 1;' },
            { type: 'add', text: 'export const v = 2;' }
          ]
        }
      ]
    });

    assert.deepEqual(parsed.ops[3], {
      action: 'update',
      path: 'src/pure-old.txt',
      moveTo: 'archive/pure-new.txt',
      hunks: []
    });

    assert.deepEqual(parsed.ops[4], {
      action: 'delete',
      path: 'src/obsolete.js'
    });
  });

  it('rejects malformed Move to and bare End of File directives', () => {
    const missingMovePath = parseCodexPatch([
      '*** Begin Patch',
      '*** Update File: a.js',
      '*** Move to:   ',
      '*** End Patch'
    ].join('\n'));
    assert.match(missingMovePath.error, /Move to.*missing/i);

    const dupMove = parseCodexPatch([
      '*** Begin Patch',
      '*** Update File: a.js',
      '*** Move to: b.js',
      '*** Move to: c.js',
      '*** End Patch'
    ].join('\n'));
    assert.match(dupMove.error, /duplicate.*Move to/i);

    const lateMove = parseCodexPatch([
      '*** Begin Patch',
      '*** Update File: a.js',
      '@@',
      '-old',
      '+new',
      '*** Move to: b.js',
      '*** End Patch'
    ].join('\n'));
    assert.match(lateMove.error, /Move to.*immediately after/i);

    const bareEof = parseCodexPatch([
      '*** Begin Patch',
      '*** Update File: a.js',
      '*** End of File',
      '*** End Patch'
    ].join('\n'));
    assert.match(bareEof.error, /End of File.*follow hunk lines/i);
  });
});

describe('apply_patch Move to', () => {
  it('applies atomic Update + Move to across directories and preserves CRLF', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const oldPath = path.join(dir, 'src', 'legacy.js');
      await mkdir(path.dirname(oldPath), { recursive: true });
      await writeFile(oldPath, 'export const a = 1;\r\nexport const b = 2;\r\n', 'utf8');

      const res = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: src/legacy.js',
          '*** Move to: lib/nested/modern.js',
          '@@',
          ' export const a = 1;',
          '-export const b = 2;',
          '+export const b = 99;',
          '*** End Patch'
        ].join('\n')
      });

      assert.equal(res.isError, false, res.content);
      assert.equal(existsSync(oldPath), false);
      assert.equal(
        await readFile(path.join(dir, 'lib', 'nested', 'modern.js'), 'utf8'),
        'export const a = 1;\r\nexport const b = 99;\r\n'
      );
      assert.deepEqual(res.details.files, [
        {
          path: 'lib/nested/modern.js',
          action: 'update',
          additions: 1,
          deletions: 1,
          movedFrom: 'src/legacy.js',
          moveTo: 'lib/nested/modern.js'
        }
      ]);
      assert.match(res.content, /R src\/legacy\.js -> lib\/nested\/modern\.js/);
      assert.match(res.details.diff, /rename from src\/legacy\.js/);
      assert.match(res.details.diff, /rename to lib\/nested\/modern\.js/);
    });
  });

  it('supports pure rename without hunks and preserves exact bytes', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const oldPath = path.join(dir, 'notes.txt');
      const raw = 'first line\r\nsecond line';
      await writeFile(oldPath, raw, 'utf8');

      const res = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: notes.txt',
          '*** Move to: docs/2026/notes-renamed.txt',
          '*** End Patch'
        ].join('\n')
      });

      assert.equal(res.isError, false, res.content);
      assert.equal(existsSync(oldPath), false);
      assert.equal(await readFile(path.join(dir, 'docs', '2026', 'notes-renamed.txt'), 'utf8'), raw);
      assert.deepEqual(res.details.files, [
        {
          path: 'docs/2026/notes-renamed.txt',
          action: 'update',
          additions: 0,
          deletions: 0,
          movedFrom: 'notes.txt',
          moveTo: 'docs/2026/notes-renamed.txt'
        }
      ]);
      assert.match(res.details.diff, /similarity index 100%/);
      assert.match(res.details.diff, /rename from notes\.txt/);
      assert.match(res.details.diff, /rename to docs\/2026\/notes-renamed\.txt/);
    });
  });

  it('treats moving onto itself as a no-op (with or without hunks)', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const file = path.join(dir, 'same.js');
      await writeFile(file, 'export const n = 1;\n', 'utf8');

      const pureSelf = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: same.js',
          '*** Move to: ./same.js',
          '*** End Patch'
        ].join('\n')
      });
      assert.equal(pureSelf.isError, false, pureSelf.content);
      assert.equal(await readFile(file, 'utf8'), 'export const n = 1;\n');
      assert.equal(pureSelf.details.files[0].movedFrom, undefined);
      assert.equal(pureSelf.details.files[0].moveTo, undefined);

      const editSelf = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: same.js',
          '*** Move to: same.js',
          '@@',
          '-export const n = 1;',
          '+export const n = 2;',
          '*** End Patch'
        ].join('\n')
      });
      assert.equal(editSelf.isError, false, editSelf.content);
      assert.equal(await readFile(file, 'utf8'), 'export const n = 2;\n');
      assert.equal(editSelf.details.files[0].movedFrom, undefined);
    });
  });

  it('supports structured files[] moveTo (pure move and move+edit)', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      await writeFile(path.join(dir, 'a.js'), 'export const a = 1;\n', 'utf8');
      await writeFile(path.join(dir, 'b.js'), 'export const b = 2;\n', 'utf8');

      const res = await tool.execute({
        files: [
          { path: 'a.js', action: 'update', moveTo: 'moved/a.js' },
          {
            path: 'b.js',
            action: 'update',
            moveTo: 'moved/b.js',
            hunks: [{ oldText: 'b = 2', newText: 'b = 20' }]
          }
        ]
      });

      assert.equal(res.isError, false, res.content);
      assert.equal(existsSync(path.join(dir, 'a.js')), false);
      assert.equal(existsSync(path.join(dir, 'b.js')), false);
      assert.equal(await readFile(path.join(dir, 'moved/a.js'), 'utf8'), 'export const a = 1;\n');
      assert.equal(await readFile(path.join(dir, 'moved/b.js'), 'utf8'), 'export const b = 20;\n');
      assert.equal(res.details.files[0].movedFrom, 'a.js');
      assert.equal(res.details.files[0].moveTo, 'moved/a.js');
      assert.equal(res.details.files[1].movedFrom, 'b.js');
      assert.equal(res.details.files[1].moveTo, 'moved/b.js');
    });
  });

  it('rejects moveTo collisions, workspace escapes, protected dirs, and symlink escapes with zero mutation', async () => {
    await withTempDir(async (dir) => {
      await withTempDir(async (outsideDir) => {
        const tool = createApplyPatchTool({ workspaceRoot: dir });
        const keepPath = path.join(dir, 'keep.txt');
        const srcPath = path.join(dir, 'src.txt');
        const existingPath = path.join(dir, 'exists.txt');
        await writeFile(keepPath, 'keep\n', 'utf8');
        await writeFile(srcPath, 'source\n', 'utf8');
        await writeFile(existingPath, 'existing\n', 'utf8');
        await mkdir(path.join(dir, '.git'), { recursive: true });
        await mkdir(path.join(dir, '.agent-data'), { recursive: true });
        await mkdir(path.join(dir, '.agent-uploads'), { recursive: true });

        const invalidTargets = [
          { label: 'existing file', moveTo: 'exists.txt', pattern: /already exists/i },
          { label: 'traversal', moveTo: '../escape.txt', pattern: /escapes workspace/i },
          { label: 'absolute outside', moveTo: path.join(outsideDir, 'out.txt'), pattern: /escapes workspace/i },
          { label: '.git dir', moveTo: '.git/hook.txt', pattern: /protected directory/i },
          { label: '.GIT dir', moveTo: '.GIT/hook.txt', pattern: /protected directory/i },
          { label: '.agent-data dir', moveTo: '.agent-data/x.txt', pattern: /protected directory/i },
          { label: '.agent-uploads dir', moveTo: '.agent-uploads/x.txt', pattern: /protected directory/i }
        ];

        for (const c of invalidTargets) {
          const res = await tool.execute({
            patch: [
              '*** Begin Patch',
              '*** Update File: keep.txt',
              '@@',
              '-keep',
              '+changed',
              '*** Update File: src.txt',
              `*** Move to: ${c.moveTo}`,
              '@@',
              '-source',
              '+moved',
              '*** End Patch'
            ].join('\n')
          });
          assert.equal(res.isError, true, `Expected ${c.label} to fail`);
          assert.match(res.content, c.pattern);
          assert.equal(await readFile(keepPath, 'utf8'), 'keep\n', `${c.label} must not mutate keep.txt`);
          assert.equal(await readFile(srcPath, 'utf8'), 'source\n', `${c.label} must not mutate src.txt`);
          assert.equal(await readFile(existingPath, 'utf8'), 'existing\n', `${c.label} must not mutate exists.txt`);
        }

        // Cross-op collisions within the same patch.
        const collideWithAdd = await tool.execute({
          patch: [
            '*** Begin Patch',
            '*** Add File: target.txt',
            '+added',
            '*** Update File: src.txt',
            '*** Move to: target.txt',
            '*** End Patch'
          ].join('\n')
        });
        assert.equal(collideWithAdd.isError, true);
        assert.match(collideWithAdd.content, /collides/i);
        assert.equal(existsSync(path.join(dir, 'target.txt')), false);
        assert.equal(await readFile(srcPath, 'utf8'), 'source\n');

        const twoMovesSameDest = await tool.execute({
          patch: [
            '*** Begin Patch',
            '*** Update File: keep.txt',
            '*** Move to: shared.txt',
            '*** Update File: src.txt',
            '*** Move to: shared.txt',
            '*** End Patch'
          ].join('\n')
        });
        assert.equal(twoMovesSameDest.isError, true);
        assert.match(twoMovesSameDest.content, /collides/i);
        assert.equal(existsSync(path.join(dir, 'shared.txt')), false);
        assert.equal(await readFile(keepPath, 'utf8'), 'keep\n');
        assert.equal(await readFile(srcPath, 'utf8'), 'source\n');

        // Symlink ancestor escape check (best-effort if OS allows symlink creation).
        const linkDir = path.join(dir, 'link-dir');
        let createdLink = false;
        try {
          await symlink(outsideDir, linkDir, 'dir');
          createdLink = true;
        } catch {
          // Windows without Developer Mode may disallow creating symlinks.
        }
        if (createdLink) {
          const symRes = await tool.execute({
            patch: [
              '*** Begin Patch',
              '*** Update File: src.txt',
              '*** Move to: link-dir/escaped.txt',
              '*** End Patch'
            ].join('\n')
          });
          assert.equal(symRes.isError, true);
          assert.match(symRes.content, /escapes workspace/i);
          assert.equal(await readFile(srcPath, 'utf8'), 'source\n');
          assert.equal(existsSync(path.join(outsideDir, 'escaped.txt')), false);
        }
      }, 'codex-patch-outside-');
    });
  });

  it('rolls back all prior changes when commit fails during moveTo parent directory creation', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const onePath = path.join(dir, 'one.txt');
      const delPath = path.join(dir, 'drop.txt');
      const srcPath = path.join(dir, 'src.txt');
      const blockerPath = path.join(dir, 'blocker-file');
      await writeFile(onePath, 'original-one\n', 'utf8');
      await writeFile(delPath, 'original-drop\n', 'utf8');
      await writeFile(srcPath, 'original-src\n', 'utf8');
      await writeFile(blockerPath, 'i am a file, not a directory\n', 'utf8');

      const res = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Add File: fresh-dir/new.txt',
          '+temp',
          '*** Update File: one.txt',
          '@@',
          '-original-one',
          '+mutated-one',
          '*** Delete File: drop.txt',
          '*** Update File: src.txt',
          '*** Move to: blocker-file/cannot-create.txt',
          '@@',
          '-original-src',
          '+moved-src',
          '*** End Patch'
        ].join('\n')
      });

      assert.equal(res.isError, true);
      assert.equal(res.details.rolledBack, true);
      assert.match(res.content, /rolled back/i);
      assert.equal(existsSync(path.join(dir, 'fresh-dir', 'new.txt')), false);
      assert.equal(existsSync(path.join(dir, 'fresh-dir')), false);
      assert.equal(await readFile(onePath, 'utf8'), 'original-one\n');
      assert.equal(await readFile(delPath, 'utf8'), 'original-drop\n');
      assert.equal(await readFile(srcPath, 'utf8'), 'original-src\n');
    });
  });
});

describe('apply_patch End of File anchoring', () => {
  it('anchors match at EOF even when identical boilerplate exists earlier', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const file = path.join(dir, 'dup-eof.js');
      const initial = [
        'export function first() {',
        '  return null;',
        '}',
        '',
        'export function last() {',
        '  return null;',
        '}',
        ''
      ].join('\n');
      await writeFile(file, initial, 'utf8');

      const res = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: dup-eof.js',
          '@@',
          '-  return null;',
          '+  return 42;',
          ' }',
          '*** End of File',
          '*** End Patch'
        ].join('\n')
      });

      assert.equal(res.isError, false, res.content);
      assert.equal(
        await readFile(file, 'utf8'),
        [
          'export function first() {',
          '  return null;',
          '}',
          '',
          'export function last() {',
          '  return 42;',
          '}',
          ''
        ].join('\n')
      );
    });
  });

  it('anchors trailing-whitespace and indentation-shifted matches at EOF despite earlier duplicates', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const file = path.join(dir, 'indent-eof.js');
      const initial = [
        'function a() {',
        '    const x = 1;  ',
        '    return x;',
        '}',
        'function b() {',
        '    const x = 1;  ',
        '    return x;',
        '}',
        ''
      ].join('\n');
      await writeFile(file, initial, 'utf8');

      // Written without trailing whitespace at EOF and preceded by identical function.
      const res = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: indent-eof.js',
          '@@',
          ' const x = 1;',
          '-return x;',
          '+return x * 2;',
          '*** End of File',
          '*** End Patch'
        ].join('\n')
      });
      assert.equal(res.isError, true); // Because closing `}` is at EOF, not `return x;`

      // Match at EOF with trailing whitespace tolerance (preserves original `    const x = 1;  `).
      const res2 = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: indent-eof.js',
          '@@',
          '     const x = 1;',
          '-    return x;',
          '+    return x * 2;',
          ' }',
          '*** End of File',
          '*** End Patch'
        ].join('\n')
      });
      assert.equal(res2.isError, false, res2.content);
      assert.equal(
        await readFile(file, 'utf8'),
        [
          'function a() {',
          '    const x = 1;  ',
          '    return x;',
          '}',
          'function b() {',
          '    const x = 1;  ',
          '    return x * 2;',
          '}',
          ''
        ].join('\n')
      );

      // Common-indentation-shifted match anchored at EOF (0-space patch vs 6-space EOF block).
      const shiftFile = path.join(dir, 'shift-eof.js');
      await writeFile(
        shiftFile,
        [
          'function run(flag) {',
          '      if (flag) {',
          '        return 1;',
          '      }',
          '      if (flag) {',
          '        return 1;',
          '      }',
          ''
        ].join('\n'),
        'utf8'
      );
      const shiftRes = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: shift-eof.js',
          '@@',
          ' if (flag) {',
          '-  return 1;',
          '+  return 2;',
          ' }',
          '*** End of File',
          '*** End Patch'
        ].join('\n')
      });
      assert.equal(shiftRes.isError, false, shiftRes.content);
      assert.equal(
        await readFile(shiftFile, 'utf8'),
        [
          'function run(flag) {',
          '      if (flag) {',
          '        return 1;',
          '      }',
          '      if (flag) {',
          '        return 2;',
          '      }',
          ''
        ].join('\n')
      );
    });
  });

  it('supports pure append at EOF with and without trailing newline', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const noNl = path.join(dir, 'no-nl.txt');
      const withNl = path.join(dir, 'with-nl.txt');
      await writeFile(noNl, 'line1\nline2', 'utf8');
      await writeFile(withNl, 'line1\nline2\n', 'utf8');

      const res = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: no-nl.txt',
          '@@',
          '+line3',
          '*** End of File',
          '*** Update File: with-nl.txt',
          '@@',
          '+line3',
          '*** End of File',
          '*** End Patch'
        ].join('\n')
      });

      assert.equal(res.isError, false, res.content);
      assert.equal(await readFile(noNl, 'utf8'), 'line1\nline2\nline3');
      assert.equal(await readFile(withNl, 'utf8'), 'line1\nline2\nline3\n');
    });
  });
});

describe('apply_patch actionable nearest-match hints', () => {
  it('includes file path, hunk index, and compact nearest-line hint for partial overlap', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const file = path.join(dir, 'src', 'service.js');
      await mkdir(path.dirname(file), { recursive: true });
      const content = [
        'export const VERSION = 1;',
        '',
        'export function compute(items) {',
        '  let sum = 0;',
        '  for (const item of items) {',
        '    sum += item.price * item.qty;',
        '  }',
        '  return sum;',
        '}',
        ''
      ].join('\n');
      await writeFile(file, content, 'utf8');

      const res = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: src/service.js',
          '@@',
          ' export function compute(items) {',
          '   let sum = 0;',
          '   for (const item of items) {',
          '-    sum += item.cost;',
          '+    sum += item.total;',
          '   }',
          '*** End Patch'
        ].join('\n')
      });

      assert.equal(res.isError, true);
      assert.equal(res.details.failedPath, 'src/service.js');
      assert.equal(res.details.hunkIndex, 0);
      assert.match(res.content, /Hunk #1 in src\/service\.js/);
      assert.match(res.content, /Nearest match near line 3/);
      assert.match(res.content, /4\/5 non-blank lines matched/);
      assert.match(res.content, /^\s+3: export function compute\(items\) \{/m);
      assert.match(res.content, /\nNo files were modified\.$/);
      // Verify hint stays compact (<= 3 numbered lines).
      const hintLines = res.content.split('\n').filter((l) => /^\s+\d+: /.test(l));
      assert.ok(hintLines.length >= 1 && hintLines.length <= 3, `Expected 1-3 hint lines, got ${hintLines.length}`);
      assert.equal(await readFile(file, 'utf8'), content);
    });
  });

  it('falls back to token-overlap nearest-line hint when no trimmed line matches identically', async () => {
    await withTempDir(async (dir) => {
      const tool = createApplyPatchTool({ workspaceRoot: dir });
      const file = path.join(dir, 'config.js');
      await writeFile(file, 'export const host = "localhost";\nexport const serverPort = 3000;\nexport const debug = false;\n', 'utf8');

      const res = await tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: config.js',
          '@@',
          '-export const serverPort = 9999;',
          '+export const serverPort = 8080;',
          '*** End Patch'
        ].join('\n')
      });

      assert.equal(res.isError, true);
      assert.equal(res.details.failedPath, 'config.js');
      assert.equal(res.details.hunkIndex, 0);
      assert.match(res.content, /Hunk #1 in config\.js/);
      assert.match(res.content, /Nearest match near line 2:/);
      assert.match(res.content, /^\s+2: export const serverPort = 3000;/m);
    });
  });
});
