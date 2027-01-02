// Q — Life Hub Dashboard Modal (Pomodoro Ring Timer, Procedural Ambient Mixer,
// 90-Day Habit Heatmap & Quick Captures).
// Vanilla browser ESM, zero build step, zero extra dependencies, strictly XSS-safe DOM.

import { showToast } from './state.js';
import {
  AMBIENT_CHANNELS,
  AMBIENT_PRESETS,
  createAmbientAudioEngine,
} from './ambient-audio.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const STYLE_ELEMENT_ID = 'life-hub-modal-styles';
const DELETE_CONFIRM_MS = 3600;

const POMODORO_MODES = Object.freeze([
  { id: 'pomodoro', label: '25/5 番茄', shortLabel: '番茄专注', minutes: 25, breakMinutes: 5, phase: 'focus' },
  { id: 'deep', label: '50/10 深度', shortLabel: '深度工作', minutes: 50, breakMinutes: 10, phase: 'focus' },
  { id: 'sprint', label: '15/3 冲刺', shortLabel: '短时冲刺', minutes: 15, breakMinutes: 3, phase: 'focus' },
  { id: 'break', label: '5 分钟休息', shortLabel: '短暂休息', minutes: 5, breakMinutes: 0, phase: 'break' },
]);

const FALLBACK_AMBIENT_CHANNELS = Object.freeze([
  { id: 'rain', label: '细雨', icon: '🌧️', description: '柔和粉红噪声雨声', defaultVolume: 0 },
  { id: 'ocean', label: '海浪', icon: '🌊', description: '慢速涌动褐噪声海浪', defaultVolume: 0 },
  { id: 'fire', label: '壁炉', icon: '🔥', description: '温暖低频木柴噼啪声', defaultVolume: 0 },
  { id: 'cafe', label: '咖啡馆', icon: '☕', description: '中频柔和室内环境音', defaultVolume: 0 },
  { id: 'forest', label: '林风', icon: '🌲', description: '轻柔扫频林间微风', defaultVolume: 0 },
  { id: 'alpha', label: 'Alpha 专注波', icon: '🧠', description: '柔和 200Hz/210Hz 舒缓泛音', defaultVolume: 0 },
]);

const PRESET_ICON_FALLBACKS = Object.freeze({
  deep_focus: '🎯',
  'deep-focus': '🎯',
  rainy_read: '📖',
  'rainy-reading': '📖',
  cafe_write: '✍️',
  'cafe-writing': '✍️',
  zen_relax: '🌊',
  'ocean-meditation': '🌊',
});

const FALLBACK_AMBIENT_PRESETS = Object.freeze([
  {
    id: 'deep_focus',
    label: '深度专注',
    icon: '🎯',
    levels: { rain: 0.35, alpha: 0.25 },
  },
  {
    id: 'rainy_read',
    label: '雨夜阅读',
    icon: '📖',
    levels: { rain: 0.55, fire: 0.35 },
  },
  {
    id: 'cafe_write',
    label: '咖啡馆写作',
    icon: '✍️',
    levels: { cafe: 0.45, rain: 0.2 },
  },
  {
    id: 'zen_relax',
    label: '海浪冥想',
    icon: '🌊',
    levels: { ocean: 0.5, forest: 0.25 },
  },
]);

const HABIT_EMOJI_CHOICES = Object.freeze([
  '📚', '🏃', '💧', '🧘', '💻', '✍️', '🌙', '🥗', '🎸', '🎯',
]);

const HABIT_COLOR_SWATCHES = Object.freeze([
  { value: '#f59e42', name: '暖琥珀' },
  { value: '#5cc493', name: '松石绿' },
  { value: '#5b9cf0', name: '晴空蓝' },
  { value: '#a78bfa', name: '薰衣草' },
  { value: '#f07a72', name: '珊瑚红' },
  { value: '#4bb8a8', name: '海雾青' },
]);

const CAPTURE_TAGS = Object.freeze([
  { id: '灵感', label: '灵感', accent: '#f59e42' },
  { id: '待办', label: '待办', accent: '#5b9cf0' },
  { id: '书影', label: '书影', accent: '#a78bfa' },
  { id: '购物', label: '购物', accent: '#5cc493' },
  { id: '备忘', label: '备忘', accent: '#4bb8a8' },
]);

const WEEKDAY_SHORT = Object.freeze(['日', '一', '二', '三', '四', '五', '六']);

const LIFE_HUB_MODAL_CSS = `
.agent-modal-dialog.life-hub-dialog {
  width: min(980px, 95vw);
  max-width: 95vw;
  max-height: 90dvh;
}

.life-hub-root {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  color: var(--text);
}

.life-hub-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
}

.life-hub-tabs {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.life-hub-tab-btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  padding: 0 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 500;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.life-hub-tab-btn:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text);
}

.life-hub-tab-btn.is-active {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text);
  font-weight: 600;
}

.life-hub-tab-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  color: var(--text-muted);
}

.life-hub-tab-btn.is-active .life-hub-tab-badge {
  border-color: var(--accent-border);
  color: var(--accent-text);
}

.life-hub-live-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--warning);
  flex-shrink: 0;
  animation: pulse-dot 1.4s ease-in-out infinite;
}

.life-hub-top-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.life-hub-date-pill {
  font-size: 12px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.life-hub-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.life-hub-panel[hidden] {
  display: none;
}

/* Shared cards & buttons */
.life-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  min-width: 0;
}

.life-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.life-card-title-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.life-card-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
}

.life-card-sub {
  font-size: 11.5px;
  color: var(--text-muted);
}

.life-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease, transform 0.08s ease;
}

.life-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text);
}

.life-btn:active:not(:disabled) {
  transform: translateY(0.5px);
}

.life-btn.is-primary {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text);
  font-weight: 600;
}

.life-btn.is-primary:hover:not(:disabled) {
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
}

.life-btn.is-warm {
  background: var(--warning-soft);
  border-color: var(--warning-border);
  color: var(--warning);
  font-weight: 600;
}

.life-btn.is-warm:hover:not(:disabled) {
  background: var(--warning);
  border-color: var(--warning);
  color: #151413;
}

.life-btn.is-success {
  background: var(--success-soft);
  border-color: var(--success-border);
  color: var(--success);
  font-weight: 600;
}

.life-btn.is-danger {
  background: var(--danger-soft);
  border-color: var(--danger-border);
  color: var(--danger);
}

.life-btn.is-danger:hover:not(:disabled) {
  background: var(--danger);
  border-color: var(--danger);
  color: #ffffff;
}

.life-btn.is-sm {
  height: 26px;
  padding: 0 9px;
  font-size: 11.5px;
}

.life-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 27px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
}

.life-chip:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text);
}

.life-chip.is-active {
  background: var(--warning-soft);
  border-color: var(--warning-border);
  color: var(--warning);
  font-weight: 600;
}

.life-chip.is-accent-active {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text);
  font-weight: 600;
}

.life-input,
.life-select {
  height: 32px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text);
  font-size: 12.5px;
  outline: none;
  min-width: 0;
}

.life-input:hover,
.life-select:hover {
  border-color: var(--border-strong);
}

.life-input:focus,
.life-select:focus {
  border-color: var(--border-focus);
}

.life-input::placeholder {
  color: var(--text-dim);
}

.life-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 21px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.life-pill.is-warm {
  background: var(--warning-soft);
  border-color: var(--warning-border);
  color: var(--warning);
  font-weight: 600;
}

.life-pill.is-ok {
  background: var(--success-soft);
  border-color: var(--success-border);
  color: var(--success);
  font-weight: 600;
}

.life-pill.is-accent {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text);
  font-weight: 600;
}

/* Tab 1: Focus & Soundscape */
.life-focus-hero {
  display: grid;
  grid-template-columns: minmax(295px, 1.05fr) minmax(300px, 1fr);
  gap: 14px;
  align-items: stretch;
}

.life-pomo-card {
  align-items: center;
  text-align: center;
  justify-content: space-between;
}

.life-mode-row {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  flex-wrap: wrap;
  width: 100%;
}

.life-ring-wrap {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 204px;
  height: 204px;
  margin: 2px auto;
}

.life-ring-svg {
  width: 204px;
  height: 204px;
  display: block;
}

.life-ring-track {
  fill: none;
  stroke: var(--border);
  stroke-width: 7;
}

.life-ring-progress {
  fill: none;
  stroke: var(--warning);
  stroke-width: 7;
  stroke-linecap: round;
  transition: stroke-dashoffset 0.35s ease, stroke 0.2s ease;
}

.life-ring-progress.is-break {
  stroke: var(--ok);
}

.life-ring-center {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  pointer-events: none;
}

.life-ring-status {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--text-muted);
}

.life-ring-status.is-running {
  color: var(--warning);
}

.life-ring-status.is-break-running {
  color: var(--ok);
}

.life-ring-time {
  font-family: var(--font-mono);
  font-size: 36px;
  font-weight: 650;
  line-height: 1.05;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
  color: var(--text);
}

.life-ring-sub {
  font-size: 11px;
  color: var(--text-dim);
  font-variant-numeric: tabular-nums;
}

.life-task-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
}

.life-task-input {
  width: 100%;
  text-align: center;
}

.life-pomo-actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex-wrap: wrap;
  width: 100%;
}

.life-stats-col {
  display: flex;
  flex-direction: column;
  gap: 12px;
  justify-content: space-between;
}

.life-kpi-strip {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.life-kpi-tile {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 11px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  min-width: 0;
}

.life-kpi-label {
  font-size: 11px;
  color: var(--text-muted);
}

.life-kpi-value {
  font-family: var(--font-mono);
  font-size: 19px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  color: var(--text);
  line-height: 1.25;
}

.life-kpi-sub {
  font-size: 11px;
  color: var(--text-dim);
  font-variant-numeric: tabular-nums;
}

.life-chart-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
}

.life-chart-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.life-chart-svg {
  width: 100%;
  height: auto;
  display: block;
}

.life-recent-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.life-recent-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 9px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
  font-size: 12px;
}

.life-recent-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
}

.life-recent-meta {
  flex-shrink: 0;
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

/* Soundscape Mixer */
.life-mixer-controls {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.life-master-wrap {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  font-size: 12px;
  color: var(--text-secondary);
}

.life-master-slider {
  width: 110px;
  accent-color: var(--warning);
  cursor: pointer;
}

.life-mixer-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.life-presets-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.life-wave-box {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  flex: 1 1 280px;
  max-width: 396px;
  min-width: 220px;
}

.life-audio-wave {
  width: 100%;
  height: 44px;
  display: block;
}

.life-wave-badge {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.06em;
  color: var(--text-dim);
  flex-shrink: 0;
}

.life-wave-badge.is-live {
  color: var(--ok);
  font-weight: 600;
}

.life-channels-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.life-channel-card {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.life-channel-card.is-active {
  border-color: var(--warning-border);
  background: color-mix(in srgb, var(--bg-canvas) 93%, var(--warning) 7%);
}

.life-channel-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.life-channel-name-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  text-align: left;
}

.life-channel-name-btn:hover {
  color: var(--warning);
}

.life-channel-pct {
  font-family: var(--font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--text-muted);
}

.life-channel-desc {
  font-size: 11px;
  color: var(--text-dim);
  line-height: 1.35;
}

.life-channel-slider {
  width: 100%;
  accent-color: var(--warning);
  cursor: pointer;
}

/* Tab 2: Habits & 90-Day Heatmap */
.life-habits-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.life-habits-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.life-heatmap-wrap {
  overflow-x: auto;
  padding-bottom: 2px;
}

.life-heatmap-svg {
  display: block;
  width: 100%;
  max-width: 720px;
  height: auto;
  margin: 0 auto;
}

.life-hm-cell {
  cursor: pointer;
  transition: opacity 0.12s ease;
}

.life-hm-cell:hover {
  opacity: 0.85;
}

.life-hm-l0 { fill: #22201e; }
.life-hm-l1 { fill: #4a3420; }
.life-hm-l2 { fill: #855124; }
.life-hm-l3 { fill: #c47528; }
.life-hm-l4 { fill: #f59e42; }

:root[data-theme="light"] .life-hm-l0 { fill: #efece6; }
:root[data-theme="light"] .life-hm-l1 { fill: #fbe2c4; }
:root[data-theme="light"] .life-hm-l2 { fill: #f6be7e; }
:root[data-theme="light"] .life-hm-l3 { fill: #ea9234; }
:root[data-theme="light"] .life-hm-l4 { fill: #c96a0b; }

.life-hm-legend {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--text-dim);
}

.life-hm-swatch {
  width: 11px;
  height: 11px;
  border-radius: 2.5px;
  display: inline-block;
}

.life-hm-swatch.life-hm-l0 { background: #22201e; }
.life-hm-swatch.life-hm-l1 { background: #4a3420; }
.life-hm-swatch.life-hm-l2 { background: #855124; }
.life-hm-swatch.life-hm-l3 { background: #c47528; }
.life-hm-swatch.life-hm-l4 { background: #f59e42; }

:root[data-theme="light"] .life-hm-swatch.life-hm-l0 { background: #efece6; }
:root[data-theme="light"] .life-hm-swatch.life-hm-l1 { background: #fbe2c4; }
:root[data-theme="light"] .life-hm-swatch.life-hm-l2 { background: #f6be7e; }
:root[data-theme="light"] .life-hm-swatch.life-hm-l3 { background: #ea9234; }
:root[data-theme="light"] .life-hm-swatch.life-hm-l4 { background: #c96a0b; }

.life-habit-form {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.life-habit-form-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.life-emoji-input {
  width: 48px;
  text-align: center;
  font-size: 15px;
  padding: 0 4px;
}

.life-habit-name-input {
  flex: 1 1 200px;
}

.life-emoji-strip {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.life-emoji-btn {
  width: 26px;
  height: 26px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: var(--bg-canvas);
  font-size: 13.5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.life-emoji-btn:hover {
  background: var(--bg-hover);
  border-color: var(--border);
}

.life-emoji-btn.is-active {
  border-color: var(--warning-border);
  background: var(--warning-soft);
}

.life-swatch-row {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.life-color-swatch {
  width: 20px;
  height: 20px;
  border-radius: 999px;
  border: 2px solid transparent;
  box-shadow: inset 0 0 0 1px rgb(0 0 0 / 0.15);
}

.life-color-swatch.is-active {
  border-color: var(--text);
  transform: scale(1.08);
}

.life-habit-list {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.life-habit-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 14px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  transition: border-color 0.14s ease;
}

.life-habit-card.is-done-today {
  border-color: var(--success-border);
}

.life-habit-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1 1 auto;
}

.life-habit-check-btn {
  width: 38px;
  height: 38px;
  border-radius: 10px;
  border: 2px solid var(--border-strong);
  background: var(--bg-elevated);
  color: transparent;
  font-size: 18px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease, transform 0.1s ease;
}

.life-habit-check-btn:hover {
  transform: scale(1.04);
}

.life-habit-check-btn.is-checked {
  color: #151413;
}

.life-habit-info {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.life-habit-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.life-habit-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
  overflow-wrap: anywhere;
}

.life-habit-metrics {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.life-habit-right {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.life-habit-7d {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.life-habit-day-dot {
  width: 22px;
  height: 22px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-dim);
  font-size: 10px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: transform 0.1s ease, border-color 0.12s ease;
}

.life-habit-day-dot:hover {
  transform: translateY(-1px);
  border-color: var(--border-strong);
}

.life-habit-day-dot.is-today {
  border-color: var(--text-muted);
}

.life-habit-day-dot.is-done {
  color: #151413;
  border-color: transparent;
}

/* Tab 3: Quick Captures */
.life-capture-composer {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.life-capture-input-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.life-capture-input {
  flex: 1 1 260px;
}

.life-capture-tag-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.life-tag-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
}

.life-capture-filters {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.life-capture-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 10px;
}

.life-note-card {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 13px;
  border-radius: 8px;
  border: 1px solid var(--border);
  border-left-width: 3px;
  background: var(--bg-canvas);
  min-width: 0;
  transition: border-color 0.14s ease, opacity 0.14s ease;
}

.life-note-card.is-pinned {
  background: color-mix(in srgb, var(--bg-canvas) 95%, var(--warning) 5%);
}

.life-note-card.is-done {
  opacity: 0.72;
}

.life-note-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.life-note-head-left {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.life-note-check {
  width: 18px;
  height: 18px;
  border-radius: 4px;
  border: 1.5px solid var(--border-strong);
  background: var(--bg-elevated);
  color: transparent;
  font-size: 11px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.life-note-check.is-checked {
  background: var(--ok);
  border-color: var(--ok);
  color: #151413;
}

.life-note-time {
  font-size: 10.5px;
  color: var(--text-dim);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.life-note-body {
  font-size: 13px;
  line-height: 1.55;
  color: var(--text);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.life-note-card.is-done .life-note-body {
  text-decoration: line-through;
  color: var(--text-muted);
}

.life-note-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
  padding-top: 6px;
  border-top: 1px solid var(--border-subtle);
}

.life-note-actions-group {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.life-empty-box {
  padding: 26px 16px;
  text-align: center;
  border-radius: 8px;
  border: 1px dashed var(--border);
  background: var(--bg-canvas);
  color: var(--text-muted);
  font-size: 12.5px;
}

@media (max-width: 780px) {
  .life-focus-hero {
    grid-template-columns: 1fr;
  }
  .life-channels-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .life-habit-card {
    flex-direction: column;
    align-items: stretch;
  }
  .life-habit-right {
    justify-content: space-between;
  }
}

@media (max-width: 520px) {
  .life-channels-grid {
    grid-template-columns: 1fr;
  }
  .life-kpi-strip {
    grid-template-columns: 1fr;
  }
}
`;

// --- Pure Helpers ---

function safeToast(message, type = 'info', durationMs = 2600) {
  try {
    if (typeof showToast === 'function') {
      showToast(message, type, durationMs);
    }
  } catch {
    // Ignore toast errors in headless environments.
  }
}

function clamp(val, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function toSafeText(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  const s = String(value).trim();
  return s || fallback;
}

function encodeId(id) {
  return encodeURIComponent(String(id ?? ''));
}

function pad2(n) {
  return String(Math.max(0, Math.floor(Number(n) || 0))).padStart(2, '0');
}

function formatLocalDayIso(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) {
    const now = new Date();
    return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function parseDayIso(dayIso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dayIso || '').trim());
  if (!match) return new Date();
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function shiftLocalDays(baseDayIso, deltaDays) {
  const d = parseDayIso(baseDayIso);
  d.setDate(d.getDate() + deltaDays);
  return formatLocalDayIso(d);
}

function formatClock(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${pad2(mins)}:${pad2(rem)}`;
}

function formatTodayDisplay(dayIso) {
  const d = parseDayIso(dayIso);
  return `${d.getMonth() + 1}月${d.getDate()}日 周${WEEKDAY_SHORT[d.getDay()]}`;
}

function formatShortTime(ts) {
  if (!ts) return '';
  const d = typeof ts === 'number' ? new Date(ts < 1e12 ? ts * 1000 : ts) : new Date(String(ts));
  if (Number.isNaN(d.getTime())) return '';
  const todayIso = formatLocalDayIso(new Date());
  const itemIso = formatLocalDayIso(d);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (itemIso === todayIso) return `今天 ${hm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

function ensureStylesInjected() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(STYLE_ELEMENT_ID)) return;
  const styleEl = document.createElement('style');
  styleEl.id = STYLE_ELEMENT_ID;
  styleEl.textContent = LIFE_HUB_MODAL_CSS;
  document.head.appendChild(styleEl);
}

// --- Soft Web Audio Bell Chime ---

let chimeAudioCtx = null;

function playBellChime() {
  try {
    const AudioCtx =
      typeof globalThis !== 'undefined'
        ? globalThis.AudioContext || globalThis.webkitAudioContext
        : null;
    if (!AudioCtx) return false;
    if (!chimeAudioCtx || chimeAudioCtx.state === 'closed') {
      chimeAudioCtx = new AudioCtx();
    }
    if (chimeAudioCtx.state === 'suspended' && typeof chimeAudioCtx.resume === 'function') {
      chimeAudioCtx.resume().catch(() => {});
    }
    const now = Number.isFinite(chimeAudioCtx.currentTime) ? chimeAudioCtx.currentTime : 0;
    const notes = [
      { freq: 523.25, delay: 0, dur: 0.85, gain: 0.08 },
      { freq: 783.99, delay: 0.14, dur: 0.95, gain: 0.065 },
      { freq: 1046.5, delay: 0.28, dur: 1.1, gain: 0.045 },
    ];
    for (const note of notes) {
      const osc = chimeAudioCtx.createOscillator();
      const gain = chimeAudioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(note.freq, now + note.delay);
      gain.gain.setValueAtTime(0.0001, now + note.delay);
      gain.gain.linearRampToValueAtTime(note.gain, now + note.delay + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + note.delay + note.dur);
      osc.connect(gain);
      gain.connect(chimeAudioCtx.destination);
      osc.onended = () => {
        try {
          osc.disconnect();
          gain.disconnect();
        } catch {
          // Ignore already disconnected nodes.
        }
      };
      osc.start(now + note.delay);
      osc.stop(now + note.delay + note.dur + 0.03);
    }
    return true;
  } catch {
    return false;
  }
}

// --- API Adapter with Fetch Fallbacks ---

async function fallbackRequestJson(url, { method = 'GET', body } = {}) {
  const response = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await response.json().catch(() => null)
    : null;
  if (!response.ok) {
    const err = new Error(
      data?.error || data?.message || response.statusText || `HTTP ${response.status}`
    );
    err.status = response.status;
    err.data = data;
    throw err;
  }
  return data;
}

function createLifeApiAdapter(apiClient) {
  const client = apiClient && typeof apiClient === 'object' ? apiClient : {};
  return {
    getLifeDashboard: () =>
      typeof client.getLifeDashboard === 'function'
        ? client.getLifeDashboard()
        : fallbackRequestJson('/api/life/dashboard'),
    saveLifeHabit: (payload) =>
      typeof client.saveLifeHabit === 'function'
        ? client.saveLifeHabit(payload)
        : fallbackRequestJson('/api/life/habits', { method: 'POST', body: payload }),
    toggleLifeHabit: (id, dayIso) =>
      typeof client.toggleLifeHabit === 'function'
        ? client.toggleLifeHabit(id, dayIso)
        : fallbackRequestJson(`/api/life/habits/${encodeId(id)}/toggle`, {
            method: 'POST',
            body: { day: dayIso, dayIso, date: dayIso },
          }),
    deleteLifeHabit: (id) =>
      typeof client.deleteLifeHabit === 'function'
        ? client.deleteLifeHabit(id)
        : fallbackRequestJson(`/api/life/habits/${encodeId(id)}`, { method: 'DELETE' }),
    logLifeFocusSession: (payload) =>
      typeof client.logLifeFocusSession === 'function'
        ? client.logLifeFocusSession(payload)
        : fallbackRequestJson('/api/life/focus', { method: 'POST', body: payload }),
    saveLifeCapture: (payload) =>
      typeof client.saveLifeCapture === 'function'
        ? client.saveLifeCapture(payload)
        : fallbackRequestJson('/api/life/captures', { method: 'POST', body: payload }),
    deleteLifeCapture: (id) =>
      typeof client.deleteLifeCapture === 'function'
        ? client.deleteLifeCapture(id)
        : fallbackRequestJson(`/api/life/captures/${encodeId(id)}`, { method: 'DELETE' }),
  };
}

// --- Ambient Audio Normalization & Safe Controller ---

function normalizeAmbientChannels(rawChannels) {
  let list = [];
  if (Array.isArray(rawChannels) && rawChannels.length > 0) {
    list = rawChannels;
  } else if (rawChannels && typeof rawChannels === 'object') {
    list = Object.entries(rawChannels).map(([id, cfg]) => ({ id, ...(cfg || {}) }));
  }
  if (!list.length) {
    list = [...FALLBACK_AMBIENT_CHANNELS];
  }
  return list.map((ch, idx) => {
    const fallback = FALLBACK_AMBIENT_CHANNELS[idx] || FALLBACK_AMBIENT_CHANNELS[0];
    const id = toSafeText(ch?.id ?? ch?.key, fallback.id);
    const matchedFallback =
      FALLBACK_AMBIENT_CHANNELS.find((f) => f.id === id) || fallback;
    const rawVol = ch?.defaultVolume ?? ch?.defaultGain ?? ch?.volume ?? ch?.gain;
    const defaultVolume = Number.isFinite(Number(rawVol))
      ? clamp(Number(rawVol), 0, 1)
      : matchedFallback.defaultVolume;
    return {
      id,
      label: toSafeText(ch?.label ?? ch?.name ?? ch?.title, matchedFallback.label),
      icon: toSafeText(ch?.icon ?? ch?.emoji, matchedFallback.icon),
      description: toSafeText(ch?.description ?? ch?.desc ?? ch?.subtitle, matchedFallback.description),
      defaultVolume,
    };
  });
}

function normalizeAmbientPresets(rawPresets, channels) {
  let list = [];
  if (Array.isArray(rawPresets) && rawPresets.length > 0) {
    list = rawPresets;
  } else if (rawPresets && typeof rawPresets === 'object') {
    list = Object.entries(rawPresets).map(([id, cfg]) => ({ id, ...(cfg || {}) }));
  }
  if (!list.length) {
    list = [...FALLBACK_AMBIENT_PRESETS];
  }
  const channelIds = channels.map((c) => c.id);
  return list.map((p, idx) => {
    const fallback = FALLBACK_AMBIENT_PRESETS[idx] || FALLBACK_AMBIENT_PRESETS[0];
    const id = toSafeText(p?.id ?? p?.key, fallback.id);
    const rawMix = p?.levels ?? p?.channels ?? p?.gains ?? p?.volumes ?? p?.mix ?? {};
    const mix = {};
    for (const cid of channelIds) {
      const v = rawMix?.[cid];
      mix[cid] = Number.isFinite(Number(v)) ? clamp(Number(v), 0, 1) : 0;
    }
    const rawMaster = p?.masterVolume ?? p?.masterGain ?? p?.master;
    return {
      id,
      label: toSafeText(p?.label ?? p?.name ?? p?.title, fallback.label),
      icon: toSafeText(p?.icon ?? p?.emoji, PRESET_ICON_FALLBACKS[id] || fallback.icon),
      masterVolume: Number.isFinite(Number(rawMaster)) ? clamp(Number(rawMaster), 0, 1) : null,
      channels: mix,
    };
  });
}

function createSafeAudioController(channels, presets) {
  let engine = null;
  try {
    if (typeof createAmbientAudioEngine === 'function') {
      engine = createAmbientAudioEngine();
    }
  } catch {
    engine = null;
  }

  const volumes = {};
  for (const ch of channels) {
    volumes[ch.id] = ch.defaultVolume;
  }

  const state = {
    playing: false,
    masterVolume: 0.75,
    activePresetId: '',
    volumes,
  };

  function detectMatchingPresetId() {
    for (const preset of presets) {
      let matches = true;
      let anyPos = false;
      for (const ch of channels) {
        const cur = clamp(state.volumes[ch.id] ?? 0, 0, 1);
        const target = clamp(preset.channels?.[ch.id] ?? 0, 0, 1);
        if (target > 0.005) anyPos = true;
        if (Math.abs(cur - target) > 0.015) {
          matches = false;
          break;
        }
      }
      if (matches && anyPos) return preset.id;
    }
    return '';
  }

  function syncFromEngineState() {
    if (!engine) return;
    try {
      if (typeof engine.isPlaying === 'function') {
        state.playing = Boolean(engine.isPlaying());
      }
      if (typeof engine.getState === 'function') {
        const snap = engine.getState();
        if (snap && typeof snap === 'object') {
          if (typeof snap.playing === 'boolean') state.playing = snap.playing;
          else if (typeof snap.isPlaying === 'boolean') state.playing = snap.isPlaying;
          const m = snap.masterVolume ?? snap.masterGain ?? snap.master;
          if (Number.isFinite(Number(m))) state.masterVolume = clamp(Number(m), 0, 1);
          const mix = snap.levels ?? snap.channels ?? snap.volumes ?? snap.gains ?? snap.mix;
          if (mix && typeof mix === 'object') {
            for (const ch of channels) {
              const val = mix[ch.id];
              if (Number.isFinite(Number(val))) {
                state.volumes[ch.id] = clamp(Number(val), 0, 1);
              }
            }
          }
        }
      }
      state.activePresetId = detectMatchingPresetId();
    } catch {
      // Ignore engine state read errors.
    }
  }

  function setEngineChannelLevel(channelId, level) {
    if (!engine) return;
    if (typeof engine.setChannelLevel === 'function') engine.setChannelLevel(channelId, level);
    else if (typeof engine.setChannelVolume === 'function') engine.setChannelVolume(channelId, level);
    else if (typeof engine.setChannelGain === 'function') engine.setChannelGain(channelId, level);
    else if (typeof engine.setChannel === 'function') engine.setChannel(channelId, level);
  }

  function setEngineMaster(vol) {
    if (!engine) return;
    if (typeof engine.setMasterVolume === 'function') engine.setMasterVolume(vol);
    else if (typeof engine.setMasterGain === 'function') engine.setMasterGain(vol);
    else if (typeof engine.setMaster === 'function') engine.setMaster(vol);
  }

  function pushAllVolumesToEngine() {
    if (!engine) return;
    try {
      setEngineMaster(state.masterVolume);
      for (const ch of channels) {
        setEngineChannelLevel(ch.id, clamp(state.volumes[ch.id] ?? 0, 0, 1));
      }
    } catch {
      // Ignore engine setter errors.
    }
  }

  syncFromEngineState();

  return {
    isSupported() {
      if (engine && typeof engine.isSupported === 'function') {
        try {
          return Boolean(engine.isSupported());
        } catch {
          return false;
        }
      }
      return true;
    },
    getState() {
      syncFromEngineState();
      return {
        playing: state.playing,
        masterVolume: state.masterVolume,
        activePresetId: state.activePresetId,
        volumes: { ...state.volumes },
      };
    },
    async play() {
      try {
        if (engine) {
          if (typeof engine.togglePlay === 'function') {
            if (!engine.isPlaying?.()) {
              await engine.togglePlay();
            }
          } else if (typeof engine.start === 'function') {
            pushAllVolumesToEngine();
            await engine.start();
          } else if (typeof engine.play === 'function') {
            pushAllVolumesToEngine();
            await engine.play();
          } else if (typeof engine.resume === 'function') {
            pushAllVolumesToEngine();
            await engine.resume();
          }
          syncFromEngineState();
        } else {
          const anyAudible = Object.values(state.volumes).some((v) => v > 0.01);
          if (!anyAudible && presets[0]) {
            Object.assign(state.volumes, presets[0].channels);
          }
          state.playing = true;
          state.activePresetId = detectMatchingPresetId();
        }
      } catch (err) {
        state.playing = false;
        throw err;
      }
      return state.playing;
    },
    pause() {
      try {
        if (engine) {
          if (typeof engine.togglePlay === 'function' && engine.isPlaying?.()) {
            engine.togglePlay();
          } else if (typeof engine.stopAll === 'function') {
            engine.stopAll();
          } else if (typeof engine.pause === 'function') {
            engine.pause();
          } else if (typeof engine.stop === 'function') {
            engine.stop();
          }
        }
      } catch {
        // Ignore pause errors.
      }
      state.playing = false;
      syncFromEngineState();
      return false;
    },
    stop() {
      try {
        if (engine) {
          if (typeof engine.stopAll === 'function') engine.stopAll();
          else if (typeof engine.stop === 'function') engine.stop();
          else if (typeof engine.pause === 'function') engine.pause();
          else if (typeof engine.togglePlay === 'function' && engine.isPlaying?.()) engine.togglePlay();
        }
      } catch {
        // Ignore stop errors.
      }
      state.playing = false;
      syncFromEngineState();
      return false;
    },
    setMasterVolume(vol) {
      const next = clamp(vol, 0, 1);
      state.masterVolume = next;
      try {
        setEngineMaster(next);
      } catch {
        // Ignore engine errors.
      }
      return next;
    },
    setChannelVolume(channelId, vol) {
      const next = clamp(vol, 0, 1);
      state.volumes[channelId] = next;
      try {
        setEngineChannelLevel(channelId, next);
      } catch {
        // Ignore engine errors.
      }
      syncFromEngineState();
      return next;
    },
    async applyPreset(preset) {
      if (!preset) return;
      if (Number.isFinite(preset.masterVolume)) {
        state.masterVolume = clamp(preset.masterVolume, 0, 1);
        setEngineMaster(state.masterVolume);
      }
      let handledByEngine = false;
      if (engine && typeof engine.applyPreset === 'function') {
        try {
          const ok = await engine.applyPreset(preset.id);
          handledByEngine = ok !== false;
        } catch {
          handledByEngine = false;
        }
      }
      if (!handledByEngine) {
        for (const ch of channels) {
          state.volumes[ch.id] = clamp(preset.channels?.[ch.id] ?? 0, 0, 1);
        }
        pushAllVolumesToEngine();
        if (!state.playing) {
          await this.play();
        }
      }
      syncFromEngineState();
      state.activePresetId = preset.id;
    },
    readWaveform(buffer) {
      if (!state.playing) return null;
      if (engine) {
        try {
          if (typeof engine.getWaveformData === 'function') {
            const res = engine.getWaveformData(buffer);
            if (res && res.length) return res;
            if (buffer && buffer.length) return buffer;
          }
          if (typeof engine.getTimeDomainData === 'function') {
            const res = engine.getTimeDomainData(buffer);
            if (res && res.length) return res;
            if (buffer && buffer.length) return buffer;
          }
          const analyser =
            (typeof engine.getAnalyser === 'function' ? engine.getAnalyser() : null) ||
            engine.analyser ||
            null;
          if (analyser && typeof analyser.getByteTimeDomainData === 'function') {
            analyser.getByteTimeDomainData(buffer);
            return buffer;
          }
        } catch {
          // Fall back to gentle procedural visual wave.
        }
      }
      return null;
    },
  };
}

// --- Dashboard Data Normalization & Computations ---

function extractDaySet(rawHabit) {
  const set = new Set();
  const sources = [
    rawHabit?.checkedDays,
    rawHabit?.completedDays,
    rawHabit?.days,
    rawHabit?.dates,
    rawHabit?.logs,
    rawHabit?.checkins,
    rawHabit?.history,
    rawHabit?.stats?.heatmap90d,
  ];
  for (const rawLogs of sources) {
    if (!Array.isArray(rawLogs)) continue;
    for (const item of rawLogs) {
      if (typeof item === 'string' && /^\d{4}-\d{2}-\d{2}/.test(item)) {
        set.add(item.slice(0, 10));
      } else if (item && typeof item === 'object') {
        const done = item.done ?? item.completed ?? item.checked ?? true;
        const d = item.day ?? item.date ?? item.dayIso ?? item.day_iso ?? '';
        if (done && typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d)) {
          set.add(d.slice(0, 10));
        }
      }
    }
  }
  return set;
}

function computeStreaks(daySet, todayIso) {
  // Current streak: consecutive days ending today (or yesterday if not yet checked today).
  let current = 0;
  let cursor = daySet.has(todayIso) ? todayIso : shiftLocalDays(todayIso, -1);
  while (daySet.has(cursor) && current < 3650) {
    current += 1;
    cursor = shiftLocalDays(cursor, -1);
  }

  // Longest streak across all recorded dates.
  const sorted = Array.from(daySet).sort();
  let longest = current;
  let run = 0;
  let prev = '';
  for (const day of sorted) {
    if (!prev) {
      run = 1;
    } else if (shiftLocalDays(prev, 1) === day) {
      run += 1;
    } else {
      run = 1;
    }
    if (run > longest) longest = run;
    prev = day;
  }

  return { currentStreak: current, longestStreak: longest };
}

function computeHabitMetrics(habit, todayIso) {
  const daySet = habit.daySet instanceof Set ? habit.daySet : new Set();
  const completedToday = daySet.has(todayIso);
  const { currentStreak, longestStreak } = computeStreaks(daySet, todayIso);

  let done30 = 0;
  for (let i = 0; i < 30; i += 1) {
    if (daySet.has(shiftLocalDays(todayIso, -i))) done30 += 1;
  }
  const completionRate30d = Math.round((done30 / 30) * 100);

  const last7Days = [];
  for (let i = 6; i >= 0; i -= 1) {
    const dayIso = shiftLocalDays(todayIso, -i);
    last7Days.push({
      dayIso,
      done: daySet.has(dayIso),
      isToday: i === 0,
      weekday: WEEKDAY_SHORT[parseDayIso(dayIso).getDay()],
    });
  }

  return {
    ...habit,
    completedToday,
    currentStreak,
    longestStreak: Math.max(longestStreak, habit.serverLongestStreak || 0),
    completionRate30d,
    last7Days,
  };
}

function buildHeatmapFromHabits(habits, rawHeatmap, todayIso) {
  // Always build exactly 91 days (13 full weeks) ending on todayIso.
  const serverMap = new Map();
  if (Array.isArray(rawHeatmap)) {
    for (const entry of rawHeatmap) {
      if (!entry || typeof entry !== 'object') continue;
      const d = String(entry.day ?? entry.date ?? entry.dayIso ?? entry.day_iso ?? '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
      const count = Number(entry.count ?? entry.completed ?? entry.value ?? 0);
      const total = Number(entry.maxCount ?? entry.total ?? entry.habitCount ?? habits.length);
      const level = Number(entry.level);
      serverMap.set(d, {
        count: Number.isFinite(count) ? Math.max(0, count) : 0,
        total: Number.isFinite(total) ? Math.max(0, total) : habits.length,
        level: Number.isFinite(level) ? clamp(Math.round(level), 0, 4) : null,
      });
    }
  } else if (rawHeatmap && typeof rawHeatmap === 'object') {
    for (const [d, val] of Object.entries(rawHeatmap)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
      const count = typeof val === 'object' ? Number(val?.count ?? val?.completed ?? 0) : Number(val);
      serverMap.set(d, {
        count: Number.isFinite(count) ? Math.max(0, count) : 0,
        total: habits.length,
        level: null,
      });
    }
  }

  const totalHabits = habits.length;
  const hasLocalHabitLogs = habits.some((h) => h.daySet && h.daySet.size > 0);
  const cells = [];
  let maxCount = 0;

  for (let i = 90; i >= 0; i -= 1) {
    const dayIso = shiftLocalDays(todayIso, -i);
    let habitCount = 0;
    for (const h of habits) {
      if (h.daySet && h.daySet.has(dayIso)) habitCount += 1;
    }
    const serverCell = serverMap.get(dayIso);
    const useServerOnly = !hasLocalHabitLogs && Boolean(serverCell);
    const count = useServerOnly ? serverCell.count : habitCount;
    const total = Math.max(totalHabits, serverCell?.total || 0, count);
    if (count > maxCount) maxCount = count;
    cells.push({
      dayIso,
      count,
      total,
      serverLevel: useServerOnly ? serverCell?.level : null,
    });
  }

  return cells.map((cell) => {
    let level = 0;
    if (cell.serverLevel !== null && cell.serverLevel !== undefined) {
      level = cell.serverLevel;
    } else if (cell.count > 0) {
      const denom = cell.total > 0 ? cell.total : Math.max(1, maxCount);
      level = Math.min(4, Math.max(1, Math.ceil((cell.count / denom) * 4)));
    }
    return { dayIso: cell.dayIso, count: cell.count, total: cell.total, level };
  });
}

function normalizeDashboardPayload(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const todayIso =
    typeof (data.todayIso ?? data.today) === 'string' && /^\d{4}-\d{2}-\d{2}/.test(data.todayIso ?? data.today)
      ? String(data.todayIso ?? data.today).slice(0, 10)
      : formatLocalDayIso(new Date());

  // 1. Habits
  const rawHabits = Array.isArray(data.habits)
    ? data.habits
    : Array.isArray(data.habitList)
      ? data.habitList
      : [];

  const habits = rawHabits
    .filter((item) => item && typeof item === 'object')
    .map((item, idx) => {
      const statsObj = item.stats && typeof item.stats === 'object' ? item.stats : {};
      const daySet = extractDaySet(item);
      if (Boolean(statsObj.checkedToday ?? item.completedToday ?? item.doneToday ?? item.checkedToday)) {
        daySet.add(todayIso);
      }
      const r7 = item.last7Days ?? item.recent7Days ?? item.weekDays;
      if (Array.isArray(r7) && r7.length === 7 && daySet.size === 0) {
        r7.forEach((entry, offset) => {
          const dIso = shiftLocalDays(todayIso, -(6 - offset));
          const isDone = typeof entry === 'boolean' ? entry : Boolean(entry?.done ?? entry?.completed);
          if (isDone) daySet.add(dIso);
        });
      }
      const rawLongest = statsObj.longestStreak ?? item.longestStreak ?? item.bestStreak;
      const base = {
        id: toSafeText(item.id ?? item.habitId, `habit-${idx}`),
        name: toSafeText(item.name ?? item.title, '未命名习惯'),
        emoji: toSafeText(item.icon ?? item.emoji, '✨'),
        color: toSafeText(item.color, HABIT_COLOR_SWATCHES[idx % HABIT_COLOR_SWATCHES.length].value),
        targetPerWeek: clamp(Number(item.targetPerWeek ?? item.weeklyTarget ?? item.target ?? 7), 1, 7),
        daySet,
        serverLongestStreak: Number.isFinite(Number(rawLongest))
          ? Math.max(0, Math.floor(Number(rawLongest)))
          : 0,
      };
      const computed = computeHabitMetrics(base, todayIso);
      if (Number.isFinite(Number(statsObj.currentStreak ?? item.currentStreak ?? item.streak)) && daySet.size === 0) {
        computed.currentStreak = Math.max(
          0,
          Math.floor(Number(statsObj.currentStreak ?? item.currentStreak ?? item.streak))
        );
      }
      const rawRate = statsObj.last30dRate ?? item.completionRate30d ?? item.rate30d;
      if (rawRate !== undefined && rawRate !== null && Number.isFinite(Number(rawRate)) && daySet.size === 0) {
        const num = Number(rawRate);
        computed.completionRate30d = clamp(Math.round(num <= 1 ? num * 100 : num), 0, 100);
      }
      return computed;
    });

  const rawHeatmap =
    data.overallHeatmap90d ?? data.heatmap ?? data.habitsHeatmap ?? data.heatmap90d ?? data.contributions ?? null;
  const heatmap = buildHeatmapFromHabits(habits, rawHeatmap, todayIso);

  // 2. Focus stats & 7-day chart
  const focusObj =
    (data.focusStats && typeof data.focusStats === 'object' && data.focusStats) ||
    (data.focus && typeof data.focus === 'object' && data.focus) ||
    {};
  const rawSessions = Array.isArray(focusObj.recentSessions)
    ? focusObj.recentSessions
    : Array.isArray(focusObj.recent)
      ? focusObj.recent
      : Array.isArray(focusObj.sessions)
        ? focusObj.sessions
        : Array.isArray(data.focusSessions)
          ? data.focusSessions
          : [];

  const recentSessions = rawSessions
    .filter((s) => s && typeof s === 'object')
    .map((s, idx) => ({
      id: toSafeText(s.id, `focus-${idx}`),
      label: toSafeText(s.label ?? s.task ?? s.title, '专注时段'),
      mode: toSafeText(s.mode, 'focus'),
      minutes: Math.max(
        1,
        Math.round(
          Number(
            s.durationMin ??
              s.durationMinutes ??
              s.minutes ??
              (Number(s.durationSec) > 0 ? Number(s.durationSec) / 60 : 25)
          ) || 25
        )
      ),
      completedAt: s.completedAt ?? s.endedAt ?? s.createdAt ?? s.created_at ?? '',
      dayIso:
        typeof (s.dayIso ?? s.day ?? s.date) === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s.dayIso ?? s.day ?? s.date)
          ? String(s.dayIso ?? s.day ?? s.date).slice(0, 10)
          : s.completedAt || s.createdAt
            ? formatLocalDayIso(s.completedAt || s.createdAt)
            : todayIso,
    }));

  const rawDaily7 =
    focusObj.daily7d ??
    focusObj.last7Days ??
    focusObj.daily ??
    focusObj.series ??
    data.focusDaily7d ??
    data.dailyFocus ??
    [];

  const dailyMap = new Map();
  if (Array.isArray(rawDaily7)) {
    for (const entry of rawDaily7) {
      if (!entry || typeof entry !== 'object') continue;
      const d = String(entry.day ?? entry.dayIso ?? entry.date ?? '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
      const mins = Number(entry.minutes ?? entry.durationMin ?? entry.durationMinutes ?? entry.totalMinutes ?? 0);
      const cnt = Number(entry.sessions ?? entry.count ?? 0);
      dailyMap.set(d, {
        minutes: Number.isFinite(mins) ? Math.max(0, Math.round(mins)) : 0,
        sessions: Number.isFinite(cnt) ? Math.max(0, Math.round(cnt)) : 0,
      });
    }
  }

  if (dailyMap.size === 0 && recentSessions.length > 0) {
    for (const s of recentSessions) {
      if (s.mode === 'break' || s.mode === 'short_break' || s.mode === 'long_break') continue;
      const prev = dailyMap.get(s.dayIso) || { minutes: 0, sessions: 0 };
      prev.minutes += s.minutes;
      prev.sessions += 1;
      dailyMap.set(s.dayIso, prev);
    }
  }

  const daily7d = [];
  for (let i = 6; i >= 0; i -= 1) {
    const dayIso = shiftLocalDays(todayIso, -i);
    const bucket = dailyMap.get(dayIso) || { minutes: 0, sessions: 0 };
    daily7d.push({
      dayIso,
      minutes: bucket.minutes,
      sessions: bucket.sessions,
      isToday: i === 0,
      shortLabel: i === 0 ? '今天' : `周${WEEKDAY_SHORT[parseDayIso(dayIso).getDay()]}`,
    });
  }

  const todayBucket = daily7d[daily7d.length - 1] || { minutes: 0, sessions: 0 };
  const weekMinutesComputed = daily7d.reduce((acc, d) => acc + d.minutes, 0);
  const weekSessionsComputed = daily7d.reduce((acc, d) => acc + d.sessions, 0);

  const pickNonNeg = (candidates, fallback) => {
    for (const c of candidates) {
      const n = Number(c);
      if (Number.isFinite(n) && n >= 0) return Math.round(n);
    }
    return fallback;
  };

  const focus = {
    todayMinutes: pickNonNeg(
      [focusObj.todayMinutes, focusObj.todayMin, data.todayFocusMinutes],
      todayBucket.minutes
    ),
    todaySessions: pickNonNeg(
      [focusObj.focusCountToday, focusObj.todaySessions, focusObj.todayCount, data.todayFocusSessions],
      todayBucket.sessions
    ),
    weekMinutes: pickNonNeg(
      [focusObj.weekMinutes, focusObj.weeklyMinutes, focusObj.weekMin, data.weekFocusMinutes],
      weekMinutesComputed
    ),
    weekSessions: pickNonNeg(
      [focusObj.weekSessions, focusObj.weeklySessions, focusObj.weekCount, data.weekFocusSessions],
      weekSessionsComputed
    ),
    daily7d,
    recent: recentSessions.slice(0, 6),
  };

  // 3. Quick Captures
  const rawCaptures = Array.isArray(data.captures)
    ? data.captures
    : Array.isArray(data.quickCaptures)
      ? data.quickCaptures
      : Array.isArray(data.notes)
        ? data.notes
        : [];

  const captures = rawCaptures
    .filter((c) => c && typeof c === 'object')
    .map((c, idx) => ({
      id: toSafeText(c.id ?? c.captureId, `cap-${idx}`),
      text: toSafeText(c.text ?? c.content ?? c.body ?? c.title, ''),
      tag: toSafeText(c.tag ?? c.category, '灵感'),
      done: Boolean(c.done ?? c.completed),
      pinned: Boolean(c.pinned),
      createdAt: c.createdAt ?? c.created_at ?? '',
      updatedAt: c.updatedAt ?? c.updated_at ?? c.createdAt ?? c.created_at ?? '',
    }))
    .filter((c) => c.text.length > 0);

  return { todayIso, focus, habits, heatmap, captures };
}

// --- SVG Visualizations (Pure createElementNS) ---

function createSvgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function buildPomodoroRingSvg() {
  const radius = 84;
  const cx = 110;
  const cy = 110;
  const circumference = 2 * Math.PI * radius;

  const svg = createSvgEl('svg', {
    viewBox: '0 0 220 220',
    class: 'life-ring-svg',
    role: 'img',
    'aria-label': '番茄钟倒计时圆环',
  });

  // Subtle outer dial ticks (60 marks)
  const ticksGroup = createSvgEl('g', { opacity: '0.35' });
  for (let i = 0; i < 60; i += 1) {
    const angle = (i / 60) * Math.PI * 2 - Math.PI / 2;
    const isMajor = i % 5 === 0;
    const rOuter = 102;
    const rInner = isMajor ? 95 : 98;
    const x1 = cx + Math.cos(angle) * rInner;
    const y1 = cy + Math.sin(angle) * rInner;
    const x2 = cx + Math.cos(angle) * rOuter;
    const y2 = cy + Math.sin(angle) * rOuter;
    ticksGroup.appendChild(
      createSvgEl('line', {
        x1: x1.toFixed(1),
        y1: y1.toFixed(1),
        x2: x2.toFixed(1),
        y2: y2.toFixed(1),
        stroke: isMajor ? 'var(--text-muted)' : 'var(--border-strong)',
        'stroke-width': isMajor ? '1.5' : '1',
        'stroke-linecap': 'round',
      })
    );
  }
  svg.appendChild(ticksGroup);

  const track = createSvgEl('circle', {
    cx,
    cy,
    r: radius,
    class: 'life-ring-track',
  });

  const progress = createSvgEl('circle', {
    cx,
    cy,
    r: radius,
    class: 'life-ring-progress',
    transform: `rotate(-90 ${cx} ${cy})`,
    'stroke-dasharray': circumference.toFixed(2),
    'stroke-dashoffset': '0',
  });

  svg.append(track, progress);
  return { svg, progress, circumference };
}

function buildFocus7dBarChartSvg(daily7d, onHoverDay) {
  const width = 340;
  const height = 122;
  const padTop = 20;
  const padBottom = 24;
  const padX = 12;
  const chartH = height - padTop - padBottom;
  const maxMin = Math.max(25, ...daily7d.map((d) => d.minutes));

  const svg = createSvgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'life-chart-svg',
    role: 'img',
    'aria-label': '近7天专注时长柱状图',
  });

  // Subtle horizontal reference lines
  for (const frac of [0, 0.5, 1]) {
    const y = padTop + chartH * (1 - frac);
    svg.appendChild(
      createSvgEl('line', {
        x1: padX,
        y1: y.toFixed(1),
        x2: width - padX,
        y2: y.toFixed(1),
        stroke: 'var(--border-subtle)',
        'stroke-width': '1',
        ...(frac > 0 ? { 'stroke-dasharray': '3 3' } : {}),
      })
    );
  }

  const slotW = (width - padX * 2) / Math.max(1, daily7d.length);
  const barW = Math.min(26, Math.max(14, slotW - 16));

  daily7d.forEach((day, idx) => {
    const centerX = padX + slotW * idx + slotW / 2;
    const x = centerX - barW / 2;
    const ratio = day.minutes > 0 ? clamp(day.minutes / maxMin, 0.06, 1) : 0;
    const barH = day.minutes > 0 ? Math.max(6, Math.round(chartH * ratio)) : 3;
    const y = padTop + chartH - barH;

    const g = createSvgEl('g', { style: 'cursor: pointer;' });
    const titleEl = createSvgEl('title');
    titleEl.textContent = `${day.dayIso}（${day.shortLabel}）：${day.minutes} 分钟 · ${day.sessions} 次`;
    g.appendChild(titleEl);

    const rect = createSvgEl('rect', {
      x: x.toFixed(1),
      y: y.toFixed(1),
      width: barW.toFixed(1),
      height: barH.toFixed(1),
      rx: day.minutes > 0 ? '4' : '1.5',
      fill:
        day.minutes === 0
          ? 'var(--border-strong)'
          : day.isToday
            ? 'var(--warning)'
            : 'var(--accent)',
      opacity: day.minutes === 0 ? '0.55' : day.isToday ? '1' : '0.82',
    });
    g.appendChild(rect);

    if (day.minutes > 0) {
      const valText = createSvgEl('text', {
        x: centerX.toFixed(1),
        y: (y - 5).toFixed(1),
        'text-anchor': 'middle',
        fill: day.isToday ? 'var(--warning)' : 'var(--text-muted)',
        'font-size': '10',
        'font-family': 'var(--font-mono)',
      });
      valText.textContent = `${day.minutes}m`;
      g.appendChild(valText);
    }

    const dayLabel = createSvgEl('text', {
      x: centerX.toFixed(1),
      y: (height - 6).toFixed(1),
      'text-anchor': 'middle',
      fill: day.isToday ? 'var(--text)' : 'var(--text-dim)',
      'font-size': '10.5',
      'font-weight': day.isToday ? '600' : '400',
    });
    dayLabel.textContent = day.shortLabel;
    g.appendChild(dayLabel);

    g.addEventListener('mouseenter', () => onHoverDay?.(day));
    g.addEventListener('focus', () => onHoverDay?.(day));
    svg.appendChild(g);
  });

  return svg;
}

function buildHabitsHeatmapSvg(heatmap, todayIso, onHoverCell) {
  // 13 weeks (columns) x 7 days (rows) = 91 cells, ending at todayIso in column 12.
  const cols = 13;
  const rows = 7;
  const cellSize = 15;
  const gap = 4;
  const step = cellSize + gap;
  const leftMargin = 26;
  const topMargin = 20;
  const width = leftMargin + cols * step + 6;
  const height = topMargin + rows * step + 6;

  const svg = createSvgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'life-heatmap-svg',
    role: 'img',
    'aria-label': '90天习惯打卡热力图',
  });

  // Weekday labels on the left (rows 0, 2, 4, 6 mapped to actual day-of-week of column 0).
  const firstCell = heatmap[0];
  const firstDow = firstCell ? parseDayIso(firstCell.dayIso).getDay() : 0;
  for (let r = 0; r < rows; r += 1) {
    if (r % 2 !== 0) continue;
    const dow = (firstDow + r) % 7;
    const lbl = createSvgEl('text', {
      x: '2',
      y: String(topMargin + r * step + cellSize - 3),
      fill: 'var(--text-dim)',
      'font-size': '10',
    });
    lbl.textContent = `周${WEEKDAY_SHORT[dow]}`;
    svg.appendChild(lbl);
  }

  // Month markers across the 13 columns
  let lastMonth = -1;
  for (let c = 0; c < cols; c += 1) {
    const idx = c * rows;
    const cell = heatmap[idx];
    if (!cell) continue;
    const d = parseDayIso(cell.dayIso);
    const m = d.getMonth() + 1;
    if (m !== lastMonth) {
      lastMonth = m;
      const monthLabel = createSvgEl('text', {
        x: String(leftMargin + c * step),
        y: '12',
        fill: 'var(--text-muted)',
        'font-size': '10.5',
      });
      monthLabel.textContent = `${m}月`;
      svg.appendChild(monthLabel);
    }
  }

  heatmap.forEach((cell, idx) => {
    const col = Math.floor(idx / rows);
    const row = idx % rows;
    const x = leftMargin + col * step;
    const y = topMargin + row * step;
    const isToday = cell.dayIso === todayIso;
    const pct = cell.total > 0 ? Math.round((cell.count / cell.total) * 100) : 0;

    const rect = createSvgEl('rect', {
      x: String(x),
      y: String(y),
      width: String(cellSize),
      height: String(cellSize),
      rx: '3',
      class: `life-hm-cell life-hm-l${clamp(cell.level, 0, 4)}`,
      ...(isToday
        ? { stroke: 'var(--text)', 'stroke-width': '1.25' }
        : { stroke: 'var(--border-subtle)', 'stroke-width': '0.5' }),
    });
    rect.setAttribute('tabindex', '0');
    rect.setAttribute(
      'aria-label',
      `${cell.dayIso} 完成 ${cell.count}/${cell.total} 项习惯`
    );

    const titleEl = createSvgEl('title');
    titleEl.textContent = `${cell.dayIso}${isToday ? '（今天）' : ''} · 完成 ${cell.count}/${cell.total} 项习惯 (${pct}%)`;
    rect.appendChild(titleEl);

    rect.addEventListener('mouseenter', () => onHoverCell?.(cell));
    rect.addEventListener('focus', () => onHoverCell?.(cell));
    svg.appendChild(rect);
  });

  return svg;
}

// --- Q Prompt Builders ---

function buildWeeklySummaryPrompt(dashboard, timerSnapshot) {
  const focus = dashboard.focus;
  const habits = dashboard.habits;
  const captures = dashboard.captures;

  const lines = [
    '请结合我本周的专注记录、习惯打卡和灵感速记，为我做一份简洁温暖且有洞察的周度复盘，并给出 3 条下周可执行的小优化建议：',
    '',
    '### 1. 专注统计',
    `- 今日专注：${focus.todayMinutes} 分钟（${focus.todaySessions} 次完成）`,
    `- 本周累计专注：${focus.weekMinutes} 分钟（共 ${focus.weekSessions} 次，日均 ${Math.round(focus.weekMinutes / 7)} 分钟）`,
    `- 近 7 天分布：${focus.daily7d.map((d) => `${d.shortLabel} ${d.minutes}m`).join(' / ')}`,
  ];

  if (timerSnapshot?.label) {
    lines.push(`- 当前专注任务：${timerSnapshot.label}`);
  }

  lines.push('', '### 2. 习惯打卡情况');
  if (!habits.length) {
    lines.push('- 目前尚未添加习惯，可顺便建议 2-3 个适合配合番茄钟建立的微习惯。');
  } else {
    const doneToday = habits.filter((h) => h.completedToday).length;
    lines.push(`- 今日打卡进度：${doneToday}/${habits.length}`);
    for (const h of habits) {
      lines.push(
        `- ${h.emoji} ${h.name}：当前连胜 ${h.currentStreak} 天（最佳 ${h.longestStreak} 天），30天完成率 ${h.completionRate30d}%，每周目标 ${h.targetPerWeek} 天，今日${h.completedToday ? '已完成' : '未打卡'}`
      );
    }
  }

  const openCaptures = captures.filter((c) => !c.done);
  if (openCaptures.length > 0) {
    lines.push('', `### 3. 待整理灵感/待办（共 ${openCaptures.length} 条未完成）`);
    for (const c of openCaptures.slice(0, 6)) {
      lines.push(`- [${c.tag}] ${c.text.replace(/\r?\n/g, ' ')}`);
    }
  }

  return lines.join('\n');
}

function buildCaptureOrganizePrompt(capture) {
  const tag = toSafeText(capture?.tag, '灵感');
  const text = toSafeText(capture?.text, '');
  return [
    `请帮我整理并推进这条「${tag}」速记，拆解为清晰可执行的下一步建议：`,
    '',
    `> [${tag}] ${text}`,
  ].join('\n');
}

// --- Main Export ---

/**
 * Initialize the persistent Life Hub Dashboard modal controller.
 *
 * @param {object} [options]
 * @param {Function} [options.openAgentModal]
 * @param {object} [options.apiClient]
 * @param {(prompt: string) => void} [options.onAskQ]
 * @param {(state: { running: boolean, mode: string, remainingSec: number, totalSec: number, label: string, audioPlaying: boolean }) => void} [options.onTimerTick]
 * @returns {{ openLifeHubModal: (opts?: { tab?: 'focus' | 'habits' | 'captures' }) => any, getTimerState: () => object, stopAll: () => void }}
 */
export function initLifeHubModal({ openAgentModal, apiClient, onAskQ, onTimerTick } = {}) {
  const api = createLifeApiAdapter(apiClient);
  const ambientChannels = normalizeAmbientChannels(AMBIENT_CHANNELS);
  const ambientPresets = normalizeAmbientPresets(AMBIENT_PRESETS, ambientChannels);
  const audioCtrl = createSafeAudioController(ambientChannels, ambientPresets);

  // --- Persistent Pomodoro State (survives modal close/reopen) ---
  const timer = {
    running: false,
    presetId: 'pomodoro',
    mode: 'focus',
    phase: 'focus',
    totalSec: 25 * 60,
    remainingSec: 25 * 60,
    label: '',
    startedAtMs: null,
    endAtMs: null,
    intervalId: null,
  };

  // --- Cached Dashboard State ---
  let dashboardState = {
    status: 'idle', // 'idle' | 'loading' | 'ready' | 'error'
    error: '',
    data: normalizeDashboardPayload({}),
  };
  let dashboardFetchSeq = 0;

  // --- Active Modal UI Binding (null when modal is closed) ---
  let activeView = null;

  function getModeMeta(presetId) {
    return POMODORO_MODES.find((m) => m.id === presetId) || POMODORO_MODES[0];
  }

  function getTimerState() {
    const audioSnap = audioCtrl.getState();
    return {
      running: timer.running,
      mode: timer.mode,
      presetId: timer.presetId,
      phase: timer.phase,
      remainingSec: timer.remainingSec,
      totalSec: timer.totalSec,
      label: timer.label,
      audioPlaying: audioSnap.playing,
    };
  }

  function emitTimerTick() {
    const snap = getTimerState();
    if (typeof onTimerTick === 'function') {
      try {
        onTimerTick({
          running: snap.running,
          mode: snap.mode,
          remainingSec: snap.remainingSec,
          totalSec: snap.totalSec,
          label: snap.label,
          audioPlaying: snap.audioPlaying,
        });
      } catch {
        // Ignore callback errors.
      }
    }
    activeView?.syncLiveTimerUi?.();
  }

  function clearTimerInterval() {
    if (timer.intervalId !== null) {
      clearInterval(timer.intervalId);
      timer.intervalId = null;
    }
  }

  async function refreshDashboard({ silent = false } = {}) {
    const seq = ++dashboardFetchSeq;
    if (!silent) {
      dashboardState.status = 'loading';
      dashboardState.error = '';
      activeView?.renderCurrentTab?.();
    }
    try {
      const raw = await api.getLifeDashboard();
      if (seq !== dashboardFetchSeq) return dashboardState.data;
      dashboardState.data = normalizeDashboardPayload(raw);
      dashboardState.status = 'ready';
      dashboardState.error = '';
      activeView?.renderAllTabs?.();
      return dashboardState.data;
    } catch (err) {
      if (seq !== dashboardFetchSeq) return dashboardState.data;
      dashboardState.error = toSafeText(err?.message, '加载生活仪表板失败');
      if (dashboardState.status === 'loading') {
        dashboardState.status = 'error';
      }
      if (!silent) {
        safeToast(`加载失败：${dashboardState.error}`, 'error');
      }
      activeView?.renderAllTabs?.();
      return dashboardState.data;
    }
  }

  async function logCompletedFocus({ early = false } = {}) {
    const modeMeta = getModeMeta(timer.presetId);
    const elapsedSec = Math.max(0, timer.totalSec - timer.remainingSec);
    const plannedMin = Math.max(1, Math.min(240, Math.round(timer.totalSec / 60)));
    const rawMin = early
      ? elapsedSec >= 30
        ? Math.round(elapsedSec / 60)
        : plannedMin
      : plannedMin;
    const loggedMin = Math.max(1, Math.min(240, Math.round(rawMin)));

    const cleanLabel = toSafeText(timer.label, modeMeta.shortLabel).slice(0, 120);
    const nowIso = new Date().toISOString();

    playBellChime();

    // Only log focus sessions to backend (breaks still chime + toast nicely).
    if (timer.phase !== 'break') {
      const payload = {
        label: cleanLabel,
        mode: 'focus',
        durationMin: loggedMin,
        completedAt: nowIso,
      };

      // Optimistic local update for snappy UI feedback
      const d = dashboardState.data;
      d.focus.todayMinutes += loggedMin;
      d.focus.todaySessions += 1;
      d.focus.weekMinutes += loggedMin;
      d.focus.weekSessions += 1;
      const todayBar = d.focus.daily7d[d.focus.daily7d.length - 1];
      if (todayBar) {
        todayBar.minutes += loggedMin;
        todayBar.sessions += 1;
      }
      d.focus.recent = [
        {
          id: `local-${Date.now()}`,
          label: cleanLabel,
          mode: 'focus',
          minutes: loggedMin,
          completedAt: nowIso,
          dayIso: d.todayIso,
        },
        ...d.focus.recent,
      ].slice(0, 6);
      activeView?.renderFocusStats?.();

      try {
        const res = await api.logLifeFocusSession(payload);
        if (res && typeof res === 'object' && res.focusStats) {
          const updated = normalizeDashboardPayload({
            todayIso: dashboardState.data.todayIso,
            focusStats: res.focusStats,
          });
          dashboardState.data.focus = updated.focus;
          activeView?.renderFocusStats?.();
        }
        safeToast(`🍅 专注完成！已记录「${cleanLabel}」${loggedMin} 分钟`, 'success', 3400);
        void refreshDashboard({ silent: true });
      } catch (err) {
        safeToast(`专注已结束，但保存记录失败：${toSafeText(err?.message, '网络错误')}`, 'warning', 3200);
      }
    } else {
      safeToast('☕ 休息时间到，准备好开启下一轮专注了吗？', 'success', 3200);
    }
  }

  function handleTimerFinished() {
    clearTimerInterval();
    const finishedPhase = timer.phase;
    const finishedMode = getModeMeta(timer.presetId);
    timer.running = false;
    timer.remainingSec = 0;
    timer.endAtMs = null;

    void logCompletedFocus({ early: false });

    // Prepare the next companion interval cleanly in ready state.
    if (finishedPhase === 'focus' && finishedMode.breakMinutes > 0) {
      timer.presetId = 'break';
      timer.mode = 'break';
      timer.phase = 'break';
      timer.totalSec = finishedMode.breakMinutes * 60;
      timer.remainingSec = timer.totalSec;
    } else {
      timer.presetId = 'pomodoro';
      timer.mode = 'focus';
      timer.phase = 'focus';
      timer.totalSec = 25 * 60;
      timer.remainingSec = timer.totalSec;
    }
    timer.startedAtMs = null;
    emitTimerTick();
  }

  function tickTimer() {
    if (!timer.running || !timer.endAtMs) return;
    const rem = Math.max(0, Math.ceil((timer.endAtMs - Date.now()) / 1000));
    if (rem !== timer.remainingSec) {
      timer.remainingSec = rem;
      if (rem <= 0) {
        handleTimerFinished();
        return;
      }
      emitTimerTick();
    }
  }

  function startTimer() {
    if (timer.running) return;
    if (timer.remainingSec <= 0) {
      timer.remainingSec = timer.totalSec;
    }
    timer.running = true;
    if (!timer.startedAtMs) {
      timer.startedAtMs = Date.now();
    }
    timer.endAtMs = Date.now() + timer.remainingSec * 1000;
    clearTimerInterval();
    timer.intervalId = setInterval(tickTimer, 500);
    if (typeof timer.intervalId?.unref === 'function') {
      timer.intervalId.unref();
    }
    emitTimerTick();
  }

  function pauseTimer() {
    if (!timer.running) return;
    if (timer.endAtMs) {
      timer.remainingSec = Math.max(0, Math.ceil((timer.endAtMs - Date.now()) / 1000));
    }
    clearTimerInterval();
    timer.running = false;
    timer.endAtMs = null;
    emitTimerTick();
  }

  function toggleTimer() {
    if (timer.running) pauseTimer();
    else startTimer();
  }

  function resetTimer() {
    clearTimerInterval();
    timer.running = false;
    timer.endAtMs = null;
    timer.startedAtMs = null;
    timer.remainingSec = timer.totalSec;
    emitTimerTick();
  }

  function selectTimerMode(presetId) {
    const meta = getModeMeta(presetId);
    clearTimerInterval();
    timer.running = false;
    timer.presetId = meta.id;
    timer.mode = meta.phase === 'break' ? 'break' : 'focus';
    timer.phase = meta.phase;
    timer.totalSec = meta.minutes * 60;
    timer.remainingSec = timer.totalSec;
    timer.startedAtMs = null;
    timer.endAtMs = null;
    emitTimerTick();
  }

  async function completeEarlyAndReset() {
    if (timer.phase === 'break') {
      resetTimer();
      safeToast('已结束本次休息', 'info', 1800);
      return;
    }
    clearTimerInterval();
    timer.running = false;
    timer.endAtMs = null;
    await logCompletedFocus({ early: true });
    timer.startedAtMs = null;
    timer.remainingSec = timer.totalSec;
    emitTimerTick();
  }

  function stopAll() {
    clearTimerInterval();
    timer.running = false;
    timer.endAtMs = null;
    audioCtrl.stop();
    emitTimerTick();
    activeView?.syncMixerUi?.();
  }

  // --- Modal Opener ---

  function openLifeHubModal({ tab = 'focus' } = {}) {
    if (typeof openAgentModal !== 'function') {
      return null;
    }
    ensureStylesInjected();

    let activeTab = tab === 'habits' || tab === 'captures' ? tab : 'focus';
    let disposed = false;
    let waveRafId = null;
    let wavePhase = 0;
    const waveBuffer = new Uint8Array(128);

    // Local UI state for Habits & Captures forms
    let selectedHabitEmoji = HABIT_EMOJI_CHOICES[0];
    let selectedHabitColor = HABIT_COLOR_SWATCHES[0].value;
    let selectedHabitTarget = 5;
    let habitNameDraft = '';
    const pendingDeleteHabitIds = new Map();

    let captureTagDraft = CAPTURE_TAGS[0].id;
    let captureTextDraft = '';
    let captureStatusFilter = 'all'; // 'all' | 'open' | 'done'
    let captureTagFilter = 'all';
    const pendingDeleteCaptureIds = new Map();

    function stopWaveLoop() {
      if (waveRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(waveRafId);
      }
      waveRafId = null;
    }

    function clearPendingDeletes() {
      for (const t of pendingDeleteHabitIds.values()) clearTimeout(t);
      pendingDeleteHabitIds.clear();
      for (const t of pendingDeleteCaptureIds.values()) clearTimeout(t);
      pendingDeleteCaptureIds.clear();
    }

    const modal = openAgentModal({
      id: 'life-hub-modal-overlay',
      title: '专注与生活仪表板 · 番茄钟 / 白噪音 / 习惯 / 灵感',
      type: 'life-hub',
      onCleanup: () => {
        disposed = true;
        stopWaveLoop();
        clearPendingDeletes();
        if (activeView && activeView.modal === modal) {
          activeView = null;
        }
      },
    });

    if (!modal || !modal.body) {
      return null;
    }

    const dialogEl = modal.overlay?.querySelector?.('.agent-modal-dialog');
    if (dialogEl) {
      dialogEl.classList.add('life-hub-dialog');
    }

    const isStillActive = () =>
      !disposed && (typeof modal.isOpen !== 'function' || modal.isOpen());

    const root = document.createElement('div');
    root.className = 'life-hub-root';

    // --- Top Navigation Bar ---
    const topbar = document.createElement('div');
    topbar.className = 'life-hub-topbar';

    const tabList = document.createElement('div');
    tabList.className = 'life-hub-tabs';
    tabList.setAttribute('role', 'tablist');
    tabList.setAttribute('aria-label', '专注与生活仪表板分页');

    const focusTabBtn = document.createElement('button');
    focusTabBtn.type = 'button';
    focusTabBtn.className = 'life-hub-tab-btn';
    focusTabBtn.setAttribute('role', 'tab');
    focusTabBtn.dataset.lifeTab = 'focus';
    const focusLiveDot = document.createElement('span');
    focusLiveDot.className = 'life-hub-live-dot';
    focusLiveDot.hidden = true;
    focusLiveDot.setAttribute('aria-hidden', 'true');
    const focusTabText = document.createElement('span');
    focusTabText.textContent = '🍅 专注与白噪音';
    focusTabBtn.append(focusLiveDot, focusTabText);

    const habitsTabBtn = document.createElement('button');
    habitsTabBtn.type = 'button';
    habitsTabBtn.className = 'life-hub-tab-btn';
    habitsTabBtn.setAttribute('role', 'tab');
    habitsTabBtn.dataset.lifeTab = 'habits';
    const habitsTabText = document.createElement('span');
    habitsTabText.textContent = '🔥 习惯打卡热力图';
    const habitsTabBadge = document.createElement('span');
    habitsTabBadge.className = 'life-hub-tab-badge';
    habitsTabBadge.textContent = '0/0';
    habitsTabBtn.append(habitsTabText, habitsTabBadge);

    const capturesTabBtn = document.createElement('button');
    capturesTabBtn.type = 'button';
    capturesTabBtn.className = 'life-hub-tab-btn';
    capturesTabBtn.setAttribute('role', 'tab');
    capturesTabBtn.dataset.lifeTab = 'captures';
    const capturesTabText = document.createElement('span');
    capturesTabText.textContent = '💡 灵感胶囊 / 速记';
    const capturesTabBadge = document.createElement('span');
    capturesTabBadge.className = 'life-hub-tab-badge';
    capturesTabBadge.textContent = '0';
    capturesTabBtn.append(capturesTabText, capturesTabBadge);

    tabList.append(focusTabBtn, habitsTabBtn, capturesTabBtn);

    const topRight = document.createElement('div');
    topRight.className = 'life-hub-top-right';

    const datePill = document.createElement('span');
    datePill.className = 'life-hub-date-pill';
    datePill.textContent = formatTodayDisplay(dashboardState.data.todayIso);

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'life-btn is-sm';
    refreshBtn.textContent = '刷新';
    refreshBtn.addEventListener('click', () => {
      void refreshDashboard();
    });

    topRight.append(datePill, refreshBtn);
    topbar.append(tabList, topRight);

    // --- 3 Tab Panels ---
    const focusPanel = document.createElement('div');
    focusPanel.className = 'life-hub-panel';
    focusPanel.setAttribute('role', 'tabpanel');

    const habitsPanel = document.createElement('div');
    habitsPanel.className = 'life-hub-panel';
    habitsPanel.setAttribute('role', 'tabpanel');

    const capturesPanel = document.createElement('div');
    capturesPanel.className = 'life-hub-panel';
    capturesPanel.setAttribute('role', 'tabpanel');

    root.append(topbar, focusPanel, habitsPanel, capturesPanel);
    modal.body.replaceChildren(root);

    // =========================================================================
    // TAB 1: Focus & Procedural Soundscape Mixer (stable DOM for smooth ticking)
    // =========================================================================
    const focusHero = document.createElement('div');
    focusHero.className = 'life-focus-hero';

    // 1A. Pomodoro Ring Card
    const pomoCard = document.createElement('section');
    pomoCard.className = 'life-card life-pomo-card';

    const modeRow = document.createElement('div');
    modeRow.className = 'life-mode-row';
    const modeBtns = new Map();
    for (const m of POMODORO_MODES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'life-chip';
      btn.textContent = m.label;
      btn.dataset.pomoMode = m.id;
      btn.addEventListener('click', () => {
        selectTimerMode(m.id);
      });
      modeBtns.set(m.id, btn);
      modeRow.appendChild(btn);
    }

    const ringWrap = document.createElement('div');
    ringWrap.className = 'life-ring-wrap';
    const { svg: ringSvg, progress: ringProgressEl, circumference: ringCircumference } =
      buildPomodoroRingSvg();

    const ringCenter = document.createElement('div');
    ringCenter.className = 'life-ring-center';
    const ringStatusEl = document.createElement('span');
    ringStatusEl.className = 'life-ring-status';
    const ringTimeEl = document.createElement('span');
    ringTimeEl.className = 'life-ring-time';
    const ringSubEl = document.createElement('span');
    ringSubEl.className = 'life-ring-sub';
    ringCenter.append(ringStatusEl, ringTimeEl, ringSubEl);
    ringWrap.append(ringSvg, ringCenter);

    const taskRow = document.createElement('div');
    taskRow.className = 'life-task-row';
    const taskInput = document.createElement('input');
    taskInput.type = 'text';
    taskInput.className = 'life-input life-task-input';
    taskInput.maxLength = 120;
    taskInput.placeholder = '输入当前专注任务（如：完成需求文档 / 阅读 30 页）…';
    taskInput.setAttribute('aria-label', '专注任务名称');
    taskInput.value = timer.label;
    taskInput.addEventListener('input', () => {
      timer.label = taskInput.value;
      emitTimerTick();
    });
    taskRow.appendChild(taskInput);

    const pomoActions = document.createElement('div');
    pomoActions.className = 'life-pomo-actions';

    const startPauseBtn = document.createElement('button');
    startPauseBtn.type = 'button';
    startPauseBtn.className = 'life-btn is-warm';
    startPauseBtn.addEventListener('click', () => {
      toggleTimer();
    });

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'life-btn';
    resetBtn.textContent = '重置';
    resetBtn.addEventListener('click', () => {
      resetTimer();
    });

    const earlyDoneBtn = document.createElement('button');
    earlyDoneBtn.type = 'button';
    earlyDoneBtn.className = 'life-btn is-success';
    earlyDoneBtn.textContent = '提前记录完成';
    earlyDoneBtn.addEventListener('click', () => {
      void completeEarlyAndReset();
    });

    pomoActions.append(startPauseBtn, resetBtn, earlyDoneBtn);
    pomoCard.append(modeRow, ringWrap, taskRow, pomoActions);

    // 1B. Focus KPI + 7-Day Mini SVG Bar Chart Card
    const statsCard = document.createElement('section');
    statsCard.className = 'life-card life-stats-col';
    const statsBody = document.createElement('div');
    statsBody.className = 'life-stats-col';
    statsCard.appendChild(statsBody);

    focusHero.append(pomoCard, statsCard);

    // 1C. Procedural Soundscape Mixer Card
    const mixerCard = document.createElement('section');
    mixerCard.className = 'life-card';

    const mixerHead = document.createElement('div');
    mixerHead.className = 'life-card-head';

    const mixerTitleGroup = document.createElement('div');
    mixerTitleGroup.className = 'life-card-title-group';
    const mixerTitle = document.createElement('h3');
    mixerTitle.className = 'life-card-title';
    mixerTitle.textContent = '🎧 动态白噪音混音台';
    const mixerStatusPill = document.createElement('span');
    mixerStatusPill.className = 'life-pill';
    mixerStatusPill.textContent = '待机';
    mixerTitleGroup.append(mixerTitle, mixerStatusPill);

    const mixerControls = document.createElement('div');
    mixerControls.className = 'life-mixer-controls';

    const audioToggleBtn = document.createElement('button');
    audioToggleBtn.type = 'button';
    audioToggleBtn.className = 'life-btn is-primary';
    audioToggleBtn.addEventListener('click', async () => {
      const snap = audioCtrl.getState();
      if (snap.playing) {
        audioCtrl.pause();
        emitTimerTick();
        syncMixerUi();
      } else {
        try {
          await audioCtrl.play();
          emitTimerTick();
          syncMixerUi();
        } catch (err) {
          safeToast(`无法启动白噪音：${toSafeText(err?.message, '浏览器音频受限')}`, 'error');
        }
      }
    });

    const masterWrap = document.createElement('label');
    masterWrap.className = 'life-master-wrap';
    const masterText = document.createElement('span');
    masterText.textContent = '主音量';
    const masterSlider = document.createElement('input');
    masterSlider.type = 'range';
    masterSlider.className = 'life-master-slider';
    masterSlider.min = '0';
    masterSlider.max = '100';
    masterSlider.step = '1';
    masterSlider.setAttribute('aria-label', '白噪音主音量');
    const masterPctEl = document.createElement('span');
    masterPctEl.className = 'life-channel-pct';
    masterSlider.addEventListener('input', () => {
      const vol = clamp(Number(masterSlider.value) / 100, 0, 1);
      audioCtrl.setMasterVolume(vol);
      masterPctEl.textContent = `${Math.round(vol * 100)}%`;
    });
    masterWrap.append(masterText, masterSlider, masterPctEl);

    mixerControls.append(audioToggleBtn, masterWrap);
    mixerHead.append(mixerTitleGroup, mixerControls);

    // Preset chips + Live Waveform Canvas
    const mixerStrip = document.createElement('div');
    mixerStrip.className = 'life-mixer-strip';

    const presetsRow = document.createElement('div');
    presetsRow.className = 'life-presets-row';
    const presetBtns = new Map();
    for (const preset of ambientPresets) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'life-chip';
      chip.dataset.ambientPreset = preset.id;
      chip.textContent = `${preset.icon} ${preset.label}`;
      chip.addEventListener('click', async () => {
        try {
          await audioCtrl.applyPreset(preset);
          emitTimerTick();
          syncMixerUi();
        } catch (err) {
          safeToast(`切换氛围预设失败：${toSafeText(err?.message, '音频启动受限')}`, 'error');
        }
      });
      presetBtns.set(preset.id, chip);
      presetsRow.appendChild(chip);
    }

    const waveBox = document.createElement('div');
    waveBox.className = 'life-wave-box';
    const waveCanvas = document.createElement('canvas');
    waveCanvas.className = 'life-audio-wave';
    waveCanvas.width = 360;
    waveCanvas.height = 44;
    waveCanvas.setAttribute('aria-label', '白噪音实时波形可视化');
    const waveBadge = document.createElement('span');
    waveBadge.className = 'life-wave-badge';
    waveBadge.textContent = 'IDLE';
    waveBox.append(waveCanvas, waveBadge);

    mixerStrip.append(presetsRow, waveBox);

    // 6 Channel Slider Cards
    const channelsGrid = document.createElement('div');
    channelsGrid.className = 'life-channels-grid';
    const channelRefs = new Map();

    for (const ch of ambientChannels) {
      const card = document.createElement('div');
      card.className = 'life-channel-card';
      card.dataset.ambientChannel = ch.id;

      const top = document.createElement('div');
      top.className = 'life-channel-top';

      const nameBtn = document.createElement('button');
      nameBtn.type = 'button';
      nameBtn.className = 'life-channel-name-btn';
      nameBtn.title = `点击快速开启/静音「${ch.label}」`;
      nameBtn.textContent = `${ch.icon} ${ch.label}`;

      const pctEl = document.createElement('span');
      pctEl.className = 'life-channel-pct';
      pctEl.textContent = '0%';

      top.append(nameBtn, pctEl);

      const descEl = document.createElement('div');
      descEl.className = 'life-channel-desc';
      descEl.textContent = ch.description;

      const slider = document.createElement('input');
      slider.type = 'range';
      slider.className = 'life-channel-slider';
      slider.min = '0';
      slider.max = '100';
      slider.step = '1';
      slider.setAttribute('aria-label', `${ch.label}音量`);

      let lastNonZero = Math.max(0.35, ch.defaultVolume || 0.4);

      slider.addEventListener('input', () => {
        const wasPlaying = audioCtrl.getState().playing;
        const vol = clamp(Number(slider.value) / 100, 0, 1);
        if (vol > 0.02) lastNonZero = vol;
        audioCtrl.setChannelVolume(ch.id, vol);
        const nowPlaying = audioCtrl.getState().playing;
        if (wasPlaying !== nowPlaying) {
          emitTimerTick();
        }
        syncMixerUi();
      });

      nameBtn.addEventListener('click', () => {
        const prev = audioCtrl.getState();
        const cur = prev.volumes[ch.id] ?? 0;
        const nextVol = cur > 0.01 ? 0 : lastNonZero;
        audioCtrl.setChannelVolume(ch.id, nextVol);
        const nowPlaying = audioCtrl.getState().playing;
        if (prev.playing !== nowPlaying) {
          emitTimerTick();
        }
        syncMixerUi();
      });

      card.append(top, descEl, slider);
      channelsGrid.appendChild(card);
      channelRefs.set(ch.id, { card, slider, pctEl });
    }

    mixerCard.append(mixerHead, mixerStrip, channelsGrid);
    focusPanel.append(focusHero, mixerCard);

    // --- Focus Live Sync Functions ---

    function syncLiveTimerUi() {
      if (!isStillActive()) return;
      const snap = getTimerState();
      const modeMeta = getModeMeta(snap.presetId);
      const isBreak = snap.phase === 'break';

      for (const [mId, btn] of modeBtns.entries()) {
        btn.classList.toggle('is-active', mId === snap.presetId);
      }

      const ratio = snap.totalSec > 0 ? clamp(snap.remainingSec / snap.totalSec, 0, 1) : 0;
      const dashOffset = ringCircumference * (1 - ratio);
      ringProgressEl.setAttribute('stroke-dashoffset', dashOffset.toFixed(2));
      ringProgressEl.classList.toggle('is-break', isBreak);

      ringTimeEl.textContent = formatClock(snap.remainingSec);
      ringStatusEl.textContent = snap.running
        ? isBreak
          ? '休息中'
          : '专注中'
        : snap.remainingSec < snap.totalSec
          ? '已暂停'
          : modeMeta.shortLabel;
      ringStatusEl.className = `life-ring-status${
        snap.running ? (isBreak ? ' is-break-running' : ' is-running') : ''
      }`;

      const elapsedMin = Math.floor((snap.totalSec - snap.remainingSec) / 60);
      const pctDone = snap.totalSec > 0 ? Math.round(((snap.totalSec - snap.remainingSec) / snap.totalSec) * 100) : 0;
      ringSubEl.textContent =
        snap.remainingSec < snap.totalSec
          ? `已完成 ${pctDone}% · 已过 ${elapsedMin} 分钟`
          : `目标 ${Math.round(snap.totalSec / 60)} 分钟`;

      if (document.activeElement !== taskInput && taskInput.value !== snap.label) {
        taskInput.value = snap.label;
      }

      startPauseBtn.textContent = snap.running
        ? '暂停'
        : snap.remainingSec < snap.totalSec
          ? '继续'
          : isBreak
            ? '开始休息'
            : '开始专注';
      earlyDoneBtn.hidden = isBreak;

      focusLiveDot.hidden = !(snap.running || snap.audioPlaying);
    }

    function syncMixerUi() {
      if (!isStillActive()) return;
      const snap = audioCtrl.getState();

      audioToggleBtn.textContent = snap.playing ? '⏸ 暂停白噪音' : '▶ 播放白噪音';
      audioToggleBtn.className = `life-btn ${snap.playing ? 'is-success' : 'is-primary'}`;

      mixerStatusPill.textContent = snap.playing ? '实时合成播放中' : '静音待机';
      mixerStatusPill.className = `life-pill${snap.playing ? ' is-ok' : ''}`;

      const masterPct = Math.round(snap.masterVolume * 100);
      masterSlider.value = String(masterPct);
      masterPctEl.textContent = `${masterPct}%`;

      waveBadge.textContent = snap.playing ? 'LIVE' : 'IDLE';
      waveBadge.classList.toggle('is-live', snap.playing);

      for (const [pId, btn] of presetBtns.entries()) {
        btn.classList.toggle('is-active', pId === snap.activePresetId && snap.activePresetId !== '');
      }

      for (const [cId, refs] of channelRefs.entries()) {
        const vol = clamp(snap.volumes[cId] ?? 0, 0, 1);
        const pct = Math.round(vol * 100);
        refs.slider.value = String(pct);
        refs.pctEl.textContent = `${pct}%`;
        refs.card.classList.toggle('is-active', snap.playing && vol > 0.01);
      }

      focusLiveDot.hidden = !(timer.running || snap.playing);
    }

    function renderFocusStats() {
      if (!isStillActive()) return;
      const d = dashboardState.data;
      const focus = d.focus;
      statsBody.replaceChildren();

      const head = document.createElement('div');
      head.className = 'life-card-head';
      const titleEl = document.createElement('h3');
      titleEl.className = 'life-card-title';
      titleEl.textContent = '📊 专注统计与 7 日趋势';
      const statusSub = document.createElement('span');
      statusSub.className = 'life-card-sub';
      statusSub.textContent =
        dashboardState.status === 'loading'
          ? '同步中…'
          : dashboardState.error
            ? '离线缓存视图'
            : `近 7 天累计 ${focus.weekSessions} 次`;
      head.append(titleEl, statusSub);
      statsBody.appendChild(head);

      // KPI Strip
      const kpiStrip = document.createElement('div');
      kpiStrip.className = 'life-kpi-strip';

      const avgMin = Math.round(focus.weekMinutes / 7);
      const weekHrs = (focus.weekMinutes / 60).toFixed(1);
      const kpis = [
        {
          label: '今日专注',
          value: `${focus.todayMinutes}m`,
          sub: `${focus.todaySessions} 次完成`,
        },
        {
          label: '本周专注',
          value: focus.weekMinutes >= 120 ? `${weekHrs}h` : `${focus.weekMinutes}m`,
          sub: `${focus.weekMinutes} 分钟`,
        },
        {
          label: '近 7 天日均',
          value: `${avgMin}m`,
          sub: `共 ${focus.weekSessions} 次番茄`,
        },
      ];

      for (const kpi of kpis) {
        const tile = document.createElement('div');
        tile.className = 'life-kpi-tile';
        const lbl = document.createElement('span');
        lbl.className = 'life-kpi-label';
        lbl.textContent = kpi.label;
        const val = document.createElement('span');
        val.className = 'life-kpi-value';
        val.textContent = kpi.value;
        const sub = document.createElement('span');
        sub.className = 'life-kpi-sub';
        sub.textContent = kpi.sub;
        tile.append(lbl, val, sub);
        kpiStrip.appendChild(tile);
      }
      statsBody.appendChild(kpiStrip);

      // 7-day SVG Bar Chart
      const chartBox = document.createElement('div');
      chartBox.className = 'life-chart-box';
      const chartHead = document.createElement('div');
      chartHead.className = 'life-chart-head';
      const chartTitle = document.createElement('span');
      chartTitle.textContent = '近 7 天专注时长';
      const chartHover = document.createElement('span');
      chartHover.className = 'life-recent-meta';
      const todayItem = focus.daily7d[focus.daily7d.length - 1];
      chartHover.textContent = todayItem
        ? `今天 · ${todayItem.minutes} 分钟 · ${todayItem.sessions} 次`
        : '';
      chartHead.append(chartTitle, chartHover);

      const chartSvg = buildFocus7dBarChartSvg(focus.daily7d, (day) => {
        chartHover.textContent = `${day.dayIso} (${day.shortLabel}) · ${day.minutes} 分钟 · ${day.sessions} 次`;
      });
      chartBox.append(chartHead, chartSvg);
      statsBody.appendChild(chartBox);

      // Recent Focus Sessions
      const recentWrap = document.createElement('div');
      recentWrap.className = 'life-recent-list';
      if (focus.recent.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'life-card-sub';
        empty.textContent = '完成一次番茄专注后，记录会自动汇总到这里。';
        recentWrap.appendChild(empty);
      } else {
        for (const item of focus.recent.slice(0, 3)) {
          const row = document.createElement('div');
          row.className = 'life-recent-item';
          const lbl = document.createElement('span');
          lbl.className = 'life-recent-label';
          lbl.textContent = `🍅 ${item.label}`;
          const meta = document.createElement('span');
          meta.className = 'life-recent-meta';
          const tStr = formatShortTime(item.completedAt);
          meta.textContent = tStr ? `${item.minutes}m · ${tStr}` : `${item.minutes}m`;
          row.append(lbl, meta);
          recentWrap.appendChild(row);
        }
      }
      statsBody.appendChild(recentWrap);
    }

    // --- Real-time Waveform Visualizer (RAF ONLY while modal is open & on Focus tab) ---

    function drawWaveformFrame() {
      if (!isStillActive() || activeTab !== 'focus') {
        waveRafId = null;
        return;
      }

      const ctx = typeof waveCanvas.getContext === 'function' ? waveCanvas.getContext('2d') : null;
      if (ctx) {
        const w = waveCanvas.width;
        const h = waveCanvas.height;
        const midY = h / 2;
        ctx.clearRect(0, 0, w, h);

        const styles =
          typeof getComputedStyle === 'function'
            ? getComputedStyle(document.documentElement)
            : null;
        const borderColor = styles?.getPropertyValue('--border')?.trim() || '#2c2a27';
        const accentColor = styles?.getPropertyValue('--warning')?.trim() || '#f59e42';
        const okColor = styles?.getPropertyValue('--ok')?.trim() || '#5cc493';

        // Center baseline
        ctx.strokeStyle = borderColor;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, midY);
        ctx.lineTo(w, midY);
        ctx.stroke();

        const snap = audioCtrl.getState();
        if (snap.playing) {
          wavePhase += 0.085;
          const samples = audioCtrl.readWaveform(waveBuffer);
          const activeEnergy =
            snap.masterVolume *
            Math.min(
              1,
              Object.values(snap.volumes).reduce((acc, v) => acc + v, 0) / 1.4
            );

          // Check whether real analyser samples contain non-flat energy
          let peakDev = 0;
          if (samples && samples.length > 0) {
            const isFloat = samples instanceof Float32Array;
            for (let i = 0; i < samples.length; i += 1) {
              const norm = isFloat ? samples[i] : (samples[i] - 128) / 128;
              const a = Math.abs(norm);
              if (a > peakDev) peakDev = a;
            }
          }

          const grad = ctx.createLinearGradient(0, 0, w, 0);
          grad.addColorStop(0, okColor);
          grad.addColorStop(0.5, accentColor);
          grad.addColorStop(1, okColor);

          ctx.strokeStyle = grad;
          ctx.lineWidth = 2;
          ctx.lineJoin = 'round';
          ctx.beginPath();

          const points = 72;
          for (let i = 0; i <= points; i += 1) {
            const t = i / points;
            const x = t * w;
            const env = Math.sin(t * Math.PI); // Smooth tapered ends
            let yOffset = 0;

            if (samples && samples.length > 0 && peakDev > 0.004) {
              const sIdx = Math.min(samples.length - 1, Math.floor(t * (samples.length - 1)));
              const isFloat = samples instanceof Float32Array;
              const norm = isFloat ? samples[sIdx] : (samples[sIdx] - 128) / 128;
              yOffset = norm * (h * 0.42) * Math.max(0.35, env);
            } else {
              // Gentle organic synthesis wave when engine uses muted/headless output
              const amp = Math.max(2.5, activeEnergy * (h * 0.34));
              yOffset =
                (Math.sin(t * Math.PI * 6 + wavePhase) * 0.6 +
                  Math.sin(t * Math.PI * 13 - wavePhase * 1.45) * 0.28 +
                  Math.cos(t * Math.PI * 21 + wavePhase * 0.7) * 0.12) *
                amp *
                env;
            }

            const y = midY + clamp(yOffset, -(midY - 3), midY - 3);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
      }

      if (typeof requestAnimationFrame === 'function') {
        waveRafId = requestAnimationFrame(drawWaveformFrame);
      }
    }

    function startWaveLoop() {
      if (waveRafId !== null || !isStillActive() || activeTab !== 'focus') return;
      if (typeof requestAnimationFrame === 'function') {
        waveRafId = requestAnimationFrame(drawWaveformFrame);
      } else {
        drawWaveformFrame();
      }
    }

    // =========================================================================
    // TAB 2: Habits & 90-Day Heatmap
    // =========================================================================

    async function handleToggleHabitDay(habit, dayIso) {
      const targetDay = dayIso || dashboardState.data.todayIso;
      const hadDay = habit.daySet.has(targetDay);
      // Optimistic toggle
      if (hadDay) habit.daySet.delete(targetDay);
      else habit.daySet.add(targetDay);

      const d = dashboardState.data;
      d.habits = d.habits.map((h) =>
        h.id === habit.id ? computeHabitMetrics(h, d.todayIso) : h
      );
      d.heatmap = buildHeatmapFromHabits(d.habits, null, d.todayIso);
      renderHabitsPanel();
      syncTopBadges();

      try {
        await api.toggleLifeHabit(habit.id, targetDay);
        void refreshDashboard({ silent: true });
      } catch (err) {
        // Revert optimistic update on failure
        if (hadDay) habit.daySet.add(targetDay);
        else habit.daySet.delete(targetDay);
        d.habits = d.habits.map((h) =>
          h.id === habit.id ? computeHabitMetrics(h, d.todayIso) : h
        );
        d.heatmap = buildHeatmapFromHabits(d.habits, null, d.todayIso);
        renderHabitsPanel();
        syncTopBadges();
        safeToast(`打卡更新失败：${toSafeText(err?.message, '请重试')}`, 'error');
      }
    }

    async function handleAddHabit(event) {
      event?.preventDefault?.();
      const name = toSafeText(habitNameDraft);
      if (!name) {
        safeToast('请先输入习惯名称', 'warning', 2000);
        return;
      }
      const emoji = toSafeText(selectedHabitEmoji, '✨').slice(0, 4);
      const color = selectedHabitColor || HABIT_COLOR_SWATCHES[0].value;
      const targetPerWeek = clamp(selectedHabitTarget, 1, 7);

      try {
        await api.saveLifeHabit({
          name,
          title: name,
          emoji,
          icon: emoji,
          color,
          targetPerWeek,
          weeklyTarget: targetPerWeek,
        });
        habitNameDraft = '';
        safeToast(`已添加习惯「${emoji} ${name}」`, 'success', 2200);
        await refreshDashboard({ silent: true });
      } catch (err) {
        safeToast(`添加习惯失败：${toSafeText(err?.message, '未知错误')}`, 'error');
      }
    }

    async function handleDeleteHabit(habit) {
      if (!pendingDeleteHabitIds.has(habit.id)) {
        const timerId = setTimeout(() => {
          pendingDeleteHabitIds.delete(habit.id);
          renderHabitsPanel();
        }, DELETE_CONFIRM_MS);
        pendingDeleteHabitIds.set(habit.id, timerId);
        renderHabitsPanel();
        return;
      }
      const existingTimer = pendingDeleteHabitIds.get(habit.id);
      if (existingTimer) clearTimeout(existingTimer);
      pendingDeleteHabitIds.delete(habit.id);

      try {
        await api.deleteLifeHabit(habit.id);
        const d = dashboardState.data;
        d.habits = d.habits.filter((h) => h.id !== habit.id);
        d.heatmap = buildHeatmapFromHabits(d.habits, null, d.todayIso);
        renderHabitsPanel();
        syncTopBadges();
        safeToast(`已删除习惯「${habit.name}」`, 'info', 2200);
        void refreshDashboard({ silent: true });
      } catch (err) {
        safeToast(`删除习惯失败：${toSafeText(err?.message, '未知错误')}`, 'error');
      }
    }

    function renderHabitsPanel() {
      if (!isStillActive()) return;
      const d = dashboardState.data;
      const habits = d.habits;
      const heatmap = d.heatmap;
      habitsPanel.replaceChildren();

      // Header KPIs + Ask Q Summary Button
      const headerRow = document.createElement('div');
      headerRow.className = 'life-habits-header';

      const pills = document.createElement('div');
      pills.className = 'life-habits-pills';
      const doneTodayCount = habits.filter((h) => h.completedToday).length;
      const bestCurrentStreak = habits.reduce((mx, h) => Math.max(mx, h.currentStreak), 0);
      const totalCheckins91d = heatmap.reduce((acc, c) => acc + c.count, 0);

      const p1 = document.createElement('span');
      p1.className = `life-pill${habits.length > 0 && doneTodayCount === habits.length ? ' is-ok' : ''}`;
      p1.textContent = `今日打卡 ${doneTodayCount}/${habits.length}`;

      const p2 = document.createElement('span');
      p2.className = `life-pill${bestCurrentStreak > 0 ? ' is-warm' : ''}`;
      p2.textContent = `🔥 最高连胜 ${bestCurrentStreak} 天`;

      const p3 = document.createElement('span');
      p3.className = 'life-pill';
      p3.textContent = `91 天累计 ${totalCheckins91d} 次`;

      pills.append(p1, p2, p3);

      const askSummaryBtn = document.createElement('button');
      askSummaryBtn.type = 'button';
      askSummaryBtn.className = 'life-btn is-primary';
      askSummaryBtn.textContent = '✨ 让 Q 总结我的本周专注与习惯';
      askSummaryBtn.addEventListener('click', () => {
        const prompt = buildWeeklySummaryPrompt(dashboardState.data, getTimerState());
        if (typeof onAskQ === 'function') {
          onAskQ(prompt);
          safeToast('已将本周专注与习惯数据发送给 Q', 'success', 2400);
          modal.close?.();
        } else {
          safeToast('当前未连接 Q 对话回调', 'info', 2200);
        }
      });

      headerRow.append(pills, askSummaryBtn);
      habitsPanel.appendChild(headerRow);

      // 90-Day Pure-SVG Contribution Heatmap Card
      const hmCard = document.createElement('section');
      hmCard.className = 'life-card';

      const hmHead = document.createElement('div');
      hmHead.className = 'life-card-head';

      const hmTitleGroup = document.createElement('div');
      hmTitleGroup.className = 'life-card-title-group';
      const hmTitle = document.createElement('h3');
      hmTitle.className = 'life-card-title';
      hmTitle.textContent = '🗓️ 90 天习惯打卡热力图';
      const hmReadout = document.createElement('span');
      hmReadout.className = 'life-card-sub';
      const todayCell = heatmap[heatmap.length - 1];
      hmReadout.textContent = todayCell
        ? `今天 (${todayCell.dayIso}) · 完成 ${todayCell.count}/${todayCell.total} 项`
        : '悬停日期方格查看每日明细';
      hmTitleGroup.append(hmTitle, hmReadout);

      const legend = document.createElement('div');
      legend.className = 'life-hm-legend';
      const lessLbl = document.createElement('span');
      lessLbl.textContent = '少';
      legend.appendChild(lessLbl);
      for (let lvl = 0; lvl <= 4; lvl += 1) {
        const sw = document.createElement('span');
        sw.className = `life-hm-swatch life-hm-l${lvl}`;
        sw.setAttribute('aria-hidden', 'true');
        legend.appendChild(sw);
      }
      const moreLbl = document.createElement('span');
      moreLbl.textContent = '多';
      legend.appendChild(moreLbl);

      hmHead.append(hmTitleGroup, legend);

      const hmWrap = document.createElement('div');
      hmWrap.className = 'life-heatmap-wrap';
      const hmSvg = buildHabitsHeatmapSvg(heatmap, d.todayIso, (cell) => {
        const pct = cell.total > 0 ? Math.round((cell.count / cell.total) * 100) : 0;
        hmReadout.textContent = `${cell.dayIso} · 完成 ${cell.count}/${cell.total} 项习惯 (${pct}%)`;
      });
      hmWrap.appendChild(hmSvg);

      hmCard.append(hmHead, hmWrap);
      habitsPanel.appendChild(hmCard);

      // Quick Add Habit Form Card
      const formCard = document.createElement('section');
      formCard.className = 'life-card';

      const form = document.createElement('form');
      form.className = 'life-habit-form';
      form.addEventListener('submit', (e) => {
        void handleAddHabit(e);
      });

      const formRow1 = document.createElement('div');
      formRow1.className = 'life-habit-form-row';

      const emojiInput = document.createElement('input');
      emojiInput.type = 'text';
      emojiInput.className = 'life-input life-emoji-input';
      emojiInput.maxLength = 4;
      emojiInput.value = selectedHabitEmoji;
      emojiInput.setAttribute('aria-label', '习惯图标 Emoji');
      emojiInput.addEventListener('input', () => {
        selectedHabitEmoji = emojiInput.value || '✨';
      });

      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'life-input life-habit-name-input';
      nameInput.maxLength = 60;
      nameInput.placeholder = '新增习惯（如：每天阅读 30 分钟 / 运动 / 喝水 2L）…';
      nameInput.setAttribute('aria-label', '习惯名称');
      nameInput.value = habitNameDraft;
      nameInput.addEventListener('input', () => {
        habitNameDraft = nameInput.value;
      });

      const targetSelect = document.createElement('select');
      targetSelect.className = 'life-select';
      targetSelect.setAttribute('aria-label', '每周目标天数');
      for (let t = 7; t >= 1; t -= 1) {
        const opt = document.createElement('option');
        opt.value = String(t);
        opt.textContent = `每周 ${t} 天`;
        if (t === selectedHabitTarget) opt.selected = true;
        targetSelect.appendChild(opt);
      }
      targetSelect.addEventListener('change', () => {
        selectedHabitTarget = clamp(Number(targetSelect.value), 1, 7);
      });

      const addBtn = document.createElement('button');
      addBtn.type = 'submit';
      addBtn.className = 'life-btn is-warm';
      addBtn.textContent = '+ 添加习惯';

      formRow1.append(emojiInput, nameInput, targetSelect, addBtn);

      const formRow2 = document.createElement('div');
      formRow2.className = 'life-habit-form-row';
      formRow2.style.justifyContent = 'space-between';

      const emojiStrip = document.createElement('div');
      emojiStrip.className = 'life-emoji-strip';
      for (const em of HABIT_EMOJI_CHOICES) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `life-emoji-btn${em === selectedHabitEmoji ? ' is-active' : ''}`;
        btn.textContent = em;
        btn.title = `选择图标 ${em}`;
        btn.addEventListener('click', () => {
          selectedHabitEmoji = em;
          emojiInput.value = em;
          for (const child of Array.from(emojiStrip.children)) {
            child.classList.toggle('is-active', child.textContent === em);
          }
        });
        emojiStrip.appendChild(btn);
      }

      const swatchRow = document.createElement('div');
      swatchRow.className = 'life-swatch-row';
      for (const sw of HABIT_COLOR_SWATCHES) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `life-color-swatch${sw.value === selectedHabitColor ? ' is-active' : ''}`;
        btn.style.background = sw.value;
        btn.title = sw.name;
        btn.setAttribute('aria-label', `习惯配色：${sw.name}`);
        btn.setAttribute('aria-pressed', sw.value === selectedHabitColor ? 'true' : 'false');
        btn.addEventListener('click', () => {
          selectedHabitColor = sw.value;
          for (const child of Array.from(swatchRow.children)) {
            const active = child === btn;
            child.classList.toggle('is-active', active);
            child.setAttribute('aria-pressed', active ? 'true' : 'false');
          }
        });
        swatchRow.appendChild(btn);
      }

      formRow2.append(emojiStrip, swatchRow);
      form.append(formRow1, formRow2);
      formCard.appendChild(form);
      habitsPanel.appendChild(formCard);

      // Habit List Cards
      if (habits.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'life-empty-box';
        empty.textContent =
          dashboardState.status === 'loading'
            ? '正在加载习惯清单…'
            : '还没有习惯卡片，在上方添加你的第一个每日微习惯吧！';
        habitsPanel.appendChild(empty);
        return;
      }

      const list = document.createElement('div');
      list.className = 'life-habit-list';

      for (const habit of habits) {
        const card = document.createElement('div');
        card.className = `life-habit-card${habit.completedToday ? ' is-done-today' : ''}`;

        const left = document.createElement('div');
        left.className = 'life-habit-left';

        // Big tactile Today check-in button
        const checkBtn = document.createElement('button');
        checkBtn.type = 'button';
        checkBtn.className = `life-habit-check-btn${habit.completedToday ? ' is-checked' : ''}`;
        checkBtn.textContent = habit.completedToday ? '✓' : '';
        checkBtn.title = habit.completedToday ? '今日已打卡（点击取消）' : '点击完成今日打卡';
        checkBtn.setAttribute('aria-label', `${habit.name} 今日打卡`);
        checkBtn.setAttribute('aria-pressed', habit.completedToday ? 'true' : 'false');
        checkBtn.style.borderColor = habit.color;
        if (habit.completedToday) {
          checkBtn.style.background = habit.color;
        }
        checkBtn.addEventListener('click', () => {
          void handleToggleHabitDay(habit, d.todayIso);
        });

        const info = document.createElement('div');
        info.className = 'life-habit-info';

        const titleRow = document.createElement('div');
        titleRow.className = 'life-habit-title-row';

        const nameEl = document.createElement('span');
        nameEl.className = 'life-habit-name';
        nameEl.textContent = `${habit.emoji} ${habit.name}`;

        const targetPill = document.createElement('span');
        targetPill.className = 'life-pill';
        targetPill.textContent = `每周 ${habit.targetPerWeek} 天`;

        titleRow.append(nameEl, targetPill);

        const metricsRow = document.createElement('div');
        metricsRow.className = 'life-habit-metrics';

        const streakPill = document.createElement('span');
        streakPill.className = `life-pill${habit.currentStreak > 0 ? ' is-warm' : ''}`;
        streakPill.textContent = `🔥 ${habit.currentStreak} 天连胜`;

        const longestPill = document.createElement('span');
        longestPill.className = 'life-pill';
        longestPill.textContent = `最佳 ${habit.longestStreak} 天`;

        const ratePill = document.createElement('span');
        ratePill.className = `life-pill${habit.completionRate30d >= 70 ? ' is-ok' : ''}`;
        ratePill.textContent = `30天 ${habit.completionRate30d}%`;

        metricsRow.append(streakPill, longestPill, ratePill);
        info.append(titleRow, metricsRow);
        left.append(checkBtn, info);

        const right = document.createElement('div');
        right.className = 'life-habit-right';

        // Mini 7-day interactive dot strip
        const strip7d = document.createElement('div');
        strip7d.className = 'life-habit-7d';
        strip7d.setAttribute('aria-label', '近7天打卡记录');
        for (const dayObj of habit.last7Days) {
          const dotBtn = document.createElement('button');
          dotBtn.type = 'button';
          dotBtn.className = `life-habit-day-dot${dayObj.done ? ' is-done' : ''}${
            dayObj.isToday ? ' is-today' : ''
          }`;
          dotBtn.textContent = dayObj.done ? '✓' : dayObj.weekday;
          dotBtn.title = `${dayObj.dayIso}（周${dayObj.weekday}）${
            dayObj.done ? '已打卡' : '未打卡'
          } — 点击切换`;
          dotBtn.setAttribute('aria-pressed', dayObj.done ? 'true' : 'false');
          if (dayObj.done) {
            dotBtn.style.background = habit.color;
          }
          dotBtn.addEventListener('click', () => {
            void handleToggleHabitDay(habit, dayObj.dayIso);
          });
          strip7d.appendChild(dotBtn);
        }

        const isConfirming = pendingDeleteHabitIds.has(habit.id);
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = `life-btn is-sm${isConfirming ? ' is-danger' : ''}`;
        delBtn.textContent = isConfirming ? '确认删除' : '删除';
        delBtn.addEventListener('click', () => {
          void handleDeleteHabit(habit);
        });

        right.append(strip7d, delBtn);
        card.append(left, right);
        list.appendChild(card);
      }

      habitsPanel.appendChild(list);
    }

    // =========================================================================
    // TAB 3: Quick Captures (Sticky Notes / Inspiration Capsule)
    // =========================================================================

    function getCaptureTagMeta(tagName) {
      return CAPTURE_TAGS.find((t) => t.id === tagName) || CAPTURE_TAGS[0];
    }

    async function handleAddCapture(event) {
      event?.preventDefault?.();
      const text = toSafeText(captureTextDraft);
      if (!text) {
        safeToast('请先输入灵感或待办内容', 'warning', 1800);
        return;
      }
      const tag = captureTagDraft || CAPTURE_TAGS[0].id;
      try {
        await api.saveLifeCapture({
          text,
          content: text,
          tag,
          category: tag,
          done: false,
          completed: false,
          pinned: false,
        });
        captureTextDraft = '';
        safeToast(`已保存至「${tag}」`, 'success', 2000);
        await refreshDashboard({ silent: true });
      } catch (err) {
        safeToast(`保存速记失败：${toSafeText(err?.message, '未知错误')}`, 'error');
      }
    }

    async function handleUpdateCapture(capture, patch) {
      const next = { ...capture, ...patch };
      const d = dashboardState.data;
      d.captures = d.captures.map((c) => (c.id === capture.id ? next : c));
      renderCapturesPanel();
      syncTopBadges();

      try {
        await api.saveLifeCapture({
          id: next.id,
          text: next.text,
          content: next.text,
          tag: next.tag,
          category: next.tag,
          done: Boolean(next.done),
          completed: Boolean(next.done),
          pinned: Boolean(next.pinned),
        });
        void refreshDashboard({ silent: true });
      } catch (err) {
        // Revert on failure
        d.captures = d.captures.map((c) => (c.id === capture.id ? capture : c));
        renderCapturesPanel();
        syncTopBadges();
        safeToast(`更新速记失败：${toSafeText(err?.message, '未知错误')}`, 'error');
      }
    }

    async function handleDeleteCapture(capture) {
      if (!pendingDeleteCaptureIds.has(capture.id)) {
        const timerId = setTimeout(() => {
          pendingDeleteCaptureIds.delete(capture.id);
          renderCapturesPanel();
        }, DELETE_CONFIRM_MS);
        pendingDeleteCaptureIds.set(capture.id, timerId);
        renderCapturesPanel();
        return;
      }
      const existingTimer = pendingDeleteCaptureIds.get(capture.id);
      if (existingTimer) clearTimeout(existingTimer);
      pendingDeleteCaptureIds.delete(capture.id);

      try {
        await api.deleteLifeCapture(capture.id);
        const d = dashboardState.data;
        d.captures = d.captures.filter((c) => c.id !== capture.id);
        renderCapturesPanel();
        syncTopBadges();
        safeToast('已删除该条速记', 'info', 1800);
        void refreshDashboard({ silent: true });
      } catch (err) {
        safeToast(`删除速记失败：${toSafeText(err?.message, '未知错误')}`, 'error');
      }
    }

    function renderCapturesPanel() {
      if (!isStillActive()) return;
      const captures = dashboardState.data.captures;
      capturesPanel.replaceChildren();

      // Instant Input Card
      const composerCard = document.createElement('section');
      composerCard.className = 'life-card';

      const form = document.createElement('form');
      form.className = 'life-capture-composer';
      form.addEventListener('submit', (e) => {
        void handleAddCapture(e);
      });

      const inputRow = document.createElement('div');
      inputRow.className = 'life-capture-input-row';

      const tagSelect = document.createElement('select');
      tagSelect.className = 'life-select';
      tagSelect.setAttribute('aria-label', '选择速记标签');
      for (const t of CAPTURE_TAGS) {
        const opt = document.createElement('option');
        opt.value = t.id;
        opt.textContent = t.label;
        if (t.id === captureTagDraft) opt.selected = true;
        tagSelect.appendChild(opt);
      }

      const textInput = document.createElement('input');
      textInput.type = 'text';
      textInput.className = 'life-input life-capture-input';
      textInput.placeholder = '记下一个灵感、待办、想看的书影或购物清单，按 Enter 立即保存…';
      textInput.setAttribute('aria-label', '速记内容');
      textInput.value = captureTextDraft;
      textInput.addEventListener('input', () => {
        captureTextDraft = textInput.value;
      });

      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'life-btn is-primary';
      saveBtn.textContent = '+ 记下来';

      inputRow.append(tagSelect, textInput, saveBtn);

      const tagChipRow = document.createElement('div');
      tagChipRow.className = 'life-capture-tag-row';
      const syncTagButtons = () => {
        tagSelect.value = captureTagDraft;
        for (const chip of Array.from(tagChipRow.children)) {
          const isAct = chip.dataset.tagId === captureTagDraft;
          chip.classList.toggle('is-accent-active', isAct);
          chip.setAttribute('aria-pressed', isAct ? 'true' : 'false');
        }
      };

      tagSelect.addEventListener('change', () => {
        captureTagDraft = tagSelect.value;
        syncTagButtons();
      });

      for (const t of CAPTURE_TAGS) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `life-chip${t.id === captureTagDraft ? ' is-accent-active' : ''}`;
        chip.dataset.tagId = t.id;
        chip.setAttribute('aria-pressed', t.id === captureTagDraft ? 'true' : 'false');
        const dot = document.createElement('span');
        dot.className = 'life-tag-dot';
        dot.style.background = t.accent;
        dot.setAttribute('aria-hidden', 'true');
        const lbl = document.createElement('span');
        lbl.textContent = t.label;
        chip.append(dot, lbl);
        chip.addEventListener('click', () => {
          captureTagDraft = t.id;
          syncTagButtons();
          textInput.focus();
        });
        tagChipRow.appendChild(chip);
      }

      form.append(inputRow, tagChipRow);
      composerCard.appendChild(form);
      capturesPanel.appendChild(composerCard);

      // Filter Strip (全部 / 未完成 / 已完成 + optional tag filter)
      const filterRow = document.createElement('div');
      filterRow.className = 'life-capture-filters';

      const totalCount = captures.length;
      const openCount = captures.filter((c) => !c.done).length;
      const doneCount = captures.filter((c) => c.done).length;

      const statusGroup = document.createElement('div');
      statusGroup.className = 'life-capture-tag-row';

      const statusDefs = [
        { id: 'all', label: `全部 (${totalCount})` },
        { id: 'open', label: `未完成 (${openCount})` },
        { id: 'done', label: `已完成 (${doneCount})` },
      ];
      for (const st of statusDefs) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `life-chip${captureStatusFilter === st.id ? ' is-active' : ''}`;
        chip.textContent = st.label;
        chip.addEventListener('click', () => {
          captureStatusFilter = st.id;
          renderCapturesPanel();
        });
        statusGroup.appendChild(chip);
      }

      const tagFilterGroup = document.createElement('div');
      tagFilterGroup.className = 'life-capture-tag-row';
      const allTagsChip = document.createElement('button');
      allTagsChip.type = 'button';
      allTagsChip.className = `life-chip${captureTagFilter === 'all' ? ' is-accent-active' : ''}`;
      allTagsChip.textContent = '全部标签';
      allTagsChip.addEventListener('click', () => {
        captureTagFilter = 'all';
        renderCapturesPanel();
      });
      tagFilterGroup.appendChild(allTagsChip);

      for (const t of CAPTURE_TAGS) {
        const countForTag = captures.filter((c) => c.tag === t.id).length;
        if (countForTag === 0 && captureTagFilter !== t.id) continue;
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `life-chip${captureTagFilter === t.id ? ' is-accent-active' : ''}`;
        chip.textContent = `${t.label} ${countForTag}`;
        chip.addEventListener('click', () => {
          captureTagFilter = captureTagFilter === t.id ? 'all' : t.id;
          renderCapturesPanel();
        });
        tagFilterGroup.appendChild(chip);
      }

      filterRow.append(statusGroup, tagFilterGroup);
      capturesPanel.appendChild(filterRow);

      // Filtered & sorted sticky notes (pinned first, then open, then newest)
      const filtered = captures
        .filter((c) => {
          if (captureStatusFilter === 'open' && c.done) return false;
          if (captureStatusFilter === 'done' && !c.done) return false;
          if (captureTagFilter !== 'all' && c.tag !== captureTagFilter) return false;
          return true;
        })
        .sort((a, b) => {
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
          if (a.done !== b.done) return a.done ? 1 : -1;
          return String(b.updatedAt || b.createdAt || '').localeCompare(
            String(a.updatedAt || a.createdAt || '')
          );
        });

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'life-empty-box';
        empty.textContent =
          totalCount === 0
            ? '灵感胶囊还是空的，随时记录闪现的想法、待办或书影清单吧。'
            : '当前筛选条件下暂无速记卡片。';
        capturesPanel.appendChild(empty);
        return;
      }

      const grid = document.createElement('div');
      grid.className = 'life-capture-grid';

      for (const cap of filtered) {
        const tagMeta = getCaptureTagMeta(cap.tag);
        const card = document.createElement('article');
        card.className = `life-note-card${cap.pinned ? ' is-pinned' : ''}${cap.done ? ' is-done' : ''}`;
        card.style.borderLeftColor = tagMeta.accent;

        const head = document.createElement('div');
        head.className = 'life-note-head';

        const headLeft = document.createElement('div');
        headLeft.className = 'life-note-head-left';

        const checkBtn = document.createElement('button');
        checkBtn.type = 'button';
        checkBtn.className = `life-note-check${cap.done ? ' is-checked' : ''}`;
        checkBtn.textContent = cap.done ? '✓' : '';
        checkBtn.setAttribute('role', 'checkbox');
        checkBtn.setAttribute('aria-checked', cap.done ? 'true' : 'false');
        checkBtn.setAttribute('aria-label', cap.done ? '标记为未完成' : '标记为已完成');
        checkBtn.addEventListener('click', () => {
          void handleUpdateCapture(cap, { done: !cap.done });
        });

        const tagPill = document.createElement('span');
        tagPill.className = 'life-pill';
        const tDot = document.createElement('span');
        tDot.className = 'life-tag-dot';
        tDot.style.background = tagMeta.accent;
        tDot.setAttribute('aria-hidden', 'true');
        const tText = document.createElement('span');
        tText.textContent = cap.tag;
        tagPill.append(tDot, tText);

        headLeft.append(checkBtn, tagPill);

        if (cap.pinned) {
          const pinBadge = document.createElement('span');
          pinBadge.className = 'life-pill is-warm';
          pinBadge.textContent = '📌 置顶';
          headLeft.appendChild(pinBadge);
        }

        const timeEl = document.createElement('span');
        timeEl.className = 'life-note-time';
        timeEl.textContent = formatShortTime(cap.createdAt);

        head.append(headLeft, timeEl);

        const bodyEl = document.createElement('div');
        bodyEl.className = 'life-note-body';
        bodyEl.textContent = cap.text;

        const actions = document.createElement('div');
        actions.className = 'life-note-actions';

        const leftActions = document.createElement('div');
        leftActions.className = 'life-note-actions-group';

        const pinBtn = document.createElement('button');
        pinBtn.type = 'button';
        pinBtn.className = `life-btn is-sm${cap.pinned ? ' is-warm' : ''}`;
        pinBtn.textContent = cap.pinned ? '取消置顶' : '📌 置顶';
        pinBtn.addEventListener('click', () => {
          void handleUpdateCapture(cap, { pinned: !cap.pinned });
        });

        const askBtn = document.createElement('button');
        askBtn.type = 'button';
        askBtn.className = 'life-btn is-sm is-primary';
        askBtn.textContent = '发送给 Q 整理';
        askBtn.addEventListener('click', () => {
          const prompt = buildCaptureOrganizePrompt(cap);
          if (typeof onAskQ === 'function') {
            onAskQ(prompt);
            safeToast('已将该速记发送给 Q 整理', 'success', 2200);
            modal.close?.();
          } else {
            safeToast('当前未连接 Q 对话回调', 'info', 2200);
          }
        });

        leftActions.append(pinBtn, askBtn);

        const isConfirming = pendingDeleteCaptureIds.has(cap.id);
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = `life-btn is-sm${isConfirming ? ' is-danger' : ''}`;
        delBtn.textContent = isConfirming ? '确认删除' : '删除';
        delBtn.addEventListener('click', () => {
          void handleDeleteCapture(cap);
        });

        actions.append(leftActions, delBtn);
        card.append(head, bodyEl, actions);
        grid.appendChild(card);
      }

      capturesPanel.appendChild(grid);
    }

    // --- Tab Switching & Full Sync ---

    function syncTopBadges() {
      if (!isStillActive()) return;
      const d = dashboardState.data;
      datePill.textContent = formatTodayDisplay(d.todayIso);

      const doneToday = d.habits.filter((h) => h.completedToday).length;
      habitsTabBadge.textContent = `${doneToday}/${d.habits.length}`;

      const openCaptures = d.captures.filter((c) => !c.done).length;
      capturesTabBadge.textContent = String(openCaptures);

      refreshBtn.disabled = dashboardState.status === 'loading';
      refreshBtn.textContent = dashboardState.status === 'loading' ? '刷新中…' : '刷新';
    }

    function setActiveTab(nextTab) {
      activeTab = nextTab === 'habits' || nextTab === 'captures' ? nextTab : 'focus';

      const isFocus = activeTab === 'focus';
      const isHabits = activeTab === 'habits';
      const isCaptures = activeTab === 'captures';

      focusTabBtn.classList.toggle('is-active', isFocus);
      focusTabBtn.setAttribute('aria-selected', isFocus ? 'true' : 'false');
      habitsTabBtn.classList.toggle('is-active', isHabits);
      habitsTabBtn.setAttribute('aria-selected', isHabits ? 'true' : 'false');
      capturesTabBtn.classList.toggle('is-active', isCaptures);
      capturesTabBtn.setAttribute('aria-selected', isCaptures ? 'true' : 'false');

      focusPanel.hidden = !isFocus;
      habitsPanel.hidden = !isHabits;
      capturesPanel.hidden = !isCaptures;

      if (isFocus) {
        syncLiveTimerUi();
        syncMixerUi();
        renderFocusStats();
        startWaveLoop();
      } else {
        stopWaveLoop();
        if (isHabits) renderHabitsPanel();
        if (isCaptures) renderCapturesPanel();
      }
    }

    function renderAllTabs() {
      if (!isStillActive()) return;
      syncTopBadges();
      syncLiveTimerUi();
      syncMixerUi();
      renderFocusStats();
      if (activeTab === 'habits') renderHabitsPanel();
      if (activeTab === 'captures') renderCapturesPanel();
    }

    function renderCurrentTab() {
      if (!isStillActive()) return;
      syncTopBadges();
      if (activeTab === 'focus') renderFocusStats();
      else if (activeTab === 'habits') renderHabitsPanel();
      else if (activeTab === 'captures') renderCapturesPanel();
    }

    focusTabBtn.addEventListener('click', () => setActiveTab('focus'));
    habitsTabBtn.addEventListener('click', () => setActiveTab('habits'));
    capturesTabBtn.addEventListener('click', () => setActiveTab('captures'));

    activeView = {
      modal,
      syncLiveTimerUi,
      syncMixerUi,
      renderFocusStats,
      renderAllTabs,
      renderCurrentTab,
    };

    syncTopBadges();
    setActiveTab(activeTab);
    void refreshDashboard();

    return modal;
  }

  return {
    openLifeHubModal,
    getTimerState,
    stopAll,
  };
}
