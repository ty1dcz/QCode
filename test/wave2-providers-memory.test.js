import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ModelClient, detectProviderProtocol, discoverLocalModels } from '../src/ai/model-client.js';
import { buildAnthropicRequest, buildGeminiRequest } from '../src/ai/provider-adapters.js';
import { normalizeUsage } from '../src/ai/types.js';
import { openAppDatabase } from '../src/runtime/sqlite-db.js';
import { createMemoryRepository } from '../src/runtime/sqlite-store.js';
import { createUsageTracker } from '../src/runtime/usage-tracker.js';
import { buildLocalSparseVector, sparseCosineSimilarity } from '../src/runtime/memory-semantic.js';

function makeSseResponse(chunks) {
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
    headers: { 'Content-Type': 'text/event-stream' }
  });
}

describe('Wave 2: Native Anthropic Messages & Gemini Native provider adapters', () => {
  it('builds Anthropic request with automatic ephemeral cache_control breakpoints and streams thinking, text, tools & usage', async () => {
    const built = buildAnthropicRequest({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'ant-test-key',
      model: 'claude-sonnet-4-20250514',
      systemPrompt: 'You are Q.',
      messages: [
        { role: 'user', content: 'First prompt' },
        { role: 'assistant', content: 'First reply' },
        { role: 'user', content: 'Check package.json' }
      ],
      tools: [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
      reasoningEffort: 'medium'
    });

    assert.equal(built.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(built.headers['x-api-key'], 'ant-test-key');
    assert.deepEqual(built.body.system[0].cache_control, { type: 'ephemeral' });
    assert.deepEqual(built.body.tools[0].cache_control, { type: 'ephemeral' });
    assert.equal(built.body.thinking.type, 'enabled');

    let capturedUrl = '';
    const client = new ModelClient({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'ant-test-key',
      model: 'claude-sonnet-4-20250514',
      apiProtocol: 'anthropic_messages',
      fetchImpl: async (url) => {
        capturedUrl = url;
        return makeSseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":120,"cache_read_input_tokens":800,"cache_creation_input_tokens":80}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Inspecting file..."}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Let me read it."}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"read","input":{}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"package.json\\"}"}}\n\n',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":45}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n'
        ]);
      }
    });

    const events = [];
    for await (const ev of client.stream({
      systemPrompt: 'You are Q.',
      messages: [{ role: 'user', content: 'Check package.json' }],
      tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } }]
    })) {
      events.push(ev);
    }

    assert.equal(capturedUrl, 'https://api.anthropic.com/v1/messages');
    const done = events.find((e) => e.type === 'done');
    assert.ok(done);
    assert.equal(done.message.thinking, 'Inspecting file...');
    assert.equal(done.message.content, 'Let me read it.');
    assert.equal(done.message.stopReason, 'toolUse');
    assert.equal(done.message.toolCalls.length, 1);
    assert.equal(done.message.toolCalls[0].name, 'read');
    assert.deepEqual(done.message.toolCalls[0].arguments, { path: 'package.json' });
    assert.equal(done.message.usage.cacheReadTokens, 800);
    assert.equal(done.message.usage.cacheCreationTokens, 80);
  });

  it('builds Gemini Native request and streams thoughts, text, functionCall & cachedContentTokenCount', async () => {
    const built = buildGeminiRequest({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'gem-key',
      model: 'gemini-2.5-flash',
      systemPrompt: 'Be concise',
      messages: [{ role: 'user', content: 'Hi Gemini' }],
      tools: [{ name: 'get_time', description: 'Now', parameters: { type: 'object', properties: {}, additionalProperties: false } }],
      reasoningEffort: 'low'
    });
    assert.match(built.url, /models\/gemini-2\.5-flash:streamGenerateContent\?alt=sse$/);
    assert.equal(built.headers['x-goog-api-key'], 'gem-key');
    assert.equal(built.body.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined);

    const client = new ModelClient({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'gem-key',
      model: 'gemini-2.5-flash',
      apiProtocol: 'gemini_native',
      fetchImpl: async () => makeSseResponse([
        'data: {"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"Thinking..."},{"text":"Hello from Gemini!"},{"functionCall":{"name":"get_time","args":{"tz":"UTC"}}}]}}],"usageMetadata":{"promptTokenCount":500,"candidatesTokenCount":30,"totalTokenCount":530,"cachedContentTokenCount":300}}\n\n'
      ])
    });

    const result = await client.chat({
      messages: [{ role: 'user', content: 'Hi Gemini' }]
    });
    assert.equal(result.thinking, 'Thinking...');
    assert.equal(result.content, 'Hello from Gemini!');
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, 'get_time');
    assert.equal(result.usage.promptTokens, 500);
    assert.equal(result.usage.cachedTokens, 300);
    assert.equal(detectProviderProtocol('https://api.anthropic.com/v1'), 'anthropic_messages');
    assert.equal(detectProviderProtocol('https://generativelanguage.googleapis.com/v1beta'), 'gemini_native');
    assert.equal(normalizeUsage({ promptTokenCount: 10, candidatesTokenCount: 5, cachedContentTokenCount: 4 }).cachedTokens, 4);
  });

  it('discovers local Ollama and LM Studio models cleanly via mocked fetch', async () => {
    const discovered = await discoverLocalModels({
      fetchImpl: async (url) => {
        if (url.includes('11434')) {
          return new Response(JSON.stringify({ models: [{ name: 'qwen2.5-coder:14b', size: 9000000000 }] }), { status: 200 });
        }
        throw new Error('ECONNREFUSED');
      }
    });
    const ollama = discovered.providers.find((p) => p.provider === 'Ollama');
    assert.equal(ollama.reachable, true);
    assert.equal(ollama.models[0].id, 'qwen2.5-coder:14b');
    const lm = discovered.providers.find((p) => p.provider === 'LM Studio');
    assert.equal(lm.reachable, false);
  });
});

describe('Wave 2: Expanded pricing presets & hybrid semantic memory retrieval', () => {
  it('computes real USD pricing for Claude, Gemini, o3, and DeepSeek models', () => {
    const db = openAppDatabase({ dbPath: ':memory:' });
    try {
      const tracker = createUsageTracker({ dbHandle: db });
      const claude = tracker.getModelMeta('claude-sonnet-4-20250514');
      assert.equal(claude.inputPricePer1M, 3.00);
      assert.equal(claude.cachedPricePer1M, 0.30);
      const gemini = tracker.getModelMeta('gemini-2.5-flash');
      assert.equal(gemini.inputPricePer1M, 0.30);
      const o3 = tracker.getModelMeta('o3-2025-04-16');
      assert.equal(o3.inputPricePer1M, 2.00);
      const ds = tracker.getModelMeta('deepseek-reasoner');
      assert.equal(ds.inputPricePer1M, 0.55);
    } finally {
      db.close();
    }
  });

  it('retrieves paraphrased CJK/English memories via hybrid semantic + dense embeddings + FTS5 fusion', () => {
    const db = openAppDatabase({ dbPath: ':memory:' });
    try {
      const repo = createMemoryRepository(db);
      const m1 = repo.save({ key: 'ui_theme', content: '用户长期偏好暗黑深色主题界面和紧凑代码字体', category: 'preference', tags: ['theme', 'dark'] });
      const m2 = repo.save({ key: 'cs_player', content: '主玩 CS2 狙击位，喜欢 AWP 集锦配 Phonk 卡点音乐', category: 'cs_demo', tags: ['awp', 'phonk'] });

      // Paraphrased Chinese query that would miss strict trigram FTS5 exact match
      const hits = repo.searchHybrid('深色暗黑界面偏好');
      assert.ok(hits.length >= 1);
      assert.equal(hits[0].key, 'ui_theme');

      // Dense vector storage & ranking
      repo.saveEmbedding(m1.id, [0.1, 0.9, 0.0, 0.0], 'test-emb');
      repo.saveEmbedding(m2.id, [0.95, 0.05, 0.0, 0.0], 'test-emb');
      const denseHits = repo.searchHybrid('sniper montage audio', {
        queryEmbedding: [0.98, 0.02, 0.0, 0.0]
      });
      assert.ok(denseHits.length >= 1);
      assert.equal(denseHits[0].key, 'cs_player');

      const sim = sparseCosineSimilarity(
        buildLocalSparseVector('refactoring authentication module'),
        buildLocalSparseVector('refactor auth module')
      );
      assert.ok(sim > 0.25);
    } finally {
      db.close();
    }
  });
});
