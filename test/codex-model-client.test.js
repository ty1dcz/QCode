import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createTurnContextMeta, normalizeUsage } from '../src/ai/types.js';
import {
  ModelClient,
  parseRetryAfterMs,
  parseRateLimitHeaders,
  toResponsesApiRequest,
  parseResponsesSseEvent
} from '../src/ai/model-client.js';

function makeSseResponse(chunks, headers = {}) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream', ...headers }
  });
}

async function collectEvents(iterable) {
  const events = [];
  for await (const evt of iterable) {
    events.push(evt);
  }
  return events;
}

describe('parseRetryAfterMs', () => {
  const fixedNow = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');

  test('parses integer, zero, and fractional delta seconds', () => {
    assert.equal(parseRetryAfterMs('2', fixedNow), 2000);
    assert.equal(parseRetryAfterMs('0', fixedNow), 0);
    assert.equal(parseRetryAfterMs(0, fixedNow), 0);
    assert.equal(parseRetryAfterMs('0.5', fixedNow), 500);
    assert.equal(parseRetryAfterMs(' 1.234 ', fixedNow), 1234);
  });

  test('clamps delta seconds above 15000ms', () => {
    assert.equal(parseRetryAfterMs('15', fixedNow), 15000);
    assert.equal(parseRetryAfterMs('15.5', fixedNow), 15000);
    assert.equal(parseRetryAfterMs('120', fixedNow), 15000);
  });

  test('parses HTTP-date relative to nowMs and clamps cleanly', () => {
    assert.equal(parseRetryAfterMs('Wed, 21 Oct 2026 07:28:05 GMT', fixedNow), 5000);
    assert.equal(parseRetryAfterMs('Wed, 21 Oct 2026 07:29:00 GMT', fixedNow), 15000);
    assert.equal(parseRetryAfterMs('Wed, 21 Oct 2026 07:27:50 GMT', fixedNow), 0);
  });

  test('returns null for invalid, negative, or empty values', () => {
    assert.equal(parseRetryAfterMs(null, fixedNow), null);
    assert.equal(parseRetryAfterMs(undefined, fixedNow), null);
    assert.equal(parseRetryAfterMs('', fixedNow), null);
    assert.equal(parseRetryAfterMs('   ', fixedNow), null);
    assert.equal(parseRetryAfterMs('-1', fixedNow), null);
    assert.equal(parseRetryAfterMs('-0.5', fixedNow), null);
    assert.equal(parseRetryAfterMs('+2', fixedNow), null);
    assert.equal(parseRetryAfterMs('1e2', fixedNow), null);
    assert.equal(parseRetryAfterMs('not-a-date', fixedNow), null);
    assert.equal(parseRetryAfterMs('Infinity', fixedNow), null);
    assert.equal(parseRetryAfterMs(true, fixedNow), null);
    assert.equal(parseRetryAfterMs({}, fixedNow), null);
  });
});

describe('parseRateLimitHeaders', () => {
  test('extracts sanitized fields from Fetch Headers and plain objects', () => {
    const headers = new Headers({
      'x-ratelimit-remaining-requests': '42',
      'x-ratelimit-remaining-tokens': '0',
      'x-ratelimit-reset-requests': '6m0s',
      'x-ratelimit-reset-tokens': '250ms',
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-limit-tokens': '90000'
    });
    assert.deepEqual(parseRateLimitHeaders(headers), {
      remainingRequests: 42,
      remainingTokens: 0,
      resetRequests: '6m0s',
      resetTokens: '250ms',
      limitRequests: 100,
      limitTokens: 90000
    });

    const plain = {
      'X-RateLimit-Remaining-Requests': '7',
      'X-RateLimit-Reset-Tokens': '1s\r\nignored'
    };
    assert.deepEqual(parseRateLimitHeaders(plain), {
      remainingRequests: 7,
      remainingTokens: null,
      resetRequests: null,
      resetTokens: '1s ignored',
      limitRequests: null,
      limitTokens: null
    });
  });

  test('returns null when no valid rate limit headers are present', () => {
    assert.equal(parseRateLimitHeaders(null), null);
    assert.equal(parseRateLimitHeaders(undefined), null);
    assert.equal(parseRateLimitHeaders(new Headers({ 'content-type': 'text/event-stream' })), null);
    assert.equal(parseRateLimitHeaders({ 'x-ratelimit-remaining-requests': '-5', 'x-ratelimit-limit-tokens': 'abc' }), null);
  });
});

describe('ModelClient Codex options and telemetry', () => {
  test('includes parallel_tool_calls only when typeof opts.parallelToolCalls is boolean', async () => {
    const seenBodies = [];
    const fetchImpl = async (_url, init) => {
      seenBodies.push(JSON.parse(init.body));
      return makeSseResponse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
    };

    const client = new ModelClient({ apiKey: 'test-key', fetchImpl });
    await client.chat({ messages: [{ role: 'user', content: 'a' }] });
    await client.chat({ messages: [{ role: 'user', content: 'b' }], parallelToolCalls: 'true' });
    await client.chat({ messages: [{ role: 'user', content: 'c' }], parallelToolCalls: true });
    await client.chat({ messages: [{ role: 'user', content: 'd' }], parallelToolCalls: false });

    assert.equal('parallel_tool_calls' in seenBodies[0], false);
    assert.equal('parallel_tool_calls' in seenBodies[1], false);
    assert.equal(seenBodies[2].parallel_tool_calls, true);
    assert.equal(seenBodies[3].parallel_tool_calls, false);
  });

  test('strips parallel_tool_calls on 400 rejection mentioning parallel_tool_calls without breaking other fields', async () => {
    const seenBodies = [];
    const fetchImpl = async (_url, init) => {
      seenBodies.push(JSON.parse(init.body));
      if (seenBodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Unsupported parameter: parallel_tool_calls' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return makeSseResponse(['data: {"choices":[{"delta":{"content":"retried"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
    };

    const client = new ModelClient({ apiKey: 'test-key', fetchImpl });
    const msg = await client.chat({ messages: [{ role: 'user', content: 'go' }], parallelToolCalls: false });

    assert.equal(seenBodies.length, 2);
    assert.equal(seenBodies[0].parallel_tool_calls, false);
    assert.equal('parallel_tool_calls' in seenBodies[1], false);
    assert.deepEqual(seenBodies[1].stream_options, { include_usage: true });
    assert.equal(msg.content, 'retried');
  });

  test('captures and replays x-codex-turn-state, exposes rateLimits via onMeta, and rejects CRLF injection', async () => {
    const seenHeaders = [];
    let callIdx = 0;
    const fetchImpl = async (_url, init) => {
      seenHeaders.push(init.headers);
      callIdx += 1;
      return makeSseResponse(
        ['data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'],
        callIdx === 1
          ? {
            'x-codex-turn-state': 'ts-server-001',
            'x-ratelimit-remaining-requests': '99',
            'x-ratelimit-limit-requests': '100',
            'x-ratelimit-reset-requests': '1s'
          }
          : {
            'x-codex-turn-state': 'ts-server-002'
          }
      );
    };

    const client = new ModelClient({ apiKey: 'sk-secret-do-not-expose', fetchImpl });
    const metas = [];

    await collectEvents(client.stream({
      messages: [{ role: 'user', content: 'turn 1' }],
      turnState: 'ts-caller-001',
      onMeta: (m) => metas.push(m)
    }));

    assert.equal(seenHeaders[0]['x-codex-turn-state'], 'ts-caller-001');
    assert.equal(metas[0].turnState, 'ts-server-001');
    assert.deepEqual(metas[0].rateLimits, {
      remainingRequests: 99,
      remainingTokens: null,
      resetRequests: '1s',
      resetTokens: null,
      limitRequests: 100,
      limitTokens: null
    });
    assert.equal(JSON.stringify(metas[0]).includes('sk-secret-do-not-expose'), false);
    assert.equal('authorization' in metas[0], false);
    assert.equal('Authorization' in metas[0], false);

    // CRLF / control-char injection must be rejected and omitted from request headers.
    await collectEvents(client.stream({
      messages: [{ role: 'user', content: 'turn 2' }],
      turnState: 'bad-state\r\nX-Injected: evil',
      onMeta: (m) => metas.push(m)
    }));
    assert.equal('x-codex-turn-state' in seenHeaders[1], false);
    assert.equal(metas[1].turnState, 'ts-server-002');
    assert.equal(metas[1].rateLimits, null);
  });

  test('ignores malformed server x-codex-turn-state and replays valid token across 429 retry', async () => {
    const seenHeaders = [];
    let attempt = 0;
    const fetchImpl = async (_url, init) => {
      seenHeaders.push({ ...init.headers });
      attempt += 1;
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
          status: 429,
          headers: {
            'Retry-After': '0',
            'x-codex-turn-state': 'ts-sticky-429',
            'x-ratelimit-remaining-requests': '0'
          }
        });
      }
      return makeSseResponse(
        ['data: {"choices":[{"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']
      );
    };

    const client = new ModelClient({ apiKey: 'test-key', retryBaseDelayMs: 5, fetchImpl });
    const metas = [];
    await collectEvents(client.stream({
      messages: [{ role: 'user', content: 'retry' }],
      onMeta: (m) => metas.push(m)
    }));

    assert.equal(attempt, 2);
    assert.equal('x-codex-turn-state' in seenHeaders[0], false);
    assert.equal(seenHeaders[1]['x-codex-turn-state'], 'ts-sticky-429');
    assert.equal(metas[0].turnState, 'ts-sticky-429');
    assert.equal(metas[0].rateLimits.remainingRequests, 0);

    // Server header containing CRLF (simulated via plain header object) is sanitized out.
    const badHeaderClient = new ModelClient({
      apiKey: 'test-key',
      fetchImpl: async () => {
        const res = makeSseResponse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
        Object.defineProperty(res, 'headers', {
          value: { 'x-codex-turn-state': 'evil\r\nX-Bypass: 1' }
        });
        return res;
      }
    });
    const badMetas = [];
    await collectEvents(badHeaderClient.stream({
      messages: [{ role: 'user', content: 'bad server header' }],
      onMeta: (m) => badMetas.push(m)
    }));
    assert.equal(badMetas[0].turnState, null);
  });

  test('createTurnContextMeta produces clean default snapshot without secrets', () => {
    const meta = createTurnContextMeta({
      retryCount: 1,
      httpStatus: 200,
      requestChars: 512,
      toolCount: 3,
      model: 'gpt-test',
      turnState: 'ts-abc',
      rateLimits: null
    });
    assert.deepEqual(meta, {
      retryCount: 1,
      httpStatus: 200,
      requestChars: 512,
      toolCount: 3,
      model: 'gpt-test',
      turnState: 'ts-abc',
      rateLimits: null
    });
  });

  test('normalizeUsage extracts Responses API input_tokens_details.cached_tokens', () => {
    const usage = normalizeUsage({
      input_tokens: 150,
      output_tokens: 30,
      total_tokens: 180,
      input_tokens_details: { cached_tokens: 120 }
    });
    assert.equal(usage.promptTokens, 150);
    assert.equal(usage.completionTokens, 30);
    assert.equal(usage.totalTokens, 180);
    assert.equal(usage.cachedTokens, 120);
    assert.equal(usage.cacheReadTokens, 120);
  });
});

describe('Responses API helpers', () => {
  test('toResponsesApiRequest maps systemPrompt, messages, tools, parallelToolCalls, thinkingLevel, and maxTokens', () => {
    const req = toResponsesApiRequest({
      model: 'gpt-5-codex',
      systemPrompt: 'Be concise.',
      messages: [
        { role: 'system', content: 'Follow rules.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,abc', detail: 'low' } }
          ]
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }
          ]
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'console.log(1);' },
        {
          role: 'assistant',
          content: 'Checking',
          toolCalls: [{ id: 'call_2', name: 'glob', arguments: { pattern: '*.js' } }]
        },
        { role: 'toolResult', toolCallId: 'call_2', content: 'a.js' }
      ],
      tools: [
        { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
        { type: 'function', function: { name: 'glob', description: 'Find files', parameters: { type: 'object', properties: {} }, strict: true } }
      ],
      parallelToolCalls: true,
      thinkingLevel: 'high',
      maxTokens: 2048.9
    });

    assert.equal(req.model, 'gpt-5-codex');
    assert.equal(req.stream, true);
    assert.equal(req.instructions, 'Be concise.\n\nFollow rules.');
    assert.equal(req.parallel_tool_calls, true);
    assert.deepEqual(req.reasoning, { effort: 'high', summary: 'auto' });
    assert.equal(req.max_output_tokens, 2048);
    assert.deepEqual(req.tools, [
      { type: 'function', name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { type: 'function', name: 'glob', description: 'Find files', parameters: { type: 'object', properties: {} }, strict: true }
    ]);
    assert.deepEqual(req.input, [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'Inspect this' },
          { type: 'input_image', image_url: 'data:image/png;base64,abc', detail: 'low' }
        ]
      },
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.js"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'console.log(1);' },
      { role: 'assistant', content: [{ type: 'output_text', text: 'Checking' }] },
      { type: 'function_call', call_id: 'call_2', name: 'glob', arguments: '{"pattern":"*.js"}' },
      { type: 'function_call_output', call_id: 'call_2', output: 'a.js' }
    ]);

    const minimal = toResponsesApiRequest({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'hi' }],
      parallelToolCalls: 'nope',
      thinkingLevel: 'off',
      maxTokens: 0
    });
    assert.equal('instructions' in minimal, false);
    assert.equal('tools' in minimal, false);
    assert.equal('parallel_tool_calls' in minimal, false);
    assert.equal('reasoning' in minimal, false);
    assert.equal('max_output_tokens' in minimal, false);
  });

  test('parseResponsesSseEvent maps text, reasoning, function_call, output_item.done, completed usage, and error events', () => {
    assert.deepEqual(
      parseResponsesSseEvent('response.output_text.delta', { delta: 'Hello ' }),
      { type: 'text_delta', delta: 'Hello ' }
    );
    assert.deepEqual(
      parseResponsesSseEvent('response.reasoning_summary_text.delta', JSON.stringify({ delta: 'Step 1' })),
      { type: 'thinking_delta', delta: 'Step 1' }
    );
    assert.deepEqual(
      parseResponsesSseEvent('response.function_call_arguments.delta', {
        output_index: 1,
        call_id: 'call_99',
        item_id: 'fc_99',
        name: 'read_file',
        delta: '{"path":"a.js"}'
      }),
      {
        type: 'toolcall_delta',
        index: 1,
        id: 'call_99',
        name: 'read_file',
        argumentsDelta: '{"path":"a.js"}'
      }
    );
    assert.deepEqual(
      parseResponsesSseEvent('response.output_item.done', {
        output_index: 0,
        item: {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'echo',
          arguments: '{"text":"hi"}'
        }
      }),
      {
        type: 'toolcall_done',
        index: 0,
        toolCall: {
          id: 'call_1',
          name: 'echo',
          arguments: { text: 'hi' },
          rawArguments: '{"text":"hi"}'
        }
      }
    );
    assert.equal(
      parseResponsesSseEvent('response.output_item.done', {
        output_index: 0,
        item: { type: 'message', content: [{ type: 'output_text', text: 'already streamed' }] }
      }),
      null
    );

    const done = parseResponsesSseEvent('response.completed', {
      response: {
        id: 'resp_123',
        status: 'completed',
        output: [
          { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Thought.' }] },
          { type: 'message', content: [{ type: 'output_text', text: 'Done!' }] },
          { type: 'function_call', call_id: 'call_7', name: 'ls', arguments: '{"dir":"."}' }
        ],
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 60 },
          output_tokens: 20,
          total_tokens: 120
        }
      }
    });
    assert.equal(done.type, 'done');
    assert.equal(done.responseId, 'resp_123');
    assert.equal(done.message.content, 'Done!');
    assert.equal(done.message.thinking, 'Thought.');
    assert.equal(done.message.stopReason, 'toolUse');
    assert.deepEqual(done.message.toolCalls, [
      { id: 'call_7', name: 'ls', arguments: { dir: '.' }, rawArguments: '{"dir":"."}' }
    ]);
    assert.equal(done.message.usage.promptTokens, 100);
    assert.equal(done.message.usage.completionTokens, 20);
    assert.equal(done.message.usage.cachedTokens, 60);

    const incomplete = parseResponsesSseEvent('response.completed', {
      response: {
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'cut off' }] }]
      }
    });
    assert.equal(incomplete.message.stopReason, 'length');

    assert.deepEqual(
      parseResponsesSseEvent('error', { error: { message: 'Rate limited Bearer sk-secret-99999999', code: 'rate_limit_exceeded' } }),
      { type: 'error', message: 'Rate limited Bearer [redacted]', code: 'rate_limit_exceeded' }
    );
    assert.deepEqual(
      parseResponsesSseEvent('response.failed', { response: { error: { message: 'Upstream down', code: 'server_error' } } }),
      { type: 'error', message: 'Upstream down', code: 'server_error' }
    );

    assert.equal(parseResponsesSseEvent('response.created', { response: {} }), null);
    assert.equal(parseResponsesSseEvent('response.output_text.delta', { delta: '' }), null);
    assert.equal(parseResponsesSseEvent('response.output_text.delta', '{bad json'), null);
    assert.equal(parseResponsesSseEvent('', '[DONE]'), null);
  });
});
