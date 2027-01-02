// Right Multi-Tab Inspector Dock: Preview, Git Diff, Session Tree, Telemetry Stats, Context & Skills.
// Strictly built with createElement / createElementNS / textContent for XSS safety.
// Class names match public/styles/workbench.css, shell.css, and panels.css directly.

import {
  getState,
  setState,
  subscribe,
  showToast,
  formatMs,
  formatNum,
} from './state.js';
import {
  getWorkspaceFile,
  saveWorkspaceFile,
  getGitDiff,
  getGitOverview,
  getTree,
  branchSession,
  forkSession,
  getSessionStats,
  getWorkspaceSkills,
  getWorkspaceContext,
  getContextBreakdown,
  getSessionTraces,
  clearSessionTraces,
  pruneSessionContext,
  restoreSessionContext,
  queryWorkspaceSqlite,
} from './api.js';
import { renderMarkdown, attachCopyHandler } from './markdown.js';
import { renderSessionDagSvg } from './graph-visualizer.js';
import { createDiffReviewView } from './diff-review.js';
import { renderContextTreemap } from './context-treemap.js';
import {
  parseCsvRfc4180,
  parseJsonToTable,
  renderDataExplorer,
  renderSqliteExplorer,
} from './data-explorer.js';
import { createCanvasStudio } from './canvas-studio.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const VALID_TABS = new Set(['preview', 'diff', 'tree', 'stats', 'context', 'cs-demo']);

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

function createIcon(paths, size = 14) {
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
  refresh: () => createIcon([
    'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8',
    'M21 3v5h-5',
    'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16',
    'M8 16H3v5',
  ], 13),
  copy: () => createIcon([
    { tag: 'rect', width: 14, height: 14, x: 8, y: 8, rx: 2, ry: 2 },
    'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2',
  ], 13),
  check: () => createIcon(['M20 6 9 17l-5-5'], 13),
  file: () => createIcon([
    'M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z',
    'M14 2v6h6',
  ], 22),
  diff: () => createIcon([
    { tag: 'circle', cx: 18, cy: 18, r: 3 },
    { tag: 'circle', cx: 6, cy: 6, r: 3 },
    'M13 6h3a2 2 0 0 1 2 2v7',
    'M11 18H8a2 2 0 0 1-2-2V9',
  ], 13),
  checkCircle: () => createIcon([
    { tag: 'circle', cx: 12, cy: 12, r: 9 },
    'm9 12 2 2 4-4',
  ], 26),
  binary: () => createIcon([
    { tag: 'rect', width: 18, height: 18, x: 3, y: 3, rx: 2 },
    'M8 8h2v8H8z',
    'M14 8h2v8h-2z',
  ], 26),
  back: () => createIcon(['m15 18-6-6 6-6'], 13),
  branch: () => createIcon([
    { tag: 'line', x1: 6, y1: 3, x2: 6, y2: 15 },
    { tag: 'circle', cx: 18, cy: 6, r: 3 },
    { tag: 'circle', cx: 6, cy: 18, r: 3 },
    'M18 9a9 9 0 0 1-9 9',
  ], 24),
  chart: () => createIcon([
    'M3 3v18h18',
    'm19 9-5 5-4-4-3 3',
  ], 24),
  warning: () => createIcon([
    'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z',
    'M12 9v4',
    'M12 17h.01',
  ], 14),
  download: () => createIcon([
    'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4',
    'M7 10l5 5 5-5',
    'M12 15V3',
  ], 13),
  code: () => createIcon([
    'm16 18 6-6-6-6',
    'm8 6-6 6 6 6',
  ], 13),
  eye: () => createIcon([
    'M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z',
    { tag: 'circle', cx: 12, cy: 12, r: 3 },
  ], 13),
};

async function copyText(text, successLabel = '已复制到剪贴板') {
  const value = String(text ?? '');
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
    } else {
      throw new Error('clipboard unavailable');
    }
    showToast(successLabel, 'success', 1800);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (ok) {
        showToast(successLabel, 'success', 1800);
        return true;
      }
    } catch {
      // Ignore fallback error.
    }
    showToast('复制失败', 'error', 2000);
    return false;
  }
}

function makeCopyButton(label, getText, successMsg) {
  const btn = el('button', 'ghost-button small-button');
  btn.type = 'button';
  btn.title = label;
  const iconWrap = el('span');
  iconWrap.style.display = 'inline-flex';
  iconWrap.appendChild(ICONS.copy());
  const textSpan = el('span', '', label);
  btn.append(iconWrap, textSpan);

  let timer = null;
  btn.addEventListener('click', async () => {
    const ok = await copyText(getText(), successMsg);
    if (!ok) return;
    iconWrap.textContent = '';
    iconWrap.appendChild(ICONS.check());
    textSpan.textContent = '已复制';
    btn.classList.add('is-active');
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      iconWrap.textContent = '';
      iconWrap.appendChild(ICONS.copy());
      textSpan.textContent = label;
      btn.classList.remove('is-active');
    }, 1500);
  });
  return btn;
}

function makeIconRefreshButton(title, onClick) {
  const btn = el('button', 'icon-btn');
  btn.type = 'button';
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.appendChild(ICONS.refresh());
  btn.addEventListener('click', onClick);
  return btn;
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '0 B';
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value >= 10240 ? 0 : 1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function formatCompactNum(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}k`;
  return formatNum(v);
}

function formatExtLabel(ext, name = '') {
  const raw = String(ext || '').replace(/^\./, '').trim();
  if (raw) return raw.toUpperCase().slice(0, 6);
  const dotIdx = String(name).lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < name.length - 1) {
    return String(name).slice(dotIdx + 1).toUpperCase().slice(0, 6);
  }
  return 'FILE';
}

function formatSnippet(value, maxLen = 160) {
  let text = '';
  if (typeof value === 'string') {
    text = value;
  } else if (value !== null && value !== undefined) {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen)}…` : compact;
}

function buildEmptyStateBox(iconNode, title, desc = '') {
  const box = el('div', 'pane-empty');
  if (iconNode) {
    const ic = el('div');
    ic.style.marginBottom = '8px';
    ic.style.opacity = '0.55';
    ic.style.display = 'inline-flex';
    ic.appendChild(iconNode);
    box.appendChild(ic);
  }
  const t = el('div', '', title);
  t.style.color = 'var(--text-secondary)';
  t.style.fontWeight = '600';
  t.style.marginBottom = desc ? '4px' : '0';
  box.appendChild(t);
  if (desc) {
    const d = el('div', '', desc);
    d.style.fontSize = '12px';
    d.style.color = 'var(--text-muted)';
    box.appendChild(d);
  }
  return box;
}

function renderEmptyState(container, iconNode, title, desc = '') {
  container.textContent = '';
  container.appendChild(buildEmptyStateBox(iconNode, title, desc));
}

function appendEmptyState(container, iconNode, title, desc = '') {
  container.appendChild(buildEmptyStateBox(iconNode, title, desc));
}

function renderLoadingState(container, text = '正在加载…') {
  container.textContent = '';
  const box = el('div', 'pane-empty', text);
  container.appendChild(box);
}

function renderErrorState(container, message, onRetry) {
  container.textContent = '';
  const box = el('div', 'pane-empty');
  const ic = el('div');
  ic.style.color = 'var(--danger, #ef4444)';
  ic.style.marginBottom = '6px';
  ic.style.display = 'inline-flex';
  ic.appendChild(ICONS.warning());
  const msg = el('div', '', message || '加载失败');
  msg.style.color = 'var(--danger, #ef4444)';
  msg.style.marginBottom = '10px';
  box.append(ic, msg);
  if (typeof onRetry === 'function') {
    const btn = el('button', 'ghost-button small-button', '重试');
    btn.type = 'button';
    btn.addEventListener('click', onRetry);
    box.appendChild(btn);
  }
  container.appendChild(box);
}

function appendNotice(parent, text, tone = 'warning') {
  const banner = el('div', 'preview-notice');
  banner.style.display = 'flex';
  banner.style.alignItems = 'center';
  banner.style.gap = '6px';
  if (tone === 'info') {
    banner.style.background = 'var(--accent-soft)';
    banner.style.borderBottomColor = 'var(--accent-border)';
    banner.style.color = 'var(--accent-text)';
  }
  banner.append(ICONS.warning(), el('span', '', text));
  parent.appendChild(banner);
}

function styleFlexRow(node, gap = '6px') {
  node.style.display = 'flex';
  node.style.alignItems = 'center';
  node.style.gap = gap;
  return node;
}

// --- Session Tree Helpers ---

function getTreeEntryMeta(entry) {
  if (!entry) return { badge: 'unknown', label: 'entry', preview: '' };
  if (entry.type === 'message') {
    const msg = entry.message || {};
    const role = msg.role || 'message';
    let preview = '';
    if (typeof msg.content === 'string') {
      preview = msg.content;
    } else if (Array.isArray(msg.content)) {
      preview = msg.content
        .map((part) => (typeof part === 'string' ? part : part?.text || ''))
        .join(' ');
    }
    if (!preview && Array.isArray(msg.toolCalls) && msg.toolCalls.length) {
      preview = `[调用工具: ${msg.toolCalls.map((tc) => tc.name || tc.function?.name || 'tool').join(', ')}]`;
    }
    if (role === 'toolResult') {
      preview = `[${msg.toolName || 'tool'}${msg.isError ? ' 错误' : ''}] ${preview}`;
    }
    return { badge: role, label: role, preview: formatSnippet(preview, 180) };
  }
  if (entry.type === 'compaction') {
    return { badge: 'compaction', label: 'compaction', preview: formatSnippet(entry.summary || '上下文压缩点', 180) };
  }
  if (entry.type === 'branch_summary') {
    return { badge: 'branch_summary', label: 'branch_summary', preview: formatSnippet(entry.summary || '分支摘要', 180) };
  }
  if (entry.type === 'label') {
    return {
      badge: 'label',
      label: 'label',
      preview: `${entry.label || ''} -> #${String(entry.targetId || '').slice(0, 8)}`,
    };
  }
  return {
    badge: entry.type || 'custom',
    label: entry.customType || entry.type || 'custom',
    preview: formatSnippet(entry.data ?? entry, 160),
  };
}

function buildActiveBranchSet(entries, leafId) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const active = new Set();
  let cursor = leafId;
  let guard = 0;
  while (cursor && byId.has(cursor) && guard++ < entries.length + 5) {
    active.add(cursor);
    cursor = byId.get(cursor).parentId;
  }
  return active;
}

function computeOrderedTreeRows(entries) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const childrenMap = new Map();
  const roots = [];

  for (const entry of entries) {
    const parentId = entry.parentId;
    if (!parentId || !byId.has(parentId)) {
      roots.push(entry);
    } else {
      if (!childrenMap.has(parentId)) childrenMap.set(parentId, []);
      childrenMap.get(parentId).push(entry);
    }
  }

  const rows = [];
  const visited = new Set();
  const visit = (entry, depth) => {
    if (!entry || visited.has(entry.id)) return;
    visited.add(entry.id);
    rows.push({ entry, depth });
    const children = childrenMap.get(entry.id) || [];
    for (const child of children) {
      visit(child, depth + 1);
    }
  };
  for (const root of roots) visit(root, 0);
  for (const entry of entries) visit(entry, 0);
  return rows;
}

// --- Unified Diff Parser ---

function parseDiffLines(diffText) {
  const raw = String(diffText ?? '').replace(/\r\n/g, '\n');
  if (!raw.trim()) return { rows: [], additions: 0, deletions: 0 };
  const lines = raw.split('\n');
  const rows = [];
  let oldLine = 0;
  let newLine = 0;
  let additions = 0;
  let deletions = 0;
  let inHunk = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === lines.length - 1 && line === '') break;

    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('similarity index ') ||
      line.startsWith('rename from ') ||
      line.startsWith('rename to ') ||
      line.startsWith('old mode ') ||
      line.startsWith('new mode ') ||
      line.startsWith('Binary files ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('\\')
    ) {
      if (line.startsWith('diff --git ')) inHunk = false;
      rows.push({ kind: 'meta', text: line, oldNo: '', newNo: '' });
      continue;
    }

    if (line.startsWith('@@')) {
      const m = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      inHunk = true;
      rows.push({ kind: 'hunk', text: line, oldNo: '', newNo: '' });
      continue;
    }

    if (inHunk && line.startsWith('+')) {
      additions += 1;
      rows.push({ kind: 'add', text: line, oldNo: '', newNo: String(newLine++) });
      continue;
    }

    if (inHunk && line.startsWith('-')) {
      deletions += 1;
      rows.push({ kind: 'del', text: line, oldNo: String(oldLine++), newNo: '' });
      continue;
    }

    if (inHunk) {
      rows.push({
        kind: 'ctx',
        text: line,
        oldNo: oldLine > 0 ? String(oldLine++) : '',
        newNo: newLine > 0 ? String(newLine++) : '',
      });
    } else {
      rows.push({ kind: 'meta', text: line, oldNo: '', newNo: '' });
    }
  }

  return { rows, additions, deletions };
}

// --- Pure-SVG Chart Builders ---

function buildChartFooter(left, center, right) {
  const foot = el('div');
  foot.style.display = 'flex';
  foot.style.justifyContent = 'space-between';
  foot.style.fontFamily = 'var(--font-mono)';
  foot.style.fontSize = '10px';
  foot.style.color = 'var(--text-dim)';
  foot.style.fontVariantNumeric = 'tabular-nums';
  foot.append(el('span', '', left), el('span', '', center), el('span', '', right));
  return foot;
}

function buildBarChartCard({
  title,
  subtitle,
  series,
  valueGetter,
  formatVal,
  color = 'var(--accent, #5b8cff)',
  maxOverride = null,
  referenceValue = null,
  referenceLabel = '',
  barColorFn = null,
}) {
  const card = el('div', 'stats-chart-card');
  const head = el('div', 'stats-chart-header');
  head.appendChild(el('span', '', title));
  if (subtitle) head.appendChild(el('span', 'pane-meta', subtitle));
  card.appendChild(head);

  const values = series.map((pt) => {
    const v = Number(valueGetter(pt));
    return Number.isFinite(v) && v >= 0 ? v : null;
  });
  const validValues = values.filter((v) => v !== null);
  if (!validValues.length) {
    card.appendChild(el('div', 'pane-meta', '暂无回合数据'));
    return card;
  }

  const maxVal = maxOverride !== null
    ? Math.max(maxOverride, ...validValues, 1)
    : Math.max(...validValues, referenceValue || 0, 1);

  const W = 280;
  const H = 76;
  const padTop = 8;
  const padBottom = 6;
  const padX = 2;
  const plotW = W - padX * 2;
  const plotH = H - padTop - padBottom;

  const svg = svgEl('svg', {
    class: 'stats-chart-svg',
    viewBox: `0 0 ${W} ${H}`,
    preserveAspectRatio: 'none',
    role: 'img',
    'aria-label': title,
  });

  svg.appendChild(svgEl('line', {
    x1: padX,
    y1: padTop + plotH,
    x2: W - padX,
    y2: padTop + plotH,
    stroke: 'var(--border, rgba(255,255,255,0.1))',
    'stroke-width': 1,
  }));
  svg.appendChild(svgEl('line', {
    x1: padX,
    y1: padTop + plotH / 2,
    x2: W - padX,
    y2: padTop + plotH / 2,
    stroke: 'var(--border-subtle, rgba(255,255,255,0.06))',
    'stroke-dasharray': '3 3',
    'stroke-width': 1,
  }));

  const step = plotW / Math.max(series.length, 1);
  const gap = Math.min(4, step * 0.22);
  const barW = Math.max(3, Math.min(26, step - gap));

  series.forEach((pt, idx) => {
    const val = values[idx];
    const cx = padX + idx * step + step / 2;
    const x = cx - barW / 2;
    const barH = val === null ? 0 : Math.max(val > 0 ? 3 : 1, (val / maxVal) * plotH);
    const y = padTop + plotH - barH;
    const fill = typeof barColorFn === 'function' ? barColorFn(pt, val) : color;

    const rect = svgEl('rect', {
      x: x.toFixed(1),
      y: y.toFixed(1),
      width: barW.toFixed(1),
      height: barH.toFixed(1),
      rx: Math.min(2.5, barW / 2).toFixed(1),
      fill,
      opacity: val === null ? '0.18' : '0.9',
    });
    const tip = svgEl('title');
    tip.textContent = `回合 #${pt.index ?? idx + 1}: ${val === null ? '--' : formatVal(val, pt)}`;
    rect.appendChild(tip);
    svg.appendChild(rect);
  });

  if (referenceValue !== null && Number.isFinite(referenceValue) && referenceValue > 0) {
    const ry = padTop + plotH - Math.min(1, referenceValue / maxVal) * plotH;
    const line = svgEl('line', {
      x1: padX,
      y1: ry.toFixed(1),
      x2: W - padX,
      y2: ry.toFixed(1),
      stroke: 'var(--text-muted, #8b95a7)',
      'stroke-dasharray': '4 3',
      'stroke-width': 1,
      opacity: '0.8',
    });
    if (referenceLabel) {
      const tip = svgEl('title');
      tip.textContent = referenceLabel;
      line.appendChild(tip);
    }
    svg.appendChild(line);
  }

  const peakLabel = referenceLabel || `峰值 ${formatVal(Math.max(...validValues))}`;
  card.append(svg, buildChartFooter('#1', peakLabel, `#${series.length}`));
  return card;
}

function buildSparklineCard({
  title,
  subtitle,
  series,
  valueGetter,
  formatVal,
  stroke = 'var(--steer, #14b8a6)',
}) {
  const card = el('div', 'stats-chart-card');
  const head = el('div', 'stats-chart-header');
  head.appendChild(el('span', '', title));
  if (subtitle) head.appendChild(el('span', 'pane-meta', subtitle));
  card.appendChild(head);

  const pts = [];
  series.forEach((pt, idx) => {
    const v = Number(valueGetter(pt));
    if (Number.isFinite(v) && v >= 0) pts.push({ idx, v, pt });
  });
  if (!pts.length) {
    card.appendChild(el('div', 'pane-meta', '暂无回合数据'));
    return card;
  }

  const maxVal = Math.max(...pts.map((p) => p.v), 1);
  const W = 280;
  const H = 76;
  const padTop = 10;
  const padBottom = 8;
  const padX = 6;
  const plotW = W - padX * 2;
  const plotH = H - padTop - padBottom;
  const denom = Math.max(series.length - 1, 1);

  const coords = pts.map((p) => ({
    x: pts.length === 1 ? W / 2 : padX + (p.idx / denom) * plotW,
    y: padTop + plotH - (p.v / maxVal) * plotH,
    p,
  }));

  const svg = svgEl('svg', {
    class: 'stats-chart-svg',
    viewBox: `0 0 ${W} ${H}`,
    preserveAspectRatio: 'none',
    role: 'img',
    'aria-label': title,
  });

  svg.appendChild(svgEl('line', {
    x1: padX,
    y1: padTop + plotH,
    x2: W - padX,
    y2: padTop + plotH,
    stroke: 'var(--border, rgba(255,255,255,0.1))',
    'stroke-width': 1,
  }));
  svg.appendChild(svgEl('line', {
    x1: padX,
    y1: padTop + plotH / 2,
    x2: W - padX,
    y2: padTop + plotH / 2,
    stroke: 'var(--border-subtle, rgba(255,255,255,0.06))',
    'stroke-dasharray': '3 3',
    'stroke-width': 1,
  }));

  if (coords.length > 1) {
    const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
    const areaPath = `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${(padTop + plotH).toFixed(1)} L${coords[0].x.toFixed(1)},${(padTop + plotH).toFixed(1)} Z`;

    svg.appendChild(svgEl('path', { d: areaPath, fill: stroke, opacity: '0.14' }));
    svg.appendChild(svgEl('path', {
      d: linePath,
      fill: 'none',
      stroke,
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }));
  }

  for (const c of coords) {
    const dot = svgEl('circle', {
      cx: c.x.toFixed(1),
      cy: c.y.toFixed(1),
      r: coords.length > 24 ? '2.2' : '3',
      fill: stroke,
      stroke: 'var(--bg-surface, #141821)',
      'stroke-width': '1.2',
    });
    const tip = svgEl('title');
    tip.textContent = `回合 #${c.p.pt.index ?? c.p.idx + 1}: ${formatVal(c.p.v, c.p.pt)}`;
    dot.appendChild(tip);
    svg.appendChild(dot);
  }

  card.append(svg, buildChartFooter('#1', `峰值 ${formatVal(maxVal)}`, `#${series.length}`));
  return card;
}

// --- Main Initializer ---

/**
 * Initialize the Right Multi-Tab Inspector Dock.
 * @param {{
 *   onBranch?: (leafId: string) => Promise<void> | void,
 *   onFork?: (entryId: string) => Promise<void> | void,
 *   onOpenFile?: (relPath: string, line?: number) => Promise<void> | void,
 *   onOpenDiff?: (relPath: string) => Promise<void> | void,
 *   onTabChange?: (tab: string) => void,
 * }} [callbacks]
 */
export function initInspector({
  onBranch,
  onFork,
  onOpenFile,
  onOpenDiff,
  onTabChange,
  onSendToChat,
} = {}) {
  const panes = {
    preview: document.getElementById('pane-preview'),
    diff: document.getElementById('pane-diff'),
    tree: document.getElementById('pane-tree'),
    stats: document.getElementById('pane-stats'),
    context: document.getElementById('pane-context'),
    'cs-demo': document.getElementById('pane-cs-demo'),
  };
  const tabButtons = Array.from(document.querySelectorAll('.inspector-tab[data-tab]'));

  let activeTab = VALID_TABS.has(getState('rightTab')) ? getState('rightTab') : 'stats';
  let previewSeq = 0;
  let diffSeq = 0;
  let treeSeq = 0;
  let statsSeq = 0;
  let contextSeq = 0;
  let tracesSeq = 0;
  let breakdownSeq = 0;

  let currentTraces = [];
  let tracesLoading = false;
  let tracesError = '';
  let tracesSessionId = '';

  let currentBreakdown = null;
  let breakdownLoading = false;
  let breakdownError = '';
  let breakdownSessionId = '';

  let currentDiffPath = '';
  let diffSelectEl = null;
  let diffViewMode = 'unified'; // 'unified' | 'split'
  let diffReviewComments = [];
  let treeViewMode = 'list'; // 'list' | 'dag'
  let canvasStudio = null;

  let contextMode = 'overview'; // 'overview' | 'skill' | 'contextFile'
  let selectedSkill = null;
  let selectedContextFile = null;

  // --- Tab Switching ---

  function applyTabUI(tab) {
    activeTab = tab;
    for (const btn of tabButtons) {
      const isMatch = btn.dataset.tab === tab;
      btn.classList.toggle('is-active', isMatch);
      btn.setAttribute('aria-selected', isMatch ? 'true' : 'false');
    }
    for (const [name, pane] of Object.entries(panes)) {
      if (pane) pane.hidden = name !== tab;
    }
  }

  function setTab(tabName) {
    const next = VALID_TABS.has(tabName) ? tabName : 'stats';
    applyTabUI(next);
    setState({ rightTab: next });

    if (next === 'preview' && panes.preview && !panes.preview.childElementCount) {
      const existing = getState('previewFile');
      if (existing) renderPreview(existing);
      else renderEmptyState(panes.preview, ICONS.file(), '尚未选择文件', '从左侧文件树或搜索结果点击文件以预览内容。');
    } else if (next === 'diff' && panes.diff && !panes.diff.childElementCount) {
      renderDiff(getState('diffData') || '');
    } else if (next === 'tree' && panes.tree && !panes.tree.childElementCount) {
      refreshTree();
    } else if (next === 'stats' && panes.stats && !panes.stats.childElementCount) {
      refreshStats();
    } else if (next === 'context' && panes.context && !panes.context.childElementCount) {
      refreshContext();
    }

    onTabChange?.(next);
  }

  tabButtons.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      if (tab) setTab(tab);
    });
    btn.addEventListener('keydown', (e) => {
      if (!tabButtons.length) return;
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabButtons.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabButtons.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        const target = tabButtons[nextIdx];
        target?.focus();
        if (target?.dataset.tab) setTab(target.dataset.tab);
      }
    });
  });

  // --- 1. Preview Tab (#pane-preview) & Artifact Sandbox Preview ---

  function normalizeArtifactLang(rawLang) {
    const lang = String(rawLang || '').trim().toLowerCase();
    if (lang === 'htm') return 'html';
    if (lang === 'md') return 'markdown';
    return lang || 'text';
  }

  function getArtifactExtension(lang) {
    if (lang === 'html') return 'html';
    if (lang === 'svg') return 'svg';
    if (lang === 'markdown') return 'md';
    if (lang === 'json') return 'json';
    if (lang === 'css') return 'css';
    if (lang === 'javascript' || lang === 'js') return 'js';
    if (lang === 'typescript' || lang === 'ts') return 'ts';
    return 'txt';
  }

  function getArtifactMime(lang) {
    if (lang === 'html') return 'text/html;charset=utf-8';
    if (lang === 'svg') return 'image/svg+xml;charset=utf-8';
    if (lang === 'markdown') return 'text/markdown;charset=utf-8';
    return 'text/plain;charset=utf-8';
  }

  function buildArtifactFilename(title, lang) {
    const ext = getArtifactExtension(lang);
    const base = String(title || 'artifact')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .trim()
      .replace(/^\.+|\.+$/g, '') || 'artifact';
    const lower = base.toLowerCase();
    return lower.endsWith(`.${ext}`) ? base : `${base}.${ext}`;
  }

  function downloadArtifactFile(title, lang, content) {
    try {
      const blob = new Blob([String(content ?? '')], { type: getArtifactMime(lang) });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = buildArtifactFilename(title, lang);
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(`已开始下载 ${a.download}`, 'success', 1800);
    } catch {
      showToast('下载失败', 'error', 2000);
    }
  }

  function buildLineNumberedViewer(content, highlightLine = null) {
    const normalized = String(content ?? '').replace(/\r\n/g, '\n');
    const lines = normalized === '' ? [] : normalized.split('\n');
    const body = el('div', 'preview-body');
    const viewer = el('div', 'preview-lines');
    const frag = document.createDocumentFragment();

    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const row = el('div', 'preview-line');
      row.dataset.line = String(lineNo);
      if (highlightLine === lineNo) {
        row.classList.add('is-highlighted');
      }
      const num = el('span', 'line-no', String(lineNo));
      const code = el('span', 'line-code', lines[i] === '' ? ' ' : lines[i]);
      row.append(num, code);
      frag.appendChild(row);
    }

    viewer.appendChild(frag);
    body.appendChild(viewer);
    return { body, viewer, lineCount: lines.length };
  }

  function buildSvgSrcdoc(svgContent) {
    const body = String(svgContent ?? '');
    if (/<!doctype\s+html|<html[\s>]/i.test(body)) {
      return body;
    }
    return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:16px;min-height:100%;box-sizing:border-box;display:flex;align-items:center;justify-content:center;background:#fff;}svg{max-width:100%;height:auto;display:block;}</style></head><body>${body}</body></html>`;
  }

  function renderArtifactView({ title, language, content }, showSource = false) {
    const pane = panes.preview;
    if (!pane) return;
    pane.textContent = '';

    const lang = normalizeArtifactLang(language);
    const displayTitle = String(title || '').trim() || `artifact.${getArtifactExtension(lang)}`;
    const rawContent = typeof content === 'string' ? content : String(content ?? '');
    const canSandboxPreview = lang === 'html' || lang === 'svg' || lang === 'markdown';
    const isSourceVisible = showSource || !canSandboxPreview;
    const sizeText = formatBytes(rawContent.length);
    const lineCount = rawContent === '' ? 0 : rawContent.replace(/\r\n/g, '\n').split('\n').length;

    // Artifact Header: title, language badge, Download, View Source toggle
    const header = el('div', 'pane-header');
    header.style.flexDirection = 'column';
    header.style.alignItems = 'stretch';
    header.style.gap = '6px';

    const topRow = styleFlexRow(el('div'), '6px');
    topRow.style.minWidth = '0';
    topRow.appendChild(el('span', 'pack-pill', lang.toUpperCase()));
    const titleEl = el('span', 'pane-title', displayTitle);
    titleEl.title = displayTitle;
    titleEl.style.flex = '1 1 auto';
    topRow.appendChild(titleEl);

    const metaRow = styleFlexRow(el('div'), '6px');
    metaRow.style.justifyContent = 'space-between';
    metaRow.style.flexWrap = 'wrap';
    metaRow.appendChild(el('span', 'pane-meta', `${formatNum(lineCount)} 行 · ${sizeText}`));

    const actions = styleFlexRow(el('div'), '4px');

    if (canSandboxPreview) {
      const toggleBtn = el('button', `ghost-button small-button${isSourceVisible ? ' is-active' : ''}`);
      toggleBtn.type = 'button';
      toggleBtn.title = isSourceVisible ? '切换回沙箱预览' : '查看源码';
      toggleBtn.append(
        isSourceVisible ? ICONS.eye() : ICONS.code(),
        el('span', '', isSourceVisible ? '预览' : '查看源码')
      );
      toggleBtn.addEventListener('click', () => {
        renderArtifactView({ title: displayTitle, language: lang, content: rawContent }, !isSourceVisible);
      });
      actions.appendChild(toggleBtn);
    }

    actions.appendChild(makeCopyButton('复制', () => rawContent, 'Artifact 内容已复制'));

    const dlBtn = el('button', 'ghost-button small-button');
    dlBtn.type = 'button';
    dlBtn.title = '下载文件';
    dlBtn.append(ICONS.download(), el('span', '', '下载'));
    dlBtn.addEventListener('click', () => downloadArtifactFile(displayTitle, lang, rawContent));
    actions.appendChild(dlBtn);

    metaRow.appendChild(actions);
    header.append(topRow, metaRow);
    pane.appendChild(header);

    if (isSourceVisible) {
      if (!rawContent) {
        renderEmptyState(pane, ICONS.file(), '空内容', '此 Artifact 暂无源码内容。');
        return;
      }
      const { body } = buildLineNumberedViewer(rawContent);
      pane.appendChild(body);
      return;
    }

    if (lang === 'html' || lang === 'svg') {
      const sandboxWrap = el('div', 'preview-body');
      sandboxWrap.style.display = 'flex';
      sandboxWrap.style.flexDirection = 'column';
      sandboxWrap.style.padding = '8px';
      sandboxWrap.style.boxSizing = 'border-box';

      const iframe = document.createElement('iframe');
      iframe.className = 'artifact-iframe';
      iframe.setAttribute('sandbox', '');
      iframe.setAttribute('referrerpolicy', 'no-referrer');
      iframe.setAttribute('title', displayTitle);
      iframe.srcdoc = lang === 'svg' ? buildSvgSrcdoc(rawContent) : rawContent;
      sandboxWrap.appendChild(iframe);
      pane.appendChild(sandboxWrap);
      return;
    }

    // Markdown Artifact safe preview (via DOMParser + importNode)
    const mdOuter = el('div', 'preview-body');
    mdOuter.style.padding = '14px 16px';
    mdOuter.style.background = 'var(--bg-canvas, var(--bg-surface))';
    const mdWrap = el('div', 'artifact-md-preview');
    const html = renderMarkdown(rawContent);
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    for (const node of Array.from(parsed.body.childNodes)) {
      mdWrap.appendChild(document.importNode(node, true));
    }
    attachCopyHandler(mdWrap);
    mdOuter.appendChild(mdWrap);
    pane.appendChild(mdOuter);
  }

  function renderArtifact(artifact) {
    const pane = panes.preview;
    if (!pane) return;
    if (!artifact || typeof artifact !== 'object') {
      renderEmptyState(pane, ICONS.file(), '无 Artifact 内容', '请选择一个可预览的 HTML / SVG / Markdown / Mermaid / CSV / JSON 代码块。');
      return;
    }
    previewSeq++;
    const lang = normalizeArtifactLang(artifact.language || artifact.lang || artifact.type || 'text');
    const displayTitle = String(artifact.title || '').trim() || `artifact.${getArtifactExtension(lang)}`;
    const rawContent = typeof artifact.content === 'string'
      ? artifact.content
      : (typeof artifact.code === 'string' ? artifact.code : String(artifact.content ?? ''));

    if (!canvasStudio) {
      canvasStudio = createCanvasStudio({
        onSendToChat: (payload) => {
          const prompt = typeof payload === 'string'
            ? payload
            : String(payload?.prompt || payload?.message || '');
          if (prompt && typeof onSendToChat === 'function') {
            onSendToChat({ prompt });
          }
        },
      });
    }

    canvasStudio.openArtifact({
      id: artifact.id || `${lang}:${displayTitle}`,
      title: displayTitle,
      type: lang,
      code: rawContent,
    });

    pane.textContent = '';
    pane.appendChild(canvasStudio.getContainer());
  }

  function renderPreviewObject(fileData, highlightLine = null) {
    const pane = panes.preview;
    if (!pane) return;
    pane.textContent = '';

    if (!fileData) {
      renderEmptyState(pane, ICONS.file(), '尚未选择文件', '从左侧文件树点击文件即可查看带行号的代码预览。');
      return;
    }

    const relPath = String(fileData.path || fileData.name || '');
    const fileName = fileData.name || relPath.split(/[\\/]/).pop() || relPath;
    const extLabel = formatExtLabel(fileData.ext, fileName);
    const content = typeof fileData.content === 'string' ? fileData.content : '';
    const lines = content === '' ? [] : content.replace(/\r\n/g, '\n').split('\n');
    const lineCount = Number.isFinite(fileData.lineCount) ? fileData.lineCount : lines.length;
    const sizeText = formatBytes(fileData.size ?? content.length);

    // Header 1: ext badge + full path
    const header = el('div', 'pane-header');
    header.style.flexDirection = 'column';
    header.style.alignItems = 'stretch';
    header.style.gap = '6px';

    const topRow = styleFlexRow(el('div'), '6px');
    topRow.style.minWidth = '0';
    topRow.appendChild(el('span', 'pack-pill', extLabel));
    const pathEl = el('span', 'pane-title', relPath);
    pathEl.title = relPath;
    pathEl.style.flex = '1 1 auto';
    topRow.appendChild(pathEl);

    // Header 2: size / line count + actions
    const metaRow = styleFlexRow(el('div'), '6px');
    metaRow.style.justifyContent = 'space-between';
    metaRow.style.flexWrap = 'wrap';

    const meta = el('span', 'pane-meta', `${formatNum(lineCount)} 行 · ${sizeText}`);
    const actions = styleFlexRow(el('div'), '4px');
    actions.appendChild(makeCopyButton('复制路径', () => relPath, '文件路径已复制'));

    const copyContentBtn = makeCopyButton('复制内容', () => content, '文件内容已复制');
    if (fileData.isBinary) copyContentBtn.disabled = true;
    actions.appendChild(copyContentBtn);

    let editBtn = null;
    if (!fileData.isBinary && !fileData.truncated && !fileData.isArtifact && relPath) {
      editBtn = el('button', 'ghost-button small-button', '编辑');
      editBtn.type = 'button';
      editBtn.title = '在检视器中直接编辑并保存此文件 (Ctrl+S)';
      actions.appendChild(editBtn);

      if (typeof onSendToChat === 'function') {
        const sendSelBtn = el('button', 'ghost-button small-button', '引用到对话');
        sendSelBtn.type = 'button';
        sendSelBtn.title = '将选中代码片段（或文件引用）插入输入框';
        sendSelBtn.addEventListener('click', () => {
          const selText = typeof window !== 'undefined' ? String(window.getSelection?.()?.toString() || '').trim() : '';
          onSendToChat({ path: relPath, selection: selText });
        });
        actions.appendChild(sendSelBtn);
      }
    }

    const gitChanges = getState('git')?.changes || [];
    const normalizedRel = relPath.replace(/\\/g, '/');
    const hasGitChange = Array.isArray(gitChanges)
      && gitChanges.some((c) => String(c.path || '').replace(/\\/g, '/') === normalizedRel);
    if (hasGitChange) {
      const diffBtn = el('button', 'ghost-button small-button');
      diffBtn.type = 'button';
      diffBtn.title = '查看此文件的 Git Diff';
      diffBtn.append(ICONS.diff(), el('span', '', '差异'));
      diffBtn.addEventListener('click', () => {
        if (typeof onOpenDiff === 'function') onOpenDiff(relPath);
        else {
          setTab('diff');
          renderDiff(relPath);
        }
      });
      actions.appendChild(diffBtn);
    }

    metaRow.append(meta, actions);
    header.append(topRow, metaRow);
    pane.appendChild(header);

    if (fileData.isBinary) {
      appendEmptyState(pane, ICONS.binary(), '二进制文件', `检测到二进制内容（${sizeText}），暂不支持文本预览。`);
      return;
    }

    if (fileData.truncated) {
      appendNotice(pane, `文件体积较大（${sizeText}），仅预览前段内容（已截断）。`);
    }

    let body;
    let viewer = null;
    let renderedLines = 0;
    const isCsvLike = /\.(csv|tsv)$/i.test(fileName);
    const isJsonLike = /\.(json|jsonl)$/i.test(fileName);
    let dataExplorerNode = null;
    if (!fileData.isBinary && content && (isCsvLike || isJsonLike)) {
      try {
        if (isCsvLike) {
          const parsedData = parseCsvRfc4180(content, /\.tsv$/i.test(fileName) ? { delimiter: '\t' } : undefined);
          if (parsedData.headers.length > 0) {
            dataExplorerNode = renderDataExplorer({
              title: fileName,
              headers: parsedData.headers,
              rows: parsedData.rows,
              truncated: parsedData.truncated,
            });
          }
        } else {
          const parsedData = parseJsonToTable(content);
          if (parsedData.ok && parsedData.headers.length > 0) {
            dataExplorerNode = renderDataExplorer({
              title: fileName,
              headers: parsedData.headers,
              rows: parsedData.rows,
              truncated: Boolean(parsedData.truncated),
            });
          }
        }
      } catch {
        dataExplorerNode = null;
      }
    }

    if (!lines.length) {
      body = buildEmptyStateBox(ICONS.file(), '空文件', `${relPath} 暂无文本内容，可点击上方「编辑」写入内容。`);
      pane.appendChild(body);
    } else {
      const built = buildLineNumberedViewer(content, highlightLine);
      body = built.body;
      viewer = built.viewer;
      renderedLines = built.lineCount;
      pane.appendChild(body);
    }

    if (dataExplorerNode) {
      let showingData = !highlightLine;
      dataExplorerNode.hidden = !showingData;
      body.hidden = showingData;
      pane.appendChild(dataExplorerNode);

      const dataToggleBtn = el('button', `ghost-button small-button${showingData ? ' is-active' : ''}`, showingData ? '查看源码' : '数据视图');
      dataToggleBtn.type = 'button';
      dataToggleBtn.dataset.datalensToggle = 'true';
      dataToggleBtn.title = '在交互式表格/图表视图与原始文本之间切换';
      dataToggleBtn.addEventListener('click', () => {
        showingData = !showingData;
        dataExplorerNode.hidden = !showingData;
        body.hidden = showingData;
        dataToggleBtn.classList.toggle('is-active', showingData);
        dataToggleBtn.textContent = showingData ? '查看源码' : '数据视图';
      });
      actions.prepend(dataToggleBtn);
    }

    if (editBtn) {
      let editing = false;
      editBtn.addEventListener('click', () => {
        if (editing) return;
        editing = true;
        editBtn.disabled = true;
        body.hidden = true;
        if (dataExplorerNode) dataExplorerNode.hidden = true;

        const editorWrap = el('div', 'preview-editor-wrap');
        const toolbar = styleFlexRow(el('div', 'preview-editor-bar'), '6px');
        const statusEl = el('span', 'pane-meta', '编辑中 · Ctrl+S 保存');
        statusEl.style.flex = '1 1 auto';
        const cancelBtn = el('button', 'ghost-button small-button', '取消');
        cancelBtn.type = 'button';
        const saveBtn = el('button', 'primary-button small-button', '保存');
        saveBtn.type = 'button';
        toolbar.append(statusEl, cancelBtn, saveBtn);

        const textarea = el('textarea', 'preview-editor-textarea');
        textarea.spellcheck = false;
        textarea.value = content;
        editorWrap.append(toolbar, textarea);
        pane.appendChild(editorWrap);
        textarea.focus();

        const exitEdit = () => {
          editing = false;
          editBtn.disabled = false;
          editorWrap.remove();
          body.hidden = false;
        };

        const doSave = async () => {
          saveBtn.disabled = true;
          statusEl.textContent = '正在保存…';
          try {
            const saved = await saveWorkspaceFile(relPath, textarea.value, {
              expectedMtimeMs: fileData.mtimeMs ?? null,
            });
            showToast(`已保存 ${relPath}`, 'success', 1800);
            setState({ previewFile: saved });
            renderPreviewObject(saved, highlightLine);
            getGitOverview().then((git) => {
              if (git) setState({ git });
            }).catch(() => {});
          } catch (err) {
            saveBtn.disabled = false;
            statusEl.textContent = err?.code === 'FILE_CONFLICT'
              ? '保存失败：文件已在外部被修改'
              : `保存失败：${err?.message || '未知错误'}`;
            showToast(statusEl.textContent, 'error');
          }
        };

        cancelBtn.addEventListener('click', exitEdit);
        saveBtn.addEventListener('click', () => void doSave());
        textarea.addEventListener('keydown', (e) => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
            e.preventDefault();
            void doSave();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            exitEdit();
          }
        });
      });
    }

    if (viewer && highlightLine && highlightLine > 0 && highlightLine <= renderedLines) {
      const targetRow = viewer.querySelector(`[data-line="${highlightLine}"]`);
      if (targetRow && typeof targetRow.scrollIntoView === 'function') {
        requestAnimationFrame(() => targetRow.scrollIntoView({ block: 'center' }));
      }
    }
  }

  async function renderPreview(fileOrPath, opts = {}) {
    const pane = panes.preview;
    if (!pane) return;
    const rawLine = Number(opts?.line);
    const highlightLine = Number.isInteger(rawLine) && rawLine > 0 ? rawLine : null;

    if (!fileOrPath) {
      setState({ previewFile: null });
      renderPreviewObject(null);
      return;
    }

    if (typeof fileOrPath === 'string') {
      const seq = ++previewSeq;
      if (/\.(db|sqlite|sqlite3)$/i.test(fileOrPath.trim())) {
        pane.textContent = '';
        const header = el('div', 'pane-header');
        const topRow = styleFlexRow(el('div'), '6px');
        topRow.style.minWidth = '0';
        topRow.appendChild(el('span', 'pack-pill', 'SQLITE'));
        const pathEl = el('span', 'pane-title', fileOrPath);
        pathEl.title = fileOrPath;
        topRow.appendChild(pathEl);
        header.appendChild(topRow);
        pane.appendChild(header);
        pane.appendChild(renderSqliteExplorer({
          filePath: fileOrPath,
          apiClient: { queryWorkspaceSqlite },
        }));
        setState({ previewFile: { path: fileOrPath, isSqlite: true } });
        return;
      }
      renderLoadingState(pane, `正在读取 ${fileOrPath}…`);
      try {
        const data = await getWorkspaceFile(fileOrPath);
        if (seq !== previewSeq) return;
        setState({ previewFile: data });
        renderPreviewObject(data, highlightLine);
      } catch (error) {
        if (seq !== previewSeq) return;
        renderErrorState(pane, error.message || '读取文件失败', () => renderPreview(fileOrPath, opts));
      }
      return;
    }

    previewSeq++;
    setState({ previewFile: fileOrPath });
    renderPreviewObject(fileOrPath, highlightLine);
  }

  // --- 2. Diff Tab (#pane-diff) ---

  function populateDiffSelect(selectEl, activePath) {
    if (!selectEl) return;
    const prevValue = activePath !== undefined ? activePath : selectEl.value;
    selectEl.textContent = '';

    const allOpt = document.createElement('option');
    allOpt.value = '';
    const git = getState('git');
    const changes = Array.isArray(git?.changes) ? git.changes : [];
    allOpt.textContent = changes.length ? `全部未提交改动 (${changes.length})` : '全部未提交改动';
    selectEl.appendChild(allOpt);

    let hasSelected = prevValue === '';
    for (const change of changes) {
      const p = String(change.path || '');
      if (!p) continue;
      const opt = document.createElement('option');
      opt.value = p;
      const status = change.status || change.workTreeStatus || change.indexStatus || 'M';
      opt.textContent = `[${status}] ${p}`;
      if (p === prevValue) hasSelected = true;
      selectEl.appendChild(opt);
    }

    if (!hasSelected && prevValue) {
      const customOpt = document.createElement('option');
      customOpt.value = prevValue;
      customOpt.textContent = prevValue;
      selectEl.appendChild(customOpt);
    }
    selectEl.value = prevValue || '';
  }

  function renderDiffObject(data) {
    const pane = panes.diff;
    if (!pane) return;
    pane.textContent = '';

    const relPath = String(data?.path ?? currentDiffPath ?? '');
    currentDiffPath = relPath;
    const rawDiff = typeof data?.diff === 'string' ? data.diff : '';
    const parsed = parseDiffLines(rawDiff);

    const header = el('div', 'pane-header');
    header.style.flexDirection = 'column';
    header.style.alignItems = 'stretch';
    header.style.gap = '6px';

    const selectRow = styleFlexRow(el('div'), '6px');
    const select = document.createElement('select');
    select.setAttribute('aria-label', '选择要查看差异的文件');
    select.style.flex = '1 1 auto';
    select.style.minWidth = '0';
    select.style.height = '26px';
    select.style.padding = '0 8px';
    select.style.borderRadius = 'var(--radius-sm, 6px)';
    select.style.border = '1px solid var(--border-strong, rgba(255,255,255,0.14))';
    select.style.background = 'var(--bg-elevated, #1b212d)';
    select.style.color = 'var(--text, #e6edf3)';
    select.style.fontFamily = 'var(--font-mono)';
    select.style.fontSize = '11px';
    populateDiffSelect(select, relPath);
    select.addEventListener('change', () => renderDiff(select.value));
    diffSelectEl = select;

    const refreshBtn = makeIconRefreshButton('刷新 Git 差异', async () => {
      try {
        const overview = await getGitOverview();
        setState({ git: overview });
      } catch {
        // Keep current git overview if refresh fails.
      }
      await renderDiff(currentDiffPath);
    });
    selectRow.append(select, refreshBtn);

    const metaRow = styleFlexRow(el('div'), '8px');
    metaRow.style.justifyContent = 'space-between';

    const counts = styleFlexRow(el('div', 'pane-meta'), '6px');
    counts.style.fontVariantNumeric = 'tabular-nums';
    const addEl = el('span', '', `+${parsed.additions}`);
    addEl.style.color = 'var(--success, #22c55e)';
    addEl.style.fontWeight = '600';
    const delEl = el('span', '', `-${parsed.deletions}`);
    delEl.style.color = 'var(--danger, #ef4444)';
    delEl.style.fontWeight = '600';
    counts.append(addEl, delEl);

    const actions = styleFlexRow(el('div'), '4px');
    if (relPath && typeof onOpenFile === 'function') {
      const openBtn = el('button', 'ghost-button small-button', '预览文件');
      openBtn.type = 'button';
      openBtn.addEventListener('click', () => onOpenFile(relPath));
      actions.appendChild(openBtn);
    }
    const copyDiffBtn = makeCopyButton('复制', () => rawDiff, 'Diff 内容已复制');
    copyDiffBtn.disabled = !rawDiff.trim();
    actions.appendChild(copyDiffBtn);

    metaRow.append(counts, actions);
    header.append(selectRow, metaRow);
    pane.appendChild(header);

    if (data?.truncated) {
      appendNotice(pane, 'Diff 输出较大，已截断显示。');
    }

    if (!parsed.rows.length) {
      const desc = relPath ? `文件 ${relPath} 暂无未提交改动。` : '当前工作区与暂存区均无变更。';
      appendEmptyState(pane, ICONS.checkCircle(), '工作区干净，无未提交改动', desc);
      return;
    }

    const reviewView = createDiffReviewView({
      rawDiff,
      fallbackPath: relPath,
      mode: diffViewMode,
      comments: diffReviewComments,
      onModeChange: (nextMode) => {
        diffViewMode = nextMode === 'split' ? 'split' : 'unified';
      },
      onCommentsChange: (nextComments) => {
        diffReviewComments = Array.isArray(nextComments) ? nextComments : [];
      },
      onSendReview: (promptText) => {
        if (!promptText) return;
        if (typeof onSendToChat === 'function') {
          onSendToChat({ prompt: promptText });
        }
      },
    });
    pane.appendChild(reviewView.el);
  }

  async function renderDiff(diffOrPath = '') {
    const pane = panes.diff;
    if (!pane) return;

    if (diffOrPath && typeof diffOrPath === 'object') {
      diffSeq++;
      currentDiffPath = String(diffOrPath.path || '');
      setState({ diffData: diffOrPath });
      renderDiffObject(diffOrPath);
      return;
    }

    const relPath = typeof diffOrPath === 'string' ? diffOrPath : '';
    currentDiffPath = relPath;
    const seq = ++diffSeq;
    renderLoadingState(pane, relPath ? `正在加载 ${relPath} 差异…` : '正在加载 Git 差异…');

    try {
      const data = await getGitDiff(relPath);
      if (seq !== diffSeq) return;
      const normalized = {
        path: data?.path ?? relPath,
        diff: data?.diff ?? '',
        truncated: Boolean(data?.truncated),
      };
      setState({ diffData: normalized });
      renderDiffObject(normalized);
    } catch (error) {
      if (seq !== diffSeq) return;
      renderErrorState(pane, error.message || '加载 Git 差异失败', () => renderDiff(relPath));
    }
  }

  // --- 3. Session Tree Tab (#pane-tree) ---

  function syncTreeStreamingState() {
    if (!panes.tree) return;
    const streaming = Boolean(getState('isStreaming'));
    const buttons = panes.tree.querySelectorAll('[data-tree-action]');
    for (const btn of buttons) {
      const isCurrentLeaf = btn.dataset.isLeaf === 'true';
      btn.disabled = streaming || (btn.dataset.treeAction === 'branch' && isCurrentLeaf);
    }
  }

  function renderTreeData(data, sessionId) {
    const pane = panes.tree;
    if (!pane) return;
    pane.textContent = '';

    const entries = Array.isArray(data?.entries) ? data.entries : [];
    const leafId = data?.leafId || null;
    const activeSet = buildActiveBranchSet(entries, leafId);
    const shortSession = String(data?.sessionId || sessionId || '').slice(0, 10) || '--';
    const shortLeaf = leafId ? String(leafId).slice(0, 8) : '无';
    const streaming = Boolean(getState('isStreaming'));

    const header = el('div', 'pane-header');
    const info = el('div');
    info.style.minWidth = '0';
    info.appendChild(el('div', 'pane-title', `会话树 #${shortSession}`));
    info.appendChild(el('div', 'pane-meta', `${entries.length} 节点 · LEAF ${shortLeaf}`));

    const headerActions = el('div', 'tree-header-actions');
    const modeToggle = el('div', 'tree-view-toggle');
    modeToggle.setAttribute('role', 'group');
    modeToggle.setAttribute('aria-label', '会话树视图模式');
    for (const [modeKey, modeLabel] of [['list', '列表'], ['dag', '图形']]) {
      const mBtn = el('button', `tree-view-btn${treeViewMode === modeKey ? ' is-active' : ''}`, modeLabel);
      mBtn.type = 'button';
      mBtn.dataset.treeView = modeKey;
      mBtn.setAttribute('aria-pressed', treeViewMode === modeKey ? 'true' : 'false');
      mBtn.addEventListener('click', () => {
        if (treeViewMode === modeKey) return;
        treeViewMode = modeKey;
        renderTreeData(data, sessionId);
      });
      modeToggle.appendChild(mBtn);
    }
    const refreshBtn = makeIconRefreshButton('刷新会话树', () => refreshTree());
    headerActions.append(modeToggle, refreshBtn);
    header.append(info, headerActions);
    pane.appendChild(header);

    if (!entries.length) {
      appendEmptyState(pane, ICONS.branch(), '暂无会话树节点', '发送第一条消息后，这里会展示分支与分叉结构。');
      return;
    }

    if (treeViewMode === 'dag') {
      const dagEl = renderSessionDagSvg(
        { entries, leafId },
        {
          onSelectNode: async (nodeId) => {
            if (!nodeId || nodeId === leafId) return;
            if (getState('isStreaming')) {
              showToast('请先停止当前生成再切换分支', 'warning');
              return;
            }
            if (typeof onBranch === 'function') {
              await onBranch(nodeId);
            } else {
              const sid = getState('sessionId');
              const res = await branchSession(sid, nodeId);
              if (res?.history) setState({ history: res.history, liveContext: null });
              showToast(`已切换分支至节点 #${String(nodeId).slice(0, 8)}`, 'success');
              await refreshTree();
            }
          },
          onForkNode: async (nodeId) => {
            if (!nodeId) return;
            if (getState('isStreaming')) {
              showToast('请先停止当前生成再分叉会话', 'warning');
              return;
            }
            if (typeof onFork === 'function') {
              await onFork(nodeId);
            } else {
              const sid = getState('sessionId');
              const res = await forkSession(sid, nodeId);
              if (res?.sessionId) setState({ sessionId: res.sessionId, history: res.history || [] });
              showToast(`已从 #${String(nodeId).slice(0, 8)} 分叉新会话`, 'success');
              await refreshTree();
            }
          },
        }
      );
      pane.appendChild(dagEl);
      return;
    }

    const list = el('div', 'tree-node-list');
    const ordered = computeOrderedTreeRows(entries);
    const frag = document.createDocumentFragment();

    for (const { entry, depth } of ordered) {
      const meta = getTreeEntryMeta(entry);
      const isLeaf = entry.id === leafId;
      const isOnBranch = activeSet.has(entry.id);

      const node = el(
        'div',
        `tree-node${isOnBranch ? ' is-active-branch' : ''}${isLeaf ? ' is-leaf' : ''}`
      );
      const indentDepth = Math.min(depth, 8);
      if (indentDepth > 0) {
        node.style.setProperty('--depth', String(indentDepth));
      }

      const head = el('div', 'tree-node-head');
      const badges = el('div', 'tree-badges');
      badges.appendChild(el('span', `tree-type-badge is-${meta.badge}`, meta.label));
      if (isLeaf) {
        badges.appendChild(el('span', 'tree-leaf-badge', 'LEAF'));
      }
      const idSpan = el('span', 'pane-meta', `#${String(entry.id).slice(0, 8)}`);
      idSpan.title = String(entry.id);
      badges.appendChild(idSpan);

      head.appendChild(badges);
      if (entry.timestamp) {
        const timeText = formatTime(entry.timestamp);
        if (timeText) {
          const ts = el('span', 'pane-meta', timeText);
          ts.style.fontVariantNumeric = 'tabular-nums';
          head.appendChild(ts);
        }
      }

      const text = el('div', 'tree-node-text', meta.preview || '（空内容）');
      text.title = meta.preview || '';
      node.append(head, text);

      if (entry.type !== 'label') {
        const actions = el('div', 'tree-node-actions');

        const branchBtn = el('button', 'ghost-button small-button', isLeaf ? '当前' : '切换分支');
        branchBtn.type = 'button';
        branchBtn.dataset.treeAction = 'branch';
        branchBtn.dataset.isLeaf = isLeaf ? 'true' : 'false';
        branchBtn.disabled = isLeaf || streaming;
        branchBtn.addEventListener('click', async () => {
          if (getState('isStreaming')) {
            showToast('请先停止当前生成再切换分支', 'warning');
            return;
          }
          branchBtn.disabled = true;
          try {
            if (typeof onBranch === 'function') {
              await onBranch(entry.id);
            } else {
              const sid = getState('sessionId');
              const res = await branchSession(sid, entry.id);
              if (res?.history) setState({ history: res.history, liveContext: null });
              showToast(`已切换分支至节点 #${String(entry.id).slice(0, 8)}`, 'success');
              await refreshTree();
            }
          } catch (error) {
            showToast(`切换分支失败：${error.message}`, 'error');
            branchBtn.disabled = isLeaf || Boolean(getState('isStreaming'));
          }
        });

        const forkBtn = el('button', 'ghost-button small-button', '分叉');
        forkBtn.type = 'button';
        forkBtn.dataset.treeAction = 'fork';
        forkBtn.dataset.isLeaf = isLeaf ? 'true' : 'false';
        forkBtn.disabled = streaming;
        forkBtn.addEventListener('click', async () => {
          if (getState('isStreaming')) {
            showToast('请先停止当前生成再分叉会话', 'warning');
            return;
          }
          forkBtn.disabled = true;
          try {
            if (typeof onFork === 'function') {
              await onFork(entry.id);
            } else {
              const sid = getState('sessionId');
              const res = await forkSession(sid, entry.id);
              if (res?.sessionId) setState({ sessionId: res.sessionId, history: res.history || [] });
              showToast(`已从 #${String(entry.id).slice(0, 8)} 分叉新会话`, 'success');
              await refreshTree();
            }
          } catch (error) {
            showToast(`分叉失败：${error.message}`, 'error');
            forkBtn.disabled = Boolean(getState('isStreaming'));
          }
        });

        actions.append(branchBtn, forkBtn);
        node.appendChild(actions);
      }

      frag.appendChild(node);
    }

    list.appendChild(frag);
    pane.appendChild(list);
  }

  async function refreshTree(sessionIdOverride) {
    const pane = panes.tree;
    if (!pane) return;
    const sessionId = sessionIdOverride || getState('sessionId');
    if (!sessionId) {
      renderEmptyState(pane, ICONS.branch(), '暂无活跃会话', '先新建或选择一个会话。');
      return;
    }

    const seq = ++treeSeq;
    renderLoadingState(pane, '正在加载会话树…');
    try {
      const data = await getTree(sessionId);
      if (seq !== treeSeq) return;
      setState({ tree: data, leafId: data?.leafId || null });
      renderTreeData(data, sessionId);
    } catch (error) {
      if (seq !== treeSeq) return;
      renderErrorState(pane, error.message || '加载会话树失败', () => refreshTree(sessionId));
    }
  }

  // --- 4. Telemetry & Cache Dashboard Tab (#pane-stats) ---

  const BREAKDOWN_SEGMENT_LABELS = {
    systemPrompt: '系统提示词',
    contextFiles: '上下文文件',
    longTermMemory: '长期记忆',
    activeTools: '激活工具',
    conversation: '对话历史',
    toolResults: '工具结果',
    compaction: '压缩摘要',
  };

  function formatTraceError(err) {
    if (!err) return '';
    if (typeof err === 'string') return err;
    if (typeof err === 'object') {
      const parts = [];
      if (err.message) parts.push(String(err.message));
      if (err.cause) {
        const causeStr = typeof err.cause === 'string'
          ? err.cause
          : (err.cause?.message || formatSnippet(err.cause, 140));
        if (causeStr && !parts.includes(causeStr)) parts.push(`cause: ${causeStr}`);
      }
      if (!parts.length) return formatSnippet(err, 220);
      return parts.join(' · ');
    }
    return String(err);
  }

  function buildTraceItemNode(trace) {
    const t = trace && typeof trace === 'object' ? trace : {};
    const statusNum = Number(t.httpStatus);
    const hasHttpStatus = Number.isFinite(statusNum) && statusNum > 0;
    const isErr = Boolean(t.error) || (hasHttpStatus && statusNum >= 400);

    const item = el('div', `trace-item${isErr ? ' is-error' : ''}`);

    const top = el('div', 'trace-item-top');
    const idGroup = el('div', 'trace-item-id');
    const roundLabel = Number.isFinite(Number(t.round)) ? `R${t.round}` : 'R?';
    idGroup.appendChild(el('span', 'trace-round', roundLabel));
    const modelText = String(t.model || 'unknown');
    const modelEl = el('span', 'trace-model', modelText);
    modelEl.title = modelText;
    idGroup.appendChild(modelEl);

    const badges = el('div', 'trace-badges');
    if (hasHttpStatus) {
      const cls = statusNum >= 400 ? 'is-danger' : 'is-ok';
      badges.appendChild(el('span', `trace-badge ${cls}`, String(statusNum)));
    } else if (isErr) {
      badges.appendChild(el('span', 'trace-badge is-danger', 'ERR'));
    }
    const retries = Number(t.retryCount || 0);
    if (Number.isFinite(retries) && retries > 0) {
      badges.appendChild(el('span', 'trace-badge is-warn', `重试×${retries}`));
    }
    if (t.limitReason) {
      const limitText = t.limitReason === 'loop_detected' ? '循环暂停' : '轮数上限';
      badges.appendChild(el('span', 'trace-badge is-warn', limitText));
    }
    if (Number.isFinite(Number(t.toolCount)) && Number(t.toolCount) > 0) {
      badges.appendChild(el('span', 'trace-badge', `${Number(t.toolCount)} 工具`));
    }

    top.append(idGroup, badges);
    item.appendChild(top);

    const metrics = el('div', 'trace-metrics');
    const addMetric = (label, cls = '', title = '') => {
      const span = el('span', cls, label);
      if (title) span.title = title;
      metrics.appendChild(span);
    };

    if (Number.isFinite(Number(t.ttftMs)) && t.ttftMs !== null) {
      addMetric(`TTFT ${formatMs(Number(t.ttftMs)) || `${Math.round(Number(t.ttftMs))}ms`}`);
    }
    if (Number.isFinite(Number(t.tps)) && Number(t.tps) > 0) {
      const isE2e = t.tpsMode === 'e2e';
      addMetric(
        `${isE2e ? '均速' : 'TPS'} ${Number(t.tps).toFixed(1)}`,
        'trace-metric-strong',
        isE2e ? '按总耗时计算的端到端均速 (tok/s)' : '按生成阶段计算的流式 TPS (tok/s)'
      );
    }
    if (Number.isFinite(Number(t.durationMs)) && t.durationMs !== null) {
      addMetric(`耗时 ${formatMs(Number(t.durationMs)) || `${Math.round(Number(t.durationMs))}ms`}`);
    }

    if (t.promptTokens !== null && t.promptTokens !== undefined || t.completionTokens !== null && t.completionTokens !== undefined) {
      addMetric(`入 ${formatCompactNum(t.promptTokens ?? 0)} / 出 ${formatCompactNum(t.completionTokens ?? 0)}`);
    }

    if (t.cacheReported === false) {
      addMetric('缓存 未返回', '', '上游接口未在 usage 中返回缓存字段');
    } else if (
      t.cacheReported === true ||
      (t.cacheRate !== null && t.cacheRate !== undefined && t.cacheRate !== '' && Number.isFinite(Number(t.cacheRate)))
    ) {
      const rawRate = Number(t.cacheRate);
      const pct = Number.isFinite(rawRate)
        ? (rawRate <= 1 && rawRate > 0 ? rawRate * 100 : rawRate)
        : (Number(t.promptTokens) > 0 && Number.isFinite(Number(t.cachedTokens))
          ? (Number(t.cachedTokens) / Number(t.promptTokens)) * 100
          : 0);
      const pctStr = pct === 0 || pct === 100 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
      const cachedTok = Number(t.cachedTokens || 0);
      const cacheText = pct > 0 && cachedTok > 0
        ? `缓存 ${pctStr} (${formatCompactNum(cachedTok)})`
        : `缓存 ${pctStr}`;
      addMetric(
        cacheText,
        pct > 0 ? 'trace-metric-cache-hit' : '',
        pct > 0 ? '上游前缀缓存命中' : '上游接口明确返回 cached_tokens = 0'
      );
    } else {
      addMetric('缓存 未返回', '', '上游接口未在 usage 中返回缓存字段');
    }

    if (Number.isFinite(Number(t.requestChars)) && Number(t.requestChars) > 0) {
      addMetric(`请求 ${formatCompactNum(t.requestChars)}字`);
    }
    if (t.stopReason) {
      addMetric(`stop:${t.stopReason}`);
    }

    if (metrics.childElementCount > 0) {
      item.appendChild(metrics);
    }

    if (!t.cacheReported && Array.isArray(t.usageKeys) && t.usageKeys.length > 0) {
      const cleanKeys = t.usageKeys
        .map((k) => String(k ?? '').trim())
        .filter(Boolean);
      if (cleanKeys.length > 0) {
        const MAX_DISPLAY_KEYS = 10;
        const shownKeys = cleanKeys.slice(0, MAX_DISPLAY_KEYS);
        const overflowCount = cleanKeys.length - shownKeys.length;
        const displayText = overflowCount > 0
          ? `usage 字段: ${shownKeys.join(', ')} +${overflowCount}`
          : `usage 字段: ${shownKeys.join(', ')}`;
        const keysEl = el('div', 'trace-usage-keys', displayText);
        keysEl.title = `usage 字段: ${cleanKeys.join(', ')}`;
        item.appendChild(keysEl);
      }
    }

    const errText = formatTraceError(t.error);
    if (errText) {
      item.appendChild(el('div', 'trace-error', errText));
    }

    return item;
  }

  function buildTraceSection() {
    const card = el('div', 'trace-card');
    card.dataset.traceCard = 'true';

    const head = el('div', 'trace-header');
    const left = el('div', 'trace-header-left');
    left.appendChild(el('span', '', '请求 Trace 诊断'));
    left.appendChild(el('span', 'pane-meta', `${currentTraces.length} 条`));

    const actions = el('div', 'trace-header-actions');
    const refreshBtn = el('button', 'ghost-button small-button', '刷新');
    refreshBtn.type = 'button';
    refreshBtn.title = '刷新请求 Trace';
    refreshBtn.disabled = tracesLoading;
    refreshBtn.addEventListener('click', () => refreshTraces());

    const clearBtn = el('button', 'ghost-button small-button', '清空');
    clearBtn.type = 'button';
    clearBtn.title = '清空当前会话 Trace 记录';
    clearBtn.disabled = tracesLoading || !getState('sessionId') || currentTraces.length === 0;
    clearBtn.addEventListener('click', async () => {
      const sid = getState('sessionId');
      if (!sid) return;
      clearBtn.disabled = true;
      try {
        await clearSessionTraces(sid);
        if (sid === getState('sessionId')) {
          currentTraces = [];
          tracesError = '';
          updateTraceMount();
        }
        showToast('已清空请求 Trace 记录', 'success', 1600);
      } catch (error) {
        showToast(`清空 Trace 失败：${error.message || '未知错误'}`, 'error');
        clearBtn.disabled = false;
      }
    });

    actions.append(refreshBtn, clearBtn);
    head.append(left, actions);
    card.appendChild(head);

    if (!getState('sessionId')) {
      card.appendChild(el('div', 'trace-empty', '暂无活跃会话。'));
      return card;
    }

    if (tracesError) {
      card.appendChild(el('div', 'trace-error', tracesError));
      return card;
    }

    if (tracesLoading && currentTraces.length === 0) {
      card.appendChild(el('div', 'trace-empty', '正在加载请求 Trace…'));
      return card;
    }

    if (!currentTraces.length) {
      card.appendChild(el('div', 'trace-empty', '当前会话暂无 LLM 请求 Trace，发起对话后自动记录。'));
      return card;
    }

    const list = el('div', 'trace-list');
    // Show most recent calls first.
    const ordered = [...currentTraces].reverse().slice(0, 50);
    for (const trace of ordered) {
      list.appendChild(buildTraceItemNode(trace));
    }
    card.appendChild(list);
    return card;
  }

  function updateTraceMount() {
    const pane = panes.stats;
    if (!pane) return;
    const existing = pane.querySelector('[data-trace-card="true"]');
    const nextCard = buildTraceSection();
    if (existing && existing.parentNode) {
      existing.replaceWith(nextCard);
      return;
    }
    const wrap = pane.querySelector('.stats-wrap');
    if (wrap) {
      wrap.appendChild(nextCard);
    }
  }

  async function refreshTraces(sessionIdOverride) {
    const sessionId = sessionIdOverride || getState('sessionId');
    if (!sessionId) {
      currentTraces = [];
      tracesError = '';
      tracesLoading = false;
      tracesSessionId = '';
      updateTraceMount();
      return;
    }
    const seq = ++tracesSeq;
    tracesLoading = true;
    tracesError = '';
    if (tracesSessionId !== sessionId) {
      currentTraces = [];
      tracesSessionId = sessionId;
    }
    updateTraceMount();

    try {
      const data = await getSessionTraces(sessionId);
      if (seq !== tracesSeq || sessionId !== getState('sessionId')) return;
      currentTraces = Array.isArray(data?.traces) ? data.traces : [];
      tracesError = '';
    } catch (error) {
      if (seq !== tracesSeq || sessionId !== getState('sessionId')) return;
      tracesError = error?.message || '获取请求 Trace 失败';
    } finally {
      if (seq === tracesSeq) {
        tracesLoading = false;
        updateTraceMount();
      }
    }
  }

  function appendLiveTrace(trace) {
    if (!trace || typeof trace !== 'object') return;
    const sid = getState('sessionId');
    if (sid && tracesSessionId && tracesSessionId !== sid) {
      currentTraces = [];
      tracesSessionId = sid;
    } else if (sid && !tracesSessionId) {
      tracesSessionId = sid;
    }
    tracesError = '';
    const traceId = trace.id;
    const existingIdx = traceId
      ? currentTraces.findIndex((item) => item && item.id === traceId)
      : -1;
    if (existingIdx >= 0) {
      currentTraces = currentTraces.map((item, i) => (i === existingIdx ? trace : item));
    } else {
      currentTraces = [...currentTraces, trace];
      if (currentTraces.length > 200) {
        currentTraces = currentTraces.slice(-200);
      }
    }
    if (panes.stats && !panes.stats.hidden) {
      updateTraceMount();
    }
  }

  function buildKpiCard(label, valueText, subText, accentClass = '') {
    const card = el('div', `kpi-card${accentClass ? ` ${accentClass}` : ''}`);
    card.appendChild(el('div', 'kpi-label', label));
    card.appendChild(el('div', 'kpi-value', valueText));
    if (subText) card.appendChild(el('div', 'kpi-sub', subText));
    return card;
  }

  function renderStatsData(stats) {
    const pane = panes.stats;
    if (!pane) return;
    pane.textContent = '';

    const data = stats && typeof stats === 'object' ? stats : {};
    const turns = Number(data.turns ?? data.assistantCount ?? 0);
    const totalPrompt = Number(data.totalPromptTokens ?? 0);
    const totalCompletion = Number(data.totalCompletionTokens ?? 0);
    const totalTokens = Number(data.totalTokens ?? totalPrompt + totalCompletion);
    const totalCached = Number(data.totalCachedTokens ?? 0);
    const appCacheHits = Number(data.appCacheHits ?? 0);
    const avgTtftMs = Number.isFinite(Number(data.avgTtftMs)) && data.avgTtftMs !== null
      ? Number(data.avgTtftMs)
      : null;
    const avgTps = Number.isFinite(Number(data.avgTps)) && data.avgTps !== null
      ? Number(data.avgTps)
      : null;
    const cacheRateRaw = Number(data.cacheHitRate);
    const cacheRatePct = Number.isFinite(cacheRateRaw)
      ? (cacheRateRaw <= 1 && cacheRateRaw > 0 ? cacheRateRaw * 100 : cacheRateRaw)
      : (totalPrompt > 0 ? (totalCached / totalPrompt) * 100 : 0);
    const series = Array.isArray(data.series) ? data.series : [];
    const toolCounts = Array.isArray(data.toolCounts) ? data.toolCounts : [];
    const totalTools = Number(data.toolCallsCount ?? toolCounts.reduce((sum, t) => sum + Number(t.count || 0), 0));

    const header = el('div', 'pane-header');
    const titleBox = el('div');
    titleBox.style.minWidth = '0';
    titleBox.appendChild(el('div', 'pane-title', '性能与缓存遥测'));
    const metaText = totalTools > 0 ? `${turns} 回合 · ${totalTools} 次工具调用` : `${turns} 回合`;
    titleBox.appendChild(el('div', 'pane-meta', metaText));
    header.append(titleBox, makeIconRefreshButton('刷新统计数据', () => refreshStats()));
    pane.appendChild(header);

    if (turns === 0 && series.length === 0 && totalTokens === 0) {
      const wrap = el('div', 'stats-wrap');
      const box = el('div', 'pane-empty');
      const ic = el('div');
      ic.style.marginBottom = '8px';
      ic.style.opacity = '0.55';
      ic.style.display = 'inline-flex';
      ic.appendChild(ICONS.chart());
      const t = el('div', '', '暂无遥测数据');
      t.style.color = 'var(--text-secondary)';
      t.style.fontWeight = '600';
      t.style.marginBottom = '4px';
      const d = el('div', '', '完成一轮对话后，这里将实时显示 TTFT、TPS、缓存命中率与工具调用分布。');
      d.style.fontSize = '12px';
      d.style.color = 'var(--text-muted)';
      box.append(ic, t, d);
      wrap.append(box, buildTraceSection());
      pane.appendChild(wrap);
      return;
    }

    const wrap = el('div', 'stats-wrap');

    // 4 Sleek KPI Cards
    const grid = el('div', 'stats-kpi-grid');
    const ttftText = avgTtftMs !== null && avgTtftMs > 0 ? (formatMs(avgTtftMs) || '--') : '--';
    const tpsText = avgTps !== null && avgTps > 0 ? `${avgTps.toFixed(1)}` : '--';
    const cachePctText = `${cacheRatePct === 0 || cacheRatePct === 100 ? Math.round(cacheRatePct) : cacheRatePct.toFixed(1)}%`;
    const cacheSub = appCacheHits > 0
      ? `缓存 ${formatCompactNum(totalCached)} · 应用命中 ${appCacheHits}`
      : `缓存读取 ${formatCompactNum(totalCached)} tok`;

    grid.append(
      buildKpiCard('平均 TTFT', ttftText, '首字响应延迟', 'is-accent'),
      buildKpiCard('平均 TPS', tpsText, avgTps > 0 ? 'tok / sec' : '等待输出数据', 'is-teal'),
      buildKpiCard('总缓存命中率', cachePctText, cacheSub, cacheRatePct > 0 ? 'is-green' : ''),
      buildKpiCard('总 Tokens', formatCompactNum(totalTokens), `入 ${formatCompactNum(totalPrompt)} · 出 ${formatCompactNum(totalCompletion)}`, 'is-violet')
    );
    wrap.appendChild(grid);

    // Pure-SVG Charts
    wrap.appendChild(buildBarChartCard({
      title: 'TTFT 延迟 (ms)',
      subtitle: avgTtftMs ? `均值 ${formatMs(avgTtftMs)}` : '',
      series,
      valueGetter: (p) => p.ttftMs,
      formatVal: (v) => formatMs(v) || `${Math.round(v)}ms`,
      color: 'var(--accent, #5b8cff)',
      referenceValue: avgTtftMs,
      referenceLabel: avgTtftMs ? `均值 ${formatMs(avgTtftMs)}` : '',
    }));

    wrap.appendChild(buildSparklineCard({
      title: 'TPS 吞吐 (tok/s)',
      subtitle: avgTps ? `均值 ${avgTps.toFixed(1)} tok/s` : '',
      series,
      valueGetter: (p) => p.tps,
      formatVal: (v) => `${Number(v).toFixed(1)} tok/s`,
      stroke: 'var(--steer, #14b8a6)',
    }));

    wrap.appendChild(buildBarChartCard({
      title: '缓存命中率 (%)',
      subtitle: appCacheHits > 0 ? `应用缓存 ${appCacheHits} 次` : `总体 ${cachePctText}`,
      series,
      valueGetter: (p) => {
        const raw = Number(p.cacheRate);
        if (!Number.isFinite(raw)) return p.cacheHit ? 100 : 0;
        return raw <= 1 && raw > 0 ? raw * 100 : raw;
      },
      formatVal: (v, p) => {
        const pct = v === 0 || v === 100 ? Math.round(v) : v.toFixed(1);
        return p?.cacheHit ? `${pct}% (应用缓存)` : `${pct}%`;
      },
      maxOverride: 100,
      barColorFn: (p, v) => {
        if (p?.cacheHit || v > 0) return 'var(--success, #22c55e)';
        return 'var(--border-strong, rgba(255,255,255,0.16))';
      },
    }));

    // Tool Usage Frequency Horizontal Bar Breakdown
    const toolCard = el('div', 'stats-chart-card');
    const toolHead = el('div', 'stats-chart-header');
    toolHead.appendChild(el('span', '', '工具调用分布'));
    toolHead.appendChild(el('span', 'pane-meta', `共 ${totalTools} 次`));
    toolCard.appendChild(toolHead);

    const sortedTools = [...toolCounts]
      .filter((t) => t && t.name && Number(t.count) > 0)
      .sort((a, b) => Number(b.count) - Number(a.count));

    if (!sortedTools.length) {
      toolCard.appendChild(el('div', 'pane-meta', '当前会话尚未调用任何工具'));
    } else {
      const maxCount = Math.max(...sortedTools.map((t) => Number(t.count)), 1);
      const list = el('div', 'tool-usage-list');
      for (const item of sortedTools.slice(0, 12)) {
        const count = Number(item.count);
        const pct = Math.max(4, Math.round((count / maxCount) * 100));
        const share = totalTools > 0 ? Math.round((count / totalTools) * 100) : 0;

        const row = el('div', 'tool-usage-row');
        const meta = el('div', 'tool-usage-meta');
        const nameEl = el('span', '', item.name);
        nameEl.title = item.name;
        const countEl = el('span', '', `${count} (${share}%)`);
        countEl.style.fontVariantNumeric = 'tabular-nums';
        meta.append(nameEl, countEl);

        const track = el('div', 'tool-usage-track');
        const fill = el('div', 'tool-usage-fill');
        fill.style.width = `${pct}%`;
        track.appendChild(fill);

        row.append(meta, track);
        list.appendChild(row);
      }
      toolCard.appendChild(list);
    }

    wrap.appendChild(toolCard);
    wrap.appendChild(buildTraceSection());
    pane.appendChild(wrap);
  }

  async function refreshStats(sessionIdOverride) {
    const pane = panes.stats;
    if (!pane) return;
    const sessionId = sessionIdOverride || getState('sessionId');
    if (!sessionId) {
      currentTraces = [];
      tracesError = '';
      tracesSessionId = '';
      renderEmptyState(pane, ICONS.chart(), '暂无活跃会话', '选择会话后可查看性能与缓存统计。');
      return;
    }

    const seq = ++statsSeq;
    const myTraceSeq = ++tracesSeq;
    tracesLoading = true;
    tracesError = '';
    if (tracesSessionId !== sessionId) {
      currentTraces = [];
      tracesSessionId = sessionId;
    }
    if (!pane.querySelector('.stats-kpi-grid')) {
      renderLoadingState(pane, '正在汇总性能统计…');
    }

    try {
      const [statsRes, tracesRes] = await Promise.allSettled([
        getSessionStats(sessionId),
        getSessionTraces(sessionId),
      ]);
      if (seq !== statsSeq) return;

      if (myTraceSeq === tracesSeq) {
        if (tracesRes.status === 'fulfilled') {
          currentTraces = Array.isArray(tracesRes.value?.traces) ? tracesRes.value.traces : [];
          tracesError = '';
        } else {
          tracesError = tracesRes.reason?.message || '获取请求 Trace 失败';
        }
        tracesLoading = false;
      }

      if (statsRes.status === 'fulfilled') {
        setState({ stats: statsRes.value });
        renderStatsData(statsRes.value);
      } else {
        renderErrorState(pane, statsRes.reason?.message || '获取会话统计失败', () => refreshStats(sessionId));
      }
    } catch (error) {
      if (seq !== statsSeq) return;
      tracesLoading = false;
      renderErrorState(pane, error.message || '获取会话统计失败', () => refreshStats(sessionId));
    }
  }

  // --- 5. Context & Skills Tab (#pane-context) ---

  function groupToolsByPack(tools) {
    const map = new Map();
    for (const tool of Array.isArray(tools) ? tools : []) {
      const pack = (typeof tool === 'object' && tool ? (tool.pack || tool.group || tool.category) : null) || 'core';
      if (!map.has(pack)) map.set(pack, []);
      map.get(pack).push(tool);
    }
    return map;
  }

  function renderDetailView(pane, { badgeText, badgeClass, title, description, pathText, sizeBytes, bodyText }) {
    pane.textContent = '';

    const header = el('div', 'pane-header');
    const backBtn = el('button', 'ghost-button small-button');
    backBtn.type = 'button';
    backBtn.append(ICONS.back(), el('span', '', '返回列表'));
    backBtn.addEventListener('click', () => {
      contextMode = 'overview';
      selectedSkill = null;
      selectedContextFile = null;
      renderContextOverview(pane);
    });
    const copyBtn = makeCopyButton('复制内容', () => bodyText || '', '内容已复制');
    header.append(backBtn, copyBtn);
    pane.appendChild(header);

    const wrap = el('div', 'context-wrap');
    const card = el('div', 'context-card');
    const cardHead = el('div', 'context-card-header');
    const headLeft = styleFlexRow(el('div'), '6px');
    headLeft.style.minWidth = '0';
    headLeft.appendChild(el('span', `tree-type-badge ${badgeClass}`, badgeText));
    const titleSpan = el('span', '', title || badgeText);
    titleSpan.style.overflow = 'hidden';
    titleSpan.style.textOverflow = 'ellipsis';
    titleSpan.style.whiteSpace = 'nowrap';
    headLeft.appendChild(titleSpan);
    cardHead.appendChild(headLeft);
    if (sizeBytes !== undefined) {
      cardHead.appendChild(el('span', 'pane-meta', formatBytes(sizeBytes)));
    }
    card.appendChild(cardHead);

    if (description || pathText) {
      const meta = el('div', 'context-card-body');
      meta.style.maxHeight = 'none';
      meta.style.borderBottom = '1px solid var(--border-subtle)';
      meta.style.whiteSpace = 'normal';
      meta.style.display = 'flex';
      meta.style.flexDirection = 'column';
      meta.style.gap = '4px';
      if (description) {
        const descEl = el('div', '', description);
        descEl.style.color = 'var(--text-secondary)';
        meta.appendChild(descEl);
      }
      if (pathText) {
        const p = el('div', 'pane-meta', pathText);
        p.title = pathText;
        p.style.whiteSpace = 'normal';
        p.style.wordBreak = 'break-all';
        meta.appendChild(p);
      }
      card.appendChild(meta);
    }

    const body = el('pre', 'context-card-body', bodyText || '（暂无正文内容）');
    body.style.margin = '0';
    body.style.maxHeight = 'none';
    body.style.fontFamily = 'var(--font-mono)';
    body.style.fontSize = '11.5px';
    card.appendChild(body);

    wrap.appendChild(card);
    pane.appendChild(wrap);
  }

  function renderSkillDetail(pane, skill) {
    renderDetailView(pane, {
      badgeText: 'SKILL.md',
      badgeClass: 'is-compaction',
      title: skill.name || '未命名技能',
      description: skill.description || '',
      pathText: skill.path || '',
      bodyText: skill.body || '',
    });
  }

  function renderContextFileDetail(pane, file) {
    renderDetailView(pane, {
      badgeText: 'AGENTS.md',
      badgeClass: 'is-assistant',
      title: String(file.path || 'AGENTS.md').split(/[\\/]/).pop(),
      pathText: file.path || '',
      sizeBytes: file.size ?? String(file.content || '').length,
      bodyText: file.content || '',
    });
  }

  function makeClickableContextRow(title, badgeText, badgeClass, metaText, snippetText, onClick) {
    const btn = el('button');
    btn.type = 'button';
    btn.style.width = '100%';
    btn.style.textAlign = 'left';
    btn.style.padding = '8px 10px';
    btn.style.borderRadius = 'var(--radius-sm, 6px)';
    btn.style.border = '1px solid var(--border)';
    btn.style.background = 'var(--bg-elevated, rgba(255,255,255,0.03))';
    btn.style.display = 'flex';
    btn.style.flexDirection = 'column';
    btn.style.gap = '4px';
    btn.style.cursor = 'pointer';

    const top = styleFlexRow(el('div'), '6px');
    top.style.justifyContent = 'space-between';
    const titleEl = el('span', '', title);
    titleEl.style.fontFamily = 'var(--font-mono)';
    titleEl.style.fontSize = '11.5px';
    titleEl.style.fontWeight = '600';
    titleEl.style.color = 'var(--text)';
    titleEl.style.overflow = 'hidden';
    titleEl.style.textOverflow = 'ellipsis';
    titleEl.style.whiteSpace = 'nowrap';
    titleEl.title = title;

    const right = el('span', badgeClass ? `tree-type-badge ${badgeClass}` : 'pane-meta', badgeText || metaText || '');
    top.append(titleEl, right);

    const desc = el('div', '', snippetText || '');
    desc.style.fontSize = '11.5px';
    desc.style.color = 'var(--text-muted)';
    desc.style.lineHeight = '1.45';
    desc.style.display = '-webkit-box';
    desc.style.webkitLineClamp = '2';
    desc.style.webkitBoxOrient = 'vertical';
    desc.style.overflow = 'hidden';

    btn.append(top, desc);
    btn.addEventListener('click', onClick);
    return btn;
  }

  function buildContextBreakdownCard() {
    const card = el('div', 'ctx-breakdown-card');
    card.dataset.ctxBreakdownCard = 'true';

    const head = el('div', 'ctx-breakdown-head');
    const headLeft = el('div', 'ctx-breakdown-head-left');
    headLeft.appendChild(el('span', '', '上下文构成拆解'));
    const savedTokens = Number(currentBreakdown?.deferredSavedTokens || 0);
    if (Number.isFinite(savedTokens) && savedTokens > 0) {
      const savedBadge = el(
        'span',
        'ctx-breakdown-saved-badge',
        `已节省 ~${formatCompactNum(savedTokens)} tok`
      );
      const deferredNames = Array.isArray(currentBreakdown?.deferredToolNames)
        ? currentBreakdown.deferredToolNames
        : [];
      if (deferredNames.length > 0) {
        savedBadge.title = `按需延迟加载节省约 ${formatNum(savedTokens)} tokens：${deferredNames.join(', ')}`;
      } else {
        savedBadge.title = `按需延迟加载低频工具包节省约 ${formatNum(savedTokens)} tokens`;
      }
      headLeft.appendChild(savedBadge);
    }
    head.append(headLeft, makeIconRefreshButton('刷新上下文拆解', () => refreshContextBreakdown()));
    card.appendChild(head);

    const body = el('div', 'ctx-breakdown-body');
    const sessionId = getState('sessionId');
    if (!sessionId) {
      body.appendChild(el('div', 'ctx-breakdown-empty', '暂无活跃会话，发送消息后可查看上下文 Token 构成拆解。'));
      card.appendChild(body);
      return card;
    }

    if (breakdownError) {
      body.appendChild(el('div', 'ctx-breakdown-error', `拆解加载失败：${breakdownError}`));
      card.appendChild(body);
      return card;
    }

    if (breakdownLoading && !currentBreakdown) {
      body.appendChild(el('div', 'ctx-breakdown-empty', '正在计算上下文构成…'));
      card.appendChild(body);
      return card;
    }

    if (!currentBreakdown) {
      body.appendChild(el('div', 'ctx-breakdown-empty', '点击右上角刷新以读取当前会话上下文拆解。'));
      card.appendChild(body);
      return card;
    }

    const b = currentBreakdown;
    const windowTok = Number(b.contextWindowTokens || 0);
    const contextTok = Number(b.contextTokens ?? b.totalEstimatedTokens ?? 0);
    const lastPromptTok = Number(b.lastPromptTokens || 0);
    const totalEstTok = Number(b.totalEstimatedTokens || 0);
    const segments = Array.isArray(b.segments) ? b.segments : [];

    const summaryRow = el('div', 'ctx-breakdown-summary');
    const totalSpan = el(
      'span',
      'ctx-breakdown-total',
      windowTok > 0
        ? `${formatCompactNum(contextTok)} / ${formatCompactNum(windowTok)}`
        : `估算 ${formatCompactNum(totalEstTok || contextTok)} tok`
    );
    const rightMeta = lastPromptTok > 0
      ? `上轮实测 ${formatCompactNum(lastPromptTok)} tok`
      : `本地估算 ${formatCompactNum(totalEstTok)} tok`;
    summaryRow.append(totalSpan, el('span', '', rightMeta));
    body.appendChild(summaryRow);

    // Stacked proportion bar
    const bar = el('div', 'ctx-breakdown-bar');
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', '上下文 Token 占比条');
    for (const seg of segments) {
      const pctVal = Number(seg?.pct || 0);
      const tokVal = Number(seg?.tokens || 0);
      if (tokVal <= 0 && pctVal <= 0) continue;
      const key = String(seg.key || 'other');
      const segEl = el('div', `ctx-breakdown-seg seg-${key}`);
      const widthPct = Math.max(pctVal > 0 ? pctVal : 0, tokVal > 0 ? 1.5 : 0);
      segEl.style.width = `${widthPct.toFixed(2)}%`;
      const label = seg.label || BREAKDOWN_SEGMENT_LABELS[key] || key;
      segEl.title = `${label}：${formatNum(tokVal)} tok (${pctVal.toFixed(1)}%)`;
      bar.appendChild(segEl);
    }
    body.appendChild(bar);

    // Per-segment legend rows
    if (segments.length > 0) {
      const rows = el('div', 'ctx-breakdown-rows');
      for (const seg of segments) {
        const key = String(seg.key || 'other');
        const label = seg.label || BREAKDOWN_SEGMENT_LABELS[key] || key;
        const tokVal = Number(seg.tokens || 0);
        const pctVal = Number(seg.pct || 0);
        const row = el('div', 'ctx-breakdown-row');
        row.title = `${label}：约 ${formatNum(tokVal)} tokens`;
        const dot = el('span', `ctx-breakdown-dot seg-${key}`);
        const labelEl = el('span', 'ctx-breakdown-label', label);
        const tokEl = el('span', 'ctx-breakdown-tokens', formatCompactNum(tokVal));
        const pctEl = el('span', 'ctx-breakdown-pct', `${pctVal >= 10 || pctVal === 0 ? Math.round(pctVal) : pctVal.toFixed(1)}%`);
        row.append(dot, labelEl, tokEl, pctEl);
        rows.appendChild(row);
      }
      body.appendChild(rows);
    }

    // Active vs Deferred tool count row
    const activeCount = Number(b.activeToolCount || 0);
    const deferredCount = Number(b.deferredToolCount || 0);
    const deferredNames = Array.isArray(b.deferredToolNames) ? b.deferredToolNames : [];
    const toolsMeta = el('div', 'ctx-breakdown-tools-meta');
    const countsText = `激活工具 ${activeCount} · 延迟工具 ${deferredCount}`;
    const countsEl = el('span', '', countsText);
    if (deferredNames.length > 0) {
      countsEl.title = `延迟加载工具：${deferredNames.join(', ')}`;
    }
    toolsMeta.appendChild(countsEl);
    if (savedTokens > 0) {
      const savedText = el('span', 'ctx-breakdown-saved-badge', `已节省 ~${formatCompactNum(savedTokens)} tok`);
      toolsMeta.appendChild(savedText);
    }
    body.appendChild(toolsMeta);

    // Interactive Squarified SVG Treemap + Non-Destructive Pruning Controls
    const treemapEl = renderContextTreemap(b, {
      isStreaming: Boolean(getState('isStreaming')),
      onPruneEntries: async (entryIds) => {
        const sid = getState('sessionId');
        if (!sid || !Array.isArray(entryIds) || !entryIds.length) return;
        try {
          const res = await pruneSessionContext(sid, { entryIds, reason: 'treemap_prune' });
          if (res?.context) {
            currentBreakdown = res.context;
            syncLiveContextFromBreakdown(sid, currentBreakdown);
            updateContextBreakdownMount();
          } else {
            await refreshContextBreakdown(sid);
          }
          showToast('已非破坏性裁剪该回合上下文（随时可一键恢复）', 'success', 2200);
        } catch (err) {
          showToast(`裁剪失败：${err?.message || '未知错误'}`, 'error');
        }
      },
      onStubTools: async (toolCallIds) => {
        const sid = getState('sessionId');
        if (!sid || !Array.isArray(toolCallIds) || !toolCallIds.length) return;
        try {
          const res = await pruneSessionContext(sid, { toolCallIds, reason: 'treemap_stub_tools' });
          if (res?.context) {
            currentBreakdown = res.context;
            syncLiveContextFromBreakdown(sid, currentBreakdown);
            updateContextBreakdownMount();
          } else {
            await refreshContextBreakdown(sid);
          }
          showToast(`已精简 ${toolCallIds.length} 项工具输出`, 'success', 2000);
        } catch (err) {
          showToast(`精简失败：${err?.message || '未知错误'}`, 'error');
        }
      },
      onRestoreAll: async () => {
        const sid = getState('sessionId');
        if (!sid) return;
        try {
          const res = await restoreSessionContext(sid, { restoreAll: true });
          if (res?.context) {
            currentBreakdown = res.context;
            syncLiveContextFromBreakdown(sid, currentBreakdown);
            updateContextBreakdownMount();
          } else {
            await refreshContextBreakdown(sid);
          }
          showToast('已恢复全部被裁剪的上下文', 'success', 2000);
        } catch (err) {
          showToast(`恢复失败：${err?.message || '未知错误'}`, 'error');
        }
      },
    });
    body.appendChild(treemapEl);

    card.appendChild(body);
    return card;
  }

  function updateContextBreakdownMount() {
    const pane = panes.context;
    if (!pane || contextMode !== 'overview') return;
    const existing = pane.querySelector('[data-ctx-breakdown-card="true"]');
    const nextCard = buildContextBreakdownCard();
    if (existing && existing.parentNode) {
      existing.replaceWith(nextCard);
      return;
    }
    const wrap = pane.querySelector('.context-wrap');
    if (wrap) {
      wrap.prepend(nextCard);
    }
  }

  function syncLiveContextFromBreakdown(sessionId, data) {
    if (!sessionId || !data || typeof data !== 'object') return;
    if (sessionId !== getState('sessionId')) return;
    const tokens = Number(data.contextTokens ?? data.lastPromptTokens ?? data.totalEstimatedTokens ?? 0);
    if (Number.isFinite(tokens) && tokens > 0) {
      setState({ liveContext: { sessionId, tokens: Math.round(tokens) } });
    }
  }

  async function refreshContextBreakdown(sessionIdOverride) {
    const sessionId = sessionIdOverride || getState('sessionId');
    if (!sessionId) {
      currentBreakdown = null;
      breakdownError = '';
      breakdownLoading = false;
      breakdownSessionId = '';
      updateContextBreakdownMount();
      return;
    }

    const seq = ++breakdownSeq;
    breakdownLoading = true;
    breakdownError = '';
    if (breakdownSessionId !== sessionId) {
      currentBreakdown = null;
      breakdownSessionId = sessionId;
    }
    updateContextBreakdownMount();

    try {
      const data = await getContextBreakdown(sessionId);
      if (seq !== breakdownSeq || sessionId !== getState('sessionId')) return;
      currentBreakdown = data && typeof data === 'object' ? data : null;
      breakdownError = '';
      syncLiveContextFromBreakdown(sessionId, currentBreakdown);
    } catch (error) {
      if (seq !== breakdownSeq || sessionId !== getState('sessionId')) return;
      breakdownError = error?.message || '获取上下文拆解失败';
    } finally {
      if (seq === breakdownSeq) {
        breakdownLoading = false;
        updateContextBreakdownMount();
      }
    }
  }

  function renderContextOverview(pane) {
    pane.textContent = '';

    const skills = Array.isArray(getState('skills')) ? getState('skills') : [];
    const contextFiles = Array.isArray(getState('contextFiles')) ? getState('contextFiles') : [];
    const tools = Array.isArray(getState('tools')) ? getState('tools') : [];
    const enabledPacks = Array.isArray(getState('enabledPacks')) ? getState('enabledPacks') : [];
    const packMap = groupToolsByPack(tools);

    const header = el('div', 'pane-header');
    const titleBox = el('div');
    titleBox.appendChild(el('div', 'pane-title', '上下文与技能'));
    titleBox.appendChild(el('div', 'pane-meta', `${contextFiles.length} 上下文 · ${skills.length} 技能 · ${tools.length} 工具`));
    header.append(titleBox, makeIconRefreshButton('刷新上下文与技能', () => refreshContext({ force: true })));
    pane.appendChild(header);

    const wrap = el('div', 'context-wrap');

    // Card 0: Context Token Breakdown
    wrap.appendChild(buildContextBreakdownCard());

    // Card 1: Enabled Tool Packs Summary
    const packCard = el('div', 'context-card');
    const packHead = el('div', 'context-card-header');
    packHead.append(el('span', '', '已启用工具包'), el('span', 'pane-meta', `${tools.length} 个工具`));
    const packBody = el('div', 'context-card-body');
    packBody.style.whiteSpace = 'normal';
    const pills = el('div', 'pack-pills');
    const packNames = packMap.size > 0 ? Array.from(packMap.keys()) : enabledPacks;
    if (!packNames.length) {
      pills.appendChild(el('span', 'pane-meta', '暂无工具包信息'));
    } else {
      for (const name of packNames) {
        const count = packMap.has(name) ? packMap.get(name).length : null;
        pills.appendChild(el('span', 'pack-pill', count !== null ? `${name} (${count})` : String(name)));
      }
    }
    packBody.appendChild(pills);
    packCard.append(packHead, packBody);
    wrap.appendChild(packCard);

    // Card 2: AGENTS.md Context Files
    const ctxCard = el('div', 'context-card');
    const ctxHead = el('div', 'context-card-header');
    ctxHead.append(el('span', '', 'AGENTS.md 上下文'), el('span', 'pane-meta', `${contextFiles.length} 个文件`));
    const ctxBody = el('div', 'context-card-body');
    ctxBody.style.whiteSpace = 'normal';
    ctxBody.style.display = 'flex';
    ctxBody.style.flexDirection = 'column';
    ctxBody.style.gap = '6px';
    if (!contextFiles.length) {
      ctxBody.appendChild(el('div', 'pane-meta', '当前工作区未发现 AGENTS.md 文件。'));
    } else {
      for (const file of contextFiles) {
        const sizeLabel = formatBytes(file.size ?? String(file.content || '').length);
        ctxBody.appendChild(makeClickableContextRow(
          file.path || 'AGENTS.md',
          sizeLabel,
          '',
          sizeLabel,
          formatSnippet(file.content || '', 110),
          () => {
            contextMode = 'contextFile';
            selectedContextFile = file;
            renderContextFileDetail(pane, file);
          }
        ));
      }
    }
    ctxCard.append(ctxHead, ctxBody);
    wrap.appendChild(ctxCard);

    // Card 3: SKILL.md Skills
    const skillCard = el('div', 'context-card');
    const skillHead = el('div', 'context-card-header');
    skillHead.append(el('span', '', 'SKILL.md 技能'), el('span', 'pane-meta', `${skills.length} 个技能`));
    const skillBody = el('div', 'context-card-body');
    skillBody.style.whiteSpace = 'normal';
    skillBody.style.display = 'flex';
    skillBody.style.flexDirection = 'column';
    skillBody.style.gap = '6px';
    if (!skills.length) {
      skillBody.appendChild(el('div', 'pane-meta', '当前工作区未发现 SKILL.md 技能。'));
    } else {
      for (const skill of skills) {
        skillBody.appendChild(makeClickableContextRow(
          skill.name || '未命名技能',
          'SKILL',
          'is-compaction',
          '',
          skill.description || formatSnippet(skill.body || '', 100) || '点击查看完整技能内容',
          () => {
            contextMode = 'skill';
            selectedSkill = skill;
            renderSkillDetail(pane, skill);
          }
        ));
      }
    }
    skillCard.append(skillHead, skillBody);
    wrap.appendChild(skillCard);

    pane.appendChild(wrap);
  }

  async function refreshContext(options = {}) {
    const pane = panes.context;
    if (!pane) return;
    const opts = options && typeof options === 'object' ? options : {};

    if (opts.selectedSkill || opts.skill) {
      const target = opts.selectedSkill || opts.skill;
      if (typeof target === 'string') {
        const found = (getState('skills') || []).find((s) => s.name === target || s.path === target);
        if (found) {
          contextMode = 'skill';
          selectedSkill = found;
          renderSkillDetail(pane, found);
          return;
        }
      } else if (target && typeof target === 'object') {
        contextMode = 'skill';
        selectedSkill = target;
        renderSkillDetail(pane, target);
        return;
      }
    }

    if (opts.selectedContext || opts.contextFile) {
      const target = opts.selectedContext || opts.contextFile;
      if (typeof target === 'string') {
        const found = (getState('contextFiles') || []).find((f) => f.path === target);
        if (found) {
          contextMode = 'contextFile';
          selectedContextFile = found;
          renderContextFileDetail(pane, found);
          return;
        }
      } else if (target && typeof target === 'object') {
        contextMode = 'contextFile';
        selectedContextFile = target;
        renderContextFileDetail(pane, target);
        return;
      }
    }

    const seq = ++contextSeq;
    const myBreakdownSeq = ++breakdownSeq;
    const sessionId = getState('sessionId');
    breakdownLoading = Boolean(sessionId);
    breakdownError = '';
    if (breakdownSessionId !== sessionId) {
      currentBreakdown = null;
      breakdownSessionId = sessionId || '';
    }
    if (!pane.querySelector('.context-wrap')) {
      renderLoadingState(pane, '正在读取上下文与技能…');
    }

    try {
      const [skillsRes, contextRes, breakdownRes] = await Promise.allSettled([
        getWorkspaceSkills(),
        getWorkspaceContext(),
        sessionId ? getContextBreakdown(sessionId) : Promise.resolve(null),
      ]);
      if (seq !== contextSeq) return;

      if (myBreakdownSeq === breakdownSeq) {
        if (!sessionId) {
          currentBreakdown = null;
          breakdownError = '';
        } else if (breakdownRes.status === 'fulfilled') {
          currentBreakdown = breakdownRes.value && typeof breakdownRes.value === 'object'
            ? breakdownRes.value
            : null;
          breakdownError = '';
          syncLiveContextFromBreakdown(sessionId, currentBreakdown);
        } else {
          breakdownError = breakdownRes.reason?.message || '获取上下文拆解失败';
        }
        breakdownLoading = false;
      }

      const patch = {};
      if (skillsRes.status === 'fulfilled' && skillsRes.value) {
        patch.skills = Array.isArray(skillsRes.value.skills)
          ? skillsRes.value.skills
          : (Array.isArray(skillsRes.value) ? skillsRes.value : []);
      }
      if (contextRes.status === 'fulfilled' && contextRes.value) {
        patch.contextFiles = Array.isArray(contextRes.value.contextFiles)
          ? contextRes.value.contextFiles
          : (Array.isArray(contextRes.value) ? contextRes.value : []);
      }
      if (Object.keys(patch).length) setState(patch);

      if (contextMode === 'skill' && selectedSkill) {
        const refreshed = (getState('skills') || []).find(
          (s) => (selectedSkill.path && s.path === selectedSkill.path)
            || (selectedSkill.name && s.name === selectedSkill.name)
        );
        if (refreshed) {
          selectedSkill = refreshed;
          renderSkillDetail(pane, selectedSkill);
        } else {
          selectedSkill = null;
          contextMode = 'overview';
          renderContextOverview(pane);
        }
      } else if (contextMode === 'contextFile' && selectedContextFile) {
        const refreshed = (getState('contextFiles') || []).find(
          (f) => selectedContextFile.path && f.path === selectedContextFile.path
        );
        if (refreshed) {
          selectedContextFile = refreshed;
          renderContextFileDetail(pane, selectedContextFile);
        } else {
          selectedContextFile = null;
          contextMode = 'overview';
          renderContextOverview(pane);
        }
      } else {
        contextMode = 'overview';
        renderContextOverview(pane);
      }
    } catch (error) {
      if (seq !== contextSeq) return;
      renderErrorState(pane, error.message || '加载上下文失败', () => refreshContext({ force: true }));
    }
  }

  function resetForWorkspaceSwitch() {
    previewSeq += 1;
    diffSeq += 1;
    contextSeq += 1;
    selectedSkill = null;
    selectedContextFile = null;
    contextMode = 'overview';
    currentDiffPath = '';
    setState({ previewFile: null, diffData: null });

    if (panes.preview) {
      renderEmptyState(
        panes.preview,
        ICONS.file(),
        '尚未选择文件',
        '已切换项目空间，从左侧文件树或搜索结果点击文件以预览内容。'
      );
    }

    if (panes.diff) {
      diffSelectEl = null;
      if (!panes.diff.hidden) {
        void renderDiff('');
      } else {
        panes.diff.textContent = '';
      }
    }

    refreshContext();
  }

  // --- Reactive Store Subscriptions ---

  subscribe('isStreaming', () => syncTreeStreamingState());
  subscribe('git', () => {
    if (diffSelectEl && panes.diff && !panes.diff.hidden) {
      populateDiffSelect(diffSelectEl, currentDiffPath);
    }
  });

  applyTabUI(activeTab);

  return {
    setTab,
    renderPreview,
    renderArtifact,
    renderDiff,
    refreshTree,
    refreshStats,
    refreshTraces,
    appendLiveTrace,
    refreshContext,
    refreshContextBreakdown,
    resetForWorkspaceSwitch,
  };
}
