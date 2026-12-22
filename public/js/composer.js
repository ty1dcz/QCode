// Pi Desktop Workbench v2 Composer module:
// Auto-growing textarea, IME safety, prompt history recall, slash-command & @file
// autocomplete popovers, removable context chips, Steer/Follow-up/Stop controls,
// queue badge, and status/runtime footer updates.

import { getWorkspaceTree, listCsDemos, searchWorkspace, uploadCsDemo, uploadFile } from './api.js';
import { getState, showToast, subscribe } from './state.js';

const MAX_TEXTAREA_HEIGHT = 200;
const MIN_TEXTAREA_HEIGHT = 24;
const PROMPT_HISTORY_KEY = 'js-agent-prompt-history';
const MAX_PROMPT_HISTORY = 50;
const TREE_CACHE_TTL_MS = 15000;
const MENTION_DEBOUNCE_MS = 120;
const MAX_AUTOCOMPLETE_ITEMS = 14;
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_DEMO_ATTACHMENT_BYTES = 1024 * 1024 * 1024;

const SVG_NS = 'http://www.w3.org/2000/svg';

export const SLASH_COMMANDS = Object.freeze([
  { name: 'new', label: '/new', title: '新建对话', desc: '开始一个新的会话' },
  { name: 'compact', label: '/compact', title: '压缩上下文', desc: '压缩早期消息并保留最近对话' },
  { name: 'clear', label: '/clear', title: '清空对话', desc: '重置当前会话记录' },
  { name: 'tree', label: '/tree', title: '会话树', desc: '打开会话树与分支管理' },
  { name: 'stats', label: '/stats', title: '遥测统计', desc: '查看 TTFT / TPS / 缓存命中仪表盘' },
  { name: 'git', label: '/git', title: 'Git 变更', desc: '打开 Git 状态与差异面板' },
  { name: 'files', label: '/files', title: '文件浏览', desc: '打开工作区文件资源管理器' },
  { name: 'tools', label: '/tools', title: '工具列表', desc: '查看已启用的工具与工具包' },
  { name: 'skills', label: '/skills', title: '技能与上下文', desc: '浏览 SKILL.md 与 AGENTS.md' },
  { name: 'terminal', label: '/terminal', title: '终端抽屉', desc: '切换底部集成终端' },
  { name: 'settings', label: '/settings', title: '设置', desc: '打开运行状态、主题与快捷键设置' },
  { name: 'help', label: '/help', title: '帮助', desc: '显示可用命令与快捷键说明' },
]);

const SLASH_COMMAND_SET = new Set(SLASH_COMMANDS.map((cmd) => cmd.name));

function createSvgIcon(paths, size = 13) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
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

function normalizeRelPath(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

function getBaseName(relPath) {
  const normalized = normalizeRelPath(relPath);
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function formatBytes(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size <= 0) return '0 B';
  if (size < 1024) return `${Math.round(size)} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10240 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function getFileExtension(name) {
  const base = getBaseName(name);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return 'FILE';
  return base.slice(dot + 1).toUpperCase().slice(0, 6);
}

function isSafePreviewSrc(src) {
  const s = String(src || '');
  return (
    s.startsWith('/api/uploads/') ||
    s.startsWith('blob:') ||
    s.startsWith('data:image/') ||
    s.startsWith('http://') ||
    s.startsWith('https://')
  );
}

function mimeToExt(mimeType) {
  const m = String(mimeType || '').toLowerCase().split(';')[0].trim();
  if (m === 'image/jpeg' || m === 'image/jpg') return 'jpg';
  if (m === 'image/webp') return 'webp';
  if (m === 'image/gif') return 'gif';
  if (m === 'image/svg+xml') return 'svg';
  return 'png';
}

function isCsDemoFile(file) {
  return Boolean(file && typeof file.name === 'string' && /\.dem$/i.test(file.name.trim()));
}

function normalizePastedFile(file) {
  if (!file) return null;
  if (file.name && file.name.trim()) return file;
  const isImage = typeof file.type === 'string' && file.type.toLowerCase().startsWith('image/');
  if (isImage) {
    const ext = mimeToExt(file.type);
    const stampedName = `pasted-image-${Date.now()}.${ext}`;
    try {
      return new File([file], stampedName, { type: file.type || `image/${ext}` });
    } catch {
      return file;
    }
  }
  const stampedName = `pasted-file-${Date.now()}`;
  try {
    return new File([file], stampedName, { type: file.type || 'application/octet-stream' });
  } catch {
    return file;
  }
}

function hasDraggedFiles(event) {
  const dt = event?.dataTransfer;
  if (!dt) return false;
  if (dt.types && Array.from(dt.types).includes('Files')) return true;
  if (dt.items && Array.from(dt.items).some((item) => item.kind === 'file')) return true;
  return false;
}

function loadPromptHistory() {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(PROMPT_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item) => typeof item === 'string' && item.trim()).slice(-MAX_PROMPT_HISTORY)
      : [];
  } catch {
    return [];
  }
}

function savePromptHistory(history) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(PROMPT_HISTORY_KEY, JSON.stringify(history.slice(-MAX_PROMPT_HISTORY)));
  } catch {
    // Ignore quota or restricted storage errors.
  }
}

function parseSlashTrigger(value, caretPos) {
  if (!value.startsWith('/')) return null;
  const beforeCaret = value.slice(0, caretPos);
  if (/\s/.test(beforeCaret)) return null;
  return {
    type: 'slash',
    query: beforeCaret.slice(1).toLowerCase(),
    start: 0,
    end: caretPos,
  };
}

function parseMentionTrigger(value, caretPos) {
  const beforeCaret = value.slice(0, caretPos);
  const match = /(^|\s)@([^\s@]*)$/.exec(beforeCaret);
  if (!match) return null;
  const query = match[2] || '';
  const start = caretPos - query.length - 1;
  return {
    type: 'mention',
    query,
    start,
    end: caretPos,
  };
}

function filterSlashCommands(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return SLASH_COMMANDS.slice();

  const prefixMatches = [];
  const otherMatches = [];
  for (const cmd of SLASH_COMMANDS) {
    const nameMatch = cmd.name.toLowerCase();
    const titleMatch = cmd.title.toLowerCase();
    const descMatch = cmd.desc.toLowerCase();
    if (nameMatch.startsWith(q)) {
      prefixMatches.push(cmd);
    } else if (nameMatch.includes(q) || titleMatch.includes(q) || descMatch.includes(q)) {
      otherMatches.push(cmd);
    }
  }
  return [...prefixMatches, ...otherMatches];
}

function flattenTreeEntries(entries, out = []) {
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    if (!entry || !entry.path) continue;
    const relPath = normalizeRelPath(entry.path);
    if (!relPath) continue;
    out.push({
      path: relPath,
      name: entry.name || getBaseName(relPath),
      type: entry.type === 'dir' ? 'dir' : 'file',
      ext: entry.ext || '',
      line: null,
      snippet: '',
    });
    if (Array.isArray(entry.children) && entry.children.length) {
      flattenTreeEntries(entry.children, out);
    }
  }
  return out;
}

function scoreFileCandidate(item, lowerQuery) {
  if (!lowerQuery) return item.type === 'file' ? 2 : 3;
  const p = item.path.toLowerCase();
  const n = item.name.toLowerCase();
  if (n === lowerQuery) return 0;
  if (n.startsWith(lowerQuery)) return 1;
  if (p.startsWith(lowerQuery)) return 2;
  if (n.includes(lowerQuery)) return 3;
  if (p.includes(lowerQuery)) return 4;
  return 5;
}

/**
 * Parse a leading slash command invocation such as `/compact 20` or `/help`.
 * @param {string} rawText
 */
function parseSlashCommandInvocation(rawText) {
  const trimmed = String(rawText ?? '').trim();
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const name = match[1].toLowerCase();
  const args = (match[2] || '').trim();
  return { name, args, raw: trimmed };
}

/**
 * Initialize the Pi Desktop Composer.
 * @param {{
 *   onSend?: (text: string, attachments?: any[]) => any,
 *   onSteer?: (text: string, attachments?: any[]) => any,
 *   onFollowUp?: (text: string, attachments?: any[]) => any,
 *   onAbort?: () => any,
 *   onSlashCommand?: (command: string, args: string, rawText: string) => any,
 * }} [options]
 */
export function initComposer(options = {}) {
  const { onSend, onQueue, onSwitchQueueMode, onSteer, onFollowUp, onAbort, onSlashCommand, onDemoReady } = options;

  const form = document.getElementById('chat-form');
  const input = document.getElementById('input');
  const sendButton = document.getElementById('send-button');
  const stopButton = document.getElementById('stop-button');
  const attachButton = document.getElementById('attach-button');
  const fileInput = document.getElementById('file-input');
  const attachmentTray = document.getElementById('attachment-tray');
  const queueBadge = document.getElementById('queue-badge');
  const autocompleteMenu = document.getElementById('autocomplete-menu');
  const contextChips = document.getElementById('context-chips');
  const statusEl = document.getElementById('status');
  const runtimeInfoEl = document.getElementById('runtime-info');
  const composerWrap = document.querySelector('.composer-wrap');
  let lastQueuedMode = null;
  const centerStage = document.querySelector('.center-stage');

  let isStreaming = Boolean(getState('isStreaming'));
  let queueCounts = getState('queueCounts') || { steering: 0, followUp: 0 };
  let isComposing = false;

  // Attached @file mentions displayed in #context-chips (normalized relative paths).
  const mentions = new Set();

  // Pending uploaded file/image attachments displayed in #attachment-tray.
  /** @type {Array<{ key: string, name: string, mimeType: string, kind: 'image'|'file', size: number, status: 'uploading'|'ready', previewUrl: string, data: any | null }>} */
  let pendingAttachments = [];
  let attachmentSeq = 0;

  // Prompt recall history (`ArrowUp` when empty).
  const promptHistory = loadPromptHistory();
  let historyIndex = -1;
  let historyDraft = '';

  // Autocomplete popover state.
  let acState = {
    open: false,
    mode: null, // 'slash' | 'mention'
    trigger: null, // { type, query, start, end }
    items: [],
    activeIndex: 0,
    loading: false,
  };
  let mentionDebounceTimer = null;
  let mentionRequestSeq = 0;
  let cachedTree = { fetchedAt: 0, entries: [] };
  let lastWorkspaceRoot = getState('health')?.workspaceRoot || '';

  function autoResize() {
    if (!input) return;
    input.style.height = 'auto';
    const scrollH = input.scrollHeight || MIN_TEXTAREA_HEIGHT;
    const nextHeight = Math.min(Math.max(scrollH, MIN_TEXTAREA_HEIGHT), MAX_TEXTAREA_HEIGHT);
    input.style.height = `${nextHeight}px`;
    input.style.overflowY = scrollH > MAX_TEXTAREA_HEIGHT ? 'auto' : 'hidden';
  }

  function focus() {
    if (!input) return;
    input.focus();
  }

  function setStatus(text, tone = '') {
    if (!statusEl) return;
    statusEl.textContent = String(text ?? '');
    statusEl.className = tone ? `status is-${tone}` : 'status';
  }

  function updateRuntimeInfo(health, opts = {}) {
    if (health && typeof health === 'object') {
      const nextRoot = health.workspaceRoot || '';
      if (nextRoot !== lastWorkspaceRoot) {
        lastWorkspaceRoot = nextRoot;
        cachedTree = { fetchedAt: 0, entries: [] };
      }
    }
    if (!runtimeInfoEl) return;
    if (!health || typeof health !== 'object') {
      runtimeInfoEl.hidden = true;
      runtimeInfoEl.textContent = '';
      return;
    }

    const sessionMode =
      opts && (opts.sessionMode === 'chat' || opts.sessionMode === 'project')
        ? opts.sessionMode
        : getState('sessionMode');
    const isChat = sessionMode === 'chat';
    const chatToolCountRaw =
      health.chatToolCount ?? (Array.isArray(health.chatTools) ? health.chatTools.length : 9);
    const chatToolCount = Number.isFinite(Number(chatToolCountRaw)) ? Number(chatToolCountRaw) : 9;
    const toolCount = Number(
      health.toolCount ?? (Array.isArray(health.tools) ? health.tools.length : 0)
    );
    const storePrefix = health.sessionStore === 'sqlite' ? 'SQLite' : 'JSONL';
    runtimeInfoEl.hidden = false;
    runtimeInfoEl.className = isChat ? 'runtime-info is-chat-mode' : 'runtime-info';
    runtimeInfoEl.textContent = isChat
      ? `${storePrefix} · 聊天 · ${chatToolCount} 工具`
      : (toolCount > 0 ? `${storePrefix} · ${toolCount} 工具` : storePrefix);

    const tipParts = [];
    if (isChat) {
      tipParts.push('聊天模式：本地文件、终端、Git 与 CS2 工具已禁用；联网检索、天气、时间、计算器与长期记忆保持可用');
      if (Array.isArray(health.chatTools) && health.chatTools.length) {
        tipParts.push(`聊天工具: ${health.chatTools.join(', ')}`);
      }
    }
    if (health.sqliteDbPath) tipParts.push(`存储: ${health.sqliteDbPath}`);
    if (health.model) tipParts.push(`模型: ${health.model}`);
    if (health.baseUrl) tipParts.push(`端点: ${health.baseUrl}`);
    if (!isChat && Array.isArray(health.enabledPacks) && health.enabledPacks.length) {
      tipParts.push(`工具包: ${health.enabledPacks.join(', ')}`);
    }
    runtimeInfoEl.title = tipParts.join('\n');
  }

  function updateQueueBadge(counts = queueCounts, meta = {}) {
    const steering = Number(counts?.steering || 0);
    const followUp = Number(counts?.followUp || 0);
    queueCounts = { steering, followUp };
    if (meta && (meta.lastMode === 'steering' || meta.lastMode === 'followUp' || meta.lastMode === null)) {
      lastQueuedMode = meta.lastMode;
    }
    if (!queueBadge) return;
    queueBadge.textContent = '';
    if (steering > 0 || followUp > 0) {
      queueBadge.hidden = false;
      const parts = [];
      if (steering > 0) parts.push(`插话 ${steering}`);
      if (followUp > 0) parts.push(`追问 ${followUp}`);
      const label = document.createElement('span');
      label.textContent = `已自动排队：${parts.join(' · ')}`;
      queueBadge.appendChild(label);

      const activeMode = lastQueuedMode && ((lastQueuedMode === 'steering' && steering > 0) || (lastQueuedMode === 'followUp' && followUp > 0))
        ? lastQueuedMode
        : (steering > 0 ? 'steering' : 'followUp');
      const targetMode = activeMode === 'steering' ? 'followUp' : 'steering';
      if (typeof onSwitchQueueMode === 'function') {
        const switchBtn = document.createElement('button');
        switchBtn.type = 'button';
        switchBtn.className = 'queue-switch-btn';
        switchBtn.textContent = targetMode === 'steering' ? '改为插话' : '改为追问';
        switchBtn.title = targetMode === 'steering' ? '改为立即打断当前剩余工具' : '改为等本轮结束后再处理';
        switchBtn.addEventListener('click', () => {
          onSwitchQueueMode(activeMode, targetMode);
        });
        queueBadge.appendChild(switchBtn);
      }
    } else {
      lastQueuedMode = null;
      queueBadge.hidden = true;
    }
  }

  function setStreaming(active) {
    isStreaming = Boolean(active);
    if (form) form.classList.toggle('is-streaming', isStreaming);
    if (sendButton) {
      sendButton.hidden = false;
      sendButton.title = isStreaming ? '发送（自动判断插话或追问）' : '发送 (Enter)';
      sendButton.setAttribute('aria-label', isStreaming ? '发送（自动排队）' : '发送');
    }
    if (stopButton) stopButton.hidden = !isStreaming;

    if (input) {
      input.disabled = false;
      input.placeholder = isStreaming
        ? '继续发消息，自动判断插话或追问...'
        : '给 Q 发消息...';
    }
    if (!isStreaming) {
      updateQueueBadge({ steering: 0, followUp: 0 }, { lastMode: null });
    }
  }

  function renderContextChips() {
    if (!contextChips) return;
    contextChips.textContent = '';
    if (!mentions.size) {
      contextChips.hidden = true;
      return;
    }

    contextChips.hidden = false;
    for (const relPath of mentions) {
      const chip = document.createElement('span');
      const isDir = relPath.endsWith('/');
      chip.className = `context-chip${isDir ? ' is-dir' : ' is-file'}`;
      chip.dataset.kind = isDir ? 'dir' : 'file';
      chip.title = relPath;
      chip.dataset.path = relPath;

      const icon = isDir
        ? createSvgIcon(
            ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
            12
          )
        : createSvgIcon(
            ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6'],
            12
          );

      const label = document.createElement('span');
      label.className = 'context-chip-label';
      label.textContent = `@${getBaseName(relPath)}`;

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'context-chip-remove';
      removeBtn.setAttribute('aria-label', `移除引用 ${relPath}`);
      removeBtn.title = '移除';
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        mentions.delete(relPath);
        renderContextChips();
      });

      chip.append(icon, label, removeBtn);
      contextChips.appendChild(chip);
    }
  }

  function clearMentions() {
    if (!mentions.size) return;
    mentions.clear();
    renderContextChips();
  }

  function getMentions() {
    return Array.from(mentions);
  }

  function revokePreviewUrl(url) {
    if (url && typeof url === 'string' && url.startsWith('blob:') && typeof URL !== 'undefined') {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors.
      }
    }
  }

  function renderAttachmentTray() {
    if (!attachmentTray) return;
    attachmentTray.textContent = '';
    if (!pendingAttachments.length) {
      attachmentTray.hidden = true;
      return;
    }

    attachmentTray.hidden = false;
    for (const item of pendingAttachments) {
      const card = document.createElement('div');
      card.className = `attachment-item${item.kind === 'image' ? ' is-image' : ' is-file'}${
        item.status === 'uploading' ? ' is-uploading' : ''
      }`;
      card.dataset.attachmentKey = item.key;
      card.title = `${item.name} (${formatBytes(item.size)})`;

      if (item.kind === 'image') {
        const imgSrc = item.data?.url || item.previewUrl || '';
        const img = document.createElement('img');
        img.className = 'attachment-thumb';
        if (isSafePreviewSrc(imgSrc)) {
          img.src = imgSrc;
        }
        img.alt = item.name || '已上传图片';
        card.appendChild(img);
      } else {
        const fileCard = document.createElement('div');
        fileCard.className = 'attachment-file-card';

        const extBadge = document.createElement('span');
        extBadge.className = 'attachment-file-ext';
        extBadge.textContent = getFileExtension(item.name);

        const info = document.createElement('div');
        info.className = 'attachment-file-info';

        const nameEl = document.createElement('span');
        nameEl.className = 'attachment-file-name';
        nameEl.textContent = item.name;

        const sizeEl = document.createElement('span');
        sizeEl.className = 'attachment-file-size';
        if (item.status === 'uploading') {
          sizeEl.textContent = item.kind === 'demo' ? '识别 / 导入中…' : '上传中…';
        } else if (item.kind === 'demo' && item.data?.source) {
          const sourceLabel = item.data.source === 'steam' ? 'Steam 回放' : 'demos/';
          sizeEl.textContent = `${sourceLabel} · ${formatBytes(item.size)}`;
        } else {
          sizeEl.textContent = formatBytes(item.size);
        }

        info.append(nameEl, sizeEl);
        fileCard.append(extBadge, info);
        card.appendChild(fileCard);
      }

      if (item.status === 'uploading') {
        const spinner = document.createElement('span');
        spinner.className = 'attachment-spinner';
        spinner.setAttribute('aria-label', '正在上传');
        card.appendChild(spinner);
      }

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'attachment-remove';
      removeBtn.setAttribute('aria-label', `移除附件 ${item.name}`);
      removeBtn.title = '移除';
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        removeAttachment(item.key);
      });
      card.appendChild(removeBtn);

      attachmentTray.appendChild(card);
    }
  }

  function removeAttachment(key) {
    const idx = pendingAttachments.findIndex((entry) => entry.key === key);
    if (idx === -1) return;
    const [removed] = pendingAttachments.splice(idx, 1);
    revokePreviewUrl(removed?.previewUrl);
    renderAttachmentTray();
  }

  function clearAttachments() {
    for (const item of pendingAttachments) {
      revokePreviewUrl(item.previewUrl);
    }
    pendingAttachments = [];
    renderAttachmentTray();
  }

  function getPendingAttachments() {
    return pendingAttachments
      .filter((item) => item.status === 'ready' && item.kind !== 'demo' && item.data)
      .map((item) => ({ ...item.data }));
  }

  function getPendingDemoRefs() {
    return pendingAttachments
      .filter((item) => item.status === 'ready' && item.kind === 'demo' && item.data)
      .map((item) => ({ ...item.data }));
  }

  function hasUploadingAttachments() {
    return pendingAttachments.some((item) => item.status === 'uploading');
  }

  async function attachCsDemoFile(file, key, entry) {
    const lowerName = String(file.name || '').trim().toLowerCase();
    const fileSize = Number(file.size) || 0;
    let matchedDemo = null;
    try {
      const catalog = await listCsDemos();
      const demos = Array.isArray(catalog?.demos) ? catalog.demos : [];
      matchedDemo = demos.find(
        (d) => String(d?.name || '').toLowerCase() === lowerName && Number(d?.size) === fileSize
      ) || null;
    } catch {
      // Proceed to direct streaming upload if listing failed.
    }

    let demo = matchedDemo;
    let reused = Boolean(matchedDemo);
    if (!demo) {
      const res = await uploadCsDemo(file);
      if (!res?.demo) {
        throw new Error('服务器未返回有效的 Demo 信息');
      }
      demo = res.demo;
      reused = false;
    }

    const current = pendingAttachments.find((item) => item.key === key);
    if (!current) return null;
    current.status = 'ready';
    current.kind = 'demo';
    current.name = demo.name || current.name;
    current.size = Number(demo.size) || current.size;
    current.data = demo;
    renderAttachmentTray();
    if (reused) {
      const sourceLabel = demo.source === 'steam' ? 'Steam replays/' : 'demos/';
      showToast(`已直接识别本地 CS2 Demo（${sourceLabel}），无需重复上传`, 'success');
    } else {
      showToast(`已流式导入 CS2 Demo 到 demos/${demo.name}`, 'success');
    }
    if (typeof onDemoReady === 'function') {
      onDemoReady(demo, { reused });
    }
    return demo;
  }

  async function addFiles(fileList) {
    const rawFiles = Array.from(fileList || []).filter(Boolean);
    if (!rawFiles.length) return [];

    const uploaded = [];
    for (const rawFile of rawFiles) {
      if (pendingAttachments.length >= MAX_ATTACHMENTS) {
        showToast(`每条消息最多附加 ${MAX_ATTACHMENTS} 个文件`, 'warning');
        break;
      }

      const file = normalizePastedFile(rawFile);
      if (!file) continue;

      const isDemo = isCsDemoFile(file);
      const limitBytes = isDemo ? MAX_DEMO_ATTACHMENT_BYTES : MAX_ATTACHMENT_BYTES;
      if (Number(file.size) > limitBytes) {
        showToast(
          isDemo
            ? `“${file.name}” 超过 1 GB Demo 大小限制`
            : `“${file.name}” 超过 10 MB 大小限制（若是 CS2 .dem 请直接选择 .dem 文件）`,
          'error'
        );
        continue;
      }

      if (Number(file.size) === 0) {
        showToast(`“${file.name}” 为空文件，无法上传`, 'warning');
        continue;
      }

      const isImage =
        !isDemo && typeof file.type === 'string' && file.type.toLowerCase().startsWith('image/');
      const key = `att-${++attachmentSeq}`;
      let previewUrl = '';
      if (isImage && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        try {
          previewUrl = URL.createObjectURL(file);
        } catch {
          previewUrl = '';
        }
      }

      const entry = {
        key,
        name: file.name || (isImage ? 'image.png' : 'file'),
        mimeType: file.type || 'application/octet-stream',
        kind: isDemo ? 'demo' : (isImage ? 'image' : 'file'),
        size: Number(file.size) || 0,
        status: 'uploading',
        previewUrl,
        data: null,
      };

      pendingAttachments.push(entry);
      renderAttachmentTray();

      try {
        if (isDemo) {
          const demo = await attachCsDemoFile(file, key, entry);
          if (demo) uploaded.push({ ...demo, kind: 'demo' });
          continue;
        }
        const result = await uploadFile(file);
        // Ensure entry wasn't removed or cleared while uploading.
        const current = pendingAttachments.find((item) => item.key === key);
        if (!current) continue;
        if (!result || typeof result !== 'object') {
          throw new Error('服务器未返回有效的附件信息');
        }
        current.status = 'ready';
        current.data = result;
        current.name = result.name || current.name;
        current.mimeType = result.mimeType || current.mimeType;
        current.kind = result.kind === 'image' ? 'image' : 'file';
        current.size = Number(result.size) || current.size;
        if (current.data.url && current.previewUrl) {
          revokePreviewUrl(current.previewUrl);
          current.previewUrl = '';
        }
        renderAttachmentTray();
        uploaded.push({ ...result });
      } catch (err) {
        const msg = err?.message || '上传失败';
        showToast(`上传 “${entry.name}” 失败：${msg}`, 'error');
        removeAttachment(key);
      }
    }

    return uploaded;
  }

  function setValue(text, { focus: shouldFocusOption, shouldFocus = false } = {}) {
    if (!input) return;
    input.value = String(text ?? '');
    historyIndex = -1;
    historyDraft = '';
    autoResize();
    if (shouldFocusOption || shouldFocus) {
      input.focus();
      const end = input.value.length;
      try {
        input.setSelectionRange(end, end);
      } catch {
        // Ignore non-selectable state.
      }
    }
    syncAutocomplete();
  }

  function insertTextAtRange(start, end, replacement) {
    if (!input) return;
    const value = input.value;
    const safeStart = Math.max(0, Math.min(start, value.length));
    const safeEnd = Math.max(safeStart, Math.min(end, value.length));
    input.value = `${value.slice(0, safeStart)}${replacement}${value.slice(safeEnd)}`;
    const nextCaret = safeStart + replacement.length;
    input.focus();
    try {
      input.setSelectionRange(nextCaret, nextCaret);
    } catch {
      // Ignore selection errors.
    }
    autoResize();
  }

  function insertMention(rawPath, { addChip = true, insertText = true } = {}) {
    const relPath = normalizeRelPath(rawPath);
    if (!relPath) return;

    if (addChip) {
      mentions.add(relPath);
      renderContextChips();
    }

    if (insertText && input) {
      const value = input.value;
      const start = typeof input.selectionStart === 'number' ? input.selectionStart : value.length;
      const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start;
      const before = value.slice(0, start);
      const after = value.slice(end);
      const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
      const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
      const token = `${needsLeadingSpace ? ' ' : ''}@${relPath}${needsTrailingSpace ? ' ' : ''}`;
      insertTextAtRange(start, end, token);
    }
  }

  function closeAutocomplete() {
    if (mentionDebounceTimer) {
      clearTimeout(mentionDebounceTimer);
      mentionDebounceTimer = null;
    }
    mentionRequestSeq += 1;
    acState = {
      open: false,
      mode: null,
      trigger: null,
      items: [],
      activeIndex: 0,
      loading: false,
    };
    if (autocompleteMenu) {
      autocompleteMenu.hidden = true;
      autocompleteMenu.removeAttribute('data-mode');
      autocompleteMenu.textContent = '';
    }
    if (input) {
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
    }
  }

  function renderAutocomplete() {
    if (!autocompleteMenu) return;
    if (!acState.open) {
      autocompleteMenu.hidden = true;
      autocompleteMenu.textContent = '';
      if (input) input.setAttribute('aria-expanded', 'false');
      return;
    }

    autocompleteMenu.textContent = '';
    autocompleteMenu.setAttribute('role', 'listbox');
    autocompleteMenu.setAttribute('data-mode', acState.mode || '');
    autocompleteMenu.setAttribute(
      'aria-label',
      acState.mode === 'slash' ? '斜杠命令' : '引用工作区文件'
    );

    const header = document.createElement('div');
    header.className = 'autocomplete-header';
    header.textContent =
      acState.mode === 'slash'
        ? '命令 · ↑↓ 选择 · Tab 补全 · Enter 执行'
        : '引用文件 · ↑↓ 选择 · Tab/Enter 插入';
    autocompleteMenu.appendChild(header);

    if (acState.loading && !acState.items.length) {
      const loadingEl = document.createElement('div');
      loadingEl.className = 'autocomplete-empty';
      loadingEl.textContent = '正在搜索工作区文件…';
      autocompleteMenu.appendChild(loadingEl);
      autocompleteMenu.hidden = false;
      if (input) input.setAttribute('aria-expanded', 'true');
      return;
    }

    if (!acState.items.length) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'autocomplete-empty';
      emptyEl.textContent = acState.mode === 'slash' ? '没有匹配的命令' : '没有匹配的工作区文件';
      autocompleteMenu.appendChild(emptyEl);
      autocompleteMenu.hidden = false;
      if (input) input.setAttribute('aria-expanded', 'true');
      return;
    }

    const list = document.createElement('div');
    list.className = 'autocomplete-list';

    acState.items.forEach((item, index) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.id = `ac-option-${index}`;
      option.role = 'option';
      option.className = `autocomplete-item${index === acState.activeIndex ? ' is-active' : ''}`;
      option.setAttribute('aria-selected', index === acState.activeIndex ? 'true' : 'false');

      if (acState.mode === 'slash') {
        const iconWrap = document.createElement('span');
        iconWrap.className = 'autocomplete-icon is-slash';
        iconWrap.textContent = '/';

        const main = document.createElement('span');
        main.className = 'autocomplete-main';
        const nameEl = document.createElement('span');
        nameEl.className = 'autocomplete-name';
        nameEl.textContent = item.label;
        const titleEl = document.createElement('span');
        titleEl.className = 'autocomplete-tag';
        titleEl.textContent = item.title;
        main.append(nameEl, titleEl);

        const desc = document.createElement('span');
        desc.className = 'autocomplete-desc';
        desc.textContent = item.desc;

        option.append(iconWrap, main, desc);
      } else {
        const iconWrap = document.createElement('span');
        iconWrap.className = `autocomplete-icon${item.type === 'dir' ? ' is-dir' : ' is-file'}`;
        iconWrap.appendChild(
          item.type === 'dir'
            ? createSvgIcon(['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'], 13)
            : createSvgIcon(['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6'], 13)
        );

        const main = document.createElement('span');
        main.className = 'autocomplete-main';
        const nameEl = document.createElement('span');
        nameEl.className = 'autocomplete-name';
        nameEl.textContent = item.name || getBaseName(item.path);
        main.appendChild(nameEl);

        if (item.line != null) {
          const lineTag = document.createElement('span');
          lineTag.className = 'autocomplete-tag';
          lineTag.textContent = `L${item.line}`;
          main.appendChild(lineTag);
        }

        const desc = document.createElement('span');
        desc.className = 'autocomplete-desc';
        desc.textContent = item.path;
        desc.title = item.snippet ? `${item.path}:${item.line} — ${item.snippet}` : item.path;

        option.append(iconWrap, main, desc);
      }

      // Use mousedown to keep focus in the textarea while selecting an option.
      option.addEventListener('mousedown', (event) => {
        event.preventDefault();
        pickAutocompleteItem(index, { executeSlash: true });
      });
      option.addEventListener('mouseenter', () => {
        if (acState.activeIndex !== index) {
          acState.activeIndex = index;
          updateActiveOptionDom();
        }
      });

      list.appendChild(option);
    });

    autocompleteMenu.appendChild(list);
    autocompleteMenu.hidden = false;
    if (input) {
      input.setAttribute('aria-expanded', 'true');
      input.setAttribute('aria-activedescendant', `ac-option-${acState.activeIndex}`);
    }
    scrollActiveOptionIntoView();
  }

  function updateActiveOptionDom() {
    if (!autocompleteMenu) return;
    const nodes = autocompleteMenu.querySelectorAll('.autocomplete-item');
    nodes.forEach((node, idx) => {
      const active = idx === acState.activeIndex;
      node.classList.toggle('is-active', active);
      node.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    if (input && nodes.length) {
      input.setAttribute('aria-activedescendant', `ac-option-${acState.activeIndex}`);
    }
    scrollActiveOptionIntoView();
  }

  function scrollActiveOptionIntoView() {
    if (!autocompleteMenu) return;
    const active = autocompleteMenu.querySelector('.autocomplete-item.is-active');
    if (active && typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest' });
    }
  }

  async function ensureTreeCache() {
    const now = Date.now();
    if (cachedTree.entries.length && now - cachedTree.fetchedAt < TREE_CACHE_TTL_MS) {
      return cachedTree.entries;
    }
    const rootAtStart = lastWorkspaceRoot;
    try {
      const data = await getWorkspaceTree('', 3);
      const entries = flattenTreeEntries(data?.entries || []);
      if (rootAtStart === lastWorkspaceRoot) {
        cachedTree = { fetchedAt: Date.now(), entries };
      }
      return entries;
    } catch {
      return cachedTree.entries;
    }
  }

  async function fetchMentionCandidates(query) {
    const seq = ++mentionRequestSeq;
    const normalizedQuery = normalizeRelPath(query);
    const lowerQuery = normalizedQuery.toLowerCase();

    acState.loading = true;
    renderAutocomplete();

    const isDirQuery = normalizedQuery.endsWith('/');
    const dirPath = isDirQuery ? normalizedQuery.slice(0, -1) : '';

    const treePromise = isDirQuery
      ? getWorkspaceTree(dirPath, 2)
          .then((data) => flattenTreeEntries(data?.entries || []))
          .catch(() => ensureTreeCache())
      : ensureTreeCache();
    const searchPromise =
      !isDirQuery && normalizedQuery.length >= 1
        ? searchWorkspace(normalizedQuery, 30).catch(() => null)
        : Promise.resolve(null);

    const [treeEntries, searchData] = await Promise.all([treePromise, searchPromise]);
    if (seq !== mentionRequestSeq || !acState.open || acState.mode !== 'mention') return;

    const merged = new Map();

    // 1. Add workspace tree path matches.
    for (const entry of treeEntries) {
      if (lowerQuery) {
        const hitPath = entry.path.toLowerCase().includes(lowerQuery);
        const hitName = entry.name.toLowerCase().includes(lowerQuery);
        if (!hitPath && !hitName) continue;
      }
      if (!merged.has(entry.path)) {
        merged.set(entry.path, { ...entry });
      }
    }

    // 2. Supplement with content/path matches from api.searchWorkspace.
    const matches = Array.isArray(searchData?.matches) ? searchData.matches : [];
    for (const m of matches) {
      const relPath = normalizeRelPath(m?.path);
      if (!relPath) continue;
      const existing = merged.get(relPath);
      if (existing) {
        if (existing.line == null && m.line != null) existing.line = m.line;
        if (!existing.snippet && m.text) existing.snippet = String(m.text).trim();
      } else {
        merged.set(relPath, {
          path: relPath,
          name: getBaseName(relPath),
          type: 'file',
          ext: '',
          line: m.line ?? null,
          snippet: m.text ? String(m.text).trim() : '',
        });
      }
    }

    const candidates = Array.from(merged.values());
    candidates.sort((a, b) => {
      const scoreDiff = scoreFileCandidate(a, lowerQuery) - scoreFileCandidate(b, lowerQuery);
      if (scoreDiff !== 0) return scoreDiff;
      if (a.type !== b.type) return a.type === 'file' ? -1 : 1;
      return a.path.localeCompare(b.path);
    });

    acState.loading = false;
    acState.items = candidates.slice(0, MAX_AUTOCOMPLETE_ITEMS);
    acState.activeIndex = 0;
    renderAutocomplete();
  }

  function syncAutocomplete() {
    if (!input || isComposing) return;
    const value = input.value;
    const caretPos = typeof input.selectionStart === 'number' ? input.selectionStart : value.length;

    const slashTrigger = parseSlashTrigger(value, caretPos);
    if (slashTrigger) {
      if (mentionDebounceTimer) {
        clearTimeout(mentionDebounceTimer);
        mentionDebounceTimer = null;
      }
      mentionRequestSeq += 1;
      const items = filterSlashCommands(slashTrigger.query);
      acState = {
        open: true,
        mode: 'slash',
        trigger: slashTrigger,
        items,
        activeIndex: 0,
        loading: false,
      };
      renderAutocomplete();
      return;
    }

    const mentionTrigger = parseMentionTrigger(value, caretPos);
    if (mentionTrigger) {
      const sameQuery =
        acState.open &&
        acState.mode === 'mention' &&
        acState.trigger?.query === mentionTrigger.query;
      acState.open = true;
      acState.mode = 'mention';
      acState.trigger = mentionTrigger;
      if (sameQuery && !acState.loading) return;

      if (mentionDebounceTimer) clearTimeout(mentionDebounceTimer);
      if (!acState.items.length) {
        acState.loading = true;
        renderAutocomplete();
      }
      mentionDebounceTimer = setTimeout(() => {
        mentionDebounceTimer = null;
        fetchMentionCandidates(mentionTrigger.query);
      }, mentionTrigger.query ? MENTION_DEBOUNCE_MS : 0);
      return;
    }

    if (acState.open) {
      closeAutocomplete();
    }
  }

  function recordPrompt(text) {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return;
    if (promptHistory[promptHistory.length - 1] !== trimmed) {
      promptHistory.push(trimmed);
      if (promptHistory.length > MAX_PROMPT_HISTORY) {
        promptHistory.splice(0, promptHistory.length - MAX_PROMPT_HISTORY);
      }
      savePromptHistory(promptHistory);
    }
    historyIndex = -1;
    historyDraft = '';
  }

  function dispatchSlash(name, args, rawText) {
    closeAutocomplete();
    if (typeof onSlashCommand === 'function') {
      const result = onSlashCommand(name, args, rawText);
      if (result !== false) {
        clearComposerInput();
        return true;
      }
    }
    return false;
  }

  function pickAutocompleteItem(index, { executeSlash = false } = {}) {
    const item = acState.items[index];
    const trigger = acState.trigger;
    if (!item || !trigger) {
      closeAutocomplete();
      return;
    }

    if (acState.mode === 'slash') {
      if (executeSlash && typeof onSlashCommand === 'function') {
        dispatchSlash(item.name, '', item.label);
        return;
      }
      closeAutocomplete();
      insertTextAtRange(trigger.start, trigger.end, `${item.label} `);
      return;
    }

    if (acState.mode === 'mention') {
      const relPath = normalizeRelPath(item.path);
      if (!relPath) {
        closeAutocomplete();
        return;
      }
      if (item.type === 'dir') {
        const dirToken = relPath.endsWith('/') ? relPath : `${relPath}/`;
        insertTextAtRange(trigger.start, trigger.end, `@${dirToken}`);
        // Immediately re-query so the user can drill down into the folder.
        acState.items = [];
        acState.loading = true;
        syncAutocomplete();
        return;
      }
      closeAutocomplete();
      insertTextAtRange(trigger.start, trigger.end, `@${relPath} `);
      mentions.add(relPath);
      renderContextChips();
    }
  }

  function clearComposerInput() {
    if (!input) return;
    input.value = '';
    historyIndex = -1;
    historyDraft = '';
    autoResize();
    closeAutocomplete();
  }

  function prepareSubmission({ allowSlash = false } = {}) {
    if (!input) return null;
    const text = input.value.trim();

    if (allowSlash && text) {
      const slash = parseSlashCommandInvocation(text);
      if (slash && SLASH_COMMAND_SET.has(slash.name) && typeof onSlashCommand === 'function') {
        recordPrompt(text);
        dispatchSlash(slash.name, slash.args, slash.raw);
        return { handledSlash: true };
      }
    }

    if (hasUploadingAttachments()) {
      showToast('附件正在上传，请稍候…', 'info');
      return null;
    }

    const attachments = getPendingAttachments();
    const demoRefs = getPendingDemoRefs();
    if (!text && !attachments.length && !demoRefs.length) return null;

    let finalText = text;
    if (demoRefs.length) {
      const refLines = demoRefs.map((d) => {
        const src = d.source === 'steam' ? 'Steam replays' : 'demos/';
        return `[CS2 Demo: ${d.name} | 来源: ${src} | 路径: ${d.path}]`;
      });
      finalText = finalText ? `${refLines.join('\n')}\n${finalText}` : refLines.join('\n');
    }

    if (text) recordPrompt(text);
    clearComposerInput();
    clearMentions();
    clearAttachments();
    return { handledSlash: false, text: finalText, attachments };
  }

  function submitSend() {
    const payload = prepareSubmission({ allowSlash: true });
    if (!payload || payload.handledSlash) return;
    if (typeof onSend === 'function') {
      onSend(payload.text, payload.attachments);
    }
  }

  function submitQueue() {
    const payload = prepareSubmission({ allowSlash: false });
    if (!payload || payload.handledSlash) return;
    if (typeof onQueue === 'function') {
      onQueue(payload.text, payload.attachments);
    } else if (typeof onSteer === 'function') {
      onSteer(payload.text, payload.attachments);
    } else if (typeof onFollowUp === 'function') {
      onFollowUp(payload.text, payload.attachments);
    }
  }

  // --- Wire DOM listeners ---

  if (input) {
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    if (autocompleteMenu?.id) {
      input.setAttribute('aria-controls', autocompleteMenu.id);
    }

    input.addEventListener('compositionstart', () => {
      isComposing = true;
    });

    input.addEventListener('compositionend', () => {
      isComposing = false;
      autoResize();
      syncAutocomplete();
    });

    input.addEventListener('input', () => {
      historyIndex = -1;
      autoResize();
      if (!isComposing) syncAutocomplete();
    });

    input.addEventListener('click', () => {
      if (!isComposing) syncAutocomplete();
    });

    input.addEventListener('blur', () => {
      // Allow mousedown selections on popover items before closing.
      setTimeout(() => {
        if (document.activeElement !== input) closeAutocomplete();
      }, 100);
    });

    input.addEventListener('paste', (event) => {
      const clipboard = event.clipboardData;
      if (!clipboard) return;
      const pastedFiles = [];
      if (clipboard.items) {
        for (const item of Array.from(clipboard.items)) {
          if (item.kind === 'file') {
            const file = item.getAsFile();
            if (file) pastedFiles.push(file);
          }
        }
      }
      if (!pastedFiles.length && clipboard.files) {
        for (const file of Array.from(clipboard.files)) {
          if (file) pastedFiles.push(file);
        }
      }
      if (!pastedFiles.length) return;
      const pastedText = clipboard.getData('text/plain');
      const hasNonImageFile = pastedFiles.some(
        (f) => !(typeof f.type === 'string' && f.type.toLowerCase().startsWith('image/'))
      );
      if (!pastedText || hasNonImageFile) {
        event.preventDefault();
      }
      void addFiles(pastedFiles);
    });

    input.addEventListener('keydown', (event) => {
      if (isComposing || event.isComposing || event.keyCode === 229) return;

      // 1. Autocomplete popover keyboard navigation.
      if (acState.open) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeAutocomplete();
          return;
        }

        if (acState.items.length > 0) {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            acState.activeIndex = (acState.activeIndex + 1) % acState.items.length;
            updateActiveOptionDom();
            return;
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            acState.activeIndex =
              (acState.activeIndex - 1 + acState.items.length) % acState.items.length;
            updateActiveOptionDom();
            return;
          }
          if (event.key === 'Tab') {
            event.preventDefault();
            pickAutocompleteItem(acState.activeIndex, { executeSlash: false });
            return;
          }
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            pickAutocompleteItem(acState.activeIndex, { executeSlash: true });
            return;
          }
        }
      }

      // 2. Prompt history recall (ArrowUp when empty or browsing history).
      if (event.key === 'ArrowUp' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (promptHistory.length > 0 && (input.value === '' || historyIndex !== -1)) {
          const caretAtStart = input.selectionStart === 0 && input.selectionEnd === 0;
          if (input.value === '' || caretAtStart || historyIndex !== -1) {
            event.preventDefault();
            if (historyIndex === -1) {
              historyDraft = input.value;
              historyIndex = promptHistory.length - 1;
            } else if (historyIndex > 0) {
              historyIndex -= 1;
            }
            input.value = promptHistory[historyIndex] || '';
            autoResize();
            const pos = input.value.length;
            try {
              input.setSelectionRange(pos, pos);
            } catch {
              // Ignore selection errors.
            }
            return;
          }
        }
      }

      if (event.key === 'ArrowDown' && historyIndex !== -1 && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
        const atEnd = input.selectionStart === input.value.length && input.selectionEnd === input.value.length;
        if (atEnd) {
          event.preventDefault();
          if (historyIndex < promptHistory.length - 1) {
            historyIndex += 1;
            input.value = promptHistory[historyIndex] || '';
          } else {
            historyIndex = -1;
            input.value = historyDraft;
            historyDraft = '';
          }
          autoResize();
          const pos = input.value.length;
          try {
            input.setSelectionRange(pos, pos);
          } catch {
            // Ignore selection errors.
          }
          return;
        }
      }

      // 3. Enter sends (or steers while streaming); Shift+Enter inserts newline.
      if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        const trimmed = input.value.trim();
        const slash = parseSlashCommandInvocation(trimmed);
        if (slash && SLASH_COMMAND_SET.has(slash.name) && typeof onSlashCommand === 'function') {
          recordPrompt(trimmed);
          dispatchSlash(slash.name, slash.args, slash.raw);
          return;
        }
        if (isStreaming) {
          submitQueue();
        } else {
          submitSend();
        }
      }
    });
  }

  if (form) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (isStreaming) {
        submitQueue();
      } else {
        submitSend();
      }
    });
  }

  if (attachButton && fileInput) {
    attachButton.addEventListener('click', () => {
      fileInput.click();
    });
  }

  if (fileInput) {
    fileInput.addEventListener('change', () => {
      const files = fileInput.files ? Array.from(fileInput.files) : [];
      fileInput.value = '';
      if (files.length) {
        void addFiles(files);
        focus();
      }
    });
  }

  // Drag-and-drop file upload onto .composer-wrap and .center-stage.
  const dropTargets = [centerStage, composerWrap].filter(Boolean);
  let dragDepth = 0;

  function setDragActive(active) {
    for (const target of dropTargets) {
      target.classList.toggle('is-dragover', active);
    }
  }

  function handleDragEnter(event) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    setDragActive(true);
  }

  function handleDragOver(event) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
    setDragActive(true);
  }

  function handleDragLeave(event) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      setDragActive(false);
    }
  }

  function handleDrop(event) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepth = 0;
    setDragActive(false);
    const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
    if (files.length) {
      void addFiles(files);
      focus();
    }
  }

  for (const target of dropTargets) {
    target.addEventListener('dragenter', handleDragEnter);
    target.addEventListener('dragover', handleDragOver);
    target.addEventListener('dragleave', handleDragLeave);
    target.addEventListener('drop', handleDrop);
  }

  if (typeof window !== 'undefined') {
    const clearDrag = () => {
      dragDepth = 0;
      setDragActive(false);
    };
    window.addEventListener('dragend', clearDrag);
    window.addEventListener('drop', clearDrag);
  }

  if (stopButton) {
    stopButton.addEventListener('click', () => {
      if (typeof onAbort === 'function') onAbort();
    });
  }

  // Keep streaming UI, queue badge, and runtime chip synced with shared state.
  subscribe('isStreaming', (active) => {
    setStreaming(active);
  });
  subscribe('queueCounts', (counts) => {
    updateQueueBadge(counts);
  });
  subscribe('health', (health) => {
    updateRuntimeInfo(health);
  });
  subscribe('sessionMode', (mode) => {
    const health = getState('health');
    if (health) updateRuntimeInfo(health, { sessionMode: mode });
  });

  // Initial sync.
  setStreaming(isStreaming);
  updateQueueBadge(queueCounts);
  const initialHealth = getState('health');
  if (initialHealth) updateRuntimeInfo(initialHealth);
  renderContextChips();
  renderAttachmentTray();
  autoResize();

  return {
    focus,
    setValue,
    insertMention,
    setStreaming,
    updateQueueBadge,
    setStatus,
    updateRuntimeInfo,
    getMentions,
    clearMentions,
    getPendingAttachments,
    clearAttachments,
    addFiles,
  };
}
