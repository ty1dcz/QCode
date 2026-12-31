// Q — Best-of-N Parallel Candidate Comparison Modal (flat DOM, zero innerHTML, XSS-safe)
import * as defaultApi from './api.js';
import { showToast } from './state.js';

const POLL_INTERVAL_MS = 1200;
const CONFIRM_RESET_MS = 4000;
const MAX_DIFF_PREVIEW_LINES = 500;
const MAX_DIFF_PREVIEW_CHARS = 80000;
const MAX_ERROR_FILES = 50;

const CANDIDATE_LETTERS = ['A', 'B', 'C', 'D'];
const DEFAULT_STRATEGY_HINTS = [
  '方案 A：最小保守改动',
  '方案 B：清晰模块化重构',
  '方案 C：全面边界处理与健壮性增强',
  '方案 D：简洁高性能实现',
];

function encodeId(id) {
  return encodeURIComponent(String(id ?? ''));
}

async function fallbackRequestJson(url, { method = 'GET', body } = {}) {
  const response = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await response.json().catch(() => null)
    : null;
  if (!response.ok) {
    const err = new Error(
      data?.error || data?.message || response.statusText || `HTTP ${response.status}`
    );
    err.status = response.status;
    err.code = data?.code || null;
    err.data = data;
    throw err;
  }
  return data;
}

function createApiAdapter(apiClient) {
  const client = apiClient && typeof apiClient === 'object' ? apiClient : defaultApi;
  return {
    getModels: () =>
      typeof client.getModels === 'function'
        ? client.getModels()
        : fallbackRequestJson('/api/models'),
    listRuns: () =>
      typeof client.listBestOfNRuns === 'function'
        ? client.listBestOfNRuns()
        : typeof client.listBestOfN === 'function'
          ? client.listBestOfN()
          : fallbackRequestJson('/api/best-of-n'),
    startRun: (payload) =>
      typeof client.startBestOfNRun === 'function'
        ? client.startBestOfNRun(payload)
        : typeof client.startBestOfN === 'function'
          ? client.startBestOfN(payload)
          : fallbackRequestJson('/api/best-of-n', { method: 'POST', body: payload }),
    getRun: (runId) =>
      typeof client.getBestOfNRun === 'function'
        ? client.getBestOfNRun(runId)
        : typeof client.getBestOfN === 'function'
          ? client.getBestOfN(runId)
          : fallbackRequestJson(`/api/best-of-n/${encodeId(runId)}`),
    pickWinner: (runId, payload) =>
      typeof client.pickBestOfNWinner === 'function'
        ? client.pickBestOfNWinner(runId, payload)
        : typeof client.pickBestOfN === 'function'
          ? client.pickBestOfN(runId, payload)
          : fallbackRequestJson(`/api/best-of-n/${encodeId(runId)}/pick`, {
              method: 'POST',
              body: payload,
            }),
    discardRun: (runId) =>
      typeof client.discardBestOfNRun === 'function'
        ? client.discardBestOfNRun(runId)
        : typeof client.discardBestOfN === 'function'
          ? client.discardBestOfN(runId)
          : fallbackRequestJson(`/api/best-of-n/${encodeId(runId)}/discard`, {
              method: 'POST',
            }),
    abortRun: (runId) =>
      typeof client.abortBestOfNRun === 'function'
        ? client.abortBestOfNRun(runId)
        : typeof client.abortBestOfN === 'function'
          ? client.abortBestOfN(runId)
          : fallbackRequestJson(`/api/best-of-n/${encodeId(runId)}/abort`, {
              method: 'POST',
            }),
  };
}

function extractFileList(lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const raw =
        typeof item === 'string'
          ? item
          : item && typeof item === 'object'
            ? item.path ?? item.relPath ?? item.file ?? item.name ?? ''
            : '';
      const trimmed = String(raw || '').trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function extractErrorInfo(err, fallback = '操作失败') {
  const data = err?.data && typeof err.data === 'object' ? err.data : null;
  const status = Number(err?.status) || 0;
  const code = String(err?.code || data?.code || '').trim();
  const message =
    String(err?.message || data?.error || data?.message || fallback).trim() || fallback;
  const files = extractFileList([
    data?.conflicts,
    data?.conflictFiles,
    data?.dirtyFiles,
    data?.uncommittedFiles,
  ]);
  const lower = `${code} ${message}`.toLowerCase();
  const isConflict =
    lower.includes('conflict') ||
    message.includes('冲突') ||
    Array.isArray(data?.conflicts);
  const isDirty =
    lower.includes('dirty') ||
    lower.includes('uncommitted') ||
    message.includes('未提交') ||
    Array.isArray(data?.dirtyFiles);

  let badge = '操作失败';
  if (status === 409) {
    if (isConflict) badge = '合并冲突 (409)';
    else if (isDirty) badge = '主仓库有未提交改动 (409)';
    else badge = '状态冲突 (409)';
  } else if (status > 0) {
    badge = `请求失败 (${status})`;
  }

  return { status, code, message, badge, files, isConflict, isDirty };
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
        ? `主仓库未提交文件（${errorInfo.files.length}）：`
        : `涉及文件（${errorInfo.files.length}）：`;

    const listEl = document.createElement('div');
    listEl.style.display = 'flex';
    listEl.style.flexDirection = 'column';
    listEl.style.gap = '2px';
    listEl.style.maxHeight = compact ? '110px' : '150px';
    listEl.style.overflowY = 'auto';
    listEl.style.fontFamily = 'var(--font-mono)';
    listEl.style.fontSize = '11px';
    listEl.style.color = 'var(--text)';

    for (const file of errorInfo.files.slice(0, MAX_ERROR_FILES)) {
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

function classifyDiffLine(line) {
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
    return 'is-meta diff-meta';
  }
  if (line.startsWith('@@')) return 'is-hunk diff-hunk';
  if (line.startsWith('+')) return 'is-add diff-add';
  if (line.startsWith('-')) return 'is-del diff-del';
  return '';
}

function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '—';
  if (value < 1000) return `${Math.round(value)}ms`;
  const sec = value / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${rem}s`;
}

function formatRunStatus(status) {
  switch (status) {
    case 'running':
      return { text: '并行运行中', cls: 'is-warn' };
    case 'completed':
      return { text: '待选择方案', cls: 'is-ok' };
    case 'merged':
      return { text: '已采用并合并', cls: 'is-ok' };
    case 'aborted':
      return { text: '已中止', cls: 'is-warn' };
    case 'discarded':
      return { text: '已全部丢弃', cls: '' };
    case 'failed':
      return { text: '执行失败', cls: 'is-err' };
    default:
      return { text: String(status || '未知'), cls: '' };
  }
}

function formatCandidateStatus(status) {
  switch (status) {
    case 'queued':
      return { text: '排队中', cls: '' };
    case 'running':
      return { text: '运行中', cls: 'is-warn' };
    case 'done':
      return { text: '已完成', cls: 'is-ok' };
    case 'aborted':
      return { text: '已中止', cls: 'is-warn' };
    case 'error':
      return { text: '失败', cls: 'is-err' };
    default:
      return { text: String(status || '未知'), cls: '' };
  }
}

function createUnifiedDiffElement({ diff, diffTruncated, collapsed, onToggle }) {
  const wrap = document.createElement('div');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '6px';

  const rawText = String(diff || '');
  const hasDiff = rawText.trim().length > 0;

  const head = document.createElement('div');
  head.style.display = 'flex';
  head.style.alignItems = 'center';
  head.style.justifyContent = 'space-between';
  head.style.gap = '8px';

  const title = document.createElement('span');
  title.className = 'agent-modal-meta';
  title.textContent = hasDiff ? 'Unified Diff 差异' : '代码差异';

  head.appendChild(title);

  if (hasDiff) {
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'inline-card-btn';
    toggleBtn.style.height = '22px';
    toggleBtn.style.padding = '0 8px';
    toggleBtn.textContent = collapsed ? '展开 Diff' : '收起 Diff';
    toggleBtn.addEventListener('click', onToggle);
    head.appendChild(toggleBtn);
  }

  wrap.appendChild(head);

  if (!hasDiff) {
    const empty = document.createElement('div');
    empty.className = 'inline-diff-note';
    empty.style.border = '1px solid var(--border)';
    empty.style.borderRadius = 'var(--radius-xs)';
    empty.textContent = '暂无代码改动';
    wrap.appendChild(empty);
    return wrap;
  }

  if (collapsed) {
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
  diffBox.className = 'diff-body best-of-n-diff-body';
  diffBox.style.maxHeight = '340px';
  diffBox.style.overflow = 'auto';
  diffBox.style.border = '1px solid var(--border)';
  diffBox.style.borderRadius = 'var(--radius-xs)';
  diffBox.style.background = 'var(--bg-code)';
  diffBox.style.fontFamily = 'var(--font-mono)';
  diffBox.style.fontSize = '11.5px';
  diffBox.style.lineHeight = '1.5';
  diffBox.style.boxShadow = 'none';

  for (const line of previewLines) {
    const lineEl = document.createElement('div');
    const cls = classifyDiffLine(line);
    lineEl.className = cls ? `diff-line ${cls}` : 'diff-line';
    lineEl.textContent = line === '' ? ' ' : line;
    diffBox.appendChild(lineEl);
  }

  wrap.appendChild(diffBox);

  if (truncatedByClient || diffTruncated) {
    const note = document.createElement('div');
    note.className = 'inline-diff-note';
    note.textContent = truncatedByClient
      ? `（差异预览已截断：显示前 ${previewLines.length} 行，共 ${allLines.length} 行）`
      : '（差异较长，服务端已安全截断至 64 KB）';
    wrap.appendChild(note);
  }

  return wrap;
}

/**
 * Initialize the Best-of-N Parallel Comparison Diff View modal controller.
 *
 * @param {Object} options
 * @param {(opts: { id: string, title: string, type: string, onCleanup?: () => void }) => { overlay: HTMLElement, body: HTMLElement, isOpen: () => boolean, close?: () => void }} options.openAgentModal
 * @param {Record<string, any>} [options.apiClient]
 * @param {(result: any) => void} [options.onMerged]
 * @returns {{ openBestOfNModal: (opts?: { task?: string, repoRoot?: string }) => any }}
 */
export function initBestOfNModal({ openAgentModal, apiClient, onMerged } = {}) {
  const api = createApiAdapter(apiClient);

  function openBestOfNModal({ task: initialTask = '', repoRoot: initialRepoRoot = '' } = {}) {
    if (typeof openAgentModal !== 'function') {
      return null;
    }

    const repoRoot = typeof initialRepoRoot === 'string' ? initialRepoRoot.trim() : '';
    let candidateCount = 2;
    const candidateDrafts = CANDIDATE_LETTERS.map((letter, idx) => ({
      label: `方案 ${letter}`,
      modelProfileId: '',
      strategyPrompt: DEFAULT_STRATEGY_HINTS[idx] || '',
    }));

    let currentModelName = '';
    /** @type {Array<{ id: string, name: string, model: string }>} */
    let modelProfiles = [];
    /** @type {Array<any>} */
    let runs = [];
    /** @type {string | null} */
    let selectedRunId = null;
    let isLoadingRuns = false;
    let isStarting = false;
    let pollTimer = null;
    let pollInFlight = false;
    let loadSeq = 0;

    let bannerError = null;
    const candidateErrors = new Map();
    const collapsedDiffKeys = new Set();
    const busyActions = new Set();
    const confirmDiscardRunIds = new Set();
    const confirmTimers = new Map();

    const clearPollTimer = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const clearConfirmTimer = (runId) => {
      const timer = confirmTimers.get(runId);
      if (timer) {
        clearTimeout(timer);
        confirmTimers.delete(runId);
      }
    };

    const modal = openAgentModal({
      id: 'best-of-n-modal-overlay',
      title: 'Best-of-N 并行方案对比',
      type: 'best-of-n',
      onCleanup: () => {
        clearPollTimer();
        for (const timer of confirmTimers.values()) {
          clearTimeout(timer);
        }
        confirmTimers.clear();
        confirmDiscardRunIds.clear();
      },
    });

    // Widen modal dialog cleanly for side-by-side multi-column diff comparison
    const dialogEl = modal.overlay?.querySelector?.('.agent-modal-dialog');
    if (dialogEl) {
      dialogEl.style.width = 'min(1200px, 96vw)';
      dialogEl.style.maxWidth = '96vw';
      dialogEl.style.maxHeight = '90dvh';
    }

    // --- Toolbar ---
    const toolbar = document.createElement('div');
    toolbar.className = 'agent-modal-toolbar';

    const metaEl = document.createElement('span');
    metaEl.className = 'agent-modal-meta';
    metaEl.textContent = '在独立 Git Worktree 中并行运行多个候选方案，对比 Diff 后一键采用合并';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'ghost-button small-button';
    refreshBtn.textContent = '刷新';

    toolbar.append(metaEl, refreshBtn);

    // --- Top Error Banner Slot ---
    const bannerSlot = document.createElement('div');
    bannerSlot.style.display = 'flex';
    bannerSlot.style.flexDirection = 'column';
    bannerSlot.style.gap = '6px';
    bannerSlot.hidden = true;

    // --- Composer Form ---
    const form = document.createElement('form');
    form.className = 'agent-form-card';
    form.style.boxShadow = 'none';

    const formHeader = document.createElement('div');
    formHeader.style.display = 'flex';
    formHeader.style.alignItems = 'center';
    formHeader.style.justifyContent = 'space-between';
    formHeader.style.flexWrap = 'wrap';
    formHeader.style.gap = '8px';

    const formTitle = document.createElement('div');
    formTitle.className = 'settings-section-title';
    formTitle.textContent = '新建 Best-of-N 并行任务';

    const countGroup = document.createElement('div');
    countGroup.style.display = 'inline-flex';
    countGroup.style.alignItems = 'center';
    countGroup.style.gap = '6px';

    const countLabel = document.createElement('span');
    countLabel.className = 'agent-form-label';
    countLabel.textContent = '并行方案数：';
    countGroup.appendChild(countLabel);

    /** @type {Map<number, HTMLButtonElement>} */
    const countButtons = new Map();
    for (const n of [2, 3, 4]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `inline-card-btn${n === candidateCount ? ' is-primary' : ''}`;
      btn.textContent = `${n} 方案`;
      btn.setAttribute('aria-pressed', n === candidateCount ? 'true' : 'false');
      btn.addEventListener('click', () => {
        if (isStarting || candidateCount === n) return;
        candidateCount = n;
        syncCountButtons();
        renderCandidateConfigGrid();
      });
      countButtons.set(n, btn);
      countGroup.appendChild(btn);
    }

    formHeader.append(formTitle, countGroup);

    const taskField = document.createElement('label');
    taskField.className = 'agent-form-field';
    const taskLabel = document.createElement('span');
    taskLabel.className = 'agent-form-label';
    taskLabel.textContent = '任务描述（所有候选 Agent 将在各自隔离的 Worktree 中独立完成此任务）';

    const taskInput = document.createElement('textarea');
    taskInput.className = 'model-custom-input';
    taskInput.rows = 3;
    taskInput.value = typeof initialTask === 'string' ? initialTask : '';
    taskInput.placeholder = '例如：重构 src/auth.js 的令牌校验逻辑，补充边界校验并确保测试全部通过…';
    taskInput.setAttribute('aria-label', 'Best-of-N 任务描述');
    taskInput.style.width = '100%';
    taskInput.style.minHeight = '72px';
    taskInput.style.resize = 'vertical';
    taskInput.style.padding = '8px 10px';
    taskInput.style.fontFamily = 'inherit';
    taskInput.style.lineHeight = '1.5';

    taskField.append(taskLabel, taskInput);

    const candidateConfigGrid = document.createElement('div');
    candidateConfigGrid.style.display = 'grid';
    candidateConfigGrid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(220px, 1fr))';
    candidateConfigGrid.style.gap = '10px';

    const formActions = document.createElement('div');
    formActions.style.display = 'flex';
    formActions.style.alignItems = 'center';
    formActions.style.justifyContent = 'space-between';
    formActions.style.flexWrap = 'wrap';
    formActions.style.gap = '8px';

    const formHint = document.createElement('span');
    formHint.className = 'agent-modal-meta';
    formHint.textContent = '提示：各候选方案互不干扰，主仓库工作区在采用合并前保持完全干净。';

    const startBtn = document.createElement('button');
    startBtn.type = 'submit';
    startBtn.className = 'inline-card-btn is-primary';
    startBtn.textContent = '并行启动对比';

    formActions.append(formHint, startBtn);
    form.append(formHeader, taskField, candidateConfigGrid, formActions);

    // --- Live Runs & Comparison Container ---
    const runsSection = document.createElement('div');
    runsSection.style.display = 'flex';
    runsSection.style.flexDirection = 'column';
    runsSection.style.gap = '12px';

    modal.body.append(toolbar, bannerSlot, form, runsSection);

    const syncCountButtons = () => {
      for (const [n, btn] of countButtons.entries()) {
        const active = n === candidateCount;
        btn.className = `inline-card-btn${active ? ' is-primary' : ''}`;
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.disabled = isStarting;
      }
    };

    const renderCandidateConfigGrid = () => {
      candidateConfigGrid.textContent = '';
      for (let i = 0; i < candidateCount; i += 1) {
        const draft = candidateDrafts[i];
        const card = document.createElement('div');
        card.style.display = 'flex';
        card.style.flexDirection = 'column';
        card.style.gap = '6px';
        card.style.padding = '10px';
        card.style.border = '1px solid var(--border)';
        card.style.borderRadius = 'var(--radius-sm)';
        card.style.background = 'var(--bg-canvas)';

        const titleRow = document.createElement('div');
        titleRow.style.display = 'flex';
        titleRow.style.alignItems = 'center';
        titleRow.style.justifyContent = 'space-between';
        titleRow.style.gap = '6px';

        const badge = document.createElement('span');
        badge.className = 'agent-status-pill';
        badge.textContent = draft.label;
        titleRow.appendChild(badge);

        const modelSelect = document.createElement('select');
        modelSelect.className = 'model-custom-input';
        modelSelect.style.height = '28px';
        modelSelect.style.fontSize = '12px';
        modelSelect.disabled = isStarting;
        modelSelect.setAttribute('aria-label', `${draft.label} 模型配置`);

        const defaultOpt = document.createElement('option');
        defaultOpt.value = '';
        defaultOpt.textContent = currentModelName
          ? `默认模型 (${currentModelName})`
          : '默认当前模型';
        modelSelect.appendChild(defaultOpt);

        for (const profile of modelProfiles) {
          const opt = document.createElement('option');
          opt.value = profile.id;
          const displayName = profile.name && profile.name !== profile.model
            ? `${profile.name} (${profile.model})`
            : profile.model || profile.id;
          opt.textContent = displayName;
          modelSelect.appendChild(opt);
        }
        modelSelect.value = draft.modelProfileId || '';
        modelSelect.addEventListener('change', () => {
          draft.modelProfileId = modelSelect.value;
        });

        const strategyInput = document.createElement('input');
        strategyInput.type = 'text';
        strategyInput.className = 'model-custom-input';
        strategyInput.style.height = '28px';
        strategyInput.style.fontSize = '12px';
        strategyInput.disabled = isStarting;
        strategyInput.value = draft.strategyPrompt;
        strategyInput.placeholder = '策略提示（可选）';
        strategyInput.setAttribute('aria-label', `${draft.label} 策略提示`);
        strategyInput.addEventListener('input', () => {
          draft.strategyPrompt = strategyInput.value;
        });

        card.append(titleRow, modelSelect, strategyInput);
        candidateConfigGrid.appendChild(card);
      }
    };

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

    const updateComposerBusy = (busy) => {
      isStarting = busy;
      taskInput.disabled = busy;
      startBtn.disabled = busy;
      startBtn.textContent = busy ? '启动中…' : '并行启动对比';
      syncCountButtons();
      renderCandidateConfigGrid();
    };

    const upsertRun = (updatedRun) => {
      if (!updatedRun || !updatedRun.id) return;
      const idx = runs.findIndex((r) => r.id === updatedRun.id);
      if (idx >= 0) {
        runs[idx] = updatedRun;
      } else {
        runs.unshift(updatedRun);
      }
      if (!selectedRunId) {
        selectedRunId = updatedRun.id;
      }
    };

    const ensurePolling = () => {
      if (!modal.isOpen()) {
        clearPollTimer();
        return;
      }
      const hasRunning = runs.some((r) => r.status === 'running');
      if (!hasRunning) {
        clearPollTimer();
        return;
      }
      if (pollTimer !== null) return;
      pollTimer = setInterval(() => {
        void pollRunningState();
      }, POLL_INTERVAL_MS);
    };

    const pollRunningState = async () => {
      if (!modal.isOpen() || pollInFlight) return;
      const runningRuns = runs.filter((r) => r.status === 'running');
      if (!runningRuns.length) {
        clearPollTimer();
        return;
      }
      pollInFlight = true;
      try {
        const res = await api.listRuns();
        if (!modal.isOpen()) return;
        const freshRuns = Array.isArray(res?.runs) ? res.runs : [];
        if (freshRuns.length > 0) {
          runs = freshRuns;
          if (!selectedRunId || !runs.some((r) => r.id === selectedRunId)) {
            selectedRunId = runs[0].id;
          }
        }
        renderRunsSection();
        ensurePolling();
      } catch {
        // Silent retry on transient polling hiccup.
      } finally {
        pollInFlight = false;
      }
    };

    const renderRunsSection = () => {
      if (!modal.isOpen()) return;
      runsSection.textContent = '';

      const runningCount = runs.filter((r) => r.status === 'running').length;
      metaEl.textContent = runs.length
        ? `共 ${runs.length} 次并行对比${runningCount > 0 ? ` · ${runningCount} 个运行中` : ''}`
        : '在独立 Git Worktree 中并行运行多个候选方案，对比 Diff 后一键采用合并';

      if (isLoadingRuns && runs.length === 0) {
        const loading = document.createElement('div');
        loading.className = 'agent-modal-empty';
        loading.textContent = '正在加载 Best-of-N 运行记录…';
        runsSection.appendChild(loading);
        return;
      }

      if (runs.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = '尚无并行对比记录，填写上方任务描述后点击「并行启动对比」开始';
        runsSection.appendChild(empty);
        return;
      }

      if (!selectedRunId || !runs.some((r) => r.id === selectedRunId)) {
        selectedRunId = runs[0].id;
      }

      // Run selector strip when multiple runs exist
      if (runs.length > 1) {
        const selectorBar = document.createElement('div');
        selectorBar.style.display = 'flex';
        selectorBar.style.flexWrap = 'wrap';
        selectorBar.style.alignItems = 'center';
        selectorBar.style.gap = '6px';

        const label = document.createElement('span');
        label.className = 'agent-modal-meta';
        label.textContent = '历史对比：';
        selectorBar.appendChild(label);

        for (const r of runs.slice(0, 12)) {
          const isSelected = r.id === selectedRunId;
          const st = formatRunStatus(r.status);
          const tab = document.createElement('button');
          tab.type = 'button';
          tab.className = `inline-card-btn${isSelected ? ' is-primary' : ''}`;
          tab.style.maxWidth = '260px';
          tab.style.overflow = 'hidden';
          tab.style.textOverflow = 'ellipsis';
          tab.style.whiteSpace = 'nowrap';
          const shortTask = String(r.task || '').replace(/\s+/g, ' ').slice(0, 26);
          tab.textContent = `${shortTask}${r.task?.length > 26 ? '…' : ''} · ${st.text}`;
          tab.title = `${r.task}\n状态: ${st.text}`;
          tab.addEventListener('click', () => {
            selectedRunId = r.id;
            renderRunsSection();
          });
          selectorBar.appendChild(tab);
        }

        runsSection.appendChild(selectorBar);
      }

      const activeRun = runs.find((r) => r.id === selectedRunId) || runs[0];
      if (!activeRun) return;

      const runStatusInfo = formatRunStatus(activeRun.status);
      const candidates = Array.isArray(activeRun.candidates) ? activeRun.candidates : [];
      const doneCount = candidates.filter(
        (c) => c.status === 'done' || c.status === 'error' || c.status === 'aborted'
      ).length;
      const runBusy = busyActions.has(activeRun.id);

      // --- Active Run Header ---
      const runHeaderCard = document.createElement('div');
      runHeaderCard.className = 'agent-modal-card';
      runHeaderCard.style.boxShadow = 'none';

      const runHead = document.createElement('div');
      runHead.className = 'agent-modal-card-head';
      runHead.style.flexWrap = 'wrap';
      runHead.style.alignItems = 'flex-start';

      const runMain = document.createElement('div');
      runMain.className = 'agent-modal-card-main';
      runMain.style.minWidth = '220px';

      const runTitleRow = document.createElement('div');
      runTitleRow.className = 'agent-modal-card-title-row';

      const runTitle = document.createElement('span');
      runTitle.className = 'agent-modal-card-title';
      runTitle.textContent = activeRun.task;

      const statusPill = document.createElement('span');
      statusPill.className = `agent-status-pill${runStatusInfo.cls ? ` ${runStatusInfo.cls}` : ''}`;
      statusPill.textContent = runStatusInfo.text;

      const progressPill = document.createElement('span');
      progressPill.className = 'agent-status-pill tabular-nums';
      progressPill.textContent = `${doneCount}/${candidates.length} 方案结束`;

      runTitleRow.append(runTitle, statusPill, progressPill);

      const runSub = document.createElement('div');
      runSub.className = 'agent-modal-card-sub';
      const createdTime = activeRun.createdAt
        ? new Date(activeRun.createdAt).toLocaleString('zh-CN', { hour12: false })
        : '';
      runSub.textContent = `ID: ${activeRun.id}${createdTime ? `  ·  ${createdTime}` : ''}${activeRun.repoRoot ? `  ·  ${activeRun.repoRoot}` : ''}`;

      runMain.append(runTitleRow, runSub);

      const runActions = document.createElement('div');
      runActions.className = 'agent-modal-card-actions';
      runActions.style.flexWrap = 'wrap';

      if (activeRun.status === 'running') {
        const abortBtn = document.createElement('button');
        abortBtn.type = 'button';
        abortBtn.className = 'inline-card-btn is-danger';
        abortBtn.disabled = runBusy;
        abortBtn.textContent = runBusy ? '中止中…' : '中止运行';
        abortBtn.addEventListener('click', () => void handleAbortRun(activeRun));
        runActions.appendChild(abortBtn);
      }

      if (activeRun.status !== 'discarded' && activeRun.status !== 'merged') {
        const confirmingDiscard = confirmDiscardRunIds.has(activeRun.id);
        const discardAllBtn = document.createElement('button');
        discardAllBtn.type = 'button';
        discardAllBtn.className = `inline-card-btn${confirmingDiscard ? ' is-confirming' : ' is-danger'}`;
        discardAllBtn.disabled = runBusy;
        discardAllBtn.textContent = confirmingDiscard ? '确认全部丢弃？' : '全部丢弃';
        discardAllBtn.addEventListener('click', () => void handleDiscardRun(activeRun));
        runActions.appendChild(discardAllBtn);
      }

      runHead.append(runMain, runActions);
      runHeaderCard.appendChild(runHead);
      runsSection.appendChild(runHeaderCard);

      // --- Side-by-Side / Multi-Column Comparison Grid ---
      const grid = document.createElement('div');
      grid.className = 'best-of-n-compare-grid';
      grid.style.display = 'grid';
      grid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(320px, 1fr))';
      grid.style.gap = '12px';
      grid.style.alignItems = 'start';

      for (const cand of candidates) {
        const candKey = `${activeRun.id}:${cand.id}`;
        const isWinner = activeRun.winnerId === cand.id;
        const candStatus = formatCandidateStatus(cand.status);
        const candBusy = busyActions.has(candKey) || runBusy;
        const candErr = candidateErrors.get(candKey) || null;
        const changedFiles = Array.isArray(cand.changedFiles) ? cand.changedFiles : [];
        const additions = Number(cand.additions) || 0;
        const deletions = Number(cand.deletions) || 0;

        const card = document.createElement('div');
        card.className = 'agent-modal-card best-of-n-candidate-card';
        card.style.boxShadow = 'none';
        card.style.display = 'flex';
        card.style.flexDirection = 'column';
        card.style.gap = '10px';
        card.style.padding = '12px';
        if (isWinner) {
          card.style.borderColor = 'var(--success-border)';
        }

        // Card top row: label + status + model pill
        const cardTop = document.createElement('div');
        cardTop.style.display = 'flex';
        cardTop.style.alignItems = 'center';
        cardTop.style.justifyContent = 'space-between';
        cardTop.style.flexWrap = 'wrap';
        cardTop.style.gap = '6px';

        const leftTop = document.createElement('div');
        leftTop.style.display = 'flex';
        leftTop.style.alignItems = 'center';
        leftTop.style.flexWrap = 'wrap';
        leftTop.style.gap = '6px';

        const labelEl = document.createElement('span');
        labelEl.className = 'agent-modal-card-title';
        labelEl.textContent = cand.label || `方案 ${(cand.index ?? 0) + 1}`;
        leftTop.appendChild(labelEl);

        if (isWinner) {
          const winnerPill = document.createElement('span');
          winnerPill.className = 'agent-status-pill is-ok';
          winnerPill.textContent = '已采用方案';
          leftTop.appendChild(winnerPill);
        }

        const candPill = document.createElement('span');
        candPill.className = `agent-status-pill${candStatus.cls ? ` ${candStatus.cls}` : ''}`;
        candPill.textContent = candStatus.text;
        leftTop.appendChild(candPill);

        const modelPill = document.createElement('span');
        modelPill.className = 'agent-status-pill';
        modelPill.style.fontFamily = 'var(--font-mono)';
        modelPill.textContent = cand.modelName || cand.modelProfileId || '默认模型';

        cardTop.append(leftTop, modelPill);
        card.appendChild(cardTop);

        // Metrics row: duration, tool calls, changed files, +add / -del pills
        const metricsRow = document.createElement('div');
        metricsRow.style.display = 'flex';
        metricsRow.style.alignItems = 'center';
        metricsRow.style.justifyContent = 'space-between';
        metricsRow.style.flexWrap = 'wrap';
        metricsRow.style.gap = '8px';
        metricsRow.style.padding = '6px 8px';
        metricsRow.style.borderRadius = 'var(--radius-xs)';
        metricsRow.style.border = '1px solid var(--border-subtle)';
        metricsRow.style.background = 'var(--bg-canvas)';

        const metricsLeft = document.createElement('span');
        metricsLeft.className = 'agent-modal-meta tabular-nums';
        const durationLabel = cand.status === 'running'
          ? '运行中'
          : formatDuration(cand.durationMs);
        const toolCount = Number(cand.toolCount) || 0;
        const rounds = Number(cand.rounds) || 0;
        metricsLeft.textContent = `耗时 ${durationLabel} · 工具 ${toolCount} 次 (${rounds} 轮) · ${changedFiles.length} 文件`;

        const diffStats = document.createElement('span');
        diffStats.className = 'inline-diff-stats tabular-nums';
        diffStats.style.gap = '6px';

        const addPill = document.createElement('span');
        addPill.className = 'diff-stat-add';
        addPill.style.fontFamily = 'var(--font-mono)';
        addPill.style.fontWeight = '600';
        addPill.textContent = `+${additions}`;

        const delPill = document.createElement('span');
        delPill.className = 'diff-stat-del';
        delPill.style.fontFamily = 'var(--font-mono)';
        delPill.style.fontWeight = '600';
        delPill.textContent = `-${deletions}`;

        diffStats.append(addPill, delPill);
        metricsRow.append(metricsLeft, diffStats);
        card.appendChild(metricsRow);

        // Live stage / branch hint
        if (cand.status === 'running' || cand.status === 'queued') {
          const stageEl = document.createElement('div');
          stageEl.className = 'agent-modal-meta';
          stageEl.textContent = `当前阶段：${cand.lastStage || '等待执行…'}`;
          card.appendChild(stageEl);
        } else if (cand.worktreeBranch) {
          const branchEl = document.createElement('div');
          branchEl.className = 'agent-modal-meta';
          branchEl.style.fontFamily = 'var(--font-mono)';
          branchEl.textContent = `分支：${cand.worktreeBranch}`;
          card.appendChild(branchEl);
        }

        // Strategy hint (if provided)
        if (cand.strategyPrompt) {
          const stratEl = document.createElement('div');
          stratEl.className = 'agent-modal-meta';
          stratEl.textContent = `策略：${cand.strategyPrompt}`;
          card.appendChild(stratEl);
        }

        // Candidate execution error notice
        if (cand.error) {
          const errNotice = document.createElement('div');
          errNotice.className = 'inline-status-notice tone-err';
          errNotice.style.padding = '6px 8px';
          errNotice.style.color = 'var(--danger)';
          errNotice.style.overflowWrap = 'anywhere';
          errNotice.textContent = cand.error;
          card.appendChild(errNotice);
        }

        // Candidate summary text
        if (cand.summary) {
          const summaryWrap = document.createElement('div');
          summaryWrap.style.padding = '8px 10px';
          summaryWrap.style.border = '1px solid var(--border-subtle)';
          summaryWrap.style.borderRadius = 'var(--radius-xs)';
          summaryWrap.style.background = 'var(--bg-canvas)';
          summaryWrap.style.fontSize = '12px';
          summaryWrap.style.lineHeight = '1.5';
          summaryWrap.style.color = 'var(--text-secondary)';
          summaryWrap.style.whiteSpace = 'pre-wrap';
          summaryWrap.style.overflowWrap = 'anywhere';
          summaryWrap.style.maxHeight = '140px';
          summaryWrap.style.overflowY = 'auto';
          summaryWrap.textContent = cand.summary;
          card.appendChild(summaryWrap);
        }

        // Changed files chips
        if (changedFiles.length > 0) {
          const filesWrap = document.createElement('div');
          filesWrap.style.display = 'flex';
          filesWrap.style.flexWrap = 'wrap';
          filesWrap.style.gap = '4px';
          for (const rel of changedFiles.slice(0, 12)) {
            const chip = document.createElement('span');
            chip.className = 'agent-status-pill';
            chip.style.fontFamily = 'var(--font-mono)';
            chip.textContent = rel;
            filesWrap.appendChild(chip);
          }
          if (changedFiles.length > 12) {
            const more = document.createElement('span');
            more.className = 'agent-modal-meta';
            more.textContent = `+${changedFiles.length - 12} 文件`;
            filesWrap.appendChild(more);
          }
          card.appendChild(filesWrap);
        }

        // Collapsible / scrollable syntax-colored unified diff viewer
        const isCollapsed = collapsedDiffKeys.has(candKey);
        const diffEl = createUnifiedDiffElement({
          diff: cand.diff,
          diffTruncated: cand.diffTruncated,
          collapsed: isCollapsed,
          onToggle: () => {
            if (collapsedDiffKeys.has(candKey)) {
              collapsedDiffKeys.delete(candKey);
            } else {
              collapsedDiffKeys.add(candKey);
            }
            renderRunsSection();
          },
        });
        card.appendChild(diffEl);

        // Card-level pick error banner (e.g. 409 merge conflict / dirty repo)
        if (candErr) {
          card.appendChild(
            createErrorBannerElement(candErr, {
              compact: true,
              onDismiss: () => {
                candidateErrors.delete(candKey);
                renderRunsSection();
              },
            })
          );
        }

        // Footer action: Adopt & Merge button
        const footer = document.createElement('div');
        footer.style.display = 'flex';
        footer.style.alignItems = 'center';
        footer.style.justifyContent = 'flex-end';
        footer.style.gap = '8px';
        footer.style.marginTop = 'auto';

        const canAdopt =
          activeRun.status !== 'running' &&
          activeRun.status !== 'merged' &&
          activeRun.status !== 'discarded' &&
          Boolean(cand.worktreeId) &&
          !cand.worktreeRemoved;

        const pickBtn = document.createElement('button');
        pickBtn.type = 'button';
        pickBtn.className = 'inline-card-btn is-primary';
        pickBtn.disabled = !canAdopt || candBusy;
        if (isWinner) {
          pickBtn.textContent = '已采用并合并';
        } else if (busyActions.has(candKey)) {
          pickBtn.textContent = '合并中…';
        } else {
          pickBtn.textContent = '采用并合并此方案';
        }
        pickBtn.addEventListener('click', () => void handlePickWinner(activeRun, cand));

        footer.appendChild(pickBtn);
        card.appendChild(footer);

        grid.appendChild(card);
      }

      runsSection.appendChild(grid);
    };

    const loadModels = async () => {
      try {
        const res = await api.getModels();
        if (!modal.isOpen()) return;
        currentModelName = typeof res?.model === 'string' ? res.model.trim() : '';
        modelProfiles = Array.isArray(res?.profiles)
          ? res.profiles
              .filter((p) => p && typeof p.id === 'string')
              .map((p) => ({
                id: p.id,
                name: String(p.name || '').trim(),
                model: String(p.model || '').trim(),
              }))
          : [];
        renderCandidateConfigGrid();
      } catch {
        // Keep default model dropdown if /api/models is unavailable.
      }
    };

    const loadRuns = async ({ keepBanner = false } = {}) => {
      const seq = ++loadSeq;
      isLoadingRuns = true;
      refreshBtn.disabled = true;
      if (!keepBanner) {
        bannerError = null;
        renderBanner();
      }
      renderRunsSection();

      try {
        const res = await api.listRuns();
        if (!modal.isOpen() || seq !== loadSeq) return;
        runs = Array.isArray(res?.runs) ? res.runs : [];
        if (runs.length > 0 && (!selectedRunId || !runs.some((r) => r.id === selectedRunId))) {
          selectedRunId = runs[0].id;
        }
      } catch (err) {
        if (!modal.isOpen() || seq !== loadSeq) return;
        bannerError = extractErrorInfo(err, '加载 Best-of-N 运行列表失败');
        renderBanner();
      } finally {
        if (seq === loadSeq) {
          isLoadingRuns = false;
          refreshBtn.disabled = false;
          if (modal.isOpen()) {
            renderRunsSection();
            ensurePolling();
          }
        }
      }
    };

    const handleStartRun = async (event) => {
      event.preventDefault();
      if (isStarting) return;

      const task = taskInput.value.trim();
      if (!task) {
        bannerError = {
          status: 400,
          code: 'INVALID_TASK',
          badge: '参数缺失',
          message: '请先输入任务描述后再启动并行对比。',
          files: [],
          isConflict: false,
          isDirty: false,
        };
        renderBanner();
        taskInput.focus();
        return;
      }

      const candidates = candidateDrafts.slice(0, candidateCount).map((draft) => ({
        label: draft.label,
        ...(draft.modelProfileId ? { modelProfileId: draft.modelProfileId } : {}),
        ...(draft.strategyPrompt.trim() ? { strategyPrompt: draft.strategyPrompt.trim() } : {}),
      }));

      bannerError = null;
      renderBanner();
      updateComposerBusy(true);

      try {
        const res = await api.startRun({
          task,
          candidates,
          ...(repoRoot ? { repoRoot } : {}),
        });
        if (!modal.isOpen()) return;
        const createdRun = res?.run || res;
        if (createdRun && createdRun.id) {
          upsertRun(createdRun);
          selectedRunId = createdRun.id;
        }
        showToast(`已并行启动 ${candidateCount} 个隔离候选方案`, 'success', 2400);
        renderRunsSection();
        ensurePolling();
      } catch (err) {
        if (!modal.isOpen()) return;
        bannerError = extractErrorInfo(err, '启动 Best-of-N 失败');
        renderBanner();
        showToast(bannerError.message, 'error', 3600);
      } finally {
        if (modal.isOpen()) updateComposerBusy(false);
      }
    };

    const handlePickWinner = async (run, cand) => {
      const candKey = `${run.id}:${cand.id}`;
      if (busyActions.has(candKey) || busyActions.has(run.id)) return;

      busyActions.add(candKey);
      candidateErrors.delete(candKey);
      bannerError = null;
      renderBanner();
      renderRunsSection();

      try {
        const result = await api.pickWinner(run.id, {
          candidateId: cand.id,
          discardOthers: true,
        });
        if (!modal.isOpen()) return;
        if (result?.run) {
          upsertRun(result.run);
        }
        showToast(`已采用并合并 ${cand.label}，其余方案已清理`, 'success', 2800);
        if (typeof onMerged === 'function') {
          try {
            onMerged(result);
          } catch {
            // Do not break modal state if callback throws.
          }
        }
      } catch (err) {
        if (!modal.isOpen()) return;
        const info = extractErrorInfo(err, '合并方案失败');
        candidateErrors.set(candKey, info);
        showToast(
          info.status === 409 && info.files.length > 0
            ? `${info.badge}：${info.files.slice(0, 3).join(', ')}${info.files.length > 3 ? '…' : ''}`
            : info.message,
          'error',
          4000
        );
      } finally {
        busyActions.delete(candKey);
        if (modal.isOpen()) {
          renderRunsSection();
          ensurePolling();
        }
      }
    };

    const handleAbortRun = async (run) => {
      if (busyActions.has(run.id)) return;
      busyActions.add(run.id);
      bannerError = null;
      renderBanner();
      renderRunsSection();

      try {
        const result = await api.abortRun(run.id);
        if (!modal.isOpen()) return;
        if (result?.run) {
          upsertRun(result.run);
        }
        showToast('已中止并行对比运行', 'info', 2200);
      } catch (err) {
        if (!modal.isOpen()) return;
        bannerError = extractErrorInfo(err, '中止运行失败');
        renderBanner();
        showToast(bannerError.message, 'error', 3400);
      } finally {
        busyActions.delete(run.id);
        if (modal.isOpen()) {
          renderRunsSection();
          ensurePolling();
        }
      }
    };

    const handleDiscardRun = async (run) => {
      if (busyActions.has(run.id)) return;

      if (!confirmDiscardRunIds.has(run.id)) {
        confirmDiscardRunIds.add(run.id);
        clearConfirmTimer(run.id);
        confirmTimers.set(
          run.id,
          setTimeout(() => {
            confirmTimers.delete(run.id);
            if (confirmDiscardRunIds.delete(run.id) && modal.isOpen()) {
              renderRunsSection();
            }
          }, CONFIRM_RESET_MS)
        );
        renderRunsSection();
        return;
      }

      clearConfirmTimer(run.id);
      confirmDiscardRunIds.delete(run.id);
      busyActions.add(run.id);
      bannerError = null;
      renderBanner();
      renderRunsSection();

      try {
        const result = await api.discardRun(run.id);
        if (!modal.isOpen()) return;
        if (result?.run) {
          upsertRun(result.run);
        }
        showToast('已丢弃全部候选 Worktree', 'info', 2200);
      } catch (err) {
        if (!modal.isOpen()) return;
        bannerError = extractErrorInfo(err, '丢弃方案失败');
        renderBanner();
        showToast(bannerError.message, 'error', 3600);
      } finally {
        busyActions.delete(run.id);
        if (modal.isOpen()) {
          renderRunsSection();
          ensurePolling();
        }
      }
    };

    form.addEventListener('submit', (event) => void handleStartRun(event));
    refreshBtn.addEventListener('click', () => void loadRuns());

    renderCandidateConfigGrid();
    void loadModels();
    void loadRuns();

    return modal;
  }

  return { openBestOfNModal };
}
