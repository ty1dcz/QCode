// Command Palette (Ctrl+K) and Settings Modal overlays (strictly XSS-safe DOM rendering).
import {
  compactSession,
  getCdpStatus,
  getHealth,
  getPermissions,
  getRuntimeSettings,
  getWorkspaceTree,
  listMcpServers,
  listSessions,
  saveRuntimeSettings,
  setPermissionMode,
} from './api.js';
import { getState, setState, showToast, subscribe } from './state.js';

const THEME_STORAGE_KEY = 'js-agent-theme';
const FILE_CACHE_TTL_MS = 30_000;
const MAX_PALETTE_RESULTS = 45;
const MAX_FILES_RESULTS = 20;
const MAX_SESSIONS_RESULTS = 10;

const SHORTCUTS = [
  { keys: 'Ctrl + K', desc: '打开命令面板（搜索命令 / 会话 / 文件）' },
  { keys: 'Ctrl + N', desc: '新建对话' },
  { keys: 'Ctrl + B', desc: '展开 / 折叠左侧边栏' },
  { keys: 'Ctrl + J', desc: '打开 / 隐藏底部终端' },
  { keys: 'Ctrl + I', desc: '展开 / 折叠右侧检视器' },
  { keys: 'Enter', desc: '发送消息（流式生成时立即插话）' },
  { keys: 'Shift + Enter', desc: '在输入框中换行' },
  { keys: '↑ / ↓', desc: '浏览终端历史或补全菜单项' },
  { keys: 'Esc', desc: '关闭当前弹窗、面板或补全菜单' },
];

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function formatContextWindowLabel(tokens) {
  const n = Number(tokens);
  const safe = Number.isFinite(n) && n >= 1024 ? Math.round(n) : 128000;
  if (safe >= 1_000_000) {
    const m = safe / 1_000_000;
    return Math.abs(m - Math.round(m)) < 0.08 ? `${Math.round(m)}M` : `${Number(m.toFixed(1))}M`;
  }
  if (safe >= 1024 && safe % 1024 === 0 && safe % 1000 !== 0) {
    const kBin = safe / 1024;
    if (kBin >= 1024) return `${Math.round(kBin / 1024)}M`;
    return `${kBin}k`;
  }
  return `${Math.round(safe / 1000)}k`;
}

function formatSearchProviderLabel(raw) {
  if (!raw) return 'duckduckgo';
  if (typeof raw === 'object') {
    const resolved = raw.resolvedProvider || raw.provider;
    if (resolved) return String(resolved);
    return 'duckduckgo';
  }
  return String(raw);
}

function applyTheme(theme) {
  const normalized = theme === 'light' ? 'light' : 'dark';
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', normalized);
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(THEME_STORAGE_KEY, normalized);
    }
  } catch {
    // Ignore storage errors.
  }
  setState({ theme: normalized });
  return normalized;
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const time = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(time)) return '';
  const diffSec = Math.floor((Date.now() - time) / 1000);
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const days = Math.floor(diffSec / 86400);
  if (days < 7) return `${days} 天前`;
  const d = new Date(time);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/**
 * Fuzzy match score & matched indices for highlighting.
 * Returns null if query does not match target.
 * @param {string} target
 * @param {string} query
 * @returns {{ score: number, indices: number[] } | null}
 */
function fuzzyMatch(target, query) {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, indices: [] };

  const text = String(target ?? '');
  const lower = text.toLowerCase();

  // Exact substring match gets top priority.
  const subIdx = lower.indexOf(q);
  if (subIdx !== -1) {
    const indices = [];
    for (let i = 0; i < q.length; i += 1) indices.push(subIdx + i);
    let score = 120 - subIdx * 0.5;
    if (subIdx === 0) score += 60;
    else if (/[\/\\_\-\s.]/.test(lower[subIdx - 1])) score += 35;
    score -= Math.min(20, (text.length - q.length) * 0.15);
    return { score, indices };
  }

  // Fallback character-by-character subsequence fuzzy match.
  const indices = [];
  let tIdx = 0;
  let score = 0;
  let consecutive = 0;

  for (let qIdx = 0; qIdx < q.length; qIdx += 1) {
    const ch = q[qIdx];
    const found = lower.indexOf(ch, tIdx);
    if (found === -1) return null;
    indices.push(found);

    if (found === 0) {
      score += 20;
    } else if (/[\/\\_\-\s.]/.test(lower[found - 1])) {
      score += 14;
    } else if (found === tIdx && qIdx > 0) {
      consecutive += 1;
      score += 10 + consecutive * 3;
    } else {
      consecutive = 0;
      score += 3;
    }

    tIdx = found + 1;
  }

  score -= Math.min(18, (text.length - q.length) * 0.1);
  return { score, indices };
}

/**
 * Append text with matched characters highlighted safely via <mark> elements.
 */
function appendHighlightedText(container, text, indices) {
  const str = String(text ?? '');
  if (!indices || indices.length === 0) {
    container.textContent = str;
    return;
  }
  const indexSet = new Set(indices);
  let i = 0;
  while (i < str.length) {
    const isHit = indexSet.has(i);
    let j = i + 1;
    while (j < str.length && indexSet.has(j) === isHit) j += 1;
    const slice = str.slice(i, j);
    if (isHit) {
      container.appendChild(createEl('mark', 'palette-match', slice));
    } else {
      container.appendChild(document.createTextNode(slice));
    }
    i = j;
  }
}

/**
 * Normalize flexible `actions` passed from main.js (array of descriptors or map of functions).
 * @param {any} rawActions
 */
function normalizeActions(rawActions) {
  if (Array.isArray(rawActions)) {
    return rawActions
      .filter((item) => item && typeof item.run === 'function')
      .map((item, idx) => ({
        id: item.id || `action-${idx}`,
        label: item.label || item.title || item.id || `Action ${idx + 1}`,
        subtitle: item.description || item.subtitle || '',
        shortcut: item.shortcut || '',
        keywords: item.keywords || '',
        group: item.group || '命令',
        run: item.run,
      }));
  }

  const map = rawActions && typeof rawActions === 'object' ? rawActions : {};
  const specs = [
    { key: 'newChat', id: 'new-chat', label: '新建对话', subtitle: '开始一个新的空白会话', shortcut: 'Ctrl+N', keywords: 'new chat create' },
    { key: 'compact', id: 'compact', label: '压缩当前上下文', subtitle: '总结早期对话并保留最近回合', shortcut: '', keywords: 'compact summarize context' },
    { key: 'clear', id: 'clear', label: '清空当前对话', subtitle: '重置当前会话历史消息', shortcut: '', keywords: 'clear reset delete' },
    { key: 'toggleTheme', id: 'toggle-theme', label: '切换深色 / 浅色主题', subtitle: '在 Dark 与 Light 模式间切换', shortcut: '', keywords: 'theme dark light' },
    { key: 'toggleTerminal', id: 'toggle-terminal', label: '切换底部终端', subtitle: '展开或收起集成终端抽屉', shortcut: 'Ctrl+J', keywords: 'terminal console shell' },
    { key: 'toggleInspector', id: 'toggle-inspector', label: '切换右侧检视器', subtitle: '展开或收起预览/差异/树/统计面板', shortcut: 'Ctrl+I', keywords: 'inspector right dock panel' },
    { key: 'toggleLeft', id: 'toggle-left', label: '切换左侧边栏', subtitle: '展开或收起左侧导航停靠区', shortcut: 'Ctrl+B', keywords: 'sidebar left dock' },
    { key: 'openSessions', id: 'open-sessions', label: '打开历史会话面板', subtitle: '浏览、切换或管理对话', shortcut: '', keywords: 'sessions history list' },
    { key: 'openExplorer', id: 'open-explorer', label: '打开文件浏览器', subtitle: '浏览工作区文件树', shortcut: '', keywords: 'explorer files tree' },
    { key: 'openGit', id: 'open-git', label: '打开 Git 变更面板', subtitle: '查看分支与未提交修改', shortcut: '', keywords: 'git diff status branch' },
    { key: 'openTools', id: 'open-tools', label: '打开工具与技能面板', subtitle: '查看已注册工具、Skills 与 AGENTS.md', shortcut: '', keywords: 'tools skills context' },
    { key: 'openSearch', id: 'open-search', label: '打开工作区搜索', subtitle: '按关键词搜索项目文件内容', shortcut: '', keywords: 'search find grep' },
    { key: 'openStats', id: 'open-stats', label: '查看性能与缓存统计', subtitle: '打开右侧 Telemetry & Cache 仪表板', shortcut: '', keywords: 'stats metrics ttft tps cache' },
    { key: 'openTree', id: 'open-tree', label: '查看会话树与分支', subtitle: '打开右侧 Session Tree 视图', shortcut: '', keywords: 'tree branch fork' },
    { key: 'openContext', id: 'open-context', label: '查看上下文与技能详情', subtitle: '打开右侧 Context & Skills 标签页', shortcut: '', keywords: 'context agents skill md' },
    { key: 'runTests', id: 'run-tests', label: '运行测试 (npm.cmd test)', subtitle: '在集成终端执行项目测试套件', shortcut: '', keywords: 'test npm run' },
    { key: 'switchPermissionMode', id: 'switch-permission-mode', label: '切换权限模式（只读 / 询问 / 自动）', subtitle: '循环切换当前工具审批策略', shortcut: '', keywords: 'permission mode read-only ask auto 权限 只读 询问 自动' },
    { key: 'toggleWorkMode', id: 'toggle-work-mode', label: '切换计划 / 执行模式', subtitle: '在 plan（只规划）与 build（执行）之间切换', shortcut: '', keywords: 'plan build work mode 计划 执行' },
    { key: 'openProcesses', id: 'open-processes', label: '查看后台进程', subtitle: '检查后台运行任务日志、输入 stdin 或停止进程', shortcut: '', keywords: 'process background task logs kill 后台 进程 任务' },
    { key: 'openCheckpoints', id: 'open-checkpoints', label: '查看文件快照与回滚', subtitle: '查看本会话各轮修改 diff 并一键撤销', shortcut: '', keywords: 'checkpoint snapshot rollback undo diff 快照 回滚 撤销' },
    { key: 'openWorktrees', id: 'open-worktrees', label: 'Git Worktree 隔离管理', subtitle: '创建隔离 worktree 执行重构、查看 Diff、合并或丢弃', shortcut: '', keywords: 'worktree git branch isolate merge diff 隔离 分支 合并' },
    { key: 'openMcpServers', id: 'open-mcp-servers', label: 'MCP 服务器管理', subtitle: '配置、连接、断开或删除外部 stdio / HTTP / SSE MCP 工具服务', shortcut: '', keywords: 'mcp server stdio http sse tools 服务器 工具' },
    { key: 'openCdp', id: 'open-cdp', label: 'CDP 浏览器 / 连接 Chrome', subtitle: '连接本机 Chrome / Edge 远程调试端口，查看标签页与聊天模式授权', shortcut: '', keywords: 'cdp chrome edge browser debug port 9222 浏览器 调试 远程 连接 标签页' },
    { key: 'openUsage', id: 'open-usage', label: '用量与模型窗口', subtitle: '查看 Token 用量、估算费用与上下文窗口/单价覆写', shortcut: '', keywords: 'usage tokens cost price context window model meta 用量 费用 窗口 单价 模型' },
    { key: 'openSearchConfig', id: 'open-search-config', label: '联网搜索配置', subtitle: '配置 Tavily / Brave / Serper / SearXNG / DuckDuckGo 搜索提供方', shortcut: '', keywords: 'search web tavily brave serper searxng duckduckgo 联网 搜索 配置' },
    { key: 'openAutomation', id: 'open-automation', label: '自动化 / Hooks / 故障转移', subtitle: '管理改后 Hooks、定时任务、模型故障转移链与可选能力', shortcut: '', keywords: 'automation hooks cron schedule task fallback lsp docker pty 自动化 定时 故障转移' },
    { key: 'openSettings', id: 'open-settings', label: '打开设置与运行环境', subtitle: '查看模型、存储、工具包与快捷键', shortcut: '', keywords: 'settings config health' },
  ];

  const list = [];
  for (const spec of specs) {
    if (typeof map[spec.key] === 'function') {
      list.push({
        id: spec.id,
        label: spec.label,
        subtitle: spec.subtitle,
        shortcut: spec.shortcut,
        keywords: spec.keywords,
        group: '命令',
        run: map[spec.key],
      });
    }
  }

  // Also include any custom action objects passed directly inside the map.
  const knownKeys = new Set(specs.map((s) => s.key));
  for (const [key, value] of Object.entries(map)) {
    if (knownKeys.has(key)) continue;
    if (value && typeof value.run === 'function') {
      list.push({
        id: value.id || key,
        label: value.label || key,
        subtitle: value.description || value.subtitle || '',
        shortcut: value.shortcut || '',
        keywords: value.keywords || '',
        group: value.group || '命令',
        run: value.run,
      });
    }
  }

  return list;
}

function flattenTreeFiles(entries, out = []) {
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    if (!entry) continue;
    if (entry.type === 'file' && entry.path) {
      out.push({ path: entry.path, name: entry.name || entry.path, ext: entry.ext || '' });
    } else if (entry.type === 'dir' && Array.isArray(entry.children)) {
      flattenTreeFiles(entry.children, out);
    }
  }
  return out;
}

function getBasename(relPath) {
  const parts = String(relPath || '').split(/[\\/]/);
  return parts[parts.length - 1] || relPath;
}

/**
 * Initialize Command Palette (`#palette-overlay`) and Settings Modal (`#settings-overlay`).
 * @param {{ actions?: any, onOpenFile?: (path: string) => void, onSelectSession?: (sessionId: string) => void, onBeforeOpenPalette?: () => void }} [options]
 */
export function initOverlays({ actions, onOpenFile, onSelectSession, onBeforeOpenPalette } = {}) {
  const paletteOverlay = document.getElementById('palette-overlay');
  const paletteInput = document.getElementById('palette-input');
  const paletteList = document.getElementById('palette-list');
  const openPaletteBtn = document.getElementById('open-palette');

  const settingsOverlay = document.getElementById('settings-overlay');
  const settingsBody = document.getElementById('settings-body');
  const openSettingsBtn = document.getElementById('open-settings');
  const closeSettingsBtn = document.getElementById('close-settings');
  const settingsUpdateBadge = document.getElementById('settings-update-badge');
  const sidebarUpdateBadge = document.getElementById('sidebar-update-badge');
  const toggleLeftBtn = document.getElementById('toggle-left');
  const DEFAULT_SETTINGS_TITLE = openSettingsBtn?.getAttribute('title') || '设置与运行环境';
  const DEFAULT_SETTINGS_ARIA = openSettingsBtn?.getAttribute('aria-label') || '打开设置';
  const DEFAULT_TOGGLE_LEFT_TITLE = toggleLeftBtn?.getAttribute('title') || '展开/折叠左侧面板 (Ctrl+B)';

  const normalizedActions = normalizeActions(actions);
  const actionMap = !Array.isArray(actions) && actions && typeof actions === 'object' ? actions : {};

  let previousFocusEl = null;
  let visibleItems = [];
  let selectedIndex = 0;

  let cachedFiles = [];
  let filesFetchedAt = 0;
  let filesLoading = false;
  let filesSeq = 0;
  let lastWorkspaceRoot = getState('health')?.workspaceRoot || '';
  let sessionsFetching = false;
  let settingsLoading = false;
  let settingsError = '';

  const API_PROTOCOL_OPTIONS = [
    { value: 'chat_completions', label: 'Chat Completions（默认）' },
    { value: 'responses', label: 'OpenAI Responses API（/v1/responses）' },
  ];

  const EXEC_POLICY_MAX_RULES = 50;
  const EXEC_POLICY_DECISION_OPTIONS = [
    { value: 'allow', label: 'allow 放行' },
    { value: 'prompt', label: 'prompt 询问' },
    { value: 'forbidden', label: 'forbidden 禁止' },
  ];
  const EXEC_POLICY_DECISION_SET = new Set(['allow', 'prompt', 'forbidden']);

  function normalizeApiProtocol(value) {
    return value === 'responses' ? 'responses' : 'chat_completions';
  }

  function normalizeExecPolicyDecision(value) {
    return EXEC_POLICY_DECISION_SET.has(value) ? value : 'prompt';
  }

  function normalizeExecPolicyRules(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const rule of raw) {
      if (!rule || typeof rule !== 'object') continue;
      const prefix = Array.isArray(rule.prefix)
        ? rule.prefix.map((p) => String(p ?? '').trim()).filter(Boolean)
        : typeof rule.prefix === 'string'
          ? rule.prefix.trim().split(/\s+/).filter(Boolean)
          : [];
      if (prefix.length === 0) continue;
      const item = {
        decision: normalizeExecPolicyDecision(rule.decision),
        prefix,
      };
      if (typeof rule.id === 'string' && rule.id.trim()) {
        item.id = rule.id.trim();
      }
      if (typeof rule.reason === 'string' && rule.reason.trim()) {
        item.reason = rule.reason.trim();
      }
      out.push(item);
      if (out.length >= EXEC_POLICY_MAX_RULES) break;
    }
    return out;
  }

  let runtimeSettings = {
    maxToolRounds: 0,
    deferredToolsEnabled: true,
    apiProtocol: 'chat_completions',
    execPolicyRules: [],
  };
  let runtimeDraft = {
    maxToolRounds: '0',
    deferredToolsEnabled: true,
    apiProtocol: 'chat_completions',
  };
  let execPolicyDraft = {
    decision: 'allow',
    prefix: '',
    reason: '',
  };
  let runtimeDraftDirty = false;
  let runtimeBusy = false;
  let runtimeMessage = '';
  let runtimeMessageIsError = false;
  let execPolicyMessage = '';
  let execPolicyMessageIsError = false;

  function syncRuntimeDraft(data) {
    if (!data || typeof data !== 'object') return;
    const maxRounds = Number(data.maxToolRounds);
    const normalizedRounds = Number.isFinite(maxRounds) && maxRounds >= 0 ? Math.round(maxRounds) : 0;
    const deferred = data.deferredToolsEnabled !== false;
    const apiProtocol = data.apiProtocol !== undefined
      ? normalizeApiProtocol(data.apiProtocol)
      : runtimeSettings.apiProtocol;
    const execPolicyRules = data.execPolicyRules !== undefined
      ? normalizeExecPolicyRules(data.execPolicyRules)
      : runtimeSettings.execPolicyRules;
    runtimeSettings = {
      maxToolRounds: normalizedRounds,
      deferredToolsEnabled: deferred,
      apiProtocol,
      execPolicyRules,
    };
    if (!runtimeDraftDirty) {
      runtimeDraft.maxToolRounds = String(normalizedRounds);
    }
    runtimeDraft.deferredToolsEnabled = deferred;
    runtimeDraft.apiProtocol = apiProtocol;
  }

  async function persistExecPolicyRules(nextRules, successText, { clearDraft = false } = {}) {
    runtimeBusy = true;
    execPolicyMessage = '';
    execPolicyMessageIsError = false;
    renderSettings();
    try {
      const res = await saveRuntimeSettings({ execPolicyRules: nextRules });
      syncRuntimeDraft(res || {
        maxToolRounds: runtimeSettings.maxToolRounds,
        deferredToolsEnabled: runtimeSettings.deferredToolsEnabled,
        apiProtocol: runtimeSettings.apiProtocol,
        execPolicyRules: nextRules,
      });
      if (clearDraft) {
        execPolicyDraft.prefix = '';
        execPolicyDraft.reason = '';
      }
      execPolicyMessage = successText;
      execPolicyMessageIsError = false;
      showToast(successText, 'success', 1800);
    } catch (err) {
      execPolicyMessage = `保存规则失败：${err?.message || '未知错误'}`;
      execPolicyMessageIsError = true;
      showToast(execPolicyMessage, 'error');
    } finally {
      runtimeBusy = false;
      if (getState('settingsOpen')) renderSettings();
    }
  }

  const hasDesktopUpdater =
    typeof window !== 'undefined' &&
    typeof window.desktopAPI?.getUpdaterState === 'function';
  let updaterState = null;
  let updaterBusy = false;
  let updaterBusyAction = '';
  let updaterFormOpen = false;
  let updaterMessage = '';
  let updaterMessageIsError = false;
  let updaterDraft = {
    sourceType: 'github',
    repoSlug: 'ty1dcz/QCode',
    genericUrl: '',
    token: '',
    clearToken: false,
    autoCheck: true,
    allowPrerelease: false,
  };
  let updaterDraftDirty = false;
  let lastNotifiedUpdateKey = '';

  function syncUpdateBadge(snap, { notify = false } = {}) {
    const status = snap?.status || 'idle';
    const ver = typeof snap?.availableVersion === 'string' ? snap.availableVersion.trim() : '';
    const verLabel = ver ? `v${ver}` : '新版本';
    const isDownloading = status === 'downloading';
    const hasActionableUpdate = status === 'available' || isDownloading || status === 'downloaded';

    for (const dot of [settingsUpdateBadge, sidebarUpdateBadge]) {
      if (!dot) continue;
      dot.hidden = !hasActionableUpdate;
      dot.classList.toggle('is-downloading', isDownloading);
      if (hasActionableUpdate) {
        dot.setAttribute('data-status', status);
      } else {
        dot.removeAttribute('data-status');
      }
    }

    if (!openSettingsBtn) return;

    if (status === 'available') {
      const msg = `发现新版本 ${verLabel}（点击打开设置更新）`;
      openSettingsBtn.setAttribute('title', msg);
      openSettingsBtn.setAttribute('aria-label', msg);
      toggleLeftBtn?.setAttribute('title', `${DEFAULT_TOGGLE_LEFT_TITLE} · 发现新版本 ${verLabel}`);
      const notifyKey = `available:${ver || 'latest'}`;
      if (notify && lastNotifiedUpdateKey !== notifyKey) {
        lastNotifiedUpdateKey = notifyKey;
        showToast(`发现新版本 ${verLabel}，点击左下角设置图标查看`, 'info', 4500);
      }
      return;
    }

    if (isDownloading) {
      const pct = Math.max(0, Math.min(100, Number(snap?.progressPercent) || 0)).toFixed(0);
      const msg = `新版本 ${verLabel} 下载中（${pct}%）…`;
      openSettingsBtn.setAttribute('title', msg);
      openSettingsBtn.setAttribute('aria-label', msg);
      toggleLeftBtn?.setAttribute('title', `${DEFAULT_TOGGLE_LEFT_TITLE} · ${msg}`);
      return;
    }

    if (status === 'downloaded') {
      const msg = `新版本 ${verLabel} 已下载，点击打开设置重启安装`;
      openSettingsBtn.setAttribute('title', msg);
      openSettingsBtn.setAttribute('aria-label', msg);
      toggleLeftBtn?.setAttribute('title', `${DEFAULT_TOGGLE_LEFT_TITLE} · ${verLabel} 待重启安装`);
      const notifyKey = `downloaded:${ver || 'latest'}`;
      if (notify && lastNotifiedUpdateKey !== notifyKey) {
        lastNotifiedUpdateKey = notifyKey;
        showToast(`新版本 ${verLabel} 已下载完成，打开设置即可重启安装`, 'success', 5000);
      }
      return;
    }

    openSettingsBtn.setAttribute('title', DEFAULT_SETTINGS_TITLE);
    openSettingsBtn.setAttribute('aria-label', DEFAULT_SETTINGS_ARIA);
    toggleLeftBtn?.setAttribute('title', DEFAULT_TOGGLE_LEFT_TITLE);
  }

  function applyUpdaterState(snap, { notify = false } = {}) {
    if (!snap || typeof snap !== 'object') return;
    updaterState = snap;
    syncUpdaterDraftFromState(snap);
    syncUpdateBadge(snap, { notify });
    if (getState('settingsOpen')) renderSettings();
  }

  function syncUpdaterDraftFromState(snap) {
    if (!snap?.config || updaterDraftDirty) return;
    const cfg = snap.config;
    updaterDraft = {
      sourceType: cfg.sourceType === 'generic' ? 'generic' : 'github',
      repoSlug: `${cfg.owner || 'ty1dcz'}/${cfg.repo || 'QCode'}`,
      genericUrl: cfg.genericUrl || '',
      token: '',
      clearToken: false,
      autoCheck: cfg.autoCheck !== false,
      allowPrerelease: Boolean(cfg.allowPrerelease),
    };
  }

  async function refreshUpdaterState({ notify = false } = {}) {
    if (!hasDesktopUpdater) {
      syncUpdateBadge(null);
      return;
    }
    try {
      const snap = await window.desktopAPI.getUpdaterState();
      if (snap && typeof snap === 'object') {
        applyUpdaterState(snap, { notify });
      }
    } catch (err) {
      updaterMessage = `读取更新状态失败：${err?.message || '未知错误'}`;
      updaterMessageIsError = true;
      if (getState('settingsOpen')) renderSettings();
    }
  }

  if (hasDesktopUpdater && typeof window.desktopAPI?.onUpdaterState === 'function') {
    window.desktopAPI.onUpdaterState((snap) => {
      applyUpdaterState(snap, { notify: true });
    });
  }
  if (hasDesktopUpdater) {
    refreshUpdaterState({ notify: true });
  }

  function formatBytesCompact(bytes) {
    const num = Number(bytes) || 0;
    if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
    if (num >= 1024) return `${(num / 1024).toFixed(0)} KB`;
    return `${num} B`;
  }

  function buildUpdaterSection() {
    const section = createEl('section', 'settings-section');
    const head = createEl('div', 'updater-section-head');
    head.appendChild(createEl('h3', 'settings-section-title', '软件更新'));

    if (!hasDesktopUpdater) {
      section.appendChild(head);
      const note = createEl(
        'div',
        'settings-kv updater-card',
        ''
      );
      note.appendChild(createEl('span', 'settings-k', '当前在浏览器模式运行，应用内更新仅在 Q 桌面客户端中可用。'));
      section.appendChild(note);
      return section;
    }

    const cfgToggleBtn = createEl(
      'button',
      'ghost-button small-button',
      updaterFormOpen ? '收起更新源配置' : '配置更新源'
    );
    cfgToggleBtn.type = 'button';
    cfgToggleBtn.addEventListener('click', () => {
      updaterFormOpen = !updaterFormOpen;
      if (updaterFormOpen) {
        updaterDraftDirty = false;
        syncUpdaterDraftFromState(updaterState);
      }
      renderSettings();
    });
    head.appendChild(cfgToggleBtn);
    section.appendChild(head);

    const card = createEl('div', 'settings-kv updater-card');
    const snap = updaterState || {
      status: 'idle',
      currentVersion: '1.0.0',
      supported: true,
      isPackaged: true,
      config: { sourceType: 'github', owner: 'ty1dcz', repo: 'QCode', hasToken: false, tokenSource: 'none' },
    };
    const cfg = snap.config || {};
    const statusMap = {
      idle: { label: '就绪', cls: '' },
      checking: { label: '检查中…', cls: 'is-warn' },
      available: { label: `发现 v${snap.availableVersion || ''}`, cls: 'is-ok' },
      'not-available': { label: '已是最新', cls: 'is-ok' },
      downloading: { label: '下载中…', cls: 'is-warn' },
      downloaded: { label: '待重启安装', cls: 'is-ok' },
      error: { label: '更新异常', cls: 'is-danger' },
      disabled: { label: '开发模式', cls: 'is-warn' },
    };
    const badgeInfo = statusMap[snap.status] || statusMap.idle;

    const topRow = createEl('div', 'updater-header-row');
    const versionInfo = createEl('div', 'updater-version-info');
    versionInfo.appendChild(
      createEl('span', 'settings-v', `当前版本 v${snap.currentVersion || '—'}`)
    );
    const sourceText = cfg.sourceType === 'generic'
      ? `Generic: ${cfg.genericUrl || '未配置'}`
      : `GitHub: ${cfg.owner || 'ty1dcz'}/${cfg.repo || 'QCode'} · Token ${
          cfg.tokenSource === 'dpapi'
            ? '已加密保存'
            : cfg.tokenSource === 'env'
              ? '来自环境变量'
              : '未配置'
        }`;
    versionInfo.appendChild(createEl('span', 'settings-k', sourceText));
    topRow.append(versionInfo, createEl('span', `agent-status-pill ${badgeInfo.cls}`, badgeInfo.label));
    card.appendChild(topRow);

    if (snap.status === 'downloading') {
      const pct = Math.max(0, Math.min(100, Number(snap.progressPercent) || 0));
      const track = createEl('div', 'updater-progress-track');
      const fill = createEl('div', 'updater-progress-fill');
      fill.style.width = `${pct.toFixed(1)}%`;
      track.appendChild(fill);
      card.appendChild(track);
      const speedText = snap.bytesPerSecond > 0 ? `${formatBytesCompact(snap.bytesPerSecond)}/s` : '计算中…';
      const detail = `${pct.toFixed(1)}% · ${formatBytesCompact(snap.transferredBytes)} / ${formatBytesCompact(snap.totalBytes)} · ${speedText}`;
      card.appendChild(createEl('span', 'settings-k tabular-nums', detail));
    }

    if (snap.releaseNotes && (snap.status === 'available' || snap.status === 'downloaded')) {
      const notes = createEl('pre', 'updater-notes', snap.releaseNotes);
      card.appendChild(notes);
    }

    if (snap.error) {
      card.appendChild(createEl('div', 'updater-feedback is-error', snap.error));
    } else if (cfg.storageWarning) {
      card.appendChild(createEl('div', 'updater-feedback is-error', cfg.storageWarning));
    } else if (updaterMessage) {
      card.appendChild(
        createEl('div', `updater-feedback${updaterMessageIsError ? ' is-error' : ' is-ok'}`, updaterMessage)
      );
    } else if (snap.status === 'not-available') {
      card.appendChild(
        createEl('div', 'updater-feedback is-ok', `当前已是最新版本（v${snap.currentVersion}）。`)
      );
    } else if (snap.status === 'downloaded') {
      card.appendChild(
        createEl('div', 'updater-feedback is-ok', `v${snap.availableVersion} 已下载并校验完成，点击重启即可覆盖安装（个人数据保留在 %APPDATA%\\Q\\）。`)
      );
    }

    const actions = createEl('div', 'updater-actions');
    const checkBtn = createEl(
      'button',
      'ghost-button small-button',
      snap.status === 'checking' ? '检查中…' : '检查更新'
    );
    checkBtn.type = 'button';
    checkBtn.disabled = updaterBusy || snap.status === 'checking' || snap.status === 'downloading';
    checkBtn.addEventListener('click', async () => {
      updaterBusy = true;
      updaterBusyAction = 'check';
      updaterMessage = '';
      updaterMessageIsError = false;
      renderSettings();
      try {
        const res = await window.desktopAPI.checkForUpdates();
        if (res?.state) applyUpdaterState(res.state, { notify: false });
        if (res && res.ok === false) {
          updaterMessage = res.error || '检查更新失败。';
          updaterMessageIsError = true;
        }
      } catch (err) {
        updaterMessage = err?.message || '检查更新失败。';
        updaterMessageIsError = true;
      } finally {
        updaterBusy = false;
        updaterBusyAction = '';
        if (getState('settingsOpen')) renderSettings();
      }
    });
    actions.appendChild(checkBtn);

    if (snap.status === 'available') {
      const dlBtn = createEl('button', 'updater-primary-btn', `下载 v${snap.availableVersion}`);
      dlBtn.type = 'button';
      dlBtn.disabled = updaterBusy;
      dlBtn.addEventListener('click', async () => {
        updaterBusy = true;
        updaterBusyAction = 'download';
        updaterMessage = '';
        updaterMessageIsError = false;
        renderSettings();
        try {
          const res = await window.desktopAPI.downloadUpdate();
          if (res?.state) applyUpdaterState(res.state, { notify: false });
          if (res && res.ok === false) {
            updaterMessage = res.error || '下载更新失败。';
            updaterMessageIsError = true;
          }
        } catch (err) {
          updaterMessage = err?.message || '下载更新失败。';
          updaterMessageIsError = true;
        } finally {
          updaterBusy = false;
          updaterBusyAction = '';
          if (getState('settingsOpen')) renderSettings();
        }
      });
      actions.appendChild(dlBtn);
    }

    if (snap.status === 'downloaded') {
      const installBtn = createEl('button', 'updater-primary-btn', '立即重启并安装');
      installBtn.type = 'button';
      installBtn.disabled = updaterBusy || !snap.canInstall;
      installBtn.addEventListener('click', async () => {
        updaterBusy = true;
        updaterBusyAction = 'install';
        updaterMessage = '';
        updaterMessageIsError = false;
        renderSettings();
        try {
          const res = await window.desktopAPI.installUpdate();
          if (res && res.ok === false) {
            updaterMessage = res.error || '启动安装程序失败。';
            updaterMessageIsError = true;
            updaterBusy = false;
            updaterBusyAction = '';
          }
        } catch (err) {
          updaterMessage = err?.message || '启动安装程序失败。';
          updaterMessageIsError = true;
          updaterBusy = false;
          updaterBusyAction = '';
        }
        if (getState('settingsOpen')) renderSettings();
      });
      actions.appendChild(installBtn);
    }

    card.appendChild(actions);

    if (updaterFormOpen) {
      const form = createEl('div', 'updater-form');

      const typeRow = createEl('div', 'theme-switcher');
      for (const opt of [
        { id: 'github', label: 'GitHub Releases' },
        { id: 'generic', label: '自定义 Generic 源' },
      ]) {
        const isActiveType = updaterDraft.sourceType === opt.id;
        const btn = createEl(
          'button',
          `theme-option${isActiveType ? ' is-active' : ''}`,
          opt.label
        );
        btn.type = 'button';
        btn.disabled = updaterBusy;
        btn.setAttribute('aria-pressed', isActiveType ? 'true' : 'false');
        btn.addEventListener('click', () => {
          if (updaterDraft.sourceType === opt.id) return;
          updaterDraft.sourceType = opt.id;
          updaterDraftDirty = true;
          renderSettings();
        });
        typeRow.appendChild(btn);
      }
      form.appendChild(typeRow);

      if (updaterDraft.sourceType === 'github') {
        const repoField = createEl('label', 'updater-field');
        repoField.appendChild(createEl('span', 'settings-k', 'GitHub 仓库 (owner/repo)'));
        const repoInput = createEl('input', 'updater-input');
        repoInput.type = 'text';
        repoInput.disabled = updaterBusy;
        repoInput.placeholder = 'ty1dcz/QCode';
        repoInput.value = updaterDraft.repoSlug;
        repoInput.addEventListener('input', () => {
          updaterDraft.repoSlug = repoInput.value;
          updaterDraftDirty = true;
        });
        repoField.appendChild(repoInput);
        form.appendChild(repoField);

        const tokenField = createEl('label', 'updater-field');
        tokenField.appendChild(
          createEl(
            'span',
            'settings-k',
            '私有仓库只读 Token（Fine-grained PAT，仅需 Contents: Read；通过 Windows DPAPI 加密保存，留空保持不变）'
          )
        );
        let clearCb = null;
        const tokenInput = createEl('input', 'updater-input');
        tokenInput.type = 'password';
        tokenInput.disabled = updaterBusy;
        tokenInput.autocomplete = 'off';
        tokenInput.placeholder = cfg.tokenSource === 'dpapi'
          ? '已加密保存（输入新 Token 可覆盖）'
          : 'github_pat_...（公开仓库或已设 GH_TOKEN 可留空）';
        tokenInput.value = updaterDraft.token;
        tokenInput.addEventListener('input', () => {
          updaterDraft.token = tokenInput.value;
          if (tokenInput.value) {
            updaterDraft.clearToken = false;
            if (clearCb) clearCb.checked = false;
          }
          updaterDraftDirty = true;
        });
        tokenField.appendChild(tokenInput);
        form.appendChild(tokenField);

        if (cfg.tokenSource === 'dpapi') {
          const clearRow = createEl('label', 'updater-checkbox');
          clearCb = document.createElement('input');
          clearCb.type = 'checkbox';
          clearCb.disabled = updaterBusy;
          clearCb.checked = Boolean(updaterDraft.clearToken);
          clearCb.addEventListener('change', () => {
            updaterDraft.clearToken = clearCb.checked;
            if (clearCb.checked) {
              updaterDraft.token = '';
              tokenInput.value = '';
            }
            updaterDraftDirty = true;
          });
          clearRow.append(clearCb, createEl('span', 'settings-k', '清除已保存的 GitHub Token'));
          form.appendChild(clearRow);
        }
      } else {
        const urlField = createEl('label', 'updater-field');
        urlField.appendChild(createEl('span', 'settings-k', '更新源目录 URL（需包含 latest.yml、安装包 .exe 和 .blockmap，仅限 HTTPS 或本机回环）'));
        const urlInput = createEl('input', 'updater-input');
        urlInput.type = 'url';
        urlInput.disabled = updaterBusy;
        urlInput.placeholder = 'https://updates.example.com/q/';
        urlInput.value = updaterDraft.genericUrl;
        urlInput.addEventListener('input', () => {
          updaterDraft.genericUrl = urlInput.value;
          updaterDraftDirty = true;
        });
        urlField.appendChild(urlInput);
        form.appendChild(urlField);
      }

      const autoRow = createEl('label', 'updater-checkbox');
      const autoCb = document.createElement('input');
      autoCb.type = 'checkbox';
      autoCb.disabled = updaterBusy;
      autoCb.checked = Boolean(updaterDraft.autoCheck);
      autoCb.addEventListener('change', () => {
        updaterDraft.autoCheck = autoCb.checked;
        updaterDraftDirty = true;
      });
      autoRow.append(autoCb, createEl('span', 'settings-k', '启动时自动检查更新（仅在已配置更新源/Token 时静默执行）'));
      form.appendChild(autoRow);

      const preRow = createEl('label', 'updater-checkbox');
      const preCb = document.createElement('input');
      preCb.type = 'checkbox';
      preCb.disabled = updaterBusy;
      preCb.checked = Boolean(updaterDraft.allowPrerelease);
      preCb.addEventListener('change', () => {
        updaterDraft.allowPrerelease = preCb.checked;
        updaterDraftDirty = true;
      });
      preRow.append(preCb, createEl('span', 'settings-k', '允许接收预发布版本（Pre-release）'));
      form.appendChild(preRow);

      const saveRow = createEl('div', 'updater-actions');
      const saveBtn = createEl(
        'button',
        'updater-primary-btn',
        updaterBusy && updaterBusyAction === 'save' ? '保存中…' : '保存更新配置'
      );
      saveBtn.type = 'button';
      saveBtn.disabled = updaterBusy;
      saveBtn.addEventListener('click', async () => {
        updaterBusy = true;
        updaterBusyAction = 'save';
        updaterMessage = '';
        updaterMessageIsError = false;
        renderSettings();
        try {
          const res = await window.desktopAPI.saveUpdaterConfig({
            sourceType: updaterDraft.sourceType,
            repoSlug: updaterDraft.repoSlug,
            genericUrl: updaterDraft.genericUrl,
            token: updaterDraft.token,
            clearToken: updaterDraft.clearToken,
            autoCheck: updaterDraft.autoCheck,
            allowPrerelease: updaterDraft.allowPrerelease,
          });
          if (res?.ok === false) {
            updaterMessage = res.error || '保存配置失败。';
            updaterMessageIsError = true;
          } else {
            updaterDraftDirty = false;
            updaterDraft.token = '';
            updaterDraft.clearToken = false;
            if (res?.state) {
              updaterState = res.state;
              syncUpdateBadge(res.state, { notify: false });
            }
            syncUpdaterDraftFromState(updaterState);
            updaterMessage = '更新配置已保存。';
            updaterMessageIsError = false;
            updaterFormOpen = false;
          }
        } catch (err) {
          updaterMessage = err?.message || '保存配置失败。';
          updaterMessageIsError = true;
        } finally {
          updaterBusy = false;
          updaterBusyAction = '';
          if (getState('settingsOpen')) renderSettings();
        }
      });
      saveRow.appendChild(saveBtn);
      form.appendChild(saveRow);

      card.appendChild(form);
    }

    section.appendChild(card);
    return section;
  }

  function ensureFilesLoaded() {
    const now = Date.now();
    if (filesLoading || (cachedFiles.length > 0 && now - filesFetchedAt < FILE_CACHE_TTL_MS)) {
      return;
    }
    const mySeq = ++filesSeq;
    filesLoading = true;
    getWorkspaceTree('', 4)
      .then((data) => {
        if (mySeq !== filesSeq) return;
        const flat = [];
        const entries = Array.isArray(data?.entries) ? data.entries : [];

        for (const entry of entries) {
          if (!entry) continue;
          if (entry.type === 'file' && entry.path) {
            flat.push({
              path: entry.path,
              name: entry.name || getBasename(entry.path),
              ext: entry.ext || '',
            });
          } else if (entry.type === 'dir' && Array.isArray(entry.children)) {
            flattenTreeFiles(entry.children, flat);
          }
        }

        const seen = new Set();
        cachedFiles = flat.filter((f) => {
          if (!f.path || seen.has(f.path)) return false;
          seen.add(f.path);
          return true;
        });
        filesFetchedAt = Date.now();
        if (getState('paletteOpen')) {
          renderPaletteList();
        }
      })
      .catch(() => {
        // Keep palette usable for commands and sessions even if workspace tree fails.
      })
      .finally(() => {
        if (mySeq === filesSeq) {
          filesLoading = false;
        }
      });
  }

  function ensureSessionsLoaded() {
    const existing = getState('sessions');
    if (sessionsFetching || (Array.isArray(existing) && existing.length > 0)) return;
    sessionsFetching = true;
    listSessions(30)
      .then((data) => {
        const list = Array.isArray(data?.sessions) ? data.sessions : Array.isArray(data) ? data : [];
        if (list.length > 0) {
          setState({ sessions: list });
          if (getState('paletteOpen')) {
            renderPaletteList();
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        sessionsFetching = false;
      });
  }

  function buildPaletteItems(rawQuery) {
    const commandsOnly = rawQuery.trimStart().startsWith('>');
    const query = commandsOnly ? rawQuery.trimStart().slice(1).trim() : rawQuery.trim();
    const groups = [];

    // 1. Workbench actions / commands
    const actionMatches = [];
    for (const action of normalizedActions) {
      if (action.id === 'toggle-work-mode' && getState('sessionMode') === 'chat') {
        continue;
      }
      const labelMatch = fuzzyMatch(action.label, query);
      const kwMatch = query ? fuzzyMatch(`${action.subtitle} ${action.keywords}`, query) : null;
      if (!query || labelMatch || kwMatch) {
        actionMatches.push({
          type: 'action',
          group: action.group || '命令',
          label: action.label,
          subtitle: action.subtitle,
          shortcut: action.shortcut,
          badge: 'CMD',
          score: labelMatch ? labelMatch.score + 25 : kwMatch ? kwMatch.score : 0,
          indices: labelMatch ? labelMatch.indices : [],
          execute: () => action.run(),
        });
      }
    }
    // Always ensure built-in Open Settings / Toggle Theme actions exist if not provided.
    const existingIds = new Set(normalizedActions.map((a) => a.id));
    if (!existingIds.has('check-updates')) {
      const m = fuzzyMatch('检查应用更新', query);
      if (!query || m) {
        actionMatches.push({
          type: 'action',
          group: '命令',
          label: '检查应用更新',
          subtitle: '打开设置并检查 GitHub Releases 新版本',
          shortcut: '',
          badge: 'CMD',
          score: m ? m.score + 8 : 0,
          indices: m ? m.indices : [],
          execute: () => {
            openSettings();
            if (hasDesktopUpdater && typeof window.desktopAPI?.checkForUpdates === 'function') {
              window.desktopAPI.checkForUpdates().then((res) => {
                if (res?.state) applyUpdaterState(res.state, { notify: false });
              }).catch(() => {});
            }
          },
        });
      }
    }
    if (!existingIds.has('open-settings')) {
      const m = fuzzyMatch('打开设置与运行环境', query);
      if (!query || m) {
        actionMatches.push({
          type: 'action',
          group: '命令',
          label: '打开设置与运行环境',
          subtitle: '查看模型、存储、工具包与快捷键',
          shortcut: '',
          badge: 'CMD',
          score: m ? m.score + 10 : 0,
          indices: m ? m.indices : [],
          execute: () => openSettings(),
        });
      }
    }
    if (!existingIds.has('toggle-theme')) {
      const m = fuzzyMatch('切换深色 / 浅色主题', query);
      if (!query || m) {
        actionMatches.push({
          type: 'action',
          group: '命令',
          label: '切换深色 / 浅色主题',
          subtitle: '在 Dark 与 Light 模式间切换',
          shortcut: '',
          badge: 'CMD',
          score: m ? m.score + 5 : 0,
          indices: m ? m.indices : [],
          execute: () => {
            const next = getState('theme') === 'light' ? 'dark' : 'light';
            applyTheme(next);
            showToast(`已切换为${next === 'dark' ? '深色' : '浅色'}主题`, 'info', 1600);
          },
        });
      }
    }

    if (query) {
      actionMatches.sort((a, b) => b.score - a.score);
    }
    if (actionMatches.length) {
      groups.push({ name: '命令', items: actionMatches });
    }

    if (!commandsOnly) {
      // 2. Sessions
      const sessions = Array.isArray(getState('sessions')) ? getState('sessions') : [];
      const activeSessionId = getState('sessionId');
      const sessionMatches = [];
      for (const s of sessions) {
        const id = s?.sessionId || s?.id || '';
        if (!id) continue;
        const title = s?.title || s?.name || `会话 ${id.slice(0, 8)}`;
        const m = fuzzyMatch(title, query) || (query ? fuzzyMatch(id, query) : null);
        if (!query || m) {
          const timeText = formatRelativeTime(s?.updatedAt || s?.lastActivityAt || s?.createdAt);
          sessionMatches.push({
            type: 'session',
            group: '会话',
            label: title,
            subtitle: id === activeSessionId ? `当前会话${timeText ? ` · ${timeText}` : ''}` : timeText,
            badge: id === activeSessionId ? '当前' : '会话',
            score: m ? m.score + (id === activeSessionId ? 5 : 0) : 0,
            indices: m ? m.indices : [],
            execute: () => {
              if (typeof onSelectSession === 'function') {
                onSelectSession(id);
              }
            },
          });
        }
      }
      if (query) sessionMatches.sort((a, b) => b.score - a.score);
      if (sessionMatches.length) {
        groups.push({ name: '会话', items: sessionMatches.slice(0, MAX_SESSIONS_RESULTS) });
      }

      // 3. Workspace files
      const fileMatches = [];
      for (const f of cachedFiles) {
        const nameMatch = fuzzyMatch(f.name, query);
        const pathMatch = query ? fuzzyMatch(f.path, query) : null;
        if (!query || nameMatch || pathMatch) {
          const extLabel = f.ext ? f.ext.replace(/^\./, '').toUpperCase().slice(0, 4) : 'FILE';
          fileMatches.push({
            type: 'file',
            group: '文件',
            label: f.name,
            subtitle: f.path,
            badge: extLabel,
            score: nameMatch ? nameMatch.score + 15 : pathMatch ? pathMatch.score : 0,
            indices: query ? (pathMatch ? [] : nameMatch?.indices || []) : [],
            execute: () => {
              if (typeof onOpenFile === 'function') {
                onOpenFile(f.path);
              }
            },
          });
        }
      }
      if (query) fileMatches.sort((a, b) => b.score - a.score);
      if (fileMatches.length) {
        groups.push({ name: '文件', items: fileMatches.slice(0, MAX_FILES_RESULTS) });
      }
    }

    // Flatten with overall cap while preserving group headings.
    const flat = [];
    const displayGroups = [];
    for (const group of groups) {
      if (flat.length >= MAX_PALETTE_RESULTS) break;
      const remaining = MAX_PALETTE_RESULTS - flat.length;
      const sliced = group.items.slice(0, remaining);
      if (sliced.length) {
        displayGroups.push({ name: group.name, items: sliced });
        for (const item of sliced) flat.push(item);
      }
    }

    return { flat, displayGroups };
  }

  function updateSelectionDom() {
    if (!paletteList) return;
    const rows = paletteList.querySelectorAll('.palette-item[data-idx]');
    for (const row of rows) {
      const idx = Number(row.getAttribute('data-idx'));
      const active = idx === selectedIndex;
      row.classList.toggle('is-selected', active);
      row.setAttribute('aria-selected', active ? 'true' : 'false');
      if (active) {
        row.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function runSelected(idx) {
    const item = visibleItems[idx];
    if (!item) return;
    closePalette({ restoreFocus: false });
    try {
      const result = item.execute();
      if (result && typeof result.catch === 'function') {
        result.catch((err) => {
          showToast(err?.message || '命令执行失败', 'error');
        });
      }
    } catch (err) {
      showToast(err?.message || '命令执行失败', 'error');
    }
  }

  function renderPaletteList() {
    if (!paletteList) return;
    paletteList.textContent = '';

    const rawQuery = paletteInput ? paletteInput.value : '';
    const { flat, displayGroups } = buildPaletteItems(rawQuery);
    visibleItems = flat;

    if (selectedIndex >= visibleItems.length) selectedIndex = 0;
    if (selectedIndex < 0) selectedIndex = 0;

    if (!visibleItems.length) {
      const empty = createEl(
        'div',
        'palette-empty',
        filesLoading ? '正在索引工作区文件…' : '未找到匹配的命令、会话或文件'
      );
      paletteList.appendChild(empty);
      return;
    }

    let runningIdx = 0;
    for (const group of displayGroups) {
      const heading = createEl('div', 'palette-group-label', group.name);
      heading.setAttribute('role', 'presentation');
      paletteList.appendChild(heading);

      for (const item of group.items) {
        const idx = runningIdx;
        runningIdx += 1;

        const row = createEl('button', `palette-item palette-item-${item.type}`);
        row.type = 'button';
        row.setAttribute('role', 'option');
        row.setAttribute('data-idx', String(idx));
        row.setAttribute('aria-selected', idx === selectedIndex ? 'true' : 'false');
        if (idx === selectedIndex) row.classList.add('is-selected');

        const left = createEl('span', 'palette-item-left');
        const badge = createEl('span', 'palette-item-icon', item.badge === 'CMD' ? '›' : item.type === 'session' ? '💬' : '📄');
        if (item.badge && item.type === 'file') {
          badge.textContent = item.badge.slice(0, 2);
          badge.style.fontSize = '9px';
          badge.style.fontFamily = 'var(--font-mono)';
          badge.style.fontWeight = '700';
        }

        const main = createEl('span', 'palette-item-main');
        const label = createEl('span', 'palette-item-title');
        appendHighlightedText(label, item.label, item.indices);
        main.appendChild(label);
        if (item.subtitle) {
          main.appendChild(createEl('span', 'palette-item-desc', item.subtitle));
        }

        left.append(badge, main);
        row.appendChild(left);
        if (item.shortcut) {
          row.appendChild(createEl('kbd', '', item.shortcut));
        }

        row.addEventListener('mouseenter', () => {
          if (selectedIndex !== idx) {
            selectedIndex = idx;
            updateSelectionDom();
          }
        });
        row.addEventListener('click', () => runSelected(idx));

        paletteList.appendChild(row);
      }
    }
  }

  function openPalette() {
    onBeforeOpenPalette?.();
    if (getState('settingsOpen')) closeSettings();
    previousFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setState({ paletteOpen: true });
    if (paletteOverlay) paletteOverlay.hidden = false;
    if (paletteInput) {
      paletteInput.value = '';
      selectedIndex = 0;
    }
    renderPaletteList();
    ensureSessionsLoaded();
    ensureFilesLoaded();
    requestAnimationFrame(() => {
      paletteInput?.focus();
    });
  }

  function closePalette({ restoreFocus = true } = {}) {
    if (!getState('paletteOpen') && (!paletteOverlay || paletteOverlay.hidden)) return;
    setState({ paletteOpen: false });
    if (paletteOverlay) paletteOverlay.hidden = true;
    if (restoreFocus && previousFocusEl && typeof previousFocusEl.focus === 'function') {
      previousFocusEl.focus();
    }
    previousFocusEl = null;
  }

  function togglePalette() {
    if (getState('paletteOpen')) {
      closePalette();
      return false;
    }
    openPalette();
    return true;
  }

  // --- Settings Modal ---

  function buildStatusRow(label, valueNodeOrText) {
    const row = createEl('div', 'settings-kv');
    row.appendChild(createEl('span', 'settings-k', label));
    const val = createEl('div', 'settings-v');
    if (typeof valueNodeOrText === 'string' || typeof valueNodeOrText === 'number') {
      val.textContent = String(valueNodeOrText);
    } else if (valueNodeOrText instanceof Node) {
      val.appendChild(valueNodeOrText);
    }
    row.appendChild(val);
    return row;
  }

  function renderSettings() {
    if (!settingsBody) return;
    settingsBody.textContent = '';

    const health = getState('health') || {};
    const theme = getState('theme') === 'light' ? 'light' : 'dark';

    // Section 1: Runtime Status
    const statusSection = createEl('section', 'settings-section');
    const statusHead = createEl('div', '');
    statusHead.style.display = 'flex';
    statusHead.style.alignItems = 'center';
    statusHead.style.justifyContent = 'space-between';
    statusHead.appendChild(createEl('h3', 'settings-section-title', '运行环境状态'));
    const refreshBtn = createEl(
      'button',
      'ghost-button small-button',
      settingsLoading ? '刷新中…' : '刷新状态'
    );
    refreshBtn.type = 'button';
    refreshBtn.disabled = settingsLoading;
    refreshBtn.addEventListener('click', () => refreshHealth());
    statusHead.appendChild(refreshBtn);
    statusSection.appendChild(statusHead);

    if (settingsError) {
      const errEl = createEl('div', 'term-stderr', settingsError);
      errEl.style.fontSize = '12px';
      statusSection.appendChild(errEl);
    }

    const kvGrid = createEl('div', 'settings-grid');
    kvGrid.appendChild(buildStatusRow('模型 (Model)', health.model || '—'));
    kvGrid.appendChild(buildStatusRow('接口地址 (Base URL)', health.baseUrl || '—'));
    const storeLabel = health.sessionStore === 'sqlite'
      ? `SQLite (${health.sqliteDbPath ? health.sqliteDbPath.split(/[\\/]/).slice(-2).join('/') : '.agent-data/q.db'})`
      : 'JSONL 会话树（本地）';
    kvGrid.appendChild(
      buildStatusRow('会话存储 (Session Store)', storeLabel)
    );

    const toolCount =
      health.toolCount ??
      (Array.isArray(health.tools) ? health.tools.length : null) ??
      (Array.isArray(getState('tools')) ? getState('tools').length : 0);
    kvGrid.appendChild(buildStatusRow('已加载工具数', `${toolCount} 个`));

    const ctxWindowRaw = Number(health?.modelMeta?.contextWindowTokens || health?.contextWindowTokens || 128000);
    const ctxWindowTokens = Number.isFinite(ctxWindowRaw) && ctxWindowRaw >= 1024 ? Math.round(ctxWindowRaw) : 128000;
    kvGrid.appendChild(
      buildStatusRow(
        '上下文窗口',
        `${formatContextWindowLabel(ctxWindowTokens)} (${ctxWindowTokens.toLocaleString('en-US')} tokens)`
      )
    );
    kvGrid.appendChild(
      buildStatusRow('联网搜索提供方', formatSearchProviderLabel(health.searchProvider))
    );

    const packsRaw = health.enabledPacks ?? getState('enabledPacks');
    const packsText =
      Array.isArray(packsRaw) && packsRaw.length > 0
        ? packsRaw.join(', ')
        : typeof packsRaw === 'string' && packsRaw.trim()
          ? packsRaw
          : '无';
    kvGrid.appendChild(buildStatusRow('启用工具包', packsText));

    const ctxFiles = Array.isArray(health.contextFiles)
      ? health.contextFiles
      : Array.isArray(getState('contextFiles'))
        ? getState('contextFiles').map((f) => (typeof f === 'string' ? f : f?.path || ''))
        : [];
    const validCtx = ctxFiles.filter(Boolean);
    const ctxRow = buildStatusRow(
      '上下文文件',
      validCtx.length > 0 ? validCtx.join(' · ') : '未发现上下文文件'
    );
    ctxRow.style.gridColumn = '1 / -1';
    kvGrid.appendChild(ctxRow);

    statusSection.appendChild(kvGrid);
    settingsBody.appendChild(statusSection);

    // Section 1.2: In-app Updater
    settingsBody.appendChild(buildUpdaterSection());

    // Section 1.5: Permission Mode & MCP Servers Summary
    const agentSection = createEl('section', 'settings-section');
    agentSection.appendChild(createEl('h3', 'settings-section-title', '权限 / MCP'));

    const permCard = createEl('div', 'settings-kv');
    permCard.appendChild(createEl('span', 'settings-k', '权限模式与工作模式'));
    const permRow = createEl('div', 'agent-summary-row');
    const permSwitcher = createEl('div', 'theme-switcher');
    const currentPerm = getState('permissionMode') || 'auto';
    for (const opt of [
      { id: 'read-only', label: '只读' },
      { id: 'ask', label: '询问' },
      { id: 'auto', label: '自动' },
    ]) {
      const btn = createEl(
        'button',
        `theme-option${currentPerm === opt.id ? ' is-active' : ''}`,
        opt.label
      );
      btn.type = 'button';
      btn.setAttribute('aria-pressed', currentPerm === opt.id ? 'true' : 'false');
      btn.addEventListener('click', async () => {
        if ((getState('permissionMode') || 'auto') === opt.id) return;
        try {
          if (typeof actionMap.setPermissionMode === 'function') {
            await actionMap.setPermissionMode(opt.id);
          } else {
            const res = await setPermissionMode(opt.id);
            setState({ permissionMode: res?.mode || opt.id });
            showToast(`权限模式已设为：${opt.label}`, 'success', 1800);
          }
        } catch (err) {
          showToast(`切换权限模式失败：${err?.message || '未知错误'}`, 'error');
        }
        if (getState('settingsOpen')) renderSettings();
      });
      permSwitcher.appendChild(btn);
    }

    const workModeBadge = createEl(
      'span',
      'agent-status-pill',
      getState('workMode') === 'plan' ? '当前：计划模式' : '当前：执行模式'
    );
    permRow.append(permSwitcher, workModeBadge);
    permCard.appendChild(permRow);
    agentSection.appendChild(permCard);

    const mcpCard = createEl('div', 'settings-kv');
    mcpCard.appendChild(createEl('span', 'settings-k', 'MCP 外部工具服务'));
    const mcpRow = createEl('div', 'agent-summary-row');
    const mcpServers = Array.isArray(getState('mcpServers')) ? getState('mcpServers') : [];
    const connectedCount = mcpServers.filter((s) => s && s.connected).length;
    const mcpToolCount = mcpServers.reduce((sum, s) => sum + (Number(s?.toolCount) || 0), 0);
    const mcpSummary = createEl('div', 'agent-summary-pills');
    mcpSummary.appendChild(
      createEl(
        'span',
        `agent-status-pill${connectedCount > 0 ? ' is-ok' : ''}`,
        mcpServers.length === 0
          ? '尚未配置 MCP 服务器'
          : `已保存 ${mcpServers.length} · 已连接 ${connectedCount} · ${mcpToolCount} 个工具`
      )
    );
    const cdpStatus = getState('cdpStatus');
    if (cdpStatus && typeof cdpStatus === 'object') {
      mcpSummary.appendChild(
        createEl(
          'span',
          `agent-status-pill${cdpStatus.connected ? ' is-ok' : cdpStatus.reachable ? ' is-warn' : ''}`,
          cdpStatus.connected
            ? `CDP 已连接 · ${Number(cdpStatus.tabCount) || 0} 标签页`
            : cdpStatus.reachable
              ? 'CDP 端口可达'
              : 'CDP 未连接'
        )
      );
    }
    const shortcutRow = createEl('div', 'agent-shortcut-row');
    const manageMcpBtn = createEl('button', 'ghost-button small-button', 'MCP 服务器管理');
    manageMcpBtn.type = 'button';
    manageMcpBtn.addEventListener('click', () => {
      closeSettings();
      if (typeof actionMap.openMcpServers === 'function') {
        actionMap.openMcpServers();
      }
    });
    const cdpBtn = createEl('button', 'ghost-button small-button', 'CDP 浏览器连接');
    cdpBtn.type = 'button';
    cdpBtn.addEventListener('click', () => {
      closeSettings();
      if (typeof actionMap.openCdp === 'function') {
        actionMap.openCdp();
      }
    });
    const usageBtn = createEl('button', 'ghost-button small-button', '用量与费用');
    usageBtn.type = 'button';
    usageBtn.addEventListener('click', () => {
      closeSettings();
      if (typeof actionMap.openUsage === 'function') {
        actionMap.openUsage();
      }
    });
    const searchCfgBtn = createEl('button', 'ghost-button small-button', '联网搜索配置');
    searchCfgBtn.type = 'button';
    searchCfgBtn.addEventListener('click', () => {
      closeSettings();
      if (typeof actionMap.openSearchConfig === 'function') {
        actionMap.openSearchConfig();
      }
    });
    const automationBtn = createEl('button', 'ghost-button small-button', '自动化 / Hooks');
    automationBtn.type = 'button';
    automationBtn.addEventListener('click', () => {
      closeSettings();
      if (typeof actionMap.openAutomation === 'function') {
        actionMap.openAutomation();
      }
    });
    shortcutRow.append(manageMcpBtn, cdpBtn, usageBtn, searchCfgBtn, automationBtn);
    mcpRow.append(mcpSummary, shortcutRow);
    mcpCard.appendChild(mcpRow);
    agentSection.appendChild(mcpCard);

    // Runtime & Tool Strategy card
    const runtimeCard = createEl('div', 'settings-kv runtime-settings-card');
    runtimeCard.appendChild(createEl('span', 'settings-k', '运行与工具策略'));

    const roundsRow = createEl('div', 'runtime-settings-row');
    const roundsLabel = createEl('label', 'runtime-settings-field');
    roundsLabel.appendChild(createEl('span', '', '单轮最大工具轮数（0 为不限）'));
    const roundsInputGroup = createEl('div', 'runtime-settings-input-group');
    const roundsInput = createEl('input', 'runtime-settings-number');
    roundsInput.type = 'number';
    roundsInput.min = '0';
    roundsInput.max = '1000';
    roundsInput.step = '1';
    roundsInput.disabled = runtimeBusy;
    roundsInput.value = String(runtimeDraft.maxToolRounds);
    roundsInput.setAttribute('aria-label', '单轮最大工具轮数 (0 为不限，或 10-1000)');
    roundsInput.addEventListener('input', () => {
      runtimeDraft.maxToolRounds = roundsInput.value;
      runtimeDraftDirty = true;
    });

    const saveRoundsBtn = createEl('button', 'ghost-button small-button', runtimeBusy ? '保存中…' : '保存');
    saveRoundsBtn.type = 'button';
    saveRoundsBtn.disabled = runtimeBusy;
    saveRoundsBtn.addEventListener('click', async () => {
      const parsed = Number(runtimeDraft.maxToolRounds);
      if (
        !Number.isFinite(parsed) ||
        !Number.isInteger(parsed) ||
        (parsed !== 0 && (parsed < 10 || parsed > 1000))
      ) {
        runtimeMessage = '请输入 0（不限轮数）或 10–1000 之间的整数轮数。';
        runtimeMessageIsError = true;
        renderSettings();
        return;
      }
      runtimeBusy = true;
      runtimeMessage = '';
      runtimeMessageIsError = false;
      renderSettings();
      try {
        const res = await saveRuntimeSettings({ maxToolRounds: parsed });
        runtimeDraftDirty = false;
        syncRuntimeDraft(res || {
          maxToolRounds: parsed,
          deferredToolsEnabled: runtimeSettings.deferredToolsEnabled,
          apiProtocol: runtimeSettings.apiProtocol,
          execPolicyRules: runtimeSettings.execPolicyRules,
        });
        runtimeMessage = runtimeSettings.maxToolRounds === 0
          ? '已保存：单轮最大工具轮数 不限'
          : `已保存：单轮最大工具轮数 ${runtimeSettings.maxToolRounds}`;
        runtimeMessageIsError = false;
        showToast(runtimeMessage, 'success', 1800);
      } catch (err) {
        runtimeMessage = `保存失败：${err?.message || '未知错误'}`;
        runtimeMessageIsError = true;
        showToast(runtimeMessage, 'error');
      } finally {
        runtimeBusy = false;
        if (getState('settingsOpen')) renderSettings();
      }
    });

    roundsInputGroup.append(roundsInput, saveRoundsBtn);
    roundsRow.append(roundsLabel, roundsInputGroup);
    runtimeCard.appendChild(roundsRow);

    const deferRow = createEl('label', 'runtime-settings-toggle');
    const deferCb = document.createElement('input');
    deferCb.type = 'checkbox';
    deferCb.disabled = runtimeBusy;
    deferCb.checked = Boolean(runtimeSettings.deferredToolsEnabled);
    deferCb.addEventListener('change', async () => {
      const nextVal = deferCb.checked;
      runtimeBusy = true;
      runtimeMessage = '';
      runtimeMessageIsError = false;
      renderSettings();
      try {
        const res = await saveRuntimeSettings({ deferredToolsEnabled: nextVal });
        syncRuntimeDraft(res || {
          maxToolRounds: runtimeSettings.maxToolRounds,
          deferredToolsEnabled: nextVal,
          apiProtocol: runtimeSettings.apiProtocol,
          execPolicyRules: runtimeSettings.execPolicyRules,
        });
        runtimeMessage = runtimeSettings.deferredToolsEnabled
          ? '已开启按需延迟加载低频工具包。'
          : '已关闭按需延迟加载低频工具包。';
        runtimeMessageIsError = false;
        showToast(runtimeMessage, 'success', 1800);
      } catch (err) {
        runtimeMessage = `切换失败：${err?.message || '未知错误'}`;
        runtimeMessageIsError = true;
        showToast(runtimeMessage, 'error');
      } finally {
        runtimeBusy = false;
        if (getState('settingsOpen')) renderSettings();
      }
    });
    deferRow.append(deferCb, createEl('span', '', '按需延迟加载低频工具包（cs-demo / cdp）'));
    runtimeCard.appendChild(deferRow);

    const protocolRow = createEl('div', 'runtime-settings-row');
    const protocolLabel = createEl('label', 'runtime-settings-field', '接口协议');
    protocolLabel.htmlFor = 'runtime-api-protocol-select';
    const protocolSelect = createEl('select', 'runtime-settings-select');
    protocolSelect.id = 'runtime-api-protocol-select';
    protocolSelect.disabled = runtimeBusy;
    protocolSelect.setAttribute('aria-label', '接口协议');
    for (const opt of API_PROTOCOL_OPTIONS) {
      const optionEl = document.createElement('option');
      optionEl.value = opt.value;
      optionEl.textContent = opt.label;
      protocolSelect.appendChild(optionEl);
    }
    protocolSelect.value = normalizeApiProtocol(runtimeSettings.apiProtocol);
    protocolSelect.addEventListener('change', async () => {
      const nextVal = normalizeApiProtocol(protocolSelect.value);
      runtimeBusy = true;
      runtimeMessage = '';
      runtimeMessageIsError = false;
      renderSettings();
      try {
        const res = await saveRuntimeSettings({ apiProtocol: nextVal });
        syncRuntimeDraft(res || {
          maxToolRounds: runtimeSettings.maxToolRounds,
          deferredToolsEnabled: runtimeSettings.deferredToolsEnabled,
          apiProtocol: nextVal,
          execPolicyRules: runtimeSettings.execPolicyRules,
        });
        runtimeMessage = runtimeSettings.apiProtocol === 'responses'
          ? '已切换接口协议：OpenAI Responses API（/v1/responses）。'
          : '已切换接口协议：Chat Completions（默认）。';
        runtimeMessageIsError = false;
        showToast(runtimeMessage, 'success', 1800);
      } catch (err) {
        runtimeMessage = `切换接口协议失败：${err?.message || '未知错误'}`;
        runtimeMessageIsError = true;
        showToast(runtimeMessage, 'error');
      } finally {
        runtimeBusy = false;
        if (getState('settingsOpen')) renderSettings();
      }
    });
    protocolRow.append(protocolLabel, protocolSelect);
    runtimeCard.appendChild(protocolRow);

    runtimeCard.appendChild(
      createEl('div', 'runtime-settings-hint', '轮数范围 10–200（默认 60）。开启延迟加载后，仅在需要时激活低频工具以节省上下文 Token。')
    );
    if (runtimeMessage) {
      runtimeCard.appendChild(
        createEl('div', `runtime-settings-feedback${runtimeMessageIsError ? ' is-error' : ''}`, runtimeMessage)
      );
    }

    // Custom ExecPolicy command rules
    const execPolicySection = createEl('div', 'exec-policy-section');
    const currentRules = Array.isArray(runtimeSettings.execPolicyRules)
      ? runtimeSettings.execPolicyRules
      : [];

    const policyHead = createEl('div', 'exec-policy-head');
    policyHead.appendChild(createEl('span', 'exec-policy-title', '自定义 ExecPolicy 命令规则'));
    const countBadge = createEl(
      'span',
      `exec-policy-count${currentRules.length >= EXEC_POLICY_MAX_RULES ? ' is-limit' : ''}`,
      `${currentRules.length} / ${EXEC_POLICY_MAX_RULES}`
    );
    policyHead.appendChild(countBadge);
    execPolicySection.appendChild(policyHead);

    if (currentRules.length === 0) {
      execPolicySection.appendChild(
        createEl('div', 'exec-policy-empty', '暂无自定义规则，在下方添加命令前缀策略。')
      );
    } else {
      const rulesList = createEl('div', 'exec-policy-list');
      rulesList.setAttribute('role', 'list');
      currentRules.forEach((rule, index) => {
        const decision = normalizeExecPolicyDecision(rule.decision);
        const prefixText = Array.isArray(rule.prefix) ? rule.prefix.join(' ') : String(rule.prefix || '');
        const item = createEl('div', 'exec-policy-item');
        item.setAttribute('role', 'listitem');

        const pill = createEl('span', `exec-policy-pill is-${decision}`, decision);
        const ruleMain = createEl('div', 'exec-policy-rule-main');
        ruleMain.appendChild(createEl('code', 'exec-policy-prefix', prefixText));
        if (rule.reason) {
          ruleMain.appendChild(createEl('span', 'exec-policy-reason', rule.reason));
        }

        const delBtn = createEl('button', 'exec-policy-delete-btn', '删除');
        delBtn.type = 'button';
        delBtn.disabled = runtimeBusy;
        delBtn.setAttribute('aria-label', `删除规则 ${decision} ${prefixText}`);
        delBtn.addEventListener('click', () => {
          const nextRules = currentRules.filter((_, idx) => idx !== index);
          persistExecPolicyRules(nextRules, `已删除规则：${decision} ${prefixText}`);
        });

        item.append(pill, ruleMain, delBtn);
        rulesList.appendChild(item);
      });
      execPolicySection.appendChild(rulesList);
    }

    const policyForm = createEl('form', 'exec-policy-form');
    policyForm.noValidate = true;

    const decisionSelect = createEl('select', 'exec-policy-select');
    decisionSelect.disabled = runtimeBusy;
    decisionSelect.setAttribute('aria-label', '命令规则策略');
    for (const opt of EXEC_POLICY_DECISION_OPTIONS) {
      const optionEl = document.createElement('option');
      optionEl.value = opt.value;
      optionEl.textContent = opt.label;
      decisionSelect.appendChild(optionEl);
    }
    decisionSelect.value = normalizeExecPolicyDecision(execPolicyDraft.decision);
    decisionSelect.addEventListener('change', () => {
      execPolicyDraft.decision = normalizeExecPolicyDecision(decisionSelect.value);
    });

    const prefixInput = createEl('input', 'exec-policy-input exec-policy-prefix-input');
    prefixInput.type = 'text';
    prefixInput.disabled = runtimeBusy;
    prefixInput.placeholder = '命令前缀，如 mvn test';
    prefixInput.value = execPolicyDraft.prefix;
    prefixInput.setAttribute('aria-label', '命令前缀');
    prefixInput.addEventListener('input', () => {
      execPolicyDraft.prefix = prefixInput.value;
    });

    const reasonInput = createEl('input', 'exec-policy-input exec-policy-reason-input');
    reasonInput.type = 'text';
    reasonInput.disabled = runtimeBusy;
    reasonInput.placeholder = '原因（可选）';
    reasonInput.value = execPolicyDraft.reason;
    reasonInput.setAttribute('aria-label', '规则原因（可选）');
    reasonInput.addEventListener('input', () => {
      execPolicyDraft.reason = reasonInput.value;
    });

    const addRuleBtn = createEl('button', 'ghost-button small-button exec-policy-add-btn', '添加规则');
    addRuleBtn.type = 'submit';
    addRuleBtn.disabled = runtimeBusy;

    policyForm.addEventListener('submit', (event) => {
      event.preventDefault();
      if (runtimeBusy) return;
      if (currentRules.length >= EXEC_POLICY_MAX_RULES) {
        execPolicyMessage = `最多支持 ${EXEC_POLICY_MAX_RULES} 条自定义命令规则。`;
        execPolicyMessageIsError = true;
        renderSettings();
        return;
      }
      const prefix = execPolicyDraft.prefix.trim().split(/\s+/).filter(Boolean);
      if (prefix.length === 0) {
        execPolicyMessage = '请输入命令前缀（如 mvn test）。';
        execPolicyMessageIsError = true;
        renderSettings();
        return;
      }
      const decision = normalizeExecPolicyDecision(execPolicyDraft.decision);
      const reason = execPolicyDraft.reason.trim();
      const newRule = reason ? { decision, prefix, reason } : { decision, prefix };
      const nextRules = [...currentRules, newRule];
      persistExecPolicyRules(
        nextRules,
        `已添加规则：${decision} ${prefix.join(' ')}`,
        { clearDraft: true }
      );
    });

    policyForm.append(decisionSelect, prefixInput, reasonInput, addRuleBtn);
    execPolicySection.appendChild(policyForm);

    if (execPolicyMessage) {
      execPolicySection.appendChild(
        createEl(`div`, `exec-policy-feedback${execPolicyMessageIsError ? ' is-error' : ''}`, execPolicyMessage)
      );
    }
    runtimeCard.appendChild(execPolicySection);
    agentSection.appendChild(runtimeCard);

    settingsBody.appendChild(agentSection);

    // Section 2: Appearance / Theme
    const themeSection = createEl('section', 'settings-section');
    themeSection.appendChild(createEl('h3', 'settings-section-title', '外观主题'));
    const switcher = createEl('div', 'theme-switcher');
    for (const option of [
      { id: 'dark', label: '深色 Dark' },
      { id: 'light', label: '浅色 Light' },
    ]) {
      const btn = createEl(
        'button',
        `theme-option${theme === option.id ? ' is-active' : ''}`,
        option.label
      );
      btn.type = 'button';
      btn.setAttribute('aria-pressed', theme === option.id ? 'true' : 'false');
      btn.addEventListener('click', () => {
        if (getState('theme') === option.id) return;
        applyTheme(option.id);
        renderSettings();
      });
      switcher.appendChild(btn);
    }
    themeSection.appendChild(switcher);
    settingsBody.appendChild(themeSection);

    // Section 3: Quick Actions
    const actionsSection = createEl('section', 'settings-section');
    actionsSection.appendChild(createEl('h3', 'settings-section-title', '快捷操作'));
    const btnGroup = createEl('div', '');
    btnGroup.style.display = 'flex';
    btnGroup.style.flexWrap = 'wrap';
    btnGroup.style.gap = '8px';

    const compactBtn = createEl('button', 'ghost-button', '压缩当前上下文');
    compactBtn.type = 'button';
    compactBtn.addEventListener('click', async () => {
      closeSettings();
      if (typeof actionMap.compact === 'function') {
        await actionMap.compact();
        return;
      }
      const sid = getState('sessionId');
      if (!sid) return;
      try {
        await compactSession(sid);
        showToast('上下文已压缩', 'success');
      } catch (err) {
        showToast(err?.message || '压缩失败', 'error');
      }
    });

    const reloadBtn = createEl('button', 'ghost-button danger-hover', '重新加载工作台');
    reloadBtn.type = 'button';
    reloadBtn.addEventListener('click', () => {
      if (typeof actionMap.restart === 'function') {
        closeSettings();
        actionMap.restart();
        return;
      }
      window.location.reload();
    });

    const paletteBtn = createEl('button', 'ghost-button', '打开命令面板 (Ctrl+K)');
    paletteBtn.type = 'button';
    paletteBtn.addEventListener('click', () => {
      closeSettings();
      openPalette();
    });

    const modelCfgBtn = createEl('button', 'ghost-button', '配置模型与端点 URL');
    modelCfgBtn.type = 'button';
    modelCfgBtn.addEventListener('click', () => {
      closeSettings();
      if (typeof actionMap.openModelConfig === 'function') {
        actionMap.openModelConfig();
      }
    });

    btnGroup.append(modelCfgBtn, compactBtn, paletteBtn, reloadBtn);
    actionsSection.appendChild(btnGroup);
    settingsBody.appendChild(actionsSection);

    // Section 4: Keyboard Shortcuts Cheatsheet
    const kbSection = createEl('section', 'settings-section');
    kbSection.appendChild(createEl('h3', 'settings-section-title', '快捷键速查'));
    const table = createEl('table', 'shortcuts-table');
    const tbody = document.createElement('tbody');
    for (const sc of SHORTCUTS) {
      const tr = document.createElement('tr');
      const tdDesc = createEl('td', '', sc.desc);
      const tdKey = document.createElement('td');
      tdKey.appendChild(createEl('kbd', '', sc.keys));
      tr.append(tdDesc, tdKey);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    kbSection.appendChild(table);
    settingsBody.appendChild(kbSection);
  }

  async function refreshHealth() {
    if (settingsLoading) return;
    settingsLoading = true;
    settingsError = '';
    if (getState('settingsOpen')) renderSettings();
    try {
      const [healthRes, permRes, mcpRes, cdpRes, runtimeRes] = await Promise.allSettled([
        getHealth(),
        getPermissions(),
        listMcpServers(),
        getCdpStatus(),
        getRuntimeSettings(),
      ]);
      const nextPatch = {};
      if (healthRes.status === 'fulfilled' && healthRes.value && typeof healthRes.value === 'object') {
        const data = healthRes.value;
        nextPatch.health = data;
        nextPatch.tools = Array.isArray(data.tools) ? data.tools : getState('tools');
        nextPatch.enabledPacks = data.enabledPacks ?? getState('enabledPacks');
      } else if (healthRes.status === 'rejected') {
        settingsError = `无法获取运行状态: ${healthRes.reason?.message || '网络错误'}`;
      }
      if (permRes.status === 'fulfilled' && permRes.value?.mode) {
        nextPatch.permissionMode = permRes.value.mode;
      }
      if (mcpRes.status === 'fulfilled' && Array.isArray(mcpRes.value?.servers)) {
        nextPatch.mcpServers = mcpRes.value.servers;
      }
      if (cdpRes.status === 'fulfilled' && cdpRes.value && typeof cdpRes.value === 'object') {
        const root = cdpRes.value;
        const raw = root.status && typeof root.status === 'object' ? root.status : root;
        const tabs = Array.isArray(raw.tabs)
          ? raw.tabs
          : Array.isArray(raw.pages)
            ? raw.pages
            : Array.isArray(raw.targets)
              ? raw.targets.filter((t) => t && (!t.type || t.type === 'page'))
              : [];
        const connected = Boolean(raw.connected);
        nextPatch.cdpStatus = {
          ...(getState('cdpStatus') || {}),
          ...raw,
          connected,
          reachable: Boolean(
            raw.reachable ?? raw.portReachable ?? raw.debugPortReachable ?? raw.available ?? connected
          ),
          tabs,
          tabCount: Number.isFinite(Number(raw.tabCount)) ? Number(raw.tabCount) : tabs.length,
        };
      }
      if (runtimeRes.status === 'fulfilled' && runtimeRes.value && typeof runtimeRes.value === 'object') {
        syncRuntimeDraft(runtimeRes.value);
      }
      if (Object.keys(nextPatch).length > 0) {
        setState(nextPatch);
      }
    } catch (error) {
      settingsError = `无法获取运行状态: ${error?.message || '网络错误'}`;
    } finally {
      settingsLoading = false;
      if (getState('settingsOpen')) renderSettings();
    }
  }

  function openSettings() {
    if (getState('paletteOpen')) closePalette({ restoreFocus: false });
    previousFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setState({ settingsOpen: true });
    if (settingsOverlay) settingsOverlay.hidden = false;
    renderSettings();
    refreshHealth();
    refreshUpdaterState();
    requestAnimationFrame(() => {
      closeSettingsBtn?.focus();
    });
  }

  function closeSettings() {
    if (!getState('settingsOpen') && (!settingsOverlay || settingsOverlay.hidden)) return;
    setState({ settingsOpen: false });
    if (settingsOverlay) settingsOverlay.hidden = true;
    if (previousFocusEl && typeof previousFocusEl.focus === 'function') {
      previousFocusEl.focus();
    }
    previousFocusEl = null;
  }

  // --- Event wiring ---

  openPaletteBtn?.addEventListener('click', () => openPalette());
  openSettingsBtn?.addEventListener('click', () => openSettings());
  closeSettingsBtn?.addEventListener('click', () => closeSettings());

  paletteOverlay?.addEventListener('click', (event) => {
    if (event.target === paletteOverlay) closePalette();
  });

  settingsOverlay?.addEventListener('click', (event) => {
    if (event.target === settingsOverlay) closeSettings();
  });

  paletteInput?.addEventListener('input', () => {
    selectedIndex = 0;
    renderPaletteList();
  });

  paletteInput?.addEventListener('keydown', (event) => {
    if (event.isComposing) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (visibleItems.length > 0) {
        selectedIndex = (selectedIndex + 1) % visibleItems.length;
        updateSelectionDom();
      }
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (visibleItems.length > 0) {
        selectedIndex = (selectedIndex - 1 + visibleItems.length) % visibleItems.length;
        updateSelectionDom();
      }
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      if (visibleItems.length > 0) {
        runSelected(selectedIndex);
      }
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      closePalette();
    }
  });

  // Escape closing when focus is inside the settings modal or palette overlay.
  paletteOverlay?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      closePalette();
    }
  });

  settingsOverlay?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      closeSettings();
    }
  });

  // Keep UI synchronized if external code toggles state directly.
  subscribe('health', (health) => {
    const nextRoot = health?.workspaceRoot || '';
    if (nextRoot !== lastWorkspaceRoot) {
      lastWorkspaceRoot = nextRoot;
      cachedFiles = [];
      filesFetchedAt = 0;
      filesSeq += 1;
      filesLoading = false;
    }
    if (getState('settingsOpen')) renderSettings();
  });

  subscribe('theme', () => {
    if (getState('settingsOpen')) renderSettings();
  });

  subscribe(['permissionMode', 'workMode', 'mcpServers', 'cdpStatus'], () => {
    if (getState('settingsOpen')) renderSettings();
  });

  subscribe('paletteOpen', (isOpen) => {
    if (paletteOverlay) paletteOverlay.hidden = !isOpen;
  });

  subscribe('settingsOpen', (isOpen) => {
    if (settingsOverlay) settingsOverlay.hidden = !isOpen;
  });

  return { openPalette, closePalette, togglePalette, openSettings, closeSettings };
}
