// Interactive SVG visualizers for Session Tree DAG and Workspace Architecture Graph.
// Vanilla ESM browser JS, zero dependencies, strictly XSS-safe DOM (createElement / createElementNS / textContent).

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_ARCH_NODES = 80;
const ARCH_LAYER_CHIPS = ['全部', 'ai', 'core', 'runtime', 'routes', 'tools', 'cs-demo', 'ui'];
const ARCH_LAYER_ORDER = ['ui', 'entry', 'routes', 'tools', 'cs-demo', 'runtime', 'core', 'ai'];

let svgUidCounter = 0;

function nextUid(prefix) {
  svgUidCounter += 1;
  return `${prefix}-${svgUidCounter}`;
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
    for (const [key, value] of Object.entries(attrs)) {
      if (value !== undefined && value !== null) {
        node.setAttribute(key, String(value));
      }
    }
  }
  if (text !== null && text !== undefined) {
    node.textContent = String(text);
  }
  return node;
}

function truncateText(value, maxLen = 22) {
  const cleaned = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function buildEmptyBox(title, subtitle) {
  const box = el('div', {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '6px',
    padding: '28px 16px',
    textAlign: 'center',
    background: 'var(--bg-surface)',
    border: '1px solid var(--border)',
    borderRadius: '6px',
    color: 'var(--text-muted)',
  });

  const icon = svgEl('svg', {
    viewBox: '0 0 24 24',
    width: '24',
    height: '24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.6',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });
  icon.appendChild(svgEl('circle', { cx: '6', cy: '6', r: '3' }));
  icon.appendChild(svgEl('circle', { cx: '18', cy: '12', r: '3' }));
  icon.appendChild(svgEl('circle', { cx: '6', cy: '18', r: '3' }));
  icon.appendChild(svgEl('path', { d: 'M8.6 7.4 15.4 10.6' }));
  icon.appendChild(svgEl('path', { d: 'M8.6 16.6 15.4 13.4' }));

  const titleEl = el('div', {
    fontSize: '13px',
    fontWeight: '600',
    color: 'var(--text)',
  }, title);

  const subEl = el('div', {
    fontSize: '12px',
    color: 'var(--text-muted)',
    maxWidth: '320px',
    lineHeight: '1.5',
  }, subtitle);

  box.append(icon, titleEl, subEl);
  return box;
}

function makeButton(label, { primary = false, onClick } = {}) {
  const btn = el('button', {
    height: '26px',
    padding: '0 10px',
    borderRadius: '4px',
    border: primary ? '1px solid var(--accent)' : '1px solid var(--border-strong)',
    background: primary ? 'var(--accent-soft)' : 'var(--bg-elevated)',
    color: primary ? 'var(--accent)' : 'var(--text)',
    fontSize: '12px',
    fontWeight: '500',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  }, label);
  btn.type = 'button';
  if (typeof onClick === 'function') {
    btn.addEventListener('click', onClick);
  }
  return btn;
}

// ============================================================================
// 1. Session Tree DAG SVG Visualizer
// ============================================================================

function classifySessionEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return { kind: 'custom', shortLabel: 'entry', preview: '', isCompaction: false };
  }

  if (entry.type === 'compaction') {
    return {
      kind: 'compaction',
      shortLabel: 'compaction',
      preview: String(entry.summary || '上下文压缩点'),
      isCompaction: true,
    };
  }

  if (entry.type === 'branch_summary') {
    return {
      kind: 'branch_summary',
      shortLabel: 'branch',
      preview: String(entry.summary || '分支摘要'),
      isCompaction: false,
    };
  }

  if (entry.type === 'label') {
    return {
      kind: 'label',
      shortLabel: 'label',
      preview: String(entry.label || `#${String(entry.targetId || '').slice(0, 8)}`),
      isCompaction: false,
    };
  }

  if (entry.type === 'message') {
    const msg = entry.message || {};
    const role = msg.role || 'message';
    let text = '';
    if (typeof msg.content === 'string') {
      text = msg.content;
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .map((part) => (typeof part === 'string' ? part : part?.text || ''))
        .join(' ');
    }

    if (role === 'toolResult' || role === 'tool') {
      const toolName = msg.toolName || msg.name || 'tool';
      return {
        kind: 'tool',
        shortLabel: 'tool',
        preview: text ? `${toolName}: ${text}` : toolName,
        isCompaction: false,
      };
    }

    if (role === 'assistant') {
      if (!text.trim() && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
        const names = msg.toolCalls.map((tc) => tc.name || tc.function?.name || 'tool').join(', ');
        text = `调用 ${names}`;
      }
      return {
        kind: 'assistant',
        shortLabel: 'assistant',
        preview: text || 'assistant',
        isCompaction: false,
      };
    }

    if (role === 'user') {
      return {
        kind: 'user',
        shortLabel: 'user',
        preview: text || 'user',
        isCompaction: false,
      };
    }

    return {
      kind: String(role),
      shortLabel: String(role).slice(0, 10),
      preview: text || String(role),
      isCompaction: false,
    };
  }

  return {
    kind: 'custom',
    shortLabel: truncateText(entry.customType || entry.type || 'custom', 10),
    preview: typeof entry.data === 'string' ? entry.data : JSON.stringify(entry.data ?? ''),
    isCompaction: false,
  };
}

function getSessionKindColor(kind) {
  switch (kind) {
    case 'user':
      return 'var(--accent)';
    case 'assistant':
      return 'var(--ok)';
    case 'tool':
    case 'compaction':
      return 'var(--warning)';
    default:
      return 'var(--text-muted)';
  }
}

function computeSessionDagLayout(entries, leafId) {
  const byId = new Map();
  const validEntries = [];
  for (const entry of entries) {
    if (entry && typeof entry.id === 'string' && entry.id && !byId.has(entry.id)) {
      byId.set(entry.id, entry);
      validEntries.push(entry);
    }
  }

  const activeSet = new Set();
  const activeEdges = new Set();
  let cursor = typeof leafId === 'string' ? leafId : null;
  let guard = 0;
  while (cursor && byId.has(cursor) && guard++ < validEntries.length + 5) {
    activeSet.add(cursor);
    const parentId = byId.get(cursor)?.parentId;
    if (parentId && byId.has(parentId)) {
      activeEdges.add(`${parentId}\0${cursor}`);
    }
    cursor = parentId;
  }

  const childrenMap = new Map();
  const roots = [];
  for (const entry of validEntries) {
    const parentId = entry.parentId;
    if (!parentId || !byId.has(parentId) || parentId === entry.id) {
      roots.push(entry);
    } else {
      if (!childrenMap.has(parentId)) childrenMap.set(parentId, []);
      childrenMap.get(parentId).push(entry);
    }
  }

  // Keep active branch child first so the active root-to-leaf path runs straight down lane 0.
  for (const list of childrenMap.values()) {
    list.sort((a, b) => {
      const aActive = activeSet.has(a.id) ? 1 : 0;
      const bActive = activeSet.has(b.id) ? 1 : 0;
      return bActive - aActive;
    });
  }
  roots.sort((a, b) => {
    const aActive = activeSet.has(a.id) ? 1 : 0;
    const bActive = activeSet.has(b.id) ? 1 : 0;
    return bActive - aActive;
  });

  const placements = [];
  const placementById = new Map();
  const occupied = new Set();
  const visited = new Set();
  let nextFreeLane = 0;

  function allocLane(depth, preferredLane) {
    let lane = Math.max(0, preferredLane);
    while (occupied.has(`${depth}:${lane}`)) {
      lane += 1;
    }
    occupied.add(`${depth}:${lane}`);
    if (lane >= nextFreeLane) {
      nextFreeLane = lane + 1;
    }
    return lane;
  }

  function visit(entry, depth, preferredLane) {
    if (!entry || visited.has(entry.id)) return;
    visited.add(entry.id);

    const lane = allocLane(depth, preferredLane);
    const node = {
      entry,
      depth,
      lane,
      meta: classifySessionEntry(entry),
      isActive: activeSet.has(entry.id),
      isLeaf: entry.id === leafId,
    };
    placements.push(node);
    placementById.set(entry.id, node);

    const children = childrenMap.get(entry.id) || [];
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const childLane = i === 0 ? lane : nextFreeLane;
      visit(child, depth + 1, childLane);
    }
  }

  for (let i = 0; i < roots.length; i++) {
    visit(roots[i], 0, i === 0 ? 0 : nextFreeLane);
  }
  // Guard against any disconnected cycles
  for (const entry of validEntries) {
    if (!visited.has(entry.id)) {
      visit(entry, 0, nextFreeLane);
    }
  }

  const edges = [];
  for (const node of placements) {
    const parentId = node.entry.parentId;
    if (!parentId || !placementById.has(parentId) || parentId === node.entry.id) continue;
    const parent = placementById.get(parentId);
    edges.push({
      from: parent,
      to: node,
      isActive: activeEdges.has(`${parentId}\0${node.entry.id}`),
    });
  }

  return { placements, edges, activeSet };
}

/**
 * Render an interactive SVG DAG for a session tree snapshot.
 * @param {{ entries?: Array<object>, leafId?: string | null, sessionId?: string }} treeData
 * @param {{ onSelectNode?: (entryId: string) => void, onForkNode?: (entryId: string) => void }} [options]
 * @returns {HTMLElement}
 */
export function renderSessionDagSvg(treeData, { onSelectNode, onForkNode } = {}) {
  const entries = Array.isArray(treeData?.entries) ? treeData.entries : [];
  const leafId = treeData?.leafId ?? null;

  const root = el('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    width: '100%',
    color: 'var(--text)',
    fontFamily: 'inherit',
  });

  if (entries.length === 0) {
    root.appendChild(
      buildEmptyBox('暂无会话树节点', '发送消息或加载已有会话后，此处将显示分支 DAG 图。')
    );
    return root;
  }

  const { placements, edges } = computeSessionDagLayout(entries, leafId);
  if (placements.length === 0) {
    root.appendChild(
      buildEmptyBox('暂无有效会话节点', '会话树中未包含可渲染的节点。')
    );
    return root;
  }

  // Header & legend
  const headerBar = el('div', {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    padding: '2px 2px 0',
  });

  const compactionCount = placements.filter((n) => n.meta.isCompaction).length;
  const subtitleText = `${placements.length} 个节点 · ${edges.length} 条边${compactionCount > 0 ? ` · ${compactionCount} 个压缩点` : ''}`;
  const subtitleEl = el('span', {
    fontSize: '11.5px',
    color: 'var(--text-muted)',
  }, subtitleText);

  const legend = el('div', {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    fontSize: '11px',
    color: 'var(--text-muted)',
  });

  const makeLegendItem = (color, text, dashed = false) => {
    const item = el('span', { display: 'inline-flex', alignItems: 'center', gap: '4px' });
    const dot = el('span', {
      display: 'inline-block',
      width: '10px',
      height: '10px',
      borderRadius: dashed ? '2px' : '999px',
      border: dashed ? `1.5px dashed ${color}` : `2px solid ${color}`,
      background: dashed ? 'transparent' : color,
    });
    item.append(dot, el('span', {}, text));
    return item;
  };
  legend.append(
    makeLegendItem('var(--accent)', '当前路径'),
    makeLegendItem('var(--warning)', '压缩点', true)
  );
  headerBar.append(subtitleEl, legend);
  root.appendChild(headerBar);

  // Compute SVG geometry
  const NODE_W = 152;
  const NODE_H = 52;
  const LANE_GAP = 28;
  const ROW_GAP = 28;
  const PAD_X = 18;
  const PAD_Y = 18;
  const STEP_X = NODE_W + LANE_GAP;
  const STEP_Y = NODE_H + ROW_GAP;

  let maxLane = 0;
  let maxDepth = 0;
  for (const node of placements) {
    if (node.lane > maxLane) maxLane = node.lane;
    if (node.depth > maxDepth) maxDepth = node.depth;
  }

  const svgWidth = Math.max(320, PAD_X * 2 + (maxLane + 1) * NODE_W + maxLane * LANE_GAP);
  const svgHeight = Math.max(140, PAD_Y * 2 + (maxDepth + 1) * NODE_H + maxDepth * ROW_GAP);

  const viewport = el('div', {
    width: '100%',
    maxHeight: '420px',
    overflow: 'auto',
    background: 'var(--bg-surface)',
    border: '1px solid var(--border)',
    borderRadius: '6px',
  });

  const svg = svgEl('svg', {
    width: svgWidth,
    height: svgHeight,
    viewBox: `0 0 ${svgWidth} ${svgHeight}`,
    role: 'img',
    'aria-label': '会话分支 DAG 图',
  });
  svg.style.display = 'block';

  const edgeLayer = svgEl('g');
  const nodeLayer = svgEl('g');

  // Render cubic Bezier edges (draw inactive first, active on top)
  const orderedEdges = [...edges].sort((a, b) => Number(a.isActive) - Number(b.isActive));
  for (const edge of orderedEdges) {
    const x1 = PAD_X + edge.from.lane * STEP_X + NODE_W / 2;
    const y1 = PAD_Y + edge.from.depth * STEP_Y + NODE_H;
    const x2 = PAD_X + edge.to.lane * STEP_X + NODE_W / 2;
    const y2 = PAD_Y + edge.to.depth * STEP_Y;
    const midY = (y1 + y2) / 2;

    const path = svgEl('path', {
      d: `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`,
      fill: 'none',
      stroke: edge.isActive ? 'var(--accent)' : 'var(--border-strong)',
      'stroke-width': edge.isActive ? '2.25' : '1.4',
      'stroke-opacity': edge.isActive ? '1' : '0.72',
      'stroke-linecap': 'round',
    });
    edgeLayer.appendChild(path);
  }

  // Action bar for selected node
  const actionBar = el('div', {
    display: 'none',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: '8px',
    padding: '8px 10px',
    background: 'var(--bg-elevated)',
    border: '1px solid var(--border-strong)',
    borderRadius: '6px',
  });

  const selectedInfo = el('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: '0',
    flex: '1 1 180px',
  });
  const selectedTitle = el('div', {
    fontSize: '12px',
    fontWeight: '600',
    color: 'var(--text)',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  });
  const selectedPreview = el('div', {
    fontSize: '11.5px',
    color: 'var(--text-muted)',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  });
  selectedInfo.append(selectedTitle, selectedPreview);

  const actionBtns = el('div', {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexShrink: '0',
  });

  let selectedNodeId = null;

  const switchBtn = makeButton('切换到此节点', {
    primary: true,
    onClick: () => {
      if (selectedNodeId && typeof onSelectNode === 'function') {
        onSelectNode(selectedNodeId);
      }
    },
  });

  const forkBtn = makeButton('从此处分叉', {
    primary: false,
    onClick: () => {
      if (selectedNodeId && typeof onForkNode === 'function') {
        onForkNode(selectedNodeId);
      }
    },
  });

  actionBtns.append(switchBtn, forkBtn);
  actionBar.append(selectedInfo, actionBtns);

  const nodeCards = new Map();

  function applySelectionStyles() {
    for (const [id, info] of nodeCards.entries()) {
      const isSelected = id === selectedNodeId;
      const { rect, node } = info;
      if (isSelected) {
        rect.setAttribute('stroke', 'var(--accent)');
        rect.setAttribute('stroke-width', '2.5');
        rect.setAttribute('fill', 'var(--accent-soft)');
      } else {
        rect.setAttribute(
          'stroke',
          node.meta.isCompaction
            ? 'var(--warning)'
            : node.isActive
              ? 'var(--accent)'
              : 'var(--border-strong)'
        );
        rect.setAttribute('stroke-width', node.isLeaf || node.isActive ? '1.8' : '1.1');
        rect.setAttribute(
          'fill',
          node.isLeaf
            ? 'var(--accent-soft)'
            : node.isActive
              ? 'var(--bg-elevated)'
              : 'var(--bg-surface)'
        );
      }
    }
  }

  function selectNode(node, invokeCallback = true) {
    selectedNodeId = node.entry.id;
    applySelectionStyles();

    const shortId = String(node.entry.id).slice(0, 8);
    selectedTitle.textContent = `[${node.meta.shortLabel}] #${shortId}${node.isLeaf ? ' · LEAF' : ''}`;
    selectedPreview.textContent = truncateText(node.meta.preview || '（无内容）', 80);
    actionBar.style.display = 'flex';

    if (invokeCallback && typeof onSelectNode === 'function') {
      onSelectNode(node.entry.id);
    }
  }

  for (const node of placements) {
    const x = PAD_X + node.lane * STEP_X;
    const y = PAD_Y + node.depth * STEP_Y;
    const kindColor = getSessionKindColor(node.meta.kind);

    const g = svgEl('g', {
      transform: `translate(${x}, ${y})`,
      role: 'button',
      tabindex: '0',
      'aria-label': `${node.meta.shortLabel} ${truncateText(node.meta.preview, 40)}`,
    });
    g.style.cursor = 'pointer';
    if (!node.isActive && !node.meta.isCompaction) {
      g.style.opacity = '0.82';
    }

    const tooltip = svgEl('title', {}, `#${node.entry.id}\n[${node.meta.shortLabel}] ${node.meta.preview || ''}`);
    g.appendChild(tooltip);

    const rect = svgEl('rect', {
      x: '0',
      y: '0',
      width: NODE_W,
      height: NODE_H,
      rx: node.meta.isCompaction ? '10' : '6',
      ry: node.meta.isCompaction ? '10' : '6',
      fill: node.isLeaf
        ? 'var(--accent-soft)'
        : node.isActive
          ? 'var(--bg-elevated)'
          : 'var(--bg-surface)',
      stroke: node.meta.isCompaction
        ? 'var(--warning)'
        : node.isActive
          ? 'var(--accent)'
          : 'var(--border-strong)',
      'stroke-width': node.isLeaf || node.isActive ? '1.8' : '1.1',
    });
    if (node.meta.isCompaction) {
      rect.setAttribute('stroke-dasharray', '5 3');
    }
    g.appendChild(rect);

    // Left accent stripe
    const stripe = svgEl('rect', {
      x: '0',
      y: '6',
      width: '3.5',
      height: NODE_H - 12,
      rx: '1.5',
      fill: kindColor,
    });
    g.appendChild(stripe);

    // Compaction distinct diamond marker or role label
    const labelX = node.meta.isCompaction ? 22 : 10;
    if (node.meta.isCompaction) {
      const diamond = svgEl('polygon', {
        points: '14,10 18.5,14.5 14,19 9.5,14.5',
        fill: 'var(--warning)',
      });
      g.appendChild(diamond);
    }

    const labelText = svgEl('text', {
      x: labelX,
      y: '18',
      fill: kindColor,
      'font-size': '10.5',
      'font-weight': '600',
      'font-family': 'var(--font-mono, monospace)',
    }, node.meta.shortLabel);
    g.appendChild(labelText);

    if (node.isLeaf) {
      const leafPill = svgEl('rect', {
        x: NODE_W - 40,
        y: '7',
        width: '32',
        height: '14',
        rx: '7',
        fill: 'var(--accent)',
      });
      const leafText = svgEl('text', {
        x: NODE_W - 24,
        y: '17',
        'text-anchor': 'middle',
        fill: '#ffffff',
        'font-size': '8.5',
        'font-weight': '700',
        'font-family': 'var(--font-mono, monospace)',
      }, 'LEAF');
      g.append(leafPill, leafText);
    } else {
      const idText = svgEl('text', {
        x: NODE_W - 8,
        y: '17',
        'text-anchor': 'end',
        fill: 'var(--text-muted)',
        'font-size': '9.5',
        'font-family': 'var(--font-mono, monospace)',
      }, `#${String(node.entry.id).slice(0, 6)}`);
      g.appendChild(idText);
    }

    const previewText = svgEl('text', {
      x: '10',
      y: '38',
      fill: 'var(--text)',
      'font-size': '11',
    }, truncateText(node.meta.preview || '（空）', 19));
    g.appendChild(previewText);

    g.addEventListener('click', () => selectNode(node, true));
    g.addEventListener('keydown', (evt) => {
      if (evt.key === 'Enter' || evt.key === ' ') {
        evt.preventDefault();
        selectNode(node, true);
      }
    });

    nodeCards.set(node.entry.id, { rect, node, g });
    nodeLayer.appendChild(g);
  }

  svg.append(edgeLayer, nodeLayer);
  viewport.appendChild(svg);
  root.append(viewport, actionBar);
  return root;
}

// ============================================================================
// 2. Workspace Architecture Graph SVG Visualizer
// ============================================================================

function parseEdgeEndpoints(edge) {
  if (!edge) return null;
  if (typeof edge === 'string') {
    const parts = edge.split(/\s*->\s*/);
    if (parts.length === 2 && parts[0] && parts[1]) {
      return { from: parts[0].trim(), to: parts[1].trim() };
    }
    return null;
  }
  if (typeof edge === 'object') {
    const from = edge.from ?? edge.source ?? edge.fromId ?? edge.caller;
    const to = edge.to ?? edge.target ?? edge.toId ?? edge.callee;
    if (typeof from === 'string' && typeof to === 'string' && from && to) {
      return { from, to };
    }
  }
  return null;
}

function collectProblemSets(edges, layerViolations, cycles) {
  const violationEdges = new Set();
  const cycleEdges = new Set();
  const cycleNodes = new Set();

  for (const edge of edges) {
    const pair = parseEdgeEndpoints(edge);
    if (!pair) continue;
    const key = `${pair.from}\0${pair.to}`;
    if (edge.violation || edge.isViolation || edge.isLayerViolation) {
      violationEdges.add(key);
    }
    if (edge.cycle || edge.isCycle) {
      cycleEdges.add(key);
      cycleNodes.add(pair.from);
      cycleNodes.add(pair.to);
    }
  }

  if (Array.isArray(layerViolations)) {
    for (const item of layerViolations) {
      const pair = parseEdgeEndpoints(item);
      if (pair) {
        violationEdges.add(`${pair.from}\0${pair.to}`);
      }
    }
  }

  if (Array.isArray(cycles)) {
    for (const cycle of cycles) {
      if (Array.isArray(cycle)) {
        const len = cycle.length;
        for (let i = 0; i < len; i++) {
          const u = cycle[i];
          if (typeof u === 'string' && u) cycleNodes.add(u);
          const nextIdx = i + 1;
          if (nextIdx < len) {
            const v = cycle[nextIdx];
            if (typeof u === 'string' && typeof v === 'string' && u && v && u !== v) {
              cycleEdges.add(`${u}\0${v}`);
            }
          } else if (len > 1 && cycle[0] !== u) {
            const v = cycle[0];
            if (typeof u === 'string' && typeof v === 'string' && u && v) {
              cycleEdges.add(`${u}\0${v}`);
            }
          }
        }
      } else if (cycle && typeof cycle === 'object') {
        const pair = parseEdgeEndpoints(cycle);
        if (pair) {
          cycleEdges.add(`${pair.from}\0${pair.to}`);
          cycleNodes.add(pair.from);
          cycleNodes.add(pair.to);
        }
        const arr = Array.isArray(cycle.nodes) ? cycle.nodes : Array.isArray(cycle.path) ? cycle.path : null;
        if (arr) {
          for (let i = 0; i < arr.length; i++) {
            const u = arr[i];
            if (typeof u === 'string' && u) cycleNodes.add(u);
            if (i + 1 < arr.length && typeof arr[i + 1] === 'string' && u !== arr[i + 1]) {
              cycleEdges.add(`${u}\0${arr[i + 1]}`);
            } else if (arr.length > 1 && i === arr.length - 1 && arr[0] !== u && typeof arr[0] === 'string') {
              cycleEdges.add(`${u}\0${arr[0]}`);
            }
          }
        }
        if (Array.isArray(cycle.edges)) {
          for (const ce of cycle.edges) {
            const cp = parseEdgeEndpoints(ce);
            if (cp) {
              cycleEdges.add(`${cp.from}\0${cp.to}`);
              cycleNodes.add(cp.from);
              cycleNodes.add(cp.to);
            }
          }
        }
      }
    }
  }

  return { violationEdges, cycleEdges, cycleNodes };
}

function inferNodeLayer(node) {
  if (typeof node?.layer === 'string' && node.layer.trim()) {
    return node.layer.trim();
  }
  const id = String(node?.id || node?.path || '');
  if (/^public\//.test(id)) return 'ui';
  const match = /^src\/([^/]+)\//.exec(id);
  if (match) return match[1];
  return 'other';
}

function shortFileName(id) {
  const parts = String(id || '').split('/');
  return parts[parts.length - 1] || id;
}

function getLayerAccent(layer) {
  switch (layer) {
    case 'ai':
      return 'var(--accent)';
    case 'core':
      return 'var(--ok)';
    case 'runtime':
      return 'var(--warning)';
    case 'routes':
      return 'var(--accent)';
    case 'tools':
      return 'var(--ok)';
    case 'cs-demo':
      return 'var(--warning)';
    case 'ui':
      return 'var(--accent)';
    default:
      return 'var(--text-muted)';
  }
}

/**
 * Render an interactive layered SVG architecture graph for workspace dependencies.
 * @param {{ nodes?: Array<object>, edges?: Array<object>, layerViolations?: Array<any>, cycles?: Array<any>, layerCounts?: Record<string, number> }} graphData
 * @param {{ onSelectFile?: (fileId: string) => void }} [options]
 * @returns {HTMLElement}
 */
export function renderArchGraphSvg(graphData, { onSelectFile } = {}) {
  const rawNodes = Array.isArray(graphData?.nodes) ? graphData.nodes : [];
  const rawEdges = Array.isArray(graphData?.edges) ? graphData.edges : [];
  const layerViolations = Array.isArray(graphData?.layerViolations) ? graphData.layerViolations : [];
  const cycles = Array.isArray(graphData?.cycles) ? graphData.cycles : [];
  const providedCounts = graphData?.layerCounts && typeof graphData.layerCounts === 'object'
    ? graphData.layerCounts
    : null;

  const root = el('div', {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    width: '100%',
    color: 'var(--text)',
    fontFamily: 'inherit',
  });

  if (rawNodes.length === 0) {
    root.appendChild(
      buildEmptyBox('暂无架构依赖图数据', '工作区中尚未发现可解析的模块依赖关系。')
    );
    return root;
  }

  // Normalize nodes and compute connectivity degrees
  const nodeMap = new Map();
  const normalizedNodes = [];
  for (const item of rawNodes) {
    const id = typeof item === 'string' ? item : String(item?.id || item?.path || '').trim();
    if (!id || nodeMap.has(id)) continue;
    const layer = inferNodeLayer(typeof item === 'object' ? item : { id });
    const entry = {
      id,
      layer,
      label: typeof item === 'object' && item?.label ? String(item.label) : shortFileName(id),
      degree:
        Number(item?.degree) ||
        (Number(item?.importsCount || 0) + Number(item?.importedByCount || 0)) ||
        0,
      loc: Number(item?.loc) || 0,
      inDegree: Number(item?.inDegree ?? item?.importedByCount) || 0,
      outDegree: Number(item?.outDegree ?? item?.importsCount) || 0,
    };
    nodeMap.set(id, entry);
    normalizedNodes.push(entry);
  }

  const normalizedEdges = [];
  const edgeSeen = new Set();
  const computedDegree = new Map();
  for (const edge of rawEdges) {
    const pair = parseEdgeEndpoints(edge);
    if (!pair || !nodeMap.has(pair.from) || !nodeMap.has(pair.to)) continue;
    const key = `${pair.from}\0${pair.to}`;
    if (edgeSeen.has(key)) continue;
    edgeSeen.add(key);
    normalizedEdges.push({ ...pair, key, raw: edge });
    computedDegree.set(pair.from, (computedDegree.get(pair.from) || 0) + 1);
    computedDegree.set(pair.to, (computedDegree.get(pair.to) || 0) + 1);
  }

  for (const node of normalizedNodes) {
    const edgeDeg = computedDegree.get(node.id) || 0;
    if (edgeDeg > 0 || node.degree === 0) {
      node.degree = edgeDeg;
    }
  }

  const { violationEdges, cycleEdges, cycleNodes } = collectProblemSets(
    rawEdges,
    layerViolations,
    cycles
  );

  // Compute layer counts (prefer computed counts if layerCounts missing)
  const layerCountMap = new Map();
  for (const node of normalizedNodes) {
    layerCountMap.set(node.layer, (layerCountMap.get(node.layer) || 0) + 1);
  }
  if (providedCounts) {
    for (const [k, v] of Object.entries(providedCounts)) {
      if (Number.isFinite(Number(v)) && !layerCountMap.has(k)) {
        layerCountMap.set(k, Number(v));
      }
    }
  }

  let activeFilter = '全部';
  let selectedFileId = null;

  const chipRow = el('div', {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
  });

  const subtitleEl = el('div', {
    fontSize: '11.5px',
    color: 'var(--text-muted)',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '8px',
  });

  const graphStage = el('div', {
    width: '100%',
    maxHeight: '520px',
    overflow: 'auto',
    background: 'var(--bg-surface)',
    border: '1px solid var(--border)',
    borderRadius: '6px',
  });

  const chipButtons = new Map();

  function updateChipStyles() {
    for (const [layerName, btn] of chipButtons.entries()) {
      const isSelected = layerName === activeFilter;
      btn.style.background = isSelected ? 'var(--accent-soft)' : 'var(--bg-elevated)';
      btn.style.borderColor = isSelected ? 'var(--accent)' : 'var(--border)';
      btn.style.color = isSelected ? 'var(--accent)' : 'var(--text-muted)';
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    }
  }

  for (const chipLayer of ARCH_LAYER_CHIPS) {
    const count =
      chipLayer === '全部'
        ? normalizedNodes.length
        : providedCounts && Number.isFinite(Number(providedCounts[chipLayer]))
          ? Number(providedCounts[chipLayer])
          : layerCountMap.get(chipLayer) || 0;
    const btn = el('button', {
      height: '24px',
      padding: '0 9px',
      borderRadius: '999px',
      border: '1px solid var(--border)',
      background: 'var(--bg-elevated)',
      color: 'var(--text-muted)',
      fontSize: '11.5px',
      fontWeight: '500',
      cursor: 'pointer',
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
    }, `${chipLayer} (${count})`);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      activeFilter = chipLayer;
      updateChipStyles();
      renderFilteredGraph();
    });
    chipButtons.set(chipLayer, btn);
    chipRow.appendChild(btn);
  }

  function renderFilteredGraph() {
    graphStage.textContent = '';

    const filteredAll =
      activeFilter === '全部'
        ? normalizedNodes
        : normalizedNodes.filter((n) => n.layer === activeFilter);

    if (filteredAll.length === 0) {
      subtitleEl.textContent = `层级 "${activeFilter}" 暂无模块节点`;
      graphStage.appendChild(
        buildEmptyBox('当前筛选下无节点', `层级 "${activeFilter}" 中没有匹配的文件节点。`)
      );
      return;
    }

    // Cap to top 80 most-connected nodes if repository is large
    const wasCapped = filteredAll.length > MAX_ARCH_NODES;
    let renderedNodes = filteredAll;
    if (wasCapped) {
      renderedNodes = [...filteredAll]
        .sort((a, b) => {
          if (b.degree !== a.degree) return b.degree - a.degree;
          const aProblem = cycleNodes.has(a.id) ? 1 : 0;
          const bProblem = cycleNodes.has(b.id) ? 1 : 0;
          if (bProblem !== aProblem) return bProblem - aProblem;
          return a.id.localeCompare(b.id);
        })
        .slice(0, MAX_ARCH_NODES);
    }

    const visibleSet = new Set(renderedNodes.map((n) => n.id));
    const visibleEdges = normalizedEdges.filter(
      (e) => visibleSet.has(e.from) && visibleSet.has(e.to)
    );

    const visibleViolations = visibleEdges.filter((e) => violationEdges.has(e.key)).length;
    const visibleCycleEdges = visibleEdges.filter((e) => cycleEdges.has(e.key)).length;

    const parts = [
      wasCapped
        ? `已展示连通度最高的 ${renderedNodes.length} / ${filteredAll.length} 个文件`
        : `${renderedNodes.length} 个文件`,
      `${visibleEdges.length} 条依赖边`,
    ];
    if (layerViolations.length > 0 || visibleViolations > 0) {
      parts.push(`${activeFilter === '全部' ? layerViolations.length : visibleViolations} 处层级违规`);
    }
    if (cycles.length > 0 || visibleCycleEdges > 0) {
      parts.push(`${activeFilter === '全部' ? cycles.length : visibleCycleEdges} 组循环依赖`);
    }
    subtitleEl.textContent = parts.join(' · ');

    // Group rendered nodes by layer
    const byLayer = new Map();
    for (const node of renderedNodes) {
      if (!byLayer.has(node.layer)) byLayer.set(node.layer, []);
      byLayer.get(node.layer).push(node);
    }
    for (const list of byLayer.values()) {
      list.sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id));
    }

    const orderedLayers = [];
    for (const layerName of ARCH_LAYER_ORDER) {
      if (byLayer.has(layerName)) orderedLayers.push(layerName);
    }
    for (const layerName of byLayer.keys()) {
      if (!orderedLayers.includes(layerName)) orderedLayers.push(layerName);
    }

    // Geometry constants for horizontal rows per layer
    const NODE_W = 148;
    const NODE_H = 38;
    const COL_GAP = 16;
    const ROW_GAP = 14;
    const BAND_PAD_X = 14;
    const BAND_PAD_Y = 12;
    const BAND_GAP = 18;
    const LABEL_COL_W = 92;
    const OUTER_PAD = 14;
    const MAX_COLS = 5;

    let maxColsUsed = 1;
    for (const layerName of orderedLayers) {
      const cnt = byLayer.get(layerName).length;
      maxColsUsed = Math.max(maxColsUsed, Math.min(MAX_COLS, cnt));
    }

    const bandInnerW = maxColsUsed * NODE_W + Math.max(0, maxColsUsed - 1) * COL_GAP;
    const bandW = LABEL_COL_W + BAND_PAD_X + bandInnerW + BAND_PAD_X;
    const svgWidth = Math.max(420, OUTER_PAD * 2 + bandW);

    const layerBands = [];
    const nodePos = new Map();
    let curY = OUTER_PAD;

    for (const layerName of orderedLayers) {
      const groupNodes = byLayer.get(layerName);
      const cols = Math.min(MAX_COLS, Math.max(1, groupNodes.length));
      const rows = Math.ceil(groupNodes.length / cols);
      const bandH = BAND_PAD_Y * 2 + rows * NODE_H + Math.max(0, rows - 1) * ROW_GAP;

      layerBands.push({
        layer: layerName,
        x: OUTER_PAD,
        y: curY,
        w: bandW,
        h: bandH,
        count: groupNodes.length,
      });

      for (let idx = 0; idx < groupNodes.length; idx++) {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const nx = OUTER_PAD + LABEL_COL_W + BAND_PAD_X + col * (NODE_W + COL_GAP);
        const ny = curY + BAND_PAD_Y + row * (NODE_H + ROW_GAP);
        nodePos.set(groupNodes[idx].id, {
          node: groupNodes[idx],
          x: nx,
          y: ny,
          cx: nx + NODE_W / 2,
          cy: ny + NODE_H / 2,
        });
      }

      curY += bandH + BAND_GAP;
    }

    const svgHeight = Math.max(160, curY - BAND_GAP + OUTER_PAD);

    const uid = nextUid('arch');
    const svg = svgEl('svg', {
      width: svgWidth,
      height: svgHeight,
      viewBox: `0 0 ${svgWidth} ${svgHeight}`,
      role: 'img',
      'aria-label': '工作区架构依赖图',
    });
    svg.style.display = 'block';

    // Arrowhead markers
    const defs = svgEl('defs');
    const makeMarker = (suffix, color) => {
      const marker = svgEl('marker', {
        id: `${uid}-${suffix}`,
        viewBox: '0 0 10 10',
        refX: '8.5',
        refY: '5',
        markerWidth: '5.5',
        markerHeight: '5.5',
        orient: 'auto-start-reverse',
      });
      marker.appendChild(svgEl('path', { d: 'M 0 1.5 L 8.5 5 L 0 8.5 z', fill: color }));
      return marker;
    };
    defs.append(
      makeMarker('normal', 'var(--border-strong)'),
      makeMarker('accent', 'var(--accent)'),
      makeMarker('danger', 'var(--danger)')
    );
    svg.appendChild(defs);

    const bandLayer = svgEl('g');
    const edgeLayer = svgEl('g');
    const nodeLayer = svgEl('g');

    // Render layer bands
    for (const band of layerBands) {
      const accent = getLayerAccent(band.layer);
      const bandRect = svgEl('rect', {
        x: band.x,
        y: band.y,
        width: band.w,
        height: band.h,
        rx: '6',
        ry: '6',
        fill: 'var(--bg-elevated)',
        stroke: 'var(--border)',
        'stroke-width': '1',
      });
      const bandStripe = svgEl('rect', {
        x: band.x,
        y: band.y + 6,
        width: '3',
        height: band.h - 12,
        rx: '1.5',
        fill: accent,
      });
      const bandTitle = svgEl('text', {
        x: band.x + 14,
        y: band.y + 24,
        fill: 'var(--text)',
        'font-size': '11.5',
        'font-weight': '600',
        'font-family': 'var(--font-mono, monospace)',
      }, band.layer);
      const bandSub = svgEl('text', {
        x: band.x + 14,
        y: band.y + 39,
        fill: 'var(--text-muted)',
        'font-size': '10',
      }, `${band.count} 文件`);

      bandLayer.append(bandRect, bandStripe, bandTitle, bandSub);
    }

    // Render curved edges (problematic edges drawn on top)
    const sortedEdges = [...visibleEdges].sort((a, b) => {
      const aBad = violationEdges.has(a.key) || cycleEdges.has(a.key) ? 1 : 0;
      const bBad = violationEdges.has(b.key) || cycleEdges.has(b.key) ? 1 : 0;
      return aBad - bBad;
    });

    const edgeRecords = [];
    for (const edge of sortedEdges) {
      const fromPos = nodePos.get(edge.from);
      const toPos = nodePos.get(edge.to);
      if (!fromPos || !toPos) continue;

      const isProblem = violationEdges.has(edge.key) || cycleEdges.has(edge.key);
      let x1 = fromPos.cx;
      let y1 = fromPos.y + NODE_H;
      let x2 = toPos.cx;
      let y2 = toPos.y;
      let d;

      if (Math.abs(fromPos.y - toPos.y) < 4) {
        // Same horizontal sub-row: arc cleanly above or below
        y1 = fromPos.y;
        y2 = toPos.y;
        const dx = Math.abs(x2 - x1);
        const arcLift = Math.min(48, 18 + dx * 0.08);
        d = `M ${x1} ${y1} C ${x1} ${y1 - arcLift}, ${x2} ${y2 - arcLift}, ${x2} ${y2}`;
      } else if (fromPos.y > toPos.y) {
        // Upward edge
        y1 = fromPos.y;
        y2 = toPos.y + NODE_H;
        const midY = (y1 + y2) / 2;
        const offset = (x1 === x2 ? 26 : 0);
        d = `M ${x1} ${y1} C ${x1 + offset} ${midY}, ${x2 + offset} ${midY}, ${x2} ${y2}`;
      } else {
        // Downward edge
        const midY = (y1 + y2) / 2;
        const offset = (x1 === x2 ? -22 : 0);
        d = `M ${x1} ${y1} C ${x1 + offset} ${midY}, ${x2 + offset} ${midY}, ${x2} ${y2}`;
      }

      const path = svgEl('path', {
        d,
        fill: 'none',
        stroke: isProblem ? 'var(--danger)' : 'var(--border-strong)',
        'stroke-width': isProblem ? '2' : '1.2',
        'stroke-opacity': isProblem ? '0.92' : '0.45',
        'marker-end': `url(#${uid}-${isProblem ? 'danger' : 'normal'})`,
      });
      if (violationEdges.has(edge.key)) {
        path.setAttribute('stroke-dasharray', '5 3');
      }
      path.appendChild(
        svgEl('title', {}, `${edge.from} → ${edge.to}${isProblem ? ' (违规/循环)' : ''}`)
      );

      edgeLayer.appendChild(path);
      edgeRecords.push({ path, from: edge.from, to: edge.to, isProblem });
    }

    const nodeRecords = new Map();

    function highlightConnected(focusId) {
      if (!focusId) {
        for (const rec of edgeRecords) {
          rec.path.setAttribute('stroke', rec.isProblem ? 'var(--danger)' : 'var(--border-strong)');
          rec.path.setAttribute('stroke-width', rec.isProblem ? '2' : '1.2');
          rec.path.setAttribute('stroke-opacity', rec.isProblem ? '0.92' : '0.45');
          rec.path.setAttribute('marker-end', `url(#${uid}-${rec.isProblem ? 'danger' : 'normal'})`);
        }
        for (const [nid, nrec] of nodeRecords.entries()) {
          nrec.g.style.opacity = '1';
          const isSel = nid === selectedFileId;
          nrec.rect.setAttribute('fill', isSel ? 'var(--accent-soft)' : 'var(--bg-surface)');
          nrec.rect.setAttribute(
            'stroke',
            isSel ? 'var(--accent)' : nrec.inCycle ? 'var(--danger)' : 'var(--border-strong)'
          );
          nrec.rect.setAttribute('stroke-width', isSel ? '2.2' : '1.1');
        }
        return;
      }

      const neighborIds = new Set([focusId]);
      for (const rec of edgeRecords) {
        const connected = rec.from === focusId || rec.to === focusId;
        if (connected) {
          neighborIds.add(rec.from);
          neighborIds.add(rec.to);
          rec.path.setAttribute('stroke', rec.isProblem ? 'var(--danger)' : 'var(--accent)');
          rec.path.setAttribute('stroke-width', rec.isProblem ? '2.6' : '2.1');
          rec.path.setAttribute('stroke-opacity', '1');
          rec.path.setAttribute('marker-end', `url(#${uid}-${rec.isProblem ? 'danger' : 'accent'})`);
        } else {
          rec.path.setAttribute('stroke', rec.isProblem ? 'var(--danger)' : 'var(--border-strong)');
          rec.path.setAttribute('stroke-width', rec.isProblem ? '1.5' : '1');
          rec.path.setAttribute('stroke-opacity', '0.12');
        }
      }

      for (const [nid, nrec] of nodeRecords.entries()) {
        const isFocus = nid === focusId;
        const isNeighbor = neighborIds.has(nid);
        const isSel = nid === selectedFileId;
        nrec.g.style.opacity = isNeighbor ? '1' : '0.32';
        nrec.rect.setAttribute('fill', isSel ? 'var(--accent-soft)' : 'var(--bg-surface)');
        nrec.rect.setAttribute(
          'stroke',
          isFocus
            ? 'var(--accent)'
            : isNeighbor
              ? nrec.inCycle
                ? 'var(--danger)'
                : 'var(--accent)'
              : 'var(--border)'
        );
        nrec.rect.setAttribute('stroke-width', isFocus ? '2.2' : isNeighbor ? '1.5' : '1');
      }
    }

    for (const pos of nodePos.values()) {
      const { node, x, y } = pos;
      const inCycle = cycleNodes.has(node.id);
      const isSelected = node.id === selectedFileId;

      const g = svgEl('g', {
        transform: `translate(${x}, ${y})`,
        role: 'button',
        tabindex: '0',
        'aria-label': `${node.id} (${node.layer})`,
      });
      g.style.cursor = 'pointer';

      g.appendChild(
        svgEl(
          'title',
          {},
          `${node.id}\n层级: ${node.layer} · 关联度: ${node.degree}${node.loc ? ` · ${node.loc} 行` : ''}`
        )
      );

      const rect = svgEl('rect', {
        x: '0',
        y: '0',
        width: NODE_W,
        height: NODE_H,
        rx: '5',
        ry: '5',
        fill: isSelected ? 'var(--accent-soft)' : 'var(--bg-surface)',
        stroke: isSelected ? 'var(--accent)' : inCycle ? 'var(--danger)' : 'var(--border-strong)',
        'stroke-width': isSelected ? '2.2' : '1.1',
      });

      const dot = svgEl('circle', {
        cx: '10',
        cy: String(NODE_H / 2),
        r: '3.2',
        fill: inCycle ? 'var(--danger)' : getLayerAccent(node.layer),
      });

      const nameEl = svgEl('text', {
        x: '19',
        y: '17',
        fill: 'var(--text)',
        'font-size': '11',
        'font-weight': '600',
        'font-family': 'var(--font-mono, monospace)',
      }, truncateText(node.label, 16));

      const metaEl = svgEl('text', {
        x: '19',
        y: '30',
        fill: 'var(--text-muted)',
        'font-size': '9.5',
      }, `${node.degree} 连接`);

      g.append(rect, dot, nameEl, metaEl);

      const activate = () => {
        selectedFileId = node.id;
        highlightConnected(node.id);
        if (typeof onSelectFile === 'function') {
          onSelectFile(node.id);
        }
      };

      g.addEventListener('mouseenter', () => highlightConnected(node.id));
      g.addEventListener('mouseleave', () => highlightConnected(null));
      g.addEventListener('focus', () => highlightConnected(node.id));
      g.addEventListener('blur', () => highlightConnected(null));
      g.addEventListener('click', activate);
      g.addEventListener('keydown', (evt) => {
        if (evt.key === 'Enter' || evt.key === ' ') {
          evt.preventDefault();
          activate();
        }
      });

      nodeRecords.set(node.id, { g, rect, inCycle });
      nodeLayer.appendChild(g);
    }

    svg.append(bandLayer, edgeLayer, nodeLayer);
    graphStage.appendChild(svg);
  }

  updateChipStyles();
  renderFilteredGraph();

  root.append(chipRow, subtitleEl, graphStage);
  return root;
}
