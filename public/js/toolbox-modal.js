// Q — Personal Toolbox & Ledger Modal (Smart Ledger, World Clock & Unit Converter, Decision Wheel & Password Lab)
// Vanilla browser ESM, zero build step, zero extra dependencies, strictly XSS-safe DOM (no innerHTML).
import { showToast } from './state.js';

const STYLE_ELEMENT_ID = 'toolbox-modal-styles';
const SVG_NS = 'http://www.w3.org/2000/svg';
const TWO_PI = Math.PI * 2;
const WHEEL_POINTER_ANGLE = -Math.PI / 2;

const LEDGER_CATEGORIES = Object.freeze([
  '餐饮',
  '交通',
  '居住',
  '购物',
  '娱乐',
  '学习',
  '医疗',
  '旅行',
  '其他',
  '工资',
  '兼职',
  '理财',
]);

const CATEGORY_ID_TO_LABEL = Object.freeze({
  food: '餐饮',
  transport: '交通',
  housing: '居住',
  shopping: '购物',
  entertainment: '娱乐',
  learning: '学习',
  health: '医疗',
  travel: '旅行',
  other_expense: '其他',
  salary: '工资',
  freelance: '兼职',
  investment: '理财',
  other_income: '其他',
});

const CATEGORY_COLOR_MAP = Object.freeze({
  餐饮: '#f59e42',
  交通: '#5b9cf0',
  居住: '#a78bfa',
  购物: '#f07a72',
  娱乐: '#e879f9',
  学习: '#4bb8a8',
  医疗: '#38bdf8',
  旅行: '#fbbf24',
  其他: '#9b958d',
  其他支出: '#9b958d',
  其他收入: '#84cc16',
  工资: '#5cc493',
  兼职: '#34d399',
  '兼职/副业': '#34d399',
  理财: '#818cf8',
  理财收益: '#818cf8',
});

const FALLBACK_CHART_COLORS = Object.freeze([
  '#5b9cf0',
  '#f59e42',
  '#5cc493',
  '#f07a72',
  '#a78bfa',
  '#4bb8a8',
  '#fbbf24',
  '#38bdf8',
  '#e879f9',
  '#818cf8',
]);

const WORLD_CITIES = Object.freeze([
  { id: 'beijing', name: '北京', region: '中国', timeZone: 'Asia/Shanghai', utcLabel: 'UTC+8' },
  { id: 'tokyo', name: '东京', region: '日本', timeZone: 'Asia/Tokyo', utcLabel: 'UTC+9' },
  { id: 'singapore', name: '新加坡', region: '新加坡', timeZone: 'Asia/Singapore', utcLabel: 'UTC+8' },
  { id: 'london', name: '伦敦', region: '英国', timeZone: 'Europe/London', utcLabel: 'GMT/BST' },
  { id: 'newyork', name: '纽约', region: '美国东岸', timeZone: 'America/New_York', utcLabel: 'EST/EDT' },
  { id: 'sanfrancisco', name: '旧金山', region: '美国西岸', timeZone: 'America/Los_Angeles', utcLabel: 'PST/PDT' },
  { id: 'sydney', name: '悉尼', region: '澳大利亚', timeZone: 'Australia/Sydney', utcLabel: 'AEST/AEDT' },
]);

const UNIT_CATEGORIES = Object.freeze({
  length: {
    label: '长度',
    defaultFrom: 'km',
    defaultTo: 'mi',
    units: {
      m: { label: '米 (m)', factor: 1 },
      km: { label: '千米 (km)', factor: 1000 },
      cm: { label: '厘米 (cm)', factor: 0.01 },
      mm: { label: '毫米 (mm)', factor: 0.001 },
      mi: { label: '英里 (mi)', factor: 1609.344 },
      ft: { label: '英尺 (ft)', factor: 0.3048 },
      in: { label: '英寸 (in)', factor: 0.0254 },
    },
  },
  weight: {
    label: '重量',
    defaultFrom: 'kg',
    defaultTo: 'jin',
    units: {
      kg: { label: '千克 (kg)', factor: 1 },
      g: { label: '克 (g)', factor: 0.001 },
      lb: { label: '磅 (lb)', factor: 0.45359237 },
      oz: { label: '盎司 (oz)', factor: 0.028349523125 },
      jin: { label: '斤 (jin)', factor: 0.5 },
    },
  },
  temp: {
    label: '温度',
    defaultFrom: 'C',
    defaultTo: 'F',
    units: {
      C: { label: '摄氏度 (°C)' },
      F: { label: '华氏度 (°F)' },
      K: { label: '开尔文 (K)' },
    },
  },
  data: {
    label: '存储',
    defaultFrom: 'GB',
    defaultTo: 'MB',
    units: {
      B: { label: '字节 (B)', factor: 1 },
      KB: { label: 'KB', factor: 1024 },
      MB: { label: 'MB', factor: 1024 ** 2 },
      GB: { label: 'GB', factor: 1024 ** 3 },
      TB: { label: 'TB', factor: 1024 ** 4 },
    },
  },
  time: {
    label: '时间',
    defaultFrom: 'h',
    defaultTo: 'min',
    units: {
      s: { label: '秒 (s)', factor: 1 },
      min: { label: '分钟 (min)', factor: 60 },
      h: { label: '小时 (h)', factor: 3600 },
      d: { label: '天 (d)', factor: 86400 },
    },
  },
});

const WHEEL_PRESETS = Object.freeze([
  {
    id: 'lunch',
    label: '午餐吃什么',
    options: ['黄焖鸡米饭', '兰州牛肉面', '麻辣香锅', '轻食沙拉', '寿司日料', '烤肉拌饭', '沙县小吃', '汉堡套餐'],
  },
  {
    id: 'weekend',
    label: '周末去哪玩',
    options: ['城市公园散步', '看一场电影', '咖啡馆看书', '逛博物馆展览', '近郊徒步', '宅家打游戏', '约朋友聚餐', '游泳健身'],
  },
  {
    id: 'tonight',
    label: '今晚看什么',
    options: ['高分科幻片', '悬疑推理剧', '轻松喜剧片', '自然纪录片', '经典老电影', '热播动画番'],
  },
  {
    id: 'lottery',
    label: '随机抽签',
    options: ['上上签 · 大吉', '上签 · 中吉', '中签 · 小吉', '平签 · 稳步推进', '灵感签 · 试试新方案', '再来一次'],
  },
]);

const WHEEL_SLICE_PALETTE = Object.freeze([
  '#5b9cf0',
  '#f59e42',
  '#4bb8a8',
  '#a78bfa',
  '#f07a72',
  '#5cc493',
  '#38bdf8',
  '#fbbf24',
  '#e879f9',
  '#818cf8',
]);

const PASSWORD_CHARSETS = Object.freeze({
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  lower: 'abcdefghijklmnopqrstuvwxyz',
  digits: '0123456789',
  symbols: '!@#$%^&*()-_=+[]{}|;:,.<>?',
});

const STRENGTH_META = Object.freeze({
  weak: { label: '弱', pct: 25, cls: 'is-weak' },
  fair: { label: '一般', pct: 50, cls: 'is-fair' },
  strong: { label: '强', pct: 75, cls: 'is-strong' },
  'very-strong': { label: '极强', pct: 100, cls: 'is-very-strong' },
});

const TOOLBOX_MODAL_CSS = `
.agent-modal-dialog.toolbox-modal-dialog {
  width: min(1020px, 95vw);
  max-width: 95vw;
  max-height: 90dvh;
}

.tb-root {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.tb-tabbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
}

.tb-tabs {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.tb-tab-btn {
  height: 32px;
  padding: 0 13px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.tb-tab-btn:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text);
}

.tb-tab-btn.is-active {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text);
  font-weight: 600;
}

.tb-tab-hint {
  font-size: 11.5px;
  color: var(--text-muted);
}

.tb-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.tb-panel[hidden] {
  display: none;
}

.tb-card {
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-surface);
  padding: 13px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.tb-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.tb-card-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.tb-card-sub {
  font-size: 11.5px;
  color: var(--text-muted);
}

.tb-btn {
  height: 30px;
  padding: 0 11px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  text-decoration: none;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.tb-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text);
}

.tb-btn.is-primary {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text);
  font-weight: 600;
}

.tb-btn.is-primary:hover:not(:disabled) {
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
}

.tb-btn.is-danger {
  color: var(--danger);
  border-color: var(--danger-border);
  background: transparent;
}

.tb-btn.is-danger:hover:not(:disabled) {
  background: var(--danger-soft);
  border-color: var(--danger);
}

.tb-btn.is-sm {
  height: 25px;
  padding: 0 8px;
  font-size: 11.5px;
}

.tb-input,
.tb-select,
.tb-textarea {
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-canvas);
  color: var(--text);
  font-size: 12.5px;
  transition: border-color 0.12s ease, background-color 0.12s ease;
}

.tb-input,
.tb-select {
  height: 32px;
  padding: 0 9px;
}

.tb-textarea {
  width: 100%;
  padding: 8px 10px;
  line-height: 1.5;
  resize: vertical;
}

.tb-input:hover,
.tb-select:hover,
.tb-textarea:hover {
  border-color: var(--border-strong);
}

.tb-input:focus,
.tb-select:focus,
.tb-textarea:focus {
  outline: none;
  border-color: var(--border-focus);
}

/* ── Tab 1: Personal Ledger ─────────────────────────────────────── */

.tb-ledger-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.tb-ledger-month-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.tb-ledger-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.tb-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}

.tb-kpi-card {
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-elevated);
  padding: 11px 12px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.tb-kpi-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.tb-kpi-label {
  font-size: 11.5px;
  color: var(--text-muted);
}

.tb-kpi-value {
  font-family: var(--font-mono);
  font-size: 18px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tb-kpi-value.is-income {
  color: var(--success);
}

.tb-kpi-value.is-expense {
  color: var(--danger);
}

.tb-kpi-value.is-warn {
  color: var(--warning);
}

.tb-kpi-sub {
  font-size: 11px;
  color: var(--text-dim);
  font-variant-numeric: tabular-nums;
}

.tb-budget-track {
  height: 5px;
  border-radius: 999px;
  background: var(--bg-canvas);
  border: 1px solid var(--border-subtle);
  overflow: hidden;
}

.tb-budget-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--success);
  transition: width 0.2s ease, background-color 0.2s ease;
}

.tb-budget-fill.is-warn {
  background: var(--warning);
}

.tb-budget-fill.is-over {
  background: var(--danger);
}

.tb-budget-editor {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 2px;
}

.tb-budget-editor .tb-input {
  flex: 1 1 70px;
  min-width: 0;
  height: 25px;
  padding: 0 7px;
  font-size: 11.5px;
  font-family: var(--font-mono);
}

.tb-quick-add {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.tb-segmented {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow: hidden;
  background: var(--bg-canvas);
  flex-shrink: 0;
}

.tb-seg-btn {
  height: 30px;
  padding: 0 11px;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
  background: transparent;
  cursor: pointer;
}

.tb-seg-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.tb-seg-btn.is-active.is-expense {
  background: var(--danger-soft);
  color: var(--danger);
  font-weight: 600;
}

.tb-seg-btn.is-active.is-income {
  background: var(--success-soft);
  color: var(--success);
  font-weight: 600;
}

.tb-seg-btn.is-active.is-neutral {
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 600;
}

.tb-amount-input {
  width: 112px;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.tb-note-input {
  flex: 1 1 160px;
  min-width: 140px;
}

.tb-charts-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr);
  gap: 12px;
}

.tb-donut-wrap {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
}

.tb-donut-svg {
  width: 168px;
  height: 168px;
  flex-shrink: 0;
  display: block;
}

.tb-legend-list {
  flex: 1 1 140px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 172px;
  overflow-y: auto;
}

.tb-legend-item {
  display: grid;
  grid-template-columns: 10px minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 7px;
  font-size: 12px;
}

.tb-legend-dot {
  width: 9px;
  height: 9px;
  border-radius: 999px;
  flex-shrink: 0;
}

.tb-legend-name {
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tb-legend-amt {
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
}

.tb-legend-pct {
  font-family: var(--font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--text-muted);
  min-width: 38px;
  text-align: right;
}

.tb-bar-svg {
  width: 100%;
  height: 176px;
  display: block;
}

.tb-entry-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 280px;
  overflow-y: auto;
}

.tb-entry-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto auto;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-canvas);
}

.tb-entry-row:hover {
  border-color: var(--border-strong);
  background: var(--bg-elevated);
}

.tb-cat-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  font-size: 11.5px;
  color: var(--text);
  white-space: nowrap;
}

.tb-entry-note {
  min-width: 0;
  font-size: 12.5px;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tb-entry-note.is-empty {
  color: var(--text-dim);
  font-style: italic;
}

.tb-entry-date {
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--text-muted);
  white-space: nowrap;
}

.tb-entry-amount {
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  min-width: 82px;
  text-align: right;
  white-space: nowrap;
}

.tb-entry-amount.is-expense {
  color: var(--danger);
}

.tb-entry-amount.is-income {
  color: var(--success);
}

.tb-error-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 6px;
  border: 1px solid var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 12px;
}

.tb-empty {
  padding: 22px 12px;
  text-align: center;
  font-size: 12.5px;
  color: var(--text-muted);
  border: 1px dashed var(--border);
  border-radius: 6px;
}

/* ── Tab 2: World Clock & Unit Converter ────────────────────────── */

.tb-slider-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 9px 11px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-canvas);
}

.tb-slider-label {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
}

.tb-range {
  flex: 1 1 180px;
  min-width: 120px;
  accent-color: var(--accent);
  cursor: pointer;
}

.tb-offset-pill {
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  white-space: nowrap;
}

.tb-offset-pill.is-shifted {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-text);
  font-weight: 600;
}

.tb-clock-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 10px;
}

.tb-clock-card {
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-elevated);
  padding: 11px 12px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.tb-clock-card.is-day {
  border-left: 3px solid var(--warning);
}

.tb-clock-card.is-night {
  border-left: 3px solid var(--accent);
}

.tb-clock-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.tb-clock-city {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}

.tb-clock-region {
  font-size: 11px;
  color: var(--text-muted);
  margin-left: 5px;
  font-weight: 400;
}

.tb-day-badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text-secondary);
  white-space: nowrap;
}

.tb-day-badge.is-day {
  border-color: var(--warning-border);
  background: var(--warning-soft);
  color: var(--warning);
}

.tb-day-badge.is-night {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-text);
}

.tb-clock-time {
  font-family: var(--font-mono);
  font-size: 22px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.02em;
  color: var(--text);
  line-height: 1.25;
}

.tb-clock-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.tb-unit-cats {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.tb-unit-cat-btn {
  height: 28px;
  padding: 0 11px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.tb-unit-cat-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.tb-unit-cat-btn.is-active {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text);
  font-weight: 600;
}

.tb-converter-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: end;
  gap: 10px;
}

.tb-converter-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 11px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-canvas);
}

.tb-converter-box label {
  font-size: 11px;
  color: var(--text-muted);
}

.tb-converter-inputs {
  display: flex;
  align-items: center;
  gap: 6px;
}

.tb-converter-inputs .tb-input {
  flex: 1 1 110px;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 15px;
  font-weight: 600;
  height: 36px;
}

.tb-converter-inputs .tb-select {
  width: 126px;
  height: 36px;
  flex-shrink: 0;
}

.tb-swap-btn {
  height: 36px;
  width: 38px;
  margin-bottom: 10px;
  border-radius: 6px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elevated);
  color: var(--text);
  font-size: 15px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.tb-swap-btn:hover {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text);
}

.tb-unit-matrix {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 7px;
}

.tb-unit-chip {
  text-align: left;
  padding: 7px 9px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  display: flex;
  flex-direction: column;
  gap: 2px;
  cursor: pointer;
}

.tb-unit-chip:hover {
  border-color: var(--accent-border);
  background: var(--bg-hover);
}

.tb-unit-chip-label {
  font-size: 10.5px;
  color: var(--text-muted);
}

.tb-unit-chip-val {
  font-family: var(--font-mono);
  font-size: 12.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ── Tab 3: Decision Wheel & Password Lab ───────────────────────── */

.tb-fun-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 0.9fr);
  gap: 14px;
  align-items: start;
}

.tb-wheel-layout {
  display: grid;
  grid-template-columns: 306px minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}

.tb-wheel-stage {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}

.tb-wheel-canvas {
  width: 300px;
  height: 300px;
  max-width: 100%;
  display: block;
  border-radius: 999px;
}

.tb-wheel-banner {
  width: 100%;
  min-height: 38px;
  padding: 8px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text-secondary);
  font-size: 13px;
  text-align: center;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}

.tb-wheel-banner.is-winner {
  border-color: var(--success-border);
  background: var(--success-soft);
  color: var(--success);
  font-weight: 600;
}

.tb-preset-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.tb-wheel-controls {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.tb-wheel-history {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.tb-history-chip {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text-muted);
}

.tb-pw-display {
  padding: 12px 13px;
  border-radius: 6px;
  border: 1px solid var(--border-strong);
  background: var(--bg-canvas);
  font-family: var(--font-mono);
  font-size: 15px;
  font-weight: 600;
  line-height: 1.45;
  letter-spacing: 0.03em;
  color: var(--text);
  word-break: break-all;
  user-select: all;
  min-height: 46px;
}

.tb-pw-meter-wrap {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.tb-pw-meter-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.tb-pw-track {
  height: 6px;
  border-radius: 999px;
  background: var(--bg-canvas);
  border: 1px solid var(--border-subtle);
  overflow: hidden;
}

.tb-pw-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.16s ease, background-color 0.16s ease;
}

.tb-pw-fill.is-weak { background: var(--danger); }
.tb-pw-fill.is-fair { background: var(--warning); }
.tb-pw-fill.is-strong { background: var(--accent); }
.tb-pw-fill.is-very-strong { background: var(--success); }

.tb-pw-checks {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px;
}

.tb-check-label {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-canvas);
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}

.tb-check-label:hover {
  border-color: var(--border-strong);
  color: var(--text);
}

.tb-check-label input[type="checkbox"] {
  accent-color: var(--accent);
  width: 14px;
  height: 14px;
  cursor: pointer;
}

.tb-pw-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

:root[data-theme="light"] .tb-kpi-card,
:root[data-theme="light"] .tb-clock-card {
  background: var(--bg-elevated);
}

:root[data-theme="light"] .tb-pw-display {
  background: var(--bg-surface);
}

@media (max-width: 860px) {
  .tb-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .tb-charts-row,
  .tb-fun-grid,
  .tb-wheel-layout {
    grid-template-columns: minmax(0, 1fr);
  }
  .tb-converter-row {
    grid-template-columns: minmax(0, 1fr);
  }
  .tb-swap-btn {
    margin: 0 auto;
  }
}
`;

// ── Shared Pure Utilities ────────────────────────────────────────────

function safeToast(message, type = 'info', durationMs = 2600) {
  try {
    if (typeof showToast === 'function') {
      showToast(message, type, durationMs);
    }
  } catch {
    // Ignore toast failures in headless or minimal DOM test environments.
  }
}

function cleanFloatingNumber(value) {
  if (!Number.isFinite(value)) return NaN;
  if (value === 0) return 0;
  if (Number.isInteger(value)) return value;
  const cleaned = Number(value.toPrecision(14));
  return Object.is(cleaned, -0) ? 0 : cleaned;
}

function resolveUnitKey(unitsMap, rawUnit) {
  const key = String(rawUnit ?? '').trim();
  if (!key) return null;
  if (Object.prototype.hasOwnProperty.call(unitsMap, key)) return key;
  const lower = key.toLowerCase();
  for (const candidate of Object.keys(unitsMap)) {
    if (candidate.toLowerCase() === lower) return candidate;
  }
  return null;
}

/**
 * Pure accurate unit converter supporting length, weight, temp, data, and time.
 *
 * @param {'length'|'weight'|'temp'|'data'|'time'} category
 * @param {number|string} value
 * @param {string} fromUnit
 * @param {string} toUnit
 * @returns {number}
 */
export function convertUnit(category, value, fromUnit, toUnit) {
  const catKey = String(category ?? '').trim().toLowerCase();
  const spec = UNIT_CATEGORIES[catKey];
  if (!spec) {
    throw new Error(`Unsupported unit category: ${category}`);
  }

  const fromKey = resolveUnitKey(spec.units, fromUnit);
  const toKey = resolveUnitKey(spec.units, toUnit);
  if (!fromKey) {
    throw new Error(`Unsupported source unit "${fromUnit}" for category "${catKey}"`);
  }
  if (!toKey) {
    throw new Error(`Unsupported target unit "${toUnit}" for category "${catKey}"`);
  }

  if (value === '' || value === null || value === undefined || typeof value === 'boolean') {
    return NaN;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) return NaN;

  if (fromKey === toKey) {
    return Object.is(num, -0) ? 0 : num;
  }

  if (catKey === 'temp') {
    let celsius = num;
    if (fromKey === 'F') {
      celsius = (num - 32) * (5 / 9);
    } else if (fromKey === 'K') {
      celsius = num - 273.15;
    }

    let output = celsius;
    if (toKey === 'F') {
      output = celsius * (9 / 5) + 32;
    } else if (toKey === 'K') {
      output = celsius + 273.15;
    }
    return cleanFloatingNumber(output);
  }

  const fromFactor = spec.units[fromKey].factor;
  const toFactor = spec.units[toKey].factor;
  const baseValue = num * fromFactor;
  return cleanFloatingNumber(baseValue / toFactor);
}

/**
 * Unbiased cryptographic random integer in `[0, maxExclusive)`.
 * @param {number} maxExclusive
 * @returns {number}
 */
function cryptoRandomInt(maxExclusive) {
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 0) {
    throw new RangeError('maxExclusive must be a positive integer');
  }
  if (maxExclusive === 1) return 0;

  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    throw new Error('crypto.getRandomValues is unavailable in this environment');
  }

  const uint32Range = 0x100000000;
  const limit = uint32Range - (uint32Range % maxExclusive);
  const buf = new Uint32Array(1);
  while (true) {
    cryptoObj.getRandomValues(buf);
    if (buf[0] < limit) {
      return buf[0] % maxExclusive;
    }
  }
}

/**
 * Cryptographically secure password generator with Shannon entropy & strength tier.
 *
 * @param {{ length?: number, upper?: boolean, lower?: boolean, digits?: boolean, symbols?: boolean }} [options]
 * @returns {{ password: string, entropyBits: number, strength: 'weak'|'fair'|'strong'|'very-strong' }}
 */
export function generateSecurePassword({
  length = 16,
  upper = true,
  lower = true,
  digits = true,
  symbols = true,
} = {}) {
  const parsedLen = Math.floor(Number(length));
  const safeLength = Number.isFinite(parsedLen)
    ? Math.max(4, Math.min(128, parsedLen))
    : 16;

  const activePools = [];
  if (upper) activePools.push(PASSWORD_CHARSETS.upper);
  if (lower) activePools.push(PASSWORD_CHARSETS.lower);
  if (digits) activePools.push(PASSWORD_CHARSETS.digits);
  if (symbols) activePools.push(PASSWORD_CHARSETS.symbols);

  if (activePools.length === 0) {
    activePools.push(PASSWORD_CHARSETS.lower);
  }

  const combinedPool = activePools.join('');
  const chars = [];

  // Guarantee at least one character from each enabled class when length allows.
  if (safeLength >= activePools.length) {
    for (const pool of activePools) {
      chars.push(pool[cryptoRandomInt(pool.length)]);
    }
  }

  while (chars.length < safeLength) {
    chars.push(combinedPool[cryptoRandomInt(combinedPool.length)]);
  }

  // Fisher-Yates shuffle using crypto.getRandomValues.
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = cryptoRandomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }

  const password = chars.join('');
  const entropyBits = Math.round(safeLength * Math.log2(combinedPool.length) * 10) / 10;

  let strength = 'weak';
  if (entropyBits >= 80) strength = 'very-strong';
  else if (entropyBits >= 60) strength = 'strong';
  else if (entropyBits >= 40) strength = 'fair';

  return { password, entropyBits, strength };
}

// ── Internal Helpers ─────────────────────────────────────────────────

function ensureToolboxStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(STYLE_ELEMENT_ID)) return;
  const styleEl = document.createElement('style');
  styleEl.id = STYLE_ELEMENT_ID;
  styleEl.textContent = TOOLBOX_MODAL_CSS;
  document.head.appendChild(styleEl);
}

function getLocalTodayIso() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getLocalMonthIso() {
  return getLocalTodayIso().slice(0, 7);
}

function getDaysInMonth(monthIso) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(monthIso || ''));
  if (!m) return 30;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) return 30;
  return new Date(year, month, 0).getDate();
}

function formatCurrency(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return '¥0.00';
  return `¥${Math.abs(num).toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatSignedCurrency(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num === 0) return '¥0.00';
  return `${num > 0 ? '+' : '-'}${formatCurrency(num)}`;
}

function formatUnitDisplay(num) {
  if (!Number.isFinite(num)) return '';
  if (num === 0) return '0';
  const abs = Math.abs(num);
  if (abs >= 1e12 || (abs > 0 && abs < 1e-6)) {
    return num.toExponential(6).replace(/\.?0+e/, 'e');
  }
  return String(Number(num.toPrecision(10)));
}

function formatCategoryDisplay(rawCategory) {
  const trimmed = String(rawCategory ?? '其他').trim() || '其他';
  const lower = trimmed.toLowerCase();
  return CATEGORY_ID_TO_LABEL[lower] || trimmed;
}

function getCategoryColor(category, preferredColor = '') {
  const display = formatCategoryDisplay(category);
  if (CATEGORY_COLOR_MAP[display]) return CATEGORY_COLOR_MAP[display];
  const colorStr = String(preferredColor || '').trim();
  if (colorStr && colorStr.toLowerCase() !== '#94a3b8') return colorStr;
  let hash = 0;
  for (let i = 0; i < display.length; i += 1) {
    hash = (hash * 31 + display.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_CHART_COLORS[hash % FALLBACK_CHART_COLORS.length];
}

function createSvgElement(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) {
      el.setAttribute(k, String(v));
    }
  }
  return el;
}

async function copyTextToClipboard(text) {
  const str = String(text ?? '');
  if (!str) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  try {
    if (typeof document !== 'undefined') {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', 'true');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      ta.remove();
      return Boolean(ok);
    }
  } catch {
    return false;
  }
  return false;
}

async function fallbackRequestJson(url, { method = 'GET', body } = {}) {
  const response = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const contentType = response.headers?.get?.('content-type') || '';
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

function buildQuery(params) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      qs.set(k, String(v));
    }
  }
  const str = qs.toString();
  return str ? `?${str}` : '';
}

function createLedgerApiAdapter(apiClient) {
  const client = apiClient && typeof apiClient === 'object' ? apiClient : {};
  return {
    listLedgerEntries: ({ month } = {}) =>
      typeof client.listLedgerEntries === 'function'
        ? client.listLedgerEntries({ month })
        : fallbackRequestJson(`/api/ledger/entries${buildQuery({ month })}`),
    addLedgerEntry: (payload) =>
      typeof client.addLedgerEntry === 'function'
        ? client.addLedgerEntry(payload)
        : fallbackRequestJson('/api/ledger/entries', { method: 'POST', body: payload }),
    deleteLedgerEntry: (id) =>
      typeof client.deleteLedgerEntry === 'function'
        ? client.deleteLedgerEntry(id)
        : fallbackRequestJson(`/api/ledger/entries/${encodeURIComponent(String(id ?? ''))}`, {
            method: 'DELETE',
          }),
    getLedgerSummary: (month) =>
      typeof client.getLedgerSummary === 'function'
        ? client.getLedgerSummary(month)
        : fallbackRequestJson(`/api/ledger/summary${buildQuery({ month })}`),
    setLedgerBudget: (monthIso, limitAmount) =>
      typeof client.setLedgerBudget === 'function'
        ? client.setLedgerBudget(monthIso, limitAmount)
        : fallbackRequestJson('/api/ledger/budget', {
            method: 'POST',
            body: { monthIso, limitAmount },
          }),
  };
}

function normalizeEntryDate(raw) {
  if (!raw) return '';
  const str = String(raw).trim();
  const isoMatch = /^(\d{4}-\d{2}-\d{2})/.exec(str);
  if (isoMatch) return isoMatch[1];
  const d = new Date(str);
  if (!Number.isNaN(d.getTime())) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  return str.slice(0, 10);
}

function normalizeLedgerEntries(raw) {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.entries)
      ? raw.entries
      : Array.isArray(raw?.items)
        ? raw.items
        : Array.isArray(raw?.data)
          ? raw.data
          : [];

  return list
    .filter((item) => item && typeof item === 'object')
    .map((item, idx) => {
      const typeRaw = String(item.type ?? item.kind ?? 'expense').trim().toLowerCase();
      const type = typeRaw === 'income' ? 'income' : 'expense';
      const amountNum = Number(item.amount ?? item.value ?? 0);
      const amount = Number.isFinite(amountNum) ? Math.abs(amountNum) : 0;
      const category = formatCategoryDisplay(item.category);
      const note = String(item.note ?? item.description ?? item.memo ?? '').trim();
      const date = normalizeEntryDate(
        item.date ?? item.dateIso ?? item.entryDate ?? item.occurredAt ?? item.createdAt
      );
      const id = String(item.id ?? item.entryId ?? `entry-${idx}`);
      return { id, type, amount, category, note, date };
    })
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

function normalizeLedgerSummary(raw, entries, monthIso) {
  const root = raw && typeof raw === 'object' ? raw : {};
  const src = root.summary && typeof root.summary === 'object' ? root.summary : root;

  let calcIncome = 0;
  let calcExpense = 0;
  const calcCatMap = new Map();
  const calcDayMap = new Map();

  for (const e of entries) {
    if (e.type === 'income') {
      calcIncome += e.amount;
    } else {
      calcExpense += e.amount;
      calcCatMap.set(e.category, (calcCatMap.get(e.category) || 0) + e.amount);
      if (e.date && e.date.startsWith(monthIso)) {
        const dayNum = Number(e.date.slice(8, 10));
        if (Number.isInteger(dayNum) && dayNum >= 1 && dayNum <= 31) {
          calcDayMap.set(dayNum, (calcDayMap.get(dayNum) || 0) + e.amount);
        }
      }
    }
  }

  const pickFinite = (candidates, fallback) => {
    for (const c of candidates) {
      if (c === undefined || c === null || c === '') continue;
      const n = Number(c);
      if (Number.isFinite(n)) return n;
    }
    return fallback;
  };

  const totalIncome = pickFinite(
    [src.totalIncome, src.incomeTotal, src.income, root.totalIncome],
    calcIncome
  );
  const totalExpense = pickFinite(
    [src.totalExpense, src.expenseTotal, src.expense, root.totalExpense],
    calcExpense
  );
  const netBalance = pickFinite(
    [src.net, src.balance, src.netBalance, root.net],
    totalIncome - totalExpense
  );

  const budgetObj = src.budget && typeof src.budget === 'object' ? src.budget : null;
  const budgetLimit = pickFinite(
    [
      src.budgetLimit,
      src.limitAmount,
      src.budgetAmount,
      typeof src.budget === 'number' ? src.budget : null,
      budgetObj?.limitAmount,
      budgetObj?.limit,
      budgetObj?.amount,
      root.budgetLimit,
      root.limitAmount,
    ],
    null
  );

  let budgetUsagePct = pickFinite(
    [
      src.budgetUsedPct,
      src.budgetUsagePct,
      src.budgetUsedPercent,
      src.budgetPercent,
      budgetObj?.usagePct,
    ],
    null
  );
  if (budgetLimit === null || budgetLimit <= 0) {
    budgetUsagePct = null;
  } else if (budgetUsagePct === null) {
    budgetUsagePct = (totalExpense / budgetLimit) * 100;
  }

  // Category breakdown (expense)
  let categories = [];
  const rawCats = src.byCategory ?? src.categories ?? src.categoryBreakdown ?? root.byCategory;
  if (Array.isArray(rawCats) && rawCats.length > 0) {
    categories = rawCats
      .filter((c) => c && typeof c === 'object')
      .map((c) => ({
        category: formatCategoryDisplay(c.label ?? c.category ?? c.name ?? '其他'),
        color: typeof c.color === 'string' ? c.color : '',
        amount: Math.abs(Number(c.total ?? c.amount ?? c.expense ?? 0) || 0),
      }))
      .filter((c) => c.amount > 0);
  } else if (rawCats && typeof rawCats === 'object' && !Array.isArray(rawCats)) {
    categories = Object.entries(rawCats)
      .map(([category, val]) => ({
        category: formatCategoryDisplay(category),
        color: typeof val === 'object' && typeof val?.color === 'string' ? val.color : '',
        amount: Math.abs(Number(typeof val === 'object' ? val?.total ?? val?.amount : val) || 0),
      }))
      .filter((c) => c.amount > 0);
  }

  if (categories.length === 0 && calcCatMap.size > 0) {
    categories = Array.from(calcCatMap.entries()).map(([category, amount]) => ({
      category,
      color: '',
      amount,
    }));
  }
  categories.sort((a, b) => b.amount - a.amount);

  // Daily spending breakdown
  const daysInMonth = getDaysInMonth(monthIso);
  const dayTotals = new Array(daysInMonth).fill(0);
  let hasServerDaily = false;
  const rawDaily =
    src.dailySeries ??
    src.byDay ??
    src.daily ??
    src.dailySpending ??
    src.dailyExpense ??
    root.dailySeries ??
    root.byDay;

  if (Array.isArray(rawDaily) && rawDaily.length > 0) {
    for (const item of rawDaily) {
      if (!item || typeof item !== 'object') continue;
      const amt = Math.abs(Number(item.expense ?? item.amount ?? item.total ?? 0) || 0);
      let dayNum = NaN;
      if (typeof item.day === 'string' && /^\d{4}-\d{2}-(\d{2})/.test(item.day)) {
        dayNum = Number(item.day.slice(8, 10));
      } else if (typeof item.date === 'string' && /^\d{4}-\d{2}-(\d{2})/.test(item.date)) {
        dayNum = Number(item.date.slice(8, 10));
      } else {
        dayNum = Number(item.day);
      }
      if (Number.isInteger(dayNum) && dayNum >= 1 && dayNum <= daysInMonth) {
        dayTotals[dayNum - 1] += amt;
        if (amt > 0) hasServerDaily = true;
      }
    }
  } else if (rawDaily && typeof rawDaily === 'object' && !Array.isArray(rawDaily)) {
    for (const [key, val] of Object.entries(rawDaily)) {
      const amt = Math.abs(Number(typeof val === 'object' ? val?.expense ?? val?.amount ?? val?.total : val) || 0);
      const dayNum = /^\d{4}-\d{2}-(\d{2})/.test(key) ? Number(key.slice(8, 10)) : Number(key);
      if (Number.isInteger(dayNum) && dayNum >= 1 && dayNum <= daysInMonth) {
        dayTotals[dayNum - 1] += amt;
        if (amt > 0) hasServerDaily = true;
      }
    }
  }

  if (!hasServerDaily && calcDayMap.size > 0) {
    for (const [dayNum, amt] of calcDayMap.entries()) {
      if (dayNum >= 1 && dayNum <= daysInMonth) {
        dayTotals[dayNum - 1] = amt;
      }
    }
  }

  return {
    totalIncome,
    totalExpense,
    netBalance,
    budgetLimit: budgetLimit !== null && budgetLimit >= 0 ? budgetLimit : null,
    budgetUsagePct,
    categories,
    dayTotals,
    daysInMonth,
  };
}

// ── Pure-SVG Ledger Charts ───────────────────────────────────────────

function buildCategoryDonutSvg(categories, totalExpense) {
  const size = 220;
  const cx = 110;
  const cy = 110;
  const r = 74;
  const strokeWidth = 26;
  const circumference = TWO_PI * r;

  const svg = createSvgElement('svg', {
    class: 'tb-donut-svg',
    viewBox: `0 0 ${size} ${size}`,
    role: 'img',
    'aria-label': '支出分类环形图',
  });

  // Base background ring
  svg.appendChild(
    createSvgElement('circle', {
      cx,
      cy,
      r,
      fill: 'none',
      stroke: 'var(--border)',
      'stroke-width': strokeWidth,
      opacity: '0.55',
    })
  );

  const sum = categories.reduce((acc, item) => acc + item.amount, 0);

  if (sum > 0) {
    let offset = 0;
    const gap = categories.length > 1 ? 2.2 : 0;
    for (const item of categories) {
      const ratio = item.amount / sum;
      const segLen = Math.max(1.5, ratio * circumference - gap);
      const pct = (ratio * 100).toFixed(1);
      const color = getCategoryColor(item.category, item.color);

      const circle = createSvgElement('circle', {
        cx,
        cy,
        r,
        fill: 'none',
        stroke: color,
        'stroke-width': strokeWidth,
        'stroke-dasharray': `${segLen.toFixed(2)} ${(circumference - segLen).toFixed(2)}`,
        'stroke-dashoffset': `${(-offset).toFixed(2)}`,
        transform: `rotate(-90 ${cx} ${cy})`,
      });
      const titleEl = createSvgElement('title');
      titleEl.textContent = `${item.category}：${formatCurrency(item.amount)} (${pct}%)`;
      circle.appendChild(titleEl);
      svg.appendChild(circle);

      offset += ratio * circumference;
    }
  }

  const labelText = createSvgElement('text', {
    x: cx,
    y: cy - 8,
    'text-anchor': 'middle',
    fill: 'var(--text-muted)',
    'font-size': '12',
  });
  labelText.textContent = sum > 0 ? '本月支出' : '暂无支出';
  svg.appendChild(labelText);

  const totalText = createSvgElement('text', {
    x: cx,
    y: cy + 16,
    'text-anchor': 'middle',
    fill: 'var(--text)',
    'font-size': sum >= 100000 ? '15' : '18',
    'font-weight': '700',
    'font-family': 'var(--font-mono)',
  });
  totalText.textContent = formatCurrency(sum > 0 ? totalExpense : 0);
  svg.appendChild(totalText);

  return svg;
}

function buildDailyBarChartSvg(dayTotals, monthIso) {
  const width = 440;
  const height = 186;
  const padLeft = 44;
  const padRight = 12;
  const padTop = 16;
  const padBottom = 26;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const svg = createSvgElement('svg', {
    class: 'tb-bar-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': '每日支出趋势图',
  });

  const count = Math.max(1, dayTotals.length);
  const maxVal = dayTotals.reduce((m, v) => (v > m ? v : m), 0);
  const niceMax = maxVal > 0 ? maxVal * 1.12 : 100;

  // Horizontal grid lines + Y-axis labels
  const gridSteps = [0, 0.5, 1];
  for (const frac of gridSteps) {
    const y = padTop + plotH * (1 - frac);
    svg.appendChild(
      createSvgElement('line', {
        x1: padLeft,
        y1: y.toFixed(1),
        x2: width - padRight,
        y2: y.toFixed(1),
        stroke: 'var(--border)',
        'stroke-width': frac === 0 ? '1.1' : '0.8',
        'stroke-dasharray': frac === 0 ? '' : '3 3',
        opacity: frac === 0 ? '0.9' : '0.6',
      })
    );

    const tickLabel = createSvgElement('text', {
      x: padLeft - 6,
      y: (y + 3.5).toFixed(1),
      'text-anchor': 'end',
      fill: 'var(--text-dim)',
      'font-size': '10',
      'font-family': 'var(--font-mono)',
    });
    const tickVal = niceMax * frac;
    tickLabel.textContent =
      maxVal <= 0
        ? frac === 0
          ? '¥0'
          : ''
        : tickVal >= 1000
          ? `¥${(tickVal / 1000).toFixed(1)}k`
          : `¥${Math.round(tickVal)}`;
    svg.appendChild(tickLabel);
  }

  // Average dashed line when spending exists
  if (maxVal > 0) {
    const activeDays = dayTotals.filter((v) => v > 0);
    const avg = activeDays.reduce((a, b) => a + b, 0) / Math.max(1, activeDays.length);
    const avgY = padTop + plotH * (1 - avg / niceMax);
    const avgLine = createSvgElement('line', {
      x1: padLeft,
      y1: avgY.toFixed(1),
      x2: width - padRight,
      y2: avgY.toFixed(1),
      stroke: 'var(--warning)',
      'stroke-width': '1',
      'stroke-dasharray': '4 3',
      opacity: '0.75',
    });
    const avgTitle = createSvgElement('title');
    avgTitle.textContent = `有消费日均支出：${formatCurrency(avg)}`;
    avgLine.appendChild(avgTitle);
    svg.appendChild(avgLine);
  }

  const slotW = plotW / count;
  const barW = Math.max(4, Math.min(11, slotW * 0.66));

  for (let i = 0; i < count; i += 1) {
    const val = dayTotals[i] || 0;
    const dayNum = i + 1;
    const cx = padLeft + slotW * (i + 0.5);
    const barH = val > 0 ? Math.max(3, (val / niceMax) * plotH) : 0;
    const x = cx - barW / 2;
    const y = padTop + plotH - barH;
    const dateLabel = `${monthIso}-${String(dayNum).padStart(2, '0')}`;

    if (val > 0) {
      const rect = createSvgElement('rect', {
        x: x.toFixed(1),
        y: y.toFixed(1),
        width: barW.toFixed(1),
        height: barH.toFixed(1),
        rx: '2',
        fill: val === maxVal ? 'var(--danger)' : 'var(--accent)',
        opacity: val === maxVal ? '0.92' : '0.82',
      });
      const titleEl = createSvgElement('title');
      titleEl.textContent = `${dateLabel}：${formatCurrency(val)}`;
      rect.appendChild(titleEl);
      svg.appendChild(rect);
    } else {
      const dot = createSvgElement('rect', {
        x: x.toFixed(1),
        y: (padTop + plotH - 1.5).toFixed(1),
        width: barW.toFixed(1),
        height: '1.5',
        rx: '0.75',
        fill: 'var(--border-strong)',
        opacity: '0.45',
      });
      const titleEl = createSvgElement('title');
      titleEl.textContent = `${dateLabel}：¥0.00`;
      dot.appendChild(titleEl);
      svg.appendChild(dot);
    }

    if (dayNum === 1 || dayNum % 5 === 0 || dayNum === count) {
      const xText = createSvgElement('text', {
        x: cx.toFixed(1),
        y: (height - 8).toFixed(1),
        'text-anchor': 'middle',
        fill: 'var(--text-dim)',
        'font-size': '10',
        'font-family': 'var(--font-mono)',
      });
      xText.textContent = `${dayNum}日`;
      svg.appendChild(xText);
    }
  }

  if (maxVal <= 0) {
    const emptyText = createSvgElement('text', {
      x: (padLeft + plotW / 2).toFixed(1),
      y: (padTop + plotH / 2 + 4).toFixed(1),
      'text-anchor': 'middle',
      fill: 'var(--text-muted)',
      'font-size': '12',
    });
    emptyText.textContent = '本月暂无每日支出记录';
    svg.appendChild(emptyText);
  }

  return svg;
}

function buildAskQPrompt(monthIso, summary, entries) {
  const lines = [
    `请帮我深度分析 ${monthIso} 的个人收支与消费结构：`,
    `- 本月总收入：${formatCurrency(summary.totalIncome)}`,
    `- 本月总支出：${formatCurrency(summary.totalExpense)}`,
    `- 净结余：${formatSignedCurrency(summary.netBalance)}`,
  ];

  if (summary.budgetLimit !== null && summary.budgetLimit > 0) {
    const pctText = Number.isFinite(summary.budgetUsagePct)
      ? `${summary.budgetUsagePct.toFixed(1)}%`
      : '0%';
    lines.push(`- 月度预算：${formatCurrency(summary.budgetLimit)}（已使用 ${pctText}）`);
  } else {
    lines.push('- 月度预算：尚未设置');
  }

  if (summary.categories.length > 0) {
    const totalCat = summary.categories.reduce((a, b) => a + b.amount, 0) || 1;
    lines.push('- 支出分类明细：');
    for (const item of summary.categories.slice(0, 10)) {
      const pct = ((item.amount / totalCat) * 100).toFixed(1);
      lines.push(`  • ${item.category}：${formatCurrency(item.amount)}（占比 ${pct}%）`);
    }
  }

  const topExpenses = entries
    .filter((e) => e.type === 'expense')
    .slice()
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 5);
  if (topExpenses.length > 0) {
    lines.push('- 单笔最大支出 Top 5：');
    for (const item of topExpenses) {
      lines.push(
        `  • ${item.date || monthIso} | ${item.category} | ${formatCurrency(item.amount)}${item.note ? ` | ${item.note}` : ''}`
      );
    }
  }

  lines.push(
    '请从消费集中度、预算健康度、可优化项以及下月预算分配建议四个维度给出简洁实用的个人财务建议。'
  );
  return lines.join('\n');
}

// ── World Clock Helpers ──────────────────────────────────────────────

function formatCitySnapshot(city, dateObj, baseDateKey) {
  let timeStr = '--:--:--';
  let dateStr = '';
  let hour24 = 12;
  let dayKey = '';
  let tzShort = city.utcLabel;

  try {
    timeStr = new Intl.DateTimeFormat('zh-CN', {
      timeZone: city.timeZone,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).format(dateObj);

    dateStr = new Intl.DateTimeFormat('zh-CN', {
      timeZone: city.timeZone,
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
    }).format(dateObj);

    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: city.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(dateObj);

    const map = {};
    for (const p of parts) map[p.type] = p.value;
    hour24 = Number(map.hour);
    if (!Number.isFinite(hour24)) hour24 = 12;
    dayKey = `${map.year}-${map.month}-${map.day}`;
  } catch {
    timeStr = dateObj.toTimeString().slice(0, 8);
  }

  try {
    const tzParts = new Intl.DateTimeFormat('en-US', {
      timeZone: city.timeZone,
      timeZoneName: 'shortOffset',
      hour: '2-digit',
    }).formatToParts(dateObj);
    const tzPart = tzParts.find((p) => p.type === 'timeZoneName')?.value;
    if (tzPart) tzShort = tzPart.replace('GMT', 'UTC');
  } catch {
    // Keep fallback utcLabel on runtimes without shortOffset support.
  }

  let dayDiffLabel = '今日';
  if (baseDateKey && dayKey && dayKey !== baseDateKey) {
    dayDiffLabel = dayKey > baseDateKey ? '明日' : '昨日';
  }

  const isDay = hour24 >= 6 && hour24 < 18;
  const isWorkHours = hour24 >= 9 && hour24 < 18;

  return { timeStr, dateStr, tzShort, isDay, isWorkHours, dayDiffLabel, dayKey };
}

function getDateKeyInTimeZone(dateObj, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(dateObj);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    return `${map.year}-${map.month}-${map.day}`;
  } catch {
    return getLocalTodayIso();
  }
}

// ── Canvas Decision Wheel Helpers ────────────────────────────────────

function parseWheelOptions(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 24);
}

function drawDecisionWheel(canvas, options, rotationRad, highlightIndex = -1) {
  const ctx = canvas?.getContext?.('2d');
  if (!ctx) return;

  const w = canvas.width || 300;
  const h = canvas.height || 300;
  const cx = w / 2;
  const cy = h / 2;
  const radius = Math.min(cx, cy) - 14;

  ctx.clearRect(0, 0, w, h);

  const isLight =
    typeof document !== 'undefined' &&
    document.documentElement?.getAttribute('data-theme') === 'light';
  const rimStroke = isLight ? '#d4cfc7' : '#3b3834';
  const hubBg = isLight ? '#fbfaf8' : '#1c1b19';
  const hubText = isLight ? '#1d1b19' : '#ecebe8';
  const pointerFill = isLight ? '#c8433d' : '#f07a72';

  const items = options.length > 0 ? options : ['请在右侧输入选项'];
  const count = items.length;
  const sliceAngle = TWO_PI / count;

  // Outer rim
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius + 3, 0, TWO_PI);
  ctx.strokeStyle = rimStroke;
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.restore();

  // Pie slices
  for (let i = 0; i < count; i += 1) {
    const start = rotationRad + i * sliceAngle;
    const end = start + sliceAngle;
    const color =
      options.length > 0
        ? WHEEL_SLICE_PALETTE[i % WHEEL_SLICE_PALETTE.length]
        : isLight
          ? '#e7e4df'
          : '#2c2a27';

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, radius, start, end);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();

    ctx.strokeStyle = highlightIndex === i ? '#ffffff' : 'rgba(21, 20, 19, 0.32)';
    ctx.lineWidth = highlightIndex === i ? 3 : 1.2;
    ctx.stroke();

    // Slice label along bisector
    const mid = start + sliceAngle / 2;
    ctx.translate(cx, cy);
    ctx.rotate(mid);
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = options.length > 0 ? '#ffffff' : hubText;
    const fontSize = count > 10 ? 11 : count > 6 ? 12 : 13;
    ctx.font = `600 ${fontSize}px "Segoe UI Variable Text", "Microsoft YaHei UI", "PingFang SC", sans-serif`;

    const rawLabel = items[i];
    const maxChars = count > 10 ? 6 : 8;
    const label = rawLabel.length > maxChars ? `${rawLabel.slice(0, maxChars - 1)}…` : rawLabel;

    ctx.shadowColor = 'rgba(0, 0, 0, 0.38)';
    ctx.shadowBlur = 3;
    ctx.fillText(label, radius - 14, 0);
    ctx.restore();
  }

  // Center hub
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, 24, 0, TWO_PI);
  ctx.fillStyle = hubBg;
  ctx.fill();
  ctx.strokeStyle = rimStroke;
  ctx.lineWidth = 2.5;
  ctx.stroke();

  ctx.fillStyle = hubText;
  ctx.font = '700 12px "Segoe UI Variable Text", "Microsoft YaHei UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('GO', cx, cy + 0.5);
  ctx.restore();

  // Top pointer triangle (12 o'clock pointing down into the wheel)
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(cx, cy - radius + 12);
  ctx.lineTo(cx - 10, cy - radius - 10);
  ctx.lineTo(cx + 10, cy - radius - 10);
  ctx.closePath();
  ctx.fillStyle = pointerFill;
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.8;
  ctx.stroke();
  ctx.restore();
}

function easeOutCubic(t) {
  const inv = 1 - Math.max(0, Math.min(1, t));
  return 1 - inv * inv * inv;
}

// ── Main Modal Controller ────────────────────────────────────────────

/**
 * Initialize the Personal Toolbox & Ledger modal controller.
 *
 * @param {{
 *   openAgentModal?: (opts: { id: string, title: string, type: string, onCleanup?: () => void }) => { overlay: HTMLElement, body: HTMLElement, close?: () => void, isOpen?: () => boolean },
 *   apiClient?: {
 *     listLedgerEntries?: (opts?: { month?: string }) => Promise<any>,
 *     addLedgerEntry?: (payload: any) => Promise<any>,
 *     deleteLedgerEntry?: (id: string) => Promise<any>,
 *     getLedgerSummary?: (month?: string) => Promise<any>,
 *     setLedgerBudget?: (monthIso: string, limitAmount: number) => Promise<any>,
 *   },
 *   onAskQ?: (prompt: string) => void,
 * }} [options]
 * @returns {{ openToolboxModal: (opts?: { tab?: 'ledger'|'clock'|'fun' }) => any }}
 */
export function initToolboxModal({ openAgentModal, apiClient, onAskQ } = {}) {
  const ledgerApi = createLedgerApiAdapter(apiClient);

  /**
   * Open the Personal Toolbox & Ledger modal.
   * @param {{ tab?: 'ledger'|'clock'|'fun' }} [opts]
   */
  function openToolboxModal({ tab = 'ledger' } = {}) {
    if (typeof openAgentModal !== 'function') {
      return null;
    }

    ensureToolboxStyles();

    let disposed = false;
    let activeTab = tab === 'clock' || tab === 'fun' ? tab : 'ledger';
    let clockIntervalId = null;
    let wheelRafId = null;

    const cleanup = () => {
      disposed = true;
      if (clockIntervalId !== null) {
        clearInterval(clockIntervalId);
        clockIntervalId = null;
      }
      if (wheelRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(wheelRafId);
        wheelRafId = null;
      }
    };

    const modal = openAgentModal({
      id: 'toolbox-modal-overlay',
      title: '生活效率百宝箱 · 记账 / 时钟换算 / 决策转盘',
      type: 'toolbox',
      onCleanup: cleanup,
    });

    if (!modal || !modal.body) {
      cleanup();
      return null;
    }

    const dialogEl =
      modal.overlay?.querySelector?.('.agent-modal-dialog') ||
      modal.overlay?.querySelector?.('.modal-dialog');
    if (dialogEl) {
      dialogEl.classList.add('toolbox-modal-dialog');
    }

    const isStillOpen = () =>
      !disposed && (typeof modal.isOpen !== 'function' || modal.isOpen());

    const root = document.createElement('div');
    root.className = 'tb-root';

    // ── Top Navigation Tabs ─────────────────────────────────────────
    const tabbar = document.createElement('div');
    tabbar.className = 'tb-tabbar';

    const tabList = document.createElement('div');
    tabList.className = 'tb-tabs';
    tabList.setAttribute('role', 'tablist');
    tabList.setAttribute('aria-label', '百宝箱功能切换');

    const TAB_DEFS = [
      { id: 'ledger', label: '📒 智能记账本', hint: '本地 SQLite 账本 · 分类与趋势可视化' },
      { id: 'clock', label: '🌍 世界时钟 & 换算', hint: '跨时区排会偏移 · 双向单位换算' },
      { id: 'fun', label: '🎡 决策转盘 & 密码实验室', hint: 'Canvas 幸运转盘 · CSPRNG 安全密码' },
    ];

    const tabButtons = new Map();
    const tabHintEl = document.createElement('span');
    tabHintEl.className = 'tb-tab-hint';

    for (const def of TAB_DEFS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tb-tab-btn';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('data-tb-tab', def.id);
      btn.textContent = def.label;
      btn.addEventListener('click', () => setActiveTab(def.id));
      tabButtons.set(def.id, btn);
      tabList.appendChild(btn);
    }

    tabList.addEventListener('keydown', (e) => {
      const ids = TAB_DEFS.map((t) => t.id);
      const idx = ids.indexOf(activeTab);
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        const next = ids[(idx + 1) % ids.length];
        setActiveTab(next);
        tabButtons.get(next)?.focus();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const prev = ids[(idx - 1 + ids.length) % ids.length];
        setActiveTab(prev);
        tabButtons.get(prev)?.focus();
      }
    });

    tabbar.append(tabList, tabHintEl);

    // =================================================================
    // TAB 1: 智能记账本 (Personal Ledger)
    // =================================================================
    const ledgerPanel = document.createElement('div');
    ledgerPanel.className = 'tb-panel';
    ledgerPanel.setAttribute('role', 'tabpanel');
    ledgerPanel.setAttribute('data-tb-panel', 'ledger');

    let selectedMonth = getLocalMonthIso();
    let ledgerEntries = [];
    let ledgerSummary = normalizeLedgerSummary(null, [], selectedMonth);
    let ledgerLoading = false;
    let ledgerError = '';
    let ledgerLoadSeq = 0;
    let entryTypeFilter = 'all'; // 'all' | 'expense' | 'income'
    let quickAddType = 'expense'; // 'expense' | 'income'
    let budgetEditing = false;
    let submittingEntry = false;
    const deletingIds = new Set();

    // Top bar: Month picker + actions
    const ledgerTopbar = document.createElement('div');
    ledgerTopbar.className = 'tb-ledger-topbar';

    const monthGroup = document.createElement('div');
    monthGroup.className = 'tb-ledger-month-group';

    const monthLabel = document.createElement('label');
    monthLabel.className = 'tb-card-sub';
    monthLabel.textContent = '账单月份';

    const monthInput = document.createElement('input');
    monthInput.type = 'month';
    monthInput.className = 'tb-input';
    monthInput.value = selectedMonth;
    monthInput.setAttribute('aria-label', '选择账单月份');
    monthLabel.appendChild(document.createTextNode(' '));

    const refreshLedgerBtn = document.createElement('button');
    refreshLedgerBtn.type = 'button';
    refreshLedgerBtn.className = 'tb-btn';
    refreshLedgerBtn.textContent = '刷新';

    monthGroup.append(monthLabel, monthInput, refreshLedgerBtn);

    const ledgerActions = document.createElement('div');
    ledgerActions.className = 'tb-ledger-actions';

    const exportCsvLink = document.createElement('a');
    exportCsvLink.className = 'tb-btn';
    exportCsvLink.textContent = '导出 CSV';
    exportCsvLink.setAttribute('rel', 'noopener');

    const askQBtn = document.createElement('button');
    askQBtn.type = 'button';
    askQBtn.className = 'tb-btn is-primary';
    askQBtn.textContent = '✨ 让 Q 分析本月消费结构';

    ledgerActions.append(exportCsvLink, askQBtn);
    ledgerTopbar.append(monthGroup, ledgerActions);

    const ledgerErrorSlot = document.createElement('div');
    ledgerErrorSlot.hidden = true;

    const kpiGrid = document.createElement('div');
    kpiGrid.className = 'tb-kpi-grid';

    // Quick Add Bar
    const quickAddCard = document.createElement('form');
    quickAddCard.className = 'tb-card';

    const quickAddHead = document.createElement('div');
    quickAddHead.className = 'tb-card-head';
    const quickAddTitle = document.createElement('h3');
    quickAddTitle.className = 'tb-card-title';
    quickAddTitle.textContent = '快速记一笔';
    const quickAddSub = document.createElement('span');
    quickAddSub.className = 'tb-card-sub';
    quickAddSub.textContent = '按 Enter 快速入账';
    quickAddHead.append(quickAddTitle, quickAddSub);

    const quickAddBar = document.createElement('div');
    quickAddBar.className = 'tb-quick-add';

    const typeSeg = document.createElement('div');
    typeSeg.className = 'tb-segmented';
    typeSeg.setAttribute('role', 'group');
    typeSeg.setAttribute('aria-label', '收支类型');

    const expenseToggleBtn = document.createElement('button');
    expenseToggleBtn.type = 'button';
    expenseToggleBtn.className = 'tb-seg-btn is-expense is-active';
    expenseToggleBtn.textContent = '支出';
    expenseToggleBtn.setAttribute('aria-pressed', 'true');

    const incomeToggleBtn = document.createElement('button');
    incomeToggleBtn.type = 'button';
    incomeToggleBtn.className = 'tb-seg-btn is-income';
    incomeToggleBtn.textContent = '收入';
    incomeToggleBtn.setAttribute('aria-pressed', 'false');

    typeSeg.append(expenseToggleBtn, incomeToggleBtn);

    const amountInput = document.createElement('input');
    amountInput.type = 'number';
    amountInput.className = 'tb-input tb-amount-input';
    amountInput.placeholder = '金额 (¥)';
    amountInput.min = '0.01';
    amountInput.step = '0.01';
    amountInput.required = true;
    amountInput.setAttribute('aria-label', '金额');

    const categorySelect = document.createElement('select');
    categorySelect.className = 'tb-select';
    categorySelect.setAttribute('aria-label', '消费分类');
    for (const cat of LEDGER_CATEGORIES) {
      const opt = document.createElement('option');
      opt.value = cat;
      opt.textContent = cat;
      categorySelect.appendChild(opt);
    }

    const noteInput = document.createElement('input');
    noteInput.type = 'text';
    noteInput.className = 'tb-input tb-note-input';
    noteInput.placeholder = '备注（如：咖啡、地铁、工资…）';
    noteInput.maxLength = 120;
    noteInput.setAttribute('aria-label', '备注');

    const dateInput = document.createElement('input');
    dateInput.type = 'date';
    dateInput.className = 'tb-input';
    dateInput.value = getLocalTodayIso();
    dateInput.setAttribute('aria-label', '记账日期');

    const addEntryBtn = document.createElement('button');
    addEntryBtn.type = 'submit';
    addEntryBtn.className = 'tb-btn is-primary';
    addEntryBtn.textContent = '记一笔';

    quickAddBar.append(typeSeg, amountInput, categorySelect, noteInput, dateInput, addEntryBtn);
    quickAddCard.append(quickAddHead, quickAddBar);

    // Visual Charts Row
    const chartsRow = document.createElement('div');
    chartsRow.className = 'tb-charts-row';

    const donutCard = document.createElement('div');
    donutCard.className = 'tb-card';
    const donutHead = document.createElement('div');
    donutHead.className = 'tb-card-head';
    const donutTitle = document.createElement('h3');
    donutTitle.className = 'tb-card-title';
    donutTitle.textContent = '支出分类占比';
    const donutMeta = document.createElement('span');
    donutMeta.className = 'tb-card-sub';
    donutHead.append(donutTitle, donutMeta);
    const donutWrap = document.createElement('div');
    donutWrap.className = 'tb-donut-wrap';
    donutCard.append(donutHead, donutWrap);

    const barCard = document.createElement('div');
    barCard.className = 'tb-card';
    const barHead = document.createElement('div');
    barHead.className = 'tb-card-head';
    const barTitle = document.createElement('h3');
    barTitle.className = 'tb-card-title';
    barTitle.textContent = '每日支出趋势';
    const barMeta = document.createElement('span');
    barMeta.className = 'tb-card-sub';
    barHead.append(barTitle, barMeta);
    const barHost = document.createElement('div');
    barCard.append(barHead, barHost);

    chartsRow.append(donutCard, barCard);

    // Transaction List Card
    const listCard = document.createElement('div');
    listCard.className = 'tb-card';

    const listHead = document.createElement('div');
    listHead.className = 'tb-card-head';
    const listTitle = document.createElement('h3');
    listTitle.className = 'tb-card-title';
    listTitle.textContent = '本月账单明细';

    const listFilterSeg = document.createElement('div');
    listFilterSeg.className = 'tb-segmented';
    const filterButtons = {};
    for (const [val, label] of [
      ['all', '全部'],
      ['expense', '支出'],
      ['income', '收入'],
    ]) {
      const fBtn = document.createElement('button');
      fBtn.type = 'button';
      fBtn.className = `tb-seg-btn is-neutral${val === entryTypeFilter ? ' is-active' : ''}`;
      fBtn.textContent = label;
      fBtn.addEventListener('click', () => {
        entryTypeFilter = val;
        for (const [k, el] of Object.entries(filterButtons)) {
          el.classList.toggle('is-active', k === entryTypeFilter);
        }
        renderLedgerList();
      });
      filterButtons[val] = fBtn;
      listFilterSeg.appendChild(fBtn);
    }

    listHead.append(listTitle, listFilterSeg);

    const entryListEl = document.createElement('div');
    entryListEl.className = 'tb-entry-list';
    listCard.append(listHead, entryListEl);

    ledgerPanel.append(ledgerTopbar, ledgerErrorSlot, kpiGrid, quickAddCard, chartsRow, listCard);

    function syncCsvExportHref() {
      exportCsvLink.href = `/api/ledger/export.csv?month=${encodeURIComponent(selectedMonth)}`;
      exportCsvLink.download = `ledger-${selectedMonth}.csv`;
    }

    function syncQuickAddType(nextType) {
      quickAddType = nextType === 'income' ? 'income' : 'expense';
      const isExpense = quickAddType === 'expense';
      expenseToggleBtn.classList.toggle('is-active', isExpense);
      expenseToggleBtn.setAttribute('aria-pressed', isExpense ? 'true' : 'false');
      incomeToggleBtn.classList.toggle('is-active', !isExpense);
      incomeToggleBtn.setAttribute('aria-pressed', !isExpense ? 'true' : 'false');
      if (!isExpense && !['工资', '兼职', '理财', '其他'].includes(categorySelect.value)) {
        categorySelect.value = '工资';
      } else if (isExpense && ['工资', '兼职', '理财'].includes(categorySelect.value)) {
        categorySelect.value = '餐饮';
      }
    }

    expenseToggleBtn.addEventListener('click', () => syncQuickAddType('expense'));
    incomeToggleBtn.addEventListener('click', () => syncQuickAddType('income'));

    function renderLedgerError() {
      ledgerErrorSlot.replaceChildren();
      if (!ledgerError) {
        ledgerErrorSlot.hidden = true;
        return;
      }
      ledgerErrorSlot.hidden = false;
      const banner = document.createElement('div');
      banner.className = 'tb-error-banner';
      banner.setAttribute('role', 'alert');

      const msg = document.createElement('span');
      msg.textContent = ledgerError;

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'tb-btn is-sm';
      retryBtn.textContent = '重试';
      retryBtn.addEventListener('click', () => void loadLedgerMonth());

      banner.append(msg, retryBtn);
      ledgerErrorSlot.appendChild(banner);
    }

    function renderLedgerKpis() {
      kpiGrid.replaceChildren();

      // 1. 本月收入
      const incCard = document.createElement('div');
      incCard.className = 'tb-kpi-card';
      const incLabel = document.createElement('div');
      incLabel.className = 'tb-kpi-label';
      incLabel.textContent = '本月收入';
      const incVal = document.createElement('div');
      incVal.className = 'tb-kpi-value is-income';
      incVal.textContent = formatCurrency(ledgerSummary.totalIncome);
      const incSub = document.createElement('div');
      incSub.className = 'tb-kpi-sub';
      const incCount = ledgerEntries.filter((e) => e.type === 'income').length;
      incSub.textContent = `${incCount} 笔入账`;
      incCard.append(incLabel, incVal, incSub);

      // 2. 本月支出
      const expCard = document.createElement('div');
      expCard.className = 'tb-kpi-card';
      const expLabel = document.createElement('div');
      expLabel.className = 'tb-kpi-label';
      expLabel.textContent = '本月支出';
      const expVal = document.createElement('div');
      expVal.className = 'tb-kpi-value is-expense';
      expVal.textContent = formatCurrency(ledgerSummary.totalExpense);
      const expSub = document.createElement('div');
      expSub.className = 'tb-kpi-sub';
      const expCount = ledgerEntries.filter((e) => e.type === 'expense').length;
      expSub.textContent = `${expCount} 笔消费`;
      expCard.append(expLabel, expVal, expSub);

      // 3. 净结余
      const netCard = document.createElement('div');
      netCard.className = 'tb-kpi-card';
      const netLabel = document.createElement('div');
      netLabel.className = 'tb-kpi-label';
      netLabel.textContent = '净结余';
      const netVal = document.createElement('div');
      netVal.className = `tb-kpi-value${ledgerSummary.netBalance >= 0 ? ' is-income' : ' is-expense'}`;
      netVal.textContent = formatSignedCurrency(ledgerSummary.netBalance);
      const netSub = document.createElement('div');
      netSub.className = 'tb-kpi-sub';
      netSub.textContent = ledgerSummary.netBalance >= 0 ? '收支健康' : '本月超支';
      netCard.append(netLabel, netVal, netSub);

      // 4. 预算使用率 + inline 设置预算
      const budCard = document.createElement('div');
      budCard.className = 'tb-kpi-card';

      const budHead = document.createElement('div');
      budHead.className = 'tb-kpi-head';
      const budLabel = document.createElement('span');
      budLabel.className = 'tb-kpi-label';
      budLabel.textContent = '预算使用率';

      const editBudgetBtn = document.createElement('button');
      editBudgetBtn.type = 'button';
      editBudgetBtn.className = 'tb-btn is-sm';
      editBudgetBtn.textContent = budgetEditing ? '收起' : '设置预算';
      editBudgetBtn.addEventListener('click', () => {
        budgetEditing = !budgetEditing;
        renderLedgerKpis();
      });
      budHead.append(budLabel, editBudgetBtn);

      const hasBudget = ledgerSummary.budgetLimit !== null && ledgerSummary.budgetLimit > 0;
      const rawPct = hasBudget
        ? Number.isFinite(ledgerSummary.budgetUsagePct)
          ? ledgerSummary.budgetUsagePct
          : (ledgerSummary.totalExpense / ledgerSummary.budgetLimit) * 100
        : null;

      const budVal = document.createElement('div');
      budVal.className = 'tb-kpi-value';
      if (rawPct !== null) {
        if (rawPct > 100) budVal.classList.add('is-expense');
        else if (rawPct >= 75) budVal.classList.add('is-warn');
        else budVal.classList.add('is-income');
        budVal.textContent = `${rawPct.toFixed(1)}%`;
      } else {
        budVal.textContent = '未设置';
      }

      const budSub = document.createElement('div');
      budSub.className = 'tb-kpi-sub';
      budSub.textContent = hasBudget
        ? `预算上限 ${formatCurrency(ledgerSummary.budgetLimit)}`
        : '点击右上角设置本月预算';

      budCard.append(budHead, budVal);

      if (hasBudget && !budgetEditing) {
        const track = document.createElement('div');
        track.className = 'tb-budget-track';
        const fill = document.createElement('div');
        fill.className = `tb-budget-fill${rawPct > 100 ? ' is-over' : rawPct >= 75 ? ' is-warn' : ''}`;
        fill.style.width = `${Math.max(0, Math.min(100, rawPct)).toFixed(1)}%`;
        track.appendChild(fill);
        budCard.appendChild(track);
      }

      budCard.appendChild(budSub);

      if (budgetEditing) {
        const editorForm = document.createElement('form');
        editorForm.className = 'tb-budget-editor';

        const budgetInput = document.createElement('input');
        budgetInput.type = 'number';
        budgetInput.className = 'tb-input';
        budgetInput.min = '0';
        budgetInput.step = '0.01';
        budgetInput.placeholder = '输入月预算 ¥';
        budgetInput.setAttribute('aria-label', '月度预算金额');
        if (hasBudget) {
          budgetInput.value = String(ledgerSummary.budgetLimit);
        }

        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.className = 'tb-btn is-sm is-primary';
        saveBtn.textContent = '保存';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'tb-btn is-sm';
        cancelBtn.textContent = '取消';
        cancelBtn.addEventListener('click', () => {
          budgetEditing = false;
          renderLedgerKpis();
        });

        editorForm.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const val = Number(budgetInput.value);
          if (!Number.isFinite(val) || val < 0) {
            safeToast('请输入有效的非负预算金额', 'warning');
            return;
          }
          saveBtn.disabled = true;
          try {
            await ledgerApi.setLedgerBudget(selectedMonth, Math.round(val * 100) / 100);
            if (!isStillOpen()) return;
            budgetEditing = false;
            safeToast(`已更新 ${selectedMonth} 预算为 ${formatCurrency(val)}`, 'success');
            await loadLedgerMonth();
          } catch (err) {
            if (!isStillOpen()) return;
            saveBtn.disabled = false;
            safeToast(`设置预算失败：${err?.message || '未知错误'}`, 'error');
          }
        });

        budgetInput.addEventListener('keydown', (ev) => {
          if (ev.key === 'Escape') {
            ev.stopPropagation();
            budgetEditing = false;
            renderLedgerKpis();
          }
        });

        editorForm.append(budgetInput, saveBtn, cancelBtn);
        budCard.appendChild(editorForm);
        queueMicrotask(() => {
          if (budgetInput.isConnected) {
            try {
              budgetInput.focus();
              budgetInput.select();
            } catch {}
          }
        });
      }

      kpiGrid.append(incCard, expCard, netCard, budCard);
    }

    function renderLedgerCharts() {
      // Donut chart + legend
      donutWrap.replaceChildren();
      const cats = ledgerSummary.categories;
      const totalCat = cats.reduce((a, b) => a + b.amount, 0);
      donutMeta.textContent = cats.length > 0 ? `${cats.length} 个分类` : '暂无数据';

      donutWrap.appendChild(buildCategoryDonutSvg(cats, ledgerSummary.totalExpense));

      const legend = document.createElement('div');
      legend.className = 'tb-legend-list';
      if (cats.length === 0) {
        const emptyLeg = document.createElement('div');
        emptyLeg.className = 'tb-card-sub';
        emptyLeg.textContent = '添加支出记录后自动生成分类占比图';
        legend.appendChild(emptyLeg);
      } else {
        for (const item of cats) {
          const row = document.createElement('div');
          row.className = 'tb-legend-item';

          const dot = document.createElement('span');
          dot.className = 'tb-legend-dot';
          dot.style.background = getCategoryColor(item.category, item.color);

          const name = document.createElement('span');
          name.className = 'tb-legend-name';
          name.textContent = item.category;

          const amt = document.createElement('span');
          amt.className = 'tb-legend-amt';
          amt.textContent = formatCurrency(item.amount);

          const pct = document.createElement('span');
          pct.className = 'tb-legend-pct';
          pct.textContent = `${totalCat > 0 ? ((item.amount / totalCat) * 100).toFixed(1) : '0.0'}%`;

          row.append(dot, name, amt, pct);
          legend.appendChild(row);
        }
      }
      donutWrap.appendChild(legend);

      // Daily bar chart
      barHost.replaceChildren();
      const peak = ledgerSummary.dayTotals.reduce((m, v) => (v > m ? v : m), 0);
      barMeta.textContent =
        peak > 0
          ? `共 ${ledgerSummary.daysInMonth} 天 · 单日峰值 ${formatCurrency(peak)}`
          : `共 ${ledgerSummary.daysInMonth} 天`;
      barHost.appendChild(buildDailyBarChartSvg(ledgerSummary.dayTotals, selectedMonth));
    }

    function renderLedgerList() {
      entryListEl.replaceChildren();
      const filtered = ledgerEntries.filter((e) =>
        entryTypeFilter === 'all' ? true : e.type === entryTypeFilter
      );
      listTitle.textContent = `本月账单明细 (${filtered.length})`;

      if (ledgerLoading && ledgerEntries.length === 0) {
        const loadingBox = document.createElement('div');
        loadingBox.className = 'tb-empty';
        loadingBox.textContent = '正在加载账单数据…';
        entryListEl.appendChild(loadingBox);
        return;
      }

      if (filtered.length === 0) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'tb-empty';
        emptyBox.textContent =
          ledgerEntries.length === 0
            ? `${selectedMonth} 暂无账单记录，在上方快速记一笔吧。`
            : '当前筛选条件下没有记录。';
        entryListEl.appendChild(emptyBox);
        return;
      }

      for (const entry of filtered) {
        const row = document.createElement('div');
        row.className = 'tb-entry-row';

        const catBadge = document.createElement('span');
        catBadge.className = 'tb-cat-badge';
        const dot = document.createElement('span');
        dot.className = 'tb-legend-dot';
        dot.style.background = getCategoryColor(entry.category);
        const catText = document.createElement('span');
        catText.textContent = entry.category;
        catBadge.append(dot, catText);

        const noteEl = document.createElement('span');
        noteEl.className = `tb-entry-note${entry.note ? '' : ' is-empty'}`;
        noteEl.textContent = entry.note || '(无备注)';
        noteEl.title = entry.note || '';

        const dateEl = document.createElement('span');
        dateEl.className = 'tb-entry-date';
        dateEl.textContent = entry.date || selectedMonth;

        const amtEl = document.createElement('span');
        amtEl.className = `tb-entry-amount ${entry.type === 'income' ? 'is-income' : 'is-expense'}`;
        amtEl.textContent = `${entry.type === 'income' ? '+' : '-'}${formatCurrency(entry.amount)}`;

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'tb-btn is-sm is-danger';
        const isDeleting = deletingIds.has(entry.id);
        delBtn.disabled = isDeleting;
        delBtn.textContent = isDeleting ? '删除中…' : '删除';
        delBtn.setAttribute('aria-label', `删除 ${entry.category} ${formatCurrency(entry.amount)}`);
        delBtn.addEventListener('click', () => void handleDeleteEntry(entry.id));

        row.append(catBadge, noteEl, dateEl, amtEl, delBtn);
        entryListEl.appendChild(row);
      }
    }

    function renderLedgerAll() {
      syncCsvExportHref();
      renderLedgerError();
      renderLedgerKpis();
      renderLedgerCharts();
      renderLedgerList();
      refreshLedgerBtn.disabled = ledgerLoading;
      refreshLedgerBtn.textContent = ledgerLoading ? '刷新中…' : '刷新';
    }

    async function loadLedgerMonth() {
      const mySeq = ++ledgerLoadSeq;
      const month = selectedMonth;
      ledgerLoading = true;
      ledgerError = '';
      renderLedgerAll();

      try {
        const [entriesRes, summaryRes] = await Promise.all([
          ledgerApi.listLedgerEntries({ month }),
          ledgerApi.getLedgerSummary(month).catch(() => null),
        ]);
        if (!isStillOpen() || mySeq !== ledgerLoadSeq) return;
        ledgerEntries = normalizeLedgerEntries(entriesRes);
        ledgerSummary = normalizeLedgerSummary(summaryRes, ledgerEntries, month);
        ledgerError = '';
      } catch (err) {
        if (!isStillOpen() || mySeq !== ledgerLoadSeq) return;
        ledgerError = `加载账单失败：${err?.message || '请确认记账接口已就绪'}`;
      } finally {
        if (isStillOpen() && mySeq === ledgerLoadSeq) {
          ledgerLoading = false;
          renderLedgerAll();
        }
      }
    }

    async function handleDeleteEntry(id) {
      if (deletingIds.has(id)) return;
      deletingIds.add(id);
      renderLedgerList();
      try {
        await ledgerApi.deleteLedgerEntry(id);
        if (!isStillOpen()) return;
        deletingIds.delete(id);
        safeToast('已删除该笔记录', 'success', 1800);
        await loadLedgerMonth();
      } catch (err) {
        deletingIds.delete(id);
        if (!isStillOpen()) return;
        renderLedgerList();
        safeToast(`删除失败：${err?.message || '未知错误'}`, 'error');
      }
    }

    quickAddCard.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (submittingEntry) return;
      const amount = Number(amountInput.value);
      if (!Number.isFinite(amount) || amount <= 0) {
        safeToast('请输入大于 0 的金额', 'warning');
        amountInput.focus();
        return;
      }

      const entryDate = dateInput.value || `${selectedMonth}-01`;
      const payload = {
        type: quickAddType,
        amount: Math.round(amount * 100) / 100,
        category: categorySelect.value || '其他',
        note: noteInput.value.trim(),
        dateIso: entryDate,
      };

      submittingEntry = true;
      addEntryBtn.disabled = true;
      addEntryBtn.textContent = '记录中…';

      try {
        await ledgerApi.addLedgerEntry(payload);
        if (!isStillOpen()) return;
        amountInput.value = '';
        noteInput.value = '';
        const entryMonth = entryDate.slice(0, 7);
        if (/^\d{4}-\d{2}$/.test(entryMonth) && entryMonth !== selectedMonth) {
          selectedMonth = entryMonth;
          monthInput.value = selectedMonth;
        }
        safeToast(
          `已记一笔${payload.type === 'income' ? '收入' : '支出'}：${payload.category} ${formatCurrency(payload.amount)}`,
          'success',
          2000
        );
        await loadLedgerMonth();
        amountInput.focus();
      } catch (err) {
        if (!isStillOpen()) return;
        safeToast(`记账失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        if (isStillOpen()) {
          submittingEntry = false;
          addEntryBtn.disabled = false;
          addEntryBtn.textContent = '记一笔';
        }
      }
    });

    monthInput.addEventListener('change', () => {
      const next = monthInput.value;
      if (!/^\d{4}-\d{2}$/.test(next)) return;
      selectedMonth = next;
      const today = getLocalTodayIso();
      dateInput.value = today.startsWith(selectedMonth) ? today : `${selectedMonth}-01`;
      budgetEditing = false;
      void loadLedgerMonth();
    });

    refreshLedgerBtn.addEventListener('click', () => void loadLedgerMonth());

    askQBtn.addEventListener('click', () => {
      const prompt = buildAskQPrompt(selectedMonth, ledgerSummary, ledgerEntries);
      if (typeof onAskQ === 'function') {
        modal.close?.();
        onAskQ(prompt);
      } else {
        safeToast('当前未绑定 Q 对话回调', 'warning');
      }
    });

    // =================================================================
    // TAB 2: 世界时钟 & 万能换算 (World Clock & Unit Converter)
    // =================================================================
    const clockPanel = document.createElement('div');
    clockPanel.className = 'tb-panel';
    clockPanel.setAttribute('role', 'tabpanel');
    clockPanel.setAttribute('data-tb-panel', 'clock');

    let offsetHours = 0;

    // World Clock Card
    const clockCard = document.createElement('div');
    clockCard.className = 'tb-card';

    const clockHead = document.createElement('div');
    clockHead.className = 'tb-card-head';
    const clockTitle = document.createElement('h3');
    clockTitle.className = 'tb-card-title';
    clockTitle.textContent = '全球主要城市时钟';
    const clockSub = document.createElement('span');
    clockSub.className = 'tb-card-sub';
    clockSub.textContent = '拖动下方滑块快速换算跨时区会议时间';
    clockHead.append(clockTitle, clockSub);

    const sliderBar = document.createElement('div');
    sliderBar.className = 'tb-slider-bar';

    const sliderLabel = document.createElement('label');
    sliderLabel.className = 'tb-slider-label';
    sliderLabel.textContent = '会议时间偏移 (-12h ~ +12h)';

    const offsetSlider = document.createElement('input');
    offsetSlider.type = 'range';
    offsetSlider.className = 'tb-range';
    offsetSlider.min = '-12';
    offsetSlider.max = '12';
    offsetSlider.step = '1';
    offsetSlider.value = '0';
    offsetSlider.setAttribute('aria-label', '跨时区会议时间偏移小时数');

    const offsetPill = document.createElement('span');
    offsetPill.className = 'tb-offset-pill';
    offsetPill.textContent = '当前实时 (0h)';

    const resetClockBtn = document.createElement('button');
    resetClockBtn.type = 'button';
    resetClockBtn.className = 'tb-btn is-sm';
    resetClockBtn.textContent = '回到实时';

    sliderBar.append(sliderLabel, offsetSlider, offsetPill, resetClockBtn);

    const clockGrid = document.createElement('div');
    clockGrid.className = 'tb-clock-grid';

    // Pre-build city DOM nodes for smooth 1s updates without thrashing DOM.
    const cityRefs = WORLD_CITIES.map((city) => {
      const card = document.createElement('div');
      card.className = 'tb-clock-card';

      const top = document.createElement('div');
      top.className = 'tb-clock-top';

      const titleWrap = document.createElement('div');
      const nameEl = document.createElement('span');
      nameEl.className = 'tb-clock-city';
      nameEl.textContent = city.name;
      const regionEl = document.createElement('span');
      regionEl.className = 'tb-clock-region';
      regionEl.textContent = city.region;
      titleWrap.append(nameEl, regionEl);

      const badgeEl = document.createElement('span');
      badgeEl.className = 'tb-day-badge';

      top.append(titleWrap, badgeEl);

      const timeEl = document.createElement('div');
      timeEl.className = 'tb-clock-time';

      const metaEl = document.createElement('div');
      metaEl.className = 'tb-clock-meta';
      const dateEl = document.createElement('span');
      const tzEl = document.createElement('span');
      metaEl.append(dateEl, tzEl);

      card.append(top, timeEl, metaEl);
      clockGrid.appendChild(card);

      return { city, card, badgeEl, timeEl, dateEl, tzEl };
    });

    clockCard.append(clockHead, sliderBar, clockGrid);

    function renderWorldClocks() {
      const targetDate = new Date(Date.now() + offsetHours * 3600 * 1000);
      const baseDateKey = getDateKeyInTimeZone(targetDate, 'Asia/Shanghai');

      if (offsetHours === 0) {
        offsetPill.textContent = '当前实时 (0h)';
        offsetPill.classList.remove('is-shifted');
      } else {
        const sign = offsetHours > 0 ? '+' : '';
        offsetPill.textContent = `偏移 ${sign}${offsetHours}h`;
        offsetPill.classList.add('is-shifted');
      }
      resetClockBtn.disabled = offsetHours === 0;

      for (const ref of cityRefs) {
        const snap = formatCitySnapshot(ref.city, targetDate, baseDateKey);
        ref.card.classList.toggle('is-day', snap.isDay);
        ref.card.classList.toggle('is-night', !snap.isDay);
        ref.badgeEl.className = `tb-day-badge ${snap.isDay ? 'is-day' : 'is-night'}`;
        ref.badgeEl.textContent = snap.isDay
          ? snap.isWorkHours
            ? '☀️ 办公'
            : '☀️ 白天'
          : '🌙 夜间';
        ref.timeEl.textContent = snap.timeStr;
        ref.dateEl.textContent = `${snap.dateStr} · ${snap.dayDiffLabel}`;
        ref.tzEl.textContent = snap.tzShort;
      }
    }

    offsetSlider.addEventListener('input', () => {
      offsetHours = Number(offsetSlider.value) || 0;
      renderWorldClocks();
    });

    resetClockBtn.addEventListener('click', () => {
      offsetHours = 0;
      offsetSlider.value = '0';
      renderWorldClocks();
    });

    // Unit Converter Card
    const unitCard = document.createElement('div');
    unitCard.className = 'tb-card';

    const unitHead = document.createElement('div');
    unitHead.className = 'tb-card-head';
    const unitTitle = document.createElement('h3');
    unitTitle.className = 'tb-card-title';
    unitTitle.textContent = '万能单位换算';
    const unitSub = document.createElement('span');
    unitSub.className = 'tb-card-sub';
    unitSub.textContent = '支持左右双向实时输入与点击速查复制';
    unitHead.append(unitTitle, unitSub);

    let activeUnitCategory = 'length';
    let lastUnitDirection = 'from'; // 'from' | 'to'

    const unitCatBar = document.createElement('div');
    unitCatBar.className = 'tb-unit-cats';
    const unitCatBtns = new Map();

    for (const [catKey, spec] of Object.entries(UNIT_CATEGORIES)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tb-unit-cat-btn';
      btn.textContent = spec.label;
      btn.addEventListener('click', () => selectUnitCategory(catKey));
      unitCatBtns.set(catKey, btn);
      unitCatBar.appendChild(btn);
    }

    const converterRow = document.createElement('div');
    converterRow.className = 'tb-converter-row';

    const fromBox = document.createElement('div');
    fromBox.className = 'tb-converter-box';
    const fromLabel = document.createElement('label');
    fromLabel.textContent = '输入值 (A)';
    const fromInputs = document.createElement('div');
    fromInputs.className = 'tb-converter-inputs';
    const fromValueInput = document.createElement('input');
    fromValueInput.type = 'number';
    fromValueInput.step = 'any';
    fromValueInput.className = 'tb-input';
    fromValueInput.value = '1';
    fromValueInput.setAttribute('aria-label', '源数值');
    const fromUnitSelect = document.createElement('select');
    fromUnitSelect.className = 'tb-select';
    fromUnitSelect.setAttribute('aria-label', '源单位');
    fromInputs.append(fromValueInput, fromUnitSelect);
    fromBox.append(fromLabel, fromInputs);

    const swapBtn = document.createElement('button');
    swapBtn.type = 'button';
    swapBtn.className = 'tb-swap-btn';
    swapBtn.title = '互换单位';
    swapBtn.setAttribute('aria-label', '互换单位');
    swapBtn.textContent = '⇄';

    const toBox = document.createElement('div');
    toBox.className = 'tb-converter-box';
    const toLabel = document.createElement('label');
    toLabel.textContent = '换算结果 (B · 可反向输入)';
    const toInputs = document.createElement('div');
    toInputs.className = 'tb-converter-inputs';
    const toValueInput = document.createElement('input');
    toValueInput.type = 'number';
    toValueInput.step = 'any';
    toValueInput.className = 'tb-input';
    toValueInput.setAttribute('aria-label', '目标数值');
    const toUnitSelect = document.createElement('select');
    toUnitSelect.className = 'tb-select';
    toUnitSelect.setAttribute('aria-label', '目标单位');
    toInputs.append(toValueInput, toUnitSelect);
    toBox.append(toLabel, toInputs);

    converterRow.append(fromBox, swapBtn, toBox);

    const unitMatrixEl = document.createElement('div');
    unitMatrixEl.className = 'tb-unit-matrix';

    unitCard.append(unitHead, unitCatBar, converterRow, unitMatrixEl);
    clockPanel.append(clockCard, unitCard);

    function renderUnitMatrix(baseVal, baseUnit) {
      unitMatrixEl.replaceChildren();
      const spec = UNIT_CATEGORIES[activeUnitCategory];
      if (!spec || !Number.isFinite(baseVal)) return;

      for (const [uKey, uMeta] of Object.entries(spec.units)) {
        const res = convertUnit(activeUnitCategory, baseVal, baseUnit, uKey);
        const displayVal = formatUnitDisplay(res);
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'tb-unit-chip';
        chip.title = `点击复制：${displayVal} ${uKey}`;

        const lbl = document.createElement('span');
        lbl.className = 'tb-unit-chip-label';
        lbl.textContent = uMeta.label;

        const valEl = document.createElement('span');
        valEl.className = 'tb-unit-chip-val';
        valEl.textContent = displayVal;

        chip.append(lbl, valEl);
        chip.addEventListener('click', async () => {
          const ok = await copyTextToClipboard(`${displayVal} ${uKey}`);
          safeToast(ok ? `已复制 ${displayVal} ${uKey}` : '复制失败', ok ? 'success' : 'warning', 1800);
        });
        unitMatrixEl.appendChild(chip);
      }
    }

    function recalcUnits(direction = lastUnitDirection) {
      lastUnitDirection = direction;
      const fromU = fromUnitSelect.value;
      const toU = toUnitSelect.value;
      if (!fromU || !toU) return;

      if (direction === 'from') {
        const raw = fromValueInput.value.trim();
        if (raw === '') {
          toValueInput.value = '';
          unitMatrixEl.replaceChildren();
          return;
        }
        const num = Number(raw);
        if (!Number.isFinite(num)) {
          toValueInput.value = '';
          return;
        }
        const converted = convertUnit(activeUnitCategory, num, fromU, toU);
        toValueInput.value = formatUnitDisplay(converted);
        renderUnitMatrix(num, fromU);
      } else {
        const raw = toValueInput.value.trim();
        if (raw === '') {
          fromValueInput.value = '';
          unitMatrixEl.replaceChildren();
          return;
        }
        const num = Number(raw);
        if (!Number.isFinite(num)) {
          fromValueInput.value = '';
          return;
        }
        const converted = convertUnit(activeUnitCategory, num, toU, fromU);
        fromValueInput.value = formatUnitDisplay(converted);
        renderUnitMatrix(num, toU);
      }
    }

    function selectUnitCategory(catKey) {
      const spec = UNIT_CATEGORIES[catKey];
      if (!spec) return;
      activeUnitCategory = catKey;
      for (const [k, btn] of unitCatBtns.entries()) {
        btn.classList.toggle('is-active', k === catKey);
      }
      fromUnitSelect.replaceChildren();
      toUnitSelect.replaceChildren();
      for (const [uKey, uMeta] of Object.entries(spec.units)) {
        const o1 = document.createElement('option');
        o1.value = uKey;
        o1.textContent = uMeta.label;
        const o2 = document.createElement('option');
        o2.value = uKey;
        o2.textContent = uMeta.label;
        fromUnitSelect.appendChild(o1);
        toUnitSelect.appendChild(o2);
      }
      fromUnitSelect.value = spec.defaultFrom;
      toUnitSelect.value = spec.defaultTo;
      if (!fromValueInput.value.trim()) {
        fromValueInput.value = catKey === 'temp' ? '25' : '1';
      }
      recalcUnits('from');
    }

    fromValueInput.addEventListener('input', () => recalcUnits('from'));
    toValueInput.addEventListener('input', () => recalcUnits('to'));
    fromUnitSelect.addEventListener('change', () => recalcUnits('from'));
    toUnitSelect.addEventListener('change', () => recalcUnits('from'));

    swapBtn.addEventListener('click', () => {
      const prevFrom = fromUnitSelect.value;
      fromUnitSelect.value = toUnitSelect.value;
      toUnitSelect.value = prevFrom;
      recalcUnits('from');
    });

    // =================================================================
    // TAB 3: 决策转盘 & 实用工具 (Decision Wheel + Password Generator)
    // =================================================================
    const funPanel = document.createElement('div');
    funPanel.className = 'tb-panel';
    funPanel.setAttribute('role', 'tabpanel');
    funPanel.setAttribute('data-tb-panel', 'fun');

    const funGrid = document.createElement('div');
    funGrid.className = 'tb-fun-grid';

    // Left Card: Interactive Canvas Decision Wheel
    const wheelCard = document.createElement('div');
    wheelCard.className = 'tb-card';

    const wheelHead = document.createElement('div');
    wheelHead.className = 'tb-card-head';
    const wheelTitle = document.createElement('h3');
    wheelTitle.className = 'tb-card-title';
    wheelTitle.textContent = '今天吃什么 / 幸运决策转盘';
    const wheelCountMeta = document.createElement('span');
    wheelCountMeta.className = 'tb-card-sub';
    wheelHead.append(wheelTitle, wheelCountMeta);

    const presetRow = document.createElement('div');
    presetRow.className = 'tb-preset-row';

    const wheelLayout = document.createElement('div');
    wheelLayout.className = 'tb-wheel-layout';

    const wheelStage = document.createElement('div');
    wheelStage.className = 'tb-wheel-stage';

    const wheelCanvas = document.createElement('canvas');
    wheelCanvas.className = 'tb-wheel-canvas';
    wheelCanvas.width = 300;
    wheelCanvas.height = 300;
    wheelCanvas.setAttribute('aria-label', '幸运决策转盘画布');

    const wheelBanner = document.createElement('div');
    wheelBanner.className = 'tb-wheel-banner';
    wheelBanner.setAttribute('aria-live', 'polite');
    wheelBanner.textContent = '点击“开始旋转”帮你做决定';

    const spinBtn = document.createElement('button');
    spinBtn.type = 'button';
    spinBtn.className = 'tb-btn is-primary';
    spinBtn.style.width = '100%';
    spinBtn.style.height = '34px';
    spinBtn.textContent = '🎯 开始旋转';

    wheelStage.append(wheelCanvas, wheelBanner, spinBtn);

    const wheelControls = document.createElement('div');
    wheelControls.className = 'tb-wheel-controls';

    const wheelOptLabel = document.createElement('label');
    wheelOptLabel.className = 'tb-card-sub';
    wheelOptLabel.textContent = '转盘选项（每行一项，至少 2 项）';

    const wheelTextarea = document.createElement('textarea');
    wheelTextarea.className = 'tb-textarea';
    wheelTextarea.rows = 10;
    wheelTextarea.value = WHEEL_PRESETS[0].options.join('\n');
    wheelTextarea.setAttribute('aria-label', '转盘自定义选项');

    const wheelHistoryWrap = document.createElement('div');
    wheelHistoryWrap.className = 'tb-wheel-history';

    wheelControls.append(wheelOptLabel, wheelTextarea, wheelHistoryWrap);
    wheelLayout.append(wheelStage, wheelControls);
    wheelCard.append(wheelHead, presetRow, wheelLayout);

    let wheelRotation = 0;
    let wheelSpinning = false;
    let wheelHighlight = -1;
    const wheelHistory = [];

    function getCurrentWheelOptions() {
      return parseWheelOptions(wheelTextarea.value);
    }

    function renderWheelNow() {
      const opts = getCurrentWheelOptions();
      wheelCountMeta.textContent = `当前 ${opts.length} 个选项`;
      spinBtn.disabled = wheelSpinning || opts.length < 2;
      drawDecisionWheel(wheelCanvas, opts, wheelRotation, wheelHighlight);
    }

    function renderWheelHistory() {
      wheelHistoryWrap.replaceChildren();
      if (wheelHistory.length === 0) return;
      const lbl = document.createElement('span');
      lbl.className = 'tb-card-sub';
      lbl.textContent = '最近结果：';
      wheelHistoryWrap.appendChild(lbl);
      for (const item of wheelHistory.slice(0, 5)) {
        const chip = document.createElement('span');
        chip.className = 'tb-history-chip';
        chip.textContent = item;
        wheelHistoryWrap.appendChild(chip);
      }
    }

    for (const preset of WHEEL_PRESETS) {
      const pBtn = document.createElement('button');
      pBtn.type = 'button';
      pBtn.className = 'tb-btn is-sm';
      pBtn.textContent = preset.label;
      pBtn.addEventListener('click', () => {
        if (wheelSpinning) return;
        wheelTextarea.value = preset.options.join('\n');
        wheelHighlight = -1;
        wheelBanner.classList.remove('is-winner');
        wheelBanner.textContent = `已切换至「${preset.label}」，点击开始旋转`;
        renderWheelNow();
      });
      presetRow.appendChild(pBtn);
    }

    wheelTextarea.addEventListener('input', () => {
      if (wheelSpinning) return;
      wheelHighlight = -1;
      renderWheelNow();
    });

    function startWheelSpin() {
      if (wheelSpinning) return;
      const opts = getCurrentWheelOptions();
      if (opts.length < 2) {
        safeToast('请至少输入 2 个选项', 'warning');
        return;
      }

      wheelSpinning = true;
      wheelHighlight = -1;
      spinBtn.disabled = true;
      spinBtn.textContent = '旋转中…';
      wheelTextarea.disabled = true;
      wheelBanner.classList.remove('is-winner');
      wheelBanner.textContent = '命运齿轮转动中…';

      const count = opts.length;
      const sliceAngle = TWO_PI / count;
      let targetIndex = 0;
      let jitter = 0.5;
      try {
        targetIndex = cryptoRandomInt(count);
        jitter = 0.22 + (cryptoRandomInt(560) / 1000);
      } catch {
        targetIndex = Math.floor(Math.random() * count);
        jitter = 0.22 + Math.random() * 0.56;
      }

      // Compute exact endRotation so top pointer (-pi/2) lands inside targetIndex.
      const targetAngleInWheel = (targetIndex + jitter) * sliceAngle;
      const desiredMod =
        (((WHEEL_POINTER_ANGLE - targetAngleInWheel) % TWO_PI) + TWO_PI) % TWO_PI;
      const startRotation = wheelRotation;
      const startMod = ((startRotation % TWO_PI) + TWO_PI) % TWO_PI;
      const deltaMod = (desiredMod - startMod + TWO_PI) % TWO_PI;
      const extraTurns = 5 + (targetIndex % 3);
      const endRotation = startRotation + extraTurns * TWO_PI + deltaMod;

      const durationMs = 3400;
      const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now();

      const finishSpin = () => {
        wheelRafId = null;
        if (!isStillOpen()) return;
        wheelRotation = endRotation;
        wheelSpinning = false;
        wheelHighlight = targetIndex;
        spinBtn.disabled = false;
        spinBtn.textContent = '🎯 再转一次';
        wheelTextarea.disabled = false;

        const winner = opts[targetIndex];
        wheelBanner.classList.add('is-winner');
        wheelBanner.textContent = `🎉 结果揭晓：${winner}`;
        wheelHistory.unshift(winner);
        if (wheelHistory.length > 6) wheelHistory.length = 6;
        renderWheelHistory();
        drawDecisionWheel(wheelCanvas, opts, wheelRotation, wheelHighlight);
      };

      if (typeof requestAnimationFrame !== 'function') {
        finishSpin();
        return;
      }

      const step = (now) => {
        if (!isStillOpen()) {
          wheelRafId = null;
          return;
        }
        const elapsed = Math.max(0, now - startTime);
        const progress = Math.min(1, elapsed / durationMs);
        wheelRotation = startRotation + (endRotation - startRotation) * easeOutCubic(progress);
        drawDecisionWheel(wheelCanvas, opts, wheelRotation, -1);

        if (progress < 1) {
          wheelRafId = requestAnimationFrame(step);
        } else {
          finishSpin();
        }
      };

      wheelRafId = requestAnimationFrame(step);
    }

    spinBtn.addEventListener('click', startWheelSpin);

    // Right Card: Password & Entropy Lab
    const pwCard = document.createElement('div');
    pwCard.className = 'tb-card';

    const pwHead = document.createElement('div');
    pwHead.className = 'tb-card-head';
    const pwTitle = document.createElement('h3');
    pwTitle.className = 'tb-card-title';
    pwTitle.textContent = '安全密码生成器';
    const pwSub = document.createElement('span');
    pwSub.className = 'tb-card-sub';
    pwSub.textContent = 'crypto.getRandomValues 本地生成';
    pwHead.append(pwTitle, pwSub);

    const pwDisplay = document.createElement('div');
    pwDisplay.className = 'tb-pw-display';
    pwDisplay.setAttribute('aria-live', 'polite');

    const pwMeterWrap = document.createElement('div');
    pwMeterWrap.className = 'tb-pw-meter-wrap';
    const pwMeterMeta = document.createElement('div');
    pwMeterMeta.className = 'tb-pw-meter-meta';
    const pwStrengthText = document.createElement('span');
    const pwEntropyText = document.createElement('span');
    pwMeterMeta.append(pwStrengthText, pwEntropyText);

    const pwTrack = document.createElement('div');
    pwTrack.className = 'tb-pw-track';
    const pwFill = document.createElement('div');
    pwFill.className = 'tb-pw-fill';
    pwTrack.appendChild(pwFill);
    pwMeterWrap.append(pwMeterMeta, pwTrack);

    const pwLenBar = document.createElement('div');
    pwLenBar.className = 'tb-slider-bar';
    const pwLenLabel = document.createElement('label');
    pwLenLabel.className = 'tb-slider-label';
    pwLenLabel.textContent = '密码长度';
    const pwLenSlider = document.createElement('input');
    pwLenSlider.type = 'range';
    pwLenSlider.className = 'tb-range';
    pwLenSlider.min = '8';
    pwLenSlider.max = '48';
    pwLenSlider.step = '1';
    pwLenSlider.value = '16';
    pwLenSlider.setAttribute('aria-label', '密码长度');
    const pwLenBadge = document.createElement('span');
    pwLenBadge.className = 'tb-offset-pill';
    pwLenBadge.textContent = '16 位';
    pwLenBar.append(pwLenLabel, pwLenSlider, pwLenBadge);

    const pwChecksGrid = document.createElement('div');
    pwChecksGrid.className = 'tb-pw-checks';

    const pwOptions = {
      length: 16,
      upper: true,
      lower: true,
      digits: true,
      symbols: true,
    };

    const pwCheckboxDefs = [
      { key: 'upper', label: '大写字母 (A-Z)' },
      { key: 'lower', label: '小写字母 (a-z)' },
      { key: 'digits', label: '数字 (0-9)' },
      { key: 'symbols', label: '特殊符号 (!@#...)' },
    ];

    const pwCheckboxEls = new Map();
    for (const def of pwCheckboxDefs) {
      const lbl = document.createElement('label');
      lbl.className = 'tb-check-label';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = pwOptions[def.key];
      cb.addEventListener('change', () => {
        const enabledCount = pwCheckboxDefs.filter((d) => pwCheckboxEls.get(d.key)?.checked).length;
        if (enabledCount === 0) {
          cb.checked = true;
          safeToast('至少保留一种字符类型', 'warning', 1800);
          return;
        }
        pwOptions[def.key] = cb.checked;
        regeneratePassword();
      });
      const textSpan = document.createElement('span');
      textSpan.textContent = def.label;
      lbl.append(cb, textSpan);
      pwCheckboxEls.set(def.key, cb);
      pwChecksGrid.appendChild(lbl);
    }

    const pwActions = document.createElement('div');
    pwActions.className = 'tb-pw-actions';

    const regenPwBtn = document.createElement('button');
    regenPwBtn.type = 'button';
    regenPwBtn.className = 'tb-btn is-primary';
    regenPwBtn.textContent = '重新生成';

    const copyPwBtn = document.createElement('button');
    copyPwBtn.type = 'button';
    copyPwBtn.className = 'tb-btn';
    copyPwBtn.textContent = '一键复制';

    pwActions.append(regenPwBtn, copyPwBtn);
    pwCard.append(pwHead, pwDisplay, pwMeterWrap, pwLenBar, pwChecksGrid, pwActions);

    let currentPassword = '';

    function regeneratePassword() {
      const result = generateSecurePassword(pwOptions);
      currentPassword = result.password;
      pwDisplay.textContent = result.password;
      pwLenBadge.textContent = `${pwOptions.length} 位`;

      const meta = STRENGTH_META[result.strength] || STRENGTH_META.fair;
      pwStrengthText.textContent = `密码强度：${meta.label}`;
      pwEntropyText.textContent = `熵值 ${result.entropyBits.toFixed(1)} bits`;
      pwFill.className = `tb-pw-fill ${meta.cls}`;
      pwFill.style.width = `${meta.pct}%`;
    }

    pwLenSlider.addEventListener('input', () => {
      pwOptions.length = Number(pwLenSlider.value) || 16;
      regeneratePassword();
    });

    regenPwBtn.addEventListener('click', regeneratePassword);
    copyPwBtn.addEventListener('click', async () => {
      const ok = await copyTextToClipboard(currentPassword);
      safeToast(ok ? '安全密码已复制到剪贴板' : '复制失败，请手动选中复制', ok ? 'success' : 'warning', 2000);
    });

    funGrid.append(wheelCard, pwCard);
    funPanel.appendChild(funGrid);

    // ── Mount Root & Tab Switching ───────────────────────────────────
    const panels = {
      ledger: ledgerPanel,
      clock: clockPanel,
      fun: funPanel,
    };

    let ledgerLoadedOnce = false;

    function setActiveTab(nextTab) {
      const resolved = panels[nextTab] ? nextTab : 'ledger';
      activeTab = resolved;

      for (const def of TAB_DEFS) {
        const isCurrent = def.id === resolved;
        const btn = tabButtons.get(def.id);
        if (btn) {
          btn.classList.toggle('is-active', isCurrent);
          btn.setAttribute('aria-selected', isCurrent ? 'true' : 'false');
        }
        if (isCurrent) {
          tabHintEl.textContent = def.hint;
        }
      }

      for (const [id, panel] of Object.entries(panels)) {
        const visible = id === resolved;
        panel.hidden = !visible;
      }

      if (resolved === 'ledger' && !ledgerLoadedOnce) {
        ledgerLoadedOnce = true;
        void loadLedgerMonth();
      } else if (resolved === 'clock') {
        renderWorldClocks();
      } else if (resolved === 'fun') {
        renderWheelNow();
      }
    }

    root.append(tabbar, ledgerPanel, clockPanel, funPanel);
    modal.body.replaceChildren(root);

    // Initial render for all interactive modules
    syncCsvExportHref();
    renderLedgerAll();
    selectUnitCategory('length');
    renderWorldClocks();
    renderWheelNow();
    regeneratePassword();

    // Start live 1s world-clock ticker (cleaned up in onCleanup)
    clockIntervalId = setInterval(() => {
      if (!isStillOpen()) {
        cleanup();
        return;
      }
      if (activeTab === 'clock') {
        renderWorldClocks();
      }
    }, 1000);

    setActiveTab(activeTab);
    return modal;
  }

  return { openToolboxModal };
}
