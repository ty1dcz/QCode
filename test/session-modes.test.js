import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { JsonlSessionStore } from '../src/runtime/session-store.js';
import { SessionTree } from '../src/runtime/session-tree.js';
import { openAppDatabase } from '../src/runtime/sqlite-db.js';
import { SqliteSessionStore } from '../src/runtime/sqlite-store.js';
import { createAppServer } from '../src/server.js';
import { createMockModel } from './mock-model.js';

const EXPECTED_CHAT_TOOLS = [
  'web_fetch',
  'web_search',
  'get_weather',
  'get_current_time',
  'calculator',
  'memory_save',
  'memory_search',
  'memory_list',
  'memory_delete',
].sort();

const FORBIDDEN_CHAT_TOOLS = ['read', 'write', 'edit', 'run_command', 'load_skill'];

function sameFsPath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32'
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb;
}

function extractToolNames(tools = []) {
  return tools.map((tool) => tool?.name ?? tool?.function?.name ?? '').filter(Boolean);
}

function createTempTracker(cleanups) {
  return async function makeTempDir(prefix = 'agent-session-modes-') {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  };
}

function buildTempConfig(appRoot, overrides = {}) {
  return loadConfig({
    port: 0,
    sessionStore: 'sqlite',
    sqliteDbPath: '',
    sessionDir: '.agent-sessions',
    outputDir: 'outputs',
    enabledToolPacks: 'all',
    workspaceRoot: appRoot,
    ...overrides,
  });
}

async function startTempServer(appServer) {
  await new Promise((resolve, reject) => {
    appServer.server.once('error', reject);
    appServer.server.listen(0, '127.0.0.1', () => {
      appServer.server.off('error', reject);
      resolve();
    });
  });
  const addr = appServer.server.address();
  assert.ok(addr && typeof addr === 'object');
  return `http://127.0.0.1:${addr.port}`;
}

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  const body = await res.json();
  return { status: res.status, body };
}

describe('Scheme A session modes (pure chat vs project)', () => {
  /** @type {Array<() => Promise<void> | void>} */
  let cleanups = [];
  const makeTempDir = createTempTracker(cleanups);

  afterEach(async () => {
    const pending = cleanups.reverse();
    cleanups = [];
    for (const fn of pending) {
      await fn();
    }
  });

  describe('1. Legacy SQLite schema migration', () => {
    it('migrates old sessions table preserving row with mode=project, workspace_id=null, creates index, and is idempotent', async () => {
      const dir = await makeTempDir('agent-mode-migrate-');
      const dbPath = path.join(dir, 'legacy.db');

      const legacyDb = new DatabaseSync(dbPath);
      try {
        legacyDb.exec(`
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            cwd TEXT NOT NULL,
            parent_session_id TEXT,
            title TEXT NOT NULL DEFAULT '新对话',
            leaf_id TEXT,
            entry_count INTEGER NOT NULL DEFAULT 0
          );
        `);
        legacyDb.prepare(`
          INSERT INTO sessions (id, created_at, updated_at, cwd, parent_session_id, title, leaf_id, entry_count)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          'legacy-sess-1',
          '2026-01-01T00:00:00.000Z',
          '2026-01-02T03:04:05.000Z',
          dir,
          null,
          'Legacy Conversation',
          'leaf-1',
          2,
        );
      } finally {
        legacyDb.close();
      }

      const handle1 = openAppDatabase({ dbPath });
      cleanups.push(() => handle1.close());

      const columns = new Set(
        handle1.db.prepare('PRAGMA table_info(sessions)').all().map((col) => col.name),
      );
      assert.ok(columns.has('mode'), 'Expected migrated sessions table to include mode column');
      assert.ok(columns.has('workspace_id'), 'Expected migrated sessions table to include workspace_id column');

      const row1 = handle1.db
        .prepare('SELECT id, created_at, updated_at, cwd, parent_session_id, title, leaf_id, entry_count, mode, workspace_id FROM sessions WHERE id = ?')
        .get('legacy-sess-1');
      assert.deepEqual(
        { ...row1 },
        {
          id: 'legacy-sess-1',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-02T03:04:05.000Z',
          cwd: dir,
          parent_session_id: null,
          title: 'Legacy Conversation',
          leaf_id: 'leaf-1',
          entry_count: 2,
          mode: 'project',
          workspace_id: null,
        },
      );

      const indexRow = handle1.db
        .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_mode_ws'")
        .get();
      assert.ok(indexRow, 'Expected idx_sessions_mode_ws index to be created');
      assert.equal(indexRow.tbl_name, 'sessions');

      const store1 = new SqliteSessionStore({ db: handle1, cwd: dir });
      const loaded = await store1.load('legacy-sess-1');
      assert.equal(loaded.getHeader().mode, 'project');
      assert.equal(loaded.getHeader().workspaceId, null);
      assert.equal(loaded.getHeader().cwd, dir);

      handle1.close();

      // Reopening the already-migrated DB must be idempotent and preserve data + index.
      const handle2 = openAppDatabase({ dbPath });
      cleanups.push(() => handle2.close());

      const row2 = handle2.db
        .prepare('SELECT id, title, cwd, mode, workspace_id FROM sessions WHERE id = ?')
        .get('legacy-sess-1');
      assert.deepEqual(
        { ...row2 },
        {
          id: 'legacy-sess-1',
          title: 'Legacy Conversation',
          cwd: dir,
          mode: 'project',
          workspace_id: null,
        },
      );
      const indexRow2 = handle2.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_mode_ws'")
        .get();
      assert.equal(indexRow2?.name, 'idx_sessions_mode_ws');
      handle2.close();
    });
  });

  describe('2. SessionTree & JsonlSessionStore parity', () => {
    it('defaults positional args to project, forces cwd/workspaceId cleanup in chat mode, round-trips JSONL, and preserves metadata across fork()', () => {
      const positional = SessionTree.create('pos-1', '/tmp/proj-pos');
      assert.equal(positional.getHeader().mode, 'project');
      assert.equal(positional.getHeader().workspaceId, null);
      assert.equal(positional.getHeader().cwd, '/tmp/proj-pos');

      const chatTree = SessionTree.create('chat-1', '/should/be/cleared', null, {
        mode: 'chat',
        workspaceId: 'ws_should_be_null',
      });
      assert.equal(chatTree.getHeader().mode, 'chat');
      assert.equal(chatTree.getHeader().workspaceId, null);
      assert.equal(chatTree.getHeader().cwd, '');

      const chatCtor = new SessionTree({
        id: 'chat-ctor',
        cwd: '/also/cleared',
        mode: 'chat',
        workspaceId: 'ws_also_null',
      });
      assert.equal(chatCtor.getHeader().mode, 'chat');
      assert.equal(chatCtor.getHeader().workspaceId, null);
      assert.equal(chatCtor.getHeader().cwd, '');

      const projectTree = SessionTree.create('proj-1', '/tmp/proj-alpha', null, {
        mode: 'project',
        workspaceId: 'ws_alpha',
      });

      const chatEntry1 = chatTree.appendMessage({ role: 'user', content: 'Pure chat hello', timestamp: 1000 });
      chatTree.appendMessage({ role: 'assistant', content: 'Pure chat reply', timestamp: 1001 });
      const projEntry1 = projectTree.appendMessage({ role: 'user', content: 'Project hello', timestamp: 2000 });
      projectTree.appendMessage({ role: 'assistant', content: 'Project reply', timestamp: 2001 });

      // JSONL round-trip preserves mode, workspaceId, and cwd.
      const chatParsed = SessionTree.fromJsonl(chatTree.toJsonl());
      assert.equal(chatParsed.getHeader().mode, 'chat');
      assert.equal(chatParsed.getHeader().workspaceId, null);
      assert.equal(chatParsed.getHeader().cwd, '');
      assert.equal(chatParsed.entries.length, 2);

      const projParsed = SessionTree.fromJsonl(projectTree.toJsonl());
      assert.equal(projParsed.getHeader().mode, 'project');
      assert.equal(projParsed.getHeader().workspaceId, 'ws_alpha');
      assert.equal(projParsed.getHeader().cwd, '/tmp/proj-alpha');
      assert.equal(projParsed.entries.length, 2);

      // Legacy JSONL header missing mode/workspaceId defaults cleanly to project / null.
      const legacyHeaderJsonl = `${JSON.stringify({
        type: 'session',
        version: 3,
        id: 'legacy-jsonl',
        createdAt: '2026-01-01T00:00:00.000Z',
        cwd: '/tmp/legacy-jsonl',
      })}\n`;
      const legacyParsed = SessionTree.fromJsonl(legacyHeaderJsonl);
      assert.equal(legacyParsed.getHeader().mode, 'project');
      assert.equal(legacyParsed.getHeader().workspaceId, null);
      assert.equal(legacyParsed.getHeader().cwd, '/tmp/legacy-jsonl');

      // fork(entryId) preserves mode, workspaceId, and cwd.
      const chatForked = chatTree.fork(chatEntry1.id, 'chat-fork-entry');
      assert.equal(chatForked.getHeader().mode, 'chat');
      assert.equal(chatForked.getHeader().workspaceId, null);
      assert.equal(chatForked.getHeader().cwd, '');
      assert.equal(chatForked.getHeader().parentSessionId, 'chat-1');
      assert.equal(chatForked.entries.length, 1);

      const projForked = projectTree.fork(projEntry1.id, 'proj-fork-entry');
      assert.equal(projForked.getHeader().mode, 'project');
      assert.equal(projForked.getHeader().workspaceId, 'ws_alpha');
      assert.equal(projForked.getHeader().cwd, '/tmp/proj-alpha');
      assert.equal(projForked.getHeader().parentSessionId, 'proj-1');
      assert.equal(projForked.entries.length, 1);

      // fork(null) also preserves mode, workspaceId, and cwd with an empty tree.
      const chatForkNull = chatTree.fork(null, 'chat-fork-null');
      assert.equal(chatForkNull.getHeader().mode, 'chat');
      assert.equal(chatForkNull.getHeader().workspaceId, null);
      assert.equal(chatForkNull.getHeader().cwd, '');
      assert.equal(chatForkNull.getHeader().parentSessionId, 'chat-1');
      assert.equal(chatForkNull.entries.length, 0);
      assert.equal(chatForkNull.getLeafId(), null);

      const projForkNull = projectTree.fork(null, 'proj-fork-null');
      assert.equal(projForkNull.getHeader().mode, 'project');
      assert.equal(projForkNull.getHeader().workspaceId, 'ws_alpha');
      assert.equal(projForkNull.getHeader().cwd, '/tmp/proj-alpha');
      assert.equal(projForkNull.getHeader().parentSessionId, 'proj-1');
      assert.equal(projForkNull.entries.length, 0);
      assert.equal(projForkNull.getLeafId(), null);
    });

    it('round-trips JSONL store and filters listSessions(limit, { mode }) cleanly', async () => {
      const dir = await makeTempDir('agent-mode-jsonl-');
      const store = new JsonlSessionStore({ sessionDir: dir, cwd: dir });
      await store.init();

      const chat = SessionTree.create('jsonl-chat', dir, null, { mode: 'chat', workspaceId: 'ws_ignored' });
      chat.appendMessage({ role: 'user', content: 'Chat question', timestamp: 100 });
      await store.saveTree(chat);

      const projA = SessionTree.create('jsonl-proj-a', path.join(dir, 'a'), null, {
        mode: 'project',
        workspaceId: 'ws_a',
      });
      projA.appendMessage({ role: 'user', content: 'Project A question', timestamp: 200 });
      await store.saveTree(projA);

      const projB = SessionTree.create('jsonl-proj-b', path.join(dir, 'b'), null, {
        mode: 'project',
        workspaceId: 'ws_b',
      });
      projB.appendMessage({ role: 'user', content: 'Project B question', timestamp: 300 });
      await store.saveTree(projB);

      const loadedChat = await store.load('jsonl-chat');
      assert.equal(loadedChat.getHeader().mode, 'chat');
      assert.equal(loadedChat.getHeader().workspaceId, null);
      assert.equal(loadedChat.getHeader().cwd, '');

      const loadedProjA = await store.load('jsonl-proj-a');
      assert.equal(loadedProjA.getHeader().mode, 'project');
      assert.equal(loadedProjA.getHeader().workspaceId, 'ws_a');
      assert.equal(loadedProjA.getHeader().cwd, path.join(dir, 'a'));

      const allSessions = await store.listSessions(50);
      assert.equal(allSessions.length, 3);

      const chatOnly = await store.listSessions(50, { mode: 'chat' });
      assert.equal(chatOnly.length, 1);
      assert.equal(chatOnly[0].sessionId, 'jsonl-chat');
      assert.equal(chatOnly[0].mode, 'chat');
      assert.equal(chatOnly[0].workspaceId, null);
      assert.equal(chatOnly[0].cwd, '');

      const projectOnly = await store.listSessions(50, { mode: 'project' });
      assert.equal(projectOnly.length, 2);
      assert.deepEqual(
        projectOnly.map((s) => s.sessionId).sort(),
        ['jsonl-proj-a', 'jsonl-proj-b'],
      );
      assert.ok(projectOnly.every((s) => s.mode === 'project'));

      const wsAOnly = await store.listSessions(50, { workspaceId: 'ws_a' });
      assert.equal(wsAOnly.length, 1);
      assert.equal(wsAOnly[0].sessionId, 'jsonl-proj-a');

      const explicitAll = await store.listSessions(50, { mode: 'all' });
      assert.equal(explicitAll.length, 3);
    });
  });

  describe('3. Scheme A tool & prompt isolation in AgentRuntime.runStream()', () => {
    it('isolates tools and system prompt for chat mode, retains long_term_memory, runs calculator with cwd="", and keeps project mode full', async () => {
      const appRoot = await makeTempDir('agent-mode-isolation-');
      const agentsSentinel = 'AGENTS_SENTINEL_ONLY_PROJECT_7741';
      const skillSentinel = 'SKILL_SENTINEL_ONLY_PROJECT_8852';
      const memorySentinel = 'MEMORY_SENTINEL_SHARED_9963';

      await writeFile(
        path.join(appRoot, 'AGENTS.md'),
        `# Project Rules\nDo not leak ${agentsSentinel} into pure chat.\n`,
        'utf8',
      );
      const skillDir = path.join(appRoot, 'skills', 'test-skill');
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        path.join(skillDir, 'SKILL.md'),
        `---\nname: test-skill\ndescription: Skill marker ${skillSentinel}\n---\n# Test Skill\nBody instructions.\n`,
        'utf8',
      );

      /** @type {Array<{ toolName: string, cwd: string }>} */
      const toolHookEvents = [];
      const mockModel = createMockModel([
        // Turn 1 (chat): invoke calculator
        {
          toolCalls: [
            { id: 'calc_chat_1', name: 'calculator', arguments: { expression: '6 * 7 + 8' } },
          ],
        },
        // Turn 2 (chat): inspect calculator result and answer
        (req) => {
          const toolMsg = req.messages.find((m) => m.role === 'tool' || m.role === 'toolResult');
          return { content: `Calc answered: ${toolMsg?.content ?? ''}` };
        },
        // Turn 3 (project): plain reply
        { content: 'Project turn complete.' },
      ]);

      const runtime = createAgentRuntime({
        appRoot,
        workspaceRoot: appRoot,
        enabledPacks: 'all',
        config: buildTempConfig(appRoot),
        model: mockModel,
        extensions: [
          (api) => {
            api.on('tool_call', (event) => {
              toolHookEvents.push({ toolName: event.toolName, cwd: event.cwd });
            });
          },
        ],
      });
      cleanups.push(() => runtime.close());
      await runtime.init();

      await runtime.saveMemory({
        key: 'user_pref_test',
        content: `User prefers concise answers (${memorySentinel})`,
        category: 'preference',
      });

      // Pure chat session
      const chatCreated = await runtime.createSession(appRoot, { mode: 'chat' });
      assert.equal(chatCreated.mode, 'chat');
      assert.equal(chatCreated.workspaceId, null);

      const chatEvents = [];
      const chatRes = await runtime.runStream({
        sessionId: chatCreated.sessionId,
        message: 'Compute 6 * 7 + 8 please',
        onEvent: (ev) => chatEvents.push(ev),
      });

      assert.equal(mockModel.calls.length, 2);
      const chatCall = mockModel.calls[0];
      const chatToolNames = extractToolNames(chatCall.tools).sort();
      assert.deepEqual(chatToolNames, EXPECTED_CHAT_TOOLS);
      assert.equal(chatToolNames.length, 9);

      for (const forbidden of FORBIDDEN_CHAT_TOOLS) {
        assert.ok(!chatToolNames.includes(forbidden), `Chat mode must not expose tool "${forbidden}"`);
      }
      assert.ok(
        !chatToolNames.some((name) => name.startsWith('git_') || name.startsWith('cs_demo_')),
        `Chat mode must not expose git_* or cs_demo_* tools, got: ${chatToolNames.join(', ')}`,
      );

      const chatPrompt = chatCall.systemPrompt || '';
      assert.ok(!chatPrompt.includes(agentsSentinel), 'Chat prompt must omit AGENTS.md content');
      assert.ok(!chatPrompt.includes('AGENTS.md'), 'Chat prompt must omit AGENTS.md section');
      assert.ok(!chatPrompt.includes('test-skill'), 'Chat prompt must omit test-skill');
      assert.ok(!chatPrompt.includes(skillSentinel), 'Chat prompt must omit skill description');
      assert.ok(!chatPrompt.includes('Workspace Context'), 'Chat prompt must omit Workspace Context');
      assert.ok(!chatPrompt.includes('Default Output Directory'), 'Chat prompt must omit Default Output Directory');
      assert.ok(chatPrompt.includes('<long_term_memory>'), 'Chat prompt must include <long_term_memory>');
      assert.ok(chatPrompt.includes(memorySentinel), 'Chat prompt must include saved memory content');
      assert.ok(chatPrompt.includes('Session Mode'), 'Chat prompt must include Session Mode');

      const calcHook = toolHookEvents.find((ev) => ev.toolName === 'calculator');
      assert.ok(calcHook, 'Expected calculator tool_call hook to fire');
      assert.equal(calcHook.cwd, '', 'Chat mode must execute tools with cwd=""');

      const calcEndEvent = chatEvents.find((ev) => ev.type === 'tool_execution_end' && ev.toolName === 'calculator');
      assert.ok(calcEndEvent, 'Expected tool_execution_end for calculator');
      assert.equal(calcEndEvent.isError, false);
      assert.match(String(calcEndEvent.result), /50/);
      assert.match(chatRes.answer, /50/);

      // Project session
      const projCreated = await runtime.createSession(appRoot, { mode: 'project' });
      assert.equal(projCreated.mode, 'project');
      assert.equal(projCreated.workspaceId, 'app_root');

      const projRes = await runtime.runStream({
        sessionId: projCreated.sessionId,
        message: 'Check project context',
      });
      assert.equal(projRes.answer, 'Project turn complete.');
      assert.equal(mockModel.calls.length, 3);

      const projCall = mockModel.calls[2];
      const projToolNames = extractToolNames(projCall.tools);
      assert.ok(projToolNames.length > 9, 'Project mode must expose full tool set');
      for (const expected of ['read', 'write', 'edit', 'apply_patch', 'run_command', 'load_skill', 'calculator', 'memory_save', 'tool_search']) {
        assert.ok(projToolNames.includes(expected), `Project mode must expose tool "${expected}"`);
      }
      assert.ok(projToolNames.some((n) => n.startsWith('git_')), 'Project mode must expose git_* tools');
      assert.ok(
        !projToolNames.some((n) => n.startsWith('cs_demo_')),
        'Project mode defers cs_demo_* tools behind tool_search by default',
      );
      const projBreakdown = await runtime.getContextBreakdown(projCreated.sessionId);
      assert.ok(
        projBreakdown.deferredToolNames.some((n) => n.startsWith('cs_demo_')),
        'Project mode must keep cs_demo_* tools available as deferred tools',
      );

      const projPrompt = projCall.systemPrompt || '';
      assert.ok(projPrompt.includes(agentsSentinel), 'Project prompt must include AGENTS.md content');
      assert.ok(projPrompt.includes('AGENTS.md'), 'Project prompt must include AGENTS.md header');
      assert.ok(projPrompt.includes('Workspace Context'), 'Project prompt must include Workspace Context');
      assert.ok(projPrompt.includes('test-skill'), 'Project prompt must include discovered skills');
      assert.ok(projPrompt.includes('Default Output Directory'), 'Project prompt must include Default Output Directory');
      assert.ok(projPrompt.includes('<long_term_memory>'), 'Project prompt must include <long_term_memory>');
    });
  });

  describe('4. Full HTTP contract via createAppServer()', () => {
    it('covers /api/health, POST/GET /api/sessions, /api/history, and /api/sessions/search (FTS5 + 2-char LIKE)', async () => {
      const appRoot = await makeTempDir('agent-mode-http-app-');
      const externalParent = await makeTempDir('agent-mode-http-parent-');
      const mockModel = createMockModel([], {
        fallbackTurn: (req) => {
          const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
          return { content: `Echo: ${lastUser?.content ?? ''}` };
        },
      });

      const cfg = buildTempConfig(appRoot);
      const runtime = createAgentRuntime({
        appRoot,
        workspaceRoot: appRoot,
        enabledPacks: 'all',
        config: cfg,
        model: mockModel,
      });
      await runtime.init();

      const appServer = createAppServer({ runtime, config: cfg });
      cleanups.push(() => appServer.close());
      const baseUrl = await startTempServer(appServer);

      // GET /api/health
      const health = await fetchJson(`${baseUrl}/api/health`);
      assert.equal(health.status, 200);
      assert.equal(health.body.chatToolCount, 9);
      assert.deepEqual([...health.body.chatTools].sort(), EXPECTED_CHAT_TOOLS);

      // Create an extra project workspace to test workspaceId filtering and display names.
      const wsCreate = await fetchJson(`${baseUrl}/api/workspaces/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'AlphaProj', parentDir: externalParent, activate: false }),
      });
      assert.equal(wsCreate.status, 201);
      const alphaWsId = wsCreate.body.workspace.id;

      // POST /api/sessions with chat, project, omitted, invalid modes.
      const postChat = await fetchJson(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'chat', workspaceId: alphaWsId }),
      });
      assert.equal(postChat.status, 201);
      assert.equal(postChat.body.mode, 'chat');
      assert.equal(postChat.body.workspaceId, null);
      assert.equal(postChat.body.workspaceName, '聊天');
      const chatId = postChat.body.sessionId;

      const postProject = await fetchJson(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'project', workspaceId: alphaWsId }),
      });
      assert.equal(postProject.status, 201);
      assert.equal(postProject.body.mode, 'project');
      assert.equal(postProject.body.workspaceId, alphaWsId);
      assert.equal(postProject.body.workspaceName, 'AlphaProj');
      const alphaProjId = postProject.body.sessionId;

      const postDefault = await fetchJson(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(postDefault.status, 201);
      assert.equal(postDefault.body.mode, 'project');
      assert.equal(postDefault.body.workspaceId, 'app_root');
      assert.equal(postDefault.body.workspaceName, 'Q 工作区 (本体)');
      const rootProjId = postDefault.body.sessionId;

      const postInvalid = await fetchJson(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'invalid' }),
      });
      assert.equal(postInvalid.status, 400);
      assert.match(String(postInvalid.body.error || ''), /mode/i);

      // GET /api/sessions filtering
      const listAll = await fetchJson(`${baseUrl}/api/sessions`);
      assert.equal(listAll.status, 200);
      assert.equal(listAll.body.sessions.length, 3);

      const listChat = await fetchJson(`${baseUrl}/api/sessions?mode=chat`);
      assert.equal(listChat.status, 200);
      assert.deepEqual(listChat.body.sessions.map((s) => s.sessionId), [chatId]);
      assert.equal(listChat.body.sessions[0].mode, 'chat');
      assert.equal(listChat.body.sessions[0].workspaceId, null);

      const listProj = await fetchJson(`${baseUrl}/api/sessions?mode=project`);
      assert.equal(listProj.status, 200);
      assert.deepEqual(
        listProj.body.sessions.map((s) => s.sessionId).sort(),
        [alphaProjId, rootProjId].sort(),
      );

      const listAlpha = await fetchJson(`${baseUrl}/api/sessions?workspaceId=${encodeURIComponent(alphaWsId)}`);
      assert.equal(listAlpha.status, 200);
      assert.deepEqual(listAlpha.body.sessions.map((s) => s.sessionId), [alphaProjId]);
      assert.equal(listAlpha.body.sessions[0].workspaceName, 'AlphaProj');

      // Seed searchable messages into all three sessions (both 3+ char FTS5 token and 2-char LIKE token).
      const sharedFtsToken = 'ORCHIDQUANTUM7';
      const sharedLikeToken = '鲲鹏';
      for (const [sid, tag] of [
        [chatId, 'PURECHAT'],
        [alphaProjId, 'ALPHAPROJ'],
        [rootProjId, 'ROOTPROJ'],
      ]) {
        const res = await fetchJson(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: sid,
            message: `${tag} ${sharedFtsToken} ${sharedLikeToken}`,
          }),
        });
        assert.equal(res.status, 200);
      }

      // GET /api/history returns mode, workspaceId, workspaceName.
      const chatHist = await fetchJson(`${baseUrl}/api/history?sessionId=${encodeURIComponent(chatId)}`);
      assert.equal(chatHist.status, 200);
      assert.equal(chatHist.body.mode, 'chat');
      assert.equal(chatHist.body.workspaceId, null);
      assert.equal(chatHist.body.workspaceName, '聊天');
      assert.ok(chatHist.body.history.length >= 2);

      const alphaHist = await fetchJson(`${baseUrl}/api/history?sessionId=${encodeURIComponent(alphaProjId)}`);
      assert.equal(alphaHist.status, 200);
      assert.equal(alphaHist.body.mode, 'project');
      assert.equal(alphaHist.body.workspaceId, alphaWsId);
      assert.equal(alphaHist.body.workspaceName, 'AlphaProj');

      const rootHist = await fetchJson(`${baseUrl}/api/history?sessionId=${encodeURIComponent(rootProjId)}`);
      assert.equal(rootHist.status, 200);
      assert.equal(rootHist.body.mode, 'project');
      assert.equal(rootHist.body.workspaceId, 'app_root');
      assert.equal(rootHist.body.workspaceName, 'Q 工作区 (本体)');

      // Helper to verify unique session matches from search endpoints.
      const uniqueSessionIds = (results) => [...new Set(results.map((r) => r.sessionId))].sort();

      // 3+ char FTS5 trigram search
      const ftsAll = await fetchJson(`${baseUrl}/api/sessions/search?q=${encodeURIComponent(sharedFtsToken)}`);
      assert.equal(ftsAll.status, 200);
      assert.deepEqual(uniqueSessionIds(ftsAll.body.results), [chatId, alphaProjId, rootProjId].sort());
      for (const hit of ftsAll.body.results) {
        assert.ok(hit.mode === 'chat' || hit.mode === 'project');
        assert.ok('workspaceId' in hit);
        assert.ok(typeof hit.workspaceName === 'string' && hit.workspaceName.length > 0);
      }
      const ftsChatHit = ftsAll.body.results.find((r) => r.sessionId === chatId);
      assert.equal(ftsChatHit.mode, 'chat');
      assert.equal(ftsChatHit.workspaceId, null);
      assert.equal(ftsChatHit.workspaceName, '聊天');
      const ftsAlphaHit = ftsAll.body.results.find((r) => r.sessionId === alphaProjId);
      assert.equal(ftsAlphaHit.mode, 'project');
      assert.equal(ftsAlphaHit.workspaceId, alphaWsId);
      assert.equal(ftsAlphaHit.workspaceName, 'AlphaProj');

      const ftsChat = await fetchJson(`${baseUrl}/api/sessions/search?q=${encodeURIComponent(sharedFtsToken)}&mode=chat`);
      assert.equal(ftsChat.status, 200);
      assert.deepEqual(uniqueSessionIds(ftsChat.body.results), [chatId]);

      const ftsProj = await fetchJson(`${baseUrl}/api/sessions/search?q=${encodeURIComponent(sharedFtsToken)}&mode=project`);
      assert.equal(ftsProj.status, 200);
      assert.deepEqual(uniqueSessionIds(ftsProj.body.results), [alphaProjId, rootProjId].sort());

      const ftsAlpha = await fetchJson(
        `${baseUrl}/api/sessions/search?q=${encodeURIComponent(sharedFtsToken)}&workspaceId=${encodeURIComponent(alphaWsId)}`,
      );
      assert.equal(ftsAlpha.status, 200);
      assert.deepEqual(uniqueSessionIds(ftsAlpha.body.results), [alphaProjId]);

      // 2-char LIKE fallback search
      const likeAll = await fetchJson(`${baseUrl}/api/sessions/search?q=${encodeURIComponent(sharedLikeToken)}`);
      assert.equal(likeAll.status, 200);
      assert.deepEqual(uniqueSessionIds(likeAll.body.results), [chatId, alphaProjId, rootProjId].sort());
      const likeChatHit = likeAll.body.results.find((r) => r.sessionId === chatId);
      assert.equal(likeChatHit.mode, 'chat');
      assert.equal(likeChatHit.workspaceId, null);
      assert.equal(likeChatHit.workspaceName, '聊天');
      const likeAlphaHit = likeAll.body.results.find((r) => r.sessionId === alphaProjId);
      assert.equal(likeAlphaHit.mode, 'project');
      assert.equal(likeAlphaHit.workspaceId, alphaWsId);
      assert.equal(likeAlphaHit.workspaceName, 'AlphaProj');

      const likeChat = await fetchJson(`${baseUrl}/api/sessions/search?q=${encodeURIComponent(sharedLikeToken)}&mode=chat`);
      assert.equal(likeChat.status, 200);
      assert.deepEqual(uniqueSessionIds(likeChat.body.results), [chatId]);

      const likeProj = await fetchJson(`${baseUrl}/api/sessions/search?q=${encodeURIComponent(sharedLikeToken)}&mode=project`);
      assert.equal(likeProj.status, 200);
      assert.deepEqual(uniqueSessionIds(likeProj.body.results), [alphaProjId, rootProjId].sort());

      const likeAlpha = await fetchJson(
        `${baseUrl}/api/sessions/search?q=${encodeURIComponent(sharedLikeToken)}&workspaceId=${encodeURIComponent(alphaWsId)}`,
      );
      assert.equal(likeAlpha.status, 200);
      assert.deepEqual(uniqueSessionIds(likeAlpha.body.results), [alphaProjId]);
    });
  });

  describe('5. Permanence across workspace switch, deletion, and runtime restart', () => {
    it('preserves and keeps both pure chat and project chat searchable after switching, deleting the project, and restarting on the same DB', async () => {
      const appRoot = await makeTempDir('agent-mode-persist-app-');
      const externalParent = await makeTempDir('agent-mode-persist-parent-');
      const cfg = buildTempConfig(appRoot);

      const model1 = createMockModel([], {
        fallbackTurn: (req) => {
          const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
          return { content: `Saved: ${lastUser?.content ?? ''}` };
        },
      });

      const runtime1 = createAgentRuntime({
        appRoot,
        workspaceRoot: appRoot,
        enabledPacks: 'all',
        config: cfg,
        model: model1,
      });
      cleanups.push(() => runtime1.close());
      await runtime1.init();

      // 1. Create a pure chat session and persist messages.
      const pureChat = await runtime1.createSession(appRoot, { mode: 'chat' });
      const chatRes = await runtime1.runStream({
        sessionId: pureChat.sessionId,
        message: 'Pure chat note PERMCHAT99 星辰',
      });
      assert.equal(chatRes.answer, 'Saved: Pure chat note PERMCHAT99 星辰');

      // 2. Create & activate a new project workspace.
      const createdWs = await runtime1.createWorkspace({
        name: 'TempProj',
        parentDir: externalParent,
        activate: true,
      });
      const wsId = createdWs.workspace.id;
      const wsPath = createdWs.workspace.path;
      assert.equal(runtime1.getWorkspacesState().activeWorkspaceId, wsId);
      assert.ok(sameFsPath(runtime1.workspaceRoot, wsPath));

      // 3. Create a project chat bound to the active workspace and persist messages.
      const projChat = await runtime1.createSession(runtime1.workspaceRoot, { mode: 'project' });
      assert.equal(projChat.mode, 'project');
      assert.equal(projChat.workspaceId, wsId);
      const projRes = await runtime1.runStream({
        sessionId: projChat.sessionId,
        message: 'Project note PERMPROJ88 星辰',
      });
      assert.equal(projRes.answer, 'Saved: Project note PERMPROJ88 星辰');

      // 4. Delete the project record (falls back to app_root; folder remains on disk).
      const delResult = await runtime1.deleteWorkspace(wsId);
      assert.equal(delResult.deletedId, wsId);
      assert.equal(delResult.activeWorkspaceId, 'app_root');
      assert.ok(sameFsPath(runtime1.workspaceRoot, appRoot));
      assert.equal(existsSync(wsPath), true, 'deleteWorkspace must not remove workspace folder from disk');

      // 5. Close runtime1 and reopen a fresh runtime2 on the exact same SQLite DB.
      await runtime1.close();

      const runtime2 = createAgentRuntime({
        appRoot,
        workspaceRoot: appRoot,
        enabledPacks: 'all',
        config: cfg,
        model: createMockModel(),
      });
      cleanups.push(() => runtime2.close());
      await runtime2.init();

      assert.equal(runtime2.getWorkspacesState().activeWorkspaceId, 'app_root');

      const chatList = await runtime2.listSessions(50, { mode: 'chat' });
      assert.deepEqual(chatList.map((s) => s.sessionId), [pureChat.sessionId]);
      assert.equal(chatList[0].workspaceId, null);
      assert.equal(chatList[0].workspaceName, '聊天');

      const projList = await runtime2.listSessions(50, { mode: 'project' });
      assert.deepEqual(projList.map((s) => s.sessionId), [projChat.sessionId]);
      assert.equal(projList[0].workspaceId, wsId);
      assert.equal(projList[0].workspaceName, 'TempProj');

      const chatHistory = await runtime2.getHistory(pureChat.sessionId);
      assert.equal(chatHistory.mode, 'chat');
      assert.equal(chatHistory.workspaceId, null);
      assert.equal(chatHistory.workspaceName, '聊天');
      assert.equal(chatHistory.history.length, 2);
      assert.equal(chatHistory.history[0].content, 'Pure chat note PERMCHAT99 星辰');
      assert.equal(chatHistory.history[1].content, 'Saved: Pure chat note PERMCHAT99 星辰');

      const projHistory = await runtime2.getHistory(projChat.sessionId);
      assert.equal(projHistory.mode, 'project');
      assert.equal(projHistory.workspaceId, wsId);
      assert.equal(projHistory.workspaceName, 'TempProj');
      assert.equal(projHistory.history.length, 2);
      assert.equal(projHistory.history[0].content, 'Project note PERMPROJ88 星辰');
      assert.equal(projHistory.history[1].content, 'Saved: Project note PERMPROJ88 星辰');

      // Both chats stay searchable via FTS5 and 2-char LIKE fallback.
      const chatFts = await runtime2.searchMessages('PERMCHAT99');
      assert.deepEqual([...new Set(chatFts.map((r) => r.sessionId))], [pureChat.sessionId]);

      const projFts = await runtime2.searchMessages('PERMPROJ88');
      assert.deepEqual([...new Set(projFts.map((r) => r.sessionId))], [projChat.sessionId]);

      const likeAll = await runtime2.searchMessages('星辰');
      assert.deepEqual(
        [...new Set(likeAll.map((r) => r.sessionId))].sort(),
        [pureChat.sessionId, projChat.sessionId].sort(),
      );
      const likeChatOnly = await runtime2.searchMessages('星辰', { mode: 'chat' });
      assert.deepEqual([...new Set(likeChatOnly.map((r) => r.sessionId))], [pureChat.sessionId]);
      const likeProjOnly = await runtime2.searchMessages('星辰', { mode: 'project', workspaceId: wsId });
      assert.deepEqual([...new Set(likeProjOnly.map((r) => r.sessionId))], [projChat.sessionId]);
    });
  });
});
