// Activity Bar + Left Dock Panels for Pi Desktop Workbench v2.
// Strict XSS safety: builds DOM via createElement/textContent/createTextNode with zero innerHTML on dynamic data.

import * as api from './api.js';
import { getState, setState, subscribe, showToast } from './state.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const VIEWS = ['sessions', 'explorer', 'git', 'tools', 'search'];

const EXT_BADGES = {
  js: { label: 'JS', tone: 'js' },
  mjs: { label: 'MJS', tone: 'js' },
  cjs: { label: 'CJS', tone: 'js' },
  jsx: { label: 'JSX', tone: 'js' },
  ts: { label: 'TS', tone: 'ts' },
  tsx: { label: 'TSX', tone: 'ts' },
  json: { label: 'JSON', tone: 'json' },
  md: { label: 'MD', tone: 'md' },
  mdx: { label: 'MDX', tone: 'md' },
  css: { label: 'CSS', tone: 'css' },
  scss: { label: 'SCSS', tone: 'css' },
  html: { label: 'HTML', tone: 'html' },
  htm: { label: 'HTML', tone: 'html' },
  bat: { label: 'BAT', tone: 'bat' },
  cmd: { label: 'CMD', tone: 'bat' },
  ps1: { label: 'PS1', tone: 'bat' },
  sh: { label: 'SH', tone: 'bat' },
  yml: { label: 'YML', tone: 'cfg' },
  yaml: { label: 'YML', tone: 'cfg' },
  toml: { label: 'TOML', tone: 'cfg' },
  env: { label: 'ENV', tone: 'cfg' },
  sql: { label: 'SQL', tone: 'data' },
  py: { label: 'PY', tone: 'py' },
  txt: { label: 'TXT', tone: 'text' },
  log: { label: 'LOG', tone: 'text' },
  svg: { label: 'SVG', tone: 'img' },
  png: { label: 'PNG', tone: 'img' },
  jpg: { label: 'JPG', tone: 'img' },
  jpeg: { label: 'JPG', tone: 'img' },
  webp: { label: 'IMG', tone: 'img' },
};

const KNOWN_TOOL_META = {
  read_file: { pack: 'fs', desc: '读取工作区文件内容' },
  read: { pack: 'fs', desc: '读取工作区文件内容' },
  read_text_file: { pack: 'fs', desc: '读取文本文件内容（兼容别名）' },
  write_file: { pack: 'fs', desc: '创建或覆盖写入文件' },
  write: { pack: 'fs', desc: '创建或覆盖写入文件（默认 outputs/）' },
  write_text_file: { pack: 'fs', desc: '写入文本文件（兼容别名）' },
  append_text_file: { pack: 'fs', desc: '向文本文件末尾追加内容' },
  get_file_info: { pack: 'fs', desc: '查看文件大小与修改时间等元信息' },
  edit_file: { pack: 'fs', desc: '精确替换文件片段' },
  edit: { pack: 'fs', desc: '精确替换文件片段' },
  list_dir: { pack: 'fs', desc: '列出目录结构与文件' },
  list_files: { pack: 'fs', desc: '列出目录结构与文件' },
  ls: { pack: 'fs', desc: '列出目录结构与文件' },
  glob: { pack: 'fs', desc: '按通配模式查找文件' },
  grep: { pack: 'search', desc: '正则搜索文件内容' },
  find: { pack: 'search', desc: '查找匹配路径的文件' },
  search_files: { pack: 'search', desc: '搜索工作区文件内容' },
  bash: { pack: 'shell', desc: '执行终端命令' },
  shell: { pack: 'shell', desc: '执行终端命令' },
  run_command: { pack: 'shell', desc: '执行工作区 Shell 命令' },
  powershell: { pack: 'shell', desc: '执行 PowerShell 命令' },
  git_status: { pack: 'git', desc: '查看 Git 仓库状态' },
  git_diff: { pack: 'git', desc: '查看 Git 文件差异' },
  git_log: { pack: 'git', desc: '查看 Git 提交历史' },
  git_commit: { pack: 'git', desc: '提交 Git 变更' },
  web_search: { pack: 'web', desc: '检索互联网信息' },
  web_fetch: { pack: 'web', desc: '抓取网页正文内容' },
  fetch_url: { pack: 'web', desc: '抓取网页正文内容' },
  get_weather: { pack: 'web', desc: '查询城市实时天气' },
  get_time: { pack: 'core', desc: '获取当前系统时间' },
  get_current_time: { pack: 'core', desc: '获取当前系统时间' },
  calc: { pack: 'core', desc: '执行精确数学计算' },
  calculate: { pack: 'core', desc: '执行精确数学计算' },
  calculator: { pack: 'core', desc: '执行精确数学计算' },
  load_skill: { pack: 'core', desc: '按需加载 SKILL.md 技能说明' },
  read_json_file: { pack: 'data', desc: '读取并解析 JSON 文件' },
  write_json_file: { pack: 'data', desc: '将对象格式化写入 JSON 文件' },
  read_csv_file: { pack: 'data', desc: '读取并解析 CSV 表格文件' },
  sql_query: { pack: 'data', desc: '执行只读 SQL 查询' },
  sqlite_query: { pack: 'data', desc: '执行只读 SQLite 查询' },
  cs_demo_env: { pack: 'cs-demo', desc: '检测 CS2 / HLAE / FFmpeg 环境' },
  cs_demo_list: { pack: 'cs-demo', desc: '列出 demos/ 与 Steam replays/ 回放' },
  cs_demo_analyze: { pack: 'cs-demo', desc: '解析 CS2 Demo 比赛与选手数据' },
  cs_demo_highlights: { pack: 'cs-demo', desc: '筛选多杀/残局等高光片段' },
  cs_demo_render_plan: { pack: 'cs-demo', desc: '生成 dry-run 分镜与 HLAE 命令预览' },
  cs_demo_render: { pack: 'cs-demo', desc: '渲染 CS2 第一人称 3D/雷达高光 MP4' },
  cs_demo_compose_bgm: { pack: 'cs-demo', desc: '原创编曲并合成击杀卡点 BGM WAV' },
  cs_demo_apply_bgm: { pack: 'cs-demo', desc: '无损为已有成片重混 BGM（免重开 CS2）' },
  cs_demo_probe: { pack: 'cs-demo', desc: '探测成片时长、编码与音频流参数' },
  memory_save: { pack: 'memory', desc: '保存关键事实或偏好到长期记忆' },
  memory_search: { pack: 'memory', desc: '全文检索跨会话长期记忆' },
  memory_list: { pack: 'memory', desc: '列出已保存的长期记忆' },
  memory_delete: { pack: 'memory', desc: '按 id 或 key 删除长期记忆' },
  browser_open: { pack: 'browser', desc: '打开浏览器页面' },
  browser_screenshot: { pack: 'browser', desc: '截取页面截图' },
};

const PACK_LABELS = {
  core: '核心工具',
  fs: '文件系统',
  search: '代码搜索',
  shell: '终端执行',
  git: 'Git 工具',
  web: '网络检索',
  'cs-demo': 'CS2 Demo',
  memory: '长期记忆',
  browser: '浏览器',
  data: '数据与 SQL',
  extra: '扩展工具',
};

const GIT_STATUS_META = {
  M: { code: 'M', label: '已修改', tone: 'modified' },
  A: { code: 'A', label: '新增', tone: 'added' },
  D: { code: 'D', label: '已删除', tone: 'deleted' },
  R: { code: 'R', label: '重命名', tone: 'renamed' },
  C: { code: 'C', label: '已复制', tone: 'added' },
  U: { code: 'U', label: '冲突', tone: 'conflict' },
  '?': { code: '?', label: '未跟踪', tone: 'untracked' },
};

const MEMORY_CATEGORIES = [
  { value: 'general', label: '通用' },
  { value: 'preference', label: '偏好' },
  { value: 'user', label: '用户' },
  { value: 'project', label: '项目' },
  { value: 'cs_demo', label: 'CS Demo' },
];

const MEMORY_CATEGORY_LABELS = Object.fromEntries(
  MEMORY_CATEGORIES.map((c) => [c.value, c.label])
);

function resolveSessionRoleMeta(role) {
  const r = String(role || '').toLowerCase();
  if (r === 'user') return { label: '你', tone: 'user' };
  if (r === 'assistant') return { label: 'Q', tone: 'assistant' };
  if (r === 'tool' || r === 'toolresult' || r === 'tool_result') return { label: '工具', tone: 'tool' };
  return { label: r ? r.slice(0, 6) : '消息', tone: 'default' };
}

const SESSION_FILTER_MODES = [
  { key: 'all', label: '全部', title: '显示全部会话（聊天与所有项目）' },
  { key: 'chat', label: '聊天', title: '仅显示独立聊天（不绑定项目）' },
  { key: 'project', label: '当前项目', title: '仅显示当前项目空间的对话' },
];

function normalizePathForCompare(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/\/\?\//, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function resolveSessionMode(item) {
  return item?.mode === 'chat' ? 'chat' : 'project';
}

function getActiveWorkspaceInfo() {
  const health = getState('health') || {};
  const activeWorkspaceId = health.activeWorkspaceId || null;
  const activeWorkspaceRoot = health.workspaceRoot || health.cwd || '';
  const activeWorkspaceName =
    health.activeWorkspaceName ||
    splitPath(normalizePath(activeWorkspaceRoot)).name ||
    '当前项目';
  return {
    activeWorkspaceId,
    activeWorkspaceRoot,
    activeWorkspaceRootNorm: normalizePathForCompare(activeWorkspaceRoot),
    activeWorkspaceName,
  };
}

function isSessionInActiveProject(item, wsInfo) {
  if (resolveSessionMode(item) === 'chat') return false;
  if (item?.workspaceId && wsInfo.activeWorkspaceId) {
    return String(item.workspaceId) === String(wsInfo.activeWorkspaceId);
  }
  if (!item?.workspaceId && item?.cwd && wsInfo.activeWorkspaceRootNorm) {
    return normalizePathForCompare(item.cwd) === wsInfo.activeWorkspaceRootNorm;
  }
  return false;
}

function getSessionProjectLabel(item, wsInfo) {
  const explicit = String(item?.workspaceName || '').trim();
  if (explicit) return explicit;
  if (isSessionInActiveProject(item, wsInfo)) return wsInfo.activeWorkspaceName;
  const base = splitPath(normalizePath(item?.cwd || '')).name;
  return base || '其他项目';
}

function createSessionModeBadge(item, wsInfo, { compact = false } = {}) {
  const isChat = resolveSessionMode(item) === 'chat';
  const label = isChat ? '聊天' : getSessionProjectLabel(item, wsInfo);
  const badge = el(
    'span',
    `session-mode-badge ${isChat ? 'is-chat' : 'is-project'}${compact ? ' is-compact' : ''}`,
    label
  );
  badge.title = isChat
    ? '独立聊天（不绑定项目，保留通用工具与长期记忆）'
    : (item?.cwd ? `项目：${label}（${item.cwd}）` : `项目：${label}`);
  return badge;
}

function createSvgIcon(paths, size = 14, strokeWidth = 1.7) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  for (const spec of paths) {
    const el = document.createElementNS(SVG_NS, spec.tag || 'path');
    for (const [k, v] of Object.entries(spec)) {
      if (k !== 'tag') el.setAttribute(k, String(v));
    }
    svg.appendChild(el);
  }
  return svg;
}

const ICONS = {
  plus: () => createSvgIcon([{ d: 'M12 5v14M5 12h14' }], 14, 1.9),
  refresh: () =>
    createSvgIcon(
      [
        { d: 'M21 12a9 9 0 1 1-2.64-6.36' },
        { tag: 'polyline', points: '21 3 21 9 15 9' },
      ],
      14
    ),
  collapseAll: () =>
    createSvgIcon(
      [
        { tag: 'polyline', points: '17 11 12 6 7 11' },
        { tag: 'polyline', points: '17 18 12 13 7 18' },
      ],
      14
    ),
  chevronRight: () => createSvgIcon([{ tag: 'polyline', points: '9 18 15 12 9 6' }], 12, 1.9),
  folder: () =>
    createSvgIcon(
      [{ d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' }],
      14
    ),
  branch: () =>
    createSvgIcon(
      [
        { tag: 'line', x1: 6, y1: 3, x2: 6, y2: 15 },
        { tag: 'circle', cx: 18, cy: 6, r: 3 },
        { tag: 'circle', cx: 6, cy: 18, r: 3 },
        { d: 'M18 9a9 9 0 0 1-9 9' },
      ],
      13
    ),
  diff: () =>
    createSvgIcon(
      [
        { tag: 'circle', cx: 18, cy: 18, r: 3 },
        { tag: 'circle', cx: 6, cy: 6, r: 3 },
        { d: 'M13 6h3a2 2 0 0 1 2 2v7' },
        { d: 'M11 18H8a2 2 0 0 1-2-2V9' },
      ],
      13
    ),
  pencil: () =>
    createSvgIcon(
      [
        { d: 'M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z' },
        { d: 'm15 5 4 4' },
      ],
      13
    ),
  fork: () =>
    createSvgIcon(
      [
        { tag: 'circle', cx: 12, cy: 18, r: 2.5 },
        { tag: 'circle', cx: 6, cy: 6, r: 2.5 },
        { tag: 'circle', cx: 18, cy: 6, r: 2.5 },
        { d: 'M18 8.5v1.5a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V8.5' },
        { d: 'M12 12v3.5' },
      ],
      13
    ),
  trash: () =>
    createSvgIcon(
      [
        { tag: 'polyline', points: '3 6 5 6 21 6' },
        { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' },
        { d: 'M10 11v6M14 11v6' },
      ],
      13
    ),
  pin: () =>
    createSvgIcon(
      [
        { d: 'M12 17v5' },
        { d: 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z' },
      ],
      13
    ),
  more: () =>
    createSvgIcon(
      [
        { tag: 'circle', cx: 12, cy: 12, r: 1.25 },
        { tag: 'circle', cx: 19, cy: 12, r: 1.25 },
        { tag: 'circle', cx: 5, cy: 12, r: 1.25 },
      ],
      14
    ),
  archive: () =>
    createSvgIcon(
      [
        { tag: 'rect', width: 20, height: 5, x: 2, y: 3, rx: 1 },
        { d: 'M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8' },
        { d: 'M10 12h4' },
      ],
      13
    ),
  tag: () =>
    createSvgIcon(
      [
        { d: 'M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2Z' },
        { d: 'M7 7h.01' },
      ],
      13
    ),
  layers: () =>
    createSvgIcon(
      [
        { d: 'm12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z' },
        { d: 'm22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65' },
        { d: 'm22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65' },
      ],
      13
    ),
  download: () =>
    createSvgIcon(
      [
        { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' },
        { tag: 'polyline', points: '7 10 12 15 17 10' },
        { tag: 'line', x1: 12, y1: 15, x2: 12, y2: 3 },
      ],
      13
    ),
  check: () => createSvgIcon([{ tag: 'polyline', points: '20 6 9 17 4 12' }], 14, 2),
  search: () =>
    createSvgIcon(
      [
        { tag: 'circle', cx: 11, cy: 11, r: 8 },
        { d: 'm21 21-4.3-4.3' },
      ],
      13
    ),
  clear: () => createSvgIcon([{ d: 'M18 6 6 18M6 6l12 12' }], 12, 1.9),
  spark: () =>
    createSvgIcon(
      [{ d: 'M12 3l1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3Z' }],
      13
    ),
  doc: () =>
    createSvgIcon(
      [
        { d: 'M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z' },
        { tag: 'polyline', points: '14 2 14 8 20 8' },
      ],
      13
    ),
  wrench: () =>
    createSvgIcon(
      [{ d: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z' }],
      13
    ),
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function normalizePath(raw) {
  return String(raw ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

function splitPath(relPath) {
  const clean = normalizePath(relPath);
  const idx = clean.lastIndexOf('/');
  if (idx === -1) return { name: clean, dir: '' };
  return { name: clean.slice(idx + 1), dir: clean.slice(0, idx) };
}

function getExtInfo(name, rawExt) {
  const lowerName = String(name || '').toLowerCase();
  if (lowerName === '.env' || lowerName.startsWith('.env.')) {
    return EXT_BADGES.env;
  }
  const cleanExt = String(rawExt || '')
    .replace(/^\./, '')
    .toLowerCase();
  const dotIdx = lowerName.lastIndexOf('.');
  const derived = cleanExt || (dotIdx > 0 ? lowerName.slice(dotIdx + 1) : '');
  if (EXT_BADGES[derived]) return EXT_BADGES[derived];
  const fallbackLabel = derived ? derived.slice(0, 4).toUpperCase() : 'FILE';
  return { label: fallbackLabel, tone: 'default' };
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function getDateBucket(value) {
  if (!value) return '更早';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '更早';

  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 24 * 60 * 60 * 1000;
  const ts = date.getTime();

  if (ts >= startToday) return '今天';
  if (ts >= startYesterday) return '昨天';
  return '更早';
}

function formatSessionTimestamp(value, bucket) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  if (bucket === '今天' || bucket === '昨天') {
    return new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  }
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function resolveGitStatusMeta(change) {
  const raw = String(change?.status || change?.workTreeStatus || change?.indexStatus || '?').trim();
  const ch = raw === '??' ? '?' : raw[0] || '?';
  return GIT_STATUS_META[ch] || { code: ch, label: raw || '变更', tone: 'modified' };
}

function inferToolPack(tool) {
  const name = typeof tool === 'string' ? tool : String(tool?.name || tool?.function?.name || '');
  const explicitPack = typeof tool === 'object' ? tool?.pack || tool?.group || tool?.category : '';
  const desc = typeof tool === 'object' ? tool?.description || tool?.function?.description || '' : '';
  const known = KNOWN_TOOL_META[name] || KNOWN_TOOL_META[name.toLowerCase()];

  let pack = explicitPack || known?.pack || '';
  if (!pack) {
    if (/^(read|write|edit|list|ls|glob|mkdir|delete|move|copy)_?/i.test(name)) pack = 'fs';
    else if (/^(git)_?/i.test(name)) pack = 'git';
    else if (/^(grep|find|search)_?/i.test(name)) pack = 'search';
    else if (/^(bash|shell|exec|run_|powershell|cmd)/i.test(name)) pack = 'shell';
    else if (/^(web|fetch|http)/i.test(name)) pack = 'web';
    else if (/^(mem|memory)/i.test(name)) pack = 'memory';
    else if (/^(browser|page|click|screenshot)/i.test(name)) pack = 'browser';
    else if (/^(sql|db|query)/i.test(name)) pack = 'data';
    else pack = 'extra';
  }

  return {
    name,
    pack,
    desc: desc || known?.desc || 'Agent 可调用工具',
  };
}

function createPanelHeader(titleText, actions = []) {
  const header = el('div', 'panel-header');
  const title = el('h2', 'panel-title', titleText);
  const actWrap = el('div', 'panel-actions');
  for (const act of actions) {
    actWrap.appendChild(act);
  }
  header.append(title, actWrap);
  return header;
}

function createIconActionBtn(iconEl, title, onClick, extraClass = '') {
  const btn = el('button', `icon-btn panel-icon-btn ${extraClass}`.trim());
  btn.type = 'button';
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.appendChild(iconEl);
  btn.addEventListener('click', onClick);
  return btn;
}

function createFilterBar(placeholder, onInput, { debounceMs = 0, onEnter, onClear } = {}) {
  const wrap = el('div', 'panel-search-wrap');
  const box = el('div', 'panel-search-box');
  const icon = el('span', 'panel-search-icon');
  icon.appendChild(ICONS.search());

  const input = el('input', 'panel-search-input');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = placeholder;
  input.setAttribute('aria-label', placeholder);

  const clearBtn = el('button', 'panel-search-clear');
  clearBtn.type = 'button';
  clearBtn.title = '清空';
  clearBtn.setAttribute('aria-label', '清空输入');
  clearBtn.hidden = true;
  clearBtn.appendChild(ICONS.clear());

  let timer = null;
  const cancelPending = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const trigger = (value, immediate = false) => {
    cancelPending();
    if (debounceMs > 0 && !immediate) {
      timer = setTimeout(() => {
        timer = null;
        onInput(value);
      }, debounceMs);
    } else {
      onInput(value);
    }
  };

  input.addEventListener('input', () => {
    clearBtn.hidden = !input.value;
    trigger(input.value, false);
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && typeof onEnter === 'function') {
      e.preventDefault();
      trigger(input.value, true);
      onEnter(input.value);
    } else if (e.key === 'Escape' && input.value) {
      e.preventDefault();
      e.stopPropagation();
      cancelPending();
      input.value = '';
      clearBtn.hidden = true;
      if (typeof onClear === 'function') onClear();
      else trigger('', true);
    }
  });

  clearBtn.addEventListener('click', () => {
    cancelPending();
    input.value = '';
    clearBtn.hidden = true;
    input.focus();
    if (typeof onClear === 'function') onClear();
    else trigger('', true);
  });

  box.append(icon, input, clearBtn);
  wrap.appendChild(box);
  return { wrap, input, clearBtn, cancelPending };
}

function appendHighlightedSnippet(container, text, query) {
  const source = String(text ?? '');
  const needle = String(query ?? '').trim();
  if (!needle) {
    container.appendChild(document.createTextNode(source));
    return;
  }

  const lowerSource = source.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  let cursor = 0;
  let hits = 0;
  const maxHits = 12;

  while (cursor < source.length && hits < maxHits) {
    const idx = lowerSource.indexOf(lowerNeedle, cursor);
    if (idx === -1) break;
    if (idx > cursor) {
      container.appendChild(document.createTextNode(source.slice(cursor, idx)));
    }
    const mark = document.createElement('mark');
    mark.className = 'search-highlight';
    mark.textContent = source.slice(idx, idx + needle.length);
    container.appendChild(mark);
    cursor = idx + needle.length;
    hits += 1;
  }

  if (cursor < source.length) {
    container.appendChild(document.createTextNode(source.slice(cursor)));
  }
}

/**
 * Initialize Activity Bar and all 5 Left Dock panels.
 * @param {object} [callbacks]
 * @param {(sessionId: string, title?: string) => void | Promise<void>} [callbacks.onSelectSession]
 * @param {(opts?: object) => void | Promise<void>} [callbacks.onNewSession]
 * @param {(sessionId: string, title: string) => any | Promise<any>} [callbacks.onRenameSession]
 * @param {(path: string, line?: number) => void | Promise<void>} [callbacks.onOpenFile]
 * @param {(path: string) => void | Promise<void>} [callbacks.onOpenDiff]
 * @param {(skill: object) => void | Promise<void>} [callbacks.onOpenSkill]
 * @param {(contextFile: object) => void | Promise<void>} [callbacks.onOpenContext]
 * @param {(path: string) => void} [callbacks.onInsertMention]
 */
export function initSidebar({
  onSelectSession,
  onNewSession,
  onRenameSession,
  onOpenFile,
  onOpenDiff,
  onOpenSkill,
  onOpenContext,
  onInsertMention,
  onOpenWorkspacePicker,
  onActivateWorkspace,
  onRenameWorkspace,
  onDeleteWorkspace,
  onOpenWorktrees,
  onOpenBestOfN,
  onOpenMemoryAtlas,
} = {}) {
  const activityButtons = Array.from(document.querySelectorAll('.activity-btn[data-view]'));
  const leftDock = document.getElementById('left-dock');
  const gutterLeft = document.getElementById('gutter-left');
  const toggleLeftBtn = document.getElementById('toggle-left');
  const panels = {
    sessions: document.getElementById('panel-sessions'),
    explorer: document.getElementById('panel-explorer'),
    git: document.getElementById('panel-git'),
    tools: document.getElementById('panel-tools'),
    search: document.getElementById('panel-search'),
  };

  // --- Shared UI State ---
  let sessionFilter = '';
  let sessionSearchQuery = '';
  let sessionSearchResults = [];
  let sessionSearchLoading = false;
  let sessionSearchError = '';
  let sessionSearchSeq = 0;
  let sessionSearchTimer = null;
  let sessionSearchAbort = null;
  let confirmingDeleteId = null;
  let confirmingDeleteTimer = null;
  let editingSessionId = null;
  let editingTagsSessionId = null;
  let showArchivedSessions = false;
  let activeSessionMenuEl = null;
  let activeSessionMenuCleanup = null;
  const collapsedProjectGroups = new Set();
  let explorerWorkspacesOpen = true;
  let editingWorkspaceId = null;
  let confirmingDeleteWsId = null;
  let confirmingDeleteWsTimer = null;

  function clearWorkspaceDeleteConfirm() {
    confirmingDeleteWsId = null;
    if (confirmingDeleteWsTimer) {
      clearTimeout(confirmingDeleteWsTimer);
      confirmingDeleteWsTimer = null;
    }
  }

  let memoryOpen = false;
  let memoryLoaded = false;
  let memoryLoading = false;
  let memoryError = '';
  let memoryItems = [];
  let memorySearchQuery = '';
  let memorySearchSeq = 0;
  let memorySearchAbort = null;
  let memoryAddOpen = false;
  let memorySaving = false;
  let editingMemoryId = null;
  let confirmingMemoryDeleteId = null;
  let confirmingMemoryDeleteTimer = null;

  const dirCache = new Map(); // normalized dir path -> Entry[]
  const expandedDirs = new Set();
  const loadingDirs = new Set();
  let explorerSeq = 0;
  let explorerLoaded = false;
  let explorerLastLoadedAt = 0;
  let explorerDirty = false;
  let explorerFilter = '';
  let explorerError = '';
  let activeFilePath = '';

  let gitSeq = 0;
  let gitLoading = false;
  let gitError = '';
  let activeDiffPath = null;
  let gitStatusByPath = new Map();

  let toolsSeq = 0;
  let toolsFilter = '';
  let toolsLoading = false;
  const openToolSections = new Set(['tools', 'skills', 'context']);
  const collapsedPacks = new Set();

  let searchQuery = '';
  let searchSeq = 0;
  let searchLoading = false;
  let searchError = '';
  let searchMatches = [];
  const collapsedSearchFiles = new Set();

  // --- Panel Shell Helpers ---
  function mountPanelShell(panelEl, header, body, topExtra = null, bottomExtra = null) {
    if (!panelEl) return;
    panelEl.textContent = '';
    const shell = el('div', 'panel-shell');
    shell.appendChild(header);
    if (topExtra) shell.appendChild(topExtra);
    shell.appendChild(body);
    if (bottomExtra) shell.appendChild(bottomExtra);
    panelEl.appendChild(shell);
  }

  // --- 1. Sessions Panel ---
  function abortSessionSearch() {
    if (sessionSearchTimer) {
      clearTimeout(sessionSearchTimer);
      sessionSearchTimer = null;
    }
    if (sessionSearchAbort) {
      try {
        sessionSearchAbort.abort();
      } catch {
        // Ignore abort errors.
      }
      sessionSearchAbort = null;
    }
  }

  function resetSessionFullTextSearch() {
    sessionSearchSeq += 1;
    abortSessionSearch();
    sessionSearchQuery = '';
    sessionSearchResults = [];
    sessionSearchError = '';
    sessionSearchLoading = false;
  }

  function getSessionSearchFilterParams() {
    const filterMode = ['all', 'chat', 'project'].includes(getState('sessionFilterMode'))
      ? getState('sessionFilterMode')
      : 'all';
    if (filterMode === 'chat') {
      return { mode: 'chat' };
    }
    if (filterMode === 'project') {
      const wsInfo = getActiveWorkspaceInfo();
      return {
        mode: 'project',
        ...(wsInfo.activeWorkspaceId ? { workspaceId: wsInfo.activeWorkspaceId } : {}),
      };
    }
    return {};
  }

  function rerunSessionSearchIfActive() {
    if (!sessionSearchQuery) return;
    if (sessionSearchTimer) {
      clearTimeout(sessionSearchTimer);
      sessionSearchTimer = null;
    }
    void executeSessionFullTextSearch(sessionSearchQuery);
  }

  async function executeSessionFullTextSearch(query) {
    const clean = String(query ?? '').trim();
    if (!clean) {
      resetSessionFullTextSearch();
      renderSessions(getState('sessions'));
      return;
    }

    if (sessionSearchAbort) {
      try {
        sessionSearchAbort.abort();
      } catch {
        // Ignore abort errors.
      }
    }
    const mySeq = ++sessionSearchSeq;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    sessionSearchAbort = ac;
    sessionSearchQuery = clean;
    sessionSearchLoading = true;
    sessionSearchError = '';
    renderSessions(getState('sessions'));

    try {
      const filterParams = getSessionSearchFilterParams();
      const data = await api.searchSessions(clean, {
        limit: 20,
        ...filterParams,
        signal: ac?.signal,
      });
      if (mySeq !== sessionSearchSeq) return;
      sessionSearchResults = Array.isArray(data?.results) ? data.results : [];
    } catch (err) {
      if (err?.name === 'AbortError' || mySeq !== sessionSearchSeq) return;
      sessionSearchError = err?.message || '全文搜索失败';
      sessionSearchResults = [];
    } finally {
      if (mySeq === sessionSearchSeq) {
        sessionSearchAbort = null;
        sessionSearchLoading = false;
        renderSessions(getState('sessions'));
      }
    }
  }

  function scheduleSessionFullTextSearch(rawVal, immediate = false) {
    const clean = String(rawVal ?? '').trim();
    abortSessionSearch();
    if (!clean) {
      resetSessionFullTextSearch();
      renderSessions(getState('sessions'));
      return;
    }
    sessionSearchQuery = clean;
    sessionSearchLoading = true;
    sessionSearchError = '';
    renderSessions(getState('sessions'));
    if (immediate) {
      void executeSessionFullTextSearch(clean);
      return;
    }
    sessionSearchTimer = setTimeout(() => {
      sessionSearchTimer = null;
      void executeSessionFullTextSearch(clean);
    }, 250);
  }

  const sessionsBody = el('div', 'panel-body sessions-list');
  const sessionsFilterBar = createFilterBar(
    '筛选或全文搜索会话...',
    (val) => {
      sessionFilter = String(val ?? '').trim().toLowerCase();
      scheduleSessionFullTextSearch(val, false);
    },
    {
      onEnter: (val) => {
        sessionFilter = String(val ?? '').trim().toLowerCase();
        scheduleSessionFullTextSearch(val, true);
      },
      onClear: () => {
        sessionFilter = '';
        resetSessionFullTextSearch();
        renderSessions(getState('sessions'));
      },
    }
  );
  const sessionCreateRow = el('div', 'session-create-row');
  const newChatBtn = el('button', 'session-create-btn is-chat');
  newChatBtn.type = 'button';
  newChatBtn.title = '新建独立聊天（不绑定项目，记录永久保留）';
  newChatBtn.append(ICONS.plus(), el('span', '', '聊天'));
  newChatBtn.addEventListener('click', () => {
    editingSessionId = null;
    onNewSession?.({ mode: 'chat' });
  });

  const newProjectBtn = el('button', 'session-create-btn is-project');
  newProjectBtn.type = 'button';
  newProjectBtn.title = '在当前项目空间新建对话（含文件/终端/Git 工具）';
  newProjectBtn.append(ICONS.plus(), el('span', '', '项目对话'));
  newProjectBtn.addEventListener('click', () => {
    editingSessionId = null;
    onNewSession?.({ mode: 'project' });
  });

  sessionCreateRow.append(newChatBtn, newProjectBtn);

  const sessionFilterStrip = el('div', 'session-filter-strip');
  sessionFilterStrip.setAttribute('role', 'tablist');
  sessionFilterStrip.setAttribute('aria-label', '会话类型筛选');
  const sessionFilterButtons = new Map();
  for (const spec of SESSION_FILTER_MODES) {
    const btn = el('button', 'session-filter-btn', spec.label);
    btn.type = 'button';
    btn.dataset.filterMode = spec.key;
    btn.title = spec.title;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', spec.key === 'all' ? 'true' : 'false');
    btn.addEventListener('click', () => {
      if ((getState('sessionFilterMode') || 'all') === spec.key) return;
      setState({ sessionFilterMode: spec.key });
    });
    sessionFilterButtons.set(spec.key, btn);
    sessionFilterStrip.appendChild(btn);
  }

  sessionFilterStrip.addEventListener('keydown', (e) => {
    const keys = SESSION_FILTER_MODES.map((s) => s.key);
    const currentKey = ['all', 'chat', 'project'].includes(getState('sessionFilterMode'))
      ? getState('sessionFilterMode')
      : 'all';
    const curIdx = keys.indexOf(currentKey);
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % keys.length;
    else if (e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + keys.length) % keys.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = keys.length - 1;
    if (nextIdx < 0) return;
    e.preventDefault();
    const nextKey = keys[nextIdx];
    setState({ sessionFilterMode: nextKey });
    sessionFilterButtons.get(nextKey)?.focus();
  });

  function syncSessionFilterStrip(filterMode, wsInfo) {
    for (const [key, btn] of sessionFilterButtons.entries()) {
      const isActive = key === filterMode;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
      if (key === 'project' && wsInfo?.activeWorkspaceName) {
        btn.title = `仅显示「${wsInfo.activeWorkspaceName}」的对话`;
      }
    }
  }

  const sessionsArchiveBtn = createIconActionBtn(ICONS.archive(), '查看已归档会话', () => {
    showArchivedSessions = !showArchivedSessions;
    sessionsArchiveBtn.classList.toggle('is-active', showArchivedSessions);
    sessionsArchiveBtn.setAttribute('aria-pressed', showArchivedSessions ? 'true' : 'false');
    sessionsArchiveBtn.title = showArchivedSessions ? '返回活跃会话' : '查看已归档会话';
    void refreshSessions();
  });
  sessionsArchiveBtn.setAttribute('aria-pressed', 'false');

  const sessionsWorkspaceBtn = createIconActionBtn(ICONS.folder(), '新建或管理项目空间', () => {
    onOpenWorkspacePicker?.(sessionsWorkspaceBtn, { focus: 'create' });
  });
  const sessionsRefreshBtn = createIconActionBtn(ICONS.refresh(), '刷新会话列表', () => {
    refreshSessions();
  });

  const sessionsControls = el('div', 'panel-controls');
  sessionsControls.append(sessionCreateRow, sessionsFilterBar.wrap, sessionFilterStrip);

  // --- 1b. Collapsible Long-Term Memory Dock (inside Sessions pane) ---
  function clearMemoryDeleteConfirm() {
    confirmingMemoryDeleteId = null;
    if (confirmingMemoryDeleteTimer) {
      clearTimeout(confirmingMemoryDeleteTimer);
      confirmingMemoryDeleteTimer = null;
    }
  }

  const memoryDock = el('section', 'memory-dock');
  memoryDock.setAttribute('aria-label', '长期记忆');

  const memoryHeaderRow = el('div', 'memory-dock-header-row');
  const memoryToggleBtn = el('button', 'memory-dock-toggle');
  memoryToggleBtn.type = 'button';
  memoryToggleBtn.setAttribute('aria-expanded', 'false');
  const memoryChevron = el('span', 'section-chevron');
  memoryChevron.appendChild(ICONS.chevronRight());
  const memoryIcon = el('span', 'section-icon');
  memoryIcon.appendChild(ICONS.spark());
  const memoryTitleEl = el('span', 'section-title', '长期记忆');
  const memoryCountEl = el('span', 'section-count tabular-nums', '');
  memoryCountEl.hidden = true;
  memoryToggleBtn.append(memoryChevron, memoryIcon, memoryTitleEl, memoryCountEl);

  const memoryAtlasBtn = el('button', 'memory-atlas-btn', '图谱/去重');
  memoryAtlasBtn.type = 'button';
  memoryAtlasBtn.title = '打开 Memory Atlas（语义聚类、去重与 JSON 备份）';
  memoryAtlasBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    onOpenMemoryAtlas?.();
  });

  const memoryRefreshBtn = createIconActionBtn(ICONS.refresh(), '刷新长期记忆', (e) => {
    e.stopPropagation();
    void loadMemories({ query: memorySearchQuery, silent: false });
  }, 'memory-header-action');

  memoryHeaderRow.append(memoryToggleBtn, memoryAtlasBtn, memoryRefreshBtn);

  const memoryBody = el('div', 'memory-dock-body');
  memoryBody.hidden = true;

  const memoryToolbar = el('div', 'memory-toolbar');
  const memorySearchBar = createFilterBar(
    '搜索记忆...',
    (val) => {
      const q = String(val ?? '').trim();
      memorySearchQuery = q;
      void loadMemories({ query: q, silent: false });
    },
    {
      debounceMs: 250,
      onEnter: (val) => {
        const q = String(val ?? '').trim();
        memorySearchQuery = q;
        void loadMemories({ query: q, silent: false });
      },
      onClear: () => {
        memorySearchQuery = '';
        void loadMemories({ query: '', silent: false });
      },
    }
  );
  memorySearchBar.wrap.classList.add('memory-search-wrap');

  const memoryAddToggleBtn = el('button', 'memory-add-toggle', '+ 新增');
  memoryAddToggleBtn.type = 'button';
  memoryAddToggleBtn.title = '新增一条长期记忆';
  memoryAddToggleBtn.setAttribute('aria-expanded', 'false');
  memoryToolbar.append(memorySearchBar.wrap, memoryAddToggleBtn);

  const memoryAddForm = el('form', 'memory-add-form');
  memoryAddForm.hidden = true;

  const memoryFormRow = el('div', 'memory-form-row');
  const memoryKeyInput = el('input', 'memory-input');
  memoryKeyInput.type = 'text';
  memoryKeyInput.autocomplete = 'off';
  memoryKeyInput.placeholder = '键名（可选）';
  memoryKeyInput.setAttribute('aria-label', '记忆键名');

  const memoryCategorySelect = el('select', 'memory-select');
  memoryCategorySelect.setAttribute('aria-label', '记忆分类');
  for (const cat of MEMORY_CATEGORIES) {
    const opt = el('option', '', cat.label);
    opt.value = cat.value;
    memoryCategorySelect.appendChild(opt);
  }
  memoryCategorySelect.value = 'general';
  memoryFormRow.append(memoryKeyInput, memoryCategorySelect);

  const memoryContentInput = el('textarea', 'memory-textarea');
  memoryContentInput.rows = 2;
  memoryContentInput.placeholder = '输入要长期记住的事实、偏好或约定...';
  memoryContentInput.setAttribute('aria-label', '记忆内容');

  const memoryTagsInput = el('input', 'memory-input memory-tags-input');
  memoryTagsInput.type = 'text';
  memoryTagsInput.autocomplete = 'off';
  memoryTagsInput.placeholder = '标签（逗号分隔，可选，如 偏好, 规范）';
  memoryTagsInput.setAttribute('aria-label', '记忆标签');

  const memoryFormActions = el('div', 'memory-form-actions');
  const memoryCancelBtn = el('button', 'memory-cancel-btn', '取消');
  memoryCancelBtn.type = 'button';
  const memorySaveBtn = el('button', 'memory-save-btn', '保存记忆');
  memorySaveBtn.type = 'submit';
  memoryFormActions.append(memoryCancelBtn, memorySaveBtn);

  memoryAddForm.append(memoryFormRow, memoryContentInput, memoryTagsInput, memoryFormActions);

  const memoryListEl = el('div', 'memory-list');
  memoryBody.append(memoryToolbar, memoryAddForm, memoryListEl);
  memoryDock.append(memoryHeaderRow, memoryBody);

  function parseMemoryTagsInput(raw) {
    return String(raw || '')
      .split(/[,，]+/)
      .map((t) => t.replace(/^#+/, '').trim())
      .filter(Boolean)
      .slice(0, 8);
  }

  function syncMemoryAddForm() {
    memoryAddForm.hidden = !memoryAddOpen;
    memoryAddToggleBtn.setAttribute('aria-expanded', String(memoryAddOpen));
    memoryAddToggleBtn.textContent = memoryAddOpen ? '收起' : '+ 新增';
    memorySaveBtn.disabled = memorySaving;
    memorySaveBtn.textContent = memorySaving ? '保存中...' : '保存记忆';
    memoryKeyInput.disabled = memorySaving;
    memoryCategorySelect.disabled = memorySaving;
    memoryContentInput.disabled = memorySaving;
    memoryTagsInput.disabled = memorySaving;
  }

  function renderMemories() {
    memoryDock.classList.toggle('is-open', memoryOpen);
    memoryChevron.classList.toggle('is-expanded', memoryOpen);
    memoryToggleBtn.setAttribute('aria-expanded', String(memoryOpen));
    memoryBody.hidden = !memoryOpen;

    if (memoryLoaded && !memoryError) {
      memoryCountEl.hidden = false;
      memoryCountEl.textContent = String(memoryItems.length);
    } else if (!memoryLoaded) {
      memoryCountEl.hidden = true;
    }

    syncMemoryAddForm();
    memoryListEl.textContent = '';

    if (memoryLoading && !memoryItems.length) {
      memoryListEl.appendChild(el('div', 'panel-empty compact', '正在加载记忆...'));
      return;
    }
    if (memoryError) {
      memoryListEl.appendChild(el('div', 'panel-empty compact is-error', memoryError));
      return;
    }
    if (!memoryItems.length) {
      const msg = memorySearchQuery
        ? '没有匹配的长期记忆'
        : '暂无记忆。对话中 Q 会自动保存长期偏好，也可点“+ 新增”手动补充';
      memoryListEl.appendChild(el('div', 'panel-empty compact', msg));
      return;
    }

    for (const mem of memoryItems) {
      const idOrKey = mem?.id ?? mem?.key ?? '';
      if (!idOrKey) continue;
      const catKey = String(mem?.category || 'general').toLowerCase();
      const catLabel = MEMORY_CATEGORY_LABELS[catKey] || mem?.category || '通用';
      const displayKey = String(mem?.key || '').trim() || '记忆片段';
      const content = String(mem?.content || '').trim();
      const isConfirming = confirmingMemoryDeleteId === String(idOrKey);

      const card = el('div', 'memory-item');
      const top = el('div', 'memory-item-top');
      top.append(
        el('span', `memory-cat-pill cat-${catKey.replace(/[^a-z0-9_-]/g, '')}`, catLabel),
        el('span', 'memory-item-key', displayKey)
      );
      top.querySelector('.memory-item-key').title = displayKey;

      if (memorySearchQuery && mem?.matchType) {
        const mtLabel = mem.matchType === 'hybrid'
          ? '混合'
          : (mem.matchType === 'semantic' ? '语义' : '精确');
        const simPct = Number.isFinite(Number(mem.semanticSimilarity)) && Number(mem.semanticSimilarity) > 0
          ? ` ${Math.round(Number(mem.semanticSimilarity) * 100)}%`
          : '';
        const matchPill = el(
          'span',
          `memory-match-pill is-${String(mem.matchType).replace(/[^a-z]/g, '')}`,
          `${mtLabel}${simPct}`
        );
        matchPill.title = mem.matchType === 'hybrid'
          ? '全文 + 语义混合检索命中'
          : (mem.matchType === 'semantic' ? '语义相似度检索命中' : '关键词精确检索命中');
        top.appendChild(matchPill);
      }

      const editBtn = el('button', 'row-action-btn memory-edit-btn');
      editBtn.type = 'button';
      editBtn.title = '编辑记忆';
      editBtn.setAttribute('aria-label', `编辑记忆 ${displayKey}`);
      editBtn.appendChild(ICONS.pencil());
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        clearMemoryDeleteConfirm();
        editingMemoryId = editingMemoryId === String(idOrKey) ? null : String(idOrKey);
        renderMemories();
      });
      top.appendChild(editBtn);

      const delBtn = el('button', `row-action-btn danger-hover memory-del-btn${isConfirming ? ' is-confirming' : ''}`);
      delBtn.type = 'button';
      delBtn.title = isConfirming ? '再次点击确认删除此记忆' : '删除记忆';
      delBtn.setAttribute('aria-label', isConfirming ? '确认删除记忆' : `删除记忆 ${displayKey}`);
      delBtn.appendChild(ICONS.trash());
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const targetId = String(idOrKey);
        if (confirmingMemoryDeleteId !== targetId) {
          clearMemoryDeleteConfirm();
          confirmingMemoryDeleteId = targetId;
          confirmingMemoryDeleteTimer = setTimeout(() => {
            clearMemoryDeleteConfirm();
            renderMemories();
          }, 3200);
          renderMemories();
          showToast('再次点击垃圾桶图标确认删除该记忆', 'warning', 2800);
          return;
        }
        clearMemoryDeleteConfirm();
        try {
          await api.deleteMemory(idOrKey);
          showToast('已删除长期记忆', 'success');
          await loadMemories({ query: memorySearchQuery, silent: false });
        } catch (err) {
          showToast(`删除记忆失败：${err.message}`, 'error');
        }
      });
      top.appendChild(delBtn);
      card.appendChild(top);

      const tags = Array.isArray(mem?.tags)
        ? mem.tags.map((t) => String(t ?? '').trim()).filter(Boolean)
        : [];

      if (editingMemoryId === String(idOrKey)) {
        const editForm = el('form', 'memory-edit-form');
        const editRow = el('div', 'memory-form-row');

        const editCatSelect = el('select', 'memory-select');
        editCatSelect.setAttribute('aria-label', '编辑记忆分类');
        for (const cat of MEMORY_CATEGORIES) {
          const opt = el('option', '', cat.label);
          opt.value = cat.value;
          editCatSelect.appendChild(opt);
        }
        editCatSelect.value = MEMORY_CATEGORY_LABELS[catKey] ? catKey : 'general';

        const editTagsInput = el('input', 'memory-input memory-tags-input');
        editTagsInput.type = 'text';
        editTagsInput.placeholder = '标签（逗号分隔）';
        editTagsInput.value = tags.join(', ');
        editTagsInput.setAttribute('aria-label', '编辑记忆标签');

        editRow.append(editCatSelect, editTagsInput);

        const editTextarea = el('textarea', 'memory-textarea');
        editTextarea.rows = 3;
        editTextarea.value = content;
        editTextarea.setAttribute('aria-label', '编辑记忆内容');

        const editActions = el('div', 'memory-form-actions');
        const cancelEditBtn = el('button', 'memory-cancel-btn', '取消');
        cancelEditBtn.type = 'button';
        const saveEditBtn = el('button', 'memory-save-btn', '保存更改');
        saveEditBtn.type = 'submit';
        editActions.append(cancelEditBtn, saveEditBtn);

        cancelEditBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          editingMemoryId = null;
          renderMemories();
        });
        editTextarea.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            editingMemoryId = null;
            renderMemories();
          } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            editForm.requestSubmit();
          }
        });
        editForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          const nextContent = editTextarea.value.trim();
          if (!nextContent) {
            showToast('记忆内容不能为空', 'warning');
            editTextarea.focus();
            return;
          }
          saveEditBtn.disabled = true;
          saveEditBtn.textContent = '保存中...';
          try {
            await api.saveMemory({
              key: mem?.key || undefined,
              content: nextContent,
              category: editCatSelect.value || 'general',
              tags: parseMemoryTagsInput(editTagsInput.value),
            });
            editingMemoryId = null;
            showToast('已更新长期记忆', 'success', 1800);
            await loadMemories({ query: memorySearchQuery, silent: false });
          } catch (err) {
            saveEditBtn.disabled = false;
            saveEditBtn.textContent = '保存更改';
            showToast(`更新记忆失败：${err.message}`, 'error');
          }
        });

        editForm.append(editRow, editTextarea, editActions);
        card.appendChild(editForm);
        queueMicrotask(() => {
          if (editTextarea.isConnected) {
            editTextarea.focus();
            editTextarea.setSelectionRange(editTextarea.value.length, editTextarea.value.length);
          }
        });
      } else {
        if (content) {
          const contentEl = el('div', 'memory-item-content');
          contentEl.title = content;
          if (memorySearchQuery) {
            appendHighlightedSnippet(contentEl, content, memorySearchQuery);
          } else {
            contentEl.textContent = content;
          }
          card.appendChild(contentEl);
        }

        if (tags.length) {
          const tagsRow = el('div', 'memory-tags');
          for (const tag of tags.slice(0, 6)) {
            tagsRow.appendChild(el('span', 'memory-tag', tag));
          }
          card.appendChild(tagsRow);
        }
      }

      memoryListEl.appendChild(card);
    }
  }

  async function loadMemories({ query = memorySearchQuery, silent = false } = {}) {
    if (memorySearchAbort) {
      try {
        memorySearchAbort.abort();
      } catch {
        // Ignore abort errors.
      }
      memorySearchAbort = null;
    }
    const cleanQuery = String(query ?? '').trim();
    const mySeq = ++memorySearchSeq;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    memorySearchAbort = ac;

    if (!silent) {
      memoryLoading = true;
      memoryError = '';
      renderMemories();
    }

    try {
      const data = cleanQuery
        ? await api.searchMemories(cleanQuery, { limit: 20, signal: ac?.signal })
        : await api.listMemories({ limit: 50, signal: ac?.signal });
      if (mySeq !== memorySearchSeq) return;
      memoryItems = Array.isArray(data?.memories) ? data.memories : [];
      memoryLoaded = true;
      memoryError = '';
    } catch (err) {
      if (err?.name === 'AbortError' || mySeq !== memorySearchSeq) return;
      if (!silent) {
        memoryError = err?.message || '读取长期记忆失败';
      }
    } finally {
      if (mySeq === memorySearchSeq) {
        memorySearchAbort = null;
        if (!silent) memoryLoading = false;
        renderMemories();
      }
    }
  }

  memoryToggleBtn.addEventListener('click', () => {
    memoryOpen = !memoryOpen;
    renderMemories();
    if (memoryOpen && (!memoryLoaded || memoryError) && !memoryLoading) {
      void loadMemories({ query: memorySearchQuery, silent: false });
    }
  });

  memoryAddToggleBtn.addEventListener('click', () => {
    memoryAddOpen = !memoryAddOpen;
    syncMemoryAddForm();
    if (memoryAddOpen) {
      queueMicrotask(() => memoryContentInput.focus());
    }
  });

  memoryCancelBtn.addEventListener('click', () => {
    memoryAddOpen = false;
    memoryKeyInput.value = '';
    memoryContentInput.value = '';
    memoryTagsInput.value = '';
    memoryCategorySelect.value = 'general';
    syncMemoryAddForm();
  });

  memoryAddForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (memorySaving) return;
    const content = memoryContentInput.value.trim();
    const key = memoryKeyInput.value.trim();
    const category = memoryCategorySelect.value || 'general';
    const tags = parseMemoryTagsInput(memoryTagsInput.value);
    if (!content) {
      showToast('请输入记忆内容', 'warning');
      memoryContentInput.focus();
      return;
    }
    memorySaving = true;
    syncMemoryAddForm();
    try {
      await api.saveMemory({ key: key || undefined, content, category, tags });
      memoryKeyInput.value = '';
      memoryContentInput.value = '';
      memoryTagsInput.value = '';
      memoryCategorySelect.value = 'general';
      memoryAddOpen = false;
      showToast('已保存到长期记忆', 'success');
      await loadMemories({ query: memorySearchQuery, silent: false });
    } catch (err) {
      showToast(`保存记忆失败：${err.message}`, 'error');
    } finally {
      memorySaving = false;
      syncMemoryAddForm();
    }
  });

  mountPanelShell(
    panels.sessions,
    createPanelHeader('会话', [sessionsArchiveBtn, sessionsWorkspaceBtn, sessionsRefreshBtn]),
    sessionsBody,
    sessionsControls,
    memoryDock
  );

  function closeSessionActionMenu() {
    if (typeof activeSessionMenuCleanup === 'function') {
      activeSessionMenuCleanup();
      activeSessionMenuCleanup = null;
    }
    if (activeSessionMenuEl) {
      activeSessionMenuEl.remove();
      activeSessionMenuEl = null;
    }
  }

  function clearDeleteConfirm() {
    confirmingDeleteId = null;
    if (confirmingDeleteTimer) {
      clearTimeout(confirmingDeleteTimer);
      confirmingDeleteTimer = null;
    }
  }

  async function refreshSessions() {
    closeSessionActionMenu();
    try {
      const data = await api.listSessions(60, showArchivedSessions ? { archived: 'only' } : {});
      const list = Array.isArray(data?.sessions) ? data.sessions : [];
      setState({ sessions: list });
    } catch (err) {
      showToast(`刷新会话失败：${err.message}`, 'error');
    }
  }

  function buildSessionRow(session, { activeId, bucketLabel, wsInfo, showBadge }) {
    const sid = session?.sessionId;
    if (!sid) return null;
    const isActive = sid === activeId;
    const isEditing = editingSessionId === sid;
    const titleText = session?.title || '新对话';
    const entryCount =
      typeof session?.entryCount === 'number'
        ? session.entryCount
        : typeof session?.messageCount === 'number'
          ? session.messageCount
          : null;

    const row = el('div', `session-item${isActive ? ' is-active' : ''}${isEditing ? ' is-editing' : ''}`);
    row.dataset.sessionId = sid;

    const startInlineRename = (e) => {
      e.preventDefault();
      e.stopPropagation();
      clearDeleteConfirm();
      editingSessionId = sid;
      renderSessions(getState('sessions'));
    };

    const mainEl = isEditing
      ? el('div', 'session-item-main is-editing')
      : el('button', 'session-item-main');
    if (!isEditing) {
      mainEl.type = 'button';
      mainEl.title = `${titleText}（双击重命名）`;
      mainEl.addEventListener('click', () => {
        clearDeleteConfirm();
        editingSessionId = null;
        onSelectSession?.(sid, titleText);
      });
      mainEl.addEventListener('dblclick', startInlineRename);
    }

    const titleRow = el('div', 'session-item-title-row');
    const dot = el('span', 'session-item-dot');
    if (isEditing) {
      const input = el('input', 'session-title-input');
      input.type = 'text';
      input.maxLength = 60;
      input.value = titleText;
      input.setAttribute('aria-label', '重命名会话');

      let committed = false;
      const finishEdit = async (save) => {
        if (committed) return;
        committed = true;
        const nextTitle = input.value.trim();
        editingSessionId = null;
        if (save && nextTitle && nextTitle !== titleText) {
          input.disabled = true;
          try {
            await onRenameSession?.(sid, nextTitle);
          } finally {
            renderSessions(getState('sessions'));
          }
        } else {
          renderSessions(getState('sessions'));
        }
      };

      input.addEventListener('click', (e) => e.stopPropagation());
      input.addEventListener('dblclick', (e) => e.stopPropagation());
      input.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          void finishEdit(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          void finishEdit(false);
        }
      });
      input.addEventListener('blur', () => {
        void finishEdit(true);
      });

      titleRow.append(dot, input);
      queueMicrotask(() => {
        if (input.isConnected) {
          input.focus();
          input.select();
        }
      });
    } else {
      const titleSpan = el('span', 'session-item-title', titleText);
      titleRow.append(dot, titleSpan);
      if (session?.pinned) {
        const pinBadge = el('span', 'session-pin-badge', '置顶');
        pinBadge.title = '已置顶会话';
        titleRow.appendChild(pinBadge);
      }
    }

    const metaRow = el('div', 'session-item-meta');
    const timeText = formatSessionTimestamp(session?.updatedAt || session?.createdAt, bucketLabel);
    if (timeText) {
      metaRow.appendChild(el('span', 'session-item-time tabular-nums', timeText));
    }
    if (showBadge) {
      metaRow.appendChild(createSessionModeBadge(session, wsInfo));
    }
    if (entryCount !== null && entryCount > 0) {
      metaRow.appendChild(el('span', 'session-entry-badge tabular-nums', `${entryCount}`));
    }
    const sessionTags = Array.isArray(session?.tags)
      ? session.tags.map((t) => String(t ?? '').trim()).filter(Boolean)
      : [];
    if (sessionTags.length > 0) {
      for (const tag of sessionTags.slice(0, 3)) {
        metaRow.appendChild(el('span', 'session-tag-chip', `#${tag}`));
      }
      if (sessionTags.length > 3) {
        metaRow.appendChild(el('span', 'session-tag-chip is-more', `+${sessionTags.length - 3}`));
      }
    }

    mainEl.append(titleRow, metaRow);

    if (editingTagsSessionId === sid) {
      const tagForm = el('form', 'session-tags-editor');
      const tagInput = el('input', 'session-title-input');
      tagInput.type = 'text';
      tagInput.placeholder = '输入标签（逗号分隔，如 bugfix, release）';
      tagInput.value = sessionTags.join(', ');
      tagInput.setAttribute('aria-label', '编辑会话标签');
      const saveTagsBtn = el('button', 'primary-button small-button', '保存');
      saveTagsBtn.type = 'submit';
      const cancelTagsBtn = el('button', 'ghost-button small-button', '取消');
      cancelTagsBtn.type = 'button';
      tagForm.addEventListener('click', (e) => e.stopPropagation());
      cancelTagsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        editingTagsSessionId = null;
        renderSessions(getState('sessions'));
      });
      tagInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          editingTagsSessionId = null;
          renderSessions(getState('sessions'));
        }
      });
      tagForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const nextTags = tagInput.value
          .split(/[,，\s]+/)
          .map((t) => t.replace(/^#+/, '').trim())
          .filter(Boolean)
          .slice(0, 8);
        editingTagsSessionId = null;
        try {
          await api.updateSessionMeta(sid, { tags: nextTags });
          showToast('会话标签已更新', 'success', 1600);
          await refreshSessions();
        } catch (err) {
          showToast(`更新标签失败：${err.message}`, 'error');
        }
      });
      tagForm.append(tagInput, saveTagsBtn, cancelTagsBtn);
      mainEl.appendChild(tagForm);
      queueMicrotask(() => {
        if (tagInput.isConnected) {
          tagInput.focus();
          tagInput.select();
        }
      });
    }

    const actions = el('div', 'session-item-actions');

    const triggerExport = (format) => {
      const link = document.createElement('a');
      link.href = api.getExportSessionUrl(sid, { format, download: true });
      link.download = '';
      document.body.appendChild(link);
      link.click();
      link.remove();
      showToast(`正在导出 ${format.toUpperCase()}`, 'success', 1600);
    };

    const canFork = Boolean(session?.leafId);
    const isPinned = Boolean(session?.pinned);
    const isArchived = Boolean(session?.archived || showArchivedSessions);

    const pinBtn = el('button', `row-action-btn${isPinned ? ' is-pinned' : ''}`);
    pinBtn.type = 'button';
    pinBtn.title = isPinned ? '取消置顶' : '置顶会话';
    pinBtn.setAttribute('aria-label', isPinned ? `取消置顶 ${titleText}` : `置顶会话 ${titleText}`);
    pinBtn.appendChild(ICONS.pin());
    pinBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      closeSessionActionMenu();
      try {
        await api.updateSessionMeta(sid, { pinned: !isPinned });
        showToast(isPinned ? '已取消置顶' : '已置顶会话', 'success', 1600);
        await refreshSessions();
      } catch (err) {
        showToast(`更新置顶失败：${err.message}`, 'error');
      }
    });

    const moreBtn = el('button', 'row-action-btn session-more-btn');
    moreBtn.type = 'button';
    moreBtn.title = '更多操作（导出 / 标签 / 归档 / 重命名 / 分叉 / 删除）';
    moreBtn.setAttribute('aria-label', `更多操作 ${titleText}`);
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.appendChild(ICONS.more());
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (activeSessionMenuEl && activeSessionMenuEl.dataset.sessionId === sid) {
        closeSessionActionMenu();
        return;
      }
      closeSessionActionMenu();

      const menu = el('div', 'session-action-menu');
      menu.setAttribute('role', 'menu');
      menu.dataset.sessionId = sid;

      const addMenuItem = (label, iconNode, onClick, { danger = false, disabled = false } = {}) => {
        const item = el('button', `session-menu-item${danger ? ' is-danger' : ''}`);
        item.type = 'button';
        item.setAttribute('role', 'menuitem');
        item.disabled = disabled;
        if (iconNode) item.appendChild(iconNode);
        item.appendChild(el('span', '', label));
        item.addEventListener('click', (ev) => {
          ev.stopPropagation();
          onClick(item, ev);
        });
        menu.appendChild(item);
        return item;
      };

      addMenuItem('重命名', ICONS.pencil(), (item, ev) => {
        closeSessionActionMenu();
        startInlineRename(ev);
      });
      addMenuItem('编辑标签', ICONS.tag(), () => {
        closeSessionActionMenu();
        editingSessionId = null;
        editingTagsSessionId = sid;
        renderSessions(getState('sessions'));
      });
      addMenuItem(isArchived ? '取消归档' : '归档会话', ICONS.archive(), async () => {
        closeSessionActionMenu();
        try {
          await api.updateSessionMeta(sid, { archived: !isArchived });
          showToast(isArchived ? '已恢复到活跃会话' : '会话已归档', 'success', 1800);
          await refreshSessions();
        } catch (err) {
          showToast(`更新归档状态失败：${err.message}`, 'error');
        }
      });
      addMenuItem(canFork ? '分叉新会话' : '分叉（空会话不可用）', ICONS.fork(), async () => {
        closeSessionActionMenu();
        if (!session?.leafId) return;
        try {
          const res = await api.forkSession(sid, session.leafId);
          showToast('已创建分叉会话', 'success');
          await refreshSessions();
          if (res?.sessionId) {
            onSelectSession?.(res.sessionId, `${titleText} (分叉)`);
          }
        } catch (err) {
          showToast(`分叉失败：${err.message}`, 'error');
        }
      }, { disabled: !canFork });

      menu.appendChild(el('div', 'session-menu-sep'));
      addMenuItem('导出 Markdown (.md)', ICONS.download(), () => {
        closeSessionActionMenu();
        triggerExport('markdown');
      });
      addMenuItem('导出离线网页 (.html)', ICONS.download(), () => {
        closeSessionActionMenu();
        triggerExport('html');
      });
      addMenuItem('导出交互回放 (.replay.html)', ICONS.download(), () => {
        closeSessionActionMenu();
        triggerExport('replay');
      });
      addMenuItem('导出 JSONL (.jsonl)', ICONS.download(), () => {
        closeSessionActionMenu();
        triggerExport('jsonl');
      });
      menu.appendChild(el('div', 'session-menu-sep'));

      let confirmDel = false;
      addMenuItem('删除会话', ICONS.trash(), async (delItem) => {
        if (!confirmDel) {
          confirmDel = true;
          delItem.classList.add('is-confirming');
          const span = delItem.querySelector('span');
          if (span) span.textContent = '再次点击确认删除';
          return;
        }
        closeSessionActionMenu();
        const wasActive = sid === getState('sessionId');
        if (wasActive && getState('isStreaming')) {
          showToast('请先停止当前生成后再删除', 'warning');
          return;
        }
        const deletedSessionMode =
          session?.mode === 'chat' || session?.mode === 'project'
            ? session.mode
            : (wasActive && getState('sessionMode') === 'chat' ? 'chat' : 'project');
        try {
          try {
            await api.deleteSession(sid);
          } catch (delErr) {
            if (delErr?.status === 404) {
              await api.resetSession(sid);
            } else {
              throw delErr;
            }
          }
          showToast('会话已删除', 'success');
          await refreshSessions();
          if (wasActive && sid === getState('sessionId')) {
            await onNewSession?.({ mode: deletedSessionMode, quiet: true });
          }
        } catch (err) {
          showToast(`删除失败：${err.message}`, 'error');
        }
      }, { danger: true });

      document.body.appendChild(menu);
      const rect = moreBtn.getBoundingClientRect();
      const menuW = menu.offsetWidth || 184;
      const menuH = menu.offsetHeight || 260;
      const left = Math.max(8, Math.min(rect.right - menuW, window.innerWidth - menuW - 8));
      const top = rect.bottom + 4 + menuH <= window.innerHeight - 8
        ? rect.bottom + 4
        : Math.max(8, rect.top - menuH - 4);
      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;

      const onOutside = (ev) => {
        if (!menu.contains(ev.target) && !moreBtn.contains(ev.target)) {
          closeSessionActionMenu();
        }
      };
      const onKey = (ev) => {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          closeSessionActionMenu();
          moreBtn.focus();
        }
      };
      const onScroll = () => closeSessionActionMenu();
      document.addEventListener('pointerdown', onOutside, true);
      document.addEventListener('keydown', onKey, true);
      sessionsBody.addEventListener('scroll', onScroll, { passive: true });
      activeSessionMenuEl = menu;
      activeSessionMenuCleanup = () => {
        document.removeEventListener('pointerdown', onOutside, true);
        document.removeEventListener('keydown', onKey, true);
        sessionsBody.removeEventListener('scroll', onScroll);
      };
    });

    actions.append(pinBtn, moreBtn);
    row.append(mainEl, actions);
    return row;
  }

  function renderSessions(sessionsInput) {
    closeSessionActionMenu();
    const list = Array.isArray(sessionsInput) ? sessionsInput : [];
    const activeId = getState('sessionId');
    const filterMode = ['all', 'chat', 'project'].includes(getState('sessionFilterMode'))
      ? getState('sessionFilterMode')
      : 'all';
    const wsInfo = getActiveWorkspaceInfo();
    syncSessionFilterStrip(filterMode, wsInfo);
    sessionsBody.textContent = '';

    if (showArchivedSessions) {
      const banner = el('div', 'session-archive-banner');
      banner.appendChild(el('span', '', `已归档会话 (${list.length})`));
      const backBtn = el('button', 'ghost-button small-button', '返回活跃');
      backBtn.type = 'button';
      backBtn.addEventListener('click', () => {
        showArchivedSessions = false;
        sessionsArchiveBtn.classList.remove('is-active');
        sessionsArchiveBtn.setAttribute('aria-pressed', 'false');
        sessionsArchiveBtn.title = '查看已归档会话';
        void refreshSessions();
      });
      banner.appendChild(backBtn);
      sessionsBody.appendChild(banner);
    }

    const textFiltered = sessionFilter
      ? list.filter((s) => {
          const title = String(s?.title || '新对话').toLowerCase();
          const id = String(s?.sessionId || '').toLowerCase();
          const wsName = String(s?.workspaceName || '').toLowerCase();
          const tagsStr = Array.isArray(s?.tags) ? s.tags.join(' ').toLowerCase() : '';
          return (
            title.includes(sessionFilter) ||
            id.includes(sessionFilter) ||
            wsName.includes(sessionFilter) ||
            tagsStr.includes(sessionFilter)
          );
        })
      : list;

    const filtered =
      filterMode === 'chat'
        ? textFiltered.filter((s) => resolveSessionMode(s) === 'chat')
        : filterMode === 'project'
          ? textFiltered.filter((s) => isSessionInActiveProject(s, wsInfo))
          : textFiltered;

    if (editingSessionId && !filtered.some((s) => s?.sessionId === editingSessionId)) {
      editingSessionId = null;
    }

    const registeredWorkspaces = Array.isArray(getState('workspaces')) ? getState('workspaces') : [];
    const userWorkspaces = registeredWorkspaces.filter((w) => w && !w.isDefault);
    const showWorkspaceGroupsWhenEmpty =
      filterMode === 'all' && !sessionFilter && userWorkspaces.length > 0;

    if (!filtered.length && !showWorkspaceGroupsWhenEmpty) {
      let msg = '暂无历史会话，点击上方新建聊天或项目对话';
      if (sessionFilter) {
        msg =
          filterMode === 'chat'
            ? '没有匹配的聊天'
            : filterMode === 'project'
              ? '当前项目没有匹配的对话'
              : '没有标题匹配的会话';
      } else if (filterMode === 'chat') {
        msg = '暂无聊天记录，点击上方「+ 聊天」开始';
      } else if (filterMode === 'project') {
        msg = `「${wsInfo.activeWorkspaceName}」暂无对话，点击上方「+ 项目对话」开始`;
      }
      sessionsBody.appendChild(
        el('div', sessionSearchQuery ? 'panel-empty compact' : 'panel-empty', msg)
      );
    } else if (filterMode === 'all') {
      const chatItems = [];
      const projectItems = [];
      for (const session of filtered) {
        if (resolveSessionMode(session) === 'chat') {
          chatItems.push(session);
        } else {
          projectItems.push(session);
        }
      }

      if (chatItems.length > 0) {
        const groupEl = el('div', 'session-group session-group-chat');
        const groupHeader = el('div', 'session-group-header');
        groupHeader.title = '独立聊天（不绑定项目，记录永久保留）';
        groupHeader.append(
          el('span', 'session-group-label', '聊天'),
          el('span', 'session-group-count tabular-nums', String(chatItems.length))
        );
        groupEl.appendChild(groupHeader);

        for (const session of chatItems) {
          const bucketLabel = getDateBucket(session?.updatedAt || session?.createdAt);
          const row = buildSessionRow(session, {
            activeId,
            bucketLabel,
            wsInfo,
            showBadge: false,
          });
          if (row) groupEl.appendChild(row);
        }
        sessionsBody.appendChild(groupEl);
      }

      if (registeredWorkspaces.length > 0) {
        const wsById = new Map();
        const wsByPathNorm = new Map();
        const sessionsByWsId = new Map();
        for (const ws of registeredWorkspaces) {
          if (!ws?.id) continue;
          const idStr = String(ws.id);
          wsById.set(idStr, ws);
          sessionsByWsId.set(idStr, []);
          const normPath = normalizePathForCompare(ws.path);
          if (normPath) wsByPathNorm.set(normPath, idStr);
        }

        const orphanProjectItems = [];
        for (const session of projectItems) {
          const sidWs = session?.workspaceId ? String(session.workspaceId) : '';
          if (sidWs && sessionsByWsId.has(sidWs)) {
            sessionsByWsId.get(sidWs).push(session);
            continue;
          }
          if (!sidWs && session?.cwd) {
            const matchedWsId = wsByPathNorm.get(normalizePathForCompare(session.cwd));
            if (matchedWsId && sessionsByWsId.has(matchedWsId)) {
              sessionsByWsId.get(matchedWsId).push(session);
              continue;
            }
          }
          orphanProjectItems.push(session);
        }

        const orderedWorkspaces = [...registeredWorkspaces].sort((a, b) => {
          if (Boolean(a.active) !== Boolean(b.active)) return a.active ? -1 : 1;
          if (Boolean(a.isDefault) !== Boolean(b.isDefault)) return a.isDefault ? 1 : -1;
          return 0;
        });

        for (const ws of orderedWorkspaces) {
          if (!ws?.id) continue;
          const wsId = String(ws.id);
          const items = sessionsByWsId.get(wsId) || [];
          const wsNameLower = String(ws.name || '').toLowerCase();
          const wsMatchesFilter = !sessionFilter || wsNameLower.includes(sessionFilter);

          // Always show non-default user projects (even with 0 sessions) unless filtered out.
          // Show default app_root when active, has sessions, or matches filter when no user projects exist.
          const shouldShow = ws.isDefault
            ? (items.length > 0 || (ws.active && !sessionFilter && userWorkspaces.length === 0))
            : (items.length > 0 || wsMatchesFilter);
          if (!shouldShow) continue;

          const isCollapsed = collapsedProjectGroups.has(wsId);
          const isMissing = ws.exists === false;
          const groupEl = el(
            'div',
            `session-group session-group-project${ws.active ? ' is-active-workspace' : ''}`
          );
          groupEl.dataset.workspaceId = wsId;

          const groupHeader = el(
            'div',
            `session-group-header is-workspace${ws.active ? ' is-active' : ''}`
          );

          const headLeft = el('div', 'session-group-head-left');
          const chevBtn = el('button', 'session-group-chevron-btn');
          chevBtn.type = 'button';
          chevBtn.title = isCollapsed ? '展开项目会话' : '折叠项目会话';
          chevBtn.setAttribute('aria-expanded', String(!isCollapsed));
          const chevSpan = el('span', `section-chevron${isCollapsed ? '' : ' is-expanded'}`);
          chevSpan.appendChild(ICONS.chevronRight());
          chevBtn.appendChild(chevSpan);
          chevBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (collapsedProjectGroups.has(wsId)) collapsedProjectGroups.delete(wsId);
            else collapsedProjectGroups.add(wsId);
            renderSessions(getState('sessions'));
          });

          const wsBtn = el('button', 'session-group-ws-btn');
          wsBtn.type = 'button';
          wsBtn.disabled = isMissing;
          wsBtn.title = isMissing
            ? `${ws.path}（目录缺失）`
            : `${ws.name} · ${ws.path}${ws.active ? '（当前项目）' : '（点击切换到此项目）'}`;
          wsBtn.append(ICONS.folder(), el('span', 'session-group-label', ws.name || ws.path));
          if (ws.active) {
            wsBtn.appendChild(el('span', 'session-project-pill is-active', '当前'));
          } else if (isMissing) {
            wsBtn.appendChild(el('span', 'session-project-pill is-missing', '缺失'));
          }
          wsBtn.addEventListener('click', () => {
            if (isMissing) return;
            if (!ws.active || getState('sessionMode') === 'chat') {
              collapsedProjectGroups.delete(wsId);
              void onActivateWorkspace?.(wsId);
            } else {
              if (collapsedProjectGroups.has(wsId)) collapsedProjectGroups.delete(wsId);
              else collapsedProjectGroups.add(wsId);
              renderSessions(getState('sessions'));
            }
          });

          headLeft.append(chevBtn, wsBtn);

          const actionsWrap = el('div', 'session-group-actions');
          actionsWrap.appendChild(el('span', 'session-group-count tabular-nums', String(items.length)));

          const addSessionBtn = el('button', 'session-group-add-btn');
          addSessionBtn.type = 'button';
          addSessionBtn.disabled = isMissing;
          addSessionBtn.title = `在「${ws.name}」中新建对话`;
          addSessionBtn.setAttribute('aria-label', `在 ${ws.name} 中新建对话`);
          addSessionBtn.appendChild(ICONS.plus());
          addSessionBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (isMissing) return;
            collapsedProjectGroups.delete(wsId);
            void onActivateWorkspace?.(wsId, { forceNewSession: true });
          });
          actionsWrap.appendChild(addSessionBtn);

          groupHeader.append(headLeft, actionsWrap);
          groupEl.appendChild(groupHeader);

          if (!isCollapsed) {
            if (items.length === 0) {
              const emptyBtn = el('button', 'session-group-empty-btn');
              emptyBtn.type = 'button';
              emptyBtn.disabled = isMissing;
              emptyBtn.append(
                ICONS.plus(),
                el('span', '', isMissing ? '项目目录已缺失' : '暂无对话，点击开始')
              );
              emptyBtn.addEventListener('click', () => {
                if (isMissing) return;
                void onActivateWorkspace?.(wsId, { forceNewSession: true });
              });
              groupEl.appendChild(emptyBtn);
            } else {
              for (const session of items) {
                const bucketLabel = getDateBucket(session?.updatedAt || session?.createdAt);
                const row = buildSessionRow(session, {
                  activeId,
                  bucketLabel,
                  wsInfo,
                  showBadge: false,
                });
                if (row) groupEl.appendChild(row);
              }
            }
          }

          sessionsBody.appendChild(groupEl);
        }

        if (orphanProjectItems.length > 0) {
          const groupEl = el('div', 'session-group session-group-other-project');
          const groupHeader = el('div', 'session-group-header');
          groupHeader.title = '已移除或早期未关联 ID 的项目会话';
          groupHeader.append(
            el('span', 'session-group-label', '其他/历史项目'),
            el('span', 'session-group-count tabular-nums', String(orphanProjectItems.length))
          );
          groupEl.appendChild(groupHeader);

          for (const session of orphanProjectItems) {
            const bucketLabel = getDateBucket(session?.updatedAt || session?.createdAt);
            const row = buildSessionRow(session, {
              activeId,
              bucketLabel,
              wsInfo,
              showBadge: true,
            });
            if (row) groupEl.appendChild(row);
          }
          sessionsBody.appendChild(groupEl);
        }
      } else {
        // Fallback before workspaces list loads
        const currentProjectItems = [];
        const otherProjectItems = [];
        for (const session of projectItems) {
          if (isSessionInActiveProject(session, wsInfo)) currentProjectItems.push(session);
          else otherProjectItems.push(session);
        }
        const sections = [
          { key: 'current-project', label: wsInfo.activeWorkspaceName, title: wsInfo.activeWorkspaceRoot || wsInfo.activeWorkspaceName, items: currentProjectItems, showBadge: false },
          { key: 'other-project', label: '其他项目', title: '其他项目空间或早期未关联 ID 的项目会话', items: otherProjectItems, showBadge: true },
        ];
        for (const section of sections) {
          if (!section.items.length) continue;
          const groupEl = el('div', `session-group session-group-${section.key}`);
          const groupHeader = el('div', 'session-group-header');
          groupHeader.title = section.title;
          groupHeader.append(
            el('span', 'session-group-label', section.label),
            el('span', 'session-group-count tabular-nums', String(section.items.length))
          );
          groupEl.appendChild(groupHeader);
          for (const session of section.items) {
            const bucketLabel = getDateBucket(session?.updatedAt || session?.createdAt);
            const row = buildSessionRow(session, {
              activeId,
              bucketLabel,
              wsInfo,
              showBadge: section.showBadge,
            });
            if (row) groupEl.appendChild(row);
          }
          sessionsBody.appendChild(groupEl);
        }
      }
    } else {
      const groups = new Map([
        ['置顶', []],
        ['今天', []],
        ['昨天', []],
        ['更早', []],
      ]);
      for (const session of filtered) {
        if (session?.pinned) {
          groups.get('置顶').push(session);
        } else {
          const bucket = getDateBucket(session?.updatedAt || session?.createdAt);
          groups.get(bucket).push(session);
        }
      }

      for (const [label, items] of groups.entries()) {
        if (!items.length) continue;
        const groupEl = el('div', 'session-group');
        const groupHeader = el('div', 'session-group-header');
        groupHeader.append(
          el('span', 'session-group-label', label),
          el('span', 'session-group-count tabular-nums', String(items.length))
        );
        groupEl.appendChild(groupHeader);

        for (const session of items) {
          const row = buildSessionRow(session, {
            activeId,
            bucketLabel: label,
            wsInfo,
            showBadge: false,
          });
          if (row) groupEl.appendChild(row);
        }

        sessionsBody.appendChild(groupEl);
      }
    }

    if (sessionSearchQuery) {
      const ftsSection = el('div', 'session-fts-section');
      const ftsHeader = el('div', 'session-group-header session-fts-header');
      const ftsCountText = sessionSearchLoading ? '…' : String(sessionSearchResults.length);
      ftsHeader.append(
        el('span', 'session-group-label', '全文匹配'),
        el('span', 'session-group-count tabular-nums', ftsCountText)
      );
      ftsSection.appendChild(ftsHeader);

      if (sessionSearchLoading) {
        ftsSection.appendChild(el('div', 'panel-empty compact', '正在全文检索...'));
      } else if (sessionSearchError) {
        ftsSection.appendChild(el('div', 'panel-empty compact is-error', sessionSearchError));
      } else if (!sessionSearchResults.length) {
        ftsSection.appendChild(el('div', 'panel-empty compact', '未找到全文匹配内容'));
      } else {
        const ftsList = el('div', 'session-fts-list');
        for (const match of sessionSearchResults) {
          const sid = match?.sessionId;
          if (!sid) continue;
          const titleText = match?.title || '新对话';
          const roleMeta = resolveSessionRoleMeta(match?.role);
          const itemBtn = el(
            'button',
            `session-fts-item${sid === activeId ? ' is-active' : ''}`
          );
          itemBtn.type = 'button';
          itemBtn.title = `${titleText}`;
          itemBtn.addEventListener('click', () => {
            clearDeleteConfirm();
            editingSessionId = null;
            onSelectSession?.(sid, titleText);
          });

          const topRow = el('div', 'session-fts-top');
          topRow.append(
            el('span', `session-fts-role role-${roleMeta.tone}`, roleMeta.label),
            el('span', 'session-fts-title', titleText)
          );
          if (filterMode === 'all') {
            topRow.appendChild(createSessionModeBadge(match, wsInfo, { compact: true }));
          }
          const tsLabel = formatSessionTimestamp(
            match?.timestamp,
            getDateBucket(match?.timestamp)
          );
          if (tsLabel) {
            topRow.appendChild(el('span', 'session-fts-time tabular-nums', tsLabel));
          }
          itemBtn.appendChild(topRow);

          const snippetText = String(match?.snippet ?? '').trim();
          if (snippetText) {
            const snippetEl = el('div', 'session-fts-snippet');
            appendHighlightedSnippet(snippetEl, snippetText, sessionSearchQuery);
            itemBtn.appendChild(snippetEl);
          }

          ftsList.appendChild(itemBtn);
        }
        ftsSection.appendChild(ftsList);
      }

      sessionsBody.appendChild(ftsSection);
    }
  }

  // --- 2. Explorer Panel ---
  const explorerBody = el('div', 'panel-body file-tree');
  const explorerFilterBar = createFilterBar('过滤已加载文件...', (val) => {
    explorerFilter = val.trim().toLowerCase();
    renderExplorer();
  });
  const explorerWorkspaceBtn = createIconActionBtn(ICONS.plus(), '创建或切换项目空间', () => {
    onOpenWorkspacePicker?.(explorerWorkspaceBtn, { focus: 'create' });
  });
  const explorerCollapseBtn = createIconActionBtn(ICONS.collapseAll(), '全部折叠', () => {
    expandedDirs.clear();
    renderExplorer();
  });
  const explorerRefreshBtn = createIconActionBtn(ICONS.refresh(), '刷新文件树', () => {
    refreshExplorer(true);
  });

  // Permanent multi-project switcher list inside Explorer
  const explorerWorkspacesBox = el('section', 'explorer-workspaces-box is-open');
  explorerWorkspacesBox.setAttribute('aria-label', '项目空间列表');
  const explorerWsHead = el('div', 'explorer-workspaces-head');
  const explorerWsToggle = el('button', 'explorer-workspaces-toggle');
  explorerWsToggle.type = 'button';
  explorerWsToggle.setAttribute('aria-expanded', 'true');
  const explorerWsChev = el('span', 'section-chevron is-expanded');
  explorerWsChev.appendChild(ICONS.chevronRight());
  const explorerWsTitle = el('span', '', '项目空间');
  const explorerWsCount = el('span', 'section-count tabular-nums', '0');
  explorerWsToggle.append(explorerWsChev, explorerWsTitle, explorerWsCount);
  explorerWsToggle.addEventListener('click', () => {
    explorerWorkspacesOpen = !explorerWorkspacesOpen;
    renderExplorerWorkspaces();
  });

  const explorerWsAddBtn = el('button', 'explorer-workspaces-add-btn', '+ 新建');
  explorerWsAddBtn.type = 'button';
  explorerWsAddBtn.title = '新建或打开项目空间';
  explorerWsAddBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    onOpenWorkspacePicker?.(explorerWsAddBtn, { focus: 'create' });
  });
  explorerWsHead.append(explorerWsToggle, explorerWsAddBtn);

  const explorerWsList = el('div', 'explorer-workspaces-list');
  explorerWorkspacesBox.append(explorerWsHead, explorerWsList);

  const explorerActiveRootEl = el('div', 'explorer-active-root');
  const explorerActiveRootName = el('span', 'explorer-active-root-name', '');
  const explorerActiveRootPath = el('span', 'explorer-active-root-path', '');
  explorerActiveRootEl.append(explorerActiveRootName, explorerActiveRootPath);

  function renderExplorerWorkspaces() {
    const list = Array.isArray(getState('workspaces')) ? getState('workspaces') : [];
    const wsInfo = getActiveWorkspaceInfo();

    explorerWorkspacesBox.classList.toggle('is-open', explorerWorkspacesOpen);
    explorerWsChev.classList.toggle('is-expanded', explorerWorkspacesOpen);
    explorerWsToggle.setAttribute('aria-expanded', String(explorerWorkspacesOpen));
    explorerWsCount.textContent = String(list.length);
    explorerWsList.hidden = !explorerWorkspacesOpen;

    explorerActiveRootName.textContent = wsInfo.activeWorkspaceName || '当前项目';
    explorerActiveRootPath.textContent = wsInfo.activeWorkspaceRoot || '';
    explorerActiveRootEl.title = wsInfo.activeWorkspaceRoot
      ? `${wsInfo.activeWorkspaceName} · ${wsInfo.activeWorkspaceRoot}`
      : wsInfo.activeWorkspaceName;

    explorerWsList.textContent = '';
    if (list.length === 0) {
      explorerWsList.appendChild(el('div', 'panel-empty compact', '正在加载项目空间...'));
      return;
    }

    for (const ws of list) {
      if (!ws?.id) continue;
      const isMissing = ws.exists === false;
      const isEditingWs = !ws.isDefault && editingWorkspaceId === ws.id;
      const isConfirmingWs = !ws.isDefault && confirmingDeleteWsId === ws.id;
      const row = el('div', `explorer-ws-row${ws.active ? ' is-active' : ''}${isEditingWs ? ' is-editing' : ''}`);
      row.dataset.workspaceId = ws.id;

      if (isEditingWs) {
        const input = el('input', 'explorer-ws-rename-input');
        input.type = 'text';
        input.maxLength = 80;
        input.value = ws.name || '';
        input.setAttribute('aria-label', '重命名项目空间');

        let committed = false;
        const finishEdit = async (save) => {
          if (committed) return;
          committed = true;
          const nextName = input.value.trim();
          editingWorkspaceId = null;
          if (save && nextName && nextName !== (ws.name || '').trim()) {
            input.disabled = true;
            try {
              await onRenameWorkspace?.(ws.id, nextName);
            } finally {
              renderExplorerWorkspaces();
            }
          } else {
            renderExplorerWorkspaces();
          }
        };

        input.addEventListener('click', (e) => e.stopPropagation());
        input.addEventListener('keydown', (e) => {
          if (e.isComposing) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            void finishEdit(true);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            void finishEdit(false);
          }
        });
        input.addEventListener('blur', () => {
          void finishEdit(true);
        });

        row.appendChild(input);
        queueMicrotask(() => {
          if (input.isConnected) {
            input.focus();
            input.select();
          }
        });
      } else {
        const pickBtn = el('button', 'explorer-ws-pick');
        pickBtn.type = 'button';
        pickBtn.disabled = isMissing;
        pickBtn.title = isMissing
          ? `${ws.path}（目录缺失）`
          : (ws.isDefault ? ws.path : `${ws.path}（双击重命名）`);
        pickBtn.append(ICONS.folder(), el('span', 'explorer-ws-name', ws.name || ws.path));

        if (ws.isDefault) {
          pickBtn.appendChild(el('span', 'session-project-pill', '本体'));
        }
        if (ws.active) {
          pickBtn.appendChild(el('span', 'session-project-pill is-active', '当前'));
        } else if (isMissing) {
          pickBtn.appendChild(el('span', 'session-project-pill is-missing', '缺失'));
        }

        pickBtn.addEventListener('click', () => {
          if (isMissing) return;
          clearWorkspaceDeleteConfirm();
          void onActivateWorkspace?.(ws.id);
        });
        if (!ws.isDefault) {
          pickBtn.addEventListener('dblclick', (e) => {
            e.preventDefault();
            e.stopPropagation();
            clearWorkspaceDeleteConfirm();
            editingWorkspaceId = ws.id;
            renderExplorerWorkspaces();
          });
        }
        row.appendChild(pickBtn);

        if (!ws.isDefault) {
          const renameBtn = el('button', 'explorer-ws-rename');
          renameBtn.type = 'button';
          renameBtn.title = '重命名项目显示名称（不修改磁盘目录）';
          renameBtn.setAttribute('aria-label', `重命名项目 ${ws.name || ws.path}`);
          renameBtn.appendChild(ICONS.pencil());
          renameBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            clearWorkspaceDeleteConfirm();
            editingWorkspaceId = ws.id;
            renderExplorerWorkspaces();
          });

          const delBtn = el('button', `explorer-ws-del${isConfirmingWs ? ' is-confirming' : ''}`, isConfirmingWs ? '确认' : '×');
          delBtn.type = 'button';
          delBtn.title = isConfirmingWs
            ? '再次点击确认从列表移除（不会删除磁盘文件）'
            : '从列表移除（不会删除磁盘文件）';
          delBtn.setAttribute(
            'aria-label',
            isConfirmingWs ? `确认移除项目 ${ws.name || ws.path}` : `从列表移除项目 ${ws.name || ws.path}`
          );
          delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (confirmingDeleteWsId !== ws.id) {
              clearWorkspaceDeleteConfirm();
              confirmingDeleteWsId = ws.id;
              confirmingDeleteWsTimer = setTimeout(() => {
                clearWorkspaceDeleteConfirm();
                renderExplorerWorkspaces();
              }, 3200);
              renderExplorerWorkspaces();
              showToast(`再次点击确认从列表移除「${ws.name || ws.path}」（不删磁盘文件）`, 'warning', 2800);
              return;
            }
            clearWorkspaceDeleteConfirm();
            void onDeleteWorkspace?.(ws.id);
          });
          row.append(renameBtn, delBtn);
        }
      }

      explorerWsList.appendChild(row);
    }
  }

  const explorerControls = el('div', 'panel-controls');
  explorerControls.append(explorerWorkspacesBox, explorerActiveRootEl, explorerFilterBar.wrap);

  mountPanelShell(
    panels.explorer,
    createPanelHeader('资源管理器', [explorerWorkspaceBtn, explorerCollapseBtn, explorerRefreshBtn]),
    explorerBody,
    explorerControls
  );

  function storeDirEntries(rootDir, entries) {
    const cleanRoot = normalizePath(rootDir);
    const direct = [];
    const nestedBuckets = new Map();

    for (const raw of Array.isArray(entries) ? entries : []) {
      const entryPath = normalizePath(raw?.path || (cleanRoot ? `${cleanRoot}/${raw?.name}` : raw?.name));
      if (!entryPath) continue;
      const { name, dir } = splitPath(entryPath);
      const item = {
        name: raw?.name || name,
        path: entryPath,
        type: raw?.type === 'dir' ? 'dir' : 'file',
        size: raw?.size ?? null,
        ext: raw?.ext || '',
      };

      if (dir === cleanRoot) {
        direct.push(item);
      } else {
        if (!nestedBuckets.has(dir)) nestedBuckets.set(dir, []);
        nestedBuckets.get(dir).push(item);
      }
    }

    const sortEntries = (arr) =>
      arr.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
      });

    dirCache.set(cleanRoot, sortEntries(direct));
    for (const [subDir, subItems] of nestedBuckets.entries()) {
      if (!dirCache.has(subDir)) {
        dirCache.set(subDir, sortEntries(subItems));
      }
    }
  }

  async function loadExplorerDir(dirPath, force = false) {
    const clean = normalizePath(dirPath);
    if (!force && dirCache.has(clean)) return;
    if (loadingDirs.has(clean)) return;

    const mySeq = explorerSeq;
    loadingDirs.add(clean);
    explorerError = '';
    if (clean === '' && (dirCache.get('')?.length ?? 0) === 0) {
      renderExplorer();
    }

    try {
      const data = await api.getWorkspaceTree(clean, 1);
      if (mySeq !== explorerSeq) return;
      storeDirEntries(clean, data?.entries || []);
      if (clean === '') {
        explorerLoaded = true;
        explorerLastLoadedAt = Date.now();
        explorerDirty = false;
      }
    } catch (err) {
      if (mySeq !== explorerSeq) return;
      explorerError = err.message || '加载目录失败';
      showToast(`读取目录失败：${explorerError}`, 'error');
    } finally {
      if (mySeq === explorerSeq) {
        loadingDirs.delete(clean);
        renderExplorer();
      }
    }
  }

  async function refreshExplorer(force = true, { resetExpanded = false } = {}) {
    if (resetExpanded) {
      explorerSeq += 1;
      loadingDirs.clear();
      expandedDirs.clear();
      explorerFilter = '';
      explorerFilterBar.cancelPending();
      explorerFilterBar.input.value = '';
      explorerFilterBar.clearBtn.hidden = true;
      activeFilePath = '';
      activeDiffPath = null;
      explorerError = '';
      dirCache.clear();
      explorerLoaded = false;
      explorerLastLoadedAt = 0;
      explorerDirty = false;
    } else if (force) {
      explorerSeq += 1;
      loadingDirs.clear();
      explorerLastLoadedAt = 0;
      explorerDirty = false;
      if ((dirCache.get('')?.length ?? 0) === 0) {
        dirCache.clear();
        explorerLoaded = false;
      }
    }
    const mySeq = explorerSeq;
    await loadExplorerDir('', force);
    if (mySeq !== explorerSeq) return;
    // Reload previously expanded folders so the user keeps context
    if (force && !resetExpanded) {
      if (!explorerError && !explorerFilter) {
        for (const cachedDir of Array.from(dirCache.keys())) {
          if (cachedDir !== '' && !expandedDirs.has(cachedDir)) {
            dirCache.delete(cachedDir);
          }
        }
      }
      if (expandedDirs.size) {
        const toReload = Array.from(expandedDirs);
        await Promise.allSettled(toReload.map((d) => loadExplorerDir(d, true)));
      }
    }
  }

  function markExplorerDirty() {
    explorerDirty = true;
    if (getState('leftOpen') && getState('activeView') === 'explorer') {
      void refreshExplorer(true);
    }
  }

  function entryMatchesFilter(entry) {
    if (!explorerFilter) return true;
    const nameLower = entry.name.toLowerCase();
    const pathLower = entry.path.toLowerCase();
    if (nameLower.includes(explorerFilter) || pathLower.includes(explorerFilter)) {
      return true;
    }
    if (entry.type === 'dir' && dirCache.has(entry.path)) {
      return dirCache.get(entry.path).some((child) => entryMatchesFilter(child));
    }
    return false;
  }

  function renderTreeBranch(parentPath, depth, fragment) {
    const entries = dirCache.get(parentPath) || [];
    for (const entry of entries) {
      if (!entryMatchesFilter(entry)) continue;

      const isDir = entry.type === 'dir';
      const isExpanded = isDir && (expandedDirs.has(entry.path) || Boolean(explorerFilter && dirCache.has(entry.path)));
      const gitMeta = gitStatusByPath.get(entry.path);

      const row = el(
        'div',
        `tree-row ${isDir ? 'is-dir' : 'is-file'}${!isDir && entry.path === activeFilePath ? ' is-active' : ''}`
      );
      row.dataset.path = entry.path;
      row.style.setProperty('--tree-depth', String(depth));
      row.title = entry.path;

      const chevron = el('span', `tree-chevron${isExpanded ? ' is-expanded' : ''}${isDir ? '' : ' is-spacer'}`);
      if (isDir) chevron.appendChild(ICONS.chevronRight());

      row.appendChild(chevron);

      if (isDir) {
        const folderIcon = el('span', 'tree-folder-icon');
        folderIcon.appendChild(ICONS.folder());
        row.appendChild(folderIcon);
      } else {
        const extInfo = getExtInfo(entry.name, entry.ext);
        const badge = el('span', `file-ext-badge tone-${extInfo.tone}`, extInfo.label);
        badge.dataset.ext = extInfo.tone;
        row.appendChild(badge);
      }

      const label = el('span', 'tree-label', entry.name);
      row.appendChild(label);

      if (gitMeta) {
        const pill = el('span', `tree-git-dot git-status-${gitMeta.tone}`, gitMeta.code);
        pill.title = gitMeta.label;
        row.appendChild(pill);
      }

      if (isDir && loadingDirs.has(entry.path)) {
        row.appendChild(el('span', 'tree-loading-dot', '...'));
      }

      if (!isDir) {
        const mentionBtn = el('button', 'tree-mention-btn');
        mentionBtn.type = 'button';
        mentionBtn.title = `引用 @${entry.path}`;
        mentionBtn.setAttribute('aria-label', `插入 @${entry.path}`);
        mentionBtn.appendChild(ICONS.plus());
        mentionBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          onInsertMention?.(entry.path);
          showToast(`已附加 @${entry.path}`, 'info', 1800);
        });
        row.appendChild(mentionBtn);
      }

      row.addEventListener('click', async () => {
        if (isDir) {
          if (expandedDirs.has(entry.path)) {
            expandedDirs.delete(entry.path);
            renderExplorer();
          } else {
            expandedDirs.add(entry.path);
            if (!dirCache.has(entry.path)) {
              renderExplorer();
              await loadExplorerDir(entry.path);
            } else {
              renderExplorer();
            }
          }
        } else {
          activeFilePath = entry.path;
          renderExplorer();
          onOpenFile?.(entry.path);
        }
      });

      fragment.appendChild(row);

      if (isExpanded && dirCache.has(entry.path)) {
        renderTreeBranch(entry.path, depth + 1, fragment);
      }
    }
  }

  function renderExplorer() {
    explorerBody.textContent = '';

    if (loadingDirs.has('') && !explorerLoaded) {
      explorerBody.appendChild(el('div', 'panel-empty', '正在读取工作区目录...'));
      return;
    }
    if (explorerError && !explorerLoaded) {
      explorerBody.appendChild(el('div', 'panel-empty is-error', explorerError));
      return;
    }
    if (!dirCache.has('')) {
      explorerBody.appendChild(el('div', 'panel-empty', '展开面板以加载工作区文件'));
      return;
    }

    const fragment = document.createDocumentFragment();
    renderTreeBranch('', 0, fragment);

    if (!fragment.childNodes.length) {
      const msg = explorerFilter ? '没有匹配的文件' : '工作区为空';
      explorerBody.appendChild(el('div', 'panel-empty', msg));
      return;
    }
    explorerBody.appendChild(fragment);
  }

  // --- 3. Git Changes Panel ---
  const gitBody = el('div', 'panel-body git-panel-body');
  const gitRefreshBtn = createIconActionBtn(ICONS.refresh(), '刷新 Git 状态', () => {
    refreshGit();
  });

  mountPanelShell(panels.git, createPanelHeader('源代码管理', [gitRefreshBtn]), gitBody);

  async function refreshGit() {
    const mySeq = ++gitSeq;
    gitLoading = true;
    gitError = '';
    renderGit(getState('git'));
    try {
      const data = await api.getGitOverview();
      if (mySeq !== gitSeq) return;
      setState({ git: data });
    } catch (err) {
      if (mySeq !== gitSeq) return;
      gitError = err.message || '读取 Git 状态失败';
      showToast(`Git 状态读取失败：${gitError}`, 'error');
    } finally {
      if (mySeq === gitSeq) {
        gitLoading = false;
        renderGit(getState('git'));
      }
    }
  }

  function renderGit(gitData) {
    gitBody.textContent = '';
    gitStatusByPath = new Map();

    const changes = Array.isArray(gitData?.changes) ? gitData.changes : [];
    for (const c of changes) {
      if (c?.path) {
        gitStatusByPath.set(normalizePath(c.path), resolveGitStatusMeta(c));
      }
    }

    if (gitLoading && !gitData) {
      gitBody.appendChild(el('div', 'panel-empty', '正在检查 Git 状态...'));
      return;
    }
    if (gitError && !gitData) {
      gitBody.appendChild(el('div', 'panel-empty is-error', gitError));
      return;
    }
    if (!gitData) {
      gitBody.appendChild(el('div', 'panel-empty', '等待读取 Git 信息...'));
      return;
    }
    if (!gitData.isRepo) {
      gitBody.appendChild(el('div', 'panel-empty', '当前工作区不是 Git 仓库'));
      return;
    }

    // Branch & Diff Summary Card
    const summary = el('div', 'git-summary-card');
    const branchRow = el('div', 'git-branch-row');
    const branchChip = el('span', 'git-branch-name');
    branchChip.append(ICONS.branch(), el('span', '', gitData.branch || 'HEAD'));
    branchRow.appendChild(branchChip);

    const ahead = Number(gitData.ahead || 0);
    const behind = Number(gitData.behind || 0);
    if (ahead > 0 || behind > 0) {
      const syncText = [ahead > 0 ? `↑${ahead}` : '', behind > 0 ? `↓${behind}` : '']
        .filter(Boolean)
        .join(' ');
      const syncBadge = el('span', 'git-sync-badge tabular-nums', syncText);
      syncBadge.title = `领先 ${ahead} 个提交，落后 ${behind} 个提交`;
      branchRow.appendChild(syncBadge);
    }

    const countBadge = el('span', 'git-count-badge tabular-nums', `${changes.length}`);
    branchRow.appendChild(countBadge);
    summary.appendChild(branchRow);

    const fullDiffBtn = el('button', 'git-full-diff-btn');
    fullDiffBtn.type = 'button';
    fullDiffBtn.append(ICONS.diff(), el('span', '', '查看完整 Diff'));
    fullDiffBtn.addEventListener('click', () => {
      activeDiffPath = '';
      renderGit(getState('git'));
      onOpenDiff?.('');
    });
    summary.appendChild(fullDiffBtn);

    if (typeof onOpenWorktrees === 'function' || typeof onOpenBestOfN === 'function') {
      const toolRow = el('div', 'git-quick-tools-row');
      if (typeof onOpenWorktrees === 'function') {
        const wtBtn = el('button', 'git-quick-tool-btn');
        wtBtn.type = 'button';
        wtBtn.title = '打开 Git Worktree 隔离分支管理 (/worktree)';
        wtBtn.append(ICONS.branch(), el('span', '', 'Worktrees'));
        wtBtn.addEventListener('click', () => onOpenWorktrees());
        toolRow.appendChild(wtBtn);
      }
      if (typeof onOpenBestOfN === 'function') {
        const bonBtn = el('button', 'git-quick-tool-btn');
        bonBtn.type = 'button';
        bonBtn.title = '启动 Best-of-N 多候选并行方案对比 (/best-of-n)';
        bonBtn.append(ICONS.layers(), el('span', '', 'Best-of-N'));
        bonBtn.addEventListener('click', () => onOpenBestOfN());
        toolRow.appendChild(bonBtn);
      }
      summary.appendChild(toolRow);
    }

    gitBody.appendChild(summary);

    if (!changes.length) {
      const cleanBox = el('div', 'panel-empty git-clean-state');
      const iconWrap = el('span', 'git-clean-icon');
      iconWrap.appendChild(ICONS.check());
      cleanBox.append(iconWrap, el('span', '', '工作区干净，无未提交改动'));
      gitBody.appendChild(cleanBox);
      return;
    }

    const listEl = el('div', 'git-changes-list');
    for (const change of changes) {
      const relPath = normalizePath(change?.path || '');
      if (!relPath) continue;
      const { name, dir } = splitPath(relPath);
      const statusMeta = resolveGitStatusMeta(change);

      const row = el('div', `git-change-row${activeDiffPath === relPath ? ' is-active' : ''}`);
      row.title = `${relPath} (${statusMeta.label})`;

      const textCol = el('div', 'git-change-text');
      textCol.appendChild(el('span', 'git-change-name', name));
      if (dir) {
        textCol.appendChild(el('span', 'git-change-dir', dir));
      }

      const mentionBtn = el('button', 'row-action-btn git-mention-btn');
      mentionBtn.type = 'button';
      mentionBtn.title = `引用 @${relPath}`;
      mentionBtn.setAttribute('aria-label', `插入 @${relPath}`);
      mentionBtn.appendChild(ICONS.plus());
      mentionBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        onInsertMention?.(relPath);
        showToast(`已附加 @${relPath}`, 'info', 1800);
      });

      const pill = el('span', `git-status-pill git-status-${statusMeta.tone}`, statusMeta.code);
      pill.title = statusMeta.label;

      row.append(textCol, mentionBtn, pill);
      row.addEventListener('click', () => {
        activeDiffPath = relPath;
        renderGit(getState('git'));
        onOpenDiff?.(relPath);
      });
      listEl.appendChild(row);
    }
    gitBody.appendChild(listEl);

    // Keep explorer git badges in sync if explorer has already loaded
    if (explorerLoaded && getState('activeView') === 'explorer') {
      renderExplorer();
    }
  }

  // --- 4. Tools / Skills / Context Panel ---
  const toolsBody = el('div', 'panel-body tools-panel-body');
  const toolsFilterBar = createFilterBar('过滤工具 / 技能 / 上下文...', (val) => {
    toolsFilter = val.trim().toLowerCase();
    renderToolsPanel();
  });
  const toolsRefreshBtn = createIconActionBtn(ICONS.refresh(), '刷新工具、技能与上下文', () => {
    refreshTools();
  });

  mountPanelShell(
    panels.tools,
    createPanelHeader('工具与上下文', [toolsRefreshBtn]),
    toolsBody,
    el('div', 'panel-controls')
  );
  panels.tools?.querySelector('.panel-controls')?.appendChild(toolsFilterBar.wrap);

  async function refreshTools() {
    const mySeq = ++toolsSeq;
    toolsLoading = true;
    renderToolsPanel();
    const results = await Promise.allSettled([
      api.getTools(),
      api.getWorkspaceSkills(),
      api.getWorkspaceContext(),
    ]);
    if (mySeq !== toolsSeq) return;
    const patch = {};
    if (results[0].status === 'fulfilled' && results[0].value) {
      patch.tools = Array.isArray(results[0].value.tools) ? results[0].value.tools : [];
      patch.enabledPacks = results[0].value.enabledPacks ?? [];
    }
    if (results[1].status === 'fulfilled' && results[1].value) {
      patch.skills = Array.isArray(results[1].value.skills) ? results[1].value.skills : [];
    }
    if (results[2].status === 'fulfilled' && results[2].value) {
      patch.contextFiles = Array.isArray(results[2].value.contextFiles)
        ? results[2].value.contextFiles
        : [];
    }
    toolsLoading = false;
    setState(patch);
    renderToolsPanel();
  }

  function createCollapsibleSection(id, title, count, iconEl, buildContent) {
    const isOpen = openToolSections.has(id) || Boolean(toolsFilter);
    const section = el('section', `panel-section${isOpen ? ' is-open' : ''}`);

    const head = el('button', 'panel-section-header');
    head.type = 'button';
    head.setAttribute('aria-expanded', String(isOpen));

    const chev = el('span', `section-chevron${isOpen ? ' is-expanded' : ''}`);
    chev.appendChild(ICONS.chevronRight());
    const icon = el('span', 'section-icon');
    icon.appendChild(iconEl);
    const titleEl = el('span', 'section-title', title);
    const countEl = el('span', 'section-count tabular-nums', String(count));

    head.append(chev, icon, titleEl, countEl);
    head.addEventListener('click', () => {
      if (openToolSections.has(id)) openToolSections.delete(id);
      else openToolSections.add(id);
      renderToolsPanel();
    });

    section.appendChild(head);
    if (isOpen) {
      const content = el('div', 'panel-section-body');
      buildContent(content);
      section.appendChild(content);
    }
    return section;
  }

  function renderToolsPanel(overrideData) {
    const tools = overrideData?.tools ?? getState('tools') ?? [];
    const enabledPacks = overrideData?.enabledPacks ?? getState('enabledPacks') ?? [];
    const skills = overrideData?.skills ?? getState('skills') ?? [];
    const contextFiles = overrideData?.contextFiles ?? getState('contextFiles') ?? [];

    toolsBody.textContent = '';

    if (toolsLoading && !tools.length && !skills.length && !contextFiles.length) {
      toolsBody.appendChild(el('div', 'panel-empty', '正在加载工具与上下文...'));
      return;
    }

    // 4a. Tools grouped by pack
    const normalizedTools = tools.map(inferToolPack).filter((t) => t.name);
    const filteredTools = toolsFilter
      ? normalizedTools.filter(
          (t) =>
            t.name.toLowerCase().includes(toolsFilter) ||
            t.desc.toLowerCase().includes(toolsFilter) ||
            t.pack.toLowerCase().includes(toolsFilter)
        )
      : normalizedTools;

    const packsMap = new Map();
    for (const tool of filteredTools) {
      if (!packsMap.has(tool.pack)) packsMap.set(tool.pack, []);
      packsMap.get(tool.pack).push(tool);
    }

    toolsBody.appendChild(
      createCollapsibleSection('tools', '核心 & 扩展工具', filteredTools.length, ICONS.wrench(), (content) => {
        if (enabledPacks && (Array.isArray(enabledPacks) ? enabledPacks.length : typeof enabledPacks === 'string')) {
          const packSummary = Array.isArray(enabledPacks) ? enabledPacks.join(', ') : enabledPacks;
          const banner = el('div', 'tools-pack-banner', `启用包：${packSummary}`);
          content.appendChild(banner);
        }

        if (!filteredTools.length) {
          content.appendChild(el('div', 'panel-empty compact', toolsFilter ? '无匹配工具' : '未加载到工具'));
          return;
        }

        for (const [packKey, packTools] of packsMap.entries()) {
          const isPackCollapsed = collapsedPacks.has(packKey) && !toolsFilter;
          const packWrap = el('div', 'tool-pack-group');

          const packHead = el('button', 'tool-pack-header');
          packHead.type = 'button';
          const chev = el('span', `section-chevron${isPackCollapsed ? '' : ' is-expanded'}`);
          chev.appendChild(ICONS.chevronRight());
          const packLabel = PACK_LABELS[packKey] || packKey;
          packHead.append(
            chev,
            el('span', 'tool-pack-name', packLabel),
            el('span', 'tool-pack-count tabular-nums', String(packTools.length))
          );
          packHead.addEventListener('click', () => {
            if (collapsedPacks.has(packKey)) collapsedPacks.delete(packKey);
            else collapsedPacks.add(packKey);
            renderToolsPanel();
          });
          packWrap.appendChild(packHead);

          if (!isPackCollapsed) {
            const list = el('div', 'tool-pack-list');
            for (const tool of packTools) {
              const item = el('div', 'tool-item');
              item.title = `${tool.name} — ${tool.desc}`;
              item.append(
                el('code', 'tool-item-name', tool.name),
                el('span', 'tool-item-desc', tool.desc)
              );
              list.appendChild(item);
            }
            packWrap.appendChild(list);
          }

          content.appendChild(packWrap);
        }
      })
    );

    // 4b. Skills (SKILL.md)
    const filteredSkills = toolsFilter
      ? skills.filter(
          (s) =>
            String(s?.name || '').toLowerCase().includes(toolsFilter) ||
            String(s?.description || '').toLowerCase().includes(toolsFilter) ||
            String(s?.path || '').toLowerCase().includes(toolsFilter)
        )
      : skills;

    toolsBody.appendChild(
      createCollapsibleSection('skills', 'Skills (SKILL.md)', filteredSkills.length, ICONS.spark(), (content) => {
        if (!filteredSkills.length) {
          content.appendChild(
            el('div', 'panel-empty compact', toolsFilter ? '无匹配技能' : '未发现 SKILL.md 技能文件')
          );
          return;
        }
        for (const skill of filteredSkills) {
          const card = el('button', 'resource-card is-skill');
          card.type = 'button';
          card.title = skill?.path || skill?.name || '';
          const top = el('div', 'resource-card-top');
          top.append(
            el('span', 'resource-chip chip-skill', 'SKILL'),
            el('span', 'resource-card-name', skill?.name || '未命名技能')
          );
          card.appendChild(top);
          if (skill?.description) {
            card.appendChild(el('span', 'resource-card-desc', skill.description));
          }
          if (skill?.path) {
            card.appendChild(el('span', 'resource-card-path', normalizePath(skill.path)));
          }
          card.addEventListener('click', () => {
            onOpenSkill?.(skill);
          });
          content.appendChild(card);
        }
      })
    );

    // 4c. Context (AGENTS.md)
    const filteredContext = toolsFilter
      ? contextFiles.filter(
          (f) =>
            String(f?.path || '').toLowerCase().includes(toolsFilter) ||
            String(f?.content || '').toLowerCase().includes(toolsFilter)
        )
      : contextFiles;

    toolsBody.appendChild(
      createCollapsibleSection('context', 'Context (AGENTS.md)', filteredContext.length, ICONS.doc(), (content) => {
        if (!filteredContext.length) {
          content.appendChild(
            el('div', 'panel-empty compact', toolsFilter ? '无匹配上下文' : '未发现 AGENTS.md 上下文文件')
          );
          return;
        }
        for (const file of filteredContext) {
          const relPath = normalizePath(file?.path || '');
          const { name, dir } = splitPath(relPath);
          const card = el('button', 'resource-card is-context');
          card.type = 'button';
          card.title = relPath;
          const top = el('div', 'resource-card-top');
          top.append(
            el('span', 'resource-chip chip-file', 'CTX'),
            el('span', 'resource-card-name', name || relPath)
          );
          if (file?.size !== undefined && file?.size !== null) {
            top.appendChild(el('span', 'resource-card-size tabular-nums', formatBytes(file.size)));
          }
          card.appendChild(top);
          if (dir) {
            card.appendChild(el('span', 'resource-card-path', relPath));
          }
          card.addEventListener('click', () => {
            onOpenContext?.(file);
          });
          content.appendChild(card);
        }
      })
    );
  }

  // --- 5. Workspace Search Panel ---
  const searchSummaryEl = el('div', 'search-summary', '');
  searchSummaryEl.hidden = true;
  const searchBody = el('div', 'panel-body search-results');
  const searchFilterBar = createFilterBar(
    '搜索工作区文件内容...',
    (val) => {
      runSearch(val);
    },
    {
      debounceMs: 260,
      onEnter: (val) => runSearch(val),
      onClear: () => {
        searchSeq += 1;
        searchQuery = '';
        searchMatches = [];
        searchError = '';
        searchLoading = false;
        renderSearch();
      },
    }
  );

  const searchControls = el('div', 'panel-controls');
  searchControls.append(searchFilterBar.wrap, searchSummaryEl);

  mountPanelShell(panels.search, createPanelHeader('全局搜索'), searchBody, searchControls);

  async function runSearch(rawQuery) {
    const query = String(rawQuery ?? '').trim();
    searchQuery = query;
    const mySeq = ++searchSeq;

    if (!query) {
      searchMatches = [];
      searchError = '';
      searchLoading = false;
      renderSearch();
      return;
    }

    searchLoading = true;
    searchError = '';
    renderSearch();

    try {
      const data = await api.searchWorkspace(query, 80);
      if (mySeq !== searchSeq) return;
      searchMatches = Array.isArray(data?.matches) ? data.matches : [];
    } catch (err) {
      if (mySeq !== searchSeq) return;
      searchError = err.message || '搜索失败';
      searchMatches = [];
    } finally {
      if (mySeq === searchSeq) {
        searchLoading = false;
        renderSearch();
      }
    }
  }

  function renderSearch() {
    searchBody.textContent = '';

    if (!searchQuery) {
      searchSummaryEl.hidden = true;
      searchBody.appendChild(el('div', 'panel-empty', '输入关键词以实时搜索工作区文本文件'));
      return;
    }

    if (searchLoading) {
      searchSummaryEl.hidden = false;
      searchSummaryEl.textContent = `正在搜索 “${searchQuery}”...`;
      searchBody.appendChild(el('div', 'panel-empty', '检索中...'));
      return;
    }

    if (searchError) {
      searchSummaryEl.hidden = true;
      searchBody.appendChild(el('div', 'panel-empty is-error', searchError));
      return;
    }

    if (!searchMatches.length) {
      searchSummaryEl.hidden = false;
      searchSummaryEl.textContent = '0 处匹配';
      searchBody.appendChild(el('div', 'panel-empty', `未找到包含 “${searchQuery}” 的内容`));
      return;
    }

    const grouped = new Map();
    for (const m of searchMatches) {
      const relPath = normalizePath(m?.path || '');
      if (!relPath) continue;
      if (!grouped.has(relPath)) grouped.set(relPath, []);
      grouped.get(relPath).push(m);
    }

    searchSummaryEl.hidden = false;
    searchSummaryEl.textContent = `${grouped.size} 个文件中找到 ${searchMatches.length} 处匹配`;

    for (const [relPath, matches] of grouped.entries()) {
      const { name, dir } = splitPath(relPath);
      const isCollapsed = collapsedSearchFiles.has(relPath);

      const group = el('div', 'search-file-group');
      const head = el('button', 'search-file-header');
      head.type = 'button';
      head.title = relPath;

      const chev = el('span', `section-chevron${isCollapsed ? '' : ' is-expanded'}`);
      chev.appendChild(ICONS.chevronRight());
      const extInfo = getExtInfo(name, '');
      const badge = el('span', `file-ext-badge tone-${extInfo.tone}`, extInfo.label);
      const nameEl = el('span', 'search-file-name', name);
      const countEl = el('span', 'search-file-count tabular-nums', String(matches.length));

      head.append(chev, badge, nameEl);
      if (dir) head.appendChild(el('span', 'search-file-dir', dir));
      head.appendChild(countEl);

      head.addEventListener('click', () => {
        if (collapsedSearchFiles.has(relPath)) collapsedSearchFiles.delete(relPath);
        else collapsedSearchFiles.add(relPath);
        renderSearch();
      });
      group.appendChild(head);

      if (!isCollapsed) {
        const list = el('div', 'search-match-list');
        for (const match of matches) {
          const lineNum = Number(match?.line || 0);
          const row = el('button', 'search-match-row');
          row.type = 'button';
          row.title = `${relPath}:${lineNum}`;

          const lineEl = el('span', 'search-line-num tabular-nums', lineNum > 0 ? String(lineNum) : '·');
          const snippetEl = el('span', 'search-snippet');
          appendHighlightedSnippet(snippetEl, String(match?.text ?? '').trim(), searchQuery);

          row.append(lineEl, snippetEl);
          row.addEventListener('click', () => {
            activeFilePath = relPath;
            onOpenFile?.(relPath, lineNum > 0 ? lineNum : undefined);
          });
          list.appendChild(row);
        }
        group.appendChild(list);
      }

      searchBody.appendChild(group);
    }
  }

  // --- Activity Bar & Visibility Sync ---
  function syncViewVisibility() {
    const activeView = VIEWS.includes(getState('activeView')) ? getState('activeView') : 'sessions';
    const leftOpen = Boolean(getState('leftOpen'));

    for (const btn of activityButtons) {
      const view = btn.dataset.view;
      const active = leftOpen && view === activeView;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    if (leftDock) leftDock.hidden = !leftOpen;
    if (gutterLeft) gutterLeft.hidden = !leftOpen;
    if (toggleLeftBtn) toggleLeftBtn.classList.toggle('is-active', leftOpen);

    for (const view of VIEWS) {
      const panelEl = panels[view];
      if (panelEl) {
        panelEl.hidden = view !== activeView;
      }
    }
  }

  function ensureViewLoaded(view) {
    if (view === 'sessions' && !memoryLoaded && !memoryLoading) {
      void loadMemories({ silent: true });
    } else if (view === 'explorer') {
      const isStale =
        !explorerLoaded ||
        explorerDirty ||
        (dirCache.get('')?.length ?? 0) === 0 ||
        Date.now() - explorerLastLoadedAt > 2500;
      if (isStale && !loadingDirs.has('')) {
        void refreshExplorer(true);
      }
    } else if (view === 'git' && !getState('git') && !gitLoading) {
      refreshGit();
    } else if (view === 'tools') {
      const hasAny =
        (getState('tools') || []).length ||
        (getState('skills') || []).length ||
        (getState('contextFiles') || []).length;
      if (!hasAny && !toolsLoading) refreshTools();
    } else if (view === 'search') {
      queueMicrotask(() => searchFilterBar.input.focus());
    }
  }

  function setView(view, { toggleIfActive = false } = {}) {
    if (!VIEWS.includes(view)) return;
    const currentView = getState('activeView');
    const leftOpen = Boolean(getState('leftOpen'));

    if (toggleIfActive && currentView === view && leftOpen) {
      setState({ leftOpen: false });
      return;
    }

    setState({ activeView: view, leftOpen: true });
    ensureViewLoaded(view);
  }

  for (const btn of activityButtons) {
    btn.addEventListener('click', () => {
      setView(btn.dataset.view, { toggleIfActive: true });
    });
  }

  // --- Store Subscriptions ---
  subscribe(['activeView', 'leftOpen'], () => {
    syncViewVisibility();
    if (getState('leftOpen')) {
      ensureViewLoaded(getState('activeView'));
    }
  });

  subscribe(['sessionId', 'sessionFilterMode'], () => {
    editingSessionId = null;
  });

  subscribe(['sessions', 'sessionId', 'sessionFilterMode'], () => {
    renderSessions(getState('sessions'));
  });

  subscribe(['workspaces', 'workspacesMeta'], () => {
    renderSessions(getState('sessions'));
    renderExplorerWorkspaces();
  });

  subscribe('sessionFilterMode', () => {
    rerunSessionSearchIfActive();
  });

  let lastWorkspaceKey = (() => {
    const h = getState('health');
    return `${h?.activeWorkspaceId || ''}|${h?.workspaceRoot || ''}`;
  })();

  subscribe(
    (s) => {
      const h = s.health;
      return `${h?.activeWorkspaceId || ''}|${h?.activeWorkspaceName || ''}|${h?.workspaceRoot || ''}`;
    },
    () => {
      const h = getState('health');
      const wsKey = `${h?.activeWorkspaceId || ''}|${h?.workspaceRoot || ''}`;
      const wsChanged = wsKey !== lastWorkspaceKey;
      lastWorkspaceKey = wsKey;
      renderSessions(getState('sessions'));
      renderExplorerWorkspaces();
      if (wsChanged) {
        rerunSessionSearchIfActive();
        explorerSeq += 1;
        loadingDirs.clear();
        expandedDirs.clear();
        dirCache.clear();
        explorerLoaded = false;
        explorerLastLoadedAt = 0;
        explorerDirty = true;
        explorerError = '';
        if (getState('leftOpen') && getState('activeView') === 'explorer') {
          void refreshExplorer(true, { resetExpanded: true });
        } else {
          renderExplorer();
        }
      }
    }
  );

  subscribe('git', (gitData) => {
    renderGit(gitData);
  });

  subscribe(['tools', 'enabledPacks', 'skills', 'contextFiles'], () => {
    renderToolsPanel();
  });

  // --- Initial Render ---
  syncViewVisibility();
  renderSessions(getState('sessions'));
  renderMemories();
  renderExplorerWorkspaces();
  renderExplorer();
  renderGit(getState('git'));
  renderToolsPanel();
  renderSearch();

  if (getState('leftOpen')) {
    ensureViewLoaded(getState('activeView'));
  }

  return {
    setView,
    refreshSessions,
    refreshMemories: () => loadMemories({ query: memorySearchQuery, silent: false }),
    refreshExplorer,
    markExplorerDirty,
    clearSearch() {
      searchFilterBar.cancelPending();
      searchSeq += 1;
      searchQuery = '';
      searchMatches = [];
      searchError = '';
      searchLoading = false;
      collapsedSearchFiles.clear();
      searchFilterBar.input.value = '';
      searchFilterBar.clearBtn.hidden = true;
      renderSearch();
    },
    refreshGit,
    refreshTools,
    renderSessions,
    renderGit,
    renderToolsPanel,
    focusSearch(initialQuery) {
      setView('search');
      if (typeof initialQuery === 'string') {
        searchFilterBar.input.value = initialQuery;
        searchFilterBar.clearBtn.hidden = !initialQuery;
        runSearch(initialQuery);
      }
      queueMicrotask(() => searchFilterBar.input.focus());
    },
  };
}
