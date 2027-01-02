// Q — Procedural Web Audio API Ambient Soundscape Engine
// Vanilla browser ESM, zero build step, zero dependencies, zero external audio assets.

const BUFFER_DURATION_SEC = 4;
const ANALYSER_FFT_SIZE = 128;
const DEFAULT_MASTER_VOLUME = 0.75;
const DEFAULT_PRESET_ID = 'deep_focus';
const PARAM_SMOOTH_TC_SEC = 0.035;
const PLAY_FADE_SEC = 0.22;
const STOP_FADE_SEC = 0.16;
const WAVEFORM_CENTER = 128;

/**
 * @typedef {Object} AmbientChannelMeta
 * @property {string} id
 * @property {string} label
 * @property {string} icon
 * @property {string} desc
 */

/**
 * @typedef {Object} AmbientPreset
 * @property {string} id
 * @property {string} label
 * @property {Readonly<Record<string, number>>} levels
 */

/**
 * @typedef {Object} AmbientEngineState
 * @property {boolean} playing
 * @property {number} masterVolume
 * @property {Record<string, number>} levels
 */

/** @type {readonly Readonly<AmbientChannelMeta>[]} */
export const AMBIENT_CHANNELS = Object.freeze([
  Object.freeze({ id: 'rain', label: '细雨', icon: '🌧️', desc: '柔和粉红噪声雨声' }),
  Object.freeze({ id: 'ocean', label: '海浪', icon: '🌊', desc: '慢速涌动褐噪声海浪' }),
  Object.freeze({ id: 'fire', label: '壁炉', icon: '🔥', desc: '温暖低频木柴噼啪声' }),
  Object.freeze({ id: 'cafe', label: '咖啡馆', icon: '☕', desc: '中频柔和室内环境音' }),
  Object.freeze({ id: 'forest', label: '林风', icon: '🌲', desc: '轻柔扫频林间微风' }),
  Object.freeze({ id: 'alpha', label: 'Alpha 专注波', icon: '🧠', desc: '柔和 200Hz/210Hz 舒缓泛音' }),
]);

/** @type {readonly Readonly<AmbientPreset>[]} */
export const AMBIENT_PRESETS = Object.freeze([
  Object.freeze({
    id: 'deep_focus',
    label: '深度专注',
    levels: Object.freeze({ rain: 0.35, alpha: 0.25 }),
  }),
  Object.freeze({
    id: 'rainy_read',
    label: '雨夜阅读',
    levels: Object.freeze({ rain: 0.55, fire: 0.35 }),
  }),
  Object.freeze({
    id: 'cafe_write',
    label: '咖啡馆写作',
    levels: Object.freeze({ cafe: 0.45, rain: 0.2 }),
  }),
  Object.freeze({
    id: 'zen_relax',
    label: '海浪冥想',
    levels: Object.freeze({ ocean: 0.5, forest: 0.25 }),
  }),
]);

const CHANNEL_BASE_GAIN = Object.freeze({
  rain: 0.62,
  ocean: 0.78,
  fire: 0.8,
  cafe: 0.72,
  forest: 0.66,
  alpha: 0.55,
});

const CHANNEL_ID_SET = new Set(AMBIENT_CHANNELS.map((ch) => ch.id));
const PRESET_MAP = new Map(AMBIENT_PRESETS.map((preset) => [preset.id, preset]));

/**
 * Clamp a numeric value to [0, 1]. Returns null if not finite.
 * @param {number} value
 * @returns {number | null}
 */
function clamp01OrNull(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  if (num <= 0) return 0;
  if (num >= 1) return 1;
  return num;
}

/**
 * Resolve browser AudioContext constructor without throwing in headless/Node environments.
 * @returns {typeof AudioContext | null}
 */
function getAudioContextConstructor() {
  try {
    if (typeof window !== 'undefined' && window) {
      const ctor = window.AudioContext || window.webkitAudioContext;
      if (typeof ctor === 'function') return ctor;
    }
    if (typeof globalThis !== 'undefined' && globalThis) {
      const ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (typeof ctor === 'function') return ctor;
    }
  } catch {
    // Ignore restricted global access.
  }
  return null;
}

/**
 * Apply an equal-power wrap crossfade so a noise array loops seamlessly with zero click.
 * @param {Float32Array} raw Source array of length (targetLength + fadeSamples)
 * @param {Float32Array} out Destination channel data of length targetLength
 * @param {number} fadeSamples
 */
function writeSeamlessLoop(raw, out, fadeSamples) {
  const targetLength = out.length;
  const safeFade = Math.min(fadeSamples, Math.floor(targetLength / 4));

  for (let i = 0; i < targetLength; i += 1) {
    out[i] = raw[i];
  }

  for (let i = 0; i < safeFade; i += 1) {
    const t = i / safeFade;
    const fadeIn = Math.sin(t * Math.PI * 0.5);
    const fadeOut = Math.cos(t * Math.PI * 0.5);
    const mixed = raw[i] * fadeIn + raw[targetLength + i] * fadeOut;
    out[i] = Math.max(-0.98, Math.min(0.98, mixed));
  }
}

/**
 * Build a reusable 4-second stereo pink-noise AudioBuffer (Paul Kellet filter).
 * @param {AudioContext} ctx
 * @returns {AudioBuffer}
 */
function createPinkNoiseBuffer(ctx) {
  const sampleRate = ctx.sampleRate || 44100;
  const length = Math.max(1, Math.floor(sampleRate * BUFFER_DURATION_SEC));
  const fadeSamples = Math.max(1, Math.floor(sampleRate * 0.15));
  const buffer = ctx.createBuffer(2, length, sampleRate);

  for (let ch = 0; ch < 2; ch += 1) {
    const raw = new Float32Array(length + fadeSamples);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;

    // Warm up filter state before recording.
    for (let w = 0; w < 512; w += 1) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.969 * b2 + white * 0.153852;
      b3 = 0.8665 * b3 + white * 0.3104856;
      b4 = 0.55 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.016898;
      b6 = white * 0.115926;
    }

    for (let i = 0; i < raw.length; i += 1) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.969 * b2 + white * 0.153852;
      b3 = 0.8665 * b3 + white * 0.3104856;
      b4 = 0.55 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.016898;
      const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
      b6 = white * 0.115926;
      raw[i] = Math.max(-0.95, Math.min(0.95, pink));
    }

    writeSeamlessLoop(raw, buffer.getChannelData(ch), fadeSamples);
  }

  return buffer;
}

/**
 * Build a reusable 4-second stereo brown-noise AudioBuffer (leaky integrator + DC blocker).
 * @param {AudioContext} ctx
 * @returns {AudioBuffer}
 */
function createBrownNoiseBuffer(ctx) {
  const sampleRate = ctx.sampleRate || 44100;
  const length = Math.max(1, Math.floor(sampleRate * BUFFER_DURATION_SEC));
  const fadeSamples = Math.max(1, Math.floor(sampleRate * 0.18));
  const buffer = ctx.createBuffer(2, length, sampleRate);

  for (let ch = 0; ch < 2; ch += 1) {
    const raw = new Float32Array(length + fadeSamples);
    let lastOut = 0;
    let dcPrevIn = 0;
    let dcPrevOut = 0;

    // Warm up integrator state.
    for (let w = 0; w < 1024; w += 1) {
      const white = Math.random() * 2 - 1;
      lastOut = (lastOut + 0.02 * white) / 1.02;
    }

    for (let i = 0; i < raw.length; i += 1) {
      const white = Math.random() * 2 - 1;
      lastOut = (lastOut + 0.02 * white) / 1.02;
      // Gentle 1-pole DC blocker keeps low rumble warm while eliminating DC drift.
      const hp = 0.9985 * (dcPrevOut + lastOut - dcPrevIn);
      dcPrevIn = lastOut;
      dcPrevOut = hp;
      raw[i] = Math.tanh(hp * 3.4) * 0.88;
    }

    writeSeamlessLoop(raw, buffer.getChannelData(ch), fadeSamples);
  }

  return buffer;
}

/**
 * Build a 4-second stereo sparse soft wood-crackle AudioBuffer for the fireplace channel.
 * @param {AudioContext} ctx
 * @returns {AudioBuffer}
 */
function createCrackleBuffer(ctx) {
  const sampleRate = ctx.sampleRate || 44100;
  const length = Math.max(1, Math.floor(sampleRate * BUFFER_DURATION_SEC));
  const buffer = ctx.createBuffer(2, length, sampleRate);
  const edgeMargin = Math.min(Math.floor(sampleRate * 0.05), Math.floor(length / 8));

  const addPop = (data, startIdx, durationSamples, amp) => {
    const attackSamples = Math.max(4, Math.floor(sampleRate * 0.0005));
    const tau = Math.max(8, durationSamples * 0.28);
    const polarity = Math.random() < 0.5 ? 1 : -1;

    for (let k = 0; k < durationSamples; k += 1) {
      const idx = startIdx + k;
      if (idx < 0 || idx >= data.length) break;
      const attack = k < attackSamples ? k / attackSamples : 1;
      const decay = Math.exp(-k / tau);
      const grain = (Math.random() * 2 - 1) * 0.72 + polarity * 0.28 * Math.exp(-k / (tau * 0.22));
      const sample = data[idx] + grain * amp * attack * decay;
      data[idx] = Math.max(-0.95, Math.min(0.95, sample));
    }
  };

  for (let ch = 0; ch < 2; ch += 1) {
    const data = buffer.getChannelData(ch);
    const usableSpan = Math.max(1, length - edgeMargin * 2);
    const crackleCount = 20 + Math.floor(Math.random() * 10);

    for (let n = 0; n < crackleCount; n += 1) {
      const pos = edgeMargin + Math.floor(Math.random() * usableSpan);
      const durationMs = 3 + Math.random() * 14;
      const durationSamples = Math.max(16, Math.floor((sampleRate * durationMs) / 1000));
      const amp = 0.1 + Math.random() * 0.36;
      addPop(data, pos, durationSamples, amp);

      // Occasional organic micro-cluster (secondary soft snap 12-40ms later).
      if (Math.random() < 0.3) {
        const offsetSamples = Math.floor(sampleRate * (0.012 + Math.random() * 0.028));
        addPop(data, pos + offsetSamples, Math.floor(durationSamples * 0.7), amp * 0.65);
      }
    }
  }

  return buffer;
}

/**
 * Smoothly transition an AudioParam using linearRampToValueAtTime (bounded fade).
 * @param {AudioParam | null | undefined} param
 * @param {number} target
 * @param {number} durationSec
 * @param {AudioContext} ctx
 */
function linearRampParam(param, target, durationSec, ctx) {
  if (!param || !ctx) return;
  const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
  const safeTarget = Number.isFinite(target) ? target : 0;

  try {
    if (typeof param.cancelScheduledValues === 'function') {
      param.cancelScheduledValues(now);
    }
    const currentVal = Number.isFinite(param.value) ? param.value : 0;
    if (typeof param.setValueAtTime === 'function') {
      param.setValueAtTime(currentVal, now);
    }
    if (durationSec <= 0) {
      param.value = safeTarget;
    } else if (typeof param.linearRampToValueAtTime === 'function') {
      param.linearRampToValueAtTime(safeTarget, now + durationSec);
    } else if (typeof param.setTargetAtTime === 'function') {
      param.setTargetAtTime(safeTarget, now, durationSec / 3);
    } else {
      param.value = safeTarget;
    }
  } catch {
    try {
      param.value = safeTarget;
    } catch {
      // Ignore read-only/mocked AudioParam errors.
    }
  }
}

/**
 * Smoothly approach a target AudioParam value using setTargetAtTime (zipper-free slider drag).
 * @param {AudioParam | null | undefined} param
 * @param {number} target
 * @param {number} timeConstantSec
 * @param {AudioContext} ctx
 */
function smoothTargetParam(param, target, timeConstantSec, ctx) {
  if (!param || !ctx) return;
  const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
  const safeTarget = Number.isFinite(target) ? target : 0;

  try {
    if (typeof param.cancelScheduledValues === 'function') {
      param.cancelScheduledValues(now);
    }
    if (typeof param.setTargetAtTime === 'function') {
      param.setTargetAtTime(safeTarget, now, Math.max(0.005, timeConstantSec));
    } else if (typeof param.linearRampToValueAtTime === 'function') {
      const currentVal = Number.isFinite(param.value) ? param.value : 0;
      if (typeof param.setValueAtTime === 'function') {
        param.setValueAtTime(currentVal, now);
      }
      param.linearRampToValueAtTime(safeTarget, now + timeConstantSec * 3);
    } else {
      param.value = safeTarget;
    }
  } catch {
    try {
      param.value = safeTarget;
    } catch {
      // Ignore read-only/mocked AudioParam errors.
    }
  }
}

/**
 * Safely start a looping AudioBufferSourceNode at an optional decorrelation offset.
 * @param {AudioBufferSourceNode} source
 * @param {AudioBuffer} buffer
 * @param {number} [offsetSec=0]
 */
function startLoopingSource(source, buffer, offsetSec = 0) {
  source.buffer = buffer;
  source.loop = true;
  const duration = Number.isFinite(buffer?.duration) && buffer.duration > 0 ? buffer.duration : BUFFER_DURATION_SEC;
  const safeOffset = offsetSec > 0 ? offsetSec % duration : 0;
  try {
    source.start(0, safeOffset);
  } catch {
    source.start(0);
  }
}

/**
 * Build the 6 procedural ambient soundscape signal chains routed into masterGain.
 * @param {AudioContext} ctx
 * @param {GainNode} masterGain
 * @returns {Record<string, { channelGain: GainNode }>}
 */
function buildChannelGraph(ctx, masterGain) {
  const pinkBuffer = createPinkNoiseBuffer(ctx);
  const brownBuffer = createBrownNoiseBuffer(ctx);
  const crackleBuffer = createCrackleBuffer(ctx);

  /** @type {Record<string, { channelGain: GainNode }>} */
  const channels = {};

  const makeChannelGain = () => {
    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.connect(masterGain);
    return gain;
  };

  // 1. Rain: pink noise -> bandpass + highshelf -> slow subtle LFO gain modulation
  {
    const channelGain = makeChannelGain();
    const source = ctx.createBufferSource();
    const bandpass = ctx.createBiquadFilter();
    bandpass.type = 'bandpass';
    bandpass.frequency.value = 1400;
    bandpass.Q.value = 0.55;

    const highshelf = ctx.createBiquadFilter();
    highshelf.type = 'highshelf';
    highshelf.frequency.value = 3200;
    highshelf.gain.value = -6;

    const modGain = ctx.createGain();
    modGain.gain.value = 0.86;

    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.17;
    const lfoDepth = ctx.createGain();
    lfoDepth.gain.value = 0.11;

    lfo.connect(lfoDepth);
    lfoDepth.connect(modGain.gain);

    source.connect(bandpass);
    bandpass.connect(highshelf);
    highshelf.connect(modGain);
    modGain.connect(channelGain);

    startLoopingSource(source, pinkBuffer, 0);
    lfo.start(0);
    channels.rain = { channelGain };
  }

  // 2. Ocean: brown noise -> lowpass -> slow 0.12 Hz sine LFO swell modulating gain & cutoff
  {
    const channelGain = makeChannelGain();
    const source = ctx.createBufferSource();
    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = 480;
    lowpass.Q.value = 0.7;

    const swellGain = ctx.createGain();
    swellGain.gain.value = 0.65;

    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.12;

    const lfoGainDepth = ctx.createGain();
    lfoGainDepth.gain.value = 0.3;

    const lfoFreqDepth = ctx.createGain();
    lfoFreqDepth.gain.value = 260;

    lfo.connect(lfoGainDepth);
    lfoGainDepth.connect(swellGain.gain);

    lfo.connect(lfoFreqDepth);
    lfoFreqDepth.connect(lowpass.frequency);

    source.connect(lowpass);
    lowpass.connect(swellGain);
    swellGain.connect(channelGain);

    startLoopingSource(source, brownBuffer, 0);
    lfo.start(0);
    channels.ocean = { channelGain };
  }

  // 3. Fire: brown noise -> lowpass 240Hz warm rumble + sparse crackle buffer -> bandpass 1800Hz
  {
    const channelGain = makeChannelGain();

    // Warm hearth rumble
    const rumbleSource = ctx.createBufferSource();
    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = 240;
    lowpass.Q.value = 0.8;

    const rumbleGain = ctx.createGain();
    rumbleGain.gain.value = 0.88;

    const flickerLfo = ctx.createOscillator();
    flickerLfo.type = 'sine';
    flickerLfo.frequency.value = 0.33;
    const flickerDepth = ctx.createGain();
    flickerDepth.gain.value = 0.08;

    flickerLfo.connect(flickerDepth);
    flickerDepth.connect(rumbleGain.gain);

    rumbleSource.connect(lowpass);
    lowpass.connect(rumbleGain);
    rumbleGain.connect(channelGain);

    // Sparse wood crackles
    const crackleSource = ctx.createBufferSource();
    const bandpass = ctx.createBiquadFilter();
    bandpass.type = 'bandpass';
    bandpass.frequency.value = 1800;
    bandpass.Q.value = 1.2;

    const crackleGain = ctx.createGain();
    crackleGain.gain.value = 0.72;

    crackleSource.connect(bandpass);
    bandpass.connect(crackleGain);
    crackleGain.connect(channelGain);

    startLoopingSource(rumbleSource, brownBuffer, 1.7);
    startLoopingSource(crackleSource, crackleBuffer, 0);
    flickerLfo.start(0);
    channels.fire = { channelGain };
  }

  // 4. Cafe: pink noise -> bandpass 650Hz (Q=0.9) warm ambient murmur
  {
    const channelGain = makeChannelGain();
    const source = ctx.createBufferSource();
    const bandpass = ctx.createBiquadFilter();
    bandpass.type = 'bandpass';
    bandpass.frequency.value = 650;
    bandpass.Q.value = 0.9;

    const murmurGain = ctx.createGain();
    murmurGain.gain.value = 0.88;

    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.21;
    const lfoDepth = ctx.createGain();
    lfoDepth.gain.value = 0.08;

    lfo.connect(lfoDepth);
    lfoDepth.connect(murmurGain.gain);

    source.connect(bandpass);
    bandpass.connect(murmurGain);
    murmurGain.connect(channelGain);

    startLoopingSource(source, pinkBuffer, 1.33);
    lfo.start(0);
    channels.cafe = { channelGain };
  }

  // 5. Forest: pink noise -> bandpass sweeping gently via 0.08 Hz LFO (350Hz–950Hz)
  {
    const channelGain = makeChannelGain();
    const source = ctx.createBufferSource();
    const bandpass = ctx.createBiquadFilter();
    bandpass.type = 'bandpass';
    bandpass.frequency.value = 650;
    bandpass.Q.value = 1.5;

    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.08;
    const lfoFreqDepth = ctx.createGain();
    lfoFreqDepth.gain.value = 300; // 650 +/- 300 => 350Hz..950Hz

    lfo.connect(lfoFreqDepth);
    lfoFreqDepth.connect(bandpass.frequency);

    source.connect(bandpass);
    bandpass.connect(channelGain);

    startLoopingSource(source, pinkBuffer, 2.67);
    lfo.start(0);
    channels.forest = { channelGain };
  }

  // 6. Alpha: dual gentle sine oscillators (200Hz + 210Hz => 10Hz beat) through lowpass at low gain
  {
    const channelGain = makeChannelGain();
    const oscA = ctx.createOscillator();
    oscA.type = 'sine';
    oscA.frequency.value = 200;

    const oscB = ctx.createOscillator();
    oscB.type = 'sine';
    oscB.frequency.value = 210;

    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = 420;
    lowpass.Q.value = 0.5;

    const toneGain = ctx.createGain();
    toneGain.gain.value = 0.14;

    if (typeof ctx.createStereoPanner === 'function') {
      const panA = ctx.createStereoPanner();
      panA.pan.value = -0.35;
      const panB = ctx.createStereoPanner();
      panB.pan.value = 0.35;
      oscA.connect(panA);
      panA.connect(lowpass);
      oscB.connect(panB);
      panB.connect(lowpass);
    } else {
      oscA.connect(lowpass);
      oscB.connect(lowpass);
    }

    lowpass.connect(toneGain);
    toneGain.connect(channelGain);

    oscA.start(0);
    oscB.start(0);
    channels.alpha = { channelGain };
  }

  return channels;
}

/**
 * Create a self-contained procedural Web Audio API ambient soundscape mixer engine.
 * Lazily initializes AudioContext strictly on user interaction and degrades gracefully
 * in headless, Node, or unsupported browser environments.
 */
export function createAmbientAudioEngine() {
  /** @type {AudioContext | null} */
  let ctx = null;
  /** @type {GainNode | null} */
  let masterGain = null;
  /** @type {AnalyserNode | null} */
  let analyser = null;
  /** @type {Record<string, { channelGain: GainNode }> | null} */
  let channelNodes = null;

  let playing = false;
  let masterVolume = DEFAULT_MASTER_VOLUME;
  /** @type {Record<string, number>} */
  const levels = {};
  for (const ch of AMBIENT_CHANNELS) {
    levels[ch.id] = 0;
  }

  /** @type {ReturnType<typeof setTimeout> | null} */
  let suspendTimer = null;

  const clearPendingSuspend = () => {
    if (suspendTimer !== null) {
      clearTimeout(suspendTimer);
      suspendTimer = null;
    }
  };

  const hasAnyActiveChannel = () => {
    for (const ch of AMBIENT_CHANNELS) {
      if ((levels[ch.id] || 0) > 0) return true;
    }
    return false;
  };

  const getChannelTargetGain = (id) => {
    const level = levels[id] || 0;
    const base = CHANNEL_BASE_GAIN[id] ?? 0.65;
    return level * base;
  };

  /**
   * Lazily create AudioContext, master bus, analyser, and all 6 channel DSP chains.
   * Never throws if AudioContext is unavailable or blocked.
   * @returns {boolean}
   */
  const ensureAudioGraph = () => {
    if (ctx && masterGain && analyser && channelNodes) {
      if (ctx.state !== 'closed') return true;
      ctx = null;
      masterGain = null;
      analyser = null;
      channelNodes = null;
    }

    const AudioCtxCtor = getAudioContextConstructor();
    if (!AudioCtxCtor) return false;

    try {
      const nextCtx = new AudioCtxCtor();
      const nextMaster = nextCtx.createGain();
      nextMaster.gain.value = 0;

      const nextAnalyser = nextCtx.createAnalyser();
      nextAnalyser.fftSize = ANALYSER_FFT_SIZE;
      if ('smoothingTimeConstant' in nextAnalyser) {
        nextAnalyser.smoothingTimeConstant = 0.8;
      }

      nextMaster.connect(nextAnalyser);
      nextAnalyser.connect(nextCtx.destination);

      const nextChannels = buildChannelGraph(nextCtx, nextMaster);

      ctx = nextCtx;
      masterGain = nextMaster;
      analyser = nextAnalyser;
      channelNodes = nextChannels;
      return true;
    } catch {
      ctx = null;
      masterGain = null;
      analyser = null;
      channelNodes = null;
      return false;
    }
  };

  const syncAllChannelGains = () => {
    if (!ctx || !channelNodes) return;
    for (const ch of AMBIENT_CHANNELS) {
      const node = channelNodes[ch.id];
      if (!node) continue;
      smoothTargetParam(node.channelGain.gain, getChannelTargetGain(ch.id), PARAM_SMOOTH_TC_SEC, ctx);
    }
  };

  const startPlayback = () => {
    clearPendingSuspend();
    if (!ensureAudioGraph() || !ctx || !masterGain) {
      playing = false;
      return false;
    }

    try {
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        const promise = ctx.resume();
        if (promise && typeof promise.catch === 'function') {
          promise.catch(() => {});
        }
      }
    } catch {
      // Ignore autoplay/resume errors.
    }

    playing = true;
    syncAllChannelGains();
    linearRampParam(masterGain.gain, masterVolume, PLAY_FADE_SEC, ctx);
    return true;
  };

  const suspendPlayback = () => {
    clearPendingSuspend();
    playing = false;

    if (!ctx || !masterGain) return;

    const activeCtx = ctx;
    if (activeCtx.state === 'suspended' || activeCtx.state === 'closed') {
      linearRampParam(masterGain.gain, 0, 0, activeCtx);
      return;
    }

    linearRampParam(masterGain.gain, 0, STOP_FADE_SEC, activeCtx);

    const delayMs = Math.ceil(STOP_FADE_SEC * 1000) + 25;
    suspendTimer = setTimeout(() => {
      suspendTimer = null;
      if (playing || ctx !== activeCtx) return;
      try {
        if (activeCtx.state === 'running' && typeof activeCtx.suspend === 'function') {
          const promise = activeCtx.suspend();
          if (promise && typeof promise.catch === 'function') {
            promise.catch(() => {});
          }
        }
      } catch {
        // Ignore suspend errors.
      }
    }, delayMs);

    if (suspendTimer && typeof suspendTimer.unref === 'function') {
      suspendTimer.unref();
    }
  };

  /**
   * Whether the current runtime exposes Web Audio API (`AudioContext` / `webkitAudioContext`).
   * @returns {boolean}
   */
  function isSupported() {
    return getAudioContextConstructor() !== null;
  }

  /**
   * Whether the ambient engine is actively playing.
   * @returns {boolean}
   */
  function isPlaying() {
    return playing;
  }

  /**
   * Return an immutable-safe snapshot of current playback state, master volume, and channel levels.
   * @returns {AmbientEngineState}
   */
  function getState() {
    return {
      playing,
      masterVolume,
      levels: { ...levels },
    };
  }

  /**
   * Set a single channel's mix level (clamped 0..1) and ramp its gain smoothly.
   * Lazily initializes AudioContext and starts playback when level > 0.
   * @param {string} id
   * @param {number} level01
   * @returns {number}
   */
  function setChannelLevel(id, level01) {
    if (!CHANNEL_ID_SET.has(id)) return 0;
    const clamped = clamp01OrNull(level01);
    if (clamped === null) return levels[id];

    levels[id] = clamped;

    if (clamped > 0) {
      if (!playing) {
        startPlayback();
      } else if (ctx && channelNodes && channelNodes[id]) {
        smoothTargetParam(
          channelNodes[id].channelGain.gain,
          getChannelTargetGain(id),
          PARAM_SMOOTH_TC_SEC,
          ctx,
        );
      }
    } else {
      if (ctx && channelNodes && channelNodes[id]) {
        smoothTargetParam(channelNodes[id].channelGain.gain, 0, PARAM_SMOOTH_TC_SEC, ctx);
      }
      if (playing && !hasAnyActiveChannel()) {
        suspendPlayback();
      }
    }

    return levels[id];
  }

  /**
   * Set master output volume (clamped 0..1) and smoothly ramp masterGain when playing.
   * @param {number} vol01
   * @returns {number}
   */
  function setMasterVolume(vol01) {
    const clamped = clamp01OrNull(vol01);
    if (clamped === null) return masterVolume;

    masterVolume = clamped;
    if (playing && ctx && masterGain) {
      smoothTargetParam(masterGain.gain, masterVolume, PARAM_SMOOTH_TC_SEC, ctx);
    }
    return masterVolume;
  }

  /**
   * Apply a mood preset (setting omitted channels to 0) and start playing.
   * @param {string} presetId
   * @returns {boolean}
   */
  function applyPreset(presetId) {
    const preset = PRESET_MAP.get(presetId);
    if (!preset) return false;

    for (const ch of AMBIENT_CHANNELS) {
      const next = clamp01OrNull(preset.levels[ch.id] ?? 0);
      levels[ch.id] = next === null ? 0 : next;
    }

    if (hasAnyActiveChannel()) {
      startPlayback();
    } else {
      suspendPlayback();
    }
    return true;
  }

  /**
   * Pause or resume playback cleanly. If all levels are 0 on play, applies `deep_focus` automatically.
   * @returns {boolean} New playing state.
   */
  function togglePlay() {
    if (playing) {
      suspendPlayback();
      return false;
    }

    if (!hasAnyActiveChannel()) {
      applyPreset(DEFAULT_PRESET_ID);
      return playing;
    }

    return startPlayback();
  }

  /**
   * Smoothly ramp master gain to 0 and suspend the AudioContext.
   */
  function stopAll() {
    suspendPlayback();
  }

  /**
   * Populate a Uint8Array with live time-domain waveform samples when playing,
   * or a flat center line (128) when idle or unsupported.
   * @param {Uint8Array} [targetArray]
   * @returns {Uint8Array}
   */
  function getWaveformData(targetArray) {
    const target =
      targetArray instanceof Uint8Array
        ? targetArray
        : new Uint8Array(analyser?.fftSize || ANALYSER_FFT_SIZE);

    if (playing && analyser && typeof analyser.getByteTimeDomainData === 'function') {
      try {
        if (target.length > analyser.fftSize) {
          target.fill(WAVEFORM_CENTER);
        }
        analyser.getByteTimeDomainData(target);
        return target;
      } catch {
        // Fall through to flat idle center line.
      }
    }

    target.fill(WAVEFORM_CENTER);
    return target;
  }

  return {
    isSupported,
    isPlaying,
    getState,
    setChannelLevel,
    setMasterVolume,
    applyPreset,
    togglePlay,
    stopAll,
    getWaveformData,
  };
}
