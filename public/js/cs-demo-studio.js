// CS2 Demo Studio — Warm-minimal pi-web UI module for analyzing, curating,
// previewing, rendering, and playing back CS2 highlight videos.
// Strictly DOM-constructed (zero innerHTML / outerHTML / insertAdjacentHTML).

import { showToast } from './state.js';
import { resumeCsDemoJob, clearCsDemoJobs } from './api.js';
import { mountCsReplayViewer } from './cs-replay-viewer.js';
import { renderMarkdown } from './markdown.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const API_BASE = '/api/cs-demo';
const POLL_INTERVAL_MS = 1000;

const ACTIVE_JOB_STATUSES = new Set(['queued', 'running']);
const TERMINAL_JOB_STATUSES = new Set(['done', 'error', 'cancelled', 'interrupted']);

const TAG_LABELS = {
  ACE: { label: 'ACE', tone: 'is-warn' },
  '5K': { label: '5K', tone: 'is-warn' },
  '4K': { label: '4K', tone: 'is-warn' },
  '3K': { label: '3K', tone: 'is-accent' },
  '2K': { label: '2K', tone: '' },
  MULTI_KILL: { label: null, tone: '' },
  RAPID: { label: 'RAPID', tone: 'is-accent' },
  CLUTCH: { label: 'CLUTCH', tone: 'is-warn' },
  CLUTCH_WIN: { label: 'WIN', tone: 'is-ok' },
  '1V1': { label: '1v1', tone: '' },
  '1V2': { label: '1v2', tone: 'is-accent' },
  '1V3': { label: '1v3', tone: 'is-warn' },
  '1V4': { label: '1v4', tone: 'is-warn' },
  '1V5': { label: '1v5', tone: 'is-warn' },
  HS: { label: 'HS', tone: '' },
  ALL_HS: { label: 'ALL HS', tone: 'is-ok' },
  ENTRY: { label: 'ENTRY', tone: '' },
  KNIFE: { label: 'KNIFE', tone: 'is-warn' },
  ZEUS: { label: 'ZEUS', tone: 'is-warn' },
  NOSCOPE: { label: 'NS', tone: 'is-accent' },
  THRU_SMOKE: { label: 'SMK', tone: 'is-accent' },
  WALLBANG: { label: 'WB', tone: 'is-accent' },
  AIRBORNE: { label: 'AIR', tone: 'is-accent' },
  BLIND: { label: 'BLD', tone: 'is-accent' },
  DEFUSE: { label: 'DEFUSE', tone: 'is-ok' },
};

const STAGE_LABELS = {
  queued: '排队中',
  plan: '规划集锦',
  detect_env: '检测环境',
  env: '检测环境',
  parse: '解析 Demo',
  analyze: '解析 Demo',
  highlights: '筛选高光',
  extract_ticks: '提取轨迹',
  render: '渲染片段',
  radar: '渲染雷达',
  hlae: 'HLAE 录制',
  concat: '合成视频',
  bgm: '混合配乐',
  compose: '原创编曲',
  compose_bgm: '原创编曲',
  apply_bgm: '合成配乐',
  remix: '合成配乐',
  vertical: '9:16 竖屏',
  thumbnail: '生成封面',
  probe: '校验成片',
  done: '渲染完成',
  error: '渲染失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

const COMPOSE_KEYS = ['D', 'C', 'E', 'F#', 'G', 'A', 'Bb'];
const FALLBACK_COMPOSE_STYLES = [
  { id: 'epic', name: '史诗电音 (Epic)', bpm: 124, key: 'D' },
  { id: 'phonk', name: '暗黑卡点 (Phonk)', bpm: 132, key: 'F#' },
  { id: 'trap', name: '燃系节拍 (Trap)', bpm: 140, key: 'A' },
  { id: 'synthwave', name: '复古合成波 (Synthwave)', bpm: 110, key: 'E' },
  { id: 'cinematic', name: '电影氛围 (Cinematic)', bpm: 96, key: 'C' },
  { id: 'rock', name: '摇滚驱动 (Rock)', bpm: 128, key: 'G' },
];

// --- Safe DOM & SVG Helpers ---

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function createIcon(paths, size = 13) {
  const svg = svgEl('svg', {
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.7',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });
  for (const def of paths) {
    if (typeof def === 'string') {
      svg.appendChild(svgEl('path', { d: def }));
    } else {
      const { tag, ...rest } = def;
      svg.appendChild(svgEl(tag, rest));
    }
  }
  return svg;
}

const ICONS = {
  refresh: (size = 13) =>
    createIcon(
      [
        'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8',
        'M21 3v5h-5',
        'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16',
        'M8 16H3v5',
      ],
      size
    ),
  play: (size = 12) => createIcon([{ tag: 'polygon', points: '6 4 20 12 6 20 6 4' }], size),
  film: (size = 16) =>
    createIcon(
      [
        { tag: 'rect', x: 2, y: 4, width: 20, height: 16, rx: 2 },
        'M7 4v16',
        'M17 4v16',
        'M2 12h20',
      ],
      size
    ),
  download: (size = 12) =>
    createIcon(
      ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'],
      size
    ),
  copy: (size = 12) =>
    createIcon(
      [
        { tag: 'rect', width: 13, height: 13, x: 9, y: 9, rx: 2, ry: 2 },
        'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
      ],
      size
    ),
  code: (size = 12) => createIcon(['M16 18l6-6-6-6', 'M8 6l-6 6 6 6'], size),
  sparkles: (size = 12) =>
    createIcon(
      ['M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z'],
      size
    ),
  music: (size = 12) =>
    createIcon(
      [
        'M9 18V5l12-2v13',
        { tag: 'circle', cx: 6, cy: 18, r: 3 },
        { tag: 'circle', cx: 18, cy: 16, r: 3 },
      ],
      size
    ),
  chevronDown: (size = 12) => createIcon(['M6 9l6 6 6-6'], size),
  close: (size = 12) => createIcon(['M18 6 6 18', 'M6 6l12 12'], size),
  search: (size = 12) =>
    createIcon([{ tag: 'circle', cx: 11, cy: 11, r: 7 }, 'm20 20-3.5-3.5'], size),
};

// --- Formatting & Validation Helpers ---

function notify(message, type = 'info') {
  try {
    if (typeof showToast === 'function') {
      showToast(String(message), type);
    }
  } catch {
    // Ignore toast failures if host shell is absent.
  }
}

function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = num;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  const fixed = idx === 0 ? 0 : val >= 100 ? 0 : 1;
  return `${val.toFixed(fixed)} ${units[idx]}`;
}

function formatDuration(sec) {
  const num = Number(sec);
  if (!Number.isFinite(num) || num < 0) return '0.0s';
  if (num >= 60) {
    const m = Math.floor(num / 60);
    const s = Math.round(num % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }
  return `${num.toFixed(1)}s`;
}

function formatTimestamp(msOrIso) {
  if (!msOrIso) return '—';
  const d = new Date(msOrIso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatPct(val, digits = 0) {
  const num = Number(val);
  if (!Number.isFinite(num)) return '—';
  return `${num.toFixed(digits)}%`;
}

function safeRelativeMediaUrl(rawUrl, fallbackFileName) {
  const candidate = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (
    candidate.startsWith(`${API_BASE}/media/`) &&
    !candidate.includes('..') &&
    !candidate.includes('\\')
  ) {
    return candidate;
  }
  if (fallbackFileName && typeof fallbackFileName === 'string') {
    const base = fallbackFileName.replace(/^.*[/\\]/, '');
    if (base && base !== '.' && base !== '..' && !base.includes('..')) {
      return `${API_BASE}/media/${encodeURIComponent(base)}`;
    }
  }
  return '';
}

function safeRelativeBgmUrl(rawUrl, fallbackFileName) {
  const prefix = `${API_BASE}/bgm/file/`;
  const candidate = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (candidate.startsWith(prefix)) {
    const seg = candidate.slice(prefix.length);
    if (
      seg &&
      seg !== '.' &&
      seg !== '..' &&
      !seg.includes('/') &&
      !seg.includes('\\') &&
      !seg.includes('..') &&
      !/%2e|%2f|%5c/i.test(seg) &&
      !/[\x00-\x1f\x7f]/.test(seg)
    ) {
      return candidate;
    }
  }
  if (fallbackFileName && typeof fallbackFileName === 'string') {
    const base = fallbackFileName.replace(/^.*[/\\]/, '');
    if (base && base !== '.' && base !== '..' && !base.includes('..')) {
      return `${prefix}${encodeURIComponent(base)}`;
    }
  }
  return '';
}

function clampBpm(rawBpm, fallback = 124) {
  const num = Number(rawBpm);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(70, Math.min(180, Math.round(num)));
}

function normalizeAnalyzePayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.header && Array.isArray(payload.players)) return payload;
  if (payload.summary?.header && Array.isArray(payload.summary?.players)) return payload.summary;
  if (payload.parsed?.header && Array.isArray(payload.parsed?.players)) return payload.parsed;
  if (payload.demo?.header && Array.isArray(payload.demo?.players)) return payload.demo;
  return payload;
}

function normalizeEnvPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return payload.env && typeof payload.env === 'object' ? payload.env : payload;
}

function normalizeResolution(value) {
  const [wRaw, hRaw] = String(value || '1920x1080').split('x');
  const width = Number(wRaw) === 1280 ? 1280 : 1920;
  const height = Number(hRaw) === 720 ? 720 : 1080;
  return { width, height };
}

function stageLabel(stage, status) {
  if (stage) {
    const key = String(stage).trim().toLowerCase();
    if (STAGE_LABELS[key]) return STAGE_LABELS[key];
    return String(stage);
  }
  return STAGE_LABELS[status] || status || '准备中';
}

function sourceLabel(source) {
  const key = String(source || '').toLowerCase();
  if (key === 'steam' || key === 'replays' || key === 'steam_replays') {
    return { text: 'Steam', isSteam: true };
  }
  if (key === 'workspace' || key === 'demos' || key === 'local') {
    return { text: 'demos/', isSteam: false };
  }
  return { text: source ? String(source) : 'local', isSteam: false };
}

function buildClipHeadline(clip) {
  const rankPrefix = clip.rank ? `#${clip.rank} ` : '';
  const title = typeof clip.title === 'string' && clip.title.trim() ? clip.title.trim() : '';
  if (title) {
    return title.startsWith('#') ? title : `${rankPrefix}${title}`;
  }
  const roundPart = clip.roundNum ? `R${clip.roundNum}` : 'R?';
  const playerPart = clip.playerName || 'Player';
  const killPart = clip.killCount ? `${clip.killCount}K` : 'Highlight';
  return `${rankPrefix}${roundPart} · ${playerPart} · ${killPart}`;
}

async function fetchJson(url, options = {}) {
  const { method = 'GET', body, signal } = options;
  const res = await fetch(url, {
    method,
    signal,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json().catch(() => null) : null;
  if (!res.ok) {
    const msg = data?.error || data?.message || res.statusText || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

async function copyText(text, okMsg = '已复制到剪贴板') {
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(String(text));
      notify(okMsg, 'success');
      return true;
    }
  } catch {
    // Fallback below.
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = String(text);
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    notify(okMsg, 'success');
    return true;
  } catch {
    notify('复制失败，请手动选择文本复制', 'error');
    return false;
  }
}

/**
 * Initialize the CS2 Demo Studio inside `container`.
 * @param {{ container: HTMLElement, onAskAgent?: (prompt: string) => void }} options
 * @returns {{ refresh: () => Promise<void>, show: () => void, setDemoPath: (path: string) => Promise<void>, destroy: () => void }}
 */
export function initCsDemoStudio({ container, onAskAgent } = {}) {
  if (!container) {
    throw new Error('initCsDemoStudio requires a valid container element');
  }

  const state = {
    env: null,
    envLoading: false,
    demos: [],
    demosLoading: false,
    demoPath: '',
    customDemoPaths: [],
    analyzed: null,
    analyzing: false,
    analyzeError: '',
    selectedPlayerSteamId: null,
    selectedPlayerName: null,
    minKills: 1,
    types: [],
    maxClips: 6,
    engine: 'hlae',
    resolution: '1920x1080',
    fps: 60,
    bgm: 'none',
    bgmVolume: 0.25,
    bgmDucking: true,
    bgmStyle: 'epic',
    bgmBpm: 124,
    bgmKey: 'D',
    bgmSyncKills: true,
    bgmComposeStyles: [],
    bgmComposeOpen: false,
    bgmComposing: false,
    bgmApplying: false,
    bgmComposeError: '',
    bgmComposeResult: null,
    bgmAudioUrl: '',
    bgmAudioLabel: '',
    bgmPresets: [],
    bgmFiles: [],
    bgmCatalogLoaded: false,
    bgmUploading: false,
    highlights: [],
    highlightsSummary: null,
    highlightsLoading: false,
    highlightsError: '',
    selectedClipIds: new Set(),
    planOpen: false,
    planLoading: false,
    planError: '',
    planData: null,
    job: null,
    startingRender: false,
    resumingJob: false,
    clearingJobs: false,
    outputs: [],
    outputsLoading: false,
    outputsError: '',
    activeOutputName: '',
    montageOpen: false,
    montageSelectedDemoPaths: new Set(),
    montageSelectionInit: false,
    montagePlayer: '',
    montageMinKills: 3,
    montageMaxClips: 6,
    montageBgmChoice: 'compose:auto',
    montageAspect: '16:9',
    montagePlanLoading: false,
    montagePlanError: '',
    montagePlan: null,
    montageSubmitting: false,
  };

  let destroyed = false;
  let pollTimer = null;
  let pollSeq = 0;
  let pollAbort = null;
  let analyzeSeq = 0;
  let highlightsSeq = 0;
  let planSeq = 0;
  let activeVideoSrc = '';
  let activeAudioSrc = '';

  // --- Root Shell Construction ---
  const root = el('div', 'csd-root');

  // 1. Env Readiness Bar
  const envBar = el('div', 'csd-env-bar');
  const envChipsWrap = el('div', 'csd-env-chips');
  const envRefreshBtn = el('button', 'csd-icon-btn');
  envRefreshBtn.type = 'button';
  envRefreshBtn.title = '重新检测运行环境';
  envRefreshBtn.setAttribute('aria-label', '重新检测运行环境');
  envRefreshBtn.appendChild(ICONS.refresh(13));
  envBar.append(envChipsWrap, envRefreshBtn);

  // 2. Demo Picker + Analyze + Match Summary Banner
  const pickerSection = el('section', 'csd-section');
  pickerSection.setAttribute('aria-label', '选择并分析 Demo');

  const pickerHead = el('div', 'csd-section-head');
  const pickerTitleGroup = el('div', 'csd-section-title-group');
  pickerTitleGroup.appendChild(el('h3', 'csd-section-title', 'Demo 回放'));
  const pickerHeadActions = el('div', 'csd-section-title-group');
  const demoUploadInput = document.createElement('input');
  demoUploadInput.type = 'file';
  demoUploadInput.accept = '.dem';
  demoUploadInput.hidden = true;
  const demoUploadBtn = el('button', 'csd-btn csd-btn-sm', '导入 .dem');
  demoUploadBtn.type = 'button';
  demoUploadBtn.title = '流式导入外部 CS2 .dem 文件到 demos/（Steam replays/ 会自动扫描无需上传）';
  const demosRefreshBtn = el('button', 'csd-icon-btn');
  demosRefreshBtn.type = 'button';
  demosRefreshBtn.title = '刷新 Demo 列表';
  demosRefreshBtn.setAttribute('aria-label', '刷新 Demo 列表');
  demosRefreshBtn.appendChild(ICONS.refresh(12));
  pickerHeadActions.append(demoUploadInput, demoUploadBtn, demosRefreshBtn);
  pickerHead.append(pickerTitleGroup, pickerHeadActions);

  const pickerRow = el('div', 'csd-picker-row');
  const demoSelect = el('select', 'csd-select csd-demo-select');
  demoSelect.setAttribute('aria-label', '选择 Demo 文件');
  const analyzeBtn = el('button', 'csd-btn csd-btn-primary');
  analyzeBtn.type = 'button';
  analyzeBtn.append(ICONS.search(12), el('span', '', '分析 Demo'));
  pickerRow.append(demoSelect, analyzeBtn);

  const demoMetaRow = el('div', 'csd-demo-meta-row');
  const summarySlot = el('div');
  const analyzeErrSlot = el('div');
  pickerSection.append(pickerHead, pickerRow, demoMetaRow, analyzeErrSlot, summarySlot);

  // 3. Interactive Scoreboard
  const scoreboardSection = el('section', 'csd-section');
  scoreboardSection.setAttribute('aria-label', '选手记分板');
  const scoreboardHead = el('div', 'csd-section-head');
  scoreboardHead.append(
    el('h3', 'csd-section-title', '记分板'),
    el('span', 'csd-section-meta', '点击选手筛选高光')
  );
  const scoreboardSlot = el('div');
  scoreboardSection.append(scoreboardHead, scoreboardSlot);

  // 4. Highlights & Engine Config
  const highlightsSection = el('section', 'csd-section');
  highlightsSection.setAttribute('aria-label', '高光片段与渲染配置');

  const hlHead = el('div', 'csd-section-head');
  const hlTitleGroup = el('div', 'csd-section-title-group');
  hlTitleGroup.appendChild(el('h3', 'csd-section-title', '高光片段'));
  const playerChipSlot = el('div');
  const clearPlayerBtn = el('button', 'csd-btn csd-btn-sm csd-btn-ghost', '全部玩家');
  clearPlayerBtn.type = 'button';
  clearPlayerBtn.hidden = true;
  hlTitleGroup.append(playerChipSlot);
  hlHead.append(hlTitleGroup, clearPlayerBtn);

  const configGrid = el('div', 'csd-config-grid');

  const makeField = (labelText, control) => {
    const wrap = el('label', 'csd-field');
    wrap.append(el('span', 'csd-field-label', labelText), control);
    return wrap;
  };

  const minKillsSelect = el('select', 'csd-select');
  for (const n of [1, 2, 3, 4, 5]) {
    const opt = el('option', '', `${n}K+`);
    opt.value = String(n);
    minKillsSelect.appendChild(opt);
  }
  minKillsSelect.value = String(state.minKills);

  const maxClipsInput = el('input', 'csd-input csd-num');
  maxClipsInput.type = 'number';
  maxClipsInput.min = '1';
  maxClipsInput.max = '24';
  maxClipsInput.step = '1';
  maxClipsInput.value = String(state.maxClips);

  const engineSelect = el('select', 'csd-select');
  for (const [val, label] of [
    ['hlae', 'CS2 + HLAE 3D（玩家视角）'],
    ['radar', '2D 战术雷达（沙盘）'],
  ]) {
    const opt = el('option', '', label);
    opt.value = val;
    engineSelect.appendChild(opt);
  }
  engineSelect.value = state.engine;

  const resSelect = el('select', 'csd-select');
  for (const [val, label] of [
    ['1280x720', '1280×720'],
    ['1920x1080', '1920×1080'],
  ]) {
    const opt = el('option', '', label);
    opt.value = val;
    resSelect.appendChild(opt);
  }
  resSelect.value = state.resolution;

  const fpsSelect = el('select', 'csd-select');
  for (const n of [30, 60]) {
    const opt = el('option', '', `${n} fps`);
    opt.value = String(n);
    fpsSelect.appendChild(opt);
  }
  fpsSelect.value = String(state.fps);

  configGrid.append(
    makeField('最少击杀', minKillsSelect),
    makeField('最大片段数', maxClipsInput),
    makeField('引擎', engineSelect),
    makeField('分辨率', resSelect),
    makeField('帧率', fpsSelect)
  );

  // Quick tier chips for 4K / 5K workflows
  const quickFilterRow = el('div', 'csd-quick-filters');
  const makeTierChip = (label, presetKey) => {
    const btn = el('button', 'csd-tier-chip', label);
    btn.type = 'button';
    btn.dataset.tier = presetKey;
    return btn;
  };
  const tierAllBtn = makeTierChip('全部高光', 'all');
  const tier4k5kBtn = makeTierChip('4K / 5K', '4k5k');
  const tier5kBtn = makeTierChip('仅 5K / ACE', '5k');
  quickFilterRow.append(
    el('span', 'csd-field-label', '快捷筛选'),
    tierAllBtn,
    tier4k5kBtn,
    tier5kBtn
  );

  // BGM controls row (built-in presets + local uploads in bgm/)
  const bgmRow = el('div', 'csd-bgm-row');
  const bgmSelect = el('select', 'csd-select csd-bgm-select');
  const bgmVolRange = document.createElement('input');
  bgmVolRange.type = 'range';
  bgmVolRange.className = 'csd-bgm-range';
  bgmVolRange.min = '0';
  bgmVolRange.max = '100';
  bgmVolRange.step = '5';
  bgmVolRange.value = String(Math.round(state.bgmVolume * 100));
  const bgmVolLabel = el('span', 'csd-mono csd-num csd-bgm-vol', `${bgmVolRange.value}%`);

  const bgmDuckLabel = el('label', 'csd-bgm-duck');
  const bgmDuckCheck = document.createElement('input');
  bgmDuckCheck.type = 'checkbox';
  bgmDuckCheck.checked = state.bgmDucking;
  bgmDuckLabel.append(bgmDuckCheck, el('span', '', '闪避'));
  bgmDuckLabel.title = '开枪/击杀音效响起时自动压低背景音乐音量';

  const bgmUploadInput = document.createElement('input');
  bgmUploadInput.type = 'file';
  bgmUploadInput.accept = '.mp3,.wav,.flac,.m4a,.ogg,.aac';
  bgmUploadInput.hidden = true;
  const bgmUploadBtn = el('button', 'csd-btn csd-btn-sm', '上传音频');
  bgmUploadBtn.type = 'button';
  bgmUploadBtn.title = '上传本地 MP3/WAV/M4A/FLAC/OGG/AAC 到 bgm/ 目录';

  const bgmVolWrap = el('div', 'csd-bgm-vol-wrap');
  bgmVolWrap.append(bgmVolRange, bgmVolLabel);

  bgmRow.append(
    makeField('背景音乐', bgmSelect),
    makeField('音乐音量', bgmVolWrap),
    bgmDuckLabel,
    bgmUploadBtn,
    bgmUploadInput
  );

  // Original BGM Composer panel (collapsible, right under bgmRow)
  const composePanel = el('div', 'csd-compose-panel');
  const composeHead = el('div', 'csd-compose-head');
  const composeToggleBtn = el('button', 'csd-compose-toggle');
  composeToggleBtn.type = 'button';
  composeToggleBtn.setAttribute('aria-expanded', 'false');
  const composeToggleIcon = el('span', 'csd-compose-chevron');
  composeToggleIcon.appendChild(ICONS.chevronDown(12));
  const composeToggleLabel = el('span', 'csd-compose-title', '原创编曲面板');
  const composeToggleHint = el('span', 'csd-compose-hint');
  composeToggleBtn.append(composeToggleIcon, composeToggleLabel, composeToggleHint);

  const bgmApplyBtn = el('button', 'csd-btn csd-btn-sm');
  bgmApplyBtn.type = 'button';
  bgmApplyBtn.append(ICONS.music(11), el('span', '', '配到当前成片'));
  bgmApplyBtn.title = '直接将当前所选 BGM 混音到所选成片，不会重启 CS2';
  composeHead.append(composeToggleBtn, bgmApplyBtn);

  const composeBody = el('div', 'csd-compose-body');
  composeBody.hidden = true;

  const composeGrid = el('div', 'csd-compose-grid');
  const composeStyleSelect = el('select', 'csd-select');
  composeStyleSelect.setAttribute('aria-label', '编曲风格');

  const composeBpmInput = el('input', 'csd-input csd-num');
  composeBpmInput.type = 'number';
  composeBpmInput.min = '70';
  composeBpmInput.max = '180';
  composeBpmInput.step = '1';
  composeBpmInput.value = String(state.bgmBpm);
  composeBpmInput.setAttribute('aria-label', 'BPM');

  const composeKeySelect = el('select', 'csd-select');
  composeKeySelect.setAttribute('aria-label', '调式');
  for (const keyName of COMPOSE_KEYS) {
    const opt = el('option', '', `${keyName} 调`);
    opt.value = keyName;
    composeKeySelect.appendChild(opt);
  }
  composeKeySelect.value = state.bgmKey;

  composeGrid.append(
    makeField('编曲风格', composeStyleSelect),
    makeField('BPM', composeBpmInput),
    makeField('调式', composeKeySelect)
  );

  const composeDescEl = el('div', 'csd-compose-desc');

  const composeActions = el('div', 'csd-compose-actions');
  const composeSyncLabel = el('label', 'csd-bgm-duck');
  const composeSyncCheck = document.createElement('input');
  composeSyncCheck.type = 'checkbox';
  composeSyncCheck.checked = state.bgmSyncKills;
  composeSyncLabel.append(composeSyncCheck, el('span', '', '击杀卡点'));
  composeSyncLabel.title = '将上升音 (riser) 与重低音冲击 (sub-drop) 自动对齐到击杀时间点';

  const bgmComposeBtn = el('button', 'csd-btn csd-btn-sm csd-btn-primary');
  bgmComposeBtn.type = 'button';
  bgmComposeBtn.append(ICONS.sparkles(11), el('span', '', '创作 BGM'));
  composeActions.append(composeSyncLabel, bgmComposeBtn);

  const composeErrSlot = el('div');
  const composeScoreSlot = el('div');

  // Persistent <audio> element so catalog refreshes never interrupt auditioning.
  const composeAudioWrap = el('div', 'csd-compose-audio-wrap');
  composeAudioWrap.hidden = true;
  const composeAudioLabel = el('div', 'csd-compose-audio-label');
  const audioEl = document.createElement('audio');
  audioEl.className = 'csd-audio';
  audioEl.controls = true;
  audioEl.preload = 'metadata';
  composeAudioWrap.append(composeAudioLabel, audioEl);

  composeBody.append(
    composeGrid,
    composeDescEl,
    composeActions,
    composeErrSlot,
    composeScoreSlot,
    composeAudioWrap
  );
  composePanel.append(composeHead, composeBody);

  const actionsRow = el('div', 'csd-actions-row');
  const previewPlanBtn = el('button', 'csd-btn');
  previewPlanBtn.type = 'button';
  previewPlanBtn.append(ICONS.code(12), el('span', '', '预览分镜/命令'));

  const startRenderBtn = el('button', 'csd-btn csd-btn-primary');
  startRenderBtn.type = 'button';
  startRenderBtn.append(ICONS.play(11), el('span', '', '开始剪辑渲染'));

  const askAgentBtn = el('button', 'csd-btn');
  askAgentBtn.type = 'button';
  askAgentBtn.append(ICONS.sparkles(12), el('span', '', '交给 Q 分析'));

  const replay2dBtn = el('button', 'csd-btn');
  replay2dBtn.type = 'button';
  replay2dBtn.title = '在浏览器内免渲染交互回看 2D 战术雷达与击杀轨迹';
  replay2dBtn.append(el('span', '', '2D 战术回放'));

  const coachReportBtn = el('button', 'csd-btn');
  coachReportBtn.type = 'button';
  coachReportBtn.title = '生成本局 AI 电竞教练复盘报告（首杀、补枪率、热区、失误 Top 3）';
  coachReportBtn.append(el('span', '', 'AI 教练复盘'));

  actionsRow.append(previewPlanBtn, startRenderBtn, askAgentBtn, replay2dBtn, coachReportBtn);

  const replaySlot = el('div');
  const coachSlot = el('div');
  const planSlot = el('div');
  const jobSlot = el('div');
  const hlToolbarSlot = el('div');
  const hlErrSlot = el('div');
  const clipListSlot = el('div');

  highlightsSection.append(
    hlHead,
    quickFilterRow,
    configGrid,
    bgmRow,
    composePanel,
    actionsRow,
    replaySlot,
    coachSlot,
    planSlot,
    jobSlot,
    hlErrSlot,
    hlToolbarSlot,
    clipListSlot
  );

  // 5. Multi-Demo Season Montage (Collapsible)
  const montageSection = el('section', 'csd-section csd-montage-section');
  montageSection.setAttribute('aria-label', '跨 Demo 赛季集锦');

  const montagePanel = el('div', 'csd-montage-panel');
  const montageHead = el('div', 'csd-montage-head');
  const montageToggleBtn = el('button', 'csd-compose-toggle');
  montageToggleBtn.type = 'button';
  montageToggleBtn.setAttribute('aria-expanded', 'false');
  const montageChevron = el('span', 'csd-compose-chevron');
  montageChevron.appendChild(ICONS.chevronDown(12));
  const montageTitleEl = el('span', 'csd-compose-title', '跨 Demo 赛季集锦（Multi-Demo Montage）');
  const montageCountBadge = el('span', 'csd-montage-badge csd-mono csd-num', '0/0');
  montageToggleBtn.append(montageChevron, montageTitleEl, montageCountBadge);
  montageHead.appendChild(montageToggleBtn);

  const montageBody = el('div', 'csd-montage-body');
  montageBody.hidden = true;

  const montageDemoToolbar = el('div', 'csd-clip-toolbar');
  const montageSelectedCounter = el('span', 'csd-mono csd-num', '已选 0 / 0 个 Demo');
  const montageToolbarActions = el('div', 'csd-clip-toolbar-actions');
  const montageSelectAllBtn = el('button', 'csd-link-btn', '全选');
  montageSelectAllBtn.type = 'button';
  const montageClearAllBtn = el('button', 'csd-link-btn', '清空');
  montageClearAllBtn.type = 'button';
  montageToolbarActions.append(
    montageSelectAllBtn,
    el('span', 'csd-summary-sep', '/'),
    montageClearAllBtn
  );
  montageDemoToolbar.append(montageSelectedCounter, montageToolbarActions);

  const montageDemoListSlot = el('div');

  const montageFilterRow = el('div', 'csd-montage-filters');

  const montagePlayerInput = el('input', 'csd-input');
  montagePlayerInput.type = 'text';
  montagePlayerInput.placeholder = '全部玩家 / 昵称或 SteamID';
  montagePlayerInput.setAttribute('aria-label', '赛季集锦玩家筛选');

  const montageMinKillsSelect = el('select', 'csd-select');
  montageMinKillsSelect.setAttribute('aria-label', '赛季集锦最少击杀');
  for (const [val, label] of [
    ['2', '2K+'],
    ['3', '3K+'],
    ['4', '4K+'],
    ['5', '5K / ACE'],
  ]) {
    const opt = el('option', '', label);
    opt.value = val;
    montageMinKillsSelect.appendChild(opt);
  }
  montageMinKillsSelect.value = String(state.montageMinKills);

  const montageMaxClipsSelect = el('select', 'csd-select');
  montageMaxClipsSelect.setAttribute('aria-label', '赛季集锦片段上限');
  for (const n of [4, 6, 8, 12]) {
    const opt = el('option', '', `${n} 段`);
    opt.value = String(n);
    montageMaxClipsSelect.appendChild(opt);
  }
  montageMaxClipsSelect.value = String(state.montageMaxClips);

  const montageBgmSelect = el('select', 'csd-select');
  montageBgmSelect.setAttribute('aria-label', '赛季集锦配乐风格');
  for (const [val, label] of [
    ['compose:auto', '原创卡点 (自动)'],
    ['compose:epic', 'epic (史诗电音)'],
    ['compose:phonk', 'phonk (暗黑卡点)'],
    ['compose:trap', 'trap (燃系节拍)'],
    ['compose:synthwave', 'synthwave (复古合成波)'],
    ['none', 'none (无配乐)'],
  ]) {
    const opt = el('option', '', label);
    opt.value = val;
    montageBgmSelect.appendChild(opt);
  }
  montageBgmSelect.value = state.montageBgmChoice;

  const montageAspectSelect = el('select', 'csd-select');
  montageAspectSelect.setAttribute('aria-label', '赛季集锦画幅比例');
  for (const [val, label] of [
    ['16:9', '16:9 横屏'],
    ['9:16', '9:16 竖屏'],
  ]) {
    const opt = el('option', '', label);
    opt.value = val;
    montageAspectSelect.appendChild(opt);
  }
  montageAspectSelect.value = state.montageAspect;

  montageFilterRow.append(
    makeField('玩家', montagePlayerInput),
    makeField('最少击杀', montageMinKillsSelect),
    makeField('片段上限', montageMaxClipsSelect),
    makeField('配乐风格', montageBgmSelect),
    makeField('画幅比例', montageAspectSelect)
  );

  const montageActionsRow = el('div', 'csd-actions-row');
  const montagePreviewBtn = el('button', 'csd-btn');
  montagePreviewBtn.type = 'button';
  montagePreviewBtn.append(ICONS.code(12), el('span', '', '预览集锦时间线'));

  const montageRenderBtn = el('button', 'csd-btn csd-btn-primary');
  montageRenderBtn.type = 'button';
  montageRenderBtn.append(ICONS.play(11), el('span', '', '一键渲染赛季集锦 MP4'));

  montageActionsRow.append(montagePreviewBtn, montageRenderBtn);

  const montageErrSlot = el('div');
  const montageTimelineSlot = el('div');

  montageBody.append(
    montageDemoToolbar,
    montageDemoListSlot,
    montageFilterRow,
    montageActionsRow,
    montageErrSlot,
    montageTimelineSlot
  );
  montagePanel.append(montageHead, montageBody);
  montageSection.appendChild(montagePanel);

  // 6. Rendered Videos Library & Built-in Player
  const outputsSection = el('section', 'csd-section');
  outputsSection.setAttribute('aria-label', '成片库与播放器');
  const outputsHead = el('div', 'csd-section-head');
  const outputsTitleGroup = el('div', 'csd-section-title-group');
  outputsTitleGroup.appendChild(el('h3', 'csd-section-title', '成片库'));
  const outputsCountMeta = el('span', 'csd-section-meta', '');
  outputsTitleGroup.appendChild(outputsCountMeta);
  const outputsRefreshBtn = el('button', 'csd-icon-btn');
  outputsRefreshBtn.type = 'button';
  outputsRefreshBtn.title = '刷新成片列表';
  outputsRefreshBtn.setAttribute('aria-label', '刷新成片列表');
  outputsRefreshBtn.appendChild(ICONS.refresh(12));
  outputsHead.append(outputsTitleGroup, outputsRefreshBtn);

  const playerSlot = el('div');
  const outputsErrSlot = el('div');
  const outputsListSlot = el('div');
  outputsSection.append(outputsHead, playerSlot, outputsErrSlot, outputsListSlot);

  root.append(envBar, pickerSection, scoreboardSection, highlightsSection, montageSection, outputsSection);
  container.replaceChildren(root);

  // Persistent inline <video> element so list refreshes never interrupt playback.
  const playerCard = el('div', 'csd-player-card');
  const videoEl = document.createElement('video');
  videoEl.className = 'csd-video';
  videoEl.controls = true;
  videoEl.preload = 'metadata';
  videoEl.playsInline = true;
  const playerFoot = el('div', 'csd-player-foot');
  const playerInfo = el('div', 'csd-player-info');
  const playerNameEl = el('div', 'csd-player-name');
  const playerMetaEl = el('div', 'csd-player-meta');
  playerInfo.append(playerNameEl, playerMetaEl);
  const playerDlLink = el('a', 'csd-dl-link');
  playerDlLink.append(ICONS.download(12), el('span', '', '下载'));
  const verticalShortsBtn = el('button', 'csd-btn');
  verticalShortsBtn.type = 'button';
  verticalShortsBtn.title = '一键转换为 1080×1920 9:16 竖屏短视频（适配抖音 / B站 / Shorts）';
  verticalShortsBtn.textContent = '转 9:16 竖屏';
  verticalShortsBtn.addEventListener('click', async () => {
    const file = state.activeOutputName;
    if (!file) return;
    verticalShortsBtn.disabled = true;
    verticalShortsBtn.textContent = '转换中...';
    try {
      const res = await fetch(`${API_BASE}/vertical-shorts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      showToast(`已生成竖屏版本：${data.fileName}`, 'success', 2600);
      if (data?.fileName) {
        state.activeOutputName = data.fileName;
      }
      await loadOutputs?.();
    } catch (err) {
      showToast(`9:16 转换失败：${err?.message || '未知错误'}`, 'error');
    } finally {
      verticalShortsBtn.disabled = false;
      verticalShortsBtn.textContent = '转 9:16 竖屏';
    }
  });
  playerFoot.append(playerInfo, verticalShortsBtn, playerDlLink);
  playerCard.append(videoEl, playerFoot);

  // --- Rendering Functions ---

  function renderEnvBar() {
    envRefreshBtn.classList.toggle('is-spinning', state.envLoading);
    envRefreshBtn.disabled = state.envLoading;

    const env = state.env;
    const ffmpegOk = Boolean(env?.ffmpeg?.available || env?.ffmpeg?.path);
    const nvencOk = Boolean(env?.encoders?.h264_nvenc);
    const x264Ok = Boolean(env?.encoders?.libx264);
    const parserOk = Boolean(env?.demoparser?.available);
    const cs2Ok = Boolean(env?.cs2?.available || env?.cs2?.path);
    const cs2Running = Boolean(env?.cs2Running);
    const hlaeOk = Boolean(env?.hlae?.available || env?.hlae?.path);
    const radarsCount = Number(env?.radars?.count || 0);

    const chips = [
      {
        label: 'FFmpeg',
        status: !env ? 'is-missing' : ffmpegOk ? 'is-ok' : 'is-missing',
        title: ffmpegOk
          ? `FFmpeg 就绪: ${env.ffmpeg.path || '已检测'}${env.ffmpeg.hasLibass ? ' (libass)' : ''}`
          : '未检测到 FFmpeg',
      },
      {
        label: nvencOk ? 'NVENC' : x264Ok ? 'x264' : 'NVENC',
        status: !env ? 'is-missing' : nvencOk ? 'is-ok' : x264Ok ? 'is-warn' : 'is-missing',
        title: nvencOk
          ? `硬件编码可用: ${env.bestEncoder || 'h264_nvenc'}`
          : x264Ok
            ? 'NVENC 不可用，将回退至 libx264 软编'
            : '未检测到可用 H.264 编码器',
      },
      {
        label: 'demoparser2',
        status: !env ? 'is-missing' : parserOk ? 'is-ok' : 'is-missing',
        title: parserOk
          ? `demoparser2 v${env.demoparser.version || 'ready'}`
          : 'demoparser2 未安装',
      },
      {
        label: cs2Running ? 'CS2 · 运行中' : 'CS2',
        status: !env ? 'is-missing' : cs2Running ? 'is-busy' : cs2Ok ? 'is-ok' : 'is-missing',
        title: cs2Ok
          ? `CS2 已发现${cs2Running ? '（当前运行中，HLAE 录制前请先退出）' : ''}: ${env.cs2.path || ''}${radarsCount ? ` · 雷达图 ${radarsCount} 张` : ''}`
          : '未检测到 CS2 安装路径',
      },
      {
        label: 'HLAE',
        status: !env ? 'is-missing' : hlaeOk ? 'is-ok' : 'is-warn',
        title: hlaeOk
          ? `HLAE 就绪: ${env.hlae.path || ''}`
          : '未检测到 HLAE（仍可使用 2D 战术雷达引擎）',
      },
    ];

    const nodes = chips.map((c) => {
      const chip = el('span', `csd-env-chip ${c.status}`);
      chip.title = c.title;
      chip.append(el('span', 'csd-env-dot'), el('span', '', c.label));
      return chip;
    });
    envChipsWrap.replaceChildren(...nodes);
  }

  function getAllDemoEntries() {
    const entries = [...state.demos];
    for (const customPath of state.customDemoPaths) {
      if (!entries.some((d) => d.path === customPath)) {
        const name = customPath.replace(/^.*[/\\]/, '') || customPath;
        entries.unshift({
          path: customPath,
          name,
          size: 0,
          source: 'custom',
        });
      }
    }
    return entries;
  }

  function renderDemoPicker() {
    const entries = getAllDemoEntries();
    demosRefreshBtn.classList.toggle('is-spinning', state.demosLoading);
    demosRefreshBtn.disabled = state.demosLoading;

    const options = [];
    if (entries.length === 0) {
      const emptyOpt = el(
        'option',
        '',
        state.demosLoading ? '正在扫描 Demo...' : '未发现 .dem 文件（请放入 demos/）'
      );
      emptyOpt.value = '';
      options.push(emptyOpt);
      demoSelect.disabled = true;
    } else {
      demoSelect.disabled = false;
      for (const d of entries) {
        const fileName = d.fileName || d.name || d.path;
        const sizeBytes = d.size ?? d.sizeBytes ?? 0;
        const src = sourceLabel(d.source);
        const opt = el(
          'option',
          '',
          `${fileName}${sizeBytes ? ` · ${formatBytes(sizeBytes)}` : ''} [${src.text}]`
        );
        opt.value = d.path;
        options.push(opt);
      }
    }

    demoSelect.replaceChildren(...options);
    if (state.demoPath && entries.some((d) => d.path === state.demoPath)) {
      demoSelect.value = state.demoPath;
    } else if (entries.length > 0 && !state.demoPath) {
      state.demoPath = entries[0].path;
      demoSelect.value = state.demoPath;
    }

    const active = entries.find((d) => d.path === state.demoPath) || null;
    if (active) {
      const src = sourceLabel(active.source);
      const left = el('span', 'csd-demo-meta-left');
      const badge = el('span', `csd-source-badge${src.isSteam ? ' is-steam' : ''}`, src.text);
      const nameSpan = el('span', 'csd-mono', active.fileName || active.name || active.path);
      nameSpan.title = active.path;
      left.append(badge, nameSpan);
      const sizeBytes = active.size ?? active.sizeBytes ?? 0;
      const right = el(
        'span',
        'csd-mono csd-num',
        sizeBytes ? formatBytes(sizeBytes) : active.mtimeMs ? formatTimestamp(active.mtimeMs) : ''
      );
      demoMetaRow.replaceChildren(left, right);
    } else {
      demoMetaRow.replaceChildren(el('span', '', '支持本地 demos/ 与 Steam replays/ 自动发现'));
    }

    analyzeBtn.disabled = !state.demoPath || state.analyzing;
    const btnText = analyzeBtn.querySelector('span');
    if (btnText) btnText.textContent = state.analyzing ? '解析中...' : '分析 Demo';
  }

  function renderAnalyzeErrorAndSummary() {
    if (state.analyzeError) {
      analyzeErrSlot.replaceChildren(el('div', 'csd-notice is-error', state.analyzeError));
    } else {
      analyzeErrSlot.replaceChildren();
    }

    const data = state.analyzed;
    if (!data) {
      summarySlot.replaceChildren();
      return;
    }

    const mapName = data.header?.mapName || 'unknown';
    const tickrate = Number(data.header?.tickrate || 64);
    const totalRounds = Number(data.stats?.totalRounds ?? data.rounds?.length ?? 0);
    const ctScore = Number(data.stats?.ctScore ?? 0);
    const tScore = Number(data.stats?.tScore ?? 0);
    const totalKills = Number(data.stats?.totalKills ?? data.kills?.length ?? 0);
    const durationSec = Number(data.stats?.totalDurationSec ?? data.header?.playbackTimeSec ?? 0);

    const banner = el('div', 'csd-summary-banner');
    const main = el('div', 'csd-summary-main');
    const score = el('span', 'csd-summary-score');
    score.append(
      el('span', 'csd-team-ct', `CT ${ctScore}`),
      el('span', 'csd-summary-sep', ':'),
      el('span', 'csd-team-t', `${tScore} T`)
    );
    main.append(
      el('span', 'csd-summary-map', mapName),
      el('span', 'csd-summary-sep', '·'),
      score,
      el('span', 'csd-summary-sep', '·'),
      el('span', '', `${totalRounds} 回合`),
      el('span', 'csd-summary-sep', '·'),
      el('span', '', `${tickrate} tick`)
    );

    const subParts = [];
    if (totalKills > 0) subParts.push(`${totalKills} 击杀`);
    if (durationSec > 0) subParts.push(formatDuration(durationSec));
    const sub = el('span', 'csd-summary-sub', subParts.join(' · '));

    banner.append(main, sub);
    summarySlot.replaceChildren(banner);
  }

  function renderScoreboard() {
    const players = Array.isArray(state.analyzed?.players) ? state.analyzed.players : [];
    if (!players.length) {
      scoreboardSlot.replaceChildren(
        el('div', 'csd-empty', state.analyzing ? '正在解析比赛数据...' : '分析 Demo 后将显示选手记分板')
      );
      return;
    }

    const sorted = [...players].sort(
      (a, b) =>
        (Number(b.kills) || 0) - (Number(a.kills) || 0) ||
        (Number(b.adr) || 0) - (Number(a.adr) || 0)
    );

    const wrap = el('div', 'csd-table-wrap');
    const table = el('table', 'csd-scoreboard');
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const label of ['玩家', '队伍', 'K/D/A', 'HS%', 'ADR', 'KAST', 'MVP']) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.textContent = label;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);

    const tbody = document.createElement('tbody');
    for (const p of sorted) {
      const tr = document.createElement('tr');
      tr.className = 'csd-player-row';
      const isSelected = Boolean(
        state.selectedPlayerSteamId && p.steamId === state.selectedPlayerSteamId
      );
      if (isSelected) tr.classList.add('is-selected');
      tr.tabIndex = 0;
      tr.setAttribute('role', 'button');
      tr.setAttribute('aria-pressed', String(isSelected));
      tr.title = isSelected ? '点击取消筛选' : `筛选 ${p.name} 的高光片段`;

      const togglePlayer = () => {
        if (state.selectedPlayerSteamId === p.steamId) {
          state.selectedPlayerSteamId = null;
          state.selectedPlayerName = null;
        } else {
          state.selectedPlayerSteamId = p.steamId;
          state.selectedPlayerName = p.name || p.steamId;
        }
        renderScoreboard();
        renderHighlightsHeader();
        loadHighlights();
      };
      tr.addEventListener('click', togglePlayer);
      tr.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          togglePlayer();
        }
      });

      const tdName = el('td', '', p.name || p.steamId || '未知');
      tdName.title = p.name || p.steamId || '';

      const tdTeam = document.createElement('td');
      const teamCode = String(p.team || '').toUpperCase();
      const teamClass = teamCode === 'CT' ? 'is-ct' : teamCode === 'T' ? 'is-t' : '';
      tdTeam.appendChild(el('span', `csd-team-tag ${teamClass}`, teamCode || '—'));

      const kda = `${Number(p.kills) || 0}/${Number(p.deaths) || 0}/${Number(p.assists) || 0}`;
      const tdKda = el('td', '', kda);
      const tdHs = el('td', '', formatPct(p.hsPercent, 0));
      const tdAdr = el(
        'td',
        '',
        Number.isFinite(Number(p.adr)) ? Number(p.adr).toFixed(1) : '—'
      );
      const tdKast = el('td', '', formatPct(p.kast, 0));
      const tdMvp = el('td', '', String(Number(p.mvps) || 0));

      tr.append(tdName, tdTeam, tdKda, tdHs, tdAdr, tdKast, tdMvp);
      tbody.appendChild(tr);
    }

    table.append(thead, tbody);
    wrap.appendChild(table);
    scoreboardSlot.replaceChildren(wrap);
  }

  function renderHighlightsHeader() {
    if (state.selectedPlayerSteamId) {
      const chip = el('span', 'csd-player-filter-chip', state.selectedPlayerName || state.selectedPlayerSteamId);
      chip.title = `当前仅显示 ${state.selectedPlayerName || state.selectedPlayerSteamId}`;
      playerChipSlot.replaceChildren(chip);
      clearPlayerBtn.hidden = false;
    } else {
      playerChipSlot.replaceChildren();
      clearPlayerBtn.hidden = true;
    }
  }

  function updateActionButtons() {
    const hasDemo = Boolean(state.demoPath);
    const hasSelectedClips = state.selectedClipIds.size > 0;
    const isJobBusy = Boolean(state.job && ACTIVE_JOB_STATUSES.has(state.job.status));

    previewPlanBtn.disabled = !hasDemo || state.planLoading;
    const planLabel = previewPlanBtn.querySelector('span');
    if (planLabel) {
      planLabel.textContent = state.planLoading
        ? '生成中...'
        : state.planOpen
          ? '收起预览'
          : '预览分镜/命令';
    }

    startRenderBtn.disabled =
      !hasDemo || !hasSelectedClips || isJobBusy || state.startingRender;
    const renderLabel = startRenderBtn.querySelector('span');
    if (renderLabel) {
      renderLabel.textContent = state.startingRender
        ? '提交中...'
        : isJobBusy
          ? '渲染中...'
          : '开始剪辑渲染';
    }

    askAgentBtn.disabled = !hasDemo && !state.analyzed;
    replay2dBtn.disabled = !hasDemo;
    coachReportBtn.disabled = !hasDemo;

    const selectedMontageCount = state.montageSelectedDemoPaths.size;
    montagePreviewBtn.disabled = selectedMontageCount === 0 || state.montagePlanLoading;
    const mPrevLabel = montagePreviewBtn.querySelector('span');
    if (mPrevLabel) {
      mPrevLabel.textContent = state.montagePlanLoading ? '规划中...' : '预览集锦时间线';
    }
    montageRenderBtn.disabled =
      selectedMontageCount === 0 || isJobBusy || state.montageSubmitting || state.startingRender;
    const mRenderLabel = montageRenderBtn.querySelector('span');
    if (mRenderLabel) {
      mRenderLabel.textContent = state.montageSubmitting
        ? '提交中...'
        : isJobBusy
          ? '渲染中...'
          : '一键渲染赛季集锦 MP4';
    }
  }

  function renderMontageSection() {
    const entries = getAllDemoEntries();
    const validPathSet = new Set(entries.map((d) => d.path));
    for (const p of [...state.montageSelectedDemoPaths]) {
      if (!validPathSet.has(p)) state.montageSelectedDemoPaths.delete(p);
    }

    const totalCount = entries.length;
    const selectedCount = state.montageSelectedDemoPaths.size;
    montagePanel.classList.toggle('is-open', state.montageOpen);
    montageBody.hidden = !state.montageOpen;
    montageToggleBtn.setAttribute('aria-expanded', String(state.montageOpen));
    montageCountBadge.textContent = `已选 ${selectedCount}/${totalCount}`;
    montageSelectedCounter.textContent = `已选 ${selectedCount} / ${totalCount} 个 Demo`;

    if (totalCount === 0) {
      montageDemoListSlot.replaceChildren(
        el('div', 'csd-empty', state.demosLoading ? '正在扫描 Demo...' : '暂无可用 Demo（放入 demos/ 或 Steam replays/）')
      );
    } else {
      const list = el('div', 'csd-montage-demo-list');
      for (const d of entries) {
        const checked = state.montageSelectedDemoPaths.has(d.path);
        const row = el('label', `csd-montage-demo-item${checked ? ' is-selected' : ''}`);
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'csd-clip-check';
        cb.checked = checked;
        cb.setAttribute('aria-label', `选择 Demo ${d.fileName || d.name || d.path}`);
        cb.addEventListener('change', () => {
          if (cb.checked) state.montageSelectedDemoPaths.add(d.path);
          else state.montageSelectedDemoPaths.delete(d.path);
          renderMontageSection();
        });

        const src = sourceLabel(d.source);
        const badge = el('span', `csd-source-badge${src.isSteam ? ' is-steam' : ''}`, src.text);
        const nameEl = el('span', 'csd-montage-demo-name csd-mono', d.fileName || d.name || d.path);
        nameEl.title = d.path;

        const metaParts = [];
        if (d.mapName) metaParts.push(d.mapName);
        const sizeBytes = d.size ?? d.sizeBytes ?? 0;
        if (sizeBytes) metaParts.push(formatBytes(sizeBytes));
        const metaEl = el('span', 'csd-montage-demo-meta csd-mono csd-num', metaParts.join(' · '));

        row.append(cb, badge, nameEl, metaEl);
        list.appendChild(row);
      }
      montageDemoListSlot.replaceChildren(list);
    }

    if (state.montagePlanError) {
      montageErrSlot.replaceChildren(el('div', 'csd-notice is-error', state.montagePlanError));
    } else {
      montageErrSlot.replaceChildren();
    }

    if (state.montagePlanLoading) {
      montageTimelineSlot.replaceChildren(el('div', 'csd-empty', '正在跨场次扫描高光并生成时间线...'));
    } else if (state.montagePlan) {
      const plan = state.montagePlan;
      const wrap = el('div', 'csd-montage-plan-wrap');

      const summaryParts = [
        `覆盖 ${plan.demoCount ?? 0} 场 Demo`,
        `精选 ${plan.clipCount ?? 0} 段高光`,
        `总时长 ${formatDuration(plan.totalDurationSec ?? 0)}`,
      ];
      if (Array.isArray(plan.globalKillTimestampsSec) && plan.globalKillTimestampsSec.length > 0) {
        summaryParts.push(`${plan.globalKillTimestampsSec.length} 个卡点击杀`);
      }
      wrap.appendChild(el('div', 'csd-notice is-ok csd-mono csd-num', summaryParts.join(' · ')));

      if (Array.isArray(plan.errors) && plan.errors.length > 0) {
        const errMsg = `已跳过 ${plan.errors.length} 个无法解析的 Demo：${plan.errors
          .slice(0, 3)
          .map((e) => `${String(e.demoPath || '').replace(/^.*[/\\]/, '')}: ${e.error}`)
          .join('；')}`;
        wrap.appendChild(el('div', 'csd-notice is-warn', errMsg));
      }

      const timeline = Array.isArray(plan.timeline) ? plan.timeline : [];
      if (timeline.length === 0) {
        wrap.appendChild(
          el('div', 'csd-empty', '所选 Demo 在当前筛选条件下暂无命中高光，请降低最少击杀或清空玩家筛选')
        );
      } else {
        const tlList = el('div', 'csd-montage-timeline');
        for (const clip of timeline) {
          const item = el('article', 'csd-montage-clip-item');
          const top = el('div', 'csd-montage-clip-top');
          const left = el('div', 'csd-montage-clip-main');
          left.append(
            el('span', 'csd-montage-order csd-mono csd-num', `#${clip.order}`),
            el(
              'span',
              'csd-montage-clip-title',
              `${clip.mapName || 'unknown'} · R${clip.roundNum ?? '?'} · ${clip.playerName || 'Player'} · ${clip.killCount ?? 0}K`
            )
          );
          const rangeText = `${formatDuration(clip.montageStartSec ?? 0)}–${formatDuration(clip.montageEndSec ?? 0)}`;
          const right = el('span', 'csd-montage-clip-time csd-mono csd-num', rangeText);
          right.title = `片段时长 ${formatDuration(clip.durationSec ?? 0)} · 分数 ${clip.score ?? 0}`;
          top.append(left, right);

          const bottom = el('div', 'csd-montage-clip-bottom');
          const demoLabel = el(
            'span',
            'csd-montage-clip-demo csd-mono',
            `${clip.demoName || ''} · ${formatDuration(clip.durationSec ?? 0)}`
          );
          demoLabel.title = clip.demoPath || clip.demoName || '';
          const tagsWrap = el('div', 'csd-clip-tags');
          for (const t of Array.isArray(clip.tags) ? clip.tags : []) {
            const spec = TAG_LABELS[String(t).toUpperCase()];
            if (spec && spec.label === null) continue;
            const label = spec ? spec.label : String(t);
            const tone = spec?.tone || '';
            tagsWrap.appendChild(el('span', `csd-tag ${tone}`.trim(), label));
          }
          bottom.append(demoLabel, tagsWrap);

          item.append(top, bottom);
          tlList.appendChild(item);
        }
        wrap.appendChild(tlList);
      }
      montageTimelineSlot.replaceChildren(wrap);
    } else {
      montageTimelineSlot.replaceChildren();
    }

    updateActionButtons();
  }

  function resolveMontageBgmParams() {
    const choice = String(state.montageBgmChoice || 'compose:auto');
    if (choice === 'none') {
      return { bgm: 'none' };
    }
    if (choice.startsWith('compose:')) {
      return { bgm: 'compose', bgmStyle: choice.slice('compose:'.length) || 'auto' };
    }
    return { bgm: 'compose', bgmStyle: choice };
  }

  async function previewSeasonMontage() {
    if (destroyed || state.montagePlanLoading) return;
    const demoPaths = Array.from(state.montageSelectedDemoPaths);
    if (demoPaths.length === 0) {
      notify('请先勾选至少 1 个 Demo', 'warning');
      return;
    }
    state.montagePlanLoading = true;
    state.montagePlanError = '';
    renderMontageSection();
    try {
      const body = {
        demoPaths,
        minKills: state.montageMinKills,
        maxClips: state.montageMaxClips,
      };
      const cleanPlayer = state.montagePlayer.trim();
      if (cleanPlayer) body.player = cleanPlayer;

      const data = await fetchJson(`${API_BASE}/montage`, {
        method: 'POST',
        body,
      });
      if (destroyed) return;
      state.montagePlan = data?.plan || data;
      notify(
        `集锦规划完成：${state.montagePlan?.clipCount ?? 0} 段高光（${formatDuration(state.montagePlan?.totalDurationSec ?? 0)}）`,
        'success'
      );
    } catch (err) {
      if (!destroyed) {
        state.montagePlanError = `预览集锦失败: ${err.message}`;
        state.montagePlan = null;
        notify(state.montagePlanError, 'error');
      }
    } finally {
      if (!destroyed) {
        state.montagePlanLoading = false;
        renderMontageSection();
      }
    }
  }

  async function startSeasonMontageRender() {
    if (destroyed || state.montageSubmitting || state.startingRender) return;
    const demoPaths = Array.from(state.montageSelectedDemoPaths);
    if (demoPaths.length === 0) {
      notify('请先勾选至少 1 个 Demo', 'warning');
      return;
    }
    state.montageSubmitting = true;
    state.montagePlanError = '';
    renderMontageSection();
    try {
      const { width, height } = normalizeResolution(state.resolution);
      const bgmParams = resolveMontageBgmParams();
      const body = {
        demoPaths,
        minKills: state.montageMinKills,
        maxClips: state.montageMaxClips,
        aspect: state.montageAspect,
        engine: 'radar',
        width,
        height,
        fps: state.fps,
        ...bgmParams,
      };
      const cleanPlayer = state.montagePlayer.trim();
      if (cleanPlayer) body.player = cleanPlayer;

      const data = await fetchJson(`${API_BASE}/montage/render`, {
        method: 'POST',
        body,
      });
      if (destroyed) return;
      const job = data?.job || data;
      stopPolling();
      state.job = job;
      renderJobBar();
      notify(`已提交赛季集锦渲染任务（${demoPaths.length} 个 Demo）`, 'info');
      if (jobSlot.isConnected && typeof jobSlot.scrollIntoView === 'function') {
        jobSlot.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      if (job?.id && ACTIVE_JOB_STATUSES.has(job.status)) {
        schedulePoll(450);
      } else if (job?.status === 'done') {
        await loadOutputs();
      }
    } catch (err) {
      if (!destroyed) {
        state.montagePlanError = `提交赛季集锦渲染失败: ${err.message}`;
        notify(state.montagePlanError, 'error');
      }
    } finally {
      if (!destroyed) {
        state.montageSubmitting = false;
        renderMontageSection();
      }
    }
  }

  let activeReplayHandle = null;

  function teardownReplayAndCoach() {
    if (activeReplayHandle) {
      try { activeReplayHandle.destroy(); } catch {}
      activeReplayHandle = null;
    }
    replaySlot.replaceChildren();
    replay2dBtn.textContent = '2D 战术回放';
    coachSlot.replaceChildren();
    coachReportBtn.textContent = 'AI 教练复盘';
  }

  replay2dBtn.addEventListener('click', async () => {
    if (!state.demoPath) return;
    if (activeReplayHandle) {
      activeReplayHandle.destroy();
      activeReplayHandle = null;
      replaySlot.replaceChildren();
      replay2dBtn.textContent = '2D 战术回放';
      return;
    }
    const firstClip = state.highlights.find((c) => state.selectedClipIds.has(c.id)) || state.highlights[0] || null;
    const loadRoundReplay = async (roundNum, clipBounds = null) => {
      const res = await fetch(`${API_BASE}/replay-data`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          demoPath: state.demoPath,
          roundNum,
          ...(clipBounds?.startTick && clipBounds?.endTick
            ? { startTick: clipBounds.startTick, endTick: clipBounds.endTick }
            : {}),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      return data?.replayData || null;
    };

    const mountRound = async (roundNum, clipBounds = null) => {
      const replayData = await loadRoundReplay(roundNum, clipBounds);
      if (activeReplayHandle) {
        try { activeReplayHandle.destroy(); } catch {}
        activeReplayHandle = null;
      }
      if (!replayData || !Array.isArray(replayData.frames) || !replayData.frames.length) {
        replaySlot.replaceChildren();
        replay2dBtn.textContent = '2D 战术回放';
        showToast(`第 ${roundNum} 回合暂无可用的 2D 回放帧数据`, 'warning', 2600);
        return false;
      }
      const wrapper = el('div', 'cs-replay-shell');
      const totalRounds = Number(state.analyzed?.match?.rounds || state.analyzed?.rounds?.length || 0);
      const roundSet = new Set();
      if (totalRounds > 0) {
        for (let r = 1; r <= Math.min(totalRounds, 60); r += 1) roundSet.add(r);
      }
      for (const h of state.highlights || []) {
        if (Number(h?.roundNum) > 0) roundSet.add(Number(h.roundNum));
      }
      roundSet.add(roundNum);
      const sortedRounds = Array.from(roundSet).sort((a, b) => a - b);

      if (sortedRounds.length > 1) {
        const bar = el('div', 'cs-replay-roundbar');
        const lbl = el('span', 'cs-replay-roundbar-label', '回合');
        const sel = document.createElement('select');
        sel.className = 'csd-select cs-replay-round-select';
        for (const r of sortedRounds) {
          const opt = document.createElement('option');
          opt.value = String(r);
          opt.textContent = `Round ${r}`;
          if (r === roundNum) opt.selected = true;
          sel.appendChild(opt);
        }
        sel.addEventListener('change', async () => {
          const targetRound = Number(sel.value) || 1;
          sel.disabled = true;
          try {
            await mountRound(targetRound, null);
          } catch (err) {
            showToast(`切换回合失败：${err?.message || '未知错误'}`, 'error');
            sel.disabled = false;
          }
        });
        bar.append(lbl, sel);
        wrapper.appendChild(bar);
      }

      const viewerHost = el('div', 'cs-replay-host');
      wrapper.appendChild(viewerHost);
      replaySlot.replaceChildren(wrapper);

      activeReplayHandle = mountCsReplayViewer({
        hostEl: viewerHost,
        replayData,
        onSelectRound: (targetRound) => {
          void mountRound(targetRound, null);
        },
        onSelectClipRange: ({ roundNum: rn, startTick, endTick }) => {
          showToast(`已标记 R${rn} 区间 (tick ${startTick}-${endTick})`, 'success', 2200);
          onAskAgent?.(`请基于当前 Demo (${state.demoPath}) 的第 ${rn} 回合（tick ${startTick} 到 ${endTick}）生成高光剪辑方案。`);
        },
      });
      if (!activeReplayHandle) {
        replaySlot.replaceChildren();
        replay2dBtn.textContent = '2D 战术回放';
        showToast('回放数据为空，无法初始化 2D 视图', 'warning', 2400);
        return false;
      }
      replay2dBtn.textContent = '关闭 2D 回放';
      return true;
    };

    replay2dBtn.disabled = true;
    replay2dBtn.textContent = '加载回放...';
    try {
      await mountRound(firstClip?.roundNum || 1, firstClip);
    } catch (err) {
      showToast(`加载 2D 回放失败：${err?.message || '未知错误'}`, 'error');
      replay2dBtn.textContent = '2D 战术回放';
    } finally {
      replay2dBtn.disabled = false;
    }
  });

  coachReportBtn.addEventListener('click', async () => {
    if (!state.demoPath) return;
    if (coachSlot.childElementCount > 0) {
      coachSlot.replaceChildren();
      coachReportBtn.textContent = 'AI 教练复盘';
      return;
    }
    coachReportBtn.disabled = true;
    coachReportBtn.textContent = '分析中...';
    try {
      const res = await fetch(`${API_BASE}/coach-report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          demoPath: state.demoPath,
          player: state.selectedPlayerSteamId || state.selectedPlayerName || '',
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      const panel = el('div', 'cs-coach-panel');
      const coachHead = el('div', 'cs-coach-head');
      coachHead.appendChild(el('span', 'cs-coach-title', 'AI 教练复盘报告'));
      const htmlContent = typeof data?.report?.html === 'string' && data.report.html.trim()
        ? data.report.html
        : '';
      if (htmlContent) {
        const exportHtmlBtn = el('button', 'csd-btn csd-btn-sm cs-coach-export-btn');
        exportHtmlBtn.type = 'button';
        exportHtmlBtn.append(ICONS.download(11), el('span', '', '导出 HTML'));
        exportHtmlBtn.addEventListener('click', () => {
          const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
          const blobUrl = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = blobUrl;
          const safeBase = (state.selectedPlayerName || 'match').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32);
          link.download = `cs2-coach-${safeBase}.html`;
          document.body.appendChild(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
        });
        coachHead.appendChild(exportHtmlBtn);
      }
      const mdHost = el('div', 'cs-coach-markdown assistant-content');
      mdHost.innerHTML = renderMarkdown(data?.report?.markdown || '暂无复盘数据');
      panel.append(coachHead, mdHost);
      coachSlot.replaceChildren(panel);
      coachReportBtn.textContent = '收起教练复盘';
      showToast('AI 教练复盘已生成', 'success', 1800);
    } catch (err) {
      showToast(`生成教练复盘失败：${err?.message || '未知错误'}`, 'error');
      coachReportBtn.textContent = 'AI 教练复盘';
    } finally {
      coachReportBtn.disabled = false;
    }
  });

  function renderHighlights() {
    renderHighlightsHeader();

    if (state.highlightsError) {
      hlErrSlot.replaceChildren(el('div', 'csd-notice is-error', state.highlightsError));
    } else {
      hlErrSlot.replaceChildren();
    }

    const clips = state.highlights;
    if (!state.analyzed && !state.highlightsLoading) {
      hlToolbarSlot.replaceChildren();
      clipListSlot.replaceChildren(
        el('div', 'csd-empty', '分析 Demo 后将自动检测高光片段')
      );
      updateActionButtons();
      return;
    }

    if (state.highlightsLoading) {
      hlToolbarSlot.replaceChildren();
      clipListSlot.replaceChildren(el('div', 'csd-empty', '正在筛选高光片段...'));
      updateActionButtons();
      return;
    }

    if (!clips.length) {
      hlToolbarSlot.replaceChildren();
      clipListSlot.replaceChildren(
        el('div', 'csd-empty', '当前筛选条件下没有命中高光片段，请降低最少击杀或切换玩家')
      );
      updateActionButtons();
      return;
    }

    const selectedClips = clips.filter((c) => state.selectedClipIds.has(c.id));
    const totalDur = selectedClips.reduce((acc, c) => acc + (Number(c.durationSec) || 0), 0);
    const totalCandidates = state.highlightsSummary?.totalCandidates ?? clips.length;

    const toolbar = el('div', 'csd-clip-toolbar');
    toolbar.appendChild(
      el(
        'span',
        'csd-mono csd-num',
        `已选 ${selectedClips.length}/${clips.length} 段（候选 ${totalCandidates}）· ${formatDuration(totalDur)}`
      )
    );
    const tbActions = el('div', 'csd-clip-toolbar-actions');
    const selectAllBtn = el('button', 'csd-link-btn', '全选');
    selectAllBtn.type = 'button';
    selectAllBtn.addEventListener('click', () => {
      state.selectedClipIds = new Set(clips.map((c) => c.id));
      renderHighlights();
    });
    const clearAllBtn = el('button', 'csd-link-btn', '清空');
    clearAllBtn.type = 'button';
    clearAllBtn.addEventListener('click', () => {
      state.selectedClipIds = new Set();
      renderHighlights();
    });
    tbActions.append(selectAllBtn, el('span', 'csd-summary-sep', '/'), clearAllBtn);
    toolbar.appendChild(tbActions);
    hlToolbarSlot.replaceChildren(toolbar);

    const isJobBusy = Boolean(state.job && ACTIVE_JOB_STATUSES.has(state.job.status));
    const list = el('div', 'csd-clip-list');

    for (const clip of clips) {
      const checked = state.selectedClipIds.has(clip.id);
      const card = el('article', `csd-clip-card${checked ? '' : ' is-unchecked'}`);

      const top = el('div', 'csd-clip-top');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'csd-clip-check';
      checkbox.checked = checked;
      checkbox.setAttribute('aria-label', `包含片段 ${buildClipHeadline(clip)}`);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) state.selectedClipIds.add(clip.id);
        else state.selectedClipIds.delete(clip.id);
        card.classList.toggle('is-unchecked', !checkbox.checked);
        renderHighlights();
      });

      const info = el('div', 'csd-clip-info');
      const headline = buildClipHeadline(clip);
      const titleLine = el(
        'div',
        'csd-clip-title csd-num',
        `${headline} · ${formatDuration(clip.durationSec)} · 分数 ${clip.score ?? 0}`
      );
      const subParts = [];
      if (clip.team) subParts.push(clip.team);
      if (Array.isArray(clip.segments) && clip.segments.length > 1) {
        subParts.push(`分 ${clip.segments.length} 段（保留全部击杀）`);
      }
      if (Number.isFinite(Number(clip.startTick)) && Number.isFinite(Number(clip.endTick))) {
        subParts.push(`tick ${clip.startTick}–${clip.endTick}`);
      }
      if (clip.subtitle) subParts.push(clip.subtitle);
      const subLine = el('div', 'csd-clip-sub', subParts.join(' · '));
      subLine.title = subParts.join(' · ');

      info.append(titleLine, subLine);
      top.append(checkbox, info);

      const bottom = el('div', 'csd-clip-bottom');
      const tagsWrap = el('div', 'csd-clip-tags');
      const rawTags = Array.isArray(clip.tags) ? clip.tags : [];
      for (const t of rawTags) {
        const spec = TAG_LABELS[String(t).toUpperCase()];
        if (spec && spec.label === null) continue;
        const label = spec ? spec.label : String(t);
        const tone = spec?.tone || '';
        tagsWrap.appendChild(el('span', `csd-tag ${tone}`.trim(), label));
      }

      const singleBtn = el('button', 'csd-btn csd-btn-sm');
      singleBtn.type = 'button';
      singleBtn.disabled = isJobBusy || state.startingRender;
      singleBtn.append(ICONS.play(10), el('span', '', '单段渲染'));
      singleBtn.addEventListener('click', () => {
        startRenderJob([clip.id], { singleClip: clip });
      });

      bottom.append(tagsWrap, singleBtn);
      card.append(top, bottom);
      list.appendChild(card);
    }

    clipListSlot.replaceChildren(list);
    updateActionButtons();
  }

  function buildPlanSummaryText(plan) {
    const segs = Array.isArray(plan?.storyboard?.segments)
      ? plan.storyboard.segments
      : Array.isArray(plan?.clips)
        ? plan.clips
        : Array.isArray(plan?.plan?.clips)
          ? plan.plan.clips
          : [];
    if (!segs.length) return '无匹配片段。';
    return segs
      .map((s, idx) => {
        const order = s.order ?? idx + 1;
        const name = s.title || `R${s.roundNum ?? '?'} · ${s.playerName || 'Player'}`;
        const dur = formatDuration(s.durationSec ?? 0);
        const ticks =
          Number.isFinite(Number(s.startTick)) && Number.isFinite(Number(s.endTick))
            ? `${s.startTick}..${s.endTick}`
            : '';
        const tl =
          Number.isFinite(Number(s.timelineStartSec)) && Number.isFinite(Number(s.timelineEndSec))
            ? ` [${formatDuration(s.timelineStartSec)}–${formatDuration(s.timelineEndSec)}]`
            : '';
        const subParts = Array.isArray(s.subSegments) && s.subSegments.length > 1
          ? ` [${s.subSegments.length} 段]`
          : '';
        return `#${order} ${name}${subParts} (${dur}${ticks ? `, tick ${ticks}` : ''})${tl}`;
      })
      .join('\n');
  }

  function extractHlaePreviewEntries(plan) {
    const candidates = [];
    if (Array.isArray(plan?.hlaePlan)) {
      candidates.push(...plan.hlaePlan);
    } else if (plan?.hlaePlan && typeof plan.hlaePlan === 'object') {
      if (Array.isArray(plan.hlaePlan.clips)) candidates.push(...plan.hlaePlan.clips);
      else candidates.push(plan.hlaePlan);
    } else if (Array.isArray(plan?.hlae)) {
      candidates.push(...plan.hlae);
    } else if (plan?.hlae && typeof plan.hlae === 'object') {
      if (Array.isArray(plan.hlae.clips)) candidates.push(...plan.hlae.clips);
      else candidates.push(plan.hlae);
    } else if (Array.isArray(plan?.hlaePlans)) {
      candidates.push(...plan.hlaePlans);
    } else if (plan?.cfgText || plan?.commandsXml || plan?.launchCommand || plan?.commandPreview) {
      candidates.push(plan);
    } else if (plan?.plan?.cfgText || plan?.plan?.commandsXml || plan?.plan?.launchCommand) {
      candidates.push(plan.plan);
    }
    return candidates.filter(
      (x) => x && (x.cfgText || x.commandsXml || x.launchCommand || x.commandPreview)
    );
  }

  function renderPlanPanel() {
    if (!state.planOpen) {
      planSlot.replaceChildren();
      updateActionButtons();
      return;
    }

    const panel = el('div', 'csd-plan-panel');
    const head = el('div', 'csd-plan-head');
    head.appendChild(
      el(
        'span',
        'csd-plan-title',
        `分镜 / 命令预览（${state.engine === 'hlae' ? 'HLAE 3D · dry-run' : '2D 雷达 · dry-run'}）`
      )
    );
    const headActions = el('div', 'csd-plan-head-actions');
    const closeBtn = el('button', 'csd-icon-btn');
    closeBtn.type = 'button';
    closeBtn.title = '收起预览';
    closeBtn.setAttribute('aria-label', '收起预览');
    closeBtn.appendChild(ICONS.close(12));
    closeBtn.addEventListener('click', () => {
      state.planOpen = false;
      renderPlanPanel();
    });
    headActions.appendChild(closeBtn);
    head.appendChild(headActions);

    const body = el('div', 'csd-plan-body');

    if (state.planLoading) {
      body.appendChild(el('div', 'csd-empty', '正在生成 dry-run 分镜与命令预览...'));
    } else if (state.planError) {
      body.appendChild(el('div', 'csd-notice is-error', state.planError));
    } else if (state.planData) {
      const plan = state.planData;
      const storyboardText = buildPlanSummaryText(plan);
      if (plan.bgm && plan.bgm.mode !== 'none') {
        const bgmDetails = [
          plan.bgm.name || plan.bgm.id || (plan.bgm.mode === 'compose' ? 'AI 原创编曲' : ''),
          plan.bgm.style ? `风格 ${plan.bgm.style}` : '',
          plan.bgm.bpm ? `${plan.bgm.bpm} BPM` : '',
          plan.bgm.key ? `${plan.bgm.key} 调` : '',
          `音量 ${Math.round((plan.bgm.volume ?? state.bgmVolume) * 100)}%`,
          plan.bgm.ducking ? '自动闪避' : '',
        ].filter(Boolean);
        body.appendChild(
          el(
            'div',
            'csd-notice is-ok',
            `配乐计划：${bgmDetails.join(' · ')}`
          )
        );
      }

      const sbBlock = el('div');
      const sbHead = el('div', 'csd-plan-block-head');
      sbHead.appendChild(el('span', '', '分镜清单 (Storyboard)'));
      const copySbBtn = el('button', 'csd-btn csd-btn-sm csd-btn-ghost');
      copySbBtn.type = 'button';
      copySbBtn.append(ICONS.copy(11), el('span', '', '复制'));
      copySbBtn.addEventListener('click', () => copyText(storyboardText, '已复制分镜清单'));
      sbHead.appendChild(copySbBtn);
      sbBlock.append(sbHead, el('pre', 'csd-mono-pre', storyboardText));
      body.appendChild(sbBlock);

      const hlaeEntries = extractHlaePreviewEntries(plan);
      if (hlaeEntries.length > 0) {
        const first = hlaeEntries[0];
        const insecureOk =
          first.safetyCheck?.insecureFlagPresent !== false &&
          String(first.launchCommand || first.commandPreview || '').includes('-insecure');
        if (insecureOk) {
          const sandboxNote = first.safetyCheck?.sandboxedUserCfg
            ? '，已隔离 USRLOCALCSGO 配置目录'
            : '';
          body.appendChild(
            el(
              'div',
              'csd-notice is-ok',
              `VAC 安全校验通过：启动参数已强制包含 -insecure${sandboxNote}（未实际启动 CS2）`
            )
          );
        } else if (Array.isArray(first.safetyNotes) && first.safetyNotes.length) {
          body.appendChild(el('div', 'csd-notice is-warn', first.safetyNotes.join('；')));
        }

        const cmdText = String(first.launchCommand || first.commandPreview || '').trim();
        if (cmdText) {
          const cmdBlock = el('div');
          const cmdHead = el('div', 'csd-plan-block-head');
          cmdHead.appendChild(el('span', '', 'HLAE 启动命令 (-insecure)'));
          const copyCmdBtn = el('button', 'csd-btn csd-btn-sm csd-btn-ghost');
          copyCmdBtn.type = 'button';
          copyCmdBtn.append(ICONS.copy(11), el('span', '', '复制'));
          copyCmdBtn.addEventListener('click', () => copyText(cmdText, '已复制启动命令'));
          cmdHead.appendChild(copyCmdBtn);
          cmdBlock.append(cmdHead, el('pre', 'csd-mono-pre is-wrap', cmdText));
          body.appendChild(cmdBlock);
        }

        const cfgText = String(first.cfgText || '').trim();
        if (cfgText) {
          const cfgBlock = el('div');
          const cfgHead = el('div', 'csd-plan-block-head');
          const cfgLabel = first.cfgFileName ? `.cfg 脚本 (${first.cfgFileName})` : 'HLAE .cfg 脚本预览';
          cfgHead.appendChild(el('span', '', cfgLabel));
          const copyCfgBtn = el('button', 'csd-btn csd-btn-sm csd-btn-ghost');
          copyCfgBtn.type = 'button';
          copyCfgBtn.append(ICONS.copy(11), el('span', '', '复制'));
          copyCfgBtn.addEventListener('click', () => copyText(cfgText, '已复制 .cfg 脚本'));
          cfgHead.appendChild(copyCfgBtn);
          cfgBlock.append(cfgHead, el('pre', 'csd-mono-pre', cfgText));
          body.appendChild(cfgBlock);
        }

        const xmlText = String(first.commandsXml || '').trim();
        if (xmlText) {
          const xmlBlock = el('div');
          const xmlHead = el('div', 'csd-plan-block-head');
          xmlHead.appendChild(el('span', '', 'mirv_cmd XML 调度脚本'));
          const copyXmlBtn = el('button', 'csd-btn csd-btn-sm csd-btn-ghost');
          copyXmlBtn.type = 'button';
          copyXmlBtn.append(ICONS.copy(11), el('span', '', '复制'));
          copyXmlBtn.addEventListener('click', () => copyText(xmlText, '已复制 mirv_cmd XML'));
          xmlHead.appendChild(copyXmlBtn);
          xmlBlock.append(xmlHead, el('pre', 'csd-mono-pre', xmlText));
          body.appendChild(xmlBlock);
        }

        if (hlaeEntries.length > 1) {
          body.appendChild(
            el('div', 'csd-section-meta', `共 ${hlaeEntries.length} 段 HLAE 命令，此处预览第 1 段`)
          );
        }
      } else if (plan.storyboard) {
        const jsonToggleWrap = el('details');
        const summaryEl = el('summary', 'csd-section-meta', '展开 Storyboard JSON');
        summaryEl.style.cursor = 'pointer';
        jsonToggleWrap.append(
          summaryEl,
          el('pre', 'csd-mono-pre', JSON.stringify(plan.storyboard, null, 2))
        );
        body.appendChild(jsonToggleWrap);
      }
    } else {
      body.appendChild(el('div', 'csd-empty', '点击“预览分镜/命令”生成 dry-run 预览'));
    }

    panel.append(head, body);
    planSlot.replaceChildren(panel);
    updateActionButtons();
  }

  function renderJobBar() {
    const job = state.job;
    if (!job) {
      jobSlot.replaceChildren();
      updateActionButtons();
      return;
    }

    const status = String(job.status || 'queued');
    const isRunning = ACTIVE_JOB_STATUSES.has(status);
    const rawPct = Number(job.progress ?? (status === 'done' ? 100 : 0));
    const pct = Math.max(0, Math.min(100, rawPct > 0 && rawPct < 1 ? rawPct * 100 : rawPct));

    const bar = el('div', `csd-job-bar is-${status}`);
    const head = el('div', 'csd-job-head');
    const statusGroup = el('div', 'csd-job-status');
    statusGroup.appendChild(el('span', 'csd-job-dot'));
    const isMontageJob = job.kind === 'montage' || String(job.demoName || '').startsWith('Season Montage');
    const engineTag = isMontageJob
      ? '赛季集锦'
      : job.engine === 'hlae'
        ? 'HLAE 3D'
        : '2D 雷达';
    const stageText = el(
      'span',
      'csd-job-stage-text',
      `${stageLabel(job.stage, status)} · ${engineTag}`
    );
    statusGroup.appendChild(stageText);

    const right = el('div', 'csd-job-right');
    right.appendChild(el('span', 'csd-job-pct', `${Math.round(pct)}%`));
    if (isRunning) {
      const cancelBtn = el('button', 'csd-btn csd-btn-sm csd-btn-danger', '取消');
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => cancelCurrentJob());
      right.appendChild(cancelBtn);
    } else {
      if ((status === 'interrupted' || Boolean(job.canResume)) && job.id) {
        const resumeLabel = state.resumingJob
          ? '恢复中...'
          : status === 'interrupted'
            ? '继续渲染'
            : '重试';
        const resumeBtn = el('button', 'csd-btn csd-btn-sm csd-btn-primary', resumeLabel);
        resumeBtn.type = 'button';
        resumeBtn.disabled = state.resumingJob || state.clearingJobs || state.startingRender;
        resumeBtn.addEventListener('click', () => resumeJob(job.id));
        right.appendChild(resumeBtn);
      }
      if (TERMINAL_JOB_STATUSES.has(status)) {
        const clearBtn = el(
          'button',
          'csd-btn csd-btn-sm csd-btn-ghost',
          state.clearingJobs ? '清除中...' : '清除记录'
        );
        clearBtn.type = 'button';
        clearBtn.disabled = state.clearingJobs || state.resumingJob;
        clearBtn.title = '清除已结束的任务记录';
        clearBtn.addEventListener('click', () => clearJobHistory());
        right.appendChild(clearBtn);
      }
      const dismissBtn = el('button', 'csd-icon-btn');
      dismissBtn.type = 'button';
      dismissBtn.title = '关闭状态栏';
      dismissBtn.setAttribute('aria-label', '关闭状态栏');
      dismissBtn.appendChild(ICONS.close(11));
      dismissBtn.addEventListener('click', () => {
        stopPolling();
        state.job = null;
        renderJobBar();
      });
      right.appendChild(dismissBtn);
    }

    head.append(statusGroup, right);

    const track = el('div', 'csd-progress-track');
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', String(Math.round(pct)));
    const fill = el('div', 'csd-progress-fill');
    fill.style.width = `${pct.toFixed(1)}%`;
    track.appendChild(fill);

    bar.append(head, track);
    const detailMsg = job.error || job.message || '';
    if (detailMsg) {
      const msgEl = el('div', 'csd-job-msg', String(detailMsg));
      msgEl.title = String(detailMsg);
      bar.appendChild(msgEl);
    }

    jobSlot.replaceChildren(bar);
    updateActionButtons();
  }

  function formatOutputInfoLine(item) {
    const parts = [];
    if (item.size) parts.push(formatBytes(item.size));
    const sb = item.storyboard;
    const dur = Number(item.probe?.durationSec ?? sb?.summary?.totalDurationSec ?? 0);
    if (dur > 0) parts.push(formatDuration(dur));
    if (sb?.demo?.mapName) parts.push(sb.demo.mapName);
    const segCount = sb?.summary?.selectedCount ?? sb?.segments?.length;
    if (segCount) parts.push(`${segCount} 段`);
    const v = item.probe?.video;
    if (v?.width && v?.height) parts.push(`${v.width}×${v.height}`);
    if (item.mtimeMs) parts.push(formatTimestamp(item.mtimeMs));
    return parts.join(' · ') || 'MP4 成片';
  }

  function renderOutputs() {
    outputsRefreshBtn.classList.toggle('is-spinning', state.outputsLoading);
    outputsRefreshBtn.disabled = state.outputsLoading;
    outputsCountMeta.textContent = state.outputs.length ? `${state.outputs.length} 个` : '';

    if (state.outputsError) {
      outputsErrSlot.replaceChildren(el('div', 'csd-notice is-error', state.outputsError));
    } else {
      outputsErrSlot.replaceChildren();
    }

    if (!state.outputs.length) {
      state.activeOutputName = '';
      if (activeVideoSrc) {
        videoEl.pause();
        videoEl.removeAttribute('src');
        videoEl.removeAttribute('poster');
        videoEl.load();
        activeVideoSrc = '';
      }
      playerSlot.replaceChildren();
      outputsListSlot.replaceChildren(
        el('div', 'csd-empty', state.outputsLoading ? '正在读取成片列表...' : '暂无渲染成片，选择高光后点击“开始剪辑渲染”')
      );
      updateBgmApplyButton();
      return;
    }

    let active = state.outputs.find((o) => o.name === state.activeOutputName) || state.outputs[0];
    if (active && active.name !== state.activeOutputName) {
      state.activeOutputName = active.name;
    }

    if (active) {
      const mediaUrl = safeRelativeMediaUrl(active.url, active.name);
      const thumbUrl = active.thumbnailUrl
        ? safeRelativeMediaUrl(active.thumbnailUrl, '')
        : '';

      if (mediaUrl && activeVideoSrc !== mediaUrl) {
        activeVideoSrc = mediaUrl;
        videoEl.src = mediaUrl;
        if (thumbUrl) videoEl.poster = thumbUrl;
        else videoEl.removeAttribute('poster');
      } else if (!mediaUrl && activeVideoSrc) {
        videoEl.pause();
        videoEl.removeAttribute('src');
        activeVideoSrc = '';
      }

      playerNameEl.textContent = active.name;
      playerNameEl.title = active.name;
      const infoLine = formatOutputInfoLine(active);
      playerMetaEl.textContent = infoLine;
      playerMetaEl.title = infoLine;

      if (mediaUrl) {
        playerDlLink.href = mediaUrl;
        playerDlLink.setAttribute('download', active.name);
        playerDlLink.hidden = false;
      } else {
        playerDlLink.hidden = true;
      }

      if (!playerCard.isConnected || playerSlot.firstChild !== playerCard) {
        playerSlot.replaceChildren(playerCard);
      }
    }

    const list = el('div', 'csd-output-list');
    for (const item of state.outputs) {
      const isActive = active && item.name === active.name;
      const mediaUrl = safeRelativeMediaUrl(item.url, item.name);
      const thumbUrl = item.thumbnailUrl ? safeRelativeMediaUrl(item.thumbnailUrl, '') : '';

      const row = el('div', `csd-output-item${isActive ? ' is-active' : ''}`);
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.setAttribute('aria-pressed', String(Boolean(isActive)));
      row.title = `播放 ${item.name}`;

      const selectOutput = () => {
        state.activeOutputName = item.name;
        renderOutputs();
      };
      row.addEventListener('click', selectOutput);
      row.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          selectOutput();
        }
      });

      const thumbWrap = el('div', 'csd-output-thumb-wrap');
      if (thumbUrl) {
        const img = document.createElement('img');
        img.className = 'csd-output-thumb';
        img.src = thumbUrl;
        img.alt = item.name;
        img.loading = 'lazy';
        img.addEventListener('error', () => {
          thumbWrap.replaceChildren(ICONS.film(16));
        });
        thumbWrap.appendChild(img);
      } else {
        thumbWrap.appendChild(ICONS.film(16));
      }

      const info = el('div', 'csd-output-info');
      info.append(
        el('div', 'csd-output-name', item.name),
        el('div', 'csd-output-meta', formatOutputInfoLine(item))
      );

      const actions = el('div', 'csd-output-actions');
      if (mediaUrl) {
        const dl = el('a', 'csd-dl-link');
        dl.href = mediaUrl;
        dl.setAttribute('download', item.name);
        dl.title = `下载 ${item.name}`;
        dl.append(ICONS.download(11), el('span', '', '下载'));
        dl.addEventListener('click', (ev) => ev.stopPropagation());
        actions.appendChild(dl);
      }

      row.append(thumbWrap, info, actions);
      list.appendChild(row);
    }

    outputsListSlot.replaceChildren(list);
    updateBgmApplyButton();
  }

  // --- Network Actions ---

  async function loadEnv(forceRefresh = false) {
    if (destroyed) return;
    state.envLoading = true;
    renderEnvBar();
    try {
      const qs = forceRefresh ? '?refresh=1' : '';
      const data = await fetchJson(`${API_BASE}/env${qs}`);
      if (destroyed) return;
      state.env = normalizeEnvPayload(data);
    } catch (err) {
      if (!destroyed) notify(`检测环境失败: ${err.message}`, 'error');
    } finally {
      if (!destroyed) {
        state.envLoading = false;
        renderEnvBar();
      }
    }
  }

  async function loadDemos() {
    if (destroyed) return;
    state.demosLoading = true;
    renderDemoPicker();
    try {
      const data = await fetchJson(`${API_BASE}/demos`);
      if (destroyed) return;
      const list = Array.isArray(data?.demos) ? data.demos : Array.isArray(data) ? data : [];
      state.demos = list;
      if (!state.demoPath && list.length > 0) {
        state.demoPath = list[0].path;
      }
      if (!state.montageSelectionInit && list.length > 0) {
        state.montageSelectionInit = true;
        for (const d of list.slice(0, 6)) {
          if (d?.path) state.montageSelectedDemoPaths.add(d.path);
        }
      }
    } catch (err) {
      if (!destroyed) notify(`读取 Demo 列表失败: ${err.message}`, 'error');
    } finally {
      if (!destroyed) {
        state.demosLoading = false;
        renderDemoPicker();
        renderMontageSection();
        updateActionButtons();
      }
    }
  }

  async function analyzeDemo(forceRefresh = false) {
    if (destroyed || !state.demoPath) return;
    const seq = ++analyzeSeq;
    state.analyzing = true;
    state.analyzeError = '';
    renderDemoPicker();
    renderAnalyzeErrorAndSummary();
    try {
      const data = await fetchJson(`${API_BASE}/analyze`, {
        method: 'POST',
        body: { demoPath: state.demoPath, forceRefresh },
      });
      if (destroyed || seq !== analyzeSeq) return;
      state.analyzed = normalizeAnalyzePayload(data);
      state.selectedPlayerSteamId = null;
      state.selectedPlayerName = null;
      renderAnalyzeErrorAndSummary();
      renderScoreboard();
      await loadHighlights();
    } catch (err) {
      if (destroyed || seq !== analyzeSeq) return;
      state.analyzeError = `分析失败: ${err.message}`;
      renderAnalyzeErrorAndSummary();
    } finally {
      if (!destroyed && seq === analyzeSeq) {
        state.analyzing = false;
        renderDemoPicker();
        updateActionButtons();
      }
    }
  }

  async function loadHighlights() {
    if (destroyed || !state.demoPath) return;
    const seq = ++highlightsSeq;
    state.highlightsLoading = true;
    state.highlightsError = '';
    renderHighlights();
    try {
      const body = {
        demoPath: state.demoPath,
        minKills: state.minKills,
        maxClips: state.maxClips,
      };
      if (Array.isArray(state.types) && state.types.length > 0) body.types = state.types;
      if (state.selectedPlayerSteamId) body.player = state.selectedPlayerSteamId;
      const data = await fetchJson(`${API_BASE}/highlights`, {
        method: 'POST',
        body,
      });
      if (destroyed || seq !== highlightsSeq) return;
      const clips = Array.isArray(data?.clips) ? data.clips : [];
      state.highlights = clips;
      state.highlightsSummary = data?.summary || null;
      state.selectedClipIds = new Set(clips.map((c) => c.id));
    } catch (err) {
      if (destroyed || seq !== highlightsSeq) return;
      state.highlightsError = `加载高光失败: ${err.message}`;
      state.highlights = [];
      state.selectedClipIds = new Set();
    } finally {
      if (!destroyed && seq === highlightsSeq) {
        state.highlightsLoading = false;
        renderHighlights();
      }
    }
  }

  async function loadPlanPreview(forceOpen = true) {
    if (destroyed || !state.demoPath) return;
    if (forceOpen) state.planOpen = true;
    const seq = ++planSeq;
    state.planLoading = true;
    state.planError = '';
    renderPlanPanel();
    try {
      const { width, height } = normalizeResolution(state.resolution);
      const body = {
        demoPath: state.demoPath,
        engine: state.engine,
        minKills: state.minKills,
        maxClips: state.maxClips,
        width,
        height,
        fps: state.fps,
        bgm: state.bgm,
        bgmVolume: state.bgmVolume,
        bgmDucking: state.bgmDucking,
      };
      if (state.bgm === 'compose') {
        body.bgmStyle = state.bgmStyle;
        body.bgmBpm = clampBpm(state.bgmBpm);
        body.bgmKey = state.bgmKey;
      }
      if (Array.isArray(state.types) && state.types.length > 0) body.types = state.types;
      if (state.selectedPlayerSteamId) body.player = state.selectedPlayerSteamId;
      if (state.selectedClipIds.size > 0) {
        body.clipIds = Array.from(state.selectedClipIds);
      } else if (state.highlights.length > 0) {
        state.planError = '请至少勾选 1 段高光片段后再预览分镜';
        state.planLoading = false;
        renderPlanPanel();
        return;
      }
      const data = await fetchJson(`${API_BASE}/plan`, {
        method: 'POST',
        body,
      });
      if (destroyed || seq !== planSeq) return;
      state.planData = data;
    } catch (err) {
      if (destroyed || seq !== planSeq) return;
      state.planError = `生成预览失败: ${err.message}`;
    } finally {
      if (!destroyed && seq === planSeq) {
        state.planLoading = false;
        renderPlanPanel();
      }
    }
  }

  function stopPolling() {
    pollSeq += 1;
    if (pollAbort) {
      try {
        pollAbort.abort();
      } catch {
        // Ignore abort errors.
      }
      pollAbort = null;
    }
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function shouldPoll() {
    return (
      !destroyed &&
      container.isConnected &&
      !document.hidden &&
      state.job &&
      ACTIVE_JOB_STATUSES.has(state.job.status)
    );
  }

  function schedulePoll(delayMs = POLL_INTERVAL_MS) {
    stopPolling();
    if (!shouldPoll()) return;
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      await pollActiveJob();
    }, delayMs);
  }

  async function pollActiveJob() {
    if (!shouldPoll() || !state.job?.id) return;
    if (pollAbort) {
      try {
        pollAbort.abort();
      } catch {
        // Ignore abort errors.
      }
    }
    const jobId = state.job.id;
    const seq = ++pollSeq;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    pollAbort = ac;
    try {
      const data = await fetchJson(`${API_BASE}/jobs/${encodeURIComponent(jobId)}`, {
        signal: ac?.signal,
      });
      if (destroyed || seq !== pollSeq || state.job?.id !== jobId) return;
      pollAbort = null;
      const nextJob = data?.job || data;
      if (!nextJob || typeof nextJob !== 'object') return;
      const prevStatus = state.job?.status;
      state.job = nextJob;
      renderJobBar();

      if (TERMINAL_JOB_STATUSES.has(nextJob.status)) {
        stopPolling();
        if (nextJob.status === 'done' && prevStatus !== 'done') {
          notify('高光视频渲染完成', 'success');
          if (nextJob.outputPath) {
            const outName = String(nextJob.outputPath).replace(/^.*[/\\]/, '');
            if (outName) state.activeOutputName = outName;
          }
          await loadOutputs();
        } else if (nextJob.status === 'error' && prevStatus !== 'error') {
          notify(`渲染失败: ${nextJob.error || '未知错误'}`, 'error');
        }
        return;
      }
      schedulePoll();
    } catch (err) {
      if (seq === pollSeq) pollAbort = null;
      if (err?.name === 'AbortError' || seq !== pollSeq) return;
      if (shouldPoll()) {
        schedulePoll(POLL_INTERVAL_MS * 2);
      } else {
        stopPolling();
      }
    }
  }

  async function syncRunningJobs() {
    if (destroyed) return;
    if (state.job && ACTIVE_JOB_STATUSES.has(state.job.status)) return;
    if (pollAbort) {
      try {
        pollAbort.abort();
      } catch {
        // Ignore abort errors.
      }
    }
    const seq = ++pollSeq;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    pollAbort = ac;
    try {
      const data = await fetchJson(`${API_BASE}/jobs`, { signal: ac?.signal });
      if (destroyed || seq !== pollSeq) return;
      pollAbort = null;
      const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
      const active = jobs.find((j) => ACTIVE_JOB_STATUSES.has(j?.status));
      if (active) {
        state.job = active;
        renderJobBar();
        schedulePoll(400);
      } else if (!state.job && jobs.length > 0) {
        const latest = jobs[0];
        if (latest?.status === 'interrupted' && latest?.canResume) {
          state.job = latest;
        }
        renderJobBar();
      }
    } catch {
      if (seq === pollSeq) pollAbort = null;
      // Ignore transient job list errors or aborts on startup.
    }
  }

  async function startRenderJob(clipIds, { singleClip } = {}) {
    if (destroyed || !state.demoPath || state.startingRender) return;
    if (!Array.isArray(clipIds) || clipIds.length === 0) {
      notify('请至少勾选 1 段高光片段', 'warning');
      return;
    }

    state.startingRender = true;
    renderHighlights();
    try {
      const { width, height } = normalizeResolution(state.resolution);
      const body = {
        demoPath: state.demoPath,
        engine: state.engine,
        minKills: singleClip ? Math.max(1, state.minKills) : state.minKills,
        maxClips: singleClip ? Math.max(state.maxClips, 12) : state.maxClips,
        width,
        height,
        fps: state.fps,
        bgm: state.bgm,
        bgmVolume: state.bgmVolume,
        bgmDucking: state.bgmDucking,
        clipIds,
      };
      if (state.bgm === 'compose') {
        body.bgmStyle = state.bgmStyle;
        body.bgmBpm = clampBpm(state.bgmBpm);
        body.bgmKey = state.bgmKey;
      }
      if (singleClip && Array.isArray(singleClip.segments) && singleClip.segments.length > 1) {
        body.splitGapSec = 12;
      }
      if (Array.isArray(state.types) && state.types.length > 0) {
        body.types = state.types;
      }
      if (singleClip?.playerSteamId) {
        body.player = singleClip.playerSteamId;
      } else if (state.selectedPlayerSteamId) {
        body.player = state.selectedPlayerSteamId;
      }

      const data = await fetchJson(`${API_BASE}/render`, {
        method: 'POST',
        body,
      });
      if (destroyed) return;
      const job = data?.job || data;
      stopPolling();
      state.job = job;
      renderJobBar();
      notify(
        singleClip ? `已提交单段渲染 (${buildClipHeadline(singleClip)})` : `已提交剪辑任务（${clipIds.length} 段）`,
        'info'
      );
      if (job?.id && ACTIVE_JOB_STATUSES.has(job.status)) {
        schedulePoll(450);
      } else if (job?.status === 'done') {
        await loadOutputs();
      }
    } catch (err) {
      if (!destroyed) notify(`提交渲染失败: ${err.message}`, 'error');
    } finally {
      if (!destroyed) {
        state.startingRender = false;
        renderHighlights();
      }
    }
  }

  async function cancelCurrentJob() {
    if (!state.job?.id) return;
    const jobId = state.job.id;
    try {
      const data = await fetchJson(`${API_BASE}/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
      });
      if (destroyed) return;
      stopPolling();
      state.job = data?.job || { ...state.job, status: 'cancelled', stage: 'cancelled' };
      renderJobBar();
      notify('已取消渲染任务', 'info');
    } catch (err) {
      if (!destroyed) notify(`取消失败: ${err.message}`, 'error');
    }
  }

  async function resumeJob(jobId) {
    if (destroyed || !jobId || state.resumingJob || state.clearingJobs) return;
    state.resumingJob = true;
    renderJobBar();
    try {
      const data = await resumeCsDemoJob(jobId);
      if (destroyed) return;
      const nextJob = data?.job || data;
      stopPolling();
      state.job = nextJob;
      notify('已恢复渲染任务', 'info');
      if (nextJob?.id && ACTIVE_JOB_STATUSES.has(nextJob.status)) {
        schedulePoll(450);
      } else if (nextJob?.status === 'done') {
        await loadOutputs();
      }
    } catch (err) {
      if (!destroyed) notify(`恢复渲染失败: ${err.message}`, 'error');
    } finally {
      if (!destroyed) {
        state.resumingJob = false;
        renderJobBar();
      }
    }
  }

  async function clearJobHistory() {
    if (destroyed || state.clearingJobs || state.resumingJob) return;
    state.clearingJobs = true;
    renderJobBar();
    try {
      const data = await clearCsDemoJobs();
      if (destroyed) return;
      if (!ACTIVE_JOB_STATUSES.has(state.job?.status)) {
        stopPolling();
        state.job = null;
      }
      const removed = Number(data?.removed ?? 0);
      notify(removed > 0 ? `已清除 ${removed} 条任务记录` : '已清除任务记录', 'success');
    } catch (err) {
      if (!destroyed) notify(`清除记录失败: ${err.message}`, 'error');
    } finally {
      if (!destroyed) {
        state.clearingJobs = false;
        renderJobBar();
      }
    }
  }

  async function loadOutputs() {
    if (destroyed) return;
    state.outputsLoading = true;
    state.outputsError = '';
    renderOutputs();
    try {
      const data = await fetchJson(`${API_BASE}/outputs`);
      if (destroyed) return;
      const list = Array.isArray(data?.outputs) ? data.outputs : Array.isArray(data) ? data : [];
      state.outputs = list;
    } catch (err) {
      if (!destroyed) {
        state.outputsError = `读取成片库失败: ${err.message}`;
      }
    } finally {
      if (!destroyed) {
        state.outputsLoading = false;
        renderOutputs();
      }
    }
  }

  function renderTierChips() {
    const isAll = state.minKills === 1 && state.types.length === 0;
    const is4k5k = state.minKills === 4 && (!state.types.length || state.types.includes('4K'));
    const is5k = state.minKills === 5 || (state.types.length > 0 && state.types.every((t) => t === '5K' || t === 'ACE'));
    tierAllBtn.classList.toggle('is-active', isAll);
    tier4k5kBtn.classList.toggle('is-active', is4k5k && !is5k);
    tier5kBtn.classList.toggle('is-active', is5k);
    tierAllBtn.setAttribute('aria-pressed', String(isAll));
    tier4k5kBtn.setAttribute('aria-pressed', String(is4k5k && !is5k));
    tier5kBtn.setAttribute('aria-pressed', String(is5k));
  }

  function getComposeStyles() {
    return state.bgmComposeStyles.length > 0
      ? state.bgmComposeStyles
      : FALLBACK_COMPOSE_STYLES;
  }

  function updateBgmApplyButton() {
    const canApply = Boolean(
      state.activeOutputName &&
      state.bgm !== 'none' &&
      !state.bgmApplying &&
      !state.bgmComposing
    );
    bgmApplyBtn.disabled = !canApply;
    const label = bgmApplyBtn.querySelector('span');
    if (label) label.textContent = state.bgmApplying ? '配乐中...' : '配到当前成片';
    bgmApplyBtn.title = !state.activeOutputName
      ? '请先在下方成片库选择一个成片视频'
      : state.bgm === 'none'
        ? '请先选择或创作一段 BGM'
        : `将当前 BGM 混音到 ${state.activeOutputName}（不会重启 CS2）`;
  }

  function formatComposeScoreSummary(result) {
    if (!result) return '';
    const score = result.score && typeof result.score === 'object' ? result.score : {};
    const styles = getComposeStyles();
    const matchedStyle = styles.find((s) => s.id === (score.style || state.bgmStyle));
    const styleName = score.styleName || matchedStyle?.name || score.style || state.bgmStyle;
    const bpmText = `${score.bpm ?? clampBpm(state.bgmBpm)} BPM`;
    const keyParts = [score.key || state.bgmKey, score.scale].filter(Boolean).join(' ');
    const keyText = keyParts ? `${keyParts} 调` : '';
    const progression = Array.isArray(score.chordProgression) && score.chordProgression.length
      ? score.chordProgression
      : score.progression;
    const progressionText = Array.isArray(progression)
      ? progression.join(' → ')
      : typeof progression === 'string' && progression.trim()
        ? progression.trim()
        : '';
    const hitCount =
      typeof score.killHitCount === 'number'
        ? score.killHitCount
        : typeof score.hitCount === 'number'
          ? score.hitCount
          : typeof score.killSyncCount === 'number'
            ? score.killSyncCount
            : typeof score.impacts === 'number'
              ? score.impacts
              : Array.isArray(score.impacts)
                ? score.impacts.length
                : Array.isArray(score.hits)
                  ? score.hits.length
                  : Array.isArray(score.killHits)
                    ? score.killHits.length
                    : Array.isArray(score.killTimestamps)
                      ? score.killTimestamps.length
                      : Array.isArray(score.syncPoints)
                        ? score.syncPoints.length
                        : 0;
    const parts = [styleName, bpmText];
    if (keyText) parts.push(keyText);
    if (progressionText) parts.push(progressionText);
    parts.push(`${hitCount} 个击杀卡点`);
    if (Number(result.durationSec) > 0) parts.push(formatDuration(result.durationSec));
    return parts.join(' · ');
  }

  function renderComposePanel() {
    const styles = getComposeStyles();
    composeStyleSelect.replaceChildren();
    for (const s of styles) {
      const opt = el('option', '', `${s.name}${s.bpm ? ` · ${s.bpm} BPM` : ''}`);
      opt.value = s.id;
      composeStyleSelect.appendChild(opt);
    }
    if (!styles.some((s) => s.id === state.bgmStyle)) {
      state.bgmStyle = styles[0].id;
    }
    composeStyleSelect.value = state.bgmStyle;
    const activeStyle = styles.find((s) => s.id === state.bgmStyle) || null;

    if (document.activeElement !== composeBpmInput) {
      composeBpmInput.value = String(clampBpm(state.bgmBpm, activeStyle?.bpm || 124));
    }
    if (COMPOSE_KEYS.includes(state.bgmKey)) {
      composeKeySelect.value = state.bgmKey;
    } else {
      state.bgmKey = COMPOSE_KEYS[0];
      composeKeySelect.value = state.bgmKey;
    }
    composeSyncCheck.checked = Boolean(state.bgmSyncKills);

    const isBusy = state.bgmComposing || state.bgmApplying;
    composeStyleSelect.disabled = isBusy;
    composeBpmInput.disabled = isBusy;
    composeKeySelect.disabled = isBusy;
    composeSyncCheck.disabled = isBusy;
    bgmComposeBtn.disabled = isBusy;
    const composeBtnLabel = bgmComposeBtn.querySelector('span');
    if (composeBtnLabel) {
      composeBtnLabel.textContent = state.bgmComposing ? '编曲中...' : '创作 BGM';
    }

    const descParts = [];
    if (activeStyle?.description) descParts.push(activeStyle.description);
    if (Array.isArray(activeStyle?.progression) && activeStyle.progression.length) {
      descParts.push(`和弦：${activeStyle.progression.join(' - ')}`);
    } else if (typeof activeStyle?.progression === 'string' && activeStyle.progression.trim()) {
      descParts.push(`和弦：${activeStyle.progression.trim()}`);
    }
    if (descParts.length) {
      composeDescEl.textContent = descParts.join(' · ');
      composeDescEl.hidden = false;
    } else {
      composeDescEl.textContent = '';
      composeDescEl.hidden = true;
    }

    if (state.bgmComposeError) {
      composeErrSlot.replaceChildren(el('div', 'csd-notice is-error', state.bgmComposeError));
    } else {
      composeErrSlot.replaceChildren();
    }

    const summaryText = state.bgmComposeResult ? formatComposeScoreSummary(state.bgmComposeResult) : '';
    if (summaryText) {
      composeScoreSlot.replaceChildren(el('div', 'csd-compose-score', summaryText));
    } else {
      composeScoreSlot.replaceChildren();
    }

    if (state.bgmAudioUrl) {
      composeAudioWrap.hidden = false;
      composeAudioLabel.textContent = state.bgmAudioLabel || '音频试听';
      composeAudioLabel.title = state.bgmAudioLabel || '';
      if (activeAudioSrc !== state.bgmAudioUrl) {
        activeAudioSrc = state.bgmAudioUrl;
        audioEl.src = state.bgmAudioUrl;
        audioEl.load();
      }
    } else {
      composeAudioWrap.hidden = true;
      if (activeAudioSrc) {
        audioEl.pause();
        audioEl.removeAttribute('src');
        audioEl.load();
        activeAudioSrc = '';
      }
    }

    const isOpen = Boolean(
      state.bgmComposeOpen ||
      state.bgm === 'compose' ||
      state.bgmComposing
    );
    composePanel.classList.toggle('is-open', isOpen);
    composeBody.hidden = !isOpen;
    composeToggleBtn.setAttribute('aria-expanded', String(isOpen));
    composeToggleHint.textContent = activeStyle
      ? `${activeStyle.id} · ${clampBpm(state.bgmBpm)} BPM · ${state.bgmKey}`
      : '';

    updateBgmApplyButton();
  }

  function renderBgmControls() {
    bgmSelect.replaceChildren();
    const noneOpt = el('option', '', '无 BGM');
    noneOpt.value = 'none';
    bgmSelect.appendChild(noneOpt);

    const composeOpt = el('option', '', 'AI 原创编曲 (自动卡点)');
    composeOpt.value = 'compose';
    bgmSelect.appendChild(composeOpt);

    if (state.bgmPresets.length > 0) {
      const grp = el('optgroup');
      grp.label = '内置免版权配乐';
      for (const p of state.bgmPresets) {
        const opt = el('option', '', `${p.name} · ${p.bpm} BPM`);
        opt.value = p.id;
        grp.appendChild(opt);
      }
      bgmSelect.appendChild(grp);
    }

    if (state.bgmFiles.length > 0) {
      const grp = el('optgroup');
      grp.label = '本地音乐 (bgm/)';
      for (const f of state.bgmFiles) {
        const opt = el('option', '', f.name);
        opt.value = f.id;
        grp.appendChild(opt);
      }
      bgmSelect.appendChild(grp);
    }

    const exists = Array.from(bgmSelect.options).some((o) => o.value === state.bgm);
    if (exists) {
      bgmSelect.value = state.bgm;
    } else if (state.bgmCatalogLoaded) {
      state.bgm = 'none';
      state.bgmAudioUrl = '';
      state.bgmAudioLabel = '';
      state.bgmComposeResult = null;
      state.bgmComposeError = '';
      bgmSelect.value = 'none';
    } else {
      bgmSelect.value = 'none';
    }

    const pct = Math.round(state.bgmVolume * 100);
    bgmVolRange.value = String(pct);
    bgmVolLabel.textContent = `${pct}%`;
    bgmVolRange.disabled = state.bgm === 'none';
    bgmDuckCheck.checked = state.bgmDucking;
    bgmDuckCheck.disabled = state.bgm === 'none';
    bgmUploadBtn.disabled = state.bgmUploading;
    bgmUploadBtn.textContent = state.bgmUploading ? '上传中...' : '上传音频';
    renderComposePanel();
  }

  async function loadBgmCatalog() {
    if (destroyed) return;
    try {
      const data = await fetchJson(`${API_BASE}/bgm`);
      if (destroyed) return;
      state.bgmPresets = Array.isArray(data?.presets) ? data.presets : [];
      state.bgmComposeStyles = Array.isArray(data?.composeStyles) ? data.composeStyles : [];
      state.bgmFiles = Array.isArray(data?.files) ? data.files : [];
      if (state.bgmComposeStyles.length > 0) {
        const matched = state.bgmComposeStyles.find((s) => s.id === state.bgmStyle);
        if (!matched) {
          state.bgmStyle = state.bgmComposeStyles[0].id;
          if (state.bgmComposeStyles[0].bpm) {
            state.bgmBpm = clampBpm(state.bgmComposeStyles[0].bpm, state.bgmBpm);
          }
          if (state.bgmComposeStyles[0].key && COMPOSE_KEYS.includes(state.bgmComposeStyles[0].key)) {
            state.bgmKey = state.bgmComposeStyles[0].key;
          }
        }
      }
      state.bgmCatalogLoaded = true;
      renderBgmControls();
    } catch {
      // Keep current selection and retry on next tab show(); expose presets as fallback.
      state.bgmCatalogLoaded = false;
      if (!state.bgmPresets.length) {
        state.bgmPresets = [
          { id: 'pulse', name: '电子律动 (Pulse)', bpm: 128 },
          { id: 'cinematic', name: '史诗氛围 (Cinematic)', bpm: 100 },
          { id: 'tense', name: '紧张压迫 (Tense)', bpm: 112 },
        ];
      }
      if (!state.bgmComposeStyles.length) {
        state.bgmComposeStyles = [...FALLBACK_COMPOSE_STYLES];
      }
      renderBgmControls();
    }
  }

  async function composeBgm() {
    if (destroyed || state.bgmComposing || state.bgmApplying) return;
    const bpm = clampBpm(composeBpmInput.value || state.bgmBpm);
    state.bgmBpm = bpm;
    state.bgmComposing = true;
    state.bgmComposeOpen = true;
    state.bgmComposeError = '';
    renderComposePanel();
    try {
      const body = {
        style: state.bgmStyle,
        bpm,
        key: state.bgmKey,
        syncKills: Boolean(state.bgmSyncKills),
      };
      if (state.activeOutputName) {
        body.videoName = state.activeOutputName;
        body.title = state.activeOutputName.replace(/\.mp4$/i, '');
      } else if (state.demoPath && state.analyzed) {
        body.demoPath = state.demoPath;
        body.minKills = state.minKills;
        if (state.selectedPlayerSteamId) body.player = state.selectedPlayerSteamId;
        if (Array.isArray(state.types) && state.types.length > 0) body.types = state.types;
        if (state.selectedClipIds.size > 0) body.clipIds = Array.from(state.selectedClipIds);
        if (state.analyzed?.header?.mapName) body.title = state.analyzed.header.mapName;
      }

      const res = await fetchJson(`${API_BASE}/bgm/compose`, {
        method: 'POST',
        body,
      });
      if (destroyed) return;
      const file = res?.file || null;
      if (file?.id) {
        if (!state.bgmFiles.some((f) => f.id === file.id)) {
          state.bgmFiles.unshift(file);
        }
        state.bgm = file.id;
      }
      const audioUrl = safeRelativeBgmUrl(file?.url, file?.name);
      state.bgmAudioUrl = audioUrl;
      state.bgmAudioLabel = file?.name ? `试听：${file.name}` : '原创编曲试听';
      state.bgmComposeResult = {
        file,
        durationSec: res?.durationSec,
        score: res?.score || null,
        url: audioUrl,
      };
      state.bgmComposeOpen = true;
      notify(file?.name ? `已完成原创编曲：${file.name}` : '已完成原创编曲', 'success');
      renderBgmControls();
      await loadBgmCatalog();
      if (state.planOpen) loadPlanPreview(true);
    } catch (err) {
      if (!destroyed) {
        state.bgmComposeError = `编曲失败: ${err.message}`;
        notify(state.bgmComposeError, 'error');
        renderComposePanel();
      }
    } finally {
      if (!destroyed) {
        state.bgmComposing = false;
        renderComposePanel();
      }
    }
  }

  async function applyBgmToActiveOutput() {
    if (destroyed || !state.activeOutputName || state.bgm === 'none' || state.bgmApplying || state.bgmComposing) {
      return;
    }
    state.bgmApplying = true;
    state.bgmComposeError = '';
    renderComposePanel();
    try {
      const body = {
        videoName: state.activeOutputName,
        bgm: state.bgm,
        bgmVolume: state.bgmVolume,
        bgmDucking: state.bgmDucking,
      };
      if (state.bgm === 'compose') {
        body.bgmStyle = state.bgmStyle;
        body.bgmBpm = clampBpm(state.bgmBpm);
        body.bgmKey = state.bgmKey;
      }
      const res = await fetchJson(`${API_BASE}/bgm/apply`, {
        method: 'POST',
        body,
      });
      if (destroyed) return;
      const nextName = res?.outputFileName ? String(res.outputFileName) : '';
      if (nextName) state.activeOutputName = nextName;
      await loadOutputs();
      notify(nextName ? `已配乐生成成片：${nextName}` : '已完成成片配乐混音', 'success');
      if (playerCard.isConnected && typeof playerCard.scrollIntoView === 'function') {
        playerCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    } catch (err) {
      if (!destroyed) {
        const msg = `成片配乐失败: ${err.message}`;
        state.bgmComposeError = msg;
        notify(msg, 'error');
        renderComposePanel();
      }
    } finally {
      if (!destroyed) {
        state.bgmApplying = false;
        renderComposePanel();
      }
    }
  }

  async function uploadBgmFile(file) {
    if (!file || destroyed) return;
    if (file.size === 0) {
      bgmUploadInput.value = '';
      notify('音频文件为空', 'error');
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      bgmUploadInput.value = '';
      notify('音频文件不能超过 15 MB', 'error');
      return;
    }
    state.bgmUploading = true;
    renderBgmControls();
    try {
      const dataBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取本地音频失败'));
        reader.readAsDataURL(file);
      });
      const res = await fetchJson(`${API_BASE}/bgm/upload`, {
        method: 'POST',
        body: { fileName: file.name, dataBase64 },
      });
      if (destroyed) return;
      if (res?.file?.id) {
        if (!state.bgmFiles.some((f) => f.id === res.file.id)) {
          state.bgmFiles.unshift(res.file);
        }
        state.bgm = res.file.id;
        notify(`已上传 BGM：${res.file.name}`, 'success');
      }
      await loadBgmCatalog();
      if (state.planOpen) loadPlanPreview(true);
    } catch (err) {
      if (!destroyed) notify(`上传 BGM 失败: ${err.message}`, 'error');
    } finally {
      if (!destroyed) {
        state.bgmUploading = false;
        bgmUploadInput.value = '';
        renderBgmControls();
      }
    }
  }

  function buildAgentPrompt() {
    const fileName =
      state.analyzed?.fileName ||
      state.demoPath.replace(/^.*[/\\]/, '') ||
      state.demoPath;
    const mapName = state.analyzed?.header?.mapName || '未知地图';
    const ctScore = state.analyzed?.stats?.ctScore;
    const tScore = state.analyzed?.stats?.tScore;
    const totalRounds = state.analyzed?.stats?.totalRounds;
    const scoreText =
      ctScore !== undefined && tScore !== undefined ? `CT ${ctScore} : ${tScore} T` : '';
    const playerText = state.selectedPlayerName ? `，重点关注玩家「${state.selectedPlayerName}」` : '';
    const selectedClips = state.highlights.filter((c) => state.selectedClipIds.has(c.id));
    const topLines = selectedClips
      .slice(0, 5)
      .map((c) => `- ${buildClipHeadline(c)} (${formatDuration(c.durationSec)}, 分数 ${c.score ?? 0})`)
      .join('\n');

    let bgmText = '';
    if (state.bgm === 'compose') {
      const styleObj = getComposeStyles().find((s) => s.id === state.bgmStyle);
      const styleLabel = styleObj ? styleObj.name : state.bgmStyle;
      const syncText = state.bgmSyncKills ? '，开启击杀卡点' : '';
      bgmText = `，BGM：AI 原创编曲（风格 ${styleLabel} · ${clampBpm(state.bgmBpm)} BPM · ${state.bgmKey} 调${syncText} · 音量 ${Math.round(state.bgmVolume * 100)}%）`;
    } else if (state.bgm !== 'none') {
      bgmText = `，BGM：${state.bgm}（音量 ${Math.round(state.bgmVolume * 100)}%）`;
    }
    return [
      `请帮我分析 CS2 Demo「${fileName}」（路径：${state.demoPath}）${playerText}。`,
      `地图：${mapName}${scoreText ? ` · ${scoreText}` : ''}${totalRounds ? ` · ${totalRounds} 回合` : ''}。`,
      `当前引擎偏好：${state.engine === 'hlae' ? 'CS2 + HLAE 3D' : '2D 战术雷达'} (${state.resolution} @ ${state.fps}fps)${bgmText}。`,
      topLines ? `已勾选高光候选：\n${topLines}` : '',
      '请总结关键胜负回合与个人表现亮点，并给出推荐剪辑方案（如有需要可先用 cs_demo_render_plan 预览再渲染）。',
    ]
      .filter(Boolean)
      .join('\n');
  }

  // --- Event Wiring ---

  envRefreshBtn.addEventListener('click', () => loadEnv(true));
  demosRefreshBtn.addEventListener('click', () => loadDemos());
  demoUploadBtn.addEventListener('click', () => demoUploadInput.click());
  demoUploadInput.addEventListener('change', async () => {
    const file = demoUploadInput.files?.[0];
    demoUploadInput.value = '';
    if (!file) return;
    if (!/\.dem$/i.test(file.name || '')) {
      notify('请选择 CS2 .dem 回放文件', 'warning');
      return;
    }
    demoUploadBtn.disabled = true;
    demoUploadBtn.textContent = '导入中...';
    try {
      const resp = await fetch(`${API_BASE}/demos/upload?fileName=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent(file.name),
        },
        body: file,
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        throw new Error(data?.error || `HTTP ${resp.status}`);
      }
      await loadDemos();
      if (data?.demo?.path) {
        resetDemoViewState(data.demo.path);
        renderDemoPicker();
        await analyzeDemo(false);
      }
      notify(`已导入 Demo：${data?.demo?.name || file.name}`, 'success');
    } catch (err) {
      notify(`导入 .dem 失败：${err?.message || err}`, 'error');
    } finally {
      if (!destroyed) {
        demoUploadBtn.disabled = false;
        demoUploadBtn.textContent = '导入 .dem';
      }
    }
  });
  outputsRefreshBtn.addEventListener('click', () => loadOutputs());

  function resetDemoViewState(nextPath) {
    teardownReplayAndCoach();
    analyzeSeq += 1;
    highlightsSeq += 1;
    planSeq += 1;
    state.demoPath = nextPath;
    state.analyzed = null;
    state.analyzing = false;
    state.analyzeError = '';
    state.highlights = [];
    state.highlightsSummary = null;
    state.highlightsLoading = false;
    state.highlightsError = '';
    state.selectedClipIds = new Set();
    state.selectedPlayerSteamId = null;
    state.selectedPlayerName = null;
    state.planData = null;
    state.planLoading = false;
    state.planError = '';
    renderDemoPicker();
    renderAnalyzeErrorAndSummary();
    renderScoreboard();
    renderHighlights();
    renderPlanPanel();
  }

  demoSelect.addEventListener('change', () => {
    const nextPath = demoSelect.value;
    if (nextPath === state.demoPath) return;
    resetDemoViewState(nextPath);
  });

  analyzeBtn.addEventListener('click', () => analyzeDemo(false));

  clearPlayerBtn.addEventListener('click', () => {
    state.selectedPlayerSteamId = null;
    state.selectedPlayerName = null;
    renderScoreboard();
    renderHighlightsHeader();
    loadHighlights();
  });

  minKillsSelect.addEventListener('change', () => {
    state.minKills = Math.max(1, Math.min(5, Number(minKillsSelect.value) || 1));
    state.types = [];
    renderTierChips();
    if (state.analyzed) loadHighlights();
    if (state.planOpen) loadPlanPreview(true);
  });

  tierAllBtn.addEventListener('click', () => {
    state.minKills = 1;
    state.types = [];
    minKillsSelect.value = '1';
    renderTierChips();
    if (state.analyzed) loadHighlights();
    if (state.planOpen) loadPlanPreview(true);
  });

  tier4k5kBtn.addEventListener('click', () => {
    state.minKills = 4;
    state.types = ['4K', '5K', 'ACE'];
    minKillsSelect.value = '4';
    renderTierChips();
    if (state.analyzed) loadHighlights();
    if (state.planOpen) loadPlanPreview(true);
  });

  tier5kBtn.addEventListener('click', () => {
    state.minKills = 5;
    state.types = ['5K', 'ACE'];
    minKillsSelect.value = '5';
    renderTierChips();
    if (state.analyzed) loadHighlights();
    if (state.planOpen) loadPlanPreview(true);
  });

  bgmSelect.addEventListener('change', () => {
    state.bgm = bgmSelect.value || 'none';
    if (state.bgm === 'compose') {
      state.bgmComposeOpen = true;
    } else if (state.bgm === 'none') {
      state.bgmAudioUrl = '';
      state.bgmAudioLabel = '';
      state.bgmComposeResult = null;
      state.bgmComposeError = '';
    } else {
      const selectedFile = state.bgmFiles.find((f) => f.id === state.bgm);
      if (selectedFile) {
        const fileUrl = safeRelativeBgmUrl(selectedFile.url, selectedFile.name);
        if (fileUrl) {
          if (state.bgmComposeResult?.file?.id !== selectedFile.id) {
            state.bgmComposeResult = null;
          }
          state.bgmAudioUrl = fileUrl;
          state.bgmAudioLabel = `试听：${selectedFile.name}`;
        }
      } else {
        state.bgmAudioUrl = '';
        state.bgmAudioLabel = '';
        state.bgmComposeResult = null;
      }
    }
    renderBgmControls();
    if (state.planOpen) loadPlanPreview(true);
  });

  composeToggleBtn.addEventListener('click', () => {
    const currentlyOpen = Boolean(state.bgmComposeOpen || state.bgm === 'compose');
    if (currentlyOpen && state.bgm === 'compose') {
      state.bgmComposeOpen = false;
      state.bgm = 'none';
      state.bgmAudioUrl = '';
      state.bgmAudioLabel = '';
      state.bgmComposeResult = null;
      state.bgmComposeError = '';
      renderBgmControls();
      if (state.planOpen) loadPlanPreview(true);
      return;
    }
    state.bgmComposeOpen = !currentlyOpen;
    renderComposePanel();
  });

  composeStyleSelect.addEventListener('change', () => {
    const nextStyle = composeStyleSelect.value;
    state.bgmStyle = nextStyle;
    const styleObj = getComposeStyles().find((s) => s.id === nextStyle);
    if (styleObj?.bpm) {
      state.bgmBpm = clampBpm(styleObj.bpm, state.bgmBpm);
      composeBpmInput.value = String(state.bgmBpm);
    }
    if (styleObj?.key && COMPOSE_KEYS.includes(styleObj.key)) {
      state.bgmKey = styleObj.key;
      composeKeySelect.value = state.bgmKey;
    }
    renderComposePanel();
    if (state.planOpen && state.bgm === 'compose') loadPlanPreview(true);
  });

  composeBpmInput.addEventListener('change', () => {
    state.bgmBpm = clampBpm(composeBpmInput.value, state.bgmBpm);
    composeBpmInput.value = String(state.bgmBpm);
    renderComposePanel();
    if (state.planOpen && state.bgm === 'compose') loadPlanPreview(true);
  });

  composeKeySelect.addEventListener('change', () => {
    state.bgmKey = COMPOSE_KEYS.includes(composeKeySelect.value) ? composeKeySelect.value : 'D';
    renderComposePanel();
    if (state.planOpen && state.bgm === 'compose') loadPlanPreview(true);
  });

  composeSyncCheck.addEventListener('change', () => {
    state.bgmSyncKills = Boolean(composeSyncCheck.checked);
  });

  bgmComposeBtn.addEventListener('click', () => {
    void composeBgm();
  });

  bgmApplyBtn.addEventListener('click', () => {
    void applyBgmToActiveOutput();
  });

  bgmVolRange.addEventListener('input', () => {
    const pct = Math.max(0, Math.min(100, Number(bgmVolRange.value) || 0));
    state.bgmVolume = pct / 100;
    bgmVolLabel.textContent = `${pct}%`;
  });

  bgmVolRange.addEventListener('change', () => {
    if (state.planOpen) loadPlanPreview(true);
  });

  bgmDuckCheck.addEventListener('change', () => {
    state.bgmDucking = Boolean(bgmDuckCheck.checked);
    if (state.planOpen) loadPlanPreview(true);
  });

  bgmUploadBtn.addEventListener('click', () => {
    if (!state.bgmUploading) bgmUploadInput.click();
  });

  bgmUploadInput.addEventListener('change', () => {
    const file = bgmUploadInput.files?.[0];
    if (file) void uploadBgmFile(file);
  });

  maxClipsInput.addEventListener('change', () => {
    const parsed = Math.max(1, Math.min(24, Math.round(Number(maxClipsInput.value) || 6)));
    state.maxClips = parsed;
    maxClipsInput.value = String(parsed);
    if (state.analyzed) loadHighlights();
    if (state.planOpen) loadPlanPreview(true);
  });

  engineSelect.addEventListener('change', () => {
    state.engine = engineSelect.value === 'hlae' ? 'hlae' : 'radar';
    if (state.planOpen) loadPlanPreview(true);
  });

  resSelect.addEventListener('change', () => {
    state.resolution = resSelect.value === '1920x1080' ? '1920x1080' : '1280x720';
    if (state.planOpen) loadPlanPreview(true);
  });

  fpsSelect.addEventListener('change', () => {
    state.fps = Number(fpsSelect.value) === 60 ? 60 : 30;
    if (state.planOpen) loadPlanPreview(true);
  });

  previewPlanBtn.addEventListener('click', () => {
    if (state.planOpen && !state.planLoading) {
      state.planOpen = false;
      renderPlanPanel();
    } else {
      loadPlanPreview(true);
    }
  });

  startRenderBtn.addEventListener('click', () => {
    startRenderJob(Array.from(state.selectedClipIds));
  });

  askAgentBtn.addEventListener('click', () => {
    const prompt = buildAgentPrompt();
    if (typeof onAskAgent === 'function') {
      onAskAgent(prompt);
    } else {
      copyText(prompt, '已复制分析指令（可直接发给 Q）');
    }
  });

  montageToggleBtn.addEventListener('click', () => {
    state.montageOpen = !state.montageOpen;
    renderMontageSection();
  });

  montageSelectAllBtn.addEventListener('click', () => {
    const entries = getAllDemoEntries();
    state.montageSelectedDemoPaths = new Set(entries.map((d) => d.path).filter(Boolean));
    state.montageSelectionInit = true;
    renderMontageSection();
  });

  montageClearAllBtn.addEventListener('click', () => {
    state.montageSelectedDemoPaths = new Set();
    state.montageSelectionInit = true;
    renderMontageSection();
  });

  montagePlayerInput.addEventListener('input', () => {
    state.montagePlayer = montagePlayerInput.value;
  });

  montageMinKillsSelect.addEventListener('change', () => {
    state.montageMinKills = Math.max(2, Math.min(5, Number(montageMinKillsSelect.value) || 3));
  });

  montageMaxClipsSelect.addEventListener('change', () => {
    state.montageMaxClips = Math.max(1, Math.min(24, Number(montageMaxClipsSelect.value) || 6));
  });

  montageBgmSelect.addEventListener('change', () => {
    state.montageBgmChoice = montageBgmSelect.value || 'compose:auto';
  });

  montageAspectSelect.addEventListener('change', () => {
    state.montageAspect = montageAspectSelect.value === '9:16' ? '9:16' : '16:9';
  });

  montagePreviewBtn.addEventListener('click', () => {
    void previewSeasonMontage();
  });

  montageRenderBtn.addEventListener('click', () => {
    void startSeasonMontageRender();
  });

  const handleVisibilityChange = () => {
    if (document.hidden) {
      stopPolling();
    } else if (shouldPoll()) {
      schedulePoll(200);
    }
  };
  document.addEventListener('visibilitychange', handleVisibilityChange);

  // Initial synchronous paint
  renderEnvBar();
  renderDemoPicker();
  renderAnalyzeErrorAndSummary();
  renderScoreboard();
  renderTierChips();
  renderBgmControls();
  renderHighlights();
  renderPlanPanel();
  renderJobBar();
  renderMontageSection();
  renderOutputs();

  // --- Public API ---

  async function refresh() {
    if (destroyed) return;
    await Promise.all([loadEnv(false), loadDemos(), loadBgmCatalog(), loadOutputs(), syncRunningJobs()]);
  }

  function show() {
    if (destroyed) return;
    if (!state.env && !state.envLoading) loadEnv(false);
    if (!state.demos.length && !state.demosLoading) loadDemos();
    if (!state.bgmCatalogLoaded) loadBgmCatalog();
    if (!state.outputsLoading) loadOutputs();
    if (shouldPoll()) schedulePoll(250);
    else syncRunningJobs();
  }

  async function setDemoPath(demoPath) {
    if (destroyed) return;
    const clean = typeof demoPath === 'string' ? demoPath.trim() : '';
    if (!clean) return;
    if (!state.demos.some((d) => d.path === clean) && !state.customDemoPaths.includes(clean)) {
      state.customDemoPaths.push(clean);
    }
    resetDemoViewState(clean);
    await analyzeDemo(false);
  }

  function destroy() {
    destroyed = true;
    teardownReplayAndCoach();
    stopPolling();
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    videoEl.pause();
    videoEl.removeAttribute('src');
    videoEl.load();
    activeVideoSrc = '';
    audioEl.pause();
    audioEl.removeAttribute('src');
    audioEl.load();
    activeAudioSrc = '';
  }

  return {
    refresh,
    show,
    setDemoPath,
    destroy,
  };
}
