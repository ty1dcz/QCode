// Zero-dependency Unified Diff hunk parser and workspace-safe single-hunk revert/apply patcher.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_DRIFT_WINDOW = 60;

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Create a structured Error with `code` and HTTP-friendly `statusCode`.
 * @param {string} message
 * @param {string} code
 * @param {number} statusCode
 * @returns {Error & { code: string, statusCode: number }}
 */
function createPatchError(message, code, statusCode) {
  const err = /** @type {Error & { code: string, statusCode: number }} */ (new Error(message));
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

/**
 * Strip Windows extended-length path prefix (`\\?\`) when comparing paths.
 * @param {string} rawPath
 * @returns {string}
 */
function stripWinExtendedPrefix(rawPath) {
  let str = String(rawPath ?? '');
  if (process.platform === 'win32') {
    if (/^\\\\\?\\[a-zA-Z]:$/.test(str)) {
      str = `${str.slice(4)}\\`;
    } else if (/^\\\\\?\\[a-zA-Z]:[\\/]/.test(str)) {
      str = str.slice(4);
    }
    if (/^[a-zA-Z]:$/.test(str)) {
      str = `${str}\\`;
    }
  }
  return str;
}

function toPosixPath(p) {
  return String(p ?? '').split(path.sep).join('/');
}

function canonicalForCompare(p) {
  const resolved = path.resolve(stripWinExtendedPrefix(p));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isStrictlyInsideDir(rootCmp, targetCmp) {
  const rel = path.relative(rootCmp, targetCmp);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel);
}

/**
 * Validate `absPath` is strictly inside `workspaceRoot` using both lexical resolution
 * and `realpathSync` symlink checks. Throws 403 `PATH_TRAVERSAL` on escape.
 * @param {string} workspaceRoot
 * @param {string} absPath
 * @returns {{ absPath: string, relPath: string }}
 */
function assertSafeWorkspaceFile(workspaceRoot, absPath) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || workspaceRoot.includes('\0')) {
    throw createPatchError('Workspace root is required.', 'INVALID_PATH', 400);
  }
  if (typeof absPath !== 'string' || !absPath.trim() || absPath.includes('\0')) {
    throw createPatchError('Target file path is required.', 'INVALID_PATH', 400);
  }

  const rootResolved = path.resolve(stripWinExtendedPrefix(workspaceRoot));
  const cleanedTarget = stripWinExtendedPrefix(absPath);
  const candidateResolved = path.isAbsolute(cleanedTarget)
    ? path.resolve(cleanedTarget)
    : path.resolve(rootResolved, cleanedTarget);

  const rootCmp = canonicalForCompare(rootResolved);
  const candidateCmp = canonicalForCompare(candidateResolved);
  if (!isStrictlyInsideDir(rootCmp, candidateCmp)) {
    throw createPatchError(`Path escapes workspace root: ${absPath}`, 'PATH_TRAVERSAL', 403);
  }

  let rootReal;
  try {
    rootReal = fs.realpathSync(rootResolved);
  } catch {
    throw createPatchError(`Workspace root does not exist: ${workspaceRoot}`, 'INVALID_PATH', 400);
  }
  const rootRealCmp = canonicalForCompare(rootReal);

  let targetReal;
  try {
    targetReal = fs.realpathSync(candidateResolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      // Check deepest existing ancestor so symlinks escaping workspace still return 403.
      let cursor = candidateResolved;
      while (isStrictlyInsideDir(rootCmp, canonicalForCompare(cursor))) {
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
        try {
          const parentReal = fs.realpathSync(cursor);
          if (!isStrictlyInsideDir(rootRealCmp, canonicalForCompare(parentReal))) {
            throw createPatchError(`Path escapes workspace root via symlink: ${absPath}`, 'PATH_TRAVERSAL', 403);
          }
          break;
        } catch (parentErr) {
          if (parentErr?.code === 'PATH_TRAVERSAL') throw parentErr;
        }
      }
      throw createPatchError(`Target file does not exist: ${absPath}`, 'FILE_NOT_FOUND', 404);
    }
    throw createPatchError(`Failed to resolve path: ${absPath}`, 'PATH_TRAVERSAL', 403);
  }

  if (!isStrictlyInsideDir(rootRealCmp, canonicalForCompare(targetReal))) {
    throw createPatchError(`Path escapes workspace root via symlink: ${absPath}`, 'PATH_TRAVERSAL', 403);
  }

  const stat = fs.statSync(targetReal);
  if (!stat.isFile()) {
    throw createPatchError(`Target path is not a regular file: ${absPath}`, 'INVALID_PATH', 400);
  }

  const relPath = toPosixPath(path.relative(rootReal, targetReal));
  return { absPath: targetReal, relPath };
}

/**
 * Parse a unified diff string into header metadata and structured hunks.
 * @param {string} unifiedDiff
 * @returns {{ header: string, hunks: Array<{ index: number, header: string, oldStart: number, oldLines: number, newStart: number, newLines: number, lines: string[], additions: number, deletions: number }> }}
 */
export function parseUnifiedDiffHunks(unifiedDiff) {
  if (typeof unifiedDiff !== 'string') {
    throw createPatchError('unifiedDiff must be a string.', 'INVALID_DIFF', 400);
  }

  const normalized = unifiedDiff.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalized.split('\n');
  // Avoid counting the empty element produced by a trailing newline at end of diff text.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  /** @type {string[]} */
  const headerLines = [];
  /** @type {Array<{ index: number, header: string, oldStart: number, oldLines: number, newStart: number, newLines: number, lines: string[], additions: number, deletions: number }>} */
  const hunks = [];

  /** @type {{ index: number, header: string, oldStart: number, oldLines: number, newStart: number, newLines: number, lines: string[], additions: number, deletions: number } | null} */
  let current = null;
  let oldSeen = 0;
  let newSeen = 0;

  for (const line of rawLines) {
    const match = HUNK_HEADER_RE.exec(line);
    if (match) {
      if (current) {
        hunks.push(current);
      }
      const oldStart = Number.parseInt(match[1], 10);
      const oldLines = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      const newStart = Number.parseInt(match[3], 10);
      const newLines = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
      current = {
        index: hunks.length,
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: [],
        additions: 0,
        deletions: 0
      };
      oldSeen = 0;
      newSeen = 0;
      continue;
    }

    if (!current) {
      headerLines.push(line);
      continue;
    }

    // Stop collecting if a new file header starts.
    if (line.startsWith('diff --git ')) {
      hunks.push(current);
      current = null;
      continue;
    }

    if (line.startsWith('\\')) {
      // Preserve `\ No newline at end of file` markers without affecting line counts.
      current.lines.push(line);
      continue;
    }

    const prefix = line[0];
    if (prefix === '+') {
      current.lines.push(line);
      current.additions += 1;
      newSeen += 1;
    } else if (prefix === '-') {
      current.lines.push(line);
      current.deletions += 1;
      oldSeen += 1;
    } else if (prefix === ' ') {
      current.lines.push(line);
      oldSeen += 1;
      newSeen += 1;
    } else if (line === '' && (oldSeen < current.oldLines || newSeen < current.newLines)) {
      // Tolerate empty context lines stripped of their leading space by some diff producers.
      current.lines.push(' ');
      oldSeen += 1;
      newSeen += 1;
    } else {
      hunks.push(current);
      current = null;
    }
  }

  if (current) {
    hunks.push(current);
  }

  return {
    header: headerLines.join('\n'),
    hunks
  };
}

/**
 * Extract pre-change (`-` / context) and post-change (`+` / context) lines plus EOF newline markers.
 * @param {{ lines: string[], oldLines?: number, newLines?: number }} hunk
 */
function extractHunkSides(hunk) {
  if (!hunk || typeof hunk !== 'object' || !Array.isArray(hunk.lines)) {
    throw createPatchError('A valid hunk object with a `lines` array is required.', 'INVALID_HUNK', 400);
  }

  /** @type {string[]} */
  const oldContentLines = [];
  /** @type {string[]} */
  const newContentLines = [];
  let oldNoNewline = false;
  let newNoNewline = false;
  let lastKind = '';
  let additions = 0;
  let deletions = 0;

  for (const rawLine of hunk.lines) {
    if (typeof rawLine !== 'string') {
      throw createPatchError('Hunk lines must be strings.', 'INVALID_HUNK', 400);
    }
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('\\')) {
      if (lastKind === '-') oldNoNewline = true;
      else if (lastKind === '+') newNoNewline = true;
      else if (lastKind === ' ') {
        oldNoNewline = true;
        newNoNewline = true;
      }
      continue;
    }
    const prefix = line[0];
    const body = line.slice(1);
    if (prefix === ' ') {
      oldContentLines.push(body);
      newContentLines.push(body);
      lastKind = ' ';
    } else if (prefix === '-') {
      oldContentLines.push(body);
      deletions += 1;
      lastKind = '-';
    } else if (prefix === '+') {
      newContentLines.push(body);
      additions += 1;
      lastKind = '+';
    } else {
      throw createPatchError(`Invalid hunk line prefix: ${JSON.stringify(line)}`, 'INVALID_HUNK', 400);
    }
  }

  return {
    oldContentLines,
    newContentLines,
    oldNoNewline,
    newNoNewline,
    additions,
    deletions
  };
}

/**
 * Detect dominant EOL style (`\r\n` vs `\n`), line array, and trailing newline state.
 * @param {string} content
 * @returns {{ lines: string[], eol: '\r\n' | '\n', hasTrailingNewline: boolean }}
 */
function splitFileContent(content) {
  const crlfMatches = content.match(/\r\n/g);
  const crlfCount = crlfMatches ? crlfMatches.length : 0;
  const lfOnlyCount = content.replace(/\r\n/g, '').match(/\n/g)?.length ?? 0;
  const eol = crlfCount > 0 && crlfCount >= lfOnlyCount ? '\r\n' : '\n';

  if (content.length === 0) {
    return { lines: [], eol, hasTrailingNewline: false };
  }

  const normalized = content.replace(/\r\n/g, '\n');
  const hasTrailingNewline = normalized.endsWith('\n');
  const body = hasTrailingNewline ? normalized.slice(0, -1) : normalized;
  return {
    lines: body.split('\n'),
    eol,
    hasTrailingNewline
  };
}

/**
 * Check whether `sourceLines` match `fileLines` starting at `startIndex`.
 * @param {string[]} fileLines
 * @param {string[]} sourceLines
 * @param {number} startIndex
 * @returns {boolean}
 */
function matchesAt(fileLines, sourceLines, startIndex) {
  if (startIndex < 0 || startIndex + sourceLines.length > fileLines.length) {
    return false;
  }
  for (let i = 0; i < sourceLines.length; i += 1) {
    if (fileLines[startIndex + i] !== sourceLines[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Locate `sourceLines` within `+/- driftWindow` lines of `expectedIndex`.
 * Rejects ambiguous duplicate matches inside the drift window with 409 `HUNK_MISMATCH`.
 * For empty `sourceLines`, accepts only an exact in-bounds `expectedIndex`.
 * @param {string[]} fileLines
 * @param {string[]} sourceLines
 * @param {number} expectedIndex
 * @param {number} driftWindow
 * @returns {number} Matched 0-based start index, or -1 when diverged.
 */
function findMatchingStart(fileLines, sourceLines, expectedIndex, driftWindow) {
  if (sourceLines.length === 0) {
    if (expectedIndex < 0 || expectedIndex > fileLines.length) {
      return -1;
    }
    return expectedIndex;
  }

  const window = Number.isFinite(Number(driftWindow)) && Number(driftWindow) >= 0
    ? Math.floor(Number(driftWindow))
    : DEFAULT_DRIFT_WINDOW;

  /** @type {number[]} */
  const matches = [];
  if (matchesAt(fileLines, sourceLines, expectedIndex)) {
    matches.push(expectedIndex);
  }

  for (let offset = 1; offset <= window; offset += 1) {
    const before = expectedIndex - offset;
    if (matchesAt(fileLines, sourceLines, before)) {
      matches.push(before);
    }
    const after = expectedIndex + offset;
    if (matchesAt(fileLines, sourceLines, after)) {
      matches.push(after);
    }
  }

  if (matches.length === 0) {
    return -1;
  }
  if (matches.length > 1) {
    throw createPatchError(
      `Ambiguous hunk match: found ${matches.length} identical matches within +/-${window} lines of line ${expectedIndex + 1}.`,
      'HUNK_MISMATCH',
      409
    );
  }
  return matches[0];
}

/**
 * Atomically replace `targetAbs` via same-directory temp file + rename.
 * Preserves existing file permissions.
 * @param {string} targetAbs
 * @param {string} content
 */
function writeFileAtomic(targetAbs, content) {
  const dir = path.dirname(targetAbs);
  const tmpPath = path.join(dir, `.${path.basename(targetAbs)}.${process.pid}.${randomUUID()}.tmp`);
  let mode;
  try {
    mode = fs.statSync(targetAbs).mode;
  } catch {
    mode = undefined;
  }

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'w', mode);
    fs.writeFileSync(fd, content, 'utf8');
    try {
      fs.fsyncSync(fd);
    } catch {
      // Ignore filesystems that do not support fsync on regular files.
    }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, targetAbs);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Apply a single hunk either in `'revert'` mode (post-change -> pre-change)
 * or `'forward'` mode (pre-change -> post-change).
 * @param {{ absPath: string, workspaceRoot: string, hunk: any, mode: 'revert' | 'forward', driftWindow?: number }} params
 */
function applySingleHunk({ absPath, workspaceRoot, hunk, mode, driftWindow = DEFAULT_DRIFT_WINDOW }) {
  const safe = assertSafeWorkspaceFile(workspaceRoot, absPath);
  const sides = extractHunkSides(hunk);

  const isRevert = mode === 'revert';
  const sourceLines = isRevert ? sides.newContentLines : sides.oldContentLines;
  const targetLines = isRevert ? sides.oldContentLines : sides.newContentLines;
  const sourceNoNewline = isRevert ? sides.newNoNewline : sides.oldNoNewline;
  const targetNoNewline = isRevert ? sides.oldNoNewline : sides.newNoNewline;
  const rawStart = Number(isRevert ? hunk.newStart : hunk.oldStart);
  const expectedStartLine = Number.isFinite(rawStart) ? Math.floor(rawStart) : 1;
  const expectedIndex = expectedStartLine === 0 ? 0 : expectedStartLine - 1;

  const original = fs.readFileSync(safe.absPath, 'utf8');
  const { lines: fileLines, eol, hasTrailingNewline } = splitFileContent(original);

  const matchedIndex = findMatchingStart(fileLines, sourceLines, expectedIndex, driftWindow);
  if (matchedIndex === -1) {
    const hunkLabel = hunk.index !== undefined ? `#${hunk.index}` : '';
    throw createPatchError(
      `Hunk ${hunkLabel} mismatch in ${safe.relPath}: content diverged near line ${expectedStartLine}.`,
      'HUNK_MISMATCH',
      409
    );
  }

  const touchedEof = matchedIndex + sourceLines.length === fileLines.length;
  const nextLines = [
    ...fileLines.slice(0, matchedIndex),
    ...targetLines,
    ...fileLines.slice(matchedIndex + sourceLines.length)
  ];

  let nextTrailingNewline = hasTrailingNewline;
  if (nextLines.length === 0) {
    nextTrailingNewline = false;
  } else if (touchedEof) {
    if (targetNoNewline) nextTrailingNewline = false;
    else if (sourceNoNewline) nextTrailingNewline = true;
  }

  const nextContent = nextLines.length === 0
    ? ''
    : `${nextLines.join(eol)}${nextTrailingNewline ? eol : ''}`;

  writeFileAtomic(safe.absPath, nextContent);

  return {
    relPath: safe.relPath,
    hunkIndex: hunk.index ?? 0,
    changedLines: sides.additions + sides.deletions,
    matchedAt: matchedIndex + 1,
    drift: matchedIndex - expectedIndex
  };
}

/**
 * Revert a single unified diff hunk (replaces post-change `+`/context lines with pre-change `-`/context lines).
 * Enforces strict lexical + `realpath` workspace containment, +/- 60 line drift tolerance,
 * CRLF/LF preservation, and atomic write.
 * @param {{ absPath: string, workspaceRoot: string, hunk: any, driftWindow?: number }} params
 * @returns {{ ok: true, relPath: string, hunkIndex: number, linesReverted: number, matchedAt: number, drift: number }}
 */
export function applySingleHunkRevert({ absPath, workspaceRoot, hunk, driftWindow = DEFAULT_DRIFT_WINDOW }) {
  const result = applySingleHunk({ absPath, workspaceRoot, hunk, mode: 'revert', driftWindow });
  return {
    ok: true,
    relPath: result.relPath,
    hunkIndex: result.hunkIndex,
    linesReverted: result.changedLines,
    matchedAt: result.matchedAt,
    drift: result.drift
  };
}

/**
 * Apply/re-apply a single unified diff hunk forward (replaces pre-change `-`/context lines with post-change `+`/context lines).
 * Enforces strict lexical + `realpath` workspace containment, +/- 60 line drift tolerance,
 * CRLF/LF preservation, and atomic write.
 * @param {{ absPath: string, workspaceRoot: string, hunk: any, driftWindow?: number }} params
 * @returns {{ ok: true, relPath: string, hunkIndex: number, linesApplied: number, matchedAt: number, drift: number }}
 */
export function applySingleHunkForward({ absPath, workspaceRoot, hunk, driftWindow = DEFAULT_DRIFT_WINDOW }) {
  const result = applySingleHunk({ absPath, workspaceRoot, hunk, mode: 'forward', driftWindow });
  return {
    ok: true,
    relPath: result.relPath,
    hunkIndex: result.hunkIndex,
    linesApplied: result.changedLines,
    matchedAt: result.matchedAt,
    drift: result.drift
  };
}
