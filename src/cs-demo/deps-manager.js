/**
 * Auto-discovery and environment inspection for CS2 Demo Agent tooling:
 * FFmpeg/ffprobe, hardware encoders, CS2 installation, HLAE (`AfxHookSource2.dll`),
 * `@laihoe/demoparser2`, running CS2 process check, and available `.dem` replays.
 *
 * Zero-dependency Node ESM module.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const ENV_CACHE_TTL_MS = 15_000;
const STEAM_CACHE_TTL_MS = 60_000;
const EXEC_TIMEOUT_MS = 5_000;
const ENCODER_PRIORITY = Object.freeze(['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264']);
const TRACKED_ENCODERS = Object.freeze(['h264_nvenc', 'hevc_nvenc', 'h264_qsv', 'h264_amf', 'libx264', 'aac']);

/** @type {Map<string, { expiresAt: number, env: CsDemoEnv }>} */
const envCache = new Map();
/** @type {{ expiresAt: number, value: { steamPath: string | null, libraryDirs: string[] } } | null} */
let steamCache = null;

/**
 * @typedef {object} EncoderSupport
 * @property {boolean} h264_nvenc
 * @property {boolean} hevc_nvenc
 * @property {boolean} h264_qsv
 * @property {boolean} h264_amf
 * @property {boolean} libx264
 * @property {boolean} aac
 * @property {string[]} list Available H.264 encoders sorted by priority.
 */

/**
 * @typedef {object} DemoFileEntry
 * @property {string} id Stable short ID for UI/API references.
 * @property {string} name File basename (e.g. `match730_...dem`).
 * @property {string} path Absolute normalized file path.
 * @property {number} size File size in bytes.
 * @property {number} mtimeMs Last modified timestamp in milliseconds.
 * @property {'workspace' | 'steam'} source Where the demo was discovered.
 */

/**
 * @typedef {object} CsDemoEnv
 * @property {string} platform
 * @property {string} workspaceRoot
 * @property {string} checkedAt
 * @property {{ available: boolean, path: string | null, version: string | null, hasLibass: boolean }} ffmpeg
 * @property {{ available: boolean, path: string | null, version: string | null }} ffprobe
 * @property {EncoderSupport} encoders
 * @property {string} bestEncoder
 * @property {{ available: boolean, path: string | null, dir: string | null, steamPath: string | null, replaysDir: string | null, pakPath: string | null, libraryDirs: string[] }} cs2
 * @property {{ available: boolean, path: string | null, dir: string | null, hookDllPath: string | null, ffmpegIniPath: string | null }} hlae
 * @property {{ available: boolean, version: string | null, error: string | null }} demoparser
 * @property {boolean} cs2Running
 * @property {{ workspaceRoot: string, demosDir: string, rendersDir: string, toolsBinDir: string, radarsDir: string, steamReplaysDir: string | null }} directories
 * @property {{ dir: string, count: number, maps: string[] }} radars
 */

/**
 * Run a command safely without invoking a shell.
 * @param {string} command
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @returns {string | null}
 */
function execQuiet(command, args, timeoutMs = EXEC_TIMEOUT_MS) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/**
 * Return true if `filePath` exists and is a regular file.
 * @param {string | null | undefined} filePath
 * @returns {boolean}
 */
function isFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Return true if `dirPath` exists and is a directory.
 * @param {string | null | undefined} dirPath
 * @returns {boolean}
 */
function isDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Deduplicate candidate paths while preserving order.
 * @param {Array<string | null | undefined>} items
 * @returns {string[]}
 */
function uniquePaths(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'string') continue;
    const resolved = path.resolve(item);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

/**
 * Locate an executable on `PATH` using `where` (Windows) or `which` (POSIX).
 * @param {string} name
 * @returns {string[]}
 */
function findOnPath(name) {
  const tool = process.platform === 'win32' ? 'where.exe' : 'which';
  const output = execQuiet(tool, [name]);
  if (!output) return [];
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && isFile(line));
}

/**
 * Recursively scan a directory up to `maxDepth` for files matching `fileName`.
 * Used for WinGet portable package folders where versioned subdirectories vary.
 * @param {string} rootDir
 * @param {string} fileName
 * @param {number} maxDepth
 * @param {number} [depth=0]
 * @returns {string[]}
 */
function findFileBounded(rootDir, fileName, maxDepth, depth = 0) {
  if (!isDir(rootDir) || depth > maxDepth) return [];
  const targetLower = fileName.toLowerCase();
  /** @type {string[]} */
  const matches = [];
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return matches;
  }
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === targetLower) {
      matches.push(full);
    } else if (entry.isDirectory() && depth < maxDepth) {
      if (targetLower === 'ffmpeg.exe' || targetLower === 'ffprobe.exe') {
        if (depth === 0 && !/ffmpeg|gyan|btbn/i.test(entry.name)) continue;
      }
      matches.push(...findFileBounded(full, fileName, maxDepth, depth + 1));
    }
  }
  return matches;
}

/**
 * Read the first non-empty version line from `ffmpeg`/`ffprobe -version`.
 * @param {string} binPath
 * @returns {string | null}
 */
function readBinaryVersion(binPath) {
  const out = execQuiet(binPath, ['-version']);
  if (!out) return null;
  const firstLine = out.split(/\r?\n/).find((line) => line.trim().length > 0);
  return firstLine ? firstLine.trim() : null;
}

/**
 * Discover `ffmpeg` and `ffprobe` binaries.
 * @param {string} workspaceRoot
 */
function discoverFfmpeg(workspaceRoot) {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const probeExe = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';

  const wingetPackages = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages')
    : null;
  const wingetFfmpeg = wingetPackages && process.platform === 'win32'
    ? findFileBounded(wingetPackages, exe, 4)
    : [];

  const envFfmpeg = process.env.FFMPEG_PATH;
  const ffmpegCandidates = uniquePaths([
    envFfmpeg && isDir(envFfmpeg) ? path.join(envFfmpeg, exe) : envFfmpeg,
    envFfmpeg && isDir(envFfmpeg) ? path.join(envFfmpeg, 'bin', exe) : null,
    path.join(workspaceRoot, 'tools-bin', 'ffmpeg', 'bin', exe),
    path.join(workspaceRoot, 'tools-bin', 'ffmpeg', exe),
    path.join(workspaceRoot, 'tools-bin', 'hlae', 'ffmpeg', exe),
    ...findOnPath('ffmpeg'),
    ...wingetFfmpeg,
    'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
    'C:\\Program Files (x86)\\ffmpeg\\bin\\ffmpeg.exe',
  ]);

  const ffmpegPath = ffmpegCandidates.find((p) => isFile(p)) ?? null;

  const envFfprobe = process.env.FFPROBE_PATH;
  const wingetFfprobe = wingetPackages && process.platform === 'win32'
    ? findFileBounded(wingetPackages, probeExe, 4)
    : [];

  const ffprobeCandidates = uniquePaths([
    envFfprobe && isDir(envFfprobe) ? path.join(envFfprobe, probeExe) : envFfprobe,
    envFfprobe && isDir(envFfprobe) ? path.join(envFfprobe, 'bin', probeExe) : null,
    ffmpegPath ? path.join(path.dirname(ffmpegPath), probeExe) : null,
    path.join(workspaceRoot, 'tools-bin', 'ffmpeg', 'bin', probeExe),
    path.join(workspaceRoot, 'tools-bin', 'ffmpeg', probeExe),
    ...findOnPath('ffprobe'),
    ...wingetFfprobe,
    'C:\\ProgramData\\chocolatey\\bin\\ffprobe.exe',
    'C:\\ffmpeg\\bin\\ffprobe.exe',
    'C:\\Program Files\\ffmpeg\\bin\\ffprobe.exe',
    'C:\\Program Files (x86)\\ffmpeg\\bin\\ffprobe.exe',
  ]);

  const ffprobePath = ffprobeCandidates.find((p) => isFile(p)) ?? null;

  return {
    ffmpeg: {
      available: Boolean(ffmpegPath),
      path: ffmpegPath,
      version: ffmpegPath ? readBinaryVersion(ffmpegPath) : null,
      hasLibass: ffmpegPath ? probeLibassSupport(ffmpegPath) : false,
    },
    ffprobe: {
      available: Boolean(ffprobePath),
      path: ffprobePath,
      version: ffprobePath ? readBinaryVersion(ffprobePath) : null,
    },
  };
}

/**
 * Check whether the discovered FFmpeg build includes `ass` / `subtitles` filters (`libass`).
 * @param {string} ffmpegPath
 * @returns {boolean}
 */
function probeLibassSupport(ffmpegPath) {
  const out = execQuiet(ffmpegPath, ['-hide_banner', '-filters']);
  if (!out) return false;
  return /\s(ass|subtitles)\s+V->V/m.test(out);
}

/**
 * Probe available video/audio encoders via `ffmpeg -hide_banner -encoders`.
 * @param {string | null} ffmpegPath
 * @returns {EncoderSupport}
 */
function probeEncoders(ffmpegPath) {
  /** @type {EncoderSupport} */
  const support = {
    h264_nvenc: false,
    hevc_nvenc: false,
    h264_qsv: false,
    h264_amf: false,
    libx264: false,
    aac: false,
    list: [],
  };
  if (!ffmpegPath) return support;

  const out = execQuiet(ffmpegPath, ['-hide_banner', '-encoders']);
  if (!out) return support;

  const found = new Set();
  for (const line of out.split(/\r?\n/)) {
    // Format: " V....D h264_nvenc           NVIDIA NVENC H.264 encoder ..."
    const match = line.match(/^\s*[VASF][.A-Z]{5}\s+(\S+)/);
    if (match) {
      found.add(match[1]);
    }
  }

  for (const name of TRACKED_ENCODERS) {
    if (found.has(name)) {
      support[name] = true;
    }
  }
  support.list = ENCODER_PRIORITY.filter((name) => support[name]);
  return support;
}

/**
 * Select the fastest available H.264 encoder from a `detectCsDemoEnv()` result (or encoder map/array).
 * Priority order: `h264_nvenc` -> `h264_qsv` -> `h264_amf` -> `libx264`.
 *
 * @param {CsDemoEnv | { encoders?: EncoderSupport | string[] } | EncoderSupport | string[] | null | undefined} env
 * @returns {'h264_nvenc' | 'h264_qsv' | 'h264_amf' | 'libx264'}
 */
export function pickBestEncoder(env) {
  if (!env) return 'libx264';
  const source = Array.isArray(env)
    ? env
    : env.encoders && typeof env.encoders === 'object'
      ? env.encoders
      : env;

  if (Array.isArray(source)) {
    const set = new Set(source);
    for (const candidate of ENCODER_PRIORITY) {
      if (set.has(candidate)) return candidate;
    }
    return 'libx264';
  }

  for (const candidate of ENCODER_PRIORITY) {
    if (source[candidate] === true) return candidate;
  }
  return 'libx264';
}

/**
 * Query Steam install path from Windows registry (`HKCU\Software\Valve\Steam`).
 * @returns {string | null}
 */
function readSteamPathFromRegistry() {
  if (process.platform !== 'win32') return null;
  const out = execQuiet('reg.exe', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath']);
  if (!out) return null;
  const match = out.match(/SteamPath\s+REG_SZ\s+(.+)/i);
  if (!match) return null;
  return path.resolve(match[1].trim().replace(/\//g, '\\'));
}

/**
 * Parse Valve `libraryfolders.vdf` to extract additional Steam library paths.
 * @param {string} steamPath
 * @returns {string[]}
 */
function parseSteamLibraryFolders(steamPath) {
  const vdfPath = path.join(steamPath, 'steamapps', 'libraryfolders.vdf');
  if (!isFile(vdfPath)) return [];
  let text;
  try {
    text = fs.readFileSync(vdfPath, 'utf8');
  } catch {
    return [];
  }
  const libs = [];
  const regex = /"path"\s+"([^"]+)"/gi;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const raw = match[1].replace(/\\\\/g, '\\');
    if (raw) libs.push(raw);
  }
  return libs;
}

/**
 * Collect candidate Steam library directories (cached briefly to avoid repeated sync `reg.exe` queries).
 * @param {{ forceRefresh?: boolean }} [options]
 * @returns {{ steamPath: string | null, libraryDirs: string[] }}
 */
function discoverSteamLibraries({ forceRefresh = false } = {}) {
  if (!forceRefresh && steamCache && steamCache.expiresAt > Date.now()) {
    return {
      steamPath: steamCache.value.steamPath,
      libraryDirs: [...steamCache.value.libraryDirs],
    };
  }

  const steamPath = readSteamPathFromRegistry();
  const vdfLibs = steamPath ? parseSteamLibraryFolders(steamPath) : [];
  const defaults = process.platform === 'win32'
    ? [
        'C:\\Program Files (x86)\\Steam',
        'C:\\Program Files\\Steam',
        'C:\\Steam',
        'D:\\Steam',
        'D:\\SteamLibrary',
        'E:\\Steam',
        'E:\\SteamLibrary',
      ]
    : [
        path.join(process.env.HOME || '', '.local', 'share', 'Steam'),
        path.join(process.env.HOME || '', '.steam', 'steam'),
      ];

  const libraryDirs = uniquePaths([steamPath, ...vdfLibs, ...defaults]).filter((dir) => isDir(dir));
  steamCache = {
    expiresAt: Date.now() + STEAM_CACHE_TTL_MS,
    value: { steamPath, libraryDirs },
  };
  return { steamPath, libraryDirs: [...libraryDirs] };
}

/**
 * Normalize an explicit `CS2_PATH` env var pointing at either `cs2.exe` or the CS2 install root.
 * @param {string | undefined} raw
 * @returns {{ exePath: string | null, dir: string | null }}
 */
function resolveCs2Override(raw) {
  if (!raw || typeof raw !== 'string') return { exePath: null, dir: null };
  const resolved = path.resolve(raw);
  if (isFile(resolved)) {
    const lower = resolved.toLowerCase();
    const marker = `${path.sep}game${path.sep}bin${path.sep}win64${path.sep}cs2.exe`;
    const idx = lower.indexOf(marker);
    const dir = idx >= 0 ? resolved.slice(0, idx) : path.resolve(path.dirname(resolved), '..', '..', '..');
    return { exePath: resolved, dir };
  }
  if (isDir(resolved)) {
    const candidate = path.join(resolved, 'game', 'bin', 'win64', 'cs2.exe');
    if (isFile(candidate)) return { exePath: candidate, dir: resolved };
  }
  return { exePath: null, dir: null };
}

/**
 * Discover CS2 installation, `cs2.exe`, `replays/`, and `pak01_dir.vpk`.
 * @param {{ forceRefresh?: boolean }} [options]
 */
function discoverCs2({ forceRefresh = false } = {}) {
  const { steamPath, libraryDirs } = discoverSteamLibraries({ forceRefresh });

  const override = resolveCs2Override(process.env.CS2_PATH);
  let cs2Path = override.exePath;
  let cs2Dir = override.dir;

  if (!cs2Path) {
    for (const libDir of libraryDirs) {
      const candidateDir = path.join(libDir, 'steamapps', 'common', 'Counter-Strike Global Offensive');
      const candidateExe = path.join(candidateDir, 'game', 'bin', 'win64', 'cs2.exe');
      if (isFile(candidateExe)) {
        cs2Path = candidateExe;
        cs2Dir = candidateDir;
        break;
      }
    }
  }

  const replaysDir = cs2Dir ? path.join(cs2Dir, 'game', 'csgo', 'replays') : null;
  const pakPath = cs2Dir ? path.join(cs2Dir, 'game', 'csgo', 'pak01_dir.vpk') : null;

  return {
    available: Boolean(cs2Path),
    path: cs2Path,
    dir: cs2Dir,
    steamPath,
    replaysDir: replaysDir && isDir(replaysDir) ? replaysDir : null,
    pakPath: pakPath && isFile(pakPath) ? pakPath : null,
    libraryDirs,
  };
}

/**
 * Locate `AfxHookSource2.dll` inside an HLAE directory (supports both `x64/` subfolder and root).
 * @param {string} hlaeDir
 * @returns {string | null}
 */
function findHookDll(hlaeDir) {
  const candidates = [
    path.join(hlaeDir, 'x64', 'AfxHookSource2.dll'),
    path.join(hlaeDir, 'AfxHookSource2.dll'),
  ];
  return candidates.find((p) => isFile(p)) ?? null;
}

/**
 * Discover `HLAE.exe` and `AfxHookSource2.dll`.
 * @param {string} workspaceRoot
 */
function discoverHlae(workspaceRoot) {
  const envHlae = process.env.HLAE_PATH;
  const dirCandidates = uniquePaths([
    envHlae ? (isDir(envHlae) ? envHlae : path.dirname(envHlae)) : null,
    path.join(workspaceRoot, 'tools-bin', 'hlae'),
    ...findOnPath('HLAE.exe').map((p) => path.dirname(p)),
    'C:\\HLAE',
    'C:\\Program Files\\HLAE',
    'C:\\Program Files (x86)\\HLAE',
    'C:\\tools\\hlae',
  ]);

  let exePath = null;
  let hlaeDir = null;
  let hookDllPath = null;

  for (const dir of dirCandidates) {
    const candidateExe = envHlae && isFile(envHlae) && path.resolve(path.dirname(envHlae)) === dir
      ? path.resolve(envHlae)
      : path.join(dir, 'HLAE.exe');
    if (!isFile(candidateExe)) continue;
    const candidateDll = findHookDll(dir);
    // Prefer an installation containing both HLAE.exe and AfxHookSource2.dll.
    if (candidateDll) {
      exePath = candidateExe;
      hlaeDir = dir;
      hookDllPath = candidateDll;
      break;
    }
    if (!exePath) {
      exePath = candidateExe;
      hlaeDir = dir;
    }
  }

  const ffmpegIniPath = hlaeDir ? path.join(hlaeDir, 'ffmpeg', 'ffmpeg.ini') : null;

  return {
    available: Boolean(exePath && hookDllPath),
    path: exePath,
    dir: hlaeDir,
    hookDllPath,
    ffmpegIniPath,
  };
}

/**
 * Check whether `@laihoe/demoparser2` can be resolved and loaded cleanly from `workspaceRoot`.
 * @param {string} workspaceRoot
 */
function checkDemoparser(workspaceRoot) {
  try {
    const anchorPkg = path.join(workspaceRoot, 'package.json');
    const req = isFile(anchorPkg) ? createRequire(anchorPkg) : createRequire(import.meta.url);
    const mod = req('@laihoe/demoparser2');
    if (!mod || typeof mod.parseHeader !== 'function') {
      return {
        available: false,
        version: null,
        error: '@laihoe/demoparser2 loaded without parseHeader export',
      };
    }
    let version = null;
    try {
      const pkgPath = req.resolve('@laihoe/demoparser2/package.json');
      const pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      version = typeof pkgJson.version === 'string' ? pkgJson.version : null;
    } catch {
      // Package may restrict exports; version is optional.
    }
    return { available: true, version, error: null };
  } catch (err) {
    return {
      available: false,
      version: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Count local radar PNG images under `<workspaceRoot>/tools-bin/radars/`.
 * @param {string} radarsDir
 * @returns {{ dir: string, count: number, maps: string[] }}
 */
function scanRadars(radarsDir) {
  if (!isDir(radarsDir)) {
    return { dir: radarsDir, count: 0, maps: [] };
  }
  try {
    const files = fs.readdirSync(radarsDir)
      .filter((name) => /\.png$/i.test(name))
      .sort();
    const maps = [...new Set(
      files.map((name) => name.replace(/_lower(_radar_psd|_radar)?\.png$/i, '').replace(/(_radar_psd|_radar)?\.png$/i, '').toLowerCase()),
    )];
    return { dir: radarsDir, count: files.length, maps };
  } catch {
    return { dir: radarsDir, count: 0, maps: [] };
  }
}

/**
 * Safely check whether `cs2.exe` is currently running via `tasklist` (non-destructive).
 * @returns {boolean}
 */
export function isCs2Running() {
  if (process.platform !== 'win32') return false;
  const out = execQuiet('tasklist.exe', ['/FI', 'IMAGENAME eq cs2.exe', '/FO', 'CSV', '/NH']);
  if (!out) return false;
  return out
    .split(/\r?\n/)
    .some((line) => line.trim().toLowerCase().startsWith('"cs2.exe",'));
}

/**
 * Resolve workspace demo directories and the discovered Steam replays directory (if present).
 * @param {string} [workspaceRoot=process.cwd()]
 * @returns {{ workspaceRoot: string, demosDir: string, rendersDir: string, toolsBinDir: string, radarsDir: string, steamReplaysDir: string | null }}
 */
export function getDemoDirectories(workspaceRoot = process.cwd()) {
  const root = path.resolve(workspaceRoot);
  const cs2 = discoverCs2();
  return {
    workspaceRoot: root,
    demosDir: path.join(root, 'demos'),
    rendersDir: path.join(root, 'renders'),
    toolsBinDir: path.join(root, 'tools-bin'),
    radarsDir: path.join(root, 'tools-bin', 'radars'),
    steamReplaysDir: cs2.replaysDir,
  };
}

/**
 * Generate a stable short ID for a demo entry.
 * @param {string} filePath
 * @returns {string}
 */
function demoEntryId(filePath) {
  const normalized = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
  return crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 12);
}

/**
 * Scan a single directory for `.dem` files.
 * @param {string | null | undefined} dirPath
 * @param {'workspace' | 'steam'} source
 * @returns {DemoFileEntry[]}
 */
function scanDemoDir(dirPath, source) {
  if (!isDir(dirPath)) return [];
  /** @type {DemoFileEntry[]} */
  const found = [];
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/\.dem$/i.test(entry.name)) continue;
    const fullPath = path.resolve(dirPath, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      found.push({
        id: demoEntryId(fullPath),
        name: entry.name,
        path: fullPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        source,
      });
    } catch {
      // Skip unreadable file.
    }
  }
  return found;
}

/**
 * List available CS2 `.dem` files from `<workspaceRoot>/demos/` and optionally Steam `game/csgo/replays/`.
 * Deduplicates by resolved path and by `(lowercase filename, byte size)`, preferring `'workspace'` entries.
 * Sorted newest first (`mtimeMs` descending).
 *
 * @param {{ workspaceRoot?: string, includeSteamReplays?: boolean }} [options]
 * @returns {DemoFileEntry[]}
 */
export function listAvailableDemos({ workspaceRoot = process.cwd(), includeSteamReplays = true } = {}) {
  const root = path.resolve(workspaceRoot);
  const demosDir = path.join(root, 'demos');
  const raw = [...scanDemoDir(demosDir, 'workspace')];

  if (includeSteamReplays) {
    const cs2 = discoverCs2();
    const replayDirs = uniquePaths([
      cs2.replaysDir,
      ...cs2.libraryDirs.map((lib) =>
        path.join(lib, 'steamapps', 'common', 'Counter-Strike Global Offensive', 'game', 'csgo', 'replays'),
      ),
    ]);
    for (const dir of replayDirs) {
      raw.push(...scanDemoDir(dir, 'steam'));
    }
  }

  const seenPaths = new Set();
  const seenFiles = new Set();
  /** @type {DemoFileEntry[]} */
  const deduped = [];

  for (const entry of raw) {
    const pathKey = process.platform === 'win32' ? entry.path.toLowerCase() : entry.path;
    const fileKey = `${entry.name.toLowerCase()}:${entry.size}`;
    if (seenPaths.has(pathKey) || seenFiles.has(fileKey)) continue;
    seenPaths.add(pathKey);
    seenFiles.add(fileKey);
    deduped.push(entry);
  }

  deduped.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.name.localeCompare(b.name));
  return deduped;
}

/**
 * Inspect and cache the local CS2 Demo Agent environment (FFmpeg, encoders, CS2, HLAE, demoparser2, radars).
 *
 * @param {{ workspaceRoot?: string, forceRefresh?: boolean }} [options]
 * @returns {CsDemoEnv}
 */
export function detectCsDemoEnv({ workspaceRoot = process.cwd(), forceRefresh = false } = {}) {
  const root = path.resolve(workspaceRoot);
  const cacheKey = process.platform === 'win32' ? root.toLowerCase() : root;
  const cached = envCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.env;
  }

  const { ffmpeg, ffprobe } = discoverFfmpeg(root);
  const encoders = probeEncoders(ffmpeg.path);
  const cs2 = discoverCs2({ forceRefresh });
  const hlae = discoverHlae(root);
  const demoparser = checkDemoparser(root);
  const cs2Running = isCs2Running();
  const directories = {
    workspaceRoot: root,
    demosDir: path.join(root, 'demos'),
    rendersDir: path.join(root, 'renders'),
    toolsBinDir: path.join(root, 'tools-bin'),
    radarsDir: path.join(root, 'tools-bin', 'radars'),
    steamReplaysDir: cs2.replaysDir,
  };
  const radars = scanRadars(directories.radarsDir);

  /** @type {CsDemoEnv} */
  const env = {
    platform: process.platform,
    workspaceRoot: root,
    checkedAt: new Date().toISOString(),
    ffmpeg,
    ffprobe,
    encoders,
    bestEncoder: pickBestEncoder(encoders),
    cs2,
    hlae,
    demoparser,
    cs2Running,
    directories,
    radars,
  };

  envCache.set(cacheKey, {
    expiresAt: Date.now() + ENV_CACHE_TTL_MS,
    env,
  });

  return env;
}
