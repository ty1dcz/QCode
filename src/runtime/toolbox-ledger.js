// Layer 3 runtime module: Personal Ledger engine with SQLite + in-memory persistence,
// monthly budgets, category/daily analytics, and RFC-4180 formula-safe CSV export.
// Zero external npm dependencies.
import { randomBytes } from 'node:crypto';

/**
 * @typedef {'expense' | 'income'} LedgerEntryType
 * @typedef {'expense' | 'income' | 'both'} LedgerCategoryType
 *
 * @typedef {Object} LedgerCategory
 * @property {string} id
 * @property {string} label
 * @property {LedgerCategoryType} type
 * @property {string} icon
 * @property {string} color
 *
 * @typedef {Object} LedgerEntry
 * @property {string} id
 * @property {LedgerEntryType} type
 * @property {number} amount
 * @property {string} category
 * @property {string} note
 * @property {string} dateIso
 * @property {string} currency
 * @property {string} createdAt
 *
 * @typedef {Object} LedgerCategoryBreakdown
 * @property {string} category
 * @property {string} label
 * @property {string} color
 * @property {number} total
 * @property {number} pct
 * @property {number} count
 *
 * @typedef {Object} LedgerDailyPoint
 * @property {string} day
 * @property {number} expense
 * @property {number} income
 *
 * @typedef {Object} LedgerMonthlySummary
 * @property {string} monthIso
 * @property {number} totalIncome
 * @property {number} totalExpense
 * @property {number} balance
 * @property {number} budgetLimit
 * @property {number} budgetUsedPct
 * @property {number} entryCount
 * @property {LedgerCategoryBreakdown[]} byCategory
 * @property {LedgerDailyPoint[]} dailySeries
 */

/** @type {ReadonlyArray<Readonly<LedgerCategory>>} */
export const LEDGER_CATEGORIES = Object.freeze([
  // Expenses
  Object.freeze({ id: 'food', label: '餐饮', type: 'expense', icon: '🍜', color: '#f97316' }),
  Object.freeze({ id: 'transport', label: '交通', type: 'expense', icon: '🚇', color: '#3b82f6' }),
  Object.freeze({ id: 'housing', label: '居住', type: 'expense', icon: '🏠', color: '#8b5cf6' }),
  Object.freeze({ id: 'shopping', label: '购物', type: 'expense', icon: '🛍️', color: '#ec4899' }),
  Object.freeze({ id: 'entertainment', label: '娱乐', type: 'expense', icon: '🎮', color: '#eab308' }),
  Object.freeze({ id: 'learning', label: '学习', type: 'expense', icon: '📚', color: '#06b6d4' }),
  Object.freeze({ id: 'health', label: '医疗', type: 'expense', icon: '💊', color: '#ef4444' }),
  Object.freeze({ id: 'travel', label: '旅行', type: 'expense', icon: '✈️', color: '#14b8a6' }),
  Object.freeze({ id: 'other_expense', label: '其他支出', type: 'expense', icon: '🧾', color: '#64748b' }),
  // Income
  Object.freeze({ id: 'salary', label: '工资', type: 'income', icon: '💼', color: '#10b981' }),
  Object.freeze({ id: 'freelance', label: '兼职/副业', type: 'income', icon: '💻', color: '#22c55e' }),
  Object.freeze({ id: 'investment', label: '理财收益', type: 'income', icon: '📈', color: '#0ea5e9' }),
  Object.freeze({ id: 'other_income', label: '其他收入', type: 'income', icon: '💰', color: '#84cc16' })
]);

const CATEGORY_BY_ID = new Map(LEDGER_CATEGORIES.map((cat) => [cat.id, cat]));
const VALID_ENTRY_TYPES = new Set(['expense', 'income']);

const MAX_AMOUNT = 1e9;
const MAX_BUDGET_LIMIT = 1e11;
const MAX_NOTE_LENGTH = 500;
const MAX_CATEGORY_LENGTH = 48;
const DEFAULT_LIMIT = 200;
const MAX_LIST_LIMIT = 1000;
const DEFAULT_CURRENCY = 'CNY';
const UNKNOWN_CATEGORY_COLOR = '#94a3b8';

const DATE_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_ISO_RE = /^(\d{4})-(\d{2})$/;
const CURRENCY_RE = /^[A-Z0-9_-]{2,8}$/;
const FORMULA_INJECTION_RE = /^[\t\r ]*[=+\-@]|^[\t\r]/;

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
 * Round a finite numeric value symmetrically to 2 decimal places, returning 0 for non-finite values
 * and normalizing `-0` to `0`.
 * @param {unknown} value
 * @returns {number}
 */
function round2(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const abs = Math.abs(num);
  const scaled = abs * 100;
  const eps = Number.EPSILON * Math.max(1, scaled) * 4;
  const rounded = Math.round(scaled + eps) / 100;
  const signed = num < 0 ? -rounded : rounded;
  return Object.is(signed, -0) ? 0 : signed;
}

/**
 * Convert a finite currency amount to integer cents without binary float drift.
 * @param {unknown} value
 * @returns {number}
 */
function toCents(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const abs = Math.abs(num);
  const scaled = abs * 100;
  const eps = Number.EPSILON * Math.max(1, scaled) * 4;
  const cents = Math.round(scaled + eps);
  return num < 0 ? -cents : cents;
}

/**
 * Return today's local calendar date in `YYYY-MM-DD` format.
 * @returns {string}
 */
function getTodayIso() {
  const now = new Date();
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Return the current local calendar month in `YYYY-MM` format.
 * @returns {string}
 */
function getCurrentMonthIso() {
  return getTodayIso().slice(0, 7);
}

/**
 * Validate a strict calendar `YYYY-MM-DD` date string.
 * @param {unknown} raw
 * @returns {string}
 */
function validateDateIso(raw) {
  const str = typeof raw === 'string' ? raw.trim() : '';
  const match = DATE_ISO_RE.exec(str);
  if (!match) {
    throw createBadRequestError('dateIso must be in YYYY-MM-DD format.', 'INVALID_DATE_ISO');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    throw createBadRequestError('dateIso is outside the valid calendar range.', 'INVALID_DATE_ISO');
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    throw createBadRequestError(`"${str}" is not a valid calendar date.`, 'INVALID_DATE_ISO');
  }
  return str;
}

/**
 * Validate a strict `YYYY-MM` month string.
 * @param {unknown} raw
 * @returns {string}
 */
function validateMonthIso(raw) {
  const str = typeof raw === 'string' ? raw.trim() : '';
  const match = MONTH_ISO_RE.exec(str);
  if (!match) {
    throw createBadRequestError('monthIso must be in YYYY-MM format.', 'INVALID_MONTH_ISO');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < 1900 || year > 2100 || month < 1 || month > 12) {
    throw createBadRequestError('monthIso is outside the valid calendar range.', 'INVALID_MONTH_ISO');
  }
  return str;
}

/**
 * Return the number of calendar days in a validated `YYYY-MM` month.
 * @param {string} monthIso
 * @returns {number}
 */
function getDaysInMonth(monthIso) {
  const [yearStr, monthStr] = monthIso.split('-');
  return new Date(Date.UTC(Number(yearStr), Number(monthStr), 0)).getUTCDate();
}

/**
 * Parse a strict finite number, rejecting booleans, empty strings, null, and NaN/Infinity.
 * @param {unknown} raw
 * @returns {number}
 */
function parseStrictNumber(raw) {
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string' && raw.trim() !== '') return Number(raw);
  return Number.NaN;
}

/**
 * Escape a single CSV cell per RFC 4180, optionally guarding against spreadsheet
 * formula injection prefixes (`=`, `+`, `-`, `@`, leading tab/CR).
 * @param {unknown} value
 * @param {{ guardFormula?: boolean }} [options]
 * @returns {string}
 */
function escapeCsvCell(value, { guardFormula = false } = {}) {
  let str = String(value ?? '').replace(/\0/g, '');
  if (guardFormula && str.length > 0 && FORMULA_INJECTION_RE.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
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
 * Create a personal ledger store backed by SQLite (`life_ledger_entries` &
 * `life_ledger_budgets`) with an in-memory Map fallback.
 *
 * @param {{ dbHandle?: { db?: import('node:sqlite').DatabaseSync } | import('node:sqlite').DatabaseSync | null }} [options]
 */
export function createLedgerStore({ dbHandle = null } = {}) {
  const db = resolveDb(dbHandle);

  /**
   * @type {Map<string, { id: string, type: LedgerEntryType, amount: number, category: string, note: string, date_iso: string, currency: string, created_at: string }>}
   */
  const memoryEntries = new Map();
  /**
   * @type {Map<string, { month_iso: string, limit_amount: number, updated_at: string }>}
   */
  const memoryBudgets = new Map();

  if (db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS life_ledger_entries (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        amount REAL NOT NULL,
        category TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        date_iso TEXT NOT NULL,
        currency TEXT NOT NULL DEFAULT 'CNY',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_life_ledger_entries_date
        ON life_ledger_entries (date_iso DESC, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_life_ledger_entries_type_cat
        ON life_ledger_entries (type, category);

      CREATE TABLE IF NOT EXISTS life_ledger_budgets (
        month_iso TEXT PRIMARY KEY,
        limit_amount REAL NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  /**
   * Convert a raw DB/memory entry row into a public `LedgerEntry`.
   * @param {any} row
   * @returns {LedgerEntry}
   */
  function rowToEntry(row) {
    return {
      id: String(row.id),
      type: row.type === 'income' ? 'income' : 'expense',
      amount: round2(row.amount),
      category: String(row.category),
      note: String(row.note ?? ''),
      dateIso: String(row.date_iso),
      currency: String(row.currency || DEFAULT_CURRENCY),
      createdAt: String(row.created_at)
    };
  }

  /**
   * Check whether a transaction ID already exists.
   * @param {string} id
   * @returns {boolean}
   */
  function entryExists(id) {
    if (db) {
      return Boolean(db.prepare('SELECT 1 FROM life_ledger_entries WHERE id = ? LIMIT 1').get(id));
    }
    return memoryEntries.has(id);
  }

  /**
   * Generate a unique `tx_<8-hex>` entry identifier.
   * @returns {string}
   */
  function generateEntryId() {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = `tx_${randomBytes(4).toString('hex')}`;
      if (!entryExists(candidate)) return candidate;
    }
    return `tx_${randomBytes(6).toString('hex')}`;
  }

  /**
   * Query raw entry rows matching optional filters.
   * @param {{ month?: string, type?: string, category?: string, limit?: number | null }} options
   * @returns {LedgerEntry[]}
   */
  function queryEntries({ month = '', type = '', category = '', limit = null } = {}) {
    const cleanMonth = typeof month === 'string' && month.trim() ? validateMonthIso(month) : '';
    const cleanType = typeof type === 'string' ? type.trim().toLowerCase() : '';
    const filterType = cleanType && cleanType !== 'all' ? cleanType : '';
    const cleanCategory = typeof category === 'string' ? category.trim() : '';
    const filterCategory = cleanCategory && cleanCategory !== 'all' ? cleanCategory : '';

    if (db) {
      /** @type {string[]} */
      const clauses = [];
      /** @type {Array<string | number>} */
      const params = [];

      if (cleanMonth) {
        clauses.push('date_iso >= ? AND date_iso <= ?');
        params.push(`${cleanMonth}-01`, `${cleanMonth}-31`);
      }
      if (filterType) {
        clauses.push('type = ?');
        params.push(filterType);
      }
      if (filterCategory) {
        clauses.push('category = ?');
        params.push(filterCategory);
      }

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const limitSql = typeof limit === 'number' ? 'LIMIT ?' : '';
      if (typeof limit === 'number') {
        params.push(limit);
      }

      const rows = db
        .prepare(
          `SELECT id, type, amount, category, note, date_iso, currency, created_at
           FROM life_ledger_entries
           ${whereSql}
           ORDER BY date_iso DESC, created_at DESC, id DESC
           ${limitSql}`
        )
        .all(...params);
      return rows.map(rowToEntry);
    }

    let items = Array.from(memoryEntries.values());
    if (cleanMonth) {
      const prefix = `${cleanMonth}-`;
      items = items.filter((row) => row.date_iso.startsWith(prefix));
    }
    if (filterType) {
      items = items.filter((row) => row.type === filterType);
    }
    if (filterCategory) {
      items = items.filter((row) => row.category === filterCategory);
    }

    items.sort(
      (a, b) =>
        b.date_iso.localeCompare(a.date_iso) ||
        b.created_at.localeCompare(a.created_at) ||
        b.id.localeCompare(a.id)
    );

    if (typeof limit === 'number') {
      items = items.slice(0, limit);
    }

    return items.map(rowToEntry);
  }

  /**
   * List ledger entries sorted by `date_iso DESC, created_at DESC`.
   *
   * @param {Object} [filters]
   * @param {string} [filters.month='']
   * @param {string} [filters.type='']
   * @param {string} [filters.category='']
   * @param {number} [filters.limit=200]
   * @returns {LedgerEntry[]}
   */
  function listEntries({ month = '', type = '', category = '', limit = DEFAULT_LIMIT } = {}) {
    const rawLimit = Number(limit);
    const resolvedLimit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(rawLimit)))
      : DEFAULT_LIMIT;
    return queryEntries({ month, type, category, limit: resolvedLimit });
  }

  /**
   * Validate and insert a new ledger transaction entry.
   *
   * @param {Object} [params]
   * @param {string} [params.type='expense']
   * @param {number | string} [params.amount]
   * @param {string} [params.category='food']
   * @param {string} [params.note='']
   * @param {string} [params.dateIso]
   * @param {string} [params.currency='CNY']
   * @returns {LedgerEntry}
   */
  function addEntry({
    type = 'expense',
    amount,
    category,
    note = '',
    dateIso,
    currency = DEFAULT_CURRENCY
  } = {}) {
    const normalizedType = typeof type === 'string' ? type.trim().toLowerCase() : '';
    if (!VALID_ENTRY_TYPES.has(normalizedType)) {
      throw createBadRequestError(
        'type must be either "expense" or "income".',
        'INVALID_LEDGER_TYPE'
      );
    }
    const validType = /** @type {LedgerEntryType} */ (normalizedType);

    const parsedAmount = parseStrictNumber(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > MAX_AMOUNT) {
      throw createBadRequestError(
        `amount must be a positive finite number up to ${MAX_AMOUNT}.`,
        'INVALID_LEDGER_AMOUNT'
      );
    }
    const cleanAmount = round2(parsedAmount);
    if (cleanAmount <= 0) {
      throw createBadRequestError(
        'amount must be at least 0.01 after rounding.',
        'INVALID_LEDGER_AMOUNT'
      );
    }

    const validDateIso =
      dateIso === undefined || dateIso === null || String(dateIso).trim() === ''
        ? getTodayIso()
        : validateDateIso(dateIso);

    const defaultCategory = validType === 'income' ? 'other_income' : 'food';
    const rawCategory =
      category === undefined || category === null || String(category).trim() === ''
        ? defaultCategory
        : String(category).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, MAX_CATEGORY_LENGTH);
    const validCategory = rawCategory || defaultCategory;

    const cleanNote = String(note ?? '')
      .replace(/\0/g, '')
      .replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
      .trim()
      .slice(0, MAX_NOTE_LENGTH);

    const rawCurrency =
      currency === undefined || currency === null || String(currency).trim() === ''
        ? DEFAULT_CURRENCY
        : String(currency).trim().toUpperCase();
    if (!CURRENCY_RE.test(rawCurrency)) {
      throw createBadRequestError(
        'currency must be a 2-8 character uppercase currency code (e.g. CNY, USD).',
        'INVALID_LEDGER_CURRENCY'
      );
    }

    const id = generateEntryId();
    const createdAt = new Date().toISOString();

    if (db) {
      db.prepare(
        `INSERT INTO life_ledger_entries
           (id, type, amount, category, note, date_iso, currency, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, validType, cleanAmount, validCategory, cleanNote, validDateIso, rawCurrency, createdAt);
    } else {
      memoryEntries.set(id, {
        id,
        type: validType,
        amount: cleanAmount,
        category: validCategory,
        note: cleanNote,
        date_iso: validDateIso,
        currency: rawCurrency,
        created_at: createdAt
      });
    }

    return {
      id,
      type: validType,
      amount: cleanAmount,
      category: validCategory,
      note: cleanNote,
      dateIso: validDateIso,
      currency: rawCurrency,
      createdAt
    };
  }

  /**
   * Delete a ledger entry by ID.
   * @param {string} id
   * @returns {{ ok: true, deleted: boolean, id: string }}
   */
  function deleteEntry(id) {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) {
      return { ok: true, deleted: false, id: cleanId };
    }
    if (db) {
      const info = db.prepare('DELETE FROM life_ledger_entries WHERE id = ?').run(cleanId);
      return { ok: true, deleted: Number(info?.changes ?? 0) > 0, id: cleanId };
    }
    return { ok: true, deleted: memoryEntries.delete(cleanId), id: cleanId };
  }

  /**
   * Upsert a monthly spending budget (`YYYY-MM`).
   * @param {string} monthIso
   * @param {number | string} limitAmount
   * @returns {{ monthIso: string, limitAmount: number }}
   */
  function setMonthlyBudget(monthIso, limitAmount) {
    const validMonth = validateMonthIso(monthIso);
    const parsedLimit = parseStrictNumber(limitAmount);
    if (!Number.isFinite(parsedLimit) || parsedLimit < 0 || parsedLimit > MAX_BUDGET_LIMIT) {
      throw createBadRequestError(
        'limitAmount must be a non-negative finite number.',
        'INVALID_BUDGET_AMOUNT'
      );
    }
    const cleanLimit = round2(parsedLimit);
    const updatedAt = new Date().toISOString();

    if (db) {
      db.prepare(
        `INSERT INTO life_ledger_budgets (month_iso, limit_amount, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(month_iso) DO UPDATE SET
           limit_amount = excluded.limit_amount,
           updated_at = excluded.updated_at`
      ).run(validMonth, cleanLimit, updatedAt);
    } else {
      memoryBudgets.set(validMonth, {
        month_iso: validMonth,
        limit_amount: cleanLimit,
        updated_at: updatedAt
      });
    }

    return { monthIso: validMonth, limitAmount: cleanLimit };
  }

  /**
   * Fetch stored budget limit for a validated `YYYY-MM` month, or `0` if unset.
   * @param {string} validMonth
   * @returns {number}
   */
  function getMonthlyBudgetLimit(validMonth) {
    if (db) {
      const row = /** @type {{ limit_amount?: number } | undefined} */ (
        db
          .prepare('SELECT limit_amount FROM life_ledger_budgets WHERE month_iso = ? LIMIT 1')
          .get(validMonth)
      );
      return row ? round2(row.limit_amount) : 0;
    }
    const row = memoryBudgets.get(validMonth);
    return row ? round2(row.limit_amount) : 0;
  }

  /**
   * Compute monthly ledger analytics, category expense breakdown, and daily time series.
   * Defaults to the current `YYYY-MM` month when `monthIso` is omitted.
   *
   * @param {string} [monthIso]
   * @returns {LedgerMonthlySummary}
   */
  function getMonthlySummary(monthIso) {
    const resolvedMonth =
      monthIso === undefined || monthIso === null || String(monthIso).trim() === ''
        ? getCurrentMonthIso()
        : validateMonthIso(monthIso);

    const entries = queryEntries({ month: resolvedMonth, limit: null });

    let incomeCents = 0;
    let expenseCents = 0;

    /** @type {Map<string, { cents: number, count: number }>} */
    const expenseByCat = new Map();
    /** @type {Map<string, { expenseCents: number, incomeCents: number }>} */
    const dailyAcc = new Map();

    const daysCount = getDaysInMonth(resolvedMonth);
    for (let dayNum = 1; dayNum <= daysCount; dayNum += 1) {
      const dayIso = `${resolvedMonth}-${String(dayNum).padStart(2, '0')}`;
      dailyAcc.set(dayIso, { expenseCents: 0, incomeCents: 0 });
    }

    for (const entry of entries) {
      const cents = toCents(entry.amount);
      let dayBucket = dailyAcc.get(entry.dateIso);
      if (!dayBucket) {
        dayBucket = { expenseCents: 0, incomeCents: 0 };
        dailyAcc.set(entry.dateIso, dayBucket);
      }

      if (entry.type === 'income') {
        incomeCents += cents;
        dayBucket.incomeCents += cents;
      } else {
        expenseCents += cents;
        dayBucket.expenseCents += cents;
        const prev = expenseByCat.get(entry.category) || { cents: 0, count: 0 };
        prev.cents += cents;
        prev.count += 1;
        expenseByCat.set(entry.category, prev);
      }
    }

    const totalIncome = round2(incomeCents / 100);
    const totalExpense = round2(expenseCents / 100);
    const balance = round2((incomeCents - expenseCents) / 100);
    const budgetLimit = getMonthlyBudgetLimit(resolvedMonth);
    const budgetCents = toCents(budgetLimit);
    const budgetUsedPct = budgetCents > 0 ? round2((expenseCents * 100) / budgetCents) : 0;

    /** @type {LedgerCategoryBreakdown[]} */
    const byCategory = Array.from(expenseByCat.entries())
      .map(([catId, stats]) => {
        const meta = CATEGORY_BY_ID.get(catId);
        return {
          category: catId,
          label: meta ? meta.label : catId,
          color: meta ? meta.color : UNKNOWN_CATEGORY_COLOR,
          total: round2(stats.cents / 100),
          pct: expenseCents > 0 ? round2((stats.cents * 100) / expenseCents) : 0,
          count: stats.count
        };
      })
      .sort((a, b) => b.total - a.total || a.category.localeCompare(b.category));

    /** @type {LedgerDailyPoint[]} */
    const dailySeries = Array.from(dailyAcc.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, totals]) => ({
        day,
        expense: round2(totals.expenseCents / 100),
        income: round2(totals.incomeCents / 100)
      }));

    return {
      monthIso: resolvedMonth,
      totalIncome,
      totalExpense,
      balance,
      budgetLimit,
      budgetUsedPct,
      entryCount: entries.length,
      byCategory,
      dailySeries
    };
  }

  /**
   * Export ledger entries (filtered by `monthIso` when provided, or all entries when omitted)
   * as an RFC-4180 escaped CSV string with formula-injection protection.
   *
   * @param {string} [monthIso]
   * @returns {string}
   */
  function exportCsv(monthIso) {
    const filterMonth =
      monthIso === undefined || monthIso === null || String(monthIso).trim() === ''
        ? ''
        : validateMonthIso(monthIso);

    const entries = queryEntries({ month: filterMonth, limit: null });
    const lines = ['date,type,category,amount,currency,note'];

    for (const entry of entries) {
      lines.push(
        [
          escapeCsvCell(entry.dateIso),
          escapeCsvCell(entry.type),
          escapeCsvCell(entry.category, { guardFormula: true }),
          escapeCsvCell(round2(entry.amount).toFixed(2)),
          escapeCsvCell(entry.currency),
          escapeCsvCell(entry.note, { guardFormula: true })
        ].join(',')
      );
    }

    return lines.join('\n');
  }

  return {
    listEntries,
    addEntry,
    deleteEntry,
    setMonthlyBudget,
    getMonthlySummary,
    exportCsv
  };
}
