// Lightweight zero-dependency pub/sub state store and shared formatting helpers.

const SESSION_STORAGE_KEY = 'js-agent-session-id';
const THEME_STORAGE_KEY = 'js-agent-theme';

function readStorage(key) {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or restricted context errors.
  }
}

function createInitialSessionId() {
  const saved = readStorage(SESSION_STORAGE_KEY);
  if (saved) return saved;
  const generated =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `session-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  writeStorage(SESSION_STORAGE_KEY, generated);
  return generated;
}

function createInitialTheme() {
  return readStorage(THEME_STORAGE_KEY) === 'light' ? 'light' : 'dark';
}

function buildDefaultState() {
  return {
    theme: createInitialTheme(),
    activeView: 'sessions',
    leftOpen: true,
    rightOpen: false,
    rightTab: 'stats',
    terminalOpen: false,
    sessionId: createInitialSessionId(),
    sessionTitle: '新对话',
    sessionMode: 'chat',
    sessionWorkspaceId: null,
    sessionWorkspaceName: '',
    sessionFilterMode: 'all',
    leafId: null,
    sessions: [],
    history: [],
    health: null,
    workspaces: [],
    workspacesMeta: null,
    thinkingLevel: 'off',
    availableModels: [],
    tools: [],
    enabledPacks: [],
    git: null,
    skills: [],
    contextFiles: [],
    tree: null,
    stats: null,
    liveContext: null,
    previewFile: null,
    diffData: null,
    isStreaming: false,
    queueCounts: { steering: 0, followUp: 0 },
    terminalRunning: false,
    terminalLogs: [],
    paletteOpen: false,
    settingsOpen: false,
    cdpStatus: null,
    toasts: [],
  };
}

/**
 * Create a lightweight pub/sub store.
 * @param {Record<string, any>} [initialState]
 */
export function createStore(initialState = buildDefaultState()) {
  let state = { ...initialState };
  /** @type {Set<{ mode: 'all'|'key'|'keys'|'selector', key?: string, keys?: Set<string>, selector?: (s: any) => any, lastValue?: any, listener: Function }>} */
  const subscribers = new Set();

  function getState(key) {
    if (typeof key === 'string') return state[key];
    return state;
  }

  function setState(patchOrUpdater) {
    const patch =
      typeof patchOrUpdater === 'function' ? patchOrUpdater(state) : patchOrUpdater;
    if (!patch || typeof patch !== 'object') return state;

    const prevState = state;
    const changedKeys = [];
    let nextState = null;

    for (const key of Object.keys(patch)) {
      if (!Object.is(prevState[key], patch[key])) {
        if (!nextState) nextState = { ...prevState };
        nextState[key] = patch[key];
        changedKeys.push(key);
      }
    }

    if (!changedKeys.length) return prevState;
    state = nextState;

    const changedSet = new Set(changedKeys);
    for (const entry of Array.from(subscribers)) {
      if (!subscribers.has(entry)) continue;
      if (entry.mode === 'all') {
        entry.listener(state, changedKeys, prevState);
      } else if (entry.mode === 'key') {
        if (changedSet.has(entry.key)) {
          entry.listener(state[entry.key], prevState[entry.key], state);
        }
      } else if (entry.mode === 'keys') {
        let hit = false;
        for (const k of entry.keys) {
          if (changedSet.has(k)) {
            hit = true;
            break;
          }
        }
        if (hit) {
          entry.listener(state, changedKeys, prevState);
        }
      } else if (entry.mode === 'selector') {
        const nextVal = entry.selector(state);
        if (!Object.is(entry.lastValue, nextVal)) {
          const prevVal = entry.lastValue;
          entry.lastValue = nextVal;
          entry.listener(nextVal, prevVal, state);
        }
      }
    }

    return state;
  }

  /**
   * Subscribe to store updates.
   * Supports:
   * - subscribe(listener)
   * - subscribe('key', listener)
   * - subscribe(['key1', 'key2'], listener)
   * - subscribe(selectorFn, listener)
   */
  function subscribe(keyOrFn, listener) {
    let entry;
    if (typeof keyOrFn === 'function' && typeof listener !== 'function') {
      entry = { mode: 'all', listener: keyOrFn };
    } else if (typeof keyOrFn === 'string' && typeof listener === 'function') {
      entry = { mode: 'key', key: keyOrFn, listener };
    } else if (Array.isArray(keyOrFn) && typeof listener === 'function') {
      entry = { mode: 'keys', keys: new Set(keyOrFn), listener };
    } else if (typeof keyOrFn === 'function' && typeof listener === 'function') {
      entry = {
        mode: 'selector',
        selector: keyOrFn,
        lastValue: keyOrFn(state),
        listener,
      };
    } else {
      throw new TypeError('subscribe expects (listener) or (key|keys|selector, listener)');
    }

    subscribers.add(entry);
    return () => {
      subscribers.delete(entry);
    };
  }

  function reset(nextInitial = buildDefaultState()) {
    setState(nextInitial);
  }

  return { getState, setState, subscribe, reset };
}

export const store = createStore();

export const getState = store.getState;
export const setState = store.setState;
export const subscribe = store.subscribe;

// --- Toast Notifications ---

let toastSeq = 0;
const toastTimers = new Map();

function syncToastDom(toasts) {
  if (typeof document === 'undefined') return;
  const container = document.getElementById('toast-container');
  if (!container) return;

  const activeIds = new Set(toasts.map((t) => String(t.id)));
  for (const child of Array.from(container.children)) {
    const childId = child.getAttribute('data-toast-id');
    if (!activeIds.has(childId)) {
      child.remove();
    }
  }

  for (const toast of toasts) {
    const idStr = String(toast.id);
    if (container.querySelector(`[data-toast-id="${idStr}"]`)) continue;
    const el = document.createElement('div');
    const safeType = ['info', 'success', 'warning', 'error'].includes(toast.type)
      ? toast.type
      : 'info';
    el.className = `toast toast-${safeType}`;
    el.setAttribute('data-toast-id', idStr);
    el.setAttribute('role', safeType === 'error' ? 'alert' : 'status');

    const text = document.createElement('span');
    text.className = 'toast-message';
    text.textContent = toast.message;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', '关闭提示');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => dismissToast(toast.id));

    el.append(text, closeBtn);
    container.appendChild(el);
  }
}

export function dismissToast(id) {
  const timer = toastTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    toastTimers.delete(id);
  }
  const current = store.getState('toasts') || [];
  const next = current.filter((t) => t.id !== id);
  if (next.length !== current.length) {
    store.setState({ toasts: next });
    syncToastDom(next);
  }
}

export function showToast(message, type = 'info', durationMs = 2800) {
  const text = String(message ?? '').trim();
  if (!text) return null;

  const id = ++toastSeq;
  const toast = { id, message: text, type, durationMs, createdAt: Date.now() };
  const current = store.getState('toasts') || [];
  const next = [...current.slice(-4), toast];
  store.setState({ toasts: next });
  syncToastDom(next);

  if (Number.isFinite(durationMs) && durationMs > 0) {
    const timer = setTimeout(() => dismissToast(id), durationMs);
    if (typeof timer.unref === 'function') timer.unref();
    toastTimers.set(id, timer);
  }

  return id;
}

// --- Shared Formatting & Escaping Helpers ---

const HTML_ENTITIES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (ch) => HTML_ENTITIES[ch]);
}

export function formatMs(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return null;
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(value >= 10000 ? 1 : 2)}s`;
}

export function formatNum(n) {
  const value = Number(n);
  if (!Number.isFinite(value)) return '0';
  return Math.round(value).toLocaleString('en-US');
}

function formatPct(pct) {
  const value = Number(pct);
  if (!Number.isFinite(value)) return '0%';
  if (value === 0 || value === 100) return `${value}%`;
  return `${value.toFixed(1)}%`;
}

/**
 * Compute cache telemetry details and display label.
 * @returns {{ label: string, className: string, rate: number|null, readTokens: number, writeTokens: number, isHit: boolean }}
 */
export function getCacheBadgeMeta(metrics, usage, cacheHit) {
  const m = metrics && typeof metrics === 'object' ? metrics : {};
  const u = usage && typeof usage === 'object' ? usage : {};

  const promptTokens = m.promptTokens ?? u.promptTokens ?? null;
  const cachedTokens = m.cachedTokens ?? u.cachedTokens ?? null;
  const cacheReadTokens = m.cacheReadTokens ?? u.cacheReadTokens ?? null;
  const cacheCreationTokens = m.cacheCreationTokens ?? u.cacheCreationTokens ?? null;

  const isAppHit = Boolean(cacheHit ?? m.cacheHit);
  const readRaw = cachedTokens ?? cacheReadTokens ?? null;
  const readTokens = readRaw !== null && Number.isFinite(Number(readRaw)) ? Number(readRaw) : 0;
  const writeTokens =
    cacheCreationTokens !== null && Number.isFinite(Number(cacheCreationTokens))
      ? Number(cacheCreationTokens)
      : 0;

  let rate = Number.isFinite(m.cacheRate) ? m.cacheRate : null;
  if (isAppHit) {
    rate = 100;
  } else if (
    rate === null &&
    Number(promptTokens) > 0 &&
    readRaw !== null &&
    Number.isFinite(Number(readRaw))
  ) {
    rate = Math.min(100, Number(((Number(readRaw) / Number(promptTokens)) * 100).toFixed(1)));
  }

  if (isAppHit) {
    return {
      label: '缓存 100% (应用缓存命中)',
      className: 'is-cache-hit',
      rate: 100,
      readTokens,
      writeTokens,
      isHit: true,
    };
  }

  if (Number.isFinite(rate)) {
    const pctText = formatPct(rate);
    if (rate > 0) {
      const label =
        readTokens > 0
          ? `缓存 ${pctText} (${formatNum(readTokens)} tok)`
          : `缓存 ${pctText}`;
      return {
        label,
        className: 'is-cache-hit',
        rate,
        readTokens,
        writeTokens,
        isHit: true,
      };
    }
    if (writeTokens > 0) {
      return {
        label: `缓存 0% · 写入 ${formatNum(writeTokens)} tok`,
        className: 'is-cache-write',
        rate: 0,
        readTokens,
        writeTokens,
        isHit: false,
      };
    }
    return {
      label: '缓存 0%',
      className: '',
      rate: 0,
      readTokens,
      writeTokens,
      isHit: false,
    };
  }

  if (readTokens > 0) {
    return {
      label: `缓存命中 ${formatNum(readTokens)} tok`,
      className: 'is-cache-hit',
      rate: null,
      readTokens,
      writeTokens,
      isHit: true,
    };
  }

  if (writeTokens > 0) {
    return {
      label: `缓存 0% · 写入 ${formatNum(writeTokens)} tok`,
      className: 'is-cache-write',
      rate: 0,
      readTokens,
      writeTokens,
      isHit: false,
    };
  }

  return {
    label: '缓存 0%',
    className: '',
    rate: null,
    readTokens: 0,
    writeTokens: 0,
    isHit: false,
  };
}

export function formatCacheLabel(metrics, usage, cacheHit) {
  return getCacheBadgeMeta(metrics, usage, cacheHit).label;
}

/**
 * Extract single-round active context token count from message/turn metrics or usage.
 * Prefers `contextTokens` and `lastPromptTokens` so multi-round cumulative sums never inflate the meter.
 * @param {any} metrics
 * @param {any} usage
 * @param {{ allowCumulativeFallback?: boolean }} [options]
 * @returns {number}
 */
export function extractContextTokensFromMetrics(metrics, usage, { allowCumulativeFallback = false } = {}) {
  const m = metrics && typeof metrics === 'object' ? metrics : {};
  const u = usage && typeof usage === 'object' ? usage : {};
  const contextTok = Number(m.contextTokens ?? u.contextTokens ?? u.context_tokens);
  if (Number.isFinite(contextTok) && contextTok > 0) return Math.round(contextTok);
  const lastPromptTok = Number(m.lastPromptTokens ?? u.lastPromptTokens ?? u.last_prompt_tokens);
  if (Number.isFinite(lastPromptTok) && lastPromptTok > 0) return Math.round(lastPromptTok);
  if (allowCumulativeFallback) {
    const promptTok = Number(m.promptTokens ?? u.prompt_tokens ?? u.promptTokens ?? 0);
    const completionTok = Number(m.completionTokens ?? u.completion_tokens ?? u.completionTokens ?? 0);
    const combined = (Number.isFinite(promptTok) ? promptTok : 0) + (Number.isFinite(completionTok) ? completionTok : 0);
    if (combined > 0) return Math.round(combined);
    const totalTok = Number(m.totalTokens ?? u.total_tokens ?? u.totalTokens ?? 0);
    if (Number.isFinite(totalTok) && totalTok > 0) return Math.round(totalTok);
  }
  return 0;
}
