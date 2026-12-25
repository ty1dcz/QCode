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
import zlib from 'node:zlib';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const ENV_CACHE_TTL_MS = 15_000;
const STEAM_CACHE_TTL_MS = 60_000;
const EXEC_TIMEOUT_MS = 5_000;
const EXTRACT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_EXTRACT_BYTES = 1024 * 1024 * 1024; // 1 GB
const DEMO_MAGIC_HEADERS = Object.freeze([
  Buffer.from('PBDEMS2\0', 'ascii'),
  Buffer.from('HL2DEMO\0', 'ascii'),
]);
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
 * @typedef {'workspace' | 'steam' | 'external'} DemoSource
 */

/**
 * @typedef {'workspace' | 'steam' | 'perfectworld' | '5e' | 'custom'} DemoOriginLabel
 */

/**
 * @typedef {object} DemoFileEntry
 * @property {string} id Stable short ID for UI/API references.
 * @property {string} name File basename (e.g. `match730_...dem`).
 * @property {string} path Absolute normalized file path.
 * @property {number} size File size in bytes.
 * @property {number} mtimeMs Last modified timestamp in milliseconds.
 * @property {DemoSource} source Where the demo was discovered.
 * @property {DemoOriginLabel} originLabel Platform/origin label (`workspace`, `steam`, `perfectworld`, `5e`, `custom`).
 */

/**
 * @typedef {object} DemoArchiveEntry
 * @property {string} id Stable short ID for UI/API references.
 * @property {string} name File basename (e.g. `match.dem.gz`).
 * @property {string} path Absolute normalized file path.
 * @property {number} size File size in bytes.
 * @property {number} mtimeMs Last modified timestamp in milliseconds.
 * @property {DemoSource} source Where the archive was discovered.
 * @property {'gz' | 'bz2' | 'zip'} format Archive compression format.
 * @property {DemoOriginLabel} originLabel Platform/origin label.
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
 * @property {{ workspaceRoot: string, demosDir: string, rendersDir: string, toolsBinDir: string, radarsDir: string, steamReplaysDir: string | null, extraDirs: string[], configFile: string }} directories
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
 * Infer a human-readable origin label from an external demo directory path.
 * @param {string} dirPath
 * @returns {DemoOriginLabel}
 */
function inferOriginLabel(dirPath) {
  const lower = String(dirPath || '').toLowerCase();
  if (/perfect[\s_-]*world|pwaclient|(^|[\\/])pwa([\\/]|$)|完美/.test(lower)) {
    return 'perfectworld';
  }
  if (/(^|[\\/])5e(arena|client|share|play|win)?([\\/]|$)|5earena|5eclient|5eshare|5eplay/.test(lower)) {
    return '5e';
  }
  return 'custom';
}

/**
 * Normalize a configured directory string, rejecting null bytes or control chars.
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeConfiguredDir(raw) {
  if (typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  if (!trimmed) return null;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  return path.resolve(trimmed);
}

/**
 * Read optional extra demo directories configured in `<workspaceRoot>/.agent-data/cs-demo-dirs.json`.
 * Supports either a JSON array of directory strings or `{ dirs: string[] }`.
 * @param {string} configFile
 * @returns {string[]}
 */
function readExtraDirsConfig(configFile) {
  if (!isFile(configFile)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray(parsed.dirs)
        ? parsed.dirs
        : [];
    return uniquePaths(rawList.map(normalizeConfiguredDir)).filter((dir) => isDir(dir));
  } catch {
    return [];
  }
}

/**
 * Return direct candidate Windows Perfect World Arena / 5E client demo directories.
 * Never scans drives recursively and never modifies discovered folders.
 * @returns {string[]}
 */
function getWindowsPlatformCandidateDirs() {
  if (process.platform !== 'win32') return [];
  const candidates = [
    // Perfect World Arena (完美世界竞技平台)
    'C:\\Program Files (x86)\\Perfect World Arena',
    'C:\\Program Files (x86)\\Perfect World Arena\\demo',
    'C:\\Program Files (x86)\\Perfect World Arena\\plugin\\csgo\\demo',
    'C:\\Program Files\\Perfect World Arena',
    'C:\\Program Files\\Perfect World Arena\\demo',
    'D:\\Perfect World Arena',
    'D:\\Perfect World Arena\\demo',
    'D:\\Perfect World Arena\\plugin\\csgo\\demo',
    'E:\\Perfect World Arena',
    'E:\\Perfect World Arena\\demo',
    'C:\\Program Files (x86)\\PWAClient\\demo',
    'D:\\PWAClient\\demo',
    'C:\\完美世界竞技平台\\demo',
    'D:\\完美世界竞技平台\\demo',
    // 5E Arena / 5EClient / 5EShare
    'C:\\5EArena',
    'C:\\5EArena\\demo',
    'D:\\5EArena',
    'D:\\5EArena\\demo',
    'C:\\5EClient\\demo',
    'D:\\5EClient\\demo',
    'C:\\5EShare\\Download',
    'D:\\5EShare\\Download',
    'E:\\5EShare\\Download',
    'D:\\5EPlay\\demo',
    'C:\\Program Files (x86)\\5EArena\\demo',
    'C:\\Program Files (x86)\\5EClient\\demo',
    'C:\\Program Files\\5EClient\\demo',
    'D:\\Program Files (x86)\\5EClient\\demo',
  ];
  if (process.env.LOCALAPPDATA) {
    candidates.push(
      path.join(process.env.LOCALAPPDATA, 'PerfectWorldArena', 'demo'),
      path.join(process.env.LOCALAPPDATA, 'Perfect World Arena', 'demo'),
      path.join(process.env.LOCALAPPDATA, '5EClient', 'demo'),
    );
  }
  if (process.env.APPDATA) {
    candidates.push(
      path.join(process.env.APPDATA, 'Perfect World Arena', 'demo'),
      path.join(process.env.APPDATA, '5EClient', 'demo'),
    );
  }
  return candidates;
}

/**
 * Discover read-only extra demo directories from `CS_DEMO_DIRS`, optional
 * `<workspaceRoot>/.agent-data/cs-demo-dirs.json`, and existing Windows Perfect World / 5E folders.
 *
 * @param {{ workspaceRoot?: string }} [options]
 * @returns {{ envDirs: string[], configDirs: string[], platformDirs: string[], allExtraDirs: string[] }}
 */
export function getExtraDemoDirs({ workspaceRoot = process.cwd() } = {}) {
  const root = path.resolve(workspaceRoot);
  const configFile = path.join(root, '.agent-data', 'cs-demo-dirs.json');

  const rawEnv = typeof process.env.CS_DEMO_DIRS === 'string' ? process.env.CS_DEMO_DIRS : '';
  const envDirs = uniquePaths(
    rawEnv.split(path.delimiter).map(normalizeConfiguredDir),
  ).filter((dir) => isDir(dir));

  const configDirs = readExtraDirsConfig(configFile);
  const platformDirs = uniquePaths(getWindowsPlatformCandidateDirs()).filter((dir) => isDir(dir));
  const allExtraDirs = uniquePaths([...envDirs, ...configDirs, ...platformDirs]);

  return {
    envDirs,
    configDirs,
    platformDirs,
    allExtraDirs,
  };
}

/**
 * Resolve workspace demo directories, discovered Steam replays, and extra demo directories.
 * @param {string} [workspaceRoot=process.cwd()]
 * @returns {{ workspaceRoot: string, demosDir: string, rendersDir: string, toolsBinDir: string, radarsDir: string, steamReplaysDir: string | null, extraDirs: string[], configFile: string }}
 */
export function getDemoDirectories(workspaceRoot = process.cwd()) {
  const root = path.resolve(workspaceRoot);
  const cs2 = discoverCs2();
  const extra = getExtraDemoDirs({ workspaceRoot: root });
  return {
    workspaceRoot: root,
    demosDir: path.join(root, 'demos'),
    rendersDir: path.join(root, 'renders'),
    toolsBinDir: path.join(root, 'tools-bin'),
    radarsDir: path.join(root, 'tools-bin', 'radars'),
    steamReplaysDir: cs2.replaysDir,
    extraDirs: extra.allExtraDirs,
    configFile: path.join(root, '.agent-data', 'cs-demo-dirs.json'),
  };
}

/**
 * Generate a stable short ID for a demo or archive entry.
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
 * @param {DemoSource} source
 * @param {DemoOriginLabel} originLabel
 * @returns {DemoFileEntry[]}
 */
function scanDemoDir(dirPath, source, originLabel) {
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
        originLabel,
      });
    } catch {
      // Skip unreadable file.
    }
  }
  return found;
}

/**
 * List available CS2 `.dem` files from `<workspaceRoot>/demos/`, Steam `game/csgo/replays/`,
 * and configured/auto-discovered extra demo directories (Perfect World Arena / 5E / custom).
 * Deduplicates by resolved path and by `(lowercase filename, byte size)`, preferring
 * `'workspace'` -> `'steam'` -> `'external'` entries. Sorted newest first (`mtimeMs` descending).
 *
 * @param {{ workspaceRoot?: string, includeSteamReplays?: boolean, includeExtraDirs?: boolean }} [options]
 * @returns {DemoFileEntry[]}
 */
export function listAvailableDemos({
  workspaceRoot = process.cwd(),
  includeSteamReplays = true,
  includeExtraDirs = true,
} = {}) {
  const root = path.resolve(workspaceRoot);
  const demosDir = path.join(root, 'demos');
  const raw = [...scanDemoDir(demosDir, 'workspace', 'workspace')];

  if (includeSteamReplays) {
    const cs2 = discoverCs2();
    const replayDirs = uniquePaths([
      cs2.replaysDir,
      ...cs2.libraryDirs.map((lib) =>
        path.join(lib, 'steamapps', 'common', 'Counter-Strike Global Offensive', 'game', 'csgo', 'replays'),
      ),
    ]);
    for (const dir of replayDirs) {
      raw.push(...scanDemoDir(dir, 'steam', 'steam'));
    }
  }

  if (includeExtraDirs) {
    const { allExtraDirs } = getExtraDemoDirs({ workspaceRoot: root });
    for (const dir of allExtraDirs) {
      raw.push(...scanDemoDir(dir, 'external', inferOriginLabel(dir)));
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
 * Determine archive compression format from a filename.
 * @param {string} fileName
 * @returns {{ format: 'gz' | 'bz2' | 'zip', isTarBz2: boolean, isExplicitDemoArchive: boolean } | null}
 */
function classifyArchiveName(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.dem.gz')) return { format: 'gz', isTarBz2: false, isExplicitDemoArchive: true };
  if (lower.endsWith('.dem.bz2')) return { format: 'bz2', isTarBz2: false, isExplicitDemoArchive: true };
  if (lower.endsWith('.dem.zip')) return { format: 'zip', isTarBz2: false, isExplicitDemoArchive: true };
  if (lower.endsWith('.tar.bz2') || lower.endsWith('.tbz2')) {
    return { format: 'bz2', isTarBz2: true, isExplicitDemoArchive: true };
  }
  if (lower.endsWith('.gz')) return { format: 'gz', isTarBz2: false, isExplicitDemoArchive: false };
  if (lower.endsWith('.bz2')) return { format: 'bz2', isTarBz2: false, isExplicitDemoArchive: false };
  if (lower.endsWith('.zip')) return { format: 'zip', isTarBz2: false, isExplicitDemoArchive: false };
  return null;
}

/**
 * Scan a single directory for supported CS2 demo archive files.
 * @param {string | null | undefined} dirPath
 * @param {DemoSource} source
 * @param {DemoOriginLabel} originLabel
 * @param {boolean} requireDemoHint
 * @returns {DemoArchiveEntry[]}
 */
function scanArchiveDir(dirPath, source, originLabel, requireDemoHint) {
  if (!isDir(dirPath)) return [];
  /** @type {DemoArchiveEntry[]} */
  const found = [];
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const info = classifyArchiveName(entry.name);
    if (!info) continue;
    if (
      requireDemoHint
      && !info.isExplicitDemoArchive
      && !/(\.dem\.|match|demo|cs2|csgo|faceit|5e|pwa)/i.test(entry.name)
    ) {
      continue;
    }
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
        format: info.format,
        originLabel,
      });
    } catch {
      // Skip unreadable file.
    }
  }
  return found;
}

/**
 * List compressed CS2 demo archives (`.dem.gz`, `.dem.bz2`, `.dem.zip`, `.tar.bz2`, `.gz`, `.bz2`, `.zip`)
 * from `<workspaceRoot>/demos/`, Steam replays, and extra demo directories.
 * Deduplicated preferring `'workspace'` -> `'steam'` -> `'external'`, sorted newest first.
 *
 * @param {{ workspaceRoot?: string, includeSteamReplays?: boolean, includeExtraDirs?: boolean }} [options]
 * @returns {DemoArchiveEntry[]}
 */
export function listDemoArchives({
  workspaceRoot = process.cwd(),
  includeSteamReplays = true,
  includeExtraDirs = true,
} = {}) {
  const root = path.resolve(workspaceRoot);
  const demosDir = path.join(root, 'demos');
  const raw = [...scanArchiveDir(demosDir, 'workspace', 'workspace', false)];

  if (includeSteamReplays) {
    const cs2 = discoverCs2();
    const replayDirs = uniquePaths([
      cs2.replaysDir,
      ...cs2.libraryDirs.map((lib) =>
        path.join(lib, 'steamapps', 'common', 'Counter-Strike Global Offensive', 'game', 'csgo', 'replays'),
      ),
    ]);
    for (const dir of replayDirs) {
      raw.push(...scanArchiveDir(dir, 'steam', 'steam', true));
    }
  }

  if (includeExtraDirs) {
    const { allExtraDirs } = getExtraDemoDirs({ workspaceRoot: root });
    for (const dir of allExtraDirs) {
      raw.push(...scanArchiveDir(dir, 'external', inferOriginLabel(dir), false));
    }
  }

  const seenPaths = new Set();
  const seenFiles = new Set();
  /** @type {DemoArchiveEntry[]} */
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
 * Return true if an archive entry name attempts path traversal / zip-slip or contains control chars.
 * @param {string} entryName
 * @returns {boolean}
 */
function isUnsafeArchiveEntry(entryName) {
  if (typeof entryName !== 'string' || !entryName) return true;
  if (/[\x00-\x1f\x7f]/.test(entryName)) return true;
  if (entryName.startsWith('/') || entryName.startsWith('\\')) return true;
  if (/^[a-zA-Z]:/.test(entryName)) return true;
  const segments = entryName.split(/[\\/]+/);
  return segments.some((seg) => seg === '..');
}

/**
 * Sanitize a candidate demo basename into a safe `.dem` filename inside `demos/`.
 * @param {string} rawName
 * @returns {string}
 */
function sanitizeDemoFileName(rawName) {
  const baseOnly = String(rawName || '').split(/[\\/]/).pop() || '';
  let stem = baseOnly
    .replace(/\.(tar\.bz2|tbz2|dem\.gz|dem\.bz2|dem\.zip|dem|gz|bz2|zip)$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (!stem || stem === '.' || stem === '..') {
    stem = 'extracted_demo';
  }
  if (stem.length > 160) {
    stem = stem.slice(0, 160).replace(/[.\s]+$/g, '') || 'extracted_demo';
  }
  return `${stem}.dem`;
}

/**
 * Check whether `targetPath` is strictly inside `parentDir`.
 * @param {string} parentDir
 * @param {string} targetPath
 * @returns {boolean}
 */
function isStrictlyInside(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Create a Transform stream that enforces a strict uncompressed byte limit.
 * @param {number} maxBytes
 * @returns {{ transform: Transform, getTotalBytes: () => number }}
 */
function createByteCapTransform(maxBytes) {
  let total = 0;
  const transform = new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.length;
      if (total > maxBytes) {
        callback(new Error(`Decompressed demo exceeds maxBytes limit (${maxBytes} bytes).`));
        return;
      }
      callback(null, chunk);
    },
  });
  return { transform, getTotalBytes: () => total };
}

/**
 * Run a command asynchronously without invoking a shell.
 * @param {string} command
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, timeoutMs?: number }} [options]
 * @returns {Promise<string>}
 */
function execAsync(command, args, { env, timeoutMs = EXEC_TIMEOUT_MS } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      command,
      args,
      {
        encoding: 'utf8',
        env,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message || '').trim();
          rejectPromise(new Error(detail || `${command} exited with error`));
          return;
        }
        resolvePromise(String(stdout || ''));
      },
    );
  });
}

/**
 * Stream a child process's stdout directly to `destPath` while enforcing `maxBytes`.
 * Kills the child immediately if the limit or timeout is exceeded.
 * @param {string} command
 * @param {string[]} args
 * @param {string} destPath
 * @param {number} maxBytes
 * @param {number} [timeoutMs]
 * @returns {Promise<number>}
 */
function streamProcessToFile(command, args, destPath, maxBytes, timeoutMs = EXTRACT_TIMEOUT_MS) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const outStream = fs.createWriteStream(destPath);
    const { transform, getTotalBytes } = createByteCapTransform(maxBytes);

    let settled = false;
    let stderrText = '';
    let closeCode = null;
    let closeSignal = null;
    let processClosed = false;
    let streamFinished = false;
    let streamError = null;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      outStream.destroy();
      rejectPromise(new Error(`Archive extraction timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    const finalize = () => {
      if (settled || !processClosed || !streamFinished) return;
      settled = true;
      clearTimeout(timer);
      if (streamError) {
        rejectPromise(streamError);
        return;
      }
      if (closeCode !== 0) {
        const msg = stderrText.trim() || `${command} exited with code ${closeCode ?? closeSignal}`;
        rejectPromise(new Error(msg));
        return;
      }
      resolvePromise(getTotalBytes());
    };

    child.stderr.on('data', (chunk) => {
      if (stderrText.length < 4096) {
        stderrText += chunk.toString('utf8');
      }
    });

    child.on('error', (err) => {
      streamError = streamError || err;
      outStream.destroy();
      processClosed = true;
      streamFinished = true;
      finalize();
    });

    child.on('close', (code, signal) => {
      closeCode = code;
      closeSignal = signal;
      processClosed = true;
      finalize();
    });

    pipeline(child.stdout, transform, outStream)
      .then(() => {
        streamFinished = true;
        finalize();
      })
      .catch((err) => {
        streamError = err;
        streamFinished = true;
        child.kill();
        finalize();
      });
  });
}

/**
 * Inspect entries inside a tar/zip archive using `tar -tf` (validates ALL entries against zip-slip)
 * and return the first `.dem` entry name.
 * @param {string} tarBin
 * @param {string} archivePath
 * @returns {Promise<string>}
 */
async function listAndSelectTarDemEntry(tarBin, archivePath) {
  const listing = await execAsync(tarBin, ['-tf', archivePath], { timeoutMs: EXTRACT_TIMEOUT_MS });
  const entries = listing
    .split(/\r?\n/)
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.length > 0);

  if (entries.length === 0) {
    throw new Error('Archive is empty.');
  }
  for (const entry of entries) {
    if (isUnsafeArchiveEntry(entry)) {
      throw new Error(`Unsafe archive entry rejected (path traversal): ${entry}`);
    }
  }
  const demEntry = entries.find((entry) => !entry.endsWith('/') && !entry.endsWith('\\') && /\.dem$/i.test(entry));
  if (!demEntry) {
    throw new Error('Archive does not contain a .dem replay file.');
  }
  return demEntry;
}

/**
 * Extract a `.zip` / `.dem.zip` archive safely on Windows via .NET `ZipFile` (env-passed paths,
 * UTF-8 entry names, full zip-slip scan, chunked byte-cap stream — zero shell interpolation).
 * @param {string} archivePath
 * @param {string} destPath
 * @param {number} maxBytes
 * @returns {Promise<{ entryName: string, bytes: number }>}
 */
async function extractZipWindows(archivePath, destPath, maxBytes) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '$archivePath = $env:Q_ARCHIVE_PATH',
    '$destPath = $env:Q_DEST_PATH',
    '[long]$maxBytes = [long]$env:Q_MAX_BYTES',
    '$zip = [System.IO.Compression.ZipFile]::OpenRead($archivePath)',
    'try {',
    '  $demEntry = $null',
    '  foreach ($entry in $zip.Entries) {',
    '    $name = $entry.FullName',
    "    if ([string]::IsNullOrEmpty($name) -or $name -match '[\\x00-\\x1f\\x7f]' -or $name.StartsWith('/') -or $name.StartsWith('\\') -or $name -match '^[a-zA-Z]:') {",
    '      throw ("UNSAFE_ENTRY:" + $name)',
    '    }',
    "    $parts = $name -split '[\\\\/]+'",
    "    if ($parts -contains '..') {",
    '      throw ("UNSAFE_ENTRY:" + $name)',
    '    }',
    "    if (-not $demEntry -and -not [string]::IsNullOrEmpty($entry.Name) -and -not $name.EndsWith('/') -and -not $name.EndsWith('\\') -and ($entry.Name -match '\\.dem$')) {",
    '      $demEntry = $entry',
    '    }',
    '  }',
    '  if (-not $demEntry) { throw "NO_DEM_ENTRY" }',
    '  if ($demEntry.Length -gt $maxBytes) { throw ("SIZE_LIMIT_EXCEEDED:" + $demEntry.Length) }',
    '  $inStream = $demEntry.Open()',
    '  $outStream = [System.IO.File]::Create($destPath)',
    '  try {',
    '    $buf = New-Object byte[] 65536',
    '    [long]$total = 0',
    '    while (($read = $inStream.Read($buf, 0, $buf.Length)) -gt 0) {',
    '      $total += $read',
    '      if ($total -gt $maxBytes) { throw "SIZE_LIMIT_EXCEEDED" }',
    '      $outStream.Write($buf, 0, $read)',
    '    }',
    '  } finally {',
    '    $outStream.Dispose()',
    '    $inStream.Dispose()',
    '  }',
    '  @{ entryName = $demEntry.FullName; bytes = $total } | ConvertTo-Json -Compress',
    '} finally {',
    '  $zip.Dispose()',
    '}',
  ].join('\n');

  const stdout = await execAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      env: {
        ...process.env,
        Q_ARCHIVE_PATH: archivePath,
        Q_DEST_PATH: destPath,
        Q_MAX_BYTES: String(maxBytes),
      },
      timeoutMs: EXTRACT_TIMEOUT_MS,
    },
  );
  const lastLine = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop();
  if (!lastLine) {
    throw new Error('Zip extraction returned empty output.');
  }
  return JSON.parse(lastLine);
}

/**
 * Verify that an extracted file starts with a valid CS2/Source demo magic header
 * (`PBDEMS2\0` or `HL2DEMO\0`).
 * @param {string} filePath
 * @returns {boolean}
 */
function hasValidDemoMagicHeader(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(8);
    const bytesRead = fs.readSync(fd, buf, 0, 8, 0);
    if (bytesRead < 8) return false;
    return DEMO_MAGIC_HEADERS.some((magic) => buf.equals(magic));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Safely extract a compressed CS2 demo archive (`.gz`/`.dem.gz`, `.zip`/`.dem.zip`,
 * `.tar.bz2`/`.tbz2`, or `.bz2`/`.dem.bz2` when `bzip2`/`7z` is installed) into
 * `<workspaceRoot>/demos/`. Never modifies or deletes the source archive.
 *
 * Security invariants:
 * - Enforces `maxBytes` (default 1 GB) to block decompression bombs.
 * - Rejects zip-slip / path traversal entries before extracting any data.
 * - Verifies `PBDEMS2\0` or `HL2DEMO\0` magic header before committing to `demos/`.
 * - Atomically moves validated output into `demos/` and always removes temp files.
 *
 * @param {{ archivePath: string, workspaceRoot?: string, maxBytes?: number }} options
 * @returns {Promise<{ ok: true, outputPath: string, fileName: string, size: number, format: 'gz' | 'bz2' | 'zip', alreadyExists: boolean }>}
 */
export async function extractDemoArchive({
  archivePath,
  workspaceRoot = process.cwd(),
  maxBytes = DEFAULT_MAX_EXTRACT_BYTES,
} = {}) {
  if (typeof archivePath !== 'string' || !archivePath.trim()) {
    throw new Error('archivePath must be a non-empty string.');
  }
  if (/[\x00-\x1f\x7f]/.test(archivePath)) {
    throw new Error('Invalid archivePath: control characters are not allowed.');
  }
  const limitBytes = Number(maxBytes);
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) {
    throw new Error('maxBytes must be a positive number.');
  }
  const capBytes = Math.floor(limitBytes);

  const resolvedArchive = path.resolve(archivePath.trim());
  let archiveStat;
  try {
    archiveStat = fs.statSync(resolvedArchive);
  } catch {
    throw new Error(`Archive file not found: ${resolvedArchive}`);
  }
  if (!archiveStat.isFile()) {
    throw new Error(`Archive path is not a regular file: ${resolvedArchive}`);
  }

  const archiveInfo = classifyArchiveName(path.basename(resolvedArchive));
  if (!archiveInfo) {
    throw new Error(
      `Unsupported archive format for "${path.basename(resolvedArchive)}". Supported: .dem.gz, .gz, .dem.zip, .zip, .tar.bz2, .tbz2, .dem.bz2, .bz2.`,
    );
  }

  const root = path.resolve(workspaceRoot);
  const demosDir = path.join(root, 'demos');
  fs.mkdirSync(demosDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(demosDir, '.tmp-extract-'));
  const tmpDemPath = path.join(tmpDir, 'payload.dem');

  try {
    let targetBaseHint = path.basename(resolvedArchive);
    let extractedBytes = 0;

    if (archiveInfo.format === 'gz') {
      const { transform, getTotalBytes } = createByteCapTransform(capBytes);
      await pipeline(
        fs.createReadStream(resolvedArchive),
        zlib.createGunzip(),
        transform,
        fs.createWriteStream(tmpDemPath),
      );
      extractedBytes = getTotalBytes();
    } else if (archiveInfo.format === 'zip') {
      if (process.platform === 'win32') {
        const result = await extractZipWindows(resolvedArchive, tmpDemPath, capBytes);
        targetBaseHint = result.entryName || targetBaseHint;
        extractedBytes = Number(result.bytes) || fs.statSync(tmpDemPath).size;
      } else {
        const unzipBin = findOnPath('unzip')[0];
        if (unzipBin) {
          const listing = await execAsync(unzipBin, ['-Z1', '--', resolvedArchive], { timeoutMs: EXTRACT_TIMEOUT_MS });
          const entries = listing.split(/\r?\n/).filter((line) => line.length > 0);
          if (entries.length === 0) throw new Error('Archive is empty.');
          for (const entry of entries) {
            if (isUnsafeArchiveEntry(entry)) {
              throw new Error(`Unsafe archive entry rejected (path traversal): ${entry}`);
            }
          }
          const demEntry = entries.find((entry) => !entry.endsWith('/') && /\.dem$/i.test(entry));
          if (!demEntry) throw new Error('Archive does not contain a .dem replay file.');
          targetBaseHint = demEntry;
          extractedBytes = await streamProcessToFile(unzipBin, ['-p', '--', resolvedArchive, demEntry], tmpDemPath, capBytes);
        } else {
          const tarBin = findOnPath('tar')[0] || 'tar';
          const demEntry = await listAndSelectTarDemEntry(tarBin, resolvedArchive);
          targetBaseHint = demEntry;
          extractedBytes = await streamProcessToFile(tarBin, ['-xOf', resolvedArchive, demEntry], tmpDemPath, capBytes);
        }
      }
    } else {
      // bz2 / dem.bz2 / tar.bz2 / tbz2
      const tarBin = process.platform === 'win32'
        ? (findOnPath('tar.exe')[0] || 'tar.exe')
        : (findOnPath('tar')[0] || 'tar');

      if (archiveInfo.isTarBz2) {
        const demEntry = await listAndSelectTarDemEntry(tarBin, resolvedArchive);
        targetBaseHint = demEntry;
        extractedBytes = await streamProcessToFile(tarBin, ['-xOf', resolvedArchive, demEntry], tmpDemPath, capBytes);
      } else {
        const bzip2Bin = findOnPath('bzip2')[0];
        const sevenZipCandidates = [
          ...findOnPath('7z'),
          ...(process.platform === 'win32'
            ? [
                'C:\\Program Files\\7-Zip\\7z.exe',
                'C:\\Program Files (x86)\\7-Zip\\7z.exe',
              ]
            : []),
        ];
        const sevenZipBin = sevenZipCandidates.find((candidate) => isFile(candidate)) || null;

        if (bzip2Bin) {
          extractedBytes = await streamProcessToFile(bzip2Bin, ['-dc', '--', resolvedArchive], tmpDemPath, capBytes);
        } else if (sevenZipBin) {
          extractedBytes = await streamProcessToFile(sevenZipBin, ['e', '-so', '--', resolvedArchive], tmpDemPath, capBytes);
        } else {
          // Handle misnamed .tar.bz2 files when system tar can inspect them; otherwise give actionable guidance.
          let demEntry = null;
          try {
            demEntry = await listAndSelectTarDemEntry(tarBin, resolvedArchive);
          } catch (tarErr) {
            const msg = tarErr instanceof Error ? tarErr.message : String(tarErr);
            if (/Unsafe archive entry|does not contain a \.dem/i.test(msg)) {
              throw tarErr;
            }
          }
          if (demEntry) {
            targetBaseHint = demEntry;
            extractedBytes = await streamProcessToFile(tarBin, ['-xOf', resolvedArchive, demEntry], tmpDemPath, capBytes);
          } else {
            throw new Error(
              'Raw single-file .bz2 extraction requires bzip2 or 7-Zip on PATH (built-in tar.exe only extracts .tar.bz2 archives). Install 7-Zip or bzip2, or extract the .bz2 replay into demos/.',
            );
          }
        }
      }
    }

    if (!isFile(tmpDemPath) || !hasValidDemoMagicHeader(tmpDemPath)) {
      throw new Error('Invalid CS2 demo header: extracted file does not start with PBDEMS2 or HL2DEMO magic bytes.');
    }

    const actualSize = fs.statSync(tmpDemPath).size;
    if (actualSize > capBytes) {
      throw new Error(`Decompressed demo exceeds maxBytes limit (${capBytes} bytes).`);
    }
    const finalSize = actualSize || extractedBytes;

    const safeFileName = sanitizeDemoFileName(targetBaseHint);
    let finalPath = path.resolve(demosDir, safeFileName);
    if (!isStrictlyInside(demosDir, finalPath)) {
      throw new Error('Access denied: extracted output path escapes demos/ directory.');
    }

    if (fs.existsSync(finalPath)) {
      const existingStat = fs.statSync(finalPath);
      if (existingStat.isFile() && existingStat.size === finalSize) {
        return {
          ok: true,
          outputPath: finalPath,
          fileName: path.basename(finalPath),
          size: existingStat.size,
          format: archiveInfo.format,
          alreadyExists: true,
        };
      }
      const hash8 = crypto
        .createHash('sha1')
        .update(`${resolvedArchive}:${archiveStat.size}:${archiveStat.mtimeMs}`)
        .digest('hex')
        .slice(0, 8);
      const stem = safeFileName.replace(/\.dem$/i, '');
      const altName = `${stem}-${hash8}.dem`;
      finalPath = path.resolve(demosDir, altName);
      if (!isStrictlyInside(demosDir, finalPath)) {
        throw new Error('Access denied: extracted output path escapes demos/ directory.');
      }
      if (fs.existsSync(finalPath)) {
        const altStat = fs.statSync(finalPath);
        if (altStat.isFile() && altStat.size === finalSize) {
          return {
            ok: true,
            outputPath: finalPath,
            fileName: path.basename(finalPath),
            size: altStat.size,
            format: archiveInfo.format,
            alreadyExists: true,
          };
        }
      }
    }

    fs.renameSync(tmpDemPath, finalPath);
    return {
      ok: true,
      outputPath: finalPath,
      fileName: path.basename(finalPath),
      size: finalSize,
      format: archiveInfo.format,
      alreadyExists: false,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of extraction staging dir.
    }
  }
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
  const extra = getExtraDemoDirs({ workspaceRoot: root });
  const directories = {
    workspaceRoot: root,
    demosDir: path.join(root, 'demos'),
    rendersDir: path.join(root, 'renders'),
    toolsBinDir: path.join(root, 'tools-bin'),
    radarsDir: path.join(root, 'tools-bin', 'radars'),
    steamReplaysDir: cs2.replaysDir,
    extraDirs: extra.allExtraDirs,
    configFile: path.join(root, '.agent-data', 'cs-demo-dirs.json'),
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
