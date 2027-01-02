/**
 * Layer 3 Architecture Graph Analyzer.
 *
 * Scans source modules under `src/` and `public/js/`, parses ESM imports,
 * classifies modules into Q's 3-layer architecture, checks boundary violations,
 * and detects dependency cycles via Tarjan SCC + bounded DFS.
 */

import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const SCAN_ROOTS = ['src', join('public', 'js')];
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.agent-data',
  '.agent-sessions',
  '.agent-uploads',
  'dist'
]);
const VALID_EXTS = new Set(['.js', '.mjs']);
const DEFAULT_MAX_FILES = 220;
const MAX_CYCLES = 30;
const MAX_CYCLE_DFS_STEPS = 20_000;
const MAX_FILE_BYTES = 1024 * 1024;

const LAYER_ORDER = [
  'ai',
  'core',
  'runtime',
  'routes',
  'tools',
  'cs-demo',
  'entry',
  'ui',
  'other'
];

/**
 * Convert OS path separators to POSIX forward slashes.
 * @param {string} filePath
 * @returns {string}
 */
function toPosix(filePath) {
  return sep === '/' ? filePath : filePath.split(sep).join('/');
}

/**
 * Check whether `targetPath` is strictly inside `rootPath` (or equal to it).
 * @param {string} rootPath
 * @param {string} targetPath
 * @returns {boolean}
 */
function isInsideRoot(rootPath, targetPath) {
  const rel = relative(rootPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Normalize `maxFiles` option to a safe positive integer.
 * @param {unknown} value
 * @returns {number}
 */
function normalizeMaxFiles(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_FILES;
  return Math.floor(n);
}

/**
 * Classify a POSIX repo-relative file path into its architectural layer.
 * @param {string} relPath
 * @returns {'ai' | 'core' | 'runtime' | 'routes' | 'tools' | 'cs-demo' | 'entry' | 'ui' | 'other'}
 */
function classifyLayer(relPath) {
  const norm = toPosix(relPath).replace(/^\.\//, '');
  if (norm.startsWith('src/ai/')) return 'ai';
  if (norm.startsWith('src/core/')) return 'core';
  if (norm.startsWith('src/runtime/')) return 'runtime';
  if (norm.startsWith('src/routes/')) return 'routes';
  if (norm.startsWith('src/tools/')) return 'tools';
  if (norm.startsWith('src/cs-demo/')) return 'cs-demo';
  if (/^src\/[^/]+\.(?:js|mjs)$/.test(norm)) return 'entry';
  if (norm.startsWith('public/js/')) return 'ui';
  return 'other';
}

/**
 * Strip JS line and block comments while preserving string, template, and regex literals.
 * Keeps line breaks intact for predictable matching.
 * @param {string} source
 * @returns {string}
 */
function stripComments(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let lastSig = '';

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }

    // Regex literal heuristic
    if (ch === '/' && (lastSig === '' || '=([,:;!&|?{}\n'.includes(lastSig))) {
      out += ch;
      i += 1;
      let inClass = false;
      while (i < len) {
        const rc = source[i];
        out += rc;
        if (rc === '\\' && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        if (rc === '[' && !inClass) inClass = true;
        else if (rc === ']' && inClass) inClass = false;
        else if (rc === '/' && !inClass) {
          i += 1;
          break;
        } else if (rc === '\n') {
          i += 1;
          break;
        }
        i += 1;
      }
      lastSig = '/';
      continue;
    }

    // String / template literal
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < len) {
        const sc = source[i];
        out += sc;
        if (sc === '\\' && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        if (sc === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      lastSig = quote;
      continue;
    }

    out += ch;
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
      lastSig = ch;
    }
    i += 1;
  }

  return out;
}

/**
 * Extract relative ESM import/export specifiers from JS source text.
 * Supports:
 * - `import ... from '...'`
 * - `export ... from '...'`
 * - side-effect `import '...'`
 * - dynamic `import('...')`
 * @param {string} source
 * @returns {string[]}
 */
function extractRelativeSpecifiers(source) {
  const cleaned = stripComments(source);
  const specs = new Set();

  const patterns = [
    /(?:^|[;\n\r{}])\s*(?:import|export)\s+[^;'"]*\s+from\s+['"]([^'"]+)['"]/g,
    /(?:^|[;\n\r{}])\s*import\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*(?:,[^)]*)?\)/g
  ];

  for (const re of patterns) {
    for (const match of cleaned.matchAll(re)) {
      const raw = match[1]?.trim();
      if (!raw) continue;
      if (raw.startsWith('./') || raw.startsWith('../')) {
        specs.add(raw);
      }
    }
  }

  return [...specs];
}

/**
 * Recursively collect `.js` and `.mjs` files under a scan directory, staying inside `rootReal`.
 * @param {string} dirAbs
 * @param {string} rootReal
 * @param {number} maxFiles
 * @param {Array<{ id: string, absPath: string }>} out
 */
async function collectJsFiles(dirAbs, rootReal, maxFiles, out) {
  if (out.length >= maxFiles) return;

  let dirReal;
  try {
    dirReal = await realpath(dirAbs);
  } catch {
    return;
  }
  if (!isInsideRoot(rootReal, dirReal)) return;

  let entries;
  try {
    entries = await readdir(dirReal, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (out.length >= maxFiles) break;
    if (SKIP_DIRS.has(entry.name)) continue;

    const fullPath = join(dirReal, entry.name);

    if (entry.isSymbolicLink()) {
      let targetReal;
      let targetStat;
      try {
        targetReal = await realpath(fullPath);
        targetStat = await stat(targetReal);
      } catch {
        continue;
      }
      if (!isInsideRoot(rootReal, targetReal)) continue;
      if (targetStat.isDirectory()) {
        await collectJsFiles(targetReal, rootReal, maxFiles, out);
      } else if (targetStat.isFile() && VALID_EXTS.has(extname(targetReal).toLowerCase())) {
        out.push({ id: toPosix(relative(rootReal, targetReal)), absPath: targetReal });
      }
      continue;
    }

    if (entry.isDirectory()) {
      await collectJsFiles(fullPath, rootReal, maxFiles, out);
    } else if (entry.isFile() && VALID_EXTS.has(extname(entry.name).toLowerCase())) {
      if (!isInsideRoot(rootReal, fullPath)) continue;
      out.push({ id: toPosix(relative(rootReal, fullPath)), absPath: fullPath });
    }
  }
}

/**
 * Resolve a relative specifier from `fromAbsPath` to a POSIX repo-relative path within `rootReal`.
 * Prefers matching a known node ID in `nodeIds`.
 * @param {string} fromAbsPath
 * @param {string} spec
 * @param {string} rootReal
 * @param {Set<string>} nodeIds
 * @returns {Promise<{ targetId: string | null, inGraph: boolean }>}
 */
async function resolveImportTarget(fromAbsPath, spec, rootReal, nodeIds) {
  const cleanSpec = spec.split(/[?#]/)[0];
  if (!cleanSpec) return { targetId: null, inGraph: false };

  const candidateAbs = resolve(dirname(fromAbsPath), cleanSpec);
  if (!isInsideRoot(rootReal, candidateAbs)) {
    return { targetId: null, inGraph: false };
  }

  const baseRel = toPosix(relative(rootReal, candidateAbs));
  const ext = extname(baseRel).toLowerCase();
  const candidates = VALID_EXTS.has(ext)
    ? [baseRel]
    : [baseRel, `${baseRel}.js`, `${baseRel}.mjs`, `${baseRel}/index.js`, `${baseRel}/index.mjs`];

  for (const cand of candidates) {
    if (nodeIds.has(cand)) {
      return { targetId: cand, inGraph: true };
    }
  }

  // Fallback check on disk (still strictly inside rootReal) for violation reporting
  for (const cand of candidates) {
    const abs = resolve(rootReal, cand);
    if (!isInsideRoot(rootReal, abs)) continue;
    try {
      const real = await realpath(abs);
      if (!isInsideRoot(rootReal, real)) continue;
      const st = await stat(real);
      if (st.isFile()) {
        return { targetId: toPosix(relative(rootReal, real)), inGraph: false };
      }
    } catch {
      // Try next candidate
    }
  }

  return { targetId: baseRel, inGraph: false };
}

/**
 * Check strict 3-layer dependency rules.
 * - Layer 1 (`ai`): must only import `ai`
 * - Layer 2 (`core`): must only import `core` or `ai`
 * @param {string} fromId
 * @param {string} fromLayer
 * @param {string} toId
 * @param {string} toLayer
 * @returns {string | null} Violation reason, or null if allowed
 */
function checkLayerViolation(fromId, fromLayer, toId, toLayer) {
  if (fromLayer === 'ai' && toLayer !== 'ai') {
    return `Layer 1 (${fromId}) imports non-ai module (${toLayer}: ${toId})`;
  }
  if (fromLayer === 'core' && toLayer !== 'core' && toLayer !== 'ai') {
    return `Layer 2 (${fromId}) imports forbidden layer (${toLayer}: ${toId})`;
  }
  return null;
}

/**
 * Compute strongly connected components via Tarjan's algorithm and enumerate
 * deduplicated elementary cycles via bounded DFS (capped at `MAX_CYCLES`).
 * @param {string[]} nodeIds Sorted array of node IDs
 * @param {Map<string, string[]>} adj Sorted adjacency lists
 * @returns {{ cycleNodePairs: Set<string>, cycles: string[][] }}
 */
function detectCycles(nodeIds, adj) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];

  /** @param {string} v */
  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    const neighbors = adj.get(v) || [];
    for (const w of neighbors) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      sccs.push(comp);
    }
  }

  for (const id of nodeIds) {
    if (!indices.has(id)) {
      strongConnect(id);
    }
  }

  const cycleNodePairs = new Set();
  const nonTrivialSccs = [];

  for (const comp of sccs) {
    if (comp.length > 1) {
      const compSet = new Set(comp);
      for (const u of comp) {
        for (const v of adj.get(u) || []) {
          if (compSet.has(v)) {
            cycleNodePairs.add(`${u}\0${v}`);
          }
        }
      }
      comp.sort((a, b) => a.localeCompare(b));
      nonTrivialSccs.push(comp);
    } else if (comp.length === 1) {
      const u = comp[0];
      if ((adj.get(u) || []).includes(u)) {
        cycleNodePairs.add(`${u}\0${u}`);
        nonTrivialSccs.push(comp);
      }
    }
  }

  nonTrivialSccs.sort((a, b) => a[0].localeCompare(b[0]));

  const cycles = [];
  const seenCycleKeys = new Set();
  let steps = 0;

  for (const comp of nonTrivialSccs) {
    if (cycles.length >= MAX_CYCLES || steps >= MAX_CYCLE_DFS_STEPS) break;

    for (let sIdx = 0; sIdx < comp.length; sIdx += 1) {
      if (cycles.length >= MAX_CYCLES || steps >= MAX_CYCLE_DFS_STEPS) break;

      const startNode = comp[sIdx];
      const allowed = new Set(comp.slice(sIdx));
      const path = [startNode];
      const inPath = new Set([startNode]);

      /** @param {string} curr */
      const dfs = (curr) => {
        if (cycles.length >= MAX_CYCLES || steps >= MAX_CYCLE_DFS_STEPS) return;
        steps += 1;

        const neighbors = adj.get(curr) || [];
        for (const next of neighbors) {
          if (cycles.length >= MAX_CYCLES || steps >= MAX_CYCLE_DFS_STEPS) return;
          if (!allowed.has(next)) continue;

          if (next === startNode) {
            const cycle = [...path];
            const key = cycle.join('\0');
            if (!seenCycleKeys.has(key)) {
              seenCycleKeys.add(key);
              cycles.push(cycle);
            }
          } else if (!inPath.has(next)) {
            inPath.add(next);
            path.push(next);
            dfs(next);
            path.pop();
            inPath.delete(next);
          }
        }
      };

      dfs(startNode);
    }
  }

  return { cycleNodePairs, cycles };
}

/**
 * Analyze the repository's ESM dependency architecture, 3-layer boundaries, and cycles.
 *
 * @param {string} workspaceRoot Absolute or relative path to the workspace root
 * @param {{ maxFiles?: number }} [options]
 * @returns {Promise<{
 *   root: string,
 *   generatedAt: string,
 *   nodeCount: number,
 *   edgeCount: number,
 *   nodes: Array<{ id: string, label: string, layer: string, loc: number, importsCount: number, importedByCount: number }>,
 *   edges: Array<{ from: string, to: string, isViolation: boolean, isCycle: boolean }>,
 *   layerViolations: Array<{ from: string, to: string, reason: string }>,
 *   cycles: string[][],
 *   layerCounts: Record<string, number>
 * }>}
 */
export async function analyzeArchitectureGraph(workspaceRoot, { maxFiles = DEFAULT_MAX_FILES } = {}) {
  const resolvedRoot = resolve(String(workspaceRoot || process.cwd()));
  const rootReal = await realpath(resolvedRoot).catch(() => resolvedRoot);
  const limit = normalizeMaxFiles(maxFiles);

  /** @type {Array<{ id: string, absPath: string }>} */
  const collected = [];
  for (const scanDir of SCAN_ROOTS) {
    if (collected.length >= limit) break;
    await collectJsFiles(join(rootReal, scanDir), rootReal, limit, collected);
  }

  // Deduplicate in case of overlapping symlinks inside root and sort deterministically
  const fileById = new Map();
  for (const entry of collected) {
    if (!fileById.has(entry.id)) {
      fileById.set(entry.id, entry.absPath);
    }
  }

  const sortedIds = [...fileById.keys()].sort((a, b) => a.localeCompare(b));
  const nodeIds = new Set(sortedIds);

  /** @type {Record<string, number>} */
  const layerCounts = {};
  for (const layer of LAYER_ORDER) {
    layerCounts[layer] = 0;
  }

  const nodeMap = new Map();
  const rawEdges = new Map();
  const violationMap = new Map();

  for (const id of sortedIds) {
    const absPath = fileById.get(id);
    const layer = classifyLayer(id);
    layerCounts[layer] = (layerCounts[layer] || 0) + 1;

    let content = '';
    try {
      const st = await stat(absPath);
      if (st.size <= MAX_FILE_BYTES) {
        content = await readFile(absPath, 'utf8');
      }
    } catch {
      content = '';
    }

    const loc = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    const label = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id;

    nodeMap.set(id, {
      id,
      label,
      layer,
      loc,
      importsCount: 0,
      importedByCount: 0
    });

    if (!content) continue;

    const specifiers = extractRelativeSpecifiers(content);
    for (const spec of specifiers) {
      const { targetId, inGraph } = await resolveImportTarget(absPath, spec, rootReal, nodeIds);
      if (!targetId) continue;

      const targetLayer = classifyLayer(targetId);
      const reason = checkLayerViolation(id, layer, targetId, targetLayer);
      const pairKey = `${id}\0${targetId}`;

      if (reason && !violationMap.has(pairKey)) {
        violationMap.set(pairKey, { from: id, to: targetId, reason });
      }

      if (inGraph && !rawEdges.has(pairKey)) {
        rawEdges.set(pairKey, {
          from: id,
          to: targetId,
          isViolation: Boolean(reason),
          isCycle: false
        });
      }
    }
  }

  const adj = new Map();
  for (const id of sortedIds) {
    adj.set(id, []);
  }

  const edges = [...rawEdges.values()].sort((a, b) => {
    const cmp = a.from.localeCompare(b.from);
    return cmp !== 0 ? cmp : a.to.localeCompare(b.to);
  });

  for (const edge of edges) {
    adj.get(edge.from).push(edge.to);
    nodeMap.get(edge.from).importsCount += 1;
    nodeMap.get(edge.to).importedByCount += 1;
  }

  const { cycleNodePairs, cycles } = detectCycles(sortedIds, adj);
  for (const edge of edges) {
    if (cycleNodePairs.has(`${edge.from}\0${edge.to}`)) {
      edge.isCycle = true;
    }
  }

  const layerViolations = [...violationMap.values()].sort((a, b) => {
    const cmp = a.from.localeCompare(b.from);
    return cmp !== 0 ? cmp : a.to.localeCompare(b.to);
  });

  const nodes = sortedIds.map((id) => nodeMap.get(id));

  return {
    root: toPosix(rootReal),
    generatedAt: new Date().toISOString(),
    nodeCount: nodes.length,
    edgeCount: edges.length,
    nodes,
    edges,
    layerViolations,
    cycles,
    layerCounts
  };
}
