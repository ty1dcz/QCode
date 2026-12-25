import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createUserMessage,
  createAssistantMessage,
  createToolResultMessage,
  createCustomMessage,
  createCompactionSummaryMessage
} from '../src/ai/types.js';
import {
  normalizeContextForModel,
  defaultConvertToLlm,
  isSubstantiveUserMessage,
  createCompactingTransform,
  estimateTokens
} from '../src/core/context.js';
import {
  buildExtractiveSummary,
  buildCompactionPromptInput,
  summarizeWithLlm
} from '../src/runtime/compactor.js';

const TINY_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('normalizeContextForModel', () => {
  test('inserts synthetic aborted toolResult for dangling assistant.toolCalls without losing substantive user goals', () => {
    const goal1 = 'Fix token refresh race condition in src/auth/session.js';
    const goal2 = 'Keep API backward compatible and add regression tests';
    const messages = [
      createUserMessage(goal1),
      createAssistantMessage({
        content: 'Inspecting files',
        toolCalls: [
          { id: 'c1', name: 'read_file', arguments: { path: 'src/auth/session.js' } },
          { id: 'c2', name: 'grep', arguments: { pattern: 'refresh' } }
        ]
      }),
      // c1 returned, c2 is dangling before the next user message.
      createToolResultMessage({
        toolCallId: 'c1',
        toolName: 'read_file',
        content: 'file contents'
      }),
      createUserMessage(goal2),
      // Trailing dangling call using legacy OpenAI tool_calls format.
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'c3',
            type: 'function',
            function: { name: 'run_command', arguments: '{"cmd":"npm test"}' }
          }
        ]
      }
    ];

    const normalized = normalizeContextForModel(messages);
    assert.equal(normalized.length, 7);
    assert.equal(normalized[0].content, goal1);
    assert.equal(normalized[1].role, 'assistant');
    assert.equal(normalized[1].toolCalls.length, 2);
    assert.equal(normalized[2].role, 'toolResult');
    assert.equal(normalized[2].toolCallId, 'c1');
    assert.deepEqual(normalized[3], {
      role: 'toolResult',
      toolCallId: 'c2',
      toolName: 'grep',
      content: '[Tool result missing or aborted]',
      isError: true
    });
    assert.equal(normalized[4].role, 'user');
    assert.equal(normalized[4].content, goal2);
    assert.equal(normalized[5].role, 'assistant');
    assert.deepEqual(normalized[6], {
      role: 'toolResult',
      toolCallId: 'c3',
      toolName: 'run_command',
      content: '[Tool result missing or aborted]',
      isError: true
    });

    const wire = defaultConvertToLlm(messages);
    const toolMsgs = wire.filter((m) => m.role === 'tool');
    assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ['c1', 'c2', 'c3']);
  });

  test('drops orphan, duplicate, and empty-id toolResult messages', () => {
    const input = [
      createToolResultMessage({ toolCallId: 'orphan_head', toolName: 'read', content: 'drop me' }),
      createUserMessage('start'),
      createToolResultMessage({ toolCallId: 'orphan_mid', toolName: 'read', content: 'drop me too' }),
      createToolResultMessage({ toolCallId: '', toolName: 'read', content: 'empty id' }),
      createAssistantMessage({
        content: '',
        toolCalls: [{ id: 'ok_1', name: 'read', arguments: {} }]
      }),
      createToolResultMessage({ toolCallId: 'ok_1', toolName: 'read', content: 'first result' }),
      createToolResultMessage({ toolCallId: 'ok_1', toolName: 'read', content: 'duplicate result' }),
      createToolResultMessage({ toolCallId: 'unmatched', toolName: 'read', content: 'bad id' }),
      createAssistantMessage({ content: 'done' })
    ];

    const normalized = normalizeContextForModel(input);
    assert.deepEqual(
      normalized.map((m) => (m.role === 'toolResult' ? `${m.role}:${m.toolCallId}:${m.content}` : m.role)),
      ['user', 'assistant', 'toolResult:ok_1:first result', 'assistant']
    );
  });

  test('deduplicates repeated identical <environment_context> user and custom blocks while keeping only the latest', () => {
    const envA = '<environment_context>\ncwd=D:/repo\nshell=powershell\n</environment_context>';
    const envB = '<environment_context>\ncwd=D:/repo-v2\nshell=powershell\n</environment_context>';
    const substantiveGoal = 'Implement Codex context normalization';

    const messages = [
      createUserMessage(envA),
      createCustomMessage({ customType: 'env', content: envA, includeInLlm: true }),
      createUserMessage(`${envA}\n\n${substantiveGoal}`),
      createCustomMessage({ customType: 'env_hidden', content: envA, displayOnly: true }),
      createCustomMessage({ customType: 'env_non_llm', content: envA }),
      createUserMessage(envB),
      createUserMessage(envA)
    ];

    const normalized = normalizeContextForModel(messages);
    const contents = normalized.map((m) => m.content);

    // Pure duplicate envA user/custom(includeInLlm) messages are dropped; mixed message keeps goal text.
    assert.ok(contents.includes(substantiveGoal), 'Substantive user goal must survive env dedup');
    assert.equal(contents.filter((c) => c === envB).length, 1, 'Distinct envB must be preserved');
    assert.equal(contents.at(-1), envA, 'Latest envA must stay at the end');

    // A non-LLM or displayOnly custom message must not suppress the LLM-visible envA user message.
    const llmVisibleEnvA = normalized.filter(
      (m) => (m.role === 'user' || (m.role === 'custom' && m.displayOnly !== true && m.includeInLlm === true))
        && String(m.content).includes(envA)
    );
    assert.equal(llmVisibleEnvA.length, 1, 'Only latest envA should remain for LLM scope');
    assert.equal(llmVisibleEnvA[0], normalized.at(-1));
    assert.equal(normalized.filter((m) => m.customType === 'env_hidden').length, 1);
    assert.equal(normalized.filter((m) => m.customType === 'env_non_llm').length, 1);

    // Standalone repeated non-LLM custom messages still deduplicate within their own scope.
    const customOnly = [
      createCustomMessage({ customType: 'meta', content: envA }),
      createCustomMessage({ customType: 'meta', content: envA })
    ];
    assert.equal(normalizeContextForModel(customOnly).length, 1);
  });

  test('preserves image attachments, multimodal image_url parts, and flat image token cost', () => {
    const envBlock = '<environment_context>\ncwd=D:/img-repo\n</environment_context>';
    const multimodalMsg = {
      role: 'user',
      content: [
        { type: 'text', text: `${envBlock}\nDescribe this screenshot` },
        { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } }
      ]
    };
    const attachedImgMsg = {
      ...createUserMessage(`${envBlock}\nCheck attachment`),
      attachments: [
        { kind: 'image', name: 'shot.png', mimeType: 'image/png', dataUrl: TINY_PNG_DATA_URL }
      ]
    };
    const latestEnv = createUserMessage(envBlock);

    const normalized = normalizeContextForModel([multimodalMsg, attachedImgMsg, latestEnv]);
    assert.equal(normalized.length, 3);
    assert.deepEqual(normalized[0].content, [
      { type: 'text', text: 'Describe this screenshot' },
      { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL } }
    ]);
    assert.equal(normalized[1].content, 'Check attachment');
    assert.equal(normalized[1].attachments.length, 1);
    assert.equal(normalized[1].attachments[0].dataUrl, TINY_PNG_DATA_URL);
    assert.equal(normalized[2].content, envBlock);

    // Flat image token cost (768) must remain independent of image payload length.
    const shortImgTokens = estimateTokens([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }
    ]);
    const hugeImgTokens = estimateTokens([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(20000)}` } }] }
    ]);
    assert.equal(shortImgTokens, 4 + 768);
    assert.equal(hugeImgTokens, shortImgTokens);
  });

  test('isSubstantiveUserMessage skips pure <environment_context> blocks and preserves real goals across compaction', () => {
    const pureEnv = createUserMessage('<environment_context>\ncwd=D:/repo\n</environment_context>');
    const realGoal = createUserMessage('Refactor compaction handoff template in src/runtime/compactor.js');
    assert.equal(isSubstantiveUserMessage(pureEnv), false);
    assert.equal(isSubstantiveUserMessage(realGoal), true);
    assert.equal(isSubstantiveUserMessage(createUserMessage('<environment_context>x</environment_context>\nFix bug')), true);

    const messages = [{ role: 'system', content: 'sys' }, pureEnv, realGoal];
    for (let i = 0; i < 24; i += 1) {
      messages.push(createAssistantMessage({
        content: '',
        toolCalls: [{ id: `k${i}`, name: 'read', arguments: { path: `f${i}.js` } }]
      }));
      messages.push(createToolResultMessage({
        toolCallId: `k${i}`,
        toolName: 'read',
        content: `body ${i}`
      }));
    }
    messages.push(createUserMessage('继续'));

    const compact = createCompactingTransform({ maxMessages: 30, keepRecent: 6 });
    const out = compact(messages);
    assert.equal(out[0].role, 'system');
    assert.equal(out[1].role, 'user');
    assert.equal(out[1].content, realGoal.content);
    assert.equal(out.at(-1).content, '继续');
  });
});

describe('Codex structured compaction handoff', () => {
  test('buildExtractiveSummary emits all 6 Codex handoff sections with UTF-8-safe head+tail pre-truncation', () => {
    const turn1Goal = 'Refactor context normalization and compaction handoff template with zero deps.';
    const hugeBody = `HEAD_SENTINEL 中文🚀测试 ${'日志输出🧪数据 '.repeat(2500)} TAIL_BOOM_ERROR_42`;
    const hugeCmdOutput = `CMD_START_OK ${'输出行✅ '.repeat(2000)} CMD_END_SUMMARY_99`;

    const dropped = [
      createUserMessage(turn1Goal),
      createAssistantMessage({
        content: 'Decision: keep Layer 2 pure with zero runtime imports.',
        toolCalls: [
          { id: 't1', name: 'read_file', arguments: { path: 'src/core/context.js' } },
          { id: 't2', name: 'edit_file', arguments: { path: 'src/runtime/compactor.js' } },
          { id: 't3', name: 'run_command', arguments: { CommandLine: 'node --test test/context-prompt.test.js' } },
          { id: 't4', name: 'run_command', arguments: { CommandLine: 'node --test test/huge-check.test.js' } }
        ]
      }),
      createToolResultMessage({ toolCallId: 't1', toolName: 'read_file', content: 'ok' }),
      createToolResultMessage({ toolCallId: 't2', toolName: 'edit_file', content: 'applied' }),
      createToolResultMessage({ toolCallId: 't3', toolName: 'run_command', content: hugeCmdOutput }),
      createToolResultMessage({ toolCallId: 't4', toolName: 'run_command', content: hugeBody, isError: true }),
      createUserMessage('continue')
    ];

    const summary = buildExtractiveSummary(dropped);
    assert.ok(summary.length <= 3200, `Expected bounded summary <= 3200 chars, got ${summary.length}`);
    assert.equal(summary.includes('\uFFFD'), false, 'Summary must not contain broken UTF-8 replacement chars');

    for (const heading of [
      '## User Goal',
      '## Key Decisions',
      '## Files Read / Modified',
      '## Commands & Verification',
      '## Errors / Blockers',
      '## Next Concrete Step'
    ]) {
      assert.ok(summary.includes(heading), `Missing heading: ${heading}\n---\n${summary}`);
    }

    assert.ok(summary.includes(turn1Goal));
    assert.ok(summary.includes('keep Layer 2 pure'));
    assert.ok(summary.includes('Modified: src/runtime/compactor.js'));
    assert.ok(summary.includes('Read: src/core/context.js'));
    assert.ok(summary.includes('OK: node --test test/context-prompt.test.js'));
    assert.ok(summary.includes('FAIL: node --test test/huge-check.test.js'));
    assert.ok(summary.includes('CMD_START_OK'));
    assert.ok(summary.includes('CMD_END_SUMMARY_99'));
    assert.ok(summary.includes('HEAD_SENTINEL'));
    assert.ok(summary.includes('TAIL_BOOM_ERROR_42'));
    assert.match(summary, /original token count:\s*\d+/);

    // Multi-round compaction preserves Codex handoff details across rounds.
    const round2 = buildExtractiveSummary([
      createAssistantMessage({
        content: '',
        toolCalls: [{ id: 't5', name: 'write_file', arguments: { path: 'test/codex-compaction.test.js' } }]
      }),
      createToolResultMessage({ toolCallId: 't5', toolName: 'write_file', content: 'created' }),
      createUserMessage('ok')
    ], summary);
    assert.ok(round2.includes(turn1Goal));
    assert.ok(round2.includes('## User Goal'));
    assert.ok(round2.includes('test/codex-compaction.test.js'));

    // Also verify compaction prompt input pre-truncates massive tool output safely with token count hint.
    const promptInput = buildCompactionPromptInput(dropped);
    assert.ok(promptInput.length <= 24000);
    assert.equal(promptInput.includes('\uFFFD'), false);
    assert.ok(promptInput.includes('HEAD_SENTINEL'));
    assert.ok(promptInput.includes('TAIL_BOOM_ERROR_42'));
    assert.match(promptInput, /original token count:\s*\d+/);
    assert.ok(promptInput.includes('## User Goal'));
    assert.ok(promptInput.includes('## Next Concrete Step'));
  });

  test('summarizeWithLlm sends Codex handoff prompt and falls back cleanly on failure', async () => {
    const turn1Goal = 'Add Codex handoff summary and context normalization';
    const hugeOutput = `BEGIN_MARKER ${'数据🚀'.repeat(4000)} END_MARKER`;
    const dropped = [
      createUserMessage(turn1Goal),
      createAssistantMessage({
        content: '',
        toolCalls: [{ id: 'c1', name: 'run_command', arguments: { CommandLine: 'node --test' } }]
      }),
      createToolResultMessage({ toolCallId: 'c1', toolName: 'run_command', content: hugeOutput, isError: true })
    ];

    const expectedHandoff = [
      '## User Goal',
      `- ${turn1Goal}`,
      '',
      '## Key Decisions',
      '- Keep Layer 2 pure.',
      '',
      '## Files Read / Modified',
      '- Modified: src/core/context.js, src/runtime/compactor.js',
      '',
      '## Commands & Verification',
      '- FAIL: node --test',
      '',
      '## Errors / Blockers',
      '- END_MARKER failure',
      '',
      '## Next Concrete Step',
      '- Fix failing test and re-run suite.'
    ].join('\n');

    /** @type {any} */
    let capturedOpts = null;
    const mockModel = {
      stream(opts) {
        capturedOpts = opts;
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'text_delta', delta: expectedHandoff.slice(0, 60) };
            yield { type: 'text_delta', delta: expectedHandoff.slice(60) };
            yield { type: 'done' };
          }
        };
      }
    };

    const okRes = await summarizeWithLlm({ model: mockModel, droppedMessages: dropped });
    assert.equal(okRes.source, 'llm');
    assert.equal(okRes.summary, expectedHandoff);
    assert.ok(capturedOpts);
    for (const heading of [
      '## User Goal',
      '## Key Decisions',
      '## Files Read / Modified',
      '## Commands & Verification',
      '## Errors / Blockers',
      '## Next Concrete Step'
    ]) {
      assert.ok(capturedOpts.systemPrompt.includes(heading), `System prompt missing ${heading}`);
    }
    const sentPrompt = capturedOpts.messages[0].content;
    assert.ok(sentPrompt.length <= 24000);
    assert.ok(sentPrompt.includes('BEGIN_MARKER'));
    assert.ok(sentPrompt.includes('END_MARKER'));
    assert.match(sentPrompt, /original token count:\s*\d+/);

    // Fallback when model throws.
    const failingModel = {
      stream() {
        throw new Error('503 Upstream Unavailable');
      }
    };
    const fbRes = await summarizeWithLlm({ model: failingModel, droppedMessages: dropped });
    assert.equal(fbRes.source, 'extractive');
    assert.match(fbRes.warning || '', /503 Upstream Unavailable/);
    assert.ok(fbRes.summary.includes(turn1Goal));
    assert.ok(fbRes.summary.includes('## User Goal'));
    assert.ok(fbRes.summary.includes('## Errors / Blockers'));
    assert.ok(fbRes.summary.includes('## Next Concrete Step'));
    assert.ok(fbRes.summary.includes('BEGIN_MARKER'));
    assert.ok(fbRes.summary.includes('END_MARKER'));
    assert.match(fbRes.summary, /original token count:\s*\d+/);
    // Keep reference so unused import lint doesn't complain if checked.
    assert.equal(createCompactionSummaryMessage({ summary: fbRes.summary }).role, 'compactionSummary');
  });
});
