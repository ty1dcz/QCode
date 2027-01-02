// Interactive SVG Squarified Treemap for Session Context Token Breakdown.
// Vanilla ESM browser JS, zero external dependencies, strictly XSS-safe DOM
// (createElement / createElementNS / textContent only; never innerHTML).

const SVG_NS = 'http://www.w3.org/2000/svg';
const TREEMAP_WIDTH = 460;
const TREEMAP_HEIGHT = 220;
const LARGE_TOOL_TOKEN_THRESHOLD = 1500;

const FIXED_SEGMENT_KEYS = new Set([
  'systemPrompt',
  'contextFiles',
  'longTermMemory',
  'activeTools',
  'compaction',
]);

const SEGMENT_META = {
  systemPrompt: { label: '系统提示词', color: 'var(--accent, #5b9cf0)' },
  contextFiles: { label: '上下文文件', color: 'var(--followup, #a78bfa)' },
  longTermMemory: { label: '长期记忆', color: 'var(--steer, #4bb8a8)' },
  activeTools: { label: '激活工具', color: 'var(--warning, #f59e42)' },
  compaction: { label: '压缩摘要', color: 'var(--text-muted, #9b958d)' },
  conversation: { label: '对话消息', color: 'var(--ok, #5cc493)' },
  toolResults: { label: '工具结果', color: 'var(--danger, #f07a72)' },
};

const ROLE_META = {
  user: { label: '用户', color: 'var(--ok, #5cc493)' },
  assistant: { label: '助手', color: '#45a37e' },
  toolResult: { label: '工具结果', color: 'var(--danger, #f07a72)' },
  tool: { label: '工具结果', color: 'var(--danger, #f07a72)' },
  compactionSummary: { label: '压缩摘要', color: 'var(--text-muted, #9b958d)' },
  compaction: { label: '压缩摘要', color: 'var(--text-muted, #9b958d)' },
  turn: { label: '对话回合', color: '#45a37e' },
};

let uidCounter = 0;

function nextUid(prefix) {
  uidCounter += 1;
  return `${prefix}-${uidCounter}`;
}

function el(tag, styles = {}, text = null) {
  const node = document.createElement(tag);
  if (styles && typeof styles === 'object') {
    Object.assign(node.style, styles);
  }
  if (text !== null && text !== undefined) {
    node.textContent = String(text);
  }
  return node;
}

function svgEl(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) {
        node.setAttribute(k, String(v));
      }
    }
  }
  if (text !== null && text !== undefined) {
    node.textContent = String(text);
  }
  return node;
}

function formatCompactTokens(value) {
  const n = Number(value) || 0;
  if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

function formatFullNum(value) {
  const n = Number(value) || 0;
  return Math.round(n).toLocaleString('en-US');
}

function truncateText(text, maxChars) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean || maxChars <= 0) return '';
  if (clean.length <= maxChars) return clean;
  if (maxChars === 1) return '…';
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function makeActionBtn(label, { tone = 'neutral', disabled = false, title = '', onClick } = {}) {
  const toneMap = {
    neutral: {
      border: '1px solid var(--border-strong, #3b3834)',
      background: 'var(--bg-elevated, #1c1b19)',
      color: 'var(--text, #ecebe8)',
    },
    accent: {
      border: '1px solid var(--accent-border, rgba(91,156,240,0.34))',
      background: 'var(--accent-soft, rgba(91,156,240,0.13))',
      color: 'var(--accent-text, #8bbcf7)',
    },
    warning: {
      border: '1px solid var(--warning-border, rgba(245,158,66,0.34))',
      background: 'var(--warning-soft, rgba(245,158,66,0.12))',
      color: 'var(--warning, #f59e42)',
    },
    danger: {
      border: '1px solid var(--danger-border, rgba(240,122,114,0.34))',
      background: 'var(--danger-soft, rgba(240,122,114,0.12))',
      color: 'var(--danger, #f07a72)',
    },
  };
  const palette = toneMap[tone] || toneMap.neutral;
  const btn = el('button', {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '4px',
    height: '24px',
    padding: '0 8px',
    borderRadius: '4px',
    border: palette.border,
    background: palette.background,
    color: palette.color,
    fontSize: '11px',
    fontWeight: '500',
    lineHeight: '1',
    whiteSpace: 'nowrap',
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? '0.45' : '1',
  }, label);
  btn.type = 'button';
  btn.disabled = Boolean(disabled);
  if (title) btn.title = title;
  if (typeof onClick === 'function') {
    btn.addEventListener('click', onClick);
  }
  return btn;
}

// ============================================================================
// 1. Bruls-Huizing-van Wijk Squarified Treemap Algorithm
// ============================================================================

function worstAspectRatio(row, shortSide) {
  if (!row.length || shortSide <= 0) return Infinity;
  let sum = 0;
  let maxArea = -Infinity;
  let minArea = Infinity;
  for (let i = 0; i < row.length; i += 1) {
    const area = row[i]._area;
    sum += area;
    if (area > maxArea) maxArea = area;
    if (area < minArea) minArea = area;
  }
  if (sum <= 0 || minArea <= 0) return Infinity;
  const w2 = shortSide * shortSide;
  const s2 = sum * sum;
  return Math.max((w2 * maxArea) / s2, s2 / (w2 * minArea));
}

/**
 * Compute layout rectangles using the Bruls-Huizing-van Wijk Squarified Treemap algorithm.
 *
 * @template T
 * @param {Array<T & { value: number }>} items
 * @param {{ x?: number, y?: number, width?: number, height?: number }} [bounds]
 * @returns {Array<T & { value: number, rect: { x: number, y: number, width: number, height: number } }>}
 */
export function computeSquarifiedTreemap(items, { x = 0, y = 0, width = 400, height = 220 } = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const boxW = Number(width);
  const boxH = Number(height);
  const boxX = Number(x) || 0;
  const boxY = Number(y) || 0;
  if (!Number.isFinite(boxW) || !Number.isFinite(boxH) || boxW <= 0 || boxH <= 0) {
    return [];
  }

  const valid = [];
  let totalValue = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    const val = Number(item.value);
    if (!Number.isFinite(val) || val <= 0) continue;
    valid.push({ _raw: item, _val: val, _area: 0 });
    totalValue += val;
  }
  if (valid.length === 0 || totalValue <= 0) return [];

  valid.sort((a, b) => b._val - a._val);

  const totalArea = boxW * boxH;
  for (let i = 0; i < valid.length; i += 1) {
    valid[i]._area = (valid[i]._val / totalValue) * totalArea;
  }

  const rem = { x: boxX, y: boxY, width: boxW, height: boxH };
  const output = [];

  function layoutRow(row) {
    if (!row.length) return;
    let rowSum = 0;
    for (let i = 0; i < row.length; i += 1) {
      rowSum += row[i]._area;
    }
    if (rowSum <= 0 || rem.width <= 0 || rem.height <= 0) return;

    if (rem.width >= rem.height) {
      // Lay out vertical strip along the left edge (fixed width, stacked vertically).
      const stripW = Math.min(rem.width, Math.max(0, rowSum / rem.height));
      let cursorY = rem.y;
      const limitY = rem.y + rem.height;
      for (let i = 0; i < row.length; i += 1) {
        const entry = row[i];
        const isLast = i === row.length - 1;
        const itemH = isLast
          ? Math.max(0, limitY - cursorY)
          : Math.max(0, (entry._area / rowSum) * rem.height);
        output.push({
          ...entry._raw,
          rect: {
            x: rem.x,
            y: cursorY,
            width: stripW,
            height: itemH,
          },
        });
        cursorY += itemH;
      }
      rem.x += stripW;
      rem.width = Math.max(0, rem.width - stripW);
    } else {
      // Lay out horizontal strip along the top edge (fixed height, stacked horizontally).
      const stripH = Math.min(rem.height, Math.max(0, rowSum / rem.width));
      let cursorX = rem.x;
      const limitX = rem.x + rem.width;
      for (let i = 0; i < row.length; i += 1) {
        const entry = row[i];
        const isLast = i === row.length - 1;
        const itemW = isLast
          ? Math.max(0, limitX - cursorX)
          : Math.max(0, (entry._area / rowSum) * rem.width);
        output.push({
          ...entry._raw,
          rect: {
            x: cursorX,
            y: rem.y,
            width: itemW,
            height: stripH,
          },
        });
        cursorX += itemW;
      }
      rem.y += stripH;
      rem.height = Math.max(0, rem.height - stripH);
    }
  }

  let row = [];
  let idx = 0;
  while (idx < valid.length) {
    const candidate = valid[idx];
    const shortSide = Math.min(rem.width, rem.height);
    if (shortSide <= 0) break;

    if (row.length === 0) {
      row.push(candidate);
      idx += 1;
      continue;
    }

    const currentWorst = worstAspectRatio(row, shortSide);
    const nextRow = row.concat(candidate);
    const nextWorst = worstAspectRatio(nextRow, shortSide);
    if (nextWorst <= currentWorst) {
      row = nextRow;
      idx += 1;
    } else {
      layoutRow(row);
      row = [];
    }
  }

  if (row.length > 0) {
    layoutRow(row);
  }

  return output;
}

// ============================================================================
// 2. Context Breakdown Normalization & Interactive Treemap Renderer
// ============================================================================

function normalizeEntryIds(block) {
  if (Array.isArray(block?.entryIds)) {
    return block.entryIds.filter((id) => id !== undefined && id !== null && String(id) !== '');
  }
  if (block?.entryId !== undefined && block?.entryId !== null && String(block.entryId) !== '') {
    return [block.entryId];
  }
  return [];
}

function normalizeToolCallIds(block) {
  if (Array.isArray(block?.toolCallIds)) {
    return block.toolCallIds.filter((id) => id !== undefined && id !== null && String(id) !== '');
  }
  if (block?.toolCallId !== undefined && block?.toolCallId !== null && String(block.toolCallId) !== '') {
    return [block.toolCallId];
  }
  return [];
}

function isToolTurnBlock(block) {
  if (!block || typeof block !== 'object') return false;
  if (normalizeToolCallIds(block).length > 0) return true;
  const role = String(block.role || block.kind || '').toLowerCase();
  return role === 'toolresult' || role === 'tool' || role === 'toolresults';
}

function resolveTurnBlockVisual(block) {
  const role = String(block?.role || block?.kind || 'turn');
  const toolCallIds = normalizeToolCallIds(block);
  if (role === 'toolResult' || role === 'tool' || role === 'toolResults' || (block?.kind === 'toolResult')) {
    return ROLE_META.toolResult;
  }
  if (ROLE_META[role]) {
    return ROLE_META[role];
  }
  if (toolCallIds.length > 0) {
    return ROLE_META.toolResult;
  }
  return ROLE_META.turn;
}

function collectLargeToolCallIds(turnBlocks) {
  if (!Array.isArray(turnBlocks)) return [];
  const seen = new Set();
  const ids = [];
  for (const block of turnBlocks) {
    if (!block || typeof block !== 'object') continue;
    const isStubbed = Boolean(block.stubbed || block.isStubbed);
    const isPruned = Boolean(block.pruned || block.isPruned);
    if (isStubbed || isPruned) continue;
    const tokens = Number(block.estimatedTokens ?? block.tokens ?? 0);
    if (!Number.isFinite(tokens) || tokens < LARGE_TOOL_TOKEN_THRESHOLD) continue;
    if (!isToolTurnBlock(block)) continue;
    const tcIds = normalizeToolCallIds(block);
    for (const id of tcIds) {
      const key = String(id);
      if (seen.has(key)) continue;
      seen.add(key);
      ids.push(id);
    }
  }
  return ids;
}

function buildTreemapItems(breakdown) {
  const segments = Array.isArray(breakdown?.segments) ? breakdown.segments : [];
  const turnBlocks = Array.isArray(breakdown?.turnBlocks) ? breakdown.turnBlocks : [];
  const hasTurnBlocks = turnBlocks.length > 0;
  const items = [];

  for (const seg of segments) {
    if (!seg || typeof seg !== 'object') continue;
    const key = String(seg.key || 'other');
    const isFixed = FIXED_SEGMENT_KEYS.has(key);
    // When individual turnBlocks are present, replace aggregate conversation/toolResults
    // segments with the granular turnBlocks so tokens are not double-counted.
    if (hasTurnBlocks && !isFixed) continue;

    const tokens = Number(seg.tokens ?? seg.estimatedTokens ?? 0);
    if (!Number.isFinite(tokens) || tokens <= 0) continue;

    const meta = SEGMENT_META[key] || { label: seg.label || key, color: 'var(--text-muted, #9b958d)' };
    items.push({
      uid: `seg:${key}`,
      value: tokens,
      tokens,
      isFixed: true,
      kind: key,
      roleLabel: meta.label,
      shortLabel: meta.label,
      color: meta.color,
      preview: seg.preview || `${seg.label || meta.label}（固定上下文开销，不支持单回合裁剪）`,
      entryIds: [],
      toolCallIds: [],
      isStubbed: false,
      raw: seg,
    });
  }

  for (let i = 0; i < turnBlocks.length; i += 1) {
    const block = turnBlocks[i];
    if (!block || typeof block !== 'object') continue;
    if (block.pruned || block.isPruned) continue;
    const tokens = Number(block.estimatedTokens ?? block.tokens ?? 0);
    if (!Number.isFinite(tokens) || tokens <= 0) continue;

    const entryIds = normalizeEntryIds(block);
    const toolCallIds = normalizeToolCallIds(block);
    const isStubbed = Boolean(block.stubbed || block.isStubbed);
    const visual = resolveTurnBlockVisual(block);
    const blockRole = String(block.role || block.kind || 'turn');
    const labelText = block.label || block.title || block.toolName || visual.label;
    const shortLabel = isStubbed ? `[精简] ${labelText}` : labelText;
    const preview = String(block.preview || block.summary || block.text || '').trim()
      || `${visual.label} · ${formatFullNum(tokens)} tokens`;

    items.push({
      uid: `turn:${block.id || block.blockId || i}`,
      value: tokens,
      tokens,
      isFixed: false,
      kind: blockRole,
      roleLabel: visual.label,
      shortLabel,
      color: visual.color,
      preview,
      entryIds,
      toolCallIds,
      isStubbed,
      raw: block,
    });
  }

  return items;
}

/**
 * Render an interactive SVG Squarified Treemap + action bar + turn detail/prune card.
 *
 * @param {Object} breakdown - Payload from `/api/sessions/:id/context-breakdown`.
 * @param {{
 *   onPruneEntries?: (entryIds: Array<string>) => void,
 *   onStubTools?: (toolCallIds: Array<string>) => void,
 *   onRestoreAll?: () => void,
 *   isStreaming?: boolean,
 * }} [options]
 * @returns {HTMLElement}
 */
export function renderContextTreemap(
  breakdown,
  { onPruneEntries, onStubTools, onRestoreAll, isStreaming = false } = {}
) {
  const root = el('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    width: '100%',
  });
  root.className = 'ctx-treemap-root';

  if (!breakdown || typeof breakdown !== 'object') {
    root.appendChild(el('div', {
      padding: '12px',
      borderRadius: '6px',
      border: '1px solid var(--border, #2c2a27)',
      background: 'var(--bg-surface, #151413)',
      color: 'var(--text-muted, #9b958d)',
      fontSize: '11.5px',
    }, '暂无上下文树图数据。'));
    return root;
  }

  const turnBlocks = Array.isArray(breakdown.turnBlocks) ? breakdown.turnBlocks : [];
  const prunedCount = Number(breakdown.prunedCount || 0);
  const stubbedCount = Number(breakdown.stubbedCount || 0);
  const contextWindowTokens = Number(breakdown.contextWindowTokens || 0);
  const items = buildTreemapItems(breakdown);
  const itemsSumTokens = items.reduce((sum, item) => sum + item.tokens, 0);
  const totalTokens = Number(
    breakdown.totalTokens
    ?? breakdown.totalEstimatedTokens
    ?? breakdown.contextTokens
    ?? itemsSumTokens
  ) || itemsSumTokens;
  const shareDenom = totalTokens > 0 ? totalTokens : (itemsSumTokens > 0 ? itemsSumTokens : 1);

  // --- Top Action Bar ---
  const actionBar = el('div', {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '6px 8px',
    padding: '6px 8px',
    borderRadius: '6px',
    border: '1px solid var(--border, #2c2a27)',
    background: 'var(--bg-elevated, #1c1b19)',
  });

  const statsGroup = el('div', {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
    fontFamily: 'var(--font-mono, monospace)',
    fontSize: '11px',
    fontVariantNumeric: 'tabular-nums',
  });

  const totalText = contextWindowTokens > 0
    ? `${formatCompactTokens(totalTokens)} / ${formatCompactTokens(contextWindowTokens)} tok`
    : `${formatCompactTokens(totalTokens)} tok`;
  statsGroup.appendChild(el('span', {
    color: 'var(--text, #ecebe8)',
    fontWeight: '600',
  }, totalText));

  const counterText = `裁剪 ${prunedCount} · 精简 ${stubbedCount}`;
  statsGroup.appendChild(el('span', {
    padding: '1px 6px',
    borderRadius: '999px',
    border: '1px solid var(--border-strong, #3b3834)',
    background: 'var(--bg-surface, #151413)',
    color: (prunedCount > 0 || stubbedCount > 0)
      ? 'var(--accent-text, #8bbcf7)'
      : 'var(--text-muted, #9b958d)',
    fontSize: '10.5px',
  }, counterText));

  const btnGroup = el('div', {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
  });

  const largeToolCallIds = collectLargeToolCallIds(turnBlocks);
  const stubLargeBtn = makeActionBtn('精简大工具输出 (>1500 tok)', {
    tone: 'warning',
    disabled: isStreaming || largeToolCallIds.length === 0 || typeof onStubTools !== 'function',
    title: isStreaming
      ? '生成中暂不可操作'
      : (largeToolCallIds.length > 0
        ? `将精简 ${largeToolCallIds.length} 个 ≥${LARGE_TOOL_TOKEN_THRESHOLD} tok 的工具输出`
        : `暂无 ≥${LARGE_TOOL_TOKEN_THRESHOLD} tok 的未精简工具输出`),
    onClick: () => {
      if (isStreaming || largeToolCallIds.length === 0 || typeof onStubTools !== 'function') return;
      onStubTools(largeToolCallIds);
    },
  });
  btnGroup.appendChild(stubLargeBtn);

  if (prunedCount > 0 || stubbedCount > 0) {
    const restoreBtn = makeActionBtn('恢复已裁剪', {
      tone: 'accent',
      disabled: isStreaming || typeof onRestoreAll !== 'function',
      title: isStreaming ? '生成中暂不可恢复' : '恢复所有已裁剪回合与已精简工具输出',
      onClick: () => {
        if (isStreaming || typeof onRestoreAll !== 'function') return;
        onRestoreAll();
      },
    });
    btnGroup.appendChild(restoreBtn);
  }

  actionBar.append(statsGroup, btnGroup);
  root.appendChild(actionBar);

  // --- Empty Treemap Guard ---
  const layoutNodes = computeSquarifiedTreemap(items, {
    x: 0,
    y: 0,
    width: TREEMAP_WIDTH,
    height: TREEMAP_HEIGHT,
  });

  if (layoutNodes.length === 0) {
    root.appendChild(el('div', {
      padding: '18px 12px',
      borderRadius: '6px',
      border: '1px solid var(--border, #2c2a27)',
      background: 'var(--bg-surface, #151413)',
      color: 'var(--text-muted, #9b958d)',
      fontSize: '11.5px',
      textAlign: 'center',
    }, '当前上下文无可可视化占用项。'));
    return root;
  }

  // --- SVG Squarified Treemap ---
  const svgWrap = el('div', {
    borderRadius: '6px',
    border: '1px solid var(--border, #2c2a27)',
    background: 'var(--bg-surface, #151413)',
    overflow: 'hidden',
    lineHeight: '0',
  });

  const svg = svgEl('svg', {
    viewBox: `0 0 ${TREEMAP_WIDTH} ${TREEMAP_HEIGHT}`,
    role: 'img',
    'aria-label': '上下文 Token 占用树图',
    preserveAspectRatio: 'none',
    width: '100%',
  });
  Object.assign(svg.style, {
    display: 'block',
    width: '100%',
    height: 'auto',
    userSelect: 'none',
  });

  const defs = svgEl('defs');
  svg.appendChild(defs);

  const detailHost = el('div', { display: 'none' });
  let selectedUid = null;
  const rectByUid = new Map();

  function renderDetailCard(node) {
    while (detailHost.firstChild) {
      detailHost.removeChild(detailHost.firstChild);
    }
    if (!node) {
      detailHost.style.display = 'none';
      return;
    }

    detailHost.style.display = 'block';
    const card = el('div', {
      display: 'flex',
      flexDirection: 'column',
      gap: '7px',
      padding: '9px 10px',
      borderRadius: '6px',
      border: '1px solid var(--border-strong, #3b3834)',
      background: 'var(--bg-elevated, #1c1b19)',
    });

    const topRow = el('div', {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '8px',
    });

    const metaLeft = el('div', {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: '6px',
      minWidth: '0',
    });

    const swatch = el('span', {
      width: '9px',
      height: '9px',
      borderRadius: '2px',
      background: node.color,
      flexShrink: '0',
    });
    const roleEl = el('span', {
      fontSize: '12px',
      fontWeight: '600',
      color: 'var(--text, #ecebe8)',
    }, node.roleLabel);

    const sharePct = (node.tokens / shareDenom) * 100;
    const shareText = contextWindowTokens > 0
      ? `${formatFullNum(node.tokens)} tok · ${sharePct.toFixed(1)}% (窗口 ${((node.tokens / contextWindowTokens) * 100).toFixed(1)}%)`
      : `${formatFullNum(node.tokens)} tok · ${sharePct.toFixed(1)}%`;

    const shareEl = el('span', {
      fontFamily: 'var(--font-mono, monospace)',
      fontSize: '11px',
      fontVariantNumeric: 'tabular-nums',
      color: 'var(--text-secondary, #c4bfb7)',
    }, shareText);

    metaLeft.append(swatch, roleEl, shareEl);

    const closeBtn = el('button', {
      width: '20px',
      height: '20px',
      borderRadius: '4px',
      color: 'var(--text-muted, #9b958d)',
      fontSize: '13px',
      lineHeight: '1',
      flexShrink: '0',
      cursor: 'pointer',
    }, '×');
    closeBtn.type = 'button';
    closeBtn.title = '收起详情';
    closeBtn.setAttribute('aria-label', '收起详情');
    closeBtn.addEventListener('click', () => {
      selectNode(null);
    });

    topRow.append(metaLeft, closeBtn);
    card.appendChild(topRow);

    const previewBox = el('div', {
      fontSize: '11.5px',
      lineHeight: '1.45',
      color: 'var(--text-secondary, #c4bfb7)',
      background: 'var(--bg-surface, #151413)',
      border: '1px solid var(--border-subtle, #23211e)',
      borderRadius: '4px',
      padding: '6px 8px',
      maxHeight: '72px',
      overflowY: 'auto',
      wordBreak: 'break-word',
      whiteSpace: 'pre-wrap',
    }, node.preview);
    card.appendChild(previewBox);

    const bottomRow = el('div', {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '6px 10px',
    });

    const atomicText = node.isFixed
      ? '固定开销 · 不可单回合裁剪'
      : `原子条目: ${node.entryIds.length}${node.isStubbed ? ' · 已精简' : ''}`;
    bottomRow.appendChild(el('span', {
      fontFamily: 'var(--font-mono, monospace)',
      fontSize: '10.5px',
      color: 'var(--text-muted, #9b958d)',
    }, atomicText));

    const actions = el('div', {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: '6px',
    });

    const pruneDisabled = isStreaming || node.isFixed || node.entryIds.length === 0 || typeof onPruneEntries !== 'function';
    const pruneBtn = makeActionBtn('裁剪此回合', {
      tone: 'danger',
      disabled: pruneDisabled,
      title: node.isFixed
        ? '固定上下文段落不支持单回合裁剪'
        : (isStreaming ? '生成中暂不可裁剪' : '从当前上下文中裁剪此原子回合'),
      onClick: () => {
        if (pruneDisabled) return;
        onPruneEntries(node.entryIds);
      },
    });
    actions.appendChild(pruneBtn);

    if (node.toolCallIds && node.toolCallIds.length > 0) {
      const stubDisabled = isStreaming || node.isStubbed || typeof onStubTools !== 'function';
      const stubBtn = makeActionBtn('仅精简工具结果', {
        tone: 'warning',
        disabled: stubDisabled,
        title: node.isStubbed
          ? '该工具输出已精简'
          : (isStreaming ? '生成中暂不可精简' : `仅精简此回合中的 ${node.toolCallIds.length} 个工具输出`),
        onClick: () => {
          if (stubDisabled) return;
          onStubTools(node.toolCallIds);
        },
      });
      actions.appendChild(stubBtn);
    }

    bottomRow.appendChild(actions);
    card.appendChild(bottomRow);
    detailHost.appendChild(card);
  }

  function selectNode(node) {
    const nextUid = node ? node.uid : null;
    if (selectedUid && rectByUid.has(selectedUid)) {
      const prevRect = rectByUid.get(selectedUid);
      prevRect.setAttribute('stroke', 'var(--bg-surface, #151413)');
      prevRect.setAttribute('stroke-width', '1.5');
    }
    selectedUid = nextUid;
    if (selectedUid && rectByUid.has(selectedUid)) {
      const currRect = rectByUid.get(selectedUid);
      currRect.setAttribute('stroke', 'var(--text, #ecebe8)');
      currRect.setAttribute('stroke-width', '2');
    }
    renderDetailCard(node);
  }

  for (const node of layoutNodes) {
    const { rect } = node;
    const sharePct = (node.tokens / shareDenom) * 100;
    const clipId = nextUid('tm-clip');
    const clipPath = svgEl('clipPath', { id: clipId });
    clipPath.appendChild(svgEl('rect', {
      x: rect.x + 1,
      y: rect.y + 1,
      width: Math.max(0, rect.width - 2),
      height: Math.max(0, rect.height - 2),
      rx: '2',
    }));
    defs.appendChild(clipPath);

    const group = svgEl('g', {
      role: 'button',
      tabindex: '0',
      'aria-label': `${node.roleLabel} ${node.shortLabel} ${formatFullNum(node.tokens)} tokens`,
      'data-treemap-uid': node.uid,
    });
    group.style.cursor = 'pointer';

    const title = svgEl('title', {}, `${node.roleLabel} · ${node.shortLabel}\n${formatFullNum(node.tokens)} tok (${sharePct.toFixed(1)}%)\n${truncateText(node.preview, 120)}`);
    group.appendChild(title);

    const box = svgEl('rect', {
      x: rect.x.toFixed(2),
      y: rect.y.toFixed(2),
      width: Math.max(0, rect.width).toFixed(2),
      height: Math.max(0, rect.height).toFixed(2),
      rx: '2.5',
      fill: node.color,
      'fill-opacity': node.isStubbed ? '0.48' : '0.92',
      stroke: 'var(--bg-surface, #151413)',
      'stroke-width': '1.5',
    });
    rectByUid.set(node.uid, box);
    group.appendChild(box);

    if (rect.width >= 42 && rect.height >= 20) {
      const labelGroup = svgEl('g', { 'clip-path': `url(#${clipId})` });
      labelGroup.style.pointerEvents = 'none';

      const maxChars = Math.max(2, Math.floor((rect.width - 10) / 7));
      const primaryLabel = truncateText(node.shortLabel, maxChars);
      const showSub = rect.width >= 56 && rect.height >= 34;

      const labelText = svgEl('text', {
        x: (rect.x + 5).toFixed(2),
        y: (rect.y + (showSub ? 14 : Math.min(rect.height / 2 + 4, 15))).toFixed(2),
        fill: '#151413',
        'font-size': '10.5',
        'font-weight': '600',
        'font-family': 'var(--font-sans, system-ui, sans-serif)',
      }, primaryLabel);
      labelGroup.appendChild(labelText);

      if (showSub) {
        const subText = `${formatCompactTokens(node.tokens)} (${sharePct >= 10 ? Math.round(sharePct) : sharePct.toFixed(1)}%)`;
        labelGroup.appendChild(svgEl('text', {
          x: (rect.x + 5).toFixed(2),
          y: (rect.y + 27).toFixed(2),
          fill: 'rgba(21, 20, 19, 0.82)',
          'font-size': '9.5',
          'font-weight': '500',
          'font-family': 'var(--font-mono, monospace)',
        }, truncateText(subText, Math.max(3, Math.floor((rect.width - 10) / 5.8)))));
      }

      group.appendChild(labelGroup);
    }

    const handleActivate = () => selectNode(node);
    group.addEventListener('click', handleActivate);
    group.addEventListener('keydown', (evt) => {
      if (evt.key === 'Enter' || evt.key === ' ') {
        evt.preventDefault();
        handleActivate();
      }
    });

    svg.appendChild(group);
  }

  svgWrap.appendChild(svg);
  root.appendChild(svgWrap);
  root.appendChild(detailHost);
  return root;
}
