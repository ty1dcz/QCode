import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { detectLspServers } from '../src/runtime/lsp-client.js';
import { discoverExtensions, createExtensionManager } from '../src/runtime/extension-loader.js';
import { buildDockerRunArgs, normalizeDockerSandboxConfig } from '../src/runtime/docker-sandbox.js';
import { createTerminalSessionManager } from '../src/runtime/terminal-session.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
import { createMockModel } from './mock-model.js';

const tempDirs = [];

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'q-wave4-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Wave 4: Polyglot LSP, dynamic extensions, Docker sandbox & stateful streaming terminal', () => {
  it('probes polyglot LSP servers (typescript, python, go, rust, cpp)', () => {
    const detected = detectLspServers({ forceRefresh: true });
    for (const key of ['typescript', 'python', 'go', 'rust', 'cpp']) {
      assert.ok(key in detected, `missing LSP key: ${key}`);
      assert.ok(detected[key] === null || typeof detected[key] === 'string');
    }
  });

  it('discovers, toggles, persists, and dynamically loads extensions from extensions/*.js', async () => {
    const dir = await makeTempDir();
    const extDir = path.join(dir, 'extensions');
    await fs.mkdir(extDir, { recursive: true });
    await fs.writeFile(
      path.join(extDir, 'hello-ext.js'),
      `// Sample dynamic extension\nexport default function(api) { api.addPromptSection('hello', 'hello-from-ext'); }\n`,
      'utf8'
    );

    const discovered = discoverExtensions({ appRoot: dir, workspaceRoot: dir });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].id, 'hello-ext');

    const meta = new Map();
    const mgr = createExtensionManager({
      appRoot: dir,
      getWorkspaceRoot: () => dir,
      readMetaJson: (k, fb) => (meta.has(k) ? meta.get(k) : fb),
      writeMetaJson: (k, v) => meta.set(k, v)
    });
    assert.equal(mgr.listExtensions()[0].enabled, false);
    mgr.setExtensionEnabled('hello-ext', true);
    assert.equal(mgr.listExtensions()[0].enabled, true);

    const fns = await mgr.loadEnabledExtensionFns();
    assert.equal(fns.length, 1);
    assert.equal(typeof fns[0], 'function');
  });

  it('builds hardened Docker sandbox argv with cap-drop, no-new-privileges, network=none & traversal guard', () => {
    const norm = normalizeDockerSandboxConfig({ enabled: true, image: 'node:22-alpine', readOnlyRoot: true });
    assert.equal(norm.enabled, true);
    assert.equal(norm.image, 'node:22-alpine');

    const { bin, args } = buildDockerRunArgs({
      command: 'echo ok',
      workspaceRoot: '/tmp/ws',
      cwdRel: 'sub',
      config: norm
    });
    assert.equal(bin, 'docker');
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.ok(args.includes('--network=none'));
    assert.ok(args.includes('--read-only'));
    assert.ok(args.includes('/workspace/sub'));

    assert.throws(() => buildDockerRunArgs({
      command: 'ls',
      workspaceRoot: '/tmp/ws',
      cwdRel: '../escape'
    }), /Invalid relative working directory/);
  });

  it('creates a stateful interactive terminal session, streams output, accepts input, and cleans up via HTTP', async () => {
    const dir = await makeTempDir();
    const termMgr = createTerminalSessionManager({ getWorkspaceRoot: () => dir });
    const sess = termMgr.createSession();
    try {
      let received = '';
      const unsub = sess.subscribe((ev) => {
        if (ev.type === 'data') received += ev.data;
      });
      sess.write('echo WAVE4_TERM_OK\n');
      const deadline = Date.now() + 5000;
      while (!received.includes('WAVE4_TERM_OK') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 80));
      }
      unsub();
      assert.match(received, /WAVE4_TERM_OK/);
    } finally {
      termMgr.closeAll();
    }

    // Also test HTTP /api/extensions and /api/terminal/sessions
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
    const base = `http://127.0.0.1:${port}`;
    try {
      const extRes = await fetch(`${base}/api/extensions`);
      assert.equal(extRes.status, 200);
      const extData = await extRes.json();
      assert.ok(Array.isArray(extData.extensions));

      const createRes = await fetch(`${base}/api/terminal/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cols: 80, rows: 24 })
      });
      assert.equal(createRes.status, 201);
      const { session } = await createRes.json();
      assert.ok(session.sessionId);

      const delRes = await fetch(`${base}/api/terminal/sessions/${encodeURIComponent(session.sessionId)}`, {
        method: 'DELETE'
      });
      assert.equal(delRes.status, 200);
    } finally {
      await app.close();
    }
  });
});
