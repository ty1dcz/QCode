// Interactive Multi-Artifact Canvas Studio (Split / Preview / Source).
// Vanilla ESM browser JS, zero external dependencies, strictly XSS-safe DOM.

import { renderMarkdown, renderMermaidSvg } from './markdown.js';
import { parseCsvRfc4180, parseJsonToTable, renderDataExplorer } from './data-explorer.js';

const DEBOUNCE_MS = 180;
const MAX_DIFF_LINES = 600;

const MODES = Object.freeze([
  { id: 'split', label: '分屏' },
  { id: 'preview', label: '预览' },
  { id: 'source', label: '源码' },
]);

const EXT_MAP = Object.freeze({
  html: 'html',
  htm: 'html',
  svg: 'svg',
  mermaid: 'mmd',
  markdown: 'md',
  md: 'md',
  json: 'json',
  jsonl: 'jsonl',
  csv: 'csv',
  tsv: 'tsv',
  javascript: 'js',
  js: 'js',
  typescript: 'ts',
  ts: 'ts',
  css: 'css',
  python: 'py',
  py: 'py',
  sql: 'sql',
  yaml: 'yml',
  yml: 'yml',
  xml: 'xml',
  sh: 'sh',
  bash: 'sh',
});

const MIME_MAP = Object.freeze({
  html: 'text/html;charset=utf-8',
  htm: 'text/html;charset=utf-8',
  svg: 'image/svg+xml;charset=utf-8',
  markdown: 'text/markdown;charset=utf-8',
  md: 'text/markdown;charset=utf-8',
  json: 'application/json;charset=utf-8',
  jsonl: 'application/x-ndjson;charset=utf-8',
  csv: 'text/csv;charset=utf-8',
  tsv: 'text/tab-separated-values;charset=utf-8',
});

function el(tag, className, text, styles) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (styles && typeof styles === 'object') Object.assign(node.style, styles);
  return node;
}

function normalizeType(rawType) {
  return String(rawType || 'text').trim().toLowerCase() || 'text';
}

function normalizeCode(artifact) {
  if (!artifact || typeof artifact !== 'object') return '';
  if (typeof artifact.code === 'string') return artifact.code;
  if (typeof artifact.content === 'string') return artifact.content;
  const raw = artifact.code ?? artifact.content;
  return raw === undefined || raw === null ? '' : String(raw);
}

function buildArtifactKey(artifact, type, title) {
  if (artifact?.id !== undefined && artifact?.id !== null && String(artifact.id).trim() !== '') {
    return String(artifact.id);
  }
  return `${type}:${title}`;
}

function buildSvgSrcdoc(rawContent) {
  const body = String(rawContent ?? '');
  if (/<!doctype\s+html|<html[\s>]/i.test(body)) {
    return body;
  }
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<style>html,body{margin:0;padding:16px;min-height:100%;box-sizing:border-box;' +
    'display:flex;align-items:center;justify-content:center;background:#ffffff;}' +
    'svg{max-width:100%;height:auto;display:block;}</style></head><body>' +
    body +
    '</body></html>'
  );
}

function buildDownloadFilename(title, type) {
  const ext = EXT_MAP[type] || 'txt';
  const base = String(title || 'artifact')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .trim()
    .replace(/^\.+|\.+$/g, '') || 'artifact';
  return base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`;
}

function downloadTextFile(filename, type, text) {
  const mime = MIME_MAP[type] || 'text/plain;charset=utf-8';
  const blob = new Blob([String(text ?? '')], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Compute a concise unified line diff between original and edited code.
 * Falls back to a prefix/suffix summary for very large inputs to keep UI responsive.
 * @param {string} beforeText
 * @param {string} afterText
 * @param {string} title
 * @returns {string}
 */
function computeUnifiedDiff(beforeText, afterText, title) {
  const aStr = String(beforeText ?? '').replace(/\r\n?/g, '\n');
  const bStr = String(afterText ?? '').replace(/\r\n?/g, '\n');
  if (aStr === bStr) return '';

  const label = String(title || 'artifact').replace(/[\r\n]/g, ' ');
  const a = aStr === '' ? [] : aStr.split('\n');
  const b = bStr === '' ? [] : bStr.split('\n');

  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) {
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < a.length - prefix &&
      suffix < b.length - prefix &&
      a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const delLines = a.slice(prefix, a.length - suffix).map((line) => `-${line}`);
    const addLines = b.slice(prefix, b.length - suffix).map((line) => `+${line}`);
    return [
      `--- a/${label}`,
      `+++ b/${label}`,
      `@@ -${prefix + 1},${a.length - prefix - suffix} +${prefix + 1},${b.length - prefix - suffix} @@`,
      ...delLines,
      ...addLines,
    ].join('\n');
  }

  // Standard DP LCS for clean line-level unified diff.
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ kind: ' ', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: '-', text: a[i] });
      i += 1;
    } else {
      ops.push({ kind: '+', text: b[j] });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ kind: '-', text: a[i] });
    i += 1;
  }
  while (j < n) {
    ops.push({ kind: '+', text: b[j] });
    j += 1;
  }

  const lines = [`--- a/${label}`, `+++ b/${label}`, `@@ -1,${m} +1,${n} @@`];
  for (const op of ops) {
    lines.push(`${op.kind}${op.text}`);
  }
  return lines.join('\n');
}

function createLineNumberedPre(code) {
  const pre = el('pre', 'canvas-code-pre', null, {
    margin: '0',
    padding: '12px 0',
    overflow: 'auto',
    flex: '1 1 0',
    minHeight: '0',
    background: 'var(--bg-code, #1a1918)',
    color: 'var(--code-ink, #ecebe8)',
    fontFamily: 'var(--font-mono, monospace)',
    fontSize: '12.5px',
    lineHeight: '1.55',
    tabSize: '2',
  });

  const normalized = String(code ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized === '' ? [''] : normalized.split('\n');
  const frag = document.createDocumentFragment();

  for (let i = 0; i < lines.length; i += 1) {
    const row = el('span', 'canvas-code-line', null, {
      display: 'flex',
      padding: '0 14px 0 0',
      minHeight: '1.55em',
    });
    const num = el('span', 'canvas-line-no', String(i + 1), {
      display: 'inline-block',
      width: '44px',
      flexShrink: '0',
      paddingRight: '12px',
      textAlign: 'right',
      color: 'var(--code-gutter, #6c6761)',
      userSelect: 'none',
    });
    const textSpan = el('span', 'canvas-line-text', lines[i], {
      whiteSpace: 'pre',
    });
    row.append(num, textSpan);
    frag.appendChild(row);
    if (i < lines.length - 1) {
      frag.appendChild(document.createTextNode('\n'));
    }
  }

  pre.appendChild(frag);
  return pre;
}

function createNoticeBanner(message, isError = false) {
  return el(
    'div',
    `canvas-preview-notice${isError ? ' is-error' : ''}`,
    message,
    {
      padding: '10px 12px',
      margin: '10px',
      borderRadius: 'var(--radius-sm, 6px)',
      border: `1px solid ${isError ? 'var(--danger-border, rgba(240, 122, 114, 0.34))' : 'var(--border, #2c2a27)'}`,
      background: isError ? 'var(--danger-soft, rgba(240, 122, 114, 0.12))' : 'var(--bg-elevated, #1c1b19)',
      color: isError ? 'var(--danger, #f07a72)' : 'var(--text-secondary, #c4bfb7)',
      fontSize: '12.5px',
      lineHeight: '1.5',
    }
  );
}

/**
 * Safely mount an SVG markup string via DOMParser + importNode (never innerHTML).
 * @param {string} svgMarkup
 * @returns {SVGElement | null}
 */
function parseSafeSvgElement(svgMarkup) {
  if (!svgMarkup || typeof svgMarkup !== 'string') return null;
  const doc = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
  if (doc.querySelector('parsererror')) return null;
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== 'svg') return null;
  return document.importNode(root, true);
}

/**
 * Mount rendered Data Explorer into `hostEl`.
 */
function mountDataExplorer(hostEl, tableData, title) {
  const node = renderDataExplorer({
    title,
    headers: tableData?.headers || [],
    rows: tableData?.rows || [],
    truncated: Boolean(tableData?.truncated),
  });
  if (node && typeof Node !== 'undefined' && node instanceof Node) {
    hostEl.appendChild(node);
  }
}

/**
 * Create a standalone, multi-artifact Canvas Studio controller.
 *
 * @param {{
 *   onSendToChat?: (payload: {
 *     id: string | null,
 *     key: string,
 *     type: string,
 *     title: string,
 *     version: string,
 *     originalCode: string,
 *     code: string,
 *     editedCode: string,
 *     isDirty: boolean,
 *     diff: string,
 *     text: string,
 *     prompt: string,
 *   }) => void,
 *   onClose?: () => void,
 * }} [options]
 */
export function createCanvasStudio({ onSendToChat, onClose } = {}) {
  /** @type {Map<string, {
   *   key: string,
   *   id: string | null,
   *   type: string,
   *   title: string,
   *   versions: Array<{ label: string, code: string, ts: number }>,
   *   activeVersionIndex: number,
   *   editedCode: string,
   *   isDirty: boolean,
   *   hasNewVersion: boolean,
   *   newVersionIndex: number,
   *   streamingCleanIndex: number,
   *   streamingPendingIndex: number,
   * }>} */
  const artifacts = new Map();
  let activeKey = null;
  let currentMode = 'split';
  let previewDebounceTimer = null;

  // --- Root Studio Shell ---
  const root = el('section', 'canvas-studio', null, {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: '0',
    minWidth: '0',
    background: 'var(--bg-canvas, #151413)',
    color: 'var(--text, #ecebe8)',
    borderLeft: '1px solid var(--border, #2c2a27)',
  });
  root.dataset.mode = currentMode;

  // --- Top Bar ---
  const topbar = el('header', 'canvas-topbar', null, {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    flexWrap: 'wrap',
    padding: '8px 12px',
    borderBottom: '1px solid var(--border, #2c2a27)',
    background: 'var(--bg-topbar, #151413)',
    flexShrink: '0',
  });

  const leftGroup = el('div', 'canvas-topbar-left', null, {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    minWidth: '0',
    flex: '1 1 auto',
    flexWrap: 'wrap',
  });

  const typeBadge = el('span', 'canvas-type-badge', 'TEXT', {
    padding: '2px 6px',
    borderRadius: '4px',
    border: '1px solid var(--border, #2c2a27)',
    background: 'var(--bg-elevated, #1c1b19)',
    color: 'var(--text-secondary, #c4bfb7)',
    fontFamily: 'var(--font-mono, monospace)',
    fontSize: '10.5px',
    fontWeight: '600',
    textTransform: 'uppercase',
    flexShrink: '0',
  });

  const titleLabel = el('span', 'canvas-title', 'Canvas Studio', {
    fontSize: '13px',
    fontWeight: '600',
    color: 'var(--text, #ecebe8)',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    maxWidth: '220px',
  });

  const artifactSelect = el('select', 'canvas-artifact-select', null, {
    height: '26px',
    maxWidth: '220px',
    padding: '0 8px',
    borderRadius: 'var(--radius-sm, 6px)',
    border: '1px solid var(--border, #2c2a27)',
    background: 'var(--bg-elevated, #1c1b19)',
    color: 'var(--text, #ecebe8)',
    fontSize: '12px',
  });
  artifactSelect.setAttribute('aria-label', '切换 Artifact');
  artifactSelect.hidden = true;

  const versionSelect = el('select', 'canvas-version-select', null, {
    height: '26px',
    padding: '0 6px',
    borderRadius: 'var(--radius-sm, 6px)',
    border: '1px solid var(--border, #2c2a27)',
    background: 'var(--bg-elevated, #1c1b19)',
    color: 'var(--text-secondary, #c4bfb7)',
    fontFamily: 'var(--font-mono, monospace)',
    fontSize: '11.5px',
  });
  versionSelect.setAttribute('aria-label', '选择版本');

  const newVersionPill = el('button', 'canvas-new-version-pill', '有新版本', {
    height: '22px',
    padding: '0 8px',
    borderRadius: '999px',
    border: '1px solid var(--warning-border, rgba(245, 158, 66, 0.34))',
    background: 'var(--warning-soft, rgba(245, 158, 66, 0.12))',
    color: 'var(--warning, #f59e42)',
    fontSize: '11px',
    fontWeight: '600',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  });
  newVersionPill.type = 'button';
  newVersionPill.title = '流式输出已生成新版本，点击切换到最新版本（将替换当前未保存编辑）';
  newVersionPill.hidden = true;

  leftGroup.append(typeBadge, titleLabel, artifactSelect, versionSelect, newVersionPill);

  const rightGroup = el('div', 'canvas-topbar-right', null, {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
  });

  const modeGroup = el('div', 'canvas-mode-segmented', null, {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '2px',
    borderRadius: 'var(--radius-sm, 6px)',
    border: '1px solid var(--border, #2c2a27)',
    background: 'var(--bg-elevated, #1c1b19)',
    gap: '2px',
  });
  modeGroup.setAttribute('role', 'group');
  modeGroup.setAttribute('aria-label', '视图模式');

  const modeButtons = new Map();
  for (const modeDef of MODES) {
    const btn = el('button', 'canvas-mode-btn', modeDef.label, {
      height: '22px',
      padding: '0 9px',
      borderRadius: '4px',
      border: '0',
      fontSize: '12px',
      fontWeight: '500',
      cursor: 'pointer',
    });
    btn.type = 'button';
    btn.dataset.mode = modeDef.id;
    btn.addEventListener('click', () => setMode(modeDef.id));
    modeButtons.set(modeDef.id, btn);
    modeGroup.appendChild(btn);
  }

  function makeActionBtn(label, extraClass, primary = false) {
    const btn = el('button', `canvas-btn ${extraClass}`, label, {
      height: '26px',
      padding: '0 10px',
      borderRadius: 'var(--radius-sm, 6px)',
      border: `1px solid ${primary ? 'var(--accent-border, rgba(91, 156, 240, 0.34))' : 'var(--border, #2c2a27)'}`,
      background: primary ? 'var(--accent-soft, rgba(91, 156, 240, 0.13))' : 'transparent',
      color: primary ? 'var(--accent-text, #8bbcf7)' : 'var(--text-secondary, #c4bfb7)',
      fontSize: '12px',
      fontWeight: '500',
      cursor: 'pointer',
      whiteSpace: 'nowrap',
    });
    btn.type = 'button';
    return btn;
  }

  const revertBtn = makeActionBtn('还原', 'canvas-revert-btn');
  const downloadBtn = makeActionBtn('下载', 'canvas-download-btn');
  const sendBtn = makeActionBtn('发送改动给 Q', 'canvas-send-btn', true);

  rightGroup.append(modeGroup, revertBtn, downloadBtn, sendBtn);

  if (typeof onClose === 'function') {
    const closeBtn = makeActionBtn('×', 'canvas-close-btn');
    closeBtn.setAttribute('aria-label', '关闭画布');
    closeBtn.title = '关闭画布';
    closeBtn.addEventListener('click', () => onClose());
    rightGroup.appendChild(closeBtn);
  }

  topbar.append(leftGroup, rightGroup);

  // --- Studio Body ---
  const body = el('div', 'canvas-body', null, {
    display: 'flex',
    flex: '1 1 0',
    minHeight: '0',
    minWidth: '0',
    overflow: 'hidden',
  });

  const editorPane = el('div', 'canvas-editor-pane', null, {
    flex: '1 1 50%',
    minWidth: '0',
    minHeight: '0',
    display: 'flex',
    flexDirection: 'column',
    borderRight: '1px solid var(--border, #2c2a27)',
    background: 'var(--bg-code, #1a1918)',
  });

  const textarea = el('textarea', 'canvas-code-editor', null, {
    flex: '1 1 0',
    width: '100%',
    height: '100%',
    minHeight: '0',
    boxSizing: 'border-box',
    padding: '12px 14px',
    border: '0',
    outline: 'none',
    resize: 'none',
    background: 'transparent',
    color: 'var(--code-ink, #ecebe8)',
    fontFamily: 'var(--font-mono, monospace)',
    fontSize: '12.5px',
    lineHeight: '1.55',
    tabSize: '2',
  });
  textarea.spellcheck = false;
  textarea.setAttribute('aria-label', 'Artifact 源码编辑器');
  editorPane.appendChild(textarea);

  const previewPane = el('div', 'canvas-preview-pane', null, {
    flex: '1 1 50%',
    minWidth: '0',
    minHeight: '0',
    display: 'flex',
    flexDirection: 'column',
    overflow: 'auto',
    background: 'var(--bg-canvas, #151413)',
  });

  body.append(editorPane, previewPane);
  root.append(topbar, body);

  // --- Internal Helpers ---

  function getActiveRecord() {
    if (!activeKey) return null;
    return artifacts.get(activeKey) || null;
  }

  function clearPreviewTimer() {
    if (previewDebounceTimer !== null) {
      clearTimeout(previewDebounceTimer);
      previewDebounceTimer = null;
    }
  }

  function updateModeUI() {
    root.dataset.mode = currentMode;
    for (const [id, btn] of modeButtons.entries()) {
      const active = id === currentMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.style.background = active ? 'var(--bg-active, #22201e)' : 'transparent';
      btn.style.color = active ? 'var(--text, #ecebe8)' : 'var(--text-muted, #9b958d)';
    }

    const showEditor = currentMode === 'split' || currentMode === 'source';
    const showPreview = currentMode === 'split' || currentMode === 'preview';
    editorPane.hidden = !showEditor;
    editorPane.style.display = showEditor ? 'flex' : 'none';
    editorPane.style.borderRight = currentMode === 'split'
      ? '1px solid var(--border, #2c2a27)'
      : '0';
    previewPane.hidden = !showPreview;
    previewPane.style.display = showPreview ? 'flex' : 'none';
  }

  function setMode(nextMode) {
    if (!MODES.some((m) => m.id === nextMode)) return;
    currentMode = nextMode;
    updateModeUI();
  }

  function syncToolbarState() {
    const rec = getActiveRecord();
    const hasRec = Boolean(rec);

    typeBadge.textContent = hasRec ? rec.type.toUpperCase() : 'EMPTY';
    titleLabel.textContent = hasRec ? rec.title : 'Canvas Studio';
    titleLabel.title = hasRec ? rec.title : '';

    // Artifact switcher (<select>) only visible when >= 2 artifacts in session
    const multiArtifacts = artifacts.size >= 2;
    artifactSelect.hidden = !multiArtifacts;
    titleLabel.hidden = multiArtifacts;
    if (multiArtifacts) {
      artifactSelect.textContent = '';
      for (const item of artifacts.values()) {
        const opt = document.createElement('option');
        opt.value = item.key;
        opt.textContent = `${item.title} (${item.type})${item.isDirty ? ' *' : ''}`;
        if (item.key === activeKey) opt.selected = true;
        artifactSelect.appendChild(opt);
      }
    }

    // Version selector
    versionSelect.textContent = '';
    versionSelect.disabled = !hasRec;
    if (hasRec) {
      rec.versions.forEach((ver, idx) => {
        const opt = document.createElement('option');
        opt.value = String(idx);
        opt.textContent = ver.label;
        if (idx === rec.activeVersionIndex) opt.selected = true;
        versionSelect.appendChild(opt);
      });
    }

    newVersionPill.hidden = !(hasRec && rec.hasNewVersion);
    revertBtn.disabled = !(hasRec && rec.isDirty);
    downloadBtn.disabled = !hasRec;
    sendBtn.disabled = !hasRec;
    textarea.disabled = !hasRec;
  }

  function renderPreview(record) {
    previewPane.textContent = '';
    if (!record) {
      previewPane.appendChild(createNoticeBanner('暂无打开的 Artifact。'));
      return;
    }

    const type = record.type;
    const code = record.editedCode;

    if (type === 'html' || type === 'htm' || type === 'svg') {
      const iframe = document.createElement('iframe');
      iframe.className = 'canvas-preview-frame';
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('referrerpolicy', 'no-referrer');
      iframe.setAttribute('title', record.title);
      Object.assign(iframe.style, {
        width: '100%',
        height: '100%',
        minHeight: '320px',
        flex: '1 1 0',
        border: '0',
        background: '#ffffff',
      });
      iframe.srcdoc = type === 'svg' ? buildSvgSrcdoc(code) : code;
      previewPane.appendChild(iframe);
      return;
    }

    if (type === 'mermaid') {
      if (!code.trim()) {
        previewPane.appendChild(createNoticeBanner('请输入 Mermaid 图表源码（支持 flowchart / graph / sequenceDiagram）。'));
        return;
      }
      let svgMarkup = null;
      let renderErr = null;
      try {
        svgMarkup = renderMermaidSvg(code);
      } catch (err) {
        renderErr = err;
      }
      const svgNode = svgMarkup ? parseSafeSvgElement(svgMarkup) : null;
      if (svgNode) {
        const stage = el('div', 'canvas-mermaid-stage', null, {
          padding: '16px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flex: '1 1 0',
          overflow: 'auto',
          color: 'var(--text, #ecebe8)',
        });
        stage.appendChild(svgNode);
        previewPane.appendChild(stage);
      } else {
        const msg = renderErr?.message
          ? `Mermaid 语法解析失败：${renderErr.message}`
          : '无法解析 Mermaid 语法：当前内置渲染器支持 flowchart / graph (TD/TB/LR/RL/BT) 与 sequenceDiagram。';
        previewPane.appendChild(createNoticeBanner(msg, true));
        previewPane.appendChild(createLineNumberedPre(code));
      }
      return;
    }

    if (type === 'markdown' || type === 'md') {
      const mdHost = el('div', 'assistant-content canvas-md-preview', null, {
        padding: '16px 18px',
        flex: '1 1 0',
        overflow: 'auto',
        lineHeight: '1.6',
      });
      const html = renderMarkdown(code);
      const parsed = new DOMParser().parseFromString(html, 'text/html');
      for (const node of Array.from(parsed.body.childNodes)) {
        mdHost.appendChild(document.importNode(node, true));
      }
      previewPane.appendChild(mdHost);
      return;
    }

    if (type === 'json' || type === 'jsonl') {
      let tableData = null;
      let parseErr = null;
      try {
        tableData = parseJsonToTable(code);
        if (tableData && (tableData.ok === false || tableData.error || tableData.isError)) {
          parseErr = new Error(String(tableData.error || 'JSON 解析失败'));
        }
      } catch (err) {
        parseErr = err;
      }

      if (parseErr || !tableData) {
        const errMsg = parseErr?.message || '无效的 JSON 数据';
        previewPane.appendChild(createNoticeBanner(`JSON 解析错误：${errMsg}`, true));
        previewPane.appendChild(createLineNumberedPre(code));
        return;
      }

      const explorerHost = el('div', 'canvas-data-explorer-host', null, {
        flex: '1 1 0',
        minHeight: '0',
        overflow: 'auto',
      });
      try {
        mountDataExplorer(explorerHost, tableData, record.title);
        previewPane.appendChild(explorerHost);
      } catch (err) {
        previewPane.appendChild(createNoticeBanner(`数据视图渲染失败：${err?.message || '未知错误'}`, true));
        previewPane.appendChild(createLineNumberedPre(code));
      }
      return;
    }

    if (type === 'csv' || type === 'tsv') {
      let tableData = null;
      let parseErr = null;
      try {
        tableData = parseCsvRfc4180(code, type === 'tsv' ? { delimiter: '\t' } : undefined);
        if (tableData && (tableData.ok === false || tableData.error || tableData.isError)) {
          parseErr = new Error(String(tableData.error || '表格解析失败'));
        }
      } catch (err) {
        parseErr = err;
      }

      if (parseErr || !tableData) {
        previewPane.appendChild(createNoticeBanner(`${type.toUpperCase()} 解析错误：${parseErr?.message || '格式无效'}`, true));
        previewPane.appendChild(createLineNumberedPre(code));
        return;
      }

      const explorerHost = el('div', 'canvas-data-explorer-host', null, {
        flex: '1 1 0',
        minHeight: '0',
        overflow: 'auto',
      });
      try {
        mountDataExplorer(explorerHost, tableData, record.title);
        previewPane.appendChild(explorerHost);
      } catch (err) {
        previewPane.appendChild(createNoticeBanner(`表格视图渲染失败：${err?.message || '未知错误'}`, true));
        previewPane.appendChild(createLineNumberedPre(code));
      }
      return;
    }

    // Fallback: line-numbered safe <pre> via textContent
    previewPane.appendChild(createLineNumberedPre(code));
  }

  function schedulePreviewRender() {
    clearPreviewTimer();
    previewDebounceTimer = setTimeout(() => {
      previewDebounceTimer = null;
      renderPreview(getActiveRecord());
    }, DEBOUNCE_MS);
  }

  function renderActiveArtifact() {
    clearPreviewTimer();
    const rec = getActiveRecord();
    textarea.value = rec ? rec.editedCode : '';
    syncToolbarState();
    updateModeUI();
    renderPreview(rec);
  }

  function handleEditorInput() {
    const rec = getActiveRecord();
    if (!rec) return;
    const baseVer = rec.versions[rec.activeVersionIndex];
    const nextCode = textarea.value;
    rec.editedCode = nextCode;
    const nextDirty = baseVer ? nextCode !== baseVer.code : true;
    const dirtyChanged = nextDirty !== rec.isDirty;
    rec.isDirty = nextDirty;
    if (dirtyChanged) {
      syncToolbarState();
    }
    schedulePreviewRender();
  }

  // --- Wire UI Events ---

  textarea.addEventListener('input', handleEditorInput);

  textarea.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();

    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? 0;
    const val = textarea.value;

    if (event.shiftKey) {
      const lineStart = val.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
      const lineEndIdx = val.indexOf('\n', end);
      const blockEnd = lineEndIdx === -1 ? val.length : lineEndIdx;
      const block = val.slice(lineStart, blockEnd);
      const lines = block.split('\n');
      let removedBeforeStart = 0;
      let totalRemoved = 0;
      const updated = lines.map((line, idx) => {
        const match = line.match(/^ {1,2}|\t/);
        if (!match) return line;
        const rm = match[0].length;
        if (idx === 0) removedBeforeStart = Math.min(rm, Math.max(0, start - lineStart));
        totalRemoved += rm;
        return line.slice(rm);
      });
      textarea.value = val.slice(0, lineStart) + updated.join('\n') + val.slice(blockEnd);
      const nextStart = Math.max(lineStart, start - removedBeforeStart);
      const nextEnd = Math.max(nextStart, end - totalRemoved);
      textarea.setSelectionRange(nextStart, nextEnd);
    } else if (start === end) {
      textarea.value = `${val.slice(0, start)}  ${val.slice(end)}`;
      textarea.setSelectionRange(start + 2, start + 2);
    } else {
      const lineStart = val.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
      const lineEndIdx = val.indexOf('\n', end);
      const blockEnd = lineEndIdx === -1 ? val.length : lineEndIdx;
      const block = val.slice(lineStart, blockEnd);
      const lines = block.split('\n');
      const updated = lines.map((line) => `  ${line}`);
      textarea.value = val.slice(0, lineStart) + updated.join('\n') + val.slice(blockEnd);
      textarea.setSelectionRange(start + 2, end + lines.length * 2);
    }

    handleEditorInput();
  });

  artifactSelect.addEventListener('change', () => {
    const nextKey = artifactSelect.value;
    if (!artifacts.has(nextKey)) return;
    activeKey = nextKey;
    renderActiveArtifact();
  });

  versionSelect.addEventListener('change', () => {
    const rec = getActiveRecord();
    if (!rec) return;
    const idx = Number(versionSelect.value);
    if (!Number.isInteger(idx) || idx < 0 || idx >= rec.versions.length) return;
    rec.activeVersionIndex = idx;
    rec.editedCode = rec.versions[idx].code;
    rec.isDirty = false;
    if (idx === rec.versions.length - 1) {
      rec.hasNewVersion = false;
      rec.newVersionIndex = -1;
    }
    renderActiveArtifact();
  });

  newVersionPill.addEventListener('click', () => {
    const rec = getActiveRecord();
    if (!rec || !rec.versions.length) return;
    const latestIdx = rec.versions.length - 1;
    rec.activeVersionIndex = latestIdx;
    rec.editedCode = rec.versions[latestIdx].code;
    rec.isDirty = false;
    rec.hasNewVersion = false;
    rec.newVersionIndex = -1;
    renderActiveArtifact();
  });

  revertBtn.addEventListener('click', () => {
    const rec = getActiveRecord();
    if (!rec) return;
    const baseVer = rec.versions[rec.activeVersionIndex];
    if (!baseVer) return;
    rec.editedCode = baseVer.code;
    rec.isDirty = false;
    renderActiveArtifact();
  });

  downloadBtn.addEventListener('click', () => {
    const rec = getActiveRecord();
    if (!rec) return;
    const filename = buildDownloadFilename(rec.title, rec.type);
    downloadTextFile(filename, rec.type, rec.editedCode);
  });

  sendBtn.addEventListener('click', () => {
    const rec = getActiveRecord();
    if (!rec || typeof onSendToChat !== 'function') return;
    const baseVer = rec.versions[rec.activeVersionIndex] || { label: 'v1', code: '' };
    const diff = computeUnifiedDiff(baseVer.code, rec.editedCode, rec.title);
    const fenceLang = rec.type || 'text';
    const text = diff
      ? `我修改了产物「${rec.title}」（${baseVer.label}，${rec.type}），请基于以下改动继续：\n\n\`\`\`diff\n${diff}\n\`\`\`\n\n完整修改后源码：\n\`\`\`${fenceLang}\n${rec.editedCode}\n\`\`\``
      : `关于产物「${rec.title}」（${baseVer.label}，${rec.type}）：\n\n\`\`\`${fenceLang}\n${rec.editedCode}\n\`\`\``;

    onSendToChat({
      id: rec.id,
      key: rec.key,
      type: rec.type,
      title: rec.title,
      version: baseVer.label,
      originalCode: baseVer.code,
      code: rec.editedCode,
      editedCode: rec.editedCode,
      isDirty: rec.isDirty,
      diff,
      text,
      prompt: text,
    });
  });

  // --- Public Controller API ---

  function getActiveArtifact() {
    const rec = getActiveRecord();
    if (!rec) return null;
    const baseVer = rec.versions[rec.activeVersionIndex] || rec.versions[0];
    return {
      id: rec.id,
      key: rec.key,
      type: rec.type,
      title: rec.title,
      code: rec.editedCode,
      originalCode: baseVer ? baseVer.code : '',
      isDirty: rec.isDirty,
      hasNewVersion: rec.hasNewVersion,
      activeVersion: baseVer ? baseVer.label : 'v1',
      activeVersionIndex: rec.activeVersionIndex,
      versions: rec.versions.map((v) => ({ label: v.label, code: v.code, ts: v.ts })),
    };
  }

  function openArtifact(artifact) {
    if (!artifact || typeof artifact !== 'object') {
      return getActiveArtifact();
    }

    const type = normalizeType(artifact.type || artifact.language || artifact.lang);
    const title = String(artifact.title || artifact.name || artifact.filename || '未命名产物').trim() || '未命名产物';
    const code = normalizeCode(artifact);
    const key = buildArtifactKey(artifact, type, title);
    const isStreaming = Boolean(artifact.streaming || artifact.isStreaming);
    const now = Date.now();

    let rec = artifacts.get(key);
    if (!rec) {
      rec = {
        key,
        id: artifact.id !== undefined && artifact.id !== null ? String(artifact.id) : null,
        type,
        title,
        versions: [{ label: 'v1', code, ts: now }],
        activeVersionIndex: 0,
        editedCode: code,
        isDirty: false,
        hasNewVersion: false,
        newVersionIndex: -1,
        streamingCleanIndex: isStreaming ? 0 : -1,
        streamingPendingIndex: -1,
      };
      artifacts.set(key, rec);
      activeKey = key;
      renderActiveArtifact();
      return getActiveArtifact();
    }

    rec.type = type;
    rec.title = title;
    const latestIdx = rec.versions.length - 1;
    const latestVer = rec.versions[latestIdx];
    const codeChanged = !latestVer || latestVer.code !== code;
    const wasActive = activeKey === key;

    if (codeChanged) {
      if (rec.isDirty) {
        // Dirty-edit protection: preserve user's unsaved edits, append a new version, and raise non-destructive pill.
        if (isStreaming && rec.streamingPendingIndex === latestIdx) {
          latestVer.code = code;
          latestVer.ts = now;
        } else {
          rec.versions.push({ label: `v${rec.versions.length + 1}`, code, ts: now });
          rec.streamingPendingIndex = isStreaming ? rec.versions.length - 1 : -1;
        }
        rec.hasNewVersion = true;
        rec.newVersionIndex = rec.versions.length - 1;
      } else {
        // Clean state: accept stream or completed update as current version.
        if (rec.streamingCleanIndex === latestIdx && latestVer) {
          latestVer.code = code;
          latestVer.ts = now;
          if (!isStreaming) rec.streamingCleanIndex = -1;
        } else {
          rec.versions.push({ label: `v${rec.versions.length + 1}`, code, ts: now });
          rec.streamingCleanIndex = isStreaming ? rec.versions.length - 1 : -1;
        }
        rec.activeVersionIndex = rec.versions.length - 1;
        rec.editedCode = code;
        rec.hasNewVersion = false;
        rec.newVersionIndex = -1;
        rec.streamingPendingIndex = -1;
      }
    } else if (!isStreaming) {
      rec.streamingCleanIndex = -1;
      rec.streamingPendingIndex = -1;
    }

    activeKey = key;

    if (rec.isDirty && wasActive) {
      // Do not clobber textarea content or cursor when user is actively editing.
      syncToolbarState();
    } else {
      renderActiveArtifact();
    }

    return getActiveArtifact();
  }

  function getContainer() {
    return root;
  }

  updateModeUI();
  syncToolbarState();

  return {
    openArtifact,
    getContainer,
    getActiveArtifact,
  };
}
