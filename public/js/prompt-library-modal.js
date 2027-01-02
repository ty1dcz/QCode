// Q — Prompt Template Library Modal (flat DOM, zero innerHTML, XSS-safe)
import * as defaultApi from './api.js';
import { showToast } from './state.js';

const CATEGORIES = ['全部', '开发', '审查', '架构', '人设', '调试', '自定义'];
const FORM_CATEGORIES = [
  { value: 'dev', label: '开发' },
  { value: 'review', label: '审查' },
  { value: 'arch', label: '架构' },
  { value: 'persona', label: '人设' },
  { value: 'debug', label: '调试' },
  { value: 'custom', label: '自定义' },
];
const CONFIRM_RESET_MS = 4000;
const VARIABLE_PATTERN = /\{\{\s*([^{}]+?)\s*\}\}/g;

function safeToast(message, type = 'info', durationMs = 2600) {
  try {
    if (typeof showToast === 'function') {
      showToast(message, type, durationMs);
    }
  } catch {
    // Ignore toast failures in headless or minimal DOM test environments.
  }
}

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
    listPrompts: () =>
      typeof client.listPrompts === 'function'
        ? client.listPrompts()
        : fallbackRequestJson('/api/prompts'),
    savePrompt: (payload) =>
      typeof client.savePrompt === 'function'
        ? client.savePrompt(payload)
        : fallbackRequestJson('/api/prompts', { method: 'POST', body: payload }),
    deletePrompt: (id) =>
      typeof client.deletePrompt === 'function'
        ? client.deletePrompt(id)
        : fallbackRequestJson(`/api/prompts/${encodeId(id)}`, { method: 'DELETE' }),
  };
}

function extractErrorMessage(err, fallback = '操作失败') {
  const data = err?.data && typeof err.data === 'object' ? err.data : null;
  const msg = String(err?.message || data?.error || data?.message || fallback).trim();
  return msg || fallback;
}

/**
 * Extract deduplicated `{{var}}` placeholder names from template text.
 * @param {string} content
 * @param {Array<string | { name?: string, key?: string }>} [declaredVariables]
 * @returns {string[]}
 */
function extractTemplateVariables(content, declaredVariables = []) {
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

  const text = String(content ?? '');
  const re = new RegExp(VARIABLE_PATTERN.source, 'g');
  let match;
  while ((match = re.exec(text)) !== null) {
    const name = String(match[1] || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    vars.push(name);
  }

  return vars;
}

/**
 * Interpolate `{{var}}` placeholders using a function callback to avoid `$` replacement quirks.
 * @param {string} content
 * @param {Map<string, string> | Record<string, string>} values
 * @returns {string}
 */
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

function normalizeCategory(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '自定义';
  if (FORM_CATEGORIES.some((c) => c.label === value)) return value;
  const lower = value.toLowerCase();
  if (lower === 'dev' || lower === 'development' || lower === 'coding') return '开发';
  if (lower === 'review' || lower === 'code-review') return '审查';
  if (lower === 'arch' || lower === 'architecture' || lower === 'design') return '架构';
  if (lower === 'persona' || lower === 'role') return '人设';
  if (lower === 'debug' || lower === 'debugging') return '调试';
  if (lower === 'custom') return '自定义';
  return value;
}

function normalizePromptItem(raw, index = 0) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const id = String(item.id ?? item.templateId ?? item.slug ?? `prompt-${index}`).trim();
  const name = String(item.name ?? item.title ?? '未命名模板').trim() || '未命名模板';
  const category = normalizeCategory(item.category);
  const description = String(item.description ?? item.summary ?? '').trim();
  const content = String(item.content ?? item.template ?? item.prompt ?? '');
  const isBuiltin = Boolean(
    item.isBuiltin ??
      item.builtin ??
      item.builtIn ??
      (item.source === 'builtin') ??
      (item.readonly === true)
  );
  const variables = extractTemplateVariables(content, item.variables);

  return {
    id,
    name,
    category,
    description,
    content,
    isBuiltin,
    variables,
    raw: item,
  };
}

function extractPromptList(res) {
  if (Array.isArray(res)) return res;
  if (res && typeof res === 'object') {
    if (Array.isArray(res.prompts)) return res.prompts;
    if (Array.isArray(res.templates)) return res.templates;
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
  badge.textContent = '请求失败';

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

/**
 * Initialize the Prompt Library modal controller.
 *
 * @param {Object} [options]
 * @param {(opts: { id: string, title: string, type: string, onCleanup?: () => void }) => { overlay: HTMLElement, body: HTMLElement, isOpen: () => boolean, close?: () => void }} [options.openAgentModal]
 * @param {Record<string, any>} [options.apiClient]
 * @param {(text: string, template?: any) => void} [options.onInsertPrompt]
 * @param {(text: string, template?: any) => void} [options.onSendPrompt]
 * @returns {{ openPromptLibraryModal: () => any }}
 */
export function initPromptLibraryModal({
  openAgentModal,
  apiClient,
  onInsertPrompt,
  onSendPrompt,
} = {}) {
  const api = createApiAdapter(apiClient);

  function openPromptLibraryModal() {
    if (typeof openAgentModal !== 'function') {
      return null;
    }

    let prompts = [];
    let isLoading = false;
    let isSaving = false;
    let loadSeq = 0;
    let activeCategory = '全部';
    let searchQuery = '';
    let showCreateForm = false;
    let bannerError = null;
    let expandedTemplateId = null;

    const varValuesById = new Map();
    const busyDeleteIds = new Set();
    const confirmDeleteIds = new Set();
    const confirmTimers = new Map();

    const clearConfirmTimer = (id) => {
      const timer = confirmTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        confirmTimers.delete(id);
      }
    };

    const modal = openAgentModal({
      id: 'prompt-library-modal-overlay',
      title: 'Prompt 模板库',
      type: 'prompt-library',
      onCleanup: () => {
        for (const timer of confirmTimers.values()) {
          clearTimeout(timer);
        }
        confirmTimers.clear();
        confirmDeleteIds.clear();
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

    // --- Toolbar: meta + search + toggle create button ---
    const toolbar = document.createElement('div');
    toolbar.className = 'agent-modal-toolbar';

    const metaEl = document.createElement('span');
    metaEl.className = 'agent-modal-meta';
    metaEl.textContent = '正在加载模板…';

    const toolbarControls = document.createElement('div');
    toolbarControls.style.display = 'flex';
    toolbarControls.style.alignItems = 'center';
    toolbarControls.style.gap = '6px';
    toolbarControls.style.flex = '1 1 260px';
    toolbarControls.style.justifyContent = 'flex-end';
    toolbarControls.style.flexWrap = 'wrap';

    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'model-custom-input';
    searchInput.style.flex = '1 1 180px';
    searchInput.style.maxWidth = '260px';
    searchInput.placeholder = '搜索模板名称、描述或变量…';
    searchInput.setAttribute('aria-label', '搜索 Prompt 模板');

    const toggleCreateBtn = document.createElement('button');
    toggleCreateBtn.type = 'button';
    toggleCreateBtn.className = 'inline-card-btn is-primary';
    toggleCreateBtn.textContent = '+ 新建模板';
    toggleCreateBtn.setAttribute('aria-expanded', 'false');

    toolbarControls.append(searchInput, toggleCreateBtn);
    toolbar.append(metaEl, toolbarControls);

    // --- Category filter pills ---
    const filterRow = document.createElement('div');
    filterRow.style.display = 'flex';
    filterRow.style.alignItems = 'center';
    filterRow.style.gap = '6px';
    filterRow.style.flexWrap = 'wrap';
    filterRow.setAttribute('role', 'tablist');
    filterRow.setAttribute('aria-label', '模板分类筛选');

    const categoryButtons = new Map();
    for (const cat of CATEGORIES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'inline-card-btn';
      btn.textContent = cat;
      btn.addEventListener('click', () => {
        activeCategory = cat;
        renderFilterPills();
        renderList();
      });
      categoryButtons.set(cat, btn);
      filterRow.appendChild(btn);
    }

    const renderFilterPills = () => {
      for (const [cat, btn] of categoryButtons.entries()) {
        const active = cat === activeCategory;
        btn.className = `inline-card-btn${active ? ' is-primary' : ''}`;
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    };
    renderFilterPills();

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

    // --- Create custom template form ---
    const createForm = document.createElement('form');
    createForm.className = 'agent-form-card';
    createForm.style.boxShadow = 'none';
    createForm.hidden = true;

    const formTitle = document.createElement('div');
    formTitle.className = 'settings-section-title';
    formTitle.textContent = '新建自定义模板';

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
    nameInput.placeholder = '例如：深度代码审查';
    nameInput.setAttribute('aria-label', '模板名称');

    const categorySelect = document.createElement('select');
    categorySelect.className = 'model-custom-input agent-select';
    categorySelect.setAttribute('aria-label', '模板分类');
    for (const cat of FORM_CATEGORIES) {
      const opt = document.createElement('option');
      opt.value = cat.value;
      opt.textContent = cat.label;
      if (cat.value === 'custom') opt.selected = true;
      categorySelect.appendChild(opt);
    }

    const descInput = document.createElement('input');
    descInput.type = 'text';
    descInput.className = 'model-custom-input';
    descInput.placeholder = '简述模板用途与适用场景（可选）';
    descInput.setAttribute('aria-label', '模板描述');

    const contentTextarea = document.createElement('textarea');
    contentTextarea.className = 'agent-textarea';
    contentTextarea.rows = 4;
    contentTextarea.required = true;
    contentTextarea.placeholder = '输入 Prompt 内容，支持 {{file}} 等变量占位符';
    contentTextarea.setAttribute('aria-label', '模板内容');

    const contentField = makeField('模板内容', contentTextarea, { full: true });
    const contentHint = document.createElement('span');
    contentHint.className = 'agent-modal-meta';
    contentHint.textContent = '支持 {{file}} 等变量占位符，使用时将自动展开变量填写表单。';
    contentField.appendChild(contentHint);

    formGrid.append(
      makeField('名称', nameInput),
      makeField('分类', categorySelect),
      makeField('描述', descInput, { full: true }),
      contentField
    );

    const formActions = document.createElement('div');
    formActions.style.display = 'flex';
    formActions.style.alignItems = 'center';
    formActions.style.justifyContent = 'flex-end';
    formActions.style.gap = '6px';

    const cancelCreateBtn = document.createElement('button');
    cancelCreateBtn.type = 'button';
    cancelCreateBtn.className = 'inline-card-btn';
    cancelCreateBtn.textContent = '取消';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'inline-card-btn is-primary';
    saveBtn.textContent = '保存模板';

    formActions.append(cancelCreateBtn, saveBtn);
    createForm.append(formTitle, formGrid, formActions);

    const setCreateFormVisible = (visible) => {
      showCreateForm = Boolean(visible);
      createForm.hidden = !showCreateForm;
      toggleCreateBtn.textContent = showCreateForm ? '收起新建' : '+ 新建模板';
      toggleCreateBtn.setAttribute('aria-expanded', showCreateForm ? 'true' : 'false');
      if (showCreateForm) {
        nameInput.focus();
      }
    };

    const setSaveBusy = (busy) => {
      isSaving = busy;
      nameInput.disabled = busy;
      categorySelect.disabled = busy;
      descInput.disabled = busy;
      contentTextarea.disabled = busy;
      cancelCreateBtn.disabled = busy;
      saveBtn.disabled = busy;
      saveBtn.textContent = busy ? '保存中…' : '保存模板';
    };

    // --- Template cards list ---
    const listEl = document.createElement('div');
    listEl.className = 'agent-modal-list';

    modal.body.append(toolbar, filterRow, bannerSlot, createForm, listEl);

    const getVariableMap = (templateId, variables) => {
      let map = varValuesById.get(templateId);
      if (!map) {
        map = new Map();
        varValuesById.set(templateId, map);
      }
      for (const v of variables) {
        if (!map.has(v)) map.set(v, '');
      }
      return map;
    };

    const dispatchInsert = (text, tpl) => {
      try {
        onInsertPrompt?.(text, tpl);
      } finally {
        closeModal();
      }
    };

    const dispatchSend = (text, tpl) => {
      try {
        onSendPrompt?.(text, tpl);
      } finally {
        closeModal();
      }
    };

    const getFilteredPrompts = () => {
      const q = searchQuery.trim().toLowerCase();
      return prompts.filter((tpl) => {
        if (activeCategory !== '全部' && tpl.category !== activeCategory) {
          return false;
        }
        if (!q) return true;
        const haystack = [
          tpl.name,
          tpl.category,
          tpl.description,
          tpl.content,
          ...tpl.variables,
        ]
          .join('\n')
          .toLowerCase();
        return haystack.includes(q);
      });
    };

    const renderList = () => {
      if (!modal.isOpen()) return;
      listEl.textContent = '';

      if (isLoading && prompts.length === 0) {
        metaEl.textContent = '正在加载模板…';
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = '正在加载 Prompt 模板列表…';
        listEl.appendChild(empty);
        return;
      }

      const filtered = getFilteredPrompts();
      metaEl.textContent =
        filtered.length === prompts.length
          ? `共 ${prompts.length} 个模板`
          : `显示 ${filtered.length} / ${prompts.length} 个模板`;

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent =
          prompts.length === 0
            ? bannerError
              ? '无法加载模板列表，请检查上方错误信息'
              : '暂无可用模板，点击右上角「+ 新建模板」创建一个吧'
            : '没有匹配当前筛选条件的模板';
        listEl.appendChild(empty);
        return;
      }

      for (const tpl of filtered) {
        const hasVars = tpl.variables.length > 0;
        const isExpanded = hasVars && expandedTemplateId === tpl.id;
        const isDeleting = busyDeleteIds.has(tpl.id);
        const isConfirmingDelete = confirmDeleteIds.has(tpl.id);

        const card = document.createElement('div');
        card.className = 'agent-modal-card';
        card.style.boxShadow = 'none';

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
        titleEl.textContent = tpl.name;

        const categoryPill = document.createElement('span');
        categoryPill.className = 'agent-status-pill';
        categoryPill.textContent = tpl.category;

        const originPill = document.createElement('span');
        originPill.className = `agent-status-pill${tpl.isBuiltin ? ' is-ok' : ''}`;
        originPill.textContent = tpl.isBuiltin ? '内置' : '自定义';

        titleRow.append(titleEl, categoryPill, originPill);
        main.appendChild(titleRow);

        if (tpl.description) {
          const descEl = document.createElement('div');
          descEl.className = 'agent-modal-card-sub';
          descEl.style.fontFamily = 'inherit';
          descEl.style.marginTop = '2px';
          descEl.textContent = tpl.description;
          main.appendChild(descEl);
        }

        if (hasVars) {
          const varsRow = document.createElement('div');
          varsRow.style.display = 'flex';
          varsRow.style.alignItems = 'center';
          varsRow.style.flexWrap = 'wrap';
          varsRow.style.gap = '4px';
          varsRow.style.marginTop = '4px';

          for (const varName of tpl.variables) {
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

        if (hasVars) {
          const useBtn = document.createElement('button');
          useBtn.type = 'button';
          useBtn.className = 'inline-card-btn is-primary';
          useBtn.disabled = isDeleting;
          useBtn.textContent = isExpanded ? '收起变量' : '使用模板';
          useBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
          useBtn.addEventListener('click', () => {
            expandedTemplateId = isExpanded ? null : tpl.id;
            renderList();
          });
          actions.appendChild(useBtn);
        } else {
          const insertBtn = document.createElement('button');
          insertBtn.type = 'button';
          insertBtn.className = 'inline-card-btn';
          insertBtn.disabled = isDeleting;
          insertBtn.textContent = '填入输入框';
          insertBtn.addEventListener('click', () => dispatchInsert(tpl.content, tpl.raw));

          const sendBtn = document.createElement('button');
          sendBtn.type = 'button';
          sendBtn.className = 'inline-card-btn is-primary';
          sendBtn.disabled = isDeleting;
          sendBtn.textContent = '立即发送';
          sendBtn.addEventListener('click', () => dispatchSend(tpl.content, tpl.raw));

          actions.append(insertBtn, sendBtn);
        }

        if (!tpl.isBuiltin) {
          const deleteBtn = document.createElement('button');
          deleteBtn.type = 'button';
          deleteBtn.className = `inline-card-btn${isConfirmingDelete ? ' is-confirming' : ' is-danger'}`;
          deleteBtn.disabled = isDeleting;
          deleteBtn.textContent = isDeleting
            ? '删除中…'
            : isConfirmingDelete
              ? '确认删除？'
              : '删除';
          deleteBtn.addEventListener('click', () => void handleDelete(tpl));
          actions.appendChild(deleteBtn);
        }

        head.append(main, actions);
        card.appendChild(head);

        if (isExpanded) {
          const detail = document.createElement('div');
          detail.className = 'agent-modal-detail';

          const varMap = getVariableMap(tpl.id, tpl.variables);
          const varsGrid = document.createElement('div');
          varsGrid.className = 'agent-form-grid';

          for (const varName of tpl.variables) {
            const varInput = document.createElement('input');
            varInput.type = 'text';
            varInput.className = 'model-custom-input';
            varInput.value = varMap.get(varName) ?? '';
            varInput.placeholder = `输入 ${varName}`;
            varInput.setAttribute('aria-label', `变量 ${varName}`);
            varInput.addEventListener('input', () => {
              varMap.set(varName, varInput.value);
            });
            varsGrid.appendChild(makeField(`{{${varName}}}`, varInput));
          }

          const miniActions = document.createElement('div');
          miniActions.style.display = 'flex';
          miniActions.style.alignItems = 'center';
          miniActions.style.justifyContent = 'flex-end';
          miniActions.style.gap = '6px';
          miniActions.style.flexWrap = 'wrap';

          const insertVarBtn = document.createElement('button');
          insertVarBtn.type = 'button';
          insertVarBtn.className = 'inline-card-btn';
          insertVarBtn.textContent = '填入输入框';
          insertVarBtn.addEventListener('click', () => {
            const finalPrompt = interpolateTemplate(tpl.content, varMap);
            dispatchInsert(finalPrompt, tpl.raw);
          });

          const sendVarBtn = document.createElement('button');
          sendVarBtn.type = 'button';
          sendVarBtn.className = 'inline-card-btn is-primary';
          sendVarBtn.textContent = '立即发送';
          sendVarBtn.addEventListener('click', () => {
            const finalPrompt = interpolateTemplate(tpl.content, varMap);
            dispatchSend(finalPrompt, tpl.raw);
          });

          miniActions.append(insertVarBtn, sendVarBtn);
          detail.append(varsGrid, miniActions);
          card.appendChild(detail);
        }

        listEl.appendChild(card);
      }
    };

    const loadPrompts = async ({ keepBanner = false } = {}) => {
      const seq = ++loadSeq;
      isLoading = true;
      if (!keepBanner) {
        bannerError = null;
        renderBanner();
      }
      renderList();

      try {
        const res = await api.listPrompts();
        if (!modal.isOpen() || seq !== loadSeq) return;
        prompts = extractPromptList(res)
          .map((item, idx) => normalizePromptItem(item, idx))
          .filter((item) => item.id);
        if (expandedTemplateId && !prompts.some((item) => item.id === expandedTemplateId)) {
          expandedTemplateId = null;
        }
      } catch (err) {
        if (!modal.isOpen() || seq !== loadSeq) return;
        bannerError = extractErrorMessage(err, '读取 Prompt 模板列表失败');
        renderBanner();
        safeToast(bannerError, 'error', 3200);
      } finally {
        if (seq === loadSeq) {
          isLoading = false;
          if (modal.isOpen()) renderList();
        }
      }
    };

    const handleSave = async (event) => {
      event.preventDefault();
      if (isSaving) return;

      const name = nameInput.value.trim();
      const category = categorySelect.value || 'custom';
      const description = descInput.value.trim();
      const content = contentTextarea.value;

      if (!name || !content.trim()) {
        bannerError = '请填写模板名称和模板内容';
        renderBanner();
        return;
      }

      setSaveBusy(true);
      bannerError = null;
      renderBanner();

      try {
        await api.savePrompt({
          name,
          category,
          description,
          content,
          isPersona: category === 'persona',
        });
        if (!modal.isOpen()) return;
        nameInput.value = '';
        descInput.value = '';
        contentTextarea.value = '';
        categorySelect.value = 'custom';
        setCreateFormVisible(false);
        safeToast(`已保存模板「${name}」`, 'success', 2400);
        await loadPrompts({ keepBanner: false });
      } catch (err) {
        if (!modal.isOpen()) return;
        bannerError = extractErrorMessage(err, '保存模板失败');
        renderBanner();
        safeToast(bannerError, 'error', 3400);
      } finally {
        if (modal.isOpen()) setSaveBusy(false);
      }
    };

    const handleDelete = async (tpl) => {
      if (tpl.isBuiltin || busyDeleteIds.has(tpl.id)) return;

      if (!confirmDeleteIds.has(tpl.id)) {
        confirmDeleteIds.add(tpl.id);
        clearConfirmTimer(tpl.id);
        confirmTimers.set(
          tpl.id,
          setTimeout(() => {
            confirmTimers.delete(tpl.id);
            if (confirmDeleteIds.delete(tpl.id) && modal.isOpen()) {
              renderList();
            }
          }, CONFIRM_RESET_MS)
        );
        renderList();
        return;
      }

      clearConfirmTimer(tpl.id);
      confirmDeleteIds.delete(tpl.id);
      busyDeleteIds.add(tpl.id);
      bannerError = null;
      renderBanner();
      renderList();

      try {
        await api.deletePrompt(tpl.id);
        if (!modal.isOpen()) return;
        varValuesById.delete(tpl.id);
        if (expandedTemplateId === tpl.id) expandedTemplateId = null;
        safeToast(`已删除模板「${tpl.name}」`, 'info', 2200);
        await loadPrompts({ keepBanner: false });
      } catch (err) {
        if (!modal.isOpen()) return;
        bannerError = extractErrorMessage(err, '删除模板失败');
        renderBanner();
        safeToast(bannerError, 'error', 3400);
      } finally {
        busyDeleteIds.delete(tpl.id);
        if (modal.isOpen()) renderList();
      }
    };

    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      renderList();
    });
    toggleCreateBtn.addEventListener('click', () => {
      setCreateFormVisible(!showCreateForm);
    });
    cancelCreateBtn.addEventListener('click', () => {
      setCreateFormVisible(false);
    });
    createForm.addEventListener('submit', (event) => void handleSave(event));

    void loadPrompts();
    return modal;
  }

  return { openPromptLibraryModal };
}
