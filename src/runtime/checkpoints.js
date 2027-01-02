// Per-turn file edit checkpoints, pure-JS unified diff generation, and one-click rollback.
// Works on both Git and non-Git projects. Zero external dependencies.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_TURNS_PER_SESSION = 50;
const DEFAULT_CONTEXT_LINES = 3;
const DEFAULT_MAX_DIFF_LINES = 400;
const MAX_LCS_CELLS = 2_000_000;
const BINARY_SNIFF_BYTES = 8 * 1024;
const MAX_LIST_LIMIT = 200;
const MAX_LABEL_CHARS = 200;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL DEFAULT 0,
  workspace_root TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  rolled_back_at TEXT
);
CREATE TABLE IF NOT EXISTS checkpoint_files (
  id TEXT PRIMARY KEY,
  checkpoint_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  action TEXT NOT NULL,
  existed_before INTEGER NOT NULL,
  before_content TEXT,
  after_content TEXT,
  additions INTEGER NOT NULL DEFAULT 0,
  deletions INTEGER NOT NULL DEFAULT 0,
  skipped_reason TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (checkpoint_id) REFERENCES checkpoints(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_session ON checkpoints (session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_checkpoint_files_cp ON checkpoint_files (checkpoint_id);
`;

export const TRACKED_FILE_EDIT_TOOLS = Object.freeze(new Set([
  'write',
  'edit',
  'write_text_file',
  'append_text_file',
  'write_json_file',
  'delete_file',
  'move_file'
]));

function clampNonNegativeInt(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.floor(num));
}

function clampPositiveInt(value, fallback, max = Infinity) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(max, Math.floor(num));
}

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
  return String(p ?? '').replace(/\\/g, '/');
}

function sanitizeHeaderPath(filePath) {
  const cleaned = toPosixPath(filePath || 'file').replace(/[\r\n\x00-\x1f\x7f]/g, '');
  return cleaned || 'file';
}

function isStrictRelativeEscape(rel) {
  return !rel || rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel);
}

function isStrictlyInsideDir(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return !isStrictRelativeEscape(rel);
}

function canonicalForCompare(p) {
  const resolved = path.resolve(stripWinExtendedPrefix(p));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Resolve `targetPath` relative to `workspaceRoot` and verify it is strictly inside
 * `workspaceRoot`, guarding against `..` traversal, cross-drive escapes, and symlinks.
 * @param {string} workspaceRoot
 * @param {string} targetPath
 * @returns {{ ok: true, workspaceRoot: string, absPath: string, relPath: string } | { ok: false, reason: string, absPath?: string }}
 */
function resolveSafeWorkspacePath(workspaceRoot, targetPath) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || workspaceRoot.includes('\0')) {
    return { ok: false, reason: 'invalid_workspace_root' };
  }
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    return { ok: false, reason: 'invalid_path' };
  }

  const rootResolved = path.resolve(stripWinExtendedPrefix(workspaceRoot));
  const cleanedTarget = stripWinExtendedPrefix(targetPath);
  const candidateResolved = path.isAbsolute(cleanedTarget)
    ? path.resolve(cleanedTarget)
    : path.resolve(rootResolved, cleanedTarget);

  const rootCmp = canonicalForCompare(rootResolved);
  const candidateCmp = canonicalForCompare(candidateResolved);
  if (!isStrictlyInsideDir(rootCmp, candidateCmp)) {
    return { ok: false, reason: 'outside_workspace', absPath: candidateResolved };
  }

  const rel = path.relative(rootCmp, candidateCmp);
  const relPath = toPosixPath(rel);
  if (!relPath || relPath === '.' || relPath.includes('\0')) {
    return { ok: false, reason: 'outside_workspace', absPath: candidateResolved };
  }

  // Also verify realpath containment for the deepest existing ancestor / symlink chain.
  let rootReal = rootResolved;
  try {
    rootReal = fs.realpathSync(rootResolved);
  } catch {
    // Workspace root may not exist yet in synthetic tests; lexical check already passed.
    return { ok: true, workspaceRoot: rootResolved, absPath: candidateResolved, relPath: toPosixPath(path.relative(rootResolved, candidateResolved)) };
  }
  const rootRealCmp = canonicalForCompare(rootReal);

  const checkResolvedReal = (probePath, tailSegments) => {
    const joined = tailSegments.length > 0 ? path.join(probePath, ...tailSegments) : probePath;
    return isStrictlyInsideDir(rootRealCmp, canonicalForCompare(joined));
  };

  let cursor = candidateResolved;
  const tail = [];
  const seenLinks = new Set();

  while (true) {
    let lst;
    try {
      lst = fs.lstatSync(cursor);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          return { ok: false, reason: 'outside_workspace', absPath: candidateResolved };
        }
        tail.unshift(path.basename(cursor));
        cursor = parent;
        if (canonicalForCompare(cursor) === rootCmp) {
          // Everything above exists inside rootResolved.
          break;
        }
        continue;
      }
      return { ok: false, reason: 'stat_error', absPath: candidateResolved };
    }

    if (lst.isSymbolicLink()) {
      try {
        const resolvedLink = fs.realpathSync(cursor);
        if (!checkResolvedReal(resolvedLink, tail)) {
          return { ok: false, reason: 'outside_workspace', absPath: candidateResolved };
        }
        break;
      } catch (err) {
        if (err?.code === 'ENOENT') {
          // Dangling symlink: resolve its raw target against its parent directory.
          if (seenLinks.size > 16 || seenLinks.has(cursor)) {
            return { ok: false, reason: 'outside_workspace', absPath: candidateResolved };
          }
          seenLinks.add(cursor);
          let linkTarget;
          try {
            linkTarget = fs.readlinkSync(cursor);
          } catch {
            return { ok: false, reason: 'outside_workspace', absPath: candidateResolved };
          }
          const nextCursor = path.isAbsolute(linkTarget)
            ? path.resolve(stripWinExtendedPrefix(linkTarget))
            : path.resolve(path.dirname(cursor), linkTarget);
          if (!checkResolvedReal(nextCursor, tail)) {
            return { ok: false, reason: 'outside_workspace', absPath: candidateResolved };
          }
          cursor = nextCursor;
          continue;
        }
        return { ok: false, reason: 'outside_workspace', absPath: candidateResolved };
      }
    }

    try {
      const ancestorReal = fs.realpathSync(cursor);
      if (!checkResolvedReal(ancestorReal, tail)) {
        return { ok: false, reason: 'outside_workspace', absPath: candidateResolved };
      }
    } catch {
      return { ok: false, reason: 'outside_workspace', absPath: candidateResolved };
    }
    break;
  }

  return {
    ok: true,
    workspaceRoot: rootResolved,
    absPath: candidateResolved,
    relPath: toPosixPath(path.relative(rootResolved, candidateResolved))
  };
}

function isValidStoredRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0')) return false;
  if (path.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath) || relPath.startsWith('/') || relPath.startsWith('\\')) {
    return false;
  }
  const parts = relPath.split(/[\\/]/);
  return parts.length > 0 && parts.every((seg) => seg !== '..');
}

function isBinaryBuffer(buf) {
  const limit = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Inspect and read a UTF-8 text file safely, skipping symlinks, non-files,
 * oversized files, and binary files containing NUL bytes in the first 8 KB.
 * @param {string} absPath
 * @param {number} maxFileBytes
 * @returns {{ exists: boolean, content: string | null, skippedReason: string | null }}
 */
function readTextSnapshot(absPath, maxFileBytes) {
  let info;
  try {
    info = fs.lstatSync(absPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, content: null, skippedReason: null };
    }
    return { exists: false, content: null, skippedReason: 'stat_error' };
  }

  if (info.isSymbolicLink()) {
    return { exists: true, content: null, skippedReason: 'symlink' };
  }
  if (!info.isFile()) {
    return { exists: true, content: null, skippedReason: 'not_a_file' };
  }
  if (info.size > maxFileBytes) {
    return { exists: true, content: null, skippedReason: 'file_too_large' };
  }

  let buf;
  try {
    buf = fs.readFileSync(absPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, content: null, skippedReason: null };
    }
    return { exists: true, content: null, skippedReason: 'read_error' };
  }

  if (buf.length > maxFileBytes) {
    return { exists: true, content: null, skippedReason: 'file_too_large' };
  }
  if (isBinaryBuffer(buf)) {
    return { exists: true, content: null, skippedReason: 'binary' };
  }
  return { exists: true, content: buf.toString('utf8'), skippedReason: null };
}

function splitLinesForDiff(text) {
  if (text === null || text === undefined || text === '') {
    return { lines: [], hasTrailingNewline: false };
  }
  const normalized = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const hasTrailingNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (hasTrailingNewline) lines.pop();
  return { lines, hasTrailingNewline };
}

function buildCompactFallbackDiff({
  headerOld,
  headerNew,
  oldLines,
  newLines,
  prefixLen,
  suffixLen,
  oldMidLen,
  newMidLen,
  contextLines,
  maxLines
}) {
  const out = [headerOld, headerNew];
  const ctxBeforeStart = Math.max(0, prefixLen - contextLines);
  const ctxBeforeCount = prefixLen - ctxBeforeStart;
  const suffixStartOld = oldLines.length - suffixLen;
  const ctxAfterCount = Math.min(contextLines, suffixLen);
  const oldCount = ctxBeforeCount + oldMidLen + ctxAfterCount;
  const newCount = ctxBeforeCount + newMidLen + ctxAfterCount;
  const oldStart = oldCount === 0 ? ctxBeforeStart : ctxBeforeStart + 1;
  const newStart = newCount === 0 ? ctxBeforeStart : ctxBeforeStart + 1;

  out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@ (large diff fallback)`);

  let truncated = false;
  const bodyBudget = Math.max(1, maxLines - out.length);
  const ctxBeforeLines = [];
  for (let i = ctxBeforeStart; i < prefixLen; i += 1) {
    ctxBeforeLines.push(` ${oldLines[i]}`);
  }
  const ctxAfterLines = [];
  for (let i = suffixStartOld; i < suffixStartOld + ctxAfterCount; i += 1) {
    ctxAfterLines.push(` ${oldLines[i]}`);
  }

  const fixedCount = ctxBeforeLines.length + ctxAfterLines.length;
  const availableForChanges = Math.max(0, bodyBudget - fixedCount);

  if (oldMidLen + newMidLen <= availableForChanges) {
    out.push(...ctxBeforeLines);
    for (let i = 0; i < oldMidLen; i += 1) out.push(`-${oldLines[prefixLen + i]}`);
    for (let i = 0; i < newMidLen; i += 1) out.push(`+${newLines[prefixLen + i]}`);
    out.push(...ctxAfterLines);
  } else {
    truncated = true;
    const markerReserve = 1;
    const changeBudget = Math.max(0, bodyBudget - markerReserve - ctxBeforeLines.length - ctxAfterLines.length);
    const showDel = oldMidLen > 0
      ? Math.min(oldMidLen, newMidLen > 0 ? Math.max(1, Math.floor(changeBudget / 2)) : changeBudget)
      : 0;
    const showAdd = newMidLen > 0
      ? Math.min(newMidLen, Math.max(0, changeBudget - showDel))
      : 0;
    const omittedDel = oldMidLen - showDel;
    const omittedAdd = newMidLen - showAdd;

    const pushBounded = (line) => {
      if (out.length < maxLines - 1) out.push(line);
    };

    for (const line of ctxBeforeLines) pushBounded(line);
    for (let i = 0; i < showDel; i += 1) pushBounded(`-${oldLines[prefixLen + i]}`);
    for (let i = 0; i < showAdd; i += 1) pushBounded(`+${newLines[prefixLen + i]}`);
    if (out.length < maxLines) {
      out.push(`... (diff truncated: ${omittedDel} deletions and ${omittedAdd} additions omitted; LCS limit exceeded)`);
    }
    for (const line of ctxAfterLines) {
      if (out.length < maxLines) out.push(line);
    }
  }

  return {
    unified: out.slice(0, maxLines).join('\n'),
    additions: newMidLen,
    deletions: oldMidLen,
    truncated
  };
}

/**
 * Compute a pure-JS line-based unified diff using LCS with prefix/suffix trimming.
 * Safely falls back to a compact bounded hunk when the differing matrix exceeds 2,000,000 cells.
 *
 * @param {string | null | undefined} oldText
 * @param {string | null | undefined} newText
 * @param {string} [filePath='file']
 * @param {{ contextLines?: number, maxLines?: number }} [options]
 * @returns {{ unified: string, additions: number, deletions: number, truncated: boolean }}
 */
export function computeUnifiedDiff(
  oldText,
  newText,
  filePath = 'file',
  { contextLines = DEFAULT_CONTEXT_LINES, maxLines = DEFAULT_MAX_DIFF_LINES } = {}
) {
  const safePath = sanitizeHeaderPath(filePath);
  const ctx = clampNonNegativeInt(contextLines, DEFAULT_CONTEXT_LINES);
  const maxOutLines = clampPositiveInt(maxLines, DEFAULT_MAX_DIFF_LINES);

  const isCreation = oldText === null || oldText === undefined;
  const isDeletion = newText === null || newText === undefined;
  const headerOld = isCreation ? '--- /dev/null' : `--- a/${safePath}`;
  const headerNew = isDeletion ? '+++ /dev/null' : `+++ b/${safePath}`;

  if (isCreation && isDeletion) {
    return { unified: '', additions: 0, deletions: 0, truncated: false };
  }

  const oldParsed = splitLinesForDiff(oldText);
  const newParsed = splitLinesForDiff(newText);
  const oldLines = oldParsed.lines;
  const newLines = newParsed.lines;

  // Identical content (including trailing newline semantics).
  if (
    !isCreation &&
    !isDeletion &&
    oldParsed.hasTrailingNewline === newParsed.hasTrailingNewline &&
    oldLines.length === newLines.length &&
    oldLines.every((line, idx) => line === newLines[idx])
  ) {
    return { unified: '', additions: 0, deletions: 0, truncated: false };
  }

  // Creating or deleting an empty file.
  if (oldLines.length === 0 && newLines.length === 0) {
    if (isCreation || isDeletion) {
      return {
        unified: `${headerOld}\n${headerNew}`,
        additions: 0,
        deletions: 0,
        truncated: false
      };
    }
    return { unified: '', additions: 0, deletions: 0, truncated: false };
  }

  // Trim common prefix and suffix to shrink the LCS problem.
  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const oldMidLen = oldLines.length - prefixLen - suffixLen;
  const newMidLen = newLines.length - prefixLen - suffixLen;

  // Handle pure trailing-newline change when all logical lines match.
  if (oldMidLen === 0 && newMidLen === 0 && oldParsed.hasTrailingNewline !== newParsed.hasTrailingNewline && oldLines.length > 0) {
    const lastIdx = oldLines.length - 1;
    const startIdx = Math.max(0, lastIdx - ctx);
    const count = oldLines.length - startIdx;
    const out = [
      headerOld,
      headerNew,
      `@@ -${startIdx + 1},${count} +${startIdx + 1},${count} @@`
    ];
    for (let i = startIdx; i < lastIdx; i += 1) {
      out.push(` ${oldLines[i]}`);
    }
    out.push(`-${oldLines[lastIdx]}`);
    if (!oldParsed.hasTrailingNewline) out.push('\\ No newline at end of file');
    out.push(`+${newLines[lastIdx]}`);
    if (!newParsed.hasTrailingNewline) out.push('\\ No newline at end of file');
    const truncated = out.length > maxOutLines;
    return {
      unified: truncated ? out.slice(0, maxOutLines).join('\n') : out.join('\n'),
      additions: 1,
      deletions: 1,
      truncated
    };
  }

  // Large-file guard against O(N * M) memory explosion.
  if (oldMidLen * newMidLen > MAX_LCS_CELLS) {
    return buildCompactFallbackDiff({
      headerOld,
      headerNew,
      oldLines,
      newLines,
      prefixLen,
      suffixLen,
      oldMidLen,
      newMidLen,
      contextLines: ctx,
      maxLines: maxOutLines
    });
  }

  const oldMid = oldLines.slice(prefixLen, prefixLen + oldMidLen);
  const newMid = newLines.slice(prefixLen, prefixLen + newMidLen);

  // Build edit script: prefix equals + LCS middle + suffix equals.
  /** @type {Array<{ type: 'eq' | 'del' | 'add', text: string, oldLine: number, newLine: number, noNewlineOld?: boolean, noNewlineNew?: boolean }>} */
  const ops = [];
  let oldCursor = 1;
  let newCursor = 1;
  let additions = 0;
  let deletions = 0;

  for (let i = 0; i < prefixLen; i += 1) {
    ops.push({ type: 'eq', text: oldLines[i], oldLine: oldCursor, newLine: newCursor });
    oldCursor += 1;
    newCursor += 1;
  }

  if (oldMidLen === 0) {
    for (let j = 0; j < newMidLen; j += 1) {
      ops.push({ type: 'add', text: newMid[j], oldLine: oldCursor, newLine: newCursor });
      newCursor += 1;
      additions += 1;
    }
  } else if (newMidLen === 0) {
    for (let i = 0; i < oldMidLen; i += 1) {
      ops.push({ type: 'del', text: oldMid[i], oldLine: oldCursor, newLine: newCursor });
      oldCursor += 1;
      deletions += 1;
    }
  } else {
    const width = newMidLen + 1;
    const dp = new Uint32Array((oldMidLen + 1) * width);
    for (let i = oldMidLen - 1; i >= 0; i -= 1) {
      const row = i * width;
      const nextRow = (i + 1) * width;
      const lineA = oldMid[i];
      for (let j = newMidLen - 1; j >= 0; j -= 1) {
        if (lineA === newMid[j]) {
          dp[row + j] = dp[nextRow + j + 1] + 1;
        } else {
          const down = dp[nextRow + j];
          const right = dp[row + j + 1];
          dp[row + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < oldMidLen && j < newMidLen) {
      if (oldMid[i] === newMid[j]) {
        ops.push({ type: 'eq', text: oldMid[i], oldLine: oldCursor, newLine: newCursor });
        oldCursor += 1;
        newCursor += 1;
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        ops.push({ type: 'del', text: oldMid[i], oldLine: oldCursor, newLine: newCursor });
        oldCursor += 1;
        deletions += 1;
        i += 1;
      } else {
        ops.push({ type: 'add', text: newMid[j], oldLine: oldCursor, newLine: newCursor });
        newCursor += 1;
        additions += 1;
        j += 1;
      }
    }
    while (i < oldMidLen) {
      ops.push({ type: 'del', text: oldMid[i], oldLine: oldCursor, newLine: newCursor });
      oldCursor += 1;
      deletions += 1;
      i += 1;
    }
    while (j < newMidLen) {
      ops.push({ type: 'add', text: newMid[j], oldLine: oldCursor, newLine: newCursor });
      newCursor += 1;
      additions += 1;
      j += 1;
    }
  }

  for (let s = 0; s < suffixLen; s += 1) {
    const idx = oldLines.length - suffixLen + s;
    ops.push({ type: 'eq', text: oldLines[idx], oldLine: oldCursor, newLine: newCursor });
    oldCursor += 1;
    newCursor += 1;
  }

  // Group changed operations into unified hunks with `ctx` surrounding lines.
  const changedIndices = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].type !== 'eq') changedIndices.push(i);
  }

  const hunks = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(ops.length - 1, idx + ctx);
    if (hunks.length > 0 && start <= hunks[hunks.length - 1].end + 1) {
      hunks[hunks.length - 1].end = Math.max(hunks[hunks.length - 1].end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  // Emit unified lines while respecting `maxOutLines`.
  const allDiffLines = [headerOld, headerNew];
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    let oldCount = 0;
    let newCount = 0;
    for (const op of slice) {
      if (op.type === 'eq' || op.type === 'del') oldCount += 1;
      if (op.type === 'eq' || op.type === 'add') newCount += 1;
    }
    const oldStart = oldCount === 0 ? slice[0].oldLine - 1 : slice[0].oldLine;
    const newStart = newCount === 0 ? slice[0].newLine - 1 : slice[0].newLine;
    allDiffLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);

    for (const op of slice) {
      if (op.type === 'eq') {
        allDiffLines.push(` ${op.text}`);
        if (
          !oldParsed.hasTrailingNewline &&
          !newParsed.hasTrailingNewline &&
          op.oldLine === oldLines.length &&
          op.newLine === newLines.length
        ) {
          allDiffLines.push('\\ No newline at end of file');
        }
      } else if (op.type === 'del') {
        allDiffLines.push(`-${op.text}`);
        if (!oldParsed.hasTrailingNewline && op.oldLine === oldLines.length) {
          allDiffLines.push('\\ No newline at end of file');
        }
      } else {
        allDiffLines.push(`+${op.text}`);
        if (!newParsed.hasTrailingNewline && op.newLine === newLines.length) {
          allDiffLines.push('\\ No newline at end of file');
        }
      }
    }
  }

  if (allDiffLines.length > maxOutLines) {
    if (maxOutLines <= 1) {
      return {
        unified: allDiffLines.slice(0, maxOutLines).join('\n'),
        additions,
        deletions,
        truncated: true
      };
    }
    const kept = allDiffLines.slice(0, maxOutLines - 1);
    const omitted = allDiffLines.length - kept.length;
    kept.push(`... (truncated, ${omitted} more lines omitted)`);
    return {
      unified: kept.join('\n'),
      additions,
      deletions,
      truncated: true
    };
  }

  return {
    unified: allDiffLines.join('\n'),
    additions,
    deletions,
    truncated: false
  };
}

function runInTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Preserve the original error.
    }
    throw err;
  }
}

function resolveDb(dbHandle) {
  if (dbHandle?.db && typeof dbHandle.db.prepare === 'function' && typeof dbHandle.db.exec === 'function') {
    return dbHandle.db;
  }
  if (dbHandle && typeof dbHandle.prepare === 'function' && typeof dbHandle.exec === 'function') {
    return dbHandle;
  }
  return null;
}

function createHttpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Create a checkpoint store backed by SQLite (`dbHandle?.db`) or an in-memory Map fallback.
 *
 * @param {Object} [options]
 * @param {any} [options.dbHandle]
 * @param {number} [options.maxFileBytes=524288]
 * @param {number} [options.maxTurnsPerSession=50]
 */
export function createCheckpointStore({
  dbHandle,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxTurnsPerSession = DEFAULT_MAX_TURNS_PER_SESSION
} = {}) {
  const safeMaxFileBytes = clampPositiveInt(maxFileBytes, DEFAULT_MAX_FILE_BYTES);
  const safeMaxTurns = clampNonNegativeInt(maxTurnsPerSession, DEFAULT_MAX_TURNS_PER_SESSION);
  const db = resolveDb(dbHandle);

  if (db) {
    db.exec(SCHEMA_SQL);
  }

  // Pending turns are only materialized into storage on the first valid file edit capture.
  /** @type {Map<string, { id: string, sessionId: string, workspaceRoot: string, label: string, createdAt: string }>} */
  const pendingTurns = new Map();

  // In-memory fallback storage used when no SQLite handle is provided.
  /** @type {Map<string, { id: string, session_id: string, turn_index: number, workspace_root: string, label: string, status: string, created_at: string, rolled_back_at: string | null, seq: number }>} */
  const memCheckpoints = new Map();
  /** @type {Map<string, { id: string, checkpoint_id: string, rel_path: string, action: string, existed_before: number, before_content: string | null, after_content: string | null, additions: number, deletions: number, skipped_reason: string | null, created_at: string, seq: number }>} */
  const memFiles = new Map();
  let memSeq = 0;

  const getCheckpointRow = (checkpointId) => {
    const id = String(checkpointId ?? '');
    if (!id) return null;
    if (db) {
      return db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id) || null;
    }
    return memCheckpoints.get(id) || null;
  };

  const getCheckpointFileRows = (checkpointId) => {
    const id = String(checkpointId ?? '');
    if (!id) return [];
    if (db) {
      return db
        .prepare('SELECT * FROM checkpoint_files WHERE checkpoint_id = ? ORDER BY rowid ASC')
        .all(id);
    }
    return [...memFiles.values()]
      .filter((row) => row.checkpoint_id === id)
      .sort((a, b) => a.seq - b.seq);
  };

  const findCheckpointFileRow = (checkpointId, relPath) => {
    const id = String(checkpointId ?? '');
    if (!id || !relPath) return null;
    if (db) {
      return db
        .prepare('SELECT * FROM checkpoint_files WHERE checkpoint_id = ? AND rel_path = ? ORDER BY rowid ASC LIMIT 1')
        .get(id, relPath) || null;
    }
    for (const row of memFiles.values()) {
      if (row.checkpoint_id === id && row.rel_path === relPath) return row;
    }
    return null;
  };

  const nextTurnIndex = (sessionId) => {
    if (db) {
      const row = db
        .prepare('SELECT COALESCE(MAX(turn_index), -1) + 1 AS next_idx FROM checkpoints WHERE session_id = ?')
        .get(sessionId);
      return Number(row?.next_idx) || 0;
    }
    let max = -1;
    for (const cp of memCheckpoints.values()) {
      if (cp.session_id === sessionId && cp.turn_index > max) max = cp.turn_index;
    }
    return max + 1;
  };

  const ensureCheckpointRow = ({ checkpointId, sessionId, workspaceRoot, label = '' }) => {
    const existing = getCheckpointRow(checkpointId);
    if (existing) return existing;

    const pending = pendingTurns.get(checkpointId);
    const resolvedSessionId = String(pending?.sessionId ?? sessionId ?? 'default');
    const resolvedRoot = path.resolve(stripWinExtendedPrefix(pending?.workspaceRoot ?? workspaceRoot ?? process.cwd()));
    const resolvedLabel = String(pending?.label ?? label ?? '').slice(0, MAX_LABEL_CHARS);
    const createdAt = pending?.createdAt ?? new Date().toISOString();
    const turnIndex = nextTurnIndex(resolvedSessionId);

    if (db) {
      db.prepare(`
        INSERT OR IGNORE INTO checkpoints (id, session_id, turn_index, workspace_root, label, status, created_at, rolled_back_at)
        VALUES (?, ?, ?, ?, ?, 'active', ?, NULL)
      `).run(checkpointId, resolvedSessionId, turnIndex, resolvedRoot, resolvedLabel, createdAt);
      pendingTurns.delete(checkpointId);
      return getCheckpointRow(checkpointId);
    }

    const row = {
      id: checkpointId,
      session_id: resolvedSessionId,
      turn_index: turnIndex,
      workspace_root: resolvedRoot,
      label: resolvedLabel,
      status: 'active',
      created_at: createdAt,
      rolled_back_at: null,
      seq: (memSeq += 1)
    };
    memCheckpoints.set(checkpointId, row);
    pendingTurns.delete(checkpointId);
    return row;
  };

  const deleteCheckpointIfEmpty = (checkpointId) => {
    const remaining = getCheckpointFileRows(checkpointId);
    if (remaining.length > 0) return;
    if (db) {
      db.prepare('DELETE FROM checkpoints WHERE id = ?').run(checkpointId);
    } else {
      memCheckpoints.delete(checkpointId);
    }
  };

  const listSessionCheckpointRows = (sessionId, limit) => {
    const sid = String(sessionId ?? '');
    if (db) {
      return db
        .prepare(`
          SELECT * FROM checkpoints
          WHERE session_id = ?
          ORDER BY created_at DESC, turn_index DESC, rowid DESC
          LIMIT ?
        `)
        .all(sid, limit);
    }
    return [...memCheckpoints.values()]
      .filter((row) => row.session_id === sid)
      .sort((a, b) => {
        if (b.created_at !== a.created_at) return b.created_at < a.created_at ? -1 : 1;
        if (b.turn_index !== a.turn_index) return b.turn_index - a.turn_index;
        return b.seq - a.seq;
      })
      .slice(0, limit);
  };

  const pruneOldCheckpoints = (sessionId) => {
    const sid = String(sessionId ?? '');
    if (!sid) return { pruned: 0 };

    if (db) {
      return runInTransaction(db, () => {
        const rows = db
          .prepare(`
            SELECT id FROM checkpoints
            WHERE session_id = ?
            ORDER BY created_at DESC, turn_index DESC, rowid DESC
          `)
          .all(sid);
        if (rows.length <= safeMaxTurns) return { pruned: 0 };
        const toDelete = rows.slice(safeMaxTurns).map((r) => r.id);
        const delFiles = db.prepare('DELETE FROM checkpoint_files WHERE checkpoint_id = ?');
        const delCp = db.prepare('DELETE FROM checkpoints WHERE id = ?');
        for (const id of toDelete) {
          delFiles.run(id);
          delCp.run(id);
        }
        return { pruned: toDelete.length };
      });
    }

    const rows = [...memCheckpoints.values()]
      .filter((row) => row.session_id === sid)
      .sort((a, b) => {
        if (b.created_at !== a.created_at) return b.created_at < a.created_at ? -1 : 1;
        if (b.turn_index !== a.turn_index) return b.turn_index - a.turn_index;
        return b.seq - a.seq;
      });
    if (rows.length <= safeMaxTurns) return { pruned: 0 };
    const toDelete = new Set(rows.slice(safeMaxTurns).map((r) => r.id));
    for (const id of toDelete) {
      memCheckpoints.delete(id);
    }
    for (const [fileId, fileRow] of memFiles.entries()) {
      if (toDelete.has(fileRow.checkpoint_id)) {
        memFiles.delete(fileId);
      }
    }
    return { pruned: toDelete.size };
  };

  /**
   * Start tracking a turn lazily. No DB row is created until the first captured edit.
   * @param {{ sessionId: string, workspaceRoot: string, label?: string }} params
   */
  const beginTurn = ({ sessionId, workspaceRoot, label = '' } = {}) => {
    const id = `cp_${randomUUID()}`;
    const resolvedSessionId = String(sessionId ?? 'default');
    const resolvedRoot = path.resolve(stripWinExtendedPrefix(workspaceRoot ?? process.cwd()));
    const resolvedLabel = String(label ?? '').slice(0, MAX_LABEL_CHARS);
    pendingTurns.set(id, {
      id,
      sessionId: resolvedSessionId,
      workspaceRoot: resolvedRoot,
      label: resolvedLabel,
      createdAt: new Date().toISOString()
    });
    return {
      id,
      sessionId: resolvedSessionId,
      workspaceRoot: resolvedRoot,
      label: resolvedLabel
    };
  };

  /**
   * Snapshot a file's pre-edit state. Preserves the earliest snapshot for the same
   * `rel_path` within the same `checkpointId` so rollback restores the turn-start state.
   * @param {{ checkpointId: string, sessionId?: string, workspaceRoot?: string, absPath: string, action?: string }} params
   */
  const captureBefore = ({ checkpointId, sessionId, workspaceRoot, absPath, action = 'write' } = {}) => {
    if (!checkpointId) {
      return { captured: false, skipped: true, skippedReason: 'missing_checkpoint', relPath: null };
    }
    const existingCp = getCheckpointRow(checkpointId);
    const pending = pendingTurns.get(checkpointId);
    const effectiveRoot = existingCp?.workspace_root ?? pending?.workspaceRoot ?? workspaceRoot;
    const effectiveSessionId = existingCp?.session_id ?? pending?.sessionId ?? sessionId ?? 'default';

    if (!effectiveRoot) {
      return { captured: false, skipped: true, skippedReason: 'missing_workspace_root', relPath: null };
    }

    const safe = resolveSafeWorkspacePath(effectiveRoot, absPath);
    if (!safe.ok) {
      return { captured: false, skipped: true, skippedReason: safe.reason, relPath: null };
    }

    // Preserve earliest snapshot if this file was already captured in the same turn.
    const existingFile = findCheckpointFileRow(checkpointId, safe.relPath);
    if (existingFile) {
      return {
        captured: true,
        preserved: true,
        checkpointId,
        relPath: safe.relPath,
        absPath: safe.absPath,
        action: existingFile.action,
        existedBefore: Boolean(existingFile.existed_before),
        skippedReason: existingFile.skipped_reason ?? null
      };
    }

    const cpRow = ensureCheckpointRow({
      checkpointId,
      sessionId: effectiveSessionId,
      workspaceRoot: effectiveRoot
    });

    const snap = readTextSnapshot(safe.absPath, safeMaxFileBytes);
    const existedBefore = snap.exists ? 1 : 0;
    const effectiveAction = action || (existedBefore ? 'modify' : 'create');
    const fileId = `cpf_${randomUUID()}`;
    const createdAt = new Date().toISOString();

    if (db) {
      db.prepare(`
        INSERT INTO checkpoint_files (
          id, checkpoint_id, rel_path, action, existed_before,
          before_content, after_content, additions, deletions, skipped_reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, ?)
      `).run(
        fileId,
        cpRow.id,
        safe.relPath,
        effectiveAction,
        existedBefore,
        snap.content,
        snap.skippedReason,
        createdAt
      );
    } else {
      memFiles.set(fileId, {
        id: fileId,
        checkpoint_id: cpRow.id,
        rel_path: safe.relPath,
        action: effectiveAction,
        existed_before: existedBefore,
        before_content: snap.content,
        after_content: null,
        additions: 0,
        deletions: 0,
        skipped_reason: snap.skippedReason,
        created_at: createdAt,
        seq: (memSeq += 1)
      });
    }

    // Only prune once the newly materialized row exists and is retained if maxTurns >= 1.
    if (safeMaxTurns >= 1) {
      pruneOldCheckpoints(cpRow.session_id);
    }

    return {
      captured: true,
      preserved: false,
      checkpointId: cpRow.id,
      relPath: safe.relPath,
      absPath: safe.absPath,
      action: effectiveAction,
      existedBefore: Boolean(existedBefore),
      skippedReason: snap.skippedReason
    };
  };

  /**
   * Snapshot a file's post-edit state, compute its unified diff against the turn's earliest
   * pre-edit snapshot, and persist the updated record.
   * @param {{ checkpointId: string, absPath: string, action?: string }} params
   */
  const captureAfter = ({ checkpointId, absPath, action } = {}) => {
    if (!checkpointId) return { fileDiff: null };
    const cpRow = getCheckpointRow(checkpointId);
    if (!cpRow) return { fileDiff: null };

    const safe = resolveSafeWorkspacePath(cpRow.workspace_root, absPath);
    if (!safe.ok) return { fileDiff: null };

    const existingFile = findCheckpointFileRow(checkpointId, safe.relPath);
    if (!existingFile) return { fileDiff: null };

    const effectiveAction = existingFile.action || action || 'modify';

    if (existingFile.skipped_reason) {
      return {
        fileDiff: {
          checkpointId,
          relPath: safe.relPath,
          action: effectiveAction,
          additions: 0,
          deletions: 0,
          unified: '',
          truncated: false,
          skippedReason: existingFile.skipped_reason
        }
      };
    }

    const snap = readTextSnapshot(safe.absPath, safeMaxFileBytes);

    // File did not exist before and still does not exist (e.g. failed write/delete).
    if (!existingFile.existed_before && !snap.exists) {
      if (db) {
        db.prepare('DELETE FROM checkpoint_files WHERE id = ?').run(existingFile.id);
      } else {
        memFiles.delete(existingFile.id);
      }
      deleteCheckpointIfEmpty(checkpointId);
      return { fileDiff: null };
    }

    if (snap.skippedReason) {
      if (db) {
        db.prepare(`
          UPDATE checkpoint_files
          SET after_content = NULL, additions = 0, deletions = 0, skipped_reason = ?
          WHERE id = ?
        `).run(snap.skippedReason, existingFile.id);
      } else {
        existingFile.after_content = null;
        existingFile.additions = 0;
        existingFile.deletions = 0;
        existingFile.skipped_reason = snap.skippedReason;
      }
      return {
        fileDiff: {
          checkpointId,
          relPath: safe.relPath,
          action: effectiveAction,
          additions: 0,
          deletions: 0,
          unified: '',
          truncated: false,
          skippedReason: snap.skippedReason
        }
      };
    }

    const beforeForDiff = existingFile.existed_before ? (existingFile.before_content ?? '') : null;
    const afterForDiff = snap.exists ? (snap.content ?? '') : null;
    const diff = computeUnifiedDiff(beforeForDiff, afterForDiff, safe.relPath);
    const updatedAction = !snap.exists && existingFile.existed_before
      ? 'delete'
      : (!existingFile.existed_before && snap.exists && effectiveAction === 'write' ? 'create' : effectiveAction);

    if (db) {
      db.prepare(`
        UPDATE checkpoint_files
        SET after_content = ?, additions = ?, deletions = ?, action = ?
        WHERE id = ?
      `).run(afterForDiff, diff.additions, diff.deletions, updatedAction, existingFile.id);
    } else {
      existingFile.after_content = afterForDiff;
      existingFile.additions = diff.additions;
      existingFile.deletions = diff.deletions;
      existingFile.action = updatedAction;
    }

    return {
      fileDiff: {
        checkpointId,
        relPath: safe.relPath,
        action: updatedAction,
        additions: diff.additions,
        deletions: diff.deletions,
        unified: diff.unified,
        truncated: diff.truncated,
        skippedReason: null
      }
    };
  };

  /**
   * List checkpoints for a session with lightweight per-file summaries.
   * @param {string} sessionId
   * @param {{ limit?: number }} [options]
   */
  const listCheckpoints = (sessionId, { limit = 30 } = {}) => {
    const safeLimit = clampPositiveInt(limit, 30, MAX_LIST_LIMIT);
    const rows = listSessionCheckpointRows(sessionId, safeLimit);

    return rows.map((cp) => {
      const files = getCheckpointFileRows(cp.id).map((f) => ({
        relPath: f.rel_path,
        action: f.action,
        existedBefore: Boolean(f.existed_before),
        additions: Number(f.additions) || 0,
        deletions: Number(f.deletions) || 0,
        skippedReason: f.skipped_reason ?? null
      }));
      let totalAdditions = 0;
      let totalDeletions = 0;
      for (const f of files) {
        totalAdditions += f.additions;
        totalDeletions += f.deletions;
      }
      return {
        id: cp.id,
        sessionId: cp.session_id,
        turnIndex: Number(cp.turn_index) || 0,
        workspaceRoot: cp.workspace_root,
        label: cp.label || '',
        status: cp.status || 'active',
        createdAt: cp.created_at,
        rolledBackAt: cp.rolled_back_at ?? null,
        files,
        fileCount: files.length,
        totalAdditions,
        totalDeletions
      };
    });
  };

  /**
   * Return full checkpoint metadata and per-file unified diffs.
   * @param {string} checkpointId
   */
  const getCheckpointDetail = (checkpointId) => {
    const cp = getCheckpointRow(checkpointId);
    if (!cp) return null;

    const files = getCheckpointFileRows(cp.id).map((f) => {
      const skippedReason = f.skipped_reason ?? null;
      const diff = skippedReason
        ? { unified: '', additions: 0, deletions: 0, truncated: false }
        : computeUnifiedDiff(
            f.existed_before ? (f.before_content ?? '') : null,
            f.after_content === null || f.after_content === undefined ? null : f.after_content,
            f.rel_path
          );
      return {
        id: f.id,
        checkpointId: cp.id,
        relPath: f.rel_path,
        action: f.action,
        existedBefore: Boolean(f.existed_before),
        additions: skippedReason ? 0 : diff.additions,
        deletions: skippedReason ? 0 : diff.deletions,
        unified: diff.unified,
        truncated: diff.truncated,
        skippedReason,
        createdAt: f.created_at
      };
    });

    let totalAdditions = 0;
    let totalDeletions = 0;
    for (const f of files) {
      totalAdditions += f.additions;
      totalDeletions += f.deletions;
    }

    return {
      id: cp.id,
      sessionId: cp.session_id,
      turnIndex: Number(cp.turn_index) || 0,
      workspaceRoot: cp.workspace_root,
      label: cp.label || '',
      status: cp.status || 'active',
      createdAt: cp.created_at,
      rolledBackAt: cp.rolled_back_at ?? null,
      files,
      fileCount: files.length,
      totalAdditions,
      totalDeletions
    };
  };

  /**
   * Atomically validate containment for every file in the checkpoint, then restore
   * modified/deleted files and unlink newly created files.
   * @param {string} checkpointId
   */
  const rollbackCheckpoint = (checkpointId) => {
    const cp = getCheckpointRow(checkpointId);
    if (!cp) {
      throw createHttpError(`Checkpoint not found: ${checkpointId}`, 404, 'CHECKPOINT_NOT_FOUND');
    }
    if (cp.status === 'rolled_back') {
      throw createHttpError('该快照已回滚，请勿重复回滚', 409, 'CHECKPOINT_ALREADY_ROLLED_BACK');
    }

    const files = getCheckpointFileRows(cp.id);
    /** @type {Array<{ row: any, absPath: string }>} */
    const validated = [];

    // Phase 1: Validate containment for EVERY file before mutating anything.
    for (const row of files) {
      if (!isValidStoredRelPath(row.rel_path)) {
        throw createHttpError(
          `Unsafe path in checkpoint ${checkpointId}: ${row.rel_path}`,
          400,
          'PATH_OUTSIDE_WORKSPACE'
        );
      }
      const target = path.resolve(cp.workspace_root, row.rel_path);
      const safe = resolveSafeWorkspacePath(cp.workspace_root, target);
      if (!safe.ok) {
        throw createHttpError(
          `Refusing rollback outside workspace root: ${row.rel_path}`,
          400,
          'PATH_OUTSIDE_WORKSPACE'
        );
      }
      validated.push({ row, absPath: safe.absPath });
    }

    // Phase 2: Perform rollback operations.
    const restored = [];
    const deleted = [];
    const skipped = [];

    for (const { row, absPath } of validated) {
      if (row.skipped_reason) {
        skipped.push({ relPath: row.rel_path, reason: row.skipped_reason });
        continue;
      }

      if (Number(row.existed_before) === 0) {
        try {
          fs.unlinkSync(absPath);
        } catch (err) {
          if (err?.code !== 'ENOENT') throw err;
        }
        deleted.push(row.rel_path);
      } else {
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, row.before_content ?? '', 'utf8');
        restored.push(row.rel_path);
      }
    }

    const rolledBackAt = new Date().toISOString();
    if (db) {
      db.prepare(`
        UPDATE checkpoints
        SET status = 'rolled_back', rolled_back_at = ?
        WHERE id = ?
      `).run(rolledBackAt, cp.id);
    } else {
      cp.status = 'rolled_back';
      cp.rolled_back_at = rolledBackAt;
    }

    return {
      ok: true,
      checkpointId: cp.id,
      restored,
      deleted,
      skipped
    };
  };

  /**
   * Release pending-turn tracking when a turn finishes (avoids memory leak on read-only turns).
   * @param {string} checkpointId
   */
  const endTurn = (checkpointId) => {
    if (!checkpointId) return false;
    return pendingTurns.delete(String(checkpointId));
  };

  /**
   * Permanently delete a checkpoint and its stored file snapshots without modifying files on disk.
   * @param {string} checkpointId
   * @returns {{ ok: boolean, deleted: boolean, checkpointId: string }}
   */
  const deleteCheckpoint = (checkpointId) => {
    const id = String(checkpointId ?? '').trim();
    if (!id) return { ok: false, deleted: false, checkpointId: '' };
    pendingTurns.delete(id);
    if (db) {
      const existing = getCheckpointRow(id);
      if (!existing) return { ok: false, deleted: false, checkpointId: id };
      db.prepare('DELETE FROM checkpoint_files WHERE checkpoint_id = ?').run(id);
      db.prepare('DELETE FROM checkpoints WHERE id = ?').run(id);
      return { ok: true, deleted: true, checkpointId: id };
    }
    const existed = memCheckpoints.delete(id);
    for (const [fileId, row] of memFiles.entries()) {
      if (row.checkpoint_id === id) {
        memFiles.delete(fileId);
      }
    }
    return { ok: existed, deleted: existed, checkpointId: id };
  };

  return {
    beginTurn,
    endTurn,
    captureBefore,
    captureAfter,
    listCheckpoints,
    getCheckpointDetail,
    rollbackCheckpoint,
    deleteCheckpoint,
    pruneOldCheckpoints
  };
}

function resolveArgPath(rawPath, cwd) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    return null;
  }
  const cleaned = stripWinExtendedPrefix(rawPath.trim());
  return path.isAbsolute(cleaned)
    ? path.resolve(cleaned)
    : path.resolve(cwd || process.cwd(), cleaned);
}

/**
 * Extract target file paths and edit actions for tracked file-mutating tools.
 * Supports `write`, `edit`, `write_text_file`, `append_text_file`, `write_json_file`,
 * `delete_file`, and `move_file`.
 *
 * @param {string} toolName
 * @param {Record<string, any> | null | undefined} args
 * @param {string} [cwd]
 * @returns {{ toolName: string, targets: Array<{ absPath: string, action: string }> } | null}
 */
export function buildFileEditPayload(toolName, args, cwd = process.cwd()) {
  if (!TRACKED_FILE_EDIT_TOOLS.has(toolName) || !args || typeof args !== 'object') {
    return null;
  }

  if (toolName === 'move_file') {
    const src = resolveArgPath(
      args.from ?? args.source ?? args.src ?? args.oldPath ?? args.sourcePath,
      cwd
    );
    const dst = resolveArgPath(
      args.to ?? args.destination ?? args.dest ?? args.newPath ?? args.destPath ?? args.targetPath,
      cwd
    );
    const targets = [];
    if (src) targets.push({ absPath: src, action: 'delete' });
    if (dst) targets.push({ absPath: dst, action: 'create' });
    return targets.length > 0 ? { toolName, targets } : null;
  }

  const rawPath = toolName === 'write' || toolName === 'edit'
    ? (args.path ?? args.filePath)
    : (args.filePath ?? args.path);
  const absPath = resolveArgPath(rawPath, cwd);
  if (!absPath) return null;

  let action = 'write';
  if (toolName === 'edit') action = 'edit';
  else if (toolName === 'append_text_file') action = 'append';
  else if (toolName === 'delete_file') action = 'delete';

  return { toolName, targets: [{ absPath, action }] };
}

/**
 * Capture pre-edit snapshots for all target files of a tracked tool call.
 *
 * @param {Object} params
 * @param {ReturnType<typeof createCheckpointStore>} params.checkpointStore
 * @param {{ id: string, sessionId?: string, workspaceRoot?: string }} params.activeCheckpoint
 * @param {string} params.toolName
 * @param {Record<string, any>} params.args
 * @param {string} [params.cwd]
 */
export function captureToolBefore({ checkpointStore, activeCheckpoint, toolName, args, cwd }) {
  if (!checkpointStore || !activeCheckpoint?.id) return null;
  const effectiveCwd = cwd ?? activeCheckpoint.workspaceRoot ?? process.cwd();
  const payload = buildFileEditPayload(toolName, args, effectiveCwd);
  if (!payload) return null;

  const captures = payload.targets.map((target) => {
    const res = checkpointStore.captureBefore({
      checkpointId: activeCheckpoint.id,
      sessionId: activeCheckpoint.sessionId,
      workspaceRoot: activeCheckpoint.workspaceRoot ?? effectiveCwd,
      absPath: target.absPath,
      action: target.action
    });
    return {
      ...res,
      absPath: target.absPath,
      action: res.action ?? target.action
    };
  });

  return {
    checkpointId: activeCheckpoint.id,
    workspaceRoot: activeCheckpoint.workspaceRoot ?? effectiveCwd,
    toolName,
    captures
  };
}

/**
 * Capture post-edit snapshots, compute unified diffs, and optionally emit live
 * `{ type: 'file_diff', ... }` events via `onEvent`.
 *
 * @param {Object} params
 * @param {ReturnType<typeof createCheckpointStore>} params.checkpointStore
 * @param {ReturnType<typeof captureToolBefore>} params.beforeState
 * @param {boolean} [params.isError=false]
 * @param {((event: Record<string, any>) => void) | null} [params.onEvent=null]
 * @returns {Array<{ checkpointId: string, relPath: string, action: string, additions: number, deletions: number, unified: string, truncated: boolean, skippedReason: string | null }>}
 */
export function captureToolAfter({ checkpointStore, beforeState, isError = false, onEvent = null }) {
  if (!checkpointStore || !beforeState?.checkpointId || !Array.isArray(beforeState.captures)) {
    return [];
  }

  const fileDiffs = [];
  for (const cap of beforeState.captures) {
    if (!cap?.captured) continue;
    const { fileDiff } = checkpointStore.captureAfter({
      checkpointId: beforeState.checkpointId,
      absPath: cap.absPath,
      action: cap.action
    });
    if (!fileDiff) continue;
    if (
      isError &&
      fileDiff.additions === 0 &&
      fileDiff.deletions === 0 &&
      !fileDiff.truncated &&
      !fileDiff.skippedReason
    ) {
      continue;
    }
    fileDiffs.push(fileDiff);
    if (typeof onEvent === 'function') {
      onEvent({ type: 'file_diff', ...fileDiff });
    }
  }

  return fileDiffs;
}

/**
 * Create a checkpoint helper bundle for `AgentRuntime._buildHookedTools` and/or `ExtensionHost.use`.
 *
 * @param {Object} [options]
 * @param {ReturnType<typeof createCheckpointStore>} options.checkpointStore
 * @param {() => ({ id: string, sessionId?: string, workspaceRoot?: string } | null | undefined)} [options.getActiveCheckpoint]
 * @param {((event: Record<string, any>) => void) | null} [options.onEvent]
 */
export function createCheckpointExtension({
  checkpointStore,
  getActiveCheckpoint = () => null,
  onEvent = null
} = {}) {
  /** @type {Map<string, Array<ReturnType<typeof captureToolBefore>>>} */
  const inflightByTool = new Map();

  const beforeHelper = (toolName, args, cwd, explicitCheckpoint) => {
    const activeCheckpoint = explicitCheckpoint ?? (typeof getActiveCheckpoint === 'function' ? getActiveCheckpoint() : null);
    return captureToolBefore({
      checkpointStore,
      activeCheckpoint,
      toolName,
      args,
      cwd
    });
  };

  const afterHelper = (toolName, args, cwd, beforeState, options = {}) => {
    const effectiveOptions = options && typeof options === 'object' ? options : {};
    return captureToolAfter({
      checkpointStore,
      beforeState,
      isError: Boolean(effectiveOptions.isError),
      onEvent: effectiveOptions.onEvent ?? onEvent
    });
  };

  const extension = (api) => {
    if (!api || typeof api.on !== 'function') return;

    api.on('tool_call', (payload) => {
      const toolName = payload?.toolName;
      const beforeState = beforeHelper(toolName, payload?.args, payload?.cwd ?? api.cwd);
      if (!beforeState) return;
      if (!inflightByTool.has(toolName)) {
        inflightByTool.set(toolName, []);
      }
      inflightByTool.get(toolName).push(beforeState);
    });

    api.on('tool_result', (payload) => {
      const toolName = payload?.toolName;
      const queue = inflightByTool.get(toolName);
      if (!queue || queue.length === 0) return;
      const beforeState = queue.shift();
      if (queue.length === 0) inflightByTool.delete(toolName);
      afterHelper(toolName, payload?.args, payload?.cwd ?? api.cwd, beforeState, {
        isError: Boolean(payload?.isError)
      });
    });
  };

  return {
    buildFileEditPayload,
    captureToolBefore: beforeHelper,
    captureToolAfter: afterHelper,
    extension
  };
}
