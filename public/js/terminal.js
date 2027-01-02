// Integrated bottom terminal drawer controller (strictly XSS-safe DOM rendering).
import {
  execTerminal,
  createTerminalSession,
  sendTerminalInput,
  killTerminalSession,
} from './api.js';
import { formatMs, getState, setState, showToast, subscribe } from './state.js';

const ANSI_FG_COLORS = Object.freeze({
  30: '#4e5563', 31: '#f47067', 32: '#57ab5a', 33: '#c69026',
  34: '#539bf5', 35: '#b083f0', 36: '#39c5cf', 37: '#cdd9e5',
  90: '#768390', 91: '#ff938a', 92: '#6bc46d', 93: '#daaa3f',
  94: '#6cb6ff', 95: '#dcbdfb', 96: '#56d4dd', 97: '#ffffff',
});

/**
 * Render ANSI SGR-colored text into a strictly XSS-safe DocumentFragment (zero innerHTML).
 * @param {string} input
 * @returns {DocumentFragment}
 */
export function renderAnsiToFragment(input) {
  const frag = document.createDocumentFragment();
  const raw = String(input ?? '').replace(/\r\n/g, '\n');
  const sgrRe = /\x1b\[([0-9;]*)m/g;
  let lastIndex = 0;
  let color = '';
  let bold = false;
  let dim = false;

  const pushText = (chunk) => {
    const cleaned = stripAnsi(chunk);
    if (!cleaned) return;
    if (!color && !bold && !dim) {
      frag.appendChild(document.createTextNode(cleaned));
      return;
    }
    const span = document.createElement('span');
    if (color) span.style.color = color;
    if (bold) span.style.fontWeight = '600';
    if (dim) span.style.opacity = '0.72';
    span.textContent = cleaned;
    frag.appendChild(span);
  };

  let match;
  while ((match = sgrRe.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      pushText(raw.slice(lastIndex, match.index));
    }
    const codes = (match[1] || '0').split(';').map((c) => Number(c) || 0);
    for (const code of codes) {
      if (code === 0) { color = ''; bold = false; dim = false; }
      else if (code === 1) bold = true;
      else if (code === 2) dim = true;
      else if (code === 22) { bold = false; dim = false; }
      else if (code === 39) color = '';
      else if (ANSI_FG_COLORS[code]) color = ANSI_FG_COLORS[code];
    }
    lastIndex = sgrRe.lastIndex;
  }
  if (lastIndex < raw.length) {
    pushText(raw.slice(lastIndex));
  }
  return frag;
}

const HISTORY_STORAGE_KEY = 'js-agent-terminal-history';
const MAX_HISTORY_ITEMS = 50;
const MAX_DOM_ENTRIES = 100;
const MAX_STORE_LOGS = 100;

/**
 * Strip ANSI/VT escape sequences and unsafe control characters while preserving
 * printable text, tabs, and newlines.
 * @param {unknown} input
 * @returns {string}
 */
export function stripAnsi(input) {
  let text = String(input ?? '');
  // Normalize CRLF first, then collapse carriage-return overwrites per line.
  text = text.replace(/\r\n/g, '\n');
  // OSC sequences: ESC ] ... BEL or ST
  text = text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  // DCS / SOS / PM / APC sequences: ESC P/X/^/_ ... ST
  text = text.replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|$)/g, '');
  // CSI sequences: ESC [ ... final byte
  text = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  // Single-character ESC sequences
  text = text.replace(/\x1b[@-Z\\-_]/g, '');
  // Drop remaining non-printable control chars (keep \n and \t and \r temporarily)
  text = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  // For lines containing bare \r (progress bars), keep the last overwritten segment.
  if (text.includes('\r')) {
    text = text
      .split('\n')
      .map((line) => {
        if (!line.includes('\r')) return line;
        const parts = line.split('\r');
        for (let i = parts.length - 1; i >= 0; i -= 1) {
          if (parts[i].length > 0) return parts[i];
        }
        return '';
      })
      .join('\n');
  }
  return text;
}

function loadHistory() {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => typeof item === 'string' && item.trim().length > 0)
      .slice(-MAX_HISTORY_ITEMS);
  } catch {
    return [];
  }
}

function saveHistory(items) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(items.slice(-MAX_HISTORY_ITEMS)));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

/**
 * Initialize the bottom terminal drawer.
 * @param {{ onAskQ?: (payload: { command: string, exitCode: number | null, stdout: string, stderr: string, cwd: string, autoSend?: boolean }) => void }} [options]
 * @returns {{ toggle: () => boolean, open: () => void, close: () => void, runCommand: (command: string, opts?: { cwdRel?: string }) => Promise<any> }}
 */
export function initTerminal({ onAskQ } = {}) {
  const drawer = document.getElementById('terminal-drawer');
  const gutterBottom = document.getElementById('gutter-bottom');
  const toggleBtn = document.getElementById('toggle-terminal');
  const closeBtn = document.getElementById('close-terminal');
  const clearBtn = document.getElementById('terminal-clear');
  const abortBtn = document.getElementById('terminal-abort');
  const cwdBadgeEl = document.getElementById('terminal-cwd-badge');
  const outputEl = document.getElementById('terminal-output');
  const formEl = document.getElementById('terminal-form');
  const inputEl = document.getElementById('terminal-input');
  const presetButtons = drawer
    ? Array.from(drawer.querySelectorAll('.terminal-preset-btn[data-cmd]'))
    : [];

  let history = loadHistory();
  let historyCursor = -1; // -1 means editing current draft
  let historyDraft = '';
  let activeController = null;
  let running = false;
  let lastWorkspaceRoot = String(getState('health')?.workspaceRoot || '').trim();

  function formatWorkspaceBaseName(root) {
    const clean = String(root || '').trim().replace(/[\\/]+$/, '');
    if (!clean) return '';
    const parts = clean.split(/[\\/]/);
    return parts[parts.length - 1] || clean;
  }

  function updateTerminalWorkspaceBadge(health) {
    if (!cwdBadgeEl) return;
    const root = String(health?.workspaceRoot || '').trim();
    const wsName = String(health?.activeWorkspaceName || '').trim() || formatWorkspaceBaseName(root);
    if (!wsName && !root) {
      cwdBadgeEl.hidden = true;
      cwdBadgeEl.textContent = '';
      cwdBadgeEl.title = '';
      return;
    }
    cwdBadgeEl.hidden = false;
    cwdBadgeEl.textContent = wsName || root;
    cwdBadgeEl.title = root ? `当前终端工作目录：${root}` : wsName;
  }

  function appendWorkspaceDivider(health) {
    if (!outputEl) return;
    const hasEntries = Array.from(outputEl.children).some(
      (child) => child.getAttribute('data-term-welcome') !== '1'
    );
    if (!hasEntries) return;
    const root = String(health?.workspaceRoot || '').trim();
    const wsName = String(health?.activeWorkspaceName || '').trim() || formatWorkspaceBaseName(root);
    const label = root && wsName && wsName !== root ? `${wsName} (${root})` : (root || wsName);
    if (!label) return;
    const note = running
      ? `── 工作目录已切换至：${label}（当前运行中的命令将在原目录结束后生效）──`
      : `── 工作目录已切换至：${label} ──`;
    const divider = createEl('div', 'term-meta term-ws-divider', note);
    outputEl.appendChild(divider);
    trimDomEntries();
    scrollToBottom();
  }

  function scrollToBottom() {
    if (!outputEl) return;
    outputEl.scrollTop = outputEl.scrollHeight;
  }

  function renderWelcomeIfEmpty() {
    if (!outputEl || outputEl.children.length > 0) return;
    const hint = createEl(
      'div',
      'term-meta',
      '集成终端已就绪 · 支持 ↑/↓ 历史记录 · 点击上方快捷命令或输入 clear 清屏'
    );
    hint.setAttribute('data-term-welcome', '1');
    outputEl.appendChild(hint);
  }

  function clearWelcome() {
    if (!outputEl) return;
    const welcome = outputEl.querySelector('[data-term-welcome="1"]');
    if (welcome) welcome.remove();
  }

  function trimDomEntries() {
    if (!outputEl) return;
    while (outputEl.children.length > MAX_DOM_ENTRIES) {
      outputEl.firstElementChild?.remove();
    }
  }

  function applyOpenState(isOpen, shouldFocus = false) {
    if (drawer) drawer.hidden = !isOpen;
    if (gutterBottom) gutterBottom.hidden = !isOpen;
    if (toggleBtn) {
      toggleBtn.classList.toggle('is-active', Boolean(isOpen));
      toggleBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    }
    if (isOpen) {
      renderWelcomeIfEmpty();
      scrollToBottom();
      if (shouldFocus && inputEl) {
        requestAnimationFrame(() => {
          inputEl.focus();
        });
      }
    }
  }

  function setRunningState(isRunning) {
    running = isRunning;
    setState({ terminalRunning: isRunning });
    if (abortBtn) abortBtn.hidden = !isRunning;
    if (inputEl) {
      inputEl.setAttribute('aria-busy', isRunning ? 'true' : 'false');
    }
    for (const btn of presetButtons) {
      btn.disabled = isRunning;
    }
  }

  function pushHistory(command) {
    const clean = command.trim();
    if (!clean) return;
    if (history[history.length - 1] !== clean) {
      history.push(clean);
      if (history.length > MAX_HISTORY_ITEMS) {
        history = history.slice(-MAX_HISTORY_ITEMS);
      }
      saveHistory(history);
    }
    historyCursor = -1;
    historyDraft = '';
  }

  function appendLogToStore(entry) {
    const current = getState('terminalLogs') || [];
    const next = [...current.slice(-(MAX_STORE_LOGS - 1)), entry];
    setState({ terminalLogs: next });
  }

  function clearOutput() {
    if (outputEl) {
      outputEl.textContent = '';
    }
    setState({ terminalLogs: [] });
    if (liveSessionId && outputEl) {
      const banner = createEl('div', 'term-meta term-ws-divider', '── 终端已清屏（常驻会话仍在线）──');
      liveOutputPre = createEl('div', 'term-stdout term-live-stream');
      outputEl.append(banner, liveOutputPre);
      scrollToBottom();
      return;
    }
    renderWelcomeIfEmpty();
  }

  function open() {
    const wasOpen = Boolean(getState('terminalOpen'));
    setState({ terminalOpen: true });
    applyOpenState(true, true);
    if (wasOpen && inputEl) {
      inputEl.focus();
    }
  }

  function close() {
    setState({ terminalOpen: false });
    applyOpenState(false, false);
  }

  function toggle() {
    const next = !getState('terminalOpen');
    setState({ terminalOpen: next });
    applyOpenState(next, next);
    return next;
  }

  function createRunningEntry(command) {
    clearWelcome();
    const entry = createEl('div', 'term-entry terminal-entry is-running');

    const header = createEl('div', 'term-header terminal-entry-header');
    const cmdLine = createEl('div', 'term-cmd terminal-entry-cmd', `> ${command}`);
    header.appendChild(cmdLine);

    const body = createEl('div', 'term-body');
    const pendingLine = createEl('div', 'term-meta', '正在执行命令…');
    body.appendChild(pendingLine);

    const meta = createEl('div', 'term-meta');
    entry.append(header, body, meta);
    if (outputEl) {
      outputEl.appendChild(entry);
      trimDomEntries();
      scrollToBottom();
    }

    return { entry, header, cmdLine, meta, body };
  }

  function finalizeEntry(refs, result, elapsedMs) {
    const { entry, header, meta, body } = refs;
    body.textContent = '';
    meta.textContent = '';

    const stdout = stripAnsi(result.stdout || '');
    const stderr = stripAnsi(result.stderr || '');
    const durationText = formatMs(result.durationMs ?? elapsedMs) || '0ms';
    const exitCode = result.exitCode;
    const aborted = Boolean(result.aborted);
    const timedOut = Boolean(result.timedOut);

    entry.classList.remove('is-running', 'is-ok', 'is-error', 'is-aborted');

    let statusText = '';
    let statusClass = '';
    if (aborted) {
      entry.classList.add('is-aborted');
      statusText = '已中止';
      statusClass = 'term-exit-err';
    } else if (timedOut) {
      entry.classList.add('is-error');
      statusText = '超时';
      statusClass = 'term-exit-err';
    } else if (exitCode === 0) {
      entry.classList.add('is-ok');
      statusText = 'exit 0';
      statusClass = 'term-exit-ok';
    } else {
      entry.classList.add('is-error');
      statusText = exitCode !== null && exitCode !== undefined ? `exit ${exitCode}` : '错误';
      statusClass = 'term-exit-err';
    }

    if (result.cwd) {
      header.appendChild(createEl('span', 'term-meta', `  [${result.cwd}]`));
    }

    if (stdout) {
      const outEl = createEl('div', 'term-stdout');
      outEl.appendChild(renderAnsiToFragment(result.stdout || ''));
      body.appendChild(outEl);
    }
    if (stderr) {
      const errEl = createEl('div', 'term-stderr');
      errEl.appendChild(renderAnsiToFragment(result.stderr || ''));
      body.appendChild(errEl);
    }
    if (!stdout && !stderr && !aborted) {
      body.appendChild(createEl('div', 'term-meta', '(无输出)'));
    }

    meta.appendChild(createEl('span', statusClass, statusText));
    meta.appendChild(document.createTextNode(` · ${durationText}`));

    if (typeof onAskQ === 'function' && !aborted && (timedOut || (exitCode !== null && exitCode !== 0))) {
      const diagBtn = createEl('button', 'term-diagnose-btn', '让 Q 诊断');
      diagBtn.type = 'button';
      diagBtn.title = '把此报错发送到对话输入框让 Q 排查（Shift+点击立即发送）';
      diagBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        onAskQ({
          command: result.command || '',
          exitCode: timedOut ? 124 : exitCode,
          stdout: stripAnsi(result.stdout || ''),
          stderr: stripAnsi(result.stderr || ''),
          cwd: result.cwd || '',
          autoSend: Boolean(ev.shiftKey),
        });
      });
      meta.appendChild(diagBtn);
    }

    scrollToBottom();
  }

  async function runCommand(rawCommand, opts = {}) {
    const command = String(rawCommand ?? '').trim();
    if (!command) return null;

    if (!getState('terminalOpen')) {
      open();
    }

    if (/^(clear|cls)$/i.test(command)) {
      pushHistory(command);
      clearOutput();
      return { command, exitCode: 0, stdout: '', stderr: '', durationMs: 0, cleared: true };
    }

    if (running) {
      showToast('已有命令正在执行，请先中止或等待完成', 'warning');
      abortBtn?.focus();
      return null;
    }

    pushHistory(command);

    const refs = createRunningEntry(command);
    const controller = new AbortController();
    activeController = controller;
    setRunningState(true);

    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let elapsedTimer = null;
    refs.meta.textContent = '运行中 · 0ms';

    elapsedTimer = setInterval(() => {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      refs.meta.textContent = `运行中 · ${formatMs(now - startedAt) || '0ms'}`;
    }, 200);

    try {
      const data = await execTerminal(command, {
        cwdRel: opts.cwdRel || '',
        signal: controller.signal,
        timeoutMs: opts.timeoutMs,
      });

      const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
      const normalized = {
        command: data?.command || command,
        cwd: data?.cwd || '',
        exitCode: data?.exitCode ?? (data?.aborted ? null : 0),
        stdout: data?.stdout || '',
        stderr: data?.stderr || '',
        durationMs: data?.durationMs ?? Math.round(elapsedMs),
        timedOut: Boolean(data?.timedOut),
        aborted: Boolean(data?.aborted),
      };

      finalizeEntry(refs, normalized, elapsedMs);
      appendLogToStore({
        command: normalized.command,
        exitCode: normalized.exitCode,
        durationMs: normalized.durationMs,
        aborted: normalized.aborted,
        timedOut: normalized.timedOut,
        ts: Date.now(),
      });
      return normalized;
    } catch (error) {
      const elapsedMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
      const isAbort = error?.name === 'AbortError' || controller.signal.aborted;
      const failed = {
        command,
        cwd: '',
        exitCode: isAbort ? null : 1,
        stdout: '',
        stderr: isAbort ? '' : error?.message || '命令执行失败',
        durationMs: Math.round(elapsedMs),
        timedOut: false,
        aborted: isAbort,
      };
      finalizeEntry(refs, failed, elapsedMs);
      appendLogToStore({
        command: failed.command,
        exitCode: failed.exitCode,
        durationMs: failed.durationMs,
        aborted: failed.aborted,
        timedOut: false,
        ts: Date.now(),
      });
      if (!isAbort) {
        showToast(`终端命令执行失败: ${failed.stderr}`, 'error');
      }
      return failed;
    } finally {
      if (elapsedTimer) clearInterval(elapsedTimer);
      if (activeController === controller) {
        activeController = null;
      }
      setRunningState(false);
    }
  }

  function abortActiveCommand() {
    if (activeController && !activeController.signal.aborted) {
      activeController.abort();
      showToast('已发送中止信号', 'info', 1800);
    }
  }

  // --- Event wiring ---

  closeBtn?.addEventListener('click', () => close());
  clearBtn?.addEventListener('click', () => clearOutput());
  abortBtn?.addEventListener('click', () => abortActiveCommand());

  for (const btn of presetButtons) {
    btn.addEventListener('click', () => {
      const cmd = btn.getAttribute('data-cmd') || '';
      if (!cmd) return;
      if (liveSessionId) {
        if (!getState('terminalOpen')) open();
        pushHistory(cmd);
        sendTerminalInput(liveSessionId, `${cmd}\n`).catch((err) => {
          showToast(`发送终端输入失败：${err?.message || '未知错误'}`, 'error');
        });
        return;
      }
      runCommand(cmd);
    });
  }

  // Live persistent shell / optional PTY streaming mode
  const MAX_LIVE_CHUNKS = 800;
  let liveSessionId = null;
  let liveEventSource = null;
  let liveOutputPre = null;
  let liveConnecting = false;
  const actionsWrap = drawer?.querySelector('.terminal-actions');
  let liveToggleBtn = null;

  const trimLiveOutput = () => {
    if (!liveOutputPre) return;
    while (liveOutputPre.childNodes.length > MAX_LIVE_CHUNKS) {
      liveOutputPre.firstChild?.remove();
    }
  };

  const stopLiveSession = async (quiet = false) => {
    if (liveEventSource) {
      try { liveEventSource.close(); } catch {}
      liveEventSource = null;
    }
    const oldId = liveSessionId;
    liveSessionId = null;
    liveOutputPre = null;
    liveConnecting = false;
    if (liveToggleBtn) {
      liveToggleBtn.disabled = false;
      liveToggleBtn.classList.remove('is-active');
      liveToggleBtn.textContent = '常驻 Shell';
    }
    if (oldId) {
      await killTerminalSession(oldId).catch(() => {});
      if (!quiet) showToast('已关闭常驻终端会话', 'info', 1600);
    }
  };

  const startLiveSession = async () => {
    if (liveConnecting || liveSessionId) return;
    liveConnecting = true;
    if (liveToggleBtn) {
      liveToggleBtn.disabled = true;
      liveToggleBtn.textContent = '连接中…';
    }
    try {
      const res = await createTerminalSession({ cols: 100, rows: 28 });
      const sess = res?.session;
      if (!sess?.sessionId) throw new Error('未能创建终端会话');
      liveSessionId = sess.sessionId;
      clearWelcome();
      const banner = createEl(
        'div',
        'term-meta term-ws-divider',
        `── 常驻终端已连接（${sess.isPty ? 'PTY' : '交互 Shell'} · ${sess.shell}）──`
      );
      liveOutputPre = createEl('div', 'term-stdout term-live-stream');
      outputEl?.append(banner, liveOutputPre);
      scrollToBottom();
      if (liveToggleBtn) {
        liveToggleBtn.disabled = false;
        liveToggleBtn.classList.add('is-active');
        liveToggleBtn.textContent = sess.isPty ? 'PTY 在线' : 'Shell 在线';
      }
      if (typeof EventSource === 'function') {
        const es = new EventSource(`/api/terminal/sessions/${encodeURIComponent(liveSessionId)}/stream`);
        liveEventSource = es;
        es.onmessage = (ev) => {
          try {
            const payload = JSON.parse(ev.data);
            if (payload.type === 'ready' && payload.buffer && liveOutputPre) {
              liveOutputPre.appendChild(renderAnsiToFragment(payload.buffer));
              trimLiveOutput();
              scrollToBottom();
            } else if (payload.type === 'data' && payload.data && liveOutputPre) {
              liveOutputPre.appendChild(renderAnsiToFragment(payload.data));
              trimLiveOutput();
              scrollToBottom();
            } else if (payload.type === 'exit') {
              outputEl?.appendChild(createEl('div', 'term-meta', `── 会话已退出 (code ${payload.exitCode ?? 0}) ──`));
              scrollToBottom();
              void stopLiveSession(true);
            }
          } catch {}
        };
        es.onerror = () => {
          if (liveEventSource !== es) return;
          if (es.readyState === EventSource.CLOSED) {
            outputEl?.appendChild(createEl('div', 'term-meta', '── 常驻终端流已断开 ──'));
            scrollToBottom();
            void stopLiveSession(true);
          }
        };
      }
      showToast(`已启动常驻终端（${sess.isPty ? 'PTY' : '交互 Shell'}）`, 'success', 1800);
    } catch (err) {
      showToast(`启动常驻终端失败：${err?.message || '未知错误'}`, 'error');
      await stopLiveSession(true);
    } finally {
      liveConnecting = false;
      if (liveToggleBtn) liveToggleBtn.disabled = false;
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', () => {
      if (liveEventSource) {
        try { liveEventSource.close(); } catch {}
      }
    });
  }

  if (actionsWrap) {
    liveToggleBtn = createEl('button', 'ghost-button small-button', '常驻 Shell');
    liveToggleBtn.type = 'button';
    liveToggleBtn.title = '切换持久化流式终端（保留 cd 与环境变量，支持 ANSI 色彩）';
    liveToggleBtn.addEventListener('click', () => {
      if (liveSessionId) void stopLiveSession(false);
      else void startLiveSession();
    });
    actionsWrap.prepend(liveToggleBtn);
  }

  formEl?.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!inputEl) return;
    const cmd = inputEl.value.trim();
    if (!cmd) return;
    if (liveSessionId) {
      pushHistory(cmd);
      inputEl.value = '';
      if (/^(clear|cls)$/i.test(cmd)) {
        clearOutput();
        return;
      }
      sendTerminalInput(liveSessionId, `${cmd}\n`).catch((err) => {
        showToast(`发送终端输入失败：${err?.message || '未知错误'}`, 'error');
      });
      return;
    }
    if (!running) {
      inputEl.value = '';
    }
    runCommand(cmd);
  });

  inputEl?.addEventListener('keydown', (event) => {
    if (event.isComposing) return;

    if (event.key === 'ArrowUp') {
      if (!history.length) return;
      event.preventDefault();
      if (historyCursor === -1) {
        historyDraft = inputEl.value;
        historyCursor = history.length - 1;
      } else if (historyCursor > 0) {
        historyCursor -= 1;
      }
      inputEl.value = history[historyCursor] || '';
      const len = inputEl.value.length;
      inputEl.setSelectionRange(len, len);
      return;
    }

    if (event.key === 'ArrowDown') {
      if (historyCursor === -1) return;
      event.preventDefault();
      if (historyCursor < history.length - 1) {
        historyCursor += 1;
        inputEl.value = history[historyCursor] || '';
      } else {
        historyCursor = -1;
        inputEl.value = historyDraft;
        historyDraft = '';
      }
      const len = inputEl.value.length;
      inputEl.setSelectionRange(len, len);
      return;
    }

    if (event.key === 'c' && event.ctrlKey && !event.shiftKey && !event.metaKey) {
      if (window.getSelection()?.toString() === '') {
        if (liveSessionId) {
          event.preventDefault();
          sendTerminalInput(liveSessionId, '\x03').catch(() => {});
          showToast('已向常驻终端发送 Ctrl+C', 'info', 1400);
        } else if (running) {
          event.preventDefault();
          abortActiveCommand();
        }
      }
      return;
    }

    if (event.key === 'l' && event.ctrlKey && !event.shiftKey && !event.metaKey) {
      event.preventDefault();
      clearOutput();
    }
  });

  // Sync visibility reactively with store changes initiated elsewhere (e.g. main.js, palette).
  subscribe('terminalOpen', (isOpen) => {
    applyOpenState(Boolean(isOpen), Boolean(isOpen));
  });

  subscribe('health', (health) => {
    updateTerminalWorkspaceBadge(health);
    const nextRoot = String(health?.workspaceRoot || '').trim();
    if (nextRoot && lastWorkspaceRoot && nextRoot.toLowerCase() !== lastWorkspaceRoot.toLowerCase()) {
      lastWorkspaceRoot = nextRoot;
      appendWorkspaceDivider(health);
    } else if (nextRoot && !lastWorkspaceRoot) {
      lastWorkspaceRoot = nextRoot;
    }
  });

  // Initial DOM sync.
  updateTerminalWorkspaceBadge(getState('health'));
  applyOpenState(Boolean(getState('terminalOpen')), false);
  renderWelcomeIfEmpty();

  return { toggle, open, close, runCommand };
}
