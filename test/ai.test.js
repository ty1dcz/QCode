import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeUsage } from '../src/ai/types.js';
import { ModelClient, isTransientModelError, formatModelNetworkError } from '../src/ai/model-client.js';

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

  test('isTransientModelError and formatModelNetworkError classify and enrich errors', () => {
    const terminated = new TypeError('terminated', {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
    });
    assert.equal(isTransientModelError(terminated), true);
    assert.equal(formatModelNetworkError(terminated), 'terminated (UND_ERR_SOCKET: other side closed)');

    const fetchReset = new TypeError('fetch failed', {
      cause: { code: 'ECONNRESET' }
    });
    assert.equal(isTransientModelError(fetchReset), true);
    assert.equal(formatModelNetworkError(fetchReset), 'fetch failed (ECONNRESET)');

    const dnsErr = new TypeError('fetch failed', {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND api.example.test'), { code: 'ENOTFOUND' })
    });
    assert.equal(formatModelNetworkError(dnsErr), 'fetch failed (ENOTFOUND: getaddrinfo ENOTFOUND api.example.test)');
    assert.equal(isTransientModelError(new Error('getaddrinfo ENOTFOUND api.example.test')), false);

    assert.equal(isTransientModelError(null, 408), true);
    assert.equal(isTransientModelError(null, 429), true);
    assert.equal(isTransientModelError(null, 500), true);
    assert.equal(isTransientModelError(null, 502), true);
    assert.equal(isTransientModelError(null, 503), true);
    assert.equal(isTransientModelError(null, 504), true);

    assert.equal(isTransientModelError(null, 400), false);
    assert.equal(isTransientModelError(null, 401), false);
    assert.equal(isTransientModelError(null, 403), false);
    assert.equal(isTransientModelError(null, 404), false);
    assert.equal(isTransientModelError(new Error('network error'), 401), false);
    assert.equal(isTransientModelError(new DOMException('aborted', 'AbortError')), false);

    const secretErr = new Error('terminated', {
      cause: Object.assign(new Error('Authorization: Bearer sk-secret-12345'), { code: 'UND_ERR_SOCKET' })
    });
    assert.equal(formatModelNetworkError(secretErr).includes('sk-secret-12345'), false);
  });

  test('retries on transient fetch failed with cause ECONNRESET and succeeds', async (t) => {
    let calls = 0;
    mockGlobalFetch(t, async () => {
      calls += 1;
      if (calls < 3) {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      }
      return new Response(
        makeByteStream(['data: {"choices":[{"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']),
        { status: 200 }
      );
    });

    const client = new ModelClient({ apiKey: 'test-key', retryBaseDelayMs: 0 });
    const msg = await client.chat({ messages: [{ role: 'user', content: 'ping' }] });
    assert.equal(calls, 3);
    assert.equal(msg.content, 'recovered');
  });

  test('retries on HTTP 503 and 429 (honoring Retry-After) and succeeds', async (t) => {
    let calls = 0;
    mockGlobalFetch(t, async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: 'upstream down' } }), { status: 503 });
      }
      if (calls === 2) {
        return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
          status: 429,
          headers: { 'Retry-After': '0' }
        });
      }
      return new Response(
        makeByteStream(['data: {"choices":[{"delta":{"content":"ok-after-retry"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']),
        { status: 200 }
      );
    });

    const client = new ModelClient({ apiKey: 'test-key', retryBaseDelayMs: 5 });
    const msg = await client.chat({ messages: [{ role: 'user', content: 'ping' }] });
    assert.equal(calls, 3);
    assert.equal(msg.content, 'ok-after-retry');
  });

  test('retries on mid-stream terminated before any delta and succeeds', async (t) => {
    let calls = 0;
    mockGlobalFetch(t, async () => {
      calls += 1;
      if (calls === 1) {
        const failingStream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(': keep-alive\n\n'));
            controller.error(new TypeError('terminated', {
              cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
            }));
          }
        });
        return new Response(failingStream, { status: 200 });
      }
      return new Response(
        makeByteStream(['data: {"choices":[{"delta":{"content":"clean retry"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']),
        { status: 200 }
      );
    });

    const client = new ModelClient({ apiKey: 'test-key', retryBaseDelayMs: 0 });
    const events = await collectEvents(client.stream({ messages: [{ role: 'user', content: 'ping' }] }));
    assert.equal(calls, 2);
    assert.deepEqual(events.filter((e) => e.type === 'text_delta').map((e) => e.delta), ['clean retry']);
    assert.equal(events.at(-1).message.content, 'clean retry');
  });

  test('retries on UND_ERR_SOCKET: other side closed after thinking_delta and emits stream_retry with resetThinking: true', async (t) => {
    let calls = 0;
    const capturedHeaders = [];
    mockGlobalFetch(t, async (_url, init) => {
      calls += 1;
      capturedHeaders.push({ ...(init?.headers || {}) });
      if (calls === 1) {
        let step = 0;
        const failingStream = new ReadableStream({
          pull(controller) {
            step += 1;
            if (step === 1) {
              controller.enqueue(new TextEncoder().encode(
                'data: {"choices":[{"delta":{"reasoning_content":"first attempt thought"}}]}\n\n'
              ));
            } else {
              controller.error(new TypeError('terminated', {
                cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
              }));
            }
          }
        });
        return new Response(failingStream, { status: 200 });
      }
      return new Response(
        makeByteStream([
          'data: {"choices":[{"delta":{"reasoning_content":"clean thought"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"final answer"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n'
        ]),
        { status: 200 }
      );
    });

    const client = new ModelClient({ apiKey: 'test-key', retryBaseDelayMs: 0 });
    const events = await collectEvents(client.stream({ messages: [{ role: 'user', content: 'think carefully' }] }));

    assert.equal(calls, 2);
    assert.equal(capturedHeaders[0].Connection, undefined);
    assert.equal(capturedHeaders[1].Connection, 'close');

    const retryEvents = events.filter((e) => e.type === 'stream_retry');
    assert.equal(retryEvents.length, 1);
    assert.equal(retryEvents[0].attempt, 1);
    assert.equal(retryEvents[0].maxRetries, client.maxRetries);
    assert.equal(retryEvents[0].resetThinking, true);
    assert.match(retryEvents[0].reason, /terminated \(UND_ERR_SOCKET: other side closed\)/);

    const retryIdx = events.indexOf(retryEvents[0]);
    const firstThinkingIdx = events.findIndex((e) => e.type === 'thinking_delta' && e.delta === 'first attempt thought');
    assert.ok(firstThinkingIdx >= 0 && firstThinkingIdx < retryIdx);

    const done = events.at(-1);
    assert.equal(done.type, 'done');
    assert.equal(done.message.thinking, 'clean thought');
    assert.equal(done.message.content, 'final answer');
    assert.equal(done.message.stopReason, 'stop');
  });

  test('retries on UND_ERR_SOCKET: other side closed after toolcall_delta (no text_delta) and succeeds', async (t) => {
    let calls = 0;
    const capturedHeaders = [];
    mockGlobalFetch(t, async (_url, init) => {
      calls += 1;
      capturedHeaders.push({ ...(init?.headers || {}) });
      if (calls === 1) {
        let step = 0;
        const failingStream = new ReadableStream({
          pull(controller) {
            step += 1;
            if (step === 1) {
              controller.enqueue(new TextEncoder().encode(
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_partial","function":{"name":"read_file","arguments":"{\\"path\\":\\"trunc"}}]}}]}\n\n'
              ));
            } else {
              controller.error(new TypeError('terminated', {
                cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
              }));
            }
          }
        });
        return new Response(failingStream, { status: 200 });
      }
      return new Response(
        makeByteStream([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_clean","function":{"name":"read_file","arguments":"{\\"path\\":\\"clean.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
          'data: [DONE]\n\n'
        ]),
        { status: 200 }
      );
    });

    const client = new ModelClient({ apiKey: 'test-key', retryBaseDelayMs: 0 });
    const events = await collectEvents(client.stream({ messages: [{ role: 'user', content: 'read clean.txt' }] }));

    assert.equal(calls, 2);
    assert.equal(capturedHeaders[0].Connection, undefined);
    assert.equal(capturedHeaders[1].Connection, 'close');

    const retryEvents = events.filter((e) => e.type === 'stream_retry');
    assert.equal(retryEvents.length, 1);
    assert.equal(retryEvents[0].attempt, 1);
    assert.equal(retryEvents[0].resetThinking, false);
    assert.match(retryEvents[0].reason, /terminated \(UND_ERR_SOCKET: other side closed\)/);

    const retryIdx = events.indexOf(retryEvents[0]);
    const partialTcIdx = events.findIndex((e) => e.type === 'toolcall_delta' && e.id === 'tc_partial');
    assert.ok(partialTcIdx >= 0 && partialTcIdx < retryIdx);

    const done = events.at(-1);
    assert.equal(done.type, 'done');
    assert.equal(done.message.stopReason, 'toolUse');
    assert.deepEqual(done.message.toolCalls, [
      {
        id: 'tc_clean',
        name: 'read_file',
        arguments: { path: 'clean.txt' },
        rawArguments: '{"path":"clean.txt"}'
      }
    ]);
  });

  test('does not retry after yielding a text_delta and surfaces enriched cause message', async (t) => {
    let calls = 0;
    mockGlobalFetch(t, async () => {
      calls += 1;
      const partialFailStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
          setTimeout(() => {
            controller.error(new TypeError('terminated', {
              cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
            }));
          }, 5);
        }
      });
      return new Response(partialFailStream, { status: 200 });
    });

    const client = new ModelClient({ apiKey: 'test-key', retryBaseDelayMs: 0 });
    const seen = [];
    await assert.rejects(async () => {
      for await (const evt of client.stream({ messages: [{ role: 'user', content: 'ping' }] })) {
        seen.push(evt);
      }
    }, /terminated \(UND_ERR_SOCKET: other side closed\)/);

    assert.equal(calls, 1);
    assert.deepEqual(seen, [{ type: 'text_delta', delta: 'partial' }]);
  });

  test('does not retry on 401 or AbortError', async (t) => {
    let authCalls = 0;
    mockGlobalFetch(t, async () => {
      authCalls += 1;
      return new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 });
    });

    const client = new ModelClient({ apiKey: 'bad-key', retryBaseDelayMs: 0 });
    await assert.rejects(
      () => client.chat({ messages: [{ role: 'user', content: 'ping' }] }),
      /Invalid API key/
    );
    assert.equal(authCalls, 1);

    let abortCalls = 0;
    mockGlobalFetch(t, async () => {
      abortCalls += 1;
      throw new DOMException('Request aborted', 'AbortError');
    });
    const abortClient = new ModelClient({ apiKey: 'test-key', retryBaseDelayMs: 0 });

    await assert.rejects(
      () => abortClient.chat({ messages: [{ role: 'user', content: 'ping' }] }),
      (err) => err.name === 'AbortError'
    );
    assert.equal(abortCalls, 1);
  });

  test('retries on stream idle timeout before any delta and fails with readable error when exhausted', async (t) => {
    let calls = 0;
    mockGlobalFetch(t, async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(new ReadableStream({ start() {} }), { status: 200 });
      }
      return new Response(
        makeByteStream(['data: {"choices":[{"delta":{"content":"after timeout"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']),
        { status: 200 }
      );
    });

    const client = new ModelClient({
      apiKey: 'test-key',
      maxRetries: 1,
      retryBaseDelayMs: 0,
      streamIdleTimeoutMs: 25
    });
    const msg = await client.chat({ messages: [{ role: 'user', content: 'ping' }] });
    assert.equal(calls, 2);
    assert.equal(msg.content, 'after timeout');

    let exhaustedCalls = 0;
    mockGlobalFetch(t, async () => {
      exhaustedCalls += 1;
      return new Response(new ReadableStream({ start() {} }), { status: 200 });
    });
    const exhaustedClient = new ModelClient({
      apiKey: 'test-key',
      maxRetries: 1,
      retryBaseDelayMs: 0,
      streamIdleTimeoutMs: 25
    });
    await assert.rejects(
      () => exhaustedClient.chat({ messages: [{ role: 'user', content: 'ping' }] }),
      /Model stream idle timeout after/
    );
    assert.equal(exhaustedCalls, 2);
  });
});
