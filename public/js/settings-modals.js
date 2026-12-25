// Q — Wave-2 Settings & Operational Modals (Usage, Search, Automation, CDP)
import * as api from './api.js';
import {
  getState,
  setState,
  showToast,
} from './state.js';

const DEFAULT_CDP_ENDPOINT = 'http://127.0.0.1:9222';

export function initSettingsModals({
  openAgentModal,
  clamp,
  normalizeToolsPayload,
  normalizeCdpStatus,
}) {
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
    ctxInput.placeholder = '如 128000 / 200000 / 512000 / 1048576';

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
    launchTitle.textContent = '启用浏览器远程调试（推荐免配置）';
    const launchHint = document.createElement('div');
    launchHint.className = 'agent-modal-meta';
    launchHint.textContent = '推荐：在 Chrome 地址栏打开 chrome://inspect/#remote-debugging（Edge 为 edge://inspect/#remote-debugging）开启远程调试，Q 会自动发现 DevToolsActivePort，无需手填地址。如需旧版 HTTP 调试端口，也可在 PowerShell 运行以下命令：';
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
      } else if (nextStatus.reachable && nextStatus.autoDetected) {
        const browserPart = nextStatus.browser ? ` · ${nextStatus.browser}` : '';
        statusBadge.className = 'agent-status-pill is-warn';
        statusBadge.textContent = `已自动发现${browserPart} · 待连接`;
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
        errorEl.className = 'agent-error-text cdp-error-text';
        errorEl.textContent = nextStatus.error;
      } else if (nextStatus.note && !nextStatus.connected) {
        errorEl.hidden = false;
        errorEl.className = 'agent-modal-meta cdp-error-text';
        errorEl.textContent = nextStatus.note;
      } else {
        errorEl.hidden = true;
        errorEl.className = 'agent-error-text cdp-error-text';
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
        } else if (nextStatus.reachable && nextStatus.autoDetected) {
          empty.textContent = '已自动发现本机浏览器 DevToolsActivePort，点击「连接」并在浏览器中点击允许后查看标签页';
        } else if (nextStatus.reachable) {
          empty.textContent = '调试端口可达，暂无可见标签页';
        } else {
          empty.textContent = '开启 chrome://inspect/#remote-debugging 或启动带远程调试端口的 Chrome / Edge 后，点击「刷新」查看标签页';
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

  return {
    openUsageModal,
    openSearchConfigModal,
    openAutomationModal,
    openCdpModal,
  };
}
