import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { estimateTokens } from '../core/context.js';
import { DEFAULT_IGNORED_DIRS } from '../tools/pack-coding.js';

const MAX_FILE_BYTES = 512 * 1024;
const MAX_LINE_LENGTH = 500;
const DEFAULT_MAX_SCAN_FILES = 4000;
const DEFAULT_MAX_DEPTH = 16;
const DEFAULT_MAX_TOKENS = 1600;
const MIN_MAX_TOKENS = 200;
const MAX_MAX_TOKENS = 8000;
const DEFAULT_MAX_FILES = 60;
const MIN_MAX_FILES = 1;
const MAX_MAX_FILES = 500;
const DEFAULT_MAX_SYMBOLS_PER_FILE = 24;
const MAX_REFERENCES_PER_FILE = 64;
const CACHE_TTL_MS = 15_000;
const CACHE_MAX_ENTRIES = 32;
const BINARY_PROBE_CHARS = 8192;
const DEFAULT_LSP_MAX_FILES = 6;
const MIN_LSP_MAX_FILES = 1;
const MAX_LSP_MAX_FILES = 12;
const DEFAULT_LSP_TIMEOUT_MS = 1500;
const MIN_LSP_TIMEOUT_MS = 10;
const MAX_LSP_TIMEOUT_MS = 30_000;

const LSP_EXT_TO_SERVER_KEY = Object.freeze({
  '.js': 'typescript',
  '.mjs': 'typescript',
  '.cjs': 'typescript',
  '.jsx': 'typescript',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescript',
  '.py': 'python',
  '.pyi': 'python'
});

const LSP_SYMBOL_KIND_MAP = Object.freeze({
  2: 'module',
  3: 'namespace',
  4: 'package',
  5: 'class',
  6: 'method',
  9: 'constructor',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'constant',
  23: 'struct'
});

const LSP_CONTAINER_SYMBOL_KINDS = new Set([
  2,  // module
  3,  // namespace
  4,  // package
  5,  // class
  10, // enum
  11, // interface
  23  // struct
]);

const LSP_ANONYMOUS_NAME_RE = /^<(?:anonymous|function|callback|global)>$/i;
const LSP_DEDUP_PREFIX_RE = /^(?:(?:export\s+default|export|declare|pub(?:\([^)]*\))?|public|protected|private|static|abstract|async|suspend|final|sealed|override|readonly|data|open|internal|const|let|var|def|fun|func|function|class|interface|type|enum|struct|trait|record|object|method|constructor|module|namespace|package|constant|variable)\s+)+/i;

const EXTENSION_LANGUAGE_MAP = new Map([
  ['.js', 'javascript'],
  ['.mjs', 'javascript'],
  ['.cjs', 'javascript'],
  ['.jsx', 'javascript'],
  ['.ts', 'typescript'],
  ['.mts', 'typescript'],
  ['.cts', 'typescript'],
  ['.tsx', 'typescript'],
  ['.java', 'java'],
  ['.kt', 'kotlin'],
  ['.py', 'python'],
  ['.go', 'go'],
  ['.rs', 'rust'],
  ['.xml', 'xml']
]);

const SKIPPED_FILE_NAME_RE = /\.(?:min|bundle|chunk)\.(?:[cm]?js|ts|jsx|tsx)$|\.d\.ts\.map$|\.map$/i;
const SKIPPED_EXACT_FILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'cargo.lock',
  'go.sum',
  'poetry.lock',
  'pipfile.lock',
  'composer.lock',
  'npm-shrinkwrap.json'
]);

const GENERIC_STEMS = new Set([
  'index',
  'main',
  'app',
  'server',
  'utils',
  'util',
  'common',
  'config',
  'types',
  'type',
  'constants',
  'helpers',
  'helper',
  'mod',
  'lib',
  'init',
  '__init__'
]);

const ENTRY_POINT_STEMS = new Set([
  'index',
  'main',
  'server',
  'app',
  'mod',
  'lib'
]);

const JS_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'super',
  'import',
  'require',
  'function',
  'class',
  'new',
  'throw',
  'await',
  'typeof',
  'delete',
  'void',
  'yield',
  'with',
  'do',
  'else',
  'try',
  'finally',
  'case',
  'export',
  'default'
]);

const JAVA_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'new',
  'throw',
  'try',
  'finally',
  'else',
  'do',
  'class',
  'interface',
  'enum',
  'record',
  'super',
  'this',
  'assert',
  'synchronized',
  'package',
  'import'
]);

const JS_RESOLVE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'];

const SPRING_TYPE_ANNOTATION_RE = /^@(RestController|Controller|Service|Repository|Mapper|Component|Configuration|Entity)\b/;
const SPRING_MAPPING_ANNOTATION_RE = /^@(GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping)\b(?:\(([^)]*)\))?/;
const MYBATIS_MAPPER_TAG_RE = /<mapper\b[^>]*\bnamespace\s*=\s*["']([^"']+)["']/;

/** @type {Map<string, { rootKey: string, value: any, expiresAt: number, signature: string }>} */
const repoMapCache = new Map();

/**
 * Normalize a filesystem path key for map/cache comparisons.
 * @param {string} value
 * @returns {string}
 */
function normalizePathKey(value) {
  const resolved = resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Convert a relative path to POSIX forward slashes.
 * @param {string} value
 * @returns {string}
 */
function toPosix(value) {
  return value.replace(/\\/g, '/');
}

/**
 * Check whether `targetPath` is equal to or nested inside `baseDir`.
 * Handles Windows drive letters and prefix traps (`foo` vs `foobar`).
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
 * Clamp a numeric value into `[min, max]`, falling back to `fallback`.
 * @param {any} value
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
 * Estimate token count for raw text by reusing `estimateTokens` from `../core/context.js`.
 * @param {string} text
 * @returns {number}
 */
function estimateTextTokens(text) {
  if (!text) return 0;
  // estimateTokens adds 4 tokens of per-message framing overhead.
  return Math.max(0, estimateTokens([{ content: text }]) - 4);
}

/**
 * Convert a basic gitignore wildcard fragment (`*`, `?`, `**`) into a regex source string.
 * @param {string} pattern
 * @returns {string}
 */
function gitignoreGlobToRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      continue;
    }
    if (/[\\^$+?.()|[\]{}]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Load and compile top-level `.gitignore` rules from `root`.
 * Local mirror of the unexported `loadGitignoreMatcher` helper in `../tools/pack-files.js`
 * so this module stays self-contained without modifying existing files.
 * @param {string} root
 * @returns {Promise<(relPosix: string, name: string, isDir: boolean) => boolean>}
 */
async function loadLocalGitignoreMatcher(root) {
  let raw = '';
  try {
    raw = await readFile(join(root, '.gitignore'), 'utf8');
  } catch {
    return () => false;
  }

  const flags = process.platform === 'win32' ? 'i' : '';
  const rules = [];

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) {
      continue;
    }
    let pattern = trimmed.replace(/\\/g, '/');
    const dirOnly = pattern.endsWith('/');
    if (dirOnly) {
      pattern = pattern.slice(0, -1);
    }
    if (!pattern) continue;

    const anchored = pattern.startsWith('/');
    if (anchored) {
      pattern = pattern.slice(1);
    }
    if (!pattern) continue;

    const hasSlash = pattern.includes('/');
    const regexBody = gitignoreGlobToRegex(pattern);
    const regex = anchored || hasSlash
      ? new RegExp(`^${regexBody}(?:/.*)?$`, flags)
      : new RegExp(`^${regexBody}$`, flags);

    rules.push({
      dirOnly,
      matchFullPath: anchored || hasSlash,
      regex
    });
  }

  if (rules.length === 0) {
    return () => false;
  }

  return (relPosix, name, isDir) => {
    for (const rule of rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.matchFullPath) {
        if (rule.regex.test(relPosix)) return true;
      } else if (rule.regex.test(name)) {
        return true;
      }
    }
    return false;
  };
}

/**
 * Resolve nearest existing ancestor directory via `realpath` for symlink escape protection.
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
 * Validate `workspaceRoot` and `subpath`, ensuring containment lexically and across symlinks.
 * @param {string} workspaceRoot
 * @param {string} subpath
 * @returns {Promise<{ root: string, scanRoot: string, subpathPosix: string }>}
 */
async function validateAndResolveScanRoot(workspaceRoot, subpath = '') {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    throw new Error('workspaceRoot must be a non-empty string.');
  }
  if (workspaceRoot.includes('\0')) {
    throw new Error('workspaceRoot contains invalid null byte.');
  }
  if (subpath !== undefined && subpath !== null && typeof subpath !== 'string') {
    throw new Error('subpath must be a string.');
  }
  const rawSubpath = typeof subpath === 'string' ? subpath : '';
  if (rawSubpath.includes('\0')) {
    throw new Error('subpath contains invalid null byte.');
  }

  const root = resolve(workspaceRoot);
  const trimmedSub = rawSubpath.trim();
  const scanRoot = trimmedSub ? resolve(root, trimmedSub) : root;

  if (!isPathInside(root, scanRoot)) {
    throw new Error(`subpath escapes workspace root: ${rawSubpath}`);
  }

  const realRoot = await resolveNearestRealpath(root);
  const realScan = await resolveNearestRealpath(scanRoot);
  if (realRoot && realScan && !isPathInside(realRoot, realScan)) {
    throw new Error(`subpath escapes workspace root via symlink: ${rawSubpath}`);
  }

  const rel = relative(root, scanRoot);
  return {
    root,
    scanRoot,
    subpathPosix: rel ? toPosix(rel) : ''
  };
}

/**
 * Compute a lightweight signature for cache validation without walking the entire tree.
 * @param {string} scanRoot
 * @param {string} workspaceRoot
 * @returns {Promise<string>}
 */
async function computeDirectorySignature(scanRoot, workspaceRoot) {
  let rootMtime = 0;
  let gitignoreMtime = 0;
  let entryCount = 0;
  let entryNamesSample = '';

  try {
    const info = await stat(scanRoot);
    rootMtime = info.mtimeMs;
  } catch {
    return 'missing';
  }

  try {
    const giInfo = await stat(join(workspaceRoot, '.gitignore'));
    gitignoreMtime = giInfo.mtimeMs;
  } catch {
    gitignoreMtime = 0;
  }

  try {
    const entries = await readdir(scanRoot);
    entryCount = entries.length;
    entryNamesSample = entries.sort().slice(0, 64).join('|');
  } catch {
    return `${rootMtime}:${gitignoreMtime}:unreadable`;
  }

  return `${rootMtime}:${gitignoreMtime}:${entryCount}:${entryNamesSample}`;
}

/**
 * Detect whether a text buffer looks binary (contains NUL bytes in prefix).
 * @param {string} content
 * @returns {boolean}
 */
function looksBinary(content) {
  const probe = content.length > BINARY_PROBE_CHARS ? content.slice(0, BINARY_PROBE_CHARS) : content;
  return probe.includes('\0');
}

/**
 * Determine language identifier from file extension.
 * @param {string} filePath
 * @returns {string}
 */
function detectLanguage(filePath) {
  const ext = extname(String(filePath || '')).toLowerCase();
  return EXTENSION_LANGUAGE_MAP.get(ext) || 'unknown';
}

/**
 * Add a unique bounded item to a list.
 * @param {string[]} list
 * @param {Set<string>} seen
 * @param {string} value
 * @param {number} limit
 */
function pushUnique(list, seen, value, limit) {
  if (!value || list.length >= limit) return;
  const cleaned = value.trim();
  if (!cleaned || seen.has(cleaned)) return;
  seen.add(cleaned);
  list.push(cleaned);
}

/**
 * Strip C-style line comments and simple string contents for brace counting.
 * Works linearly on lines already bounded by `MAX_LINE_LENGTH`.
 * @param {string} line
 * @param {{ inBlockComment: boolean }} state
 * @returns {string}
 */
function stripCommentsAndStrings(line, state) {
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

    if (ch === '"' || ch === "'" || ch === '`') {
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
 * Extract symbols and import/require references from JS/TS/JSX/TSX source.
 * @param {string[]} lines
 * @param {number} maxSymbols
 * @returns {{ symbols: string[], references: string[], skippedLines: number }}
 */
function extractJsTsSymbols(lines, maxSymbols) {
  const exportedSymbols = [];
  const exportedSet = new Set();
  const internalSymbols = [];
  const internalSet = new Set();
  const references = [];
  const refSet = new Set();
  let skippedLines = 0;
  let braceDepth = 0;
  const commentState = { inBlockComment: false };
  /** @type {Array<{ name: string, bodyDepth: number }>} */
  const classStack = [];
  let methodCount = 0;
  const maxMethodsPerFile = Math.min(maxSymbols, 16);

  const addRef = (spec) => {
    if (spec && (spec.startsWith('./') || spec.startsWith('../'))) {
      pushUnique(references, refSet, spec, MAX_REFERENCES_PER_FILE);
    }
  };

  for (const rawLine of lines) {
    if (rawLine.length > MAX_LINE_LENGTH) {
      skippedLines += 1;
      continue;
    }

    const stripped = stripCommentsAndStrings(rawLine, commentState);
    const trimmed = rawLine.trim();
    const strippedTrimmed = stripped.trim();

    if (strippedTrimmed) {
      // Static imports / re-exports / dynamic imports / require
      const fromMatch = trimmed.match(/^(?:import|export)\s+[^;]*?\bfrom\s+['"]([^'"]+)['"]/);
      if (fromMatch) addRef(fromMatch[1]);
      else {
        const bareImport = trimmed.match(/^import\s+['"]([^'"]+)['"]/);
        if (bareImport) addRef(bareImport[1]);
      }

      const reqMatch = trimmed.match(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/);
      if (reqMatch) addRef(reqMatch[1]);

      const dynMatch = trimmed.match(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/);
      if (dynMatch) addRef(dynMatch[1]);

      // Export declarations (always prioritized ahead of private helpers)
      let matchedClassName = null;
      const exportDefaultFn = strippedTrimmed.match(/^export\s+default\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)?/);
      const exportDefaultClass = strippedTrimmed.match(/^export\s+default\s+(?:abstract\s+)?class\s*([A-Za-z_$][\w$]*)?/);
      const exportClass = strippedTrimmed.match(/^export\s+(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/);
      const exportFn = strippedTrimmed.match(/^export\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/);
      const exportVar = strippedTrimmed.match(/^export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/);
      const exportType = strippedTrimmed.match(/^export\s+(?:declare\s+)?(interface|type|enum)\s+([A-Za-z_$][\w$]*)/);

      if (exportDefaultFn) {
        pushUnique(exportedSymbols, exportedSet, exportDefaultFn[1] ? `export default function ${exportDefaultFn[1]}` : 'export default function', maxSymbols);
      } else if (exportDefaultClass) {
        matchedClassName = exportDefaultClass[1] || 'default';
        pushUnique(exportedSymbols, exportedSet, exportDefaultClass[1] ? `export default class ${exportDefaultClass[1]}` : 'export default class', maxSymbols);
      } else if (exportClass) {
        matchedClassName = exportClass[1];
        pushUnique(exportedSymbols, exportedSet, `export class ${exportClass[1]}`, maxSymbols);
      } else if (exportFn) {
        pushUnique(exportedSymbols, exportedSet, `export function ${exportFn[1]}`, maxSymbols);
      } else if (exportType) {
        pushUnique(exportedSymbols, exportedSet, `export ${exportType[1]} ${exportType[2]}`, maxSymbols);
      } else if (exportVar) {
        pushUnique(exportedSymbols, exportedSet, `export ${exportVar[1]} ${exportVar[2]}`, maxSymbols);
      } else if (braceDepth === 0) {
        const topClass = strippedTrimmed.match(/^(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/);
        const topFn = strippedTrimmed.match(/^(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/);
        const topType = strippedTrimmed.match(/^(?:declare\s+)?(interface|type|enum)\s+([A-Za-z_$][\w$]*)/);
        const topArrow = rawLine.match(/^(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>|function\b)/);

        if (topClass) {
          matchedClassName = topClass[1];
          pushUnique(internalSymbols, internalSet, `class ${topClass[1]}`, maxSymbols);
        } else if (topFn) {
          pushUnique(internalSymbols, internalSet, `function ${topFn[1]}`, maxSymbols);
        } else if (topType) {
          pushUnique(internalSymbols, internalSet, `${topType[1]} ${topType[2]}`, maxSymbols);
        } else if (topArrow) {
          pushUnique(internalSymbols, internalSet, `const ${topArrow[1]}`, maxSymbols);
        }
      } else if (classStack.length > 0 && methodCount < maxMethodsPerFile) {
        const currentClass = classStack[classStack.length - 1];
        if (braceDepth === currentClass.bodyDepth) {
          const methodMatch = strippedTrimmed.match(
            /^(?:(?:public|private|protected|static|async|get|set|readonly|override|abstract)\s+)*\*?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/
          );
          if (methodMatch) {
            const methodName = methodMatch[1];
            if (!JS_KEYWORDS.has(methodName)) {
              const label = currentClass.name && currentClass.name !== 'default'
                ? `${currentClass.name}.${methodName}`
                : methodName;
              const prevLen = internalSymbols.length;
              pushUnique(internalSymbols, internalSet, label, maxSymbols);
              if (internalSymbols.length > prevLen) methodCount += 1;
            }
          }
        }
      }

      const delta = countBraceDelta(stripped);
      if (matchedClassName && stripped.includes('{')) {
        classStack.push({ name: matchedClassName, bodyDepth: braceDepth + 1 });
      }
      braceDepth = Math.max(0, braceDepth + delta);
      while (classStack.length > 0 && braceDepth < classStack[classStack.length - 1].bodyDepth) {
        classStack.pop();
      }
    }
  }

  const symbols = [...exportedSymbols];
  for (const sym of internalSymbols) {
    if (symbols.length >= maxSymbols) break;
    if (!exportedSet.has(sym)) {
      symbols.push(sym);
    }
  }

  return { symbols, references, skippedLines };
}

/**
 * Extract compact path hint from a Spring mapping annotation arguments string.
 * @param {string | undefined} args
 * @returns {string}
 */
function extractMappingPath(args) {
  if (!args) return '';
  const quoted = args.match(/["']([^"']+)["']/);
  return quoted ? quoted[1] : '';
}

/**
 * Extract symbols and import references from Java / Kotlin source.
 * @param {string[]} lines
 * @param {boolean} isKotlin
 * @param {number} maxSymbols
 * @returns {{ symbols: string[], references: string[], skippedLines: number }}
 */
function extractJvmSymbols(lines, isKotlin, maxSymbols) {
  const symbols = [];
  const symbolSet = new Set();
  const references = [];
  const refSet = new Set();
  let skippedLines = 0;
  const commentState = { inBlockComment: false };
  /** @type {string[]} */
  let pendingTypeAnnotations = [];
  let pendingMapping = '';
  let seenType = false;

  for (const rawLine of lines) {
    if (rawLine.length > MAX_LINE_LENGTH) {
      skippedLines += 1;
      continue;
    }

    const stripped = stripCommentsAndStrings(rawLine, commentState).trim();
    if (!stripped) continue;

    // Package
    const pkgMatch = stripped.match(/^package\s+([A-Za-z_][\w.]*)/);
    if (pkgMatch) {
      pushUnique(symbols, symbolSet, `package ${pkgMatch[1]}`, maxSymbols);
      continue;
    }

    // Imports
    const importMatch = stripped.match(/^import\s+(?:static\s+)?([A-Za-z_][\w.*]*)/);
    if (importMatch) {
      const fullImport = importMatch[1];
      if (!fullImport.endsWith('.*')) {
        pushUnique(references, refSet, fullImport, MAX_REFERENCES_PER_FILE);
        const parts = fullImport.split('.');
        const tail = parts[parts.length - 1];
        if (tail && tail.length >= 2) {
          pushUnique(references, refSet, tail, MAX_REFERENCES_PER_FILE);
        }
      }
      continue;
    }

    // Annotations (use rawLine so annotation path strings aren't stripped)
    const rawTrimmed = rawLine.trim();
    if (rawTrimmed.startsWith('@')) {
      const typeAnn = rawTrimmed.match(SPRING_TYPE_ANNOTATION_RE);
      if (typeAnn) {
        pendingTypeAnnotations.push(`@${typeAnn[1]}`);
      }
      const mappingAnn = rawTrimmed.match(SPRING_MAPPING_ANNOTATION_RE);
      if (mappingAnn) {
        const pathHint = extractMappingPath(mappingAnn[2]);
        pendingMapping = pathHint ? `@${mappingAnn[1]}("${pathHint}")` : `@${mappingAnn[1]}`;
      }
      // Handle annotation + declaration on the same line by continuing only when no type/method keyword follows
      if (!/\b(class|interface|enum|record|object|fun)\b/.test(stripped)) {
        continue;
      }
    }

    if (isKotlin) {
      const ktType = stripped.match(
        /^(?:(?:public|private|protected|internal|open|abstract|data|sealed|enum|value|annotation)\s+)*(class|interface|object)\s+([A-Za-z_][\w]*)/
      );
      if (ktType) {
        const annPrefix = pendingTypeAnnotations.length > 0 ? `${pendingTypeAnnotations.join(' ')} ` : '';
        pushUnique(symbols, symbolSet, `${annPrefix}${ktType[1]} ${ktType[2]}`, maxSymbols);
        pendingTypeAnnotations = [];
        pendingMapping = '';
        seenType = true;
        continue;
      }

      const ktFun = stripped.match(
        /^(?:(?:public|private|protected|internal|suspend|override|open|inline|operator|tailrec)\s+)*fun\s+(?:<[^>]+>\s*)?(?:[A-Za-z_][\w.<>?]*\.)?([A-Za-z_][\w]*)\s*\(/
      );
      if (ktFun) {
        const prefix = pendingMapping ? `${pendingMapping} ` : 'fun ';
        pushUnique(symbols, symbolSet, `${prefix}${ktFun[1]}`, maxSymbols);
        pendingMapping = '';
        continue;
      }
    } else {
      const javaType = stripped.match(
        /^(?:@\w+\s+)*(?:(?:public|protected|private|static|final|abstract|sealed|non-sealed)\s+)*(class|interface|enum|record)\s+([A-Za-z_][\w]*)/
      );
      if (javaType) {
        const annPrefix = pendingTypeAnnotations.length > 0 ? `${pendingTypeAnnotations.join(' ')} ` : '';
        pushUnique(symbols, symbolSet, `${annPrefix}${javaType[1]} ${javaType[2]}`, maxSymbols);
        pendingTypeAnnotations = [];
        pendingMapping = '';
        seenType = true;
        continue;
      }

      // Java methods (public/protected, or any method decorated with a Spring mapping annotation)
      if (seenType) {
        const methodMatch = stripped.match(
          /^(?:(public|protected)\s+)?(?:(?:static|final|synchronized|abstract|default|native)\s+)*(?:<[^>]+>\s*)?[A-Za-z_][\w.<>,?[\]\s]{0,60}\s+([A-Za-z_][\w]*)\s*\(/
        );
        if (methodMatch) {
          const visibility = methodMatch[1];
          const methodName = methodMatch[2];
          if ((visibility || pendingMapping) && !JAVA_KEYWORDS.has(methodName) && !stripped.endsWith(';')) {
            const label = pendingMapping ? `${pendingMapping} ${methodName}` : `${visibility} ${methodName}`;
            pushUnique(symbols, symbolSet, label, maxSymbols);
            pendingMapping = '';
            continue;
          }
          // Interface method declarations end with `;`
          if ((visibility || pendingMapping) && !JAVA_KEYWORDS.has(methodName) && stripped.endsWith(';')) {
            const label = pendingMapping ? `${pendingMapping} ${methodName}` : `${visibility} ${methodName}`;
            pushUnique(symbols, symbolSet, label, maxSymbols);
            pendingMapping = '';
            continue;
          }
        }
      }
    }

    // Clear stale annotations on non-annotation code lines
    if (stripped.endsWith(';') || stripped.startsWith('}')) {
      pendingMapping = '';
      if (!rawTrimmed.startsWith('@')) {
        pendingTypeAnnotations = [];
      }
    }
  }

  return { symbols, references, skippedLines };
}

/**
 * Extract symbols and import references from Python source.
 * @param {string[]} lines
 * @param {number} maxSymbols
 * @returns {{ symbols: string[], references: string[], skippedLines: number }}
 */
function extractPythonSymbols(lines, maxSymbols) {
  const symbols = [];
  const symbolSet = new Set();
  const references = [];
  const refSet = new Set();
  let skippedLines = 0;
  /** @type {Array<{ indent: number, name: string }>} */
  const classStack = [];

  for (const rawLine of lines) {
    if (rawLine.length > MAX_LINE_LENGTH) {
      skippedLines += 1;
      continue;
    }

    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const fromMatch = trimmed.match(/^from\s+(\.*[\w.]*)\s+import\s+(.+)/);
    if (fromMatch) {
      const modPath = fromMatch[1].replace(/^\.+/, '');
      if (modPath) {
        pushUnique(references, refSet, modPath, MAX_REFERENCES_PER_FILE);
        const modParts = modPath.split('.');
        pushUnique(references, refSet, modParts[modParts.length - 1], MAX_REFERENCES_PER_FILE);
      }
      const importedItems = fromMatch[2].split(',');
      for (const item of importedItems) {
        const clean = item.trim().split(/\s+as\s+/)[0].replace(/[^A-Za-z0-9_]/g, '');
        if (clean && clean !== '*') {
          pushUnique(references, refSet, clean, MAX_REFERENCES_PER_FILE);
        }
      }
      continue;
    }

    const importMatch = trimmed.match(/^import\s+(.+)/);
    if (importMatch) {
      for (const part of importMatch[1].split(',')) {
        const mod = part.trim().split(/\s+as\s+/)[0].trim();
        if (mod) {
          pushUnique(references, refSet, mod, MAX_REFERENCES_PER_FILE);
          const segments = mod.split('.');
          pushUnique(references, refSet, segments[segments.length - 1], MAX_REFERENCES_PER_FILE);
        }
      }
      continue;
    }

    const indent = rawLine.search(/\S/);
    while (classStack.length > 0 && indent <= classStack[classStack.length - 1].indent) {
      classStack.pop();
    }

    const classMatch = trimmed.match(/^class\s+([A-Za-z_][\w]*)/);
    if (classMatch) {
      pushUnique(symbols, symbolSet, `class ${classMatch[1]}`, maxSymbols);
      classStack.push({ indent, name: classMatch[1] });
      continue;
    }

    const defMatch = trimmed.match(/^(async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/);
    if (defMatch) {
      const prefix = defMatch[1] ? 'async def' : 'def';
      const parent = classStack.length > 0 ? classStack[classStack.length - 1].name : '';
      const label = parent ? `${prefix} ${parent}.${defMatch[2]}` : `${prefix} ${defMatch[2]}`;
      pushUnique(symbols, symbolSet, label, maxSymbols);
    }
  }

  return { symbols, references, skippedLines };
}

/**
 * Extract symbols and import references from Go source.
 * @param {string[]} lines
 * @param {number} maxSymbols
 * @returns {{ symbols: string[], references: string[], skippedLines: number }}
 */
function extractGoSymbols(lines, maxSymbols) {
  const symbols = [];
  const symbolSet = new Set();
  const references = [];
  const refSet = new Set();
  let skippedLines = 0;
  let inImportBlock = false;
  const commentState = { inBlockComment: false };

  for (const rawLine of lines) {
    if (rawLine.length > MAX_LINE_LENGTH) {
      skippedLines += 1;
      continue;
    }

    const trimmed = rawLine.trim();
    if (inImportBlock) {
      if (trimmed.startsWith(')')) {
        inImportBlock = false;
        continue;
      }
      const pkgQuote = trimmed.match(/"([^"]+)"/);
      if (pkgQuote) {
        const parts = pkgQuote[1].split('/');
        pushUnique(references, refSet, parts[parts.length - 1], MAX_REFERENCES_PER_FILE);
      }
      continue;
    }

    if (trimmed === 'import (') {
      inImportBlock = true;
      continue;
    }
    const singleImport = trimmed.match(/^import\s+(?:[A-Za-z_][\w]*\s+)?"([^"]+)"/);
    if (singleImport) {
      const parts = singleImport[1].split('/');
      pushUnique(references, refSet, parts[parts.length - 1], MAX_REFERENCES_PER_FILE);
      continue;
    }

    const stripped = stripCommentsAndStrings(rawLine, commentState).trim();
    if (!stripped) continue;

    const pkgMatch = stripped.match(/^package\s+([A-Za-z_][\w]*)/);
    if (pkgMatch) {
      pushUnique(symbols, symbolSet, `package ${pkgMatch[1]}`, maxSymbols);
      continue;
    }

    const typeMatch = stripped.match(/^type\s+([A-Za-z_][\w]*)\s+(struct|interface)\b/);
    if (typeMatch) {
      pushUnique(symbols, symbolSet, `type ${typeMatch[1]} ${typeMatch[2]}`, maxSymbols);
      continue;
    }

    const receiverFunc = stripped.match(/^func\s*\(\s*[A-Za-z_][\w]*\s+(\*?[A-Za-z_][\w]*)\s*\)\s*([A-Za-z_][\w]*)\s*\(/);
    if (receiverFunc) {
      pushUnique(symbols, symbolSet, `func (${receiverFunc[1]}) ${receiverFunc[2]}`, maxSymbols);
      continue;
    }

    const plainFunc = stripped.match(/^func\s+([A-Za-z_][\w]*)\s*(?:\[[^\]]*\])?\s*\(/);
    if (plainFunc) {
      pushUnique(symbols, symbolSet, `func ${plainFunc[1]}`, maxSymbols);
    }
  }

  return { symbols, references, skippedLines };
}

/**
 * Extract symbols and references from MyBatis XML mapper files.
 * Returns empty symbols if the XML does not contain `<mapper namespace="...">`.
 * @param {string} content
 * @param {string[]} lines
 * @param {number} maxSymbols
 * @returns {{ isMapper: boolean, symbols: string[], references: string[], skippedLines: number }}
 */
function extractMyBatisXmlSymbols(content, lines, maxSymbols) {
  if (!content.includes('<mapper')) {
    return { isMapper: false, symbols: [], references: [], skippedLines: 0 };
  }

  const namespaceMatch = content.match(MYBATIS_MAPPER_TAG_RE);
  if (!namespaceMatch) {
    return { isMapper: false, symbols: [], references: [], skippedLines: 0 };
  }

  const symbols = [];
  const symbolSet = new Set();
  const references = [];
  const refSet = new Set();
  let skippedLines = 0;

  const namespace = namespaceMatch[1].trim();
  pushUnique(symbols, symbolSet, `mapper ${namespace}`, maxSymbols);
  pushUnique(references, refSet, namespace, MAX_REFERENCES_PER_FILE);
  const nsParts = namespace.split('.');
  const nsTail = nsParts[nsParts.length - 1];
  if (nsTail) pushUnique(references, refSet, nsTail, MAX_REFERENCES_PER_FILE);

  let pendingOpTag = '';
  for (const rawLine of lines) {
    if (rawLine.length > MAX_LINE_LENGTH) {
      skippedLines += 1;
      continue;
    }

    const line = rawLine.trim();
    if (!line || line.startsWith('<!--')) continue;

    if (pendingOpTag) {
      const idMatch = line.match(/\bid\s*=\s*["']([^"']+)["']/);
      if (idMatch) {
        pushUnique(symbols, symbolSet, `${pendingOpTag} ${idMatch[1]}`, maxSymbols);
        pendingOpTag = '';
      } else if (line.includes('>')) {
        pendingOpTag = '';
      }
    } else {
      const opMatch = line.match(/^<(select|insert|update|delete)\b(.*)$/);
      if (opMatch) {
        const idMatch = opMatch[2].match(/\bid\s*=\s*["']([^"']+)["']/);
        if (idMatch) {
          pushUnique(symbols, symbolSet, `${opMatch[1]} ${idMatch[1]}`, maxSymbols);
        } else if (!opMatch[2].includes('>')) {
          pendingOpTag = opMatch[1];
        }
      }
    }

    const typeRefMatch = line.match(/\b(?:resultType|parameterType)\s*=\s*["']([A-Za-z_][\w.]*)["']/);
    if (typeRefMatch) {
      const refFull = typeRefMatch[1];
      if (refFull.includes('.')) {
        const parts = refFull.split('.');
        pushUnique(references, refSet, parts[parts.length - 1], MAX_REFERENCES_PER_FILE);
      }
    }
  }

  return { isMapper: true, symbols, references, skippedLines };
}

/**
 * Extract symbols and use/mod references from Rust source.
 * @param {string[]} lines
 * @param {number} maxSymbols
 * @returns {{ symbols: string[], references: string[], skippedLines: number }}
 */
function extractRustSymbols(lines, maxSymbols) {
  const symbols = [];
  const symbolSet = new Set();
  const references = [];
  const refSet = new Set();
  let skippedLines = 0;
  const commentState = { inBlockComment: false };

  for (const rawLine of lines) {
    if (rawLine.length > MAX_LINE_LENGTH) {
      skippedLines += 1;
      continue;
    }

    const stripped = stripCommentsAndStrings(rawLine, commentState).trim();
    if (!stripped) continue;

    const useMatch = stripped.match(/^(?:pub\s+)?use\s+([\w:]+)/);
    if (useMatch) {
      const segs = useMatch[1].split('::').filter(Boolean);
      const tail = segs[segs.length - 1];
      if (tail && tail !== 'self' && tail !== 'super' && tail !== 'crate') {
        pushUnique(references, refSet, tail, MAX_REFERENCES_PER_FILE);
      }
      continue;
    }

    const modMatch = stripped.match(/^(?:pub\s+)?mod\s+([A-Za-z_][\w]*)\s*;/);
    if (modMatch) {
      pushUnique(references, refSet, modMatch[1], MAX_REFERENCES_PER_FILE);
      continue;
    }

    const typeMatch = stripped.match(/^(pub(?:\([^)]*\))?\s+)(struct|enum|trait)\s+([A-Za-z_][\w]*)/);
    if (typeMatch) {
      pushUnique(symbols, symbolSet, `pub ${typeMatch[2]} ${typeMatch[3]}`, maxSymbols);
      continue;
    }

    const fnMatch = stripped.match(/^(pub(?:\([^)]*\))?\s+)?(?:async\s+|unsafe\s+|const\s+)*fn\s+([A-Za-z_][\w]*)\s*(?:<[^>]*>)?\s*\(/);
    if (fnMatch) {
      pushUnique(symbols, symbolSet, `${fnMatch[1] ? 'pub fn' : 'fn'} ${fnMatch[2]}`, maxSymbols);
      continue;
    }

    const implMatch = stripped.match(/^impl\s+(?:<[^>]*>\s*)?([A-Za-z_][\w]*(?:\s+for\s+[A-Za-z_][\w]*)?)/);
    if (implMatch) {
      pushUnique(symbols, symbolSet, `impl ${implMatch[1]}`, maxSymbols);
    }
  }

  return { symbols, references, skippedLines };
}

/**
 * Extract compact language symbols and reference names from a source file.
 * Safe against binary, malformed, and minified inputs (skips lines longer than 500 chars).
 *
 * @param {string} content
 * @param {string} filePath
 * @param {{ maxSymbolsPerFile?: number }} [options]
 * @returns {{ language: string, symbols: string[], references: string[], lines: number, skippedLines: number }}
 */
export function extractFileSymbols(content, filePath, options = {}) {
  const language = detectLanguage(filePath);
  if (typeof content !== 'string' || !content.length || looksBinary(content)) {
    return { language, symbols: [], references: [], lines: 0, skippedLines: 0 };
  }

  const maxSymbols = clampInt(options.maxSymbolsPerFile, DEFAULT_MAX_SYMBOLS_PER_FILE, 1, 100);
  const lines = content.split(/\r?\n/);

  if (language === 'javascript' || language === 'typescript') {
    const res = extractJsTsSymbols(lines, maxSymbols);
    return { language, ...res, lines: lines.length };
  }
  if (language === 'java' || language === 'kotlin') {
    const res = extractJvmSymbols(lines, language === 'kotlin', maxSymbols);
    return { language, ...res, lines: lines.length };
  }
  if (language === 'python') {
    const res = extractPythonSymbols(lines, maxSymbols);
    return { language, ...res, lines: lines.length };
  }
  if (language === 'go') {
    const res = extractGoSymbols(lines, maxSymbols);
    return { language, ...res, lines: lines.length };
  }
  if (language === 'xml') {
    const res = extractMyBatisXmlSymbols(content, lines, maxSymbols);
    return {
      language: res.isMapper ? 'mybatis-xml' : 'xml',
      symbols: res.symbols,
      references: res.references,
      lines: lines.length,
      skippedLines: res.skippedLines
    };
  }
  if (language === 'rust') {
    const res = extractRustSymbols(lines, maxSymbols);
    return { language, ...res, lines: lines.length };
  }

  return { language, symbols: [], references: [], lines: lines.length, skippedLines: 0 };
}

/**
 * Extract the primary identifier token from a formatted symbol string for reference matching.
 * @param {string} symbol
 * @returns {string}
 */
function extractSymbolIdentifier(symbol) {
  if (!symbol || symbol.startsWith('package ')) return '';
  if (symbol.startsWith('mapper ')) {
    const ns = symbol.slice(7).trim();
    const parts = ns.split('.');
    return parts[parts.length - 1] || '';
  }
  // Ignore annotation args like @GetMapping("/users")
  const cleaned = symbol.replace(/@\w+(?:\([^)]*\))?\s*/g, '').trim();
  const match = cleaned.match(/([A-Za-z_$][\w$]*)$/);
  return match ? match[1] : '';
}

/**
 * Tokenize a focus query into lowercase matching terms.
 * @param {string} focusQuery
 * @returns {string[]}
 */
function tokenizeFocusQuery(focusQuery) {
  const raw = String(focusQuery || '').trim().toLowerCase();
  if (!raw) return [];
  const tokens = raw.split(/[\s/\\.,:;()[\]{}<>'"`!?@#%^&*+=|~-]+/).filter(Boolean);
  const unique = [];
  const seen = new Set();
  for (const token of tokens) {
    if (token.length < 2 && tokens.length > 1) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    unique.push(token);
  }
  return unique;
}

/**
 * Strip file extension from a POSIX relative path.
 * @param {string} relPosix
 * @returns {string}
 */
function stripExtension(relPosix) {
  const ext = extname(relPosix);
  return ext ? relPosix.slice(0, -ext.length) : relPosix;
}

/**
 * Normalize a relative POSIX path resolving `.` and `..` segments cleanly.
 * @param {string} fromDirPosix
 * @param {string} importSpec
 * @returns {string | null}
 */
function resolveRelativeImportPosix(fromDirPosix, importSpec) {
  const joined = fromDirPosix ? `${fromDirPosix}/${importSpec}` : importSpec;
  const parts = joined.split('/');
  const resolved = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (resolved.length === 0) return null;
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return resolved.length > 0 ? resolved.join('/') : null;
}

/**
 * Check if a filename looks like a test file.
 * @param {string} relPosix
 * @param {string} name
 * @returns {boolean}
 */
function isTestFile(relPosix, name) {
  const lowerPath = relPosix.toLowerCase();
  const lowerName = name.toLowerCase();
  return (
    /(?:^|\/)(?:test|tests|__tests__|spec|specs)\//.test(lowerPath) ||
    /\.(?:test|spec)\.[^.]+$/.test(lowerName) ||
    /test\.java$/.test(lowerName) ||
    /_test\.go$/.test(lowerName) ||
    /^test_.*\.py$/.test(lowerName)
  );
}

/**
 * Compute graph-lite scores for all extracted file records.
 * @param {Array<{ path: string, name: string, stem: string, language: string, symbols: string[], references: string[], lines: number, depth: number }>} records
 * @param {string} focusQuery
 * @returns {Array<{ path: string, language: string, score: number, symbols: string[], lines: number }>}
 */
function rankFileRecords(records, focusQuery) {
  const count = records.length;
  /** @type {Map<string, number[]>} */
  const byRelExact = new Map();
  /** @type {Map<string, number[]>} */
  const byRelNoExt = new Map();
  /** @type {Map<string, number[]>} */
  const byStem = new Map();
  /** @type {Map<string, number[]>} */
  const bySymbol = new Map();

  const pushIndex = (map, key, idx) => {
    if (!key) return;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
    }
    bucket.push(idx);
  };

  for (let i = 0; i < count; i += 1) {
    const rec = records[i];
    const relLower = rec.path.toLowerCase();
    const relNoExtLower = stripExtension(relLower);
    const stemLower = rec.stem.toLowerCase();

    pushIndex(byRelExact, relLower, i);
    pushIndex(byRelNoExt, relNoExtLower, i);

    if (!GENERIC_STEMS.has(stemLower) && stemLower.length >= 3) {
      pushIndex(byStem, stemLower, i);
    }

    for (const sym of rec.symbols) {
      const ident = extractSymbolIdentifier(sym);
      if (ident && ident.length >= 3) {
        pushIndex(bySymbol, ident.toLowerCase(), i);
      }
      if (sym.startsWith('mapper ')) {
        pushIndex(bySymbol, sym.slice(7).trim().toLowerCase(), i);
      }
    }
  }

  /** @type {number[]} */
  const inDegree = new Array(count).fill(0);

  for (let srcIdx = 0; srcIdx < count; srcIdx += 1) {
    const src = records[srcIdx];
    const srcDirPosix = dirname(src.path);
    const normalizedSrcDir = srcDirPosix === '.' ? '' : srcDirPosix;
    /** @type {Set<number>} */
    const targets = new Set();

    const addTargets = (indices) => {
      if (!indices) return;
      for (const targetIdx of indices) {
        if (targetIdx !== srcIdx) targets.add(targetIdx);
      }
    };

    for (const ref of src.references) {
      if (ref.startsWith('./') || ref.startsWith('../')) {
        const resolved = resolveRelativeImportPosix(normalizedSrcDir, ref);
        if (!resolved) continue;
        const lowerResolved = resolved.toLowerCase();
        const lowerNoExt = stripExtension(lowerResolved);

        const exact = byRelExact.get(lowerResolved);
        if (exact) {
          addTargets(exact);
          continue;
        }
        const noExt = byRelNoExt.get(lowerNoExt);
        if (noExt) {
          addTargets(noExt);
          continue;
        }
        // Try resolving directory index files
        addTargets(byRelNoExt.get(`${lowerResolved}/index`));
        for (const ext of JS_RESOLVE_EXTENSIONS) {
          const hit = byRelExact.get(`${lowerResolved}${ext}`);
          if (hit) {
            addTargets(hit);
            break;
          }
        }
      } else {
        const lowerRef = ref.toLowerCase();
        // Match full namespace/class symbol, stem, or tail identifier
        addTargets(bySymbol.get(lowerRef));
        addTargets(byStem.get(lowerRef));
      }
    }

    for (const targetIdx of targets) {
      inDegree[targetIdx] += 1;
    }
  }

  const focusTokens = tokenizeFocusQuery(focusQuery);
  const fullFocusLower = String(focusQuery || '').trim().toLowerCase();
  const focusMentionsTest = focusTokens.some((t) => t === 'test' || t === 'tests' || t === 'spec');

  const ranked = records.map((rec, idx) => {
    const refs = inDegree[idx];
    let score = Math.min(refs, 25) * 4.5 + Math.log1p(refs) * 6;

    // Depth & entry-point bonuses
    score += Math.max(0, 6 - rec.depth) * 1.5;

    const stemLower = rec.stem.toLowerCase();
    if (ENTRY_POINT_STEMS.has(stemLower)) {
      score += 10;
    } else if (/(?:controller|service|repository|mapper|application)$/.test(stemLower)) {
      score += 8;
    } else if (/(?:router|routes|handler|schema|model)$/.test(stemLower)) {
      score += 5;
    }

    if (!focusMentionsTest && isTestFile(rec.path, rec.name)) {
      score -= 6;
    }

    // Symbol richness
    score += Math.min(rec.symbols.length, 15) * 0.6;

    // Focus query boost
    if (focusTokens.length > 0) {
      const lowerPath = rec.path.toLowerCase();
      const lowerSymbols = rec.symbols.map((s) => s.toLowerCase());
      let matchedTokens = 0;

      if (fullFocusLower.length >= 2 && lowerPath.includes(fullFocusLower)) {
        score += 24;
      }

      for (const token of focusTokens) {
        let tokenHit = false;
        if (lowerPath.includes(token)) {
          score += 18;
          tokenHit = true;
        }
        let symbolHits = 0;
        for (const symLower of lowerSymbols) {
          if (symLower.includes(token)) {
            symbolHits += 1;
          }
        }
        if (symbolHits > 0) {
          score += 14 + Math.min(symbolHits - 1, 4) * 4;
          tokenHit = true;
        }
        if (tokenHit) matchedTokens += 1;
      }

      if (matchedTokens === focusTokens.length) {
        score += 20;
      }
    }

    return {
      path: rec.path,
      language: rec.language,
      score: Math.round(score * 100) / 100,
      symbols: rec.symbols,
      symbolSource: 'regex',
      lines: rec.lines,
      _depth: rec.depth
    };
  });

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a._depth !== b._depth) return a._depth - b._depth;
    return a.path.localeCompare(b.path);
  });

  return ranked.map(({ _depth, ...item }) => item);
}

/**
 * Build a single formatted markdown line for a file entry.
 * @param {{ path: string, language: string, score?: number, symbols?: string[], lines?: number }} file
 * @param {string[]} symbols
 * @param {boolean} includeScore
 * @returns {string}
 */
function formatFileLine(file, symbols, includeScore) {
  const metaParts = [];
  if (file.language) metaParts.push(file.language);
  if (typeof file.lines === 'number' && file.lines > 0) metaParts.push(`${file.lines}L`);
  if (includeScore && typeof file.score === 'number') metaParts.push(`score ${file.score}`);
  const meta = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : '';
  if (!symbols || symbols.length === 0) {
    return `- \`${file.path}\`${meta}`;
  }
  return `- \`${file.path}\`${meta}: ${symbols.join(', ')}`;
}

/**
 * Resolve whether an optional LSP manager is enabled and reports available server(s).
 * Supports both `{ available: true }` and the `{ available: { typescript, python } }`
 * shape returned by `createLspManager().getStatus()` in `lsp-client.js`.
 * @param {any} lspManager
 * @param {boolean} enrichWithLsp
 * @returns {{ active: boolean, serverMap: Record<string, any> | null }}
 */
function resolveLspAvailability(lspManager, enrichWithLsp) {
  if (
    !enrichWithLsp ||
    !lspManager ||
    typeof lspManager.getStatus !== 'function' ||
    typeof lspManager.query !== 'function'
  ) {
    return { active: false, serverMap: null };
  }

  let status;
  try {
    status = lspManager.getStatus();
  } catch {
    return { active: false, serverMap: null };
  }

  const available = status?.available;
  if (available === true) {
    return { active: true, serverMap: null };
  }
  if (available && typeof available === 'object') {
    if (Object.values(available).some((value) => Boolean(value))) {
      return { active: true, serverMap: available };
    }
  }
  return { active: false, serverMap: null };
}

/**
 * Race a promise against a bounded timeout with guaranteed timer cleanup.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @returns {Promise<T>}
 */
function withTimeout(promise, timeoutMs) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`LSP query timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
  });

  return Promise.race([
    Promise.resolve(promise),
    timeoutPromise
  ]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

/**
 * Clean a raw LSP symbol or container name.
 * @param {any} value
 * @returns {string}
 */
function cleanLspName(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(/\s+/g, ' ').trim();
  if (!trimmed || LSP_ANONYMOUS_NAME_RE.test(trimmed)) return '';
  return trimmed.length > 120 ? trimmed.slice(0, 120) : trimmed;
}

/**
 * Normalize nested `DocumentSymbol[]` or flat `SymbolInformation[]` entries
 * into compact label strings (e.g. `class Foo`, `method Foo.bar`, `function baz`).
 * @param {any[]} rawSymbols
 * @param {number} maxSymbols
 * @returns {string[]}
 */
function normalizeLspSymbols(rawSymbols, maxSymbols) {
  if (!Array.isArray(rawSymbols) || rawSymbols.length === 0) return [];
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  const visited = new WeakSet();

  const visit = (items, parentName, depth) => {
    if (!Array.isArray(items) || depth > 4 || out.length >= maxSymbols) return;
    for (const sym of items) {
      if (out.length >= maxSymbols) return;
      if (!sym || typeof sym !== 'object' || visited.has(sym)) continue;
      visited.add(sym);

      const rawName = cleanLspName(sym.name);
      if (!rawName) continue;

      const kind = typeof sym.kind === 'number' ? sym.kind : null;
      const kindLabel = kind !== null ? (LSP_SYMBOL_KIND_MAP[kind] || '') : '';
      const container = parentName || cleanLspName(sym.containerName);

      // Skip local variables nested inside functions/methods/etc.
      const keepSymbol = kindLabel && (kind !== 13 || !container);
      const qualifiedName = container && !rawName.startsWith(`${container}.`)
        ? `${container}.${rawName}`
        : rawName;

      if (keepSymbol) {
        pushUnique(out, seen, `${kindLabel} ${qualifiedName}`, maxSymbols);
      }

      if (Array.isArray(sym.children) && sym.children.length > 0 && kind !== null && LSP_CONTAINER_SYMBOL_KINDS.has(kind)) {
        visit(sym.children, qualifiedName, depth + 1);
      }
    }
  };

  visit(rawSymbols, '', 0);
  return out;
}

/**
 * Compute a normalized name key for deduplicating regex symbols against LSP symbols.
 * @param {string} symbol
 * @returns {string}
 */
function getSymbolDedupName(symbol) {
  const cleaned = String(symbol || '').trim();
  if (!cleaned || cleaned.startsWith('@')) return '';
  return cleaned.replace(LSP_DEDUP_PREFIX_RE, '').trim().toLowerCase();
}

/**
 * Merge LSP symbols ahead of regex symbols, deduplicating equivalent entries.
 * @param {string[]} lspSymbols
 * @param {string[]} regexSymbols
 * @param {number} maxSymbols
 * @returns {string[]}
 */
function mergeLspAndRegexSymbols(lspSymbols, regexSymbols, maxSymbols) {
  /** @type {string[]} */
  const merged = [];
  const exactSeen = new Set();
  const lspNames = new Set();

  for (const sym of lspSymbols) {
    if (merged.length >= maxSymbols) break;
    const cleaned = String(sym || '').trim();
    if (!cleaned) continue;
    const exactKey = cleaned.toLowerCase();
    if (exactSeen.has(exactKey)) continue;
    exactSeen.add(exactKey);
    const dedupName = getSymbolDedupName(cleaned);
    if (dedupName) lspNames.add(dedupName);
    merged.push(cleaned);
  }

  for (const sym of regexSymbols) {
    if (merged.length >= maxSymbols) break;
    const cleaned = String(sym || '').trim();
    if (!cleaned) continue;
    const exactKey = cleaned.toLowerCase();
    if (exactSeen.has(exactKey)) continue;
    const dedupName = getSymbolDedupName(cleaned);
    if (dedupName && lspNames.has(dedupName)) continue;
    exactSeen.add(exactKey);
    merged.push(cleaned);
  }

  return merged;
}

/**
 * Enrich the top-ranked supported files using `lspManager.query({ filePath, action: 'symbols' })`.
 * Any error or timeout silently falls back to the file's regex symbols.
 * @param {Array<{ path: string, language: string, score: number, symbols: string[], symbolSource: string, lines: number }>} ranked
 * @param {object} options
 * @param {string} options.root
 * @param {any} options.lspManager
 * @param {Record<string, any> | null} options.serverMap
 * @param {number} options.maxFiles
 * @param {number} options.lspMaxFiles
 * @param {number} options.lspTimeoutMs
 * @param {number} options.maxSymbolsPerFile
 * @returns {Promise<void>}
 */
async function enrichRankedFilesWithLsp(ranked, {
  root,
  lspManager,
  serverMap,
  maxFiles,
  lspMaxFiles,
  lspTimeoutMs,
  maxSymbolsPerFile
}) {
  /** @type {Array<{ path: string, symbols: string[], symbolSource: string }>} */
  const targets = [];
  const searchLimit = Math.min(ranked.length, maxFiles);

  for (let i = 0; i < searchLimit && targets.length < lspMaxFiles; i += 1) {
    const file = ranked[i];
    const ext = extname(file.path).toLowerCase();
    const serverKey = LSP_EXT_TO_SERVER_KEY[ext];
    if (!serverKey) continue;
    if (serverMap && !serverMap[serverKey]) continue;
    targets.push(file);
  }

  if (targets.length === 0) return;

  await Promise.all(targets.map(async (file) => {
    try {
      const response = await withTimeout(
        lspManager.query({ filePath: resolve(root, file.path), action: 'symbols' }),
        lspTimeoutMs
      );
      if (!response || response.ok !== true || !Array.isArray(response.result)) return;

      const lspSymbols = normalizeLspSymbols(response.result, maxSymbolsPerFile);
      if (lspSymbols.length === 0) return;

      file.symbols = mergeLspAndRegexSymbols(lspSymbols, file.symbols, maxSymbolsPerFile);
      file.symbolSource = 'lsp+regex';
    } catch {
      // Gracefully fall back to regex symbols on any LSP error or timeout.
    }
  }));
}

/**
 * Format a repo map result into compact Markdown honoring `maxTokens` and `maxFiles`.
 *
 * @param {{ root?: string, fileCount?: number, totalFilesScanned?: number, lspEnrichedCount?: number, truncated?: boolean, files?: Array<{ path: string, language: string, score?: number, symbols?: string[], symbolSource?: string, lines?: number }> }} result
 * @param {{ maxTokens?: number, maxFiles?: number, includeScore?: boolean }} [options]
 * @returns {string}
 */
export function formatRepoMapMarkdown(result, options = {}) {
  const built = buildBudgetedMarkdown(result, options);
  return built.markdown;
}

/**
 * Internal helper returning budgeted markdown plus the exact included files slice and token estimate.
 * @param {any} result
 * @param {{ maxTokens?: number, maxFiles?: number, includeScore?: boolean }} [options]
 * @returns {{ markdown: string, files: any[], truncated: boolean, estimatedTokens: number, lspEnrichedCount: number }}
 */
function buildBudgetedMarkdown(result, options = {}) {
  const maxTokens = clampInt(options.maxTokens, DEFAULT_MAX_TOKENS, MIN_MAX_TOKENS, MAX_MAX_TOKENS);
  const maxFiles = clampInt(options.maxFiles, DEFAULT_MAX_FILES, MIN_MAX_FILES, MAX_MAX_FILES);
  const includeScore = Boolean(options.includeScore);

  const allFiles = Array.isArray(result?.files) ? result.files : [];
  const rootLabel = result?.root ? basename(String(result.root)) || String(result.root) : 'workspace';
  const totalScanned = Number(result?.totalFilesScanned) || allFiles.length;
  const upstreamTruncated = Boolean(result?.truncated);
  const fallbackLspCount = Math.max(0, Math.floor(Number(result?.lspEnrichedCount) || 0));

  const headerLine = `# Repo Map: ${rootLabel}`;
  const hasSymbolSources = allFiles.some((f) => typeof f?.symbolSource === 'string');
  const countLspEnriched = (filesList) => {
    if (hasSymbolSources) {
      return filesList.filter((f) => f?.symbolSource === 'lsp+regex').length;
    }
    return fallbackLspCount;
  };
  const buildText = (lines, filesList, truncatedFlag) => {
    const lspCount = countLspEnriched(filesList);
    const lspNote = lspCount > 0 ? `, lspEnriched: ${lspCount}` : '';
    const summaryLine = `Files: ${filesList.length}/${totalScanned}${lspNote}${truncatedFlag ? ' (truncated)' : ''}`;
    return [headerLine, summaryLine, '', ...lines].join('\n');
  };

  /** @type {string[]} */
  const bodyLines = [];
  /** @type {any[]} */
  const includedFiles = [];
  let truncated = upstreamTruncated;

  const limit = Math.min(allFiles.length, maxFiles);
  if (allFiles.length > maxFiles) {
    truncated = true;
  }

  for (let i = 0; i < limit; i += 1) {
    const file = allFiles[i];
    const fullSymbols = Array.isArray(file.symbols) ? file.symbols : [];
    const candidateLine = formatFileLine(file, fullSymbols, includeScore);
    const candidateText = buildText([...bodyLines, candidateLine], [...includedFiles, file], truncated || i + 1 < allFiles.length);

    if (estimateTextTokens(candidateText) <= maxTokens) {
      bodyLines.push(candidateLine);
      includedFiles.push(file);
      continue;
    }

    // Try fitting a trimmed symbol slice before stopping
    let fitted = false;
    for (let symCount = Math.min(fullSymbols.length - 1, 6); symCount >= 0; symCount -= 1) {
      const trimmedSymbols = fullSymbols.slice(0, symCount);
      const trimmedLine = formatFileLine(file, trimmedSymbols, includeScore);
      const trimmedFile = { ...file, symbols: trimmedSymbols };
      const trimmedText = buildText([...bodyLines, trimmedLine], [...includedFiles, trimmedFile], true);
      if (estimateTextTokens(trimmedText) <= maxTokens) {
        bodyLines.push(trimmedLine);
        includedFiles.push(trimmedFile);
        fitted = true;
        break;
      }
    }
    truncated = true;
    if (!fitted) break;
    // After needing truncation to fit one file, stop adding further files.
    break;
  }

  const finalTruncated = truncated || includedFiles.length < allFiles.length;
  const markdown = buildText(bodyLines, includedFiles, finalTruncated);
  const estimatedTokens = estimateTextTokens(markdown);
  const lspEnrichedCount = countLspEnriched(includedFiles);

  return {
    markdown,
    files: includedFiles,
    truncated: finalTruncated,
    estimatedTokens,
    lspEnrichedCount
  };
}

/**
 * Clear cached repo maps globally or for a specific workspace root.
 * @param {string} [workspaceRoot]
 */
export function clearRepoMapCache(workspaceRoot) {
  if (!workspaceRoot) {
    repoMapCache.clear();
    return;
  }
  const targetKey = normalizePathKey(workspaceRoot);
  for (const [key, entry] of repoMapCache.entries()) {
    if (entry.rootKey === targetKey) {
      repoMapCache.delete(key);
    }
  }
}

/**
 * Insert or refresh an entry in the bounded LRU-style cache.
 * @param {string} cacheKey
 * @param {{ rootKey: string, value: any, expiresAt: number, signature: string }} entry
 */
function setCacheEntry(cacheKey, entry) {
  if (repoMapCache.has(cacheKey)) {
    repoMapCache.delete(cacheKey);
  } else if (repoMapCache.size >= CACHE_MAX_ENTRIES) {
    const oldestKey = repoMapCache.keys().next().value;
    if (oldestKey !== undefined) {
      repoMapCache.delete(oldestKey);
    }
  }
  repoMapCache.set(cacheKey, entry);
}

/**
 * Build a ranked, token-budgeted Repository Map for a workspace or subpath.
 *
 * @param {object} [options]
 * @param {string} [options.workspaceRoot]
 * @param {string} [options.subpath]
 * @param {string} [options.focusQuery]
 * @param {number} [options.maxTokens=1600]
 * @param {number} [options.maxFiles=60]
 * @param {number} [options.maxScanFiles=4000]
 * @param {number} [options.maxDepth=16]
 * @param {number} [options.maxSymbolsPerFile=24]
 * @param {any} [options.lspManager]
 * @param {boolean} [options.enrichWithLsp]
 * @param {number} [options.lspMaxFiles=6]
 * @param {number} [options.lspTimeoutMs=1500]
 * @returns {Promise<{
 *   root: string,
 *   generatedAt: string,
 *   cached: boolean,
 *   fileCount: number,
 *   totalFilesScanned: number,
 *   lspEnrichedCount: number,
 *   truncated: boolean,
 *   estimatedTokens: number,
 *   files: Array<{ path: string, language: string, score: number, symbols: string[], symbolSource: string, lines: number }>,
 *   markdown: string
 * }>}
 */
export async function buildRepoMap(options = {}) {
  const workspaceRoot = options.workspaceRoot || process.cwd();
  const subpath = options.subpath ?? '';
  const focusQuery = typeof options.focusQuery === 'string' ? options.focusQuery.trim() : '';
  const maxTokens = clampInt(options.maxTokens, DEFAULT_MAX_TOKENS, MIN_MAX_TOKENS, MAX_MAX_TOKENS);
  const maxFiles = clampInt(options.maxFiles, DEFAULT_MAX_FILES, MIN_MAX_FILES, MAX_MAX_FILES);
  const maxScanFiles = clampInt(options.maxScanFiles, DEFAULT_MAX_SCAN_FILES, 1, 20_000);
  const maxDepth = clampInt(options.maxDepth, DEFAULT_MAX_DEPTH, 0, 64);
  const maxSymbolsPerFile = clampInt(options.maxSymbolsPerFile, DEFAULT_MAX_SYMBOLS_PER_FILE, 1, 100);
  const lspManager = options.lspManager && typeof options.lspManager === 'object' ? options.lspManager : null;
  const enrichWithLsp = lspManager !== null && options.enrichWithLsp !== false;
  const lspMaxFiles = clampInt(options.lspMaxFiles, DEFAULT_LSP_MAX_FILES, MIN_LSP_MAX_FILES, MAX_LSP_MAX_FILES);
  const lspTimeoutMs = clampInt(options.lspTimeoutMs, DEFAULT_LSP_TIMEOUT_MS, MIN_LSP_TIMEOUT_MS, MAX_LSP_TIMEOUT_MS);

  const { root, scanRoot, subpathPosix } = await validateAndResolveScanRoot(workspaceRoot, subpath);
  const rootKey = normalizePathKey(root);
  const { active: lspActive, serverMap: lspServerMap } = resolveLspAvailability(lspManager, enrichWithLsp);
  const cacheKey = JSON.stringify([rootKey, subpathPosix, focusQuery, maxTokens, maxFiles, maxScanFiles, maxDepth, lspActive]);
  const signature = await computeDirectorySignature(scanRoot, root);
  const now = Date.now();

  const cached = repoMapCache.get(cacheKey);
  if (cached && cached.expiresAt > now && cached.signature === signature) {
    // Refresh LRU order
    repoMapCache.delete(cacheKey);
    repoMapCache.set(cacheKey, cached);
    return {
      ...cached.value,
      cached: true
    };
  }

  const isGitignored = await loadLocalGitignoreMatcher(root);
  /** @type {Array<{ path: string, name: string, stem: string, language: string, symbols: string[], references: string[], lines: number, depth: number }>} */
  const records = [];
  let totalFilesScanned = 0;
  let scanTruncated = false;

  const walk = async (dirPath, depth) => {
    if (depth > maxDepth || totalFilesScanned >= maxScanFiles) {
      if (totalFilesScanned >= maxScanFiles) scanTruncated = true;
      return;
    }

    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    // Deterministic walk order
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (totalFilesScanned >= maxScanFiles) {
        scanTruncated = true;
        return;
      }

      const name = entry.name;
      // Skip hidden dotfiles/dirs (and never follow symlinks)
      if (name.startsWith('.') || entry.isSymbolicLink()) continue;

      const absPath = join(dirPath, name);
      const relPosix = toPosix(relative(root, absPath));

      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(name)) continue;
        if (isGitignored(relPosix, name, true)) continue;
        await walk(absPath, depth + 1);
        continue;
      }

      if (!entry.isFile()) continue;
      if (isGitignored(relPosix, name, false)) continue;

      const lowerName = name.toLowerCase();
      if (SKIPPED_EXACT_FILES.has(lowerName) || SKIPPED_FILE_NAME_RE.test(lowerName)) continue;

      const ext = extname(lowerName);
      if (!EXTENSION_LANGUAGE_MAP.has(ext)) continue;

      totalFilesScanned += 1;

      let fileInfo;
      try {
        fileInfo = await stat(absPath);
      } catch {
        continue;
      }
      if (!fileInfo.isFile() || fileInfo.size > MAX_FILE_BYTES) continue;

      let content;
      try {
        content = await readFile(absPath, 'utf8');
      } catch {
        continue;
      }

      const extracted = extractFileSymbols(content, absPath, { maxSymbolsPerFile });

      // Skip generic non-MyBatis XML files so enterprise repos aren't flooded with pom/logback configs.
      if (ext === '.xml' && extracted.language !== 'mybatis-xml') continue;

      records.push({
        path: relPosix,
        name,
        stem: basename(name, extname(name)),
        language: extracted.language,
        symbols: extracted.symbols,
        references: extracted.references,
        lines: extracted.lines,
        depth
      });
    }
  };

  await walk(scanRoot, 0);

  const ranked = rankFileRecords(records, focusQuery);
  if (lspActive && lspManager) {
    await enrichRankedFilesWithLsp(ranked, {
      root,
      lspManager,
      serverMap: lspServerMap,
      maxFiles,
      lspMaxFiles,
      lspTimeoutMs,
      maxSymbolsPerFile
    });
  }

  const budgeted = buildBudgetedMarkdown(
    {
      root: scanRoot,
      totalFilesScanned,
      truncated: scanTruncated,
      files: ranked
    },
    { maxTokens, maxFiles }
  );

  const result = {
    root: scanRoot,
    generatedAt: new Date().toISOString(),
    cached: false,
    fileCount: budgeted.files.length,
    totalFilesScanned,
    lspEnrichedCount: budgeted.lspEnrichedCount,
    truncated: budgeted.truncated,
    estimatedTokens: budgeted.estimatedTokens,
    files: budgeted.files,
    markdown: budgeted.markdown
  };

  setCacheEntry(cacheKey, {
    rootKey,
    value: result,
    expiresAt: now + CACHE_TTL_MS,
    signature
  });

  return result;
}
