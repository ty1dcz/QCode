/**
 * Multi-demo Season Montage planner, end-to-end renderer & 9:16 Vertical Shorts (1080x1920) FFmpeg helpers.
 * Zero external dependencies.
 */
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { detectCsDemoEnv, pickBestEncoder } from './deps-manager.js';
import { getMapMeta, resolveRadarImage } from './map-data.js';
import { detectHighlights } from './highlights.js';
import { extractClipTicks, parseDemoSummary } from './parser.js';
import { renderRadarClip } from './radar-renderer.js';
import { composeOriginalBgm, saveComposedBgm } from './bgm-composer.js';
import {
  concatClips,
  extractThumbnail,
  mixBgmIntoVideo,
  probeVideo,
} from './video-pipeline.js';

const MEDIA_URL_PREFIX = '/api/cs-demo/media/';
const ALLOWED_TRANSITIONS = new Set(['none', 'fade', 'fadeblack', 'fadewhite', 'dissolve', 'wipeleft', 'circleopen']);
const ALLOWED_QUALITIES = new Set(['standard', 'high', 'ultra']);
const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Create a standard `AbortError` instance.
 * @param {string} [message='Montage render cancelled']
 * @returns {Error}
 */
function createAbortError(message = 'Montage render cancelled') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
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
 * Safely remove a file if it exists.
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
 * Atomically rename `srcPath` over `dstPath`, retrying briefly on transient Windows locks.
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
  throw new Error(`Cannot write "${base}" (${lastErr?.code || 'LOCKED'}) — close active playback or choose a different outputName.`);
}

/**
 * Format compact timestamp suffix `YYYYMMDD-HHmmss`.
 * @returns {string}
 */
function timestampTag() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Strictly sanitize a requested montage output filename so it stays a flat `.mp4` inside `renders/`.
 * Rejects path traversal, separators, drive prefixes, control characters, dotfiles, and reserved names.
 *
 * @param {string | undefined} rawName
 * @param {string} fallbackBase
 * @returns {string}
 */
function sanitizeMontageOutputName(rawName, fallbackBase) {
  if (rawName !== undefined && rawName !== null && String(rawName).trim() !== '') {
    const trimmed = String(rawName).trim();
    if (
      /[\x00-\x1f\x7f]/.test(trimmed)
      || trimmed.includes('/')
      || trimmed.includes('\\')
      || trimmed.includes('..')
      || /^[a-zA-Z]:/.test(trimmed)
      || path.basename(trimmed) !== trimmed
    ) {
      throw new Error(`Invalid outputName (path traversal not allowed): ${trimmed}`);
    }
    const base = trimmed.replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_').replace(/\.+$/, '');
    const stem = base.replace(/\.mp4$/i, '');
    const firstPart = base.split('.')[0];
    if (!base || !stem || base.startsWith('.') || /^_+$/.test(stem) || RESERVED_WIN_NAMES.test(firstPart)) {
      throw new Error(`Invalid outputName: ${trimmed}`);
    }
    return /\.mp4$/i.test(base) ? base : `${base}.mp4`;
  }
  const cleanFallback = String(fallbackBase || 'season_montage')
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 64) || 'season_montage';
  return `${cleanFallback}.mp4`;
}

/**
 * Build FFmpeg video encoder args array for 9:16 vertical conversion.
 * @param {string} encoder
 * @param {string} quality
 * @returns {string[]}
 */
function buildVerticalEncoderArgs(encoder, quality) {
  const qp = quality === 'ultra' ? '15' : quality === 'standard' ? '22' : '18';
  if (encoder === 'h264_nvenc') {
    return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', qp, '-b:v', '0'];
  }
  if (encoder === 'h264_qsv') {
    return ['-c:v', 'h264_qsv', '-global_quality', qp];
  }
  if (encoder === 'h264_amf') {
    return ['-c:v', 'h264_amf', '-rc', 'cqp', '-qp_i', qp, '-qp_p', qp];
  }
  const preset = quality === 'ultra' ? 'slow' : quality === 'standard' ? 'veryfast' : 'medium';
  return ['-c:v', 'libx264', '-preset', preset, '-crf', qp];
}

/**
 * Pick an automatic original BGM composition style based on the montage's highlight tags.
 * @param {{ timeline?: Array<{ tags?: string[] }> }} plan
 * @returns {string}
 */
function pickAutoMontageBgmStyle(plan) {
  const allTags = new Set();
  for (const clip of plan?.timeline || []) {
    for (const tag of clip?.tags || []) {
      allTags.add(String(tag).toUpperCase());
    }
  }
  if (allTags.has('ACE') || allTags.has('5K')) return 'epic';
  if (allTags.has('CLUTCH') || allTags.has('CLUTCH_WIN')) return 'cinematic';
  if (allTags.has('RAPID') || allTags.has('4K')) return 'phonk';
  return 'epic';
}

/**
 * Guard default native `parseDemoSummary` against missing or truncated (<32B) `.dem` files
 * that could trigger a native parser panic.
 * @param {string} absPath
 * @returns {Record<string, any>}
 */
function parseDemoSummarySafely(absPath) {
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    throw new Error(`Demo file not found: ${path.basename(absPath)}`);
  }
  if (fs.statSync(absPath).size < 32) {
    throw new Error(`Demo file is empty or truncated: ${path.basename(absPath)}`);
  }
  return parseDemoSummary(absPath);
}

/**
 * Build an FFmpeg `-filter_complex` expression that transforms a 16:9 CS2 highlight clip
 * into a crisp 9:16 vertical short (`1080x1920`) suitable for Douyin / Bilibili / Shorts:
 * - Ambient zoomed & gaussian-blurred background fills the vertical frame
 * - Crisp centered 16:9 action view (or zoomed center crop) sits prominently in the upper-middle focal area
 * - Subtle dark gradient band at top/bottom for title and scoreboard readability
 *
 * @param {{ width?: number, height?: number, zoom?: number, titleText?: string }} [options]
 * @returns {{ width: number, height: number, filterComplex: string }}
 */
export function buildVerticalShortsFilterGraph({
  width = 1080,
  height = 1920,
  zoom = 1.0
} = {}) {
  const w = Math.max(360, Math.min(2160, Math.round(Number(width) || 1080)));
  const h = Math.max(640, Math.min(3840, Math.round(Number(height) || 1920)));
  const safeZoom = Math.max(1.0, Math.min(1.6, Number(zoom) || 1.0));
  const fgWidth = Math.round(w * safeZoom);
  const fgHeight = Math.round((w * 9) / 16 * safeZoom);
  const yOffset = Math.round((h - fgHeight) * 0.42);

  // Split input into blurred ambient backdrop + crisp foreground centered at focal band
  const filterComplex = [
    `[0:v]split=2[bg_src][fg_src]`,
    `[bg_src]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=24:6,eq=brightness=-0.12:saturation=1.1[bg]`,
    `[fg_src]scale=${fgWidth}:-2,crop=${w}:min(ih\\,${h})[fg]`,
    `[bg][fg]overlay=(W-w)/2:${Math.max(0, yOffset)}:shortest=1,format=yuv420p[vout]`
  ].join(';');

  return { width: w, height: h, filterComplex };
}

/**
 * Convert an existing rendered 16:9 highlight MP4 into a 9:16 vertical shorts MP4 via FFmpeg.
 *
 * @param {{
 *   ffmpegPath: string,
 *   inputPath: string,
 *   outputPath: string,
 *   encoderArgs?: string[],
 *   width?: number,
 *   height?: number,
 *   zoom?: number,
 *   signal?: AbortSignal
 * }} opts
 * @returns {Promise<{ ok: true, outputPath: string, width: number, height: number }>}
 */
export function convertVideoToVerticalShorts({
  ffmpegPath = 'ffmpeg',
  inputPath,
  outputPath,
  encoderArgs = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21'],
  width = 1080,
  height = 1920,
  zoom = 1.0,
  signal
}) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError('9:16 conversion cancelled'));
  }
  if (!inputPath || !fs.existsSync(inputPath)) {
    throw new Error(`Input video not found: ${inputPath}`);
  }
  const { width: outW, height: outH, filterComplex } = buildVerticalShortsFilterGraph({ width, height, zoom });
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const args = [
    '-y',
    '-i', inputPath,
    '-filter_complex', filterComplex,
    '-map', '[vout]',
    '-map', '0:a?',
    ...encoderArgs,
    '-c:a', 'aac',
    '-b:a', '192k',
    '-movflags', '+faststart',
    outputPath
  ];

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const onAbort = () => { try { child.kill('SIGKILL'); } catch {} };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      rejectPromise(signal?.aborted ? createAbortError('9:16 conversion cancelled') : err);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        rejectPromise(createAbortError('9:16 conversion cancelled'));
      } else if (code === 0) {
        resolvePromise({ ok: true, outputPath, width: outW, height: outH });
      } else {
        rejectPromise(new Error(`FFmpeg 9:16 conversion failed (code ${code}): ${stderr.slice(-300)}`));
      }
    });
  });
}

/**
 * Build a unified Multi-Demo Season Montage plan across multiple CS2 `.dem` files.
 * Ranks clips across all matches by highlight score, deduplicates, and computes
 * cumulative beat-sync kill timestamps for unified BGM synthesis.
 *
 * @param {{
 *   demoPaths: string[],
 *   player?: string,
 *   minKills?: number,
 *   tags?: string[],
 *   maxClips?: number,
 *   transitionSec?: number,
 *   parseSummaryFn?: (demoPath: string) => Record<string, any>
 * }} opts
 */
export function buildSeasonMontagePlan({
  demoPaths = [],
  player = '',
  minKills = 3,
  tags = [],
  maxClips = 8,
  transitionSec = 0.4,
  parseSummaryFn = parseDemoSummary
} = {}) {
  const safeMaxClips = Math.min(24, Math.max(1, Math.floor(Number(maxClips) || 8)));
  const safeMinKills = Math.max(1, Math.min(5, Math.floor(Number(minKills) || 3)));
  const wantedTags = new Set(
    (Array.isArray(tags) ? tags : [])
      .map((t) => String(t || '').trim().toUpperCase())
      .filter(Boolean)
  );
  const rawTransition = Number(transitionSec);
  const safeTransition = Math.max(0, Math.min(2, Number.isFinite(rawTransition) ? rawTransition : 0.4));

  const candidates = [];
  const analyzedDemos = [];
  const errors = [];
  const seenDemos = new Set();

  for (const rawPath of Array.isArray(demoPaths) ? demoPaths : []) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
    const absPath = path.resolve(rawPath);
    const dedupKey = process.platform === 'win32' ? absPath.toLowerCase() : absPath;
    if (seenDemos.has(dedupKey)) continue;
    seenDemos.add(dedupKey);
    try {
      const summary = parseSummaryFn === parseDemoSummary
        ? parseDemoSummarySafely(absPath)
        : parseSummaryFn(absPath);
      const mapName = String(summary?.header?.mapName || summary?.mapName || 'unknown');
      const tickrate = Number(summary?.header?.tickrate || summary?.tickrate) || 64;
      const detected = detectHighlights(summary, {
        player: player || undefined,
        minKills: safeMinKills,
        maxClips: safeMaxClips
      });
      const clips = Array.isArray(detected?.clips) ? detected.clips : [];
      analyzedDemos.push({
        demoPath: absPath,
        fileName: path.basename(absPath),
        mapName,
        matchedClips: clips.length
      });

      for (const clip of clips) {
        const clipTags = Array.isArray(clip.tags) ? clip.tags.map((t) => String(t).toUpperCase()) : [];
        if (wantedTags.size > 0 && !clipTags.some((t) => wantedTags.has(t))) {
          continue;
        }
        const durationSec = Number(clip.durationSec)
          || Math.max(2, ((Number(clip.endTick) || 0) - (Number(clip.startTick) || 0)) / tickrate);
        candidates.push({
          demoPath: absPath,
          demoName: path.basename(absPath),
          mapName,
          tickrate,
          clipId: clip.id || `${path.basename(absPath)}-r${clip.roundNum}`,
          roundNum: Number(clip.roundNum) || 0,
          playerName: String(clip.playerName || player || ''),
          playerSteamId: String(clip.playerSteamId || ''),
          team: String(clip.team || ''),
          killCount: Number(clip.killCount) || 0,
          score: Number(clip.score) || (Number(clip.killCount) || 1) * 10,
          tags: clipTags,
          title: String(clip.title || `${mapName} R${clip.roundNum} ${clip.killCount || 0}K`),
          startTick: Number(clip.startTick) || 0,
          endTick: Number(clip.endTick) || 0,
          durationSec: Math.round(durationSec * 100) / 100,
          killTicks: Array.isArray(clip.kills) ? clip.kills.map((k) => Number(k.tick) || 0).filter(Boolean) : [],
          kills: Array.isArray(clip.kills) ? clip.kills : []
        });
      }
    } catch (err) {
      errors.push({ demoPath: absPath, error: err instanceof Error ? err.message : String(err) });
    }
  }

  candidates.sort((a, b) => b.score - a.score || b.killCount - a.killCount);
  const selected = candidates.slice(0, safeMaxClips);

  // Build cumulative montage timeline + global kill timestamps for unified beat-synced BGM
  let cursorSec = 0;
  const globalKillTimestampsSec = [];
  const timeline = selected.map((clip, index) => {
    const startSec = Math.round(cursorSec * 100) / 100;
    for (const kt of clip.killTicks) {
      const relSec = Math.max(0, (kt - clip.startTick) / clip.tickrate);
      if (relSec <= clip.durationSec) {
        globalKillTimestampsSec.push(Math.round((startSec + relSec) * 100) / 100);
      }
    }
    const endSec = Math.round((startSec + clip.durationSec) * 100) / 100;
    cursorSec = endSec - (index < selected.length - 1 ? Math.min(safeTransition, clip.durationSec * 0.25) : 0);
    return {
      order: index + 1,
      ...clip,
      montageStartSec: startSec,
      montageEndSec: endSec
    };
  });

  const totalDurationSec = Math.round(
    (timeline.length ? timeline[timeline.length - 1].montageEndSec : 0) * 100
  ) / 100;

  return {
    player: player || null,
    demoCount: analyzedDemos.length,
    clipCount: timeline.length,
    totalDurationSec,
    transitionSec: safeTransition,
    globalKillTimestampsSec: globalKillTimestampsSec.sort((a, b) => a - b),
    analyzedDemos,
    timeline,
    errors
  };
}

/**
 * Render an end-to-end Multi-Demo Season Montage MP4 across multiple CS2 `.dem` files:
 * `buildSeasonMontagePlan` -> per-clip radar render (`renderRadarClip` or `renderClipFn`) ->
 * `concatClips` (with optional xfade crossfades) -> unified beat-synced BGM (`composeOriginalBgm`
 * + `saveComposedBgm` + `mixBgmIntoVideo`, or preset/local/`none`) -> optional `9:16` vertical shorts
 * conversion (`convertVideoToVerticalShorts`) -> safe output inside `<workspaceRoot>/renders/` +
 * companion `.jpg` thumbnail + companion `.storyboard.json` + `probeVideo`.
 *
 * @param {{
 *   workspaceRoot?: string,
 *   demoPaths: string[],
 *   player?: string,
 *   minKills?: number,
 *   tags?: string[],
 *   maxClips?: number,
 *   engine?: 'radar' | 'hlae' | 'auto',
 *   width?: number,
 *   height?: number,
 *   fps?: number,
 *   quality?: 'standard' | 'high' | 'ultra',
 *   transition?: string,
 *   transitionSec?: number,
 *   bgm?: string | null,
 *   bgmStyle?: string,
 *   bgmBpm?: number,
 *   bgmKey?: string,
 *   bgmScale?: string,
 *   bgmSeed?: number | string,
 *   bgmTitle?: string,
 *   bgmVolume?: number,
 *   bgmDucking?: boolean,
 *   outputName?: string,
 *   aspect?: '16:9' | '9:16',
 *   signal?: AbortSignal,
 *   onProgress?: (info: { stage: string, progress: number, percent: number, message: string, clipIndex?: number, totalClips?: number }) => void,
 *   parseSummaryFn?: (demoPath: string) => Record<string, any>,
 *   renderClipFn?: (ctx: {
 *     clip: Record<string, any>,
 *     index: number,
 *     total: number,
 *     outputPath: string,
 *     parsedDemo: Record<string, any> | undefined,
 *     width: number,
 *     height: number,
 *     fps: number,
 *     quality: string,
 *     engine: string,
 *     ffmpegPath: string,
 *     encoder: string,
 *     signal?: AbortSignal
 *   }) => Promise<any> | any
 * }} opts
 */
export async function renderSeasonMontage({
  workspaceRoot = process.cwd(),
  demoPaths = [],
  player = '',
  minKills = 3,
  tags = [],
  maxClips = 8,
  engine = 'radar',
  width = 1280,
  height = 720,
  fps = 30,
  quality = 'high',
  transition = 'fade',
  transitionSec = 0.4,
  bgm = 'compose',
  bgmStyle = 'auto',
  bgmBpm,
  bgmKey,
  bgmScale,
  bgmSeed,
  bgmTitle,
  bgmVolume = 0.25,
  bgmDucking = true,
  outputName,
  aspect = '16:9',
  ffmpegPath: explicitFfmpegPath,
  ffprobePath: explicitFfprobePath,
  signal,
  onProgress,
  parseSummaryFn = parseDemoSummary,
  renderClipFn
} = {}) {
  if (signal?.aborted) throw createAbortError();
  if (!Array.isArray(demoPaths) || demoPaths.length === 0) {
    throw new Error('renderSeasonMontage requires a non-empty demoPaths array');
  }

  const root = path.resolve(workspaceRoot);
  const safeEngine = String(engine || 'radar').trim().toLowerCase() === 'hlae' ? 'hlae' : 'radar';
  const safeWidth = Math.min(3840, Math.max(320, Math.round(Number(width) || 1280) & ~1));
  const safeHeight = Math.min(2160, Math.max(240, Math.round(Number(height) || 720) & ~1));
  const safeFps = Math.max(10, Math.min(120, Math.round(Number(fps) || 30)));
  const rawQuality = String(quality || 'high').trim().toLowerCase();
  const safeQuality = ALLOWED_QUALITIES.has(rawQuality) ? rawQuality : 'high';
  const rawTransition = String(transition ?? 'fade').trim().toLowerCase();
  const safeTransition = ALLOWED_TRANSITIONS.has(rawTransition) ? rawTransition : 'fade';
  const rawTransSec = Number(transitionSec);
  const safeTransitionSec = Math.max(0, Math.min(2, Number.isFinite(rawTransSec) ? rawTransSec : 0.4));
  const rawAspect = String(aspect || '16:9').trim().toLowerCase();
  const safeAspect = (rawAspect === '9:16' || rawAspect === 'vertical' || rawAspect === 'portrait') ? '9:16' : '16:9';
  const safeBgmVolume = (() => {
    const n = Number(bgmVolume);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0.25;
  })();

  const emit = (stage, progress, message, extra = {}) => {
    if (typeof onProgress === 'function') {
      const pct = Math.max(0, Math.min(100, Math.round(progress)));
      onProgress({
        stage,
        progress: pct,
        percent: pct,
        message,
        ...extra
      });
    }
  };

  // Validate requested outputName upfront before any heavy parsing or FFmpeg work.
  const rendersDir = path.resolve(root, 'renders');
  if (outputName !== undefined && outputName !== null && String(outputName).trim() !== '') {
    const preChecked = sanitizeMontageOutputName(outputName, 'season_montage');
    const preOut = path.resolve(rendersDir, preChecked);
    if (!isPathInsideDir(rendersDir, preOut)) {
      throw new Error(`Invalid outputName (path traversal not allowed): ${outputName}`);
    }
  }

  emit('plan', 4, `Planning season montage across ${demoPaths.length} demo(s)...`);

  /** @type {Map<string, Record<string, any>>} */
  const summaryCache = new Map();
  const cachedParse = (absPath) => {
    const key = process.platform === 'win32' ? absPath.toLowerCase() : absPath;
    if (summaryCache.has(key)) return summaryCache.get(key);
    const parsed = parseSummaryFn === parseDemoSummary
      ? parseDemoSummarySafely(absPath)
      : parseSummaryFn(absPath);
    summaryCache.set(key, parsed);
    return parsed;
  };

  const plan = buildSeasonMontagePlan({
    demoPaths,
    player,
    minKills,
    tags,
    maxClips,
    transitionSec: safeTransition === 'none' ? 0 : safeTransitionSec,
    parseSummaryFn: cachedParse
  });

  if (plan.clipCount === 0) {
    const errDetail = plan.errors.length > 0
      ? ` (${plan.errors.map((e) => `${path.basename(e.demoPath)}: ${e.error}`).join('; ')})`
      : '';
    throw new Error(
      `No highlights found across ${demoPaths.length} demo(s) for season montage${player ? ` (player="${player}")` : ''}.${errDetail}`
    );
  }

  if (signal?.aborted) throw createAbortError();
  emit('env', 8, 'Checking FFmpeg environment...');
  let env = detectCsDemoEnv({ workspaceRoot: root });
  if (!explicitFfmpegPath && (!env.ffmpeg?.available || !env.ffmpeg.path)) {
    const cwdRoot = path.resolve(process.cwd());
    if (cwdRoot.toLowerCase() !== root.toLowerCase()) {
      const fallbackEnv = detectCsDemoEnv({ workspaceRoot: cwdRoot });
      if (fallbackEnv.ffmpeg?.available && fallbackEnv.ffmpeg.path) {
        env = fallbackEnv;
      }
    }
  }
  const ffmpegPath = explicitFfmpegPath || env.ffmpeg?.path || null;
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
    throw new Error('FFmpeg is not available. Place portable FFmpeg under tools-bin/ffmpeg/bin/ or set FFMPEG_PATH.');
  }
  const ffprobePath = explicitFfprobePath
    || (env.ffprobe?.available && env.ffprobe.path ? env.ffprobe.path : undefined);
  const encoder = pickBestEncoder(env);

  const playerSlug = player
    ? String(player).replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]+/g, '_').replace(/^_|_$/g, '').slice(0, 24)
    : 'season';
  const defaultBase = `montage_${playerSlug || 'season'}_${plan.demoCount}demos_${safeAspect === '9:16' ? '9x16_' : ''}${timestampTag()}`;
  const outputFileName = sanitizeMontageOutputName(outputName, defaultBase);

  fs.mkdirSync(rendersDir, { recursive: true });
  const realRoot = fs.realpathSync(root);
  const realRendersDir = fs.realpathSync(rendersDir);
  if (!isPathInsideDir(realRoot, realRendersDir)) {
    throw new Error('Access denied: renders/ directory escapes workspace root.');
  }

  const outputPath = path.resolve(realRendersDir, outputFileName);
  if (!isPathInsideDir(realRendersDir, outputPath)) {
    throw new Error(`Resolved output path escapes renders directory: ${outputFileName}`);
  }

  const stemName = outputFileName.replace(/\.mp4$/i, '');
  const thumbnailFileName = `${stemName}.jpg`;
  const thumbnailPath = path.resolve(realRendersDir, thumbnailFileName);
  const storyboardFileName = `${outputFileName}.storyboard.json`;
  const storyboardPath = path.resolve(realRendersDir, storyboardFileName);

  const nonce = crypto.randomBytes(4).toString('hex');
  const tempDir = path.join(realRendersDir, `.tmp-montage-${nonce}`);
  fs.mkdirSync(tempDir, { recursive: true });

  const renderedClipPaths = [];
  let newlyComposedWavPath = null;
  let wroteFinalMp4 = false;
  let wroteFinalThumb = false;
  let wroteFinalStoryboard = false;

  try {
    const totalClips = plan.timeline.length;
    const renderSpan = 58; // 10% -> 68%

    for (let i = 0; i < totalClips; i += 1) {
      if (signal?.aborted) throw createAbortError();
      const clip = plan.timeline[i];
      const basePct = 10 + (i / totalClips) * renderSpan;
      const clipSpan = renderSpan / totalClips;
      const clipSlug = String(clip.clipId || `clip_${i + 1}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
      const clipOutPath = path.join(tempDir, `clip_${String(i + 1).padStart(2, '0')}_${clipSlug}.mp4`);
      const summaryKey = process.platform === 'win32' ? clip.demoPath.toLowerCase() : clip.demoPath;
      const parsedDemo = summaryCache.get(summaryKey);

      emit('render', basePct, `Rendering clip [${i + 1}/${totalClips}] ${clip.mapName} R${clip.roundNum} (${clip.playerName || 'Player'})...`, {
        clipIndex: i,
        totalClips
      });

      if (typeof renderClipFn === 'function') {
        const customResult = await renderClipFn({
          clip,
          index: i,
          total: totalClips,
          outputPath: clipOutPath,
          parsedDemo,
          width: safeWidth,
          height: safeHeight,
          fps: safeFps,
          quality: safeQuality,
          engine: safeEngine,
          ffmpegPath,
          encoder,
          signal
        });
        const actualPath = (customResult && typeof customResult === 'object' && typeof customResult.outputPath === 'string')
          ? path.resolve(customResult.outputPath)
          : clipOutPath;
        if (!fs.existsSync(actualPath) || fs.statSync(actualPath).size === 0) {
          throw new Error(`renderClipFn did not produce a valid clip file for clip #${i + 1} (${clip.clipId})`);
        }
        renderedClipPaths.push(actualPath);
      } else {
        const ticksData = extractClipTicks(clip.demoPath, {
          startTick: clip.startTick,
          endTick: clip.endTick,
          tickStep: 2
        });
        const mapMeta = getMapMeta(clip.mapName);
        const radarAsset = resolveRadarImage(mapMeta.name, {
          workspaceRoot: root,
          cs2Dir: env.cs2?.dir || null
        });
        const radarClipInput = {
          id: clip.clipId,
          roundNum: clip.roundNum,
          playerSteamId: clip.playerSteamId,
          playerName: clip.playerName,
          team: clip.team || '',
          killCount: clip.killCount,
          score: clip.score,
          tags: clip.tags,
          title: clip.title,
          startTick: clip.startTick,
          endTick: clip.endTick,
          durationSec: clip.durationSec,
          kills: Array.isArray(clip.kills) ? clip.kills : []
        };
        await renderRadarClip({
          demoPath: clip.demoPath,
          parsedDemo,
          clip: radarClipInput,
          ticksData,
          mapMeta,
          radarImagePath: radarAsset.hasImage ? radarAsset.path : null,
          lowerRadarImagePath: radarAsset.lowerPath ?? null,
          ffmpegPath,
          encoder,
          quality: safeQuality,
          outputPath: clipOutPath,
          width: safeWidth,
          height: safeHeight,
          fps: safeFps,
          onProgress: (info) => {
            const pct = basePct + ((info?.percent || 0) / 100) * clipSpan;
            emit('render', pct, `Rendering clip [${i + 1}/${totalClips}] ${clip.mapName} R${clip.roundNum} (${info?.percent || 0}%)`, {
              clipIndex: i,
              totalClips
            });
          },
          signal
        });
        renderedClipPaths.push(clipOutPath);
      }
    }

    if (signal?.aborted) throw createAbortError();
    const effectiveTransition = renderedClipPaths.length >= 2 && safeTransition !== 'none'
      ? safeTransition
      : 'none';
    const tempConcatPath = path.join(tempDir, 'montage_concat.mp4');
    emit('concat', 70, `Stitching ${renderedClipPaths.length} montage clip(s)...`);
    const concatResult = await concatClips(renderedClipPaths, tempConcatPath, {
      ffmpegPath,
      ffprobePath,
      encoder,
      quality: safeQuality,
      transition: effectiveTransition,
      fadeSec: safeTransitionSec,
      onProgress: (p) => {
        emit('concat', 70 + ((p?.percent || 0) / 100) * 10, `Stitching montage (${p?.percent || 0}%)...`);
      },
      signal
    });

    let currentVideoPath = tempConcatPath;
    let bgmInfo = { applied: false, mode: 'none', id: 'none', name: 'none', volume: 0, ducking: false };
    const rawBgm = bgm === undefined || bgm === null ? 'compose' : String(bgm).trim();
    const lowerBgm = rawBgm.toLowerCase();

    if (rawBgm && lowerBgm !== 'none' && lowerBgm !== 'off') {
      if (signal?.aborted) throw createAbortError();
      const tempBgmPath = path.join(tempDir, 'montage_bgm.mp4');
      if (lowerBgm === 'compose' || lowerBgm === 'auto' || lowerBgm === 'ai' || lowerBgm === 'original') {
        emit('bgm', 82, 'Synthesizing unified kill-synced original BGM...');
        const rawStyle = typeof bgmStyle === 'string' ? bgmStyle.trim().toLowerCase() : 'auto';
        const resolvedStyle = rawStyle && rawStyle !== 'auto'
          ? rawStyle
          : pickAutoMontageBgmStyle(plan);
        const targetBgmDur = Math.max(2, concatResult.durationSec || plan.totalDurationSec || 4);
        const composed = composeOriginalBgm({
          durationSec: targetBgmDur,
          style: resolvedStyle,
          title: bgmTitle || `Season Montage (${plan.clipCount} clips)`,
          ...(bgmBpm !== undefined && bgmBpm !== null && bgmBpm !== '' ? { bpm: Number(bgmBpm) } : {}),
          ...(bgmKey ? { key: bgmKey } : {}),
          ...(bgmScale ? { scale: bgmScale } : {}),
          ...(bgmSeed !== undefined && bgmSeed !== null && bgmSeed !== '' ? { seed: bgmSeed } : {}),
          killTimestampsSec: plan.globalKillTimestampsSec,
          syncKills: true
        });
        const cleanBgmStem = stemName.replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]+/g, '_').slice(0, 44) || 'montage';
        const saved = saveComposedBgm({
          workspaceRoot: root,
          fileName: `montage_${cleanBgmStem}_${resolvedStyle}_${nonce.slice(0, 4)}.wav`,
          wavBuffer: composed.wavBuffer
        });
        newlyComposedWavPath = saved.path;

        if (signal?.aborted) throw createAbortError();
        emit('bgm', 85, `Mixing unified BGM (${composed.score?.title || saved.id})...`);
        const mixed = await mixBgmIntoVideo({
          videoPath: currentVideoPath,
          outputPath: tempBgmPath,
          bgm: saved.id,
          workspaceRoot: root,
          bgmVolume: safeBgmVolume,
          bgmDucking,
          ffmpegPath,
          ffprobePath,
          durationSec: concatResult.durationSec,
          signal
        });
        currentVideoPath = tempBgmPath;
        bgmInfo = {
          applied: mixed.applied,
          mode: 'compose',
          id: saved.id,
          name: composed.score?.title || saved.id,
          fileName: saved.id,
          url: saved.url,
          volume: mixed.volume,
          ducking: mixed.ducking,
          score: composed.score
        };
      } else {
        emit('bgm', 84, `Mixing BGM (${rawBgm})...`);
        const mixed = await mixBgmIntoVideo({
          videoPath: currentVideoPath,
          outputPath: tempBgmPath,
          bgm: rawBgm,
          workspaceRoot: root,
          bgmVolume: safeBgmVolume,
          bgmDucking,
          ffmpegPath,
          ffprobePath,
          durationSec: concatResult.durationSec,
          signal
        });
        currentVideoPath = tempBgmPath;
        bgmInfo = {
          applied: mixed.applied,
          mode: mixed.mode,
          id: mixed.id,
          name: mixed.name,
          ...(mixed.mode === 'file' ? { fileName: mixed.id, url: mixed.url } : {}),
          volume: mixed.volume,
          ducking: mixed.ducking
        };
      }
    }

    let finalWidth = safeWidth;
    let finalHeight = safeHeight;
    if (safeAspect === '9:16') {
      if (signal?.aborted) throw createAbortError();
      emit('vertical', 89, 'Converting season montage to 9:16 vertical shorts (1080x1920)...');
      const tempVerticalPath = path.join(tempDir, 'montage_9x16.mp4');
      const encCandidates = encoder !== 'libx264' ? [encoder, 'libx264'] : ['libx264'];
      let verticalRes = null;
      let verticalErr = null;
      for (const cand of encCandidates) {
        if (signal?.aborted) throw createAbortError();
        try {
          verticalRes = await convertVideoToVerticalShorts({
            ffmpegPath,
            inputPath: currentVideoPath,
            outputPath: tempVerticalPath,
            encoderArgs: buildVerticalEncoderArgs(cand, safeQuality),
            width: 1080,
            height: 1920,
            signal
          });
          break;
        } catch (err) {
          if (err?.name === 'AbortError' || signal?.aborted) throw err;
          verticalErr = err;
          safeUnlink(tempVerticalPath);
        }
      }
      if (!verticalRes) {
        throw verticalErr || new Error('9:16 vertical conversion failed');
      }
      currentVideoPath = tempVerticalPath;
      finalWidth = verticalRes.width;
      finalHeight = verticalRes.height;
    }

    if (signal?.aborted) throw createAbortError();
    emit('thumbnail', 94, 'Extracting montage thumbnail...');
    const tempThumbPath = path.join(tempDir, 'thumb.jpg');
    const thumbAtSec = Math.min(1.5, Math.max(0.2, (concatResult.durationSec || 2) * 0.2));
    let finalThumbPath = null;
    let finalThumbFileName = null;
    let finalThumbUrl = null;
    try {
      await extractThumbnail(currentVideoPath, tempThumbPath, {
        ffmpegPath,
        atSec: thumbAtSec,
        signal
      });
    } catch (thumbErr) {
      if (thumbErr?.name === 'AbortError' || signal?.aborted) throw thumbErr;
      safeUnlink(tempThumbPath);
    }

    if (signal?.aborted) throw createAbortError();
    emit('probe', 97, 'Probing final montage MP4...');
    const probe = ffprobePath ? await probeVideo(currentVideoPath, ffprobePath) : null;

    await renameWithRetry(currentVideoPath, outputPath);
    wroteFinalMp4 = true;

    if (fs.existsSync(tempThumbPath) && fs.statSync(tempThumbPath).size > 0) {
      await renameWithRetry(tempThumbPath, thumbnailPath);
      wroteFinalThumb = true;
      finalThumbPath = thumbnailPath;
      finalThumbFileName = thumbnailFileName;
      finalThumbUrl = `${MEDIA_URL_PREFIX}${encodeURIComponent(thumbnailFileName)}`;
    }

    const outputUrl = `${MEDIA_URL_PREFIX}${encodeURIComponent(outputFileName)}`;
    const storyboardUrl = `${MEDIA_URL_PREFIX}${encodeURIComponent(storyboardFileName)}`;
    const uniqueMaps = [...new Set(plan.timeline.map((c) => c.mapName).filter(Boolean))];
    const finalDurationSec = probe?.durationSec ?? concatResult.durationSec ?? plan.totalDurationSec;
    const finalSizeBytes = probe?.sizeBytes ?? fs.statSync(outputPath).size;

    const storyboardPayload = {
      version: 1,
      kind: 'season-montage',
      renderedAt: new Date().toISOString(),
      engine: safeEngine,
      quality: safeQuality,
      aspect: safeAspect,
      transition: effectiveTransition,
      transitionSec: safeTransitionSec,
      player: plan.player,
      demoCount: plan.demoCount,
      clipCount: plan.clipCount,
      analyzedDemos: plan.analyzedDemos,
      globalKillTimestampsSec: plan.globalKillTimestampsSec,
      timeline: plan.timeline.map(({ kills: _kills, ...rest }) => rest),
      demo: {
        mapName: uniqueMaps.length === 1
          ? uniqueMaps[0]
          : `${plan.demoCount} Demos (${uniqueMaps.slice(0, 3).join(', ')})`,
        tickrate: plan.timeline[0]?.tickrate || 64
      },
      summary: {
        demoCount: plan.demoCount,
        selectedCount: plan.clipCount,
        totalDurationSec: finalDurationSec
      },
      segments: plan.timeline.map((clip) => ({
        order: clip.order,
        id: clip.clipId,
        demoPath: clip.demoPath,
        demoName: clip.demoName,
        mapName: clip.mapName,
        roundNum: clip.roundNum,
        playerName: clip.playerName,
        playerSteamId: clip.playerSteamId,
        killCount: clip.killCount,
        score: clip.score,
        tags: clip.tags,
        title: clip.title,
        startTick: clip.startTick,
        endTick: clip.endTick,
        durationSec: clip.durationSec,
        timelineStartSec: clip.montageStartSec,
        timelineEndSec: clip.montageEndSec,
        killTicks: clip.killTicks
      })),
      bgm: bgmInfo,
      output: {
        fileName: outputFileName,
        url: outputUrl,
        thumbnailFileName: finalThumbFileName,
        thumbnailUrl: finalThumbUrl,
        storyboardFileName,
        storyboardUrl,
        concatMethod: concatResult.method,
        durationSec: finalDurationSec,
        sizeBytes: finalSizeBytes,
        width: probe?.video?.width ?? finalWidth,
        height: probe?.video?.height ?? finalHeight,
        fps: probe?.video?.fps ?? safeFps,
        aspect: safeAspect,
        bgm: bgmInfo
      }
    };

    const tempStoryboardPath = path.join(tempDir, 'storyboard.json');
    fs.writeFileSync(tempStoryboardPath, `${JSON.stringify(storyboardPayload, null, 2)}\n`, 'utf8');
    await renameWithRetry(tempStoryboardPath, storyboardPath);
    wroteFinalStoryboard = true;

    emit('done', 100, `Rendered season montage ${outputFileName}`);

    return {
      kind: 'montage',
      engine: safeEngine,
      quality: safeQuality,
      aspect: safeAspect,
      transition: effectiveTransition,
      transitionSec: safeTransitionSec,
      player: plan.player,
      demoCount: plan.demoCount,
      clipCount: plan.clipCount,
      analyzedDemos: plan.analyzedDemos,
      timeline: storyboardPayload.timeline,
      globalKillTimestampsSec: plan.globalKillTimestampsSec,
      plan,
      encoder: concatResult.encoderUsed !== 'copy' ? concatResult.encoderUsed : encoder,
      concatMethod: concatResult.method,
      bgm: bgmInfo,
      outputPath,
      outputFileName,
      thumbnailPath: finalThumbPath,
      thumbnailFileName: finalThumbFileName,
      storyboardPath,
      storyboardFileName,
      outputUrl,
      thumbnailUrl: finalThumbUrl,
      storyboardUrl,
      probe,
      storyboard: storyboardPayload,
      clips: storyboardPayload.timeline,
      durationSec: finalDurationSec,
      sizeBytes: finalSizeBytes
    };
  } catch (err) {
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
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on Windows.
    }
  }
}
