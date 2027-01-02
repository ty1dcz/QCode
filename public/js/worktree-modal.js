// Q — Git Worktree Isolation Modal (flat DOM, zero HTML string sinks, zero shadows)
import * as api from './api.js';
import { showToast } from './state.js';

const MAX_DIFF_PREVIEW_LINES = 400;
const MAX_DIFF_PREVIEW_CHARS = 60000;
const MAX_ERROR_FILES = 50;
const CONFIRM_RESET_MS = 4000;

function extractFileList(candidates) {
  const seen = new Set();
  const files = [];
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const raw =
        typeof item === 'string'
          ? item
          : item && typeof item === 'object'
            ? item.path ?? item.relPath ?? item.file ?? item.name ?? ''
            : '';
      const path = String(raw || '').trim();
      if (!path || seen.has(path)) continue;
      seen.add(path);
      files.push(path);
    }
  }
  return files;
}

function extractErrorInfo(err, fallback = '操作失败') {
  const data = err?.data && typeof err.data === 'object' ? err.data : null;
  const status = Number(err?.status) || 0;
  const code = String(err?.code || data?.code || '').trim();
  const message = String(err?.message || data?.error || data?.message || fallback).trim() || fallback;
  const files = extractFileList([
    data?.conflicts,
    data?.conflictFiles,
    data?.conflictingFiles,
    data?.dirtyFiles,
    data?.uncommittedFiles,
    data?.files,
  ]);
  const lower = `${code} ${message}`.toLowerCase();
  const isConflict =
    lower.includes('conflict') ||
    message.includes('冲突') ||
    Array.isArray(data?.conflicts) ||
    Array.isArray(data?.conflictFiles) ||
    Array.isArray(data?.conflictingFiles);
  const isDirty =
    lower.includes('dirty') ||
    lower.includes('uncommitted') ||
    message.includes('未提交') ||
    message.includes('脏') ||
    Array.isArray(data?.dirtyFiles) ||
    Array.isArray(data?.uncommittedFiles);
  const isStreamingLock =
    status === 409 &&
    (code.toUpperCase() === 'WORKSPACE_SWITCH_BUSY' ||
      lower.includes('stream') ||
      message.includes('流式'));

  let badge = '操作失败';
  if (status === 409) {
    if (isConflict) badge = '合并冲突 (409)';
    else if (isDirty) badge = '工作区有未提交改动 (409)';
    else if (isStreamingLock) badge = '正在流式输出 (409)';
    else badge = '状态冲突 (409)';
  } else if (status > 0) {
    badge = `请求失败 (${status})`;
  }

  return {
    status,
    code,
    message,
    badge,
    files,
    isConflict,
    isDirty,
    isStreamingLock,
  };
}

function diffLineClass(line) {
  if (
    line.startsWith('+++') ||
    line.startsWith('---') ||
    line.startsWith('diff ') ||
    line.startsWith('index ') ||
    line.startsWith('new file ') ||
    line.startsWith('deleted file ') ||
    line.startsWith('rename ') ||
    line.startsWith('similarity ') ||
    line.startsWith('\\')
  ) {
    return 'is-meta';
  }
  if (line.startsWith('@@')) return 'is-hunk';
  if (line.startsWith('+')) return 'is-add';
  if (line.startsWith('-')) return 'is-del';
  return '';
}

function normalizeDiffPayload(res) {
  const payload = res && typeof res === 'object' ? res : {};
  let text = '';
  if (typeof payload.diff === 'string') text = payload.diff;
  else if (typeof payload.unified === 'string') text = payload.unified;
  else if (typeof payload.patch === 'string') text = payload.patch;
  else if (Array.isArray(payload.files)) {
    const chunks = [];
    for (const file of payload.files) {
      if (!file || typeof file !== 'object') continue;
      const body =
        typeof file.unified === 'string'
          ? file.unified
          : typeof file.diff === 'string'
            ? file.diff
            : '';
      const relPath = String(file.relPath || file.path || 'file');
      if (body) {
        if (!body.startsWith('diff ')) chunks.push(`diff --git a/${relPath} b/${relPath}`);
        chunks.push(body);
      } else {
        chunks.push(`diff --git a/${relPath} b/${relPath}`);
      }
    }
    text = chunks.join('\n');
  }

  const additions = Number(payload.additions ?? payload.stats?.additions);
  const deletions = Number(payload.deletions ?? payload.stats?.deletions);
  const fileCountRaw = Number(
    payload.fileCount ??
      payload.stats?.files ??
      (Array.isArray(payload.files) ? payload.files.length : NaN)
  );
  const changedFiles = Array.isArray(payload.files)
    ? payload.files
    : Array.isArray(payload.changedFiles)
      ? payload.changedFiles
      : [];

  return {
    text,
    truncatedByServer: Boolean(payload.truncated),
    additions: Number.isFinite(additions) ? additions : null,
    deletions: Number.isFinite(deletions) ? deletions : null,
    fileCount: Number.isFinite(fileCountRaw)
      ? fileCountRaw
      : changedFiles.length > 0
        ? changedFiles.length
        : null,
  };
}

function normalizeWorktreeItem(wt) {
  const item = wt && typeof wt === 'object' ? wt : {};
  const id = String(item.id ?? item.worktreeId ?? item.branch ?? item.path ?? '').trim();
  const branch = String(item.branch ?? item.branchName ?? item.ref ?? '').trim();
  const label = String(item.label ?? item.name ?? '').trim();
  const path = String(item.path ?? item.worktreePath ?? item.dir ?? '').trim();
  const baseRef = String(item.baseRef ?? item.base ?? '').trim();
  const dirtyFilesCount = Array.isArray(item.dirtyFiles) ? item.dirtyFiles.length : 0;
  const changedRaw = item.changedFiles;
  const changedCount = Array.isArray(changedRaw)
    ? changedRaw.length
    : Number.isFinite(Number(changedRaw))
      ? Number(changedRaw)
      : Number.isFinite(Number(item.changedCount))
        ? Number(item.changedCount)
        : Number.isFinite(Number(item.fileCount))
          ? Number(item.fileCount)
          : dirtyFilesCount;
  const dirty = Boolean(item.dirty ?? item.isDirty ?? dirtyFilesCount > 0);
  const aheadRaw = Number(item.ahead);
  const ahead = Number.isFinite(aheadRaw) && aheadRaw > 0 ? aheadRaw : 0;
  const createdAt = item.createdAt || null;

  return {
    id,
    branch,
    label,
    path,
    baseRef,
    dirty,
    changedFiles: Math.max(0, changedCount || 0),
    ahead,
    createdAt,
    exists: item.exists !== false,
    status: String(item.status || '').trim(),
  };
}

function createErrorBannerElement(errorInfo, { onDismiss, compact = false } = {}) {
  const banner = document.createElement('div');
  banner.className = 'inline-status-notice tone-err';
  banner.setAttribute('role', 'alert');
  banner.style.borderColor = 'var(--danger-border)';
  banner.style.background = 'var(--danger-soft)';
  banner.style.boxShadow = 'none';

  const row = document.createElement('div');
  row.className = 'inline-status-notice-row';
  row.style.flexWrap = 'wrap';
  row.style.alignItems = 'flex-start';

  const badge = document.createElement('span');
  badge.className = 'inline-status-notice-badge';
  badge.textContent = errorInfo.badge;

  const msgEl = document.createElement('span');
  msgEl.style.flex = '1 1 200px';
  msgEl.style.minWidth = '0';
  msgEl.style.color = 'var(--danger)';
  msgEl.style.fontSize = '12px';
  msgEl.style.lineHeight = '1.45';
  msgEl.style.overflowWrap = 'anywhere';
  msgEl.textContent = errorInfo.message;

  row.append(badge, msgEl);

  if (typeof onDismiss === 'function') {
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'inline-card-btn';
    closeBtn.style.height = '22px';
    closeBtn.style.padding = '0 7px';
    closeBtn.textContent = '关闭';
    closeBtn.setAttribute('aria-label', '关闭错误提示');
    closeBtn.addEventListener('click', onDismiss);
    row.appendChild(closeBtn);
  }

  banner.appendChild(row);

  if (Array.isArray(errorInfo.files) && errorInfo.files.length > 0) {
    const body = document.createElement('div');
    body.className = 'inline-status-notice-body';
    body.style.borderTopColor = 'var(--danger-border)';
    body.style.background = 'var(--bg-canvas)';
    body.style.gap = '4px';

    const label = document.createElement('div');
    label.className = 'agent-modal-meta';
    label.style.color = 'var(--danger)';
    label.textContent = errorInfo.isConflict
      ? `冲突文件（${errorInfo.files.length}）：`
      : errorInfo.isDirty
        ? `未提交文件（${errorInfo.files.length}）：`
        : `涉及文件（${errorInfo.files.length}）：`;

    const listEl = document.createElement('div');
    listEl.style.display = 'flex';
    listEl.style.flexDirection = 'column';
    listEl.style.gap = '2px';
    listEl.style.maxHeight = compact ? '120px' : '160px';
    listEl.style.overflowY = 'auto';
    listEl.style.fontFamily = 'var(--font-mono)';
    listEl.style.fontSize = '11px';
    listEl.style.color = 'var(--text)';

    const shown = errorInfo.files.slice(0, MAX_ERROR_FILES);
    for (const file of shown) {
      const line = document.createElement('div');
      line.style.overflowWrap = 'anywhere';
      line.textContent = `• ${file}`;
      listEl.appendChild(line);
    }

    body.append(label, listEl);

    if (errorInfo.files.length > MAX_ERROR_FILES) {
      const more = document.createElement('div');
      more.className = 'agent-modal-meta';
      more.textContent = `…另有 ${errorInfo.files.length - MAX_ERROR_FILES} 个文件未展开`;
      body.appendChild(more);
    }

    banner.appendChild(body);
  }

  return banner;
}

function createDiffViewerElement(diffInfo) {
  const wrap = document.createElement('div');
  wrap.className = 'agent-modal-detail';
  wrap.style.boxShadow = 'none';

  const head = document.createElement('div');
  head.className = 'agent-modal-toolbar';

  const title = document.createElement('span');
  title.className = 'agent-modal-meta';
  title.textContent =
    diffInfo.fileCount !== null ? `差异预览 · ${diffInfo.fileCount} 个变更文件` : '差异预览';

  const statsEl = document.createElement('span');
  statsEl.className = 'inline-diff-stats tabular-nums';
  if (diffInfo.additions !== null || diffInfo.deletions !== null) {
    const addSpan = document.createElement('span');
    addSpan.className = 'diff-stat-add';
    addSpan.textContent = `+${diffInfo.additions ?? 0}`;
    const delSpan = document.createElement('span');
    delSpan.className = 'diff-stat-del';
    delSpan.textContent = `-${diffInfo.deletions ?? 0}`;
    statsEl.append(addSpan, delSpan);
  }

  head.append(title, statsEl);
  wrap.appendChild(head);

  const rawText = String(diffInfo.text || '');
  if (!rawText.trim()) {
    const note = document.createElement('div');
    note.className = 'inline-diff-note';
    note.textContent = '当前 Worktree 无代码差异';
    wrap.appendChild(note);
    return wrap;
  }

  const allLines = rawText.split(/\r?\n/);
  const previewLines = [];
  let charCount = 0;
  let truncatedByClient = false;

  for (let i = 0; i < allLines.length; i += 1) {
    if (i >= MAX_DIFF_PREVIEW_LINES) {
      truncatedByClient = true;
      break;
    }
    const line = allLines[i];
    if (charCount + line.length > MAX_DIFF_PREVIEW_CHARS && previewLines.length > 0) {
      truncatedByClient = true;
      break;
    }
    previewLines.push(line);
    charCount += line.length + 1;
  }

  const diffBox = document.createElement('div');
  diffBox.className = 'diff-body';
  diffBox.style.maxHeight = '320px';
  diffBox.style.border = '1px solid var(--border)';
  diffBox.style.borderRadius = 'var(--radius-xs)';
  diffBox.style.boxShadow = 'none';

  for (const line of previewLines) {
    const lineEl = document.createElement('div');
    const cls = diffLineClass(line);
    lineEl.className = cls ? `diff-line ${cls}` : 'diff-line';
    lineEl.textContent = line === '' ? ' ' : line;
    diffBox.appendChild(lineEl);
  }

  wrap.appendChild(diffBox);

  if (truncatedByClient || diffInfo.truncatedByServer) {
    const note = document.createElement('div');
    note.className = 'inline-diff-note';
    note.textContent = truncatedByClient
      ? `（差异预览已截断：显示前 ${previewLines.length} 行，共 ${allLines.length} 行）`
      : '（差异较长，服务端已截断显示）';
    wrap.appendChild(note);
  }

  return wrap;
}

export function initWorktreeModal({ openAgentModal, onActivateWorktree, onMerged } = {}) {
  function openWorktreeModal({ repoRoot: initialRepoRoot } = {}) {
    if (typeof openAgentModal !== 'function') {
      return null;
    }

    let repoRoot = typeof initialRepoRoot === 'string' ? initialRepoRoot.trim() : '';
    let worktrees = [];
    let isLoading = false;
    let isCreating = false;
    let loadSeq = 0;
    let bannerError = null;
    let expandedDiffId = null;
    let diffLoadingId = null;
    let activatingId = null;
    const diffCache = new Map();
    const cardErrors = new Map();
    const deleteAfterMap = new Map();
    const busyIds = new Set();
    const confirmDiscardIds = new Set();
    const confirmTimers = new Map();

    const clearConfirmTimer = (id) => {
      const timer = confirmTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        confirmTimers.delete(id);
      }
    };

    const modal = openAgentModal({
      id: 'worktree-modal-overlay',
      title: 'Git Worktree 隔离管理',
      type: 'worktree',
      onCleanup: () => {
        for (const timer of confirmTimers.values()) {
          clearTimeout(timer);
        }
        confirmTimers.clear();
        confirmDiscardIds.clear();
      },
    });

    const closeModal = () => {
      if (!modal.isOpen()) return;
      if (typeof modal.close === 'function') {
        modal.close();
        return;
      }
      const closeBtn = modal.overlay?.querySelector?.('.modal-header .icon-btn');
      if (closeBtn && typeof closeBtn.click === 'function') {
        closeBtn.click();
        return;
      }
      modal.overlay?.click?.();
    };

    // Toolbar
    const toolbar = document.createElement('div');
    toolbar.className = 'agent-modal-toolbar';

    const metaEl = document.createElement('span');
    metaEl.className = 'agent-modal-meta';
    metaEl.textContent = '正在加载 Worktree 列表…';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'ghost-button small-button';
    refreshBtn.textContent = '刷新';

    toolbar.append(metaEl, refreshBtn);

    // Top-level conflict / dirty-repo / load error banner slot
    const bannerSlot = document.createElement('div');
    bannerSlot.style.display = 'flex';
    bannerSlot.style.flexDirection = 'column';
    bannerSlot.style.gap = '6px';
    bannerSlot.hidden = true;

    // Create Worktree form
    const form = document.createElement('form');
    form.className = 'agent-form-card';
    form.style.boxShadow = 'none';

    const formTitle = document.createElement('div');
    formTitle.className = 'settings-section-title';
    formTitle.textContent = '新建隔离 Worktree';

    const grid = document.createElement('div');
    grid.className = 'agent-form-grid';

    const makeField = (labelText, inputEl) => {
      const wrap = document.createElement('label');
      wrap.className = 'agent-form-field';
      const lbl = document.createElement('span');
      lbl.className = 'agent-form-label';
      lbl.textContent = labelText;
      wrap.append(lbl, inputEl);
      return wrap;
    };

    const labelInput = document.createElement('input');
    labelInput.type = 'text';
    labelInput.className = 'model-custom-input';
    labelInput.placeholder = '例如 feat-auth 或 refactor-ui';
    labelInput.setAttribute('aria-label', 'Worktree 标签');

    const baseRefInput = document.createElement('input');
    baseRefInput.type = 'text';
    baseRefInput.className = 'model-custom-input';
    baseRefInput.value = 'HEAD';
    baseRefInput.placeholder = 'HEAD';
    baseRefInput.setAttribute('aria-label', '基准引用 baseRef');

    grid.append(
      makeField('标签（label）', labelInput),
      makeField('基准引用（baseRef，默认 HEAD）', baseRefInput)
    );

    const formActions = document.createElement('div');
    formActions.style.display = 'flex';
    formActions.style.alignItems = 'center';
    formActions.style.justifyContent = 'flex-end';
    formActions.style.gap = '8px';

    const createBtn = document.createElement('button');
    createBtn.type = 'submit';
    createBtn.className = 'inline-card-btn is-primary';
    createBtn.textContent = '创建隔离 Worktree';
    formActions.appendChild(createBtn);

    form.append(formTitle, grid, formActions);

    // Worktree list container
    const listEl = document.createElement('div');
    listEl.className = 'agent-modal-list';

    modal.body.append(toolbar, bannerSlot, form, listEl);

    const renderBanner = () => {
      if (!modal.isOpen()) return;
      bannerSlot.textContent = '';
      if (!bannerError) {
        bannerSlot.hidden = true;
        return;
      }
      bannerSlot.hidden = false;
      bannerSlot.appendChild(
        createErrorBannerElement(bannerError, {
          onDismiss: () => {
            bannerError = null;
            renderBanner();
          },
        })
      );
    };

    const updateCreateBusy = (busy) => {
      isCreating = busy;
      labelInput.disabled = busy;
      baseRefInput.disabled = busy;
      createBtn.disabled = busy;
      createBtn.textContent = busy ? '创建中…' : '创建隔离 Worktree';
    };

    const renderList = () => {
      if (!modal.isOpen()) return;
      listEl.textContent = '';

      if (isLoading && worktrees.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = '正在读取 Worktree 列表…';
        listEl.appendChild(empty);
        return;
      }

      const repoSuffix = repoRoot ? ` · ${repoRoot}` : '';
      metaEl.textContent = `共 ${worktrees.length} 个隔离 Worktree${repoSuffix}`;

      if (!worktrees.length) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = bannerError
          ? '无法加载 Worktree 列表，请检查上方错误信息'
          : '当前仓库暂无隔离 Worktree，可在上方新建一个';
        listEl.appendChild(empty);
        return;
      }

      for (const wt of worktrees) {
        const wtId = wt.id;
        const isBusy = busyIds.has(wtId);
        const isDiffOpen = expandedDiffId === wtId;
        const cardError = cardErrors.get(wtId) || null;
        const isConfirmingDiscard = confirmDiscardIds.has(wtId);

        const card = document.createElement('div');
        card.className = 'agent-modal-card';
        card.style.boxShadow = 'none';

        const head = document.createElement('div');
        head.className = 'agent-modal-card-head';
        head.style.flexWrap = 'wrap';
        head.style.alignItems = 'flex-start';

        const main = document.createElement('div');
        main.className = 'agent-modal-card-main';
        main.style.minWidth = '200px';

        const titleRow = document.createElement('div');
        titleRow.className = 'agent-modal-card-title-row';

        const branchEl = document.createElement('span');
        branchEl.className = 'agent-modal-card-title';
        branchEl.style.fontFamily = 'var(--font-mono)';
        branchEl.textContent = wt.branch || wt.label || wtId;
        titleRow.appendChild(branchEl);

        if (wt.label && wt.label !== wt.branch) {
          const labelPill = document.createElement('span');
          labelPill.className = 'agent-status-pill';
          labelPill.textContent = wt.label;
          titleRow.appendChild(labelPill);
        }

        const statePill = document.createElement('span');
        if (wt.dirty) {
          statePill.className = 'agent-status-pill is-warn tabular-nums';
          statePill.textContent =
            wt.changedFiles > 0 ? `有未提交改动 · ${wt.changedFiles} 文件` : '有未提交改动';
        } else if (wt.changedFiles > 0) {
          statePill.className = 'agent-status-pill is-ok tabular-nums';
          statePill.textContent = `${wt.changedFiles} 个变更文件`;
        } else {
          statePill.className = 'agent-status-pill';
          statePill.textContent = '干净';
        }
        titleRow.appendChild(statePill);

        if (wt.baseRef) {
          const basePill = document.createElement('span');
          basePill.className = 'agent-status-pill';
          basePill.textContent = `基于 ${wt.baseRef}`;
          titleRow.appendChild(basePill);
        }

        if (wt.ahead > 0) {
          const aheadPill = document.createElement('span');
          aheadPill.className = 'agent-status-pill tabular-nums';
          aheadPill.textContent = `领先 ${wt.ahead}`;
          titleRow.appendChild(aheadPill);
        }

        const sub = document.createElement('div');
        sub.className = 'agent-modal-card-sub';
        const timeStr = wt.createdAt
          ? new Date(wt.createdAt).toLocaleString('zh-CN', { hour12: false })
          : '';
        sub.textContent = `${wt.path || wtId}${timeStr ? `  ·  ${timeStr}` : ''}`;

        main.append(titleRow, sub);

        const actions = document.createElement('div');
        actions.className = 'agent-modal-card-actions';
        actions.style.flexWrap = 'wrap';

        if (wt.exists !== false) {
          const activateBtn = document.createElement('button');
          activateBtn.type = 'button';
          activateBtn.className = 'inline-card-btn';
          activateBtn.disabled = isBusy;
          activateBtn.textContent =
            activatingId === wtId ? '切换中…' : '在此 Worktree 中工作';
          activateBtn.addEventListener('click', () => void handleActivate(wt));
          actions.appendChild(activateBtn);
        }

        const diffBtn = document.createElement('button');
        diffBtn.type = 'button';
        diffBtn.className = 'inline-card-btn';
        diffBtn.disabled = isBusy && diffLoadingId !== wtId;
        diffBtn.textContent =
          diffLoadingId === wtId ? '加载中…' : isDiffOpen ? '收起 Diff' : '查看 Diff';
        diffBtn.addEventListener('click', () => void handleToggleDiff(wt));

        const deleteAfterWrap = document.createElement('label');
        deleteAfterWrap.className = 'agent-inline-check';
        deleteAfterWrap.style.whiteSpace = 'nowrap';
        const deleteAfterCheck = document.createElement('input');
        deleteAfterCheck.type = 'checkbox';
        deleteAfterCheck.checked = Boolean(deleteAfterMap.get(wtId));
        deleteAfterCheck.disabled = isBusy;
        deleteAfterCheck.addEventListener('change', () => {
          deleteAfterMap.set(wtId, deleteAfterCheck.checked);
        });
        const deleteAfterText = document.createElement('span');
        deleteAfterText.textContent = '合并后删除';
        deleteAfterWrap.append(deleteAfterCheck, deleteAfterText);

        const mergeBtn = document.createElement('button');
        mergeBtn.type = 'button';
        mergeBtn.className = 'inline-card-btn is-primary';
        mergeBtn.disabled = isBusy;
        mergeBtn.textContent = '合并回主分支';
        mergeBtn.addEventListener('click', () => void handleMerge(wt));

        const discardBtn = document.createElement('button');
        discardBtn.type = 'button';
        discardBtn.className = `inline-card-btn${isConfirmingDiscard ? ' is-confirming' : ' is-danger'}`;
        discardBtn.disabled = isBusy;
        discardBtn.textContent = isConfirmingDiscard ? '确认丢弃？' : '丢弃';
        discardBtn.addEventListener('click', () => void handleDiscard(wt));

        actions.append(diffBtn, deleteAfterWrap, mergeBtn, discardBtn);
        head.append(main, actions);
        card.appendChild(head);

        if (cardError) {
          const errWrap = document.createElement('div');
          errWrap.style.padding = '0 12px 10px';
          errWrap.appendChild(
            createErrorBannerElement(cardError, {
              compact: true,
              onDismiss: () => {
                cardErrors.delete(wtId);
                renderList();
              },
            })
          );
          card.appendChild(errWrap);
        }

        if (isDiffOpen) {
          if (diffLoadingId === wtId) {
            const loadingBox = document.createElement('div');
            loadingBox.className = 'agent-modal-detail';
            const note = document.createElement('div');
            note.className = 'agent-modal-meta';
            note.textContent = '正在读取 Diff…';
            loadingBox.appendChild(note);
            card.appendChild(loadingBox);
          } else if (diffCache.has(wtId)) {
            card.appendChild(createDiffViewerElement(diffCache.get(wtId)));
          }
        }

        listEl.appendChild(card);
      }
    };

    const loadWorktrees = async ({ keepBanner = false } = {}) => {
      const seq = ++loadSeq;
      isLoading = true;
      refreshBtn.disabled = true;
      if (!keepBanner) {
        bannerError = null;
        renderBanner();
      }
      renderList();

      try {
        const res = await api.listWorktrees(repoRoot || undefined);
        if (!modal.isOpen() || seq !== loadSeq) return;
        if (typeof res?.repoRoot === 'string' && res.repoRoot.trim()) {
          repoRoot = res.repoRoot.trim();
        }
        const rawList = Array.isArray(res)
          ? res
          : Array.isArray(res?.worktrees)
            ? res.worktrees
            : [];
        worktrees = rawList.map(normalizeWorktreeItem).filter((item) => item.id);
        const liveIds = new Set(worktrees.map((item) => item.id));
        if (expandedDiffId && !liveIds.has(expandedDiffId)) {
          expandedDiffId = null;
        }
        for (const cachedId of Array.from(diffCache.keys())) {
          if (!liveIds.has(cachedId)) diffCache.delete(cachedId);
        }
        for (const errId of Array.from(cardErrors.keys())) {
          if (!liveIds.has(errId)) cardErrors.delete(errId);
        }
      } catch (err) {
        if (!modal.isOpen() || seq !== loadSeq) return;
        bannerError = extractErrorInfo(err, '加载 Worktree 列表失败');
        metaEl.textContent = `加载失败：${bannerError.message}`;
        renderBanner();
      } finally {
        if (seq === loadSeq) {
          isLoading = false;
          refreshBtn.disabled = false;
          if (modal.isOpen()) renderList();
        }
      }
    };

    const handleCreate = async (event) => {
      event.preventDefault();
      if (isCreating) return;

      const label = labelInput.value.trim();
      const baseRef = baseRefInput.value.trim() || 'HEAD';

      bannerError = null;
      renderBanner();
      updateCreateBusy(true);

      try {
        const res = await api.createWorktree({
          repoRoot: repoRoot || undefined,
          label: label || undefined,
          baseRef,
        });
        if (!modal.isOpen()) return;
        if (typeof res?.repoRoot === 'string' && res.repoRoot.trim()) {
          repoRoot = res.repoRoot.trim();
        }
        const created = res?.worktree || res;
        const createdName = created?.branch || created?.label || label || 'Worktree';
        labelInput.value = '';
        baseRefInput.value = 'HEAD';
        showToast(`已创建隔离 Worktree：${createdName}`, 'success', 2200);
        await loadWorktrees();
      } catch (err) {
        if (!modal.isOpen()) return;
        bannerError = extractErrorInfo(err, '创建 Worktree 失败');
        renderBanner();
        showToast(bannerError.message, 'error', 3400);
      } finally {
        if (modal.isOpen()) updateCreateBusy(false);
      }
    };

    const handleToggleDiff = async (wt) => {
      const wtId = wt.id;
      if (expandedDiffId === wtId && diffLoadingId !== wtId) {
        expandedDiffId = null;
        renderList();
        return;
      }

      expandedDiffId = wtId;
      diffLoadingId = wtId;
      cardErrors.delete(wtId);
      renderList();

      try {
        const res = await api.getWorktreeDiff(wtId);
        if (!modal.isOpen()) return;
        diffCache.set(wtId, normalizeDiffPayload(res));
      } catch (err) {
        if (!modal.isOpen()) return;
        const info = extractErrorInfo(err, '读取 Diff 失败');
        cardErrors.set(wtId, info);
        if (expandedDiffId === wtId) expandedDiffId = null;
        showToast(info.message, 'error', 3200);
      } finally {
        if (diffLoadingId === wtId) diffLoadingId = null;
        if (modal.isOpen()) renderList();
      }
    };

    const handleActivate = async (wt) => {
      const wtId = wt.id;
      if (busyIds.has(wtId)) return;

      busyIds.add(wtId);
      activatingId = wtId;
      cardErrors.delete(wtId);
      bannerError = null;
      renderBanner();
      renderList();

      try {
        const res = await api.activateWorktree(wtId);
        const displayName =
          res?.activeWorkspaceName || wt.branch || wt.label || wt.path || wtId;
        onActivateWorktree?.(res);
        closeModal();
        showToast(`已切换至隔离 Worktree：${displayName}`, 'success', 2600);
      } catch (err) {
        if (!modal.isOpen()) return;
        const rawInfo = extractErrorInfo(err, '切换至隔离 Worktree 失败');
        const info = rawInfo.isStreamingLock
          ? {
              ...rawInfo,
              badge: '正在流式输出 (409)',
              message: '当前正在流式输出，无法切换工作区',
            }
          : rawInfo;
        cardErrors.set(wtId, info);
        showToast(info.message, 'error', 3600);
      } finally {
        if (activatingId === wtId) activatingId = null;
        busyIds.delete(wtId);
        if (modal.isOpen()) renderList();
      }
    };

    const handleMerge = async (wt) => {
      const wtId = wt.id;
      if (busyIds.has(wtId)) return;

      const deleteAfter = Boolean(deleteAfterMap.get(wtId));
      busyIds.add(wtId);
      cardErrors.delete(wtId);
      bannerError = null;
      renderBanner();
      renderList();

      try {
        const res = await api.mergeWorktree(wtId, { deleteAfter });
        if (!modal.isOpen()) return;
        const displayName = wt.branch || wt.label || wtId;
        const mergedNote = deleteAfter || res?.deleted ? '并已删除' : '';
        showToast(`已合并 ${displayName}${mergedNote}`, 'success', 2400);
        diffCache.delete(wtId);
        if (expandedDiffId === wtId) expandedDiffId = null;
        onMerged?.(res);
        await loadWorktrees();
      } catch (err) {
        if (!modal.isOpen()) return;
        const info = extractErrorInfo(err, '合并 Worktree 失败');
        cardErrors.set(wtId, info);
        showToast(
          info.status === 409 && info.files.length > 0
            ? `${info.badge}：${info.files.slice(0, 3).join(', ')}${info.files.length > 3 ? '…' : ''}`
            : info.message,
          'error',
          4000
        );
      } finally {
        busyIds.delete(wtId);
        if (modal.isOpen()) renderList();
      }
    };

    const handleDiscard = async (wt) => {
      const wtId = wt.id;
      if (busyIds.has(wtId)) return;

      if (!confirmDiscardIds.has(wtId)) {
        confirmDiscardIds.add(wtId);
        clearConfirmTimer(wtId);
        confirmTimers.set(
          wtId,
          setTimeout(() => {
            confirmTimers.delete(wtId);
            if (confirmDiscardIds.delete(wtId) && modal.isOpen()) {
              renderList();
            }
          }, CONFIRM_RESET_MS)
        );
        renderList();
        return;
      }

      clearConfirmTimer(wtId);
      confirmDiscardIds.delete(wtId);
      busyIds.add(wtId);
      cardErrors.delete(wtId);
      renderList();

      try {
        await api.discardWorktree(wtId);
        if (!modal.isOpen()) return;
        const displayName = wt.branch || wt.label || wtId;
        diffCache.delete(wtId);
        deleteAfterMap.delete(wtId);
        if (expandedDiffId === wtId) expandedDiffId = null;
        showToast(`已丢弃 Worktree：${displayName}`, 'info', 2200);
        await loadWorktrees();
      } catch (err) {
        if (!modal.isOpen()) return;
        const info = extractErrorInfo(err, '丢弃 Worktree 失败');
        cardErrors.set(wtId, info);
        showToast(info.message, 'error', 3600);
      } finally {
        busyIds.delete(wtId);
        if (modal.isOpen()) renderList();
      }
    };

    form.addEventListener('submit', (event) => void handleCreate(event));
    refreshBtn.addEventListener('click', () => void loadWorktrees());

    void loadWorktrees();
    return modal;
  }

  return { openWorktreeModal };
}
