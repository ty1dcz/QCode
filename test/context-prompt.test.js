import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  createUserMessage,
  createAssistantMessage,
  createToolResultMessage,
  createCompactionSummaryMessage,
  createCustomMessage
} from '../src/ai/types.js';
import {
  defaultConvertToLlm,
  createCompactingTransform,
  sanitizeToolPairs,
  estimateTokens
} from '../src/core/context.js';
import { loadContextFiles, assembleSystemPrompt } from '../src/runtime/prompt-loader.js';

/**
 * Helper to verify no toolResult message in a list lacks its owning assistant.toolCalls.
 * @param {Array<any>} messages
 */
function assertNoOrphanedToolResults(messages) {
  let pending = new Set();
  for (const msg of messages) {
    if (msg.role === 'assistant') {
      pending = new Set((msg.toolCalls || []).map((c) => c.id));
    } else if (msg.role === 'toolResult') {
      assert.equal(
        pending.has(msg.toolCallId),
        true,
        `Orphaned toolResult for callId=${msg.toolCallId}`
      );
      pending.delete(msg.toolCallId);
    } else if (msg.role === 'user' || msg.role === 'compactionSummary' || msg.role === 'system') {
      pending.clear();
    }
  }
}

describe('defaultConvertToLlm', () => {
  test('maps canonical messages and drops display-only custom entries', () => {
    const messages = [
      createUserMessage('Hello'),
      createAssistantMessage({
        content: 'Calling tool',
        toolCalls: [{ id: 'c1', name: 'read', arguments: { path: 'a.js' } }]
      }),
      createToolResultMessage({
        toolCallId: 'c1',
        toolName: 'read',
        content: 'file body'
      }),
      createCompactionSummaryMessage({
        summary: 'Earlier we discussed X.',
        tokensBefore: 500
      }),
      createCustomMessage({ customType: 'banner', content: 'hidden', displayOnly: true }),
      createCustomMessage({ customType: 'default_custom', content: 'also hidden', display: true }),
      createCustomMessage({ customType: 'injected', content: 'keep me', includeInLlm: true }),
      createAssistantMessage({ content: 'All done.' })
    ];

    const wire = defaultConvertToLlm(messages);
    assert.deepEqual(wire, [
      { role: 'user', content: 'Hello' },
      {
        role: 'assistant',
        content: 'Calling tool',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'read', arguments: '{"path":"a.js"}' }
          }
        ]
      },
      { role: 'tool', tool_call_id: 'c1', content: 'file body' },
      { role: 'user', content: '[Context Summary]\nEarlier we discussed X.' },
      { role: 'user', content: 'keep me' },
      { role: 'assistant', content: 'All done.' }
    ]);
  });
});

describe('sanitizeToolPairs and createCompactingTransform', () => {
  test('sanitizeToolPairs removes orphaned toolResult messages at head and middle', () => {
    const input = [
      createToolResultMessage({ toolCallId: 'orphan_head', toolName: 'x', content: 'bad' }),
      createUserMessage('hi'),
      createToolResultMessage({ toolCallId: 'orphan_mid', toolName: 'y', content: 'bad' }),
      createAssistantMessage({
        content: '',
        toolCalls: [{ id: 'valid_1', name: 'ok', arguments: {} }]
      }),
      createToolResultMessage({ toolCallId: 'valid_1', toolName: 'ok', content: 'good' }),
      createToolResultMessage({ toolCallId: 'wrong_id', toolName: 'ok', content: 'bad' })
    ];

    const out = sanitizeToolPairs(input);
    assert.equal(out.length, 3);
    assert.equal(out[0].role, 'user');
    assert.equal(out[1].role, 'assistant');
    assert.equal(out[2].role, 'toolResult');
    assert.equal(out[2].toolCallId, 'valid_1');
    assertNoOrphanedToolResults(out);
  });

  test('createCompactingTransform never orphans toolResult when cut lands inside a tool batch', () => {
    const messages = [
      { role: 'system', content: 'core rule' },
      createUserMessage('turn 1'),
      createAssistantMessage({ content: 'reply 1' }),
      createCompactionSummaryMessage({ summary: 'old summary' }),
      createUserMessage('turn 2'),
      createAssistantMessage({
        content: '',
        toolCalls: [
          { id: 't1', name: 'a', arguments: {} },
          { id: 't2', name: 'b', arguments: {} },
          { id: 't3', name: 'c', arguments: {} }
        ]
      }),
      createToolResultMessage({ toolCallId: 't1', toolName: 'a', content: 'r1' }),
      createToolResultMessage({ toolCallId: 't2', toolName: 'b', content: 'r2' }),
      createToolResultMessage({ toolCallId: 't3', toolName: 'c', content: 'r3' }),
      createAssistantMessage({ content: 'final answer' })
    ];

    // Sweep every keepRecent value across the tool batch boundary.
    for (let keepRecent = 1; keepRecent <= messages.length; keepRecent += 1) {
      const compact = createCompactingTransform({ maxMessages: 4, keepRecent });
      const out = compact(messages);
      assertNoOrphanedToolResults(out);
      const wire = defaultConvertToLlm(out);
      assert.equal(wire[0].role === 'tool', false);
    }

    // Specifically verify cutting in the middle of t1/t2/t3 backs up to the assistant.toolCalls
    // and preserves system + latest compactionSummary prefix.
    const compactMid = createCompactingTransform({ maxMessages: 5, keepRecent: 3 });
    const result = compactMid(messages);
    assertNoOrphanedToolResults(result);
    assert.equal(result[0].role, 'system');
    assert.equal(result[1].role, 'compactionSummary');
    assert.equal(result[1].summary, 'old summary');
    assert.equal(result[2].role, 'assistant');
    assert.equal(result[2].toolCalls.length, 3);
    assert.deepEqual(
      result.slice(3, 6).map((m) => m.toolCallId),
      ['t1', 't2', 't3']
    );
    assert.equal(result.at(-1).content, 'final answer');
  });

  test('estimateTokens returns 0 for empty input and scales with content', () => {
    assert.equal(estimateTokens([]), 0);
    const small = estimateTokens([createUserMessage('hi')]);
    const large = estimateTokens([
      createUserMessage('x'.repeat(400)),
      createAssistantMessage({
        content: 'y'.repeat(200),
        toolCalls: [{ id: 'c1', name: 'read', arguments: { path: 'long/file/name.js' } }]
      })
    ]);
    assert.equal(small > 0, true);
    assert.equal(large > small, true);
  });
});

describe('loadContextFiles and assembleSystemPrompt', () => {
  test('discovers AGENTS.md and .pi/AGENTS.md root -> leaf and stops at .git root', async (t) => {
    const tmpBase = await mkdtemp(path.join(os.tmpdir(), 'pi-prompt-test-'));
    t.after(async () => {
      await rm(tmpBase, { recursive: true, force: true });
    });

    const outerDir = tmpBase;
    const repoRoot = path.join(outerDir, 'repo');
    const subDir = path.join(repoRoot, 'packages', 'app');

    await mkdir(path.join(repoRoot, '.git'), { recursive: true });
    await mkdir(path.join(repoRoot, '.pi'), { recursive: true });
    await mkdir(path.join(subDir, '.pi'), { recursive: true });

    await writeFile(path.join(outerDir, 'AGENTS.md'), 'OUTER_RULE');
    await writeFile(path.join(repoRoot, 'AGENTS.md'), 'REPO_RULE');
    await writeFile(path.join(repoRoot, '.pi', 'AGENTS.md'), 'REPO_PI_RULE');
    await writeFile(path.join(subDir, 'AGENTS.md'), 'APP_RULE');
    await writeFile(path.join(subDir, '.pi', 'AGENTS.md'), '   \n  '); // empty -> ignored

    const foundWithStop = await loadContextFiles(subDir);
    assert.deepEqual(
      foundWithStop.map((f) => f.content),
      ['REPO_RULE', 'REPO_PI_RULE', 'APP_RULE']
    );

    const foundWithoutStop = await loadContextFiles(subDir, { stopAtGitRoot: false });
    assert.equal(foundWithoutStop[0].content, 'OUTER_RULE');
    assert.equal(foundWithoutStop.at(-1).content, 'APP_RULE');
  });

  test('assembleSystemPrompt combines base prompt, cwd, tools, extraSections, and AGENTS.md', () => {
    const cwd = path.resolve('d:/workspace/demo');
    const prompt = assembleSystemPrompt({
      basePrompt: 'You are a coding assistant.',
      cwd,
      tools: [
        { name: 'read', description: 'Read a file from disk.\nMore details here.' },
        { name: 'edit', promptSnippet: 'Apply surgical edits', description: 'Longer desc' }
      ],
      extraSections: [
        'Plain extra section.',
        { title: 'Safety', content: 'Never delete data.' }
      ],
      contextFiles: [
        { path: path.join(cwd, 'AGENTS.md'), dir: cwd, content: 'Root rules' },
        { path: path.join(cwd, 'sub', 'AGENTS.md'), dir: path.join(cwd, 'sub'), content: 'Sub rules' }
      ]
    });

    assert.match(prompt, /You are a coding assistant\./);
    assert.match(prompt, /## Workspace Context/);
    assert.ok(prompt.includes(cwd));
    assert.match(prompt, /## Active Tools/);
    assert.match(prompt, /- read: Read a file from disk\./);
    assert.match(prompt, /- edit: Apply surgical edits/);
    assert.match(prompt, /Plain extra section\./);
    assert.match(prompt, /## Safety\nNever delete data\./);
    assert.match(prompt, /## Project Instructions \(AGENTS\.md\)/);
    assert.ok(prompt.indexOf('Root rules') < prompt.indexOf('Sub rules'));
    assert.match(prompt, /### AGENTS\.md/);
    assert.match(prompt, /### sub[\\/]AGENTS\.md/);
  });
});
