import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  createUpdaterService,
  validateOwnerRepo,
  validateGenericUrl,
  normalizeReleaseNotes,
  formatFriendlyUpdateError,
} = require('../desktop/updater.cjs');

class MockAutoUpdater extends EventEmitter {
  constructor() {
    super();
    this.autoDownload = true;
    this.autoInstallOnAppQuit = true;
    this.allowPrerelease = false;
    this.logger = null;
    this.lastFeed = null;
    this.checkCalls = 0;
    this.downloadCalls = 0;
    this.quitCalls = [];
    this.onCheck = null;
    this.onDownload = null;
  }

  setFeedURL(options) {
    this.lastFeed = options;
  }

  async checkForUpdates() {
    this.checkCalls += 1;
    if (this.onCheck) {
      return this.onCheck(this);
    }
    this.emit('checking-for-update');
    this.emit('update-not-available', { version: '1.0.0' });
    return null;
  }

  async downloadUpdate() {
    this.downloadCalls += 1;
    if (this.onDownload) {
      return this.onDownload(this);
    }
    this.emit('download-progress', { percent: 50, bytesPerSecond: 1024 * 1024, transferred: 50, total: 100 });
    this.emit('update-downloaded', { version: '1.1.0', releaseNotes: '<p>Bug fixes</p>' });
    return ['Q-Setup-1.1.0-x64.exe'];
  }

  quitAndInstall(isSilent, isForceRunAfter) {
    this.quitCalls.push({ isSilent, isForceRunAfter });
  }
}

function createMockSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf) => {
      const text = Buffer.from(buf).toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('bad cipher');
      return text.slice(4);
    },
  };
}

describe('desktop/updater', () => {
  it('validates GitHub owner/repo and generic URLs strictly', () => {
    assert.deepEqual(validateOwnerRepo('ty1dcz', 'QCode.git'), { owner: 'ty1dcz', repo: 'QCode' });
    assert.throws(() => validateOwnerRepo('bad/owner', 'repo'));
    assert.throws(() => validateOwnerRepo('', 'repo'));

    assert.equal(validateGenericUrl('https://updates.example.com/q///'), 'https://updates.example.com/q');
    assert.equal(validateGenericUrl('http://127.0.0.1:8080/updates/'), 'http://127.0.0.1:8080/updates');
    assert.throws(() => validateGenericUrl('http://example.com/updates'));
    assert.throws(() => validateGenericUrl('file:///C:/temp'));
    assert.throws(() => validateGenericUrl('https://user:pass@example.com/q'));
  });

  it('normalizes HTML release notes to plain text and formats friendly errors', () => {
    const notes = normalizeReleaseNotes('<h2>1.1.0</h2><p>新增 <b>更新</b>&amp;修复</p><li>优化性能</li>');
    assert.equal(notes.includes('<'), false);
    assert.match(notes, /1\.1\.0/);
    assert.match(notes, /更新&修复/);

    assert.match(
      formatFriendlyUpdateError(new Error('401 Unauthorized'), { sourceType: 'github', owner: 'a', repo: 'b' }, true),
      /401/
    );
    assert.match(
      formatFriendlyUpdateError(new Error('404 Not Found'), { sourceType: 'github', owner: 'a', repo: 'b' }, false),
      /私有仓库/
    );
    assert.match(
      formatFriendlyUpdateError(new Error('No published versions on GitHub'), { sourceType: 'github', owner: 'ty1dcz', repo: 'QCode' }, false),
      /配置更新源/
    );
    assert.match(
      formatFriendlyUpdateError(Object.assign(new Error('Cannot find latest.yml'), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' }), { sourceType: 'github' }, true),
      /latest\.yml/
    );
  });

  it('seals token with safeStorage, never leaks raw token, and clears token cleanly', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'q-updater-test-'));
    try {
      const updater = createUpdaterService({
        appVersion: '1.0.0',
        isPackaged: true,
        dataRoot: dir,
        autoUpdater: new MockAutoUpdater(),
        safeStorage: createMockSafeStorage(true),
        env: {},
      });

      const saved = updater.saveConfig({
        sourceType: 'github',
        repoSlug: 'ty1dcz/QCode',
        token: 'github_pat_SUPER_SECRET_VALUE',
        autoCheck: true,
      });

      assert.equal(saved.config.hasToken, true);
      assert.equal(saved.config.tokenSource, 'dpapi');
      assert.equal(JSON.stringify(saved).includes('SUPER_SECRET_VALUE'), false);

      const rawDisk = await readFile(path.join(dir, '.agent-data', 'updater-token.dpapi'), 'utf8');
      assert.equal(rawDisk.startsWith('enc:'), true);
      assert.equal(updater.shouldAutoCheckOnStartup(), true);

      const cleared = updater.saveConfig({ clearToken: true });
      assert.equal(cleared.config.hasToken, false);
      assert.equal(cleared.config.tokenSource, 'none');
      assert.equal(existsSync(path.join(dir, '.agent-data', 'updater-token.dpapi')), false);
      // Public GitHub repos still auto-check silently without a token.
      assert.equal(updater.shouldAutoCheckOnStartup(), true);
      updater.saveConfig({ autoCheck: false });
      assert.equal(updater.shouldAutoCheckOnStartup(), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects saving token in plaintext when safeStorage is unavailable', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'q-updater-nosafe-'));
    try {
      const updater = createUpdaterService({
        appVersion: '1.0.0',
        isPackaged: true,
        dataRoot: dir,
        autoUpdater: new MockAutoUpdater(),
        safeStorage: createMockSafeStorage(false),
        env: {},
      });
      assert.throws(() => updater.saveConfig({ token: 'github_pat_123456' }), /DPAPI|safeStorage/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('runs check -> download -> prepareQuit -> quitAndInstall lifecycle for private GitHub feed', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'q-updater-flow-'));
    try {
      const mock = new MockAutoUpdater();
      mock.onCheck = async (u) => {
        u.emit('checking-for-update');
        u.emit('update-available', {
          version: '1.1.0',
          releaseName: 'Q v1.1.0',
          releaseNotes: '<p>In-app updater ready</p>',
        });
      };

      let quitPrepared = false;
      const states = [];
      const updater = createUpdaterService({
        appVersion: '1.0.0',
        isPackaged: true,
        dataRoot: dir,
        autoUpdater: mock,
        safeStorage: createMockSafeStorage(true),
        env: { GH_TOKEN: 'env_token_abc' },
        onStateChange: (s) => states.push(s.status),
        prepareQuit: async () => {
          quitPrepared = true;
        },
      });

      const checked = await updater.checkForUpdates();
      assert.equal(checked.status, 'available');
      assert.equal(checked.availableVersion, '1.1.0');
      assert.equal(checked.releaseNotes, 'In-app updater ready');
      assert.equal(mock.lastFeed.provider, 'github');
      assert.equal(mock.lastFeed.private, false);
      assert.equal(mock.lastFeed.token, 'env_token_abc');
      assert.equal(mock.disableDifferentialDownload, true);
      assert.equal(mock.autoDownload, false);
      assert.equal(mock.autoInstallOnAppQuit, false);

      const downloaded = await updater.downloadUpdate();
      assert.equal(downloaded.status, 'downloaded');
      assert.equal(downloaded.progressPercent, 100);
      assert.equal(downloaded.canInstall, true);

      const installed = await updater.installUpdate();
      assert.deepEqual(installed, { ok: true, installing: true });
      assert.equal(quitPrepared, true);
      assert.deepEqual(mock.quitCalls, [{ isSilent: false, isForceRunAfter: true }]);
      assert.equal(states.includes('downloading'), true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('suppresses UI error state during silent auto-check and recovers on quitAndInstall error event', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'q-updater-silent-'));
    try {
      const mock = new MockAutoUpdater();
      mock.onCheck = async (u) => {
        const err = new Error('503 Service Unavailable\nRAW BODY SECRET');
        u.emit('error', err);
        throw err;
      };
      const errors = [];
      let failedHook = null;
      const updater = createUpdaterService({
        appVersion: '1.0.0',
        isPackaged: true,
        dataRoot: dir,
        autoUpdater: mock,
        safeStorage: createMockSafeStorage(true),
        env: { GH_TOKEN: 'env_tok' },
        onStateChange: (s) => {
          if (s.status === 'error') errors.push(s.error);
        },
        onInstallFailed: (info) => {
          failedHook = info;
        },
      });

      const silentRes = await updater.checkForUpdates({ silent: true });
      assert.equal(silentRes.status, 'idle');
      assert.equal(errors.length, 0);

      // Now simulate normal check -> available -> download -> quitAndInstall emits error without throwing.
      mock.onCheck = async (u) => {
        u.emit('update-available', { version: '1.2.0', releaseNotes: 'Notes' });
      };
      mock.quitAndInstall = () => {
        mock.emit('error', new Error('Installer missing'));
      };
      await updater.checkForUpdates();
      await updater.downloadUpdate();
      const installRes = await updater.installUpdate();
      assert.equal(installRes.ok, false);
      assert.match(installRes.error, /Installer missing/);
      assert.deepEqual(failedHook?.prepared, true);
      assert.equal(updater.getSnapshot().status, 'error');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('validates extended saveConfig edge cases and rejects token injection / query URLs / dot segments', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'q-updater-val-'));
    try {
      const updater = createUpdaterService({
        appVersion: '1.0.0',
        isPackaged: true,
        dataRoot: dir,
        autoUpdater: new MockAutoUpdater(),
        safeStorage: createMockSafeStorage(true),
        env: {},
      });
      assert.throws(() => validateOwnerRepo('.', 'QCode'));
      assert.throws(() => validateOwnerRepo('ty1dcz', '..'));
      assert.throws(() => validateGenericUrl('https://updates.example.com/q?token=1'));
      assert.throws(() => validateGenericUrl('https://updates.example.com/q#frag'));
      assert.throws(() => updater.saveConfig([]));
      assert.throws(() => updater.saveConfig({ sourceType: 's3' }));
      assert.throws(() => updater.saveConfig({ token: 'abc\ndef' }));
      assert.throws(() => updater.saveConfig({ sourceType: 'generic', genericUrl: 'https://updates.example.com/q', token: 'ghp_123456' }));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads default publish repo from package.json and degrades cleanly when unpackaged', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'q-updater-pkg-'));
    try {
      const pkgPath = path.join(dir, 'package.json');
      await writeFile(
        pkgPath,
        JSON.stringify({
          build: {
            publish: [{ provider: 'github', owner: 'acme', repo: 'q-app', private: true }],
          },
        }),
        'utf8'
      );
      const mock = new MockAutoUpdater();
      const updater = createUpdaterService({
        appVersion: '1.0.0',
        isPackaged: false,
        dataRoot: dir,
        packageJsonPath: pkgPath,
        autoUpdater: mock,
        safeStorage: createMockSafeStorage(true),
        env: {},
      });

      const snap = updater.getSnapshot();
      assert.equal(snap.config.owner, 'acme');
      assert.equal(snap.config.repo, 'q-app');
      assert.equal(updater.shouldAutoCheckOnStartup(), false);

      const res = await updater.checkForUpdates();
      assert.equal(res.status, 'disabled');
      assert.equal(mock.checkCalls, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('supports generic HTTPS feed and resets stale update state when feed changes', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'q-updater-gen-'));
    try {
      const mock = new MockAutoUpdater();
      mock.onCheck = async (u) => {
        u.emit('update-available', { version: '2.0.0', releaseNotes: 'Major' });
      };
      const updater = createUpdaterService({
        appVersion: '1.0.0',
        isPackaged: true,
        dataRoot: dir,
        autoUpdater: mock,
        safeStorage: createMockSafeStorage(true),
        env: {},
      });

      updater.saveConfig({ sourceType: 'generic', genericUrl: 'https://updates.example.com/q/' });
      assert.equal(updater.shouldAutoCheckOnStartup(), true);

      const checked = await updater.checkForUpdates();
      assert.equal(checked.status, 'available');
      assert.deepEqual(mock.lastFeed, { provider: 'generic', url: 'https://updates.example.com/q' });

      const changed = updater.saveConfig({ sourceType: 'github', repoSlug: 'ty1dcz/QCode' });
      assert.equal(changed.status, 'idle');
      assert.equal(changed.availableVersion, '');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
