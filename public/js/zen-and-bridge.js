// Q — Zen Focus Mode, Chat Font Scale, Web Audio Chimes & Terminal Diagnose Prompt Builder
// Vanilla ESM browser module, zero dependencies, strictly XSS-safe DOM.

const STORAGE_KEYS = Object.freeze({
  zenMode: 'q-zen-mode',
  chatFontScale: 'q-chat-font-scale',
  soundEnabled: 'q-sound-enabled',
});

const FONT_SCALE_MIN = 0.85;
const FONT_SCALE_MAX = 1.3;
const FONT_SCALE_DEFAULT = 1;
const FONT_SCALE_STEP_DEFAULT = 0.05;
const MAX_OUTPUT_CHARS = 2500;
const ZEN_EXIT_PILL_ID = 'zen-exit-pill';
const ZEN_EXIT_PILL_LABEL = '退出专注模式 · Esc / Ctrl+Shift+Z';

function readStorage(key, fallback = null) {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const val = localStorage.getItem(key);
    return val === null ? fallback : val;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, String(value));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function clampFontScale(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return FONT_SCALE_DEFAULT;
  return Math.min(FONT_SCALE_MAX, Math.max(FONT_SCALE_MIN, num));
}

function truncateOutput(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const suffix = '\n...（已截断）';
  return `${text.slice(0, MAX_OUTPUT_CHARS - suffix.length)}${suffix}`;
}

function buildFence(content) {
  let fence = '```';
  while (content.includes(fence)) {
    fence += '`';
  }
  return fence;
}

/**
 * Build a concise Chinese prompt asking Q to diagnose and fix a failed terminal command.
 * Trims stdout/stderr to at most 2500 characters each and omits empty sections.
 *
 * @param {object} [options]
 * @param {string} [options.command='']
 * @param {number|string} [options.exitCode=1]
 * @param {string} [options.stdout='']
 * @param {string} [options.stderr='']
 * @param {string} [options.cwd='']
 * @returns {string}
 */
export function buildTerminalDiagnosePrompt(options = {}) {
  const {
    command = '',
    exitCode = 1,
    stdout = '',
    stderr = '',
    cwd = '',
  } = options && typeof options === 'object' ? options : {};

  const cleanCommand = String(command ?? '').trim();
  const cleanCwd = String(cwd ?? '').trim();
  const cleanStdout = truncateOutput(stdout);
  const cleanStderr = truncateOutput(stderr);
  const hasExitCode = exitCode !== undefined && exitCode !== null && String(exitCode).trim() !== '';

  const lines = ['请帮我诊断以下终端命令执行失败的原因，并给出修复方案：'];

  if (cleanCommand) {
    lines.push(`- 命令: \`${cleanCommand.replace(/\r?\n/g, ' ')}\``);
  }
  if (hasExitCode) {
    lines.push(`- 退出码: ${exitCode}`);
  }
  if (cleanCwd) {
    lines.push(`- 工作目录: \`${cleanCwd}\``);
  }

  if (cleanStderr) {
    const fence = buildFence(cleanStderr);
    lines.push('', 'stderr:', `${fence}text`, cleanStderr, fence);
  }

  if (cleanStdout) {
    const fence = buildFence(cleanStdout);
    lines.push('', 'stdout:', `${fence}text`, cleanStdout, fence);
  }

  return lines.join('\n');
}

function styleExitPill(pill) {
  pill.style.position = 'fixed';
  pill.style.top = '12px';
  pill.style.right = '16px';
  pill.style.zIndex = '9999';
  pill.style.alignItems = 'center';
  pill.style.gap = '6px';
  pill.style.padding = '6px 12px';
  pill.style.borderRadius = '999px';
  pill.style.border = '1px solid var(--border-subtle, rgba(255, 255, 255, 0.16))';
  pill.style.background = 'var(--bg-elevated, rgba(24, 24, 27, 0.86))';
  pill.style.color = 'var(--text-primary, #f4f4f5)';
  pill.style.fontSize = '12px';
  pill.style.lineHeight = '1.2';
  pill.style.fontFamily = 'inherit';
  pill.style.cursor = 'pointer';
  pill.style.backdropFilter = 'blur(8px)';
  pill.style.boxShadow = '0 4px 16px rgba(0, 0, 0, 0.24)';
  pill.style.opacity = '0.88';
}

function getAudioContextConstructor() {
  if (typeof globalThis === 'undefined') return null;
  return globalThis.AudioContext || globalThis.webkitAudioContext || null;
}

function scheduleTone(ctx, startTime, {
  freqStart,
  freqEnd = freqStart,
  duration = 0.2,
  gainPeak = 0.06,
  type = 'sine',
}) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freqStart, startTime);
  if (freqEnd !== freqStart) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), startTime + duration);
  }

  const attackEnd = startTime + Math.min(0.015, duration * 0.25);
  gain.gain.setValueAtTime(0.0001, startTime);
  gain.gain.linearRampToValueAtTime(gainPeak, attackEnd);
  gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

  osc.connect(gain);
  gain.connect(ctx.destination);

  osc.onended = () => {
    try {
      osc.disconnect();
      gain.disconnect();
    } catch {
      // Ignore already-disconnected audio nodes.
    }
  };

  osc.start(startTime);
  osc.stop(startTime + duration + 0.01);
}

/**
 * Initialize Zen Focus Mode, Chat Font Scale, and Completion Sound preferences.
 *
 * @param {object} [options]
 * @param {(message: string, type?: string) => void} [options.onToast]
 */
export function initZenAndSound(options = {}) {
  const { onToast } = options && typeof options === 'object' ? options : {};

  let zenEnabled = readStorage(STORAGE_KEYS.zenMode, 'false') === 'true';
  let fontScale = clampFontScale(readStorage(STORAGE_KEYS.chatFontScale, String(FONT_SCALE_DEFAULT)));
  let soundEnabled = readStorage(STORAGE_KEYS.soundEnabled, 'false') === 'true';
  /** @type {AudioContext | null} */
  let audioCtx = null;

  const notify = (message, type = 'info') => {
    if (typeof onToast === 'function') {
      try {
        onToast(message, type);
      } catch {
        // Ignore toast handler failures.
      }
    }
  };

  const syncExitPill = (enabled) => {
    if (typeof document === 'undefined') return;
    let pill = document.getElementById(ZEN_EXIT_PILL_ID);
    if (!pill && !enabled) return;

    if (!pill) {
      if (!document.body) return;
      pill = document.createElement('button');
      pill.id = ZEN_EXIT_PILL_ID;
      pill.type = 'button';
      pill.className = 'zen-exit-pill';
      pill.textContent = ZEN_EXIT_PILL_LABEL;
      pill.setAttribute('aria-label', '退出专注模式');
      styleExitPill(pill);
      document.body.appendChild(pill);
    }

    pill.onclick = () => {
      setZen(false);
    };
    pill.hidden = !enabled;
    pill.style.display = enabled ? 'inline-flex' : 'none';
    pill.setAttribute('aria-hidden', enabled ? 'false' : 'true');
  };

  const applyZenDom = (enabled) => {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.classList.toggle('is-zen-mode', enabled);
    }
    syncExitPill(enabled);
  };

  const applyFontScaleDom = (scale) => {
    if (typeof document !== 'undefined' && document.documentElement && document.documentElement.style) {
      document.documentElement.style.setProperty('--chat-font-scale', String(scale));
    }
  };

  const closeAudioContext = () => {
    if (!audioCtx) return;
    const ctx = audioCtx;
    audioCtx = null;
    try {
      if (ctx.state !== 'closed' && typeof ctx.close === 'function') {
        const res = ctx.close();
        if (res && typeof res.catch === 'function') {
          res.catch(() => {});
        }
      }
    } catch {
      // Ignore AudioContext close errors.
    }
  };

  if (typeof globalThis !== 'undefined' && typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('pagehide', closeAudioContext, { once: true });
  }

  function isZen() {
    return zenEnabled;
  }

  function setZen(enabled, opts = {}) {
    const next = Boolean(enabled);
    const changed = next !== zenEnabled;
    zenEnabled = next;
    writeStorage(STORAGE_KEYS.zenMode, String(next));
    applyZenDom(next);
    if (changed && !opts?.silent) {
      notify(next ? '已进入专注模式（Esc / Ctrl+Shift+Z 退出）' : '已退出专注模式', 'info');
    }
    return zenEnabled;
  }

  function toggleZen() {
    return setZen(!zenEnabled);
  }

  function getFontScale() {
    return fontScale;
  }

  function setFontScale(value, opts = {}) {
    const next = clampFontScale(value);
    const changed = next !== fontScale;
    fontScale = next;
    writeStorage(STORAGE_KEYS.chatFontScale, String(next));
    applyFontScaleDom(next);
    if (changed && !opts?.silent) {
      notify(`对话字号已调整为 ${Math.round(next * 100)}%`, 'info');
    }
    return fontScale;
  }

  function stepFontScale(delta = FONT_SCALE_STEP_DEFAULT) {
    const step = Number(delta);
    if (!Number.isFinite(step)) return fontScale;
    const stepped = Math.round((fontScale + step) * 100) / 100;
    return setFontScale(stepped);
  }

  function isSoundEnabled() {
    return soundEnabled;
  }

  function setSoundEnabled(enabled, opts = {}) {
    const next = Boolean(enabled);
    const changed = next !== soundEnabled;
    soundEnabled = next;
    writeStorage(STORAGE_KEYS.soundEnabled, String(next));
    if (!next) {
      closeAudioContext();
    }
    if (changed && !opts?.silent) {
      notify(next ? '已开启完成提示音' : '已关闭完成提示音', 'info');
    }
    return soundEnabled;
  }

  function playChime(kind = 'done') {
    if (!soundEnabled) return false;
    const AudioCtx = getAudioContextConstructor();
    if (!AudioCtx) return false;

    try {
      if (!audioCtx || audioCtx.state === 'closed') {
        audioCtx = new AudioCtx();
      }
      if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
        const resumed = audioCtx.resume();
        if (resumed && typeof resumed.catch === 'function') {
          resumed.catch(() => {});
        }
      }

      const now = Number.isFinite(audioCtx.currentTime) ? audioCtx.currentTime : 0;

      if (kind === 'approval') {
        // Soft alert ping (E5 -> A5)
        scheduleTone(audioCtx, now, {
          freqStart: 659.25,
          duration: 0.14,
          gainPeak: 0.055,
          type: 'sine',
        });
        scheduleTone(audioCtx, now + 0.11, {
          freqStart: 880,
          duration: 0.2,
          gainPeak: 0.05,
          type: 'sine',
        });
      } else if (kind === 'error') {
        // Low soft pulse (G3 -> E3)
        scheduleTone(audioCtx, now, {
          freqStart: 196.0,
          freqEnd: 174.61,
          duration: 0.16,
          gainPeak: 0.06,
          type: 'triangle',
        });
        scheduleTone(audioCtx, now + 0.15, {
          freqStart: 174.61,
          freqEnd: 155.56,
          duration: 0.22,
          gainPeak: 0.05,
          type: 'triangle',
        });
      } else {
        // 'done': warm two-note fifth (C5 -> G5)
        scheduleTone(audioCtx, now, {
          freqStart: 523.25,
          duration: 0.18,
          gainPeak: 0.055,
          type: 'sine',
        });
        scheduleTone(audioCtx, now + 0.12, {
          freqStart: 783.99,
          duration: 0.28,
          gainPeak: 0.06,
          type: 'sine',
        });
      }

      return true;
    } catch {
      closeAudioContext();
      return false;
    }
  }

  // Hydrate initial DOM state from persisted preferences.
  applyZenDom(zenEnabled);
  applyFontScaleDom(fontScale);

  return {
    isZen,
    setZen,
    toggleZen,
    getFontScale,
    setFontScale,
    stepFontScale,
    isSoundEnabled,
    setSoundEnabled,
    playChime,
  };
}
