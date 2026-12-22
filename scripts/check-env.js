#!/usr/bin/env node
// Read-only developer environment doctor.
// Never prints secret values, zero live API calls.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const ENV_PATH = path.join(REPO_ROOT, '.env');

const KNOWN_ENV_KEYS = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'PORT',
  'SESSION_STORE',
  'SESSION_DIR',
  'ENABLED_TOOL_PACKS',
  'MAX_TOOL_ROUNDS',
  'MAX_CONTEXT_MESSAGES',
  'KEEP_RECENT_MESSAGES',
  'AGENT_SYSTEM_PROMPT',
  'GIT_PATH',
  'CHROME_PATH'
];

const PLACEHOLDER_VALUES = new Map([
  ['OPENAI_API_KEY', new Set(['your_api_key_here', 'sk-xxx', 'changeme', 'replace_me'])]
]);

/**
 * Parse a .env file into a key-value map without mutating process.env.
 * @param {string} filePath
 * @returns {Promise<{ exists: boolean, values: Map<string, string> }>}
 */
async function parseDotEnv(filePath) {
  const values = new Map();
  try {
    const text = await readFile(filePath, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*([^#=]+?)\s*=\s*(.*?)\s*$/);
      if (match) {
        values.set(match[1], match[2].replace(/^['"]|['"]$/g, ''));
      }
    }
    return { exists: true, values };
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, values };
    throw err;
  }
}

/**
 * Resolve effective value without printing secrets.
 * @param {string} key
 * @param {Map<string, string>} dotEnv
 * @returns {string}
 */
function getEffectiveValue(key, dotEnv) {
  if (process.env[key] !== undefined && process.env[key] !== '') {
    return process.env[key];
  }
  return dotEnv.get(key) ?? '';
}

/**
 * Sanitize a URL so any embedded credentials are never displayed.
 * @param {string} raw
 * @returns {string}
 */
function sanitizeUrl(raw) {
  if (!raw) return '(unset)';
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '';
    }
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return '(invalid URL)';
  }
}

/**
 * Check Node.js version and node:sqlite availability.
 */
async function checkNode() {
  const major = Number(process.versions.node.split('.')[0]);
  const nodeOk = major >= 18;
  let sqliteDetail = 'unavailable';
  let sqliteOk = false;
  try {
    const mod = await import('node:sqlite');
    sqliteOk = typeof mod.DatabaseSync === 'function';
    sqliteDetail = sqliteOk ? 'available (DatabaseSync)' : 'loaded (unexpected exports)';
  } catch (err) {
    sqliteDetail = `unavailable (${err?.code || 'not supported in this Node version'})`;
  }
  return {
    nodeVersion: `${process.version} (${process.platform}/${process.arch})`,
    nodeOk,
    sqliteOk,
    sqliteDetail
  };
}

/**
 * Detect local Git executable honoring GIT_PATH, standard Windows paths, and PATH.
 * @param {string} configuredGitPath
 */
async function detectGit(configuredGitPath) {
  const candidates = [
    configuredGitPath,
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\bin\\git.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'cmd', 'git.exe'),
    'git'
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate !== 'git' && !existsSync(candidate)) continue;
    try {
      const { stdout } = await execFileAsync(candidate, ['--version'], {
        timeout: 3000,
        windowsHide: true
      });
      return { ok: true, path: candidate, version: stdout.trim() };
    } catch {
      // Try next candidate.
    }
  }
  return { ok: false, path: '', version: '' };
}

/**
 * Detect local Chrome executable honoring CHROME_PATH and standard paths.
 * @param {string} configuredChromePath
 */
function detectChrome(configuredChromePath) {
  const candidates = [
    configuredChromePath,
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);

  const found = candidates.find((candidate) => existsSync(candidate));
  return found ? { ok: true, path: found } : { ok: false, path: '' };
}

/**
 * Check desktop/node_modules/electron readiness without executing Electron.
 */
async function checkElectron() {
  const electronDir = path.join(REPO_ROOT, 'desktop', 'node_modules', 'electron');
  if (!existsSync(electronDir)) {
    return { ok: false, detail: 'missing (desktop/node_modules/electron not found)' };
  }

  let version = 'unknown';
  try {
    const pkg = JSON.parse(await readFile(path.join(electronDir, 'package.json'), 'utf8'));
    if (pkg?.version) version = pkg.version;
  } catch {
    // Keep unknown version.
  }

  const pathTxt = path.join(electronDir, 'path.txt');
  if (!existsSync(pathTxt)) {
    return { ok: false, detail: `installed v${version}, binary path.txt missing (run install script)` };
  }

  try {
    const relBin = (await readFile(pathTxt, 'utf8')).trim();
    const binPath = path.join(electronDir, 'dist', relBin);
    if (existsSync(binPath)) {
      return { ok: true, detail: `ready v${version} (${relBin})` };
    }
    return { ok: false, detail: `installed v${version}, binary missing (${relBin})` };
  } catch (err) {
    return { ok: false, detail: `installed v${version}, failed reading path.txt (${err?.code || 'error'})` };
  }
}

async function main() {
  const dotEnv = await parseDotEnv(ENV_PATH);
  const dotEnvValues = dotEnv.values;
  const nodeInfo = await checkNode();

  const gitConfigured = getEffectiveValue('GIT_PATH', dotEnvValues);
  const chromeConfigured = getEffectiveValue('CHROME_PATH', dotEnvValues);

  const [gitInfo, electronInfo] = await Promise.all([
    detectGit(gitConfigured),
    checkElectron()
  ]);
  const chromeInfo = detectChrome(chromeConfigured);

  console.log('=== Environment Doctor (read-only) ===\n');

  console.log('[Runtime]');
  console.log(`- Node.js: ${nodeInfo.nodeVersion} [${nodeInfo.nodeOk ? 'OK' : 'WARN'}]`);
  console.log(`- node:sqlite: ${nodeInfo.sqliteDetail}`);

  console.log('\n[.env]');
  console.log(`- File: ${dotEnv.exists ? 'present' : 'missing'} (${ENV_PATH})`);
  console.log('- Key status (values never printed):');
  for (const key of KNOWN_ENV_KEYS) {
    const inFile = dotEnvValues.has(key) && dotEnvValues.get(key) !== '';
    const inEnv = process.env[key] !== undefined && process.env[key] !== '';
    const value = inEnv ? process.env[key] : (dotEnvValues.get(key) ?? '');
    const placeholders = PLACEHOLDER_VALUES.get(key);
    const isPlaceholder = Boolean(value && placeholders?.has(value.trim()));

    let status = 'missing';
    if (isPlaceholder) {
      status = 'set (placeholder)';
    } else if (inFile && inEnv) {
      status = 'set (.env + env)';
    } else if (inFile) {
      status = 'set (.env)';
    } else if (inEnv) {
      status = 'set (env)';
    }
    console.log(`  - ${key}: ${status}`);
  }

  console.log('\n[Effective Config (non-secret)]');
  const effectiveBaseUrl = sanitizeUrl(getEffectiveValue('OPENAI_BASE_URL', dotEnvValues) || 'https://api.openai.com/v1');
  const effectiveModel = getEffectiveValue('OPENAI_MODEL', dotEnvValues) || 'gpt-4o-mini';
  const effectiveStore = (getEffectiveValue('SESSION_STORE', dotEnvValues) || 'jsonl').toLowerCase();
  const effectivePacks = getEffectiveValue('ENABLED_TOOL_PACKS', dotEnvValues) || 'all';
  console.log(`- OPENAI_BASE_URL: ${effectiveBaseUrl}`);
  console.log(`- OPENAI_MODEL: ${effectiveModel}`);
  console.log(`- SESSION_STORE: ${effectiveStore}`);
  console.log(`- ENABLED_TOOL_PACKS: ${effectivePacks}`);

  console.log('\n[Local Tooling]');
  console.log(
    gitInfo.ok
      ? `- Git: [OK] ${gitInfo.path} (${gitInfo.version})`
      : '- Git: [MISSING] Not found via GIT_PATH, standard Windows paths, or PATH'
  );
  console.log(
    chromeInfo.ok
      ? `- Chrome: [OK] ${chromeInfo.path}`
      : '- Chrome: [MISSING] Not found via CHROME_PATH or standard paths'
  );
  console.log(`- Electron (desktop): [${electronInfo.ok ? 'OK' : 'MISSING'}] ${electronInfo.detail}`);
}

main().catch((err) => {
  process.stderr.write(`Fatal env check error: ${err?.message || err}\n`);
  process.exitCode = 1;
});
