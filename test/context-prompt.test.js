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
import { buildExtractiveSummary, summarizeWithLlm } from '../src/runtime/compactor.js';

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

  test('createCompactingTransform preserves Turn 1 substantive user prompt when 40+ tool calls exceed maxMessages and latest message is "继续"', () => {
    const turn1Prompt = '请在 src/auth/session.js 中修复 refresh token 并发竞态问题，保持现有 API 兼容并补充回归测试。';
    const messages = [
      { role: 'system', content: 'Workspace Context: D:/repo' },
      createUserMessage(turn1Prompt)
    ];

    for (let i = 1; i <= 25; i += 1) {
      messages.push(createAssistantMessage({
        content: '',
        toolCalls: [{ id: `call_${i}`, name: 'read', arguments: { path: `src/file_${i}.js` } }]
      }));
      messages.push(createToolResultMessage({
        toolCallId: `call_${i}`,
        toolName: 'read',
        content: `contents of file ${i}`
      }));
    }
    messages.push(createUserMessage('继续'));

    assert.ok(messages.length > 50);
    const compact = createCompactingTransform({ maxMessages: 40, keepRecent: 10 });
    const out = compact(messages);

    assertNoOrphanedToolResults(out);
    assert.equal(out[0].role, 'system');
    assert.equal(out[1].role, 'user');
    assert.equal(out[1].content, turn1Prompt);
    assert.equal(out.at(-1).content, '继续');

    // Re-running compaction on its own output stays idempotent.
    const out2 = compact(out);
    assertNoOrphanedToolResults(out2);
    assert.equal(out2[1].content, turn1Prompt);

    // Even with a compactionSummary that lacks Turn 1's goal, a "继续" tail still recovers Turn 1's prompt.
    const withStaleSummary = [
      messages[0],
      createCompactionSummaryMessage({ summary: '## 目标\n- 无\n\n## 已完成与改动文件\n- old note' }),
      ...messages.slice(1)
    ];
    const outWithSummary = compact(withStaleSummary);
    assertNoOrphanedToolResults(outWithSummary);
    assert.equal(outWithSummary[0].role, 'system');
    assert.equal(outWithSummary[1].role, 'compactionSummary');
    assert.equal(outWithSummary[2].role, 'user');
    assert.equal(outWithSummary[2].content, turn1Prompt);
    assert.equal(outWithSummary.at(-1).content, '继续');

    // Gigantic Turn 1 prompts are capped safely to 2000 chars.
    const hugePrompt = '修复核心模块：' + 'A'.repeat(4000);
    const hugeOut = compact([messages[0], createUserMessage(hugePrompt), ...messages.slice(2)]);
    assertNoOrphanedToolResults(hugeOut);
    assert.equal(hugeOut[1].role, 'user');
    assert.equal(hugeOut[1].content.length, 2000);
    assert.ok(hugeOut[1].content.startsWith('修复核心模块：'));
  });

  test('createCompactingTransform with stickyCut freezes the cut boundary across rounds to preserve prompt prefix cache', () => {
    const compact = createCompactingTransform({ maxMessages: 10, keepRecent: 4, stickyCut: true });
    const history = [
      { role: 'system', content: 'sys' },
      createUserMessage('Build app')
    ];
    for (let i = 1; i <= 5; i += 1) {
      history.push(createAssistantMessage({
        content: '',
        toolCalls: [{ id: `c${i}`, name: 'read', arguments: { path: `f${i}.js` } }]
      }));
      history.push(createToolResultMessage({
        toolCallId: `c${i}`,
        toolName: 'read',
        content: `content ${i}`
      }));
    }
    // 12 messages > 10: first cut happens here.
    const round0 = compact(history);
    assertNoOrphanedToolResults(round0);
    const round0TailStart = round0.find((m) => m.role === 'assistant');

    // Append 2 more messages (14 total): cut boundary must stay frozen on the exact same message!
    const history1 = [
      ...history,
      createAssistantMessage({
        content: '',
        toolCalls: [{ id: 'c6', name: 'edit', arguments: { path: 'f1.js' } }]
      }),
      createToolResultMessage({ toolCallId: 'c6', toolName: 'edit', content: 'ok' })
    ];
    const round1 = compact(history1);
    assertNoOrphanedToolResults(round1);
    assert.equal(round1.find((m) => m.role === 'assistant'), round0TailStart);
    assert.deepEqual(round1.slice(0, round0.length), round0);

    // Append 2 more messages (16 total): kept slice is still <= 10, so prefix stays byte-identical.
    const history2 = [
      ...history1,
      createAssistantMessage({
        content: '',
        toolCalls: [{ id: 'c7', name: 'read', arguments: { path: 'f2.js' } }]
      }),
      createToolResultMessage({ toolCallId: 'c7', toolName: 'read', content: 'ok2' })
    ];
    const round2 = compact(history2);
    assertNoOrphanedToolResults(round2);
    assert.equal(round2.find((m) => m.role === 'assistant'), round0TailStart);
    assert.deepEqual(round2.slice(0, round1.length), round1);

    // Grow kept slice beyond maxMessages (10): sticky cut advances once cleanly.
    const history3 = [...history2];
    for (let i = 8; i <= 11; i += 1) {
      history3.push(createAssistantMessage({
        content: '',
        toolCalls: [{ id: `c${i}`, name: 'read', arguments: { path: `f${i}.js` } }]
      }));
      history3.push(createToolResultMessage({ toolCallId: `c${i}`, toolName: 'read', content: `ok${i}` }));
    }
    const round3 = compact(history3);
    assertNoOrphanedToolResults(round3);
    assert.notEqual(round3.find((m) => m.role === 'assistant'), round0TailStart);
  });
});

describe('compactor summary preservation and fallback', () => {
  test('buildExtractiveSummary keeps Turn 1 goal verbatim under ## 目标 across dozens of tool calls and continuations', () => {
    const turn1Goal = [
      '重构 D:/repo/src/core/context.js 与 D:/repo/src/runtime/compactor.js：',
      '1. 确保超长会话截断时始终保留首个实质性用户任务目标；',
      '2. 保留 assistant.toolCalls 与 toolResult 配对完整性；',
      '3. 将摘要超时从 15s 提升至 45s，并保证 LLM 异常时平滑回退。',
      '4. 不要修改 src/runtime/runtime.js，也不要破坏现有测试断言。'
    ].join('\n');

    const dropped = [createUserMessage(turn1Goal)];
    for (let i = 1; i <= 30; i += 1) {
      dropped.push(createAssistantMessage({
        content: '',
        toolCalls: [{ id: `t_${i}`, name: 'read', arguments: { path: `src/mod_${i}.js` } }]
      }));
      dropped.push(createToolResultMessage({
        toolCallId: `t_${i}`,
        toolName: 'read',
        content: `module ${i} content`
      }));
    }
    for (const followUp of ['继续', 'ok', 'continue', '好', '继续吧', 'go on']) {
      dropped.push(createUserMessage(followUp));
    }

    const summary = buildExtractiveSummary(dropped);
    const goalSection = summary.split('## 已完成与改动文件')[0];
    assert.match(goalSection, /^## 目标\n/);
    assert.ok(goalSection.includes(turn1Goal), `Expected Turn 1 goal verbatim under ## 目标, got:\n${goalSection}`);
    assert.ok(!summary.includes('继续关注最近需求: go on'));

    // Multi-round compaction must continue preserving Turn 1's verbatim goal.
    const round2Dropped = [
      createAssistantMessage({
        content: '',
        toolCalls: [{ id: 't_31', name: 'edit', arguments: { path: 'src/core/context.js' } }]
      }),
      createToolResultMessage({
        toolCallId: 't_31',
        toolName: 'edit',
        content: 'updated'
      }),
      createUserMessage('继续')
    ];
    const round2Summary = buildExtractiveSummary(round2Dropped, summary);
    const round2GoalSection = round2Summary.split('## 已完成与改动文件')[0];
    assert.ok(round2GoalSection.includes(turn1Goal), `Expected Turn 1 goal to survive round 2 compaction:\n${round2GoalSection}`);
  });

  test('summarizeWithLlm falls back cleanly to buildExtractiveSummary on transient errors and stream error events', async () => {
    const turn1Goal = 'Fix compaction timeout and preserve initial goal verbatim in summary.';
    const dropped = [
      createUserMessage(turn1Goal),
      createAssistantMessage({
        content: '',
        toolCalls: [{ id: 'c1', name: 'read', arguments: { path: 'src/runtime/compactor.js' } }]
      }),
      createToolResultMessage({ toolCallId: 'c1', toolName: 'read', content: 'code' })
    ];

    const failingModel = {
      stream() {
        throw new Error('ECONNRESET transient failure');
      }
    };
    const res1 = await summarizeWithLlm({ model: failingModel, droppedMessages: dropped });
    assert.equal(res1.source, 'extractive');
    assert.match(res1.warning || '', /ECONNRESET/);
    assert.ok(res1.summary.includes(turn1Goal));

    const errorEventModel = {
      stream() {
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'text_delta', delta: 'partial broken' };
            yield { type: 'error', error: { message: '502 Bad Gateway' } };
          }
        };
      }
    };
    const res2 = await summarizeWithLlm({ model: errorEventModel, droppedMessages: dropped });
    assert.equal(res2.source, 'extractive');
    assert.match(res2.warning || '', /502 Bad Gateway/);
    assert.ok(res2.summary.includes(turn1Goal));
    assert.ok(!res2.summary.includes('partial broken'));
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
