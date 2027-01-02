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

const LATEX_SYMBOLS = Object.freeze({
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', iota: 'ι', kappa: 'κ', lambda: 'λ',
  mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ',
  upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  infty: '∞', pm: '±', mp: '∓', times: '×', div: '÷', cdot: '·',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈',
  equiv: '≡', sim: '∼', propto: '∝', subset: '⊂', subseteq: '⊆', supset: '⊃',
  in: '∈', notin: '∉', cup: '∪', cap: '∩', emptyset: '∅', forall: '∀', exists: '∃',
  nabla: '∇', partial: '∂', sum: '∑', prod: '∏', int: '∫',
  to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐',
  leftrightarrow: '↔', Leftrightarrow: '⇔', mapsto: '↦',
  ldots: '…', cdots: '⋯', therefore: '∴', because: '∵', deg: '°', angle: '∠'
});

/**
 * Lightweight, strictly XSS-safe LaTeX formatter for inline/display math expressions.
 * @param {string} rawTex
 * @returns {string}
 */
function formatMathTex(rawTex) {
  let s = escapeHtml(String(rawTex ?? '').trim());
  if (!s) return '';
  // Replace \frac{a}{b} (up to 3 nesting passes)
  for (let pass = 0; pass < 3; pass += 1) {
    const next = s.replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '<span class="math-frac"><span class="math-num">$1</span><span class="math-den">$2</span></span>');
    if (next === s) break;
    s = next;
  }
  // Replace \sqrt{x}
  s = s.replace(/\\sqrt\{([^{}]+)\}/g, '<span class="math-sqrt">√<span class="math-radicand">$1</span></span>');
  // Replace \text{...} / \mathrm{...} / \mathbf{...}
  s = s.replace(/\\(?:text|mathrm)\{([^{}]+)\}/g, '<span class="math-rm">$1</span>');
  s = s.replace(/\\(?:mathbf|boldsymbol)\{([^{}]+)\}/g, '<strong>$1</strong>');
  // Replace known Greek/math commands
  s = s.replace(/\\([a-zA-Z]+)/g, (m, name) => (LATEX_SYMBOLS[name] !== undefined ? LATEX_SYMBOLS[name] : m));
  // Superscripts & subscripts
  s = s.replace(/\^\{([^{}]+)\}/g, '<sup>$1</sup>');
  s = s.replace(/_\{([^{}]+)\}/g, '<sub>$1</sub>');
  s = s.replace(/\^([a-zA-Z0-9])/g, '<sup>$1</sup>');
  s = s.replace(/_([a-zA-Z0-9])/g, '<sub>$1</sub>');
  // Clean remaining escaped spaces/delimiters
  s = s.replace(/\\[,;:! ]/g, ' ').replace(/\\([{}()[\]|])/g, '$1');
  return s;
}

let mermaidMarkerSeq = 0;

/**
 * Zero-dependency SVG renderer for common Mermaid diagrams (`flowchart`/`graph` and `sequenceDiagram`).
 * Returns an SVG markup string or `null` if diagram syntax is unsupported (falling back to code block).
 * @param {string} rawCode
 * @returns {string | null}
 */
export function renderMermaidSvg(rawCode) {
  const lines = String(rawCode ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('%%'));
  if (!lines.length) return null;

  const first = lines[0];

  // 1. Sequence Diagram
  if (/^sequenceDiagram\b/i.test(first)) {
    const actors = [];
    const actorIndex = new Map();
    const ensureActor = (id, label) => {
      const key = id.trim();
      if (!key) return null;
      if (!actorIndex.has(key)) {
        actorIndex.set(key, actors.length);
        actors.push({ id: key, label: (label || key).trim() });
      } else if (label) {
        actors[actorIndex.get(key)].label = label.trim();
      }
      return actorIndex.get(key);
    };
    const messages = [];
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      const partMatch = line.match(/^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i);
      if (partMatch) {
        ensureActor(partMatch[1], partMatch[2] || partMatch[1]);
        continue;
      }
      const msgMatch = line.match(/^([A-Za-z0-9_.-]+)\s*(-->>|->>|-->|->|--x|-x)\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (msgMatch) {
        const fromIdx = ensureActor(msgMatch[1]);
        const toIdx = ensureActor(msgMatch[3]);
        if (fromIdx !== null && toIdx !== null) {
          messages.push({
            from: fromIdx,
            to: toIdx,
            dashed: msgMatch[2].startsWith('--'),
            label: msgMatch[4].trim()
          });
        }
      }
    }
    if (!actors.length) return null;
    const colW = 156;
    const padX = 28;
    const topY = 20;
    const boxH = 34;
    const rowH = 44;
    const svgW = Math.max(320, padX * 2 + actors.length * colW);
    const bodyStartY = topY + boxH + 24;
    const svgH = bodyStartY + Math.max(1, messages.length) * rowH + 26;
    const xOf = (idx) => padX + idx * colW + colW / 2;

    const arrowId = `mmd-arrow-${++mermaidMarkerSeq}`;
    const parts = [
      `<svg class="md-mermaid-svg" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Mermaid sequence diagram">`,
      `<defs><marker id="${arrowId}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" fill="currentColor"/></marker></defs>`
    ];
    for (let i = 0; i < actors.length; i += 1) {
      const cx = xOf(i);
      const bx = cx - 58;
      parts.push(`<line x1="${cx}" y1="${topY + boxH}" x2="${cx}" y2="${svgH - 16}" stroke="currentColor" stroke-opacity="0.28" stroke-dasharray="4 4"/>`);
      parts.push(`<rect x="${bx}" y="${topY}" width="116" height="${boxH}" rx="4" fill="var(--bg-elevated, #1c1b19)" stroke="currentColor" stroke-opacity="0.45"/>`);
      parts.push(`<text x="${cx}" y="${topY + 21}" text-anchor="middle" font-size="12" fill="currentColor">${escapeHtml(actors[i].label.slice(0, 18))}</text>`);
    }
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i];
      const y = bodyStartY + i * rowH;
      const x1 = xOf(m.from);
      const x2 = xOf(m.to);
      const dash = m.dashed ? ' stroke-dasharray="5 3"' : '';
      if (m.from === m.to) {
        parts.push(`<path d="M${x1},${y} L${x1 + 36},${y} L${x1 + 36},${y + 18} L${x1 + 4},${y + 18}" fill="none" stroke="currentColor" stroke-width="1.5"${dash} marker-end="url(#${arrowId})"/>`);
        parts.push(`<text x="${x1 + 42}" y="${y + 12}" font-size="11" fill="currentColor">${escapeHtml(m.label.slice(0, 32))}</text>`);
      } else {
        const mid = (x1 + x2) / 2;
        parts.push(`<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="currentColor" stroke-width="1.5"${dash} marker-end="url(#${arrowId})"/>`);
        parts.push(`<text x="${mid}" y="${y - 6}" text-anchor="middle" font-size="11" fill="currentColor">${escapeHtml(m.label.slice(0, 36))}</text>`);
      }
    }
    parts.push('</svg>');
    return parts.join('');
  }

  // 2. Flowchart / Graph (TD / TB / LR / RL / BT)
  const flowHead = first.match(/^(?:flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/i);
  if (!flowHead) return null;
  const dir = flowHead[1].toUpperCase();
  const horizontal = dir === 'LR' || dir === 'RL';
  const reversed = dir === 'RL' || dir === 'BT';

  const nodes = new Map();
  const edges = [];
  const parseNodeToken = (raw) => {
    const token = raw.trim();
    if (!token) return null;
    const shapeMatch = token.match(/^([A-Za-z0-9_.-]+)\s*(?:\(\((.+)\)\)|\(\[(.+)\]\)|\[(.+)\]|\((.+)\)|\{(.+)\})?$/);
    if (!shapeMatch) return null;
    const id = shapeMatch[1];
    let shape = 'rect';
    let label = id;
    if (shapeMatch[2] !== undefined) { shape = 'circle'; label = shapeMatch[2]; }
    else if (shapeMatch[3] !== undefined) { shape = 'stadium'; label = shapeMatch[3]; }
    else if (shapeMatch[4] !== undefined) { shape = 'rect'; label = shapeMatch[4]; }
    else if (shapeMatch[5] !== undefined) { shape = 'round'; label = shapeMatch[5]; }
    else if (shapeMatch[6] !== undefined) { shape = 'diamond'; label = shapeMatch[6]; }
    label = label.replace(/^["']|["']$/g, '').trim() || id;
    if (!nodes.has(id)) {
      nodes.set(id, { id, label, shape, order: nodes.size });
    } else if (label !== id) {
      const existing = nodes.get(id);
      existing.label = label;
      existing.shape = shape;
    }
    return id;
  };

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^(?:subgraph|end|classDef|class|style|linkStyle|click)\b/i.test(line)) continue;
    const edgeMatch = line.match(/^(.+?)\s*(-->|-.->|==>|---)\s*(?:\|([^|]+)\|\s*)?(.+?)$/);
    if (edgeMatch) {
      const fromId = parseNodeToken(edgeMatch[1]);
      const toId = parseNodeToken(edgeMatch[4]);
      if (fromId && toId) {
        edges.push({
          from: fromId,
          to: toId,
          dashed: edgeMatch[2] === '-.->',
          arrow: edgeMatch[2] !== '---',
          label: (edgeMatch[3] || '').trim()
        });
      }
      continue;
    }
    parseNodeToken(line);
  }

  if (!nodes.size) return null;

  // Assign topological layers (longest-path BFS with cycle guard)
  const indeg = new Map();
  const adj = new Map();
  for (const id of nodes.keys()) {
    indeg.set(id, 0);
    adj.set(id, []);
  }
  for (const e of edges) {
    adj.get(e.from)?.push(e.to);
    indeg.set(e.to, (indeg.get(e.to) || 0) + 1);
  }
  const layer = new Map();
  const queue = [];
  for (const [id, deg] of indeg.entries()) {
    if (deg === 0) {
      layer.set(id, 0);
      queue.push(id);
    }
  }
  if (!queue.length) {
    const firstId = nodes.keys().next().value;
    layer.set(firstId, 0);
    queue.push(firstId);
  }
  let guard = 0;
  while (queue.length && guard < nodes.size * 6) {
    guard += 1;
    const u = queue.shift();
    const uLayer = layer.get(u) || 0;
    for (const v of adj.get(u) || []) {
      const prev = layer.get(v);
      if (prev === undefined || prev < uLayer + 1) {
        layer.set(v, Math.min(nodes.size, uLayer + 1));
        queue.push(v);
      }
    }
  }
  for (const id of nodes.keys()) {
    if (!layer.has(id)) layer.set(id, 0);
  }

  const maxLayer = Math.max(...layer.values());
  const layers = Array.from({ length: maxLayer + 1 }, () => []);
  for (const node of nodes.values()) {
    const rawL = layer.get(node.id) || 0;
    const finalL = reversed ? maxLayer - rawL : rawL;
    layers[finalL].push(node);
  }

  const nodeW = 148;
  const nodeH = 42;
  const gapX = 48;
  const gapY = 52;
  const pad = 26;
  const maxCols = Math.max(1, ...layers.map((l) => l.length));
  const pos = new Map();

  if (horizontal) {
    const svgW = pad * 2 + layers.length * nodeW + Math.max(0, layers.length - 1) * gapX;
    const svgH = pad * 2 + maxCols * nodeH + Math.max(0, maxCols - 1) * gapY;
    layers.forEach((group, lIdx) => {
      const x = pad + lIdx * (nodeW + gapX);
      const totalH = group.length * nodeH + Math.max(0, group.length - 1) * gapY;
      const startY = (svgH - totalH) / 2;
      group.forEach((n, idx) => {
        pos.set(n.id, { x, y: startY + idx * (nodeH + gapY), cx: x + nodeW / 2, cy: startY + idx * (nodeH + gapY) + nodeH / 2 });
      });
    });
    return buildFlowchartSvg({ svgW, svgH, nodeW, nodeH, nodes, edges, pos, horizontal: true });
  }

  const svgW = Math.max(300, pad * 2 + maxCols * nodeW + Math.max(0, maxCols - 1) * gapX);
  const svgH = pad * 2 + layers.length * nodeH + Math.max(0, layers.length - 1) * gapY;
  layers.forEach((group, lIdx) => {
    const y = pad + lIdx * (nodeH + gapY);
    const totalW = group.length * nodeW + Math.max(0, group.length - 1) * gapX;
    const startX = (svgW - totalW) / 2;
    group.forEach((n, idx) => {
      const x = startX + idx * (nodeW + gapX);
      pos.set(n.id, { x, y, cx: x + nodeW / 2, cy: y + nodeH / 2 });
    });
  });
  return buildFlowchartSvg({ svgW, svgH, nodeW, nodeH, nodes, edges, pos, horizontal: false });
}

let mermaidFlowMarkerSeq = 0;

function buildFlowchartSvg({ svgW, svgH, nodeW, nodeH, nodes, edges, pos, horizontal }) {
  const flowArrowId = `mmd-flow-arrow-${++mermaidFlowMarkerSeq}`;
  const parts = [
    `<svg class="md-mermaid-svg" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Mermaid flowchart diagram">`,
    `<defs><marker id="${flowArrowId}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" fill="currentColor"/></marker></defs>`
  ];

  for (const e of edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    let x1 = a.cx;
    let y1 = a.cy;
    let x2 = b.cx;
    let y2 = b.cy;
    if (horizontal) {
      if (b.cx > a.cx) { x1 = a.x + nodeW; x2 = b.x; }
      else if (b.cx < a.cx) { x1 = a.x; x2 = b.x + nodeW; }
    } else {
      if (b.cy > a.cy) { y1 = a.y + nodeH; y2 = b.y; }
      else if (b.cy < a.cy) { y1 = a.y; y2 = b.y + nodeH; }
    }
    const dash = e.dashed ? ' stroke-dasharray="5 3"' : '';
    const marker = e.arrow ? ` marker-end="url(#${flowArrowId})"` : '';
    const mx = (x1 + x2) / 2;
    const my = (y1 + y2) / 2;
    const ctrlX = horizontal ? mx : x1;
    const ctrlY = horizontal ? y1 : my;
    parts.push(`<path d="M${x1},${y1} Q${ctrlX},${ctrlY} ${x2},${y2}" fill="none" stroke="currentColor" stroke-opacity="0.7" stroke-width="1.5"${dash}${marker}/>`);
    if (e.label) {
      parts.push(`<text x="${mx}" y="${my - 5}" text-anchor="middle" font-size="11" fill="currentColor" opacity="0.85">${escapeHtml(e.label.slice(0, 22))}</text>`);
    }
  }

  for (const n of nodes.values()) {
    const p = pos.get(n.id);
    if (!p) continue;
    if (n.shape === 'diamond') {
      const pts = `${p.cx},${p.y - 4} ${p.x + nodeW + 4},${p.cy} ${p.cx},${p.y + nodeH + 4} ${p.x - 4},${p.cy}`;
      parts.push(`<polygon points="${pts}" fill="var(--bg-elevated, #1c1b19)" stroke="currentColor" stroke-opacity="0.5"/>`);
    } else {
      const rx = n.shape === 'round' || n.shape === 'stadium' || n.shape === 'circle' ? 18 : 4;
      parts.push(`<rect x="${p.x}" y="${p.y}" width="${nodeW}" height="${nodeH}" rx="${rx}" fill="var(--bg-elevated, #1c1b19)" stroke="currentColor" stroke-opacity="0.5"/>`);
    }
    const shortLabel = n.label.length > 20 ? `${n.label.slice(0, 19)}…` : n.label;
    parts.push(`<text x="${p.cx}" y="${p.cy + 4}" text-anchor="middle" font-size="12" fill="currentColor">${escapeHtml(shortLabel)}</text>`);
  }

  parts.push('</svg>');
  return parts.join('');
}

function renderCodeBlock(rawLang, code) {
  const lang = sanitizeCodeLang(rawLang);
  const safeLang = escapeHtml(lang);
  const highlighted = highlightCode(code, lang);

  if (lang === 'mermaid') {
    const svg = renderMermaidSvg(code);
    if (svg) {
      return (
        `<div class="code-block md-mermaid-block">` +
        `<div class="code-block-header">` +
        `<span class="code-lang">mermaid</span>` +
        `<div class="code-block-actions">` +
        `<button type="button" class="code-toggle-btn md-mermaid-toggle" aria-label="切换源码与图表">源码</button>` +
        `<button type="button" class="code-toggle-btn code-wrap-btn" aria-pressed="false" title="切换代码自动换行" aria-label="切换代码自动换行">换行</button>` +
        `<button type="button" class="copy-code-btn" aria-label="复制代码">复制</button>` +
        `</div>` +
        `</div>` +
        `<div class="md-mermaid-stage">${svg}</div>` +
        `<pre hidden><code class="lang-mermaid">${highlighted}</code></pre>` +
        `</div>`
      );
    }
  }

  const isPreviewable = lang === 'html' || lang === 'htm' || lang === 'svg';
  const previewBtnHtml = isPreviewable
    ? `<button type="button" class="code-toggle-btn md-artifact-preview-btn" data-preview-lang="${safeLang}" aria-label="预览渲染效果">预览</button>`
    : '';

  return (
    `<div class="code-block">` +
    `<div class="code-block-header">` +
    `<span class="code-lang">${safeLang}</span>` +
    `<div class="code-block-actions">` +
    `${previewBtnHtml}` +
    `<button type="button" class="code-toggle-btn code-wrap-btn" aria-pressed="false" title="切换代码自动换行" aria-label="切换代码自动换行">换行</button>` +
    `<button type="button" class="copy-code-btn" aria-label="复制代码">复制</button>` +
    `</div>` +
    `</div>` +
    `<pre><code class="lang-${safeLang}">${highlighted}</code></pre>` +
    (isPreviewable ? `<div class="md-artifact-preview-host" hidden></div>` : '') +
    `</div>`
  );
}

// 行内 Markdown 解析：先移除潜在空字节避免占位符冲突，再转义 HTML 并保护行内代码与安全链接。
export function renderInlineMarkdown(text) {
  const cleanedInput = String(text ?? '').replace(/\u0000/g, '');
  const codeTokens = [];
  const mathTokens = [];
  const linkTokens = [];

  // 先提取未转义文本里的行内代码，确保其中的反斜杠/HTML/语法标记原样安全转义。
  let src = cleanedInput.replace(/``([\s\S]+?)``|`([^`\n]+)`/g, (_, dbl, sng) => {
    const rawCode = dbl !== undefined ? dbl.trim() : sng;
    const token = `\u0000CODE${codeTokens.length}\u0000`;
    codeTokens.push(`<code>${escapeHtml(rawCode)}</code>`);
    return token;
  });

  // 行内 LaTeX 数学公式：\(...\) 或非货币形式的 $...$
  src = src.replace(/\\\(([^)\n]+?)\\\)/g, (_, tex) => {
    const token = `\u0000MATH${mathTokens.length}\u0000`;
    mathTokens.push(`<span class="md-math-inline">${formatMathTex(tex)}</span>`);
    return token;
  });
  src = src.replace(/(^|[^\\$])\$([^\s$](?:[^$\n]*?[^\s$])?)\$(?!\d)/g, (full, prefix, tex) => {
    // 跳过纯数字货币（如 $100）
    if (/^\d+(?:[.,]\d+)?$/.test(tex.trim())) return full;
    const token = `\u0000MATH${mathTokens.length}\u0000`;
    mathTokens.push(`<span class="md-math-inline">${formatMathTex(tex)}</span>`);
    return `${prefix}${token}`;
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
  html = html.replace(/\u0000MATH(\d+)\u0000/g, (_, idx) => mathTokens[Number(idx)] || '');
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

    // Display LaTeX block ($$ ... $$ or \[ ... \])
    const singleDisplayMath = line.match(/^\s*\$\$(.+?)\$\$\s*$/) || line.match(/^\s*\\\[(.+?)\\\]\s*$/);
    if (singleDisplayMath) {
      flushParagraph();
      closeListsTo(0);
      html += `<div class="md-math-block">${formatMathTex(singleDisplayMath[1])}</div>`;
      i += 1;
      continue;
    }
    if (/^\s*\$\$\s*$/.test(line) || /^\s*\\\[\s*$/.test(line)) {
      flushParagraph();
      closeListsTo(0);
      const closeMathRe = /^\s*\$\$\s*$/.test(line) ? /^\s*\$\$\s*$/ : /^\s*\\\]\s*$/;
      const mathLines = [];
      i += 1;
      while (i < lines.length && !closeMathRe.test(lines[i])) {
        mathLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      html += `<div class="md-math-block">${formatMathTex(mathLines.join('\n'))}</div>`;
      continue;
    }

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

/**
 * Split streaming Markdown text into stable committed top-level blocks + trailing active tail.
 * Ensures fenced code blocks (` ``` ` / `~~~`) and display math (`$$`) are never split mid-block.
 * @param {string} text
 * @returns {{ committed: string[], tail: string }}
 */
export function splitStableMarkdownBlocks(text) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!normalized) return { committed: [], tail: '' };
  const lines = normalized.split('\n');
  const committed = [];
  let blockLines = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let inMathBlock = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!inFence && !inMathBlock) {
      const fenceOpen = line.match(/^\s*(`{3,}|~{3,})/);
      if (fenceOpen) {
        inFence = true;
        fenceChar = fenceOpen[1][0];
        fenceLen = fenceOpen[1].length;
        blockLines.push(line);
        continue;
      }
      if (/^\s*\$\$\s*$/.test(line)) {
        inMathBlock = true;
        blockLines.push(line);
        continue;
      }
      if (!line.trim()) {
        if (blockLines.length > 0 && i < lines.length - 1) {
          committed.push(blockLines.join('\n'));
          blockLines = [];
        } else if (blockLines.length > 0) {
          blockLines.push(line);
        }
        continue;
      }
      blockLines.push(line);
    } else if (inFence) {
      blockLines.push(line);
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        if (i < lines.length - 1) {
          committed.push(blockLines.join('\n'));
          blockLines = [];
        }
      }
    } else if (inMathBlock) {
      blockLines.push(line);
      if (/^\s*\$\$\s*$/.test(line)) {
        inMathBlock = false;
        if (i < lines.length - 1) {
          committed.push(blockLines.join('\n'));
          blockLines = [];
        }
      }
    }
  }

  return {
    committed,
    tail: blockLines.join('\n')
  };
}

// 为容器绑定一次委托事件，处理代码块复制、Mermaid 源码切换、HTML/SVG 沙箱预览与本地 file:// 定位。
export function attachCopyHandler(container) {
  if (!container || attachedContainers.has(container)) return;
  attachedContainers.add(container);

  container.addEventListener('click', async (event) => {
    const mermaidToggle = event.target.closest('.md-mermaid-toggle');
    if (mermaidToggle && container.contains(mermaidToggle)) {
      const block = mermaidToggle.closest('.md-mermaid-block');
      const stage = block?.querySelector('.md-mermaid-stage');
      const pre = block?.querySelector('pre');
      if (stage && pre) {
        const showSource = !stage.hidden;
        stage.hidden = showSource;
        pre.hidden = !showSource;
        mermaidToggle.textContent = showSource ? '图表' : '源码';
      }
      return;
    }

    const wrapToggle = event.target.closest('.code-wrap-btn');
    if (wrapToggle && container.contains(wrapToggle)) {
      const block = wrapToggle.closest('.code-block');
      if (block) {
        const wrapped = block.classList.toggle('is-wrapped');
        wrapToggle.classList.toggle('is-active', wrapped);
        wrapToggle.setAttribute('aria-pressed', wrapped ? 'true' : 'false');
        wrapToggle.textContent = wrapped ? '不换行' : '换行';
      }
      return;
    }

    const previewToggle = event.target.closest('.md-artifact-preview-btn');
    if (previewToggle && container.contains(previewToggle)) {
      const block = previewToggle.closest('.code-block');
      const host = block?.querySelector('.md-artifact-preview-host');
      const codeEl = block?.querySelector('pre code');
      if (host && codeEl) {
        const willShow = host.hidden;
        host.hidden = !willShow;
        previewToggle.textContent = willShow ? '隐藏预览' : '预览';
        if (willShow && !host.querySelector('iframe')) {
          const lang = previewToggle.getAttribute('data-preview-lang') || 'html';
          const rawCode = codeEl.textContent || '';
          const iframe = document.createElement('iframe');
          iframe.className = 'md-preview-frame';
          iframe.setAttribute('sandbox', 'allow-scripts');
          iframe.setAttribute('referrerpolicy', 'no-referrer');
          iframe.setAttribute('title', '沙箱预览');
          iframe.srcdoc = lang === 'svg'
            ? `<!doctype html><html><body style="margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:transparent">${rawCode}</body></html>`
            : rawCode;
          host.appendChild(iframe);
        }
      }
      return;
    }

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
