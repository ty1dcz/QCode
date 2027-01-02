// Self-contained interactive HTML5 Session Movie Replay Player exporter.
// Zero external dependencies; strictly escapes embedded JSON and uses safe DOM APIs.

const HTML_ESCAPE_MAP = Object.freeze({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
});

const MAX_TITLE_LEN = 160;
const MAX_ID_LEN = 120;
const MAX_TEXT_LEN = 16000;
const MAX_THINKING_LEN = 12000;
const MAX_TOOL_ARGS_LEN = 4000;
const MAX_TOOL_RESULT_LEN = 6000;
const MAX_TOOL_CALLS_PER_FRAME = 32;

/**
 * Strictly escape text for safe HTML interpolation.
 * @param {unknown} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

/**
 * Serialize data to JSON safe for inline HTML `<script>` embedding.
 * Escapes `<`, `>`, `&`, U+2028, and U+2029 so `</script>` injection is impossible.
 * @param {unknown} value
 * @returns {string}
 */
function serializeJsonForHtml(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Clamp a string to a safe maximum length with a truncation marker.
 * @param {unknown} value
 * @param {number} maxLen
 * @returns {string}
 */
function clampString(value, maxLen) {
  const str = String(value ?? '');
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen)}\n… [truncated ${str.length - maxLen} chars]`;
}

/**
 * Extract readable plain text from message content (string or multimodal array).
 * @param {unknown} content
 * @returns {string}
 */
function extractTextContent(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part);
      } else if (part && typeof part === 'object') {
        const record = /** @type {Record<string, unknown>} */ (part);
        if (typeof record.text === 'string') {
          parts.push(record.text);
        } else if (
          record.type === 'image' ||
          record.type === 'image_url' ||
          record.type === 'input_image'
        ) {
          parts.push('[Image Attachment]');
        }
      }
    }
    return parts.join('\n').trim();
  }
  try {
    return JSON.stringify(content, null, 2);
  } catch {
    return String(content);
  }
}

/**
 * Format a timestamp into ISO string cleanly.
 * @param {number | string | null | undefined} ts
 * @returns {string}
 */
function formatIsoTime(ts) {
  if (!ts) return '';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString();
}

/**
 * Normalize tool call arguments into a bounded string.
 * @param {unknown} args
 * @returns {string}
 */
function formatToolArguments(args) {
  if (args === null || args === undefined) return '';
  if (typeof args === 'string') return clampString(args, MAX_TOOL_ARGS_LEN);
  try {
    return clampString(JSON.stringify(args, null, 2), MAX_TOOL_ARGS_LEN);
  } catch {
    return clampString(String(args), MAX_TOOL_ARGS_LEN);
  }
}

/**
 * Extract compact, safe numeric metrics from a message entry.
 * @param {Record<string, any>} msg
 * @returns {Record<string, number> | null}
 */
function normalizeMetrics(msg) {
  const rawMetrics = msg.metrics && typeof msg.metrics === 'object' ? msg.metrics : null;
  const rawUsage = msg.usage && typeof msg.usage === 'object' ? msg.usage : null;
  if (!rawMetrics && !rawUsage) return null;

  /** @type {Record<string, number>} */
  const out = {};
  if (rawMetrics && Number.isFinite(Number(rawMetrics.ttftMs))) {
    out.ttftMs = Math.round(Number(rawMetrics.ttftMs));
  }
  if (rawMetrics && Number.isFinite(Number(rawMetrics.tps))) {
    out.tps = Number(Number(rawMetrics.tps).toFixed(1));
  }
  if (rawUsage && Number.isFinite(Number(rawUsage.totalTokens))) {
    out.totalTokens = Math.round(Number(rawUsage.totalTokens));
  } else if (rawMetrics && Number.isFinite(Number(rawMetrics.totalTokens))) {
    out.totalTokens = Math.round(Number(rawMetrics.totalTokens));
  }
  if (rawMetrics && Number.isFinite(Number(rawMetrics.cacheRate))) {
    const pct = Math.min(100, Math.max(0, Number(rawMetrics.cacheRate)));
    out.cacheRate = Number.isInteger(pct) ? pct : Number(pct.toFixed(1));
  }

  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Resolve a display title for a replay frame role.
 * @param {string} role
 * @param {string} toolName
 * @returns {string}
 */
function resolveFrameTitle(role, toolName) {
  if (role === 'user') return 'User';
  if (role === 'assistant') return 'Q Assistant';
  if (role === 'toolResult') return toolName ? `Tool Result · ${toolName}` : 'Tool Result';
  if (role === 'compaction') return 'Context Compaction';
  if (role === 'branch_summary') return 'Branch Summary';
  if (role === 'system') return 'System';
  return role || 'Event';
}

/**
 * @typedef {Object} ReplayToolCall
 * @property {string} id
 * @property {string} name
 * @property {string} arguments
 */

/**
 * @typedef {Object} ReplayFrame
 * @property {number} index
 * @property {string} id
 * @property {string} role
 * @property {string} timestamp
 * @property {string} title
 * @property {string} text
 * @property {string} thinking
 * @property {ReplayToolCall[]} toolCalls
 * @property {string} toolName
 * @property {boolean} isError
 * @property {Record<string, number> | null} metrics
 */

/**
 * Convert raw session entries into a clean linear array of bounded replay frames.
 * @param {{
 *   entries?: Array<Record<string, any>>,
 *   includeThinking?: boolean,
 *   includeTools?: boolean
 * }} [params]
 * @returns {ReplayFrame[]}
 */
export function buildReplayFrames({
  entries = [],
  includeThinking = false,
  includeTools = true
} = {}) {
  const list = Array.isArray(entries) ? entries : [];
  /** @type {ReplayFrame[]} */
  const frames = [];

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;

    if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      const role = entry.type;
      const text = clampString(entry.summary || '', MAX_TEXT_LEN);
      if (!text.trim()) continue;
      frames.push({
        index: frames.length,
        id: clampString(entry.id || `frame-${frames.length}`, MAX_ID_LEN),
        role,
        timestamp: formatIsoTime(entry.timestamp),
        title: resolveFrameTitle(role, ''),
        text,
        thinking: '',
        toolCalls: [],
        toolName: '',
        isError: false,
        metrics: null
      });
      continue;
    }

    if (entry.type !== 'message' || !entry.message || typeof entry.message !== 'object') {
      continue;
    }

    const msg = entry.message;
    const role = clampString(msg.role || 'unknown', 40);
    if (role === 'toolResult' && !includeTools) {
      continue;
    }

    const toolName = role === 'toolResult'
      ? clampString(msg.toolName || 'tool', MAX_ID_LEN)
      : '';
    const rawText = extractTextContent(msg.content);
    const maxBodyLen = role === 'toolResult' ? MAX_TOOL_RESULT_LEN : MAX_TEXT_LEN;
    const text = clampString(rawText, maxBodyLen);

    const thinking = includeThinking && typeof msg.thinking === 'string' && msg.thinking.trim()
      ? clampString(msg.thinking.trim(), MAX_THINKING_LEN)
      : '';

    /** @type {ReplayToolCall[]} */
    const toolCalls = [];
    if (includeTools && Array.isArray(msg.toolCalls)) {
      for (const call of msg.toolCalls.slice(0, MAX_TOOL_CALLS_PER_FRAME)) {
        if (!call || typeof call !== 'object') continue;
        toolCalls.push({
          id: clampString(call.id || '', MAX_ID_LEN),
          name: clampString(call.name || 'tool', MAX_ID_LEN),
          arguments: formatToolArguments(call.arguments)
        });
      }
    }

    const isError = Boolean(msg.isError);
    const metrics = role === 'assistant' ? normalizeMetrics(msg) : null;

    if (role === 'assistant' && !text.trim() && !thinking && toolCalls.length === 0) {
      continue;
    }

    frames.push({
      index: frames.length,
      id: clampString(entry.id || msg.id || `frame-${frames.length}`, MAX_ID_LEN),
      role,
      timestamp: formatIsoTime(entry.timestamp || msg.timestamp),
      title: resolveFrameTitle(role, toolName),
      text,
      thinking,
      toolCalls,
      toolName,
      isError,
      metrics
    });
  }

  return frames;
}

/**
 * Export a session's entries into a self-contained, zero-CDN interactive HTML5 Movie Replay Player.
 * @param {{
 *   sessionId?: string,
 *   title?: string,
 *   entries?: Array<Record<string, any>>,
 *   includeThinking?: boolean,
 *   includeTools?: boolean
 * }} [params]
 * @returns {string}
 */
export function exportSessionToReplayHtml({
  sessionId = 'session',
  title = 'Session Replay',
  entries = [],
  includeThinking = false,
  includeTools = true
} = {}) {
  const safeSessionId = clampString(sessionId || 'session', MAX_ID_LEN);
  const safeTitle = clampString(title || 'Session Replay', MAX_TITLE_LEN);
  const frames = buildReplayFrames({ entries, includeThinking, includeTools });

  const payload = {
    sessionId: safeSessionId,
    title: safeTitle,
    exportedAt: new Date().toISOString(),
    includeThinking: Boolean(includeThinking),
    includeTools: Boolean(includeTools),
    frames
  };

  const jsonPayload = serializeJsonForHtml(payload);

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(safeTitle)} — Q Session Replay</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #151413;
    --bg-elevated: #1d1b19;
    --bg-card: #22201d;
    --bg-user: #2b241e;
    --bg-subtle: #2b2824;
    --fg: #f2eee9;
    --fg-muted: #a69d93;
    --border: #342f2a;
    --accent: #c87a4b;
    --accent-hover: #d88b5d;
    --accent-soft: rgba(200, 122, 75, 0.16);
    --err: #e06c65;
    --err-soft: rgba(224, 108, 101, 0.14);
    --ok: #7fb685;
    --ok-soft: rgba(127, 182, 133, 0.14);
    --shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  }
  html[data-theme="light"] {
    color-scheme: light;
    --bg: #fbfaf8;
    --bg-elevated: #ffffff;
    --bg-card: #ffffff;
    --bg-user: #f5ede5;
    --bg-subtle: #f2efe9;
    --fg: #1f1c19;
    --fg-muted: #6e665e;
    --border: #e5dfd7;
    --accent: #c87a4b;
    --accent-hover: #b3683b;
    --accent-soft: rgba(200, 122, 75, 0.13);
    --err: #c2413a;
    --err-soft: rgba(194, 65, 58, 0.11);
    --ok: #2e7d4f;
    --ok-soft: rgba(46, 125, 79, 0.11);
    --shadow: 0 6px 20px rgba(31, 28, 25, 0.06);
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); font: 14px/1.6 var(--sans); min-height: 100%; }
  body { display: flex; flex-direction: column; }

  .topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    background: var(--bg-elevated);
    border-bottom: 1px solid var(--border);
    backdrop-filter: blur(8px);
  }
  .topbar-inner {
    max-width: 960px;
    margin: 0 auto;
    padding: 12px 20px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .title-group {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .doc-title {
    margin: 0;
    font-size: 16px;
    font-weight: 650;
    letter-spacing: -0.01em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .doc-meta {
    font-size: 12px;
    color: var(--fg-muted);
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .brand-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 600;
    font-size: 11px;
  }

  .toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .btn-group {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  button.ctrl-btn, select.ctrl-select {
    appearance: none;
    border: 1px solid var(--border);
    background: var(--bg-card);
    color: var(--fg);
    border-radius: 8px;
    padding: 6px 10px;
    font: 500 12px/1.2 var(--sans);
    cursor: pointer;
    transition: border-color 0.15s ease, background 0.15s ease, color 0.15s ease;
    white-space: nowrap;
  }
  button.ctrl-btn:hover:not(:disabled), select.ctrl-select:hover:not(:disabled) {
    border-color: var(--accent);
  }
  button.ctrl-btn:disabled {
    opacity: 0.42;
    cursor: not-allowed;
  }
  button.ctrl-btn.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: #ffffff;
    font-weight: 600;
    min-width: 74px;
  }
  button.ctrl-btn.primary:hover:not(:disabled) {
    background: var(--accent-hover);
    border-color: var(--accent-hover);
  }
  .scrubber-wrap {
    flex: 1 1 180px;
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 160px;
  }
  input.scrubber {
    flex: 1;
    accent-color: var(--accent);
    cursor: pointer;
    height: 5px;
  }
  .step-counter {
    font: 600 12px/1 var(--mono);
    color: var(--fg-muted);
    min-width: 60px;
    text-align: right;
  }

  .stage {
    flex: 1;
    width: 100%;
    max-width: 960px;
    margin: 0 auto;
    padding: 20px 20px 64px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .empty-state {
    margin: 40px auto;
    max-width: 460px;
    text-align: center;
    padding: 28px 24px;
    border: 1px dashed var(--border);
    border-radius: 14px;
    background: var(--bg-elevated);
    color: var(--fg-muted);
  }
  .empty-state strong {
    display: block;
    color: var(--fg);
    margin-bottom: 6px;
    font-size: 15px;
  }

  @keyframes frameEnter {
    from { opacity: 0; transform: translateY(6px); }
    to { opacity: 1; transform: translateY(0); }
  }
  .frame-card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
    box-shadow: var(--shadow);
    animation: frameEnter 0.18s ease-out;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .frame-card.is-active {
    border-color: var(--accent);
  }
  .frame-card.role-user {
    background: var(--bg-user);
    align-self: flex-end;
    width: min(100%, 760px);
  }
  .frame-card.role-assistant {
    align-self: flex-start;
    width: min(100%, 840px);
  }
  .frame-card.role-toolResult {
    align-self: flex-start;
    width: min(100%, 840px);
    background: var(--bg-elevated);
    padding: 11px 14px;
  }
  .frame-card.role-toolResult.is-error {
    border-color: var(--err);
  }
  .frame-card.role-compaction,
  .frame-card.role-branch_summary,
  .frame-card.role-system {
    background: var(--bg-subtle);
    border-style: dashed;
  }

  .frame-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 12px;
    color: var(--fg-muted);
    flex-wrap: wrap;
  }
  .frame-role-wrap {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .frame-role {
    font-weight: 650;
    color: var(--fg);
  }
  .role-assistant .frame-role,
  .role-user .frame-role {
    color: var(--accent);
  }
  .frame-index {
    font: 500 11px/1 var(--mono);
    color: var(--fg-muted);
    background: var(--bg-subtle);
    padding: 3px 6px;
    border-radius: 6px;
  }
  .status-pill {
    font: 600 11px/1 var(--mono);
    padding: 3px 7px;
    border-radius: 999px;
  }
  .status-pill.is-ok {
    background: var(--ok-soft);
    color: var(--ok);
  }
  .status-pill.is-error {
    background: var(--err-soft);
    color: var(--err);
  }

  .body-text {
    white-space: pre-wrap;
    word-break: break-word;
    line-height: 1.65;
  }
  .body-pre {
    margin: 6px 0 0;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--bg-subtle);
    border: 1px solid var(--border);
    font: 12px/1.5 var(--mono);
    white-space: pre-wrap;
    word-break: break-word;
    overflow-x: auto;
    max-height: 360px;
  }

  details.sub-box {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 7px 10px;
    background: var(--bg-elevated);
  }
  details.sub-box > summary {
    cursor: pointer;
    font-size: 12px;
    font-weight: 600;
    color: var(--fg-muted);
    user-select: none;
  }
  details.sub-box[open] > summary {
    color: var(--fg);
    margin-bottom: 6px;
  }

  .tool-badges {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .tool-badge-item {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 6px 10px;
    background: var(--bg-elevated);
  }
  .tool-badge-summary {
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    font-weight: 600;
    color: var(--fg);
  }
  .tool-pill {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent);
    font: 600 11px/1.3 var(--mono);
  }

  .metrics-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    font: 500 11px/1.2 var(--mono);
    color: var(--fg-muted);
    border-top: 1px solid var(--border);
    padding-top: 8px;
  }
  .kbd-hint {
    font-size: 11px;
    color: var(--fg-muted);
  }

  @media (max-width: 640px) {
    .topbar-inner { padding: 10px 14px; }
    .stage { padding: 14px 12px 48px; }
    .frame-card { padding: 12px; }
    .kbd-hint { display: none; }
  }
</style>
</head>
<body>
<header class="topbar">
  <div class="topbar-inner">
    <div class="title-row">
      <div class="title-group">
        <h1 class="doc-title" id="doc-title">${escapeHtml(safeTitle)}</h1>
        <div class="doc-meta">
          <span class="brand-pill">Q Session Replay</span>
          <span id="meta-session">Session: ${escapeHtml(safeSessionId)}</span>
          <span id="meta-frames">${frames.length} frames</span>
          <span class="kbd-hint">Space: Play/Pause · ←/→: Step</span>
        </div>
      </div>
      <div class="btn-group">
        <button type="button" class="ctrl-btn" id="btn-theme" aria-label="Toggle color theme">Light Mode</button>
      </div>
    </div>

    <div class="toolbar" role="region" aria-label="Replay playback controls">
      <div class="btn-group">
        <button type="button" class="ctrl-btn primary" id="btn-play">Play</button>
        <button type="button" class="ctrl-btn" id="btn-prev" title="Previous step (Left arrow)">Prev</button>
        <button type="button" class="ctrl-btn" id="btn-next" title="Next step (Right arrow)">Next</button>
        <button type="button" class="ctrl-btn" id="btn-reset" title="Reset to beginning">Reset</button>
        <button type="button" class="ctrl-btn" id="btn-end" title="Jump to end">End</button>
      </div>

      <div class="scrubber-wrap">
        <input type="range" class="scrubber" id="scrubber" min="0" max="${frames.length}" value="${frames.length > 0 ? 1 : 0}" aria-label="Replay timeline position" />
        <span class="step-counter" id="step-counter">${frames.length > 0 ? 1 : 0} / ${frames.length}</span>
      </div>

      <label class="btn-group" for="speed-select">
        <span class="kbd-hint">Speed</span>
        <select class="ctrl-select" id="speed-select" aria-label="Playback speed">
          <option value="0.5">0.5x</option>
          <option value="1" selected>1x</option>
          <option value="2">2x</option>
          <option value="4">4x</option>
        </select>
      </label>
    </div>
  </div>
</header>

<main class="stage" id="stage" aria-live="polite"></main>

<script id="replay-data" type="application/json">${jsonPayload}</script>
<script>
(function () {
  'use strict';

  var rawEl = document.getElementById('replay-data');
  var payload = { frames: [], title: 'Session Replay', sessionId: 'session' };
  try {
    if (rawEl && rawEl.textContent) {
      payload = JSON.parse(rawEl.textContent);
    }
  } catch (err) {
    console.error('Failed to parse replay payload', err);
  }

  var frames = Array.isArray(payload.frames) ? payload.frames : [];
  var total = frames.length;
  var cursor = total > 0 ? 1 : 0;
  var isPlaying = false;
  var speed = 1;
  var timerId = null;

  var docEl = document.documentElement;
  var stageEl = document.getElementById('stage');
  var btnTheme = document.getElementById('btn-theme');
  var btnPlay = document.getElementById('btn-play');
  var btnPrev = document.getElementById('btn-prev');
  var btnNext = document.getElementById('btn-next');
  var btnReset = document.getElementById('btn-reset');
  var btnEnd = document.getElementById('btn-end');
  var scrubber = document.getElementById('scrubber');
  var stepCounter = document.getElementById('step-counter');
  var speedSelect = document.getElementById('speed-select');

  if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
    docEl.setAttribute('data-theme', 'light');
  }

  function syncThemeLabel() {
    var current = docEl.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    btnTheme.textContent = current === 'light' ? 'Dark Mode' : 'Light Mode';
  }
  syncThemeLabel();

  btnTheme.addEventListener('click', function () {
    var current = docEl.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    docEl.setAttribute('data-theme', current === 'light' ? 'dark' : 'light');
    syncThemeLabel();
  });

  function formatDisplayTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function el(tag, className, textValue) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (textValue !== undefined && textValue !== null) {
      node.textContent = String(textValue);
    }
    return node;
  }

  function buildFrameNode(frame, isActive) {
    var role = String(frame.role || 'event');
    var card = el('article', 'frame-card role-' + role + (frame.isError ? ' is-error' : '') + (isActive ? ' is-active' : ''));
    card.setAttribute('data-frame-index', String(frame.index));

    var head = el('header', 'frame-head');
    var roleWrap = el('div', 'frame-role-wrap');
    roleWrap.appendChild(el('span', 'frame-index', '#' + (frame.index + 1)));
    roleWrap.appendChild(el('span', 'frame-role', frame.title || role));

    if (role === 'toolResult') {
      var statusCls = frame.isError ? 'status-pill is-error' : 'status-pill is-ok';
      roleWrap.appendChild(el('span', statusCls, frame.isError ? 'error' : 'ok'));
    }

    head.appendChild(roleWrap);
    if (frame.timestamp) {
      var timeEl = el('time', '', formatDisplayTime(frame.timestamp));
      timeEl.setAttribute('datetime', frame.timestamp);
      timeEl.title = frame.timestamp;
      head.appendChild(timeEl);
    }
    card.appendChild(head);

    if (frame.thinking) {
      var thinkBox = el('details', 'sub-box');
      thinkBox.appendChild(el('summary', '', 'Thought Process'));
      thinkBox.appendChild(el('pre', 'body-pre', frame.thinking));
      card.appendChild(thinkBox);
    }

    if (Array.isArray(frame.toolCalls) && frame.toolCalls.length > 0) {
      var toolWrap = el('div', 'tool-badges');
      for (var i = 0; i < frame.toolCalls.length; i += 1) {
        var call = frame.toolCalls[i];
        var item = el('details', 'tool-badge-item');
        var summary = el('summary', 'tool-badge-summary');
        summary.appendChild(el('span', 'tool-pill', call.name || 'tool'));
        summary.appendChild(el('span', '', call.arguments ? 'Tool Call (args)' : 'Tool Call'));
        item.appendChild(summary);
        if (call.arguments) {
          item.appendChild(el('pre', 'body-pre', call.arguments));
        }
        toolWrap.appendChild(item);
      }
      card.appendChild(toolWrap);
    }

    if (frame.text) {
      if (role === 'toolResult') {
        var resBox = el('details', 'sub-box');
        resBox.open = Boolean(frame.isError);
        resBox.appendChild(el('summary', '', 'Output (' + frame.text.length + ' chars)'));
        resBox.appendChild(el('pre', 'body-pre', frame.text));
        card.appendChild(resBox);
      } else {
        card.appendChild(el('div', 'body-text', frame.text));
      }
    }

    if (frame.metrics && typeof frame.metrics === 'object') {
      var bits = [];
      if (frame.metrics.ttftMs != null) bits.push('TTFT ' + frame.metrics.ttftMs + 'ms');
      if (frame.metrics.tps != null) bits.push(frame.metrics.tps + ' tok/s');
      if (frame.metrics.totalTokens != null) bits.push(frame.metrics.totalTokens + ' tokens');
      if (frame.metrics.cacheRate != null) bits.push('Cache ' + frame.metrics.cacheRate + '%');
      if (bits.length > 0) {
        card.appendChild(el('div', 'metrics-row', bits.join(' · ')));
      }
    }

    return card;
  }

  function renderStage(scrollLatest) {
    stageEl.textContent = '';

    if (total === 0) {
      var empty = el('div', 'empty-state');
      empty.appendChild(el('strong', '', 'No Replay Frames'));
      empty.appendChild(el('span', '', 'This session contains no displayable messages for the selected export filters.'));
      stageEl.appendChild(empty);
    } else if (cursor === 0) {
      var ready = el('div', 'empty-state');
      ready.appendChild(el('strong', '', 'Ready to Replay'));
      ready.appendChild(el('span', '', 'Press Play (Space) or Next (→) to step through ' + total + ' frames.'));
      stageEl.appendChild(ready);
    } else {
      var frag = document.createDocumentFragment();
      for (var i = 0; i < cursor; i += 1) {
        frag.appendChild(buildFrameNode(frames[i], i === cursor - 1));
      }
      stageEl.appendChild(frag);
      if (scrollLatest && stageEl.lastElementChild) {
        stageEl.lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }

    scrubber.value = String(cursor);
    stepCounter.textContent = cursor + ' / ' + total;
    btnPlay.textContent = isPlaying ? 'Pause' : 'Play';
    btnPlay.disabled = total === 0;
    btnPrev.disabled = total === 0 || cursor <= 0;
    btnNext.disabled = total === 0 || cursor >= total;
    btnReset.disabled = total === 0 || (cursor === 0 && !isPlaying);
    btnEnd.disabled = total === 0 || cursor >= total;
  }

  function computeDelayMs(nextFrame) {
    var base = 1100;
    if (nextFrame) {
      if (nextFrame.role === 'toolResult') base = 750;
      else if (nextFrame.role === 'user') base = 1000;
      else if (nextFrame.text && nextFrame.text.length > 500) base = 1550;
    }
    return Math.max(160, Math.round(base / speed));
  }

  function stopPlayback() {
    isPlaying = false;
    if (timerId !== null) {
      window.clearTimeout(timerId);
      timerId = null;
    }
    renderStage(false);
  }

  function scheduleNextTick() {
    if (!isPlaying) return;
    if (cursor >= total) {
      stopPlayback();
      return;
    }
    var delay = computeDelayMs(frames[cursor]);
    timerId = window.setTimeout(function () {
      timerId = null;
      if (!isPlaying) return;
      if (cursor < total) {
        cursor += 1;
        renderStage(true);
      }
      if (cursor >= total) {
        stopPlayback();
      } else {
        scheduleNextTick();
      }
    }, delay);
  }

  function startPlayback() {
    if (total === 0) return;
    if (cursor >= total) {
      cursor = 0;
    }
    isPlaying = true;
    if (cursor === 0) {
      cursor = 1;
    }
    renderStage(true);
    if (cursor >= total) {
      stopPlayback();
      return;
    }
    scheduleNextTick();
  }

  function togglePlay() {
    if (isPlaying) {
      stopPlayback();
    } else {
      startPlayback();
    }
  }

  btnPlay.addEventListener('click', togglePlay);

  btnPrev.addEventListener('click', function () {
    if (isPlaying) stopPlayback();
    if (cursor > 0) {
      cursor -= 1;
      renderStage(true);
    }
  });

  btnNext.addEventListener('click', function () {
    if (isPlaying) stopPlayback();
    if (cursor < total) {
      cursor += 1;
      renderStage(true);
    }
  });

  btnReset.addEventListener('click', function () {
    if (isPlaying) {
      isPlaying = false;
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    }
    cursor = 0;
    renderStage(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  btnEnd.addEventListener('click', function () {
    if (isPlaying) {
      isPlaying = false;
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    }
    cursor = total;
    renderStage(true);
  });

  scrubber.addEventListener('input', function () {
    if (isPlaying) stopPlayback();
    var nextVal = Number(scrubber.value);
    if (Number.isFinite(nextVal)) {
      cursor = Math.max(0, Math.min(total, Math.round(nextVal)));
      renderStage(true);
    }
  });

  speedSelect.addEventListener('change', function () {
    var nextSpeed = Number(speedSelect.value);
    if (Number.isFinite(nextSpeed) && nextSpeed > 0) {
      speed = nextSpeed;
      if (isPlaying) {
        if (timerId !== null) {
          window.clearTimeout(timerId);
          timerId = null;
        }
        scheduleNextTick();
      }
    }
  });

  document.addEventListener('keydown', function (e) {
    var target = e.target;
    var tag = target && target.tagName ? target.tagName.toUpperCase() : '';
    if (tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (tag === 'INPUT' && target.type !== 'range') return;

    if (e.code === 'Space') {
      e.preventDefault();
      togglePlay();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (isPlaying) stopPlayback();
      if (cursor > 0) {
        cursor -= 1;
        renderStage(true);
      }
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (isPlaying) stopPlayback();
      if (cursor < total) {
        cursor += 1;
        renderStage(true);
      }
    }
  });

  renderStage(false);
})();
</script>
</body>
</html>
`;
}
