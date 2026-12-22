// 安全 Markdown 渲染器（零依赖）：先转义 HTML / 保护代码占位符，支持标题、表格、任务列表、
// 嵌套列表、引用、分割线、删除线、安全链接，以及带语言标签、轻量语法着色与一键复制的代码块。

const HTML_ENTITIES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
};

const CODE_KEYWORDS = new Set([
  // JS / TS / ESM
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
  'for', 'from', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface',
  'let', 'new', 'null', 'of', 'package', 'private', 'protected', 'public', 'readonly',
  'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof',
  'undefined', 'var', 'void', 'while', 'with', 'yield', 'as', 'is',
  // Python
  'def', 'elif', 'except', 'lambda', 'nonlocal', 'not', 'and', 'or', 'pass', 'raise',
  'True', 'False', 'None', 'global', 'assert', 'match',
  // Go / Rust / Java / C / C++
  'fn', 'pub', 'mut', 'impl', 'struct', 'trait', 'mod', 'use', 'where', 'loop', 'move',
  'ref', 'unsafe', 'extern', 'crate', 'func', 'chan', 'defer', 'go', 'map', 'select',
  'int', 'float', 'double', 'char', 'bool', 'boolean', 'string', 'void', 'auto', 'long',
  'short', 'unsigned', 'signed', 'enum', 'namespace', 'template', 'virtual', 'override',
  // Shell / PowerShell
  'then', 'fi', 'esac', 'done', 'export', 'local', 'param', 'function', 'foreach',
  // SQL
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
  'CREATE', 'TABLE', 'ALTER', 'DROP', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON',
  'AND', 'OR', 'NOT', 'NULL', 'IS', 'AS', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT',
  'OFFSET', 'INDEX', 'PRIMARY', 'KEY', 'DISTINCT', 'UNION', 'WITH', 'CASE', 'WHEN',
  'THEN', 'ELSE', 'END', 'BEGIN', 'COMMIT', 'ROLLBACK', 'TRUE', 'FALSE'
]);

const SKIP_HIGHLIGHT_LANGS = new Set(['text', 'plain', 'txt', 'code', 'markdown', 'md']);
const HASH_COMMENT_LANGS = new Set([
  'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'ps1', 'powershell', 'pwsh',
  'yaml', 'yml', 'toml', 'ini', 'env', 'r', 'ruby', 'rb', 'perl', 'pl', 'dockerfile', 'makefile'
]);
const SQL_LANGS = new Set(['sql', 'postgres', 'postgresql', 'sqlite', 'mysql']);
const DIFF_LANGS = new Set(['diff', 'patch']);
const JSON_LANGS = new Set(['json', 'jsonc']);
const HTML_LANGS = new Set(['html', 'htm', 'xml', 'svg', 'vue']);

const attachedContainers = new WeakSet();

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => HTML_ENTITIES[char]);
}

function sanitizeCodeLang(raw) {
  const cleaned = String(raw ?? '').trim().split(/\s+/)[0] || '';
  return /^[a-zA-Z0-9_+#.-]{1,24}$/.test(cleaned) ? cleaned.toLowerCase() : 'text';
}

function safeHref(rawUrl) {
  const cleaned = String(rawUrl ?? '').trim();
  if (!/^https?:\/\//i.test(cleaned)) return null;
  return escapeHtml(cleaned);
}

// 仅解析本机 file:/// 或 file://localhost/ 路径（拒绝 UNC 远端主机以防 Windows NTLM 凭据泄露），
// 渲染为“定位/复制路径”按钮，绝不直接调用 openExternal 执行本地文件。
export function parseSafeFileUrl(rawUrl) {
  const cleaned = String(rawUrl ?? '').trim();
  const match = cleaned.match(/^file:\/\/(?:localhost)?(\/(?!\/)[^\r\n\0]*)$/i);
  if (!match) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (!decoded || /[\x00-\x1f\x7f]/.test(decoded)) return null;
  // Reject Windows device paths or disguised UNC prefixes after decoding.
  if (/^\/\/|^\\\\|^\/\\\\|^\/[.?]\//.test(decoded)) return null;
  if (/^\/[A-Za-z]:(?:\/|$)/.test(decoded)) {
    return decoded.slice(1).replace(/\//g, '\\');
  }
  return decoded;
}

// 对原始代码做单遍轻量分词，每个 token 先 escapeHtml 再包裹 span，彻底避免实体破坏与 XSS。
function highlightCode(rawCode, lang) {
  const code = String(rawCode ?? '');
  if (!code) return '';
  if (SKIP_HIGHLIGHT_LANGS.has(lang)) return escapeHtml(code);

  if (DIFF_LANGS.has(lang)) {
    return code
      .split('\n')
      .map((line) => {
        const escaped = escapeHtml(line);
        if (line.startsWith('@@')) return `<span class="tok-hunk">${escaped}</span>`;
        if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
          return `<span class="tok-comment">${escaped}</span>`;
        }
        if (line.startsWith('+')) return `<span class="tok-add">${escaped}</span>`;
        if (line.startsWith('-')) return `<span class="tok-del">${escaped}</span>`;
        return escaped;
      })
      .join('\n');
  }

  const useHashComment = HASH_COMMENT_LANGS.has(lang);
  const useSqlComment = SQL_LANGS.has(lang);
  const isJson = JSON_LANGS.has(lang);
  const isHtml = HTML_LANGS.has(lang);

  const commentParts = [];
  if (isHtml) {
    commentParts.push('<!--[\\s\\S]*?-->');
  } else {
    commentParts.push('\\/\\*[\\s\\S]*?\\*\\/');
    commentParts.push('\\/\\/[^\\n]*');
    if (useHashComment) commentParts.push('#[^\\n]*');
    if (useSqlComment) commentParts.push('--[^\\n]*');
  }

  const pattern = new RegExp(
    `(${commentParts.join('|')})` +
      '|(`(?:\\\\.|[^`\\\\])*`|"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\')' +
      '|\\b(0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b' +
      '|([A-Za-z_$][A-Za-z0-9_$]*)',
    'g'
  );

  let out = '';
  let lastIndex = 0;
  let match;

  while ((match = pattern.exec(code)) !== null) {
    if (match.index > lastIndex) {
      out += escapeHtml(code.slice(lastIndex, match.index));
    }

    const [full, commentTok, stringTok, numberTok, identTok] = match;
    if (commentTok !== undefined) {
      out += `<span class="tok-comment">${escapeHtml(commentTok)}</span>`;
    } else if (stringTok !== undefined) {
      if (isJson) {
        const after = code.slice(pattern.lastIndex);
        const isKey = /^\s*:/.test(after);
        out += `<span class="${isKey ? 'tok-fn' : 'tok-string'}">${escapeHtml(stringTok)}</span>`;
      } else {
        out += `<span class="tok-string">${escapeHtml(stringTok)}</span>`;
      }
    } else if (numberTok !== undefined) {
      out += `<span class="tok-number">${escapeHtml(numberTok)}</span>`;
    } else if (identTok !== undefined) {
      if (isJson) {
        if (identTok === 'true' || identTok === 'false' || identTok === 'null') {
          out += `<span class="tok-keyword">${escapeHtml(identTok)}</span>`;
        } else {
          out += escapeHtml(identTok);
        }
      } else if (
        CODE_KEYWORDS.has(identTok) ||
        (useSqlComment && CODE_KEYWORDS.has(identTok.toUpperCase()))
      ) {
        out += `<span class="tok-keyword">${escapeHtml(identTok)}</span>`;
      } else if (code[pattern.lastIndex] === '(') {
        out += `<span class="tok-fn">${escapeHtml(identTok)}</span>`;
      } else {
        out += escapeHtml(identTok);
      }
    } else {
      out += escapeHtml(full);
    }

    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < code.length) {
    out += escapeHtml(code.slice(lastIndex));
  }
  return out;
}

function renderCodeBlock(rawLang, code) {
  const lang = sanitizeCodeLang(rawLang);
  const safeLang = escapeHtml(lang);
  const highlighted = highlightCode(code, lang);
  return (
    `<div class="code-block">` +
    `<div class="code-block-header">` +
    `<span class="code-lang">${safeLang}</span>` +
    `<button type="button" class="copy-code-btn" aria-label="复制代码">复制</button>` +
    `</div>` +
    `<pre><code class="lang-${safeLang}">${highlighted}</code></pre>` +
    `</div>`
  );
}

// 行内 Markdown 解析：先移除潜在空字节避免占位符冲突，再转义 HTML 并保护行内代码与安全链接。
export function renderInlineMarkdown(text) {
  const cleanedInput = String(text ?? '').replace(/\u0000/g, '');
  const codeTokens = [];
  const linkTokens = [];

  // 先提取未转义文本里的行内代码，确保其中的反斜杠/HTML/语法标记原样安全转义。
  let src = cleanedInput.replace(/``([\s\S]+?)``|`([^`\n]+)`/g, (_, dbl, sng) => {
    const rawCode = dbl !== undefined ? dbl.trim() : sng;
    const token = `\u0000CODE${codeTokens.length}\u0000`;
    codeTokens.push(`<code>${escapeHtml(rawCode)}</code>`);
    return token;
  });

  // 安全链接：http(s):// 渲染为外链；本机 file:/// 渲染为定位/复制按钮（绝不执行）；拒绝其他协议。
  src = src.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (full, label, url) => {
    const href = safeHref(url);
    if (href) {
      const token = `\u0000LINK${linkTokens.length}\u0000`;
      const renderedLabel = applyInlineEmphasis(escapeHtml(label));
      linkTokens.push(`<a href="${href}" target="_blank" rel="noopener noreferrer">${renderedLabel}</a>`);
      return token;
    }
    const localPath = parseSafeFileUrl(url);
    if (localPath) {
      const token = `\u0000LINK${linkTokens.length}\u0000`;
      const renderedLabel = applyInlineEmphasis(escapeHtml(label));
      const safePath = escapeHtml(localPath);
      const safeTitle = escapeHtml(`${localPath}（点击在文件夹中定位，不执行；Shift+点击复制路径）`);
      linkTokens.push(
        `<button type="button" class="md-local-file-link" data-file-path="${safePath}" title="${safeTitle}">${renderedLabel}</button>`
      );
      return token;
    }
    return escapeHtml(full);
  });

  let html = escapeHtml(src);
  html = applyInlineEmphasis(html);

  html = html.replace(/\u0000LINK(\d+)\u0000/g, (_, idx) => linkTokens[Number(idx)] || '');
  html = html.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || '');
  return html;
}

function applyInlineEmphasis(escapedText) {
  let html = escapedText;
  html = html.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
  html = html.replace(/\*\*\*([^*\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>');
  html = html.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/__([^_\n]+?)__/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>');
  html = html.replace(/(^|[^a-zA-Z0-9_])_([^_\n]+?)_(?![a-zA-Z0-9_])/g, '$1<em>$2</em>');
  return html;
}

function isTableSeparatorLine(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|') && !/^-+$/.test(trimmed)) return false;
  return /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(trimmed);
}

function splitTableRow(line) {
  const trimmed = line.trim();
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let current = '';
  let inCode = false;

  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (ch === '\\' && stripped[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(separatorLine, colCount) {
  const cells = splitTableRow(separatorLine);
  const aligns = [];
  for (let i = 0; i < colCount; i += 1) {
    const raw = (cells[i] || '').trim();
    if (raw.startsWith(':') && raw.endsWith(':')) aligns.push('center');
    else if (raw.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

function renderTable(headerCells, aligns, bodyRows) {
  const thHtml = headerCells
    .map((cell, i) => {
      const align = aligns[i] && aligns[i] !== 'left' ? ` style="text-align:${aligns[i]}"` : '';
      return `<th${align}>${renderInlineMarkdown(cell)}</th>`;
    })
    .join('');

  const tbodyHtml = bodyRows
    .map((row) => {
      const tds = headerCells
        .map((_, i) => {
          const align = aligns[i] && aligns[i] !== 'left' ? ` style="text-align:${aligns[i]}"` : '';
          return `<td${align}>${renderInlineMarkdown(row[i] ?? '')}</td>`;
        })
        .join('');
      return `<tr>${tds}</tr>`;
    })
    .join('');

  return (
    `<div class="table-wrap">` +
    `<table class="md-table">` +
    `<thead><tr>${thHtml}</tr></thead>` +
    (tbodyHtml ? `<tbody>${tbodyHtml}</tbody>` : '') +
    `</table>` +
    `</div>`
  );
}

function countIndent(line) {
  let indent = 0;
  for (const ch of line) {
    if (ch === ' ') indent += 1;
    else if (ch === '\t') indent += 2;
    else break;
  }
  return indent;
}

function parseListItem(line) {
  const taskMatch = line.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/);
  if (taskMatch) {
    return {
      indent: countIndent(taskMatch[1]),
      type: 'ul',
      isTask: true,
      checked: taskMatch[2].toLowerCase() === 'x',
      content: taskMatch[3]
    };
  }
  const ulMatch = line.match(/^(\s*)[-*+]\s+(.*)$/);
  if (ulMatch) {
    return {
      indent: countIndent(ulMatch[1]),
      type: 'ul',
      isTask: false,
      content: ulMatch[2]
    };
  }
  const olMatch = line.match(/^(\s*)\d+[.)]\s+(.*)$/);
  if (olMatch) {
    return {
      indent: countIndent(olMatch[1]),
      type: 'ol',
      isTask: false,
      content: olMatch[2]
    };
  }
  return null;
}

// 块级 Markdown 解析：支持 h1-h6、代码围栏、表格、嵌套/任务列表、引用、分割线、段落。
export function renderMarkdown(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  let html = '';
  let paragraph = [];
  const listStack = []; // { type: 'ul'|'ol', indent: number }

  const flushParagraph = () => {
    if (!paragraph.length) return;
    html += `<p>${paragraph.map(renderInlineMarkdown).join('<br>')}</p>`;
    paragraph = [];
  };

  const closeListsTo = (targetLen = 0) => {
    while (listStack.length > targetLen) {
      const top = listStack.pop();
      html += `</${top.type}>`;
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // Fenced code blocks (``` or ~~~)
    const fenceOpen = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceOpen) {
      flushParagraph();
      closeListsTo(0);
      const markerChar = fenceOpen[1][0];
      const markerLen = fenceOpen[1].length;
      const lang = fenceOpen[2] || '';
      const codeLines = [];
      i += 1;
      const closeRe = new RegExp(`^\\s*${markerChar}{${markerLen},}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing fence
      html += renderCodeBlock(lang, codeLines.join('\n'));
      continue;
    }

    // Blank line
    if (!trimmed) {
      flushParagraph();
      closeListsTo(0);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      flushParagraph();
      closeListsTo(0);
      html += '<hr>';
      i += 1;
      continue;
    }

    // ATX Headings h1-h6
    const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      flushParagraph();
      closeListsTo(0);
      const level = heading[1].length;
      html += `<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`;
      i += 1;
      continue;
    }

    // Blockquote (consecutive > lines merged and recursively rendered)
    if (/^\s*>/.test(line)) {
      flushParagraph();
      closeListsTo(0);
      const quoteLines = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      html += `<blockquote>${renderMarkdown(quoteLines.join('\n'))}</blockquote>`;
      continue;
    }

    // GFM Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      flushParagraph();
      closeListsTo(0);
      const headerCells = splitTableRow(line);
      const aligns = parseTableAlignments(lines[i + 1], headerCells.length);
      const bodyRows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      html += renderTable(headerCells, aligns, bodyRows);
      continue;
    }

    // Lists (nested ul / ol / task list)
    const listItem = parseListItem(line);
    if (listItem) {
      flushParagraph();
      while (listStack.length && listItem.indent < listStack[listStack.length - 1].indent) {
        html += `</${listStack.pop().type}>`;
      }
      if (!listStack.length || listItem.indent > listStack[listStack.length - 1].indent) {
        html += `<${listItem.type}>`;
        listStack.push({ type: listItem.type, indent: listItem.indent });
      } else if (listStack[listStack.length - 1].type !== listItem.type) {
        html += `</${listStack.pop().type}>`;
        html += `<${listItem.type}>`;
        listStack.push({ type: listItem.type, indent: listItem.indent });
      }

      if (listItem.isTask) {
        const checkedAttr = listItem.checked ? ' checked' : '';
        html +=
          `<li class="task-list-item">` +
          `<input type="checkbox" class="task-checkbox" disabled${checkedAttr} />` +
          `<span>${renderInlineMarkdown(listItem.content)}</span>` +
          `</li>`;
      } else {
        html += `<li>${renderInlineMarkdown(listItem.content)}</li>`;
      }
      i += 1;
      continue;
    }

    closeListsTo(0);
    paragraph.push(line);
    i += 1;
  }

  flushParagraph();
  closeListsTo(0);
  return html;
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const ok = document.execCommand('copy');
  textarea.remove();
  if (!ok) throw new Error('Clipboard copy failed');
}

function flashLocalFileFeedback(button, text) {
  button.dataset.feedback = text;
  if (button._qFeedbackTimer) clearTimeout(button._qFeedbackTimer);
  button._qFeedbackTimer = setTimeout(() => {
    delete button.dataset.feedback;
    button._qFeedbackTimer = null;
  }, 1800);
}

// 为容器绑定一次委托事件，处理代码块复制按钮与本地 file:// 定位/复制按钮。
export function attachCopyHandler(container) {
  if (!container || attachedContainers.has(container)) return;
  attachedContainers.add(container);

  container.addEventListener('click', async (event) => {
    const fileBtn = event.target.closest('.md-local-file-link');
    if (fileBtn && container.contains(fileBtn)) {
      const filePath = fileBtn.getAttribute('data-file-path') || '';
      if (!filePath) return;
      const canReveal =
        !event.shiftKey &&
        typeof window !== 'undefined' &&
        typeof window.desktopAPI?.revealLocalFile === 'function';
      if (canReveal) {
        try {
          const res = await window.desktopAPI.revealLocalFile(filePath);
          if (res?.ok) {
            flashLocalFileFeedback(fileBtn, '已定位');
            return;
          }
          await copyTextToClipboard(filePath);
          flashLocalFileFeedback(fileBtn, res?.reason === 'not_found' ? '文件不存在，已复制路径' : '无法定位，已复制路径');
          return;
        } catch {
          // Fall through to copy.
        }
      }
      try {
        await copyTextToClipboard(filePath);
        flashLocalFileFeedback(fileBtn, '已复制路径');
      } catch {
        flashLocalFileFeedback(fileBtn, '复制失败');
      }
      return;
    }

    const button = event.target.closest('.copy-code-btn');
    if (!button || !container.contains(button)) return;
    const block = button.closest('.code-block');
    const codeEl = block?.querySelector('pre code');
    if (!codeEl) return;

    const resetLabel = () => {
      button.textContent = '复制';
      button.classList.remove('is-copied', 'is-error');
    };

    try {
      await copyTextToClipboard(codeEl.textContent || '');
      button.textContent = '已复制';
      button.classList.remove('is-error');
      button.classList.add('is-copied');
      setTimeout(resetLabel, 1600);
    } catch {
      button.textContent = '复制失败';
      button.classList.remove('is-copied');
      button.classList.add('is-error');
      setTimeout(resetLabel, 1400);
    }
  });
}
