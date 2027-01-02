// Q — Topbar Agent Controls, Todo Strip & Operational Modals
import * as api from './api.js';
import {
  getState,
  setState,
  showToast,
} from './state.js';

const DEFAULT_CDP_ENDPOINT = 'http://127.0.0.1:9222';

export function normalizeCdpStatus(payload) {
  const root = payload && typeof payload === 'object' ? payload : {};
  const statusObj = root.status && typeof root.status === 'object' ? root.status : root;
  const probeObj = root.probe && typeof root.probe === 'object' ? root.probe : {};
  const cfg = statusObj.config && typeof statusObj.config === 'object'
    ? statusObj.config
    : root.config && typeof root.config === 'object'
      ? root.config
      : {};
  const statusTabs = Array.isArray(statusObj.tabs)
    ? statusObj.tabs
    : Array.isArray(statusObj.pages)
      ? statusObj.pages
      : Array.isArray(statusObj.targets)
        ? statusObj.targets.filter((t) => t && (!t.type || t.type === 'page'))
        : [];
  const probeTabs = Array.isArray(probeObj.tabs)
    ? probeObj.tabs
    : Array.isArray(probeObj.pages)
      ? probeObj.pages
      : [];
  const connected = Boolean(statusObj.connected);
  const tabsRaw = connected ? statusTabs : (probeTabs.length > 0 ? probeTabs : statusTabs);
  const reachable = Boolean(
    probeObj.reachable
    ?? statusObj.reachable
    ?? statusObj.portReachable
    ?? statusObj.debugPortReachable
    ?? statusObj.available
    ?? connected
  );
  const endpointRaw = connected
    ? (statusObj.endpoint || probeObj.endpoint || cfg.endpoint)
    : (probeObj.endpoint || statusObj.endpoint || cfg.endpoint);
  const endpoint = String(endpointRaw || DEFAULT_CDP_ENDPOINT).trim() || DEFAULT_CDP_ENDPOINT;
  const allowInChat = Boolean(statusObj.allowInChat ?? cfg.allowInChat ?? false);
  const allowNonLoopback = Boolean(statusObj.allowNonLoopback ?? cfg.allowNonLoopback ?? false);
  const browserRaw =
    statusObj.browser ||
    statusObj.browserName ||
    statusObj.browserVersion ||
    probeObj.browser ||
    statusObj.version?.Browser ||
    statusObj.version?.browser ||
    '';
  const browser = typeof browserRaw === 'string' ? browserRaw.trim() : '';
  const tabCountRaw = Number(connected ? (statusObj.tabCount ?? tabsRaw.length) : (tabsRaw.length || statusObj.tabCount || 0));
  const tabCount = Number.isFinite(tabCountRaw) && tabCountRaw >= 0 ? tabCountRaw : tabsRaw.length;
  const activeTabIndexRaw = statusObj.activeTabIndex ?? probeObj.activeTabIndex;
  const activeTabIndex =
    activeTabIndexRaw !== undefined &&
    activeTabIndexRaw !== null &&
    Number.isInteger(Number(activeTabIndexRaw)) &&
    Number(activeTabIndexRaw) >= 0
      ? Number(activeTabIndexRaw)
      : null;
  const rawError = statusObj.error || statusObj.lastError || probeObj.error || root.error || '';
  const error = typeof rawError === 'string' ? rawError.trim() : '';
  const rawNote = statusObj.note || probeObj.note || '';
  const note = typeof rawNote === 'string' ? rawNote.trim() : '';
  const autoDetected = Boolean(statusObj.autoDetected ?? probeObj.autoDetected ?? false);
  const source = typeof (statusObj.source || probeObj.source) === 'string'
    ? String(statusObj.source || probeObj.source).trim()
    : '';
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
    note,
    autoDetected,
    source,
  };
}

export function initAgentModals({
  compactBtn,
  clamp,
  normalizeToolsPayload,
  onBeforeOpenPopover,
  onBeforeOpenModal,
  onOpenCdpModal,
  onRollbackCheckpoint,
  onRevertCheckpointHunk,
}) {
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

  function isProcessInActiveWorkspace(proc) {
    if (!proc) return false;
    if (typeof proc.inActiveWorkspace === 'boolean') return proc.inActiveWorkspace;
    const activeId = String(getState('health')?.activeWorkspaceId || '').trim();
    if (activeId && proc.workspaceId) return String(proc.workspaceId) === activeId;
    const activeRoot = String(getState('health')?.workspaceRoot || '').trim().replace(/[\\/]+$/, '').toLowerCase();
    const procCwd = String(proc.cwd || '').trim().replace(/[\\/]+$/, '').toLowerCase();
    return Boolean(activeRoot && procCwd && (procCwd === activeRoot || procCwd.startsWith(`${activeRoot}\\`) || procCwd.startsWith(`${activeRoot}/`)));
  }

  function updateTasksChip() {
    if (!tasksChipBtn || !tasksChipLabelEl) return;
    const list = Array.isArray(getState('backgroundProcesses')) ? getState('backgroundProcesses') : [];
    const running = list.filter((p) => p && p.status === 'running');
    const runningCount = running.length;
    const activeRunning = running.filter(isProcessInActiveWorkspace).length;
    const otherRunning = runningCount - activeRunning;
    tasksChipLabelEl.textContent = `任务 ${runningCount}`;
    tasksChipBtn.classList.toggle('has-running', runningCount > 0);
    if (runningCount > 0 && otherRunning > 0) {
      tasksChipBtn.title = `${runningCount} 个后台任务运行中（当前项目 ${activeRunning} · 其他项目 ${otherRunning}，点击查看日志或停止）`;
    } else if (runningCount > 0) {
      tasksChipBtn.title = `${runningCount} 个后台任务运行中（点击查看日志或停止）`;
    } else {
      tasksChipBtn.title = '后台任务（点击查看进程列表）';
    }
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

  function closePermissionPopover({ restoreFocus = false } = {}) {
    if (!permissionPopoverEl) return;
    permissionPopoverEl.remove();
    permissionPopoverEl = null;
    if (permChipBtn) {
      permChipBtn.setAttribute('aria-expanded', 'false');
      if (restoreFocus && permChipBtn.isConnected) {
        try { permChipBtn.focus(); } catch {}
      }
    }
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
    onBeforeOpenPopover?.();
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
        closePermissionPopover({ restoreFocus: true });
        if (mode === currentMode) return;
        try {
          await changePermissionMode(mode);
        } catch (err) {
          showToast(`切换权限模式失败：${err?.message || '未知错误'}`, 'error');
        }
      });
      pop.appendChild(opt);
    }

    pop.addEventListener('keydown', (event) => {
      const items = Array.from(pop.querySelectorAll('.permission-popover-option'));
      if (!items.length) return;
      const curIdx = items.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        items[(curIdx + 1 + items.length) % items.length]?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        items[(curIdx - 1 + items.length) % items.length]?.focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        items[0]?.focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        items[items.length - 1]?.focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closePermissionPopover({ restoreFocus: true });
      }
    });

    permissionPopoverEl = pop;
    document.body.appendChild(pop);
    positionPermissionPopover();
    if (permChipBtn) permChipBtn.setAttribute('aria-expanded', 'true');
    const activeOpt = pop.querySelector('.permission-popover-option.is-active') || pop.querySelector('.permission-popover-option');
    if (activeOpt && typeof activeOpt.focus === 'function') {
      try { activeOpt.focus(); } catch {}
    }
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
    if (typeof current.onKeydown === 'function') {
      document.removeEventListener('keydown', current.onKeydown);
    }
    current.overlay.remove();
    const prevEl = current.prevFocus;
    if (prevEl && typeof prevEl.focus === 'function' && prevEl.isConnected) {
      try { prevEl.focus(); } catch {}
    }
  }

  function getFocusableInModal(container) {
    if (!container) return [];
    return Array.from(
      container.querySelectorAll(
        'button:not([disabled]):not([hidden]), [href], input:not([disabled]):not([hidden]), select:not([disabled]):not([hidden]), textarea:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"]):not([hidden])'
      )
    ).filter((el) => el.offsetParent !== null);
  }

  function openAgentModal({ id, title, type, onCleanup = null }) {
    closePermissionPopover();
    onBeforeOpenModal?.();
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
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
    closeBtn.className = 'icon-btn modal-close-btn';
    closeBtn.title = '关闭 (Esc)';
    closeBtn.setAttribute('aria-label', `关闭${title}`);
    const svgNS = 'http://www.w3.org/2000/svg';
    const closeSvg = document.createElementNS(svgNS, 'svg');
    closeSvg.setAttribute('viewBox', '0 0 24 24');
    closeSvg.setAttribute('width', '16');
    closeSvg.setAttribute('height', '16');
    closeSvg.setAttribute('fill', 'none');
    closeSvg.setAttribute('stroke', 'currentColor');
    closeSvg.setAttribute('stroke-width', '1.7');
    closeSvg.setAttribute('stroke-linecap', 'round');
    closeSvg.setAttribute('stroke-linejoin', 'round');
    closeSvg.setAttribute('aria-hidden', 'true');
    const closePath = document.createElementNS(svgNS, 'path');
    closePath.setAttribute('d', 'M18 6 6 18M6 6l12 12');
    closeSvg.appendChild(closePath);
    closeBtn.appendChild(closeSvg);
    closeBtn.addEventListener('click', () => closeAgentModal());

    header.append(titleElNode, closeBtn);

    const body = document.createElement('div');
    body.className = 'modal-body agent-modal-body';

    dialog.append(header, body);
    overlay.appendChild(dialog);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeAgentModal();
    });

    const onKeydown = (e) => {
      if (e.key !== 'Tab' || activeAgentModal?.overlay !== overlay) return;
      const focusables = getFocusableInModal(dialog);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !dialog.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !dialog.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeydown);

    document.body.appendChild(overlay);
    activeAgentModal = { overlay, type, body, cleanup: onCleanup, prevFocus, onKeydown };
    requestAnimationFrame(() => {
      if (activeAgentModal?.overlay === overlay && !dialog.contains(document.activeElement)) {
        closeBtn.focus();
      }
    });
    return { overlay, body, close: closeAgentModal, isOpen: () => activeAgentModal?.overlay === overlay };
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
              await onRevertCheckpointHunk({ checkpointId, relPath, hunkIndex: hunk.index });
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
    let procScopeFilter = 'all'; // 'all' | 'active'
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

    const toolbarRight = document.createElement('div');
    toolbarRight.style.display = 'inline-flex';
    toolbarRight.style.alignItems = 'center';
    toolbarRight.style.gap = '6px';

    const scopeBtn = document.createElement('button');
    scopeBtn.type = 'button';
    scopeBtn.className = 'ghost-button small-button';
    scopeBtn.textContent = '仅当前项目';
    scopeBtn.hidden = true;
    scopeBtn.addEventListener('click', () => {
      procScopeFilter = procScopeFilter === 'all' ? 'active' : 'all';
      renderList();
    });

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'ghost-button small-button';
    refreshBtn.textContent = '刷新';
    toolbarRight.append(scopeBtn, refreshBtn);
    toolbar.append(metaEl, toolbarRight);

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
      const otherWsCount = processes.filter((p) => p && !isProcessInActiveWorkspace(p)).length;
      scopeBtn.hidden = otherWsCount === 0 && procScopeFilter === 'all';
      scopeBtn.textContent = procScopeFilter === 'active' ? '显示全部项目' : '仅当前项目';

      const visibleProcesses = procScopeFilter === 'active'
        ? processes.filter(isProcessInActiveWorkspace)
        : processes;
      metaEl.textContent = otherWsCount > 0
        ? `共 ${processes.length} 个记录 · ${runningCount} 个运行中（其他项目 ${otherWsCount}）`
        : `共 ${processes.length} 个记录 · ${runningCount} 个运行中`;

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

      if (!visibleProcesses.length) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = procScopeFilter === 'active' && processes.length > 0
          ? '当前项目暂无后台进程记录（可切换「显示全部项目」）'
          : '暂无后台进程记录';
        listEl.appendChild(empty);
        return;
      }

      const ordered = [...visibleProcesses].sort((a, b) => {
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
        if (proc.workspaceName) {
          const inActive = isProcessInActiveWorkspace(proc);
          const wsPill = document.createElement('span');
          wsPill.className = `agent-status-pill${inActive ? ' is-ok' : ''}`;
          wsPill.textContent = inActive ? `当前项目 · ${proc.workspaceName}` : `其他项目 · ${proc.workspaceName}`;
          wsPill.title = proc.cwd || proc.workspaceName;
          titleRow.appendChild(wsPill);
        }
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
            await onRollbackCheckpoint(cpId);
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

  function formatMcpArgs(args) {
    if (!Array.isArray(args) || !args.length) return '';
    return args
      .map((arg) => {
        const str = String(arg ?? '');
        if (str === '') return '""';
        const needsQuote = /[\s"']/.test(str) || /\\\\/.test(str) || /\\$/.test(str);
        if (!needsQuote) return str;
        return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      })
      .join(' ');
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

  function mountMcpPanel(container, { isActive = null } = {}) {
    const DEFAULT_MCP_META = '支持 stdio / HTTP / SSE；仅显式点击「连接」后才会启用外部工具服务。';
    let destroyed = false;
    let busyId = null;
    let editingServerId = null;
    let loadSeq = 0;
    let renderList = null;
    const confirmDeleteIds = new Set();
    const isAlive = () => !destroyed && (typeof isActive === 'function' ? Boolean(isActive()) : container.isConnected);

    const panel = document.createElement('div');
    panel.className = 'settings-mounted-panel';
    panel.dataset.panel = 'mcp';

    const toolbar = document.createElement('div');
    toolbar.className = 'agent-modal-toolbar';
    const metaEl = document.createElement('span');
    metaEl.className = 'agent-modal-meta';
    metaEl.textContent = DEFAULT_MCP_META;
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
      editingServerId = null;
      formTitle.textContent = '添加 / 更新 MCP 服务器';
      idInput.value = '';
      idInput.readOnly = false;
      idInput.classList.remove('is-readonly');
      idInput.title = '';
      nameInput.value = '';
      transportSelect.value = 'stdio';
      cmdInput.value = '';
      argsInput.value = '';
      envInput.value = '';
      urlInput.value = '';
      headersInput.value = '';
      envInput.placeholder = '可选，每行一个 KEY=VALUE（仅回显键名，不回显密钥值）';
      headersInput.placeholder = '可选，每行一个 KEY=VALUE，例如 Authorization=Bearer ...（仅回显键名）';
      cancelEditBtn.textContent = '重置表单';
      cancelEditBtn.hidden = true;
      saveBtn.textContent = '保存';
      syncTransportFields();
      if (isAlive() && typeof renderList === 'function') {
        renderList();
      }
    };
    cancelEditBtn.addEventListener('click', resetForm);

    form.append(formTitle, grid, formActions);
    panel.append(toolbar, listEl, form);
    container.appendChild(panel);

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

    renderList = () => {
      if (!isAlive()) return;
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
        card.className = `agent-modal-card${editingServerId && editingServerId === srv.id ? ' is-editing' : ''}`;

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
          editingServerId = srv.id || null;
          formTitle.textContent = `编辑 MCP 服务器 · ${srv.name || srv.id}`;
          idInput.value = srv.id || '';
          idInput.readOnly = true;
          idInput.classList.add('is-readonly');
          idInput.title = '编辑已有服务器时 ID 不可修改；如需新建请先点击「取消编辑」';
          nameInput.value = srv.name || '';
          transportSelect.value = transport;
          cmdInput.value = srv.command || '';
          argsInput.value = formatMcpArgs(srv.args);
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
          cancelEditBtn.textContent = '取消编辑';
          cancelEditBtn.hidden = false;
          saveBtn.textContent = '保存修改';
          syncTransportFields();
          renderList();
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
              if (confirmDeleteIds.delete(srv.id) && isAlive()) renderList();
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
            if (editingServerId && editingServerId === srv.id) {
              resetForm();
            }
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
      const seq = ++loadSeq;
      refreshBtn.disabled = true;
      try {
        const res = await api.listMcpServers();
        if (!isAlive() || seq !== loadSeq) return;
        if (Array.isArray(res?.servers)) {
          setState({ mcpServers: res.servers });
        }
        metaEl.textContent = DEFAULT_MCP_META;
        renderList();
      } catch (err) {
        if (!isAlive() || seq !== loadSeq) return;
        metaEl.textContent = `读取 MCP 列表失败：${err?.message || '未知错误'}`;
      } finally {
        if (seq === loadSeq && isAlive()) {
          refreshBtn.disabled = false;
        }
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
        if (isAlive()) {
          resetForm();
        }
        showToast('已保存 MCP 服务器，请手动点击「连接」启用', 'success', 2600);
      } catch (err) {
        showToast(`保存失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        if (isAlive()) saveBtn.disabled = false;
      }
    });

    refreshBtn.addEventListener('click', () => void loadServers());
    renderList();
    void loadServers();

    return {
      destroy() {
        destroyed = true;
      },
    };
  }

  function openMcpModal() {
    let mounted = null;
    const modal = openAgentModal({
      id: 'mcp-modal-overlay',
      title: 'MCP 服务器管理',
      type: 'mcp',
      onCleanup: () => mounted?.destroy?.(),
    });
    mounted = mountMcpPanel(modal.body, { isActive: modal.isOpen });
  }

  permChipBtn?.addEventListener('click', () => openPermissionPopover());
  workModeChipBtn?.addEventListener('click', () => void toggleWorkMode());
  tasksChipBtn?.addEventListener('click', () => openProcessesModal());
  checkpointsChipBtn?.addEventListener('click', () => openCheckpointsModal());
  cdpChipBtn?.addEventListener('click', () => onOpenCdpModal?.());

  return {
    openAgentModal,
    closeAgentModal,
    isModalOpen: () => Boolean(activeAgentModal),
    isPermissionPopoverOpen: () => Boolean(permissionPopoverEl),
    closePermissionPopover,
    openPermissionPopover,
    cyclePermissionMode,
    changePermissionMode,
    toggleWorkMode,
    getWorkModeSeq: () => workModeSeq,
    refreshProcessesState,
    openProcessesModal,
    openCheckpointsModal,
    mountMcpPanel,
    openMcpModal,
    updateAgentControlsVisibility,
    updatePermissionChip,
    updateWorkModeChip,
    updateCdpChip,
    updateTasksChip,
    renderTodoStrip,
  };
}
