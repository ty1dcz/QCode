import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

/**
 * Compare two filesystem paths case-insensitively on Windows.
 * @param {string} a
 * @param {string} b
 */
function samePath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32'
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb;
}

/**
 * Deterministic inline mock model supporting:
 * - `[[HOLD]]` gated streaming turns (matching `test/server.test.js`)
 * - `[[RW_TOOLS]]` sequential `read` + `write` tool execution against active workspaceRoot
 * - Plain echo responses
 */
function createWorkspaceMockModel() {
  let gateResolver = null;
  let gateStartedResolver = null;
  let gateStartedPromise = null;

  const resetGate = () => {
    gateStartedPromise = new Promise((resolve) => {
      gateStartedResolver = resolve;
    });
  };
  resetGate();

  return {
    waitForGateStart: () => gateStartedPromise,
    releaseGate: () => {
      if (gateResolver) {
        gateResolver();
        gateResolver = null;
      }
    },
    async *stream({ messages, signal }) {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      const text = lastUser?.content || '';
      const toolResults = messages.filter((m) => m.role === 'tool' || m.role === 'toolResult');

      if (text.includes('[[HOLD]]')) {
        if (gateStartedResolver) {
          gateStartedResolver();
          gateStartedResolver = null;
        }
        yield { type: 'text_delta', delta: 'holding...' };
        await new Promise((resolve) => {
          gateResolver = resolve;
          const onAbort = () => resolve();
          signal?.addEventListener('abort', onAbort, { once: true });
          if (signal?.aborted) resolve();
        });
        resetGate();
        const doneMsg = {
          role: 'assistant',
          content: signal?.aborted ? 'aborted' : 'holding...done',
          toolCalls: [],
          usage: {
            promptTokens: 5,
            completionTokens: 3,
            totalTokens: 8,
            cachedTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          },
          stopReason: signal?.aborted ? 'aborted' : 'stop',
          timestamp: Date.now(),
        };
        if (!signal?.aborted) {
          yield { type: 'text_delta', delta: 'done' };
        }
        yield { type: 'done', message: doneMsg };
        return;
      }

      if (text.includes('[[RW_TOOLS]]')) {
        if (toolResults.length === 0) {
          const readArgs = { path: 'marker.txt' };
          yield {
            type: 'toolcall_delta',
            index: 0,
            id: 'call_read_ws',
            name: 'read',
            argumentsDelta: JSON.stringify(readArgs),
          };
          yield {
            type: 'done',
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: 'call_read_ws', name: 'read', arguments: readArgs }],
              usage: {
                promptTokens: 8,
                completionTokens: 4,
                totalTokens: 12,
                cachedTokens: 0,
                cacheReadTokens: 0,
                cacheCreationTokens: 0,
              },
              stopReason: 'tool_calls',
              timestamp: Date.now(),
            },
          };
          return;
        }
        if (toolResults.length === 1) {
          const writeArgs = {
            path: 'outputs/created-by-agent.txt',
            content: 'written-in-active-workspace',
          };
          yield {
            type: 'toolcall_delta',
            index: 0,
            id: 'call_write_ws',
            name: 'write',
            argumentsDelta: JSON.stringify(writeArgs),
          };
          yield {
            type: 'done',
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: 'call_write_ws', name: 'write', arguments: writeArgs }],
              usage: {
                promptTokens: 10,
                completionTokens: 5,
                totalTokens: 15,
                cachedTokens: 0,
                cacheReadTokens: 0,
                cacheCreationTokens: 0,
              },
              stopReason: 'tool_calls',
              timestamp: Date.now(),
            },
          };
          return;
        }
        const reply = `READ=${toolResults[0].content} | WRITE=${toolResults[1].content}`;
        yield { type: 'text_delta', delta: reply };
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: reply,
            toolCalls: [],
            usage: {
              promptTokens: 12,
              completionTokens: 6,
              totalTokens: 18,
              cachedTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
            },
            stopReason: 'stop',
            timestamp: Date.now(),
          },
        };
        return;
      }

      const reply = `Echo: ${text}`;
      yield { type: 'text_delta', delta: reply };
      yield {
        type: 'done',
        message: {
          role: 'assistant',
          content: reply,
          toolCalls: [],
          usage: {
            promptTokens: 6,
            completionTokens: 4,
            totalTokens: 10,
            cachedTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          },
          stopReason: 'stop',
          timestamp: Date.now(),
        },
      };
    },
  };
}

/**
 * Raw HTTP request helper that preserves unnormalized path traversal segments
 * (`%2e%2e`, `..`, `%5c`, raw `\`).
 * @param {number} port
 * @param {string} method
 * @param {string} rawPath
 */
function rawRequest(port, method, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: rawPath,
        method,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * Build an isolated server + runtime rooted strictly in temp directories.
 * Never touches repo `workspaces/` or `.agent-data/q.db`.
 * @param {{ enabledPacks?: string[] }} [options]
 */
async function createTestEnv({ enabledPacks = ['files', 'data'] } = {}) {
  const appRoot = await mkdtemp(path.join(tmpdir(), 'agent-ws-app-'));
  const externalParent = await mkdtemp(path.join(tmpdir(), 'agent-ws-parent-'));
  const model = createWorkspaceMockModel();

  const buildConfig = () => loadConfig({
    port: 0,
    sessionStore: 'sqlite',
    sqliteDbPath: '',
    sessionDir: '.agent-sessions',
    outputDir: 'outputs',
    enabledToolPacks: enabledPacks,
    workspaceRoot: appRoot,
  });

  const config = buildConfig();
  const runtime = createAgentRuntime({
    config,
    model,
    appRoot,
    workspaceRoot: appRoot,
    enabledPacks,
  });
  await runtime.init();

  const app = createAppServer({ runtime, config, publicDir: PUBLIC_DIR });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  let appClosed = false;
  return {
    appRoot,
    externalParent,
    model,
    runtime,
    app,
    config,
    buildConfig,
    port: addr.port,
    baseUrl,
    closeServerAndRuntime: async () => {
      if (appClosed) return;
      appClosed = true;
      model.releaseGate();
      await app.close();
    },
    cleanup: async () => {
      if (!appClosed) {
        appClosed = true;
        model.releaseGate();
        await app.close();
      }
      await rm(externalParent, { recursive: true, force: true });
      await rm(appRoot, { recursive: true, force: true });
    },
  };
}

describe('Project Workspaces (项目空间)', () => {
  /** @type {Awaited<ReturnType<typeof createTestEnv>> | null} */
  let env = null;
  /** @type {Array<() => Promise<void> | void>} */
  let extraCleanups = [];

  afterEach(async () => {
    for (const fn of extraCleanups.reverse()) {
      await fn();
    }
    extraCleanups = [];
    if (env) {
      await env.cleanup();
      env = null;
    }
  });

  it('returns app_root as default and active state on GET /api/workspaces and /api/health', async () => {
    env = await createTestEnv();

    const wsRes = await fetch(`${env.baseUrl}/api/workspaces`);
    assert.equal(wsRes.status, 200);
    const ws = await wsRes.json();

    assert.ok(samePath(ws.appRoot, env.appRoot));
    assert.ok(samePath(ws.workspaceRoot, env.appRoot));
    assert.equal(ws.activeWorkspaceId, 'app_root');
    assert.ok(typeof ws.activeWorkspaceName === 'string' && ws.activeWorkspaceName.length > 0);
    assert.ok(samePath(ws.defaultParentDir, path.join(env.appRoot, 'workspaces')));
    assert.ok(samePath(ws.outputDir, path.join(env.appRoot, 'outputs')));
    assert.equal(ws.workspaces.length, 1);
    assert.equal(ws.workspaces[0].id, 'app_root');
    assert.equal(ws.workspaces[0].isDefault, true);
    assert.equal(ws.workspaces[0].exists, true);
    assert.equal(ws.workspaces[0].active, true);
    assert.ok(samePath(ws.workspaces[0].path, env.appRoot));

    const healthRes = await fetch(`${env.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();

    assert.ok(samePath(health.appRoot, env.appRoot));
    assert.ok(samePath(health.workspaceRoot, env.appRoot));
    assert.equal(health.activeWorkspaceId, 'app_root');
    assert.equal(health.activeWorkspaceName, ws.activeWorkspaceName);
    assert.ok(samePath(health.defaultWorkspacesDir, path.join(env.appRoot, 'workspaces')));
    assert.ok(samePath(health.outputDir, path.join(env.appRoot, 'outputs')));
    assert.ok(samePath(health.sqliteDbPath, path.resolve(env.appRoot, '.agent-data', 'q.db')));
  });

  it('POST /api/workspaces/create creates folder, activates it, and validates name/parentDir/duplicates', async () => {
    env = await createTestEnv();

    // Valid creation inside temp parentDir
    const createRes = await fetch(`${env.baseUrl}/api/workspaces/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'alpha-project',
        parentDir: env.externalParent,
        activate: true,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const expectedPath = path.join(env.externalParent, 'alpha-project');

    assert.ok(fs.existsSync(expectedPath));
    assert.equal(fs.statSync(expectedPath).isDirectory(), true);
    assert.equal(created.workspace.name, 'alpha-project');
    assert.ok(samePath(created.workspace.path, expectedPath));
    assert.equal(created.workspace.active, true);
    assert.equal(created.workspace.isDefault, false);
    assert.equal(created.activeWorkspaceId, created.workspace.id);
    assert.ok(samePath(created.workspaceRoot, expectedPath));
    assert.ok(samePath(created.status.workspaceRoot, expectedPath));
    assert.equal(created.workspaces.length, 2);

    // Invalid names -> 400
    const invalidNames = ['', '..', 'a/b', 'foo\\bar', 'CON', 'bad.', 'bad*name'];
    for (const badName of invalidNames) {
      const res = await fetch(`${env.baseUrl}/api/workspaces/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: badName, parentDir: env.externalParent }),
      });
      assert.equal(res.status, 400, `Expected 400 for invalid name ${JSON.stringify(badName)}, got ${res.status}`);
    }

    // Relative parentDir -> 400
    const relRes = await fetch(`${env.baseUrl}/api/workspaces/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'valid-name', parentDir: 'relative/sub' }),
    });
    assert.equal(relRes.status, 400);

    // Duplicate existing directory -> 409
    const dupRes = await fetch(`${env.baseUrl}/api/workspaces/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'alpha-project', parentDir: env.externalParent }),
    });
    assert.equal(dupRes.status, 409);

    // Creating a folder that already exists on disk (even if unregistered) -> 409
    const preExistingDir = path.join(env.externalParent, 'already-there');
    await mkdir(preExistingDir, { recursive: true });
    const dupDiskRes = await fetch(`${env.baseUrl}/api/workspaces/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'already-there', parentDir: env.externalParent }),
    });
    assert.equal(dupDiskRes.status, 409);
  });

  it('POST /api/workspaces/open opens existing dir, rejects missing/relative paths, and avoids duplicate app_root', async () => {
    env = await createTestEnv();

    const existingDir = path.join(env.externalParent, 'existing-repo');
    await mkdir(existingDir, { recursive: true });

    // Open existing directory -> 200 & activate
    const openRes = await fetch(`${env.baseUrl}/api/workspaces/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: existingDir, name: 'Existing Repo', activate: true }),
    });
    assert.equal(openRes.status, 200);
    const opened = await openRes.json();
    assert.equal(opened.workspace.name, 'Existing Repo');
    assert.ok(samePath(opened.workspace.path, existingDir));
    assert.equal(opened.workspace.active, true);
    assert.equal(opened.activeWorkspaceId, opened.workspace.id);
    assert.ok(samePath(opened.workspaceRoot, existingDir));
    assert.equal(opened.workspaces.length, 2);

    // Missing directory -> 400
    const missingRes = await fetch(`${env.baseUrl}/api/workspaces/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: path.join(env.externalParent, 'does-not-exist') }),
    });
    assert.equal(missingRes.status, 400);

    // Relative path -> 400
    const relRes = await fetch(`${env.baseUrl}/api/workspaces/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: './relative-folder' }),
    });
    assert.equal(relRes.status, 400);

    // Opening appRoot switches back cleanly without adding a duplicate entry
    const backRes = await fetch(`${env.baseUrl}/api/workspaces/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: env.appRoot, activate: true }),
    });
    assert.equal(backRes.status, 200);
    const back = await backRes.json();
    assert.equal(back.activeWorkspaceId, 'app_root');
    assert.ok(samePath(back.workspaceRoot, env.appRoot));
    assert.equal(back.workspaces.length, 2);
    assert.equal(back.workspaces.filter((w) => w.id === 'app_root').length, 1);
    assert.equal(back.workspaces.find((w) => w.id === 'app_root').active, true);
  });

  it('isolates hot-switched workspaceRoot while keeping SQLite, uploads, and CS2 demo pack rooted at appRoot', async () => {
    env = await createTestEnv({ enabledPacks: ['files', 'data', 'cs-demo'] });

    // Place distinct markers inside appRoot and its demos/ dir
    await writeFile(path.join(env.appRoot, 'app-root-only.txt'), 'APP_ROOT_ONLY', 'utf8');
    await writeFile(path.join(env.appRoot, 'marker.txt'), 'FROM_APP_ROOT', 'utf8');
    await mkdir(path.join(env.appRoot, 'demos'), { recursive: true });
    await writeFile(path.join(env.appRoot, 'demos', 'app-root-marker.dem'), 'dummy-app-dem', 'utf8');

    // Create a session and upload a file BEFORE switching workspaces
    const sessionRes = await fetch(`${env.baseUrl}/api/sessions`, { method: 'POST' });
    assert.equal(sessionRes.status, 201);
    const { sessionId } = await sessionRes.json();

    const uploadPayload = Buffer.from('upload-stays-in-app-root', 'utf8').toString('base64');
    const uploadRes = await fetch(`${env.baseUrl}/api/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'note.txt',
        mimeType: 'text/plain',
        dataBase64: uploadPayload,
      }),
    });
    assert.equal(uploadRes.status, 201);
    const uploaded = await uploadRes.json();
    assert.equal(fs.existsSync(path.join(env.appRoot, '.agent-uploads', uploaded.id)), true);

    // Create and hot-switch to a new project workspace
    const createRes = await fetch(`${env.baseUrl}/api/workspaces/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'isolated-proj', parentDir: env.externalParent, activate: true }),
    });
    assert.equal(createRes.status, 201);
    const projectDir = path.join(env.externalParent, 'isolated-proj');

    // Place distinct markers inside projectDir and projectDir/demos/
    await writeFile(path.join(projectDir, 'project-only.txt'), 'PROJECT_ONLY', 'utf8');
    await writeFile(path.join(projectDir, 'marker.txt'), 'FROM_PROJECT_WORKSPACE', 'utf8');
    await mkdir(path.join(projectDir, 'demos'), { recursive: true });
    await writeFile(path.join(projectDir, 'demos', 'project-only.dem'), 'dummy-proj-dem', 'utf8');

    // /api/health reflects appRoot !== workspaceRoot and outputDir inside new project
    const health = await (await fetch(`${env.baseUrl}/api/health`)).json();
    assert.ok(samePath(health.appRoot, env.appRoot));
    assert.ok(samePath(health.workspaceRoot, projectDir));
    assert.equal(samePath(health.appRoot, health.workspaceRoot), false);
    assert.ok(samePath(health.outputDir, path.join(projectDir, 'outputs')));
    assert.ok(samePath(health.sqliteDbPath, path.resolve(env.appRoot, '.agent-data', 'q.db')));

    // /api/workspace/tree shows ONLY the new project's files
    const treeRes = await fetch(`${env.baseUrl}/api/workspace/tree`);
    assert.equal(treeRes.status, 200);
    const tree = await treeRes.json();
    assert.ok(samePath(tree.root, projectDir));
    const names = tree.entries.map((e) => e.name);
    assert.ok(names.includes('project-only.txt'));
    assert.ok(!names.includes('app-root-only.txt'));

    // SQLite session store stays rooted at appRoot
    assert.equal(fs.existsSync(path.join(env.appRoot, '.agent-data', 'q.db')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.agent-data')), false);
    const sessionsList = await (await fetch(`${env.baseUrl}/api/sessions`)).json();
    assert.ok(sessionsList.sessions.some((s) => s.sessionId === sessionId));

    // Uploads stay rooted at appRoot even when called after switching
    const postSwitchUpload = await fetch(`${env.baseUrl}/api/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'after-switch.txt',
        mimeType: 'text/plain',
        dataBase64: Buffer.from('after-switch-upload', 'utf8').toString('base64'),
      }),
    });
    assert.equal(postSwitchUpload.status, 201);
    const uploadedAfter = await postSwitchUpload.json();
    assert.equal(fs.existsSync(path.join(env.appRoot, '.agent-uploads', uploadedAfter.id)), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.agent-uploads')), false);

    const getPreUpload = await fetch(`${env.baseUrl}/api/uploads/${encodeURIComponent(uploaded.id)}`);
    assert.equal(getPreUpload.status, 200);
    assert.equal(await getPreUpload.text(), 'upload-stays-in-app-root');

    const getPostUpload = await fetch(`${env.baseUrl}/api/uploads/${encodeURIComponent(uploadedAfter.id)}`);
    assert.equal(getPostUpload.status, 200);
    assert.equal(await getPostUpload.text(), 'after-switch-upload');

    // CS2 demo pack tools remain bound to appRoot
    const csListResult = await env.runtime.toolRegistry.execute('cs_demo_list', {
      includeSteamReplays: false,
    });
    assert.equal(csListResult.isError, false);
    const csListPayload = JSON.parse(csListResult.content);
    const demoNames = csListPayload.demos.map((d) => d.name);
    assert.ok(demoNames.includes('app-root-marker.dem'));
    assert.ok(!demoNames.includes('project-only.dem'));
    assert.ok(samePath(csListPayload.directories.workspaceRoot, env.appRoot));
    assert.ok(samePath(csListPayload.directories.demosDir, path.join(env.appRoot, 'demos')));

    const csEnvResult = await env.runtime.toolRegistry.execute('cs_demo_env', {});
    assert.equal(csEnvResult.isError, false);
    const csEnvPayload = JSON.parse(csEnvResult.content);
    assert.ok(samePath(csEnvPayload.directories.workspaceRoot, env.appRoot));
    assert.ok(samePath(csEnvPayload.directories.demosDir, path.join(env.appRoot, 'demos')));

    // Agent read/write tools on a session CREATED BEFORE switching operate inside active workspaceRoot
    const chatRes = await fetch(`${env.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: '[[RW_TOOLS]] run read and write' }),
    });
    assert.equal(chatRes.status, 200);
    const chat = await chatRes.json();
    assert.match(chat.answer, /FROM_PROJECT_WORKSPACE/);
    assert.doesNotMatch(chat.answer, /FROM_APP_ROOT/);

    const writtenInProject = path.join(projectDir, 'outputs', 'created-by-agent.txt');
    const writtenInAppRoot = path.join(env.appRoot, 'outputs', 'created-by-agent.txt');
    assert.equal(fs.existsSync(writtenInProject), true);
    assert.equal(await readFile(writtenInProject, 'utf8'), 'written-in-active-workspace');
    assert.equal(fs.existsSync(writtenInAppRoot), false);
  });

  it('locks workspace switching and active deletion with 409 while streaming, then unlocks after abort', async () => {
    env = await createTestEnv();

    // Create and activate a workspace so DELETE /api/workspaces/:activeId targets a removable workspace
    const createRes = await fetch(`${env.baseUrl}/api/workspaces/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'busy-ws', parentDir: env.externalParent, activate: true }),
    });
    assert.equal(createRes.status, 201);
    const { workspace: activeWs } = await createRes.json();

    const otherDir = path.join(env.externalParent, 'other-existing');
    await mkdir(otherDir, { recursive: true });

    const { sessionId } = await (await fetch(`${env.baseUrl}/api/sessions`, { method: 'POST' })).json();

    // Start a gated streaming turn
    const streamPromise = fetch(`${env.baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, message: '[[HOLD]] lock workspace switching' }),
    }).then((r) => r.text());

    await env.model.waitForGateStart();

    // 1. POST /api/workspaces/:id/activate -> 409
    const activateRes = await fetch(`${env.baseUrl}/api/workspaces/app_root/activate`, {
      method: 'POST',
    });
    assert.equal(activateRes.status, 409);

    // 2. POST /api/workspaces/create (activate: true) -> 409 (and does not create folder)
    const blockedCreateRes = await fetch(`${env.baseUrl}/api/workspaces/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'should-not-create', parentDir: env.externalParent, activate: true }),
    });
    assert.equal(blockedCreateRes.status, 409);
    assert.equal(fs.existsSync(path.join(env.externalParent, 'should-not-create')), false);

    // 3. POST /api/workspaces/open (activate: true) -> 409
    const blockedOpenRes = await fetch(`${env.baseUrl}/api/workspaces/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: otherDir, activate: true }),
    });
    assert.equal(blockedOpenRes.status, 409);

    // 4. DELETE /api/workspaces/:activeId -> 409
    const blockedDelRes = await fetch(`${env.baseUrl}/api/workspaces/${encodeURIComponent(activeWs.id)}`, {
      method: 'DELETE',
    });
    assert.equal(blockedDelRes.status, 409);

    // Abort the turn and wait for stream to settle
    const abortRes = await fetch(`${env.baseUrl}/api/chat/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    });
    assert.equal(abortRes.status, 200);
    await streamPromise;

    // Switching succeeds now
    const unlockRes = await fetch(`${env.baseUrl}/api/workspaces/app_root/activate`, {
      method: 'POST',
    });
    assert.equal(unlockRes.status, 200);
    const unlocked = await unlockRes.json();
    assert.equal(unlocked.activeWorkspaceId, 'app_root');
    assert.ok(samePath(unlocked.workspaceRoot, env.appRoot));
  });

  it('safely deletes metadata only, falls back to app_root, protects app_root (400), and blocks traversal (403)', async () => {
    env = await createTestEnv();

    const createRes = await fetch(`${env.baseUrl}/api/workspaces/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'keep-my-files', parentDir: env.externalParent, activate: true }),
    });
    assert.equal(createRes.status, 201);
    const { workspace } = await createRes.json();
    const projectDir = path.join(env.externalParent, 'keep-my-files');
    const markerFile = path.join(projectDir, 'precious.txt');
    await writeFile(markerFile, 'DO_NOT_DELETE', 'utf8');

    // Reject deleting app_root -> 400
    const delDefaultRes = await fetch(`${env.baseUrl}/api/workspaces/app_root`, {
      method: 'DELETE',
    });
    assert.equal(delDefaultRes.status, 400);

    // Reject traversal paths -> 403
    const traversalProbes = [
      '/api/workspaces/%2e%2e',
      '/api/workspaces/%2e%2e%2fapp_root',
      '/api/workspaces/bad%5cpath',
      '/api/workspaces/bad\\path',
    ];
    for (const probe of traversalProbes) {
      const res = await rawRequest(env.port, 'DELETE', probe);
      assert.equal(res.status, 403, `Expected 403 for DELETE ${probe}, got ${res.status}`);
    }

    // Delete active workspace -> falls back to app_root, leaves folder & marker file intact
    const delRes = await fetch(`${env.baseUrl}/api/workspaces/${encodeURIComponent(workspace.id)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.deletedId, workspace.id);
    assert.equal(delJson.activeWorkspaceId, 'app_root');
    assert.ok(samePath(delJson.workspaceRoot, env.appRoot));
    assert.equal(delJson.workspaces.some((w) => w.id === workspace.id), false);

    assert.equal(fs.existsSync(projectDir), true);
    assert.equal(await readFile(markerFile, 'utf8'), 'DO_NOT_DELETE');
  });

  it('persists saved workspaces and active selection across restart, falling back to app_root if directory is deleted', async () => {
    env = await createTestEnv();

    const createRes = await fetch(`${env.baseUrl}/api/workspaces/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'persistent-ws', parentDir: env.externalParent, activate: true }),
    });
    assert.equal(createRes.status, 201);
    const { workspace } = await createRes.json();
    const projectDir = path.join(env.externalParent, 'persistent-ws');

    // Close initial server + runtime
    await env.closeServerAndRuntime();

    // Restart with brand-new AgentRuntime pointing at the same temp appRoot / SQLite DB
    const restarted = createAgentRuntime({
      config: env.buildConfig(),
      model: createWorkspaceMockModel(),
      appRoot: env.appRoot,
      workspaceRoot: env.appRoot,
      enabledPacks: ['files', 'data'],
    });
    extraCleanups.push(async () => {
      await restarted.close();
    });
    await restarted.init();

    const stateAfterRestart = restarted.getWorkspacesState();
    assert.equal(stateAfterRestart.activeWorkspaceId, workspace.id);
    assert.ok(samePath(stateAfterRestart.workspaceRoot, projectDir));
    assert.ok(samePath(stateAfterRestart.outputDir, path.join(projectDir, 'outputs')));
    const restoredEntry = stateAfterRestart.workspaces.find((w) => w.id === workspace.id);
    assert.ok(restoredEntry);
    assert.equal(restoredEntry.exists, true);
    assert.equal(restoredEntry.active, true);

    await restarted.close();

    // Remove the active workspace directory on disk before next restart
    await rm(projectDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(projectDir), false);

    const restartedMissing = createAgentRuntime({
      config: env.buildConfig(),
      model: createWorkspaceMockModel(),
      appRoot: env.appRoot,
      workspaceRoot: env.appRoot,
      enabledPacks: ['files', 'data'],
    });
    extraCleanups.push(async () => {
      await restartedMissing.close();
    });
    await restartedMissing.init();

    const fallbackState = restartedMissing.getWorkspacesState();
    assert.equal(fallbackState.activeWorkspaceId, 'app_root');
    assert.ok(samePath(fallbackState.workspaceRoot, env.appRoot));
    assert.ok(samePath(fallbackState.outputDir, path.join(env.appRoot, 'outputs')));
    const missingEntry = fallbackState.workspaces.find((w) => w.id === workspace.id);
    assert.ok(missingEntry);
    assert.equal(missingEntry.exists, false);
    assert.equal(missingEntry.active, false);
  });

  it('updates systemPrompt workspaceName immediately on create/activate/delete and binds explicit session workspaceId cwd', async () => {
    env = await createTestEnv();

    const p1 = await env.runtime.createWorkspace({
      name: 'prompt-proj-one',
      parentDir: env.externalParent,
      activate: true,
    });
    assert.match(env.runtime.systemPrompt, /<workspace_name>prompt-proj-one<\/workspace_name>/);

    const p2 = await env.runtime.createWorkspace({
      name: 'prompt-proj-two',
      parentDir: env.externalParent,
      activate: true,
    });
    assert.match(env.runtime.systemPrompt, /<workspace_name>prompt-proj-two<\/workspace_name>/);
    assert.doesNotMatch(env.runtime.systemPrompt, /<workspace_name>prompt-proj-one<\/workspace_name>/);

    // Explicit workspaceId on createSession resolves that workspace's actual path, not active workspaceRoot
    const explicitSession = await env.runtime.createSession(undefined, {
      mode: 'project',
      workspaceId: p1.workspace.id,
    });
    assert.equal(explicitSession.workspaceId, p1.workspace.id);
    assert.ok(samePath(explicitSession.tree.getHeader().cwd, p1.workspace.path));

    // Switching back to p1 immediately updates prompt workspaceName
    await env.runtime.activateWorkspace(p1.workspace.id);
    assert.match(env.runtime.systemPrompt, /<workspace_name>prompt-proj-one<\/workspace_name>/);

    // Deleting active workspace immediately falls back prompt workspaceName to app_root
    await env.runtime.deleteWorkspace(p1.workspace.id);
    assert.match(env.runtime.systemPrompt, /<workspace_name>Q 工作区 \(本体\)<\/workspace_name>/);
  });

  it('rolls back newly created empty directory if _buildWorkspaceContext fails during createWorkspace', async () => {
    env = await createTestEnv();

    const originalBuild = env.runtime._buildWorkspaceContext.bind(env.runtime);
    let failOnce = true;
    env.runtime._buildWorkspaceContext = async (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('simulated context rebuild failure');
      }
      return originalBuild(...args);
    };

    const targetDir = path.join(env.externalParent, 'atomic-rollback-proj');
    await assert.rejects(
      () => env.runtime.createWorkspace({
        name: 'atomic-rollback-proj',
        parentDir: env.externalParent,
        activate: true,
      }),
      /simulated context rebuild failure/
    );

    assert.equal(fs.existsSync(targetDir), false, 'Empty created dir must be cleaned up on rebuild failure');
    assert.equal(
      env.runtime.getWorkspacesState().workspaces.some((w) => w.name === 'atomic-rollback-proj'),
      false
    );

    // Retrying with the exact same name now succeeds cleanly instead of hitting 409
    const retried = await env.runtime.createWorkspace({
      name: 'atomic-rollback-proj',
      parentDir: env.externalParent,
      activate: true,
    });
    assert.equal(retried.workspace.name, 'atomic-rollback-proj');
    assert.equal(fs.existsSync(targetDir), true);
  });

  it('persists multiple workspaces across restarts in JSONL mode via workspaces.json fallback', async () => {
    const appRoot = await mkdtemp(path.join(tmpdir(), 'agent-ws-jsonl-app-'));
    const externalParent = await mkdtemp(path.join(tmpdir(), 'agent-ws-jsonl-parent-'));
    extraCleanups.push(async () => {
      await rm(externalParent, { recursive: true, force: true });
      await rm(appRoot, { recursive: true, force: true });
    });

    const buildJsonlConfig = () => loadConfig({
      port: 0,
      sessionStore: 'jsonl',
      sessionDir: '.agent-sessions',
      outputDir: 'outputs',
      enabledToolPacks: ['files'],
      workspaceRoot: appRoot,
    });

    const rt1 = createAgentRuntime({
      config: buildJsonlConfig(),
      model: createWorkspaceMockModel(),
      appRoot,
      workspaceRoot: appRoot,
      enabledPacks: ['files'],
    });
    extraCleanups.push(async () => { await rt1.close(); });
    await rt1.init();
    assert.equal(rt1.dbHandle, null);

    const w1 = await rt1.createWorkspace({ name: 'jsonl-one', parentDir: externalParent, activate: false });
    const w2 = await rt1.createWorkspace({ name: 'jsonl-two', parentDir: externalParent, activate: true });
    assert.equal(rt1.getWorkspacesState().workspaces.length, 3);
    await rt1.close();

    const rt2 = createAgentRuntime({
      config: buildJsonlConfig(),
      model: createWorkspaceMockModel(),
      appRoot,
      workspaceRoot: appRoot,
      enabledPacks: ['files'],
    });
    extraCleanups.push(async () => { await rt2.close(); });
    await rt2.init();

    const restored = rt2.getWorkspacesState();
    assert.equal(restored.workspaces.length, 3);
    assert.equal(restored.activeWorkspaceId, w2.workspace.id);
    assert.ok(restored.workspaces.some((w) => w.id === w1.workspace.id && w.name === 'jsonl-one'));
    assert.ok(restored.workspaces.some((w) => w.id === w2.workspace.id && w.name === 'jsonl-two' && w.active));
  });

  it('PATCH /api/workspaces/:id renames display alias cleanly, updates active prompt, persists, and guards errors', async () => {
    env = await createTestEnv();

    const created = await (await fetch(`${env.baseUrl}/api/workspaces/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'orig-folder', parentDir: env.externalParent, activate: true }),
    })).json();
    const wsId = created.workspace.id;
    const origDir = created.workspace.path;

    // Rename active workspace display alias
    const renameRes = await fetch(`${env.baseUrl}/api/workspaces/${encodeURIComponent(wsId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '我的小说项目' }),
    });
    assert.equal(renameRes.status, 200);
    const renamed = await renameRes.json();
    assert.equal(renamed.workspace.name, '我的小说项目');
    assert.equal(renamed.activeWorkspaceName, '我的小说项目');
    assert.ok(samePath(renamed.workspace.path, origDir));
    assert.equal(fs.existsSync(origDir), true, 'Renaming display alias must not touch folder on disk');
    assert.match(env.runtime.systemPrompt, /<workspace_name>我的小说项目<\/workspace_name>/);

    // Validation errors: empty name -> 400, default workspace -> 400, unknown -> 404, traversal -> 403
    const emptyRes = await fetch(`${env.baseUrl}/api/workspaces/${encodeURIComponent(wsId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ' }),
    });
    assert.equal(emptyRes.status, 400);

    const defRes = await fetch(`${env.baseUrl}/api/workspaces/app_root`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'blocked' }),
    });
    assert.equal(defRes.status, 400);

    const missingRes = await fetch(`${env.baseUrl}/api/workspaces/ws_does_not_exist`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'nope' }),
    });
    assert.equal(missingRes.status, 404);

    const traversalRes = await rawRequest(env.port, 'PATCH', '/api/workspaces/%2e%2e');
    assert.equal(traversalRes.status, 403);

    // Persists renamed alias across runtime restart
    await env.closeServerAndRuntime();
    const restarted = createAgentRuntime({
      config: env.buildConfig(),
      model: createWorkspaceMockModel(),
      appRoot: env.appRoot,
      workspaceRoot: env.appRoot,
      enabledPacks: ['files', 'data'],
    });
    extraCleanups.push(async () => { await restarted.close(); });
    await restarted.init();
    const afterRestart = restarted.getWorkspacesState();
    assert.equal(afterRestart.activeWorkspaceName, '我的小说项目');
    assert.equal(afterRestart.workspaces.find((w) => w.id === wsId)?.name, '我的小说项目');
  });

  it('annotates background processes with workspaceId, workspaceName, and inActiveWorkspace across workspace switches', async () => {
    env = await createTestEnv();

    const p1 = await env.runtime.createWorkspace({
      name: 'proc-ws-a',
      parentDir: env.externalParent,
      activate: true,
    });
    const p2 = await env.runtime.createWorkspace({
      name: 'proc-ws-b',
      parentDir: env.externalParent,
      activate: false,
    });

    const started = env.runtime.processManager.start({
      command: 'echo hello-proc',
      cwd: p1.workspace.path,
      label: 'ws-a-task',
    });

    const listInA = await (await fetch(`${env.baseUrl}/api/processes`)).json();
    const recInA = listInA.processes.find((p) => p.id === started.id);
    assert.ok(recInA);
    assert.equal(recInA.workspaceId, p1.workspace.id);
    assert.equal(recInA.workspaceName, 'proc-ws-a');
    assert.equal(recInA.inActiveWorkspace, true);

    await env.runtime.activateWorkspace(p2.workspace.id);
    const listInB = await (await fetch(`${env.baseUrl}/api/processes`)).json();
    const recInB = listInB.processes.find((p) => p.id === started.id);
    assert.ok(recInB);
    assert.equal(recInB.workspaceId, p1.workspace.id);
    assert.equal(recInB.workspaceName, 'proc-ws-a');
    assert.equal(recInB.inActiveWorkspace, false);
  });
});
