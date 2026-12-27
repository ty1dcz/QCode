import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createUserMessage, createAssistantMessage, normalizeUsage } from '../src/ai/types.js';
import { ModelClient } from '../src/ai/model-client.js';
import { agentLoop } from '../src/core/agent-loop.js';
import { Agent } from '../src/core/agent.js';
import { createMockModel } from './mock-model.js';

function makeByteStream(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    }
  });
}

describe('agentLoop v2 primitives', () => {
  test('activateTools unlocks deferred tools immediately for round 2 of the same turn and emits tools_activated', async () => {
    const deferredTool = {
      name: 'secret_calc',
      description: 'Add two numbers',
      parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
      async execute(args) {
        return { content: String(args.a + args.b), details: { sum: args.a + args.b } };
      }
    };
    const inlineTool = {
      name: 'inline_ping',
      description: 'Inline activated tool',
      parameters: { type: 'object', properties: {} },
      async execute() {
        return 'pong';
      }
    };

    const activatedCallbackBatches = [];
    const model = createMockModel([
      {
        toolCalls: [{ id: 'tc1', name: 'tool_search', arguments: { query: 'calc' } }]
      },
      {
        toolCalls: [
          { id: 'tc2', name: 'secret_calc', arguments: { a: 2, b: 3 } },
          { id: 'tc3', name: 'inline_ping', arguments: {} }
        ]
      },
      {
        content: '2 + 3 = 5, ping = pong'
      }
    ]);

    const tools = [
      {
        name: 'tool_search',
        description: 'Search and activate tools',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
        async execute() {
          return {
            content: 'Activated secret_calc and inline_ping',
            details: { activateTools: ['secret_calc', inlineTool, 'secret_calc'] }
          };
        }
      }
    ];

    const events = [];
    const result = await agentLoop(
      [createUserMessage('Find calc tool and add 2 + 3')],
      { messages: [], tools },
      {
        model,
        resolveToolByName: async (name) => (name === 'secret_calc' ? deferredTool : null),
        onActivateTools: async (activated) => {
          activatedCallbackBatches.push(activated.map((t) => t.name));
        }
      },
      undefined,
      (evt) => events.push(evt)
    );

    assert.deepEqual(
      model.calls[0].tools.map((t) => t.name),
      ['tool_search']
    );
    assert.deepEqual(
      model.calls[1].tools.map((t) => t.name),
      ['tool_search', 'secret_calc', 'inline_ping']
    );

    const activatedEvents = events.filter((e) => e.type === 'tools_activated');
    assert.equal(activatedEvents.length, 1);
    assert.deepEqual(activatedEvents[0].tools, ['secret_calc', 'inline_ping']);
    assert.deepEqual(activatedCallbackBatches, [['secret_calc', 'inline_ping']]);

    const toolEnds = events.filter((e) => e.type === 'tool_execution_end');
    assert.equal(toolEnds.length, 3);
    assert.equal(toolEnds[1].toolName, 'secret_calc');
    assert.equal(toolEnds[1].isError, false);
    assert.equal(toolEnds[1].result, '5');
    assert.equal(toolEnds[2].toolName, 'inline_ping');
    assert.equal(toolEnds[2].result, 'pong');
    assert.equal(result.limitReached, false);
    assert.equal(result.limitReason, null);
  });

  test('repeated identical tool call triggers loop_warning at 3 and graceful loop_detected wrap-up at 5', async () => {
    const model = createMockModel([
      // Vary key order and whitespace to verify canonicalization.
      { toolCalls: [{ id: 'c1', name: 'probe', arguments: { a: 1, b: 'foo bar' } }] },
      { toolCalls: [{ id: 'c2', name: 'probe', arguments: { b: 'foo   bar ', a: 1 } }] },
      { toolCalls: [{ id: 'c3', name: 'probe', arguments: { a: 1, b: 'foo bar' } }] },
      { toolCalls: [{ id: 'c4', name: 'probe', arguments: { b: 'foo bar', a: 1 } }] },
      { toolCalls: [{ id: 'c5', name: 'probe', arguments: { a: 1, b: 'foo bar' } }] },
      { content: 'Stopped after repeated probe calls; please specify a different target.' }
    ]);

    let probeRuns = 0;
    const tools = [
      {
        name: 'probe',
        description: 'Probe something',
        parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'string' } } },
        async execute() {
          probeRuns += 1;
          return 'same output';
        }
      }
    ];

    const events = [];
    const result = await agentLoop(
      [createUserMessage('keep probing')],
      { messages: [], tools },
      { model, maxToolRounds: 10 },
      undefined,
      (evt) => events.push(evt)
    );

    assert.equal(probeRuns, 5);
    assert.equal(result.limitReached, true);
    assert.equal(result.limitReason, 'loop_detected');
    assert.equal(result.metrics.limitReached, true);
    assert.equal(result.metrics.limitReason, 'loop_detected');

    const warnings = events.filter((e) => e.type === 'loop_warning');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].toolName, 'probe');
    assert.equal(warnings[0].count, 3);
    assert.equal(warnings[0].reason, 'repeated_call');
    assert.match(warnings[0].message, /\[Loop Detection\]/);

    // Transient nudge injected into round 4 (index 3) only, and NOT persisted in messages.
    const round4Last = model.calls[3].messages.at(-1);
    assert.equal(round4Last.role, 'user');
    assert.match(round4Last.content, /\[Loop Detection\]/);
    const round5HasNudge = model.calls[4].messages.some(
      (m) => typeof m.content === 'string' && m.content.includes('[Loop Detection]')
    );
    assert.equal(round5HasNudge, false);
    assert.equal(
      result.messages.some((m) => typeof m.content === 'string' && m.content.includes('[Loop Detection]')),
      false
    );

    // Wrap-up call ran with tools: [].
    assert.deepEqual(model.calls[5].tools, []);
    assert.equal(
      result.lastAssistantMessage.content,
      'Stopped after repeated probe calls; please specify a different target.'
    );
    const agentEnd = events.at(-1);
    assert.equal(agentEnd.type, 'agent_end');
    assert.equal(agentEnd.limitReached, true);
    assert.equal(agentEnd.limitReason, 'loop_detected');
    assert.equal(agentEnd.metrics.limitReason, 'loop_detected');
  });

  test('consecutive error rounds trigger loop_warning at 5', async () => {
    const model = createMockModel([
      { toolCalls: [{ id: 'e1', name: 'fail', arguments: { step: 1 } }] },
      { toolCalls: [{ id: 'e2', name: 'fail', arguments: { step: 2 } }] },
      { toolCalls: [{ id: 'e3', name: 'fail', arguments: { step: 3 } }] },
      { toolCalls: [{ id: 'e4', name: 'fail', arguments: { step: 4 } }] },
      { toolCalls: [{ id: 'e5', name: 'fail', arguments: { step: 5 } }] },
      { content: 'Encountered 5 consecutive errors.' }
    ]);

    const tools = [
      {
        name: 'fail',
        description: 'Always fails',
        parameters: { type: 'object', properties: { step: { type: 'number' } } },
        async execute(args) {
          return { content: `err ${args.step}`, details: {}, isError: true };
        }
      }
    ];

    const events = [];
    const result = await agentLoop(
      [createUserMessage('run steps')],
      { messages: [], tools },
      { model, maxToolRounds: 10 },
      undefined,
      (evt) => events.push(evt)
    );

    const warnings = events.filter((e) => e.type === 'loop_warning');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].reason, 'consecutive_errors');
    assert.equal(warnings[0].count, 5);
    assert.equal(warnings[0].toolName, 'fail');
    assert.equal(result.limitReached, false);
    assert.equal(result.limitReason, null);
    assert.match(model.calls[5].messages.at(-1).content, /\[Loop Detection\]/);
  });

  test('emits llm_trace on every round with cacheReported false for null and true for 0, plus meta fields', async () => {
    let callIdx = 0;
    const metaModel = {
      model: 'mock-telemetry-model',
      async *stream({ tools = [], onMeta } = {}) {
        callIdx += 1;
        if (callIdx === 1) {
          onMeta?.({
            retryCount: 2,
            httpStatus: 200,
            requestChars: 420,
            toolCount: tools.length,
            model: 'mock-telemetry-model'
          });
          yield { type: 'text_delta', delta: 'calling' };
          yield {
            type: 'done',
            message: createAssistantMessage({
              content: 'calling',
              toolCalls: [{ id: 't1', name: 'ping', arguments: {} }],
              usage: normalizeUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }),
              stopReason: 'toolUse'
            })
          };
          return;
        }
        onMeta?.({
          retryCount: 0,
          httpStatus: 200,
          requestChars: 512,
          toolCount: tools.length,
          model: 'mock-telemetry-model'
        });
        yield { type: 'text_delta', delta: 'done' };
        yield {
          type: 'done',
          message: createAssistantMessage({
            content: 'done',
            toolCalls: [],
            usage: normalizeUsage({
              prompt_tokens: 150,
              completion_tokens: 10,
              total_tokens: 160,
              prompt_tokens_details: { cached_tokens: 0 }
            }),
            stopReason: 'stop'
          })
        };
      }
    };

    const tools = [
      {
        name: 'ping',
        description: 'ping',
        parameters: { type: 'object', properties: {} },
        async execute() {
          return 'pong';
        }
      }
    ];

    const events = [];
    await agentLoop(
      [createUserMessage('check trace')],
      { messages: [], tools },
      { model: metaModel },
      undefined,
      (evt) => events.push(evt)
    );

    const traces = events.filter((e) => e.type === 'llm_trace').map((e) => e.trace);
    assert.equal(traces.length, 2);

    assert.equal(traces[0].round, 1);
    assert.equal(traces[0].model, 'mock-telemetry-model');
    assert.equal(traces[0].cachedTokens, null);
    assert.equal(traces[0].cacheReported, false);
    assert.equal(traces[0].retryCount, 2);
    assert.equal(traces[0].httpStatus, 200);
    assert.equal(traces[0].requestChars, 420);
    assert.equal(traces[0].toolCount, 1);
    assert.equal(traces[0].stopReason, 'toolUse');
    assert.equal(traces[0].error, null);
    assert.equal(traces[0].limitReason, null);
    assert.match(traces[0].id, /^tr-\d+-1$/);

    assert.equal(traces[1].round, 2);
    assert.equal(traces[1].cachedTokens, 0);
    assert.equal(traces[1].cacheReported, true);
    assert.equal(traces[1].cacheRate, 0);
    assert.equal(traces[1].retryCount, 0);
    assert.equal(traces[1].httpStatus, 200);
    assert.equal(traces[1].requestChars, 512);
    assert.equal(traces[1].toolCount, 1);
    assert.equal(traces[1].stopReason, 'stop');
  });

  test('ModelClient emits sanitized onMeta with retryCount, httpStatus, requestChars, toolCount, model', async () => {
    let calls = 0;
    const fakeFetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 503 });
      }
      return new Response(
        makeByteStream(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']),
        { status: 200 }
      );
    };

    const metas = [];
    const client = new ModelClient({
      apiKey: 'sk-super-secret-should-not-leak',
      baseUrl: 'https://example.test/v1',
      model: 'gpt-test',
      retryBaseDelayMs: 0,
      fetchImpl: fakeFetch
    });

    const msg = await client.chat({
      messages: [{ role: 'user', content: 'sensitive prompt text' }],
      tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object', properties: {} } }],
      onMeta: (m) => metas.push(m)
    });

    assert.equal(msg.content, 'ok');
    assert.equal(metas.length, 1);
    assert.deepEqual(
      Object.keys(metas[0]).sort(),
      ['httpStatus', 'model', 'rateLimits', 'requestChars', 'retryCount', 'toolCount', 'turnState']
    );
    assert.equal(metas[0].retryCount, 1);
    assert.equal(metas[0].httpStatus, 200);
    assert.equal(metas[0].toolCount, 1);
    assert.equal(metas[0].model, 'gpt-test');
    assert.ok(metas[0].requestChars > 0);
    const serialized = JSON.stringify(metas[0]);
    assert.equal(serialized.includes('sk-super-secret'), false);
    assert.equal(serialized.includes('sensitive prompt text'), false);
  });

  test('Agent forwards resolveToolByName and onActivateTools and supports setTools', async () => {
    const activated = [];
    const extraTool = {
      name: 'extra',
      description: 'extra tool',
      parameters: { type: 'object', properties: {} },
      async execute() {
        return 'extra-ok';
      }
    };
    const model = createMockModel([
      { toolCalls: [{ id: 'a1', name: 'unlock', arguments: {} }] },
      { toolCalls: [{ id: 'a2', name: 'extra', arguments: {} }] },
      { content: 'all set' }
    ]);

    const agent = new Agent({
      model,
      tools: [
        {
          name: 'unlock',
          description: 'unlock extra',
          parameters: { type: 'object', properties: {} },
          async execute() {
            return { content: 'unlocked', details: { activateTools: ['extra'] } };
          }
        }
      ],
      resolveToolByName: (name) => (name === 'extra' ? extraTool : null),
      onActivateTools: (list) => activated.push(...list.map((t) => t.name))
    });

    const res = await agent.prompt('go');
    assert.equal(res.lastAssistantMessage.content, 'all set');
    assert.deepEqual(activated, ['extra']);

    agent.setTools([extraTool]);
    assert.deepEqual(agent.state.tools.map((t) => t.name), ['extra']);
  });

  test('forwards stream_retry and rolls back interrupted thinking when resetThinking is true', async () => {
    const retryingModel = {
      model: 'mock-retry-thinking-model',
      async *stream() {
        yield { type: 'thinking_delta', delta: 'interrupted attempt thought' };
        yield {
          type: 'stream_retry',
          attempt: 1,
          maxRetries: 3,
          reason: 'terminated (UND_ERR_SOCKET: other side closed)',
          resetThinking: true
        };
        yield { type: 'thinking_delta', delta: 'fresh thought' };
        yield { type: 'text_delta', delta: 'final answer' };
        yield {
          type: 'done',
          message: createAssistantMessage({
            content: 'final answer',
            toolCalls: [],
            usage: null,
            stopReason: 'stop'
          })
        };
      }
    };

    const events = [];
    const thinkingSnapshots = [];
    const result = await agentLoop(
      [createUserMessage('answer with thinking')],
      { messages: [], tools: [] },
      { model: retryingModel },
      undefined,
      (evt) => {
        events.push(evt);
        if (evt.type === 'message_update' && evt.assistantMessageEvent?.type === 'thinking_delta') {
          thinkingSnapshots.push(evt.message?.thinking);
        }
      }
    );

    const retryEvents = events.filter((e) => e.type === 'stream_retry');
    assert.equal(retryEvents.length, 1);
    assert.deepEqual(retryEvents[0], {
      type: 'stream_retry',
      round: 1,
      attempt: 1,
      maxRetries: 3,
      reason: 'terminated (UND_ERR_SOCKET: other side closed)',
      resetThinking: true
    });

    assert.deepEqual(thinkingSnapshots, ['interrupted attempt thought', 'fresh thought']);

    const persistedAssistant = result.messages.find((m) => m.role === 'assistant');
    assert.ok(persistedAssistant);
    assert.equal(persistedAssistant.thinking, 'fresh thought');
    assert.equal(persistedAssistant.content, 'final answer');
    assert.equal(result.lastAssistantMessage.thinking, 'fresh thought');
    assert.equal(result.lastAssistantMessage.content, 'final answer');
  });
});
