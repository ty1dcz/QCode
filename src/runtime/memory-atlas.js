/**
 * Layer 3: Semantic memory atlas — topic clustering, negation-aware duplicate detection,
 * and versioned vault export / dry-run import planning.
 */

import {
  buildLocalSparseVector,
  sparseCosineSimilarity,
  denseCosineSimilarity
} from './memory-semantic.js';

const EN_NEGATION_RE = /\b(not|never|no|don't|dont|avoid|disable|forbid|without|stop)\b/i;
const ZH_NEGATION_RE = /(不要|别|禁止|避免|切勿|不能|不可|不喜欢|不用|禁用)/;

const EXPORT_SCHEMA = 'q-memory-vault/v1';
const MAX_IMPORT_ITEMS = 500;
const MAX_IMPORT_CONTENT_CHARS = 4000;
const IMPORT_NEAR_DUPLICATE_THRESHOLD = 0.85;

/**
 * Normalize a memory category string.
 * @param {any} category
 * @returns {string}
 */
function normalizeCategory(category) {
  const clean = String(category ?? 'general').trim().toLowerCase();
  return clean || 'general';
}

/**
 * Normalize an optional memory key string.
 * @param {any} key
 * @returns {string}
 */
function normalizeKey(key) {
  return typeof key === 'string' ? key.trim() : String(key ?? '').trim();
}

/**
 * Extract normalized memory content string.
 * @param {Record<string, any>} memory
 * @returns {string}
 */
function getMemoryContent(memory) {
  return String(memory?.content ?? memory?.text ?? memory?.value ?? '').trim();
}

/**
 * Normalize optional string tags into a deduplicated trimmed string array.
 * @param {any} rawTags
 * @returns {string[]}
 */
function normalizeTags(rawTags) {
  if (!Array.isArray(rawTags)) return [];
  const seen = new Set();
  /** @type {string[]} */
  const tags = [];
  for (const item of rawTags) {
    if (typeof item !== 'string') continue;
    const tag = item.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}

/**
 * Lookup a dense embedding vector from either a Map or plain object.
 * @param {Map<string, number[]> | Record<string, number[]> | null | undefined} embeddingsById
 * @param {any} id
 * @returns {number[] | null}
 */
function getEmbeddingVector(embeddingsById, id) {
  if (!id || !embeddingsById) return null;
  const vec = embeddingsById instanceof Map
    ? embeddingsById.get(id)
    : embeddingsById[id];
  return Array.isArray(vec) && vec.length > 0 ? vec : null;
}

/**
 * Round a similarity score cleanly to 4 decimal places.
 * @param {number} score
 * @returns {number}
 */
function roundScore(score) {
  return Math.max(0, Math.min(1, Math.round(score * 10000) / 10000));
}

/**
 * Compute hybrid semantic similarity between two memory entries.
 * Uses `0.72 * dense + 0.28 * sparse` when both dense vectors exist, otherwise `sparse`.
 *
 * @param {Record<string, any>} memA
 * @param {Record<string, any>} memB
 * @param {{
 *   embeddingsById?: Map<string, number[]> | Record<string, number[]>,
 *   sparseA?: Map<string, number>,
 *   sparseB?: Map<string, number>
 * }} [options]
 * @returns {number}
 */
function computeMemorySimilarity(memA, memB, { embeddingsById, sparseA, sparseB } = {}) {
  const vecA = sparseA || buildLocalSparseVector(getMemoryContent(memA) || normalizeKey(memA?.key));
  const vecB = sparseB || buildLocalSparseVector(getMemoryContent(memB) || normalizeKey(memB?.key));
  const sparseSim = sparseCosineSimilarity(vecA, vecB);

  const denseA = getEmbeddingVector(embeddingsById, memA?.id);
  const denseB = getEmbeddingVector(embeddingsById, memB?.id);
  if (denseA && denseB && denseA.length === denseB.length) {
    const denseSim = Math.max(0, denseCosineSimilarity(denseA, denseB));
    return 0.72 * denseSim + 0.28 * sparseSim;
  }
  return sparseSim;
}

/**
 * Check whether a text contains a Chinese or English negation marker.
 * @param {any} text
 * @returns {boolean}
 */
function hasNegationMarker(text) {
  const str = String(text ?? '');
  if (!str) return false;
  return EN_NEGATION_RE.test(str) || ZH_NEGATION_RE.test(str);
}

/**
 * Detect opposing polarity across Chinese and English negation markers so
 * contradictory preferences (e.g. "prefer tabs" vs "never use tabs", or
 * "喜欢用 pnpm" vs "不要用 pnpm") are never collapsed as duplicates.
 *
 * @param {string} textA
 * @param {string} textB
 * @returns {boolean}
 */
export function hasAsymmetricNegation(textA, textB) {
  return hasNegationMarker(textA) !== hasNegationMarker(textB);
}

/**
 * Truncate text cleanly for a cluster label.
 * @param {string} text
 * @param {number} [maxLen]
 * @returns {string}
 */
function truncateLabel(text, maxLen = 42) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3).trimEnd()}...`;
}

/**
 * Cluster memories within the same category using Union-Find (disjoint-set union
 * with path compression) when items share a tag OR reach hybrid semantic similarity
 * `>= simThreshold`.
 *
 * @param {Array<Record<string, any>>} [memories]
 * @param {{
 *   embeddingsById?: Map<string, number[]> | Record<string, number[]>,
 *   simThreshold?: number
 * }} [options]
 * @returns {{
 *   totalMemories: number,
 *   clusterCount: number,
 *   clusters: Array<{
 *     id: string,
 *     category: string,
 *     label: string,
 *     sharedTags: string[],
 *     size: number,
 *     items: Array<Record<string, any>>
 *   }>
 * }}
 */
export function clusterMemories(memories = [], { embeddingsById = new Map(), simThreshold = 0.42 } = {}) {
  const list = Array.isArray(memories)
    ? memories.filter((m) => m && typeof m === 'object')
    : [];
  if (list.length === 0) {
    return { totalMemories: 0, clusterCount: 0, clusters: [] };
  }

  const thresholdNum = Number(simThreshold);
  const safeThreshold = Number.isFinite(thresholdNum)
    ? Math.max(0, Math.min(1, thresholdNum))
    : 0.42;

  const n = list.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const rank = new Int32Array(n);

  const find = (x) => {
    let root = x;
    while (parent[root] !== root) root = parent[root];
    while (parent[x] !== root) {
      const next = parent[x];
      parent[x] = root;
      x = next;
    }
    return root;
  };

  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (rank[ra] < rank[rb]) {
      parent[ra] = rb;
    } else if (rank[ra] > rank[rb]) {
      parent[rb] = ra;
    } else {
      parent[rb] = ra;
      rank[ra] += 1;
    }
  };

  /** @type {Array<Map<string, number>>} */
  const sparseVectors = list.map((m) => buildLocalSparseVector(getMemoryContent(m) || normalizeKey(m.key)));
  /** @type {Array<string[]>} */
  const itemTags = list.map((m) => normalizeTags(m.tags));
  /** @type {Map<string, number[]>} */
  const byCategory = new Map();

  for (let i = 0; i < n; i += 1) {
    const cat = normalizeCategory(list[i].category);
    let bucket = byCategory.get(cat);
    if (!bucket) {
      bucket = [];
      byCategory.set(cat, bucket);
    }
    bucket.push(i);
  }

  for (const indices of byCategory.values()) {
    // 1. Fast union for items sharing any tag within the same category
    /** @type {Map<string, number>} */
    const firstByTag = new Map();
    for (const idx of indices) {
      for (const rawTag of itemTags[idx]) {
        const tagKey = rawTag.toLowerCase();
        const firstIdx = firstByTag.get(tagKey);
        if (firstIdx !== undefined) {
          union(firstIdx, idx);
        } else {
          firstByTag.set(tagKey, idx);
        }
      }
    }

    // 2. Semantic similarity union for remaining unmerged pairs in this category
    for (let a = 0; a < indices.length; a += 1) {
      const idxA = indices[a];
      for (let b = a + 1; b < indices.length; b += 1) {
        const idxB = indices[b];
        if (find(idxA) === find(idxB)) continue;
        const sim = computeMemorySimilarity(list[idxA], list[idxB], {
          embeddingsById,
          sparseA: sparseVectors[idxA],
          sparseB: sparseVectors[idxB]
        });
        if (sim >= safeThreshold) {
          union(idxA, idxB);
        }
      }
    }
  }

  /** @type {Map<number, number[]>} */
  const grouped = new Map();
  for (let i = 0; i < n; i += 1) {
    const root = find(i);
    let group = grouped.get(root);
    if (!group) {
      group = [];
      grouped.set(root, group);
    }
    group.push(i);
  }

  const rawClusters = [];
  for (const indices of grouped.values()) {
    const items = indices.map((i) => list[i]);
    const category = normalizeCategory(items[0].category);

    /** @type {Map<string, { display: string, count: number }>} */
    const tagFreq = new Map();
    for (const idx of indices) {
      const seenInItem = new Set();
      for (const tag of itemTags[idx]) {
        const lower = tag.toLowerCase();
        if (seenInItem.has(lower)) continue;
        seenInItem.add(lower);
        const existing = tagFreq.get(lower);
        if (existing) {
          existing.count += 1;
        } else {
          tagFreq.set(lower, { display: tag, count: 1 });
        }
      }
    }

    const sharedTags = Array.from(tagFreq.values())
      .filter((entry) => entry.count >= 2)
      .sort((a, b) => (b.count - a.count) || a.display.localeCompare(b.display))
      .map((entry) => entry.display);

    const firstKey = items.map((m) => normalizeKey(m.key)).find(Boolean) || '';
    const firstContent = items.map((m) => getMemoryContent(m)).find(Boolean) || '';
    const fallbackTag = itemTags[indices[0]]?.[0] || '';
    const label = sharedTags[0] || firstKey || truncateLabel(firstContent) || fallbackTag || category;

    rawClusters.push({
      category,
      label,
      sharedTags,
      size: items.length,
      items
    });
  }

  rawClusters.sort((a, b) => (
    (b.size - a.size)
    || a.category.localeCompare(b.category)
    || a.label.localeCompare(b.label)
  ));

  const clusters = rawClusters.map((c, idx) => ({
    id: `cluster-${c.category}-${idx + 1}`,
    ...c
  }));

  return {
    totalMemories: n,
    clusterCount: clusters.length,
    clusters
  };
}

/**
 * Parse a timestamp (numeric epoch or ISO string) into epoch milliseconds for comparison.
 * @param {any} value
 * @returns {number}
 */
function toTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/**
 * Choose which memory ID should be suggested to keep between two duplicates.
 * Prefers newer `updatedAt`, then richer `content`, then presence of `key`/tags.
 * @param {Record<string, any>} a
 * @param {Record<string, any>} b
 * @returns {string}
 */
function pickSuggestedKeepId(a, b) {
  const timeA = toTimestampMs(a?.updatedAt ?? a?.createdAt);
  const timeB = toTimestampMs(b?.updatedAt ?? b?.createdAt);
  if (timeA !== timeB) {
    return String((timeA > timeB ? a?.id : b?.id) ?? '');
  }

  const lenA = getMemoryContent(a).length;
  const lenB = getMemoryContent(b).length;
  if (lenA !== lenB) {
    return String((lenA > lenB ? a?.id : b?.id) ?? '');
  }

  const hasKeyA = normalizeKey(a?.key) ? 1 : 0;
  const hasKeyB = normalizeKey(b?.key) ? 1 : 0;
  if (hasKeyA !== hasKeyB) {
    return String((hasKeyA > hasKeyB ? a?.id : b?.id) ?? '');
  }

  return String(a?.id ?? b?.id ?? '');
}

/**
 * Find candidate semantic or exact-key duplicate pairs within the same category,
 * skipping pairs that exhibit asymmetric negation polarity.
 *
 * @param {Array<Record<string, any>>} [memories]
 * @param {{
 *   embeddingsById?: Map<string, number[]> | Record<string, number[]>,
 *   threshold?: number,
 *   maxPairs?: number
 * }} [options]
 * @returns {{
 *   threshold: number,
 *   count: number,
 *   pairs: Array<{
 *     a: Record<string, any>,
 *     b: Record<string, any>,
 *     similarity: number,
 *     reason: 'exact_key' | 'high_similarity',
 *     suggestedKeepId: string
 *   }>
 * }}
 */
export function findSemanticDuplicates(memories = [], { embeddingsById = new Map(), threshold = 0.78, maxPairs = 30 } = {}) {
  const thresholdNum = Number(threshold);
  const safeThreshold = Number.isFinite(thresholdNum)
    ? Math.max(0, Math.min(1, thresholdNum))
    : 0.78;
  const maxPairsNum = Number(maxPairs);
  const safeMaxPairs = Number.isFinite(maxPairsNum) && maxPairsNum > 0
    ? Math.floor(maxPairsNum)
    : 30;

  const list = Array.isArray(memories)
    ? memories.filter((m) => m && typeof m === 'object')
    : [];
  if (list.length < 2) {
    return { threshold: safeThreshold, count: 0, pairs: [] };
  }

  const sparseVectors = list.map((m) => buildLocalSparseVector(getMemoryContent(m) || normalizeKey(m.key)));
  const contents = list.map((m) => getMemoryContent(m));
  const keys = list.map((m) => normalizeKey(m.key).toLowerCase());

  /** @type {Map<string, number[]>} */
  const byCategory = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const cat = normalizeCategory(list[i].category);
    let bucket = byCategory.get(cat);
    if (!bucket) {
      bucket = [];
      byCategory.set(cat, bucket);
    }
    bucket.push(i);
  }

  /** @type {Array<{ a: Record<string, any>, b: Record<string, any>, similarity: number, reason: 'exact_key' | 'high_similarity', suggestedKeepId: string }>} */
  const pairs = [];

  for (const indices of byCategory.values()) {
    for (let i = 0; i < indices.length; i += 1) {
      const idxA = indices[i];
      for (let j = i + 1; j < indices.length; j += 1) {
        const idxB = indices[j];
        if (hasAsymmetricNegation(contents[idxA], contents[idxB])) {
          continue;
        }

        const isExactKey = Boolean(keys[idxA] && keys[idxB] && keys[idxA] === keys[idxB]);
        const sim = computeMemorySimilarity(list[idxA], list[idxB], {
          embeddingsById,
          sparseA: sparseVectors[idxA],
          sparseB: sparseVectors[idxB]
        });

        if (isExactKey || sim >= safeThreshold) {
          pairs.push({
            a: list[idxA],
            b: list[idxB],
            similarity: roundScore(sim),
            reason: isExactKey ? 'exact_key' : 'high_similarity',
            suggestedKeepId: pickSuggestedKeepId(list[idxA], list[idxB])
          });
        }
      }
    }
  }

  pairs.sort((p1, p2) => (
    (p2.similarity - p1.similarity)
    || (p1.reason === p2.reason ? 0 : (p1.reason === 'exact_key' ? -1 : 1))
  ));

  const sliced = pairs.slice(0, safeMaxPairs);
  return {
    threshold: safeThreshold,
    count: sliced.length,
    pairs: sliced
  };
}

/**
 * Build a portable, versioned JSON export payload for long-term memories.
 *
 * @param {Array<Record<string, any>>} [memories]
 * @returns {{
 *   schema: 'q-memory-vault/v1',
 *   exportedAt: string,
 *   count: number,
 *   memories: Array<{
 *     key: string,
 *     content: string,
 *     category: string,
 *     tags: string[],
 *     createdAt: string | number | null,
 *     updatedAt: string | number | null
 *   }>
 * }}
 */
export function buildMemoryExportPayload(memories = []) {
  const list = Array.isArray(memories)
    ? memories.filter((m) => m && typeof m === 'object')
    : [];

  const normalized = list.map(({ key, content, category, tags, createdAt, updatedAt }) => ({
    key: normalizeKey(key),
    content: content != null ? String(content).trim() : '',
    category: normalizeCategory(category),
    tags: normalizeTags(tags),
    createdAt: createdAt ?? null,
    updatedAt: updatedAt ?? null
  }));

  return {
    schema: EXPORT_SCHEMA,
    exportedAt: new Date().toISOString(),
    count: normalized.length,
    memories: normalized
  };
}

/**
 * Validate and dry-run classify incoming memories against existing memories without mutating storage.
 *
 * @param {Array<Record<string, any>>} [incomingMemories]
 * @param {Array<Record<string, any>>} [existingMemories]
 * @param {{ embeddingsById?: Map<string, number[]> | Record<string, number[]> }} [options]
 * @returns {{
 *   ok: boolean,
 *   error?: string,
 *   summary: {
 *     add: number,
 *     updateKey: number,
 *     skipIdentical: number,
 *     skipDuplicate: number,
 *     invalid: number
 *   },
 *   items: Array<{
 *     index: number,
 *     action: 'add' | 'update_key' | 'skip_identical' | 'skip_near_duplicate' | 'invalid',
 *     key: string,
 *     category: string,
 *     content: string,
 *     tags: string[],
 *     matchedId: string | null,
 *     similarity: number | null,
 *     reason: string
 *   }>
 * }}
 */
export function planMemoryImport(incomingMemories = [], existingMemories = [], { embeddingsById = new Map() } = {}) {
  const summary = {
    add: 0,
    updateKey: 0,
    skipIdentical: 0,
    skipDuplicate: 0,
    invalid: 0
  };

  if (!Array.isArray(incomingMemories)) {
    return {
      ok: false,
      error: 'incomingMemories must be an array',
      summary,
      items: []
    };
  }

  if (incomingMemories.length > MAX_IMPORT_ITEMS) {
    return {
      ok: false,
      error: `Import exceeds maximum of ${MAX_IMPORT_ITEMS} items`,
      summary,
      items: []
    };
  }

  const existingList = Array.isArray(existingMemories)
    ? existingMemories.filter((m) => m && typeof m === 'object')
    : [];

  // Index existing memories for fast key / category lookup
  /** @type {Map<string, Record<string, any>>} */
  const existingByKey = new Map();
  /** @type {Map<string, Array<{ mem: Record<string, any>, content: string, sparse: Map<string, number> }>>} */
  const existingByCategory = new Map();

  const registerComparable = (mem) => {
    const keyLower = normalizeKey(mem.key).toLowerCase();
    if (keyLower && !existingByKey.has(keyLower)) {
      existingByKey.set(keyLower, mem);
    }
    const cat = normalizeCategory(mem.category);
    const content = getMemoryContent(mem);
    let bucket = existingByCategory.get(cat);
    if (!bucket) {
      bucket = [];
      existingByCategory.set(cat, bucket);
    }
    bucket.push({
      mem,
      content,
      sparse: buildLocalSparseVector(content || normalizeKey(mem.key))
    });
  };

  for (const mem of existingList) {
    registerComparable(mem);
  }

  const items = [];

  for (let index = 0; index < incomingMemories.length; index += 1) {
    const raw = incomingMemories[index];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      summary.invalid += 1;
      items.push({
        index,
        action: 'invalid',
        key: '',
        category: 'general',
        content: '',
        tags: [],
        matchedId: null,
        similarity: null,
        reason: 'Memory entry must be an object'
      });
      continue;
    }

    const key = normalizeKey(raw.key);
    const category = normalizeCategory(raw.category);
    const content = getMemoryContent(raw);
    const tags = normalizeTags(raw.tags);

    if (!content) {
      summary.invalid += 1;
      items.push({
        index,
        action: 'invalid',
        key,
        category,
        content: '',
        tags,
        matchedId: null,
        similarity: null,
        reason: 'Content must be non-empty'
      });
      continue;
    }

    if (content.length > MAX_IMPORT_CONTENT_CHARS) {
      summary.invalid += 1;
      items.push({
        index,
        action: 'invalid',
        key,
        category,
        content: content.slice(0, MAX_IMPORT_CONTENT_CHARS),
        tags,
        matchedId: null,
        similarity: null,
        reason: `Content exceeds ${MAX_IMPORT_CONTENT_CHARS} characters`
      });
      continue;
    }

    const keyLower = key.toLowerCase();
    const keyMatch = keyLower ? existingByKey.get(keyLower) : null;

    if (keyMatch) {
      const existingContent = getMemoryContent(keyMatch);
      if (existingContent === content) {
        summary.skipIdentical += 1;
        items.push({
          index,
          action: 'skip_identical',
          key,
          category,
          content,
          tags,
          matchedId: keyMatch.id != null ? String(keyMatch.id) : null,
          similarity: 1,
          reason: 'Identical key and content'
        });
      } else {
        summary.updateKey += 1;
        items.push({
          index,
          action: 'update_key',
          key,
          category,
          content,
          tags,
          matchedId: keyMatch.id != null ? String(keyMatch.id) : null,
          similarity: roundScore(computeMemorySimilarity(
            { id: raw.id, key, content, category, tags },
            keyMatch,
            { embeddingsById }
          )),
          reason: 'Existing key with updated content'
        });
      }
      continue;
    }

    const categoryPeers = existingByCategory.get(category) || [];
    const identicalPeer = categoryPeers.find((p) => p.content === content);
    if (identicalPeer) {
      summary.skipIdentical += 1;
      items.push({
        index,
        action: 'skip_identical',
        key,
        category,
        content,
        tags,
        matchedId: identicalPeer.mem.id != null ? String(identicalPeer.mem.id) : null,
        similarity: 1,
        reason: 'Identical content in same category'
      });
      continue;
    }

    const incSparse = buildLocalSparseVector(content || key);
    let bestPeer = null;
    let bestSim = 0;

    for (const peer of categoryPeers) {
      if (hasAsymmetricNegation(content, peer.content)) continue;
      const sim = computeMemorySimilarity(
        { id: raw.id, key, content, category, tags },
        peer.mem,
        { embeddingsById, sparseA: incSparse, sparseB: peer.sparse }
      );
      if (sim > bestSim) {
        bestSim = sim;
        bestPeer = peer;
      }
    }

    if (bestPeer && bestSim >= IMPORT_NEAR_DUPLICATE_THRESHOLD) {
      summary.skipDuplicate += 1;
      items.push({
        index,
        action: 'skip_near_duplicate',
        key,
        category,
        content,
        tags,
        matchedId: bestPeer.mem.id != null ? String(bestPeer.mem.id) : null,
        similarity: roundScore(bestSim),
        reason: 'Near-duplicate content in same category'
      });
      continue;
    }

    summary.add += 1;
    const accepted = { key, category, content, tags };
    registerComparable(accepted);
    items.push({
      index,
      action: 'add',
      key,
      category,
      content,
      tags,
      matchedId: null,
      similarity: bestPeer ? roundScore(bestSim) : 0,
      reason: 'New memory'
    });
  }

  return {
    ok: true,
    summary,
    items
  };
}
