// Layer 3 runtime module: Mind Map Markdown parser/serializer, tree sanitizer,
// and SQLite + in-memory persistence store. Zero external npm dependencies.
import { randomBytes } from 'node:crypto';

const DEFAULT_TITLE = '思维导图';
const DEFAULT_CHILD_TEXT = '节点';
const DEFAULT_THEME = 'warm';
const VALID_THEMES = Object.freeze(['warm', 'midnight', 'ink', 'forest']);
const VALID_THEME_SET = new Set(VALID_THEMES);

const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_MAX_NODES = 400;
const MAX_NODE_TEXT_LENGTH = 200;
const MAX_NODE_NOTE_LENGTH = 1000;
const MAX_NODE_ID_LENGTH = 64;
const MAX_TITLE_LENGTH = 120;
const MAX_MAP_ID_LENGTH = 64;

const MAP_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const HEADING_RE = /^\s*(#{1,6})\s+(.+?)\s*$/;
const LIST_ITEM_RE = /^([ \t]*)(?:[-*+]|\d+[.)])\s+(.+?)\s*$/;
const BLOCKQUOTE_RE = /^\s*>\s?(.*)$/;
const HORIZONTAL_RULE_RE = /^\s*(?:[-*_]\s*){3,}$/;
const CODE_FENCE_RE = /^\s*(`{3,}|~{3,})/;

/**
 * @typedef {Object} MindMapNode
 * @property {string} id
 * @property {string} text
 * @property {boolean} collapsed
 * @property {string} [note]
 * @property {MindMapNode[]} children
 *
 * @typedef {'warm' | 'midnight' | 'ink' | 'forest'} MindMapTheme
 *
 * @typedef {Object} MindMapSummary
 * @property {string} id
 * @property {string} title
 * @property {MindMapTheme} theme
 * @property {number} nodeCount
 * @property {string} createdAt
 * @property {string} updatedAt
 *
 * @typedef {MindMapSummary & { root: MindMapNode }} MindMapRecord
 */

/**
 * Create a structured HTTP-friendly 400 error matching Q's runtime conventions.
 * @param {string} message
 * @param {string} code
 * @returns {Error & { statusCode: number, code: string }}
 */
function createBadRequestError(message, code) {
  const err = /** @type {Error & { statusCode: number, code: string }} */ (new Error(message));
  err.statusCode = 400;
  err.code = code;
  return err;
}

/**
 * Strip ASCII control characters (except newlines when allowed) and trim.
 * @param {unknown} value
 * @param {number} maxLen
 * @param {{ preserveNewlines?: boolean }} [options]
 * @returns {string}
 */
function sanitizeText(value, maxLen, { preserveNewlines = false } = {}) {
  if (value === null || value === undefined) return '';
  let str = String(value).replace(/\0/g, '');
  if (preserveNewlines) {
    str = str.replace(/\r\n?/g, '\n').replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  } else {
    str = str.replace(/[\r\n\t]+/g, ' ').replace(/[\x01-\x1f\x7f]/g, '').replace(/\s+/g, ' ');
  }
  str = str.trim();
  if (str.length > maxLen) {
    str = str.slice(0, maxLen).trim();
  }
  return str;
}

/**
 * Strip optional trailing ATX heading hashes (`## Title ##` -> `Title`).
 * @param {string} raw
 * @returns {string}
 */
function cleanHeadingText(raw) {
  return raw.replace(/\s+#+\s*$/, '').trim();
}

/**
 * Measure indentation width (tabs count as 2 spaces).
 * @param {string} prefix
 * @returns {number}
 */
function measureIndent(prefix) {
  let width = 0;
  for (let i = 0; i < prefix.length; i += 1) {
    width += prefix[i] === '\t' ? 2 : 1;
  }
  return width;
}

/**
 * Count total nodes in a mind map tree with cycle protection.
 * @param {any} root
 * @returns {number}
 */
function countTreeNodes(root) {
  if (!root || typeof root !== 'object') return 0;
  const seen = new Set();
  let count = 0;
  /** @param {any} node */
  function walk(node) {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    count += 1;
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child);
      }
    }
  }
  walk(root);
  return count;
}

/**
 * Append a note line to a mind map node safely.
 * @param {MindMapNode} target
 * @param {string} line
 */
function appendNodeNote(target, line) {
  const cleaned = sanitizeText(line, MAX_NODE_NOTE_LENGTH, { preserveNewlines: true });
  if (!cleaned) return;
  const combined = target.note ? `${target.note}\n${cleaned}` : cleaned;
  target.note = combined.length > MAX_NODE_NOTE_LENGTH
    ? combined.slice(0, MAX_NODE_NOTE_LENGTH).trim()
    : combined;
}

/**
 * Sanitize an incoming JSON mind map node tree safely.
 * Ensures every node has a unique non-empty string `id`, trimmed `text <= 200`,
 * boolean `collapsed`, optional trimmed `note`, and array `children`, while
 * enforcing `maxDepth` (0-indexed from root) and total `maxNodes` cap.
 *
 * @param {any} node
 * @param {number} [maxDepth=8]
 * @param {number} [maxNodes=400]
 * @returns {MindMapNode}
 */
export function normalizeMindMapTree(node, maxDepth = DEFAULT_MAX_DEPTH, maxNodes = DEFAULT_MAX_NODES) {
  const parsedDepth = Number(maxDepth);
  const resolvedMaxDepth = Number.isFinite(parsedDepth) && parsedDepth >= 0
    ? Math.floor(parsedDepth)
    : DEFAULT_MAX_DEPTH;

  const parsedNodes = Number(maxNodes);
  const resolvedMaxNodes = Number.isFinite(parsedNodes) && parsedNodes >= 1
    ? Math.floor(parsedNodes)
    : DEFAULT_MAX_NODES;

  const usedIds = new Set();
  const visitedObjects = new Set();
  const state = { count: 0, nextIdSeq: 1 };

  /**
   * Pick a unique sanitized node ID.
   * @param {unknown} rawId
   * @returns {string}
   */
  function allocateId(rawId) {
    if (typeof rawId === 'string') {
      const cleaned = sanitizeText(rawId, MAX_NODE_ID_LENGTH);
      if (cleaned && !usedIds.has(cleaned)) {
        usedIds.add(cleaned);
        return cleaned;
      }
    }
    while (true) {
      const candidate = `n_${state.nextIdSeq}`;
      state.nextIdSeq += 1;
      if (!usedIds.has(candidate)) {
        usedIds.add(candidate);
        return candidate;
      }
    }
  }

  /**
   * Recursively sanitize a node within depth/count limits.
   * @param {any} raw
   * @param {number} depth
   * @returns {MindMapNode}
   */
  function sanitizeNode(raw, depth) {
    const isObj = Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);
    if (isObj) {
      visitedObjects.add(raw);
    }

    const rawText = isObj ? (raw.text ?? raw.label ?? raw.title) : (typeof raw === 'string' ? raw : '');
    const text = sanitizeText(rawText, MAX_NODE_TEXT_LENGTH) || (depth === 0 ? DEFAULT_TITLE : DEFAULT_CHILD_TEXT);
    const id = allocateId(isObj ? raw.id : undefined);
    const collapsed = isObj ? Boolean(raw.collapsed) : false;
    const note = isObj && typeof raw.note === 'string'
      ? sanitizeText(raw.note, MAX_NODE_NOTE_LENGTH, { preserveNewlines: true })
      : '';

    /** @type {MindMapNode} */
    const normalized = {
      id,
      text,
      collapsed,
      ...(note ? { note } : {}),
      children: []
    };

    state.count += 1;

    if (
      isObj &&
      depth < resolvedMaxDepth &&
      state.count < resolvedMaxNodes &&
      Array.isArray(raw.children)
    ) {
      for (const rawChild of raw.children) {
        if (state.count >= resolvedMaxNodes) break;
        if (!rawChild || typeof rawChild !== 'object' || Array.isArray(rawChild)) continue;
        if (visitedObjects.has(rawChild)) continue;
        normalized.children.push(sanitizeNode(rawChild, depth + 1));
      }
    }

    return normalized;
  }

  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return {
      id: 'n_1',
      text: DEFAULT_TITLE,
      collapsed: false,
      children: []
    };
  }

  return sanitizeNode(node, 0);
}

/**
 * Parse Markdown headings (`#`, `##`, `###`, ...) and indented bullet/numbered
 * lists (`- `, `* `, `+ `, `1. `) into a normalized mind map tree.
 * Always returns a valid root node even if input is plain text or empty.
 *
 * @param {unknown} markdown
 * @param {string} [fallbackTitle='思维导图']
 * @returns {MindMapNode}
 */
export function parseMarkdownToMindMap(markdown, fallbackTitle = DEFAULT_TITLE) {
  const cleanFallback = sanitizeText(fallbackTitle, MAX_NODE_TEXT_LENGTH) || DEFAULT_TITLE;
  const rawInput = typeof markdown === 'string' ? markdown.replace(/\r\n?/g, '\n') : '';

  let seq = 1;
  /**
   * Create a fresh mind map node.
   * @param {string} text
   * @returns {MindMapNode}
   */
  function createNode(text) {
    const id = `n_${seq}`;
    seq += 1;
    return {
      id,
      text: sanitizeText(text, MAX_NODE_TEXT_LENGTH) || DEFAULT_CHILD_TEXT,
      collapsed: false,
      children: []
    };
  }

  let root = createNode(cleanFallback);
  if (!rawInput.trim()) {
    return root;
  }

  let rootAdopted = false;
  /** @type {Array<{ kind: 'root' | 'heading' | 'list', level: number, indent: number, node: MindMapNode }>} */
  let stack = [{ kind: 'root', level: 0, indent: -1, node: root }];
  /** @type {MindMapNode} */
  let lastNode = root;

  const lines = rawInput.split('\n');
  let inCodeFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const rawLine of lines) {
    const fenceMatch = CODE_FENCE_RE.exec(rawLine);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inCodeFence) {
        inCodeFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && rawLine.trim().length === marker.length) {
        inCodeFence = false;
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
    }

    if (inCodeFence) {
      if (rawLine.trim()) {
        appendNodeNote(lastNode, rawLine);
      }
      continue;
    }

    if (!rawLine.trim() || HORIZONTAL_RULE_RE.test(rawLine)) {
      continue;
    }

    const headingMatch = HEADING_RE.exec(rawLine);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = sanitizeText(cleanHeadingText(headingMatch[2]), MAX_NODE_TEXT_LENGTH);
      if (!text) continue;

      if (level === 1) {
        if (!rootAdopted && root.children.length === 0 && !root.note) {
          root.text = text;
          rootAdopted = true;
          stack = [{ kind: 'heading', level: 1, indent: -1, node: root }];
          lastNode = root;
          continue;
        }
        if (rootAdopted) {
          // Multiple `# ` headings: wrap existing root under a synthetic root.
          const wrapper = createNode(cleanFallback);
          wrapper.children.push(root);
          root = wrapper;
          rootAdopted = false;
          stack = [{ kind: 'root', level: 0, indent: -1, node: root }];
        } else {
          while (stack.length > 1) {
            stack.pop();
          }
        }
        const node = createNode(text);
        stack[stack.length - 1].node.children.push(node);
        stack.push({ kind: 'heading', level: 1, indent: -1, node });
        lastNode = node;
        continue;
      }

      // Headings ## .. ######
      while (stack.length > 1) {
        const top = stack[stack.length - 1];
        if (top.kind === 'list' || (top.kind === 'heading' && top.level >= level)) {
          stack.pop();
        } else {
          break;
        }
      }
      const node = createNode(text);
      stack[stack.length - 1].node.children.push(node);
      stack.push({ kind: 'heading', level, indent: -1, node });
      lastNode = node;
      continue;
    }

    const quoteMatch = BLOCKQUOTE_RE.exec(rawLine);
    if (quoteMatch) {
      appendNodeNote(lastNode, quoteMatch[1]);
      continue;
    }

    const listMatch = LIST_ITEM_RE.exec(rawLine);
    if (listMatch) {
      const indent = measureIndent(listMatch[1]);
      const text = sanitizeText(listMatch[2], MAX_NODE_TEXT_LENGTH);
      if (!text) continue;

      while (stack.length > 1) {
        const top = stack[stack.length - 1];
        if (top.kind === 'list' && top.indent >= indent) {
          stack.pop();
        } else {
          break;
        }
      }
      const node = createNode(text);
      stack[stack.length - 1].node.children.push(node);
      stack.push({ kind: 'list', level: 0, indent, node });
      lastNode = node;
      continue;
    }

    // Plain text fallback line: attach under the nearest heading/root (popping open list frames).
    const plainText = sanitizeText(rawLine, MAX_NODE_TEXT_LENGTH);
    if (!plainText) continue;

    while (stack.length > 1 && stack[stack.length - 1].kind === 'list') {
      stack.pop();
    }
    const node = createNode(plainText);
    stack[stack.length - 1].node.children.push(node);
    lastNode = node;
  }

  return normalizeMindMapTree(root);
}

/**
 * Convert a mind map tree cleanly back to readable Markdown:
 * - depth 0 -> `# <text>`
 * - depth 1 -> `## <text>`
 * - depth >= 2 -> indented `- <text>` (2 spaces per level beyond depth 2)
 *
 * @param {any} rootNode
 * @param {number} [depth=0]
 * @returns {string}
 */
export function mindMapToMarkdown(rootNode, depth = 0) {
  if (!rootNode || typeof rootNode !== 'object') return '';

  const startDepth = Number.isFinite(Number(depth)) && Number(depth) >= 0
    ? Math.floor(Number(depth))
    : 0;

  /** @type {string[]} */
  const lines = [];
  const visited = new Set();

  /**
   * @param {any} node
   * @param {number} currentDepth
   * @param {boolean} isFirstSibling
   */
  function emit(node, currentDepth, isFirstSibling) {
    if (!node || typeof node !== 'object' || visited.has(node)) return;
    visited.add(node);

    const text = sanitizeText(node.text ?? node.label ?? node.title, MAX_NODE_TEXT_LENGTH)
      || (currentDepth === 0 ? DEFAULT_TITLE : DEFAULT_CHILD_TEXT);

    if (currentDepth === 0) {
      lines.push(`# ${text}`);
    } else if (currentDepth === 1) {
      if (lines.length > 0 && lines[lines.length - 1] !== '') {
        lines.push('');
      }
      lines.push(`## ${text}`);
    } else {
      const indent = '  '.repeat(currentDepth - 2);
      lines.push(`${indent}- ${text}`);
    }

    if (typeof node.note === 'string' && node.note.trim()) {
      const noteText = sanitizeText(node.note, MAX_NODE_NOTE_LENGTH, { preserveNewlines: true });
      const noteIndent = currentDepth >= 2 ? '  '.repeat(currentDepth - 1) : '';
      for (const noteLine of noteText.split('\n')) {
        lines.push(`${noteIndent}> ${noteLine}`);
      }
    }

    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i += 1) {
        emit(node.children[i], currentDepth + 1, i === 0);
      }
    }

    void isFirstSibling;
  }

  emit(rootNode, startDepth, true);
  return lines.join('\n').trim();
}

/**
 * Resolve an optional `DatabaseSync` instance from either `{ db }` or a raw handle.
 * @param {any} dbHandle
 * @returns {import('node:sqlite').DatabaseSync | null}
 */
function resolveDb(dbHandle) {
  const candidate =
    dbHandle && typeof dbHandle === 'object' && 'db' in dbHandle ? dbHandle.db : dbHandle;
  if (
    candidate &&
    typeof candidate.exec === 'function' &&
    typeof candidate.prepare === 'function'
  ) {
    return /** @type {import('node:sqlite').DatabaseSync} */ (candidate);
  }
  return null;
}

/**
 * Create a mind map store backed by SQLite (`life_mindmaps`) with an in-memory Map fallback.
 *
 * @param {{ dbHandle?: { db?: import('node:sqlite').DatabaseSync } | import('node:sqlite').DatabaseSync | null }} [options]
 */
export function createMindMapStore({ dbHandle = null } = {}) {
  const db = resolveDb(dbHandle);

  /**
   * @type {Map<string, { id: string, title: string, theme: MindMapTheme, data_json: string, created_at: string, updated_at: string }>}
   */
  const memoryMaps = new Map();

  if (db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS life_mindmaps (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        theme TEXT NOT NULL DEFAULT 'warm',
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_life_mindmaps_updated_at
        ON life_mindmaps (updated_at DESC);
    `);
  }

  /**
   * Safely parse a stored mind map root JSON payload.
   * @param {string} dataJson
   * @param {string} fallbackTitle
   * @returns {MindMapNode}
   */
  function parseStoredRoot(dataJson, fallbackTitle) {
    try {
      const parsed = JSON.parse(dataJson);
      return normalizeMindMapTree(parsed);
    } catch {
      return normalizeMindMapTree({
        id: 'n_1',
        text: fallbackTitle || DEFAULT_TITLE,
        collapsed: false,
        children: []
      });
    }
  }

  /**
   * Normalize a stored theme value when reading from persistence.
   * @param {unknown} raw
   * @returns {MindMapTheme}
   */
  function coerceStoredTheme(raw) {
    const str = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    return VALID_THEME_SET.has(str) ? /** @type {MindMapTheme} */ (str) : DEFAULT_THEME;
  }

  /**
   * Validate an incoming theme value on write.
   * @param {unknown} raw
   * @returns {MindMapTheme}
   */
  function validateTheme(raw) {
    if (raw === undefined || raw === null || raw === '') {
      return DEFAULT_THEME;
    }
    const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!VALID_THEME_SET.has(normalized)) {
      throw createBadRequestError(
        `Invalid mind map theme "${String(raw)}". Must be one of: ${VALID_THEMES.join(', ')}.`,
        'INVALID_MINDMAP_THEME'
      );
    }
    return /** @type {MindMapTheme} */ (normalized);
  }

  /**
   * Fetch raw row by ID.
   * @param {string} id
   * @returns {{ id: string, title: string, theme: string, data_json: string, created_at: string, updated_at: string } | null}
   */
  function getRawRow(id) {
    if (db) {
      const row = db
        .prepare(
          `SELECT id, title, theme, data_json, created_at, updated_at
           FROM life_mindmaps
           WHERE id = ?
           LIMIT 1`
        )
        .get(id);
      return row ? /** @type {any} */ (row) : null;
    }
    return memoryMaps.get(id) || null;
  }

  /**
   * Generate a unique `mm_<8-hex>` mind map identifier.
   * @returns {string}
   */
  function generateMapId() {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = `mm_${randomBytes(4).toString('hex')}`;
      if (!getRawRow(candidate)) return candidate;
    }
    return `mm_${randomBytes(6).toString('hex')}`;
  }

  /**
   * Convert a raw database/memory row into a full `MindMapRecord`.
   * @param {{ id: string, title: string, theme: string, data_json: string, created_at: string, updated_at: string }} row
   * @returns {MindMapRecord}
   */
  function rowToRecord(row) {
    const title = sanitizeText(row.title, MAX_TITLE_LENGTH) || DEFAULT_TITLE;
    const root = parseStoredRoot(row.data_json, title);
    return {
      id: String(row.id),
      title,
      theme: coerceStoredTheme(row.theme),
      root,
      nodeCount: countTreeNodes(root),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  /**
   * List all saved mind maps sorted by `updated_at DESC`.
   * @returns {MindMapSummary[]}
   */
  function listMaps() {
    /** @type {Array<{ id: string, title: string, theme: string, data_json: string, created_at: string, updated_at: string }>} */
    const rows = db
      ? /** @type {any[]} */ (
          db
            .prepare(
              `SELECT id, title, theme, data_json, created_at, updated_at
               FROM life_mindmaps
               ORDER BY updated_at DESC, id ASC`
            )
            .all()
        )
      : Array.from(memoryMaps.values()).sort(
          (a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id)
        );

    return rows.map((row) => {
      const title = sanitizeText(row.title, MAX_TITLE_LENGTH) || DEFAULT_TITLE;
      const root = parseStoredRoot(row.data_json, title);
      return {
        id: String(row.id),
        title,
        theme: coerceStoredTheme(row.theme),
        nodeCount: countTreeNodes(root),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at)
      };
    });
  }

  /**
   * Fetch a single mind map by ID, or `null` if not found.
   * @param {string} id
   * @returns {MindMapRecord | null}
   */
  function getMap(id) {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) return null;
    const row = getRawRow(cleanId);
    return row ? rowToRecord(row) : null;
  }

  /**
   * Create or update a mind map from either a `root` tree or a `markdown` string.
   *
   * @param {Object} [params]
   * @param {string} [params.id]
   * @param {string} [params.title]
   * @param {string} [params.theme='warm']
   * @param {any} [params.root]
   * @param {string} [params.markdown]
   * @returns {MindMapRecord}
   */
  function saveMap({ id, title, theme = DEFAULT_THEME, root, markdown } = {}) {
    const validTheme = validateTheme(theme);

    let resolvedId = '';
    if (id !== undefined && id !== null && String(id).trim() !== '') {
      resolvedId = String(id).trim();
      if (resolvedId.length > MAX_MAP_ID_LENGTH || !MAP_ID_RE.test(resolvedId)) {
        throw createBadRequestError(
          'Invalid mind map id. Use 1-64 alphanumeric, underscore, hyphen, dot, or colon characters.',
          'INVALID_MINDMAP_ID'
        );
      }
    } else {
      resolvedId = generateMapId();
    }

    const existing = getRawRow(resolvedId);
    const explicitTitle = typeof title === 'string' ? sanitizeText(title, MAX_TITLE_LENGTH) : '';

    /** @type {MindMapNode} */
    let normalizedRoot;
    if (root && typeof root === 'object' && !Array.isArray(root)) {
      normalizedRoot = normalizeMindMapTree(root);
    } else if (typeof markdown === 'string') {
      normalizedRoot = parseMarkdownToMindMap(
        markdown,
        explicitTitle || existing?.title || DEFAULT_TITLE
      );
    } else if (existing) {
      normalizedRoot = parseStoredRoot(existing.data_json, explicitTitle || existing.title);
    } else {
      normalizedRoot = normalizeMindMapTree({
        id: 'n_1',
        text: explicitTitle || DEFAULT_TITLE,
        collapsed: false,
        children: []
      });
    }

    const resolvedTitle =
      explicitTitle ||
      sanitizeText(normalizedRoot.text, MAX_TITLE_LENGTH) ||
      (existing ? sanitizeText(existing.title, MAX_TITLE_LENGTH) : '') ||
      DEFAULT_TITLE;

    const now = new Date().toISOString();
    const createdAt = existing ? String(existing.created_at) : now;
    const updatedAt = now;
    const dataJson = JSON.stringify(normalizedRoot);

    if (db) {
      db.prepare(
        `INSERT INTO life_mindmaps (id, title, theme, data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           theme = excluded.theme,
           data_json = excluded.data_json,
           updated_at = excluded.updated_at`
      ).run(resolvedId, resolvedTitle, validTheme, dataJson, createdAt, updatedAt);
    } else {
      memoryMaps.set(resolvedId, {
        id: resolvedId,
        title: resolvedTitle,
        theme: validTheme,
        data_json: dataJson,
        created_at: createdAt,
        updated_at: updatedAt
      });
    }

    return {
      id: resolvedId,
      title: resolvedTitle,
      theme: validTheme,
      root: normalizedRoot,
      nodeCount: countTreeNodes(normalizedRoot),
      createdAt,
      updatedAt
    };
  }

  /**
   * Delete a mind map by ID.
   * @param {string} id
   * @returns {{ ok: true, deleted: boolean, id: string }}
   */
  function deleteMap(id) {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) {
      return { ok: true, deleted: false, id: cleanId };
    }
    if (db) {
      const info = db.prepare('DELETE FROM life_mindmaps WHERE id = ?').run(cleanId);
      return { ok: true, deleted: Number(info?.changes ?? 0) > 0, id: cleanId };
    }
    return { ok: true, deleted: memoryMaps.delete(cleanId), id: cleanId };
  }

  return {
    listMaps,
    getMap,
    saveMap,
    deleteMap
  };
}
