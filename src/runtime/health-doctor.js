/**
 * Runtime Health Doctor: fast, read-only diagnostic checks for Q's runtime,
 * storage, model configuration, git workspace, CLI tools, security hygiene, and integrations.
 * Zero external dependencies.
 */

import { execFile } from 'node:child_process';
import { constants as fsConstants, existsSync } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isLoopbackBaseUrl } from '../ai/model-client.js';
import { findRipgrepBinary } from '../tools/pack-coding.js';
import { probeOptionalRuntimeCapabilities } from './automation.js';

const execFileAsync = promisify(execFile);

const SUBPROCESS_TIMEOUT_MS = 2_000;
const MIN_RECOMMENDED_NODE_MAJOR = 22;

/**
 * @typedef {'pass' | 'warn' | 'fail'} HealthCheckStatus
 * @typedef {'healthy' | 'warn' | 'error'} HealthOverallStatus
 *
 * @typedef {Object} HealthCheckResult
 * @property {string} id
 * @property {string} group
 * @property {string} label
 * @property {HealthCheckStatus} status
 * @property {string} value
 * @property {string} detail
 * @property {string} [hint]
 *
 * @typedef {Object} HealthDoctorReport
 * @property {HealthOverallStatus} status
 * @property {string} checkedAt
 * @property {number} durationMs
 * @property {{ pass: number, warn: number, fail: number }} summary
 * @property {HealthCheckResult[]} checks
 */

/**
 * Build a normalized check result object, omitting `hint` when not provided.
 * @param {HealthCheckResult} entry
 * @returns {HealthCheckResult}
 */
function makeCheck({ id, group, label, status, value, detail, hint }) {
  /** @type {HealthCheckResult} */
  const item = { id, group, label, status, value, detail };
  if (typeof hint === 'string' && hint.trim()) {
    item.hint = hint.trim();
  }
  return item;
}

/**
 * Run a subprocess probe safely with a hard 2s timeout and hidden window on Windows.
 * Never throws; returns `{ ok, stdout, stderr, error }`.
 * @param {string} command
 * @param {string[]} args
 * @param {string} [cwd]
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, error?: string }>}
 */
async function probeCommand(command, args = [], cwd) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      cwd: cwd || undefined,
      timeout: SUBPROCESS_TIMEOUT_MS,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 128 * 1024
    });
    return {
      ok: true,
      stdout: String(stdout ?? '').trim(),
      stderr: String(stderr ?? '').trim()
    };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout ?? '').trim(),
      stderr: String(err?.stderr ?? '').trim(),
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * Format a byte count cleanly in B, KB, or MB.
 * @param {number} bytes
 * @returns {string}
 */
function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

/**
 * Strip embedded credentials (userinfo / query tokens) from a URL before display.
 * @param {string} rawUrl
 * @returns {string}
 */
function sanitizeDisplayUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return trimmed.replace(/\/\/[^/@]+@/, '//***@');
  }
}

/**
 * Resolve git executable path honoring `GIT_PATH`, `PATH`, and common Windows installs.
 * @returns {string}
 */
function resolveGitCommand() {
  const candidates = [
    process.env.GIT_PATH,
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\bin\\git.exe'
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'git';
}

/**
 * Resolve FFmpeg executable path honoring `FFMPEG_PATH`, bundled `tools-bin`, and `PATH`.
 * @param {string} [appRoot]
 * @returns {string}
 */
function resolveFfmpegCommand(appRoot) {
  const binName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    process.env.FFMPEG_PATH,
    appRoot ? join(appRoot, 'tools-bin', 'ffmpeg', 'bin', binName) : '',
    appRoot ? join(appRoot, 'tools-bin', 'ffmpeg', binName) : ''
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'ffmpeg';
}

/**
 * Locate a Chrome/Chromium executable path without launching a browser.
 * @param {string} [configuredPath]
 * @returns {string | null}
 */
function findChromeExecutable(configuredPath) {
  const candidates = [
    configuredPath,
    process.env.CHROME_PATH,
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

/**
 * Probe Python CLI (`python` or `python3`) within the 2s subprocess cap.
 * @returns {Promise<{ available: boolean, version: string | null }>}
 */
async function probePython() {
  const commands = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  for (const cmd of commands) {
    const res = await probeCommand(cmd, ['--version']);
    if (res.ok) {
      const output = res.stdout || res.stderr;
      return { available: true, version: output || cmd };
    }
  }
  return { available: false, version: null };
}

/**
 * 1. Check Node.js runtime version.
 * @returns {HealthCheckResult}
 */
function checkNodeVersion() {
  const rawVersion = process.version;
  const major = Number.parseInt(String(process.versions?.node || '0').split('.')[0], 10) || 0;
  const ok = major >= MIN_RECOMMENDED_NODE_MAJOR;
  return makeCheck({
    id: 'node_version',
    group: 'runtime',
    label: 'Node.js Runtime',
    status: ok ? 'pass' : 'warn',
    value: rawVersion,
    detail: `Node.js ${rawVersion} (${process.platform}/${process.arch})`,
    hint: ok ? undefined : `Upgrade to Node.js >= ${MIN_RECOMMENDED_NODE_MAJOR} for built-in node:sqlite and full runtime support.`
  });
}

/**
 * 2. Check SQLite store mode, DB path, size, and WAL journal mode.
 * @param {any} runtime
 * @returns {Promise<HealthCheckResult>}
 */
async function checkSqliteStore(runtime) {
  const storeMode = runtime?.sessionStoreMode || null;
  const dbHandle = runtime?.dbHandle || null;
  const db = dbHandle?.db || null;
  const dbPath = typeof dbHandle?.dbPath === 'string' && dbHandle.dbPath ? dbHandle.dbPath : null;

  if (!runtime) {
    return makeCheck({
      id: 'sqlite_store',
      group: 'storage',
      label: 'SQLite Session Store',
      status: 'warn',
      value: 'unavailable',
      detail: 'No active runtime supplied; SQLite store not inspected.',
      hint: 'Pass an active runtime instance to inspect SQLite DB size and WAL mode.'
    });
  }

  if (storeMode === 'jsonl' && !db) {
    return makeCheck({
      id: 'sqlite_store',
      group: 'storage',
      label: 'SQLite Session Store',
      status: 'warn',
      value: 'jsonl',
      detail: 'Session store is running in legacy JSONL fallback mode.',
      hint: 'Set SESSION_STORE=sqlite to enable local SQLite WAL & FTS5 persistence.'
    });
  }

  if (!db) {
    return makeCheck({
      id: 'sqlite_store',
      group: 'storage',
      label: 'SQLite Session Store',
      status: 'fail',
      value: String(storeMode || 'uninitialized'),
      detail: 'SQLite store mode is active but database handle is unavailable.',
      hint: 'Check write permissions under .agent-data/ and verify Node.js sqlite support.'
    });
  }

  let journalMode = 'unknown';
  try {
    const row = db.prepare('PRAGMA journal_mode').get();
    const rawMode = row?.journal_mode ?? (row && typeof row === 'object' ? Object.values(row)[0] : '');
    if (typeof rawMode === 'string' && rawMode.trim()) {
      journalMode = rawMode.trim().toLowerCase();
    }
  } catch {
    journalMode = 'error';
  }

  let sizeText = 'in-memory';
  if (dbPath && dbPath !== ':memory:') {
    try {
      const info = await stat(dbPath);
      sizeText = formatByteSize(info.size);
    } catch {
      sizeText = 'unreadable';
    }
  }

  const isWal = journalMode === 'wal';
  return makeCheck({
    id: 'sqlite_store',
    group: 'storage',
    label: 'SQLite Session Store',
    status: isWal ? 'pass' : 'warn',
    value: `${storeMode || 'sqlite'} (${journalMode.toUpperCase()}, ${sizeText})`,
    detail: `mode=${storeMode || 'sqlite'}, journal=${journalMode}, size=${sizeText}${dbPath ? `, path=${dbPath}` : ''}`,
    hint: isWal ? undefined : 'Enable PRAGMA journal_mode=WAL for concurrent read/write safety.'
  });
}

/**
 * 3. Check model endpoint, model name, API protocol, and API key presence without ever leaking secrets.
 * @param {Record<string, any>} config
 * @param {any} runtime
 * @returns {HealthCheckResult}
 */
function checkModelConfig(config, runtime) {
  const effectiveConfig = config && Object.keys(config).length ? config : (runtime?.config || {});
  const baseUrl = String(effectiveConfig.openAiBaseUrl || runtime?.config?.openAiBaseUrl || runtime?.model?.baseUrl || '').trim();
  const model = String(effectiveConfig.openAiModel || runtime?.config?.openAiModel || '').trim();
  const protocol = String(runtime?._apiProtocol || effectiveConfig.apiProtocol || 'auto').trim();
  const hasApiKey = Boolean(
    String(effectiveConfig.openAiApiKey || '').trim() ||
    String(runtime?.config?.openAiApiKey || '').trim() ||
    String(runtime?.model?.apiKey || '').trim()
  );
  const loopback = Boolean(baseUrl && isLoopbackBaseUrl(baseUrl));
  const safeUrl = sanitizeDisplayUrl(baseUrl);

  const authReady = hasApiKey || loopback;
  const configured = Boolean(baseUrl && model && authReady);

  let hint;
  if (!baseUrl || !model) {
    hint = 'Configure OPENAI_BASE_URL and OPENAI_MODEL in .env or Model Settings.';
  } else if (!authReady) {
    hint = 'Remote model endpoint configured without an API key; set OPENAI_API_KEY in .env or use a local loopback endpoint.';
  }

  const keyLabel = hasApiKey ? 'configured' : (loopback ? 'not required (loopback)' : 'missing');
  return makeCheck({
    id: 'model_config',
    group: 'model',
    label: 'Model Configuration',
    status: configured ? 'pass' : 'warn',
    value: `${model || 'unset'} [${protocol}]`,
    detail: `model=${model || 'unset'}, protocol=${protocol}, baseUrl=${safeUrl || 'unset'}, apiKey=${keyLabel}`,
    hint
  });
}

/**
 * 4. Check git CLI availability and workspace repository dirty/clean state.
 * @param {string} [workspaceRoot]
 * @returns {Promise<HealthCheckResult>}
 */
async function checkGitWorkspace(workspaceRoot) {
  const gitCmd = resolveGitCommand();
  const versionProbe = await probeCommand(gitCmd, ['--version']);
  if (!versionProbe.ok) {
    return makeCheck({
      id: 'git_workspace',
      group: 'workspace',
      label: 'Git Workspace',
      status: 'warn',
      value: 'unavailable',
      detail: 'git CLI not found on PATH.',
      hint: 'Install Git or set GIT_PATH to enable repository, diff, and worktree tools.'
    });
  }

  const gitVersion = (versionProbe.stdout.split(/\r?\n/)[0] || 'git').trim();
  if (!workspaceRoot || !existsSync(workspaceRoot)) {
    return makeCheck({
      id: 'git_workspace',
      group: 'workspace',
      label: 'Git Workspace',
      status: 'warn',
      value: 'no workspace',
      detail: `${gitVersion}; workspace directory is missing.`,
      hint: 'Select an existing workspace directory.'
    });
  }

  const insideProbe = await probeCommand(gitCmd, ['-C', workspaceRoot, 'rev-parse', '--is-inside-work-tree']);
  if (!insideProbe.ok || insideProbe.stdout.toLowerCase() !== 'true') {
    return makeCheck({
      id: 'git_workspace',
      group: 'workspace',
      label: 'Git Workspace',
      status: 'warn',
      value: 'not a git repo',
      detail: `${gitVersion}; workspace is not inside a git work tree.`,
      hint: 'Run "git init" in the workspace if you want checkpoint and git tool support.'
    });
  }

  const statusProbe = await probeCommand(gitCmd, ['-C', workspaceRoot, 'status', '--porcelain']);
  if (!statusProbe.ok) {
    return makeCheck({
      id: 'git_workspace',
      group: 'workspace',
      label: 'Git Workspace',
      status: 'pass',
      value: 'git repo',
      detail: `${gitVersion}; git repository detected (working tree status unavailable).`
    });
  }

  const dirtyCount = statusProbe.stdout
    ? statusProbe.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0).length
    : 0;

  return makeCheck({
    id: 'git_workspace',
    group: 'workspace',
    label: 'Git Workspace',
    status: 'pass',
    value: dirtyCount === 0 ? 'clean' : `${dirtyCount} dirty`,
    detail: `${gitVersion}; ${dirtyCount === 0 ? 'working tree clean' : `${dirtyCount} uncommitted change(s)`}`
  });
}

/**
 * 5. Check ripgrep (`rg`) availability.
 * @returns {Promise<HealthCheckResult>}
 */
async function checkRipgrep() {
  const rgBinary = findRipgrepBinary();
  if (!rgBinary) {
    return makeCheck({
      id: 'ripgrep',
      group: 'tools',
      label: 'Ripgrep (rg)',
      status: 'warn',
      value: 'not found (JS fallback)',
      detail: 'ripgrep binary not found; grep tool will fall back to slower JS directory scanning.',
      hint: 'Install ripgrep (rg) or place it under tools-bin/ for faster code search.'
    });
  }

  const versionProbe = await probeCommand(rgBinary, ['--version']);
  const firstLine = versionProbe.ok
    ? (versionProbe.stdout.split(/\r?\n/)[0] || 'ripgrep').trim()
    : 'ripgrep';

  return makeCheck({
    id: 'ripgrep',
    group: 'tools',
    label: 'Ripgrep (rg)',
    status: 'pass',
    value: firstLine,
    detail: `Available at ${rgBinary} (${firstLine})`
  });
}

/**
 * 6. Check optional runtime/media capabilities (Docker, Python/PTY, FFmpeg, Chrome).
 * Always returns `'pass'` or `'warn'`, never `'fail'`.
 * @param {string} [appRoot]
 * @param {Record<string, any>} [config]
 * @returns {Promise<HealthCheckResult>}
 */
async function checkOptionalMedia(appRoot, config = {}) {
  const baseCaps = probeOptionalRuntimeCapabilities();
  const ffmpegCmd = resolveFfmpegCommand(appRoot);

  const [pythonInfo, ffmpegProbe] = await Promise.all([
    probePython(),
    probeCommand(ffmpegCmd, ['-version'])
  ]);

  const chromePath = findChromeExecutable(config?.chromePath);

  const capabilities = [
    { name: 'Docker', ok: Boolean(baseCaps.docker) },
    { name: 'Python', ok: pythonInfo.available },
    { name: 'node-pty', ok: Boolean(baseCaps.nodePty) },
    { name: 'FFmpeg', ok: ffmpegProbe.ok },
    { name: 'Chrome', ok: Boolean(chromePath) }
  ];

  const availableNames = capabilities.filter((c) => c.ok).map((c) => c.name);
  const missingNames = capabilities.filter((c) => !c.ok).map((c) => c.name);

  return makeCheck({
    id: 'optional_media',
    group: 'tools',
    label: 'Optional Runtime & Media',
    status: missingNames.length === 0 ? 'pass' : 'warn',
    value: `${availableNames.length}/${capabilities.length} available`,
    detail: capabilities.map((c) => `${c.name}=${c.ok ? 'yes' : 'no'}`).join(', '),
    hint: missingNames.length
      ? `Optional tools not detected: ${missingNames.join(', ')}. Core agent features still work without them.`
      : undefined
  });
}

/**
 * Check whether a `.gitignore` file content covers `.env` and `.agent-sessions`.
 * @param {string} content
 * @returns {{ envIgnored: boolean, sessionsIgnored: boolean }}
 */
function parseGitignoreCoverage(content) {
  let envIgnored = false;
  let sessionsIgnored = false;

  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    const normalized = trimmed.replace(/^\/+/, '').replace(/\/+\*?$/, '');
    if (normalized === '.env' || normalized === '.env*' || normalized === '*.env') {
      envIgnored = true;
    }
    if (normalized === '.agent-sessions') {
      sessionsIgnored = true;
    }
  }

  return { envIgnored, sessionsIgnored };
}

/**
 * 7. Check `.gitignore` existence and coverage for `.env` and `.agent-sessions`.
 * @param {string} [workspaceRoot]
 * @param {string} [appRoot]
 * @returns {Promise<HealthCheckResult>}
 */
async function checkEnvHygiene(workspaceRoot, appRoot) {
  const targetDir = [workspaceRoot, appRoot].find((dir) => dir && existsSync(join(dir, '.gitignore')))
    || workspaceRoot
    || appRoot;

  if (!targetDir) {
    return makeCheck({
      id: 'env_hygiene',
      group: 'security',
      label: 'Env & Session Hygiene',
      status: 'warn',
      value: 'unknown',
      detail: 'No workspace or app root provided to inspect .gitignore.',
      hint: 'Ensure .gitignore excludes .env and .agent-sessions/.'
    });
  }

  const gitignorePath = join(targetDir, '.gitignore');
  if (!existsSync(gitignorePath)) {
    return makeCheck({
      id: 'env_hygiene',
      group: 'security',
      label: 'Env & Session Hygiene',
      status: 'warn',
      value: '.gitignore missing',
      detail: `No .gitignore found in ${targetDir}.`,
      hint: 'Create .gitignore containing .env and .agent-sessions/ to avoid committing secrets or session data.'
    });
  }

  try {
    const content = await readFile(gitignorePath, 'utf8');
    const { envIgnored, sessionsIgnored } = parseGitignoreCoverage(content);
    const missing = [];
    if (!envIgnored) missing.push('.env');
    if (!sessionsIgnored) missing.push('.agent-sessions');

    if (missing.length === 0) {
      return makeCheck({
        id: 'env_hygiene',
        group: 'security',
        label: 'Env & Session Hygiene',
        status: 'pass',
        value: 'protected',
        detail: `.gitignore covers .env and .agent-sessions (${gitignorePath}).`
      });
    }

    return makeCheck({
      id: 'env_hygiene',
      group: 'security',
      label: 'Env & Session Hygiene',
      status: 'warn',
      value: `missing ${missing.join(', ')}`,
      detail: `.gitignore does not ignore: ${missing.join(', ')}.`,
      hint: `Add ${missing.join(' and ')} to .gitignore.`
    });
  } catch (err) {
    return makeCheck({
      id: 'env_hygiene',
      group: 'security',
      label: 'Env & Session Hygiene',
      status: 'warn',
      value: 'unreadable',
      detail: `Unable to read ${gitignorePath}: ${err instanceof Error ? err.message : String(err)}`,
      hint: 'Verify file permissions on .gitignore.'
    });
  }
}

/**
 * 8. Verify `workspaceRoot` exists and is readable/writable (read-only permission check).
 * @param {string} [workspaceRoot]
 * @returns {Promise<HealthCheckResult>}
 */
async function checkOutputsWritable(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    return makeCheck({
      id: 'outputs_writable',
      group: 'storage',
      label: 'Workspace Read/Write',
      status: 'fail',
      value: 'unset',
      detail: 'workspaceRoot is not configured.',
      hint: 'Configure a valid workspace directory.'
    });
  }

  const resolvedRoot = resolve(workspaceRoot);
  try {
    const info = await stat(resolvedRoot);
    if (!info.isDirectory()) {
      return makeCheck({
        id: 'outputs_writable',
        group: 'storage',
        label: 'Workspace Read/Write',
        status: 'fail',
        value: 'not a directory',
        detail: `Workspace path is not a directory: ${resolvedRoot}`,
        hint: 'Point workspaceRoot to an existing directory.'
      });
    }
    await access(resolvedRoot, fsConstants.R_OK | fsConstants.W_OK);
    return makeCheck({
      id: 'outputs_writable',
      group: 'storage',
      label: 'Workspace Read/Write',
      status: 'pass',
      value: 'readable & writable',
      detail: `Workspace directory is accessible (${resolvedRoot}).`
    });
  } catch (err) {
    return makeCheck({
      id: 'outputs_writable',
      group: 'storage',
      label: 'Workspace Read/Write',
      status: 'fail',
      value: 'inaccessible',
      detail: `Workspace check failed for ${resolvedRoot}: ${err instanceof Error ? err.message : String(err)}`,
      hint: 'Ensure the workspace directory exists and has read/write permissions.'
    });
  }
}

/**
 * 9. Count loaded extensions and MCP servers from the active runtime.
 * @param {any} runtime
 * @returns {Promise<HealthCheckResult>}
 */
async function checkExtensionsMcp(runtime) {
  if (!runtime) {
    return makeCheck({
      id: 'extensions_mcp',
      group: 'integrations',
      label: 'Extensions & MCP',
      status: 'warn',
      value: 'runtime unavailable',
      detail: 'No active runtime supplied to inspect extensions and MCP servers.',
      hint: 'Run diagnostics against an initialized runtime instance.'
    });
  }

  /** @type {any[]} */
  let extensions = [];
  if (typeof runtime.listExtensions === 'function') {
    try {
      const result = await runtime.listExtensions();
      if (Array.isArray(result)) extensions = result;
    } catch {
      extensions = [];
    }
  }

  /** @type {any[]} */
  let mcpServers = [];
  if (typeof runtime.mcpManager?.listServers === 'function') {
    try {
      const result = await runtime.mcpManager.listServers();
      if (Array.isArray(result)) mcpServers = result;
    } catch {
      mcpServers = [];
    }
  }

  const enabledExtensions = extensions.filter((ext) => ext?.enabled);
  const erroredExtensions = extensions.filter((ext) => Boolean(ext?.error));
  const connectedMcp = mcpServers.filter((srv) => Boolean(srv?.connected));

  const hasExtErrors = erroredExtensions.length > 0;
  const errNote = hasExtErrors
    ? `; load errors: ${erroredExtensions.map((ext) => ext.id || ext.name || 'unknown').join(', ')}`
    : '';

  return makeCheck({
    id: 'extensions_mcp',
    group: 'integrations',
    label: 'Extensions & MCP',
    status: hasExtErrors ? 'warn' : 'pass',
    value: `${enabledExtensions.length}/${extensions.length} ext, ${connectedMcp.length}/${mcpServers.length} MCP`,
    detail: `Extensions: ${enabledExtensions.length} enabled / ${extensions.length} discovered; MCP: ${connectedMcp.length} connected / ${mcpServers.length} configured${errNote}`,
    hint: hasExtErrors ? 'One or more extensions reported load errors; check extension configuration.' : undefined
  });
}

/**
 * Run all fast, read-only health diagnostics for the Q runtime and workspace.
 *
 * @param {Object} [options]
 * @param {string} [options.appRoot]
 * @param {string} [options.workspaceRoot]
 * @param {Record<string, any>} [options.config]
 * @param {any} [options.runtime]
 * @returns {Promise<HealthDoctorReport>}
 */
export async function runHealthDoctor({ appRoot, workspaceRoot, config = {}, runtime = null } = {}) {
  const startedAt = Date.now();
  const resolvedAppRoot = appRoot || runtime?.appRoot || '';
  const resolvedWorkspaceRoot = workspaceRoot || runtime?.workspaceRoot || '';

  const [
    sqliteCheck,
    gitCheck,
    ripgrepCheck,
    optionalMediaCheck,
    envHygieneCheck,
    outputsWritableCheck,
    extensionsMcpCheck
  ] = await Promise.all([
    checkSqliteStore(runtime),
    checkGitWorkspace(resolvedWorkspaceRoot),
    checkRipgrep(),
    checkOptionalMedia(resolvedAppRoot, config),
    checkEnvHygiene(resolvedWorkspaceRoot, resolvedAppRoot),
    checkOutputsWritable(resolvedWorkspaceRoot),
    checkExtensionsMcp(runtime)
  ]);

  /** @type {HealthCheckResult[]} */
  const checks = [
    checkNodeVersion(),
    sqliteCheck,
    checkModelConfig(config, runtime),
    gitCheck,
    ripgrepCheck,
    optionalMediaCheck,
    envHygieneCheck,
    outputsWritableCheck,
    extensionsMcpCheck
  ];

  const summary = { pass: 0, warn: 0, fail: 0 };
  for (const check of checks) {
    if (check.status === 'pass') summary.pass += 1;
    else if (check.status === 'warn') summary.warn += 1;
    else summary.fail += 1;
  }

  /** @type {HealthOverallStatus} */
  const status = summary.fail > 0 ? 'error' : (summary.warn > 0 ? 'warn' : 'healthy');

  return {
    status,
    checkedAt: new Date().toISOString(),
    durationMs: Math.max(0, Date.now() - startedAt),
    summary,
    checks
  };
}
