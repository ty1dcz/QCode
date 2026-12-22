import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  createUserMessage,
  createCustomMessage
} from '../src/ai/types.js';
import { agentLoop } from '../src/core/agent-loop.js';
import { Agent } from '../src/core/agent.js';
import { defaultConvertToLlm, createCompactingTransform } from '../src/core/context.js';
import { createMockModel } from './mock-model.js';

describe('agentLoop', () => {
  test('emits full pi event sequence in order for a tool-calling run', async () => {
    const model = createMockModel([
      {
        chunks: ['Let me check.'],
        toolCalls: [{ id: 'tc1', name: 'lookup', arguments: { q: 'pi' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
      },
      {
        chunks: ['Done: ', 'found pi.'],
        usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 }
      }
    ]);

    const tools = [
      {
        name: 'lookup',
        description: 'Lookup value',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
        async execute(args, ctx) {
          ctx.onUpdate({ status: 'searching', q: args.q });
          return { content: `result:${args.q}`, details: { matched: true } };
        }
      }
    ];

    const events = [];
    const result = await agentLoop(
      [createUserMessage('Find pi')],
      { systemPrompt: 'sys', messages: [], tools },
      { model },
      undefined,
      (evt) => events.push(evt)
    );

    const sequence = events.map((e) => e.type);
    assert.deepEqual(sequence, [
      'agent_start',
      // User prompt appended
      'message_start',
      'message_end',
      // Turn 1 (assistant requests tool)
      'turn_start',
      'message_start',
      'message_update', // text_delta
      'message_update', // toolcall_delta
      'message_update', // done
      'message_end',
      // Tool execution
      'tool_execution_start',
      'tool_execution_update',
      'tool_execution_end',
      'message_start', // toolResult
      'message_end',
      'turn_end',
      // Turn 2 (final answer)
      'turn_start',
      'message_start',
      'message_update', // text_delta 1
      'message_update', // text_delta 2
      'message_update', // done
      'message_end',
      'turn_end',
      'agent_end'
    ]);

    const toolEnd = events.find((e) => e.type === 'tool_execution_end');
    assert.equal(toolEnd.toolCallId, 'tc1');
    assert.equal(toolEnd.toolName, 'lookup');
    assert.equal(toolEnd.isError, false);
    assert.equal(toolEnd.result, 'result:pi');

    assert.equal(result.toolRounds, 1);
    assert.equal(result.aborted, false);
    assert.equal(result.lastAssistantMessage.content, 'Done: found pi.');
    assert.equal(result.usage.promptTokens, 30);
    assert.equal(result.usage.completionTokens, 11);
    assert.equal(result.usage.totalTokens, 41);
  });

  test('captures multi-round tool calls and feeds tool errors (isError: true) back to model', async () => {
    const model = createMockModel([
      {
        toolCalls: [{ id: 'c1', name: 'fail_tool', arguments: {} }]
      },
      {
        toolCalls: [{ id: 'c2', name: 'missing_tool', arguments: {} }]
      },
      {
        content: 'Recovered from both errors.'
      }
    ]);

    const tools = [
      {
        name: 'fail_tool',
        description: 'Always throws',
        parameters: { type: 'object', properties: {} },
        async execute() {
          throw new Error('boom from tool');
        }
      }
    ];

    const events = [];
    const result = await agentLoop(
      [createUserMessage('try')],
      { messages: [], tools },
      { model },
      undefined,
      (evt) => events.push(evt)
    );

    const toolEnds = events.filter((e) => e.type === 'tool_execution_end');
    assert.equal(toolEnds.length, 2);
    assert.equal(toolEnds[0].isError, true);
    assert.equal(toolEnds[0].result, 'boom from tool');
    assert.equal(toolEnds[1].isError, true);
    assert.match(toolEnds[1].result, /Tool not found: missing_tool/);

    // Verify both tool error messages were converted and sent to the model on round 3.
    const thirdCallMessages = model.calls[2].messages;
    const toolWireMsgs = thirdCallMessages.filter((m) => m.role === 'tool');
    assert.deepEqual(
      toolWireMsgs.map((m) => ({ id: m.tool_call_id, content: m.content })),
      [
        { id: 'c1', content: 'boom from tool' },
        { id: 'c2', content: 'Tool not found: missing_tool' }
      ]
    );
    assert.equal(result.toolRounds, 2);
    assert.equal(result.lastAssistantMessage.content, 'Recovered from both errors.');
  });

  test('maxToolRounds guard stops cleanly and emits turn_end + agent_end', async () => {
    const model = createMockModel([
      { toolCalls: [{ id: 'r1', name: 'noop', arguments: {} }] },
      { toolCalls: [{ id: 'r2', name: 'noop', arguments: {} }] },
      { toolCalls: [{ id: 'r3', name: 'noop', arguments: {} }] }
    ]);

    let toolRuns = 0;
    const tools = [
      {
        name: 'noop',
        description: 'noop',
        parameters: { type: 'object', properties: {} },
        async execute() {
          toolRuns += 1;
          return 'ok';
        }
      }
    ];

    const events = [];
    await assert.rejects(
      () => agentLoop(
        [createUserMessage('loop')],
        { messages: [], tools },
        { model, maxToolRounds: 2 },
        undefined,
        (evt) => events.push(evt)
      ),
      /tool-call limit/i
    );

    assert.equal(toolRuns, 2);
    assert.equal(events.at(-1).type, 'agent_end');
    assert.equal(events.at(-2).type, 'turn_end');
  });

  test('steering interrupts mid-tool-batch, skips remaining tools, and injects steering next turn', async () => {
    const steeringQueue = [];
    const executed = [];

    const model = createMockModel([
      {
        toolCalls: [
          { id: 't1', name: 'step', arguments: { id: 1 } },
          { id: 't2', name: 'step', arguments: { id: 2 } },
          { id: 't3', name: 'step', arguments: { id: 3 } }
        ]
      },
      {
        content: 'Switched course per user steering.'
      }
    ]);

    const tools = [
      {
        name: 'step',
        description: 'Run step',
        parameters: { type: 'object', properties: { id: { type: 'number' } } },
        async execute(args) {
          executed.push(args.id);
          if (args.id === 1) {
            steeringQueue.push(createUserMessage('Stop and do B instead'));
          }
          return `done-${args.id}`;
        }
      }
    ];

    const events = [];
    const result = await agentLoop(
      [createUserMessage('Run all steps')],
      { messages: [], tools },
      {
        model,
        getSteeringMessages: () => {
          const items = steeringQueue.splice(0, steeringQueue.length);
          return items;
        }
      },
      undefined,
      (evt) => events.push(evt)
    );

    assert.deepEqual(executed, [1]);

    const toolEnds = events.filter((e) => e.type === 'tool_execution_end');
    assert.equal(toolEnds.length, 3);
    assert.equal(toolEnds[0].isError, false);
    assert.equal(toolEnds[0].result, 'done-1');
    assert.equal(toolEnds[1].isError, true);
    assert.equal(toolEnds[1].result, 'Skipped due to queued user steering.');
    assert.equal(toolEnds[2].isError, true);
    assert.equal(toolEnds[2].result, 'Skipped due to queued user steering.');

    const secondCallMessages = model.calls[1].messages;
    assert.equal(secondCallMessages.at(-1).role, 'user');
    assert.equal(secondCallMessages.at(-1).content, 'Stop and do B instead');
    assert.equal(result.lastAssistantMessage.content, 'Switched course per user steering.');
  });

  test('followUp queue runs after turn finishes with no tool calls', async () => {
    const followUps = [createUserMessage('And also summarize it.')];
    const model = createMockModel([
      { content: 'First answer.' },
      { content: 'Summary.' }
    ]);

    const result = await agentLoop(
      [createUserMessage('Explain X')],
      { messages: [], tools: [] },
      {
        model,
        getFollowUpMessages: () => followUps.splice(0, followUps.length)
      }
    );

    assert.equal(model.getCallCount(), 2);
    assert.equal(model.calls[1].messages.at(-1).content, 'And also summarize it.');
    assert.equal(result.lastAssistantMessage.content, 'Summary.');
  });

  test('AbortSignal stops cleanly mid-stream and mid-tool', async () => {
    // 1. Mid-stream abort
    const streamAbort = new AbortController();
    const streamModel = createMockModel([
      { chunks: ['part1', 'part2', 'part3'], delayMs: 20 }
    ]);
    const streamEvents = [];
    const streamRes = await agentLoop(
      [createUserMessage('stream please')],
      { messages: [], tools: [] },
      { model: streamModel },
      streamAbort.signal,
      (evt) => {
        streamEvents.push(evt);
        if (evt.type === 'message_update' && evt.assistantMessageEvent?.type === 'text_delta') {
          streamAbort.abort();
        }
      }
    );
    assert.equal(streamRes.aborted, true);
    assert.equal(streamEvents.at(-1).type, 'agent_end');
    assert.equal(streamEvents.at(-1).aborted, true);
    assert.equal(streamRes.lastAssistantMessage.stopReason, 'aborted');

    // 2. Mid-tool abort
    const toolAbort = new AbortController();
    const toolModel = createMockModel([
      {
        toolCalls: [
          { id: 'a1', name: 'slow', arguments: {} },
          { id: 'a2', name: 'slow', arguments: {} }
        ]
      },
      { content: 'should never run' }
    ]);
    let toolCallsExecuted = 0;
    const toolEvents = [];
    const toolRes = await agentLoop(
      [createUserMessage('run slow')],
      {
        messages: [],
        tools: [
          {
            name: 'slow',
            description: 'slow tool',
            parameters: { type: 'object', properties: {} },
            async execute(_args, ctx) {
              toolCallsExecuted += 1;
              toolAbort.abort();
              assert.equal(ctx.signal.aborted, true);
              throw new DOMException('Aborted', 'AbortError');
            }
          }
        ]
      },
      { model: toolModel },
      toolAbort.signal,
      (evt) => toolEvents.push(evt)
    );

    assert.equal(toolRes.aborted, true);
    assert.equal(toolCallsExecuted, 1);
    assert.equal(toolModel.getCallCount(), 1);
    assert.equal(toolEvents.at(-1).type, 'agent_end');
    assert.equal(toolEvents.at(-1).aborted, true);
  });

  test('transformContext and convertToLlm isolate custom non-LLM entries from wire calls', async () => {
    const model = createMockModel(['clean reply']);
    let transformSawCustom = false;
    const existingMessages = [
      createUserMessage('hello'),
      createCustomMessage({ customType: 'ui_banner', content: 'SECRET_UI_ONLY', displayOnly: true }),
      createCustomMessage({ customType: 'note', content: 'DROP_BY_DEFAULT', display: true })
    ];

    await agentLoop(
      [],
      { messages: existingMessages, tools: [] },
      {
        model,
        transformContext: (msgs) => {
          transformSawCustom = msgs.some((m) => m.role === 'custom');
          return createCompactingTransform({ maxMessages: 10, keepRecent: 10 })(msgs);
        },
        convertToLlm: defaultConvertToLlm
      }
    );

    assert.equal(transformSawCustom, true);
    const wire = model.calls[0].messages;
    assert.deepEqual(wire, [{ role: 'user', content: 'hello' }]);
  });
});

describe('Agent class', () => {
  test('supports subscribe/unsubscribe, prompt, steer, followUp, abort, and reset', async () => {
    const model = createMockModel([
      {
        toolCalls: [
          { id: 'x1', name: 'trigger', arguments: { id: 1 } },
          { id: 'x2', name: 'trigger', arguments: { id: 2 } }
        ]
      },
      { content: 'after steer' },
      { content: 'after followUp' }
    ]);

    const agent = new Agent({
      systemPrompt: 'base',
      model,
      tools: [
        {
          name: 'trigger',
          description: 'Queues steer and followUp on first run',
          parameters: { type: 'object', properties: { id: { type: 'number' } } },
          async execute(args) {
            if (args.id === 1) {
              const c1 = agent.steer('redirect now');
              const c2 = agent.followUp('then finish');
              assert.deepEqual(c1, { steering: 1, followUp: 0 });
              assert.deepEqual(c2, { steering: 1, followUp: 1 });
            }
            return `ran-${args.id}`;
          }
        }
      ]
    });

    const eventsA = [];
    const eventsB = [];
    const unsubA = agent.subscribe((e) => eventsA.push(e.type));
    const unsubB = agent.subscribe((e) => eventsB.push(e.type));
    unsubB();

    const res = await agent.prompt('start');
    assert.equal(res.lastAssistantMessage.content, 'after followUp');
    assert.equal(eventsA.length > 0, true);
    assert.equal(eventsB.length, 0);
    assert.equal(agent.state.isStreaming, false);
    assert.deepEqual(agent.state.pendingToolCalls, []);
    assert.deepEqual(agent.getQueueCounts(), { steering: 0, followUp: 0 });
    unsubA();

    agent.setSystemPrompt('updated');
    assert.equal(agent.state.systemPrompt, 'updated');
    agent.setTools([]);
    assert.deepEqual(agent.state.tools, []);
    agent.replaceMessages([createUserMessage('replaced')]);
    assert.equal(agent.state.messages.length, 1);

    // Abort while running
    const slowAgent = new Agent({
      model: createMockModel([{ chunks: ['a', 'b', 'c'], delayMs: 30 }])
    });
    const runPromise = slowAgent.prompt('go');
    setTimeout(() => slowAgent.abort(), 10);
    const abortedRes = await runPromise;
    assert.equal(abortedRes.aborted, true);

    // Concurrent prompt rejection
    const busyAgent = new Agent({
      model: createMockModel([{ chunks: ['a', 'b'], delayMs: 25 }])
    });
    const first = busyAgent.prompt('one');
    await assert.rejects(() => busyAgent.prompt('two'), /already running/i);
    await first;

    agent.steer('pending');
    agent.followUp('pending');
    agent.reset();
    assert.deepEqual(agent.state.messages, []);
    assert.deepEqual(agent.getQueueCounts(), { steering: 0, followUp: 0 });
    assert.equal(agent.state.error, null);
  });
});
