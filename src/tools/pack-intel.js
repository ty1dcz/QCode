import { existsSync, statSync } from 'node:fs';
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createPathHelpers } from './core.js';

const execFileAsync = promisify(execFile);

const MAX_SCAN_FILE_BYTES = 512 * 1024;
const MAX_DIAGNOSTIC_FILES = 500;
const MAX_SYMBOLS = 200;
const MAX_DEFAULT_REFERENCES = 200;
const MAX_ALLOWED_REFERENCES = 500;
const DIAGNOSTIC_CONCURRENCY = 6;
const BINARY_SNIFF_BYTES = 8192;
const SUBPROCESS_TIMEOUT_MS = 15_000;
const TSC_TIMEOUT_MS = 30_000;
const MAX_SUBPROCESS_BUFFER = 2 * 1024 * 1024;

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.agent-data', '.agent-uploads']);

const JS_DIAGNOSTIC_EXTS = new Set(['.js', '.mjs', '.cjs']);
const JSON_DIAGNOSTIC_EXTS = new Set(['.json']);
const PY_DIAGNOSTIC_EXTS = new Set(['.py']);

const JS_TS_SYMBOL_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts']);
const PY_SYMBOL_EXTS = new Set(['.py', '.pyw']);
const GO_SYMBOL_EXTS = new Set(['.go']);
const RUST_SYMBOL_EXTS = new Set(['.rs']);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.avif',
  '.pdf', '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.lib', '.a', '.o', '.obj', '.pdb',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.flac', '.ogg', '.avi', '.mov', '.mkv', '.webm',
  '.dem', '.db', '.sqlite', '.sqlite3', '.wal', '.shm',
  '.pyc', '.pyo', '.class', '.jar', '.wasm', '.node', '.bin', '.lockb'
]);

const LSP_CANDIDATES = ['typescript-language-server', 'pyright-langserver'];

/**
 * Check whether `candidate` is contained inside `root` (or equal to `root`).
 * @param {string} root
 * @param {string} candidate
 * @returns {boolean}
 */
function isInsideRoot(root, candidate) {
  const rel = relative(root, candidate);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) return false;
  return true;
}

/**
 * Check whether an executable exists on PATH using pure filesystem checks.
 * @param {string} name
 * @returns {string | null}
 */
function findExecutableOnPath(name) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  if (!pathEnv) return null;
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  const isWin = process.platform === 'win32';
  const extensions = isWin
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((ext) => ext.trim())
        .filter(Boolean)
    : [''];

  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = join(dir, isWin && !extname(name) ? `${name}${ext}` : name);
      try {
        const info = statSync(candidate);
        if (info.isFile()) return candidate;
      } catch {
        // Ignore missing/unreadable PATH entries.
      }
    }
    if (isWin) {
      const bare = join(dir, name);
      try {
        const info = statSync(bare);
        if (info.isFile()) return bare;
      } catch {
        // Ignore.
      }
    }
  }
  return null;
}

/**
 * Probe available LSP servers on PATH.
 * @returns {string[]}
 */
function probeAvailableLspServers() {
  return LSP_CANDIDATES.filter((cmd) => Boolean(findExecutableOnPath(cmd)));
}

/**
 * Fast check whether a file is likely binary (extension or NUL byte in header).
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
async function isBinaryFile(filePath) {
  if (BINARY_EXTENSIONS.has(extname(filePath).toLowerCase())) return true;
  let handle;
  try {
    handle = await open(filePath, 'r');
    const buffer = Buffer.allocUnsafe(BINARY_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, BINARY_SNIFF_BYTES, 0);
    for (let i = 0; i < bytesRead; i += 1) {
      if (buffer[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Escape a string for literal inclusion inside a RegExp.
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Convert a 0-based character offset in `text` to 1-indexed `{ line, column }`.
 * @param {string} text
 * @param {number} offset
 * @returns {{ line: number, column: number }}
 */
function offsetToLineCol(text, offset) {
  const safeOffset = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < safeOffset; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: safeOffset - lastNewline };
}

/**
 * Run async tasks over `items` with bounded concurrency.
 * @template T
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T) => Promise<void>} worker
 */
async function runWithConcurrency(items, concurrency, worker) {
  if (items.length === 0) return;
  let cursor = 0;
  const count = Math.min(concurrency, items.length);
  const workers = Array.from({ length: count }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      await worker(items[index]);
    }
  });
  await Promise.all(workers);
}

/**
 * Parse `node --check` stderr output into `{ line, column, message }`.
 * @param {string} stderr
 * @param {string} fallbackMessage
 * @returns {{ line: number, column: number, message: string }}
 */
function parseNodeCheckError(stderr, fallbackMessage) {
  const text = String(stderr || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');

  let line = 1;
  let column = 1;
  const header = lines.find((l) => /:\d+(?::\d+)?\s*$/.test(l.trim()));
  if (header) {
    const m = header.trim().match(/:(\d+)(?::(\d+))?\s*$/);
    if (m) {
      line = Number(m[1]) || 1;
      if (m[2]) column = Number(m[2]) || 1;
    }
  }

  if (column === 1) {
    const caretLine = lines.find((l) => /^\s*\^+\s*$/.test(l));
    if (caretLine) {
      const idx = caretLine.indexOf('^');
      if (idx >= 0) column = idx + 1;
    }
  }

  const errLine = lines.find((l) => /^[A-Za-z]*Error:/.test(l.trim()));
  const message = (errLine || lines.find((l) => l.trim()) || fallbackMessage || 'Syntax error').trim();
  return { line, column, message };
}

/**
 * Parse `JSON.parse` error message into `{ line, column, message }`.
 * @param {string} rawText
 * @param {unknown} error
 * @returns {{ line: number, column: number, message: string }}
 */
function parseJsonError(rawText, error) {
  const message = error instanceof Error ? error.message : String(error);
  const lineColMatch = message.match(/\(line\s+(\d+)\s+column\s+(\d+)\)/i);
  if (lineColMatch) {
    return {
      line: Number(lineColMatch[1]) || 1,
      column: Number(lineColMatch[2]) || 1,
      message
    };
  }
  const posMatch = message.match(/position\s+(\d+)/i);
  if (posMatch) {
    const { line, column } = offsetToLineCol(rawText, Number(posMatch[1]) || 0);
    return { line, column, message };
  }
  const snippetMatch = message.match(/Unexpected token\s+'([^']+)',\s*(\.\.\.)?"([\s\S]*)"(\.\.\.)?\s+is not valid JSON/i);
  if (snippetMatch) {
    const token = snippetMatch[1];
    const hasLeadingEllipsis = Boolean(snippetMatch[2]);
    const snippet = snippetMatch[3];
    const baseIdx = rawText.indexOf(snippet);
    if (baseIdx >= 0) {
      const targetOffset = hasLeadingEllipsis ? Math.min(10, Math.floor(snippet.length / 2)) : 0;
      let bestOffset = -1;
      let bestDist = Infinity;
      let cursor = 0;
      while (cursor <= snippet.length - token.length) {
        const idx = snippet.indexOf(token, cursor);
        if (idx === -1) break;
        const dist = Math.abs(idx - targetOffset);
        if (dist < bestDist) {
          bestDist = dist;
          bestOffset = idx;
        }
        cursor = idx + 1;
      }
      const { line, column } = offsetToLineCol(rawText, baseIdx + (bestOffset >= 0 ? bestOffset : 0));
      return { line, column, message };
    }
  }
  if (/unexpected end of json input/i.test(message)) {
    const { line, column } = offsetToLineCol(rawText, rawText.length);
    return { line, column, message };
  }
  return { line: 1, column: 1, message };
}

/**
 * Detect whether a python command failure indicates missing Python or the Windows Store alias stub.
 * @param {any} error
 * @returns {boolean}
 */
function isMissingPythonError(error) {
  if (!error) return false;
  if (error.code === 'ENOENT' || error.code === 9009) return true;
  const combined = `${error.stdout || ''}\n${error.stderr || ''}\n${error.message || ''}`;
  return /Python was not found|Microsoft Store/i.test(combined);
}

/**
 * Parse `python -m py_compile` stderr into `{ line, column, message }`.
 * @param {string} stderr
 * @param {string} fallbackMessage
 * @returns {{ line: number, column: number, message: string }}
 */
function parsePythonCompileError(stderr, fallbackMessage) {
  const text = String(stderr || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');

  let line = 1;
  let column = 1;
  const lineMatch = text.match(/\bline\s+(\d+)\b/i);
  if (lineMatch) line = Number(lineMatch[1]) || 1;

  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*\^+\s*$/.test(lines[i])) {
      const idx = lines[i].indexOf('^');
      if (idx >= 0) {
        // Subtract typical 4-space indentation printed by Python tracebacks when present.
        const prev = i > 0 ? lines[i - 1] : '';
        const leadingTrim = prev.startsWith('    ') ? 4 : 0;
        column = Math.max(1, idx - leadingTrim + 1);
        break;
      }
    }
  }

  const errLine = lines.find((l) => /^(?:Sorry:\s*)?[A-Za-z]*Error:/.test(l.trim()));
  const message = (errLine || lines.find((l) => l.trim()) || fallbackMessage || 'Python syntax error').trim();
  return { line, column, message };
}

/**
 * Build a concise single-line signature from a declaration line.
 * @param {string} line
 * @returns {string}
 */
function cleanSignature(line) {
  return line
    .trim()
    .replace(/\s*\{+\s*$/, '')
    .replace(/\s+$/, '')
    .slice(0, 200);
}

/**
 * Extract AST-lite symbols from a JS/TS/JSX/TSX/MJS/CJS source file.
 * @param {string} content
 * @param {string} displayFile
 * @returns {Array<{ file: string, line: number, kind: string, name: string, signature: string }>}
 */
function extractJsTsSymbols(content, displayFile) {
  const symbols = [];
  const lines = content.split(/\r?\n/);
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) continue;

    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;

    const lineNo = i + 1;
    let m;

    // Functions: (export) (default) (async) function(*) name(
    if ((m = trimmed.match(/^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'function', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }

    // Classes: (export) (default) (abstract) class Name
    if ((m = trimmed.match(/^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'class', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }

    // Interfaces
    if ((m = trimmed.match(/^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)\b/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'interface', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }

    // Type aliases
    if ((m = trimmed.match(/^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'type', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }

    // Enums
    if ((m = trimmed.match(/^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)\b/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'enum', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }

    // Arrow functions or function expressions assigned to const/let/var
    if ((m = trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'function', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }
    if ((m = trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?function\b/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'function', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }

    // Other named exports: export const/let/var foo = ...
    if ((m = trimmed.match(/^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'export', name: m[1], signature: cleanSignature(trimmed) });
    }
  }

  return symbols;
}

/**
 * Extract AST-lite symbols from a Python source file.
 * @param {string} content
 * @param {string} displayFile
 * @returns {Array<{ file: string, line: number, kind: string, name: string, signature: string }>}
 */
function extractPythonSymbols(content, displayFile) {
  const symbols = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const lineNo = i + 1;
    let m;

    if ((m = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'function', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }
    if ((m = trimmed.match(/^class\s+([A-Za-z_]\w*)\b/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'class', name: m[1], signature: cleanSignature(trimmed) });
    }
  }

  return symbols;
}

/**
 * Extract AST-lite symbols from a Go source file.
 * @param {string} content
 * @param {string} displayFile
 * @returns {Array<{ file: string, line: number, kind: string, name: string, signature: string }>}
 */
function extractGoSymbols(content, displayFile) {
  const symbols = [];
  const lines = content.split(/\r?\n/);
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;

    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith('//')) continue;

    const lineNo = i + 1;
    let m;

    if ((m = trimmed.match(/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'function', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }
    if ((m = trimmed.match(/^type\s+([A-Za-z_]\w*)\s+(?:\[[^\]]*\])?\s*struct\b/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'struct', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }
    if ((m = trimmed.match(/^type\s+([A-Za-z_]\w*)\s+(?:\[[^\]]*\])?\s*interface\b/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'interface', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }
    if ((m = trimmed.match(/^type\s+([A-Za-z_]\w*)\s+/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'type', name: m[1], signature: cleanSignature(trimmed) });
    }
  }

  return symbols;
}

/**
 * Extract AST-lite symbols from a Rust source file.
 * @param {string} content
 * @param {string} displayFile
 * @returns {Array<{ file: string, line: number, kind: string, name: string, signature: string }>}
 */
function extractRustSymbols(content, displayFile) {
  const symbols = [];
  const lines = content.split(/\r?\n/);
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;

    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith('//')) continue;

    const lineNo = i + 1;
    let m;

    if ((m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_]\w*)\b/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'fn', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }
    if ((m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)\b/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'struct', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }
    if ((m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)\b/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'enum', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }
    if ((m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)\b/))) {
      symbols.push({ file: displayFile, line: lineNo, kind: 'trait', name: m[1], signature: cleanSignature(trimmed) });
      continue;
    }
    if ((m = trimmed.match(/^(?:unsafe\s+)?impl(?:\s*<[^>]*>)?\s+(?:([A-Za-z_][\w:]*)(?:\s*<[^>]*>)?\s+for\s+)?([A-Za-z_][\w:]*)\b/))) {
      const name = m[1] ? `${m[1]} for ${m[2]}` : m[2];
      symbols.push({ file: displayFile, line: lineNo, kind: 'impl', name, signature: cleanSignature(trimmed) });
    }
  }

  return symbols;
}

/**
 * Extract symbols from a file based on its extension.
 * @param {string} filePath
 * @param {string} content
 * @param {string} displayFile
 */
function extractSymbolsForFile(filePath, content, displayFile) {
  const ext = extname(filePath).toLowerCase();
  if (JS_TS_SYMBOL_EXTS.has(ext)) return extractJsTsSymbols(content, displayFile);
  if (PY_SYMBOL_EXTS.has(ext)) return extractPythonSymbols(content, displayFile);
  if (GO_SYMBOL_EXTS.has(ext)) return extractGoSymbols(content, displayFile);
  if (RUST_SYMBOL_EXTS.has(ext)) return extractRustSymbols(content, displayFile);
  return [];
}

/**
 * Create the code intelligence tool pack (`get_diagnostics`, `find_symbols`, `find_references`).
 * Strictly confines all filesystem access inside `workspaceRoot`.
 *
 * @param {{ workspaceRoot?: string }} [options]
 */
export function createIntelPack({ workspaceRoot = process.cwd() } = {}) {
  const { workspace, resolveFilePath, displayPath } = createPathHelpers(workspaceRoot);

  /**
   * Format a path relative to the workspace using forward slashes.
   * @param {string} target
   * @returns {string}
   */
  const toDisplayPath = (target) => {
    const rel = relative(workspace, target);
    if (rel === '') return '.';
    return displayPath(target).replace(/\\/g, '/');
  };

  /**
   * Resolve a user-supplied path strictly within `workspaceRoot`, guarding against
   * `..` traversal, out-of-workspace absolute paths, and symlink escapes.
   * @param {string | undefined | null} rawPath
   * @returns {Promise<string>}
   */
  const resolveContainedPath = async (rawPath) => {
    const target = rawPath === undefined || rawPath === null || (typeof rawPath === 'string' && !rawPath.trim())
      ? workspace
      : resolveFilePath(String(rawPath));

    if (!isInsideRoot(workspace, target)) {
      throw new Error(`Path escapes workspace root: ${rawPath}`);
    }

    const realWorkspace = await realpath(workspace).catch(() => workspace);
    try {
      const realTarget = await realpath(target);
      if (!isInsideRoot(realWorkspace, realTarget)) {
        throw new Error(`Symlink escapes workspace root: ${rawPath}`);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }

    return target;
  };

  /**
   * Recursively collect regular files strictly inside `workspaceRoot`, skipping
   * ignored directories, symlink loops/escapes, binaries (when requested), and oversized files.
   * @param {string} rootTarget
   * @param {{ maxFiles?: number, maxBytes?: number, filterExt?: (ext: string) => boolean, skipBinaries?: boolean }} [options]
   * @returns {Promise<string[]>}
   */
  const collectFiles = async (rootTarget, options = {}) => {
    const {
      maxFiles = MAX_DIAGNOSTIC_FILES,
      maxBytes = MAX_SCAN_FILE_BYTES,
      filterExt,
      skipBinaries = false
    } = options;

    const rootInfo = await stat(rootTarget);
    if (rootInfo.isFile()) {
      const ext = extname(rootTarget).toLowerCase();
      if (filterExt && !filterExt(ext)) return [];
      if (maxBytes && rootInfo.size > maxBytes) return [];
      if (skipBinaries && await isBinaryFile(rootTarget)) return [];
      return [rootTarget];
    }

    const realWorkspace = await realpath(workspace).catch(() => workspace);
    const visitedDirs = new Set();
    /** @type {string[]} */
    const files = [];

    const walk = async (dir) => {
      if (files.length >= maxFiles) return;
      let realDir;
      try {
        realDir = await realpath(dir);
      } catch {
        return;
      }
      if (!isInsideRoot(realWorkspace, realDir) || visitedDirs.has(realDir)) return;
      visitedDirs.add(realDir);

      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (files.length >= maxFiles) return;
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          await walk(fullPath);
          continue;
        }
        if (entry.isSymbolicLink()) {
          try {
            const realEntry = await realpath(fullPath);
            if (!isInsideRoot(realWorkspace, realEntry)) continue;
            const info = await stat(realEntry);
            if (info.isDirectory()) {
              if (!IGNORED_DIRS.has(entry.name)) await walk(fullPath);
              continue;
            }
            if (!info.isFile()) continue;
          } catch {
            continue;
          }
        } else if (!entry.isFile()) {
          continue;
        }

        const ext = extname(entry.name).toLowerCase();
        if (filterExt && !filterExt(ext)) continue;
        if (maxBytes) {
          try {
            const info = await stat(fullPath);
            if (info.size > maxBytes) continue;
          } catch {
            continue;
          }
        }
        if (skipBinaries && await isBinaryFile(fullPath)) continue;
        files.push(fullPath);
      }
    };

    await walk(rootTarget);
    return files;
  };

  /**
   * Run project-wide TypeScript check if `tsconfig.json` and local `tsc` exist.
   * @param {string} targetDir
   * @param {AbortSignal | undefined} signal
   */
  const runTscDiagnostics = async (targetDir, signal) => {
    const candidates = targetDir === workspace
      ? [join(workspace, 'tsconfig.json')]
      : [join(targetDir, 'tsconfig.json'), join(workspace, 'tsconfig.json')];
    const tsconfigPath = candidates.find((p) => existsSync(p));
    if (!tsconfigPath) return { diagnostics: [], ran: false };

    const tsconfigDir = dirname(tsconfigPath);
    const searchRoots = tsconfigDir === workspace ? [workspace] : [tsconfigDir, workspace];
    const isWin = process.platform === 'win32';

    let tscJs = null;
    let tscBin = null;
    for (const root of searchRoots) {
      const jsCandidate = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
      if (existsSync(jsCandidate)) {
        tscJs = jsCandidate;
        break;
      }
      const binCandidate = join(root, 'node_modules', '.bin', isWin ? 'tsc.cmd' : 'tsc');
      if (existsSync(binCandidate)) {
        tscBin = binCandidate;
        break;
      }
    }

    if (!tscJs && !tscBin) return { diagnostics: [], ran: false };

    const tscArgs = ['--noEmit', '--pretty', 'false', '-p', tsconfigPath];
    let output = '';
    try {
      const res = tscJs
        ? await execFileAsync(process.execPath, [tscJs, ...tscArgs], {
            cwd: tsconfigDir,
            timeout: TSC_TIMEOUT_MS,
            maxBuffer: MAX_SUBPROCESS_BUFFER,
            windowsHide: true,
            signal
          })
        : isWin
          ? await execFileAsync('cmd.exe', ['/d', '/s', '/c', tscBin, ...tscArgs], {
              cwd: tsconfigDir,
              timeout: TSC_TIMEOUT_MS,
              maxBuffer: MAX_SUBPROCESS_BUFFER,
              windowsHide: true,
              signal
            })
          : await execFileAsync(tscBin, tscArgs, {
              cwd: tsconfigDir,
              timeout: TSC_TIMEOUT_MS,
              maxBuffer: MAX_SUBPROCESS_BUFFER,
              windowsHide: true,
              signal
            });
      output = `${res.stdout || ''}\n${res.stderr || ''}`;
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.killed) {
        return { diagnostics: [], ran: false };
      }
      output = `${error?.stdout || ''}\n${error?.stderr || ''}`;
    }

    const diagnostics = [];
    const lineRe = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s*(.+)$/;
    for (const rawLine of output.split(/\r?\n/)) {
      const match = rawLine.match(lineRe);
      if (!match) continue;
      const absFile = resolve(tsconfigDir, match[1].trim());
      diagnostics.push({
        file: toDisplayPath(absFile),
        line: Number(match[2]) || 1,
        column: Number(match[3]) || 1,
        severity: match[4],
        message: `${match[5]}: ${match[6].trim()}`,
        source: 'tsc'
      });
    }

    return { diagnostics, ran: true };
  };

  /**
   * Run `find_references` via ripgrep (`rg --json`) when installed.
   * Returns `null` if `rg` fails to start or errors so caller can fall back to pure Node.
   * @param {string} rgExe
   * @param {string} escapedSymbol
   * @param {string} searchRoot
   * @param {number} limit
   * @param {AbortSignal | undefined} signal
   */
  const runRgReferences = (rgExe, escapedSymbol, searchRoot, limit, signal) => new Promise((resolvePromise) => {
    const args = [
      '--json',
      '--no-ignore-vcs',
      '--color', 'never',
      '--max-filesize', '512K',
      '--glob', '!.git/**',
      '--glob', '!node_modules/**',
      '--glob', '!.agent-data/**',
      '--glob', '!.agent-uploads/**',
      '-e', `\\b${escapedSymbol}\\b`,
      '--', searchRoot
    ];

    let child;
    try {
      child = spawn(rgExe, args, {
        cwd: workspace,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      });
    } catch {
      resolvePromise(null);
      return;
    }

    const references = [];
    let truncated = false;
    let remainder = '';
    let settled = false;
    let abortedOrErrored = false;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolvePromise(value);
    };

    const onAbort = () => {
      abortedOrErrored = true;
      try { child.kill(); } catch { /* ignore */ }
    };
    if (signal) {
      if (signal.aborted) {
        try { child.kill(); } catch { /* ignore */ }
        finish({ references: [], truncated: false });
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const processLine = (line) => {
      if (!line || truncated) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event?.type !== 'match') return;
      if (references.length >= limit) {
        truncated = true;
        try { child.kill(); } catch { /* ignore */ }
        return;
      }
      const matchFile = event.data?.path?.text;
      if (!matchFile) return;
      const absPath = isAbsolute(matchFile) ? resolve(matchFile) : resolve(workspace, matchFile);
      if (!isInsideRoot(workspace, absPath)) return;
      const lineText = String(event.data?.lines?.text || '').replace(/\r?\n$/, '').trim().slice(0, 300);
      references.push({
        file: toDisplayPath(absPath),
        line: Number(event.data?.line_number) || 1,
        text: lineText
      });
    };

    child.stdout.on('data', (chunk) => {
      if (truncated) return;
      const text = remainder + chunk.toString('utf8');
      const lines = text.split('\n');
      remainder = lines.pop() ?? '';
      for (const line of lines) {
        processLine(line);
        if (truncated) break;
      }
    });

    child.on('error', () => {
      abortedOrErrored = true;
      finish(null);
    });

    child.on('close', (code) => {
      if (!truncated && remainder) processLine(remainder);
      if (abortedOrErrored && !truncated) {
        finish(null);
        return;
      }
      // rg exit codes: 0 = matches found, 1 = no matches, 2 = error (fallback to Node walker).
      if (!truncated && code !== 0 && code !== 1) {
        finish(null);
        return;
      }
      finish({ references, truncated });
    });
  });

  const getDiagnosticsTool = {
    name: 'get_diagnostics',
    label: 'Get Diagnostics',
    description: 'Run syntax, JSON, Python py_compile, and TypeScript (tsc --noEmit) diagnostics on a file or workspace directory, and report available LSP servers.',
    promptSnippet: 'get_diagnostics: Check JS/MJS/CJS syntax, JSON, Python, and tsc diagnostics plus LSP availability.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional file or directory path inside the workspace (defaults to workspace root).' }
      },
      additionalProperties: false
    },
    execute: async ({ path: targetPath } = {}, ctx = {}) => {
      const target = await resolveContainedPath(targetPath);
      const targetInfo = await stat(target);
      const targetDir = targetInfo.isDirectory() ? target : dirname(target);
      const signal = ctx?.signal;

      const files = await collectFiles(target, {
        maxFiles: MAX_DIAGNOSTIC_FILES,
        maxBytes: 0,
        filterExt: (ext) => (
          JS_DIAGNOSTIC_EXTS.has(ext)
          || JSON_DIAGNOSTIC_EXTS.has(ext)
          || PY_DIAGNOSTIC_EXTS.has(ext)
        )
      });

      /** @type {Array<{ file: string, line: number, column: number, severity: string, message: string, source: string }>} */
      const diagnostics = [];
      let checkedFiles = 0;
      let pythonMissing = false;

      await runWithConcurrency(files, DIAGNOSTIC_CONCURRENCY, async (filePath) => {
        if (signal?.aborted) return;
        const ext = extname(filePath).toLowerCase();
        const shown = toDisplayPath(filePath);

        if (JS_DIAGNOSTIC_EXTS.has(ext)) {
          checkedFiles += 1;
          try {
            await execFileAsync(process.execPath, ['--check', filePath], {
              cwd: workspace,
              timeout: SUBPROCESS_TIMEOUT_MS,
              maxBuffer: MAX_SUBPROCESS_BUFFER,
              windowsHide: true,
              signal
            });
          } catch (error) {
            if (error?.killed && signal?.aborted) return;
            const parsed = parseNodeCheckError(error?.stderr, error?.message);
            diagnostics.push({
              file: shown,
              line: parsed.line,
              column: parsed.column,
              severity: 'error',
              message: parsed.message,
              source: 'node --check'
            });
          }
          return;
        }

        if (JSON_DIAGNOSTIC_EXTS.has(ext)) {
          try {
            const info = await stat(filePath);
            if (info.size > MAX_SCAN_FILE_BYTES) return;
            const rawText = await readFile(filePath, 'utf8');
            checkedFiles += 1;
            try {
              JSON.parse(rawText);
            } catch (parseErr) {
              const parsed = parseJsonError(rawText, parseErr);
              diagnostics.push({
                file: shown,
                line: parsed.line,
                column: parsed.column,
                severity: 'error',
                message: parsed.message,
                source: 'json'
              });
            }
          } catch {
            // Skip unreadable JSON files.
          }
          return;
        }

        if (PY_DIAGNOSTIC_EXTS.has(ext)) {
          if (pythonMissing) return;
          try {
            await execFileAsync('python', ['-m', 'py_compile', filePath], {
              cwd: workspace,
              timeout: SUBPROCESS_TIMEOUT_MS,
              maxBuffer: MAX_SUBPROCESS_BUFFER,
              windowsHide: true,
              signal
            });
            checkedFiles += 1;
          } catch (error) {
            if (isMissingPythonError(error)) {
              pythonMissing = true;
              return;
            }
            if (error?.killed && signal?.aborted) return;
            checkedFiles += 1;
            const parsed = parsePythonCompileError(error?.stderr, error?.message);
            diagnostics.push({
              file: shown,
              line: parsed.line,
              column: parsed.column,
              severity: 'error',
              message: parsed.message,
              source: 'py_compile'
            });
          }
        }
      });

      if (!signal?.aborted) {
        const tscResult = await runTscDiagnostics(targetDir, signal);
        if (tscResult.diagnostics.length > 0) {
          diagnostics.push(...tscResult.diagnostics);
        }
      }

      const lspAvailable = probeAvailableLspServers();
      const errorCount = diagnostics.filter((d) => d.severity === 'error').length;

      return {
        ok: errorCount === 0,
        errorCount,
        diagnostics,
        checkedFiles,
        lspAvailable
      };
    }
  };

  const findSymbolsTool = {
    name: 'find_symbols',
    label: 'Find Symbols',
    description: 'Extract a fast AST-lite symbol outline (functions, classes, exports, types, interfaces, structs, enums, traits, impls) for JS/TS, Python, Go, and Rust files (max 200 items).',
    promptSnippet: 'find_symbols: Outline symbols across JS/TS/JSX/TSX/MJS/CJS, Python, Go, and Rust with optional query filter.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional file or directory path inside the workspace (defaults to workspace root).' },
        query: { type: 'string', description: 'Optional case-insensitive substring filter for symbol names.' }
      },
      additionalProperties: false
    },
    execute: async ({ path: targetPath, query } = {}) => {
      const target = await resolveContainedPath(targetPath);
      const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
      const isSupportedExt = (ext) => (
        JS_TS_SYMBOL_EXTS.has(ext)
        || PY_SYMBOL_EXTS.has(ext)
        || GO_SYMBOL_EXTS.has(ext)
        || RUST_SYMBOL_EXTS.has(ext)
      );

      const files = await collectFiles(target, {
        maxFiles: MAX_DIAGNOSTIC_FILES,
        maxBytes: MAX_SCAN_FILE_BYTES,
        filterExt: isSupportedExt,
        skipBinaries: true
      });

      /** @type {Array<{ file: string, line: number, kind: string, name: string, signature: string }>} */
      const symbols = [];
      for (const filePath of files) {
        if (symbols.length >= MAX_SYMBOLS) break;
        let content;
        try {
          content = await readFile(filePath, 'utf8');
        } catch {
          continue;
        }
        const extracted = extractSymbolsForFile(filePath, content, toDisplayPath(filePath));
        for (const sym of extracted) {
          if (needle && !sym.name.toLowerCase().includes(needle)) continue;
          symbols.push(sym);
          if (symbols.length >= MAX_SYMBOLS) break;
        }
      }

      return { symbols };
    }
  };

  const findReferencesTool = {
    name: 'find_references',
    label: 'Find References',
    description: 'Find word-boundary references to an identifier across the workspace, skipping .git, node_modules, .agent-data, .agent-uploads, binaries, and files > 512 KB. Uses ripgrep (rg) if available, otherwise a pure-Node walker.',
    promptSnippet: 'find_references: Find word-boundary identifier references across the workspace.',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Identifier name to find word-boundary references for.' },
        path: { type: 'string', description: 'Optional file or subdirectory inside the workspace to narrow the search.' },
        maxResults: { type: 'number', description: 'Maximum references to return (default: 200, max: 500).' }
      },
      required: ['symbol'],
      additionalProperties: false
    },
    execute: async ({ symbol, path: targetPath, maxResults = MAX_DEFAULT_REFERENCES } = {}, ctx = {}) => {
      const cleanSymbol = typeof symbol === 'string' ? symbol.trim() : '';
      if (!cleanSymbol) {
        throw new Error('symbol must be a non-empty string.');
      }

      const searchRoot = await resolveContainedPath(targetPath);
      const limit = Math.min(Math.max(Math.floor(Number(maxResults) || MAX_DEFAULT_REFERENCES), 1), MAX_ALLOWED_REFERENCES);
      const escaped = escapeRegExp(cleanSymbol);

      const rgExe = findExecutableOnPath('rg');
      if (rgExe) {
        const rgResult = await runRgReferences(rgExe, escaped, searchRoot, limit, ctx?.signal);
        if (rgResult) {
          return {
            symbol: cleanSymbol,
            count: rgResult.references.length,
            truncated: rgResult.truncated,
            references: rgResult.references
          };
        }
      }

      const pattern = new RegExp(`\\b${escaped}\\b`);
      const files = await collectFiles(searchRoot, {
        maxFiles: 10_000,
        maxBytes: MAX_SCAN_FILE_BYTES,
        skipBinaries: true
      });

      /** @type {Array<{ file: string, line: number, text: string }>} */
      const references = [];
      let truncated = false;

      for (const filePath of files) {
        if (ctx?.signal?.aborted) break;
        if (truncated) break;
        let content;
        try {
          content = await readFile(filePath, 'utf8');
        } catch {
          continue;
        }
        const shown = toDisplayPath(filePath);
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i];
          if (!pattern.test(line)) continue;
          if (references.length >= limit) {
            truncated = true;
            break;
          }
          references.push({
            file: shown,
            line: i + 1,
            text: line.trim().slice(0, 300)
          });
        }
      }

      return {
        symbol: cleanSymbol,
        count: references.length,
        truncated,
        references
      };
    }
  };

  return [getDiagnosticsTool, findSymbolsTool, findReferencesTool];
}
