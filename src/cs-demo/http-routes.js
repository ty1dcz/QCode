/**
 * Isolated HTTP route handler module for CS2 Demo Studio (`/api/cs-demo/*`).
 *
 * Security invariants:
 * - Zero arbitrary file reads outside `<workspaceRoot>/demos/`, discovered Steam
 *   `replays/` directories, `<workspaceRoot>/renders/`, and `<workspaceRoot>/bgm/`.
 * - Uses `fs.realpathSync` containment checks on demos, media files, BGM files,
 *   and companion thumbnails/storyboards to block symlink/junction escapes.
 * - Rejects raw, percent-encoded, and double-encoded path traversal patterns
 *   before URL normalization collapses segments.
 * - Streams media with strict HTTP `206 Partial Content` Range handling (`416`
 *   on invalid or unsatisfiable ranges) and `X-Content-Type-Options: nosniff`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_BGM_EXTENSIONS,
  detectCsDemoEnv,
  getExtraDemoDirs,
  listAvailableDemos,
  listDemoArchives,
  enrichAndSearchDemos,
  upsertDemoMeta,
  listAvailableBgms,
  listBgmComposeStyles,
  composeOriginalBgm,
  saveComposedBgm,
  analyzeStoryboardForBgm,
  applyBgmToRenderedVideo,
  parseDemoSummary,
  detectHighlights,
  buildStoryboard,
  createRenderJobManager,
  probeVideo,
  renderHighlightReel,
  resolveRadarImage,
  buildCoachReport,
  buildInteractiveReplayData,
  buildSeasonMontagePlan,
  convertVideoToVerticalShorts,
  pickBestEncoder,
  buildFfmpegEncoderArgs,
} from './index.js';

const ROUTE_PREFIX = '/api/cs-demo';
const MEDIA_URL_PREFIX = `${ROUTE_PREFIX}/media/`;
const BGM_FILE_URL_PREFIX = `${ROUTE_PREFIX}/bgm/file/`;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MB
const MAX_BGM_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB decoded audio
const MAX_BGM_UPLOAD_BODY_BYTES = 22 * 1024 * 1024; // ~22 MB base64 JSON envelope
const MAX_DEMO_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GB streamed CS2 .dem upload
const DEMO_MAGIC_HEADERS = Object.freeze([
  Buffer.from('PBDEMS2\0', 'ascii'),
  Buffer.from('HL2DEMO\0', 'ascii'),
]);
const SUMMARY_CACHE_MAX_ENTRIES = 8;
const SUMMARY_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min
const MAX_STORYBOARD_JSON_BYTES = 2 * 1024 * 1024; // 2 MB

const ALLOWED_MEDIA_MIME = Object.freeze({
  '.mp4': 'video/mp4',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
});

const ALLOWED_BGM_MIME = Object.freeze({
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
});

const ALLOWED_BGM_STYLES = new Set(['epic', 'phonk', 'trap', 'synthwave', 'cinematic', 'rock', 'auto']);
const ALLOWED_BGM_SCALES = new Set(['minor', 'major', 'phrygian', 'dorian', 'harmonic_minor', 'pentatonic_minor']);
const ALLOWED_ENERGY_CURVES = new Set(['build', 'flat', 'wave', 'climax']);

const ALLOWED_ENGINES = new Set(['radar', 'hlae', 'auto']);

class RouteHttpError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {Record<string, string>} [headers]
   */
  constructor(status, message, headers = {}) {
    super(message);
    this.name = 'RouteHttpError';
    this.status = status;
    this.headers = headers;
  }
}

/**
 * Fallback JSON response writer when caller omits `sendJson`.
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {any} data
 * @param {Record<string, string>} [extraHeaders]
 */
function defaultSendJson(res, status, data, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

/**
 * Fallback JSON body parser when caller omits `readJsonBody`.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<Record<string, any>>}
 */
async function defaultReadJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  let totalBytes = 0;
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new RouteHttpError(413, 'Request body too large');
    }
    chunks.push(buf);
  }
  if (totalBytes === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RouteHttpError(400, 'Invalid JSON body');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RouteHttpError(400, 'JSON body must be an object');
  }
  return parsed;
}

/**
 * Extract the raw pathname from `req.url` before `new URL()` collapses `..` segments.
 * @param {import('node:http').IncomingMessage} req
 * @returns {string}
 */
function extractRawPathname(req) {
  const rawUrl = String(req.url || '');
  const stripped = rawUrl.replace(/^https?:\/\/[^/?#]+/i, '');
  const qIdx = stripped.search(/[?#]/);
  return qIdx >= 0 ? stripped.slice(0, qIdx) : stripped;
}

/**
 * Verify `targetPath` is strictly inside `baseDir` (case-insensitive on Windows).
 * @param {string} baseDir
 * @param {string} targetPath
 * @returns {boolean}
 */
function isPathInside(baseDir, targetPath) {
  const normalizedBase = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;
  if (process.platform === 'win32') {
    return targetPath.toLowerCase().startsWith(normalizedBase.toLowerCase());
  }
  return targetPath.startsWith(normalizedBase);
}

/**
 * Compare two resolved directory paths for equality (case-insensitive on Windows).
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function isSameDir(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Return true if `str` contains ASCII control characters (incl. null bytes).
 * @param {string} str
 * @returns {boolean}
 */
function hasControlChars(str) {
  return /[\x00-\x1f\x7f]/.test(str);
}

/**
 * Detect traversal or separator characters in a single filename segment across up to 3 decode passes.
 * @param {string} rawSegment
 * @returns {{ invalid: boolean, forbidden: boolean, decoded: string }}
 */
function inspectMediaFileSegment(rawSegment) {
  if (!rawSegment) {
    return { invalid: true, forbidden: true, decoded: '' };
  }
  if (
    rawSegment.includes('\0')
    || rawSegment.includes('/')
    || rawSegment.includes('\\')
    || /%00|%2f|%5c/i.test(rawSegment)
  ) {
    return { invalid: true, forbidden: true, decoded: '' };
  }

  let candidate = rawSegment;
  for (let pass = 0; pass < 3; pass += 1) {
    if (
      hasControlChars(candidate)
      || candidate.includes('/')
      || candidate.includes('\\')
      || candidate === '.'
      || candidate === '..'
      || candidate.includes('..')
      || /^[a-zA-Z]:/.test(candidate)
    ) {
      return { invalid: true, forbidden: true, decoded: '' };
    }
    let next;
    try {
      next = decodeURIComponent(candidate);
    } catch {
      return { invalid: true, forbidden: false, decoded: '' };
    }
    if (next === candidate) break;
    candidate = next;
  }

  if (
    !candidate
    || candidate.length > 255
    || hasControlChars(candidate)
    || candidate.includes('/')
    || candidate.includes('\\')
    || candidate.includes('..')
    || /^[a-zA-Z]:/.test(candidate)
    || path.basename(candidate) !== candidate
  ) {
    return { invalid: true, forbidden: true, decoded: '' };
  }

  let decodedOnce;
  try {
    decodedOnce = decodeURIComponent(rawSegment);
  } catch {
    return { invalid: true, forbidden: false, decoded: '' };
  }
  if (
    !decodedOnce
    || decodedOnce.length > 255
    || hasControlChars(decodedOnce)
    || decodedOnce.includes('/')
    || decodedOnce.includes('\\')
    || decodedOnce.includes('..')
    || /^[a-zA-Z]:/.test(decodedOnce)
    || path.basename(decodedOnce) !== decodedOnce
  ) {
    return { invalid: true, forbidden: true, decoded: '' };
  }

  return { invalid: false, forbidden: false, decoded: decodedOnce };
}

/**
 * Safely decode a single URL segment such as `:id`.
 * @param {string} raw
 * @returns {string}
 */
function safeDecodeId(raw) {
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new RouteHttpError(400, 'Malformed URL encoding in path parameter');
  }
  if (!decoded || hasControlChars(decoded) || decoded.includes('/') || decoded.includes('\\')) {
    throw new RouteHttpError(400, 'Invalid path parameter');
  }
  return decoded;
}

/**
 * Deduplicate directory paths while preserving order.
 * @param {Array<string | null | undefined>} dirs
 * @returns {string[]}
 */
function uniqueDirs(dirs) {
  const seen = new Set();
  const out = [];
  for (const dir of dirs) {
    if (!dir || typeof dir !== 'string') continue;
    const resolved = path.resolve(dir);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

/**
 * Check a raw `/api/cs-demo/*` pathname for control chars, backslashes, or
 * dot-dot segments across up to 3 percent-decoding passes (catches mixed encodings
 * like `%2e.`, `.%2e`, and `%252e%252e`).
 * @param {string} rawPathname
 * @returns {{ invalid: boolean, forbidden: boolean }}
 */
function inspectRawRoutePath(rawPathname) {
  if (rawPathname.includes('\0') || rawPathname.includes('\\') || /%00|%5c/i.test(rawPathname)) {
    return { invalid: true, forbidden: true };
  }
  let candidate = rawPathname;
  for (let pass = 0; pass < 3; pass += 1) {
    if (hasControlChars(candidate) || candidate.includes('\\')) {
      return { invalid: true, forbidden: true };
    }
    if (candidate.split('/').some((seg) => seg === '..')) {
      return { invalid: true, forbidden: true };
    }
    let next;
    try {
      next = decodeURIComponent(candidate);
    } catch {
      return { invalid: true, forbidden: false };
    }
    if (next === candidate) break;
    candidate = next;
  }
  if (hasControlChars(candidate) || candidate.includes('\\') || candidate.split('/').some((seg) => seg === '..')) {
    return { invalid: true, forbidden: true };
  }
  return { invalid: false, forbidden: false };
}

/**
 * Collect allowed demo root directories: `<workspaceRoot>/demos/` plus discovered Steam `replays/`.
 * Uses the already-scanned `discovered` list to avoid redundant synchronous `discoverCs2()`/`reg.exe` calls.
 * @param {string} workspaceRoot
 * @param {Array<{ source?: string, path?: string }>} discovered
 * @returns {string[]}
 */
function getAllowedDemoRoots(workspaceRoot, discovered) {
  const demosDir = path.join(path.resolve(workspaceRoot), 'demos');
  const externalRoots = discovered
    .filter((entry) => (entry.source === 'steam' || entry.source === 'external') && entry.path)
    .map((entry) => path.dirname(entry.path));
  const extraDirs = getExtraDemoDirs({ workspaceRoot }).allExtraDirs;
  return uniqueDirs([demosDir, ...externalRoots, ...extraDirs]);
}

/**
 * Validate and resolve a requested `demoPath` strictly inside `<workspaceRoot>/demos/`
 * or discovered Steam `replays/` directories.
 *
 * Throws `400` on missing/malformed input, `403` on unauthorized location, traversal,
 * disallowed extension, or symlink escape, and `404` if a safe `.dem` inside an allowed
 * root does not exist.
 *
 * @param {unknown} rawDemoPath
 * @param {string} workspaceRoot
 * @returns {{ path: string, stat: fs.Stats }}
 */
function resolveAllowedDemoPath(rawDemoPath, workspaceRoot) {
  if (typeof rawDemoPath !== 'string' || !rawDemoPath.trim()) {
    throw new RouteHttpError(400, 'demoPath is required');
  }
  const trimmed = rawDemoPath.trim();
  if (hasControlChars(trimmed)) {
    throw new RouteHttpError(403, 'Forbidden demoPath');
  }

  // Scan available demos once per request (reused for both allowed Steam roots and short-ID lookup).
  const discovered = listAvailableDemos({ workspaceRoot, includeSteamReplays: true });
  const allowedRoots = getAllowedDemoRoots(workspaceRoot, discovered);
  const demosDir = allowedRoots[0];

  // Support selecting a discovered demo by its stable short ID.
  let candidatePath = null;
  if (!trimmed.includes('/') && !trimmed.includes('\\') && !/\.dem$/i.test(trimmed)) {
    const byId = discovered.find((entry) => entry.id === trimmed);
    if (byId?.path) {
      candidatePath = path.resolve(byId.path);
    } else {
      throw new RouteHttpError(403, 'Only .dem files inside demos/ or Steam replays/ are allowed');
    }
  } else if (path.isAbsolute(trimmed)) {
    candidatePath = path.resolve(trimmed);
  } else {
    candidatePath = path.resolve(demosDir, trimmed);
  }

  if (!/\.dem$/i.test(candidatePath)) {
    throw new RouteHttpError(403, 'Only .dem files are allowed');
  }

  const matchedRoot = allowedRoots.find((rootDir) => isPathInside(rootDir, candidatePath));
  if (!matchedRoot) {
    throw new RouteHttpError(403, 'demoPath is outside allowed demos/ and Steam replays/ directories');
  }

  let lstat;
  try {
    lstat = fs.lstatSync(candidatePath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new RouteHttpError(404, `Demo file not found: ${path.basename(candidatePath)}`);
    }
    throw new RouteHttpError(403, 'Cannot access demo file');
  }

  let realRoot;
  let realCandidate;
  let realStat;
  try {
    realRoot = fs.realpathSync(matchedRoot);
    realCandidate = fs.realpathSync(candidatePath);
    realStat = fs.statSync(realCandidate);
  } catch (err) {
    if (lstat.isSymbolicLink()) {
      throw new RouteHttpError(403, 'Forbidden symbolic link demoPath');
    }
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new RouteHttpError(404, `Demo file not found: ${path.basename(candidatePath)}`);
    }
    throw new RouteHttpError(403, 'Cannot resolve demo file');
  }

  if (!isPathInside(realRoot, realCandidate) || !/\.dem$/i.test(realCandidate)) {
    throw new RouteHttpError(403, 'demoPath escapes allowed directory');
  }
  if (!realStat.isFile()) {
    throw new RouteHttpError(400, 'demoPath must point to a regular file');
  }

  return { path: realCandidate, stat: realStat };
}

/**
 * Alias returning `{ realPath, path, stat }` for strict demo path validation.
 * @param {unknown} rawDemoPath
 * @param {string} workspaceRoot
 * @returns {{ realPath: string, path: string, stat: fs.Stats }}
 */
function resolveSafeDemoFile(rawDemoPath, workspaceRoot) {
  const resolved = resolveAllowedDemoPath(rawDemoPath, workspaceRoot);
  return { realPath: resolved.path, path: resolved.path, stat: resolved.stat };
}

/**
 * Resolve a safe flat file inside `<workspaceRoot>/renders/` for media streaming.
 * Throws `403` on disallowed extension or symlink escape, `404` when missing.
 *
 * @param {string} workspaceRoot
 * @param {string} fileName
 * @returns {{ path: string, size: number, mtimeMs: number, contentType: string }}
 */
function resolveAllowedRenderMedia(workspaceRoot, fileName) {
  const ext = path.extname(fileName).toLowerCase();
  const contentType = ALLOWED_MEDIA_MIME[ext];
  if (!contentType) {
    throw new RouteHttpError(403, 'Unsupported media file type');
  }

  const rendersDir = path.resolve(workspaceRoot, 'renders');
  const candidate = path.resolve(rendersDir, fileName);
  if (!isPathInside(rendersDir, candidate)) {
    throw new RouteHttpError(403, 'Forbidden media path');
  }

  let lstat;
  try {
    lstat = fs.lstatSync(candidate);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new RouteHttpError(404, 'Media file not found');
    }
    throw new RouteHttpError(403, 'Cannot access media file');
  }

  let realRenders;
  let realCandidate;
  let realStat;
  try {
    realRenders = fs.realpathSync(rendersDir);
    realCandidate = fs.realpathSync(candidate);
    realStat = fs.statSync(realCandidate);
  } catch (err) {
    if (lstat.isSymbolicLink()) {
      throw new RouteHttpError(403, 'Forbidden symbolic link media path');
    }
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new RouteHttpError(404, 'Media file not found');
    }
    throw new RouteHttpError(403, 'Cannot resolve media file');
  }

  if (!isPathInside(realRenders, realCandidate) || !isSameDir(path.dirname(realCandidate), realRenders)) {
    throw new RouteHttpError(403, 'Media path escapes renders directory');
  }
  if (!ALLOWED_MEDIA_MIME[path.extname(realCandidate).toLowerCase()]) {
    throw new RouteHttpError(403, 'Unsupported media file type');
  }
  if (!realStat.isFile()) {
    throw new RouteHttpError(404, 'Media file not found');
  }

  return {
    path: realCandidate,
    size: realStat.size,
    mtimeMs: realStat.mtimeMs,
    contentType,
  };
}

/**
 * Resolve a safe flat `.mp4` file inside `<workspaceRoot>/renders/`.
 * Verifies both `realRenders` inside `realRoot` and `realCandidate` inside `realRenders`.
 *
 * @param {string} workspaceRoot
 * @param {unknown} rawVideoName
 * @param {string} [fieldName='videoName']
 * @returns {{ path: string, name: string, size: number, realRendersDir: string }}
 */
function resolveAllowedRenderMp4(workspaceRoot, rawVideoName, fieldName = 'videoName') {
  if (typeof rawVideoName !== 'string' || !rawVideoName.trim()) {
    throw new RouteHttpError(400, `${fieldName} is required`);
  }
  const trimmed = rawVideoName.trim();
  const check = inspectMediaFileSegment(trimmed);
  if (check.invalid) {
    throw new RouteHttpError(
      check.forbidden ? 403 : 400,
      check.forbidden ? `Forbidden ${fieldName}` : `Malformed ${fieldName}`,
    );
  }
  const fileName = check.decoded;
  if (path.extname(fileName).toLowerCase() !== '.mp4') {
    throw new RouteHttpError(403, `${fieldName} must be an .mp4 file inside renders/`);
  }

  const rendersDir = path.resolve(workspaceRoot, 'renders');
  const candidate = path.resolve(rendersDir, fileName);
  if (!isPathInside(rendersDir, candidate)) {
    throw new RouteHttpError(403, `Forbidden ${fieldName}`);
  }

  let realRoot;
  let realRenders;
  try {
    realRoot = fs.realpathSync(workspaceRoot);
    realRenders = fs.realpathSync(rendersDir);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new RouteHttpError(404, `Rendered video not found: ${fileName}`);
    }
    throw new RouteHttpError(403, 'Cannot access renders directory');
  }
  if (!isPathInside(realRoot, realRenders)) {
    throw new RouteHttpError(403, 'Forbidden renders directory');
  }

  let lstat;
  try {
    lstat = fs.lstatSync(candidate);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new RouteHttpError(404, `Rendered video not found: ${fileName}`);
    }
    throw new RouteHttpError(403, 'Cannot access rendered video');
  }

  let realCandidate;
  let realStat;
  try {
    realCandidate = fs.realpathSync(candidate);
    realStat = fs.statSync(realCandidate);
  } catch (err) {
    if (lstat.isSymbolicLink()) {
      throw new RouteHttpError(403, `Forbidden symbolic link ${fieldName}`);
    }
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new RouteHttpError(404, `Rendered video not found: ${fileName}`);
    }
    throw new RouteHttpError(403, 'Cannot resolve rendered video');
  }

  if (!isPathInside(realRenders, realCandidate) || !isSameDir(path.dirname(realCandidate), realRenders)) {
    throw new RouteHttpError(403, `${fieldName} escapes renders directory`);
  }
  if (path.extname(realCandidate).toLowerCase() !== '.mp4') {
    throw new RouteHttpError(403, `${fieldName} must resolve to an .mp4 file`);
  }
  if (!realStat.isFile()) {
    throw new RouteHttpError(404, `Rendered video not found: ${fileName}`);
  }

  return {
    path: realCandidate,
    name: path.basename(realCandidate),
    size: realStat.size,
    realRendersDir: realRenders,
  };
}

/**
 * Resolve a safe flat audio file inside `<workspaceRoot>/bgm/` for media streaming.
 * Verifies both `realBgmDir` inside `realRoot` and `realCandidate` inside `realBgmDir`.
 *
 * @param {string} workspaceRoot
 * @param {string} fileName
 * @returns {{ path: string, size: number, mtimeMs: number, contentType: string }}
 */
function resolveAllowedBgmFile(workspaceRoot, fileName) {
  const ext = path.extname(fileName).toLowerCase();
  const requestedMime = ALLOWED_BGM_MIME[ext];
  if (!ALLOWED_BGM_EXTENSIONS.has(ext) || !requestedMime) {
    throw new RouteHttpError(403, 'Unsupported audio file type');
  }

  const bgmDir = path.resolve(workspaceRoot, 'bgm');
  const candidate = path.resolve(bgmDir, fileName);
  if (!isPathInside(bgmDir, candidate)) {
    throw new RouteHttpError(403, 'Forbidden BGM path');
  }

  let realRoot;
  let realBgmDir;
  try {
    realRoot = fs.realpathSync(workspaceRoot);
    realBgmDir = fs.realpathSync(bgmDir);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new RouteHttpError(404, 'BGM file not found');
    }
    throw new RouteHttpError(403, 'Cannot access BGM directory');
  }
  if (!isPathInside(realRoot, realBgmDir)) {
    throw new RouteHttpError(403, 'Forbidden BGM directory');
  }

  let lstat;
  try {
    lstat = fs.lstatSync(candidate);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new RouteHttpError(404, 'BGM file not found');
    }
    throw new RouteHttpError(403, 'Cannot access BGM file');
  }

  let realCandidate;
  let realStat;
  try {
    realCandidate = fs.realpathSync(candidate);
    realStat = fs.statSync(realCandidate);
  } catch (err) {
    if (lstat.isSymbolicLink()) {
      throw new RouteHttpError(403, 'Forbidden symbolic link BGM path');
    }
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw new RouteHttpError(404, 'BGM file not found');
    }
    throw new RouteHttpError(403, 'Cannot resolve BGM file');
  }

  if (!isPathInside(realBgmDir, realCandidate) || !isSameDir(path.dirname(realCandidate), realBgmDir)) {
    throw new RouteHttpError(403, 'BGM path escapes bgm directory');
  }
  const realExt = path.extname(realCandidate).toLowerCase();
  const contentType = ALLOWED_BGM_MIME[realExt];
  if (!ALLOWED_BGM_EXTENSIONS.has(realExt) || !contentType) {
    throw new RouteHttpError(403, 'Unsupported audio file type');
  }
  if (!realStat.isFile()) {
    throw new RouteHttpError(404, 'BGM file not found');
  }

  return {
    path: realCandidate,
    size: realStat.size,
    mtimeMs: realStat.mtimeMs,
    contentType,
  };
}

/**
 * Validate an optional BGM fileName strictly (no path traversal or separators).
 * @param {unknown} rawName
 * @returns {string | undefined}
 */
function parseSafeBgmFileName(rawName) {
  if (rawName === undefined || rawName === null || rawName === '') return undefined;
  if (typeof rawName !== 'string') {
    throw new RouteHttpError(400, 'fileName must be a string');
  }
  const trimmed = rawName.trim();
  if (!trimmed) return undefined;
  if (
    hasControlChars(trimmed)
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes('..')
    || /^[a-zA-Z]:/.test(trimmed)
    || path.basename(trimmed) !== trimmed
  ) {
    throw new RouteHttpError(403, 'Invalid fileName (path traversal not allowed)');
  }
  if (trimmed.length > 180) {
    throw new RouteHttpError(400, 'fileName is too long');
  }
  return trimmed;
}

/**
 * Validate an optional `outputName` parameter strictly before queueing a render job.
 * @param {unknown} rawName
 * @returns {string | undefined}
 */
function parseSafeOutputName(rawName) {
  if (rawName === undefined || rawName === null || rawName === '') return undefined;
  if (typeof rawName !== 'string') {
    throw new RouteHttpError(400, 'outputName must be a string');
  }
  const trimmed = rawName.trim();
  if (!trimmed) return undefined;
  if (
    hasControlChars(trimmed)
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes('..')
    || /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new RouteHttpError(403, 'Invalid outputName (path traversal not allowed)');
  }
  if (trimmed.length > 180) {
    throw new RouteHttpError(400, 'outputName is too long');
  }
  return trimmed;
}

/**
 * Validate an optional numeric field.
 * @param {unknown} value
 * @param {{ name: string, min: number, max: number, integer?: boolean }} spec
 * @returns {number | undefined}
 */
function parseOptionalNumber(value, { name, min, max, integer = false }) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean' || Array.isArray(value)) {
    throw new RouteHttpError(400, `${name} must be a finite number`);
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new RouteHttpError(400, `${name} must be a finite number`);
  }
  if (num < min || num > max) {
    throw new RouteHttpError(400, `${name} must be between ${min} and ${max}`);
  }
  return integer ? Math.round(num) : num;
}

/**
 * Validate an optional string parameter.
 * @param {unknown} value
 * @param {string} name
 * @param {number} [maxLen=200]
 * @returns {string | undefined}
 */
function parseOptionalString(value, name, maxLen = 200) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new RouteHttpError(400, `${name} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (hasControlChars(trimmed) || trimmed.length > maxLen) {
    throw new RouteHttpError(400, `${name} is invalid`);
  }
  return trimmed;
}

/**
 * Validate an optional array of non-empty strings.
 * @param {unknown} value
 * @param {string} name
 * @returns {string[] | undefined}
 */
function parseOptionalStringArray(value, name) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new RouteHttpError(400, `${name} must be an array of strings`);
  }
  if (value.length > 64) {
    throw new RouteHttpError(400, `${name} has too many entries`);
  }
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new RouteHttpError(400, `${name} entries must be strings`);
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (hasControlChars(trimmed) || trimmed.length > 120) {
      throw new RouteHttpError(400, `${name} contains an invalid entry`);
    }
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Validate an optional array of finite numbers.
 * @param {unknown} value
 * @param {string} name
 * @param {{ min?: number, max?: number, maxLen?: number }} [spec]
 * @returns {number[] | undefined}
 */
function parseOptionalNumberArray(value, name, { min = -Infinity, max = Infinity, maxLen = 500 } = {}) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new RouteHttpError(400, `${name} must be an array of numbers`);
  }
  if (value.length > maxLen) {
    throw new RouteHttpError(400, `${name} has too many entries`);
  }
  const out = [];
  for (const item of value) {
    const num = Number(item);
    if (typeof item === 'boolean' || item === null || item === '' || !Number.isFinite(num)) {
      throw new RouteHttpError(400, `${name} entries must be finite numbers`);
    }
    if (num < min || num > max) {
      throw new RouteHttpError(400, `${name} entries must be between ${min} and ${max}`);
    }
    out.push(num);
  }
  return out;
}

/**
 * Validate an optional BGM compose style (`epic|phonk|trap|synthwave|cinematic|rock|auto`).
 * @param {unknown} value
 * @param {string} [name='bgmStyle']
 * @returns {string | undefined}
 */
function parseBgmStyle(value, name = 'bgmStyle') {
  const raw = parseOptionalString(value, name, 40);
  if (raw === undefined) return undefined;
  const normalized = raw.toLowerCase();
  if (!ALLOWED_BGM_STYLES.has(normalized)) {
    throw new RouteHttpError(400, `${name} must be one of ${[...ALLOWED_BGM_STYLES].join(', ')}`);
  }
  return normalized;
}

/**
 * Validate an optional BGM scale against the supported composer scales.
 * @param {unknown} value
 * @param {string} [name='bgmScale']
 * @returns {string | undefined}
 */
function parseBgmScale(value, name = 'bgmScale') {
  const raw = parseOptionalString(value, name, 32);
  if (raw === undefined) return undefined;
  const normalized = raw.toLowerCase().replace(/[\s-]+/g, '_');
  if (!ALLOWED_BGM_SCALES.has(normalized)) {
    throw new RouteHttpError(400, `${name} must be one of ${[...ALLOWED_BGM_SCALES].join(', ')}`);
  }
  return normalized;
}

/**
 * Validate an optional seed (string or finite number).
 * @param {unknown} value
 * @param {string} [name='seed']
 * @returns {string | number | undefined}
 */
function parseOptionalSeed(value, name = 'seed') {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RouteHttpError(400, `${name} must be a finite number or string`);
    }
    return value;
  }
  if (typeof value === 'string') {
    return parseOptionalString(value, name, 120);
  }
  throw new RouteHttpError(400, `${name} must be a string or number`);
}

/**
 * Validate an optional chord progression array.
 * @param {unknown} value
 * @returns {any[] | undefined}
 */
function parseOptionalChordProgression(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new RouteHttpError(400, 'chordProgression must be an array');
  }
  if (value.length > 64) {
    throw new RouteHttpError(400, 'chordProgression has too many entries');
  }
  for (const item of value) {
    if (typeof item === 'string') {
      if (hasControlChars(item) || item.length > 64) {
        throw new RouteHttpError(400, 'chordProgression contains an invalid string entry');
      }
      continue;
    }
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) {
        throw new RouteHttpError(400, 'chordProgression contains an invalid number entry');
      }
      continue;
    }
    throw new RouteHttpError(400, 'chordProgression entries must be strings or finite numbers');
  }
  return value;
}

/**
 * Validate an optional melody/bass note array.
 * @param {unknown} value
 * @param {string} name
 * @returns {any[] | undefined}
 */
function parseOptionalNoteArray(value, name) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new RouteHttpError(400, `${name} must be an array`);
  }
  if (value.length > 128) {
    throw new RouteHttpError(400, `${name} has too many entries`);
  }
  for (const item of value) {
    if (item === null) continue;
    if (typeof item === 'string') {
      if (hasControlChars(item) || item.length > 32) {
        throw new RouteHttpError(400, `${name} contains an invalid note string`);
      }
      continue;
    }
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) {
        throw new RouteHttpError(400, `${name} contains an invalid note number`);
      }
      continue;
    }
    throw new RouteHttpError(400, `${name} entries must be note strings, finite numbers, or null`);
  }
  return value;
}

/**
 * Validate an optional energy curve (`build|flat|wave|climax`).
 * @param {unknown} value
 * @returns {string | undefined}
 */
function parseOptionalEnergyCurve(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = parseOptionalString(value, 'energyCurve', 32);
  if (raw === undefined) return undefined;
  const normalized = raw.toLowerCase();
  if (!ALLOWED_ENERGY_CURVES.has(normalized)) {
    throw new RouteHttpError(400, `energyCurve must be one of ${[...ALLOWED_ENERGY_CURVES].join(', ')}`);
  }
  return normalized;
}

/**
 * Validate an optional engine string (`'radar' | 'hlae' | 'auto'`).
 * @param {unknown} value
 * @returns {'radar' | 'hlae' | 'auto'}
 */
function parseEngine(value) {
  if (value === undefined || value === null || value === '') return 'auto';
  if (typeof value !== 'string') {
    throw new RouteHttpError(400, 'engine must be a string');
  }
  const normalized = value.trim().toLowerCase();
  if (!ALLOWED_ENGINES.has(normalized)) {
    throw new RouteHttpError(400, 'engine must be one of "hlae", "radar", or "auto"');
  }
  return /** @type {'radar' | 'hlae' | 'auto'} */ (normalized);
}

/**
 * Parse a single HTTP `Range: bytes=...` header strictly.
 * Returns `{ type: 'full' }`, `{ type: 'partial', start, end }`, or `{ type: 'invalid' }`.
 *
 * @param {string | undefined} rangeHeader
 * @param {number} totalSize
 * @returns {{ type: 'full' } | { type: 'partial', start: number, end: number } | { type: 'invalid' }}
 */
function parseByteRange(rangeHeader, totalSize) {
  if (rangeHeader === undefined || rangeHeader === null || rangeHeader === '') {
    return { type: 'full' };
  }
  if (typeof rangeHeader !== 'string') {
    return { type: 'invalid' };
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return { type: 'invalid' };
  }
  const [, startRaw, endRaw] = match;
  if (startRaw === '' && endRaw === '') {
    return { type: 'invalid' };
  }
  if (totalSize <= 0) {
    return { type: 'invalid' };
  }

  // Suffix byte range: `bytes=-N`
  if (startRaw === '') {
    const suffixLength = Number(endRaw);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { type: 'invalid' };
    }
    const start = Math.max(0, totalSize - suffixLength);
    return { type: 'partial', start, end: totalSize - 1 };
  }

  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { type: 'invalid' };
  }

  // Open-ended byte range: `bytes=start-`
  if (endRaw === '') {
    return { type: 'partial', start, end: totalSize - 1 };
  }

  const requestedEnd = Number(endRaw);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return { type: 'invalid' };
  }

  return { type: 'partial', start, end: Math.min(requestedEnd, totalSize - 1) };
}

/**
 * Stream a verified media file with strict HTTP `206 Partial Content` Range support.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{ path: string, size: number, contentType: string }} media
 */
function streamMediaResponse(req, res, media) {
  const isHead = req.method === 'HEAD';
  const baseHeaders = {
    'Content-Type': media.contentType,
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-cache',
  };

  const range = parseByteRange(req.headers.range, media.size);
  if (range.type === 'invalid') {
    res.writeHead(416, {
      ...baseHeaders,
      'Content-Range': `bytes */${media.size}`,
      'Content-Length': '0',
    });
    res.end();
    return;
  }

  const isPartial = range.type === 'partial';
  const start = isPartial ? range.start : 0;
  const end = isPartial ? range.end : Math.max(0, media.size - 1);
  const length = media.size === 0 ? 0 : end - start + 1;

  const headers = {
    ...baseHeaders,
    'Content-Length': String(length),
    ...(isPartial ? { 'Content-Range': `bytes ${start}-${end}/${media.size}` } : {}),
  };

  res.writeHead(isPartial ? 206 : 200, headers);
  if (isHead || length === 0) {
    res.end();
    return;
  }

  const stream = fs.createReadStream(media.path, { start, end });
  const destroyStream = () => {
    if (!stream.destroyed) {
      stream.destroy();
    }
  };
  res.once('close', destroyStream);
  stream.once('error', () => {
    res.off('close', destroyStream);
    if (!res.headersSent) {
      res.writeHead(500, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify({ error: 'Failed to read media file' }));
      return;
    }
    res.destroy();
  });
  stream.pipe(res);
}

/**
 * Safely read and parse a companion storyboard JSON file inside `renders/`.
 * @param {string} realRendersDir
 * @param {string} candidateName
 * @returns {{ name: string, data: object } | null}
 */
function readCompanionStoryboard(realRendersDir, candidateName) {
  const candidatePath = path.resolve(realRendersDir, candidateName);
  if (!isPathInside(realRendersDir, candidatePath)) return null;
  try {
    const realCandidate = fs.realpathSync(candidatePath);
    if (
      !isPathInside(realRendersDir, realCandidate)
      || !isSameDir(path.dirname(realCandidate), realRendersDir)
    ) {
      return null;
    }
    const stat = fs.statSync(realCandidate);
    if (!stat.isFile() || stat.size > MAX_STORYBOARD_JSON_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(realCandidate, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return { name: path.basename(realCandidate), data: parsed };
  } catch {
    return null;
  }
}

/**
 * Scan `<workspaceRoot>/renders/` top-level for `.mp4` outputs and companion thumbnails/storyboards.
 * @param {string} workspaceRoot
 */
function listRenderedOutputs(workspaceRoot) {
  const rendersDir = path.resolve(workspaceRoot, 'renders');
  let realRendersDir;
  let entries;
  try {
    realRendersDir = fs.realpathSync(rendersDir);
    entries = fs.readdirSync(realRendersDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const fileLookup = new Map();
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    fileLookup.set(entry.name.toLowerCase(), entry.name);
  }

  const outputs = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || !/\.mp4$/i.test(entry.name)) continue;
    const candidatePath = path.resolve(realRendersDir, entry.name);
    if (!isPathInside(realRendersDir, candidatePath)) continue;

    let stat;
    try {
      const realCandidate = fs.realpathSync(candidatePath);
      if (
        !isPathInside(realRendersDir, realCandidate)
        || !isSameDir(path.dirname(realCandidate), realRendersDir)
      ) {
        continue;
      }
      stat = fs.statSync(realCandidate);
      if (!stat.isFile()) continue;
    } catch {
      continue;
    }

    const stem = entry.name.replace(/\.mp4$/i, '');
    const thumbCandidates = [`${stem}.jpg`, `${entry.name}.jpg`, `${stem}.jpeg`];
    let thumbnailName = null;
    for (const candidate of thumbCandidates) {
      const found = fileLookup.get(candidate.toLowerCase());
      if (!found) continue;
      try {
        const thumbReal = fs.realpathSync(path.resolve(realRendersDir, found));
        if (
          isPathInside(realRendersDir, thumbReal)
          && isSameDir(path.dirname(thumbReal), realRendersDir)
          && fs.statSync(thumbReal).isFile()
        ) {
          thumbnailName = path.basename(thumbReal);
          break;
        }
      } catch {
        // Ignore broken companion thumbnail.
      }
    }

    const sbCandidates = [`${entry.name}.storyboard.json`, `${stem}.storyboard.json`];
    let storyboardInfo = null;
    for (const candidate of sbCandidates) {
      const found = fileLookup.get(candidate.toLowerCase());
      if (!found) continue;
      storyboardInfo = readCompanionStoryboard(realRendersDir, found);
      if (storyboardInfo) break;
    }

    outputs.push({
      name: entry.name,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      url: `${MEDIA_URL_PREFIX}${encodeURIComponent(entry.name)}`,
      ...(thumbnailName ? { thumbnailUrl: `${MEDIA_URL_PREFIX}${encodeURIComponent(thumbnailName)}` } : {}),
      ...(storyboardInfo
        ? {
            storyboardUrl: `${MEDIA_URL_PREFIX}${encodeURIComponent(storyboardInfo.name)}`,
            storyboard: storyboardInfo.data,
          }
        : {}),
    });
  }

  outputs.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.name.localeCompare(b.name));
  return outputs;
}

/**
 * Create an isolated CS2 Demo Studio HTTP router.
 *
 * @param {{
 *   workspaceRoot?: string,
 *   jobManager?: ReturnType<typeof createRenderJobManager>,
 * }} [options]
 * @returns {{
 *   handleRequest: (
 *     req: import('node:http').IncomingMessage,
 *     res: import('node:http').ServerResponse,
 *     url: URL,
 *     helpers?: {
 *       readJsonBody?: (req: import('node:http').IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>,
 *       sendJson?: (res: import('node:http').ServerResponse, status: number, data: any) => void,
 *     },
 *   ) => Promise<boolean>,
 *   jobManager: ReturnType<typeof createRenderJobManager>,
 *   close: () => void,
 * }}
 */
export function createCsDemoRouter({ workspaceRoot = process.cwd(), jobManager: providedJobManager, jobStore = null } = {}) {
  const root = path.resolve(workspaceRoot);
  const jobManager = providedJobManager || createRenderJobManager({ workspaceRoot: root, jobStore });

  /** @type {Map<string, { expiresAt: number, data: any }>} */
  const summaryCache = new Map();

  /**
   * Read a demo summary through a bounded `(realPath, mtimeMs, size)` cache.
   * @param {string} realPath
   * @param {fs.Stats} stat
   * @param {boolean} [forceRefresh=false]
   * @returns {{ data: any, cached: boolean }}
   */
  function getCachedSummary(realPath, stat, forceRefresh = false) {
    const normalizedPath = process.platform === 'win32' ? realPath.toLowerCase() : realPath;
    const key = `${normalizedPath}\0${stat.mtimeMs}\0${stat.size}`;
    const now = Date.now();

    if (!forceRefresh) {
      const hit = summaryCache.get(key);
      if (hit && hit.expiresAt > now) {
        // Refresh LRU order.
        summaryCache.delete(key);
        summaryCache.set(key, hit);
        return { data: hit.data, cached: true };
      }
      if (hit) summaryCache.delete(key);
    }

    const parsed = parseDemoSummary(realPath);
    if (summaryCache.size >= SUMMARY_CACHE_MAX_ENTRIES) {
      const oldestKey = summaryCache.keys().next().value;
      if (oldestKey !== undefined) summaryCache.delete(oldestKey);
    }
    summaryCache.set(key, { expiresAt: now + SUMMARY_CACHE_TTL_MS, data: parsed });
    return { data: parsed, cached: false };
  }

  /**
   * Return parsed demo summary via the bounded `(realPath, mtimeMs, size)` cache.
   * @param {string} realPath
   * @returns {any}
   */
  function getCachedOrParseSummary(realPath) {
    const stat = fs.statSync(realPath);
    return getCachedSummary(realPath, stat, false).data;
  }

  /**
   * Parse common highlight selection options from a JSON body.
   * @param {Record<string, any>} body
   */
  function parseHighlightBodyOptions(body) {
    const mode = body.mode === 'lowlights' ? 'lowlights' : body.mode === 'highlights' ? 'highlights' : undefined;
    const player = parseOptionalString(body.player, 'player', 160);
    const minKills = mode === 'lowlights'
      ? parseOptionalNumber(body.minKills, { name: 'minKills', min: 0, max: 5, integer: true })
      : parseOptionalNumber(body.minKills, { name: 'minKills', min: 1, max: 5, integer: true });
    const types = parseOptionalStringArray(body.types, 'types');
    const maxClips = parseOptionalNumber(body.maxClips, { name: 'maxClips', min: 1, max: 50, integer: true });
    const preRollSec = parseOptionalNumber(body.preRollSec, { name: 'preRollSec', min: 0, max: 30 });
    const postRollSec = parseOptionalNumber(body.postRollSec, { name: 'postRollSec', min: 0, max: 30 });
    const maxClipSec = parseOptionalNumber(body.maxClipSec, { name: 'maxClipSec', min: 2, max: 180 });
    const maxTotalSec = parseOptionalNumber(body.maxTotalSec, { name: 'maxTotalSec', min: 5, max: 1800 });
    const splitGapSec = parseOptionalNumber(body.splitGapSec, { name: 'splitGapSec', min: 0, max: 120 });

    return {
      ...(mode !== undefined ? { mode } : {}),
      ...(player !== undefined ? { player } : {}),
      ...(minKills !== undefined ? { minKills } : {}),
      ...(types !== undefined ? { types } : {}),
      ...(maxClips !== undefined ? { maxClips } : {}),
      ...(preRollSec !== undefined ? { preRollSec } : {}),
      ...(postRollSec !== undefined ? { postRollSec } : {}),
      ...(maxClipSec !== undefined ? { maxClipSec } : {}),
      ...(maxTotalSec !== undefined ? { maxTotalSec } : {}),
      ...(splitGapSec !== undefined ? { splitGapSec } : {}),
    };
  }

  function parseRenderFxBodyOptions(body) {
    const qualityRaw = parseOptionalString(body.quality, 'quality', 16);
    const quality = qualityRaw && ['standard', 'high', 'ultra'].includes(qualityRaw.toLowerCase())
      ? qualityRaw.toLowerCase()
      : undefined;
    const transitionRaw = parseOptionalString(body.transition, 'transition', 24);
    const transition = transitionRaw && ['none', 'fade', 'fadeblack', 'fadewhite', 'dissolve', 'wipeleft', 'circleopen'].includes(transitionRaw.toLowerCase())
      ? transitionRaw.toLowerCase()
      : undefined;
    const aspectRaw = parseOptionalString(body.aspect, 'aspect', 16);
    const aspect = aspectRaw && (aspectRaw === '16:9' || aspectRaw === '9:16') ? aspectRaw : undefined;
    const verticalModeRaw = parseOptionalString(body.verticalMode, 'verticalMode', 16);
    const verticalMode = verticalModeRaw && (verticalModeRaw === 'blur' || verticalModeRaw === 'crop') ? verticalModeRaw : undefined;
    const slowMo = (typeof body.slowMo === 'boolean' || (body.slowMo && typeof body.slowMo === 'object' && !Array.isArray(body.slowMo)))
      ? body.slowMo
      : undefined;
    const radarPip = (typeof body.radarPip === 'boolean' || (body.radarPip && typeof body.radarPip === 'object' && !Array.isArray(body.radarPip)))
      ? body.radarPip
      : undefined;
    const titleCard = (typeof body.titleCard === 'boolean' || (body.titleCard && typeof body.titleCard === 'object' && !Array.isArray(body.titleCard)))
      ? body.titleCard
      : undefined;
    return {
      ...(quality !== undefined ? { quality } : {}),
      ...(transition !== undefined ? { transition } : {}),
      ...(aspect !== undefined ? { aspect } : {}),
      ...(verticalMode !== undefined ? { verticalMode } : {}),
      ...(slowMo !== undefined ? { slowMo } : {}),
      ...(radarPip !== undefined ? { radarPip } : {}),
      ...(titleCard !== undefined ? { titleCard } : {}),
    };
  }

  /**
   * Parse optional BGM mix and composition fields from a `/plan`, `/render`, or `/bgm/apply` JSON body.
   * @param {Record<string, any>} body
   */
  function parseBgmBodyOptions(body) {
    const bgm = parseOptionalString(body.bgm, 'bgm', 200);
    const bgmStyle = parseBgmStyle(body.bgmStyle, 'bgmStyle');
    const bgmBpm = parseOptionalNumber(body.bgmBpm, { name: 'bgmBpm', min: 70, max: 180 });
    const bgmKey = parseOptionalString(body.bgmKey, 'bgmKey', 16);
    const bgmScale = parseBgmScale(body.bgmScale, 'bgmScale');
    const bgmTitle = parseOptionalString(body.bgmTitle, 'bgmTitle', 160);
    const bgmVolume = parseOptionalNumber(body.bgmVolume, { name: 'bgmVolume', min: 0, max: 1 });
    let bgmDucking;
    if (body.bgmDucking !== undefined) {
      if (typeof body.bgmDucking !== 'boolean') {
        throw new RouteHttpError(400, 'bgmDucking must be a boolean');
      }
      bgmDucking = body.bgmDucking;
    }
    return {
      ...(bgm !== undefined ? { bgm } : {}),
      ...(bgmStyle !== undefined ? { bgmStyle } : {}),
      ...(bgmBpm !== undefined ? { bgmBpm } : {}),
      ...(bgmKey !== undefined ? { bgmKey } : {}),
      ...(bgmScale !== undefined ? { bgmScale } : {}),
      ...(bgmTitle !== undefined ? { bgmTitle } : {}),
      ...(bgmVolume !== undefined ? { bgmVolume } : {}),
      ...(bgmDucking !== undefined ? { bgmDucking } : {}),
    };
  }

  /**
   * Handle an incoming HTTP request if it targets `/api/cs-demo/*`.
   * Returns `true` when handled (including error responses), `false` otherwise.
   */
  async function handleRequest(req, res, url, helpers = {}) {
    const readJsonBody = typeof helpers.readJsonBody === 'function' ? helpers.readJsonBody : defaultReadJsonBody;
    const sendJson = typeof helpers.sendJson === 'function' ? helpers.sendJson : defaultSendJson;

    const rawPathname = extractRawPathname(req);
    const pathname = url?.pathname || rawPathname;

    const isRawCsDemo = rawPathname === ROUTE_PREFIX || rawPathname.startsWith(`${ROUTE_PREFIX}/`);
    const isNormCsDemo = pathname === ROUTE_PREFIX || pathname.startsWith(`${ROUTE_PREFIX}/`);
    if (!isRawCsDemo && !isNormCsDemo) {
      return false;
    }

    const method = String(req.method || 'GET').toUpperCase();

    try {
      // Inspect raw media path BEFORE URL normalization collapses `../`.
      if (rawPathname.startsWith(MEDIA_URL_PREFIX)) {
        const rawSegment = rawPathname.slice(MEDIA_URL_PREFIX.length);
        const check = inspectMediaFileSegment(rawSegment);
        if (check.invalid) {
          throw new RouteHttpError(check.forbidden ? 403 : 400, check.forbidden ? 'Forbidden media path' : 'Malformed media file name');
        }
        if (method !== 'GET' && method !== 'HEAD') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'GET, HEAD' });
        }
        const media = resolveAllowedRenderMedia(root, check.decoded);
        streamMediaResponse(req, res, media);
        return true;
      }

      // Inspect raw BGM file path BEFORE URL normalization collapses `../`.
      if (rawPathname.startsWith(BGM_FILE_URL_PREFIX)) {
        const rawSegment = rawPathname.slice(BGM_FILE_URL_PREFIX.length);
        const check = inspectMediaFileSegment(rawSegment);
        if (check.invalid) {
          throw new RouteHttpError(check.forbidden ? 403 : 400, check.forbidden ? 'Forbidden BGM path' : 'Malformed BGM file name');
        }
        if (method !== 'GET' && method !== 'HEAD') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'GET, HEAD' });
        }
        const media = resolveAllowedBgmFile(root, check.decoded);
        streamMediaResponse(req, res, media);
        return true;
      }

      // Guard against raw, mixed, and double-encoded traversal under any other `/api/cs-demo/...` route.
      if (isRawCsDemo) {
        const routeCheck = inspectRawRoutePath(rawPathname);
        if (routeCheck.invalid) {
          throw new RouteHttpError(routeCheck.forbidden ? 403 : 400, routeCheck.forbidden ? 'Forbidden path' : 'Malformed URL path');
        }
      }

      // GET /api/cs-demo/env
      if (pathname === `${ROUTE_PREFIX}/env`) {
        if (method !== 'GET') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'GET' });
        }
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const env = detectCsDemoEnv({ workspaceRoot: root, forceRefresh });
        sendJson(res, 200, env);
        return true;
      }

      // GET /api/cs-demo/demos
      if (pathname === `${ROUTE_PREFIX}/demos`) {
        if (method !== 'GET') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'GET' });
        }
        const rawDemos = listAvailableDemos({ workspaceRoot: root });
        const query = url.searchParams.get('query') || undefined;
        const map = url.searchParams.get('map') || undefined;
        const player = url.searchParams.get('player') || undefined;
        const tag = url.searchParams.get('tag') || undefined;
        const indexMissing = url.searchParams.get('indexMissing') === '1';
        const includeArchives = url.searchParams.get('includeArchives') !== '0';
        const searched = await enrichAndSearchDemos({
          demos: rawDemos,
          query,
          map,
          player,
          tag,
          workspaceRoot: root,
          indexMissing,
          parseFn: (demoPath) => parseDemoSummary(demoPath),
        });
        const archives = includeArchives ? listDemoArchives({ workspaceRoot: root }) : [];
        sendJson(res, 200, {
          demos: searched.demos,
          totalCount: searched.totalCount,
          unindexedCount: searched.unindexedCount,
          archives,
        });
        return true;
      }

      // POST /api/cs-demo/demos/upload (raw binary streaming upload into demos/)
      if (pathname === `${ROUTE_PREFIX}/demos/upload`) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const headerName = req.headers['x-file-name'];
        let rawName = url.searchParams.get('fileName') || '';
        if (!rawName && typeof headerName === 'string' && headerName.trim()) {
          try {
            rawName = decodeURIComponent(headerName.trim());
          } catch {
            throw new RouteHttpError(400, 'Malformed X-File-Name header');
          }
        }
        rawName = String(rawName || '').trim();
        if (!rawName || hasControlChars(rawName) || rawName.length > 180) {
          throw new RouteHttpError(400, 'Valid fileName (.dem) is required');
        }
        if (rawName.includes('/') || rawName.includes('\\') || rawName.includes('..') || /^[a-zA-Z]:/.test(rawName)) {
          throw new RouteHttpError(403, 'Invalid demo filename');
        }
        const safeBase = path.basename(rawName).replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]+/g, '_');
        const ext = path.extname(safeBase).toLowerCase();
        if (ext !== '.dem') {
          throw new RouteHttpError(400, `Unsupported demo extension "${ext || '(none)'}". Only .dem files are allowed.`);
        }
        const stem = safeBase.replace(/\.dem$/i, '');
        const baseStem = safeBase.split('.')[0];
        if (
          safeBase.startsWith('.')
          || !stem
          || /^_+$/.test(stem)
          || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(baseStem)
        ) {
          throw new RouteHttpError(400, 'Invalid demo filename');
        }
        const contentLength = Number(req.headers['content-length']);
        if (Number.isFinite(contentLength) && contentLength > MAX_DEMO_UPLOAD_BYTES) {
          throw new RouteHttpError(413, `Demo file exceeds ${Math.round(MAX_DEMO_UPLOAD_BYTES / (1024 * 1024))} MB limit`);
        }

        const demosDir = path.resolve(root, 'demos');
        fs.mkdirSync(demosDir, { recursive: true });
        const realRoot = fs.realpathSync(root);
        const realDemosDir = fs.realpathSync(demosDir);
        if (!isPathInside(realRoot, realDemosDir)) {
          throw new RouteHttpError(403, 'Forbidden demos directory');
        }
        const targetPath = path.resolve(realDemosDir, safeBase);
        if (!isPathInside(realDemosDir, targetPath) || !isSameDir(path.dirname(targetPath), realDemosDir)) {
          throw new RouteHttpError(403, 'Forbidden demo destination path');
        }

        const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
        const cleanupTmp = () => {
          try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        };

        const totalBytes = await new Promise((resolve, reject) => {
          const out = fs.createWriteStream(tmpPath, { flags: 'wx' });
          let bytes = 0;
          let settled = false;
          const magicChunks = [];
          let magicLen = 0;

          const fail = (err) => {
            if (settled) return;
            settled = true;
            req.unpipe(out);
            out.destroy();
            cleanupTmp();
            reject(err);
          };

          req.on('aborted', () => fail(new RouteHttpError(400, 'Demo upload aborted')));
          req.on('error', (err) => fail(new RouteHttpError(400, `Upload stream error: ${err.message}`)));
          out.on('error', (err) => fail(new Error(`Failed to write demo file: ${err.message}`)));

          req.on('data', (chunk) => {
            if (settled) return;
            bytes += chunk.length;
            if (bytes > MAX_DEMO_UPLOAD_BYTES) {
              req.pause();
              fail(new RouteHttpError(413, `Demo file exceeds ${Math.round(MAX_DEMO_UPLOAD_BYTES / (1024 * 1024))} MB limit`));
              return;
            }
            if (magicLen < 8) {
              const need = 8 - magicLen;
              const slice = chunk.subarray(0, need);
              magicChunks.push(slice);
              magicLen += slice.length;
            }
          });

          out.on('finish', () => {
            if (settled) return;
            if (bytes === 0) {
              settled = true;
              cleanupTmp();
              reject(new RouteHttpError(400, 'Uploaded demo file is empty'));
              return;
            }
            const header = Buffer.concat(magicChunks, magicLen);
            const isValidHeader = DEMO_MAGIC_HEADERS.some((sig) => header.length >= sig.length && header.subarray(0, sig.length).equals(sig));
            if (!isValidHeader) {
              settled = true;
              cleanupTmp();
              reject(new RouteHttpError(400, 'Uploaded file is not a valid CS2/Source demo (expected PBDEMS2 or HL2DEMO header)'));
              return;
            }
            settled = true;
            resolve(bytes);
          });

          req.pipe(out);
        });

        try {
          const retryDelays = [0, 60, 150];
          let lastErr = null;
          for (let i = 0; i < retryDelays.length; i += 1) {
            if (retryDelays[i] > 0) await new Promise((r) => setTimeout(r, retryDelays[i]));
            try {
              fs.renameSync(tmpPath, targetPath);
              lastErr = null;
              break;
            } catch (err) {
              lastErr = err;
              if (process.platform !== 'win32' || (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES')) {
                throw err;
              }
            }
          }
          if (lastErr) throw lastErr;
        } catch (err) {
          cleanupTmp();
          throw err;
        }

        const demos = listAvailableDemos({ workspaceRoot: root });
        const matched = demos.find((d) => d.name.toLowerCase() === safeBase.toLowerCase() && d.source === 'workspace')
          || {
            id: crypto.createHash('sha1').update(targetPath.toLowerCase()).digest('hex').slice(0, 12),
            name: safeBase,
            path: targetPath,
            size: totalBytes,
            mtimeMs: Date.now(),
            source: 'workspace',
          };
        sendJson(res, 201, { ok: true, demo: matched });
        return true;
      }

      // GET /api/cs-demo/bgm
      if (pathname === `${ROUTE_PREFIX}/bgm`) {
        if (method !== 'GET') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'GET' });
        }
        const catalog = listAvailableBgms({ workspaceRoot: root });
        sendJson(res, 200, {
          presets: catalog.presets,
          composeStyles: listBgmComposeStyles(),
          files: catalog.files.map((f) => ({
            id: f.id,
            name: f.name,
            source: f.source,
            sizeBytes: f.sizeBytes,
            mtimeMs: f.mtimeMs,
            url: `${BGM_FILE_URL_PREFIX}${encodeURIComponent(f.name)}`,
          })),
          bgmDir: 'bgm/',
        });
        return true;
      }

      // POST /api/cs-demo/bgm/compose
      if (pathname === `${ROUTE_PREFIX}/bgm/compose`) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const body = await readJsonBody(req);
        const style = parseBgmStyle(body.style, 'style');
        const title = parseOptionalString(body.title, 'title', 160);
        const bpm = parseOptionalNumber(body.bpm, { name: 'bpm', min: 70, max: 180 });
        const key = parseOptionalString(body.key, 'key', 16);
        const scale = parseBgmScale(body.scale, 'scale');
        const chordProgression = parseOptionalChordProgression(body.chordProgression);
        const melodyNotes = parseOptionalNoteArray(body.melodyNotes, 'melodyNotes');
        const bassNotes = parseOptionalNoteArray(body.bassNotes, 'bassNotes');
        const drumDensity = parseOptionalNumber(body.drumDensity, { name: 'drumDensity', min: 0.2, max: 1.5 });
        const energyCurve = parseOptionalEnergyCurve(body.energyCurve);
        const seed = parseOptionalSeed(body.seed, 'seed');
        const fileName = parseSafeBgmFileName(body.fileName);
        const bodyDurationSec = parseOptionalNumber(body.durationSec, { name: 'durationSec', min: 2, max: 300 });
        const bodyKillTimestamps = parseOptionalNumberArray(body.killTimestampsSec, 'killTimestampsSec', { min: 0, max: 300, maxLen: 64 });

        let syncKills;
        if (body.syncKills !== undefined) {
          if (typeof body.syncKills !== 'boolean') {
            throw new RouteHttpError(400, 'syncKills must be a boolean');
          }
          syncKills = body.syncKills;
        }

        let analysis = null;
        let probedDurationSec;
        if (body.videoName !== undefined && body.videoName !== null && body.videoName !== '') {
          const video = resolveAllowedRenderMp4(root, body.videoName, 'videoName');
          const stem = video.name.replace(/\.mp4$/i, '');
          const sbCandidates = [`${video.name}.storyboard.json`, `${stem}.storyboard.json`];
          let storyboard = null;
          for (const candidate of sbCandidates) {
            const info = readCompanionStoryboard(video.realRendersDir, candidate);
            if (info) {
              storyboard = info.data;
              break;
            }
          }
          if (storyboard) {
            analysis = analyzeStoryboardForBgm(storyboard);
          } else if (bodyDurationSec === undefined) {
            const env = detectCsDemoEnv({ workspaceRoot: root });
            if (env.ffprobe?.available && env.ffprobe.path) {
              const info = await probeVideo(video.path, env.ffprobe.path).catch(() => null);
              if (info && Number.isFinite(info.durationSec) && info.durationSec > 0) {
                probedDurationSec = info.durationSec;
              }
            }
          }
        } else if (body.demoPath !== undefined && body.demoPath !== null && body.demoPath !== '') {
          const demo = resolveAllowedDemoPath(body.demoPath, root);
          const highlightOpts = parseHighlightBodyOptions(body);
          const autoSplit = (highlightOpts.minKills >= 4)
            || (Array.isArray(highlightOpts.types) && highlightOpts.types.some((t) => /^(4K|5K|ACE)$/i.test(t)));
          if (highlightOpts.splitGapSec === undefined && autoSplit) {
            highlightOpts.splitGapSec = 12;
          }
          const { data: parsedDemo } = getCachedSummary(demo.path, demo.stat, false);
          const highlights = detectHighlights(parsedDemo, highlightOpts);
          const storyboard = buildStoryboard(parsedDemo, highlights);
          analysis = analyzeStoryboardForBgm(storyboard);
        }

        const durationSec = bodyDurationSec ?? analysis?.durationSec ?? probedDurationSec;
        const killTimestampsSec = bodyKillTimestamps ?? analysis?.killTimestampsSec;
        const resolvedStyle = style && style !== 'auto'
          ? style
          : (analysis?.recommendedStyle || style || 'auto');

        const composed = await composeOriginalBgm({
          style: resolvedStyle,
          ...(title !== undefined ? { title } : {}),
          ...(bpm !== undefined ? { bpm } : {}),
          ...(key !== undefined ? { key } : {}),
          ...(scale !== undefined ? { scale } : {}),
          ...(chordProgression !== undefined ? { chordProgression } : {}),
          ...(melodyNotes !== undefined ? { melodyNotes } : {}),
          ...(bassNotes !== undefined ? { bassNotes } : {}),
          ...(drumDensity !== undefined ? { drumDensity } : {}),
          ...(energyCurve !== undefined ? { energyCurve } : {}),
          ...(syncKills !== undefined ? { syncKills } : {}),
          ...(seed !== undefined ? { seed } : {}),
          ...(durationSec !== undefined ? { durationSec } : {}),
          ...(killTimestampsSec !== undefined ? { killTimestampsSec } : {}),
        });

        const saved = await saveComposedBgm({
          workspaceRoot: root,
          ...(fileName !== undefined ? { fileName } : {}),
          wavBuffer: composed.wavBuffer,
        });

        sendJson(res, 201, {
          ok: true,
          file: saved,
          durationSec: composed.durationSec,
          score: composed.score,
        });
        return true;
      }

      // POST /api/cs-demo/bgm/apply
      if (pathname === `${ROUTE_PREFIX}/bgm/apply`) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const body = await readJsonBody(req);
        const video = resolveAllowedRenderMp4(root, body.videoName, 'videoName');
        const outputName = parseSafeOutputName(body.outputName);
        const bgmOpts = parseBgmBodyOptions(body);
        if (!bgmOpts.bgm) {
          throw new RouteHttpError(400, 'bgm is required');
        }
        if (
          bgmOpts.bgm.includes('/')
          || bgmOpts.bgm.includes('\\')
          || bgmOpts.bgm.includes('..')
          || /^[a-zA-Z]:/.test(bgmOpts.bgm)
        ) {
          throw new RouteHttpError(403, 'Invalid bgm reference (path traversal not allowed)');
        }
        const bgmSeed = parseOptionalSeed(body.bgmSeed, 'bgmSeed');
        const env = detectCsDemoEnv({ workspaceRoot: root });

        const result = await applyBgmToRenderedVideo({
          videoPath: video.path,
          ...(outputName !== undefined ? { outputName } : {}),
          bgm: bgmOpts.bgm,
          ...(bgmOpts.bgmStyle !== undefined ? { bgmStyle: bgmOpts.bgmStyle } : {}),
          ...(bgmOpts.bgmBpm !== undefined ? { bgmBpm: bgmOpts.bgmBpm } : {}),
          ...(bgmOpts.bgmKey !== undefined ? { bgmKey: bgmOpts.bgmKey } : {}),
          ...(bgmOpts.bgmScale !== undefined ? { bgmScale: bgmOpts.bgmScale } : {}),
          ...(bgmSeed !== undefined ? { bgmSeed } : {}),
          ...(bgmOpts.bgmTitle !== undefined ? { bgmTitle: bgmOpts.bgmTitle } : {}),
          ...(bgmOpts.bgmVolume !== undefined ? { bgmVolume: bgmOpts.bgmVolume } : {}),
          ...(bgmOpts.bgmDucking !== undefined ? { bgmDucking: bgmOpts.bgmDucking } : {}),
          workspaceRoot: root,
          ...(env.ffmpeg?.path ? { ffmpegPath: env.ffmpeg.path } : {}),
          ...(env.ffprobe?.path ? { ffprobePath: env.ffprobe.path } : {}),
        });

        sendJson(res, 200, result);
        return true;
      }

      // POST /api/cs-demo/bgm/upload
      if (pathname === `${ROUTE_PREFIX}/bgm/upload`) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const body = await defaultReadJsonBody(req, MAX_BGM_UPLOAD_BODY_BYTES);
        const rawName = parseOptionalString(body.fileName, 'fileName', 180);
        const dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64.trim() : '';
        if (!rawName || !dataBase64) {
          throw new RouteHttpError(400, 'fileName and dataBase64 are required');
        }
        if (rawName.includes('/') || rawName.includes('\\') || rawName.includes('..') || /^[a-zA-Z]:/.test(rawName)) {
          throw new RouteHttpError(403, 'Invalid BGM filename');
        }
        const safeBase = path.basename(rawName).replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]+/g, '_');
        const stem = safeBase.replace(/\.[^.]+$/, '');
        const ext = path.extname(safeBase).toLowerCase();
        if (
          safeBase.startsWith('.')
          || !stem
          || /^_+$/.test(stem)
          || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)
        ) {
          throw new RouteHttpError(400, 'Invalid BGM filename');
        }
        if (!ALLOWED_BGM_EXTENSIONS.has(ext)) {
          throw new RouteHttpError(400, `Unsupported audio format "${ext}". Allowed: ${[...ALLOWED_BGM_EXTENSIONS].join(', ')}`);
        }
        let cleaned = dataBase64;
        const commaIdx = dataBase64.indexOf(',');
        if (commaIdx >= 0) {
          const header = dataBase64.slice(0, commaIdx).trim();
          if (!/^data:(audio\/[a-z0-9.+-]+|application\/octet-stream);base64$/i.test(header)) {
            throw new RouteHttpError(400, 'Invalid audio data URL header');
          }
          cleaned = dataBase64.slice(commaIdx + 1).trim();
        }
        if (!cleaned || !/^[A-Za-z0-9+/=\s]+$/.test(cleaned)) {
          throw new RouteHttpError(400, 'Invalid base64 audio payload');
        }
        const buffer = Buffer.from(cleaned, 'base64');
        if (buffer.length === 0) {
          throw new RouteHttpError(400, 'Uploaded audio file is empty');
        }
        if (buffer.length > MAX_BGM_UPLOAD_BYTES) {
          throw new RouteHttpError(413, `Audio file exceeds ${Math.round(MAX_BGM_UPLOAD_BYTES / (1024 * 1024))} MB limit`);
        }
        const bgmDir = path.resolve(root, 'bgm');
        fs.mkdirSync(bgmDir, { recursive: true });
        const realRoot = fs.realpathSync(root);
        const realBgmDir = fs.realpathSync(bgmDir);
        if (!isPathInside(realRoot, realBgmDir)) {
          throw new RouteHttpError(403, 'Forbidden BGM directory');
        }
        const targetPath = path.resolve(realBgmDir, safeBase);
        if (!isPathInside(realBgmDir, targetPath) || !isSameDir(path.dirname(targetPath), realBgmDir)) {
          throw new RouteHttpError(403, 'Forbidden BGM destination path');
        }
        const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
        try {
          fs.writeFileSync(tmpPath, buffer);
          const env = detectCsDemoEnv({ workspaceRoot: root });
          if (env.ffprobe?.available && env.ffprobe.path) {
            const audioProbe = await probeVideo(tmpPath, env.ffprobe.path).catch(() => null);
            if (!audioProbe?.audio || !(audioProbe.durationSec > 0)) {
              throw new RouteHttpError(400, 'Uploaded file is not a valid audio stream');
            }
          }
          const retryDelays = [0, 60, 150];
          let lastErr = null;
          for (let i = 0; i < retryDelays.length; i += 1) {
            if (retryDelays[i] > 0) await new Promise((r) => setTimeout(r, retryDelays[i]));
            try {
              fs.renameSync(tmpPath, targetPath);
              lastErr = null;
              break;
            } catch (renameErr) {
              lastErr = renameErr;
              if (process.platform !== 'win32' || (renameErr?.code !== 'EPERM' && renameErr?.code !== 'EBUSY')) {
                throw renameErr;
              }
            }
          }
          if (lastErr) throw lastErr;
        } catch (writeErr) {
          try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
          throw writeErr;
        }
        sendJson(res, 201, {
          ok: true,
          file: {
            id: safeBase,
            name: safeBase,
            source: 'local',
            sizeBytes: buffer.length,
          },
        });
        return true;
      }

      // POST /api/cs-demo/analyze
      if (pathname === `${ROUTE_PREFIX}/analyze`) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const body = await readJsonBody(req);
        const demo = resolveAllowedDemoPath(body.demoPath, root);
        const forceRefresh = Boolean(body.forceRefresh);
        const { data: parsedDemo, cached } = getCachedSummary(demo.path, demo.stat, forceRefresh);
        try {
          upsertDemoMeta(
            { path: demo.path, name: path.basename(demo.path), size: demo.stat.size, mtimeMs: demo.stat.mtimeMs, source: 'workspace' },
            parsedDemo,
            { workspaceRoot: root },
          );
        } catch {
          // Non-fatal cache warmup failure.
        }
        sendJson(res, 200, { ...parsedDemo, cached });
        return true;
      }

      // POST /api/cs-demo/highlights
      if (pathname === `${ROUTE_PREFIX}/highlights`) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const body = await readJsonBody(req);
        const demo = resolveAllowedDemoPath(body.demoPath, root);
        const options = parseHighlightBodyOptions(body);
        const autoSplit = options.mode !== 'lowlights' && ((options.minKills >= 4) || (Array.isArray(options.types) && options.types.some((t) => /^(4K|5K|ACE)$/i.test(t))));
        if (options.splitGapSec === undefined && autoSplit) {
          options.splitGapSec = 12;
        }
        const { data: parsedDemo } = getCachedSummary(demo.path, demo.stat, false);
        const highlights = detectHighlights(parsedDemo, options);
        const storyboard = buildStoryboard(parsedDemo, highlights);
        sendJson(res, 200, {
          mode: highlights.mode || options.mode || 'highlights',
          demo: {
            demoPath: parsedDemo.demoPath,
            fileName: parsedDemo.fileName,
            fileSize: parsedDemo.fileSize,
            header: parsedDemo.header,
            stats: parsedDemo.stats,
          },
          splitGapSec: options.splitGapSec ?? 0,
          clips: highlights.clips,
          summary: highlights.summary,
          storyboard,
        });
        return true;
      }

      // POST /api/cs-demo/plan
      if (pathname === `${ROUTE_PREFIX}/plan`) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const body = await readJsonBody(req);
        const demo = resolveAllowedDemoPath(body.demoPath, root);
        const engine = parseEngine(body.engine);
        const highlightOpts = parseHighlightBodyOptions(body);
        const bgmOpts = parseBgmBodyOptions(body);
        const fxOpts = parseRenderFxBodyOptions(body);
        const width = parseOptionalNumber(body.width, { name: 'width', min: 320, max: 3840, integer: true });
        const height = parseOptionalNumber(body.height, { name: 'height', min: 240, max: 2160, integer: true });
        const fps = parseOptionalNumber(body.fps, { name: 'fps', min: 10, max: 120, integer: true });
        const clipIds = parseOptionalStringArray(body.clipIds, 'clipIds');
        const { data: parsedDemo } = getCachedSummary(demo.path, demo.stat, false);

        const plan = await renderHighlightReel({
          demoPath: demo.path,
          workspaceRoot: root,
          engine,
          ...highlightOpts,
          ...bgmOpts,
          ...fxOpts,
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          ...(fps !== undefined ? { fps } : {}),
          ...(clipIds !== undefined ? { clipIds } : {}),
          parsedDemo,
          dryRun: true,
        });
        sendJson(res, 200, plan);
        return true;
      }

      // POST /api/cs-demo/render
      if (pathname === `${ROUTE_PREFIX}/render`) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const body = await readJsonBody(req);
        const demo = resolveAllowedDemoPath(body.demoPath, root);
        const engine = parseEngine(body.engine);
        const highlightOpts = parseHighlightBodyOptions(body);
        const bgmOpts = parseBgmBodyOptions(body);
        const fxOpts = parseRenderFxBodyOptions(body);
        const width = parseOptionalNumber(body.width, { name: 'width', min: 320, max: 3840, integer: true });
        const height = parseOptionalNumber(body.height, { name: 'height', min: 240, max: 2160, integer: true });
        const fps = parseOptionalNumber(body.fps, { name: 'fps', min: 10, max: 120, integer: true });
        const outputName = parseSafeOutputName(body.outputName);
        const clipIds = parseOptionalStringArray(body.clipIds, 'clipIds');
        const { data: parsedDemo } = getCachedSummary(demo.path, demo.stat, false);

        const job = jobManager.startJob({
          demoPath: demo.path,
          engine,
          ...highlightOpts,
          ...bgmOpts,
          ...fxOpts,
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          ...(fps !== undefined ? { fps } : {}),
          ...(outputName !== undefined ? { outputName } : {}),
          ...(clipIds !== undefined ? { clipIds } : {}),
          parsedDemo,
        });
        sendJson(res, 202, { job });
        return true;
      }

      // GET / DELETE /api/cs-demo/jobs
      if (pathname === `${ROUTE_PREFIX}/jobs`) {
        if (method === 'GET') {
          sendJson(res, 200, { jobs: jobManager.listJobs() });
          return true;
        }
        if (method === 'DELETE') {
          const cleared = typeof jobManager.clearTerminalJobs === 'function'
            ? jobManager.clearTerminalJobs()
            : { removed: 0 };
          sendJson(res, 200, { ok: true, removed: cleared.removed ?? 0 });
          return true;
        }
        throw new RouteHttpError(405, 'Method not allowed', { Allow: 'GET, DELETE' });
      }

      // POST /api/cs-demo/jobs/:id/resume
      const resumeMatch = /^\/api\/cs-demo\/jobs\/([^/]+)\/resume$/.exec(pathname);
      if (resumeMatch) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const jobId = safeDecodeId(resumeMatch[1]);
        if (typeof jobManager.resumeJob !== 'function') {
          throw new RouteHttpError(501, 'Job resume is not supported by this job manager');
        }
        let job;
        try {
          job = jobManager.resumeJob(jobId);
        } catch (err) {
          throw new RouteHttpError(400, err?.message || 'Cannot resume render job');
        }
        if (!job) {
          throw new RouteHttpError(404, 'Render job not found');
        }
        sendJson(res, 202, { job });
        return true;
      }

      // POST /api/cs-demo/jobs/:id/cancel
      const cancelMatch = /^\/api\/cs-demo\/jobs\/([^/]+)\/cancel$/.exec(pathname);
      if (cancelMatch) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const jobId = safeDecodeId(cancelMatch[1]);
        const job = jobManager.cancelJob(jobId);
        if (!job) {
          throw new RouteHttpError(404, 'Render job not found');
        }
        sendJson(res, 200, { ok: job.status === 'cancelled', job });
        return true;
      }

      // GET /api/cs-demo/jobs/:id
      const jobMatch = /^\/api\/cs-demo\/jobs\/([^/]+)$/.exec(pathname);
      if (jobMatch) {
        if (method !== 'GET') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'GET' });
        }
        const jobId = safeDecodeId(jobMatch[1]);
        const job = jobManager.getJob(jobId);
        if (!job) {
          throw new RouteHttpError(404, 'Render job not found');
        }
        sendJson(res, 200, { job });
        return true;
      }

      // GET /api/cs-demo/outputs
      if (pathname === `${ROUTE_PREFIX}/outputs`) {
        if (method !== 'GET') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'GET' });
        }
        const outputs = listRenderedOutputs(root);
        sendJson(res, 200, { outputs });
        return true;
      }

      // GET /api/cs-demo/radar/:map (serves official radar PNG strictly via resolveRadarImage)
      const radarMatch = /^\/api\/cs-demo\/radar\/([^/]+)$/.exec(pathname);
      if (radarMatch) {
        if (method !== 'GET') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'GET' });
        }
        const rawMap = safeDecodeId(radarMatch[1]);
        if (!/^[a-z0-9_]{2,40}$/i.test(rawMap)) {
          throw new RouteHttpError(400, 'Invalid map name');
        }
        const radarPath = resolveRadarImage(rawMap, { workspaceRoot: root });
        if (!radarPath || !fs.existsSync(radarPath)) {
          throw new RouteHttpError(404, `Radar image not found for map: ${rawMap}`);
        }
        const pngData = fs.readFileSync(radarPath);
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(pngData);
        return true;
      }

      // POST /api/cs-demo/replay-data (interactive 2D Canvas tactical replay payload)
      if (pathname === `${ROUTE_PREFIX}/replay-data`) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const body = await readJsonBody(req, DEFAULT_MAX_BODY_BYTES);
        const safeDemo = resolveSafeDemoFile(body.demoPath, root);
        const summary = getCachedOrParseSummary(safeDemo.realPath);
        const replayData = buildInteractiveReplayData(safeDemo.realPath, {
          summary,
          roundNum: body.roundNum,
          startTick: body.startTick,
          endTick: body.endTick,
          tickStep: body.tickStep,
        });
        sendJson(res, 200, { replayData });
        return true;
      }

      // POST /api/cs-demo/coach-report (AI Esports Coach tactical review report)
      if (pathname === `${ROUTE_PREFIX}/coach-report`) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const body = await readJsonBody(req, DEFAULT_MAX_BODY_BYTES);
        const safeDemo = resolveSafeDemoFile(body.demoPath, root);
        const summary = getCachedOrParseSummary(safeDemo.realPath);
        const report = buildCoachReport(summary, { player: body.player || '' });
        sendJson(res, 200, { report });
        return true;
      }

      // POST /api/cs-demo/montage/render (Queue end-to-end Multi-Demo season montage render job)
      if (pathname === `${ROUTE_PREFIX}/montage/render`) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const body = await readJsonBody(req, DEFAULT_MAX_BODY_BYTES);
        if (body.demoPaths !== undefined && !Array.isArray(body.demoPaths)) {
          throw new RouteHttpError(400, 'demoPaths must be an array');
        }
        let demoPaths = [];
        if (Array.isArray(body.demoPaths) && body.demoPaths.length > 0) {
          if (body.demoPaths.length > 24) {
            throw new RouteHttpError(400, 'demoPaths has too many entries (max 24)');
          }
          demoPaths = body.demoPaths.map((p) => resolveSafeDemoFile(p, root).realPath);
        } else {
          const allDemos = listAvailableDemos({ workspaceRoot: root, includeSteamReplays: body.includeSteamReplays !== false });
          const maxDemos = parseOptionalNumber(body.maxDemos, { name: 'maxDemos', min: 1, max: 12, integer: true }) ?? 6;
          demoPaths = allDemos.slice(0, maxDemos).map((d) => resolveSafeDemoFile(d.path, root).realPath);
        }
        if (demoPaths.length === 0) {
          throw new RouteHttpError(400, 'No valid .dem files found for season montage');
        }

        const outputName = parseSafeOutputName(body.outputName);
        if (outputName !== undefined) {
          const rendersDir = path.resolve(root, 'renders');
          const resolvedOut = path.resolve(rendersDir, /\.mp4$/i.test(outputName) ? outputName : `${outputName}.mp4`);
          if (!isPathInside(rendersDir, resolvedOut) || !isSameDir(path.dirname(resolvedOut), rendersDir)) {
            throw new RouteHttpError(403, 'Invalid outputName (path traversal not allowed)');
          }
        }

        const player = parseOptionalString(body.player, 'player', 160);
        const minKills = parseOptionalNumber(body.minKills, { name: 'minKills', min: 1, max: 5, integer: true });
        const tags = parseOptionalStringArray(body.tags, 'tags');
        const maxClips = parseOptionalNumber(body.maxClips, { name: 'maxClips', min: 1, max: 24, integer: true });
        const engine = body.engine !== undefined && body.engine !== null && body.engine !== ''
          ? parseEngine(body.engine)
          : 'radar';
        const width = parseOptionalNumber(body.width, { name: 'width', min: 320, max: 3840, integer: true });
        const height = parseOptionalNumber(body.height, { name: 'height', min: 240, max: 2160, integer: true });
        const fps = parseOptionalNumber(body.fps, { name: 'fps', min: 10, max: 120, integer: true });
        const transitionSec = parseOptionalNumber(body.transitionSec, { name: 'transitionSec', min: 0, max: 2 });
        const fxOpts = parseRenderFxBodyOptions(body);
        const bgmOpts = parseBgmBodyOptions(body);
        if (
          bgmOpts.bgm
          && (
            bgmOpts.bgm.includes('/')
            || bgmOpts.bgm.includes('\\')
            || bgmOpts.bgm.includes('..')
            || /^[a-zA-Z]:/.test(bgmOpts.bgm)
          )
        ) {
          throw new RouteHttpError(403, 'Invalid bgm reference (path traversal not allowed)');
        }
        const bgmSeed = parseOptionalSeed(body.bgmSeed, 'bgmSeed');

        if (typeof jobManager.startMontageJob !== 'function') {
          throw new RouteHttpError(501, 'Season montage rendering is not supported by this job manager');
        }
        const job = jobManager.startMontageJob({
          demoPaths,
          engine,
          ...(player !== undefined ? { player } : {}),
          ...(minKills !== undefined ? { minKills } : {}),
          ...(tags !== undefined ? { tags } : {}),
          ...(maxClips !== undefined ? { maxClips } : {}),
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          ...(fps !== undefined ? { fps } : {}),
          ...(fxOpts.quality !== undefined ? { quality: fxOpts.quality } : {}),
          ...(fxOpts.transition !== undefined ? { transition: fxOpts.transition } : {}),
          ...(transitionSec !== undefined ? { transitionSec } : {}),
          ...(fxOpts.aspect !== undefined ? { aspect: fxOpts.aspect } : {}),
          ...(bgmOpts.bgm !== undefined ? { bgm: bgmOpts.bgm } : {}),
          ...(bgmOpts.bgmStyle !== undefined ? { bgmStyle: bgmOpts.bgmStyle } : {}),
          ...(bgmOpts.bgmBpm !== undefined ? { bgmBpm: bgmOpts.bgmBpm } : {}),
          ...(bgmOpts.bgmKey !== undefined ? { bgmKey: bgmOpts.bgmKey } : {}),
          ...(bgmOpts.bgmScale !== undefined ? { bgmScale: bgmOpts.bgmScale } : {}),
          ...(bgmSeed !== undefined ? { bgmSeed } : {}),
          ...(bgmOpts.bgmTitle !== undefined ? { bgmTitle: bgmOpts.bgmTitle } : {}),
          ...(bgmOpts.bgmVolume !== undefined ? { bgmVolume: bgmOpts.bgmVolume } : {}),
          ...(bgmOpts.bgmDucking !== undefined ? { bgmDucking: bgmOpts.bgmDucking } : {}),
          ...(outputName !== undefined ? { outputName } : {}),
        });
        sendJson(res, 202, { job });
        return true;
      }

      // POST /api/cs-demo/montage (Multi-Demo season montage plan)
      if (pathname === `${ROUTE_PREFIX}/montage`) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const body = await readJsonBody(req, DEFAULT_MAX_BODY_BYTES);
        let demoPaths = [];
        if (Array.isArray(body.demoPaths) && body.demoPaths.length > 0) {
          demoPaths = body.demoPaths.map((p) => resolveSafeDemoFile(p, root).realPath);
        } else {
          const allDemos = listAvailableDemos({ workspaceRoot: root, includeSteamReplays: body.includeSteamReplays !== false });
          demoPaths = allDemos.slice(0, Math.min(12, Math.max(1, Number(body.maxDemos) || 6))).map((d) => d.path);
        }
        const plan = buildSeasonMontagePlan({
          demoPaths,
          player: body.player || '',
          minKills: body.minKills,
          tags: body.tags,
          maxClips: body.maxClips,
          transitionSec: body.transitionSec,
          parseSummaryFn: (p) => getCachedOrParseSummary(p),
        });
        sendJson(res, 200, { plan });
        return true;
      }

      // POST /api/cs-demo/vertical-shorts (Convert existing rendered MP4 inside renders/ to 9:16 1080x1920)
      if (pathname === `${ROUTE_PREFIX}/vertical-shorts`) {
        if (method !== 'POST') {
          throw new RouteHttpError(405, 'Method not allowed', { Allow: 'POST' });
        }
        const body = await readJsonBody(req, DEFAULT_MAX_BODY_BYTES);
        const rawFile = String(body.file || body.videoPath || '').trim();
        if (!rawFile || rawFile.includes('/') || rawFile.includes('\\') || rawFile.includes('..') || rawFile.startsWith('.')) {
          throw new RouteHttpError(400, 'Invalid render video filename');
        }
        const rendersDir = path.resolve(root, 'renders');
        const inputPath = path.resolve(rendersDir, rawFile);
        if (!isPathInside(rendersDir, inputPath) || !fs.existsSync(inputPath)) {
          throw new RouteHttpError(404, 'Rendered video not found');
        }
        const env = detectCsDemoEnv({ workspaceRoot: root });
        if (!env.ffmpeg?.available || !env.ffmpeg.path) {
          throw new RouteHttpError(503, 'FFmpeg is not available');
        }
        const stem = path.basename(rawFile, path.extname(rawFile));
        const outName = `${stem}_9x16.mp4`;
        const outputPath = path.resolve(rendersDir, outName);
        const enc = pickBestEncoder(env);
        const builtEnc = buildFfmpegEncoderArgs(enc, { quality: body.quality || 'high' });
        const encoderArgs = builtEnc.args.split(/\s+/).filter(Boolean);
        const converted = await convertVideoToVerticalShorts({
          ffmpegPath: env.ffmpeg.path,
          inputPath,
          outputPath,
          encoderArgs,
          zoom: body.zoom,
        });
        sendJson(res, 200, {
          ok: true,
          fileName: outName,
          outputUrl: `${MEDIA_URL_PREFIX}${encodeURIComponent(outName)}`,
          width: converted.width,
          height: converted.height,
        });
        return true;
      }

      sendJson(res, 404, { error: 'Not found' });
      return true;
    } catch (error) {
      if (error instanceof RouteHttpError) {
        if (Object.keys(error.headers).length > 0) {
          defaultSendJson(res, error.status, { error: error.message }, error.headers);
        } else {
          sendJson(res, error.status, { error: error.message });
        }
        return true;
      }
      if (typeof error?.status === 'number' && error.status >= 400 && error.status < 600) {
        sendJson(res, error.status, { error: error.message || 'Request failed' });
        return true;
      }
      if (typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600) {
        sendJson(res, error.statusCode, { error: error.message || 'Request failed' });
        return true;
      }
      sendJson(res, 500, { error: error?.message || 'Internal server error' });
      return true;
    }
  }

  /**
   * Cancel active jobs and release cached demo summaries.
   */
  function close() {
    for (const job of jobManager.listJobs()) {
      if (job.status === 'queued' || job.status === 'running') {
        jobManager.cancelJob(job.id);
      }
    }
    summaryCache.clear();
  }

  return {
    handleRequest,
    jobManager,
    close,
  };
}
