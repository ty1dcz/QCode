// Layer 3: Zero-dependency hybrid semantic + lexical memory retrieval (SQLite-backed).
// Combines optional OpenAI-compatible `/v1/embeddings` dense vectors with a built-in
// offline multilingual (CJK + Latin) char-bigram/word sparse vector scorer and RRF fusion.

const DEFAULT_MAX_EMBED_CHARS = 4000;
const EMBEDDING_TIMEOUT_MS = 8000;

/**
 * Tokenize multilingual text (English words + CJK character bigrams & unigrams)
 * into a normalized sparse term-frequency vector.
 * @param {string} text
 * @returns {Map<string, number>}
 */
export function buildLocalSparseVector(text) {
  const normalized = String(text ?? '').toLowerCase().trim();
  /** @type {Map<string, number>} */
  const counts = new Map();
  if (!normalized) return counts;

  const addTerm = (term, weight = 1) => {
    if (!term) return;
    counts.set(term, (counts.get(term) || 0) + weight);
  };

  // 1. Word tokens (Latin/numbers/identifiers)
  const words = normalized.match(/[a-z0-9_+#.-]{2,}/g) || [];
  for (const w of words) {
    addTerm(`w:${w}`, 1.2);
    if (w.length >= 5) {
      // Sub-word trigrams improve fuzzy stem matching (e.g. "theme" vs "themes", "refactor" vs "refactoring")
      for (let i = 0; i <= w.length - 3; i += 1) {
        addTerm(`g:${w.slice(i, i + 3)}`, 0.35);
      }
    }
  }

  // 2. CJK runs -> unigrams + bigrams
  const cjkRuns = normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) || [];
  for (const run of cjkRuns) {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length; i += 1) {
      addTerm(`c:${chars[i]}`, 0.55);
      if (i + 1 < chars.length) {
        addTerm(`b:${chars[i]}${chars[i + 1]}`, 1.4);
      }
    }
  }

  // Normalize to unit L2 norm
  let normSq = 0;
  for (const v of counts.values()) {
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (const [k, v] of counts.entries()) {
      counts.set(k, v / norm);
    }
  }
  return counts;
}

/**
 * Compute cosine similarity between two unit-normalized sparse vectors.
 * @param {Map<string, number>} a
 * @param {Map<string, number>} b
 * @returns {number}
 */
export function sparseCosineSimilarity(a, b) {
  if (!a?.size || !b?.size) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [k, val] of small.entries()) {
    const other = large.get(k);
    if (other !== undefined) dot += val * other;
  }
  return Math.max(0, Math.min(1, dot));
}

/**
 * Compute cosine similarity between two dense float arrays.
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number}
 */
export function denseCosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = Number(a[i]) || 0;
    const vb = Number(b[i]) || 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom <= 0) return 0;
  return Math.max(-1, Math.min(1, dot / denom));
}

/**
 * Request a dense embedding vector from an OpenAI-compatible `/embeddings` endpoint.
 * Fails cleanly returning `null` so memory operations never fail when embeddings aren't available.
 *
 * @param {string} text
 * @param {{ baseUrl?: string, apiKey?: string, model?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 * @returns {Promise<{ vector: number[], model: string } | null>}
 */
export async function fetchRemoteEmbedding(text, {
  baseUrl,
  apiKey,
  model = 'text-embedding-3-small',
  fetchImpl = globalThis.fetch,
  timeoutMs = EMBEDDING_TIMEOUT_MS
} = {}) {
  const input = String(text ?? '').trim().slice(0, DEFAULT_MAX_EMBED_CHARS);
  if (!input || !baseUrl || typeof fetchImpl !== 'function') return null;

  const cleanBase = String(baseUrl).replace(/\/+$/, '');
  const url = `${cleanBase}/embeddings`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      signal: ac.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
      },
      body: JSON.stringify({ model, input })
    });
    if (!res?.ok) return null;
    const json = await res.json().catch(() => null);
    const vec = json?.data?.[0]?.embedding;
    if (!Array.isArray(vec) || vec.length < 8 || !vec.every((n) => Number.isFinite(Number(n)))) {
      return null;
    }
    return {
      vector: vec.map((n) => Number(n)),
      model: String(json?.model || model)
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Combine lexical hits (FTS5/LIKE) with dense SQLite embeddings + offline sparse semantic vectors
 * using Reciprocal Rank Fusion (RRF) + cosine similarity threshold.
 *
 * @param {{
 *   query: string,
 *   lexicalHits: Array<Record<string, any>>,
 *   allMemories: Array<Record<string, any>>,
 *   embeddingsById?: Map<string, number[]>,
 *   queryEmbedding?: number[] | null,
 *   limit?: number,
 *   minScore?: number
 * }} params
 * @returns {Array<Record<string, any> & { score: number, matchType: 'hybrid' | 'lexical' | 'semantic' }>}
 */
export function fuseHybridMemoryResults({
  query,
  lexicalHits = [],
  allMemories = [],
  embeddingsById = new Map(),
  queryEmbedding = null,
  limit = 20,
  minScore = 0.08
} = {}) {
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const querySparse = buildLocalSparseVector(query);
  const lexicalRankById = new Map();
  lexicalHits.forEach((m, idx) => {
    if (m?.id) lexicalRankById.set(m.id, idx + 1);
  });

  const semanticScored = [];
  for (const mem of allMemories) {
    if (!mem?.id) continue;
    const text = [mem.key, mem.content, mem.category, ...(Array.isArray(mem.tags) ? mem.tags : [])]
      .filter(Boolean)
      .join(' ');
    const sparseSim = sparseCosineSimilarity(querySparse, buildLocalSparseVector(text));
    const storedVec = embeddingsById.get(mem.id);
    const denseSim = (queryEmbedding && storedVec)
      ? Math.max(0, denseCosineSimilarity(queryEmbedding, storedVec))
      : 0;
    const semScore = denseSim > 0 ? (0.72 * denseSim + 0.28 * sparseSim) : sparseSim;
    if (semScore >= minScore || lexicalRankById.has(mem.id)) {
      semanticScored.push({ mem, semScore });
    }
  }

  semanticScored.sort((a, b) => b.semScore - a.semScore);
  const semanticRankById = new Map();
  semanticScored.forEach((entry, idx) => {
    if (entry.semScore >= minScore) {
      semanticRankById.set(entry.mem.id, { rank: idx + 1, semScore: entry.semScore });
    }
  });

  const K = 30;
  const merged = [];
  const seen = new Set();
  const candidates = [...lexicalHits, ...semanticScored.map((s) => s.mem)];

  for (const mem of candidates) {
    if (!mem?.id || seen.has(mem.id)) continue;
    seen.add(mem.id);
    const lexRank = lexicalRankById.get(mem.id);
    const semEntry = semanticRankById.get(mem.id);
    const lexRrf = lexRank ? (1.25 / (K + lexRank)) : 0;
    const semRrf = semEntry ? ((0.85 + semEntry.semScore) / (K + semEntry.rank)) : 0;
    const totalScore = lexRrf + semRrf;
    if (totalScore <= 0) continue;

    const matchType = lexRank && semEntry
      ? 'hybrid'
      : (lexRank ? 'lexical' : 'semantic');
    merged.push({
      ...mem,
      score: Math.round(totalScore * 10000) / 10000,
      semanticSimilarity: semEntry ? Math.round(semEntry.semScore * 1000) / 1000 : 0,
      matchType
    });
  }

  merged.sort((a, b) => b.score - a.score);
  return merged.slice(0, safeLimit);
}
