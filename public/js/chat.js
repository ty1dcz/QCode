// 聊天视图模块：负责欢迎页、历史消息回放、Pi SSE 流式渲染（rAF 平滑 + 多轮拆分）、
// 分组可折叠工具时间线、消息悬停操作栏（复制/分叉/切换分支）以及每条回复的遥测指标底栏。

import { renderMarkdown, splitStableMarkdownBlocks, attachCopyHandler } from './markdown.js';
import { buildErrorRecoveryCard } from './error-recipes.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const QUICK_PROMPTS = [
  {
    title: '查看项目结构',
    desc: '列出目录层级并总结核心模块职责',
    icon: 'folder',
    prompt: '请列出当前工作区的文件结构，并简要说明各目录和主要模块的职责。'
  },
  {
    title: '检查 Git 状态',
    desc: '查看当前分支、未提交改动与近期记录',
    icon: 'git',
    prompt: '请检查当前仓库的 git status 和最近的变更内容。'
  },
  {
    title: '解释 agent-loop',
    desc: '梳理流式事件、工具循环与上下文转换逻辑',
    icon: 'cpu',
    prompt: '请阅读 src/core/agent-loop.js，用简洁结构解释它的核心事件协议、工具调用循环与中断/插话机制。'
  },
  {
    title: '运行测试检查',
    desc: '执行项目测试并总结通过情况或潜在问题',
    icon: 'terminal',
    prompt: '请运行项目当前的自动化测试（npm test），并总结测试结果。'
  }
];

function createSvgIcon(paths, size = 14, viewBox = '0 0 24 24', strokeWidth = 1.8) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

function createBrandMarkSvg(size = 18) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.1');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const ring = document.createElementNS(SVG_NS, 'circle');
  ring.setAttribute('cx', '11.5');
  ring.setAttribute('cy', '11.5');
  ring.setAttribute('r', '7.25');

  const tail = document.createElementNS(SVG_NS, 'path');
  tail.setAttribute('d', 'M14.8 14.8L20 20');

  svg.append(ring, tail);
  return svg;
}

function createQuickPromptIcon(name) {
  switch (name) {
    case 'folder':
      return createSvgIcon(['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'], 15);
    case 'git':
      return createSvgIcon([
        'M6 3v12',
        'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
        'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
        'M18 9a9 9 0 0 1-9 9'
      ], 15);
    case 'cpu':
      return createSvgIcon([
        'M9 3v3', 'M15 3v3', 'M9 18v3', 'M15 18v3',
        'M3 9h3', 'M3 15h3', 'M18 9h3', 'M18 15h3',
        'M7 6h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z'
      ], 15);
    case 'terminal':
    default:
      return createSvgIcon(['M4 17l6-6-6-6', 'M12 19h8'], 15);
  }
}

function formatPreviewValue(value, maxLength = 1600) {
  if (value === undefined || value === null) return '';
  let text = '';
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value, null, 2);
    } catch {
      text = String(value);
    }
  }
  if (text.length > maxLength) {
    return `${text.slice(0, maxLength)}\n… (已截断，共 ${text.length} 字符)`;
  }
  return text;
}

function formatTooltip(value, maxLength = 140) {
  const raw = typeof value === 'string' ? value : (() => {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value ?? '');
    }
  })();
  const compact = raw.replace(/\s+/g, ' ').trim();
  return compact.length > maxLength ? `${compact.slice(0, maxLength)}…` : compact;
}

function formatMetricDuration(ms) {
  if (ms === null || ms === undefined || ms === '') return null;
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return null;
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(value >= 10000 ? 1 : 2)}s`;
}

function formatMetricNumber(n) {
  const value = Number(n);
  if (!Number.isFinite(value)) return '0';
  return Math.round(value).toLocaleString('en-US');
}

function sanitizeDownloadFilename(name, ext) {
  const cleaned = String(name || 'artifact')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64) || 'artifact';
  return cleaned.toLowerCase().endsWith(ext) ? cleaned : `${cleaned}${ext}`;
}

function triggerArtifactDownload({ title, language, content }) {
  const lang = String(language || '').toLowerCase();
  const ext = lang === 'svg' ? '.svg' : (lang === 'html' || lang === 'htm' ? '.html' : '.md');
  const mime = lang === 'svg'
    ? 'image/svg+xml;charset=utf-8'
    : (lang === 'html' || lang === 'htm' ? 'text/html;charset=utf-8' : 'text/markdown;charset=utf-8');
  const blob = new Blob([String(content ?? '')], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = sanitizeDownloadFilename(title, ext);
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function extractArtifactsFromMarkdown(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const artifacts = [];
  const usedTitles = new Map();

  let i = 0;
  while (i < lines.length) {
    const open = lines[i].match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!open) {
      i += 1;
      continue;
    }
    const markerChar = open[1][0];
    const markerLen = open[1].length;
    const rawLang = String(open[2] || '').trim().split(/\s+/)[0].toLowerCase();
    const codeLines = [];
    i += 1;
    const closeRe = new RegExp(`^\\s*${markerChar}{${markerLen},}\\s*$`);
    while (i < lines.length && !closeRe.test(lines[i])) {
      codeLines.push(lines[i]);
      i += 1;
    }
    if (i < lines.length) i += 1;

    const content = codeLines.join('\n');
    const lineCount = codeLines.length;
    let language = null;
    if (rawLang === 'html' || rawLang === 'htm') {
      if (lineCount >= 10) language = 'html';
    } else if (rawLang === 'markdown' || rawLang === 'md') {
      if (lineCount >= 10) language = 'markdown';
    } else if (rawLang === 'svg') {
      if (/<svg[\s>]/i.test(content) || lineCount >= 10) language = 'svg';
    }
    if (!language) continue;

    let baseTitle = '';
    if (language === 'html') {
      const m = content.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      baseTitle = m ? m[1].replace(/\s+/g, ' ').trim().slice(0, 48) : 'HTML 页面';
    } else if (language === 'svg') {
      const t = content.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const a = content.match(/aria-label=["']([^"']+)["']/i);
      baseTitle = (t ? t[1] : a ? a[1] : '').replace(/\s+/g, ' ').trim().slice(0, 48) || 'SVG 图形';
    } else {
      const h = content.match(/^\s*#\s+(.+?)\s*#*\s*$/m);
      baseTitle = h ? h[1].trim().slice(0, 48) : 'Markdown 文档';
    }

    const seen = (usedTitles.get(baseTitle) || 0) + 1;
    usedTitles.set(baseTitle, seen);
    const title = seen > 1 ? `${baseTitle} #${seen}` : baseTitle;
    const sizeBytes = typeof TextEncoder === 'function'
      ? new TextEncoder().encode(content).length
      : content.length;

    artifacts.push({ title, language, content, lineCount, sizeBytes });
  }

  return artifacts;
}

function createArtifactIcon(language) {
  if (language === 'svg') {
    return createSvgIcon(['M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z', 'M12 12l8-4.5', 'M12 12v9', 'M12 12L4 7.5'], 16);
  }
  if (language === 'html') {
    return createSvgIcon(['M8 6l-6 6 6 6', 'M16 6l6 6-6 6', 'M14 4l-4 16'], 16);
  }
  return createSvgIcon(['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M8 13h8', 'M8 17h6'], 16);
}

function formatFileSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value >= 10240 ? 0 : 1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function getFileExtBadge(name, mimeType) {
  const raw = String(name || '');
  const dotIdx = raw.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < raw.length - 1) {
    return raw.slice(dotIdx + 1, dotIdx + 5).toUpperCase();
  }
  const mime = String(mimeType || '');
  if (mime.includes('/')) {
    return mime.split('/')[1].replace(/[^a-zA-Z0-9]/g, '').slice(0, 4).toUpperCase() || 'FILE';
  }
  return 'FILE';
}

function safeImageSrc(att) {
  const candidate = String(att?.url || att?.dataUrl || '').trim();
  if (!candidate) return null;
  if (/^\/api\/uploads\/[a-zA-Z0-9._-]+$/.test(candidate)) return candidate;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(candidate)) return candidate;
  if (/^https?:\/\//i.test(candidate)) return candidate;
  if (/^blob:/i.test(candidate)) return candidate;
  return null;
}

const boundLightboxOverlays = new WeakSet();
let lightboxPrevFocus = null;

export function closeLightbox() {
  const overlay = document.querySelector('#lightbox-overlay');
  if (!overlay) return;
  overlay.hidden = true;
  const img = document.querySelector('#lightbox-img');
  if (img) img.removeAttribute('src');
  if (lightboxPrevFocus && typeof lightboxPrevFocus.focus === 'function' && lightboxPrevFocus.isConnected) {
    try { lightboxPrevFocus.focus(); } catch {}
  }
  lightboxPrevFocus = null;
}

function ensureLightboxBound() {
  const overlay = document.querySelector('#lightbox-overlay');
  if (!overlay || boundLightboxOverlays.has(overlay)) return overlay;
  boundLightboxOverlays.add(overlay);

  const closeBtn = document.querySelector('#close-lightbox');
  if (closeBtn) {
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeLightbox();
    });
  }
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeLightbox();
  });
  return overlay;
}

export function openLightbox(src, caption = '') {
  const safeSrc = safeImageSrc({ url: src });
  if (!safeSrc) return false;
  const overlay = ensureLightboxBound();
  if (!overlay) return false;

  lightboxPrevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const img = document.querySelector('#lightbox-img');
  const cap = document.querySelector('#lightbox-caption');
  if (img) {
    img.src = safeSrc;
    img.alt = String(caption || '图片预览');
  }
  if (cap) {
    cap.textContent = String(caption || '');
  }
  overlay.hidden = false;
  const closeBtn = document.querySelector('#close-lightbox');
  if (closeBtn && typeof closeBtn.focus === 'function') {
    requestAnimationFrame(() => closeBtn.focus());
  }
  return true;
}

function isImageAttachment(att) {
  if (!att) return false;
  if (att.kind === 'image') return true;
  return String(att.mimeType || '').toLowerCase().startsWith('image/');
}

function renderMessageAttachments(attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return null;
  const row = document.createElement('div');
  row.className = 'message-attachments';

  for (const att of attachments) {
    if (!att || typeof att !== 'object') continue;
    const name = String(att.name || '附件');

    if (isImageAttachment(att)) {
      const src = safeImageSrc(att);
      if (src) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'msg-image-thumb';
        btn.title = `${name}（点击查看大图）`;
        btn.setAttribute('aria-label', `查看大图：${name}`);

        const img = document.createElement('img');
        img.src = src;
        img.alt = name;
        img.loading = 'lazy';
        btn.appendChild(img);

        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          openLightbox(src, name);
        });
        row.appendChild(btn);
        continue;
      }
    }

    const chip = document.createElement('span');
    chip.className = 'msg-file-chip';
    const sizeText = formatFileSize(att.size);
    chip.title = sizeText ? `${name} (${sizeText})` : name;

    const ext = document.createElement('span');
    ext.className = 'msg-file-ext';
    ext.textContent = getFileExtBadge(name, att.mimeType);

    const nameEl = document.createElement('span');
    nameEl.className = 'msg-file-name';
    nameEl.textContent = name;

    chip.append(ext, nameEl);
    if (sizeText) {
      const sizeEl = document.createElement('span');
      sizeEl.className = 'msg-file-size';
      sizeEl.textContent = sizeText;
      chip.appendChild(sizeEl);
    }
    row.appendChild(chip);
  }

  return row.childNodes.length ? row : null;
}

async function copyText(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const ok = document.execCommand('copy');
  textarea.remove();
  if (!ok) throw new Error('Clipboard copy failed');
}

function buildMetricsSnapshot({ backendMetrics, usage, cacheHit, toolRounds, clientTiming }) {
  const bm = backendMetrics && typeof backendMetrics === 'object' ? backendMetrics : {};
  const u = usage && typeof usage === 'object' ? usage : {};

  const ttftMs = Number.isFinite(bm.ttftMs)
    ? bm.ttftMs
    : (clientTiming?.firstTokenAt != null && clientTiming?.startedAt != null
      ? Math.max(0, clientTiming.firstTokenAt - clientTiming.startedAt)
      : null);

  const durationMs = Number.isFinite(bm.durationMs)
    ? bm.durationMs
    : (clientTiming?.finishedAt != null && clientTiming?.startedAt != null
      ? Math.max(0, clientTiming.finishedAt - clientTiming.startedAt)
      : null);

  const generationMs = Number.isFinite(bm.generationMs)
    ? bm.generationMs
    : (Number.isFinite(durationMs) && Number.isFinite(ttftMs)
      ? Math.max(0, durationMs - ttftMs)
      : (clientTiming?.finishedAt != null && clientTiming?.firstTokenAt != null
        ? Math.max(0, clientTiming.finishedAt - clientTiming.firstTokenAt)
        : durationMs));

  const promptTokens = bm.promptTokens ?? u.promptTokens ?? null;
  const completionTokens = bm.completionTokens ?? u.completionTokens ?? null;
  const totalTokens = bm.totalTokens ?? u.totalTokens ?? null;
  const cachedTokens = bm.cachedTokens ?? u.cachedTokens ?? null;
  const cacheReadTokens = bm.cacheReadTokens ?? u.cacheReadTokens ?? null;
  const cacheCreationTokens = bm.cacheCreationTokens ?? u.cacheCreationTokens ?? null;
  const outputChars = bm.outputChars ?? clientTiming?.outputChars ?? 0;

  const isBurstDelivery =
    bm.tpsMode === 'e2e' ||
    (
      Number.isFinite(durationMs) &&
      durationMs > 0 &&
      Number.isFinite(generationMs) &&
      (generationMs < 500 || (durationMs >= 1000 && generationMs < durationMs * 0.1))
    );
  const tpsMode = isBurstDelivery ? 'e2e' : 'decode';
  const effectiveSpeedMs = isBurstDelivery && Number.isFinite(durationMs) && durationMs > 0
    ? durationMs
    : generationMs;

  let tps = (!isBurstDelivery && Number.isFinite(bm.tps)) ? bm.tps : null;
  if (
    tps === null &&
    Number.isFinite(completionTokens) &&
    completionTokens > 0 &&
    Number.isFinite(effectiveSpeedMs) &&
    effectiveSpeedMs > 0
  ) {
    tps = Number((completionTokens / (effectiveSpeedMs / 1000)).toFixed(1));
  }

  let charsPerSec = (!isBurstDelivery && Number.isFinite(bm.charsPerSec)) ? bm.charsPerSec : null;
  if (
    charsPerSec === null &&
    outputChars > 0 &&
    Number.isFinite(effectiveSpeedMs) &&
    effectiveSpeedMs > 0
  ) {
    charsPerSec = Number((outputChars / (effectiveSpeedMs / 1000)).toFixed(1));
  }

  const effectiveCacheHit = Boolean(cacheHit ?? bm.cacheHit);
  const readCacheRaw = cachedTokens ?? cacheReadTokens ?? null;
  let cacheRate = Number.isFinite(bm.cacheRate) ? bm.cacheRate : null;
  if (effectiveCacheHit) {
    cacheRate = 100;
  } else if (
    cacheRate === null &&
    Number(promptTokens) > 0 &&
    readCacheRaw !== null &&
    Number.isFinite(Number(readCacheRaw))
  ) {
    cacheRate = Math.min(100, Number(((Number(readCacheRaw) / Number(promptTokens)) * 100).toFixed(1)));
  }

  const effectiveToolRounds = Number.isFinite(toolRounds)
    ? toolRounds
    : (Number.isFinite(bm.toolRounds) ? bm.toolRounds : 0);

  return {
    ttftMs,
    durationMs,
    generationMs,
    tps,
    tpsMode,
    charsPerSec,
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheRate,
    cacheHit: effectiveCacheHit,
    toolRounds: effectiveToolRounds
  };
}

function renderMessageMetrics(metricsEl, data = {}) {
  if (!metricsEl) return;
  const snap = buildMetricsSnapshot(data);
  const items = [];

  const ttftText = formatMetricDuration(snap.ttftMs);
  if (ttftText) items.push({ text: `TTFT ${ttftText}`, className: '' });

  const isE2eSpeed = snap.tpsMode === 'e2e';
  if (Number.isFinite(snap.tps) && snap.tps > 0) {
    items.push({
      text: isE2eSpeed ? `均速 ${snap.tps.toFixed(1)} tok/s` : `TPS ${snap.tps.toFixed(1)} tok/s`,
      className: '',
      title: isE2eSpeed
        ? '检测到流式突发或思考缓冲，已按总耗时计算端到端平均吞吐'
        : '按生成阶段（含思考时间）计算的流式输出速度'
    });
  } else if (Number.isFinite(snap.charsPerSec) && snap.charsPerSec > 0) {
    items.push({
      text: isE2eSpeed ? `均速 ${snap.charsPerSec.toFixed(1)} char/s` : `速度 ${snap.charsPerSec.toFixed(1)} char/s`,
      className: '',
      title: isE2eSpeed ? '已按总耗时计算平均字符输出速度' : ''
    });
  }

  const hasReadCacheField = snap.cachedTokens !== null || snap.cacheReadTokens !== null;
  const readCache = hasReadCacheField ? Number(snap.cachedTokens ?? snap.cacheReadTokens ?? 0) : 0;
  const writeCache = Number(snap.cacheCreationTokens || 0);
  const formatPct = (pct) => (pct === 0 || pct === 100 ? `${pct}%` : `${Number(pct).toFixed(1)}%`);

  if (snap.cacheHit) {
    items.push({ text: '缓存 100% (应用缓存命中)', className: 'is-cache-hit' });
  } else if (Number.isFinite(snap.cacheRate)) {
    const pctText = formatPct(snap.cacheRate);
    if (snap.cacheRate > 0) {
      const label = readCache > 0
        ? `缓存 ${pctText} (${formatMetricNumber(readCache)} tok)`
        : `缓存 ${pctText}`;
      items.push({ text: label, className: 'is-cache-hit' });
    } else if (writeCache > 0) {
      items.push({ text: `缓存 0% · 写入 ${formatMetricNumber(writeCache)} tok`, className: 'is-cache-write' });
    } else {
      const lowPromptHint = Number(snap.promptTokens) > 0 && Number(snap.promptTokens) < 1024;
      items.push({
        text: '缓存 0%',
        className: '',
        title: lowPromptHint
          ? `输入仅 ${formatMetricNumber(snap.promptTokens)} tokens，低于常见自动前缀缓存阈值（1,024 tokens）`
          : '上游接口返回 cached_tokens = 0'
      });
    }
  } else if (hasReadCacheField && readCache > 0) {
    items.push({ text: `缓存命中 ${formatMetricNumber(readCache)} tok`, className: 'is-cache-hit' });
  } else if (writeCache > 0) {
    items.push({ text: `缓存 0% · 写入 ${formatMetricNumber(writeCache)} tok`, className: 'is-cache-write' });
  } else {
    items.push({
      text: '缓存 未返回',
      className: '',
      title: '上游接口未在 usage 中返回 cached_tokens / cache_read_input_tokens 字段'
    });
  }

  if (snap.promptTokens != null || snap.completionTokens != null) {
    const inTok = formatMetricNumber(snap.promptTokens ?? 0);
    const outTok = formatMetricNumber(snap.completionTokens ?? 0);
    items.push({ text: `输入 ${inTok} · 输出 ${outTok}`, className: '' });
  }

  const durationText = formatMetricDuration(snap.durationMs);
  if (durationText) items.push({ text: `耗时 ${durationText}`, className: '' });

  if (snap.toolRounds > 0) {
    items.push({ text: `工具 ${snap.toolRounds} 轮`, className: '' });
  }

  if (!items.length) {
    metricsEl.hidden = true;
    metricsEl.textContent = '';
    return;
  }

  metricsEl.textContent = '';
  items.forEach((item, index) => {
    if (index > 0) {
      const sep = document.createElement('span');
      sep.className = 'metric-sep';
      sep.textContent = '·';
      metricsEl.appendChild(sep);
    }
    const span = document.createElement('span');
    span.className = `metric-item${item.className ? ` ${item.className}` : ''}`;
    span.textContent = item.text;
    if (item.title) span.title = item.title;
    metricsEl.appendChild(span);
  });
  metricsEl.hidden = false;
}

function renderChipSections(chipData) {
  const { detailEl, args, partialResult, result, isError } = chipData;
  detailEl.textContent = '';
  const appendSection = (label, value, isErrorSection = false) => {
    const formatted = formatPreviewValue(value);
    if (!formatted) return;
    const section = document.createElement('div');
    section.className = `tool-chip-section${isErrorSection ? ' is-error' : ''}`;
    const labelEl = document.createElement('div');
    labelEl.className = 'tool-chip-label';
    labelEl.textContent = label;
    const pre = document.createElement('pre');
    pre.className = 'tool-chip-pre';
    pre.textContent = formatted;
    section.append(labelEl, pre);
    detailEl.appendChild(section);
  };
  if (args !== undefined) appendSection('参数 (args)', args, false);
  if (result !== undefined) appendSection(isError ? '错误 (error)' : '结果 (result)', result, isError);
  else if (partialResult !== undefined) appendSection('输出中 (partial)', partialResult, false);
  if (!detailEl.childNodes.length) {
    const empty = document.createElement('div');
    empty.className = 'tool-chip-label';
    empty.textContent = '暂无详细信息';
    detailEl.appendChild(empty);
  }
}

const RISK_BADGE_LABELS = Object.freeze({
  read: '只读',
  write: '写入',
  shell: '命令',
  git: 'Git',
  mcp: 'MCP',
  meta: '记忆'
});

const DIFF_ACTION_LABELS = Object.freeze({
  create: '新建',
  write: '修改',
  edit: '修改',
  modify: '修改',
  append: '追加',
  delete: '删除'
});

const SKIPPED_REASON_LABELS = Object.freeze({
  binary: '二进制文件',
  file_too_large: '文件过大',
  symlink: '符号链接',
  not_a_file: '非普通文件',
  stat_error: '无法读取状态',
  read_error: '读取失败',
  outside_workspace: '超出工作区'
});

const APPROVAL_DECISION_LABELS = Object.freeze({
  allow: '已允许一次',
  allow_session: '本会话已允许',
  deny: '已拒绝'
});

const SUBAGENT_STATUS_LABELS = Object.freeze({
  running: '运行中',
  done: '已完成',
  aborted: '已中止',
  error: '失败'
});

function formatSubagentDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '';
  return `${(value / 1000).toFixed(1)}s`;
}

function parseUnifiedDiffLineClass(line) {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
    return 'is-meta';
  }
  if (line.startsWith('@@')) return 'is-hunk';
  if (line.startsWith('+')) return 'is-add';
  if (line.startsWith('-')) return 'is-del';
  if (line.startsWith('\\')) return 'is-meta';
  return 'is-ctx';
}

function splitUnifiedDiffBlocks(unified) {
  const rawLines = String(unified ?? '').split(/\r?\n/);
  const metaLines = [];
  const hunks = [];
  let current = null;

  for (const line of rawLines) {
    if (line.startsWith('@@')) {
      if (current) hunks.push(current);
      current = { index: hunks.length, header: line, lines: [] };
      continue;
    }
    if (!current) {
      metaLines.push(line);
      continue;
    }
    if (line.startsWith('diff --git ')) {
      hunks.push(current);
      current = null;
      metaLines.push(line);
      continue;
    }
    current.lines.push(line);
  }
  if (current) hunks.push(current);
  return { metaLines, hunks };
}

function extractHookResultsSummary(data) {
  const results = Array.isArray(data?.results)
    ? data.results
    : (Array.isArray(data?.hooks) ? data.hooks : []);
  if (results.length > 0) {
    const passed = results.filter((r) => r && r.ok !== false).length;
    const failed = results.length - passed;
    return { results, passed, failed, total: results.length };
  }
  const passed = Number(data?.passed ?? data?.okCount ?? 0) || 0;
  const failed = Number(data?.failed ?? data?.failCount ?? 0) || 0;
  return { results: [], passed, failed, total: passed + failed };
}

const CHAT_QUICK_PROMPTS = [
  {
    title: '帮我拆解方案',
    desc: '梳理需求边界、风险点与实施步骤',
    icon: 'cpu',
    prompt: '请帮我把一个复杂任务拆解为清晰的阶段计划、关键风险和验证标准。'
  },
  {
    title: '代码 Review 思路',
    desc: '从正确性、安全、性能与可维护性系统评审',
    icon: 'terminal',
    prompt: '请给出一份简洁实用的代码审查检查清单，覆盖逻辑边界、安全、性能与可读性。'
  }
];

export function initChat({
  onQuickPrompt,
  onForkFromEntry,
  onBranchToEntry,
  onEditUserMessage,
  onRegenerateAssistant,
  onRetryLastTurn,
  onAbortSubagent,
  onPreviewArtifact,
  onResolveApproval,
  onRollbackCheckpoint,
  onRevertHunk,
  onApplyHunk,
  onResolvePlan,
  onContinueTurn,
  onRecoveryAction,
  onSpeakMessage
} = {}) {
  const messagesEl = document.querySelector('#messages');
  const scrollContainer = document.querySelector('#messages-scroll') || messagesEl;
  const scrollToBottomBtn = document.querySelector('#scroll-to-bottom-btn');
  const findBarEl = document.querySelector('#chat-find-bar');
  const findInputEl = document.querySelector('#chat-find-input');
  const findCountEl = document.querySelector('#chat-find-count');
  const findPrevBtn = document.querySelector('#chat-find-prev');
  const findNextBtn = document.querySelector('#chat-find-next');
  const findCloseBtn = document.querySelector('#chat-find-close');

  if (messagesEl) {
    attachCopyHandler(messagesEl);
  }
  ensureLightboxBound();

  let activeStream = null;
  let lastWelcomeMeta = {};
  let autoFollow = true;
  let lastObservedScrollTop = 0;
  let programmaticScroll = false;
  let findMatches = [];
  let findIndex = -1;
  let findPrevFocus = null;
  const approvalCards = new Map();
  const checkpointBars = new Map();
  const planCards = new Map();

  function clearFindHighlights() {
    findMatches = [];
    findIndex = -1;
    if (!messagesEl) return;
    const marks = messagesEl.querySelectorAll('mark.chat-find-mark');
    const touchedParents = new Set();
    for (const mark of marks) {
      const parent = mark.parentNode;
      if (!parent) continue;
      parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
      touchedParents.add(parent);
    }
    for (const parent of touchedParents) {
      parent.normalize();
    }
  }

  function updateFindCounter() {
    if (!findCountEl) return;
    const q = String(findInputEl?.value || '').trim();
    if (!q) {
      findCountEl.textContent = '';
      return;
    }
    if (!findMatches.length) {
      findCountEl.textContent = '0 / 0';
      return;
    }
    findCountEl.textContent = `${findIndex + 1} / ${findMatches.length}`;
  }

  function activateFindMatch(nextIdx) {
    if (!findMatches.length) {
      findIndex = -1;
      updateFindCounter();
      return;
    }
    for (const m of findMatches) m.classList.remove('is-current');
    findIndex = ((nextIdx % findMatches.length) + findMatches.length) % findMatches.length;
    const active = findMatches[findIndex];
    if (active) {
      active.classList.add('is-current');
      let anc = active.parentElement;
      while (anc && anc !== messagesEl) {
        if (anc.tagName === 'DETAILS' && !anc.open) anc.open = true;
        anc = anc.parentElement;
      }
      autoFollow = false;
      active.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    updateFindCounter();
  }

  function runChatFind(rawQuery, { scrollToFirst = true } = {}) {
    clearFindHighlights();
    const query = String(rawQuery || '').trim();
    if (!query || !messagesEl) {
      updateFindCounter();
      return;
    }
    const needle = query.toLowerCase();
    const needleLen = query.length;
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'INPUT', 'SELECT', 'BUTTON']);
    const walker = document.createTreeWalker(messagesEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.toLowerCase().includes(needle)) {
          return NodeFilter.FILTER_REJECT;
        }
        const parent = node.parentElement;
        if (!parent || SKIP_TAGS.has(parent.tagName) || parent.closest('[hidden]')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    const textNodes = [];
    while (walker.nextNode()) {
      textNodes.push(walker.currentNode);
      if (textNodes.length >= 400) break;
    }

    const MAX_MARKS = 400;
    for (const textNode of textNodes) {
      if (findMatches.length >= MAX_MARKS) break;
      const val = textNode.nodeValue || '';
      const lower = val.toLowerCase();
      let cursor = 0;
      let hit = lower.indexOf(needle, cursor);
      if (hit < 0) continue;

      const frag = document.createDocumentFragment();
      while (hit >= 0 && findMatches.length < MAX_MARKS) {
        if (hit > cursor) {
          frag.appendChild(document.createTextNode(val.slice(cursor, hit)));
        }
        const mark = document.createElement('mark');
        mark.className = 'chat-find-mark';
        mark.textContent = val.slice(hit, hit + needleLen);
        frag.appendChild(mark);
        findMatches.push(mark);
        cursor = hit + needleLen;
        hit = lower.indexOf(needle, cursor);
      }
      if (cursor < val.length) {
        frag.appendChild(document.createTextNode(val.slice(cursor)));
      }
      textNode.parentNode?.replaceChild(frag, textNode);
    }

    if (findMatches.length > 0) {
      if (scrollToFirst) {
        activateFindMatch(0);
      } else {
        findIndex = 0;
        findMatches[0].classList.add('is-current');
        updateFindCounter();
      }
    } else {
      updateFindCounter();
    }
  }

  function openFindBar(initialQuery) {
    if (!findBarEl || !findInputEl) return;
    if (findBarEl.hidden) {
      findPrevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      findBarEl.hidden = false;
    }
    if (typeof initialQuery === 'string') {
      findInputEl.value = initialQuery;
    }
    findInputEl.focus();
    findInputEl.select();
    if (findInputEl.value.trim()) {
      runChatFind(findInputEl.value, { scrollToFirst: true });
    } else {
      updateFindCounter();
    }
  }

  function closeFindBar({ restoreFocus = true } = {}) {
    clearFindHighlights();
    if (findBarEl) findBarEl.hidden = true;
    if (findCountEl) findCountEl.textContent = '';
    if (restoreFocus && findPrevFocus && findPrevFocus.isConnected && typeof findPrevFocus.focus === 'function') {
      try { findPrevFocus.focus(); } catch {}
    }
    findPrevFocus = null;
  }

  function isFindBarOpen() {
    return Boolean(findBarEl && !findBarEl.hidden);
  }

  if (findInputEl) {
    findInputEl.addEventListener('input', () => {
      runChatFind(findInputEl.value, { scrollToFirst: true });
    });
    findInputEl.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeFindBar({ restoreFocus: true });
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (!findMatches.length && findInputEl.value.trim()) {
          runChatFind(findInputEl.value, { scrollToFirst: true });
        } else if (findMatches.length > 0) {
          activateFindMatch(event.shiftKey ? findIndex - 1 : findIndex + 1);
        }
      }
    });
  }
  findPrevBtn?.addEventListener('click', () => {
    if (findMatches.length > 0) activateFindMatch(findIndex - 1);
  });
  findNextBtn?.addEventListener('click', () => {
    if (findMatches.length > 0) activateFindMatch(findIndex + 1);
  });
  findCloseBtn?.addEventListener('click', () => closeFindBar({ restoreFocus: true }));

  function distanceFromBottom() {
    if (!scrollContainer) return 0;
    return Math.max(0, scrollContainer.scrollHeight - scrollContainer.scrollTop - scrollContainer.clientHeight);
  }

  function updateScrollToBottomButton() {
    if (!scrollToBottomBtn || !scrollContainer) return;
    const dist = distanceFromBottom();
    const hasScrollable = scrollContainer.scrollHeight - scrollContainer.clientHeight > 120;
    scrollToBottomBtn.hidden = !(hasScrollable && dist > 120);
  }

  if (scrollContainer) {
    scrollContainer.addEventListener('wheel', (event) => {
      if (event.deltaY < 0) {
        autoFollow = false;
        updateScrollToBottomButton();
      }
    }, { passive: true });

    scrollContainer.addEventListener('touchstart', () => {
      lastObservedScrollTop = scrollContainer.scrollTop;
    }, { passive: true });

    scrollContainer.addEventListener('scroll', () => {
      const currentTop = scrollContainer.scrollTop;
      const dist = distanceFromBottom();
      if (!programmaticScroll) {
        if (currentTop < lastObservedScrollTop - 2 && dist > 24) {
          autoFollow = false;
        } else if (dist <= 28) {
          autoFollow = true;
        }
      }
      lastObservedScrollTop = currentTop;
      updateScrollToBottomButton();
    }, { passive: true });
  }

  if (scrollToBottomBtn) {
    scrollToBottomBtn.addEventListener('click', () => {
      autoFollow = true;
      if (scrollContainer) {
        programmaticScroll = true;
        scrollContainer.scrollTo({ top: scrollContainer.scrollHeight, behavior: 'smooth' });
        setTimeout(() => {
          programmaticScroll = false;
          updateScrollToBottomButton();
        }, 280);
      }
      scrollToBottomBtn.hidden = true;
    });
  }

  function scrollToBottom(force = false) {
    if (!scrollContainer) return;
    if (force) {
      autoFollow = true;
    }
    if (force || autoFollow) {
      programmaticScroll = true;
      scrollContainer.scrollTop = scrollContainer.scrollHeight;
      lastObservedScrollTop = scrollContainer.scrollTop;
      programmaticScroll = false;
    }
    updateScrollToBottomButton();
  }

  function removeWelcomeScreen() {
    const welcome = messagesEl?.querySelector('.welcome-screen');
    if (welcome) welcome.remove();
  }

  function clearCheckpointTimer(entry) {
    if (entry?.confirmTimer) {
      clearTimeout(entry.confirmTimer);
      entry.confirmTimer = null;
    }
  }

  function clearCheckpointBars() {
    for (const entry of checkpointBars.values()) {
      clearCheckpointTimer(entry);
    }
    checkpointBars.clear();
  }

  function clear() {
    if (!messagesEl) return;
    clearFindHighlights();
    messagesEl.textContent = '';
    activeStream = null;
    autoFollow = true;
    approvalCards.clear();
    clearCheckpointBars();
    planCards.clear();
    updateScrollToBottomButton();
  }

  function renderWelcome(meta = null) {
    if (!messagesEl) return;
    clearFindHighlights();
    if (meta && typeof meta === 'object') {
      lastWelcomeMeta = meta;
    }
    messagesEl.textContent = '';
    activeStream = null;
    autoFollow = true;
    approvalCards.clear();
    clearCheckpointBars();
    planCards.clear();
    updateScrollToBottomButton();

    const welcome = document.createElement('div');
    welcome.className = 'welcome-screen';

    const badge = document.createElement('div');
    badge.className = 'welcome-badge';
    badge.appendChild(createBrandMarkSvg(22));

    const promptText = document.createElement('p');
    promptText.className = 'welcome-empty-text';
    promptText.textContent = '发送消息以开始。';

    welcome.append(badge, promptText);

    if (typeof onQuickPrompt === 'function') {
      const isChatOnly = String(lastWelcomeMeta?.workspace || '').includes('不绑定项目');
      const items = isChatOnly ? CHAT_QUICK_PROMPTS : QUICK_PROMPTS;
      const grid = document.createElement('div');
      grid.className = 'welcome-quick-grid';
      for (const item of items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'welcome-quick-card';
        btn.title = item.desc;

        const iconWrap = document.createElement('span');
        iconWrap.className = 'welcome-quick-icon';
        iconWrap.appendChild(createQuickPromptIcon(item.icon));

        const textWrap = document.createElement('span');
        textWrap.className = 'welcome-quick-text';
        const titleEl = document.createElement('span');
        titleEl.className = 'welcome-quick-title';
        titleEl.textContent = item.title;
        const descEl = document.createElement('span');
        descEl.className = 'welcome-quick-desc';
        descEl.textContent = item.desc;
        textWrap.append(titleEl, descEl);

        btn.append(iconWrap, textWrap);
        btn.addEventListener('click', () => onQuickPrompt(item.prompt));
        grid.appendChild(btn);
      }
      welcome.appendChild(grid);
    }

    messagesEl.appendChild(welcome);
  }

  function createHoverActionBar({
    getText,
    entryId = null,
    parentId = null,
    role = 'assistant',
    showBranch = true,
    onStartInlineEdit = null
  } = {}) {
    const bar = document.createElement('div');
    bar.className = 'message-actions';

    const copyIconPaths = [
      'M9 9h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z',
      'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'
    ];
    const checkIconPaths = ['M20 6L9 17l-5-5'];
    const failIconPaths = ['M18 6L6 18', 'M6 6l12 12'];

    const setBtnIcon = (btn, paths) => {
      btn.textContent = '';
      btn.appendChild(createSvgIcon(paths, 14));
    };

    const makeBtn = (titleText, iconPaths, onClick) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'msg-action-btn';
      btn.title = titleText;
      btn.setAttribute('aria-label', titleText);
      btn.appendChild(createSvgIcon(iconPaths, 14));
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        onClick(btn);
      });
      return btn;
    };

    const copyBtn = makeBtn(
      '复制 Markdown',
      copyIconPaths,
      async (btn) => {
        const raw = typeof getText === 'function' ? String(getText() ?? '') : '';
        try {
          await copyText(raw);
          setBtnIcon(btn, checkIconPaths);
          btn.title = '已复制';
          btn.setAttribute('aria-label', '已复制');
          btn.classList.add('is-copied');
          setTimeout(() => {
            setBtnIcon(btn, copyIconPaths);
            btn.title = '复制 Markdown';
            btn.setAttribute('aria-label', '复制 Markdown');
            btn.classList.remove('is-copied');
          }, 1500);
        } catch {
          setBtnIcon(btn, failIconPaths);
          btn.title = '复制失败';
          btn.setAttribute('aria-label', '复制失败');
          setTimeout(() => {
            setBtnIcon(btn, copyIconPaths);
            btn.title = '复制 Markdown';
            btn.setAttribute('aria-label', '复制 Markdown');
          }, 1200);
        }
      }
    );
    bar.appendChild(copyBtn);

    if (role === 'assistant' && typeof onSpeakMessage === 'function') {
      const speakBtn = makeBtn(
        '朗读此回复 (播客模式)',
        [
          'M11 5 6 9H2v6h4l5 4V5Z',
          'M15.54 8.46a5 5 0 0 1 0 7.07',
          'M19.07 4.93a10 10 0 0 1 0 14.14'
        ],
        () => {
          const raw = typeof getText === 'function' ? String(getText() ?? '') : '';
          if (raw.trim()) onSpeakMessage(raw);
        }
      );
      speakBtn.classList.add('msg-speak-btn');
      bar.appendChild(speakBtn);
    }

    let forkBtn = null;
    let branchBtn = null;
    let editBtn = null;
    let regenBtn = null;

    let currentParentId = parentId;

    const mountEntryButtons = (id, nextParentId = undefined) => {
      if (nextParentId !== undefined) currentParentId = nextParentId;
      if (!id) return;
      if (role === 'user' && !editBtn && typeof onStartInlineEdit === 'function') {
        editBtn = makeBtn(
          '编辑并重新发送（自动分叉保留原分支）',
          ['M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z', 'm15 5 4 4'],
          () => onStartInlineEdit(bar.dataset.entryId, currentParentId)
        );
        bar.appendChild(editBtn);
      }
      if (role === 'assistant' && !regenBtn && typeof onRegenerateAssistant === 'function') {
        regenBtn = makeBtn(
          '重新生成此回复（自动分叉保留原分支）',
          ['M21 12a9 9 0 1 1-2.64-6.36', 'M21 3v6h-6'],
          () => onRegenerateAssistant(bar.dataset.entryId)
        );
        bar.appendChild(regenBtn);
      }
      if (!forkBtn && typeof onForkFromEntry === 'function') {
        forkBtn = makeBtn(
          '从此处分叉新会话',
          ['M6 3v12', 'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M18 9a9 9 0 0 1-9 9'],
          () => onForkFromEntry(bar.dataset.entryId)
        );
        bar.appendChild(forkBtn);
      }
      if (showBranch && !branchBtn && typeof onBranchToEntry === 'function') {
        branchBtn = makeBtn(
          '切换会话叶节点至此分支',
          ['M3 12h12', 'M11 8l4 4-4 4', 'M21 5v14'],
          () => onBranchToEntry(bar.dataset.entryId)
        );
        bar.appendChild(branchBtn);
      }
      bar.dataset.entryId = String(id);
    };

    if (entryId) mountEntryButtons(entryId, parentId);

    return {
      el: bar,
      setEntryId(nextId, nextParentId = undefined) {
        if (nextId) mountEntryButtons(nextId, nextParentId);
      }
    };
  }

  function addUserMessage(text, options = {}) {
    if (!messagesEl) return null;
    removeWelcomeScreen();
    const rawText = String(text ?? '');
    const attachments = Array.isArray(options.attachments) ? options.attachments : [];
    const node = document.createElement('div');
    const extraClass = options.queuedKind === 'steering'
      ? ' is-steered'
      : options.queuedKind === 'followUp'
        ? ' is-followup'
        : '';
    node.className = `message user${extraClass}`;

    const stack = document.createElement('div');
    stack.className = 'user-message-stack';

    const bubble = document.createElement('div');
    bubble.className = 'user-bubble';

    const attachRow = renderMessageAttachments(attachments);
    if (attachRow) {
      bubble.classList.add('has-attachments');
      bubble.appendChild(attachRow);
    }

    if (rawText.length > 0) {
      const textEl = document.createElement('div');
      textEl.className = 'user-bubble-text';
      textEl.textContent = rawText;
      bubble.appendChild(textEl);
    } else if (!attachRow) {
      bubble.textContent = '';
    }

    if (options.queuedKind) {
      const tag = document.createElement('span');
      tag.className = 'queued-tag';
      tag.textContent = options.queuedKind === 'steering' ? 'Steer' : 'Follow-up';
      bubble.appendChild(tag);
    }

    const actions = createHoverActionBar({
      getText: () => rawText || attachments.map((a) => a?.name || '').filter(Boolean).join(', '),
      entryId: options.entryId || null,
      parentId: options.parentId ?? null,
      role: 'user',
      onStartInlineEdit: typeof onEditUserMessage === 'function'
        ? (entryId, parentId) => {
            if (activeStream || bubble.querySelector('.user-inline-edit')) return;
            const editor = document.createElement('div');
            editor.className = 'user-inline-edit';
            const ta = document.createElement('textarea');
            ta.className = 'user-inline-edit-input';
            ta.value = rawText;
            ta.rows = Math.min(8, Math.max(2, rawText.split('\n').length));
            const row = document.createElement('div');
            row.className = 'user-inline-edit-actions';
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'ghost-button small-button';
            cancelBtn.textContent = '取消';
            const saveBtn = document.createElement('button');
            saveBtn.type = 'button';
            saveBtn.className = 'primary-button small-button';
            saveBtn.textContent = '发送新分支';
            const prevTextEl = bubble.querySelector('.user-bubble-text');
            if (prevTextEl) prevTextEl.hidden = true;
            cancelBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              editor.remove();
              if (prevTextEl) prevTextEl.hidden = false;
            });
            const submit = () => {
              const nextText = ta.value.trim();
              if (!nextText && attachments.length === 0) return;
              editor.remove();
              if (prevTextEl) prevTextEl.hidden = false;
              onEditUserMessage({ entryId, parentId, text: nextText, attachments });
            };
            saveBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              submit();
            });
            ta.addEventListener('keydown', (e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                cancelBtn.click();
              } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                submit();
              }
            });
            row.append(cancelBtn, saveBtn);
            editor.append(ta, row);
            bubble.appendChild(editor);
            ta.focus();
            ta.setSelectionRange(ta.value.length, ta.value.length);
          }
        : null
    });

    stack.append(bubble, actions.el);
    node.appendChild(stack);
    node._qActions = actions;
    messagesEl.appendChild(node);
    scrollToBottom(options.forceScroll !== false);
    return node;
  }

  function addSystemSummaryNote(label, summaryText) {
    if (!messagesEl) return null;
    removeWelcomeScreen();
    const details = document.createElement('details');
    details.className = 'system-note-details';
    const summary = document.createElement('summary');
    summary.textContent = label;
    const body = document.createElement('div');
    body.className = 'system-note-body';
    body.textContent = String(summaryText ?? '');
    details.append(summary, body);
    messagesEl.appendChild(details);
    scrollToBottom(false);
    return details;
  }

  function createToolTimeline() {
    const wrapper = document.createElement('details');
    wrapper.className = 'tool-timeline';
    wrapper.hidden = true;

    const summary = document.createElement('summary');
    summary.className = 'tool-timeline-summary';
    summary.title = '点击展开或收起工具调用详情';

    const dot = document.createElement('span');
    dot.className = 'tool-timeline-dot';

    const title = document.createElement('span');
    title.className = 'tool-timeline-title';
    title.textContent = '工具调用';

    const count = document.createElement('span');
    count.className = 'tool-timeline-count';

    const chevron = document.createElement('span');
    chevron.className = 'tool-timeline-chevron';
    chevron.appendChild(createSvgIcon(['M9 18l6-6-6-6'], 12));

    summary.append(dot, title, count, chevron);

    const list = document.createElement('div');
    list.className = 'tool-trace';

    wrapper.append(summary, list);
    return { wrapper, dot, title, count, list };
  }

  function refreshToolTimelineSummary(assistantMsg) {
    const chips = Array.from(assistantMsg.chips.values());
    if (!chips.length) {
      assistantMsg.timeline.wrapper.hidden = true;
      return;
    }
    assistantMsg.timeline.wrapper.hidden = false;

    let runningCount = 0;
    let errorCount = 0;
    let doneCount = 0;
    let latestRunningName = '';

    for (const c of chips) {
      if (c.status === 'running') {
        runningCount += 1;
        latestRunningName = c.toolName;
      } else if (c.isError || c.status === 'error') {
        errorCount += 1;
      } else {
        doneCount += 1;
      }
    }

    const total = chips.length;
    let stateClass = 'status-done is-done';
    if (runningCount > 0) {
      stateClass = 'status-running is-running';
      assistantMsg.timeline.title.textContent = latestRunningName
        ? `正在调用 ${latestRunningName}`
        : '正在执行工具…';
      assistantMsg.timeline.count.textContent = `${doneCount + errorCount}/${total}`;
    } else if (errorCount > 0) {
      stateClass = 'status-error is-error';
      assistantMsg.timeline.title.textContent = `工具 · ${errorCount} 失败`;
      assistantMsg.timeline.count.textContent = `· ${total} 次`;
    } else {
      assistantMsg.timeline.title.textContent = '已完成工具调用';
      assistantMsg.timeline.count.textContent = `· ${total} 次`;
    }

    assistantMsg.timeline.wrapper.className = `tool-timeline ${stateClass}`;
  }

  function upsertToolChip(assistantMsg, {
    toolCallId,
    toolName,
    status = 'running',
    args,
    partialResult,
    result,
    isError = false,
    durationMs = null
  }) {
    const name = String(toolName || 'tool');
    const key = toolCallId ? String(toolCallId) : `${name}-${assistantMsg.chips.size}`;
    const existingKey = toolCallId ? String(toolCallId) : (assistantMsg.chips.has(name) ? name : key);

    let entry = assistantMsg.chips.get(existingKey);
    if (!entry) {
      const chipEl = document.createElement('details');
      chipEl.className = 'tool-chip';

      const summaryEl = document.createElement('summary');
      summaryEl.className = 'tool-chip-summary';

      const dotEl = document.createElement('span');
      dotEl.className = 'tool-chip-dot';

      const nameEl = document.createElement('span');
      nameEl.className = 'tool-chip-name';

      const durationEl = document.createElement('span');
      durationEl.className = 'tool-chip-duration';

      const stateEl = document.createElement('span');
      stateEl.className = 'tool-chip-state';

      summaryEl.append(dotEl, nameEl, durationEl, stateEl);

      const detailEl = document.createElement('div');
      detailEl.className = 'tool-chip-detail';
      chipEl.append(summaryEl, detailEl);
      assistantMsg.timeline.list.appendChild(chipEl);

      entry = {
        toolName: name,
        status,
        startedAt: status === 'running' ? performance.now() : null,
        durationMs: null,
        chipEl,
        summaryEl,
        nameEl,
        durationEl,
        stateEl,
        detailEl,
        args: undefined,
        partialResult: undefined,
        result: undefined,
        isError: false
      };
      assistantMsg.chips.set(toolCallId ? String(toolCallId) : name, entry);
    }

    if (args !== undefined) entry.args = args;
    if (partialResult !== undefined) entry.partialResult = partialResult;
    if (result !== undefined) entry.result = result;
    entry.isError = Boolean(isError);
    entry.status = entry.isError ? 'error' : status;

    if (Number.isFinite(Number(durationMs)) && durationMs !== null && Number(durationMs) >= 0) {
      entry.durationMs = Number(durationMs);
    } else if (status === 'done' || entry.isError) {
      if (entry.durationMs === null && entry.startedAt != null && status !== 'running') {
        entry.durationMs = Math.max(0, performance.now() - entry.startedAt);
      }
    }

    const visualState = entry.status;
    entry.chipEl.className = `tool-chip status-${visualState}`;
    entry.nameEl.textContent = name;
    entry.durationEl.textContent = entry.durationMs != null && entry.durationMs >= 10
      ? formatMetricDuration(entry.durationMs)
      : '';
    entry.stateEl.textContent = visualState === 'running'
      ? '运行中…'
      : visualState === 'error'
        ? '失败'
        : '完成';

    const tipParts = [name];
    if (entry.args !== undefined) tipParts.push(`参数: ${formatTooltip(entry.args, 120)}`);
    if (entry.result !== undefined) {
      tipParts.push(`${entry.isError ? '错误' : '结果'}: ${formatTooltip(entry.result, 120)}`);
    }
    entry.summaryEl.title = tipParts.join(' | ');

    renderChipSections(entry);
    refreshToolTimelineSummary(assistantMsg);
    scrollToBottom(false);
  }

  function createThinkingBlock() {
    const details = document.createElement('details');
    details.className = 'thinking-block';
    details.hidden = true;

    const summary = document.createElement('summary');
    summary.className = 'thinking-summary';

    const label = document.createElement('span');
    label.className = 'thinking-label';
    label.textContent = 'Thought';

    const chevron = document.createElement('span');
    chevron.className = 'thinking-chevron';
    chevron.textContent = '›';
    chevron.setAttribute('aria-hidden', 'true');

    summary.append(label, chevron);

    const body = document.createElement('div');
    body.className = 'thinking-body';

    details.append(summary, body);

    return {
      wrapper: details,
      label,
      body,
      text: '',
      startedAt: null,
      finishedAt: null,
      isLive: false,
      append(delta) {
        const chunk = String(delta ?? '');
        if (!chunk) return;
        if (this.startedAt === null) this.startedAt = performance.now();
        const sep = this.text && !this.isLive && !this.text.endsWith('\n') ? '\n\n' : '';
        this.text += sep + chunk;
        this.body.textContent += sep + chunk;
        this.wrapper.hidden = false;
        this.isLive = true;
        this.wrapper.classList.add('is-live');
        this.label.textContent = '思考中…';
      },
      setStatic(fullText, durationMs = null) {
        const text = String(fullText ?? '').trim();
        if (!text) return;
        this.text = text;
        this.body.textContent = text;
        this.wrapper.hidden = false;
        this.isLive = false;
        this.wrapper.classList.remove('is-live');
        const durText = durationMs != null && Number.isFinite(Number(durationMs)) && Number(durationMs) >= 100
          ? formatMetricDuration(durationMs)
          : null;
        this.label.textContent = durText ? `Thought · ${durText}` : 'Thought';
      },
      finalize(durationMs = null) {
        if (!this.text) return;
        if (this.finishedAt === null) this.finishedAt = performance.now();
        this.isLive = false;
        this.wrapper.classList.remove('is-live');
        const measured = durationMs != null && Number.isFinite(Number(durationMs))
          ? Number(durationMs)
          : (this.startedAt !== null ? Math.max(0, this.finishedAt - this.startedAt) : null);
        const durText = measured !== null && measured >= 100 ? formatMetricDuration(measured) : null;
        this.label.textContent = durText ? `Thought · ${durText}` : 'Thought';
      },
      rollbackTo(len = 0) {
        const safeLen = Math.max(0, Math.min(this.text.length, Number(len) || 0));
        this.text = this.text.slice(0, safeLen);
        this.body.textContent = this.text;
        if (safeLen === 0) {
          this.startedAt = null;
          this.finishedAt = null;
          this.isLive = false;
          this.wrapper.hidden = true;
          this.wrapper.classList.remove('is-live');
          this.label.textContent = 'Thought';
        } else {
          this.isLive = false;
          this.wrapper.classList.remove('is-live');
          const measured = (this.finishedAt !== null && this.startedAt !== null)
            ? Math.max(0, this.finishedAt - this.startedAt)
            : null;
          const durText = measured !== null && measured >= 100 ? formatMetricDuration(measured) : null;
          this.label.textContent = durText ? `Thought · ${durText}` : 'Thought';
        }
      }
    };
  }

  function renderArtifactCards(assistantMsg, markdown) {
    if (!assistantMsg?.artifactList) return;
    const artifacts = extractArtifactsFromMarkdown(markdown);
    assistantMsg.artifactList.textContent = '';
    if (!artifacts.length) {
      assistantMsg.artifactList.hidden = true;
      return;
    }

    for (const art of artifacts) {
      const card = document.createElement('div');
      card.className = 'artifact-card';

      const main = document.createElement('div');
      main.className = 'artifact-card-main';

      const iconWrap = document.createElement('div');
      iconWrap.className = `artifact-card-icon is-${art.language}`;
      iconWrap.appendChild(createArtifactIcon(art.language));

      const textWrap = document.createElement('div');
      textWrap.className = 'artifact-card-text';

      const titleEl = document.createElement('div');
      titleEl.className = 'artifact-card-title';
      titleEl.textContent = art.title;

      const subEl = document.createElement('div');
      subEl.className = 'artifact-card-meta';
      const langLabel = art.language === 'markdown' ? 'MD' : art.language.toUpperCase();
      subEl.textContent = `${langLabel} · ${art.lineCount} 行 · ${formatFileSize(art.sizeBytes)}`;

      textWrap.append(titleEl, subEl);
      main.append(iconWrap, textWrap);

      const actions = document.createElement('div');
      actions.className = 'artifact-card-actions';

      if (typeof onPreviewArtifact === 'function') {
        const previewBtn = document.createElement('button');
        previewBtn.type = 'button';
        previewBtn.className = 'artifact-card-btn artifact-preview-btn';
        previewBtn.textContent = '预览';
        previewBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          onPreviewArtifact({
            title: art.title,
            language: art.language,
            content: art.content
          });
        });
        main.setAttribute('role', 'button');
        main.setAttribute('tabindex', '0');
        main.style.cursor = 'pointer';
        const openArtifact = () => {
          onPreviewArtifact({
            title: art.title,
            language: art.language,
            content: art.content
          });
        };
        main.addEventListener('click', openArtifact);
        main.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openArtifact();
          }
        });
        actions.appendChild(previewBtn);
      }

      const downloadBtn = document.createElement('button');
      downloadBtn.type = 'button';
      downloadBtn.className = 'artifact-card-btn artifact-download-btn';
      downloadBtn.textContent = '下载';
      downloadBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        triggerArtifactDownload({
          title: art.title,
          language: art.language,
          content: art.content
        });
      });
      actions.appendChild(downloadBtn);

      card.append(main, actions);
      assistantMsg.artifactList.appendChild(card);
    }

    assistantMsg.artifactList.hidden = false;
  }

  function setApprovalCardResolved(entry, decision) {
    if (!entry || entry.resolved) return;
    entry.resolved = true;
    entry.cardEl.classList.remove('is-pending');
    entry.cardEl.classList.add('is-resolved', decision === 'deny' ? 'is-denied' : 'is-allowed');
    entry.statusEl.hidden = false;
    entry.statusEl.className = `approval-status-badge ${decision === 'deny' ? 'is-deny' : 'is-allow'}`;
    entry.statusEl.textContent = APPROVAL_DECISION_LABELS[decision] || '已处理';
    entry.actionsEl.hidden = true;
    for (const btn of entry.buttons) {
      btn.disabled = true;
    }
    if (entry.errorEl) {
      entry.errorEl.hidden = true;
      entry.errorEl.textContent = '';
    }
  }

  function resolveApprovalCard(requestId, decision) {
    const id = String(requestId || '');
    const entry = approvalCards.get(id);
    if (!entry) return false;
    setApprovalCardResolved(entry, decision);
    return true;
  }

  function expirePendingApprovalCards(label = '已过期') {
    for (const entry of approvalCards.values()) {
      if (!entry || entry.resolved) continue;
      entry.resolved = true;
      entry.cardEl.classList.remove('is-pending');
      entry.cardEl.classList.add('is-resolved', 'is-expired');
      entry.statusEl.hidden = false;
      entry.statusEl.className = 'approval-status-badge is-expired';
      entry.statusEl.textContent = label;
      entry.actionsEl.hidden = true;
      for (const btn of entry.buttons) {
        btn.disabled = true;
      }
      if (entry.errorEl) {
        entry.errorEl.hidden = true;
        entry.errorEl.textContent = '';
      }
    }
  }

  function appendApprovalCard(assistantMsg, data) {
    if (!assistantMsg?.cardsEl || !data) return null;
    const requestId = String(data.requestId || '');
    if (!requestId) return null;
    if (approvalCards.has(requestId)) return approvalCards.get(requestId);

    const cardEl = document.createElement('div');
    cardEl.className = 'inline-agent-card approval-card is-pending';
    cardEl.dataset.requestId = requestId;

    const head = document.createElement('div');
    head.className = 'inline-card-head';

    const titleGroup = document.createElement('div');
    titleGroup.className = 'inline-card-title-group';

    const riskKey = String(data.risk || 'shell').toLowerCase();
    const riskBadge = document.createElement('span');
    riskBadge.className = `approval-risk-badge risk-${riskKey}`;
    riskBadge.textContent = RISK_BADGE_LABELS[riskKey] || '操作';

    const toolNameEl = document.createElement('span');
    toolNameEl.className = 'approval-tool-name';
    toolNameEl.textContent = String(data.toolName || 'tool');

    titleGroup.append(riskBadge, toolNameEl);

    const statusEl = document.createElement('span');
    statusEl.className = 'approval-status-badge';
    statusEl.hidden = true;

    head.append(titleGroup, statusEl);
    cardEl.appendChild(head);

    if (data.reason) {
      const reasonEl = document.createElement('div');
      reasonEl.className = 'approval-reason';
      reasonEl.textContent = String(data.reason);
      cardEl.appendChild(reasonEl);
    }

    if (data.argsPreview) {
      const pre = document.createElement('pre');
      pre.className = 'approval-args-pre';
      pre.textContent = String(data.argsPreview);
      cardEl.appendChild(pre);
    }

    const errorEl = document.createElement('div');
    errorEl.className = 'inline-card-error';
    errorEl.hidden = true;
    cardEl.appendChild(errorEl);

    const actionsEl = document.createElement('div');
    actionsEl.className = 'approval-actions';

    const buttons = [];
    const entry = {
      requestId,
      cardEl,
      statusEl,
      actionsEl,
      errorEl,
      buttons,
      resolved: false
    };

    const specs = [
      { decision: 'allow', label: '允许一次', cls: 'inline-card-btn is-primary' },
      { decision: 'allow_session', label: '本会话允许', cls: 'inline-card-btn' },
      { decision: 'deny', label: '拒绝', cls: 'inline-card-btn is-danger' }
    ];

    const submitDecision = async (decision) => {
      if (entry.resolved) return;
      errorEl.hidden = true;
      errorEl.textContent = '';
      for (const b of buttons) b.disabled = true;
      try {
        if (typeof onResolveApproval === 'function') {
          await onResolveApproval(requestId, decision);
        }
        setApprovalCardResolved(entry, decision);
      } catch (err) {
        if (!entry.resolved) {
          for (const b of buttons) b.disabled = false;
          errorEl.textContent = `提交失败：${err?.message || '未知错误'}`;
          errorEl.hidden = false;
        }
      }
    };

    for (const spec of specs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = spec.cls;
      btn.textContent = spec.label;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        submitDecision(spec.decision);
      });
      buttons.push(btn);
      actionsEl.appendChild(btn);
    }

    cardEl.appendChild(actionsEl);
    assistantMsg.cardsEl.appendChild(cardEl);
    assistantMsg.cardsEl.hidden = false;
    assistantMsg.cardCount += 1;
    approvalCards.set(requestId, entry);
    scrollToBottom(false);
    return entry;
  }

  function upsertInlineDiffCard(assistantMsg, data) {
    if (!assistantMsg?.cardsEl || !data) return null;
    const relPath = String(data.relPath || 'file');
    const checkpointId = String(data.checkpointId || '');
    const key = `${checkpointId}:${relPath}`;

    let details = assistantMsg.diffCards.get(key);
    if (!details) {
      details = document.createElement('details');
      details.className = 'inline-agent-card inline-diff-card';
      details.dataset.relPath = relPath;
      if (checkpointId) details.dataset.checkpointId = checkpointId;
      assistantMsg.diffCards.set(key, details);
      assistantMsg.cardsEl.appendChild(details);
      assistantMsg.cardsEl.hidden = false;
      assistantMsg.cardCount += 1;
    } else {
      details.textContent = '';
    }

    const summary = document.createElement('summary');
    summary.className = 'inline-diff-summary';

    const actionRaw = String(data.action || 'modify').toLowerCase();
    const actionBadge = document.createElement('span');
    actionBadge.className = `inline-diff-action is-${actionRaw === 'create' ? 'create' : actionRaw === 'delete' ? 'delete' : 'modify'}`;
    actionBadge.textContent = DIFF_ACTION_LABELS[actionRaw] || '修改';

    const pathEl = document.createElement('span');
    pathEl.className = 'inline-diff-path';
    pathEl.textContent = relPath;
    pathEl.title = relPath;

    const statsEl = document.createElement('span');
    statsEl.className = 'inline-diff-stats tabular-nums';

    const addCount = Number(data.additions) || 0;
    const delCount = Number(data.deletions) || 0;
    if (data.skippedReason) {
      const skipBadge = document.createElement('span');
      skipBadge.className = 'inline-diff-skipped';
      skipBadge.textContent = SKIPPED_REASON_LABELS[data.skippedReason] || String(data.skippedReason);
      statsEl.appendChild(skipBadge);
    } else {
      const addSpan = document.createElement('span');
      addSpan.className = 'diff-stat-add';
      addSpan.textContent = `+${addCount}`;
      const delSpan = document.createElement('span');
      delSpan.className = 'diff-stat-del';
      delSpan.textContent = `-${delCount}`;
      statsEl.append(addSpan, delSpan);
    }

    const chevron = document.createElement('span');
    chevron.className = 'inline-diff-chevron';
    chevron.appendChild(createSvgIcon(['M9 18l6-6-6-6'], 12));

    summary.append(actionBadge, pathEl, statsEl, chevron);
    details.appendChild(summary);

    const body = document.createElement('div');
    body.className = 'inline-diff-body';
    if (data.skippedReason) {
      const note = document.createElement('div');
      note.className = 'inline-diff-note';
      note.textContent = `未生成文本差异：${SKIPPED_REASON_LABELS[data.skippedReason] || data.skippedReason}`;
      body.appendChild(note);
    } else if (data.unified) {
      const { metaLines, hunks } = splitUnifiedDiffBlocks(data.unified);
      if (!assistantMsg.revertedHunks.has(key)) {
        assistantMsg.revertedHunks.set(key, new Set());
      }
      const revertedSet = assistantMsg.revertedHunks.get(key);

      if (hunks.length > 0) {
        for (const line of metaLines) {
          if (line === '') continue;
          const lineEl = document.createElement('div');
          lineEl.className = `inline-diff-line ${parseUnifiedDiffLineClass(line)}`;
          lineEl.textContent = line;
          body.appendChild(lineEl);
        }

        const canRevertHunk = Boolean(checkpointId && relPath && typeof onRevertHunk === 'function');
        for (const hunk of hunks) {
          const hunkEl = document.createElement('div');
          hunkEl.className = 'inline-diff-hunk';

          const hunkHead = document.createElement('div');
          hunkHead.className = 'inline-diff-hunk-head';

          const hunkTitle = document.createElement('span');
          hunkTitle.className = 'inline-diff-hunk-title';
          hunkTitle.textContent = hunk.header;
          hunkTitle.title = hunk.header;
          hunkHead.appendChild(hunkTitle);

          const hunkLinesEl = document.createElement('div');
          const alreadyReverted = revertedSet.has(hunk.index);
          hunkLinesEl.className = `inline-diff-hunk-lines${alreadyReverted ? ' is-hunk-reverted' : ''}`;

          if (canRevertHunk) {
            const isCheckpointRolledBack = Boolean(checkpointBars.get(checkpointId)?.rolledBack);
            const hunkActions = document.createElement('div');
            hunkActions.className = 'inline-diff-hunk-actions';

            const revertBtn = document.createElement('button');
            revertBtn.type = 'button';
            revertBtn.className = `inline-diff-hunk-btn${alreadyReverted || isCheckpointRolledBack ? ' is-reverted' : ''}`;
            revertBtn.disabled = alreadyReverted || isCheckpointRolledBack;
            revertBtn.textContent = alreadyReverted ? '已撤销' : (isCheckpointRolledBack ? '已回滚' : '撤销此块');
            revertBtn.title = alreadyReverted
              ? '此代码块已撤销'
              : (isCheckpointRolledBack ? '所属快照已整轮回滚' : `仅撤销第 ${hunk.index + 1} 块修改`);

            const canApplyHunk = typeof onApplyHunk === 'function';
            let redoBtn = null;
            if (canApplyHunk) {
              redoBtn = document.createElement('button');
              redoBtn.type = 'button';
              redoBtn.className = 'inline-diff-hunk-redo-btn';
              redoBtn.textContent = '重做';
              redoBtn.title = `重新应用第 ${hunk.index + 1} 块修改`;
              redoBtn.hidden = !(alreadyReverted && !isCheckpointRolledBack);
              redoBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                if (!revertedSet.has(hunk.index) || checkpointBars.get(checkpointId)?.rolledBack) return;
                redoBtn.disabled = true;
                redoBtn.textContent = '重做中…';
                try {
                  await onApplyHunk({
                    checkpointId,
                    relPath,
                    hunkIndex: hunk.index
                  });
                  revertedSet.delete(hunk.index);
                  redoBtn.hidden = true;
                  redoBtn.disabled = false;
                  redoBtn.textContent = '重做';
                  revertBtn.disabled = false;
                  revertBtn.classList.remove('is-reverted');
                  revertBtn.textContent = '撤销此块';
                  revertBtn.title = `仅撤销第 ${hunk.index + 1} 块修改`;
                  hunkLinesEl.classList.remove('is-hunk-reverted');
                } catch {
                  if (revertedSet.has(hunk.index)) {
                    redoBtn.disabled = false;
                    redoBtn.textContent = '重做';
                  }
                }
              });
            }

            revertBtn.addEventListener('click', async (e) => {
              e.stopPropagation();
              if (revertedSet.has(hunk.index) || checkpointBars.get(checkpointId)?.rolledBack) return;
              revertBtn.disabled = true;
              revertBtn.textContent = '撤销中…';
              try {
                await onRevertHunk({
                  checkpointId,
                  relPath,
                  hunkIndex: hunk.index
                });
                revertedSet.add(hunk.index);
                revertBtn.classList.add('is-reverted');
                revertBtn.textContent = '已撤销';
                revertBtn.title = '此代码块已撤销';
                hunkLinesEl.classList.add('is-hunk-reverted');
                if (redoBtn && !checkpointBars.get(checkpointId)?.rolledBack) {
                  redoBtn.hidden = false;
                  redoBtn.disabled = false;
                  redoBtn.textContent = '重做';
                }
              } catch {
                if (!revertedSet.has(hunk.index)) {
                  revertBtn.disabled = false;
                  revertBtn.textContent = '撤销此块';
                }
              }
            });

            hunkActions.appendChild(revertBtn);
            if (redoBtn) hunkActions.appendChild(redoBtn);
            hunkHead.appendChild(hunkActions);
          }

          for (const line of hunk.lines) {
            const lineEl = document.createElement('div');
            lineEl.className = `inline-diff-line ${parseUnifiedDiffLineClass(line)}`;
            lineEl.textContent = line === '' ? ' ' : line;
            hunkLinesEl.appendChild(lineEl);
          }

          hunkEl.append(hunkHead, hunkLinesEl);
          body.appendChild(hunkEl);
        }
      } else {
        const lines = String(data.unified).split(/\r?\n/);
        for (const line of lines) {
          const lineEl = document.createElement('div');
          lineEl.className = `inline-diff-line ${parseUnifiedDiffLineClass(line)}`;
          lineEl.textContent = line === '' ? ' ' : line;
          body.appendChild(lineEl);
        }
      }

      if (data.truncated) {
        const truncNote = document.createElement('div');
        truncNote.className = 'inline-diff-note';
        truncNote.textContent = '（差异较长，已截断显示）';
        body.appendChild(truncNote);
      }
    } else {
      const note = document.createElement('div');
      note.className = 'inline-diff-note';
      note.textContent = '无文本变更内容';
      body.appendChild(note);
    }

    details.appendChild(body);
    scrollToBottom(false);
    return details;
  }

  function mountStatusNotice(targetMsg, el) {
    if (targetMsg?.cardsEl) {
      targetMsg.cardsEl.appendChild(el);
      targetMsg.cardsEl.hidden = false;
      targetMsg.cardCount += 1;
    } else if (messagesEl) {
      removeWelcomeScreen();
      messagesEl.appendChild(el);
    }
    scrollToBottom(false);
    return el;
  }

  function appendSimpleStatusNotice(targetMsg, { badge, detail = '', tone = 'info' }) {
    const notice = document.createElement('div');
    notice.className = `inline-status-notice tone-${tone}`;

    const row = document.createElement('div');
    row.className = 'inline-status-notice-row';

    const badgeEl = document.createElement('span');
    badgeEl.className = 'inline-status-notice-badge';
    badgeEl.textContent = badge;
    row.appendChild(badgeEl);

    if (detail) {
      const detailEl = document.createElement('span');
      detailEl.className = 'inline-status-notice-detail';
      detailEl.textContent = detail;
      detailEl.title = detail;
      row.appendChild(detailEl);
    }

    notice.appendChild(row);
    return mountStatusNotice(targetMsg, notice);
  }

  function appendAutoCompactNotice(targetMsg, data) {
    const parts = [];
    if (data?.source === 'llm') parts.push('LLM 摘要');
    else if (data?.source) parts.push(String(data.source));
    if (Number.isFinite(Number(data?.beforeTokens)) && Number.isFinite(Number(data?.afterTokens))) {
      parts.push(`${formatMetricNumber(data.beforeTokens)} → ${formatMetricNumber(data.afterTokens)} tok`);
    } else if (Number.isFinite(Number(data?.removedMessages)) && Number(data.removedMessages) > 0) {
      parts.push(`折叠 ${data.removedMessages} 条消息`);
    }
    if (data?.warning) parts.push(String(data.warning));
    return appendSimpleStatusNotice(targetMsg, {
      badge: '已自动摘要压缩',
      detail: parts.join(' · '),
      tone: 'info'
    });
  }

  function appendModelFallbackNotice(targetMsg, data) {
    const fromModel = data?.fromModel || data?.from || '';
    const toModel = data?.toModel || data?.to || data?.model || '';
    const parts = [];
    if (fromModel && toModel) parts.push(`${fromModel} → ${toModel}`);
    else if (toModel) parts.push(`→ ${toModel}`);
    if (data?.reason) parts.push(String(data.reason));
    return appendSimpleStatusNotice(targetMsg, {
      badge: '已切换备用模型',
      detail: parts.join(' · '),
      tone: 'warn'
    });
  }

  function appendHooksResultNotice(targetMsg, data) {
    const { results, passed, failed, total } = extractHookResultsSummary(data);
    if (total === 0 && !results.length) return null;
    const tone = failed > 0 ? 'err' : 'ok';
    const badge = `Hooks ${passed} 通过${failed > 0 ? ` · ${failed} 失败` : ''}`;
    const failedNames = results
      .filter((r) => r && r.ok === false)
      .map((r) => r.name || r.id || 'hook')
      .filter(Boolean);
    const detailText = failedNames.length > 0
      ? `失败：${failedNames.join(', ')}`
      : (results.length > 0 ? results.map((r) => r.name || r.id || 'hook').join(', ') : '');

    if (!results.length) {
      return appendSimpleStatusNotice(targetMsg, { badge, detail: detailText, tone });
    }

    const details = document.createElement('details');
    details.className = `inline-status-notice tone-${tone}`;

    const summary = document.createElement('summary');
    summary.className = 'inline-status-notice-summary';

    const badgeEl = document.createElement('span');
    badgeEl.className = 'inline-status-notice-badge';
    badgeEl.textContent = badge;
    summary.appendChild(badgeEl);

    if (detailText) {
      const detailEl = document.createElement('span');
      detailEl.className = 'inline-status-notice-detail';
      detailEl.textContent = detailText;
      detailEl.title = detailText;
      summary.appendChild(detailEl);
    }

    const body = document.createElement('div');
    body.className = 'inline-status-notice-body';
    for (const r of results) {
      if (!r) continue;
      const item = document.createElement('div');
      item.className = 'inline-hook-item';

      const head = document.createElement('div');
      head.className = 'inline-hook-item-head';

      const nameEl = document.createElement('span');
      nameEl.className = 'inline-hook-item-name';
      nameEl.textContent = `${r.ok === false ? '✕' : '✓'} ${r.name || r.id || 'hook'}`;

      const metaBits = [];
      if (r.exitCode !== null && r.exitCode !== undefined) metaBits.push(`exit ${r.exitCode}`);
      if (Number.isFinite(Number(r.durationMs))) metaBits.push(formatMetricDuration(r.durationMs));
      const metaEl = document.createElement('span');
      metaEl.className = 'inline-hook-item-meta';
      metaEl.textContent = metaBits.join(' · ');

      head.append(nameEl, metaEl);
      item.appendChild(head);

      const output = [r.stderr, r.stdout].map((s) => String(s || '').trim()).filter(Boolean).join('\n');
      if (output) {
        const pre = document.createElement('pre');
        pre.className = 'inline-hook-item-pre';
        pre.textContent = output.length > 1200 ? `${output.slice(0, 1200)}\n…` : output;
        item.appendChild(pre);
      }

      body.appendChild(item);
    }

    details.append(summary, body);
    return mountStatusNotice(targetMsg, details);
  }

  function disableInlineHunkButtonsForCheckpoint(checkpointId) {
    const id = String(checkpointId || '');
    if (!messagesEl || !id) return;
    for (const card of messagesEl.querySelectorAll('.inline-diff-card[data-checkpoint-id]')) {
      if (card.dataset.checkpointId !== id) continue;
      card.classList.add('is-rolled-back');
      for (const btn of card.querySelectorAll('.inline-diff-hunk-btn')) {
        btn.disabled = true;
        if (!btn.classList.contains('is-reverted')) {
          btn.classList.add('is-reverted');
          btn.textContent = '已回滚';
          btn.title = '所属快照已整轮回滚';
        }
      }
      for (const redoBtn of card.querySelectorAll('.inline-diff-hunk-redo-btn')) {
        redoBtn.hidden = true;
        redoBtn.disabled = true;
      }
    }
  }

  function setCheckpointBarRolledBack(entry) {
    if (!entry || entry.rolledBack) return;
    entry.rolledBack = true;
    clearCheckpointTimer(entry);
    entry.confirming = false;
    entry.barEl.classList.add('is-rolled-back');
    entry.btnEl.classList.remove('is-confirming');
    entry.btnEl.disabled = true;
    entry.btnEl.textContent = '已回滚';
    disableInlineHunkButtonsForCheckpoint(entry.checkpointId);
  }

  function markCheckpointRolledBack(checkpointId) {
    const id = String(checkpointId || '');
    const entry = checkpointBars.get(id);
    if (!entry) {
      disableInlineHunkButtonsForCheckpoint(id);
      return false;
    }
    setCheckpointBarRolledBack(entry);
    return true;
  }

  function renderCheckpointBar(assistantMsg, data) {
    if (!assistantMsg?.checkpointBarSlot || !data) return null;
    const checkpointId = String(data.checkpointId || data.id || '');
    if (!checkpointId) return null;

    const slot = assistantMsg.checkpointBarSlot;
    const existingBar = slot.querySelector('.checkpoint-bar[data-checkpoint-id]');
    if (existingBar) {
      const prevId = existingBar.dataset.checkpointId;
      const prevEntry = checkpointBars.get(prevId);
      if (prevEntry) {
        clearCheckpointTimer(prevEntry);
        if (prevId !== checkpointId) {
          checkpointBars.delete(prevId);
        }
      }
    }
    const sameIdEntry = checkpointBars.get(checkpointId);
    if (sameIdEntry) {
      clearCheckpointTimer(sameIdEntry);
    }
    slot.textContent = '';

    const barEl = document.createElement('div');
    barEl.className = 'checkpoint-bar';
    barEl.dataset.checkpointId = checkpointId;

    const info = document.createElement('div');
    info.className = 'checkpoint-bar-info';

    const iconWrap = document.createElement('span');
    iconWrap.className = 'checkpoint-bar-icon';
    iconWrap.appendChild(createSvgIcon(['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5'], 13));

    const fileCount = Number(data.fileCount) || 0;
    const totalAdd = Number(data.totalAdditions) || 0;
    const totalDel = Number(data.totalDeletions) || 0;

    const textEl = document.createElement('span');
    textEl.className = 'checkpoint-bar-text';
    textEl.textContent = `已修改 ${fileCount} 个文件`;

    const statsEl = document.createElement('span');
    statsEl.className = 'checkpoint-bar-stats tabular-nums';
    const addSpan = document.createElement('span');
    addSpan.className = 'diff-stat-add';
    addSpan.textContent = `+${totalAdd}`;
    const delSpan = document.createElement('span');
    delSpan.className = 'diff-stat-del';
    delSpan.textContent = `-${totalDel}`;
    statsEl.append('(', addSpan, ' ', delSpan, ')');

    info.append(iconWrap, textEl, statsEl);

    const btnEl = document.createElement('button');
    btnEl.type = 'button';
    btnEl.className = 'inline-card-btn checkpoint-rollback-btn';
    btnEl.textContent = '撤销本轮改动';

    const entry = {
      checkpointId,
      barEl,
      btnEl,
      confirming: false,
      rolledBack: false,
      confirmTimer: null
    };

    const resetConfirm = () => {
      if (entry.rolledBack) return;
      entry.confirming = false;
      if (entry.confirmTimer) {
        clearTimeout(entry.confirmTimer);
        entry.confirmTimer = null;
      }
      btnEl.classList.remove('is-confirming');
      btnEl.textContent = '撤销本轮改动';
    };

    btnEl.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (entry.rolledBack) return;
      if (!entry.confirming) {
        entry.confirming = true;
        btnEl.classList.add('is-confirming');
        btnEl.textContent = '确认回滚？';
        entry.confirmTimer = setTimeout(resetConfirm, 4000);
        return;
      }
      if (entry.confirmTimer) {
        clearTimeout(entry.confirmTimer);
        entry.confirmTimer = null;
      }
      entry.confirming = false;
      btnEl.disabled = true;
      btnEl.textContent = '回滚中…';
      try {
        if (typeof onRollbackCheckpoint === 'function') {
          await onRollbackCheckpoint(checkpointId);
        }
        setCheckpointBarRolledBack(entry);
      } catch {
        if (!entry.rolledBack) {
          btnEl.disabled = false;
          btnEl.classList.remove('is-confirming');
          btnEl.textContent = '撤销本轮改动';
        }
      }
    });

    barEl.append(info, btnEl);
    slot.appendChild(barEl);
    slot.hidden = false;
    assistantMsg.cardCount += 1;
    checkpointBars.set(checkpointId, entry);
    scrollToBottom(false);
    return entry;
  }

  function setPlanCardResolved(entry, status) {
    if (!entry) return;
    const normalized = status === 'approved' || status === 'approve' ? 'approved' : 'rejected';
    entry.status = normalized;
    entry.cardEl.classList.remove('is-pending', 'is-approved', 'is-rejected');
    entry.cardEl.classList.add(normalized === 'approved' ? 'is-approved' : 'is-rejected');
    entry.statusEl.className = `plan-status-badge is-${normalized}`;
    entry.statusEl.textContent = normalized === 'approved' ? '已批准' : '已退回';
    entry.actionsEl.hidden = true;
    for (const btn of entry.buttons) btn.disabled = true;
  }

  function markPlanResolved(planId, status) {
    const id = String(planId || '');
    const entry = planCards.get(id);
    if (!entry) return false;
    setPlanCardResolved(entry, status);
    return true;
  }

  function appendPlanCard(assistantMsg, plan) {
    if (!assistantMsg?.planList || !plan || typeof plan !== 'object') return null;
    const planId = String(plan.id || '');
    if (!planId) return null;
    if (planCards.has(planId)) return planCards.get(planId);

    const status = String(plan.status || 'pending').toLowerCase();
    const cardEl = document.createElement('div');
    cardEl.className = `inline-agent-card plan-card is-${status === 'approved' ? 'approved' : status === 'rejected' ? 'rejected' : 'pending'}`;
    cardEl.dataset.planId = planId;

    const head = document.createElement('div');
    head.className = 'inline-card-head';

    const titleGroup = document.createElement('div');
    titleGroup.className = 'inline-card-title-group';

    const tag = document.createElement('span');
    tag.className = 'plan-type-badge';
    tag.textContent = '计划';

    const titleEl = document.createElement('span');
    titleEl.className = 'plan-card-title';
    titleEl.textContent = String(plan.title || '执行计划');

    titleGroup.append(tag, titleEl);

    const statusEl = document.createElement('span');
    statusEl.className = `plan-status-badge is-${status}`;
    statusEl.textContent = status === 'approved' ? '已批准' : status === 'rejected' ? '已退回' : '待审批';

    head.append(titleGroup, statusEl);

    const bodyEl = document.createElement('div');
    bodyEl.className = 'plan-card-body';
    bodyEl.textContent = String(plan.content || '');

    const errorEl = document.createElement('div');
    errorEl.className = 'inline-card-error';
    errorEl.hidden = true;

    const actionsEl = document.createElement('div');
    actionsEl.className = 'plan-card-actions';
    actionsEl.hidden = status !== 'pending';

    const buttons = [];
    const entry = {
      planId,
      cardEl,
      statusEl,
      actionsEl,
      buttons,
      status
    };

    const submitPlanDecision = async (decision) => {
      if (entry.status !== 'pending') return;
      errorEl.hidden = true;
      errorEl.textContent = '';
      for (const b of buttons) b.disabled = true;
      try {
        if (typeof onResolvePlan === 'function') {
          await onResolvePlan(planId, decision, plan);
        }
        setPlanCardResolved(entry, decision === 'approve' ? 'approved' : 'rejected');
      } catch (err) {
        for (const b of buttons) b.disabled = false;
        errorEl.textContent = `操作失败：${err?.message || '未知错误'}`;
        errorEl.hidden = false;
      }
    };

    const approveBtn = document.createElement('button');
    approveBtn.type = 'button';
    approveBtn.className = 'inline-card-btn is-primary';
    approveBtn.textContent = '批准并执行';
    approveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      submitPlanDecision('approve');
    });

    const rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'inline-card-btn is-danger';
    rejectBtn.textContent = '退回修改';
    rejectBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      submitPlanDecision('reject');
    });

    buttons.push(approveBtn, rejectBtn);
    actionsEl.append(approveBtn, rejectBtn);

    cardEl.append(head, bodyEl, errorEl, actionsEl);
    assistantMsg.planList.appendChild(cardEl);
    assistantMsg.planList.hidden = false;
    assistantMsg.cardCount += 1;
    planCards.set(planId, entry);
    scrollToBottom(false);
    return entry;
  }

  function upsertSubagentCard(assistantMsg, data = {}, cardMap = null) {
    if (!assistantMsg?.cardsEl || !data) return null;
    const subagentId = String(data.subagentId || '').trim();
    if (!subagentId) return null;

    const map = cardMap || assistantMsg.subagentCards;
    let entry = map.get(subagentId) || assistantMsg.subagentCards.get(subagentId);

    if (!entry) {
      const cardEl = document.createElement('details');
      cardEl.className = 'subagent-card is-running';
      cardEl.dataset.subagentId = subagentId;

      const summaryEl = document.createElement('summary');
      summaryEl.className = 'subagent-card-summary';

      const dotEl = document.createElement('span');
      dotEl.className = 'subagent-card-dot';
      dotEl.setAttribute('aria-hidden', 'true');

      const statusEl = document.createElement('span');
      statusEl.className = 'subagent-card-status';
      statusEl.textContent = SUBAGENT_STATUS_LABELS.running;

      const taskEl = document.createElement('span');
      taskEl.className = 'subagent-card-task';

      const metaEl = document.createElement('span');
      metaEl.className = 'subagent-card-meta';

      const toolBadgeEl = document.createElement('span');
      toolBadgeEl.className = 'subagent-card-badge';

      const stageEl = document.createElement('span');
      stageEl.className = 'subagent-card-stage';

      const durationEl = document.createElement('span');
      durationEl.className = 'subagent-card-duration tabular-nums';

      let abortBtnEl = null;
      if (typeof onAbortSubagent === 'function') {
        abortBtnEl = document.createElement('button');
        abortBtnEl.type = 'button';
        abortBtnEl.className = 'subagent-abort-btn';
        abortBtnEl.textContent = '中止';
        abortBtnEl.title = '中止此子任务';
        abortBtnEl.addEventListener('click', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (abortBtnEl.disabled) return;
          abortBtnEl.disabled = true;
          abortBtnEl.textContent = '中止中…';
          try {
            await onAbortSubagent(subagentId);
          } catch {
            abortBtnEl.disabled = false;
            abortBtnEl.textContent = '中止';
          }
        });
      }

      const chevronEl = document.createElement('span');
      chevronEl.className = 'subagent-card-chevron';
      chevronEl.appendChild(createSvgIcon(['M9 18l6-6-6-6'], 12));

      if (abortBtnEl) {
        metaEl.append(stageEl, toolBadgeEl, durationEl, abortBtnEl, chevronEl);
      } else {
        metaEl.append(stageEl, toolBadgeEl, durationEl, chevronEl);
      }
      summaryEl.append(dotEl, statusEl, taskEl, metaEl);

      const bodyEl = document.createElement('div');
      bodyEl.className = 'subagent-card-body';

      const bodyMetaEl = document.createElement('div');
      bodyMetaEl.className = 'subagent-card-body-meta';
      bodyMetaEl.hidden = true;

      const summaryTextEl = document.createElement('div');
      summaryTextEl.className = 'subagent-card-summary-text';
      summaryTextEl.textContent = '等待子任务返回结果…';

      bodyEl.append(bodyMetaEl, summaryTextEl);
      cardEl.append(summaryEl, bodyEl);

      assistantMsg.cardsEl.appendChild(cardEl);
      assistantMsg.cardsEl.hidden = false;
      assistantMsg.cardCount += 1;

      entry = {
        subagentId,
        assistantMsg,
        cardEl,
        statusEl,
        taskEl,
        toolBadgeEl,
        stageEl,
        durationEl,
        abortBtnEl,
        bodyMetaEl,
        summaryTextEl,
        status: 'running',
        task: '',
        role: '',
        model: '',
        toolCount: 0,
        stageText: '',
        summary: '',
        startedPerf: performance.now(),
        durationMs: null
      };
      assistantMsg.subagentCards.set(subagentId, entry);
      if (map !== assistantMsg.subagentCards) {
        map.set(subagentId, entry);
      }
    } else {
      if (map && !map.has(subagentId)) map.set(subagentId, entry);
      if (!assistantMsg.subagentCards.has(subagentId)) assistantMsg.subagentCards.set(subagentId, entry);
    }

    if (typeof data.task === 'string' && data.task.trim()) {
      entry.task = data.task.trim();
    } else if (!entry.task) {
      entry.task = '子任务';
    }
    if (typeof data.role === 'string' && data.role.trim()) {
      entry.role = data.role.trim();
    }
    if (typeof data.model === 'string' && data.model.trim()) {
      entry.model = data.model.trim();
    }

    if (Number.isFinite(Number(data.toolCount)) && Number(data.toolCount) >= 0) {
      entry.toolCount = Math.max(0, Math.floor(Number(data.toolCount)));
    }

    if (data.status === 'running' || data.status === 'done' || data.status === 'aborted' || data.status === 'error') {
      entry.status = data.status;
    }

    if (typeof data.statusText === 'string' && data.statusText.trim()) {
      entry.stageText = data.statusText.trim();
    } else if (typeof data.toolName === 'string' && data.toolName.trim()) {
      entry.stageText = data.stage === 'tool_end'
        ? `${data.toolName} 完成`
        : data.toolName;
    } else if (typeof data.stage === 'string' && data.stage.trim()) {
      entry.stageText = data.stage === 'turn_start' ? '思考中…' : data.stage.trim();
    }

    if (Number.isFinite(Number(data.durationMs)) && data.durationMs !== null && Number(data.durationMs) >= 0) {
      entry.durationMs = Number(data.durationMs);
    } else if (entry.status !== 'running' && entry.durationMs === null && entry.startedPerf != null) {
      entry.durationMs = Math.max(0, performance.now() - entry.startedPerf);
    }

    if (typeof data.summary === 'string' && data.summary.trim()) {
      entry.summary = data.summary.trim();
    }

    entry.cardEl.className = `subagent-card is-${entry.status}`;
    entry.statusEl.textContent = SUBAGENT_STATUS_LABELS[entry.status] || entry.status;
    entry.taskEl.textContent = entry.task;
    entry.taskEl.title = entry.task;
    entry.toolBadgeEl.textContent = `工具 ${entry.toolCount} 次`;

    const visibleStage = entry.status === 'running' ? entry.stageText : '';
    entry.stageEl.textContent = visibleStage;
    entry.stageEl.title = visibleStage;
    entry.stageEl.hidden = !visibleStage;

    const durText = formatSubagentDuration(entry.durationMs);
    entry.durationEl.textContent = durText;
    entry.durationEl.hidden = !durText;
    if (entry.abortBtnEl) {
      entry.abortBtnEl.hidden = entry.status !== 'running';
    }

    const metaBits = [];
    if (entry.role) metaBits.push(`角色: ${entry.role}`);
    if (entry.model) metaBits.push(`模型: ${entry.model}`);
    if (entry.subagentId) metaBits.push(`ID: ${entry.subagentId}`);
    if (metaBits.length > 0) {
      entry.bodyMetaEl.textContent = metaBits.join(' · ');
      entry.bodyMetaEl.hidden = false;
    } else {
      entry.bodyMetaEl.hidden = true;
    }

    if (entry.summary) {
      entry.summaryTextEl.textContent = entry.summary;
    } else if (entry.status === 'running') {
      entry.summaryTextEl.textContent = entry.stageText || '子任务执行中…';
    } else if (entry.status === 'aborted') {
      entry.summaryTextEl.textContent = '子任务已中止。';
    } else if (entry.status === 'error') {
      entry.summaryTextEl.textContent = '子任务执行失败。';
    } else {
      entry.summaryTextEl.textContent = '暂无摘要内容。';
    }

    scrollToBottom(false);
    return entry;
  }

  function markRunningSubagentCardsStopped(cardMap, nextStatus = 'aborted') {
    if (!cardMap || typeof cardMap.values !== 'function') return;
    const status = nextStatus === 'error' ? 'error' : (nextStatus === 'done' ? 'done' : 'aborted');
    for (const entry of cardMap.values()) {
      if (!entry || entry.status !== 'running') continue;
      entry.status = status;
      if (entry.durationMs === null && entry.startedPerf != null) {
        entry.durationMs = Math.max(0, performance.now() - entry.startedPerf);
      }
      entry.cardEl.className = `subagent-card is-${status}`;
      entry.statusEl.textContent = SUBAGENT_STATUS_LABELS[status] || status;
      entry.stageEl.textContent = '';
      entry.stageEl.hidden = true;
      const durText = formatSubagentDuration(entry.durationMs);
      entry.durationEl.textContent = durText;
      entry.durationEl.hidden = !durText;
      if (entry.abortBtnEl) {
        entry.abortBtnEl.hidden = true;
      }
      if (!entry.summary) {
        entry.summaryTextEl.textContent = status === 'aborted'
          ? '子任务已中止。'
          : (status === 'error' ? '子任务执行失败。' : '子任务已完成。');
      }
    }
  }

  function addAssistantMessage(initialText = '正在思考…', { entryId = null, forceScroll = true } = {}) {
    if (!messagesEl) return null;
    removeWelcomeScreen();

    const node = document.createElement('div');
    node.className = 'message assistant';

    let rawMarkdown = '';
    const actions = createHoverActionBar({
      getText: () => rawMarkdown,
      entryId
    });
    node._qActions = actions;

    const body = document.createElement('div');
    body.className = 'assistant-body';

    const thinking = createThinkingBlock();
    const timeline = createToolTimeline();

    const cardsEl = document.createElement('div');
    cardsEl.className = 'assistant-inline-cards';
    cardsEl.hidden = true;

    const content = document.createElement('div');
    content.className = 'assistant-content';
    if (initialText) {
      content.textContent = initialText;
      if (initialText === '正在思考…' || initialText === '正在生成…') {
        content.classList.add('is-thinking');
      }
    }

    const planList = document.createElement('div');
    planList.className = 'assistant-plan-list';
    planList.hidden = true;

    const artifactList = document.createElement('div');
    artifactList.className = 'artifact-list';
    artifactList.hidden = true;

    const checkpointBarSlot = document.createElement('div');
    checkpointBarSlot.className = 'assistant-checkpoint-slot';
    checkpointBarSlot.hidden = true;

    const metricsEl = document.createElement('div');
    metricsEl.className = 'message-metrics';
    metricsEl.hidden = true;

    const footerRow = document.createElement('div');
    footerRow.className = 'message-footer-row';
    footerRow.appendChild(actions.el);

    body.append(
      thinking.wrapper,
      timeline.wrapper,
      cardsEl,
      content,
      planList,
      artifactList,
      checkpointBarSlot,
      metricsEl,
      footerRow
    );
    node.appendChild(body);
    messagesEl.appendChild(node);
    scrollToBottom(forceScroll);

    return {
      node,
      actions,
      footerRow,
      thinking,
      timeline,
      cardsEl,
      content,
      planList,
      artifactList,
      checkpointBarSlot,
      metricsEl,
      chips: new Map(),
      diffCards: new Map(),
      revertedHunks: new Map(),
      subagentCards: new Map(),
      cardCount: 0,
      getRawMarkdown: () => rawMarkdown,
      setRawMarkdown(text) {
        rawMarkdown = String(text ?? '');
      }
    };
  }

  function createStreamRenderer(assistantMsg) {
    const node = assistantMsg.content;
    let fullText = '';
    let displayedLen = 0;
    let running = false;
    let hasContent = false;
    let finalized = false;
    let committedHost = null;
    let tailHost = null;
    /** @type {string[]} */
    let committedSources = [];
    let lastTailSource = '';

    const ensureStreamHosts = () => {
      if (!committedHost || !tailHost || !node.contains(committedHost)) {
        node.textContent = '';
        committedHost = document.createElement('div');
        committedHost.className = 'md-stream-committed';
        tailHost = document.createElement('div');
        tailHost.className = 'md-stream-tail';
        node.append(committedHost, tailHost);
        committedSources = [];
        lastTailSource = '';
      }
    };

    const renderIncremental = (visibleText) => {
      ensureStreamHosts();
      const { committed, tail } = splitStableMarkdownBlocks(visibleText);
      // Sync already-committed prefix (only append newly finalized blocks without touching existing DOM!)
      let mismatchIdx = -1;
      for (let i = 0; i < committedSources.length; i += 1) {
        if (i >= committed.length || committedSources[i] !== committed[i]) {
          mismatchIdx = i;
          break;
        }
      }
      if (mismatchIdx >= 0) {
        while (committedHost.children.length > mismatchIdx) {
          committedHost.lastElementChild?.remove();
        }
        committedSources.length = mismatchIdx;
      }
      for (let i = committedSources.length; i < committed.length; i += 1) {
        const blockEl = document.createElement('div');
        blockEl.className = 'md-stream-block';
        blockEl.innerHTML = renderMarkdown(committed[i]);
        committedHost.appendChild(blockEl);
        committedSources.push(committed[i]);
      }
      if (tail !== lastTailSource) {
        tailHost.innerHTML = tail ? renderMarkdown(tail) : '';
        lastTailSource = tail;
      }
    };

    const renderNextFrame = () => {
      if (finalized) {
        running = false;
        return;
      }
      const remaining = fullText.length - displayedLen;
      if (remaining <= 0) {
        running = false;
        return;
      }
      if (!hasContent) {
        node.classList.remove('is-thinking', 'is-error');
        hasContent = true;
      }
      const step = remaining > 400 ? Math.ceil(remaining / 4) : remaining > 120 ? 32 : 14;
      displayedLen = Math.min(fullText.length, displayedLen + step);
      renderIncremental(fullText.slice(0, displayedLen));
      scrollToBottom(false);
      if (displayedLen < fullText.length) {
        requestAnimationFrame(renderNextFrame);
      } else {
        running = false;
      }
    };

    const commitMarkdown = () => {
      assistantMsg.setRawMarkdown(fullText);
      if (fullText) {
        node.classList.remove('is-thinking');
        if (committedHost && tailHost && node.contains(committedHost)) {
          renderIncremental(fullText);
        } else {
          node.innerHTML = renderMarkdown(fullText);
        }
        renderArtifactCards(assistantMsg, fullText);
      }
      scrollToBottom(false);
    };

    return {
      hasContent() {
        return hasContent || fullText.length > 0;
      },
      getText() {
        return fullText;
      },
      push(text) {
        const chunk = String(text ?? '');
        if (!chunk) return;
        finalized = false;
        fullText += chunk;
        assistantMsg.setRawMarkdown(fullText);
        if (!running) {
          running = true;
          requestAnimationFrame(renderNextFrame);
        }
      },
      setFallbackText(text) {
        if (!fullText && text) {
          fullText = String(text);
          displayedLen = fullText.length;
          hasContent = true;
          commitMarkdown();
        }
      },
      finish() {
        finalized = true;
        displayedLen = fullText.length;
        commitMarkdown();
      },
      flushNow() {
        finalized = true;
        displayedLen = fullText.length;
        commitMarkdown();
      }
    };
  }

  function syncLimitContinueButtons(disabled) {
    if (!messagesEl) return;
    for (const btn of messagesEl.querySelectorAll('.limit-continue-btn')) {
      if (btn.dataset.consumed === '1') {
        btn.disabled = true;
        continue;
      }
      btn.disabled = Boolean(disabled);
    }
  }

  function renderLimitContinueBar(assistantMsg, { limitReason = 'max_rounds' } = {}) {
    if (!assistantMsg?.metricsEl || !assistantMsg.node) return null;
    if (assistantMsg.node.querySelector('.limit-continue-bar')) return null;

    const isLoop = limitReason === 'loop_detected';
    const bar = document.createElement('div');
    bar.className = `limit-continue-bar${isLoop ? ' is-loop' : ''}`;

    const textEl = document.createElement('span');
    textEl.className = 'limit-continue-text';
    textEl.textContent = isLoop
      ? '检测到重复工具调用打转，已暂停总结'
      : '已达到单轮工具调用上限，已整理当前进度';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'limit-continue-btn';
    btn.textContent = '继续执行';
    btn.disabled = Boolean(activeStream);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (btn.disabled || btn.dataset.consumed === '1' || activeStream) return;
      btn.dataset.consumed = '1';
      btn.disabled = true;
      btn.textContent = '已继续';
      onContinueTurn?.();
    });

    bar.append(textEl, btn);
    assistantMsg.metricsEl.before(bar);
    scrollToBottom(false);
    return bar;
  }

  /**
   * Merge consecutive intermediate tool-only assistant turns (empty text, only tools/thinking)
   * into a single assistant display entry so multi-round tool executions show ONE compact
   * collapsed tool-timeline bar instead of repeating N stacked bubbles.
   * @param {Array<Record<string, any>>} items
   */
  function coalesceHistoryItems(items) {
    const out = [];
    let synthIdx = 0;
    const getToolsList = (item) => {
      if (Array.isArray(item?.tools) && item.tools.length) return item.tools;
      if (Array.isArray(item?.toolCalls) && item.toolCalls.length) return item.toolCalls;
      if (Array.isArray(item?.toolNames) && item.toolNames.length) {
        return item.toolNames.map((name) => {
          synthIdx += 1;
          return {
            toolCallId: `name-${synthIdx}-${name}`,
            toolName: name,
            isError: false
          };
        });
      }
      return [];
    };

    for (const rawItem of items) {
      if (!rawItem) continue;
      // Tool results are already attached onto their parent assistant entry's `tools` array
      // by formatSessionHistoryEntries and are not rendered as standalone chat bubbles.
      if (rawItem.role === 'toolResult') continue;

      const prev = out.length > 0 ? out[out.length - 1] : null;
      const prevIsEmptyToolAssistant =
        prev &&
        prev.role === 'assistant' &&
        !String(prev.content || '').trim() &&
        !prev.metrics?.limitReached;

      if (rawItem.role === 'assistant' && prevIsEmptyToolAssistant) {
        const prevTools = getToolsList(prev);
        const currTools = getToolsList(rawItem);
        const mergedTools = [...prevTools, ...currTools];
        const thinkingParts = [prev.thinking, rawItem.thinking]
          .map((t) => String(t || '').trim())
          .filter(Boolean);
        const prevRoundCount = Number(prev._coalescedToolRounds) || (prevTools.length > 0 ? 1 : 0);
        const nextRoundCount = prevRoundCount + (currTools.length > 0 ? 1 : 0);
        const rawCurrRounds = Number(rawItem.metrics?.toolRounds) || 0;
        const rawPrevRounds = Number(prev.metrics?.toolRounds) || 0;
        const resolvedToolRounds = Math.max(rawCurrRounds, rawPrevRounds, nextRoundCount);
        const baseMetrics = rawItem.metrics || prev.metrics;
        const mergedMetrics = baseMetrics
          ? {
              ...baseMetrics,
              ...(resolvedToolRounds > 0 ? { toolRounds: resolvedToolRounds } : {})
            }
          : (resolvedToolRounds > 0 ? { toolRounds: resolvedToolRounds } : undefined);
        out[out.length - 1] = {
          ...prev,
          ...rawItem,
          thinking: thinkingParts.join('\n\n'),
          tools: mergedTools,
          toolCalls: undefined,
          toolNames: undefined,
          metrics: mergedMetrics,
          usage: rawItem.usage || prev.usage,
          cacheHit: Boolean(rawItem.cacheHit || prev.cacheHit),
          _coalescedToolRounds: nextRoundCount
        };
        continue;
      }

      if (rawItem.role === 'assistant') {
        const initialTools = getToolsList(rawItem);
        out.push({
          ...rawItem,
          _coalescedToolRounds: initialTools.length > 0 ? 1 : 0
        });
      } else {
        out.push(rawItem);
      }
    }
    return out;
  }

  function renderHistory(history = []) {
    if (!messagesEl) return;
    if (!Array.isArray(history) || !history.length) {
      renderWelcome();
      return;
    }

    clear();
    const displayHistory = coalesceHistoryItems(history);
    for (const item of displayHistory) {
      if (!item) continue;
      const entryId = item.entryId || item.id || null;

      if (item.role === 'user') {
        addUserMessage(item.content, {
          queuedKind: item.queuedKind || null,
          entryId,
          parentId: item.parentId ?? null,
          attachments: item.attachments
        });
      } else if (item.role === 'assistant') {
        const msg = addAssistantMessage('', { entryId });
        if (item.thinking && String(item.thinking).trim()) {
          msg.thinking.setStatic(item.thinking, item.metrics?.thinkingMs ?? null);
        }
        const detailedTools = (Array.isArray(item.tools) && item.tools.length)
          ? item.tools
          : (Array.isArray(item.toolCalls) && item.toolCalls.length ? item.toolCalls : null);
        if (detailedTools) {
          for (let i = 0; i < detailedTools.length; i += 1) {
            const tc = detailedTools[i] || {};
            const toolName = tc.toolName || tc.name || 'tool';
            upsertToolChip(msg, {
              toolCallId: tc.toolCallId || tc.id || `hist-${i}-${toolName}`,
              toolName,
              status: tc.isError ? 'error' : 'done',
              args: tc.args ?? tc.arguments,
              result: tc.result,
              isError: Boolean(tc.isError),
              durationMs: tc.durationMs ?? null
            });
            if (toolName === 'spawn_subagent' && tc.details && typeof tc.details === 'object' && tc.details.subagentId) {
              const det = tc.details;
              const rawStatus = String(det.status || (tc.isError ? 'error' : 'done')).toLowerCase();
              const status = rawStatus === 'aborted'
                ? 'aborted'
                : (rawStatus === 'error' || tc.isError ? 'error' : 'done');
              const taskText = typeof tc.args?.task === 'string' && tc.args.task.trim()
                ? tc.args.task.trim()
                : (typeof det.task === 'string' && det.task.trim() ? det.task.trim() : '子任务');
              upsertSubagentCard(msg, {
                subagentId: det.subagentId,
                task: taskText,
                role: det.role,
                model: det.model,
                status,
                toolCount: det.toolCount ?? det.toolCalls ?? 0,
                durationMs: det.durationMs ?? tc.durationMs ?? null,
                summary: det.summary ?? (typeof tc.result === 'string' ? tc.result : ''),
                isError: status !== 'done'
              });
            }
          }
        } else if (Array.isArray(item.toolNames) && item.toolNames.length) {
          for (let i = 0; i < item.toolNames.length; i += 1) {
            upsertToolChip(msg, {
              toolCallId: `hist-${i}-${item.toolNames[i]}`,
              toolName: item.toolNames[i],
              status: 'done'
            });
          }
        }
        const mdText = String(item.content || '');
        msg.setRawMarkdown(mdText);
        msg.content.innerHTML = renderMarkdown(mdText);
        renderArtifactCards(msg, mdText);

        const inferredToolRounds = item.metrics?.toolRounds ??
          (detailedTools ? detailedTools.length : (Array.isArray(item.toolNames) ? item.toolNames.length : 0));
        if (item.metrics || item.usage || item.cacheHit || inferredToolRounds > 0) {
          renderMessageMetrics(msg.metricsEl, {
            backendMetrics: item.metrics,
            usage: item.usage,
            cacheHit: item.cacheHit,
            toolRounds: inferredToolRounds
          });
        }
        if (item.metrics?.limitReached) {
          renderLimitContinueBar(msg, {
            limitReason: item.metrics?.limitReason || 'max_rounds'
          });
        }
      } else if (
        item.role === 'compactionSummary' ||
        item.role === 'compaction' ||
        item.role === 'branch_summary' ||
        item.role === 'custom'
      ) {
        const label = (item.role === 'compactionSummary' || item.role === 'compaction')
          ? '上下文已压缩摘要'
          : (item.role === 'branch_summary' || item.customType === 'branch_summary' || !item.customType)
            ? '分支摘要'
            : `系统记录 (${item.customType})`;
        const summaryText = item.summary || item.content || '';
        if (summaryText) addSystemSummaryNote(label, summaryText);
      }
    }
    scrollToBottom(true);
    if (isFindBarOpen() && findInputEl?.value.trim()) {
      runChatFind(findInputEl.value, { scrollToFirst: false });
    }
  }

  function syncEntryIdsFromHistory(history = []) {
    if (!messagesEl || !Array.isArray(history) || !history.length) return;
    const displayHistory = coalesceHistoryItems(history);
    const userItems = displayHistory.filter((item) => item && item.role === 'user');
    const assistantItems = displayHistory.filter((item) => item && item.role === 'assistant');

    const userNodes = Array.from(messagesEl.querySelectorAll('.message.user'));
    const assistantNodes = Array.from(messagesEl.querySelectorAll('.message.assistant'));

    // Align from the tail backwards so freshly streamed messages receive exact persisted IDs.
    for (let uOff = 0; uOff < Math.min(userItems.length, userNodes.length); uOff += 1) {
      const item = userItems[userItems.length - 1 - uOff];
      const node = userNodes[userNodes.length - 1 - uOff];
      const id = item?.entryId || item?.id || null;
      if (id && node?._qActions) {
        node._qActions.setEntryId(id, item.parentId ?? null);
      }
    }
    for (let aOff = 0; aOff < Math.min(assistantItems.length, assistantNodes.length); aOff += 1) {
      const item = assistantItems[assistantItems.length - 1 - aOff];
      const node = assistantNodes[assistantNodes.length - 1 - aOff];
      const id = item?.entryId || item?.id || null;
      if (id && node?._qActions) {
        node._qActions.setEntryId(id, item.parentId ?? null);
      }
    }
  }

  function startStreamTurn(userText, optionsOrAttachments = {}) {
    clearFindHighlights();
    const opts = Array.isArray(optionsOrAttachments)
      ? { attachments: optionsOrAttachments }
      : (optionsOrAttachments || {});
    const { queuedKind = null, entryId = null, attachments = [] } = opts;
    const text = userText !== undefined && userText !== null ? String(userText) : '';
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;

    let initialUserNode = null;
    if (text.length > 0 || hasAttachments) {
      initialUserNode = addUserMessage(text, { queuedKind, entryId, attachments, forceScroll: true });
    }
    const now = performance.now();
    syncLimitContinueButtons(true);
    const assistantMsg = addAssistantMessage('正在思考…', { forceScroll: true });
    activeStream = {
      assistantMsg,
      initialUserNode,
      initialUserConsumed: !initialUserNode,
      renderer: createStreamRenderer(assistantMsg),
      sawAnyTextDelta: false,
      aborted: false,
      runStartAt: now,
      turnStartAt: now,
      turnFirstTokenAt: null,
      runFirstTokenAt: null,
      turnOutputChars: 0,
      runOutputChars: 0,
      runCacheHit: false,
      currentAssistantRenderedMetrics: false,
      lastToolRounds: 0,
      turnThinkingCheckpoint: 0,
      subagentCards: new Map(),
      ensureFreshAssistant() {
        if (this.renderer.getText().trim().length > 0) {
          this.assistantMsg.thinking.finalize();
          this.renderer.flushNow();
          this.assistantMsg = addAssistantMessage('正在思考…', { forceScroll: false });
          this.renderer = createStreamRenderer(this.assistantMsg);
          this.turnStartAt = performance.now();
          this.turnFirstTokenAt = null;
          this.turnOutputChars = 0;
          this.currentAssistantRenderedMetrics = false;
          this.turnThinkingCheckpoint = 0;
        }
      }
    };
    return activeStream;
  }

  function markRunningChipsStopped(assistantMsg, asError = false) {
    let changed = false;
    for (const chip of assistantMsg.chips.values()) {
      if (chip.status === 'running') {
        chip.status = asError ? 'error' : 'done';
        chip.isError = asError;
        chip.chipEl.className = `tool-chip status-${chip.status}`;
        chip.stateEl.textContent = asError ? '中断' : '完成';
        changed = true;
      }
    }
    if (changed) refreshToolTimelineSummary(assistantMsg);
  }

  function handleEvent(data) {
    if (!data || typeof data !== 'object') return;
    if (!activeStream) {
      if (
        data.type === 'message_start' ||
        data.type === 'message_update' ||
        data.type === 'tool_execution_start' ||
        data.type === 'subagent_start' ||
        data.type === 'subagent_progress' ||
        data.type === 'subagent_end' ||
        data.type === 'approval_required' ||
        data.type === 'file_diff' ||
        data.type === 'checkpoint_created' ||
        data.type === 'plan_submitted'
      ) {
        startStreamTurn('');
      } else if (data.type === 'approval_resolved') {
        resolveApprovalCard(data.requestId, data.decision);
        return;
      } else if (data.type === 'auto_compact') {
        appendAutoCompactNotice(null, data);
        return;
      } else if (data.type === 'model_fallback') {
        appendModelFallbackNotice(null, data);
        return;
      } else if (data.type === 'hooks_result') {
        appendHooksResultNotice(null, data);
        return;
      } else {
        return;
      }
    }

    const s = activeStream;
    switch (data.type) {
      case 'cache_hit':
        s.runCacheHit = true;
        break;
      case 'cache_miss':
      case 'agent_start':
      case 'turn_end':
      case 'agent_end':
        if (data.limitReached === true) {
          renderLimitContinueBar(s.assistantMsg, {
            limitReason: data.limitReason || 'max_rounds'
          });
        }
        break;
      case 'queue_update':
        break;
      case 'turn_start':
        s.turnStartAt = performance.now();
        s.turnFirstTokenAt = null;
        s.turnOutputChars = 0;
        break;
      case 'message_start':
        if (data.role === 'user') {
          const msgObj = data.message || {};
          const uId = data.entryId || msgObj.entryId || msgObj.id || null;
          if (!s.initialUserConsumed) {
            s.initialUserConsumed = true;
            if (uId && s.initialUserNode?._qActions) {
              s.initialUserNode._qActions.setEntryId(uId, msgObj.parentId ?? null);
            }
          } else {
            // Queued steering or follow-up user turn injected mid-stream
            const uText = typeof msgObj.content === 'string'
              ? msgObj.content
              : Array.isArray(msgObj.content)
                ? msgObj.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n')
                : '';
            const uAttachments = Array.isArray(msgObj.attachments) ? msgObj.attachments : [];
            const qKind = msgObj.queuedKind || msgObj.kind || 'steering';
            if (uText.trim() || uAttachments.length > 0) {
              s.assistantMsg.thinking.finalize();
              s.renderer.flushNow();
              markRunningChipsStopped(s.assistantMsg, false);
              if (
                !s.renderer.hasContent() &&
                !s.assistantMsg.thinking.text &&
                s.assistantMsg.chips.size === 0 &&
                !(s.assistantMsg.cardCount > 0) &&
                s.assistantMsg.node.parentNode
              ) {
                s.assistantMsg.node.remove();
              }
              addUserMessage(uText, {
                queuedKind: qKind,
                entryId: uId,
                parentId: msgObj.parentId ?? null,
                attachments: uAttachments,
                forceScroll: false
              });
              s.assistantMsg = addAssistantMessage('正在思考…', { forceScroll: false });
              s.renderer = createStreamRenderer(s.assistantMsg);
              s.turnStartAt = performance.now();
              s.turnFirstTokenAt = null;
              s.turnOutputChars = 0;
              s.currentAssistantRenderedMetrics = false;
              s.turnThinkingCheckpoint = 0;
            }
          }
          break;
        }
        if (data.role === 'assistant') {
          s.ensureFreshAssistant();
          s.turnThinkingCheckpoint = s.assistantMsg.thinking.text.length;
          const id = data.entryId || data.message?.entryId || data.message?.id;
          if (id) s.assistantMsg.actions.setEntryId(id);
        }
        break;
      case 'stream_retry':
        if (data.resetThinking) {
          s.assistantMsg.thinking.rollbackTo(s.turnThinkingCheckpoint);
        }
        break;
      case 'message_update': {
        const inner = data.assistantMessageEvent;
        if (inner?.type === 'thinking_delta' && inner.delta) {
          s.assistantMsg.thinking.append(inner.delta);
          if (!s.renderer.hasContent() && s.assistantMsg.content.classList.contains('is-thinking')) {
            s.assistantMsg.content.classList.remove('is-thinking');
            s.assistantMsg.content.textContent = '';
          }
          scrollToBottom(false);
          break;
        }
        const deltaText = (inner?.type === 'text_delta' && inner.delta)
          ? inner.delta
          : (data.delta || '');
        if (deltaText) {
          if (s.assistantMsg.thinking.isLive) {
            s.assistantMsg.thinking.finalize();
          }
          const now = performance.now();
          if (s.turnFirstTokenAt === null) s.turnFirstTokenAt = now;
          if (s.runFirstTokenAt === null) s.runFirstTokenAt = now;
          s.turnOutputChars += deltaText.length;
          s.runOutputChars += deltaText.length;
          s.sawAnyTextDelta = true;
          s.renderer.push(deltaText);
        }
        break;
      }
      case 'message_end':
        if (data.role === 'assistant') {
          const id = data.entryId || data.message?.entryId || data.message?.id;
          if (id) s.assistantMsg.actions.setEntryId(id);
          if (!s.assistantMsg.thinking.text && data.message?.thinking) {
            s.assistantMsg.thinking.setStatic(data.message.thinking, data.message?.metrics?.thinkingMs ?? null);
          } else if (s.assistantMsg.thinking.isLive) {
            s.assistantMsg.thinking.finalize(data.message?.metrics?.thinkingMs ?? null);
          }
          if (!s.renderer.hasContent() && data.message?.content) {
            const fallbackContent = String(data.message.content);
            s.turnOutputChars += fallbackContent.length;
            s.runOutputChars += fallbackContent.length;
            s.renderer.setFallbackText(fallbackContent);
          }
          if (s.renderer.hasContent()) {
            s.renderer.finish();
          }
          if (Number.isFinite(data.message?.metrics?.toolRounds)) {
            s.lastToolRounds = Math.max(s.lastToolRounds, data.message.metrics.toolRounds);
          }
          if (data.message?.metrics || data.message?.usage || s.turnOutputChars > 0) {
            const finishedAt = performance.now();
            renderMessageMetrics(s.assistantMsg.metricsEl, {
              backendMetrics: data.message?.metrics,
              usage: data.message?.usage,
              cacheHit: s.runCacheHit,
              toolRounds: data.message?.metrics?.toolRounds,
              clientTiming: {
                startedAt: s.turnStartAt,
                firstTokenAt: s.turnFirstTokenAt,
                finishedAt,
                outputChars: s.turnOutputChars
              }
            });
            s.currentAssistantRenderedMetrics = true;
            scrollToBottom(false);
          }
        }
        break;
      case 'tool_execution_start':
        if (!s.renderer.hasContent() && s.assistantMsg.content.classList.contains('is-thinking')) {
          s.assistantMsg.content.classList.remove('is-thinking');
          s.assistantMsg.content.textContent = '';
        }
        upsertToolChip(s.assistantMsg, {
          toolCallId: data.toolCallId,
          toolName: data.toolName,
          status: 'running',
          args: data.args
        });
        break;
      case 'tool_execution_update':
        upsertToolChip(s.assistantMsg, {
          toolCallId: data.toolCallId,
          toolName: data.toolName,
          status: 'running',
          partialResult: data.partialResult
        });
        break;
      case 'tool_execution_end':
        upsertToolChip(s.assistantMsg, {
          toolCallId: data.toolCallId,
          toolName: data.toolName,
          status: data.isError ? 'error' : 'done',
          result: data.result ?? data.details,
          isError: Boolean(data.isError),
          durationMs: data.durationMs ?? null
        });
        break;
      case 'subagent_start':
        upsertSubagentCard(
          s.assistantMsg,
          {
            subagentId: data.subagentId,
            task: data.task,
            role: data.role,
            model: data.model,
            status: 'running',
            toolCount: 0,
            statusText: '启动中…'
          },
          s.subagentCards
        );
        break;
      case 'subagent_progress':
        upsertSubagentCard(
          s.assistantMsg,
          {
            subagentId: data.subagentId,
            stage: data.stage,
            toolName: data.toolName,
            toolCount: data.toolCount,
            statusText: data.statusText,
            status: 'running'
          },
          s.subagentCards
        );
        break;
      case 'subagent_end': {
        const rawStatus = String(data.status || (data.isError ? 'error' : 'done')).toLowerCase();
        const status = rawStatus === 'aborted'
          ? 'aborted'
          : (rawStatus === 'error' || data.isError ? 'error' : 'done');
        upsertSubagentCard(
          s.assistantMsg,
          {
            subagentId: data.subagentId,
            status,
            durationMs: data.durationMs,
            toolCount: data.toolCount,
            summary: data.summary,
            isError: Boolean(data.isError)
          },
          s.subagentCards
        );
        break;
      }
      case 'done': {
        const finishedAt = performance.now();
        const id = data.entryId || data.leafId;
        if (id) s.assistantMsg.actions.setEntryId(id);

        if (!s.sawAnyTextDelta && !s.renderer.hasContent() && data.answer) {
          const fallbackAnswer = String(data.answer);
          if (s.runFirstTokenAt === null) s.runFirstTokenAt = finishedAt;
          s.runOutputChars += fallbackAnswer.length;
          s.renderer.setFallbackText(fallbackAnswer);
        } else {
          s.renderer.finish();
        }

        markRunningChipsStopped(s.assistantMsg, false);
        markRunningSubagentCardsStopped(s.subagentCards, data.aborted ? 'aborted' : 'done');
        if (s.assistantMsg.thinking.isLive) {
          s.assistantMsg.thinking.finalize(data.metrics?.thinkingMs ?? null);
        }

        if (
          !data.aborted &&
          (s.renderer.hasContent() || s.currentAssistantRenderedMetrics || data.metrics || data.usage || data.cacheHit)
        ) {
          renderMessageMetrics(s.assistantMsg.metricsEl, {
            backendMetrics: data.metrics,
            usage: data.usage,
            cacheHit: Boolean(data.cacheHit || s.runCacheHit),
            toolRounds: data.toolRounds,
            clientTiming: {
              startedAt: s.runStartAt,
              firstTokenAt: s.runFirstTokenAt,
              finishedAt,
              outputChars: s.runOutputChars
            }
          });
          scrollToBottom(false);
        }

        if (data.aborted) {
          s.aborted = true;
          s.assistantMsg.content.classList.remove('is-thinking');
          if (!s.renderer.hasContent() && s.assistantMsg.content.textContent === '正在思考…') {
            s.assistantMsg.content.textContent = '已停止生成';
          }
        } else if (!s.renderer.hasContent() && s.assistantMsg.content.classList.contains('is-thinking')) {
          s.assistantMsg.content.classList.remove('is-thinking');
          s.assistantMsg.content.textContent = '';
        }
        if (data.limitReached === true) {
          renderLimitContinueBar(s.assistantMsg, {
            limitReason: data.limitReason || 'max_rounds'
          });
        }
        break;
      }
      case 'approval_required':
        if (!s.renderer.hasContent() && s.assistantMsg.content.classList.contains('is-thinking')) {
          s.assistantMsg.content.classList.remove('is-thinking');
          s.assistantMsg.content.textContent = '';
        }
        appendApprovalCard(s.assistantMsg, data);
        break;
      case 'approval_resolved':
        resolveApprovalCard(data.requestId, data.decision);
        break;
      case 'file_diff':
        upsertInlineDiffCard(s.assistantMsg, data);
        break;
      case 'checkpoint_created':
        renderCheckpointBar(s.assistantMsg, data);
        break;
      case 'plan_submitted':
        if (!s.renderer.hasContent() && s.assistantMsg.content.classList.contains('is-thinking')) {
          s.assistantMsg.content.classList.remove('is-thinking');
          s.assistantMsg.content.textContent = '';
        }
        appendPlanCard(s.assistantMsg, data.plan || data);
        break;
      case 'todo_update':
        break;
      case 'auto_compact':
        appendAutoCompactNotice(s.assistantMsg, data);
        break;
      case 'model_fallback':
        appendModelFallbackNotice(s.assistantMsg, data);
        break;
      case 'loop_warning': {
        const countSuffix = Number.isFinite(Number(data.count)) && Number(data.count) > 0
          ? ` ×${Number(data.count)}`
          : '';
        const toolPart = data.toolName ? `（${data.toolName}${countSuffix}）` : '';
        const detail = data.message
          ? String(data.message)
          : `检测到重复调用/连续失败${toolPart}，已提示模型切换策略…`;
        appendSimpleStatusNotice(s.assistantMsg, {
          badge: '循环防护提示',
          detail,
          tone: 'warn'
        });
        break;
      }
      case 'hooks_result':
        appendHooksResultNotice(s.assistantMsg, data);
        break;
      case 'error': {
        const finishedAt = performance.now();
        const errDurationMs = Number.isFinite(data.durationMs)
          ? data.durationMs
          : (Number.isFinite(data.metrics?.durationMs)
            ? data.metrics.durationMs
            : Math.max(0, finishedAt - s.runStartAt));
        const errToolRounds = Number.isFinite(data.toolRounds)
          ? data.toolRounds
          : (Number.isFinite(data.metrics?.toolRounds)
            ? data.metrics.toolRounds
            : s.lastToolRounds);
        const hasExplicitMetrics = Boolean(data.metrics);
        const shouldRenderMetrics =
          Number.isFinite(data.durationMs) ||
          Number.isFinite(data.toolRounds) ||
          hasExplicitMetrics ||
          Boolean(data.usage) ||
          s.currentAssistantRenderedMetrics ||
          errToolRounds > 0;

        if (shouldRenderMetrics) {
          const baseMetrics = hasExplicitMetrics
            ? {
                ...data.metrics,
                ...(Number.isFinite(data.durationMs) ? { durationMs: data.durationMs } : {}),
                ...(Number.isFinite(data.toolRounds) ? { toolRounds: data.toolRounds } : {})
              }
            : {
                durationMs: errDurationMs,
                toolRounds: errToolRounds
              };
          renderMessageMetrics(s.assistantMsg.metricsEl, {
            backendMetrics: baseMetrics,
            usage: data.usage || undefined,
            cacheHit: Boolean(data.cacheHit || s.runCacheHit),
            toolRounds: errToolRounds,
            clientTiming: {
              startedAt: s.runStartAt,
              firstTokenAt: s.runFirstTokenAt,
              finishedAt,
              outputChars: (hasExplicitMetrics || data.usage) ? s.runOutputChars : 0
            }
          });
          s.currentAssistantRenderedMetrics = true;
        }
        setError(data.message || (data.limitReached ? '已达到工具调用轮数上限' : '服务端错误'), {
          limitReached: Boolean(data.limitReached)
        });
        if (data.limitReached === true) {
          renderLimitContinueBar(s.assistantMsg, {
            limitReason: data.limitReason || 'max_rounds'
          });
        }
        break;
      }

      // 兼容旧版 SSE 事件格式
      case 'token': {
        const now = performance.now();
        if (s.turnFirstTokenAt === null) s.turnFirstTokenAt = now;
        if (s.runFirstTokenAt === null) s.runFirstTokenAt = now;
        const chunk = String(data.text ?? '');
        s.turnOutputChars += chunk.length;
        s.runOutputChars += chunk.length;
        s.sawAnyTextDelta = true;
        s.renderer.push(chunk);
        break;
      }
      case 'status':
        if (data.status === 'tool_start') {
          upsertToolChip(s.assistantMsg, { toolName: data.name, status: 'running' });
        } else if (data.status === 'tool_end') {
          upsertToolChip(s.assistantMsg, { toolName: data.name, status: 'done' });
        } else if (data.status === 'cache_hit') {
          s.runCacheHit = true;
        }
        break;
      default:
        break;
    }
  }

  function setError(errorMessage, { limitReached = false } = {}) {
    const text = String(errorMessage || '请求失败');
    if (!activeStream) {
      const msg = addAssistantMessage('');
      if (msg) {
        msg.content.classList.add('is-error');
        msg.content.textContent = `请求失败：${text}`;
        if (limitReached) {
          const hint = document.createElement('div');
          hint.className = 'message-error-note';
          hint.textContent = '已达到单轮工具调用上限，可回复“继续”从当前进度续跑。';
          msg.content.after(hint);
        } else if (!msg.node.querySelector('.recovery-card')) {
          const recoveryCard = buildErrorRecoveryCard(text, { onAction: onRecoveryAction });
          if (recoveryCard) {
            msg.metricsEl.before(recoveryCard);
          }
        }
      }
      return;
    }
    const { assistantMsg, renderer } = activeStream;
    renderer.flushNow();
    assistantMsg.thinking.finalize();
    assistantMsg.content.classList.remove('is-thinking');
    markRunningChipsStopped(assistantMsg, true);
    markRunningSubagentCardsStopped(activeStream.subagentCards, 'error');

    if (!renderer.hasContent()) {
      assistantMsg.content.classList.add('is-error');
      assistantMsg.content.textContent = `请求失败：${text}`;
    } else {
      const note = document.createElement('div');
      note.className = 'message-error-note';
      note.textContent = `出错：${text}`;
      assistantMsg.content.after(note);
    }
    if (!limitReached && typeof onRetryLastTurn === 'function' && !assistantMsg.node.querySelector('.message-retry-bar')) {
      const retryBar = document.createElement('div');
      retryBar.className = 'message-retry-bar';
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'ghost-button small-button message-retry-btn';
      retryBtn.textContent = '重试';
      retryBtn.title = '重新发送上一条消息';
      retryBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (retryBtn.disabled) return;
        retryBtn.disabled = true;
        retryBtn.textContent = '重试中…';
        onRetryLastTurn();
      });
      retryBar.appendChild(retryBtn);
      assistantMsg.metricsEl.before(retryBar);
    }
    if (!limitReached && !assistantMsg.node.querySelector('.recovery-card')) {
      const recoveryCard = buildErrorRecoveryCard(text, { onAction: onRecoveryAction });
      if (recoveryCard) {
        assistantMsg.metricsEl.before(recoveryCard);
      }
    }
    if (limitReached) {
      const hint = document.createElement('div');
      hint.className = 'message-error-note';
      hint.textContent = '已达到单轮工具调用上限，可回复“继续”从当前进度续跑。';
      const anchor = assistantMsg.content.parentElement?.querySelector('.message-error-note') || assistantMsg.content;
      anchor.after(hint);
    }
    scrollToBottom(false);
  }

  function finishStream({ aborted = false, message = '' } = {}) {
    if (!activeStream) return;
    const s = activeStream;
    activeStream = null;

    const isAborted = Boolean(aborted || s.aborted);
    const { assistantMsg, renderer } = s;

    assistantMsg.content.classList.remove('is-thinking');
    assistantMsg.thinking.finalize();
    markRunningChipsStopped(assistantMsg, isAborted);
    markRunningSubagentCardsStopped(s.subagentCards, isAborted ? 'aborted' : 'done');
    expirePendingApprovalCards(isAborted ? '已中断' : '已过期');
    syncLimitContinueButtons(false);

    if (isAborted) {
      if (!renderer.hasContent() && assistantMsg.content.textContent === '正在思考…') {
        assistantMsg.content.textContent = message || '已停止生成';
      } else {
        renderer.flushNow();
      }
    } else {
      renderer.flushNow();
      if (
        !renderer.hasContent() &&
        !assistantMsg.thinking.text &&
        assistantMsg.chips.size === 0 &&
        !(assistantMsg.cardCount > 0) &&
        !assistantMsg.content.textContent.trim() &&
        assistantMsg.node.parentNode
      ) {
        assistantMsg.node.remove();
      }
    }
    scrollToBottom(false);
  }

  function hydratePendingCards({ latestPlan = null, pendingApprovals = [] } = {}) {
    const planToMount =
      latestPlan &&
      typeof latestPlan === 'object' &&
      String(latestPlan.status || '').toLowerCase() === 'pending' &&
      latestPlan.id &&
      !planCards.has(String(latestPlan.id))
        ? latestPlan
        : null;
    const approvalsToMount = Array.isArray(pendingApprovals)
      ? pendingApprovals.filter(
          (a) => a && typeof a === 'object' && a.requestId && !approvalCards.has(String(a.requestId))
        )
      : [];
    if (!planToMount && !approvalsToMount.length) return;
    const msg = addAssistantMessage('');
    if (!msg) return;
    for (const approval of approvalsToMount) {
      appendApprovalCard(msg, approval);
    }
    if (planToMount) {
      appendPlanCard(msg, planToMount);
    }
  }

  return {
    renderWelcome,
    renderHistory,
    syncEntryIdsFromHistory,
    startStreamTurn,
    handleEvent,
    finishStream,
    setError,
    clear,
    scrollToBottom,
    openLightbox,
    closeLightbox,
    openFindBar,
    closeFindBar,
    isFindBarOpen,
    resolveApprovalCard,
    markCheckpointRolledBack,
    markPlanResolved,
    hydratePendingCards
  };
}
