/**
 * CS2 Demo video pipeline: ffprobe inspection, thumbnail extraction, safe clip concatenation,
 * end-to-end highlight reel orchestration (`radar` or `hlae`), and in-memory render job queue.
 *
 * Pure Node.js ESM module using only built-in modules and sibling `./*.js` modules.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';

import {
  detectCsDemoEnv,
  getExtraDemoDirs,
  isCs2Running,
  listAvailableDemos,
  pickBestEncoder,
} from './deps-manager.js';
import { upsertDemoMeta } from './demo-index.js';
import { getMapMeta, resolveRadarImage } from './map-data.js';
import { extractClipTicks, parseDemoSummary } from './parser.js';
import { buildStoryboard, detectHighlights } from './highlights.js';
import { renderMiniRadarClip, renderRadarClip } from './radar-renderer.js';
import { renderHlaeClip, renderHlaeHighlightReel } from './hlae-renderer.js';
import {
  analyzeStoryboardForBgm,
  composeOriginalBgm,
  listBgmComposeStyles,
  saveComposedBgm,
} from './bgm-composer.js';

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 720;
const DEFAULT_FPS = 30;
const DEFAULT_QUALITY = 'high';
const DEFAULT_FADE_SEC = 0.35;
const MEDIA_URL_PREFIX = '/api/cs-demo/media/';
const MAX_STORED_JOBS = 50;
const DEFAULT_BGM_VOLUME = 0.25;
const DEFAULT_BGM_FADE_IN_SEC = 0.8;
const DEFAULT_BGM_FADE_OUT_SEC = 2.0;
const MAX_STORYBOARD_JSON_BYTES = 2 * 1024 * 1024; // 2 MB
const QUALITY_QP_MAP = Object.freeze({ standard: 19, high: 16, ultra: 13 });
const ALLOWED_TRANSITIONS = new Set(['none', 'fade', 'fadeblack', 'fadewhite', 'dissolve', 'wipeleft', 'circleopen']);
const PIP_POSITIONS = new Set(['top-left', 'top-right', 'bottom-left', 'bottom-right']);

function normalizeQuality(quality) {
  const key = String(quality || DEFAULT_QUALITY).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(QUALITY_QP_MAP, key) ? key : DEFAULT_QUALITY;
}

function normalizeTransition(transition) {
  const key = String(transition || 'none').trim().toLowerCase();
  return ALLOWED_TRANSITIONS.has(key) ? key : 'none';
}

function normalizeAspect(aspect) {
  const raw = String(aspect || '16:9').trim().toLowerCase();
  if (raw === '9:16' || raw === 'vertical' || raw === 'portrait') return '9:16';
  return '16:9';
}

function normalizeVerticalMode(verticalMode) {
  return String(verticalMode || 'blur').trim().toLowerCase() === 'crop' ? 'crop' : 'blur';
}

function normalizeRadarPipOptions(radarPip) {
  if (!radarPip) return null;
  if (radarPip === true) {
    return { enabled: true, position: 'bottom-left', size: 280, margin: 20 };
  }
  if (typeof radarPip === 'object') {
    const pos = String(radarPip.position || 'bottom-left').trim().toLowerCase();
    const rawSize = Number(radarPip.size);
    const size = Number.isFinite(rawSize) ? Math.max(160, Math.min(640, Math.round(rawSize) & ~1)) : 280;
    const rawMargin = Number(radarPip.margin);
    const margin = Number.isFinite(rawMargin) ? Math.max(0, Math.min(120, Math.round(rawMargin))) : 20;
    return {
      enabled: radarPip.enabled !== false,
      position: PIP_POSITIONS.has(pos) ? pos : 'bottom-left',
      size,
      margin,
    };
  }
  return null;
}

function escapeAssTextSimple(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/\r?\n/g, '\\N');
}

function formatAssTimestamp(sec) {
  const clamped = Math.max(0, Number(sec) || 0);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = Math.floor(clamped % 60);
  const cs = Math.min(99, Math.floor((clamped - Math.floor(clamped)) * 100));
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

export const ALLOWED_BGM_EXTENSIONS = new Set(['.mp3', '.wav', '.flac', '.m4a', '.ogg', '.aac']);

/**
 * Built-in royalty-free procedural BGM presets rendered deterministically via FFmpeg `aevalsrc`.
 * @type {ReadonlyArray<{ id: string, name: string, bpm: number, description: string, expr: string, lowpassHz: number }>}
 */
export const BUILTIN_BGM_PRESETS = Object.freeze([
  {
    id: 'pulse',
    name: '电子律动 (Pulse)',
    bpm: 128,
    description: '128 BPM 强节奏鼓点 + Am-F-C-G 低音和弦，适合四杀/五杀集锦',
    lowpassHz: 6800,
    expr: '0.32*sin(2*PI*56*(1-0.46*mod(t,0.46875))*t)*exp(-10.5*mod(t,0.46875))+0.14*sin(2*PI*(110*(between(mod(t,7.5),0,1.875)+between(mod(t,7.5),5.625,7.5))+87.31*between(mod(t,7.5),1.875,3.75)+130.81*between(mod(t,7.5),3.75,5.625))*t)*(0.55+0.45*sin(2*PI*4.2667*t))+0.055*(sin(2*PI*220*t)+sin(2*PI*261.63*t)+sin(2*PI*329.63*t))*exp(-1.1*mod(t,1.875))+0.035*(2*random(1)-1)*exp(-36*mod(t+0.234375,0.46875))',
  },
  {
    id: 'cinematic',
    name: '史诗氛围 (Cinematic)',
    bpm: 100,
    description: '100 BPM 深沉低频心跳 + 铺垫和弦，适合残局翻盘与慢节奏五杀',
    lowpassHz: 4200,
    expr: '0.28*sin(2*PI*48*(1-0.3*mod(t,1.2))*t)*exp(-5.5*mod(t,1.2))+0.11*(sin(2*PI*110*t)+sin(2*PI*164.81*t)+sin(2*PI*246.94*t))*(0.55+0.45*sin(2*PI*0.25*t))+0.07*(sin(2*PI*(220*between(mod(t,12),0,6)+174.61*between(mod(t,12),6,12))*t)+sin(2*PI*(329.63*between(mod(t,12),0,6)+261.63*between(mod(t,12),6,12))*t))*(0.4+0.6*exp(-0.5*mod(t,3)))',
  },
  {
    id: 'tense',
    name: '紧张压迫 (Tense)',
    bpm: 112,
    description: '112 BPM 暗黑脉冲贝斯 + 节拍滴答，适合 1vX 残局与拆包高光',
    lowpassHz: 5200,
    expr: '0.26*sin(2*PI*55*t)*(0.5+0.5*sin(2*PI*3.7333*t))+0.18*sin(2*PI*62*(1-0.4*mod(t,0.5357))*t)*exp(-12*mod(t,0.5357))+0.05*sin(2*PI*116.54*t)*(0.45+0.55*between(mod(t,4.2857),2.1428,4.2857))+0.04*(2*random(2)-1)*exp(-55*mod(t,0.26785))',
  },
]);

const BUILTIN_BGM_MAP = new Map(BUILTIN_BGM_PRESETS.map((p) => [p.id, p]));

/** @type {Set<string>} In-process lock guarding concurrent writes to identical output paths. */
const activeOutputPaths = new Set();

const MIME_TYPES = Object.freeze({
  '.mp4': 'video/mp4',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
});

/**
 * Create a standard `AbortError` instance.
 * @param {string} [message='Render cancelled']
 * @returns {Error}
 */
function createAbortError(message = 'Render cancelled') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

/**
 * Forcefully kill a child process and its descendants (Windows `taskkill /T /F`).
 * @param {import('node:child_process').ChildProcess | null} child
 */
function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      });
      killer.unref();
    } else if (!child.killed) {
      child.kill('SIGTERM');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Process already exited.
    }
  }
}

/**
 * Atomically rename `srcPath` over `dstPath`, retrying briefly on transient Windows `EPERM`/`EBUSY`
 * locks (for example when a browser `<video>` HTTP `206` stream briefly holds the previous `.mp4`).
 * @param {string} srcPath
 * @param {string} dstPath
 */
async function renameWithRetry(srcPath, dstPath) {
  const delays = [0, 80, 180, 350, 700];
  let lastErr = null;
  for (let i = 0; i < delays.length; i += 1) {
    if (delays[i] > 0) {
      await new Promise((resolve) => setTimeout(resolve, delays[i]));
    }
    try {
      fs.renameSync(srcPath, dstPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err?.code;
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
        throw err;
      }
    }
  }
  const base = path.basename(dstPath);
  const code = lastErr?.code || 'LOCKED';
  throw new Error(`Cannot overwrite "${base}" (${code}) — close any active playback stream or choose a different outputName.`);
}

/**
 * Safely remove a file if it exists (best-effort cleanup).
 * @param {string | null | undefined} filePath
 */
function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors.
  }
}

/**
 * Run a short command asynchronously without invoking a shell.
 * @param {string} command
 * @param {string[]} args
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
function execFileAsync(command, args, { timeoutMs = 30_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const child = execFile(
      command,
      args,
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (onAbort && signal) signal.removeEventListener('abort', onAbort);
        if (signal?.aborted) {
          reject(createAbortError());
          return;
        }
        if (err) {
          const detail = String(stderr || err.message || err).trim();
          reject(new Error(`${path.basename(command)} failed: ${detail}`));
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );

    const onAbort = signal
      ? () => {
          killProcessTree(child);
        }
      : null;
    if (onAbort && signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Spawn FFmpeg with `-progress pipe:1` parsing and clean `AbortSignal` tree termination.
 * @param {string} ffmpegPath
 * @param {string[]} args
 * @param {{ totalDurationSec?: number, onProgress?: (info: { percent: number, outTimeSec: number }) => void, signal?: AbortSignal }} [options]
 * @returns {Promise<{ stderr: string }>}
 */
function runFfmpeg(ffmpegPath, args, { totalDurationSec = 0, onProgress, signal, cwd } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const finalArgs = onProgress ? ['-progress', 'pipe:1', '-nostats', ...args] : args;
    const child = spawn(ffmpegPath, finalArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(cwd ? { cwd } : {}),
    });

    let stderr = '';
    let stdoutBuf = '';
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve({ stderr });
    };

    const onAbort = signal
      ? () => {
          killProcessTree(child);
          finish(createAbortError());
        }
      : null;
    if (onAbort && signal) signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk) => {
      if (!onProgress) return;
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const match = line.match(/^out_time_us=(\d+)$/);
        if (!match) continue;
        const outTimeSec = Number(match[1]) / 1_000_000;
        if (!Number.isFinite(outTimeSec)) continue;
        const percent = totalDurationSec > 0
          ? Math.max(0, Math.min(99, Math.round((outTimeSec / totalDurationSec) * 100)))
          : 0;
        onProgress({ percent, outTimeSec });
      }
    });

    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 64_000) {
        stderr = stderr.slice(-32_000);
      }
    });

    child.on('error', (err) => {
      finish(new Error(`Failed to spawn FFmpeg (${ffmpegPath}): ${err.message}`));
    });

    child.on('close', (code) => {
      if (signal?.aborted) {
        finish(createAbortError());
        return;
      }
      if (code !== 0) {
        const tail = stderr.trim().split(/\r?\n/).slice(-12).join('\n');
        finish(new Error(`FFmpeg exited with code ${code}${tail ? `: ${tail}` : ''}`));
        return;
      }
      if (onProgress) onProgress({ percent: 100, outTimeSec: totalDurationSec });
      finish(null);
    });
  });
}

/**
 * Parse an FFmpeg rational frame rate string (e.g. `"30000/1001"` or `"30/1"`).
 * @param {string | undefined} raw
 * @returns {number}
 */
function parseFrameRate(raw) {
  if (!raw || typeof raw !== 'string') return 0;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 100) / 100;
    }
    return 0;
  }
  const val = Number(raw);
  return Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : 0;
}

/**
 * Resolve an optional `ffprobe` binary path (falling back to sibling of `ffmpegPath` or auto-discovery).
 * @param {string | undefined} ffprobePath
 * @param {string | undefined} [ffmpegPath]
 * @returns {string}
 */
function resolveFfprobePath(ffprobePath, ffmpegPath) {
  if (ffprobePath && typeof ffprobePath === 'string') return ffprobePath;
  if (ffmpegPath && typeof ffmpegPath === 'string') {
    const exe = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
    const sibling = path.join(path.dirname(ffmpegPath), exe);
    if (fs.existsSync(sibling)) return sibling;
  }
  const env = detectCsDemoEnv();
  if (env.ffprobe?.available && env.ffprobe.path) return env.ffprobe.path;
  throw new Error('ffprobe binary not found. Install FFmpeg or pass ffprobePath explicitly.');
}

/**
 * Resolve an optional `ffmpeg` binary path (falling back to auto-discovery).
 * @param {string | undefined} ffmpegPath
 * @returns {string}
 */
function resolveFfmpegPath(ffmpegPath) {
  if (ffmpegPath && typeof ffmpegPath === 'string') return ffmpegPath;
  const env = detectCsDemoEnv();
  if (env.ffmpeg?.available && env.ffmpeg.path) return env.ffmpeg.path;
  throw new Error('ffmpeg binary not found. Install FFmpeg or pass ffmpegPath explicitly.');
}

/**
 * Inspect a media file via `ffprobe -v quiet -print_format json -show_format -show_streams`.
 *
 * @param {string} filePath
 * @param {string} [ffprobePath]
 * @returns {Promise<{
 *   path: string,
 *   format: string | null,
 *   sizeBytes: number,
 *   durationSec: number,
 *   bitRate: number,
 *   video: { codec: string | null, width: number, height: number, fps: number } | null,
 *   audio: { codec: string | null, sampleRate: number, channels: number } | null,
 * }>}
 */
export async function probeVideo(filePath, ffprobePath) {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('probeVideo requires a valid filePath');
  }
  const resolvedFile = path.resolve(filePath);
  if (!fs.existsSync(resolvedFile) || !fs.statSync(resolvedFile).isFile()) {
    throw new Error(`Video file not found: ${resolvedFile}`);
  }
  const probeBin = resolveFfprobePath(ffprobePath);

  const { stdout } = await execFileAsync(probeBin, [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    resolvedFile,
  ]);

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new Error(`Failed to parse ffprobe JSON output: ${err.message}`);
  }

  const format = parsed?.format || {};
  const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video') || null;
  const audioStream = streams.find((s) => s.codec_type === 'audio') || null;

  let statSize = 0;
  try {
    statSize = fs.statSync(resolvedFile).size;
  } catch {
    statSize = 0;
  }

  const durationSecRaw = Number(format.duration ?? videoStream?.duration ?? 0);
  const bitRateRaw = Number(format.bit_rate ?? 0);
  const sizeBytesRaw = Number(format.size ?? statSize);

  return {
    path: resolvedFile,
    format: typeof format.format_name === 'string' ? format.format_name : null,
    sizeBytes: Number.isFinite(sizeBytesRaw) && sizeBytesRaw >= 0 ? Math.round(sizeBytesRaw) : statSize,
    durationSec: Number.isFinite(durationSecRaw) && durationSecRaw >= 0 ? Math.round(durationSecRaw * 1000) / 1000 : 0,
    bitRate: Number.isFinite(bitRateRaw) && bitRateRaw >= 0 ? Math.round(bitRateRaw) : 0,
    video: videoStream
      ? {
          codec: typeof videoStream.codec_name === 'string' ? videoStream.codec_name : null,
          width: Number(videoStream.width) || 0,
          height: Number(videoStream.height) || 0,
          fps: parseFrameRate(videoStream.avg_frame_rate) || parseFrameRate(videoStream.r_frame_rate),
        }
      : null,
    audio: audioStream
      ? {
          codec: typeof audioStream.codec_name === 'string' ? audioStream.codec_name : null,
          sampleRate: Number(audioStream.sample_rate) || 0,
          channels: Number(audioStream.channels) || 0,
        }
      : null,
  };
}

/**
 * Extract a crisp JPEG thumbnail frame from a video file.
 * Automatically retries at `0s` if `atSec` lands past the end of a short clip.
 *
 * @param {string} videoPath
 * @param {string} outJpgPath
 * @param {{ ffmpegPath?: string, atSec?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ path: string, atSec: number, sizeBytes: number }>}
 */
export async function extractThumbnail(videoPath, outJpgPath, { ffmpegPath, atSec = 1.5, signal } = {}) {
  if (!videoPath || typeof videoPath !== 'string') {
    throw new Error('extractThumbnail requires a valid videoPath');
  }
  if (!outJpgPath || typeof outJpgPath !== 'string') {
    throw new Error('extractThumbnail requires a valid outJpgPath');
  }
  const resolvedVideo = path.resolve(videoPath);
  const resolvedOut = path.resolve(outJpgPath);
  if (!fs.existsSync(resolvedVideo) || !fs.statSync(resolvedVideo).isFile()) {
    throw new Error(`Video file not found: ${resolvedVideo}`);
  }

  const bin = resolveFfmpegPath(ffmpegPath);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });

  const requestedSec = Math.max(0, Number.isFinite(Number(atSec)) ? Number(atSec) : 1.5);
  const attempts = requestedSec > 0 ? [requestedSec, 0] : [0];
  let lastError = null;

  for (const sec of attempts) {
    try {
      await runFfmpeg(
        bin,
        [
          '-y',
          '-ss', sec.toFixed(3),
          '-i', resolvedVideo,
          '-frames:v', '1',
          '-q:v', '2',
          '-update', '1',
          resolvedOut,
        ],
        { signal },
      );
      if (fs.existsSync(resolvedOut)) {
        const sizeBytes = fs.statSync(resolvedOut).size;
        if (sizeBytes > 0) {
          return { path: resolvedOut, atSec: sec, sizeBytes };
        }
      }
      lastError = new Error(`Thumbnail file was empty at ${sec}s`);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      lastError = err;
    }
  }

  throw lastError || new Error(`Failed to extract thumbnail from ${resolvedVideo}`);
}

/**
 * Determine whether all probed clips share identical video & audio stream layouts
 * compatible with lossless concat demuxer stream copy.
 * @param {Array<Awaited<ReturnType<typeof probeVideo>>>} probes
 * @returns {boolean}
 */
function clipsAreStreamCompatible(probes) {
  if (probes.length <= 1) return true;
  const ref = probes[0];
  if (!ref.video || !ref.video.codec || !ref.video.width || !ref.video.height) return false;
  for (let i = 1; i < probes.length; i += 1) {
    const cur = probes[i];
    if (!cur.video) return false;
    if (cur.video.codec !== ref.video.codec) return false;
    if (cur.video.width !== ref.video.width || cur.video.height !== ref.video.height) return false;
    if (Math.abs((cur.video.fps || 0) - (ref.video.fps || 0)) > 0.05) return false;
    const refHasAudio = Boolean(ref.audio);
    const curHasAudio = Boolean(cur.audio);
    if (refHasAudio !== curHasAudio) return false;
    if (refHasAudio && curHasAudio) {
      if (cur.audio.codec !== ref.audio.codec) return false;
      if (cur.audio.sampleRate !== ref.audio.sampleRate) return false;
      if (cur.audio.channels !== ref.audio.channels) return false;
    }
  }
  return true;
}

/**
 * Escape a file path for FFmpeg's `concat` demuxer list file.
 * @param {string} filePath
 * @returns {string}
 */
function formatConcatListLine(filePath) {
  const normalized = path.resolve(filePath).replace(/\\/g, '/').replace(/'/g, "'\\''");
  return `file '${normalized}'`;
}

/**
 * Build H.264 video encoder flags suitable for MP4 concat & post-process re-encoding.
 * @param {string} encoder
 * @param {number} fps
 * @param {'standard' | 'high' | 'ultra'} [quality='high']
 * @returns {string[]}
 */
function buildEncodeArgs(encoder, fps, quality = DEFAULT_QUALITY) {
  const gop = Math.max(30, Math.round((Number(fps) || DEFAULT_FPS) * 2));
  const safeQuality = normalizeQuality(quality);
  const qp = QUALITY_QP_MAP[safeQuality];
  if (encoder === 'h264_nvenc') {
    return [
      '-c:v', 'h264_nvenc',
      '-pix_fmt', 'yuv420p',
      '-preset', 'p5',
      '-tune', 'hq',
      '-rc', 'vbr',
      '-cq', String(qp),
      '-b:v', '0',
      '-multipass', 'fullres',
      '-spatial-aq', '1',
      '-temporal-aq', '1',
      '-bf', '2',
      '-profile:v', 'high',
      '-g', String(gop),
    ];
  }
  if (encoder === 'h264_qsv') {
    return [
      '-c:v', 'h264_qsv',
      '-pix_fmt', 'yuv420p',
      '-global_quality', String(qp),
      '-preset', 'slow',
      '-g', String(gop),
    ];
  }
  if (encoder === 'h264_amf') {
    return [
      '-c:v', 'h264_amf',
      '-pix_fmt', 'yuv420p',
      '-rc', 'cqp',
      '-qp_i', String(qp),
      '-qp_p', String(qp),
      '-quality', 'quality',
      '-g', String(gop),
    ];
  }
  const x264Preset = safeQuality === 'ultra' ? 'slow' : safeQuality === 'standard' ? 'veryfast' : 'medium';
  return [
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-preset', x264Preset,
    '-tune', 'film',
    '-crf', String(qp),
    '-profile:v', 'high',
    '-g', String(gop),
  ];
}

/**
 * Normalize and stitch one or more video clips into a faststart H.264/AAC MP4.
 *
 * - Single clip: fast lossless `-c copy -movflags +faststart` remux (no video re-encode).
 * - Multiple clips with identical codecs/dimensions/fps/audio and `transition='none'`:
 *   fast lossless concat demuxer (falling back automatically to `filter_complex` if stream copy fails).
 * - Explicit `transition` (`'fade'`, `'fadeblack'`, `'fadewhite'`, `'dissolve'`, `'wipeleft'`, `'circleopen'`):
 *   FFmpeg `xfade` + `acrossfade` using probed clip offsets (falling back to safe concat on error).
 * - Mixed codecs/dimensions/audio: safe `filter_complex` normalization with optional short fades
 *   and synthetic silence for clips lacking audio.
 *
 * @param {string[]} clipPaths
 * @param {string} outputPath
 * @param {{
 *   ffmpegPath?: string,
 *   ffprobePath?: string,
 *   encoder?: string,
 *   quality?: 'standard' | 'high' | 'ultra',
 *   transition?: string,
 *   fadeSec?: number,
 *   onProgress?: (info: { stage: string, percent: number, outTimeSec?: number }) => void,
 *   signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<{ outputPath: string, method: 'remux' | 'concat-demuxer' | 'xfade' | 'filter-complex', encoderUsed: string, clipCount: number, durationSec: number, sizeBytes: number }>}
 */
export async function concatClips(
  clipPaths,
  outputPath,
  {
    ffmpegPath,
    ffprobePath,
    encoder,
    quality = DEFAULT_QUALITY,
    transition = 'none',
    fadeSec = DEFAULT_FADE_SEC,
    onProgress,
    signal,
  } = {},
) {
  if (!Array.isArray(clipPaths) || clipPaths.length === 0) {
    throw new Error('concatClips requires a non-empty clipPaths array');
  }
  if (!outputPath || typeof outputPath !== 'string') {
    throw new Error('concatClips requires a valid outputPath');
  }
  if (signal?.aborted) throw createAbortError();

  const resolvedClips = clipPaths.map((p) => {
    const abs = path.resolve(String(p));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`Clip file not found: ${abs}`);
    }
    return abs;
  });

  const resolvedOut = path.resolve(outputPath);
  const outDir = path.dirname(resolvedOut);
  fs.mkdirSync(outDir, { recursive: true });

  const bin = resolveFfmpegPath(ffmpegPath);
  let probeBin = null;
  try {
    probeBin = resolveFfprobePath(ffprobePath, bin);
  } catch {
    probeBin = null;
  }

  const nonce = crypto.randomBytes(4).toString('hex');
  const tempOut = path.join(outDir, `.concat-${nonce}.mp4`);
  const listFile = path.join(outDir, `.concat-${nonce}.txt`);

  const cleanupTemp = () => {
    for (const f of [tempOut, listFile]) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // Ignore cleanup failure.
      }
    }
  };

  try {
    // 1-clip fast path: lossless remux with faststart, zero re-encode.
    if (resolvedClips.length === 1) {
      const onlyClip = resolvedClips[0];
      await runFfmpeg(
        bin,
        ['-y', '-i', onlyClip, '-c', 'copy', '-movflags', '+faststart', tempOut],
        {
          onProgress: onProgress
            ? (p) => onProgress({ stage: 'concat', percent: p.percent, outTimeSec: p.outTimeSec })
            : undefined,
          signal,
        },
      );
      await renameWithRetry(tempOut, resolvedOut);
      let durationSec = 0;
      if (probeBin) {
        try {
          durationSec = (await probeVideo(resolvedOut, probeBin)).durationSec;
        } catch {
          durationSec = 0;
        }
      }
      const sizeBytes = fs.statSync(resolvedOut).size;
      return {
        outputPath: resolvedOut,
        method: 'remux',
        encoderUsed: 'copy',
        clipCount: 1,
        durationSec,
        sizeBytes,
      };
    }

    // Probe all clips when ffprobe is available to decide fast demuxer vs xfade vs filter_complex.
    const safeQuality = normalizeQuality(quality);
    const safeTransition = normalizeTransition(transition);
    let probes = null;
    if (probeBin) {
      try {
        probes = await Promise.all(resolvedClips.map((p) => probeVideo(p, probeBin)));
      } catch {
        probes = null;
      }
    }
    const totalDurationSec = probes
      ? probes.reduce((sum, item) => sum + (item.durationSec || 0), 0)
      : 0;

    // Try fast lossless concat demuxer when stream layouts match and no visual transition is requested.
    if (safeTransition === 'none' && probes && clipsAreStreamCompatible(probes)) {
      try {
        fs.writeFileSync(
          listFile,
          `${resolvedClips.map(formatConcatListLine).join('\n')}\n`,
          'utf8',
        );
        await runFfmpeg(
          bin,
          [
            '-y',
            '-f', 'concat',
            '-safe', '0',
            '-i', listFile,
            '-c', 'copy',
            '-movflags', '+faststart',
            tempOut,
          ],
          {
            totalDurationSec,
            onProgress: onProgress
              ? (p) => onProgress({ stage: 'concat', percent: p.percent, outTimeSec: p.outTimeSec })
              : undefined,
            signal,
          },
        );
        await renameWithRetry(tempOut, resolvedOut);
        const sizeBytes = fs.statSync(resolvedOut).size;
        return {
          outputPath: resolvedOut,
          method: 'concat-demuxer',
          encoderUsed: 'copy',
          clipCount: resolvedClips.length,
          durationSec: Math.round(totalDurationSec * 1000) / 1000,
          sizeBytes,
        };
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        cleanupTemp();
        // Fall through to safe filter_complex normalization.
      }
    }

    // Optional FFmpeg xfade + acrossfade path when requested and every clip duration supports it.
    const refVideo = probes?.find((p) => p.video?.width && p.video?.height)?.video || null;
    const targetW = refVideo ? Math.max(2, refVideo.width & ~1) : DEFAULT_WIDTH;
    const targetH = refVideo ? Math.max(2, refVideo.height & ~1) : DEFAULT_HEIGHT;
    const targetFps = refVideo?.fps ? Math.max(15, Math.min(120, Math.round(refVideo.fps))) : DEFAULT_FPS;
    const safeFade = Math.max(0, Number.isFinite(Number(fadeSec)) ? Number(fadeSec) : 0);

    const preferredEncoder = encoder || pickBestEncoder(detectCsDemoEnv());
    const encoderCandidates = preferredEncoder && preferredEncoder !== 'libx264'
      ? [preferredEncoder, 'libx264']
      : ['libx264'];

    const canXfade = safeTransition !== 'none'
      && safeFade > 0.05
      && probes
      && probes.every((p) => Number.isFinite(p?.durationSec) && p.durationSec > Math.max(0.6, safeFade * 2.2));

    if (canXfade) {
      const xfadeDur = Math.min(safeFade, ...probes.map((p) => p.durationSec * 0.35));
      const xfadeInputs = [];
      const xfadeParts = [];
      for (let i = 0; i < resolvedClips.length; i += 1) {
        xfadeInputs.push('-i', resolvedClips[i]);
        const p = probes[i];
        xfadeParts.push(
          `[${i}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease:flags=lanczos,`
          + `pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:color=0x0c1017,setsar=1,fps=${targetFps},settb=AVTB,format=yuv420p[xv${i}]`,
        );
        if (p?.audio) {
          xfadeParts.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[xa${i}]`);
        } else {
          const silDur = Math.max(0.2, p?.durationSec || 1);
          xfadeParts.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${silDur.toFixed(3)},asetpts=PTS-STARTPTS[xa${i}]`);
        }
      }
      let prevV = 'xv0';
      let prevA = 'xa0';
      let runningDur = probes[0].durationSec;
      for (let i = 1; i < resolvedClips.length; i += 1) {
        const offset = Math.max(0.05, runningDur - xfadeDur);
        const outV = i === resolvedClips.length - 1 ? 'vout' : `vx${i}`;
        const outA = i === resolvedClips.length - 1 ? 'aout' : `ax${i}`;
        xfadeParts.push(`[${prevV}][xv${i}]xfade=transition=${safeTransition}:duration=${xfadeDur.toFixed(3)}:offset=${offset.toFixed(3)}[${outV}]`);
        xfadeParts.push(`[${prevA}][xa${i}]acrossfade=d=${xfadeDur.toFixed(3)}:c1=tri:c2=tri[${outA}]`);
        prevV = outV;
        prevA = outA;
        runningDur = offset + probes[i].durationSec;
      }
      const xfadeGraph = xfadeParts.join(';');
      for (const candidateEncoder of encoderCandidates) {
        try {
          await runFfmpeg(
            bin,
            [
              '-y',
              ...xfadeInputs,
              '-filter_complex', xfadeGraph,
              '-map', '[vout]',
              '-map', '[aout]',
              ...buildEncodeArgs(candidateEncoder, targetFps, safeQuality),
              '-c:a', 'aac',
              '-aac_coder', 'twoloop',
              '-b:a', '192k',
              '-ar', '48000',
              '-ac', '2',
              '-movflags', '+faststart',
              tempOut,
            ],
            {
              totalDurationSec: runningDur,
              onProgress: onProgress
                ? (p) => onProgress({ stage: 'concat', percent: p.percent, outTimeSec: p.outTimeSec })
                : undefined,
              signal,
            },
          );
          await renameWithRetry(tempOut, resolvedOut);
          let finalDur = runningDur;
          if (probeBin) {
            try {
              finalDur = (await probeVideo(resolvedOut, probeBin)).durationSec;
            } catch {
              // Keep estimated duration.
            }
          }
          const sizeBytes = fs.statSync(resolvedOut).size;
          return {
            outputPath: resolvedOut,
            method: 'xfade',
            encoderUsed: candidateEncoder,
            clipCount: resolvedClips.length,
            durationSec: Math.round(finalDur * 1000) / 1000,
            sizeBytes,
          };
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
          safeUnlink(tempOut);
          // Try next encoder, then fall through to filter_complex concat.
        }
      }
    }

    // Safe filter_complex normalization path.
    const inputArgs = [];
    const filterParts = [];
    const concatInputs = [];

    for (let i = 0; i < resolvedClips.length; i += 1) {
      inputArgs.push('-i', resolvedClips[i]);
      const p = probes?.[i];
      const dur = p?.durationSec || 0;
      const clipFade = safeFade > 0 && dur > 0.4 ? Math.min(safeFade, dur / 3) : 0;

      const vFilters = [
        `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease:flags=lanczos`,
        `pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:color=0x0c1017`,
        'setsar=1',
        `fps=${targetFps}`,
        'format=yuv420p',
      ];
      if (clipFade > 0) {
        vFilters.push(`fade=t=in:st=0:d=${clipFade.toFixed(3)}`);
        vFilters.push(`fade=t=out:st=${Math.max(0, dur - clipFade).toFixed(3)}:d=${clipFade.toFixed(3)}`);
      }
      filterParts.push(`[${i}:v]${vFilters.join(',')}[v${i}]`);

      if (!p || p.audio) {
        const aFilters = ['aresample=48000', 'aformat=sample_fmts=fltp:channel_layouts=stereo'];
        if (clipFade > 0) {
          aFilters.push(`afade=t=in:st=0:d=${clipFade.toFixed(3)}`);
          aFilters.push(`afade=t=out:st=${Math.max(0, dur - clipFade).toFixed(3)}:d=${clipFade.toFixed(3)}`);
        }
        filterParts.push(`[${i}:a]${aFilters.join(',')}[a${i}]`);
      } else {
        const silDur = Math.max(0.1, dur || 1);
        filterParts.push(
          `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${silDur.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`,
        );
      }
      concatInputs.push(`[v${i}][a${i}]`);
    }

    filterParts.push(`${concatInputs.join('')}concat=n=${resolvedClips.length}:v=1:a=1[vout][aout]`);
    const filterGraph = filterParts.join(';');

    let lastError = null;
    for (const candidateEncoder of encoderCandidates) {
      try {
        const args = [
          '-y',
          ...inputArgs,
          '-filter_complex', filterGraph,
          '-map', '[vout]',
          '-map', '[aout]',
          ...buildEncodeArgs(candidateEncoder, targetFps, safeQuality),
          '-c:a', 'aac',
          '-aac_coder', 'twoloop',
          '-b:a', '192k',
          '-ar', '48000',
          '-ac', '2',
          '-movflags', '+faststart',
          tempOut,
        ];
        await runFfmpeg(bin, args, {
          totalDurationSec,
          onProgress: onProgress
            ? (p) => onProgress({ stage: 'concat', percent: p.percent, outTimeSec: p.outTimeSec })
            : undefined,
          signal,
        });
        await renameWithRetry(tempOut, resolvedOut);
        let finalDur = totalDurationSec;
        if (probeBin) {
          try {
            finalDur = (await probeVideo(resolvedOut, probeBin)).durationSec;
          } catch {
            // Keep summed duration estimate.
          }
        }
        const sizeBytes = fs.statSync(resolvedOut).size;
        return {
          outputPath: resolvedOut,
          method: 'filter-complex',
          encoderUsed: candidateEncoder,
          clipCount: resolvedClips.length,
          durationSec: Math.round(finalDur * 1000) / 1000,
          sizeBytes,
        };
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        lastError = err;
        try {
          if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut);
        } catch {
          // Ignore cleanup error before fallback retry.
        }
      }
    }

    throw lastError || new Error('concatClips failed across all encoders');
  } finally {
    cleanupTemp();
  }
}

/**
 * Sanitize a requested output filename so it stays strictly a safe `.mp4` basename inside `renders/`.
 * @param {string | undefined} rawName
 * @param {string} fallbackBase
 * @returns {string}
 */
function sanitizeOutputFileName(rawName, fallbackBase) {
  if (rawName !== undefined && rawName !== null && String(rawName).trim() !== '') {
    const trimmed = String(rawName).trim();
    if (
      trimmed.includes('\0')
      || trimmed.includes('/')
      || trimmed.includes('\\')
      || trimmed.includes('..')
      || /^[a-zA-Z]:/.test(trimmed)
    ) {
      throw new Error(`Invalid outputName (path traversal not allowed): ${trimmed}`);
    }
    const base = trimmed.replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_').replace(/\.+$/, '');
    if (!base || base === '.' || base === '..') {
      throw new Error(`Invalid outputName: ${trimmed}`);
    }
    return /\.mp4$/i.test(base) ? base : `${base}.mp4`;
  }
  const cleanFallback = String(fallbackBase || 'cs2_highlights')
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 64) || 'cs2_highlights';
  return `${cleanFallback}.mp4`;
}

/**
 * Return true when `candidate` resolves strictly inside `allowedDir` (case-insensitive on Windows).
 * @param {string} allowedDir
 * @param {string} candidate
 * @returns {boolean}
 */
function isPathInsideDir(allowedDir, candidate) {
  const realRoot = process.platform === 'win32' ? allowedDir.toLowerCase() : allowedDir;
  const realCand = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const rel = path.relative(realRoot, realCand);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Resolve a demo path strictly inside `<workspaceRoot>/demos/` or discovered Steam `replays/`
 * (with `realpathSync` containment and `.dem` extension check).
 * Arbitrary filesystem paths are rejected unless the caller explicitly sets `trustedPath: true`
 * (reserved for direct local CLI user arguments).
 *
 * @param {string} demoPath
 * @param {string} workspaceRoot
 * @param {{ trustedPath?: boolean }} [options]
 * @returns {string}
 */
function resolveDemoInputPath(demoPath, workspaceRoot, { trustedPath = false } = {}) {
  if (!demoPath || typeof demoPath !== 'string') {
    throw new Error('demoPath must be a non-empty string');
  }
  const trimmed = demoPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('demoPath is invalid');
  }

  // Trusted CLI path opt-in: allow explicit existing .dem file paths outside workspace/Steam.
  if (trustedPath && path.isAbsolute(trimmed)) {
    const abs = path.resolve(trimmed);
    if (!/\.dem$/i.test(abs)) {
      throw new Error(`Demo file must have a .dem extension: ${trimmed}`);
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`Demo file not found: ${trimmed}`);
    }
    return fs.realpathSync(abs);
  }

  const discovered = listAvailableDemos({ workspaceRoot });
  const env = detectCsDemoEnv({ workspaceRoot });
  const extraDirs = getExtraDemoDirs({ workspaceRoot }).allExtraDirs;
  const allowedRoots = [];
  for (const dir of [
    path.join(workspaceRoot, 'demos'),
    env.cs2?.replaysDir,
    ...(env.cs2?.libraryDirs || []).map((lib) =>
      path.join(lib, 'steamapps', 'common', 'Counter-Strike Global Offensive', 'game', 'csgo', 'replays'),
    ),
    ...extraDirs,
  ]) {
    if (!dir) continue;
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        allowedRoots.push(fs.realpathSync(dir));
      }
    } catch {
      // Ignore inaccessible dir.
    }
  }

  const validateAllowedDemoFile = (candidatePath) => {
    if (!candidatePath || !/\.dem$/i.test(candidatePath)) return null;
    try {
      if (!fs.existsSync(candidatePath) || !fs.statSync(candidatePath).isFile()) return null;
      const real = fs.realpathSync(candidatePath);
      if (allowedRoots.some((dir) => isPathInsideDir(dir, real))) {
        return real;
      }
    } catch {
      return null;
    }
    return null;
  };

  if (path.isAbsolute(trimmed)) {
    const ok = validateAllowedDemoFile(path.resolve(trimmed));
    if (ok) return ok;
    throw new Error(`Demo path is not allowed or not found (must be a .dem inside demos/ or Steam replays/): ${trimmed}`);
  }

  // Reject path traversal sequences in relative names.
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`Invalid demoPath (must be a filename or allowed demo ID/path): ${trimmed}`);
  }

  const inDemos = validateAllowedDemoFile(path.resolve(workspaceRoot, 'demos', trimmed));
  if (inDemos) return inDemos;

  const match = discovered.find(
    (item) => item.id === trimmed || item.name.toLowerCase() === path.basename(trimmed).toLowerCase(),
  );
  if (match) {
    const ok = validateAllowedDemoFile(match.path);
    if (ok) return ok;
  }

  throw new Error(`Demo file not found in demos/ or Steam replays/: ${trimmed}`);
}

/**
 * Strictly resolve a file name inside `<workspaceRoot>/renders/` without allowing path traversal or symlink escapes.
 * @param {string} workspaceRoot
 * @param {string} fileName
 * @returns {string | null}
 */
function resolveSafeRenderFilePath(workspaceRoot, fileName) {
  if (typeof fileName !== 'string') return null;
  const trimmed = fileName.trim();
  if (!trimmed || trimmed.length > 255) return null;
  if (trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return null;
  }
  if (/^[a-zA-Z]:/.test(trimmed)) return null;
  if (path.basename(trimmed) !== trimmed) return null;

  const rendersDir = path.resolve(workspaceRoot, 'renders');
  const candidate = path.resolve(rendersDir, trimmed);
  const rel = path.relative(rendersDir, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;

  let stat;
  try {
    stat = fs.statSync(candidate);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  try {
    const realRenders = fs.realpathSync(rendersDir);
    const realCandidate = fs.realpathSync(candidate);
    const realRel = path.relative(realRenders, realCandidate);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

/**
 * Format a compact timestamp suffix for default output filenames (`YYYYMMDD-HHmmss`).
 * @returns {string}
 */
function timestampTag() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * List available BGM options: built-in procedural presets, original compose styles,
 * plus local audio files inside `<workspaceRoot>/bgm/`.
 * @param {{ workspaceRoot?: string }} [options]
 * @returns {{ presets: object[], composeStyles: object[], files: Array<{ id: string, name: string, source: 'local', path: string, sizeBytes: number, mtimeMs: number, url: string }>, bgmDir: string }}
 */
export function listAvailableBgms({ workspaceRoot = process.cwd() } = {}) {
  const root = path.resolve(workspaceRoot);
  const bgmDir = path.join(root, 'bgm');
  const presets = BUILTIN_BGM_PRESETS.map(({ id, name, bpm, description }) => ({
    id,
    name,
    bpm,
    description,
    source: 'builtin',
  }));
  const composeStyles = listBgmComposeStyles();
  /** @type {Array<{ id: string, name: string, source: 'local', path: string, sizeBytes: number, mtimeMs: number, url: string }>} */
  const files = [];

  if (fs.existsSync(bgmDir)) {
    try {
      const realRoot = fs.realpathSync(root);
      const realBgmDir = fs.realpathSync(bgmDir);
      const dirRel = path.relative(realRoot, realBgmDir);
      if (dirRel.startsWith('..') || path.isAbsolute(dirRel)) {
        return { presets, composeStyles, files, bgmDir };
      }
      for (const entry of fs.readdirSync(realBgmDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!ALLOWED_BGM_EXTENSIONS.has(ext)) continue;
        try {
          const realFile = fs.realpathSync(path.join(realBgmDir, entry.name));
          const rel = path.relative(realBgmDir, realFile);
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
          const stat = fs.statSync(realFile);
          if (!stat.isFile() || stat.size === 0) continue;
          files.push({
            id: entry.name,
            name: entry.name,
            source: 'local',
            path: realFile,
            sizeBytes: stat.size,
            mtimeMs: stat.mtimeMs,
            url: `/api/cs-demo/bgm/file/${encodeURIComponent(entry.name)}`,
          });
        } catch {
          // Ignore unreadable/escaped entry.
        }
      }
      files.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.name.localeCompare(b.name));
    } catch {
      // Non-fatal if bgm/ is inaccessible.
    }
  }

  return { presets, composeStyles, files, bgmDir };
}

/**
 * Safely resolve a BGM selection (`"none"`, `"compose"`/`"ai"`/`"original"`, built-in preset id, or filename strictly inside `<workspaceRoot>/bgm/`).
 * Throws if a local path attempts traversal or uses an unsupported audio extension.
 *
 * @param {string | null | undefined} bgm
 * @param {string} [workspaceRoot]
 * @returns {{ mode: 'none' } | { mode: 'compose', id: 'compose', name: string } | { mode: 'builtin', id: string, name: string, preset: (typeof BUILTIN_BGM_PRESETS)[number] } | { mode: 'file', id: string, name: string, path: string, url: string }}
 */
export function resolveBgmSelection(bgm, workspaceRoot = process.cwd()) {
  if (bgm === undefined || bgm === null) return { mode: 'none' };
  const raw = String(bgm).trim();
  if (!raw || raw.toLowerCase() === 'none' || raw.toLowerCase() === 'off') {
    return { mode: 'none' };
  }
  if (/[\0\r\n]/.test(raw)) {
    throw new Error('Invalid bgm value: control characters are not allowed.');
  }

  const lower = raw.toLowerCase();
  if (lower === 'compose' || lower === 'ai' || lower === 'original') {
    return { mode: 'compose', id: 'compose', name: 'AI 原创编曲' };
  }
  const preset = BUILTIN_BGM_MAP.get(lower);
  if (preset) {
    return { mode: 'builtin', id: preset.id, name: preset.name, preset };
  }
  if (lower === 'auto') {
    const def = BUILTIN_BGM_PRESETS[0];
    return { mode: 'builtin', id: def.id, name: def.name, preset: def };
  }

  const root = path.resolve(workspaceRoot);
  const bgmDir = path.resolve(root, 'bgm');
  if (
    raw.includes('..')
    || /^[a-zA-Z]:/.test(raw)
    || path.isAbsolute(raw)
  ) {
    throw new Error('Access denied: BGM file must be a preset name or a filename strictly inside bgm/.');
  }
  const stripped = raw.replace(/^bgm[\\/]/i, '');
  const segments = stripped.split(/[\\/]+/);
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error('Access denied: invalid BGM path.');
  }
  const ext = path.extname(stripped).toLowerCase();
  if (!ALLOWED_BGM_EXTENSIONS.has(ext)) {
    throw new Error(
      `Unsupported BGM "${raw}". Use "none", "compose", a built-in preset (${BUILTIN_BGM_PRESETS.map((p) => p.id).join('/')}), or an audio file (${[...ALLOWED_BGM_EXTENSIONS].join(', ')}) inside bgm/.`,
    );
  }
  if (!fs.existsSync(bgmDir)) {
    throw new Error(`BGM folder "bgm/" does not exist yet. Place audio files in bgm/ or pick a built-in preset (${BUILTIN_BGM_PRESETS.map((p) => p.id).join('/')}).`);
  }
  const candidate = path.resolve(bgmDir, stripped);
  const rel = path.relative(bgmDir, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Access denied: BGM path escapes bgm/ directory.');
  }
  if (!fs.existsSync(candidate)) {
    throw new Error(`BGM file not found in bgm/: ${path.basename(stripped)}`);
  }
  const realRoot = fs.realpathSync(root);
  const realBgmDir = fs.realpathSync(bgmDir);
  const dirRel = path.relative(realRoot, realBgmDir);
  if (!dirRel || dirRel.startsWith('..') || path.isAbsolute(dirRel)) {
    throw new Error('Access denied: bgm/ symlink escapes workspace root.');
  }
  const realTarget = fs.realpathSync(candidate);
  const realRel = path.relative(realBgmDir, realTarget);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error('Access denied: BGM symlink escapes bgm/ directory.');
  }
  if (!ALLOWED_BGM_EXTENSIONS.has(path.extname(realTarget).toLowerCase())) {
    throw new Error(`Unsupported BGM target extension: ${path.basename(realTarget)}`);
  }
  const stat = fs.statSync(realTarget);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`BGM file is empty or invalid: ${path.basename(stripped)}`);
  }
  const fileName = path.basename(realTarget);
  return {
    mode: 'file',
    id: fileName,
    name: fileName,
    path: realTarget,
    url: `/api/cs-demo/bgm/file/${encodeURIComponent(fileName)}`,
  };
}

/**
 * Compose an original kill-synced WAV track and save it into `<workspaceRoot>/bgm/`.
 * @param {{
 *   workspaceRoot: string,
 *   storyboard?: object | null,
 *   durationSec?: number,
 *   bgmStyle?: string,
 *   bgmBpm?: number,
 *   bgmKey?: string,
 *   bgmScale?: string,
 *   bgmSeed?: number | string,
 *   bgmTitle?: string,
 *   bgmMelodyNotes?: Array<string | number | null>,
 *   bgmChordProgression?: Array<string | number>,
 *   fileNameHint?: string,
 * }} params
 */
function composeAndSaveBgm({
  workspaceRoot,
  storyboard,
  durationSec,
  bgmStyle,
  bgmBpm,
  bgmKey,
  bgmScale,
  bgmSeed,
  bgmTitle,
  bgmMelodyNotes,
  bgmChordProgression,
  fileNameHint,
}) {
  const analyzed = storyboard ? analyzeStoryboardForBgm(storyboard) : null;
  const rawStyle = typeof bgmStyle === 'string' ? bgmStyle.trim().toLowerCase() : '';
  const style = rawStyle && rawStyle !== 'auto'
    ? rawStyle
    : (analyzed?.recommendedStyle || 'epic');
  const targetDurationSec = (Number(durationSec) > 0 ? Number(durationSec) : analyzed?.durationSec) || 12;
  const composed = composeOriginalBgm({
    durationSec: targetDurationSec,
    style,
    ...(bgmTitle ? { title: bgmTitle } : {}),
    ...(bgmBpm !== undefined && bgmBpm !== null && bgmBpm !== '' ? { bpm: Number(bgmBpm) } : {}),
    ...(bgmKey ? { key: bgmKey } : {}),
    ...(bgmScale ? { scale: bgmScale } : {}),
    ...(bgmSeed !== undefined && bgmSeed !== null && bgmSeed !== '' ? { seed: bgmSeed } : {}),
    ...(Array.isArray(bgmMelodyNotes) && bgmMelodyNotes.length > 0 ? { melodyNotes: bgmMelodyNotes } : {}),
    ...(Array.isArray(bgmChordProgression) && bgmChordProgression.length > 0 ? { chordProgression: bgmChordProgression } : {}),
    ...(analyzed ? { killTimestampsSec: analyzed.killTimestampsSec, syncKills: true } : {}),
  });
  const cleanStem = String(fileNameHint || 'cs2_reel')
    .replace(/\.mp4$/i, '')
    .replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 48) || 'cs2_reel';
  const safeStyleSlug = String(composed.score?.style || style || 'epic')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 24) || 'epic';
  const fileName = `ai_${cleanStem}_${safeStyleSlug}_${crypto.randomBytes(2).toString('hex')}.wav`;
  const saved = saveComposedBgm({
    workspaceRoot,
    fileName,
    wavBuffer: composed.wavBuffer,
  });
  return { analyzed, composed, saved };
}

/**
 * Resolve an input `.mp4` path strictly inside `<workspaceRoot>/renders/` (`realpathSync` containment).
 * @param {string} workspaceRoot
 * @param {string} videoPath
 * @returns {string}
 */
function resolveSafeRenderMp4Input(workspaceRoot, videoPath) {
  if (typeof videoPath !== 'string' || !videoPath.trim()) {
    throw new Error('videoPath must be a non-empty string.');
  }
  const input = videoPath.trim();
  if (input.includes('\0') || /[\r\n]/.test(input)) {
    throw new Error('Invalid videoPath: control characters are not allowed.');
  }
  const root = path.resolve(workspaceRoot);
  const rendersDir = path.resolve(root, 'renders');
  if (!fs.existsSync(rendersDir) || !fs.statSync(rendersDir).isDirectory()) {
    throw new Error('No renders/ directory exists yet. Render a highlight video first.');
  }
  const realRoot = fs.realpathSync(root);
  const realRendersDir = fs.realpathSync(rendersDir);
  if (!isPathInsideDir(realRoot, realRendersDir)) {
    throw new Error('Access denied: renders/ symlink escapes workspace root.');
  }

  let candidate;
  if (path.isAbsolute(input)) {
    candidate = path.resolve(input);
  } else {
    if (/^[a-zA-Z]:/.test(input)) {
      throw new Error('Access denied: drive-relative paths are not allowed.');
    }
    const stripped = input.replace(/^renders[\\/]/i, '');
    const segments = stripped.split(/[\\/]+/);
    if (segments.some((seg) => !seg || seg === '..' || seg === '.')) {
      throw new Error('Access denied: path traversal is not allowed in videoPath.');
    }
    candidate = path.resolve(rendersDir, stripped);
  }

  if (!isPathInsideDir(rendersDir, candidate)) {
    throw new Error('Access denied: videoPath must stay strictly inside renders/.');
  }
  if (path.extname(candidate).toLowerCase() !== '.mp4') {
    throw new Error('Only .mp4 rendered videos are supported for BGM remixing.');
  }
  if (!fs.existsSync(candidate)) {
    throw new Error(`Rendered video not found inside renders/: ${path.basename(candidate)}`);
  }
  const realTarget = fs.realpathSync(candidate);
  if (!isPathInsideDir(realRendersDir, realTarget)) {
    throw new Error('Access denied: videoPath escapes renders/ directory.');
  }
  if (path.extname(realTarget).toLowerCase() !== '.mp4') {
    throw new Error('Only .mp4 rendered videos are supported for BGM remixing.');
  }
  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    throw new Error(`videoPath is not a file: ${path.basename(candidate)}`);
  }
  return realTarget;
}

/**
 * Safely load a companion `.storyboard.json` located next to a rendered `.mp4` inside `renders/`.
 * Tries `${fileName}.storyboard.json`, then `${stem}.storyboard.json`.
 * @param {string} realRendersDir
 * @param {string} sourcePath
 * @returns {{ path: string, data: object } | null}
 */
function loadCompanionStoryboard(realRendersDir, sourcePath) {
  const sourceDir = path.dirname(sourcePath);
  const fileName = path.basename(sourcePath);
  const stem = fileName.replace(/\.mp4$/i, '');
  const candidates = [
    path.join(sourceDir, `${fileName}.storyboard.json`),
    path.join(sourceDir, `${stem}.storyboard.json`),
  ];
  for (const cand of candidates) {
    try {
      if (!fs.existsSync(cand)) continue;
      const realCand = fs.realpathSync(cand);
      if (!isPathInsideDir(realRendersDir, realCand)) continue;
      const candDir = path.dirname(realCand);
      const expectedDir = process.platform === 'win32' ? sourceDir.toLowerCase() : sourceDir;
      const actualDir = process.platform === 'win32' ? candDir.toLowerCase() : candDir;
      if (actualDir !== expectedDir) continue;
      const stat = fs.statSync(realCand);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_STORYBOARD_JSON_BYTES) continue;
      const parsed = JSON.parse(fs.readFileSync(realCand, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return { path: realCand, data: parsed };
      }
    } catch {
      // Non-fatal: continue without malformed/unreadable storyboard.
    }
  }
  return null;
}

/**
 * Mix a built-in procedural BGM preset or local audio track under an MP4 video's audio stream.
 * Video frames are stream-copied (`-c:v copy`) for zero quality loss; audio gets fade-in/out,
 * optional sidechain ducking around gunshots/action SFX, and a lookahead peak limiter.
 *
 * @param {{
 *   videoPath: string,
 *   outputPath: string,
 *   bgm: string,
 *   workspaceRoot?: string,
 *   bgmVolume?: number,
 *   bgmFadeInSec?: number,
 *   bgmFadeOutSec?: number,
 *   bgmDucking?: boolean,
 *   ffmpegPath?: string,
 *   ffprobePath?: string,
 *   durationSec?: number,
 *   signal?: AbortSignal,
 * }} params
 */
export async function mixBgmIntoVideo({
  videoPath,
  outputPath,
  bgm,
  workspaceRoot = process.cwd(),
  bgmVolume = DEFAULT_BGM_VOLUME,
  bgmFadeInSec = DEFAULT_BGM_FADE_IN_SEC,
  bgmFadeOutSec = DEFAULT_BGM_FADE_OUT_SEC,
  bgmDucking = true,
  ffmpegPath,
  ffprobePath,
  durationSec,
  signal,
}) {
  if (signal?.aborted) throw createAbortError();
  const resolved = resolveBgmSelection(bgm, workspaceRoot);
  if (resolved.mode === 'none') {
    if (path.resolve(videoPath) !== path.resolve(outputPath)) {
      fs.copyFileSync(videoPath, outputPath);
    }
    return {
      applied: false,
      mode: 'none',
      id: 'none',
      name: 'none',
      volume: 0,
      ducking: false,
      outputPath: path.resolve(outputPath),
    };
  }

  if (resolved.mode === 'compose') {
    throw new Error('bgm="compose" must be synthesized first via composeOriginalBgm() + saveComposedBgm(), or use renderHighlightReel() / applyBgmToRenderedVideo().');
  }

  const bin = resolveFfmpegPath(ffmpegPath);
  const probeBin = resolveFfprobePath(ffprobePath, bin);
  const resolvedVideo = path.resolve(videoPath);
  const resolvedOut = path.resolve(outputPath);
  const probe = await probeVideo(resolvedVideo, probeBin);
  const rawDur = probe.durationSec > 0 ? probe.durationSec : Number(durationSec);
  const totalDur = Math.max(0.5, Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 1);
  const hasGameAudio = Boolean(probe.audio);

  const hasCustomVol = bgmVolume !== undefined && bgmVolume !== null && bgmVolume !== '';
  const volNum = hasCustomVol ? Number(bgmVolume) : DEFAULT_BGM_VOLUME;
  const safeVol = Number.isFinite(volNum) ? Math.max(0, Math.min(1, volNum)) : DEFAULT_BGM_VOLUME;
  const hasFadeIn = bgmFadeInSec !== undefined && bgmFadeInSec !== null && bgmFadeInSec !== '';
  const hasFadeOut = bgmFadeOutSec !== undefined && bgmFadeOutSec !== null && bgmFadeOutSec !== '';
  const fadeIn = Math.max(0, Math.min(totalDur * 0.4, hasFadeIn && Number.isFinite(Number(bgmFadeInSec)) ? Number(bgmFadeInSec) : DEFAULT_BGM_FADE_IN_SEC));
  const fadeOut = Math.max(0, Math.min(totalDur * 0.45, hasFadeOut && Number.isFinite(Number(bgmFadeOutSec)) ? Number(bgmFadeOutSec) : DEFAULT_BGM_FADE_OUT_SEC));
  const fadeOutStart = Math.max(0, totalDur - fadeOut);
  const useDucking = Boolean(bgmDucking) && hasGameAudio;

  /** @type {string[]} */
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', resolvedVideo];
  if (resolved.mode === 'file') {
    args.push('-stream_loop', '-1', '-i', resolved.path);
  } else {
    args.push(
      '-f', 'lavfi',
      '-i', `aevalsrc='${resolved.preset.expr}':s=48000:d=${totalDur.toFixed(3)}:c=stereo`,
    );
  }

  const bgmChain = [
    `[1:a]aresample=48000`,
    `aformat=sample_fmts=fltp:channel_layouts=stereo`,
    `atrim=0:${totalDur.toFixed(3)}`,
    `asetpts=PTS-STARTPTS`,
    resolved.mode === 'builtin' ? `lowpass=f=${resolved.preset.lowpassHz}` : null,
    `volume=${safeVol.toFixed(3)}`,
    fadeIn > 0 ? `afade=t=in:st=0:d=${fadeIn.toFixed(3)}` : null,
    fadeOut > 0 ? `afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOut.toFixed(3)}` : null,
  ].filter(Boolean).join(',') + '[bgm]';

  let filterComplex;
  if (!hasGameAudio) {
    filterComplex = `${bgmChain};[bgm]alimiter=limit=0.95[aout]`;
  } else if (useDucking) {
    filterComplex = [
      bgmChain,
      '[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=2[gmain][gsc]',
      '[bgm][gsc]sidechaincompress=threshold=0.05:ratio=4:attack=25:release=260[bgduck]',
      '[gmain][bgduck]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]',
    ].join(';');
  } else {
    filterComplex = [
      bgmChain,
      '[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[gmain]',
      '[gmain][bgm]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]',
    ].join(';');
  }

  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  const tempMixPath = path.join(
    path.dirname(resolvedOut),
    `.tmp-bgm-${crypto.randomBytes(4).toString('hex')}.mp4`,
  );

  args.push(
    '-filter_complex', filterComplex,
    '-map', '0:v:0',
    '-map', '[aout]',
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-ac', '2',
    '-shortest',
    '-movflags', '+faststart',
    tempMixPath,
  );

  try {
    await runFfmpeg(bin, args, { totalDurationSec: totalDur, signal });
    if (!fs.existsSync(tempMixPath) || fs.statSync(tempMixPath).size === 0) {
      throw new Error('FFmpeg BGM mix produced an empty output file');
    }
    await renameWithRetry(tempMixPath, resolvedOut);
    return {
      applied: true,
      mode: resolved.mode,
      id: resolved.id,
      name: resolved.name,
      ...(resolved.mode === 'file' ? { fileName: resolved.id, url: resolved.url } : {}),
      volume: safeVol,
      ducking: useDucking,
      outputPath: resolvedOut,
    };
  } catch (err) {
    safeUnlink(tempMixPath);
    throw err;
  }
}

/**
 * Remix an existing rendered `.mp4` strictly inside `<workspaceRoot>/renders/` with a
 * preset, local file, or original kill-synced `"compose"` BGM (lossless `-c:v copy`).
 *
 * @param {{
 *   videoPath: string,
 *   outputName?: string,
 *   bgm?: string | null,
 *   bgmStyle?: string,
 *   bgmBpm?: number,
 *   bgmKey?: string,
 *   bgmScale?: string,
 *   bgmSeed?: number | string,
 *   bgmTitle?: string,
 *   bgmVolume?: number,
 *   bgmDucking?: boolean,
 *   workspaceRoot?: string,
 *   ffmpegPath?: string,
 *   ffprobePath?: string,
 *   signal?: AbortSignal,
 * }} params
 */
export async function applyBgmToRenderedVideo({
  videoPath,
  outputName,
  bgm = 'compose',
  bgmStyle,
  bgmBpm,
  bgmKey,
  bgmScale,
  bgmSeed,
  bgmTitle,
  bgmVolume = DEFAULT_BGM_VOLUME,
  bgmDucking = true,
  workspaceRoot = process.cwd(),
  ffmpegPath,
  ffprobePath,
  signal,
} = {}) {
  if (signal?.aborted) throw createAbortError();
  const root = path.resolve(workspaceRoot);
  const sourcePath = resolveSafeRenderMp4Input(root, videoPath);
  const realRendersDir = fs.realpathSync(path.resolve(root, 'renders'));
  const resolvedBgm = resolveBgmSelection(bgm, root);
  const bin = resolveFfmpegPath(ffmpegPath);
  const probeBin = resolveFfprobePath(ffprobePath, bin);

  const sourceProbe = await probeVideo(sourcePath, probeBin);
  const sourceFileName = path.basename(sourcePath);
  const sourceStem = sourceFileName.replace(/\.mp4$/i, '');
  const companion = loadCompanionStoryboard(realRendersDir, sourcePath);

  const hasExplicitOutput = outputName !== undefined && outputName !== null && String(outputName).trim() !== '';
  const outputFileName = hasExplicitOutput
    ? sanitizeOutputFileName(outputName, `${sourceStem}_bgm`)
    : sanitizeOutputFileName(`${sourceStem}_bgm.mp4`, `${sourceStem}_bgm`);
  const outputPath = path.resolve(realRendersDir, outputFileName);
  if (!isPathInsideDir(realRendersDir, outputPath)) {
    throw new Error(`Resolved output path escapes renders directory: ${outputFileName}`);
  }

  const outputLockKey = process.platform === 'win32' ? outputPath.toLowerCase() : outputPath;
  if (activeOutputPaths.has(outputLockKey)) {
    throw new Error(`Another job is already writing "${outputFileName}". Wait for it to finish or choose a different outputName.`);
  }
  activeOutputPaths.add(outputLockKey);

  const tempDir = path.join(realRendersDir, `.tmp-apply-${crypto.randomBytes(4).toString('hex')}`);
  const tempMixedPath = path.join(tempDir, 'mixed.mp4');
  const tempStoryboardPath = path.join(tempDir, 'storyboard.json');
  fs.mkdirSync(tempDir, { recursive: true });

  let newlyComposedWavPath = null;
  let committedOutput = false;
  try {
    if (signal?.aborted) throw createAbortError();
    let bgmInfo;
    if (resolvedBgm.mode === 'compose') {
      const { composed, saved } = composeAndSaveBgm({
        workspaceRoot: root,
        storyboard: companion?.data || null,
        durationSec: sourceProbe.durationSec,
        bgmStyle,
        bgmBpm,
        bgmKey,
        bgmScale,
        bgmSeed,
        bgmTitle,
        fileNameHint: outputFileName,
      });
      newlyComposedWavPath = saved.path;
      const mixed = await mixBgmIntoVideo({
        videoPath: sourcePath,
        outputPath: tempMixedPath,
        bgm: saved.id,
        workspaceRoot: root,
        bgmVolume,
        bgmDucking,
        ffmpegPath: bin,
        ffprobePath: probeBin,
        durationSec: sourceProbe.durationSec,
        signal,
      });
      bgmInfo = {
        applied: mixed.applied,
        mode: 'compose',
        id: saved.id,
        name: composed.score?.title || saved.id,
        fileName: saved.id,
        url: saved.url,
        volume: mixed.volume,
        ducking: mixed.ducking,
        score: composed.score,
      };
    } else {
      const mixed = await mixBgmIntoVideo({
        videoPath: sourcePath,
        outputPath: tempMixedPath,
        bgm,
        workspaceRoot: root,
        bgmVolume,
        bgmDucking,
        ffmpegPath: bin,
        ffprobePath: probeBin,
        durationSec: sourceProbe.durationSec,
        signal,
      });
      bgmInfo = {
        applied: mixed.applied,
        mode: mixed.mode,
        id: mixed.id,
        name: mixed.name,
        ...(mixed.mode === 'file' ? { fileName: mixed.id, url: mixed.url } : {}),
        volume: mixed.volume,
        ducking: mixed.ducking,
      };
    }

    if (signal?.aborted) throw createAbortError();
    const probe = await probeVideo(tempMixedPath, probeBin);
    await renameWithRetry(tempMixedPath, outputPath);
    committedOutput = true;

    const outputUrl = `${MEDIA_URL_PREFIX}${encodeURIComponent(outputFileName)}`;
    const sizeBytes = probe?.sizeBytes ?? fs.statSync(outputPath).size;
    const durationSec = probe?.durationSec ?? sourceProbe.durationSec;

    let storyboardPath = null;
    if (companion?.data) {
      const targetStoryboardFileName = `${outputFileName}.storyboard.json`;
      const targetStoryboardPath = path.resolve(realRendersDir, targetStoryboardFileName);
      if (isPathInsideDir(realRendersDir, targetStoryboardPath)) {
        const updatedStoryboard = {
          ...companion.data,
          bgm: bgmInfo,
          remixedAt: new Date().toISOString(),
          remixedFrom: sourceFileName,
          output: {
            ...(companion.data.output && typeof companion.data.output === 'object' ? companion.data.output : {}),
            fileName: outputFileName,
            url: outputUrl,
            storyboardFileName: targetStoryboardFileName,
            storyboardUrl: `${MEDIA_URL_PREFIX}${encodeURIComponent(targetStoryboardFileName)}`,
            durationSec,
            sizeBytes,
            width: probe?.video?.width ?? sourceProbe.video?.width ?? 0,
            height: probe?.video?.height ?? sourceProbe.video?.height ?? 0,
            fps: probe?.video?.fps ?? sourceProbe.video?.fps ?? 0,
            bgm: bgmInfo,
          },
        };
        fs.writeFileSync(tempStoryboardPath, `${JSON.stringify(updatedStoryboard, null, 2)}\n`, 'utf8');
        await renameWithRetry(tempStoryboardPath, targetStoryboardPath);
        storyboardPath = targetStoryboardPath;
      }
    }

    return {
      ok: true,
      outputPath,
      outputFileName,
      outputUrl,
      sizeBytes,
      durationSec,
      bgm: bgmInfo,
      probe,
      storyboardPath,
    };
  } catch (err) {
    if (!committedOutput && newlyComposedWavPath) {
      safeUnlink(newlyComposedWavPath);
    }
    throw err;
  } finally {
    activeOutputPaths.delete(outputLockKey);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

/**
 * Determine whether highlight filters target high-tier 4K/5K/ACE rounds where
 * auto gap-splitting ensures all 4 or 5 kills are kept even across long rotations.
 * @param {{ minKills?: number, types?: string[] | string }} opts
 * @returns {boolean}
 */
function targetsHighMultiKill({ minKills = 1, types }) {
  if (Number(minKills) >= 4) return true;
  const list = typeof types === 'string'
    ? types.split(',').map((s) => s.trim().toUpperCase())
    : Array.isArray(types) ? types.map((s) => String(s).trim().toUpperCase()) : [];
  return list.some((t) => t === '4K' || t === '5K' || t === 'ACE');
}

/**
 * Orchestrate the full CS2 highlight reel pipeline:
 * `detectCsDemoEnv` -> `parseDemoSummary` -> `detectHighlights` -> clip rendering (`radar` or `hlae`)
 * -> `concatClips` -> optional `mixBgmIntoVideo` -> `extractThumbnail` -> `probeVideo` -> companion `<output>.storyboard.json`.
 *
 * When `engine === 'auto'`, selects `'hlae'` (real first-person CS2 3D POV) when CS2 + HLAE are available,
 * falling back to `'radar'` only when CS2 or HLAE is missing.
 * Cleans up the temporary clip directory in `finally`.
 *
 * @param {{
 *   demoPath: string,
 *   workspaceRoot?: string,
 *   engine?: 'radar' | 'hlae' | 'auto',
 *   player?: string,
 *   minKills?: number,
 *   types?: string[],
 *   maxClips?: number,
 *   width?: number,
 *   height?: number,
 *   fps?: number,
 *   outputName?: string,
 *   dryRun?: boolean,
 *   preRollSec?: number,
 *   postRollSec?: number,
 *   maxClipSec?: number,
 *   maxTotalSec?: number,
 *   splitGapSec?: number,
 *   bgm?: string | null,
 *   bgmStyle?: string,
 *   bgmBpm?: number,
 *   bgmKey?: string,
 *   bgmScale?: string,
 *   bgmSeed?: number | string,
 *   bgmTitle?: string,
 *   bgmMelodyNotes?: Array<string | number | null>,
 *   bgmChordProgression?: Array<string | number>,
 *   bgmVolume?: number,
 *   bgmFadeInSec?: number,
 *   bgmFadeOutSec?: number,
 *   bgmDucking?: boolean,
 *   clipIds?: string[],
 *   parsedDemo?: object,
 *   trustedPath?: boolean,
 *   onProgress?: (info: { stage: string, percent: number, message: string, clipIndex?: number, totalClips?: number, clipId?: string }) => void,
 *   signal?: AbortSignal,
 * }} params
 */
/**
 * Composite a video-only mini-radar MP4 into a corner of a rendered 3D HLAE clip.
 */
async function applyRadarPipOverlay({
  baseVideoPath,
  pipVideoPath,
  outputPath,
  position = 'bottom-left',
  size = 280,
  margin = 20,
  ffmpegPath,
  encoder,
  fps,
  quality = DEFAULT_QUALITY,
  durationSec = 0,
  signal,
}) {
  const safeSize = Math.max(160, Math.min(640, Math.round(size) & ~1));
  const m = Math.max(0, Math.min(120, Math.round(margin)));
  const overlayXY = position === 'top-left'
    ? `${m}:${m}`
    : position === 'top-right'
      ? `W-w-${m}:${m}`
      : position === 'bottom-right'
        ? `W-w-${m}:H-h-${m}`
        : `${m}:H-h-${m}`;
  const filterGraph = [
    `[1:v]scale=${safeSize}:${safeSize}:flags=lanczos,pad=${safeSize + 4}:${safeSize + 4}:2:2:color=0xe0a43b@0.85,format=yuva420p[pip]`,
    `[0:v][pip]overlay=${overlayXY}:eof_action=pass:format=auto,format=yuv420p[vout]`,
  ].join(';');
  const preferred = encoder || 'libx264';
  const candidates = preferred !== 'libx264' ? [preferred, 'libx264'] : ['libx264'];
  let lastErr = null;
  for (const cand of candidates) {
    try {
      await runFfmpeg(
        ffmpegPath,
        [
          '-y',
          '-i', baseVideoPath,
          '-i', pipVideoPath,
          '-filter_complex', filterGraph,
          '-map', '[vout]',
          '-map', '0:a?',
          ...buildEncodeArgs(cand, fps, quality),
          '-c:a', 'copy',
          '-movflags', '+faststart',
          outputPath,
        ],
        { totalDurationSec: durationSec, signal },
      );
      return { outputPath, encoderUsed: cand };
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      lastErr = err;
      safeUnlink(outputPath);
    }
  }
  throw lastErr || new Error('Failed to apply radar PiP overlay');
}

/**
 * Normalize `slowMo` option for FFmpeg post-process speed ramping.
 * @param {boolean | object | null | undefined} slowMo
 * @returns {{ factor: number, preSec: number, postSec: number, lastKillOnly: boolean } | null}
 */
function normalizeSlowMoOptions(slowMo) {
  if (!slowMo) return null;
  if (slowMo === true) {
    return { factor: 0.45, preSec: 0.45, postSec: 0.65, lastKillOnly: true };
  }
  if (typeof slowMo === 'object') {
    if (slowMo.enabled === false) return null;
    const rawFactor = Number(slowMo.factor);
    const rawPre = Number(slowMo.preSec);
    const rawPost = Number(slowMo.postSec);
    return {
      factor: Number.isFinite(rawFactor) ? Math.max(0.2, Math.min(0.9, rawFactor)) : 0.45,
      preSec: Number.isFinite(rawPre) ? Math.max(0.1, Math.min(2.0, rawPre)) : 0.45,
      postSec: Number.isFinite(rawPost) ? Math.max(0.1, Math.min(2.5, rawPost)) : 0.65,
      lastKillOnly: slowMo.lastKillOnly !== undefined ? Boolean(slowMo.lastKillOnly) : true,
    };
  }
  return null;
}

/**
 * Build a valid FFmpeg `atempo` filter chain for any playback speed in `[0.05, 100]`.
 * Each individual `atempo` stage strictly stays inside `[0.5, 2.0]`.
 * @param {number} speed
 * @returns {string}
 */
export function buildAtempoChain(speed) {
  let remaining = Math.max(0.05, Math.min(100, Number(speed) || 1));
  const stages = [];
  while (remaining < 0.5) {
    stages.push('atempo=0.5');
    remaining /= 0.5;
  }
  while (remaining > 2.0) {
    stages.push('atempo=2.0');
    remaining /= 2.0;
  }
  stages.push(`atempo=${remaining.toFixed(6)}`);
  return stages.join(',');
}

/**
 * Compute merged non-overlapping slow-motion windows in clip-local seconds.
 * @param {object} clip
 * @param {boolean | object | null | undefined} slowMo
 * @param {number} durationSec
 * @param {number} [tickrate=64]
 * @returns {Array<{ startSec: number, endSec: number, factor: number }>}
 */
export function computeSlowMoWindows(clip, slowMo, durationSec, tickrate = 64) {
  const cfg = normalizeSlowMoOptions(slowMo);
  const dur = Number(durationSec);
  const rate = Number(tickrate) > 0 ? Number(tickrate) : 64;
  if (!cfg || !Number.isFinite(dur) || dur <= 0.3 || !clip) return [];

  const startTick = Number(clip.startTick);
  const endTick = Number(clip.endTick);
  if (!Number.isFinite(startTick) || !Number.isFinite(endTick) || endTick <= startTick) return [];

  const rawTargets = Array.isArray(clip.kills) && clip.kills.length > 0
    ? clip.kills.map((k) => Number(k?.tick ?? k))
    : Array.isArray(clip.focusTicks)
      ? clip.focusTicks.map((t) => Number(t))
      : [];
  const validTargets = rawTargets
    .filter((t) => Number.isFinite(t) && t > startTick && t < endTick)
    .sort((a, b) => a - b);
  if (validTargets.length === 0) return [];

  const chosen = cfg.lastKillOnly ? [validTargets[validTargets.length - 1]] : validTargets;
  const rawWindows = chosen
    .map((tick) => {
      const centerSec = (tick - startTick) / rate;
      const winStart = Math.max(0.05, Math.min(dur - 0.1, centerSec - cfg.preSec));
      const winEnd = Math.max(winStart + 0.08, Math.min(dur - 0.05, centerSec + cfg.postSec));
      return { startSec: winStart, endSec: winEnd, factor: cfg.factor };
    })
    .filter((w) => w.endSec - w.startSec >= 0.08)
    .sort((a, b) => a.startSec - b.startSec);

  const merged = [];
  for (const w of rawWindows) {
    const prev = merged[merged.length - 1];
    if (prev && w.startSec <= prev.endSec + 0.08) {
      prev.endSec = Math.max(prev.endSec, w.endSec);
    } else {
      merged.push({
        startSec: Math.round(w.startSec * 1000) / 1000,
        endSec: Math.round(w.endSec * 1000) / 1000,
        factor: Math.round(w.factor * 1000) / 1000,
      });
    }
  }
  return merged;
}

/**
 * Apply true frame-accurate slow-motion segments via FFmpeg `trim`/`setpts` + `atrim`/`atempo`
 * while keeping constant CFR output fps and synchronized 48kHz stereo audio.
 */
export async function applySlowMoPostProcess({
  inputPath,
  outputPath,
  windows,
  ffmpegPath,
  ffprobePath,
  encoder,
  fps = DEFAULT_FPS,
  quality = DEFAULT_QUALITY,
  signal,
}) {
  if (!Array.isArray(windows) || windows.length === 0) {
    return { applied: false, outputPath: inputPath, durationSec: 0, encoderUsed: 'copy', windows: [] };
  }

  let probe = null;
  if (ffprobePath) {
    try {
      probe = await probeVideo(inputPath, ffprobePath);
    } catch {
      probe = null;
    }
  }
  const sourceDur = probe?.durationSec || 0;
  const hasAudio = probe ? Boolean(probe.audio) : true;
  const targetFps = Math.max(15, Math.min(120, Math.round(probe?.video?.fps || fps || DEFAULT_FPS)));

  // Build contiguous normal/slow segments covering [0, sourceDur].
  const segments = [];
  let cursor = 0;
  const sorted = [...windows].sort((a, b) => a.startSec - b.startSec);
  for (const w of sorted) {
    const ws = Math.max(cursor, Math.min(sourceDur > 0 ? sourceDur : w.startSec, w.startSec));
    const we = sourceDur > 0 ? Math.min(sourceDur, w.endSec) : w.endSec;
    if (ws - cursor >= 0.04) {
      segments.push({ startSec: cursor, endSec: ws, factor: 1 });
    }
    if (we - ws >= 0.08) {
      segments.push({ startSec: ws, endSec: we, factor: w.factor });
      cursor = we;
    }
  }
  if (sourceDur > 0 && sourceDur - cursor >= 0.04) {
    segments.push({ startSec: cursor, endSec: sourceDur, factor: 1 });
  } else if (sourceDur === 0 && sorted.length > 0) {
    // Unknown duration: keep tail unbounded.
    segments.push({ startSec: cursor, endSec: null, factor: 1 });
  }

  if (segments.every((s) => s.factor >= 0.999)) {
    return { applied: false, outputPath: inputPath, durationSec: sourceDur, encoderUsed: 'copy', windows: [] };
  }

  const expectedDur = segments.reduce((sum, s) => {
    if (s.endSec === null) return sum;
    return sum + (s.endSec - s.startSec) / s.factor;
  }, 0);

  const filterParts = [];
  const concatInputs = [];
  for (let i = 0; i < segments.length; i += 1) {
    const s = segments[i];
    const startStr = s.startSec.toFixed(3);
    const endPart = s.endSec !== null ? `:end=${s.endSec.toFixed(3)}` : '';
    const isSlow = s.factor < 0.999;
    const ptsExpr = isSlow
      ? `(PTS-STARTPTS)*${(1 / s.factor).toFixed(6)}`
      : 'PTS-STARTPTS';
    filterParts.push(
      `[0:v]trim=start=${startStr}${endPart},setpts=${ptsExpr},fps=${targetFps},settb=AVTB,format=yuv420p[sv${i}]`,
    );
    if (hasAudio) {
      const tempoPart = isSlow ? `,${buildAtempoChain(s.factor)}` : '';
      filterParts.push(
        `[0:a]atrim=start=${startStr}${endPart},asetpts=PTS-STARTPTS${tempoPart},aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[sa${i}]`,
      );
      concatInputs.push(`[sv${i}][sa${i}]`);
    } else {
      concatInputs.push(`[sv${i}]`);
    }
  }
  filterParts.push(
    `${concatInputs.join('')}concat=n=${segments.length}:v=1:a=${hasAudio ? 1 : 0}${hasAudio ? '[vout][aout]' : '[vout]'}`,
  );
  const filterGraph = filterParts.join(';');

  const preferred = encoder || 'libx264';
  const candidates = preferred !== 'libx264' ? [preferred, 'libx264'] : ['libx264'];
  let lastErr = null;
  for (const cand of candidates) {
    try {
      const args = [
        '-y',
        '-i', inputPath,
        '-filter_complex', filterGraph,
        '-map', '[vout]',
        ...(hasAudio ? ['-map', '[aout]'] : []),
        ...buildEncodeArgs(cand, targetFps, quality),
        ...(hasAudio ? ['-c:a', 'aac', '-aac_coder', 'twoloop', '-b:a', '192k', '-ar', '48000', '-ac', '2'] : ['-an']),
        '-movflags', '+faststart',
        outputPath,
      ];
      await runFfmpeg(ffmpegPath, args, { totalDurationSec: expectedDur, signal });
      let finalDur = expectedDur;
      if (ffprobePath) {
        try {
          finalDur = (await probeVideo(outputPath, ffprobePath)).durationSec;
        } catch {
          // Keep estimated duration.
        }
      }
      return {
        applied: true,
        outputPath,
        durationSec: Math.round(finalDur * 1000) / 1000,
        encoderUsed: cand,
        windows: sorted,
      };
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      lastErr = err;
      safeUnlink(outputPath);
    }
  }
  throw lastErr || new Error('Slow-motion FFmpeg post-process failed');
}

/**
 * Build a clean UTF-8 ASS title card file (handles CJK names safely on Windows via libass).
 * Positioned near the upper band (`0.15` / `0.23`) so it never covers the crosshair or weapon.
 */
function buildTitleCardAss({ width, height, title, subtitle, durationSec = 2.2 }) {
  const safeDur = Math.max(0.8, Math.min(5.0, Number(durationSec) || 2.2));
  const titleSize = Math.max(28, Math.round(height * 0.058));
  const subSize = Math.max(17, Math.round(height * 0.028));
  const endTs = formatAssTimestamp(safeDur);
  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: QTitle,Microsoft YaHei,${titleSize},&H00FFFFFF,&H000000FF,&H400C1017,&H900C1017,-1,0,0,0,100,100,2,0,1,4,2,5,40,40,40,1`,
    `Style: QSub,Microsoft YaHei,${subSize},&H003BA4E0,&H000000FF,&H400C1017,&H900C1017,0,0,0,0,100,100,1,0,1,2,1,5,40,40,40,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    `Dialogue: 1,0:00:00.00,${endTs},QTitle,,0,0,0,,{\\fad(220,420)\\pos(${Math.round(width / 2)},${Math.round(height * 0.15)})}${escapeAssTextSimple(title)}`,
  ];
  if (subtitle) {
    lines.push(
      `Dialogue: 1,0:00:00.00,${endTs},QSub,,0,0,0,,{\\fad(260,420)\\pos(${Math.round(width / 2)},${Math.round(height * 0.23)})}${escapeAssTextSimple(subtitle)}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Optionally apply intro title card and/or 9:16 vertical export (blur-bg or center crop).
 */
async function applyTitleCardAndAspect({
  inputPath,
  outputPath,
  workDir,
  titleCard = false,
  aspect = '16:9',
  verticalMode = 'blur',
  mapName = '',
  scoreText = '',
  playerName = '',
  mode = 'highlights',
  inWidth = DEFAULT_WIDTH,
  inHeight = DEFAULT_HEIGHT,
  ffmpegPath,
  encoder,
  fps = DEFAULT_FPS,
  quality = DEFAULT_QUALITY,
  durationSec = 0,
  signal,
}) {
  const safeAspect = normalizeAspect(aspect);
  const needsVertical = safeAspect === '9:16';
  const hasTitle = Boolean(titleCard);
  if (!needsVertical && !hasTitle) {
    return { applied: false, outputPath: inputPath, width: inWidth, height: inHeight, encoderUsed: 'copy' };
  }

  const outW = needsVertical ? (inHeight >= 900 ? 1080 : 720) : (inWidth & ~1);
  const outH = needsVertical ? (inHeight >= 900 ? 1920 : 1280) : (inHeight & ~1);
  const safeVMode = normalizeVerticalMode(verticalMode);

  let assFileName = null;
  if (hasTitle) {
    const cfg = typeof titleCard === 'object' ? titleCard : {};
    const defaultTitle = cfg.title || `${mapName ? mapName.replace(/^de_/i, '').toUpperCase() : 'CS2'} · ${mode === 'lowlights' ? 'LOWLIGHTS' : 'HIGHLIGHTS'}`;
    const defaultSub = cfg.subtitle || [playerName || null, scoreText || null].filter(Boolean).join(' · ');
    const cardDur = cfg.durationSec ?? 2.2;
    assFileName = `title_${crypto.randomBytes(3).toString('hex')}.ass`;
    fs.writeFileSync(
      path.join(workDir, assFileName),
      buildTitleCardAss({ width: outW, height: outH, title: defaultTitle, subtitle: defaultSub, durationSec: cardDur }),
      'utf8',
    );
  }

  const filterParts = [];
  if (needsVertical) {
    if (safeVMode === 'crop') {
      filterParts.push(`[0:v]scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${outW}:${outH},setsar=1[vbase]`);
    } else {
      filterParts.push(
        `[0:v]split=2[bg][fg]`,
        `[bg]scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${outW}:${outH},boxblur=20:5,eq=brightness=-0.12[vbg]`,
        `[fg]scale=${outW}:-2:flags=lanczos[vfg]`,
        `[vbg][vfg]overlay=(W-w)/2:(H-h)/2,setsar=1[vbase]`,
      );
    }
  } else {
    filterParts.push('[0:v]null[vbase]');
  }
  if (assFileName) {
    filterParts.push(`[vbase]ass=${assFileName},format=yuv420p[vout]`);
  } else {
    filterParts.push('[vbase]format=yuv420p[vout]');
  }

  const filterGraph = filterParts.join(';');
  const preferred = encoder || 'libx264';
  const candidates = preferred !== 'libx264' ? [preferred, 'libx264'] : ['libx264'];
  let lastErr = null;
  try {
    for (const cand of candidates) {
      try {
        await runFfmpeg(
          ffmpegPath,
          [
            '-y',
            '-i', inputPath,
            '-filter_complex', filterGraph,
            '-map', '[vout]',
            '-map', '0:a?',
            ...buildEncodeArgs(cand, fps, quality),
            '-c:a', 'copy',
            '-movflags', '+faststart',
            outputPath,
          ],
          { totalDurationSec: durationSec, cwd: workDir, signal },
        );
        return { applied: true, outputPath, width: outW, height: outH, encoderUsed: cand };
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        lastErr = err;
        safeUnlink(outputPath);
      }
    }
    throw lastErr || new Error('Title card / aspect conversion failed');
  } finally {
    if (assFileName) safeUnlink(path.join(workDir, assFileName));
  }
}

export async function renderHighlightReel({
  demoPath,
  workspaceRoot = process.cwd(),
  engine = 'auto',
  mode = 'highlights',
  player,
  minKills = 1,
  types,
  maxClips = 6,
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  fps = DEFAULT_FPS,
  quality = DEFAULT_QUALITY,
  slowMo = false,
  radarPip = false,
  transition = 'none',
  titleCard = false,
  aspect = '16:9',
  verticalMode = 'blur',
  outputName,
  dryRun = false,
  preRollSec = 4,
  postRollSec = 3,
  maxClipSec,
  maxTotalSec,
  splitGapSec,
  bgm = 'none',
  bgmStyle,
  bgmBpm,
  bgmKey,
  bgmScale,
  bgmSeed,
  bgmTitle,
  bgmMelodyNotes,
  bgmChordProgression,
  bgmVolume = DEFAULT_BGM_VOLUME,
  bgmFadeInSec = DEFAULT_BGM_FADE_IN_SEC,
  bgmFadeOutSec = DEFAULT_BGM_FADE_OUT_SEC,
  bgmDucking = true,
  clipIds,
  parsedDemo: preParsedDemo,
  trustedPath = false,
  onProgress,
  signal,
}) {
  if (signal?.aborted) throw createAbortError();

  const root = path.resolve(workspaceRoot);
  const rawEngine = String(engine || 'auto').trim().toLowerCase();
  if (rawEngine !== 'radar' && rawEngine !== 'hlae' && rawEngine !== 'auto') {
    throw new Error(`Unsupported render engine "${engine}". Use "hlae", "radar", or "auto".`);
  }
  const safeMode = String(mode || 'highlights').trim().toLowerCase() === 'lowlights' ? 'lowlights' : 'highlights';
  const safeQuality = normalizeQuality(quality);
  const safeTransition = normalizeTransition(transition);
  const safeAspect = normalizeAspect(aspect);
  const safeVerticalMode = normalizeVerticalMode(verticalMode);
  const safeRadarPip = normalizeRadarPipOptions(radarPip);

  const safeWidth = Math.min(3840, Math.max(320, Math.round(Number(width) || DEFAULT_WIDTH) & ~1));
  const safeHeight = Math.min(2160, Math.max(240, Math.round(Number(height) || DEFAULT_HEIGHT) & ~1));
  const safeFps = Math.max(10, Math.min(120, Math.round(Number(fps) || DEFAULT_FPS)));

  const emit = (stage, percent, message, extra = {}) => {
    if (typeof onProgress === 'function') {
      onProgress({
        stage,
        percent: Math.max(0, Math.min(100, Math.round(percent))),
        message,
        ...extra,
      });
    }
  };

  emit('env', 2, 'Checking CS2 demo environment...');
  const env = detectCsDemoEnv({ workspaceRoot: root });
  const resolvedEngine = rawEngine === 'auto'
    ? ((env.cs2?.available && env.hlae?.available) ? 'hlae' : 'radar')
    : rawEngine;
  const encoder = pickBestEncoder(env);
  const resolvedDemoPath = resolveDemoInputPath(demoPath, root, { trustedPath });
  const demoName = path.basename(resolvedDemoPath);

  if (signal?.aborted) throw createAbortError();
  emit('parse', 6, `Parsing ${demoName}...`);
  const parsedDemo = preParsedDemo || parseDemoSummary(resolvedDemoPath);
  const mapName = parsedDemo?.header?.mapName || 'unknown';
  const tickrate = Number(parsedDemo?.header?.tickrate) > 0 ? Number(parsedDemo.header.tickrate) : 64;

  // Best-effort SQLite demo metadata index warmup (never blocks rendering).
  try {
    const stat = fs.statSync(resolvedDemoPath);
    upsertDemoMeta(
      { path: resolvedDemoPath, name: demoName, size: stat.size, mtimeMs: stat.mtimeMs, source: 'workspace' },
      parsedDemo,
      { workspaceRoot: root },
    );
  } catch {
    // Non-fatal cache warmup failure.
  }

  const resolvedBgm = resolveBgmSelection(bgm, root);
  const safeBgmVolume = (() => {
    if (bgmVolume === undefined || bgmVolume === null || bgmVolume === '') return DEFAULT_BGM_VOLUME;
    const n = Number(bgmVolume);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : DEFAULT_BGM_VOLUME;
  })();
  const hasExplicitSplitGap = splitGapSec !== undefined && splitGapSec !== null && splitGapSec !== '';
  const effectiveSplitGapSec = hasExplicitSplitGap
    ? (Number.isFinite(Number(splitGapSec)) ? Math.max(0, Number(splitGapSec)) : 0)
    : safeMode === 'highlights' && targetsHighMultiKill({ minKills, types }) ? 12 : 0;

  if (signal?.aborted) throw createAbortError();
  emit('highlights', 12, safeMode === 'lowlights' ? 'Detecting lowlight fails...' : 'Detecting highlight moments...');
  const hasExplicitClipIds = Array.isArray(clipIds) && clipIds.length > 0;
  const highlightOpts = {
    mode: safeMode,
    player,
    minKills: safeMode === 'lowlights' ? 0 : minKills,
    types,
    maxClips: hasExplicitClipIds ? Math.max(Number(maxClips) || 6, 50) : maxClips,
    preRollSec,
    postRollSec,
    ...(effectiveSplitGapSec > 0 ? { splitGapSec: effectiveSplitGapSec } : {}),
    ...(maxClipSec !== undefined && maxClipSec !== null ? { maxClipSec } : {}),
    ...(maxTotalSec !== undefined && maxTotalSec !== null ? { maxTotalSec } : {}),
  };
  let highlights = detectHighlights(parsedDemo, highlightOpts);

  if (Array.isArray(clipIds) && clipIds.length > 0) {
    const wanted = new Set(clipIds.map((id) => String(id)));
    const filtered = highlights.clips.filter((c) => wanted.has(String(c.id)));
    if (filtered.length === 0) {
      throw new Error(`None of the requested clipIds (${clipIds.join(', ')}) matched detected highlights.`);
    }
    highlights = {
      clips: filtered,
      summary: {
        totalCandidates: highlights.summary.totalCandidates,
        selectedCount: filtered.length,
        totalDurationSec: Math.round(filtered.reduce((s, c) => s + (c.durationSec || 0), 0) * 100) / 100,
      },
    };
  }

  if (highlights.clips.length === 0) {
    const filterDesc = [
      player ? `player="${player}"` : null,
      minKills > 1 ? `minKills=${minKills}` : null,
      Array.isArray(types) && types.length > 0 ? `types=${types.join(',')}` : null,
    ].filter(Boolean).join(', ');
    throw new Error(`No highlights found in ${demoName}${filterDesc ? ` (${filterDesc})` : ''}.`);
  }

  const storyboard = buildStoryboard(parsedDemo, highlights);
  const rendersDir = path.join(root, 'renders');

  /** Expand split multi-gap clips (e.g. wide 4K/5K rounds) into sequential render units. */
  const renderUnits = [];
  for (const clip of highlights.clips) {
    if (Array.isArray(clip.segments) && clip.segments.length > 1) {
      for (const seg of clip.segments) {
        renderUnits.push({
          parentClip: clip,
          unitClip: {
            ...clip,
            id: `${clip.id}_p${seg.index}`,
            title: `${clip.title} (${seg.index}/${seg.total})`,
            startTick: seg.startTick,
            endTick: seg.endTick,
            startSec: seg.startSec,
            endSec: seg.endSec,
            durationSec: seg.durationSec,
            focusTicks: seg.focusTicks,
            kills: seg.kills,
          },
        });
      }
    } else {
      renderUnits.push({ parentClip: clip, unitClip: clip });
    }
  }

  if (dryRun) {
    let hlaePlan = null;
    if (resolvedEngine === 'hlae') {
      hlaePlan = await renderHlaeHighlightReel({
        env,
        demoPath: resolvedDemoPath,
        clips: renderUnits.map((u) => u.unitClip),
        outputDir: rendersDir,
        width: safeWidth,
        height: safeHeight,
        fps: safeFps,
        encoder,
        quality: safeQuality,
        // True slow-motion is applied via FFmpeg post-process (setpts/atempo),
        // because HLAE mirv_streams record fps captures by demo game time.
        slowMo: false,
        tickrate,
        dryRun: true,
        signal,
      });
    }
    const slowMoPlan = normalizeSlowMoOptions(slowMo)
      ? renderUnits.map((u) => ({
          clipId: u.unitClip.id,
          windows: computeSlowMoWindows(
            u.unitClip,
            slowMo,
            u.unitClip.durationSec || (u.unitClip.endTick - u.unitClip.startTick) / tickrate,
            tickrate,
          ),
        }))
      : [];
    emit('plan', 100, `Dry-run plan ready (${highlights.clips.length} clips, ${renderUnits.length} segments, ${resolvedEngine})`);
    return {
      dryRun: true,
      engine: resolvedEngine,
      mode: safeMode,
      demoPath: resolvedDemoPath,
      demoName,
      mapName,
      player: player || null,
      encoder,
      quality: safeQuality,
      slowMo: Boolean(slowMo),
      slowMoMode: slowMo ? 'ffmpeg-postprocess' : 'none',
      ...(slowMoPlan.length > 0 ? { slowMoPlan } : {}),
      radarPip: safeRadarPip,
      transition: safeTransition,
      titleCard: Boolean(titleCard),
      aspect: safeAspect,
      verticalMode: safeVerticalMode,
      width: safeWidth,
      height: safeHeight,
      fps: safeFps,
      splitGapSec: effectiveSplitGapSec,
      bgm: resolvedBgm.mode === 'none'
        ? { mode: 'none', id: 'none', name: 'none', volume: 0, ducking: false }
        : resolvedBgm.mode === 'compose'
          ? {
              mode: 'compose',
              id: 'compose',
              name: 'AI 原创编曲',
              style: (typeof bgmStyle === 'string' && bgmStyle.trim()) ? bgmStyle.trim().toLowerCase() : 'auto',
              ...(bgmBpm !== undefined && bgmBpm !== null && bgmBpm !== '' && Number.isFinite(Number(bgmBpm))
                ? { bpm: Math.max(70, Math.min(180, Math.round(Number(bgmBpm)))) }
                : {}),
              ...(typeof bgmKey === 'string' && bgmKey.trim() ? { key: bgmKey.trim() } : {}),
              ...(typeof bgmScale === 'string' && bgmScale.trim() ? { scale: bgmScale.trim().toLowerCase() } : {}),
              volume: safeBgmVolume,
              ducking: Boolean(bgmDucking),
            }
          : { mode: resolvedBgm.mode, id: resolvedBgm.id, name: resolvedBgm.name, volume: safeBgmVolume, ducking: Boolean(bgmDucking) },
      highlights,
      storyboard,
      clips: highlights.clips,
      ...(hlaePlan ? { hlaePlan } : {}),
    };
  }

  // Validate required runtime binaries before creating temp folders.
  if (!env.ffmpeg?.available || !env.ffmpeg.path) {
    throw new Error('FFmpeg is not available. Place portable FFmpeg under tools-bin/ffmpeg/bin/ or set FFMPEG_PATH.');
  }
  if (resolvedEngine === 'hlae') {
    if (!env.cs2?.available || !env.cs2.path) {
      throw new Error('CS2 (cs2.exe) was not found. Install CS2 or set CS2_PATH.');
    }
    if (!env.hlae?.available || !env.hlae.path || !env.hlae.hookDllPath) {
      throw new Error('HLAE (HLAE.exe + AfxHookSource2.dll) is not available under tools-bin/hlae/.');
    }
    if (isCs2Running()) {
      throw new Error('CS2 (cs2.exe) is currently running. Close CS2 before starting an HLAE render so your match is not interrupted.');
    }
  }

  const defaultBase = `${mapName}_${player ? player : 'all'}_${resolvedEngine}_${timestampTag()}`;
  const outputFileName = sanitizeOutputFileName(outputName, defaultBase);
  const outputPath = path.resolve(rendersDir, outputFileName);
  const outRel = path.relative(rendersDir, outputPath);
  if (!outRel || outRel.startsWith('..') || path.isAbsolute(outRel)) {
    throw new Error(`Resolved output path escapes renders directory: ${outputFileName}`);
  }

  const stemName = outputFileName.replace(/\.mp4$/i, '');
  const thumbnailFileName = `${stemName}.jpg`;
  const thumbnailPath = path.resolve(rendersDir, thumbnailFileName);
  const storyboardFileName = `${outputFileName}.storyboard.json`;
  const storyboardPath = path.resolve(rendersDir, storyboardFileName);

  const outputLockKey = process.platform === 'win32' ? outputPath.toLowerCase() : outputPath;
  if (activeOutputPaths.has(outputLockKey)) {
    throw new Error(`Another render is already writing "${outputFileName}". Wait for it to finish or choose a different outputName.`);
  }
  activeOutputPaths.add(outputLockKey);

  fs.mkdirSync(rendersDir, { recursive: true });
  const jobNonce = crypto.randomBytes(4).toString('hex');
  const tempDir = path.join(rendersDir, `.tmp-reel-${jobNonce}`);
  const tempThumbPath = path.join(tempDir, 'thumb.jpg');
  const tempStoryboardPath = path.join(tempDir, 'storyboard.json');
  fs.mkdirSync(tempDir, { recursive: true });

  const clipPaths = [];
  const renderedClips = [];
  let wroteFinalMp4 = false;
  let wroteFinalThumb = false;
  let wroteFinalStoryboard = false;
  let newlyComposedWavPath = null;
  const mapMeta = getMapMeta(mapName);
  const needRadarAsset = resolvedEngine === 'radar' || Boolean(safeRadarPip);
  const radarAsset = needRadarAsset
    ? resolveRadarImage(mapMeta.name, { workspaceRoot: root, cs2Dir: env.cs2?.dir || null })
    : { path: null, hasImage: false };

  try {
    const totalClips = renderUnits.length;
    const renderSpan = 68; // progress 14% -> 82%

    for (let i = 0; i < totalClips; i += 1) {
      if (signal?.aborted) throw createAbortError();
      const { unitClip: clip } = renderUnits[i];
      const clipLabel = `[${i + 1}/${totalClips}] ${clip.title || clip.id}`;
      const basePct = 14 + (i / totalClips) * renderSpan;
      const clipSpan = renderSpan / totalClips;
      const clipFileName = `clip_${String(i + 1).padStart(2, '0')}_${String(clip.id).replace(/[^a-zA-Z0-9_-]/g, '_')}.mp4`;
      const clipPath = path.join(tempDir, clipFileName);

      emit('render', basePct, `Rendering ${clipLabel}...`, {
        clipIndex: i,
        totalClips,
        clipId: clip.id,
      });

      let clipResult;
      const slowMoEnabled = Boolean(normalizeSlowMoOptions(slowMo));
      const baseClipPath = slowMoEnabled ? path.join(tempDir, `preslow_${clipFileName}`) : clipPath;
      if (resolvedEngine === 'radar') {
        const ticksData = extractClipTicks(resolvedDemoPath, {
          startTick: clip.startTick,
          endTick: clip.endTick,
          tickStep: 2,
        });
        clipResult = await renderRadarClip({
          demoPath: resolvedDemoPath,
          parsedDemo,
          clip,
          ticksData,
          mapMeta,
          radarImagePath: radarAsset.hasImage ? radarAsset.path : null,
          lowerRadarImagePath: radarAsset.lowerPath ?? null,
          ffmpegPath: env.ffmpeg.path,
          encoder,
          quality: safeQuality,
          outputPath: baseClipPath,
          width: safeWidth,
          height: safeHeight,
          fps: safeFps,
          onProgress: (info) => {
            const pct = basePct + ((info?.percent || 0) / 100) * (slowMoEnabled ? clipSpan * 0.85 : clipSpan);
            emit('render', pct, `Rendering ${clipLabel} (${info?.percent || 0}%)`, {
              clipIndex: i,
              totalClips,
              clipId: clip.id,
            });
          },
          signal,
        });
      } else {
        const rawClipPath = safeRadarPip ? path.join(tempDir, `raw_${clipFileName}`) : baseClipPath;
        clipResult = await renderHlaeClip({
          env,
          demoPath: resolvedDemoPath,
          clip,
          outputPath: rawClipPath,
          width: safeWidth,
          height: safeHeight,
          fps: safeFps,
          encoder,
          quality: safeQuality,
          // Keep demo_timescale at 1 during capture; true slow-motion runs via FFmpeg below.
          slowMo: false,
          tickrate,
          onProgress: (info) => {
            const ratio = safeRadarPip && slowMoEnabled ? 0.72 : safeRadarPip ? 0.84 : slowMoEnabled ? 0.84 : 1;
            const pct = basePct + ((info?.percent || 0) / 100) * (clipSpan * ratio);
            emit('render', pct, info?.message || `Recording ${clipLabel}...`, {
              clipIndex: i,
              totalClips,
              clipId: clip.id,
            });
          },
          signal,
          dryRun: false,
        });
        if (safeRadarPip) {
          emit('render', basePct + clipSpan * (slowMoEnabled ? 0.76 : 0.88), `Adding mini-radar PiP to ${clipLabel}...`, {
            clipIndex: i,
            totalClips,
            clipId: clip.id,
          });
          const pipPath = path.join(tempDir, `pip_${clipFileName}`);
          const pipTicks = extractClipTicks(resolvedDemoPath, {
            startTick: clip.startTick,
            endTick: clip.endTick,
            tickStep: 2,
          });
          await renderMiniRadarClip({
            demoPath: resolvedDemoPath,
            parsedDemo,
            clip,
            ticksData: pipTicks,
            mapMeta,
            radarImagePath: radarAsset.hasImage ? radarAsset.path : null,
            lowerRadarImagePath: radarAsset.lowerPath ?? null,
            ffmpegPath: env.ffmpeg.path,
            encoder,
            quality: safeQuality,
            outputPath: pipPath,
            size: safeRadarPip.size,
            fps: safeFps,
            signal,
          });
          await applyRadarPipOverlay({
            baseVideoPath: rawClipPath,
            pipVideoPath: pipPath,
            outputPath: baseClipPath,
            position: safeRadarPip.position,
            size: safeRadarPip.size,
            margin: safeRadarPip.margin,
            ffmpegPath: env.ffmpeg.path,
            encoder,
            fps: safeFps,
            quality: safeQuality,
            durationSec: clipResult.durationSec ?? clip.durationSec,
            signal,
          });
          safeUnlink(rawClipPath);
          safeUnlink(pipPath);
        }
      }

      let appliedSlowMoWindows = [];
      if (slowMoEnabled) {
        const probeBeforeSlow = env.ffprobe?.available && env.ffprobe.path
          ? await probeVideo(baseClipPath, env.ffprobe.path).catch(() => null)
          : null;
        const clipDurBeforeSlow = probeBeforeSlow?.durationSec || clipResult.durationSec || clip.durationSec;
        const windows = computeSlowMoWindows(clip, slowMo, clipDurBeforeSlow, tickrate);
        if (windows.length > 0) {
          emit('render', basePct + clipSpan * 0.90, `Applying FFmpeg slow-motion (${windows.length} window${windows.length > 1 ? 's' : ''}) to ${clipLabel}...`, {
            clipIndex: i,
            totalClips,
            clipId: clip.id,
          });
          const slowRes = await applySlowMoPostProcess({
            inputPath: baseClipPath,
            outputPath: clipPath,
            windows,
            ffmpegPath: env.ffmpeg.path,
            ffprobePath: env.ffprobe?.path || undefined,
            encoder,
            fps: safeFps,
            quality: safeQuality,
            signal,
          });
          if (slowRes.applied) {
            clipResult = { ...clipResult, durationSec: slowRes.durationSec };
            appliedSlowMoWindows = slowRes.windows;
            safeUnlink(baseClipPath);
          } else {
            await renameWithRetry(baseClipPath, clipPath);
          }
        } else {
          await renameWithRetry(baseClipPath, clipPath);
        }
      }

      clipPaths.push(clipPath);
      const isSplitPart = Array.isArray(renderUnits[i].parentClip?.segments) && renderUnits[i].parentClip.segments.length > 1;
      renderedClips.push({
        id: clip.id,
        parentClipId: renderUnits[i].parentClip.id,
        ...(isSplitPart
          ? {
              segmentIndex: Number(String(clip.id).match(/_p(\d+)$/)?.[1] || i + 1),
              segmentTotal: renderUnits[i].parentClip.segments.length,
              segmentKillCount: Array.isArray(clip.kills) ? clip.kills.length : 0,
            }
          : {}),
        rank: clip.rank,
        roundNum: clip.roundNum,
        playerName: clip.playerName,
        title: clip.title,
        tags: clip.tags,
        score: clip.score,
        killCount: renderUnits[i].parentClip.killCount,
        durationSec: clipResult.durationSec ?? clip.durationSec,
        ...(appliedSlowMoWindows.length > 0 ? { slowMoWindows: appliedSlowMoWindows } : {}),
        engine: clipResult.engine || resolvedEngine,
        encoderUsed: clipResult.encoderUsed || clipResult.encoder || encoder,
      });
    }

    if (signal?.aborted) throw createAbortError();
    const tempConcatPath = path.join(tempDir, 'concat.mp4');
    const tempFinalPath = path.join(tempDir, 'final.mp4');
    emit('concat', 84, `Stitching ${clipPaths.length} clip${clipPaths.length > 1 ? 's' : ''} into ${outputFileName}...`);
    const concatResult = await concatClips(clipPaths, tempConcatPath, {
      ffmpegPath: env.ffmpeg.path,
      ffprobePath: env.ffprobe?.path || undefined,
      encoder,
      quality: safeQuality,
      transition: safeTransition,
      onProgress: (p) => {
        emit('concat', 84 + ((p?.percent || 0) / 100) * 6, `Stitching MP4 (${p?.percent || 0}%)...`);
      },
      signal,
    });

    let postProcessedPath = tempConcatPath;
    let finalWidth = safeWidth;
    let finalHeight = safeHeight;
    if (titleCard || safeAspect === '9:16') {
      if (signal?.aborted) throw createAbortError();
      emit('postprocess', 90, safeAspect === '9:16' ? 'Applying title card / 9:16 vertical layout...' : 'Applying intro title card...');
      const tempPostPath = path.join(tempDir, 'post.mp4');
      const scoreText = `${parsedDemo?.stats?.ctScore ?? 0}:${parsedDemo?.stats?.tScore ?? 0}`;
      const pp = await applyTitleCardAndAspect({
        inputPath: tempConcatPath,
        outputPath: tempPostPath,
        workDir: tempDir,
        titleCard,
        aspect: safeAspect,
        verticalMode: safeVerticalMode,
        mapName,
        scoreText,
        playerName: player || highlights.clips[0]?.playerName || '',
        mode: safeMode,
        inWidth: safeWidth,
        inHeight: safeHeight,
        ffmpegPath: env.ffmpeg.path,
        encoder,
        fps: safeFps,
        quality: safeQuality,
        durationSec: concatResult.durationSec,
        signal,
      });
      if (pp.applied) {
        postProcessedPath = pp.outputPath;
        finalWidth = pp.width;
        finalHeight = pp.height;
      }
    }

    let bgmInfo = { applied: false, mode: 'none', id: 'none', name: 'none', volume: 0, ducking: false };
    let stagedMp4Path = postProcessedPath;
    if (resolvedBgm.mode === 'compose') {
      if (signal?.aborted) throw createAbortError();
      emit('bgm', 92, 'Composing original kill-synced BGM...');
      const { composed, saved } = composeAndSaveBgm({
        workspaceRoot: root,
        storyboard,
        durationSec: concatResult.durationSec > 0 ? concatResult.durationSec : undefined,
        bgmStyle,
        bgmBpm,
        bgmKey,
        bgmScale,
        bgmSeed,
        bgmTitle,
        bgmMelodyNotes,
        bgmChordProgression,
        fileNameHint: stemName,
      });
      newlyComposedWavPath = saved.path;
      if (signal?.aborted) throw createAbortError();
      emit('bgm', 94, `Mixing BGM (${composed.score?.title || saved.id})...`);
      const mixed = await mixBgmIntoVideo({
        videoPath: postProcessedPath,
        outputPath: tempFinalPath,
        bgm: saved.id,
        workspaceRoot: root,
        bgmVolume: safeBgmVolume,
        bgmFadeInSec,
        bgmFadeOutSec,
        bgmDucking,
        ffmpegPath: env.ffmpeg.path,
        ffprobePath: env.ffprobe?.path || undefined,
        durationSec: concatResult.durationSec,
        signal,
      });
      stagedMp4Path = tempFinalPath;
      bgmInfo = {
        applied: mixed.applied,
        mode: 'compose',
        id: saved.id,
        name: composed.score?.title || saved.id,
        fileName: saved.id,
        url: saved.url,
        volume: mixed.volume,
        ducking: mixed.ducking,
        score: composed.score,
      };
    } else if (resolvedBgm.mode !== 'none') {
      if (signal?.aborted) throw createAbortError();
      emit('bgm', 94, `Mixing BGM (${resolvedBgm.name})...`);
      const mixed = await mixBgmIntoVideo({
        videoPath: postProcessedPath,
        outputPath: tempFinalPath,
        bgm,
        workspaceRoot: root,
        bgmVolume: safeBgmVolume,
        bgmFadeInSec,
        bgmFadeOutSec,
        bgmDucking,
        ffmpegPath: env.ffmpeg.path,
        ffprobePath: env.ffprobe?.path || undefined,
        durationSec: concatResult.durationSec,
        signal,
      });
      stagedMp4Path = tempFinalPath;
      bgmInfo = {
        applied: mixed.applied,
        mode: mixed.mode,
        id: mixed.id,
        name: mixed.name,
        ...(mixed.mode === 'file' ? { fileName: mixed.id, url: mixed.url } : {}),
        volume: mixed.volume,
        ducking: mixed.ducking,
      };
    }

    if (signal?.aborted) throw createAbortError();
    emit('thumbnail', 95, 'Extracting thumbnail frame...');
    const thumbAtSec = Math.min(1.5, Math.max(0.2, (concatResult.durationSec || 2) * 0.2));
    let finalThumbPath = null;
    let finalThumbFileName = null;
    let finalThumbUrl = null;
    try {
      await extractThumbnail(stagedMp4Path, tempThumbPath, {
        ffmpegPath: env.ffmpeg.path,
        atSec: thumbAtSec,
        signal,
      });
    } catch (thumbErr) {
      if (thumbErr?.name === 'AbortError' || signal?.aborted) throw thumbErr;
      safeUnlink(tempThumbPath);
      console.warn(`[cs-demo] Non-fatal thumbnail extraction failure for ${outputFileName}: ${thumbErr?.message || thumbErr}`);
    }

    if (signal?.aborted) throw createAbortError();
    emit('probe', 98, 'Probing rendered video...');
    const probe = env.ffprobe?.available && env.ffprobe.path
      ? await probeVideo(stagedMp4Path, env.ffprobe.path)
      : null;

    // Atomically commit MP4 (never clobbers pre-existing file if render/BGM/probe failed earlier).
    await renameWithRetry(stagedMp4Path, outputPath);
    wroteFinalMp4 = true;

    if (fs.existsSync(tempThumbPath) && fs.statSync(tempThumbPath).size > 0) {
      await renameWithRetry(tempThumbPath, thumbnailPath);
      wroteFinalThumb = true;
      finalThumbPath = thumbnailPath;
      finalThumbFileName = thumbnailFileName;
      finalThumbUrl = `${MEDIA_URL_PREFIX}${encodeURIComponent(thumbnailFileName)}`;
    }

    const storyboardPayload = {
      ...storyboard,
      renderedAt: new Date().toISOString(),
      engine: resolvedEngine,
      mode: safeMode,
      quality: safeQuality,
      aspect: safeAspect,
      transition: safeTransition,
      slowMo: Boolean(slowMo),
      slowMoMode: slowMo ? 'ffmpeg-postprocess' : 'none',
      slowMoClips: renderedClips
        .filter((c) => Array.isArray(c.slowMoWindows) && c.slowMoWindows.length > 0)
        .map((c) => ({ clipId: c.id, windows: c.slowMoWindows })),
      radarPip: Boolean(safeRadarPip),
      titleCard: Boolean(titleCard),
      encoder: concatResult.encoderUsed !== 'copy' ? concatResult.encoderUsed : encoder,
      bgm: bgmInfo,
      output: {
        fileName: outputFileName,
        url: `${MEDIA_URL_PREFIX}${encodeURIComponent(outputFileName)}`,
        thumbnailFileName: finalThumbFileName,
        thumbnailUrl: finalThumbUrl,
        storyboardFileName,
        storyboardUrl: `${MEDIA_URL_PREFIX}${encodeURIComponent(storyboardFileName)}`,
        concatMethod: concatResult.method,
        durationSec: probe?.durationSec ?? concatResult.durationSec,
        sizeBytes: probe?.sizeBytes ?? concatResult.sizeBytes,
        width: probe?.video?.width ?? finalWidth,
        height: probe?.video?.height ?? finalHeight,
        fps: probe?.video?.fps ?? safeFps,
        bgm: bgmInfo,
      },
    };
    fs.writeFileSync(tempStoryboardPath, `${JSON.stringify(storyboardPayload, null, 2)}\n`, 'utf8');
    await renameWithRetry(tempStoryboardPath, storyboardPath);
    wroteFinalStoryboard = true;

    emit('done', 100, `Rendered ${outputFileName}`);

    return {
      dryRun: false,
      engine: resolvedEngine,
      mode: safeMode,
      quality: safeQuality,
      aspect: safeAspect,
      transition: safeTransition,
      slowMo: Boolean(slowMo),
      radarPip: Boolean(safeRadarPip),
      titleCard: Boolean(titleCard),
      demoPath: resolvedDemoPath,
      demoName,
      mapName,
      player: player || null,
      encoder: concatResult.encoderUsed !== 'copy' ? concatResult.encoderUsed : encoder,
      concatMethod: concatResult.method,
      bgm: bgmInfo,
      outputPath,
      outputFileName,
      thumbnailPath: finalThumbPath,
      thumbnailFileName: finalThumbFileName,
      storyboardPath,
      storyboardFileName,
      outputUrl: `${MEDIA_URL_PREFIX}${encodeURIComponent(outputFileName)}`,
      thumbnailUrl: finalThumbUrl,
      storyboardUrl: `${MEDIA_URL_PREFIX}${encodeURIComponent(storyboardFileName)}`,
      probe,
      storyboard: storyboardPayload,
      highlights,
      clipCount: highlights.clips.length,
      segmentCount: renderedClips.length,
      clips: renderedClips,
      durationSec: probe?.durationSec ?? concatResult.durationSec,
      sizeBytes: probe?.sizeBytes ?? concatResult.sizeBytes,
    };
  } catch (err) {
    // Remove newly created outputs if the run was aborted or failed before finishing companion metadata.
    if (wroteFinalStoryboard) safeUnlink(storyboardPath);
    if (wroteFinalThumb) safeUnlink(thumbnailPath);
    if (wroteFinalMp4 && (err?.name === 'AbortError' || signal?.aborted || !wroteFinalStoryboard)) {
      safeUnlink(outputPath);
    }
    if (newlyComposedWavPath && (err?.name === 'AbortError' || signal?.aborted || !wroteFinalStoryboard)) {
      safeUnlink(newlyComposedWavPath);
    }
    throw err;
  } finally {
    activeOutputPaths.delete(outputLockKey);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

const PROGRESS_PERSIST_INTERVAL_MS = 400;
const TERMINAL_STATUSES = new Set(['done', 'error', 'cancelled', 'interrupted']);
const SERIALIZABLE_PARAM_KEYS = Object.freeze([
  'kind',
  'demoPath',
  'demoPaths',
  'engine',
  'mode',
  'player',
  'minKills',
  'types',
  'tags',
  'clipIds',
  'maxClips',
  'preRollSec',
  'postRollSec',
  'maxClipSec',
  'maxTotalSec',
  'splitGapSec',
  'width',
  'height',
  'fps',
  'quality',
  'slowMo',
  'radarPip',
  'transition',
  'transitionSec',
  'titleCard',
  'aspect',
  'verticalMode',
  'outputName',
  'bgm',
  'bgmStyle',
  'bgmBpm',
  'bgmKey',
  'bgmScale',
  'bgmSeed',
  'bgmTitle',
  'bgmVolume',
  'bgmDucking',
]);

/**
 * Extract only JSON-serializable render parameters eligible for persistence & resume.
 * Strips non-serializable fields such as `signal` and `onProgress`.
 * @param {object} rawParams
 * @returns {Record<string, unknown>}
 */
function pickSerializableJobParams(rawParams) {
  if (!rawParams || typeof rawParams !== 'object') return {};
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const key of SERIALIZABLE_PARAM_KEYS) {
    const value = rawParams[key];
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue;
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else {
      try {
        out[key] = JSON.parse(JSON.stringify(value));
      } catch {
        // Drop non-serializable nested values.
      }
    }
  }
  return out;
}

/**
 * Sequential render job manager with optional persistent `jobStore` backing and restart recovery.
 *
 * Strictly guards `getOutputFile(fileName)` against path traversal and symlink escapes
 * outside `<workspaceRoot>/renders/`.
 *
 * @param {{
 *   workspaceRoot?: string,
 *   jobStore?: {
 *     upsertJob?: (job: object, params: object | null) => unknown,
 *     getJob?: (id: string) => (object & { params?: object | null }) | null,
 *     listJobs?: (limit: number) => Array<object & { params?: object | null }>,
 *     markActiveInterrupted?: () => number,
 *     clearTerminalJobs?: () => number,
 *   } | null,
 * }} [options]
 */
export function createRenderJobManager({ workspaceRoot = process.cwd(), jobStore = null } = {}) {
  const root = path.resolve(workspaceRoot);
  /** @type {Map<string, object>} */
  const jobs = new Map();
  /** @type {Map<string, object>} */
  const jobParams = new Map();
  /** @type {Map<string, AbortController>} */
  const controllers = new Map();
  /** @type {Map<string, number>} */
  const lastPersistAt = new Map();
  /** @type {Array<{ id: string, params: object }>} */
  const queue = [];
  let processing = false;

  /**
   * Snapshot a job entry safely so external callers cannot mutate internal queue state.
   * @param {object} job
   */
  function cloneJob(job) {
    const inferredKind = job.kind || (jobParams.get(job.id)?.kind === 'montage' ? 'montage' : 'highlight');
    return {
      id: job.id,
      kind: inferredKind,
      status: job.status,
      engine: job.engine,
      demoName: job.demoName,
      player: job.player,
      progress: job.progress,
      stage: job.stage,
      message: job.message,
      outputPath: job.outputPath,
      outputUrl: job.outputUrl,
      thumbnailUrl: job.thumbnailUrl,
      storyboardUrl: job.storyboardUrl,
      probe: job.probe,
      clips: Array.isArray(job.clips) ? job.clips.map((c) => ({ ...c })) : [],
      createdAt: job.createdAt,
      updatedAt: job.updatedAt || job.finishedAt || job.createdAt,
      finishedAt: job.finishedAt,
      error: job.error,
      canResume: (job.status === 'interrupted' || job.status === 'error' || job.status === 'cancelled')
        && jobParams.has(job.id),
    };
  }

  /**
   * Persist a job snapshot to `jobStore` with per-job throttling for progress-only updates.
   * Errors are logged as warnings so persistence failures never break rendering.
   * @param {object} job
   * @param {{ force?: boolean }} [options]
   */
  function persistJob(job, { force = false } = {}) {
    if (!jobStore || !job) return;
    const now = Date.now();
    if (!force) {
      const prev = lastPersistAt.get(job.id) || 0;
      if (now - prev < PROGRESS_PERSIST_INTERVAL_MS) return;
    }
    lastPersistAt.set(job.id, now);
    try {
      jobStore.upsertJob?.(cloneJob(job), jobParams.get(job.id) || null);
    } catch (err) {
      console.warn(
        `[cs-demo] Failed to persist render job ${job.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Hydrate a job row returned by `jobStore` into in-memory maps without starting any work.
   * @param {object & { params?: object | null }} row
   * @returns {object | null}
   */
  function hydrateRow(row) {
    if (!row || !row.id) return null;
    const { params: storedParams, ...jobData } = row;
    const job = {
      ...jobData,
      clips: Array.isArray(jobData.clips) ? jobData.clips : [],
      updatedAt: jobData.updatedAt || jobData.finishedAt || jobData.createdAt,
    };
    jobs.set(job.id, job);
    if (storedParams && typeof storedParams === 'object') {
      const cleanParams = pickSerializableJobParams(storedParams);
      if (Object.keys(cleanParams).length > 0) {
        jobParams.set(job.id, cleanParams);
      }
    }
    return job;
  }

  // Restart recovery: mark leftover active jobs as interrupted and hydrate history; never auto-launch CS2/HLAE.
  if (jobStore) {
    try {
      jobStore.markActiveInterrupted?.();
    } catch (err) {
      console.warn(
        `[cs-demo] Failed to mark active render jobs as interrupted: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      const rows = jobStore.listJobs?.(MAX_STORED_JOBS);
      if (Array.isArray(rows)) {
        for (const row of rows) {
          hydrateRow(row);
        }
      }
    } catch (err) {
      console.warn(
        `[cs-demo] Failed to hydrate render jobs: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function pruneOldTerminalJobs() {
    if (jobs.size <= MAX_STORED_JOBS) return;
    const terminal = [...jobs.values()]
      .filter((j) => TERMINAL_STATUSES.has(j.status))
      .sort((a, b) => (a.finishedAt || a.createdAt || '').localeCompare(b.finishedAt || b.createdAt || ''));
    for (const old of terminal) {
      if (jobs.size <= MAX_STORED_JOBS) break;
      jobs.delete(old.id);
      jobParams.delete(old.id);
      controllers.delete(old.id);
      lastPersistAt.delete(old.id);
    }
  }

  async function drainQueue() {
    if (processing) return;
    processing = true;

    try {
      while (queue.length > 0) {
        const next = queue.shift();
        if (!next) continue;
        const job = jobs.get(next.id);
        const controller = controllers.get(next.id);
        if (!job || !controller) continue;
        const isCurrentAttempt = () => controllers.get(next.id) === controller;
        if (job.status === 'cancelled' || controller.signal.aborted) {
          if (isCurrentAttempt()) {
            const nowIso = new Date().toISOString();
            job.status = 'cancelled';
            job.stage = 'cancelled';
            job.message = 'Cancelled before start';
            job.finishedAt = job.finishedAt || nowIso;
            job.updatedAt = nowIso;
            controllers.delete(next.id);
            persistJob(job, { force: true });
          }
          continue;
        }

        job.status = 'running';
        job.stage = 'starting';
        const isMontage = next.params?.kind === 'montage';
        job.message = isMontage
          ? `Starting multi-demo season montage (${Array.isArray(next.params?.demoPaths) ? next.params.demoPaths.length : 0} demos)...`
          : `Starting ${job.engine} render...`;
        job.updatedAt = new Date().toISOString();
        persistJob(job, { force: true });

        try {
          let result;
          if (isMontage) {
            const { renderSeasonMontage } = await import('./montage.js');
            result = await renderSeasonMontage({
              ...next.params,
              workspaceRoot: root,
              signal: controller.signal,
              onProgress: (info) => {
                if (!isCurrentAttempt() || job.status !== 'running') return;
                const nextPct = Number.isFinite(Number(info?.percent))
                  ? Number(info.percent)
                  : Number.isFinite(Number(info?.progress))
                    ? Number(info.progress)
                    : job.progress;
                const nextStage = info?.stage || job.stage;
                const stageChanged = nextStage !== job.stage;
                job.progress = nextPct;
                job.stage = nextStage;
                job.message = info?.message || job.message;
                job.updatedAt = new Date().toISOString();
                persistJob(job, { force: stageChanged });
              },
            });
          } else {
            result = await renderHighlightReel({
              ...next.params,
              workspaceRoot: root,
              dryRun: false,
              signal: controller.signal,
              onProgress: (info) => {
                if (!isCurrentAttempt() || job.status !== 'running') return;
                const stageChanged = info.stage !== job.stage;
                job.progress = info.percent;
                job.stage = info.stage;
                job.message = info.message;
                job.updatedAt = new Date().toISOString();
                persistJob(job, { force: stageChanged });
              },
            });
          }

          if (!isCurrentAttempt()) continue;
          if (controller.signal.aborted) {
            job.status = 'cancelled';
            job.stage = 'cancelled';
            job.message = 'Render cancelled';
          } else {
            job.status = 'done';
            job.progress = 100;
            job.stage = 'done';
            job.message = `Rendered ${result.outputFileName}`;
            job.outputPath = result.outputPath;
            job.outputUrl = result.outputUrl;
            job.thumbnailUrl = result.thumbnailUrl;
            job.storyboardUrl = result.storyboardUrl;
            job.probe = result.probe;
            job.clips = result.clips;
          }
          const finishedIso = new Date().toISOString();
          job.finishedAt = finishedIso;
          job.updatedAt = finishedIso;
        } catch (err) {
          if (!isCurrentAttempt()) continue;
          if (err?.name === 'AbortError' || controller.signal.aborted) {
            job.status = 'cancelled';
            job.stage = 'cancelled';
            job.message = 'Render cancelled';
          } else {
            job.status = 'error';
            job.stage = 'error';
            job.error = err instanceof Error ? err.message : String(err);
            job.message = job.error;
          }
          const finishedIso = new Date().toISOString();
          job.finishedAt = finishedIso;
          job.updatedAt = finishedIso;
        } finally {
          if (isCurrentAttempt()) {
            controllers.delete(next.id);
            if (jobs.has(next.id)) {
              persistJob(job, { force: true });
            }
            pruneOldTerminalJobs();
          }
        }
      }
    } finally {
      processing = false;
    }
  }

  /**
   * Queue a new highlight render job and return its initial snapshot immediately.
   * @param {object} params
   */
  function startJob(params = {}) {
    if (!params?.demoPath || typeof params.demoPath !== 'string') {
      throw new Error('startJob requires params.demoPath');
    }
    const rawEngine = String(params.engine || 'auto').trim().toLowerCase();
    if (rawEngine !== 'radar' && rawEngine !== 'hlae' && rawEngine !== 'auto') {
      throw new Error(`Unsupported render engine "${params.engine}". Use "hlae", "radar", or "auto".`);
    }
    const envHint = rawEngine === 'auto' ? detectCsDemoEnv({ workspaceRoot: root }) : null;
    const resolvedEngine = rawEngine === 'auto'
      ? ((envHint?.cs2?.available && envHint?.hlae?.available) ? 'hlae' : 'radar')
      : rawEngine;

    const nowIso = new Date().toISOString();
    const id = `csjob_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const controller = new AbortController();
    const job = {
      id,
      status: 'queued',
      engine: resolvedEngine,
      demoName: path.basename(params.demoPath),
      player: params.player || null,
      progress: 0,
      stage: 'queued',
      message: 'Queued for rendering',
      outputPath: null,
      outputUrl: null,
      thumbnailUrl: null,
      storyboardUrl: null,
      probe: null,
      clips: [],
      createdAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null,
      error: null,
    };

    const resolvedParams = { ...params, engine: resolvedEngine };
    jobs.set(id, job);
    jobParams.set(id, pickSerializableJobParams(resolvedParams));
    controllers.set(id, controller);
    queue.push({ id, params: resolvedParams });
    persistJob(job, { force: true });
    pruneOldTerminalJobs();

    // Start asynchronously so callers always observe initial 'queued' snapshot cleanly.
    queueMicrotask(() => {
      void drainQueue();
    });

    return cloneJob(job);
  }

  /**
   * Queue a new multi-demo season montage render job and return its initial snapshot immediately.
   * @param {object} params
   */
  function startMontageJob(params = {}) {
    if (
      !Array.isArray(params?.demoPaths)
      || params.demoPaths.length < 1
      || !params.demoPaths.every((p) => typeof p === 'string' && p.trim().length > 0)
    ) {
      throw new Error('startMontageJob requires a non-empty params.demoPaths array');
    }
    const rawEngine = String(params.engine || 'radar').trim().toLowerCase();
    if (rawEngine !== 'radar' && rawEngine !== 'hlae' && rawEngine !== 'auto') {
      throw new Error(`Unsupported render engine "${params.engine}". Use "radar", "hlae", or "auto".`);
    }
    const resolvedEngine = rawEngine === 'auto' ? 'radar' : rawEngine;

    const nowIso = new Date().toISOString();
    const id = `csjob_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const controller = new AbortController();
    const job = {
      id,
      kind: 'montage',
      status: 'queued',
      engine: resolvedEngine,
      demoName: `Season Montage (${params.demoPaths.length} demos)`,
      player: params.player || null,
      progress: 0,
      stage: 'queued',
      message: `Queued season montage (${params.demoPaths.length} demos)`,
      outputPath: null,
      outputUrl: null,
      thumbnailUrl: null,
      storyboardUrl: null,
      probe: null,
      clips: [],
      createdAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null,
      error: null,
    };

    const resolvedParams = { ...params, kind: 'montage', engine: resolvedEngine };
    jobs.set(id, job);
    jobParams.set(id, pickSerializableJobParams(resolvedParams));
    controllers.set(id, controller);
    queue.push({ id, params: resolvedParams });
    persistJob(job, { force: true });
    pruneOldTerminalJobs();

    queueMicrotask(() => {
      void drainQueue();
    });

    return cloneJob(job);
  }

  /**
   * Re-queue a previously interrupted, failed, or cancelled job using its persisted parameters.
   * @param {string} id
   */
  function resumeJob(id) {
    const key = String(id || '');
    let job = jobs.get(key);
    if (!job && jobStore) {
      try {
        const stored = jobStore.getJob?.(key);
        job = hydrateRow(stored);
      } catch (err) {
        console.warn(
          `[cs-demo] Failed to load render job ${key}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!job) return null;
    if (job.status === 'queued' || job.status === 'running') {
      return cloneJob(job);
    }
    if (job.status === 'done') {
      throw new Error('Completed render jobs cannot be resumed.');
    }
    const savedParams = jobParams.get(job.id);
    if (!savedParams) {
      throw new Error('Job has no persisted parameters to resume.');
    }

    job.status = 'queued';
    job.progress = 0;
    job.stage = 'queued';
    job.message = 'Re-queued for rendering';
    job.outputPath = null;
    job.outputUrl = null;
    job.thumbnailUrl = null;
    job.storyboardUrl = null;
    job.probe = null;
    job.clips = [];
    job.error = null;
    job.finishedAt = null;
    job.updatedAt = new Date().toISOString();

    const controller = new AbortController();
    controllers.set(job.id, controller);
    queue.push({ id: job.id, params: { ...savedParams, engine: savedParams.engine || job.engine } });
    persistJob(job, { force: true });

    queueMicrotask(() => {
      void drainQueue();
    });

    return cloneJob(job);
  }

  /**
   * Remove all terminal jobs (`done`, `error`, `cancelled`, `interrupted`) from memory and store.
   * @returns {{ removed: number }}
   */
  function clearTerminalJobs() {
    let removed = 0;
    for (const [id, job] of [...jobs.entries()]) {
      if (!TERMINAL_STATUSES.has(job.status)) continue;
      jobs.delete(id);
      jobParams.delete(id);
      controllers.delete(id);
      lastPersistAt.delete(id);
      removed += 1;
    }
    if (jobStore) {
      try {
        const storeRemoved = jobStore.clearTerminalJobs?.();
        if (typeof storeRemoved === 'number' && Number.isFinite(storeRemoved)) {
          removed = Math.max(removed, storeRemoved);
        }
      } catch (err) {
        console.warn(
          `[cs-demo] Failed to clear terminal render jobs from store: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { removed };
  }

  /**
   * Return a snapshot of one job by ID, or `null` if unknown.
   * @param {string} id
   */
  function getJob(id) {
    const job = jobs.get(String(id || ''));
    return job ? cloneJob(job) : null;
  }

  /**
   * Return all tracked jobs sorted newest first.
   */
  function listJobs() {
    return [...jobs.values()]
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .map(cloneJob);
  }

  /**
   * Cancel a queued or running job by ID.
   * @param {string} id
   */
  function cancelJob(id) {
    const key = String(id || '');
    const job = jobs.get(key);
    if (!job) return null;
    if (TERMINAL_STATUSES.has(job.status)) {
      return cloneJob(job);
    }

    const controller = controllers.get(key);
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
    const nowIso = new Date().toISOString();
    job.status = 'cancelled';
    job.stage = 'cancelled';
    job.message = 'Render cancelled';
    job.finishedAt = nowIso;
    job.updatedAt = nowIso;
    persistJob(job, { force: true });
    return cloneJob(job);
  }

  /**
   * Safely look up a rendered output file strictly inside `<workspaceRoot>/renders/`.
   * Returns `null` on missing files, path traversal attempts, or symlink escapes.
   *
   * @param {string} fileName
   * @returns {{ fileName: string, path: string, sizeBytes: number, mtimeMs: number, contentType: string } | null}
   */
  function getOutputFile(fileName) {
    const resolved = resolveSafeRenderFilePath(root, fileName);
    if (!resolved) return null;
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) return null;
      const ext = path.extname(resolved).toLowerCase();
      return {
        fileName: path.basename(resolved),
        path: resolved,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        contentType: MIME_TYPES[ext] || 'application/octet-stream',
      };
    } catch {
      return null;
    }
  }

  return {
    startJob,
    startMontageJob,
    resumeJob,
    clearTerminalJobs,
    getJob,
    listJobs,
    cancelJob,
    getOutputFile,
  };
}
