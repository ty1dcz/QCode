import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CORE_MAX_READ_BYTES,
  CORE_MAX_WRITE_BYTES,
  createCoreTools
} from '../src/tools/core.js';
import { createFilesPack } from '../src/tools/pack-files.js';
import { createDataPack } from '../src/tools/pack-data.js';
import { AVAILABLE_PACKS, createTools } from '../src/tools/index.js';
import { ExtensionHost, ToolRegistry } from '../src/runtime/extensions.js';

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'agent-tools-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeRegistry(tools) {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  return registry;
}

describe('core tools', () => {
  it('read supports offset, limit, 400-line default / 2000-line max / 24KB truncation with continuation hint, and missing file error', async () => {
    await withTempDir(async (dir) => {
      const registry = makeRegistry(createCoreTools({ workspaceRoot: dir }));

      // 2050-line file to verify default 400-line truncation + explicit 2000-line cap + continuation hint.
      const manyLines = Array.from({ length: 2050 }, (_, i) => `line-${i + 1}`).join('\n');
      await writeFile(path.join(dir, 'many.txt'), manyLines, 'utf8');

      const sliced = await registry.execute('read', { path: 'many.txt', offset: 10, limit: 3 });
      assert.equal(sliced.isError, false);
      assert.ok(sliced.content.startsWith('line-10\nline-11\nline-12'));
      assert.match(sliced.content, /Showing lines 10-12 of 2050\. Use offset=13 to continue\./);

      const lineTrunc = await registry.execute('read', { path: 'many.txt' });
      assert.equal(lineTrunc.isError, false);
      assert.equal(lineTrunc.details.linesShown, 400);
      assert.equal(lineTrunc.details.truncated, true);
      assert.match(lineTrunc.content, /Showing lines 1-400 of 2050\. Use offset=401 to continue\./);

      const explicitMax = await registry.execute('read', { path: 'many.txt', limit: 2500 });
      assert.equal(explicitMax.isError, false);
      assert.equal(explicitMax.details.linesShown, 2000);
      assert.equal(explicitMax.details.truncated, true);
      assert.match(explicitMax.content, /Showing lines 1-2000 of 2050\. Use offset=2001 to continue\./);

      // >24 KB file with fewer than 400 lines to verify byte-cap truncation.
      const bigLine = 'X'.repeat(1024);
      const bigContent = Array.from({ length: 65 }, () => bigLine).join('\n');
      await writeFile(path.join(dir, 'big.txt'), bigContent, 'utf8');

      const byteTrunc = await registry.execute('read', { path: 'big.txt' });
      assert.equal(byteTrunc.isError, false);
      assert.equal(byteTrunc.details.truncated, true);
      assert.ok(byteTrunc.details.bytes <= CORE_MAX_READ_BYTES);
      assert.match(byteTrunc.content, /Use offset=\d+ to continue\./);

      // Missing file returns clean isError: true.
      const missing = await registry.execute('read', { path: 'does-not-exist.txt' });
      assert.equal(missing.isError, true);
    });
  });

  it('write creates parent dirs, overwrites existing files, and enforces size cap', async () => {
    await withTempDir(async (dir) => {
      const registry = makeRegistry(createCoreTools({ workspaceRoot: dir }));

      const r1 = await registry.execute('write', {
        path: 'nested/sub/note.txt',
        content: 'hello\nworld'
      });
      assert.equal(r1.isError, false);
      assert.equal(await readFile(path.join(dir, 'nested/sub/note.txt'), 'utf8'), 'hello\nworld');

      const r2 = await registry.execute('write', {
        path: 'nested/sub/note.txt',
        content: 'overwritten'
      });
      assert.equal(r2.isError, false);
      assert.equal(await readFile(path.join(dir, 'nested/sub/note.txt'), 'utf8'), 'overwritten');

      const tooBig = await registry.execute('write', {
        path: 'huge.txt',
        content: 'A'.repeat(CORE_MAX_WRITE_BYTES + 10)
      });
      assert.equal(tooBig.isError, true);
    });
  });

  it('edit applies unique single and atomic multi-edits, rejecting zero, ambiguous, and overlapping edits with zero mutation', async () => {
    await withTempDir(async (dir) => {
      const registry = makeRegistry(createCoreTools({ workspaceRoot: dir }));
      const file = path.join(dir, 'sample.txt');
      const initial = 'alpha = 1\nbeta = 2\ndup = x\ndup = x\nomega = 9\n';
      await writeFile(file, initial, 'utf8');

      // Zero-match rejected.
      const zero = await registry.execute('edit', {
        path: 'sample.txt',
        oldText: 'missing = 0',
        newText: 'found = 0'
      });
      assert.equal(zero.isError, true);
      assert.equal(await readFile(file, 'utf8'), initial);

      // Ambiguous (>1 match) rejected.
      const ambig = await registry.execute('edit', {
        path: 'sample.txt',
        oldText: 'dup = x',
        newText: 'dup = y'
      });
      assert.equal(ambig.isError, true);
      assert.equal(await readFile(file, 'utf8'), initial);

      // Overlapping edits rejected with NO partial mutation.
      const overlap = await registry.execute('edit', {
        path: 'sample.txt',
        edits: [
          { oldText: 'alpha = 1', newText: 'ALPHA = 1' },
          { oldText: 'alpha = 1\nbeta = 2', newText: 'BOTH = 12' }
        ]
      });
      assert.equal(overlap.isError, true);
      assert.match(overlap.content, /overlapping/i);
      assert.equal(await readFile(file, 'utf8'), initial);

      // Multi-edit where second fails leaves file completely untouched.
      const partialFail = await registry.execute('edit', {
        path: 'sample.txt',
        edits: [
          { oldText: 'alpha = 1', newText: 'ALPHA = 1' },
          { oldText: 'does_not_exist', newText: 'BOOM' }
        ]
      });
      assert.equal(partialFail.isError, true);
      assert.equal(await readFile(file, 'utf8'), initial);

      // Single unique match succeeds.
      const single = await registry.execute('edit', {
        path: 'sample.txt',
        oldText: 'omega = 9',
        newText: 'omega = 99'
      });
      assert.equal(single.isError, false);
      assert.ok((await readFile(file, 'utf8')).includes('omega = 99'));

      // Atomic multi-edits succeeds.
      const multi = await registry.execute('edit', {
        path: 'sample.txt',
        edits: [
          { oldText: 'alpha = 1', newText: 'alpha = 10' },
          { oldText: 'beta = 2', newText: 'beta = 20' }
        ]
      });
      assert.equal(multi.isError, false);
      const finalText = await readFile(file, 'utf8');
      assert.ok(finalText.includes('alpha = 10'));
      assert.ok(finalText.includes('beta = 20'));
      assert.ok(finalText.includes('omega = 99'));
    });
  });

  it('run_command captures stdout, stderr, exit code, calls onUpdate, and aborts cleanly via AbortSignal', async () => {
    await withTempDir(async (dir) => {
      const registry = makeRegistry(createCoreTools({ workspaceRoot: dir }));
      const updates = [];

      const okCmd = process.platform === 'win32'
        ? "Write-Output 'out-line'; [Console]::Error.WriteLine('err-line')"
        : "echo out-line; echo err-line >&2";

      const res = await registry.execute(
        'run_command',
        { command: okCmd, timeoutMs: 10_000 },
        { onUpdate: (u) => updates.push(u) }
      );
      assert.equal(res.isError, false);
      assert.equal(res.details.exitCode, 0);
      assert.match(res.details.stdout, /out-line/);
      assert.match(res.details.stderr, /err-line/);
      assert.ok(updates.length >= 1, 'expected onUpdate to be invoked');

      // Non-zero exit code.
      const failCmd = process.platform === 'win32' ? 'exit 7' : 'exit 7';
      const failed = await registry.execute('run_command', { command: failCmd, timeoutMs: 10_000 });
      assert.equal(failed.isError, true);
      assert.equal(failed.details.exitCode, 7);

      // AbortSignal terminates long-running command cleanly.
      const longCmd = process.platform === 'win32'
        ? 'Start-Sleep -Seconds 30'
        : 'sleep 30';
      const controller = new AbortController();
      const startedAt = Date.now();
      const abortTimer = setTimeout(() => controller.abort(), 300);
      try {
        const aborted = await registry.execute(
          'run_command',
          { command: longCmd, timeoutMs: 20_000 },
          { signal: controller.signal }
        );
        assert.equal(aborted.isError, true);
        assert.equal(aborted.details.aborted, true);
        assert.ok(Date.now() - startedAt < 10_000, 'command should terminate well before timeout');
      } finally {
        clearTimeout(abortTimer);
      }
    });
  });

  it('run_command preserves CJK UTF-8 stdout/stderr and leading comments on Windows', { skip: process.platform !== 'win32' }, async () => {
    await withTempDir(async (dir) => {
      const coreTools = createCoreTools({ workspaceRoot: dir });
      const runCmdTool = coreTools.find((t) => t.name === 'run_command');
      assert.match(runCmdTool.description, /npm\.cmd/);
      const registry = makeRegistry(coreTools);

      const res = await registry.execute(
        'run_command',
        { command: "# leading comment\nWrite-Output '中文输出正常'; Write-Error '中文报错正常'", timeoutMs: 10_000 }
      );
      assert.match(res.details.stdout, /中文输出正常/);
      assert.match(res.details.stderr, /中文报错正常/);
      assert.equal(res.details.stdout.includes('\uFFFD'), false);
      assert.equal(res.details.stderr.includes('\uFFFD'), false);
    });
  });
});

describe('pack-files', () => {
  it('supports list_files, search_files, append_text_file, get_file_info, and legacy aliases', async () => {
    await withTempDir(async (dir) => {
      const coreTools = createCoreTools({ workspaceRoot: dir });
      const filesTools = createFilesPack({
        workspaceRoot: dir,
        includeLegacyAliases: true,
        coreRead: coreTools.find((t) => t.name === 'read'),
        coreWrite: coreTools.find((t) => t.name === 'write')
      });
      const registry = makeRegistry([...coreTools, ...filesTools]);

      // Legacy alias write_text_file + read_text_file.
      const w = await registry.execute('write_text_file', {
        filePath: 'sub/hello.md',
        content: 'First line needle here.'
      });
      assert.equal(w.isError, false);

      const app = await registry.execute('append_text_file', {
        filePath: 'sub/hello.md',
        content: '\nSecond line.'
      });
      assert.equal(app.isError, false);

      const r = await registry.execute('read_text_file', { filePath: 'sub/hello.md' });
      assert.equal(r.isError, false);
      assert.equal(r.content, 'First line needle here.\nSecond line.');

      const listed = await registry.execute('list_files', { directory: '.' });
      assert.equal(listed.isError, false);
      assert.deepEqual(listed.details.entries, [{ name: 'sub', type: 'directory' }]);

      const searched = await registry.execute('search_files', { directory: '.', query: 'needle' });
      assert.equal(searched.isError, false);
      assert.equal(searched.details.results.length, 1);
      assert.equal(searched.details.results[0].name, 'hello.md');

      const info = await registry.execute('get_file_info', { filePath: 'sub/hello.md' });
      assert.equal(info.isError, false);
      assert.equal(info.details.type, 'file');
      assert.ok(info.details.size > 0);
      assert.ok(info.details.modifiedAtUtc);
    });
  });
});

describe('pack-data', () => {
  it('supports get_current_time, calculator, json, csv, and read-only sqlite_query', async () => {
    await withTempDir(async (dir) => {
      const registry = makeRegistry(createDataPack({ workspaceRoot: dir }));

      const now = await registry.execute('get_current_time', { timeZone: 'UTC' });
      assert.equal(now.isError, false);
      assert.equal(now.details.timeZone, 'UTC');
      assert.match(now.details.iso, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

      const calc = await registry.execute('calculator', { expression: '(12 + 8) * 3 / 2' });
      assert.equal(calc.isError, false);
      assert.equal(calc.details.result, 30);

      const badCalc = await registry.execute('calculator', { expression: 'process.exit(1)' });
      assert.equal(badCalc.isError, true);

      const wj = await registry.execute('write_json_file', {
        filePath: 'data/config.json',
        data: { name: 'pi', version: 3 }
      });
      assert.equal(wj.isError, false);

      const rj = await registry.execute('read_json_file', { filePath: 'data/config.json' });
      assert.equal(rj.isError, false);
      assert.deepEqual(rj.details.data, { name: 'pi', version: 3 });

      await writeFile(
        path.join(dir, 'data/items.csv'),
        'id,name,note\n1,Widget,"has, comma"\n2,Gadget,"line1\nline2"\n',
        'utf8'
      );
      const csv = await registry.execute('read_csv_file', { filePath: 'data/items.csv' });
      assert.equal(csv.isError, false);
      assert.equal(csv.details.rowCount, 2);
      assert.equal(csv.details.rows[0].note, 'has, comma');
      assert.equal(csv.details.rows[1].note, 'line1\nline2');

      // Seed a real SQLite DB in temp dir.
      const dbPath = path.join(dir, 'data/test.db');
      const db = new DatabaseSync(dbPath);
      try {
        db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);');
        db.exec("INSERT INTO items (label) VALUES ('alpha'), ('beta');");
      } finally {
        db.close();
      }

      const sel = await registry.execute('sqlite_query', {
        databasePath: 'data/test.db',
        sql: 'SELECT id, label FROM items ORDER BY id'
      });
      assert.equal(sel.isError, false);
      assert.equal(sel.details.rows.length, 2);
      assert.equal(sel.details.rows[0].label, 'alpha');

      // Write queries and stacked statements MUST be blocked!
      const ins = await registry.execute('sqlite_query', {
        databasePath: 'data/test.db',
        sql: "INSERT INTO items (label) VALUES ('evil')"
      });
      assert.equal(ins.isError, true);

      const del = await registry.execute('sqlite_query', {
        databasePath: 'data/test.db',
        sql: 'SELECT 1; DROP TABLE items;'
      });
      assert.equal(del.isError, true);

      const delDirect = await registry.execute('sqlite_query', {
        databasePath: 'data/test.db',
        sql: 'DELETE FROM items'
      });
      assert.equal(delDirect.isError, true);
    });
  });
});

describe('createTools & ExtensionHost', () => {
  it('filters packs via enabledPacks while keeping core 4 tools always registered', () => {
    assert.deepEqual(AVAILABLE_PACKS, ['files', 'web', 'data', 'cs-demo', 'coding', 'intel', 'cdp']);
    const allTools = createTools({ workspaceRoot: tmpdir(), enabledPacks: 'all' });
    assert.equal(allTools.tools.length, 61);
    assert.equal(allTools.registry.has('cs_demo_coach_report'), true);
    assert.equal(allTools.registry.has('cs_demo_montage'), true);
    assert.equal(allTools.registry.has('apply_patch'), true);
    assert.equal(allTools.registry.has('view_image'), true);
    assert.equal(allTools.registry.has('save_memory'), false);
    assert.equal(allTools.registry.has('search_memory'), false);
    assert.equal(allTools.registry.has('cs_demo_env'), true);

    const dataOnly = createTools({
      workspaceRoot: tmpdir(),
      enabledPacks: ['data'],
      includeLegacyAliases: false
    });
    assert.deepEqual(dataOnly.enabledPacks, ['data']);
    assert.ok(dataOnly.registry.has('read'));
    assert.ok(dataOnly.registry.has('write'));
    assert.ok(dataOnly.registry.has('edit'));
    assert.ok(dataOnly.registry.has('run_command'));
    assert.ok(dataOnly.registry.has('calculator'));
    assert.equal(dataOnly.registry.has('list_files'), false);
    assert.equal(dataOnly.registry.has('web_search'), false);

    // Comma-separated string + custom extension.
    const seen = [];
    const customExt = (api) => {
      api.addPromptSection({ title: 'Custom', content: 'Always be concise.' });
      api.on('before_agent_start', (payload) => {
        seen.push(payload.stage);
        return { enriched: true };
      });
      api.registerTool({
        name: 'ping_tool',
        description: 'Returns pong',
        parameters: { type: 'object', properties: {} },
        execute: () => ({ content: 'pong', isError: false })
      });
    };

    const withExt = createTools({
      workspaceRoot: tmpdir(),
      enabledPacks: 'files',
      includeLegacyAliases: false,
      extensions: [customExt]
    });
    assert.deepEqual(withExt.enabledPacks, ['files']);
    assert.ok(withExt.registry.has('list_files'));
    assert.ok(withExt.registry.has('ping_tool'));
    assert.equal(withExt.registry.has('read_text_file'), false);
    assert.equal(withExt.registry.has('calculator'), false);
    assert.equal(withExt.host.getPromptSections().length, 1);
  });

  it('ExtensionHost executes lifecycle hooks sequentially and merges returned payloads', async () => {
    const host = new ExtensionHost({ cwd: '/work' });
    const order = [];
    host.on('tool_call', async (payload) => {
      order.push('h1');
      return { modified: true, trace: [...(payload.trace || []), 'h1'] };
    });
    host.on('tool_call', async (payload) => {
      order.push('h2');
      return { trace: [...(payload.trace || []), 'h2'] };
    });

    const out = await host.emitHook('tool_call', { toolName: 'read' });
    assert.deepEqual(order, ['h1', 'h2']);
    assert.equal(out.toolName, 'read');
    assert.equal(out.modified, true);
    assert.deepEqual(out.trace, ['h1', 'h2']);
  });
});
