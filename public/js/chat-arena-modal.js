// Q — Live Chat Arena Modal (Dual-model streaming comparison, blind voting & Elo leaderboard)
// Zero external dependencies, vanilla ESM, strictly XSS-safe DOM.
import * as defaultApi from './api.js';
import { formatMs, formatNum, showToast, store } from './state.js';
import { renderMarkdown, attachCopyHandler } from './markdown.js';

const STYLE_ELEMENT_ID = 'chat-arena-modal-styles';
const THINKING_LEVELS = ['off', 'low', 'medium', 'high'];

const ARENA_MODAL_CSS = `
.agent-modal-dialog.arena-modal-dialog {
  width: min(1240px, 96vw);
  max-width: 96vw;
  max-height: 90dvh;
}

.arena-tabs {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
}

.arena-tab-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.arena-tab-btn {
  height: 30px;
  padding: 0 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.arena-tab-btn:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text);
}

.arena-tab-btn.is-active {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text);
  font-weight: 600;
}

.arena-view {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.arena-view[hidden] {
  display: none;
}

.arena-config-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
}

.arena-config-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.arena-slot-config {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-canvas);
}

.arena-slot-config-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.arena-slot-config-row select {
  flex: 1 1 140px;
  min-width: 0;
}

.arena-prompt-textarea {
  width: 100%;
  min-height: 76px;
  resize: vertical;
  padding: 8px 10px;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.5;
}

.arena-controls-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.arena-blind-toggle {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}

.arena-blind-toggle input[type="checkbox"] {
  accent-color: var(--accent);
  width: 14px;
  height: 14px;
  cursor: pointer;
}

.arena-split-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  align-items: stretch;
}

.arena-slot-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-canvas);
  overflow: hidden;
}

.arena-slot-card.is-winner {
  border-color: var(--success-border);
  box-shadow: 0 0 0 1px var(--success-border);
}

.arena-slot-card.is-error {
  border-color: var(--danger-border);
}

.arena-slot-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-surface);
  flex-wrap: wrap;
}

.arena-slot-title-group {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1 1 0;
}

.arena-slot-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.arena-slot-badges {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  flex-wrap: wrap;
}

.arena-elo-delta {
  font-family: var(--font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-secondary);
}

.arena-elo-delta.is-up {
  border-color: var(--success-border);
  background: var(--success-soft);
  color: var(--success);
}

.arena-elo-delta.is-down {
  border-color: var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
}

.arena-thinking-details {
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  font-size: 12px;
}

.arena-thinking-summary {
  padding: 6px 12px;
  cursor: pointer;
  color: var(--text-muted);
  font-size: 11.5px;
  user-select: none;
}

.arena-thinking-summary:hover {
  color: var(--text);
}

.arena-thinking-body {
  margin: 0;
  padding: 6px 12px 10px;
  max-height: 150px;
  overflow-y: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-muted);
  border-top: 1px dashed var(--border-subtle);
}

.arena-slot-body {
  flex: 1 1 auto;
  min-height: 220px;
  max-height: 440px;
  overflow-y: auto;
  padding: 12px 14px;
}

.arena-slot-placeholder {
  color: var(--text-dim);
  font-size: 12.5px;
  line-height: 1.6;
}

.arena-slot-error-box {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
}

.arena-metrics-footer {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  padding: 8px 12px;
  border-top: 1px solid var(--border);
  background: var(--bg-surface);
  font-family: var(--font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.arena-metric-item {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.arena-metric-label {
  font-size: 10px;
  color: var(--text-dim);
  text-transform: uppercase;
}

.arena-metric-val {
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.arena-voting-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
}

.arena-voting-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.arena-leaderboard-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.arena-leader-row {
  display: grid;
  grid-template-columns: 42px minmax(160px, 1.4fr) 88px 136px minmax(140px, 1fr);
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-canvas);
}

.arena-leader-rank {
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 700;
  color: var(--text-muted);
}

.arena-leader-rank.is-top {
  color: var(--accent-text);
}

.arena-leader-model {
  font-family: var(--font-mono);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.arena-leader-elo {
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--text);
}

.arena-leader-record {
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
}

.arena-winrate-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
}

.arena-winrate-track {
  flex: 1 1 0;
  height: 7px;
  border-radius: 999px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  overflow: hidden;
}

.arena-winrate-fill {
  height: 100%;
  background: var(--accent);
  border-radius: 999px;
}

.arena-winrate-pct {
  width: 44px;
  text-align: right;
  font-family: var(--font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
}

.arena-history-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.arena-history-item {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 9px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-canvas);
}

.arena-history-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.arena-history-models {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text);
}

.arena-history-prompt {
  font-size: 12px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 860px) {
  .arena-config-grid,
  .arena-split-grid {
    grid-template-columns: 1fr;
  }

  .arena-leader-row {
    grid-template-columns: 36px minmax(0, 1fr) auto;
  }
}
`;

function ensureArenaStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(STYLE_ELEMENT_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = ARENA_MODAL_CSS;
  document.head.appendChild(style);
}

function encodeId(id) {
  return encodeURIComponent(String(id ?? ''));
}

function parseSseBlock(rawBlock) {
  const lines = rawBlock.split(/\r?\n/);
  const dataLines = [];
  let eventName = '';

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      let value = line.slice(5);
      if (value.startsWith(' ')) value = value.slice(1);
      dataLines.push(value);
    }
  }

  if (!dataLines.length) return null;
  const rawData = dataLines.join('\n').trim();
  if (!rawData || rawData === '[DONE]') return null;

  try {
    const parsed = JSON.parse(rawData);
    if (eventName && parsed && typeof parsed === 'object' && !parsed.type) {
      return { type: eventName, ...parsed };
    }
    return parsed;
  } catch {
    return null;
  }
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

async function streamArenaSse(payload, { signal, onEvent } = {}) {
  const response = await fetch('/api/arena/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });

  if (!response.ok) {
    const errData = await response.json().catch(() => null);
    const err = new Error(
      errData?.error || errData?.message || response.statusText || `HTTP ${response.status}`
    );
    err.status = response.status;
    err.data = errData;
    throw err;
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    throw new Error('浏览器不支持流式响应读取');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastDone = null;

  const dispatchBlock = (block) => {
    const event = parseSseBlock(block);
    if (!event) return;
    if (event.type === 'done' || event.type === 'arena_done') {
      lastDone = event;
    }
    if (typeof onEvent === 'function') {
      onEvent(event);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: true });
      }
      if (done) {
        buffer += decoder.decode();
      }

      const boundary = /\r?\n\r?\n/;
      let match = boundary.exec(buffer);
      while (match) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        dispatchBlock(block);
        match = boundary.exec(buffer);
      }

      if (done) {
        if (buffer.trim()) {
          dispatchBlock(buffer);
          buffer = '';
        }
        break;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore if already released.
    }
  }

  return lastDone;
}

function createApiAdapter(apiClient) {
  const client = apiClient && typeof apiClient === 'object' ? apiClient : defaultApi;
  return {
    getModels: () =>
      typeof client.getModels === 'function'
        ? client.getModels()
        : fallbackRequestJson('/api/models'),
    streamArena: (payload, opts) =>
      typeof client.streamArena === 'function'
        ? client.streamArena(payload, opts)
        : streamArenaSse(payload, opts),
    pickArena: (arenaId, payload) =>
      typeof client.pickArena === 'function'
        ? client.pickArena(arenaId, payload)
        : fallbackRequestJson(`/api/arena/${encodeId(arenaId)}/pick`, {
            method: 'POST',
            body: payload,
          }),
    getLeaderboard: () =>
      typeof client.getArenaLeaderboard === 'function'
        ? client.getArenaLeaderboard()
        : fallbackRequestJson('/api/arena/leaderboard'),
  };
}

function normalizeSlotKey(event) {
  const raw = event?.slot ?? event?.side ?? event?.lane ?? event?.candidate ?? event?.slotKey;
  if (raw === 0 || raw === '0') return 'A';
  if (raw === 1 || raw === '1') return 'B';
  const text = String(raw ?? '').trim().toUpperCase();
  if (text === 'A' || text === 'SLOTA' || text === 'SLOT_A') return 'A';
  if (text === 'B' || text === 'SLOTB' || text === 'SLOT_B') return 'B';
  return null;
}

function resolveDeltaText(event) {
  if (typeof event?.delta === 'string') return event.delta;
  if (typeof event?.text === 'string') return event.text;
  if (typeof event?.content === 'string') return event.content;
  if (typeof event?.token === 'string') return event.token;
  return '';
}

function extractTotalTokens(metrics) {
  if (!metrics || typeof metrics !== 'object') return null;
  const usage = metrics.usage && typeof metrics.usage === 'object' ? metrics.usage : metrics;
  const total = Number(usage.totalTokens ?? usage.total_tokens ?? metrics.tokens);
  if (Number.isFinite(total) && total > 0) return total;
  const output = Number(usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens ?? 0);
  const input = Number(usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens ?? 0);
  const sum = (Number.isFinite(input) ? input : 0) + (Number.isFinite(output) ? output : 0);
  return sum > 0 ? sum : null;
}

function extractOutputTokens(metrics) {
  if (!metrics || typeof metrics !== 'object') return null;
  const usage = metrics.usage && typeof metrics.usage === 'object' ? metrics.usage : metrics;
  const output = Number(
    usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens ?? metrics.outputTokens
  );
  return Number.isFinite(output) && output > 0 ? output : null;
}

function extractTps(metrics, fallbackOutputTokens, fallbackDurationMs) {
  if (metrics && typeof metrics === 'object') {
    const direct = Number(metrics.tps ?? metrics.tokensPerSec ?? metrics.tokens_per_second);
    if (Number.isFinite(direct) && direct > 0) return direct;
  }
  if (
    Number.isFinite(fallbackOutputTokens) &&
    fallbackOutputTokens > 0 &&
    Number.isFinite(fallbackDurationMs) &&
    fallbackDurationMs >= 100
  ) {
    return fallbackOutputTokens / (fallbackDurationMs / 1000);
  }
  return null;
}

function formatTps(tps) {
  const val = Number(tps);
  if (!Number.isFinite(val) || val <= 0) return '—';
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} tok/s`;
}

function formatStatusLabel(status) {
  switch (status) {
    case 'running':
      return { text: '生成中…', cls: 'is-warn' };
    case 'done':
      return { text: '已完成', cls: 'is-ok' };
    case 'error':
      return { text: '出错', cls: 'is-err' };
    case 'aborted':
      return { text: '已中止', cls: 'is-warn' };
    default:
      return { text: '待命', cls: '' };
  }
}

function formatVoteOutcome(outcome) {
  const val = String(outcome ?? '').trim().toLowerCase();
  if (val === 'a' || val === 'slota') return '采用 A 胜出';
  if (val === 'b' || val === 'slotb') return '采用 B 胜出';
  if (val === 'tie' || val === 'draw') return '平局';
  if (val === 'both_bad' || val === 'neither' || val === 'reject') return '均不满意';
  return outcome ? String(outcome) : '已完成';
}

function formatEloChangeText(info) {
  if (!info || typeof info !== 'object') return null;
  const before = Number(info.before ?? info.oldElo ?? info.previous ?? info.prev);
  const after = Number(info.after ?? info.newElo ?? info.current ?? info.elo);
  let delta = Number(info.delta ?? info.change ?? info.diff);
  if (!Number.isFinite(delta) && Number.isFinite(before) && Number.isFinite(after)) {
    delta = after - before;
  }
  if (!Number.isFinite(before) && !Number.isFinite(after) && !Number.isFinite(delta)) {
    return null;
  }
  const roundedDelta = Number.isFinite(delta) ? Math.round(delta) : 0;
  const sign = roundedDelta > 0 ? `+${roundedDelta}` : `${roundedDelta}`;
  const text =
    Number.isFinite(before) && Number.isFinite(after)
      ? `${Math.round(before)} → ${Math.round(after)} (${sign})`
      : Number.isFinite(after)
        ? `Elo ${Math.round(after)} (${sign})`
        : `Elo ${sign}`;
  return {
    text,
    direction: roundedDelta > 0 ? 'up' : roundedDelta < 0 ? 'down' : 'flat',
  };
}

function createInitialSlotState(key) {
  return {
    key,
    profileId: '',
    model: '',
    thinkingLevel: 'off',
    status: 'idle',
    text: '',
    thinking: '',
    toolCount: 0,
    error: null,
    startedAt: 0,
    firstTokenAt: 0,
    finishedAt: 0,
    ttftMs: null,
    durationMs: null,
    tps: null,
    tokens: null,
    outputTokens: null,
    revealedModel: '',
    eloChange: null,
    dirty: false,
  };
}

/**
 * Initialize Live Chat Arena modal controller.
 *
 * @param {Object} [options]
 * @param {(opts: { id: string, title: string, type: string, onCleanup?: () => void }) => { overlay: HTMLElement, body: HTMLElement, isOpen: () => boolean, close?: () => void }} [options.openAgentModal]
 * @param {Record<string, any>} [options.apiClient]
 * @param {(result: any) => void} [options.onWinnerCommitted]
 * @returns {{ openChatArenaModal: (opts?: { prompt?: string, sessionId?: string | null }) => any }}
 */
export function initChatArenaModal({ openAgentModal, apiClient, onWinnerCommitted } = {}) {
  const api = createApiAdapter(apiClient);

  function openChatArenaModal({ prompt: initialPrompt = '', sessionId: explicitSessionId = null } = {}) {
    if (typeof openAgentModal !== 'function') {
      return null;
    }

    ensureArenaStyles();

    let activeTab = 'arena';
    let blindMode = true;
    let isStreaming = false;
    let isPicking = false;
    let arenaId = null;
    let voteResult = null;
    let bannerError = null;
    let currentModelName = '';
    /** @type {Array<{ id: string, name: string, model: string }>} */
    let modelProfiles = [];

    let streamController = null;
    let rafId = null;
    let runStartedAt = 0;
    let leaderboardLoading = false;
    let leaderboardError = null;
    let leaderboardData = null;

    const slots = {
      A: createInitialSlotState('A'),
      B: createInitialSlotState('B'),
    };

    const cancelRaf = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const abortStream = () => {
      if (streamController) {
        try {
          streamController.abort();
        } catch {
          // Ignore abort errors.
        }
        streamController = null;
      }
    };

    const modal = openAgentModal({
      id: 'chat-arena-modal-overlay',
      title: 'Live Chat Arena · 双模型盲测竞技场',
      type: 'chat-arena',
      onCleanup: () => {
        abortStream();
        cancelRaf();
      },
    });

    const dialogEl = modal.overlay?.querySelector?.('.agent-modal-dialog');
    if (dialogEl) {
      dialogEl.classList.add('arena-modal-dialog');
    }

    // --- Top Tabs Bar ---
    const tabsBar = document.createElement('div');
    tabsBar.className = 'arena-tabs';

    const tabGroup = document.createElement('div');
    tabGroup.className = 'arena-tab-group';
    tabGroup.setAttribute('role', 'tablist');
    tabGroup.setAttribute('aria-label', '竞技场视图切换');

    const arenaTabBtn = document.createElement('button');
    arenaTabBtn.type = 'button';
    arenaTabBtn.className = 'arena-tab-btn is-active';
    arenaTabBtn.textContent = '双路实时对战';
    arenaTabBtn.setAttribute('role', 'tab');
    arenaTabBtn.setAttribute('aria-selected', 'true');

    const leaderboardTabBtn = document.createElement('button');
    leaderboardTabBtn.type = 'button';
    leaderboardTabBtn.className = 'arena-tab-btn';
    leaderboardTabBtn.textContent = '模型 Elo 排行榜';
    leaderboardTabBtn.setAttribute('role', 'tab');
    leaderboardTabBtn.setAttribute('aria-selected', 'false');

    tabGroup.append(arenaTabBtn, leaderboardTabBtn);

    const headerMeta = document.createElement('span');
    headerMeta.className = 'agent-modal-meta';
    headerMeta.textContent = '双模型同题流式盲测对比 · 投票计入本地 Elo 评分';

    tabsBar.append(tabGroup, headerMeta);

    // --- Error Banner ---
    const bannerEl = document.createElement('div');
    bannerEl.className = 'arena-slot-error-box';
    bannerEl.hidden = true;

    const renderBanner = () => {
      if (!bannerError) {
        bannerEl.hidden = true;
        bannerEl.textContent = '';
        return;
      }
      bannerEl.hidden = false;
      bannerEl.textContent = bannerError;
    };

    // --- Views ---
    const arenaView = document.createElement('div');
    arenaView.className = 'arena-view';

    const leaderboardView = document.createElement('div');
    leaderboardView.className = 'arena-view';
    leaderboardView.hidden = true;

    // --- Arena Config Card ---
    const configCard = document.createElement('form');
    configCard.className = 'arena-config-card';

    const configGrid = document.createElement('div');
    configGrid.className = 'arena-config-grid';

    const slotConfigControls = {};

    const createSlotConfigPanel = (key) => {
      const box = document.createElement('div');
      box.className = 'arena-slot-config';

      const headRow = document.createElement('div');
      headRow.className = 'arena-slot-config-row';

      const labelPill = document.createElement('span');
      labelPill.className = 'agent-status-pill';
      labelPill.textContent = `模型 ${key}`;

      const modelSelect = document.createElement('select');
      modelSelect.className = 'agent-select';
      modelSelect.setAttribute('aria-label', `模型 ${key} 选择`);

      const thinkingSelect = document.createElement('select');
      thinkingSelect.className = 'agent-select';
      thinkingSelect.style.flex = '0 0 118px';
      thinkingSelect.setAttribute('aria-label', `模型 ${key} 思考强度`);
      for (const level of THINKING_LEVELS) {
        const opt = document.createElement('option');
        opt.value = level;
        opt.textContent = `思考: ${level}`;
        thinkingSelect.appendChild(opt);
      }
      thinkingSelect.value = slots[key].thinkingLevel;

      modelSelect.addEventListener('change', () => {
        slots[key].profileId = modelSelect.value;
        const found = modelProfiles.find((p) => p.id === modelSelect.value);
        slots[key].model = found ? found.model : currentModelName;
        renderSlotHeader(key);
      });

      thinkingSelect.addEventListener('change', () => {
        slots[key].thinkingLevel = thinkingSelect.value;
      });

      headRow.append(labelPill, modelSelect, thinkingSelect);
      box.appendChild(headRow);
      slotConfigControls[key] = { modelSelect, thinkingSelect };
      return box;
    };

    configGrid.append(createSlotConfigPanel('A'), createSlotConfigPanel('B'));

    const promptInput = document.createElement('textarea');
    promptInput.className = 'agent-textarea arena-prompt-textarea';
    promptInput.placeholder = '输入对战提示词（Ctrl/Cmd + Enter 快速发起双路对比）…';
    promptInput.value = typeof initialPrompt === 'string' ? initialPrompt : '';
    promptInput.setAttribute('aria-label', '对战提示词');

    const controlsBar = document.createElement('div');
    controlsBar.className = 'arena-controls-bar';

    const blindLabel = document.createElement('label');
    blindLabel.className = 'arena-blind-toggle';

    const blindCheckbox = document.createElement('input');
    blindCheckbox.type = 'checkbox';
    blindCheckbox.checked = blindMode;
    blindCheckbox.addEventListener('change', () => {
      blindMode = blindCheckbox.checked;
      renderSlotHeader('A');
      renderSlotHeader('B');
    });

    const blindText = document.createElement('span');
    blindText.textContent = '盲测模式 (投票前隐藏模型名)';
    blindLabel.append(blindCheckbox, blindText);

    const actionButtons = document.createElement('div');
    actionButtons.style.display = 'inline-flex';
    actionButtons.style.alignItems = 'center';
    actionButtons.style.gap = '8px';

    const startBtn = document.createElement('button');
    startBtn.type = 'submit';
    startBtn.className = 'inline-card-btn is-primary';
    startBtn.textContent = '开始双路对战';

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'inline-card-btn is-danger';
    stopBtn.textContent = '中止';
    stopBtn.hidden = true;

    actionButtons.append(startBtn, stopBtn);
    controlsBar.append(blindLabel, actionButtons);
    configCard.append(configGrid, promptInput, controlsBar);

    // --- Side-by-Side Split Arena Stage ---
    const splitGrid = document.createElement('div');
    splitGrid.className = 'arena-split-grid';

    const slotDom = {};

    const createSlotStageCard = (key) => {
      const card = document.createElement('section');
      card.className = 'arena-slot-card';
      card.setAttribute('aria-label', `竞技场槽位 ${key}`);

      const header = document.createElement('div');
      header.className = 'arena-slot-header';

      const titleGroup = document.createElement('div');
      titleGroup.className = 'arena-slot-title-group';

      const titleEl = document.createElement('span');
      titleEl.className = 'arena-slot-title';
      titleEl.textContent = `模型 ${key}`;

      const eloDeltaEl = document.createElement('span');
      eloDeltaEl.className = 'arena-elo-delta';
      eloDeltaEl.hidden = true;

      titleGroup.append(titleEl, eloDeltaEl);

      const badges = document.createElement('div');
      badges.className = 'arena-slot-badges';

      const toolPill = document.createElement('span');
      toolPill.className = 'agent-status-pill';
      toolPill.textContent = '工具 0';
      toolPill.hidden = true;

      const statusPill = document.createElement('span');
      statusPill.className = 'agent-status-pill';
      statusPill.textContent = '待命';

      badges.append(toolPill, statusPill);
      header.append(titleGroup, badges);

      const thinkingDetails = document.createElement('details');
      thinkingDetails.className = 'arena-thinking-details';
      thinkingDetails.hidden = true;

      const thinkingSummary = document.createElement('summary');
      thinkingSummary.className = 'arena-thinking-summary';
      thinkingSummary.textContent = '思考过程预览';

      const thinkingBody = document.createElement('pre');
      thinkingBody.className = 'arena-thinking-body';

      thinkingDetails.append(thinkingSummary, thinkingBody);

      const bodyWrap = document.createElement('div');
      bodyWrap.className = 'arena-slot-body';

      const placeholderEl = document.createElement('div');
      placeholderEl.className = 'arena-slot-placeholder';
      placeholderEl.textContent = '等待开始对战…';

      const contentEl = document.createElement('div');
      contentEl.className = 'assistant-content';
      contentEl.hidden = true;
      attachCopyHandler(contentEl);

      const errorBox = document.createElement('div');
      errorBox.className = 'arena-slot-error-box';
      errorBox.hidden = true;

      bodyWrap.append(placeholderEl, contentEl, errorBox);

      const footer = document.createElement('div');
      footer.className = 'arena-metrics-footer';

      const makeMetric = (label) => {
        const item = document.createElement('div');
        item.className = 'arena-metric-item';
        const l = document.createElement('span');
        l.className = 'arena-metric-label';
        l.textContent = label;
        const v = document.createElement('span');
        v.className = 'arena-metric-val';
        v.textContent = '—';
        item.append(l, v);
        footer.appendChild(item);
        return v;
      };

      const ttftVal = makeMetric('TTFT');
      const durationVal = makeMetric('耗时');
      const tpsVal = makeMetric('TPS');
      const tokensVal = makeMetric('Tokens');

      card.append(header, thinkingDetails, bodyWrap, footer);

      slotDom[key] = {
        card,
        titleEl,
        eloDeltaEl,
        toolPill,
        statusPill,
        thinkingDetails,
        thinkingSummary,
        thinkingBody,
        bodyWrap,
        placeholderEl,
        contentEl,
        errorBox,
        ttftVal,
        durationVal,
        tpsVal,
        tokensVal,
      };
      return card;
    };

    splitGrid.append(createSlotStageCard('A'), createSlotStageCard('B'));

    // --- Voting Bar ---
    const votingBar = document.createElement('div');
    votingBar.className = 'arena-voting-bar';
    votingBar.hidden = true;

    const votingHint = document.createElement('span');
    votingHint.className = 'agent-modal-meta';
    votingHint.textContent = '对比完成，请选择表现更优的一方（投票后揭晓模型与 Elo 变化）：';

    const votingActions = document.createElement('div');
    votingActions.className = 'arena-voting-actions';

    const voteButtons = [
      { key: 'A', label: '采用 A 并写入对话', commit: true, primary: true },
      { key: 'B', label: '采用 B 并写入对话', commit: true, primary: true },
      { key: 'tie', label: '平局 (仅计分)', commit: false, primary: false },
      { key: 'both_bad', label: '均不满意', commit: false, primary: false },
    ].map((cfg) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `inline-card-btn${cfg.primary ? ' is-primary' : ''}`;
      btn.textContent = cfg.label;
      btn.addEventListener('click', () => void handlePickVote(cfg));
      votingActions.appendChild(btn);
      return { ...cfg, btn };
    });

    votingBar.append(votingHint, votingActions);

    arenaView.append(configCard, splitGrid, votingBar);

    // --- Leaderboard View ---
    const leaderboardToolbar = document.createElement('div');
    leaderboardToolbar.className = 'agent-modal-toolbar';

    const leaderboardMeta = document.createElement('span');
    leaderboardMeta.className = 'agent-modal-meta';
    leaderboardMeta.textContent = '基于本地竞技场对战结果的 Elo 排名与胜率统计';

    const refreshLeaderboardBtn = document.createElement('button');
    refreshLeaderboardBtn.type = 'button';
    refreshLeaderboardBtn.className = 'ghost-button small-button';
    refreshLeaderboardBtn.textContent = '刷新榜单';
    refreshLeaderboardBtn.addEventListener('click', () => void loadLeaderboard());

    leaderboardToolbar.append(leaderboardMeta, refreshLeaderboardBtn);

    const leaderboardContent = document.createElement('div');
    leaderboardContent.style.display = 'flex';
    leaderboardContent.style.flexDirection = 'column';
    leaderboardContent.style.gap = '12px';

    leaderboardView.append(leaderboardToolbar, leaderboardContent);

    modal.body.append(tabsBar, bannerEl, arenaView, leaderboardView);

    // --- Rendering Helpers ---
    function getSelectedModelLabel(key) {
      const slot = slots[key];
      if (slot.revealedModel) return slot.revealedModel;
      if (slot.profileId) {
        const p = modelProfiles.find((item) => item.id === slot.profileId);
        if (p) {
          return p.name && p.name !== p.model ? `${p.name} (${p.model})` : p.model || p.id;
        }
      }
      return currentModelName ? `默认 (${currentModelName})` : '默认当前模型';
    }

    function renderSlotHeader(key) {
      const slot = slots[key];
      const refs = slotDom[key];
      const shouldHideModel = blindMode && !voteResult;

      refs.titleEl.textContent = shouldHideModel
        ? `模型 ${key} · 盲测隐藏中`
        : `模型 ${key} · ${getSelectedModelLabel(key)}`;

      const statusMeta = formatStatusLabel(slot.status);
      refs.statusPill.className = `agent-status-pill${statusMeta.cls ? ` ${statusMeta.cls}` : ''}`;
      refs.statusPill.textContent = statusMeta.text;

      if (slot.toolCount > 0) {
        refs.toolPill.hidden = false;
        refs.toolPill.textContent = `工具 ${slot.toolCount}`;
      } else {
        refs.toolPill.hidden = true;
      }

      if (slot.eloChange) {
        refs.eloDeltaEl.hidden = false;
        refs.eloDeltaEl.textContent = slot.eloChange.text;
        refs.eloDeltaEl.className = `arena-elo-delta${
          slot.eloChange.direction === 'up'
            ? ' is-up'
            : slot.eloChange.direction === 'down'
              ? ' is-down'
              : ''
        }`;
      } else {
        refs.eloDeltaEl.hidden = true;
        refs.eloDeltaEl.textContent = '';
      }

      const isWinner =
        voteResult &&
        (String(voteResult.winner).toUpperCase() === key ||
          String(voteResult.choice).toUpperCase() === key);
      refs.card.classList.toggle('is-winner', Boolean(isWinner));
      refs.card.classList.toggle('is-error', slot.status === 'error');
    }

    function renderSlotMetrics(key) {
      const slot = slots[key];
      const refs = slotDom[key];
      const now = performance.now();
      const elapsed =
        slot.durationMs != null
          ? slot.durationMs
          : slot.status === 'running' && slot.startedAt > 0
            ? Math.max(0, now - slot.startedAt)
            : null;

      refs.ttftVal.textContent = slot.ttftMs != null ? formatMs(slot.ttftMs) ?? '—' : '—';
      refs.durationVal.textContent = elapsed != null ? formatMs(elapsed) ?? '—' : '—';

      const computedTps =
        slot.tps != null
          ? slot.tps
          : extractTps(null, slot.outputTokens, elapsed);
      refs.tpsVal.textContent = formatTps(computedTps);
      refs.tokensVal.textContent = slot.tokens != null ? formatNum(slot.tokens) : '—';
    }

    function renderSlotThinking(key) {
      const slot = slots[key];
      const refs = slotDom[key];
      if (!slot.thinking) {
        refs.thinkingDetails.hidden = true;
        refs.thinkingBody.textContent = '';
        return;
      }
      refs.thinkingDetails.hidden = false;
      refs.thinkingSummary.textContent = `思考过程预览 (${formatNum(slot.thinking.length)} 字符)`;
      refs.thinkingBody.textContent = slot.thinking;
    }

    function renderSlotContent(key) {
      const slot = slots[key];
      const refs = slotDom[key];
      if (slot.text) {
        refs.placeholderEl.hidden = true;
        refs.contentEl.hidden = false;
        // renderMarkdown escapes all HTML entities before producing safe markup.
        refs.contentEl.innerHTML = renderMarkdown(slot.text);
      } else {
        refs.contentEl.hidden = true;
        refs.contentEl.textContent = '';
        refs.placeholderEl.hidden = false;
        refs.placeholderEl.textContent =
          slot.status === 'running'
            ? '正在等待模型输出…'
            : slot.status === 'error'
              ? ''
              : '等待开始对战…';
      }

      if (slot.error) {
        refs.errorBox.hidden = false;
        refs.errorBox.textContent = slot.error;
      } else {
        refs.errorBox.hidden = true;
        refs.errorBox.textContent = '';
      }
    }

    function renderSlotFull(key) {
      renderSlotHeader(key);
      renderSlotThinking(key);
      renderSlotContent(key);
      renderSlotMetrics(key);
    }

    function scheduleMarkdownFlush() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!modal.isOpen()) return;
        for (const key of ['A', 'B']) {
          const slot = slots[key];
          if (slot.dirty) {
            slot.dirty = false;
            renderSlotContent(key);
            renderSlotThinking(key);
          }
          if (slot.status === 'running' || slot.dirty) {
            renderSlotMetrics(key);
          }
        }
        if (isStreaming) {
          scheduleMarkdownFlush();
        }
      });
    }

    function syncControlsState() {
      for (const key of ['A', 'B']) {
        slotConfigControls[key].modelSelect.disabled = isStreaming;
        slotConfigControls[key].thinkingSelect.disabled = isStreaming;
      }
      promptInput.disabled = isStreaming;
      blindCheckbox.disabled = isStreaming || Boolean(voteResult);
      startBtn.disabled = isStreaming;
      startBtn.textContent = isStreaming ? '对战进行中…' : '开始双路对战';
      stopBtn.hidden = !isStreaming;
      stopBtn.disabled = !isStreaming;

      const canVote =
        !isStreaming &&
        (slots.A.status === 'done' || slots.B.status === 'done') &&
        Boolean(arenaId || slots.A.text || slots.B.text);
      votingBar.hidden = !canVote;

      for (const item of voteButtons) {
        item.btn.disabled = isPicking || Boolean(voteResult) || (item.key === 'A' && !slots.A.text) || (item.key === 'B' && !slots.B.text);
      }

      if (voteResult) {
        votingHint.textContent = `已完成投票（${formatVoteOutcome(voteResult.winner ?? voteResult.choice)}），模型身份与 Elo 变化已揭晓`;
      } else {
        votingHint.textContent = '对比完成，请选择表现更优的一方（投票后揭晓模型与 Elo 变化）：';
      }
    }

    function populateModelSelects() {
      for (const key of ['A', 'B']) {
        const select = slotConfigControls[key].modelSelect;
        const previousVal = slots[key].profileId;
        select.textContent = '';

        const defaultOpt = document.createElement('option');
        defaultOpt.value = '';
        defaultOpt.textContent = currentModelName
          ? `默认当前模型 (${currentModelName})`
          : '默认当前模型';
        select.appendChild(defaultOpt);

        for (const profile of modelProfiles) {
          const opt = document.createElement('option');
          opt.value = profile.id;
          opt.textContent =
            profile.name && profile.name !== profile.model
              ? `${profile.name} (${profile.model})`
              : profile.model || profile.id;
          select.appendChild(opt);
        }

        if (previousVal && modelProfiles.some((p) => p.id === previousVal)) {
          select.value = previousVal;
        } else {
          select.value = '';
          slots[key].profileId = '';
        }
        renderSlotHeader(key);
      }
    }

    async function loadModels() {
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
        // Preselect distinct second model for Slot B when available to simplify comparison.
        if (!slots.B.profileId && modelProfiles.length > 0) {
          const candidate =
            modelProfiles.find((p) => p.model && p.model !== currentModelName) ||
            modelProfiles[0];
          if (candidate) {
            slots.B.profileId = candidate.id;
            slots.B.model = candidate.model;
          }
        }
        populateModelSelects();
      } catch {
        populateModelSelects();
      }
    }

    function applySlotSummary(key, summary) {
      if (!summary || typeof summary !== 'object') return;
      const slot = slots[key];
      if (typeof summary.model === 'string' && summary.model.trim()) {
        slot.revealedModel = summary.model.trim();
      } else if (typeof summary.modelName === 'string' && summary.modelName.trim()) {
        slot.revealedModel = summary.modelName.trim();
      }
      const resolvedText = typeof summary.text === 'string'
        ? summary.text
        : (typeof summary.content === 'string' ? summary.content : '');
      if (resolvedText && !slot.text) {
        slot.text = resolvedText;
        slot.dirty = true;
      }
      if (typeof summary.thinking === 'string' && !slot.thinking) {
        slot.thinking = summary.thinking;
        slot.dirty = true;
      }
      const rawToolCount = Array.isArray(summary.toolCalls)
        ? summary.toolCalls.length
        : Number(summary.toolCalls ?? summary.toolCount);
      if (Number.isFinite(rawToolCount)) {
        slot.toolCount = rawToolCount;
      }
      const metricsObj = summary.metrics && typeof summary.metrics === 'object' ? summary.metrics : summary;
      const ttft = Number(metricsObj.ttftMs ?? metricsObj.ttft ?? summary.ttftMs ?? summary.ttft);
      if (Number.isFinite(ttft) && ttft >= 0) slot.ttftMs = ttft;
      const dur = Number(metricsObj.durationMs ?? metricsObj.elapsedMs ?? metricsObj.latencyMs ?? summary.durationMs ?? summary.elapsedMs ?? summary.latencyMs);
      if (Number.isFinite(dur) && dur >= 0) slot.durationMs = dur;
      const tot = extractTotalTokens(metricsObj) ?? extractTotalTokens(summary);
      if (tot != null) slot.tokens = tot;
      const out = extractOutputTokens(metricsObj) ?? extractOutputTokens(summary);
      if (out != null) slot.outputTokens = out;
      const tps = extractTps(metricsObj, slot.outputTokens, slot.durationMs) ?? extractTps(summary, slot.outputTokens, slot.durationMs);
      if (tps != null) slot.tps = tps;
      if (summary.error && !slot.error) {
        slot.error = String(summary.error);
        slot.status = 'error';
      } else if (summary.status === 'error' && slot.status !== 'error') {
        slot.status = 'error';
      } else if (summary.status === 'done' || summary.status === 'completed') {
        slot.status = 'done';
      }
    }

    function handleArenaEvent(event) {
      if (!event || typeof event !== 'object' || !modal.isOpen()) return;

      const maybeId = event.arenaId ?? event.matchId ?? event.runId ?? event.id;
      if (!arenaId && typeof maybeId === 'string' && maybeId.trim()) {
        arenaId = maybeId.trim();
      }

      const type = String(event.type || '').toLowerCase();
      if (type === 'slot_event' && event.event && typeof event.event === 'object') {
        handleArenaEvent({
          ...event.event,
          slot: event.slot ?? event.event.slot,
          arenaId: event.arenaId ?? event.event.arenaId,
        });
        return;
      }
      const slotKey = normalizeSlotKey(event);

      if (type === 'start' || type === 'arena_start' || type === 'init') {
        if (event.slotA) applySlotSummary('A', event.slotA);
        if (event.slotB) applySlotSummary('B', event.slotB);
        renderSlotHeader('A');
        renderSlotHeader('B');
        return;
      }

      if (slotKey && slots[slotKey]) {
        const slot = slots[slotKey];
        const now = performance.now();

        if (type === 'slot_start' || type === 'model_start') {
          slot.status = 'running';
          slot.startedAt = slot.startedAt || now;
          if (typeof event.model === 'string' && event.model.trim()) {
            slot.revealedModel = event.model.trim();
          }
          renderSlotHeader(slotKey);
          return;
        }

        if (
          type === 'text_delta' ||
          type === 'delta' ||
          type === 'text' ||
          type === 'content_delta' ||
          type === 'token'
        ) {
          const delta = resolveDeltaText(event);
          if (delta) {
            if (slot.status !== 'running') {
              slot.status = 'running';
              slot.startedAt = slot.startedAt || runStartedAt || now;
            }
            if (!slot.firstTokenAt) {
              slot.firstTokenAt = now;
              const explicitTtft = Number(event.ttftMs);
              slot.ttftMs =
                Number.isFinite(explicitTtft) && explicitTtft >= 0
                  ? explicitTtft
                  : Math.max(0, now - (slot.startedAt || runStartedAt || now));
            }
            slot.text += delta;
            slot.dirty = true;
            scheduleMarkdownFlush();
          }
          return;
        }

        if (type === 'thinking_delta' || type === 'thinking' || type === 'reasoning_delta') {
          const delta = resolveDeltaText(event) || (typeof event.thinking === 'string' ? event.thinking : '');
          if (delta) {
            if (slot.status !== 'running') {
              slot.status = 'running';
              slot.startedAt = slot.startedAt || runStartedAt || now;
            }
            slot.thinking += delta;
            slot.dirty = true;
            scheduleMarkdownFlush();
          }
          return;
        }

        if (type === 'tool_call' || type === 'tool_start' || type === 'tool_use' || type === 'tool_execution_start') {
          slot.toolCount = Number.isFinite(Number(event.toolCount))
            ? Number(event.toolCount)
            : slot.toolCount + 1;
          renderSlotHeader(slotKey);
          return;
        }

        if (type === 'metrics' || type === 'usage') {
          applySlotSummary(slotKey, event);
          renderSlotMetrics(slotKey);
          return;
        }

        if (type === 'slot_done' || type === 'slot_end' || type === 'slot_complete') {
          slot.finishedAt = now;
          slot.status = event.error ? 'error' : 'done';
          if (event.error) {
            slot.error = String(event.error);
          }
          if (slot.durationMs == null && slot.startedAt > 0) {
            slot.durationMs = Math.max(0, now - slot.startedAt);
          }
          applySlotSummary(slotKey, event);
          slot.dirty = false;
          renderSlotFull(slotKey);
          return;
        }

        if (type === 'slot_error' || type === 'error') {
          slot.finishedAt = now;
          slot.status = 'error';
          slot.error = String(event.error || event.message || '模型执行失败');
          if (slot.durationMs == null && slot.startedAt > 0) {
            slot.durationMs = Math.max(0, now - slot.startedAt);
          }
          slot.dirty = false;
          renderSlotFull(slotKey);
          return;
        }
      }

      if (type === 'error') {
        bannerError = String(event.error || event.message || '竞技场流式请求失败');
        renderBanner();
        return;
      }

      if (type === 'done' || type === 'arena_done' || type === 'complete') {
        if (event.slotA) applySlotSummary('A', event.slotA);
        if (event.slotB) applySlotSummary('B', event.slotB);
        for (const key of ['A', 'B']) {
          const slot = slots[key];
          if (slot.status === 'running') {
            slot.status = slot.error ? 'error' : 'done';
          }
          if (slot.durationMs == null && slot.startedAt > 0) {
            slot.durationMs = Math.max(0, performance.now() - slot.startedAt);
          }
          slot.dirty = false;
          renderSlotFull(key);
        }
      }
    }

    async function handleStartBattle(e) {
      if (e) e.preventDefault();
      if (isStreaming) return;

      const promptText = promptInput.value.trim();
      if (!promptText) {
        bannerError = '请输入对战提示词后再开始。';
        renderBanner();
        promptInput.focus();
        return;
      }

      bannerError = null;
      renderBanner();
      arenaId = null;
      voteResult = null;
      isStreaming = true;
      runStartedAt = performance.now();

      for (const key of ['A', 'B']) {
        const prevProfile = slots[key].profileId;
        const prevModel = slots[key].model;
        const prevThinking = slots[key].thinkingLevel;
        slots[key] = createInitialSlotState(key);
        slots[key].profileId = prevProfile;
        slots[key].model = prevModel;
        slots[key].thinkingLevel = prevThinking;
        slots[key].status = 'running';
        slots[key].startedAt = runStartedAt;
        renderSlotFull(key);
      }

      syncControlsState();
      scheduleMarkdownFlush();

      const controller = new AbortController();
      streamController = controller;

      const sessionId =
        typeof explicitSessionId === 'string' && explicitSessionId.trim()
          ? explicitSessionId.trim()
          : store.getState('sessionId') || undefined;

      const buildSlotConfig = (slot) => ({
        ...(slot.profileId ? { profileId: slot.profileId, modelProfileId: slot.profileId } : {}),
        ...(slot.model ? { model: slot.model } : {}),
        thinkingLevel: slot.thinkingLevel,
      });

      const payload = {
        prompt: promptText,
        blindMode,
        ...(sessionId ? { sessionId } : {}),
        slotA: buildSlotConfig(slots.A),
        slotB: buildSlotConfig(slots.B),
      };

      try {
        await api.streamArena(payload, {
          signal: controller.signal,
          onEvent: handleArenaEvent,
        });
        if (!modal.isOpen()) return;
        for (const key of ['A', 'B']) {
          const slot = slots[key];
          if (slot.status === 'running') {
            slot.status = slot.error ? 'error' : 'done';
            if (slot.durationMs == null && slot.startedAt > 0) {
              slot.durationMs = Math.max(0, performance.now() - slot.startedAt);
            }
          }
          slot.dirty = false;
          renderSlotFull(key);
        }
      } catch (err) {
        if (!modal.isOpen()) return;
        if (err?.name === 'AbortError') {
          for (const key of ['A', 'B']) {
            if (slots[key].status === 'running') {
              slots[key].status = 'aborted';
              slots[key].durationMs = Math.max(0, performance.now() - slots[key].startedAt);
              renderSlotFull(key);
            }
          }
        } else {
          bannerError = err?.message || '双路对战流式请求失败';
          renderBanner();
          for (const key of ['A', 'B']) {
            if (slots[key].status === 'running') {
              slots[key].status = 'error';
              if (!slots[key].error) slots[key].error = bannerError;
              renderSlotFull(key);
            }
          }
        }
      } finally {
        if (streamController === controller) {
          streamController = null;
        }
        isStreaming = false;
        cancelRaf();
        if (modal.isOpen()) {
          syncControlsState();
        }
      }
    }

    async function handlePickVote(cfg) {
      if (isStreaming || isPicking || voteResult) return;
      if (!arenaId) {
        bannerError = '缺少竞技场对局 ID，无法提交投票。';
        renderBanner();
        return;
      }

      isPicking = true;
      bannerError = null;
      renderBanner();
      syncControlsState();

      const sessionId =
        typeof explicitSessionId === 'string' && explicitSessionId.trim()
          ? explicitSessionId.trim()
          : store.getState('sessionId') || undefined;

      try {
        const res = await api.pickArena(arenaId, {
          winner: cfg.key,
          choice: cfg.key,
          commit: cfg.commit,
          ...(sessionId ? { sessionId } : {}),
        });
        if (!modal.isOpen()) return;

        voteResult = {
          winner: res?.winner ?? cfg.key,
          choice: res?.choice ?? cfg.key,
          raw: res,
        };

        const eloSource = res?.eloChanges || res?.elo || res?.ratings || {};
        const slotARes = res?.slotA || res?.models?.A || null;
        const slotBRes = res?.slotB || res?.models?.B || null;

        if (typeof slotARes?.model === 'string' && slotARes.model) {
          slots.A.revealedModel = slotARes.model;
        } else if (typeof res?.modelA === 'string' && res.modelA) {
          slots.A.revealedModel = res.modelA;
        }
        if (typeof slotBRes?.model === 'string' && slotBRes.model) {
          slots.B.revealedModel = slotBRes.model;
        } else if (typeof res?.modelB === 'string' && res.modelB) {
          slots.B.revealedModel = res.modelB;
        }

        slots.A.eloChange = formatEloChangeText(eloSource?.A || eloSource?.slotA || slotARes?.elo);
        slots.B.eloChange = formatEloChangeText(eloSource?.B || eloSource?.slotB || slotBRes?.elo);

        renderSlotHeader('A');
        renderSlotHeader('B');
        syncControlsState();

        if (cfg.commit) {
          showToast(`已采用模型 ${cfg.key} 回复并写入当前对话`, 'success', 2800);
          if (typeof onWinnerCommitted === 'function') {
            try {
              onWinnerCommitted(res);
            } catch {
              // Ignore external callback errors.
            }
          }
        } else {
          showToast('投票已记录并更新 Elo 排行榜', 'success', 2600);
        }
      } catch (err) {
        if (!modal.isOpen()) return;
        bannerError = err?.message || '提交投票失败';
        renderBanner();
      } finally {
        isPicking = false;
        if (modal.isOpen()) {
          syncControlsState();
        }
      }
    }

    function renderLeaderboard() {
      leaderboardContent.textContent = '';

      if (leaderboardLoading) {
        const loading = document.createElement('div');
        loading.className = 'agent-modal-empty';
        loading.textContent = '正在加载 Elo 排行榜…';
        leaderboardContent.appendChild(loading);
        return;
      }

      if (leaderboardError) {
        const errBox = document.createElement('div');
        errBox.className = 'arena-slot-error-box';
        errBox.textContent = leaderboardError;
        leaderboardContent.appendChild(errBox);
        return;
      }

      const rankings = Array.isArray(leaderboardData?.models)
        ? leaderboardData.models
        : Array.isArray(leaderboardData?.leaderboard)
          ? leaderboardData.leaderboard
          : Array.isArray(leaderboardData?.ratings)
            ? leaderboardData.ratings
            : Array.isArray(leaderboardData?.entries)
              ? leaderboardData.entries
              : [];

      const history = Array.isArray(leaderboardData?.recentMatches)
        ? leaderboardData.recentMatches
        : Array.isArray(leaderboardData?.matches)
          ? leaderboardData.matches
          : Array.isArray(leaderboardData?.history)
            ? leaderboardData.history
            : [];

      const rankSectionTitle = document.createElement('div');
      rankSectionTitle.className = 'settings-section-title';
      rankSectionTitle.textContent = '模型 Elo 排名';
      leaderboardContent.appendChild(rankSectionTitle);

      if (!rankings.length) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = '暂无对战评分数据，请先在「双路实时对战」中完成并投票一次盲测。';
        leaderboardContent.appendChild(empty);
      } else {
        const list = document.createElement('div');
        list.className = 'arena-leaderboard-list';

        rankings.forEach((entry, index) => {
          const row = document.createElement('div');
          row.className = 'arena-leader-row';

          const rankEl = document.createElement('span');
          rankEl.className = `arena-leader-rank${index < 3 ? ' is-top' : ''}`;
          rankEl.textContent = `#${index + 1}`;

          const modelEl = document.createElement('span');
          modelEl.className = 'arena-leader-model';
          const modelName = String(entry.model || entry.name || entry.id || '未知模型');
          modelEl.textContent = modelName;
          modelEl.title = modelName;

          const eloVal = Math.round(Number(entry.elo ?? entry.rating ?? 1500));
          const eloEl = document.createElement('span');
          eloEl.className = 'arena-leader-elo';
          eloEl.textContent = `Elo ${Number.isFinite(eloVal) ? eloVal : 1500}`;

          const wins = Number(entry.wins ?? entry.win ?? 0) || 0;
          const losses = Number(entry.losses ?? entry.loss ?? 0) || 0;
          const ties = Number(entry.ties ?? entry.tie ?? entry.draws ?? 0) || 0;
          const total = Number(entry.matches ?? entry.total ?? wins + losses + ties) || 0;
          const winRate =
            entry.winRate != null && Number.isFinite(Number(entry.winRate))
              ? Number(entry.winRate) <= 1 && Number(entry.winRate) > 0 && total > 0 && wins / total <= 1
                ? Number(entry.winRate) * 100
                : Number(entry.winRate)
              : total > 0
                ? (wins / total) * 100
                : 0;
          const clampedPct = Math.max(0, Math.min(100, winRate));

          const recordEl = document.createElement('span');
          recordEl.className = 'arena-leader-record';
          recordEl.textContent = `${wins}胜 · ${losses}负 · ${ties}平`;

          const rateWrap = document.createElement('div');
          rateWrap.className = 'arena-winrate-wrap';

          const track = document.createElement('div');
          track.className = 'arena-winrate-track';

          const fill = document.createElement('div');
          fill.className = 'arena-winrate-fill';
          fill.style.width = `${clampedPct.toFixed(1)}%`;
          track.appendChild(fill);

          const pctEl = document.createElement('span');
          pctEl.className = 'arena-winrate-pct';
          pctEl.textContent = `${clampedPct.toFixed(1)}%`;

          rateWrap.append(track, pctEl);
          row.append(rankEl, modelEl, eloEl, recordEl, rateWrap);
          list.appendChild(row);
        });

        leaderboardContent.appendChild(list);
      }

      if (history.length > 0) {
        const histTitle = document.createElement('div');
        histTitle.className = 'settings-section-title';
        histTitle.style.marginTop = '4px';
        histTitle.textContent = '近期对战记录';
        leaderboardContent.appendChild(histTitle);

        const histList = document.createElement('div');
        histList.className = 'arena-history-list';

        for (const match of history.slice(0, 20)) {
          const item = document.createElement('div');
          item.className = 'arena-history-item';

          const head = document.createElement('div');
          head.className = 'arena-history-head';

          const modelA = String(match.modelA || match.slotA?.model || '模型 A');
          const modelB = String(match.modelB || match.slotB?.model || '模型 B');
          const modelsSpan = document.createElement('span');
          modelsSpan.className = 'arena-history-models';
          modelsSpan.textContent = `${modelA}  vs  ${modelB}`;

          const rightMeta = document.createElement('div');
          rightMeta.style.display = 'inline-flex';
          rightMeta.style.alignItems = 'center';
          rightMeta.style.gap = '6px';

          const outcomePill = document.createElement('span');
          outcomePill.className = 'agent-status-pill is-ok';
          outcomePill.textContent = formatVoteOutcome(match.winner ?? match.outcome ?? match.choice);

          const timeVal = match.createdAt ?? match.updatedAt ?? match.timestamp;
          if (timeVal) {
            const timeSpan = document.createElement('span');
            timeSpan.className = 'agent-modal-meta';
            const dt = new Date(timeVal);
            timeSpan.textContent = Number.isNaN(dt.getTime()) ? String(timeVal) : dt.toLocaleString();
            rightMeta.append(outcomePill, timeSpan);
          } else {
            rightMeta.appendChild(outcomePill);
          }

          head.append(modelsSpan, rightMeta);
          item.appendChild(head);

          if (match.prompt) {
            const promptEl = document.createElement('div');
            promptEl.className = 'arena-history-prompt';
            promptEl.textContent = String(match.prompt);
            item.appendChild(promptEl);
          }

          histList.appendChild(item);
        }

        leaderboardContent.appendChild(histList);
      }
    }

    async function loadLeaderboard() {
      leaderboardLoading = true;
      leaderboardError = null;
      refreshLeaderboardBtn.disabled = true;
      renderLeaderboard();

      try {
        const res = await api.getLeaderboard();
        if (!modal.isOpen()) return;
        leaderboardData = res || {};
      } catch (err) {
        if (!modal.isOpen()) return;
        leaderboardError = err?.message || '获取 Elo 排行榜失败';
      } finally {
        leaderboardLoading = false;
        refreshLeaderboardBtn.disabled = false;
        if (modal.isOpen()) {
          renderLeaderboard();
        }
      }
    }

    function switchTab(nextTab) {
      activeTab = nextTab === 'leaderboard' ? 'leaderboard' : 'arena';
      const isArena = activeTab === 'arena';

      arenaTabBtn.classList.toggle('is-active', isArena);
      arenaTabBtn.setAttribute('aria-selected', isArena ? 'true' : 'false');
      leaderboardTabBtn.classList.toggle('is-active', !isArena);
      leaderboardTabBtn.setAttribute('aria-selected', !isArena ? 'true' : 'false');

      arenaView.hidden = !isArena;
      leaderboardView.hidden = isArena;

      if (!isArena) {
        void loadLeaderboard();
      }
    }

    arenaTabBtn.addEventListener('click', () => switchTab('arena'));
    leaderboardTabBtn.addEventListener('click', () => switchTab('leaderboard'));
    configCard.addEventListener('submit', (e) => void handleStartBattle(e));
    stopBtn.addEventListener('click', () => abortStream());
    promptInput.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void handleStartBattle();
      }
    });

    renderSlotFull('A');
    renderSlotFull('B');
    syncControlsState();
    void loadModels();

    return modal;
  }

  return { openChatArenaModal };
}
