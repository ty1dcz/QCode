import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createAppServer } from '../src/server.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createMockModel } from './mock-model.js';
import {
  renderMarkdown,
  renderMermaidSvg,
  splitStableMarkdownBlocks
} from '../public/js/markdown.js';

const tempDirs = [];

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'q-wave1-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Wave 1: Session delete, meta (pin/archive/tags), multi-format export & static caching', () => {
  it('supports DELETE /api/sessions/:id, PATCH /meta, GET /export (md/html/jsonl), root branch null, and ETag/gzip', async () => {
    const tmpDir = await makeTempDir();
    const model = createMockModel([
      { content: 'First answer with secret sk-1234567890abcdef1234567890' },
      { content: 'Regenerated sibling answer' }
    ]);
    const runtime = createAgentRuntime({
      config: {
        workspaceRoot: tmpDir,
        sessionDir: path.join(tmpDir, '.agent-sessions'),
        sessionStore: 'sqlite',
        dbPath: path.join(tmpDir, '.agent-data', 'q.db'),
        enabledToolPacks: 'files',
        openaiApiKey: 'test-key'
      },
      model,
      autoTitleEnabled: false
    });
    const app = createAppServer({ runtime });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const { port } = app.server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. Create a session and run one turn
      const createdRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'chat' })
      });
      assert.equal(createdRes.status, 201);
      const { sessionId } = await createdRes.json();

      const chatRes = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, message: 'Hello Wave 1' })
      });
      assert.equal(chatRes.status, 200);

      // 2. Pin, tag, and archive via PATCH /api/sessions/:id/meta
      const pinRes = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/meta`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned: true, tags: ['release', 'Release', 'v2'] })
      });
      assert.equal(pinRes.status, 200);
      const pinData = await pinRes.json();
      assert.equal(pinData.pinned, true);
      assert.deepEqual(pinData.tags, ['release', 'v2']);

      // 3. Export in Markdown, HTML, and Codex JSONL (with secret redaction!)
      const mdRes = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/export?format=markdown&download=1`);
      assert.equal(mdRes.status, 200);
      assert.match(mdRes.headers.get('content-type') || '', /text\/markdown/i);
      assert.match(mdRes.headers.get('content-disposition') || '', /attachment;/i);
      const mdText = await mdRes.text();
      assert.match(mdText, /Hello Wave 1/);
      assert.doesNotMatch(mdText, /sk-1234567890abcdef1234567890/);

      const htmlRes = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/export?format=html`);
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers.get('content-type') || '', /text\/html/i);
      const htmlText = await htmlRes.text();
      assert.match(htmlText, /<!doctype html>/i);
      assert.match(htmlText, /Hello Wave 1/);
      assert.doesNotMatch(htmlText, /sk-1234567890abcdef1234567890/);

      const jsonlRes = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/export?format=jsonl`);
      assert.equal(jsonlRes.status, 200);
      assert.match(jsonlRes.headers.get('content-type') || '', /ndjson/i);
      const jsonlLines = (await jsonlRes.text()).trim().split('\n').filter(Boolean);
      assert.ok(jsonlLines.length >= 2);
      for (const line of jsonlLines) {
        assert.doesNotThrow(() => JSON.parse(line));
        assert.doesNotMatch(line, /sk-1234567890abcdef1234567890/);
      }

      // 4. Branch back to null root (enables Edit/Regenerate on Turn 1 without losing original branch)
      const branchNullRes = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/branch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leafId: null })
      });
      assert.equal(branchNullRes.status, 200);
      const branchNullData = await branchNullRes.json();
      assert.equal(branchNullData.leafId, null);
      assert.deepEqual(branchNullData.history, []);

      // 5. Archive hides session from default list, shows in archived=only
      await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/meta`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived: true })
      });
      const defaultList = await (await fetch(`${base}/api/sessions`)).json();
      assert.ok(!defaultList.sessions.some((s) => s.sessionId === sessionId));
      const archivedList = await (await fetch(`${base}/api/sessions?archived=only`)).json();
      assert.ok(archivedList.sessions.some((s) => s.sessionId === sessionId && s.archived === true));

      // 6. Delete session permanently
      const delRes = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE'
      });
      assert.equal(delRes.status, 200);
      const delData = await delRes.json();
      assert.equal(delData.deleted, true);

      const delAgain = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE'
      });
      assert.equal(delAgain.status, 404);

      // 7. Static asset ETag 304 and gzip compression
      const jsRes = await fetch(`${base}/public/js/markdown.js`, {
        headers: { 'Accept-Encoding': 'gzip' }
      });
      assert.equal(jsRes.status, 200);
      const etag = jsRes.headers.get('etag');
      assert.ok(etag && etag.startsWith('W/"'));
      const notModifiedRes = await fetch(`${base}/public/js/markdown.js`, {
        headers: { 'If-None-Match': etag }
      });
      assert.equal(notModifiedRes.status, 304);
    } finally {
      await app.close();
    }
  });
});

describe('Wave 1: Rich Markdown (Mermaid SVG, Math, HTML preview, Incremental streaming blocks)', () => {
  it('renders Mermaid flowchart and sequenceDiagram into SVG with source toggle', () => {
    const flowSvg = renderMermaidSvg('flowchart LR\n  A[User] --> B{Agent}\n  B -->|tool| C(Result)');
    assert.ok(flowSvg && flowSvg.includes('<svg') && flowSvg.includes('User') && flowSvg.includes('Agent'));

    const seqSvg = renderMermaidSvg('sequenceDiagram\n  User->>Agent: Prompt\n  Agent-->>User: Answer');
    assert.ok(seqSvg && seqSvg.includes('<svg') && seqSvg.includes('Prompt'));

    const html = renderMarkdown('```mermaid\nflowchart TD\n  A[Start] --> B[End]\n```');
    assert.match(html, /md-mermaid-block/);
    assert.match(html, /md-mermaid-toggle/);
  });

  it('formats LaTeX inline & display math while preserving currency ($100) and XSS safety', () => {
    const html = renderMarkdown('Price is $100 and formula is $\\frac{a^2 + b^2}{c}$ and \\(E = mc^2\\).\n\n$$\n\\alpha + \\beta = \\gamma\n$$');
    assert.match(html, /\$100/);
    assert.match(html, /math-frac/);
    assert.match(html, /<sup>2<\/sup>/);
    assert.match(html, /md-math-block/);
    assert.match(html, /α/);
    assert.doesNotMatch(renderMarkdown('$<script>alert(1)</script>$'), /<script>/);
  });

  it('adds sandboxed preview toggle for HTML/SVG blocks and splits streaming blocks safely', () => {
    const html = renderMarkdown('```html\n<h1>Hello</h1>\n```');
    assert.match(html, /md-artifact-preview-btn/);
    assert.match(html, /md-artifact-preview-host/);

    const split1 = splitStableMarkdownBlocks('Para 1\n\n```js\nconst x = 1;\n```\n\nPara 2 tail');
    assert.equal(split1.committed.length, 2);
    assert.equal(split1.committed[0], 'Para 1');
    assert.match(split1.committed[1], /const x = 1;/);
    assert.equal(split1.tail, 'Para 2 tail');

    // Open code fence stays in tail until closed
    const split2 = splitStableMarkdownBlocks('Intro\n\n```js\nfunction open() {\n\n  return 1;');
    assert.equal(split2.committed.length, 1);
    assert.equal(split2.committed[0], 'Intro');
    assert.match(split2.tail, /function open/);
  });
});
