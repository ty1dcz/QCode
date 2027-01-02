/**
 * Shared leaf FFmpeg media, concatenation, thumbnail, and BGM mixing utilities for CS2 demos.
 * Pure Node.js ESM module depending only on Node built-ins and `./deps-manager.js` (zero circular deps).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';

import { detectCsDemoEnv, pickBestEncoder } from './deps-manager.js';

export const DEFAULT_WIDTH = 1280;
export const DEFAULT_HEIGHT = 720;
export const DEFAULT_FPS = 30;
export const DEFAULT_QUALITY = 'high';
export const DEFAULT_FADE_SEC = 0.35;
export const DEFAULT_BGM_VOLUME = 0.25;
export const DEFAULT_BGM_FADE_IN_SEC = 0.8;
export const DEFAULT_BGM_FADE_OUT_SEC = 2.0;
export const QUALITY_QP_MAP = Object.freeze({ standard: 19, high: 16, ultra: 13 });
export const ALLOWED_TRANSITIONS = new Set([
  'none',
  'fade',
  'fadeblack',
  'fadewhite',
  'dissolve',
  'wipeleft',
  'circleopen',
]);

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

export function normalizeQuality(quality) {
  const key = String(quality || DEFAULT_QUALITY).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(QUALITY_QP_MAP, key) ? key : DEFAULT_QUALITY;
}

export function normalizeTransition(transition) {
  const key = String(transition || 'none').trim().toLowerCase();
  return ALLOWED_TRANSITIONS.has(key) ? key : 'none';
}

/**
 * Create a standard `AbortError` instance.
 * @param {string} [message='Render cancelled']
 * @returns {Error}
 */
export function createAbortError(message = 'Render cancelled') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

/**
 * Forcefully kill a child process and its descendants (Windows `taskkill /T /F`).
 * @param {import('node:child_process').ChildProcess | null} child
 */
export function killProcessTree(child) {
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
export async function renameWithRetry(srcPath, dstPath) {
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
export function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors.
  }
}

/**
 * Return true when `candidate` resolves strictly inside `allowedDir` (case-insensitive on Windows).
 * @param {string} allowedDir
 * @param {string} candidate
 * @returns {boolean}
 */
export function isPathInsideDir(allowedDir, candidate) {
  const realRoot = process.platform === 'win32' ? allowedDir.toLowerCase() : allowedDir;
  const realCand = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const rel = path.relative(realRoot, realCand);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Format a compact timestamp suffix for default output filenames (`YYYYMMDD-HHmmss`).
 * @returns {string}
 */
export function timestampTag() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Run a short command asynchronously without invoking a shell.
 * @param {string} command
 * @param {string[]} args
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
export function execFileAsync(command, args, { timeoutMs = 30_000, signal } = {}) {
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
 * @param {{ totalDurationSec?: number, onProgress?: (info: { percent: number, outTimeSec: number }) => void, signal?: AbortSignal, cwd?: string }} [options]
 * @returns {Promise<{ stderr: string }>}
 */
export function runFfmpeg(ffmpegPath, args, { totalDurationSec = 0, onProgress, signal, cwd } = {}) {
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
export function parseFrameRate(raw) {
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
export function resolveFfprobePath(ffprobePath, ffmpegPath) {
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
export function resolveFfmpegPath(ffmpegPath) {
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
export function buildEncodeArgs(encoder, fps, quality = DEFAULT_QUALITY) {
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
