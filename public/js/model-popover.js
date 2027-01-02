// Q — Live Model, Endpoint & 7-step Thinking Intensity Popover
import * as api from './api.js';
import {
  getState,
  setState,
  showToast,
} from './state.js';

export function initModelPopover({
  modelPill,
  modelPillLabel,
  clamp,
  onCloseWorkspacePopover,
  onOpenSettings,
}) {
  // Live Model, Endpoint & 7-step Thinking Intensity Popover (anchored to #model-pill)
  const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const PROTOCOL_OPTIONS = [
    { value: '', label: '协议：跟随全局设置' },
    { value: 'chat_completions', label: '协议：OpenAI Chat Completions' },
    { value: 'responses', label: '协议：OpenAI Responses (/v1/responses)' },
    { value: 'anthropic_messages', label: '协议：Anthropic Messages (/v1/messages)' },
    { value: 'gemini_native', label: '协议：Gemini Native' },
  ];
  const PROTOCOL_SHORT_LABELS = {
    chat_completions: 'Chat',
    responses: 'Responses',
    anthropic_messages: 'Anthropic',
    gemini_native: 'Gemini',
  };
  let modelPopoverEl = null;
  let modelConfigOpen = false;
  let modelMeta = {
    hasApiKey: false,
    apiKeyMasked: '',
    apiProtocol: 'chat_completions',
    activeProfileId: null,
    profiles: [],
  };
  let remoteModels = [];
  let modelTestStatus = null; // { ok: boolean, text: string } | null
  let modelTestBusy = false;
  let apiKeyVisible = false;
  let draftConn = { name: '', baseUrl: '', model: '', apiKey: '', apiProtocol: '', useCurrentKey: false };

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

  function closeModelPopover({ restoreFocus = false } = {}) {
    apiKeyVisible = false;
    if (!modelPopoverEl) return;
    modelPopoverEl.remove();
    modelPopoverEl = null;
    if (modelPill) {
      modelPill.setAttribute('aria-expanded', 'false');
      if (restoreFocus) {
        try { modelPill.focus(); } catch {}
      }
    }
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
    if (typeof data.apiProtocol === 'string' && data.apiProtocol) modelMeta.apiProtocol = data.apiProtocol;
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
    const activeProf = modelMeta.activeProfileId
      ? (modelMeta.profiles || []).find((p) => p && p.id === modelMeta.activeProfileId)
      : null;
    draftConn.baseUrl = health.baseUrl || '';
    draftConn.model = health.model || '';
    draftConn.apiKey = '';
    draftConn.name = '';
    draftConn.apiProtocol = activeProf?.apiProtocol || '';
    draftConn.useCurrentKey = false;
    apiKeyVisible = false;
  }

  async function saveModelSettings(patch) {
    try {
      const updated = await api.updateModels(patch);
      applyModelsPayload(updated);
      if (patch.baseUrl !== undefined) {
        draftConn.baseUrl = updated?.baseUrl || draftConn.baseUrl;
        draftConn.apiKey = '';
        apiKeyVisible = false;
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
        apiProtocol: draftConn.apiProtocol || '',
        ...(draftConn.apiKey.trim() ? { apiKey: draftConn.apiKey.trim() } : {}),
        ...(draftConn.useCurrentKey ? { useCurrentKey: true } : {}),
        activate: true,
      });
      applyModelsPayload(updated);
      draftConn.apiKey = '';
      draftConn.name = '';
      draftConn.apiProtocol = '';
      draftConn.useCurrentKey = false;
      apiKeyVisible = false;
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
      apiKeyVisible = false;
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
        const nameRow = document.createElement('span');
        nameRow.className = 'model-profile-name-row';
        const nameEl = document.createElement('span');
        nameEl.className = 'model-profile-name';
        nameEl.textContent = prof.name || prof.model;
        nameRow.appendChild(nameEl);
        if (prof.apiProtocol && PROTOCOL_SHORT_LABELS[prof.apiProtocol]) {
          const protoBadge = document.createElement('span');
          protoBadge.className = 'model-protocol-badge';
          protoBadge.textContent = PROTOCOL_SHORT_LABELS[prof.apiProtocol];
          protoBadge.title = `接口协议：${prof.apiProtocol}`;
          nameRow.appendChild(protoBadge);
        }
        const metaEl = document.createElement('span');
        metaEl.className = 'model-profile-meta';
        let host = prof.baseUrl;
        try { host = new URL(prof.baseUrl).host; } catch { /* ignore */ }
        metaEl.textContent = `${prof.model} · ${host}`;
        pickBtn.append(nameRow, metaEl);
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
      if (!modelConfigOpen) apiKeyVisible = false;
      if (modelConfigOpen && !draftConn.baseUrl) syncDraftFromCurrent();
      renderModelPopoverContent();
      positionModelPopover();
    });
    headRow.append(modelTitle, cfgToggleBtn);
    modelSection.appendChild(headRow);

    if (currentBaseUrl) {
      const endpointBadge = document.createElement('div');
      endpointBadge.className = 'model-endpoint-badge';
      const protoLabel = PROTOCOL_SHORT_LABELS[modelMeta.apiProtocol] || '';
      const protoBit = protoLabel ? ` · ${protoLabel}` : '';
      endpointBadge.textContent = `${currentBaseUrl}${protoBit}${modelMeta.hasApiKey ? ` · Key ${modelMeta.apiKeyMasked}` : ' · 无 Key'}`;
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

      const keyRow = document.createElement('div');
      keyRow.className = 'model-conn-key-row';

      const keyInput = document.createElement('input');
      keyInput.type = apiKeyVisible ? 'text' : 'password';
      keyInput.className = 'model-custom-input';
      keyInput.autocomplete = 'off';
      keyInput.placeholder = modelMeta.hasApiKey
        ? `API Key（同域名留空保留 ${modelMeta.apiKeyMasked}）`
        : 'API Key（本地回环可留空）';
      keyInput.value = draftConn.apiKey;
      keyInput.setAttribute('aria-label', 'API Key');
      keyInput.addEventListener('input', () => { draftConn.apiKey = keyInput.value; });

      const keyEyeBtn = document.createElement('button');
      keyEyeBtn.type = 'button';
      keyEyeBtn.className = 'inline-card-btn search-key-eye-btn';
      keyEyeBtn.textContent = apiKeyVisible ? '隐藏' : '显示';
      keyEyeBtn.setAttribute('aria-pressed', apiKeyVisible ? 'true' : 'false');
      keyEyeBtn.setAttribute('aria-label', '显示或隐藏 API Key');
      keyEyeBtn.addEventListener('click', () => {
        apiKeyVisible = !apiKeyVisible;
        keyInput.type = apiKeyVisible ? 'text' : 'password';
        keyEyeBtn.textContent = apiKeyVisible ? '隐藏' : '显示';
        keyEyeBtn.setAttribute('aria-pressed', apiKeyVisible ? 'true' : 'false');
      });

      keyRow.append(keyInput, keyEyeBtn);

      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'model-custom-input';
      nameInput.placeholder = '配置备注名（可选，如 公司中转 / 本地 Ollama）';
      nameInput.value = draftConn.name;
      nameInput.setAttribute('aria-label', '配置备注名');
      nameInput.addEventListener('input', () => { draftConn.name = nameInput.value; });

      const protoSelect = document.createElement('select');
      protoSelect.className = 'model-custom-input model-protocol-select';
      protoSelect.setAttribute('aria-label', '接口协议');
      for (const opt of PROTOCOL_OPTIONS) {
        const o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.label;
        protoSelect.appendChild(o);
      }
      protoSelect.value = draftConn.apiProtocol || '';
      protoSelect.addEventListener('change', () => {
        draftConn.apiProtocol = protoSelect.value;
      });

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

      const discoverBtn = document.createElement('button');
      discoverBtn.type = 'button';
      discoverBtn.className = 'model-apply-btn';
      discoverBtn.title = '自动探测本机 Ollama / LM Studio / LocalAI 模型';
      discoverBtn.textContent = '探测本地';
      discoverBtn.addEventListener('click', async () => {
        discoverBtn.disabled = true;
        discoverBtn.textContent = '探测中…';
        try {
          const data = await api.discoverLocalModels();
          const reachable = (data?.providers || []).filter((p) => p.reachable && p.models.length > 0);
          if (!reachable.length) {
            modelTestStatus = { ok: false, text: '未探测到正在运行的本机 Ollama / LM Studio 服务' };
          } else {
            const first = reachable[0];
            draftConn.baseUrl = first.baseUrl;
            draftConn.model = first.models[0].id;
            draftConn.apiKey = '';
            remoteModels = reachable.flatMap((p) => p.models.map((m) => m.id));
            modelTestStatus = {
              ok: true,
              text: `已发现 ${reachable.map((p) => `${p.provider}(${p.models.length})`).join(' / ')}，已填入 ${first.baseUrl}`
            };
            showToast(`发现 ${remoteModels.length} 个本机模型`, 'success', 2000);
          }
        } catch (err) {
          modelTestStatus = { ok: false, text: `探测失败：${err?.message || '未知错误'}` };
        } finally {
          discoverBtn.disabled = false;
          if (modelPopoverEl) {
            renderModelPopoverContent();
            positionModelPopover();
          }
        }
      });

      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'model-apply-btn is-primary';
      saveBtn.textContent = '保存并切换';
      actionRow.append(testBtn, discoverBtn, saveBtn);

      connSection.addEventListener('submit', (event) => {
        event.preventDefault();
        handleSaveModelProfile();
      });

      connSection.append(urlInput, modelIdInput, keyRow, protoSelect, nameInput, useKeyLabel, actionRow);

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

    // Section 5: Quick Settings Links
    if (typeof onOpenSettings === 'function') {
      const footerLinks = document.createElement('div');
      footerLinks.className = 'model-popover-footer-links';

      const routingBtn = document.createElement('button');
      routingBtn.type = 'button';
      routingBtn.className = 'model-footer-link-btn';
      routingBtn.textContent = '模型路由与策略 ↗';
      routingBtn.addEventListener('click', () => {
        closeModelPopover();
        onOpenSettings({ tab: 'runtime' });
      });

      const usageBtn = document.createElement('button');
      usageBtn.type = 'button';
      usageBtn.className = 'model-footer-link-btn';
      usageBtn.textContent = '用量与单价 ↗';
      usageBtn.addEventListener('click', () => {
        closeModelPopover();
        onOpenSettings({ tab: 'usage' });
      });

      footerLinks.append(routingBtn, usageBtn);
      modelPopoverEl.appendChild(footerLinks);
    }
  }

  async function openModelPopover({ expandConfig = false } = {}) {
    onCloseWorkspacePopover?.();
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

  return {
    open: openModelPopover,
    close: closeModelPopover,
    isOpen: () => Boolean(modelPopoverEl),
    updatePillDisplay: updateModelPillDisplay,
  };
}
