import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createModelService } from '../src/runtime/services/model-service.js';
import { createSessionService } from '../src/runtime/services/session-service.js';
import { createToolRuntimeService } from '../src/runtime/services/tool-runtime.js';
import { createMockModel } from './mock-model.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MODEL_SERVICE_METHODS = [
  '_applyModelConnection',
  '_loadPersistedModelState',
  '_persistModelSettings',
  '_persistModelProfiles',
  'getModelSettings',
  'updateModelSettings',
  'saveModelProfile',
  'activateModelProfile',
  'deleteModelProfile',
  'testModelConnection',
  'resolveModelForRole',
  'discoverLocalModels',
  'getUsageSummary',
  'listModelMeta',
  'setModelMeta',
  'setFallbackChain',
  '_wrapModelForUsage',
];

const SESSION_SERVICE_METHODS = [
  '_formatHistory',
  '_getSessionMetaFromTree',
  '_createUnpersistedSessionTree',
  'getSessionMeta',
  '_getSessionState',
  'getOrCreateSession',
  'createSession',
  'listSessions',
  'searchMessages',
  'getHistory',
  'getTree',
  'branchSession',
  'forkSession',
  'compactSession',
  'renameSession',
  '_scheduleAutoSessionTitle',
  'updateSessionMeta',
  'deleteSession',
  'exportSession',
  'resetSession',
  'getContextBreakdown',
];

const TOOL_RUNTIME_METHODS = [
  '_buildWorkspaceContext',
  '_commitWorkspaceContext',
  '_runWithContextRebuildLock',
  '_rebuildWorkspaceContext',
  '_scheduleMcpContextRebuild',
  '_buildHookedTools',
  'listExtensions',
  'setExtensionEnabled',
  'listActiveSubagents',
  'abortSubagent',
  'getRepoMap',
];

/**
 * Extract relative ESM import/re-export targets from a JS source file.
 * Strips block and line comments first so JSDoc references do not create false positives.
 * @param {string} absFile
 * @returns {string[]}
 */
function extractLocalImports(absFile) {
  const raw = fs.readFileSync(absFile, 'utf8');
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const specs = [];
  const re = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let match;
  while ((match = re.exec(stripped)) !== null) {
    const spec = match[1];
    if (!spec.startsWith('.')) continue;
    const resolved = path.resolve(path.dirname(absFile), spec);
    specs.push(resolved);
  }
  return specs;
}

/**
 * Walk the static ESM import graph from `entryFiles` and detect any cycles.
 * @param {string[]} entryFiles
 */
function inspectImportGraph(entryFiles) {
  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {Map<string, string[]>} */
  const edges = new Map();
  /** @type {string[][]} */
  const cycles = [];

  const norm = (p) => path.relative(REPO_ROOT, p).replace(/\\/g, '/');

  /**
   * @param {string} file
   * @param {string[]} stack
   */
  function dfs(file, stack) {
    const key = norm(file);
    const idx = stack.indexOf(key);
    if (idx !== -1) {
      cycles.push([...stack.slice(idx), key]);
      return;
    }
    if (visited.has(key)) return;
    visited.add(key);

    const targets = fs.existsSync(file) ? extractLocalImports(file) : [];
    edges.set(key, targets.map(norm));
    const nextStack = [...stack, key];
    for (const target of targets) {
      dfs(target, nextStack);
    }
  }

  for (const entry of entryFiles) {
    dfs(entry, []);
  }
  return { visited, edges, cycles };
}

function buildTempConfig(appRoot, overrides = {}) {
  return loadConfig({
    port: 0,
    sessionStore: 'sqlite',
    sqliteDbPath: path.join(appRoot, 'app.db'),
    sessionDir: '.agent-sessions',
    outputDir: 'outputs',
    enabledToolPacks: ['files', 'coding', 'data', 'intel'],
    workspaceRoot: appRoot,
    ...overrides,
  });
}

describe('Runtime modularization (modelService, sessionService, toolRuntime)', () => {
  /** @type {Array<() => Promise<void> | void>} */
  let cleanups = [];

  async function makeTempDir(prefix = 'agent-rt-mod-') {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }

  afterEach(async () => {
    for (const fn of cleanups.reverse()) {
      await fn();
    }
    cleanups = [];
  });

  it('maintains zero circular imports and strict 3-layer separation across runtime and services', () => {
    const runtimeFile = path.join(REPO_ROOT, 'src', 'runtime', 'runtime.js');
    const serviceFiles = [
      path.join(REPO_ROOT, 'src', 'runtime', 'services', 'model-service.js'),
      path.join(REPO_ROOT, 'src', 'runtime', 'services', 'session-service.js'),
      path.join(REPO_ROOT, 'src', 'runtime', 'services', 'tool-runtime.js'),
    ];

    const fullGraph = inspectImportGraph([runtimeFile, ...serviceFiles]);
    assert.deepEqual(fullGraph.cycles, [], `Unexpected circular imports: ${JSON.stringify(fullGraph.cycles)}`);

    // None of the extracted services may import runtime.js directly or transitively
    for (const svcFile of serviceFiles) {
      const svcGraph = inspectImportGraph([svcFile]);
      assert.deepEqual(svcGraph.cycles, []);
      assert.equal(
        svcGraph.visited.has('src/runtime/runtime.js'),
        false,
        `${path.basename(svcFile)} must not import src/runtime/runtime.js directly or transitively`
      );
    }

    // runtime.js imports all three service modules
    const runtimeEdges = fullGraph.edges.get('src/runtime/runtime.js') || [];
    assert.ok(runtimeEdges.includes('src/runtime/services/model-service.js'));
    assert.ok(runtimeEdges.includes('src/runtime/services/session-service.js'));
    assert.ok(runtimeEdges.includes('src/runtime/services/tool-runtime.js'));

    // Layer 1 (src/ai) and Layer 2 (src/core) never import src/runtime/services/*
    for (const [srcFile, targets] of fullGraph.edges.entries()) {
      if (srcFile.startsWith('src/ai/') || srcFile.startsWith('src/core/')) {
        for (const target of targets) {
          assert.equal(
            target.startsWith('src/runtime/services/'),
            false,
            `${srcFile} must not import Layer 3 service ${target}`
          );
        }
      }
    }
  });

  it('instantiates modelService, sessionService, and toolRuntime and delegates every facade method cleanly', async () => {
    const dir = await makeTempDir();
    const rt = createAgentRuntime({
      config: buildTempConfig(dir),
      model: createMockModel(['ok']),
      autoTitle: false,
    });
    cleanups.push(() => rt.close());

    // Service instances & complete method surfaces
    assert.ok(rt.modelService && typeof rt.modelService === 'object');
    assert.ok(rt.sessionService && typeof rt.sessionService === 'object');
    assert.ok(rt.toolRuntime && typeof rt.toolRuntime === 'object');

    for (const method of MODEL_SERVICE_METHODS) {
      assert.equal(typeof rt.modelService[method], 'function', `modelService.${method} missing`);
      assert.equal(typeof rt[method], 'function', `AgentRuntime.${method} facade missing`);
    }
    for (const method of SESSION_SERVICE_METHODS) {
      assert.equal(typeof rt.sessionService[method], 'function', `sessionService.${method} missing`);
      assert.equal(typeof rt[method], 'function', `AgentRuntime.${method} facade missing`);
    }
    for (const method of TOOL_RUNTIME_METHODS) {
      assert.equal(typeof rt.toolRuntime[method], 'function', `toolRuntime.${method} missing`);
      assert.equal(typeof rt[method], 'function', `AgentRuntime.${method} facade missing`);
    }

    // Internal fields accessed by run-stream.js and existing tests remain intact
    assert.ok(rt._sessions instanceof Map);
    assert.ok(rt._activeSessionEmit instanceof Map);
    assert.ok(rt._activeCheckpoints instanceof Map);
    assert.ok(Array.isArray(rt._hookedTools));
    assert.ok(rt._hookedToolMap instanceof Map);
    assert.ok(Array.isArray(rt._modelProfiles));
    assert.ok(rt._modelRouting && typeof rt._modelRouting === 'object');
    assert.ok(rt._dockerSandbox && typeof rt._dockerSandbox === 'object');
    assert.equal(typeof rt._apiProtocol, 'string');
    assert.ok(rt.model);
    assert.equal(typeof rt.workspaceRoot, 'string');
    assert.equal(typeof rt.appRoot, 'string');

    // Verify direct facade delegation via lightweight spies
    const calls = [];
    const spyOn = (serviceObj, serviceName, methodName) => {
      const orig = serviceObj[methodName];
      serviceObj[methodName] = (...args) => {
        calls.push(`${serviceName}.${methodName}`);
        return orig.apply(serviceObj, args);
      };
      return () => { serviceObj[methodName] = orig; };
    };

    await rt.init();

    const restores = [
      spyOn(rt.modelService, 'modelService', 'getModelSettings'),
      spyOn(rt.modelService, 'modelService', 'resolveModelForRole'),
      spyOn(rt.sessionService, 'sessionService', 'listSessions'),
      spyOn(rt.sessionService, 'sessionService', 'getSessionMeta'),
      spyOn(rt.toolRuntime, 'toolRuntime', 'listActiveSubagents'),
      spyOn(rt.toolRuntime, 'toolRuntime', 'abortSubagent'),
    ];
    try {
      rt.getModelSettings();
      rt.resolveModelForRole('research');
      await rt.listSessions();
      await rt.getSessionMeta('nonexistent');
      rt.listActiveSubagents();
      rt.abortSubagent('missing-sub');
    } finally {
      for (const restore of restores) restore();
    }

    assert.deepEqual(calls, [
      'modelService.getModelSettings',
      'modelService.resolveModelForRole',
      'sessionService.listSessions',
      'sessionService.getSessionMeta',
      'toolRuntime.listActiveSubagents',
      'toolRuntime.abortSubagent',
    ]);
  });

  it('preserves full modelService behavior: profiles, role routing, protocol validation, usage tracking & persistence', async () => {
    const dir = await makeTempDir();
    const cfg = buildTempConfig(dir);
    const rt = createAgentRuntime({
      config: cfg,
      model: createMockModel(['reply']),
      autoTitle: false,
    });
    cleanups.push(() => rt.close());
    await rt.init();

    // Update model settings & validate 400 error codes
    const updated = rt.updateModelSettings({
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5-coder:7b',
      thinkingLevel: 'medium',
    });
    assert.equal(updated.model, 'qwen2.5-coder:7b');
    assert.equal(updated.thinkingLevel, 'medium');
    assert.equal(updated.baseUrl, 'http://127.0.0.1:11434/v1');

    assert.throws(
      () => rt.updateModelSettings({ model: '   ' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_MODEL'
    );
    assert.throws(
      () => rt.updateModelSettings({ thinkingLevel: 'bogus' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_THINKING_LEVEL'
    );
    assert.throws(
      () => rt._applyModelConnection({ apiProtocol: 'invalid_proto' }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_API_PROTOCOL_SETTING'
    );
    rt._applyModelConnection({ apiProtocol: 'anthropic_messages' });
    assert.equal(rt._apiProtocol, 'anthropic_messages');
    rt._applyModelConnection({ apiProtocol: 'chat_completions' });

    // Save, activate, route, and delete profiles
    const saved = rt.saveModelProfile({
      name: 'Local Worker',
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'llama-3.1-8b',
      activate: false,
    });
    const profId = saved.profile.id;
    assert.ok(profId);
    assert.equal(rt._modelProfiles.some((p) => p.id === profId), true);

    await rt.updateRuntimeSettings({ modelRouting: { workerProfileId: profId } });
    const workerClient = rt.resolveModelForRole('worker');
    assert.equal(workerClient.model, 'llama-3.1-8b');
    assert.equal(rt.resolveModelForRole('research'), rt.model);
    assert.equal(rt.resolveModelForRole('research', profId).model, 'llama-3.1-8b');

    const activated = rt.activateModelProfile(profId);
    assert.equal(activated.activeProfileId, profId);
    assert.equal(activated.model, 'llama-3.1-8b');

    // Usage wrapper + model meta + fallback chain
    const wrapped = rt._wrapModelForUsage(
      {
        model: 'llama-3.1-8b',
        async *stream() {
          yield { type: 'usage', usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 } };
          yield { type: 'done', usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 } };
        },
      },
      { sessionId: 'usage-sess', modelName: 'llama-3.1-8b', source: 'compact' }
    );
    for await (const _ev of wrapped.stream({})) {
      // drain stream
    }
    const summary = await rt.getUsageSummary({ sessionId: 'usage-sess' });
    assert.equal(summary.totals.promptTokens, 50);
    assert.equal(summary.totals.completionTokens, 20);

    const meta = await rt.setModelMeta('llama-3.1-8b', { contextWindowTokens: 65536 });
    assert.equal(meta.contextWindowTokens, 65536);
    const metaList = await rt.listModelMeta();
    assert.ok(Array.isArray(metaList.models));
    assert.ok(metaList.models.some((m) => m.model === 'llama-3.1-8b' && m.contextWindowTokens === 65536));

    const chain = await rt.setFallbackChain([profId]);
    assert.deepEqual(chain, [profId]);
    await assert.rejects(
      () => rt.setFallbackChain('not-an-array'),
      (err) => err.statusCode === 400
    );

    // Delete active profile clears activeProfileId
    const afterDelete = rt.deleteModelProfile(profId);
    assert.equal(afterDelete.activeProfileId, null);
    assert.throws(
      () => rt.deleteModelProfile('mp_nonexistent'),
      (err) => err.statusCode === 404
    );

    // Persistence across restart
    await rt.close();
    const rt2 = createAgentRuntime({
      config: cfg,
      model: createMockModel(['ok']),
      autoTitle: false,
    });
    cleanups.push(() => rt2.close());
    await rt2.init();
    assert.equal(rt2.getModelSettings().model, 'llama-3.1-8b');
    assert.equal(rt2.getModelSettings().thinkingLevel, 'medium');
  });

  it('preserves full sessionService behavior: CRUD, branch, fork, compact, rename, meta, export, breakdown & errors', async () => {
    const dir = await makeTempDir();
    const model = createMockModel([
      'First reply about modular services.',
      'Second reply about session trees.',
      'Third reply after branching.',
    ]);
    const rt = createAgentRuntime({
      config: buildTempConfig(dir),
      model,
      autoTitle: false,
    });
    cleanups.push(() => rt.close());
    await rt.init();

    const created = await rt.createSession(dir, { mode: 'project' });
    const sid = created.sessionId;
    assert.equal(created.mode, 'project');

    const fetched = await rt.getOrCreateSession(sid);
    assert.equal(fetched.sessionId, sid);

    const meta = await rt.getSessionMeta(sid);
    assert.equal(meta.mode, 'project');

    await rt.chat({ sessionId: sid, message: 'Turn one message alpha' });
    const turn1Leaf = (await rt.getHistory(sid)).leafId;
    await rt.chat({ sessionId: sid, message: 'Turn two message beta' });

    const hist2 = await rt.getHistory(sid);
    assert.equal(hist2.history.length, 4);
    const tree = await rt.getTree(sid);
    assert.equal(tree.entries.length, 4);

    // Search messages
    const hits = await rt.searchMessages('alpha');
    assert.ok(hits.some((h) => h.sessionId === sid));

    // Branch back to turn 1 and create sibling branch
    const branched = await rt.branchSession(sid, turn1Leaf);
    assert.equal(branched.history.length, 2);
    await rt.chat({ sessionId: sid, message: 'Turn two alternate branch' });
    assert.equal((await rt.getHistory(sid)).history.length, 4);

    // Fork at turn 1
    const forked = await rt.forkSession(sid, turn1Leaf);
    assert.notEqual(forked.sessionId, sid);
    assert.equal(forked.history.length, 2);

    // Compact session with extractive summary
    const compacted = await rt.compactSession(sid, { keepRecent: 2, useLlm: false });
    assert.equal(compacted.compacted, true);
    assert.equal(compacted.source, 'extractive');

    // Rename & update meta
    const renamed = await rt.renameSession(sid, 'Modular Runtime Session');
    assert.equal(renamed.title, 'Modular Runtime Session');
    assert.equal(renamed.titleSource, 'manual');

    await assert.rejects(
      () => rt.renameSession('', 'Title'),
      (err) => err.statusCode === 400 && err.code === 'INVALID_SESSION_ID'
    );
    await assert.rejects(
      () => rt.renameSession(sid, '   '),
      (err) => err.statusCode === 400 && err.code === 'INVALID_SESSION_TITLE'
    );

    const updatedMeta = await rt.updateSessionMeta(sid, { pinned: true, tags: ['refactor'] });
    assert.equal(updatedMeta.pinned, true);
    assert.deepEqual(updatedMeta.tags, ['refactor']);
    await assert.rejects(
      () => rt.updateSessionMeta('missing-session-id', { pinned: true }),
      (err) => err.statusCode === 404 && err.code === 'SESSION_NOT_FOUND'
    );

    // Export in markdown, html, jsonl
    const md = await rt.exportSession(sid, { format: 'markdown' });
    assert.match(md.content, /Modular Runtime Session/);
    const html = await rt.exportSession(sid, { format: 'html' });
    assert.match(html.content, /<!doctype html>/i);
    const jsonl = await rt.exportSession(sid, { format: 'jsonl' });
    assert.ok(jsonl.content.trim().split('\n').length >= 2);
    await assert.rejects(
      () => rt.exportSession('missing-session-id'),
      (err) => err.statusCode === 404 && err.code === 'SESSION_NOT_FOUND'
    );

    // Context breakdown
    const breakdown = await rt.getContextBreakdown(sid);
    assert.equal(breakdown.sessionId, sid);
    assert.equal(breakdown.segments.length, 7);

    // List, reset, and delete
    const listed = await rt.listSessions(20);
    assert.ok(listed.some((s) => s.sessionId === sid));
    assert.ok(listed.some((s) => s.sessionId === forked.sessionId));

    const resetRes = await rt.resetSession(forked.sessionId);
    assert.deepEqual(resetRes, { ok: true });
    assert.equal(rt._sessions.has(forked.sessionId), false);

    const delRes = await rt.deleteSession(sid);
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deleted, true);
    assert.equal(rt._sessions.has(sid), false);
  });

  it('preserves full toolRuntime behavior: context rebuild lock, monkeypatch hook, subagent abort, extensions & repo map', async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, 'sample.js'), 'export function greet(name) { return `hi ${name}`; }\n', 'utf8');
    const rt = createAgentRuntime({
      config: buildTempConfig(dir),
      model: createMockModel(['ok']),
      autoTitle: false,
    });
    cleanups.push(() => rt.close());
    await rt.init();

    // Context rebuild serialization via _runWithContextRebuildLock
    const order = [];
    const p1 = rt._runWithContextRebuildLock(async () => {
      order.push('start-1');
      await new Promise((r) => setTimeout(r, 15));
      order.push('end-1');
      return 1;
    });
    const p2 = rt._runWithContextRebuildLock(async () => {
      order.push('start-2');
      order.push('end-2');
      return 2;
    });
    assert.deepEqual(await Promise.all([p1, p2]), [1, 2]);
    assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);

    // Monkeypatching rt._buildWorkspaceContext intercepts rt._rebuildWorkspaceContext
    const origBuild = rt._buildWorkspaceContext.bind(rt);
    let intercepted = 0;
    rt._buildWorkspaceContext = async (...args) => {
      intercepted += 1;
      return origBuild(...args);
    };
    await rt._rebuildWorkspaceContext();
    assert.equal(intercepted, 1);
    rt._buildWorkspaceContext = origBuild;

    // Extensions list
    const exts = await rt.listExtensions();
    assert.ok(Array.isArray(exts));

    // Active subagents listing & abort
    let abortCalled = false;
    rt._activeSubagents.set('sub_test_1', {
      subagentId: 'sub_test_1',
      sessionId: 's1',
      role: 'research',
      task: 'Inspect files',
      model: 'mock',
      worktreeId: null,
      worktreeBranch: null,
      startedAt: Date.now(),
      abort: () => {
        abortCalled = true;
        return true;
      },
    });
    const subs = rt.listActiveSubagents();
    assert.equal(subs.length, 1);
    assert.equal(subs[0].subagentId, 'sub_test_1');

    const abortRes = rt.abortSubagent('sub_test_1');
    assert.deepEqual(abortRes, { ok: true, aborted: true, subagentId: 'sub_test_1' });
    assert.equal(abortCalled, true);
    assert.deepEqual(rt.abortSubagent('sub_missing'), { ok: false, aborted: false, subagentId: 'sub_missing' });
    rt._activeSubagents.delete('sub_test_1');

    // Repo map & path traversal guard
    const map = await rt.getRepoMap({ focusQuery: 'greet' });
    assert.ok(map.fileCount >= 1);
    assert.match(map.markdown, /sample\.js/);

    await assert.rejects(
      () => rt.getRepoMap({ subpath: '../outside' }),
      (err) => err.statusCode === 403 && err.code === 'PATH_TRAVERSAL'
    );
  });

  it('supports standalone service factory instantiation on minimal runtime state objects', async () => {
    const modelSvc = createModelService({
      config: { openAiBaseUrl: 'https://api.openai.com/v1', openAiModel: 'gpt-4o-mini', openAiApiKey: '' },
      model: { setModel(m) { this.model = m; }, setReasoningEffort(l) { this.effort = l; }, apiProtocol: 'chat_completions' },
      thinkingLevel: 'off',
      _apiProtocol: 'chat_completions',
      _customModels: new Set(),
      _modelProfiles: [],
      _activeProfileId: null,
      _envBaseUrl: 'https://api.openai.com/v1',
      _envApiKey: '',
      _modelRouting: { researchProfileId: null, workerProfileId: null, utilityProfileId: null },
      usageTracker: {
        getModelMeta: () => ({ contextWindowTokens: 128000 }),
        listModelMeta: () => [],
      },
      _writeMetaJson: () => {},
      _readMetaJson: (_k, fb) => fb,
    });
    const settings = modelSvc.updateModelSettings({ model: 'gpt-4.1-mini', thinkingLevel: 'low' });
    assert.equal(settings.model, 'gpt-4.1-mini');
    assert.equal(settings.thinkingLevel, 'low');

    const toolSvc = createToolRuntimeService({
      _activeSubagents: new Map(),
      _contextRebuildChain: Promise.resolve(),
    });
    assert.deepEqual(toolSvc.listActiveSubagents(), []);
    assert.equal(await toolSvc._runWithContextRebuildLock(async () => 'locked-ok'), 'locked-ok');

    const sessionSvc = createSessionService({
      _sessions: new Map(),
      _activeWorkspaceId: 'app_root',
      workspaceRoot: process.cwd(),
      _resolveWorkspaceDisplayName: () => 'Default',
      _resolveWorkspacePath: () => process.cwd(),
      _validateProjectWorkspaceId: (id) => id,
      sessionStore: { exists: async () => false },
    });
    const meta = await sessionSvc.getSessionMeta('fresh-id');
    assert.equal(meta.mode, 'project');
    assert.equal(meta.workspaceName, 'Default');
  });
});
