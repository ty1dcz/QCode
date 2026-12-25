import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const MAX_VIEW_IMAGE_BYTES = 8 * 1024 * 1024;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF87A_SIGNATURE = Buffer.from('GIF87a', 'ascii');
const GIF89A_SIGNATURE = Buffer.from('GIF89a', 'ascii');

/**
 * Convert a Buffer or Uint8Array view into a Buffer without copying.
 * @param {Buffer | Uint8Array | null | undefined} input
 * @returns {Buffer | null}
 */
function asBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

/**
 * Check whether `candidate` is contained inside `root`.
 * Both paths must already be resolved (or realpath'd).
 * @param {string} root
 * @param {string} candidate
 * @returns {boolean}
 */
function isInsideRoot(root, candidate) {
  const rel = relative(root, candidate);
  if (rel === '') return true;
  if (rel === '..') return false;
  if (rel.startsWith(`..${sep}`) || /^\.\.[/\\]/.test(rel)) return false;
  return !isAbsolute(rel);
}

/**
 * Parse JPEG dimensions from the first valid Start-Of-Frame (SOF) marker.
 * @param {Buffer} buf
 * @returns {{ width: number | null, height: number | null }}
 */
function parseJpegDimensions(buf) {
  let offset = 2;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) break;

    const marker = buf[offset];
    offset += 1;

    // Stop at EOI or SOS (entropy-coded scan data).
    if (marker === 0xd9 || marker === 0xda) break;
    // Standalone markers without a length field (SOI, TEM, RST0-RST7).
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > buf.length) break;

    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2) break;

    const isSof = (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 && // DHT
      marker !== 0xc8 && // reserved JPG
      marker !== 0xcc    // DAC
    );
    if (isSof) {
      if (offset + 7 <= buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
      break;
    }

    offset += segmentLength;
  }
  return { width: null, height: null };
}

/**
 * Parse WebP dimensions from VP8X, VP8 (lossy), or VP8L (lossless) chunks.
 * @param {Buffer} buf
 * @returns {{ width: number | null, height: number | null }}
 */
function parseWebpDimensions(buf) {
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourCC = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataOffset = offset + 8;

    if (fourCC === 'VP8X') {
      if (dataOffset + 10 <= buf.length) {
        const width = 1 + buf.readUIntLE(dataOffset + 4, 3);
        const height = 1 + buf.readUIntLE(dataOffset + 7, 3);
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
      return { width: null, height: null };
    }

    if (fourCC === 'VP8 ') {
      if (
        dataOffset + 10 <= buf.length &&
        (buf[dataOffset] & 0x01) === 0 &&
        buf[dataOffset + 3] === 0x9d &&
        buf[dataOffset + 4] === 0x01 &&
        buf[dataOffset + 5] === 0x2a
      ) {
        const width = buf.readUInt16LE(dataOffset + 6) & 0x3fff;
        const height = buf.readUInt16LE(dataOffset + 8) & 0x3fff;
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
      return { width: null, height: null };
    }

    if (fourCC === 'VP8L') {
      if (dataOffset + 5 <= buf.length && buf[dataOffset] === 0x2f) {
        const bits = buf.readUInt32LE(dataOffset + 1);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >>> 14) & 0x3fff) + 1;
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
      return { width: null, height: null };
    }

    const paddedSize = chunkSize + (chunkSize & 1);
    const nextOffset = dataOffset + paddedSize;
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  return { width: null, height: null };
}

/**
 * Detect image MIME type and pixel dimensions strictly from magic bytes and container headers.
 * Supports PNG, JPEG, GIF, and WebP without external dependencies.
 *
 * @param {Buffer | Uint8Array} buffer
 * @returns {{ mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp', width: number | null, height: number | null } | null}
 */
export function detectImageMetadata(buffer) {
  const buf = asBuffer(buffer);
  if (!buf || buf.length < 3) return null;

  // PNG: 8-byte signature followed by IHDR chunk with big-endian width & height.
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    let width = null;
    let height = null;
    if (buf.length >= 24 && buf.toString('ascii', 12, 16) === 'IHDR') {
      const w = buf.readUInt32BE(16);
      const h = buf.readUInt32BE(20);
      if (w > 0 && h > 0) {
        width = w;
        height = h;
      }
    }
    return { mimeType: 'image/png', width, height };
  }

  // GIF: GIF87a or GIF89a header with little-endian width & height in logical screen descriptor.
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).equals(GIF87A_SIGNATURE) || buf.subarray(0, 6).equals(GIF89A_SIGNATURE))
  ) {
    let width = null;
    let height = null;
    if (buf.length >= 10) {
      const w = buf.readUInt16LE(6);
      const h = buf.readUInt16LE(8);
      if (w > 0 && h > 0) {
        width = w;
        height = h;
      }
    }
    return { mimeType: 'image/gif', width, height };
  }

  // JPEG: FF D8 FF signature followed by marker segments up to SOFn.
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    const { width, height } = parseJpegDimensions(buf);
    return { mimeType: 'image/jpeg', width, height };
  }

  // WebP: RIFF????WEBP container with VP8X, VP8 , or VP8L chunk.
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const { width, height } = parseWebpDimensions(buf);
    return { mimeType: 'image/webp', width, height };
  }

  return null;
}

/**
 * Create the local `view_image` multimodal tool, modeled after Codex's built-in `view_image`.
 * Strictly contains reads within `workspaceRoot`, enforces the 8 MB limit, and validates magic bytes.
 *
 * @param {{ workspaceRoot?: string }} [options]
 */
export function createViewImageTool({ workspaceRoot = process.cwd() } = {}) {
  const rootResolved = resolve(workspaceRoot);

  return {
    name: 'view_image',
    label: 'View Image',
    description: 'Load a local PNG, JPEG, GIF, or WebP image inside the workspace (max 8 MB) and return its metadata and base64 data URL for multimodal inspection.',
    promptSnippet: 'view_image: Load a local workspace image (PNG/JPEG/GIF/WebP, <= 8 MB, magic-byte verified) as metadata + base64 data URL.',
    parallelSafe: true,
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path to the image file inside the workspace (relative to workspace root or an absolute path inside it).'
        }
      },
      required: ['path'],
      additionalProperties: false
    },
    execute: async ({ path: filePath } = {}) => {
      try {
        if (typeof filePath !== 'string' || !filePath.trim()) {
          return {
            content: 'Image path must be a non-empty string.',
            details: { code: 'INVALID_PATH' },
            isError: true
          };
        }

        if (filePath.includes('\0')) {
          return {
            content: 'Image path must not contain null bytes.',
            details: { code: 'INVALID_PATH' },
            isError: true
          };
        }

        const rawTarget = isAbsolute(filePath)
          ? resolve(filePath)
          : resolve(rootResolved, filePath);

        if (!isInsideRoot(rootResolved, rawTarget)) {
          return {
            content: `Access denied: path escapes workspace root: ${filePath}`,
            details: { path: filePath, code: 'PATH_OUTSIDE_WORKSPACE' },
            isError: true
          };
        }

        const realRoot = await realpath(rootResolved);
        let realTarget;
        try {
          realTarget = await realpath(rawTarget);
        } catch (error) {
          const code = error?.code || 'STAT_ERROR';
          return {
            content: code === 'ENOENT'
              ? `Image file not found: ${filePath}`
              : `Unable to access image file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
            details: { path: filePath, code },
            isError: true
          };
        }

        if (!isInsideRoot(realRoot, realTarget)) {
          return {
            content: `Access denied: symlink target escapes workspace root: ${filePath}`,
            details: { path: filePath, code: 'SYMLINK_OUTSIDE_WORKSPACE' },
            isError: true
          };
        }

        const relPath = relative(realRoot, realTarget).replace(/\\/g, '/');
        if (!relPath) {
          return {
            content: 'Image path must refer to a regular file, not the workspace root directory.',
            details: { path: '.', code: 'NOT_A_FILE' },
            isError: true
          };
        }

        const info = await stat(realTarget);
        if (!info.isFile()) {
          return {
            content: `Image path must refer to a regular file, not a directory or special file: ${relPath}`,
            details: { path: relPath, code: 'NOT_A_FILE' },
            isError: true
          };
        }

        if (info.size > MAX_VIEW_IMAGE_BYTES) {
          return {
            content: `Image exceeds max size of ${MAX_VIEW_IMAGE_BYTES} bytes (${info.size} bytes): ${relPath}`,
            details: { path: relPath, bytes: info.size, maxBytes: MAX_VIEW_IMAGE_BYTES, code: 'IMAGE_TOO_LARGE' },
            isError: true
          };
        }

        const buffer = await readFile(realTarget);
        if (buffer.length > MAX_VIEW_IMAGE_BYTES) {
          return {
            content: `Image exceeds max size of ${MAX_VIEW_IMAGE_BYTES} bytes (${buffer.length} bytes): ${relPath}`,
            details: { path: relPath, bytes: buffer.length, maxBytes: MAX_VIEW_IMAGE_BYTES, code: 'IMAGE_TOO_LARGE' },
            isError: true
          };
        }

        const meta = detectImageMetadata(buffer);
        if (!meta) {
          return {
            content: `Unsupported or invalid image file (magic bytes do not match PNG, JPEG, GIF, or WebP): ${relPath}`,
            details: { path: relPath, bytes: buffer.length, code: 'UNSUPPORTED_IMAGE_FORMAT' },
            isError: true
          };
        }

        const bytes = buffer.length;
        const sizeKb = (bytes / 1024).toFixed(1);
        const dims = meta.width && meta.height ? `${meta.width}x${meta.height}` : 'unknownxunknown';
        const imageDataUrl = `data:${meta.mimeType};base64,${buffer.toString('base64')}`;

        return {
          content: `Loaded image ${relPath} (${meta.mimeType}, ${dims}, ${sizeKb} KB).`,
          details: {
            path: relPath,
            mimeType: meta.mimeType,
            width: meta.width,
            height: meta.height,
            bytes,
            imageDataUrl
          },
          isError: false
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: `Failed to load image: ${message}`,
          details: { path: filePath, code: error?.code || 'VIEW_IMAGE_ERROR' },
          isError: true
        };
      }
    }
  };
}
