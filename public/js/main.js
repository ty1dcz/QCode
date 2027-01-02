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
import { initAgentModals, normalizeCdpStatus } from './agent-modals.js';
import { initSettingsModals } from './settings-modals.js';
import { initWorkspacePopover } from './workspace-popover.js';
import { initModelPopover } from './model-popover.js';
import { initSessionController } from './session-controller.js';
import { initWorktreeModal } from './worktree-modal.js';
import { initBestOfNModal } from './best-of-n-modal.js';
import { initChatArenaModal } from './chat-arena-modal.js';
import { initPlaybooksModal } from './playbooks-modal.js';
import { initMemoryAtlasModal } from './memory-atlas-modal.js';
import { initKnowledgeModal } from './knowledge-modal.js';
import { initLifeHubModal } from './life-hub-modal.js';
import { initRoundtableModal } from './roundtable-modal.js';
import { initMindMapStudio } from './mindmap-studio.js';
import { initVoiceStudio } from './voice-studio.js';
import { initToolboxModal } from './toolbox-modal.js';
import { initExploreHub } from './explore-hub.js';
import { initPromptLibraryModal } from './prompt-library-modal.js';
import { initDoctorModal } from './doctor-playground-modal.js';
import { initZenAndSound, buildTerminalDiagnosePrompt } from './zen-and-bridge.js';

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
  leftWidth: [240, 480],
  rightWidth: [260, 760],
  bottomHeight: [120, 560],
};
const MIN_CENTER_STAGE_WIDTH = 360;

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
      let dynamicMax = limits[1];
      if (axis === 'row') {
        dynamicMax = Math.max(limits[0], Math.min(limits[1], Math.floor(window.innerHeight * 0.6)));
      } else if (window.innerWidth > 900) {
        const otherCssVar = cssVar === '--left-w' ? '--right-w' : '--left-w';
        const otherOpen = cssVar === '--left-w' ? Boolean(getState('rightOpen')) : Boolean(getState('leftOpen'));
        const otherRaw = otherOpen
          ? parseFloat(getComputedStyle(document.documentElement).getPropertyValue(otherCssVar))
          : 0;
        const otherW = Number.isFinite(otherRaw) ? otherRaw : 0;
        const available = window.innerWidth - otherW - MIN_CENTER_STAGE_WIDTH - 12;
        dynamicMax = Math.max(limits[0], Math.min(limits[1], Math.floor(available)));
      }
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

function inferSessionTitle(history, sessions, sessionId, historyPayload = null) {
  const payloadTitle = typeof historyPayload?.title === 'string' ? historyPayload.title.trim() : '';
  if (payloadTitle && payloadTitle !== '新对话') return payloadTitle;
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
    '| `/export [md\\|html\\|replay\\|jsonl]` | 导出当前会话为 Markdown、HTML、交互回放或 JSONL |',
    '| `/prompts` | 打开参数化 Prompt 与人设模板库 |',
    '| `/doctor` | 运行系统健康与环境自检仪表板 |',
    '| `/arch` | 打开 ESM 3 层架构依赖图视图 |',
    '| `/zen` | 切换无干扰专注阅读模式 (`Ctrl+Shift+Z`) |',
    '| `/tree` | 打开右侧会话树与分支面板（支持列表/DAG 切换） |',
    '| `/stats` | 打开右侧性能与缓存统计仪表板 |',
    '| `/git` | 打开左侧 Git 变更面板 |',
    '| `/worktree` | 打开 Git Worktree 隔离分支管理 |',
    '| `/best-of-n` | 启动 Best-of-N 多候选并行方案对比 |',
    '| `/arena` | 打开 Live Chat Arena 双模型盲测竞技场与 Elo 排行榜 |',
    '| `/playbooks` | 打开多步骤工作流 Playbooks 与实时宏录制 |',
    '| `/atlas` | 打开 Memory Atlas 长期记忆聚类、去重与备份 |',
    '| `/notes` / `/cards` | 打开第二大脑双链笔记、知识图谱与 SM-2 记忆抽认卡 |',
    '| `/focus` / `/habits` | 打开专注番茄钟、6 路动态白噪音混音、90 天习惯热力图与灵感速记 |',
    '| `/council` / `/debate` | 打开圆桌智囊团（多角色多轮辩论、人生决策与创业点子拷问） |',
    '| `/mindmap` | 打开交互式 SVG 思维导图白板（支持导出 SVG / PNG / MD） |',
    '| `/voice` | 打开语音对话、外语口语陪练与播客朗读工作室 |',
    '| `/toolbox` / `/ledger` | 打开生活效率百宝箱（智能记账预算、世界时钟换算、决策转盘与密码） |',
    '| `/files` | 打开左侧文件浏览器 |',
    '| `/tools` | 打开左侧工具、技能与上下文面板 |',
    '| `/skills` | 打开右侧上下文与技能详情面板 |',
    '| `/terminal` | 切换底部集成终端 |',
    '| `/demo` | 打开 CS2 Demo 高光与回放工作室 |',
    '| `/settings [tab]` | 打开设置面板（支持 `general`/`runtime`/`mcp`/`cdp`/`search`/`automation`/`usage`/`updates`/`shortcuts` 直达） |',
    '| `/help` | 显示当前帮助信息 |',
    '',
    '常用快捷键：`Ctrl+K` 命令面板 · `Ctrl+P` 符号跳转 · `Ctrl+Shift+F` 会话内查找 · `Ctrl+Shift+Z` 专注模式 · `Ctrl+,` 设置 · `Ctrl+N` 新建对话 · `Ctrl+B` 左侧栏 · `Ctrl+J` 终端 · `Ctrl+I` 检视器 · `Esc` 关闭浮层',
  ].join('\n');
}

function boot() {
  // 1. Restore theme, pane dimensions, and persisted session/layout state.
  const initialTheme = applyTheme(readStorage(STORAGE_KEYS.theme, 'dark') || 'dark');
  applyPaneSizes();

  const savedSessionId = readStorage(STORAGE_KEYS.sessionId, '') || createUuid();
  writeStorage(STORAGE_KEYS.sessionId, savedSessionId);

  const isNarrowViewport = () => window.innerWidth <= 900;
  const initialLeftOpen = readStorage(STORAGE_KEYS.leftOpen, null) === null
    ? !isNarrowViewport()
    : readPersistedBool(STORAGE_KEYS.leftOpen, true);
  const initialRightOpen = isNarrowViewport() && initialLeftOpen
    ? false
    : readPersistedBool(STORAGE_KEYS.rightOpen, false);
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
  const mobileDockScrim = document.getElementById('mobile-dock-scrim');

  function syncMobileDockScrim() {
    if (!mobileDockScrim) return;
    const show = isNarrowViewport() && (Boolean(getState('leftOpen')) || Boolean(getState('rightOpen')));
    mobileDockScrim.hidden = !show;
  }

  function clampHorizontalDocksForViewport() {
    if (isNarrowViewport()) {
      syncMobileDockScrim();
      return;
    }
    const leftOpen = Boolean(getState('leftOpen'));
    const rightOpen = Boolean(getState('rightOpen'));
    if (!leftOpen && !rightOpen) return;
    const rootStyle = document.documentElement.style;
    let leftW = leftOpen ? getCssPixelSize('--left-w', PANE_DEFAULTS.leftWidth) : 0;
    let rightW = rightOpen ? getCssPixelSize('--right-w', PANE_DEFAULTS.rightWidth) : 0;
    const maxTotal = Math.max(0, window.innerWidth - MIN_CENTER_STAGE_WIDTH - 12);
    if (leftW + rightW > maxTotal) {
      if (rightOpen) {
        rightW = clamp(Math.floor(maxTotal - leftW), PANE_LIMITS.rightWidth[0], PANE_LIMITS.rightWidth[1]);
        rootStyle.setProperty('--right-w', `${rightW}px`);
      }
      if (leftOpen && leftW + rightW > maxTotal) {
        leftW = clamp(Math.floor(maxTotal - rightW), PANE_LIMITS.leftWidth[0], PANE_LIMITS.leftWidth[1]);
        rootStyle.setProperty('--left-w', `${leftW}px`);
      }
    }
    syncMobileDockScrim();
  }

  mobileDockScrim?.addEventListener('click', () => {
    setState({ leftOpen: false, rightOpen: false });
  });
  window.addEventListener('resize', clampHorizontalDocksForViewport);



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
    if (n >= 1024 && n % 1024 === 0 && n % 1000 !== 0) {
      const kBinary = n / 1024;
      if (kBinary >= 1024) return `${Math.round(kBinary / 1024)}M`;
      return `${kBinary}k`;
    }
    return `${Math.round(n / 1000)}k`;
  }

  function updateContextUsageBar() {
    const history = getState('history');
    const stats = getState('stats');
    const liveContext = getState('liveContext');
    const activeSessionId = getState('sessionId');
    let usedTokens = 0;
    let isLegacyEstimate = false;

    if (
      liveContext &&
      String(liveContext.sessionId || '') === String(activeSessionId || '') &&
      Number.isFinite(Number(liveContext.tokens)) &&
      Number(liveContext.tokens) > 0
    ) {
      usedTokens = Math.round(Number(liveContext.tokens));
    }

    if (!usedTokens && Array.isArray(history)) {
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
      (Array.isArray(workspacePopover?.getState?.()?.workspaces) && workspacePopover.getState().workspaces.some((w) => w && !w.isDefault)) ||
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


  let chat = null;
  let composer = null;
  let sidebar = null;
  let inspector = null;
  let terminal = null;
  let overlays = null;
  let csDemoStudio = null;
  let agentModals = null;
  let settingsModals = null;
  let workspacePopover = null;
  let modelPopover = null;
  let sessionController = null;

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
    if (getState('isStreaming')) return;
    const history = getState('history');
    if (!Array.isArray(history) || history.length === 0) {
      chat?.renderWelcome(getWelcomeMeta());
    }
  }


  // 2b. Initialize extracted controllers & popovers
  agentModals = initAgentModals({
    compactBtn,
    clamp,
    normalizeToolsPayload,
    onBeforeOpenPopover: () => {
      workspacePopover?.close();
      modelPopover?.close();
    },
    onBeforeOpenModal: () => {
      workspacePopover?.close();
      modelPopover?.close();
      if (getState('paletteOpen')) overlays?.closePalette?.({ restoreFocus: false });
      if (getState('settingsOpen')) overlays?.closeSettings?.();
    },
    onOpenCdpModal: () => overlays?.openSettings({ tab: 'cdp' }),
    onRollbackCheckpoint: (checkpointId) => sessionController.handleRollbackCheckpoint(checkpointId),
    onRevertCheckpointHunk: (params) => sessionController.handleRevertCheckpointHunk(params),
  });

  settingsModals = initSettingsModals({
    openAgentModal: agentModals.openAgentModal,
    clamp,
    normalizeToolsPayload,
    normalizeCdpStatus,
  });

  workspacePopover = initWorkspacePopover({
    workspacePathBtn,
    newProjectBtn,
    clamp,
    onCloseModelPopover: () => modelPopover?.close(),
    onUpdateWorkspacePathDisplay: updateWorkspacePathDisplay,
    onWorkspaceActivated: (info) => sessionController?.handleWorkspaceActivated?.(info),
    onWorkspaceRootChanged: () => {
      void agentModals?.refreshProcessesState?.();
    },
    getSidebar: () => sidebar,
    getInspector: () => inspector,
  });

  if (typeof window.desktopAPI?.onWorkspaceOpened === 'function') {
    window.desktopAPI.onWorkspaceOpened((payload) => {
      if (!payload || typeof payload !== 'object') return;
      const applied = workspacePopover.applyState(payload, { notify: false, refreshSideViews: true });
      void sessionController?.handleWorkspaceActivated?.({
        workspaceId: payload?.workspace?.id || applied.activeWorkspaceId,
        workspaceName: payload?.workspace?.name || applied.activeWorkspaceName,
        workspaceRoot: payload?.workspace?.path || applied.workspaceRoot,
        reason: 'desktop_open',
      });
      const label = payload?.workspace?.name || applied.activeWorkspaceName || applied.workspaceRoot;
      if (label) {
        showToast(`已打开并切换到项目：${label}`, 'success', 2600);
      }
    });
  }

  modelPopover = initModelPopover({
    modelPill,
    modelPillLabel,
    clamp,
    onCloseWorkspacePopover: () => workspacePopover?.close(),
    onOpenSettings: (opts) => overlays?.openSettings?.(opts),
  });

  const worktreeModal = initWorktreeModal({
    openAgentModal: agentModals.openAgentModal,
    onActivateWorktree: (res) => {
      if (res?.workspaces || res?.activeWorkspaceId) {
        const applied = workspacePopover.applyState(res, { notify: true, refreshSideViews: true });
        void sessionController?.handleWorkspaceActivated?.({
          workspaceId: res?.workspace?.id || applied.activeWorkspaceId,
          workspaceName: res?.workspace?.name || applied.activeWorkspaceName,
          workspaceRoot: res?.workspace?.path || applied.workspaceRoot,
          reason: 'activate',
        });
      }
    },
    onMerged: () => {
      sidebar?.refreshGit?.();
      sidebar?.markExplorerDirty?.();
    },
  });

  const bestOfNModal = initBestOfNModal({
    openAgentModal: agentModals.openAgentModal,
    apiClient: api,
    onMerged: () => {
      sidebar?.refreshGit?.();
      sidebar?.markExplorerDirty?.();
    },
  });

  const chatArenaModal = initChatArenaModal({
    openAgentModal: agentModals.openAgentModal,
    apiClient: api,
    onWinnerCommitted: async (res) => {
      const targetSid = res?.sessionId || getState('sessionId');
      if (targetSid) {
        await sessionController.loadSession(targetSid, {
          showStatus: false,
          skipWorkspaceSync: true,
          keepModalOpen: true,
        });
      }
    },
  });

  const playbooksModal = initPlaybooksModal({
    openAgentModal: agentModals.openAgentModal,
    apiClient: api,
    onRunPrompt: async (promptText) => {
      const text = String(promptText || '').trim();
      if (!text) return;
      await sessionController.handleSend(text);
    },
    onRunSlash: async (slashLine) => {
      const clean = String(slashLine || '').trim();
      if (!clean) return false;
      const [cmd, ...rest] = clean.split(/\s+/);
      return sessionController.handleSlashCommand(cmd, rest.join(' '));
    },
    onCheckComplete: (res) => {
      if (res && res.ok === false) {
        showToast('Playbook 检查步骤未通过，请查看终端输出', 'warning', 2400);
      }
    },
  });

  const memoryAtlasModal = initMemoryAtlasModal({
    openAgentModal: agentModals.openAgentModal,
    apiClient: api,
    onMemoriesChanged: () => {
      sidebar?.refreshMemories?.();
    },
  });

  const exploreHubBtn = document.getElementById('explore-hub-btn');
  const focusTimerPill = document.getElementById('focus-timer-pill');
  const voiceMicBtn = document.getElementById('voice-mic-btn');
  let exploreHub = null;

  const knowledgeModal = initKnowledgeModal({
    openAgentModal: agentModals.openAgentModal,
    apiClient: api,
    onAskQ: (prompt) => {
      if (!prompt) return;
      agentModals.closeAgentModal();
      composer?.setValue?.(prompt, { focus: true });
      showToast('已填入对话输入框，按 Enter 让 Q 处理', 'info', 2000);
    },
  });

  const lifeHubModal = initLifeHubModal({
    openAgentModal: agentModals.openAgentModal,
    apiClient: api,
    onAskQ: (prompt) => {
      if (!prompt) return;
      agentModals.closeAgentModal();
      composer?.setValue?.(prompt, { focus: true });
      showToast('已填入对话输入框，按 Enter 发送给 Q', 'info', 2000);
    },
    onTimerTick: (timerState) => {
      exploreHub?.updateFocusPill?.(timerState);
    },
  });

  const roundtableModal = initRoundtableModal({
    openAgentModal: agentModals.openAgentModal,
    apiClient: api,
    onSendToChat: (prompt) => {
      if (!prompt) return;
      agentModals.closeAgentModal();
      composer?.setValue?.(prompt, { focus: true });
      showToast('已将圆桌智囊团纪要带入当前对话', 'success', 2200);
    },
  });

  const mindMapStudio = initMindMapStudio({
    openAgentModal: agentModals.openAgentModal,
    apiClient: api,
    getLatestAssistantText: () => {
      const hist = getState('history');
      if (!Array.isArray(hist)) return '';
      for (let i = hist.length - 1; i >= 0; i -= 1) {
        if (hist[i]?.role === 'assistant' && hist[i]?.content) {
          return String(hist[i].content);
        }
      }
      return '';
    },
  });

  const voiceStudio = initVoiceStudio({
    openAgentModal: agentModals.openAgentModal,
    onDictationInterim: (text) => {
      if (text) composer?.setStatus?.(`正在听写：${text.slice(0, 36)}…`);
    },
    onDictationFinal: (text) => {
      if (!text) return;
      const cur = composer?.getValue?.() || '';
      composer?.setValue?.(cur ? `${cur} ${text}` : text, { focus: true });
      composer?.setStatus?.('就绪');
    },
    onAutoSendText: (text) => {
      if (!text || getState('isStreaming')) return;
      composer?.setStatus?.('就绪');
      void sessionController.handleSend(text);
    },
    onStartRoleplayPrompt: (preset) => {
      if (!preset?.prompt) return;
      if (getState('isStreaming')) {
        composer?.setValue?.(preset.prompt, { focus: true });
      } else {
        void sessionController.handleSend(preset.prompt);
      }
    },
    onStateChange: (vs) => {
      if (voiceMicBtn) {
        voiceMicBtn.classList.toggle('is-listening', Boolean(vs?.listening));
        voiceMicBtn.setAttribute('aria-pressed', String(Boolean(vs?.listening)));
      }
    },
  });

  if (voiceMicBtn) {
    voiceMicBtn.addEventListener('click', () => {
      voiceStudio.toggleDictation();
    });
    voiceMicBtn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      voiceStudio.openVoiceModal();
    });
  }

  const toolboxModal = initToolboxModal({
    openAgentModal: agentModals.openAgentModal,
    apiClient: api,
    onAskQ: (prompt) => {
      if (!prompt) return;
      agentModals.closeAgentModal();
      composer?.setValue?.(prompt, { focus: true });
      showToast('已将消费分析请求填入输入框', 'info', 2000);
    },
  });

  exploreHub = initExploreHub({
    triggerBtn: exploreHubBtn,
    timerPillBtn: focusTimerPill,
    onBeforeOpen: () => {
      workspacePopover?.close();
      modelPopover?.close();
      agentModals?.closePermissionPopover();
    },
    handlers: {
      knowledge: () => knowledgeModal.openKnowledgeModal({ tab: 'notes' }),
      mindmap: () => mindMapStudio.openMindMapModal(),
      voice: () => voiceStudio.openVoiceModal(),
      life: () => lifeHubModal.openLifeHubModal({ tab: 'focus' }),
      toolbox: () => toolboxModal.openToolboxModal({ tab: 'ledger' }),
      atlas: () => memoryAtlasModal.openMemoryAtlasModal(),
      roundtable: () => roundtableModal.openRoundtableModal(),
      arena: () => chatArenaModal.openChatArenaModal(),
      playbooks: () => playbooksModal.openPlaybooksModal(),
      prompts: () => promptLibraryModal.openPromptLibraryModal(),
      'cs-demo': () => {
        openInspectorTab('cs-demo');
        ensureCsDemoMounted();
      },
    },
  });

  const zenControl = initZenAndSound({ onToast: showToast });

  const promptLibraryModal = initPromptLibraryModal({
    openAgentModal: agentModals.openAgentModal,
    apiClient: api,
    onInsertPrompt: (text) => {
      composer?.setValue?.(text, { focus: true });
    },
    onSendPrompt: (text) => {
      if (!text) return;
      void sessionController.handleSend(text);
    },
  });

  const doctorModal = initDoctorModal({
    openAgentModal: agentModals.openAgentModal,
    apiClient: api,
    onAskAgent: (prompt) => {
      if (!prompt) return;
      composer?.setValue?.(prompt, { focus: true });
    },
    onOpenFile: (filePath) => {
      if (!filePath) return;
      setState({ rightOpen: true });
      inspector?.setTab('preview');
      inspector?.renderPreview(filePath);
    },
  });

  sessionController = initSessionController({
    storageKeys: STORAGE_KEYS,
    writeStorage,
    getWelcomeMeta,
    extractSessionMeta,
    inferSessionTitle,
    normalizeSessionsPayload,
    formatHelpMarkdown,
    openInspectorTab,
    ensureCsDemoMounted,
    onOpenWorktrees: () => worktreeModal.openWorktreeModal(),
    onOpenBestOfN: () => bestOfNModal.openBestOfNModal(),
    onOpenChatArena: () => chatArenaModal.openChatArenaModal(),
    onOpenPlaybooks: () => playbooksModal.openPlaybooksModal(),
    onOpenMemoryAtlas: () => memoryAtlasModal.openMemoryAtlasModal(),
    onOpenKnowledge: (opts) => knowledgeModal.openKnowledgeModal(opts),
    onOpenLifeHub: (opts) => lifeHubModal.openLifeHubModal(opts),
    onOpenRoundtable: (opts) => roundtableModal.openRoundtableModal(opts),
    onOpenMindMap: () => mindMapStudio.openMindMapModal(),
    onOpenVoiceStudio: () => voiceStudio.openVoiceModal(),
    onOpenToolbox: (opts) => toolboxModal.openToolboxModal(opts),
    onAssistantAutoSpeak: (text) => {
      if (voiceStudio.isAutoReadEnabled()) {
        voiceStudio.speakText(text, { title: getState('sessionTitle') || 'Q 回复' });
      }
    },
    onRecordPlaybookStep: (step) => {
      if (playbooksModal.isRecording()) {
        playbooksModal.recordStep(step);
      }
    },
    onOpenPrompts: () => promptLibraryModal.openPromptLibraryModal(),
    onOpenDoctor: () => doctorModal.openDoctorModal({ tab: 'doctor' }),
    onOpenArchGraph: () => doctorModal.openDoctorModal({ tab: 'arch' }),
    onToggleZen: () => zenControl.toggleZen(),
    onTurnCompleteSound: (kind) => zenControl.playChime(kind),
    getWorkModeSeq: agentModals.getWorkModeSeq,
    closeAgentModal: agentModals.closeAgentModal,
    closePermissionPopover: agentModals.closePermissionPopover,
    refreshProcessesState: agentModals.refreshProcessesState,
    workspace: {
      getState: workspacePopover.getState,
      setState: workspacePopover.setState,
      applyState: workspacePopover.applyState,
    },
    getModules: () => ({ chat, composer, sidebar, inspector, terminal, overlays }),
  });

  // 3. Initialize all modular UI components
  chat = initChat({
    onQuickPrompt: (prompt) => {
      if (getState('isStreaming')) return;
      sessionController.handleSend(prompt);
    },
    onContinueTurn: () => {
      if (getState('isStreaming')) return;
      void sessionController.handleSend('继续');
    },
    onForkFromEntry: (entryId) => sessionController.handleFork(entryId),
    onBranchToEntry: (entryId) => sessionController.handleBranch(entryId),
    onEditUserMessage: (payload) => sessionController.handleEditUserMessage(payload),
    onRegenerateAssistant: (entryId) => sessionController.handleRegenerateAssistant(entryId),
    onRetryLastTurn: () => sessionController.handleRetryLastError(),
    onSpeakMessage: (text) => voiceStudio.speakText(text, { title: getState('sessionTitle') || 'Q 回复' }),
    onRecoveryAction: (action, recipe) => {
      const id = String(action?.id || '').trim();
      if (id === 'open_model_config' || id === 'open_models') {
        modelPopover.open({ expandConfig: true });
      } else if (id === 'open_fallback' || id === 'open_settings_automation' || id === 'open_automation') {
        overlays.openSettings({ tab: 'automation' });
      } else if (id === 'open_context' || id === 'open_context_treemap') {
        openInspectorTab('context');
        inspector?.refreshContext?.();
      } else if (id === 'compact' || id === 'compact_session') {
        void sessionController.handleCompactSession();
      } else if (id === 'compact_and_retry') {
        void (async () => {
          await sessionController.handleCompactSession();
          await sessionController.handleRetryLastError();
        })();
      } else if (id === 'retry_delayed') {
        showToast('3 秒后自动重试上一条请求…', 'info', 2800);
        setTimeout(() => {
          if (!getState('isStreaming')) {
            void sessionController.handleRetryLastError();
          }
        }, 3000);
      } else if (id === 'retry' || id === 'retry_turn' || id === 'retry_now') {
        void sessionController.handleRetryLastError();
      } else if (id === 'open_terminal') {
        terminal.open();
      } else if (id === 'ask_diagnose_port' || id === 'inspect_port' || id === 'kill_port' || id === 'diagnose_port') {
        const port = action?.port || recipe?.port || '';
        const prompt = port
          ? `端口 ${port} 被占用 (EADDRINUSE)，请帮我排查占用该端口的进程并给出释放或改端口方案。`
          : '检测到端口被占用 (EADDRINUSE)，请帮我排查占用进程并给出解决方案。';
        composer?.setValue?.(prompt, { focus: true });
      } else if (id === 'ask_resolve_git') {
        composer?.setValue?.('当前 Git 工作区存在未提交改动或冲突，请帮我检查 `git status` 并给出安全的暂存或冲突解决步骤。', { focus: true });
      } else if (id === 'open_git') {
        sidebar.setView('git');
        sidebar.refreshGit();
      } else if (id === 'open_worktree' || id === 'open_worktrees') {
        worktreeModal.openWorktreeModal();
      } else if (id === 'open_doctor') {
        doctorModal.openDoctorModal({ tab: 'doctor' });
      } else if (action?.prompt) {
        composer?.setValue?.(String(action.prompt), { focus: true });
      }
    },
    onAbortSubagent: async (subagentId) => {
      await api.abortSubagent(subagentId);
      showToast('已发送子任务中止信号', 'info', 1800);
    },
    onPreviewArtifact: (artifact) => {
      setState({ rightOpen: true });
      inspector.setTab('preview');
      inspector.renderArtifact(artifact);
    },
    onResolveApproval: async (requestId, decision) => {
      await api.resolveApproval(requestId, decision);
    },
    onRollbackCheckpoint: (checkpointId) => sessionController.handleRollbackCheckpoint(checkpointId),
    onRevertHunk: (params) => sessionController.handleRevertCheckpointHunk(params),
    onApplyHunk: (params) => sessionController.handleApplyCheckpointHunk(params),
    onResolvePlan: async (planId, decision) => {
      const targetSessionId = getState('sessionId');
      const res = await api.resolvePlan(planId, decision);
      if (decision === 'approve') {
        if (targetSessionId === getState('sessionId')) {
          setState({ workMode: res?.workMode || 'build' });
          showToast('计划已批准，正在开始执行…', 'success', 2000);
          setTimeout(() => {
            if (targetSessionId === getState('sessionId') && !getState('isStreaming')) {
              void sessionController.handleSend('计划已批准，请按计划开始执行。');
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
    onSend: (text, attachments) => sessionController.handleSend(text, attachments),
    onQueue: (text, attachments) => sessionController.handleQueue(text, attachments),
    onSwitchQueueMode: (from, to) => sessionController.handleSwitchQueueMode(from, to),
    onSteer: (text, attachments) => sessionController.handleSteer(text, attachments),
    onFollowUp: (text, attachments) => sessionController.handleFollowUp(text, attachments),
    onAbort: () => sessionController.handleAbort(),
    onDemoReady: () => {
      if (csDemoStudio) void csDemoStudio.refresh();
    },
    onSlashCommand: (cmd, args) => {
      const handled = sessionController.handleSlashCommand(cmd, args);
      if (!handled) {
        showToast(`未知命令：${cmd}`, 'warning');
      }
    },
  });

  inspector = initInspector({
    onBranch: (leafId) => sessionController.handleBranch(leafId),
    onFork: (entryId) => sessionController.handleFork(entryId),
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
    onSendToChat: (payload = {}) => {
      if (!composer) return;
      if (typeof payload === 'string') {
        composer.setValue?.(payload, { focus: true });
        showToast('已填入对话输入框', 'success', 1400);
        return;
      }
      if (payload.prompt) {
        composer.setValue?.(String(payload.prompt), { focus: true });
        showToast('已将内容填入对话输入框，按 Enter 发送给 Q', 'success', 1800);
        return;
      }
      const { path: filePath, selection } = payload;
      if (filePath) composer.insertMention?.(filePath);
      if (selection) {
        const snippet = `\n\`\`\`\n${selection.slice(0, 4000)}\n\`\`\`\n`;
        const current = composer.getValue?.() || '';
        composer.setValue?.(`${current}${current && !current.endsWith('\n') ? '\n' : ''}${snippet}`, { focus: true });
      } else {
        composer.focus?.();
      }
      showToast('已引用到对话输入框', 'success', 1400);
    },
  });

  sidebar = initSidebar({
    onSelectSession: (id) => sessionController.loadSession(id),
    onNewSession: (opts) => sessionController.handleNewSession(opts),
    onRenameSession: (sid, title) => sessionController.handleRenameSession(sid, title),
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
    onOpenWorkspacePicker: (anchorEl, opts) => {
      workspacePopover.open(anchorEl || workspacePathBtn, opts);
    },
    onActivateWorkspace: (workspaceId, opts) => workspacePopover.activateById(workspaceId, opts),
    onRenameWorkspace: (workspaceId, name) => workspacePopover.renameById(workspaceId, name),
    onDeleteWorkspace: (workspaceId) => workspacePopover.deleteById(workspaceId),
    onOpenWorktrees: () => worktreeModal.openWorktreeModal(),
    onOpenBestOfN: () => bestOfNModal.openBestOfNModal(),
    onOpenMemoryAtlas: () => memoryAtlasModal.openMemoryAtlasModal(),
  });

  terminal = initTerminal({
    onAskQ: ({ command, exitCode, stdout, stderr, cwd, autoSend }) => {
      const prompt = buildTerminalDiagnosePrompt({ command, exitCode, stdout, stderr, cwd });
      if (autoSend && !getState('isStreaming')) {
        void sessionController.handleSend(prompt);
      } else {
        composer?.setValue?.(prompt, { focus: true });
        showToast('已将终端报错填入对话框，按 Enter 发送给 Q 诊断', 'info', 2200);
      }
    },
  });

  overlays = initOverlays({
    settingsPanels: {
      mcp: agentModals.mountMcpPanel,
      cdp: settingsModals.mountCdpPanel,
      search: settingsModals.mountSearchConfigPanel,
      automation: settingsModals.mountAutomationPanel,
      usage: settingsModals.mountUsagePanel,
    },
    actions: {
      newChat: () => sessionController.handleNewSession(),
      compact: () => sessionController.handleCompactSession(),
      clear: () => sessionController.handleClearSession(),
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
      findInChat: () => chat?.openFindBar?.(),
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
      openRuntimeSettings: () => overlays.openSettings({ tab: 'runtime' }),
      openShortcuts: () => overlays.openSettings({ tab: 'shortcuts' }),
      switchPermissionMode: () => agentModals.cyclePermissionMode(),
      setPermissionMode: (mode) => agentModals.changePermissionMode(mode),
      toggleWorkMode: () => agentModals.toggleWorkMode(),
      openProcesses: () => agentModals.openProcessesModal(),
      openCheckpoints: () => agentModals.openCheckpointsModal(),
      openWorktrees: () => worktreeModal.openWorktreeModal(),
      openBestOfN: () => bestOfNModal.openBestOfNModal(),
      openChatArena: () => chatArenaModal.openChatArenaModal(),
      openPlaybooks: () => playbooksModal.openPlaybooksModal(),
      toggleMacroRec: () => {
        const nowRecording = playbooksModal.toggleRecording();
        showToast(
          nowRecording
            ? '已开始录制工作流宏：后续对话与斜杠命令将自动记入 Playbook'
            : '已停止录制，可在 /playbooks 中查看并保存',
          'info',
          2600
        );
      },
      openMemoryAtlas: () => memoryAtlasModal.openMemoryAtlasModal(),
      openKnowledge: () => knowledgeModal.openKnowledgeModal({ tab: 'notes' }),
      openFlashcards: () => knowledgeModal.openKnowledgeModal({ tab: 'cards' }),
      openLifeHub: () => lifeHubModal.openLifeHubModal({ tab: 'focus' }),
      openRoundtable: () => roundtableModal.openRoundtableModal(),
      openMindMap: () => mindMapStudio.openMindMapModal(),
      openVoiceStudio: () => voiceStudio.openVoiceModal(),
      openToolbox: () => toolboxModal.openToolboxModal({ tab: 'ledger' }),
      openPrompts: () => promptLibraryModal.openPromptLibraryModal(),
      openDoctor: () => doctorModal.openDoctorModal({ tab: 'doctor' }),
      openArchGraph: () => doctorModal.openDoctorModal({ tab: 'arch' }),
      jumpSymbol: () => {
        setTimeout(() => overlays.openPalette({ initialQuery: '@' }), 0);
      },
      toggleZen: () => zenControl.toggleZen(),
      toggleSound: () => {
        const next = !zenControl.isSoundEnabled();
        zenControl.setSoundEnabled(next);
        if (next) zenControl.playChime('done');
        showToast(next ? '已开启任务完成柔和提示音' : '已关闭任务完成提示音', 'info', 1800);
      },
      exportReplay: () => {
        sessionController.handleSlashCommand('/export', 'replay');
      },
      openMcpServers: () => overlays.openSettings({ tab: 'mcp' }),
      openCdp: () => overlays.openSettings({ tab: 'cdp' }),
      openUsage: () => overlays.openSettings({ tab: 'usage' }),
      openSearchConfig: () => overlays.openSettings({ tab: 'search' }),
      openAutomation: () => overlays.openSettings({ tab: 'automation' }),
      openModelConfig: () => {
        setTimeout(() => modelPopover.open({ expandConfig: true }), 0);
      },
      switchWorkspace: {
        id: 'switch-workspace',
        label: '创建 / 切换项目空间',
        subtitle: '热切换文件浏览器、Git、终端与工具根目录',
        keywords: 'workspace project folder switch create 项目 空间 文件夹 切换 新建',
        group: '命令',
        run: () => {
          setTimeout(() => workspacePopover.open(workspacePathBtn), 0);
        },
      },
    },
    onOpenFile: (path, line) => {
      setState({ rightOpen: true });
      inspector.setTab('preview');
      inspector.renderPreview(path, Number.isFinite(Number(line)) ? { line: Number(line) } : undefined);
    },
    onSelectSession: (id) => sessionController.loadSession(id),
    onBeforeOpenPalette: () => {
      workspacePopover?.close();
      modelPopover?.close();
      agentModals?.closePermissionPopover();
      agentModals?.closeAgentModal();
    },
    onBeforeOpenSettings: () => {
      workspacePopover?.close();
      modelPopover?.close();
      agentModals?.closePermissionPopover();
      agentModals?.closeAgentModal();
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

  compactBtn?.addEventListener('click', () => {
    sessionController.handleCompactSession();
  });

  resetBtn?.addEventListener('click', () => {
    sessionController.handleClearSession();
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
    if (isOpen && isNarrowViewport() && getState('rightOpen')) {
      setState({ rightOpen: false });
    }
    clampHorizontalDocksForViewport();
  });

  subscribe('rightOpen', (isOpen) => {
    writeStorage(STORAGE_KEYS.rightOpen, Boolean(isOpen));
    syncInspectorVisibility(Boolean(isOpen));
    if (isOpen && isNarrowViewport() && getState('leftOpen')) {
      setState({ leftOpen: false });
    }
    clampHorizontalDocksForViewport();
  });

  subscribe('rightTab', (tab) => {
    if (tab) writeStorage(STORAGE_KEYS.rightTab, tab);
  });

  subscribe('sessionTitle', (title) => {
    const label = String(title || '新对话');
    if (titleEl) {
      titleEl.textContent = label;
      titleEl.title = `${label}（双击重命名）`;
    }
    document.title = label && label !== '新对话'
      ? `${label} — Q`
      : 'Q';
  });

  let cancelTopbarTitleEdit = null;
  if (titleEl) {
    const initialTitleLabel = String(getState('sessionTitle') || titleEl.textContent || '新对话');
    titleEl.title = `${initialTitleLabel}（双击重命名）`;
    titleEl.addEventListener('dblclick', (event) => {
      if (cancelTopbarTitleEdit) return;
      const targetSessionId = getState('sessionId');
      if (!targetSessionId) return;
      event.preventDefault();
      event.stopPropagation();

      const currentLabel = String(getState('sessionTitle') || titleEl.textContent || '新对话');
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'topbar-title-input';
      input.maxLength = 60;
      input.value = currentLabel;
      input.setAttribute('aria-label', '重命名当前会话');

      titleEl.hidden = true;
      titleEl.after(input);
      input.focus();
      input.select();

      let committed = false;
      const finish = async (save) => {
        if (committed) return;
        committed = true;
        cancelTopbarTitleEdit = null;
        const nextTitle = input.value.trim();
        input.remove();
        titleEl.hidden = false;
        if (save && nextTitle && nextTitle !== currentLabel) {
          await sessionController.handleRenameSession(targetSessionId, nextTitle);
        }
      };

      cancelTopbarTitleEdit = () => {
        void finish(false);
      };

      input.addEventListener('keydown', (ev) => {
        if (ev.isComposing) return;
        if (ev.key === 'Enter') {
          ev.preventDefault();
          ev.stopPropagation();
          void finish(true);
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          void finish(false);
        }
      });
      input.addEventListener('blur', () => {
        void finish(true);
      });
    });
  }

  subscribe('sessionId', () => {
    cancelTopbarTitleEdit?.();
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

  subscribe(['liveContext', 'sessionId'], () => {
    updateContextUsageBar();
  });

  subscribe('health', (health) => {
    modelPopover.updatePillDisplay();
    updateWorkspacePathDisplay(health);
    updateContextUsageBar();
    agentModals.updateTasksChip();
    if (health) {
      composer?.updateRuntimeInfo?.(health, { sessionMode: getState('sessionMode') });
      refreshWelcomeIfEmpty();
    }
  });

  subscribe('sessionMode', (mode) => {
    if (mode === 'chat') {
      agentModals.closePermissionPopover();
      agentModals.closeAgentModal();
    }
    const health = getState('health');
    updateWorkspacePathDisplay(health);
    agentModals.updateAgentControlsVisibility();
    if (health) {
      composer?.updateRuntimeInfo?.(health, { sessionMode: mode });
      refreshWelcomeIfEmpty();
    }
  });

  subscribe('permissionMode', () => {
    agentModals.updatePermissionChip();
  });

  subscribe('workMode', () => {
    agentModals.updateWorkModeChip();
  });

  subscribe('backgroundProcesses', () => {
    agentModals.updateTasksChip();
  });

  subscribe('cdpStatus', () => {
    agentModals.updateCdpChip();
  });

  subscribe('sessionTodos', (items) => {
    agentModals.renderTodoStrip(items);
  });

  subscribe('thinkingLevel', () => {
    modelPopover.updatePillDisplay();
  });

  // Apply initial dock visibility cleanly
  if (toggleLeftBtn) toggleLeftBtn.hidden = Boolean(initialLeftOpen);
  updateWorkspacePathDisplay(getState('health'));
  agentModals.updateAgentControlsVisibility();
  agentModals.updatePermissionChip();
  agentModals.updateWorkModeChip();
  agentModals.updateTasksChip();
  agentModals.updateCdpChip();
  agentModals.renderTodoStrip(getState('sessionTodos'));
  updateContextUsageBar();
  syncInspectorVisibility(initialRightOpen);
  clampHorizontalDocksForViewport();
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
      } else if (agentModals.isModalOpen()) {
        event.preventDefault();
        agentModals.closeAgentModal();
      } else if (agentModals.isPermissionPopoverOpen()) {
        event.preventDefault();
        agentModals.closePermissionPopover({ restoreFocus: true });
      } else if (workspacePopover.isOpen()) {
        event.preventDefault();
        workspacePopover.close({ restoreFocus: true });
      } else if (exploreHub?.isOpen?.()) {
        event.preventDefault();
        exploreHub.close({ restoreFocus: true });
      } else if (modelPopover.isOpen()) {
        event.preventDefault();
        modelPopover.close({ restoreFocus: true });
      } else if (chat?.isFindBarOpen?.()) {
        event.preventDefault();
        chat.closeFindBar({ restoreFocus: true });
      } else if (getState('paletteOpen')) {
        event.preventDefault();
        overlays.closePalette();
      } else if (getState('settingsOpen')) {
        event.preventDefault();
        overlays.closeSettings();
      } else if (zenControl.isZen()) {
        event.preventDefault();
        zenControl.setZen(false);
      }
      return;
    }

    if (!mod || event.altKey) return;

    if (key === 'k' && !event.shiftKey) {
      event.preventDefault();
      overlays.togglePalette();
    } else if (key === 'p' && !event.shiftKey) {
      event.preventDefault();
      overlays.openPalette({ initialQuery: '@' });
    } else if (key === 'f' && event.shiftKey) {
      event.preventDefault();
      chat?.openFindBar?.();
    } else if (key === 'z' && event.shiftKey) {
      event.preventDefault();
      zenControl.toggleZen();
    } else if (key === ',' && !event.shiftKey) {
      event.preventDefault();
      if (getState('settingsOpen')) overlays.closeSettings();
      else overlays.openSettings();
    } else if (key === 'n' && !event.shiftKey) {
      event.preventDefault();
      sessionController.handleNewSession();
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
    const bootLoadSeq = sessionController.getLoadSessionSeq();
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
      workspacePopover.setState(workspacesRes.value);
      workspacePopover.seedDefaultParentDir(workspacesRes.value.defaultParentDir);
      patch.workspaces = workspacesRes.value.workspaces;
      patch.workspacesMeta = {
        appRoot: workspacesRes.value.appRoot || '',
        workspaceRoot: workspacesRes.value.workspaceRoot || '',
        defaultParentDir: workspacesRes.value.defaultParentDir || '',
        activeWorkspaceId: workspacesRes.value.activeWorkspaceId || '',
        activeWorkspaceName: workspacesRes.value.activeWorkspaceName || '',
      };
    }

    if (cdpRes.status === 'fulfilled' && cdpRes.value) {
      patch.cdpStatus = normalizeCdpStatus(cdpRes.value);
    }

    patch.sessionTitle = inferSessionTitle(history, sessions, sessionId, historyPayload);
    setState(patch);

    if (history.length > 0) {
      chat.renderHistory(history);
    } else {
      chat.renderWelcome(getWelcomeMeta());
    }
    if (bootLoadSeq === sessionController.getLoadSessionSeq()) {
      const workData = workRes.status === 'fulfilled' ? workRes.value : null;
      const permData = permRes.status === 'fulfilled' ? permRes.value : null;
      sessionController.hydrateSessionPendingCards(sessionId, workData, permData);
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
        bootLoadSeq === sessionController.getLoadSessionSeq() &&
        !getState('isStreaming') &&
        sessionMeta.mode === 'project' &&
        sessionMeta.workspaceId
      ) {
        const targetWsId = String(sessionMeta.workspaceId);
        const activeWsId = String((patch.health || getState('health') || {}).activeWorkspaceId || '');
        if (targetWsId !== activeWsId) {
          void sessionController.syncWorkspaceForSession(sessionMeta, { myLoadSeq: bootLoadSeq });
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
