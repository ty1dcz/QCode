// Q — Interactive Mind Map Studio (Pure Horizontal Tree Layout, Markdown Parser, SVG Canvas & Exports)
// Vanilla browser ESM, zero build step, zero external dependencies, strictly XSS-safe DOM (createElement / createElementNS / textContent only).
import { showToast } from './state.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const STYLE_ELEMENT_ID = 'mindmap-studio-styles';
const MIN_SCALE = 0.25;
const MAX_SCALE = 2.5;
const MAX_HISTORY_ENTRIES = 50;
const DELETE_CONFIRM_RESET_MS = 4000;
const EXPORT_FONT_FAMILY =
  '"Segoe UI Variable Text", "Inter", "Microsoft YaHei UI", "PingFang SC", system-ui, -apple-system, sans-serif';

let idSequence = 0;

function nextNodeId(prefix = 'mm') {
  idSequence += 1;
  return `${prefix}-${Date.now().toString(36)}-${idSequence}`;
}

function safeToast(message, type = 'info', durationMs = 2600) {
  try {
    if (typeof showToast === 'function') {
      showToast(message, type, durationMs);
    }
  } catch {
    // Ignore toast errors in headless or minimal DOM environments.
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function toCleanSingleLine(value, fallback = '') {
  const cleaned = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || fallback;
}

function encodeId(id) {
  return encodeURIComponent(String(id ?? ''));
}

function buildSafeFilename(title, ext) {
  const base =
    String(title || 'mindmap')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .trim()
      .replace(/^\.+|\.+$/g, '') || 'mindmap';
  const suffix = `.${ext}`;
  return base.toLowerCase().endsWith(suffix) ? base : `${base}${suffix}`;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

// ============================================================================
// Themes (Concrete Hex Colors for Both Interactive SVG and Standalone Exports)
// ============================================================================

const MINDMAP_THEMES = Object.freeze([
  {
    id: 'warm-paper',
    label: '暖纸',
    canvasBg: '#faf6ee',
    gridDot: '#e3dac8',
    rootFill: '#2c2520',
    rootStroke: '#1a1512',
    rootText: '#faf6ee',
    nodeFill: '#fffdf8',
    nodeText: '#26211d',
    branchTintAlpha: 0.11,
    selectionStroke: '#2f7de1',
    selectionGlow: 'rgba(47, 125, 225, 0.22)',
    badgeText: '#ffffff',
    toggleFill: '#fffdf8',
    branches: ['#c85a32', '#3d7a5a', '#3b6998', '#b88228', '#7e5282', '#2c7c7b'],
  },
  {
    id: 'neon-night',
    label: '霓虹夜',
    canvasBg: '#0f121a',
    gridDot: '#23293a',
    rootFill: '#252c4a',
    rootStroke: '#7c8cff',
    rootText: '#f4f6ff',
    nodeFill: '#171c28',
    nodeText: '#e6ebf5',
    branchTintAlpha: 0.16,
    selectionStroke: '#60a5fa',
    selectionGlow: 'rgba(96, 165, 250, 0.28)',
    badgeText: '#0b0e14',
    toggleFill: '#171c28',
    branches: ['#38bdf8', '#f472b6', '#34d399', '#fbbf24', '#a78bfa', '#fb7185'],
  },
  {
    id: 'minimal-ink',
    label: '极简墨',
    canvasBg: '#f8f8f7',
    gridDot: '#dedede',
    rootFill: '#18181b',
    rootStroke: '#18181b',
    rootText: '#fafafa',
    nodeFill: '#ffffff',
    nodeText: '#18181b',
    branchTintAlpha: 0.08,
    selectionStroke: '#2563eb',
    selectionGlow: 'rgba(37, 99, 235, 0.2)',
    badgeText: '#ffffff',
    toggleFill: '#ffffff',
    branches: ['#27272a', '#475569', '#57534e', '#334155', '#3f3f46', '#52525b'],
  },
  {
    id: 'forest',
    label: '森系',
    canvasBg: '#f1f6f0',
    gridDot: '#d2e2d0',
    rootFill: '#1f4733',
    rootStroke: '#153425',
    rootText: '#f3faf4',
    nodeFill: '#fbfdf9',
    nodeText: '#1c2f24',
    branchTintAlpha: 0.12,
    selectionStroke: '#2f6f4e',
    selectionGlow: 'rgba(47, 111, 78, 0.22)',
    badgeText: '#ffffff',
    toggleFill: '#fbfdf9',
    branches: ['#2f6f4e', '#3d8361', '#5a8f3d', '#8c6a48', '#2a7b78', '#8d4f5d'],
  },
]);

const THEME_BY_ID = new Map(MINDMAP_THEMES.map((t) => [t.id, t]));

function normalizeThemeId(rawTheme) {
  const val = String(rawTheme ?? '').trim().toLowerCase();
  if (!val) return 'warm-paper';
  if (THEME_BY_ID.has(val)) return val;
  if (val === '暖纸' || val === 'warm' || val === 'paper') return 'warm-paper';
  if (val === '霓虹夜' || val === 'neon' || val === 'night' || val === 'dark') return 'neon-night';
  if (val === '极简墨' || val === 'minimal' || val === 'ink' || val === 'mono') return 'minimal-ink';
  if (val === '森系' || val === 'nature' || val === 'green') return 'forest';
  return 'warm-paper';
}

function getTheme(themeId) {
  return THEME_BY_ID.get(normalizeThemeId(themeId)) || MINDMAP_THEMES[0];
}

function getBranchColor(theme, branchIndex) {
  const palette = theme.branches;
  if (!Array.isArray(palette) || palette.length === 0) return '#5b9cf0';
  const idx = Number.isInteger(branchIndex) && branchIndex >= 0 ? branchIndex % palette.length : 0;
  return palette[idx];
}

function hexToRgba(hex, alpha) {
  const clean = String(hex || '').replace('#', '');
  if (clean.length !== 6) return `rgba(91, 156, 240, ${alpha})`;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if ([r, g, b].some((n) => Number.isNaN(n))) return `rgba(91, 156, 240, ${alpha})`;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// ============================================================================
// Pure Character Width & Tree Helpers
// ============================================================================

function isWideChar(ch) {
  const code = ch.codePointAt(0) || 0;
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xffef) ||
    code > 0xffff
  );
}

function measureTextWidthPx(text, scale = 1) {
  let width = 0;
  for (const ch of String(text ?? '')) {
    width += (isWideChar(ch) ? 13 : 7.5) * scale;
  }
  return width;
}

function estimateNodeWidth(text, { depth = 0, collapsed = false, hiddenCount = 0 } = {}) {
  const textW = measureTextWidthPx(text, 1);
  const horizontalPadding = depth === 0 ? 34 : 26;
  const collapseBadgeAllowance = collapsed && hiddenCount > 0 ? 18 : 0;
  return Math.round(clamp(textW + horizontalPadding + collapseBadgeAllowance, 76, 260));
}

function fitLabelToWidth(text, maxPixelWidth, scale = 1) {
  const str = String(text ?? '');
  if (!str) return '';
  if (measureTextWidthPx(str, scale) <= maxPixelWidth) return str;
  const ellipsisW = 10 * scale;
  const budget = Math.max(12, maxPixelWidth - ellipsisW);
  let acc = 0;
  let out = '';
  for (const ch of str) {
    const chW = (isWideChar(ch) ? 13 : 7.5) * scale;
    if (acc + chW > budget) break;
    out += ch;
    acc += chW;
  }
  return `${out.trimEnd() || str.slice(0, 1)}…`;
}

function countDescendants(node, visited = new Set()) {
  if (!node || typeof node !== 'object' || visited.has(node)) return 0;
  visited.add(node);
  const children = Array.isArray(node.children) ? node.children : [];
  let total = 0;
  for (const child of children) {
    if (!child || typeof child !== 'object' || visited.has(child)) continue;
    total += 1 + countDescendants(child, visited);
  }
  return total;
}

function countAllNodes(root) {
  if (!root || typeof root !== 'object') return 0;
  return 1 + countDescendants(root);
}

function createNode(text, children = [], collapsed = false) {
  return {
    id: nextNodeId('mm'),
    text: toCleanSingleLine(text, '未命名节点'),
    collapsed: Boolean(collapsed),
    children: Array.isArray(children) ? children : [],
  };
}

function normalizeNodeTree(raw, fallbackText = '中心主题', visited = new Set()) {
  if (!raw || typeof raw !== 'object' || visited.has(raw)) {
    return createNode(fallbackText);
  }
  visited.add(raw);
  const id = toCleanSingleLine(raw.id, '') || nextNodeId('mm');
  const text = toCleanSingleLine(
    raw.text ?? raw.label ?? raw.title ?? raw.name,
    fallbackText
  );
  const collapsed = Boolean(raw.collapsed);
  const rawChildren = Array.isArray(raw.children) ? raw.children : [];
  const children = [];
  for (const child of rawChildren) {
    if (child && typeof child === 'object' && !visited.has(child)) {
      children.push(normalizeNodeTree(child, '新分支', visited));
    }
  }
  return { id, text, collapsed, children };
}

function cloneTree(node, visited = new Set()) {
  if (!node || typeof node !== 'object' || visited.has(node)) return null;
  visited.add(node);
  const children = [];
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const cloned = cloneTree(child, visited);
      if (cloned) children.push(cloned);
    }
  }
  return {
    id: String(node.id || nextNodeId('mm')),
    text: String(node.text ?? ''),
    collapsed: Boolean(node.collapsed),
    children,
  };
}

function findNodeWithParent(root, targetId, parent = null, index = -1, visited = new Set()) {
  if (!root || typeof root !== 'object' || visited.has(root)) return null;
  visited.add(root);
  if (root.id === targetId) {
    return { node: root, parent, index };
  }
  const children = Array.isArray(root.children) ? root.children : [];
  for (let i = 0; i < children.length; i += 1) {
    const found = findNodeWithParent(children[i], targetId, root, i, visited);
    if (found) return found;
  }
  return null;
}

function createStarterMindMap() {
  return createNode('周末灵感与自我成长计划', [
    createNode('深度阅读与输入', [
      createNode('精选一本非虚构好书（45 分钟沉浸阅读）'),
      createNode('整理 3 条可复用的灵感卡片'),
      createNode('听一期高质量播客并记录金句'),
    ]),
    createNode('身心充电与户外漫步', [
      createNode('公园慢跑或城市骑行 5 公里'),
      createNode('尝试一道健康暖心早午餐'),
      createNode('手机静音 2 小时，专注当下'),
    ]),
    createNode('创意实践与下周准备', [
      createNode('用思维导图梳理下周 3 件最重要的事'),
      createNode('动手完成一个小作品或摄影练习'),
      createNode('复盘本周收获，给下周留出空白时间'),
    ]),
  ]);
}

function createBlankMindMap() {
  return createNode('中心主题', [
    createNode('分支一', [createNode('要点 1'), createNode('要点 2')]),
    createNode('分支二', [createNode('要点 3')]),
  ]);
}

// ============================================================================
// Export 1: Pure Horizontal Tree Layout Algorithm
// ============================================================================

/**
 * Pure horizontal left-to-right tree layout algorithm for mind maps.
 *
 * @param {object | null | undefined} rootNode
 * @param {{ nodeHeight?: number, hGap?: number, vGap?: number }} [options]
 * @returns {{
 *   nodes: Array<{
 *     id: string,
 *     text: string,
 *     x: number,
 *     y: number,
 *     width: number,
 *     height: number,
 *     depth: number,
 *     branchIndex: number,
 *     collapsed: boolean,
 *     hasChildren: boolean,
 *     childCount: number,
 *     hiddenCount: number,
 *     parentId: string | null
 *   }>,
 *   edges: Array<{
 *     fromId: string,
 *     toId: string,
 *     x1: number,
 *     y1: number,
 *     x2: number,
 *     y2: number,
 *     cx1: number,
 *     cy1: number,
 *     cx2: number,
 *     cy2: number,
 *     branchIndex: number
 *   }>,
 *   bounds: { minX: number, minY: number, maxX: number, maxY: number, width: number, height: number }
 * }}
 */
export function computeMindMapLayout(
  rootNode,
  { nodeHeight = 34, hGap = 54, vGap = 14 } = {}
) {
  const safeHeight = Number.isFinite(Number(nodeHeight)) && Number(nodeHeight) > 0 ? Number(nodeHeight) : 34;
  const safeHGap = Number.isFinite(Number(hGap)) && Number(hGap) >= 0 ? Number(hGap) : 54;
  const safeVGap = Number.isFinite(Number(vGap)) && Number(vGap) >= 0 ? Number(vGap) : 14;

  if (!rootNode || typeof rootNode !== 'object') {
    return {
      nodes: [],
      edges: [],
      bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 },
    };
  }

  let syntheticIdCounter = 0;
  const visitedMeasure = new Set();

  /**
   * Measure visible subtree geometry without mutating the input tree.
   */
  function measure(node, depth, branchIndex) {
    visitedMeasure.add(node);
    const id =
      node.id !== undefined && node.id !== null && String(node.id).trim() !== ''
        ? String(node.id)
        : `mm-node-${++syntheticIdCounter}`;
    const text = String(node.text ?? '');
    const rawChildren = Array.isArray(node.children)
      ? node.children.filter((c) => c && typeof c === 'object' && !visitedMeasure.has(c))
      : [];
    const hasChildren = rawChildren.length > 0;
    const collapsed = Boolean(node.collapsed) && hasChildren;
    const hiddenCount = collapsed ? countDescendants(node) : 0;
    const width = estimateNodeWidth(text, { depth, collapsed, hiddenCount });
    const height = safeHeight;

    const visibleChildren = [];
    if (!collapsed && hasChildren) {
      for (let i = 0; i < rawChildren.length; i += 1) {
        const child = rawChildren[i];
        if (visitedMeasure.has(child)) continue;
        const childBranch = depth === 0 ? i : branchIndex;
        visibleChildren.push(measure(child, depth + 1, childBranch));
      }
    }

    let childrenBlockHeight = 0;
    if (visibleChildren.length > 0) {
      for (let i = 0; i < visibleChildren.length; i += 1) {
        childrenBlockHeight += visibleChildren[i].subtreeHeight;
        if (i > 0) childrenBlockHeight += safeVGap;
      }
    }

    const subtreeHeight = Math.max(height, childrenBlockHeight);

    return {
      id,
      text,
      width,
      height,
      depth,
      branchIndex,
      collapsed,
      hasChildren,
      childCount: rawChildren.length,
      hiddenCount,
      visibleChildren,
      childrenBlockHeight,
      subtreeHeight,
    };
  }

  const rootMeta = measure(rootNode, 0, -1);
  const nodes = [];
  const edges = [];

  function place(meta, x, topY, parentId) {
    const centerY = topY + meta.subtreeHeight / 2;
    const y = centerY - meta.height / 2;

    const layoutNode = {
      id: meta.id,
      text: meta.text,
      x,
      y,
      width: meta.width,
      height: meta.height,
      depth: meta.depth,
      branchIndex: meta.branchIndex,
      collapsed: meta.collapsed,
      hasChildren: meta.hasChildren,
      childCount: meta.childCount,
      hiddenCount: meta.hiddenCount,
      parentId,
    };
    nodes.push(layoutNode);

    if (meta.visibleChildren.length > 0) {
      const childX = x + meta.width + safeHGap;
      let cursorY = centerY - meta.childrenBlockHeight / 2;
      for (const childMeta of meta.visibleChildren) {
        const childLayout = place(childMeta, childX, cursorY, meta.id);
        const x1 = layoutNode.x + layoutNode.width;
        const y1 = layoutNode.y + layoutNode.height / 2;
        const x2 = childLayout.x;
        const y2 = childLayout.y + childLayout.height / 2;
        const dx = Math.max(16, (x2 - x1) * 0.5);

        edges.push({
          fromId: layoutNode.id,
          toId: childLayout.id,
          x1,
          y1,
          x2,
          y2,
          cx1: x1 + dx,
          cy1: y1,
          cx2: x2 - dx,
          cy2: y2,
          branchIndex: childLayout.branchIndex,
        });

        cursorY += childMeta.subtreeHeight + safeVGap;
      }
    }

    return layoutNode;
  }

  place(rootMeta, 0, 0, null);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    if (n.x < minX) minX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.x + n.width > maxX) maxX = n.x + n.width;
    if (n.y + n.height > maxY) maxY = n.y + n.height;
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 0;
    maxY = 0;
  }

  return {
    nodes,
    edges,
    bounds: {
      minX,
      minY,
      maxX,
      maxY,
      width: maxX - minX,
      height: maxY - minY,
    },
  };
}

// ============================================================================
// Export 2 & 3: Quick Markdown <-> Mind Map Tree Parser & Serializer
// ============================================================================

function cleanMarkdownInlineText(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return '';
  // Strip trailing ATX heading hashes
  text = text.replace(/\s+#+\s*$/, '').trim();
  // Convert markdown images & links to readable label
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // Unwrap inline code, bold, strikethrough, italic (preserving snake_case identifiers)
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/__([^_]+)__/g, '$1');
  text = text.replace(/~~([^~]+)~~/g, '$1');
  text = text.replace(/(^|[\s(（【「『])\*([^*\s][^*]*?)\*(?=$|[\s.,!?;:）)】」』])/g, '$1$2');
  return toCleanSingleLine(text, '');
}

function measureIndentWidth(indentStr) {
  let width = 0;
  for (const ch of String(indentStr || '')) {
    width += ch === '\t' ? 2 : 1;
  }
  return width;
}

/**
 * Parse Markdown headings (`#`..`######`) and indented bullet/ordered lists
 * into a normalized mind map tree `{ id, text, collapsed: false, children: [] }`.
 *
 * @param {string} markdown
 * @param {string} [fallbackTitle='中心主题']
 * @returns {{ id: string, text: string, collapsed: boolean, children: any[] }}
 */
export function parseQuickMarkdownToTree(markdown, fallbackTitle = '中心主题') {
  const safeFallback = toCleanSingleLine(fallbackTitle, '中心主题');
  const source = String(markdown ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

  if (!source.trim()) {
    return createNode(safeFallback);
  }

  const lines = source.split('\n');
  const items = [];
  const plainLines = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    // Track fenced code blocks so `# comments` inside code do not pollute the mind map.
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (inFence || !trimmed) continue;

    // Ignore horizontal rules & markdown table divider rows
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) continue;
    if (/^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed)) continue;

    // Strip optional leading blockquote markers while keeping list indentation
    const lineForMatch = rawLine.replace(/^(\s*)(?:>\s*)+/, '$1');

    const headingMatch = /^\s*(#{1,6})\s+(.+?)\s*$/.exec(lineForMatch);
    if (headingMatch) {
      const text = cleanMarkdownInlineText(headingMatch[2]);
      if (text) {
        items.push({ kind: 'heading', level: headingMatch[1].length, text });
      }
      continue;
    }

    const unorderedMatch = /^([ \t]*)[-*+]\s+(?:\[(?: |x|X)\]\s+)?(.+?)\s*$/.exec(lineForMatch);
    if (unorderedMatch) {
      const text = cleanMarkdownInlineText(unorderedMatch[2]);
      if (text) {
        items.push({
          kind: 'list',
          indent: measureIndentWidth(unorderedMatch[1]),
          text,
        });
      }
      continue;
    }

    const orderedMatch = /^([ \t]*)\d+[.)]\s+(?:\[(?: |x|X)\]\s+)?(.+?)\s*$/.exec(lineForMatch);
    if (orderedMatch) {
      const text = cleanMarkdownInlineText(orderedMatch[2]);
      if (text) {
        items.push({
          kind: 'list',
          indent: measureIndentWidth(orderedMatch[1]),
          text,
        });
      }
      continue;
    }

    const cleanPlain = cleanMarkdownInlineText(lineForMatch);
    if (cleanPlain) {
      plainLines.push(cleanPlain);
    }
  }

  // Fallback for plain prose without headings or lists
  if (items.length === 0) {
    if (plainLines.length === 0) {
      return createNode(safeFallback);
    }
    if (plainLines.length === 1) {
      const parts = plainLines[0]
        .split(/[。！？；;]+/)
        .map((s) => toCleanSingleLine(s, ''))
        .filter(Boolean);
      if (parts.length <= 1) {
        return createNode(parts[0] || safeFallback);
      }
      return createNode(
        safeFallback,
        parts.slice(0, 12).map((part) => createNode(part))
      );
    }
    const useFirstAsRoot = plainLines[0].length <= 36;
    const rootText = useFirstAsRoot ? plainLines[0] : safeFallback;
    const childLines = (useFirstAsRoot ? plainLines.slice(1) : plainLines).slice(0, 24);
    return createNode(
      rootText,
      childLines.map((line) => createNode(line))
    );
  }

  const h1Count = items.filter((item) => item.kind === 'heading' && item.level === 1).length;
  const firstIsSingleH1 =
    h1Count === 1 && items[0].kind === 'heading' && items[0].level === 1;

  const root = createNode(firstIsSingleH1 ? items[0].text : safeFallback);
  const startIndex = firstIsSingleH1 ? 1 : 0;

  /** @type {Array<{ level: number, node: any }>} */
  const headingStack = [{ level: firstIsSingleH1 ? 1 : 0, node: root }];
  /** @type {Array<{ indent: number, node: any }>} */
  let listStack = [];

  for (let i = startIndex; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind === 'heading') {
      while (
        headingStack.length > 1 &&
        headingStack[headingStack.length - 1].level >= item.level
      ) {
        headingStack.pop();
      }
      const parentNode = headingStack[headingStack.length - 1].node;
      const child = createNode(item.text);
      parentNode.children.push(child);
      headingStack.push({ level: item.level, node: child });
      listStack = [];
    } else if (item.kind === 'list') {
      while (
        listStack.length > 0 &&
        listStack[listStack.length - 1].indent >= item.indent
      ) {
        listStack.pop();
      }
      const parentNode =
        listStack.length > 0
          ? listStack[listStack.length - 1].node
          : headingStack[headingStack.length - 1].node;
      const child = createNode(item.text);
      parentNode.children.push(child);
      listStack.push({ indent: item.indent, node: child });
    }
  }

  return root;
}

/**
 * Serialize a mind map tree back into clean Markdown (`#` root, `##` main branches, indented `-` items).
 *
 * @param {object | null | undefined} rootNode
 * @param {number} [depth=0]
 * @returns {string}
 */
export function treeToQuickMarkdown(rootNode, depth = 0) {
  if (!rootNode || typeof rootNode !== 'object') return '';
  const visited = new Set();

  function serialize(node, curDepth) {
    if (!node || typeof node !== 'object' || visited.has(node)) return [];
    visited.add(node);

    const text = toCleanSingleLine(node.text, '未命名节点');
    const children = Array.isArray(node.children) ? node.children : [];
    const lines = [];

    if (curDepth <= 0) {
      lines.push(`# ${text}`);
      for (const child of children) {
        const childLines = serialize(child, 1);
        if (childLines.length > 0) {
          lines.push('');
          lines.push(...childLines);
        }
      }
      return lines;
    }

    if (curDepth === 1) {
      lines.push(`## ${text}`);
      for (const child of children) {
        lines.push(...serialize(child, 2));
      }
      return lines;
    }

    const indent = '  '.repeat(Math.max(0, curDepth - 2));
    lines.push(`${indent}- ${text}`);
    for (const child of children) {
      lines.push(...serialize(child, curDepth + 1));
    }
    return lines;
  }

  const startDepth = Number.isFinite(Number(depth)) && Number(depth) >= 0 ? Math.floor(Number(depth)) : 0;
  return serialize(rootNode, startDepth).join('\n');
}

// ============================================================================
// API Adapter (apiClient with fetch fallbacks)
// ============================================================================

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
    err.data = data;
    throw err;
  }
  return data;
}

function createApiAdapter(apiClient) {
  const client = apiClient && typeof apiClient === 'object' ? apiClient : {};
  return {
    listMindMaps: () =>
      typeof client.listMindMaps === 'function'
        ? client.listMindMaps()
        : fallbackRequestJson('/api/mindmaps'),
    getMindMap: (id) =>
      typeof client.getMindMap === 'function'
        ? client.getMindMap(id)
        : fallbackRequestJson(`/api/mindmaps/${encodeId(id)}`),
    saveMindMap: (payload) =>
      typeof client.saveMindMap === 'function'
        ? client.saveMindMap(payload)
        : fallbackRequestJson('/api/mindmaps', { method: 'POST', body: payload }),
    deleteMindMap: (id) =>
      typeof client.deleteMindMap === 'function'
        ? client.deleteMindMap(id)
        : fallbackRequestJson(`/api/mindmaps/${encodeId(id)}`, { method: 'DELETE' }),
  };
}

function tryParseJson(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function looksLikeTreeNode(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return (
    typeof obj.text === 'string' ||
    typeof obj.label === 'string' ||
    typeof obj.title === 'string' ||
    Array.isArray(obj.children)
  );
}

function extractTreeFromRecord(record, fallbackTitle = '中心主题') {
  if (!record || typeof record !== 'object') return null;

  const rawCandidates = [
    record.root,
    record.tree,
    record.data,
    record.nodes,
    record.rootJson,
    record.treeJson,
    record.dataJson,
    record.root_json,
    record.tree_json,
    record.data_json,
  ];

  for (const candidate of rawCandidates) {
    if (!candidate) continue;
    const parsed = tryParseJson(candidate);
    if (!parsed || typeof parsed !== 'object') continue;
    if (parsed.root && looksLikeTreeNode(parsed.root)) {
      return normalizeNodeTree(parsed.root, fallbackTitle);
    }
    if (parsed.tree && looksLikeTreeNode(parsed.tree)) {
      return normalizeNodeTree(parsed.tree, fallbackTitle);
    }
    if (looksLikeTreeNode(parsed)) {
      return normalizeNodeTree(parsed, fallbackTitle);
    }
  }

  const md = record.markdown ?? record.content ?? record.md;
  if (typeof md === 'string' && md.trim()) {
    return parseQuickMarkdownToTree(md, fallbackTitle);
  }

  return null;
}

function normalizeSavedMapItem(raw, index = 0) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const id = toCleanSingleLine(obj.id ?? obj.mapId ?? obj.slug, `map-${index}`);
  const title = toCleanSingleLine(obj.title ?? obj.name, '未命名导图');
  const dataObj = tryParseJson(obj.data) || obj.data;
  const theme = normalizeThemeId(obj.theme ?? dataObj?.theme);
  const updatedAt = obj.updatedAt ?? obj.updated_at ?? obj.createdAt ?? obj.created_at ?? '';
  const tree = extractTreeFromRecord(obj, title);
  return { id, title, theme, updatedAt, tree };
}

function extractSavedMapsList(res) {
  const list = Array.isArray(res)
    ? res
    : Array.isArray(res?.maps)
      ? res.maps
      : Array.isArray(res?.mindmaps)
        ? res.mindmaps
        : Array.isArray(res?.mindMaps)
          ? res.mindMaps
          : Array.isArray(res?.items)
            ? res.items
            : Array.isArray(res?.data)
              ? res.data
              : [];
  return list.filter((item) => item && typeof item === 'object').map(normalizeSavedMapItem);
}

function unwrapSingleMapResponse(res) {
  if (!res || typeof res !== 'object') return null;
  const candidate = res.map ?? res.mindmap ?? res.mindMap ?? res.item ?? res.data ?? res;
  if (!candidate || typeof candidate !== 'object') return null;
  return normalizeSavedMapItem(candidate, 0);
}

// ============================================================================
// Scoped Modal CSS Injection (XSS-safe textContent)
// ============================================================================

const MINDMAP_STUDIO_CSS = `
.agent-modal-dialog.mindmap-modal-dialog {
  width: min(1180px, 96vw);
  max-width: 96vw;
  height: min(820px, 90dvh);
  max-height: 90dvh;
}

.agent-modal-dialog.mindmap-modal-dialog .modal-body.mindmap-modal-body {
  padding: 12px 16px 14px;
  gap: 8px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.mm-toolbar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex-shrink: 0;
}

.mm-toolbar-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.mm-toolbar-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}

.mm-select {
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text);
  font-size: 12px;
  max-width: 210px;
  min-width: 112px;
  cursor: pointer;
}

.mm-select.mm-theme-select {
  min-width: 84px;
  max-width: 120px;
}

.mm-select:hover {
  border-color: var(--border-strong);
}

.mm-btn {
  height: 28px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  cursor: pointer;
}

.mm-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text);
}

.mm-btn.is-primary {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text);
  font-weight: 600;
}

.mm-btn.is-primary:hover:not(:disabled) {
  border-color: var(--accent);
}

.mm-btn.is-active {
  background: var(--bg-selected);
  border-color: var(--border-strong);
  color: var(--text);
}

.mm-btn.is-danger:hover:not(:disabled),
.mm-btn.is-confirming {
  background: var(--danger-soft);
  border-color: var(--danger-border);
  color: var(--danger);
}

.mm-btn-icon {
  min-width: 28px;
  padding: 0 7px;
  font-family: var(--font-mono);
}

.mm-zoom-readout {
  min-width: 48px;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}

.mm-edit-bar {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 220px;
  min-width: 180px;
  max-width: 360px;
}

.mm-node-role-pill {
  height: 22px;
  padding: 0 7px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.mm-node-input {
  flex: 1 1 0;
  min-width: 0;
  height: 28px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-input);
  color: var(--text);
  font-size: 12.5px;
}

.mm-node-input:hover {
  border-color: var(--border-strong);
}

.mm-node-input:focus {
  border-color: var(--border-focus);
  outline: none;
}

.mm-md-drawer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--bg-elevated);
  flex-shrink: 0;
}

.mm-md-drawer[hidden] {
  display: none;
}

.mm-md-drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.mm-md-drawer-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
}

.mm-md-drawer-hint {
  font-size: 11.5px;
  color: var(--text-muted);
}

.mm-md-textarea {
  width: 100%;
  min-height: 116px;
  max-height: 200px;
  resize: vertical;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-code);
  color: var(--code-ink);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.5;
}

.mm-md-textarea:focus {
  border-color: var(--border-focus);
  outline: none;
}

.mm-md-drawer-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: wrap;
}

.mm-stage {
  position: relative;
  flex: 1 1 0;
  min-height: 280px;
  width: 100%;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  overflow: hidden;
  user-select: none;
  touch-action: none;
  cursor: grab;
  outline: none;
}

.mm-stage:focus-visible {
  border-color: var(--border-focus);
}

.mm-stage.is-panning {
  cursor: grabbing;
}

.mm-svg {
  display: block;
  width: 100%;
  height: 100%;
}

.mm-node {
  cursor: pointer;
}

.mm-node-box {
  transition: filter 0.12s ease;
}

.mm-node:hover .mm-node-box {
  filter: brightness(1.03);
}

.mm-collapse-toggle {
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.14s ease;
}

.mm-node:hover .mm-collapse-toggle,
.mm-node.is-selected .mm-collapse-toggle,
.mm-collapse-toggle.is-collapsed {
  opacity: 1;
}

.mm-inline-editor {
  position: absolute;
  z-index: 10;
  padding: 0 10px;
  border-radius: 8px;
  border: 2px solid var(--accent);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.22);
  font-family: var(--font-sans);
  font-size: 13px;
  font-weight: 500;
  outline: none;
}

.mm-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  flex-shrink: 0;
  padding-top: 2px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.mm-footer-status {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-variant-numeric: tabular-nums;
}

.mm-dirty-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--warning);
}

.mm-footer-hints {
  color: var(--text-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
`;

function ensureStudioStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(STYLE_ELEMENT_ID)) return;
  const styleEl = document.createElement('style');
  styleEl.id = STYLE_ELEMENT_ID;
  styleEl.textContent = MINDMAP_STUDIO_CSS;
  document.head.appendChild(styleEl);
}

// ============================================================================
// SVG DOM Helpers & Standalone Export Builder
// ============================================================================

function svgEl(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null) {
      node.setAttribute(key, String(value));
    }
  }
  if (text !== null && text !== undefined) {
    node.textContent = String(text);
  }
  return node;
}

function buildBezierPath(edge) {
  const cx1 = Number.isFinite(edge.cx1) ? edge.cx1 : edge.x1 + (edge.x2 - edge.x1) * 0.5;
  const cy1 = Number.isFinite(edge.cy1) ? edge.cy1 : edge.y1;
  const cx2 = Number.isFinite(edge.cx2) ? edge.cx2 : edge.x2 - (edge.x2 - edge.x1) * 0.5;
  const cy2 = Number.isFinite(edge.cy2) ? edge.cy2 : edge.y2;
  return `M ${edge.x1} ${edge.y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${edge.x2} ${edge.y2}`;
}

function renderMindMapLayers(
  edgeLayer,
  nodeLayer,
  layout,
  theme,
  {
    selectedNodeId = null,
    interactive = true,
    onSelectNode = null,
    onEditNode = null,
    onToggleCollapse = null,
  } = {}
) {
  edgeLayer.replaceChildren();
  nodeLayer.replaceChildren();

  const nodeDepthById = new Map();
  for (const n of layout.nodes) {
    nodeDepthById.set(n.id, n.depth);
  }

  // Render smooth cubic Bézier edges
  for (const edge of layout.edges) {
    const color = getBranchColor(theme, edge.branchIndex);
    const parentDepth = nodeDepthById.get(edge.fromId) ?? 1;
    const path = svgEl('path', {
      d: buildBezierPath(edge),
      fill: 'none',
      stroke: color,
      'stroke-width': parentDepth === 0 ? '2.4' : '1.7',
      'stroke-opacity': parentDepth === 0 ? '0.88' : '0.72',
      'stroke-linecap': 'round',
    });
    edgeLayer.appendChild(path);
  }

  // Render nodes
  for (const node of layout.nodes) {
    const isRoot = node.depth === 0;
    const isBranch = node.depth === 1;
    const isSelected = interactive && node.id === selectedNodeId;
    const branchColor = isRoot ? theme.rootStroke : getBranchColor(theme, node.branchIndex);

    const g = svgEl('g', {
      class: `mm-node${isSelected ? ' is-selected' : ''}`,
      'data-node-id': node.id,
      transform: `translate(${node.x}, ${node.y})`,
    });

    // Full untruncated text tooltip
    g.appendChild(svgEl('title', {}, node.text));

    // Selection halo ring
    if (isSelected) {
      g.appendChild(
        svgEl('rect', {
          x: '-4',
          y: '-4',
          width: node.width + 8,
          height: node.height + 8,
          rx: isRoot ? '14' : isBranch ? '12' : '10',
          ry: isRoot ? '14' : isBranch ? '12' : '10',
          fill: theme.selectionGlow,
          stroke: theme.selectionStroke,
          'stroke-width': '2',
        })
      );
    }

    const rectFill = isRoot
      ? theme.rootFill
      : isBranch
        ? hexToRgba(branchColor, theme.branchTintAlpha)
        : theme.nodeFill;

    // For branch nodes, draw opaque canvas backing first so dot grid does not bleed through tint
    if (isBranch) {
      g.appendChild(
        svgEl('rect', {
          x: '0',
          y: '0',
          width: node.width,
          height: node.height,
          rx: '9',
          ry: '9',
          fill: theme.nodeFill,
        })
      );
    }

    const box = svgEl('rect', {
      class: 'mm-node-box',
      x: '0',
      y: '0',
      width: node.width,
      height: node.height,
      rx: isRoot ? '11' : isBranch ? '9' : '7',
      ry: isRoot ? '11' : isBranch ? '9' : '7',
      fill: rectFill,
      stroke: isSelected ? theme.selectionStroke : branchColor,
      'stroke-width': isRoot ? '2' : isBranch ? '1.6' : '1.25',
    });
    g.appendChild(box);

    // Subtle left branch accent bar on depth >= 2 nodes
    if (!isRoot && !isBranch) {
      g.appendChild(
        svgEl('rect', {
          x: '0',
          y: '6',
          width: '3.5',
          height: Math.max(8, node.height - 12),
          rx: '1.75',
          fill: branchColor,
        })
      );
    }

    const fontSize = isRoot ? 13.5 : isBranch ? 12.5 : 12;
    const fontScale = fontSize / 12.5;
    const padLeft = isRoot ? 14 : isBranch ? 12 : 12;
    const padRight = node.collapsed && node.hiddenCount > 0 ? 22 : 12;
    const maxTextWidth = Math.max(24, node.width - padLeft - padRight);
    const displayLabel = fitLabelToWidth(node.text, maxTextWidth, fontScale);

    const textEl = svgEl(
      'text',
      {
        x: isRoot ? node.width / 2 : padLeft,
        y: node.height / 2 + 0.5,
        'text-anchor': isRoot ? 'middle' : 'start',
        'dominant-baseline': 'central',
        fill: isRoot ? theme.rootText : theme.nodeText,
        'font-family': EXPORT_FONT_FAMILY,
        'font-size': String(fontSize),
        'font-weight': isRoot ? '700' : isBranch ? '600' : '500',
      },
      displayLabel
    );
    textEl.style.pointerEvents = 'none';
    g.appendChild(textEl);

    // Collapse / Expand badge on parent nodes
    if (node.hasChildren) {
      if (node.collapsed && node.hiddenCount > 0) {
        const badgeLabel = `+${node.hiddenCount}`;
        const badgeW = Math.max(24, badgeLabel.length * 7 + 10);
        const badgeH = 18;
        const badgeX = node.width - Math.round(badgeW * 0.45);
        const badgeY = Math.round(node.height / 2 - badgeH / 2);

        const badgeGroup = svgEl('g', {
          class: 'mm-collapse-toggle is-collapsed',
          'data-collapse-id': node.id,
        });
        badgeGroup.appendChild(
          svgEl('title', {}, `点击展开 ${node.hiddenCount} 个折叠节点`)
        );
        badgeGroup.appendChild(
          svgEl('rect', {
            x: badgeX,
            y: badgeY,
            width: badgeW,
            height: badgeH,
            rx: '9',
            ry: '9',
            fill: isRoot ? theme.selectionStroke : branchColor,
            stroke: theme.canvasBg,
            'stroke-width': '1.5',
          })
        );
        const badgeText = svgEl(
          'text',
          {
            x: badgeX + badgeW / 2,
            y: badgeY + badgeH / 2 + 0.5,
            'text-anchor': 'middle',
            'dominant-baseline': 'central',
            fill: theme.badgeText,
            'font-family': EXPORT_FONT_FAMILY,
            'font-size': '10.5',
            'font-weight': '700',
          },
          badgeLabel
        );
        badgeText.style.pointerEvents = 'none';
        badgeGroup.appendChild(badgeText);

        if (interactive && typeof onToggleCollapse === 'function') {
          badgeGroup.addEventListener('pointerdown', (e) => e.stopPropagation());
          badgeGroup.addEventListener('click', (e) => {
            e.stopPropagation();
            onToggleCollapse(node.id);
          });
        }
        g.appendChild(badgeGroup);
      } else if (interactive) {
        // Subtle expanded collapse toggle button on right edge (shown on hover/selection)
        const toggleGroup = svgEl('g', {
          class: 'mm-collapse-toggle',
          'data-collapse-id': node.id,
        });
        toggleGroup.appendChild(svgEl('title', {}, '点击折叠分支'));
        toggleGroup.appendChild(
          svgEl('circle', {
            cx: node.width,
            cy: node.height / 2,
            r: '7.5',
            fill: theme.toggleFill,
            stroke: isRoot ? theme.selectionStroke : branchColor,
            'stroke-width': '1.4',
          })
        );
        toggleGroup.appendChild(
          svgEl('line', {
            x1: node.width - 3.5,
            y1: node.height / 2,
            x2: node.width + 3.5,
            y2: node.height / 2,
            stroke: isRoot ? theme.selectionStroke : branchColor,
            'stroke-width': '1.6',
            'stroke-linecap': 'round',
          })
        );
        if (typeof onToggleCollapse === 'function') {
          toggleGroup.addEventListener('pointerdown', (e) => e.stopPropagation());
          toggleGroup.addEventListener('click', (e) => {
            e.stopPropagation();
            onToggleCollapse(node.id);
          });
        }
        g.appendChild(toggleGroup);
      }
    }

    if (interactive) {
      g.addEventListener('click', (e) => {
        e.stopPropagation();
        onSelectNode?.(node.id);
      });
      g.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        onEditNode?.(node.id);
      });
    }

    nodeLayer.appendChild(g);
  }
}

function buildStandaloneExportSvg(layout, theme, padding = 48) {
  const b = layout.bounds;
  const extraRight = 24; // room for any collapsed +N badges on rightmost nodes
  const width = Math.max(320, Math.ceil(b.width + padding * 2 + extraRight));
  const height = Math.max(180, Math.ceil(b.height + padding * 2));
  const offsetX = padding - b.minX;
  const offsetY = padding - b.minY;

  const exportSvg = svgEl('svg', {
    xmlns: SVG_NS,
    width: String(width),
    height: String(height),
    viewBox: `0 0 ${width} ${height}`,
  });

  // Solid theme background (guarantees crisp opaque PNG export without taint)
  exportSvg.appendChild(
    svgEl('rect', {
      x: '0',
      y: '0',
      width: String(width),
      height: String(height),
      fill: theme.canvasBg,
    })
  );

  const viewportG = svgEl('g', {
    transform: `translate(${offsetX}, ${offsetY})`,
  });
  const edgeLayer = svgEl('g');
  const nodeLayer = svgEl('g');

  renderMindMapLayers(edgeLayer, nodeLayer, layout, theme, { interactive: false });

  viewportG.append(edgeLayer, nodeLayer);
  exportSvg.appendChild(viewportG);
  return { svg: exportSvg, width, height };
}

function exportMindMapAsSvg(rootNode, theme) {
  const layout = computeMindMapLayout(rootNode);
  const { svg } = buildStandaloneExportSvg(layout, theme);
  const xml = new XMLSerializer().serializeToString(svg);
  const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
  triggerBlobDownload(blob, buildSafeFilename(rootNode.text, 'svg'));
}

async function exportMindMapAsPng(rootNode, theme) {
  const layout = computeMindMapLayout(rootNode);
  const { svg, width, height } = buildStandaloneExportSvg(layout, theme);
  const xml = new XMLSerializer().serializeToString(svg);
  const svgBlob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
  const svgUrl = URL.createObjectURL(svgBlob);

  try {
    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('SVG 渲染到图像失败'));
      image.src = svgUrl;
    });

    const maxDim = 4096;
    const dpr = Math.min(2, maxDim / Math.max(width, height, 1));
    const scale = Math.max(1, dpr);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('无法创建 2D Canvas 绘图上下文');
    }
    ctx.fillStyle = theme.canvasBg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);

    const pngBlob = await new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('PNG 编码失败'));
      }, 'image/png');
    });

    triggerBlobDownload(pngBlob, buildSafeFilename(rootNode.text, 'png'));
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

function exportMindMapAsMarkdown(rootNode) {
  const md = treeToQuickMarkdown(rootNode);
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  triggerBlobDownload(blob, buildSafeFilename(rootNode.text, 'md'));
}

// ============================================================================
// Export 4: Interactive Mind Map Studio Controller
// ============================================================================

/**
 * Initialize the Interactive Mind Map Studio modal controller.
 *
 * @param {Object} [options]
 * @param {(opts: { id: string, title: string, type: string, onCleanup?: () => void }) => { overlay: HTMLElement, body: HTMLElement, close?: () => void, isOpen?: () => boolean }} [options.openAgentModal]
 * @param {{
 *   listMindMaps?: () => Promise<any>,
 *   getMindMap?: (id: string) => Promise<any>,
 *   saveMindMap?: (payload: any) => Promise<any>,
 *   deleteMindMap?: (id: string) => Promise<any>
 * }} [options.apiClient]
 * @param {() => string} [options.getLatestAssistantText]
 * @returns {{ openMindMapModal: (opts?: { mapId?: string, markdown?: string, title?: string }) => any }}
 */
export function initMindMapStudio({
  openAgentModal,
  apiClient,
  getLatestAssistantText,
} = {}) {
  const api = createApiAdapter(apiClient);
  let instanceCounter = 0;

  /**
   * Open the Interactive Mind Map Studio modal.
   * @param {{ mapId?: string, markdown?: string, title?: string }} [opts]
   */
  function openMindMapModal({ mapId = null, markdown = '', title = '' } = {}) {
    if (typeof openAgentModal !== 'function') {
      return null;
    }

    ensureStudioStyles();
    instanceCounter += 1;
    const gridPatternId = `mm-dot-grid-${instanceCounter}`;

    let disposed = false;
    let userTouched = false;
    let isDirty = false;
    let isSaving = false;
    let currentMapId = mapId ? String(mapId) : null;
    let savedMaps = [];
    let activeThemeId = 'warm-paper';

    let rootNode = markdown && String(markdown).trim()
      ? parseQuickMarkdownToTree(markdown, title || '思维导图')
      : createStarterMindMap();
    let selectedNodeId = rootNode.id;
    let currentLayout = computeMindMapLayout(rootNode);

    const view = { tx: 60, ty: 120, scale: 1 };
    const undoStack = [];
    const redoStack = [];

    let inlineEditorEl = null;
    let editingNodeId = null;
    let isPanning = false;
    let panPointerId = null;
    let panStartX = 0;
    let panStartY = 0;
    let panOriginTx = 0;
    let panOriginTy = 0;
    let deleteConfirmTimer = null;
    let deleteConfirmArmed = false;
    let editInputDirtySnapshotTaken = false;

    const cleanupFns = [];

    const onCleanup = () => {
      disposed = true;
      if (deleteConfirmTimer) {
        clearTimeout(deleteConfirmTimer);
        deleteConfirmTimer = null;
      }
      for (const fn of cleanupFns.splice(0)) {
        try {
          fn();
        } catch {
          // Ignore listener cleanup errors.
        }
      }
    };

    const modal = openAgentModal({
      id: 'mindmap-modal-overlay',
      title: '交互式思维导图白板',
      type: 'mindmap-studio',
      onCleanup,
    });

    if (!modal || !modal.body) {
      return null;
    }

    const dialogEl =
      modal.overlay?.querySelector?.('.agent-modal-dialog') ||
      modal.overlay?.querySelector?.('.modal-dialog');
    if (dialogEl) {
      dialogEl.classList.add('mindmap-modal-dialog');
    }
    modal.body.classList.add('mindmap-modal-body');

    const isStillActive = () =>
      !disposed && (typeof modal.isOpen !== 'function' || modal.isOpen());

    // --- DOM Construction (Strictly XSS-safe createElement / createElementNS / textContent) ---

    const toolbar = document.createElement('div');
    toolbar.className = 'mm-toolbar';

    // Row 1: Saved maps, sources, theme, save & exports
    const row1 = document.createElement('div');
    row1.className = 'mm-toolbar-row';

    const docGroup = document.createElement('div');
    docGroup.className = 'mm-toolbar-group';

    const savedSelect = document.createElement('select');
    savedSelect.className = 'mm-select';
    savedSelect.setAttribute('aria-label', '已保存的思维导图');

    const deleteMapBtn = document.createElement('button');
    deleteMapBtn.type = 'button';
    deleteMapBtn.className = 'mm-btn is-danger';
    deleteMapBtn.textContent = '删除导图';
    deleteMapBtn.title = '删除当前已保存的思维导图';
    deleteMapBtn.disabled = true;

    const newMapBtn = document.createElement('button');
    newMapBtn.type = 'button';
    newMapBtn.className = 'mm-btn';
    newMapBtn.textContent = '+ 新建导图';

    const fromReplyBtn = document.createElement('button');
    fromReplyBtn.type = 'button';
    fromReplyBtn.className = 'mm-btn';
    fromReplyBtn.textContent = '从最近回复生成';
    fromReplyBtn.title = '解析当前会话中最近一条助手回复为思维导图';

    const importMdBtn = document.createElement('button');
    importMdBtn.type = 'button';
    importMdBtn.className = 'mm-btn';
    importMdBtn.textContent = '导入 Markdown';
    importMdBtn.setAttribute('aria-expanded', 'false');

    const themeSelect = document.createElement('select');
    themeSelect.className = 'mm-select mm-theme-select';
    themeSelect.setAttribute('aria-label', '切换导图主题');
    for (const themeDef of MINDMAP_THEMES) {
      const opt = document.createElement('option');
      opt.value = themeDef.id;
      opt.textContent = `主题：${themeDef.label}`;
      if (themeDef.id === activeThemeId) opt.selected = true;
      themeSelect.appendChild(opt);
    }

    docGroup.append(
      savedSelect,
      deleteMapBtn,
      newMapBtn,
      fromReplyBtn,
      importMdBtn,
      themeSelect
    );

    const ioGroup = document.createElement('div');
    ioGroup.className = 'mm-toolbar-group';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'mm-btn is-primary';
    saveBtn.textContent = '保存';
    saveBtn.title = '保存到本地 SQLite (Ctrl+S)';

    const exportSvgBtn = document.createElement('button');
    exportSvgBtn.type = 'button';
    exportSvgBtn.className = 'mm-btn';
    exportSvgBtn.textContent = '导出 SVG';

    const exportPngBtn = document.createElement('button');
    exportPngBtn.type = 'button';
    exportPngBtn.className = 'mm-btn';
    exportPngBtn.textContent = '导出 PNG';

    const exportMdBtn = document.createElement('button');
    exportMdBtn.type = 'button';
    exportMdBtn.className = 'mm-btn';
    exportMdBtn.textContent = '导出 MD';

    ioGroup.append(saveBtn, exportSvgBtn, exportPngBtn, exportMdBtn);
    row1.append(docGroup, ioGroup);

    // Row 2: Selected node editor, node structure actions, zoom controls
    const row2 = document.createElement('div');
    row2.className = 'mm-toolbar-row';

    const editBar = document.createElement('div');
    editBar.className = 'mm-edit-bar';

    const rolePill = document.createElement('span');
    rolePill.className = 'mm-node-role-pill';
    rolePill.textContent = '中心';

    const nodeInput = document.createElement('input');
    nodeInput.type = 'text';
    nodeInput.className = 'mm-node-input';
    nodeInput.setAttribute('aria-label', '编辑选中节点文字');
    nodeInput.placeholder = '输入当前节点标题…';

    editBar.append(rolePill, nodeInput);

    const nodeOpsGroup = document.createElement('div');
    nodeOpsGroup.className = 'mm-toolbar-group';

    const addChildBtn = document.createElement('button');
    addChildBtn.type = 'button';
    addChildBtn.className = 'mm-btn';
    addChildBtn.textContent = '+ 子节点 (Tab)';

    const addSiblingBtn = document.createElement('button');
    addSiblingBtn.type = 'button';
    addSiblingBtn.className = 'mm-btn';
    addSiblingBtn.textContent = '+ 同级 (Enter)';

    const toggleCollapseBtn = document.createElement('button');
    toggleCollapseBtn.type = 'button';
    toggleCollapseBtn.className = 'mm-btn';
    toggleCollapseBtn.textContent = '折叠/展开';

    const deleteNodeBtn = document.createElement('button');
    deleteNodeBtn.type = 'button';
    deleteNodeBtn.className = 'mm-btn is-danger';
    deleteNodeBtn.textContent = '删除节点';

    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'mm-btn';
    undoBtn.textContent = '撤销';
    undoBtn.title = '撤销 (Ctrl+Z)';

    const redoBtn = document.createElement('button');
    redoBtn.type = 'button';
    redoBtn.className = 'mm-btn';
    redoBtn.textContent = '重做';
    redoBtn.title = '重做 (Ctrl+Y)';

    nodeOpsGroup.append(
      addChildBtn,
      addSiblingBtn,
      toggleCollapseBtn,
      deleteNodeBtn,
      undoBtn,
      redoBtn
    );

    const zoomGroup = document.createElement('div');
    zoomGroup.className = 'mm-toolbar-group';

    const zoomOutBtn = document.createElement('button');
    zoomOutBtn.type = 'button';
    zoomOutBtn.className = 'mm-btn mm-btn-icon';
    zoomOutBtn.textContent = '-';
    zoomOutBtn.title = '缩小';
    zoomOutBtn.setAttribute('aria-label', '缩小画布');

    const zoomResetBtn = document.createElement('button');
    zoomResetBtn.type = 'button';
    zoomResetBtn.className = 'mm-btn mm-zoom-readout';
    zoomResetBtn.textContent = '100%';
    zoomResetBtn.title = '重置为 100% 缩放';

    const zoomInBtn = document.createElement('button');
    zoomInBtn.type = 'button';
    zoomInBtn.className = 'mm-btn mm-btn-icon';
    zoomInBtn.textContent = '+';
    zoomInBtn.title = '放大';
    zoomInBtn.setAttribute('aria-label', '放大画布');

    const fitBtn = document.createElement('button');
    fitBtn.type = 'button';
    fitBtn.className = 'mm-btn';
    fitBtn.textContent = '适应画布';
    fitBtn.title = '自动缩放并居中全部节点 (Ctrl+0)';

    zoomGroup.append(zoomOutBtn, zoomResetBtn, zoomInBtn, fitBtn);
    row2.append(editBar, nodeOpsGroup, zoomGroup);
    toolbar.append(row1, row2);

    // Inline Markdown Import Drawer
    const mdDrawer = document.createElement('div');
    mdDrawer.className = 'mm-md-drawer';
    mdDrawer.hidden = true;

    const mdDrawerHead = document.createElement('div');
    mdDrawerHead.className = 'mm-md-drawer-head';
    const mdDrawerTitle = document.createElement('span');
    mdDrawerTitle.className = 'mm-md-drawer-title';
    mdDrawerTitle.textContent = '导入 Markdown 大纲';
    const mdDrawerHint = document.createElement('span');
    mdDrawerHint.className = 'mm-md-drawer-hint';
    mdDrawerHint.textContent = '支持 # / ## 标题与缩进无序/有序列表 (- / * / 1.)，自动忽略代码块';
    mdDrawerHead.append(mdDrawerTitle, mdDrawerHint);

    const mdTextarea = document.createElement('textarea');
    mdTextarea.className = 'mm-md-textarea';
    mdTextarea.spellcheck = false;
    mdTextarea.setAttribute('aria-label', 'Markdown 导入内容');
    mdTextarea.placeholder = '# 中心主题\n\n## 分支一\n- 要点 A\n  - 细节 A1\n- 要点 B\n\n## 分支二\n- 要点 C';

    const mdDrawerActions = document.createElement('div');
    mdDrawerActions.className = 'mm-md-drawer-actions';

    const mdFillCurrentBtn = document.createElement('button');
    mdFillCurrentBtn.type = 'button';
    mdFillCurrentBtn.className = 'mm-btn';
    mdFillCurrentBtn.textContent = '载入当前导图 MD';

    const mdCancelBtn = document.createElement('button');
    mdCancelBtn.type = 'button';
    mdCancelBtn.className = 'mm-btn';
    mdCancelBtn.textContent = '收起';

    const mdApplyBtn = document.createElement('button');
    mdApplyBtn.type = 'button';
    mdApplyBtn.className = 'mm-btn is-primary';
    mdApplyBtn.textContent = '解析并生成导图';

    mdDrawerActions.append(mdFillCurrentBtn, mdCancelBtn, mdApplyBtn);
    mdDrawer.append(mdDrawerHead, mdTextarea, mdDrawerActions);

    // Interactive SVG Stage
    const stage = document.createElement('div');
    stage.className = 'mm-stage';
    stage.setAttribute('tabindex', '0');

    const svg = svgEl('svg', {
      role: 'img',
      'aria-label': '交互式思维导图画布',
      class: 'mm-svg',
    });

    const defs = svgEl('defs');
    const dotPattern = svgEl('pattern', {
      id: gridPatternId,
      width: '22',
      height: '22',
      patternUnits: 'userSpaceOnUse',
    });
    const dotCircle = svgEl('circle', {
      cx: '11',
      cy: '11',
      r: '1.15',
      fill: getTheme(activeThemeId).gridDot,
    });
    dotPattern.appendChild(dotCircle);
    defs.appendChild(dotPattern);

    const bgRect = svgEl('rect', {
      x: '0',
      y: '0',
      width: '100%',
      height: '100%',
      fill: getTheme(activeThemeId).canvasBg,
    });
    const gridRect = svgEl('rect', {
      x: '0',
      y: '0',
      width: '100%',
      height: '100%',
      fill: `url(#${gridPatternId})`,
    });

    const viewportG = svgEl('g', { class: 'mm-viewport' });
    const edgeLayer = svgEl('g', { class: 'mm-edges-layer' });
    const nodeLayer = svgEl('g', { class: 'mm-nodes-layer' });
    viewportG.append(edgeLayer, nodeLayer);
    svg.append(defs, bgRect, gridRect, viewportG);
    stage.appendChild(svg);

    // Footer Status & Shortcuts Hint Bar
    const footer = document.createElement('div');
    footer.className = 'mm-footer';

    const footerStatus = document.createElement('div');
    footerStatus.className = 'mm-footer-status';
    const dirtyDot = document.createElement('span');
    dirtyDot.className = 'mm-dirty-dot';
    dirtyDot.hidden = true;
    const statusText = document.createElement('span');
    footerStatus.append(dirtyDot, statusText);

    const footerHints = document.createElement('span');
    footerHints.className = 'mm-footer-hints';
    footerHints.textContent =
      '拖拽画布平移 · 滚轮缩放 · 双击节点编辑 · Tab 添加子节点 · Enter 添加同级 · Delete 删除';

    footer.append(footerStatus, footerHints);

    modal.body.replaceChildren(toolbar, mdDrawer, stage, footer);

    // --- State Management & History ---

    function pushUndoSnapshot() {
      const snapshot = cloneTree(rootNode);
      if (!snapshot) return;
      undoStack.push({ tree: snapshot, selectedNodeId });
      if (undoStack.length > MAX_HISTORY_ENTRIES) {
        undoStack.shift();
      }
      redoStack.length = 0;
    }

    function markDirty() {
      userTouched = true;
      isDirty = true;
    }

    function resetDeleteConfirm() {
      deleteConfirmArmed = false;
      if (deleteConfirmTimer) {
        clearTimeout(deleteConfirmTimer);
        deleteConfirmTimer = null;
      }
      deleteMapBtn.classList.remove('is-confirming');
      deleteMapBtn.textContent = '删除导图';
    }

    function focusStageSafely() {
      if (stage.isConnected) {
        try {
          stage.focus({ preventScroll: true });
        } catch {
          // Ignore focus errors in minimal DOM environments.
        }
      }
    }

    function applyViewportTransform() {
      viewportG.setAttribute(
        'transform',
        `translate(${view.tx.toFixed(2)}, ${view.ty.toFixed(2)}) scale(${view.scale.toFixed(4)})`
      );
      dotPattern.setAttribute(
        'patternTransform',
        `translate(${view.tx.toFixed(2)} ${view.ty.toFixed(2)}) scale(${view.scale.toFixed(4)})`
      );
      zoomResetBtn.textContent = `${Math.round(view.scale * 100)}%`;
      repositionInlineEditor();
    }

    function syncSavedSelect() {
      savedSelect.replaceChildren();

      if (!currentMapId) {
        const draftOpt = document.createElement('option');
        draftOpt.value = '';
        draftOpt.textContent = `未保存：${toCleanSingleLine(rootNode.text, '未命名导图').slice(0, 18)}`;
        draftOpt.selected = true;
        savedSelect.appendChild(draftOpt);
      }

      for (const item of savedMaps) {
        const opt = document.createElement('option');
        opt.value = item.id;
        opt.textContent = item.title;
        if (currentMapId && item.id === currentMapId) {
          opt.selected = true;
        }
        savedSelect.appendChild(opt);
      }

      if (savedSelect.options.length === 0) {
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = '暂无已保存导图';
        savedSelect.appendChild(emptyOpt);
      }

      deleteMapBtn.disabled = !currentMapId || !savedMaps.some((m) => m.id === currentMapId);
      if (deleteMapBtn.disabled) resetDeleteConfirm();
    }

    function syncControlsAndFooter() {
      const found = findNodeWithParent(rootNode, selectedNodeId);
      const selected = found ? found.node : rootNode;
      if (!found) {
        selectedNodeId = rootNode.id;
      }

      const isRoot = selected.id === rootNode.id;
      const isBranch = found?.parent?.id === rootNode.id;
      const hasChildren = Array.isArray(selected.children) && selected.children.length > 0;

      rolePill.textContent = isRoot ? '中心' : isBranch ? '分支' : '子节点';

      if (document.activeElement !== nodeInput) {
        nodeInput.value = selected.text;
      }

      addSiblingBtn.disabled = isRoot;
      deleteNodeBtn.disabled = isRoot;
      toggleCollapseBtn.disabled = !hasChildren;
      toggleCollapseBtn.textContent =
        hasChildren && selected.collapsed ? '展开节点' : '折叠/展开';
      undoBtn.disabled = undoStack.length === 0;
      redoBtn.disabled = redoStack.length === 0;

      saveBtn.disabled = isSaving;
      saveBtn.textContent = isSaving ? '保存中…' : isDirty ? '保存 *' : '保存';

      const totalNodes = countAllNodes(rootNode);
      const visibleNodes = currentLayout.nodes.length;
      const hiddenPart =
        visibleNodes < totalNodes ? `（已折叠 ${totalNodes - visibleNodes}）` : '';
      const savePart = currentMapId
        ? isDirty
          ? '未保存修改'
          : '已保存到本地'
        : '本地草稿';
      dirtyDot.hidden = !isDirty;
      statusText.textContent = `共 ${totalNodes} 个节点${hiddenPart} · ${savePart}`;

      syncSavedSelect();
    }

    function renderCanvas() {
      const theme = getTheme(activeThemeId);
      stage.style.background = theme.canvasBg;
      bgRect.setAttribute('fill', theme.canvasBg);
      dotCircle.setAttribute('fill', theme.gridDot);
      themeSelect.value = theme.id;

      // Ensure selectedNodeId refers to a visible node (if hidden inside a collapsed ancestor, select ancestor)
      currentLayout = computeMindMapLayout(rootNode);
      const visibleSet = new Set(currentLayout.nodes.map((n) => n.id));
      if (!visibleSet.has(selectedNodeId)) {
        selectedNodeId = rootNode.id;
      }

      renderMindMapLayers(edgeLayer, nodeLayer, currentLayout, theme, {
        selectedNodeId,
        interactive: true,
        onSelectNode: (nodeId) => {
          closeInlineEditor(true);
          selectedNodeId = nodeId;
          editInputDirtySnapshotTaken = false;
          renderCanvas();
          focusStageSafely();
        },
        onEditNode: (nodeId) => {
          selectedNodeId = nodeId;
          renderCanvas();
          openInlineEditor(nodeId);
        },
        onToggleCollapse: (nodeId) => {
          closeInlineEditor(true);
          toggleCollapseNode(nodeId);
          focusStageSafely();
        },
      });

      applyViewportTransform();
      syncControlsAndFooter();
    }

    function fitToCanvas() {
      const rect = stage.getBoundingClientRect();
      const stageW = rect.width > 60 ? rect.width : stage.clientWidth || 960;
      const stageH = rect.height > 60 ? rect.height : stage.clientHeight || 520;
      const b = currentLayout.bounds;
      const padX = 56;
      const padY = 48;
      const contentW = Math.max(1, b.width + 24);
      const contentH = Math.max(1, b.height);

      const scaleX = (stageW - padX * 2) / contentW;
      const scaleY = (stageH - padY * 2) / contentH;
      const nextScale = clamp(Math.min(scaleX, scaleY), 0.35, 1.25);

      view.scale = nextScale;
      view.tx = (stageW - b.width * nextScale) / 2 - b.minX * nextScale;
      view.ty = (stageH - b.height * nextScale) / 2 - b.minY * nextScale;
      applyViewportTransform();
    }

    function zoomAroundPoint(nextScale, pivotX, pivotY) {
      const clamped = clamp(nextScale, MIN_SCALE, MAX_SCALE);
      if (Math.abs(clamped - view.scale) < 0.0001) return;
      const worldX = (pivotX - view.tx) / view.scale;
      const worldY = (pivotY - view.ty) / view.scale;
      view.scale = clamped;
      view.tx = pivotX - worldX * clamped;
      view.ty = pivotY - worldY * clamped;
      applyViewportTransform();
    }

    function zoomByStep(factor) {
      const rect = stage.getBoundingClientRect();
      const cx = (rect.width || 900) / 2;
      const cy = (rect.height || 500) / 2;
      zoomAroundPoint(view.scale * factor, cx, cy);
    }

    // --- Inline Node Renaming Overlay ---

    function repositionInlineEditor() {
      if (!inlineEditorEl || !editingNodeId) return;
      const targetLayout = currentLayout.nodes.find((n) => n.id === editingNodeId);
      if (!targetLayout) return;
      const rect = stage.getBoundingClientRect();
      const stageW = rect.width || stage.clientWidth || 960;
      const stageH = rect.height || stage.clientHeight || 520;
      const boxW = Math.max(140, Math.round(targetLayout.width * view.scale + 24));
      const boxH = Math.max(30, Math.round(targetLayout.height * view.scale));
      const rawLeft = Math.round(view.tx + targetLayout.x * view.scale);
      const rawTop = Math.round(view.ty + targetLayout.y * view.scale);
      inlineEditorEl.style.left = `${clamp(rawLeft, 6, Math.max(6, stageW - boxW - 6))}px`;
      inlineEditorEl.style.top = `${clamp(rawTop, 6, Math.max(6, stageH - boxH - 6))}px`;
      inlineEditorEl.style.width = `${boxW}px`;
      inlineEditorEl.style.height = `${boxH}px`;
    }

    function closeInlineEditor(commit) {
      if (!inlineEditorEl) return;
      const inputEl = inlineEditorEl;
      const nodeId = editingNodeId;
      inlineEditorEl = null;
      editingNodeId = null;

      if (commit && nodeId) {
        const nextText = toCleanSingleLine(inputEl.value, '');
        const found = findNodeWithParent(rootNode, nodeId);
        if (found && nextText && nextText !== found.node.text) {
          pushUndoSnapshot();
          found.node.text = nextText;
          markDirty();
        }
      }

      inputEl.remove();
      renderCanvas();
    }

    function openInlineEditor(nodeId) {
      closeInlineEditor(true);
      const found = findNodeWithParent(rootNode, nodeId);
      if (!found) return;
      const theme = getTheme(activeThemeId);

      editingNodeId = nodeId;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'mm-inline-editor';
      input.setAttribute('aria-label', '内联重命名节点');
      input.value = found.node.text;
      input.style.background = theme.nodeFill;
      input.style.color = theme.nodeText;
      input.style.borderColor = theme.selectionStroke;

      input.addEventListener('pointerdown', (e) => e.stopPropagation());
      input.addEventListener('dblclick', (e) => e.stopPropagation());
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          closeInlineEditor(true);
          focusStageSafely();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeInlineEditor(false);
          focusStageSafely();
        }
      });
      input.addEventListener('blur', () => {
        if (inlineEditorEl === input) {
          closeInlineEditor(true);
        }
      });

      inlineEditorEl = input;
      stage.appendChild(input);
      repositionInlineEditor();
      input.focus();
      input.select();
    }

    // --- Mind Map Tree Editing Actions ---

    function handleAddChild() {
      closeInlineEditor(true);
      const found = findNodeWithParent(rootNode, selectedNodeId);
      const target = found ? found.node : rootNode;
      pushUndoSnapshot();
      target.collapsed = false;
      if (!Array.isArray(target.children)) target.children = [];
      const child = createNode('新分支');
      target.children.push(child);
      selectedNodeId = child.id;
      editInputDirtySnapshotTaken = false;
      markDirty();
      renderCanvas();
    }

    function handleAddSibling() {
      closeInlineEditor(true);
      const found = findNodeWithParent(rootNode, selectedNodeId);
      if (!found || !found.parent) {
        safeToast('根节点不支持同级节点，请按 Tab 添加子节点', 'info', 2000);
        return;
      }
      pushUndoSnapshot();
      const sibling = createNode('同级节点');
      found.parent.children.splice(found.index + 1, 0, sibling);
      selectedNodeId = sibling.id;
      editInputDirtySnapshotTaken = false;
      markDirty();
      renderCanvas();
    }

    function handleDeleteNode() {
      closeInlineEditor(true);
      const found = findNodeWithParent(rootNode, selectedNodeId);
      if (!found || !found.parent) {
        safeToast('根节点不可删除', 'info', 1800);
        return;
      }
      pushUndoSnapshot();
      const siblings = found.parent.children;
      siblings.splice(found.index, 1);
      if (siblings.length > 0) {
        const nextIdx = Math.min(found.index, siblings.length - 1);
        selectedNodeId = siblings[nextIdx].id;
      } else {
        selectedNodeId = found.parent.id;
      }
      editInputDirtySnapshotTaken = false;
      markDirty();
      renderCanvas();
    }

    function toggleCollapseNode(nodeId = selectedNodeId) {
      const found = findNodeWithParent(rootNode, nodeId);
      if (!found || !Array.isArray(found.node.children) || found.node.children.length === 0) {
        return;
      }
      pushUndoSnapshot();
      found.node.collapsed = !found.node.collapsed;
      selectedNodeId = found.node.id;
      markDirty();
      renderCanvas();
    }

    function handleUndo() {
      closeInlineEditor(false);
      if (undoStack.length === 0) return;
      const currentSnapshot = cloneTree(rootNode);
      if (currentSnapshot) {
        redoStack.push({ tree: currentSnapshot, selectedNodeId });
      }
      const prev = undoStack.pop();
      rootNode = prev.tree;
      selectedNodeId = prev.selectedNodeId || rootNode.id;
      editInputDirtySnapshotTaken = false;
      markDirty();
      renderCanvas();
    }

    function handleRedo() {
      closeInlineEditor(false);
      if (redoStack.length === 0) return;
      const currentSnapshot = cloneTree(rootNode);
      if (currentSnapshot) {
        undoStack.push({ tree: currentSnapshot, selectedNodeId });
      }
      const next = redoStack.pop();
      rootNode = next.tree;
      selectedNodeId = next.selectedNodeId || rootNode.id;
      editInputDirtySnapshotTaken = false;
      markDirty();
      renderCanvas();
    }

    function navigateSelectionByArrow(key) {
      const found = findNodeWithParent(rootNode, selectedNodeId);
      if (!found) return;
      const { node, parent, index } = found;

      if (key === 'ArrowLeft' && parent) {
        selectedNodeId = parent.id;
        renderCanvas();
        return;
      }
      if (key === 'ArrowRight' && Array.isArray(node.children) && node.children.length > 0) {
        if (node.collapsed) {
          toggleCollapseNode(node.id);
        }
        selectedNodeId = node.children[0].id;
        renderCanvas();
        return;
      }
      if (key === 'ArrowUp' && parent && index > 0) {
        selectedNodeId = parent.children[index - 1].id;
        renderCanvas();
        return;
      }
      if (key === 'ArrowDown' && parent && index < parent.children.length - 1) {
        selectedNodeId = parent.children[index + 1].id;
        renderCanvas();
      }
    }

    // --- Persistence Actions ---

    async function refreshSavedMapsList({ autoLoadFirst = false } = {}) {
      try {
        const res = await api.listMindMaps();
        if (!isStillActive()) return;
        savedMaps = extractSavedMapsList(res);
        syncSavedSelect();

        if (autoLoadFirst && !userTouched && !markdown && !mapId && savedMaps.length > 0) {
          await loadSavedMap(savedMaps[0].id, { silent: true });
        }
      } catch {
        // Keep local starter map usable even if persistence API is offline.
        if (isStillActive()) {
          syncSavedSelect();
        }
      }
    }

    async function loadSavedMap(id, { silent = false } = {}) {
      if (!id) return;
      closeInlineEditor(false);
      resetDeleteConfirm();

      try {
        let record = null;
        try {
          const res = await api.getMindMap(id);
          record = unwrapSingleMapResponse(res);
        } catch (fetchErr) {
          const cached = savedMaps.find((m) => m.id === id);
          if (cached?.tree) {
            record = cached;
          } else {
            throw fetchErr;
          }
        }
        if (!isStillActive()) return;
        if (!record) throw new Error('导图数据为空');

        const loadedTree = record.tree || createNode(record.title || '未命名导图');
        rootNode = loadedTree;
        currentMapId = record.id || id;
        activeThemeId = normalizeThemeId(record.theme || activeThemeId);
        selectedNodeId = rootNode.id;
        undoStack.length = 0;
        redoStack.length = 0;
        isDirty = false;
        editInputDirtySnapshotTaken = false;
        renderCanvas();
        fitToCanvas();
        if (!silent) {
          safeToast(`已加载导图：${rootNode.text}`, 'success', 1800);
        }
      } catch (err) {
        if (!silent) {
          safeToast(`加载导图失败：${err?.message || '未知错误'}`, 'error');
        }
      }
    }

    async function handleSaveMap() {
      closeInlineEditor(true);
      if (isSaving) return;
      isSaving = true;
      syncControlsAndFooter();

      const mapTitle = toCleanSingleLine(rootNode.text, '未命名思维导图');
      const snapshot = cloneTree(rootNode);
      const payload = {
        ...(currentMapId ? { id: currentMapId } : {}),
        title: mapTitle,
        theme: activeThemeId,
        root: snapshot,
        tree: snapshot,
        data: snapshot,
        markdown: treeToQuickMarkdown(snapshot),
      };

      try {
        const res = await api.saveMindMap(payload);
        if (!isStillActive()) return;
        const saved = unwrapSingleMapResponse(res);
        const savedId =
          saved?.id ||
          toCleanSingleLine(res?.id ?? res?.map?.id ?? res?.mindmap?.id ?? currentMapId, '');
        if (savedId) {
          currentMapId = savedId;
        }
        isDirty = false;
        userTouched = true;
        await refreshSavedMapsList({ autoLoadFirst: false });
        if (!isStillActive()) return;
        if (currentMapId && !savedMaps.some((m) => m.id === currentMapId)) {
          savedMaps.unshift({
            id: currentMapId,
            title: mapTitle,
            theme: activeThemeId,
            updatedAt: new Date().toISOString(),
            tree: snapshot,
          });
        }
        safeToast(`已保存思维导图：${mapTitle}`, 'success', 2000);
      } catch (err) {
        safeToast(`保存失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        if (isStillActive()) {
          isSaving = false;
          syncControlsAndFooter();
        }
      }
    }

    async function handleDeleteSavedMap() {
      if (!currentMapId) return;
      if (!deleteConfirmArmed) {
        deleteConfirmArmed = true;
        deleteMapBtn.classList.add('is-confirming');
        deleteMapBtn.textContent = '确认删除?';
        deleteConfirmTimer = setTimeout(() => {
          if (isStillActive()) resetDeleteConfirm();
        }, DELETE_CONFIRM_RESET_MS);
        return;
      }

      const idToDelete = currentMapId;
      resetDeleteConfirm();
      try {
        await api.deleteMindMap(idToDelete);
        if (!isStillActive()) return;
        savedMaps = savedMaps.filter((m) => m.id !== idToDelete);
        currentMapId = null;
        if (savedMaps.length > 0) {
          await loadSavedMap(savedMaps[0].id, { silent: true });
        } else {
          rootNode = createStarterMindMap();
          selectedNodeId = rootNode.id;
          undoStack.length = 0;
          redoStack.length = 0;
          isDirty = false;
          renderCanvas();
          fitToCanvas();
        }
        safeToast('已删除思维导图', 'success', 1800);
      } catch (err) {
        safeToast(`删除导图失败：${err?.message || '未知错误'}`, 'error');
      }
    }

    // --- Event Wiring ---

    savedSelect.addEventListener('change', () => {
      const nextId = savedSelect.value;
      if (!nextId || nextId === currentMapId) return;
      void loadSavedMap(nextId);
    });

    deleteMapBtn.addEventListener('click', () => {
      void handleDeleteSavedMap();
    });

    newMapBtn.addEventListener('click', () => {
      closeInlineEditor(false);
      resetDeleteConfirm();
      pushUndoSnapshot();
      currentMapId = null;
      rootNode = createBlankMindMap();
      selectedNodeId = rootNode.id;
      editInputDirtySnapshotTaken = false;
      markDirty();
      renderCanvas();
      fitToCanvas();
      focusStageSafely();
      safeToast('已创建新思维导图', 'info', 1600);
    });

    fromReplyBtn.addEventListener('click', () => {
      closeInlineEditor(false);
      const rawText = typeof getLatestAssistantText === 'function' ? getLatestAssistantText() : '';
      const text = String(rawText ?? '').trim();
      if (!text) {
        safeToast('当前会话暂无可解析的最近助手回复', 'info', 2200);
        return;
      }
      pushUndoSnapshot();
      currentMapId = null;
      rootNode = parseQuickMarkdownToTree(text, '对话思维导图');
      selectedNodeId = rootNode.id;
      editInputDirtySnapshotTaken = false;
      markDirty();
      renderCanvas();
      fitToCanvas();
      focusStageSafely();
      safeToast(`已从最近回复生成思维导图（共 ${countAllNodes(rootNode)} 个节点）`, 'success', 2200);
    });

    function setMdDrawerOpen(open) {
      mdDrawer.hidden = !open;
      importMdBtn.classList.toggle('is-active', open);
      importMdBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) {
        if (!mdTextarea.value.trim()) {
          mdTextarea.value = treeToQuickMarkdown(rootNode);
        }
        mdTextarea.focus();
      } else {
        focusStageSafely();
      }
    }

    importMdBtn.addEventListener('click', () => {
      setMdDrawerOpen(mdDrawer.hidden);
    });

    mdFillCurrentBtn.addEventListener('click', () => {
      mdTextarea.value = treeToQuickMarkdown(rootNode);
      mdTextarea.focus();
    });

    mdCancelBtn.addEventListener('click', () => {
      setMdDrawerOpen(false);
    });

    mdApplyBtn.addEventListener('click', () => {
      const rawMd = mdTextarea.value.trim();
      if (!rawMd) {
        safeToast('请先输入或粘贴 Markdown 大纲内容', 'warning', 2000);
        mdTextarea.focus();
        return;
      }
      pushUndoSnapshot();
      rootNode = parseQuickMarkdownToTree(rawMd, rootNode.text || '中心主题');
      selectedNodeId = rootNode.id;
      editInputDirtySnapshotTaken = false;
      markDirty();
      setMdDrawerOpen(false);
      renderCanvas();
      fitToCanvas();
      safeToast(`已解析 Markdown（共 ${countAllNodes(rootNode)} 个节点）`, 'success', 2000);
    });

    themeSelect.addEventListener('change', () => {
      activeThemeId = normalizeThemeId(themeSelect.value);
      markDirty();
      renderCanvas();
      focusStageSafely();
    });

    saveBtn.addEventListener('click', () => {
      void handleSaveMap();
    });

    exportSvgBtn.addEventListener('click', () => {
      closeInlineEditor(true);
      try {
        exportMindMapAsSvg(rootNode, getTheme(activeThemeId));
        safeToast('已导出 SVG 矢量图', 'success', 1800);
      } catch (err) {
        safeToast(`导出 SVG 失败：${err?.message || '未知错误'}`, 'error');
      }
    });

    exportPngBtn.addEventListener('click', async () => {
      closeInlineEditor(true);
      exportPngBtn.disabled = true;
      exportPngBtn.textContent = '导出中…';
      try {
        await exportMindMapAsPng(rootNode, getTheme(activeThemeId));
        if (isStillActive()) safeToast('已导出 PNG 高清图', 'success', 1800);
      } catch (err) {
        if (isStillActive()) safeToast(`导出 PNG 失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        if (isStillActive()) {
          exportPngBtn.disabled = false;
          exportPngBtn.textContent = '导出 PNG';
        }
      }
    });

    exportMdBtn.addEventListener('click', () => {
      closeInlineEditor(true);
      try {
        exportMindMapAsMarkdown(rootNode);
        safeToast('已导出 Markdown 大纲', 'success', 1800);
      } catch (err) {
        safeToast(`导出 MD 失败：${err?.message || '未知错误'}`, 'error');
      }
    });

    // Top Edit Bar Input Live Rename
    nodeInput.addEventListener('focus', () => {
      editInputDirtySnapshotTaken = false;
    });

    nodeInput.addEventListener('input', () => {
      const found = findNodeWithParent(rootNode, selectedNodeId);
      if (!found) return;
      if (!editInputDirtySnapshotTaken) {
        pushUndoSnapshot();
        editInputDirtySnapshotTaken = true;
      }
      found.node.text = nodeInput.value;
      markDirty();
      renderCanvas();
    });

    nodeInput.addEventListener('blur', () => {
      const found = findNodeWithParent(rootNode, selectedNodeId);
      if (found && !toCleanSingleLine(found.node.text, '')) {
        found.node.text = '未命名节点';
        nodeInput.value = found.node.text;
        renderCanvas();
      }
      editInputDirtySnapshotTaken = false;
    });

    nodeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        nodeInput.blur();
        focusStageSafely();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        nodeInput.blur();
        focusStageSafely();
      }
    });

    addChildBtn.addEventListener('click', () => {
      handleAddChild();
      focusStageSafely();
    });

    addSiblingBtn.addEventListener('click', () => {
      handleAddSibling();
      focusStageSafely();
    });

    toggleCollapseBtn.addEventListener('click', () => {
      toggleCollapseNode(selectedNodeId);
      focusStageSafely();
    });

    deleteNodeBtn.addEventListener('click', () => {
      handleDeleteNode();
      focusStageSafely();
    });

    undoBtn.addEventListener('click', () => {
      handleUndo();
      focusStageSafely();
    });

    redoBtn.addEventListener('click', () => {
      handleRedo();
      focusStageSafely();
    });

    zoomOutBtn.addEventListener('click', () => zoomByStep(1 / 1.18));
    zoomInBtn.addEventListener('click', () => zoomByStep(1.18));
    zoomResetBtn.addEventListener('click', () => {
      const rect = stage.getBoundingClientRect();
      const stageW = rect.width || 960;
      const stageH = rect.height || 520;
      const b = currentLayout.bounds;
      view.scale = 1;
      view.tx = (stageW - b.width) / 2 - b.minX;
      view.ty = (stageH - b.height) / 2 - b.minY;
      applyViewportTransform();
    });
    fitBtn.addEventListener('click', () => fitToCanvas());

    // --- Canvas Pan & Wheel Zoom ---

    const onStagePointerDown = (e) => {
      if (e.button !== 0) return;
      if (e.target instanceof Element && e.target.closest('.mm-inline-editor')) return;
      if (e.target instanceof Element && e.target.closest('.mm-collapse-toggle')) return;

      closeInlineEditor(true);
      focusStageSafely();

      isPanning = true;
      panPointerId = e.pointerId;
      panStartX = e.clientX;
      panStartY = e.clientY;
      panOriginTx = view.tx;
      panOriginTy = view.ty;
    };

    const onWindowPointerMove = (e) => {
      if (!isPanning || (panPointerId !== null && e.pointerId !== panPointerId)) return;
      const dx = e.clientX - panStartX;
      const dy = e.clientY - panStartY;
      if (!stage.classList.contains('is-panning') && Math.hypot(dx, dy) > 4) {
        stage.classList.add('is-panning');
      }
      if (stage.classList.contains('is-panning')) {
        view.tx = panOriginTx + dx;
        view.ty = panOriginTy + dy;
        applyViewportTransform();
      }
    };

    const onWindowPointerUp = (e) => {
      if (!isPanning || (panPointerId !== null && e.pointerId !== panPointerId)) return;
      isPanning = false;
      panPointerId = null;
      stage.classList.remove('is-panning');
    };

    const onStageWheel = (e) => {
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const zoomFactor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomAroundPoint(view.scale * zoomFactor, px, py);
    };

    stage.addEventListener('pointerdown', onStagePointerDown);
    stage.addEventListener('wheel', onStageWheel, { passive: false });
    window.addEventListener('pointermove', onWindowPointerMove);
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowPointerUp);
    cleanupFns.push(() => {
      stage.removeEventListener('pointerdown', onStagePointerDown);
      stage.removeEventListener('wheel', onStageWheel);
      window.removeEventListener('pointermove', onWindowPointerMove);
      window.removeEventListener('pointerup', onWindowPointerUp);
      window.removeEventListener('pointercancel', onWindowPointerUp);
    });

    // --- Keyboard Shortcuts (Capture Phase while Modal Open & Not Editing Text) ---

    const isEditableElement = (el) => {
      if (!el || !(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
    };

    const onModalKeydown = (e) => {
      if (!isStillActive()) return;

      const mod = e.ctrlKey || e.metaKey;
      const activeEl = document.activeElement;

      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
        void handleSaveMap();
        return;
      }

      // Never intercept typing inside text inputs, textareas, selects, or inline editor
      if (inlineEditorEl || isEditableElement(activeEl)) {
        if (e.key === 'Escape' && !mdDrawer.hidden && mdDrawer.contains(activeEl)) {
          e.preventDefault();
          e.stopPropagation();
          setMdDrawerOpen(false);
        }
        return;
      }

      // Undo / Redo / Fit shortcuts
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        e.stopPropagation();
        handleRedo();
        return;
      }
      if (mod && e.key === '0') {
        e.preventDefault();
        e.stopPropagation();
        fitToCanvas();
        return;
      }

      // Let focused toolbar buttons handle Enter/Space naturally
      const isToolbarButtonFocused =
        activeEl instanceof HTMLButtonElement && toolbar.contains(activeEl);

      if (e.key === 'Tab' && !mod && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        handleAddChild();
        focusStageSafely();
        return;
      }

      if (e.key === 'Enter' && !mod && !e.altKey && !isToolbarButtonFocused) {
        e.preventDefault();
        e.stopPropagation();
        handleAddSibling();
        focusStageSafely();
        return;
      }

      if ((e.key === 'Delete' || e.key === 'Backspace') && !mod && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        handleDeleteNode();
        focusStageSafely();
        return;
      }

      if (e.key === 'F2') {
        e.preventDefault();
        e.stopPropagation();
        openInlineEditor(selectedNodeId);
        return;
      }

      if (e.key === ' ' && !isToolbarButtonFocused) {
        e.preventDefault();
        e.stopPropagation();
        toggleCollapseNode(selectedNodeId);
        return;
      }

      if (
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight'
      ) {
        e.preventDefault();
        e.stopPropagation();
        navigateSelectionByArrow(e.key);
        return;
      }

      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomByStep(1.15);
      } else if (e.key === '-') {
        e.preventDefault();
        zoomByStep(1 / 1.15);
      }
    };

    document.addEventListener('keydown', onModalKeydown, true);
    cleanupFns.push(() => {
      document.removeEventListener('keydown', onModalKeydown, true);
    });

    // --- Initial Render, Fit & Async Load ---

    renderCanvas();
    requestAnimationFrame(() => {
      if (!isStillActive()) return;
      fitToCanvas();
      focusStageSafely();
    });

    if (mapId) {
      void loadSavedMap(mapId);
      void refreshSavedMapsList({ autoLoadFirst: false });
    } else {
      void refreshSavedMapsList({ autoLoadFirst: !markdown });
    }

    return modal;
  }

  return { openMindMapModal };
}
