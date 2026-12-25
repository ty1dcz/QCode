import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative as relativePath, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import {
  formatHeadTailBuffers,
  formattedTruncateText
} from '../core/output-truncation.js';

export const CORE_MAX_READ_BYTES = 24 * 1024;
export const CORE_DEFAULT_READ_LINES = 400;
export const CORE_MAX_READ_LINES = 2000;
export const CORE_MAX_WRITE_BYTES = 200 * 1024;
export const CORE_DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
export const CORE_MAX_COMMAND_OUTPUT_BYTES = 24 * 1024;
const CORE_COMMAND_HEAD_BYTES = 12 * 1024;
const CORE_COMMAND_TAIL_BYTES = 12 * 1024;

/**
 * Create shared workspace path helpers.
 * @param {string} [workspaceRoot]
 */
export function createPathHelpers(workspaceRoot = process.cwd()) {
  const workspace = resolve(workspaceRoot);

  /**
   * Resolve a relative path against the workspace root; preserve absolute paths.
   * @param {string} filePath
   * @returns {string}
   */
  const resolveFilePath = (filePath) => {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw new Error('path/filePath 不能为空。');
    }
    return isAbsolute(filePath) ? resolve(filePath) : resolve(workspace, filePath);
  };

  /**
   * Display a path relative to the workspace when inside it, otherwise return the absolute path.
   * @param {string} target
   * @returns {string}
   */
  const displayPath = (target) => {
    const shortPath = relativePath(workspace, target);
    return shortPath && !shortPath.startsWith('..') && !isAbsolute(shortPath) ? shortPath : target;
  };

  return { workspace, resolveFilePath, displayPath };
}

/**
 * Split UTF-8 file text into logical lines (without trailing empty line for trailing newline).
 * @param {string} text
 * @returns {string[]}
 */
function splitLines(text) {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (normalized.endsWith('\n')) lines.pop();
  return lines;
}

/**
 * Find all exact occurrences of `needle` inside `haystack`.
 * @param {string} haystack
 * @param {string} needle
 * @returns {number[]}
 */
function findAllOccurrences(haystack, needle) {
  const positions = [];
  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, cursor);
    if (index === -1) break;
    positions.push(index);
    cursor = index + 1;
  }
  return positions;
}

/**
 * Truncate a UTF-8 string so its byte length does not exceed `maxBytes`.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
function sliceUtf8Bytes(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  // Avoid cutting in the middle of a multi-byte UTF-8 character.
  while (end > 0 && (buf[end] & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Create a streaming buffer that retains only the first `headBytes` and last `tailBytes`
 * while tracking exact original byte and line counts for Codex-style truncation headers.
 * @param {number} [headBytes]
 * @param {number} [tailBytes]
 */
function createHeadTailState(headBytes = CORE_COMMAND_HEAD_BYTES, tailBytes = CORE_COMMAND_TAIL_BYTES) {
  return {
    headBytes,
    tailBytes,
    headChunks: [],
    headLen: 0,
    tailChunks: [],
    tailLen: 0,
    totalBytes: 0,
    newlineCount: 0,
    lastByte: -1,
    truncated: false
  };
}

/**
 * Compute exact logical line count from a streaming head+tail state.
 * @param {ReturnType<typeof createHeadTailState>} state
 * @returns {number}
 */
function getHeadTailLineCount(state) {
  if (state.totalBytes === 0) return 0;
  return state.newlineCount + 1 - (state.lastByte === 10 ? 1 : 0);
}

/**
 * Append a chunk to a head+tail streaming state without unbounded memory growth.
 * @param {ReturnType<typeof createHeadTailState>} state
 * @param {Buffer | string} chunk
 */
function appendHeadTail(state, chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
  if (!buf.length) return;
  state.totalBytes += buf.length;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 10) state.newlineCount += 1;
  }
  state.lastByte = buf[buf.length - 1];
  let offset = 0;

  if (state.headLen < state.headBytes) {
    const take = Math.min(state.headBytes - state.headLen, buf.length);
    state.headChunks.push(Buffer.from(buf.subarray(0, take)));
    state.headLen += take;
    offset = take;
  }

  if (offset < buf.length && state.tailBytes > 0) {
    const rest = buf.subarray(offset);
    state.tailChunks.push(Buffer.from(rest));
    state.tailLen += rest.length;
    if (state.tailLen > state.tailBytes) {
      state.truncated = true;
      let excess = state.tailLen - state.tailBytes;
      while (excess > 0 && state.tailChunks.length > 0) {
        const first = state.tailChunks[0];
        if (first.length <= excess) {
          state.tailChunks.shift();
          state.tailLen -= first.length;
          excess -= first.length;
        } else {
          state.tailChunks[0] = Buffer.from(first.subarray(excess));
          state.tailLen -= excess;
          excess = 0;
        }
      }
    }
  }
}

/**
 * Concatenate head and tail buffers captured in a head+tail state.
 * @param {ReturnType<typeof createHeadTailState>} state
 * @returns {{ headBuf: Buffer, tailBuf: Buffer, totalLines: number }}
 */
function getHeadTailBuffers(state) {
  const headBuf = state.headChunks.length === 1 ? state.headChunks[0] : Buffer.concat(state.headChunks, state.headLen);
  const tailBuf = state.tailChunks.length === 1 ? state.tailChunks[0] : Buffer.concat(state.tailChunks, state.tailLen);
  return { headBuf, tailBuf, totalLines: getHeadTailLineCount(state) };
}

/**
 * Materialize the UTF-8 string captured in a head+tail state using Codex-style truncation.
 * @param {ReturnType<typeof createHeadTailState>} state
 * @param {number} [maxBytes]
 */
function finalizeHeadTail(state, maxBytes = CORE_MAX_COMMAND_OUTPUT_BYTES) {
  const { headBuf, tailBuf, totalLines } = getHeadTailBuffers(state);
  return formatHeadTailBuffers(headBuf, tailBuf, state.totalBytes, totalLines, { maxBytes });
}

/**
 * Kill a spawned child process (and its tree on Windows when possible).
 * @param {import('node:child_process').ChildProcess} child
 */
function terminateProcess(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', () => {
        try { child.kill(); } catch { /* ignore */ }
      });
      killer.unref();
      return;
    } catch {
      // Fallback to direct kill below.
    }
  }
  try {
    child.kill('SIGTERM');
    const fallback = setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, 500);
    fallback.unref();
  } catch {
    try { child.kill(); } catch { /* ignore */ }
  }
}

/**
 * Create the 4 surgical pi core tools: `read`, `write`, `edit`, `run_command`.
 * @param {{ workspaceRoot?: string }} [options]
 */
export function createCoreTools({ workspaceRoot = process.cwd() } = {}) {
  const { workspace, resolveFilePath, displayPath } = createPathHelpers(workspaceRoot);

  const readTool = {
    name: 'read',
    label: 'Read File',
    description: 'Read a UTF-8 text file with 1-indexed line offset and line limit (default 400 lines, capped at 24 KB per call).',
    promptSnippet: 'read: Read a UTF-8 file using optional 1-indexed offset and limit (default 400 lines, 24 KB cap with continuation hint).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (relative to workspace or absolute).' },
        offset: { type: 'number', description: '1-indexed line number to start reading from (default: 1).' },
        limit: { type: 'number', description: 'Maximum number of lines to read (default: 400, max: 2000).' }
      },
      required: ['path'],
      additionalProperties: false
    },
    execute: async ({ path: filePath, offset = 1, limit = CORE_DEFAULT_READ_LINES }) => {
      const target = resolveFilePath(filePath);
      const info = await stat(target);
      if (!info.isFile()) {
        return {
          content: `只能读取文件，不能读取目录: ${displayPath(target)}`,
          details: { path: displayPath(target) },
          isError: true
        };
      }

      const rawText = await readFile(target, 'utf8');
      const lines = splitLines(rawText);
      const totalLines = lines.length;
      const shownPath = displayPath(target);

      if (totalLines === 0) {
        return {
          content: '',
          details: { path: shownPath, offset: 1, limit: 0, linesShown: 0, totalLines: 0, bytes: 0, truncated: false },
          isError: false
        };
      }

      const startLine = Math.max(1, Math.floor(Number(offset) || 1));
      const rawLimit = Number(limit);
      const effectiveLimit = Math.min(
        CORE_MAX_READ_LINES,
        Math.max(1, Math.floor(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : CORE_DEFAULT_READ_LINES))
      );

      if (startLine > totalLines) {
        return {
          content: `offset=${startLine} 超出文件总行数 (${totalLines}): ${shownPath}`,
          details: { path: shownPath, offset: startLine, totalLines },
          isError: true
        };
      }

      const maxEndIdx = Math.min(totalLines, startLine - 1 + effectiveLimit);
      const collected = [];
      let bytes = 0;
      let hitByteCap = false;

      for (let i = startLine - 1; i < maxEndIdx; i += 1) {
        const line = lines[i];
        const lineBytes = Buffer.byteLength(line, 'utf8') + (collected.length > 0 ? 1 : 0);
        if (collected.length > 0 && bytes + lineBytes > CORE_MAX_READ_BYTES) {
          hitByteCap = true;
          break;
        }
        if (collected.length === 0 && lineBytes > CORE_MAX_READ_BYTES) {
          collected.push(sliceUtf8Bytes(line, CORE_MAX_READ_BYTES));
          bytes = CORE_MAX_READ_BYTES;
          hitByteCap = true;
          break;
        }
        collected.push(line);
        bytes += lineBytes;
      }

      const linesShown = collected.length;
      const endLine = startLine + linesShown - 1;
      const hasMore = endLine < totalLines || hitByteCap;
      let content = collected.join('\n');

      if (hasMore) {
        const nextOffset = endLine + 1 <= totalLines ? endLine + 1 : endLine;
        const hint = endLine < totalLines
          ? `[Showing lines ${startLine}-${endLine} of ${totalLines}. Use offset=${nextOffset} to continue.]`
          : `[Line ${startLine} truncated at ${CORE_MAX_READ_BYTES} bytes of ${totalLines} total lines.]`;
        content = content ? `${content}\n\n${hint}` : hint;
      }

      return {
        content,
        details: {
          path: shownPath,
          offset: startLine,
          limit: effectiveLimit,
          linesShown,
          totalLines,
          bytes,
          truncated: hasMore
        },
        isError: false
      };
    }
  };

  const writeTool = {
    name: 'write',
    label: 'Write File',
    description: 'Create or overwrite a UTF-8 text file, creating parent directories recursively (200 KB cap).',
    promptSnippet: 'write: Create or overwrite a UTF-8 file (creates parent dirs, 200 KB max).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (relative to workspace or absolute). For new standalone outputs without a user-specified path, use outputs/<filename>.' },
        content: { type: 'string', description: 'Full UTF-8 content to write.' }
      },
      required: ['path', 'content'],
      additionalProperties: false
    },
    execute: async ({ path: filePath, content }) => {
      if (typeof content !== 'string') {
        return { content: 'content 必须是字符串。', details: null, isError: true };
      }
      const target = resolveFilePath(filePath);
      const shownPath = displayPath(target);
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > CORE_MAX_WRITE_BYTES) {
        return {
          content: `文件太大，最多写入 ${CORE_MAX_WRITE_BYTES} 字节（当前 ${bytes} 字节）。`,
          details: { path: shownPath, bytes, maxBytes: CORE_MAX_WRITE_BYTES },
          isError: true
        };
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, 'utf8');
      const lines = splitLines(content).length;
      return {
        content: `Wrote ${bytes} bytes (${lines} lines) to ${shownPath}.`,
        details: { path: shownPath, bytes, lines, ok: true },
        isError: false
      };
    }
  };

  const editTool = {
    name: 'edit',
    label: 'Edit File',
    description: 'Apply exact unique-match text replacement(s) to a file atomically. Accepts oldText/newText OR an edits[] array.',
    promptSnippet: 'edit: Exact unique-match replacement(s) using oldText/newText or atomic edits[] (never partially writes).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (relative to workspace or absolute).' },
        oldText: { type: 'string', description: 'Exact unique text to replace (single-edit mode).' },
        newText: { type: 'string', description: 'Replacement text (single-edit mode).' },
        edits: {
          type: 'array',
          description: 'Multiple non-overlapping exact unique replacements applied atomically.',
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
    },
    execute: async ({ path: filePath, oldText, newText, edits }) => {
      const target = resolveFilePath(filePath);
      const shownPath = displayPath(target);
      const hasSingle = oldText !== undefined || newText !== undefined;
      const hasArray = edits !== undefined;

      if (hasSingle && hasArray) {
        return {
          content: '请勿同时传入 oldText/newText 和 edits 数组。',
          details: { path: shownPath },
          isError: true
        };
      }

      /** @type {Array<{ oldText: string, newText: string }>} */
      let editList;
      if (hasArray) {
        if (!Array.isArray(edits) || edits.length === 0) {
          return {
            content: 'edits 必须是非空数组。',
            details: { path: shownPath },
            isError: true
          };
        }
        editList = edits;
      } else if (hasSingle) {
        editList = [{ oldText, newText }];
      } else {
        return {
          content: '必须提供 oldText/newText 或 edits 数组。',
          details: { path: shownPath },
          isError: true
        };
      }

      const info = await stat(target);
      if (!info.isFile()) {
        return {
          content: `只能编辑文件，不能编辑目录: ${shownPath}`,
          details: { path: shownPath },
          isError: true
        };
      }

      const original = await readFile(target, 'utf8');

      const matchEdits = (haystack, list, normalizeLf) => {
        const found = [];
        for (let i = 0; i < list.length; i += 1) {
          const entry = list[i];
          if (!entry || typeof entry.oldText !== 'string' || entry.oldText.length === 0) {
            return { error: `Edit #${i + 1}: oldText 必须是非空字符串。`, details: { path: shownPath, editIndex: i } };
          }
          if (typeof entry.newText !== 'string') {
            return { error: `Edit #${i + 1}: newText 必须是字符串。`, details: { path: shownPath, editIndex: i } };
          }
          const needle = normalizeLf ? entry.oldText.replace(/\r\n/g, '\n') : entry.oldText;
          const replacement = normalizeLf ? entry.newText.replace(/\r\n/g, '\n') : entry.newText;
          const positions = findAllOccurrences(haystack, needle);
          if (positions.length === 0) {
            return {
              error: `Edit #${i + 1} failed: oldText not found in ${shownPath}. No changes were written.`,
              details: { path: shownPath, editIndex: i, matchCount: 0 },
              retryableLf: true
            };
          }
          if (positions.length > 1) {
            return {
              error: `Edit #${i + 1} failed: oldText matched ${positions.length} times in ${shownPath}; it must be unique. No changes were written.`,
              details: { path: shownPath, editIndex: i, matchCount: positions.length }
            };
          }
          const start = positions[0];
          found.push({
            editIndex: i,
            start,
            end: start + needle.length,
            oldText: needle,
            newText: replacement
          });
        }
        return { matches: found };
      };

      let useLfMode = false;
      let matchResult = matchEdits(original, editList, false);
      if (matchResult.error && matchResult.retryableLf && original.includes('\r\n')) {
        const originalLf = original.replace(/\r\n/g, '\n');
        const lfResult = matchEdits(originalLf, editList, true);
        if (!lfResult.error) {
          useLfMode = true;
          matchResult = lfResult;
        }
      }

      if (matchResult.error) {
        return {
          content: matchResult.error,
          details: matchResult.details,
          isError: true
        };
      }

      const matches = matchResult.matches;

      // Check for overlaps before applying any replacement.
      const sortedAsc = [...matches].sort((a, b) => a.start - b.start);
      for (let i = 1; i < sortedAsc.length; i += 1) {
        const prev = sortedAsc[i - 1];
        const curr = sortedAsc[i];
        if (curr.start < prev.end) {
          return {
            content: `Overlapping edits detected between edit #${prev.editIndex + 1} and edit #${curr.editIndex + 1} in ${shownPath}. No changes were written.`,
            details: { path: shownPath, conflict: [prev.editIndex, curr.editIndex] },
            isError: true
          };
        }
      }

      // Apply replacements from end to start to keep offsets valid.
      let updated = useLfMode ? original.replace(/\r\n/g, '\n') : original;
      for (let i = sortedAsc.length - 1; i >= 0; i -= 1) {
        const m = sortedAsc[i];
        updated = updated.slice(0, m.start) + m.newText + updated.slice(m.end);
      }
      if (useLfMode) {
        updated = updated.replace(/\n/g, '\r\n');
      }

      const bytesAfter = Buffer.byteLength(updated, 'utf8');
      if (bytesAfter > CORE_MAX_WRITE_BYTES) {
        return {
          content: `编辑后文件超过上限 ${CORE_MAX_WRITE_BYTES} 字节（当前 ${bytesAfter} 字节）。未写入任何修改。`,
          details: { path: shownPath, bytesAfter, maxBytes: CORE_MAX_WRITE_BYTES },
          isError: true
        };
      }

      await writeFile(target, updated, 'utf8');
      return {
        content: `Edited ${shownPath}: applied ${sortedAsc.length} replacement(s).`,
        details: {
          path: shownPath,
          editsApplied: sortedAsc.length,
          bytesBefore: Buffer.byteLength(original, 'utf8'),
          bytesAfter
        },
        isError: false
      };
    }
  };

  const isWin = process.platform === 'win32';
  const runCommandTool = {
    name: 'run_command',
    label: 'Run Command',
    description: isWin
      ? 'Run a shell command (PowerShell on Windows; prefer npm.cmd/npx.cmd over npm/npx to avoid ExecutionPolicy blocking .ps1 shims) with streaming updates, timeout, and abort support.'
      : 'Run a shell command (PowerShell on Windows, sh otherwise) with streaming updates, timeout, and abort support.',
    promptSnippet: isWin
      ? 'run_command: Run a PowerShell command (prefer npm.cmd/npx.cmd over npm/npx) with timeout and AbortSignal support.'
      : 'run_command: Run a PowerShell/sh command with timeout and AbortSignal support.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: isWin
            ? 'PowerShell command to execute (prefer npm.cmd/npx.cmd/pnpm.cmd/yarn.cmd over bare .ps1 shims).'
            : 'Shell command to execute.'
        },
        directory: { type: 'string', description: 'Working directory (default: workspace root).' },
        timeoutMs: { type: 'number', description: 'Timeout in milliseconds (default: 30000).' }
      },
      required: ['command'],
      additionalProperties: false
    },
    execute: async ({ command, directory, timeoutMs = CORE_DEFAULT_COMMAND_TIMEOUT_MS }, ctx = {}) => {
      if (typeof command !== 'string' || !command.trim()) {
        return { content: 'command 不能为空。', details: { ok: false, exitCode: 1 }, isError: true };
      }

      const cwd = directory ? resolveFilePath(directory) : (ctx?.cwd ? resolve(ctx.cwd) : workspace);
      const effectiveTimeout = Math.min(Math.max(Number(timeoutMs) || CORE_DEFAULT_COMMAND_TIMEOUT_MS, 100), 300_000);
      const signal = ctx?.signal;
      const onUpdate = typeof ctx?.onUpdate === 'function' ? ctx.onUpdate : null;

      if (signal?.aborted) {
        return {
          content: 'Command aborted before execution.',
          details: { ok: false, exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true },
          isError: true
        };
      }

      const shell = isWin ? 'powershell.exe' : 'sh';
      const psUtf8Prefix =
        'try{$u=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=$u;$OutputEncoding=$u}catch{}';
      const wrappedPsCommand = isWin
        ? (/^\s*#/.test(command) ? `${psUtf8Prefix}\n${command}` : `${psUtf8Prefix}; ${command}`)
        : command;
      const shellArgs = isWin
        ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', wrappedPsCommand]
        : ['-c', command];

      return new Promise((resolvePromise) => {
        const stdoutState = createHeadTailState(CORE_COMMAND_HEAD_BYTES, CORE_COMMAND_TAIL_BYTES);
        const stderrState = createHeadTailState(CORE_COMMAND_HEAD_BYTES, CORE_COMMAND_TAIL_BYTES);
        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        let timedOut = false;
        let aborted = false;
        let settled = false;

        let child;
        try {
          child = spawn(shell, shellArgs, {
            cwd,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe']
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          resolvePromise({
            content: message,
            details: { ok: false, exitCode: 1, stdout: '', stderr: message, timedOut: false, aborted: false },
            isError: true
          });
          return;
        }

        const finish = (exitCode, spawnError) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);

          const stdoutRes = finalizeHeadTail(stdoutState, CORE_MAX_COMMAND_OUTPUT_BYTES);
          const stderrRes = finalizeHeadTail(stderrState, CORE_MAX_COMMAND_OUTPUT_BYTES);
          const spawnErrorMsg = spawnError
            ? (spawnError instanceof Error ? spawnError.message : String(spawnError))
            : '';

          let stderr = stderrRes.text;
          if (spawnErrorMsg) {
            stderr = stderr ? `${stderr}\n${spawnErrorMsg}` : spawnErrorMsg;
          }
          const stdout = stdoutRes.text;
          const ok = !spawnError && !timedOut && !aborted && exitCode === 0;
          const hasStdout = stdoutState.totalBytes > 0;
          const hasStderr = stderrState.totalBytes > 0 || Boolean(spawnErrorMsg);

          let body = '';
          let combinedTruncated = false;

          if (!stdoutRes.truncated && !stderrRes.truncated) {
            const bodyParts = [];
            if (stdout) bodyParts.push(stdout.trimEnd());
            if (stderr) bodyParts.push(`[stderr]\n${stderr.trimEnd()}`);
            const rawBody = bodyParts.join('\n');
            const trunc = formattedTruncateText(rawBody, { maxBytes: CORE_MAX_COMMAND_OUTPUT_BYTES });
            body = trunc.text;
            combinedTruncated = trunc.truncated;
          } else if (hasStdout && !hasStderr) {
            body = stdoutRes.text.trimEnd();
            combinedTruncated = stdoutRes.truncated;
          } else if (!hasStdout && hasStderr) {
            const prefix = '[stderr]\n';
            const prefixBytes = Buffer.byteLength(prefix, 'utf8');
            if (stderrState.truncated && !spawnErrorMsg) {
              const { headBuf, tailBuf, totalLines } = getHeadTailBuffers(stderrState);
              const res = formatHeadTailBuffers(headBuf, tailBuf, stderrState.totalBytes, totalLines, {
                maxBytes: CORE_MAX_COMMAND_OUTPUT_BYTES - prefixBytes
              });
              body = `${prefix}${res.text.trimEnd()}`;
              combinedTruncated = res.truncated;
            } else {
              const trunc = formattedTruncateText(`${prefix}${stderr.trimEnd()}`, { maxBytes: CORE_MAX_COMMAND_OUTPUT_BYTES });
              body = trunc.text;
              combinedTruncated = trunc.truncated;
            }
          } else {
            // Both streams have output and at least one overflowed during streaming:
            // format a single warning header spanning stdout head through stderr tail.
            const stdoutBufs = getHeadTailBuffers(stdoutState);
            const stderrBufs = getHeadTailBuffers(stderrState);
            const sep = Buffer.from('\n[stderr]\n', 'utf8');
            const stderrTail = stderrState.truncated
              ? stderrBufs.tailBuf
              : Buffer.concat([stderrBufs.headBuf, stderrBufs.tailBuf]);
            const tailParts = [];
            if (!stderrState.truncated && stdoutBufs.tailBuf.length > 0 && stderrTail.length < CORE_COMMAND_TAIL_BYTES) {
              const room = CORE_COMMAND_TAIL_BYTES - stderrTail.length;
              tailParts.push(stdoutBufs.tailBuf.subarray(Math.max(0, stdoutBufs.tailBuf.length - room)));
            }
            tailParts.push(sep, stderrTail);
            if (spawnErrorMsg) tailParts.push(Buffer.from(`\n${spawnErrorMsg}`, 'utf8'));
            const combinedTail = Buffer.concat(tailParts);
            const extraBytes = sep.length + (spawnErrorMsg ? Buffer.byteLength(`\n${spawnErrorMsg}`, 'utf8') : 0);
            const totalCombinedBytes = stdoutState.totalBytes + stderrState.totalBytes + extraBytes;
            const stderrExtraLines = spawnErrorMsg ? (spawnErrorMsg.match(/\n/g)?.length ?? 0) + 1 : 0;
            const totalCombinedLines = stdoutBufs.totalLines + 1 + stderrBufs.totalLines + stderrExtraLines;
            const res = formatHeadTailBuffers(
              stdoutBufs.headBuf,
              combinedTail,
              totalCombinedBytes,
              totalCombinedLines,
              { maxBytes: CORE_MAX_COMMAND_OUTPUT_BYTES }
            );
            body = res.text;
            combinedTruncated = res.truncated;
          }

          const parts = [];
          if (body) parts.push(body);
          if (aborted) parts.push(`[aborted after signal]`);
          if (timedOut) parts.push(`[timed out after ${effectiveTimeout}ms]`);
          if (exitCode !== 0 && exitCode !== null) parts.push(`[exit code: ${exitCode}]`);

          resolvePromise({
            content: parts.join('\n') || (ok ? '(no output)' : `[exit code: ${exitCode ?? 1}]`),
            details: {
              ok,
              exitCode: exitCode ?? (ok ? 0 : 1),
              stdout,
              stderr,
              timedOut,
              aborted,
              truncated: stdoutRes.truncated || stderrRes.truncated || combinedTruncated
            },
            isError: !ok
          });
        };

        const onAbort = () => {
          aborted = true;
          terminateProcess(child);
        };

        const timer = setTimeout(() => {
          timedOut = true;
          terminateProcess(child);
        }, effectiveTimeout);

        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        child.stdout.on('data', (chunk) => {
          const wasTruncated = stdoutState.truncated;
          appendHeadTail(stdoutState, chunk);
          if (onUpdate && !wasTruncated) {
            const added = stdoutDecoder.write(chunk);
            if (added || stdoutState.truncated) {
              const stdoutText = finalizeHeadTail(stdoutState).text;
              onUpdate({
                content: stdoutText,
                details: { stream: 'stdout', chunk: added, stdout: stdoutText, stderr: finalizeHeadTail(stderrState).text }
              });
            }
          }
        });

        child.stderr.on('data', (chunk) => {
          const wasTruncated = stderrState.truncated;
          appendHeadTail(stderrState, chunk);
          if (onUpdate && !wasTruncated) {
            const added = stderrDecoder.write(chunk);
            if (added || stderrState.truncated) {
              const stderrText = finalizeHeadTail(stderrState).text;
              onUpdate({
                content: stderrText,
                details: { stream: 'stderr', chunk: added, stdout: finalizeHeadTail(stdoutState).text, stderr: stderrText }
              });
            }
          }
        });

        child.on('error', (error) => finish(1, error));
        child.on('close', (code) => finish(code, null));
      });
    }
  };

  return [readTool, writeTool, editTool, runCommandTool];
}
