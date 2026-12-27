import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { loadConfig } from '../src/config.js';
import {
  normalizeManualTitle,
  sanitizeGeneratedTitle,
  extractFirstUserSummaryInput,
  generateSessionTitle
} from '../src/runtime/session-title.js';
import { SessionTree } from '../src/runtime/session-tree.js';
import { openAppDatabase } from '../src/runtime/sqlite-db.js';
import { SqliteSessionStore } from '../src/runtime/sqlite-store.js';
import { JsonlSessionStore } from '../src/runtime/session-store.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

function parseSsePayloads(rawText) {
  return rawText
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data:'))
    .map((block) => JSON.parse(block.slice(5).trim()));
}

/**
 * Create a mock model that distinguishes title-generation calls (`reasoningEffort === 'off'` + title system prompt)
 * from normal chat calls, optionally gating title generation to test races.
 */
function createTitleAwareMockModel({
  titleText = '写小说 Agent 工作台设计',
  titleError = null,
  holdTitle = false,
  chatReply = '好的，我来帮你设计这个工作台。'
} = {}) {
  let chatCalls = 0;
  let titleCalls = 0;
  let lastTitleOpts = null;
  let releaseTitleGate = null;
  let titleStartedResolve = null;
  const titleStartedPromise = new Promise((resolve) => {
    titleStartedResolve = resolve;
  });

  return {
    get chatCalls() {
      return chatCalls;
    },
    get titleCalls() {
      return titleCalls;
    },
    get lastTitleOpts() {
      return lastTitleOpts;
    },
    waitForTitleStart: () => titleStartedPromise,
    releaseTitle: () => {
      if (releaseTitleGate) {
        releaseTitleGate();
        releaseTitleGate = null;
      }
    },
    async *stream(opts = {}) {
      const sys = String(opts.systemPrompt || '');
      const isTitleCall = sys.includes('generate concise conversation titles');
      if (isTitleCall) {
        titleCalls += 1;
        lastTitleOpts = opts;
        if (titleStartedResolve) {
          titleStartedResolve();
          titleStartedResolve = null;
        }
        if (holdTitle) {
          await new Promise((resolve) => {
            releaseTitleGate = resolve;
            opts.signal?.addEventListener('abort', resolve, { once: true });
            if (opts.signal?.aborted) resolve();
          });
          if (opts.signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
        }
        if (titleError) {
          throw titleError;
        }
        yield { type: 'text_delta', delta: titleText };
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: titleText,
            toolCalls: [],
            usage: null,
            stopReason: 'stop',
            timestamp: Date.now()
          }
        };
        return;
      }

      chatCalls += 1;
      yield { type: 'text_delta', delta: chatReply };
      yield {
        type: 'done',
        message: {
          role: 'assistant',
          content: chatReply,
          toolCalls: [],
          usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
          stopReason: 'stop',
          timestamp: Date.now()
        }
      };
    }
  };
}

describe('session-title helpers', () => {
  it('normalizes manual titles and strips control chars', () => {
    assert.equal(normalizeManualTitle('  重构\n\tSQLite\x07 持久化  '), '重构 SQLite 持久化');
    assert.equal(normalizeManualTitle('   \n\t  '), '');
    assert.equal(normalizeManualTitle('a'.repeat(80), 60).length, 60);
  });

  it('sanitizes LLM titles: strips think tags, prefixes, quotes, markdown, and trailing punctuation', () => {
    assert.equal(
      sanitizeGeneratedTitle('<think>先思考一下</think>\n标题：「写小说 Agent 工作台设计」。'),
      '写小说 Agent 工作台设计'
    );
    assert.equal(sanitizeGeneratedTitle('**Title:** "CS2 Demo Pipeline Fix!"'), 'CS2 Demo Pipeline Fix');
    assert.equal(sanitizeGeneratedTitle('- 1. 修复 CDP 连接超时问题？\n附加说明'), '修复 CDP 连接超时问题');
    assert.equal(sanitizeGeneratedTitle('Title:\nSQLite FTS5 Search'), 'SQLite FTS5 Search');
    assert.equal(sanitizeGeneratedTitle(';;;'), '');
    assert.equal(sanitizeGeneratedTitle('尚未配置 API Key。请点击底部模型名称按钮'), '');
    assert.equal(sanitizeGeneratedTitle('Model request failed (503)'), '');
    const longTitle = sanitizeGeneratedTitle('这是一个特别特别特别特别特别特别特别特别特别长的标题内容示例用于测试截断逻辑', 16);
    assert.equal(longTitle.length, 16);
    assert.ok(longTitle.endsWith('…'));
  });

  it('extracts first user message and attachment names from SessionTree', () => {
    const tree = SessionTree.create('sess-extract', process.cwd());
    tree.appendMessage({
      role: 'user',
      content: '请帮我分析这份架构图',
      attachments: [{ name: 'arch.png', mimeType: 'image/png', kind: 'image' }]
    });
    tree.appendMessage({ role: 'assistant', content: '好的' });
    tree.appendMessage({ role: 'user', content: '继续' });

    const extracted = extractFirstUserSummaryInput(tree);
    assert.equal(extracted.userText, '请帮我分析这份架构图');
    assert.deepEqual(extracted.attachmentNames, ['arch.png']);
  });

  it('generateSessionTitle uses reasoningEffort=off, tools=[], handles done fallback, and never throws', async () => {
    const seenOpts = [];
    const doneOnlyModel = {
      async *stream(opts) {
        seenOpts.push(opts);
        yield {
          type: 'done',
          message: { role: 'assistant', content: '「小说工作台设计」', toolCalls: [] }
        };
      }
    };

    const title = await generateSessionTitle({
      model: doneOnlyModel,
      userText: '你是一位资深 AI Agent 架构师，请帮我设计一个写小说 Agent 工作台'
    });
    assert.equal(title, '小说工作台设计');
    assert.equal(seenOpts.length, 1);
    assert.equal(seenOpts[0].reasoningEffort, 'off');
    assert.deepEqual(seenOpts[0].tools, []);

    const failingModel = {
      async *stream() {
        throw new Error('network down');
      }
    };
    const failedTitle = await generateSessionTitle({
      model: failingModel,
      userText: '测试容错'
    });
    assert.equal(failedTitle, null);
  });
});

describe('session title persistence (SQLite & JSONL)', () => {
  const dirs = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('migrates legacy SQLite databases missing title_source and enforces onlyIfAuto & saveTree preservation', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'q-title-sqlite-'));
    dirs.push(dir);
    const dbPath = path.join(dir, 'legacy.db');

    // Create a legacy sessions table without title_source.
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        cwd TEXT NOT NULL,
        parent_session_id TEXT,
        title TEXT NOT NULL DEFAULT '新对话',
        leaf_id TEXT,
        entry_count INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL DEFAULT 'project',
        workspace_id TEXT
      );
      INSERT INTO sessions (id, created_at, updated_at, cwd, title)
      VALUES ('legacy-1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '.', '很长的旧首句输入...');
    `);
    rawDb.close();

    const handle = openAppDatabase({ dbPath });
    try {
      const store = new SqliteSessionStore({ db: handle, cwd: dir });
      await store.init();

      const before = await store.listSessions(20);
      assert.equal(before[0].title, '很长的旧首句输入...');
      assert.equal(before[0].titleSource, 'auto');

      // LLM update succeeds when title_source === 'auto' and preserves updated_at.
      const llmRes = await store.updateTitle('legacy-1', '总结后的旧对话标题', {
        source: 'llm',
        onlyIfAuto: true
      });
      assert.equal(llmRes.updated, true);
      assert.equal(llmRes.title, '总结后的旧对话标题');
      assert.equal(llmRes.titleSource, 'llm');

      const afterLlm = await store.listSessions(20);
      assert.equal(afterLlm[0].updatedAt, '2026-01-01T00:00:00.000Z');
      assert.equal(afterLlm[0].titleSource, 'llm');

      // Second onlyIfAuto update is locked out once source is 'llm'.
      const blocked = await store.updateTitle('legacy-1', '不应该覆盖', {
        source: 'llm',
        onlyIfAuto: true
      });
      assert.equal(blocked.updated, false);
      assert.equal(blocked.reason, 'locked');

      // Manual rename always overrides 'llm'.
      const manualRes = await store.updateTitle('legacy-1', '我手动改的名字', {
        source: 'manual',
        onlyIfAuto: false
      });
      assert.equal(manualRes.updated, true);
      assert.equal(manualRes.titleSource, 'manual');

      // Stale auto tree saveTree must NOT clobber existing manual title.
      const staleTree = SessionTree.create('legacy-1', dir);
      staleTree.appendMessage({ role: 'user', content: '新的一条原始消息' });
      await store.saveTree(staleTree);

      const loaded = await store.load('legacy-1');
      assert.equal(loaded.getTitle(), '我手动改的名字');
      assert.equal(loaded.getTitleSource(), 'manual');

      // Fork preserves explicit title and titleSource.
      const forked = loaded.fork(loaded.getLeafId(), 'forked-1');
      assert.equal(forked.getTitle(), '我手动改的名字');
      assert.equal(forked.getTitleSource(), 'manual');
    } finally {
      handle.close();
    }
  });

  it('supports updateTitle and titleSource on JsonlSessionStore', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'q-title-jsonl-'));
    dirs.push(dir);
    const store = new JsonlSessionStore({ sessionDir: dir, cwd: dir });
    await store.init();

    const missing = await store.updateTitle('missing', '测试');
    assert.equal(missing.updated, false);
    assert.equal(missing.reason, 'not_found');

    const tree = SessionTree.create('jsonl-1', dir);
    tree.appendMessage({ role: 'user', content: '一段非常长的原始提示词内容' });
    await store.saveTree(tree);

    const llmRes = await store.updateTitle('jsonl-1', 'JSONL 自动标题', {
      source: 'llm',
      onlyIfAuto: true
    });
    assert.equal(llmRes.updated, true);
    assert.equal(llmRes.titleSource, 'llm');

    const locked = await store.updateTitle('jsonl-1', '覆盖尝试', {
      source: 'llm',
      onlyIfAuto: true
    });
    assert.equal(locked.updated, false);
    assert.equal(locked.reason, 'locked');

    const list = await store.listSessions(10);
    assert.equal(list[0].title, 'JSONL 自动标题');
    assert.equal(list[0].titleSource, 'llm');
  });
});

describe('AgentRuntime & HTTP Server auto-title + rename integration', () => {
  let cleanupFns = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn();
    }
  });

  it('generates and streams session_title on first turn, skips turn 2, and serves PATCH /api/sessions/:id/title', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'q-title-server-'));
    const dbPath = path.join(tempDir, 'q.db');
    const model = createTitleAwareMockModel({
      titleText: '写小说 Agent 工作台'
    });
    const config = loadConfig({
      port: 0,
      sessionStore: 'sqlite',
      sqliteDbPath: dbPath,
      sessionDir: path.join(tempDir, 'sessions'),
      enabledToolPacks: ['files']
    });
    const runtime = createAgentRuntime({
      config,
      model,
      autoTitle: true,
      workspaceRoot: REPO_ROOT,
      enabledPacks: ['files']
    });
    await runtime.init();
    const app = createAppServer({ runtime, config, publicDir: PUBLIC_DIR });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    cleanupFns.push(async () => {
      await app.close();
      await rm(tempDir, { recursive: true, force: true });
    });

    // 1. Send first message via SSE /api/chat/stream
    const chatRes = await fetch(`${baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-auto-1',
        message: '你是一位资深 AI Agent 架构师和全栈工程师。请帮我从零设计并实现一个【写小说 Agent 工作台】，重点解决长篇一致性问题。'
      })
    });
    assert.equal(chatRes.status, 200);
    const events = parseSsePayloads(await chatRes.text());
    const titleEvt = events.find((e) => e.type === 'session_title');
    assert.ok(titleEvt, 'expected session_title SSE event on first turn');
    assert.equal(titleEvt.sessionId, 'sess-auto-1');
    assert.equal(titleEvt.title, '写小说 Agent 工作台');
    assert.equal(titleEvt.titleSource, 'llm');
    assert.equal(model.titleCalls, 1);
    assert.equal(model.lastTitleOpts.reasoningEffort, 'off');

    // 2. GET /api/history & GET /api/sessions expose the summarized title
    const histRes = await fetch(`${baseUrl}/api/history?sessionId=sess-auto-1`);
    const histJson = await histRes.json();
    assert.equal(histJson.title, '写小说 Agent 工作台');
    assert.equal(histJson.titleSource, 'llm');

    const listRes = await fetch(`${baseUrl}/api/sessions`);
    const listJson = await listRes.json();
    const row = listJson.sessions.find((s) => s.sessionId === 'sess-auto-1');
    assert.equal(row.title, '写小说 Agent 工作台');
    assert.equal(row.titleSource, 'llm');

    // 3. Turn 2 must NOT re-trigger auto-title
    const turn2Res = await fetch(`${baseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-auto-1', message: '继续完善细节' })
    });
    assert.equal(turn2Res.status, 200);
    await turn2Res.text();
    assert.equal(model.titleCalls, 1);

    // 4. PATCH /api/sessions/:id/title renames manually and rejects blank titles
    const badRes = await fetch(`${baseUrl}/api/sessions/sess-auto-1/title`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '   ' })
    });
    assert.equal(badRes.status, 400);

    const renameRes = await fetch(`${baseUrl}/api/sessions/sess-auto-1/title`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '小说工作台 v2' })
    });
    assert.equal(renameRes.status, 200);
    const renameJson = await renameRes.json();
    assert.equal(renameJson.ok, true);
    assert.equal(renameJson.title, '小说工作台 v2');
    assert.equal(renameJson.titleSource, 'manual');

    // 5. Renaming a brand-new unpersisted session persists it with titleSource='manual'
    const brandNewRes = await fetch(`${baseUrl}/api/sessions/sess-brand-new/title`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '提前命名的会话' })
    });
    assert.equal(brandNewRes.status, 200);
    const brandNewHist = await (await fetch(`${baseUrl}/api/history?sessionId=sess-brand-new`)).json();
    assert.equal(brandNewHist.title, '提前命名的会话');
    assert.equal(brandNewHist.titleSource, 'manual');
  });

  it('does not let an in-flight auto-title overwrite a concurrent manual rename', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'q-title-race-'));
    const dbPath = path.join(tempDir, 'q.db');
    const model = createTitleAwareMockModel({
      titleText: '延迟返回的自动标题',
      holdTitle: true
    });
    const config = loadConfig({
      sessionStore: 'sqlite',
      sqliteDbPath: dbPath,
      sessionDir: path.join(tempDir, 'sessions'),
      enabledToolPacks: ['files']
    });
    const runtime = createAgentRuntime({
      config,
      model,
      autoTitle: true,
      workspaceRoot: REPO_ROOT,
      enabledPacks: ['files']
    });
    await runtime.init();

    cleanupFns.push(async () => {
      model.releaseTitle();
      await runtime.close();
      await rm(tempDir, { recursive: true, force: true });
    });

    const runPromise = runtime.runStream({
      sessionId: 'sess-race-1',
      message: '请帮我设计一个任务调度系统'
    });

    await model.waitForTitleStart();
    // User manually renames while auto-title LLM call is still in flight.
    const renamed = await runtime.renameSession('sess-race-1', '用户手动标题');
    assert.equal(renamed.title, '用户手动标题');
    assert.equal(renamed.titleSource, 'manual');

    model.releaseTitle();
    await runPromise;

    const hist = await runtime.getHistory('sess-race-1');
    assert.equal(hist.title, '用户手动标题');
    assert.equal(hist.titleSource, 'manual');
  });
});
