// Strict allowlist staging script for Q Desktop Windows installer.
// Guarantees ZERO personal data (.env, SQLite DBs, chats, uploads, CS2 demos/renders/bgm,
// outputs, workspaces, tools-bin, logs) ever enter the packaged installer.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAGE_ROOT = path.join(REPO_ROOT, 'desktop', '.pack-stage', 'app-server');

// Explicit allowlist of runtime files/directories shipped inside resources/app-server/.
const ALLOWLIST_FILES = [
  'package.json',
  'package-lock.json',
  '.env.example',
];

const ALLOWLIST_DIRS = [
  { name: 'src', allowedExts: new Set(['.js', '.mjs', '.cjs', '.json']) },
  { name: 'public', allowedExts: null }, // all static frontend assets
  { name: 'skills', allowedExts: new Set(['.md', '.txt', '.json', '.js', '.mjs', '.yaml', '.yml']) },
  { name: 'extensions', allowedExts: new Set(['.js', '.mjs', '.cjs', '.json', '.md']) },
  { name: 'node_modules', allowedExts: null }, // root prod deps (@laihoe/demoparser2, playwright-core)
];

// Hard fail-safe blocklist checked against EVERY staged file after copy.
const FORBIDDEN_DIR_NAMES = new Set([
  '.agent-data',
  '.agent-sessions',
  '.agent-uploads',
  '.pgdata',
  '.idea',
  '.git',
  'demos',
  'renders',
  'bgm',
  'workspaces',
  'tools-bin',
  'logs',
  'outputs',
]);

const FORBIDDEN_FILE_NAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  'q.db',
  'test.txt',
]);

const FORBIDDEN_EXTS = new Set([
  '.db',
  '.db-wal',
  '.db-shm',
  '.sqlite',
  '.sqlite3',
  '.jsonl',
  '.dem',
  '.mp4',
  '.mkv',
  '.avi',
  '.wav',
  '.mp3',
  '.flac',
]);

async function copyDirAllowlisted(srcDir, dstDir, allowedExts) {
  if (!fs.existsSync(srcDir)) return;
  await fsp.mkdir(dstDir, { recursive: true });
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const lowerName = entry.name.toLowerCase();

    if (entry.isSymbolicLink()) continue;

    if (entry.isDirectory()) {
      if (FORBIDDEN_DIR_NAMES.has(lowerName)) continue;
      await copyDirAllowlisted(srcPath, dstPath, allowedExts);
      continue;
    }

    if (!entry.isFile()) continue;
    if (FORBIDDEN_FILE_NAMES.has(lowerName)) continue;
    if (lowerName.startsWith('.env.') && lowerName !== '.env.example') continue;

    const ext = path.extname(lowerName);
    if (FORBIDDEN_EXTS.has(ext)) continue;
    if (allowedExts && !allowedExts.has(ext)) continue;

    await fsp.copyFile(srcPath, dstPath);
  }
}

async function auditStagedDir(rootDir) {
  let fileCount = 0;
  let totalBytes = 0;
  const violations = [];

  async function walk(current) {
    const entries = await fsp.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      const lowerName = entry.name.toLowerCase();

      if (entry.isDirectory()) {
        if (FORBIDDEN_DIR_NAMES.has(lowerName)) {
          violations.push(`Forbidden directory staged: ${relPath}`);
          continue;
        }
        await walk(fullPath);
        continue;
      }

      if (FORBIDDEN_FILE_NAMES.has(lowerName)) {
        violations.push(`Forbidden file staged: ${relPath}`);
        continue;
      }
      if (lowerName.startsWith('.env.') && lowerName !== '.env.example') {
        violations.push(`Unexpected env file staged: ${relPath}`);
        continue;
      }
      if (FORBIDDEN_EXTS.has(path.extname(lowerName))) {
        violations.push(`Forbidden personal/media extension staged: ${relPath}`);
        continue;
      }

      const st = await fsp.stat(fullPath);
      fileCount += 1;
      totalBytes += st.size;
    }
  }

  await walk(rootDir);

  // Sanity-check .env.example contains no real sk-... API key.
  const envExamplePath = path.join(rootDir, '.env.example');
  if (fs.existsSync(envExamplePath)) {
    const text = await fsp.readFile(envExamplePath, 'utf8');
    if (/\bsk-[A-Za-z0-9_-]{16,}\b/.test(text)) {
      violations.push('Potential real API key detected inside .env.example');
    }
  }

  if (violations.length > 0) {
    throw new Error(`Installer privacy audit FAILED:\n- ${violations.join('\n- ')}`);
  }

  return { fileCount, totalBytes };
}

async function main() {
  console.log('[prepare-installer] Cleaning previous staging directory...');
  await fsp.rm(path.join(REPO_ROOT, 'desktop', '.pack-stage'), { recursive: true, force: true });
  await fsp.mkdir(STAGE_ROOT, { recursive: true });

  for (const fileName of ALLOWLIST_FILES) {
    const src = path.join(REPO_ROOT, fileName);
    if (!fs.existsSync(src)) {
      if (fileName === '.env.example') continue;
      throw new Error(`Required file missing: ${fileName}`);
    }
    await fsp.copyFile(src, path.join(STAGE_ROOT, fileName));
  }

  for (const dirSpec of ALLOWLIST_DIRS) {
    const src = path.join(REPO_ROOT, dirSpec.name);
    const dst = path.join(STAGE_ROOT, dirSpec.name);
    await copyDirAllowlisted(src, dst, dirSpec.allowedExts);
  }

  const { fileCount, totalBytes } = await auditStagedDir(STAGE_ROOT);
  const mb = (totalBytes / (1024 * 1024)).toFixed(2);
  console.log(`[prepare-installer] Privacy audit PASSED: ${fileCount} files staged (${mb} MB), 0 personal data files.`);
}

main().catch((err) => {
  console.error(`[prepare-installer] ERROR: ${err.message || err}`);
  process.exit(1);
});
