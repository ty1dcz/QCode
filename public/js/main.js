// Q — Main Entry & Module Orchestrator
import * as api from './api.js';
import {
  getState,
  setState,
  subscribe,
  showToast,
} from './state.js';
import { initSidebar } from './sidebar.js';
import { initChat } from './chat.js';
import { initComposer } from './composer.js';
import { initInspector } from './inspector.js';
import { initTerminal } from './terminal.js';
import { initOverlays } from './palette.js';
import { initCsDemoStudio } from './cs-demo-studio.js';

const STORAGE_KEYS = {
  theme: 'js-agent-theme',
  sessionId: 'js-agent-session-id',
  leftWidth: 'js-agent-left-w',
  rightWidth: 'js-agent-right-w',
  bottomHeight: 'js-agent-bottom-h',
  leftOpen: 'js-agent-left-open',
  rightOpen: 'js-agent-right-open',
  rightTab: 'js-agent-right-tab',
};

const PANE_DEFAULTS = {
  leftWidth: 272,
  rightWidth: 390,
  bottomHeight: 224,
};

const PANE_LIMITS = {
  leftWidth: [200, 480],
  rightWidth: [260, 760],
  bottomHeight: [120, 560],
};

function readStorage(key, fallback = null) {
  try {
    const val = localStorage.getItem(key);
    return val === null ? fallback : val;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Ignore storage quota/access errors.
  }
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function createUuid() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `sess-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function readPersistedBool(key, fallback) {
  const raw = readStorage(key, null);
  if (raw === null) return fallback;
  return raw === 'true';
}

function readPersistedSize(key, fallback, [min, max]) {
  const raw = Number(readStorage(key, ''));
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return clamp(Math.round(raw), min, max);
}

function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  writeStorage(STORAGE_KEYS.theme, next);
  const toggleBtn = document.getElementById('theme-toggle');
  if (toggleBtn) {
    const label = next === 'dark' ? '切换为浅色主题' : '切换为深色主题';
    toggleBtn.title = label;
    toggleBtn.setAttribute('aria-label', label);
  }
  return next;
}

function applyPaneSizes() {
  const rootStyle = document.documentElement.style;
  const leftW = readPersistedSize(STORAGE_KEYS.leftWidth, PANE_DEFAULTS.leftWidth, PANE_LIMITS.leftWidth);
  const rightW = readPersistedSize(STORAGE_KEYS.rightWidth, PANE_DEFAULTS.rightWidth, PANE_LIMITS.rightWidth);
  const bottomH = readPersistedSize(STORAGE_KEYS.bottomHeight, PANE_DEFAULTS.bottomHeight, PANE_LIMITS.bottomHeight);
  rootStyle.setProperty('--left-w', `${leftW}px`);
  rootStyle.setProperty('--right-w', `${rightW}px`);
  rootStyle.setProperty('--bottom-h', `${bottomH}px`);
}

function initSplitGutters() {
  const rootStyle = document.documentElement.style;
  const gutterLeft = document.getElementById('gutter-left');
  const gutterRight = document.getElementById('gutter-right');
  const gutterBottom = document.getElementById('gutter-bottom');

  const bindGutter = (el, {
    axis,
    cssVar,
    storageKey,
    defaultValue,
    limits,
    computeSize,
  }) => {
    if (!el) return;

    const commitSize = (size) => {
      const dynamicMax = axis === 'row'
        ? Math.max(limits[0], Math.min(limits[1], Math.floor(window.innerHeight * 0.6)))
        : limits[1];
      const clamped = clamp(Math.round(size), limits[0], dynamicMax);
      rootStyle.setProperty(cssVar, `${clamped}px`);
      writeStorage(storageKey, clamped);
    };

    const getCurrentSize = () => {
      const raw = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(cssVar));
      return Number.isFinite(raw) ? raw : defaultValue;
    };

    let dragging = false;
    let startPos = 0;
    let startSize = 0;
    let activePointerId = null;

    const stopDrag = () => {
      if (!dragging) return;
      dragging = false;
      el.classList.remove('is-dragging');
      document.body.classList.remove('is-resizing-col', 'is-resizing-row');
      if (activePointerId !== null) {
        try {
          el.releasePointerCapture(activePointerId);
        } catch {
          // Ignore if already released.
        }
        activePointerId = null;
      }
    };

    el.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      dragging = true;
      activePointerId = event.pointerId;
      startPos = axis === 'col' ? event.clientX : event.clientY;
      startSize = getCurrentSize();
      el.classList.add('is-dragging');
      document.body.classList.add(axis === 'col' ? 'is-resizing-col' : 'is-resizing-row');
      try {
        el.setPointerCapture(event.pointerId);
      } catch {
        // Fallback when pointer capture isn't available.
      }
    });

    el.addEventListener('pointermove', (event) => {
      if (!dragging) return;
      const currentPos = axis === 'col' ? event.clientX : event.clientY;
      const delta = currentPos - startPos;
      commitSize(computeSize(startSize, delta));
    });

    el.addEventListener('pointerup', stopDrag);
    el.addEventListener('pointercancel', stopDrag);
    el.addEventListener('lostpointercapture', stopDrag);

    el.addEventListener('dblclick', () => {
      commitSize(defaultValue);
    });

    el.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? 40 : 16;
      if (axis === 'col' && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault();
        const delta = event.key === 'ArrowRight' ? step : -step;
        commitSize(computeSize(getCurrentSize(), delta));
      } else if (axis === 'row' && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? step : -step;
        commitSize(computeSize(getCurrentSize(), delta));
      }
    });
  };

  bindGutter(gutterLeft, {
    axis: 'col',
    cssVar: '--left-w',
    storageKey: STORAGE_KEYS.leftWidth,
    defaultValue: PANE_DEFAULTS.leftWidth,
    limits: PANE_LIMITS.leftWidth,
    computeSize: (start, delta) => start + delta,
  });

  bindGutter(gutterRight, {
    axis: 'col',
    cssVar: '--right-w',
    storageKey: STORAGE_KEYS.rightWidth,
    defaultValue: PANE_DEFAULTS.rightWidth,
    limits: PANE_LIMITS.rightWidth,
    computeSize: (start, delta) => start - delta,
  });

  bindGutter(gutterBottom, {
    axis: 'row',
    cssVar: '--bottom-h',
    storageKey: STORAGE_KEYS.bottomHeight,
    defaultValue: PANE_DEFAULTS.bottomHeight,
    limits: PANE_LIMITS.bottomHeight,
    computeSize: (start, delta) => start - delta,
  });
}

function getWelcomeMeta() {
  const health = getState('health') || {};
  const git = getState('git') || null;
  const tools = getState('tools') || [];
  const isChat = getState('sessionMode') === 'chat';
  const chatToolCountRaw =
    health.chatToolCount ?? (Array.isArray(health.chatTools) ? health.chatTools.length : 9);
  const chatToolCount = Number.isFinite(Number(chatToolCountRaw)) ? Number(chatToolCountRaw) : 9;
  return {
    workspace: isChat ? '聊天 · 不绑定项目' : (health.workspaceRoot || health.cwd || ''),
    model: health.model || '',
    branch: isChat ? '' : (git?.isRepo ? git.branch : ''),
    sessionStore: health.sessionStore || '',
    toolCount: isChat ? chatToolCount : (health.toolCount ?? (Array.isArray(tools) ? tools.length : 0)),
  };
}

function extractSessionMeta(historyPayload, sessions, sessionId) {
  const found = Array.isArray(sessions)
    ? sessions.find((s) => s && (s.sessionId || s.id) === sessionId)
    : null;
  const rawObj =
    historyPayload && typeof historyPayload === 'object' && !Array.isArray(historyPayload)
      ? historyPayload
      : null;
  const mode =
    rawObj?.mode === 'chat' || rawObj?.mode === 'project'
      ? rawObj.mode
      : found?.mode === 'chat' || found?.mode === 'project'
        ? found.mode
        : 'project';
  if (mode === 'chat') {
    return { mode: 'chat', workspaceId: null, workspaceName: '' };
  }
  return {
    mode: 'project',
    workspaceId: rawObj?.workspaceId ?? found?.workspaceId ?? null,
    workspaceName: rawObj?.workspaceName || found?.workspaceName || '',
  };
}

function inferSessionTitle(history, sessions, sessionId) {
  const found = Array.isArray(sessions) ? sessions.find((s) => s && (s.sessionId || s.id) === sessionId) : null;
  if (found?.title) return found.title;
  if (Array.isArray(history)) {
    const firstUser = history.find((item) => item && item.role === 'user' && item.content);
    if (firstUser) {
      const cleaned = String(firstUser.content).replace(/\s+/g, ' ').trim();
      if (cleaned) return cleaned.length > 36 ? `${cleaned.slice(0, 36)}…` : cleaned;
    }
  }
  return '新对话';
}

function normalizeToolsPayload(payload) {
  if (!payload) return { tools: [], enabledPacks: [] };
  if (Array.isArray(payload)) return { tools: payload, enabledPacks: [] };
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  const enabledPacks = Array.isArray(payload.enabledPacks)
    ? payload.enabledPacks
    : Array.isArray(payload.packs)
      ? payload.packs
      : [];
  return { tools, enabledPacks };
}

function normalizeSkillsPayload(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  return Array.isArray(payload.skills) ? payload.skills : [];
}

function normalizeContextPayload(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  return Array.isArray(payload.contextFiles) ? payload.contextFiles : [];
}

function normalizeSessionsPayload(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  return Array.isArray(payload.sessions) ? payload.sessions : [];
}

function formatHelpMarkdown() {
  return [
    '### 可用斜杠命令',
    '',
    '| 命令 | 说明 |',
    '| --- | --- |',
    '| `/new` | 创建并切换到新对话 |',
    '| `/compact` | 压缩早期上下文并保留最近回合 |',
    '| `/clear` | 清空当前对话历史 |',
    '| `/tree` | 打开右侧会话树与分支面板 |',
    '| `/stats` | 打开右侧性能与缓存统计仪表板 |',
    '| `/git` | 打开左侧 Git 变更面板 |',
    '| `/files` | 打开左侧文件浏览器 |',
    '| `/tools` | 打开左侧工具、技能与上下文面板 |',
    '| `/skills` | 打开右侧上下文与技能详情面板 |',
    '| `/terminal` | 切换底部集成终端 |',
    '| `/settings` | 打开设置与运行环境面板 |',
    '| `/help` | 显示当前帮助信息 |',
    '',
    '常用快捷键：`Ctrl+K` 命令面板 · `Ctrl+N` 新建对话 · `Ctrl+B` 左侧栏 · `Ctrl+J` 终端 · `Ctrl+I` 检视器 · `Esc` 关闭浮层',
  ].join('\n');
}

function boot() {
  // 1. Restore theme, pane dimensions, and persisted session/layout state.
  const initialTheme = applyTheme(readStorage(STORAGE_KEYS.theme, 'dark') || 'dark');
  applyPaneSizes();

  const savedSessionId = readStorage(STORAGE_KEYS.sessionId, '') || createUuid();
  writeStorage(STORAGE_KEYS.sessionId, savedSessionId);

  const initialLeftOpen = readPersistedBool(STORAGE_KEYS.leftOpen, true);
  const initialRightOpen = readPersistedBool(STORAGE_KEYS.rightOpen, false);
  const initialRightTab = readStorage(STORAGE_KEYS.rightTab, 'stats') || 'stats';

  setState({
    theme: initialTheme,
    sessionId: savedSessionId,
    leftOpen: initialLeftOpen,
    rightOpen: initialRightOpen,
    rightTab: initialRightTab,
    isStreaming: false,
    queueCounts: { steering: 0, followUp: 0 },
  });

  // 2. Shell DOM elements owned by main.js
  const titleEl = document.getElementById('current-title');
  let modeBadgeEl = document.getElementById('topbar-mode-badge');
  if (titleEl && !modeBadgeEl) {
    const parent = titleEl.parentElement;
    if (parent && parent.classList.contains('topbar-title-stack')) {
      const titleRow = document.createElement('div');
      titleRow.className = 'topbar-title-row';
      parent.insertBefore(titleRow, titleEl);
      titleRow.appendChild(titleEl);
      modeBadgeEl = document.createElement('span');
      modeBadgeEl.id = 'topbar-mode-badge';
      modeBadgeEl.className = 'topbar-mode-badge';
      modeBadgeEl.textContent = '聊天';
      modeBadgeEl.title = '独立聊天（不绑定项目，保留通用工具与长期记忆，禁用本地文件/终端/Git/CS2 工具）';
      modeBadgeEl.hidden = true;
      titleRow.appendChild(modeBadgeEl);
    }
  }
  const workspacePathBtn = document.getElementById('workspace-path');
  const newProjectBtn = document.getElementById('new-project-btn');
  const sidebarCollapseBtn = document.getElementById('sidebar-collapse');
  const openTreeBtn = document.getElementById('open-tree-btn');
  const contextUsageLabel = document.getElementById('context-usage-label');
  const contextProgressFill = document.getElementById('context-progress-fill');
  const modelPill = document.getElementById('model-pill');
  const modelPillLabel = modelPill?.querySelector('.pill-label');
  const toggleLeftBtn = document.getElementById('toggle-left');
  const toggleInspectorBtn = document.getElementById('toggle-inspector');
  const closeInspectorBtn = document.getElementById('close-inspector');
  const toggleTerminalBtn = document.getElementById('toggle-terminal');
  const themeToggleBtn = document.getElementById('theme-toggle');
  const compactBtn = document.getElementById('compact-session');
  const resetBtn = document.getElementById('reset');
  const inspectorDock = document.getElementById('inspector-dock');
  const gutterRight = document.getElementById('gutter-right');

  // Dynamic topbar coding-agent control chips (mounted inside .topbar-actions before #compact-session)
  const PERMISSION_META = Object.freeze({
    'read-only': { label: '只读', cls: 'is-readonly', desc: '仅允许读取与查询，阻止所有写入与命令' },
    ask: { label: '询问', cls: 'is-ask', desc: '写入、命令、Git、MCP 操作前先弹窗审批' },
    auto: { label: '自动', cls: 'is-auto', desc: '自动执行常规操作（仍受 safety-guard 拦截）' },
  });
  const PERMISSION_ORDER = ['read-only', 'ask', 'auto'];
  const TODO_ICON_MAP = Object.freeze({
    pending: '○',
    in_progress: '◐',
    completed: '✓',
    failed: '✕',
  });

  let topbarAgentControlsEl = null;
  let permChipBtn = null;
  let workModeChipBtn = null;
  let tasksChipBtn = null;
  let tasksChipLabelEl = null;
  let checkpointsChipBtn = null;
  let cdpChipBtn = null;
  let todoStripEl = null;
  let todoStripProgressEl = null;
  let todoStripActiveEl = null;
  let todoStripListEl = null;
  let permissionPopoverEl = null;
  let activeAgentModal = null; // { overlay, type, cleanup }

  const topbarActionsEl = document.querySelector('.topbar-actions');
  if (topbarActionsEl && !topbarActionsEl.querySelector('.topbar-agent-controls')) {
    topbarAgentControlsEl = document.createElement('div');
    topbarAgentControlsEl.className = 'topbar-agent-controls';

    permChipBtn = document.createElement('button');
    permChipBtn.id = 'topbar-permission-chip';
    permChipBtn.type = 'button';
    permChipBtn.className = 'topbar-ctrl-chip is-auto';
    permChipBtn.textContent = '自动';
    permChipBtn.title = '权限档位（点击切换：只读 / 询问 / 自动）';
    permChipBtn.setAttribute('aria-haspopup', 'menu');
    permChipBtn.setAttribute('aria-expanded', 'false');

    workModeChipBtn = document.createElement('button');
    workModeChipBtn.id = 'topbar-workmode-chip';
    workModeChipBtn.type = 'button';
    workModeChipBtn.className = 'topbar-ctrl-chip';
    workModeChipBtn.textContent = '执行';
    workModeChipBtn.title = '工作模式（点击切换：执行 / 计划）';

    tasksChipBtn = document.createElement('button');
    tasksChipBtn.id = 'topbar-tasks-chip';
    tasksChipBtn.type = 'button';
    tasksChipBtn.className = 'topbar-ctrl-chip';
    tasksChipBtn.title = '查看后台进程与实时日志';
    const tasksDot = document.createElement('span');
    tasksDot.className = 'topbar-ctrl-dot';
    tasksDot.setAttribute('aria-hidden', 'true');
    tasksChipLabelEl = document.createElement('span');
    tasksChipLabelEl.textContent = '任务 0';
    tasksChipBtn.append(tasksDot, tasksChipLabelEl);

    checkpointsChipBtn = document.createElement('button');
    checkpointsChipBtn.id = 'topbar-checkpoints-chip';
    checkpointsChipBtn.type = 'button';
    checkpointsChipBtn.className = 'topbar-ctrl-chip';
    checkpointsChipBtn.textContent = '快照';
    checkpointsChipBtn.title = '查看本会话文件修改快照与一键回滚';

    topbarAgentControlsEl.append(permChipBtn, workModeChipBtn, tasksChipBtn, checkpointsChipBtn);
    topbarActionsEl.insertBefore(topbarAgentControlsEl, compactBtn || topbarActionsEl.firstChild);
  }
  if (topbarActionsEl && !document.getElementById('topbar-cdp-chip')) {
    cdpChipBtn = document.createElement('button');
    cdpChipBtn.id = 'topbar-cdp-chip';
    cdpChipBtn.type = 'button';
    cdpChipBtn.className = 'topbar-ctrl-chip topbar-cdp-chip';
    cdpChipBtn.title = 'CDP 浏览器连接（连接 Chrome / Edge 调试端口）';
    const cdpDot = document.createElement('span');
    cdpDot.className = 'topbar-ctrl-dot cdp-chip-dot';
    cdpDot.setAttribute('aria-hidden', 'true');
    const cdpLabel = document.createElement('span');
    cdpLabel.textContent = 'CDP';
    cdpChipBtn.append(cdpDot, cdpLabel);
    topbarActionsEl.insertBefore(cdpChipBtn, compactBtn || topbarActionsEl.firstChild);
  }

  // Dynamic live Todo checklist strip right above the composer form
  const composerInnerEl = document.querySelector('.composer-inner');
  const chatFormEl = document.getElementById('chat-form');
  if (composerInnerEl && chatFormEl && !document.getElementById('todo-strip')) {
    todoStripEl = document.createElement('details');
    todoStripEl.id = 'todo-strip';
    todoStripEl.className = 'todo-strip';
    todoStripEl.hidden = true;

    const todoSummary = document.createElement('summary');
    todoSummary.className = 'todo-strip-summary';

    const todoTitle = document.createElement('span');
    todoTitle.className = 'todo-strip-title';
    todoTitle.textContent = '待办';

    todoStripProgressEl = document.createElement('span');
    todoStripProgressEl.className = 'todo-strip-progress tabular-nums';
    todoStripProgressEl.textContent = '0/0';

    todoStripActiveEl = document.createElement('span');
    todoStripActiveEl.className = 'todo-strip-active';

    const todoChevron = document.createElement('span');
    todoChevron.className = 'todo-strip-chevron';
    todoChevron.textContent = '›';
    todoChevron.setAttribute('aria-hidden', 'true');

    todoSummary.append(todoTitle, todoStripProgressEl, todoStripActiveEl, todoChevron);

    todoStripListEl = document.createElement('div');
    todoStripListEl.className = 'todo-strip-list';

    todoStripEl.append(todoSummary, todoStripListEl);
    composerInnerEl.insertBefore(todoStripEl, chatFormEl);
  }

  function updateAgentControlsVisibility() {
    const isChat = getState('sessionMode') === 'chat';
    if (topbarAgentControlsEl) {
      topbarAgentControlsEl.hidden = isChat;
    }
    if (todoStripEl && isChat) {
      todoStripEl.hidden = true;
    } else {
      renderTodoStrip(getState('sessionTodos'));
    }
  }

  function updatePermissionChip() {
    if (!permChipBtn) return;
    const mode = PERMISSION_META[getState('permissionMode')] ? getState('permissionMode') : 'auto';
    const meta = PERMISSION_META[mode];
    permChipBtn.className = `topbar-ctrl-chip ${meta.cls}`;
    permChipBtn.textContent = meta.label;
    permChipBtn.title = `权限档位：${meta.label}（${meta.desc}）`;
  }

  function updateWorkModeChip() {
    if (!workModeChipBtn) return;
    const isPlan = getState('workMode') === 'plan';
    workModeChipBtn.className = `topbar-ctrl-chip${isPlan ? ' is-plan' : ''}`;
    workModeChipBtn.textContent = isPlan ? '计划' : '执行';
    workModeChipBtn.title = isPlan
      ? '当前为计划模式（仅允许只读与提交计划；点击切回执行）'
      : '当前为执行模式（点击切换为计划模式）';
  }

  const DEFAULT_CDP_ENDPOINT = 'http://127.0.0.1:9222';

  function normalizeCdpStatus(payload) {
    const root = payload && typeof payload === 'object' ? payload : {};
    const raw = root.status && typeof root.status === 'object' ? root.status : root;
    const cfg = raw.config && typeof raw.config === 'object'
      ? raw.config
      : root.config && typeof root.config === 'object'
        ? root.config
        : {};
    const tabsRaw = Array.isArray(raw.tabs)
      ? raw.tabs
      : Array.isArray(raw.pages)
        ? raw.pages
        : Array.isArray(raw.targets)
          ? raw.targets.filter((t) => t && (!t.type || t.type === 'page'))
          : [];
    const connected = Boolean(raw.connected);
    const reachable = Boolean(
      raw.reachable ?? raw.portReachable ?? raw.debugPortReachable ?? raw.available ?? connected
    );
    const endpoint = String(raw.endpoint || cfg.endpoint || DEFAULT_CDP_ENDPOINT).trim() || DEFAULT_CDP_ENDPOINT;
    const allowInChat = Boolean(raw.allowInChat ?? cfg.allowInChat ?? false);
    const allowNonLoopback = Boolean(raw.allowNonLoopback ?? cfg.allowNonLoopback ?? false);
    const browserRaw =
      raw.browser ||
      raw.browserName ||
      raw.browserVersion ||
      raw.version?.Browser ||
      raw.version?.browser ||
      '';
    const browser = typeof browserRaw === 'string' ? browserRaw.trim() : '';
    const tabCountRaw = Number(raw.tabCount ?? tabsRaw.length);
    const tabCount = Number.isFinite(tabCountRaw) && tabCountRaw >= 0 ? tabCountRaw : tabsRaw.length;
    const activeTabIndexRaw = raw.activeTabIndex;
    const activeTabIndex =
      activeTabIndexRaw !== undefined &&
      activeTabIndexRaw !== null &&
      Number.isInteger(Number(activeTabIndexRaw)) &&
      Number(activeTabIndexRaw) >= 0
        ? Number(activeTabIndexRaw)
        : null;
    const error = typeof (raw.error || raw.lastError) === 'string' ? String(raw.error || raw.lastError).trim() : '';
    return {
      connected,
      reachable,
      endpoint,
      allowInChat,
      allowNonLoopback,
      browser,
      tabs: tabsRaw,
      tabCount,
      activeTabIndex,
      error,
    };
  }

  function updateCdpChip() {
    if (!cdpChipBtn) return;
    const status = getState('cdpStatus');
    const connected = Boolean(status?.connected);
    const reachable = Boolean(status?.reachable);
    cdpChipBtn.classList.toggle('is-connected', connected);
    cdpChipBtn.classList.toggle('is-reachable', !connected && reachable);
    if (connected) {
      const browserPart = status?.browser ? ` · ${status.browser}` : '';
      const tabCount = Number(status?.tabCount) || 0;
      cdpChipBtn.title = `CDP 已连接${browserPart} · ${tabCount} 个标签页（点击管理）`;
    } else if (reachable) {
      cdpChipBtn.title = 'CDP 调试端口可达，尚未连接（点击连接 Chrome / Edge）';
    } else {
      cdpChipBtn.title = 'CDP 浏览器连接（未连接，点击配置或连接 Chrome / Edge）';
    }
  }

  function updateTasksChip() {
    if (!tasksChipBtn || !tasksChipLabelEl) return;
    const list = Array.isArray(getState('backgroundProcesses')) ? getState('backgroundProcesses') : [];
    const runningCount = list.filter((p) => p && p.status === 'running').length;
    tasksChipLabelEl.textContent = `任务 ${runningCount}`;
    tasksChipBtn.classList.toggle('has-running', runningCount > 0);
    tasksChipBtn.title = runningCount > 0
      ? `${runningCount} 个后台任务运行中（点击查看日志或停止）`
      : '后台任务（点击查看进程列表）';
  }

  function renderTodoStrip(items) {
    if (!todoStripEl || !todoStripProgressEl || !todoStripActiveEl || !todoStripListEl) return;
    const list = Array.isArray(items) ? items : [];
    if (!list.length || getState('sessionMode') === 'chat') {
      todoStripEl.hidden = true;
      todoStripListEl.textContent = '';
      return;
    }

    const doneCount = list.filter((item) => item && item.status === 'completed').length;
    const activeItem = list.find((item) => item && item.status === 'in_progress');
    todoStripProgressEl.textContent = `${doneCount}/${list.length}`;
    todoStripActiveEl.textContent = activeItem ? String(activeItem.title || '') : '';
    todoStripListEl.textContent = '';

    for (const item of list) {
      if (!item) continue;
      const status = String(item.status || 'pending').toLowerCase();
      const row = document.createElement('div');
      row.className = `todo-strip-item is-${status}`;

      const icon = document.createElement('span');
      icon.className = 'todo-status-icon';
      icon.textContent = TODO_ICON_MAP[status] || '○';
      icon.setAttribute('aria-hidden', 'true');

      const title = document.createElement('span');
      title.className = 'todo-item-title';
      title.textContent = String(item.title || '');

      row.append(icon, title);
      todoStripListEl.appendChild(row);
    }
    todoStripEl.hidden = false;
  }

  function closePermissionPopover() {
    if (!permissionPopoverEl) return;
    permissionPopoverEl.remove();
    permissionPopoverEl = null;
    if (permChipBtn) permChipBtn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', handlePermissionOutsideClick, true);
    window.removeEventListener('resize', positionPermissionPopover);
  }

  function handlePermissionOutsideClick(event) {
    if (!permissionPopoverEl) return;
    const target = event.target;
    if (permissionPopoverEl.contains(target) || permChipBtn?.contains(target)) return;
    closePermissionPopover();
  }

  function positionPermissionPopover() {
    if (!permissionPopoverEl || !permChipBtn) return;
    const rect = permChipBtn.getBoundingClientRect();
    const popWidth = 248;
    const left = clamp(rect.left, 12, Math.max(12, window.innerWidth - popWidth - 12));
    const top = Math.min(rect.bottom + 6, Math.max(12, window.innerHeight - 180));
    permissionPopoverEl.style.left = `${Math.round(left)}px`;
    permissionPopoverEl.style.top = `${Math.round(top)}px`;
  }

  async function changePermissionMode(nextMode) {
    const meta = PERMISSION_META[nextMode];
    if (!meta) return;
    const res = await api.setPermissionMode(nextMode);
    const applied = res?.mode || nextMode;
    setState({ permissionMode: applied });
    showToast(`权限模式已设为：${PERMISSION_META[applied]?.label || applied}`, 'success', 1800);
  }

  async function cyclePermissionMode() {
    const cur = getState('permissionMode') || 'auto';
    const idx = PERMISSION_ORDER.indexOf(cur);
    const next = PERMISSION_ORDER[(idx + 1) % PERMISSION_ORDER.length];
    try {
      await changePermissionMode(next);
    } catch (err) {
      showToast(`切换权限模式失败：${err?.message || '未知错误'}`, 'error');
    }
  }

  function openPermissionPopover() {
    closeWorkspacePopover();
    closeModelPopover();
    if (permissionPopoverEl) {
      closePermissionPopover();
      return;
    }
    const pop = document.createElement('div');
    pop.className = 'permission-popover';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', '选择权限档位');
    const currentMode = getState('permissionMode') || 'auto';
    for (const mode of PERMISSION_ORDER) {
      const meta = PERMISSION_META[mode];
      const opt = document.createElement('button');
      opt.type = 'button';
      opt.className = `permission-popover-option${mode === currentMode ? ' is-active' : ''}`;
      opt.setAttribute('role', 'menuitemradio');
      opt.setAttribute('aria-checked', mode === currentMode ? 'true' : 'false');

      const title = document.createElement('span');
      title.className = 'permission-option-title';
      title.textContent = `${meta.label} (${mode})`;
      const desc = document.createElement('span');
      desc.className = 'permission-option-desc';
      desc.textContent = meta.desc;

      opt.append(title, desc);
      opt.addEventListener('click', async () => {
        closePermissionPopover();
        if (mode === currentMode) return;
        try {
          await changePermissionMode(mode);
        } catch (err) {
          showToast(`切换权限模式失败：${err?.message || '未知错误'}`, 'error');
        }
      });
      pop.appendChild(opt);
    }

    permissionPopoverEl = pop;
    document.body.appendChild(pop);
    positionPermissionPopover();
    if (permChipBtn) permChipBtn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', handlePermissionOutsideClick, true);
    window.addEventListener('resize', positionPermissionPopover);
  }

  let workModeSeq = 0;

  async function toggleWorkMode() {
    if (getState('sessionMode') === 'chat') {
      showToast('聊天模式不支持计划模式', 'info', 2000);
      return;
    }
    const sessionId = getState('sessionId');
    if (!sessionId) return;
    const nextMode = getState('workMode') === 'plan' ? 'build' : 'plan';
    const mySeq = ++workModeSeq;
    try {
      const res = await api.setWorkMode(sessionId, nextMode);
      const applied = res?.workMode || nextMode;
      if (mySeq === workModeSeq && sessionId === getState('sessionId')) {
        setState({ workMode: applied });
        showToast(applied === 'plan' ? '已进入计划模式' : '已切回执行模式', 'info', 1800);
      }
    } catch (err) {
      if (mySeq === workModeSeq) {
        showToast(`切换工作模式失败：${err?.message || '未知错误'}`, 'error');
      }
    }
  }

  function closeAgentModal() {
    if (!activeAgentModal) return;
    const current = activeAgentModal;
    activeAgentModal = null;
    if (typeof current.cleanup === 'function') {
      try {
        current.cleanup();
      } catch {
        // Ignore cleanup errors.
      }
    }
    current.overlay.remove();
  }

  function openAgentModal({ id, title, type, onCleanup = null }) {
    closePermissionPopover();
    closeWorkspacePopover();
    closeModelPopover();
    if (getState('paletteOpen')) overlays?.closePalette?.({ restoreFocus: false });
    if (getState('settingsOpen')) overlays?.closeSettings?.();
    closeAgentModal();

    const overlay = document.createElement('div');
    overlay.id = id;
    overlay.className = 'overlay-backdrop agent-modal-overlay';

    const dialog = document.createElement('div');
    dialog.className = 'modal-dialog agent-modal-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', title);

    const header = document.createElement('div');
    header.className = 'modal-header';

    const titleElNode = document.createElement('h2');
    titleElNode.className = 'modal-title';
    titleElNode.textContent = title;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-btn';
    closeBtn.title = '关闭 (Esc)';
    closeBtn.setAttribute('aria-label', `关闭${title}`);
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => closeAgentModal());

    header.append(titleElNode, closeBtn);

    const body = document.createElement('div');
    body.className = 'modal-body agent-modal-body';

    dialog.append(header, body);
    overlay.appendChild(dialog);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeAgentModal();
    });

    document.body.appendChild(overlay);
    activeAgentModal = { overlay, type, body, cleanup: onCleanup };
    return { overlay, body, isOpen: () => activeAgentModal?.overlay === overlay };
  }

  function splitDiffHunks(unified) {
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

  function diffLineClass(line) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('\\')) {
      return 'is-meta';
    }
    if (line.startsWith('@@')) return 'is-hunk';
    if (line.startsWith('+')) return 'is-add';
    if (line.startsWith('-')) return 'is-del';
    return 'is-ctx';
  }

  function createUnifiedDiffElement(file, { checkpointId = '', revertedSet = null } = {}) {
    const details = document.createElement('details');
    details.className = 'inline-agent-card inline-diff-card';

    const summary = document.createElement('summary');
    summary.className = 'inline-diff-summary';

    const actionRaw = String(file?.action || 'modify').toLowerCase();
    const actionBadge = document.createElement('span');
    actionBadge.className = `inline-diff-action is-${actionRaw === 'create' ? 'create' : actionRaw === 'delete' ? 'delete' : 'modify'}`;
    actionBadge.textContent = actionRaw === 'create' ? '新建' : actionRaw === 'delete' ? '删除' : '修改';

    const relPath = String(file?.relPath || 'file');
    const pathEl = document.createElement('span');
    pathEl.className = 'inline-diff-path';
    pathEl.textContent = relPath;

    const statsEl = document.createElement('span');
    statsEl.className = 'inline-diff-stats tabular-nums';
    if (file?.skippedReason) {
      const s = document.createElement('span');
      s.className = 'inline-diff-skipped';
      s.textContent = String(file.skippedReason);
      statsEl.appendChild(s);
    } else {
      const addSpan = document.createElement('span');
      addSpan.className = 'diff-stat-add';
      addSpan.textContent = `+${Number(file?.additions) || 0}`;
      const delSpan = document.createElement('span');
      delSpan.className = 'diff-stat-del';
      delSpan.textContent = `-${Number(file?.deletions) || 0}`;
      statsEl.append(addSpan, delSpan);
    }

    summary.append(actionBadge, pathEl, statsEl);
    details.appendChild(summary);

    const diffBody = document.createElement('div');
    diffBody.className = 'inline-diff-body';
    if (file?.skippedReason) {
      const note = document.createElement('div');
      note.className = 'inline-diff-note';
      note.textContent = `未生成文本差异：${file.skippedReason}`;
      diffBody.appendChild(note);
    } else if (file?.unified) {
      const { metaLines, hunks } = splitDiffHunks(file.unified);
      if (hunks.length > 0 && checkpointId) {
        const localReverted = revertedSet || new Set();
        for (const line of metaLines) {
          if (line === '') continue;
          const lineEl = document.createElement('div');
          lineEl.className = `inline-diff-line ${diffLineClass(line)}`;
          lineEl.textContent = line;
          diffBody.appendChild(lineEl);
        }
        for (const hunk of hunks) {
          const hunkEl = document.createElement('div');
          hunkEl.className = 'inline-diff-hunk';
          const hunkHead = document.createElement('div');
          hunkHead.className = 'inline-diff-hunk-head';
          const hunkTitle = document.createElement('span');
          hunkTitle.className = 'inline-diff-hunk-title';
          hunkTitle.textContent = hunk.header;
          hunkHead.appendChild(hunkTitle);

          const linesEl = document.createElement('div');
          const already = localReverted.has(hunk.index);
          linesEl.className = `inline-diff-hunk-lines${already ? ' is-hunk-reverted' : ''}`;

          const revertBtn = document.createElement('button');
          revertBtn.type = 'button';
          revertBtn.className = `inline-diff-hunk-btn${already ? ' is-reverted' : ''}`;
          revertBtn.disabled = already;
          revertBtn.textContent = already ? '已撤销' : '撤销此块';
          revertBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (localReverted.has(hunk.index)) return;
            revertBtn.disabled = true;
            revertBtn.textContent = '撤销中…';
            try {
              await handleRevertCheckpointHunk({ checkpointId, relPath, hunkIndex: hunk.index });
              localReverted.add(hunk.index);
              revertBtn.classList.add('is-reverted');
              revertBtn.textContent = '已撤销';
              linesEl.classList.add('is-hunk-reverted');
            } catch {
              if (!localReverted.has(hunk.index)) {
                revertBtn.disabled = false;
                revertBtn.textContent = '撤销此块';
              }
            }
          });
          hunkHead.appendChild(revertBtn);

          for (const line of hunk.lines) {
            const lineEl = document.createElement('div');
            lineEl.className = `inline-diff-line ${diffLineClass(line)}`;
            lineEl.textContent = line === '' ? ' ' : line;
            linesEl.appendChild(lineEl);
          }
          hunkEl.append(hunkHead, linesEl);
          diffBody.appendChild(hunkEl);
        }
      } else {
        for (const line of String(file.unified).split(/\r?\n/)) {
          const lineEl = document.createElement('div');
          lineEl.className = `inline-diff-line ${diffLineClass(line)}`;
          lineEl.textContent = line === '' ? ' ' : line;
          diffBody.appendChild(lineEl);
        }
      }
      if (file.truncated) {
        const note = document.createElement('div');
        note.className = 'inline-diff-note';
        note.textContent = '（差异较长，已截断显示）';
        diffBody.appendChild(note);
      }
    } else {
      const note = document.createElement('div');
      note.className = 'inline-diff-note';
      note.textContent = '无文本变更内容';
      diffBody.appendChild(note);
    }
    details.appendChild(diffBody);
    return details;
  }

  async function refreshProcessesState() {
    try {
      const res = await api.listProcesses();
      const processes = Array.isArray(res?.processes) ? res.processes : [];
      setState({ backgroundProcesses: processes });
      return processes;
    } catch {
      return getState('backgroundProcesses') || [];
    }
  }

  function openProcessesModal() {
    let selectedId = null;
    let selectedDetail = null;
    let pollTimer = null;
    let loadingList = false;
    const stdinDrafts = new Map();

    const modal = openAgentModal({
      id: 'processes-modal-overlay',
      title: '后台进程',
      type: 'processes',
      onCleanup: () => {
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      },
    });

    const toolbar = document.createElement('div');
    toolbar.className = 'agent-modal-toolbar';
    const metaEl = document.createElement('span');
    metaEl.className = 'agent-modal-meta';
    metaEl.textContent = '正在加载进程列表…';
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'ghost-button small-button';
    refreshBtn.textContent = '刷新';
    toolbar.append(metaEl, refreshBtn);

    const listEl = document.createElement('div');
    listEl.className = 'agent-modal-list';
    modal.body.append(toolbar, listEl);

    const applyStatusPill = (pillEl, proc) => {
      const isRunning = proc.status === 'running';
      pillEl.className = `agent-status-pill ${isRunning ? 'is-warn' : proc.status === 'killed' ? 'is-err' : 'is-ok'}`;
      pillEl.textContent = isRunning
        ? '运行中'
        : proc.status === 'killed'
          ? '已停止'
          : `已退出${proc.exitCode !== null && proc.exitCode !== undefined ? ` (${proc.exitCode})` : ''}`;
    };

    const renderList = ({ preserveFocus = false } = {}) => {
      if (!modal.isOpen()) return;
      const processes = Array.isArray(getState('backgroundProcesses'))
        ? getState('backgroundProcesses')
        : [];
      const runningCount = processes.filter((p) => p && p.status === 'running').length;
      metaEl.textContent = `共 ${processes.length} 个记录 · ${runningCount} 个运行中`;

      if (preserveFocus && selectedId) {
        const active = document.activeElement;
        if (
          active &&
          listEl.contains(active) &&
          active.tagName === 'INPUT' &&
          active.dataset.procStdinId === selectedId &&
          (!selectedDetail || selectedDetail.status === 'running')
        ) {
          const preEl = Array.from(listEl.querySelectorAll('pre[data-proc-log-id]'))
            .find((el) => el.dataset.procLogId === selectedId);
          if (preEl && selectedDetail) {
            preEl.textContent = selectedDetail.logs || '（暂无输出）';
          }
          const byId = new Map(processes.filter(Boolean).map((p) => [p.id, p]));
          for (const pillEl of listEl.querySelectorAll('span[data-proc-status-id]')) {
            const procId = pillEl.dataset.procStatusId;
            if (procId === selectedId) continue;
            const proc = byId.get(procId);
            if (proc) applyStatusPill(pillEl, proc);
          }
          for (const killBtn of listEl.querySelectorAll('button[data-proc-kill-id]')) {
            const procId = killBtn.dataset.procKillId;
            if (procId === selectedId) continue;
            const proc = byId.get(procId);
            if (proc && proc.status !== 'running') killBtn.remove();
          }
          return;
        }
      }

      listEl.textContent = '';

      if (!processes.length) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = '暂无后台进程记录';
        listEl.appendChild(empty);
        return;
      }

      const ordered = [...processes].sort((a, b) => {
        if (a.status === 'running' && b.status !== 'running') return -1;
        if (a.status !== 'running' && b.status === 'running') return 1;
        return String(b.startedAt || '').localeCompare(String(a.startedAt || ''));
      });

      for (const proc of ordered) {
        if (!proc) continue;
        const card = document.createElement('div');
        card.className = 'agent-modal-card';

        const head = document.createElement('div');
        head.className = 'agent-modal-card-head';

        const main = document.createElement('div');
        main.className = 'agent-modal-card-main';

        const titleRow = document.createElement('div');
        titleRow.className = 'agent-modal-card-title-row';

        const nameEl = document.createElement('span');
        nameEl.className = 'agent-modal-card-title';
        nameEl.textContent = proc.label || proc.command || proc.id;

        const statusPill = document.createElement('span');
        const isRunning = proc.status === 'running';
        statusPill.dataset.procStatusId = proc.id;
        applyStatusPill(statusPill, proc);

        titleRow.append(nameEl, statusPill);
        if (proc.pid) {
          const pidEl = document.createElement('span');
          pidEl.className = 'agent-status-pill';
          pidEl.textContent = `PID ${proc.pid}`;
          titleRow.appendChild(pidEl);
        }

        const sub = document.createElement('div');
        sub.className = 'agent-modal-card-sub';
        sub.textContent = `${proc.command || ''}${proc.cwd ? `  ·  ${proc.cwd}` : ''}`;

        main.append(titleRow, sub);

        const actions = document.createElement('div');
        actions.className = 'agent-modal-card-actions';

        const logBtn = document.createElement('button');
        logBtn.type = 'button';
        logBtn.className = 'inline-card-btn';
        logBtn.textContent = selectedId === proc.id ? '收起日志' : '日志';
        logBtn.addEventListener('click', async () => {
          if (selectedId === proc.id) {
            selectedId = null;
            selectedDetail = null;
            renderList();
            return;
          }
          selectedId = proc.id;
          selectedDetail = null;
          renderList();
          await fetchSelectedDetail();
        });
        actions.appendChild(logBtn);

        if (isRunning) {
          const killBtn = document.createElement('button');
          killBtn.type = 'button';
          killBtn.className = 'inline-card-btn is-danger';
          killBtn.dataset.procKillId = proc.id;
          killBtn.textContent = '停止';
          killBtn.addEventListener('click', async () => {
            killBtn.disabled = true;
            try {
              await api.killProcess(proc.id);
              showToast(`已停止进程 ${proc.label || proc.id}`, 'info', 1800);
              await refreshAll();
            } catch (err) {
              killBtn.disabled = false;
              showToast(`停止进程失败：${err?.message || '未知错误'}`, 'error');
            }
          });
          actions.appendChild(killBtn);
        }

        head.append(main, actions);
        card.appendChild(head);

        if (selectedId === proc.id) {
          const detail = document.createElement('div');
          detail.className = 'agent-modal-detail';
          const pre = document.createElement('pre');
          pre.className = 'agent-log-pre';
          pre.dataset.procLogId = proc.id;
          if (!selectedDetail) {
            pre.textContent = '正在读取日志…';
          } else {
            pre.textContent = selectedDetail.logs || '（暂无输出）';
          }
          detail.appendChild(pre);

          if (selectedDetail?.truncated) {
            const note = document.createElement('span');
            note.className = 'agent-modal-meta';
            note.textContent = '仅显示末尾输出日志（已截断）';
            detail.appendChild(note);
          }

          if (isRunning) {
            const stdinForm = document.createElement('form');
            stdinForm.className = 'agent-stdin-row';
            const stdinInput = document.createElement('input');
            stdinInput.type = 'text';
            stdinInput.className = 'model-custom-input';
            stdinInput.placeholder = '向进程 stdin 发送一行输入…';
            stdinInput.dataset.procStdinId = proc.id;
            stdinInput.value = stdinDrafts.get(proc.id) || '';
            stdinInput.addEventListener('input', () => {
              stdinDrafts.set(proc.id, stdinInput.value);
            });
            stdinInput.setAttribute('aria-label', '进程 stdin 输入');
            const sendBtn = document.createElement('button');
            sendBtn.type = 'submit';
            sendBtn.className = 'inline-card-btn';
            sendBtn.textContent = '发送';
            stdinForm.append(stdinInput, sendBtn);
            stdinForm.addEventListener('submit', async (e) => {
              e.preventDefault();
              const text = stdinInput.value;
              if (!text) return;
              sendBtn.disabled = true;
              try {
                await api.sendProcessInput(proc.id, text, true);
                stdinInput.value = '';
                stdinDrafts.delete(proc.id);
                showToast('已发送 stdin 输入', 'success', 1500);
                setTimeout(() => {
                  if (modal.isOpen() && selectedId === proc.id) void fetchSelectedDetail();
                }, 250);
              } catch (err) {
                showToast(`发送输入失败：${err?.message || '未知错误'}`, 'error');
              } finally {
                sendBtn.disabled = false;
              }
            });
            detail.appendChild(stdinForm);
          }

          card.appendChild(detail);
        }

        listEl.appendChild(card);
      }
    };

    const fetchSelectedDetail = async () => {
      if (!selectedId || !modal.isOpen()) return;
      const targetId = selectedId;
      try {
        const res = await api.getProcessDetail(targetId);
        const detail = res?.process ?? res;
        if (modal.isOpen() && selectedId === targetId && detail && typeof detail === 'object') {
          selectedDetail = detail;
          renderList();
        }
      } catch (err) {
        if (modal.isOpen() && selectedId === targetId) {
          selectedDetail = { logs: `读取日志失败：${err?.message || '未知错误'}`, truncated: false };
          renderList();
        }
      }
    };

    const refreshAll = async ({ preserveFocus = false } = {}) => {
      if (loadingList || !modal.isOpen()) return;
      loadingList = true;
      try {
        await refreshProcessesState();
        const targetId = selectedId;
        if (targetId) {
          const res = await api.getProcessDetail(targetId).catch(() => null);
          const detail = res?.process ?? res;
          if (targetId === selectedId && detail && typeof detail === 'object') {
            selectedDetail = detail;
          }
        }
        renderList({ preserveFocus });
      } finally {
        loadingList = false;
      }
    };

    refreshBtn.addEventListener('click', () => void refreshAll());
    void refreshAll();
    pollTimer = setInterval(() => {
      if (!modal.isOpen()) return;
      void refreshAll({ preserveFocus: true });
    }, 2000);
  }

  function openCheckpointsModal() {
    const sessionId = getState('sessionId');
    let checkpoints = [];
    const expandedDetails = new Map();
    const revertedHunksMap = new Map();
    const confirmingIds = new Set();

    const modal = openAgentModal({
      id: 'checkpoints-modal-overlay',
      title: '文件快照与回滚',
      type: 'checkpoints',
    });

    const toolbar = document.createElement('div');
    toolbar.className = 'agent-modal-toolbar';
    const metaEl = document.createElement('span');
    metaEl.className = 'agent-modal-meta';
    metaEl.textContent = '正在加载本会话快照…';
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'ghost-button small-button';
    refreshBtn.textContent = '刷新';
    toolbar.append(metaEl, refreshBtn);

    const listEl = document.createElement('div');
    listEl.className = 'agent-modal-list';
    modal.body.append(toolbar, listEl);

    const renderList = () => {
      if (!modal.isOpen()) return;
      metaEl.textContent = `共 ${checkpoints.length} 个轮次快照`;
      listEl.textContent = '';

      if (!checkpoints.length) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = '当前会话尚无文件修改快照';
        listEl.appendChild(empty);
        return;
      }

      for (const cp of checkpoints) {
        if (!cp) continue;
        const cpId = String(cp.id || cp.checkpointId || '');
        const isRolledBack = cp.status === 'rolled_back';

        const card = document.createElement('div');
        card.className = 'agent-modal-card';

        const head = document.createElement('div');
        head.className = 'agent-modal-card-head';

        const main = document.createElement('div');
        main.className = 'agent-modal-card-main';

        const titleRow = document.createElement('div');
        titleRow.className = 'agent-modal-card-title-row';

        const title = document.createElement('span');
        title.className = 'agent-modal-card-title';
        title.textContent = cp.label || `第 ${(Number(cp.turnIndex) || 0) + 1} 轮改动`;

        const statusPill = document.createElement('span');
        statusPill.className = `agent-status-pill ${isRolledBack ? '' : 'is-ok'}`;
        statusPill.textContent = isRolledBack ? '已回滚' : '有效';

        titleRow.append(title, statusPill);

        const sub = document.createElement('div');
        sub.className = 'agent-modal-card-sub tabular-nums';
        const fileCount = Number(cp.fileCount) || (Array.isArray(cp.files) ? cp.files.length : 0);
        const totalAdd = Number(cp.totalAdditions) || 0;
        const totalDel = Number(cp.totalDeletions) || 0;
        const timeStr = cp.createdAt ? new Date(cp.createdAt).toLocaleString('zh-CN', { hour12: false }) : '';
        sub.textContent = `${fileCount} 个文件 (+${totalAdd} -${totalDel})${timeStr ? ` · ${timeStr}` : ''}`;

        main.append(titleRow, sub);

        const actions = document.createElement('div');
        actions.className = 'agent-modal-card-actions';

        const diffBtn = document.createElement('button');
        diffBtn.type = 'button';
        diffBtn.className = 'inline-card-btn';
        diffBtn.textContent = expandedDetails.has(cpId) ? '收起差异' : '查看差异';
        diffBtn.addEventListener('click', async () => {
          if (expandedDetails.has(cpId)) {
            expandedDetails.delete(cpId);
            renderList();
            return;
          }
          diffBtn.disabled = true;
          try {
            const detailRes = await api.getCheckpointDetail(cpId);
            const detail = detailRes?.checkpoint ?? detailRes;
            if (detail && typeof detail === 'object') {
              expandedDetails.set(cpId, detail);
              renderList();
            }
          } catch (err) {
            showToast(`加载快照差异失败：${err?.message || '未知错误'}`, 'error');
          } finally {
            diffBtn.disabled = false;
          }
        });
        actions.appendChild(diffBtn);

        const rollbackBtn = document.createElement('button');
        rollbackBtn.type = 'button';
        rollbackBtn.className = `inline-card-btn${confirmingIds.has(cpId) ? ' is-confirming' : ' is-danger'}`;
        rollbackBtn.disabled = isRolledBack;
        rollbackBtn.textContent = isRolledBack
          ? '已回滚'
          : confirmingIds.has(cpId)
            ? '确认回滚？'
            : '撤销本轮改动';
        rollbackBtn.addEventListener('click', async () => {
          if (isRolledBack) return;
          if (!confirmingIds.has(cpId)) {
            confirmingIds.add(cpId);
            renderList();
            setTimeout(() => {
              if (confirmingIds.delete(cpId) && modal.isOpen()) {
                renderList();
              }
            }, 4000);
            return;
          }
          confirmingIds.delete(cpId);
          rollbackBtn.disabled = true;
          rollbackBtn.textContent = '回滚中…';
          try {
            await handleRollbackCheckpoint(cpId);
            cp.status = 'rolled_back';
            renderList();
          } catch {
            rollbackBtn.disabled = false;
            rollbackBtn.textContent = '撤销本轮改动';
          }
        });
        actions.appendChild(rollbackBtn);

        head.append(main, actions);
        card.appendChild(head);

        if (expandedDetails.has(cpId)) {
          const detail = expandedDetails.get(cpId);
          const detailEl = document.createElement('div');
          detailEl.className = 'agent-modal-detail agent-checkpoint-files';
          const files = Array.isArray(detail?.files) ? detail.files : [];
          if (!files.length) {
            const note = document.createElement('span');
            note.className = 'agent-modal-meta';
            note.textContent = '该快照无文件明细';
            detailEl.appendChild(note);
          } else {
            for (const f of files) {
              const fKey = `${cpId}:${String(f?.relPath || '')}`;
              if (!revertedHunksMap.has(fKey)) revertedHunksMap.set(fKey, new Set());
              detailEl.appendChild(
                createUnifiedDiffElement(f, {
                  checkpointId: isRolledBack ? '' : cpId,
                  revertedSet: revertedHunksMap.get(fKey),
                })
              );
            }
          }
          card.appendChild(detailEl);
        }

        listEl.appendChild(card);
      }
    };

    const loadList = async () => {
      if (!sessionId) return;
      try {
        const res = await api.listCheckpoints(sessionId);
        checkpoints = Array.isArray(res?.checkpoints) ? res.checkpoints : [];
        renderList();
      } catch (err) {
        metaEl.textContent = `加载失败：${err?.message || '未知错误'}`;
      }
    };

    refreshBtn.addEventListener('click', () => void loadList());
    void loadList();
  }

  function parseMcpArgs(raw) {
    const text = String(raw || '').trim();
    if (!text) return [];
    const args = [];
    let token = '';
    let hasToken = false;
    let quote = null;

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (quote === "'") {
        if (ch === "'") {
          quote = null;
        } else {
          token += ch;
        }
        continue;
      }
      if (quote === '"') {
        if (ch === '\\') {
          const next = text[i + 1];
          if (next === '"' || next === '\\') {
            token += next;
            i += 1;
          } else {
            token += ch;
          }
        } else if (ch === '"') {
          quote = null;
        } else {
          token += ch;
        }
        continue;
      }

      if (ch === '\\') {
        const next = text[i + 1];
        if (next === '"' || next === "'" || next === '\\' || (next && /\s/.test(next))) {
          token += next;
          i += 1;
        } else {
          token += ch;
        }
        hasToken = true;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        hasToken = true;
      } else if (/\s/.test(ch)) {
        if (hasToken) {
          args.push(token);
          token = '';
          hasToken = false;
        }
      } else {
        token += ch;
        hasToken = true;
      }
    }

    if (quote !== null) {
      throw new Error('参数中存在未闭合的引号，请检查成对的 " 或 \'');
    }
    if (hasToken) {
      args.push(token);
    }
    return args;
  }

  function parseMcpKeyValue(raw, label = '环境变量') {
    const map = {};
    const lines = String(raw || '').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) {
        throw new Error(`${label}格式错误：「${trimmed}」，请使用 KEY=VALUE`);
      }
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1);
      if (!key) throw new Error(`${label}名不能为空：「${trimmed}」`);
      map[key] = value;
    }
    return map;
  }

  function hasKeyValueLines(raw) {
    return String(raw || '')
      .split(/\r?\n/)
      .some((line) => {
        const t = line.trim();
        return t && !t.startsWith('#');
      });
  }

  function openMcpModal() {
    let busyId = null;
    const confirmDeleteIds = new Set();

    const modal = openAgentModal({
      id: 'mcp-modal-overlay',
      title: 'MCP 服务器管理',
      type: 'mcp',
    });

    const toolbar = document.createElement('div');
    toolbar.className = 'agent-modal-toolbar';
    const metaEl = document.createElement('span');
    metaEl.className = 'agent-modal-meta';
    metaEl.textContent = '支持 stdio / HTTP / SSE；仅显式点击「连接」后才会启用外部工具服务。';
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'ghost-button small-button';
    refreshBtn.textContent = '刷新';
    toolbar.append(metaEl, refreshBtn);

    const listEl = document.createElement('div');
    listEl.className = 'agent-modal-list';

    const form = document.createElement('form');
    form.className = 'agent-form-card';
    const formTitle = document.createElement('div');
    formTitle.className = 'settings-section-title';
    formTitle.textContent = '添加 / 更新 MCP 服务器';

    const grid = document.createElement('div');
    grid.className = 'agent-form-grid';

    const makeField = (labelText, inputEl, fullWidth = false) => {
      const wrap = document.createElement('label');
      wrap.className = `agent-form-field${fullWidth ? ' is-full' : ''}`;
      const lbl = document.createElement('span');
      lbl.className = 'agent-form-label';
      lbl.textContent = labelText;
      wrap.append(lbl, inputEl);
      return wrap;
    };

    const idInput = document.createElement('input');
    idInput.type = 'text';
    idInput.className = 'model-custom-input';
    idInput.placeholder = '可选，如 fs-local';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'model-custom-input';
    nameInput.placeholder = '名称，如 Filesystem';
    nameInput.required = true;

    const transportSelect = document.createElement('select');
    transportSelect.className = 'agent-select';
    for (const opt of [
      { value: 'stdio', label: 'stdio（本地子进程）' },
      { value: 'http', label: 'http（Streamable HTTP）' },
      { value: 'sse', label: 'sse（HTTP + SSE）' },
    ]) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      transportSelect.appendChild(o);
    }

    const cmdInput = document.createElement('input');
    cmdInput.type = 'text';
    cmdInput.className = 'model-custom-input';
    cmdInput.placeholder = '例如 npx 或 node';

    const argsInput = document.createElement('textarea');
    argsInput.className = 'agent-textarea';
    argsInput.placeholder = '空格或换行分隔，例如 -y @modelcontextprotocol/server-filesystem D:\\code';

    const envInput = document.createElement('textarea');
    envInput.className = 'agent-textarea';
    envInput.placeholder = '可选，每行一个 KEY=VALUE（仅回显键名，不回显密钥值）';

    const urlInput = document.createElement('input');
    urlInput.type = 'text';
    urlInput.className = 'model-custom-input';
    urlInput.placeholder = '例如 https://mcp.example.com/mcp 或 http://127.0.0.1:8080/sse';

    const headersInput = document.createElement('textarea');
    headersInput.className = 'agent-textarea';
    headersInput.placeholder = '可选，每行一个 KEY=VALUE，例如 Authorization=Bearer ...（仅回显键名）';

    const cmdField = makeField('命令 *', cmdInput, true);
    const argsField = makeField('参数（args）', argsInput, true);
    const envField = makeField('环境变量（KEY=VALUE）', envInput, true);
    const urlField = makeField('URL *', urlInput, true);
    const headersField = makeField('请求头（KEY=VALUE）', headersInput, true);
    const remoteHeadersNote = document.createElement('div');
    remoteHeadersNote.className = 'agent-modal-meta';
    remoteHeadersNote.textContent = '提示：将远程服务器 URL 修改为不同源（origin）时，先前保存的请求头会被清空，除非重新填写。';
    headersField.appendChild(remoteHeadersNote);

    grid.append(
      makeField('ID（可选）', idInput),
      makeField('名称 *', nameInput),
      makeField('传输协议 (transport)', transportSelect, true),
      cmdField,
      argsField,
      envField,
      urlField,
      headersField
    );

    const syncTransportFields = () => {
      const t = transportSelect.value;
      const isRemote = t === 'http' || t === 'sse';
      cmdField.hidden = isRemote;
      argsField.hidden = isRemote;
      envField.hidden = isRemote;
      urlField.hidden = !isRemote;
      headersField.hidden = !isRemote;
      cmdInput.required = !isRemote;
      urlInput.required = isRemote;
    };
    transportSelect.addEventListener('change', syncTransportFields);
    syncTransportFields();

    const formActions = document.createElement('div');
    formActions.className = 'model-conn-actions';
    const cancelEditBtn = document.createElement('button');
    cancelEditBtn.type = 'button';
    cancelEditBtn.className = 'inline-card-btn';
    cancelEditBtn.textContent = '重置表单';
    cancelEditBtn.hidden = true;
    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'inline-card-btn is-primary';
    saveBtn.textContent = '保存';
    formActions.append(cancelEditBtn, saveBtn);

    const resetForm = () => {
      idInput.value = '';
      nameInput.value = '';
      transportSelect.value = 'stdio';
      cmdInput.value = '';
      argsInput.value = '';
      envInput.value = '';
      urlInput.value = '';
      headersInput.value = '';
      envInput.placeholder = '可选，每行一个 KEY=VALUE（仅回显键名，不回显密钥值）';
      headersInput.placeholder = '可选，每行一个 KEY=VALUE，例如 Authorization=Bearer ...（仅回显键名）';
      cancelEditBtn.hidden = true;
      syncTransportFields();
    };
    cancelEditBtn.addEventListener('click', resetForm);

    form.append(formTitle, grid, formActions);
    modal.body.append(toolbar, listEl, form);

    const syncToolsAfterMcpChange = async () => {
      try {
        const toolsPayload = await api.getTools();
        const { tools, enabledPacks } = normalizeToolsPayload(toolsPayload);
        const prevHealth = getState('health') || {};
        setState({
          tools,
          enabledPacks,
          health: {
            ...prevHealth,
            toolCount: tools.length,
          },
        });
      } catch {
        // Ignore tool refresh error.
      }
    };

    const renderList = () => {
      if (!modal.isOpen()) return;
      const servers = Array.isArray(getState('mcpServers')) ? getState('mcpServers') : [];
      listEl.textContent = '';

      if (!servers.length) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = '尚未保存任何 MCP 服务器配置';
        listEl.appendChild(empty);
        return;
      }

      for (const srv of servers) {
        if (!srv) continue;
        const transport = srv.transport === 'http' || srv.transport === 'sse' ? srv.transport : 'stdio';
        const isRemote = transport === 'http' || transport === 'sse';

        const card = document.createElement('div');
        card.className = 'agent-modal-card';

        const head = document.createElement('div');
        head.className = 'agent-modal-card-head';

        const main = document.createElement('div');
        main.className = 'agent-modal-card-main';

        const titleRow = document.createElement('div');
        titleRow.className = 'agent-modal-card-title-row';

        const nameEl = document.createElement('span');
        nameEl.className = 'agent-modal-card-title';
        nameEl.textContent = srv.name || srv.id;

        const idTag = document.createElement('span');
        idTag.className = 'agent-status-pill';
        idTag.textContent = srv.id;

        const transportTag = document.createElement('span');
        transportTag.className = 'agent-status-pill';
        transportTag.textContent = transport.toUpperCase();

        const statusPill = document.createElement('span');
        if (srv.connected) {
          statusPill.className = 'agent-status-pill is-ok';
          statusPill.textContent = `已连接 ${Number(srv.toolCount) || 0} 工具`;
        } else if (srv.error) {
          statusPill.className = 'agent-status-pill is-err';
          statusPill.textContent = '连接错误';
        } else {
          statusPill.className = 'agent-status-pill';
          statusPill.textContent = '未连接';
        }

        titleRow.append(nameEl, idTag, transportTag, statusPill);

        const sub = document.createElement('div');
        sub.className = 'agent-modal-card-sub';
        if (isRemote) {
          const headerKeys = Array.isArray(srv.headerKeys) ? srv.headerKeys : [];
          sub.textContent = `${srv.url || ''}${headerKeys.length ? `  ·  headers: ${headerKeys.join(', ')}` : ''}`;
        } else {
          const argsText = Array.isArray(srv.args) ? srv.args.join(' ') : '';
          const envKeys = Array.isArray(srv.envKeys) ? srv.envKeys : [];
          sub.textContent = `${srv.command || ''}${argsText ? ` ${argsText}` : ''}${envKeys.length ? `  ·  env: ${envKeys.join(', ')}` : ''}`;
        }

        main.append(titleRow, sub);

        const actions = document.createElement('div');
        actions.className = 'agent-modal-card-actions';
        const isBusy = busyId === srv.id;

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'inline-card-btn';
        editBtn.disabled = isBusy;
        editBtn.textContent = '编辑';
        editBtn.addEventListener('click', () => {
          idInput.value = srv.id || '';
          nameInput.value = srv.name || '';
          transportSelect.value = transport;
          cmdInput.value = srv.command || '';
          argsInput.value = Array.isArray(srv.args) ? srv.args.join(' ') : '';
          urlInput.value = srv.url || '';
          envInput.value = '';
          headersInput.value = '';
          const eKeys = Array.isArray(srv.envKeys) ? srv.envKeys : [];
          const hKeys = Array.isArray(srv.headerKeys) ? srv.headerKeys : [];
          envInput.placeholder = eKeys.length
            ? `留空保留已有 env（${eKeys.join(', ')}）`
            : '可选，每行一个 KEY=VALUE（仅回显键名）';
          headersInput.placeholder = hKeys.length
            ? `留空保留已有 headers（${hKeys.join(', ')}）`
            : '可选，每行一个 KEY=VALUE（仅回显键名）';
          cancelEditBtn.hidden = false;
          syncTransportFields();
          form.scrollIntoView({ block: 'nearest' });
          nameInput.focus();
        });
        actions.appendChild(editBtn);

        if (srv.connected) {
          const discBtn = document.createElement('button');
          discBtn.type = 'button';
          discBtn.className = 'inline-card-btn';
          discBtn.disabled = isBusy;
          discBtn.textContent = isBusy ? '断开中…' : '断开';
          discBtn.addEventListener('click', async () => {
            busyId = srv.id;
            renderList();
            try {
              const res = await api.disconnectMcpServer(srv.id);
              if (Array.isArray(res?.servers)) setState({ mcpServers: res.servers });
              else await loadServers();
              await syncToolsAfterMcpChange();
              showToast(`已断开 MCP：${srv.name || srv.id}`, 'info', 1800);
            } catch (err) {
              showToast(`断开失败：${err?.message || '未知错误'}`, 'error');
            } finally {
              busyId = null;
              renderList();
            }
          });
          actions.appendChild(discBtn);
        } else {
          const connBtn = document.createElement('button');
          connBtn.type = 'button';
          connBtn.className = 'inline-card-btn is-primary';
          connBtn.disabled = isBusy;
          connBtn.textContent = isBusy ? '连接中…' : '连接';
          connBtn.addEventListener('click', async () => {
            busyId = srv.id;
            renderList();
            try {
              const res = await api.connectMcpServer(srv.id);
              if (Array.isArray(res?.servers)) setState({ mcpServers: res.servers });
              else await loadServers();
              await syncToolsAfterMcpChange();
              const toolCount = Number(res?.toolCount ?? res?.server?.toolCount ?? 0) || 0;
              showToast(`已连接 MCP：${srv.name || srv.id}（${toolCount} 工具）`, 'success', 2200);
            } catch (err) {
              showToast(`连接失败：${err?.message || '未知错误'}`, 'error');
              await loadServers();
            } finally {
              busyId = null;
              renderList();
            }
          });
          actions.appendChild(connBtn);
        }

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = `inline-card-btn${confirmDeleteIds.has(srv.id) ? ' is-confirming' : ' is-danger'}`;
        delBtn.disabled = isBusy;
        delBtn.textContent = confirmDeleteIds.has(srv.id) ? '确认删除？' : '删除';
        delBtn.addEventListener('click', async () => {
          if (!confirmDeleteIds.has(srv.id)) {
            confirmDeleteIds.add(srv.id);
            renderList();
            setTimeout(() => {
              if (confirmDeleteIds.delete(srv.id) && modal.isOpen()) renderList();
            }, 4000);
            return;
          }
          confirmDeleteIds.delete(srv.id);
          busyId = srv.id;
          renderList();
          try {
            const res = await api.deleteMcpServer(srv.id);
            if (Array.isArray(res?.servers)) setState({ mcpServers: res.servers });
            else await loadServers();
            await syncToolsAfterMcpChange();
            showToast(`已删除 MCP：${srv.name || srv.id}`, 'info', 1800);
          } catch (err) {
            showToast(`删除失败：${err?.message || '未知错误'}`, 'error');
          } finally {
            busyId = null;
            renderList();
          }
        });
        actions.appendChild(delBtn);

        head.append(main, actions);
        card.appendChild(head);

        if (srv.error) {
          const errEl = document.createElement('div');
          errEl.className = 'agent-error-text';
          errEl.textContent = `错误：${srv.error}`;
          card.appendChild(errEl);
        }

        listEl.appendChild(card);
      }
    };

    const loadServers = async () => {
      try {
        const res = await api.listMcpServers();
        if (Array.isArray(res?.servers)) {
          setState({ mcpServers: res.servers });
        }
        renderList();
      } catch (err) {
        metaEl.textContent = `读取 MCP 列表失败：${err?.message || '未知错误'}`;
      }
    };

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = nameInput.value.trim();
      const transport = transportSelect.value === 'http' || transportSelect.value === 'sse'
        ? transportSelect.value
        : 'stdio';
      const isRemote = transport === 'http' || transport === 'sse';
      const serverId = idInput.value.trim();
      const existingServers = Array.isArray(getState('mcpServers')) ? getState('mcpServers') : [];
      const isEditingExisting = Boolean(serverId && existingServers.some((s) => s && s.id === serverId));

      let cfg;
      if (isRemote) {
        const url = urlInput.value.trim();
        if (!name || !url) {
          showToast('请填写服务器名称和 URL', 'warning');
          return;
        }
        let headers;
        if (hasKeyValueLines(headersInput.value) || !isEditingExisting) {
          try {
            headers = parseMcpKeyValue(headersInput.value, '请求头');
          } catch (err) {
            showToast(err.message, 'error');
            return;
          }
        }
        cfg = {
          ...(serverId ? { id: serverId } : {}),
          name,
          transport,
          url,
          ...(headers !== undefined ? { headers } : {}),
          ...(isEditingExisting ? {} : { enabled: true }),
        };
      } else {
        const command = cmdInput.value.trim();
        if (!name || !command) {
          showToast('请填写服务器名称和命令', 'warning');
          return;
        }
        let env;
        if (hasKeyValueLines(envInput.value) || !isEditingExisting) {
          try {
            env = parseMcpKeyValue(envInput.value, '环境变量');
          } catch (err) {
            showToast(err.message, 'error');
            return;
          }
        }
        let args;
        try {
          args = parseMcpArgs(argsInput.value);
        } catch (err) {
          showToast(err.message, 'error');
          return;
        }
        cfg = {
          ...(serverId ? { id: serverId } : {}),
          name,
          transport: 'stdio',
          command,
          args,
          ...(env !== undefined ? { env } : {}),
          ...(isEditingExisting ? {} : { enabled: true }),
        };
      }

      saveBtn.disabled = true;
      try {
        const res = await api.saveMcpServer(cfg);
        if (Array.isArray(res?.servers)) setState({ mcpServers: res.servers });
        else await loadServers();
        resetForm();
        showToast('已保存 MCP 服务器，请手动点击「连接」启用', 'success', 2600);
        renderList();
      } catch (err) {
        showToast(`保存失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        saveBtn.disabled = false;
      }
    });

    refreshBtn.addEventListener('click', () => void loadServers());
    renderList();
    void loadServers();
  }

  // --- Wave-2 Modals: Usage & Model Meta, Search Config, Automation & Fallback ---

  function formatUsd(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) {
      return '未定价';
    }
    const num = Number(value);
    if (num === 0) return '$0.00';
    if (num < 0.01) return `$${num.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}`;
    return `$${num.toFixed(4)}`;
  }

  function formatCompactInt(n) {
    const val = Number(n) || 0;
    if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
    if (val >= 10_000) return `${(val / 1000).toFixed(1)}k`;
    return Math.round(val).toLocaleString('en-US');
  }

  function makeModalField(labelText, inputEl, fullWidth = false) {
    const wrap = document.createElement('label');
    wrap.className = `agent-form-field${fullWidth ? ' is-full' : ''}`;
    const lbl = document.createElement('span');
    lbl.className = 'agent-form-label';
    lbl.textContent = labelText;
    wrap.append(lbl, inputEl);
    return wrap;
  }

  function openUsageModal() {
    let days = 30;
    let currentSessionOnly = false;
    let usageData = null;
    let metaData = null;
    let selectedModel = getState('health')?.model || '';
    let requestSeq = 0;

    const modal = openAgentModal({
      id: 'usage-modal-overlay',
      title: '用量与模型配置',
      type: 'usage',
    });

    const toolbar = document.createElement('div');
    toolbar.className = 'agent-modal-toolbar';
    const metaEl = document.createElement('span');
    metaEl.className = 'agent-modal-meta';
    metaEl.textContent = '正在加载用量统计…';

    const ctrlGroup = document.createElement('div');
    ctrlGroup.className = 'agent-toolbar-group';

    const daysSelect = document.createElement('select');
    daysSelect.className = 'agent-select agent-toolbar-select';
    for (const d of [7, 30, 90]) {
      const opt = document.createElement('option');
      opt.value = String(d);
      opt.textContent = `最近 ${d} 天`;
      if (d === days) opt.selected = true;
      daysSelect.appendChild(opt);
    }

    const scopeLabel = document.createElement('label');
    scopeLabel.className = 'agent-inline-check';
    const scopeCheck = document.createElement('input');
    scopeCheck.type = 'checkbox';
    const scopeText = document.createElement('span');
    scopeText.textContent = '仅当前会话';
    scopeLabel.append(scopeCheck, scopeText);

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'ghost-button small-button';
    refreshBtn.textContent = '刷新';

    ctrlGroup.append(daysSelect, scopeLabel, refreshBtn);
    toolbar.append(metaEl, ctrlGroup);

    const summaryGrid = document.createElement('div');
    summaryGrid.className = 'usage-summary-grid';

    const USAGE_SOURCE_LABELS = {
      chat: '聊天',
      compact: '摘要压缩',
      classify: '路由分类',
      subagent: '子 Agent',
    };

    const bySourceSection = document.createElement('div');
    bySourceSection.className = 'agent-section-box';
    bySourceSection.hidden = true;
    const bySourceTitle = document.createElement('div');
    bySourceTitle.className = 'settings-section-title';
    bySourceTitle.textContent = '按来源统计';
    const bySourceContainer = document.createElement('div');
    bySourceSection.append(bySourceTitle, bySourceContainer);

    const byModelSection = document.createElement('div');
    byModelSection.className = 'agent-section-box';
    const byModelTitle = document.createElement('div');
    byModelTitle.className = 'settings-section-title';
    byModelTitle.textContent = '按模型统计';
    const byModelContainer = document.createElement('div');
    byModelSection.append(byModelTitle, byModelContainer);

    const byDaySection = document.createElement('div');
    byDaySection.className = 'agent-section-box';
    const byDayTitle = document.createElement('div');
    byDayTitle.className = 'settings-section-title';
    byDayTitle.textContent = '按日趋势';
    const byDayContainer = document.createElement('div');
    byDaySection.append(byDayTitle, byDayContainer);

    // Model Meta Override Editor
    const editorForm = document.createElement('form');
    editorForm.className = 'agent-form-card';
    const editorHead = document.createElement('div');
    editorHead.className = 'agent-section-head';
    const editorTitle = document.createElement('div');
    editorTitle.className = 'settings-section-title';
    editorTitle.textContent = '当前模型窗口与单价';
    const editorStatusPill = document.createElement('span');
    editorStatusPill.className = 'agent-status-pill';
    editorStatusPill.textContent = '预设 / 默认';
    editorHead.append(editorTitle, editorStatusPill);

    const editorGrid = document.createElement('div');
    editorGrid.className = 'agent-form-grid';

    const modelInput = document.createElement('input');
    modelInput.type = 'text';
    modelInput.className = 'model-custom-input';
    modelInput.placeholder = '输入或选择模型 ID';
    modelInput.value = selectedModel;
    modelInput.required = true;

    const modelPickList = document.createElement('select');
    modelPickList.className = 'agent-select';

    const ctxInput = document.createElement('input');
    ctxInput.type = 'number';
    ctxInput.min = '1024';
    ctxInput.max = '10000000';
    ctxInput.step = '1';
    ctxInput.className = 'model-custom-input';
    ctxInput.placeholder = '如 128000 / 200000 / 1048576';

    const inPriceInput = document.createElement('input');
    inPriceInput.type = 'number';
    inPriceInput.min = '0';
    inPriceInput.step = 'any';
    inPriceInput.className = 'model-custom-input';
    inPriceInput.placeholder = '留空清除，如 2.50';

    const outPriceInput = document.createElement('input');
    outPriceInput.type = 'number';
    outPriceInput.min = '0';
    outPriceInput.step = 'any';
    outPriceInput.className = 'model-custom-input';
    outPriceInput.placeholder = '留空清除，如 10.00';

    const cachedPriceInput = document.createElement('input');
    cachedPriceInput.type = 'number';
    cachedPriceInput.min = '0';
    cachedPriceInput.step = 'any';
    cachedPriceInput.className = 'model-custom-input';
    cachedPriceInput.placeholder = '留空按输入价，如 1.25';

    const cacheCreationPriceInput = document.createElement('input');
    cacheCreationPriceInput.type = 'number';
    cacheCreationPriceInput.min = '0';
    cacheCreationPriceInput.step = 'any';
    cacheCreationPriceInput.className = 'model-custom-input';
    cacheCreationPriceInput.placeholder = '留空按输入价，如 3.75';

    const checksRow = document.createElement('div');
    checksRow.className = 'agent-checks-row';
    const visionLabel = document.createElement('label');
    visionLabel.className = 'agent-inline-check';
    const visionCheck = document.createElement('input');
    visionCheck.type = 'checkbox';
    const visionText = document.createElement('span');
    visionText.textContent = '支持视觉 (Vision)';
    visionLabel.append(visionCheck, visionText);

    const thinkLabel = document.createElement('label');
    thinkLabel.className = 'agent-inline-check';
    const thinkCheck = document.createElement('input');
    thinkCheck.type = 'checkbox';
    const thinkText = document.createElement('span');
    thinkText.textContent = '支持思考 (Thinking)';
    thinkLabel.append(thinkCheck, thinkText);
    checksRow.append(visionLabel, thinkLabel);

    editorGrid.append(
      makeModalField('选择已知模型', modelPickList),
      makeModalField('模型 ID *', modelInput),
      makeModalField('上下文窗口 (Tokens)', ctxInput),
      makeModalField('输入单价 ($/1M)', inPriceInput),
      makeModalField('输出单价 ($/1M)', outPriceInput),
      makeModalField('缓存单价 ($/1M)', cachedPriceInput),
      makeModalField('缓存写入 ($/1M)', cacheCreationPriceInput, true)
    );

    const editorActions = document.createElement('div');
    editorActions.className = 'model-conn-actions';
    const saveMetaBtn = document.createElement('button');
    saveMetaBtn.type = 'submit';
    saveMetaBtn.className = 'inline-card-btn is-primary';
    saveMetaBtn.textContent = '保存';
    editorActions.appendChild(saveMetaBtn);

    editorForm.append(editorHead, editorGrid, checksRow, editorActions);
    modal.body.append(toolbar, summaryGrid, bySourceSection, byModelSection, byDaySection, editorForm);

    const findMetaForModel = (name) => {
      const target = String(name || '').trim().toLowerCase();
      if (!target) return null;
      const models = Array.isArray(metaData?.models) ? metaData.models : [];
      const exact = models.find((m) => String(m?.model || '').trim().toLowerCase() === target);
      if (exact) return exact;
      const overrides = metaData?.overrides && typeof metaData.overrides === 'object' ? metaData.overrides : {};
      const presets = metaData?.presets && typeof metaData.presets === 'object' ? metaData.presets : {};
      if (overrides[target]) {
        return { model: name, ...overrides[target], hasOverride: true };
      }
      const slashIdx = target.lastIndexOf('/');
      const base = slashIdx >= 0 ? target.slice(slashIdx + 1) : target;
      const presetKeys = Object.keys(presets).sort((a, b) => b.length - a.length);
      const presetKey =
        presetKeys.find((k) => {
          const lk = k.toLowerCase();
          return base === lk || target === lk;
        }) ||
        presetKeys.find((k) => {
          const lk = k.toLowerCase();
          return base.startsWith(lk) || target.startsWith(lk);
        }) ||
        presetKeys.find((k) => {
          const lk = k.toLowerCase();
          if (k.length <= 3) {
            const escaped = lk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`).test(target);
          }
          return target.includes(lk);
        });
      if (presetKey) {
        return { model: name, ...presets[presetKey], presetMatch: presetKey, hasOverride: false };
      }
      return {
        model: name,
        contextWindowTokens: Number(metaData?.defaultContextWindow) || 128000,
        supportsVision: false,
        supportsThinking: false,
        inputPricePer1M: null,
        outputPricePer1M: null,
        cachedPricePer1M: null,
        cacheCreationPricePer1M: null,
        presetMatch: null,
        hasOverride: false,
      };
    };

    const hydrateEditorFields = (modelName) => {
      const info = findMetaForModel(modelName);
      if (!info) return;
      ctxInput.value = info.contextWindowTokens != null ? String(info.contextWindowTokens) : '';
      visionCheck.checked = Boolean(info.supportsVision);
      thinkCheck.checked = Boolean(info.supportsThinking);
      inPriceInput.value = info.inputPricePer1M != null ? String(info.inputPricePer1M) : '';
      outPriceInput.value = info.outputPricePer1M != null ? String(info.outputPricePer1M) : '';
      cachedPriceInput.value = info.cachedPricePer1M != null ? String(info.cachedPricePer1M) : '';
      cacheCreationPriceInput.value = info.cacheCreationPricePer1M != null ? String(info.cacheCreationPricePer1M) : '';
      if (info.hasOverride) {
        editorStatusPill.className = 'agent-status-pill is-ok';
        editorStatusPill.textContent = info.presetMatch ? `已覆盖 · 预设 ${info.presetMatch}` : '已自定义覆盖';
      } else if (info.presetMatch) {
        editorStatusPill.className = 'agent-status-pill';
        editorStatusPill.textContent = `预设：${info.presetMatch}`;
      } else {
        editorStatusPill.className = 'agent-status-pill';
        editorStatusPill.textContent = '默认配置';
      }
    };

    const populateModelSelect = () => {
      const curHealthModel = getState('health')?.model || '';
      const known = new Set();
      if (curHealthModel) known.add(curHealthModel);
      if (selectedModel) known.add(selectedModel);
      const list = Array.isArray(metaData?.models) ? metaData.models : [];
      for (const m of list) {
        if (m?.model) known.add(String(m.model));
      }
      modelPickList.textContent = '';
      for (const m of known) {
        const opt = document.createElement('option');
        opt.value = m;
        opt.textContent = m === curHealthModel ? `${m} (当前)` : m;
        if (m === selectedModel) opt.selected = true;
        modelPickList.appendChild(opt);
      }
    };

    const renderUsage = () => {
      if (!modal.isOpen()) return;
      const totals = usageData?.totals || {
        calls: 0,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: null,
        unpricedCalls: 0,
        hasPartialPricing: false,
      };
      metaEl.textContent = `${currentSessionOnly ? '当前会话' : '全部会话'} · 最近 ${days} 天 · 共 ${totals.calls || 0} 次调用`;

      const partialPricingNote = totals.hasPartialPricing === true
        ? `部分估算 · ${Number(totals.unpricedCalls || 0)} 次调用未配置单价`
        : '';

      summaryGrid.textContent = '';
      const cards = [
        { label: '总调用', value: String(totals.calls || 0) },
        { label: '输入 Tokens', value: formatCompactInt(totals.promptTokens), title: `${Number(totals.promptTokens || 0).toLocaleString('en-US')} tokens` },
        { label: '输出 Tokens', value: formatCompactInt(totals.completionTokens), title: `${Number(totals.completionTokens || 0).toLocaleString('en-US')} tokens` },
        { label: '缓存命中', value: formatCompactInt(totals.cachedTokens), title: `${Number(totals.cachedTokens || 0).toLocaleString('en-US')} tokens` },
        { label: '估算费用 (USD)', value: formatUsd(totals.estimatedCostUsd), note: partialPricingNote },
      ];
      for (const c of cards) {
        const card = document.createElement('div');
        card.className = 'usage-stat-card';
        const lbl = document.createElement('span');
        lbl.className = 'usage-stat-label';
        lbl.textContent = c.label;
        const val = document.createElement('span');
        val.className = 'usage-stat-value tabular-nums';
        val.textContent = c.value;
        if (c.title) val.title = c.title;
        card.append(lbl, val);
        if (c.note) {
          const noteEl = document.createElement('span');
          noteEl.className = 'usage-partial-note';
          noteEl.textContent = c.note;
          noteEl.title = c.note;
          card.appendChild(noteEl);
        }
        summaryGrid.appendChild(card);
      }

      // By Source Breakdown
      bySourceContainer.textContent = '';
      const bySource = Array.isArray(usageData?.bySource) ? usageData.bySource : [];
      if (!bySource.length) {
        bySourceSection.hidden = true;
      } else {
        bySourceSection.hidden = false;
        const wrap = document.createElement('div');
        wrap.className = 'usage-table-wrap';
        const table = document.createElement('table');
        table.className = 'usage-table';
        const thead = document.createElement('thead');
        const hr = document.createElement('tr');
        for (const [text, isNum] of [
          ['来源', false],
          ['调用', true],
          ['Tokens', true],
          ['估算费用', true],
        ]) {
          const th = document.createElement('th');
          th.textContent = text;
          if (isNum) th.className = 'is-num';
          hr.appendChild(th);
        }
        thead.appendChild(hr);
        const tbody = document.createElement('tbody');
        for (const row of bySource) {
          if (!row) continue;
          const tr = document.createElement('tr');
          const tdSource = document.createElement('td');
          const sourceKey = String(row.source || 'chat');
          tdSource.textContent = USAGE_SOURCE_LABELS[sourceKey] || sourceKey;
          tdSource.title = sourceKey;
          const tdCalls = document.createElement('td');
          tdCalls.className = 'is-num';
          tdCalls.textContent = String(row.calls || 0);
          const tdTokens = document.createElement('td');
          tdTokens.className = 'is-num';
          tdTokens.textContent = formatCompactInt(row.totalTokens);
          tdTokens.title = `${Number(row.totalTokens || 0).toLocaleString('en-US')} tokens`;
          const tdCost = document.createElement('td');
          tdCost.className = 'is-num';
          tdCost.textContent = formatUsd(row.estimatedCostUsd);
          tr.append(tdSource, tdCalls, tdTokens, tdCost);
          tbody.appendChild(tr);
        }
        table.append(thead, tbody);
        wrap.appendChild(table);
        bySourceContainer.appendChild(wrap);
      }

      // By Model Table
      byModelContainer.textContent = '';
      const byModel = Array.isArray(usageData?.byModel) ? usageData.byModel : [];
      if (!byModel.length) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = '暂无模型调用记录';
        byModelContainer.appendChild(empty);
      } else {
        const wrap = document.createElement('div');
        wrap.className = 'usage-table-wrap';
        const table = document.createElement('table');
        table.className = 'usage-table';
        const thead = document.createElement('thead');
        const hr = document.createElement('tr');
        for (const [text, isNum] of [
          ['模型', false],
          ['调用', true],
          ['输入', true],
          ['输出', true],
          ['缓存', true],
          ['估算费用', true],
        ]) {
          const th = document.createElement('th');
          th.textContent = text;
          if (isNum) th.className = 'is-num';
          hr.appendChild(th);
        }
        thead.appendChild(hr);
        const tbody = document.createElement('tbody');
        for (const row of byModel) {
          const tr = document.createElement('tr');
          const tdModel = document.createElement('td');
          tdModel.className = 'is-model';
          tdModel.textContent = row.model || 'unknown';
          tdModel.title = row.model || 'unknown';
          const tdCalls = document.createElement('td');
          tdCalls.className = 'is-num';
          tdCalls.textContent = String(row.calls || 0);
          const tdIn = document.createElement('td');
          tdIn.className = 'is-num';
          tdIn.textContent = Number(row.promptTokens || 0).toLocaleString('en-US');
          const tdOut = document.createElement('td');
          tdOut.className = 'is-num';
          tdOut.textContent = Number(row.completionTokens || 0).toLocaleString('en-US');
          const tdCache = document.createElement('td');
          tdCache.className = 'is-num';
          tdCache.textContent = Number(row.cachedTokens || 0).toLocaleString('en-US');
          const tdCost = document.createElement('td');
          tdCost.className = 'is-num';
          tdCost.textContent = formatUsd(row.estimatedCostUsd);
          tr.append(tdModel, tdCalls, tdIn, tdOut, tdCache, tdCost);
          tbody.appendChild(tr);
        }
        table.append(thead, tbody);
        wrap.appendChild(table);
        byModelContainer.appendChild(wrap);
      }

      // By Day Mini Bars
      byDayContainer.textContent = '';
      const byDay = Array.isArray(usageData?.byDay) ? usageData.byDay : [];
      if (!byDay.length) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = '暂无按日用量记录';
        byDayContainer.appendChild(empty);
      } else {
        const maxTok = Math.max(1, ...byDay.map((d) => Number(d?.totalTokens) || 0));
        const bars = document.createElement('div');
        bars.className = 'usage-bars';
        for (const d of [...byDay].reverse()) {
          const row = document.createElement('div');
          row.className = 'usage-bar-row';
          const dateEl = document.createElement('span');
          dateEl.className = 'usage-bar-date';
          dateEl.textContent = String(d.day || '');
          const track = document.createElement('div');
          track.className = 'usage-bar-track';
          const fill = document.createElement('div');
          fill.className = 'usage-bar-fill';
          const pct = clamp(((Number(d.totalTokens) || 0) / maxTok) * 100, 1, 100);
          fill.style.width = `${pct.toFixed(1)}%`;
          track.appendChild(fill);
          const valEl = document.createElement('span');
          valEl.className = 'usage-bar-val';
          const costPart = d.estimatedCostUsd != null ? ` · ${formatUsd(d.estimatedCostUsd)}` : '';
          valEl.textContent = `${formatCompactInt(d.totalTokens)} tok · ${d.calls || 0}次${costPart}`;
          row.append(dateEl, track, valEl);
          bars.appendChild(row);
        }
        byDayContainer.appendChild(bars);
      }
    };

    const loadAll = async () => {
      if (!modal.isOpen()) return;
      const reqId = ++requestSeq;
      refreshBtn.disabled = true;
      try {
        const sessionId = currentSessionOnly ? getState('sessionId') : undefined;
        const [uRes, mRes] = await Promise.allSettled([
          api.getUsage({ days, sessionId }),
          api.getModelsMeta(),
        ]);
        if (reqId !== requestSeq || !modal.isOpen()) return;
        if (uRes.status === 'fulfilled' && uRes.value) {
          usageData = uRes.value;
        } else if (uRes.status === 'rejected') {
          metaEl.textContent = `加载用量失败：${uRes.reason?.message || '未知错误'}`;
        }
        if (mRes.status === 'fulfilled' && mRes.value) {
          metaData = mRes.value;
          if (!selectedModel) selectedModel = getState('health')?.model || '';
          populateModelSelect();
          hydrateEditorFields(modelInput.value || selectedModel);
        }
        renderUsage();
      } finally {
        if (reqId === requestSeq) {
          refreshBtn.disabled = false;
        }
      }
    };

    modelPickList.addEventListener('change', () => {
      selectedModel = modelPickList.value;
      modelInput.value = selectedModel;
      hydrateEditorFields(selectedModel);
    });

    modelInput.addEventListener('change', () => {
      selectedModel = modelInput.value.trim();
      if (selectedModel) hydrateEditorFields(selectedModel);
    });

    daysSelect.addEventListener('change', () => {
      days = Number(daysSelect.value) || 30;
      void loadAll();
    });

    scopeCheck.addEventListener('change', () => {
      currentSessionOnly = scopeCheck.checked;
      void loadAll();
    });

    refreshBtn.addEventListener('click', () => void loadAll());

    const parseNullablePrice = (raw, label) => {
      const text = String(raw || '').trim();
      if (text === '') return null;
      const num = Number(text);
      if (!Number.isFinite(num) || num < 0) {
        throw new Error(`${label} 必须为非负数字`);
      }
      return num;
    };

    editorForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const model = modelInput.value.trim();
      if (!model) {
        showToast('请输入模型 ID', 'warning');
        return;
      }
      const payload = {
        model,
        supportsVision: visionCheck.checked,
        supportsThinking: thinkCheck.checked,
      };
      const ctxRaw = ctxInput.value.trim();
      if (ctxRaw !== '') {
        const ctxVal = Number(ctxRaw);
        if (!Number.isInteger(ctxVal) || ctxVal < 1024 || ctxVal > 10_000_000) {
          showToast('上下文窗口须为 1024 ~ 10,000,000 之间的整数', 'warning');
          return;
        }
        payload.contextWindowTokens = ctxVal;
      }
      try {
        payload.inputPricePer1M = parseNullablePrice(inPriceInput.value, '输入单价');
        payload.outputPricePer1M = parseNullablePrice(outPriceInput.value, '输出单价');
        payload.cachedPricePer1M = parseNullablePrice(cachedPriceInput.value, '缓存单价');
        payload.cacheCreationPricePer1M = parseNullablePrice(cacheCreationPriceInput.value, '缓存写入单价');
      } catch (err) {
        showToast(err.message, 'warning');
        return;
      }

      saveMetaBtn.disabled = true;
      try {
        const saved = await api.saveModelMeta(payload);
        selectedModel = model;
        const curHealth = getState('health') || {};
        if (String(curHealth.model || '').trim().toLowerCase() === model.toLowerCase()) {
          const nextMeta = saved?.modelMeta || saved || payload;
          const nextCtx = Number(nextMeta?.contextWindowTokens || payload.contextWindowTokens || curHealth.contextWindowTokens);
          setState({
            health: {
              ...curHealth,
              ...(Number.isFinite(nextCtx) && nextCtx >= 1024 ? { contextWindowTokens: nextCtx } : {}),
              modelMeta: { ...(curHealth.modelMeta || {}), ...nextMeta },
            },
          });
        }
        showToast(`已保存模型配置：${model}`, 'success', 2200);
        await loadAll();
        api.getHealth().then((h) => {
          if (h) setState({ health: h });
        }).catch(() => {});
      } catch (err) {
        showToast(`保存失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        saveMetaBtn.disabled = false;
      }
    });

    populateModelSelect();
    void loadAll();
  }

  function openSearchConfigModal() {
    let config = null;
    let configLoaded = false;
    const clearFlags = {
      tavily: false,
      brave: false,
      serper: false,
    };

    const modal = openAgentModal({
      id: 'search-config-modal-overlay',
      title: '联网搜索配置',
      type: 'search-config',
    });

    const toolbar = document.createElement('div');
    toolbar.className = 'agent-modal-toolbar';
    const metaEl = document.createElement('span');
    metaEl.className = 'agent-modal-meta';
    metaEl.textContent = '正在读取搜索配置…';
    const resolvedPill = document.createElement('span');
    resolvedPill.className = 'agent-status-pill';
    resolvedPill.textContent = '生效：—';
    toolbar.append(metaEl, resolvedPill);

    const form = document.createElement('form');
    form.className = 'agent-form-card';

    const providerSelect = document.createElement('select');
    providerSelect.className = 'agent-select';
    const PROVIDER_LABELS = {
      auto: 'auto（自动优先已配置 Key）',
      tavily: 'tavily',
      brave: 'brave',
      serper: 'serper',
      searxng: 'searxng（自建实例）',
      duckduckgo: 'duckduckgo（免 Key 默认）',
    };
    const renderProviderOptions = (providersList) => {
      const defaults = ['auto', 'tavily', 'brave', 'serper', 'searxng', 'duckduckgo'];
      const list = Array.isArray(providersList) && providersList.length > 0
        ? [...new Set([...defaults, ...providersList.map(String)])]
        : defaults;
      const prev = providerSelect.value || config?.provider || 'auto';
      providerSelect.textContent = '';
      for (const p of list) {
        const opt = document.createElement('option');
        opt.value = p;
        opt.textContent = PROVIDER_LABELS[p] || p;
        if (p === prev) opt.selected = true;
        providerSelect.appendChild(opt);
      }
    };
    renderProviderOptions();

    const makeKeyRow = (keyId, label, hasKeyGetter) => {
      const row = document.createElement('div');
      row.className = 'search-key-row';

      const head = document.createElement('div');
      head.className = 'search-key-head';
      const lbl = document.createElement('span');
      lbl.className = 'agent-form-label';
      lbl.textContent = label;
      const pill = document.createElement('span');
      pill.className = 'agent-status-pill';
      pill.textContent = '未配置';
      head.append(lbl, pill);

      const controls = document.createElement('div');
      controls.className = 'search-key-controls';
      const input = document.createElement('input');
      input.type = 'password';
      input.autocomplete = 'off';
      input.className = 'model-custom-input';
      input.placeholder = '输入 API Key（不会回显已保存密钥）';

      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'inline-card-btn is-danger';
      clearBtn.textContent = '清除';

      const sync = () => {
        const hasSaved = Boolean(hasKeyGetter());
        const markedClear = Boolean(clearFlags[keyId]);
        if (markedClear) {
          pill.className = 'agent-status-pill is-warn';
          pill.textContent = '待清除（保存生效）';
          input.value = '';
          input.disabled = true;
          input.placeholder = '保存后将清除已保存 Key';
          clearBtn.textContent = '取消';
        } else {
          input.disabled = false;
          pill.className = hasSaved ? 'agent-status-pill is-ok' : 'agent-status-pill';
          pill.textContent = hasSaved ? '已配置' : '未配置';
          input.placeholder = hasSaved ? '留空保持已保存密钥不变' : '输入 API Key（不回显）';
          clearBtn.textContent = '清除';
        }
        clearBtn.hidden = !hasSaved && !markedClear;
      };

      clearBtn.addEventListener('click', () => {
        clearFlags[keyId] = !clearFlags[keyId];
        sync();
      });

      controls.append(input, clearBtn);
      row.append(head, controls);
      return { row, input, sync };
    };

    const tavilyRow = makeKeyRow('tavily', 'Tavily API Key', () => config?.hasTavilyApiKey);
    const braveRow = makeKeyRow('brave', 'Brave Search API Key', () => config?.hasBraveApiKey);
    const serperRow = makeKeyRow('serper', 'Serper API Key', () => config?.hasSerperApiKey);

    const searxInput = document.createElement('input');
    searxInput.type = 'text';
    searxInput.className = 'model-custom-input';
    searxInput.placeholder = '例如 https://searxng.example.com';

    const actions = document.createElement('div');
    actions.className = 'model-conn-actions';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'inline-card-btn is-primary';
    saveBtn.textContent = '保存';
    saveBtn.disabled = true;
    actions.appendChild(saveBtn);

    form.append(
      makeModalField('搜索提供方 (Provider)', providerSelect, true),
      tavilyRow.row,
      braveRow.row,
      serperRow.row,
      makeModalField('SearXNG Base URL', searxInput, true),
      actions
    );
    modal.body.append(toolbar, form);

    const applyConfig = (data) => {
      config = data || {};
      configLoaded = true;
      saveBtn.disabled = false;
      clearFlags.tavily = false;
      clearFlags.brave = false;
      clearFlags.serper = false;
      renderProviderOptions(config.providers);
      if (config.provider) providerSelect.value = config.provider;
      searxInput.value = config.searxngUrl || '';
      tavilyRow.input.value = '';
      braveRow.input.value = '';
      serperRow.input.value = '';
      tavilyRow.sync();
      braveRow.sync();
      serperRow.sync();
      const resolved = config.resolvedProvider || config.provider || 'duckduckgo';
      resolvedPill.className = 'agent-status-pill is-ok';
      resolvedPill.textContent = `当前生效：${resolved}`;
      metaEl.textContent = '密钥仅写入服务端存储，前端永不回显明文 Key。';
    };

    const loadConfig = async () => {
      saveBtn.disabled = true;
      try {
        const res = await api.getSearchConfig();
        if (!modal.isOpen()) return;
        applyConfig(res);
      } catch (err) {
        if (!modal.isOpen()) return;
        metaEl.textContent = `加载失败：${err?.message || '未知错误'}`;
        saveBtn.disabled = true;
      }
    };

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!configLoaded) return;
      const payload = {
        provider: providerSelect.value || 'auto',
        searxngUrl: searxInput.value.trim(),
      };
      if (clearFlags.tavily) payload.clearTavilyApiKey = true;
      else if (tavilyRow.input.value.trim()) payload.tavilyApiKey = tavilyRow.input.value.trim();

      if (clearFlags.brave) payload.clearBraveApiKey = true;
      else if (braveRow.input.value.trim()) payload.braveApiKey = braveRow.input.value.trim();

      if (clearFlags.serper) payload.clearSerperApiKey = true;
      else if (serperRow.input.value.trim()) payload.serperApiKey = serperRow.input.value.trim();

      saveBtn.disabled = true;
      try {
        const updated = await api.saveSearchConfig(payload);
        if (updated) {
          applyConfig(updated);
          const curHealth = getState('health') || {};
          setState({
            health: {
              ...curHealth,
              searchProvider: updated.resolvedProvider || updated.provider || payload.provider,
            },
          });
        } else {
          await loadConfig();
        }
        showToast('已保存联网搜索配置', 'success', 2000);
      } catch (err) {
        showToast(`保存失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        saveBtn.disabled = !configLoaded;
      }
    });

    void loadConfig();
  }

  function openAutomationModal() {
    let hooks = [];
    let tasks = [];
    let fallbackChain = [];
    let chainDirty = false;
    let profiles = [];
    let lspStatus = { available: {}, running: {} };
    let lspLoaded = false;
    let loadSeq = 0;
    let optionalCaps = {};
    const confirmHookDel = new Set();
    const confirmTaskDel = new Set();

    const modal = openAgentModal({
      id: 'automation-modal-overlay',
      title: '自动化与故障转移',
      type: 'automation',
    });

    const toolbar = document.createElement('div');
    toolbar.className = 'agent-modal-toolbar';
    const metaEl = document.createElement('span');
    metaEl.className = 'agent-modal-meta';
    metaEl.textContent = '正在加载自动化配置…';
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'ghost-button small-button';
    refreshBtn.textContent = '刷新';
    toolbar.append(metaEl, refreshBtn);

    // Section 1: Post-Edit Hooks
    const hooksSection = document.createElement('div');
    hooksSection.className = 'agent-section-box';
    const hooksHead = document.createElement('div');
    hooksHead.className = 'agent-section-head';
    const hooksTitle = document.createElement('div');
    hooksTitle.className = 'settings-section-title';
    hooksTitle.textContent = '改后 Hooks（编辑文件后顺序执行）';
    hooksHead.appendChild(hooksTitle);
    const hooksListEl = document.createElement('div');
    hooksListEl.className = 'agent-modal-list';

    const hookForm = document.createElement('form');
    hookForm.className = 'agent-form-card';
    const hookGrid = document.createElement('div');
    hookGrid.className = 'agent-form-grid';
    const hookNameInput = document.createElement('input');
    hookNameInput.type = 'text';
    hookNameInput.className = 'model-custom-input';
    hookNameInput.placeholder = '如 ESLint 检查';
    const hookTimeoutInput = document.createElement('input');
    hookTimeoutInput.type = 'number';
    hookTimeoutInput.min = '100';
    hookTimeoutInput.max = '30000';
    hookTimeoutInput.value = '10000';
    hookTimeoutInput.className = 'model-custom-input';
    const hookCmdInput = document.createElement('input');
    hookCmdInput.type = 'text';
    hookCmdInput.className = 'model-custom-input';
    hookCmdInput.placeholder = '例如 npm run lint';
    hookCmdInput.required = true;
    hookGrid.append(
      makeModalField('Hook 名称', hookNameInput),
      makeModalField('超时 (ms)', hookTimeoutInput),
      makeModalField('命令 *', hookCmdInput, true)
    );
    const hookActions = document.createElement('div');
    hookActions.className = 'agent-section-head';
    const hookEnableLabel = document.createElement('label');
    hookEnableLabel.className = 'agent-inline-check';
    const hookEnableCheck = document.createElement('input');
    hookEnableCheck.type = 'checkbox';
    hookEnableCheck.checked = false;
    const hookEnableText = document.createElement('span');
    hookEnableText.textContent = '保存后启用';
    hookEnableLabel.append(hookEnableCheck, hookEnableText);
    const addHookBtn = document.createElement('button');
    addHookBtn.type = 'submit';
    addHookBtn.className = 'inline-card-btn is-primary';
    addHookBtn.textContent = '添加 Hook';
    hookActions.append(hookEnableLabel, addHookBtn);
    hookForm.append(hookGrid, hookActions);
    hooksSection.append(hooksHead, hooksListEl, hookForm);

    // Section 2: Scheduled Tasks
    const tasksSection = document.createElement('div');
    tasksSection.className = 'agent-section-box';
    const tasksHead = document.createElement('div');
    tasksHead.className = 'agent-section-head';
    const tasksTitle = document.createElement('div');
    tasksTitle.className = 'settings-section-title';
    tasksTitle.textContent = '定时任务';
    tasksHead.appendChild(tasksTitle);
    const tasksListEl = document.createElement('div');
    tasksListEl.className = 'agent-modal-list';

    const taskForm = document.createElement('form');
    taskForm.className = 'agent-form-card';
    const taskGrid = document.createElement('div');
    taskGrid.className = 'agent-form-grid';
    const taskNameInput = document.createElement('input');
    taskNameInput.type = 'text';
    taskNameInput.className = 'model-custom-input';
    taskNameInput.placeholder = '如 每日代码巡检';
    const taskIntervalInput = document.createElement('input');
    taskIntervalInput.type = 'number';
    taskIntervalInput.min = '1';
    taskIntervalInput.max = '10080';
    taskIntervalInput.value = '60';
    taskIntervalInput.className = 'model-custom-input';
    const taskModeSelect = document.createElement('select');
    taskModeSelect.className = 'agent-select';
    for (const [v, t] of [['chat', 'chat（独立聊天）'], ['project', 'project（当前项目）']]) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = t;
      taskModeSelect.appendChild(o);
    }
    const taskPromptInput = document.createElement('textarea');
    taskPromptInput.className = 'agent-textarea';
    taskPromptInput.placeholder = '定时触发时发送给 Agent 的提示词…';
    taskPromptInput.required = true;
    taskGrid.append(
      makeModalField('任务名称', taskNameInput),
      makeModalField('间隔 (分钟)', taskIntervalInput),
      makeModalField('会话模式', taskModeSelect, true),
      makeModalField('提示词 *', taskPromptInput, true)
    );
    const taskActions = document.createElement('div');
    taskActions.className = 'agent-section-head';
    const taskEnableLabel = document.createElement('label');
    taskEnableLabel.className = 'agent-inline-check';
    const taskEnableCheck = document.createElement('input');
    taskEnableCheck.type = 'checkbox';
    const taskEnableText = document.createElement('span');
    taskEnableText.textContent = '创建后启用定时触发';
    taskEnableLabel.append(taskEnableCheck, taskEnableText);
    const addTaskBtn = document.createElement('button');
    addTaskBtn.type = 'submit';
    addTaskBtn.className = 'inline-card-btn is-primary';
    addTaskBtn.textContent = '添加任务';
    taskActions.append(taskEnableLabel, addTaskBtn);
    taskForm.append(taskGrid, taskActions);
    tasksSection.append(tasksHead, tasksListEl, taskForm);

    // Section 3: Model Fallback Chain
    const chainSection = document.createElement('div');
    chainSection.className = 'agent-section-box';
    const chainCard = document.createElement('div');
    chainCard.className = 'agent-form-card';
    const chainHead = document.createElement('div');
    chainHead.className = 'agent-section-head';
    const chainTitle = document.createElement('div');
    chainTitle.className = 'settings-section-title';
    chainTitle.textContent = '模型故障转移链（按顺序重试，最多 5 个）';
    const saveChainBtn = document.createElement('button');
    saveChainBtn.type = 'button';
    saveChainBtn.className = 'inline-card-btn is-primary';
    saveChainBtn.textContent = '保存转移链';
    chainHead.append(chainTitle, saveChainBtn);

    const chainListEl = document.createElement('div');
    chainListEl.className = 'automation-chain-list';
    const chainAddRow = document.createElement('div');
    chainAddRow.className = 'automation-chain-add';
    const chainSelect = document.createElement('select');
    chainSelect.className = 'agent-select';
    const chainAddBtn = document.createElement('button');
    chainAddBtn.type = 'button';
    chainAddBtn.className = 'inline-card-btn';
    chainAddBtn.textContent = '添加';
    chainAddRow.append(chainSelect, chainAddBtn);
    chainCard.append(chainHead, chainListEl, chainAddRow);
    chainSection.appendChild(chainCard);

    // Bottom Capability Chips
    const capsRow = document.createElement('div');
    capsRow.className = 'automation-caps-row';

    modal.body.append(toolbar, hooksSection, tasksSection, chainSection, capsRow);

    const renderHooks = () => {
      hooksListEl.textContent = '';
      if (!hooks.length) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = '暂无改后 Hooks';
        hooksListEl.appendChild(empty);
        return;
      }
      for (const h of hooks) {
        const card = document.createElement('div');
        card.className = 'agent-modal-card';
        const head = document.createElement('div');
        head.className = 'agent-modal-card-head';
        const main = document.createElement('div');
        main.className = 'agent-modal-card-main';
        const titleRow = document.createElement('div');
        titleRow.className = 'agent-modal-card-title-row';
        const nameEl = document.createElement('span');
        nameEl.className = 'agent-modal-card-title';
        nameEl.textContent = h.name || h.id;
        const statusPill = document.createElement('span');
        statusPill.className = `agent-status-pill${h.enabled ? ' is-ok' : ''}`;
        statusPill.textContent = h.enabled ? '已启用' : '已禁用';
        const timeoutPill = document.createElement('span');
        timeoutPill.className = 'agent-status-pill';
        timeoutPill.textContent = `${Math.round((Number(h.timeoutMs) || 10000) / 1000)}s`;
        titleRow.append(nameEl, statusPill, timeoutPill);
        const sub = document.createElement('div');
        sub.className = 'agent-modal-card-sub';
        sub.textContent = h.command || '';
        main.append(titleRow, sub);

        const actions = document.createElement('div');
        actions.className = 'agent-modal-card-actions';
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'inline-card-btn';
        toggleBtn.textContent = h.enabled ? '禁用' : '启用';
        toggleBtn.addEventListener('click', async () => {
          toggleBtn.disabled = true;
          try {
            await api.saveAutomationHook({ ...h, enabled: !h.enabled });
            await loadAll({ preserveChain: true });
          } catch (err) {
            toggleBtn.disabled = false;
            showToast(`更新 Hook 失败：${err?.message || '未知错误'}`, 'error');
          }
        });
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = `inline-card-btn${confirmHookDel.has(h.id) ? ' is-confirming' : ' is-danger'}`;
        delBtn.textContent = confirmHookDel.has(h.id) ? '确认删除？' : '删除';
        delBtn.addEventListener('click', async () => {
          if (!confirmHookDel.has(h.id)) {
            confirmHookDel.add(h.id);
            renderHooks();
            setTimeout(() => {
              if (confirmHookDel.delete(h.id) && modal.isOpen()) renderHooks();
            }, 4000);
            return;
          }
          confirmHookDel.delete(h.id);
          delBtn.disabled = true;
          try {
            await api.deleteAutomationHook(h.id);
            showToast('已删除 Hook', 'info', 1600);
            await loadAll({ preserveChain: true });
          } catch (err) {
            delBtn.disabled = false;
            showToast(`删除 Hook 失败：${err?.message || '未知错误'}`, 'error');
          }
        });
        actions.append(toggleBtn, delBtn);
        head.append(main, actions);
        card.appendChild(head);
        hooksListEl.appendChild(card);
      }
    };

    const renderTasks = () => {
      tasksListEl.textContent = '';
      if (!tasks.length) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = '暂无定时任务';
        tasksListEl.appendChild(empty);
        return;
      }
      for (const t of tasks) {
        const card = document.createElement('div');
        card.className = 'agent-modal-card';
        const head = document.createElement('div');
        head.className = 'agent-modal-card-head';
        const main = document.createElement('div');
        main.className = 'agent-modal-card-main';
        const titleRow = document.createElement('div');
        titleRow.className = 'agent-modal-card-title-row';
        const nameEl = document.createElement('span');
        nameEl.className = 'agent-modal-card-title';
        nameEl.textContent = t.name || t.id;
        const enabledPill = document.createElement('span');
        enabledPill.className = `agent-status-pill${t.enabled ? ' is-ok' : ''}`;
        enabledPill.textContent = t.enabled ? '已启用' : '已暂停';
        const intPill = document.createElement('span');
        intPill.className = 'agent-status-pill';
        intPill.textContent = `每 ${t.intervalMinutes || 60}m`;
        const modePill = document.createElement('span');
        modePill.className = 'agent-status-pill';
        modePill.textContent = t.sessionMode === 'project' ? 'project' : 'chat';
        titleRow.append(nameEl, enabledPill, intPill, modePill);

        const promptEl = document.createElement('div');
        promptEl.className = 'agent-modal-card-prompt';
        promptEl.textContent = t.prompt || '';

        const lastParts = [];
        if (t.lastRunAt) lastParts.push(`上次运行：${new Date(t.lastRunAt).toLocaleString('zh-CN', { hour12: false })}`);
        if (t.lastStatus) lastParts.push(`状态：${t.lastStatus}`);
        main.append(titleRow, promptEl);
        if (lastParts.length) {
          const sub = document.createElement('div');
          sub.className = 'agent-modal-card-sub';
          sub.textContent = lastParts.join(' · ');
          main.appendChild(sub);
        }

        const actions = document.createElement('div');
        actions.className = 'agent-modal-card-actions';
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'inline-card-btn';
        toggleBtn.textContent = t.enabled ? '禁用' : '启用';
        toggleBtn.addEventListener('click', async () => {
          toggleBtn.disabled = true;
          try {
            await api.saveAutomationTask({ ...t, enabled: !t.enabled });
            await loadAll({ preserveChain: true });
          } catch (err) {
            toggleBtn.disabled = false;
            showToast(`更新任务失败：${err?.message || '未知错误'}`, 'error');
          }
        });
        const runBtn = document.createElement('button');
        runBtn.type = 'button';
        runBtn.className = 'inline-card-btn is-primary';
        runBtn.textContent = '立即运行';
        runBtn.addEventListener('click', async () => {
          runBtn.disabled = true;
          runBtn.textContent = '运行中…';
          try {
            const res = await api.runAutomationTask(t.id);
            showToast(res?.ok === false ? `任务执行异常：${res.status || '失败'}` : `已触发任务：${t.name || t.id}`, res?.ok === false ? 'warning' : 'success', 2200);
            await loadAll({ preserveChain: true });
          } catch (err) {
            showToast(`运行失败：${err?.message || '未知错误'}`, 'error');
          } finally {
            runBtn.disabled = false;
            runBtn.textContent = '立即运行';
          }
        });
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = `inline-card-btn${confirmTaskDel.has(t.id) ? ' is-confirming' : ' is-danger'}`;
        delBtn.textContent = confirmTaskDel.has(t.id) ? '确认删除？' : '删除';
        delBtn.addEventListener('click', async () => {
          if (!confirmTaskDel.has(t.id)) {
            confirmTaskDel.add(t.id);
            renderTasks();
            setTimeout(() => {
              if (confirmTaskDel.delete(t.id) && modal.isOpen()) renderTasks();
            }, 4000);
            return;
          }
          confirmTaskDel.delete(t.id);
          delBtn.disabled = true;
          try {
            await api.deleteAutomationTask(t.id);
            showToast('已删除定时任务', 'info', 1600);
            await loadAll({ preserveChain: true });
          } catch (err) {
            delBtn.disabled = false;
            showToast(`删除任务失败：${err?.message || '未知错误'}`, 'error');
          }
        });
        actions.append(toggleBtn, runBtn, delBtn);
        head.append(main, actions);
        card.appendChild(head);
        tasksListEl.appendChild(card);
      }
    };

    const renderChain = () => {
      const profileMap = new Map(profiles.filter(Boolean).map((p) => [p.id, p]));
      chainListEl.textContent = '';
      if (!fallbackChain.length) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-meta';
        empty.textContent = profiles.length
          ? '尚未添加备用模型配置，遇到 429/5xx 错误时不会自动切换。'
          : '暂无已保存的模型连接配置（可在底部模型弹窗中保存多个端点配置）。';
        chainListEl.appendChild(empty);
      } else {
        fallbackChain.forEach((pid, idx) => {
          const prof = profileMap.get(pid);
          const row = document.createElement('div');
          row.className = 'automation-chain-row';
          const main = document.createElement('div');
          main.className = 'automation-chain-main';
          const idxEl = document.createElement('span');
          idxEl.className = 'automation-chain-idx';
          idxEl.textContent = `#${idx + 1}`;
          const lbl = document.createElement('span');
          lbl.className = 'automation-chain-label';
          lbl.textContent = prof ? `${prof.name || prof.model} · ${prof.model}` : pid;
          main.append(idxEl, lbl);

          const actions = document.createElement('div');
          actions.className = 'agent-modal-card-actions';
          const upBtn = document.createElement('button');
          upBtn.type = 'button';
          upBtn.className = 'inline-card-btn';
          upBtn.textContent = '↑';
          upBtn.disabled = idx === 0;
          upBtn.addEventListener('click', () => {
            const copy = [...fallbackChain];
            [copy[idx - 1], copy[idx]] = [copy[idx], copy[idx - 1]];
            fallbackChain = copy;
            chainDirty = true;
            renderChain();
          });
          const downBtn = document.createElement('button');
          downBtn.type = 'button';
          downBtn.className = 'inline-card-btn';
          downBtn.textContent = '↓';
          downBtn.disabled = idx === fallbackChain.length - 1;
          downBtn.addEventListener('click', () => {
            const copy = [...fallbackChain];
            [copy[idx], copy[idx + 1]] = [copy[idx + 1], copy[idx]];
            fallbackChain = copy;
            chainDirty = true;
            renderChain();
          });
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'inline-card-btn is-danger';
          rmBtn.textContent = '×';
          rmBtn.addEventListener('click', () => {
            fallbackChain = fallbackChain.filter((id) => id !== pid);
            chainDirty = true;
            renderChain();
          });
          actions.append(upBtn, downBtn, rmBtn);
          row.append(main, actions);
          chainListEl.appendChild(row);
        });
      }

      const remaining = profiles.filter((p) => p && !fallbackChain.includes(p.id));
      chainSelect.textContent = '';
      if (!remaining.length) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = profiles.length ? '所有配置已加入转移链' : '无可选模型配置';
        chainSelect.appendChild(opt);
        chainSelect.disabled = true;
        chainAddBtn.disabled = true;
      } else {
        for (const p of remaining) {
          const opt = document.createElement('option');
          opt.value = p.id;
          opt.textContent = `${p.name || p.model} · ${p.model}`;
          chainSelect.appendChild(opt);
        }
        chainSelect.disabled = fallbackChain.length >= 5;
        chainAddBtn.disabled = fallbackChain.length >= 5;
      }
    };

    const renderCaps = () => {
      capsRow.textContent = '';
      const lbl = document.createElement('span');
      lbl.className = 'automation-caps-label';
      lbl.textContent = '可选能力：';
      capsRow.appendChild(lbl);

      const health = getState('health') || {};
      const lspAvail = lspStatus?.available || health.lspAvailable || {};
      const caps = { ...(health.optionalCapabilities || {}), ...(optionalCaps || {}) };
      const chips = [
        { label: 'LSP TypeScript', ok: Boolean(lspAvail.typescript), pending: !lspLoaded },
        { label: 'LSP Python', ok: Boolean(lspAvail.python), pending: !lspLoaded },
        { label: 'node-pty', ok: Boolean(caps.nodePty), pending: false },
        { label: 'Docker', ok: Boolean(caps.docker), pending: false },
        { label: 'electron-updater', ok: Boolean(caps.electronUpdater), pending: false },
      ];
      for (const c of chips) {
        const pill = document.createElement('span');
        pill.className = `agent-status-pill${!c.pending && c.ok ? ' is-ok' : ''}`;
        pill.textContent = `${c.label}: ${c.pending ? '检测中…' : (c.ok ? '可用' : '未安装')}`;
        capsRow.appendChild(pill);
      }
    };

    const loadAll = async ({ preserveChain = false } = {}) => {
      const seq = ++loadSeq;
      try {
        const [autoRes, lspRes, modelsRes] = await Promise.allSettled([
          api.getAutomation(),
          api.getLspStatus(),
          api.getModels(),
        ]);
        if (seq !== loadSeq || !modal.isOpen()) return;
        if (autoRes.status === 'fulfilled' && autoRes.value) {
          hooks = Array.isArray(autoRes.value.hooks) ? autoRes.value.hooks : [];
          tasks = Array.isArray(autoRes.value.tasks) ? autoRes.value.tasks : [];
          if (!preserveChain && !chainDirty) {
            fallbackChain = Array.isArray(autoRes.value.fallbackChain) ? [...autoRes.value.fallbackChain] : [];
          }
          optionalCaps = autoRes.value.optionalCapabilities || {};
          metaEl.textContent = `${hooks.length} 个 Hook · ${tasks.length} 个定时任务 · ${fallbackChain.length} 个备用配置`;
        } else if (autoRes.status === 'rejected') {
          metaEl.textContent = `加载自动化配置失败：${autoRes.reason?.message || '未知错误'}`;
        }
        if (lspRes.status === 'fulfilled' && lspRes.value) {
          lspStatus = lspRes.value;
        }
        lspLoaded = true;
        if (modelsRes.status === 'fulfilled' && modelsRes.value) {
          profiles = Array.isArray(modelsRes.value.profiles) ? modelsRes.value.profiles : [];
        }
        renderHooks();
        renderTasks();
        renderChain();
        renderCaps();
      } catch (err) {
        if (seq !== loadSeq || !modal.isOpen()) return;
        metaEl.textContent = `加载失败：${err?.message || '未知错误'}`;
      }
    };

    hookForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const command = hookCmdInput.value.trim();
      if (!command) return;
      addHookBtn.disabled = true;
      try {
        await api.saveAutomationHook({
          name: hookNameInput.value.trim() || undefined,
          command,
          timeoutMs: Number(hookTimeoutInput.value) || 10000,
          enabled: hookEnableCheck.checked,
        });
        hookNameInput.value = '';
        hookCmdInput.value = '';
        showToast('已添加改后 Hook', 'success', 1800);
        await loadAll({ preserveChain: true });
      } catch (err) {
        showToast(`添加 Hook 失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        addHookBtn.disabled = false;
      }
    });

    taskForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const prompt = taskPromptInput.value.trim();
      if (!prompt) return;
      addTaskBtn.disabled = true;
      try {
        const sessionMode = taskModeSelect.value === 'project' ? 'project' : 'chat';
        const taskPayload = {
          name: taskNameInput.value.trim() || undefined,
          prompt,
          intervalMinutes: Number(taskIntervalInput.value) || 60,
          sessionMode,
          enabled: taskEnableCheck.checked,
        };
        if (sessionMode === 'project') {
          taskPayload.workspaceId = getState('health')?.activeWorkspaceId || 'app_root';
        }
        await api.saveAutomationTask(taskPayload);
        taskNameInput.value = '';
        taskPromptInput.value = '';
        showToast('已添加定时任务', 'success', 1800);
        await loadAll({ preserveChain: true });
      } catch (err) {
        showToast(`添加任务失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        addTaskBtn.disabled = false;
      }
    });

    chainAddBtn.addEventListener('click', () => {
      const pid = chainSelect.value;
      if (!pid || fallbackChain.includes(pid) || fallbackChain.length >= 5) return;
      fallbackChain = [...fallbackChain, pid];
      chainDirty = true;
      renderChain();
    });

    saveChainBtn.addEventListener('click', async () => {
      saveChainBtn.disabled = true;
      try {
        const res = await api.setModelFallback(fallbackChain);
        if (Array.isArray(res?.fallbackChain)) fallbackChain = [...res.fallbackChain];
        else if (Array.isArray(res?.profileIds)) fallbackChain = [...res.profileIds];
        chainDirty = false;
        renderChain();
        showToast('已保存模型故障转移链', 'success', 1800);
      } catch (err) {
        showToast(`保存转移链失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        saveChainBtn.disabled = false;
      }
    });

    refreshBtn.addEventListener('click', () => void loadAll());
    renderHooks();
    renderTasks();
    renderChain();
    renderCaps();
    void loadAll();
  }

  async function copyPlainText(text) {
    const value = String(text ?? '');
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
    const helper = document.createElement('textarea');
    helper.value = value;
    helper.setAttribute('readonly', 'true');
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    document.body.appendChild(helper);
    try {
      helper.select();
      const ok = document.execCommand('copy');
      if (!ok) throw new Error('复制失败');
      return true;
    } finally {
      helper.remove();
    }
  }

  async function refreshRuntimeAfterCdpChange() {
    const [healthRes, toolsRes] = await Promise.allSettled([
      api.getHealth(),
      api.getTools(),
    ]);
    const patch = {};
    if (healthRes.status === 'fulfilled' && healthRes.value && typeof healthRes.value === 'object') {
      patch.health = healthRes.value;
    }
    if (toolsRes.status === 'fulfilled') {
      const { tools, enabledPacks } = normalizeToolsPayload(toolsRes.value);
      patch.tools = tools;
      patch.enabledPacks = enabledPacks;
    }
    if (Object.keys(patch).length > 0) {
      setState(patch);
    }
  }

  function openCdpModal() {
    const LAUNCH_COMMANDS = [
      {
        browser: 'Chrome',
        cmd: 'chrome.exe --remote-debugging-port=9222 --user-data-dir="$env:TEMP\\chrome-cdp"',
      },
      {
        browser: 'Edge',
        cmd: 'msedge.exe --remote-debugging-port=9222 --user-data-dir="$env:TEMP\\edge-cdp"',
      },
    ];

    let currentStatus = normalizeCdpStatus(getState('cdpStatus'));
    let endpointDirty = false;
    let busy = false;
    let requestSeq = 0;

    const modal = openAgentModal({
      id: 'cdp-modal-overlay',
      title: 'CDP 浏览器',
      type: 'cdp',
    });

    const toolbar = document.createElement('div');
    toolbar.className = 'agent-modal-toolbar';
    const statusBadge = document.createElement('span');
    statusBadge.className = 'agent-status-pill';
    statusBadge.textContent = '正在检测调试端口…';
    const metaEl = document.createElement('span');
    metaEl.className = 'agent-modal-meta';
    metaEl.textContent = '连接本机 Chrome / Edge 远程调试端口';
    toolbar.append(statusBadge, metaEl);

    const errorEl = document.createElement('div');
    errorEl.className = 'agent-error-text cdp-error-text';
    errorEl.hidden = true;

    const form = document.createElement('form');
    form.className = 'agent-form-card';
    const endpointLabel = document.createElement('label');
    endpointLabel.className = 'agent-form-field';
    const endpointLabelText = document.createElement('span');
    endpointLabelText.className = 'agent-form-label';
    endpointLabelText.textContent = '调试端点地址（CDP Endpoint）';

    const endpointRow = document.createElement('div');
    endpointRow.className = 'cdp-endpoint-row';

    const endpointInput = document.createElement('input');
    endpointInput.type = 'text';
    endpointInput.className = 'model-custom-input';
    endpointInput.placeholder = DEFAULT_CDP_ENDPOINT;
    endpointInput.value = currentStatus.endpoint || DEFAULT_CDP_ENDPOINT;
    endpointInput.setAttribute('aria-label', 'CDP 调试端点地址');
    endpointInput.addEventListener('input', () => {
      endpointDirty = true;
    });
    endpointInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && event.isComposing) {
        event.preventDefault();
      }
    });

    const connectBtn = document.createElement('button');
    connectBtn.type = 'submit';
    connectBtn.className = 'ghost-button small-button model-apply-btn is-primary';
    connectBtn.textContent = '连接';

    const disconnectBtn = document.createElement('button');
    disconnectBtn.type = 'button';
    disconnectBtn.className = 'ghost-button small-button danger-hover';
    disconnectBtn.textContent = '断开';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'ghost-button small-button';
    refreshBtn.textContent = '刷新';

    endpointRow.append(endpointInput, connectBtn, disconnectBtn, refreshBtn);
    endpointLabel.append(endpointLabelText, endpointRow);

    const allowCheckLabel = document.createElement('label');
    allowCheckLabel.className = 'agent-inline-check';
    const allowCheck = document.createElement('input');
    allowCheck.type = 'checkbox';
    allowCheck.checked = currentStatus.allowInChat;
    const allowCheckText = document.createElement('span');
    allowCheckText.textContent = '在聊天模式中允许使用 CDP 工具';
    allowCheckLabel.append(allowCheck, allowCheckText);

    form.append(endpointLabel, allowCheckLabel);

    const launchBox = document.createElement('div');
    launchBox.className = 'agent-form-card';
    const launchTitle = document.createElement('div');
    launchTitle.className = 'settings-section-title';
    launchTitle.textContent = '启动浏览器调试端口命令';
    const launchHint = document.createElement('div');
    launchHint.className = 'agent-modal-meta';
    launchHint.textContent = '在 PowerShell 中运行以下命令启动独立调试窗口，再点击「连接」：';
    const cmdList = document.createElement('div');
    cmdList.className = 'cdp-cmd-list';

    for (const item of LAUNCH_COMMANDS) {
      const row = document.createElement('div');
      row.className = 'cdp-cmd-row';

      const browserEl = document.createElement('span');
      browserEl.className = 'cdp-cmd-browser';
      browserEl.textContent = item.browser;

      const codeEl = document.createElement('code');
      codeEl.className = 'cdp-cmd-code';
      codeEl.textContent = item.cmd;
      codeEl.title = item.cmd;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'ghost-button small-button';
      copyBtn.textContent = '复制';
      copyBtn.addEventListener('click', async () => {
        try {
          await copyPlainText(item.cmd);
          copyBtn.textContent = '已复制';
          showToast(`已复制 ${item.browser} 启动命令`, 'success', 1800);
          setTimeout(() => {
            if (copyBtn.isConnected) copyBtn.textContent = '复制';
          }, 1500);
        } catch (err) {
          showToast(`复制失败：${err?.message || '剪贴板不可用'}`, 'error');
        }
      });

      row.append(browserEl, codeEl, copyBtn);
      cmdList.appendChild(row);
    }
    launchBox.append(launchTitle, launchHint, cmdList);

    const tabsSection = document.createElement('div');
    tabsSection.className = 'agent-section-box';
    const tabsHead = document.createElement('div');
    tabsHead.className = 'agent-section-head';
    const tabsTitle = document.createElement('div');
    tabsTitle.className = 'settings-section-title';
    tabsTitle.textContent = '当前标签页';
    const tabsCountPill = document.createElement('span');
    tabsCountPill.className = 'agent-status-pill';
    tabsCountPill.textContent = '0';
    tabsHead.append(tabsTitle, tabsCountPill);

    const tabsContainer = document.createElement('div');
    tabsSection.append(tabsHead, tabsContainer);

    modal.body.append(toolbar, errorEl, form, launchBox, tabsSection);

    const setBusy = (nextBusy) => {
      busy = nextBusy;
      connectBtn.disabled = nextBusy;
      disconnectBtn.disabled = nextBusy || !currentStatus.connected;
      refreshBtn.disabled = nextBusy;
      allowCheck.disabled = nextBusy;
      for (const btn of tabsContainer.querySelectorAll('.cdp-tab-row.is-selectable')) {
        btn.disabled = nextBusy;
      }
    };

    const renderStatus = (nextStatus, { syncInput = false } = {}) => {
      currentStatus = nextStatus;
      setState({ cdpStatus: nextStatus });

      if (nextStatus.connected) {
        const browserPart = nextStatus.browser ? ` · ${nextStatus.browser}` : '';
        statusBadge.className = 'agent-status-pill is-ok';
        statusBadge.textContent = `已连接${browserPart} · ${nextStatus.tabCount} 个标签页`;
      } else if (nextStatus.reachable) {
        statusBadge.className = 'agent-status-pill is-warn';
        statusBadge.textContent = '未连接 · 调试端口可达';
      } else {
        statusBadge.className = 'agent-status-pill';
        statusBadge.textContent = '未检测到调试端口';
      }

      metaEl.textContent = nextStatus.endpoint || DEFAULT_CDP_ENDPOINT;

      if (nextStatus.error) {
        errorEl.hidden = false;
        errorEl.textContent = nextStatus.error;
      } else {
        errorEl.hidden = true;
        errorEl.textContent = '';
      }

      if (syncInput || !endpointDirty) {
        endpointInput.value = nextStatus.endpoint || DEFAULT_CDP_ENDPOINT;
        if (syncInput) endpointDirty = false;
      }

      allowCheck.checked = Boolean(nextStatus.allowInChat);
      disconnectBtn.disabled = busy || !nextStatus.connected;
      tabsCountPill.textContent = String(nextStatus.tabCount || 0);

      tabsContainer.textContent = '';
      if (Array.isArray(nextStatus.tabs) && nextStatus.tabs.length > 0) {
        const listEl = document.createElement('div');
        listEl.className = 'cdp-tabs-list';
        for (let idx = 0; idx < nextStatus.tabs.length; idx += 1) {
          const tab = nextStatus.tabs[idx];
          if (!tab) continue;
          const hasExplicitIndex =
            tab.index !== undefined &&
            tab.index !== null &&
            Number.isInteger(Number(tab.index)) &&
            Number(tab.index) >= 0;
          const tabIndex = hasExplicitIndex ? Number(tab.index) : idx;
          const isActive = Boolean(
            tab.active === true ||
            (tab.active === undefined && nextStatus.activeTabIndex !== null && tabIndex === nextStatus.activeTabIndex)
          );
          const isSelectable = Boolean(nextStatus.connected);

          const row = document.createElement(isSelectable ? 'button' : 'div');
          const rowClasses = ['cdp-tab-row'];
          if (isSelectable) rowClasses.push('is-selectable');
          if (isActive) rowClasses.push('is-active');
          row.className = rowClasses.join(' ');
          if (isSelectable) {
            row.type = 'button';
            row.disabled = busy;
            if (isActive) {
              row.setAttribute('aria-current', 'true');
              row.title = '当前活动标签页';
            } else {
              row.title = '点击切换为当前标签页';
            }
          }

          const headNode = document.createElement('span');
          headNode.className = 'cdp-tab-head';
          const titleNode = document.createElement('span');
          titleNode.className = 'cdp-tab-title';
          titleNode.textContent = tab.title ? String(tab.title) : '（无标题）';
          titleNode.title = tab.title ? String(tab.title) : '';
          headNode.appendChild(titleNode);
          if (isActive) {
            const activeBadge = document.createElement('span');
            activeBadge.className = 'agent-status-pill is-ok cdp-tab-badge';
            activeBadge.textContent = '当前';
            headNode.appendChild(activeBadge);
          }

          const urlNode = document.createElement('span');
          urlNode.className = 'cdp-tab-url';
          urlNode.textContent = tab.url ? String(tab.url) : '';
          urlNode.title = tab.url ? String(tab.url) : '';
          row.append(headNode, urlNode);

          if (isSelectable) {
            row.addEventListener('click', async () => {
              if (busy || !currentStatus.connected || isActive) return;
              setBusy(true);
              const reqId = ++requestSeq;
              try {
                const res = await api.selectCdpTab(tabIndex);
                if (!modal.isOpen() || reqId !== requestSeq) return;
                errorEl.hidden = true;
                errorEl.textContent = '';
                if (res && typeof res === 'object' && (Array.isArray(res.tabs) || (res.status && typeof res.status === 'object'))) {
                  renderStatus(normalizeCdpStatus(res));
                }
                const tabLabel = tab.title ? String(tab.title).trim() : `标签页 ${tabIndex}`;
                showToast(`已切换当前标签页：${tabLabel}`, 'success', 1800);
                await loadStatus();
              } catch (err) {
                if (!modal.isOpen() || reqId !== requestSeq) return;
                errorEl.hidden = false;
                errorEl.textContent = `切换标签页失败：${err?.message || '未知错误'}`;
                showToast(`切换标签页失败：${err?.message || '未知错误'}`, 'error');
              } finally {
                if (modal.isOpen() && reqId === requestSeq) {
                  setBusy(false);
                }
              }
            });
          }

          listEl.appendChild(row);
        }
        tabsContainer.appendChild(listEl);
      } else {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        if (nextStatus.connected) {
          empty.textContent = '已连接，当前没有打开的网页标签页';
        } else if (nextStatus.reachable) {
          empty.textContent = '调试端口可达，暂无可见标签页';
        } else {
          empty.textContent = '启动带远程调试端口的 Chrome 或 Edge 后，点击「刷新」查看标签页';
        }
        tabsContainer.appendChild(empty);
      }
    };

    const loadStatus = async ({ silent = false } = {}) => {
      const reqId = ++requestSeq;
      if (!silent) setBusy(true);
      try {
        const payload = await api.getCdpStatus();
        if (!modal.isOpen() || reqId !== requestSeq) return;
        renderStatus(normalizeCdpStatus(payload));
      } catch (err) {
        if (!modal.isOpen() || reqId !== requestSeq) return;
        errorEl.hidden = false;
        errorEl.textContent = `获取 CDP 状态失败：${err?.message || '未知错误'}`;
      } finally {
        if (modal.isOpen() && reqId === requestSeq) {
          setBusy(false);
        }
      }
    };

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (busy) return;
      const endpoint = endpointInput.value.trim() || DEFAULT_CDP_ENDPOINT;
      setBusy(true);
      const reqId = ++requestSeq;
      try {
        const res = await api.connectCdp(endpoint);
        if (!modal.isOpen() || reqId !== requestSeq) return;
        endpointDirty = false;
        renderStatus(normalizeCdpStatus(res), { syncInput: true });
        await refreshRuntimeAfterCdpChange();
        showToast('已连接 CDP 浏览器', 'success', 2000);
      } catch (err) {
        if (!modal.isOpen() || reqId !== requestSeq) return;
        errorEl.hidden = false;
        errorEl.textContent = `连接失败：${err?.message || '未知错误'}`;
        showToast(`连接 CDP 失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        if (modal.isOpen() && reqId === requestSeq) {
          setBusy(false);
        }
      }
    });

    disconnectBtn.addEventListener('click', async () => {
      if (busy || !currentStatus.connected) return;
      setBusy(true);
      const reqId = ++requestSeq;
      try {
        const res = await api.disconnectCdp();
        if (!modal.isOpen() || reqId !== requestSeq) return;
        renderStatus(normalizeCdpStatus(res));
        await refreshRuntimeAfterCdpChange();
        showToast('已断开 CDP 浏览器', 'info', 1800);
      } catch (err) {
        if (!modal.isOpen() || reqId !== requestSeq) return;
        errorEl.hidden = false;
        errorEl.textContent = `断开失败：${err?.message || '未知错误'}`;
        showToast(`断开 CDP 失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        if (modal.isOpen() && reqId === requestSeq) {
          setBusy(false);
        }
      }
    });

    refreshBtn.addEventListener('click', () => {
      if (!busy) void loadStatus();
    });

    allowCheck.addEventListener('change', async () => {
      const nextVal = allowCheck.checked;
      const prevVal = currentStatus.allowInChat;
      setBusy(true);
      const reqId = ++requestSeq;
      try {
        const res = await api.saveCdpConfig({ allowInChat: nextVal });
        if (!modal.isOpen() || reqId !== requestSeq) return;
        const normalized = normalizeCdpStatus(res);
        if (res && typeof res === 'object' && res.allowInChat === undefined && res.config?.allowInChat === undefined && res.status?.allowInChat === undefined) {
          normalized.allowInChat = nextVal;
        }
        renderStatus(normalized);
        await refreshRuntimeAfterCdpChange();
        showToast(nextVal ? '已允许在聊天模式使用 CDP 工具' : '已在聊天模式禁用 CDP 工具', 'success', 2000);
      } catch (err) {
        if (!modal.isOpen() || reqId !== requestSeq) return;
        allowCheck.checked = prevVal;
        errorEl.hidden = false;
        errorEl.textContent = `保存配置失败：${err?.message || '未知错误'}`;
        showToast(`保存 CDP 配置失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        if (modal.isOpen() && reqId === requestSeq) {
          setBusy(false);
        }
      }
    });

    renderStatus(currentStatus, { syncInput: true });
    void loadStatus();
  }

  permChipBtn?.addEventListener('click', () => openPermissionPopover());
  workModeChipBtn?.addEventListener('click', () => void toggleWorkMode());
  tasksChipBtn?.addEventListener('click', () => openProcessesModal());
  checkpointsChipBtn?.addEventListener('click', () => openCheckpointsModal());
  cdpChipBtn?.addEventListener('click', () => openCdpModal());

  function getContextWindowTokens() {
    const health = getState('health') || {};
    const raw = Number(
      health?.modelMeta?.contextWindowTokens ||
      health?.contextWindowTokens ||
      128000
    );
    return Number.isFinite(raw) && raw >= 1024 ? Math.round(raw) : 128000;
  }

  function formatContextWindowLabel(tokens) {
    const n = Number(tokens) || 128000;
    if (n >= 1_000_000) {
      const m = n / 1_000_000;
      return Math.abs(m - Math.round(m)) < 0.08 ? `${Math.round(m)}M` : `${Number(m.toFixed(1))}M`;
    }
    if (n >= 1024 && n % 1024 === 0 && n !== 128000 && n !== 200000 && n !== 400000) {
      const kBinary = n / 1024;
      if (kBinary >= 1024) return `${Math.round(kBinary / 1024)}M`;
      return `${kBinary}k`;
    }
    return `${Math.round(n / 1000)}k`;
  }

  function updateContextUsageBar() {
    const history = getState('history');
    const stats = getState('stats');
    let usedTokens = 0;
    let isLegacyEstimate = false;

    if (Array.isArray(history)) {
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const item = history[i];
        if (!item || item.role !== 'assistant') continue;
        const m = item.metrics || {};
        const u = item.usage || {};
        const contextTok = Number(m.contextTokens ?? u.contextTokens ?? u.context_tokens);
        const lastPromptTok = Number(m.lastPromptTokens ?? u.lastPromptTokens ?? u.last_prompt_tokens);
        const promptTok = Number(m.promptTokens ?? u.prompt_tokens ?? u.promptTokens ?? 0);
        const completionTok = Number(m.completionTokens ?? u.completion_tokens ?? u.completionTokens ?? 0);
        const totalTok = Number(m.totalTokens ?? u.total_tokens ?? u.totalTokens ?? 0);
        const toolRoundsRaw = Number(m.toolRounds ?? item.toolRounds ?? 0);
        const toolRounds = Number.isFinite(toolRoundsRaw) && toolRoundsRaw > 0 ? toolRoundsRaw : 0;

        if (Number.isFinite(contextTok) && contextTok > 0) {
          usedTokens = Math.round(contextTok);
          break;
        }
        if (Number.isFinite(lastPromptTok) && lastPromptTok > 0) {
          usedTokens = Math.round(lastPromptTok);
          break;
        }
        if (promptTok + completionTok > 0) {
          if (toolRounds > 1) {
            // Legacy persisted sessions only stored cumulative multi-round prompt tokens.
            const baseTok = promptTok > 0 ? promptTok : (promptTok + completionTok);
            usedTokens = Math.round(baseTok / (toolRounds + 1));
            isLegacyEstimate = true;
          } else {
            usedTokens = promptTok + completionTok;
          }
          break;
        }
        if (totalTok > 0) {
          if (toolRounds > 1) {
            usedTokens = Math.round(totalTok / (toolRounds + 1));
            isLegacyEstimate = true;
          } else {
            usedTokens = totalTok;
          }
          break;
        }
      }
    }

    if (!usedTokens && stats) {
      const statContextTok = Number(stats.contextTokens ?? stats.lastPromptTokens);
      if (Number.isFinite(statContextTok) && statContextTok > 0) {
        usedTokens = Math.round(statContextTok);
      } else if (Number.isFinite(Number(stats.totalTokens)) && Number(stats.totalTokens) > 0) {
        usedTokens = Number(stats.totalTokens);
        isLegacyEstimate = true;
      }
    }

    const ctxWindow = getContextWindowTokens();
    const ctxLabel = formatContextWindowLabel(ctxWindow);
    const rawPct = ctxWindow > 0 ? (usedTokens / ctxWindow) * 100 : 0;
    const clampedPct = clamp(rawPct, 0, 100);
    const displayPct = rawPct > 0 && rawPct < 1 ? rawPct.toFixed(1) : String(Math.round(clampedPct));

    if (contextUsageLabel) {
      contextUsageLabel.textContent = `${displayPct}%/${ctxLabel}`;
      if (usedTokens <= 0) {
        contextUsageLabel.title = `上下文占用：0 / ${ctxWindow.toLocaleString('en-US')} tokens（点击查看上下文拆解）`;
      } else if (isLegacyEstimate) {
        contextUsageLabel.title = `上下文估算（旧会话按累计 token 折算）约 ${usedTokens.toLocaleString('en-US')} / ${ctxWindow.toLocaleString('en-US')} tokens（点击查看上下文拆解）`;
      } else {
        contextUsageLabel.title = `当前上下文约 ${usedTokens.toLocaleString('en-US')} / ${ctxWindow.toLocaleString('en-US')} tokens（点击查看上下文拆解）`;
      }
    }
    if (contextProgressFill) {
      contextProgressFill.style.width = `${clampedPct.toFixed(1)}%`;
      contextProgressFill.classList.toggle('is-warn', rawPct >= 75 && rawPct < 90);
      contextProgressFill.classList.toggle('is-danger', rawPct >= 90);
    }
  }

  function updateWorkspacePathDisplay(health) {
    const isChat = getState('sessionMode') === 'chat';
    if (modeBadgeEl) {
      modeBadgeEl.hidden = !isChat;
    }
    if (newProjectBtn) {
      newProjectBtn.hidden = false;
    }
    if (!workspacePathBtn) return;
    const rootPath = health?.workspaceRoot || health?.cwd || window.location.host || '';
    const wsName = health?.activeWorkspaceName || '';
    const hasUserWorkspaces =
      (Array.isArray(workspaceState?.workspaces) && workspaceState.workspaces.some((w) => w && !w.isDefault)) ||
      (Boolean(health?.activeWorkspaceId) && String(health.activeWorkspaceId) !== 'app_root');
    if (isChat) {
      workspacePathBtn.textContent = '聊天 · 不绑定项目 ▾';
      workspacePathBtn.classList.add('is-chat-mode');
      workspacePathBtn.classList.toggle('is-no-workspaces', !hasUserWorkspaces);
      workspacePathBtn.title = !hasUserWorkspaces
        ? '当前为聊天模式，不绑定项目（点击创建或绑定项目空间）'
        : rootPath
          ? `当前为聊天模式，无法访问本地文件/终端/Git/CS2 工具（左侧资源管理器仍停留在项目：${rootPath}；点击仍可切换项目空间）`
          : '当前为聊天模式，无法访问本地文件/终端/Git/CS2 工具（点击可切换项目空间）';
      return;
    }
    workspacePathBtn.classList.remove('is-chat-mode', 'is-no-workspaces');
    const label = rootPath
      ? `${wsName ? `${wsName} · ` : ''}${rootPath} ▾`
      : '选择项目空间 ▾';
    workspacePathBtn.textContent = label;
    workspacePathBtn.title = rootPath
      ? `${rootPath}（点击创建、打开或切换项目空间）`
      : '点击创建、打开或切换项目空间';
  }

  let activeController = null;
  let loadSessionSeq = 0;
  let chat = null;
  let composer = null;
  let sidebar = null;
  let inspector = null;
  let terminal = null;
  let overlays = null;
  let csDemoStudio = null;

  function getCssPixelSize(cssVar, fallback) {
    const raw = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(cssVar));
    return Number.isFinite(raw) ? raw : fallback;
  }

  function ensureCsDemoMounted() {
    if (!csDemoStudio) {
      const container = document.getElementById('pane-cs-demo');
      if (!container) return;
      if (readStorage(STORAGE_KEYS.rightWidth, null) === null) {
        const targetW = Math.min(520, Math.max(PANE_LIMITS.rightWidth[0], window.innerWidth - 400));
        document.documentElement.style.setProperty('--right-w', `${Math.round(targetW)}px`);
      }
      csDemoStudio = initCsDemoStudio({
        container,
        onAskAgent: (prompt) => {
          composer?.setValue(prompt, { focus: true });
        },
      });
    }
    const leftW = getState('leftOpen') ? getCssPixelSize('--left-w', PANE_DEFAULTS.leftWidth) : 0;
    const rightW = getCssPixelSize('--right-w', 520);
    if (getState('leftOpen') && (window.innerWidth - leftW - rightW) < 380) {
      setState({ leftOpen: false });
    }
    csDemoStudio.show();
  }

  function persistSessionId(nextId) {
    writeStorage(STORAGE_KEYS.sessionId, nextId);
    setState({ sessionId: nextId });
  }

  function syncInspectorVisibility(isOpen) {
    if (inspectorDock) inspectorDock.hidden = !isOpen;
    if (gutterRight) gutterRight.hidden = !isOpen;
    if (toggleInspectorBtn) {
      toggleInspectorBtn.classList.toggle('is-active', Boolean(isOpen));
      toggleInspectorBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    }
  }

  function openInspectorTab(tab) {
    setState({ rightOpen: true });
    inspector?.setTab(tab);
  }

  function refreshWelcomeIfEmpty() {
    const history = getState('history');
    if (!Array.isArray(history) || history.length === 0) {
      chat?.renderWelcome(getWelcomeMeta());
    }
  }

  async function handleRollbackCheckpoint(checkpointId) {
    try {
      const res = await api.rollbackCheckpoint(checkpointId);
      chat?.markCheckpointRolledBack?.(checkpointId);
      const restoredCount = Array.isArray(res?.restored) ? res.restored.length : 0;
      const deletedCount = Array.isArray(res?.deleted) ? res.deleted.length : 0;
      showToast(`已回滚改动（恢复 ${restoredCount} 个，删除 ${deletedCount} 个）`, 'success', 2400);
      api.getGitOverview().then((git) => {
        if (git) setState({ git });
      }).catch(() => {});
      return res;
    } catch (err) {
      showToast(`回滚失败：${err?.message || '未知错误'}`, 'error');
      throw err;
    }
  }

  async function handleRevertCheckpointHunk({ checkpointId, relPath, hunkIndex }) {
    try {
      const res = await api.revertCheckpointHunk(checkpointId, { relPath, hunkIndex });
      const lines = Number(res?.linesReverted) || 0;
      const drift = Number(res?.drift) || 0;
      const driftNote = drift ? `（偏移 ${drift > 0 ? `+${drift}` : drift} 行）` : '';
      showToast(
        `已撤销块 #${Number(hunkIndex) + 1}：${relPath}${lines ? `（${lines} 行）` : ''}${driftNote}`,
        'success',
        2400
      );
      api.getGitOverview().then((git) => {
        if (git) setState({ git });
      }).catch(() => {});
      return res;
    } catch (err) {
      const isMismatch = err?.status === 409 || err?.code === 'HUNK_MISMATCH';
      const msg = isMismatch
        ? `该代码块内容已变动，无法安全撤销（${err?.message || 'HUNK_MISMATCH'}）`
        : `撤销代码块失败：${err?.message || '未知错误'}`;
      showToast(msg, isMismatch ? 'warning' : 'error', 3600);
      throw err;
    }
  }

  function hydrateSessionPendingCards(sessionId, workData, permData) {
    const isChat = getState('sessionMode') === 'chat';
    const latestPlan = !isChat ? (workData?.latestPlan || null) : null;
    const allApprovals = Array.isArray(permData?.pendingApprovals) ? permData.pendingApprovals : [];
    const pendingApprovals = allApprovals.filter(
      (a) => a && (!a.sessionId || String(a.sessionId) === String(sessionId))
    );
    chat?.hydratePendingCards?.({ latestPlan, pendingApprovals });
  }

  async function refreshPostTurnData(sessionId) {
    const myWorkSeq = workModeSeq;
    const [sessionsRes, treeRes, statsRes, gitRes, workRes, procRes] = await Promise.allSettled([
      api.listSessions(),
      api.getTree(sessionId),
      api.getSessionStats(sessionId),
      api.getGitOverview(),
      api.getWorkMode(sessionId),
      api.listProcesses(),
    ]);
    const isSameSession = sessionId === getState('sessionId');

    if (sessionsRes.status === 'fulfilled') {
      const sessions = normalizeSessionsPayload(sessionsRes.value);
      setState(
        isSameSession
          ? {
              sessions,
              sessionTitle: inferSessionTitle(getState('history'), sessions, sessionId),
            }
          : { sessions }
      );
    }
    if (isSameSession && treeRes.status === 'fulfilled' && treeRes.value) {
      setState({
        tree: treeRes.value,
        leafId: treeRes.value.leafId || null,
      });
      if (getState('rightTab') === 'tree') {
        inspector?.refreshTree();
      }
    }
    if (isSameSession && statsRes.status === 'fulfilled' && statsRes.value) {
      setState({ stats: statsRes.value });
      if (getState('rightTab') === 'stats') {
        inspector?.refreshStats();
      }
    }
    if (isSameSession && getState('rightTab') === 'context') {
      inspector?.refreshContextBreakdown?.();
    }
    if (gitRes.status === 'fulfilled' && gitRes.value) {
      setState({ git: gitRes.value });
    }
    if (isSameSession && workRes.status === 'fulfilled' && workRes.value) {
      setState({
        ...(myWorkSeq === workModeSeq ? { workMode: workRes.value.workMode || 'build' } : {}),
        sessionTodos: Array.isArray(workRes.value.todos) ? workRes.value.todos : [],
      });
    }
    if (procRes.status === 'fulfilled' && Array.isArray(procRes.value?.processes)) {
      setState({ backgroundProcesses: procRes.value.processes });
    }
  }

  async function syncWorkspaceForSession(sessionMeta, { myLoadSeq, retryOn409 = false } = {}) {
    if (!sessionMeta || sessionMeta.mode !== 'project' || !sessionMeta.workspaceId) return;
    const isStale = () => myLoadSeq !== undefined && myLoadSeq !== loadSessionSeq;
    const targetWsId = String(sessionMeta.workspaceId);
    const currentWsId = String(getState('health')?.activeWorkspaceId || '');
    if (targetWsId === currentWsId) return;

    let knownWorkspaces = Array.isArray(workspaceState?.workspaces)
      ? workspaceState.workspaces
      : null;
    if (!knownWorkspaces) {
      try {
        const wsListPayload = await api.listWorkspaces();
        if (isStale()) return;
        if (wsListPayload && Array.isArray(wsListPayload.workspaces)) {
          workspaceState = wsListPayload;
          knownWorkspaces = wsListPayload.workspaces;
        }
      } catch {
        knownWorkspaces = null;
      }
    }
    const matchedWs = knownWorkspaces
      ? knownWorkspaces.find((w) => w && String(w.id) === targetWsId && w.exists !== false)
      : null;
    if (!matchedWs) {
      if (knownWorkspaces) {
        showToast(
          `会话关联的项目「${sessionMeta.workspaceName || targetWsId}」不存在或已移除，保留当前项目`,
          'info',
          2800
        );
      }
      return;
    }

    const retryDelays = retryOn409 ? [200, 400] : [];
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      try {
        const activated = await api.activateWorkspace(targetWsId);
        if (isStale()) return;
        applyWorkspaceState(activated, { notify: false, skipSwitchToast: true });
        const displayName =
          sessionMeta.workspaceName ||
          activated?.activeWorkspaceName ||
          matchedWs.name ||
          targetWsId;
        showToast(`已随会话切换到项目：${displayName}`, 'info', 2400);
        return;
      } catch (err) {
        if (isStale()) return;
        if (err?.status === 409 && attempt < retryDelays.length) {
          await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
          if (isStale()) return;
          continue;
        }
        if (err?.status === 409) {
          showToast('当前有运行中的任务，未随会话切换项目空间', 'warning', 2800);
        } else {
          showToast(`未能随会话切换项目空间：${err?.message || '未知错误'}`, 'warning', 2800);
        }
        return;
      }
    }
  }

  async function loadSession(nextSessionId, { showStatus = true, skipWorkspaceSync = false } = {}) {
    if (!nextSessionId) return;
    closeAgentModal();
    closePermissionPopover();
    const myLoadSeq = ++loadSessionSeq;
    const wasStreaming = Boolean(getState('isStreaming'));
    if (activeController) {
      try {
        activeController.abort();
      } catch {
        // Ignore abort error.
      }
      activeController = null;
    }

    persistSessionId(nextSessionId);
    if (showStatus) composer?.setStatus('正在加载会话…');

    const [historyRes, treeRes, statsRes, workRes, permRes] = await Promise.allSettled([
      api.getHistory(nextSessionId),
      api.getTree(nextSessionId),
      api.getSessionStats(nextSessionId),
      api.getWorkMode(nextSessionId),
      api.getPermissions(),
    ]);
    if (myLoadSeq !== loadSessionSeq) return;

    const historyPayload = historyRes.status === 'fulfilled' ? historyRes.value : null;
    const history = Array.isArray(historyPayload?.history)
      ? historyPayload.history
      : Array.isArray(historyPayload)
        ? historyPayload
        : [];
    const sessionMeta = extractSessionMeta(historyPayload, getState('sessions'), nextSessionId);
    const tree = treeRes.status === 'fulfilled' ? treeRes.value : null;
    const stats = statsRes.status === 'fulfilled' ? statsRes.value : null;
    const workData = workRes.status === 'fulfilled' ? workRes.value : null;
    const permData = permRes.status === 'fulfilled' ? permRes.value : null;

    setState({
      history,
      tree,
      leafId: tree?.leafId || null,
      stats,
      sessionMode: sessionMeta.mode,
      sessionWorkspaceId: sessionMeta.workspaceId,
      sessionWorkspaceName: sessionMeta.workspaceName,
      sessionTitle: inferSessionTitle(history, getState('sessions'), nextSessionId),
      ...(permData?.mode ? { permissionMode: permData.mode } : {}),
      workMode: workData?.workMode || 'build',
      sessionTodos: Array.isArray(workData?.todos) ? workData.todos : [],
      isStreaming: false,
      queueCounts: { steering: 0, followUp: 0 },
    });

    if (history.length > 0) {
      chat?.renderHistory(history);
    } else {
      chat?.renderWelcome(getWelcomeMeta());
    }
    hydrateSessionPendingCards(nextSessionId, workData, permData);

    if (getState('rightTab') === 'tree') inspector?.refreshTree();
    if (getState('rightTab') === 'stats') inspector?.refreshStats();
    if (getState('rightTab') === 'context') inspector?.refreshContextBreakdown?.();
    composer?.setStatus('就绪');

    if (!skipWorkspaceSync) {
      await syncWorkspaceForSession(sessionMeta, {
        myLoadSeq,
        retryOn409: wasStreaming,
      });
    }
  }

  async function handleNewSession(opts = {}) {
    if (getState('isStreaming')) {
      showToast('正在生成回复，请先停止后再新建对话', 'warning');
      return;
    }
    const currentHealth = getState('health') || {};
    const activeWorkspaceId = String(currentHealth.activeWorkspaceId || '');
    const inNonDefaultProject =
      getState('sessionMode') === 'project' &&
      Boolean(activeWorkspaceId) &&
      activeWorkspaceId !== 'app_root';
    const targetMode =
      opts?.mode === 'chat'
        ? 'chat'
        : opts?.mode === 'project'
          ? 'project'
          : (inNonDefaultProject ? 'project' : 'chat');
    const modeLabel = targetMode === 'chat' ? '聊天' : '项目对话';
    try {
      const created = await api.createSession({ mode: targetMode });
      const nextId = created?.sessionId || created?.id;
      if (!nextId) {
        throw new Error('服务器未返回会话 ID');
      }
      const createdMode =
        created?.mode === 'chat' || created?.mode === 'project' ? created.mode : targetMode;
      const health = getState('health') || {};
      const createdWsId =
        createdMode === 'chat' ? null : (created?.workspaceId ?? health.activeWorkspaceId ?? null);
      const createdWsName =
        createdMode === 'chat'
          ? ''
          : (created?.workspaceName || health.activeWorkspaceName || '');
      const createdLabel = createdMode === 'chat' ? '聊天' : '项目对话';
      closeAgentModal();
      closePermissionPopover();
      persistSessionId(nextId);
      setState({
        history: [],
        tree: null,
        leafId: null,
        stats: null,
        sessionTitle: '新对话',
        sessionMode: createdMode,
        sessionWorkspaceId: createdWsId,
        sessionWorkspaceName: createdWsName,
        workMode: 'build',
        sessionTodos: [],
        queueCounts: { steering: 0, followUp: 0 },
      });
      chat?.renderWelcome(getWelcomeMeta());
      composer?.clearMentions?.();
      composer?.clearAttachments?.();
      composer?.setStatus(`已创建${createdLabel}`);
      composer?.focus();
      if (!opts?.quiet) {
        showToast(`已创建${createdLabel}`, 'success');
      }
      await refreshPostTurnData(nextId);
    } catch (err) {
      composer?.setStatus(`新建${modeLabel}失败`);
      showToast(`新建${modeLabel}失败：${err?.message || '未知错误'}`, 'error');
    }
  }

  async function handleClearSession() {
    const sessionId = getState('sessionId');
    if (!sessionId) return;
    if (getState('isStreaming')) {
      showToast('请先停止当前生成后再清空', 'warning');
      return;
    }
    const prevMode = getState('sessionMode') === 'chat' ? 'chat' : 'project';
    const prevWorkspaceId = prevMode === 'project' ? (getState('sessionWorkspaceId') ?? null) : null;
    try {
      await api.resetSession(sessionId);
    } catch (err) {
      showToast(`清空失败：${err.message}`, 'error');
      return;
    }

    const modeLabel = prevMode === 'chat' ? '聊天' : '项目对话';
    const health = getState('health') || {};
    let nextId = sessionId;
    let nextMode = prevMode;
    let nextWsId = prevMode === 'chat' ? null : (health.activeWorkspaceId ?? prevWorkspaceId ?? null);
    let nextWsName = prevMode === 'chat' ? '' : (health.activeWorkspaceName || '');
    let recreated = false;
    try {
      const created = await api.createSession({ mode: prevMode });
      const createdId = created?.sessionId || created?.id;
      if (!createdId) {
        throw new Error('服务器未返回新会话 ID');
      }
      nextId = createdId;
      nextMode = created?.mode === 'chat' || created?.mode === 'project' ? created.mode : prevMode;
      nextWsId = nextMode === 'chat' ? null : (created?.workspaceId ?? health.activeWorkspaceId ?? null);
      nextWsName = nextMode === 'chat' ? '' : (created?.workspaceName || health.activeWorkspaceName || '');
      recreated = true;
      persistSessionId(nextId);
    } catch (err) {
      showToast(`会话已清空，但重建${modeLabel}失败：${err?.message || '未知错误'}`, 'error');
    }

    closeAgentModal();
    closePermissionPopover();
    setState({
      history: [],
      tree: null,
      leafId: null,
      stats: null,
      sessionTitle: '新对话',
      sessionMode: nextMode,
      sessionWorkspaceId: nextWsId,
      sessionWorkspaceName: nextWsName,
      workMode: 'build',
      sessionTodos: [],
      queueCounts: { steering: 0, followUp: 0 },
    });
    chat?.renderWelcome(getWelcomeMeta());
    composer?.setStatus('已清空当前对话');
    if (recreated) {
      showToast('当前对话已清空', 'success');
    }
    await refreshPostTurnData(nextId);
  }

  async function handleCompactSession() {
    const sessionId = getState('sessionId');
    if (!sessionId) return;
    if (getState('isStreaming')) {
      showToast('请等待当前回合完成后再压缩上下文', 'warning');
      return;
    }
    composer?.setStatus('正在压缩上下文…');
    try {
      const result = await api.compactSession(sessionId, { useLlm: true });
      const compacted = result?.compacted !== false;
      if (compacted) {
        const srcLabel = result?.source === 'llm'
          ? '（LLM 摘要）'
          : result?.source
            ? `（${result.source}）`
            : '';
        if (result?.warning) {
          showToast(`上下文已压缩${srcLabel}：${result.warning}`, 'warning', 3200);
        } else {
          showToast(`上下文压缩完成${srcLabel}`, 'success');
        }
        await loadSession(sessionId, { showStatus: false, skipWorkspaceSync: true });
        await sidebar?.refreshSessions();
      } else {
        showToast(result?.message || '当前会话无需压缩', 'info');
      }
      composer?.setStatus('就绪');
    } catch (err) {
      composer?.setStatus('压缩失败');
      showToast(`压缩失败：${err.message}`, 'error');
    }
  }

  async function handleBranch(leafId) {
    const sessionId = getState('sessionId');
    if (!sessionId || !leafId) return;
    if (getState('isStreaming')) {
      showToast('请先停止当前生成后再切换分支', 'warning');
      return;
    }
    try {
      await api.branchSession(sessionId, leafId);
      showToast('已切换分支', 'success');
      await loadSession(sessionId, { showStatus: false, skipWorkspaceSync: true });
      openInspectorTab('tree');
      inspector?.refreshTree();
    } catch (err) {
      showToast(`切换分支失败：${err.message}`, 'error');
    }
  }

  async function handleFork(entryId) {
    const sessionId = getState('sessionId');
    if (!sessionId || !entryId) return;
    if (getState('isStreaming')) {
      showToast('请先停止当前生成后再分叉会话', 'warning');
      return;
    }
    try {
      const result = await api.forkSession(sessionId, entryId);
      const newSessionId = result?.sessionId || result?.id;
      if (!newSessionId) {
        throw new Error('服务器未返回新会话 ID');
      }
      showToast('已分叉创建新会话', 'success');
      await sidebar?.refreshSessions();
      await loadSession(newSessionId, { showStatus: false });
      openInspectorTab('tree');
      inspector?.refreshTree();
    } catch (err) {
      showToast(`分叉失败：${err.message}`, 'error');
    }
  }

  function handleStreamEvent(event) {
    if (!event || typeof event !== 'object') return;
    chat?.handleEvent(event);

    if (event.queue && typeof event.queue === 'object') {
      setState({
        queueCounts: {
          steering: Number(event.queue.steering || 0),
          followUp: Number(event.queue.followUp || 0),
        },
      });
    }

    switch (event.type) {
      case 'queue_update':
        setState({
          queueCounts: {
            steering: Number(event.steering ?? event.counts?.steering ?? 0),
            followUp: Number(event.followUp ?? event.counts?.followUp ?? 0),
          },
        });
        break;
      case 'status':
        if (event.status === 'thinking') composer?.setStatus('正在思考…');
        else if (event.status === 'tool_start') composer?.setStatus(`正在调用 ${event.name || '工具'}…`);
        else if (event.status === 'tool_end') composer?.setStatus('正在整理结果…');
        else if (event.status === 'cache_hit') composer?.setStatus('应用缓存命中');
        else if (event.status === 'steering') composer?.setStatus('已插入引导消息');
        break;
      case 'tool_execution_start':
        composer?.setStatus(`正在调用 ${event.toolName || event.name || '工具'}…`);
        break;
      case 'tool_execution_end':
        composer?.setStatus('正在整理结果…');
        if (
          event.toolName === 'start_background_command' ||
          event.toolName === 'process_kill'
        ) {
          void refreshProcessesState();
        }
        break;
      case 'approval_required':
        composer?.setStatus('等待操作审批…');
        break;
      case 'approval_resolved':
        composer?.setStatus('已处理审批，继续执行…');
        break;
      case 'todo_update':
        if (Array.isArray(event.items)) {
          setState({ sessionTodos: event.items });
        }
        break;
      case 'auto_compact':
        composer?.setStatus('已自动摘要压缩上下文');
        showToast(
          event.warning ? `已自动摘要压缩（${event.warning}）` : '已自动摘要压缩上下文',
          'info',
          2600
        );
        break;
      case 'model_fallback': {
        const nextModel = event.toModel || event.to || event.model || '';
        composer?.setStatus(nextModel ? `已切换备用模型：${nextModel}` : '已切换备用模型');
        showToast(
          nextModel ? `主模型不可用，已切换备用模型：${nextModel}` : '主模型不可用，已切换备用模型',
          'warning',
          3000
        );
        break;
      }
      case 'hooks_result': {
        const list = Array.isArray(event.results)
          ? event.results
          : (Array.isArray(event.hooks) ? event.hooks : []);
        const passed = list.length > 0
          ? list.filter((r) => r && r.ok !== false).length
          : (Number(event.passed ?? event.okCount ?? 0) || 0);
        const failed = list.length > 0
          ? (list.length - passed)
          : (Number(event.failed ?? event.failCount ?? 0) || 0);
        if (passed + failed > 0) {
          const msg = `改后 Hooks：${passed} 通过${failed > 0 ? ` · ${failed} 失败` : ''}`;
          composer?.setStatus(msg);
          if (failed > 0) showToast(msg, 'warning', 3200);
        }
        break;
      }
      case 'plan_submitted':
        composer?.setStatus('等待计划审批…');
        break;
      case 'plan_resolved': {
        if (!event.sessionId || String(event.sessionId) === String(getState('sessionId'))) {
          const planId = event.plan?.id || event.planId;
          const status = event.plan?.status || event.status || (event.decision === 'approve' ? 'approved' : event.decision === 'reject' ? 'rejected' : undefined);
          if (planId && status) {
            chat?.markPlanResolved?.(planId, status);
          }
          if (event.workMode) {
            setState({ workMode: event.workMode });
          }
          composer?.setStatus(status === 'approved' ? '计划已批准' : '计划已处理');
        }
        break;
      }
      case 'message_start':
      case 'message_update':
        if (event.message?.role === 'assistant') composer?.setStatus('正在生成回复…');
        break;
      case 'llm_trace':
        if (event.trace) {
          inspector?.appendLiveTrace?.(event.trace);
        } else if (getState('rightOpen') && getState('rightTab') === 'stats') {
          inspector?.refreshTraces?.();
        }
        break;
      case 'loop_warning': {
        const msg = event.message || '检测到重复调用/连续失败，已提示模型切换策略…';
        composer?.setStatus(msg);
        break;
      }
      case 'tools_activated': {
        const list = Array.isArray(event.tools) ? event.tools.filter(Boolean).map(String) : [];
        if (list.length > 0) {
          const preview = list.slice(0, 2).join('、');
          showToast(`已按需激活工具：${preview}${list.length > 2 ? ' 等' : ''}`, 'info', 2600);
        }
        if (getState('rightOpen') && getState('rightTab') === 'context') {
          inspector?.refreshContextBreakdown?.();
        }
        break;
      }
      case 'error':
        composer?.setStatus(`出错：${event.error || event.message || '未知错误'}`);
        break;
      case 'done':
        if (event.leafId) setState({ leafId: event.leafId });
        if (event.limitReached === true) {
          composer?.setStatus(
            event.limitReason === 'loop_detected'
              ? '检测到重复工具调用打转，已暂停总结'
              : '已达到单轮工具调用上限，已整理当前进度'
          );
        } else {
          composer?.setStatus('就绪');
        }
        break;
      default:
        break;
    }
  }

  async function handleQueue(rawText, attachments = []) {
    const text = String(rawText ?? '').trim();
    const safeAttachments = Array.isArray(attachments) ? attachments : [];
    if (!text && safeAttachments.length === 0) return;
    const sessionId = getState('sessionId');
    try {
      const res = await api.queueChat(sessionId, text, safeAttachments, 'auto');
      const mode = res?.queued === 'steering' ? 'steering' : 'followUp';
      const counts = res?.counts ?? res?.queue;
      const nextCounts = counts
        ? { steering: Number(counts.steering || 0), followUp: Number(counts.followUp || 0) }
        : (() => {
            const current = getState('queueCounts') || { steering: 0, followUp: 0 };
            return mode === 'steering'
              ? { steering: current.steering + 1, followUp: current.followUp }
              : { steering: current.steering, followUp: current.followUp + 1 };
          })();
      setState({ queueCounts: nextCounts });
      composer?.updateQueueBadge?.(nextCounts, { lastMode: mode });
      const label = mode === 'steering' ? '插话' : '追问';
      composer?.setStatus(`已自动按「${label}」排队`);
      showToast(`已自动按「${label}」排队`, 'info', 1800);
    } catch (err) {
      showToast(`发送排队失败：${err.message}`, 'error');
    }
  }

  async function handleSwitchQueueMode(from, to) {
    const sessionId = getState('sessionId');
    try {
      const res = await api.switchQueuedMode(sessionId, from, to);
      if (res?.counts) {
        const nextCounts = {
          steering: Number(res.counts.steering || 0),
          followUp: Number(res.counts.followUp || 0),
        };
        setState({ queueCounts: nextCounts });
        composer?.updateQueueBadge?.(nextCounts, { lastMode: res.ok ? to : from });
        if (res.ok) {
          const label = to === 'steering' ? '插话' : '追问';
          composer?.setStatus(`已切换为「${label}」排队`);
          showToast(`已切换为「${label}」`, 'info', 1500);
        }
      }
    } catch (err) {
      showToast(`切换队列失败：${err.message}`, 'error');
    }
  }

  async function handleSteer(rawText, attachments = []) {
    const text = String(rawText ?? '').trim();
    const safeAttachments = Array.isArray(attachments) ? attachments : [];
    if (!text && safeAttachments.length === 0) return;
    const sessionId = getState('sessionId');
    try {
      const res = await api.steerChat(sessionId, text, safeAttachments);
      const counts = res?.counts ?? res?.queue;
      if (counts) {
        setState({
          queueCounts: {
            steering: Number(counts.steering || 0),
            followUp: Number(counts.followUp || 0),
          },
        });
      } else {
        const current = getState('queueCounts') || { steering: 0, followUp: 0 };
        setState({ queueCounts: { steering: current.steering + 1, followUp: current.followUp } });
      }
      composer?.setStatus('已排队 Steer 引导');
      showToast('已加入 Steering 队列', 'info', 1800);
    } catch (err) {
      showToast(`Steer 失败：${err.message}`, 'error');
    }
  }

  async function handleFollowUp(rawText, attachments = []) {
    const text = String(rawText ?? '').trim();
    const safeAttachments = Array.isArray(attachments) ? attachments : [];
    if (!text && safeAttachments.length === 0) return;
    const sessionId = getState('sessionId');
    try {
      const res = await api.followUpChat(sessionId, text, safeAttachments);
      const counts = res?.counts ?? res?.queue;
      if (counts) {
        setState({
          queueCounts: {
            steering: Number(counts.steering || 0),
            followUp: Number(counts.followUp || 0),
          },
        });
      } else {
        const current = getState('queueCounts') || { steering: 0, followUp: 0 };
        setState({ queueCounts: { steering: current.steering, followUp: current.followUp + 1 } });
      }
      composer?.setStatus('已排队追问 Follow-up');
      showToast('已加入 Follow-up 队列', 'info', 1800);
    } catch (err) {
      showToast(`追问排队失败：${err.message}`, 'error');
    }
  }

  async function handleAbort() {
    const sessionId = getState('sessionId');
    composer?.setStatus('正在停止生成…');
    try {
      await api.abortChat(sessionId);
    } catch {
      // Fallback to aborting fetch stream directly.
    }
    if (activeController) {
      try {
        activeController.abort();
      } catch {
        // Ignore abort errors.
      }
    }
  }

  async function handleSend(rawText, attachments = []) {
    const text = String(rawText ?? '').trim();
    const safeAttachments = Array.isArray(attachments) ? attachments : [];
    if (!text && safeAttachments.length === 0) return;

    if (text.startsWith('/') && !text.includes('\n') && safeAttachments.length === 0) {
      const [cmd, ...rest] = text.split(/\s+/);
      if (handleSlashCommand(cmd.toLowerCase(), rest.join(' '))) {
        return;
      }
    }

    if (getState('isStreaming')) {
      await handleQueue(text, safeAttachments);
      return;
    }

    const sessionId = getState('sessionId');
    const controller = new AbortController();
    activeController = controller;

    setState({
      isStreaming: true,
      queueCounts: { steering: 0, followUp: 0 },
    });
    composer?.setStatus('正在发送…');

    const prevHistory = Array.isArray(getState('history')) ? getState('history') : [];
    const userItem = safeAttachments.length > 0
      ? { role: 'user', content: text, attachments: safeAttachments }
      : { role: 'user', content: text };
    const fallbackTitle = text || safeAttachments[0]?.name || '新对话';
    setState({
      history: [...prevHistory, userItem],
      sessionTitle: prevHistory.length === 0
        ? inferSessionTitle([{ role: 'user', content: fallbackTitle }], [], sessionId)
        : getState('sessionTitle'),
    });

    chat?.startStreamTurn(text, safeAttachments);

    let aborted = false;
    try {
      const currentMode = getState('sessionMode') === 'chat' ? 'chat' : 'project';
      await api.streamChat({
        sessionId,
        message: text,
        attachments: safeAttachments,
        mode: currentMode,
        signal: controller.signal,
        onEvent: handleStreamEvent,
      });
      if (sessionId === getState('sessionId')) {
        chat?.finishStream({ aborted: false });
        composer?.setStatus('就绪');
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        aborted = true;
        if (sessionId === getState('sessionId')) {
          chat?.finishStream({ aborted: true, message: '已停止生成' });
          composer?.setStatus('已停止生成');
        }
      } else if (sessionId === getState('sessionId')) {
        chat?.setError(err?.message || '请求失败');
        chat?.finishStream({ aborted: true });
        composer?.setStatus(`出错：${err?.message || '请求失败'}`);
        showToast(`发送失败：${err?.message || '请求失败'}`, 'error');
      }
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
      if (sessionId === getState('sessionId')) {
        setState({
          isStreaming: false,
          queueCounts: { steering: 0, followUp: 0 },
        });
        if (!aborted) {
          composer?.focus();
        }
        await refreshPostTurnData(sessionId);
      }
    }
  }

  function handleSlashCommand(rawCmd, args = '') {
    const cmd = String(rawCmd ?? '').trim().toLowerCase();
    switch (cmd) {
      case '/new':
        handleNewSession();
        return true;
      case '/compact':
        handleCompactSession();
        return true;
      case '/clear':
        handleClearSession();
        return true;
      case '/tree':
        openInspectorTab('tree');
        inspector?.refreshTree();
        return true;
      case '/stats':
        openInspectorTab('stats');
        inspector?.refreshStats();
        return true;
      case '/git':
        sidebar?.setView('git');
        sidebar?.refreshGit();
        return true;
      case '/files':
        sidebar?.setView('explorer');
        return true;
      case '/tools':
        sidebar?.setView('tools');
        return true;
      case '/skills':
        openInspectorTab('context');
        inspector?.refreshContext();
        return true;
      case '/terminal':
        terminal?.toggle();
        return true;
      case '/settings':
        overlays?.openSettings();
        return true;
      case '/demo':
        openInspectorTab('cs-demo');
        ensureCsDemoMounted();
        return true;
      case '/help': {
        const helpHistory = Array.isArray(getState('history')) ? getState('history') : [];
        const helpItem = {
          role: 'assistant',
          content: formatHelpMarkdown(),
          metrics: null,
        };
        setState({ history: [...helpHistory, helpItem] });
        chat?.renderHistory(getState('history'));
        return true;
      }
      default:
        if (args) return false;
        return false;
    }
  }

  // 3. Initialize all modular UI components
  chat = initChat({
    onQuickPrompt: (prompt) => {
      if (getState('isStreaming')) return;
      handleSend(prompt);
    },
    onContinueTurn: () => {
      if (getState('isStreaming')) return;
      void handleSend('继续');
    },
    onForkFromEntry: (entryId) => handleFork(entryId),
    onBranchToEntry: (entryId) => handleBranch(entryId),
    onPreviewArtifact: (artifact) => {
      setState({ rightOpen: true });
      inspector.setTab('preview');
      inspector.renderArtifact(artifact);
    },
    onResolveApproval: async (requestId, decision) => {
      await api.resolveApproval(requestId, decision);
    },
    onRollbackCheckpoint: (checkpointId) => handleRollbackCheckpoint(checkpointId),
    onRevertHunk: (params) => handleRevertCheckpointHunk(params),
    onResolvePlan: async (planId, decision) => {
      const targetSessionId = getState('sessionId');
      const res = await api.resolvePlan(planId, decision);
      if (decision === 'approve') {
        if (targetSessionId === getState('sessionId')) {
          setState({ workMode: res?.workMode || 'build' });
          showToast('计划已批准，正在开始执行…', 'success', 2000);
          setTimeout(() => {
            if (targetSessionId === getState('sessionId') && !getState('isStreaming')) {
              void handleSend('计划已批准，请按计划开始执行。');
            }
          }, 0);
        } else {
          showToast('计划已批准', 'success', 1800);
        }
      } else {
        showToast('计划已退回修改', 'info', 2000);
      }
      return res;
    },
  });

  composer = initComposer({
    onSend: (text, attachments) => handleSend(text, attachments),
    onQueue: (text, attachments) => handleQueue(text, attachments),
    onSwitchQueueMode: (from, to) => handleSwitchQueueMode(from, to),
    onSteer: (text, attachments) => handleSteer(text, attachments),
    onFollowUp: (text, attachments) => handleFollowUp(text, attachments),
    onAbort: () => handleAbort(),
    onDemoReady: () => {
      if (csDemoStudio) void csDemoStudio.refresh();
    },
    onSlashCommand: (cmd, args) => {
      const handled = handleSlashCommand(cmd, args);
      if (!handled) {
        showToast(`未知命令：${cmd}`, 'warning');
      }
    },
  });

  inspector = initInspector({
    onBranch: (leafId) => handleBranch(leafId),
    onFork: (entryId) => handleFork(entryId),
    onOpenFile: (path, opts) => {
      setState({ rightOpen: true });
      inspector.setTab('preview');
      inspector.renderPreview(path, opts);
    },
    onOpenDiff: (path) => {
      setState({ rightOpen: true });
      inspector.setTab('diff');
      inspector.renderDiff(path || '');
    },
    onTabChange: (tab) => {
      if (tab === 'cs-demo') ensureCsDemoMounted();
    },
  });

  sidebar = initSidebar({
    onSelectSession: (id) => loadSession(id),
    onNewSession: (opts) => handleNewSession(opts),
    onOpenFile: (path, line) => {
      setState({ rightOpen: true });
      inspector.setTab('preview');
      inspector.renderPreview(path, Number.isFinite(line) ? { line } : undefined);
    },
    onOpenDiff: (path) => {
      setState({ rightOpen: true });
      inspector.setTab('diff');
      inspector.renderDiff(path || '');
    },
    onOpenSkill: (skill) => {
      setState({ rightOpen: true });
      inspector.setTab('context');
      inspector.refreshContext({ selectedSkill: skill });
    },
    onOpenContext: (file) => {
      setState({ rightOpen: true });
      inspector.setTab('context');
      inspector.refreshContext({ selectedContext: file });
    },
    onInsertMention: (path) => {
      composer?.insertMention(path);
      composer?.focus();
    },
    onOpenWorkspacePicker: (anchorEl) => {
      openWorkspacePopover(anchorEl || workspacePathBtn);
    },
  });

  terminal = initTerminal();

  overlays = initOverlays({
    actions: {
      newChat: () => handleNewSession(),
      compact: () => handleCompactSession(),
      clear: () => handleClearSession(),
      toggleTheme: () => {
        const next = getState('theme') === 'light' ? 'dark' : 'light';
        setState({ theme: next });
      },
      toggleTerminal: () => terminal.toggle(),
      toggleInspector: () => setState((prev) => ({ rightOpen: !prev.rightOpen })),
      toggleLeft: () => setState((prev) => ({ leftOpen: !prev.leftOpen })),
      openSessions: () => sidebar.setView('sessions'),
      openExplorer: () => sidebar.setView('explorer'),
      openGit: () => {
        sidebar.setView('git');
        sidebar.refreshGit();
      },
      openTools: () => sidebar.setView('tools'),
      openSearch: () => {
        sidebar.setView('search');
        sidebar.focusSearch();
      },
      openStats: () => openInspectorTab('stats'),
      openTree: () => openInspectorTab('tree'),
      openContext: () => openInspectorTab('context'),
      openCsDemo: {
        id: 'open-cs-demo',
        label: '打开 CS2 Demo 高光剪辑',
        subtitle: '在右侧检视器打开 CS2 Demo Studio',
        keywords: 'cs cs2 demo highlight video radar hlae 剪辑 高光',
        group: '命令',
        run: () => {
          openInspectorTab('cs-demo');
          ensureCsDemoMounted();
        },
      },
      runTests: () => {
        terminal.open();
        terminal.runCommand('npm.cmd test');
      },
      openSettings: () => overlays.openSettings(),
      switchPermissionMode: () => cyclePermissionMode(),
      setPermissionMode: (mode) => changePermissionMode(mode),
      toggleWorkMode: () => toggleWorkMode(),
      openProcesses: () => openProcessesModal(),
      openCheckpoints: () => openCheckpointsModal(),
      openMcpServers: () => openMcpModal(),
      openCdp: () => openCdpModal(),
      openUsage: () => openUsageModal(),
      openSearchConfig: () => openSearchConfigModal(),
      openAutomation: () => openAutomationModal(),
      openModelConfig: () => {
        setTimeout(() => openModelPopover({ expandConfig: true }), 0);
      },
      switchWorkspace: {
        id: 'switch-workspace',
        label: '创建 / 切换项目空间',
        subtitle: '热切换文件浏览器、Git、终端与工具根目录',
        keywords: 'workspace project folder switch create 项目 空间 文件夹 切换 新建',
        group: '命令',
        run: () => {
          setTimeout(() => openWorkspacePopover(workspacePathBtn), 0);
        },
      },
    },
    onOpenFile: (path) => {
      setState({ rightOpen: true });
      inspector.setTab('preview');
      inspector.renderPreview(path);
    },
    onSelectSession: (id) => loadSession(id),
    onBeforeOpenPalette: () => {
      closeWorkspacePopover();
      closePermissionPopover();
    },
  });

  // 4. Wire shell buttons & split-pane gutters
  initSplitGutters();

  toggleLeftBtn?.addEventListener('click', () => {
    setState((prev) => ({ leftOpen: !prev.leftOpen }));
  });

  toggleInspectorBtn?.addEventListener('click', () => {
    setState((prev) => ({ rightOpen: !prev.rightOpen }));
  });

  closeInspectorBtn?.addEventListener('click', () => {
    setState({ rightOpen: false });
  });

  toggleTerminalBtn?.addEventListener('click', () => {
    terminal.toggle();
  });

  themeToggleBtn?.addEventListener('click', () => {
    const next = getState('theme') === 'light' ? 'dark' : 'light';
    setState({ theme: next });
  });

  sidebarCollapseBtn?.addEventListener('click', () => {
    setState({ leftOpen: false });
  });

  openTreeBtn?.addEventListener('click', () => {
    openInspectorTab('tree');
    inspector?.refreshTree();
  });

  if (contextUsageLabel) {
    contextUsageLabel.setAttribute('role', 'button');
    contextUsageLabel.tabIndex = 0;
    contextUsageLabel.style.cursor = 'pointer';
    if (!contextUsageLabel.title) {
      contextUsageLabel.title = '点击查看上下文拆解';
    }
    const openContextBreakdown = () => {
      openInspectorTab('context');
      inspector?.refreshContext();
    };
    contextUsageLabel.addEventListener('click', openContextBreakdown);
    contextUsageLabel.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openContextBreakdown();
      }
    });
  }

  // Project Workspaces Popover (anchored to #workspace-path or explorer + button)
  let workspacePopoverEl = null;
  let workspaceAnchorEl = null;
  let workspaceState = null;
  let workspaceBusy = false;
  let pickingFolder = false;
  let wsDraft = { name: '', parentDir: '', openPath: '' };
  let wsRefs = null;

  function normalizeRootForCompare(rawPath) {
    return String(rawPath || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase();
  }

  function setWorkspaceAnchorExpanded(el, expanded) {
    if (el && typeof el.setAttribute === 'function') {
      el.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }
  }

  function closeWorkspacePopover() {
    if (!workspacePopoverEl) return;
    workspacePopoverEl.remove();
    workspacePopoverEl = null;
    wsRefs = null;
    setWorkspaceAnchorExpanded(workspaceAnchorEl, false);
    setWorkspaceAnchorExpanded(workspacePathBtn, false);
    setWorkspaceAnchorExpanded(newProjectBtn, false);
    workspaceAnchorEl = null;
    document.removeEventListener('pointerdown', handleWorkspaceOutsideClick, true);
    window.removeEventListener('resize', positionWorkspacePopover);
  }

  function handleWorkspaceOutsideClick(event) {
    if (!workspacePopoverEl) return;
    const target = event.target;
    const toastContainer = document.getElementById('toast-container');
    if (
      workspacePopoverEl.contains(target) ||
      workspacePathBtn?.contains(target) ||
      newProjectBtn?.contains(target) ||
      workspaceAnchorEl?.contains(target) ||
      toastContainer?.contains(target)
    ) {
      return;
    }
    closeWorkspacePopover();
  }

  function positionWorkspacePopover() {
    if (!workspacePopoverEl) return;
    const popWidth = Math.min(440, window.innerWidth - 24);
    const popHeight = workspacePopoverEl.offsetHeight || 360;
    const isUsableRect = (r) => r && (r.width > 0 || r.height > 0);
    let rect = workspaceAnchorEl?.getBoundingClientRect?.();
    if (!isUsableRect(rect) && workspacePathBtn && workspaceAnchorEl !== workspacePathBtn) {
      rect = workspacePathBtn.getBoundingClientRect();
    }
    if (!isUsableRect(rect)) {
      workspacePopoverEl.style.left = '16px';
      workspacePopoverEl.style.top = '52px';
      return;
    }
    const left = clamp(rect.left, 12, Math.max(12, window.innerWidth - popWidth - 12));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const top = spaceBelow >= popHeight || spaceBelow >= rect.top
      ? Math.min(rect.bottom + 6, Math.max(12, window.innerHeight - popHeight - 12))
      : Math.max(12, rect.top - popHeight - 6);
    workspacePopoverEl.style.left = `${Math.round(left)}px`;
    workspacePopoverEl.style.top = `${Math.round(top)}px`;
  }

  function applyWorkspaceState(payload, { notify = false, skipSwitchToast = false } = {}) {
    if (!payload || typeof payload !== 'object') return;
    workspaceState = payload;
    if (!wsDraft.parentDir && payload.defaultParentDir) {
      wsDraft.parentDir = payload.defaultParentDir;
    }
    const prevHealth = getState('health') || {};
    const statusPatch = payload.status && typeof payload.status === 'object' ? payload.status : {};
    const nextHealth = {
      ...prevHealth,
      ...statusPatch,
      appRoot: payload.appRoot || statusPatch.appRoot || prevHealth.appRoot,
      workspaceRoot: payload.workspaceRoot || statusPatch.workspaceRoot || prevHealth.workspaceRoot,
      activeWorkspaceId: payload.activeWorkspaceId || statusPatch.activeWorkspaceId || prevHealth.activeWorkspaceId,
      activeWorkspaceName: payload.activeWorkspaceName || statusPatch.activeWorkspaceName || prevHealth.activeWorkspaceName,
      defaultWorkspacesDir: payload.defaultParentDir || statusPatch.defaultWorkspacesDir || prevHealth.defaultWorkspacesDir,
      outputDir: payload.outputDir || statusPatch.outputDir || prevHealth.outputDir,
      defaultOutputDir: payload.defaultOutputDir || statusPatch.defaultOutputDir || prevHealth.defaultOutputDir,
    };
    const prevId = prevHealth.activeWorkspaceId || '';
    const nextId = nextHealth.activeWorkspaceId || '';
    const prevNorm = normalizeRootForCompare(prevHealth.workspaceRoot);
    const nextNorm = normalizeRootForCompare(nextHealth.workspaceRoot);
    const idChanged = Boolean(nextId && prevId && prevId !== nextId);
    const pathChanged = Boolean(nextNorm && prevNorm !== nextNorm);
    const rootChanged = idChanged || pathChanged;
    setState({ health: nextHealth });
    updateWorkspacePathDisplay(nextHealth);
    if (rootChanged) {
      sidebar?.refreshExplorer?.(true, { resetExpanded: true });
      sidebar?.clearSearch?.();
      sidebar?.refreshGit?.();
      sidebar?.refreshTools?.();
      inspector?.resetForWorkspaceSwitch?.();
      if (notify && !skipSwitchToast) {
        const nextLabel = nextHealth.activeWorkspaceName || nextHealth.workspaceRoot;
        const isProjectSession = getState('sessionMode') !== 'chat';
        const historyList = getState('history');
        const hasMessages = Array.isArray(historyList) && historyList.length > 0;
        const sessionWsId = getState('sessionWorkspaceId') ? String(getState('sessionWorkspaceId')) : '';
        const fromOtherProject = sessionWsId
          ? Boolean(nextId && sessionWsId !== String(nextId))
          : hasMessages;
        if (isProjectSession && hasMessages && fromOtherProject) {
          const origName = getState('sessionWorkspaceName') || prevHealth.activeWorkspaceName || '原项目';
          showToast(
            `已切换到「${nextLabel}」。当前会话仍归属「${origName}」，点击「+ 项目对话」可为新项目开新会话`,
            'info',
            4200
          );
        } else {
          showToast(`已切换项目空间：${nextLabel}`, 'success', 2200);
        }
      }
    }
  }

  function syncWorkspacePopoverControls() {
    if (!wsRefs) return;
    wsRefs.refreshBtn.disabled = workspaceBusy;
    wsRefs.nameInput.disabled = workspaceBusy;
    wsRefs.parentInput.disabled = workspaceBusy;
    wsRefs.openInput.disabled = workspaceBusy;
    if (wsRefs.browseParentBtn) wsRefs.browseParentBtn.disabled = workspaceBusy || pickingFolder;
    if (wsRefs.browseOpenBtn) wsRefs.browseOpenBtn.disabled = workspaceBusy || pickingFolder;
    wsRefs.createBtn.disabled = workspaceBusy;
    wsRefs.openBtn.disabled = workspaceBusy;
    if (!wsRefs.parentInput.value && wsDraft.parentDir && document.activeElement !== wsRefs.parentInput) {
      wsRefs.parentInput.value = wsDraft.parentDir;
    }
  }

  function renderWorkspaceList() {
    if (!wsRefs?.listEl) return;
    const listEl = wsRefs.listEl;
    while (listEl.firstChild) {
      listEl.removeChild(listEl.firstChild);
    }
    const items = Array.isArray(workspaceState?.workspaces) ? workspaceState.workspaces : [];
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'workspace-note';
      empty.textContent = workspaceState ? '暂无项目空间' : '正在加载项目空间…';
      listEl.appendChild(empty);
      return;
    }

    for (const ws of items) {
      const row = document.createElement('div');
      row.className = `workspace-row${ws.active ? ' is-active' : ''}`;

      const pickBtn = document.createElement('button');
      pickBtn.type = 'button';
      pickBtn.className = 'workspace-row-pick';
      pickBtn.disabled = workspaceBusy || ws.exists === false;
      pickBtn.title = ws.exists === false ? '该文件夹已不存在' : ws.path;

      const titleLine = document.createElement('div');
      titleLine.className = 'workspace-row-title';
      const nameEl = document.createElement('span');
      nameEl.className = 'workspace-row-name';
      nameEl.textContent = ws.name || ws.path;
      titleLine.appendChild(nameEl);

      if (ws.isDefault) {
        const b = document.createElement('span');
        b.className = 'workspace-badge';
        b.textContent = '本体';
        titleLine.appendChild(b);
      }
      if (ws.active) {
        const b = document.createElement('span');
        b.className = 'workspace-badge is-active';
        b.textContent = '当前';
        titleLine.appendChild(b);
      }
      if (ws.exists === false) {
        const b = document.createElement('span');
        b.className = 'workspace-badge is-missing';
        b.textContent = '目录缺失';
        titleLine.appendChild(b);
      }

      const pathEl = document.createElement('span');
      pathEl.className = 'workspace-row-path';
      pathEl.textContent = ws.path;
      pickBtn.append(titleLine, pathEl);

      pickBtn.addEventListener('click', async () => {
        if (ws.active) {
          closeWorkspacePopover();
          sidebar?.setView?.('explorer');
          return;
        }
        workspaceBusy = true;
        syncWorkspacePopoverControls();
        renderWorkspaceList();
        try {
          const res = await api.activateWorkspace(ws.id);
          applyWorkspaceState(res, { notify: true });
          closeWorkspacePopover();
          sidebar?.setView?.('explorer');
        } catch (err) {
          showToast(`切换项目失败：${err.message}`, 'error');
        } finally {
          workspaceBusy = false;
          if (workspacePopoverEl) {
            syncWorkspacePopoverControls();
            renderWorkspaceList();
          }
        }
      });

      row.appendChild(pickBtn);

      if (!ws.isDefault) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'model-profile-del';
        delBtn.textContent = '×';
        delBtn.title = '从列表移除（不会删除磁盘文件）';
        delBtn.disabled = workspaceBusy;
        delBtn.addEventListener('click', async (event) => {
          event.stopPropagation();
          workspaceBusy = true;
          syncWorkspacePopoverControls();
          renderWorkspaceList();
          try {
            const res = await api.deleteWorkspace(ws.id);
            applyWorkspaceState(res, { notify: true, skipSwitchToast: true });
            showToast('已从列表移除（磁盘文件未删除）', 'info', 2000);
          } catch (err) {
            showToast(`移除失败：${err.message}`, 'error');
          } finally {
            workspaceBusy = false;
            if (workspacePopoverEl) {
              syncWorkspacePopoverControls();
              renderWorkspaceList();
              positionWorkspacePopover();
            }
          }
        });
        row.appendChild(delBtn);
      }

      listEl.appendChild(row);
    }
  }

  async function pickFolderInto(draftKey, getLiveInput) {
    if (pickingFolder || workspaceBusy || typeof window.desktopAPI?.pickFolder !== 'function') return;
    pickingFolder = true;
    syncWorkspacePopoverControls();
    try {
      const picked = await window.desktopAPI.pickFolder();
      if (picked?.ok && picked.path) {
        wsDraft[draftKey] = picked.path;
        const liveInput = getLiveInput();
        if (liveInput) liveInput.value = picked.path;
      } else if (picked && picked.ok === false && picked.error) {
        showToast(`选择文件夹失败：${picked.error}`, 'error');
      }
    } catch (err) {
      showToast(`选择文件夹失败：${err?.message || '未知错误'}`, 'error');
    } finally {
      pickingFolder = false;
      syncWorkspacePopoverControls();
    }
  }

  async function submitCreateWorkspace() {
    if (workspaceBusy) return;
    const name = (wsRefs?.nameInput?.value ?? wsDraft.name).trim();
    wsDraft.name = wsRefs?.nameInput?.value ?? wsDraft.name;
    if (!name) {
      showToast('请输入项目名称', 'error');
      wsRefs?.nameInput?.focus();
      return;
    }
    const parentDir = (wsRefs?.parentInput?.value ?? wsDraft.parentDir).trim();
    wsDraft.parentDir = wsRefs?.parentInput?.value ?? wsDraft.parentDir;
    workspaceBusy = true;
    syncWorkspacePopoverControls();
    renderWorkspaceList();
    try {
      const res = await api.createWorkspace({
        name,
        parentDir: parentDir || undefined,
        activate: true,
      });
      wsDraft.name = '';
      applyWorkspaceState(res, { notify: true });
      closeWorkspacePopover();
      sidebar?.setView?.('explorer');
    } catch (err) {
      showToast(`创建项目失败：${err.message}`, 'error');
    } finally {
      workspaceBusy = false;
      if (workspacePopoverEl) {
        syncWorkspacePopoverControls();
        renderWorkspaceList();
        positionWorkspacePopover();
      }
    }
  }

  async function submitOpenWorkspace() {
    if (workspaceBusy) return;
    const rawPath = wsRefs?.openInput?.value ?? wsDraft.openPath;
    wsDraft.openPath = rawPath;
    const targetPath = rawPath.trim();
    if (!targetPath) {
      showToast('请输入或选择文件夹路径', 'error');
      wsRefs?.openInput?.focus();
      return;
    }
    workspaceBusy = true;
    syncWorkspacePopoverControls();
    renderWorkspaceList();
    try {
      const res = await api.openWorkspace({ path: targetPath, activate: true });
      wsDraft.openPath = '';
      applyWorkspaceState(res, { notify: true });
      closeWorkspacePopover();
      sidebar?.setView?.('explorer');
    } catch (err) {
      showToast(`打开文件夹失败：${err.message}`, 'error');
    } finally {
      workspaceBusy = false;
      if (workspacePopoverEl) {
        syncWorkspacePopoverControls();
        renderWorkspaceList();
        positionWorkspacePopover();
      }
    }
  }

  function mountWorkspacePopoverDOM() {
    if (!workspacePopoverEl) return;
    while (workspacePopoverEl.firstChild) {
      workspacePopoverEl.removeChild(workspacePopoverEl.firstChild);
    }

    const header = document.createElement('div');
    header.className = 'model-popover-head-row';
    const title = document.createElement('div');
    title.className = 'model-popover-title';
    title.textContent = '项目空间';
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'model-cfg-toggle-btn';
    refreshBtn.textContent = '刷新';
    refreshBtn.addEventListener('click', async () => {
      try {
        const fresh = await api.listWorkspaces();
        applyWorkspaceState(fresh);
        if (workspacePopoverEl) {
          syncWorkspacePopoverControls();
          renderWorkspaceList();
          positionWorkspacePopover();
        }
      } catch (err) {
        showToast(`刷新项目空间失败：${err.message}`, 'error');
      }
    });
    header.append(title, refreshBtn);
    workspacePopoverEl.appendChild(header);

    // 1. Saved workspaces list
    const listSection = document.createElement('div');
    listSection.className = 'model-popover-section';
    const listEl = document.createElement('div');
    listEl.className = 'workspace-list';
    listSection.appendChild(listEl);
    workspacePopoverEl.appendChild(listSection);

    const canPickFolder = typeof window.desktopAPI?.pickFolder === 'function';

    // 2. Create new workspace form
    const createForm = document.createElement('div');
    createForm.className = 'workspace-form';
    const createTitle = document.createElement('div');
    createTitle.className = 'model-popover-title';
    createTitle.textContent = '新建项目空间';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'workspace-input';
    nameInput.placeholder = '项目名称（例如：my-project）';
    nameInput.value = wsDraft.name;
    nameInput.addEventListener('input', () => { wsDraft.name = nameInput.value; });
    nameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        submitCreateWorkspace();
      }
    });

    const parentRow = document.createElement('div');
    parentRow.className = 'workspace-path-row';
    const parentInput = document.createElement('input');
    parentInput.type = 'text';
    parentInput.className = 'workspace-input';
    parentInput.placeholder = '父目录绝对路径';
    parentInput.value = wsDraft.parentDir || workspaceState?.defaultParentDir || '';
    parentInput.addEventListener('input', () => { wsDraft.parentDir = parentInput.value; });
    parentRow.appendChild(parentInput);

    let browseParentBtn = null;
    if (canPickFolder) {
      browseParentBtn = document.createElement('button');
      browseParentBtn.type = 'button';
      browseParentBtn.className = 'model-cfg-toggle-btn';
      browseParentBtn.textContent = '浏览';
      browseParentBtn.addEventListener('click', () => {
        pickFolderInto('parentDir', () => wsRefs?.parentInput);
      });
      parentRow.appendChild(browseParentBtn);
    }

    const createActions = document.createElement('div');
    createActions.className = 'model-conn-actions';
    const createBtn = document.createElement('button');
    createBtn.type = 'button';
    createBtn.className = 'model-cfg-toggle-btn model-apply-btn is-primary';
    createBtn.textContent = '创建并切换';
    createBtn.addEventListener('click', submitCreateWorkspace);
    createActions.appendChild(createBtn);
    createForm.append(createTitle, nameInput, parentRow, createActions);
    workspacePopoverEl.appendChild(createForm);

    // 3. Open existing folder form
    const openForm = document.createElement('div');
    openForm.className = 'workspace-form';
    const openTitle = document.createElement('div');
    openTitle.className = 'model-popover-title';
    openTitle.textContent = '打开已有文件夹';

    const openRow = document.createElement('div');
    openRow.className = 'workspace-path-row';
    const openInput = document.createElement('input');
    openInput.type = 'text';
    openInput.className = 'workspace-input';
    openInput.placeholder = '输入文件夹绝对路径';
    openInput.value = wsDraft.openPath;
    openInput.addEventListener('input', () => { wsDraft.openPath = openInput.value; });
    openInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        submitOpenWorkspace();
      }
    });
    openRow.appendChild(openInput);

    let browseOpenBtn = null;
    if (canPickFolder) {
      browseOpenBtn = document.createElement('button');
      browseOpenBtn.type = 'button';
      browseOpenBtn.className = 'model-cfg-toggle-btn';
      browseOpenBtn.textContent = '浏览';
      browseOpenBtn.addEventListener('click', () => {
        pickFolderInto('openPath', () => wsRefs?.openInput);
      });
      openRow.appendChild(browseOpenBtn);
    }

    const openActions = document.createElement('div');
    openActions.className = 'model-conn-actions';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'model-cfg-toggle-btn';
    openBtn.textContent = '打开并切换';
    openBtn.addEventListener('click', submitOpenWorkspace);
    openActions.appendChild(openBtn);
    openForm.append(openTitle, openRow, openActions);
    workspacePopoverEl.appendChild(openForm);

    const note = document.createElement('p');
    note.className = 'workspace-note';
    note.textContent = '切换仅变更文件浏览器、搜索、Git、终端与工具根目录；历史会话、长期记忆、模型配置与 CS2 素材保留在本体工作区。';
    workspacePopoverEl.appendChild(note);

    wsRefs = {
      refreshBtn,
      listEl,
      nameInput,
      parentInput,
      browseParentBtn,
      createBtn,
      openInput,
      browseOpenBtn,
      openBtn,
    };

    syncWorkspacePopoverControls();
    renderWorkspaceList();
  }

  async function openWorkspacePopover(anchorEl = workspacePathBtn) {
    closeModelPopover();
    const nextAnchor = anchorEl || workspacePathBtn;
    if (workspaceAnchorEl && workspaceAnchorEl !== nextAnchor) {
      setWorkspaceAnchorExpanded(workspaceAnchorEl, false);
    }
    workspaceAnchorEl = nextAnchor;
    if (workspacePopoverEl) {
      syncWorkspacePopoverControls();
      renderWorkspaceList();
      positionWorkspacePopover();
      setWorkspaceAnchorExpanded(workspaceAnchorEl, true);
      return;
    }
    workspacePopoverEl = document.createElement('div');
    workspacePopoverEl.className = 'workspace-popover';
    workspacePopoverEl.setAttribute('role', 'dialog');
    workspacePopoverEl.setAttribute('aria-label', '项目空间管理');
    mountWorkspacePopoverDOM();
    document.body.appendChild(workspacePopoverEl);
    positionWorkspacePopover();
    setWorkspaceAnchorExpanded(workspaceAnchorEl, true);

    document.addEventListener('pointerdown', handleWorkspaceOutsideClick, true);
    window.addEventListener('resize', positionWorkspacePopover);

    try {
      const fresh = await api.listWorkspaces();
      applyWorkspaceState(fresh);
      if (workspacePopoverEl) {
        syncWorkspacePopoverControls();
        renderWorkspaceList();
        positionWorkspacePopover();
      }
    } catch (err) {
      showToast(`读取项目空间失败：${err.message}`, 'error');
    }
  }

  workspacePathBtn?.setAttribute('aria-haspopup', 'dialog');
  workspacePathBtn?.setAttribute('aria-expanded', 'false');
  workspacePathBtn?.addEventListener('click', () => {
    if (workspacePopoverEl) closeWorkspacePopover();
    else openWorkspacePopover(workspacePathBtn);
  });

  newProjectBtn?.setAttribute('aria-haspopup', 'dialog');
  newProjectBtn?.setAttribute('aria-expanded', 'false');
  newProjectBtn?.addEventListener('click', () => {
    if (workspacePopoverEl && workspaceAnchorEl === newProjectBtn) closeWorkspacePopover();
    else openWorkspacePopover(newProjectBtn);
  });

  // Live Model, Endpoint & 7-step Thinking Intensity Popover (anchored to #model-pill)
  const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  let modelPopoverEl = null;
  let modelConfigOpen = false;
  let modelMeta = {
    hasApiKey: false,
    apiKeyMasked: '',
    activeProfileId: null,
    profiles: [],
  };
  let remoteModels = [];
  let modelTestStatus = null; // { ok: boolean, text: string } | null
  let modelTestBusy = false;
  let draftConn = { name: '', baseUrl: '', model: '', apiKey: '', useCurrentKey: false };

  function updateModelPillDisplay() {
    const health = getState('health') || {};
    const model = health.model || 'model';
    const level = getState('thinkingLevel') || 'off';
    if (modelPillLabel) {
      modelPillLabel.textContent = level && level !== 'off' ? `${model} · ${level}` : model;
    }
    if (modelPill) {
      const parts = [model];
      if (level && level !== 'off') parts.push(`thinking: ${level}`);
      if (health.baseUrl) parts.push(health.baseUrl);
      modelPill.title = parts.join(' · ');
    }
  }

  function closeModelPopover() {
    if (!modelPopoverEl) return;
    modelPopoverEl.remove();
    modelPopoverEl = null;
    if (modelPill) modelPill.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', handlePopoverOutsideClick, true);
    window.removeEventListener('resize', positionModelPopover);
  }

  function handlePopoverOutsideClick(event) {
    if (!modelPopoverEl) return;
    const target = event.target;
    if (modelPopoverEl.contains(target) || modelPill?.contains(target)) return;
    closeModelPopover();
  }

  function positionModelPopover() {
    if (!modelPopoverEl || !modelPill) return;
    const rect = modelPill.getBoundingClientRect();
    const popWidth = Math.min(388, window.innerWidth - 24);
    const left = clamp(rect.left, 12, Math.max(12, window.innerWidth - popWidth - 12));
    const popHeight = modelPopoverEl.offsetHeight || 280;
    const spaceAbove = rect.top - 12;
    const top = spaceAbove >= popHeight
      ? rect.top - popHeight - 8
      : Math.max(12, Math.min(rect.top - popHeight - 8, window.innerHeight - popHeight - 12));
    modelPopoverEl.style.left = `${Math.round(left)}px`;
    modelPopoverEl.style.top = `${Math.round(Math.max(12, top))}px`;
  }

  function applyModelsPayload(data) {
    if (!data || typeof data !== 'object') return;
    const health = getState('health') || {};
    const nextPatch = {};
    if (Array.isArray(data.availableModels)) {
      nextPatch.availableModels = data.availableModels;
    }
    if (typeof data.thinkingLevel === 'string' && data.thinkingLevel) {
      nextPatch.thinkingLevel = data.thinkingLevel;
    }
    if (typeof data.hasApiKey === 'boolean') modelMeta.hasApiKey = data.hasApiKey;
    if (typeof data.apiKeyMasked === 'string') modelMeta.apiKeyMasked = data.apiKeyMasked;
    if (data.activeProfileId !== undefined) modelMeta.activeProfileId = data.activeProfileId || null;
    if (Array.isArray(data.profiles)) modelMeta.profiles = data.profiles;
    const nextContextWindowTokens = data.contextWindowTokens ?? data.modelMeta?.contextWindowTokens;
    const hasNextCtx = nextContextWindowTokens !== undefined && nextContextWindowTokens !== null;
    if (typeof data.model === 'string' && data.model) {
      nextPatch.health = {
        ...health,
        model: data.model,
        ...(data.baseUrl ? { baseUrl: data.baseUrl } : {}),
        ...(hasNextCtx ? { contextWindowTokens: nextContextWindowTokens } : {}),
        ...(data.modelMeta ? { modelMeta: data.modelMeta } : {}),
      };
    } else if (hasNextCtx || data.modelMeta) {
      nextPatch.health = {
        ...health,
        ...(hasNextCtx ? { contextWindowTokens: nextContextWindowTokens } : {}),
        ...(data.modelMeta ? { modelMeta: data.modelMeta } : {}),
      };
    }
    if (Object.keys(nextPatch).length > 0) {
      setState(nextPatch);
    }
  }

  function safeUrlOrigin(raw) {
    try {
      return new URL(String(raw || '')).origin.toLowerCase();
    } catch {
      return '';
    }
  }

  function syncDraftFromCurrent() {
    const health = getState('health') || {};
    draftConn.baseUrl = health.baseUrl || '';
    draftConn.model = health.model || '';
    draftConn.apiKey = '';
    draftConn.name = '';
    draftConn.useCurrentKey = false;
  }

  async function saveModelSettings(patch) {
    try {
      const updated = await api.updateModels(patch);
      applyModelsPayload(updated);
      if (patch.baseUrl !== undefined) {
        draftConn.baseUrl = updated?.baseUrl || draftConn.baseUrl;
        draftConn.apiKey = '';
      }
      if (modelPopoverEl) renderModelPopoverContent();
      const summary = patch.baseUrl
        ? `已切换连接：${updated?.model || patch.model || ''} @ ${updated?.baseUrl || patch.baseUrl}`
        : patch.model
          ? `已切换模型：${updated?.model || patch.model}`
          : `思考强度已设为：${updated?.thinkingLevel || patch.thinkingLevel}`;
      showToast(summary, 'success', 2000);
    } catch (err) {
      showToast(`更新模型设置失败：${err.message}`, 'error');
    }
  }

  async function handleSaveModelProfile() {
    const baseUrl = draftConn.baseUrl.trim();
    const model = draftConn.model.trim();
    if (!baseUrl || !model) {
      showToast('请填写 Base URL 和模型 ID', 'warning');
      return;
    }
    try {
      const updated = await api.saveModelProfile({
        name: draftConn.name.trim() || undefined,
        baseUrl,
        model,
        ...(draftConn.apiKey.trim() ? { apiKey: draftConn.apiKey.trim() } : {}),
        ...(draftConn.useCurrentKey ? { useCurrentKey: true } : {}),
        activate: true,
      });
      applyModelsPayload(updated);
      draftConn.apiKey = '';
      draftConn.name = '';
      draftConn.useCurrentKey = false;
      modelTestStatus = { ok: true, text: `已保存并切换至 ${updated?.model || model}` };
      if (modelPopoverEl) {
        renderModelPopoverContent();
        positionModelPopover();
      }
      showToast(`已保存并切换：${updated?.model || model}`, 'success', 2200);
    } catch (err) {
      modelTestStatus = { ok: false, text: err.message || '保存失败' };
      showToast(`保存连接失败：${err.message}`, 'error');
      if (modelPopoverEl) renderModelPopoverContent();
    }
  }

  async function handleActivateProfile(profileId) {
    try {
      const updated = await api.activateModelProfile(profileId);
      applyModelsPayload(updated);
      syncDraftFromCurrent();
      remoteModels = [];
      modelTestStatus = null;
      if (modelPopoverEl) {
        renderModelPopoverContent();
        positionModelPopover();
      }
      showToast(`已切换连接：${updated?.model || ''}`, 'success', 1800);
    } catch (err) {
      showToast(`切换连接失败：${err.message}`, 'error');
    }
  }

  async function handleDeleteProfile(profileId) {
    try {
      const updated = await api.deleteModelProfile(profileId);
      applyModelsPayload(updated);
      if (modelPopoverEl) {
        renderModelPopoverContent();
        positionModelPopover();
      }
      showToast('已删除连接配置', 'info', 1500);
    } catch (err) {
      showToast(`删除失败：${err.message}`, 'error');
    }
  }

  async function handleTestConnection() {
    if (modelTestBusy) return;
    const baseUrl = draftConn.baseUrl.trim();
    if (!baseUrl) {
      showToast('请先填写 Base URL', 'warning');
      return;
    }
    modelTestBusy = true;
    modelTestStatus = { ok: true, text: '正在测试连接并拉取模型列表…' };
    if (modelPopoverEl) renderModelPopoverContent();
    try {
      const res = await api.testModelConnection({
        baseUrl,
        ...(draftConn.apiKey.trim() ? { apiKey: draftConn.apiKey.trim() } : {}),
        ...(draftConn.useCurrentKey ? { useCurrentKey: true } : {}),
      });
      if (res?.ok) {
        remoteModels = Array.isArray(res.models) ? res.models : [];
        modelTestStatus = {
          ok: true,
          text: `连接成功 (${res.latencyMs}ms)，发现 ${remoteModels.length} 个模型`,
        };
        if (remoteModels.length > 0 && !draftConn.model.trim()) {
          draftConn.model = remoteModels[0];
        }
      } else {
        remoteModels = [];
        modelTestStatus = {
          ok: false,
          text: `连接失败：${res?.error || `HTTP ${res?.status || 0}`}`,
        };
      }
    } catch (err) {
      remoteModels = [];
      modelTestStatus = { ok: false, text: `测试失败：${err.message}` };
    } finally {
      modelTestBusy = false;
      if (modelPopoverEl) {
        renderModelPopoverContent();
        positionModelPopover();
      }
    }
  }

  function renderModelPopoverContent() {
    if (!modelPopoverEl) return;
    modelPopoverEl.textContent = '';

    const health = getState('health') || {};
    const currentModel = health.model || '';
    const currentBaseUrl = health.baseUrl || '';
    const available = Array.isArray(getState('availableModels')) ? getState('availableModels') : [];
    const models = [...new Set([currentModel, ...available].filter(Boolean))];
    const currentThinking = getState('thinkingLevel') || 'off';

    // Section 1: Saved Provider Profiles (if any)
    if (Array.isArray(modelMeta.profiles) && modelMeta.profiles.length > 0) {
      const profSection = document.createElement('div');
      profSection.className = 'model-popover-section';

      const profTitle = document.createElement('div');
      profTitle.className = 'model-popover-title';
      profTitle.textContent = '已保存连接 / PROFILES';
      profSection.appendChild(profTitle);

      const profList = document.createElement('div');
      profList.className = 'model-profiles-list';
      for (const prof of modelMeta.profiles) {
        const row = document.createElement('div');
        row.className = prof.id === modelMeta.activeProfileId ? 'model-profile-row is-active' : 'model-profile-row';

        const pickBtn = document.createElement('button');
        pickBtn.type = 'button';
        pickBtn.className = 'model-profile-pick';
        pickBtn.title = `${prof.baseUrl} · ${prof.model}`;
        const nameEl = document.createElement('span');
        nameEl.className = 'model-profile-name';
        nameEl.textContent = prof.name || prof.model;
        const metaEl = document.createElement('span');
        metaEl.className = 'model-profile-meta';
        let host = prof.baseUrl;
        try { host = new URL(prof.baseUrl).host; } catch { /* ignore */ }
        metaEl.textContent = `${prof.model} · ${host}`;
        pickBtn.append(nameEl, metaEl);
        pickBtn.addEventListener('click', () => handleActivateProfile(prof.id));

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'model-profile-del';
        delBtn.textContent = '×';
        delBtn.title = '删除配置';
        delBtn.setAttribute('aria-label', `删除配置 ${prof.name}`);
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          handleDeleteProfile(prof.id);
        });

        row.append(pickBtn, delBtn);
        profList.appendChild(row);
      }
      profSection.appendChild(profList);
      modelPopoverEl.appendChild(profSection);
    }

    // Section 2: Quick model selector + custom model input
    const modelSection = document.createElement('div');
    modelSection.className = 'model-popover-section';

    const headRow = document.createElement('div');
    headRow.className = 'model-popover-head-row';
    const modelTitle = document.createElement('div');
    modelTitle.className = 'model-popover-title';
    modelTitle.textContent = '模型 / MODEL';
    const cfgToggleBtn = document.createElement('button');
    cfgToggleBtn.type = 'button';
    cfgToggleBtn.className = 'model-cfg-toggle-btn';
    cfgToggleBtn.textContent = modelConfigOpen ? '收起端点配置' : '配置 URL / 模型';
    cfgToggleBtn.addEventListener('click', () => {
      modelConfigOpen = !modelConfigOpen;
      if (modelConfigOpen && !draftConn.baseUrl) syncDraftFromCurrent();
      renderModelPopoverContent();
      positionModelPopover();
    });
    headRow.append(modelTitle, cfgToggleBtn);
    modelSection.appendChild(headRow);

    if (currentBaseUrl) {
      const endpointBadge = document.createElement('div');
      endpointBadge.className = 'model-endpoint-badge';
      endpointBadge.textContent = `${currentBaseUrl}${modelMeta.hasApiKey ? ` · Key ${modelMeta.apiKeyMasked}` : ' · 无 Key'}`;
      endpointBadge.title = currentBaseUrl;
      modelSection.appendChild(endpointBadge);
    }

    const modelList = document.createElement('div');
    modelList.className = 'model-list';
    for (const modelName of models) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = modelName === currentModel ? 'model-option is-active' : 'model-option';
      btn.textContent = modelName;
      btn.addEventListener('click', () => {
        if (modelName === currentModel) {
          closeModelPopover();
          return;
        }
        saveModelSettings({ model: modelName });
      });
      modelList.appendChild(btn);
    }
    modelSection.appendChild(modelList);

    const customForm = document.createElement('form');
    customForm.className = 'model-custom-row';
    const customInput = document.createElement('input');
    customInput.type = 'text';
    customInput.className = 'model-custom-input';
    customInput.placeholder = '输入自定义模型 ID…';
    customInput.value = currentModel;
    customInput.setAttribute('aria-label', '自定义模型 ID');

    const applyBtn = document.createElement('button');
    applyBtn.type = 'submit';
    applyBtn.className = 'model-apply-btn';
    applyBtn.textContent = '应用';

    customForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const nextModel = customInput.value.trim();
      if (!nextModel) return;
      saveModelSettings({ model: nextModel });
    });

    customForm.append(customInput, applyBtn);
    modelSection.appendChild(customForm);
    modelPopoverEl.appendChild(modelSection);

    // Section 3: Collapsible Base URL + Model + API Key Configuration
    if (modelConfigOpen) {
      const connSection = document.createElement('form');
      connSection.className = 'model-popover-section model-conn-form';

      const connTitle = document.createElement('div');
      connTitle.className = 'model-popover-title';
      connTitle.textContent = '连接端点配置 / ENDPOINT';
      connSection.appendChild(connTitle);

      const urlInput = document.createElement('input');
      urlInput.type = 'text';
      urlInput.className = 'model-custom-input';
      urlInput.placeholder = 'Base URL，如 https://api.openai.com/v1 或 http://127.0.0.1:11434/v1';
      urlInput.value = draftConn.baseUrl;
      urlInput.setAttribute('aria-label', 'Base URL');
      urlInput.addEventListener('input', () => {
        draftConn.baseUrl = urlInput.value;
        const diffOrigin = safeUrlOrigin(draftConn.baseUrl) && safeUrlOrigin(draftConn.baseUrl) !== safeUrlOrigin(currentBaseUrl);
        useKeyLabel.hidden = !(diffOrigin && modelMeta.hasApiKey);
      });

      const modelIdInput = document.createElement('input');
      modelIdInput.type = 'text';
      modelIdInput.className = 'model-custom-input';
      modelIdInput.placeholder = '对应模型 ID，如 gpt-4o / deepseek-chat / qwen2.5:14b';
      modelIdInput.value = draftConn.model;
      modelIdInput.setAttribute('aria-label', '配置模型 ID');
      modelIdInput.addEventListener('input', () => { draftConn.model = modelIdInput.value; });

      const keyInput = document.createElement('input');
      keyInput.type = 'password';
      keyInput.className = 'model-custom-input';
      keyInput.autocomplete = 'off';
      keyInput.placeholder = modelMeta.hasApiKey
        ? `API Key（同域名留空保留 ${modelMeta.apiKeyMasked}）`
        : 'API Key（本地回环可留空）';
      keyInput.value = draftConn.apiKey;
      keyInput.setAttribute('aria-label', 'API Key');
      keyInput.addEventListener('input', () => { draftConn.apiKey = keyInput.value; });

      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'model-custom-input';
      nameInput.placeholder = '配置备注名（可选，如 公司中转 / 本地 Ollama）';
      nameInput.value = draftConn.name;
      nameInput.setAttribute('aria-label', '配置备注名');
      nameInput.addEventListener('input', () => { draftConn.name = nameInput.value; });

      const useKeyLabel = document.createElement('label');
      useKeyLabel.className = 'model-use-key-row';
      const diffOriginNow = safeUrlOrigin(draftConn.baseUrl) && safeUrlOrigin(draftConn.baseUrl) !== safeUrlOrigin(currentBaseUrl);
      useKeyLabel.hidden = !(diffOriginNow && modelMeta.hasApiKey);
      const useKeyCheck = document.createElement('input');
      useKeyCheck.type = 'checkbox';
      useKeyCheck.checked = draftConn.useCurrentKey;
      useKeyCheck.addEventListener('change', () => { draftConn.useCurrentKey = useKeyCheck.checked; });
      const useKeySpan = document.createElement('span');
      useKeySpan.textContent = `跨域名沿用当前 Key (${modelMeta.apiKeyMasked})`;
      useKeyLabel.append(useKeyCheck, useKeySpan);

      const actionRow = document.createElement('div');
      actionRow.className = 'model-conn-actions';
      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'model-apply-btn';
      testBtn.disabled = modelTestBusy;
      testBtn.textContent = modelTestBusy ? '测试中…' : '测试并拉取模型';
      testBtn.addEventListener('click', handleTestConnection);

      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'model-apply-btn is-primary';
      saveBtn.textContent = '保存并切换';
      actionRow.append(testBtn, saveBtn);

      connSection.addEventListener('submit', (event) => {
        event.preventDefault();
        handleSaveModelProfile();
      });

      connSection.append(urlInput, modelIdInput, keyInput, nameInput, useKeyLabel, actionRow);

      if (modelTestStatus) {
        const statusEl = document.createElement('div');
        statusEl.className = modelTestStatus.ok ? 'model-test-status is-ok' : 'model-test-status is-error';
        statusEl.textContent = modelTestStatus.text;
        connSection.appendChild(statusEl);
      }

      if (remoteModels.length > 0) {
        const chipsWrap = document.createElement('div');
        chipsWrap.className = 'model-remote-chips';
        for (const rm of remoteModels.slice(0, 30)) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = rm === draftConn.model ? 'model-remote-chip is-active' : 'model-remote-chip';
          chip.textContent = rm;
          chip.addEventListener('click', () => {
            draftConn.model = rm;
            modelIdInput.value = rm;
            chipsWrap.querySelectorAll('.model-remote-chip').forEach((c) => {
              c.classList.toggle('is-active', c.textContent === rm);
            });
          });
          chipsWrap.appendChild(chip);
        }
        connSection.appendChild(chipsWrap);
      }

      modelPopoverEl.appendChild(connSection);
    }

    // Section 4: 7-step Thinking Intensity
    const thinkSection = document.createElement('div');
    thinkSection.className = 'model-popover-section';

    const thinkTitle = document.createElement('div');
    thinkTitle.className = 'model-popover-title';
    thinkTitle.textContent = '思考强度 / THINKING';
    thinkSection.appendChild(thinkTitle);

    const grid = document.createElement('div');
    grid.className = 'thinking-levels';
    for (const level of THINKING_LEVELS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.level = level;
      btn.className = level === currentThinking ? 'thinking-level-btn is-active' : 'thinking-level-btn';
      btn.setAttribute('aria-pressed', level === currentThinking ? 'true' : 'false');

      const dot = document.createElement('span');
      dot.className = `thinking-dot level-${level}`;
      dot.setAttribute('aria-hidden', 'true');

      const label = document.createElement('span');
      label.textContent = level;

      btn.append(dot, label);
      btn.addEventListener('click', () => {
        saveModelSettings({ thinkingLevel: level });
      });
      grid.appendChild(btn);
    }
    thinkSection.appendChild(grid);

    modelPopoverEl.appendChild(thinkSection);
  }

  async function openModelPopover({ expandConfig = false } = {}) {
    closeWorkspacePopover();
    if (expandConfig) {
      modelConfigOpen = true;
      syncDraftFromCurrent();
    }
    if (modelPopoverEl) {
      renderModelPopoverContent();
      positionModelPopover();
      return;
    }
    modelPopoverEl = document.createElement('div');
    modelPopoverEl.className = 'model-popover';
    modelPopoverEl.setAttribute('role', 'dialog');
    modelPopoverEl.setAttribute('aria-label', '模型与端点设置');
    renderModelPopoverContent();
    document.body.appendChild(modelPopoverEl);
    positionModelPopover();
    if (modelPill) modelPill.setAttribute('aria-expanded', 'true');

    document.addEventListener('pointerdown', handlePopoverOutsideClick, true);
    window.addEventListener('resize', positionModelPopover);

    try {
      const fresh = await api.getModels();
      applyModelsPayload(fresh);
      if (expandConfig && !draftConn.baseUrl) syncDraftFromCurrent();
      if (modelPopoverEl) {
        renderModelPopoverContent();
        positionModelPopover();
      }
    } catch {
      // Keep cached store values if request fails.
    }
  }

  modelPill?.setAttribute('aria-haspopup', 'dialog');
  modelPill?.setAttribute('aria-expanded', 'false');
  modelPill?.addEventListener('click', () => {
    if (modelPopoverEl) closeModelPopover();
    else openModelPopover();
  });

  compactBtn?.addEventListener('click', () => {
    handleCompactSession();
  });

  resetBtn?.addEventListener('click', () => {
    handleClearSession();
  });

  // 5. Reactive store bindings for shell chrome
  subscribe('theme', (nextTheme) => {
    applyTheme(nextTheme);
  });

  subscribe('leftOpen', (isOpen) => {
    writeStorage(STORAGE_KEYS.leftOpen, Boolean(isOpen));
    if (toggleLeftBtn) {
      toggleLeftBtn.hidden = Boolean(isOpen);
    }
  });

  subscribe('rightOpen', (isOpen) => {
    writeStorage(STORAGE_KEYS.rightOpen, Boolean(isOpen));
    syncInspectorVisibility(Boolean(isOpen));
  });

  subscribe('rightTab', (tab) => {
    if (tab) writeStorage(STORAGE_KEYS.rightTab, tab);
  });

  subscribe('sessionTitle', (title) => {
    const label = String(title || '新对话');
    if (titleEl) titleEl.textContent = label;
    document.title = label && label !== '新对话'
      ? `${label} — Q`
      : 'Q';
  });

  subscribe('git', () => {
    refreshWelcomeIfEmpty();
  });

  subscribe('history', () => {
    updateContextUsageBar();
  });

  subscribe('stats', () => {
    updateContextUsageBar();
  });

  subscribe('health', (health) => {
    updateModelPillDisplay();
    updateWorkspacePathDisplay(health);
    updateContextUsageBar();
    if (health) {
      composer?.updateRuntimeInfo?.(health, { sessionMode: getState('sessionMode') });
      refreshWelcomeIfEmpty();
    }
  });

  subscribe('sessionMode', (mode) => {
    if (mode === 'chat') {
      closePermissionPopover();
      closeAgentModal();
    }
    const health = getState('health');
    updateWorkspacePathDisplay(health);
    updateAgentControlsVisibility();
    if (health) {
      composer?.updateRuntimeInfo?.(health, { sessionMode: mode });
      refreshWelcomeIfEmpty();
    }
  });

  subscribe('permissionMode', () => {
    updatePermissionChip();
  });

  subscribe('workMode', () => {
    updateWorkModeChip();
  });

  subscribe('backgroundProcesses', () => {
    updateTasksChip();
  });

  subscribe('cdpStatus', () => {
    updateCdpChip();
  });

  subscribe('sessionTodos', (items) => {
    renderTodoStrip(items);
  });

  subscribe('thinkingLevel', () => {
    updateModelPillDisplay();
  });

  // Apply initial dock visibility cleanly
  if (toggleLeftBtn) toggleLeftBtn.hidden = Boolean(initialLeftOpen);
  updateWorkspacePathDisplay(getState('health'));
  updateAgentControlsVisibility();
  updatePermissionChip();
  updateWorkModeChip();
  updateTasksChip();
  updateCdpChip();
  renderTodoStrip(getState('sessionTodos'));
  updateContextUsageBar();
  syncInspectorVisibility(initialRightOpen);
  inspector.setTab(initialRightTab);

  // 6. Global keyboard shortcuts
  document.addEventListener('keydown', (event) => {
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();

    if (event.key === 'Escape') {
      if (event.isComposing) return;
      const lightboxOverlay = document.getElementById('lightbox-overlay');
      if (lightboxOverlay && !lightboxOverlay.hidden) {
        event.preventDefault();
        chat?.closeLightbox?.();
      } else if (activeAgentModal) {
        event.preventDefault();
        closeAgentModal();
      } else if (permissionPopoverEl) {
        event.preventDefault();
        closePermissionPopover();
      } else if (workspacePopoverEl) {
        event.preventDefault();
        closeWorkspacePopover();
      } else if (modelPopoverEl) {
        event.preventDefault();
        closeModelPopover();
      } else if (getState('paletteOpen')) {
        event.preventDefault();
        overlays.closePalette();
      } else if (getState('settingsOpen')) {
        event.preventDefault();
        overlays.closeSettings();
      }
      return;
    }

    if (!mod || event.altKey) return;

    if (key === 'k' && !event.shiftKey) {
      event.preventDefault();
      overlays.togglePalette();
    } else if (key === 'n' && !event.shiftKey) {
      event.preventDefault();
      handleNewSession();
    } else if (key === 'b' && !event.shiftKey) {
      event.preventDefault();
      setState((prev) => ({ leftOpen: !prev.leftOpen }));
    } else if (key === 'j' && !event.shiftKey) {
      event.preventDefault();
      terminal.toggle();
    } else if (key === 'i' && !event.shiftKey) {
      event.preventDefault();
      setState((prev) => ({ rightOpen: !prev.rightOpen }));
    }
  });

  // 7. Parallel boot fetch
  (async () => {
    const bootLoadSeq = loadSessionSeq;
    const sessionId = getState('sessionId');
    composer?.setStatus('正在连接工作台…');

    const [
      healthRes,
      modelsRes,
      toolsRes,
      sessionsRes,
      gitRes,
      skillsRes,
      contextRes,
      historyRes,
      treeRes,
      statsRes,
      permRes,
      workRes,
      procRes,
      mcpRes,
      workspacesRes,
      cdpRes,
    ] = await Promise.allSettled([
      api.getHealth(),
      api.getModels(),
      api.getTools(),
      api.listSessions(),
      api.getGitOverview(),
      api.getWorkspaceSkills(),
      api.getWorkspaceContext(),
      api.getHistory(sessionId),
      api.getTree(sessionId),
      api.getSessionStats(sessionId),
      api.getPermissions(),
      api.getWorkMode(sessionId),
      api.listProcesses(),
      api.listMcpServers(),
      api.listWorkspaces(),
      api.getCdpStatus(),
    ]);

    const patch = {};

    if (healthRes.status === 'fulfilled' && healthRes.value) {
      patch.health = healthRes.value;
    }

    if (modelsRes.status === 'fulfilled' && modelsRes.value) {
      const m = modelsRes.value;
      if (Array.isArray(m.availableModels)) patch.availableModels = m.availableModels;
      if (typeof m.thinkingLevel === 'string' && m.thinkingLevel) patch.thinkingLevel = m.thinkingLevel;
      if (typeof m.model === 'string' && m.model) {
        patch.health = {
          ...(patch.health || getState('health') || {}),
          model: m.model,
          ...(m.baseUrl ? { baseUrl: m.baseUrl } : {}),
        };
      }
    }

    if (toolsRes.status === 'fulfilled') {
      const { tools, enabledPacks } = normalizeToolsPayload(toolsRes.value);
      patch.tools = tools;
      patch.enabledPacks = enabledPacks;
    }

    const sessions = sessionsRes.status === 'fulfilled'
      ? normalizeSessionsPayload(sessionsRes.value)
      : [];
    if (sessionsRes.status === 'fulfilled') {
      patch.sessions = sessions;
    }

    if (gitRes.status === 'fulfilled' && gitRes.value) {
      patch.git = gitRes.value;
    }

    if (skillsRes.status === 'fulfilled') {
      patch.skills = normalizeSkillsPayload(skillsRes.value);
    }

    if (contextRes.status === 'fulfilled') {
      patch.contextFiles = normalizeContextPayload(contextRes.value);
    }

    const historyPayload = historyRes.status === 'fulfilled' ? historyRes.value : null;
    const history = Array.isArray(historyPayload?.history)
      ? historyPayload.history
      : Array.isArray(historyPayload)
        ? historyPayload
        : [];
    const hasPersistedSession = sessions.some((s) => s && (s.sessionId || s.id) === sessionId);
    const sessionMeta = (!hasPersistedSession && history.length === 0)
      ? { mode: 'chat', workspaceId: null, workspaceName: '聊天' }
      : extractSessionMeta(historyPayload, sessions, sessionId);
    patch.history = history;
    patch.sessionMode = sessionMeta.mode;
    patch.sessionWorkspaceId = sessionMeta.workspaceId;
    patch.sessionWorkspaceName = sessionMeta.workspaceName;

    if (treeRes.status === 'fulfilled' && treeRes.value) {
      patch.tree = treeRes.value;
      patch.leafId = treeRes.value.leafId || null;
    }

    if (statsRes.status === 'fulfilled' && statsRes.value) {
      patch.stats = statsRes.value;
    }

    if (permRes.status === 'fulfilled' && permRes.value?.mode) {
      patch.permissionMode = permRes.value.mode;
    }

    if (workRes.status === 'fulfilled' && workRes.value) {
      patch.workMode = workRes.value.workMode || 'build';
      patch.sessionTodos = Array.isArray(workRes.value.todos) ? workRes.value.todos : [];
    }

    if (procRes.status === 'fulfilled' && Array.isArray(procRes.value?.processes)) {
      patch.backgroundProcesses = procRes.value.processes;
    }

    if (mcpRes.status === 'fulfilled' && Array.isArray(mcpRes.value?.servers)) {
      patch.mcpServers = mcpRes.value.servers;
    }

    if (workspacesRes.status === 'fulfilled' && Array.isArray(workspacesRes.value?.workspaces)) {
      workspaceState = workspacesRes.value;
      if (!wsDraft.parentDir && workspacesRes.value.defaultParentDir) {
        wsDraft.parentDir = workspacesRes.value.defaultParentDir;
      }
    }

    if (cdpRes.status === 'fulfilled' && cdpRes.value) {
      patch.cdpStatus = normalizeCdpStatus(cdpRes.value);
    }

    patch.sessionTitle = inferSessionTitle(history, sessions, sessionId);
    setState(patch);

    if (history.length > 0) {
      chat.renderHistory(history);
    } else {
      chat.renderWelcome(getWelcomeMeta());
    }
    if (bootLoadSeq === loadSessionSeq) {
      const workData = workRes.status === 'fulfilled' ? workRes.value : null;
      const permData = permRes.status === 'fulfilled' ? permRes.value : null;
      hydrateSessionPendingCards(sessionId, workData, permData);
    }

    // Hydrate active right inspector tab with freshly loaded data.
    const activeTab = getState('rightTab');
    if (activeTab === 'stats') inspector.refreshStats();
    else if (activeTab === 'tree') inspector.refreshTree();
    else if (activeTab === 'context') inspector.refreshContext();
    else if (activeTab === 'diff') inspector.renderDiff('');

    if (healthRes.status === 'rejected') {
      composer?.setStatus('无法连接到后端服务');
      showToast(`连接后端失败：${healthRes.reason?.message || '网络错误'}`, 'error', 4000);
    } else {
      composer?.setStatus('就绪');
      if (
        bootLoadSeq === loadSessionSeq &&
        !getState('isStreaming') &&
        sessionMeta.mode === 'project' &&
        sessionMeta.workspaceId
      ) {
        const targetWsId = String(sessionMeta.workspaceId);
        const activeWsId = String((patch.health || getState('health') || {}).activeWorkspaceId || '');
        if (targetWsId !== activeWsId) {
          void syncWorkspaceForSession(sessionMeta, { myLoadSeq: bootLoadSeq });
        }
      }
    }

    composer?.focus();
  })();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
