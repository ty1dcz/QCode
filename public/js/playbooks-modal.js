// Q — Workflow Playbooks Modal & Live Step Recorder/Stepper (flat DOM, zero innerHTML, XSS-safe)
import * as defaultApi from './api.js';
import { showToast } from './state.js';

const CONFIRM_RESET_MS = 4000;
const VARIABLE_PATTERN = /\{\{\s*([^{}]+?)\s*\}\}/g;

const STEP_TYPE_META = Object.freeze({
  prompt: { label: 'Prompt', pillText: 'PROMPT', placeholder: '输入发送给 Q 的提示词，支持 {{var}} 变量' },
  slash: { label: 'Slash 命令', pillText: 'SLASH', placeholder: '输入斜杠命令，如 /compact 或 /doctor' },
  check: { label: 'Check 检查', pillText: 'CHECK', placeholder: '输入终端检查命令，如 npm test' },
});

const RUN_STATUS_LABELS = Object.freeze({
  pending: '等待中',
  running: '执行中…',
  success: '已通过',
  error: '失败',
  skipped: '已跳过',
  aborted: '已中止',
});

function safeToast(message, type = 'info', durationMs = 2600) {
  try {
    if (typeof showToast === 'function') {
      showToast(message, type, durationMs);
    }
  } catch {
    // Ignore toast failures in minimal DOM test environments.
  }
}

function encodeId(id) {
  return encodeURIComponent(String(id ?? ''));
}

async function fallbackRequestJson(url, { method = 'GET', body, signal } = {}) {
  const response = await fetch(url, {
    method,
    signal,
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
    listPlaybooks: () =>
      typeof client.listPlaybooks === 'function'
        ? client.listPlaybooks()
        : fallbackRequestJson('/api/playbooks'),
    savePlaybook: (payload) =>
      typeof client.savePlaybook === 'function'
        ? client.savePlaybook(payload)
        : fallbackRequestJson('/api/playbooks', { method: 'POST', body: payload }),
    deletePlaybook: (id) =>
      typeof client.deletePlaybook === 'function'
        ? client.deletePlaybook(id)
        : fallbackRequestJson(`/api/playbooks/${encodeId(id)}`, { method: 'DELETE' }),
    runPlaybookCheck: (payload) =>
      typeof client.runPlaybookCheck === 'function'
        ? client.runPlaybookCheck(payload)
        : fallbackRequestJson('/api/playbooks/check', {
            method: 'POST',
            body: {
              command: payload?.command ?? '',
              label: payload?.label ?? '',
              playbookId: payload?.playbookId ?? '',
              stepIndex: payload?.stepIndex ?? 0,
            },
            signal: payload?.signal,
          }),
  };
}

function extractErrorMessage(err, fallback = '操作失败') {
  const data = err?.data && typeof err.data === 'object' ? err.data : null;
  const msg = String(err?.message || data?.error || data?.message || fallback).trim();
  return msg || fallback;
}

function extractTemplateVariables(texts, declaredVariables = []) {
  const seen = new Set();
  const vars = [];

  if (Array.isArray(declaredVariables)) {
    for (const item of declaredVariables) {
      const raw =
        typeof item === 'string'
          ? item
          : item && typeof item === 'object'
            ? item.name ?? item.key ?? ''
            : '';
      const name = String(raw || '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      vars.push(name);
    }
  }

  for (const content of texts) {
    const text = String(content ?? '');
    const re = new RegExp(VARIABLE_PATTERN.source, 'g');
    let match;
    while ((match = re.exec(text)) !== null) {
      const name = String(match[1] || '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      vars.push(name);
    }
  }

  return vars;
}

function interpolateTemplate(content, values) {
  const text = String(content ?? '');
  return text.replace(VARIABLE_PATTERN, (_full, rawName) => {
    const key = String(rawName || '').trim();
    if (values instanceof Map) {
      return values.has(key) ? String(values.get(key) ?? '') : '';
    }
    if (values && typeof values === 'object' && Object.prototype.hasOwnProperty.call(values, key)) {
      return String(values[key] ?? '');
    }
    return '';
  });
}

function normalizeStepType(rawType, text = '') {
  const val = String(rawType ?? '').trim().toLowerCase();
  if (val === 'slash' || val === 'command_slash') return 'slash';
  if (val === 'check' || val === 'shell' || val === 'command' || val === 'test') return 'check';
  if (val === 'prompt' || val === 'message') return 'prompt';
  if (String(text).trim().startsWith('/')) return 'slash';
  return 'prompt';
}

function normalizeStep(rawStep, index = 0) {
  if (typeof rawStep === 'string') {
    const text = rawStep.trim();
    if (!text) return null;
    return {
      id: `step-${index}-${Math.random().toString(36).slice(2, 7)}`,
      type: normalizeStepType('', text),
      text,
      label: '',
      stopOnError: null,
    };
  }

  if (!rawStep || typeof rawStep !== 'object') return null;
  const rawType = rawStep.type ?? rawStep.kind ?? '';
  const text = String(
    rawStep.text ??
      rawStep.prompt ??
      rawStep.command ??
      rawStep.cmd ??
      rawStep.content ??
      rawStep.value ??
      ''
  ).trim();
  if (!text) return null;

  const type = normalizeStepType(rawType, text);
  const label = String(rawStep.label ?? rawStep.title ?? rawStep.name ?? '').trim();
  const stopOnError =
    rawStep.stopOnError !== undefined && rawStep.stopOnError !== null
      ? Boolean(rawStep.stopOnError)
      : null;

  return {
    id: String(rawStep.id || `step-${index}-${Math.random().toString(36).slice(2, 7)}`),
    type,
    text,
    label,
    stopOnError,
  };
}

function normalizePlaybook(raw, index = 0) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const id = String(item.id ?? item.playbookId ?? item.slug ?? `playbook-${index}`).trim();
  const name = String(item.name ?? item.title ?? '未命名 Playbook').trim() || '未命名 Playbook';
  const description = String(item.description ?? item.summary ?? '').trim();
  const category = String(item.category ?? '自定义').trim() || '自定义';
  const isBuiltin = Boolean(
    item.isBuiltin ??
      item.builtin ??
      item.builtIn ??
      (item.source === 'builtin') ??
      (item.readonly === true)
  );
  const stopOnError = item.stopOnError !== undefined ? Boolean(item.stopOnError) : true;
  const rawSteps = Array.isArray(item.steps) ? item.steps : [];
  const steps = rawSteps.map((s, idx) => normalizeStep(s, idx)).filter(Boolean);
  const variables = extractTemplateVariables(
    steps.map((s) => `${s.label}\n${s.text}`),
    item.variables
  );

  return {
    id,
    name,
    description,
    category,
    isBuiltin,
    stopOnError,
    steps,
    variables,
    raw: item,
  };
}

function extractPlaybookList(res) {
  if (Array.isArray(res)) return res;
  if (res && typeof res === 'object') {
    if (Array.isArray(res.playbooks)) return res.playbooks;
    if (Array.isArray(res.items)) return res.items;
    if (Array.isArray(res.data)) return res.data;
  }
  return [];
}

function createErrorBannerElement(message, { onDismiss } = {}) {
  const banner = document.createElement('div');
  banner.className = 'inline-status-notice tone-err';
  banner.setAttribute('role', 'alert');
  banner.style.borderColor = 'var(--danger-border)';
  banner.style.background = 'var(--danger-soft)';
  banner.style.boxShadow = 'none';

  const row = document.createElement('div');
  row.className = 'inline-status-notice-row';
  row.style.flexWrap = 'wrap';
  row.style.alignItems = 'center';

  const badge = document.createElement('span');
  badge.className = 'inline-status-notice-badge';
  badge.textContent = '操作失败';

  const msgEl = document.createElement('span');
  msgEl.style.flex = '1 1 200px';
  msgEl.style.minWidth = '0';
  msgEl.style.color = 'var(--danger)';
  msgEl.style.fontSize = '12px';
  msgEl.style.lineHeight = '1.45';
  msgEl.style.overflowWrap = 'anywhere';
  msgEl.textContent = message;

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
  return banner;
}

function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    const err = new Error('已中止');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const err = new Error('已中止');
      err.name = 'AbortError';
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function serializeStepForSave(step, defaultStopOnError = true) {
  const base = {
    kind: step.type,
    value: step.text,
    type: step.type,
    text: step.text,
  };
  if (step.label) base.label = step.label;
  if (step.stopOnError !== null && step.stopOnError !== undefined) {
    base.stopOnError = Boolean(step.stopOnError);
  } else if (defaultStopOnError === false) {
    base.stopOnError = false;
  }
  return base;
}

/**
 * Initialize the Workflow Playbooks modal, recorder, and step-by-step runner.
 *
 * @param {Object} [options]
 * @param {(opts: { id: string, title: string, type: string, onCleanup?: () => void }) => { overlay: HTMLElement, body: HTMLElement, isOpen: () => boolean, close?: () => void }} [options.openAgentModal]
 * @param {Record<string, any>} [options.apiClient]
 * @param {(text: string, ctx?: any) => Promise<any> | any} [options.onRunPrompt]
 * @param {(command: string, ctx?: any) => Promise<any> | any} [options.onRunSlash]
 * @param {(info: { step: any, playbook: any, index: number, result: any, ok: boolean, error?: any }) => void} [options.onCheckComplete]
 * @returns {{
 *   openPlaybooksModal: () => any,
 *   isRecording: () => boolean,
 *   toggleRecording: (force?: boolean) => boolean,
 *   recordStep: (stepOrText: string | Record<string, any>, meta?: { force?: boolean, type?: string, label?: string }) => any,
 *   getRecordedSteps: () => Array<{ id: string, type: 'prompt'|'slash'|'check', text: string, label: string, stopOnError: boolean|null }>
 * }}
 */
export function initPlaybooksModal({
  openAgentModal,
  apiClient,
  onRunPrompt,
  onRunSlash,
  onCheckComplete,
} = {}) {
  const api = createApiAdapter(apiClient);

  let recording = false;
  /** @type {Array<{ id: string, type: 'prompt'|'slash'|'check', text: string, label: string, stopOnError: boolean|null }>} */
  let recordedSteps = [];
  let activeUiSync = null;

  function isRecording() {
    return recording;
  }

  function getRecordedSteps() {
    return recordedSteps.map((s) => ({ ...s }));
  }

  function toggleRecording(force) {
    recording = typeof force === 'boolean' ? force : !recording;
    safeToast(
      recording ? '已开启 Playbook 录制，后续提示词与 Slash 命令将进入草稿' : '已停止 Playbook 录制',
      'info',
      2200
    );
    activeUiSync?.();
    return recording;
  }

  function recordStep(stepOrText, meta = {}) {
    const force = Boolean(meta?.force);
    if (!recording && !force) return null;

    const input =
      typeof stepOrText === 'string'
        ? {
            type: meta?.type || '',
            text: stepOrText,
            label: meta?.label || '',
          }
        : stepOrText && typeof stepOrText === 'object'
          ? {
              ...stepOrText,
              ...(meta?.type ? { type: meta.type } : {}),
              ...(meta?.label ? { label: meta.label } : {}),
            }
          : null;

    const normalized = normalizeStep(input, recordedSteps.length);
    if (!normalized) return null;

    recordedSteps.push(normalized);
    activeUiSync?.();
    return { ...normalized };
  }

  function openPlaybooksModal() {
    if (typeof openAgentModal !== 'function') {
      return null;
    }

    let playbooks = [];
    let isLoading = false;
    let isSaving = false;
    let loadSeq = 0;
    let bannerError = null;
    let showEditor = recordedSteps.length > 0;
    let editingMode = 'draft'; // 'draft' | 'custom'
    let editorName = '';
    let editorDesc = '';
    let editorStopOnError = true;
    /** @type {Array<{ id: string, type: 'prompt'|'slash'|'check', text: string, label: string, stopOnError: boolean|null }>} */
    let customDraftSteps = [];

    let expandedPlaybookId = null;
    const busyDeleteIds = new Set();
    const confirmDeleteIds = new Set();
    const confirmTimers = new Map();

    // Live Stepper Runner state
    let activeRunner = null;
    /*
      activeRunner = {
        playbook,
        varValues: Map<string, string>,
        status: 'ready' | 'running' | 'success' | 'error' | 'partial' | 'aborted',
        abortController: AbortController | null,
        currentIndex: -1,
        stepStates: Array<{
          step,
          status: 'pending' | 'running' | 'success' | 'error' | 'skipped' | 'aborted',
          resolvedText: string,
          output: string,
          error: string,
          durationMs: number | null,
        }>,
      }
    */

    const clearConfirmTimer = (id) => {
      const timer = confirmTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        confirmTimers.delete(id);
      }
    };

    const modal = openAgentModal({
      id: 'playbooks-modal-overlay',
      title: 'Playbooks 工作流剧本',
      type: 'playbooks',
      onCleanup: () => {
        activeUiSync = null;
        if (activeRunner?.status === 'running' && activeRunner.abortController) {
          activeRunner.abortController.abort();
        }
        for (const timer of confirmTimers.values()) {
          clearTimeout(timer);
        }
        confirmTimers.clear();
        confirmDeleteIds.clear();
      },
    });

    const getEditorSteps = () => (editingMode === 'draft' ? recordedSteps : customDraftSteps);
    const setEditorSteps = (nextSteps) => {
      if (editingMode === 'draft') {
        recordedSteps = nextSteps;
      } else {
        customDraftSteps = nextSteps;
      }
    };

    // --- Toolbar ---
    const toolbar = document.createElement('div');
    toolbar.className = 'agent-modal-toolbar';

    const metaEl = document.createElement('span');
    metaEl.className = 'agent-modal-meta';
    metaEl.textContent = '正在加载 Playbooks…';

    const toolbarControls = document.createElement('div');
    toolbarControls.style.display = 'flex';
    toolbarControls.style.alignItems = 'center';
    toolbarControls.style.gap = '6px';
    toolbarControls.style.flexWrap = 'wrap';

    const recordBtn = document.createElement('button');
    recordBtn.type = 'button';
    recordBtn.className = 'inline-card-btn';

    const toggleEditorBtn = document.createElement('button');
    toggleEditorBtn.type = 'button';
    toggleEditorBtn.className = 'inline-card-btn is-primary';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'ghost-button small-button';
    refreshBtn.textContent = '刷新';

    toolbarControls.append(recordBtn, toggleEditorBtn, refreshBtn);
    toolbar.append(metaEl, toolbarControls);

    // --- Error banner slot ---
    const bannerSlot = document.createElement('div');
    bannerSlot.style.display = 'flex';
    bannerSlot.style.flexDirection = 'column';
    bannerSlot.style.gap = '6px';
    bannerSlot.hidden = true;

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

    // --- Live Stepper Runner Container ---
    const runnerSlot = document.createElement('div');
    runnerSlot.hidden = true;

    // --- Draft / Create Playbook Editor Container ---
    const editorCard = document.createElement('form');
    editorCard.className = 'agent-form-card';
    editorCard.style.boxShadow = 'none';
    editorCard.hidden = true;

    // --- Playbook List Container ---
    const listEl = document.createElement('div');
    listEl.className = 'agent-modal-list';

    modal.body.append(toolbar, bannerSlot, runnerSlot, editorCard, listEl);

    const renderToolbar = () => {
      if (!modal.isOpen()) return;
      const draftCount = recordedSteps.length;
      recordBtn.className = `inline-card-btn${recording ? ' is-danger' : ''}`;
      recordBtn.textContent = recording
        ? `⏹ 停止录制 (${draftCount})`
        : draftCount > 0
          ? `⏺ 继续录制 (${draftCount})`
          : '⏺ 开始录制';
      recordBtn.setAttribute('aria-pressed', recording ? 'true' : 'false');

      toggleEditorBtn.textContent = showEditor
        ? '收起编辑器'
        : draftCount > 0
          ? `编辑草稿 (${draftCount})`
          : '+ 新建 Playbook';
      toggleEditorBtn.setAttribute('aria-expanded', showEditor ? 'true' : 'false');

      const recStatus = recording ? ' · 正在录制中' : '';
      metaEl.textContent = isLoading && playbooks.length === 0
        ? '正在加载 Playbooks…'
        : `共 ${playbooks.length} 个 Playbook${draftCount > 0 ? ` · 草稿 ${draftCount} 步` : ''}${recStatus}`;
    };

    const renderEditor = () => {
      if (!modal.isOpen()) return;
      editorCard.hidden = !showEditor;
      if (!showEditor) return;

      editorCard.textContent = '';

      const headRow = document.createElement('div');
      headRow.className = 'agent-summary-row';

      const formTitle = document.createElement('div');
      formTitle.className = 'settings-section-title';
      formTitle.textContent =
        editingMode === 'draft'
          ? `录制草稿编辑器 (${recordedSteps.length} 步)`
          : '创建自定义 Playbook';

      const modeActions = document.createElement('div');
      modeActions.style.display = 'flex';
      modeActions.style.alignItems = 'center';
      modeActions.style.gap = '6px';

      if (editingMode === 'draft' && recordedSteps.length > 0) {
        const clearDraftBtn = document.createElement('button');
        clearDraftBtn.type = 'button';
        clearDraftBtn.className = 'inline-card-btn is-danger';
        clearDraftBtn.disabled = isSaving;
        clearDraftBtn.textContent = '清空草稿';
        clearDraftBtn.addEventListener('click', () => {
          recordedSteps = [];
          renderToolbar();
          renderEditor();
        });
        modeActions.appendChild(clearDraftBtn);
      }

      headRow.append(formTitle, modeActions);
      editorCard.appendChild(headRow);

      const formGrid = document.createElement('div');
      formGrid.className = 'agent-form-grid';

      const makeField = (labelText, inputEl, { full = false } = {}) => {
        const wrap = document.createElement('label');
        wrap.className = `agent-form-field${full ? ' is-full' : ''}`;
        const lbl = document.createElement('span');
        lbl.className = 'agent-form-label';
        lbl.textContent = labelText;
        wrap.append(lbl, inputEl);
        return wrap;
      };

      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'model-custom-input';
      nameInput.required = true;
      nameInput.disabled = isSaving;
      nameInput.value = editorName;
      nameInput.placeholder = '例如：提交前完整检查';
      nameInput.setAttribute('aria-label', 'Playbook 名称');
      nameInput.addEventListener('input', () => {
        editorName = nameInput.value;
      });

      const descInput = document.createElement('input');
      descInput.type = 'text';
      descInput.className = 'model-custom-input';
      descInput.disabled = isSaving;
      descInput.value = editorDesc;
      descInput.placeholder = '描述工作流用途（可选）';
      descInput.setAttribute('aria-label', 'Playbook 描述');
      descInput.addEventListener('input', () => {
        editorDesc = descInput.value;
      });

      formGrid.append(
        makeField('名称', nameInput),
        makeField('描述', descInput)
      );

      const stopLabel = document.createElement('label');
      stopLabel.style.display = 'inline-flex';
      stopLabel.style.alignItems = 'center';
      stopLabel.style.gap = '6px';
      stopLabel.style.fontSize = '12px';
      stopLabel.style.color = 'var(--text-secondary)';
      stopLabel.style.cursor = 'pointer';

      const stopCheckbox = document.createElement('input');
      stopCheckbox.type = 'checkbox';
      stopCheckbox.checked = editorStopOnError;
      stopCheckbox.disabled = isSaving;
      stopCheckbox.addEventListener('change', () => {
        editorStopOnError = stopCheckbox.checked;
      });

      const stopText = document.createElement('span');
      stopText.textContent = '遇错停止（任一步骤失败时中止后续步骤）';
      stopLabel.append(stopCheckbox, stopText);

      // Steps editor list
      const stepsWrap = document.createElement('div');
      stepsWrap.style.display = 'flex';
      stepsWrap.style.flexDirection = 'column';
      stepsWrap.style.gap = '6px';

      const stepsHeader = document.createElement('div');
      stepsHeader.className = 'agent-summary-row';

      const stepsLabel = document.createElement('span');
      stepsLabel.className = 'agent-form-label';
      stepsLabel.textContent = '执行步骤（支持 ↑ / ↓ 排序、编辑与删除，可用 {{var}} 变量）';

      const addStepGroup = document.createElement('div');
      addStepGroup.style.display = 'flex';
      addStepGroup.style.alignItems = 'center';
      addStepGroup.style.gap = '4px';
      addStepGroup.style.flexWrap = 'wrap';

      const addStepOfType = (type) => {
        const list = getEditorSteps().slice();
        list.push({
          id: `step-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          type,
          text: '',
          label: '',
          stopOnError: null,
        });
        setEditorSteps(list);
        renderToolbar();
        renderEditor();
      };

      for (const type of ['prompt', 'slash', 'check']) {
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'inline-card-btn';
        addBtn.disabled = isSaving;
        addBtn.textContent = `+ ${STEP_TYPE_META[type].label}`;
        addBtn.addEventListener('click', () => addStepOfType(type));
        addStepGroup.appendChild(addBtn);
      }

      stepsHeader.append(stepsLabel, addStepGroup);
      stepsWrap.appendChild(stepsHeader);

      const currentSteps = getEditorSteps();
      if (currentSteps.length === 0) {
        const emptySteps = document.createElement('div');
        emptySteps.className = 'agent-modal-empty';
        emptySteps.style.padding = '12px';
        emptySteps.textContent =
          editingMode === 'draft'
            ? '草稿暂无步骤：点击「开始录制」发送对话/命令，或点击上方「+ Prompt / + Slash / + Check」手动添加。'
            : '暂无步骤：请点击上方按钮添加 Prompt、Slash 或 Check 步骤。';
        stepsWrap.appendChild(emptySteps);
      } else {
        currentSteps.forEach((step, idx) => {
          const row = document.createElement('div');
          row.className = 'agent-modal-card';
          row.style.boxShadow = 'none';
          row.style.padding = '8px 10px';
          row.style.display = 'flex';
          row.style.flexDirection = 'column';
          row.style.gap = '6px';
          row.dataset.stepIndex = String(idx);

          const topLine = document.createElement('div');
          topLine.style.display = 'flex';
          topLine.style.alignItems = 'center';
          topLine.style.gap = '6px';
          topLine.style.flexWrap = 'wrap';

          const indexBadge = document.createElement('span');
          indexBadge.className = 'agent-status-pill tabular-nums';
          indexBadge.textContent = `#${idx + 1}`;

          const typeSelect = document.createElement('select');
          typeSelect.className = 'model-custom-input agent-select';
          typeSelect.style.width = 'auto';
          typeSelect.style.minWidth = '112px';
          typeSelect.disabled = isSaving;
          typeSelect.setAttribute('aria-label', `步骤 ${idx + 1} 类型`);
          for (const [val, meta] of Object.entries(STEP_TYPE_META)) {
            const opt = document.createElement('option');
            opt.value = val;
            opt.textContent = meta.label;
            if (step.type === val) opt.selected = true;
            typeSelect.appendChild(opt);
          }
          typeSelect.addEventListener('change', () => {
            const list = getEditorSteps().slice();
            list[idx] = { ...list[idx], type: normalizeStepType(typeSelect.value) };
            setEditorSteps(list);
            renderEditor();
          });

          const labelInput = document.createElement('input');
          labelInput.type = 'text';
          labelInput.className = 'model-custom-input';
          labelInput.style.flex = '1 1 140px';
          labelInput.disabled = isSaving;
          labelInput.value = step.label || '';
          labelInput.placeholder = '步骤标题（可选）';
          labelInput.setAttribute('aria-label', `步骤 ${idx + 1} 标题`);
          labelInput.addEventListener('input', () => {
            const list = getEditorSteps();
            if (list[idx]) list[idx].label = labelInput.value;
          });

          const moveBtns = document.createElement('div');
          moveBtns.style.display = 'inline-flex';
          moveBtns.style.alignItems = 'center';
          moveBtns.style.gap = '4px';

          const upBtn = document.createElement('button');
          upBtn.type = 'button';
          upBtn.className = 'inline-card-btn';
          upBtn.textContent = '↑';
          upBtn.title = '上移';
          upBtn.setAttribute('aria-label', `上移步骤 ${idx + 1}`);
          upBtn.disabled = isSaving || idx === 0;
          upBtn.addEventListener('click', () => {
            if (idx <= 0) return;
            const list = getEditorSteps().slice();
            const tmp = list[idx - 1];
            list[idx - 1] = list[idx];
            list[idx] = tmp;
            setEditorSteps(list);
            renderEditor();
          });

          const downBtn = document.createElement('button');
          downBtn.type = 'button';
          downBtn.className = 'inline-card-btn';
          downBtn.textContent = '↓';
          downBtn.title = '下移';
          downBtn.setAttribute('aria-label', `下移步骤 ${idx + 1}`);
          downBtn.disabled = isSaving || idx >= currentSteps.length - 1;
          downBtn.addEventListener('click', () => {
            if (idx >= currentSteps.length - 1) return;
            const list = getEditorSteps().slice();
            const tmp = list[idx + 1];
            list[idx + 1] = list[idx];
            list[idx] = tmp;
            setEditorSteps(list);
            renderEditor();
          });

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'inline-card-btn is-danger';
          delBtn.textContent = '删除';
          delBtn.setAttribute('aria-label', `删除步骤 ${idx + 1}`);
          delBtn.disabled = isSaving;
          delBtn.addEventListener('click', () => {
            const list = getEditorSteps().slice();
            list.splice(idx, 1);
            setEditorSteps(list);
            renderToolbar();
            renderEditor();
          });

          moveBtns.append(upBtn, downBtn, delBtn);
          topLine.append(indexBadge, typeSelect, labelInput, moveBtns);

          const textArea = document.createElement('textarea');
          textArea.className = 'agent-textarea';
          textArea.rows = step.type === 'prompt' ? 2 : 1;
          textArea.disabled = isSaving;
          textArea.value = step.text || '';
          textArea.placeholder = STEP_TYPE_META[step.type]?.placeholder || '输入步骤内容';
          textArea.setAttribute('aria-label', `步骤 ${idx + 1} 内容`);
          textArea.addEventListener('input', () => {
            const list = getEditorSteps();
            if (list[idx]) list[idx].text = textArea.value;
          });

          row.append(topLine, textArea);
          stepsWrap.appendChild(row);
        });
      }

      const formActions = document.createElement('div');
      formActions.style.display = 'flex';
      formActions.style.alignItems = 'center';
      formActions.style.justifyContent = 'flex-end';
      formActions.style.gap = '6px';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'inline-card-btn';
      cancelBtn.disabled = isSaving;
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', () => {
        showEditor = false;
        renderToolbar();
        renderEditor();
      });

      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'inline-card-btn is-primary';
      saveBtn.disabled = isSaving;
      saveBtn.textContent = isSaving ? '保存中…' : '保存 Playbook';

      formActions.append(cancelBtn, saveBtn);
      editorCard.append(formGrid, stopLabel, stepsWrap, formActions);
    };

    const executeActiveRunner = async () => {
      const runner = activeRunner;
      if (!runner || runner.status === 'running') return;

      const { playbook, varValues } = runner;
      const abortController = new AbortController();
      runner.abortController = abortController;
      runner.status = 'running';
      runner.currentIndex = 0;

      for (const st of runner.stepStates) {
        st.status = 'pending';
        st.resolvedText = interpolateTemplate(st.step.text, varValues);
        st.output = '';
        st.error = '';
        st.durationMs = null;
      }
      renderRunner();

      let hadError = false;

      for (let i = 0; i < runner.stepStates.length; i++) {
        const st = runner.stepStates[i];
        if (abortController.signal.aborted) {
          for (let j = i; j < runner.stepStates.length; j++) {
            runner.stepStates[j].status = 'aborted';
          }
          runner.status = 'aborted';
          renderRunner();
          return;
        }

        runner.currentIndex = i;
        st.status = 'running';
        renderRunner();

        const startedAt = Date.now();
        const step = st.step;
        const text = st.resolvedText;

        try {
          let result = null;
          if (step.type === 'slash') {
            if (typeof onRunSlash !== 'function') {
              throw new Error('未配置 Slash 命令执行回调 (onRunSlash)');
            }
            result = await raceWithAbort(
              onRunSlash(text, { step, playbook, index: i, signal: abortController.signal }),
              abortController.signal
            );
            if (result && typeof result === 'object' && result.ok === false) {
              throw new Error(result.error || result.message || 'Slash 命令执行失败');
            }
            st.output =
              typeof result === 'string'
                ? result
                : String(result?.output ?? result?.message ?? '命令已执行');
          } else if (step.type === 'check') {
            result = await raceWithAbort(
              api.runPlaybookCheck({
                command: text,
                label: step.label,
                playbookId: playbook.id,
                stepIndex: i,
                signal: abortController.signal,
              }),
              abortController.signal
            );
            const timedOut = Boolean(result && typeof result === 'object' && result.timedOut);
            const checkAborted = Boolean(result && typeof result === 'object' && result.aborted);
            const failed =
              result &&
              typeof result === 'object' &&
              (result.ok === false ||
                result.passed === false ||
                result.success === false ||
                timedOut ||
                checkAborted ||
                (typeof result.exitCode === 'number' && result.exitCode !== 0));
            const stdoutText =
              result && typeof result === 'object' ? String(result.stdout ?? '').trim() : '';
            const stderrText =
              result && typeof result === 'object' ? String(result.stderr ?? '').trim() : '';
            const combinedStd = [stdoutText, stderrText].filter(Boolean).join('\n');
            const outputText =
              typeof result === 'string'
                ? result
                : combinedStd || String(result?.output ?? result?.message ?? '');
            if (checkAborted && abortController.signal.aborted) {
              const abortErr = new Error('已中止');
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            if (failed) {
              const err = new Error(
                result.error ||
                  (timedOut ? '检查命令执行超时' : '') ||
                  stderrText ||
                  outputText ||
                  `检查失败 (exitCode: ${result.exitCode ?? 1})`
              );
              err.checkResult = result;
              err.outputText = outputText;
              throw err;
            }
            st.output = outputText || '检查通过';
            try {
              onCheckComplete?.({ step, playbook, index: i, result, ok: true });
            } catch {
              // Ignore listener errors
            }
          } else {
            if (typeof onRunPrompt !== 'function') {
              throw new Error('未配置 Prompt 执行回调 (onRunPrompt)');
            }
            result = await raceWithAbort(
              onRunPrompt(text, { step, playbook, index: i, signal: abortController.signal }),
              abortController.signal
            );
            if (result && typeof result === 'object' && result.ok === false) {
              throw new Error(result.error || result.message || 'Prompt 执行失败');
            }
            st.output =
              typeof result === 'string'
                ? result
                : String(result?.summary ?? result?.message ?? '已完成本轮对话');
          }

          st.durationMs = Date.now() - startedAt;
          if (abortController.signal.aborted) {
            st.status = 'aborted';
            for (let j = i + 1; j < runner.stepStates.length; j++) {
              runner.stepStates[j].status = 'aborted';
            }
            runner.status = 'aborted';
            renderRunner();
            return;
          }
          st.status = 'success';
          renderRunner();
        } catch (err) {
          st.durationMs = Date.now() - startedAt;
          if (abortController.signal.aborted || err?.name === 'AbortError') {
            st.status = 'aborted';
            for (let j = i + 1; j < runner.stepStates.length; j++) {
              runner.stepStates[j].status = 'aborted';
            }
            runner.status = 'aborted';
            renderRunner();
            return;
          }

          hadError = true;
          st.status = 'error';
          st.error = extractErrorMessage(err, '步骤执行失败');
          if (err?.outputText) {
            st.output = String(err.outputText);
          }
          if (step.type === 'check') {
            try {
              onCheckComplete?.({
                step,
                playbook,
                index: i,
                result: err?.checkResult ?? null,
                error: err,
                ok: false,
              });
            } catch {
              // Ignore listener errors
            }
          }

          const shouldStop =
            step.stopOnError !== null && step.stopOnError !== undefined
              ? step.stopOnError
              : playbook.stopOnError;

          if (shouldStop) {
            for (let j = i + 1; j < runner.stepStates.length; j++) {
              runner.stepStates[j].status = 'skipped';
            }
            runner.status = 'error';
            renderRunner();
            safeToast(`Playbook「${playbook.name}」在步骤 #${i + 1} 失败并中止`, 'error', 3200);
            return;
          }
          renderRunner();
        }
      }

      if (runner.status === 'running') {
        runner.status = hadError ? 'partial' : 'success';
        renderRunner();
        safeToast(
          hadError
            ? `Playbook「${playbook.name}」执行完毕（存在失败步骤）`
            : `Playbook「${playbook.name}」全部执行完成`,
          hadError ? 'warn' : 'success',
          2600
        );
      }
    };

    const startPlaybookRunner = (playbook) => {
      if (activeRunner?.status === 'running' && activeRunner.abortController) {
        activeRunner.abortController.abort();
      }
      const varValues = new Map();
      for (const v of playbook.variables) {
        varValues.set(v, '');
      }
      activeRunner = {
        playbook,
        varValues,
        status: 'ready',
        abortController: null,
        currentIndex: -1,
        stepStates: playbook.steps.map((step) => ({
          step,
          status: 'pending',
          resolvedText: interpolateTemplate(step.text, varValues),
          output: '',
          error: '',
          durationMs: null,
        })),
      };
      renderRunner();
      if (playbook.variables.length === 0 && playbook.steps.length > 0) {
        void executeActiveRunner();
      }
    };

    const renderRunner = () => {
      if (!modal.isOpen()) return;
      runnerSlot.textContent = '';
      if (!activeRunner) {
        runnerSlot.hidden = true;
        return;
      }

      runnerSlot.hidden = false;
      const runner = activeRunner;
      const { playbook, varValues, stepStates, status } = runner;
      const isRunning = status === 'running';

      const card = document.createElement('div');
      card.className = 'agent-form-card playbook-runner-card';
      card.style.boxShadow = 'none';

      const head = document.createElement('div');
      head.className = 'agent-summary-row';

      const titleGroup = document.createElement('div');
      titleGroup.className = 'agent-modal-card-title-row';

      const titleEl = document.createElement('span');
      titleEl.className = 'settings-section-title';
      titleEl.textContent = `执行 Playbook：${playbook.name}`;

      const statusPill = document.createElement('span');
      const pillTone =
        status === 'success'
          ? 'is-ok'
          : status === 'error'
            ? 'is-err'
            : status === 'running' || status === 'partial' || status === 'aborted'
              ? 'is-warn'
              : '';
      statusPill.className = `agent-status-pill${pillTone ? ` ${pillTone}` : ''}`;
      statusPill.textContent =
        status === 'ready'
          ? '待启动'
          : status === 'running'
            ? '执行中'
            : status === 'success'
              ? '全部完成'
              : status === 'partial'
                ? '完成（含失败）'
                : status === 'aborted'
                  ? '已中止'
                  : '执行失败';

      const doneCount = stepStates.filter((s) => s.status === 'success').length;
      const progressPill = document.createElement('span');
      progressPill.className = 'agent-status-pill tabular-nums';
      progressPill.textContent = `${doneCount}/${stepStates.length}`;

      titleGroup.append(titleEl, statusPill, progressPill);

      const runnerActions = document.createElement('div');
      runnerActions.style.display = 'flex';
      runnerActions.style.alignItems = 'center';
      runnerActions.style.gap = '6px';
      runnerActions.style.flexWrap = 'wrap';

      if (isRunning) {
        const abortBtn = document.createElement('button');
        abortBtn.type = 'button';
        abortBtn.className = 'inline-card-btn is-danger';
        abortBtn.textContent = '中止执行';
        abortBtn.addEventListener('click', () => {
          runner.abortController?.abort();
        });
        runnerActions.appendChild(abortBtn);
      } else {
        const startBtn = document.createElement('button');
        startBtn.type = 'button';
        startBtn.className = 'inline-card-btn is-primary';
        startBtn.disabled = stepStates.length === 0;
        startBtn.textContent = status === 'ready' ? '开始执行' : '重新运行';
        startBtn.addEventListener('click', () => {
          void executeActiveRunner();
        });

        const closeRunnerBtn = document.createElement('button');
        closeRunnerBtn.type = 'button';
        closeRunnerBtn.className = 'inline-card-btn';
        closeRunnerBtn.textContent = '关闭面板';
        closeRunnerBtn.addEventListener('click', () => {
          activeRunner = null;
          renderRunner();
        });

        runnerActions.append(startBtn, closeRunnerBtn);
      }

      head.append(titleGroup, runnerActions);
      card.appendChild(head);

      if (playbook.variables.length > 0) {
        const varsBox = document.createElement('div');
        varsBox.className = 'agent-form-grid';

        for (const varName of playbook.variables) {
          const wrap = document.createElement('label');
          wrap.className = 'agent-form-field';
          const lbl = document.createElement('span');
          lbl.className = 'agent-form-label';
          lbl.textContent = `变量 {{${varName}}}`;
          const input = document.createElement('input');
          input.type = 'text';
          input.className = 'model-custom-input';
          input.disabled = isRunning;
          input.value = varValues.get(varName) ?? '';
          input.placeholder = `输入 ${varName}`;
          input.setAttribute('aria-label', `变量 ${varName}`);
          input.addEventListener('input', () => {
            varValues.set(varName, input.value);
            for (const st of runner.stepStates) {
              if (st.status === 'pending') {
                st.resolvedText = interpolateTemplate(st.step.text, varValues);
              }
            }
          });
          wrap.append(lbl, input);
          varsBox.appendChild(wrap);
        }
        card.appendChild(varsBox);
      }

      const stepperList = document.createElement('div');
      stepperList.className = 'agent-modal-list';

      stepStates.forEach((st, idx) => {
        const stepCard = document.createElement('div');
        stepCard.className = 'agent-modal-card';
        stepCard.style.boxShadow = 'none';
        stepCard.dataset.stepIndex = String(idx);
        stepCard.dataset.stepStatus = st.status;

        const stepHead = document.createElement('div');
        stepHead.className = 'agent-modal-card-head';
        stepHead.style.padding = '8px 11px';

        const stepMain = document.createElement('div');
        stepMain.className = 'agent-modal-card-main';

        const stepTitleRow = document.createElement('div');
        stepTitleRow.className = 'agent-modal-card-title-row';

        const numPill = document.createElement('span');
        numPill.className = 'agent-status-pill tabular-nums';
        numPill.textContent = `#${idx + 1}`;

        const typePill = document.createElement('span');
        typePill.className = 'agent-status-pill';
        typePill.style.fontFamily = 'var(--font-mono)';
        typePill.textContent = STEP_TYPE_META[st.step.type]?.pillText || 'PROMPT';

        const stepTitle = document.createElement('span');
        stepTitle.className = 'agent-modal-card-title';
        stepTitle.textContent = st.step.label || st.resolvedText || st.step.text;

        stepTitleRow.append(numPill, typePill, stepTitle);
        stepMain.appendChild(stepTitleRow);

        if (st.step.label) {
          const stepCmd = document.createElement('div');
          stepCmd.className = 'agent-modal-card-sub';
          stepCmd.textContent = st.resolvedText || st.step.text;
          stepMain.appendChild(stepCmd);
        }

        const stTone =
          st.status === 'success'
            ? 'is-ok'
            : st.status === 'error'
              ? 'is-err'
              : st.status === 'running'
                ? 'is-warn'
                : '';
        const stepStatusPill = document.createElement('span');
        stepStatusPill.className = `agent-status-pill${stTone ? ` ${stTone}` : ''}`;
        stepStatusPill.textContent =
          st.durationMs !== null && (st.status === 'success' || st.status === 'error')
            ? `${RUN_STATUS_LABELS[st.status]} (${st.durationMs}ms)`
            : RUN_STATUS_LABELS[st.status] || st.status;

        stepHead.append(stepMain, stepStatusPill);
        stepCard.appendChild(stepHead);

        if (st.error || st.output) {
          const detail = document.createElement('div');
          detail.className = 'agent-modal-detail';
          detail.style.padding = '8px 11px';

          if (st.error) {
            const errEl = document.createElement('div');
            errEl.style.color = 'var(--danger)';
            errEl.style.fontSize = '11.5px';
            errEl.style.overflowWrap = 'anywhere';
            errEl.textContent = st.error;
            detail.appendChild(errEl);
          }
          if (st.output) {
            const pre = document.createElement('pre');
            pre.className = 'agent-log-pre';
            pre.style.maxHeight = '140px';
            pre.textContent = st.output;
            detail.appendChild(pre);
          }
          stepCard.appendChild(detail);
        }

        stepperList.appendChild(stepCard);
      });

      card.appendChild(stepperList);
      runnerSlot.appendChild(card);
    };

    const renderList = () => {
      if (!modal.isOpen()) return;
      listEl.textContent = '';

      if (isLoading && playbooks.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = '正在加载 Playbooks 列表…';
        listEl.appendChild(empty);
        return;
      }

      if (playbooks.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = bannerError
          ? '无法加载 Playbooks，请检查上方错误信息'
          : '暂无 Playbook，点击「开始录制」或「+ 新建 Playbook」创建一个吧';
        listEl.appendChild(empty);
        return;
      }

      for (const pb of playbooks) {
        const isExpanded = expandedPlaybookId === pb.id;
        const isDeleting = busyDeleteIds.has(pb.id);
        const isConfirmingDelete = confirmDeleteIds.has(pb.id);

        const card = document.createElement('div');
        card.className = 'agent-modal-card';
        card.style.boxShadow = 'none';
        card.dataset.playbookId = pb.id;

        const head = document.createElement('div');
        head.className = 'agent-modal-card-head';
        head.style.flexWrap = 'wrap';
        head.style.alignItems = 'flex-start';

        const main = document.createElement('div');
        main.className = 'agent-modal-card-main';
        main.style.minWidth = '220px';

        const titleRow = document.createElement('div');
        titleRow.className = 'agent-modal-card-title-row';

        const titleEl = document.createElement('span');
        titleEl.className = 'agent-modal-card-title';
        titleEl.textContent = pb.name;

        const countPill = document.createElement('span');
        countPill.className = 'agent-status-pill tabular-nums';
        countPill.textContent = `${pb.steps.length} 步`;

        const originPill = document.createElement('span');
        originPill.className = `agent-status-pill${pb.isBuiltin ? ' is-ok' : ''}`;
        originPill.textContent = pb.isBuiltin ? '内置' : '自定义';

        const stopPill = document.createElement('span');
        stopPill.className = 'agent-status-pill';
        stopPill.textContent = pb.stopOnError ? '遇错停止' : '遇错继续';

        titleRow.append(titleEl, countPill, originPill, stopPill);
        main.appendChild(titleRow);

        if (pb.description) {
          const descEl = document.createElement('div');
          descEl.className = 'agent-modal-card-sub';
          descEl.style.fontFamily = 'inherit';
          descEl.style.marginTop = '2px';
          descEl.textContent = pb.description;
          main.appendChild(descEl);
        }

        if (pb.variables.length > 0) {
          const varsRow = document.createElement('div');
          varsRow.style.display = 'flex';
          varsRow.style.alignItems = 'center';
          varsRow.style.flexWrap = 'wrap';
          varsRow.style.gap = '4px';
          varsRow.style.marginTop = '4px';

          for (const varName of pb.variables) {
            const chip = document.createElement('span');
            chip.className = 'agent-status-pill';
            chip.style.fontFamily = 'var(--font-mono)';
            chip.textContent = `{{${varName}}}`;
            varsRow.appendChild(chip);
          }
          main.appendChild(varsRow);
        }

        const actions = document.createElement('div');
        actions.className = 'agent-modal-card-actions';
        actions.style.flexWrap = 'wrap';

        const runBtn = document.createElement('button');
        runBtn.type = 'button';
        runBtn.className = 'inline-card-btn is-primary';
        runBtn.disabled = isDeleting || pb.steps.length === 0;
        runBtn.textContent = pb.variables.length > 0 ? '配置并运行' : '运行';
        runBtn.addEventListener('click', () => startPlaybookRunner(pb));

        const toggleStepsBtn = document.createElement('button');
        toggleStepsBtn.type = 'button';
        toggleStepsBtn.className = 'inline-card-btn';
        toggleStepsBtn.textContent = isExpanded ? '收起步骤' : '查看步骤';
        toggleStepsBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
        toggleStepsBtn.addEventListener('click', () => {
          expandedPlaybookId = isExpanded ? null : pb.id;
          renderList();
        });

        actions.append(runBtn, toggleStepsBtn);

        if (!pb.isBuiltin) {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = `inline-card-btn${isConfirmingDelete ? ' is-confirming' : ' is-danger'}`;
          delBtn.disabled = isDeleting;
          delBtn.textContent = isDeleting
            ? '删除中…'
            : isConfirmingDelete
              ? '确认删除？'
              : '删除';
          delBtn.addEventListener('click', () => void handleDelete(pb));
          actions.appendChild(delBtn);
        }

        head.append(main, actions);
        card.appendChild(head);

        if (isExpanded) {
          const detail = document.createElement('div');
          detail.className = 'agent-modal-detail';
          pb.steps.forEach((step, idx) => {
            const line = document.createElement('div');
            line.style.display = 'flex';
            line.style.alignItems = 'baseline';
            line.style.gap = '6px';
            line.style.fontSize = '12px';

            const numEl = document.createElement('span');
            numEl.className = 'agent-status-pill tabular-nums';
            numEl.textContent = `#${idx + 1}`;

            const typeEl = document.createElement('span');
            typeEl.className = 'agent-status-pill';
            typeEl.style.fontFamily = 'var(--font-mono)';
            typeEl.textContent = STEP_TYPE_META[step.type]?.pillText || 'PROMPT';

            const textEl = document.createElement('span');
            textEl.style.fontFamily = step.type === 'prompt' ? 'inherit' : 'var(--font-mono)';
            textEl.style.color = 'var(--text)';
            textEl.style.overflowWrap = 'anywhere';
            textEl.textContent = step.label ? `${step.label} — ${step.text}` : step.text;

            line.append(numEl, typeEl, textEl);
            detail.appendChild(line);
          });
          card.appendChild(detail);
        }

        listEl.appendChild(card);
      }
    };

    const loadPlaybooks = async ({ keepBanner = false } = {}) => {
      const seq = ++loadSeq;
      isLoading = true;
      if (!keepBanner) {
        bannerError = null;
        renderBanner();
      }
      renderToolbar();
      renderList();

      try {
        const res = await api.listPlaybooks();
        if (!modal.isOpen() || seq !== loadSeq) return;
        playbooks = extractPlaybookList(res)
          .map((item, idx) => normalizePlaybook(item, idx))
          .filter((item) => item.id);
        if (expandedPlaybookId && !playbooks.some((item) => item.id === expandedPlaybookId)) {
          expandedPlaybookId = null;
        }
      } catch (err) {
        if (!modal.isOpen() || seq !== loadSeq) return;
        bannerError = extractErrorMessage(err, '读取 Playbooks 列表失败');
        renderBanner();
        safeToast(bannerError, 'error', 3200);
      } finally {
        if (seq === loadSeq) {
          isLoading = false;
          if (modal.isOpen()) {
            renderToolbar();
            renderList();
          }
        }
      }
    };

    const handleSave = async (event) => {
      event.preventDefault();
      if (isSaving) return;

      const name = editorName.trim();
      const description = editorDesc.trim();
      const cleanedSteps = getEditorSteps()
        .map((s) => ({ ...s, text: String(s.text || '').trim(), label: String(s.label || '').trim() }))
        .filter((s) => s.text.length > 0);

      if (!name) {
        bannerError = '请填写 Playbook 名称';
        renderBanner();
        return;
      }
      if (cleanedSteps.length === 0) {
        bannerError = '请至少添加一条有效步骤';
        renderBanner();
        return;
      }

      isSaving = true;
      bannerError = null;
      renderBanner();
      renderEditor();

      const variables = extractTemplateVariables(
        cleanedSteps.map((s) => `${s.label}\n${s.text}`)
      );

      try {
        await api.savePlaybook({
          name,
          description,
          stopOnError: Boolean(editorStopOnError),
          variables,
          steps: cleanedSteps.map((s) => serializeStepForSave(s, editorStopOnError)),
        });
        if (!modal.isOpen()) return;

        if (editingMode === 'draft') {
          recordedSteps = [];
        } else {
          customDraftSteps = [];
        }
        editorName = '';
        editorDesc = '';
        editorStopOnError = true;
        showEditor = false;
        safeToast(`已保存 Playbook「${name}」`, 'success', 2400);
        await loadPlaybooks({ keepBanner: false });
      } catch (err) {
        if (!modal.isOpen()) return;
        bannerError = extractErrorMessage(err, '保存 Playbook 失败');
        renderBanner();
        safeToast(bannerError, 'error', 3400);
      } finally {
        isSaving = false;
        if (modal.isOpen()) {
          renderToolbar();
          renderEditor();
        }
      }
    };

    const handleDelete = async (pb) => {
      if (pb.isBuiltin || busyDeleteIds.has(pb.id)) return;

      if (!confirmDeleteIds.has(pb.id)) {
        confirmDeleteIds.add(pb.id);
        clearConfirmTimer(pb.id);
        confirmTimers.set(
          pb.id,
          setTimeout(() => {
            confirmTimers.delete(pb.id);
            if (confirmDeleteIds.delete(pb.id) && modal.isOpen()) {
              renderList();
            }
          }, CONFIRM_RESET_MS)
        );
        renderList();
        return;
      }

      clearConfirmTimer(pb.id);
      confirmDeleteIds.delete(pb.id);
      busyDeleteIds.add(pb.id);
      bannerError = null;
      renderBanner();
      renderList();

      try {
        await api.deletePlaybook(pb.id);
        if (!modal.isOpen()) return;
        if (expandedPlaybookId === pb.id) expandedPlaybookId = null;
        safeToast(`已删除 Playbook「${pb.name}」`, 'info', 2200);
        await loadPlaybooks({ keepBanner: false });
      } catch (err) {
        if (!modal.isOpen()) return;
        bannerError = extractErrorMessage(err, '删除 Playbook 失败');
        renderBanner();
        safeToast(bannerError, 'error', 3400);
      } finally {
        busyDeleteIds.delete(pb.id);
        if (modal.isOpen()) renderList();
      }
    };

    recordBtn.addEventListener('click', () => {
      toggleRecording();
      if (recording && !showEditor) {
        editingMode = 'draft';
        showEditor = true;
      }
      renderToolbar();
      renderEditor();
    });

    toggleEditorBtn.addEventListener('click', () => {
      if (!showEditor) {
        editingMode = recordedSteps.length > 0 || recording ? 'draft' : 'custom';
        showEditor = true;
      } else {
        showEditor = false;
      }
      renderToolbar();
      renderEditor();
    });

    refreshBtn.addEventListener('click', () => {
      void loadPlaybooks();
    });

    editorCard.addEventListener('submit', (event) => void handleSave(event));

    activeUiSync = () => {
      if (!modal.isOpen()) return;
      if (recording && editingMode !== 'draft') {
        editingMode = 'draft';
      }
      renderToolbar();
      renderEditor();
    };

    renderToolbar();
    renderEditor();
    void loadPlaybooks();
    return modal;
  }

  return {
    openPlaybooksModal,
    isRecording,
    toggleRecording,
    recordStep,
    getRecordedSteps,
  };
}
