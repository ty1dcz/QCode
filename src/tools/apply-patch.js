import { lstat, mkdir, readFile, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { CORE_MAX_WRITE_BYTES, createPathHelpers } from './core.js';

const PROTECTED_INTERNAL_DIRS = new Set([
  '.git',
  '.agent-data',
  '.agent-uploads'
]);

const MAX_DIFF_LINES = 200;
const MAX_DIFF_BYTES = 16 * 1024;
const DIFF_CONTEXT_LINES = 3;
const NEAREST_HINT_MAX_LINES = 3;
const NEAREST_HINT_LINE_LEN = 100;
const NEAREST_HINT_MAX_SCAN_LINES = 5000;
const NEAREST_HINT_MAX_COMMON_HITS = 50;
const NEAREST_HINT_MIN_TOKEN_JACCARD = 0.4;

/**
 * Check whether `targetPath` is equal to or nested inside `baseDir`.
 * Handles Windows drive letters, case-insensitivity, and prefix traps (`foo` vs `foobar`).
 * @param {string} baseDir
 * @param {string} targetPath
 * @returns {boolean}
 */
function isPathInside(baseDir, targetPath) {
  const rel = relative(baseDir, targetPath);
  if (!rel) return true;
  if (isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../');
}

/**
 * Normalize a path to POSIX forward slashes.
 * @param {string} value
 * @returns {string}
 */
function toPosix(value) {
  return value.replace(/\\/g, '/');
}

/**
 * Return the first path segment matching a protected internal directory (case-insensitive), or `null`.
 * @param {string[]} lowerParts
 * @returns {string | null}
 */
function findProtectedSegment(lowerParts) {
  return lowerParts.find((part) => PROTECTED_INTERNAL_DIRS.has(part)) || null;
}

/**
 * Resolve the nearest existing ancestor via `realpath` to guard against symlink escapes.
 * @param {string} targetPath
 * @returns {Promise<string | null>}
 */
async function resolveNearestRealpath(targetPath) {
  let cursor = targetPath;
  while (true) {
    try {
      return await realpath(cursor);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        return null;
      }
      const parent = dirname(cursor);
      if (parent === cursor) return null;
      cursor = parent;
    }
  }
}

/**
 * Detect dominant EOL (`\r\n` vs `\n`) and split file content into logical LF-normalized lines.
 * @param {string} text
 * @returns {{ normalized: string, lines: string[], eol: '\r\n' | '\n', trailingNewline: boolean }}
 */
function splitFileContent(text) {
  if (!text) {
    return { normalized: '', lines: [], eol: '\n', trailingNewline: false };
  }
  const crlfCount = (text.match(/\r\n/g) || []).length;
  const totalLfCount = (text.match(/\n/g) || []).length;
  const bareLfCount = totalLfCount - crlfCount;
  const eol = crlfCount > 0 && crlfCount >= bareLfCount ? '\r\n' : '\n';
  const normalized = text.replace(/\r\n/g, '\n');
  const trailingNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (trailingNewline) lines.pop();
  return { normalized, lines, eol, trailingNewline };
}

/**
 * Compute starting character offset of each line in LF-normalized text.
 * @param {string[]} lines
 * @returns {number[]}
 */
function computeLineStarts(lines) {
  const starts = new Array(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    starts[i] = offset;
    offset += lines[i].length + 1;
  }
  return starts;
}

/**
 * Return the 1-indexed line number for a character offset in LF-normalized text.
 * @param {string} text
 * @param {number} offset
 * @returns {number}
 */
function offsetToLineNumber(text, offset) {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Find all occurrences of `needle` inside `haystack`.
 * @param {string} haystack
 * @param {string} needle
 * @returns {number[]}
 */
function findAllOccurrences(haystack, needle) {
  const positions = [];
  if (!needle) return positions;
  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, cursor);
    if (idx === -1) break;
    positions.push(idx);
    cursor = idx + 1;
  }
  return positions;
}

/**
 * Extract leading whitespace prefix of a line.
 * @param {string} line
 * @returns {string}
 */
function leadingWhitespace(line) {
  const match = line.match(/^[ \t]*/);
  return match ? match[0] : '';
}

/**
 * Compute the longest common leading whitespace prefix across all non-blank lines.
 * Returns `''` if there are no non-blank lines.
 * @param {string[]} lines
 * @returns {string}
 */
function getCommonIndent(lines) {
  let common = null;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const ws = leadingWhitespace(line);
    if (common === null) {
      common = ws;
      continue;
    }
    let i = 0;
    const maxLen = Math.min(common.length, ws.length);
    while (i < maxLen && common[i] === ws[i]) i += 1;
    common = common.slice(0, i);
    if (common.length === 0) break;
  }
  return common || '';
}

/**
 * Re-apply a target indentation shift from `oldBase` to `fileBase` onto a line.
 * @param {string} line
 * @param {string} oldBase
 * @param {string} fileBase
 * @returns {string}
 */
function reindentLine(line, oldBase, fileBase) {
  if (line.trim().length === 0) return '';
  if (oldBase.length === 0) return fileBase + line;
  if (line.startsWith(oldBase)) return fileBase + line.slice(oldBase.length);
  if (fileBase.startsWith(oldBase)) return fileBase.slice(oldBase.length) + line;
  return fileBase + line.trimStart();
}

/**
 * Split a text fragment into lines for tolerant line-based matching.
 * Strips a single trailing `\n` so multi-line snippets match cleanly against line arrays.
 * @param {string} text
 * @returns {string[]}
 */
function toLines(text) {
  const lf = text.replace(/\r\n/g, '\n');
  if (!lf) return [];
  const parts = lf.split('\n');
  if (lf.endsWith('\n')) parts.pop();
  return parts;
}

/**
 * Format matched line ranges (0-indexed start, count) as human-readable 1-indexed ranges.
 * @param {number[]} starts
 * @param {number} len
 * @returns {string}
 */
function formatMatchRanges(starts, len) {
  return starts
    .map((s) => (len <= 1 ? `line ${s + 1}` : `lines ${s + 1}-${s + len}`))
    .join(', ');
}

/**
 * Build replacement lines for a matched hunk window according to the match tier.
 * Preserves original file context lines for `trimEnd` and `indentShift` matches.
 * @param {string[]} fileLines
 * @param {number} start
 * @param {string[]} newLines
 * @param {Array<{ type: 'context' | 'remove' | 'add', text: string }> | null} hunkOps
 * @param {'exact' | 'trimEnd' | 'indentShift'} tier
 * @param {string} oldBase
 * @param {string} fileBase
 * @returns {string[]}
 */
function buildReplacementLines(fileLines, start, newLines, hunkOps, tier, oldBase, fileBase) {
  if (tier === 'exact') {
    return newLines;
  }
  if (hunkOps) {
    const result = [];
    let oldIdx = 0;
    for (const op of hunkOps) {
      if (op.type === 'context') {
        result.push(fileLines[start + oldIdx]);
        oldIdx += 1;
      } else if (op.type === 'remove') {
        oldIdx += 1;
      } else if (op.type === 'add') {
        result.push(tier === 'indentShift' ? reindentLine(op.text, oldBase, fileBase) : op.text);
      }
    }
    return result;
  }
  if (tier === 'indentShift') {
    return newLines.map((line) => reindentLine(line, oldBase, fileBase));
  }
  return newLines;
}

/**
 * Truncate a single line cleanly for compact error hints.
 * @param {string} line
 * @returns {string}
 */
function truncateHintLine(line) {
  return line.length > NEAREST_HINT_LINE_LEN
    ? `${line.slice(0, NEAREST_HINT_LINE_LEN - 3)}...`
    : line;
}

/**
 * Extract lowercase alphanumeric/underscore tokens from a line for similarity fallback.
 * @param {string} text
 * @returns {Set<string>}
 */
function tokenizeForHint(text) {
  const tokens = text.toLowerCase().match(/[a-z0-9_]+/g);
  return new Set(tokens || []);
}

/**
 * Compute Jaccard similarity between two token sets.
 * @param {Set<string>} a
 * @param {Set<string>} b
 * @returns {number}
 */
function tokenJaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const tok of a) {
    if (b.has(tok)) intersection += 1;
  }
  return intersection / (a.size + b.size - intersection);
}

/**
 * Find a compact nearest-match hint (up to 3 lines) when a hunk fails to match.
 * Uses an inverted index of trimmed non-blank lines first, falling back to token overlap
 * when no trimmed line matches identically.
 * @param {string[]} fileLines
 * @param {string[]} oldLines
 * @param {boolean} [preferEof=false]
 * @returns {string}
 */
function findNearestMatchHint(fileLines, oldLines, preferEof = false) {
  if (fileLines.length === 0 || oldLines.length === 0) return '';
  const oldTrimmed = oldLines.map((l) => l.trim());
  const nonBlankOld = [];
  for (let k = 0; k < oldTrimmed.length; k += 1) {
    if (oldTrimmed[k].length > 0) nonBlankOld.push({ k, text: oldTrimmed[k] });
  }
  if (nonBlankOld.length === 0) return '';

  // Step 1: Inverted index vote for candidate window start indices.
  /** @type {Map<string, number[]>} */
  const lineIndex = new Map();
  for (let i = 0; i < fileLines.length; i += 1) {
    const t = fileLines[i].trim();
    if (!t) continue;
    let bucket = lineIndex.get(t);
    if (!bucket) {
      bucket = [];
      lineIndex.set(t, bucket);
    }
    bucket.push(i);
  }

  const hasRareLine = nonBlankOld.some(({ text }) => {
    const len = lineIndex.get(text)?.length || 0;
    return len > 0 && len <= NEAREST_HINT_MAX_COMMON_HITS;
  });

  /** @type {Map<number, number>} */
  const votes = new Map();
  for (const { k, text } of nonBlankOld) {
    const positions = lineIndex.get(text);
    if (!positions) continue;
    if (hasRareLine && positions.length > NEAREST_HINT_MAX_COMMON_HITS) continue;
    if (positions.length > 200) continue;
    for (const pos of positions) {
      const start = pos - k;
      votes.set(start, (votes.get(start) || 0) + 1);
    }
  }

  if (votes.size > 0) {
    const topCandidates = [...votes.entries()]
      .sort((a, b) => b[1] - a[1] || (preferEof ? b[0] - a[0] : a[0] - b[0]))
      .slice(0, 25);

    let best = null;
    for (const [rawStart] of topCandidates) {
      const start = Math.max(0, Math.min(fileLines.length - 1, rawStart));
      const windowEnd = Math.min(fileLines.length, start + oldLines.length);
      /** @type {Map<string, number>} */
      const windowCounts = new Map();
      for (let i = start; i < windowEnd; i += 1) {
        const t = fileLines[i].trim();
        if (!t) continue;
        windowCounts.set(t, (windowCounts.get(t) || 0) + 1);
      }

      let matchedCount = 0;
      let positionalCount = 0;
      for (let k = 0; k < oldTrimmed.length; k += 1) {
        const t = oldTrimmed[k];
        if (!t) continue;
        const avail = windowCounts.get(t) || 0;
        if (avail > 0) {
          matchedCount += 1;
          windowCounts.set(t, avail - 1);
        }
        const fileLine = fileLines[start + k];
        if (fileLine !== undefined && fileLine.trim() === t) {
          positionalCount += 1;
        }
      }

      if (
        !best ||
        matchedCount > best.matchedCount ||
        (matchedCount === best.matchedCount && positionalCount > best.positionalCount) ||
        (matchedCount === best.matchedCount && positionalCount === best.positionalCount &&
          (preferEof ? start > best.start : start < best.start))
      ) {
        best = { start, matchedCount, positionalCount };
      }
    }

    if (best && best.matchedCount > 0) {
      const showCount = Math.min(NEAREST_HINT_MAX_LINES, Math.max(1, oldLines.length), fileLines.length - best.start);
      const snippet = [];
      for (let offset = 0; offset < showCount; offset += 1) {
        const idx = best.start + offset;
        snippet.push(`  ${idx + 1}: ${truncateHintLine(fileLines[idx])}`);
      }
      return `\nNearest match near line ${best.start + 1} (${best.matchedCount}/${nonBlankOld.length} non-blank lines matched):\n${snippet.join('\n')}`;
    }
  }

  // Step 2: Lightweight token-overlap fallback for near-miss lines (typos / changed literals).
  if (fileLines.length <= NEAREST_HINT_MAX_SCAN_LINES) {
    const target = nonBlankOld[0];
    const targetTokens = tokenizeForHint(target.text);
    if (targetTokens.size === 0) return '';
    let bestScore = 0;
    let bestIdx = -1;
    for (let i = 0; i < fileLines.length; i += 1) {
      const trimmed = fileLines[i].trim();
      if (!trimmed) continue;
      const score = tokenJaccard(targetTokens, tokenizeForHint(trimmed));
      if (score > bestScore || (score === bestScore && preferEof && i > bestIdx)) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1 && bestScore >= NEAREST_HINT_MIN_TOKEN_JACCARD) {
      const anchorStart = Math.max(0, bestIdx - target.k);
      const showCount = Math.min(NEAREST_HINT_MAX_LINES, Math.max(1, oldLines.length), fileLines.length - anchorStart);
      const snippet = [];
      for (let offset = 0; offset < showCount; offset += 1) {
        const idx = anchorStart + offset;
        snippet.push(`  ${idx + 1}: ${truncateHintLine(fileLines[idx])}`);
      }
      return `\nNearest match near line ${bestIdx + 1}:\n${snippet.join('\n')}`;
    }
  }

  return '';
}

/**
 * Test whether `oldLines` matches `fileLines` at a single fixed `start` index
 * using the 3-tier tolerant comparison (exact -> trimEnd -> indentShift).
 * @param {string[]} fileLines
 * @param {number} start
 * @param {string[]} oldLines
 * @param {string[]} newLines
 * @param {Array<{ type: 'context' | 'remove' | 'add', text: string }> | null} hunkOps
 */
function matchWindowAt(fileLines, start, oldLines, newLines, hunkOps) {
  const count = oldLines.length;

  // Tier 1: Exact line match.
  let exactOk = true;
  for (let k = 0; k < count; k += 1) {
    if (fileLines[start + k] !== oldLines[k]) {
      exactOk = false;
      break;
    }
  }
  if (exactOk) {
    return {
      start,
      end: start + count,
      replacementLines: buildReplacementLines(fileLines, start, newLines, hunkOps, 'exact', '', ''),
      tier: 'exact'
    };
  }

  // Tier 2: Trailing-whitespace-trimmed line match.
  let trimOk = true;
  for (let k = 0; k < count; k += 1) {
    if (fileLines[start + k].trimEnd() !== oldLines[k].trimEnd()) {
      trimOk = false;
      break;
    }
  }
  if (trimOk) {
    return {
      start,
      end: start + count,
      replacementLines: buildReplacementLines(fileLines, start, newLines, hunkOps, 'trimEnd', '', ''),
      tier: 'trimEnd'
    };
  }

  // Tier 3: Common-indentation-shifted line match.
  if (oldLines.some((line) => line.trim().length > 0)) {
    const window = fileLines.slice(start, start + count);
    let blankOk = true;
    for (let k = 0; k < count; k += 1) {
      if ((window[k].trim().length === 0) !== (oldLines[k].trim().length === 0)) {
        blankOk = false;
        break;
      }
    }
    if (blankOk) {
      const oldBase = getCommonIndent(oldLines);
      const fileBase = getCommonIndent(window);
      let contentOk = true;
      for (let k = 0; k < count; k += 1) {
        if (oldLines[k].trim().length === 0) continue;
        if (window[k].slice(fileBase.length).trimEnd() !== oldLines[k].slice(oldBase.length).trimEnd()) {
          contentOk = false;
          break;
        }
      }
      if (contentOk) {
        return {
          start,
          end: start + count,
          replacementLines: buildReplacementLines(fileLines, start, newLines, hunkOps, 'indentShift', oldBase, fileBase),
          tier: 'indentShift'
        };
      }
    }
  }

  return null;
}

/**
 * Match `oldLines` against `fileLines` using 3-tier strict-unique tolerant matching:
 *   0. When `endOfFile` is true, check anchored match at EOF first (strictly unique at EOF).
 *   1. Exact line match (LF-normalized)
 *   2. Trailing-whitespace-trimmed line match
 *   3. Common-indentation-shifted line match
 *
 * Returns `{ start, end, replacementLines, tier, anchoredEof? }` or `{ error }`.
 *
 * @param {object} params
 * @param {string[]} params.fileLines
 * @param {string[]} params.oldLines
 * @param {string[]} params.newLines
 * @param {Array<{ type: 'context' | 'remove' | 'add', text: string }> | null} params.hunkOps
 * @param {string} params.shownPath
 * @param {number} params.hunkNumber
 * @param {boolean} [params.endOfFile]
 */
function matchLinesTolerant({ fileLines, oldLines, newLines, hunkOps, shownPath, hunkNumber, endOfFile = false }) {
  const count = oldLines.length;
  if (count === 0) {
    if (fileLines.length === 0) {
      return { start: 0, end: 0, replacementLines: newLines, tier: 'exact' };
    }
    if (endOfFile) {
      return { start: fileLines.length, end: fileLines.length, replacementLines: newLines, tier: 'exact', anchoredEof: true };
    }
    return {
      error: `Hunk #${hunkNumber} in ${shownPath} has no context or removed lines to anchor the insertion. Add context lines.`
    };
  }
  if (count > fileLines.length) {
    const preview = oldLines.slice(0, 2).join(' / ');
    return {
      error: `Hunk #${hunkNumber} in ${shownPath} failed: hunk (${count} lines) is longer than file (${fileLines.length} lines). Target: ${JSON.stringify(preview)}`
    };
  }

  const maxStart = fileLines.length - count;

  // Tier 0: EOF-anchored match when `*** End of File` is set.
  if (endOfFile) {
    const eofMatch = matchWindowAt(fileLines, maxStart, oldLines, newLines, hunkOps);
    if (eofMatch) {
      return { ...eofMatch, anchoredEof: true };
    }
  }

  // Tier 1: Exact line match (LF-normalized).
  const exactMatches = [];
  for (let start = 0; start <= maxStart; start += 1) {
    let ok = true;
    for (let k = 0; k < count; k += 1) {
      if (fileLines[start + k] !== oldLines[k]) {
        ok = false;
        break;
      }
    }
    if (ok) exactMatches.push(start);
  }
  if (exactMatches.length === 1) {
    const start = exactMatches[0];
    return {
      start,
      end: start + count,
      replacementLines: buildReplacementLines(fileLines, start, newLines, hunkOps, 'exact', '', ''),
      tier: 'exact'
    };
  }
  if (exactMatches.length > 1) {
    return {
      error: `Hunk #${hunkNumber} in ${shownPath} is ambiguous (${exactMatches.length} exact matches at ${formatMatchRanges(exactMatches, count)}). Add more context lines.`
    };
  }

  // Tier 2: Trailing-whitespace-trimmed line match.
  const trimmedOld = oldLines.map((line) => line.trimEnd());
  const trimmedMatches = [];
  for (let start = 0; start <= maxStart; start += 1) {
    let ok = true;
    for (let k = 0; k < count; k += 1) {
      if (fileLines[start + k].trimEnd() !== trimmedOld[k]) {
        ok = false;
        break;
      }
    }
    if (ok) trimmedMatches.push(start);
  }
  if (trimmedMatches.length === 1) {
    const start = trimmedMatches[0];
    return {
      start,
      end: start + count,
      replacementLines: buildReplacementLines(fileLines, start, newLines, hunkOps, 'trimEnd', '', ''),
      tier: 'trimEnd'
    };
  }
  if (trimmedMatches.length > 1) {
    return {
      error: `Hunk #${hunkNumber} in ${shownPath} is ambiguous (${trimmedMatches.length} trailing-whitespace-trimmed matches at ${formatMatchRanges(trimmedMatches, count)}). Add more context lines.`
    };
  }

  // Tier 3: Common-indentation-shifted line match.
  if (oldLines.some((line) => line.trim().length > 0)) {
    const oldBase = getCommonIndent(oldLines);
    const oldRelative = oldLines.map((line) => (
      line.trim().length === 0 ? '' : line.slice(oldBase.length).trimEnd()
    ));
    const indentMatches = [];
    for (let start = 0; start <= maxStart; start += 1) {
      const window = fileLines.slice(start, start + count);
      let blankOk = true;
      for (let k = 0; k < count; k += 1) {
        if ((window[k].trim().length === 0) !== (oldLines[k].trim().length === 0)) {
          blankOk = false;
          break;
        }
      }
      if (!blankOk) continue;

      const fileBase = getCommonIndent(window);
      let contentOk = true;
      for (let k = 0; k < count; k += 1) {
        if (oldLines[k].trim().length === 0) continue;
        if (window[k].slice(fileBase.length).trimEnd() !== oldRelative[k]) {
          contentOk = false;
          break;
        }
      }
      if (contentOk) {
        indentMatches.push({ start, fileBase });
      }
    }

    if (indentMatches.length === 1) {
      const { start, fileBase } = indentMatches[0];
      return {
        start,
        end: start + count,
        replacementLines: buildReplacementLines(fileLines, start, newLines, hunkOps, 'indentShift', oldBase, fileBase),
        tier: 'indentShift'
      };
    }
    if (indentMatches.length > 1) {
      const starts = indentMatches.map((m) => m.start);
      return {
        error: `Hunk #${hunkNumber} in ${shownPath} is ambiguous (${indentMatches.length} indentation-shifted matches at ${formatMatchRanges(starts, count)}). Add more context lines.`
      };
    }
  }

  const preview = oldLines.slice(0, 3).map((l) => l.trim()).join(' | ').slice(0, 120);
  const modes = endOfFile
    ? 'EOF-anchored, exact, trailing-whitespace-trimmed, and indentation-shifted'
    : 'exact, trailing-whitespace-trimmed, and indentation-shifted';
  const hint = findNearestMatchHint(fileLines, oldLines, endOfFile);
  return {
    error: `Hunk #${hunkNumber} in ${shownPath} failed: no matching lines found (tried ${modes}). First lines: ${preview}${hint}`
  };
}

/**
 * Parse a Codex-style patch string:
 *   *** Begin Patch
 *   *** Add File: <path>
 *   *** Update File: <path>
 *   *** Move to: <new_path>   (optional, immediately after Update File)
 *   *** End of File           (optional, anchors the preceding hunk at EOF)
 *   *** Delete File: <path>
 *   *** End Patch
 *
 * @param {string} patchText
 * @returns {{ ops?: Array<any>, error?: string }}
 */
export function parseCodexPatch(patchText) {
  if (typeof patchText !== 'string' || !patchText.trim()) {
    return { error: 'patch must be a non-empty string.' };
  }
  const lines = patchText.replace(/\r\n/g, '\n').split('\n');
  const beginIdx = lines.findIndex((line) => line.trim() === '*** Begin Patch');
  if (beginIdx === -1) {
    return { error: 'Invalid patch format: missing "*** Begin Patch" header.' };
  }
  let endIdx = -1;
  for (let i = beginIdx + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '*** End Patch') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    return { error: 'Invalid patch format: missing "*** End Patch" footer.' };
  }

  const ops = [];
  let i = beginIdx + 1;
  while (i < endIdx) {
    const line = lines[i];
    if (line.trim() === '') {
      i += 1;
      continue;
    }

    if (line.startsWith('*** Add File: ')) {
      const filePath = line.slice('*** Add File: '.length).trim();
      if (!filePath) {
        return { error: `Line ${i + 1}: "*** Add File:" is missing a file path.` };
      }
      i += 1;
      const addLines = [];
      while (i < endIdx && !lines[i].startsWith('*** ')) {
        const cur = lines[i];
        if (!cur.startsWith('+')) {
          return { error: `Line ${i + 1} in Add File "${filePath}": expected line starting with "+".` };
        }
        addLines.push(cur.slice(1));
        i += 1;
      }
      ops.push({
        action: 'add',
        path: filePath,
        content: addLines.length > 0 ? `${addLines.join('\n')}\n` : ''
      });
      continue;
    }

    if (line.startsWith('*** Delete File: ')) {
      const filePath = line.slice('*** Delete File: '.length).trim();
      if (!filePath) {
        return { error: `Line ${i + 1}: "*** Delete File:" is missing a file path.` };
      }
      ops.push({ action: 'delete', path: filePath });
      i += 1;
      continue;
    }

    if (line.startsWith('*** Update File: ')) {
      const filePath = line.slice('*** Update File: '.length).trim();
      if (!filePath) {
        return { error: `Line ${i + 1}: "*** Update File:" is missing a file path.` };
      }
      i += 1;

      let moveTo;
      if (i < endIdx && lines[i].startsWith('*** Move to:')) {
        moveTo = lines[i].slice('*** Move to:'.length).trim();
        if (!moveTo) {
          return { error: `Line ${i + 1} in Update File "${filePath}": "*** Move to:" is missing a file path.` };
        }
        i += 1;
        if (i < endIdx && lines[i].startsWith('*** Move to:')) {
          return { error: `Line ${i + 1} in Update File "${filePath}": duplicate "*** Move to:" directive.` };
        }
      }

      const hunks = [];
      let currentHunk = null;

      const flushHunk = () => {
        if (!currentHunk) return false;
        // Drop accidental trailing blank separator lines only if they were unprefixed empty lines.
        while (currentHunk.ops.length > 0 && currentHunk.ops[currentHunk.ops.length - 1].implicitBlank) {
          currentHunk.ops.pop();
        }
        const hadOps = currentHunk.ops.length > 0;
        if (hadOps) {
          const entry = { hunkOps: currentHunk.ops };
          if (currentHunk.endOfFile) {
            entry.endOfFile = true;
          }
          hunks.push(entry);
        }
        currentHunk = null;
        return hadOps;
      };

      while (i < endIdx) {
        const cur = lines[i];
        if (cur.trim() === '*** End of File') {
          if (!currentHunk) {
            return { error: `Line ${i + 1} in Update File "${filePath}": "*** End of File" must follow hunk lines.` };
          }
          currentHunk.endOfFile = true;
          const hadOps = flushHunk();
          if (!hadOps) {
            return { error: `Line ${i + 1} in Update File "${filePath}": "*** End of File" must follow hunk lines.` };
          }
          i += 1;
          continue;
        }
        if (cur.startsWith('*** Move to:')) {
          return { error: `Line ${i + 1} in Update File "${filePath}": "*** Move to:" must appear immediately after "*** Update File:".` };
        }
        if (cur.startsWith('*** ')) {
          break;
        }
        if (cur.startsWith('@@')) {
          flushHunk();
          currentHunk = { ops: [], endOfFile: false };
          i += 1;
          continue;
        }
        if (cur.startsWith(' ') || cur.startsWith('-') || cur.startsWith('+')) {
          if (!currentHunk) {
            currentHunk = { ops: [], endOfFile: false };
          }
          const prefix = cur[0];
          currentHunk.ops.push({
            type: prefix === ' ' ? 'context' : (prefix === '-' ? 'remove' : 'add'),
            text: cur.slice(1)
          });
          i += 1;
          continue;
        }
        if (cur === '') {
          if (currentHunk) {
            currentHunk.ops.push({ type: 'context', text: '', implicitBlank: true });
          }
          i += 1;
          continue;
        }
        return { error: `Line ${i + 1} in Update File "${filePath}": unexpected hunk line ${JSON.stringify(cur.slice(0, 60))}.` };
      }

      flushHunk();
      if (hunks.length === 0 && !moveTo) {
        return { error: `Update File "${filePath}" contains no hunks.` };
      }
      const updateOp = { action: 'update', path: filePath, hunks };
      if (moveTo) {
        updateOp.moveTo = moveTo;
      }
      ops.push(updateOp);
      continue;
    }

    return { error: `Line ${i + 1}: unrecognized patch directive ${JSON.stringify(line)}.` };
  }

  if (ops.length === 0) {
    return { error: 'Patch contains no file operations.' };
  }
  return { ops };
}

/**
 * Normalize structured `files[]` input into the same internal op format.
 * @param {any} files
 * @returns {{ ops?: Array<any>, error?: string }}
 */
function parseStructuredFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return { error: 'files must be a non-empty array.' };
  }

  const ops = [];
  for (let i = 0; i < files.length; i += 1) {
    const entry = files[i];
    if (!entry || typeof entry !== 'object') {
      return { error: `files[${i}] must be an object.` };
    }
    if (typeof entry.path !== 'string' || !entry.path.trim()) {
      return { error: `files[${i}].path must be a non-empty string.` };
    }
    const hasContent = entry.content !== undefined;
    const hasHunks = entry.hunks !== undefined;
    const action = entry.action || (hasHunks ? 'update' : (hasContent ? 'add' : 'update'));

    if (action !== 'add' && action !== 'update' && action !== 'delete') {
      return { error: `files[${i}].action must be "update", "add", or "delete" (got ${JSON.stringify(action)}).` };
    }

    if (action === 'add') {
      if (hasHunks) {
        return { error: `files[${i}] (${entry.path}): "add" action must not specify hunks.` };
      }
      if (typeof entry.content !== 'string') {
        return { error: `files[${i}] (${entry.path}): "add" action requires string content.` };
      }
      ops.push({ action: 'add', path: entry.path, content: entry.content });
      continue;
    }

    if (action === 'delete') {
      ops.push({ action: 'delete', path: entry.path });
      continue;
    }

    // action === 'update'
    if (hasContent) {
      return { error: `files[${i}] (${entry.path}): "update" action must use hunks[] instead of content.` };
    }
    const hasMoveTo = entry.moveTo !== undefined;
    let moveTo;
    if (hasMoveTo) {
      if (typeof entry.moveTo !== 'string' || !entry.moveTo.trim()) {
        return { error: `files[${i}] (${entry.path}): moveTo must be a non-empty string.` };
      }
      moveTo = entry.moveTo;
    }
    const hunksList = entry.hunks === undefined && hasMoveTo ? [] : entry.hunks;
    if (!Array.isArray(hunksList) || (hunksList.length === 0 && !hasMoveTo)) {
      return { error: `files[${i}] (${entry.path}): "update" action requires a non-empty hunks[] array.` };
    }
    const normalizedHunks = [];
    for (let h = 0; h < hunksList.length; h += 1) {
      const hunk = hunksList[h];
      if (!hunk || typeof hunk.oldText !== 'string' || hunk.oldText.length === 0) {
        return { error: `files[${i}].hunks[${h}] (${entry.path}): oldText must be a non-empty string.` };
      }
      if (typeof hunk.newText !== 'string') {
        return { error: `files[${i}].hunks[${h}] (${entry.path}): newText must be a string.` };
      }
      normalizedHunks.push({ oldText: hunk.oldText, newText: hunk.newText });
    }
    const updateOp = { action: 'update', path: entry.path, hunks: normalizedHunks };
    if (moveTo !== undefined) {
      updateOp.moveTo = moveTo;
    }
    ops.push(updateOp);
  }

  return { ops };
}

/**
 * Compute a compact unified diff and line-change counts between `oldLines` and `newLines`
 * for an update (or update + move) operation using exact changed line spans.
 * @param {string} oldPosixPath
 * @param {string[]} oldLines
 * @param {string[]} newLines
 * @param {string} [newPosixPath]
 * @returns {{ diffLines: string[], additions: number, deletions: number }}
 */
function buildUpdateDiff(oldPosixPath, oldLines, newLines, newPosixPath = oldPosixPath) {
  const isRename = newPosixPath !== oldPosixPath;
  const renameHeaders = isRename
    ? [`rename from ${oldPosixPath}`, `rename to ${newPosixPath}`]
    : [];

  // Trim common prefix and suffix to locate changed core windows without O(n*m) DP.
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldEnd = oldLines.length - suffix;
  const newEnd = newLines.length - suffix;
  const additions = newEnd - prefix;
  const deletions = oldEnd - prefix;

  if (additions === 0 && deletions === 0) {
    if (isRename) {
      return {
        diffLines: [
          `--- a/${oldPosixPath}`,
          `+++ b/${newPosixPath}`,
          'similarity index 100%',
          ...renameHeaders
        ],
        additions: 0,
        deletions: 0
      };
    }
    return { diffLines: [], additions: 0, deletions: 0 };
  }

  const ctxStart = Math.max(0, prefix - DIFF_CONTEXT_LINES);
  const oldCtxEnd = Math.min(oldLines.length, oldEnd + DIFF_CONTEXT_LINES);
  const newCtxEnd = Math.min(newLines.length, newEnd + DIFF_CONTEXT_LINES);

  const oldCount = oldCtxEnd - ctxStart;
  const newCount = newCtxEnd - ctxStart;
  const oldHeaderStart = oldCount === 0 ? ctxStart : ctxStart + 1;
  const newHeaderStart = newCount === 0 ? ctxStart : ctxStart + 1;

  const diffLines = [
    ...renameHeaders,
    `--- a/${oldPosixPath}`,
    `+++ b/${newPosixPath}`,
    `@@ -${oldHeaderStart},${oldCount} +${newHeaderStart},${newCount} @@`
  ];
  for (let i = ctxStart; i < prefix; i += 1) diffLines.push(` ${oldLines[i]}`);
  for (let i = prefix; i < oldEnd; i += 1) diffLines.push(`-${oldLines[i]}`);
  for (let i = prefix; i < newEnd; i += 1) diffLines.push(`+${newLines[i]}`);
  for (let i = oldEnd; i < oldCtxEnd; i += 1) diffLines.push(` ${oldLines[i]}`);

  return { diffLines, additions, deletions };
}

/**
 * Create parent directories for `filePath`, recording any newly created directories
 * shallowest-first so reverse iteration cleans them up deepest-first on rollback.
 * @param {string} filePath
 * @param {string[]} createdDirs
 */
async function ensureParentDir(filePath, createdDirs) {
  const dir = dirname(filePath);
  const toCreate = [];
  let cursor = dir;
  while (true) {
    try {
      await lstat(cursor);
      break;
    } catch (error) {
      if (error?.code !== 'ENOENT') break;
      toCreate.push(cursor);
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  if (toCreate.length > 0) {
    await mkdir(dir, { recursive: true });
    for (let i = toCreate.length - 1; i >= 0; i -= 1) {
      createdDirs.push(toCreate[i]);
    }
  }
}

/**
 * Cap combined unified diff text cleanly for tool responses.
 * @param {string[]} lines
 * @returns {string}
 */
function capDiffOutput(lines) {
  if (lines.length === 0) return '';
  let truncated = false;
  let kept = lines;
  if (kept.length > MAX_DIFF_LINES) {
    kept = kept.slice(0, MAX_DIFF_LINES);
    truncated = true;
  }
  let text = kept.join('\n');
  if (Buffer.byteLength(text, 'utf8') > MAX_DIFF_BYTES) {
    const out = [];
    let bytes = 0;
    for (const line of kept) {
      const lineBytes = Buffer.byteLength(line, 'utf8') + (out.length > 0 ? 1 : 0);
      if (out.length > 0 && bytes + lineBytes > MAX_DIFF_BYTES) {
        truncated = true;
        break;
      }
      out.push(line);
      bytes += lineBytes;
    }
    text = out.join('\n');
  }
  if (truncated) {
    text = `${text}\n... [diff truncated]`;
  }
  return text;
}

/**
 * Create the multi-file atomic tolerant `apply_patch` tool.
 * @param {{ workspaceRoot?: string }} [options]
 */
export function createApplyPatchTool({ workspaceRoot = process.cwd() } = {}) {
  const { workspace, resolveFilePath, displayPath } = createPathHelpers(workspaceRoot);

  /**
   * Validate a path strictly inside `workspaceRoot`, blocking null bytes, traversal,
   * protected internal directories, and symlinks escaping the workspace.
   * @param {string} rawPath
   * @returns {Promise<{ target?: string, shownPath?: string, posixPath?: string, error?: string }>}
   */
  const validatePath = async (rawPath) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      return { error: 'Patch path must be a non-empty string.' };
    }
    if (rawPath.includes('\0')) {
      return { error: `Invalid path containing null byte: ${JSON.stringify(rawPath)}` };
    }

    let resolved;
    try {
      resolved = resolveFilePath(rawPath.trim());
    } catch (err) {
      return { error: err?.message || `Invalid path: ${rawPath}` };
    }

    if (!isPathInside(workspace, resolved)) {
      return { error: `Path escapes workspace root: ${rawPath}` };
    }
    const rel = relative(workspace, resolved);
    if (!rel) {
      return { error: 'Operation on the workspace root directory is not allowed.' };
    }

    const posixPath = toPosix(rel);
    const lowerParts = posixPath.split('/').filter(Boolean).map((p) => p.toLowerCase());
    const protectedSeg = findProtectedSegment(lowerParts);
    if (protectedSeg) {
      return { error: `Refusing to modify protected directory "${protectedSeg}": ${posixPath}` };
    }

    const realWorkspace = await resolveNearestRealpath(workspace);
    if (realWorkspace) {
      const realAncestor = await resolveNearestRealpath(dirname(resolved));
      if (realAncestor && !isPathInside(realWorkspace, realAncestor)) {
        return { error: `Path escapes workspace root via symlink: ${rawPath}` };
      }
      // If the target itself exists and is a symlink, verify its destination stays inside workspace.
      try {
        const info = await lstat(resolved);
        if (info.isSymbolicLink()) {
          const realTarget = await realpath(resolved);
          if (!isPathInside(realWorkspace, realTarget)) {
            return { error: `Symlink target escapes workspace root: ${rawPath}` };
          }
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          return { error: `Failed to inspect path ${rawPath}: ${error?.message || String(error)}` };
        }
      }
    }

    return {
      target: resolved,
      shownPath: displayPath(resolved),
      posixPath
    };
  };

  return {
    name: 'apply_patch',
    label: 'Apply Patch',
    description: 'Atomically apply a multi-file patch (add, update, delete) with tolerant matching (exact -> trailing-whitespace-trimmed -> indentation-shifted) and EOL preservation. Accepts either a Codex-style `patch` string or a structured `files` array.',
    promptSnippet: 'apply_patch: Multi-file atomic patch (Codex `patch` or structured `files[]`) with tolerant unique matching & CRLF preservation.',
    parameters: {
      type: 'object',
      properties: {
        patch: {
          type: 'string',
          description: 'Codex-style patch string (*** Begin Patch / *** Add File: / *** Update File: / *** Move to: / *** Delete File: / *** End of File / *** End Patch with @@ hunks).'
        },
        files: {
          type: 'array',
          description: 'Structured multi-file operations applied atomically.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'File path relative to workspace.' },
              action: { type: 'string', enum: ['update', 'add', 'delete'], description: 'Operation type (default: "update" when hunks provided, "add" when content provided).' },
              moveTo: { type: 'string', description: 'Optional destination path relative to workspace for update action.' },
              content: { type: 'string', description: 'Full file content for add action.' },
              hunks: {
                type: 'array',
                description: 'Replacement hunks for update action.',
                items: {
                  type: 'object',
                  properties: {
                    oldText: { type: 'string' },
                    newText: { type: 'string' }
                  },
                  required: ['oldText', 'newText'],
                  additionalProperties: false
                }
              }
            },
            required: ['path'],
            additionalProperties: false
          }
        }
      },
      additionalProperties: false
    },
    execute: async ({ patch, files } = {}) => {
      const hasPatch = patch !== undefined;
      const hasFiles = files !== undefined;
      if (hasPatch && hasFiles) {
        return {
          content: 'Provide either "patch" or "files", not both.',
          details: null,
          isError: true
        };
      }
      if (!hasPatch && !hasFiles) {
        return {
          content: 'Must provide either a Codex-style "patch" string or a "files" array.',
          details: null,
          isError: true
        };
      }

      const parsed = hasPatch ? parseCodexPatch(patch) : parseStructuredFiles(files);
      if (parsed.error) {
        return {
          content: `${parsed.error} No files were modified.`,
          details: null,
          isError: true
        };
      }

      // Phase 1: Validate ALL paths and compute ALL new file contents in memory.
      /** @type {Array<any>} */
      const plan = [];
      const seenPaths = new Set();
      const allDiffLines = [];

      for (const op of parsed.ops) {
        const validated = await validatePath(op.path);
        if (validated.error) {
          return {
            content: `${validated.error} No files were modified.`,
            details: { failedPath: op.path },
            isError: true
          };
        }
        const { target, shownPath, posixPath } = validated;
        const dedupeKey = process.platform === 'win32' ? target.toLowerCase() : target;
        if (seenPaths.has(dedupeKey)) {
          return {
            content: `Duplicate operation for file ${posixPath} in the same patch. No files were modified.`,
            details: { failedPath: posixPath },
            isError: true
          };
        }
        seenPaths.add(dedupeKey);

        if (op.action === 'add') {
          let exists = false;
          try {
            await lstat(target);
            exists = true;
          } catch (error) {
            if (error?.code !== 'ENOENT') {
              return {
                content: `Failed to inspect ${posixPath}: ${error?.message || String(error)}. No files were modified.`,
                details: { failedPath: posixPath },
                isError: true
              };
            }
          }
          if (exists) {
            return {
              content: `Cannot add ${posixPath}: file already exists. Use update instead. No files were modified.`,
              details: { failedPath: posixPath, code: 'EEXIST' },
              isError: true
            };
          }
          const bytes = Buffer.byteLength(op.content, 'utf8');
          if (bytes > CORE_MAX_WRITE_BYTES) {
            return {
              content: `Added file ${posixPath} exceeds max size (${bytes} > ${CORE_MAX_WRITE_BYTES} bytes). No files were modified.`,
              details: { failedPath: posixPath, bytes, maxBytes: CORE_MAX_WRITE_BYTES },
              isError: true
            };
          }
          const { lines: newLines } = splitFileContent(op.content);
          const diffLines = [
            '--- /dev/null',
            `+++ b/${posixPath}`,
            ...(newLines.length > 0 ? [`@@ -0,0 +1,${newLines.length} @@`, ...newLines.map((l) => `+${l}`)] : [])
          ];
          allDiffLines.push(...diffLines);
          plan.push({
            action: 'add',
            target,
            shownPath,
            posixPath,
            content: op.content,
            additions: newLines.length,
            deletions: 0
          });
          continue;
        }

        // For delete & update, target must exist and be a file.
        let info;
        try {
          info = await lstat(target);
        } catch (error) {
          const msg = error?.code === 'ENOENT'
            ? `File not found: ${posixPath}`
            : `Failed to inspect ${posixPath}: ${error?.message || String(error)}`;
          return {
            content: `${msg}. No files were modified.`,
            details: { failedPath: posixPath, code: error?.code },
            isError: true
          };
        }
        if (info.isDirectory()) {
          return {
            content: `Cannot ${op.action} directory ${posixPath}: only files are supported. No files were modified.`,
            details: { failedPath: posixPath, code: 'EISDIR' },
            isError: true
          };
        }

        let originalBuffer;
        try {
          originalBuffer = await readFile(target);
        } catch (error) {
          return {
            content: `Failed to read ${posixPath}: ${error?.message || String(error)}. No files were modified.`,
            details: { failedPath: posixPath },
            isError: true
          };
        }

        if (op.action === 'delete') {
          const { lines: fileLines } = splitFileContent(originalBuffer.toString('utf8'));
          const diffLines = [
            `--- a/${posixPath}`,
            '+++ /dev/null',
            ...(fileLines.length > 0 ? [`@@ -1,${fileLines.length} +0,0 @@`, ...fileLines.map((l) => `-${l}`)] : [])
          ];
          allDiffLines.push(...diffLines);
          plan.push({
            action: 'delete',
            target,
            shownPath,
            posixPath,
            originalBuffer,
            additions: 0,
            deletions: fileLines.length
          });
          continue;
        }

        // Validate optional `moveTo` destination for update operations.
        let isMove = false;
        let destTarget = target;
        let destShownPath = shownPath;
        let destPosixPath = posixPath;
        if (op.moveTo !== undefined) {
          const destValidated = await validatePath(op.moveTo);
          if (destValidated.error) {
            return {
              content: `${destValidated.error} No files were modified.`,
              details: { failedPath: op.moveTo, movedFrom: posixPath },
              isError: true
            };
          }
          const destKey = process.platform === 'win32'
            ? destValidated.target.toLowerCase()
            : destValidated.target;

          if (destKey !== dedupeKey) {
            if (seenPaths.has(destKey)) {
              return {
                content: `Move destination ${destValidated.posixPath} collides with another operation in the same patch. No files were modified.`,
                details: { failedPath: destValidated.posixPath, movedFrom: posixPath },
                isError: true
              };
            }
            let destExists = false;
            try {
              await lstat(destValidated.target);
              destExists = true;
            } catch (error) {
              if (error?.code !== 'ENOENT') {
                return {
                  content: `Failed to inspect move destination ${destValidated.posixPath}: ${error?.message || String(error)}. No files were modified.`,
                  details: { failedPath: destValidated.posixPath, movedFrom: posixPath },
                  isError: true
                };
              }
            }
            if (destExists) {
              return {
                content: `Cannot move ${posixPath} to ${destValidated.posixPath}: destination already exists. No files were modified.`,
                details: { failedPath: destValidated.posixPath, movedFrom: posixPath, code: 'EEXIST' },
                isError: true
              };
            }
            seenPaths.add(destKey);
            isMove = true;
            destTarget = destValidated.target;
            destShownPath = destValidated.shownPath;
            destPosixPath = destValidated.posixPath;
          }
        }

        // Pure move (no hunks): preserve exact bytes (safe even for non-UTF8 content).
        if (op.hunks.length === 0) {
          if (isMove) {
            allDiffLines.push(
              `--- a/${posixPath}`,
              `+++ b/${destPosixPath}`,
              'similarity index 100%',
              `rename from ${posixPath}`,
              `rename to ${destPosixPath}`
            );
          }
          plan.push({
            action: 'update',
            target,
            shownPath,
            posixPath,
            destTarget,
            destShownPath,
            destPosixPath,
            isMove,
            noWrite: !isMove,
            originalBuffer,
            content: originalBuffer,
            tiers: [],
            additions: 0,
            deletions: 0
          });
          continue;
        }

        const originalRaw = originalBuffer.toString('utf8');
        const { normalized, lines: fileLines, eol } = splitFileContent(originalRaw);

        // action === 'update': resolve all hunks into character-offset edits on `normalized`.
        const lineStarts = computeLineStarts(fileLines);
        const resolvedEdits = [];
        const tiersUsed = new Set();

        for (let h = 0; h < op.hunks.length; h += 1) {
          const hunk = op.hunks[h];
          const hunkNumber = h + 1;

          if (hunk.hunkOps) {
            // Codex hunk format: always line-based 3-tier tolerant matching.
            const oldLines = [];
            const newLines = [];
            for (const hop of hunk.hunkOps) {
              if (hop.type === 'context') {
                oldLines.push(hop.text);
                newLines.push(hop.text);
              } else if (hop.type === 'remove') {
                oldLines.push(hop.text);
              } else if (hop.type === 'add') {
                newLines.push(hop.text);
              }
            }

            const matched = matchLinesTolerant({
              fileLines,
              oldLines,
              newLines,
              hunkOps: hunk.hunkOps,
              shownPath: posixPath,
              hunkNumber,
              endOfFile: Boolean(hunk.endOfFile)
            });
            if (matched.error) {
              const sep = matched.error.includes('\n') ? '\n' : ' ';
              return {
                content: `${matched.error}${sep}No files were modified.`,
                details: { failedPath: posixPath, hunkIndex: h },
                isError: true
              };
            }
            tiersUsed.add(matched.tier);

            const startOffset = matched.start < fileLines.length ? lineStarts[matched.start] : normalized.length;
            const endOffset = matched.end < fileLines.length ? lineStarts[matched.end] : normalized.length;
            const spanHasTrailingNl = matched.end < fileLines.length || normalized.endsWith('\n');
            const needsLeadingNl =
              matched.start === fileLines.length &&
              matched.end === fileLines.length &&
              normalized.length > 0 &&
              !normalized.endsWith('\n') &&
              matched.replacementLines.length > 0;
            const newText = matched.replacementLines.length > 0
              ? `${needsLeadingNl ? '\n' : ''}${matched.replacementLines.join('\n')}${spanHasTrailingNl ? '\n' : ''}`
              : '';
            resolvedEdits.push({ hunkNumber, startOffset, endOffset, newText });
            continue;
          }

          // Structured hunk format ({ oldText, newText }).
          const oldLf = hunk.oldText.replace(/\r\n/g, '\n');
          const newLf = hunk.newText.replace(/\r\n/g, '\n');
          const positions = findAllOccurrences(normalized, oldLf);

          if (positions.length > 1) {
            const lineNums = positions.map((pos) => `line ${offsetToLineNumber(normalized, pos)}`).join(', ');
            return {
              content: `Hunk #${hunkNumber} in ${posixPath} is ambiguous (${positions.length} exact matches at ${lineNums}). Add more context. No files were modified.`,
              details: { failedPath: posixPath, hunkIndex: h, matchCount: positions.length },
              isError: true
            };
          }

          if (positions.length === 1) {
            tiersUsed.add('exact');
            const startOffset = positions[0];
            resolvedEdits.push({
              hunkNumber,
              startOffset,
              endOffset: startOffset + oldLf.length,
              newText: newLf
            });
            continue;
          }

          // Fallback to tolerant line-based matching (trimEnd -> indentShift).
          const oldLines = toLines(oldLf);
          const newLines = toLines(newLf);
          const matched = matchLinesTolerant({
            fileLines,
            oldLines,
            newLines,
            hunkOps: null,
            shownPath: posixPath,
            hunkNumber
          });
          if (matched.error) {
            const sep = matched.error.includes('\n') ? '\n' : ' ';
            return {
              content: `${matched.error}${sep}No files were modified.`,
              details: { failedPath: posixPath, hunkIndex: h },
              isError: true
            };
          }
          tiersUsed.add(matched.tier);

          const startOffset = matched.start < fileLines.length ? lineStarts[matched.start] : normalized.length;
          const endOffset = matched.end < fileLines.length ? lineStarts[matched.end] : normalized.length;
          const spanHasTrailingNl = matched.end < fileLines.length || normalized.endsWith('\n');
          const replText = matched.replacementLines.length > 0
            ? `${matched.replacementLines.join('\n')}${spanHasTrailingNl ? '\n' : ''}`
            : '';
          resolvedEdits.push({ hunkNumber, startOffset, endOffset, newText: replText });
        }

        // Check for overlapping hunks.
        const sortedAsc = [...resolvedEdits].sort((a, b) => a.startOffset - b.startOffset);
        for (let k = 1; k < sortedAsc.length; k += 1) {
          const prev = sortedAsc[k - 1];
          const curr = sortedAsc[k];
          if (curr.startOffset < prev.endOffset) {
            return {
              content: `Overlapping hunks detected in ${posixPath} between hunk #${prev.hunkNumber} and hunk #${curr.hunkNumber}. No files were modified.`,
              details: { failedPath: posixPath, conflict: [prev.hunkNumber, curr.hunkNumber] },
              isError: true
            };
          }
        }

        // Apply bottom-to-top to keep offsets valid.
        let updatedLf = normalized;
        for (let k = sortedAsc.length - 1; k >= 0; k -= 1) {
          const e = sortedAsc[k];
          updatedLf = updatedLf.slice(0, e.startOffset) + e.newText + updatedLf.slice(e.endOffset);
        }

        // Restore original file EOL (\r\n vs \n).
        const finalContent = eol === '\r\n' ? updatedLf.replace(/\n/g, '\r\n') : updatedLf;
        const bytesAfter = Buffer.byteLength(finalContent, 'utf8');
        if (bytesAfter > CORE_MAX_WRITE_BYTES) {
          return {
            content: `Updated file ${posixPath} exceeds max size (${bytesAfter} > ${CORE_MAX_WRITE_BYTES} bytes). No files were modified.`,
            details: { failedPath: posixPath, bytesAfter, maxBytes: CORE_MAX_WRITE_BYTES },
            isError: true
          };
        }

        const { lines: updatedLines } = splitFileContent(updatedLf);
        const { diffLines, additions, deletions } = buildUpdateDiff(posixPath, fileLines, updatedLines, destPosixPath);
        allDiffLines.push(...diffLines);

        plan.push({
          action: 'update',
          target,
          shownPath,
          posixPath,
          destTarget,
          destShownPath,
          destPosixPath,
          isMove,
          noWrite: false,
          originalBuffer,
          content: Buffer.from(finalContent, 'utf8'),
          eol,
          tiers: [...tiersUsed],
          additions,
          deletions
        });
      }

      // Phase 2: All validations & computations succeeded — commit atomically with rollback on failure.
      /** @type {Array<() => Promise<void>>} */
      const rollbackActions = [];
      /** @type {string[]} */
      const createdDirs = [];
      const filesSummary = [];
      let activePath = null;

      try {
        for (const item of plan) {
          activePath = item.isMove ? item.destPosixPath : item.posixPath;
          if (item.action === 'add') {
            await ensureParentDir(item.target, createdDirs);
            await writeFile(item.target, item.content, { encoding: 'utf8', flag: 'wx' });
            rollbackActions.push(async () => { await unlink(item.target); });
          } else if (item.action === 'update') {
            if (item.isMove) {
              await ensureParentDir(item.destTarget, createdDirs);
              await writeFile(item.destTarget, item.content, { flag: 'wx' });
              rollbackActions.push(async () => { await unlink(item.destTarget); });
              await unlink(item.target);
              rollbackActions.push(async () => { await writeFile(item.target, item.originalBuffer); });
            } else if (!item.noWrite) {
              await ensureParentDir(item.target, createdDirs);
              await writeFile(item.target, item.content);
              rollbackActions.push(async () => { await writeFile(item.target, item.originalBuffer); });
            }
          } else if (item.action === 'delete') {
            await unlink(item.target);
            rollbackActions.push(async () => { await writeFile(item.target, item.originalBuffer); });
          }

          if (item.isMove) {
            filesSummary.push({
              path: item.destPosixPath,
              action: item.action,
              additions: item.additions,
              deletions: item.deletions,
              movedFrom: item.posixPath,
              moveTo: item.destPosixPath
            });
          } else {
            filesSummary.push({
              path: item.posixPath,
              action: item.action,
              additions: item.additions,
              deletions: item.deletions
            });
          }
        }
      } catch (error) {
        const rollbackErrors = [];
        for (let r = rollbackActions.length - 1; r >= 0; r -= 1) {
          try {
            await rollbackActions[r]();
          } catch (rbErr) {
            rollbackErrors.push(rbErr?.message || String(rbErr));
          }
        }
        for (let d = createdDirs.length - 1; d >= 0; d -= 1) {
          try {
            await rmdir(createdDirs[d]);
          } catch {
            // Directory may already be removed or non-empty.
          }
        }
        const suffix = rollbackErrors.length > 0
          ? ` Rollback encountered errors: ${rollbackErrors.join('; ')}`
          : ' All prior changes were rolled back.';
        return {
          content: `Failed to apply patch at ${activePath || 'commit'}: ${error?.message || String(error)}.${suffix}`,
          details: {
            failedPath: activePath,
            code: error?.code,
            rolledBack: rollbackErrors.length === 0,
            ...(rollbackErrors.length > 0 ? { rollbackErrors } : {})
          },
          isError: true
        };
      }

      const diff = capDiffOutput(allDiffLines);
      const totalAdd = filesSummary.reduce((sum, f) => sum + f.additions, 0);
      const totalDel = filesSummary.reduce((sum, f) => sum + f.deletions, 0);
      const headline = `Applied patch to ${filesSummary.length} file(s) (+${totalAdd} -${totalDel}):`;
      const listLines = filesSummary.map((f) => {
        if (f.movedFrom && f.moveTo) {
          return `  R ${f.movedFrom} -> ${f.moveTo} (+${f.additions} -${f.deletions})`;
        }
        const tag = f.action === 'add' ? 'A' : (f.action === 'delete' ? 'D' : 'M');
        return `  ${tag} ${f.path} (+${f.additions} -${f.deletions})`;
      });
      const content = [headline, ...listLines, ...(diff ? ['', diff] : [])].join('\n');

      return {
        content,
        details: {
          files: filesSummary,
          diff
        },
        isError: false
      };
    }
  };
}
