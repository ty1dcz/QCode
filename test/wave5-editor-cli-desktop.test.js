import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { readWorkspaceFile, writeWorkspaceFile } from '../src/runtime/workbench-api.js';
import { createAppServer } from '../src/server.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createMockModel } from './mock-model.js';
import { parseArgs } from '../src/cli.js';

const tempDirs = [];

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'q-wave5-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Wave 5: Editable workspace file preview, CLI parity & Electron syntax validation', () => {
  it('saves workspace file edits with mtime conflict detection (409) and path traversal protection (403)', async () => {
    const dir = await makeTempDir();
    await fs.writeFile(path.join(dir, 'sample.txt'), 'line1\nline2\n', 'utf8');

    const initial = await readWorkspaceFile(dir, 'sample.txt');
    assert.ok(Number.isFinite(initial.mtimeMs));

    const updated = await writeWorkspaceFile(dir, 'sample.txt', 'line1\nupdated!\n', {
      expectedMtimeMs: initial.mtimeMs
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.content, 'line1\nupdated!\n');

    // Stale expectedMtimeMs must throw 409 FILE_CONFLICT
    await assert.rejects(
      () => writeWorkspaceFile(dir, 'sample.txt', 'overwrite', { expectedMtimeMs: initial.mtimeMs - 5000 }),
      (err) => err?.statusCode === 409 && err?.code === 'FILE_CONFLICT'
    );

    // Path traversal must throw 403
    await assert.rejects(
      () => writeWorkspaceFile(dir, '../escape.txt', 'nope'),
      (err) => err?.statusCode === 403
    );

    // Also test HTTP POST /api/workspace/file
    const runtime = createAgentRuntime({
      config: {
        workspaceRoot: dir,
        sessionDir: path.join(dir, '.agent-sessions'),
        sessionStore: 'sqlite',
        dbPath: path.join(dir, '.agent-data', 'q.db'),
        enabledToolPacks: 'files',
        openaiApiKey: 'test-key'
      },
      model: createMockModel([{ content: 'ok' }]),
      autoTitleEnabled: false
    });
    const app = createAppServer({ runtime });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();
    try {
      const saveRes = await fetch(`http://127.0.0.1:${port}/api/workspace/file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'nested/new.js', content: 'export const x = 42;\n' })
      });
      assert.equal(saveRes.status, 200);
      const savedData = await saveRes.json();
      assert.equal(savedData.path, 'nested/new.js');
      const disk = await fs.readFile(path.join(dir, 'nested/new.js'), 'utf8');
      assert.equal(disk, 'export const x = 42;\n');
    } finally {
      await app.close();
    }
  });

  it('parses expanded CLI flags (--mode, --model, --protocol, --packs) and validates desktop/*.cjs syntax', () => {
    const parsed = parseArgs([
      '--session', 's1',
      '--packs', 'files,coding,intel,cs-demo',
      '--mode', 'auto',
      '--model', 'claude-sonnet-4',
      '--protocol', 'anthropic_messages',
      '-p', 'hello'
    ]);
    assert.equal(parsed.sessionId, 's1');
    assert.equal(parsed.packs, 'files,coding,intel,cs-demo');
    assert.equal(parsed.mode, 'auto');
    assert.equal(parsed.model, 'claude-sonnet-4');
    assert.equal(parsed.protocol, 'anthropic_messages');
    assert.equal(parsed.printPrompt, 'hello');

    // Verify desktop main/preload syntax check cleanly
    execFileSync(process.execPath, ['--check', path.resolve('desktop/main.cjs')]);
    execFileSync(process.execPath, ['--check', path.resolve('desktop/preload.cjs')]);
  });
});
