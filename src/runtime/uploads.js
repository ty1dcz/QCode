// Zero-dependency secure file & image upload storage for the agent runtime.
// Files are stored strictly inside <workspaceRoot>/.agent-uploads/.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_TEXT_EXTRACT_BYTES = 200 * 1024; // 200 KB
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;

const MAX_STORAGE_TEXT_BYTES = 64 * 1024; // 64 KB
const MAX_FILENAME_LENGTH = 200;
const UPLOAD_DIR_NAME = '.agent-uploads';
const META_DIR_NAME = '.meta';

const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;
const BASE64_CHARS_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DATA_URL_RE = /^data:([^;,]*)(?:;[^;,]*)*;base64,([\s\S]*)$/i;

const IMAGE_MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const GENERIC_MIMES = new Set([
  '',
  'application/octet-stream',
  'application/binary',
  'binary/octet-stream',
]);

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.json',
  '.csv',
  '.css',
  '.html',
  '.xml',
  '.yaml',
  '.yml',
  '.toml',
  '.sql',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.sh',
  '.bat',
  '.ps1',
  '.log',
  '.ini',
  '.env',
]);

const EXTENSION_MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.env': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'application/yaml; charset=utf-8',
  '.yml': 'application/yaml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.bat': 'text/plain; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};

/**
 * Create a structured Error carrying both `status` and `statusCode` plus `code`.
 * @param {string} message
 * @param {string} code
 * @param {number} statusCode
 * @returns {Error & { code: string, status: number, statusCode: number }}
 */
function createUploadError(message, code, statusCode) {
  const err = /** @type {Error & { code: string, status: number, statusCode: number }} */ (new Error(message));
  err.code = code;
  err.status = statusCode;
  err.statusCode = statusCode;
  return err;
}

/**
 * Return true if `targetAbs` is equal to or lexically inside `rootAbs`.
 * @param {string} rootAbs
 * @param {string} targetAbs
 * @returns {boolean}
 */
function isInsideRoot(rootAbs, targetAbs) {
  const rel = path.relative(rootAbs, targetAbs);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Return true if `targetAbs` is strictly inside `rootAbs` (not equal).
 * @param {string} rootAbs
 * @param {string} targetAbs
 * @returns {boolean}
 */
function isStrictlyInsideRoot(rootAbs, targetAbs) {
  const rel = path.relative(rootAbs, targetAbs);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Normalize a MIME type header value to its lowercase media type (no parameters).
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeMimeType(raw) {
  if (typeof raw !== 'string') return '';
  const base = raw.split(';')[0].trim().toLowerCase();
  if (base === 'image/jpg') return 'image/jpeg';
  return base;
}

/**
 * Detect raster image MIME type (png/jpeg/webp/gif) from magic bytes.
 * @param {Buffer} buffer
 * @returns {string | null}
 */
function sniffImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // GIF: GIF87a or GIF89a
  if (
    buffer.length >= 6 &&
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return 'image/gif';
  }

  // WEBP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

/**
 * Check if a MIME type is one of the supported raster image types.
 * @param {string} mime
 * @returns {boolean}
 */
function isRasterImageMime(mime) {
  return Object.prototype.hasOwnProperty.call(IMAGE_MIME_TO_EXT, mime);
}

/**
 * Sanitize an uploaded filename to a safe basename without control characters.
 * @param {unknown} rawName
 * @param {string} fallbackExt
 * @returns {string}
 */
function sanitizeFileName(rawName, fallbackExt = '.bin') {
  let name = typeof rawName === 'string' ? rawName : '';
  // Strip null bytes and ASCII control characters
  name = name.replace(/[\x00-\x1f\x7f]/g, '').trim();
  // Strip any Unix or Windows directory prefixes
  const slashIdx = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  if (slashIdx >= 0) {
    name = name.slice(slashIdx + 1);
  }
  name = name.trim();
  if (!name || name === '.' || name === '..') {
    return `upload${fallbackExt}`;
  }
  if (name.length > MAX_FILENAME_LENGTH) {
    const ext = path.extname(name);
    const safeExt = ext && ext.length <= 16 ? ext : '';
    name = `${name.slice(0, MAX_FILENAME_LENGTH - safeExt.length)}${safeExt}`;
  }
  return name;
}

/**
 * Extract a safe lowercase file extension matching `.<alnum>` (max 10 chars).
 * @param {string} fileName
 * @returns {string}
 */
function getSafeExtension(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (lower === '.env' || lower.startsWith('.env.')) {
    return '.env';
  }
  const rawExt = path.extname(lower);
  if (/^\.[a-z0-9]{1,10}$/.test(rawExt)) {
    return rawExt;
  }
  return '';
}

/**
 * Determine whether a filename or MIME type represents a text-like file.
 * @param {string} fileName
 * @param {string} mimeType
 * @returns {boolean}
 */
function isTextLikeFile(fileName, mimeType) {
  const lowerName = String(fileName || '').toLowerCase();
  if (lowerName === '.env' || lowerName.startsWith('.env.')) {
    return true;
  }
  const ext = path.extname(lowerName);
  if (TEXT_EXTENSIONS.has(ext)) {
    return true;
  }
  const baseMime = normalizeMimeType(mimeType);
  if (baseMime.startsWith('text/')) {
    return true;
  }
  return (
    baseMime === 'application/json' ||
    baseMime === 'application/xml' ||
    baseMime === 'application/javascript' ||
    baseMime === 'application/x-javascript' ||
    baseMime === 'application/toml' ||
    baseMime === 'application/yaml' ||
    baseMime === 'application/x-yaml' ||
    baseMime === 'image/svg+xml'
  );
}

/**
 * Infer a reasonable Content-Type from magic bytes and filename extension.
 * @param {Buffer} buffer
 * @param {string} fileName
 * @param {string} [declaredMime]
 * @returns {string}
 */
function inferMimeType(buffer, fileName, declaredMime = '') {
  const normalizedDeclared = normalizeMimeType(declaredMime);
  const sniffed = sniffImageMime(buffer);
  if (sniffed && (GENERIC_MIMES.has(normalizedDeclared) || isRasterImageMime(normalizedDeclared))) {
    return sniffed;
  }
  if (normalizedDeclared && !GENERIC_MIMES.has(normalizedDeclared)) {
    return normalizedDeclared;
  }
  if (sniffed) {
    return sniffed;
  }
  const ext = getSafeExtension(fileName);
  return EXTENSION_MIME_MAP[ext] || 'application/octet-stream';
}

/**
 * Slice a UTF-8 buffer to at most `maxBytes` without splitting a multi-byte character.
 * @param {Buffer} buffer
 * @param {number} maxBytes
 * @returns {{ text: string, truncated: boolean }}
 */
function decodeUtf8Capped(buffer, maxBytes) {
  const truncated = buffer.length > maxBytes;
  if (!truncated) {
    return { text: buffer.toString('utf8'), truncated: false };
  }

  let end = maxBytes;
  // Walk back over any incomplete trailing UTF-8 sequence.
  let continuationCount = 0;
  while (end > 0 && continuationCount < 3 && (buffer[end - 1] & 0xc0) === 0x80) {
    end -= 1;
    continuationCount += 1;
  }
  if (end > 0) {
    const lead = buffer[end - 1];
    const seqLen =
      (lead & 0xe0) === 0xc0 ? 2 :
      (lead & 0xf0) === 0xe0 ? 3 :
      (lead & 0xf8) === 0xf0 ? 4 :
      1;
    if (seqLen > 1 && continuationCount + 1 < seqLen) {
      // Incomplete multi-byte lead byte; exclude it.
      end -= 1;
    } else if (seqLen > 1) {
      // Sequence was actually complete; restore it.
      end += continuationCount;
    }
  }

  return { text: buffer.subarray(0, end).toString('utf8'), truncated: true };
}

/**
 * Cap a UTF-8 string to at most `maxBytes` on a character boundary.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string, truncated: boolean }}
 */
function capUtf8String(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  return decodeUtf8Capped(buf, maxBytes);
}

/**
 * Extract UTF-8 text from a buffer if it is text-like and contains no null bytes.
 * @param {Buffer} buffer
 * @param {string} fileName
 * @param {string} mimeType
 * @returns {{ textContent: string, truncated: boolean } | null}
 */
function extractTextContent(buffer, fileName, mimeType) {
  if (!isTextLikeFile(fileName, mimeType)) {
    return null;
  }
  const probe = buffer.subarray(0, Math.min(buffer.length, MAX_TEXT_EXTRACT_BYTES));
  if (probe.includes(0)) {
    return null;
  }
  const { text, truncated } = decodeUtf8Capped(buffer, MAX_TEXT_EXTRACT_BYTES);
  return { textContent: text, truncated };
}

/**
 * Validate and decode base64 input (from `dataUrl` or `dataBase64`).
 * @param {{ dataBase64?: unknown, dataUrl?: unknown }} input
 * @returns {{ buffer: Buffer, dataUrlMime: string }}
 */
function decodeUploadPayload({ dataBase64, dataUrl }) {
  let rawBase64 = '';
  let dataUrlMime = '';

  if (typeof dataUrl === 'string' && dataUrl.length > 0) {
    const match = DATA_URL_RE.exec(dataUrl.trim());
    if (!match) {
      throw createUploadError('Invalid dataUrl format; expected base64 data URL.', 'INVALID_UPLOAD', 400);
    }
    dataUrlMime = normalizeMimeType(match[1]);
    rawBase64 = match[2];
  } else if (typeof dataBase64 === 'string' && dataBase64.length > 0) {
    rawBase64 = dataBase64;
  } else {
    throw createUploadError('Upload payload is empty; provide dataUrl or dataBase64.', 'EMPTY_UPLOAD', 400);
  }

  const cleaned = rawBase64.replace(/\s+/g, '');
  if (!cleaned) {
    throw createUploadError('Upload payload is empty.', 'EMPTY_UPLOAD', 400);
  }
  if (cleaned.length % 4 !== 0 || !BASE64_CHARS_RE.test(cleaned)) {
    throw createUploadError('Invalid base64 upload payload.', 'INVALID_BASE64', 400);
  }
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  // A single base64 quantum cannot carry 3 padding chars, already enforced by regex.
  // Also reject payloads that decode to 0 bytes (e.g. "====").
  if (cleaned.length === 4 && padding >= 3) {
    throw createUploadError('Invalid base64 upload payload.', 'INVALID_BASE64', 400);
  }

  // Estimate decoded size before allocating Buffer to reject grossly oversized payloads early.
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4) - padding;
  const upperLimit = Math.max(MAX_IMAGE_BYTES, MAX_FILE_BYTES);
  if (estimatedBytes > upperLimit) {
    throw createUploadError(
      `Upload exceeds maximum allowed size of ${upperLimit} bytes.`,
      'FILE_TOO_LARGE',
      413
    );
  }

  const buffer = Buffer.from(cleaned, 'base64');
  if (buffer.length === 0) {
    throw createUploadError('Decoded upload payload is empty.', 'EMPTY_UPLOAD', 400);
  }

  return { buffer, dataUrlMime };
}

/**
 * Resolve and validate the `.agent-uploads` directory strictly inside `workspaceRoot`.
 * @param {string} workspaceRoot
 * @param {{ create?: boolean }} [options]
 * @returns {Promise<{ uploadsAbs: string, uploadsReal: string }>}
 */
async function resolveUploadsDir(workspaceRoot, { create = false } = {}) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    throw createUploadError('workspaceRoot is required.', 'INVALID_WORKSPACE', 400);
  }

  const rootAbs = path.resolve(workspaceRoot);
  const uploadsAbs = path.resolve(rootAbs, UPLOAD_DIR_NAME);
  if (!isStrictlyInsideRoot(rootAbs, uploadsAbs)) {
    throw createUploadError('Uploads directory escapes workspace root.', 'PATH_TRAVERSAL', 403);
  }

  if (create) {
    await mkdir(uploadsAbs, { recursive: true });
  }

  const rootReal = await realpath(rootAbs);
  const uploadsReal = await realpath(uploadsAbs);
  if (!isInsideRoot(rootReal, uploadsReal)) {
    throw createUploadError('Uploads directory resolves outside workspace root.', 'PATH_TRAVERSAL', 403);
  }

  return { uploadsAbs, uploadsReal };
}

/**
 * Strictly validate an upload ID against path traversal and unexpected characters.
 * @param {unknown} id
 * @returns {string}
 */
function validateUploadId(id) {
  if (typeof id !== 'string' || !id) {
    throw createUploadError('Invalid upload id.', 'INVALID_UPLOAD_ID', 403);
  }
  if (id.startsWith('.') || id.includes('..') || !SAFE_ID_RE.test(id)) {
    throw createUploadError('Invalid upload id.', 'INVALID_UPLOAD_ID', 403);
  }
  return id;
}

/**
 * Return the path to the optional sidecar metadata file for an upload ID.
 * @param {string} uploadsReal
 * @param {string} id
 * @returns {string}
 */
function getMetaPath(uploadsReal, id) {
  return path.resolve(uploadsReal, META_DIR_NAME, `${id}.json`);
}

/**
 * Save an uploaded image or file under `<workspaceRoot>/.agent-uploads/`.
 *
 * @param {string} workspaceRoot
 * @param {{ name?: string, mimeType?: string, dataBase64?: string, dataUrl?: string }} input
 * @returns {Promise<{
 *   id: string,
 *   name: string,
 *   mimeType: string,
 *   kind: 'image' | 'file',
 *   size: number,
 *   url: string,
 *   storedPath: string,
 *   textContent?: string,
 *   truncated?: boolean,
 * }>}
 */
export async function saveUpload(workspaceRoot, { name, mimeType, dataBase64, dataUrl } = {}) {
  const { buffer, dataUrlMime } = decodeUploadPayload({ dataBase64, dataUrl });

  const declaredMime = normalizeMimeType(mimeType);
  const initialMime = !GENERIC_MIMES.has(declaredMime) ? declaredMime : dataUrlMime;
  const sniffedMime = sniffImageMime(buffer);

  let resolvedMime = initialMime;
  if (sniffedMime && (GENERIC_MIMES.has(initialMime) || isRasterImageMime(initialMime))) {
    resolvedMime = sniffedMime;
  }

  const kind = isRasterImageMime(resolvedMime) ? 'image' : 'file';
  const maxBytes = kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
  if (buffer.length > maxBytes) {
    throw createUploadError(
      `${kind === 'image' ? 'Image' : 'File'} exceeds maximum allowed size of ${maxBytes} bytes.`,
      'FILE_TOO_LARGE',
      413
    );
  }

  const fallbackExt = IMAGE_MIME_TO_EXT[resolvedMime] || '.bin';
  const safeName = sanitizeFileName(name, fallbackExt);
  const nameExt = getSafeExtension(safeName);

  if (GENERIC_MIMES.has(resolvedMime)) {
    resolvedMime = EXTENSION_MIME_MAP[nameExt] || 'application/octet-stream';
  }

  const fileExt = kind === 'image'
    ? (IMAGE_MIME_TO_EXT[resolvedMime] || nameExt || '.png')
    : (nameExt || '.bin');

  const id = `${randomUUID()}${fileExt}`;
  validateUploadId(id);

  const { uploadsReal } = await resolveUploadsDir(workspaceRoot, { create: true });
  const storedPath = path.resolve(uploadsReal, id);
  if (!isStrictlyInsideRoot(uploadsReal, storedPath)) {
    throw createUploadError('Resolved upload path escapes uploads directory.', 'PATH_TRAVERSAL', 403);
  }

  // Exclusive create prevents clobbering or following an existing symlink.
  await writeFile(storedPath, buffer, { flag: 'wx' });

  // Persist lightweight sidecar metadata so readUpload returns the original name and MIME.
  try {
    const metaDir = path.resolve(uploadsReal, META_DIR_NAME);
    if (isStrictlyInsideRoot(uploadsReal, metaDir)) {
      await mkdir(metaDir, { recursive: true });
      const metaPath = getMetaPath(uploadsReal, id);
      if (isStrictlyInsideRoot(metaDir, metaPath)) {
        await writeFile(
          metaPath,
          JSON.stringify({ name: safeName, mimeType: resolvedMime, kind, size: buffer.length }),
          'utf8'
        );
      }
    }
  } catch {
    // Sidecar metadata is best-effort; readUpload can still infer MIME from bytes/extension.
  }

  /** @type {{
   *   id: string,
   *   name: string,
   *   mimeType: string,
   *   kind: 'image' | 'file',
   *   size: number,
   *   url: string,
   *   storedPath: string,
   *   textContent?: string,
   *   truncated?: boolean,
   * }} */
  const result = {
    id,
    name: safeName,
    mimeType: resolvedMime,
    kind,
    size: buffer.length,
    url: `/api/uploads/${id}`,
    storedPath,
  };

  if (kind === 'file') {
    const extracted = extractTextContent(buffer, safeName, resolvedMime);
    if (extracted) {
      result.textContent = extracted.textContent;
      result.truncated = extracted.truncated;
    }
  }

  return result;
}

/**
 * Safely read a previously uploaded file by ID from `<workspaceRoot>/.agent-uploads/`.
 *
 * @param {string} workspaceRoot
 * @param {string} id
 * @returns {Promise<{ buffer: Buffer, mimeType: string, name: string, size: number }>}
 */
export async function readUpload(workspaceRoot, id) {
  const safeId = validateUploadId(id);

  let uploadsReal;
  try {
    ({ uploadsReal } = await resolveUploadsDir(workspaceRoot, { create: false }));
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      throw createUploadError('Upload not found.', 'UPLOAD_NOT_FOUND', 404);
    }
    throw err;
  }

  const candidatePath = path.resolve(uploadsReal, safeId);
  if (!isStrictlyInsideRoot(uploadsReal, candidatePath)) {
    throw createUploadError('Upload path escapes uploads directory.', 'PATH_TRAVERSAL', 403);
  }

  let targetReal;
  let fileStat;
  try {
    targetReal = await realpath(candidatePath);
    if (!isStrictlyInsideRoot(uploadsReal, targetReal)) {
      throw createUploadError('Upload path resolves outside uploads directory.', 'PATH_TRAVERSAL', 403);
    }
    fileStat = await stat(targetReal);
  } catch (err) {
    if (err && err.statusCode) throw err;
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      throw createUploadError('Upload not found.', 'UPLOAD_NOT_FOUND', 404);
    }
    throw err;
  }

  if (!fileStat.isFile()) {
    throw createUploadError('Upload not found.', 'UPLOAD_NOT_FOUND', 404);
  }

  const buffer = await readFile(targetReal);

  let meta = null;
  try {
    const metaPath = getMetaPath(uploadsReal, safeId);
    const metaReal = await realpath(metaPath);
    if (isStrictlyInsideRoot(uploadsReal, metaReal)) {
      meta = JSON.parse(await readFile(metaReal, 'utf8'));
    }
  } catch {
    meta = null;
  }

  const name = typeof meta?.name === 'string' && meta.name.trim() ? meta.name.trim() : safeId;
  const mimeType = inferMimeType(buffer, name, typeof meta?.mimeType === 'string' ? meta.mimeType : '');

  return {
    buffer,
    mimeType,
    name,
    size: buffer.length,
  };
}

/**
 * Hydrate message attachments right before sending to the LLM.
 * Caps to `MAX_ATTACHMENTS_PER_MESSAGE` and loads missing `dataUrl` / `textContent` from disk.
 *
 * @param {string} workspaceRoot
 * @param {Array<Record<string, any>>} [attachments]
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function hydrateAttachmentsForLlm(workspaceRoot, attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return [];
  }

  const capped = attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
  const hydrated = [];

  for (const raw of capped) {
    if (!raw || typeof raw !== 'object') continue;

    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : undefined;
    const rawMime = normalizeMimeType(raw.mimeType);
    const kind = raw.kind === 'image' || isRasterImageMime(rawMime) ? 'image' : 'file';
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : (id || 'attachment');
    const url = typeof raw.url === 'string' && raw.url.trim()
      ? raw.url.trim()
      : (id ? `/api/uploads/${id}` : undefined);

    /** @type {Record<string, any>} */
    const item = {
      ...(id ? { id } : {}),
      name,
      mimeType: rawMime || (kind === 'image' ? 'image/png' : 'application/octet-stream'),
      kind,
      ...(typeof raw.size === 'number' && Number.isFinite(raw.size) ? { size: raw.size } : {}),
      ...(url ? { url } : {}),
    };

    if (typeof raw.dataUrl === 'string' && raw.dataUrl.trim()) {
      item.dataUrl = raw.dataUrl.trim();
    }
    if (typeof raw.textContent === 'string') {
      item.textContent = raw.textContent;
      if (typeof raw.truncated === 'boolean') {
        item.truncated = raw.truncated;
      }
    }

    if (kind === 'image' && !item.dataUrl && id) {
      try {
        const uploaded = await readUpload(workspaceRoot, id);
        const mediaMime = normalizeMimeType(uploaded.mimeType) || item.mimeType;
        item.mimeType = mediaMime;
        if (item.size === undefined) item.size = uploaded.size;
        item.dataUrl = `data:${mediaMime};base64,${uploaded.buffer.toString('base64')}`;
      } catch {
        item.note = `Image attachment unavailable (${id})`;
      }
    } else if (kind === 'file' && item.textContent === undefined && id && isTextLikeFile(name, item.mimeType)) {
      try {
        const uploaded = await readUpload(workspaceRoot, id);
        if (item.size === undefined) item.size = uploaded.size;
        const extracted = extractTextContent(uploaded.buffer, name, uploaded.mimeType);
        if (extracted) {
          item.textContent = extracted.textContent;
          item.truncated = extracted.truncated;
        }
      } catch {
        item.note = `File attachment unavailable (${id})`;
      }
    }

    hydrated.push(item);
  }

  return hydrated;
}

/**
 * Strip heavy inline `dataUrl` payloads when an attachment has a persisted `id` + `url`,
 * and cap stored `textContent` at 64 KB so session storage stays fast.
 *
 * @param {Array<Record<string, any>>} [attachments]
 * @returns {Array<Record<string, any>>}
 */
export function stripInlineDataForStorage(attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return [];
  }

  const cleaned = [];
  for (const raw of attachments) {
    if (!raw || typeof raw !== 'object') continue;

    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : undefined;
    const url = typeof raw.url === 'string' && raw.url.trim() ? raw.url.trim() : undefined;
    const hasPersistedRef = Boolean(id && url);

    /** @type {Record<string, any>} */
    const item = {};
    if (id) item.id = id;
    if (typeof raw.name === 'string' && raw.name.trim()) item.name = raw.name.trim();
    if (typeof raw.mimeType === 'string' && raw.mimeType.trim()) item.mimeType = raw.mimeType.trim();
    if (raw.kind === 'image' || raw.kind === 'file') item.kind = raw.kind;
    if (typeof raw.size === 'number' && Number.isFinite(raw.size)) item.size = raw.size;
    if (url) item.url = url;

    if (!hasPersistedRef && typeof raw.dataUrl === 'string' && raw.dataUrl.trim()) {
      item.dataUrl = raw.dataUrl.trim();
    }

    if (typeof raw.textContent === 'string') {
      const capped = capUtf8String(raw.textContent, MAX_STORAGE_TEXT_BYTES);
      item.textContent = capped.text;
      if (capped.truncated || raw.truncated === true) {
        item.truncated = true;
      } else if (typeof raw.truncated === 'boolean') {
        item.truncated = raw.truncated;
      }
    } else if (typeof raw.truncated === 'boolean') {
      item.truncated = raw.truncated;
    }

    cleaned.push(item);
  }

  return cleaned;
}
