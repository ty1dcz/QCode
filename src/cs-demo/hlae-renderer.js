/**
 * Real CS2 + HLAE (`AfxHookSource2.dll`) + FFmpeg 3D Source 2 highlight renderer.
 *
 * Architecture matches battle-tested Source 2 recorders (no server plugin, no `gameinfo.gi` patch):
 *  - Launches `cs2.exe` via `HLAE.exe -customLoader -noGui -autoStart -noConfig -afxDisableSteamStorage`
 *    with `-insecure`, `-netconport`, `-afxFixNetCon`, `-condebug`, and sandboxed `USRLOCALCSGO`
 *    so the user's real CS2 cfg/keybinds/video settings stay untouched.
 *  - Pushes a sorted `mirv_cmd` XML schedule (`<commandSystem><commands>...</commands></commandSystem>`)
 *    over TCP netcon (`node:net`), verifies HLAE loaded cleanly (checks for `Unknown command`),
 *    then sends `playdemo "<native-backslash-path>"`.
 *  - Implements the wall-clock audio settle gate (`demo_pause` -> 3s wall wait -> `demo_resume; mirv_streams record start`)
 *    and tracks `[qcs] seq i of n ...` / `[qcs] progress ...` markers in real time.
 *  - Also produces a valid standalone `.cfg` script (`cfgText`) for inspection/manual execution.
 *
 * SAFETY: Strictly enforces `-insecure` in every generated launch command so
 * Counter-Strike 2 can NEVER connect to VAC-secured servers while HLAE is injected.
 *
 * Zero external npm dependencies (Node ESM built-ins + `./deps-manager.js`).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { isCs2Running, pickBestEncoder } from './deps-manager.js';

const STEAMID64_BASE = 76561197960265728n;
const MIN_CS2_TICK = 96;
const DEFAULT_TICKRATE = 64;
const DEFAULT_NETCON_PORT = 4577;
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_SETTLE_MS = 3_000;
const DEFAULT_DEMO_START_TIMEOUT_MS = 120_000;
const DEFAULT_NETCON_CONNECT_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 500;
const MARK_PREFIX = '[qcs]';
const MAX_SAFE_CFG_NAME = /^[A-Za-z0-9._-]+\.cfg$/;
const FORBIDDEN_SECURITY_FLAGS = /(?:^|\s)(?:-secure|--secure|-noinsecure|!-insecure)(?=\s|$)|(?:\+|-)(?:insecure)\s+0(?=\s|$)/i;

/**
 * @typedef {object} SlowMoConfig
 * @property {number} factor
 * @property {number} preSec
 * @property {number} postSec
 * @property {boolean} lastKillOnly
 */

/**
 * @typedef {{ startTick: number, endTick: number, factor: number }} SlowMoWindow
 */

/**
 * @typedef {object} HlaeClipInput
 * @property {string} [id]
 * @property {number} startTick
 * @property {number} endTick
 * @property {number} [roundNum]
 * @property {string} [playerSteamId]
 * @property {string} [playerName]
 * @property {number} [userId]
 * @property {string} [title]
 * @property {number} [durationSec]
 * @property {Array<{ tick?: number } | number>} [kills]
 * @property {number[]} [focusTicks]
 */

/**
 * @typedef {{ tick: number, cmd: string }} MirvScheduledCommand
 */

/**
 * @typedef {object} HlaeClipConfigResult
 * @property {string} cfgText
 * @property {string} cfgFileName
 * @property {string} presetName
 * @property {string} outputDir
 * @property {string} expectedOutputGlob
 * @property {string} ffmpegIniContent
 * @property {string} encoder
 * @property {string} quality
 * @property {SlowMoWindow[]} slowMoWindows
 * @property {MirvScheduledCommand[]} schedule
 * @property {string} commandsXml
 * @property {{ minTick: number, gototickTarget: number | null, seekTick: number, specTick: number, startTick: number, endTick: number, quitTick: number }} ticks
 * @property {string[]} launchArgs
 * @property {string} commandPreview
 * @property {string[]} safetyNotes
 */

/**
 * Quote a single argument using Windows `CommandLineToArgvW` rules for readable/accurate command previews.
 * @param {string} value
 * @returns {string}
 */
function quoteWinArg(value) {
  const str = String(value);
  if (str.length === 0) return '""';
  if (!/[\s"]/.test(str)) return str;
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      out += '\\'.repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  out += '\\'.repeat(backslashes * 2) + '"';
  return out;
}

/**
 * Format an executable + argv array as a copy-pasteable Windows command line string.
 * @param {string} executable
 * @param {string[]} args
 * @returns {string}
 */
function formatCommandPreview(executable, args) {
  return [quoteWinArg(executable), ...args.map(quoteWinArg)].join(' ');
}

/**
 * Reject control characters or quotes that could inject console commands or corrupt paths.
 * @param {string} value
 * @param {string} label
 * @returns {string}
 */
function assertSafePathString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (/[\0\r\n"]/.test(value)) {
    throw new Error(`${label} contains unsafe control or quote characters`);
  }
  return value.trim();
}

/**
 * Strictly validate a `.cfg` basename (rejects any path separators or `..` traversal).
 * @param {string} rawCfg
 * @returns {string}
 */
function assertSafeCfgFileName(rawCfg) {
  const clean = assertSafePathString(rawCfg, 'cfgFileName');
  if (clean !== path.basename(clean) || /[\\/]/.test(clean) || !MAX_SAFE_CFG_NAME.test(clean)) {
    throw new Error(`Unsafe cfgFileName "${clean}": expected simple alphanumeric .cfg basename`);
  }
  return clean;
}

/**
 * Clamp a finite number into `[min, max]`, returning `fallback` when non-finite.
 * @param {number | undefined} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampNumber(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * Convert a numeric value to a safe positive even integer for video dimensions.
 * @param {number | undefined} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizeDimension(value, fallback) {
  const n = Math.round(clampNumber(value, 320, 7680, fallback));
  return n % 2 === 0 ? n : n - 1;
}

/**
 * Validate a SteamID64 string (digits only) and convert to CS2 AccountID (`steamid64 - 76561197960265728`).
 * @param {string | number | bigint | null | undefined} rawSteamId
 * @returns {{ steamId64: string, accountId: string } | null}
 */
function parseSteamId64(rawSteamId) {
  if (rawSteamId === null || rawSteamId === undefined) return null;
  const cleaned = String(rawSteamId).trim();
  if (!/^\d{5,20}$/.test(cleaned)) return null;
  try {
    const id = BigInt(cleaned);
    if (id <= STEAMID64_BASE) return null;
    return {
      steamId64: id.toString(),
      accountId: (id - STEAMID64_BASE).toString(),
    };
  } catch {
    return null;
  }
}

/**
 * Normalize a safe unique identifier token for temp `.cfg` names and HLAE FFmpeg presets.
 * @param {string | undefined} raw
 * @param {string} fallbackPrefix
 * @returns {string}
 */
function sanitizeToken(raw, fallbackPrefix) {
  const base = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  if (base) return base;
  return `${fallbackPrefix}_${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * Convert a path to forward slashes without trailing slash (used by HLAE `mirv_streams` and `mirv_cmd load`).
 * @param {string} rawPath
 * @returns {string}
 */
function toForwardSlashes(rawPath) {
  return path.resolve(rawPath).replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * Convert a path to native Windows backslashes (CS2 `playdemo` rejects forward slashes on some builds).
 * @param {string} rawPath
 * @returns {string}
 */
function toNativePlaydemoPath(rawPath) {
  return process.platform === 'win32' ? path.win32.resolve(rawPath) : path.resolve(rawPath);
}

/**
 * Return true if `cmdLine` contains a standalone `-insecure` launch token (not negated or overridden).
 * @param {string} cmdLine
 * @returns {boolean}
 */
function hasInsecureFlag(cmdLine) {
  if (typeof cmdLine !== 'string') return false;
  if (FORBIDDEN_SECURITY_FLAGS.test(cmdLine)) return false;
  return /(?:^|\s)-insecure(?=\s|$)/i.test(cmdLine);
}

/**
 * Escape XML text content for `mirv_cmd` XML files.
 * @param {string} value
 * @returns {string}
 */
function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const QUALITY_CRF_MAP = Object.freeze({
  standard: 19,
  high: 16,
  ultra: 13,
});

/**
 * Normalize a quality preset name (`'standard' | 'high' | 'ultra'`), defaulting to `'high'`.
 * @param {string | undefined} quality
 * @returns {'standard' | 'high' | 'ultra'}
 */
function normalizeQuality(quality) {
  const key = String(quality ?? 'high').trim().toLowerCase();
  if (key === 'standard' || key === 'ultra') return key;
  return 'high';
}

/**
 * Resolve effective CRF/QP from a quality preset (`'standard'`: 19, `'high'`: 16, `'ultra'`: 13).
 * Explicit finite numeric `explicitCrf` always takes precedence (clamped to `0..51`).
 *
 * @param {string} [quality='high']
 * @param {number | null | undefined} [explicitCrf]
 * @returns {number}
 */
export function resolveQualityCrf(quality = 'high', explicitCrf = undefined) {
  if (typeof explicitCrf === 'number' && Number.isFinite(explicitCrf)) {
    return Math.round(clampNumber(explicitCrf, 0, 51, 16));
  }
  const preset = normalizeQuality(quality);
  return QUALITY_CRF_MAP[preset];
}

/**
 * Normalize optional `slowMo` configuration.
 * - `false` / `null` / `undefined` -> `null` (disabled)
 * - `true` -> `{ factor: 0.45, preSec: 0.45, postSec: 0.65, lastKillOnly: true }`
 * - object -> clamped `{ factor: [0.2..0.9], preSec: [0.1..2.0], postSec: [0.1..2.5], lastKillOnly: Boolean }`
 *
 * @param {boolean | Partial<SlowMoConfig> | null | undefined} slowMo
 * @returns {SlowMoConfig | null}
 */
function normalizeSlowMo(slowMo) {
  if (slowMo === false || slowMo === null || slowMo === undefined) return null;
  if (slowMo === true) {
    return { factor: 0.45, preSec: 0.45, postSec: 0.65, lastKillOnly: true };
  }
  if (typeof slowMo !== 'object') return null;
  return {
    factor: Number(clampNumber(slowMo.factor, 0.2, 0.9, 0.45).toFixed(2)),
    preSec: Number(clampNumber(slowMo.preSec, 0.1, 2.0, 0.45).toFixed(2)),
    postSec: Number(clampNumber(slowMo.postSec, 0.1, 2.5, 0.65).toFixed(2)),
    lastKillOnly: Boolean(slowMo.lastKillOnly),
  };
}

/**
 * Compute merged, clamped kill slow-motion windows strictly inside `(startTick, endTick - 1)`.
 * @param {HlaeClipInput} clip
 * @param {number} startTick
 * @param {number} endTick
 * @param {number} tickrate
 * @param {SlowMoConfig | null} slowMoConfig
 * @returns {SlowMoWindow[]}
 */
function computeSlowMoWindows(clip, startTick, endTick, tickrate, slowMoConfig) {
  if (!slowMoConfig) return [];
  const rawTargets = Array.isArray(clip?.kills) && clip.kills.length > 0
    ? clip.kills.map((k) => (typeof k === 'number' ? k : k?.tick))
    : Array.isArray(clip?.focusTicks) && clip.focusTicks.length > 0
      ? clip.focusTicks
      : [];

  const validTargets = [...new Set(
    rawTargets
      .filter((t) => typeof t === 'number' && Number.isFinite(t))
      .map((t) => Math.round(t))
      .filter((t) => t > startTick && t < endTick),
  )].sort((a, b) => a - b);

  if (validTargets.length === 0) return [];

  const selectedTargets = slowMoConfig.lastKillOnly
    ? [validTargets[validTargets.length - 1]]
    : validTargets;

  const minBound = Math.max(MIN_CS2_TICK, startTick + 1);
  const maxBound = endTick - 1;
  if (maxBound <= minBound) return [];

  const preTicks = Math.max(1, Math.round(slowMoConfig.preSec * tickrate));
  const postTicks = Math.max(1, Math.round(slowMoConfig.postSec * tickrate));

  /** @type {Array<{ startTick: number, endTick: number }>} */
  const rawWindows = [];
  for (const target of selectedTargets) {
    const wStart = Math.max(minBound, target - preTicks);
    const wEnd = Math.min(maxBound, target + postTicks);
    if (wEnd > wStart) {
      rawWindows.push({ startTick: wStart, endTick: wEnd });
    }
  }
  if (rawWindows.length === 0) return [];

  rawWindows.sort((a, b) => a.startTick - b.startTick || a.endTick - b.endTick);
  /** @type {SlowMoWindow[]} */
  const merged = [{
    startTick: rawWindows[0].startTick,
    endTick: rawWindows[0].endTick,
    factor: slowMoConfig.factor,
  }];
  for (let i = 1; i < rawWindows.length; i += 1) {
    const cur = rawWindows[i];
    const prev = merged[merged.length - 1];
    if (cur.startTick <= prev.endTick) {
      prev.endTick = Math.max(prev.endTick, cur.endTick);
    } else {
      merged.push({ startTick: cur.startTick, endTick: cur.endTick, factor: slowMoConfig.factor });
    }
  }
  return merged;
}

/**
 * Build clean Valve KeyValues content for an isolated sandbox `<USRLOCALCSGO>/cfg/cs2_video.txt`.
 * Explicitly disables FSR/upscaling and enforces native viewport scale & high texture filtering.
 *
 * @param {{ width?: number, height?: number, quality?: string }} [opts]
 * @returns {string}
 */
export function buildSandboxVideoConfig({ width = 1280, height = 720, quality = 'high' } = {}) {
  const safeWidth = normalizeDimension(width, 1280);
  const safeHeight = normalizeDimension(height, 720);
  const preset = normalizeQuality(quality);
  const msaaSamples = preset === 'standard' ? '2' : '4';
  const texFilter = preset === 'standard' ? '3' : '5';
  const shaderQuality = preset === 'standard' ? '0' : '1';

  return [
    '"video.cfg"',
    '{',
    '\t"Version"\t\t"16"',
    `\t"setting.defaultres"\t\t"${safeWidth}"`,
    `\t"setting.defaultresheight"\t\t"${safeHeight}"`,
    '\t"setting.mat_viewportscale"\t\t"1.000000"',
    '\t"setting.fullscreen"\t\t"0"',
    '\t"setting.nowindowborder"\t\t"0"',
    '\t"setting.r_csgo_fsr_upscaling"\t\t"0"',
    '\t"setting.videocfg_fsr_detail_level"\t\t"0"',
    `\t"setting.msaa_samples"\t\t"${msaaSamples}"`,
    `\t"setting.r_texturefilteringquality"\t\t"${texFilter}"`,
    `\t"setting.shaderquality"\t\t"${shaderQuality}"`,
    '}',
    '',
  ].join('\n');
}

/**
 * Safely verify that a sandbox `USRLOCALCSGO` directory is isolated (never inside Steam/real CS2 cfg).
 * @param {string} resolvedSandboxCfgDir
 * @returns {boolean}
 */
function isIsolatedSandboxDir(resolvedSandboxCfgDir) {
  const resolved = path.resolve(resolvedSandboxCfgDir);
  if (resolved === path.parse(resolved).root) return false;
  const norm = resolved.replace(/\\/g, '/').toLowerCase();
  if (/(?:^|\/)userdata(?:\/|$)/.test(norm)) return false;
  if (/(?:^|\/)steamapps\/common\/counter-strike/.test(norm)) return false;
  if (/(?:^|\/)game\/csgo(?:\/|$)/.test(norm)) return false;
  return true;
}

/**
 * Seed `<resolvedSandboxCfgDir>/cfg/cs2_video.txt` strictly inside the isolated sandbox directory.
 * Never throws so a filesystem hiccup never blocks live recording.
 *
 * @param {string} resolvedSandboxCfgDir
 * @param {{ width?: number, height?: number, quality?: string }} opts
 * @returns {{ seeded: boolean, path: string | null, reason?: string }}
 */
function seedSandboxVideoConfig(resolvedSandboxCfgDir, opts) {
  try {
    if (!isIsolatedSandboxDir(resolvedSandboxCfgDir)) {
      return {
        seeded: false,
        path: null,
        reason: `Refusing to seed cs2_video.txt outside an isolated sandbox dir: ${resolvedSandboxCfgDir}`,
      };
    }
    const base = path.resolve(resolvedSandboxCfgDir);
    const cfgDir = path.join(base, 'cfg');
    const targetPath = path.join(cfgDir, 'cs2_video.txt');
    const rel = path.relative(base, targetPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { seeded: false, path: null, reason: 'Target cs2_video.txt escaped sandbox directory' };
    }
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(targetPath, buildSandboxVideoConfig(opts), 'utf8');
    return { seeded: true, path: targetPath };
  } catch (err) {
    return {
      seeded: false,
      path: null,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Build Source 2 `mirv_streams` FFmpeg video encoder argument string.
 * @param {string} encoder
 * @param {{ fps: number, crf?: number, quality?: string }} opts
 * @returns {{ encoderName: string, args: string, qp: number }}
 */
export function buildFfmpegEncoderArgs(encoder, { fps, crf = undefined, quality = 'high' }) {
  const gop = Math.max(1, Math.round(fps * 2));
  const qp = resolveQualityCrf(quality, crf);
  const name = String(encoder || 'libx264').trim().toLowerCase();

  if (name === 'h264_nvenc') {
    return {
      encoderName: 'h264_nvenc',
      qp,
      args: `-c:v h264_nvenc -pix_fmt yuv420p -rc vbr -cq ${qp} -b:v 0 -preset p5 -tune hq -multipass fullres -spatial-aq 1 -temporal-aq 1 -bf 2 -g ${gop} -profile:v high`,
    };
  }
  if (name === 'h264_qsv') {
    return {
      encoderName: 'h264_qsv',
      qp,
      args: `-c:v h264_qsv -pix_fmt yuv420p -global_quality ${qp} -preset slow -g ${gop}`,
    };
  }
  if (name === 'h264_amf') {
    return {
      encoderName: 'h264_amf',
      qp,
      args: `-c:v h264_amf -pix_fmt yuv420p -rc cqp -qp_i ${qp} -qp_p ${qp} -quality quality -g ${gop}`,
    };
  }
  return {
    encoderName: 'libx264',
    qp,
    args: `-c:v libx264 -pix_fmt yuv420p -crf ${qp} -preset medium -tune film -profile:v high -g ${gop}`,
  };
}

/**
 * Format HLAE's `<hlaeDir>\ffmpeg\ffmpeg.ini` contents pointing at a specific `ffmpeg.exe`.
 * @param {string} ffmpegPath
 * @returns {string}
 */
function buildFfmpegIni(ffmpegPath) {
  const clean = assertSafePathString(ffmpegPath, 'ffmpegPath');
  return `[Ffmpeg]\r\nPath=${path.resolve(clean)}\r\n`;
}

/**
 * Reject unsafe control characters or unescaped inner quotes in `mirv_cmd addAtTick` payloads.
 * @param {string} command
 * @returns {string}
 */
function assertCleanMirvCommand(command) {
  if (/[\0\r\n"]/.test(command)) {
    throw new Error(`Unsafe characters in mirv_cmd payload: ${command}`);
  }
  return command;
}

/**
 * Serialize a tick-ordered array of commands into HLAE `mirv_cmd load` XML format.
 * Commands are sorted ascending so HLAE's interval tree visits them strictly in order.
 *
 * @param {MirvScheduledCommand[]} schedule
 * @returns {string}
 */
export function buildMirvCmdXml(schedule) {
  if (!Array.isArray(schedule)) {
    throw new Error('schedule must be an array of { tick, cmd } objects');
  }
  const sorted = [...schedule]
    .map((entry) => {
      if (!entry || !Number.isFinite(entry.tick) || typeof entry.cmd !== 'string') {
        throw new Error('Every schedule item must have finite numeric tick and string cmd');
      }
      if (/[\0\r\n]/.test(entry.cmd)) {
        throw new Error(`Schedule command contains control characters: ${entry.cmd}`);
      }
      return { tick: entry.tick, cmd: entry.cmd };
    })
    .sort((a, b) => a.tick - b.tick);

  const lines = ['<commandSystem>', '<commands>'];
  for (const item of sorted) {
    lines.push(`<c tick="${item.tick.toFixed(3)}">${xmlEscape(item.cmd)}</c>`);
  }
  lines.push('</commands>', '</commandSystem>', '');
  return lines.join('\n');
}

/**
 * Parse a `[qcs] seq i of n <what>` milestone echoed over netcon.
 * @param {string} line
 * @returns {{ index: number, total: number, what: string } | null}
 */
export function parseQcsMarker(line) {
  if (typeof line !== 'string') return null;
  const idx = line.indexOf(MARK_PREFIX);
  if (idx < 0) return null;
  const rest = line.slice(idx + MARK_PREFIX.length).trim();
  const match = rest.match(/^seq\s+(\d+)\s+of\s+(\d+)\s+(\S+)/);
  if (!match) return null;
  return {
    index: Number(match[1]),
    total: Number(match[2]),
    what: match[3],
  };
}

/**
 * Parse a `[qcs] progress <0..1>` marker echoed over netcon.
 * @param {string} line
 * @returns {number | null}
 */
function parseQcsProgress(line) {
  if (typeof line !== 'string') return null;
  const idx = line.indexOf(MARK_PREFIX);
  if (idx < 0) return null;
  const rest = line.slice(idx + MARK_PREFIX.length).trim();
  if (!rest.startsWith('progress ')) return null;
  const val = Number(rest.slice('progress '.length).trim());
  return Number.isFinite(val) && val >= 0 && val <= 1 ? val : null;
}

/**
 * Wall-clock audio settle gate matching `cs-demodesk/src/render/seek.rs`.
 * Demo ticks stop while paused, so the 3-second post-seek audio reset wait uses wall time.
 */
export class RecordingGate {
  /**
   * @param {number} [settleMs=3000]
   */
  constructor(settleMs = DEFAULT_SETTLE_MS) {
    this.settleMs = Math.max(0, Number.isFinite(settleMs) ? settleMs : DEFAULT_SETTLE_MS);
    /** @type {{ deadlineMs: number, index: number, total: number } | null} */
    this.pending = null;
    this.lastSettledClip = 0;
  }

  /**
   * Observe a parsed milestone marker. Returns `true` only when a new clip enters its wall-clock wait.
   * Rejects unsafe `seek`/`start`/`end` markers arriving before the settle wait finishes.
   * @param {number} index
   * @param {number} total
   * @param {string} what
   * @param {number} [nowMs=Date.now()]
   * @returns {boolean}
   */
  observe(index, total, what, nowMs = Date.now()) {
    if (this.pending && (what === 'end' || what === 'seek' || what === 'start')) {
      throw new Error(
        `clip ${index}/${total}: demo advanced past the recording boundary (${what}) while waiting for audio settle`,
      );
    }
    if (what !== 'settle' || index <= this.lastSettledClip) {
      return false;
    }
    this.lastSettledClip = index;
    this.pending = { deadlineMs: nowMs + this.settleMs, index, total };
    return true;
  }

  /**
   * Return the resume+record command once the wall-clock settle window elapses, otherwise `null`.
   * @param {number} [nowMs=Date.now()]
   * @returns {string | null}
   */
  takeRecordingDue(nowMs = Date.now()) {
    if (!this.pending || nowMs < this.pending.deadlineMs) return null;
    const { index, total } = this.pending;
    this.pending = null;
    return `alias q_wait_${index} ""; demo_resume; mirv_streams record start; echo ${MARK_PREFIX} seq ${index} of ${total} start`;
  }
}

/**
 * Zero-dependency line-oriented TCP client for CS2's `-netconport` remote console.
 */
export class NetconClient {
  /**
   * @param {net.Socket} socket
   */
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    /** @type {string[]} */
    this.queue = [];
    this.closed = false;
    /** @type {Array<() => void>} */
    this.waiters = [];

    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      let nlIdx;
      while ((nlIdx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, nlIdx).replace(/\r$/, '');
        this.buffer = this.buffer.slice(nlIdx + 1);
        this.queue.push(line);
      }
      this._notify();
    });
    socket.on('close', () => {
      this.closed = true;
      this._notify();
    });
    socket.on('error', () => {
      this.closed = true;
      this._notify();
    });
  }

  _notify() {
    if (this.waiters.length === 0) return;
    const toWake = this.waiters.splice(0, this.waiters.length);
    for (const wake of toWake) wake();
  }

  /**
   * Connect to `127.0.0.1:<port>` with a short socket timeout.
   * @param {number} port
   * @param {number} [timeoutMs=2000]
   * @returns {Promise<NetconClient>}
   */
  static connect(port, timeoutMs = 2_000) {
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error(`Netcon connect timed out on port ${port}`));
      }, timeoutMs);

      socket.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      });

      socket.connect(port, '127.0.0.1', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new NetconClient(socket));
      });
    });
  }

  /**
   * Send a single console command line terminated with `\n`.
   * @param {string} cmd
   * @returns {Promise<void>}
   */
  send(cmd) {
    return new Promise((resolve, reject) => {
      if (this.closed || this.socket.destroyed) {
        reject(new Error('CS2 netcon connection is closed'));
        return;
      }
      if (/[\0\r\n]/.test(cmd)) {
        reject(new Error('Netcon command must not contain CR/LF/NUL characters'));
        return;
      }
      this.socket.write(`${cmd}\n`, 'utf8', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  /**
   * Drain all complete lines currently buffered from netcon.
   * @returns {string[]}
   */
  drain() {
    if (this.queue.length === 0) return [];
    return this.queue.splice(0, this.queue.length);
  }

  /**
   * Wait until at least one line arrives, the socket closes, or `timeoutMs` expires.
   * @param {number} timeoutMs
   * @returns {Promise<void>}
   */
  _waitForData(timeoutMs) {
    if (this.queue.length > 0 || this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.waiters.push(finish);
    });
  }

  /**
   * Send `echo <token>` and wait for it to echo back, proving the engine console is responsive.
   * Non-matching lines are preserved in `this.queue` so callers can inspect errors (e.g. `Unknown command`).
   * @param {string} token
   * @param {number} [timeoutMs=5000]
   * @returns {Promise<boolean>}
   */
  async ping(token, timeoutMs = 5_000) {
    await this.send(`echo ${token}`);
    const deadline = Date.now() + timeoutMs;
    /** @type {string[]} */
    const preserved = [];
    while (Date.now() < deadline) {
      while (this.queue.length > 0) {
        const line = /** @type {string} */ (this.queue.shift());
        if (line.includes(token)) {
          // Put earlier non-matching lines back in FIFO order so callers can inspect them.
          this.queue.unshift(...preserved);
          return true;
        }
        preserved.push(line);
      }
      if (this.closed) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await this._waitForData(Math.min(200, remaining));
    }
    this.queue.unshift(...preserved);
    return false;
  }

  close(graceful = false) {
    this.closed = true;
    if (graceful && !this.socket.destroyed) {
      this.socket.end();
    } else {
      this.socket.destroy();
    }
    this._notify();
  }
}

/**
 * Build mandatory VAC-safe HLAE launch arguments for CS2 (`AfxHookSource2.dll`).
 *
 * Always hard-codes `-insecure` in `-cmdLine` and throws if `extraCmdArgs` attempts
 * to strip, negate, or override `-insecure`.
 *
 * Supports two modes:
 *  - **Netcon XML mode** (`netconPort` provided): adds `-netconport <port> -afxFixNetCon -condebug`
 *    and omits `+exec` / `+playdemo` so the netcon client loads `mirv_cmd` XML and triggers
 *    `playdemo "<native-backslash-path>"` after CS2 finishes booting.
 *  - **Standalone cfg mode** (`netconPort` omitted): optionally appends `+exec <cfgFileName>`
 *    and `+playdemo "<native-backslash-path>"` for manual launch previews.
 *
 * @param {{
 *   hlaePath: string,
 *   hookDllPath: string,
 *   cs2Path: string,
 *   cfgFileName?: string,
 *   demoPath?: string,
 *   width?: number,
 *   height?: number,
 *   netconPort?: number | null,
 *   extraCmdArgs?: string[],
 * }} params
 * @returns {{ executable: string, args: string[], cmdLine: string, commandPreview: string, safetyCheck: { insecureFlagPresent: true } }}
 */
export function buildHlaeLaunchArgs({
  hlaePath,
  hookDllPath,
  cs2Path,
  cfgFileName,
  demoPath,
  width = 1280,
  height = 720,
  netconPort = null,
  extraCmdArgs = [],
}) {
  const safeHlaePath = assertSafePathString(hlaePath, 'hlaePath');
  const safeHookDllPath = assertSafePathString(hookDllPath, 'hookDllPath');
  const safeCs2Path = assertSafePathString(cs2Path, 'cs2Path');

  const safeWidth = normalizeDimension(width, 1280);
  const safeHeight = normalizeDimension(height, 720);

  if (!Array.isArray(extraCmdArgs)) {
    throw new Error('extraCmdArgs must be an array of strings');
  }

  /** @type {string[]} */
  const validatedExtra = [];
  for (const rawArg of extraCmdArgs) {
    if (typeof rawArg !== 'string') {
      throw new Error('Every entry in extraCmdArgs must be a string');
    }
    const arg = rawArg.trim();
    if (!arg) continue;
    if (/[\0\r\n]/.test(arg)) {
      throw new Error('extraCmdArgs must not contain control characters');
    }
    if (FORBIDDEN_SECURITY_FLAGS.test(arg)) {
      throw new Error(`Refusing unsafe CS2 launch flag "${arg}": -insecure is mandatory for HLAE VAC safety`);
    }
    validatedExtra.push(arg);
  }
  if (validatedExtra.length > 0 && FORBIDDEN_SECURITY_FLAGS.test(validatedExtra.join(' '))) {
    throw new Error('Refusing unsafe CS2 launch flags in extraCmdArgs: -insecure is mandatory for HLAE VAC safety');
  }

  const useNetcon = netconPort !== null && netconPort !== undefined;
  let validPort = null;
  if (useNetcon) {
    validPort = Math.round(Number(netconPort));
    if (!Number.isInteger(validPort) || validPort < 1024 || validPort > 65535) {
      throw new Error(`Invalid netconPort "${netconPort}": expected integer 1024..65535`);
    }
  }

  // Always place -insecure first; never allow disabling it.
  const cmdParts = [
    '-insecure',
    '-steam',
    '-novid',
    '-sw',
    '-w', String(safeWidth),
    '-h', String(safeHeight),
    '-console',
    '-usercon',
    '-afxDisableSteamStorage',
  ];

  if (useNetcon) {
    cmdParts.push('-netconport', String(validPort), '-afxFixNetCon', '-condebug');
  }

  cmdParts.push(
    '+engine_no_focus_sleep', '0',
    '+cl_demo_predict', '0',
    '+demo_ui_mode', '0',
    '+cl_show_observer_crosshair', '2',
    ...validatedExtra,
  );

  // In standalone cfg mode, attach +exec before +playdemo; in netcon mode both are driven over TCP.
  if (!useNetcon) {
    if (cfgFileName) {
      cmdParts.push('+exec', assertSafeCfgFileName(cfgFileName));
    }
    if (demoPath) {
      const safeDemo = assertSafePathString(demoPath, 'demoPath');
      cmdParts.push('+playdemo', `"${toNativePlaydemoPath(safeDemo)}"`);
    }
  }

  const cmdLine = cmdParts.join(' ');
  if (!hasInsecureFlag(cmdLine)) {
    throw new Error('VAC safety check failed: -insecure flag missing from CS2 -cmdLine');
  }

  const args = [
    '-customLoader',
    '-noGui',
    '-autoStart',
    '-noConfig',
    '-afxDisableSteamStorage',
    '-hookDllPath', safeHookDllPath,
    '-programPath', safeCs2Path,
    '-cmdLine', cmdLine,
  ];

  return {
    executable: safeHlaePath,
    args,
    cmdLine,
    commandPreview: formatCommandPreview(safeHlaePath, args),
    safetyCheck: { insecureFlagPresent: true },
  };
}

/**
 * Build the tick-ordered `mirv_cmd` schedule matching `cs-demodesk`'s Source 2 invariants:
 * - All ticks clamped `>= 96` (forward-only interval tree).
 * - `demo_gototick <setupTick - 1>` executes on an earlier tick than `setupTick` / `spec_player`.
 * - `spec_lock_to_accountid` / `spec_player` runs strictly after `spec_mode 1` settles.
 * - Wall-clock audio settle gate pauses at `startTick` via `q_wait_1` and emits `[qcs]` markers.
 * - Fractional ticks (`tick + slot * 0.001`) enforce deterministic same-tick execution order.
 *
 * @param {{
 *   clip: HlaeClipInput,
 *   outputDir: string,
 *   presetName: string,
 *   encoderArgs: string,
 *   fps: number,
 *   hideHud: boolean,
 *   showDeathNotices: boolean,
 *   volume: number,
 *   xRay: boolean,
 *   steamIds: { steamId64: string, accountId: string } | null,
 *   numericUserId: number | null,
 *   tickrate: number,
 *   seqIndex?: number,
 *   seqTotal?: number,
 *   previousEndTick?: number | null,
 *   quitWhenDone?: boolean,
 *   slowMo?: boolean | Partial<SlowMoConfig> | null,
 * }} params
 * @returns {{ schedule: MirvScheduledCommand[], slowMoWindows: SlowMoWindow[], ticks: { minTick: number, gototickTarget: number | null, seekTick: number, specTick: number, startTick: number, endTick: number, quitTick: number } }}
 */
export function buildHlaeClipSchedule({
  clip,
  outputDir,
  presetName,
  encoderArgs,
  fps,
  hideHud,
  showDeathNotices,
  volume,
  xRay,
  steamIds,
  numericUserId,
  tickrate,
  seqIndex = 1,
  seqTotal = 1,
  previousEndTick = null,
  quitWhenDone = true,
  slowMo = false,
}) {
  const rate = Math.max(16, Math.round(clampNumber(tickrate, 16, 128, DEFAULT_TICKRATE)));
  const prerollTicks = rate * 3;
  const jumpFrom = previousEndTick !== null ? Math.max(MIN_CS2_TICK, Math.round(previousEndTick) + Math.floor(rate / 4)) : MIN_CS2_TICK;

  let setupTick = Math.max(MIN_CS2_TICK + 4, Math.round(clip.startTick) - prerollTicks);
  if (previousEndTick !== null) {
    setupTick = Math.max(setupTick, Math.round(previousEndTick) + Math.floor(rate / 2));
  }
  const startTick = Math.max(setupTick + 2, Math.round(clip.startTick));
  const endTick = Math.max(startTick + 1, Math.round(clip.endTick));
  const gototickTarget = setupTick - 1 > jumpFrom + 1 ? setupTick - 1 : null;
  const specTick = Math.min(startTick - 1, setupTick + Math.max(1, Math.floor(rate / 4)));
  const quitTick = endTick + rate;

  const outDirFwd = toForwardSlashes(outputDir);
  /** @type {MirvScheduledCommand[]} */
  const schedule = [];
  const push = (tick, slotRef, cmd) => {
    schedule.push({
      tick: Number((Math.max(MIN_CS2_TICK, tick) + slotRef.value * 0.001).toFixed(3)),
      cmd,
    });
    slotRef.value += 1;
  };

  // 1. Seek marker + early jump (strictly before setup_tick)
  const jumpSlot = { value: 0 };
  push(jumpFrom, jumpSlot, `echo ${MARK_PREFIX} seq ${seqIndex} of ${seqTotal} seek`);
  if (gototickTarget !== null) {
    push(jumpFrom, jumpSlot, `demo_gototick ${gototickTarget}`);
  }

  // 2. Setup tick: audio reset, settle alias, baseline cvars, HUD, deathmsg, mirv_streams
  const setupSlot = { value: 0 };
  const setupCmds = [
    `echo ${MARK_PREFIX} seq ${seqIndex} of ${seqTotal} setup`,
    'sv_cheats 1',
    'snd_soundevent_clear_deferred',
    'snd_sos_stop_all_soundevents',
    'demo_timescale 1',
    `echo ${MARK_PREFIX} seq ${seqIndex} of ${seqTotal} preroll`,
    `alias q_wait_${seqIndex} "demo_pause; echo ${MARK_PREFIX} seq ${seqIndex} of ${seqTotal} settle"`,
    'demo_ui_mode 0',
    'snd_mute_losefocus 0',
    'engine_no_focus_sleep 0',
    'fullscreen_min_on_focus_loss 0',
    'tv_nochat 1',
    'cl_chatfilters 0',
    'tv_listen_voice_indices 0',
    'tv_listen_voice_indices_h 0',
    `volume ${volume}`,
    'cl_demo_predict 0',
    'cl_hud_telemetry_frametime_show 0',
    'cl_hud_telemetry_net_misdelivery_show 0',
    'cl_hud_telemetry_ping_show 0',
    'cl_hud_telemetry_serverrecvmargin_graph_show 0',
    'cl_trueview_show_status 0',
    'r_show_build_info 0',
    'mp_display_kill_assists 1',
    'cl_show_observer_crosshair 2',
    `spec_show_xray ${xRay ? 1 : 0}`,
    `cl_drawhud ${!hideHud || showDeathNotices ? 1 : 0}`,
    `cl_draw_only_deathnotices ${hideHud ? 1 : 0}`,
    `cl_drawhud_force_radar ${hideHud ? -1 : 1}`,
    `cl_drawhud_force_deathnotices ${showDeathNotices ? 1 : -1}`,
    'cl_drawhud_force_teamid_overhead -1',
    'mirv_deathmsg lifetime 5',
    'mirv_deathmsg filter clear',
  ];

  if (showDeathNotices && steamIds) {
    setupCmds.push(
      `mirv_deathmsg filter add attackerMatch=!x${steamIds.steamId64} victimMatch=!x${steamIds.steamId64} assisterMatch=!x${steamIds.steamId64} block=1 lastRule=1`,
      `mirv_deathmsg filter add attackerMatch=x${steamIds.steamId64} attackerIsLocal=1 block=0`,
    );
  } else if (!showDeathNotices) {
    setupCmds.push('mirv_deathmsg filter add block=1 lastRule=1');
  }

  setupCmds.push(
    'mirv_deathmsg clear',
    // Keep literal {QUOTE} and \\ before video.mp4 — HLAE unescapes both at runtime.
    'mirv_streams record screen enabled 1',
    'mirv_streams record startMovieWav 1',
    `mirv_streams record name "${outDirFwd}"`,
    `mirv_streams settings add ffmpeg ${presetName} "${encoderArgs} {QUOTE}${outDirFwd}\\\\video.mp4{QUOTE}"`,
    `mirv_streams record screen settings ${presetName}`,
    `mirv_streams record fps ${fps}`,
    'spec_mode 1',
  );

  for (const cmd of setupCmds) {
    push(setupTick, setupSlot, cmd);
  }

  // 3. Player camera selection on a strictly later tick after spec_mode 1 settles.
  // Use `spec_player <user_id + 1>` because CS2 removed `spec_lock_to_accountid` in current builds.
  const specSlot = { value: 0 };
  const safePlayerName = typeof clip?.playerName === 'string'
    ? clip.playerName.replace(/[\0\r\n";]+/g, '').trim()
    : '';
  if (numericUserId !== null) {
    push(specTick, specSlot, `spec_player ${numericUserId + 1}`);
  } else if (safePlayerName && /^[A-Za-z0-9._-]+$/.test(safePlayerName)) {
    push(specTick, specSlot, `spec_player ${safePlayerName}`);
  } else if (steamIds) {
    push(specTick, specSlot, `spec_lock_to_accountid ${steamIds.accountId}`);
  }

  // 4. Start gate: pauses playback and lets netcon wait 3s wall-clock before resuming & recording
  const startSlot = { value: 0 };
  push(startTick, startSlot, `q_wait_${seqIndex}`);

  // 5. Optional kill slow-motion windows strictly inside (startTick, endTick - 1)
  const slowMoConfig = normalizeSlowMo(slowMo);
  const slowMoWindows = computeSlowMoWindows(clip, startTick, endTick, rate, slowMoConfig);
  for (const win of slowMoWindows) {
    push(win.startTick, { value: 0 }, `demo_timescale ${win.factor}`);
    push(win.endTick, { value: 0 }, 'demo_timescale 1');
  }

  // 6. Real-time progress echo markers (up to 25 evenly spaced steps)
  const spanTicks = Math.max(1, endTick - startTick);
  const progressSteps = 20;
  for (let step = 1; step < progressSteps; step += 1) {
    const tick = startTick + Math.floor((spanTicks * step) / progressSteps);
    const frac = (step / progressSteps).toFixed(4);
    schedule.push({
      tick: Number((tick + 0.5 + step * 0.001).toFixed(3)),
      cmd: `echo ${MARK_PREFIX} progress ${frac}`,
    });
  }

  // 7. Stop recording + completion marker (+ quit 1s later)
  const endSlot = { value: 0 };
  push(endTick, endSlot, 'mirv_streams record end');
  push(endTick, endSlot, `echo ${MARK_PREFIX} seq ${seqIndex} of ${seqTotal} end`);

  if (quitWhenDone) {
    const quitSlot = { value: 0 };
    push(quitTick, quitSlot, `echo ${MARK_PREFIX} done`);
    push(quitTick, quitSlot, 'quit');
  }

  schedule.sort((a, b) => a.tick - b.tick);

  return {
    schedule,
    slowMoWindows,
    ticks: {
      minTick: MIN_CS2_TICK,
      gototickTarget,
      seekTick: setupTick,
      specTick,
      startTick,
      endTick,
      quitTick,
    },
  };
}

/**
 * Generate a complete Source 2 HLAE configuration (both standalone `.cfg` text AND
 * netcon `mirv_cmd` XML schedule with wall-clock audio settle gate).
 *
 * @param {{
 *   demoPath: string,
 *   clip: HlaeClipInput,
 *   playerSteamId?: string,
 *   outputDir: string,
 *   ffmpegPath: string,
 *   encoder?: string,
 *   width?: number,
 *   height?: number,
 *   fps?: number,
 *   hideHud?: boolean,
 *   showDeathNotices?: boolean,
 *   volume?: number,
 *   xRay?: boolean,
 *   presetName?: string,
 *   cfgFileName?: string,
 *   tickrate?: number,
 *   userId?: number,
 *   crf?: number,
 *   quality?: 'standard' | 'high' | 'ultra',
 *   slowMo?: boolean | Partial<SlowMoConfig> | null,
 *   netconPort?: number | null,
 *   hlaePath?: string,
 *   hookDllPath?: string,
 *   cs2Path?: string,
 *   extraCmdArgs?: string[],
 * }} params
 * @returns {HlaeClipConfigResult}
 */
export function buildHlaeClipConfig({
  demoPath,
  clip,
  playerSteamId,
  outputDir,
  ffmpegPath,
  encoder = 'libx264',
  width = 1280,
  height = 720,
  fps = 60,
  hideHud = true,
  showDeathNotices = true,
  volume = 0.65,
  xRay = false,
  presetName,
  cfgFileName,
  tickrate = DEFAULT_TICKRATE,
  userId,
  crf = undefined,
  quality = 'high',
  slowMo = false,
  netconPort = DEFAULT_NETCON_PORT,
  hlaePath,
  hookDllPath,
  cs2Path,
  extraCmdArgs = [],
}) {
  const safeDemoPath = assertSafePathString(demoPath, 'demoPath');
  const safeOutputDir = assertSafePathString(outputDir, 'outputDir');
  const safeFfmpegPath = assertSafePathString(ffmpegPath, 'ffmpegPath');

  if (!clip || typeof clip !== 'object') {
    throw new Error('clip object with startTick and endTick is required');
  }
  if (!Number.isFinite(clip.startTick) || !Number.isFinite(clip.endTick)) {
    throw new Error('clip.startTick and clip.endTick must be finite numbers');
  }
  if (clip.endTick <= clip.startTick) {
    throw new Error(`clip.endTick (${clip.endTick}) must be greater than clip.startTick (${clip.startTick})`);
  }

  const safeWidth = normalizeDimension(width, 1280);
  const safeHeight = normalizeDimension(height, 720);
  const safeFps = Math.round(clampNumber(fps, 15, 240, 60));
  const safeRate = clampNumber(tickrate, 16, 128, DEFAULT_TICKRATE);
  const safeVolume = Number(clampNumber(volume, 0, 1, 0.65).toFixed(2));
  const safeQuality = normalizeQuality(quality);
  const safeCrf = resolveQualityCrf(safeQuality, crf);

  const clipToken = sanitizeToken(clip.id, 'clip');
  const safeCfgFileName = assertSafeCfgFileName(cfgFileName || `_q_cs_clip_${clipToken}.cfg`);
  const safePresetName = sanitizeToken(
    presetName || `q_hlae_${clipToken}_${crypto.randomBytes(2).toString('hex')}`,
    'q_hlae',
  );

  const outDirResolved = path.resolve(safeOutputDir);
  const outDirFwd = toForwardSlashes(outDirResolved);
  const { encoderName, args: encArgs } = buildFfmpegEncoderArgs(encoder, { fps: safeFps, crf: safeCrf, quality: safeQuality });
  const ffmpegIniContent = buildFfmpegIni(safeFfmpegPath);

  const steamIds = parseSteamId64(playerSteamId ?? clip.playerSteamId);
  const numericUserId = Number.isInteger(userId ?? clip.userId) && (userId ?? clip.userId) >= 0
    ? Number(userId ?? clip.userId)
    : null;

  const { schedule, ticks, slowMoWindows } = buildHlaeClipSchedule({
    clip,
    outputDir: outDirResolved,
    presetName: safePresetName,
    encoderArgs: encArgs,
    fps: safeFps,
    hideHud,
    showDeathNotices,
    volume: safeVolume,
    xRay,
    steamIds,
    numericUserId,
    tickrate: safeRate,
    slowMo,
  });
  const commandsXml = buildMirvCmdXml(schedule);

  // Also emit a clean standalone `.cfg` representation for human inspection or manual exec.
  const lines = [
    '// Auto-generated by Q CS2 Demo Agent (hlae-renderer.js)',
    '// VAC SAFETY: Launch ONLY via HLAE with -insecure flag.',
    `// FFmpeg binary (configured via <hlaeDir>\\ffmpeg\\ffmpeg.ini): ${path.resolve(safeFfmpegPath)}`,
    `// Output directory: ${outDirFwd}`,
    `// Clip: ${String(clip.title || clipToken).replace(/[\r\n]+/g, ' ')} (ticks ${ticks.startTick} -> ${ticks.endTick} @ ${safeFps}fps, ${encoderName})`,
    '// Note: Automated rendering loads `commands.xml` via TCP netcon (-netconport) with a 3s audio settle gate.',
    '',
    'sv_cheats 1',
    'snd_mute_losefocus 0',
    'engine_no_focus_sleep 0',
    'fullscreen_min_on_focus_loss 0',
    'tv_nochat 1',
    'cl_chatfilters 0',
    'tv_listen_voice_indices 0',
    'tv_listen_voice_indices_h 0',
    `volume ${safeVolume}`,
    'demo_ui_mode 0',
    'demo_timescale 1',
    'cl_demo_predict 0',
    'cl_hud_telemetry_frametime_show 0',
    'cl_hud_telemetry_net_misdelivery_show 0',
    'cl_hud_telemetry_ping_show 0',
    'cl_hud_telemetry_serverrecvmargin_graph_show 0',
    'cl_trueview_show_status 0',
    'r_show_build_info 0',
    'mp_display_kill_assists 1',
    'cl_show_observer_crosshair 2',
    `spec_show_xray ${xRay ? 1 : 0}`,
    `cl_drawhud ${!hideHud || showDeathNotices ? 1 : 0}`,
    `cl_draw_only_deathnotices ${hideHud ? 1 : 0}`,
    `cl_drawhud_force_radar ${hideHud ? -1 : 1}`,
    `cl_drawhud_force_deathnotices ${showDeathNotices ? 1 : -1}`,
    'cl_drawhud_force_teamid_overhead -1',
    '',
    '// Deathnotice highlight filter',
    'mirv_deathmsg lifetime 5',
    'mirv_deathmsg clear',
    'mirv_deathmsg filter clear',
  ];

  if (showDeathNotices && steamIds) {
    lines.push(
      `mirv_deathmsg filter add attackerMatch=!x${steamIds.steamId64} victimMatch=!x${steamIds.steamId64} assisterMatch=!x${steamIds.steamId64} block=1 lastRule=1`,
      `mirv_deathmsg filter add attackerMatch=x${steamIds.steamId64} attackerIsLocal=1 block=0`,
    );
  } else if (!showDeathNotices) {
    lines.push('mirv_deathmsg filter add block=1 lastRule=1');
  }

  lines.push(
    '',
    '// Source 2 mirv_streams FFmpeg pipe (keep literal {QUOTE} and \\\\ for HLAE unescaping!)',
    'mirv_streams record screen enabled 1',
    'mirv_streams record startMovieWav 1',
    `mirv_streams record name "${outDirFwd}"`,
    `mirv_streams settings add ffmpeg ${safePresetName} "${encArgs} {QUOTE}${outDirFwd}\\\\video.mp4{QUOTE}"`,
    `mirv_streams record screen settings ${safePresetName}`,
    `mirv_streams record fps ${safeFps}`,
    '// Note: CS2 uses `mirv_streams record fps` rather than Source 1 `host_framerate` to keep audio in sync.',
    '',
    '// Forward-only mirv_cmd playback & capture schedule (all ticks >= 96)',
    'mirv_cmd clear',
  );

  if (ticks.gototickTarget !== null) {
    lines.push(`mirv_cmd addAtTick ${MIN_CS2_TICK} "${assertCleanMirvCommand(`demo_gototick ${ticks.gototickTarget}`)}"`);
  }
  lines.push(
    `mirv_cmd addAtTick ${ticks.seekTick} "${assertCleanMirvCommand('snd_soundevent_clear_deferred; snd_sos_stop_all_soundevents; spec_mode 1')}"`,
  );
  const safePlayerName = typeof clip?.playerName === 'string'
    ? clip.playerName.replace(/[\0\r\n";]+/g, '').trim()
    : '';
  if (numericUserId !== null) {
    lines.push(
      `mirv_cmd addAtTick ${ticks.specTick} "${assertCleanMirvCommand(`spec_player ${numericUserId + 1}`)}"`,
    );
  } else if (safePlayerName && /^[A-Za-z0-9._-]+$/.test(safePlayerName)) {
    lines.push(
      `mirv_cmd addAtTick ${ticks.specTick} "${assertCleanMirvCommand(`spec_player ${safePlayerName}`)}"`,
    );
  } else if (steamIds) {
    lines.push(
      `mirv_cmd addAtTick ${ticks.specTick} "${assertCleanMirvCommand(`spec_lock_to_accountid ${steamIds.accountId}`)}"`,
    );
  }
  lines.push(
    `mirv_cmd addAtTick ${ticks.startTick} "${assertCleanMirvCommand('mirv_streams record start')}"`,
  );
  for (const win of slowMoWindows) {
    lines.push(
      `mirv_cmd addAtTick ${win.startTick} "${assertCleanMirvCommand(`demo_timescale ${win.factor}`)}"`,
      `mirv_cmd addAtTick ${win.endTick} "${assertCleanMirvCommand('demo_timescale 1')}"`,
    );
  }
  lines.push(
    `mirv_cmd addAtTick ${ticks.endTick} "${assertCleanMirvCommand('mirv_streams record end')}"`,
    `mirv_cmd addAtTick ${ticks.quitTick} "${assertCleanMirvCommand('quit')}"`,
    '',
  );

  const cfgText = lines.join('\n');

  const launchPreview = buildHlaeLaunchArgs({
    hlaePath: hlaePath || '<HLAE.exe>',
    hookDllPath: hookDllPath || '<AfxHookSource2.dll>',
    cs2Path: cs2Path || '<cs2.exe>',
    cfgFileName: netconPort ? undefined : safeCfgFileName,
    demoPath: safeDemoPath,
    width: safeWidth,
    height: safeHeight,
    netconPort,
    extraCmdArgs,
  });

  const safetyNotes = [
    'VAC SAFETY: `-insecure` is hard-coded in `-cmdLine` and cannot be disabled; CS2 cannot join VAC-secured servers.',
    'Sandboxed profile: spawns HLAE/CS2 with `USRLOCALCSGO` pointing at an isolated temp directory so real CS2 configs/keybinds are never touched.',
    'No `gameinfo.gi` patch and no server plugin required; drives HLAE `mirv_cmd load "<commands.xml>"` and native-backslash `playdemo` over TCP netcon (`-netconport` + `-afxFixNetCon`).',
    'Audio settle gate pauses playback at `startTick` for 3s wall-clock time before sending `demo_resume; mirv_streams record start`, eliminating post-seek audio pops/drift.',
    'Audio capture writes `take*/audio.wav` via `mirv_streams record startMovieWav 1` and muxes with AAC `twoloop` (`-b:a 192k -ar 48000 -ac 2`).',
    'Slow-motion audio note: in-game audio pitch shifts naturally during `demo_timescale < 1` slow-motion windows.',
    'Close any active CS2 session before live HLAE rendering; if CS2 crashes with `Error - AfxHookSource` or a `*.mdmp` dump, update HLAE for the current CS2 build.',
  ];

  return {
    cfgText,
    cfgFileName: safeCfgFileName,
    presetName: safePresetName,
    outputDir: outDirResolved,
    expectedOutputGlob: `${outDirFwd}/**/video.mp4`,
    ffmpegIniContent,
    encoder: encoderName,
    quality: safeQuality,
    slowMoWindows,
    schedule,
    commandsXml,
    ticks,
    launchArgs: launchPreview.args,
    commandPreview: launchPreview.commandPreview,
    safetyNotes,
  };
}

/**
 * List currently running `cs2.exe` PIDs on Windows without modifying processes.
 * Returns `null` if `tasklist.exe` fails transiently so callers never mistake a probe error for CS2 exiting.
 * @returns {Set<number> | null}
 */
function getRunningCs2Pids() {
  const pids = new Set();
  if (process.platform !== 'win32') return pids;
  try {
    const out = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq cs2.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
      windowsHide: true,
    });
    for (const line of out.split(/\r?\n/)) {
      const match = line.trim().match(/^"cs2\.exe","(\d+)"/i);
      if (match) pids.add(Number(match[1]));
    }
    return pids;
  } catch {
    return null;
  }
}

/**
 * Safely check whether `steam.exe` is currently running on Windows (non-destructive).
 * @returns {boolean}
 */
export function isSteamRunning() {
  if (process.platform !== 'win32') return true;
  try {
    const out = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq steam.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
      windowsHide: true,
    });
    return out
      .split(/\r?\n/)
      .some((line) => line.trim().toLowerCase().startsWith('"steam.exe",'));
  } catch {
    return false;
  }
}

/**
 * Check if HLAE surfaced an `Error - AfxHookSource` dialog window on Windows.
 * @returns {boolean}
 */
function hasAfxHookErrorWindow() {
  if (process.platform !== 'win32') return false;
  try {
    const out = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq cs2.exe', '/NH', '/V'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
      windowsHide: true,
    });
    return /Error\s*-\s*AfxHookSource/i.test(out);
  } catch {
    return false;
  }
}

/**
 * Terminate a process tree cleanly without blocking the event loop.
 * Uses async `taskkill.exe /PID <pid> /T /F` on Windows with safe fallback if `taskkill.exe` is unavailable.
 * @param {number | null | undefined} pid
 */
function killProcessTree(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try {
          process.kill(pid);
        } catch {
          // Process may have already exited.
        }
      });
      killer.unref();
    } catch {
      try {
        process.kill(pid);
      } catch {
        // Process may have already exited.
      }
    }
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Process may have already exited.
  }
}

/**
 * Wait for `ms` milliseconds, rejecting early if `signal` aborts.
 * @param {number} ms
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<void>}
 */
function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('HLAE render aborted'));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(signal?.reason instanceof Error ? signal.reason : new Error('HLAE render aborted'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Recursively collect files inside `dirPath`.
 * @param {string} dirPath
 * @param {string[]} [acc]
 * @returns {string[]}
 */
function walkFiles(dirPath, acc = []) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, acc);
    } else if (entry.isFile()) {
      acc.push(full);
    }
  }
  return acc;
}

/**
 * Locate `video.mp4` (or newest `.mp4`) and the newest `take*` folder's `audio.wav` emitted by `mirv_streams`.
 * @param {string} recordDir
 * @returns {{ videoPath: string | null, audioPath: string | null }}
 */
function findRecordedArtifacts(recordDir) {
  const directVideo = path.join(recordDir, 'video.mp4');
  let videoPath = fs.existsSync(directVideo) ? directVideo : null;

  /** @type {string[]} */
  let takeDirs = [];
  try {
    takeDirs = fs.readdirSync(recordDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^take/i.test(entry.name))
      .map((entry) => path.join(recordDir, entry.name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    // Fallback walk below.
  }

  let audioPath = null;
  if (takeDirs.length > 0) {
    const lastTakeWav = path.join(takeDirs[takeDirs.length - 1], 'audio.wav');
    if (fs.existsSync(lastTakeWav)) audioPath = lastTakeWav;
  }

  if (!videoPath || !audioPath) {
    const files = walkFiles(recordDir);
    if (!videoPath) {
      const mp4s = files.filter((f) => /\.mp4$/i.test(f)).sort((a, b) => a.localeCompare(b));
      if (mp4s.length > 0) videoPath = mp4s[mp4s.length - 1];
    }
    if (!audioPath) {
      const wavs = files.filter((f) => /audio\.wav$/i.test(f) || /\.wav$/i.test(f)).sort((a, b) => a.localeCompare(b));
      if (wavs.length > 0) audioPath = wavs[wavs.length - 1];
    }
  }

  return { videoPath, audioPath };
}

/**
 * Check for newly written Valve breakpad crash dumps (`*.mdmp`) next to `cs2.exe`.
 * @param {string} cs2ExePath
 * @param {number} sinceMs
 * @returns {string | null}
 */
function findRecentCrashDump(cs2ExePath, sinceMs) {
  const binDir = path.dirname(cs2ExePath);
  try {
    const entries = fs.readdirSync(binDir);
    for (const name of entries) {
      if (!/\.mdmp$/i.test(name)) continue;
      const full = path.join(binDir, name);
      const stat = fs.statSync(full);
      if (stat.mtimeMs >= sinceMs - 1_000) return full;
    }
  } catch {
    // Non-fatal diagnostic check.
  }
  return null;
}

/**
 * Summarize relevant tail lines from `<cs2Dir>/game/csgo/console.log` when a render fails.
 * @param {string | null | undefined} cs2Dir
 * @returns {string}
 */
function summarizeConsoleLog(cs2Dir) {
  if (!cs2Dir) return '';
  const logPath = path.join(cs2Dir, 'game', 'csgo', 'console.log');
  if (!fs.existsSync(logPath)) return '';
  try {
    const text = fs.readFileSync(logPath, 'utf8');
    const matches = text
      .split(/\r?\n/)
      .filter((line) => /demo|playdemo|error|failed|unable|mirv|netcon|\[qcs\]/i.test(line))
      .slice(-8)
      .map((line) => line.trim());
    return matches.length > 0 ? ` console.log tail: ${matches.join(' | ')}` : '';
  } catch {
    return '';
  }
}

/**
 * Detect fatal CS2 startup errors in `<cs2Dir>/game/csgo/console.log` that keep `cs2.exe` alive
 * behind a modal dialog (e.g. `FATAL ERROR: Failed to connect with local Steam Client process!`).
 * @param {string | null | undefined} cs2Dir
 * @returns {string | null}
 */
function findFatalConsoleError(cs2Dir) {
  if (!cs2Dir) return null;
  const logPath = path.join(cs2Dir, 'game', 'csgo', 'console.log');
  if (!fs.existsSync(logPath)) return null;
  try {
    const text = fs.readFileSync(logPath, 'utf8');
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 200); i -= 1) {
      const line = lines[i].trim();
      if (/FATAL ERROR|Failed to connect with local Steam Client|Error\s*-\s*AfxHookSource/i.test(line)) {
        return line;
      }
    }
  } catch {
    // File may still be flushing.
  }
  return null;
}

/**
 * Run FFmpeg cleanly with abort support to mux recorded video + WAV into faststart MP4.
 * @param {{ ffmpegPath: string, args: string[], signal?: AbortSignal, timeoutMs?: number }} params
 * @returns {Promise<void>}
 */
function runFfmpeg({ ffmpegPath, args, signal, timeoutMs = 120_000 }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('FFmpeg mux aborted'));
      return;
    }

    const child = spawn(ffmpegPath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });

    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 16_384) stderr += chunk.toString('utf8');
    });

    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };

    const timer = setTimeout(() => {
      killProcessTree(child.pid);
      finish(new Error(`FFmpeg mux timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      killProcessTree(child.pid);
      finish(signal?.reason instanceof Error ? signal.reason : new Error('FFmpeg mux aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code === 0) finish();
      else finish(new Error(`FFmpeg mux failed (exit ${code}): ${stderr.trim().slice(-500)}`));
    });
  });
}

/**
 * Return true if `pid` appears to be alive on the local host.
 * @param {number} pid
 * @returns {boolean}
 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err)?.code === 'EPERM';
  }
}

/**
 * Temporarily write `<hlaeDir>\ffmpeg\ffmpeg.ini` guarded by an exclusive lockfile so
 * concurrent CLI/server runs cannot clobber or delete each other's `ffmpeg.ini`.
 * Returns a restore callback that restores previous contents and releases the lock in `finally`.
 *
 * @param {string} hlaeDir
 * @param {string} iniContent
 * @returns {() => void}
 */
function installTempFfmpegIni(hlaeDir, iniContent) {
  const ffmpegDir = path.join(hlaeDir, 'ffmpeg');
  const iniPath = path.join(ffmpegDir, 'ffmpeg.ini');
  const lockPath = path.join(ffmpegDir, '.q-hlae-ffmpeg.lock');
  const lockToken = crypto.randomBytes(8).toString('hex');
  let existed = false;
  let previous = null;
  let createdDir = false;
  let lockAcquired = false;

  if (!fs.existsSync(ffmpegDir)) {
    fs.mkdirSync(ffmpegDir, { recursive: true });
    createdDir = true;
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const payload = JSON.stringify({ pid: process.pid, token: lockToken, createdAt: Date.now() });
      fs.writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
      lockAcquired = true;
      break;
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'EEXIST') {
        throw new Error(`Failed to acquire HLAE ffmpeg.ini lock at ${lockPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
      // Inspect existing lock: refuse if owner PID is live, break once if stale.
      let holder = null;
      try {
        holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch {
        // Corrupt or partially written lock; treat as stale only on first retry if aged > 5s.
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs < 5_000) {
            throw new Error(`Another HLAE render is currently acquiring ${lockPath}; refusing concurrent ffmpeg.ini write.`);
          }
        } catch (statErr) {
          if (statErr instanceof Error && /Another HLAE render/.test(statErr.message)) throw statErr;
        }
      }
      if (holder && typeof holder.pid === 'number' && isPidAlive(holder.pid)) {
        throw new Error(`Another HLAE render (PID ${holder.pid}) is already using ${iniPath}; refusing concurrent HLAE launch.`);
      }
      if (attempt === 0) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Concurrent unlock; retry.
        }
        continue;
      }
      throw new Error(`Could not acquire HLAE ffmpeg.ini lock at ${lockPath}; retry after active render finishes.`);
    }
  }

  try {
    if (fs.existsSync(iniPath)) {
      existed = true;
      previous = fs.readFileSync(iniPath);
    }
    const tmpIni = `${iniPath}.tmp-${lockToken}`;
    fs.writeFileSync(tmpIni, iniContent, 'utf8');
    fs.renameSync(tmpIni, iniPath);
  } catch (err) {
    if (lockAcquired) {
      try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    }
    throw new Error(`Failed to configure HLAE ffmpeg.ini at ${iniPath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  return () => {
    try {
      if (existed && previous !== null) {
        const tmpRestore = `${iniPath}.restore-${lockToken}`;
        fs.writeFileSync(tmpRestore, previous);
        fs.renameSync(tmpRestore, iniPath);
      } else if (fs.existsSync(iniPath)) {
        fs.unlinkSync(iniPath);
      }
    } catch {
      // Best-effort restore.
    } finally {
      if (lockAcquired) {
        try {
          const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          if (current?.token === lockToken) fs.unlinkSync(lockPath);
        } catch {
          // Best-effort lock release.
        }
      }
      try {
        if (createdDir && fs.existsSync(ffmpegDir) && fs.readdirSync(ffmpegDir).length === 0) {
          fs.rmdirSync(ffmpegDir);
        }
      } catch {
        // Best-effort dir cleanup.
      }
    }
  };
}

/**
 * Drive a launched CS2+HLAE recording session over TCP netcon:
 *  1. Connect & ping (`q_hello`)
 *  2. Send `mirv_cmd clear` + `mirv_cmd load "<forward-slash-xml>"` + verify HLAE responded (no `Unknown command`)
 *  3. Send `demo_ui_mode 0` + `playdemo "<native-backslash-demo-path>"` (retry once if stalled)
 *  4. Follow `[qcs]` markers, enforce the wall-clock audio settle gate, report progress, and exit when done.
 *
 * Exported so unit tests can exercise the full protocol against an in-process fake TCP server.
 *
 * @param {{
 *   port: number,
 *   xmlPath: string,
 *   demoPath: string,
 *   clipId?: string,
 *   isTargetRunning: () => boolean,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   connectTimeoutMs?: number,
 *   demoStartTimeoutMs?: number,
 *   settleMs?: number,
 *   pollIntervalMs?: number,
 *   checkFatalError?: () => string | null,
 *   getFailureContext?: () => string,
 *   onProgress?: (info: { stage: string, clipId: string, percent: number, message: string }) => void,
 *   onLog?: (line: string) => void,
 * }} params
 * @returns {Promise<{ done: boolean, completedClips: number[], playdemoAttempts: number }>}
 */
export async function runNetconSession({
  port,
  xmlPath,
  demoPath,
  clipId = 'clip',
  isTargetRunning,
  signal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  connectTimeoutMs = DEFAULT_NETCON_CONNECT_TIMEOUT_MS,
  demoStartTimeoutMs = DEFAULT_DEMO_START_TIMEOUT_MS,
  settleMs = DEFAULT_SETTLE_MS,
  pollIntervalMs = POLL_INTERVAL_MS,
  checkFatalError,
  getFailureContext,
  onProgress,
  onLog,
}) {
  const connectDeadline = Date.now() + connectTimeoutMs;
  /** @type {NetconClient | null} */
  let con = null;

  try {
    // 1. Connect to CS2 netcon
    while (true) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('HLAE render aborted');
      }
      const fatal = checkFatalError?.();
      if (fatal) {
        throw new Error(`CS2 fatal error before netcon came up: ${fatal}${getFailureContext?.() || ''}`);
      }
      if (!isTargetRunning()) {
        throw new Error(`cs2.exe exited before netcon console came up${getFailureContext?.() || ''}`);
      }
      if (Date.now() > connectDeadline) {
        throw new Error(`CS2 netcon did not come up within ${Math.round(connectTimeoutMs / 1000)}s (-netconport ${port} / -afxFixNetCon)${getFailureContext?.() || ''}`);
      }
      try {
        const candidate = await NetconClient.connect(port, 2_000);
        const alive = await candidate.ping('q_hello', 5_000);
        if (alive) {
          con = candidate;
          break;
        }
        candidate.close();
      } catch {
        // Console not listening yet.
      }
      await sleepWithAbort(Math.min(1_000, Math.max(50, pollIntervalMs)), signal);
    }

    onLog?.('netcon connected');

    // 2. Load mirv_cmd XML schedule and verify AfxHookSource2 is active
    const xmlFwd = toForwardSlashes(xmlPath);
    await con.send('mirv_cmd clear');
    await con.send(`mirv_cmd load "${xmlFwd}"`);
    const loadedAck = await con.ping('q_loaded', 5_000);
    if (!loadedAck) {
      onLog?.('warning: console did not acknowledge mirv_cmd load');
    }
    const loadNoise = con.drain();
    const missingMirv = loadNoise.find((line) => /unknown command/i.test(line) && /mirv_cmd/i.test(line));
    if (missingMirv) {
      throw new Error(`HLAE is not active in cs2.exe (${missingMirv})`);
    }

    // 3. Start demo playback using native backslash path (forward slashes can fail on CS2 playdemo)
    const nativeDemo = toNativePlaydemoPath(demoPath);
    const sendPlaydemo = () => con.send(`playdemo "${nativeDemo}"`);
    await con.send('demo_ui_mode 0');
    await sendPlaydemo();
    let playdemoAttempts = 1;
    onProgress?.({ stage: 'loading_demo', clipId, percent: 12, message: 'Loaded mirv_cmd XML; starting demo playback' });

    // 4. Marker loop with wall-clock audio settle gate
    const gate = new RecordingGate(settleMs);
    const timeoutAt = Date.now() + timeoutMs;
    const demoDeadline = Date.now() + demoStartTimeoutMs;
    let seenMarker = false;
    let done = false;
    /** @type {number[]} */
    const completedClips = [];

    const handleLine = (line) => {
      const progressFrac = parseQcsProgress(line);
      if (progressFrac !== null) {
        seenMarker = true;
        const pct = Math.min(86, Math.round(25 + progressFrac * 61));
        onProgress?.({ stage: 'recording', clipId, percent: pct, message: `Recording clip ${clipId} (${Math.round(progressFrac * 100)}%)` });
        return;
      }
      const marker = parseQcsMarker(line);
      if (marker) {
        const enteredSettle = gate.observe(marker.index, marker.total, marker.what, Date.now());
        seenMarker = true;
        if (marker.what === 'seek') {
          onProgress?.({ stage: 'seeking', clipId, percent: 15, message: `Seeking clip ${marker.index}/${marker.total}` });
        } else if (marker.what === 'setup' || marker.what === 'preroll') {
          onProgress?.({ stage: 'preroll', clipId, percent: 18, message: `Preparing clip ${marker.index}/${marker.total} (audio reset)` });
        } else if (marker.what === 'settle' && enteredSettle) {
          onProgress?.({ stage: 'settling', clipId, percent: 22, message: `Audio settle wait (${(settleMs / 1000).toFixed(1)}s)` });
        } else if (marker.what === 'start') {
          onProgress?.({ stage: 'recording', clipId, percent: 25, message: `Recording clip ${marker.index}/${marker.total}` });
        } else if (marker.what === 'end') {
          completedClips.push(marker.index - 1);
          onProgress?.({ stage: 'finalizing_capture', clipId, percent: 87, message: `Finished recording clip ${marker.index}/${marker.total}` });
        }
        return;
      }
      if (line.includes(MARK_PREFIX) && /\bdone\b/.test(line)) {
        done = true;
        seenMarker = true;
        onLog?.('all clips recorded, waiting for CS2 to quit');
      } else if (line.includes('single_player_pause')) {
        // Benign Source 1 leftover triggered whenever an unfocused CS2 window pauses.
      } else if (/unknown command/i.test(line) || (/mirv_streams/i.test(line) && /error/i.test(line))) {
        onLog?.(`console: ${line.trim()}`);
      }
    };

    while (isTargetRunning()) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('HLAE render aborted');
      }
      const fatal = checkFatalError?.();
      if (fatal) {
        throw new Error(`CS2 fatal error during recording: ${fatal}${getFailureContext?.() || ''}`);
      }
      for (const line of con.drain()) {
        handleLine(line);
      }
      const resumeCmd = gate.takeRecordingDue(Date.now());
      if (resumeCmd) {
        await con.send(resumeCmd);
      }
      if (!seenMarker && Date.now() > demoDeadline) {
        if (playdemoAttempts >= 2) {
          throw new Error('Demo did not reach the first clip marker after 2 playdemo attempts');
        }
        playdemoAttempts += 1;
        onLog?.('no marker yet — retrying playdemo');
        await sendPlaydemo();
      }
      if (Date.now() > timeoutAt) {
        throw new Error(`HLAE recording timed out after ${timeoutMs}ms (clip ${clipId})`);
      }
      await sleepWithAbort(pollIntervalMs, signal);
    }

    for (const line of con.drain()) {
      handleLine(line);
    }

    return { done, completedClips, playdemoAttempts };
  } catch (err) {
    if (signal?.aborted && con && !con.closed) {
      await con.send('quit').catch(() => {});
      con.close(true);
      con = null;
    }
    throw err;
  } finally {
    con?.close();
  }
}

/**
 * Render a single CS2 highlight clip through HLAE (`AfxHookSource2.dll`) + FFmpeg.
 *
 * When `dryRun: true`, validates environment and returns the exact generated `.cfg`,
 * `commandsXml`, launch command, argv, sandbox dir, and VAC safety check without writing files or launching CS2.
 *
 * @param {{
 *   env: import('./deps-manager.js').CsDemoEnv,
 *   demoPath: string,
 *   clip: HlaeClipInput,
 *   outputPath: string,
 *   width?: number,
 *   height?: number,
 *   fps?: number,
 *   hideHud?: boolean,
 *   showDeathNotices?: boolean,
 *   volume?: number,
 *   xRay?: boolean,
 *   encoder?: string,
 *   crf?: number,
 *   quality?: 'standard' | 'high' | 'ultra',
 *   slowMo?: boolean | Partial<SlowMoConfig> | null,
 *   seedVideoConfig?: boolean,
 *   tickrate?: number,
 *   netconPort?: number,
 *   extraCmdArgs?: string[],
 *   sandboxCfgDir?: string,
 *   onProgress?: (info: { stage: string, clipId: string, percent: number, message: string }) => void,
 *   signal?: AbortSignal,
 *   dryRun?: boolean,
 *   timeoutMs?: number,
 *   keepTemp?: boolean,
 *   requireSteam?: boolean,
 * }} params
 */
export async function renderHlaeClip({
  env,
  demoPath,
  clip,
  outputPath,
  width = 1280,
  height = 720,
  fps = 60,
  hideHud = true,
  showDeathNotices = true,
  volume = 0.65,
  xRay = false,
  encoder,
  crf = undefined,
  quality = 'high',
  slowMo = false,
  seedVideoConfig = true,
  tickrate = DEFAULT_TICKRATE,
  netconPort = DEFAULT_NETCON_PORT,
  extraCmdArgs = [],
  sandboxCfgDir,
  onProgress,
  signal,
  dryRun = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  keepTemp = false,
  requireSteam = true,
}) {
  if (!env?.cs2?.available || !env.cs2.path) {
    throw new Error('CS2 is not available (env.cs2.available is false). Install CS2 or set CS2_PATH.');
  }
  if (!env?.hlae?.available || !env.hlae.path || !env.hlae.hookDllPath) {
    throw new Error('HLAE (HLAE.exe + AfxHookSource2.dll) is not available (env.hlae.available is false).');
  }
  if (!env?.ffmpeg?.available || !env.ffmpeg.path) {
    throw new Error('FFmpeg is not available (env.ffmpeg.available is false).');
  }

  const safeDemoPath = assertSafePathString(demoPath, 'demoPath');
  if (!fs.existsSync(safeDemoPath) || !fs.statSync(safeDemoPath).isFile()) {
    throw new Error(`Demo file not found: ${safeDemoPath}`);
  }
  const resolvedOutputPath = path.resolve(assertSafePathString(outputPath, 'outputPath'));
  const clipId = sanitizeToken(clip?.id, 'clip');
  const uniqueSuffix = crypto.randomBytes(4).toString('hex');
  const recordDir = path.join(path.dirname(resolvedOutputPath), `.hlae-tmp-${clipId}-${uniqueSuffix}`);
  const xmlPath = path.join(recordDir, 'commands.xml');
  const cfgFileName = `_q_cs_clip_${clipId}_${uniqueSuffix}.cfg`;
  const resolvedSandboxCfgDir = path.resolve(
    sandboxCfgDir || path.join(os.tmpdir(), 'q-cs-demo-usrlocalcsgo'),
  );
  const resolvedEncoder = encoder || pickBestEncoder(env);

  const cs2AlreadyRunning = isCs2Running();
  const steamRunning = isSteamRunning();
  if (!dryRun && cs2AlreadyRunning) {
    throw new Error(
      'CS2 (cs2.exe) is currently running. Refusing to launch HLAE so an active match is never interrupted — close CS2 first and retry.',
    );
  }
  if (!dryRun && requireSteam && process.platform === 'win32' && !steamRunning) {
    throw new Error('Steam 客户端未运行，请先启动并登录 Steam 后再使用 CS2 + HLAE 3D 录制。');
  }

  const cfg = buildHlaeClipConfig({
    demoPath: safeDemoPath,
    clip,
    playerSteamId: clip.playerSteamId,
    outputDir: recordDir,
    ffmpegPath: env.ffmpeg.path,
    encoder: resolvedEncoder,
    width,
    height,
    fps,
    hideHud,
    showDeathNotices,
    volume,
    xRay,
    cfgFileName,
    tickrate,
    userId: clip.userId,
    crf,
    quality,
    slowMo,
    netconPort,
    hlaePath: env.hlae.path,
    hookDllPath: env.hlae.hookDllPath,
    cs2Path: env.cs2.path,
    extraCmdArgs,
  });

  const sandboxVideoConfig = buildSandboxVideoConfig({ width, height, quality: cfg.quality });

  const launch = buildHlaeLaunchArgs({
    hlaePath: env.hlae.path,
    hookDllPath: env.hlae.hookDllPath,
    cs2Path: env.cs2.path,
    demoPath: safeDemoPath,
    width,
    height,
    netconPort,
    extraCmdArgs,
  });

  const estDurationSec = Number(
    (
      Number.isFinite(clip.durationSec) && clip.durationSec > 0
        ? clip.durationSec
        : (cfg.ticks.endTick - cfg.ticks.startTick) / clampNumber(tickrate, 16, 128, DEFAULT_TICKRATE)
    ).toFixed(2),
  );

  if (dryRun) {
    return {
      dryRun: true,
      engine: 'hlae',
      mode: 'netcon-xml',
      netconPort,
      sandboxCfgDir: resolvedSandboxCfgDir,
      sandboxVideoConfig,
      clipId,
      cfgText: cfg.cfgText,
      cfgFileName: cfg.cfgFileName,
      commandsXml: cfg.commandsXml,
      xmlPath,
      outputPath: resolvedOutputPath,
      expectedOutputGlob: cfg.expectedOutputGlob,
      launchCommand: launch.commandPreview,
      executable: launch.executable,
      args: launch.args,
      cmdLine: launch.cmdLine,
      encoder: cfg.encoder,
      quality: cfg.quality,
      slowMoWindows: cfg.slowMoWindows,
      ticks: cfg.ticks,
      durationSec: estDurationSec,
      safetyCheck: {
        insecureFlagPresent: launch.safetyCheck.insecureFlagPresent,
        cs2AlreadyRunning,
        steamRunning,
        sandboxedUserCfg: true,
        gameinfoPatched: false,
      },
      safetyNotes: cfg.safetyNotes,
    };
  }

  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('HLAE render aborted before launch');
  }

  fs.mkdirSync(path.dirname(resolvedOutputPath), { recursive: true });
  fs.mkdirSync(recordDir, { recursive: true });
  fs.mkdirSync(resolvedSandboxCfgDir, { recursive: true });
  if (seedVideoConfig !== false) {
    seedSandboxVideoConfig(resolvedSandboxCfgDir, { width, height, quality: cfg.quality });
  }
  fs.writeFileSync(xmlPath, cfg.commandsXml, 'utf8');

  // Remove stale console.log so failure diagnostics reflect this launch only.
  const cs2Dir = env.cs2.dir || path.resolve(path.dirname(env.cs2.path), '..', '..', '..');
  const consoleLogPath = path.join(cs2Dir, 'game', 'csgo', 'console.log');
  try {
    if (fs.existsSync(consoleLogPath)) fs.unlinkSync(consoleLogPath);
  } catch {
    // Non-fatal.
  }

  const hlaeDir = env.hlae.dir || path.dirname(env.hlae.path);
  const restoreFfmpegIni = installTempFfmpegIni(hlaeDir, cfg.ffmpegIniContent);

  const pidsBefore = getRunningCs2Pids() ?? new Set();
  const startedAtMs = Date.now();
  /** @type {number | null} */
  let spawnedCs2Pid = null;
  /** @type {number | null} */
  let hlaePid = null;
  let hlaeExited = false;
  let hlaeExitCode = null;
  let hlaeStderr = '';

  const killLaunchedProcesses = () => {
    killProcessTree(hlaePid);
    if (spawnedCs2Pid) {
      killProcessTree(spawnedCs2Pid);
    } else {
      for (const pid of getRunningCs2Pids() ?? []) {
        if (!pidsBefore.has(pid)) killProcessTree(pid);
      }
    }
  };

  try {
    onProgress?.({
      stage: 'launching',
      clipId,
      percent: 5,
      message: `Launching CS2 (-insecure, netcon:${netconPort}) via HLAE for clip ${clipId}`,
    });

    const child = spawn(launch.executable, launch.args, {
      cwd: hlaeDir,
      env: {
        ...process.env,
        USRLOCALCSGO: resolvedSandboxCfgDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
    });
    hlaePid = child.pid ?? null;

    child.stderr?.on('data', (chunk) => {
      if (hlaeStderr.length < 8_192) hlaeStderr += chunk.toString('utf8');
    });
    child.stdout?.on('data', () => {});

    let spawnError = null;
    child.once('error', (err) => {
      spawnError = err;
    });
    child.once('close', (code) => {
      hlaeExited = true;
      hlaeExitCode = code;
    });

    let lastAfxWindowCheckMs = 0;
    const checkFatalError = (forceWindowCheck = false) => {
      const consoleFatal = findFatalConsoleError(cs2Dir);
      if (consoleFatal) return consoleFatal;
      const now = Date.now();
      if (forceWindowCheck || now - lastAfxWindowCheckMs >= 3_000) {
        lastAfxWindowCheckMs = now;
        if (hasAfxHookErrorWindow()) {
          return 'Error - AfxHookSource window detected (check HLAE/CS2 version match)';
        }
      }
      return null;
    };

    // Wait for injected cs2.exe process to appear (HLAE exits quickly right after injection).
    const launchDeadline = Date.now() + 60_000;
    while (!spawnedCs2Pid) {
      if (spawnError) throw spawnError;
      if (signal?.aborted) {
        killLaunchedProcesses();
        throw signal.reason instanceof Error ? signal.reason : new Error('HLAE render aborted');
      }
      const earlyFatal = checkFatalError();
      if (earlyFatal) {
        killLaunchedProcesses();
        throw new Error(`CS2 fatal error during launch: ${earlyFatal}${summarizeConsoleLog(cs2Dir)}`);
      }
      const currentPids = getRunningCs2Pids();
      const newPids = currentPids ? [...currentPids].filter((pid) => !pidsBefore.has(pid)) : [];
      if (newPids.length > 0) {
        spawnedCs2Pid = newPids[0];
        break;
      }
      if (Date.now() > launchDeadline) {
        killLaunchedProcesses();
        throw new Error(`cs2.exe did not start within 60s via HLAE (exit=${hlaeExitCode}). ${hlaeStderr.trim()}`);
      }
      if (hlaeExited && Date.now() - startedAtMs > 12_000) {
        const dump = findRecentCrashDump(env.cs2.path, startedAtMs);
        const dumpHint = dump ? ` Crash dump detected: ${dump}.` : '';
        throw new Error(`HLAE exited (code ${hlaeExitCode}) before cs2.exe appeared.${dumpHint} ${hlaeStderr.trim()}`);
      }
      await sleepWithAbort(250, signal);
    }

    // Brief grace check for HLAE hook error modal or immediate FATAL ERROR.
    await sleepWithAbort(2_000, signal);
    const startupFatal = checkFatalError(true);
    if (startupFatal) {
      killLaunchedProcesses();
      throw new Error(`HLAE/CS2 startup failed: ${startupFatal}${summarizeConsoleLog(cs2Dir)}`);
    }

    const isOurCs2Alive = () => {
      if (spawnedCs2Pid && isPidAlive(spawnedCs2Pid)) return true;
      const pids = getRunningCs2Pids();
      if (pids === null) return true;
      if (spawnedCs2Pid && pids.has(spawnedCs2Pid)) return true;
      return [...pids].some((pid) => !pidsBefore.has(pid));
    };

    const netconResult = await runNetconSession({
      port: netconPort,
      xmlPath,
      demoPath: safeDemoPath,
      clipId,
      isTargetRunning: isOurCs2Alive,
      checkFatalError,
      getFailureContext: () => summarizeConsoleLog(cs2Dir),
      signal,
      timeoutMs: clampNumber(timeoutMs, 10_000, 3_600_000, DEFAULT_TIMEOUT_MS),
      settleMs: DEFAULT_SETTLE_MS,
      onProgress,
      onLog: (msg) => {
        if (/warning|error|console:/i.test(msg)) {
          onProgress?.({ stage: 'recording', clipId, percent: 50, message: msg });
        }
      },
    });

    const dump = findRecentCrashDump(env.cs2.path, startedAtMs);
    if (!netconResult.done) {
      const dumpHint = dump ? ` Crash dump detected: ${dump} (HLAE may be out of date).` : '';
      throw new Error(
        `CS2 exited before completing clip ${clipId}.${dumpHint}${summarizeConsoleLog(cs2Dir)}`,
      );
    }

    const { videoPath, audioPath } = findRecordedArtifacts(recordDir);
    if (!videoPath) {
      const dumpHint = dump ? ` Crash dump detected: ${dump}.` : '';
      throw new Error(
        `HLAE/CS2 finished cleanly but no recorded MP4 was found in ${recordDir}.${dumpHint}${summarizeConsoleLog(cs2Dir)}`,
      );
    }

    onProgress?.({
      stage: 'muxing',
      clipId,
      percent: 90,
      message: audioPath ? 'Muxing HLAE video + WAV audio (AAC twoloop)' : 'Finalizing faststart MP4',
    });

    if (audioPath && fs.existsSync(audioPath) && fs.statSync(audioPath).size > 0) {
      await runFfmpeg({
        ffmpegPath: env.ffmpeg.path,
        signal,
        args: [
          '-hide_banner',
          '-loglevel', 'error',
          '-y',
          '-i', videoPath,
          '-i', audioPath,
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-c:a', 'aac',
          '-aac_coder', 'twoloop',
          '-b:a', '192k',
          '-ar', '48000',
          '-ac', '2',
          '-shortest',
          '-movflags', '+faststart',
          resolvedOutputPath,
        ],
      });
    } else {
      await runFfmpeg({
        ffmpegPath: env.ffmpeg.path,
        signal,
        args: [
          '-hide_banner',
          '-loglevel', 'error',
          '-y',
          '-i', videoPath,
          '-c:v', 'copy',
          '-movflags', '+faststart',
          resolvedOutputPath,
        ],
      });
    }

    if (!fs.existsSync(resolvedOutputPath) || fs.statSync(resolvedOutputPath).size === 0) {
      throw new Error(`Muxed HLAE output file is missing or empty: ${resolvedOutputPath}`);
    }

    const sizeBytes = fs.statSync(resolvedOutputPath).size;
    onProgress?.({
      stage: 'done',
      clipId,
      percent: 100,
      message: `Rendered HLAE clip ${clipId} (${sizeBytes} bytes)`,
    });

    return {
      outputPath: resolvedOutputPath,
      durationSec: estDurationSec,
      engine: 'hlae',
      encoder: cfg.encoder,
      quality: cfg.quality,
      slowMoWindows: cfg.slowMoWindows,
      clipId,
      sizeBytes,
      hadAudio: Boolean(audioPath),
    };
  } catch (err) {
    killLaunchedProcesses();
    throw err;
  } finally {
    restoreFfmpegIni();
    if (!keepTemp) {
      try {
        fs.rmSync(recordDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of temp record folder.
      }
    }
  }
}

/**
 * Orchestrate a sequential multi-clip HLAE batch safely (never runs two CS2 instances concurrently).
 *
 * @param {{
 *   env: import('./deps-manager.js').CsDemoEnv,
 *   demoPath: string,
 *   clips: HlaeClipInput[],
 *   outputDir: string,
 *   outputPath?: string,
 *   width?: number,
 *   height?: number,
 *   fps?: number,
 *   hideHud?: boolean,
 *   showDeathNotices?: boolean,
 *   volume?: number,
 *   xRay?: boolean,
 *   encoder?: string,
 *   crf?: number,
 *   quality?: 'standard' | 'high' | 'ultra',
 *   slowMo?: boolean | Partial<SlowMoConfig> | null,
 *   seedVideoConfig?: boolean,
 *   tickrate?: number,
 *   netconPort?: number,
 *   extraCmdArgs?: string[],
 *   sandboxCfgDir?: string,
 *   onProgress?: (info: { stage: string, clipId: string, clipIndex: number, totalClips: number, percent: number, message: string }) => void,
 *   signal?: AbortSignal,
 *   dryRun?: boolean,
 *   timeoutMs?: number,
 *   perClipTimeoutMs?: number,
 *   concat?: boolean,
 *   requireSteam?: boolean,
 * }} params
 */
export async function renderHlaeHighlightReel({
  env,
  demoPath,
  clips,
  outputDir,
  outputPath,
  width = 1280,
  height = 720,
  fps = 60,
  hideHud = true,
  showDeathNotices = true,
  volume = 0.65,
  xRay = false,
  encoder,
  crf = undefined,
  quality = 'high',
  slowMo = false,
  seedVideoConfig = true,
  tickrate = DEFAULT_TICKRATE,
  netconPort = DEFAULT_NETCON_PORT,
  extraCmdArgs = [],
  sandboxCfgDir,
  onProgress,
  signal,
  dryRun = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  perClipTimeoutMs,
  concat = false,
  requireSteam = true,
}) {
  if (!Array.isArray(clips) || clips.length === 0) {
    throw new Error('clips must be a non-empty array');
  }

  const resolvedOutDir = path.resolve(assertSafePathString(outputDir, 'outputDir'));
  const clipTimeout = perClipTimeoutMs ?? timeoutMs;
  const results = [];
  let totalDurationSec = 0;

  if (!dryRun) {
    if (isCs2Running()) {
      throw new Error(
        'CS2 (cs2.exe) is currently running. Refusing to start HLAE highlight batch so an active match is never interrupted.',
      );
    }
    if (requireSteam && process.platform === 'win32' && !isSteamRunning()) {
      throw new Error('Steam 客户端未运行，请先启动并登录 Steam 后再使用 CS2 + HLAE 3D 录制。');
    }
    fs.mkdirSync(resolvedOutDir, { recursive: true });
  }

  for (let i = 0; i < clips.length; i += 1) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('HLAE highlight batch aborted');
    }

    const clip = clips[i];
    const token = sanitizeToken(clip?.id, `clip_${i + 1}`);
    const clipOutPath = path.join(resolvedOutDir, `${String(i + 1).padStart(2, '0')}_${token}.mp4`);

    const result = await renderHlaeClip({
      env,
      demoPath,
      clip,
      outputPath: clipOutPath,
      width,
      height,
      fps,
      hideHud,
      showDeathNotices,
      volume,
      xRay,
      encoder,
      crf,
      quality,
      slowMo,
      seedVideoConfig,
      tickrate,
      netconPort,
      extraCmdArgs,
      sandboxCfgDir,
      dryRun,
      timeoutMs: clipTimeout,
      requireSteam,
      signal,
      onProgress: onProgress
        ? (info) => {
            const overall = Math.round(((i + info.percent / 100) / clips.length) * (concat ? 92 : 100));
            onProgress({
              ...info,
              clipIndex: i,
              totalClips: clips.length,
              percent: overall,
            });
          }
        : undefined,
    });

    results.push(result);
    totalDurationSec += result.durationSec || 0;
  }

  if (dryRun) {
    return {
      dryRun: true,
      engine: 'hlae',
      mode: 'netcon-xml',
      clipCount: results.length,
      clips: results,
      estimatedTotalDurationSec: Number(totalDurationSec.toFixed(2)),
      safetyCheck: {
        insecureFlagPresent: results.every((r) => r.safetyCheck?.insecureFlagPresent === true),
        cs2AlreadyRunning: results[0]?.safetyCheck?.cs2AlreadyRunning ?? false,
        sandboxedUserCfg: true,
        sequentialOnly: true,
      },
    };
  }

  let finalOutputPath = null;
  if (concat && outputPath) {
    finalOutputPath = path.resolve(assertSafePathString(outputPath, 'outputPath'));
    fs.mkdirSync(path.dirname(finalOutputPath), { recursive: true });
    if (results.length === 1) {
      fs.copyFileSync(results[0].outputPath, finalOutputPath);
    } else {
      const listPath = path.join(resolvedOutDir, `_concat_${crypto.randomBytes(4).toString('hex')}.txt`);
      const listBody = results
        .map((r) => `file '${r.outputPath.replace(/'/g, "'\\''")}'`)
        .join('\n');
      try {
        fs.writeFileSync(listPath, listBody, 'utf8');
        onProgress?.({
          stage: 'concat',
          clipId: 'reel',
          clipIndex: clips.length - 1,
          totalClips: clips.length,
          percent: 95,
          message: `Concatenating ${results.length} HLAE clips`,
        });
        await runFfmpeg({
          ffmpegPath: env.ffmpeg.path,
          signal,
          args: [
            '-hide_banner',
            '-loglevel', 'error',
            '-y',
            '-f', 'concat',
            '-safe', '0',
            '-i', listPath,
            '-c', 'copy',
            '-movflags', '+faststart',
            finalOutputPath,
          ],
        });
      } finally {
        try {
          if (fs.existsSync(listPath)) fs.unlinkSync(listPath);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }

  return {
    engine: 'hlae',
    clipCount: results.length,
    clips: results,
    outputPath: finalOutputPath,
    totalDurationSec: Number(totalDurationSec.toFixed(2)),
  };
}
