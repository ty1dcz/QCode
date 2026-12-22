import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeUsage } from '../src/ai/types.js';
import { ModelClient } from '../src/ai/model-client.js';

/**
 * Build a ReadableStream from arbitrary Uint8Array chunks (optionally delayed).
 * @param {Array<Uint8Array | string>} chunks
 * @param {Object} [opts]
 * @param {number} [opts.delayMs]
 */
function makeByteStream(chunks, { delayMs = 0 } = {}) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      for (const chunk of chunks) {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    }
  });
}

/**
 * Split a Uint8Array into fixed-size slices to simulate fragmented network reads.
 * @param {Uint8Array} bytes
 * @param {number} size
 * @returns {Uint8Array[]}
 */
function sliceBytes(bytes, size) {
  const out = [];
  for (let i = 0; i < bytes.length; i += size) {
    out.push(bytes.subarray(i, i + size));
  }
  return out;
}

/**
 * Collect all events from an AsyncIterable.
 * @param {AsyncIterable<any>} iterable
 */
async function collectEvents(iterable) {
  const events = [];
  for await (const evt of iterable) {
    events.push(evt);
  }
  return events;
}

/**
 * Temporarily replace globalThis.fetch for the duration of a test.
 * @param {import('node:test').TestContext} t
 * @param {typeof fetch} fakeFetch
 */
function mockGlobalFetch(t, fakeFetch) {
  const original = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  t.after(() => {
    globalThis.fetch = original;
  });
}

describe('normalizeUsage', () => {
  test('returns null for null, undefined, and non-object inputs', () => {
    assert.equal(normalizeUsage(null), null);
    assert.equal(normalizeUsage(undefined), null);
    assert.equal(normalizeUsage('invalid'), null);
    assert.equal(normalizeUsage(42), null);
  });

  test('normalizes empty object with null numeric fields and preserves raw', () => {
    const raw = {};
    assert.deepEqual(normalizeUsage(raw), {
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      cachedTokens: null,
      cacheReadTokens: null,
      cacheCreationTokens: null,
      raw
    });
  });

  test('normalizes OpenAI prompt_tokens_details.cached_tokens', () => {
    const raw = {
      prompt_tokens: 120,
      completion_tokens: 30,
      total_tokens: 150,
      prompt_tokens_details: { cached_tokens: 80 }
    };
    const out = normalizeUsage(raw);
    assert.equal(out.promptTokens, 120);
    assert.equal(out.completionTokens, 30);
    assert.equal(out.totalTokens, 150);
    assert.equal(out.cachedTokens, 80);
    assert.equal(out.cacheReadTokens, 80);
    assert.equal(out.cacheCreationTokens, null);
    assert.equal(out.raw, raw);
  });

  test('normalizes Anthropic cache_read_input_tokens and cache_creation_input_tokens', () => {
    const raw = {
      input_tokens: 200,
      output_tokens: 50,
      cache_read_input_tokens: 160,
      cache_creation_input_tokens: 40
    };
    const out = normalizeUsage(raw);
    assert.equal(out.promptTokens, 200);
    assert.equal(out.completionTokens, 50);
    assert.equal(out.totalTokens, null);
    assert.equal(out.cachedTokens, 160);
    assert.equal(out.cacheReadTokens, 160);
    assert.equal(out.cacheCreationTokens, 40);
  });

  test('normalizes cache_read_tokens variant including explicit 0', () => {
    const raw = {
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
      cache_read_tokens: 0,
      cache_creation_tokens: 0
    };
    const out = normalizeUsage(raw);
    assert.equal(out.cachedTokens, 0);
    assert.equal(out.cacheReadTokens, 0);
    assert.equal(out.cacheCreationTokens, 0);
  });
});

describe('ModelClient', () => {
  test('yields readable notice without calling fetch when apiKey is missing', async (t) => {
    let fetchCalled = false;
    mockGlobalFetch(t, async () => {
      fetchCalled = true;
      throw new Error('should not be called');
    });

    const client = new ModelClient({ apiKey: '' });
    const events = await collectEvents(client.stream({
      messages: [{ role: 'user', content: 'hi' }]
    }));

    assert.equal(fetchCalled, false);
    assert.equal(events.length, 2);
    assert.equal(events[0].type, 'text_delta');
    assert.match(events[0].delta, /OPENAI_API_KEY/);
    assert.equal(events[1].type, 'done');
    assert.equal(events[1].message.stopReason, 'stop');
    assert.equal(events[1].message.content, events[0].delta);
  });

  test('parses SSE stream split across UTF-8 multibyte and line boundaries', async (t) => {
    const sseText = [
      'data: {"choices":[{"delta":{"content":"你好，"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"世界🌍"},"finish_reason":"stop"}]}\r\n\r\n',
      'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20,"prompt_tokens_details":{"cached_tokens":4}}}\n\n',
      'data: [DONE]\n\n'
    ].join('');
    const rawBytes = new TextEncoder().encode(sseText);
    // Chunk size 3 splits multibyte UTF-8 characters (3-4 bytes each) and SSE lines across reads.
    const fragmented = sliceBytes(rawBytes, 3);

    let capturedRequest = null;
    mockGlobalFetch(t, async (url, init) => {
      capturedRequest = { url, init, body: JSON.parse(init.body) };
      return new Response(makeByteStream(fragmented), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      });
    });

    const client = new ModelClient({
      apiKey: 'test-key',
      baseUrl: 'https://example.test/v1/',
      model: 'mock-gpt'
    });
    const events = await collectEvents(client.stream({
      systemPrompt: 'You are helpful.',
      messages: [{ role: 'user', content: 'say hi' }],
      tools: [
        {
          name: 'echo',
          description: 'Echo text',
          parameters: { type: 'object', properties: { text: { type: 'string' } } }
        }
      ]
    }));

    assert.equal(capturedRequest.url, 'https://example.test/v1/chat/completions');
    assert.equal(capturedRequest.init.headers.Authorization, 'Bearer test-key');
    assert.deepEqual(capturedRequest.body.messages, [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'say hi' }
    ]);
    assert.deepEqual(capturedRequest.body.tools, [
      {
        type: 'function',
        function: {
          name: 'echo',
          description: 'Echo text',
          parameters: { type: 'object', properties: { text: { type: 'string' } } }
        }
      }
    ]);
    assert.deepEqual(capturedRequest.body.stream_options, { include_usage: true });

    const textDeltas = events.filter((e) => e.type === 'text_delta').map((e) => e.delta);
    assert.deepEqual(textDeltas, ['你好，', '世界🌍']);

    const done = events.at(-1);
    assert.equal(done.type, 'done');
    assert.equal(done.message.content, '你好，世界🌍');
    assert.equal(done.message.stopReason, 'stop');
    assert.equal(done.message.usage.promptTokens, 12);
    assert.equal(done.message.usage.cachedTokens, 4);
  });

  test('assembles multi-delta tool_calls and handles invalid/empty JSON arguments fallback', async (t) => {
    const sseChunks = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_1","function":{"name":"read_","arguments":"{\\"path\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.txt\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"tc_2","function":{"name":"broken","arguments":"{not-json"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":2,"id":"tc_3","function":{"name":"empty","arguments":""}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n'
    ];

    mockGlobalFetch(t, async () => new Response(makeByteStream(sseChunks), { status: 200 }));

    const client = new ModelClient({ apiKey: 'test-key' });
    const events = await collectEvents(client.stream({
      messages: [{ role: 'user', content: 'run tools' }]
    }));

    const tcDeltas = events.filter((e) => e.type === 'toolcall_delta');
    assert.equal(tcDeltas.length, 4);
    assert.equal(tcDeltas[0].index, 0);
    assert.equal(tcDeltas[0].id, 'tc_1');
    assert.equal(tcDeltas[0].name, 'read_');

    const done = events.at(-1);
    assert.equal(done.type, 'done');
    assert.equal(done.message.stopReason, 'toolUse');
    assert.equal(done.message.toolCalls.length, 3);

    assert.deepEqual(done.message.toolCalls[0], {
      id: 'tc_1',
      name: 'read_',
      arguments: { path: 'a.txt' },
      rawArguments: '{"path":"a.txt"}'
    });
    assert.deepEqual(done.message.toolCalls[1], {
      id: 'tc_2',
      name: 'broken',
      arguments: { _raw: '{not-json' },
      rawArguments: '{not-json'
    });
    assert.deepEqual(done.message.toolCalls[2], {
      id: 'tc_3',
      name: 'empty',
      arguments: {},
      rawArguments: ''
    });
  });

  test('retries without stream_options on 400 unsupported field error', async (t) => {
    const requestBodies = [];
    mockGlobalFetch(t, async (_url, init) => {
      requestBodies.push(JSON.parse(init.body));
      if (requestBodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Unknown field: stream_options' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        makeByteStream(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']),
        { status: 200 }
      );
    });

    const client = new ModelClient({ apiKey: 'test-key' });
    const msg = await client.chat({ messages: [{ role: 'user', content: 'ping' }] });

    assert.equal(requestBodies.length, 2);
    assert.deepEqual(requestBodies[0].stream_options, { include_usage: true });
    assert.equal('stream_options' in requestBodies[1], false);
    assert.equal(msg.content, 'ok');
    assert.equal(msg.stopReason, 'stop');
  });

  test('does not retry on unrelated 400 error and throws readable message', async (t) => {
    let calls = 0;
    mockGlobalFetch(t, async () => {
      calls += 1;
      return new Response(
        JSON.stringify({ error: { message: 'Invalid model specified' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const client = new ModelClient({ apiKey: 'test-key' });
    await assert.rejects(
      () => client.chat({ messages: [{ role: 'user', content: 'ping' }] }),
      /Invalid model specified/
    );
    assert.equal(calls, 1);
  });

  test('respects pre-aborted and mid-stream AbortSignal cancellation', async (t) => {
    let fetchCalled = false;
    mockGlobalFetch(t, async (_url, init) => {
      fetchCalled = true;
      return new Response(
        makeByteStream([
          'data: {"choices":[{"delta":{"content":"first "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"second"}}]}\n\n',
          'data: [DONE]\n\n'
        ], { delayMs: 25 }),
        { status: 200 }
      );
    });

    const client = new ModelClient({ apiKey: 'test-key' });

    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => collectEvents(client.stream({ messages: [{ role: 'user', content: 'x' }], signal: preAborted.signal })),
      (err) => err.name === 'AbortError'
    );
    assert.equal(fetchCalled, false);

    const midController = new AbortController();
    const seen = [];
    await assert.rejects(async () => {
      for await (const evt of client.stream({ messages: [{ role: 'user', content: 'x' }], signal: midController.signal })) {
        seen.push(evt);
        if (evt.type === 'text_delta') {
          midController.abort();
        }
      }
    }, (err) => err.name === 'AbortError');
    assert.equal(fetchCalled, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].type, 'text_delta');
  });
});
