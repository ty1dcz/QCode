import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_PROJECT_DOC_MAX_BYTES = 32768;

const PRIMARY_CONTEXT_CANDIDATES = ['AGENTS.override.md', 'AGENTS.md'];
const LEGACY_EXTRA_CANDIDATES = [path.join('.pi', 'AGENTS.md')];
const TRUNCATION_NOTICE = '[truncated: project_doc_max_bytes exceeded]';
const TRUNCATION_SUFFIX = `\n${TRUNCATION_NOTICE}`;
const HUGE_FILE_THRESHOLD_BYTES = 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * @typedef {Object} ContextFile
 * @property {string} path
 * @property {string} dir
 * @property {string} content
 * @property {boolean} [truncated]
 */

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function hasNullByte(value) {
  return typeof value === 'string' && value.includes('\0');
}

/**
 * @param {string} targetPath
 * @returns {string}
 */
function normalizeFsPath(targetPath) {
  let resolved = path.resolve(String(targetPath || ''));
  if (process.platform === 'win32') {
    if (/^\\\\\?\\[a-zA-Z]:$/.test(resolved)) resolved = `${resolved}\\`;
    else if (/^\\\\\?\\[a-zA-Z]:[\\/]/.test(resolved)) resolved = resolved.slice(4);
    if (/^[a-zA-Z]:$/.test(resolved)) resolved = `${resolved}\\`;
    return resolved.toLowerCase();
  }
  return resolved;
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function sameFsPath(a, b) {
  return normalizeFsPath(a) === normalizeFsPath(b);
}

/**
 * Check whether `candidatePath` is equal to or contained within `rootPath`.
 * @param {string} rootPath
 * @param {string} candidatePath
 * @returns {boolean}
 */
function isInsideOrEqual(rootPath, candidatePath) {
  const normRoot = normalizeFsPath(rootPath);
  const normCandidate = normalizeFsPath(candidatePath);
  if (normRoot === normCandidate) return true;
  const rel = path.relative(normRoot, normCandidate);
  if (!rel) return true;
  if (path.isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) return false;
  if (process.platform === 'win32' && rel.startsWith('../')) return false;
  return true;
}

/**
 * @param {string} targetPath
 * @returns {string | null}
 */
function safeRealpath(targetPath) {
  if (!targetPath || hasNullByte(targetPath)) return null;
  try {
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * @param {string} targetPath
 * @returns {import('node:fs').Stats | null}
 */
function safeLstat(targetPath) {
  if (!targetPath || hasNullByte(targetPath)) return null;
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * @param {string} targetPath
 * @returns {import('node:fs').Stats | null}
 */
function safeStat(targetPath) {
  if (!targetPath || hasNullByte(targetPath)) return null;
  try {
    return statSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * @param {string} targetPath
 * @returns {boolean}
 */
function pathExistsSync(targetPath) {
  if (!targetPath || hasNullByte(targetPath)) return false;
  try {
    return existsSync(targetPath);
  } catch {
    return false;
  }
}

/**
 * Normalize the byte budget option.
 * @param {number | undefined} maxBytes
 * @returns {number}
 */
function resolveMaxBytes(maxBytes) {
  if (typeof maxBytes === 'number' && Number.isFinite(maxBytes)) {
    return Math.max(0, Math.floor(maxBytes));
  }
  return DEFAULT_PROJECT_DOC_MAX_BYTES;
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes without splitting any
 * multi-byte UTF-8 sequence or UTF-16 surrogate pair.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8(text, maxBytes) {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;

  const buf = Buffer.from(text, 'utf8');
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Trim trailing incomplete UTF-8 lead/continuation bytes from a raw byte buffer slice.
 * @param {Buffer} buf
 * @returns {Buffer}
 */
function trimIncompleteUtf8Tail(buf) {
  let end = buf.length;
  if (end === 0) return buf;
  let i = end - 1;
  let contCount = 0;
  while (i >= 0 && (buf[i] & 0xc0) === 0x80) {
    contCount += 1;
    i -= 1;
  }
  if (i < 0) return buf.subarray(0, 0);
  const lead = buf[i];
  let expectedLen = 1;
  if ((lead & 0x80) === 0) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return buf.subarray(0, i);

  const actualLen = 1 + contCount;
  if (actualLen < expectedLen) {
    return buf.subarray(0, i);
  }
  return buf;
}

/**
 * Check whether an ASCII/UTF-8 byte is whitespace for leading-whitespace skipping.
 * @param {number} byte
 * @returns {boolean}
 */
function isAsciiWhitespace(byte) {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x0b || byte === 0x0c;
}

/**
 * Read a file as UTF-8, bounding memory usage when a file is far larger than the
 * remaining budget.
 * @param {string} filePath
 * @param {number} fileSize
 * @param {number} maxBytes
 * @returns {Promise<{ content: string, wasCut: boolean }>}
 */
async function readUtf8Bounded(filePath, fileSize, maxBytes) {
  const fullReadLimit = Math.max(maxBytes * 2, HUGE_FILE_THRESHOLD_BYTES);
  if (fileSize <= fullReadLimit) {
    const content = await readFile(filePath, 'utf8');
    return { content, wasCut: false };
  }

  const targetCaptureBytes = maxBytes + 8;
  /** @type {Array<Buffer>} */
  const chunks = [];
  let captured = 0;
  let started = false;
  let wasCut = false;
  let offset = 0;
  const fd = openSync(filePath, 'r');
  try {
    const scratch = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    while (offset < fileSize) {
      const bytesRead = readSync(fd, scratch, 0, scratch.length, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;

      let sliceStart = 0;
      if (!started) {
        while (sliceStart < bytesRead && isAsciiWhitespace(scratch[sliceStart])) {
          sliceStart += 1;
        }
        if (sliceStart >= bytesRead) continue;
        started = true;
      }

      const available = bytesRead - sliceStart;
      const needed = targetCaptureBytes - captured;
      if (available >= needed) {
        const copy = Buffer.from(scratch.subarray(sliceStart, sliceStart + needed));
        chunks.push(copy);
        captured += needed;
        if (available > needed || offset < fileSize) {
          wasCut = true;
        }
        break;
      }
      chunks.push(Buffer.from(scratch.subarray(sliceStart, bytesRead)));
      captured += available;
    }
  } finally {
    closeSync(fd);
  }

  if (chunks.length === 0) {
    return { content: '', wasCut: false };
  }
  const combined = Buffer.concat(chunks);
  const safeBuf = wasCut ? trimIncompleteUtf8Tail(combined) : combined;
  return { content: safeBuf.toString('utf8'), wasCut };
}

/**
 * Format truncated instruction content with Codex's truncation notice while
 * honoring `remainingBytes` whenever the notice fits.
 * @param {string} content
 * @param {number} remainingBytes
 * @returns {string}
 */
function formatTruncatedContent(content, remainingBytes) {
  const suffixBytes = Buffer.byteLength(TRUNCATION_SUFFIX, 'utf8');
  const noticeBytes = Buffer.byteLength(TRUNCATION_NOTICE, 'utf8');
  if (remainingBytes > suffixBytes) {
    const head = truncateUtf8(content, remainingBytes - suffixBytes).trimEnd();
    return head ? `${head}${TRUNCATION_SUFFIX}` : TRUNCATION_NOTICE;
  }
  if (remainingBytes >= noticeBytes) {
    return TRUNCATION_NOTICE;
  }
  const head = truncateUtf8(content, remainingBytes).trimEnd();
  return head ? `${head}${TRUNCATION_SUFFIX}` : TRUNCATION_NOTICE;
}

/**
 * Check whether an entry file contains any non-whitespace content without
 * reading huge files into memory.
 * @param {{ realPath: string, size: number }} entry
 * @returns {Promise<boolean>}
 */
async function hasNonWhitespaceContent(entry) {
  if (entry.size <= 0) return false;
  if (entry.size > 4096) return true;
  try {
    const text = await readFile(entry.realPath, 'utf8');
    return text.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Resolve the starting directory inside `rootReal` for `targetPath`, rejecting
 * null bytes, `..` traversal, and escaping symlinks.
 * @param {string} rootAbs
 * @param {string} rootReal
 * @param {string | undefined} targetPath
 * @returns {string | null}
 */
function resolveTargetDirInsideRoot(rootAbs, rootReal, targetPath) {
  if (targetPath === undefined || targetPath === null || targetPath === '') {
    return rootReal;
  }
  if (typeof targetPath !== 'string' || hasNullByte(targetPath)) {
    return null;
  }

  const targetResolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(rootAbs, targetPath);

  if (!isInsideOrEqual(rootAbs, targetResolved) && !isInsideOrEqual(rootReal, targetResolved)) {
    return null;
  }

  let probe = targetResolved;
  let isOriginalTarget = true;
  while (isInsideOrEqual(rootAbs, probe) || isInsideOrEqual(rootReal, probe)) {
    const lstat = safeLstat(probe);
    if (lstat) {
      const probeReal = safeRealpath(probe);
      if (!probeReal || !isInsideOrEqual(rootReal, probeReal)) {
        return null;
      }
      const stat = safeStat(probeReal);
      if (!stat) return null;
      if (stat.isDirectory()) {
        return probeReal;
      }
      if (isOriginalTarget && stat.isFile()) {
        const parentReal = path.dirname(probeReal);
        return isInsideOrEqual(rootReal, parentReal) ? parentReal : null;
      }
      return null;
    }

    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
    isOriginalTarget = false;
  }

  return null;
}

/**
 * Resolve a single candidate instruction file safely inside `boundaryReal`.
 * @param {string} currentDir
 * @param {string} relName
 * @param {string} boundaryReal
 * @returns {{ path: string, realPath: string, dir: string, size: number } | null}
 */
function resolveCandidateFile(currentDir, relName, boundaryReal) {
  if (hasNullByte(relName)) return null;
  const candidate = path.join(currentDir, relName);
  const lstat = safeLstat(candidate);
  if (!lstat) return null;

  const candidateReal = safeRealpath(candidate);
  if (!candidateReal || !isInsideOrEqual(boundaryReal, candidateReal)) {
    return null;
  }

  const stat = safeStat(candidateReal);
  if (!stat || !stat.isFile()) {
    return null;
  }

  return {
    path: candidate,
    realPath: candidateReal,
    dir: currentDir,
    size: stat.size
  };
}

/**
 * Read candidate instruction entries in `root -> leaf` order while enforcing
 * deduplication and cumulative UTF-8 byte budget.
 * @param {Array<{ path: string, realPath: string, dir: string, size: number }>} entries
 * @param {number} maxBytes
 * @returns {Promise<Array<ContextFile>>}
 */
async function readContextEntries(entries, maxBytes) {
  const budget = resolveMaxBytes(maxBytes);
  if (budget <= 0 || entries.length === 0) return [];

  let remainingBytes = budget;
  /** @type {Array<ContextFile>} */
  const results = [];
  const seenPaths = new Set();

  for (const entry of entries) {
    const dedupeKey = normalizeFsPath(entry.realPath);
    if (seenPaths.has(dedupeKey)) continue;
    seenPaths.add(dedupeKey);

    if (remainingBytes <= 0) {
      if (await hasNonWhitespaceContent(entry)) {
        results.push({
          path: entry.path,
          dir: entry.dir,
          content: TRUNCATION_NOTICE,
          truncated: true
        });
        break;
      }
      continue;
    }

    let raw;
    try {
      raw = await readUtf8Bounded(entry.realPath, entry.size, remainingBytes);
    } catch {
      continue;
    }

    const content = raw.content.trim();
    if (!content) continue;

    const contentBytes = Buffer.byteLength(content, 'utf8');
    if (!raw.wasCut && contentBytes <= remainingBytes) {
      results.push({
        path: entry.path,
        dir: entry.dir,
        content
      });
      remainingBytes -= contentBytes;
      continue;
    }

    results.push({
      path: entry.path,
      dir: entry.dir,
      content: formatTruncatedContent(content, remainingBytes),
      truncated: true
    });
    remainingBytes = 0;
    break;
  }

  return results;
}

/**
 * Hierarchically load Codex-style scoped instructions walking from `workspaceRoot`
 * (or the detected `.git` root inside `workspaceRoot`, never escaping `workspaceRoot`)
 * down to `targetPath`.
 *
 * Per directory, reads at most one file with `AGENTS.override.md` taking strict
 * precedence over `AGENTS.md`, enforcing a cumulative UTF-8 byte budget.
 * @param {string} workspaceRoot
 * @param {string} [targetPath]
 * @param {Object} [options]
 * @param {number} [options.maxBytes]
 * @param {boolean} [options.stopAtGitRoot]
 * @param {string} [options.stopAtDir]
 * @returns {Promise<Array<ContextFile>>}
 */
export async function loadScopedAgentsInstructions(
  workspaceRoot,
  targetPath = workspaceRoot,
  { maxBytes = DEFAULT_PROJECT_DOC_MAX_BYTES, stopAtGitRoot = true, stopAtDir } = {}
) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot || hasNullByte(workspaceRoot)) {
    return [];
  }
  const budget = resolveMaxBytes(maxBytes);
  if (budget <= 0) return [];

  const rootAbs = path.resolve(workspaceRoot);
  const rootReal = safeRealpath(rootAbs);
  if (!rootReal) return [];

  const targetDirReal = resolveTargetDirInsideRoot(rootAbs, rootReal, targetPath);
  if (!targetDirReal) return [];

  let stopBoundaryReal = null;
  if (typeof stopAtDir === 'string' && stopAtDir) {
    if (hasNullByte(stopAtDir)) return [];
    const resolvedStop = path.resolve(stopAtDir);
    stopBoundaryReal = safeRealpath(resolvedStop) || resolvedStop;
  }

  /** @type {Array<{ path: string, realPath: string, dir: string, size: number }>} */
  const leafToRoot = [];
  let currentDir = targetDirReal;

  while (isInsideOrEqual(rootReal, currentDir)) {
    for (const relName of PRIMARY_CONTEXT_CANDIDATES) {
      const candidate = resolveCandidateFile(currentDir, relName, rootReal);
      if (candidate) {
        leafToRoot.push(candidate);
        break;
      }
    }

    if (sameFsPath(currentDir, rootReal)) break;
    if (stopBoundaryReal && sameFsPath(currentDir, stopBoundaryReal)) break;
    if (stopAtGitRoot && pathExistsSync(path.join(currentDir, '.git'))) break;

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir || !isInsideOrEqual(rootReal, parentDir)) break;
    currentDir = parentDir;
  }

  leafToRoot.reverse();
  return readContextEntries(leafToRoot, budget);
}

/**
 * Discover `AGENTS.override.md`, `AGENTS.md`, and (in legacy upward mode when no
 * `AGENTS.override.md` is present) `.pi/AGENTS.md` files.
 *
 * When `cwd` is provided, delegates to strict hierarchical Codex scoping bounded
 * inside `workspaceRoot`. When `cwd` is omitted, preserves upward walking from
 * `workspaceRoot` stopping at `.git` or `stopAtDir`, ordered root -> leaf.
 * @param {string} workspaceRoot
 * @param {Object} [options]
 * @param {string} [options.cwd]
 * @param {number} [options.maxBytes]
 * @param {boolean} [options.stopAtGitRoot]
 * @param {string} [options.stopAtDir]
 * @returns {Promise<Array<ContextFile>>}
 */
export async function loadContextFiles(
  workspaceRoot,
  { cwd, maxBytes = DEFAULT_PROJECT_DOC_MAX_BYTES, stopAtGitRoot = true, stopAtDir } = {}
) {
  if (cwd !== undefined && cwd !== null && cwd !== '') {
    return loadScopedAgentsInstructions(workspaceRoot, cwd, {
      maxBytes,
      stopAtGitRoot,
      stopAtDir
    });
  }

  if (typeof workspaceRoot === 'string' && hasNullByte(workspaceRoot)) {
    return [];
  }
  if (typeof stopAtDir === 'string' && hasNullByte(stopAtDir)) {
    return [];
  }

  const budget = resolveMaxBytes(maxBytes);
  if (budget <= 0) return [];

  const startDir = path.resolve(workspaceRoot || process.cwd());
  const stopBoundary = stopAtDir ? path.resolve(stopAtDir) : null;
  const stopBoundaryReal = stopBoundary ? safeRealpath(stopBoundary) || stopBoundary : null;
  /** @type {Array<Array<{ path: string, realPath: string, dir: string, size: number }>>} */
  const levels = [];

  let currentDir = startDir;
  while (true) {
    const currentDirReal = safeRealpath(currentDir);
    const levelBoundary = stopBoundaryReal && currentDirReal && isInsideOrEqual(stopBoundaryReal, currentDirReal)
      ? stopBoundaryReal
      : currentDirReal;

    /** @type {Array<{ path: string, realPath: string, dir: string, size: number }>} */
    const levelEntries = [];
    if (levelBoundary) {
      let overrideMatched = false;
      for (const relName of PRIMARY_CONTEXT_CANDIDATES) {
        const candidate = resolveCandidateFile(currentDir, relName, levelBoundary);
        if (candidate) {
          levelEntries.push(candidate);
          overrideMatched = relName === 'AGENTS.override.md';
          break;
        }
      }

      if (!overrideMatched) {
        for (const relName of LEGACY_EXTRA_CANDIDATES) {
          const candidate = resolveCandidateFile(currentDir, relName, levelBoundary);
          if (candidate) {
            levelEntries.push(candidate);
          }
        }
      }
    }

    if (levelEntries.length) {
      levels.push(levelEntries);
    }

    if (stopBoundary && sameFsPath(currentDir, stopBoundary)) {
      break;
    }

    if (stopAtGitRoot && pathExistsSync(path.join(currentDir, '.git'))) {
      break;
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) break;
    currentDir = parentDir;
  }

  // Reverse directories so output is ordered root -> leaf while keeping AGENTS.md before .pi/AGENTS.md.
  levels.reverse();
  return readContextEntries(levels.flat(), budget);
}

/**
 * Escape text content for safe inclusion inside XML elements.
 * @param {unknown} value
 * @returns {string}
 */
function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Format runtime environment metadata as a concise Codex-style
 * `<environment_context>` XML block, omitting undefined/null/empty fields.
 * @param {Object} [options]
 * @param {string} [options.cwd]
 * @param {string} [options.shell]
 * @param {string} [options.platform]
 * @param {string} [options.approvalPolicy]
 * @param {string} [options.sandboxMode]
 * @param {string} [options.currentDate]
 * @param {string} [options.workspaceName]
 * @param {string} [options.sessionMode]
 * @returns {string}
 */
export function formatEnvironmentContext({
  cwd,
  shell,
  platform,
  approvalPolicy,
  sandboxMode,
  currentDate,
  workspaceName,
  sessionMode
} = {}) {
  const fields = [
    ['cwd', cwd],
    ['workspace_name', workspaceName],
    ['shell', shell],
    ['platform', platform],
    ['session_mode', sessionMode],
    ['approval_policy', approvalPolicy],
    ['sandbox_mode', sandboxMode],
    ['current_date', currentDate]
  ];

  const lines = [];
  for (const [tag, rawValue] of fields) {
    if (rawValue === undefined || rawValue === null) continue;
    const text = String(rawValue).trim();
    if (!text) continue;
    lines.push(`  <${tag}>${escapeXml(text)}</${tag}>`);
  }

  if (lines.length === 0) return '';
  return `<environment_context>\n${lines.join('\n')}\n</environment_context>`;
}

/**
 * Format a single tool into a concise one-line summary for the system prompt.
 * @param {Object} tool
 * @returns {string}
 */
function formatToolSummary(tool) {
  const name = tool?.name || 'unknown';
  const rawDesc = tool?.promptSnippet || tool?.description || '';
  const firstLine = String(rawDesc).split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
  const short = firstLine.length > 140 ? `${firstLine.slice(0, 139).trimEnd()}…` : firstLine;
  return short ? `- ${name}: ${short}` : `- ${name}`;
}

/**
 * Assemble a structured system prompt combining base prompt, workspace context,
 * optional `<environment_context>`, active tool summaries, optional extra sections,
 * and discovered `AGENTS.md` instructions.
 * @param {Object} [options]
 * @param {string} [options.basePrompt]
 * @param {Array<ContextFile>} [options.contextFiles]
 * @param {Array<Object>} [options.tools]
 * @param {string} [options.cwd]
 * @param {string | Object} [options.environmentContext]
 * @param {Array<string | { title?: string, content: string }>} [options.extraSections]
 * @returns {string}
 */
export function assembleSystemPrompt({
  basePrompt = '',
  contextFiles = [],
  tools = [],
  cwd = '',
  environmentContext,
  extraSections = []
} = {}) {
  const sections = [];

  if (basePrompt && String(basePrompt).trim()) {
    sections.push(String(basePrompt).trim());
  }

  if (cwd) {
    sections.push(`## Workspace Context\n- Current working directory: ${cwd}`);
  }

  if (environmentContext) {
    const envBlock = typeof environmentContext === 'string'
      ? environmentContext.trim()
      : typeof environmentContext === 'object'
        ? formatEnvironmentContext(environmentContext)
        : '';
    if (envBlock) {
      sections.push(envBlock);
    }
  }

  if (Array.isArray(tools) && tools.length > 0) {
    const toolLines = tools.map(formatToolSummary);
    sections.push(`## Active Tools\n${toolLines.join('\n')}`);
  }

  if (Array.isArray(extraSections) && extraSections.length > 0) {
    for (const section of extraSections) {
      if (!section) continue;
      if (typeof section === 'string') {
        const trimmed = section.trim();
        if (trimmed) sections.push(trimmed);
      } else if (typeof section === 'object' && section.content) {
        const content = String(section.content).trim();
        if (!content) continue;
        const heading = section.title ? `## ${String(section.title).trim()}\n` : '';
        sections.push(`${heading}${content}`);
      }
    }
  }

  if (Array.isArray(contextFiles) && contextFiles.length > 0) {
    const header = '## Project Instructions (AGENTS.md)\nMore specific directories listed later override earlier ones.';
    const blocks = contextFiles.map((file) => {
      const displayPath = cwd ? path.relative(cwd, file.path) || file.path : file.path;
      return `### ${displayPath}\n${file.content.trim()}`;
    });
    sections.push(`${header}\n\n${blocks.join('\n\n')}`);
  }

  return sections.join('\n\n');
}
