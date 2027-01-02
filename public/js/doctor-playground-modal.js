// Q — Workbench Doctor & ESM Architecture Graph Modal (zero HTML string sinks, zero dependencies)
import { renderArchGraphSvg } from './graph-visualizer.js';
import { showToast } from './state.js';

const STATUS_META = {
  pass: {
    pillText: 'pass',
    overallLabel: '系统健康 (PASS)',
    pillClass: 'is-ok',
  },
  warn: {
    pillText: 'warn',
    overallLabel: '存在警告 (WARN)',
    pillClass: 'is-warn',
  },
  fail: {
    pillText: 'fail',
    overallLabel: '存在异常 (FAIL)',
    pillClass: 'is-err',
  },
};

function normalizeCheckStatus(rawStatus) {
  if (rawStatus === true) return 'pass';
  if (rawStatus === false) return 'fail';
  const val = String(rawStatus ?? '').trim().toLowerCase();
  if (['fail', 'failed', 'error', 'err', 'critical', 'unhealthy'].includes(val)) {
    return 'fail';
  }
  if (['warn', 'warning', 'degraded', 'skip', 'skipped'].includes(val)) {
    return 'warn';
  }
  if (['pass', 'passed', 'ok', 'healthy', 'success'].includes(val)) {
    return 'pass';
  }
  return 'warn';
}

function toSafeText(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  const text = String(value).trim();
  return text || fallback;
}

function normalizeSingleCheck(item, fallbackGroup = '常规检查') {
  const obj = item && typeof item === 'object' ? item : { title: String(item ?? '检查项') };
  const status = normalizeCheckStatus(obj.status ?? obj.level ?? obj.state ?? obj.ok);
  const title = toSafeText(obj.title ?? obj.name ?? obj.label ?? obj.id, '未命名检查项');
  const group = toSafeText(obj.group ?? obj.category ?? obj.section, fallbackGroup);
  const detail = toSafeText(obj.detail ?? obj.message ?? obj.description ?? obj.summary, '');
  const remediation = toSafeText(
    obj.remediation ?? obj.hint ?? obj.fix ?? obj.suggestion ?? obj.advice ?? obj.action,
    ''
  );
  const id = toSafeText(obj.id ?? obj.key, title);
  return { id, title, group, status, detail, remediation };
}

function normalizeDoctorPayload(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  /** @type {Array<{ id: string, title: string, checks: Array<ReturnType<typeof normalizeSingleCheck>> }>} */
  const groups = [];
  const groupMap = new Map();

  const ensureGroup = (groupKey, groupTitle) => {
    const key = toSafeText(groupKey, '常规检查');
    let entry = groupMap.get(key);
    if (!entry) {
      entry = { id: key, title: toSafeText(groupTitle, key), checks: [] };
      groupMap.set(key, entry);
      groups.push(entry);
    }
    return entry;
  };

  if (Array.isArray(data.groups) && data.groups.length > 0) {
    for (const grp of data.groups) {
      if (!grp || typeof grp !== 'object') continue;
      const gTitle = toSafeText(grp.title ?? grp.name ?? grp.label ?? grp.category ?? grp.id, '常规检查');
      const gId = toSafeText(grp.id ?? grp.key ?? gTitle, gTitle);
      const entry = ensureGroup(gId, gTitle);
      const items = Array.isArray(grp.checks)
        ? grp.checks
        : Array.isArray(grp.items)
          ? grp.items
          : [];
      for (const item of items) {
        entry.checks.push(normalizeSingleCheck(item, gTitle));
      }
    }
  } else if (Array.isArray(data.checks)) {
    for (const item of data.checks) {
      const normalized = normalizeSingleCheck(item, '常规检查');
      const entry = ensureGroup(normalized.group, normalized.group);
      entry.checks.push(normalized);
    }
  }

  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const grp of groups) {
    for (const chk of grp.checks) {
      if (chk.status === 'fail') fail += 1;
      else if (chk.status === 'warn') warn += 1;
      else pass += 1;
    }
  }

  const summary = data.summary && typeof data.summary === 'object' ? data.summary : {};
  if (groups.length === 0) {
    const p = Number(summary.pass ?? summary.passed ?? summary.ok ?? data.pass);
    const w = Number(summary.warn ?? summary.warning ?? data.warn);
    const f = Number(summary.fail ?? summary.failed ?? summary.error ?? data.fail);
    if (Number.isFinite(p)) pass = p;
    if (Number.isFinite(w)) warn = w;
    if (Number.isFinite(f)) fail = f;
  }

  const explicitStatus = data.status ?? data.overallStatus ?? data.overall;
  const overallStatus = explicitStatus
    ? normalizeCheckStatus(explicitStatus)
    : fail > 0
      ? 'fail'
      : warn > 0
        ? 'warn'
        : 'pass';

  const checkedAt = toSafeText(data.checkedAt ?? data.timestamp ?? data.generatedAt, '');
  const durationMs = Number.isFinite(Number(data.durationMs)) ? Number(data.durationMs) : null;

  return {
    overallStatus,
    counts: { pass, warn, fail, total: pass + warn + fail },
    groups,
    checkedAt,
    durationMs,
  };
}

function normalizeArchPayload(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const nodes = Array.isArray(data.nodes)
    ? data.nodes
    : Array.isArray(data.files)
      ? data.files
      : [];
  const edges = Array.isArray(data.edges)
    ? data.edges
    : Array.isArray(data.dependencies)
      ? data.dependencies
      : [];
  const violations = Array.isArray(data.layerViolations)
    ? data.layerViolations
    : Array.isArray(data.violations)
      ? data.violations
      : [];
  const cycles = Array.isArray(data.cycles)
    ? data.cycles
    : Array.isArray(data.circularDependencies)
      ? data.circularDependencies
      : [];

  const summary = data.summary && typeof data.summary === 'object'
    ? data.summary
    : data.stats && typeof data.stats === 'object'
      ? data.stats
      : {};

  const pickCount = (candidates, fallback) => {
    for (const candidate of candidates) {
      const n = Number(candidate);
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return fallback;
  };

  return {
    nodeCount: pickCount([summary.nodes, summary.nodeCount, summary.files, summary.fileCount], nodes.length),
    edgeCount: pickCount([summary.edges, summary.edgeCount, summary.dependencies], edges.length),
    violationCount: pickCount(
      [summary.layerViolations, summary.violations, summary.violationCount],
      violations.length
    ),
    cycleCount: pickCount([summary.cycles, summary.cycleCount, summary.circularDependencies], cycles.length),
    violations,
    cycles,
    raw: data,
  };
}

function formatViolationText(item) {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return String(item ?? '');
  const from = toSafeText(item.from ?? item.source ?? item.importer, '');
  const to = toSafeText(item.to ?? item.target ?? item.imported, '');
  const fromLayer = toSafeText(item.fromLayer ?? item.sourceLayer, '');
  const toLayer = toSafeText(item.toLayer ?? item.targetLayer, '');
  const rule = toSafeText(item.rule ?? item.message ?? item.reason ?? item.detail, '');
  const edgePart = from && to ? `${from}${fromLayer ? ` [${fromLayer}]` : ''} → ${to}${toLayer ? ` [${toLayer}]` : ''}` : '';
  if (edgePart && rule) return `${edgePart}（${rule}）`;
  return edgePart || rule || JSON.stringify(item);
}

function formatCycleText(item) {
  if (typeof item === 'string') return item;
  if (Array.isArray(item)) {
    return item.map((node) => (typeof node === 'string' ? node : toSafeText(node?.path ?? node?.id ?? node?.label, '?'))).join(' → ');
  }
  if (item && typeof item === 'object') {
    const chain = Array.isArray(item.nodes)
      ? item.nodes
      : Array.isArray(item.files)
        ? item.files
        : Array.isArray(item.cycle)
          ? item.cycle
          : Array.isArray(item.path)
            ? item.path
            : null;
    if (chain) return formatCycleText(chain);
    const msg = toSafeText(item.message ?? item.detail ?? item.label, '');
    if (msg) return msg;
    return JSON.stringify(item);
  }
  return String(item ?? '');
}

function buildAskAgentPrompt(check) {
  const lines = [
    `请帮我排查工作台健康诊断发现的 [${check.status.toUpperCase()}] 问题：`,
    `- 分组：${check.group}`,
    `- 检查项：${check.title}`,
  ];
  if (check.detail) {
    lines.push(`- 详情：${check.detail}`);
  }
  if (check.remediation) {
    lines.push(`- 修复建议：${check.remediation}`);
  }
  lines.push('请结合当前工作区定位根本原因，并给出具体可执行的排查与修复步骤。');
  return lines.join('\n');
}

function createStatusPill(text, toneClass = '') {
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
  titleRow.append(createStatusPill('请求失败', 'is-err'));

  const title = document.createElement('span');
  title.className = 'agent-modal-card-title';
  title.textContent = toSafeText(message, '加载失败');
  titleRow.appendChild(title);

  main.appendChild(titleRow);

  const actions = document.createElement('div');
  actions.className = 'agent-modal-card-actions';

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'inline-card-btn is-primary';
  retryBtn.textContent = '重试';
  retryBtn.addEventListener('click', () => onRetry?.());
  actions.appendChild(retryBtn);

  head.append(main, actions);
  card.appendChild(head);
  return card;
}

/**
 * Initialize the Workbench Doctor & ESM Architecture Graph modal controller.
 *
 * @param {Object} [options]
 * @param {(opts: { id: string, title: string, type: string, onCleanup?: () => void }) => { overlay: HTMLElement, body: HTMLElement, isOpen?: () => boolean, close?: () => void }} [options.openAgentModal]
 * @param {{ getHealthDoctor?: () => Promise<any>, getArchGraph?: () => Promise<any> }} [options.apiClient]
 * @param {(prompt: string) => void} [options.onAskAgent]
 * @param {(filePath: string) => void} [options.onOpenFile]
 * @returns {{ openDoctorModal: (opts?: { tab?: 'doctor' | 'arch' }) => any }}
 */
export function initDoctorModal({ openAgentModal, apiClient, onAskAgent, onOpenFile } = {}) {
  /**
   * Open the Doctor & Architecture Graph modal.
   * @param {{ tab?: 'doctor' | 'arch' }} [opts]
   */
  function openDoctorModal({ tab = 'doctor' } = {}) {
    if (typeof openAgentModal !== 'function') {
      return null;
    }

    let activeTab = tab === 'arch' ? 'arch' : 'doctor';
    let disposed = false;
    let doctorSeq = 0;
    let archSeq = 0;

    let doctorState = { status: 'idle', data: null, error: null };
    let archState = { status: 'idle', data: null, error: null };

    const modal = openAgentModal({
      id: 'doctor-modal-overlay',
      title: '工作台诊断与架构视图',
      type: 'doctor',
      onCleanup: () => {
        disposed = true;
      },
    });

    if (!modal || !modal.body) {
      return null;
    }

    const dialogEl = modal.overlay?.querySelector?.('.agent-modal-dialog');
    if (dialogEl) {
      dialogEl.style.width = 'min(980px, 94vw)';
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
    tabList.setAttribute('aria-label', '诊断与架构视图切换');
    tabList.style.display = 'inline-flex';
    tabList.style.alignItems = 'center';
    tabList.style.gap = '6px';
    tabList.style.flexWrap = 'wrap';

    const doctorTabBtn = document.createElement('button');
    doctorTabBtn.type = 'button';
    doctorTabBtn.setAttribute('role', 'tab');
    doctorTabBtn.textContent = '系统健康诊断';

    const archTabBtn = document.createElement('button');
    archTabBtn.type = 'button';
    archTabBtn.setAttribute('role', 'tab');
    archTabBtn.textContent = 'ESM 架构依赖图';

    tabList.append(doctorTabBtn, archTabBtn);

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'ghost-button small-button';
    refreshBtn.textContent = '刷新';

    toolbar.append(tabList, refreshBtn);

    // --- Tab Panels ---
    const doctorPanel = document.createElement('div');
    doctorPanel.setAttribute('role', 'tabpanel');
    doctorPanel.style.display = 'flex';
    doctorPanel.style.flexDirection = 'column';
    doctorPanel.style.gap = '12px';

    const archPanel = document.createElement('div');
    archPanel.setAttribute('role', 'tabpanel');
    archPanel.style.display = 'flex';
    archPanel.style.flexDirection = 'column';
    archPanel.style.gap = '12px';

    modal.body.replaceChildren(toolbar, doctorPanel, archPanel);

    function syncToolbarState() {
      const isDoctor = activeTab === 'doctor';
      doctorTabBtn.className = `inline-card-btn${isDoctor ? ' is-primary' : ''}`;
      doctorTabBtn.setAttribute('aria-selected', isDoctor ? 'true' : 'false');

      archTabBtn.className = `inline-card-btn${!isDoctor ? ' is-primary' : ''}`;
      archTabBtn.setAttribute('aria-selected', !isDoctor ? 'true' : 'false');

      doctorPanel.hidden = !isDoctor;
      doctorPanel.style.display = isDoctor ? 'flex' : 'none';
      archPanel.hidden = isDoctor;
      archPanel.style.display = isDoctor ? 'none' : 'flex';

      const currentLoading = isDoctor
        ? doctorState.status === 'loading'
        : archState.status === 'loading';
      refreshBtn.disabled = currentLoading;
      refreshBtn.textContent = currentLoading ? '刷新中…' : '刷新';
    }

    function renderDoctorPanel() {
      doctorPanel.replaceChildren();

      if (doctorState.status === 'loading' && !doctorState.data) {
        const loadingBox = document.createElement('div');
        loadingBox.className = 'agent-modal-empty';
        loadingBox.textContent = '正在运行系统健康诊断…';
        doctorPanel.appendChild(loadingBox);
        return;
      }

      if (doctorState.status === 'error' && !doctorState.data) {
        doctorPanel.appendChild(
          createErrorCard(doctorState.error || '系统健康诊断加载失败', () => {
            void loadDoctor({ force: true });
          })
        );
        return;
      }

      if (!doctorState.data) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'agent-modal-empty';
        emptyBox.textContent = '暂无诊断结果，请点击刷新运行检查。';
        doctorPanel.appendChild(emptyBox);
        return;
      }

      const report = normalizeDoctorPayload(doctorState.data);
      const overallMeta = STATUS_META[report.overallStatus] || STATUS_META.warn;

      // Summary card
      const summaryCard = document.createElement('div');
      summaryCard.className = 'agent-form-card';
      summaryCard.style.boxShadow = 'none';

      const summaryRow = document.createElement('div');
      summaryRow.className = 'agent-summary-row';

      const leftMeta = document.createElement('div');
      leftMeta.style.display = 'flex';
      leftMeta.style.alignItems = 'center';
      leftMeta.style.gap = '8px';
      leftMeta.style.flexWrap = 'wrap';

      const overallBadge = createStatusPill(overallMeta.overallLabel, overallMeta.pillClass);
      leftMeta.appendChild(overallBadge);

      const metaParts = [];
      if (report.durationMs !== null) {
        metaParts.push(`耗时 ${Math.round(report.durationMs)}ms`);
      }
      if (report.checkedAt) {
        metaParts.push(`检查时间 ${report.checkedAt}`);
      }
      if (metaParts.length > 0) {
        const metaText = document.createElement('span');
        metaText.className = 'agent-modal-meta';
        metaText.textContent = metaParts.join(' · ');
        leftMeta.appendChild(metaText);
      }

      const counters = document.createElement('div');
      counters.className = 'agent-summary-pills';
      counters.append(
        createStatusPill(`通过 ${report.counts.pass}`, 'is-ok'),
        createStatusPill(`警告 ${report.counts.warn}`, report.counts.warn > 0 ? 'is-warn' : ''),
        createStatusPill(`失败 ${report.counts.fail}`, report.counts.fail > 0 ? 'is-err' : '')
      );

      summaryRow.append(leftMeta, counters);
      summaryCard.appendChild(summaryRow);

      if (doctorState.error) {
        const warnErr = document.createElement('div');
        warnErr.className = 'agent-error-text';
        warnErr.style.padding = '0';
        warnErr.textContent = `最近一次刷新失败：${doctorState.error}`;
        summaryCard.appendChild(warnErr);
      }

      doctorPanel.appendChild(summaryCard);

      if (report.groups.length === 0) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'agent-modal-empty';
        emptyBox.textContent = '诊断返回成功，但未包含具体检查项。';
        doctorPanel.appendChild(emptyBox);
        return;
      }

      for (const group of report.groups) {
        const section = document.createElement('div');
        section.style.display = 'flex';
        section.style.flexDirection = 'column';
        section.style.gap = '8px';

        const sectionHead = document.createElement('div');
        sectionHead.className = 'agent-summary-row';

        const sectionTitle = document.createElement('div');
        sectionTitle.className = 'settings-section-title';
        sectionTitle.textContent = group.title;

        let gPass = 0;
        let gWarn = 0;
        let gFail = 0;
        for (const chk of group.checks) {
          if (chk.status === 'fail') gFail += 1;
          else if (chk.status === 'warn') gWarn += 1;
          else gPass += 1;
        }
        const sectionStats = document.createElement('span');
        sectionStats.className = 'agent-modal-meta';
        sectionStats.textContent = `${group.checks.length} 项（通过 ${gPass} / 警告 ${gWarn} / 失败 ${gFail}）`;

        sectionHead.append(sectionTitle, sectionStats);
        section.appendChild(sectionHead);

        const list = document.createElement('div');
        list.className = 'agent-modal-list';

        for (const check of group.checks) {
          const card = document.createElement('div');
          card.className = 'agent-modal-card';

          const head = document.createElement('div');
          head.className = 'agent-modal-card-head';

          const main = document.createElement('div');
          main.className = 'agent-modal-card-main';

          const titleRow = document.createElement('div');
          titleRow.className = 'agent-modal-card-title-row';

          const meta = STATUS_META[check.status] || STATUS_META.warn;
          const pill = createStatusPill(meta.pillText, meta.pillClass);

          const titleEl = document.createElement('span');
          titleEl.className = 'agent-modal-card-title';
          titleEl.textContent = check.title;

          titleRow.append(pill, titleEl);
          main.appendChild(titleRow);

          const actions = document.createElement('div');
          actions.className = 'agent-modal-card-actions';

          if (check.status === 'warn' || check.status === 'fail') {
            const askBtn = document.createElement('button');
            askBtn.type = 'button';
            askBtn.className = 'inline-card-btn is-primary';
            askBtn.textContent = '让 Q 协助排查';
            askBtn.addEventListener('click', () => {
              const prompt = buildAskAgentPrompt(check);
              modal.close?.();
              if (typeof onAskAgent === 'function') {
                onAskAgent(prompt);
              } else {
                showToast('当前未绑定 Agent 对话回调', 'warning');
              }
            });
            actions.appendChild(askBtn);
          }

          head.append(main, actions);
          card.appendChild(head);

          if (check.detail || check.remediation) {
            const detailBox = document.createElement('div');
            detailBox.className = 'agent-modal-detail';

            if (check.detail) {
              const detailEl = document.createElement('div');
              detailEl.style.fontSize = '12px';
              detailEl.style.lineHeight = '1.5';
              detailEl.style.color = 'var(--text-secondary)';
              detailEl.style.overflowWrap = 'anywhere';
              detailEl.textContent = check.detail;
              detailBox.appendChild(detailEl);
            }

            if (check.remediation) {
              const hintRow = document.createElement('div');
              hintRow.style.fontSize = '11.5px';
              hintRow.style.lineHeight = '1.5';
              hintRow.style.padding = '6px 9px';
              hintRow.style.borderRadius = '6px';
              hintRow.style.border = '1px solid var(--border)';
              hintRow.style.background = 'var(--bg-elevated)';
              hintRow.style.color = 'var(--text-muted)';
              hintRow.style.overflowWrap = 'anywhere';

              const hintLabel = document.createElement('strong');
              hintLabel.style.color = 'var(--text)';
              hintLabel.style.fontWeight = '600';
              hintLabel.textContent = '修复建议：';

              const hintText = document.createElement('span');
              hintText.textContent = check.remediation;

              hintRow.append(hintLabel, hintText);
              detailBox.appendChild(hintRow);
            }

            card.appendChild(detailBox);
          }

          list.appendChild(card);
        }

        section.appendChild(list);
        doctorPanel.appendChild(section);
      }
    }

    function renderIssueListCard({ title, toneClass, items, formatter, emptyText }) {
      const card = document.createElement('div');
      card.className = 'agent-modal-card';

      const head = document.createElement('div');
      head.className = 'agent-modal-card-head';

      const titleRow = document.createElement('div');
      titleRow.className = 'agent-modal-card-title-row';
      titleRow.append(createStatusPill(String(items.length), toneClass));

      const heading = document.createElement('span');
      heading.className = 'agent-modal-card-title';
      heading.textContent = title;
      titleRow.appendChild(heading);

      head.appendChild(titleRow);
      card.appendChild(head);

      const detail = document.createElement('div');
      detail.className = 'agent-modal-detail';

      if (items.length === 0) {
        const okEl = document.createElement('div');
        okEl.style.fontSize = '12px';
        okEl.style.color = 'var(--text-muted)';
        okEl.textContent = emptyText;
        detail.appendChild(okEl);
      } else {
        const ul = document.createElement('ul');
        ul.style.margin = '0';
        ul.style.paddingLeft = '18px';
        ul.style.display = 'flex';
        ul.style.flexDirection = 'column';
        ul.style.gap = '4px';

        for (const item of items) {
          const li = document.createElement('li');
          li.style.fontFamily = 'var(--font-mono)';
          li.style.fontSize = '11.5px';
          li.style.lineHeight = '1.5';
          li.style.color = 'var(--text-secondary)';
          li.style.overflowWrap = 'anywhere';
          li.textContent = formatter(item);
          ul.appendChild(li);
        }
        detail.appendChild(ul);
      }

      card.appendChild(detail);
      return card;
    }

    function renderArchPanel() {
      archPanel.replaceChildren();

      if (archState.status === 'loading' && !archState.data) {
        const loadingBox = document.createElement('div');
        loadingBox.className = 'agent-modal-empty';
        loadingBox.textContent = '正在分析 ESM 模块依赖图…';
        archPanel.appendChild(loadingBox);
        return;
      }

      if (archState.status === 'error' && !archState.data) {
        archPanel.appendChild(
          createErrorCard(archState.error || 'ESM 架构依赖图加载失败', () => {
            void loadArchGraph({ force: true });
          })
        );
        return;
      }

      if (!archState.data) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'agent-modal-empty';
        emptyBox.textContent = '暂无架构依赖数据，请点击刷新分析。';
        archPanel.appendChild(emptyBox);
        return;
      }

      const graph = normalizeArchPayload(archState.data);

      // Summary Pills Card
      const summaryCard = document.createElement('div');
      summaryCard.className = 'agent-form-card';
      summaryCard.style.boxShadow = 'none';

      const summaryRow = document.createElement('div');
      summaryRow.className = 'agent-summary-row';

      const pills = document.createElement('div');
      pills.className = 'agent-summary-pills';
      pills.append(
        createStatusPill(`文件节点数 ${graph.nodeCount}`, ''),
        createStatusPill(`依赖边数 ${graph.edgeCount}`, ''),
        createStatusPill(
          `分层违规数 ${graph.violationCount}`,
          graph.violationCount > 0 ? 'is-err' : 'is-ok'
        ),
        createStatusPill(
          `循环依赖数 ${graph.cycleCount}`,
          graph.cycleCount > 0 ? 'is-err' : 'is-ok'
        )
      );

      const hint = document.createElement('span');
      hint.className = 'agent-modal-meta';
      hint.textContent = '点击架构图中的文件节点可关闭弹窗并打开对应文件';

      summaryRow.append(pills, hint);
      summaryCard.appendChild(summaryRow);

      if (archState.error) {
        const warnErr = document.createElement('div');
        warnErr.className = 'agent-error-text';
        warnErr.style.padding = '0';
        warnErr.textContent = `最近一次刷新失败：${archState.error}`;
        summaryCard.appendChild(warnErr);
      }

      archPanel.appendChild(summaryCard);

      // Explicit Violations & Cycles Lists (always surfaced clearly when present)
      if (graph.violations.length > 0 || graph.violationCount > 0) {
        archPanel.appendChild(
          renderIssueListCard({
            title: '分层违规列表',
            toneClass: 'is-err',
            items: graph.violations,
            formatter: formatViolationText,
            emptyText: '统计存在分层违规，但后端未返回具体条目。',
          })
        );
      }

      if (graph.cycles.length > 0 || graph.cycleCount > 0) {
        archPanel.appendChild(
          renderIssueListCard({
            title: '循环依赖列表',
            toneClass: 'is-err',
            items: graph.cycles,
            formatter: formatCycleText,
            emptyText: '统计存在循环依赖，但后端未返回具体链路。',
          })
        );
      }

      // SVG Graph Mount
      const graphCard = document.createElement('div');
      graphCard.className = 'agent-modal-card';

      const graphBody = document.createElement('div');
      graphBody.style.padding = '12px';
      graphBody.style.background = 'var(--bg-canvas)';
      graphBody.style.overflow = 'auto';

      try {
        const rendered =
          typeof renderArchGraphSvg === 'function'
            ? renderArchGraphSvg(graph.raw, {
                onSelectFile: (p) => {
                  modal.close?.();
                  onOpenFile?.(p);
                },
              })
            : null;

        const mountNode =
          rendered instanceof Node
            ? rendered
            : rendered && rendered.element instanceof Node
              ? rendered.element
              : rendered && rendered.svg instanceof Node
                ? rendered.svg
                : null;

        if (mountNode) {
          graphBody.appendChild(mountNode);
        } else {
          const fallbackEl = document.createElement('div');
          fallbackEl.className = 'agent-modal-empty';
          fallbackEl.textContent = '未能生成架构依赖图 SVG 视图。';
          graphBody.appendChild(fallbackEl);
        }
      } catch (err) {
        const errMsg = toSafeText(err?.message, '架构图渲染失败');
        const errBox = document.createElement('div');
        errBox.className = 'agent-modal-empty';
        errBox.textContent = `架构图渲染失败：${errMsg}`;
        graphBody.appendChild(errBox);
      }

      graphCard.appendChild(graphBody);
      archPanel.appendChild(graphCard);
    }

    async function loadDoctor({ force = false } = {}) {
      if (!force && (doctorState.status === 'loading' || doctorState.status === 'ready')) {
        return;
      }
      const seq = ++doctorSeq;
      doctorState = { ...doctorState, status: 'loading', error: null };
      syncToolbarState();
      renderDoctorPanel();

      try {
        if (typeof apiClient?.getHealthDoctor !== 'function') {
          throw new Error('apiClient.getHealthDoctor 未提供');
        }
        const data = await apiClient.getHealthDoctor();
        if (!isStillActive() || seq !== doctorSeq) return;
        doctorState = { status: 'ready', data, error: null };
      } catch (err) {
        if (!isStillActive() || seq !== doctorSeq) return;
        const msg = toSafeText(err?.message, '获取系统健康诊断失败');
        doctorState = { ...doctorState, status: 'error', error: msg };
        showToast(msg, 'error');
      } finally {
        if (isStillActive() && seq === doctorSeq) {
          syncToolbarState();
          renderDoctorPanel();
        }
      }
    }

    async function loadArchGraph({ force = false } = {}) {
      if (!force && (archState.status === 'loading' || archState.status === 'ready')) {
        return;
      }
      const seq = ++archSeq;
      archState = { ...archState, status: 'loading', error: null };
      syncToolbarState();
      renderArchPanel();

      try {
        if (typeof apiClient?.getArchGraph !== 'function') {
          throw new Error('apiClient.getArchGraph 未提供');
        }
        const data = await apiClient.getArchGraph();
        if (!isStillActive() || seq !== archSeq) return;
        archState = { status: 'ready', data, error: null };
      } catch (err) {
        if (!isStillActive() || seq !== archSeq) return;
        const msg = toSafeText(err?.message, '获取 ESM 架构依赖图失败');
        archState = { ...archState, status: 'error', error: msg };
        showToast(msg, 'error');
      } finally {
        if (isStillActive() && seq === archSeq) {
          syncToolbarState();
          renderArchPanel();
        }
      }
    }

    function selectTab(nextTab) {
      const normalized = nextTab === 'arch' ? 'arch' : 'doctor';
      if (activeTab === normalized) return;
      activeTab = normalized;
      syncToolbarState();
      if (activeTab === 'doctor') {
        renderDoctorPanel();
        if (doctorState.status === 'idle') void loadDoctor();
      } else {
        renderArchPanel();
        if (archState.status === 'idle') void loadArchGraph();
      }
    }

    doctorTabBtn.addEventListener('click', () => selectTab('doctor'));
    archTabBtn.addEventListener('click', () => selectTab('arch'));
    refreshBtn.addEventListener('click', () => {
      if (activeTab === 'doctor') {
        void loadDoctor({ force: true });
      } else {
        void loadArchGraph({ force: true });
      }
    });

    syncToolbarState();
    if (activeTab === 'doctor') {
      renderDoctorPanel();
      void loadDoctor();
    } else {
      renderArchPanel();
      void loadArchGraph();
    }

    return modal;
  }

  return { openDoctorModal };
}
