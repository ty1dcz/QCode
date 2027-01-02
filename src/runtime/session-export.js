// Multi-format session exporter: Markdown, standalone HTML, and redacted Codex Rollout JSONL.
// Zero external dependencies.
import { buildRolloutJsonl } from './codex-events.js';
import { redactSecrets } from './redaction-trace.js';
import { exportSessionToReplayHtml } from './session-replay-html.js';

const HTML_ESCAPE_MAP = Object.freeze({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
});

/**
 * Strictly escape text for safe HTML interpolation.
 * @param {unknown} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

/**
 * Extract readable plain text from message content (string or multimodal array).
 * @param {any} content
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
        if (typeof part.text === 'string') {
          parts.push(part.text);
        } else if (part.type === 'image' || part.type === 'image_url' || part.type === 'input_image') {
          parts.push('[图片附件]');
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
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString();
}

/**
 * Build a safe download filename stem for Content-Disposition.
 * @param {string} title
 * @param {string} sessionId
 * @param {'markdown' | 'html' | 'jsonl' | 'replay'} format
 * @returns {string}
 */
export function buildExportFilename(title, sessionId, format) {
  const ext = format === 'replay'
    ? 'replay.html'
    : (format === 'html' ? 'html' : (format === 'jsonl' ? 'jsonl' : 'md'));
  const base = String(title || sessionId || 'session')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'session';
  const safeAscii = base.replace(/[^\x20-\x7e]/g, '').replace(/[^a-zA-Z0-9._-]/g, '_') || `session-${String(sessionId || 'export').slice(0, 12).replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return `${safeAscii}.${ext}`;
}

/**
 * Format an active session branch into clean Markdown.
 * @param {{
 *   sessionId: string,
 *   title?: string,
 *   header?: Record<string, any>,
 *   entries?: Array<Record<string, any>>,
 *   includeThinking?: boolean,
 *   includeTools?: boolean,
 *   redact?: boolean
 * }} params
 * @returns {string}
 */
export function exportSessionToMarkdown({
  sessionId,
  title,
  header = {},
  entries = [],
  includeThinking = false,
  includeTools = true,
  redact = true
} = {}) {
  const safeText = (val) => {
    const raw = String(val ?? '');
    return redact ? redactSecrets(raw) : raw;
  };

  const docTitle = safeText(title || header.title || `Session ${sessionId}`);
  const lines = [
    `# ${docTitle}`,
    '',
    `- **Session ID**: \`${safeText(sessionId)}\``,
    `- **Mode**: \`${header.mode === 'chat' ? 'chat' : 'project'}\``
  ];
  if (header.cwd) {
    lines.push(`- **Workspace**: \`${safeText(header.cwd)}\``);
  }
  if (header.createdAt) {
    lines.push(`- **Created**: ${safeText(header.createdAt)}`);
  }
  lines.push(`- **Exported**: ${new Date().toISOString()}`);
  lines.push('', '---', '');

  let turnIndex = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'compaction') {
      lines.push('## Context Compaction Summary', '');
      lines.push(safeText(entry.summary || ''), '', '---', '');
      continue;
    }
    if (entry.type === 'branch_summary') {
      lines.push('## Branch Summary', '');
      lines.push(safeText(entry.summary || ''), '', '---', '');
      continue;
    }
    if (entry.type !== 'message' || !entry.message) continue;

    const msg = entry.message;
    const role = msg.role;
    const ts = formatIsoTime(entry.timestamp || msg.timestamp);
    const tsLabel = ts ? ` · <sub>${ts}</sub>` : '';

    if (role === 'user') {
      turnIndex += 1;
      lines.push(`## Turn ${turnIndex} — User${tsLabel}`, '');
      const text = safeText(extractTextContent(msg.content));
      lines.push(text || '_(empty)_', '');
      if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
        lines.push('**Attachments:**');
        for (const att of msg.attachments) {
          lines.push(`- ${safeText(att?.name || att?.id || 'attachment')}`);
        }
        lines.push('');
      }
    } else if (role === 'assistant') {
      lines.push(`### Assistant${tsLabel}`, '');
      if (includeThinking && typeof msg.thinking === 'string' && msg.thinking.trim()) {
        lines.push('<details><summary>Thought Process</summary>', '', safeText(msg.thinking.trim()), '', '</details>', '');
      }
      if (includeTools && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
        lines.push(`<details><summary>Tool Calls (${msg.toolCalls.length})</summary>`, '');
        for (const call of msg.toolCalls) {
          const argsStr = typeof call.arguments === 'string'
            ? call.arguments
            : JSON.stringify(call.arguments ?? {}, null, 2);
          lines.push(`- **\`${safeText(call.name || 'tool')}\`**`);
          lines.push('```json', safeText(argsStr).slice(0, 4000), '```');
        }
        lines.push('</details>', '');
      }
      const text = safeText(extractTextContent(msg.content));
      if (text) {
        lines.push(text, '');
      }
      if (msg.metrics || msg.usage) {
        const metaBits = [];
        if (msg.metrics?.ttftMs != null) metaBits.push(`TTFT ${Math.round(msg.metrics.ttftMs)}ms`);
        if (msg.metrics?.tps != null) metaBits.push(`${Number(msg.metrics.tps).toFixed(1)} tok/s`);
        if (msg.usage?.totalTokens != null) metaBits.push(`${msg.usage.totalTokens} tokens`);
        if (msg.metrics?.cacheRate != null && Number.isFinite(Number(msg.metrics.cacheRate))) {
          const pct = Math.min(100, Math.max(0, Number(msg.metrics.cacheRate)));
          metaBits.push(`Cache ${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`);
        }
        if (metaBits.length > 0) {
          lines.push(`> _${metaBits.join(' · ')}_`, '');
        }
      }
    } else if (role === 'toolResult' && includeTools) {
      const toolName = safeText(msg.toolName || 'tool');
      const status = msg.isError ? 'error' : 'ok';
      const body = safeText(extractTextContent(msg.content)).slice(0, 4000);
      lines.push(`<details><summary>Tool Result: <code>${escapeHtml(toolName)}</code> (${status})</summary>`, '');
      lines.push('```text', body, '```', '</details>', '');
    }
  }

  return `${lines.join('\n').trim()}\n`;
}

/**
 * Format an active session branch into a self-contained offline HTML transcript.
 * All dynamic content is strictly HTML-escaped.
 * @param {{
 *   sessionId: string,
 *   title?: string,
 *   header?: Record<string, any>,
 *   entries?: Array<Record<string, any>>,
 *   includeThinking?: boolean,
 *   includeTools?: boolean,
 *   redact?: boolean
 * }} params
 * @returns {string}
 */
export function exportSessionToHtml({
  sessionId,
  title,
  header = {},
  entries = [],
  includeThinking = false,
  includeTools = true,
  redact = true
} = {}) {
  const safeText = (val) => {
    const raw = String(val ?? '');
    return redact ? redactSecrets(raw) : raw;
  };
  const docTitle = safeText(title || header.title || `Session ${sessionId}`);

  /** @type {string[]} */
  const blocks = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      const label = entry.type === 'compaction' ? 'Context Compaction' : 'Branch Summary';
      blocks.push(
        `<section class="card card-meta"><div class="role">${escapeHtml(label)}</div>` +
        `<pre class="body-pre">${escapeHtml(safeText(entry.summary || ''))}</pre></section>`
      );
      continue;
    }
    if (entry.type !== 'message' || !entry.message) continue;
    const msg = entry.message;
    const role = msg.role;
    const ts = formatIsoTime(entry.timestamp || msg.timestamp);

    if (role === 'user') {
      const text = safeText(extractTextContent(msg.content));
      blocks.push(
        `<article class="card card-user">` +
        `<header class="card-head"><span class="role">User</span><time>${escapeHtml(ts)}</time></header>` +
        `<div class="body-text">${escapeHtml(text)}</div></article>`
      );
    } else if (role === 'assistant') {
      const parts = [];
      if (includeThinking && typeof msg.thinking === 'string' && msg.thinking.trim()) {
        parts.push(
          `<details class="sub-box"><summary>Thought Process</summary>` +
          `<pre class="body-pre">${escapeHtml(safeText(msg.thinking.trim()))}</pre></details>`
        );
      }
      if (includeTools && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
        const items = msg.toolCalls.map((call) => {
          const argsStr = typeof call.arguments === 'string'
            ? call.arguments
            : JSON.stringify(call.arguments ?? {}, null, 2);
          return `<div class="tool-item"><strong>${escapeHtml(safeText(call.name || 'tool'))}</strong>` +
            `<pre class="body-pre">${escapeHtml(safeText(argsStr).slice(0, 4000))}</pre></div>`;
        }).join('');
        parts.push(`<details class="sub-box"><summary>Tool Calls (${msg.toolCalls.length})</summary>${items}</details>`);
      }
      const text = safeText(extractTextContent(msg.content));
      if (text) {
        parts.push(`<div class="body-text">${escapeHtml(text)}</div>`);
      }
      blocks.push(
        `<article class="card card-assistant">` +
        `<header class="card-head"><span class="role">Q Assistant</span><time>${escapeHtml(ts)}</time></header>` +
        `${parts.join('')}</article>`
      );
    } else if (role === 'toolResult' && includeTools) {
      const toolName = safeText(msg.toolName || 'tool');
      const body = safeText(extractTextContent(msg.content)).slice(0, 4000);
      const cls = msg.isError ? 'card-tool is-error' : 'card-tool';
      blocks.push(
        `<details class="card ${cls}"><summary>Tool Result: <code>${escapeHtml(toolName)}</code>` +
        `${msg.isError ? ' (error)' : ''}</summary>` +
        `<pre class="body-pre">${escapeHtml(body)}</pre></details>`
      );
    }
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(docTitle)} — Q Session Export</title>
<style>
  :root { color-scheme: dark light; --bg: #0f1115; --fg: #e6e8ec; --muted: #8b949e; --card: #161b22; --user: #1c2738; --border: #2a313c; --accent: #6cb6ff; --err: #f47067; }
  @media (prefers-color-scheme: light) {
    :root { --bg: #f6f8fa; --fg: #1f2328; --muted: #57606a; --card: #ffffff; --user: #ddf4ff; --border: #d0d7de; --accent: #0969da; --err: #cf222e; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; background: var(--bg); color: var(--fg); font: 14px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  main { max-width: 900px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
  .doc-head { border-bottom: 1px solid var(--border); padding-bottom: 12px; }
  .doc-head h1 { margin: 0 0 6px; font-size: 20px; }
  .doc-meta { font-size: 12px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 12px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
  .card-user { background: var(--user); }
  .card-tool { padding: 10px 14px; font-size: 13px; }
  .card-tool.is-error { border-color: var(--err); }
  .card-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; font-size: 12px; color: var(--muted); }
  .role { font-weight: 600; color: var(--accent); }
  .body-text { white-space: pre-wrap; word-break: break-word; }
  .body-pre { margin: 8px 0 0; padding: 10px; border-radius: 6px; background: rgba(127,127,127,0.1); overflow-x: auto; font: 12px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; white-space: pre-wrap; word-break: break-word; }
  .sub-box { margin: 8px 0; padding: 8px 10px; border: 1px solid var(--border); border-radius: 6px; }
  summary { cursor: pointer; font-weight: 500; }
</style>
</head>
<body>
<main>
  <header class="doc-head">
    <h1>${escapeHtml(docTitle)}</h1>
    <div class="doc-meta">
      <span>Session: ${escapeHtml(safeText(sessionId))}</span>
      <span>Mode: ${escapeHtml(header.mode === 'chat' ? 'chat' : 'project')}</span>
      ${header.cwd ? `<span>Workspace: ${escapeHtml(safeText(header.cwd))}</span>` : ''}
      <span>Exported: ${escapeHtml(new Date().toISOString())}</span>
    </div>
  </header>
  ${blocks.join('\n  ')}
</main>
</body>
</html>
`;
}

/**
 * Unified session exporter supporting `'markdown' | 'html' | 'jsonl'`.
 * `'jsonl'` delegates to `codex-events.js` (`buildRolloutJsonl`) for secret-redacted Codex rollout format.
 *
 * @param {{
 *   sessionId: string,
 *   title?: string,
 *   header?: Record<string, any>,
 *   entries?: Array<Record<string, any>>,
 *   format?: 'markdown' | 'md' | 'html' | 'jsonl',
 *   includeThinking?: boolean,
 *   includeTools?: boolean,
 *   sandboxMode?: string,
 *   approvalPolicy?: string
 * }} params
 * @returns {{ format: 'markdown' | 'html' | 'jsonl', contentType: string, filename: string, content: string }}
 */
export function exportSessionTranscript({
  sessionId,
  title,
  header = {},
  entries = [],
  format = 'markdown',
  includeThinking = false,
  includeTools = true,
  sandboxMode,
  approvalPolicy
} = {}) {
  const norm = String(format || 'markdown').trim().toLowerCase();
  /** @type {'markdown' | 'html' | 'jsonl' | 'replay'} */
  const resolvedFormat = norm === 'replay'
    ? 'replay'
    : norm === 'html'
      ? 'html'
      : (norm === 'jsonl' || norm === 'codex' || norm === 'rollout' ? 'jsonl' : 'markdown');

  const filename = buildExportFilename(title || header.title || sessionId, sessionId, resolvedFormat);

  if (resolvedFormat === 'replay') {
    return {
      format: 'replay',
      contentType: 'text/html; charset=utf-8',
      filename,
      content: exportSessionToReplayHtml({
        sessionId,
        title: title || header.title || sessionId,
        entries,
        includeThinking,
        includeTools
      })
    };
  }

  if (resolvedFormat === 'jsonl') {
    const content = buildRolloutJsonl(
      {
        sessionId,
        title: title || header.title || '',
        cwd: header.cwd || '',
        mode: header.mode || 'project',
        createdAt: header.createdAt || new Date().toISOString()
      },
      entries,
      { sandboxMode, approvalPolicy }
    );
    return {
      format: 'jsonl',
      contentType: 'application/x-ndjson; charset=utf-8',
      filename,
      content
    };
  }

  if (resolvedFormat === 'html') {
    return {
      format: 'html',
      contentType: 'text/html; charset=utf-8',
      filename,
      content: exportSessionToHtml({
        sessionId,
        title,
        header,
        entries,
        includeThinking,
        includeTools
      })
    };
  }

  return {
    format: 'markdown',
    contentType: 'text/markdown; charset=utf-8',
    filename,
    content: exportSessionToMarkdown({
      sessionId,
      title,
      header,
      entries,
      includeThinking,
      includeTools
    })
  };
}
