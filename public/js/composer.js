// Pi Desktop Workbench v2 Composer module:
// Auto-growing textarea, IME safety, prompt history recall, slash-command & @file
// autocomplete popovers, removable context chips, Steer/Follow-up/Stop controls,
// queue badge, and status/runtime footer updates.

import {
  getGitDiff,
  getGitOverview,
  getRepoMap,
  getWorkspaceFile,
  getWorkspaceTree,
  listCsDemos,
  searchWorkspace,
  uploadCsDemo,
  uploadFile,
} from './api.js';
import { getState, showToast, subscribe } from './state.js';

const MAX_TEXTAREA_HEIGHT = 200;
const MIN_TEXTAREA_HEIGHT = 24;
const PROMPT_HISTORY_KEY = 'js-agent-prompt-history';
const MAX_PROMPT_HISTORY = 50;
const TREE_CACHE_TTL_MS = 30000;
const MENTION_DEBOUNCE_MS = 120;
const SYMBOL_DEBOUNCE_MS = 180;
const MAX_MENTION_ITEMS = 12;
const MAX_MENTION_ITEM_BYTES = 8 * 1024;
const MAX_MENTION_TOTAL_BYTES = 24 * 1024;
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_DEMO_ATTACHMENT_BYTES = 1024 * 1024 * 1024;

const SVG_NS = 'http://www.w3.org/2000/svg';
const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

const BUILTIN_MENTIONS = Object.freeze([
  {
    key: 'git:status',
    kind: 'git',
    path: 'git',
    label: '@git',
    name: 'git',
    badge: 'GIT',
    meta: '当前 Git 状态与差异摘要',
    title: '当前 Git 状态与差异摘要',
  },
  {
    key: 'repomap:workspace',
    kind: 'repomap',
    path: 'repomap',
    label: '@repomap',
    name: 'repomap',
    badge: 'MAP',
    meta: '紧凑工作区 Repo Map 大纲 (maxTokens: 1200)',
    title: '紧凑工作区 Repo Map 大纲 (maxTokens: 1200)',
  },
]);

export const SLASH_COMMANDS = Object.freeze([
  { name: 'new', label: '/new', title: '新建对话', desc: '开始一个新的会话' },
  { name: 'compact', label: '/compact', title: '压缩上下文', desc: '压缩早期消息并保留最近对话' },
  { name: 'clear', label: '/clear', title: '清空对话', desc: '重置当前会话记录' },
  { name: 'export', label: '/export', title: '导出会话', desc: '导出当前会话（支持 /export markdown|html|replay|jsonl）' },
  { name: 'prompts', label: '/prompts', title: 'Prompt 模板库', desc: '打开参数化提示词与人设模板库' },
  { name: 'doctor', label: '/doctor', title: '系统诊断', desc: '运行工作台环境、存储与安全自检' },
  { name: 'arch', label: '/arch', title: '架构依赖图', desc: '查看 ESM 3 层架构依赖图与循环依赖分析' },
  { name: 'zen', label: '/zen', title: '专注模式', desc: '切换无干扰专注阅读模式 (Ctrl+Shift+Z)' },
  { name: 'tree', label: '/tree', title: '会话树', desc: '打开会话树与分支管理' },
  { name: 'stats', label: '/stats', title: '遥测统计', desc: '查看 TTFT / TPS / 缓存命中仪表盘' },
  { name: 'git', label: '/git', title: 'Git 变更', desc: '打开 Git 状态与差异面板' },
  { name: 'worktree', label: '/worktree', title: 'Worktrees', desc: '打开 Git Worktree 隔离分支管理' },
  { name: 'best-of-n', label: '/best-of-n', title: 'Best-of-N', desc: '启动多候选并行对比与差异合并' },
  { name: 'arena', label: '/arena', title: 'Live Chat Arena', desc: '双模型实时盲测竞技场与 Elo 排行榜' },
  { name: 'playbooks', label: '/playbooks', title: 'Workflow Playbooks', desc: '多步骤工作流编排与实时宏录制' },
  { name: 'atlas', label: '/atlas', title: 'Memory Atlas', desc: '长期记忆语义聚类、去重合并与 JSON 备份' },
  { name: 'notes', label: '/notes', title: '第二大脑知识库', desc: '双链笔记、知识图谱与 SM-2 记忆抽认卡' },
  { name: 'cards', label: '/cards', title: 'SM-2 抽认卡复习', desc: '直接进入今日到期抽认卡 3D 翻转复习' },
  { name: 'focus', label: '/focus', title: '专注番茄与白噪音', desc: '番茄钟、6 路动态白噪音、习惯热力图与灵感速记' },
  { name: 'habits', label: '/habits', title: '习惯打卡热力图', desc: '查看 90 天习惯打卡热力图与连胜记录' },
  { name: 'council', label: '/council', title: '圆桌智囊团', desc: '多角色多轮辩论、决策智囊与头脑风暴' },
  { name: 'mindmap', label: '/mindmap', title: '思维导图白板', desc: '交互式 SVG 思维导图（支持导出 SVG / PNG）' },
  { name: 'voice', label: '/voice', title: '语音与播客模式', desc: '免提语音对话、外语口语陪练与长文朗读' },
  { name: 'toolbox', label: '/toolbox', title: '生活效率百宝箱', desc: '智能记账预算、世界时钟换算、决策转盘与密码生成' },
  { name: 'ledger', label: '/ledger', title: '智能记账本', desc: '记录收支、月度预算与分类环形图统计' },
  { name: 'files', label: '/files', title: '文件浏览', desc: '打开工作区文件资源管理器' },
  { name: 'tools', label: '/tools', title: '工具列表', desc: '查看已启用的工具与工具包' },
  { name: 'skills', label: '/skills', title: '技能与上下文', desc: '浏览 SKILL.md 与 AGENTS.md' },
  { name: 'terminal', label: '/terminal', title: '终端抽屉', desc: '切换底部集成终端' },
  { name: 'demo', label: '/demo', title: 'CS2 Demo', desc: '打开 CS2 Demo 高光与回放工作室' },
  { name: 'settings', label: '/settings', title: '设置', desc: '打开设置（支持 /settings mcp|cdp|runtime|usage|search|automation）' },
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
  const match = /(?:^|\s)@([^\s@]*)$/.exec(beforeCaret);
  if (!match) return null;
  const query = match[1] || '';
  const start = caretPos - query.length - 1;
  return {
    type: 'mention',
    query,
    start,
    end: caretPos,
  };
}

function byteLengthUtf8(str) {
  const text = String(str ?? '');
  if (textEncoder) return textEncoder.encode(text).byteLength;
  return text.length;
}

function truncateToUtf8Bytes(str, maxBytes, suffix = '\n... [truncated]') {
  const text = String(str ?? '');
  const limit = Math.max(0, Number(maxBytes) || 0);
  if (limit === 0) return '';
  if (byteLengthUtf8(text) <= limit) return text;
  const suffixBytes = byteLengthUtf8(suffix);
  const budget = Math.max(0, limit - suffixBytes);
  if (budget === 0) {
    return suffix.slice(0, limit);
  }
  const codePoints = Array.from(text);
  let low = 0;
  let high = codePoints.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const slice = codePoints.slice(0, mid).join('');
    if (byteLengthUtf8(slice) <= budget) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return `${codePoints.slice(0, low).join('')}${suffix}`;
}

function escapeXmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isFuzzySubsequence(haystack, needle) {
  if (!needle) return true;
  let hi = 0;
  let ni = 0;
  while (hi < haystack.length && ni < needle.length) {
    if (haystack.charCodeAt(hi) === needle.charCodeAt(ni)) ni += 1;
    hi += 1;
  }
  return ni === needle.length;
}

function makeMentionDescriptor(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (trimmed === '@git' || trimmed === 'git') return { ...BUILTIN_MENTIONS[0] };
    if (trimmed === '@repomap' || trimmed === 'repomap') return { ...BUILTIN_MENTIONS[1] };
    if (trimmed.toLowerCase().startsWith('@symbol:') || trimmed.toLowerCase().startsWith('symbol:')) {
      const symPath = normalizeRelPath(trimmed.replace(/^@?symbol:/i, ''));
      if (!symPath) return null;
      return {
        key: `symbol:${symPath}`,
        kind: 'symbol',
        path: symPath,
        label: `@symbol:${getBaseName(symPath)}`,
        badge: 'SYM',
        title: `@symbol:${symPath}`,
      };
    }
    const relPath = normalizeRelPath(trimmed);
    if (!relPath) return null;
    const isDir = relPath.endsWith('/');
    return {
      key: `${isDir ? 'dir' : 'file'}:${relPath}`,
      kind: isDir ? 'dir' : 'file',
      path: relPath,
      label: `@${getBaseName(relPath)}${isDir ? '/' : ''}`,
      badge: isDir ? 'DIR' : 'FILE',
      title: relPath,
    };
  }
  if (typeof input === 'object') {
    if (input.kind === 'git') return { ...BUILTIN_MENTIONS[0] };
    if (input.kind === 'repomap') return { ...BUILTIN_MENTIONS[1] };
    const relPath = normalizeRelPath(input.path || '');
    if (!relPath) return null;
    if (input.kind === 'symbol') {
      return {
        key: `symbol:${relPath}`,
        kind: 'symbol',
        path: relPath,
        label: `@symbol:${getBaseName(relPath)}`,
        badge: 'SYM',
        title: input.title || `@symbol:${relPath}`,
      };
    }
    const isDir = input.kind === 'dir' || input.type === 'dir' || relPath.endsWith('/');
    return {
      key: `${isDir ? 'dir' : 'file'}:${relPath}`,
      kind: isDir ? 'dir' : 'file',
      path: relPath,
      label: `@${getBaseName(relPath)}${isDir ? '/' : ''}`,
      badge: isDir ? 'DIR' : 'FILE',
      title: input.title || relPath,
    };
  }
  return null;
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
  if (!lowerQuery) return item.kind === 'git' || item.kind === 'repomap' ? 0 : (item.type === 'file' ? 2 : 3);
  const p = String(item.path || '').toLowerCase();
  const n = String(item.name || '').toLowerCase();
  if (n === lowerQuery) return 0;
  if (n.startsWith(lowerQuery)) return 1;
  if (p.startsWith(lowerQuery)) return 2;
  if (n.includes(lowerQuery)) return 3;
  if (p.includes(lowerQuery)) return 4;
  if (isFuzzySubsequence(n, lowerQuery)) return 5;
  if (isFuzzySubsequence(p, lowerQuery)) return 6;
  return 7;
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

  // Attached @context mentions displayed in #context-chips (structured Map keyed by mention key).
  const mentions = new Map();
  let isResolvingMentions = false;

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
        const hadPrevRoot = Boolean(lastWorkspaceRoot);
        lastWorkspaceRoot = nextRoot;
        cachedTree = { fetchedAt: 0, entries: [] };
        if (hadPrevRoot) {
          clearMentions();
        }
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

  function isChatMode() {
    return getState('sessionMode') === 'chat';
  }

  function renderContextChips() {
    if (!contextChips) return;
    contextChips.textContent = '';
    contextChips.classList.add('mention-chips');
    if (!mentions.size) {
      contextChips.hidden = true;
      return;
    }

    contextChips.hidden = false;
    for (const item of mentions.values()) {
      const chip = document.createElement('span');
      const kind = item.kind || 'file';
      chip.className = `context-chip mention-chip is-${kind}`;
      chip.dataset.kind = kind;
      chip.title = item.title || item.path;
      chip.dataset.path = item.path;

      const icon = kind === 'dir'
        ? createSvgIcon(
            ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
            12
          )
        : kind === 'git'
          ? createSvgIcon(
              ['M6 3v12', 'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M18 9a9 9 0 0 1-9 9'],
              12
            )
          : kind === 'repomap'
            ? createSvgIcon(
                ['M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3z', 'M9 3v15', 'M15 6v15'],
                12
              )
            : kind === 'symbol'
              ? createSvgIcon(
                  ['M8 6l-6 6 6 6', 'M16 6l6 6-6 6'],
                  12
                )
              : createSvgIcon(
                  ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6'],
                  12
                );

      const label = document.createElement('span');
      label.className = 'context-chip-label';
      label.textContent = item.label || `@${getBaseName(item.path)}`;

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'context-chip-remove mention-chip-remove';
      removeBtn.setAttribute('aria-label', `移除引用 ${item.title || item.label || item.path}`);
      removeBtn.title = '移除';
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        mentions.delete(item.key);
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
    return Array.from(mentions.values()).map((item) => {
      if (item.kind === 'git') return '@git';
      if (item.kind === 'repomap') return '@repomap';
      if (item.kind === 'symbol') return `@symbol:${item.path}`;
      return item.path;
    });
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

  function addMentionChip(descriptor) {
    const item = makeMentionDescriptor(descriptor);
    if (!item) return false;
    mentions.set(item.key, item);
    renderContextChips();
    return true;
  }

  function removeTriggerToken(trigger) {
    if (!input || !trigger) return;
    const value = input.value;
    const safeStart = Math.max(0, Math.min(trigger.start, value.length));
    const safeEnd = Math.max(safeStart, Math.min(trigger.end, value.length));
    let before = value.slice(0, safeStart);
    let after = value.slice(safeEnd);
    if (/\s$/.test(before) && /^\s/.test(after)) {
      after = after.slice(1);
    } else if (!before && /^\s+/.test(after)) {
      after = after.replace(/^\s+/, '');
    }
    input.value = `${before}${after}`;
    const nextCaret = before.length;
    input.focus();
    try {
      input.setSelectionRange(nextCaret, nextCaret);
    } catch {
      // Ignore selection errors.
    }
    autoResize();
  }

  function insertMention(rawPath, { addChip = true, insertText = false } = {}) {
    if (isChatMode()) {
      showToast('聊天模式下不支持引用工作区上下文', 'info');
      return;
    }
    const item = makeMentionDescriptor(rawPath);
    if (!item) return;

    if (addChip) {
      addMentionChip(item);
    }

    if (insertText && input) {
      const value = input.value;
      const start = typeof input.selectionStart === 'number' ? input.selectionStart : value.length;
      const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start;
      const before = value.slice(0, start);
      const after = value.slice(end);
      const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
      const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
      const displayToken = item.kind === 'git'
        ? '@git'
        : item.kind === 'repomap'
          ? '@repomap'
          : item.kind === 'symbol'
            ? `@symbol:${item.path}`
            : `@${item.path}`;
      const token = `${needsLeadingSpace ? ' ' : ''}${displayToken}${needsTrailingSpace ? ' ' : ''}`;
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
      autocompleteMenu.classList.remove('mention-popup');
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
      autocompleteMenu.classList.remove('mention-popup');
      autocompleteMenu.textContent = '';
      if (input) {
        input.setAttribute('aria-expanded', 'false');
        input.removeAttribute('aria-activedescendant');
      }
      return;
    }

    const isMention = acState.mode === 'mention';
    autocompleteMenu.classList.toggle('mention-popup', isMention);
    autocompleteMenu.textContent = '';
    autocompleteMenu.setAttribute('role', 'listbox');
    autocompleteMenu.setAttribute('data-mode', acState.mode || '');
    autocompleteMenu.setAttribute(
      'aria-label',
      isMention ? '引用工作区上下文' : '斜杠命令'
    );

    const header = document.createElement('div');
    header.className = 'autocomplete-header';
    header.textContent = isMention
      ? '引用上下文 · ↑↓ 选择 · Tab/Enter 附加 · @symbol: 搜索符号'
      : '命令 · ↑↓ 选择 · Tab 补全 · Enter 执行';
    autocompleteMenu.appendChild(header);

    if (acState.loading && !acState.items.length) {
      const loadingEl = document.createElement('div');
      loadingEl.className = isMention ? 'autocomplete-empty mention-empty' : 'autocomplete-empty';
      loadingEl.textContent = acState.trigger?.query && /^symbol:/i.test(acState.trigger.query)
        ? '正在检索符号索引…'
        : '正在搜索工作区文件…';
      autocompleteMenu.appendChild(loadingEl);
      autocompleteMenu.hidden = false;
      if (input) {
        input.setAttribute('aria-expanded', 'true');
        input.removeAttribute('aria-activedescendant');
      }
      return;
    }

    if (!acState.items.length) {
      const emptyEl = document.createElement('div');
      emptyEl.className = isMention ? 'autocomplete-empty mention-empty' : 'autocomplete-empty';
      emptyEl.textContent = isMention
        ? (acState.trigger?.query && /^symbol:/i.test(acState.trigger.query)
          ? '没有匹配的符号'
          : '没有匹配的工作区文件或上下文')
        : '没有匹配的命令';
      autocompleteMenu.appendChild(emptyEl);
      autocompleteMenu.hidden = false;
      if (input) {
        input.setAttribute('aria-expanded', 'true');
        input.removeAttribute('aria-activedescendant');
      }
      return;
    }

    const list = document.createElement('div');
    list.className = 'autocomplete-list';

    acState.items.forEach((item, index) => {
      const isActive = index === acState.activeIndex;
      const option = document.createElement('button');
      option.type = 'button';
      option.id = `ac-option-${index}`;
      option.role = 'option';
      option.className = isMention
        ? `autocomplete-item mention-item${isActive ? ' is-active is-selected' : ''}`
        : `autocomplete-item is-slash${isActive ? ' is-active is-selected' : ''}`;
      option.setAttribute('aria-selected', isActive ? 'true' : 'false');

      if (!isMention) {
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
        const kind = item.kind || (item.type === 'dir' ? 'dir' : 'file');
        const badgeText = item.badge || (
          kind === 'git' ? 'GIT'
            : kind === 'repomap' ? 'MAP'
              : kind === 'symbol' ? 'SYM'
                : kind === 'dir' ? 'DIR'
                  : 'FILE'
        );

        const kindEl = document.createElement('span');
        kindEl.className = `mention-kind is-${kind}`;
        kindEl.textContent = badgeText;

        const main = document.createElement('span');
        main.className = 'autocomplete-main';
        const labelEl = document.createElement('span');
        labelEl.className = 'autocomplete-name mention-label';
        labelEl.textContent = item.label || item.name || getBaseName(item.path);
        main.appendChild(labelEl);

        if (item.line != null) {
          const lineTag = document.createElement('span');
          lineTag.className = 'autocomplete-tag';
          lineTag.textContent = `L${item.line}`;
          main.appendChild(lineTag);
        }

        const metaEl = document.createElement('span');
        metaEl.className = 'autocomplete-desc mention-meta';
        metaEl.textContent = item.meta || item.path;
        metaEl.title = item.title || (item.snippet ? `${item.path}:${item.line} — ${item.snippet}` : item.path);

        option.append(kindEl, main, metaEl);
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
    const nodes = autocompleteMenu.querySelectorAll('.autocomplete-item, .mention-item');
    nodes.forEach((node, idx) => {
      const active = idx === acState.activeIndex;
      node.classList.toggle('is-active', active);
      node.classList.toggle('is-selected', active);
      node.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    if (input && nodes.length) {
      input.setAttribute('aria-activedescendant', `ac-option-${acState.activeIndex}`);
    }
    scrollActiveOptionIntoView();
  }

  function scrollActiveOptionIntoView() {
    if (!autocompleteMenu) return;
    const active = autocompleteMenu.querySelector('.autocomplete-item.is-active, .mention-item.is-active');
    if (active && typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest' });
    }
  }

  async function ensureTreeCache() {
    const currentRoot = getState('health')?.workspaceRoot || lastWorkspaceRoot;
    if (currentRoot !== lastWorkspaceRoot) {
      lastWorkspaceRoot = currentRoot;
      cachedTree = { fetchedAt: 0, entries: [] };
    }
    const now = Date.now();
    if (cachedTree.entries.length && now - cachedTree.fetchedAt < TREE_CACHE_TTL_MS) {
      return cachedTree.entries;
    }
    const rootAtStart = lastWorkspaceRoot;
    try {
      const data = await getWorkspaceTree('', 4);
      const entries = flattenTreeEntries(data?.entries || []);
      if (rootAtStart === (getState('health')?.workspaceRoot || lastWorkspaceRoot)) {
        cachedTree = { fetchedAt: Date.now(), entries };
      }
      return entries;
    } catch {
      return cachedTree.entries;
    }
  }

  async function fetchMentionCandidates(query) {
    if (isChatMode()) {
      closeAutocomplete();
      return;
    }
    const seq = ++mentionRequestSeq;
    const rawQuery = String(query || '').trim();
    const isSymbolMode = /^symbol:/i.test(rawQuery);
    const normalizedQuery = isSymbolMode ? rawQuery.slice(7).trim() : normalizeRelPath(rawQuery);
    const lowerQuery = normalizedQuery.toLowerCase();

    acState.loading = true;
    renderAutocomplete();

    // Dedicated `@symbol:<query>` lookup via Repo Map.
    if (isSymbolMode) {
      let repoMap = null;
      try {
        repoMap = await getRepoMap({ focusQuery: normalizedQuery, maxTokens: 600, maxFiles: 10 });
      } catch {
        repoMap = null;
      }
      if (seq !== mentionRequestSeq || !acState.open || acState.mode !== 'mention') return;
      const files = Array.isArray(repoMap?.files) ? repoMap.files : [];
      const symbolItems = files
        .map((file) => {
          const relPath = normalizeRelPath(file?.path || '');
          if (!relPath) return null;
          const syms = Array.isArray(file.symbols) ? file.symbols : [];
          const symPreview = syms.slice(0, 5).join(', ');
          const metaParts = [];
          if (file.language) metaParts.push(file.language);
          if (symPreview) metaParts.push(symPreview);
          return {
            kind: 'symbol',
            type: 'symbol',
            path: relPath,
            name: `@symbol:${relPath}`,
            label: `@symbol:${relPath}`,
            badge: 'SYM',
            meta: metaParts.join(' · ') || '符号上下文',
            title: `@symbol:${relPath}${syms.length ? ` — ${syms.join(', ')}` : ''}`,
          };
        })
        .filter(Boolean);

      acState.loading = false;
      acState.items = symbolItems.slice(0, MAX_MENTION_ITEMS);
      acState.activeIndex = 0;
      renderAutocomplete();
      return;
    }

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
    const symbolHintPromise =
      !isDirQuery && normalizedQuery.length >= 2
        ? getRepoMap({ focusQuery: normalizedQuery, maxTokens: 600, maxFiles: 10 }).catch(() => null)
        : Promise.resolve(null);

    const [treeEntries, searchData, symbolData] = await Promise.all([
      treePromise,
      searchPromise,
      symbolHintPromise,
    ]);
    if (seq !== mentionRequestSeq || !acState.open || acState.mode !== 'mention') return;

    const merged = new Map();

    // 0. Built-in context mentions (`@git`, `@repomap`).
    if (!isDirQuery) {
      for (const builtin of BUILTIN_MENTIONS) {
        const hayName = builtin.name.toLowerCase();
        const hayMeta = builtin.meta.toLowerCase();
        if (
          !lowerQuery ||
          hayName.includes(lowerQuery) ||
          hayMeta.includes(lowerQuery) ||
          isFuzzySubsequence(hayName, lowerQuery)
        ) {
          merged.set(builtin.key, {
            ...builtin,
            type: builtin.kind,
          });
        }
      }
    }

    // 1. Add workspace tree path matches (substring or fuzzy subsequence).
    for (const entry of treeEntries) {
      const lowerPath = entry.path.toLowerCase();
      const lowerName = entry.name.toLowerCase();
      if (lowerQuery) {
        const matched =
          lowerPath.includes(lowerQuery) ||
          lowerName.includes(lowerQuery) ||
          isFuzzySubsequence(lowerName, lowerQuery) ||
          isFuzzySubsequence(lowerPath, lowerQuery);
        if (!matched) continue;
      }
      const key = `${entry.type === 'dir' ? 'dir' : 'file'}:${entry.path}`;
      if (!merged.has(key)) {
        merged.set(key, {
          ...entry,
          kind: entry.type === 'dir' ? 'dir' : 'file',
          label: entry.name || getBaseName(entry.path),
          badge: entry.type === 'dir' ? 'DIR' : 'FILE',
          meta: entry.path,
          title: entry.path,
        });
      }
    }

    // 2. Supplement with content/path matches from searchWorkspace.
    const matches = Array.isArray(searchData?.matches) ? searchData.matches : [];
    for (const m of matches) {
      const relPath = normalizeRelPath(m?.path);
      if (!relPath) continue;
      const key = `file:${relPath}`;
      const existing = merged.get(key);
      if (existing) {
        if (existing.line == null && m.line != null) existing.line = m.line;
        if (!existing.snippet && m.text) existing.snippet = String(m.text).trim();
      } else {
        merged.set(key, {
          path: relPath,
          name: getBaseName(relPath),
          label: getBaseName(relPath),
          kind: 'file',
          type: 'file',
          badge: 'FILE',
          meta: relPath,
          title: m.text ? `${relPath}:${m.line} — ${String(m.text).trim()}` : relPath,
          ext: '',
          line: m.line ?? null,
          snippet: m.text ? String(m.text).trim() : '',
        });
      }
    }

    // 3. Surface matching `@symbol:<path>` hits when query matches extracted symbols.
    const symbolFiles = Array.isArray(symbolData?.files) ? symbolData.files : [];
    for (const file of symbolFiles) {
      const relPath = normalizeRelPath(file?.path || '');
      if (!relPath) continue;
      const syms = Array.isArray(file.symbols) ? file.symbols : [];
      const matchingSyms = syms.filter((sym) => String(sym).toLowerCase().includes(lowerQuery));
      if (!matchingSyms.length) continue;
      const symKey = `symbol:${relPath}`;
      if (!merged.has(symKey)) {
        merged.set(symKey, {
          kind: 'symbol',
          type: 'symbol',
          path: relPath,
          name: `@symbol:${relPath}`,
          label: `@symbol:${relPath}`,
          badge: 'SYM',
          meta: matchingSyms.slice(0, 4).join(', '),
          title: `@symbol:${relPath} — ${matchingSyms.join(', ')}`,
        });
      }
    }

    const candidates = Array.from(merged.values());
    candidates.sort((a, b) => {
      const scoreDiff = scoreFileCandidate(a, lowerQuery) - scoreFileCandidate(b, lowerQuery);
      if (scoreDiff !== 0) return scoreDiff;
      const rank = (it) => (it.kind === 'git' || it.kind === 'repomap' ? 0 : it.kind === 'symbol' ? 1 : it.kind === 'file' ? 2 : 3);
      const rankDiff = rank(a) - rank(b);
      if (rankDiff !== 0) return rankDiff;
      return String(a.path || '').localeCompare(String(b.path || ''));
    });

    acState.loading = false;
    acState.items = candidates.slice(0, MAX_MENTION_ITEMS);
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

    // Strictly disable `@` workspace mentions in pure `chat` mode.
    if (isChatMode()) {
      if (acState.open) closeAutocomplete();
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
      const trimmedQuery = String(mentionTrigger.query || '').trim();
      const delay = !trimmedQuery
        ? 0
        : (/^symbol:/i.test(trimmedQuery) || trimmedQuery.length >= 2
          ? SYMBOL_DEBOUNCE_MS
          : MENTION_DEBOUNCE_MS);
      mentionDebounceTimer = setTimeout(() => {
        mentionDebounceTimer = null;
        fetchMentionCandidates(mentionTrigger.query);
      }, delay);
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
      if (item.kind === 'git' || item.kind === 'repomap' || item.kind === 'symbol') {
        closeAutocomplete();
        removeTriggerToken(trigger);
        addMentionChip(item);
        return;
      }
      const relPath = normalizeRelPath(item.path);
      if (!relPath) {
        closeAutocomplete();
        return;
      }
      if (item.type === 'dir' || item.kind === 'dir') {
        const dirToken = relPath.endsWith('/') ? relPath : `${relPath}/`;
        insertTextAtRange(trigger.start, trigger.end, `@${dirToken}`);
        // Immediately re-query so the user can drill down into the folder.
        acState.items = [];
        acState.loading = true;
        syncAutocomplete();
        return;
      }
      closeAutocomplete();
      removeTriggerToken(trigger);
      addMentionChip({ kind: 'file', path: relPath });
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

  async function resolveMentionItem(item) {
    if (item.kind === 'git') {
      const [overview, diffData] = await Promise.all([
        getGitOverview(),
        getGitDiff('').catch(() => ({ diff: '', truncated: false })),
      ]);
      if (!overview || overview.isRepo === false) {
        return { label: '@git', kind: 'git', body: 'Not a Git repository.' };
      }
      const lines = [];
      const aheadBehind = [];
      if (overview.ahead) aheadBehind.push(`ahead ${overview.ahead}`);
      if (overview.behind) aheadBehind.push(`behind ${overview.behind}`);
      lines.push(
        `Branch: ${overview.branch || 'HEAD'}${aheadBehind.length ? ` (${aheadBehind.join(', ')})` : ''}`
      );
      const changes = Array.isArray(overview.changes) ? overview.changes : [];
      if (!changes.length) {
        lines.push('Status: clean working tree');
      } else {
        lines.push(`Changes (${changes.length}):`);
        for (const ch of changes.slice(0, 40)) {
          lines.push(`  ${ch.status || ch.indexStatus || '?'} ${ch.path}`);
        }
        if (changes.length > 40) {
          lines.push(`  ... (+${changes.length - 40} more files)`);
        }
      }
      const diffText = String(diffData?.diff || '').trim();
      if (diffText) {
        lines.push('');
        lines.push('Diff summary:');
        lines.push(diffText);
      }
      return { label: '@git', kind: 'git', body: lines.join('\n') };
    }

    if (item.kind === 'repomap') {
      const res = await getRepoMap({ maxTokens: 1200 });
      const md = String(res?.markdown || '').trim();
      if (md) {
        return { label: '@repomap', kind: 'repomap', body: md };
      }
      const files = Array.isArray(res?.files) ? res.files : [];
      const fallback = files
        .map((f) => `- ${f.path}${Array.isArray(f.symbols) && f.symbols.length ? `: ${f.symbols.join(', ')}` : ''}`)
        .join('\n');
      return { label: '@repomap', kind: 'repomap', body: fallback || '(empty repo map)' };
    }

    if (item.kind === 'symbol') {
      const res = await getRepoMap({ focusQuery: item.path, maxTokens: 600, maxFiles: 10 });
      const files = Array.isArray(res?.files) ? res.files : [];
      const exact = files.find((f) => normalizeRelPath(f?.path || '') === item.path);
      if (exact) {
        const syms = Array.isArray(exact.symbols) ? exact.symbols : [];
        const meta = [exact.language, exact.lines ? `${exact.lines}L` : ''].filter(Boolean).join(', ');
        const body = syms.length
          ? `${exact.path}${meta ? ` (${meta})` : ''}\nSymbols: ${syms.join(', ')}`
          : `${exact.path}${meta ? ` (${meta})` : ''}\n(no extracted symbols)`;
        return { label: `@symbol:${item.path}`, kind: 'symbol', body };
      }
      const md = String(res?.markdown || '').trim();
      return { label: `@symbol:${item.path}`, kind: 'symbol', body: md || `(no symbols found for ${item.path})` };
    }

    if (item.kind === 'dir') {
      const data = await getWorkspaceTree(item.path, 2);
      const entries = flattenTreeEntries(data?.entries || []).slice(0, 120);
      const listing = entries.map((e) => `${e.type === 'dir' ? '[dir] ' : ''}${e.path}`).join('\n');
      return { label: item.path, kind: 'dir', body: listing || '(empty directory)' };
    }

    const fileData = await getWorkspaceFile(item.path);
    if (fileData?.isBinary) {
      return {
        label: item.path,
        kind: 'file',
        body: `[binary file: ${item.path} (${formatBytes(fileData.size)})]`,
      };
    }
    const content = String(fileData?.content ?? '');
    const body = fileData?.truncated ? `${content}\n... [truncated by server]` : content;
    return { label: fileData?.path || item.path, kind: 'file', body };
  }

  async function resolveMentionsBlock(mentionList) {
    if (isChatMode() || !Array.isArray(mentionList) || !mentionList.length) return '';
    const sections = [];
    let remainingBytes = MAX_MENTION_TOTAL_BYTES;
    let totalTruncatedNotified = false;

    for (const item of mentionList) {
      if (remainingBytes <= 256) {
        if (!totalTruncatedNotified) {
          totalTruncatedNotified = true;
          showToast('引用上下文已达到 24 KB 上限，后续条目已跳过', 'warning');
        }
        break;
      }
      try {
        const resolved = await resolveMentionItem(item);
        const openTag = `<context kind="${escapeXmlAttr(resolved.kind)}" label="${escapeXmlAttr(resolved.label)}">`;
        const closeTag = '</context>';
        const overhead = byteLengthUtf8(openTag) + byteLengthUtf8(closeTag) + 4;
        const itemBudget = Math.max(0, Math.min(MAX_MENTION_ITEM_BYTES, remainingBytes - overhead));
        if (itemBudget <= 0) break;
        const body = truncateToUtf8Bytes(resolved.body, itemBudget);
        const block = `${openTag}\n${body}\n${closeTag}`;
        sections.push(block);
        remainingBytes -= byteLengthUtf8(block) + 2;
      } catch (err) {
        const label = item.label || item.path || item.kind;
        showToast(`附加引用 ${label} 失败：${err?.message || '未知错误'}`, 'warning');
      }
    }

    if (!sections.length) return '';
    return `<attached_context>\n${sections.join('\n\n')}\n</attached_context>`;
  }

  function dispatchOutgoing(mode, text, attachments) {
    if (mode === 'queue') {
      if (typeof onQueue === 'function') {
        onQueue(text, attachments);
      } else if (typeof onSteer === 'function') {
        onSteer(text, attachments);
      } else if (typeof onFollowUp === 'function') {
        onFollowUp(text, attachments);
      }
      return;
    }
    if (typeof onSend === 'function') {
      onSend(text, attachments);
    }
  }

  function composeFinalText(text, demoRefs, contextBlock) {
    const parts = [];
    if (contextBlock) parts.push(contextBlock);
    if (demoRefs.length) {
      parts.push(
        demoRefs
          .map((d) => {
            const src = d.source === 'steam' ? 'Steam replays' : 'demos/';
            return `[CS2 Demo: ${d.name} | 来源: ${src} | 路径: ${d.path}]`;
          })
          .join('\n')
      );
    }
    if (text) parts.push(text);
    return parts.join('\n\n');
  }

  async function submitMessage(mode = 'send') {
    if (!input || isResolvingMentions) return;
    const allowSlash = mode === 'send';
    const text = input.value.trim();

    if (allowSlash && text) {
      const slash = parseSlashCommandInvocation(text);
      if (slash && SLASH_COMMAND_SET.has(slash.name) && typeof onSlashCommand === 'function') {
        recordPrompt(text);
        dispatchSlash(slash.name, slash.args, slash.raw);
        return;
      }
    }

    if (hasUploadingAttachments()) {
      showToast('附件正在上传，请稍候…', 'info');
      return;
    }

    const attachments = getPendingAttachments();
    const demoRefs = getPendingDemoRefs();
    const mentionList = isChatMode() ? [] : Array.from(mentions.values());
    if (!text && !attachments.length && !demoRefs.length && !mentionList.length) return;

    if (!mentionList.length) {
      const finalText = composeFinalText(text, demoRefs, '');
      if (text) recordPrompt(text);
      clearComposerInput();
      clearMentions();
      clearAttachments();
      dispatchOutgoing(mode, finalText, attachments);
      return;
    }

    isResolvingMentions = true;
    const prevStatus = statusEl?.textContent || '';
    const loadingMsg = '正在收集引用上下文…';
    setStatus(loadingMsg);
    try {
      const contextBlock = await resolveMentionsBlock(mentionList);
      const finalText = composeFinalText(text, demoRefs, contextBlock);
      if (!finalText && !attachments.length) {
        return;
      }
      if (text) recordPrompt(text);
      clearComposerInput();
      clearMentions();
      clearAttachments();
      dispatchOutgoing(mode, finalText, attachments);
    } finally {
      isResolvingMentions = false;
      if (statusEl && statusEl.textContent === loadingMsg) {
        setStatus(prevStatus);
      }
    }
  }

  function submitSend() {
    void submitMessage('send');
  }

  function submitQueue() {
    void submitMessage('queue');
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
      const trimmed = (input?.value || '').trim();
      const slash = parseSlashCommandInvocation(trimmed);
      if (slash && SLASH_COMMAND_SET.has(slash.name) && typeof onSlashCommand === 'function' && pendingAttachments.length === 0) {
        recordPrompt(trimmed);
        dispatchSlash(slash.name, slash.args, slash.raw);
        return;
      }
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
    if (mode === 'chat' && acState.open && acState.mode === 'mention') {
      closeAutocomplete();
    }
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
    getValue: () => (inputEl ? inputEl.value : ''),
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
