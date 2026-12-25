import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeUsage } from '../src/ai/types.js';
import { ModelClient } from '../src/ai/model-client.js';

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

function sliceBytes(bytes, size) {
  const out = [];
  for (let i = 0; i < bytes.length; i += size) {
    out.push(bytes.subarray(i, i + size));
  }
  return out;
}

function makeFragmentedSseResponse(text, chunkSize = 7, headers = {}) {
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream({
    start(controller) {
      for (const slice of sliceBytes(bytes, chunkSize)) {
        controller.enqueue(slice);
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

describe('normalizeUsage cache aliases and usageKeys', () => {
  test('extracts DeepSeek prompt_cache_hit_tokens including explicit 0', () => {
    const raw = {
      prompt_tokens: 1000,
      completion_tokens: 120,
      total_tokens: 1120,
      prompt_cache_hit_tokens: 768,
      prompt_cache_miss_tokens: 232
    };
    const out = normalizeUsage(raw);
    assert.equal(out.promptTokens, 1000);
    assert.equal(out.completionTokens, 120);
    assert.equal(out.totalTokens, 1120);
    assert.equal(out.cachedTokens, 768);
    assert.equal(out.cacheReadTokens, 768);
    assert.equal(out.raw, raw);
    assert.deepEqual(out.usageKeys, [
      'completion_tokens',
      'prompt_cache_hit_tokens',
      'prompt_cache_miss_tokens',
      'prompt_tokens',
      'total_tokens'
    ]);

    const zeroHit = normalizeUsage({
      prompt_tokens: 100,
      completion_tokens: 10,
      prompt_cache_hit_tokens: 0
    });
    assert.equal(zeroHit.cachedTokens, 0);
    assert.equal(zeroHit.cacheReadTokens, 0);

    const nestedHit = normalizeUsage({
      prompt_tokens: 100,
      completion_tokens: 10,
      prompt_tokens_details: { prompt_cache_hit_tokens: 48 }
    });
    assert.equal(nestedHit.cachedTokens, 48);
    assert.equal(nestedHit.cacheReadTokens, 48);
    assert.deepEqual(nestedHit.usageKeys, [
      'completion_tokens',
      'prompt_tokens',
      'prompt_tokens_details',
      'prompt_tokens_details.prompt_cache_hit_tokens'
    ]);
  });

  test('extracts cached_prompt_tokens and cached_input_tokens relay variants', () => {
    const cachedPrompt = normalizeUsage({
      prompt_tokens: 500,
      completion_tokens: 50,
      cached_prompt_tokens: 300
    });
    assert.equal(cachedPrompt.cachedTokens, 300);
    assert.equal(cachedPrompt.cacheReadTokens, 300);

    const cachedPromptZero = normalizeUsage({
      prompt_tokens: 500,
      cached_prompt_tokens: 0
    });
    assert.equal(cachedPromptZero.cachedTokens, 0);

    const cachedInput = normalizeUsage({
      input_tokens: 400,
      output_tokens: 40,
      cached_input_tokens: 256
    });
    assert.equal(cachedInput.promptTokens, 400);
    assert.equal(cachedInput.completionTokens, 40);
    assert.equal(cachedInput.cachedTokens, 256);
    assert.equal(cachedInput.cacheReadTokens, 256);

    const nestedCachedInput = normalizeUsage({
      input_tokens: 400,
      output_tokens: 40,
      input_tokens_details: { cached_input_tokens: 128 }
    });
    assert.equal(nestedCachedInput.cachedTokens, 128);
    assert.equal(nestedCachedInput.cacheReadTokens, 128);
    assert.deepEqual(nestedCachedInput.usageKeys, [
      'input_tokens',
      'input_tokens_details',
      'input_tokens_details.cached_input_tokens',
      'output_tokens'
    ]);
  });

  test('exposes sorted usageKeys capped at 24 with zero secret values and unsafe key filtering', () => {
    const secret = 'sk-ultra-secret-value-987654321';
    const raw = {
      total_tokens: 30,
      prompt_tokens: 20,
      completion_tokens: 10,
      note: secret,
      'sk-secret-key-12345678': 1,
      'bad\r\nheader': 1
    };
    const out = normalizeUsage(raw);
    assert.deepEqual(out.usageKeys, [
      'completion_tokens',
      'note',
      'prompt_tokens',
      'total_tokens'
    ]);
    assert.equal(JSON.stringify(out.usageKeys).includes(secret), false);
    assert.equal(JSON.stringify(out.usageKeys).includes('sk-secret-key'), false);

    // Ensure non-enumerable definition preserves existing deepEqual contract on empty usage.
    assert.deepEqual(normalizeUsage({}), {
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      cachedTokens: null,
      cacheReadTokens: null,
      cacheCreationTokens: null,
      raw: {}
    });
    assert.deepEqual(normalizeUsage({}).usageKeys, []);

    const many = {};
    for (let i = 0; i < 40; i += 1) {
      many[`field_${String(i).padStart(2, '0')}`] = `secret_${i}`;
    }
    const capped = normalizeUsage(many);
    assert.equal(capped.usageKeys.length, 24);
    assert.equal(capped.usageKeys[0], 'field_00');
    assert.equal(capped.usageKeys[23], 'field_23');
    assert.equal(JSON.stringify(capped.usageKeys).includes('secret_'), false);
  });
});

describe('ModelClient prompt_cache_key support', () => {
  test('includes valid prompt_cache_key and rejects CRLF, control chars, non-ASCII, and >128 char values', async () => {
    const seenBodies = [];
    const fetchImpl = async (_url, init) => {
      seenBodies.push(JSON.parse(init.body));
      return makeSseResponse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
    };

    const valid128 = 'k'.repeat(128);
    const client = new ModelClient({
      apiKey: 'test-key',
      promptCacheKey: 'session-default-key',
      fetchImpl
    });

    await client.chat({ messages: [{ role: 'user', content: '1' }] });
    await client.chat({ messages: [{ role: 'user', content: '2' }], promptCacheKey: valid128 });
    await client.chat({ messages: [{ role: 'user', content: '3' }], promptCacheKey: 'bad\r\nX-Injected: 1' });
    await client.chat({ messages: [{ role: 'user', content: '4' }], promptCacheKey: 'bad\nkey' });
    await client.chat({ messages: [{ role: 'user', content: '5' }], promptCacheKey: 'bad\x00key' });
    await client.chat({ messages: [{ role: 'user', content: '6' }], promptCacheKey: '缓存键' });
    await client.chat({ messages: [{ role: 'user', content: '7' }], promptCacheKey: 'k'.repeat(129) });
    await client.chat({ messages: [{ role: 'user', content: '8' }], promptCacheKey: '   ' });

    assert.equal(seenBodies[0].prompt_cache_key, 'session-default-key');
    assert.equal(seenBodies[1].prompt_cache_key, valid128);
    for (let i = 2; i < seenBodies.length; i += 1) {
      assert.equal('prompt_cache_key' in seenBodies[i], false, `call ${i} must omit prompt_cache_key`);
    }

    const badCtorClient = new ModelClient({
      apiKey: 'test-key',
      promptCacheKey: 'ctor\r\ninjected',
      fetchImpl
    });
    await badCtorClient.chat({ messages: [{ role: 'user', content: '9' }] });
    assert.equal('prompt_cache_key' in seenBodies[8], false);
  });

  test('strips prompt_cache_key on HTTP 400 specific and generic unsupported errors without breaking other fields', async () => {
    const specificBodies = [];
    const specificClient = new ModelClient({
      apiKey: 'test-key',
      fetchImpl: async (_url, init) => {
        specificBodies.push(JSON.parse(init.body));
        if (specificBodies.length === 1) {
          return new Response(
            JSON.stringify({ error: { message: 'Unsupported parameter: prompt_cache_key' } }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return makeSseResponse(['data: {"choices":[{"delta":{"content":"retried"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
      }
    });

    const msg1 = await specificClient.chat({
      messages: [{ role: 'user', content: 'hi' }],
      parallelToolCalls: true,
      promptCacheKey: 'cache-key-1'
    });
    assert.equal(msg1.content, 'retried');
    assert.equal(specificBodies.length, 2);
    assert.equal(specificBodies[0].prompt_cache_key, 'cache-key-1');
    assert.equal('prompt_cache_key' in specificBodies[1], false);
    assert.deepEqual(specificBodies[1].stream_options, { include_usage: true });
    assert.equal(specificBodies[1].parallel_tool_calls, true);

    const genericBodies = [];
    const genericClient = new ModelClient({
      apiKey: 'test-key',
      fetchImpl: async (_url, init) => {
        genericBodies.push(JSON.parse(init.body));
        if (genericBodies.length === 1) {
          return new Response(
            JSON.stringify({ error: { message: 'Unknown field in request body' } }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return makeSseResponse(['data: {"choices":[{"delta":{"content":"generic-ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
      }
    });

    const msg2 = await genericClient.chat({
      messages: [{ role: 'user', content: 'hi' }],
      reasoningEffort: 'high',
      promptCacheKey: 'cache-key-2'
    });
    assert.equal(msg2.content, 'generic-ok');
    assert.equal(genericBodies.length, 2);
    assert.equal('prompt_cache_key' in genericBodies[1], false);
    assert.equal('stream_options' in genericBodies[1], false);
    assert.equal('reasoning_effort' in genericBodies[1], false);
  });

  test('strips all four optional fields sequentially when upstream rejects one per HTTP 400', async () => {
    const bodies = [];
    const rejections = [
      'Unknown field: stream_options',
      'Unknown field: reasoning_effort',
      'Unknown field: parallel_tool_calls',
      'Unknown field: prompt_cache_key'
    ];
    const client = new ModelClient({
      apiKey: 'test-key',
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        if (bodies.length <= rejections.length) {
          return new Response(
            JSON.stringify({ error: { message: rejections[bodies.length - 1] } }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return makeSseResponse(['data: {"choices":[{"delta":{"content":"all-stripped"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
      }
    });

    const msg = await client.chat({
      messages: [{ role: 'user', content: 'hi' }],
      reasoningEffort: 'high',
      parallelToolCalls: false,
      promptCacheKey: 'cache-key-seq'
    });
    assert.equal(msg.content, 'all-stripped');
    assert.equal(bodies.length, 5);
    assert.equal('stream_options' in bodies[4], false);
    assert.equal('reasoning_effort' in bodies[4], false);
    assert.equal('parallel_tool_calls' in bodies[4], false);
    assert.equal('prompt_cache_key' in bodies[4], false);
  });
});

describe('ModelClient Responses API streaming mode', () => {
  test('streams text, reasoning summary, function call assembly, completed usage, turnState, and exact onMeta keys', async () => {
    const ssePayload = [
      'event: response.created\n',
      'data: {"type":"response.created","response":{"id":"resp_42"}}\n\n',
      'event: response.reasoning_summary_text.delta\n',
      'data: {"type":"response.reasoning_summary_text.delta","delta":"Plan: "}\n\n',
      'event: response.reasoning_summary_text.delta\n',
      'data: {"type":"response.reasoning_summary_text.delta","delta":"read file."}\n\n',
      'event: response.output_text.delta\n',
      'data: {"type":"response.output_text.delta","delta":"你好，"}\n\n',
      'event: response.output_text.delta\n',
      'data: {"type":"response.output_text.delta","delta":"世界"}\n\n',
      'event: response.function_call_arguments.delta\n',
      'data: {"type":"response.function_call_arguments.delta","output_index":1,"call_id":"call_1","name":"read_file","delta":"{\\"path\\":"}\n\n',
      'event: response.function_call_arguments.delta\n',
      'data: {"type":"response.function_call_arguments.delta","output_index":1,"call_id":"call_1","name":"read_file","delta":"\\"a.js\\"}"}\n\n',
      'event: response.output_item.done\n',
      'data: {"type":"response.output_item.done","output_index":1,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read_file","arguments":"{\\"path\\":\\"a.js\\"}"}}\n\n',
      'event: response.completed\n',
      'data: {"type":"response.completed","response":{"id":"resp_42","status":"completed","output":[{"type":"reasoning","summary":[{"type":"summary_text","text":"Plan: read file."}]},{"type":"message","content":[{"type":"output_text","text":"你好，世界"}]},{"type":"function_call","call_id":"call_1","name":"read_file","arguments":"{\\"path\\":\\"a.js\\"}"}],"usage":{"input_tokens":240,"input_tokens_details":{"cached_tokens":180},"output_tokens":35,"total_tokens":275}}}\n\n'
    ].join('');

    let captured = null;
    const metas = [];
    const client = new ModelClient({
      apiKey: 'sk-resp-secret-123456',
      baseUrl: 'https://example.test/v1/',
      model: 'gpt-5-codex',
      apiProtocol: 'responses',
      promptCacheKey: 'resp-cache-01',
      fetchImpl: async (url, init) => {
        captured = { url, headers: init.headers, body: JSON.parse(init.body) };
        return makeFragmentedSseResponse(ssePayload, 5, {
          'x-codex-turn-state': 'ts-resp-002',
          'x-ratelimit-remaining-tokens': '50000'
        });
      }
    });

    const events = await collectEvents(client.stream({
      systemPrompt: 'Be precise.',
      messages: [{ role: 'user', content: 'Inspect a.js' }],
      tools: [
        {
          name: 'read_file',
          description: 'Read file contents',
          parameters: { type: 'object', properties: { path: { type: 'string' } } }
        }
      ],
      reasoningEffort: 'high',
      parallelToolCalls: true,
      turnState: 'ts-resp-001',
      onMeta: (m) => metas.push(m)
    }));

    assert.equal(captured.url, 'https://example.test/v1/responses');
    assert.equal(captured.headers.Authorization, 'Bearer sk-resp-secret-123456');
    assert.equal(captured.headers['x-codex-turn-state'], 'ts-resp-001');
    assert.equal(captured.body.model, 'gpt-5-codex');
    assert.equal(captured.body.instructions, 'Be precise.');
    assert.equal(captured.body.stream, true);
    assert.equal('stream_options' in captured.body, false);
    assert.equal(captured.body.prompt_cache_key, 'resp-cache-01');
    assert.equal(captured.body.parallel_tool_calls, true);
    assert.deepEqual(captured.body.reasoning, { effort: 'high', summary: 'auto' });
    assert.deepEqual(captured.body.tools, [
      {
        type: 'function',
        name: 'read_file',
        description: 'Read file contents',
        parameters: { type: 'object', properties: { path: { type: 'string' } } }
      }
    ]);

    assert.deepEqual(events.filter((e) => e.type === 'thinking_delta').map((e) => e.delta), ['Plan: ', 'read file.']);
    assert.deepEqual(events.filter((e) => e.type === 'text_delta').map((e) => e.delta), ['你好，', '世界']);
    const toolDone = events.find((e) => e.type === 'toolcall_done');
    assert.deepEqual(toolDone, {
      type: 'toolcall_done',
      index: 1,
      toolCall: {
        id: 'call_1',
        name: 'read_file',
        arguments: { path: 'a.js' },
        rawArguments: '{"path":"a.js"}'
      }
    });

    const done = events.at(-1);
    assert.equal(done.type, 'done');
    assert.equal(done.responseId, 'resp_42');
    assert.equal(done.message.content, '你好，世界');
    assert.equal(done.message.thinking, 'Plan: read file.');
    assert.equal(done.message.stopReason, 'toolUse');
    assert.deepEqual(done.message.toolCalls, [
      {
        id: 'call_1',
        name: 'read_file',
        arguments: { path: 'a.js' },
        rawArguments: '{"path":"a.js"}'
      }
    ]);
    assert.equal(done.message.usage.promptTokens, 240);
    assert.equal(done.message.usage.completionTokens, 35);
    assert.equal(done.message.usage.totalTokens, 275);
    assert.equal(done.message.usage.cachedTokens, 180);
    assert.equal(done.message.usage.cacheReadTokens, 180);
    assert.deepEqual(done.message.usage.usageKeys, [
      'input_tokens',
      'input_tokens_details',
      'input_tokens_details.cached_tokens',
      'output_tokens',
      'total_tokens'
    ]);

    assert.equal(metas.length, 1);
    assert.deepEqual(
      Object.keys(metas[0]).sort(),
      ['httpStatus', 'model', 'rateLimits', 'requestChars', 'retryCount', 'toolCount', 'turnState']
    );
    assert.equal(metas[0].httpStatus, 200);
    assert.equal(metas[0].toolCount, 1);
    assert.equal(metas[0].turnState, 'ts-resp-002');
    assert.equal(metas[0].rateLimits.remainingTokens, 50000);
    assert.equal(JSON.stringify(metas[0]).includes('sk-resp-secret'), false);
  });

  test('assembles toolCalls from deltas/output_item.done when response.completed omits output', async () => {
    const ssePayload = [
      'event: response.function_call_arguments.delta\n',
      'data: {"type":"response.function_call_arguments.delta","output_index":0,"call_id":"call_a","name":"ping","delta":"{\\"n\\":1}"}\n\n',
      'event: response.output_item.done\n',
      'data: {"type":"response.output_item.done","output_index":1,"item":{"type":"function_call","call_id":"call_b","name":"pong","arguments":"{\\"n\\":2}"}}\n\n',
      'event: response.completed\n',
      'data: {"type":"response.completed","response":{"id":"resp_99","status":"completed","output":[],"usage":{"input_tokens":50,"output_tokens":10,"total_tokens":60}}}\n\n'
    ].join('');

    const client = new ModelClient({
      apiKey: 'test-key',
      fetchImpl: async () => makeSseResponse([ssePayload])
    });

    const events = await collectEvents(client.stream({
      apiProtocol: 'responses',
      messages: [{ role: 'user', content: 'run' }]
    }));

    const done = events.at(-1);
    assert.equal(done.type, 'done');
    assert.equal(done.responseId, 'resp_99');
    assert.equal(done.message.stopReason, 'toolUse');
    assert.deepEqual(done.message.toolCalls, [
      { id: 'call_a', name: 'ping', arguments: { n: 1 }, rawArguments: '{"n":1}' },
      { id: 'call_b', name: 'pong', arguments: { n: 2 }, rawArguments: '{"n":2}' }
    ]);
  });

  test('strips prompt_cache_key and reasoning on HTTP 400 and retries transient 429 with sticky turnState in responses mode', async () => {
    const bodies = [];
    const seenHeaders = [];
    let call = 0;
    const client = new ModelClient({
      apiKey: 'test-key',
      apiProtocol: 'responses',
      retryBaseDelayMs: 0,
      fetchImpl: async (_url, init) => {
        call += 1;
        bodies.push(JSON.parse(init.body));
        seenHeaders.push({ ...init.headers });
        if (call === 1) {
          return new Response(
            JSON.stringify({ error: { message: 'Unsupported parameter: prompt_cache_key' } }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (call === 2) {
          return new Response(
            JSON.stringify({ error: { message: 'Unsupported value: reasoning.summary' } }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (call === 3) {
          return new Response(
            JSON.stringify({ error: { message: 'rate limited' } }),
            {
              status: 429,
              headers: {
                'Retry-After': '0',
                'x-codex-turn-state': 'ts-resp-retry',
                'x-ratelimit-remaining-requests': '0'
              }
            }
          );
        }
        return makeSseResponse([
          'event: response.completed\n',
          'data: {"type":"response.completed","response":{"id":"resp_ok","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"recovered"}]}]}}\n\n'
        ]);
      }
    });

    const metas = [];
    const msg = await client.chat({
      messages: [{ role: 'user', content: 'go' }],
      reasoningEffort: 'medium',
      promptCacheKey: 'resp-cache-strip',
      onMeta: (m) => metas.push(m)
    });

    assert.equal(call, 4);
    assert.equal(bodies[0].prompt_cache_key, 'resp-cache-strip');
    assert.equal('prompt_cache_key' in bodies[1], false);
    assert.deepEqual(bodies[1].reasoning, { effort: 'medium', summary: 'auto' });
    assert.equal('reasoning' in bodies[2], false);
    assert.equal(seenHeaders[3]['x-codex-turn-state'], 'ts-resp-retry');
    assert.equal(msg.content, 'recovered');
    assert.equal(metas[0].retryCount, 1);
    assert.equal(metas[0].turnState, 'ts-resp-retry');
    assert.equal(metas[0].rateLimits.remainingRequests, 0);
  });

  test('re-throws clean redacted error on SSE error and response.failed events', async () => {
    const customKey = 'custom-provider-token-abcdef';
    const errorClient = new ModelClient({
      apiKey: customKey,
      apiProtocol: 'responses',
      fetchImpl: async () => makeSseResponse([
        `event: error\ndata: {"error":{"message":"Bad token Bearer ${customKey} sk-inline-99999999","code":"invalid_api_key"}}\n\n`
      ])
    });

    await assert.rejects(
      () => collectEvents(errorClient.stream({ messages: [{ role: 'user', content: 'hi' }] })),
      (err) => {
        assert.equal(err.code, 'invalid_api_key');
        assert.equal(err.message.includes(customKey), false);
        assert.equal(err.message.includes('sk-inline-99999999'), false);
        assert.match(err.message, /\[redacted\]/);
        return true;
      }
    );

    const failedClient = new ModelClient({
      apiKey: customKey,
      apiProtocol: 'responses',
      fetchImpl: async () => makeSseResponse([
        `event: response.failed\ndata: {"response":{"error":{"message":"Upstream rejected ${customKey}","code":"server_error"}}}\n\n`
      ])
    });

    await assert.rejects(
      () => collectEvents(failedClient.stream({ messages: [{ role: 'user', content: 'hi' }] })),
      (err) => {
        assert.equal(err.code, 'server_error');
        assert.equal(err.message.includes(customKey), false);
        assert.match(err.message, /\[redacted\]/);
        return true;
      }
    );
  });
});
