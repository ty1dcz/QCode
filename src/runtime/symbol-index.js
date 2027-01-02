import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_LIMIT = 80;
const DEFAULT_MAX_FILES = 400;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const BINARY_PROBE_BYTES = 8192;
const MAX_SIGNATURE_LENGTH = 200;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.agent-data',
  '.agent-sessions',
  '.agent-uploads',
  'dist',
  '.pgdata',
  'renders',
  'demos',
  'bgm',
  'outputs'
]);

const JS_TS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const TS_EXTENSIONS = new Set(['.ts', '.tsx']);
const PYTHON_EXTENSIONS = new Set(['.py']);
const GO_EXTENSIONS = new Set(['.go']);
const RUST_EXTENSIONS = new Set(['.rs']);

const SOURCE_EXTENSIONS = new Set([
  ...JS_TS_EXTENSIONS,
  ...PYTHON_EXTENSIONS,
  ...GO_EXTENSIONS,
  ...RUST_EXTENSIONS
]);

/**
 * @typedef {object} WorkspaceSymbol
 * @property {string} name
 * @property {string} kind
 * @property {string} path
 * @property {number} line
 * @property {string} signature
 */

/**
 * @typedef {object} SymbolIndexOptions
 * @property {string} [query='']
 * @property {number} [limit=80]
 * @property {number} [maxFiles=400]
 * @property {number} [maxFileBytes=262144]
 */

/**
 * @typedef {object} SymbolIndexResult
 * @property {string} query
 * @property {number} totalFilesScanned
 * @property {number} totalSymbols
 * @property {boolean} truncated
 * @property {WorkspaceSymbol[]} symbols
 */

/**
 * Normalize a non-negative integer option with fallback.
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizeNonNegativeInt(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

/**
 * Normalize a positive integer option with fallback.
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizePositiveInt(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.floor(num);
}

/**
 * Convert an OS-native relative path to POSIX forward slashes.
 * @param {string} value
 * @returns {string}
 */
function toPosixPath(value) {
  return value.split(path.sep).join('/');
}

/**
 * Return true if `targetAbs` is equal to or nested inside `rootAbs`.
 * @param {string} rootAbs
 * @param {string} targetAbs
 * @returns {boolean}
 */
function isInsideRoot(rootAbs, targetAbs) {
  const rel = path.relative(rootAbs, targetAbs);
  if (!rel) return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../');
}

/**
 * Detect whether a file buffer looks binary (contains NUL bytes in prefix).
 * @param {Buffer} buf
 * @returns {boolean}
 */
function isBinaryBuffer(buf) {
  const probeLen = Math.min(buf.length, BINARY_PROBE_BYTES);
  return buf.subarray(0, probeLen).includes(0);
}

/**
 * Format a concise single-line declaration signature.
 * @param {string} line
 * @returns {string}
 */
function cleanSignature(line) {
  return line
    .trim()
    .replace(/\s*\{+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SIGNATURE_LENGTH);
}

/**
 * Strip comments and string literals from a C-like source line while tracking block comments.
 * Handles Rust lifetimes (`'a`) safely when `allowSingleQuoteStrings` is false.
 * @param {string} line
 * @param {{ inBlockComment: boolean }} state
 * @param {boolean} [allowSingleQuoteStrings=true]
 * @returns {string}
 */
function stripCommentsAndStrings(line, state, allowSingleQuoteStrings = true) {
  let out = '';
  let i = 0;

  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];

    if (state.inBlockComment) {
      if (ch === '*' && next === '/') {
        state.inBlockComment = false;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      state.inBlockComment = true;
      i += 2;
      continue;
    }

    if (ch === '/' && next === '/') {
      break;
    }

    if (ch === '"' || ch === '`' || (allowSingleQuoteStrings && ch === "'")) {
      const quote = ch;
      i += 1;
      while (i < line.length) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (!allowSingleQuoteStrings && ch === "'") {
      // Rust char literal ('x' or '\n') vs lifetime ('a)
      if (line[i + 1] === '\\') {
        const closeIdx = line.indexOf("'", i + 3);
        if (closeIdx !== -1 && closeIdx - i <= 10) {
          i = closeIdx + 1;
          continue;
        }
      } else if (line[i + 2] === "'") {
        i += 3;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Count net `{` minus `}` brace delta in a stripped code line.
 * @param {string} text
 * @returns {number}
 */
function countBraceDelta(text) {
  let delta = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '{') delta += 1;
    else if (text[i] === '}') delta -= 1;
  }
  return delta;
}

/**
 * Extract top-level and exported symbols from JS/TS/JSX/TSX/MJS/CJS source.
 * @param {string} content
 * @param {string} relPath
 * @param {boolean} isTypeScript
 * @returns {WorkspaceSymbol[]}
 */
function extractJsTsSymbols(content, relPath, isTypeScript) {
  /** @type {WorkspaceSymbol[]} */
  const symbols = [];
  const lines = content.split(/\r?\n/);
  const commentState = { inBlockComment: false };
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const stripped = stripCommentsAndStrings(rawLine, commentState, true);
    const trimmed = stripped.trim();

    if (trimmed) {
      const lineNo = i + 1;
      let m;

      if ((m = trimmed.match(/^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<|\(|$)/))) {
        symbols.push({
          name: m[1],
          kind: 'function',
          path: relPath,
          line: lineNo,
          signature: cleanSignature(rawLine)
        });
      } else if ((m = trimmed.match(/^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/))) {
        symbols.push({
          name: m[1],
          kind: 'class',
          path: relPath,
          line: lineNo,
          signature: cleanSignature(rawLine)
        });
      } else if ((m = trimmed.match(/^export\s+(const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/))) {
        const isArrowOrFn = /^export\s+(?:const|let)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>|function\b)/.test(trimmed);
        symbols.push({
          name: m[2],
          kind: isArrowOrFn ? 'function' : m[1],
          path: relPath,
          line: lineNo,
          signature: cleanSignature(rawLine)
        });
      } else if (isTypeScript && (m = trimmed.match(/^export\s+(?:declare\s+)?(interface|type|enum)\s+([A-Za-z_$][\w$]*)\b/))) {
        symbols.push({
          name: m[2],
          kind: m[1],
          path: relPath,
          line: lineNo,
          signature: cleanSignature(rawLine)
        });
      } else if (braceDepth === 0) {
        if ((m = trimmed.match(/^(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<|\(|$)/))) {
          symbols.push({
            name: m[1],
            kind: 'function',
            path: relPath,
            line: lineNo,
            signature: cleanSignature(rawLine)
          });
        } else if ((m = trimmed.match(/^(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/))) {
          symbols.push({
            name: m[1],
            kind: 'class',
            path: relPath,
            line: lineNo,
            signature: cleanSignature(rawLine)
          });
        } else if (isTypeScript && (m = trimmed.match(/^(?:declare\s+)?(interface|type|enum)\s+([A-Za-z_$][\w$]*)\b/))) {
          symbols.push({
            name: m[2],
            kind: m[1],
            path: relPath,
            line: lineNo,
            signature: cleanSignature(rawLine)
          });
        }
      }
    }

    braceDepth = Math.max(0, braceDepth + countBraceDelta(stripped));
  }

  return symbols;
}

/**
 * Extract top-level symbols from Python source.
 * @param {string} content
 * @param {string} relPath
 * @returns {WorkspaceSymbol[]}
 */
function extractPythonSymbols(content, relPath) {
  /** @type {WorkspaceSymbol[]} */
  const symbols = [];
  const lines = content.split(/\r?\n/);
  let tripleQuote = '';

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (tripleQuote) {
      if (trimmed.includes(tripleQuote)) {
        tripleQuote = '';
      }
      continue;
    }

    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('"""') || trimmed.startsWith("'''")) {
      const delim = trimmed.slice(0, 3);
      const rest = trimmed.slice(3);
      if (!rest.includes(delim)) {
        tripleQuote = delim;
      }
      continue;
    }

    // Only top-level definitions (column 0)
    if (rawLine.search(/\S/) !== 0) continue;

    const lineNo = i + 1;
    let m;

    if ((m = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/))) {
      symbols.push({
        name: m[1],
        kind: 'function',
        path: relPath,
        line: lineNo,
        signature: cleanSignature(rawLine)
      });
    } else if ((m = trimmed.match(/^class\s+([A-Za-z_]\w*)\b/))) {
      symbols.push({
        name: m[1],
        kind: 'class',
        path: relPath,
        line: lineNo,
        signature: cleanSignature(rawLine)
      });
    }
  }

  return symbols;
}

/**
 * Extract top-level symbols from Go source.
 * @param {string} content
 * @param {string} relPath
 * @returns {WorkspaceSymbol[]}
 */
function extractGoSymbols(content, relPath) {
  /** @type {WorkspaceSymbol[]} */
  const symbols = [];
  const lines = content.split(/\r?\n/);
  const commentState = { inBlockComment: false };
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const stripped = stripCommentsAndStrings(rawLine, commentState, true);
    const trimmed = stripped.trim();

    if (trimmed && braceDepth === 0) {
      const lineNo = i + 1;
      let m;

      if ((m = trimmed.match(/^func\s*(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/))) {
        symbols.push({
          name: m[1],
          kind: 'function',
          path: relPath,
          line: lineNo,
          signature: cleanSignature(rawLine)
        });
      } else if ((m = trimmed.match(/^type\s+([A-Za-z_]\w*)\s+(?:\[[^\]]*\])?\s*(struct|interface)\b/))) {
        symbols.push({
          name: m[1],
          kind: m[2],
          path: relPath,
          line: lineNo,
          signature: cleanSignature(rawLine)
        });
      }
    }

    braceDepth = Math.max(0, braceDepth + countBraceDelta(stripped));
  }

  return symbols;
}

/**
 * Extract top-level and `pub` symbols from Rust source.
 * @param {string} content
 * @param {string} relPath
 * @returns {WorkspaceSymbol[]}
 */
function extractRustSymbols(content, relPath) {
  /** @type {WorkspaceSymbol[]} */
  const symbols = [];
  const lines = content.split(/\r?\n/);
  const commentState = { inBlockComment: false };
  let braceDepth = 0;
  let inImplOrMod = false;
  let implDepth = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const stripped = stripCommentsAndStrings(rawLine, commentState, false);
    const trimmed = stripped.trim();

    if (trimmed) {
      const lineNo = i + 1;
      let m;

      if (braceDepth === 0) {
        if ((m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+|unsafe\s+|const\s+)*fn\s+([A-Za-z_]\w*)\s*(?:<|\()/))) {
          symbols.push({
            name: m[1],
            kind: 'function',
            path: relPath,
            line: lineNo,
            signature: cleanSignature(rawLine)
          });
        } else if ((m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait)\s+([A-Za-z_]\w*)\b/))) {
          symbols.push({
            name: m[2],
            kind: m[1],
            path: relPath,
            line: lineNo,
            signature: cleanSignature(rawLine)
          });
        } else if (/^(?:unsafe\s+)?impl\b|^(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z_]\w*\s*\{/.test(trimmed)) {
          inImplOrMod = true;
          implDepth = braceDepth + 1;
        }
      } else if (inImplOrMod && braceDepth === implDepth) {
        if ((m = trimmed.match(/^pub(?:\([^)]*\))?\s+(?:async\s+|unsafe\s+|const\s+)*fn\s+([A-Za-z_]\w*)\s*(?:<|\()/))) {
          symbols.push({
            name: m[1],
            kind: 'function',
            path: relPath,
            line: lineNo,
            signature: cleanSignature(rawLine)
          });
        } else if ((m = trimmed.match(/^pub(?:\([^)]*\))?\s+(struct|enum|trait)\s+([A-Za-z_]\w*)\b/))) {
          symbols.push({
            name: m[2],
            kind: m[1],
            path: relPath,
            line: lineNo,
            signature: cleanSignature(rawLine)
          });
        }
      }
    }

    braceDepth = Math.max(0, braceDepth + countBraceDelta(stripped));
    if (inImplOrMod && braceDepth < implDepth) {
      inImplOrMod = false;
      implDepth = 0;
    }
  }

  return symbols;
}

/**
 * Dispatch symbol extraction by file extension.
 * @param {string} content
 * @param {string} relPath
 * @param {string} ext
 * @returns {WorkspaceSymbol[]}
 */
function extractSymbolsForFile(content, relPath, ext) {
  if (JS_TS_EXTENSIONS.has(ext)) {
    return extractJsTsSymbols(content, relPath, TS_EXTENSIONS.has(ext));
  }
  if (PYTHON_EXTENSIONS.has(ext)) {
    return extractPythonSymbols(content, relPath);
  }
  if (GO_EXTENSIONS.has(ext)) {
    return extractGoSymbols(content, relPath);
  }
  if (RUST_EXTENSIONS.has(ext)) {
    return extractRustSymbols(content, relPath);
  }
  return [];
}

/**
 * Compute a bounded fuzzy subsequence score (`0` if not a subsequence, `1..999` otherwise).
 * @param {string} queryLower
 * @param {string} targetLower
 * @param {string} targetOriginal
 * @returns {number}
 */
function scoreFuzzySubsequence(queryLower, targetLower, targetOriginal) {
  if (!queryLower || !targetLower || queryLower.length > targetLower.length) {
    return 0;
  }

  let qi = 0;
  let bonus = 0;
  let consecutive = 0;
  let firstIdx = -1;

  for (let ti = 0; ti < targetLower.length && qi < queryLower.length; ti += 1) {
    if (targetLower[ti] === queryLower[qi]) {
      if (firstIdx === -1) firstIdx = ti;
      consecutive += 1;
      bonus += 10 + Math.min(20, consecutive * 4);

      const prev = ti > 0 ? targetOriginal[ti - 1] : '';
      const curr = targetOriginal[ti];
      if (
        ti === 0 ||
        prev === '_' ||
        prev === '-' ||
        prev === '/' ||
        prev === '.' ||
        (prev >= 'a' && prev <= 'z' && curr >= 'A' && curr <= 'Z')
      ) {
        bonus += 14;
      }

      qi += 1;
    } else {
      consecutive = 0;
    }
  }

  if (qi < queryLower.length) return 0;

  const lengthGapPenalty = Math.min(120, targetLower.length - queryLower.length);
  const startPenalty = Math.min(40, firstIdx);
  return Math.max(1, Math.min(899, 200 + bonus - lengthGapPenalty - startPenalty));
}

/**
 * Score a symbol against a normalized non-empty query.
 * Tier order: exact > prefix > substring > fuzzy subsequence (name prioritized over path).
 * @param {WorkspaceSymbol} sym
 * @param {string} queryTrimmed
 * @param {string} queryLower
 * @returns {number}
 */
function scoreSymbol(sym, queryTrimmed, queryLower) {
  const nameLower = sym.name.toLowerCase();
  const pathLower = sym.path.toLowerCase();

  // 1. Name exact / prefix / substring
  if (nameLower === queryLower) {
    return sym.name === queryTrimmed ? 10_010 : 10_000;
  }
  if (nameLower.startsWith(queryLower)) {
    return 8_000 - Math.min(500, nameLower.length - queryLower.length);
  }
  const nameSubIdx = nameLower.indexOf(queryLower);
  if (nameSubIdx !== -1) {
    return 6_000 - Math.min(500, nameSubIdx * 4 + (nameLower.length - queryLower.length));
  }

  // 2. Path exact / prefix / substring
  if (pathLower === queryLower) {
    return sym.path === queryTrimmed ? 5_010 : 5_000;
  }
  if (pathLower.startsWith(queryLower)) {
    return 4_000 - Math.min(500, pathLower.length - queryLower.length);
  }
  const pathSubIdx = pathLower.indexOf(queryLower);
  if (pathSubIdx !== -1) {
    return 3_000 - Math.min(500, pathSubIdx * 4 + (pathLower.length - queryLower.length));
  }

  // 3. Fuzzy subsequence on name, then path
  const nameFuzzy = scoreFuzzySubsequence(queryLower, nameLower, sym.name);
  if (nameFuzzy > 0) {
    return 1_000 + nameFuzzy;
  }

  const pathFuzzy = scoreFuzzySubsequence(queryLower, pathLower, sym.path);
  if (pathFuzzy > 0) {
    return 100 + pathFuzzy;
  }

  return 0;
}

/**
 * Compare two symbols deterministically by `path` then `line`.
 * @param {WorkspaceSymbol} a
 * @param {WorkspaceSymbol} b
 * @returns {number}
 */
function compareByPathAndLine(a, b) {
  return a.path.localeCompare(b.path) || (a.line - b.line);
}

/**
 * Recursively index top-level and exported symbols across source files in `workspaceRoot`
 * and optionally filter/rank them by `query`.
 *
 * @param {string} workspaceRoot
 * @param {SymbolIndexOptions} [options]
 * @returns {Promise<SymbolIndexResult>}
 */
export async function indexWorkspaceSymbols(
  workspaceRoot,
  { query = '', limit = DEFAULT_LIMIT, maxFiles = DEFAULT_MAX_FILES, maxFileBytes = DEFAULT_MAX_FILE_BYTES } = {}
) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || workspaceRoot.includes('\0')) {
    throw new Error('workspaceRoot must be a non-empty string without null bytes.');
  }

  const queryTrimmed = typeof query === 'string' ? query.trim() : '';
  const queryLower = queryTrimmed.toLowerCase();
  const effectiveLimit = normalizeNonNegativeInt(limit, DEFAULT_LIMIT);
  const effectiveMaxFiles = normalizeNonNegativeInt(maxFiles, DEFAULT_MAX_FILES);
  const effectiveMaxFileBytes = normalizePositiveInt(maxFileBytes, DEFAULT_MAX_FILE_BYTES);

  const rootAbs = path.resolve(workspaceRoot);
  let realRoot;
  try {
    realRoot = await realpath(rootAbs);
    const rootStat = await stat(realRoot);
    if (!rootStat.isDirectory()) {
      return {
        query: queryTrimmed,
        totalFilesScanned: 0,
        totalSymbols: 0,
        truncated: false,
        symbols: []
      };
    }
  } catch {
    return {
      query: queryTrimmed,
      totalFilesScanned: 0,
      totalSymbols: 0,
      truncated: false,
      symbols: []
    };
  }

  /** @type {Set<string>} */
  const visitedDirs = new Set([realRoot]);
  /** @type {WorkspaceSymbol[]} */
  const allSymbols = [];
  let totalFilesScanned = 0;
  let scanTruncated = false;

  /**
   * Process a verified file inside `realRoot`.
   * @param {string} absPath
   * @param {string} ext
   */
  const processFile = async (absPath, ext) => {
    if (scanTruncated) return;

    let fileStat;
    try {
      fileStat = await stat(absPath);
    } catch {
      return;
    }

    if (!fileStat.isFile() || fileStat.size > effectiveMaxFileBytes) {
      return;
    }

    let buf;
    try {
      buf = await readFile(absPath);
    } catch {
      return;
    }

    if (isBinaryBuffer(buf)) {
      return;
    }

    if (totalFilesScanned >= effectiveMaxFiles) {
      scanTruncated = true;
      return;
    }

    totalFilesScanned += 1;
    const relPath = toPosixPath(path.relative(rootAbs, absPath));
    const content = buf.toString('utf8');
    const extracted = extractSymbolsForFile(content, relPath, ext);
    for (const sym of extracted) {
      allSymbols.push(sym);
    }
  };

  /**
   * Recursively walk directories while enforcing symlink containment and skip lists.
   * @param {string} dirAbs
   */
  const walk = async (dirAbs) => {
    if (scanTruncated) return;

    let entries;
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (scanTruncated) return;

      const absPath = path.join(dirAbs, entry.name);

      if (entry.isSymbolicLink()) {
        let realTarget;
        let targetStat;
        try {
          realTarget = await realpath(absPath);
          targetStat = await stat(realTarget);
        } catch {
          continue;
        }

        if (!isInsideRoot(realRoot, realTarget)) {
          continue;
        }

        if (targetStat.isDirectory()) {
          if (SKIP_DIRS.has(entry.name) || SKIP_DIRS.has(path.basename(realTarget))) {
            continue;
          }
          if (visitedDirs.has(realTarget)) {
            continue;
          }
          visitedDirs.add(realTarget);
          await walk(absPath);
          continue;
        }

        if (targetStat.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (SOURCE_EXTENSIONS.has(ext)) {
            await processFile(absPath, ext);
          }
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) {
          continue;
        }
        let realDir;
        try {
          realDir = await realpath(absPath);
        } catch {
          continue;
        }
        if (!isInsideRoot(realRoot, realDir) || visitedDirs.has(realDir)) {
          continue;
        }
        visitedDirs.add(realDir);
        await walk(absPath);
        continue;
      }

      if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (SOURCE_EXTENSIONS.has(ext)) {
          await processFile(absPath, ext);
        }
      }
    }
  };

  await walk(rootAbs);

  const totalSymbols = allSymbols.length;

  if (!queryTrimmed) {
    allSymbols.sort(compareByPathAndLine);
    const symbols = allSymbols.slice(0, effectiveLimit);
    return {
      query: queryTrimmed,
      totalFilesScanned,
      totalSymbols,
      truncated: scanTruncated || totalSymbols > effectiveLimit,
      symbols
    };
  }

  /** @type {Array<{ sym: WorkspaceSymbol, score: number }>} */
  const scored = [];
  for (const sym of allSymbols) {
    const score = scoreSymbol(sym, queryTrimmed, queryLower);
    if (score > 0) {
      scored.push({ sym, score });
    }
  }

  scored.sort((a, b) => (b.score - a.score) || compareByPathAndLine(a.sym, b.sym));
  const symbols = scored.slice(0, effectiveLimit).map((item) => item.sym);

  return {
    query: queryTrimmed,
    totalFilesScanned,
    totalSymbols,
    truncated: scanTruncated || scored.length > effectiveLimit,
    symbols
  };
}
