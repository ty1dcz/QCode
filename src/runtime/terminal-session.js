// Layer 3: Stateful streaming terminal session manager with optional `node-pty` upgrade
// and built-in zero-dependency persistent interactive shell fallback (`powershell` / `sh`).
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';

const requireFromHere = createRequire(import.meta.url);
const MAX_SESSIONS = 6;
const MAX_RING_BUFFER_CHARS = 128 * 1024;

/**
 * Attempt to load optional `node-pty` without failing when absent.
 * @returns {any | null}
 */
function tryLoadNodePty() {
  try {
    return requireFromHere('node-pty');
  } catch {
    return null;
  }
}

/**
 * Create a persistent interactive terminal session manager supporting SSE subscribers,
 * stdin writes, resize (when PTY is active), and clean process-tree shutdown.
 *
 * @param {{ getWorkspaceRoot?: () => string }} [options]
 */
export function createTerminalSessionManager({ getWorkspaceRoot = () => process.cwd() } = {}) {
  /** @type {Map<string, any>} */
  const sessions = new Map();

  function getShellSpec() {
    if (process.platform === 'win32') {
      return {
        command: 'powershell.exe',
        ptyArgs: ['-NoLogo', '-NoProfile'],
        pipeArgs: ['-NoLogo', '-NoProfile', '-Command', '-']
      };
    }
    const sh = process.env.SHELL || '/bin/bash';
    return { command: sh, ptyArgs: ['-i'], pipeArgs: [] };
  }

  /**
   * Create and start a new stateful terminal session rooted at current workspace.
   * @param {{ cwd?: string, cols?: number, rows?: number }} [opts]
   */
  function createSession({ cwd, cols = 100, rows = 28 } = {}) {
    if (sessions.size >= MAX_SESSIONS) {
      // Evict oldest exited session first, else reject
      for (const [oldId, oldSess] of sessions.entries()) {
        if (!oldSess.alive) {
          sessions.delete(oldId);
          break;
        }
      }
      if (sessions.size >= MAX_SESSIONS) {
        const err = new Error(`Maximum concurrent terminal sessions (${MAX_SESSIONS}) reached.`);
        err.statusCode = 429;
        throw err;
      }
    }

    const sessionId = `term_${randomUUID().slice(0, 10)}`;
    const resolvedCwd = path.resolve(String(cwd || getWorkspaceRoot() || process.cwd()));
    const spec = getShellSpec();
    const ptyLib = tryLoadNodePty();
    const safeCols = Math.min(300, Math.max(20, Math.floor(Number(cols) || 100)));
    const safeRows = Math.min(120, Math.max(8, Math.floor(Number(rows) || 28)));

    /** @type {Set<(ev: Record<string, any>) => void>} */
    const listeners = new Set();
    let ringBuffer = '';
    let alive = true;
    let exitCode = null;
    let isPty = false;

    const broadcast = (event) => {
      for (const fn of listeners) {
        try {
          fn(event);
        } catch {
          // Ignore subscriber errors
        }
      }
    };

    const pushChunk = (text, stream = 'stdout') => {
      if (!text) return;
      ringBuffer += text;
      if (ringBuffer.length > MAX_RING_BUFFER_CHARS) {
        ringBuffer = ringBuffer.slice(-MAX_RING_BUFFER_CHARS);
      }
      broadcast({ type: 'data', sessionId, stream, data: text, timestamp: Date.now() });
    };

    let writeImpl;
    let resizeImpl = () => false;
    let killImpl;
    let pid = null;

    if (ptyLib && typeof ptyLib.spawn === 'function') {
      try {
        const ptyProc = ptyLib.spawn(spec.command, spec.ptyArgs, {
          name: 'xterm-256color',
          cols: safeCols,
          rows: safeRows,
          cwd: resolvedCwd,
          env: { ...process.env, TERM: 'xterm-256color' }
        });
        isPty = true;
        pid = ptyProc.pid ?? null;
        ptyProc.onData((data) => pushChunk(String(data ?? ''), 'stdout'));
        ptyProc.onExit(({ exitCode: code }) => {
          alive = false;
          exitCode = Number.isFinite(Number(code)) ? Number(code) : 0;
          broadcast({ type: 'exit', sessionId, exitCode, timestamp: Date.now() });
        });
        writeImpl = (input) => ptyProc.write(String(input ?? ''));
        resizeImpl = (c, r) => {
          try {
            ptyProc.resize(Math.min(300, Math.max(20, Math.floor(c))), Math.min(120, Math.max(8, Math.floor(r))));
            return true;
          } catch {
            return false;
          }
        };
        killImpl = () => {
          try { ptyProc.kill(); } catch {}
        };
      } catch {
        isPty = false;
      }
    }

    if (!isPty) {
      const child = spawn(spec.command, spec.pipeArgs, {
        cwd: resolvedCwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, FORCE_COLOR: '1' }
      });
      pid = child.pid ?? null;
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      child.stdin?.on('error', () => {
        // Ignore EPIPE / closed pipe errors when shell exits before write completes.
      });
      if (process.platform === 'win32') {
        try {
          child.stdin?.write('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8\n');
        } catch {}
      }
      child.stdout?.on('data', (buf) => {
        const chunk = Buffer.isBuffer(buf) ? stdoutDecoder.write(buf) : String(buf ?? '');
        if (chunk) pushChunk(chunk, 'stdout');
      });
      child.stderr?.on('data', (buf) => {
        const chunk = Buffer.isBuffer(buf) ? stderrDecoder.write(buf) : String(buf ?? '');
        if (chunk) pushChunk(chunk, 'stderr');
      });
      child.on('close', (code) => {
        const tailOut = stdoutDecoder.end();
        if (tailOut) pushChunk(tailOut, 'stdout');
        const tailErr = stderrDecoder.end();
        if (tailErr) pushChunk(tailErr, 'stderr');
        alive = false;
        exitCode = code;
        broadcast({ type: 'exit', sessionId, exitCode, timestamp: Date.now() });
      });
      child.on('error', (err) => {
        alive = false;
        pushChunk(`\n[terminal error: ${err.message}]\n`, 'stderr');
        broadcast({ type: 'exit', sessionId, exitCode: 1, timestamp: Date.now() });
      });
      writeImpl = (input) => {
        if (!alive || !child.stdin?.writable) return false;
        try {
          child.stdin.write(String(input ?? ''));
          return true;
        } catch {
          return false;
        }
      };
      killImpl = () => {
        try {
          if (process.platform === 'win32' && child.pid) {
            const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore'
            });
            killer.on('error', () => {
              try { child.kill(); } catch {}
            });
            killer.unref();
          } else {
            child.kill('SIGTERM');
          }
        } catch {}
      };
    }

    const record = {
      sessionId,
      cwd: resolvedCwd,
      shell: spec.command,
      isPty,
      pid,
      createdAt: new Date().toISOString(),
      get alive() { return alive; },
      get exitCode() { return exitCode; },
      getBuffer: () => ringBuffer,
      write: (input) => writeImpl(input),
      resize: (c, r) => resizeImpl(c, r),
      kill: () => {
        const wasAlive = alive;
        alive = false;
        killImpl();
        if (wasAlive) {
          broadcast({ type: 'exit', sessionId, exitCode: exitCode ?? null, killed: true, timestamp: Date.now() });
        }
        listeners.clear();
        sessions.delete(sessionId);
      },
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      snapshot: () => ({
        sessionId,
        cwd: resolvedCwd,
        shell: spec.command,
        isPty,
        pid,
        alive,
        exitCode,
        createdAt: record.createdAt
      })
    };

    sessions.set(sessionId, record);
    return record;
  }

  function getSession(sessionId) {
    return sessions.get(String(sessionId || '').trim()) || null;
  }

  function listSessions() {
    return Array.from(sessions.values()).map((s) => s.snapshot());
  }

  function closeAll() {
    for (const s of Array.from(sessions.values())) {
      s.kill();
    }
    sessions.clear();
  }

  return {
    createSession,
    getSession,
    listSessions,
    closeAll
  };
}
