'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFile } = require('node:child_process');
const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  nativeTheme,
  safeStorage,
  session,
  shell
} = require('electron');
const { createUpdaterService } = require('./updater.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const IS_PACKAGED = app.isPackaged;
const CODE_ROOT = IS_PACKAGED ? path.join(process.resourcesPath, 'app-server') : REPO_ROOT;
const SERVER_ENTRY = path.join(CODE_ROOT, 'src', 'server.js');
const LAUNCHER_HTML = path.join(__dirname, 'launcher.html');
const PRELOAD_SCRIPT = path.join(__dirname, 'preload.cjs');
const APP_ICON_PATH = path.join(__dirname, 'icon.png');
const BUILTIN_SKILLS_DIR = path.join(CODE_ROOT, 'skills');

// Set app name early so Windows uses %APPDATA%\Q\ for per-user runtime data.
app.setName('Q');
const DEFAULT_DATA_ROOT = IS_PACKAGED ? app.getPath('userData') : REPO_ROOT;
if (IS_PACKAGED) {
  try {
    fs.mkdirSync(DEFAULT_DATA_ROOT, { recursive: true });
  } catch {
    // Handled during startup checks if directory creation fails.
  }
}

const MAX_LOG_LINES = 500;
const HEALTH_POLL_INTERVAL_MS = 250;
const HEALTH_REQUEST_TIMEOUT_MS = 1500;
const BOOT_TIMEOUT_MS = Math.max(5000, Number(process.env.DESKTOP_BOOT_TIMEOUT_MS) || 30000);
const APP_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'";

// --- CLI parsing ---

function parseArgs(argv) {
  const result = {
    smokeTest: false,
    workspace: null
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--smoke-test') {
      result.smokeTest = true;
    } else if (arg === '--workspace' && i + 1 < argv.length) {
      result.workspace = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--workspace=')) {
      result.workspace = arg.slice('--workspace='.length);
    }
  }
  return result;
}

const cliArgs = parseArgs(process.argv.slice(1));
const isSmokeTest = cliArgs.smokeTest;

// --- Runtime state ---

let currentWorkspace = path.resolve(
  cliArgs.workspace || process.env.AGENT_WORKSPACE_ROOT || DEFAULT_DATA_ROOT
);
let serverChild = null;
let serverPort = null;
let serverUrl = null;
let serverHealth = null;
let nodeRuntime = { command: 'node', version: 'unknown', isFallback: false };
let lastStatus = {
  phase: 'starting',
  step: 'port',
  title: '准备启动后端进程…',
  detail: '正在初始化桌面客户端。',
  workspaceRoot: currentWorkspace,
  nodeBinary: '',
  serverUrl: ''
};
let logs = [];
let bootGeneration = 0;
let isQuitting = false;
let quitCleanupPromise = null;
let smokeTempDir = null;
let cachedMasterKey = null;
let cachedMasterKeyDir = null;
const AUTO_CHECK_INITIAL_DELAY_MS = 4000;
const AUTO_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const AUTO_CHECK_FOCUS_MIN_AGE_MS = 60 * 60 * 1000;

let autoCheckTimer = null;
let autoCheckInterval = null;
let didScheduleAutoCheck = false;
let lastAutoCheckAt = 0;
let appTray = null;
let desktopPrefs = {
  globalShortcut: 'CommandOrControl+Shift+Q',
  notificationsEnabled: true,
  minimizeToTray: false
};
const windows = new Set();

const updater = createUpdaterService({
  appVersion: app.getVersion(),
  isPackaged: IS_PACKAGED,
  isSmokeTest,
  dataRoot: DEFAULT_DATA_ROOT,
  packageJsonPath: path.join(__dirname, 'package.json'),
  safeStorage,
  env: process.env,
  onStateChange: (snapshot) => broadcast('desktop:updater-state', snapshot),
  onLog: (stream, message) => appendLog(stream, message),
  prepareQuit: async () => {
    isQuitting = true;
    try {
      await performQuitCleanup();
    } catch (err) {
      isQuitting = false;
      quitCleanupPromise = null;
      throw err;
    }
  },
  onInstallFailed: ({ prepared } = {}) => {
    isQuitting = false;
    quitCleanupPromise = null;
    if (prepared && !serverChild) {
      startBackend({ navigateOnReady: true }).catch((err) => {
        appendLog('system', `Failed to restart backend after updater error: ${err.message}`);
      });
    }
  }
});

// --- Single-instance lock (bypassed for --smoke-test so verification always runs) ---

if (!isSmokeTest) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    process.exit(0);
  }
  app.on('second-instance', () => {
    const existing = getPrimaryWindow();
    if (existing) {
      if (existing.isMinimized()) existing.restore();
      existing.focus();
    } else if (app.isReady()) {
      createWindow();
    }
  });
}

// --- Logging & broadcast helpers ---

function appendLog(stream, chunk) {
  const text = String(chunk ?? '');
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (!line.length) continue;
    const entry = {
      stream,
      text: line,
      timestamp: new Date().toISOString()
    };
    logs.push(entry);
    if (logs.length > MAX_LOG_LINES) {
      logs.splice(0, logs.length - MAX_LOG_LINES);
    }
    broadcast('desktop:log', entry);
  }
}

function setStatus(patch) {
  lastStatus = {
    ...lastStatus,
    ...patch,
    workspaceRoot: currentWorkspace,
    nodeBinary: formatNodeRuntime(nodeRuntime),
    serverUrl: serverUrl || ''
  };
  broadcast('desktop:status', lastStatus);
}

function broadcast(channel, payload) {
  for (const win of windows) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }
}

function formatNodeRuntime(runtime) {
  if (!runtime) return '-';
  return runtime.isFallback
    ? `Electron Node (${runtime.version}, fallback)`
    : `${runtime.command} (${runtime.version})`;
}

function getPrimaryWindow() {
  for (const win of windows) {
    if (!win.isDestroyed()) return win;
  }
  return null;
}

// --- .env loading (tolerant of missing files; repo root .env serves as fallback) ---

function parseEnvFile(filePath) {
  const parsed = {};
  try {
    if (!fs.existsSync(filePath)) return parsed;
    const text = fs.readFileSync(filePath, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*([^#=]+?)\s*=\s*(.*?)\s*$/);
      if (match) {
        parsed[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
      }
    }
  } catch (err) {
    appendLog('system', `Warning: failed to read ${filePath}: ${err.message}`);
  }
  return parsed;
}

function sameDirPath(a, b) {
  const ra = path.resolve(String(a || ''));
  const rb = path.resolve(String(b || ''));
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function writeFileAtomic(targetPath, data, mode) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, data, mode ? { mode } : undefined);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

async function loadOrCreateMasterKey(userDataDir, safeStorageRef) {
  if (typeof process.env.Q_MASTER_KEY === 'string' && process.env.Q_MASTER_KEY.trim()) {
    return process.env.Q_MASTER_KEY;
  }
  if (!safeStorageRef) {
    return null;
  }

  const useAsync =
    typeof safeStorageRef.isAsyncEncryptionAvailable === 'function' &&
    typeof safeStorageRef.encryptStringAsync === 'function' &&
    typeof safeStorageRef.decryptStringAsync === 'function';

  let available = false;
  if (useAsync) {
    try {
      available = Boolean(await safeStorageRef.isAsyncEncryptionAvailable());
    } catch (err) {
      appendLog(
        'system',
        `Warning: failed to check async safeStorage availability (${err?.message || 'unknown error'}).`
      );
      return null;
    }
  } else if (typeof safeStorageRef.isEncryptionAvailable === 'function') {
    available = Boolean(safeStorageRef.isEncryptionAvailable());
  }

  if (!available) {
    return null;
  }

  const resolvedDir = path.resolve(String(userDataDir || ''));
  if (cachedMasterKey && cachedMasterKeyDir === resolvedDir) {
    return cachedMasterKey;
  }

  const keyFile = path.join(resolvedDir, 'master-key.dpapi');
  if (fs.existsSync(keyFile)) {
    try {
      const encrypted = fs.readFileSync(keyFile);
      let decrypted;
      let shouldReEncrypt = false;
      if (useAsync) {
        const res = await safeStorageRef.decryptStringAsync(encrypted);
        decrypted = res && typeof res === 'object' ? res.result : res;
        shouldReEncrypt = Boolean(res && typeof res === 'object' && res.shouldReEncrypt === true);
      } else {
        decrypted = safeStorageRef.decryptString(encrypted);
      }
      const trimmed = typeof decrypted === 'string' ? decrypted.trim() : '';
      if (!trimmed) {
        throw new Error('Decrypted master key is empty.');
      }
      if (useAsync && shouldReEncrypt) {
        try {
          const reEncrypted = await safeStorageRef.encryptStringAsync(trimmed);
          if (Buffer.isBuffer(reEncrypted) && reEncrypted.length > 0) {
            writeFileAtomic(keyFile, reEncrypted, 0o600);
          }
        } catch (reErr) {
          appendLog(
            'system',
            `Warning: failed to re-encrypt DPAPI master key after rotation (${reErr?.message || 'unknown error'}).`
          );
        }
      }
      cachedMasterKey = trimmed;
      cachedMasterKeyDir = resolvedDir;
      return cachedMasterKey;
    } catch (err) {
      // Do NOT overwrite an existing key file on decrypt failure so encrypted DB data isn't orphaned.
      appendLog(
        'system',
        `Warning: failed to decrypt DPAPI master key; leaving Q_MASTER_KEY unset without overwriting existing key (${err?.message || 'unknown error'}).`
      );
      return null;
    }
  }

  try {
    const generated = crypto.randomBytes(32).toString('hex');
    const encrypted = useAsync
      ? await safeStorageRef.encryptStringAsync(generated)
      : safeStorageRef.encryptString(generated);
    writeFileAtomic(keyFile, encrypted, 0o600);
    cachedMasterKey = generated;
    cachedMasterKeyDir = resolvedDir;
    return cachedMasterKey;
  } catch (err) {
    appendLog(
      'system',
      `Warning: failed to create DPAPI master key (${err?.message || 'unknown error'}).`
    );
    return null;
  }
}

async function buildChildEnv(port, workspaceDir) {
  const dataRootEnv = parseEnvFile(path.join(DEFAULT_DATA_ROOT, '.env'));
  const workspaceEnv =
    !sameDirPath(workspaceDir, DEFAULT_DATA_ROOT)
      ? parseEnvFile(path.join(workspaceDir, '.env'))
      : {};

  // Precedence: explicit process.env > workspace .env > per-user dataRoot .env
  // Never read .env from CODE_ROOT when packaged so app files stay 100% personal-data-free.
  const env = {
    ...dataRootEnv,
    ...workspaceEnv,
    ...process.env,
    PORT: String(port),
    PERMISSION_MODE: process.env.PERMISSION_MODE || workspaceEnv.PERMISSION_MODE || dataRootEnv.PERMISSION_MODE || 'ask',
    ...(IS_PACKAGED ? {
      SESSION_STORE: process.env.SESSION_STORE || workspaceEnv.SESSION_STORE || dataRootEnv.SESSION_STORE || 'sqlite',
      OUTPUT_DIR: process.env.OUTPUT_DIR || workspaceEnv.OUTPUT_DIR || dataRootEnv.OUTPUT_DIR || 'outputs',
      Q_BUILTIN_SKILLS_DIR: BUILTIN_SKILLS_DIR
    } : {})
  };

  if (nodeRuntime.isFallback) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }

  if (isSmokeTest && smokeTempDir) {
    env.SESSION_DIR = smokeTempDir;
    env.SESSION_STORE = 'jsonl';
  }

  if (!isSmokeTest && !(typeof env.Q_MASTER_KEY === 'string' && env.Q_MASTER_KEY.trim())) {
    const masterKey = await loadOrCreateMasterKey(path.join(DEFAULT_DATA_ROOT, '.agent-data'), safeStorage);
    if (masterKey) {
      env.Q_MASTER_KEY = masterKey;
    }
  }

  return env;
}

function resolveSessionsDir() {
  if (isSmokeTest && smokeTempDir) return smokeTempDir;
  const dataRootEnv = parseEnvFile(path.join(DEFAULT_DATA_ROOT, '.env'));
  const workspaceEnv =
    !sameDirPath(currentWorkspace, DEFAULT_DATA_ROOT)
      ? parseEnvFile(path.join(currentWorkspace, '.env'))
      : {};
  const configured =
    process.env.SESSION_DIR ||
    workspaceEnv.SESSION_DIR ||
    dataRootEnv.SESSION_DIR ||
    '.agent-sessions';
  return path.isAbsolute(configured)
    ? configured
    : path.resolve(currentWorkspace, configured);
}

// --- Node runtime & port helpers ---

function detectNodeRuntime() {
  // Always use Electron's bundled Node (with native node:sqlite) in packaged builds so
  // recipients never need a matching system Node.js version installed.
  if (IS_PACKAGED) {
    return {
      command: process.execPath,
      version: `v${process.versions.node}`,
      isFallback: true
    };
  }
  const probe = spawnSync('node', ['-v'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000
  });
  if (!probe.error && probe.status === 0) {
    const version = (probe.stdout || '').trim() || 'unknown';
    return { command: 'node', version, isFallback: false };
  }
  appendLog(
    'system',
    `System "node" not available on PATH (${probe.error?.message || `exit ${probe.status}`}); falling back to bundled Electron runtime.`
  );
  return {
    command: process.execPath,
    version: `v${process.versions.node}`,
    isFallback: true
  };
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string') {
        probe.close(() => reject(new Error('Failed to allocate ephemeral port.')));
        return;
      }
      const { port } = address;
      probe.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function checkHealthOnce(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: HEALTH_REQUEST_TIMEOUT_MS }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (body.length < 65536) body += chunk;
      });
      res.on('end', () => {
        if (res.statusCode === 200) {
          let data = null;
          try {
            data = body ? JSON.parse(body) : null;
          } catch {
            data = null;
          }
          resolve({ ok: true, statusCode: 200, data });
        } else {
          resolve({ ok: false, statusCode: res.statusCode, error: `HTTP ${res.statusCode}` });
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('Health check timed out'));
    });
    req.on('error', (err) => {
      resolve({ ok: false, error: err.message });
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(port, child, generation, timeoutMs) {
  const healthUrl = `http://127.0.0.1:${port}/api/health`;
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response yet';

  while (Date.now() < deadline) {
    if (generation !== bootGeneration) {
      throw new Error('Backend startup superseded by a newer restart.');
    }
    if (!child || child.exitCode !== null || child.killed) {
      throw new Error(
        `Backend exited early (code=${child?.exitCode ?? 'unknown'}, signal=${child?.signalCode ?? 'none'}).`
      );
    }

    const result = await checkHealthOnce(healthUrl);
    if (result.ok) return result.data;
    lastError = result.error || lastError;
    await delay(HEALTH_POLL_INTERVAL_MS);
  }

  throw new Error(`Timed out waiting for ${healthUrl} after ${timeoutMs}ms (${lastError}).`);
}

// --- Child process lifecycle ---

function killChildSync(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000
      });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // Process may already be gone.
  }
}

function stopBackend() {
  const child = serverChild;
  serverChild = null;
  serverPort = null;
  serverUrl = null;
  serverHealth = null;

  if (!child || child.exitCode !== null) {
    return Promise.resolve();
  }

  const pid = child.pid;
  appendLog('system', `Stopping backend server (PID ${pid})…`);

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      resolve();
    };

    child.once('exit', finish);
    child.once('error', finish);

    const forceTimer = setTimeout(() => {
      if (child.exitCode === null) {
        if (process.platform === 'win32' && pid) {
          execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => finish());
        } else {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already gone.
          }
          finish();
        }
      } else {
        finish();
      }
    }, 3000);

    try {
      if (process.platform === 'win32' && pid) {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
          // Wait for 'exit' event or forceTimer.
        });
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      finish();
    }
  });
}

async function showLauncherInAllWindows() {
  const tasks = [];
  for (const win of windows) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      const current = win.webContents.getURL();
      if (!current.startsWith('file://') || !current.endsWith('launcher.html')) {
        tasks.push(win.loadFile(LAUNCHER_HTML).catch(() => {}));
      }
    }
  }
  await Promise.all(tasks);
}

async function navigateWindowsToApp(url) {
  const tasks = [];
  for (const win of windows) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      tasks.push(win.loadURL(url).catch((err) => {
        appendLog('system', `Failed to load ${url}: ${err.message}`);
      }));
    }
  }
  await Promise.all(tasks);
}

async function startBackend({ navigateOnReady = true } = {}) {
  bootGeneration += 1;
  const generation = bootGeneration;

  logs = [];
  await stopBackend();
  if (generation !== bootGeneration) {
    return { ok: false, error: 'Superseded by another start.' };
  }

  if (navigateOnReady) {
    await showLauncherInAllWindows();
  }

  nodeRuntime = detectNodeRuntime();
  setStatus({
    phase: 'starting',
    step: 'port',
    title: '正在分配本地端口并检查环境…',
    detail: `运行时：${formatNodeRuntime(nodeRuntime)}`
  });

  if (!fs.existsSync(SERVER_ENTRY)) {
    const message = `找不到后端入口文件：${SERVER_ENTRY}`;
    appendLog('system', message);
    setStatus({ phase: 'error', step: 'port', title: '找不到后端文件', detail: message });
    broadcast('desktop:server-error', { step: 'port', title: '找不到后端文件', message });
    return { ok: false, error: message };
  }

  if (!fs.existsSync(currentWorkspace) || !fs.statSync(currentWorkspace).isDirectory()) {
    const message = `工作区目录不存在或不是文件夹：${currentWorkspace}`;
    appendLog('system', message);
    setStatus({ phase: 'error', step: 'port', title: '工作区目录无效', detail: message });
    broadcast('desktop:server-error', { step: 'port', title: '工作区目录无效', message });
    return { ok: false, error: message };
  }

  let port;
  try {
    port = await findFreePort();
  } catch (err) {
    const message = `分配空闲端口失败：${err.message}`;
    appendLog('system', message);
    setStatus({ phase: 'error', step: 'port', title: '端口分配失败', detail: message });
    broadcast('desktop:server-error', { step: 'port', title: '端口分配失败', message });
    return { ok: false, error: message };
  }

  if (generation !== bootGeneration) {
    return { ok: false, error: 'Superseded by another start.' };
  }

  const targetUrl = `http://127.0.0.1:${port}/`;
  serverPort = port;
  serverUrl = targetUrl;

  setStatus({
    phase: 'starting',
    step: 'spawn',
    title: '正在启动 Agent 后端服务…',
    detail: `${targetUrl} · cwd: ${currentWorkspace}`
  });

  appendLog(
    'system',
    `Spawning ${nodeRuntime.command} ${SERVER_ENTRY} on port ${port} (cwd: ${currentWorkspace})`
  );

  const childEnv = await buildChildEnv(port, currentWorkspace);
  if (generation !== bootGeneration) {
    return { ok: false, error: 'Superseded by another start.' };
  }

  const child = spawn(nodeRuntime.command, [SERVER_ENTRY], {
    cwd: currentWorkspace,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  serverChild = child;

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => appendLog('stdout', chunk));

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => appendLog('stderr', chunk));

  child.on('error', (err) => {
    appendLog('system', `Failed to spawn backend: ${err.message}`);
    if (generation === bootGeneration && !isQuitting) {
      setStatus({ phase: 'error', step: 'spawn', title: '后端进程启动失败', detail: err.message });
      broadcast('desktop:server-error', { step: 'spawn', title: '后端进程启动失败', message: err.message });
    }
  });

  child.on('exit', (code, signal) => {
    appendLog('system', `Backend process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
    if (serverChild === child) {
      serverChild = null;
    }
  });

  setStatus({
    phase: 'starting',
    step: 'health',
    title: '等待后端健康检查就绪…',
    detail: `GET http://127.0.0.1:${port}/api/health`
  });

  try {
    const health = await waitForHealth(port, child, generation, BOOT_TIMEOUT_MS);
    if (generation !== bootGeneration) {
      return { ok: false, error: 'Superseded by another start.' };
    }
    serverHealth = health;
    appendLog('system', `Backend healthy at ${targetUrl}`);
    setStatus({
      phase: 'ready',
      step: 'load',
      title: '服务已就绪，正在加载工作台…',
      detail: targetUrl
    });
    broadcast('desktop:server-ready', { serverUrl: targetUrl, port, health });

    if (navigateOnReady) {
      await navigateWindowsToApp(targetUrl);
    }

    return { ok: true, serverUrl: targetUrl, port, health };
  } catch (err) {
    if (generation !== bootGeneration) {
      return { ok: false, error: err.message };
    }
    appendLog('system', `Startup failed: ${err.message}`);
    await stopBackend();
    setStatus({
      phase: 'error',
      step: 'health',
      title: '后端启动失败',
      detail: err.message
    });
    broadcast('desktop:server-error', { step: 'health', title: '后端启动失败', message: err.message });
    return { ok: false, error: err.message };
  }
}

// --- Security helpers ---

function isSafeExternalUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isAllowedNavigation(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'file:') {
      return path.resolve(decodeURIComponent(parsed.pathname.replace(/^\/([a-zA-Z]:)/, '$1'))) === path.resolve(LAUNCHER_HTML);
    }
    if (serverPort && parsed.protocol === 'http:') {
      return parsed.hostname === '127.0.0.1' && Number(parsed.port || 80) === serverPort;
    }
    return false;
  } catch {
    return false;
  }
}

function installCspHeaderHook() {
  if (!session?.defaultSession?.webRequest) return;
  session.defaultSession.webRequest.onHeadersReceived(
    { urls: ['http://127.0.0.1:*/*'] },
    (details, callback) => {
      const responseHeaders = { ...(details.responseHeaders || {}) };
      let parsed;
      try {
        parsed = new URL(details.url);
      } catch {
        callback({ responseHeaders });
        return;
      }
      if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
        callback({ responseHeaders });
        return;
      }
      const hasCsp = Object.keys(responseHeaders).some(
        (key) => key.toLowerCase() === 'content-security-policy'
      );
      if (!hasCsp) {
        responseHeaders['Content-Security-Policy'] = [APP_CSP];
      }
      callback({ responseHeaders });
    }
  );
}

// --- BrowserWindow creation ---

let appIcon = null;

function loadAppIcon() {
  if (appIcon) return appIcon;
  try {
    if (fs.existsSync(APP_ICON_PATH)) {
      const img = nativeImage.createFromPath(APP_ICON_PATH);
      if (!img.isEmpty()) {
        appIcon = img;
        return appIcon;
      }
    }
  } catch (err) {
    appendLog('system', `Warning: failed to load app icon: ${err.message}`);
  }
  return null;
}

function createWindow({ show = true, autoLoad = true } = {}) {
  const icon = loadAppIcon();
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    show,
    backgroundColor: '#151413',
    darkTheme: true,
    autoHideMenuBar: true,
    title: 'Q',
    ...(icon ? { icon } : {}),
    webPreferences: {
      preload: PRELOAD_SCRIPT,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  });

  windows.add(win);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (isAllowedNavigation(targetUrl)) return;
    event.preventDefault();
    if (isSafeExternalUrl(targetUrl)) {
      shell.openExternal(targetUrl).catch(() => {});
    }
  });

  win.on('closed', () => {
    windows.delete(win);
  });

  if (autoLoad) {
    if (serverUrl && lastStatus.phase === 'ready') {
      win.loadURL(serverUrl).catch((err) => {
        if (err && err.code !== 'ERR_ABORTED' && !win.isDestroyed()) {
          win.loadFile(LAUNCHER_HTML).catch(() => {});
        }
      });
    } else {
      win.loadFile(LAUNCHER_HTML).catch((err) => {
        if (err && err.code !== 'ERR_ABORTED') {
          appendLog('system', `Failed to load launcher.html: ${err.message}`);
        }
      });
    }
  }

  return win;
}

// --- Application Menu ---

function postLocalServerJson(port, pathname, payload, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload ?? {});
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathname,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (raw.length < 256 * 1024) raw += chunk;
        });
        res.on('end', () => {
          let data = null;
          try {
            data = raw ? JSON.parse(raw) : null;
          } catch {
            data = null;
          }
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ ok: true, statusCode: res.statusCode, data });
          } else {
            const msg = data?.error || data?.message || `HTTP ${res.statusCode || 500}`;
            resolve({ ok: false, statusCode: res.statusCode || 500, error: msg, data });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('请求后端超时'));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function chooseWorkspaceInteractive(parentWindow) {
  const win = parentWindow || getPrimaryWindow() || undefined;
  const result = await dialog.showOpenDialog(win, {
    title: '打开项目文件夹',
    defaultPath: currentWorkspace,
    properties: ['openDirectory', 'createDirectory']
  });
  if (result.canceled || !result.filePaths.length) {
    return { canceled: true, workspaceRoot: currentWorkspace };
  }
  const nextDir = path.resolve(result.filePaths[0]);

  // When the backend is already running, hot-open & register the folder as a project workspace
  // inside the existing appRoot database instead of restarting backend into an isolated empty DB.
  if (serverChild && serverChild.exitCode === null && serverPort && lastStatus.phase === 'ready') {
    try {
      const openRes = await postLocalServerJson(serverPort, '/api/workspaces/open', {
        path: nextDir,
        activate: true
      });
      if (openRes.ok && openRes.data) {
        appendLog('system', `Hot-opened project workspace: ${nextDir}`);
        broadcast('desktop:workspace-opened', openRes.data);
        return {
          canceled: false,
          ok: true,
          workspaceRoot: openRes.data.workspaceRoot || nextDir,
          restarted: false,
          workspace: openRes.data.workspace || null
        };
      }
      const errMsg = openRes.error || '打开项目空间失败';
      appendLog('system', `Failed to hot-open workspace ${nextDir}: ${errMsg}`);
      if (win && !win.isDestroyed()) {
        await dialog.showMessageBox(win, {
          type: 'warning',
          title: '无法切换项目空间',
          message: errMsg
        });
      }
      return {
        canceled: false,
        ok: false,
        error: errMsg,
        workspaceRoot: currentWorkspace,
        restarted: false
      };
    } catch (err) {
      const errMsg = err?.message || '无法连接本地后端服务';
      appendLog('system', `Error hot-opening workspace ${nextDir}: ${errMsg}`);
      if (win && !win.isDestroyed()) {
        await dialog.showMessageBox(win, {
          type: 'warning',
          title: '无法切换项目空间',
          message: errMsg
        });
      }
      return {
        canceled: false,
        ok: false,
        error: errMsg,
        workspaceRoot: currentWorkspace,
        restarted: false
      };
    }
  }

  // Fallback when backend has not booted yet (e.g. launcher recovery screen).
  if (nextDir === currentWorkspace && serverChild) {
    return { canceled: false, workspaceRoot: currentWorkspace, restarted: false };
  }
  currentWorkspace = nextDir;
  appendLog('system', `Switching workspace to ${currentWorkspace}`);
  const startResult = await startBackend({ navigateOnReady: true });
  return {
    canceled: false,
    workspaceRoot: currentWorkspace,
    restarted: true,
    ...startResult
  };
}

async function openSessionsFolder() {
  const dir = resolveSessionsDir();
  try {
    await fsp.mkdir(dir, { recursive: true });
  } catch (err) {
    appendLog('system', `Could not create sessions directory ${dir}: ${err.message}`);
  }
  const errorMessage = await shell.openPath(dir);
  return { ok: !errorMessage, path: dir, error: errorMessage || null };
}

async function openRepoDocs() {
  const readmePath = path.join(CODE_ROOT, 'README.md');
  const designPath = path.join(CODE_ROOT, 'DESIGN.md');
  const target = fs.existsSync(readmePath) ? readmePath : designPath;
  if (fs.existsSync(target)) {
    await shell.openPath(target);
    return { ok: true, path: target };
  }
  await shell.openPath(DEFAULT_DATA_ROOT);
  return { ok: true, path: DEFAULT_DATA_ROOT };
}

function triggerWorkbenchShortcut(key, code, fallbackSelector) {
  const win = BrowserWindow.getFocusedWindow() || getPrimaryWindow();
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  const payload = JSON.stringify({ key, code, isMac: process.platform === 'darwin', fallbackSelector });
  win.webContents.executeJavaScript(`
    (() => {
      const { key, code, isMac, fallbackSelector } = ${payload};
      const ev = new KeyboardEvent('keydown', {
        key,
        code,
        ctrlKey: !isMac,
        metaKey: isMac,
        bubbles: true,
        cancelable: true
      });
      const notCancelled = document.dispatchEvent(ev);
      if (notCancelled && fallbackSelector) {
        document.querySelector(fallbackSelector)?.click();
      }
    })();
  `).catch(() => {});
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'New Window',
          accelerator: 'CmdOrCtrl+Shift+N',
          click: () => createWindow()
        },
        {
          label: 'Choose Workspace Folder…',
          accelerator: 'CmdOrCtrl+O',
          click: () => {
            chooseWorkspaceInteractive().catch((err) => appendLog('system', err.message));
          }
        },
        {
          label: 'Open Sessions Folder',
          click: () => {
            openSessionsFolder().catch((err) => appendLog('system', err.message));
          }
        },
        { type: 'separator' },
        {
          label: 'Restart Backend',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: () => {
            startBackend({ navigateOnReady: true }).catch((err) => appendLog('system', err.message));
          }
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        ...(isMac ? [{ role: 'pasteAndMatchStyle' }] : []),
        { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Command Palette',
          accelerator: 'CmdOrCtrl+K',
          click: () => triggerWorkbenchShortcut('k', 'KeyK', '#open-palette')
        },
        { type: 'separator' },
        {
          label: 'Toggle Left Dock',
          accelerator: 'CmdOrCtrl+B',
          click: () => triggerWorkbenchShortcut('b', 'KeyB', '#toggle-left')
        },
        {
          label: 'Toggle Terminal',
          accelerator: 'CmdOrCtrl+J',
          click: () => triggerWorkbenchShortcut('j', 'KeyJ', '#toggle-terminal')
        },
        {
          label: 'Toggle Inspector',
          accelerator: 'CmdOrCtrl+I',
          click: () => triggerWorkbenchShortcut('i', 'KeyI', '#toggle-inspector')
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Check for Updates…',
          click: () => {
            checkUpdatesFromMenu().catch((err) => appendLog('system', err.message));
          }
        },
        { type: 'separator' },
        {
          label: 'Open Repo Docs',
          click: () => {
            openRepoDocs().catch((err) => appendLog('system', err.message));
          }
        }
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function checkUpdatesFromMenu() {
  const win = BrowserWindow.getFocusedWindow() || getPrimaryWindow();
  lastAutoCheckAt = Date.now();
  const snap = await updater.checkForUpdates({ silent: false });
  if (snap.status === 'available') {
    const res = await dialog.showMessageBox(win || undefined, {
      type: 'info',
      title: '发现新版本',
      message: `发现 Q v${snap.availableVersion}（当前版本 v${snap.currentVersion}）`,
      detail: snap.releaseNotes || '请在“设置 → 软件更新”中查看详情并下载更新。',
      buttons: ['立即下载', '稍后'],
      defaultId: 0,
      cancelId: 1
    });
    if (res.response === 0) {
      try {
        const dlSnap = await updater.downloadUpdate();
        if (dlSnap?.status === 'error') {
          await dialog.showMessageBox(win || undefined, {
            type: 'warning',
            title: '下载更新失败',
            message: dlSnap.error || '下载更新失败，请稍后重试。'
          });
        } else if (dlSnap?.status === 'downloaded') {
          const installChoice = await dialog.showMessageBox(win || undefined, {
            type: 'info',
            title: '更新已就绪',
            message: `Q v${dlSnap.availableVersion} 已下载完成，是否立即重启并安装？`,
            buttons: ['立即重启并安装', '稍后'],
            defaultId: 0,
            cancelId: 1
          });
          if (installChoice.response === 0) {
            const installRes = await updater.installUpdate();
            if (installRes && installRes.ok === false) {
              await dialog.showMessageBox(win || undefined, {
                type: 'warning',
                title: '安装失败',
                message: installRes.error || '无法启动安装程序，请稍后重试。'
              });
            }
          }
        }
      } catch (err) {
        await dialog.showMessageBox(win || undefined, {
          type: 'warning',
          title: '下载更新失败',
          message: err?.message || '下载更新失败。'
        });
      }
    }
  } else if (snap.status === 'not-available') {
    await dialog.showMessageBox(win || undefined, {
      type: 'info',
      title: '检查更新',
      message: `当前已是最新版本（v${snap.currentVersion}）。`
    });
  } else if (snap.status === 'error' || snap.status === 'disabled') {
    await dialog.showMessageBox(win || undefined, {
      type: snap.status === 'disabled' ? 'info' : 'warning',
      title: '检查更新',
      message: snap.error || '暂时无法检查更新。'
    });
  }
}

function assertTrustedIpcSender(event) {
  const frameUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
  if (!frameUrl || !isAllowedNavigation(frameUrl)) {
    throw new Error('Rejected IPC request from untrusted frame.');
  }
}

// --- IPC handlers (whitelisted) ---

function registerIpcHandlers() {
  ipcMain.handle('desktop:get-info', () => ({
    appName: app.getName(),
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    electronNodeVersion: process.versions.node,
    nodeBinary: formatNodeRuntime(nodeRuntime),
    nodeFallback: nodeRuntime.isFallback,
    repoRoot: CODE_ROOT,
    dataRoot: DEFAULT_DATA_ROOT,
    isPackaged: IS_PACKAGED,
    workspaceRoot: currentWorkspace,
    sessionsDir: resolveSessionsDir(),
    serverUrl,
    serverPort,
    health: serverHealth,
    lastStatus
  }));

  ipcMain.handle('desktop:get-server-url', () => serverUrl);

  ipcMain.handle('desktop:open-external', async (_event, url) => {
    if (!isSafeExternalUrl(url)) {
      return { ok: false, error: 'Only http(s) URLs are allowed.' };
    }
    await shell.openExternal(url);
    return { ok: true };
  });

  ipcMain.handle('desktop:reveal-local-file', (event, rawPath) => {
    assertTrustedIpcSender(event);
    const cleaned = String(rawPath ?? '').trim();
    if (!cleaned || /[\x00-\x1f\x7f]/.test(cleaned)) {
      return { ok: false, reason: 'invalid_path' };
    }
    // Reject UNC network paths (\\server\share or //server/share) and Windows device prefixes.
    if (/^\\\\|^\/\//.test(cleaned)) {
      return { ok: false, reason: 'unc_blocked' };
    }
    if (!path.isAbsolute(cleaned)) {
      return { ok: false, reason: 'not_absolute' };
    }
    const resolved = path.resolve(cleaned);
    if (/^\\\\|^\/\//.test(resolved)) {
      return { ok: false, reason: 'unc_blocked' };
    }
    if (!fs.existsSync(resolved)) {
      return { ok: false, reason: 'not_found', path: resolved };
    }
    // Highlights file/folder in Explorer without executing it.
    shell.showItemInFolder(resolved);
    return { ok: true, path: resolved };
  });

  ipcMain.handle('desktop:open-sessions-folder', () => openSessionsFolder());

  ipcMain.handle('desktop:select-workspace', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return chooseWorkspaceInteractive(win);
  });

  ipcMain.handle('desktop:pick-folder', async (event, rawOptions) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    const candidate = (senderWin && !senderWin.isDestroyed()) ? senderWin : getPrimaryWindow();
    const win = (candidate && !candidate.isDestroyed()) ? candidate : null;
    const opts = rawOptions && typeof rawOptions === 'object' ? rawOptions : {};
    const customTitle = typeof opts.title === 'string'
      ? opts.title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 120)
      : '';
    const dialogOptions = {
      title: customTitle || '选择项目文件夹',
      properties: ['openDirectory', 'createDirectory']
    };
    if (typeof opts.defaultPath === 'string') {
      const candidatePath = opts.defaultPath.trim();
      if (
        candidatePath &&
        !/[\x00-\x1f\x7f]/.test(candidatePath) &&
        !/^\\\\|^\/\//.test(candidatePath) &&
        path.isAbsolute(candidatePath)
      ) {
        try {
          if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isDirectory()) {
            dialogOptions.defaultPath = candidatePath;
          }
        } catch {
          // Ignore invalid defaultPath.
        }
      }
    }
    const result = win
      ? await dialog.showOpenDialog(win, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return { ok: false, canceled: true, path: null };
    }
    return { ok: true, canceled: false, path: result.filePaths[0] };
  });

  ipcMain.handle('desktop:restart-server', () => startBackend({ navigateOnReady: true }));

  ipcMain.handle('desktop:get-logs', () => logs.slice());

  ipcMain.handle('desktop:get-prefs', (event) => {
    assertTrustedIpcSender(event);
    return { ...desktopPrefs };
  });

  ipcMain.handle('desktop:set-prefs', (event, patch) => {
    assertTrustedIpcSender(event);
    if (patch && typeof patch === 'object') {
      if (typeof patch.notificationsEnabled === 'boolean') {
        desktopPrefs.notificationsEnabled = patch.notificationsEnabled;
      }
      if (typeof patch.minimizeToTray === 'boolean') {
        desktopPrefs.minimizeToTray = patch.minimizeToTray;
      }
    }
    return { ok: true, prefs: { ...desktopPrefs } };
  });

  ipcMain.handle('desktop:notify', (event, payload = {}) => {
    assertTrustedIpcSender(event);
    if (!desktopPrefs.notificationsEnabled || !Notification.isSupported()) {
      return { ok: false, skipped: true };
    }
    const title = String(payload?.title || 'Q').trim().slice(0, 100);
    const body = String(payload?.body || '').trim().slice(0, 300);
    const icon = loadAppIcon() || undefined;
    const notif = new Notification({ title, body, icon });
    notif.on('click', () => {
      const win = getPrimaryWindow();
      if (win) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
    });
    notif.show();
    return { ok: true };
  });

  ipcMain.handle('desktop:updater-get-state', (event) => {
    assertTrustedIpcSender(event);
    return updater.getSnapshot();
  });

  ipcMain.handle('desktop:updater-save-config', async (event, patch) => {
    try {
      assertTrustedIpcSender(event);
      return { ok: true, state: await updater.saveConfig(patch) };
    } catch (err) {
      return { ok: false, error: err?.message || '保存更新配置失败。' };
    }
  });

  ipcMain.handle('desktop:updater-check', async (event) => {
    try {
      assertTrustedIpcSender(event);
      lastAutoCheckAt = Date.now();
      const state = await updater.checkForUpdates({ silent: false });
      return { ok: true, state };
    } catch (err) {
      return { ok: false, error: err?.message || '检查更新失败。' };
    }
  });

  ipcMain.handle('desktop:updater-download', async (event) => {
    try {
      assertTrustedIpcSender(event);
      const state = await updater.downloadUpdate();
      return { ok: true, state };
    } catch (err) {
      return { ok: false, error: err?.message || '下载更新失败。' };
    }
  });

  ipcMain.handle('desktop:updater-install', async (event) => {
    try {
      assertTrustedIpcSender(event);
      const res = await updater.installUpdate();
      if (res && res.ok === false) {
        isQuitting = false;
        quitCleanupPromise = null;
      }
      return res;
    } catch (err) {
      isQuitting = false;
      quitCleanupPromise = null;
      return { ok: false, error: err?.message || '重启安装失败。' };
    }
  });
}

// --- Smoke test runner (--smoke-test) ---

async function runSmokeTest() {
  let exitCode = 1;
  try {
    smokeTempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-desktop-smoke-'));
    console.log(`[smoke-test] starting backend (cwd=${currentWorkspace}, tempSessions=${smokeTempDir})`);

    const startResult = await startBackend({ navigateOnReady: false });
    if (!startResult.ok) {
      throw new Error(`Backend failed to start: ${startResult.error}`);
    }

    console.log(`[smoke-test] /api/health OK at ${startResult.serverUrl}`);
    const win = createWindow({ show: false, autoLoad: false });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for page load.')), 15000);
      win.webContents.once('did-finish-load', () => {
        clearTimeout(timer);
        resolve();
      });
      win.webContents.once('did-fail-load', (_event, errorCode, errorDescription, validatedUrl) => {
        clearTimeout(timer);
        reject(new Error(`Page failed to load (${errorCode}): ${errorDescription} [${validatedUrl}]`));
      });
      win.loadURL(startResult.serverUrl).catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const pageInfo = await win.webContents.executeJavaScript(
      `({ title: document.title, bodyLen: (document.body?.innerText || '').trim().length, url: location.href })`,
      true
    );

    if (!pageInfo || pageInfo.bodyLen === 0) {
      throw new Error(`Loaded page appears empty: ${JSON.stringify(pageInfo)}`);
    }

    console.log(
      `[smoke-test] PASS — node=${formatNodeRuntime(nodeRuntime)}, port=${startResult.port}, title="${pageInfo.title}", bodyLen=${pageInfo.bodyLen}`
    );
    exitCode = 0;
  } catch (err) {
    console.error(`[smoke-test] FAIL — ${err?.stack || err?.message || err}`);
    for (const entry of logs.slice(-30)) {
      console.error(`  [${entry.stream}] ${entry.text}`);
    }
    exitCode = 1;
  } finally {
    await stopBackend();
    if (smokeTempDir) {
      await fsp.rm(smokeTempDir, { recursive: true, force: true }).catch(() => {});
      smokeTempDir = null;
    }
    app.exit(exitCode);
  }
}

// --- App lifecycle ---

function runSilentUpdateCheck(reason) {
  if (isQuitting || isSmokeTest || !updater.shouldAutoCheckOnStartup()) return;
  const snap = updater.getSnapshot();
  if (snap.status === 'checking' || snap.status === 'downloading' || snap.status === 'downloaded') {
    return;
  }
  lastAutoCheckAt = Date.now();
  updater.checkForUpdates({ silent: true }).catch((err) => {
    appendLog('system', `[updater:${reason}] ${err.message}`);
  });
}

async function performQuitCleanup() {
  if (autoCheckTimer) {
    clearTimeout(autoCheckTimer);
    autoCheckTimer = null;
  }
  if (autoCheckInterval) {
    clearInterval(autoCheckInterval);
    autoCheckInterval = null;
  }
  if (!quitCleanupPromise) {
    quitCleanupPromise = stopBackend().catch((err) => {
      appendLog('system', `Cleanup error: ${err.message}`);
    });
  }
  await quitCleanupPromise;
}

app.on('before-quit', (event) => {
  if (isSmokeTest || isQuitting) return;
  event.preventDefault();
  isQuitting = true;
  performQuitCleanup().finally(() => {
    app.quit();
  });
});

app.on('window-all-closed', () => {
  if (isSmokeTest) return;
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (!isSmokeTest && windows.size === 0) {
    createWindow();
  }
});

app.on('browser-window-focus', () => {
  if (isSmokeTest || isQuitting || !didScheduleAutoCheck) return;
  if (Date.now() - lastAutoCheckAt >= AUTO_CHECK_FOCUS_MIN_AGE_MS) {
    runSilentUpdateCheck('focus-check');
  }
});

process.on('exit', () => {
  if (serverChild && serverChild.exitCode === null && serverChild.pid) {
    killChildSync(serverChild.pid);
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (isQuitting) return;
    isQuitting = true;
    performQuitCleanup().finally(() => process.exit(0));
  });
}

function setupTrayAndGlobalShortcut(icon) {
  if (isSmokeTest) return;
  try {
    if (!appTray) {
      const trayIcon = icon ? icon.resize({ width: 16, height: 16 }) : nativeImage.createEmpty();
      appTray = new Tray(trayIcon);
      appTray.setToolTip('Q — AI Coding & CS2 Demo Workbench');
      const togglePrimary = () => {
        const win = getPrimaryWindow();
        if (!win) {
          createWindow();
          return;
        }
        if (win.isVisible() && win.isFocused()) {
          win.hide();
        } else {
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        }
      };
      appTray.on('click', togglePrimary);
      appTray.setContextMenu(Menu.buildFromTemplate([
        { label: '显示 / 隐藏 Q', click: togglePrimary },
        { label: '新建窗口', click: () => createWindow() },
        { type: 'separator' },
        { label: '退出 Q', click: () => { isQuitting = true; app.quit(); } }
      ]));
    }
  } catch (err) {
    appendLog('system', `Tray initialization skipped: ${err?.message || err}`);
  }

  try {
    if (desktopPrefs.globalShortcut) {
      globalShortcut.register(desktopPrefs.globalShortcut, () => {
        const win = getPrimaryWindow();
        if (!win) {
          createWindow();
          return;
        }
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      });
    }
  } catch (err) {
    appendLog('system', `Global shortcut registration skipped: ${err?.message || err}`);
  }
}

app.on('will-quit', () => {
  try { globalShortcut.unregisterAll(); } catch {}
  try { appTray?.destroy?.(); appTray = null; } catch {}
});

app.whenReady().then(async () => {
  nativeTheme.themeSource = 'dark';
  const icon = loadAppIcon();
  if (process.platform === 'darwin' && app.dock && icon) {
    app.dock.setIcon(icon);
  }
  installCspHeaderHook();
  registerIpcHandlers();
  if (isSmokeTest) {
    await runSmokeTest();
    return;
  }
  buildMenu();
  setupTrayAndGlobalShortcut(icon);
  createWindow();
  startBackend({ navigateOnReady: true }).then((result) => {
    if (result?.ok && !didScheduleAutoCheck) {
      didScheduleAutoCheck = true;
      // Defer focus-triggered checks until after the initial startup check runs.
      lastAutoCheckAt = Date.now();
      autoCheckTimer = setTimeout(() => {
        autoCheckTimer = null;
        runSilentUpdateCheck('auto-check');
      }, AUTO_CHECK_INITIAL_DELAY_MS);
      autoCheckInterval = setInterval(() => {
        runSilentUpdateCheck('periodic-check');
      }, AUTO_CHECK_INTERVAL_MS);
      autoCheckInterval.unref?.();
    }
  }).catch((err) => {
    appendLog('system', `Unhandled startup error: ${err.message}`);
  });
});
