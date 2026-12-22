import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
import { createUserMessage } from '../src/ai/types.js';
import { defaultConvertToLlm, estimateTokens } from '../src/core/context.js';
import {
  MAX_IMAGE_BYTES,
  MAX_FILE_BYTES,
  MAX_TEXT_EXTRACT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  saveUpload,
  readUpload,
  hydrateAttachmentsForLlm,
  stripInlineDataForStorage
} from '../src/runtime/uploads.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

// Valid 1x1 transparent PNG bytes
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BYTES.toString('base64')}`;

const tempDirs = [];
const activeApps = [];

async function makeTempDir(prefix = 'uploads-test-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeApps.length > 0) {
    const app = activeApps.pop();
    if (app?.close) {
      await app.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Raw HTTP helper preserving unnormalized paths.
 */
function rawRequest(port, method, rawPath, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const headers = {};
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: rawPath,
        method,
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, body: text, buffer: buf, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/**
 * Mock model capturing the exact wire `messages` array received on every `stream()` call.
 */
function createVisionCapturingModel() {
  const recordedCalls = [];
  return {
    recordedCalls,
    async *stream({ messages }) {
      recordedCalls.push(structuredClone(messages));
      const reply = 'Vision payload received';
      yield { type: 'text_delta', delta: reply };
      yield {
        type: 'done',
        message: {
          role: 'assistant',
          content: reply,
          toolCalls: [],
          usage: { promptTokens: 800, completionTokens: 10, totalTokens: 810, cachedTokens: 0 },
          stopReason: 'stop',
          timestamp: Date.now()
        }
      };
    }
  };
}

async function createTestApp(workspaceRoot) {
  const sessionDir = await makeTempDir('uploads-sessions-');
  const model = createVisionCapturingModel();
  const config = loadConfig({
    port: 0,
    sessionStore: 'jsonl',
    sessionDir,
    enabledToolPacks: ['files'],
    workspaceRoot
  });
  const runtime = createAgentRuntime({
    config,
    model,
    workspaceRoot,
    enabledPacks: ['files']
  });
  await runtime.init();
  const app = createAppServer({ config, runtime, publicDir: PUBLIC_DIR });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  activeApps.push(app);
  const { port } = app.server.address();
  return { port, model, runtime, config, sessionDir };
}

describe('uploads.js: saveUpload, readUpload, hydrateAttachmentsForLlm, stripInlineDataForStorage', () => {
  it('saves and reads PNG image with magic byte detection when MIME is generic', async () => {
    const root = await makeTempDir('up-png-');
    const saved = await saveUpload(root, {
      name: 'pixel.bin',
      mimeType: 'application/octet-stream',
      dataBase64: TINY_PNG_BYTES.toString('base64')
    });

    assert.equal(saved.kind, 'image');
    assert.equal(saved.mimeType, 'image/png');
    assert.equal(saved.size, TINY_PNG_BYTES.length);
    assert.ok(saved.id.endsWith('.png'));
    assert.equal(saved.url, `/api/uploads/${saved.id}`);
    assert.ok(saved.storedPath);

    const fileInfo = await stat(saved.storedPath);
    assert.equal(fileInfo.size, TINY_PNG_BYTES.length);

    const loaded = await readUpload(root, saved.id);
    assert.equal(loaded.mimeType, 'image/png');
    assert.equal(loaded.size, TINY_PNG_BYTES.length);
    assert.ok(loaded.buffer.equals(TINY_PNG_BYTES));
  });

  it('extracts text content and truncates cleanly past MAX_TEXT_EXTRACT_BYTES', async () => {
    const root = await makeTempDir('up-text-');
    const bigText = '你好world\n'.repeat(30_000); // > 200 KB UTF-8
    const saved = await saveUpload(root, {
      name: 'notes.md',
      mimeType: 'text/markdown',
      dataBase64: Buffer.from(bigText, 'utf8').toString('base64')
    });

    assert.equal(saved.kind, 'file');
    assert.equal(saved.truncated, true);
    assert.ok(typeof saved.textContent === 'string' && saved.textContent.length > 0);
    assert.ok(Buffer.byteLength(saved.textContent, 'utf8') <= MAX_TEXT_EXTRACT_BYTES);
    assert.ok(!saved.textContent.includes('\uFFFD'), 'truncation must respect UTF-8 boundaries');
  });

  it('rejects oversize payloads (413), invalid base64 (400), traversal ids (403), and missing ids (404)', async () => {
    const root = await makeTempDir('up-err-');
    const oversizeBuf = Buffer.alloc(MAX_FILE_BYTES + 1, 0x41);
    assert.equal(MAX_IMAGE_BYTES, 10 * 1024 * 1024);

    await assert.rejects(
      () => saveUpload(root, {
        name: 'too-big.txt',
        mimeType: 'text/plain',
        dataBase64: oversizeBuf.toString('base64')
      }),
      (err) => (err.statusCode === 413 || err.status === 413)
    );

    await assert.rejects(
      () => saveUpload(root, {
        name: 'bad.txt',
        mimeType: 'text/plain',
        dataBase64: '!!!not-valid-base64!!!'
      }),
      (err) => (err.statusCode === 400 || err.status === 400)
    );

    await assert.rejects(
      () => readUpload(root, '../secret.txt'),
      (err) => (err.statusCode === 403 || err.status === 403)
    );
    await assert.rejects(
      () => readUpload(root, '..%2Fsecret.txt'),
      (err) => (err.statusCode === 403 || err.status === 403)
    );
    await assert.rejects(
      () => readUpload(root, 'missing-file-id.png'),
      (err) => (err.statusCode === 404 || err.status === 404)
    );
  });

  it('strips inline dataUrl for storage and re-hydrates image/text attachments for LLM', async () => {
    const root = await makeTempDir('up-hydrate-');
    const imgSaved = await saveUpload(root, {
      name: 'diagram.png',
      mimeType: 'image/png',
      dataUrl: TINY_PNG_DATA_URL
    });
    const txtSaved = await saveUpload(root, {
      name: 'readme.txt',
      mimeType: 'text/plain',
      dataBase64: Buffer.from('hello from file', 'utf8').toString('base64')
    });

    const stripped = stripInlineDataForStorage([
      { ...imgSaved, dataUrl: TINY_PNG_DATA_URL },
      txtSaved,
      { name: 'inline.png', mimeType: 'image/png', kind: 'image', size: 12, dataUrl: TINY_PNG_DATA_URL }
    ]);

    assert.equal(stripped[0].dataUrl, undefined, 'persisted image should strip inline dataUrl');
    assert.equal(stripped[0].url, imgSaved.url);
    assert.equal(stripped[0].storedPath, undefined, 'storedPath must not be persisted');
    assert.equal(stripped[1].textContent, 'hello from file');
    assert.equal(stripped[2].dataUrl, TINY_PNG_DATA_URL, 'inline attachment without id keeps dataUrl');

    // Hydrate from stripped records + enforce MAX_ATTACHMENTS_PER_MESSAGE cap
    const many = [
      stripped[0],
      { id: txtSaved.id, name: txtSaved.name, mimeType: txtSaved.mimeType, kind: 'file', size: txtSaved.size, url: txtSaved.url },
      { id: 'deleted-id.png', name: 'gone.png', mimeType: 'image/png', kind: 'image', size: 10, url: '/api/uploads/deleted-id.png' },
      stripped[0],
      stripped[0],
      stripped[0]
    ];
    const hydrated = await hydrateAttachmentsForLlm(root, many);
    assert.equal(hydrated.length, MAX_ATTACHMENTS_PER_MESSAGE);
    assert.equal(hydrated[0].dataUrl, TINY_PNG_DATA_URL);
    assert.equal(hydrated[0].storedPath, undefined);
    assert.equal(hydrated[1].textContent, 'hello from file');
  });
});

describe('multimodal context conversion & token estimation', () => {
  it('converts image attachments to OpenAI Vision image_url array and file attachments to <attached_file>', () => {
    const plain = createUserMessage('hi there');
    const withFile = createUserMessage('read this', Date.now(), [
      { name: 'cfg.json', mimeType: 'application/json', kind: 'file', size: 15, textContent: '{"ok":true}' }
    ]);
    const withBinFile = createUserMessage('binary', Date.now(), [
      { name: 'app.bin', mimeType: 'application/octet-stream', kind: 'file', size: 42, url: '/api/uploads/app.bin' }
    ]);
    const imageOnly = createUserMessage('', Date.now(), [
      { name: 'shot.png', mimeType: 'image/png', kind: 'image', size: TINY_PNG_BYTES.length, dataUrl: TINY_PNG_DATA_URL }
    ]);

    const wire = defaultConvertToLlm([plain, withFile, withBinFile, imageOnly]);

    // Plain user message stays string
    assert.deepEqual(wire[0], { role: 'user', content: 'hi there' });

    // File with textContent emits <attached_file>
    assert.equal(wire[1].role, 'user');
    assert.equal(typeof wire[1].content, 'string');
    assert.match(wire[1].content, /<attached_file name="cfg\.json" mime="application\/json">/);
    assert.match(wire[1].content, /\{"ok":true\}/);
    assert.match(wire[1].content, /<\/attached_file>/);

    // Binary file without textContent emits metadata note
    assert.match(wire[2].content, /\[Attached file: app\.bin/);

    // Image-only message emits OpenAI Vision multimodal content array with default prompt
    assert.equal(wire[3].role, 'user');
    assert.ok(Array.isArray(wire[3].content));
    assert.equal(wire[3].content[0].type, 'text');
    assert.ok(wire[3].content[0].text.length > 0);
    assert.deepEqual(wire[3].content[1], {
      type: 'image_url',
      image_url: { url: TINY_PNG_DATA_URL }
    });
  });

  it('estimates each image as a flat 768 tokens instead of base64 length', () => {
    const hugeBase64 = 'A'.repeat(40_000);
    const hugeDataUrl = `data:image/png;base64,${hugeBase64}`;

    const canonical = createUserMessage('', Date.now(), [
      { name: 'big.png', mimeType: 'image/png', kind: 'image', size: 30_000, dataUrl: hugeDataUrl }
    ]);
    const canonicalTokens = estimateTokens([canonical]);
    assert.ok(canonicalTokens >= 768 && canonicalTokens < 900, `expected ~768 tokens, got ${canonicalTokens}`);

    const wire = defaultConvertToLlm([canonical]);
    const wireTokens = estimateTokens(wire);
    assert.ok(wireTokens >= 768 && wireTokens < 900, `expected ~768 wire tokens, got ${wireTokens}`);
  });
});

describe('HTTP uploads & end-to-end Vision stream flow', () => {
  it('supports POST /api/uploads, GET /api/uploads/:id security headers, and 413/403 errors', async () => {
    const root = await makeTempDir('up-http-');
    const { port } = await createTestApp(root);

    // Upload image
    const imgUp = await rawRequest(port, 'POST', '/api/uploads', {
      name: 'pic.png',
      mimeType: 'image/png',
      dataUrl: TINY_PNG_DATA_URL
    });
    assert.equal(imgUp.status, 201);
    assert.equal(imgUp.json.kind, 'image');
    assert.ok(imgUp.json.url.startsWith('/api/uploads/'));

    // Fetch image
    const imgGet = await rawRequest(port, 'GET', imgUp.json.url);
    assert.equal(imgGet.status, 200);
    assert.equal(imgGet.headers['content-type'], 'image/png');
    assert.equal(imgGet.headers['x-content-type-options'], 'nosniff');
    assert.ok(imgGet.buffer.equals(TINY_PNG_BYTES));

    // Upload HTML file -> must include CSP: sandbox on download
    const htmlContent = '<script>alert(1)</script>';
    const htmlUp = await rawRequest(port, 'POST', '/api/uploads', {
      name: 'evil.html',
      mimeType: 'text/html',
      dataBase64: Buffer.from(htmlContent, 'utf8').toString('base64')
    });
    assert.equal(htmlUp.status, 201);
    assert.equal(htmlUp.json.kind, 'file');
    assert.equal(htmlUp.json.textContent, htmlContent);

    const htmlGet = await rawRequest(port, 'GET', htmlUp.json.url);
    assert.equal(htmlGet.status, 200);
    assert.equal(htmlGet.headers['x-content-type-options'], 'nosniff');
    assert.match(String(htmlGet.headers['content-security-policy'] || ''), /sandbox/i);

    // Traversal on GET /api/uploads/:id -> 403
    const trav = await rawRequest(port, 'GET', '/api/uploads/..%2Fpackage.json');
    assert.equal(trav.status, 403);

    // Missing upload -> 404
    const missing = await rawRequest(port, 'GET', '/api/uploads/no-such-file.png');
    assert.equal(missing.status, 404);

    // Oversize upload (>10 MB decoded) -> 413
    const bigBuf = Buffer.alloc(MAX_FILE_BYTES + 1024, 0x42);
    const oversize = await rawRequest(port, 'POST', '/api/uploads', {
      name: 'giant.txt',
      mimeType: 'text/plain',
      dataBase64: bigBuf.toString('base64')
    });
    assert.equal(oversize.status, 413);
  });

  it('sends OpenAI Vision image_url array to mock model on image-only POST /api/chat/stream and strips dataUrl in history', async () => {
    const root = await makeTempDir('up-vision-http-');
    const { port, model } = await createTestApp(root);

    const up = await rawRequest(port, 'POST', '/api/uploads', {
      name: 'chart.png',
      mimeType: 'image/png',
      dataUrl: TINY_PNG_DATA_URL
    });
    assert.equal(up.status, 201);

    const sess = await rawRequest(port, 'POST', '/api/sessions', {});
    assert.equal(sess.status, 201);
    const sessionId = sess.json.sessionId;

    // Send image-only message (empty text!)
    const streamRes = await rawRequest(port, 'POST', '/api/chat/stream', {
      sessionId,
      message: '',
      attachments: [up.json]
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.body, /Vision payload received/);

    // Verify mock model received OpenAI Vision image_url array
    assert.equal(model.recordedCalls.length, 1);
    const sentMessages = model.recordedCalls[0];
    const userWire = sentMessages.find((m) => m.role === 'user');
    assert.ok(userWire, 'expected user message sent to model');
    assert.ok(Array.isArray(userWire.content), 'expected multimodal content array');
    assert.equal(userWire.content[0].type, 'text');
    assert.deepEqual(userWire.content[1], {
      type: 'image_url',
      image_url: { url: TINY_PNG_DATA_URL }
    });

    // Verify history preserves attachment metadata WITHOUT giant inline dataUrl
    const hist = await rawRequest(port, 'GET', `/api/history?sessionId=${encodeURIComponent(sessionId)}`);
    assert.equal(hist.status, 200);
    const userHist = hist.json.history.find((m) => m.role === 'user');
    assert.ok(userHist);
    assert.ok(Array.isArray(userHist.attachments) && userHist.attachments.length === 1);
    assert.equal(userHist.attachments[0].url, up.json.url);
    assert.equal(userHist.attachments[0].kind, 'image');
    assert.equal(userHist.attachments[0].dataUrl, undefined, 'history must not leak inline base64 dataUrl');
  });
});
