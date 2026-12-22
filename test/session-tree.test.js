import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SessionTree } from '../src/runtime/session-tree.js';
import {
  JsonlSessionStore,
  sanitizeSessionId
} from '../src/runtime/session-store.js';

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'agent-session-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('SessionTree', () => {
  it('creates a v3 header and chains parentId across appended messages', () => {
    const tree = SessionTree.create('sess-1', '/workspace/demo');
    const header = tree.getHeader();
    assert.equal(header.type, 'session');
    assert.equal(header.version, 3);
    assert.equal(header.id, 'sess-1');
    assert.equal(header.cwd, '/workspace/demo');
    assert.equal(tree.getLeafId(), null);

    const e1 = tree.appendMessage({ role: 'user', content: 'Hello world' });
    const e2 = tree.appendMessage({ role: 'assistant', content: 'Hi there!', toolCalls: [] });
    const e3 = tree.appendMessage({ role: 'user', content: 'Follow up question' });

    assert.equal(e1.parentId, null);
    assert.equal(e2.parentId, e1.id);
    assert.equal(e3.parentId, e2.id);
    assert.equal(tree.getLeafId(), e3.id);

    const branch = tree.getBranch();
    assert.deepEqual(branch.map((e) => e.id), [e1.id, e2.id, e3.id]);
    assert.equal(tree.getTitle(), 'Hello world');
  });

  it('preserves both branches independently when switching leaf with setLeaf', () => {
    const tree = SessionTree.create('sess-branch', '/tmp');
    const u1 = tree.appendMessage({ role: 'user', content: 'Root prompt' });
    const a1 = tree.appendMessage({ role: 'assistant', content: 'Root answer', toolCalls: [] });

    // Branch A
    const u2a = tree.appendMessage({ role: 'user', content: 'Branch A question' });
    const a2a = tree.appendMessage({ role: 'assistant', content: 'Branch A answer', toolCalls: [] });

    // Switch back to a1 and create Branch B
    tree.setLeaf(a1.id);
    const u2b = tree.appendMessage({ role: 'user', content: 'Branch B question' });
    const a2b = tree.appendMessage({ role: 'assistant', content: 'Branch B answer', toolCalls: [] });

    assert.equal(u2a.parentId, a1.id);
    assert.equal(u2b.parentId, a1.id);

    const ctxB = tree.buildContext();
    assert.deepEqual(
      ctxB.messages.map((m) => m.content),
      ['Root prompt', 'Root answer', 'Branch B question', 'Branch B answer']
    );

    tree.setLeaf(a2a.id);
    const ctxA = tree.buildContext();
    assert.deepEqual(
      ctxA.messages.map((m) => m.content),
      ['Root prompt', 'Root answer', 'Branch A question', 'Branch A answer']
    );

    // Total tree retains all entries from both branches.
    assert.equal(tree.getTree().entries.length, 6);
    assert.equal(tree.getBranch(u1.id).length, 1);
    assert.equal(tree.getBranch(a2b.id).length, 4);

    assert.throws(() => tree.setLeaf('nonexistent-id'), /not found/i);
  });

  it('appendLabel does not move leafId and is excluded from buildContext', () => {
    const tree = SessionTree.create('sess-label', '/tmp');
    const u1 = tree.appendMessage({ role: 'user', content: 'First' });
    const a1 = tree.appendMessage({ role: 'assistant', content: 'Second', toolCalls: [] });

    const label = tree.appendLabel(u1.id, 'checkpoint-1');
    assert.equal(label.type, 'label');
    assert.equal(label.targetId, u1.id);
    assert.equal(tree.getLeafId(), a1.id);

    // Next message still attaches to a1, not the label.
    const u2 = tree.appendMessage({ role: 'user', content: 'Third' });
    assert.equal(u2.parentId, a1.id);

    const ctx = tree.buildContext();
    assert.deepEqual(ctx.messages.map((m) => m.content), ['First', 'Second', 'Third']);
  });

  it('supports appendCustom and fork into an independent session tree', () => {
    const tree = SessionTree.create('sess-src', '/work');
    const u1 = tree.appendMessage({ role: 'user', content: 'Start' });
    const c1 = tree.appendCustom('metrics', { latencyMs: 42 });
    const a1 = tree.appendMessage({ role: 'assistant', content: 'Middle', toolCalls: [] });
    tree.appendMessage({ role: 'user', content: 'Should not be in fork' });

    assert.equal(c1.type, 'custom');
    assert.equal(c1.customType, 'metrics');
    assert.deepEqual(c1.data, { latencyMs: 42 });

    const forked = tree.fork(a1.id, 'sess-fork');
    assert.equal(forked.getHeader().id, 'sess-fork');
    assert.equal(forked.getHeader().parentSessionId, 'sess-src');
    assert.equal(forked.getHeader().cwd, '/work');
    assert.equal(forked.entries.length, 3);

    // IDs are remapped so fork is independent of source tree.
    const origIds = new Set([u1.id, c1.id, a1.id]);
    for (const entry of forked.entries) {
      assert.equal(origIds.has(entry.id), false);
    }
    const forkBranch = forked.getBranch();
    assert.equal(forkBranch[0].parentId, null);
    assert.equal(forkBranch[1].parentId, forkBranch[0].id);
    assert.equal(forkBranch[2].parentId, forkBranch[1].id);
    assert.deepEqual(
      forked.buildContext().messages.map((m) => m.content),
      ['Start', 'Middle']
    );
  });

  it('compact picks a safe firstKeptEntryId that never splits tool pairs and buildContext emits summary + tail', () => {
    const tree = SessionTree.create('sess-compact', '/tmp');
    tree.appendMessage({ role: 'user', content: 'Turn 1 user' });
    tree.appendMessage({ role: 'assistant', content: 'Turn 1 answer', toolCalls: [] });
    tree.appendMessage({ role: 'user', content: 'Turn 2 user' });
    tree.appendMessage({ role: 'assistant', content: 'Turn 2 answer', toolCalls: [] });

    // Turn 3 has an assistant tool call followed by two tool results.
    const callEntry = tree.appendMessage({
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'c1', name: 'read', arguments: { path: 'a.txt' } },
        { id: 'c2', name: 'read', arguments: { path: 'b.txt' } }
      ]
    });
    tree.appendMessage({
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'read',
      content: 'alpha',
      isError: false
    });
    tree.appendMessage({
      role: 'toolResult',
      toolCallId: 'c2',
      toolName: 'read',
      content: 'beta',
      isError: false
    });
    tree.appendMessage({ role: 'assistant', content: 'Final answer after tools', toolCalls: [] });

    // keepRecent = 3 lands directly inside the toolResult messages!
    const compaction = tree.compact({ keepRecent: 3 });
    assert.ok(compaction, 'expected compaction entry to be created');
    assert.equal(compaction.type, 'compaction');
    assert.equal(compaction.firstKeptEntryId, callEntry.id);
    assert.ok(compaction.summary.includes('Compressed 4 earlier messages'));

    const ctx = tree.buildContext();
    assert.equal(ctx.compactionEntry.id, compaction.id);
    assert.equal(ctx.messages[0].role, 'compactionSummary');
    assert.equal(ctx.messages[0].summary, compaction.summary);

    // Kept tail must start with the assistant toolCalls message and retain both tool results.
    const tail = ctx.messages.slice(1);
    assert.equal(tail[0].role, 'assistant');
    assert.equal(tail[0].toolCalls.length, 2);
    assert.equal(tail[1].role, 'toolResult');
    assert.equal(tail[1].toolCallId, 'c1');
    assert.equal(tail[2].role, 'toolResult');
    assert.equal(tail[2].toolCallId, 'c2');
    assert.equal(tail[3].role, 'assistant');
    assert.equal(tail[3].content, 'Final answer after tools');
  });

  it('round-trips through toJsonl and fromJsonl', () => {
    const tree = SessionTree.create('sess-jsonl', '/proj');
    const u1 = tree.appendMessage({ role: 'user', content: 'Line 1\nLine 2' });
    const a1 = tree.appendMessage({
      role: 'assistant',
      content: 'Calling tool',
      toolCalls: [{ id: 'tc_1', name: 'calculator', arguments: { expression: '2+2' } }]
    });
    const t1 = tree.appendMessage({
      role: 'toolResult',
      toolCallId: 'tc_1',
      toolName: 'calculator',
      content: '{"result":4}',
      isError: false
    });
    tree.appendLabel(u1.id, 'start');
    tree.appendCustom('meta', { ok: true });
    tree.setLeaf(a1.id);
    tree.appendMessage({ role: 'user', content: 'Alt branch' });

    const jsonl = tree.toJsonl();
    const restored = SessionTree.fromJsonl(jsonl);

    assert.deepEqual(restored.getHeader(), tree.getHeader());
    assert.equal(restored.entries.length, tree.entries.length);
    assert.equal(restored.getEntry(t1.id).message.toolCallId, 'tc_1');
    assert.equal(restored.getBranch().at(-1).message.content, 'Alt branch');
    assert.equal(restored.getBranch(t1.id).at(-1).message.toolCallId, 'tc_1');
  });

  it('migrates legacy flat OpenAI messages array preserving tool pairs', () => {
    const legacy = [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'What is 6*7?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_42',
            type: 'function',
            function: { name: 'calculator', arguments: '{"expression":"6*7"}' }
          }
        ]
      },
      {
        role: 'tool',
        tool_call_id: 'call_42',
        content: '{"result":42}'
      },
      { role: 'assistant', content: 'The answer is 42.' }
    ];

    const tree = SessionTree.fromLegacyMessages('legacy-1', legacy, '/legacy');
    const { messages } = tree.buildContext();

    // System message is stripped; remaining 4 entries preserve pairing and decoded args.
    assert.equal(messages.length, 4);
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[1].role, 'assistant');
    assert.equal(messages[1].toolCalls[0].id, 'call_42');
    assert.equal(messages[1].toolCalls[0].name, 'calculator');
    assert.deepEqual(messages[1].toolCalls[0].arguments, { expression: '6*7' });
    assert.equal(messages[2].role, 'toolResult');
    assert.equal(messages[2].toolCallId, 'call_42');
    assert.equal(messages[2].toolName, 'calculator');
    assert.equal(messages[3].role, 'assistant');
    assert.equal(messages[3].content, 'The answer is 42.');
  });
});

describe('JsonlSessionStore', () => {
  it('appends entries incrementally, reloads across instances, lists, and clears sessions', async () => {
    await withTempDir(async (sessionDir) => {
      const store1 = new JsonlSessionStore({ sessionDir, cwd: '/app' });
      await store1.init();

      const tree = SessionTree.create('session-alpha', '/app');
      const e1 = tree.appendMessage({ role: 'user', content: 'First message' });
      const e2 = tree.appendMessage({ role: 'assistant', content: 'First reply', toolCalls: [] });

      await store1.appendEntry('session-alpha', e1, { header: tree.getHeader() });
      await store1.appendEntry('session-alpha', e2);

      // Verify append-only JSONL format: 1 header + 2 entry lines.
      const files = await readdir(sessionDir);
      assert.deepEqual(files, ['session-alpha.jsonl']);
      const raw = await readFile(path.join(sessionDir, 'session-alpha.jsonl'), 'utf8');
      const lines = raw.trim().split('\n');
      assert.equal(lines.length, 3);
      assert.equal(JSON.parse(lines[0]).type, 'session');
      assert.equal(JSON.parse(lines[1]).id, e1.id);
      assert.equal(JSON.parse(lines[2]).id, e2.id);

      // Reload from a brand new store instance.
      const store2 = new JsonlSessionStore({ sessionDir, cwd: '/app' });
      const reloaded = await store2.load('session-alpha');
      assert.equal(reloaded.getLeafId(), e2.id);
      assert.equal(reloaded.entries.length, 2);

      // Add a second session and verify listSessions.
      const treeB = SessionTree.create('session-beta', '/app');
      treeB.appendMessage({ role: 'user', content: 'Beta hello' });
      await store2.saveTree(treeB);

      const list = await store2.listSessions(10);
      assert.equal(list.length, 2);
      const ids = new Set(list.map((s) => s.sessionId));
      assert.ok(ids.has('session-alpha'));
      assert.ok(ids.has('session-beta'));
      assert.equal(list.find((s) => s.sessionId === 'session-beta').title, 'Beta hello');

      // Clear session-alpha and confirm removal.
      await store2.clearSession('session-alpha');
      assert.equal(await store2.exists('session-alpha'), false);
      assert.equal((await store2.listSessions(10)).length, 1);
    });
  });

  it('sanitizes sessionId against path traversal attempts', async () => {
    await withTempDir(async (sessionDir) => {
      const parentDir = path.dirname(sessionDir);
      const traversalId = '../../evil/../../../escape';
      const safe = sanitizeSessionId(traversalId);
      assert.ok(!safe.includes('..'));
      assert.ok(!safe.includes('/'));
      assert.ok(!safe.includes('\\'));

      const store = new JsonlSessionStore({ sessionDir, cwd: '/app' });
      const tree = SessionTree.create(traversalId, '/app');
      const e1 = tree.appendMessage({ role: 'user', content: 'Stay inside sessionDir' });
      await store.appendEntry(traversalId, e1, { header: tree.getHeader() });

      // Must reside strictly inside sessionDir and NOT escape to parentDir.
      const files = await readdir(sessionDir);
      assert.equal(files.length, 1);
      assert.ok(files[0].endsWith('.jsonl'));
      const resolvedFile = path.resolve(sessionDir, files[0]);
      assert.ok(resolvedFile.startsWith(path.resolve(sessionDir) + path.sep));
      assert.notEqual(path.dirname(resolvedFile), parentDir);
    });
  });
});
