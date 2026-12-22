import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createRenderJobManager } from '../src/cs-demo/video-pipeline.js';
import { ExtensionHost } from '../src/runtime/extensions.js';
import { createMemoryExtension } from '../src/runtime/memory.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { SessionTree } from '../src/runtime/session-tree.js';
import { openAppDatabase } from '../src/runtime/sqlite-db.js';
import {
  createMemoryRepository,
  createRenderJobStore,
  SqliteSessionStore,
} from '../src/runtime/sqlite-store.js';
import { createAppServer } from '../src/server.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

/**
 * Create a clean temporary directory tracked for automatic cleanup in `afterEach`.
 * @param {Array<() => Promise<void> | void>} cleanups
 * @param {string} [prefix]
 */
async function makeTempDir(cleanups, prefix = 'agent-sqlite-test-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/**
 * Deterministic inline mock model conforming to Layer 1 `ModelClient`.
 */
function createMockModel() {
  return {
    async *stream({ messages }) {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      const reply = `Echo: ${lastUser?.content ?? ''}`;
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
 * Poll a condition until truthy or timeout expires.
 * @template T
 * @param {() => Promise<T> | T} fn
 * @param {{ timeoutMs?: number, intervalMs?: number, label?: string }} [options]
 * @returns {Promise<T>}
 */
async function waitFor(fn, { timeoutMs = 10000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

describe('SQLite persistence stack', () => {
  /** @type {Array<() => Promise<void> | void>} */
  let cleanups = [];

  afterEach(async () => {
    // Run cleanups in LIFO order so DB/server handles close before temp dir removal.
    const pending = cleanups.reverse();
    cleanups = [];
    for (const fn of pending) {
      await fn();
    }
  });

  describe('openAppDatabase', () => {
    it('enables WAL mode, enforces foreign keys, is schema-idempotent, supports :memory:, and closes idempotently', async () => {
      const dir = await makeTempDir(cleanups);
      const dbPath = path.join(dir, 'nested', 'q.db');

      const handle1 = openAppDatabase({ dbPath });
      cleanups.push(() => handle1.close());

      assert.equal(handle1.dbPath, dbPath);
      const walRow = handle1.db.prepare('PRAGMA journal_mode').get();
      assert.equal(String(walRow?.journal_mode).toLowerCase(), 'wal');
      const fkRow = handle1.db.prepare('PRAGMA foreign_keys').get();
      assert.equal(Number(fkRow?.foreign_keys), 1);

      const expectedTables = [
        'meta',
        'sessions',
        'session_entries',
        'session_entries_fts',
        'render_jobs',
        'memories',
        'memories_fts',
      ];
      const existingTables = new Set(
        handle1.db
          .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
          .all()
          .map((row) => row.name),
      );
      for (const name of expectedTables) {
        assert.ok(existingTables.has(name), `Expected table ${name} to exist`);
      }

      handle1.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').run('smoke', 'ok');
      handle1.close();
      // Calling close() again must be a safe no-op.
      assert.doesNotThrow(() => handle1.close());

      // Reopening the same file re-runs SCHEMA_SQL idempotently without losing data.
      const handle2 = openAppDatabase({ dbPath });
      cleanups.push(() => handle2.close());
      const persisted = handle2.db.prepare('SELECT v FROM meta WHERE k = ?').get('smoke');
      assert.equal(persisted?.v, 'ok');
      handle2.close();

      // In-memory database mode works and closes idempotently.
      const mem = openAppDatabase({ dbPath: ':memory:' });
      cleanups.push(() => mem.close());
      assert.equal(mem.dbPath, ':memory:');
      mem.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').run('mem_key', 'mem_val');
      assert.equal(mem.db.prepare('SELECT v FROM meta WHERE k = ?').get('mem_key')?.v, 'mem_val');
      mem.close();
      assert.doesNotThrow(() => mem.close());
    });
  });

  describe('SqliteSessionStore', () => {
    it('supports saveTree, load, exists, appendEntry (auto-create + title derivation), listSessions, and clearSession (including FTS cleanup)', async () => {
      const dbHandle = openAppDatabase({ dbPath: ':memory:' });
      cleanups.push(() => dbHandle.close());
      const store = new SqliteSessionStore({ db: dbHandle, cwd: '/tmp/ws' });
      await store.init();

      assert.equal(await store.exists('missing-session'), false);
      const emptyLoaded = await store.load('missing-session');
      assert.equal(emptyLoaded.getHeader().id, 'missing-session');
      assert.equal(emptyLoaded.entries.length, 0);
      assert.equal(await store.exists('missing-session'), false);

      // saveTree + load + exists
      const tree = SessionTree.create('sess-tree-1', '/tmp/ws');
      tree.appendMessage({ role: 'user', content: 'First saved question about Mirage', timestamp: 1000 });
      tree.appendMessage({ role: 'assistant', content: 'Sure, let us inspect Mirage.', timestamp: 1001 });
      await store.saveTree(tree);

      assert.equal(await store.exists('sess-tree-1'), true);
      const reloaded = await store.load('sess-tree-1');
      assert.equal(reloaded.entries.length, 2);
      assert.equal(reloaded.getLeafId(), tree.getLeafId());
      assert.equal(reloaded.getTitle(), 'First saved question about Mirage');

      // appendEntry auto-creates a missing session and derives title from first user message only.
      await store.appendEntry(
        'sess-auto-1',
        {
          id: 'e-u1',
          parentId: null,
          type: 'message',
          timestamp: 2000,
          message: { role: 'user', content: '分析一下这局的四杀高光' },
        },
        { header: { cwd: '/tmp/ws', createdAt: '2026-01-01T00:00:00.000Z' } },
      );
      await store.appendEntry('sess-auto-1', {
        id: 'e-a1',
        parentId: 'e-u1',
        type: 'message',
        timestamp: 2001,
        message: { role: 'assistant', content: '已定位到关键回合，准备导出视频。' },
      });
      await store.appendEntry('sess-auto-1', {
        id: 'e-u2',
        parentId: 'e-a1',
        type: 'message',
        timestamp: 2002,
        message: { role: 'user', content: '第二个问题不应该覆盖标题' },
      });
      // Label entry should NOT move leaf_id.
      await store.appendEntry('sess-auto-1', {
        id: 'e-lbl1',
        parentId: 'e-u2',
        type: 'label',
        timestamp: 2003,
        targetId: 'e-u2',
        label: 'important-bookmark',
      });

      const list = await store.listSessions(10);
      assert.equal(list.length, 2);
      const autoMeta = list.find((s) => s.sessionId === 'sess-auto-1');
      assert.ok(autoMeta);
      assert.equal(autoMeta.title, '分析一下这局的四杀高光');
      assert.equal(autoMeta.leafId, 'e-u2');
      assert.equal(autoMeta.entryCount, 4);

      assert.ok(store.searchMessages('四杀高光').length === 1);

      // clearSession removes session, entries, and FTS rows.
      await store.clearSession('sess-auto-1');
      assert.equal(await store.exists('sess-auto-1'), false);
      assert.equal(store.searchMessages('四杀高光').length, 0);
      const ftsLeft = dbHandle.db
        .prepare('SELECT COUNT(*) AS cnt FROM session_entries_fts WHERE session_id = ?')
        .get('sess-auto-1');
      assert.equal(Number(ftsLeft?.cnt), 0);
      const entryLeft = dbHandle.db
        .prepare('SELECT COUNT(*) AS cnt FROM session_entries WHERE session_id = ?')
        .get('sess-auto-1');
      assert.equal(Number(entryLeft?.cnt), 0);
    });

    it('searches English/Chinese FTS5 trigram, 2-char LIKE fallback, punctuation safety, LIKE wildcards, session scoping, and excludes base64/dataUrl blobs', async () => {
      const dbHandle = openAppDatabase({ dbPath: ':memory:' });
      cleanups.push(() => dbHandle.close());
      const store = new SqliteSessionStore({ db: dbHandle, cwd: '/tmp/ws' });
      await store.init();

      const pureBase64Blob = `UNIQUEBASE64BLOBMARKER${'QUJD'.repeat(180)}`;
      const dataUrlSecret = 'data:image/png;base64,UNIQUEDATAURLMARKERAAAAAAAAAAAAAAAAAAAA';

      const s1 = SessionTree.create('s1', '/tmp/ws');
      s1.appendMessage({
        role: 'user',
        content: 'Building a quantum compilation pipeline for CS2 demos',
        timestamp: 1000,
      });
      s1.appendMessage({
        role: 'assistant',
        content: '刚才完成了四杀高光回合的定位，AI 识别非常准确。',
        timestamp: 1001,
      });
      s1.appendMessage({
        role: 'user',
        content: 'Literal punctuation test: foo"bar-baz* ok',
        timestamp: 1002,
      });
      s1.appendMessage({
        role: 'user',
        content: 'Wildcard test: 100%_match ok and a% token',
        timestamp: 1003,
      });
      s1.appendMessage({
        role: 'user',
        content: [
          { type: 'text', text: 'Visible caption beside attachment' },
          { type: 'image_url', image_url: { url: dataUrlSecret } },
          { type: 'image', dataUrl: dataUrlSecret, base64: pureBase64Blob, alt: 'radar screenshot' },
        ],
        attachments: [
          { name: 'frame.png', dataUrl: dataUrlSecret, textContent: `prefix ${dataUrlSecret} suffix` },
        ],
        timestamp: 1004,
      });
      s1.appendMessage({
        role: 'assistant',
        content: pureBase64Blob,
        timestamp: 1005,
      });
      await store.saveTree(s1);

      const s2 = SessionTree.create('s2', '/tmp/ws');
      s2.appendMessage({
        role: 'user',
        content: 'Another session with quantum compilation pipeline',
        timestamp: 2000,
      });
      s2.appendMessage({
        role: 'user',
        content: 'Wildcard decoy: 100XXmatch ok and ab token',
        timestamp: 2001,
      });
      await store.saveTree(s2);

      // English FTS5 trigram match.
      const enHits = store.searchMessages('quantum compilation');
      assert.equal(enHits.length, 2);
      assert.equal(enHits[0].sessionId, 's2'); // newest first

      // sessionId scoping.
      const scopedHits = store.searchMessages('quantum compilation', { sessionId: 's1' });
      assert.equal(scopedHits.length, 1);
      assert.equal(scopedHits[0].sessionId, 's1');

      // Chinese FTS5 trigram match.
      const zhFtsHits = store.searchMessages('四杀高光');
      assert.equal(zhFtsHits.length, 1);
      assert.equal(zhFtsHits[0].sessionId, 's1');
      assert.match(zhFtsHits[0].snippet, /四杀高光/);

      // 2-char Chinese LIKE fallback.
      const zhShortHits = store.searchMessages('四杀');
      assert.equal(zhShortHits.length, 1);
      assert.equal(zhShortHits[0].sessionId, 's1');

      // 2-char ASCII case-insensitive LIKE fallback.
      const asciiShortHits = store.searchMessages('ai');
      assert.equal(asciiShortHits.length, 1);
      assert.equal(asciiShortHits[0].sessionId, 's1');

      // Punctuation / quotes / wildcard operator safety in FTS5.
      const punctHits = store.searchMessages('foo"bar-baz*');
      assert.equal(punctHits.length, 1);
      assert.equal(punctHits[0].sessionId, 's1');

      // LIKE wildcard escaping on both FTS5 path and forced LIKE fallback path (2-char token 'ok' / 'a%').
      const wcFtsHits = store.searchMessages('100%_match');
      assert.equal(wcFtsHits.length, 1);
      assert.equal(wcFtsHits[0].sessionId, 's1');

      const wcLikeHits = store.searchMessages('100%_match ok');
      assert.equal(wcLikeHits.length, 1);
      assert.equal(wcLikeHits[0].sessionId, 's1');

      const percentLikeHits = store.searchMessages('a%');
      assert.equal(percentLikeHits.length, 1);
      assert.equal(percentLikeHits[0].sessionId, 's1');

      // Empty query returns empty array.
      assert.deepEqual(store.searchMessages('   '), []);

      // Base64 and dataUrl payloads must NOT pollute search_text or FTS index.
      assert.equal(store.searchMessages('UNIQUEDATAURLMARKER').length, 0);
      assert.equal(store.searchMessages('UNIQUEBASE64BLOBMARKER').length, 0);
      assert.equal(store.searchMessages('Visible caption').length, 1);

      const indexedTexts = dbHandle.db
        .prepare('SELECT search_text FROM session_entries WHERE session_id = ?')
        .all('s1')
        .map((r) => r.search_text)
        .join('\n');
      assert.ok(!indexedTexts.includes('UNIQUEDATAURLMARKER'));
      assert.ok(!indexedTexts.includes('UNIQUEBASE64BLOBMARKER'));
      assert.ok(indexedTexts.includes('Visible caption beside attachment'));
      assert.ok(indexedTexts.includes('radar screenshot'));
    });

    it('migrates legacy .jsonl sessions idempotently without modifying or deleting source files and tolerates broken files', async () => {
      const legacyDir = await makeTempDir(cleanups, 'agent-legacy-jsonl-');
      const dbHandle = openAppDatabase({ dbPath: ':memory:' });
      cleanups.push(() => dbHandle.close());
      const store = new SqliteSessionStore({ db: dbHandle, sessionDir: legacyDir, cwd: legacyDir });
      await store.init();

      const t1 = SessionTree.create('legacy-1', legacyDir);
      t1.appendMessage({ role: 'user', content: 'Legacy English migration note', timestamp: 100 });
      t1.appendMessage({ role: 'assistant', content: 'Migrated successfully', timestamp: 101 });

      const t2 = SessionTree.create('legacy-2', legacyDir);
      t2.appendMessage({ role: 'user', content: '旧版会话里的四杀高光记录', timestamp: 200 });

      const file1 = path.join(legacyDir, 'legacy-1.jsonl');
      const file2 = path.join(legacyDir, 'legacy-2.jsonl');
      const brokenFile = path.join(legacyDir, 'broken.jsonl');
      const raw1 = t1.toJsonl();
      const raw2 = t2.toJsonl();
      const rawBroken = '{"type":"session","id":"bad"}\n{not valid json';

      await writeFile(file1, raw1, 'utf8');
      await writeFile(file2, raw2, 'utf8');
      await writeFile(brokenFile, rawBroken, 'utf8');

      // Non-existent dir is handled cleanly.
      const missingRes = store.migrateFromJsonlDir(path.join(legacyDir, 'does-not-exist'));
      assert.deepEqual(missingRes, { imported: 0, skipped: 0, errors: [] });

      // First migration imports both valid files and reports broken.jsonl error without crashing.
      const firstRun = store.migrateFromJsonlDir(legacyDir);
      assert.equal(firstRun.imported, 2);
      assert.equal(firstRun.skipped, 0);
      assert.equal(firstRun.errors.length, 1);
      assert.equal(firstRun.errors[0].file, 'broken.jsonl');

      assert.equal(await store.exists('legacy-1'), true);
      assert.equal(await store.exists('legacy-2'), true);
      assert.equal(store.searchMessages('四杀高光').length, 1);
      assert.equal(store.searchMessages('Legacy English').length, 1);

      // Second migration is strictly idempotent.
      const secondRun = store.migrateFromJsonlDir(legacyDir);
      assert.equal(secondRun.imported, 0);
      assert.equal(secondRun.skipped, 2);
      assert.equal(secondRun.errors.length, 1);
      assert.equal(secondRun.errors[0].file, 'broken.jsonl');

      // Source .jsonl files remain untouched and intact.
      assert.equal(await readFile(file1, 'utf8'), raw1);
      assert.equal(await readFile(file2, 'utf8'), raw2);
      assert.equal(await readFile(brokenFile, 'utf8'), rawBroken);
    });
  });

  describe('createRenderJobStore + createRenderJobManager', () => {
    it('recovers leftover queued/running jobs as interrupted with preserved params and no auto-execution on boot', async () => {
      const wsDir = await makeTempDir(cleanups, 'agent-jobs-ws-');
      const dbHandle = openAppDatabase({ dbPath: ':memory:' });
      cleanups.push(() => dbHandle.close());
      const jobStore = createRenderJobStore(dbHandle);

      const now = new Date().toISOString();
      const paramsQueued = { demoPath: 'missing-queued.dem', engine: 'radar', player: 'donk', minKills: 4 };
      const paramsRunning = { demoPath: 'missing-running.dem', engine: 'radar', player: 'zywoo', minKills: 3 };

      jobStore.upsertJob(
        {
          id: 'job_queued',
          status: 'queued',
          engine: 'radar',
          demoName: 'missing-queued.dem',
          player: 'donk',
          progress: 0,
          stage: 'queued',
          message: 'Queued before crash',
          createdAt: now,
        },
        paramsQueued,
      );
      jobStore.upsertJob(
        {
          id: 'job_running',
          status: 'running',
          engine: 'radar',
          demoName: 'missing-running.dem',
          player: 'zywoo',
          progress: 42,
          stage: 'render',
          message: 'Rendering before crash',
          createdAt: now,
        },
        paramsRunning,
      );

      const manager = createRenderJobManager({ workspaceRoot: wsDir, jobStore });

      const qJob = manager.getJob('job_queued');
      const rJob = manager.getJob('job_running');
      assert.equal(qJob?.status, 'interrupted');
      assert.equal(qJob?.canResume, true);
      assert.equal(rJob?.status, 'interrupted');
      assert.equal(rJob?.canResume, true);

      assert.deepEqual(jobStore.getJob('job_queued')?.params, paramsQueued);
      assert.deepEqual(jobStore.getJob('job_running')?.params, paramsRunning);

      // Verify NO auto-execution runs on boot.
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(manager.getJob('job_queued')?.status, 'interrupted');
      assert.equal(manager.getJob('job_running')?.status, 'interrupted');
    });

    it('re-queues interrupted jobs via resumeJob, rejects jobs without params cleanly, and clears terminal jobs from memory and SQLite', async () => {
      const wsDir = await makeTempDir(cleanups, 'agent-jobs-resume-');
      const dbHandle = openAppDatabase({ dbPath: ':memory:' });
      cleanups.push(() => dbHandle.close());
      const jobStore = createRenderJobStore(dbHandle);

      const now = new Date().toISOString();
      jobStore.upsertJob(
        {
          id: 'job_no_params',
          status: 'interrupted',
          engine: 'radar',
          demoName: 'orphan.dem',
          progress: 10,
          stage: 'interrupted',
          message: 'Interrupted without params',
          createdAt: now,
        },
        null,
      );
      jobStore.upsertJob(
        {
          id: 'job_resumable',
          status: 'interrupted',
          engine: 'radar',
          demoName: 'nonexistent-test.dem',
          player: 'donk',
          progress: 25,
          stage: 'interrupted',
          message: 'Interrupted with params',
          createdAt: now,
        },
        { demoPath: 'nonexistent-test.dem', engine: 'radar', player: 'donk' },
      );
      jobStore.upsertJob(
        {
          id: 'job_done',
          status: 'done',
          engine: 'radar',
          demoName: 'done.dem',
          progress: 100,
          stage: 'done',
          message: 'Finished',
          createdAt: now,
          finishedAt: now,
        },
        null,
      );
      jobStore.upsertJob(
        {
          id: 'job_cancelled',
          status: 'cancelled',
          engine: 'radar',
          demoName: 'cancelled.dem',
          progress: 15,
          stage: 'cancelled',
          message: 'Cancelled',
          createdAt: now,
          finishedAt: now,
        },
        null,
      );

      // Direct store clearTerminalJobs keeps active rows and deletes only terminal ones.
      jobStore.upsertJob(
        {
          id: 'job_active_temp',
          status: 'running',
          engine: 'radar',
          demoName: 'active.dem',
          progress: 50,
          stage: 'render',
          createdAt: now,
        },
        null,
      );
      assert.equal(jobStore.deleteJob('job_active_temp'), true);

      const manager = createRenderJobManager({ workspaceRoot: wsDir, jobStore });

      assert.equal(manager.resumeJob('does-not-exist'), null);
      assert.equal(manager.getJob('job_no_params')?.canResume, false);
      assert.throws(() => manager.resumeJob('job_no_params'), /no persisted parameters/i);

      // Resuming with a nonexistent .dem on engine: 'radar' queues and fails fast without launching CS2.
      const resumed = manager.resumeJob('job_resumable');
      assert.equal(resumed?.status, 'queued');
      assert.equal(resumed?.error, null);
      assert.equal(resumed?.finishedAt, null);

      const settled = await waitFor(() => {
        const j = manager.getJob('job_resumable');
        return j && j.status !== 'queued' && j.status !== 'running' ? j : null;
      }, { label: 'resumed job fast failure' });
      assert.equal(settled.status, 'error');
      assert.match(settled.error || '', /not found/i);

      // clearTerminalJobs removes done, error, cancelled, and interrupted from both memory and SQLite.
      const cleared = manager.clearTerminalJobs();
      assert.equal(cleared.removed, 4);
      assert.deepEqual(manager.listJobs(), []);
      assert.deepEqual(jobStore.listJobs(50), []);

      // Also confirm jobStore.clearTerminalJobs preserves queued/running rows while deleting terminal rows.
      jobStore.upsertJob({ id: 'keep_q', status: 'queued', engine: 'radar', demoName: 'k.dem', stage: 'queued', createdAt: now }, null);
      jobStore.upsertJob({ id: 'drop_e', status: 'error', engine: 'radar', demoName: 'd.dem', stage: 'error', createdAt: now }, null);
      assert.equal(jobStore.clearTerminalJobs(), 1);
      assert.deepEqual(jobStore.listJobs(10).map((j) => j.id), ['keep_q']);
    });
  });

  describe('createMemoryRepository + createMemoryExtension', () => {
    it('supports save (upsert on key), Chinese/English FTS5 + 2-char LIKE search, list, remove (by id and key), and bounded getPromptSummary', async () => {
      const dbHandle = openAppDatabase({ dbPath: ':memory:' });
      cleanups.push(() => dbHandle.close());
      const repo = createMemoryRepository(dbHandle);

      assert.equal(repo.getPromptSummary(), '');

      const m1 = repo.save({
        key: 'player_pref',
        content: '偏好使用 donk 视角导出四杀高光',
        category: 'cs_demo',
        tags: ['CS2', 'donk', 'cs2'],
        sourceSessionId: 's-init',
      });
      assert.equal(m1.key, 'player_pref');
      assert.deepEqual(m1.tags, ['CS2', 'donk']); // deduped case-insensitively

      // Upsert on same key preserves id & createdAt and refreshes FTS index.
      const m1Updated = repo.save({
        key: 'player_pref',
        content: '偏好使用 zywoo 视角导出五杀高光，并搭配 epic BGM',
        category: 'cs_demo',
        tags: ['CS2', 'zywoo'],
        sourceSessionId: 's-updated',
      });
      assert.equal(m1Updated.id, m1.id);
      assert.equal(m1Updated.createdAt, m1.createdAt);
      assert.equal(repo.search('四杀高光').length, 0);
      assert.equal(repo.search('五杀高光').length, 1);

      const m2 = repo.save({
        key: 'coding_style',
        content: 'Prefer concise JavaScript ES modules with zero external dependencies',
        category: 'preference',
        tags: ['node', 'AI'],
      });

      // FTS5 trigram (English + Chinese).
      assert.equal(repo.search('JavaScript ES modules').length, 1);
      assert.equal(repo.search('五杀高光').length, 1);

      // 2-char LIKE fallback (Chinese + ASCII case-insensitive).
      assert.equal(repo.search('五杀').length, 1);
      assert.equal(repo.search('ai').length, 1);
      assert.equal(repo.search('ai', { category: 'cs_demo' }).length, 0);

      // List filtering.
      assert.equal(repo.list().length, 2);
      assert.equal(repo.list({ category: 'preference' }).length, 1);

      // getPromptSummary includes key metadata and stays bounded <= 2000 chars.
      const summary = repo.getPromptSummary();
      assert.match(summary, /player_pref/);
      assert.match(summary, /coding_style/);
      assert.ok(summary.length <= 2000);

      for (let i = 0; i < 15; i += 1) {
        repo.save({
          key: `bulk_${i}`,
          content: `Long memory entry ${i}: ${'x'.repeat(250)}`,
          category: 'general',
        });
      }
      assert.ok(repo.getPromptSummary(20).length <= 2000);

      // remove by id and by key.
      const removedById = repo.remove(m2.id);
      assert.deepEqual(removedById, { deleted: true, id: m2.id, key: 'coding_style' });
      assert.equal(repo.search('JavaScript ES modules').length, 0);

      const removedByKey = repo.remove('player_pref');
      assert.deepEqual(removedByKey, { deleted: true, id: m1.id, key: 'player_pref' });
      assert.equal(repo.search('五杀高光').length, 0);

      const removedMissing = repo.remove('missing-id-or-key');
      assert.deepEqual(removedMissing, { deleted: false, id: null, key: null });
    });

    it('integrates all 4 tools and dynamic before_agent_start injection/removal with ExtensionHost', async () => {
      const dir = await makeTempDir(cleanups, 'agent-mem-ext-');
      const dbHandle = openAppDatabase({ dbPath: ':memory:' });
      cleanups.push(() => dbHandle.close());
      const memoryStore = createMemoryRepository(dbHandle);

      const host = new ExtensionHost({ cwd: dir });
      host.use(createMemoryExtension({ memoryStore, getSessionId: () => 'sess-ext-42' }));

      const toolNames = host.registry.list().map((t) => t.name).sort();
      assert.deepEqual(toolNames, ['memory_delete', 'memory_list', 'memory_save', 'memory_search']);
      assert.equal(host.getPromptSections().length, 0);

      // Empty content fails cleanly.
      const badSave = await host.registry.execute('memory_save', { content: '   ' });
      assert.equal(badSave.isError, true);

      // Save via tool.
      const saveRes = await host.registry.execute('memory_save', {
        key: 'steam_id',
        content: 'SteamID 76561198000000001，喜欢四杀高光剪辑',
        category: 'cs_demo',
        tags: ['steam', 'cs2'],
      });
      assert.equal(saveRes.isError, false);
      assert.equal(saveRes.details?.memory?.sourceSessionId, 'sess-ext-42');

      // List via tool.
      const listRes = await host.registry.execute('memory_list', { category: 'cs_demo' });
      assert.equal(listRes.isError, false);
      assert.equal(listRes.details?.count, 1);

      // Search via tool (Chinese + 2-char fallback).
      const searchRes = await host.registry.execute('memory_search', { query: '四杀' });
      assert.equal(searchRes.isError, false);
      assert.equal(searchRes.details?.count, 1);
      assert.match(searchRes.content, /76561198000000001/);

      // before_agent_start injects <long_term_memory> when memories exist.
      const injected = await host.emitHook('before_agent_start', { systemPrompt: 'Base system prompt.' });
      assert.match(injected.systemPrompt, /^Base system prompt\./);
      assert.match(injected.systemPrompt, /<long_term_memory>[\s\S]*76561198000000001[\s\S]*<\/long_term_memory>/);

      // Fresh host constructed with existing memories includes the initial prompt section.
      const host2 = new ExtensionHost({ cwd: dir });
      host2.use(createMemoryExtension({ memoryStore }));
      const initialSections = host2.getPromptSections();
      assert.equal(initialSections.length, 1);
      assert.equal(initialSections[0].id, 'long_term_memory');
      assert.match(initialSections[0].content, /76561198000000001/);

      // Delete via tool, then confirm deleting again errors.
      const delRes = await host.registry.execute('memory_delete', { idOrKey: 'steam_id' });
      assert.equal(delRes.isError, false);
      assert.equal(delRes.details?.removed, true);

      const delAgain = await host.registry.execute('memory_delete', { idOrKey: 'steam_id' });
      assert.equal(delAgain.isError, true);

      // before_agent_start removes <long_term_memory> block once memories are empty.
      const cleared = await host.emitHook('before_agent_start', { systemPrompt: injected.systemPrompt });
      assert.equal(cleared.systemPrompt, 'Base system prompt.');
      assert.ok(!cleared.systemPrompt.includes('<long_term_memory>'));
    });
  });

  describe('HTTP end-to-end with SQLite backend', () => {
    it('exposes health features, session FTS search, memory CRUD, and render job resume/clear endpoints', async () => {
      const tempRoot = await makeTempDir(cleanups, 'agent-sqlite-http-');
      const sessionDir = path.join(tempRoot, 'sessions');
      const sqliteDbPath = path.join(tempRoot, 'data', 'app.db');
      fs.mkdirSync(sessionDir, { recursive: true });

      const config = loadConfig({
        port: 0,
        sessionStore: 'sqlite',
        sqliteDbPath,
        sessionDir,
        workspaceRoot: tempRoot,
        enabledToolPacks: ['files', 'data'],
      });
      const runtime = createAgentRuntime({
        config,
        model: createMockModel(),
        workspaceRoot: tempRoot,
        enabledPacks: ['files', 'data'],
      });
      await runtime.init();
      const app = createAppServer({ runtime, config, publicDir: PUBLIC_DIR });
      await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
      cleanups.push(async () => {
        await app.close();
        runtime.dbHandle?.close?.();
      });

      const { port } = app.server.address();
      const baseUrl = `http://127.0.0.1:${port}`;

      // GET /api/health
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.sessionStore, 'sqlite');
      assert.equal(health.sqliteDbPath, sqliteDbPath);
      assert.equal(health.features?.ftsSearch, true);
      assert.equal(health.features?.memory, true);
      assert.equal(health.features?.persistentJobs, true);

      // Seed chat messages (English + Chinese) and test GET /api/sessions/search.
      const createRes = await fetch(`${baseUrl}/api/sessions`, { method: 'POST' });
      assert.equal(createRes.status, 201);
      const { sessionId } = await createRes.json();

      const chat1 = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, message: '记录这局 Mirage 的四杀高光' }),
      });
      assert.equal(chat1.status, 200);

      const chat2 = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, message: 'Quantum compiler architecture summary' }),
      });
      assert.equal(chat2.status, 200);

      const zhSearch = await (await fetch(`${baseUrl}/api/sessions/search?q=${encodeURIComponent('四杀高光')}`)).json();
      assert.ok(zhSearch.results.length >= 1);
      assert.ok(zhSearch.results.some((r) => r.sessionId === sessionId && r.snippet.includes('四杀高光')));

      const zhShortSearch = await (await fetch(`${baseUrl}/api/sessions/search?q=${encodeURIComponent('四杀')}`)).json();
      assert.ok(zhShortSearch.results.length >= 1);

      const enSearch = await (await fetch(`${baseUrl}/api/sessions/search?q=${encodeURIComponent('Quantum compiler')}`)).json();
      assert.ok(enSearch.results.length >= 1);
      assert.ok(enSearch.results.some((r) => r.sessionId === sessionId));

      // Memory CRUD: empty content -> 400.
      const badMemRes = await fetch(`${baseUrl}/api/memories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'empty_one', content: '   ' }),
      });
      assert.equal(badMemRes.status, 400);

      // POST /api/memories (201) -> GET /api/memories -> GET /api/memories/search -> DELETE (200) -> DELETE (404).
      const postMemRes = await fetch(`${baseUrl}/api/memories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'preferred_map',
          content: 'Favorite CS2 map is Mirage 四杀高光专用图',
          category: 'cs_demo',
          tags: ['mirage', 'cs2'],
        }),
      });
      assert.equal(postMemRes.status, 201);
      const postedMem = await postMemRes.json();
      assert.equal(postedMem.ok, true);
      assert.equal(postedMem.memory?.key, 'preferred_map');

      const listMem = await (await fetch(`${baseUrl}/api/memories`)).json();
      assert.equal(listMem.memories.length, 1);
      assert.equal(listMem.memories[0].key, 'preferred_map');

      const searchMemZh = await (await fetch(`${baseUrl}/api/memories/search?q=${encodeURIComponent('四杀高光')}`)).json();
      assert.equal(searchMemZh.memories.length, 1);

      const searchMemEn = await (await fetch(`${baseUrl}/api/memories/search?q=${encodeURIComponent('Mirage')}`)).json();
      assert.equal(searchMemEn.memories.length, 1);

      const delMem1 = await fetch(`${baseUrl}/api/memories/preferred_map`, { method: 'DELETE' });
      assert.equal(delMem1.status, 200);
      const delBody = await delMem1.json();
      assert.equal(delBody.ok, true);
      assert.equal(delBody.deleted, true);

      const delMem2 = await fetch(`${baseUrl}/api/memories/preferred_map`, { method: 'DELETE' });
      assert.equal(delMem2.status, 404);

      // Seed render jobs before first /api/cs-demo/* call so the router hydrates them cleanly.
      const now = new Date().toISOString();
      runtime.renderJobStore.upsertJob(
        {
          id: 'http_interrupted_job',
          status: 'interrupted',
          engine: 'radar',
          demoName: 'nonexistent-http.dem',
          player: 'donk',
          progress: 20,
          stage: 'interrupted',
          message: 'Interrupted before restart',
          createdAt: now,
        },
        { demoPath: 'nonexistent-http.dem', engine: 'radar', player: 'donk' },
      );
      runtime.renderJobStore.upsertJob(
        {
          id: 'http_done_job',
          status: 'done',
          engine: 'radar',
          demoName: 'finished.dem',
          progress: 100,
          stage: 'done',
          message: 'Done',
          createdAt: now,
          finishedAt: now,
        },
        null,
      );

      // POST /api/cs-demo/jobs/:id/resume on missing job -> 404.
      const resumeMissing = await fetch(`${baseUrl}/api/cs-demo/jobs/missing-job-id/resume`, {
        method: 'POST',
      });
      assert.equal(resumeMissing.status, 404);

      // POST /api/cs-demo/jobs/:id/resume on interrupted job (engine: 'radar', nonexistent .dem) -> 202.
      const resumeOk = await fetch(`${baseUrl}/api/cs-demo/jobs/http_interrupted_job/resume`, {
        method: 'POST',
      });
      assert.equal(resumeOk.status, 202);
      const resumedBody = await resumeOk.json();
      assert.equal(resumedBody.job?.status, 'queued');

      // Wait for fast radar missing-demo failure before clearing and closing.
      await waitFor(async () => {
        const res = await fetch(`${baseUrl}/api/cs-demo/jobs/http_interrupted_job`);
        if (res.status !== 200) return false;
        const { job } = await res.json();
        return job && job.status !== 'queued' && job.status !== 'running';
      }, { label: 'HTTP resumed job completion' });

      // DELETE /api/cs-demo/jobs clears both terminal jobs (done + error).
      const clearJobsRes = await fetch(`${baseUrl}/api/cs-demo/jobs`, { method: 'DELETE' });
      assert.equal(clearJobsRes.status, 200);
      assert.deepEqual(await clearJobsRes.json(), { ok: true, removed: 2 });

      const remainingJobs = await (await fetch(`${baseUrl}/api/cs-demo/jobs`)).json();
      assert.deepEqual(remainingJobs.jobs, []);
      assert.deepEqual(runtime.renderJobStore.listJobs(50), []);
    });
  });
});
