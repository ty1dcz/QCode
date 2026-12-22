/**
 * Pure-Node original BGM composer & polyphonic stereo WAV synthesizer for CS2 highlight reels.
 *
 * Capabilities:
 *  - Zero external npm dependencies and zero copyrighted samples.
 *  - Synthesizes 48 kHz 16-bit stereo PCM WAV with band-limited oscillators,
 *    adsr envelopes, resonant biquad filtering, stereo ping-pong delay,
 *    Schroeder-lite reverb, soft tape saturation, and peak normalization.
 *  - Supports both automatic composition driven by a CS2 highlight storyboard
 *    (style matched to weapons/clutches + risers & sub-drops synced to every kill timestamp)
 *    and agent-authored custom scores (`key`, `scale`, `bpm`, `chordProgression`, `melodyNotes`, `bassNotes`).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BGM_SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const MAX_DURATION_SEC = 300;
const MIN_DURATION_SEC = 2;
const MAX_KILL_TIMESTAMPS = 64;
const KILL_CLUSTER_MIN_GAP_SEC = 0.15;
const MAX_PATTERN_NOTES = 128;
const MAX_TITLE_LENGTH = 160;
const TARGET_PEAK = 0.89; // ~ -1 dBFS headroom before mix scaling

const NOTE_OFFSETS = Object.freeze({
  C: 0,
  'C#': 1,
  DB: 1,
  D: 2,
  'D#': 3,
  EB: 3,
  E: 4,
  F: 5,
  'F#': 6,
  GB: 6,
  G: 7,
  'G#': 8,
  AB: 8,
  A: 9,
  'A#': 10,
  BB: 10,
  B: 11,
});

const CANONICAL_KEYS = Object.freeze([
  'C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B',
]);

export const BGM_SCALES = Object.freeze({
  minor: [0, 2, 3, 5, 7, 8, 10],
  major: [0, 2, 4, 5, 7, 9, 11],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  harmonic_minor: [0, 2, 3, 5, 7, 8, 11],
  pentatonic_minor: [0, 3, 5, 7, 10],
});

/**
 * Curated fragmovie composition profiles. Every field can be overridden by the Agent or user.
 */
export const BGM_STYLES = Object.freeze({
  epic: {
    id: 'epic',
    name: '史诗电音 (Epic)',
    bpm: 124,
    key: 'D',
    scale: 'minor',
    progression: ['i', 'VI', 'III', 'VII'],
    kickSteps: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0],
    snareSteps: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0],
    hatSteps: [0, 0, 0.7, 0, 0, 0, 0.75, 0.4, 0, 0, 0.7, 0, 0, 0.35, 0.85, 0.45],
    leadStyle: 'pluck',
    bassStyle: 'pulse',
    padLevel: 0.24,
    leadLevel: 0.22,
    bassLevel: 0.34,
    drumLevel: 0.56,
    filterCutoff: 2400,
    reverbMix: 0.26,
    delayMix: 0.20,
    description: '宏大推进和弦 + 4/4 重低音鼓点，适合 AWP 四杀/五杀燃向集锦',
  },
  phonk: {
    id: 'phonk',
    name: '暗黑卡点 (Phonk)',
    bpm: 132,
    key: 'F#',
    scale: 'phrygian',
    progression: ['i', 'i', 'II', 'VII'],
    kickSteps: [1, 0, 0, 0.75, 0, 0, 0.9, 0, 1, 0, 0, 0, 0, 0.7, 0, 0.5],
    snareSteps: [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0.35],
    hatSteps: [0.6, 0.35, 0.7, 0.35, 0.6, 0.45, 0.8, 0.5, 0.6, 0.35, 0.7, 0.35, 0.65, 0.55, 0.9, 0.65],
    leadStyle: 'cowbell',
    bassStyle: 'sub808',
    padLevel: 0.14,
    leadLevel: 0.28,
    bassLevel: 0.44,
    drumLevel: 0.62,
    filterCutoff: 2100,
    reverbMix: 0.18,
    delayMix: 0.18,
    description: '牛铃金属主旋律 + 重型 808 低频，强烈击杀卡点冲击感',
  },
  trap: {
    id: 'trap',
    name: '燃系节拍 (Trap)',
    bpm: 140,
    key: 'A',
    scale: 'minor',
    progression: ['i', 'VI', 'iv', 'V'],
    kickSteps: [1, 0, 0, 0, 0, 0, 0.8, 0, 0, 0, 0.95, 0, 0, 0, 0, 0.5],
    snareSteps: [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0.3, 0],
    hatSteps: [0.7, 0.3, 0.6, 0.35, 0.75, 0.4, 0.65, 0.55, 0.7, 0.3, 0.85, 0.7, 0.6, 0.4, 0.9, 0.6],
    leadStyle: 'bell',
    bassStyle: 'sub808',
    padLevel: 0.16,
    leadLevel: 0.24,
    bassLevel: 0.42,
    drumLevel: 0.60,
    filterCutoff: 2800,
    reverbMix: 0.24,
    delayMix: 0.24,
    description: '高速 808 律动 + 滚奏踩镲 + 清脆钟音旋律，适合连杀突破高光',
  },
  synthwave: {
    id: 'synthwave',
    name: '复古合成波 (Synthwave)',
    bpm: 110,
    key: 'E',
    scale: 'minor',
    progression: ['i', 'VII', 'VI', 'VII'],
    kickSteps: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
    snareSteps: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0],
    hatSteps: [0.55, 0, 0.7, 0, 0.55, 0, 0.7, 0, 0.55, 0, 0.7, 0, 0.55, 0, 0.85, 0.4],
    leadStyle: 'saw',
    bassStyle: 'arp8',
    padLevel: 0.28,
    leadLevel: 0.20,
    bassLevel: 0.30,
    drumLevel: 0.52,
    filterCutoff: 2000,
    reverbMix: 0.32,
    delayMix: 0.26,
    description: '温暖模拟合成器铺底 + 八分贝斯推进，电影感十足',
  },
  cinematic: {
    id: 'cinematic',
    name: '电影氛围 (Cinematic)',
    bpm: 96,
    key: 'C',
    scale: 'harmonic_minor',
    progression: ['i', 'VI', 'iv', 'V'],
    kickSteps: [1, 0, 0, 0, 0, 0, 0.55, 0, 0, 0, 0.75, 0, 0, 0, 0, 0],
    snareSteps: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.65, 0, 0, 0],
    hatSteps: [0.3, 0, 0, 0.25, 0, 0, 0.35, 0, 0.3, 0, 0, 0.25, 0, 0, 0.4, 0],
    leadStyle: 'bell',
    bassStyle: 'sustain',
    padLevel: 0.32,
    leadLevel: 0.20,
    bassLevel: 0.32,
    drumLevel: 0.46,
    filterCutoff: 1800,
    reverbMix: 0.38,
    delayMix: 0.22,
    description: '深沉心跳大鼓 + 弦乐感铺底，适合 1vX 残局翻盘与狙击慢镜',
  },
  rock: {
    id: 'rock',
    name: '摇滚驱动 (Rock)',
    bpm: 128,
    key: 'G',
    scale: 'minor',
    progression: ['i', 'VII', 'VI', 'v'],
    kickSteps: [1, 0, 0, 0.6, 0, 0, 0.85, 0, 1, 0, 0.7, 0, 0, 0, 0.6, 0],
    snareSteps: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0.3],
    hatSteps: [0.7, 0, 0.55, 0, 0.75, 0, 0.55, 0, 0.7, 0, 0.55, 0, 0.75, 0, 0.9, 0.45],
    leadStyle: 'guitar',
    bassStyle: 'arp8',
    padLevel: 0.22,
    leadLevel: 0.26,
    bassLevel: 0.32,
    drumLevel: 0.60,
    filterCutoff: 2900,
    reverbMix: 0.20,
    delayMix: 0.16,
    description: '失真五度强力和弦 + 紧凑摇滚鼓组，适合刚枪对决集锦',
  },
});

const STYLE_KEYS = Object.freeze(Object.keys(BGM_STYLES));

// --- Deterministic PRNG ---

function hashSeed(input) {
  if (typeof input === 'number' && Number.isFinite(input)) {
    return (Math.floor(input) >>> 0) || 0x9e3779b9;
  }
  const str = String(input ?? 'q-cs-bgm');
  const buf = crypto.createHash('sha256').update(str).digest();
  return buf.readUInt32LE(0) || 0x9e3779b9;
}

function createRng(seed) {
  let state = hashSeed(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- Music Theory Helpers ---

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function midiToFreq(midi) {
  return 440 * 2 ** ((midi - 69) / 12);
}

function normalizeKey(rawKey, fallback = 'D') {
  if (!rawKey || typeof rawKey !== 'string') return fallback;
  const cleaned = rawKey.trim().replace(/\s*m(in(or)?)?$/i, '').replace(/\s*maj(or)?$/i, '').toUpperCase();
  if (Object.hasOwn(NOTE_OFFSETS, cleaned)) {
    return CANONICAL_KEYS[NOTE_OFFSETS[cleaned]];
  }
  return fallback;
}

function normalizeScale(rawScale, fallback = 'minor') {
  if (!rawScale || typeof rawScale !== 'string') return fallback;
  const k = rawScale.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (Object.hasOwn(BGM_SCALES, k)) return k;
  if (k.startsWith('maj')) return 'major';
  if (k.startsWith('phryg')) return 'phrygian';
  if (k.startsWith('dor')) return 'dorian';
  if (k.startsWith('harm')) return 'harmonic_minor';
  if (k.startsWith('pent')) return 'pentatonic_minor';
  return fallback;
}

/**
 * Parse a scientific note name like `"D4"`, `"F#3"`, `"Bb4"`, or numeric MIDI value.
 * Returns `null` for rests (`null`, `""`, `"-"`, `"R"`).
 */
export function parseNoteToMidi(token) {
  if (token === null || token === undefined) return null;
  if (typeof token === 'number' && Number.isFinite(token)) {
    return clamp(Math.round(token), 24, 108);
  }
  const s = String(token).trim();
  if (!s || s === '-' || s === '.' || /^r(est)?$/i.test(s)) return null;
  const m = /^([A-Ga-g])([#b]?)(-?\d)$/.exec(s);
  if (!m) return null;
  const noteName = `${m[1].toUpperCase()}${m[2] ? m[2].toUpperCase() : ''}`;
  const semitone = Object.hasOwn(NOTE_OFFSETS, noteName) ? NOTE_OFFSETS[noteName] : undefined;
  if (semitone === undefined) return null;
  const octave = Number(m[3]);
  return clamp((octave + 1) * 12 + semitone, 24, 108);
}

function midiToNoteName(midi) {
  const m = clamp(Math.round(midi), 0, 127);
  const name = CANONICAL_KEYS[m % 12];
  const octave = Math.floor(m / 12) - 1;
  return `${name}${octave}`;
}

const ROMAN_MAP = Object.freeze({
  i: 0,
  ii: 1,
  iii: 2,
  iv: 3,
  v: 4,
  vi: 5,
  vii: 6,
});

function parseDegreeIndex(token) {
  if (typeof token === 'number' && Number.isFinite(token)) {
    return Math.abs(Math.round(token)) % 7;
  }
  const raw = String(token || 'i').trim().toLowerCase().replace(/[^iv]/g, '');
  return Object.hasOwn(ROMAN_MAP, raw) ? ROMAN_MAP[raw] : 0;
}

function getScaleMidi(rootPc, scaleArr, degree, octave) {
  const len = scaleArr.length;
  const normDeg = ((degree % len) + len) % len;
  const octShift = Math.floor(degree / len);
  return (octave + 1 + octShift) * 12 + rootPc + scaleArr[normDeg];
}

function buildChord(rootPc, scaleArr, degreeToken, baseOctave = 3) {
  const deg = parseDegreeIndex(degreeToken);
  const isPowerChord = String(degreeToken || '').includes('5');
  const rootMidi = getScaleMidi(rootPc, scaleArr, deg, baseOctave);
  if (isPowerChord) {
    return [rootMidi, rootMidi + 7, rootMidi + 12];
  }
  const third = getScaleMidi(rootPc, scaleArr, deg + 2, baseOctave);
  const fifth = getScaleMidi(rootPc, scaleArr, deg + 4, baseOctave);
  const seventh = getScaleMidi(rootPc, scaleArr, deg + 6, baseOctave);
  return [rootMidi, third, fifth, seventh];
}

// --- Band-Limited Oscillators & DSP ---

function softTanh(x) {
  if (x > 3) return 1;
  if (x < -3) return -1;
  const x2 = x * x;
  return x * (27 + x2) / (27 + 9 * x2);
}

function polyBlep(t, dt) {
  if (t < dt) {
    const u = t / dt;
    return u + u - u * u - 1;
  }
  if (t > 1 - dt) {
    const u = (t - 1) / dt;
    return u * u + u + u + 1;
  }
  return 0;
}

function oscSaw(phase, dt) {
  const p = phase - Math.floor(phase);
  return 2 * p - 1 - polyBlep(p, dt);
}

function oscSquare(phase, dt, pulseWidth = 0.5) {
  const p = phase - Math.floor(phase);
  let y = p < pulseWidth ? 1 : -1;
  y += polyBlep(p, dt);
  y -= polyBlep((p + 1 - pulseWidth) % 1, dt);
  return y;
}

function oscTri(phase) {
  const p = phase - Math.floor(phase);
  return 4 * Math.abs(p - 0.5) - 1;
}

function addSample(left, right, idx, sigL, sigR) {
  if (idx < 0 || idx >= left.length) return;
  left[idx] += sigL;
  right[idx] += sigR;
}

function panGains(pan) {
  const p = clamp(pan, -1, 1);
  const angle = (p + 1) * Math.PI * 0.25;
  return [Math.cos(angle), Math.sin(angle)];
}

// --- Instrument Synthesizers ---

function renderKick(L, R, startIdx, amp, styleId) {
  const dur = styleId === 'cinematic' ? 0.55 : 0.34;
  const n = Math.min(Math.floor(dur * BGM_SAMPLE_RATE), L.length - startIdx);
  if (n <= 0 || startIdx < 0) return;
  const baseFreq = styleId === 'cinematic' ? 46 : styleId === 'phonk' ? 52 : 55;
  const pitchEnv = styleId === 'cinematic' ? 120 : 155;
  let phase = 0;
  for (let i = 0; i < n; i += 1) {
    const t = i / BGM_SAMPLE_RATE;
    const freq = baseFreq + pitchEnv * Math.exp(-t * 36);
    phase += freq / BGM_SAMPLE_RATE;
    const body = Math.sin(2 * Math.PI * phase) * Math.exp(-t * (styleId === 'cinematic' ? 5.2 : 9.2));
    const click = t < 0.008 ? Math.sin(2 * Math.PI * 1600 * t) * Math.exp(-t * 480) * 0.35 : 0;
    const s = softTanh((body + click) * 1.45) * amp;
    addSample(L, R, startIdx + i, s, s);
  }
}

function renderSnare(L, R, startIdx, amp, rng, styleId) {
  const dur = styleId === 'synthwave' ? 0.32 : 0.21;
  const n = Math.min(Math.floor(dur * BGM_SAMPLE_RATE), L.length - startIdx);
  if (n <= 0 || startIdx < 0) return;
  let phase = 0;
  let lp = 0;
  const decay = styleId === 'synthwave' ? 9.5 : 18.0;
  for (let i = 0; i < n; i += 1) {
    const t = i / BGM_SAMPLE_RATE;
    phase += (185 + 90 * Math.exp(-t * 42)) / BGM_SAMPLE_RATE;
    const tone = Math.sin(2 * Math.PI * phase) * Math.exp(-t * 28) * 0.45;
    const raw = rng() * 2 - 1;
    lp += 0.38 * (raw - lp);
    const hp = raw - lp * 0.55;
    const snap = hp * Math.exp(-t * decay) * (styleId === 'trap' || styleId === 'phonk' ? 0.78 : 0.65);
    const s = softTanh((tone + snap) * 1.35) * amp;
    addSample(L, R, startIdx + i, s * 0.96, s * 1.04);
  }
}

function renderHat(L, R, startIdx, amp, open, rng, pan = 0) {
  const dur = open ? 0.19 : 0.055;
  const n = Math.min(Math.floor(dur * BGM_SAMPLE_RATE), L.length - startIdx);
  if (n <= 0 || startIdx < 0) return;
  const [gL, gR] = panGains(pan);
  let prev = 0;
  const decay = open ? 18 : 62;
  for (let i = 0; i < n; i += 1) {
    const t = i / BGM_SAMPLE_RATE;
    const raw = rng() * 2 - 1;
    const hp = raw - prev;
    prev = raw * 0.92;
    const metallic = (
      Math.sin(2 * Math.PI * 6230 * t) * 0.16
      + Math.sin(2 * Math.PI * 8420 * t) * 0.14
    );
    const s = (hp * 0.62 + metallic) * Math.exp(-t * decay) * amp;
    addSample(L, R, startIdx + i, s * gL, s * gR);
  }
}

function renderBassNote(L, R, startIdx, durSec, midi, amp, bassStyle) {
  const n = Math.min(Math.floor(durSec * BGM_SAMPLE_RATE), L.length - startIdx);
  if (n <= 0 || startIdx < 0) return;
  const freq = midiToFreq(midi);
  const dt = freq / BGM_SAMPLE_RATE;
  let ph1 = 0;
  let ph2 = 0.23;
  let lp = 0;
  const rel = Math.min(0.06, durSec * 0.3);
  for (let i = 0; i < n; i += 1) {
    const t = i / BGM_SAMPLE_RATE;
    const att = Math.min(1, t / 0.008);
    const relEnv = t > durSec - rel ? Math.max(0, (durSec - t) / rel) : 1;
    let s;
    if (bassStyle === 'sub808') {
      const pitchBend = 1 + 0.5 * Math.exp(-t * 28);
      ph1 += (freq * pitchBend) / BGM_SAMPLE_RATE;
      const body = Math.sin(2 * Math.PI * ph1) * Math.exp(-t * 2.4);
      s = softTanh(body * 1.9) * att * relEnv;
    } else if (bassStyle === 'sustain') {
      ph1 += dt;
      ph2 += (dt * 2);
      const raw = Math.sin(2 * Math.PI * ph1) * 0.8 + oscSaw(ph2, dt * 2) * 0.25;
      lp += 0.06 * (raw - lp);
      s = lp * att * relEnv;
    } else {
      ph1 += dt;
      ph2 += dt * 1.004;
      const raw = Math.sin(2 * Math.PI * ph1) * 0.55 + (oscSaw(ph1, dt) + oscSaw(ph2, dt)) * 0.3;
      const alpha = bassStyle === 'arp8' ? 0.14 : 0.10 + 0.12 * Math.exp(-t * 14);
      lp += alpha * (raw - lp);
      const punch = bassStyle === 'pulse' ? Math.exp(-t * 3.8) * 0.55 + 0.45 : Math.exp(-t * 2.5) * 0.4 + 0.6;
      s = softTanh(lp * 1.45) * att * relEnv * punch;
    }
    addSample(L, R, startIdx + i, s * amp, s * amp);
  }
}

function renderPadChord(L, R, startIdx, durSec, chordMidis, amp, cutoffHz, isRock = false) {
  const n = Math.min(Math.floor(durSec * BGM_SAMPLE_RATE), L.length - startIdx);
  if (n <= 0 || startIdx < 0) return;
  const voices = chordMidis.map((m, idx) => {
    const f = midiToFreq(m);
    return {
      dtA: (f * 0.996) / BGM_SAMPLE_RATE,
      dtB: (f * 1.004) / BGM_SAMPLE_RATE,
      phA: (idx * 0.17) % 1,
      phB: (idx * 0.31 + 0.4) % 1,
      pan: chordMidis.length > 1 ? -0.55 + (idx / (chordMidis.length - 1)) * 1.1 : 0,
    };
  });
  const alpha = clamp((2 * Math.PI * cutoffHz) / BGM_SAMPLE_RATE, 0.015, 0.35);
  let lpL = 0;
  let lpR = 0;
  const attSec = Math.min(0.32, durSec * 0.25);
  const relSec = Math.min(0.45, durSec * 0.3);
  const norm = 1 / Math.max(1, voices.length);
  for (let i = 0; i < n; i += 1) {
    const t = i / BGM_SAMPLE_RATE;
    const env = Math.min(1, t / attSec) * (t > durSec - relSec ? Math.max(0, (durSec - t) / relSec) : 1);
    let sumL = 0;
    let sumR = 0;
    for (const v of voices) {
      v.phA += v.dtA;
      v.phB += v.dtB;
      const raw = isRock
        ? softTanh((oscSaw(v.phA, v.dtA) + oscSquare(v.phB, v.dtB, 0.45)) * 1.8)
        : (oscSaw(v.phA, v.dtA) * 0.55 + oscTri(v.phB) * 0.45);
      const [gL, gR] = panGains(v.pan);
      sumL += raw * gL;
      sumR += raw * gR;
    }
    lpL += alpha * (sumL * norm - lpL);
    lpR += alpha * (sumR * norm - lpR);
    addSample(L, R, startIdx + i, lpL * env * amp, lpR * env * amp);
  }
}

function renderLeadNote(L, R, startIdx, durSec, midi, amp, leadStyle, pan = 0) {
  const n = Math.min(Math.floor(durSec * BGM_SAMPLE_RATE), L.length - startIdx);
  if (n <= 0 || startIdx < 0) return;
  const freq = midiToFreq(midi);
  const dt = freq / BGM_SAMPLE_RATE;
  const [gL, gR] = panGains(pan);
  let ph1 = 0;
  let ph2 = 0;
  let lp = 0;
  for (let i = 0; i < n; i += 1) {
    const t = i / BGM_SAMPLE_RATE;
    const att = Math.min(1, t / 0.005);
    let s;
    if (leadStyle === 'cowbell') {
      // Classic phonk dual-square detuned FM cowbell character
      ph1 += dt;
      ph2 += dt * 1.483;
      const raw = oscSquare(ph1, dt, 0.5) * 0.55 + oscSquare(ph2, dt * 1.483, 0.45) * 0.45;
      lp += 0.24 * (raw - lp);
      s = softTanh(lp * 1.4) * Math.exp(-t * 10.5) * att;
    } else if (leadStyle === 'bell') {
      ph1 += dt;
      ph2 += dt * 2.0;
      const mod = Math.sin(2 * Math.PI * ph2 * 1.5) * 1.6 * Math.exp(-t * 9);
      s = (Math.sin(2 * Math.PI * ph1 + mod) * 0.72 + Math.sin(2 * Math.PI * ph2) * 0.22) * Math.exp(-t * 4.5) * att;
    } else if (leadStyle === 'guitar') {
      ph1 += dt;
      ph2 += dt * 1.498;
      const raw = oscSaw(ph1, dt) * 0.6 + oscSaw(ph2, dt * 1.498) * 0.4;
      lp += 0.22 * (softTanh(raw * 2.4) - lp);
      s = lp * Math.exp(-t * 5.2) * att;
    } else if (leadStyle === 'saw') {
      ph1 += dt * 0.997;
      ph2 += dt * 1.003;
      const raw = (oscSaw(ph1, dt) + oscSaw(ph2, dt)) * 0.5;
      const alpha = 0.08 + 0.20 * Math.exp(-t * 7);
      lp += alpha * (raw - lp);
      s = lp * Math.exp(-t * 3.8) * att;
    } else {
      // Bright stereo pluck
      ph1 += dt;
      ph2 += dt * 2;
      const raw = oscSaw(ph1, dt) * 0.65 + oscTri(ph2) * 0.35;
      const alpha = 0.07 + 0.28 * Math.exp(-t * 13);
      lp += alpha * (raw - lp);
      s = lp * Math.exp(-t * 6.5) * att;
    }
    addSample(L, R, startIdx + i, s * amp * gL, s * amp * gR);
  }
}

function renderKillRiser(L, R, killIdx, rng, amp = 0.22) {
  const riserSec = 0.65;
  const riserSamples = Math.floor(riserSec * BGM_SAMPLE_RATE);
  const start = killIdx - riserSamples;
  let lp = 0;
  let ph = 0;
  for (let i = 0; i < riserSamples; i += 1) {
    const idx = start + i;
    if (idx < 0 || idx >= L.length) continue;
    const p = i / riserSamples;
    const env = p * p * (1 - Math.max(0, (p - 0.94) / 0.06));
    const raw = rng() * 2 - 1;
    const alpha = 0.03 + 0.42 * p * p;
    lp += alpha * (raw - lp);
    const sweepFreq = 160 + 1100 * p * p;
    ph += sweepFreq / BGM_SAMPLE_RATE;
    const tone = Math.sin(2 * Math.PI * ph) * 0.22;
    const pan = (p - 0.5) * 0.7;
    const [gL, gR] = panGains(pan);
    const s = (lp * 0.78 + tone) * env * amp;
    L[idx] += s * gL;
    R[idx] += s * gR;
  }
}

function renderKillImpactDrop(L, R, killIdx, rootMidi, rng, amp = 0.52) {
  const durSec = 1.15;
  const n = Math.min(Math.floor(durSec * BGM_SAMPLE_RATE), L.length - killIdx);
  if (n <= 0 || killIdx < 0) return;
  const baseFreq = midiToFreq(Math.max(28, rootMidi - 12));
  let ph = 0;
  let prev = 0;
  for (let i = 0; i < n; i += 1) {
    const t = i / BGM_SAMPLE_RATE;
    const freq = baseFreq * (1 + 2.4 * Math.exp(-t * 14));
    ph += freq / BGM_SAMPLE_RATE;
    const subDrop = softTanh(Math.sin(2 * Math.PI * ph) * 1.8) * Math.exp(-t * 3.1) * 0.75;
    const raw = rng() * 2 - 1;
    const crash = (raw - prev * 0.85) * Math.exp(-t * 4.8) * 0.26;
    prev = raw;
    const sL = (subDrop + crash * 1.05) * amp;
    const sR = (subDrop + crash * 0.95) * amp;
    L[killIdx + i] += sL;
    R[killIdx + i] += sR;
  }
}

// --- Master Stereo Delay + Lite Reverb + Normalization ---

function applyStereoSpaceAndMaster(L, R, { delayMix, reverbMix, bpm, durationSec }) {
  const total = L.length;
  // 1. Stereo dotted-eighth ping-pong delay
  if (delayMix > 0.01) {
    const delaySec = clamp((60 / bpm) * 0.75, 0.16, 0.65);
    const dSamples = Math.min(Math.floor(delaySec * BGM_SAMPLE_RATE), Math.floor(total * 0.5));
    const fb = 0.34;
    const dL = new Float32Array(dSamples);
    const dR = new Float32Array(dSamples);
    let ptr = 0;
    for (let i = 0; i < total; i += 1) {
      const readL = dL[ptr];
      const readR = dR[ptr];
      dL[ptr] = L[i] * 0.55 + readR * fb;
      dR[ptr] = R[i] * 0.55 + readL * fb;
      L[i] += readL * delayMix;
      R[i] += readR * delayMix;
      ptr = (ptr + 1) % dSamples;
    }
  }

  // 2. Parallel 3-comb stereo reverb tail
  if (reverbMix > 0.01) {
    const taps = [
      { l: 1489, r: 1621, g: 0.48 },
      { l: 2111, r: 2267, g: 0.42 },
      { l: 3001, r: 3163, g: 0.34 },
    ];
    const bufs = taps.map((t) => ({
      l: new Float32Array(t.l),
      r: new Float32Array(t.r),
      pL: 0,
      pR: 0,
      dampL: 0,
      dampR: 0,
      g: t.g,
    }));
    for (let i = 0; i < total; i += 1) {
      const dryL = L[i];
      const dryR = R[i];
      let wetL = 0;
      let wetR = 0;
      for (const b of bufs) {
        const yL = b.l[b.pL];
        const yR = b.r[b.pR];
        b.dampL += 0.25 * (yL - b.dampL);
        b.dampR += 0.25 * (yR - b.dampR);
        b.l[b.pL] = dryL + b.dampL * b.g;
        b.r[b.pR] = dryR + b.dampR * b.g;
        b.pL = (b.pL + 1) % b.l.length;
        b.pR = (b.pR + 1) % b.r.length;
        wetL += yL;
        wetR += yR;
      }
      L[i] = dryL + (wetL / bufs.length) * reverbMix;
      R[i] = dryR + (wetR / bufs.length) * reverbMix;
    }
  }

  // 3. Soft glue saturation + clean intro/outro fades + peak normalize
  const fadeInSamples = Math.min(Math.floor(Math.min(0.45, durationSec * 0.12) * BGM_SAMPLE_RATE), total);
  const fadeOutSamples = Math.min(Math.floor(Math.min(1.4, durationSec * 0.22) * BGM_SAMPLE_RATE), total);
  let peak = 0;
  for (let i = 0; i < total; i += 1) {
    let env = 1;
    if (i < fadeInSamples) env = i / Math.max(1, fadeInSamples);
    else if (i >= total - fadeOutSamples) env = (total - 1 - i) / Math.max(1, fadeOutSamples);
    const sL = softTanh(L[i] * 1.15) * env;
    const sR = softTanh(R[i] * 1.15) * env;
    L[i] = sL;
    R[i] = sR;
    const aL = Math.abs(sL);
    const aR = Math.abs(sR);
    if (aL > peak) peak = aL;
    if (aR > peak) peak = aR;
  }

  if (peak > 1e-5) {
    const gain = TARGET_PEAK / peak;
    for (let i = 0; i < total; i += 1) {
      L[i] *= gain;
      R[i] *= gain;
    }
  }
}

function encodeStereoWav(L, R, sampleRate = BGM_SAMPLE_RATE) {
  const numSamples = L.length;
  const dataBytes = numSamples * CHANNELS * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(CHANNELS, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * CHANNELS * 2, 28); // Byte rate
  buf.writeUInt16LE(CHANNELS * 2, 32); // Block align
  buf.writeUInt16LE(16, 34); // Bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  let offset = 44;
  for (let i = 0; i < numSamples; i += 1) {
    const sL = clamp(L[i], -1, 1);
    const sR = clamp(R[i], -1, 1);
    buf.writeInt16LE(sL < 0 ? Math.round(sL * 32768) : Math.round(sL * 32767), offset);
    buf.writeInt16LE(sR < 0 ? Math.round(sR * 32768) : Math.round(sR * 32767), offset + 2);
    offset += 4;
  }
  return buf;
}

// --- Storyboard Analysis & Style Recommendation ---

/**
 * Derive exact video-timeline kill timestamps (seconds from 0) and a recommended
 * musical style from a CS2 highlight storyboard (correctly handling split `subSegments`).
 *
 * @param {object | null | undefined} storyboard
 * @returns {{ durationSec: number, killTimestampsSec: number[], recommendedStyle: string, summary: string }}
 */
export function analyzeStoryboardForBgm(storyboard) {
  const tickrate = Number(storyboard?.demo?.tickrate) > 0 ? Number(storyboard.demo.tickrate) : 64;
  const segments = Array.isArray(storyboard?.segments) ? storyboard.segments : [];
  /** @type {number[]} */
  const killTimestampsSec = [];
  let cursorSec = 0;
  let awpKills = 0;
  let clutchCount = 0;
  let totalKills = 0;
  let multiKillMax = 0;

  for (const seg of segments) {
    const tags = Array.isArray(seg?.tags) ? seg.tags.map((t) => String(t).toUpperCase()) : [];
    if (tags.includes('CLUTCH')) clutchCount += 1;
    multiKillMax = Math.max(multiKillMax, Number(seg?.killCount) || 0);

    const parts = Array.isArray(seg?.subSegments) && seg.subSegments.length > 0
      ? seg.subSegments
      : [{ startTick: seg?.startTick, endTick: seg?.endTick, durationSec: seg?.durationSec, kills: seg?.kills }];

    for (const part of parts) {
      const partStartTick = Number(part?.startTick) || 0;
      const rawPartDur = Number(part?.durationSec);
      const tickDur = (Number(part?.endTick) - partStartTick) / tickrate;
      const partDur = Math.max(
        0.5,
        Number.isFinite(rawPartDur) && rawPartDur > 0
          ? rawPartDur
          : (Number.isFinite(tickDur) && tickDur > 0 ? tickDur : 0),
      );
      const kills = Array.isArray(part?.kills) ? part.kills : [];
      for (const k of kills) {
        totalKills += 1;
        if (String(k?.weapon || '').toLowerCase().includes('awp')) awpKills += 1;
        const relSec = (Number(k?.tick) - partStartTick) / tickrate;
        if (Number.isFinite(relSec) && relSec >= -0.2 && relSec <= partDur + 0.2) {
          killTimestampsSec.push(Number((cursorSec + clamp(relSec, 0, partDur)).toFixed(3)));
        }
      }
      cursorSec += partDur;
    }
  }

  killTimestampsSec.sort((a, b) => a - b);
  const totalDur = Math.max(
    MIN_DURATION_SEC,
    Number(storyboard?.output?.durationSec ?? storyboard?.summary?.totalDurationSec ?? cursorSec) || cursorSec || 12,
  );

  let recommendedStyle = 'epic';
  if (totalKills > 0 && awpKills / totalKills >= 0.5) {
    recommendedStyle = clutchCount > 0 ? 'cinematic' : 'epic';
  } else if (clutchCount > 0 && multiKillMax <= 3) {
    recommendedStyle = 'cinematic';
  } else if (multiKillMax >= 4) {
    recommendedStyle = 'phonk';
  } else if (totalKills >= 6) {
    recommendedStyle = 'trap';
  }

  return {
    durationSec: Number(totalDur.toFixed(3)),
    killTimestampsSec,
    recommendedStyle,
    summary: `${totalKills} kills (${awpKills} AWP, ${clutchCount} clutch) -> ${recommendedStyle}`,
  };
}

function generateProceduralMelody(rng, rootPc, scaleArr, prog, leadStyle) {
  const octave = leadStyle === 'cowbell' ? 5 : 4;
  /** @type {Array<number | null>} */
  const pattern = [];
  for (let bar = 0; bar < prog.length; bar += 1) {
    const deg = parseDegreeIndex(prog[bar]);
    const motif = [deg, deg + 2, deg + 4, deg + 2, deg + 3, deg + 4, deg + 1, deg];
    for (let s = 0; s < 16; s += 1) {
      if (leadStyle === 'bell') {
        const hit = s === 0 || s === 6 || s === 10 || s === 14;
        if (hit && rng() > 0.15) {
          const noteDeg = motif[Math.floor(s / 2) % motif.length];
          pattern.push(getScaleMidi(rootPc, scaleArr, noteDeg + (rng() > 0.8 ? 7 : 0), octave));
        } else {
          pattern.push(null);
        }
      } else if (leadStyle === 'cowbell') {
        const hit = s === 0 || s === 3 || s === 6 || s === 8 || s === 11 || s === 14;
        if (hit && rng() > 0.12) {
          const pick = deg + [0, 0, 2, 4, 5, 3][Math.floor(rng() * 6)];
          pattern.push(getScaleMidi(rootPc, scaleArr, pick, octave));
        } else {
          pattern.push(null);
        }
      } else {
        const hit = s % 2 === 0 || (rng() > 0.72);
        if (hit && rng() > 0.22) {
          const noteDeg = motif[Math.floor(s / 2) % motif.length] + (s >= 12 && rng() > 0.55 ? 2 : 0);
          pattern.push(getScaleMidi(rootPc, scaleArr, noteDeg, octave));
        } else {
          pattern.push(null);
        }
      }
    }
  }
  return pattern;
}

function sectionEnergy(t, durationSec, curve, killTimestampsSec) {
  const frac = durationSec > 0 ? clamp(t / durationSec, 0, 1) : 0;
  let base = 1;
  if (curve === 'flat') base = 0.92;
  else if (curve === 'build') base = 0.55 + 0.5 * frac;
  else if (curve === 'wave') base = 0.72 + 0.28 * Math.sin(frac * Math.PI * 2 - Math.PI * 0.5);
  else {
    // climax: tense intro -> surging middle -> peak finale -> gentle tail
    if (frac < 0.15) base = 0.58 + (frac / 0.15) * 0.24;
    else if (frac < 0.88) base = 0.82 + ((frac - 0.15) / 0.73) * 0.26;
    else base = 1.08 - ((frac - 0.88) / 0.12) * 0.28;
  }

  for (const kt of killTimestampsSec) {
    const dt = t - kt;
    if (dt >= -0.05 && dt <= 1.6) {
      base = Math.min(1.18, base + 0.14 * Math.exp(-Math.max(0, dt) * 1.6));
    }
  }
  return clamp(base, 0.45, 1.18);
}

/**
 * List metadata for all built-in original composition styles.
 */
export function listBgmComposeStyles() {
  return STYLE_KEYS.map((id) => {
    const s = BGM_STYLES[id];
    return {
      id: s.id,
      name: s.name,
      bpm: s.bpm,
      key: s.key,
      scale: s.scale,
      progression: [...s.progression],
      description: s.description,
    };
  });
}

/**
 * Compose and synthesize an original stereo 48kHz 16-bit WAV music track in memory.
 *
 * @param {{
 *   durationSec: number,
 *   style?: string,
 *   mood?: string,
 *   title?: string,
 *   bpm?: number,
 *   key?: string,
 *   scale?: string,
 *   chordProgression?: Array<string | number>,
 *   melodyNotes?: Array<string | number | null>,
 *   bassNotes?: Array<string | number | null>,
 *   drumDensity?: number,
 *   killTimestampsSec?: number[],
 *   syncKills?: boolean,
 *   energyCurve?: 'build' | 'flat' | 'wave' | 'climax',
 *   seed?: number | string,
 * }} options
 * @returns {{ wavBuffer: Buffer, durationSec: number, sampleRate: number, channels: number, score: object }}
 */
export function composeOriginalBgm(options = {}) {
  const rawStyle = String(options.style || options.mood || 'epic').trim().toLowerCase();
  const profile = Object.hasOwn(BGM_STYLES, rawStyle) ? BGM_STYLES[rawStyle] : BGM_STYLES.epic;
  const durationSec = clamp(
    Number.isFinite(Number(options.durationSec)) ? Number(options.durationSec) : 20,
    MIN_DURATION_SEC,
    MAX_DURATION_SEC,
  );
  const bpm = clamp(
    Number.isFinite(Number(options.bpm)) ? Math.round(Number(options.bpm)) : profile.bpm,
    70,
    180,
  );
  const key = normalizeKey(options.key, profile.key);
  const scale = normalizeScale(options.scale, profile.scale);
  const keyUpper = key.toUpperCase();
  const rootPc = Object.hasOwn(NOTE_OFFSETS, keyUpper) ? NOTE_OFFSETS[keyUpper] : 2;
  const scaleArr = Object.hasOwn(BGM_SCALES, scale) ? BGM_SCALES[scale] : BGM_SCALES.minor;
  const progression = Array.isArray(options.chordProgression) && options.chordProgression.length > 0
    ? options.chordProgression.slice(0, 8).map((c) => String(c))
    : [...profile.progression];
  const drumDensity = clamp(
    Number.isFinite(Number(options.drumDensity)) ? Number(options.drumDensity) : 1,
    0.2,
    1.5,
  );
  const energyCurve = ['build', 'flat', 'wave', 'climax'].includes(options.energyCurve)
    ? options.energyCurve
    : 'climax';
  const seed = options.seed ?? `${profile.id}-${key}-${scale}-${bpm}-${Math.round(durationSec * 10)}`;
  const rng = createRng(seed);
  const syncKills = options.syncKills !== false;
  const killTimestampsSec = [];
  if (syncKills && Array.isArray(options.killTimestampsSec)) {
    const sortedKills = options.killTimestampsSec
      .map((t) => Number(t))
      .filter((t) => Number.isFinite(t) && t >= 0 && t <= durationSec)
      .sort((a, b) => a - b);
    for (const kt of sortedKills) {
      if (killTimestampsSec.length >= MAX_KILL_TIMESTAMPS) break;
      if (killTimestampsSec.length === 0 || kt - killTimestampsSec[killTimestampsSec.length - 1] >= KILL_CLUSTER_MIN_GAP_SEC) {
        killTimestampsSec.push(kt);
      }
    }
  }

  const totalSamples = Math.max(BGM_SAMPLE_RATE, Math.round(durationSec * BGM_SAMPLE_RATE));
  const L = new Float32Array(totalSamples);
  const R = new Float32Array(totalSamples);

  const beatSec = 60 / bpm;
  const stepSec = beatSec / 4; // 16th note
  const barSec = beatSec * 4;
  const totalSteps = Math.ceil(durationSec / stepSec);
  const totalBars = Math.ceil(durationSec / barSec);

  // Build melody & bass patterns (Agent-authored notes take precedence over procedural generation).
  /** @type {Array<number | null>} */
  const customMelody = Array.isArray(options.melodyNotes) && options.melodyNotes.length > 0
    ? options.melodyNotes.slice(0, MAX_PATTERN_NOTES).map(parseNoteToMidi)
    : null;
  const melodyPattern = customMelody || generateProceduralMelody(rng, rootPc, scaleArr, progression, profile.leadStyle);

  /** @type {Array<number | null>} */
  const customBass = Array.isArray(options.bassNotes) && options.bassNotes.length > 0
    ? options.bassNotes.slice(0, MAX_PATTERN_NOTES).map(parseNoteToMidi)
    : null;

  // 1. Harmonic pad chords per bar
  for (let bar = 0; bar < totalBars; bar += 1) {
    const startSec = bar * barSec;
    const energy = sectionEnergy(startSec, durationSec, energyCurve, killTimestampsSec);
    const degToken = progression[bar % progression.length];
    const chord = buildChord(rootPc, scaleArr, degToken, 3);
    renderPadChord(
      L,
      R,
      Math.floor(startSec * BGM_SAMPLE_RATE),
      Math.min(barSec * 1.04, durationSec - startSec),
      chord,
      profile.padLevel * energy,
      profile.filterCutoff * (0.65 + 0.35 * energy),
      profile.id === 'rock',
    );
  }

  // 2. Step sequencer: drums, bass, lead melody
  for (let step = 0; step < totalSteps; step += 1) {
    const startSec = step * stepSec;
    if (startSec >= durationSec) break;
    const bar = Math.floor(step / 16);
    const stepInBar = step % 16;
    const startIdx = Math.floor(startSec * BGM_SAMPLE_RATE);
    const energy = sectionEnergy(startSec, durationSec, energyCurve, killTimestampsSec);
    const degToken = progression[bar % progression.length];
    const bassRootMidi = getScaleMidi(rootPc, scaleArr, parseDegreeIndex(degToken), 2);
    const isIntroSparse = durationSec >= 10 && bar === 0 && energyCurve !== 'flat';

    // Drums
    const kickVel = profile.kickSteps[stepInBar] * drumDensity;
    if (kickVel > 0.05 && (!isIntroSparse || stepInBar % 8 === 0)) {
      renderKick(L, R, startIdx, profile.drumLevel * 0.68 * Math.min(1.2, kickVel) * energy, profile.id);
    }
    const snareVel = profile.snareSteps[stepInBar] * drumDensity;
    if (snareVel > 0.05 && !isIntroSparse) {
      renderSnare(L, R, startIdx, profile.drumLevel * 0.44 * Math.min(1.2, snareVel) * energy, rng, profile.id);
    }
    const hatVel = profile.hatSteps[stepInBar] * drumDensity;
    if (hatVel > 0.05 && (!isIntroSparse || stepInBar % 4 === 2)) {
      const open = stepInBar === 14 && profile.id !== 'cinematic';
      const pan = stepInBar % 2 === 0 ? -0.22 : 0.22;
      renderHat(L, R, startIdx, profile.drumLevel * 0.22 * Math.min(1.2, hatVel) * energy, open, rng, pan);
    }

    // Bass
    if (customBass) {
      const customNote = customBass[step % customBass.length];
      if (customNote !== null) {
        renderBassNote(L, R, startIdx, stepSec * 1.85, customNote, profile.bassLevel * energy, profile.bassStyle);
      }
    } else if (profile.bassStyle === 'sustain') {
      if (stepInBar === 0) {
        renderBassNote(L, R, startIdx, barSec, bassRootMidi, profile.bassLevel * energy, 'sustain');
      }
    } else if (profile.bassStyle === 'sub808') {
      if (kickVel > 0.4) {
        const subNote = stepInBar === 10 ? bassRootMidi + 3 : bassRootMidi;
        renderBassNote(L, R, startIdx, stepSec * 3.5, subNote, profile.bassLevel * energy, 'sub808');
      }
    } else if (profile.bassStyle === 'arp8') {
      if (stepInBar % 2 === 0) {
        const shift = stepInBar % 8 === 6 ? 12 : 0;
        renderBassNote(L, R, startIdx, stepSec * 1.7, bassRootMidi + shift, profile.bassLevel * energy, 'arp8');
      }
    } else if (stepInBar % 4 === 0 || (stepInBar === 14 && energy > 0.85)) {
      renderBassNote(L, R, startIdx, stepSec * 2.8, bassRootMidi, profile.bassLevel * energy, 'pulse');
    }

    // Lead melody
    const leadMidi = melodyPattern[step % melodyPattern.length];
    if (leadMidi !== null && (!isIntroSparse || stepInBar % 4 === 0)) {
      const noteDur = profile.leadStyle === 'bell' ? stepSec * 3.2 : stepSec * 1.9;
      const pan = Math.sin(step * 0.45) * 0.34;
      renderLeadNote(L, R, startIdx, noteDur, leadMidi, profile.leadLevel * energy, profile.leadStyle, pan);
    }
  }

  // 3. Highlight kill-sync risers & sub-drops
  const rootImpactMidi = getScaleMidi(rootPc, scaleArr, 0, 2);
  for (const kt of killTimestampsSec) {
    const killIdx = Math.floor(kt * BGM_SAMPLE_RATE);
    renderKillRiser(L, R, killIdx, rng, 0.22);
    renderKillImpactDrop(L, R, killIdx, rootImpactMidi, rng, 0.48);
  }

  // 4. Space, saturation, fades, normalize
  applyStereoSpaceAndMaster(L, R, {
    delayMix: profile.delayMix,
    reverbMix: profile.reverbMix,
    bpm,
    durationSec,
  });

  const wavBuffer = encodeStereoWav(L, R, BGM_SAMPLE_RATE);
  const melodyPreview = melodyPattern
    .slice(0, 16)
    .map((m) => (m === null ? '-' : midiToNoteName(m)));

  return {
    wavBuffer,
    durationSec: Number((totalSamples / BGM_SAMPLE_RATE).toFixed(3)),
    sampleRate: BGM_SAMPLE_RATE,
    channels: CHANNELS,
    score: {
      title: typeof options.title === 'string' && options.title.trim()
        ? options.title.trim().slice(0, MAX_TITLE_LENGTH)
        : `${profile.name} (${key} ${scale})`,
      style: profile.id,
      styleName: profile.name,
      bpm,
      key,
      scale,
      chordProgression: progression,
      melodySource: customMelody ? 'agent-custom' : 'procedural',
      melodyPreview,
      energyCurve,
      drumDensity,
      killSyncCount: killTimestampsSec.length,
      killTimestampsSec,
      seed: hashSeed(seed),
    },
  };
}

/**
 * Validate and save a composed WAV track strictly inside `<workspaceRoot>/bgm/`.
 *
 * @param {{ workspaceRoot?: string, fileName?: string, wavBuffer: Buffer }} params
 * @returns {{ id: string, name: string, path: string, sizeBytes: number, url: string }}
 */
export function saveComposedBgm({ workspaceRoot = process.cwd(), fileName, wavBuffer }) {
  if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length <= 44) {
    throw new Error('wavBuffer must be a non-empty WAV Buffer');
  }
  const root = path.resolve(workspaceRoot);
  const bgmDir = path.resolve(root, 'bgm');
  fs.mkdirSync(bgmDir, { recursive: true });
  const realRoot = fs.realpathSync(root);
  const realBgmDir = fs.realpathSync(bgmDir);
  const dirRel = path.relative(realRoot, realBgmDir);
  if (!dirRel || dirRel.startsWith('..') || path.isAbsolute(dirRel)) {
    throw new Error('Access denied: bgm/ symlink escapes workspace root.');
  }

  let safeBase;
  if (fileName && typeof fileName === 'string' && fileName.trim()) {
    const raw = fileName.trim();
    if (raw.includes('/') || raw.includes('\\') || raw.includes('..') || /^[a-zA-Z]:/.test(raw)) {
      throw new Error('Invalid BGM fileName: provide a plain basename without path separators or "..".');
    }
    safeBase = path.basename(raw).replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]+/g, '_');
    if (!safeBase.toLowerCase().endsWith('.wav')) {
      safeBase = `${safeBase.replace(/\.[^.]+$/, '')}.wav`;
    }
    const stem = safeBase.replace(/\.wav$/i, '');
    const baseStem = safeBase.split('.')[0];
    if (
      safeBase.startsWith('.')
      || !stem
      || /^_+$/.test(stem)
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(baseStem)
    ) {
      throw new Error('Invalid BGM fileName.');
    }
  } else {
    const tag = crypto.randomBytes(3).toString('hex');
    safeBase = `q_bgm_${Date.now().toString(36)}_${tag}.wav`;
  }

  const targetPath = path.resolve(realBgmDir, safeBase);
  const rel = path.relative(realBgmDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Access denied: BGM destination escapes bgm/.');
  }
  const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, wavBuffer);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }

  return {
    id: safeBase,
    name: safeBase,
    path: targetPath,
    sizeBytes: wavBuffer.length,
    url: `/api/cs-demo/bgm/file/${encodeURIComponent(safeBase)}`,
  };
}
