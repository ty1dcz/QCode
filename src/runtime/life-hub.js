// Layer 3 runtime module: Life Hub engine (habits, Pomodoro focus sessions, quick captures).
// Zero external npm dependencies; persists via SQLite (`dbHandle.db`) with pure in-memory fallback.
import { randomBytes } from 'node:crypto';

const MS_PER_DAY = 86_400_000;
const DAY_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const HEATMAP_SPAN_DAYS = 90; // inclusive window [today - 90 .. today] => 91 cells
const LAST_30D_DAYS = 30;
const DAILY_7D_DAYS = 7;
const RECENT_SESSIONS_LIMIT = 20;

const MAX_ID_LENGTH = 64;
const MAX_HABIT_NAME_LENGTH = 60;
const MAX_HABIT_ICON_LENGTH = 16;
const MIN_TARGET_PER_WEEK = 1;
const MAX_TARGET_PER_WEEK = 7;
const DEFAULT_HABIT_ICON = '✨';
const DEFAULT_HABIT_COLOR = '#d4845a';
const DEFAULT_TARGET_PER_WEEK = 7;

const DEFAULT_FOCUS_LABEL = '专注时段';
const MAX_FOCUS_LABEL_LENGTH = 120;
const MIN_FOCUS_DURATION_MIN = 1;
const MAX_FOCUS_DURATION_MIN = 240;
const DEFAULT_FOCUS_DURATION_MIN = 25;

const DEFAULT_CAPTURE_TAG = '灵感';
const MAX_CAPTURE_TAG_LENGTH = 32;
const MAX_CAPTURE_TEXT_LENGTH = 2000;

export const LIFE_FOCUS_MODES = Object.freeze(['focus', 'short_break', 'long_break']);
const VALID_FOCUS_MODE_SET = new Set(LIFE_FOCUS_MODES);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS life_habits (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT '✨',
  color TEXT NOT NULL DEFAULT '#d4845a',
  target_per_week INTEGER NOT NULL DEFAULT 7,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS life_habit_logs (
  habit_id TEXT NOT NULL,
  day_iso TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (habit_id, day_iso)
);

CREATE INDEX IF NOT EXISTS idx_life_habit_logs_day
  ON life_habit_logs (day_iso);

CREATE TABLE IF NOT EXISTS life_focus_sessions (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL DEFAULT '专注时段',
  mode TEXT NOT NULL DEFAULT 'focus',
  duration_min INTEGER NOT NULL,
  completed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_life_focus_sessions_completed_at
  ON life_focus_sessions (completed_at DESC);

CREATE TABLE IF NOT EXISTS life_captures (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  tag TEXT NOT NULL DEFAULT '灵感',
  done INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_life_captures_sort
  ON life_captures (pinned DESC, done ASC, updated_at DESC);
`;

/**
 * @typedef {Object} HabitHeatmapCell
 * @property {string} day - `'YYYY-MM-DD'`
 * @property {boolean} done
 * @property {number} weekday - `0..6` (0 = Sunday, 6 = Saturday)
 */

/**
 * @typedef {Object} HabitStats
 * @property {number} currentStreak
 * @property {number} longestStreak
 * @property {number} totalCheckins
 * @property {number} last30dCount
 * @property {number} last30dRate - Ratio in `0..1` rounded to 4 decimals
 * @property {boolean} checkedToday
 * @property {HabitHeatmapCell[]} heatmap90d - 91 days oldest -> newest
 */

/**
 * @typedef {Object} LifeHabit
 * @property {string} id
 * @property {string} name
 * @property {string} icon
 * @property {string} color
 * @property {number} targetPerWeek
 * @property {string} createdAt
 * @property {string[]} checkedDays - Checked `'YYYY-MM-DD'` days within the last 91 days
 * @property {HabitStats} stats
 */

/**
 * @typedef {'focus' | 'short_break' | 'long_break'} LifeFocusMode
 */

/**
 * @typedef {Object} LifeFocusSession
 * @property {string} id
 * @property {string} label
 * @property {LifeFocusMode} mode
 * @property {number} durationMin
 * @property {string} completedAt
 */

/**
 * @typedef {Object} FocusDailyBucket
 * @property {string} day - `'YYYY-MM-DD'`
 * @property {number} minutes - Focus minutes (`mode === 'focus'`)
 * @property {number} sessions - Focus session count (`mode === 'focus'`)
 */

/**
 * @typedef {Object} LifeFocusStats
 * @property {number} todayMinutes
 * @property {number} weekMinutes
 * @property {number} totalSessions
 * @property {number} focusCountToday
 * @property {FocusDailyBucket[]} daily7d - 7 days oldest -> newest
 * @property {LifeFocusSession[]} recentSessions - Up to 20 most recent sessions
 */

/**
 * @typedef {Object} LifeCapture
 * @property {string} id
 * @property {string} text
 * @property {string} tag
 * @property {boolean} done
 * @property {boolean} pinned
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {Object} OverallHeatmapCell
 * @property {string} day - `'YYYY-MM-DD'`
 * @property {number} weekday - `0..6` (0 = Sunday, 6 = Saturday)
 * @property {number} count
 * @property {number} maxCount
 * @property {0 | 1 | 2 | 3 | 4} level
 */

/**
 * @typedef {Object} LifeDashboardSummary
 * @property {string} todayIso
 * @property {LifeHabit[]} habits
 * @property {LifeFocusStats} focusStats
 * @property {LifeCapture[]} captures
 * @property {OverallHeatmapCell[]} overallHeatmap90d
 */

/**
 * Create an HTTP-compatible domain error with `statusCode` and `code`.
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
 * Format a `Date` (or timestamp/date string) as `'YYYY-MM-DD'` in the local timezone.
 * @param {Date | string | number} [date]
 * @returns {string}
 */
export function formatLocalDayIso(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) {
    throw createHttpError(400, 'Invalid date.', 'INVALID_DATE');
  }
  const year = String(d.getFullYear()).padStart(4, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Parse a strict `'YYYY-MM-DD'` string into a DST-free UTC epoch day index, or `null` if invalid.
 * Rejects impossible calendar dates such as `'2026-02-30'` or `'2026-13-01'`.
 * @param {unknown} raw
 * @returns {number | null}
 */
function parseDayIsoToIndex(raw) {
  if (typeof raw !== 'string') return null;
  const match = DAY_ISO_RE.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.floor(utcMs / MS_PER_DAY);
}

/**
 * Convert a UTC epoch day index back to `'YYYY-MM-DD'`.
 * @param {number} dayIndex
 * @returns {string}
 */
function dayIndexToIso(dayIndex) {
  const d = new Date(dayIndex * MS_PER_DAY);
  const year = String(d.getUTCFullYear()).padStart(4, '0');
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Return calendar weekday (`0..6`, Sunday = 0 .. Saturday = 6) for a UTC epoch day index.
 * @param {number} dayIndex
 * @returns {number}
 */
function dayIndexToWeekday(dayIndex) {
  return new Date(dayIndex * MS_PER_DAY).getUTCDay();
}

/**
 * Validate a required `'YYYY-MM-DD'` string and return `{ dayIso, dayIndex }`.
 * @param {unknown} raw
 * @param {string} [fieldName]
 * @returns {{ dayIso: string, dayIndex: number }}
 */
function requireValidDayIso(raw, fieldName = 'dayIso') {
  const candidate = typeof raw === 'string' ? raw.trim() : '';
  const dayIndex = parseDayIsoToIndex(candidate);
  if (dayIndex === null) {
    throw createHttpError(
      400,
      `${fieldName} must be a valid YYYY-MM-DD calendar date.`,
      'INVALID_DAY_ISO'
    );
  }
  return { dayIso: candidate, dayIndex };
}

/**
 * Resolve an optional `todayIso` argument, defaulting to `formatLocalDayIso()` when omitted or empty.
 * @param {string | null | undefined} todayIso
 * @returns {{ dayIso: string, dayIndex: number }}
 */
function resolveTodayIso(todayIso) {
  if (todayIso === undefined || todayIso === null || todayIso === '') {
    const fallback = formatLocalDayIso();
    return {
      dayIso: fallback,
      dayIndex: /** @type {number} */ (parseDayIsoToIndex(fallback))
    };
  }
  return requireValidDayIso(todayIso, 'todayIso');
}

/**
 * Convert a stored `completedAt` ISO timestamp (or `'YYYY-MM-DD'`) into a local `'YYYY-MM-DD'` string.
 * @param {unknown} raw
 * @returns {string | null}
 */
function completedAtToLocalDayIso(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (parseDayIsoToIndex(trimmed) !== null) {
    return trimmed;
  }
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return null;
  return formatLocalDayIso(d);
}

/**
 * Validate an optional custom entity ID string.
 * @param {unknown} rawId
 * @param {string} label
 * @param {string} code
 * @returns {string}
 */
function normalizeOptionalId(rawId, label, code) {
  if (rawId === undefined || rawId === null) return '';
  if (typeof rawId !== 'string') {
    throw createHttpError(400, `${label} must be a string.`, code);
  }
  const trimmed = rawId.trim();
  if (!trimmed) return '';
  if (trimmed.length > MAX_ID_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    throw createHttpError(400, `Invalid ${label}.`, code);
  }
  return trimmed;
}

/**
 * Sanitize a habit icon string, falling back to the default sparkle icon.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeHabitIcon(raw) {
  if (typeof raw !== 'string') return DEFAULT_HABIT_ICON;
  const cleaned = raw.replace(CONTROL_CHAR_RE, '').trim();
  if (!cleaned) return DEFAULT_HABIT_ICON;
  return cleaned.slice(0, MAX_HABIT_ICON_LENGTH);
}

/**
 * Validate a hex color (`#RGB` or `#RRGGBB`) or return the safe default color.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeHabitColor(raw) {
  if (typeof raw !== 'string') return DEFAULT_HABIT_COLOR;
  const trimmed = raw.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return DEFAULT_HABIT_COLOR;
  return trimmed.toLowerCase();
}

/**
 * Clamp `targetPerWeek` into `[1, 7]`, falling back to `7` when non-finite.
 * @param {unknown} raw
 * @returns {number}
 */
function normalizeTargetPerWeek(raw) {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') {
    return DEFAULT_TARGET_PER_WEEK;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) return DEFAULT_TARGET_PER_WEEK;
  return Math.min(MAX_TARGET_PER_WEEK, Math.max(MIN_TARGET_PER_WEEK, Math.round(num)));
}

/**
 * Normalize an optional focus session label.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeFocusLabel(raw) {
  if (typeof raw !== 'string') return DEFAULT_FOCUS_LABEL;
  const cleaned = raw.replace(CONTROL_CHAR_RE, ' ').trim();
  if (!cleaned) return DEFAULT_FOCUS_LABEL;
  return cleaned.slice(0, MAX_FOCUS_LABEL_LENGTH);
}

/**
 * Normalize an optional capture tag string.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeCaptureTag(raw) {
  if (typeof raw !== 'string') return DEFAULT_CAPTURE_TAG;
  const cleaned = raw.replace(CONTROL_CHAR_RE, ' ').trim();
  if (!cleaned) return DEFAULT_CAPTURE_TAG;
  return cleaned.slice(0, MAX_CAPTURE_TAG_LENGTH);
}

/**
 * Compute habit streaks, 30-day completion metrics, and a 91-day heatmap ending at `todayIso`.
 *
 * - `currentStreak`: consecutive checked days ending at `todayIso`, or ending at yesterday if
 *   `todayIso` is not checked yet (prevents streaks from looking broken before today's check-in).
 * - `longestStreak`: longest consecutive run across all checked days.
 * - `heatmap90d`: 91 entries (`todayIso - 90` .. `todayIso`, oldest -> newest).
 *
 * @param {Iterable<string> | null | undefined} checkedDaysIterable
 * @param {string} [todayIso]
 * @returns {HabitStats}
 */
export function computeHabitStats(checkedDaysIterable, todayIso = formatLocalDayIso()) {
  const { dayIndex: todayIndex } = resolveTodayIso(todayIso);

  /** @type {Set<number>} */
  const dayIndices = new Set();
  if (checkedDaysIterable && typeof checkedDaysIterable[Symbol.iterator] === 'function') {
    for (const rawDay of checkedDaysIterable) {
      const idx = parseDayIsoToIndex(typeof rawDay === 'string' ? rawDay.trim() : '');
      if (idx !== null) {
        dayIndices.add(idx);
      }
    }
  }

  const totalCheckins = dayIndices.size;
  const checkedToday = dayIndices.has(todayIndex);

  let currentStreak = 0;
  let streakCursor = checkedToday
    ? todayIndex
    : dayIndices.has(todayIndex - 1)
      ? todayIndex - 1
      : null;

  if (streakCursor !== null) {
    while (dayIndices.has(streakCursor)) {
      currentStreak += 1;
      streakCursor -= 1;
    }
  }

  let longestStreak = 0;
  if (totalCheckins > 0) {
    const sorted = [...dayIndices].sort((a, b) => a - b);
    let run = 0;
    let prev = null;
    for (const idx of sorted) {
      if (prev !== null && idx === prev + 1) {
        run += 1;
      } else {
        run = 1;
      }
      if (run > longestStreak) longestStreak = run;
      prev = idx;
    }
  }

  const start30dIndex = todayIndex - (LAST_30D_DAYS - 1);
  let last30dCount = 0;
  for (let idx = start30dIndex; idx <= todayIndex; idx += 1) {
    if (dayIndices.has(idx)) {
      last30dCount += 1;
    }
  }
  const last30dRate = Number((last30dCount / LAST_30D_DAYS).toFixed(4));

  /** @type {HabitHeatmapCell[]} */
  const heatmap90d = [];
  const start90dIndex = todayIndex - HEATMAP_SPAN_DAYS;
  for (let idx = start90dIndex; idx <= todayIndex; idx += 1) {
    heatmap90d.push({
      day: dayIndexToIso(idx),
      done: dayIndices.has(idx),
      weekday: dayIndexToWeekday(idx)
    });
  }

  return {
    currentStreak,
    longestStreak,
    totalCheckins,
    last30dCount,
    last30dRate,
    checkedToday,
    heatmap90d
  };
}

/**
 * Compute an intensity level (`0..4`) from daily habit check-in count vs total habit count.
 * @param {number} count
 * @param {number} maxCount
 * @returns {0 | 1 | 2 | 3 | 4}
 */
function computeHeatmapLevel(count, maxCount) {
  if (count <= 0 || maxCount <= 0) return 0;
  const scaled = Math.ceil((count / maxCount) * 4);
  if (scaled <= 1) return 1;
  if (scaled === 2) return 2;
  if (scaled === 3) return 3;
  return 4;
}

/**
 * Create a Life Hub service backed by SQLite (`dbHandle.db`) or an in-memory fallback store.
 * @param {{ dbHandle?: { db?: import('node:sqlite').DatabaseSync } | null }} [options]
 */
export function createLifeHub({ dbHandle = null } = {}) {
  const db =
    dbHandle?.db &&
    typeof dbHandle.db.exec === 'function' &&
    typeof dbHandle.db.prepare === 'function'
      ? dbHandle.db
      : null;

  /** @type {Map<string, { id: string, name: string, icon: string, color: string, targetPerWeek: number, createdAt: string }>} */
  const memoryHabits = new Map();
  /** @type {Map<string, Set<string>>} */
  const memoryHabitLogs = new Map();
  /** @type {LifeFocusSession[]} */
  const memoryFocusSessions = [];
  /** @type {Map<string, LifeCapture>} */
  const memoryCaptures = new Map();

  let lastTimestampMs = 0;

  if (db) {
    db.exec(SCHEMA_SQL);
  }

  /**
   * Generate a monotonically increasing ISO-8601 UTC timestamp so same-millisecond updates
   * preserve deterministic recency ordering in both SQLite and in-memory stores.
   * @returns {string}
   */
  function nextIsoTimestamp() {
    const nowMs = Date.now();
    lastTimestampMs = nowMs > lastTimestampMs ? nowMs : lastTimestampMs + 1;
    return new Date(lastTimestampMs).toISOString();
  }

  /**
   * Generate a unique prefixed hex ID (`<prefix>_<8-hex>`).
   * @param {string} prefix
   * @param {(candidate: string) => boolean} existsFn
   * @returns {string}
   */
  function generatePrefixedId(prefix, existsFn) {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = `${prefix}_${randomBytes(4).toString('hex')}`;
      if (!existsFn(candidate)) return candidate;
    }
    return `${prefix}_${randomBytes(6).toString('hex')}`;
  }

  /**
   * Read raw habit row by ID (without stats).
   * @param {string} id
   * @returns {{ id: string, name: string, icon: string, color: string, targetPerWeek: number, createdAt: string } | null}
   */
  function getRawHabit(id) {
    if (!id) return null;
    if (db) {
      const row = db
        .prepare(
          `SELECT id, name, icon, color, target_per_week, created_at
           FROM life_habits
           WHERE id = ?`
        )
        .get(id);
      if (!row) return null;
      return {
        id: String(row.id),
        name: String(row.name),
        icon: String(row.icon || DEFAULT_HABIT_ICON),
        color: String(row.color || DEFAULT_HABIT_COLOR),
        targetPerWeek: normalizeTargetPerWeek(row.target_per_week),
        createdAt: String(row.created_at)
      };
    }
    const found = memoryHabits.get(id);
    return found ? { ...found } : null;
  }

  /**
   * Read all logged `'YYYY-MM-DD'` dates for a single habit.
   * @param {string} habitId
   * @returns {string[]}
   */
  function getHabitLogDays(habitId) {
    if (db) {
      return db
        .prepare('SELECT day_iso FROM life_habit_logs WHERE habit_id = ? ORDER BY day_iso ASC')
        .all(habitId)
        .map((row) => String(row.day_iso));
    }
    const set = memoryHabitLogs.get(habitId);
    return set ? [...set].sort() : [];
  }

  /**
   * Hydrate a raw habit record with `stats` and last-91-days `checkedDays`.
   * @param {{ id: string, name: string, icon: string, color: string, targetPerWeek: number, createdAt: string }} rawHabit
   * @param {Iterable<string>} allLoggedDays
   * @param {string} resolvedTodayIso
   * @returns {LifeHabit}
   */
  function hydrateHabit(rawHabit, allLoggedDays, resolvedTodayIso) {
    const stats = computeHabitStats(allLoggedDays, resolvedTodayIso);
    const checkedDays = stats.heatmap90d.filter((cell) => cell.done).map((cell) => cell.day);
    return {
      id: rawHabit.id,
      name: rawHabit.name,
      icon: rawHabit.icon,
      color: rawHabit.color,
      targetPerWeek: rawHabit.targetPerWeek,
      createdAt: rawHabit.createdAt,
      checkedDays,
      stats
    };
  }

  /**
   * List all habits with computed streak/rate/heatmap stats and checked days (last 91 days).
   * @param {string} [todayIso]
   * @returns {LifeHabit[]}
   */
  function listHabits(todayIso) {
    const { dayIso: resolvedTodayIso } = resolveTodayIso(todayIso);

    if (db) {
      const habitRows = db
        .prepare(
          `SELECT id, name, icon, color, target_per_week, created_at
           FROM life_habits
           ORDER BY created_at ASC, id ASC`
        )
        .all();

      /** @type {Map<string, string[]>} */
      const logsByHabit = new Map();
      const logRows = db
        .prepare('SELECT habit_id, day_iso FROM life_habit_logs ORDER BY day_iso ASC')
        .all();
      for (const row of logRows) {
        const hid = String(row.habit_id);
        let list = logsByHabit.get(hid);
        if (!list) {
          list = [];
          logsByHabit.set(hid, list);
        }
        list.push(String(row.day_iso));
      }

      return habitRows.map((row) =>
        hydrateHabit(
          {
            id: String(row.id),
            name: String(row.name),
            icon: String(row.icon || DEFAULT_HABIT_ICON),
            color: String(row.color || DEFAULT_HABIT_COLOR),
            targetPerWeek: normalizeTargetPerWeek(row.target_per_week),
            createdAt: String(row.created_at)
          },
          logsByHabit.get(String(row.id)) || [],
          resolvedTodayIso
        )
      );
    }

    const sortedHabits = [...memoryHabits.values()].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
    );
    return sortedHabits.map((raw) =>
      hydrateHabit(raw, memoryHabitLogs.get(raw.id) || [], resolvedTodayIso)
    );
  }

  /**
   * Create or update a habit.
   * Validates `name` (1..60 chars), clamps `targetPerWeek` to `1..7`, validates hex `color`
   * (falling back to `#d4845a`), and generates `hab_<8-hex>` when `id` is omitted.
   * @param {{
   *   id?: string,
   *   name: string,
   *   icon?: string,
   *   color?: string,
   *   targetPerWeek?: number
   * }} [input]
   * @returns {LifeHabit}
   */
  function saveHabit(input = /** @type {any} */ ({})) {
    const payload = input && typeof input === 'object' ? input : {};
    const requestedId = normalizeOptionalId(payload.id, 'habit id', 'INVALID_HABIT_ID');
    const existing = requestedId ? getRawHabit(requestedId) : null;

    const normalizedName = typeof payload.name === 'string' ? payload.name.trim() : '';
    if (!normalizedName || normalizedName.length > MAX_HABIT_NAME_LENGTH) {
      throw createHttpError(
        400,
        `Habit name must be between 1 and ${MAX_HABIT_NAME_LENGTH} characters.`,
        'INVALID_HABIT_NAME'
      );
    }

    const icon =
      payload.icon !== undefined
        ? normalizeHabitIcon(payload.icon)
        : existing
          ? existing.icon
          : DEFAULT_HABIT_ICON;

    const color =
      payload.color !== undefined
        ? normalizeHabitColor(payload.color)
        : existing
          ? existing.color
          : DEFAULT_HABIT_COLOR;

    const rawTarget =
      payload.targetPerWeek !== undefined
        ? payload.targetPerWeek
        : /** @type {any} */ (payload).target_per_week;
    const targetPerWeek =
      rawTarget !== undefined
        ? normalizeTargetPerWeek(rawTarget)
        : existing
          ? existing.targetPerWeek
          : DEFAULT_TARGET_PER_WEEK;

    const targetId =
      requestedId || generatePrefixedId('hab', (candidate) => getRawHabit(candidate) !== null);
    const createdAt = existing ? existing.createdAt : nextIsoTimestamp();

    if (db) {
      db.prepare(
        `INSERT INTO life_habits (id, name, icon, color, target_per_week, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           icon = excluded.icon,
           color = excluded.color,
           target_per_week = excluded.target_per_week`
      ).run(targetId, normalizedName, icon, color, targetPerWeek, createdAt);
    } else {
      memoryHabits.set(targetId, {
        id: targetId,
        name: normalizedName,
        icon,
        color,
        targetPerWeek,
        createdAt
      });
    }

    const saved = /** @type {NonNullable<ReturnType<typeof getRawHabit>>} */ (getRawHabit(targetId));
    const resolvedTodayIso = formatLocalDayIso();
    return hydrateHabit(saved, getHabitLogDays(targetId), resolvedTodayIso);
  }

  /**
   * Delete a habit and all of its check-in logs.
   * @param {string} id
   * @returns {{ ok: true, deleted: boolean, id: string }}
   */
  function deleteHabit(id) {
    const targetId = id === undefined || id === null ? '' : String(id).trim();
    if (!targetId) {
      return { ok: true, deleted: false, id: '' };
    }

    if (db) {
      db.prepare('DELETE FROM life_habit_logs WHERE habit_id = ?').run(targetId);
      const result = db.prepare('DELETE FROM life_habits WHERE id = ?').run(targetId);
      return { ok: true, deleted: Number(result?.changes || 0) > 0, id: targetId };
    }

    memoryHabitLogs.delete(targetId);
    const deleted = memoryHabits.delete(targetId);
    return { ok: true, deleted, id: targetId };
  }

  /**
   * Toggle a habit check-in log on/off for a given `'YYYY-MM-DD'` calendar day.
   * Throws 400 for malformed `dayIso` and 404 if the habit does not exist.
   * @param {string} habitId
   * @param {string} [dayIso]
   * @returns {{ habit: LifeHabit, checked: boolean, dayIso: string }}
   */
  function toggleHabitCheckin(habitId, dayIso = formatLocalDayIso()) {
    const { dayIso: validDayIso } = requireValidDayIso(dayIso, 'dayIso');
    const targetId = typeof habitId === 'string' ? habitId.trim() : '';
    const existing = targetId ? getRawHabit(targetId) : null;
    if (!existing) {
      throw createHttpError(404, `Habit "${targetId}" not found.`, 'HABIT_NOT_FOUND');
    }

    let checked = false;
    if (db) {
      const existingLog = db
        .prepare('SELECT 1 FROM life_habit_logs WHERE habit_id = ? AND day_iso = ?')
        .get(targetId, validDayIso);
      if (existingLog) {
        db.prepare('DELETE FROM life_habit_logs WHERE habit_id = ? AND day_iso = ?').run(
          targetId,
          validDayIso
        );
        checked = false;
      } else {
        db.prepare(
          'INSERT INTO life_habit_logs (habit_id, day_iso, created_at) VALUES (?, ?, ?)'
        ).run(targetId, validDayIso, nextIsoTimestamp());
        checked = true;
      }
    } else {
      let set = memoryHabitLogs.get(targetId);
      if (!set) {
        set = new Set();
        memoryHabitLogs.set(targetId, set);
      }
      if (set.has(validDayIso)) {
        set.delete(validDayIso);
        checked = false;
      } else {
        set.add(validDayIso);
        checked = true;
      }
    }

    const resolvedTodayIso = formatLocalDayIso();
    const habit = hydrateHabit(existing, getHabitLogDays(targetId), resolvedTodayIso);
    return { habit, checked, dayIso: validDayIso };
  }

  /**
   * Format a raw focus session row into a `LifeFocusSession`.
   * @param {Record<string, any>} row
   * @returns {LifeFocusSession}
   */
  function formatFocusSessionRow(row) {
    return {
      id: String(row.id),
      label: String(row.label || DEFAULT_FOCUS_LABEL),
      mode: /** @type {LifeFocusMode} */ (String(row.mode || 'focus')),
      durationMin: Number(row.duration_min ?? row.durationMin ?? 0),
      completedAt: String(row.completed_at ?? row.completedAt ?? '')
    };
  }

  /**
   * Check whether a focus session ID already exists.
   * @param {string} id
   * @returns {boolean}
   */
  function focusSessionExists(id) {
    if (db) {
      return Boolean(db.prepare('SELECT 1 FROM life_focus_sessions WHERE id = ?').get(id));
    }
    return memoryFocusSessions.some((s) => s.id === id);
  }

  /**
   * Compute Pomodoro / focus statistics anchored at `todayIso`.
   * Focus minutes (`todayMinutes`, `weekMinutes`, `daily7d`) and `focusCountToday` aggregate
   * `mode === 'focus'` sessions; `totalSessions` and `recentSessions` cover all logged sessions.
   * @param {string} [todayIso]
   * @returns {LifeFocusStats}
   */
  function getFocusStats(todayIso) {
    const { dayIso: resolvedTodayIso, dayIndex: todayIndex } = resolveTodayIso(todayIso);

    /** @type {LifeFocusSession[]} */
    const allSessions = db
      ? db
          .prepare(
            `SELECT id, label, mode, duration_min, completed_at
             FROM life_focus_sessions
             ORDER BY completed_at DESC, rowid DESC`
          )
          .all()
          .map(formatFocusSessionRow)
      : [...memoryFocusSessions].sort((a, b) => b.completedAt.localeCompare(a.completedAt));

    const start7dIndex = todayIndex - (DAILY_7D_DAYS - 1);
    /** @type {FocusDailyBucket[]} */
    const daily7d = [];
    /** @type {Map<string, FocusDailyBucket>} */
    const dailyMap = new Map();
    for (let idx = start7dIndex; idx <= todayIndex; idx += 1) {
      const day = dayIndexToIso(idx);
      const bucket = { day, minutes: 0, sessions: 0 };
      daily7d.push(bucket);
      dailyMap.set(day, bucket);
    }

    for (const session of allSessions) {
      if (session.mode !== 'focus') continue;
      const localDay = completedAtToLocalDayIso(session.completedAt);
      if (!localDay) continue;
      const bucket = dailyMap.get(localDay);
      if (bucket) {
        bucket.minutes += session.durationMin;
        bucket.sessions += 1;
      }
    }

    const todayBucket = dailyMap.get(resolvedTodayIso);
    const todayMinutes = todayBucket ? todayBucket.minutes : 0;
    const focusCountToday = todayBucket ? todayBucket.sessions : 0;
    const weekMinutes = daily7d.reduce((sum, item) => sum + item.minutes, 0);

    return {
      todayMinutes,
      weekMinutes,
      totalSessions: allSessions.length,
      focusCountToday,
      daily7d,
      recentSessions: allSessions.slice(0, RECENT_SESSIONS_LIMIT).map((s) => ({ ...s }))
    };
  }

  /**
   * Record a completed focus or break session and return `{ session, focusStats }`.
   * Validates `durationMin` (integer `1..240`) and `mode` (`'focus' | 'short_break' | 'long_break'`).
   * @param {{
   *   label?: string,
   *   mode?: LifeFocusMode,
   *   durationMin?: number,
   *   completedAt?: string
   * }} [input]
   * @returns {{ session: LifeFocusSession, focusStats: LifeFocusStats }}
   */
  function logFocusSession(input = {}) {
    const payload = input && typeof input === 'object' ? input : {};
    const label = normalizeFocusLabel(payload.label);

    const rawMode = payload.mode === undefined ? 'focus' : payload.mode;
    const normalizedMode = typeof rawMode === 'string' ? rawMode.trim() : '';
    if (!VALID_FOCUS_MODE_SET.has(/** @type {LifeFocusMode} */ (normalizedMode))) {
      throw createHttpError(
        400,
        `Invalid focus mode "${String(rawMode)}". Must be one of: ${LIFE_FOCUS_MODES.join(', ')}.`,
        'INVALID_FOCUS_MODE'
      );
    }

    const rawDuration =
      payload.durationMin !== undefined
        ? payload.durationMin
        : /** @type {any} */ (payload).duration_min !== undefined
          ? /** @type {any} */ (payload).duration_min
          : DEFAULT_FOCUS_DURATION_MIN;

    if (
      rawDuration === null ||
      rawDuration === '' ||
      typeof rawDuration === 'boolean' ||
      typeof rawDuration === 'object'
    ) {
      throw createHttpError(
        400,
        `durationMin must be an integer between ${MIN_FOCUS_DURATION_MIN} and ${MAX_FOCUS_DURATION_MIN}.`,
        'INVALID_DURATION_MIN'
      );
    }
    const parsedDuration = typeof rawDuration === 'number' ? rawDuration : Number(rawDuration);
    if (
      !Number.isInteger(parsedDuration) ||
      parsedDuration < MIN_FOCUS_DURATION_MIN ||
      parsedDuration > MAX_FOCUS_DURATION_MIN
    ) {
      throw createHttpError(
        400,
        `durationMin must be an integer between ${MIN_FOCUS_DURATION_MIN} and ${MAX_FOCUS_DURATION_MIN}.`,
        'INVALID_DURATION_MIN'
      );
    }

    let completedAt;
    if (payload.completedAt !== undefined && payload.completedAt !== null && payload.completedAt !== '') {
      const parsedDate = new Date(payload.completedAt);
      if (Number.isNaN(parsedDate.getTime())) {
        throw createHttpError(400, 'completedAt must be a valid ISO timestamp.', 'INVALID_COMPLETED_AT');
      }
      completedAt = parsedDate.toISOString();
    } else {
      completedAt = nextIsoTimestamp();
    }

    const id = generatePrefixedId('foc', focusSessionExists);
    /** @type {LifeFocusSession} */
    const session = {
      id,
      label,
      mode: /** @type {LifeFocusMode} */ (normalizedMode),
      durationMin: parsedDuration,
      completedAt
    };

    if (db) {
      db.prepare(
        `INSERT INTO life_focus_sessions (id, label, mode, duration_min, completed_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(session.id, session.label, session.mode, session.durationMin, session.completedAt);
    } else {
      memoryFocusSessions.push(session);
    }

    return {
      session: { ...session },
      focusStats: getFocusStats()
    };
  }

  /**
   * Format a raw capture DB row or in-memory object into a `LifeCapture`.
   * @param {Record<string, any>} row
   * @returns {LifeCapture}
   */
  function formatCaptureRow(row) {
    return {
      id: String(row.id),
      text: String(row.text),
      tag: String(row.tag || DEFAULT_CAPTURE_TAG),
      done: Boolean(row.done),
      pinned: Boolean(row.pinned),
      createdAt: String(row.created_at ?? row.createdAt ?? ''),
      updatedAt: String(row.updated_at ?? row.updatedAt ?? '')
    };
  }

  /**
   * Retrieve a single capture by ID, or `null` if not found.
   * @param {string} id
   * @returns {LifeCapture | null}
   */
  function getRawCapture(id) {
    if (!id) return null;
    if (db) {
      const row = db
        .prepare(
          `SELECT id, text, tag, done, pinned, created_at, updated_at
           FROM life_captures
           WHERE id = ?`
        )
        .get(id);
      return row ? formatCaptureRow(row) : null;
    }
    const found = memoryCaptures.get(id);
    return found ? { ...found } : null;
  }

  /**
   * List quick captures sorted by `pinned DESC, done ASC, updated_at DESC`.
   * @param {{ includeDone?: boolean }} [options]
   * @returns {LifeCapture[]}
   */
  function listCaptures({ includeDone = true } = {}) {
    if (db) {
      const sql = includeDone
        ? `SELECT id, text, tag, done, pinned, created_at, updated_at
           FROM life_captures
           ORDER BY pinned DESC, done ASC, updated_at DESC, rowid DESC`
        : `SELECT id, text, tag, done, pinned, created_at, updated_at
           FROM life_captures
           WHERE done = 0
           ORDER BY pinned DESC, done ASC, updated_at DESC, rowid DESC`;
      return db.prepare(sql).all().map(formatCaptureRow);
    }

    const items = [...memoryCaptures.values()]
      .filter((item) => includeDone || !item.done)
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        if (a.done !== b.done) return a.done ? 1 : -1;
        return b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt);
      });
    return items.map((item) => ({ ...item }));
  }

  /**
   * Create or update a quick capture (`cap_<8-hex>`).
   * Validates `text` (1..2000 chars); preserves unspecified fields when updating an existing ID.
   * @param {{
   *   id?: string,
   *   text?: string,
   *   tag?: string,
   *   done?: boolean,
   *   pinned?: boolean
   * }} [input]
   * @returns {LifeCapture}
   */
  function saveCapture(input = {}) {
    const payload = input && typeof input === 'object' ? input : {};
    const requestedId = normalizeOptionalId(payload.id, 'capture id', 'INVALID_CAPTURE_ID');
    const existing = requestedId ? getRawCapture(requestedId) : null;

    let normalizedText;
    if (payload.text !== undefined) {
      normalizedText = typeof payload.text === 'string' ? payload.text.trim() : '';
      if (!normalizedText || normalizedText.length > MAX_CAPTURE_TEXT_LENGTH) {
        throw createHttpError(
          400,
          `Capture text must be between 1 and ${MAX_CAPTURE_TEXT_LENGTH} characters.`,
          'INVALID_CAPTURE_TEXT'
        );
      }
    } else if (existing) {
      normalizedText = existing.text;
    } else {
      throw createHttpError(
        400,
        `Capture text must be between 1 and ${MAX_CAPTURE_TEXT_LENGTH} characters.`,
        'INVALID_CAPTURE_TEXT'
      );
    }

    const tag =
      payload.tag !== undefined
        ? normalizeCaptureTag(payload.tag)
        : existing
          ? existing.tag
          : DEFAULT_CAPTURE_TAG;
    const done = payload.done !== undefined ? Boolean(payload.done) : existing ? existing.done : false;
    const pinned =
      payload.pinned !== undefined ? Boolean(payload.pinned) : existing ? existing.pinned : false;

    const targetId =
      requestedId || generatePrefixedId('cap', (candidate) => getRawCapture(candidate) !== null);
    const now = nextIsoTimestamp();
    const createdAt = existing ? existing.createdAt : now;
    const updatedAt = now;

    if (db) {
      db.prepare(
        `INSERT INTO life_captures (id, text, tag, done, pinned, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           text = excluded.text,
           tag = excluded.tag,
           done = excluded.done,
           pinned = excluded.pinned,
           updated_at = excluded.updated_at`
      ).run(targetId, normalizedText, tag, done ? 1 : 0, pinned ? 1 : 0, createdAt, updatedAt);
    } else {
      memoryCaptures.set(targetId, {
        id: targetId,
        text: normalizedText,
        tag,
        done,
        pinned,
        createdAt,
        updatedAt
      });
    }

    return /** @type {LifeCapture} */ (getRawCapture(targetId));
  }

  /**
   * Delete a quick capture by ID.
   * @param {string} id
   * @returns {{ ok: true, deleted: boolean, id: string }}
   */
  function deleteCapture(id) {
    const targetId = id === undefined || id === null ? '' : String(id).trim();
    if (!targetId) {
      return { ok: true, deleted: false, id: '' };
    }

    if (db) {
      const result = db.prepare('DELETE FROM life_captures WHERE id = ?').run(targetId);
      return { ok: true, deleted: Number(result?.changes || 0) > 0, id: targetId };
    }

    const deleted = memoryCaptures.delete(targetId);
    return { ok: true, deleted, id: targetId };
  }

  /**
   * Build the unified Life Hub dashboard summary including aggregated 91-day habit heatmap.
   * @param {string} [todayIso]
   * @returns {LifeDashboardSummary}
   */
  function getDashboardSummary(todayIso) {
    const { dayIso: resolvedTodayIso, dayIndex: todayIndex } = resolveTodayIso(todayIso);
    const habits = listHabits(resolvedTodayIso);
    const focusStats = getFocusStats(resolvedTodayIso);
    const captures = listCaptures({ includeDone: true });

    const maxCount = habits.length;
    const start90dIndex = todayIndex - HEATMAP_SPAN_DAYS;
    /** @type {OverallHeatmapCell[]} */
    const overallHeatmap90d = [];

    for (let offset = 0; offset <= HEATMAP_SPAN_DAYS; offset += 1) {
      const idx = start90dIndex + offset;
      let count = 0;
      for (const habit of habits) {
        if (habit.stats.heatmap90d[offset]?.done) {
          count += 1;
        }
      }
      overallHeatmap90d.push({
        day: dayIndexToIso(idx),
        weekday: dayIndexToWeekday(idx),
        count,
        maxCount,
        level: computeHeatmapLevel(count, maxCount)
      });
    }

    return {
      todayIso: resolvedTodayIso,
      habits,
      focusStats,
      captures,
      overallHeatmap90d
    };
  }

  return {
    listHabits,
    saveHabit,
    deleteHabit,
    toggleHabitCheckin,
    logFocusSession,
    getFocusStats,
    listCaptures,
    saveCapture,
    deleteCapture,
    getDashboardSummary
  };
}
