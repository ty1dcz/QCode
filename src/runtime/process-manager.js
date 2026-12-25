import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { basename, resolve } from 'node:path';

export const DEFAULT_MAX_PROCESSES = 16;
export const DEFAULT_MAX_LOG_BYTES = 200 * 1024;
export const DEFAULT_TAIL_BYTES = 16 * 1024;
const DEFAULT_MAX_HISTORY = 64;
const POSIX_SIGKILL_DELAY_MS = 2000;
const KILL_WAIT_TIMEOUT_MS = 3000;

const PS_UTF8_PREFIX =
  'try{$u=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=$u;$OutputEncoding=$u}catch{}';

/**
 * Ensure Windows PowerShell emits UTF-8 (without BOM) on stdout/stderr so Node decoding never garbles CJK text.
 * @param {string} command
 * @returns {string}
 */
function wrapPowerShellUtf8(command) {
  return /^\s*#/.test(command) ? `${PS_UTF8_PREFIX}\n${command}` : `${PS_UTF8_PREFIX}; ${command}`;
}

/**
 * Resolve shell executable and argument vector for executing a command string.
 * Defaults to PowerShell on Windows and `sh` on POSIX.
 * @param {string} command
 * @param {string} [shell]
 * @returns {{ executable: string, args: string[] }}
 */
function resolveShellCommand(command, shell) {
  const requested = typeof shell === 'string' && shell.trim() ? shell.trim() : '';
  if (!requested) {
    if (process.platform === 'win32') {
      return {
        executable: 'powershell.exe',
        args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', wrapPowerShellUtf8(command)]
      };
    }
    return { executable: 'sh', args: ['-c', command] };
  }

  const base = basename(requested).toLowerCase();
  if (process.platform === 'win32') {
    if (base === 'cmd' || base === 'cmd.exe') {
      return { executable: requested, args: ['/d', '/s', '/c', command] };
    }
    if (base === 'powershell' || base === 'powershell.exe' || base === 'pwsh' || base === 'pwsh.exe') {
      return { executable: requested, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', wrapPowerShellUtf8(command)] };
    }
  }
  return { executable: requested, args: ['-c', command] };
}

/**
 * Create a byte-bounded ring buffer storing raw UTF-8 output chunks safely.
 * @param {number} maxBytes
 */
function createRingBuffer(maxBytes) {
  const limit = Math.max(0, Math.floor(maxBytes));
  /** @type {Buffer[]} */
  const chunks = [];
  let totalBytes = 0;
  let evicted = false;

  return {
    /**
     * Append a Buffer or string chunk, evicting the oldest bytes when over limit.
     * @param {Buffer | string} chunk
     */
    append(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (buf.length === 0) return;
      if (limit === 0) {
        evicted = true;
        return;
      }
      if (buf.length >= limit) {
        chunks.length = 0;
        chunks.push(Buffer.from(buf.subarray(buf.length - limit)));
        totalBytes = limit;
        evicted = true;
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
      while (totalBytes > limit && chunks.length > 0) {
        evicted = true;
        const overflow = totalBytes - limit;
        const head = chunks[0];
        if (overflow >= head.length) {
          totalBytes -= head.length;
          chunks.shift();
        } else {
          chunks[0] = head.subarray(overflow);
          totalBytes -= overflow;
        }
      }
    },

    /**
     * Return the trailing `tailBytes` of buffered output as a valid UTF-8 string.
     * Skips leading UTF-8 continuation bytes whenever output was truncated.
     * @param {number} [tailBytes]
     * @returns {{ logs: string, truncated: boolean }}
     */
    readTail(tailBytes = DEFAULT_TAIL_BYTES) {
      const requested = Math.max(0, Math.floor(Number.isFinite(Number(tailBytes)) ? Number(tailBytes) : DEFAULT_TAIL_BYTES));
      const effectiveTail = Math.min(requested, limit);

      if (effectiveTail === 0 || totalBytes === 0) {
        return { logs: '', truncated: evicted || totalBytes > 0 };
      }

      const selected = [];
      let collected = 0;
      for (let i = chunks.length - 1; i >= 0 && collected < effectiveTail; i -= 1) {
        selected.push(chunks[i]);
        collected += chunks[i].length;
      }
      selected.reverse();

      let combined = selected.length === 1 ? selected[0] : Buffer.concat(selected, collected);
      const sliced = combined.length > effectiveTail || totalBytes > effectiveTail;
      if (combined.length > effectiveTail) {
        combined = combined.subarray(combined.length - effectiveTail);
      }

      const truncated = evicted || sliced;
      let start = 0;
      if (truncated) {
        // Skip leading UTF-8 continuation bytes (10xxxxxx) to avoid corrupted start characters.
        while (start < combined.length && (combined[start] & 0b1100_0000) === 0b1000_0000) {
          start += 1;
        }
      }

      return {
        logs: combined.subarray(start).toString('utf8'),
        truncated
      };
    }
  };
}

/**
 * Strip internal process handles and timers before returning a summary object.
 * @param {any} entry
 */
function toSummary(entry) {
  return {
    id: entry.id,
    label: entry.label,
    command: entry.command,
    cwd: entry.cwd,
    pid: entry.pid,
    status: entry.status,
    exitCode: entry.exitCode,
    signal: entry.signal,
    startedAt: entry.startedAt,
    endedAt: entry.endedAt
  };
}

/**
 * Wait until a Promise resolves or `timeoutMs` elapses.
 * @param {Promise<void>} promise
 * @param {number} timeoutMs
 */
function waitWithTimeout(promise, timeoutMs) {
  return new Promise((resolvePromise) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolvePromise();
    }, timeoutMs);
    timer.unref?.();
    promise.finally(() => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

/**
 * Create a lightweight background process manager with bounded ring-buffered logs
 * and Windows-safe process tree termination.
 *
 * @param {{ maxProcesses?: number, maxLogBytes?: number }} [options]
 */
export function createProcessManager({
  maxProcesses = DEFAULT_MAX_PROCESSES,
  maxLogBytes = DEFAULT_MAX_LOG_BYTES
} = {}) {
  const effectiveMaxProcesses = Math.max(1, Math.floor(Number(maxProcesses) || DEFAULT_MAX_PROCESSES));
  const effectiveMaxLogBytes = Math.max(0, Number.isFinite(Number(maxLogBytes)) ? Math.floor(Number(maxLogBytes)) : DEFAULT_MAX_LOG_BYTES);
  const maxHistory = Math.max(effectiveMaxProcesses * 4, DEFAULT_MAX_HISTORY);

  /** @type {Map<string, any>} */
  const entries = new Map();

  const countRunning = () => {
    let count = 0;
    for (const entry of entries.values()) {
      if (entry.status === 'running') count += 1;
    }
    return count;
  };

  const pruneHistory = () => {
    if (entries.size <= maxHistory) return;
    for (const [id, entry] of entries) {
      if (entries.size <= maxHistory) break;
      if (entry.status !== 'running') {
        entries.delete(id);
      }
    }
  };

  const allocateId = () => {
    let id;
    do {
      id = `proc_${randomBytes(4).toString('hex')}`;
    } while (entries.has(id));
    return id;
  };

  /**
   * Finalize an entry once (idempotent across `error`, `close`, and kill timeout paths).
   * @param {any} entry
   * @param {number | null} exitCode
   * @param {NodeJS.Signals | string | null} signal
   */
  const finalizeEntry = (entry, exitCode, signal) => {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.killTimer) {
      clearTimeout(entry.killTimer);
      entry.killTimer = null;
    }
    entry.status = entry.killRequested ? 'killed' : 'exited';
    entry.exitCode = exitCode ?? null;
    entry.signal = signal ?? null;
    entry.endedAt = new Date().toISOString();
    entry.child = null;
    entry.resolveDone?.();
    pruneHistory();
  };

  /**
   * Spawn a background command and return its public summary.
   * @param {{ command: string, cwd?: string, label?: string, shell?: string }} options
   */
  const start = ({ command, cwd = process.cwd(), label, shell } = {}) => {
    if (typeof command !== 'string' || !command.trim()) {
      throw new Error('command must be a non-empty string.');
    }
    if (countRunning() >= effectiveMaxProcesses) {
      throw new Error(`Maximum concurrent background processes (${effectiveMaxProcesses}) reached.`);
    }

    const effectiveCwd = resolve(cwd || process.cwd());
    const { executable, args } = resolveShellCommand(command, shell);
    const id = allocateId();
    const ring = createRingBuffer(effectiveMaxLogBytes);

    let child;
    try {
      child = spawn(executable, args, {
        cwd: effectiveCwd,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to spawn background command: ${msg}`);
    }

    let resolveDone;
    const done = new Promise((resolvePromise) => {
      resolveDone = resolvePromise;
    });

    const entry = {
      id,
      label: typeof label === 'string' && label.trim() ? label.trim() : null,
      command,
      cwd: effectiveCwd,
      pid: child.pid ?? null,
      status: 'running',
      exitCode: null,
      signal: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      child,
      ring,
      killRequested: false,
      killTimer: null,
      settled: false,
      done,
      resolveDone
    };

    entries.set(id, entry);

    // Prevent unhandled EPIPE errors if stdin closes while writing.
    child.stdin?.on('error', () => {});

    child.stdout?.on('data', (chunk) => {
      ring.append(chunk);
    });

    child.stderr?.on('data', (chunk) => {
      ring.append(chunk);
    });

    child.on('error', (error) => {
      const message = error instanceof Error ? error.message : String(error);
      ring.append(`\n[spawn error] ${message}\n`);
      finalizeEntry(entry, entry.killRequested ? null : 1, null);
    });

    child.on('close', (code, signal) => {
      finalizeEntry(entry, code, signal);
    });

    return toSummary(entry);
  };

  /**
   * List summaries for all tracked background processes (newest last).
   */
  const list = () => [...entries.values()].map(toSummary);

  /**
   * Return summary plus tail of captured stdout+stderr logs for a process ID, or `null` if unknown.
   * @param {string} id
   * @param {{ tailBytes?: number }} [options]
   */
  const getStatus = (id, { tailBytes = DEFAULT_TAIL_BYTES } = {}) => {
    const entry = entries.get(id);
    if (!entry) return null;
    const { logs, truncated } = entry.ring.readTail(tailBytes);
    return {
      ...toSummary(entry),
      logs,
      truncated
    };
  };

  /**
   * Write text to a running process's stdin.
   * @param {string} id
   * @param {string} text
   * @param {{ appendNewline?: boolean }} [options]
   */
  const sendInput = async (id, text, { appendNewline = true } = {}) => {
    const entry = entries.get(id);
    if (!entry) {
      throw new Error(`Process not found: ${id}`);
    }
    if (entry.status !== 'running' || !entry.child) {
      throw new Error(`Process ${id} is not running (status: ${entry.status}).`);
    }
    const stdin = entry.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error(`Process ${id} stdin is not writable.`);
    }
    if (typeof text !== 'string') {
      throw new Error('text must be a string.');
    }

    const payload = appendNewline ? `${text}\n` : text;
    await new Promise((resolvePromise, rejectPromise) => {
      stdin.write(payload, 'utf8', (error) => {
        if (error) rejectPromise(error);
        else resolvePromise();
      });
    });

    return {
      ok: true,
      id,
      bytesWritten: Buffer.byteLength(payload, 'utf8')
    };
  };

  /**
   * Terminate a running process cleanly and return its updated summary, or `null` if unknown.
   * On Windows uses `taskkill /T /F /PID <pid>` with fallback to `child.kill('SIGTERM')`.
   * On POSIX sends `SIGTERM` with a 2s `SIGKILL` fallback.
   * @param {string} id
   */
  const kill = async (id) => {
    const entry = entries.get(id);
    if (!entry) return null;
    if (entry.status !== 'running' || !entry.child) {
      return toSummary(entry);
    }

    entry.killRequested = true;
    const child = entry.child;

    const fallbackKill = () => {
      if (entry.settled || child.exitCode !== null) return;
      try {
        child.kill('SIGTERM');
      } catch {
        try { child.kill(); } catch { /* ignore */ }
      }
    };

    if (process.platform === 'win32' && child.pid) {
      try {
        const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
          windowsHide: true,
          stdio: 'ignore'
        });
        killer.on('error', fallbackKill);
        killer.on('close', (code) => {
          if (code !== 0 && !entry.settled && child.exitCode === null) {
            fallbackKill();
          }
        });
        killer.unref?.();
      } catch {
        fallbackKill();
      }
    } else {
      fallbackKill();
      if (!entry.killTimer) {
        entry.killTimer = setTimeout(() => {
          if (!entry.settled && child.exitCode === null) {
            try {
              child.kill('SIGKILL');
            } catch { /* ignore */ }
          }
        }, POSIX_SIGKILL_DELAY_MS);
        entry.killTimer.unref?.();
      }
    }

    await waitWithTimeout(entry.done, KILL_WAIT_TIMEOUT_MS);

    if (!entry.settled && child.exitCode !== null) {
      // Child already exited, likely waiting on an inherited stdio handle; release streams cleanly.
      try { child.stdin?.destroy(); } catch { /* ignore */ }
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      finalizeEntry(entry, child.exitCode, child.signalCode);
    }

    return toSummary(entry);
  };

  /**
   * Kill all currently running background processes cleanly.
   */
  const shutdownAll = async () => {
    const runningIds = [];
    for (const entry of entries.values()) {
      if (entry.status === 'running') {
        runningIds.push(entry.id);
      }
    }
    if (runningIds.length === 0) {
      return { killed: 0, ids: [] };
    }
    await Promise.allSettled(runningIds.map((id) => kill(id)));
    return { killed: runningIds.length, ids: runningIds };
  };

  return {
    start,
    list,
    getStatus,
    sendInput,
    kill,
    shutdownAll
  };
}
