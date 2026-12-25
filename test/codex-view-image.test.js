import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  MAX_VIEW_IMAGE_BYTES,
  createViewImageTool,
  detectImageMetadata
} from '../src/tools/view-image.js';
import { createTools } from '../src/tools/index.js';

function makePngBuffer(width = 2, height = 3) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 2; // color type RGB
  return buf;
}

function makeGifBuffer(version = 'GIF89a', width = 16, height = 9) {
  const buf = Buffer.alloc(14);
  buf.write(version, 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makeJpegBuffer(width = 320, height = 240, marker = 0xc0) {
  // SOI + APP0 (16 bytes) + SOF0/SOF2 + EOI
  const app0Payload = Buffer.alloc(14, 0);
  app0Payload.write('JFIF\0', 0, 'ascii');
  const app0 = Buffer.concat([
    Buffer.from([0xff, 0xe0, 0x00, 16]),
    app0Payload
  ]);
  const sof = Buffer.alloc(13);
  sof[0] = 0xff;
  sof[1] = marker;
  sof.writeUInt16BE(11, 2); // segment length
  sof[4] = 8; // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 1; // components
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    app0,
    sof,
    Buffer.from([0xff, 0xd9])
  ]);
}

function makeWebpVp8xBuffer(width = 64, height = 48) {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}

function makeWebpVp8Buffer(width = 128, height = 96) {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8 ', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf[20] = 0x00; // key frame (bit 0 = 0)
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width & 0x3fff, 26);
  buf.writeUInt16LE(height & 0x3fff, 28);
  return buf;
}

function makeWebpVp8lBuffer(width = 40, height = 25) {
  const buf = Buffer.alloc(25);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8L', 12, 'ascii');
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

async function withTempDirs(fn) {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-view-image-ws-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'codex-view-image-out-'));
  try {
    return await fn(root, outside);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
}

describe('detectImageMetadata', () => {
  it('detects PNG, GIF, JPEG, and WebP (VP8X, VP8, VP8L) magic bytes and dimensions', () => {
    assert.deepEqual(detectImageMetadata(makePngBuffer(123, 456)), {
      mimeType: 'image/png',
      width: 123,
      height: 456
    });
    assert.deepEqual(detectImageMetadata(makeGifBuffer('GIF87a', 10, 20)), {
      mimeType: 'image/gif',
      width: 10,
      height: 20
    });
    assert.deepEqual(detectImageMetadata(makeGifBuffer('GIF89a', 32, 18)), {
      mimeType: 'image/gif',
      width: 32,
      height: 18
    });
    assert.deepEqual(detectImageMetadata(makeJpegBuffer(640, 480, 0xc0)), {
      mimeType: 'image/jpeg',
      width: 640,
      height: 480
    });
    assert.deepEqual(detectImageMetadata(makeJpegBuffer(1920, 1080, 0xc2)), {
      mimeType: 'image/jpeg',
      width: 1920,
      height: 1080
    });
    assert.deepEqual(detectImageMetadata(makeWebpVp8xBuffer(800, 600)), {
      mimeType: 'image/webp',
      width: 800,
      height: 600
    });
    assert.deepEqual(detectImageMetadata(makeWebpVp8Buffer(320, 200)), {
      mimeType: 'image/webp',
      width: 320,
      height: 200
    });
    assert.deepEqual(detectImageMetadata(makeWebpVp8lBuffer(77, 55)), {
      mimeType: 'image/webp',
      width: 77,
      height: 55
    });
  });

  it('returns null for non-image payloads and empty buffers', () => {
    assert.equal(detectImageMetadata(Buffer.alloc(0)), null);
    assert.equal(detectImageMetadata(Buffer.from('not an image at all', 'utf8')), null);
    assert.equal(detectImageMetadata(Buffer.from('RIFFxxxxAVI ', 'ascii')), null);
  });
});

describe('createViewImageTool', () => {
  it('loads a valid image inside the workspace and returns normalized data URI output', async () => {
    await withTempDirs(async (workspaceRoot) => {
      const png = makePngBuffer(4, 5);
      await mkdir(path.join(workspaceRoot, 'assets'), { recursive: true });
      await writeFile(path.join(workspaceRoot, 'assets', 'pixel.png'), png);

      const tool = createViewImageTool({ workspaceRoot });
      assert.equal(tool.parallelSafe, true);

      const res = await tool.execute({ path: 'assets/pixel.png' });
      assert.equal(res.isError, false);
      assert.equal(res.details.path, 'assets/pixel.png');
      assert.equal(res.details.mimeType, 'image/png');
      assert.equal(res.details.width, 4);
      assert.equal(res.details.height, 5);
      assert.equal(res.details.bytes, png.length);
      assert.equal(res.details.imageDataUrl, `data:image/png;base64,${png.toString('base64')}`);
      assert.equal(
        res.content,
        `Loaded image assets/pixel.png (image/png, 4x5, ${(png.length / 1024).toFixed(1)} KB).`
      );
    });
  });

  it('rejects fake .png files whose magic bytes are plain text', async () => {
    await withTempDirs(async (workspaceRoot) => {
      await writeFile(path.join(workspaceRoot, 'fake.png'), 'hello plain text', 'utf8');
      const tool = createViewImageTool({ workspaceRoot });

      const res = await tool.execute({ path: 'fake.png' });
      assert.equal(res.isError, true);
      assert.equal(res.details.code, 'UNSUPPORTED_IMAGE_FORMAT');
    });
  });

  it('rejects images larger than 8 MB', async () => {
    await withTempDirs(async (workspaceRoot) => {
      const oversized = Buffer.alloc(MAX_VIEW_IMAGE_BYTES + 1, 0);
      makePngBuffer(1, 1).copy(oversized, 0);
      await writeFile(path.join(workspaceRoot, 'huge.png'), oversized);

      const tool = createViewImageTool({ workspaceRoot });
      const res = await tool.execute({ path: 'huge.png' });
      assert.equal(res.isError, true);
      assert.equal(res.details.code, 'IMAGE_TOO_LARGE');
      assert.equal(res.details.bytes, MAX_VIEW_IMAGE_BYTES + 1);
    });
  });

  it('rejects empty path, traversal, out-of-root absolute path, null bytes, missing file, directory, and escaping symlink', async () => {
    await withTempDirs(async (workspaceRoot, outsideDir) => {
      const outsidePng = path.join(outsideDir, 'secret.png');
      await writeFile(outsidePng, makePngBuffer(8, 8));
      await mkdir(path.join(workspaceRoot, 'subdir'), { recursive: true });

      const tool = createViewImageTool({ workspaceRoot });

      const emptyRes = await tool.execute({ path: '   ' });
      assert.equal(emptyRes.isError, true);

      const travRes = await tool.execute({ path: '../secret.png' });
      assert.equal(travRes.isError, true);
      assert.equal(travRes.details.code, 'PATH_OUTSIDE_WORKSPACE');

      const absOutRes = await tool.execute({ path: outsidePng });
      assert.equal(absOutRes.isError, true);
      assert.equal(absOutRes.details.code, 'PATH_OUTSIDE_WORKSPACE');

      const nullRes = await tool.execute({ path: 'assets/a\0.png' });
      assert.equal(nullRes.isError, true);
      assert.equal(nullRes.details.code, 'INVALID_PATH');

      const missingRes = await tool.execute({ path: 'does-not-exist.png' });
      assert.equal(missingRes.isError, true);
      assert.equal(missingRes.details.code, 'ENOENT');

      const dirRes = await tool.execute({ path: 'subdir' });
      assert.equal(dirRes.isError, true);
      assert.equal(dirRes.details.code, 'NOT_A_FILE');

      const rootRes = await tool.execute({ path: '.' });
      assert.equal(rootRes.isError, true);
      assert.equal(rootRes.details.code, 'NOT_A_FILE');

      // Test escaping symlink (fall back to directory junction on Windows without symlink privilege).
      let linkTargetPath = null;
      const fileLink = path.join(workspaceRoot, 'escape.png');
      try {
        await symlink(outsidePng, fileLink, 'file');
        linkTargetPath = 'escape.png';
      } catch (err) {
        if (process.platform === 'win32' && err?.code === 'EPERM') {
          const dirLink = path.join(workspaceRoot, 'escape-dir');
          await symlink(outsideDir, dirLink, 'junction');
          linkTargetPath = 'escape-dir/secret.png';
        } else {
          throw err;
        }
      }

      const symlinkRes = await tool.execute({ path: linkTargetPath });
      assert.equal(symlinkRes.isError, true);
      assert.equal(symlinkRes.details.code, 'SYMLINK_OUTSIDE_WORKSPACE');
    });
  });

  it('registers view_image in createTools() with parallelSafe: true', async () => {
    await withTempDirs(async (workspaceRoot) => {
      const { registry, tools } = createTools({ workspaceRoot, enabledPacks: [] });
      assert.equal(registry.has('view_image'), true);

      const fromRegistry = registry.get('view_image');
      const fromList = tools.find((t) => t.name === 'view_image');
      assert.ok(fromRegistry);
      assert.ok(fromList);
      assert.equal(fromRegistry.parallelSafe, true);
      assert.equal(fromList.parallelSafe, true);

      const gif = makeGifBuffer('GIF89a', 6, 7);
      await writeFile(path.join(workspaceRoot, 'dot.gif'), gif);
      const execRes = await registry.execute('view_image', { path: 'dot.gif' });
      assert.equal(execRes.isError, false);
      assert.equal(execRes.details.mimeType, 'image/gif');
      assert.equal(execRes.details.width, 6);
      assert.equal(execRes.details.height, 7);
    });
  });
});
