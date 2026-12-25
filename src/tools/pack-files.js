import { appendFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CORE_MAX_WRITE_BYTES, createCoreTools, createPathHelpers } from './core.js';
import { DEFAULT_IGNORED_DIRS, searchWithRipgrep } from './pack-coding.js';

const execFileAsync = promisify(execFile);
const MAX_SEARCH_READ_BYTES = 120 * 1024;
const MAX_COMMAND_OUTPUT = 200 * 1024;

/**
 * Format a Date in local timezone (zh-CN style matching legacy behavior).
 * @param {Date} date
 * @returns {string}
 */
function formatLocalDate(date) {
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZoneName: 'short'
  }).format(date);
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
 * Load and compile basic top-level `.gitignore` rules from `root`.
 * Supports comments (`#`), blank lines, trailing `/` directory patterns,
 * leading `/` root-anchored patterns, `*.ext`, and simple wildcards.
 * @param {string} root
 * @returns {Promise<(relPosix: string, name: string, isDir: boolean) => boolean>}
 */
async function loadGitignoreMatcher(root) {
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
 * Create the files & git tool pack.
 * Includes `list_files`, `search_files`, `append_text_file`, `get_file_info`, `git_status`, `git_diff`,
 * plus optional legacy aliases `read_text_file` and `write_text_file` delegating to core `read` / `write`.
 *
 * @param {{ workspaceRoot?: string, gitPath?: string, includeLegacyAliases?: boolean, coreRead?: any, coreWrite?: any }} [options]
 */
export function createFilesPack({
  workspaceRoot = process.cwd(),
  gitPath,
  includeLegacyAliases = true,
  coreRead,
  coreWrite
} = {}) {
  const { workspace, resolveFilePath, displayPath } = createPathHelpers(workspaceRoot);
  const gitExecutable = resolveGitExecutable(gitPath);

  const runGit = async (args, directory = '.', ctx = {}) => {
    try {
      const result = await execFileAsync(gitExecutable, args, {
        cwd: resolveFilePath(directory),
        timeout: 30_000,
        maxBuffer: MAX_COMMAND_OUTPUT,
        windowsHide: true,
        signal: ctx?.signal
      });
      return { ok: true, stdout: result.stdout, stderr: result.stderr || '' };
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

  const searchDirectory = async (root, options = {}, ctx = {}) => {
    const results = [];
    let scannedFiles = 0;
    const maxResults = Math.min(Math.max(Number(options.maxResults) || 50, 1), 200);
    const maxFiles = Math.min(Math.max(Number(options.maxFiles) || 2000, 1), 10_000);
    const fileName = String(options.fileName || '').toLowerCase();
    const rawQuery = String(options.query || '');
    const query = rawQuery.toLowerCase();

    if (rawQuery && !fileName && existsSync(root)) {
      try {
        const fetchMax = Math.min(Math.max(maxResults * 4, 100), 500);
        const rgMatches = await searchWithRipgrep(root, rawQuery, {
          regex: false,
          maxResults: fetchMax,
          maxCountPerFile: 1,
          maxFilesize: `${Math.ceil(MAX_SEARCH_READ_BYTES / 1024)}K`,
          signal: ctx?.signal
        });
        if (Array.isArray(rgMatches)) {
          const seenFiles = new Set();
          for (const match of rgMatches) {
            const target = join(root, match.path);
            const shown = displayPath(target);
            const key = process.platform === 'win32' ? shown.toLowerCase() : shown;
            if (seenFiles.has(key)) continue;
            seenFiles.add(key);
            const lineText = String(match.text || '');
            const matchIdx = lineText.toLowerCase().indexOf(query);
            const snippetStart = matchIdx >= 0 ? Math.max(0, matchIdx - 60) : 0;
            results.push({
              path: shown,
              name: basename(match.path),
              snippet: lineText.slice(snippetStart, snippetStart + 180)
            });
            if (results.length >= maxResults) break;
          }
          return {
            root: displayPath(root),
            scannedFiles: seenFiles.size,
            results,
            limited: results.length >= maxResults || rgMatches.length >= fetchMax
          };
        }
      } catch (error) {
        if (ctx?.signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
          throw error;
        }
        // Fall back cleanly to pure-Node directory walk below.
      }
    }

    const isGitignored = await loadGitignoreMatcher(root);

    const walk = async (directory) => {
      if (results.length >= maxResults || scannedFiles >= maxFiles) return;
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (results.length >= maxResults || scannedFiles >= maxFiles) return;
        const target = join(directory, entry.name);
        const relPosix = relative(root, target).replace(/\\/g, '/');
        if (entry.isDirectory()) {
          if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
          if (isGitignored(relPosix, entry.name, true)) continue;
          await walk(target);
          continue;
        }
        if (isGitignored(relPosix, entry.name, false)) continue;
        scannedFiles += 1;
        if (fileName && !entry.name.toLowerCase().includes(fileName)) continue;
        if (!query) {
          results.push({ path: displayPath(target), name: entry.name });
          continue;
        }
        try {
          const info = await stat(target);
          if (info.size > MAX_SEARCH_READ_BYTES) continue;
          const content = await readFile(target, 'utf8');
          const position = content.toLowerCase().indexOf(query);
          if (position >= 0) {
            const start = Math.max(0, position - 60);
            results.push({
              path: displayPath(target),
              name: entry.name,
              snippet: content.slice(start, start + 180)
            });
          }
        } catch {
          // Skip binary or unreadable files.
        }
      }
    };

    await walk(root);
    return {
      root: displayPath(root),
      scannedFiles,
      results,
      limited: scannedFiles >= maxFiles || results.length >= maxResults
    };
  };

  const tools = [
    {
      name: 'list_files',
      label: 'List Files',
      description: 'List entries in any directory the operating system allows.',
      promptSnippet: 'list_files: List files and subdirectories in a directory.',
      parameters: {
        type: 'object',
        properties: { directory: { type: 'string' } },
        additionalProperties: false
      },
      execute: async ({ directory = '.' }) => {
        const target = resolveFilePath(directory);
        const entries = await readdir(target, { withFileTypes: true });
        return {
          directory: displayPath(target),
          entries: entries
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((entry) => ({
              name: entry.name,
              type: entry.isDirectory() ? 'directory' : 'file'
            }))
        };
      }
    },
    {
      name: 'search_files',
      label: 'Search Files',
      description: 'Recursively search file names or UTF-8 text content under a directory.',
      promptSnippet: 'search_files: Recursively search by fileName or UTF-8 content query.',
      parameters: {
        type: 'object',
        properties: {
          directory: { type: 'string' },
          fileName: { type: 'string' },
          query: { type: 'string' },
          maxResults: { type: 'number' },
          maxFiles: { type: 'number' }
        },
        additionalProperties: false
      },
      execute: ({ directory = '.', ...options }, ctx) => searchDirectory(resolveFilePath(directory), options, ctx)
    },
    {
      name: 'append_text_file',
      label: 'Append Text File',
      description: 'Append UTF-8 text to a file without replacing existing content.',
      promptSnippet: 'append_text_file: Append UTF-8 text to a file.',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string' },
          content: { type: 'string' }
        },
        required: ['filePath', 'content'],
        additionalProperties: false
      },
      execute: async ({ filePath, content }) => {
        const target = resolveFilePath(filePath);
        const bytes = Buffer.byteLength(content, 'utf8');
        if (bytes > CORE_MAX_WRITE_BYTES) {
          throw new Error(`文件太大，最多写入 ${CORE_MAX_WRITE_BYTES} 字节。`);
        }
        await mkdir(dirname(target), { recursive: true });
        await appendFile(target, content, 'utf8');
        return { filePath: displayPath(target), bytes, ok: true };
      }
    },
    {
      name: 'get_file_info',
      label: 'File Info',
      description: 'Get file or directory size, type, and timestamps.',
      promptSnippet: 'get_file_info: Get file/directory type, size, and local/UTC timestamps.',
      parameters: {
        type: 'object',
        properties: { filePath: { type: 'string' } },
        required: ['filePath'],
        additionalProperties: false
      },
      execute: async ({ filePath }) => {
        const target = resolveFilePath(filePath);
        const info = await stat(target);
        return {
          filePath: displayPath(target),
          type: info.isDirectory() ? 'directory' : 'file',
          size: info.size,
          createdAt: formatLocalDate(info.birthtime),
          modifiedAt: formatLocalDate(info.mtime),
          createdAtUtc: info.birthtime.toISOString(),
          modifiedAtUtc: info.mtime.toISOString()
        };
      }
    },
    {
      name: 'git_status',
      label: 'Git Status',
      description: 'Show the short Git status for a repository directory.',
      promptSnippet: 'git_status: Show short git status and branch info.',
      parameters: {
        type: 'object',
        properties: { directory: { type: 'string' } },
        additionalProperties: false
      },
      execute: ({ directory = '.' }, ctx) => runGit(['status', '--short', '--branch'], directory, ctx)
    },
    {
      name: 'git_diff',
      label: 'Git Diff',
      description: 'Show Git code differences for a repository.',
      promptSnippet: 'git_diff: Show unstaged or staged git diff.',
      parameters: {
        type: 'object',
        properties: {
          directory: { type: 'string' },
          filePath: { type: 'string' },
          staged: { type: 'boolean' }
        },
        additionalProperties: false
      },
      execute: ({ directory = '.', filePath, staged = false }, ctx) => (
        runGit(['diff', ...(staged ? ['--cached'] : []), ...(filePath ? ['--', filePath] : [])], directory, ctx)
      )
    }
  ];

  if (includeLegacyAliases) {
    let readDelegate = coreRead;
    let writeDelegate = coreWrite;
    if (!readDelegate || !writeDelegate) {
      const coreTools = createCoreTools({ workspaceRoot: workspace });
      readDelegate = readDelegate || coreTools.find((t) => t.name === 'read');
      writeDelegate = writeDelegate || coreTools.find((t) => t.name === 'write');
    }

    tools.push(
      {
        name: 'read_text_file',
        label: 'Read Text File (Alias)',
        description: 'Legacy alias for `read`: read a UTF-8 text file at any path the operating system allows.',
        parameters: {
          type: 'object',
          properties: { filePath: { type: 'string' } },
          required: ['filePath'],
          additionalProperties: false
        },
        execute: async ({ filePath }, ctx) => readDelegate.execute({ path: filePath }, ctx)
      },
      {
        name: 'write_text_file',
        label: 'Write Text File (Alias)',
        description: 'Legacy alias for `write`: overwrite a UTF-8 text file at any path where the process has permission.',
        parameters: {
          type: 'object',
          properties: {
            filePath: { type: 'string' },
            content: { type: 'string' }
          },
          required: ['filePath', 'content'],
          additionalProperties: false
        },
        execute: async ({ filePath, content }, ctx) => writeDelegate.execute({ path: filePath, content }, ctx)
      }
    );
  }

  return tools;
}
