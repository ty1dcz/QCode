// Layer 3: Optional Docker container command sandbox for `run_command`.
// Zero external dependencies; uses `child_process.spawn` with strict argv array (no host shell interpolation).
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const SAFE_IMAGE_RE = /^[a-zA-Z0-9._/:@-]{1,128}$/;
const DEFAULT_IMAGE = 'node:22-slim';
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_CHARS = 128 * 1024;

/**
 * Validate and normalize a Docker sandbox configuration.
 * @param {Record<string, any> | null | undefined} cfg
 */
export function normalizeDockerSandboxConfig(cfg = {}) {
  const src = cfg && typeof cfg === 'object' ? cfg : {};
  const rawImg = typeof src.image === 'string' ? src.image.trim() : '';
  const image = rawImg && SAFE_IMAGE_RE.test(rawImg) ? rawImg : DEFAULT_IMAGE;
  return {
    enabled: Boolean(src.enabled),
    image,
    networkDisabled: src.networkDisabled !== false,
    readOnlyRoot: src.readOnlyRoot === true,
    memoryLimit: typeof src.memoryLimit === 'string' && /^\d+[mgk]$/i.test(src.memoryLimit.trim())
      ? src.memoryLimit.trim()
      : '1g',
    pidsLimit: Number.isFinite(Number(src.pidsLimit)) && Number(src.pidsLimit) >= 16
      ? Math.min(1024, Math.floor(Number(src.pidsLimit)))
      : 256
  };
}

/**
 * Build hardened `docker run` arguments for executing a shell command inside an isolated container.
 *
 * @param {{
 *   command: string,
 *   workspaceRoot: string,
 *   cwdRel?: string,
 *   config?: Record<string, any>
 * }} opts
 * @returns {{ bin: string, args: string[], containerCwd: string, image: string }}
 */
export function buildDockerRunArgs({
  command,
  workspaceRoot,
  cwdRel = '',
  config = {},
  containerName = ''
}) {
  const norm = normalizeDockerSandboxConfig(config);
  const absRoot = path.resolve(String(workspaceRoot || process.cwd()));
  const cleanRel = String(cwdRel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (cleanRel.includes('..') || cleanRel.includes('\0')) {
    throw new Error('Invalid relative working directory for Docker sandbox.');
  }
  const containerCwd = cleanRel ? `/workspace/${cleanRel}` : '/workspace';
  const mountMode = norm.readOnlyRoot ? 'ro' : 'rw';
  const safeName = typeof containerName === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(containerName)
    ? containerName
    : '';

  const args = [
    'run',
    '--rm',
    '-i',
    ...(safeName ? ['--name', safeName] : []),
    '--init',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    `--memory=${norm.memoryLimit}`,
    `--pids-limit=${norm.pidsLimit}`,
    ...(norm.networkDisabled ? ['--network=none'] : []),
    ...(norm.readOnlyRoot ? ['--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m'] : []),
    '-v',
    `${absRoot}:/workspace:${mountMode}`,
    '-w',
    containerCwd,
    norm.image,
    'sh',
    '-lc',
    String(command || '')
  ];

  return { bin: 'docker', args, containerCwd, image: norm.image };
}

/**
 * Execute a command inside an isolated Docker container with timeout, AbortSignal, and streaming output.
 *
 * @param {{
 *   command: string,
 *   workspaceRoot: string,
 *   cwdRel?: string,
 *   config?: Record<string, any>,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 *   onUpdate?: (chunk: string) => void
 * }} opts
 * @returns {Promise<{ stdout: string, stderr: string, exitCode: number | null, timedOut: boolean, aborted: boolean, durationMs: number, sandboxed: true, image: string }>}
 */
export function runCommandInDockerSandbox({
  command,
  workspaceRoot,
  cwdRel = '',
  config = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  onUpdate
}) {
  const startedAt = performance.now();
  const containerName = `q-sbx-${randomUUID().slice(0, 12)}`;
  const { bin, args, image } = buildDockerRunArgs({ command, workspaceRoot, cwdRel, config, containerName });

  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      return resolvePromise({
        stdout: '',
        stderr: 'Aborted before starting Docker sandbox container.',
        exitCode: null,
        timedOut: false,
        aborted: true,
        durationMs: 0,
        sandboxed: true,
        image
      });
    }

    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolvePromise({
        stdout,
        stderr,
        exitCode,
        timedOut,
        aborted,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        sandboxed: true,
        image
      });
    };

    const killChild = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already exited errors
      }
      // Also stop and remove the container in Docker daemon so timed-out/aborted workloads do not leak.
      try {
        const cleaner = spawn(bin, ['rm', '-f', containerName], {
          stdio: 'ignore',
          windowsHide: true
        });
        cleaner.on('error', () => {});
        cleaner.unref();
      } catch {
        // Ignore cleanup errors
      }
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const safeTimeout = Math.min(300_000, Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, safeTimeout);

    const appendLimited = (current, text) => {
      const next = current + text;
      return next.length > MAX_OUTPUT_CHARS ? next.slice(-MAX_OUTPUT_CHARS) : next;
    };

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout = appendLimited(stdout, text);
      if (typeof onUpdate === 'function') {
        try { onUpdate(text); } catch {}
      }
    });

    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr = appendLimited(stderr, text);
      if (typeof onUpdate === 'function') {
        try { onUpdate(text); } catch {}
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      rejectPromise(err);
    });

    child.on('close', (code) => finish(code));
  });
}
