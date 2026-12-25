'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CONFIG = Object.freeze({
  sourceType: 'github',
  owner: 'ty1dcz',
  repo: 'QCode',
  genericUrl: '',
  autoCheck: true,
  allowPrerelease: false
});

const CONFIG_FILENAME = 'updater-config.json';
const TOKEN_FILENAME = 'updater-token.dpapi';
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]{1,100}$/;

function isLoopbackHost(hostname) {
  const lower = String(hostname || '').toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]';
}

function validateOwnerRepo(owner, repo) {
  const cleanOwner = String(owner || '').trim();
  const cleanRepo = String(repo || '').trim().replace(/\.git$/i, '');
  if (
    !REPO_SEGMENT_RE.test(cleanOwner) ||
    !REPO_SEGMENT_RE.test(cleanRepo) ||
    cleanOwner === '.' ||
    cleanOwner === '..' ||
    cleanRepo === '.' ||
    cleanRepo === '..'
  ) {
    throw new Error('GitHub 仓库格式无效，请填写正确的 owner 和 repo（例如 ty1dcz/QCode）。');
  }
  return { owner: cleanOwner, repo: cleanRepo };
}

function validateGenericUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('请填写自定义更新源 URL（指向包含 latest.yml 的目录）。');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('自定义更新源 URL 格式无效。');
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    throw new Error('自定义更新源仅支持 https://（本地调试允许 http://127.0.0.1 或 localhost）。');
  }
  if (parsed.username || parsed.password) {
    throw new Error('自定义更新源 URL 不允许内嵌用户名或密码。');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('自定义更新源 URL 不允许包含查询参数或锚点。');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function validateToken(rawToken) {
  const trimmed = String(rawToken || '').trim();
  if (!trimmed) return '';
  if (trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) {
    throw new Error('GitHub Token 格式无效（长度超限或包含非法控制字符）。');
  }
  return trimmed;
}

function normalizeReleaseNotes(notes) {
  if (!notes) return '';
  if (typeof notes === 'string') {
    return notes
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/&amp;/gi, '&')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 4000);
  }
  if (Array.isArray(notes)) {
    return notes
      .map((entry) => {
        if (!entry) return '';
        const ver = entry.version ? `v${String(entry.version).replace(/^v/i, '')}\n` : '';
        const body = normalizeReleaseNotes(entry.note || '');
        return body ? `${ver}${body}` : '';
      })
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 4000);
  }
  return '';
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

function extractHttpStatusCode(err, raw) {
  for (const candidate of [err?.statusCode, err?.status]) {
    const numeric = Number(candidate);
    if (Number.isInteger(numeric) && numeric >= 100 && numeric <= 599) {
      return numeric;
    }
  }
  const text = String(raw || '');
  const explicitMatch = text.match(
    /\b(?:HttpError\s*:\s*|HTTP(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?\s*[:=]?\s*)(\d{3})\b/i
  );
  if (explicitMatch) {
    const parsed = Number(explicitMatch[1]);
    if (parsed >= 100 && parsed <= 599) return parsed;
  }
  const phraseMatch = text.match(
    /(?:^|[\s(\[:])(401\s+Unauthorized|403\s+Forbidden|404\s+Not\s+Found)\b/i
  );
  if (phraseMatch) {
    return Number(phraseMatch[1].slice(0, 3));
  }
  return null;
}

function formatFriendlyUpdateError(err, config, hasToken) {
  const raw = String(err?.message || err || '未知错误');
  const lower = raw.toLowerCase();
  const code = String(err?.code || '');
  const httpStatus = extractHttpStatusCode(err, raw);

  if (
    httpStatus === 401 ||
    lower.includes('bad credentials') ||
    lower.includes('unauthorized')
  ) {
    return 'GitHub 鉴权失败（401）：请检查只读 Token 是否有效或已过期。';
  }
  if (httpStatus === 403 || lower.includes('rate limit') || lower.includes('forbidden')) {
    return 'GitHub 拒绝访问（403）：请确认 Token 已授予该私有仓库 Contents: Read 权限，或稍后重试。';
  }
  if (
    code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' ||
    lower.includes('cannot find latest.yml')
  ) {
    return '已找到 Release，但缺少 latest.yml。请在 Release 附件中同时上传 latest.yml、安装包 .exe 与 .blockmap。';
  }
  if (
    code === 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' ||
    code === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' ||
    lower.includes('unable to find latest version') ||
    lower.includes('no published versions') ||
    httpStatus === 404
  ) {
    if (config.sourceType === 'github' && !hasToken) {
      return `无法访问 ${config.owner}/${config.repo} 的 Release：若为私有仓库，请点击右上角「配置更新源」填写只读 GitHub Token（Contents: Read）并确认已发布正式 Release。`;
    }
    return '未找到可用 Release（404）：请确认仓库名正确、Token 有权限，且已发布至少一个非草稿 Release。';
  }
  if (lower.includes('sha512') || lower.includes('checksum') || lower.includes('integrity')) {
    return '更新包完整性校验失败（SHA-512 不匹配），已取消安装。请重新下载。';
  }
  if (
    lower.includes('enotfound') ||
    lower.includes('etimedout') ||
    lower.includes('econnreset') ||
    lower.includes('econnrefused') ||
    lower.includes('err_internet_disconnected')
  ) {
    return '网络请求失败：无法连接更新源，请检查网络或代理设置。';
  }
  // Strip raw HTTP response bodies/headers emitted by builder-util-runtime HttpError.
  const firstLine = raw.split(/\r?\n/)[0].trim();
  const statusMatch = firstLine.match(/\bHTTP\s+(\d{3})\b/i);
  if (statusMatch) {
    return `更新源请求失败（HTTP ${statusMatch[1]}），请检查仓库配置与网络连接。`;
  }
  return firstLine.length > 220 ? `${firstLine.slice(0, 220)}…` : firstLine;
}

function readDefaultPublishFromPackage(pkgPath) {
  try {
    if (!pkgPath || !fs.existsSync(pkgPath)) return { ...DEFAULT_CONFIG };
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const publishList = Array.isArray(pkg?.build?.publish)
      ? pkg.build.publish
      : pkg?.build?.publish
        ? [pkg.build.publish]
        : [];
    const first = publishList[0];
    if (first?.provider === 'github' && first.owner && first.repo) {
      return {
        ...DEFAULT_CONFIG,
        sourceType: 'github',
        owner: String(first.owner),
        repo: String(first.repo)
      };
    }
    if (first?.provider === 'generic' && first.url) {
      return {
        ...DEFAULT_CONFIG,
        sourceType: 'generic',
        genericUrl: String(first.url).replace(/\/+$/, '')
      };
    }
  } catch {
    // Fall back to static defaults.
  }
  return { ...DEFAULT_CONFIG };
}

function createUpdaterService({
  appVersion = '0.0.0',
  isPackaged = false,
  isSmokeTest = false,
  dataRoot,
  packageJsonPath = null,
  autoUpdater = null,
  safeStorage = null,
  env = process.env,
  onStateChange = () => {},
  onLog = () => {},
  prepareQuit = async () => {},
  onInstallFailed = () => {}
} = {}) {
  const dataDir = path.join(String(dataRoot || process.cwd()), '.agent-data');
  const configFile = path.join(dataDir, CONFIG_FILENAME);
  const tokenFile = path.join(dataDir, TOKEN_FILENAME);
  const defaults = readDefaultPublishFromPackage(packageJsonPath);

  const useAsyncSafeStorage = Boolean(
    safeStorage &&
    typeof safeStorage.isAsyncEncryptionAvailable === 'function' &&
    typeof safeStorage.encryptStringAsync === 'function' &&
    typeof safeStorage.decryptStringAsync === 'function'
  );

  let config = { ...defaults };
  let storedToken = null;
  let storageWarning = '';
  let installing = false;
  let updaterBound = false;
  let configLoaded = false;
  let tokenLoaded = false;
  let tokenLoadPromise = null;
  let asyncEncryptionChecked = false;
  let asyncEncryptionAvailable = false;
  let activeCheckPromise = null;
  let activeDownloadPromise = null;
  let feedGeneration = 0;
  let silentCheckInProgress = false;
  let lastErrorEventMessage = '';
  let lastErrorEventAt = 0;
  let installErrorMessage = '';
  let installInCall = false;

  const state = {
    status: 'idle', // idle | checking | available | not-available | downloading | downloaded | error | disabled
    currentVersion: String(appVersion || '0.0.0'),
    availableVersion: '',
    releaseName: '',
    releaseDate: '',
    releaseNotes: '',
    progressPercent: 0,
    bytesPerSecond: 0,
    transferredBytes: 0,
    totalBytes: 0,
    checkedAt: '',
    error: '',
    isPackaged: Boolean(isPackaged),
    supported: Boolean(isPackaged && !isSmokeTest),
    canInstall: false
  };

  function isSyncEncryptionAvailable() {
    return Boolean(
      safeStorage &&
      typeof safeStorage.isEncryptionAvailable === 'function' &&
      safeStorage.isEncryptionAvailable()
    );
  }

  function isEncryptionAvailable() {
    return useAsyncSafeStorage ? asyncEncryptionAvailable : isSyncEncryptionAvailable();
  }

  async function checkEncryptionAvailableAsync() {
    if (!useAsyncSafeStorage) return isSyncEncryptionAvailable();
    try {
      asyncEncryptionAvailable = Boolean(await safeStorage.isAsyncEncryptionAvailable());
    } catch (err) {
      asyncEncryptionAvailable = false;
      onLog('system', `Warning: failed to check async safeStorage availability: ${err?.message || err}`);
    }
    asyncEncryptionChecked = true;
    return asyncEncryptionAvailable;
  }

  function loadConfigSync() {
    if (configLoaded) return;
    configLoaded = true;
    if (isSmokeTest) return;

    try {
      if (fs.existsSync(configFile)) {
        const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        if (raw && typeof raw === 'object') {
          const sourceType = raw.sourceType === 'generic' ? 'generic' : 'github';
          config = {
            sourceType,
            owner: typeof raw.owner === 'string' && raw.owner.trim() ? raw.owner.trim() : defaults.owner,
            repo: typeof raw.repo === 'string' && raw.repo.trim() ? raw.repo.trim() : defaults.repo,
            genericUrl: typeof raw.genericUrl === 'string' ? raw.genericUrl.trim() : '',
            autoCheck: raw.autoCheck !== false,
            allowPrerelease: Boolean(raw.allowPrerelease)
          };
        }
      }
    } catch (err) {
      onLog('system', `Warning: failed to read updater config: ${err.message}`);
    }
  }

  function loadPersistedState() {
    loadConfigSync();
    if (tokenLoaded || useAsyncSafeStorage) return;
    tokenLoaded = true;
    if (isSmokeTest) return;

    try {
      if (fs.existsSync(tokenFile)) {
        if (!isSyncEncryptionAvailable()) {
          storageWarning = '当前系统不支持安全凭据解密（safeStorage 不可用），已忽略已保存的 Token。';
        } else {
          const encrypted = fs.readFileSync(tokenFile);
          const decrypted = safeStorage.decryptString(encrypted);
          if (decrypted && typeof decrypted === 'string' && decrypted.trim()) {
            storedToken = decrypted.trim();
          }
        }
      }
    } catch (err) {
      storageWarning = `读取已保存 Token 失败：${err.message}`;
      onLog('system', `Warning: failed to decrypt updater token: ${err.message}`);
    }
  }

  async function loadPersistedStateAsync() {
    loadConfigSync();
    if (!useAsyncSafeStorage) {
      loadPersistedState();
      return;
    }
    if (tokenLoaded && asyncEncryptionChecked) return;
    if (tokenLoadPromise) return tokenLoadPromise;

    tokenLoadPromise = (async () => {
      if (isSmokeTest) {
        tokenLoaded = true;
        asyncEncryptionChecked = true;
        asyncEncryptionAvailable = false;
        return;
      }
      const available = await checkEncryptionAvailableAsync();
      if (!tokenLoaded) {
        tokenLoaded = true;
        try {
          if (fs.existsSync(tokenFile)) {
            if (!available) {
              storageWarning = '当前系统不支持安全凭据解密（safeStorage 不可用），已忽略已保存的 Token。';
            } else {
              const encrypted = fs.readFileSync(tokenFile);
              const res = await safeStorage.decryptStringAsync(encrypted);
              const decrypted = res && typeof res === 'object' ? res.result : res;
              const shouldReEncrypt = Boolean(res && typeof res === 'object' && res.shouldReEncrypt === true);
              const trimmed = typeof decrypted === 'string' ? decrypted.trim() : '';
              if (trimmed) {
                storedToken = trimmed;
                if (shouldReEncrypt) {
                  try {
                    const reEncrypted = await safeStorage.encryptStringAsync(trimmed);
                    if (Buffer.isBuffer(reEncrypted) && reEncrypted.length > 0) {
                      writeFileAtomic(tokenFile, reEncrypted, 0o600);
                    }
                  } catch (reErr) {
                    onLog(
                      'system',
                      `Warning: failed to re-encrypt updater token after rotation: ${reErr?.message || reErr}`
                    );
                  }
                }
              }
            }
          }
        } catch (err) {
          storageWarning = `读取已保存 Token 失败：${err.message}`;
          onLog('system', `Warning: failed to decrypt updater token: ${err.message}`);
        }
      }
    })().finally(() => {
      tokenLoadPromise = null;
    });

    return tokenLoadPromise;
  }

  function getEnvToken() {
    const candidate = env?.GH_TOKEN || env?.GITHUB_TOKEN || '';
    return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : '';
  }

  function getEffectiveToken() {
    if (storedToken) return { token: storedToken, source: 'dpapi' };
    const envToken = getEnvToken();
    if (envToken) return { token: envToken, source: 'env' };
    return { token: '', source: 'none' };
  }

  function getPublicConfig() {
    loadPersistedState();
    const tokenInfo = getEffectiveToken();
    return {
      sourceType: config.sourceType,
      owner: config.owner,
      repo: config.repo,
      genericUrl: config.genericUrl,
      autoCheck: config.autoCheck,
      allowPrerelease: config.allowPrerelease,
      hasToken: Boolean(tokenInfo.token),
      tokenSource: tokenInfo.source,
      encryptionAvailable: isEncryptionAvailable(),
      storageWarning
    };
  }

  function getSnapshot() {
    loadPersistedState();
    return {
      ...state,
      config: getPublicConfig()
    };
  }

  function emitState(patch = {}) {
    Object.assign(state, patch);
    state.canInstall = state.status === 'downloaded' && state.supported && !installing;
    const snap = getSnapshot();
    try {
      onStateChange(snap);
    } catch {
      // Never break updater flow on listener error.
    }
    return snap;
  }

  function getUpdaterInstance() {
    if (autoUpdater) return autoUpdater;
    try {
      const mod = require('electron-updater');
      return mod.autoUpdater;
    } catch (err) {
      throw new Error(`无法加载 electron-updater：${err.message}`);
    }
  }

  function bindUpdaterEvents(updater) {
    if (updaterBound) return;
    updaterBound = true;

    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.autoRunAppAfterInstall = true;
    updater.logger = {
      info: (msg) => onLog('system', `[updater] ${String(msg)}`),
      warn: (msg) => onLog('system', `[updater:warn] ${String(msg)}`),
      error: (msg) => onLog('system', `[updater:error] ${String(msg)}`),
      debug: () => {}
    };

    updater.on('checking-for-update', () => {
      if (silentCheckInProgress) return;
      emitState({
        status: 'checking',
        error: '',
        progressPercent: 0,
        bytesPerSecond: 0,
        transferredBytes: 0,
        totalBytes: 0
      });
    });

    updater.on('update-available', (info) => {
      emitState({
        status: 'available',
        availableVersion: String(info?.version || ''),
        releaseName: String(info?.releaseName || ''),
        releaseDate: String(info?.releaseDate || ''),
        releaseNotes: normalizeReleaseNotes(info?.releaseNotes),
        checkedAt: new Date().toISOString(),
        error: '',
        progressPercent: 0,
        bytesPerSecond: 0,
        transferredBytes: 0,
        totalBytes: 0
      });
    });

    updater.on('update-not-available', (info) => {
      emitState({
        status: 'not-available',
        availableVersion: String(info?.version || state.currentVersion),
        releaseName: '',
        releaseDate: String(info?.releaseDate || ''),
        releaseNotes: '',
        checkedAt: new Date().toISOString(),
        error: '',
        progressPercent: 0,
        bytesPerSecond: 0,
        transferredBytes: 0,
        totalBytes: 0
      });
    });

    updater.on('download-progress', (progress) => {
      const percent = Number(progress?.percent);
      emitState({
        status: 'downloading',
        progressPercent: Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0,
        bytesPerSecond: Math.max(0, Number(progress?.bytesPerSecond) || 0),
        transferredBytes: Math.max(0, Number(progress?.transferred) || 0),
        totalBytes: Math.max(0, Number(progress?.total) || 0),
        error: ''
      });
    });

    updater.on('update-downloaded', (info) => {
      emitState({
        status: 'downloaded',
        availableVersion: String(info?.version || state.availableVersion),
        releaseName: String(info?.releaseName || state.releaseName),
        releaseDate: String(info?.releaseDate || state.releaseDate),
        releaseNotes: normalizeReleaseNotes(info?.releaseNotes) || state.releaseNotes,
        progressPercent: 100,
        bytesPerSecond: 0,
        error: ''
      });
    });

    updater.on('error', (err) => {
      const hasToken = Boolean(getEffectiveToken().token);
      const message = formatFriendlyUpdateError(err, config, hasToken);
      lastErrorEventMessage = message;
      lastErrorEventAt = Date.now();
      onLog('system', `[updater:error] ${err?.message || err}`);
      if (installInCall) {
        installErrorMessage = message;
        return;
      }
      if (silentCheckInProgress) {
        return;
      }
      emitState({
        status: 'error',
        error: message,
        bytesPerSecond: 0
      });
    });
  }

  function configureUpdaterFeed(updater) {
    loadPersistedState();
    updater.allowPrerelease = Boolean(config.allowPrerelease);
    const tokenInfo = getEffectiveToken();

    if (config.sourceType === 'generic') {
      const url = validateGenericUrl(config.genericUrl);
      updater.disableDifferentialDownload = false;
      updater.setFeedURL({
        provider: 'generic',
        url
      });
      return { sourceType: 'generic', hasToken: false, url };
    }

    const { owner, repo } = validateOwnerRepo(config.owner, config.repo);
    // electron-updater's providerFactory gives process.env.GH_TOKEN priority whenever `private: true`.
    // Pass `private: false` alongside `token` so PrivateGitHubProvider always uses our resolved token
    // (DPAPI token overrides any stale env GH_TOKEN, while still invoking PrivateGitHubProvider).
    updater.disableDifferentialDownload = Boolean(tokenInfo.token);
    const feedOptions = {
      provider: 'github',
      owner,
      repo,
      private: false,
      ...(tokenInfo.token ? { token: tokenInfo.token } : {})
    };
    updater.setFeedURL(feedOptions);
    return { sourceType: 'github', hasToken: Boolean(tokenInfo.token), owner, repo };
  }

  function prepareSaveConfig(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('更新配置参数无效。');
    }

    if (patch.sourceType !== undefined && patch.sourceType !== 'github' && patch.sourceType !== 'generic') {
      throw new Error('不支持的更新源类型，仅支持 github 或 generic。');
    }

    const nextSourceType = patch.sourceType !== undefined ? patch.sourceType : config.sourceType;

    let nextOwner = config.owner;
    let nextRepo = config.repo;
    let nextGenericUrl = config.genericUrl;

    if (nextSourceType === 'github') {
      const rawSlug = typeof patch.repoSlug === 'string' && patch.repoSlug.trim()
        ? patch.repoSlug.trim()
        : null;
      const candidateOwner = rawSlug && rawSlug.includes('/')
        ? rawSlug.split('/')[0]
        : (patch.owner !== undefined ? patch.owner : config.owner);
      const candidateRepo = rawSlug && rawSlug.includes('/')
        ? rawSlug.split('/').slice(1).join('/')
        : (patch.repo !== undefined ? patch.repo : config.repo);
      const validated = validateOwnerRepo(candidateOwner, candidateRepo);
      nextOwner = validated.owner;
      nextRepo = validated.repo;
    } else {
      nextGenericUrl = validateGenericUrl(
        patch.genericUrl !== undefined ? patch.genericUrl : config.genericUrl
      );
    }

    const nextConfig = {
      sourceType: nextSourceType,
      owner: nextOwner,
      repo: nextRepo,
      genericUrl: nextGenericUrl,
      autoCheck: patch.autoCheck !== undefined ? Boolean(patch.autoCheck) : config.autoCheck,
      allowPrerelease: patch.allowPrerelease !== undefined ? Boolean(patch.allowPrerelease) : config.allowPrerelease
    };

    const nextTokenRaw = typeof patch.token === 'string' ? validateToken(patch.token) : '';
    const clearToken = Boolean(patch.clearToken);

    if (nextSourceType === 'generic' && nextTokenRaw) {
      throw new Error('自定义 Generic 更新源不使用 GitHub Token。');
    }

    const feedChanged =
      nextConfig.sourceType !== config.sourceType ||
      nextConfig.owner !== config.owner ||
      nextConfig.repo !== config.repo ||
      nextConfig.genericUrl !== config.genericUrl ||
      nextConfig.allowPrerelease !== config.allowPrerelease ||
      clearToken ||
      Boolean(nextTokenRaw);

    if (feedChanged && state.status === 'downloading') {
      throw new Error('正在下载更新，请等待完成后再修改更新源。');
    }

    return { nextConfig, nextTokenRaw, clearToken, feedChanged };
  }

  function persistConfigAndToken(nextConfig, { clearToken, nextTokenRaw, encryptedToken }) {
    const hadConfigFile = fs.existsSync(configFile);
    const prevConfigContent = hadConfigFile ? fs.readFileSync(configFile) : null;
    writeFileAtomic(configFile, JSON.stringify(nextConfig, null, 2), 0o600);

    try {
      if (clearToken) {
        if (fs.existsSync(tokenFile)) {
          fs.unlinkSync(tokenFile);
        }
        storedToken = null;
        storageWarning = '';
      } else if (nextTokenRaw) {
        writeFileAtomic(tokenFile, encryptedToken, 0o600);
        storedToken = nextTokenRaw;
        storageWarning = '';
      }
    } catch (err) {
      // Restore previous config file if token mutation failed so disk state stays consistent.
      try {
        if (hadConfigFile && prevConfigContent !== null) {
          writeFileAtomic(configFile, prevConfigContent, 0o600);
        } else if (fs.existsSync(configFile)) {
          fs.unlinkSync(configFile);
        }
      } catch {
        // Ignore rollback error.
      }
      throw err;
    }
  }

  function finalizeSaveConfig(nextConfig, feedChanged) {
    config = nextConfig;
    if (feedChanged) {
      feedGeneration += 1;
    }
    const nextStatus = feedChanged
      ? 'idle'
      : state.status === 'error'
        ? 'idle'
        : state.status;
    return emitState({
      status: nextStatus,
      ...(feedChanged
        ? {
            availableVersion: '',
            releaseName: '',
            releaseDate: '',
            releaseNotes: '',
            progressPercent: 0,
            bytesPerSecond: 0,
            transferredBytes: 0,
            totalBytes: 0
          }
        : {}),
      error: ''
    });
  }

  function saveConfigSync(patch = {}) {
    loadPersistedState();
    const { nextConfig, nextTokenRaw, clearToken, feedChanged } = prepareSaveConfig(patch);

    if (!isSmokeTest) {
      let encryptedToken = null;
      if (nextTokenRaw) {
        if (!isSyncEncryptionAvailable()) {
          throw new Error('当前系统无法启用 DPAPI/safeStorage 加密存储，拒绝以明文保存 GitHub Token。可改为设置环境变量 GH_TOKEN。');
        }
        encryptedToken = safeStorage.encryptString(nextTokenRaw);
      }
      persistConfigAndToken(nextConfig, { clearToken, nextTokenRaw, encryptedToken });
    } else {
      if (clearToken) storedToken = null;
      else if (nextTokenRaw) storedToken = nextTokenRaw;
    }

    return finalizeSaveConfig(nextConfig, feedChanged);
  }

  async function saveConfigAsync(patch = {}) {
    await loadPersistedStateAsync();
    const { nextConfig, nextTokenRaw, clearToken, feedChanged } = prepareSaveConfig(patch);

    if (!isSmokeTest) {
      let encryptedToken = null;
      if (nextTokenRaw) {
        if (!(await checkEncryptionAvailableAsync())) {
          throw new Error('当前系统无法启用 DPAPI/safeStorage 加密存储，拒绝以明文保存 GitHub Token。可改为设置环境变量 GH_TOKEN。');
        }
        encryptedToken = await safeStorage.encryptStringAsync(nextTokenRaw);
        if (!Buffer.isBuffer(encryptedToken) || encryptedToken.length === 0) {
          throw new Error('safeStorage 加密返回了无效结果。');
        }
      }
      persistConfigAndToken(nextConfig, { clearToken, nextTokenRaw, encryptedToken });
    } else {
      if (clearToken) storedToken = null;
      else if (nextTokenRaw) storedToken = nextTokenRaw;
    }

    return finalizeSaveConfig(nextConfig, feedChanged);
  }

  function saveConfig(patch = {}) {
    if (useAsyncSafeStorage) {
      return saveConfigAsync(patch);
    }
    return saveConfigSync(patch);
  }

  async function checkForUpdates({ silent = false } = {}) {
    await loadPersistedStateAsync();
    if (!state.supported) {
      if (silent) return getSnapshot();
      return emitState({
        status: 'disabled',
        error: '当前为开发模式或冒烟测试环境，仅安装后的桌面版支持检查与覆盖更新。'
      });
    }

    if (activeCheckPromise) return activeCheckPromise;
    if (state.status === 'downloading' || installing) {
      return getSnapshot();
    }

    const startGen = feedGeneration;
    silentCheckInProgress = Boolean(silent);
    lastErrorEventMessage = '';
    lastErrorEventAt = 0;

    activeCheckPromise = (async () => {
      try {
        const updater = getUpdaterInstance();
        bindUpdaterEvents(updater);
        configureUpdaterFeed(updater);
        if (!silent) {
          emitState({
            status: 'checking',
            error: '',
            progressPercent: 0,
            bytesPerSecond: 0,
            transferredBytes: 0,
            totalBytes: 0
          });
        }
        await updater.checkForUpdates();
        if (startGen !== feedGeneration) {
          return emitState({ status: 'idle', error: '' });
        }
        return getSnapshot();
      } catch (err) {
        if (startGen !== feedGeneration) {
          return emitState({ status: 'idle', error: '' });
        }
        const alreadyReported = Boolean(lastErrorEventMessage && Date.now() - lastErrorEventAt < 5000);
        const message = alreadyReported
          ? lastErrorEventMessage
          : formatFriendlyUpdateError(err, config, Boolean(getEffectiveToken().token));
        if (!alreadyReported) {
          onLog('system', `[updater:check-failed] ${err?.message || err}`);
        }
        if (silent) {
          return getSnapshot();
        }
        return emitState({
          status: 'error',
          error: message,
          checkedAt: new Date().toISOString()
        });
      } finally {
        silentCheckInProgress = false;
        activeCheckPromise = null;
      }
    })();

    return activeCheckPromise;
  }

  async function downloadUpdate() {
    await loadPersistedStateAsync();
    if (!state.supported) {
      return emitState({
        status: 'disabled',
        error: '仅安装后的桌面客户端支持下载更新。'
      });
    }
    if (activeDownloadPromise) return activeDownloadPromise;
    if (state.status !== 'available') {
      if (state.status === 'downloaded') return getSnapshot();
      throw new Error('当前没有可下载的新版本，请先点击“检查更新”。');
    }

    const startGen = feedGeneration;
    lastErrorEventMessage = '';
    lastErrorEventAt = 0;

    activeDownloadPromise = (async () => {
      try {
        const updater = getUpdaterInstance();
        bindUpdaterEvents(updater);
        emitState({
          status: 'downloading',
          progressPercent: 0,
          bytesPerSecond: 0,
          transferredBytes: 0,
          totalBytes: 0,
          error: ''
        });
        await updater.downloadUpdate();
        if (startGen !== feedGeneration) {
          return emitState({ status: 'idle', error: '' });
        }
        return getSnapshot();
      } catch (err) {
        if (startGen !== feedGeneration) {
          return emitState({ status: 'idle', error: '' });
        }
        const alreadyReported = Boolean(lastErrorEventMessage && Date.now() - lastErrorEventAt < 5000);
        const message = alreadyReported
          ? lastErrorEventMessage
          : formatFriendlyUpdateError(err, config, Boolean(getEffectiveToken().token));
        if (!alreadyReported) {
          onLog('system', `[updater:download-failed] ${err?.message || err}`);
        }
        return emitState({
          status: 'error',
          error: message,
          bytesPerSecond: 0
        });
      } finally {
        activeDownloadPromise = null;
      }
    })();

    return activeDownloadPromise;
  }

  async function installUpdate() {
    await loadPersistedStateAsync();
    if (!state.supported) {
      throw new Error('仅安装后的桌面客户端支持重启安装更新。');
    }
    if (state.status !== 'downloaded') {
      throw new Error('更新包尚未下载完成。');
    }
    if (installing) {
      return { ok: true, installing: true };
    }
    installing = true;
    installErrorMessage = '';
    emitState({ canInstall: false });
    let prepared = false;
    try {
      const updater = getUpdaterInstance();
      bindUpdaterEvents(updater);
      updater.autoRunAppAfterInstall = true;
      await prepareQuit();
      prepared = true;
      installInCall = true;
      updater.quitAndInstall(false, true);
      installInCall = false;
      if (installErrorMessage) {
        throw new Error(installErrorMessage);
      }
      return { ok: true, installing: true };
    } catch (err) {
      installInCall = false;
      installing = false;
      const message = formatFriendlyUpdateError(err, config, Boolean(getEffectiveToken().token));
      try {
        onInstallFailed({ prepared, error: message });
      } catch {
        // Ignore recovery hook errors.
      }
      emitState({ status: 'error', error: message });
      return { ok: false, error: message };
    }
  }

  function shouldAutoCheckOnStartup() {
    loadPersistedState();
    if (!state.supported || !config.autoCheck) return false;
    if (config.sourceType === 'generic') {
      return Boolean(config.genericUrl);
    }
    // Public GitHub repos can auto-check without a token (silent errors stay suppressed).
    return Boolean(config.owner && config.repo);
  }

  return {
    getSnapshot,
    saveConfig,
    checkForUpdates,
    downloadUpdate,
    installUpdate,
    shouldAutoCheckOnStartup
  };
}

module.exports = {
  DEFAULT_CONFIG,
  createUpdaterService,
  validateOwnerRepo,
  validateGenericUrl,
  normalizeReleaseNotes,
  formatFriendlyUpdateError
};
