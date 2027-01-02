/**
 * Pure multi-file unified diff parser, 2-column split hunk builder,
 * bounded token-level LCS word diff, and XSS-safe DOM renderer.
 *
 * Zero external dependencies; browser-safe ESM.
 */

const TOKEN_RE = /(\s+|[A-Za-z0-9_$]+|[^\sA-Za-z0-9_$])/g;
const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/;

const META_PREFIXES = [
  'diff --git ',
  'index ',
  'new file mode ',
  'deleted file mode ',
  'similarity index ',
  'dissimilarity index ',
  'rename from ',
  'rename to ',
  'copy from ',
  'copy to ',
  'old mode ',
  'new mode ',
  'Binary files ',
  'GIT binary patch',
];

/**
 * Unescape a git C-quoted path if wrapped in double quotes.
 * @param {string} token
 * @returns {string}
 */
function unquoteGitPath(token) {
  const s = token.trim();
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) {
    return s;
  }
  const inner = s.slice(1, -1);
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\' || i + 1 >= inner.length) {
      out += ch;
      continue;
    }
    const next = inner[++i];
    switch (next) {
      case '\\':
        out += '\\';
        break;
      case '"':
        out += '"';
        break;
      case 't':
        out += '\t';
        break;
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      default: {
        // Octal escape sequence (e.g. \303\251)
        if (next >= '0' && next <= '7') {
          let oct = next;
          while (oct.length < 3 && i + 1 < inner.length && inner[i + 1] >= '0' && inner[i + 1] <= '7') {
            oct += inner[++i];
          }
          out += String.fromCharCode(parseInt(oct, 8));
        } else {
          out += next;
        }
        break;
      }
    }
  }
  return out;
}

/**
 * Strip standard git `a/` or `b/` prefix if present.
 * @param {string} rawPath
 * @param {'a'|'b'|'either'} side
 * @returns {string}
 */
function stripGitPrefix(rawPath, side) {
  if (!rawPath || rawPath === '/dev/null') return rawPath;
  if (side === 'a' && rawPath.startsWith('a/')) return rawPath.slice(2);
  if (side === 'b' && rawPath.startsWith('b/')) return rawPath.slice(2);
  if (side === 'either') {
    if (rawPath.startsWith('a/') || rawPath.startsWith('b/')) return rawPath.slice(2);
  }
  return rawPath;
}

/**
 * Parse `diff --git a/... b/...` header into `{ oldPath, newPath }`.
 * Handles quoted paths and unquoted paths containing spaces.
 * @param {string} line
 * @returns {{ oldPath: string, newPath: string }}
 */
function parseDiffGitLine(line) {
  const rest = line.slice('diff --git '.length).trim();
  if (!rest) return { oldPath: '', newPath: '' };

  if (rest.startsWith('"')) {
    const tokens = [];
    let i = 0;
    while (i < rest.length && tokens.length < 2) {
      while (i < rest.length && rest[i] === ' ') i++;
      if (i >= rest.length) break;
      if (rest[i] === '"') {
        let j = i + 1;
        while (j < rest.length) {
          if (rest[j] === '\\') {
            j += 2;
            continue;
          }
          if (rest[j] === '"') {
            j++;
            break;
          }
          j++;
        }
        tokens.push(unquoteGitPath(rest.slice(i, j)));
        i = j;
      } else {
        let j = i;
        while (j < rest.length && rest[j] !== ' ') j++;
        tokens.push(rest.slice(i, j));
        i = j;
      }
    }
    return {
      oldPath: stripGitPrefix(tokens[0] ?? '', 'a'),
      newPath: stripGitPrefix(tokens[1] ?? '', 'b'),
    };
  }

  // Try matching identical paths first: `a/<X> b/<X>`
  if (rest.startsWith('a/')) {
    let idx = rest.indexOf(' b/');
    while (idx !== -1) {
      const left = rest.slice(2, idx);
      const right = rest.slice(idx + 3);
      if (left === right) {
        return { oldPath: left, newPath: right };
      }
      idx = rest.indexOf(' b/', idx + 1);
    }
    const lastB = rest.lastIndexOf(' b/');
    if (lastB !== -1) {
      return {
        oldPath: rest.slice(2, lastB),
        newPath: rest.slice(lastB + 3),
      };
    }
  }

  const parts = rest.split(/\s+/);
  if (parts.length >= 2) {
    return {
      oldPath: stripGitPrefix(parts[0], 'a'),
      newPath: stripGitPrefix(parts[1], 'b'),
    };
  }
  return {
    oldPath: stripGitPrefix(rest, 'either'),
    newPath: stripGitPrefix(rest, 'either'),
  };
}

/**
 * Parse a `--- ...` or `+++ ...` path header.
 * Returns `''` when the target is `/dev/null`.
 * @param {string} line
 * @param {'a'|'b'} side
 * @returns {string}
 */
function parseFileHeaderPath(line, side) {
  let raw = line.slice(4);
  if (raw.startsWith('"')) {
    let j = 1;
    while (j < raw.length) {
      if (raw[j] === '\\') {
        j += 2;
        continue;
      }
      if (raw[j] === '"') {
        j++;
        break;
      }
      j++;
    }
    raw = unquoteGitPath(raw.slice(0, j));
  } else {
    const tabIdx = raw.indexOf('\t');
    if (tabIdx !== -1) raw = raw.slice(0, tabIdx);
    raw = raw.trim();
  }
  if (!raw || raw === '/dev/null') return '';
  return stripGitPrefix(raw, side);
}

/**
 * Parse `Binary files ... and ... differ` line into `{ oldPath, newPath }`.
 * @param {string} line
 * @returns {{ oldPath: string, newPath: string } | null}
 */
function parseBinaryFilesLine(line) {
  const m = /^Binary files (.+) and (.+) differ$/.exec(line);
  if (!m) return null;
  const rawOld = unquoteGitPath(m[1].trim());
  const rawNew = unquoteGitPath(m[2].trim());
  return {
    oldPath: rawOld === '/dev/null' ? '' : stripGitPrefix(rawOld, 'a'),
    newPath: rawNew === '/dev/null' ? '' : stripGitPrefix(rawNew, 'b'),
  };
}

/**
 * Check whether a line is a git metadata header outside of hunk body lines.
 * @param {string} line
 * @returns {boolean}
 */
function isMetaHeaderLine(line) {
  for (let i = 0; i < META_PREFIXES.length; i++) {
    if (line.startsWith(META_PREFIXES[i])) return true;
  }
  return false;
}

/**
 * Strip the 1-character unified diff prefix (`+`, `-`, or ` `) from a hunk body line.
 * @param {string} line
 * @returns {string}
 */
function stripDiffPrefix(line) {
  if (!line) return '';
  const ch = line[0];
  if (ch === '+' || ch === '-' || ch === ' ') {
    return line.slice(1);
  }
  return line;
}

/**
 * Parse single-file or multi-file unified diff text into structured per-file hunks
 * and a flat row list (preserving `parseDiffLines` contract plus `rawLine` and `file`).
 *
 * @param {string} rawDiff
 * @returns {{
 *   files: Array<{
 *     path: string,
 *     oldPath: string,
 *     newPath: string,
 *     status: 'modified'|'added'|'deleted'|'renamed',
 *     additions: number,
 *     deletions: number,
 *     hunks: Array<{
 *       index: number,
 *       header: string,
 *       file: string,
 *       rows: Array<{ kind: 'add'|'del'|'ctx', text: string, rawLine: string, oldNo: string, newNo: string, file: string }>
 *     }>
 *   }>,
 *   rows: Array<{ kind: 'meta'|'hunk'|'add'|'del'|'ctx', text: string, rawLine: string, oldNo: string, newNo: string, file: string }>,
 *   additions: number,
 *   deletions: number
 * }}
 */
export function parseMultiFileUnifiedDiff(rawDiff) {
  const raw = String(rawDiff ?? '').replace(/\r\n/g, '\n');
  if (!raw.trim()) {
    return { files: [], rows: [], additions: 0, deletions: 0 };
  }

  const lines = raw.split('\n');
  const files = [];
  const rows = [];
  let additions = 0;
  let deletions = 0;

  let currentFile = null;
  let currentHunk = null;
  let fileStartRowIndex = 0;
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  let sawDiffGitForCurrent = false;

  const syncFilePathOnCurrentRows = (nextPath) => {
    if (!currentFile) return;
    currentFile.path = nextPath;
    for (let k = fileStartRowIndex; k < rows.length; k++) {
      rows[k].file = nextPath;
    }
    for (let h = 0; h < currentFile.hunks.length; h++) {
      const hunk = currentFile.hunks[h];
      hunk.file = nextPath;
      for (let r = 0; r < hunk.rows.length; r++) {
        hunk.rows[r].file = nextPath;
      }
    }
  };

  const resolveStatus = (fileEntry) => {
    if (fileEntry._explicitStatus) return fileEntry._explicitStatus;
    if (!fileEntry.oldPath && fileEntry.newPath) return 'added';
    if (fileEntry.oldPath && !fileEntry.newPath) return 'deleted';
    if (fileEntry.oldPath && fileEntry.newPath && fileEntry.oldPath !== fileEntry.newPath) {
      return 'renamed';
    }
    return 'modified';
  };

  const finalizeCurrentFile = () => {
    if (!currentFile) return;
    currentFile.status = resolveStatus(currentFile);
    delete currentFile._explicitStatus;
  };

  const startFile = (oldPath = '', newPath = '') => {
    finalizeCurrentFile();
    const path = newPath || oldPath;
    currentFile = {
      path,
      oldPath,
      newPath,
      status: 'modified',
      additions: 0,
      deletions: 0,
      hunks: [],
      _explicitStatus: '',
    };
    files.push(currentFile);
    currentHunk = null;
    fileStartRowIndex = rows.length;
    inHunk = false;
    oldRemaining = 0;
    newRemaining = 0;
  };

  const ensureFile = () => {
    if (!currentFile) {
      startFile('', '');
      sawDiffGitForCurrent = false;
    }
    return currentFile;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === lines.length - 1 && line === '') break;

    if (line.startsWith('diff --git ')) {
      const parsedPaths = parseDiffGitLine(line);
      startFile(parsedPaths.oldPath, parsedPaths.newPath);
      sawDiffGitForCurrent = true;
      rows.push({
        kind: 'meta',
        text: line,
        rawLine: line,
        oldNo: '',
        newNo: '',
        file: currentFile.path,
      });
      continue;
    }

    if (line.startsWith('\\')) {
      rows.push({
        kind: 'meta',
        text: line,
        rawLine: line,
        oldNo: '',
        newNo: '',
        file: currentFile ? currentFile.path : '',
      });
      continue;
    }

    const hunkCountsExhausted = !inHunk || (oldRemaining === 0 && newRemaining === 0);

    if (line.startsWith('--- ') && hunkCountsExhausted) {
      const oldPath = parseFileHeaderPath(line, 'a');
      if (!currentFile || !sawDiffGitForCurrent && currentFile.hunks.length > 0) {
        startFile(oldPath, '');
        sawDiffGitForCurrent = false;
      } else if (!sawDiffGitForCurrent && currentFile.oldPath && currentFile.newPath) {
        // Second headerless file block starting directly with --- / +++
        startFile(oldPath, '');
      } else {
        currentFile.oldPath = oldPath;
        if (!oldPath) {
          currentFile._explicitStatus = 'added';
        }
        const nextPath = currentFile.newPath || currentFile.oldPath;
        if (nextPath && nextPath !== currentFile.path) {
          syncFilePathOnCurrentRows(nextPath);
        }
      }
      rows.push({
        kind: 'meta',
        text: line,
        rawLine: line,
        oldNo: '',
        newNo: '',
        file: currentFile.path,
      });
      continue;
    }

    if (line.startsWith('+++ ') && hunkCountsExhausted) {
      const file = ensureFile();
      const newPath = parseFileHeaderPath(line, 'b');
      file.newPath = newPath;
      if (!newPath) {
        file._explicitStatus = 'deleted';
      }
      const nextPath = file.newPath || file.oldPath;
      if (nextPath && nextPath !== file.path) {
        syncFilePathOnCurrentRows(nextPath);
      }
      rows.push({
        kind: 'meta',
        text: line,
        rawLine: line,
        oldNo: '',
        newNo: '',
        file: file.path,
      });
      continue;
    }

    if (!inHunk && isMetaHeaderLine(line)) {
      const file = ensureFile();
      if (line.startsWith('new file mode ')) {
        file._explicitStatus = 'added';
      } else if (line.startsWith('deleted file mode ')) {
        file._explicitStatus = 'deleted';
      } else if (line.startsWith('rename from ')) {
        file._explicitStatus = 'renamed';
        file.oldPath = unquoteGitPath(line.slice('rename from '.length).trim());
        if (!file.path) syncFilePathOnCurrentRows(file.oldPath);
      } else if (line.startsWith('rename to ')) {
        file._explicitStatus = 'renamed';
        file.newPath = unquoteGitPath(line.slice('rename to '.length).trim());
        syncFilePathOnCurrentRows(file.newPath);
      } else if (line.startsWith('Binary files ')) {
        const binPaths = parseBinaryFilesLine(line);
        if (binPaths) {
          file.oldPath = binPaths.oldPath;
          file.newPath = binPaths.newPath;
          const nextPath = binPaths.newPath || binPaths.oldPath;
          if (nextPath) syncFilePathOnCurrentRows(nextPath);
        }
      }
      rows.push({
        kind: 'meta',
        text: line,
        rawLine: line,
        oldNo: '',
        newNo: '',
        file: file.path,
      });
      continue;
    }

    if (line.startsWith('@@')) {
      const file = ensureFile();
      const m = HUNK_HEADER_RE.exec(line);
      if (m) {
        oldLine = Number(m[1]);
        oldRemaining = m[2] !== undefined ? Number(m[2]) : 1;
        newLine = Number(m[3]);
        newRemaining = m[4] !== undefined ? Number(m[4]) : 1;
      } else {
        oldRemaining = 0;
        newRemaining = 0;
      }
      inHunk = true;
      currentHunk = {
        index: file.hunks.length,
        header: line,
        file: file.path,
        rows: [],
      };
      file.hunks.push(currentHunk);
      rows.push({
        kind: 'hunk',
        text: line,
        rawLine: line,
        oldNo: '',
        newNo: '',
        file: file.path,
      });
      continue;
    }

    if (inHunk && line.startsWith('+')) {
      const file = ensureFile();
      const oldNo = '';
      const newNo = String(newLine++);
      if (newRemaining > 0) newRemaining -= 1;
      additions += 1;
      file.additions += 1;
      const hunkRow = {
        kind: 'add',
        text: stripDiffPrefix(line),
        rawLine: line,
        oldNo,
        newNo,
        file: file.path,
      };
      if (currentHunk) currentHunk.rows.push(hunkRow);
      rows.push({
        kind: 'add',
        text: line,
        rawLine: line,
        oldNo,
        newNo,
        file: file.path,
      });
      continue;
    }

    if (inHunk && line.startsWith('-')) {
      const file = ensureFile();
      const oldNo = String(oldLine++);
      const newNo = '';
      if (oldRemaining > 0) oldRemaining -= 1;
      deletions += 1;
      file.deletions += 1;
      const hunkRow = {
        kind: 'del',
        text: stripDiffPrefix(line),
        rawLine: line,
        oldNo,
        newNo,
        file: file.path,
      };
      if (currentHunk) currentHunk.rows.push(hunkRow);
      rows.push({
        kind: 'del',
        text: line,
        rawLine: line,
        oldNo,
        newNo,
        file: file.path,
      });
      continue;
    }

    if (inHunk) {
      const file = ensureFile();
      const oldNo = oldLine > 0 ? String(oldLine++) : '';
      const newNo = newLine > 0 ? String(newLine++) : '';
      if (oldRemaining > 0) oldRemaining -= 1;
      if (newRemaining > 0) newRemaining -= 1;
      const hunkRow = {
        kind: 'ctx',
        text: stripDiffPrefix(line),
        rawLine: line,
        oldNo,
        newNo,
        file: file.path,
      };
      if (currentHunk) currentHunk.rows.push(hunkRow);
      rows.push({
        kind: 'ctx',
        text: line,
        rawLine: line,
        oldNo,
        newNo,
        file: file.path,
      });
    } else {
      rows.push({
        kind: 'meta',
        text: line,
        rawLine: line,
        oldNo: '',
        newNo: '',
        file: currentFile ? currentFile.path : '',
      });
    }
  }

  finalizeCurrentFile();
  return { files, rows, additions, deletions };
}

/**
 * Compute bounded token-level LCS word diff between two single-line strings.
 * Returns `null` if either string exceeds `maxChars` or `leftTokens.length * rightTokens.length > maxCells`.
 *
 * @param {string} oldLine
 * @param {string} newLine
 * @param {{ maxCells?: number, maxChars?: number }} [options]
 * @returns {{
 *   leftParts: Array<{ text: string, changed: boolean }>,
 *   rightParts: Array<{ text: string, changed: boolean }>
 * } | null}
 */
export function computeWordDiff(oldLine, newLine, { maxCells = 25000, maxChars = 500 } = {}) {
  const leftStr = String(oldLine ?? '');
  const rightStr = String(newLine ?? '');

  if (leftStr.length > maxChars || rightStr.length > maxChars) {
    return null;
  }

  const leftTokens = leftStr.match(TOKEN_RE) || [];
  const rightTokens = rightStr.match(TOKEN_RE) || [];
  const m = leftTokens.length;
  const n = rightTokens.length;

  if (m * n > maxCells) {
    return null;
  }

  if (leftStr === rightStr) {
    if (!leftStr) return { leftParts: [], rightParts: [] };
    return {
      leftParts: [{ text: leftStr, changed: false }],
      rightParts: [{ text: rightStr, changed: false }],
    };
  }

  if (m === 0) {
    return {
      leftParts: [],
      rightParts: rightStr ? [{ text: rightStr, changed: true }] : [],
    };
  }

  if (n === 0) {
    return {
      leftParts: leftStr ? [{ text: leftStr, changed: true }] : [],
      rightParts: [],
    };
  }

  const cols = n + 1;
  const TableArray = Math.min(m, n) < 65535 ? Uint16Array : Uint32Array;
  const dp = new TableArray((m + 1) * cols);

  for (let i = 1; i <= m; i++) {
    const leftTok = leftTokens[i - 1];
    const rowOffset = i * cols;
    const prevRowOffset = (i - 1) * cols;
    for (let j = 1; j <= n; j++) {
      if (leftTok === rightTokens[j - 1]) {
        dp[rowOffset + j] = dp[prevRowOffset + (j - 1)] + 1;
      } else {
        const up = dp[prevRowOffset + j];
        const left = dp[rowOffset + (j - 1)];
        dp[rowOffset + j] = up >= left ? up : left;
      }
    }
  }

  const leftMatched = new Uint8Array(m);
  const rightMatched = new Uint8Array(n);
  let i = m;
  let j = n;
  while (i > 0 && j > 0) {
    if (leftTokens[i - 1] === rightTokens[j - 1]) {
      leftMatched[i - 1] = 1;
      rightMatched[j - 1] = 1;
      i--;
      j--;
    } else if (dp[(i - 1) * cols + j] >= dp[i * cols + (j - 1)]) {
      i--;
    } else {
      j--;
    }
  }

  return {
    leftParts: mergeDiffParts(leftTokens, leftMatched),
    rightParts: mergeDiffParts(rightTokens, rightMatched),
  };
}

/**
 * Merge consecutive tokens sharing the same matched/changed state.
 * @param {string[]} tokens
 * @param {Uint8Array} matched
 * @returns {Array<{ text: string, changed: boolean }>}
 */
function mergeDiffParts(tokens, matched) {
  const parts = [];
  for (let i = 0; i < tokens.length; i++) {
    const changed = matched[i] === 0;
    const text = tokens[i];
    if (parts.length > 0 && parts[parts.length - 1].changed === changed) {
      parts[parts.length - 1].text += text;
    } else {
      parts.push({ text, changed });
    }
  }
  return parts;
}

/**
 * Convert unified hunk rows (`ctx`, `del`, `add`) into aligned 2-column split rows.
 * Buffers contiguous `del` runs followed by `add` runs, zips them `0..max(dels, adds)-1`,
 * and attaches `wordDiff` for paired `del` + `add` lines.
 *
 * @param {Array<{ kind: string, text?: string, oldNo?: string, newNo?: string, lineNo?: string, file?: string }>} hunkRows
 * @returns {Array<{
 *   type: 'ctx'|'change',
 *   left: { kind: string, text: string, lineNo: string, file: string } | null,
 *   right: { kind: string, text: string, lineNo: string, file: string } | null,
 *   wordDiff?: {
 *     leftParts: Array<{ text: string, changed: boolean }>,
 *     rightParts: Array<{ text: string, changed: boolean }>
 *   }
 * }>}
 */
export function buildSplitHunkRows(hunkRows) {
  if (!Array.isArray(hunkRows) || hunkRows.length === 0) return [];

  const splitRows = [];
  let delBuf = [];
  let addBuf = [];

  const flushChanges = () => {
    const count = Math.max(delBuf.length, addBuf.length);
    for (let i = 0; i < count; i++) {
      const delRow = i < delBuf.length ? delBuf[i] : null;
      const addRow = i < addBuf.length ? addBuf[i] : null;

      const left = delRow
        ? {
            kind: 'del',
            text: delRow.text ?? '',
            lineNo: delRow.oldNo ?? delRow.lineNo ?? '',
            file: delRow.file ?? '',
          }
        : null;

      const right = addRow
        ? {
            kind: 'add',
            text: addRow.text ?? '',
            lineNo: addRow.newNo ?? addRow.lineNo ?? '',
            file: addRow.file ?? '',
          }
        : null;

      const splitRow = { type: 'change', left, right };
      if (left && right) {
        const wordDiff = computeWordDiff(left.text, right.text);
        if (wordDiff) {
          splitRow.wordDiff = wordDiff;
        }
      }
      splitRows.push(splitRow);
    }
    delBuf = [];
    addBuf = [];
  };

  for (let i = 0; i < hunkRows.length; i++) {
    const row = hunkRows[i];
    if (!row) continue;

    if (row.kind === 'del') {
      if (addBuf.length > 0) {
        flushChanges();
      }
      delBuf.push(row);
    } else if (row.kind === 'add') {
      addBuf.push(row);
    } else if (row.kind === 'ctx') {
      flushChanges();
      const text = row.text ?? '';
      const file = row.file ?? '';
      splitRows.push({
        type: 'ctx',
        left: {
          kind: 'ctx',
          text,
          lineNo: row.oldNo ?? row.lineNo ?? '',
          file,
        },
        right: {
          kind: 'ctx',
          text,
          lineNo: row.newNo ?? row.lineNo ?? '',
          file,
        },
      });
    }
  }

  flushChanges();
  return splitRows;
}

/**
 * Append word-diff parts into `container` as plain text nodes and `<mark class="${changedClass}">`
 * elements using `createTextNode` and `textContent` (100% XSS-safe, no `innerHTML`).
 *
 * @param {Node} container
 * @param {Array<{ text: string, changed: boolean }>} parts
 * @param {string} changedClass
 */
export function appendWordDiffParts(container, parts, changedClass) {
  if (!container || !Array.isArray(parts) || parts.length === 0) return;
  const doc = container.ownerDocument || document;
  const frag = doc.createDocumentFragment();
  const className = changedClass ? String(changedClass) : '';

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const text = part.text ?? '';
    if (!text) continue;

    if (part.changed) {
      const mark = doc.createElement('mark');
      if (className) mark.className = className;
      mark.textContent = text;
      frag.appendChild(mark);
    } else {
      frag.appendChild(doc.createTextNode(text));
    }
  }

  container.appendChild(frag);
}
