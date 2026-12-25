import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { createPathHelpers } from './core.js';
import { createApplyPatchTool } from './apply-patch.js';

const execFileAsync = promisify(execFile);

const MAX_GLOB_RESULTS = 300;
const MAX_GLOB_SCANNED_ENTRIES = 50_000;
const MAX_GIT_OUTPUT = 256 * 1024;
const DEFAULT_GIT_LOG_LIMIT = 15;
const MAX_GIT_LOG_LIMIT = 100;
const DEFAULT_RG_MAX_RESULTS = 100;
const MAX_RG_MAX_RESULTS = 500;
const MAX_RG_CONTEXT_LINES = 10;

export const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.agent-data',
  '.agent-uploads',
  'target',
  'dist',
  'build',
  'out',
  '.next',
  'coverage',
  '__pycache__',
  '.venv',
  '.gradle',
  '.idea',
  '.mvn'
]);

const PROTECTED_INTERNAL_DIRS = new Set([
  '.git',
  '.agent-data',
  '.agent-uploads'
]);

const CRITICAL_TOP_LEVEL_DIRS = new Set([
  '.git',
  '.agent-data',
  '.agent-uploads',
  'node_modules',
  'src'
]);

const ALLOWED_SHELLS = new Set([
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'cmd',
  'cmd.exe',
  'sh',
  'bash',
  '/bin/sh',
  '/bin/bash',
  '/usr/bin/bash',
  '/usr/bin/sh'
]);

/**
 * Return the first path segment matching a protected internal directory (case-insensitive), or `null`.
 * @param {string[]} lowerParts
 * @returns {string | null}
 */
function findProtectedSegment(lowerParts) {
  return lowerParts.find((part) => PROTECTED_INTERNAL_DIRS.has(part)) || null;
}

/** @type {string | null | undefined} */
let cachedRipgrepBinary;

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
    join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'cmd', 'git.exe'),
    'git'
  ].filter(Boolean);
  return candidates.find((candidate) => candidate === 'git' || existsSync(candidate)) || 'git';
}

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
 * Normalize a relative filesystem path to POSIX forward slashes.
 * @param {string} value
 * @returns {string}
 */
function toPosix(value) {
  return value.replace(/\\/g, '/');
}

/**
 * Reset the cached ripgrep binary path so the next lookup re-probes the system.
 */
export function resetRipgrepCache() {
  cachedRipgrepBinary = undefined;
}

/**
 * Probe whether a ripgrep executable responds cleanly to `--version`.
 * @param {string} candidate
 * @returns {boolean}
 */
function probeRipgrepCandidate(candidate) {
  try {
    const probe = spawnSync(candidate, ['--version'], {
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000
    });
    return !probe.error && probe.status === 0;
  } catch {
    return false;
  }
}

/**
 * Build prioritized absolute candidate paths for ripgrep across Windows, macOS, and Linux.
 * @returns {string[]}
 */
function getRipgrepCandidatePaths() {
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const candidates = [];

  if (process.env.Q_TOOLS_BIN) {
    candidates.push(join(process.env.Q_TOOLS_BIN, exe));
  }
  candidates.push(join(process.cwd(), 'tools-bin', exe));

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const userProfile = process.env.USERPROFILE || '';
    const chocoInstall = process.env.ChocolateyInstall || 'C:\\ProgramData\\chocolatey';

    const editorSubpaths = [
      ['resources', 'app', 'node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin', 'rg.exe'],
      ['resources', 'app', 'node_modules', '@vscode', 'ripgrep', 'bin', 'rg.exe']
    ];
    const editorRoots = [
      localAppData ? join(localAppData, 'Programs', 'Microsoft VS Code') : '',
      localAppData ? join(localAppData, 'Programs', 'Microsoft VS Code Insiders') : '',
      localAppData ? join(localAppData, 'Programs', 'cursor') : '',
      localAppData ? join(localAppData, 'Programs', 'Cursor') : '',
      localAppData ? join(localAppData, 'Programs', 'Windsurf') : '',
      localAppData ? join(localAppData, 'Programs', 'Antigravity') : '',
      join(programFiles, 'Microsoft VS Code'),
      join(programFiles, 'Microsoft VS Code Insiders'),
      join(programFiles, 'Cursor'),
      join(programFiles, 'Windsurf'),
      join(programFiles, 'Antigravity'),
      join(programFilesX86, 'Microsoft VS Code')
    ].filter(Boolean);

    for (const rootDir of editorRoots) {
      for (const subpath of editorSubpaths) {
        candidates.push(join(rootDir, ...subpath));
      }
    }

    if (userProfile) {
      candidates.push(
        join(userProfile, 'scoop', 'shims', 'rg.exe'),
        join(userProfile, 'scoop', 'apps', 'ripgrep', 'current', 'rg.exe'),
        join(userProfile, '.cargo', 'bin', 'rg.exe')
      );
    }
    candidates.push(join(chocoInstall, 'bin', 'rg.exe'));
    if (localAppData) {
      candidates.push(join(localAppData, 'Microsoft', 'WinGet', 'Links', 'rg.exe'));
    }
  } else {
    const home = process.env.HOME || '';
    candidates.push(
      '/opt/homebrew/bin/rg',
      '/usr/local/bin/rg',
      '/usr/bin/rg'
    );
    if (home) {
      candidates.push(join(home, '.cargo', 'bin', 'rg'));
    }
    const macBundles = [
      '/Applications/Visual Studio Code.app',
      '/Applications/Visual Studio Code - Insiders.app',
      '/Applications/Cursor.app',
      '/Applications/Windsurf.app',
      '/Applications/Antigravity.app'
    ];
    for (const app of macBundles) {
      candidates.push(
        join(app, 'Contents', 'Resources', 'app', 'node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin', 'rg'),
        join(app, 'Contents', 'Resources', 'app', 'node_modules', '@vscode', 'ripgrep', 'bin', 'rg')
      );
    }
    const linuxDirs = [
      '/usr/share/code',
      '/usr/share/cursor',
      '/usr/share/windsurf',
      '/usr/share/antigravity'
    ];
    for (const dir of linuxDirs) {
      candidates.push(
        join(dir, 'resources', 'app', 'node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin', 'rg'),
        join(dir, 'resources', 'app', 'node_modules', '@vscode', 'ripgrep', 'bin', 'rg')
      );
    }
  }

  const seen = new Set();
  const unique = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

/**
 * Find and cache the ripgrep (`rg`) binary path by checking `PATH` first, then standard
 * tool/editor bundled locations (`tools-bin`, `Q_TOOLS_BIN`, VS Code/Cursor/Windsurf/Antigravity,
 * Scoop, Chocolatey, WinGet, Homebrew, etc.).
 * Returns the resolved path (or `'rg'`) if available, otherwise `null`.
 * @returns {string | null}
 */
export function findRipgrepBinary() {
  if (cachedRipgrepBinary !== undefined) {
    return cachedRipgrepBinary;
  }

  if (probeRipgrepCandidate('rg')) {
    const locator = process.platform === 'win32' ? 'where.exe' : 'which';
    try {
      const located = spawnSync(locator, ['rg'], {
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000
      });
      if (!located.error && located.status === 0 && located.stdout) {
        const firstLine = located.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
        if (firstLine && existsSync(firstLine)) {
          cachedRipgrepBinary = firstLine;
          return cachedRipgrepBinary;
        }
      }
    } catch {
      // Fall back to bare 'rg' since --version already succeeded.
    }

    cachedRipgrepBinary = 'rg';
    return cachedRipgrepBinary;
  }

  for (const candidate of getRipgrepCandidatePaths()) {
    if (existsSync(candidate) && probeRipgrepCandidate(candidate)) {
      cachedRipgrepBinary = candidate;
      return cachedRipgrepBinary;
    }
  }

  cachedRipgrepBinary = null;
  return null;
}

/**
 * Decode a ripgrep JSON text/bytes field safely.
 * @param {{ text?: string, bytes?: string } | undefined} field
 * @returns {string}
 */
function decodeRgField(field) {
  if (!field) return '';
  if (typeof field.text === 'string') return field.text;
  if (typeof field.bytes === 'string') {
    return Buffer.from(field.bytes, 'base64').toString('utf8');
  }
  return '';
}

/**
 * Search files inside `workspaceRoot` using ripgrep (`rg --json`).
 * Returns an array of structured match objects, or `null` if `rg` is unavailable.
 *
 * Each match has shape:
 * `{ path, line, column, text, submatches, contextBefore, contextAfter }`.
 *
 * @param {string} workspaceRoot
 * @param {string} query
 * @param {{ regex?: boolean, glob?: string, maxResults?: number, contextLines?: number, maxCountPerFile?: number, maxFilesize?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<Array<{ path: string, line: number, column: number, text: string, submatches: Array<{ start: number, end: number, text: string }>, contextBefore: string[], contextAfter: string[] }> | null>}
 */
export async function searchWithRipgrep(
  workspaceRoot,
  query,
  {
    regex = false,
    glob,
    maxResults = DEFAULT_RG_MAX_RESULTS,
    contextLines = 0,
    maxCountPerFile,
    maxFilesize,
    signal
  } = {}
) {
  const rgBinary = findRipgrepBinary();
  if (!rgBinary) return null;

  if (typeof query !== 'string' || !query.length) {
    return [];
  }
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Ripgrep search aborted.');
  }

  const root = resolve(workspaceRoot || process.cwd());
  const effectiveMax = Math.min(Math.max(Math.floor(Number(maxResults) || DEFAULT_RG_MAX_RESULTS), 1), MAX_RG_MAX_RESULTS);
  const effectiveContext = Math.min(Math.max(Math.floor(Number(contextLines) || 0), 0), MAX_RG_CONTEXT_LINES);

  const args = [
    '--json',
    '--no-heading',
    '--color', 'never',
    '--smart-case'
  ];
  for (const dir of DEFAULT_IGNORED_DIRS) {
    args.push('--glob', `!${dir}/**`);
  }

  if (!regex) {
    args.push('--fixed-strings');
  }
  if (typeof glob === 'string' && glob.trim()) {
    args.push('--glob', glob.trim());
  }
  if (effectiveContext > 0) {
    args.push('--context', String(effectiveContext));
  }
  if (Number.isFinite(Number(maxCountPerFile)) && Number(maxCountPerFile) >= 1) {
    args.push('--max-count', String(Math.floor(Number(maxCountPerFile))));
  }
  if (typeof maxFilesize === 'string' && /^\d+[KMG]?$/i.test(maxFilesize.trim())) {
    args.push('--max-filesize', maxFilesize.trim());
  }

  args.push('--', query, '.');

  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawn(rgBinary, args, {
        cwd: root,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        cachedRipgrepBinary = null;
        resolvePromise(null);
        return;
      }
      rejectPromise(error);
      return;
    }

    const matches = [];
    /** @type {Map<string, Array<{ line: number, text: string }>>} */
    const beforeBufferByFile = new Map();
    /** @type {Map<string, any>} */
    const lastMatchByFile = new Map();
    const stdoutDecoder = new StringDecoder('utf8');
    let remainder = '';
    let stderr = '';
    let settled = false;
    let stoppedEarly = false;

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const stopChild = () => {
      if (stoppedEarly) return;
      stoppedEarly = true;
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    };

    const onAbort = () => {
      stopChild();
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(signal.reason instanceof Error ? signal.reason : new Error('Ripgrep search aborted.'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleJsonLine = (rawLine) => {
      if (!rawLine) return;
      let event;
      try {
        event = JSON.parse(rawLine);
      } catch {
        return;
      }

      if (event.type === 'context' && effectiveContext > 0) {
        const relPath = decodeRgField(event.data?.path);
        const lineNum = Number(event.data?.line_number) || 0;
        const lineText = decodeRgField(event.data?.lines).replace(/\r?\n$/, '');
        const lastMatch = lastMatchByFile.get(relPath);
        if (lastMatch && lineNum > lastMatch.line && lineNum <= lastMatch.line + effectiveContext) {
          lastMatch.contextAfter.push(lineText);
        } else {
          let buf = beforeBufferByFile.get(relPath);
          if (!buf) {
            buf = [];
            beforeBufferByFile.set(relPath, buf);
          }
          buf.push({ line: lineNum, text: lineText });
          if (buf.length > effectiveContext) {
            buf.shift();
          }
        }
        return;
      }

      if (event.type === 'match') {
        if (matches.length >= effectiveMax) {
          stopChild();
          return;
        }
        const relPath = decodeRgField(event.data?.path);
        const lineNum = Number(event.data?.line_number) || 0;
        const lineText = decodeRgField(event.data?.lines).replace(/\r?\n$/, '');
        const submatches = Array.isArray(event.data?.submatches)
          ? event.data.submatches.map((sm) => ({
            start: Number(sm.start) || 0,
            end: Number(sm.end) || 0,
            text: decodeRgField(sm.match)
          }))
          : [];
        const column = submatches.length > 0 ? submatches[0].start + 1 : 1;

        const beforeBuf = beforeBufferByFile.get(relPath) || [];
        const contextBefore = effectiveContext > 0
          ? beforeBuf.filter((item) => item.line >= lineNum - effectiveContext && item.line < lineNum).map((item) => item.text)
          : [];
        beforeBufferByFile.delete(relPath);

        const matchRecord = {
          path: relPath,
          line: lineNum,
          column,
          text: lineText,
          submatches,
          contextBefore,
          contextAfter: []
        };
        matches.push(matchRecord);
        lastMatchByFile.set(relPath, matchRecord);

        if (matches.length >= effectiveMax) {
          stopChild();
        }
      }
    };

    child.stdout?.on('data', (chunk) => {
      if (stoppedEarly) return;
      remainder += Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk);
      let newlineIdx = remainder.indexOf('\n');
      while (newlineIdx >= 0 && !stoppedEarly) {
        const line = remainder.slice(0, newlineIdx).trim();
        remainder = remainder.slice(newlineIdx + 1);
        handleJsonLine(line);
        newlineIdx = remainder.indexOf('\n');
      }
    });

    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString('utf8');
      }
    });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error?.code === 'ENOENT') {
        cachedRipgrepBinary = null;
        resolvePromise(null);
        return;
      }
      rejectPromise(error);
    });

    child.on('close', (code) => {
      if (settled) return;
      if (!stoppedEarly) {
        remainder += stdoutDecoder.end();
        let newlineIdx = remainder.indexOf('\n');
        while (newlineIdx >= 0 && !stoppedEarly) {
          const line = remainder.slice(0, newlineIdx).trim();
          remainder = remainder.slice(newlineIdx + 1);
          handleJsonLine(line);
          newlineIdx = remainder.indexOf('\n');
        }
        if (remainder.trim() && !stoppedEarly) {
          handleJsonLine(remainder.trim());
        }
      }
      settled = true;
      cleanup();
      // Exit code 0 = matches found, 1 = no matches, stoppedEarly = hit maxResults cap.
      if (stoppedEarly || code === 0 || code === 1) {
        resolvePromise(matches);
        return;
      }
      rejectPromise(new Error(stderr.trim() || `ripgrep exited with code ${code}`));
    });
  });
}

/**
 * Split a `{a,b,{c,d}}` brace body at top-level commas.
 * @param {string} body
 * @returns {string[]}
 */
function splitBraceAlternatives(body) {
  const parts = [];
  let current = '';
  let depth = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '{') {
      depth += 1;
      current += ch;
    } else if (ch === '}') {
      depth -= 1;
      current += ch;
    } else if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

/**
 * Convert a glob fragment supporting `**`, `*`, `?`, and nested `{a,b}` into a regex source string.
 * @param {string} pattern
 * @returns {string}
 */
function globSegmentToRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // Handle `**/` (zero or more directory segments) and `/**` (anything beneath).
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
    if (ch === '{') {
      let depth = 1;
      let j = i + 1;
      while (j < pattern.length && depth > 0) {
        if (pattern[j] === '{') depth += 1;
        else if (pattern[j] === '}') depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        const body = pattern.slice(i + 1, j - 1);
        const alternatives = splitBraceAlternatives(body).map((alt) => globSegmentToRegex(alt));
        out += `(?:${alternatives.join('|')})`;
        i = j - 1;
        continue;
      }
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
 * Compile a glob pattern into a RegExp matched against workspace/base-relative POSIX paths.
 * @param {string} rawPattern
 * @returns {RegExp}
 */
function compileGlob(rawPattern) {
  const normalized = toPosix(String(rawPattern || '').trim()).replace(/^\.\//, '');
  if (!normalized) {
    throw new Error('pattern must be a non-empty string.');
  }
  const flags = process.platform === 'win32' ? 'i' : '';
  return new RegExp(`^${globSegmentToRegex(normalized)}$`, flags);
}

/**
 * Validate a Git branch name strictly, rejecting leading `-`, option-like tokens, and invalid ref characters.
 * @param {string} name
 * @returns {string}
 */
function validateBranchName(name) {
  if (typeof name !== 'string') {
    throw new Error('Branch name must be a string.');
  }
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('Branch name cannot be empty.');
  }
  if (trimmed.startsWith('-')) {
    throw new Error('Branch name must not start with "-".');
  }
  if (trimmed.length > 200) {
    throw new Error('Branch name is too long (max 200 characters).');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(trimmed)) {
    throw new Error('Branch name contains invalid characters.');
  }
  if (
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('@{') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed.endsWith('.lock') ||
    trimmed.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock'))
  ) {
    throw new Error(`Invalid Git branch name: ${trimmed}`);
  }
  return trimmed;
}

/**
 * Recursively compute the total byte size of a directory without following symlinks.
 * @param {string} dirPath
 * @returns {Promise<number>}
 */
async function computeDirectoryBytes(dirPath) {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const childPath = join(dirPath, entry.name);
    try {
      const info = await lstat(childPath);
      if (info.isDirectory() && !info.isSymbolicLink()) {
        total += await computeDirectoryBytes(childPath);
      } else {
        total += info.size;
      }
    } catch {
      // Ignore unreadable entries during size estimation.
    }
  }
  return total;
}

/**
 * Resolve the nearest existing ancestor directory via `realpath` to guard against symlink escapes.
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
 * Create the coding tool pack:
 * `apply_patch`, `glob`, `delete_file`, `move_file`, `start_background_command`, `process_status`,
 * `process_input`, `process_kill`, `list_processes`, `git_log`, `git_blame`,
 * `git_branch`, `git_stage`, `git_commit`.
 *
 * @param {{ workspaceRoot?: string, processManager?: any, gitPath?: string }} [options]
 */
export function createCodingPack({
  workspaceRoot = process.cwd(),
  processManager,
  gitPath
} = {}) {
  const { workspace, resolveFilePath, displayPath } = createPathHelpers(workspaceRoot);
  const gitExecutable = resolveGitExecutable(gitPath);

  /**
   * Resolve a path and strictly enforce containment inside `workspaceRoot`
   * (both lexically and against symlink escapes via `realpath`).
   * @param {string} inputPath
   * @param {{ allowRoot?: boolean }} [options]
   * @returns {Promise<string>}
   */
  const resolveInsideWorkspace = async (inputPath, { allowRoot = false } = {}) => {
    const resolved = resolveFilePath(inputPath);
    if (!isPathInside(workspace, resolved)) {
      throw new Error(`Path escapes workspace root: ${inputPath}`);
    }
    const rel = relative(workspace, resolved);
    if (!allowRoot && !rel) {
      throw new Error('Operation on the workspace root directory is not allowed.');
    }

    const realWorkspace = await resolveNearestRealpath(workspace);
    const realTargetAncestor = await resolveNearestRealpath(rel ? dirname(resolved) : resolved);
    if (realWorkspace && realTargetAncestor && !isPathInside(realWorkspace, realTargetAncestor)) {
      throw new Error(`Path escapes workspace root via symlink: ${inputPath}`);
    }
    return resolved;
  };

  /**
   * Convert a validated workspace path into a safe POSIX relative path for Git arguments.
   * @param {string} targetPath
   * @returns {string}
   */
  const toGitRelPath = (targetPath) => {
    const rel = relative(workspace, targetPath);
    return rel ? toPosix(rel) : '.';
  };

  /**
   * Execute Git with `execFile` (zero shell invocation) strictly inside `workspace`.
   * @param {string[]} args
   * @param {any} [ctx]
   */
  const runGit = async (args, ctx = {}) => {
    try {
      const result = await execFileAsync(gitExecutable, args, {
        cwd: workspace,
        timeout: 30_000,
        maxBuffer: MAX_GIT_OUTPUT,
        windowsHide: true,
        signal: ctx?.signal
      });
      return { ok: true, stdout: result.stdout || '', stderr: result.stderr || '' };
    } catch (error) {
      const stderr = error?.code === 'ENOENT'
        ? '找不到 git.exe。请重启启动服务的终端，或在 .env 中设置 GIT_PATH=C:\\Program Files\\Git\\cmd\\git.exe。'
        : (error?.stderr || error?.message || String(error));
      return {
        ok: false,
        code: error?.code ?? 1,
        stdout: error?.stdout || '',
        stderr
      };
    }
  };

  const requireProcessManager = () => {
    if (!processManager) {
      return {
        content: 'Process manager is not configured for this runtime.',
        details: { ok: false, code: 'PROCESS_MANAGER_UNAVAILABLE' },
        isError: true
      };
    }
    return null;
  };

  return [
    createApplyPatchTool({ workspaceRoot: workspace }),
    {
      name: 'glob',
      label: 'Glob Files',
      description: 'Find files matching a glob pattern (**, *, ?, {a,b}) inside the workspace, skipping default build/cache/internal directories (e.g. .git, node_modules, target, dist, build) by default (max 300 results).',
      promptSnippet: 'glob: Match workspace file paths using **, *, ?, {a,b} (capped at 300 results).',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern relative to directory (e.g. "src/**/*.js" or "*.{js,mjs}").' },
          directory: { type: 'string', description: 'Base directory inside workspace (default: ".").' },
          maxResults: { type: 'number', description: 'Maximum matches to return (default: 300, max: 300).' },
          includeIgnored: { type: 'boolean', description: 'Include .git, node_modules, .agent-data, .agent-uploads (default: false).' }
        },
        required: ['pattern'],
        additionalProperties: false
      },
      execute: async ({ pattern, directory = '.', maxResults = MAX_GLOB_RESULTS, includeIgnored = false }) => {
        const matcher = compileGlob(pattern);
        const baseDir = await resolveInsideWorkspace(directory, { allowRoot: true });
        const effectiveMax = Math.min(Math.max(Math.floor(Number(maxResults) || MAX_GLOB_RESULTS), 1), MAX_GLOB_RESULTS);

        const matches = [];
        let scanned = 0;
        let truncated = false;

        const walk = async (currentDir) => {
          if (matches.length >= effectiveMax || scanned >= MAX_GLOB_SCANNED_ENTRIES) {
            truncated = true;
            return;
          }
          let entries;
          try {
            entries = await readdir(currentDir, { withFileTypes: true });
          } catch {
            return;
          }
          entries.sort((a, b) => a.name.localeCompare(b.name));
          for (const entry of entries) {
            if (matches.length >= effectiveMax || scanned >= MAX_GLOB_SCANNED_ENTRIES) {
              truncated = true;
              return;
            }
            scanned += 1;
            const fullPath = join(currentDir, entry.name);
            if (entry.isDirectory()) {
              if (!includeIgnored && DEFAULT_IGNORED_DIRS.has(entry.name)) {
                continue;
              }
              if (entry.isSymbolicLink()) {
                continue;
              }
              await walk(fullPath);
              continue;
            }
            const relToBase = toPosix(relative(baseDir, fullPath));
            if (matcher.test(relToBase)) {
              matches.push(displayPath(fullPath));
            }
          }
        };

        await walk(baseDir);
        return {
          content: matches.length
            ? `${matches.join('\n')}${truncated ? `\n[truncated at ${matches.length} results]` : ''}`
            : `No files matched pattern "${pattern}" in ${displayPath(baseDir) || '.'}.`,
          details: {
            directory: displayPath(baseDir) || '.',
            pattern,
            matches,
            count: matches.length,
            scannedEntries: scanned,
            truncated
          },
          isError: false
        };
      }
    },
    {
      name: 'delete_file',
      label: 'Delete File',
      description: 'Safely delete a file inside the workspace. Refuses deleting the workspace root and requires recursive=true for non-critical directories.',
      promptSnippet: 'delete_file: Safely delete a workspace file (or non-critical dir with recursive: true).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path inside the workspace to delete.' },
          recursive: { type: 'boolean', description: 'Allow deleting a non-critical directory recursively (default: false).' }
        },
        required: ['path'],
        additionalProperties: false
      },
      execute: async ({ path: filePath, recursive = false }) => {
        const target = await resolveInsideWorkspace(filePath, { allowRoot: false });
        const shownPath = displayPath(target);
        const relParts = toPosix(relative(workspace, target)).split('/').filter(Boolean);
        const lowerParts = relParts.map((part) => part.toLowerCase());
        const protectedSeg = findProtectedSegment(lowerParts);
        if (protectedSeg) {
          return {
            content: `Refusing to delete protected path inside ${protectedSeg}: ${shownPath}`,
            details: { path: shownPath, critical: true, protectedDir: protectedSeg },
            isError: true
          };
        }

        let info;
        try {
          info = await lstat(target);
        } catch (error) {
          if (error?.code === 'ENOENT') {
            return {
              content: `Path does not exist: ${shownPath}`,
              details: { path: shownPath, code: 'ENOENT' },
              isError: true
            };
          }
          throw error;
        }

        if (info.isDirectory() && !info.isSymbolicLink()) {
          if (!recursive) {
            return {
              content: `Refusing to delete directory without recursive=true: ${shownPath}`,
              details: { path: shownPath, type: 'directory' },
              isError: true
            };
          }
          const topName = lowerParts[0] || '';
          if (lowerParts.length === 1 && CRITICAL_TOP_LEVEL_DIRS.has(topName)) {
            return {
              content: `Refusing to recursively delete critical directory: ${shownPath}`,
              details: { path: shownPath, type: 'directory', critical: true },
              isError: true
            };
          }
          const previousBytes = await computeDirectoryBytes(target);
          await rm(target, { recursive: true, force: false });
          return {
            content: `Deleted directory ${shownPath} (${previousBytes} bytes).`,
            details: { path: shownPath, type: 'directory', recursive: true, previousBytes, ok: true },
            isError: false
          };
        }

        const previousBytes = info.size;
        await unlink(target);
        const type = info.isSymbolicLink() ? 'symlink' : 'file';
        return {
          content: `Deleted ${type} ${shownPath} (${previousBytes} bytes).`,
          details: { path: shownPath, type, previousBytes, ok: true },
          isError: false
        };
      }
    },
    {
      name: 'move_file',
      label: 'Move File',
      description: 'Safely move or rename a file or directory strictly inside the workspace (overwrite=false by default, creates destination parent directories).',
      promptSnippet: 'move_file: Safely rename/move a file or directory inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Source path inside workspace.' },
          to: { type: 'string', description: 'Destination path inside workspace.' },
          overwrite: { type: 'boolean', description: 'Allow overwriting an existing destination file (default: false).' }
        },
        required: ['from', 'to'],
        additionalProperties: false
      },
      execute: async ({ from, to, overwrite = false }) => {
        const source = await resolveInsideWorkspace(from, { allowRoot: false });
        const dest = await resolveInsideWorkspace(to, { allowRoot: false });
        const shownFrom = displayPath(source);
        const shownTo = displayPath(dest);
        const srcLowerParts = toPosix(relative(workspace, source)).split('/').filter(Boolean).map((p) => p.toLowerCase());
        const destLowerParts = toPosix(relative(workspace, dest)).split('/').filter(Boolean).map((p) => p.toLowerCase());
        const srcProtected = findProtectedSegment(srcLowerParts);
        if (srcProtected) {
          return {
            content: `Refusing to move protected path inside ${srcProtected}: ${shownFrom}`,
            details: { from: shownFrom, to: shownTo, critical: true, protectedDir: srcProtected },
            isError: true
          };
        }
        const destProtected = findProtectedSegment(destLowerParts);
        if (destProtected) {
          return {
            content: `Refusing to move into protected directory ${destProtected}: ${shownTo}`,
            details: { from: shownFrom, to: shownTo, critical: true, protectedDir: destProtected },
            isError: true
          };
        }

        let srcInfo;
        try {
          srcInfo = await lstat(source);
        } catch (error) {
          if (error?.code === 'ENOENT') {
            return {
              content: `Source path does not exist: ${shownFrom}`,
              details: { from: shownFrom, to: shownTo, code: 'ENOENT' },
              isError: true
            };
          }
          throw error;
        }

        if (srcInfo.isDirectory() && !srcInfo.isSymbolicLink() && srcLowerParts.length === 1 && CRITICAL_TOP_LEVEL_DIRS.has(srcLowerParts[0])) {
          return {
            content: `Refusing to move critical directory: ${shownFrom}`,
            details: { from: shownFrom, to: shownTo, type: 'directory', critical: true },
            isError: true
          };
        }

        if (source === dest) {
          return {
            content: `Source and destination are identical: ${shownFrom}`,
            details: { from: shownFrom, to: shownTo, moved: false, ok: true },
            isError: false
          };
        }

        if (srcInfo.isDirectory() && isPathInside(source, dest)) {
          return {
            content: `Cannot move directory into itself: ${shownFrom} -> ${shownTo}`,
            details: { from: shownFrom, to: shownTo },
            isError: true
          };
        }

        const isWinCaseOnlyRename = process.platform === 'win32' && source.toLowerCase() === dest.toLowerCase();
        if (!isWinCaseOnlyRename) {
          let destInfo = null;
          try {
            destInfo = await lstat(dest);
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }
          if (destInfo) {
            if (!overwrite) {
              return {
                content: `Destination already exists (set overwrite=true to replace a file): ${shownTo}`,
                details: { from: shownFrom, to: shownTo, code: 'EEXIST' },
                isError: true
              };
            }
            if (destInfo.isDirectory() && !destInfo.isSymbolicLink()) {
              return {
                content: `Refusing to overwrite an existing directory: ${shownTo}`,
                details: { from: shownFrom, to: shownTo, code: 'EISDIR' },
                isError: true
              };
            }
          }
        }

        await mkdir(dirname(dest), { recursive: true });
        await rename(source, dest);
        return {
          content: `Moved ${shownFrom} -> ${shownTo}.`,
          details: { from: shownFrom, to: shownTo, overwrite: Boolean(overwrite), moved: true, ok: true },
          isError: false
        };
      }
    },
    {
      name: 'start_background_command',
      label: 'Start Background Command',
      description: 'Start a long-running shell command in the background inside the workspace and return its process ID and summary.',
      promptSnippet: 'start_background_command: Spawn a managed background command inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute in the background.' },
          cwd: { type: 'string', description: 'Working directory inside workspace (default: ".").' },
          label: { type: 'string', description: 'Optional human-readable label.' },
          shell: { type: 'string', description: 'Optional shell override.' }
        },
        required: ['command'],
        additionalProperties: false
      },
      execute: async ({ command, cwd = '.', label, shell }) => {
        const unavailable = requireProcessManager();
        if (unavailable) return unavailable;

        let validatedShell;
        if (shell !== undefined && shell !== null && shell !== '') {
          const trimmedShell = typeof shell === 'string' ? shell.trim() : '';
          if (!trimmedShell || !ALLOWED_SHELLS.has(trimmedShell.toLowerCase())) {
            return {
              content: `Disallowed shell override: ${String(shell)}. Allowed shells: ${[...ALLOWED_SHELLS].join(', ')}`,
              details: { ok: false, code: 'DISALLOWED_SHELL', shell },
              isError: true
            };
          }
          validatedShell = trimmedShell;
        }

        const targetCwd = await resolveInsideWorkspace(cwd, { allowRoot: true });
        const summary = processManager.start({ command, cwd: targetCwd, label, shell: validatedShell });
        return {
          content: `Started background process ${summary.id} (pid=${summary.pid ?? 'unknown'}, status=${summary.status}).`,
          details: summary,
          isError: false
        };
      }
    },
    {
      name: 'process_status',
      label: 'Process Status',
      description: 'Inspect status and recent log tail for a managed background process.',
      promptSnippet: 'process_status: Check status and recent stdout/stderr log tail for a background process.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Background process ID (e.g. proc_a1b2c3d4).' },
          tailBytes: { type: 'number', description: 'Number of trailing log bytes to return (default: 16384).' }
        },
        required: ['id'],
        additionalProperties: false
      },
      execute: async ({ id, tailBytes = 16384 }) => {
        const unavailable = requireProcessManager();
        if (unavailable) return unavailable;

        if (typeof id !== 'string' || !id.trim()) {
          return { content: 'id must be a non-empty string.', details: null, isError: true };
        }
        const status = processManager.getStatus(id.trim(), { tailBytes });
        if (!status) {
          return {
            content: `Process not found: ${id}`,
            details: { id },
            isError: true
          };
        }

        const header = [
          `id=${status.id}`,
          `status=${status.status}`,
          `pid=${status.pid ?? 'none'}`,
          `exitCode=${status.exitCode ?? 'none'}`,
          status.signal ? `signal=${status.signal}` : null
        ].filter(Boolean).join(' ');
        const body = status.logs ? `\n${status.logs}` : '\n(no output yet)';
        const note = status.truncated ? '\n[logs truncated]' : '';
        return {
          content: `${header}${body}${note}`,
          details: status,
          isError: false
        };
      }
    },
    {
      name: 'process_input',
      label: 'Process Input',
      description: 'Send text to the stdin of a running background process.',
      promptSnippet: 'process_input: Write text to stdin of a running background process.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Background process ID.' },
          text: { type: 'string', description: 'Text to send to stdin.' },
          appendNewline: { type: 'boolean', description: 'Append a trailing newline (default: true).' }
        },
        required: ['id', 'text'],
        additionalProperties: false
      },
      execute: async ({ id, text, appendNewline = true }) => {
        const unavailable = requireProcessManager();
        if (unavailable) return unavailable;

        const result = await processManager.sendInput(id, text, { appendNewline });
        return {
          content: `Sent ${result.bytesWritten} bytes to ${result.id}.`,
          details: result,
          isError: false
        };
      }
    },
    {
      name: 'process_kill',
      label: 'Kill Process',
      description: 'Stop a running background process cleanly (process tree termination on Windows).',
      promptSnippet: 'process_kill: Terminate a managed background process by ID.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Background process ID.' }
        },
        required: ['id'],
        additionalProperties: false
      },
      execute: async ({ id }) => {
        const unavailable = requireProcessManager();
        if (unavailable) return unavailable;

        if (typeof id !== 'string' || !id.trim()) {
          return { content: 'id must be a non-empty string.', details: null, isError: true };
        }
        const summary = await processManager.kill(id.trim());
        if (!summary) {
          return {
            content: `Process not found: ${id}`,
            details: { id },
            isError: true
          };
        }
        return {
          content: `Process ${summary.id} status=${summary.status} (exitCode=${summary.exitCode ?? 'none'}).`,
          details: summary,
          isError: false
        };
      }
    },
    {
      name: 'list_processes',
      label: 'List Processes',
      description: 'List all tracked background processes and their current status.',
      promptSnippet: 'list_processes: List all managed background processes.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      execute: async () => {
        const unavailable = requireProcessManager();
        if (unavailable) return unavailable;

        const processes = processManager.list();
        const content = processes.length
          ? processes.map((p) => `${p.id} [${p.status}] pid=${p.pid ?? 'none'} ${p.label ? `(${p.label}) ` : ''}${p.command}`).join('\n')
          : 'No background processes.';
        return {
          content,
          details: { processes, count: processes.length },
          isError: false
        };
      }
    },
    {
      name: 'git_log',
      label: 'Git Log',
      description: 'Show recent Git commits inside the workspace (default 15, max 100), optionally filtered to a path.',
      promptSnippet: 'git_log: View recent Git commits (safe execFile, optional limit and path).',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Number of commits to return (default: 15, max: 100).' },
          path: { type: 'string', description: 'Optional file or directory path inside workspace.' }
        },
        additionalProperties: false
      },
      execute: async ({ limit = DEFAULT_GIT_LOG_LIMIT, path: filePath } = {}, ctx) => {
        const effectiveLimit = Math.min(Math.max(Math.floor(Number(limit) || DEFAULT_GIT_LOG_LIMIT), 1), MAX_GIT_LOG_LIMIT);
        const args = [
          'log',
          '-n', String(effectiveLimit),
          '--date=iso-strict',
          '--pretty=format:%H%x1f%h%x1f%an%x1f%ad%x1f%s%x1e'
        ];
        if (filePath !== undefined) {
          const target = await resolveInsideWorkspace(filePath, { allowRoot: true });
          args.push('--', toGitRelPath(target));
        }

        const result = await runGit(args, ctx);
        if (!result.ok) {
          return {
            content: result.stderr.trim() || 'git log failed.',
            details: result,
            isError: true
          };
        }

        const commits = result.stdout
          .split('\x1e')
          .map((record) => record.trim())
          .filter(Boolean)
          .map((record) => {
            const [hash = '', shortHash = '', author = '', date = '', subject = ''] = record.split('\x1f');
            return { hash, shortHash, author, date, subject };
          });

        return {
          content: commits.length
            ? commits.map((c) => `${c.shortHash} ${c.date} ${c.author}: ${c.subject}`).join('\n')
            : '(no commits)',
          details: { commits, count: commits.length },
          isError: false
        };
      }
    },
    {
      name: 'git_blame',
      label: 'Git Blame',
      description: 'Run git blame on a file inside the workspace with optional 1-indexed line range.',
      promptSnippet: 'git_blame: Show line-by-line Git blame for a workspace file (optional startLine/endLine).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path inside workspace.' },
          startLine: { type: 'number', description: 'Optional 1-indexed start line.' },
          endLine: { type: 'number', description: 'Optional 1-indexed end line.' }
        },
        required: ['path'],
        additionalProperties: false
      },
      execute: async ({ path: filePath, startLine, endLine }, ctx) => {
        const target = await resolveInsideWorkspace(filePath, { allowRoot: false });
        const info = await lstat(target);
        if (!info.isFile()) {
          return {
            content: `git_blame requires a file path: ${displayPath(target)}`,
            details: { path: displayPath(target) },
            isError: true
          };
        }

        const args = ['blame'];
        const hasStart = startLine !== undefined && startLine !== null;
        const hasEnd = endLine !== undefined && endLine !== null;
        if (hasStart || hasEnd) {
          const start = hasStart ? Math.floor(Number(startLine)) : 1;
          if (!Number.isFinite(start) || start < 1) {
            return { content: 'startLine must be a positive integer.', details: { startLine }, isError: true };
          }
          if (hasEnd) {
            const end = Math.floor(Number(endLine));
            if (!Number.isFinite(end) || end < start) {
              return { content: 'endLine must be an integer >= startLine.', details: { startLine: start, endLine }, isError: true };
            }
            args.push('-L', `${start},${end}`);
          } else {
            args.push('-L', `${start},+200`);
          }
        }
        args.push('--', toGitRelPath(target));

        const result = await runGit(args, ctx);
        if (!result.ok) {
          return {
            content: result.stderr.trim() || 'git blame failed.',
            details: result,
            isError: true
          };
        }
        return {
          content: result.stdout.trimEnd() || '(no blame output)',
          details: { path: displayPath(target), output: result.stdout },
          isError: false
        };
      }
    },
    {
      name: 'git_branch',
      label: 'Git Branch',
      description: 'List, create, or switch Git branches safely inside the workspace (validates branch names strictly and rejects leading "-").',
      promptSnippet: 'git_branch: Safely list, create, or switch Git branches.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'create', 'switch'], description: 'Branch action (default: "list").' },
          name: { type: 'string', description: 'Branch name (required for "create" and "switch").' }
        },
        additionalProperties: false
      },
      execute: async ({ action = 'list', name } = {}, ctx) => {
        if (action === 'list') {
          const result = await runGit(['branch', '--list', '-vv'], ctx);
          if (!result.ok) {
            return { content: result.stderr.trim() || 'git branch failed.', details: result, isError: true };
          }
          const lines = result.stdout.split(/\r?\n/).filter((line) => line.trim());
          const branches = lines.map((line) => {
            const current = line.startsWith('*');
            const clean = line.slice(2).trim();
            const branchName = clean.split(/\s+/)[0] || '';
            return { name: branchName, current, raw: line };
          });
          return {
            content: result.stdout.trimEnd() || '(no branches)',
            details: { branches, current: branches.find((b) => b.current)?.name || null },
            isError: false
          };
        }

        if (action !== 'create' && action !== 'switch') {
          return {
            content: `Unsupported git_branch action: ${action}. Use "list", "create", or "switch".`,
            details: { action },
            isError: true
          };
        }

        const branchName = validateBranchName(name);
        const args = action === 'create'
          ? ['branch', '--', branchName]
          : ['switch', '--', branchName];

        const result = await runGit(args, ctx);
        if (!result.ok) {
          return {
            content: result.stderr.trim() || `git ${args[0]} failed.`,
            details: result,
            isError: true
          };
        }

        const summary = action === 'create'
          ? `Created branch ${branchName}.`
          : `Switched to branch ${branchName}.`;
        return {
          content: result.stdout.trim() || result.stderr.trim() || summary,
          details: { action, branch: branchName, ok: true },
          isError: false
        };
      }
    },
    {
      name: 'git_stage',
      label: 'Git Stage',
      description: 'Stage or unstage validated workspace paths using safe execFile git add/reset.',
      promptSnippet: 'git_stage: Stage (or unstage) validated workspace file paths.',
      parameters: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Non-empty array of workspace paths to stage or unstage.'
          },
          action: {
            type: 'string',
            enum: ['stage', 'unstage'],
            description: 'Whether to stage ("add") or unstage ("reset HEAD") paths (default: "stage").'
          }
        },
        required: ['paths'],
        additionalProperties: false
      },
      execute: async ({ paths, action = 'stage' }, ctx) => {
        if (!Array.isArray(paths) || paths.length === 0) {
          return { content: 'paths must be a non-empty array of strings.', details: null, isError: true };
        }
        if (action !== 'stage' && action !== 'unstage') {
          return { content: `Unsupported git_stage action: ${action}. Use "stage" or "unstage".`, details: { action }, isError: true };
        }

        const relPaths = [];
        for (const p of paths) {
          const target = await resolveInsideWorkspace(p, { allowRoot: true });
          relPaths.push(toGitRelPath(target));
        }

        const args = action === 'stage'
          ? ['add', '--', ...relPaths]
          : ['reset', 'HEAD', '--', ...relPaths];

        const result = await runGit(args, ctx);
        if (!result.ok) {
          return {
            content: result.stderr.trim() || `git ${args[0]} failed.`,
            details: result,
            isError: true
          };
        }
        return {
          content: `${action === 'stage' ? 'Staged' : 'Unstaged'} ${relPaths.length} path(s): ${relPaths.join(', ')}`,
          details: { action, paths: relPaths, ok: true },
          isError: false
        };
      }
    },
    {
      name: 'git_commit',
      label: 'Git Commit',
      description: 'Create a Git commit with a non-empty message using safe execFile (zero shell injection).',
      promptSnippet: 'git_commit: Commit staged changes with a non-empty message.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'Non-empty commit message.' }
        },
        required: ['message'],
        additionalProperties: false
      },
      execute: async ({ message }, ctx) => {
        if (typeof message !== 'string' || !message.trim()) {
          return {
            content: 'Commit message cannot be empty.',
            details: { ok: false },
            isError: true
          };
        }
        if (message.includes('\0')) {
          return {
            content: 'Commit message must not contain null bytes.',
            details: { ok: false },
            isError: true
          };
        }

        const result = await runGit(['commit', '-m', message], ctx);
        if (!result.ok) {
          return {
            content: (result.stderr || result.stdout).trim() || 'git commit failed.',
            details: result,
            isError: true
          };
        }
        return {
          content: result.stdout.trim() || 'Committed staged changes.',
          details: { ok: true, stdout: result.stdout, stderr: result.stderr },
          isError: false
        };
      }
    }
  ];
}
