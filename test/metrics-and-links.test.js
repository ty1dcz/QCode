import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseSafeFileUrl, renderMarkdown } from '../public/js/markdown.js';
import { agentLoop } from '../src/core/agent-loop.js';
import { createAssistantMessage, createUserMessage } from '../src/ai/types.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('safe file:// local links', () => {
  it('parses local Windows and POSIX file:/// URLs while blocking UNC and device paths', () => {
    assert.equal(
      parseSafeFileUrl('file:///C:/Users/YourName/Desktop/example.txt'),
      'C:\\Users\\YourName\\Desktop\\example.txt'
    );
    assert.equal(parseSafeFileUrl('file:///tmp/example.txt'), '/tmp/example.txt');
    assert.equal(
      parseSafeFileUrl('file://localhost/C:/my%20docs/a%20b.txt'),
      'C:\\my docs\\a b.txt'
    );

    // Block remote UNC hosts (NTLM credential leak vector), device prefixes, and control chars.
    assert.equal(parseSafeFileUrl('file://evil-server/share/secret.txt'), null);
    assert.equal(parseSafeFileUrl('file:////evil/share/secret.txt'), null);
    assert.equal(parseSafeFileUrl('file:///%5C%5Cevil/share'), null);
    assert.equal(parseSafeFileUrl('file:///?/C:/Windows'), null);
    assert.equal(parseSafeFileUrl('file:///C:/bad%00.txt'), null);
    assert.equal(parseSafeFileUrl('javascript:alert(1)'), null);
  });

  it('renders local file:/// links as safe reveal/copy buttons, never anchor tags executing files', () => {
    const winHtml = renderMarkdown('[打开本地文件](file:///C:/Users/YourName/Desktop/example.txt)');
    assert.match(winHtml, /<button type="button" class="md-local-file-link"/);
    assert.match(winHtml, /data-file-path="C:\\Users\\YourName\\Desktop\\example\.txt"/);
    assert.equal(winHtml.includes('<a href="file:'), false);

    const posixHtml = renderMarkdown('[示例](file:///tmp/example.txt)');
    assert.match(posixHtml, /data-file-path="\/tmp\/example\.txt"/);

    const uncHtml = renderMarkdown('[危险](file://evil.example/share/a.bat)');
    assert.equal(uncHtml.includes('md-local-file-link'), false);
    assert.equal(uncHtml.includes('<a '), false);

    const xssHtml = renderMarkdown('[x](file:///tmp/a%22%20onclick=%22alert(1))');
    assert.equal(xssHtml.includes('onclick="alert'), false);

    const webHtml = renderMarkdown('[官网](https://example.com)');
    assert.match(webHtml, /<a href="https:\/\/example\.com"/);
  });
});

describe('agent-loop TPS burst and thinking-window calculation', () => {
  it('falls back to end-to-end throughput (tpsMode: "e2e") when stream bursts in < 500ms', async () => {
    const model = {
      async *stream() {
        await sleep(600);
        yield { type: 'text_delta', delta: 'buffered reply' };
        yield {
          type: 'done',
          message: createAssistantMessage({
            content: 'buffered reply',
            usage: { promptTokens: 1005, completionTokens: 150, totalTokens: 1155, cachedTokens: null },
          }),
        };
      },
    };

    const result = await agentLoop(
      [createUserMessage('hello')],
      { systemPrompt: 'sys', messages: [], tools: [] },
      { model }
    );

    assert.equal(result.metrics.tpsMode, 'e2e');
    assert.ok(result.metrics.durationMs >= 550);
    assert.ok(result.metrics.tps > 0 && result.metrics.tps < 400, `Unexpected inflated TPS: ${result.metrics.tps}`);
    assert.equal(result.metrics.cacheRate, null);
  });

  it('includes thinking duration in generation window so reasoning tokens do not inflate TPS', async () => {
    const model = {
      async *stream() {
        yield { type: 'thinking_delta', delta: 'thinking...' };
        await sleep(600);
        yield { type: 'text_delta', delta: 'final answer' };
        yield {
          type: 'done',
          message: createAssistantMessage({
            content: 'final answer',
            thinking: 'thinking...',
            usage: { promptTokens: 1000, completionTokens: 120, totalTokens: 1120, cachedTokens: 0 },
          }),
        };
      },
    };

    const result = await agentLoop(
      [createUserMessage('think')],
      { systemPrompt: 'sys', messages: [], tools: [] },
      { model }
    );

    assert.ok(result.metrics.generationMs >= 550, `Expected generationMs >= 550, got ${result.metrics.generationMs}`);
    assert.equal(result.metrics.tpsMode, 'decode');
    assert.ok(result.metrics.tps > 0 && result.metrics.tps < 350, `Unexpected inflated TPS: ${result.metrics.tps}`);
    assert.equal(result.metrics.cacheRate, 0);
  });
});
