// Layer 3 runtime module: Knowledge Studio (bi-directional Markdown notes + knowledge graph
// + SM-2 spaced-repetition flashcards) with SQLite (`node:sqlite`) and in-memory fallback.
// Zero external npm dependencies (Node built-ins only).
import { randomBytes } from 'node:crypto';

const WIKI_LINK_RE = /\[\[([^\[\]\r\n]+?)\]\]/g;
const MAX_WIKI_LINKS = 60;
const MAX_NOTE_TITLE_LENGTH = 160;
const MAX_NOTE_CONTENT_LENGTH = 100000;
const MAX_CARD_TEXT_LENGTH = 4000;
const MAX_CARD_HINT_LENGTH = 2000;
const MAX_DECK_NAME_LENGTH = 80;
const MAX_ID_LENGTH = 64;
const MAX_SHARED_TAG_EDGES = 200;
const DEFAULT_DECK = '默认卡组';
const TEN_MINUTES_MS = 10 * 60 * 1000;
const ONE_DAY_MS = 86_400_000;

/** @type {Record<1 | 2 | 3 | 4, number>} */
const SM2_GRADE_MAP = Object.freeze({
  1: 1,
  2: 3,
  3: 4,
  4: 5
});

/**
 * @typedef {Object} KnowledgeNoteBase
 * @property {string} id
 * @property {string} title
 * @property {string} content
 * @property {string[]} tags
 * @property {boolean} pinned
 * @property {string} createdAt
 * @property {string} updatedAt
 *
 * @typedef {KnowledgeNoteBase & {
 *   links: string[],
 *   backlinksCount: number
 * }} KnowledgeNoteSummary
 *
 * @typedef {KnowledgeNoteBase & {
 *   links: string[],
 *   backlinks: Array<{ id: string, title: string }>,
 *   backlinksCount: number
 * }} KnowledgeNoteDetail
 *
 * @typedef {Object} KnowledgeGraphNode
 * @property {string} id
 * @property {string} title
 * @property {string[]} tags
 * @property {boolean} pinned
 * @property {number} linkCount
 * @property {number} backlinkCount
 *
 * @typedef {Object} KnowledgeGraphEdge
 * @property {string} from
 * @property {string} to
 * @property {'wiki' | 'tag'} kind
 * @property {string} [label]
 *
 * @typedef {Object} KnowledgeGraph
 * @property {KnowledgeGraphNode[]} nodes
 * @property {KnowledgeGraphEdge[]} edges
 *
 * @typedef {Object} Sm2ReviewResult
 * @property {number} easeFactor
 * @property {number} intervalDays
 * @property {number} repetitions
 * @property {number} lapses
 * @property {string} dueAt
 * @property {string} lastReviewedAt
 *
 * @typedef {Object} Flashcard
 * @property {string} id
 * @property {string} deck
 * @property {string} front
 * @property {string} back
 * @property {string} hint
 * @property {string | null} noteId
 * @property {number} easeFactor
 * @property {number} intervalDays
 * @property {number} repetitions
 * @property {number} lapses
 * @property {string} dueAt
 * @property {string | null} lastReviewedAt
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {boolean} isDue
 *
 * @typedef {Object} CardDeckStats
 * @property {string} name
 * @property {number} total
 * @property {number} due
 *
 * @typedef {Object} CardStats
 * @property {number} total
 * @property {number} dueNow
 * @property {number} mastered
 * @property {number} reviewedToday
 * @property {CardDeckStats[]} decks
 */

/**
 * Create a structured HTTP-aware error compatible with Layer 3 route handlers.
 * @param {number} statusCode
 * @param {string} message
 * @param {string} code
 * @returns {Error & { statusCode: number, code: string }}
 */
function createHttpError(statusCode, message, code) {
  const err = /** @type {Error & { statusCode: number, code: string }} */ (new Error(message));
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Create a 400 validation error.
 * @param {string} message
 * @param {string} code
 * @returns {Error & { statusCode: number, code: string }}
 */
function createBadRequestError(message, code) {
  return createHttpError(400, message, code);
}

/**
 * Compare two strings using deterministic UTF-16 code-unit ordering (matching SQLite TEXT sort).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareText(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Parse serialized tags JSON safely into a trimmed string array.
 * @param {unknown} raw
 * @returns {string[]}
 */
function parseTagsJson(raw) {
  if (Array.isArray(raw)) {
    return normalizeTags(raw);
  }
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? normalizeTags(parsed) : [];
  } catch {
    return [];
  }
}

/**
 * Normalize an incoming tag list into a deduplicated (case-insensitive) non-empty string array.
 * @param {unknown} tags
 * @returns {string[]}
 */
function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  /** @type {string[]} */
  const result = [];
  for (const raw of tags) {
    const tag = String(raw ?? '').trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
  }
  return result;
}

/**
 * Validate an optional custom record ID.
 * @param {unknown} id
 * @param {string} code
 * @returns {string}
 */
function normalizeOptionalId(id, code) {
  if (id === undefined || id === null) return '';
  const trimmed = String(id).trim();
  if (!trimmed) return '';
  if (/[\x00-\x1f\x7f]/.test(trimmed) || trimmed.length > MAX_ID_LENGTH) {
    throw createBadRequestError('Invalid record id.', code);
  }
  return trimmed;
}

/**
 * Extract deduplicated `[[Title]]` (or `[[Title|Alias]]` -> `Title`) links from Markdown text.
 * Returns trimmed, non-empty target titles in order of first appearance (max 60).
 * @param {string} content
 * @returns {string[]}
 */
export function extractWikiLinks(content) {
  if (typeof content !== 'string' || !content) return [];
  const seen = new Set();
  /** @type {string[]} */
  const links = [];
  const re = new RegExp(WIKI_LINK_RE.source, 'g');
  let match;
  while ((match = re.exec(content)) !== null) {
    const rawInner = match[1];
    const pipeIdx = rawInner.indexOf('|');
    const target = (pipeIdx >= 0 ? rawInner.slice(0, pipeIdx) : rawInner).trim();
    if (!target) continue;
    const key = target.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    links.push(target);
    if (links.length >= MAX_WIKI_LINKS) break;
  }
  return links;
}

/**
 * Compute the next SM-2 spaced-repetition schedule for a flashcard review.
 *
 * Quality levels:
 * - `1`: Again / 重来 (SM-2 grade `q = 1`)
 * - `2`: Hard / 困难 (SM-2 grade `q = 3`)
 * - `3`: Good / 良好 (SM-2 grade `q = 4`)
 * - `4`: Easy / 简单 (SM-2 grade `q = 5`)
 *
 * @param {{
 *   easeFactor?: number,
 *   intervalDays?: number,
 *   repetitions?: number,
 *   lapses?: number
 * } | null | undefined} card
 * @param {1 | 2 | 3 | 4} quality
 * @param {number} [nowMs]
 * @returns {Sm2ReviewResult}
 */
export function computeSm2Review(card, quality, nowMs = Date.now()) {
  if (!Number.isInteger(quality) || quality < 1 || quality > 4) {
    throw createBadRequestError(
      'Review quality must be an integer 1 (Again), 2 (Hard), 3 (Good), or 4 (Easy).',
      'INVALID_REVIEW_QUALITY'
    );
  }

  const ts = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const q = SM2_GRADE_MAP[/** @type {1 | 2 | 3 | 4} */ (quality)];

  const rawEf = Number(card?.easeFactor);
  const ef = Number.isFinite(rawEf) && rawEf > 0 ? rawEf : 2.5;
  const rawReps = Number(card?.repetitions);
  const reps = Number.isFinite(rawReps) && rawReps >= 0 ? Math.floor(rawReps) : 0;
  const rawInterval = Number(card?.intervalDays);
  const interval = Number.isFinite(rawInterval) && rawInterval >= 0 ? rawInterval : 0;
  const rawLapses = Number(card?.lapses);
  const lapses = Number.isFinite(rawLapses) && rawLapses >= 0 ? Math.floor(rawLapses) : 0;

  const lastReviewedAt = new Date(ts).toISOString();

  if (quality === 1) {
    const easeFactor = Math.max(1.3, Math.round((ef - 0.2) * 100) / 100);
    return {
      easeFactor,
      intervalDays: 0,
      repetitions: 0,
      lapses: lapses + 1,
      dueAt: new Date(ts + TEN_MINUTES_MS).toISOString(),
      lastReviewedAt
    };
  }

  const repetitions = reps + 1;
  /** @type {number} */
  let intervalDays;
  if (reps === 0) {
    intervalDays = quality === 2 ? 1 : quality === 4 ? 4 : 1;
  } else if (reps === 1) {
    intervalDays = quality === 2 ? 3 : quality === 4 ? 8 : 6;
  } else {
    const multiplier = quality === 2 ? 0.8 : quality === 4 ? 1.3 : 1;
    intervalDays = Math.max(1, Math.round(interval * ef * multiplier));
  }

  const delta = 5 - q;
  const nextEf = ef + (0.1 - delta * (0.08 + delta * 0.02));
  const easeFactor = Math.max(1.3, Math.round(nextEf * 100) / 100);
  const dueAt = new Date(ts + intervalDays * ONE_DAY_MS).toISOString();

  return {
    easeFactor,
    intervalDays,
    repetitions,
    lapses,
    dueAt,
    lastReviewedAt
  };
}

/**
 * Format a SQLite row or in-memory object into a normalized base note record.
 * @param {Record<string, any>} row
 * @returns {KnowledgeNoteBase}
 */
function formatNoteBase(row) {
  return {
    id: String(row.id),
    title: String(row.title),
    content: String(row.content ?? ''),
    tags: parseTagsJson(row.tags_json ?? row.tags),
    pinned: Boolean(row.pinned),
    createdAt: String(row.created_at ?? row.createdAt ?? ''),
    updatedAt: String(row.updated_at ?? row.updatedAt ?? '')
  };
}

/**
 * Sort notes by `pinned DESC, updatedAt DESC, createdAt DESC, id ASC`.
 * @param {KnowledgeNoteBase} a
 * @param {KnowledgeNoteBase} b
 * @returns {number}
 */
function compareNotes(a, b) {
  const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
  if (pinDiff !== 0) return pinDiff;
  const updDiff = compareText(b.updatedAt, a.updatedAt);
  if (updDiff !== 0) return updDiff;
  const crtDiff = compareText(b.createdAt, a.createdAt);
  if (crtDiff !== 0) return crtDiff;
  return compareText(a.id, b.id);
}

/**
 * Format a SQLite row or in-memory object into a Flashcard enriched with `isDue`.
 * @param {Record<string, any>} row
 * @param {number} nowMs
 * @returns {Flashcard}
 */
function formatCard(row, nowMs) {
  const dueAt = String(row.due_at ?? row.dueAt ?? '');
  const dueMs = Date.parse(dueAt);
  const rawLastReviewed = row.last_reviewed_at ?? row.lastReviewedAt;
  const rawNoteId = row.note_id ?? row.noteId;
  return {
    id: String(row.id),
    deck: String(row.deck || DEFAULT_DECK),
    front: String(row.front ?? ''),
    back: String(row.back ?? ''),
    hint: String(row.hint ?? ''),
    noteId: typeof rawNoteId === 'string' && rawNoteId.trim() ? rawNoteId.trim() : null,
    easeFactor: Number(row.ease_factor ?? row.easeFactor ?? 2.5),
    intervalDays: Number(row.interval_days ?? row.intervalDays ?? 0),
    repetitions: Number(row.repetitions ?? 0),
    lapses: Number(row.lapses ?? 0),
    dueAt,
    lastReviewedAt:
      typeof rawLastReviewed === 'string' && rawLastReviewed.trim() ? rawLastReviewed : null,
    createdAt: String(row.created_at ?? row.createdAt ?? ''),
    updatedAt: String(row.updated_at ?? row.updatedAt ?? ''),
    isDue: Number.isFinite(dueMs) && dueMs <= nowMs
  };
}

/**
 * Sort cards by `dueAt ASC, createdAt ASC, id ASC`.
 * @param {Flashcard} a
 * @param {Flashcard} b
 * @returns {number}
 */
function compareCards(a, b) {
  const dueDiff = compareText(a.dueAt, b.dueAt);
  if (dueDiff !== 0) return dueDiff;
  const crtDiff = compareText(a.createdAt, b.createdAt);
  if (crtDiff !== 0) return crtDiff;
  return compareText(a.id, b.id);
}

/**
 * Create a Knowledge Studio instance backed by SQLite (`dbHandle.db`) or an in-memory fallback.
 * @param {{
 *   dbHandle?: { db?: import('node:sqlite').DatabaseSync } | null,
 *   seedDefaults?: boolean
 * }} [options]
 */
export function createKnowledgeStudio({ dbHandle = null, seedDefaults = false } = {}) {
  const db =
    dbHandle?.db &&
    typeof dbHandle.db.exec === 'function' &&
    typeof dbHandle.db.prepare === 'function'
      ? dbHandle.db
      : null;

  /** @type {Map<string, KnowledgeNoteBase>} */
  const memoryNotes = new Map();
  /** @type {Map<string, Omit<Flashcard, 'isDue'>>} */
  const memoryCards = new Map();

  if (db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS kb_notes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_kb_notes_pinned_updated
        ON kb_notes (pinned DESC, updated_at DESC);

      CREATE TABLE IF NOT EXISTS kb_cards (
        id TEXT PRIMARY KEY,
        deck TEXT NOT NULL DEFAULT '默认卡组',
        front TEXT NOT NULL,
        back TEXT NOT NULL,
        hint TEXT NOT NULL DEFAULT '',
        note_id TEXT,
        ease_factor REAL NOT NULL DEFAULT 2.5,
        interval_days INTEGER NOT NULL DEFAULT 0,
        repetitions INTEGER NOT NULL DEFAULT 0,
        lapses INTEGER NOT NULL DEFAULT 0,
        due_at TEXT NOT NULL,
        last_reviewed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_kb_cards_due_at
        ON kb_cards (due_at ASC);

      CREATE INDEX IF NOT EXISTS idx_kb_cards_deck
        ON kb_cards (deck, due_at ASC);
    `);
  }

  /**
   * Load all notes in canonical sorted order (`pinned DESC, updated_at DESC`).
   * @returns {KnowledgeNoteBase[]}
   */
  function loadAllNotes() {
    if (db) {
      return db
        .prepare(
          `SELECT id, title, content, tags_json, pinned, created_at, updated_at
           FROM kb_notes
           ORDER BY pinned DESC, updated_at DESC, created_at DESC, id ASC`
        )
        .all()
        .map(formatNoteBase);
    }
    return [...memoryNotes.values()].map(formatNoteBase).sort(compareNotes);
  }

  /**
   * Load all cards in canonical sorted order (`due_at ASC`).
   * @param {number} [nowMs]
   * @returns {Flashcard[]}
   */
  function loadAllCards(nowMs = Date.now()) {
    if (db) {
      return db
        .prepare(
          `SELECT id, deck, front, back, hint, note_id, ease_factor, interval_days,
                  repetitions, lapses, due_at, last_reviewed_at, created_at, updated_at
           FROM kb_cards
           ORDER BY due_at ASC, created_at ASC, id ASC`
        )
        .all()
        .map((row) => formatCard(row, nowMs));
    }
    return [...memoryCards.values()]
      .map((row) => formatCard(row, nowMs))
      .sort(compareCards);
  }

  /**
   * Check whether a note ID currently exists.
   * @param {string} id
   * @returns {KnowledgeNoteBase | null}
   */
  function findNoteByIdRaw(id) {
    if (!id) return null;
    if (db) {
      const row = db
        .prepare(
          `SELECT id, title, content, tags_json, pinned, created_at, updated_at
           FROM kb_notes WHERE id = ?`
        )
        .get(id);
      return row ? formatNoteBase(row) : null;
    }
    const existing = memoryNotes.get(id);
    return existing ? formatNoteBase(existing) : null;
  }

  /**
   * Check whether a card ID currently exists.
   * @param {string} id
   * @param {number} [nowMs]
   * @returns {Flashcard | null}
   */
  function findCardById(id, nowMs = Date.now()) {
    const targetId = typeof id === 'string' ? id.trim() : '';
    if (!targetId) return null;
    if (db) {
      const row = db
        .prepare(
          `SELECT id, deck, front, back, hint, note_id, ease_factor, interval_days,
                  repetitions, lapses, due_at, last_reviewed_at, created_at, updated_at
           FROM kb_cards WHERE id = ?`
        )
        .get(targetId);
      return row ? formatCard(row, nowMs) : null;
    }
    const existing = memoryCards.get(targetId);
    return existing ? formatCard(existing, nowMs) : null;
  }

  /**
   * Generate a unique `note_<8-hex>` identifier.
   * @returns {string}
   */
  function generateNoteId() {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = `note_${randomBytes(4).toString('hex')}`;
      if (!findNoteByIdRaw(candidate)) return candidate;
    }
    return `note_${randomBytes(6).toString('hex')}`;
  }

  /**
   * Generate a unique `card_<8-hex>` identifier.
   * @returns {string}
   */
  function generateCardId() {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = `card_${randomBytes(4).toString('hex')}`;
      if (!findCardById(candidate)) return candidate;
    }
    return `card_${randomBytes(6).toString('hex')}`;
  }

  /**
   * Build link and backlink lookup indices across all notes.
   * @param {KnowledgeNoteBase[]} notes
   * @returns {{
   *   linksByNoteId: Map<string, string[]>,
   *   backlinksByNoteId: Map<string, Array<{ id: string, title: string }>>,
   *   titleToNoteId: Map<string, string>
   * }}
   */
  function buildLinkIndices(notes) {
    /** @type {Map<string, string>} */
    const titleToNoteId = new Map();
    /** @type {Map<string, string[]>} */
    const linksByNoteId = new Map();
    /** @type {Map<string, Array<{ id: string, title: string }>>} */
    const backlinksByNoteId = new Map();

    for (const note of notes) {
      const titleKey = note.title.toLowerCase();
      if (!titleToNoteId.has(titleKey)) {
        titleToNoteId.set(titleKey, note.id);
      }
      linksByNoteId.set(note.id, extractWikiLinks(note.content));
      backlinksByNoteId.set(note.id, []);
    }

    for (const sourceNote of notes) {
      const links = linksByNoteId.get(sourceNote.id) || [];
      /** @type {Set<string>} */
      const linkedTargetIds = new Set();
      for (const linkTitle of links) {
        const targetId = titleToNoteId.get(linkTitle.toLowerCase());
        if (!targetId || targetId === sourceNote.id || linkedTargetIds.has(targetId)) {
          continue;
        }
        linkedTargetIds.add(targetId);
        const list = backlinksByNoteId.get(targetId);
        if (list) {
          list.push({ id: sourceNote.id, title: sourceNote.title });
        }
      }
    }

    return { linksByNoteId, backlinksByNoteId, titleToNoteId };
  }

  /**
   * List notes sorted by `pinned DESC, updated_at DESC`, enriched with `links` and `backlinksCount`.
   * @param {{ query?: string, tag?: string }} [filters]
   * @returns {KnowledgeNoteSummary[]}
   */
  function listNotes({ query = '', tag = '' } = {}) {
    const allNotes = loadAllNotes();
    const { linksByNoteId, backlinksByNoteId } = buildLinkIndices(allNotes);

    const tagFilter = typeof tag === 'string' ? tag.trim().toLowerCase() : '';
    const queryFilter = typeof query === 'string' ? query.trim().toLowerCase() : '';

    /** @type {KnowledgeNoteSummary[]} */
    const results = [];
    for (const note of allNotes) {
      if (tagFilter && !note.tags.some((t) => t.toLowerCase() === tagFilter)) {
        continue;
      }
      if (queryFilter) {
        const haystack = [note.id, note.title, note.content, ...note.tags]
          .join('\n')
          .toLowerCase();
        if (!haystack.includes(queryFilter)) continue;
      }
      const links = linksByNoteId.get(note.id) || [];
      const backlinks = backlinksByNoteId.get(note.id) || [];
      results.push({
        id: note.id,
        title: note.title,
        content: note.content,
        tags: [...note.tags],
        pinned: note.pinned,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
        links: [...links],
        backlinksCount: backlinks.length
      });
    }
    return results;
  }

  /**
   * Retrieve a single note by exact `id` or case-insensitive `title`, including `links` and `backlinks`.
   * @param {string} idOrTitle
   * @returns {KnowledgeNoteDetail | null}
   */
  function getNote(idOrTitle) {
    const key = typeof idOrTitle === 'string' ? idOrTitle.trim() : '';
    if (!key) return null;

    const allNotes = loadAllNotes();
    let matched = allNotes.find((n) => n.id === key) || null;
    if (!matched) {
      const lowerKey = key.toLowerCase();
      matched = allNotes.find((n) => n.title.toLowerCase() === lowerKey) || null;
    }
    if (!matched) return null;

    const { linksByNoteId, backlinksByNoteId } = buildLinkIndices(allNotes);
    const links = linksByNoteId.get(matched.id) || [];
    const backlinks = backlinksByNoteId.get(matched.id) || [];

    return {
      id: matched.id,
      title: matched.title,
      content: matched.content,
      tags: [...matched.tags],
      pinned: matched.pinned,
      createdAt: matched.createdAt,
      updatedAt: matched.updatedAt,
      links: [...links],
      backlinks: backlinks.map((item) => ({ id: item.id, title: item.title })),
      backlinksCount: backlinks.length
    };
  }

  /**
   * Create or update a note, returning the saved record enriched with `links` and `backlinks`.
   * @param {{
   *   id?: string,
   *   title: string,
   *   content?: string,
   *   tags?: string[],
   *   pinned?: boolean
   * }} [input]
   * @returns {KnowledgeNoteDetail}
   */
  function saveNote({ id, title, content = '', tags = [], pinned = false } = {}) {
    const normalizedTitle = typeof title === 'string' ? title.trim() : '';
    if (!normalizedTitle) {
      throw createBadRequestError('Note title must be a non-empty string.', 'INVALID_NOTE_TITLE');
    }
    if (normalizedTitle.length > MAX_NOTE_TITLE_LENGTH) {
      throw createBadRequestError(
        `Note title must not exceed ${MAX_NOTE_TITLE_LENGTH} characters.`,
        'INVALID_NOTE_TITLE'
      );
    }

    if (content !== undefined && content !== null && typeof content !== 'string') {
      throw createBadRequestError('Note content must be a string.', 'INVALID_NOTE_CONTENT');
    }
    const rawContent = typeof content === 'string' ? content : '';
    if (rawContent.length > MAX_NOTE_CONTENT_LENGTH) {
      throw createBadRequestError(
        `Note content must not exceed ${MAX_NOTE_CONTENT_LENGTH} characters.`,
        'INVALID_NOTE_CONTENT'
      );
    }

    const requestedId = normalizeOptionalId(id, 'INVALID_NOTE_ID');
    const targetId = requestedId || generateNoteId();
    const normalizedTags = normalizeTags(tags);
    const normalizedPinned = Boolean(pinned);

    const now = new Date().toISOString();
    const existing = findNoteByIdRaw(targetId);
    const createdAt = existing?.createdAt || now;
    const updatedAt = now;

    if (db) {
      db.prepare(
        `INSERT INTO kb_notes (id, title, content, tags_json, pinned, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           content = excluded.content,
           tags_json = excluded.tags_json,
           pinned = excluded.pinned,
           updated_at = excluded.updated_at`
      ).run(
        targetId,
        normalizedTitle,
        rawContent,
        JSON.stringify(normalizedTags),
        normalizedPinned ? 1 : 0,
        createdAt,
        updatedAt
      );
    } else {
      memoryNotes.set(targetId, {
        id: targetId,
        title: normalizedTitle,
        content: rawContent,
        tags: normalizedTags,
        pinned: normalizedPinned,
        createdAt,
        updatedAt
      });
    }

    return /** @type {KnowledgeNoteDetail} */ (getNote(targetId));
  }

  /**
   * Delete a note by ID.
   * @param {string} id
   * @returns {{ ok: true, deleted: boolean, id: string }}
   */
  function deleteNote(id) {
    const targetId = id === undefined || id === null ? '' : String(id).trim();
    if (!targetId) {
      return { ok: true, deleted: false, id: '' };
    }
    if (db) {
      const result = db.prepare('DELETE FROM kb_notes WHERE id = ?').run(targetId);
      return { ok: true, deleted: Number(result?.changes || 0) > 0, id: targetId };
    }
    const deleted = memoryNotes.delete(targetId);
    return { ok: true, deleted, id: targetId };
  }

  /**
   * Build the knowledge graph of notes and wiki/shared-tag edges.
   * @returns {KnowledgeGraph}
   */
  function getKnowledgeGraph() {
    const allNotes = loadAllNotes();
    const { linksByNoteId, backlinksByNoteId, titleToNoteId } = buildLinkIndices(allNotes);

    /** @type {KnowledgeGraphNode[]} */
    const nodes = allNotes.map((note) => {
      const links = linksByNoteId.get(note.id) || [];
      const backlinks = backlinksByNoteId.get(note.id) || [];
      return {
        id: note.id,
        title: note.title,
        tags: [...note.tags],
        pinned: note.pinned,
        linkCount: links.length,
        backlinkCount: backlinks.length
      };
    });

    /** @type {KnowledgeGraphEdge[]} */
    const edges = [];
    /** @type {Set<string>} */
    const directWikiPairs = new Set();

    for (const sourceNote of allNotes) {
      const links = linksByNoteId.get(sourceNote.id) || [];
      /** @type {Set<string>} */
      const seenTargets = new Set();
      for (const linkTitle of links) {
        const targetId = titleToNoteId.get(linkTitle.toLowerCase());
        if (!targetId || targetId === sourceNote.id || seenTargets.has(targetId)) {
          continue;
        }
        seenTargets.add(targetId);
        edges.push({
          from: sourceNote.id,
          to: targetId,
          kind: 'wiki'
        });
        const pairKey =
          sourceNote.id < targetId
            ? `${sourceNote.id}\0${targetId}`
            : `${targetId}\0${sourceNote.id}`;
        directWikiPairs.add(pairKey);
      }
    }

    // Add shared-tag edges between pairs of notes that have no direct wiki link.
    /** @type {Map<string, Map<string, string>>} */
    const tagMapsByNoteId = new Map();
    for (const note of allNotes) {
      /** @type {Map<string, string>} */
      const map = new Map();
      for (const t of note.tags) {
        const key = t.toLowerCase();
        if (!map.has(key)) map.set(key, t);
      }
      tagMapsByNoteId.set(note.id, map);
    }

    let tagEdgeCount = 0;
    outer: for (let i = 0; i < allNotes.length; i += 1) {
      const noteA = allNotes[i];
      const tagsA = tagMapsByNoteId.get(noteA.id);
      if (!tagsA || tagsA.size === 0) continue;

      for (let j = i + 1; j < allNotes.length; j += 1) {
        const noteB = allNotes[j];
        const tagsB = tagMapsByNoteId.get(noteB.id);
        if (!tagsB || tagsB.size === 0) continue;

        const pairKey =
          noteA.id < noteB.id ? `${noteA.id}\0${noteB.id}` : `${noteB.id}\0${noteA.id}`;
        if (directWikiPairs.has(pairKey)) continue;

        /** @type {string[]} */
        const sharedTags = [];
        for (const [lowerTag, displayTag] of tagsA.entries()) {
          if (tagsB.has(lowerTag)) {
            sharedTags.push(displayTag);
          }
        }
        if (sharedTags.length === 0) continue;

        edges.push({
          from: noteA.id,
          to: noteB.id,
          kind: 'tag',
          label: sharedTags.join(', ')
        });
        tagEdgeCount += 1;
        if (tagEdgeCount >= MAX_SHARED_TAG_EDGES) break outer;
      }
    }

    return { nodes, edges };
  }

  /**
   * List flashcards sorted by `due_at ASC`, enriched with `isDue`.
   * @param {{ deck?: string, dueOnly?: boolean }} [filters]
   * @returns {Flashcard[]}
   */
  function listCards({ deck = '', dueOnly = false } = {}) {
    const nowMs = Date.now();
    const allCards = loadAllCards(nowMs);
    const deckFilter = typeof deck === 'string' ? deck.trim().toLowerCase() : '';
    const onlyDue = Boolean(dueOnly);

    return allCards.filter((card) => {
      if (deckFilter && card.deck.toLowerCase() !== deckFilter) return false;
      if (onlyDue && !card.isDue) return false;
      return true;
    });
  }

  /**
   * Retrieve a single flashcard by ID, enriched with `isDue`.
   * @param {string} id
   * @returns {Flashcard | null}
   */
  function getCard(id) {
    return findCardById(id, Date.now());
  }

  /**
   * Create or update a flashcard. New cards receive `dueAt = now` so they are immediately due;
   * updating an existing card preserves its SM-2 scheduling fields.
   * @param {{
   *   id?: string,
   *   deck?: string,
   *   front: string,
   *   back: string,
   *   hint?: string,
   *   noteId?: string | null
   * }} [input]
   * @returns {Flashcard}
   */
  function saveCard({ id, deck = DEFAULT_DECK, front, back, hint = '', noteId = null } = {}) {
    const rawFront = typeof front === 'string' ? front : '';
    const normalizedFront = rawFront.trim();
    if (!normalizedFront) {
      throw createBadRequestError('Card front must be a non-empty string.', 'INVALID_CARD_FRONT');
    }
    if (rawFront.length > MAX_CARD_TEXT_LENGTH) {
      throw createBadRequestError(
        `Card front must not exceed ${MAX_CARD_TEXT_LENGTH} characters.`,
        'INVALID_CARD_FRONT'
      );
    }

    const rawBack = typeof back === 'string' ? back : '';
    const normalizedBack = rawBack.trim();
    if (!normalizedBack) {
      throw createBadRequestError('Card back must be a non-empty string.', 'INVALID_CARD_BACK');
    }
    if (rawBack.length > MAX_CARD_TEXT_LENGTH) {
      throw createBadRequestError(
        `Card back must not exceed ${MAX_CARD_TEXT_LENGTH} characters.`,
        'INVALID_CARD_BACK'
      );
    }

    if (hint !== undefined && hint !== null && typeof hint !== 'string') {
      throw createBadRequestError('Card hint must be a string.', 'INVALID_CARD_HINT');
    }
    const normalizedHint = typeof hint === 'string' ? hint.trim() : '';
    if (normalizedHint.length > MAX_CARD_HINT_LENGTH) {
      throw createBadRequestError(
        `Card hint must not exceed ${MAX_CARD_HINT_LENGTH} characters.`,
        'INVALID_CARD_HINT'
      );
    }

    const normalizedDeck =
      typeof deck === 'string' && deck.trim() ? deck.trim() : DEFAULT_DECK;
    if (normalizedDeck.length > MAX_DECK_NAME_LENGTH) {
      throw createBadRequestError(
        `Deck name must not exceed ${MAX_DECK_NAME_LENGTH} characters.`,
        'INVALID_CARD_DECK'
      );
    }

    const normalizedNoteId =
      typeof noteId === 'string' && noteId.trim() ? noteId.trim() : null;
    if (normalizedNoteId && normalizedNoteId.length > MAX_ID_LENGTH) {
      throw createBadRequestError('Invalid noteId.', 'INVALID_NOTE_ID');
    }

    const requestedId = normalizeOptionalId(id, 'INVALID_CARD_ID');
    const targetId = requestedId || generateCardId();

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const existing = findCardById(targetId, nowMs);

    const easeFactor = existing ? existing.easeFactor : 2.5;
    const intervalDays = existing ? existing.intervalDays : 0;
    const repetitions = existing ? existing.repetitions : 0;
    const lapses = existing ? existing.lapses : 0;
    const dueAt = existing ? existing.dueAt : nowIso;
    const lastReviewedAt = existing ? existing.lastReviewedAt : null;
    const createdAt = existing ? existing.createdAt : nowIso;
    const updatedAt = nowIso;

    if (db) {
      db.prepare(
        `INSERT INTO kb_cards (
           id, deck, front, back, hint, note_id, ease_factor, interval_days,
           repetitions, lapses, due_at, last_reviewed_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           deck = excluded.deck,
           front = excluded.front,
           back = excluded.back,
           hint = excluded.hint,
           note_id = excluded.note_id,
           updated_at = excluded.updated_at`
      ).run(
        targetId,
        normalizedDeck,
        normalizedFront,
        normalizedBack,
        normalizedHint,
        normalizedNoteId,
        easeFactor,
        intervalDays,
        repetitions,
        lapses,
        dueAt,
        lastReviewedAt,
        createdAt,
        updatedAt
      );
    } else {
      memoryCards.set(targetId, {
        id: targetId,
        deck: normalizedDeck,
        front: normalizedFront,
        back: normalizedBack,
        hint: normalizedHint,
        noteId: normalizedNoteId,
        easeFactor,
        intervalDays,
        repetitions,
        lapses,
        dueAt,
        lastReviewedAt,
        createdAt,
        updatedAt
      });
    }

    return /** @type {Flashcard} */ (findCardById(targetId, Date.now()));
  }

  /**
   * Delete a flashcard by ID.
   * @param {string} id
   * @returns {{ ok: true, deleted: boolean, id: string }}
   */
  function deleteCard(id) {
    const targetId = id === undefined || id === null ? '' : String(id).trim();
    if (!targetId) {
      return { ok: true, deleted: false, id: '' };
    }
    if (db) {
      const result = db.prepare('DELETE FROM kb_cards WHERE id = ?').run(targetId);
      return { ok: true, deleted: Number(result?.changes || 0) > 0, id: targetId };
    }
    const deleted = memoryCards.delete(targetId);
    return { ok: true, deleted, id: targetId };
  }

  /**
   * Compute aggregate flashcard statistics across all decks.
   * @param {number} [nowMs]
   * @returns {CardStats}
   */
  function getCardStats(nowMs = Date.now()) {
    const ts = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const todayPrefix = new Date(ts).toISOString().slice(0, 10);
    const cards = loadAllCards(ts);

    let dueNow = 0;
    let mastered = 0;
    let reviewedToday = 0;
    /** @type {Map<string, CardDeckStats>} */
    const deckMap = new Map();

    for (const card of cards) {
      if (card.isDue) dueNow += 1;
      if (card.repetitions >= 3 && card.intervalDays >= 7) mastered += 1;
      if (card.lastReviewedAt && card.lastReviewedAt.slice(0, 10) === todayPrefix) {
        reviewedToday += 1;
      }
      let bucket = deckMap.get(card.deck);
      if (!bucket) {
        bucket = { name: card.deck, total: 0, due: 0 };
        deckMap.set(card.deck, bucket);
      }
      bucket.total += 1;
      if (card.isDue) bucket.due += 1;
    }

    const decks = [...deckMap.values()].sort((a, b) => {
      if (b.due !== a.due) return b.due - a.due;
      if (b.total !== a.total) return b.total - a.total;
      return compareText(a.name, b.name);
    });

    return {
      total: cards.length,
      dueNow,
      mastered,
      reviewedToday,
      decks
    };
  }

  /**
   * Record an SM-2 review for a flashcard and return the updated card and aggregate stats.
   * @param {string} id
   * @param {1 | 2 | 3 | 4} quality
   * @param {number} [nowMs]
   * @returns {{ card: Flashcard, stats: CardStats }}
   */
  function reviewCard(id, quality, nowMs = Date.now()) {
    if (!Number.isInteger(quality) || quality < 1 || quality > 4) {
      throw createBadRequestError(
        'Review quality must be an integer 1 (Again), 2 (Hard), 3 (Good), or 4 (Easy).',
        'INVALID_REVIEW_QUALITY'
      );
    }

    const targetId = typeof id === 'string' ? id.trim() : '';
    const ts = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const existing = findCardById(targetId, ts);
    if (!existing) {
      throw createHttpError(404, `Flashcard "${targetId}" not found.`, 'CARD_NOT_FOUND');
    }

    const next = computeSm2Review(existing, quality, ts);

    if (db) {
      db.prepare(
        `UPDATE kb_cards
         SET ease_factor = ?,
             interval_days = ?,
             repetitions = ?,
             lapses = ?,
             due_at = ?,
             last_reviewed_at = ?,
             updated_at = ?
         WHERE id = ?`
      ).run(
        next.easeFactor,
        next.intervalDays,
        next.repetitions,
        next.lapses,
        next.dueAt,
        next.lastReviewedAt,
        next.lastReviewedAt,
        targetId
      );
    } else {
      memoryCards.set(targetId, {
        id: existing.id,
        deck: existing.deck,
        front: existing.front,
        back: existing.back,
        hint: existing.hint,
        noteId: existing.noteId,
        easeFactor: next.easeFactor,
        intervalDays: next.intervalDays,
        repetitions: next.repetitions,
        lapses: next.lapses,
        dueAt: next.dueAt,
        lastReviewedAt: next.lastReviewedAt,
        createdAt: existing.createdAt,
        updatedAt: next.lastReviewedAt
      });
    }

    const card = /** @type {Flashcard} */ (findCardById(targetId, ts));
    return {
      card,
      stats: getCardStats(ts)
    };
  }

  // Optionally seed 2 starter notes & 2 starter flashcards ONLY when both tables are empty.
  if (seedDefaults === true) {
    const existingNotesCount = db
      ? Number(db.prepare('SELECT COUNT(*) AS cnt FROM kb_notes').get()?.cnt || 0)
      : memoryNotes.size;
    const existingCardsCount = db
      ? Number(db.prepare('SELECT COUNT(*) AS cnt FROM kb_cards').get()?.cnt || 0)
      : memoryCards.size;

    if (existingNotesCount === 0 && existingCardsCount === 0) {
      const guideNote = saveNote({
        title: 'Q 知识库使用指南',
        tags: ['guide', 'pkm'],
        pinned: true,
        content: [
          '# Q 知识库使用指南',
          '',
          '使用双向链接 `[[标题]]` 或 `[[标题|显示别名]]` 连接相关笔记，自动构建知识图谱。',
          '',
          '- 推荐阅读：[[间隔重复与 SM-2 算法|SM-2 复习原理]]',
          '- 给笔记添加标签即可按主题聚合，未直接链接的同标签笔记也会在图谱中建立关联。'
        ].join('\n')
      });

      const sm2Note = saveNote({
        title: '间隔重复与 SM-2 算法',
        tags: ['guide', 'sm2', 'learning'],
        pinned: false,
        content: [
          '# 间隔重复与 SM-2 算法',
          '',
          'SM-2 根据每次回忆的熟练度（1=重来 / 2=困难 / 3=良好 / 4=简单）动态调整遗忘曲线间隔与难易因子 `easeFactor`。',
          '',
          '返回总览：[[Q 知识库使用指南]]'
        ].join('\n')
      });

      saveCard({
        deck: DEFAULT_DECK,
        front: '在 Markdown 笔记中如何创建一个带显示别名的双向链接？',
        back: '使用 `[[目标笔记标题|显示别名]]` 语法；系统会按标题（不区分大小写）解析链接并计算反向链接。',
        hint: '双中括号加竖线分隔',
        noteId: guideNote.id
      });

      saveCard({
        deck: DEFAULT_DECK,
        front: 'SM-2 复习评分选择「1 = 重来 (Again)」时会发生什么？',
        back: 'repetitions 重置为 0，lapses 加 1，intervalDays 设为 0（10 分钟后再次到期），easeFactor 降低 0.2（下限 1.3）。',
        hint: '关注 repetitions、lapses、dueAt 与 easeFactor',
        noteId: sm2Note.id
      });
    }
  }

  return {
    listNotes,
    getNote,
    saveNote,
    deleteNote,
    getKnowledgeGraph,
    listCards,
    getCard,
    saveCard,
    deleteCard,
    reviewCard,
    getCardStats
  };
}
