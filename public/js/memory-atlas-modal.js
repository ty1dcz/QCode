// Q — Memory Atlas Modal (Clusters, Semantic Dedupe & JSON Vault Import/Export)
// Vanilla ESM, zero external dependencies, strictly XSS-safe DOM (no innerHTML).
import { showToast } from './state.js';

const CATEGORY_LABELS = Object.freeze({
  general: '通用',
  preference: '偏好',
  user: '用户',
  project: '项目',
  cs_demo: 'CS Demo',
});

function safeToast(message, type = 'info', durationMs = 2600) {
  try {
    if (typeof showToast === 'function') {
      showToast(message, type, durationMs);
    }
  } catch {
    // Ignore toast errors in minimal/headless test environments.
  }
}

function toSafeText(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  const str = String(value).trim();
  return str || fallback;
}

function formatCategoryLabel(category) {
  const key = toSafeText(category, 'general').toLowerCase();
  return CATEGORY_LABELS[key] || toSafeText(category, '通用');
}

function formatTimestamp(ts) {
  if (ts === undefined || ts === null || ts === '') return '';
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const ms = ts < 1e12 ? ts * 1000 : ts;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleString('zh-CN', { hour12: false });
    }
  }
  const d = new Date(String(ts));
  if (!Number.isNaN(d.getTime())) {
    return d.toLocaleString('zh-CN', { hour12: false });
  }
  return String(ts);
}

function normalizeTags(rawTags) {
  if (!Array.isArray(rawTags)) return [];
  const seen = new Set();
  const tags = [];
  for (const raw of rawTags) {
    const tag = toSafeText(raw);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}

function createPill(text, toneClass = '') {
  const pill = document.createElement('span');
  pill.className = `agent-status-pill${toneClass ? ` ${toneClass}` : ''}`;
  pill.textContent = text;
  return pill;
}

function createErrorCard(message, onRetry) {
  const card = document.createElement('div');
  card.className = 'agent-modal-card';

  const head = document.createElement('div');
  head.className = 'agent-modal-card-head';

  const main = document.createElement('div');
  main.className = 'agent-modal-card-main';

  const titleRow = document.createElement('div');
  titleRow.className = 'agent-modal-card-title-row';
  titleRow.append(createPill('请求失败', 'is-err'));

  const title = document.createElement('span');
  title.className = 'agent-modal-card-title';
  title.textContent = toSafeText(message, '加载失败');
  titleRow.appendChild(title);

  main.appendChild(titleRow);

  if (typeof onRetry === 'function') {
    const actions = document.createElement('div');
    actions.className = 'agent-modal-card-actions';

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'inline-card-btn is-primary';
    retryBtn.textContent = '重试';
    retryBtn.addEventListener('click', () => onRetry());
    actions.appendChild(retryBtn);
    head.append(main, actions);
  } else {
    head.append(main);
  }

  card.appendChild(head);
  return card;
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
    err.data = data;
    throw err;
  }
  return data;
}

function createApiAdapter(apiClient) {
  const client = apiClient && typeof apiClient === 'object' ? apiClient : {};
  return {
    getMemoryClusters: () =>
      typeof client.getMemoryClusters === 'function'
        ? client.getMemoryClusters()
        : fallbackRequestJson('/api/memories/clusters'),
    findMemoryDuplicates: () =>
      typeof client.findMemoryDuplicates === 'function'
        ? client.findMemoryDuplicates()
        : fallbackRequestJson('/api/memories/duplicates'),
    mergeMemories: (payload) =>
      typeof client.mergeMemories === 'function'
        ? client.mergeMemories(payload)
        : fallbackRequestJson('/api/memories/merge', { method: 'POST', body: payload }),
    exportMemories: () =>
      typeof client.exportMemories === 'function'
        ? client.exportMemories()
        : fallbackRequestJson('/api/memories/export'),
    importMemories: (payload) =>
      typeof client.importMemories === 'function'
        ? client.importMemories(payload)
        : fallbackRequestJson('/api/memories/import', { method: 'POST', body: payload }),
  };
}

function normalizeMemoryItem(raw, fallbackIndex = 0) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const id = toSafeText(obj.id ?? obj.memoryId, `mem-${fallbackIndex}`);
  const key = toSafeText(obj.key);
  const category = toSafeText(obj.category, 'general');
  const content = toSafeText(obj.content ?? obj.text ?? obj.value, '');
  const tags = normalizeTags(obj.tags);
  const updatedAt = obj.updatedAt ?? obj.updated_at ?? obj.createdAt ?? obj.created_at ?? '';
  return { id, key, category, content, tags, updatedAt };
}

function normalizeClustersPayload(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const rawClusters = Array.isArray(raw)
    ? raw
    : Array.isArray(data.clusters)
      ? data.clusters
      : Array.isArray(data.groups)
        ? data.groups
        : [];

  const clusters = rawClusters.map((item, idx) => {
    const obj = item && typeof item === 'object' ? item : {};
    const rawMemories = Array.isArray(obj.memories)
      ? obj.memories
      : Array.isArray(obj.items)
        ? obj.items
        : Array.isArray(obj.members)
          ? obj.members
          : [];
    const memories = rawMemories.map((m, mIdx) => normalizeMemoryItem(m, mIdx));
    const category = toSafeText(
      obj.category ?? obj.dominantCategory ?? memories[0]?.category,
      'general'
    );
    const sharedTags = normalizeTags(
      obj.sharedTags ?? obj.tags ?? obj.commonTags ?? obj.keywords
    );
    const countRaw = Number(obj.count ?? obj.size ?? memories.length);
    const count = Number.isFinite(countRaw) && countRaw >= 0 ? countRaw : memories.length;
    const id = toSafeText(obj.id ?? obj.clusterId, `cluster-${idx}`);
    const title = toSafeText(
      obj.title ?? obj.label ?? obj.name ?? obj.topic,
      sharedTags.length > 0
        ? `${formatCategoryLabel(category)} · ${sharedTags.slice(0, 3).join(' / ')}`
        : `${formatCategoryLabel(category)} 聚类 #${idx + 1}`
    );
    const summary = toSafeText(obj.summary ?? obj.description);
    return { id, title, category, sharedTags, memories, count, summary };
  });

  const computedTotal = clusters.reduce((acc, c) => acc + c.count, 0);
  const totalMemoriesRaw = Number(
    data.totalMemories ?? data.total ?? data.memoryCount ?? data.summary?.totalMemories
  );
  const totalMemories =
    Number.isFinite(totalMemoriesRaw) && totalMemoriesRaw >= 0 ? totalMemoriesRaw : computedTotal;

  const clusterCountRaw = Number(
    data.clusterCount ?? data.totalClusters ?? data.summary?.clusterCount
  );
  const clusterCount =
    Number.isFinite(clusterCountRaw) && clusterCountRaw >= 0 ? clusterCountRaw : clusters.length;

  return { totalMemories, clusterCount, clusters };
}

function normalizeSimilarityPercent(pair) {
  const rawPct = pair.similarityPercent ?? pair.percent;
  if (rawPct !== undefined && rawPct !== null && Number.isFinite(Number(rawPct))) {
    const num = Number(rawPct);
    return Math.max(0, Math.min(100, Math.round(num * 10) / 10));
  }
  const rawSim = Number(pair.similarity ?? pair.score ?? 0);
  if (!Number.isFinite(rawSim)) return 0;
  const pct = rawSim <= 1 ? rawSim * 100 : rawSim;
  return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
}

function normalizeDuplicatesPayload(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const rawPairs = Array.isArray(raw)
    ? raw
    : Array.isArray(data.pairs)
      ? data.pairs
      : Array.isArray(data.duplicates)
        ? data.duplicates
        : Array.isArray(data.items)
          ? data.items
          : [];

  const pairs = [];
  rawPairs.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const rawLeft =
      item.left ?? item.a ?? item.memoryA ?? item.source ?? item.first ?? item.memories?.[0];
    const rawRight =
      item.right ?? item.b ?? item.memoryB ?? item.target ?? item.second ?? item.memories?.[1];
    if (!rawLeft || !rawRight) return;

    const left = normalizeMemoryItem(rawLeft, idx * 2);
    const right = normalizeMemoryItem(rawRight, idx * 2 + 1);
    const similarityPercent = normalizeSimilarityPercent(item);
    const matchType = toSafeText(item.matchType ?? item.reason ?? item.method);
    const polarityConflict = Boolean(
      item.polarityConflict ??
        item.polarityMismatch ??
        item.hasPolarityConflict ??
        item.conflictingPolarity
    );
    const polarityNotice = toSafeText(
      item.polarityNotice ??
        item.polarityWarning ??
        item.polarityGuardReason ??
        item.guardNotice ??
        (typeof item.polarityGuard === 'string' ? item.polarityGuard : '')
    );
    const id = toSafeText(item.id, `${left.id}::${right.id}`);
    const suggestedKeepId = toSafeText(item.suggestedKeepId);
    pairs.push({
      id,
      left,
      right,
      similarityPercent,
      matchType,
      suggestedKeepId,
      polarityConflict,
      polarityNotice,
    });
  });

  const guardedCountRaw = Number(
    data.polaritySkippedCount ??
      data.skippedPolarityConflicts ??
      data.polarityGuardedCount ??
      data.summary?.polaritySkippedCount
  );
  const guardedCount =
    Number.isFinite(guardedCountRaw) && guardedCountRaw > 0 ? guardedCountRaw : 0;

  return { pairs, guardedCount };
}

function extractVaultMemories(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.memories)) return parsed.memories;
    if (Array.isArray(parsed.items)) return parsed.items;
    if (Array.isArray(parsed.data)) return parsed.data;
    if (parsed.vault && typeof parsed.vault === 'object' && Array.isArray(parsed.vault.memories)) {
      return parsed.vault.memories;
    }
  }
  return null;
}

function normalizeImportCounts(res) {
  const obj = res && typeof res === 'object' ? res : {};
  const source =
    (obj.summary && typeof obj.summary === 'object' && obj.summary) ||
    (obj.counts && typeof obj.counts === 'object' && obj.counts) ||
    obj;

  const pickNum = (candidates) => {
    for (const c of candidates) {
      const n = Number(c);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return 0;
  };

  const hasSplitSkip =
    source.skipIdentical !== undefined || source.skipDuplicate !== undefined;
  const skippedCombined = hasSplitSkip
    ? (Number.isFinite(Number(source.skipIdentical)) ? Math.max(0, Math.floor(Number(source.skipIdentical))) : 0) +
      (Number.isFinite(Number(source.skipDuplicate)) ? Math.max(0, Math.floor(Number(source.skipDuplicate))) : 0)
    : pickNum([
        source.skipped,
        source.duplicates,
        source.ignored,
        source.skippedDuplicates,
        source.toSkip,
        obj.skipped,
        obj.duplicates,
      ]);

  return {
    added: pickNum([
      source.add,
      source.added,
      source.inserted,
      source.created,
      source.newCount,
      source.toCreate,
      obj.add,
      obj.added,
      obj.inserted,
      obj.created,
    ]),
    updated: pickNum([
      source.updateKey,
      source.updated,
      source.overwritten,
      source.replaced,
      source.updatedByKey,
      source.toUpdate,
      obj.updateKey,
      obj.updated,
      obj.overwritten,
    ]),
    skipped: skippedCombined,
    invalid: pickNum([source.invalid, obj.invalid]),
  };
}

function renderTagRow(tags) {
  const row = document.createElement('div');
  row.style.display = 'flex';
  row.style.alignItems = 'center';
  row.style.gap = '4px';
  row.style.flexWrap = 'wrap';
  for (const tag of tags) {
    const pill = document.createElement('span');
    pill.className = 'agent-status-pill';
    pill.textContent = `#${tag}`;
    row.appendChild(pill);
  }
  return row;
}

function renderMemoryPane(labelText, mem, { suggested = false } = {}) {
  const pane = document.createElement('div');
  pane.style.border = suggested ? '1px solid var(--accent-border, var(--border-strong))' : '1px solid var(--border)';
  pane.style.borderRadius = '6px';
  pane.style.background = 'var(--bg-canvas)';
  pane.style.padding = '10px 12px';
  pane.style.display = 'flex';
  pane.style.flexDirection = 'column';
  pane.style.gap = '6px';
  pane.style.minWidth = '0';

  const topRow = document.createElement('div');
  topRow.className = 'agent-modal-card-title-row';

  const sideBadge = createPill(labelText, '');
  const catBadge = createPill(formatCategoryLabel(mem.category), 'is-ok');
  topRow.append(sideBadge, catBadge);

  if (suggested) {
    topRow.appendChild(createPill('推荐保留', 'is-ok'));
  }

  if (mem.key) {
    const keyEl = document.createElement('span');
    keyEl.className = 'agent-modal-card-sub';
    keyEl.textContent = `key: ${mem.key}`;
    topRow.appendChild(keyEl);
  }

  pane.appendChild(topRow);

  const contentEl = document.createElement('div');
  contentEl.style.fontSize = '12.5px';
  contentEl.style.lineHeight = '1.55';
  contentEl.style.color = 'var(--text)';
  contentEl.style.overflowWrap = 'anywhere';
  contentEl.style.whiteSpace = 'pre-wrap';
  contentEl.textContent = mem.content || '(空内容)';
  pane.appendChild(contentEl);

  if (mem.tags.length > 0) {
    pane.appendChild(renderTagRow(mem.tags));
  }

  const metaParts = [`id: ${mem.id}`];
  const formattedDate = formatTimestamp(mem.updatedAt);
  if (formattedDate) metaParts.push(formattedDate);

  const metaEl = document.createElement('div');
  metaEl.className = 'agent-modal-card-sub';
  metaEl.textContent = metaParts.join(' · ');
  pane.appendChild(metaEl);

  return pane;
}

/**
 * Initialize the Memory Atlas modal controller (Clusters, Dedupe & JSON Vault).
 *
 * @param {Object} [options]
 * @param {(opts: { id: string, title: string, type: string, onCleanup?: () => void }) => { overlay: HTMLElement, body: HTMLElement, isOpen?: () => boolean, close?: () => void }} [options.openAgentModal]
 * @param {{
 *   getMemoryClusters?: () => Promise<any>,
 *   findMemoryDuplicates?: () => Promise<any>,
 *   mergeMemories?: (opts: { keepId: string, removeId: string }) => Promise<any>,
 *   exportMemories?: () => Promise<any>,
 *   importMemories?: (opts: { memories: any[], dryRun: boolean }) => Promise<any>
 * }} [options.apiClient]
 * @param {() => void} [options.onMemoriesChanged]
 * @returns {{ openMemoryAtlasModal: (opts?: { tab?: 'clusters' | 'dedupe' | 'vault' }) => any }}
 */
export function initMemoryAtlasModal({ openAgentModal, apiClient, onMemoriesChanged } = {}) {
  const api = createApiAdapter(apiClient);

  /**
   * Open the Memory Atlas modal.
   * @param {{ tab?: 'clusters' | 'dedupe' | 'vault' }} [opts]
   */
  function openMemoryAtlasModal({ tab = 'clusters' } = {}) {
    if (typeof openAgentModal !== 'function') {
      return null;
    }

    let activeTab = tab === 'dedupe' || tab === 'vault' ? tab : 'clusters';
    let disposed = false;
    let clustersSeq = 0;
    let dedupeSeq = 0;

    let clustersState = { status: 'idle', data: null, error: null, stale: false };
    let dedupeState = { status: 'idle', data: null, error: null, stale: false };
    const expandedClusterIds = new Set();
    const mergingPairIds = new Set();

    let vaultState = {
      exporting: false,
      fileName: '',
      memories: null,
      previewing: false,
      importing: false,
      dryRunResult: null,
      importResult: null,
      error: '',
    };

    const modal = openAgentModal({
      id: 'memory-atlas-modal-overlay',
      title: 'Memory Atlas · 记忆聚类、去重与备份',
      type: 'memory-atlas',
      onCleanup: () => {
        disposed = true;
      },
    });

    if (!modal || !modal.body) {
      return null;
    }

    const dialogEl = modal.overlay?.querySelector?.('.agent-modal-dialog');
    if (dialogEl) {
      dialogEl.style.width = 'min(880px, 94vw)';
      dialogEl.style.maxWidth = '94vw';
    }

    const isStillActive = () =>
      !disposed && (typeof modal.isOpen !== 'function' || modal.isOpen());

    // --- Top Tab & Refresh Toolbar ---
    const toolbar = document.createElement('div');
    toolbar.className = 'agent-modal-toolbar';
    toolbar.style.paddingBottom = '8px';
    toolbar.style.borderBottom = '1px solid var(--border)';

    const tabList = document.createElement('div');
    tabList.setAttribute('role', 'tablist');
    tabList.setAttribute('aria-label', 'Memory Atlas 功能切换');
    tabList.style.display = 'inline-flex';
    tabList.style.alignItems = 'center';
    tabList.style.gap = '6px';
    tabList.style.flexWrap = 'wrap';

    const clustersTabBtn = document.createElement('button');
    clustersTabBtn.type = 'button';
    clustersTabBtn.setAttribute('role', 'tab');
    clustersTabBtn.textContent = '知识聚类 (Clusters)';

    const dedupeTabBtn = document.createElement('button');
    dedupeTabBtn.type = 'button';
    dedupeTabBtn.setAttribute('role', 'tab');
    dedupeTabBtn.textContent = '语义去重 (Dedupe)';

    const vaultTabBtn = document.createElement('button');
    vaultTabBtn.type = 'button';
    vaultTabBtn.setAttribute('role', 'tab');
    vaultTabBtn.textContent = 'JSON 导入 / 导出 (Vault)';

    tabList.append(clustersTabBtn, dedupeTabBtn, vaultTabBtn);

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'ghost-button small-button';
    refreshBtn.textContent = '刷新';

    toolbar.append(tabList, refreshBtn);

    // --- Tab Panels ---
    const clustersPanel = document.createElement('div');
    clustersPanel.setAttribute('role', 'tabpanel');
    clustersPanel.style.display = 'flex';
    clustersPanel.style.flexDirection = 'column';
    clustersPanel.style.gap = '12px';

    const dedupePanel = document.createElement('div');
    dedupePanel.setAttribute('role', 'tabpanel');
    dedupePanel.style.display = 'flex';
    dedupePanel.style.flexDirection = 'column';
    dedupePanel.style.gap = '12px';

    const vaultPanel = document.createElement('div');
    vaultPanel.setAttribute('role', 'tabpanel');
    vaultPanel.style.display = 'flex';
    vaultPanel.style.flexDirection = 'column';
    vaultPanel.style.gap = '12px';

    modal.body.replaceChildren(toolbar, clustersPanel, dedupePanel, vaultPanel);

    function syncToolbarState() {
      const isClusters = activeTab === 'clusters';
      const isDedupe = activeTab === 'dedupe';
      const isVault = activeTab === 'vault';

      clustersTabBtn.className = `inline-card-btn${isClusters ? ' is-primary' : ''}`;
      clustersTabBtn.setAttribute('aria-selected', isClusters ? 'true' : 'false');

      dedupeTabBtn.className = `inline-card-btn${isDedupe ? ' is-primary' : ''}`;
      dedupeTabBtn.setAttribute('aria-selected', isDedupe ? 'true' : 'false');

      vaultTabBtn.className = `inline-card-btn${isVault ? ' is-primary' : ''}`;
      vaultTabBtn.setAttribute('aria-selected', isVault ? 'true' : 'false');

      clustersPanel.hidden = !isClusters;
      clustersPanel.style.display = isClusters ? 'flex' : 'none';

      dedupePanel.hidden = !isDedupe;
      dedupePanel.style.display = isDedupe ? 'flex' : 'none';

      vaultPanel.hidden = !isVault;
      vaultPanel.style.display = isVault ? 'flex' : 'none';

      refreshBtn.hidden = isVault;
      const isLoading =
        (isClusters && clustersState.status === 'loading') ||
        (isDedupe && dedupeState.status === 'loading');
      refreshBtn.disabled = isLoading;
      refreshBtn.textContent = isLoading ? '刷新中…' : '刷新';
    }

    // --- Tab 1: Clusters ---
    function renderClustersPanel() {
      clustersPanel.replaceChildren();

      if (clustersState.status === 'loading' && !clustersState.data) {
        const loadingBox = document.createElement('div');
        loadingBox.className = 'agent-modal-empty';
        loadingBox.textContent = '正在分析记忆聚类图谱…';
        clustersPanel.appendChild(loadingBox);
        return;
      }

      if (clustersState.status === 'error' && !clustersState.data) {
        clustersPanel.appendChild(
          createErrorCard(clustersState.error || '记忆聚类加载失败', () => {
            void loadClusters({ force: true });
          })
        );
        return;
      }

      if (!clustersState.data) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'agent-modal-empty';
        emptyBox.textContent = '暂无聚类数据，请点击刷新。';
        clustersPanel.appendChild(emptyBox);
        return;
      }

      const normalized = normalizeClustersPayload(clustersState.data);

      const summaryCard = document.createElement('div');
      summaryCard.className = 'agent-form-card';
      summaryCard.style.boxShadow = 'none';

      const summaryRow = document.createElement('div');
      summaryRow.className = 'agent-summary-row';

      const pills = document.createElement('div');
      pills.className = 'agent-summary-pills';
      pills.append(
        createPill(`总记忆数 ${normalized.totalMemories}`, 'is-ok'),
        createPill(`聚类数 ${normalized.clusterCount}`, '')
      );

      const hint = document.createElement('span');
      hint.className = 'agent-modal-meta';
      hint.textContent = '按语义与共享标签自动分组，点击聚类卡片可展开查看记忆明细';

      summaryRow.append(pills, hint);
      summaryCard.appendChild(summaryRow);

      if (clustersState.error) {
        const warnErr = document.createElement('div');
        warnErr.className = 'agent-error-text';
        warnErr.style.padding = '0';
        warnErr.textContent = `最近一次刷新失败：${clustersState.error}`;
        summaryCard.appendChild(warnErr);
      }

      clustersPanel.appendChild(summaryCard);

      if (normalized.clusters.length === 0) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'agent-modal-empty';
        emptyBox.textContent = '当前尚无已保存的长期记忆或聚类结果。';
        clustersPanel.appendChild(emptyBox);
        return;
      }

      const list = document.createElement('div');
      list.className = 'agent-modal-list';

      for (const cluster of normalized.clusters) {
        const isExpanded = expandedClusterIds.has(cluster.id);

        const card = document.createElement('div');
        card.className = 'agent-modal-card';

        const head = document.createElement('div');
        head.className = 'agent-modal-card-head';

        const main = document.createElement('div');
        main.className = 'agent-modal-card-main';

        const titleRow = document.createElement('div');
        titleRow.className = 'agent-modal-card-title-row';
        titleRow.append(createPill(formatCategoryLabel(cluster.category), 'is-ok'));

        const titleEl = document.createElement('span');
        titleEl.className = 'agent-modal-card-title';
        titleEl.textContent = cluster.title;
        titleRow.appendChild(titleEl);

        titleRow.appendChild(createPill(`${cluster.count} 条`, ''));
        main.appendChild(titleRow);

        if (cluster.summary) {
          const summarySub = document.createElement('div');
          summarySub.className = 'agent-modal-meta';
          summarySub.textContent = cluster.summary;
          main.appendChild(summarySub);
        }

        if (cluster.sharedTags.length > 0) {
          main.appendChild(renderTagRow(cluster.sharedTags));
        }

        const actions = document.createElement('div');
        actions.className = 'agent-modal-card-actions';

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = `inline-card-btn${isExpanded ? ' is-primary' : ''}`;
        toggleBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
        toggleBtn.textContent = isExpanded
          ? '收起记忆'
          : `展开 (${cluster.memories.length})`;
        toggleBtn.addEventListener('click', () => {
          if (expandedClusterIds.has(cluster.id)) {
            expandedClusterIds.delete(cluster.id);
          } else {
            expandedClusterIds.add(cluster.id);
          }
          renderClustersPanel();
        });
        actions.appendChild(toggleBtn);

        head.append(main, actions);
        card.appendChild(head);

        if (isExpanded) {
          const detail = document.createElement('div');
          detail.className = 'agent-modal-detail';

          if (cluster.memories.length === 0) {
            const noMem = document.createElement('div');
            noMem.className = 'agent-modal-meta';
            noMem.textContent = '该聚类暂无明细条目。';
            detail.appendChild(noMem);
          } else {
            for (const mem of cluster.memories) {
              const itemBox = document.createElement('div');
              itemBox.style.padding = '8px 10px';
              itemBox.style.borderRadius = '6px';
              itemBox.style.border = '1px solid var(--border)';
              itemBox.style.background = 'var(--bg-elevated)';
              itemBox.style.display = 'flex';
              itemBox.style.flexDirection = 'column';
              itemBox.style.gap = '4px';

              const itemTop = document.createElement('div');
              itemTop.className = 'agent-modal-card-title-row';
              itemTop.appendChild(createPill(formatCategoryLabel(mem.category), ''));

              if (mem.key) {
                const keyBadge = document.createElement('span');
                keyBadge.className = 'agent-modal-card-sub';
                keyBadge.textContent = mem.key;
                itemTop.appendChild(keyBadge);
              }

              const idMeta = document.createElement('span');
              idMeta.className = 'agent-modal-card-sub';
              const dateStr = formatTimestamp(mem.updatedAt);
              idMeta.textContent = dateStr ? `${mem.id} · ${dateStr}` : mem.id;
              itemTop.appendChild(idMeta);

              const itemContent = document.createElement('div');
              itemContent.style.fontSize = '12.5px';
              itemContent.style.lineHeight = '1.5';
              itemContent.style.color = 'var(--text)';
              itemContent.style.overflowWrap = 'anywhere';
              itemContent.style.whiteSpace = 'pre-wrap';
              itemContent.textContent = mem.content || '(空内容)';

              itemBox.append(itemTop, itemContent);
              if (mem.tags.length > 0) {
                itemBox.appendChild(renderTagRow(mem.tags));
              }

              detail.appendChild(itemBox);
            }
          }

          card.appendChild(detail);
        }

        list.appendChild(card);
      }

      clustersPanel.appendChild(list);
    }

    // --- Tab 2: Semantic Dedupe ---
    async function handleMergePair(pair, keepSide) {
      const keepId = keepSide === 'left' ? pair.left.id : pair.right.id;
      const removeId = keepSide === 'left' ? pair.right.id : pair.left.id;
      if (!keepId || !removeId) {
        safeToast('缺少有效的记忆 ID，无法合并', 'error');
        return;
      }

      mergingPairIds.add(pair.id);
      renderDedupePanel();

      try {
        await api.mergeMemories({ keepId, removeId });
        if (!isStillActive()) return;
        clustersState.stale = true;
        safeToast(
          keepSide === 'left' ? '已合并并保留左侧记忆' : '已合并并保留右侧记忆',
          'success'
        );
        onMemoriesChanged?.();
        await loadDuplicates({ force: true });
      } catch (err) {
        if (!isStillActive()) return;
        const msg = toSafeText(err?.message, '合并记忆失败');
        safeToast(msg, 'error');
      } finally {
        mergingPairIds.delete(pair.id);
        if (isStillActive()) {
          renderDedupePanel();
        }
      }
    }

    function renderDedupePanel() {
      dedupePanel.replaceChildren();

      if (dedupeState.status === 'loading' && !dedupeState.data) {
        const loadingBox = document.createElement('div');
        loadingBox.className = 'agent-modal-empty';
        loadingBox.textContent = '正在扫描语义近似的重复记忆…';
        dedupePanel.appendChild(loadingBox);
        return;
      }

      if (dedupeState.status === 'error' && !dedupeState.data) {
        dedupePanel.appendChild(
          createErrorCard(dedupeState.error || '语义去重检测失败', () => {
            void loadDuplicates({ force: true });
          })
        );
        return;
      }

      if (!dedupeState.data) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'agent-modal-empty';
        emptyBox.textContent = '暂无检测结果，请点击刷新扫描重复记忆。';
        dedupePanel.appendChild(emptyBox);
        return;
      }

      const normalized = normalizeDuplicatesPayload(dedupeState.data);

      // Polarity-guard notice banner
      const guardBanner = document.createElement('div');
      guardBanner.className = 'inline-status-notice';
      guardBanner.style.boxShadow = 'none';

      const guardRow = document.createElement('div');
      guardRow.className = 'inline-status-notice-row';
      guardRow.style.flexWrap = 'wrap';
      guardRow.style.alignItems = 'center';

      const guardBadge = createPill('极性保护 (Polarity Guard)', 'is-warn');
      const guardText = document.createElement('span');
      guardText.style.fontSize = '12px';
      guardText.style.lineHeight = '1.5';
      guardText.style.color = 'var(--text-secondary)';
      guardText.style.flex = '1 1 260px';
      guardText.textContent =
        normalized.guardedCount > 0
          ? `已启用极性保护：自动拦截了 ${normalized.guardedCount} 组包含肯定/否定冲突的记忆对；合并前请核对左右内容是否语义一致。`
          : '已启用极性保护：含否定词或反义偏好的记忆对会被标记或隔离，避免误合并冲突偏好；合并前请确认保留方向。';

      guardRow.append(guardBadge, guardText);
      guardBanner.appendChild(guardRow);
      dedupePanel.appendChild(guardBanner);

      if (dedupeState.error) {
        const warnErr = document.createElement('div');
        warnErr.className = 'agent-error-text';
        warnErr.style.padding = '0';
        warnErr.textContent = `最近一次刷新失败：${dedupeState.error}`;
        dedupePanel.appendChild(warnErr);
      }

      if (normalized.pairs.length === 0) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'agent-modal-empty';
        emptyBox.textContent = '未检测到近似重复的长期记忆，记忆库状态良好。';
        dedupePanel.appendChild(emptyBox);
        return;
      }

      const list = document.createElement('div');
      list.className = 'agent-modal-list';

      for (const pair of normalized.pairs) {
        const isMerging = mergingPairIds.has(pair.id);
        const card = document.createElement('div');
        card.className = 'agent-modal-card';

        const head = document.createElement('div');
        head.className = 'agent-modal-card-head';

        const main = document.createElement('div');
        main.className = 'agent-modal-card-main';

        const titleRow = document.createElement('div');
        titleRow.className = 'agent-modal-card-title-row';

        const simTone = pair.similarityPercent >= 85 ? 'is-warn' : 'is-ok';
        titleRow.appendChild(createPill(`相似度 ${pair.similarityPercent}%`, simTone));

        if (pair.matchType) {
          const reasonLabel =
            pair.matchType === 'exact_key'
              ? '同键匹配'
              : pair.matchType === 'high_similarity'
                ? '语义高相似'
                : pair.matchType;
          titleRow.appendChild(createPill(reasonLabel, ''));
        }
        if (pair.polarityConflict || pair.polarityNotice) {
          titleRow.appendChild(createPill('极性提醒', 'is-err'));
        }

        const pairTitle = document.createElement('span');
        pairTitle.className = 'agent-modal-card-title';
        pairTitle.textContent = '疑似重复记忆对';
        titleRow.appendChild(pairTitle);

        main.appendChild(titleRow);

        if (pair.polarityNotice) {
          const noticeEl = document.createElement('div');
          noticeEl.className = 'agent-modal-meta';
          noticeEl.style.color = 'var(--warning)';
          noticeEl.textContent = `极性保护提示：${pair.polarityNotice}`;
          main.appendChild(noticeEl);
        }

        const actions = document.createElement('div');
        actions.className = 'agent-modal-card-actions';

        const keepLeftBtn = document.createElement('button');
        keepLeftBtn.type = 'button';
        keepLeftBtn.className = 'inline-card-btn is-primary';
        keepLeftBtn.disabled = isMerging;
        keepLeftBtn.textContent = isMerging ? '合并中…' : '合并保留左侧';
        keepLeftBtn.addEventListener('click', () => {
          void handleMergePair(pair, 'left');
        });

        const keepRightBtn = document.createElement('button');
        keepRightBtn.type = 'button';
        keepRightBtn.className = 'inline-card-btn';
        keepRightBtn.disabled = isMerging;
        keepRightBtn.textContent = isMerging ? '合并中…' : '合并保留右侧';
        keepRightBtn.addEventListener('click', () => {
          void handleMergePair(pair, 'right');
        });

        actions.append(keepLeftBtn, keepRightBtn);
        head.append(main, actions);
        card.appendChild(head);

        // Side-by-side detail grid
        const detail = document.createElement('div');
        detail.className = 'agent-modal-detail';

        const grid = document.createElement('div');
        grid.className = 'agent-form-grid';
        grid.style.gap = '10px';
        grid.append(
          renderMemoryPane('左侧', pair.left, {
            suggested: Boolean(pair.suggestedKeepId && pair.suggestedKeepId === pair.left.id),
          }),
          renderMemoryPane('右侧', pair.right, {
            suggested: Boolean(pair.suggestedKeepId && pair.suggestedKeepId === pair.right.id),
          })
        );

        detail.appendChild(grid);
        card.appendChild(detail);
        list.appendChild(card);
      }

      dedupePanel.appendChild(list);
    }

    // --- Tab 3: Vault (JSON Export / Import) ---
    async function handleExportVault() {
      if (vaultState.exporting) return;
      vaultState.exporting = true;
      vaultState.error = '';
      renderVaultPanel();

      try {
        const exported = await api.exportMemories();
        if (!isStillActive()) return;

        const jsonText =
          typeof exported === 'string'
            ? exported
            : JSON.stringify(exported ?? { memories: [] }, null, 2);

        const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
        const blobUrl = URL.createObjectURL(blob);
        try {
          const link = document.createElement('a');
          link.href = blobUrl;
          link.download = 'q-memory-vault.json';
          link.style.display = 'none';
          document.body.appendChild(link);
          link.click();
          link.remove();
        } finally {
          setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
        }

        safeToast('已导出 q-memory-vault.json', 'success');
      } catch (err) {
        if (!isStillActive()) return;
        const msg = toSafeText(err?.message, '导出 JSON 备份失败');
        vaultState.error = msg;
        safeToast(msg, 'error');
      } finally {
        vaultState.exporting = false;
        if (isStillActive()) {
          renderVaultPanel();
        }
      }
    }

    async function handleVaultFileSelected(file) {
      if (!file) return;
      vaultState = {
        ...vaultState,
        fileName: toSafeText(file.name, 'vault.json'),
        memories: null,
        previewing: true,
        dryRunResult: null,
        importResult: null,
        error: '',
      };
      renderVaultPanel();

      try {
        const rawText = await file.text();
        let parsed;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          throw new Error('JSON 解析失败，请确认文件格式有效');
        }

        const memories = extractVaultMemories(parsed);
        if (!Array.isArray(memories)) {
          throw new Error('JSON 中未找到有效的 memories 数组');
        }

        const preview = await api.importMemories({ memories, dryRun: true });
        if (!isStillActive()) return;

        vaultState = {
          ...vaultState,
          memories,
          previewing: false,
          dryRunResult: normalizeImportCounts(preview),
          importResult: null,
          error: '',
        };
      } catch (err) {
        if (!isStillActive()) return;
        const msg = toSafeText(err?.message, '预览导入失败');
        vaultState = {
          ...vaultState,
          memories: null,
          previewing: false,
          dryRunResult: null,
          error: msg,
        };
        safeToast(msg, 'error');
      } finally {
        if (isStillActive()) {
          renderVaultPanel();
        }
      }
    }

    async function handleConfirmImport() {
      if (!Array.isArray(vaultState.memories) || vaultState.importing || vaultState.previewing) {
        return;
      }
      vaultState.importing = true;
      vaultState.error = '';
      renderVaultPanel();

      try {
        const result = await api.importMemories({
          memories: vaultState.memories,
          dryRun: false,
        });
        if (!isStillActive()) return;

        const counts = normalizeImportCounts(result);
        vaultState = {
          ...vaultState,
          importing: false,
          importResult: counts,
          error: '',
        };
        clustersState.stale = true;
        dedupeState.stale = true;
        safeToast(
          `导入成功：新增 ${counts.added} · 同键更新 ${counts.updated} · 跳过重复 ${counts.skipped}`,
          'success'
        );
        onMemoriesChanged?.();
      } catch (err) {
        if (!isStillActive()) return;
        const msg = toSafeText(err?.message, '导入记忆失败');
        vaultState.importing = false;
        vaultState.error = msg;
        safeToast(msg, 'error');
      } finally {
        if (isStillActive()) {
          renderVaultPanel();
        }
      }
    }

    function renderVaultPanel() {
      vaultPanel.replaceChildren();

      // Export card
      const exportCard = document.createElement('div');
      exportCard.className = 'agent-form-card';
      exportCard.style.boxShadow = 'none';

      const exportRow = document.createElement('div');
      exportRow.className = 'agent-summary-row';

      const exportInfo = document.createElement('div');
      exportInfo.style.display = 'flex';
      exportInfo.style.flexDirection = 'column';
      exportInfo.style.gap = '4px';

      const exportTitle = document.createElement('div');
      exportTitle.className = 'agent-modal-card-title';
      exportTitle.textContent = '导出记忆库备份';

      const exportDesc = document.createElement('div');
      exportDesc.className = 'agent-modal-meta';
      exportDesc.textContent = '导出全部长期记忆为 q-memory-vault.json，可用于备份或迁移。';

      exportInfo.append(exportTitle, exportDesc);

      const exportBtn = document.createElement('button');
      exportBtn.type = 'button';
      exportBtn.className = 'inline-card-btn is-primary';
      exportBtn.disabled = vaultState.exporting;
      exportBtn.textContent = vaultState.exporting ? '导出中…' : '导出 JSON 备份';
      exportBtn.addEventListener('click', () => {
        void handleExportVault();
      });

      exportRow.append(exportInfo, exportBtn);
      exportCard.appendChild(exportRow);
      vaultPanel.appendChild(exportCard);

      // Import card
      const importCard = document.createElement('div');
      importCard.className = 'agent-form-card';
      importCard.style.boxShadow = 'none';

      const importHeader = document.createElement('div');
      importHeader.className = 'agent-summary-row';

      const importInfo = document.createElement('div');
      importInfo.style.display = 'flex';
      importInfo.style.flexDirection = 'column';
      importInfo.style.gap = '4px';

      const importTitle = document.createElement('div');
      importTitle.className = 'agent-modal-card-title';
      importTitle.textContent = '导入记忆库备份 (Dry-Run 预览)';

      const importDesc = document.createElement('div');
      importDesc.className = 'agent-modal-meta';
      importDesc.textContent = '先解析文件并执行试运行预览，再确认写入 SQLite 长期记忆库。';

      importInfo.append(importTitle, importDesc);
      importHeader.appendChild(importInfo);
      importCard.appendChild(importHeader);

      const fileRow = document.createElement('div');
      fileRow.style.display = 'flex';
      fileRow.style.alignItems = 'center';
      fileRow.style.gap = '10px';
      fileRow.style.flexWrap = 'wrap';

      const fileInputId = 'memory-atlas-vault-file';
      const fileLabel = document.createElement('label');
      fileLabel.htmlFor = fileInputId;
      fileLabel.className = 'inline-card-btn';
      fileLabel.style.cursor = 'pointer';
      fileLabel.textContent = '选择 JSON 文件预览导入';

      const fileInput = document.createElement('input');
      fileInput.id = fileInputId;
      fileInput.type = 'file';
      fileInput.accept = '.json,application/json';
      fileInput.style.fontSize = '12px';
      fileInput.style.color = 'var(--text-secondary)';
      fileInput.disabled = vaultState.previewing || vaultState.importing;
      fileInput.addEventListener('change', (e) => {
        const selected = e.target?.files?.[0];
        if (selected) {
          void handleVaultFileSelected(selected);
        }
      });

      fileRow.append(fileLabel, fileInput);
      importCard.appendChild(fileRow);

      if (vaultState.fileName) {
        const fileMeta = document.createElement('div');
        fileMeta.className = 'agent-modal-meta';
        const countPart = Array.isArray(vaultState.memories)
          ? `（共读取 ${vaultState.memories.length} 条记录）`
          : '';
        fileMeta.textContent = `已选文件：${vaultState.fileName}${countPart}`;
        importCard.appendChild(fileMeta);
      }

      if (vaultState.previewing) {
        const previewLoading = document.createElement('div');
        previewLoading.className = 'agent-modal-meta';
        previewLoading.textContent = '正在执行 Dry-Run 导入预览…';
        importCard.appendChild(previewLoading);
      }

      if (vaultState.error) {
        const errEl = document.createElement('div');
        errEl.className = 'agent-error-text';
        errEl.style.padding = '0';
        errEl.textContent = vaultState.error;
        importCard.appendChild(errEl);
      }

      if (vaultState.dryRunResult) {
        const { added, updated, skipped, invalid } = vaultState.dryRunResult;

        const previewBox = document.createElement('div');
        previewBox.style.padding = '10px 12px';
        previewBox.style.borderRadius = '6px';
        previewBox.style.border = '1px solid var(--border)';
        previewBox.style.background = 'var(--bg-canvas)';
        previewBox.style.display = 'flex';
        previewBox.style.flexDirection = 'column';
        previewBox.style.gap = '8px';

        const previewRow = document.createElement('div');
        previewRow.className = 'agent-summary-row';

        const previewText = document.createElement('span');
        previewText.className = 'agent-modal-card-title';
        previewText.textContent = `预览结果：新增 ${added} · 同键更新 ${updated} · 跳过重复 ${skipped}`;

        const pills = document.createElement('div');
        pills.className = 'agent-summary-pills';
        pills.append(
          createPill(`新增 ${added}`, added > 0 ? 'is-ok' : ''),
          createPill(`同键更新 ${updated}`, updated > 0 ? 'is-warn' : ''),
          createPill(`跳过重复 ${skipped}`, '')
        );
        if (invalid > 0) {
          pills.appendChild(createPill(`无效 ${invalid}`, 'is-err'));
        }

        previewRow.append(previewText, pills);
        previewBox.appendChild(previewRow);

        const actionRow = document.createElement('div');
        actionRow.className = 'agent-modal-card-actions';

        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'inline-card-btn is-primary';
        confirmBtn.disabled =
          vaultState.importing ||
          vaultState.previewing ||
          !Array.isArray(vaultState.memories);
        confirmBtn.textContent = vaultState.importing ? '导入中…' : '确认导入';
        confirmBtn.addEventListener('click', () => {
          void handleConfirmImport();
        });

        actionRow.appendChild(confirmBtn);
        previewBox.appendChild(actionRow);

        if (vaultState.importResult) {
          const done = vaultState.importResult;
          const doneEl = document.createElement('div');
          doneEl.className = 'agent-modal-meta';
          doneEl.style.color = 'var(--success)';
          doneEl.textContent = `已完成导入：新增 ${done.added} · 同键更新 ${done.updated} · 跳过重复 ${done.skipped}`;
          previewBox.appendChild(doneEl);
        }

        importCard.appendChild(previewBox);
      }

      vaultPanel.appendChild(importCard);
    }

    // --- Data Loaders ---
    async function loadClusters({ force = false } = {}) {
      if (!force && (clustersState.status === 'loading' || (clustersState.status === 'ready' && !clustersState.stale))) {
        return;
      }
      const seq = ++clustersSeq;
      clustersState = { ...clustersState, status: 'loading', error: null };
      syncToolbarState();
      renderClustersPanel();

      try {
        const data = await api.getMemoryClusters();
        if (!isStillActive() || seq !== clustersSeq) return;
        clustersState = { status: 'ready', data, error: null, stale: false };
      } catch (err) {
        if (!isStillActive() || seq !== clustersSeq) return;
        const msg = toSafeText(err?.message, '获取记忆聚类失败');
        clustersState = { ...clustersState, status: 'error', error: msg };
        safeToast(msg, 'error');
      } finally {
        if (isStillActive() && seq === clustersSeq) {
          syncToolbarState();
          renderClustersPanel();
        }
      }
    }

    async function loadDuplicates({ force = false } = {}) {
      if (!force && (dedupeState.status === 'loading' || (dedupeState.status === 'ready' && !dedupeState.stale))) {
        return;
      }
      const seq = ++dedupeSeq;
      dedupeState = { ...dedupeState, status: 'loading', error: null };
      syncToolbarState();
      renderDedupePanel();

      try {
        const data = await api.findMemoryDuplicates();
        if (!isStillActive() || seq !== dedupeSeq) return;
        dedupeState = { status: 'ready', data, error: null, stale: false };
      } catch (err) {
        if (!isStillActive() || seq !== dedupeSeq) return;
        const msg = toSafeText(err?.message, '扫描重复记忆失败');
        dedupeState = { ...dedupeState, status: 'error', error: msg };
        safeToast(msg, 'error');
      } finally {
        if (isStillActive() && seq === dedupeSeq) {
          syncToolbarState();
          renderDedupePanel();
        }
      }
    }

    function selectTab(nextTab) {
      const normalized = nextTab === 'dedupe' || nextTab === 'vault' ? nextTab : 'clusters';
      if (activeTab === normalized) return;
      activeTab = normalized;
      syncToolbarState();
      if (activeTab === 'clusters') {
        renderClustersPanel();
        if (clustersState.status === 'idle' || clustersState.stale) void loadClusters({ force: clustersState.stale });
      } else if (activeTab === 'dedupe') {
        renderDedupePanel();
        if (dedupeState.status === 'idle' || dedupeState.stale) void loadDuplicates({ force: dedupeState.stale });
      } else {
        renderVaultPanel();
      }
    }

    clustersTabBtn.addEventListener('click', () => selectTab('clusters'));
    dedupeTabBtn.addEventListener('click', () => selectTab('dedupe'));
    vaultTabBtn.addEventListener('click', () => selectTab('vault'));
    refreshBtn.addEventListener('click', () => {
      if (activeTab === 'clusters') {
        void loadClusters({ force: true });
      } else if (activeTab === 'dedupe') {
        void loadDuplicates({ force: true });
      }
    });

    syncToolbarState();
    if (activeTab === 'clusters') {
      renderClustersPanel();
      void loadClusters();
    } else if (activeTab === 'dedupe') {
      renderDedupePanel();
      void loadDuplicates();
    } else {
      renderVaultPanel();
    }

    return modal;
  }

  return { openMemoryAtlasModal };
}
