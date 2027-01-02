// Clean, path-traversal-safe backend helpers for the Pi Desktop Workbench v2 UI.
// Zero external dependencies; reuses our own skills and context-file loaders.
import { existsSync } from 'node:fs';
import { open, readdir, readFile, realpath, stat, writeFile, mkdir } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import path from 'node:path';
import { discoverSkills } from './skills.js';
import { loadContextFiles } from './prompt-loader.js';
import { findRipgrepBinary } from '../tools/pack-coding.js';

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.pgdata',
  '.agent-sessions',
  '.agent-data',
  '.agent-uploads',
  'dist'
]);

const BINARY_PROBE_BYTES = 8 * 1024;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_SEARCH_FILE_BYTES = 200 * 1024;
const MAX_DIFF_BYTES = 200 * 1024;
const MAX_TERMINAL_STREAM_BYTES = 128 * 1024;
const MAX_SEARCH_LINE_CHARS = 300;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

/**
 * Create a structured Error with `code` and HTTP-friendly `statusCode`.
 * @param {string} message
 * @param {string} code
 * @param {number} statusCode
 * @returns {Error & { code: string, statusCode: number }}
 */
function createWorkbenchError(message, code, statusCode) {
  const err = /** @type {Error & { code: string, statusCode: number }} */ (new Error(message));
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

/**
 * Convert OS path separators to forward slashes for stable API responses.
 * @param {string} value
 * @returns {string}
 */
function toPosixPath(value) {
  return String(value || '').split(path.sep).join('/');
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
 * Find the deepest existing ancestor of `targetAbs` without going above `rootAbs`.
 * Used to verify symlink targets cannot escape the workspace even for non-existent paths.
 * @param {string} rootAbs
 * @param {string} targetAbs
 * @returns {Promise<string | null>}
 */
async function findDeepestExisting(rootAbs, targetAbs) {
  let current = targetAbs;
  while (isInsideRoot(rootAbs, current)) {
    try {
      return await realpath(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return null;
}

/**
 * Resolve `relPath` strictly inside `root`, rejecting null bytes, `..` escapes,
 * absolute paths outside `root`, and symlink escapes.
 *
 * @param {string} root
 * @param {string} [relPath]
 * @param {{ allowEmpty?: boolean }} [options]
 * @returns {Promise<{ rootAbs: string, rootReal: string, targetAbs: string, relPath: string }>}
 */
async function resolveSafeWorkspacePath(root, relPath = '', { allowEmpty = true } = {}) {
  if (typeof root !== 'string' || !root.trim()) {
    throw createWorkbenchError('Workspace root is required.', 'INVALID_PATH', 400);
  }
  if (relPath !== undefined && relPath !== null && typeof relPath !== 'string') {
    throw createWorkbenchError('Path must be a string.', 'INVALID_PATH', 400);
  }

  const rawRel = relPath ?? '';
  if (rawRel.includes('\0')) {
    throw createWorkbenchError('Path traversal is not allowed.', 'PATH_TRAVERSAL', 403);
  }

  const trimmed = rawRel.trim();
  if (!trimmed && !allowEmpty) {
    throw createWorkbenchError('Path is required.', 'INVALID_PATH', 400);
  }

  const rootAbs = path.resolve(root);
  const targetAbs = !trimmed || trimmed === '.'
    ? rootAbs
    : path.resolve(rootAbs, trimmed);

  if (!isInsideRoot(rootAbs, targetAbs)) {
    throw createWorkbenchError(`Path escapes workspace root: ${rawRel}`, 'PATH_TRAVERSAL', 403);
  }

  let rootReal = rootAbs;
  try {
    rootReal = await realpath(rootAbs);
  } catch {
    // Keep lexical rootAbs if workspace root does not exist yet.
  }

  const resolvedAncestor = await findDeepestExisting(rootAbs, targetAbs);
  if (resolvedAncestor && !isInsideRoot(rootReal, resolvedAncestor)) {
    throw createWorkbenchError(`Path escapes workspace root via symlink: ${rawRel}`, 'PATH_TRAVERSAL', 403);
  }

  const normalizedRel = toPosixPath(path.relative(rootAbs, targetAbs));
  return { rootAbs, rootReal, targetAbs, relPath: normalizedRel };
}

/**
 * Clamp an integer option safely into `[min, max]`.
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(num)));
}

/**
 * Return true if the directory should be skipped during tree/search scans.
 * @param {string} name
 * @param {string} relPosix
 * @returns {boolean}
 */
function shouldSkipDir(name, relPosix) {
  if (IGNORED_DIRS.has(name)) return true;
  if (relPosix === 'desktop/node_modules' || relPosix.endsWith('/desktop/node_modules')) return true;
  return false;
}

/**
 * Detect whether a Buffer contains a null byte in its first `BINARY_PROBE_BYTES` bytes.
 * @param {Buffer} buffer
 * @param {number} [length]
 * @returns {boolean}
 */
function hasNullByte(buffer, length = buffer.length) {
  const limit = Math.min(length, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

/**
 * Slice a UTF-8 Buffer to at most `maxBytes` without splitting a multi-byte character.
 * @param {Buffer} buf
 * @param {number} maxBytes
 * @returns {string}
 */
function decodeUtf8Bounded(buf, maxBytes) {
  if (buf.length <= maxBytes) {
    return buf.toString('utf8');
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Truncate a UTF-8 string so its byte length does not exceed `maxBytes`.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string, truncated: boolean }}
 */
function truncateUtf8String(text, maxBytes) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  if (buf.length <= maxBytes) {
    return { text: String(text ?? ''), truncated: false };
  }
  return { text: decodeUtf8Bounded(buf, maxBytes), truncated: true };
}

/**
 * Count logical lines in a `\n`-normalized string.
 * @param {string} normalizedText
 * @returns {number}
 */
function countLines(normalizedText) {
  if (!normalizedText) return 0;
  const lines = normalizedText.split('\n');
  if (normalizedText.endsWith('\n')) lines.pop();
  return lines.length;
}

/**
 * Check whether a symlink/junction inside the workspace resolves safely within `rootReal`.
 * @param {string} fullPath
 * @param {string} rootReal
 * @returns {Promise<{ safe: boolean, realPath: string | null }>}
 */
async function checkSymlinkTarget(fullPath, rootReal) {
  try {
    const resolved = await realpath(fullPath);
    if (!isInsideRoot(rootReal, resolved)) {
      return { safe: false, realPath: null };
    }
    return { safe: true, realPath: resolved };
  } catch {
    return { safe: false, realPath: null };
  }
}

/**
 * Resolve git executable path honoring explicit option, `GIT_PATH`, and standard Windows locations.
 * @param {string} [gitPath]
 * @returns {string}
 */
function resolveGitExecutable(gitPath) {
  const candidates = [
    gitPath,
    process.env.GIT_PATH,
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\bin\\git.exe',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe')
      : '',
    'git'
  ].filter(Boolean);
  return candidates.find((candidate) => candidate === 'git' || existsSync(candidate)) || 'git';
}

/**
 * Map git porcelain XY status codes to a concise single-character status badge.
 * @param {string} indexStatus
 * @param {string} workTreeStatus
 * @returns {string}
 */
function compactGitStatus(indexStatus, workTreeStatus) {
  const xy = `${indexStatus}${workTreeStatus}`;
  if (xy === '??') return '?';
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'U';
  const primary = workTreeStatus !== ' ' ? workTreeStatus : indexStatus;
  if (primary === 'A' || primary === 'D' || primary === 'R' || primary === 'C' || primary === 'M') {
    return primary;
  }
  return 'M';
}

/**
 * Unquote a C-quoted git porcelain path when present.
 * @param {string} raw
 * @returns {string}
 */
function cleanGitPath(raw) {
  let value = String(raw || '').trim();
  const arrowIdx = value.indexOf(' -> ');
  if (arrowIdx >= 0) {
    value = value.slice(arrowIdx + 4).trim();
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return value;
}

/**
 * Append a Buffer/string chunk to a bounded UTF-8 capture state using StringDecoder.
 * @param {{ text: string, bytes: number, truncated: boolean }} state
 * @param {Buffer | string} chunk
 * @param {number} maxBytes
 * @param {StringDecoder} decoder
 */
function appendBounded(state, chunk, maxBytes, decoder) {
  const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
  if (!text) return;
  if (state.bytes >= maxBytes) {
    state.truncated = true;
    return;
  }
  const chunkBytes = Buffer.byteLength(text, 'utf8');
  if (state.bytes + chunkBytes <= maxBytes) {
    state.text += text;
    state.bytes += chunkBytes;
    return;
  }
  const remaining = maxBytes - state.bytes;
  const sliced = decodeUtf8Bounded(Buffer.from(text, 'utf8'), remaining);
  state.text += sliced;
  state.bytes += Buffer.byteLength(sliced, 'utf8');
  state.truncated = true;
}

/**
 * Terminate a spawned child process and its descendant tree when possible.
 * @param {import('node:child_process').ChildProcess} child
 */
function terminateProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', () => {
        try { child.kill(); } catch { /* ignore */ }
      });
      killer.unref();
      return;
    } catch {
      // Fall through to direct kill.
    }
  }
  try {
    child.kill('SIGTERM');
    const fallback = setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, 500);
    fallback.unref();
  } catch {
    try { child.kill(); } catch { /* ignore */ }
  }
}

/**
 * Parse a finite number or return `null`.
 * @param {unknown} value
 * @returns {number | null}
 */
function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * Round a numeric value to 1 decimal place.
 * @param {number} value
 * @returns {number}
 */
function round1(value) {
  return Number(value.toFixed(1));
}

/**
 * Extract a concise line snippet around a substring match for very long lines.
 * @param {string} line
 * @param {string} needleLower
 * @returns {string}
 */
function formatMatchLine(line, needleLower) {
  if (line.length <= MAX_SEARCH_LINE_CHARS) {
    return line;
  }
  const idx = line.toLowerCase().indexOf(needleLower);
  if (idx < 0) return line.slice(0, MAX_SEARCH_LINE_CHARS);
  const start = Math.max(0, idx - 80);
  const end = Math.min(line.length, start + MAX_SEARCH_LINE_CHARS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < line.length ? '…' : '';
  return `${prefix}${line.slice(start, end)}${suffix}`;
}

/**
 * 1. List workspace directory tree (sorted dirs-first, skipping heavy/hidden dirs).
 * Strictly rejects path traversal outside `root`.
 *
 * @param {string} root
 * @param {string} [relPath]
 * @param {{ maxEntries?: number, maxDepth?: number }} [options]
 * @returns {Promise<{ root: string, path: string, entries: Array<{ name: string, path: string, type: 'dir' | 'file', size: number, ext: string }> }>}
 */
export async function listWorkspaceTree(root, relPath = '', { maxEntries = 300, maxDepth = 2 } = {}) {
  const { rootAbs, rootReal, targetAbs, relPath: normalizedRel } = await resolveSafeWorkspacePath(
    root,
    relPath,
    { allowEmpty: true }
  );

  let targetStat;
  try {
    targetStat = await stat(targetAbs);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw createWorkbenchError(`Directory not found: ${normalizedRel || '.'}`, 'ENOENT', 404);
    }
    throw err;
  }
  if (!targetStat.isDirectory()) {
    throw createWorkbenchError(`Path is not a directory: ${normalizedRel || '.'}`, 'ENOTDIR', 400);
  }

  const effectiveMaxEntries = clampInt(maxEntries, 300, 1, 2000);
  const effectiveMaxDepth = clampInt(maxDepth, 2, 1, 10);

  /** @type {Array<{ name: string, path: string, type: 'dir' | 'file', size: number, ext: string }>} */
  const entries = [];
  /** @type {Array<{ abs: string, depth: number }>} */
  const queue = [{ abs: targetAbs, depth: 0 }];
  const visitedDirs = new Set([await realpath(targetAbs).catch(() => targetAbs)]);

  while (queue.length > 0 && entries.length < effectiveMaxEntries) {
    const current = queue.shift();
    if (!current || current.depth >= effectiveMaxDepth) continue;

    /** @type {import('node:fs').Dirent[]} */
    let dirents;
    try {
      dirents = await readdir(current.abs, { withFileTypes: true });
    } catch {
      continue;
    }

    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      if (entries.length >= effectiveMaxEntries) break;

      const fullPath = path.join(current.abs, dirent.name);
      const entryRel = toPosixPath(path.relative(rootAbs, fullPath));

      let isDir = dirent.isDirectory();
      let isFile = dirent.isFile();
      let resolvedDirReal = null;

      if (dirent.isSymbolicLink()) {
        const checked = await checkSymlinkTarget(fullPath, rootReal);
        if (!checked.safe) continue;
        try {
          const linkStat = await stat(fullPath);
          isDir = linkStat.isDirectory();
          isFile = linkStat.isFile();
          resolvedDirReal = checked.realPath;
        } catch {
          continue;
        }
      }

      if (isDir) {
        if (shouldSkipDir(dirent.name, entryRel)) continue;
        entries.push({
          name: dirent.name,
          path: entryRel,
          type: 'dir',
          size: 0,
          ext: ''
        });
        if (current.depth + 1 < effectiveMaxDepth) {
          const canonical = resolvedDirReal || await realpath(fullPath).catch(() => fullPath);
          if (!visitedDirs.has(canonical)) {
            visitedDirs.add(canonical);
            queue.push({ abs: fullPath, depth: current.depth + 1 });
          }
        }
      } else if (isFile) {
        let size = 0;
        try {
          const fileStat = await stat(fullPath);
          size = fileStat.size;
        } catch {
          continue;
        }
        entries.push({
          name: dirent.name,
          path: entryRel,
          type: 'file',
          size,
          ext: path.extname(dirent.name).toLowerCase()
        });
      }
    }
  }

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.path.localeCompare(b.path);
  });

  return {
    root: rootAbs,
    path: normalizedRel,
    entries
  };
}

/**
 * 2. Read a workspace text file safely (binary detection, size cap, CRLF -> LF).
 * Strictly rejects path traversal outside `root`.
 *
 * @param {string} root
 * @param {string} relPath
 * @param {{ maxBytes?: number }} [options]
 * @returns {Promise<{ path: string, name: string, ext: string, size: number, lineCount: number, content: string, truncated: boolean, isBinary: boolean }>}
 */
export async function readWorkspaceFile(root, relPath, { maxBytes = DEFAULT_MAX_FILE_BYTES } = {}) {
  const { targetAbs, relPath: normalizedRel } = await resolveSafeWorkspacePath(
    root,
    relPath,
    { allowEmpty: false }
  );

  let info;
  try {
    info = await stat(targetAbs);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw createWorkbenchError(`File not found: ${normalizedRel}`, 'ENOENT', 404);
    }
    throw err;
  }

  if (info.isDirectory()) {
    throw createWorkbenchError(`Cannot read directory as file: ${normalizedRel}`, 'EISDIR', 400);
  }
  if (!info.isFile()) {
    throw createWorkbenchError(`Path is not a regular file: ${normalizedRel}`, 'EINVAL', 400);
  }

  const effectiveMaxBytes = clampInt(maxBytes, DEFAULT_MAX_FILE_BYTES, 1, 10 * 1024 * 1024);
  const name = path.basename(targetAbs);
  const ext = path.extname(name).toLowerCase();
  const readLength = Math.min(info.size, Math.max(effectiveMaxBytes, BINARY_PROBE_BYTES));

  if (readLength === 0) {
    return {
      path: normalizedRel,
      name,
      ext,
      size: info.size,
      mtimeMs: info.mtimeMs,
      lineCount: 0,
      content: '',
      truncated: false,
      isBinary: false
    };
  }

  const handle = await open(targetAbs, 'r');
  try {
    const buffer = Buffer.allocUnsafe(readLength);
    let offset = 0;
    while (offset < readLength) {
      const { bytesRead } = await handle.read(buffer, offset, readLength - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const filled = buffer.subarray(0, offset);

    if (hasNullByte(filled, offset)) {
      return {
        path: normalizedRel,
        name,
        ext,
        size: info.size,
        lineCount: 0,
        content: '',
        truncated: false,
        isBinary: true
      };
    }

    const truncated = info.size > effectiveMaxBytes;
    const rawContent = decodeUtf8Bounded(filled, effectiveMaxBytes);
    const content = rawContent.replace(/\r\n/g, '\n');

    return {
      path: normalizedRel,
      name,
      ext,
      size: info.size,
      mtimeMs: Math.round(info.mtimeMs),
      lineCount: countLines(content),
      content,
      truncated,
      isBinary: false
    };
  } finally {
    await handle.close();
  }
}

const DEFAULT_MAX_WRITE_BYTES = 512 * 1024;

/**
 * 2b. Safely save text edits to a workspace file with strict containment,
 * symlink escape protection, size limit, and optional optimistic mtime check.
 *
 * @param {string} root
 * @param {string} relPath
 * @param {string} content
 * @param {{ expectedMtimeMs?: number | null, maxBytes?: number }} [options]
 */
export async function writeWorkspaceFile(
  root,
  relPath,
  content,
  { expectedMtimeMs = null, maxBytes = DEFAULT_MAX_WRITE_BYTES } = {}
) {
  if (typeof content !== 'string') {
    throw createWorkbenchError('content must be a string', 'EINVAL', 400);
  }
  const byteLen = Buffer.byteLength(content, 'utf8');
  const limit = clampInt(maxBytes, DEFAULT_MAX_WRITE_BYTES, 1, 2 * 1024 * 1024);
  if (byteLen > limit) {
    throw createWorkbenchError(`File exceeds write limit (${limit} bytes)`, 'EFBIG', 413);
  }

  const { targetAbs, relPath: normalizedRel } = await resolveSafeWorkspacePath(
    root,
    relPath,
    { allowEmpty: false }
  );

  let existingInfo = null;
  try {
    existingInfo = await stat(targetAbs);
    if (existingInfo.isDirectory()) {
      throw createWorkbenchError(`Cannot write to directory: ${normalizedRel}`, 'EISDIR', 400);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (
    expectedMtimeMs !== null &&
    expectedMtimeMs !== undefined &&
    Number.isFinite(Number(expectedMtimeMs)) &&
    existingInfo
  ) {
    const currentMtime = Math.round(existingInfo.mtimeMs);
    if (Math.abs(currentMtime - Math.round(Number(expectedMtimeMs))) > 2) {
      throw createWorkbenchError(
        `File modified externally since last read: ${normalizedRel}`,
        'FILE_CONFLICT',
        409
      );
    }
  }

  await mkdir(path.dirname(targetAbs), { recursive: true });
  await writeFile(targetAbs, content, 'utf8');
  const nextInfo = await stat(targetAbs);
  const normalized = content.replace(/\r\n/g, '\n');

  return {
    ok: true,
    path: normalizedRel,
    name: path.basename(targetAbs),
    ext: path.extname(targetAbs).toLowerCase(),
    size: nextInfo.size,
    mtimeMs: Math.round(nextInfo.mtimeMs),
    lineCount: countLines(normalized),
    content: normalized,
    truncated: false,
    isBinary: false
  };
}

/**
 * 3. Fast case-insensitive substring search across workspace text files.
 * Uses ripgrep (`rg --json`) when available, falling back to a bounded pure-JS scan.
 *
 * @param {string} root
 * @param {string} query
 * @param {{ limit?: number, maxFileBytes?: number, maxFilesScanned?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ query: string, matches: Array<{ path: string, line: number, text: string }> }>}
 */
export async function searchWorkspace(
  root,
  query,
  { limit = 60, maxFileBytes = DEFAULT_MAX_SEARCH_FILE_BYTES, maxFilesScanned = 4000, signal } = {}
) {
  const { rootAbs, rootReal } = await resolveSafeWorkspacePath(root, '', { allowEmpty: true });
  const cleanQuery = String(query ?? '');
  if (!cleanQuery.trim()) {
    return { query: '', matches: [] };
  }

  const effectiveLimit = clampInt(limit, 60, 1, 500);
  const effectiveMaxFileBytes = clampInt(maxFileBytes, DEFAULT_MAX_SEARCH_FILE_BYTES, 1, 2 * 1024 * 1024);
  const effectiveMaxFiles = clampInt(maxFilesScanned, 4000, 50, 50_000);
  const needleLower = cleanQuery.toLowerCase();

  // Fast path: async ripgrep JSON search when `rg` binary is available and query is single-line.
  const rgBin = !cleanQuery.includes('\n') && !cleanQuery.includes('\r') ? findRipgrepBinary() : null;
  if (rgBin && !signal?.aborted) {
    try {
      const globArgs = [];
      for (const dir of IGNORED_DIRS) {
        globArgs.push('--glob', `!${dir}/**`);
      }
      globArgs.push('--glob', '!desktop/node_modules/**');
      const rgArgs = [
        '--json',
        '--fixed-strings',
        '--ignore-case',
        '--hidden',
        '--no-ignore',
        '--max-filesize',
        String(effectiveMaxFileBytes),
        '--no-messages',
        ...globArgs,
        '--',
        cleanQuery,
        '.'
      ];
      let stdout = '';
      try {
        const res = await execFileAsync(rgBin, rgArgs, {
          cwd: rootAbs,
          timeout: 8_000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          signal
        });
        stdout = res.stdout || '';
      } catch (err) {
        if (err?.code === 1) {
          // ripgrep exits with 1 when no matches were found.
          return { query: cleanQuery, matches: [] };
        }
        throw err;
      }

      /** @type {Array<{ path: string, line: number, text: string }>} */
      const rgMatches = [];
      for (const rawLine of stdout.split(/\r?\n/)) {
        if (!rawLine) continue;
        let evt;
        try { evt = JSON.parse(rawLine); } catch { continue; }
        if (evt?.type !== 'match') continue;
        const rawFile = evt.data?.path?.text;
        const lineNum = Number(evt.data?.line_number);
        const lineText = evt.data?.lines?.text ?? '';
        if (!rawFile || !Number.isFinite(lineNum)) continue;
        const relPosix = toPosixPath(rawFile).replace(/^\.\//, '');
        if (!relPosix || relPosix.startsWith('..') || path.isAbsolute(relPosix)) continue;
        rgMatches.push({
          path: relPosix,
          line: lineNum,
          text: formatMatchLine(lineText.replace(/\r?\n$/, ''), needleLower)
        });
        if (rgMatches.length >= effectiveLimit) break;
      }
      return { query: cleanQuery, matches: rgMatches };
    } catch {
      // Fall back cleanly to bounded pure-JS scan on any ripgrep error/timeout.
    }
  }

  /** @type {Array<{ path: string, line: number, text: string }>} */
  const matches = [];
  const visitedDirs = new Set([rootReal]);
  /** @type {string[]} */
  const queue = [rootAbs];
  let filesScanned = 0;

  while (queue.length > 0 && matches.length < effectiveLimit && filesScanned < effectiveMaxFiles && !signal?.aborted) {
    const dir = queue.shift();
    if (!dir) continue;

    /** @type {import('node:fs').Dirent[]} */
    let dirents;
    try {
      dirents = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      if (matches.length >= effectiveLimit || filesScanned >= effectiveMaxFiles || signal?.aborted) break;

      const fullPath = path.join(dir, dirent.name);
      const relPosix = toPosixPath(path.relative(rootAbs, fullPath));

      let isDir = dirent.isDirectory();
      let isFile = dirent.isFile();
      let resolvedDirReal = null;

      if (dirent.isSymbolicLink()) {
        const checked = await checkSymlinkTarget(fullPath, rootReal);
        if (!checked.safe) continue;
        try {
          const linkStat = await stat(fullPath);
          isDir = linkStat.isDirectory();
          isFile = linkStat.isFile();
          resolvedDirReal = checked.realPath;
        } catch {
          continue;
        }
      }

      if (isDir) {
        if (shouldSkipDir(dirent.name, relPosix)) continue;
        const canonical = resolvedDirReal || await realpath(fullPath).catch(() => fullPath);
        if (!visitedDirs.has(canonical)) {
          visitedDirs.add(canonical);
          queue.push(fullPath);
        }
        continue;
      }

      if (!isFile) continue;
      filesScanned += 1;

      try {
        const info = await stat(fullPath);
        if (info.size === 0 || info.size > effectiveMaxFileBytes) continue;

        const buf = await readFile(fullPath);
        if (hasNullByte(buf)) continue;

        const content = buf.toString('utf8').replace(/\r\n/g, '\n');
        if (!content.toLowerCase().includes(needleLower)) continue;

        const lines = content.split('\n');
        for (let i = 0; i < lines.length && matches.length < effectiveLimit; i += 1) {
          const line = lines[i];
          if (line.toLowerCase().includes(needleLower)) {
            matches.push({
              path: relPosix,
              line: i + 1,
              text: formatMatchLine(line, needleLower)
            });
          }
        }
      } catch {
        // Skip unreadable files gracefully.
      }
    }
  }

  return {
    query: cleanQuery,
    matches
  };
}

/**
 * 4. Retrieve Git branch, ahead/behind counts, and working tree status.
 * Never throws when Git is missing or `root` is not a Git repository.
 *
 * @param {string} root
 * @param {string} [gitPath]
 * @returns {Promise<{ isRepo: boolean, branch: string, ahead: number, behind: number, changes: Array<{ path: string, status: string, indexStatus: string, workTreeStatus: string }> }>}
 */
export async function getGitOverview(root, gitPath) {
  const empty = {
    isRepo: false,
    branch: '',
    ahead: 0,
    behind: 0,
    changes: []
  };

  let rootAbs;
  try {
    rootAbs = path.resolve(root);
  } catch {
    return empty;
  }

  const gitExecutable = resolveGitExecutable(gitPath);

  let stdout;
  try {
    const result = await execFileAsync(gitExecutable, ['status', '--porcelain=v1', '-b'], {
      cwd: rootAbs,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      windowsHide: true
    });
    stdout = String(result.stdout || '');
  } catch {
    return empty;
  }

  let branch = '';
  let ahead = 0;
  let behind = 0;
  /** @type {Array<{ path: string, status: string, indexStatus: string, workTreeStatus: string }>} */
  const changes = [];

  const lines = stdout.replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    if (!line) continue;

    if (line.startsWith('## ')) {
      const header = line.slice(3).trim();
      const noCommitsMatch = header.match(/^(?:No commits yet|Initial commit) on (.+)$/);
      if (noCommitsMatch) {
        branch = noCommitsMatch[1].trim();
        continue;
      }
      if (header.startsWith('HEAD (no branch)')) {
        branch = 'HEAD';
        continue;
      }
      const bracketMatch = header.match(/\[([^\]]+)\]/);
      if (bracketMatch) {
        const meta = bracketMatch[1];
        const aheadMatch = meta.match(/ahead\s+(\d+)/);
        const behindMatch = meta.match(/behind\s+(\d+)/);
        if (aheadMatch) ahead = Number(aheadMatch[1]);
        if (behindMatch) behind = Number(behindMatch[1]);
      }
      const branchPart = header.replace(/\s*\[[^\]]+\]\s*$/, '');
      branch = branchPart.split('...')[0].trim();
      continue;
    }

    if (line.length < 4) continue;
    const indexStatus = line[0];
    const workTreeStatus = line[1];
    const filePath = cleanGitPath(line.slice(3));
    if (!filePath) continue;

    changes.push({
      path: filePath,
      status: compactGitStatus(indexStatus, workTreeStatus),
      indexStatus,
      workTreeStatus
    });
  }

  return {
    isRepo: true,
    branch,
    ahead,
    behind,
    changes
  };
}

/**
 * 5. Retrieve unified Git diff for a single file (falls back to `--cached` when unstaged is empty)
 * or for the entire repository when `relPath` is empty. Strictly validates `relPath` inside `root`.
 *
 * @param {string} root
 * @param {string} [relPath]
 * @param {string} [gitPath]
 * @returns {Promise<{ path: string, diff: string, truncated: boolean }>}
 */
export async function getGitFileDiff(root, relPath = '', gitPath) {
  const { rootAbs, relPath: normalizedRel } = await resolveSafeWorkspacePath(
    root,
    relPath,
    { allowEmpty: true }
  );

  const gitExecutable = resolveGitExecutable(gitPath);
  const runDiff = async (extraArgs) => {
    const args = ['diff', '--no-color', '--no-ext-diff', ...extraArgs];
    if (normalizedRel) {
      args.push('--', normalizedRel);
    }
    const result = await execFileAsync(gitExecutable, args, {
      cwd: rootAbs,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      windowsHide: true
    });
    return String(result.stdout || '');
  };

  let rawDiff = '';
  try {
    rawDiff = await runDiff([]);
    if (!rawDiff.trim()) {
      rawDiff = await runDiff(['--cached']);
    }
  } catch {
    return {
      path: normalizedRel,
      diff: '',
      truncated: false
    };
  }

  const normalizedDiff = rawDiff.replace(/\r\n/g, '\n');
  const { text, truncated } = truncateUtf8String(normalizedDiff, MAX_DIFF_BYTES);
  return {
    path: normalizedRel,
    diff: text,
    truncated
  };
}

/**
 * 6. Discover workspace skills (`SKILL.md`) and context instruction files (`AGENTS.md`)
 * by reusing our own runtime loaders.
 *
 * @param {string} root
 * @param {{ extraSkillDirs?: string[], stopAtDir?: string }} [options]
 * @returns {Promise<{ skills: Array<{ name: string, description: string, path: string, body: string }>, contextFiles: Array<{ path: string, content: string, size: number }> }>}
 */
export async function listSkillsAndContext(root, { extraSkillDirs = [], stopAtDir } = {}) {
  const rootAbs = path.resolve(root || process.cwd());

  let skills = [];
  try {
    const discovered = discoverSkills(rootAbs, {
      extraDirs: Array.isArray(extraSkillDirs) ? extraSkillDirs : [],
    });
    skills = Array.isArray(discovered)
      ? discovered.map((skill) => ({
          name: String(skill?.name || ''),
          description: String(skill?.description || ''),
          path: String(skill?.path || ''),
          body: String(skill?.body || '')
        }))
      : [];
  } catch {
    skills = [];
  }

  let contextFiles = [];
  try {
    const loaded = await loadContextFiles(rootAbs, {
      ...(stopAtDir ? { stopAtDir } : {}),
    });
    contextFiles = Array.isArray(loaded)
      ? loaded.map((file) => {
          const content = String(file?.content || '');
          return {
            path: String(file?.path || ''),
            content,
            size: Buffer.byteLength(content, 'utf8')
          };
        })
      : [];
  } catch {
    contextFiles = [];
  }

  return {
    skills,
    contextFiles
  };
}

/**
 * 7. Execute a terminal command strictly inside `resolve(root, cwdRel)` using
 * PowerShell on Windows (`sh` elsewhere), with UTF-8 decoding, 128 KB stream caps,
 * timeout handling, and clean child-tree termination on abort/timeout.
 *
 * @param {string} root
 * @param {string} command
 * @param {{ cwdRel?: string, signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<{ command: string, cwd: string, exitCode: number | null, stdout: string, stderr: string, durationMs: number, timedOut: boolean, aborted: boolean }>}
 */
export async function runTerminalCommand(
  root,
  command,
  { cwdRel = '', signal, timeoutMs = 30000 } = {}
) {
  if (typeof command !== 'string' || !command.trim()) {
    throw createWorkbenchError('Command must be a non-empty string.', 'INVALID_COMMAND', 400);
  }

  const { targetAbs: cwdAbs, relPath: normalizedCwdRel } = await resolveSafeWorkspacePath(
    root,
    cwdRel,
    { allowEmpty: true }
  );

  let cwdStat;
  try {
    cwdStat = await stat(cwdAbs);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw createWorkbenchError(`Working directory not found: ${normalizedCwdRel || '.'}`, 'ENOENT', 404);
    }
    throw err;
  }
  if (!cwdStat.isDirectory()) {
    throw createWorkbenchError(`Working directory is not a directory: ${normalizedCwdRel || '.'}`, 'ENOTDIR', 400);
  }

  const effectiveTimeoutMs = clampInt(timeoutMs, 30000, 100, 300_000);
  const startTime = Date.now();

  if (signal?.aborted) {
    return {
      command,
      cwd: cwdAbs,
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
      timedOut: false,
      aborted: true
    };
  }

  const isWin = process.platform === 'win32';
  const shellBin = isWin ? 'powershell.exe' : 'sh';
  const shellArgs = isWin
    ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}; ${command}`]
    : ['-c', command];

  return await new Promise((resolvePromise) => {
    const stdoutState = { text: '', bytes: 0, truncated: false };
    const stderrState = { text: '', bytes: 0, truncated: false };
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');

    let settled = false;
    let timedOut = false;
    let aborted = false;

    const child = spawn(shellBin, shellArgs, {
      cwd: cwdAbs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env
    });

    const onAbort = () => {
      aborted = true;
      terminateProcessTree(child);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child);
    }, effectiveTimeoutMs);
    timer.unref();

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const finish = (exitCode, extraErrorText = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }

      const outTail = stdoutDecoder.end();
      if (outTail) appendBounded(stdoutState, outTail, MAX_TERMINAL_STREAM_BYTES, stdoutDecoder);
      const errTail = stderrDecoder.end();
      if (errTail) appendBounded(stderrState, errTail, MAX_TERMINAL_STREAM_BYTES, stderrDecoder);
      if (extraErrorText) {
        appendBounded(stderrState, extraErrorText, MAX_TERMINAL_STREAM_BYTES, stderrDecoder);
      }

      resolvePromise({
        command,
        cwd: cwdAbs,
        exitCode: typeof exitCode === 'number' ? exitCode : null,
        stdout: stdoutState.text,
        stderr: stderrState.text,
        durationMs: Date.now() - startTime,
        timedOut,
        aborted
      });
    };

    child.stdout?.on('data', (chunk) => {
      appendBounded(stdoutState, chunk, MAX_TERMINAL_STREAM_BYTES, stdoutDecoder);
    });
    child.stderr?.on('data', (chunk) => {
      appendBounded(stderrState, chunk, MAX_TERMINAL_STREAM_BYTES, stderrDecoder);
    });

    child.on('error', (error) => {
      finish(null, error?.message || String(error));
    });
    child.on('close', (code) => {
      finish(code);
    });
  });
}

/**
 * 8. Aggregate telemetry across all assistant messages in a `SessionTree`,
 * tree snapshot `{ entries }`, or raw entries/messages array.
 *
 * @param {import('./session-tree.js').SessionTree | { entries?: Array<any> } | Array<any> | null | undefined} tree
 * @returns {{
 *   turns: number,
 *   assistantCount: number,
 *   totalPromptTokens: number,
 *   totalCompletionTokens: number,
 *   totalTokens: number,
 *   totalCachedTokens: number,
 *   avgTtftMs: number | null,
 *   avgTps: number | null,
 *   cacheHitRate: number | null,
 *   appCacheHits: number,
 *   toolCallsCount: number,
 *   toolCounts: Array<{ name: string, count: number }>,
 *   series: Array<{ index: number, ttftMs: number | null, tps: number | null, cacheRate: number | null, tokens: number, durationMs: number | null, cacheHit: boolean }>
 * }}
 */
export function computeSessionStats(tree) {
  const rawEntries = Array.isArray(tree)
    ? tree
    : Array.isArray(tree?.entries)
      ? tree.entries
      : [];

  let turns = 0;
  let assistantCount = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalTokens = 0;
  let totalCachedTokens = 0;
  let appCacheHits = 0;
  let toolCallsCount = 0;

  /** @type {number[]} */
  const ttftValues = [];
  /** @type {number[]} */
  const tpsValues = [];
  /** @type {Map<string, number>} */
  const toolCountMap = new Map();
  /** @type {Array<{ index: number, ttftMs: number | null, tps: number | null, cacheRate: number | null, tokens: number, durationMs: number | null, cacheHit: boolean }>} */
  const series = [];

  for (const entry of rawEntries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'session' || entry.type === 'label' || entry.type === 'compaction' || entry.type === 'branch_summary' || entry.type === 'custom') {
      continue;
    }

    const msg = entry.type === 'message' ? entry.message : entry;
    if (!msg || typeof msg !== 'object') continue;

    if (msg.role === 'user') {
      turns += 1;
      continue;
    }

    if (msg.role !== 'assistant') continue;
    assistantCount += 1;

    const usage = msg.usage && typeof msg.usage === 'object' ? msg.usage : null;
    const metrics = msg.metrics && typeof msg.metrics === 'object' ? msg.metrics : null;

    const promptTokens = toFiniteNumber(metrics?.promptTokens ?? usage?.promptTokens);
    const completionTokens = toFiniteNumber(metrics?.completionTokens ?? usage?.completionTokens);
    const explicitTotal = toFiniteNumber(metrics?.totalTokens ?? usage?.totalTokens);
    const cachedTokens = toFiniteNumber(
      metrics?.cachedTokens ??
      metrics?.cacheReadTokens ??
      usage?.cachedTokens ??
      usage?.cacheReadTokens
    );

    const msgTotalTokens = explicitTotal !== null
      ? Math.max(0, explicitTotal)
      : Math.max(0, (promptTokens ?? 0) + (completionTokens ?? 0));

    if (promptTokens !== null && promptTokens > 0) totalPromptTokens += promptTokens;
    if (completionTokens !== null && completionTokens > 0) totalCompletionTokens += completionTokens;
    totalTokens += msgTotalTokens;
    if (cachedTokens !== null && cachedTokens > 0) totalCachedTokens += cachedTokens;

    const cacheHit = Boolean(msg.cacheHit || metrics?.cacheHit);
    if (cacheHit) {
      appCacheHits += 1;
    }

    const ttftRaw = toFiniteNumber(metrics?.ttftMs);
    const ttftMs = ttftRaw !== null && ttftRaw >= 0 ? round1(ttftRaw) : null;
    if (ttftMs !== null) ttftValues.push(ttftMs);

    const tpsRaw = toFiniteNumber(metrics?.tps);
    const tps = tpsRaw !== null && tpsRaw >= 0 ? round1(tpsRaw) : null;
    if (tps !== null) tpsValues.push(tps);

    const durationRaw = toFiniteNumber(metrics?.durationMs);
    const durationMs = durationRaw !== null && durationRaw >= 0 ? Math.round(durationRaw) : null;

    /** @type {number | null} */
    let cacheRate = null;
    if (cacheHit) {
      cacheRate = 100;
    } else {
      const explicitRate = toFiniteNumber(metrics?.cacheRate);
      if (explicitRate !== null && explicitRate >= 0) {
        cacheRate = Math.min(100, round1(explicitRate));
      } else if (promptTokens !== null && promptTokens > 0 && cachedTokens !== null && cachedTokens >= 0) {
        cacheRate = Math.min(100, round1((cachedTokens / promptTokens) * 100));
      }
    }

    if (Array.isArray(msg.toolCalls)) {
      for (const call of msg.toolCalls) {
        const toolName = String(call?.name || call?.function?.name || 'unknown_tool');
        toolCallsCount += 1;
        toolCountMap.set(toolName, (toolCountMap.get(toolName) || 0) + 1);
      }
    }

    series.push({
      index: assistantCount,
      ttftMs,
      tps,
      cacheRate,
      tokens: msgTotalTokens,
      durationMs,
      cacheHit
    });
  }

  const avgTtftMs = ttftValues.length > 0
    ? round1(ttftValues.reduce((sum, v) => sum + v, 0) / ttftValues.length)
    : null;
  const avgTps = tpsValues.length > 0
    ? round1(tpsValues.reduce((sum, v) => sum + v, 0) / tpsValues.length)
    : null;

  /** @type {number | null} */
  let cacheHitRate = null;
  if (totalPromptTokens > 0) {
    cacheHitRate = Math.min(100, round1((totalCachedTokens / totalPromptTokens) * 100));
  } else if (appCacheHits > 0 && assistantCount > 0) {
    cacheHitRate = Math.min(100, round1((appCacheHits / assistantCount) * 100));
  }

  const toolCounts = [...toolCountMap.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.name.localeCompare(b.name)));

  return {
    turns,
    assistantCount,
    totalPromptTokens,
    totalCompletionTokens,
    totalTokens,
    totalCachedTokens,
    avgTtftMs,
    avgTps,
    cacheHitRate,
    appCacheHits,
    toolCallsCount,
    toolCounts,
    series
  };
}
