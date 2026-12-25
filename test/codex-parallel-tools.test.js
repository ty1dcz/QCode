import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  createUserMessage,
  createAssistantMessage,
  createToolResultMessage,
  createCustomMessage
} from '../src/ai/types.js';
import { agentLoop, ensurePairedToolHistory } from '../src/core/agent-loop.js';
import { Agent } from '../src/core/agent.js';
import { createMockModel } from './mock-model.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createAbortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

describe('ensurePairedToolHistory', () => {
  test('returns exact same array reference when history is already valid (fast-path)', () => {
    const validCanonical = [
      createUserMessage('Read file'),
      createAssistantMessage({
        content: '',
        toolCalls: [
          { id: 'c1', name: 'read_file', arguments: { path: 'a.js' } },
          { id: 'c2', name: 'read_file', arguments: { path: 'b.js' } }
        ],
        stopReason: 'toolUse'
      }),
      createCustomMessage({ customType: 'note', content: 'ui note', displayOnly: true }),
      createToolResultMessage({ toolCallId: 'c2', toolName: 'read_file', content: 'B' }),
      createToolResultMessage({ toolCallId: 'c1', toolName: 'read_file', content: 'A' }),
      createAssistantMessage({ content: 'Done', toolCalls: [], stopReason: 'stop' })
    ];

    const outCanonical = ensurePairedToolHistory(validCanonical);
    assert.equal(outCanonical, validCanonical);

    const validWire = [
      { role: 'user', content: 'Read file' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'w1', type: 'function', function: { name: 'read_file', arguments: '{}' } }]
      },
      { role: 'tool', tool_call_id: 'w1', content: 'ok' },
      { role: 'assistant', content: 'done' }
    ];

    const outWire = ensurePairedToolHistory(validWire);
    assert.equal(outWire, validWire);
  });

  test('synthesizes missing stub toolResults for dangling calls and drops orphan toolResults while preserving user messages', () => {
    const input = [
      createToolResultMessage({ toolCallId: 'leading-orphan', toolName: 'old', content: 'stale' }),
      createUserMessage('Original user goal'),
      createAssistantMessage({
        content: '',
        toolCalls: [
          { id: 'c1', name: 'read_file', arguments: { path: 'a.js' } },
          { id: 'c2', name: 'grep', arguments: { q: 'foo' } }
        ],
        stopReason: 'toolUse'
      }),
      createToolResultMessage({ toolCallId: 'c1', toolName: 'read_file', content: 'contents of a' }),
      createToolResultMessage({ toolCallId: 'c1', toolName: 'read_file', content: 'duplicate c1' }),
      createToolResultMessage({ toolCallId: 'wrong-id', toolName: 'x', content: 'orphan mid' }),
      createUserMessage('Follow-up user instruction'),
      createAssistantMessage({
        content: '',
        toolCalls: [{ id: 'c3', name: 'stat', arguments: {} }],
        stopReason: 'toolUse'
      })
    ];

    const result = ensurePairedToolHistory(input);
    assert.notEqual(result, input);
    assert.equal(input.length, 8); // Original input not mutated.

    assert.deepEqual(
      result.map((m) => ({
        role: m.role,
        id: m.toolCallId,
        toolName: m.toolName,
        content: m.content,
        isError: m.isError
      })),
      [
        { role: 'user', id: undefined, toolName: undefined, content: 'Original user goal', isError: undefined },
        { role: 'assistant', id: undefined, toolName: undefined, content: '', isError: undefined },
        { role: 'toolResult', id: 'c1', toolName: 'read_file', content: 'contents of a', isError: false },
        { role: 'toolResult', id: 'c2', toolName: 'grep', content: 'Tool call aborted or missing result.', isError: true },
        { role: 'user', id: undefined, toolName: undefined, content: 'Follow-up user instruction', isError: undefined },
        { role: 'assistant', id: undefined, toolName: undefined, content: '', isError: undefined },
        { role: 'toolResult', id: 'c3', toolName: 'stat', content: 'Tool call aborted or missing result.', isError: true }
      ]
    );
  });

  test('synthesizes wire-format stubs for unpaired OpenAI tool_calls and drops orphan role:tool messages', () => {
    const wire = [
      { role: 'tool', tool_call_id: 'orphan', content: 'drop me' },
      { role: 'user', content: 'keep me' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'w1', type: 'function', function: { name: 'search', arguments: '{}' } }]
      },
      { role: 'user', content: 'next turn' }
    ];

    const repaired = ensurePairedToolHistory(wire);
    assert.deepEqual(repaired, [
      { role: 'user', content: 'keep me' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'w1', type: 'function', function: { name: 'search', arguments: '{}' } }]
      },
      { role: 'tool', tool_call_id: 'w1', content: 'Tool call aborted or missing result.' },
      { role: 'user', content: 'next turn' }
    ]);
  });

  test('agentLoop repairs dangling history before calling model.stream()', async () => {
    const model = createMockModel(['Recovered cleanly']);
    const initialMessages = [
      createUserMessage('Fix bug'),
      createAssistantMessage({
        content: '',
        toolCalls: [{ id: 'dangling-1', name: 'read_file', arguments: { path: 'app.js' } }],
        stopReason: 'toolUse'
      })
    ];

    const result = await agentLoop(
      [],
      { messages: initialMessages, tools: [] },
      { model }
    );

    const wire = model.calls[0].messages;
    assert.equal(wire[0].role, 'user');
    assert.equal(wire[0].content, 'Fix bug');
    assert.equal(wire[1].role, 'assistant');
    assert.equal(wire[1].tool_calls[0].id, 'dangling-1');
    assert.equal(wire[2].role, 'tool');
    assert.equal(wire[2].tool_call_id, 'dangling-1');
    assert.equal(wire[2].content, 'Tool call aborted or missing result.');
    assert.equal(result.lastAssistantMessage.content, 'Recovered cleanly');
  });
});

describe('Codex parallel read-only tool execution', () => {
  test('executes 2+ consecutive parallel-safe tools concurrently and respects maxParallelTools bound', async () => {
    let active = 0;
    let maxActive = 0;
    let bothStartedResolve;
    const bothStarted = new Promise((resolve) => {
      bothStartedResolve = resolve;
    });

    const model = createMockModel([
      {
        toolCalls: [
          { id: 'p1', name: 'read_item', arguments: { id: 1 } },
          { id: 'p2', name: 'read_item', arguments: { id: 2 } },
          { id: 'p3', name: 'read_item', arguments: { id: 3 } },
          { id: 'p4', name: 'read_item', arguments: { id: 4 } }
        ]
      },
      { content: 'All four read.' }
    ]);

    const tools = [
      {
        name: 'read_item',
        description: 'Read item',
        parameters: { type: 'object', properties: { id: { type: 'number' } } },
        parallelSafe: true,
        async execute(args) {
          active += 1;
          if (active > maxActive) maxActive = active;
          if (active === 2) bothStartedResolve();
          await sleep(80);
          active -= 1;
          return `item-${args.id}`;
        }
      }
    ];

    const startedAt = performance.now();
    const result = await agentLoop(
      [createUserMessage('Read 4 items')],
      { messages: [], tools },
      { model, maxParallelTools: 2 }
    );
    const elapsedMs = performance.now() - startedAt;

    await bothStarted;
    assert.equal(maxActive, 2);
    // Serial would take >= 320ms; with concurrency 2 it takes ~160ms (allow headroom on busy CI runners).
    assert.ok(elapsedMs < 1000, `expected parallel execution (<1000ms), got ${Math.round(elapsedMs)}ms`);
    assert.equal(result.lastAssistantMessage.content, 'All four read.');
  });

  test('buffers and emits tool_execution_end, updates, and toolResult messages in original toolCalls order even when call #2 finishes before call #1', async () => {
    const completionOrder = [];
    const model = createMockModel([
      {
        toolCalls: [
          { id: 'c1', name: 'slow_read', arguments: { id: 1 } },
          { id: 'c2', name: 'fast_read', arguments: { id: 2 } }
        ]
      },
      { content: 'Ordered.' }
    ]);

    const tools = [
      {
        name: 'slow_read',
        description: 'Slow read',
        parameters: { type: 'object', properties: { id: { type: 'number' } } },
        async execute(_args, ctx) {
          await sleep(90);
          ctx.onUpdate({ from: 'c1' });
          completionOrder.push('c1');
          return 'result-c1';
        }
      },
      {
        name: 'fast_read',
        description: 'Fast read',
        parameters: { type: 'object', properties: { id: { type: 'number' } } },
        async execute(_args, ctx) {
          await sleep(10);
          ctx.onUpdate({ from: 'c2' });
          completionOrder.push('c2');
          return 'result-c2';
        }
      }
    ];

    const events = [];
    const result = await agentLoop(
      [createUserMessage('Read both')],
      { messages: [], tools },
      {
        model,
        isParallelSafeTool: (name) => name.endsWith('_read')
      },
      undefined,
      (evt) => events.push(evt)
    );

    assert.deepEqual(completionOrder, ['c2', 'c1']);

    const starts = events.filter((e) => e.type === 'tool_execution_start').map((e) => e.toolCallId);
    const updates = events.filter((e) => e.type === 'tool_execution_update').map((e) => e.toolCallId);
    const ends = events.filter((e) => e.type === 'tool_execution_end').map((e) => e.toolCallId);
    const turnEnd = events.find((e) => e.type === 'turn_end');

    assert.deepEqual(starts, ['c1', 'c2']);
    assert.deepEqual(updates, ['c1', 'c2']);
    assert.deepEqual(ends, ['c1', 'c2']);
    assert.deepEqual(turnEnd.toolResults.map((r) => r.toolCallId), ['c1', 'c2']);

    const wireTools = model.calls[1].messages.filter((m) => m.role === 'tool');
    assert.deepEqual(
      wireTools.map((m) => ({ id: m.tool_call_id, content: m.content })),
      [
        { id: 'c1', content: 'result-c1' },
        { id: 'c2', content: 'result-c2' }
      ]
    );
    assert.equal(result.lastAssistantMessage.content, 'Ordered.');
  });

  test('mutating call acts as a strict ordering barrier between two parallel read-only batches', async () => {
    const timeline = [];
    let batch1Active = 0;
    let batch1MaxActive = 0;
    let batch2Active = 0;
    let batch2MaxActive = 0;

    const model = createMockModel([
      {
        toolCalls: [
          { id: 'r1', name: 'read_op', arguments: { id: 1, batch: 1 } },
          { id: 'r2', name: 'read_op', arguments: { id: 2, batch: 1 } },
          { id: 'w1', name: 'write_op', arguments: { id: 1 } },
          { id: 'r3', name: 'read_op', arguments: { id: 3, batch: 2 } },
          { id: 'r4', name: 'read_op', arguments: { id: 4, batch: 2 } }
        ]
      },
      { content: 'Barrier respected.' }
    ]);

    const tools = [
      {
        name: 'read_op',
        description: 'Read op',
        parameters: { type: 'object', properties: {} },
        async execute(args) {
          timeline.push(`start:r${args.id}`);
          if (args.batch === 1) {
            batch1Active += 1;
            batch1MaxActive = Math.max(batch1MaxActive, batch1Active);
          } else {
            batch2Active += 1;
            batch2MaxActive = Math.max(batch2MaxActive, batch2Active);
          }
          await sleep(40);
          if (args.batch === 1) batch1Active -= 1;
          else batch2Active -= 1;
          timeline.push(`end:r${args.id}`);
          return `r${args.id}`;
        }
      },
      {
        name: 'write_op',
        description: 'Mutating op',
        parameters: { type: 'object', properties: {} },
        async execute() {
          assert.equal(batch1Active, 0);
          assert.equal(batch2Active, 0);
          timeline.push('start:w1');
          await sleep(20);
          timeline.push('end:w1');
          return 'w1';
        }
      }
    ];

    const result = await agentLoop(
      [createUserMessage('Read, write, read')],
      { messages: [], tools },
      {
        model,
        isParallelSafeTool: (name) => name === 'read_op'
      }
    );

    assert.equal(batch1MaxActive, 2);
    assert.equal(batch2MaxActive, 2);

    const wStartIdx = timeline.indexOf('start:w1');
    const wEndIdx = timeline.indexOf('end:w1');
    assert.ok(timeline.indexOf('end:r1') < wStartIdx);
    assert.ok(timeline.indexOf('end:r2') < wStartIdx);
    assert.ok(timeline.indexOf('start:r3') > wEndIdx);
    assert.ok(timeline.indexOf('start:r4') > wEndIdx);
    assert.equal(result.lastAssistantMessage.content, 'Barrier respected.');
  });

  test('AbortSignal cancels in-flight parallel batch cleanly and pairs every call ID with a toolResult', async () => {
    const controller = new AbortController();
    const seenAbort = new Map();
    const executed = [];
    let active = 0;
    let triggerAbort;
    const twoRunning = new Promise((resolve) => {
      triggerAbort = resolve;
    });

    const model = createMockModel([
      {
        toolCalls: [
          { id: 'a1', name: 'read_slow', arguments: { id: 1 } },
          { id: 'a2', name: 'read_slow', arguments: { id: 2 } },
          { id: 'a3', name: 'read_slow', arguments: { id: 3 } }
        ]
      },
      { content: 'should never run' }
    ]);

    const tools = [
      {
        name: 'read_slow',
        description: 'Abort-aware read',
        parameters: { type: 'object', properties: {} },
        parallelSafe: true,
        async execute(args, ctx) {
          executed.push(args.id);
          active += 1;
          if (active === 2) triggerAbort();
          try {
            await createAbortableSleep(500, ctx.signal);
            seenAbort.set(args.id, false);
            return `ok-${args.id}`;
          } catch (err) {
            seenAbort.set(args.id, Boolean(ctx.signal.aborted));
            throw err;
          }
        }
      }
    ];

    const runPromise = agentLoop(
      [createUserMessage('Read 3 slow items')],
      { messages: [], tools },
      { model, maxParallelTools: 2 },
      controller.signal
    );

    await twoRunning;
    controller.abort(new DOMException('User cancelled', 'AbortError'));
    const res = await runPromise;

    assert.equal(res.aborted, true);
    assert.equal(model.getCallCount(), 1);
    assert.deepEqual(executed.sort(), [1, 2]); // a3 never launched after abort.
    assert.equal(seenAbort.get(1), true);
    assert.equal(seenAbort.get(2), true);

    const toolResults = res.newMessages.filter((m) => m.role === 'toolResult');
    assert.deepEqual(toolResults.map((r) => r.toolCallId), ['a1', 'a2', 'a3']);
    assert.ok(toolResults.every((r) => r.isError === true));
    assert.equal(ensurePairedToolHistory(res.messages), res.messages);
  });

  test('forwards parallelToolCalls to model.stream ONLY when explicitly configured as a boolean (and via Agent)', async () => {
    const capturedOpts = [];
    const makeSpyModel = () => ({
      async *stream(opts) {
        capturedOpts.push(opts);
        yield {
          type: 'done',
          message: createAssistantMessage({ content: 'ok', toolCalls: [], stopReason: 'stop' })
        };
      }
    });

    // Omitted -> property not passed
    await agentLoop([createUserMessage('1')], { messages: [], tools: [] }, { model: makeSpyModel() });
    assert.equal(Object.hasOwn(capturedOpts[0], 'parallelToolCalls'), false);

    // Non-boolean -> property not passed
    await agentLoop(
      [createUserMessage('2')],
      { messages: [], tools: [] },
      { model: makeSpyModel(), parallelToolCalls: 'true' }
    );
    assert.equal(Object.hasOwn(capturedOpts[1], 'parallelToolCalls'), false);

    // Explicit true via Agent
    const agentTrue = new Agent({ model: makeSpyModel(), parallelToolCalls: true });
    await agentTrue.prompt('3');
    assert.equal(Object.hasOwn(capturedOpts[2], 'parallelToolCalls'), true);
    assert.equal(capturedOpts[2].parallelToolCalls, true);

    // Explicit false via Agent
    const agentFalse = new Agent({ model: makeSpyModel(), parallelToolCalls: false });
    await agentFalse.prompt('4');
    assert.equal(Object.hasOwn(capturedOpts[3], 'parallelToolCalls'), true);
    assert.equal(capturedOpts[3].parallelToolCalls, false);
  });

  test('Agent forwards isParallelSafeTool and maxParallelTools', async () => {
    let active = 0;
    let maxActive = 0;
    const model = createMockModel([
      {
        toolCalls: [
          { id: 'x1', name: 'safe_op', arguments: { id: 1 } },
          { id: 'x2', name: 'safe_op', arguments: { id: 2 } },
          { id: 'x3', name: 'safe_op', arguments: { id: 3 } }
        ]
      },
      { content: 'done' }
    ]);

    const agent = new Agent({
      model,
      isParallelSafeTool: (name) => name === 'safe_op',
      maxParallelTools: 99, // clamped to 16
      tools: [
        {
          name: 'safe_op',
          description: 'Safe op',
          parameters: { type: 'object', properties: {} },
          async execute() {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await sleep(50);
            active -= 1;
            return 'ok';
          }
        }
      ]
    });

    const res = await agent.prompt('run');
    assert.equal(maxActive, 3);
    assert.equal(res.lastAssistantMessage.content, 'done');
  });
});
