// Session Todo checklist + Plan Mode submit/approve/reject manager.
// Zero external dependencies; uses SQLite via `node:sqlite` handle with pure in-memory fallback.
import { randomUUID } from 'node:crypto';

export const SESSION_WORK_MODES = Object.freeze(['build', 'plan']);
const TODO_STATUSES = Object.freeze(['pending', 'in_progress', 'completed', 'failed']);
const VALID_TODO_STATUS_SET = new Set(TODO_STATUSES);
const PLAN_STEP_STATUSES = Object.freeze(['pending', 'in_progress', 'completed']);
const VALID_PLAN_STEP_STATUS_SET = new Set(PLAN_STEP_STATUSES);
const PLAN_CHECKBOX_MAP = Object.freeze({
  pending: '[ ]',
  in_progress: '[~]',
  completed: '[x]',
  failed: '[!]'
});
const MAX_TODO_ITEMS = 50;
const MAX_TODO_TITLE_CHARS = 500;
const MAX_PLAN_EXPLANATION_CHARS = 2_000;
const MAX_PLAN_TITLE_CHARS = 200;
const MAX_PLAN_CONTENT_CHARS = 100_000;
const WORK_MODE_META_PREFIX = 'session_work_mode:';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_todos (
  session_id TEXT PRIMARY KEY,
  items_json TEXT NOT NULL DEFAULT '[]',
  explanation TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_plans (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_session_plans_session ON session_plans (session_id, created_at DESC);
`;

/**
 * Normalize a session work mode string into `'build'` or `'plan'`.
 * @param {any} raw
 * @param {'build' | 'plan'} [fallback='build']
 * @returns {'build' | 'plan'}
 */
export function normalizeWorkMode(raw, fallback = 'build') {
  const safeFallback = fallback === 'plan' ? 'plan' : 'build';
  if (typeof raw !== 'string') return safeFallback;
  const candidate = raw.trim().toLowerCase();
  if (candidate === 'build' || candidate === 'plan') return candidate;
  return safeFallback;
}

/**
 * Unwrap a `DatabaseSync` instance from either `{ db }` or a raw handle; returns `null` when absent.
 * @param {any} dbHandle
 * @returns {import('node:sqlite').DatabaseSync | null}
 */
function resolveOptionalDb(dbHandle) {
  const candidate = dbHandle?.db ?? (
    dbHandle && typeof dbHandle.prepare === 'function' && typeof dbHandle.exec === 'function'
      ? dbHandle
      : null
  );
  if (!candidate || typeof candidate.prepare !== 'function' || typeof candidate.exec !== 'function') {
    return null;
  }
  return candidate;
}

/**
 * Check whether the `meta` key/value table exists on `db`.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {boolean}
 */
function checkHasMetaTable(db) {
  try {
    const row = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
      .get();
    return Boolean(row);
  } catch {
    return false;
  }
}

/**
 * Require a non-empty trimmed session ID string.
 * @param {any} sessionId
 * @returns {string}
 */
function requireSessionId(sessionId) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid) {
    throw new Error('sessionId is required.');
  }
  return sid;
}

/**
 * Ensure older `session_todos` tables have the nullable `explanation` column.
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {boolean}
 */
function ensureTodoExplanationColumn(db) {
  try {
    const columns = db.prepare('PRAGMA table_info(session_todos)').all();
    if (columns.some((col) => col.name === 'explanation')) {
      return true;
    }
    db.exec('ALTER TABLE session_todos ADD COLUMN explanation TEXT');
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalize an optional plan/todo explanation string.
 * @param {any} raw
 * @returns {string | null}
 */
function normalizeExplanation(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new Error('explanation must be a string.');
  }
  const trimmed = raw.trim().slice(0, MAX_PLAN_EXPLANATION_CHARS);
  return trimmed || null;
}

/**
 * Attach a non-enumerable `explanation` property to a todo array when present
 * so array semantics, `JSON.stringify`, and deep equality stay intact.
 * @template T
 * @param {T[]} items
 * @param {string | null | undefined} explanation
 * @returns {T[] & { explanation?: string }}
 */
function attachExplanation(items, explanation) {
  if (typeof explanation === 'string' && explanation) {
    Object.defineProperty(items, 'explanation', {
      value: explanation,
      enumerable: false,
      configurable: true
    });
  }
  return items;
}

/**
 * Validate Codex-style `update_plan` step entries.
 * Enforces non-empty steps, valid statuses (`pending | in_progress | completed`),
 * max length (`MAX_TODO_ITEMS`), and at most one `in_progress` step.
 * @param {any} plan
 * @returns {Array<{ step: string, status: 'pending' | 'in_progress' | 'completed' }>}
 */
function normalizePlanSteps(plan) {
  if (!Array.isArray(plan)) {
    const err = new Error('plan must be an array.');
    err.code = 'INVALID_PLAN';
    throw err;
  }
  if (plan.length > MAX_TODO_ITEMS) {
    const err = new Error(`Plan cannot exceed ${MAX_TODO_ITEMS} steps (got ${plan.length}).`);
    err.code = 'INVALID_PLAN';
    throw err;
  }

  let inProgressCount = 0;
  const normalized = plan.map((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      const err = new Error(`Plan step #${idx + 1} must be an object.`);
      err.code = 'INVALID_PLAN';
      throw err;
    }
    const step = typeof entry.step === 'string' ? entry.step.trim().slice(0, MAX_TODO_TITLE_CHARS) : '';
    if (!step) {
      const err = new Error(`Plan step #${idx + 1}: step must be a non-empty string.`);
      err.code = 'INVALID_PLAN';
      throw err;
    }
    const rawStatus = typeof entry.status === 'string' ? entry.status.trim().toLowerCase() : '';
    if (!VALID_PLAN_STEP_STATUS_SET.has(rawStatus)) {
      const err = new Error(
        `Plan step #${idx + 1}: invalid status "${entry.status}". Expected one of: ${PLAN_STEP_STATUSES.join(', ')}.`
      );
      err.code = 'INVALID_PLAN';
      throw err;
    }
    if (rawStatus === 'in_progress') {
      inProgressCount += 1;
    }
    return { step, status: /** @type {'pending' | 'in_progress' | 'completed'} */ (rawStatus) };
  });

  if (inProgressCount > 1) {
    const err = new Error(`At most one plan step can be "in_progress" at a time (found ${inProgressCount}).`);
    err.code = 'MULTIPLE_IN_PROGRESS';
    throw err;
  }

  return normalized;
}

/**
 * Format a plan/todo checklist and optional explanation as Markdown.
 * Accepts items using `step`, `title`, `content`, or `text`.
 * @param {Array<{ step?: string, title?: string, content?: string, text?: string, status?: string }>} todos
 * @param {string | null | undefined} [explanation]
 * @returns {string}
 */
export function formatPlanMarkdown(todos, explanation) {
  const rawExplanation = explanation === undefined ? todos?.explanation : explanation;
  const cleanExplanation = typeof rawExplanation === 'string' ? rawExplanation.trim() : '';
  const lines = [];
  if (cleanExplanation) {
    lines.push(cleanExplanation);
  }

  const list = Array.isArray(todos) ? todos : [];
  const stepLines = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const status = typeof item.status === 'string' ? item.status.trim().toLowerCase() : 'pending';
    const marker = PLAN_CHECKBOX_MAP[status] ?? '[ ]';
    const rawLabel = item.step ?? item.title ?? item.content ?? item.text ?? '';
    const label = String(rawLabel).trim();
    if (!label) continue;
    stepLines.push(`- ${marker} ${label}`);
  }

  if (lines.length > 0) {
    lines.push('');
  }
  if (stepLines.length === 0) {
    lines.push('_No plan steps._');
  } else {
    lines.push(...stepLines);
  }
  return lines.join('\n');
}

/**
 * Safely parse stored todo items JSON.
 * @param {string | null | undefined} raw
 * @returns {Array<{ id: string, title: string, status: string }>}
 */
function parseTodoItemsJson(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((item) => ({ ...item })) : [];
  } catch {
    return [];
  }
}

/**
 * Map a `session_plans` DB row into its public JS shape.
 * @param {any} row
 * @returns {{ id: string, sessionId: string, title: string, content: string, status: string, createdAt: string, resolvedAt: string | null }}
 */
function rowToPlan(row) {
  return {
    id: row.id,
    sessionId: row.session_id,
    title: row.title,
    content: row.content,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? null
  };
}

/**
 * Create a manager for per-session work modes (`build` | `plan`), todo checklists,
 * and plan submit/approve/reject workflows. Persists in SQLite when `dbHandle?.db`
 * is provided and falls back cleanly to in-memory Maps otherwise.
 *
 * @param {{ dbHandle?: any }} [options]
 */
export function createPlanTodoManager({ dbHandle } = {}) {
  const db = resolveOptionalDb(dbHandle);
  const hasMetaTable = db ? checkHasMetaTable(db) : false;

  if (db) {
    db.exec(SCHEMA_SQL);
  }
  const hasExplanationColumn = db ? ensureTodoExplanationColumn(db) : false;

  /** @type {Map<string, 'build' | 'plan'>} */
  const workModes = new Map();
  /** @type {Map<string, Array<{ id: string, title: string, status: string }>>} */
  const memoryTodos = new Map();
  /** @type {Map<string, string | null>} */
  const memoryTodoExplanations = new Map();
  /** @type {Map<string, Array<{ id: string, sessionId: string, title: string, content: string, status: string, createdAt: string, resolvedAt: string | null }>>} */
  const memoryPlansBySession = new Map();
  /** @type {Map<string, { id: string, sessionId: string, title: string, content: string, status: string, createdAt: string, resolvedAt: string | null }>} */
  const memoryPlansById = new Map();

  /**
   * Read a session's current work mode (`'build'` by default).
   * @param {string} sessionId
   * @returns {'build' | 'plan'}
   */
  const getWorkMode = (sessionId) => {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return 'build';
    if (workModes.has(sid)) return workModes.get(sid);

    if (db && hasMetaTable) {
      try {
        const row = db
          .prepare('SELECT v FROM meta WHERE k = ?')
          .get(`${WORK_MODE_META_PREFIX}${sid}`);
        if (row?.v) {
          const mode = normalizeWorkMode(row.v, 'build');
          workModes.set(sid, mode);
          return mode;
        }
      } catch {
        // Ignore meta read errors and fall back to default.
      }
    }
    return 'build';
  };

  /**
   * Set a session's work mode (`'build' | 'plan'`).
   * @param {string} sessionId
   * @param {string} mode
   * @returns {'build' | 'plan'}
   */
  const setWorkMode = (sessionId, mode) => {
    const sid = requireSessionId(sessionId);
    const raw = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
    if (raw !== 'build' && raw !== 'plan') {
      throw new Error(`Invalid work mode "${mode}". Expected one of: ${SESSION_WORK_MODES.join(', ')}.`);
    }
    workModes.set(sid, raw);

    if (db && hasMetaTable) {
      try {
        db.prepare(`
          INSERT INTO meta (k, v) VALUES (?, ?)
          ON CONFLICT(k) DO UPDATE SET v = excluded.v
        `).run(`${WORK_MODE_META_PREFIX}${sid}`, raw);
      } catch {
        // Keep in-memory state even if meta table write fails.
      }
    }
    return raw;
  };

  /**
   * Read the optional explanation stored with a session's latest plan/todo update.
   * @param {string} sessionId
   * @returns {string | null}
   */
  const getTodoExplanation = (sessionId) => {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return null;

    if (db) {
      if (!hasExplanationColumn) return null;
      const row = db
        .prepare('SELECT explanation FROM session_todos WHERE session_id = ?')
        .get(sid);
      return typeof row?.explanation === 'string' && row.explanation.trim()
        ? row.explanation.trim()
        : null;
    }

    const stored = memoryTodoExplanations.get(sid);
    return typeof stored === 'string' && stored.trim() ? stored.trim() : null;
  };

  /**
   * Get the todo checklist for a session.
   * When an explanation was stored (e.g. via `update_plan`), it is attached as a
   * non-enumerable `.explanation` property on the returned array.
   * @param {string} sessionId
   * @returns {Array<{ id: string, title: string, status: string }> & { explanation?: string }}
   */
  const getTodos = (sessionId) => {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return [];

    if (db) {
      const row = hasExplanationColumn
        ? db.prepare('SELECT items_json, explanation FROM session_todos WHERE session_id = ?').get(sid)
        : db.prepare('SELECT items_json FROM session_todos WHERE session_id = ?').get(sid);
      const items = parseTodoItemsJson(row?.items_json);
      const explanation = typeof row?.explanation === 'string' && row.explanation.trim()
        ? row.explanation.trim()
        : null;
      return attachExplanation(items, explanation);
    }

    const stored = memoryTodos.get(sid);
    const items = stored ? stored.map((item) => ({ ...item })) : [];
    const explanation = memoryTodoExplanations.get(sid) || null;
    return attachExplanation(items, explanation);
  };

  /**
   * Validate and replace the todo checklist for a session (max 50 items).
   * @param {string} sessionId
   * @param {Array<{ id?: string, title: string, status?: string }>} items
   * @param {{ explanation?: string | null }} [options]
   * @returns {Array<{ id: string, title: string, status: string }> & { explanation?: string }}
   */
  const setTodos = (sessionId, items, options = {}) => {
    const sid = requireSessionId(sessionId);
    if (!Array.isArray(items)) {
      throw new Error('items must be an array.');
    }
    const explanation = normalizeExplanation(options?.explanation);

    const capped = items.slice(0, MAX_TODO_ITEMS);
    const normalized = capped.map((entry, idx) => {
      if (!entry || typeof entry !== 'object') {
        throw new Error(`Todo item #${idx + 1} must be an object.`);
      }
      const title = typeof entry.title === 'string' ? entry.title.trim().slice(0, MAX_TODO_TITLE_CHARS) : '';
      if (!title) {
        throw new Error(`Todo item #${idx + 1}: title is required.`);
      }
      const rawStatus = entry.status === undefined || entry.status === null || entry.status === ''
        ? 'pending'
        : String(entry.status).trim().toLowerCase();
      if (!VALID_TODO_STATUS_SET.has(rawStatus)) {
        throw new Error(`Todo item #${idx + 1}: invalid status "${entry.status}". Expected one of: ${TODO_STATUSES.join(', ')}.`);
      }
      const id = typeof entry.id === 'string' && entry.id.trim()
        ? entry.id.trim()
        : `todo_${randomUUID().slice(0, 8)}`;
      return { id, title, status: rawStatus };
    });

    const now = new Date().toISOString();
    if (db) {
      if (hasExplanationColumn) {
        db.prepare(`
          INSERT INTO session_todos (session_id, items_json, explanation, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            items_json = excluded.items_json,
            explanation = excluded.explanation,
            updated_at = excluded.updated_at
        `).run(sid, JSON.stringify(normalized), explanation, now);
      } else {
        db.prepare(`
          INSERT INTO session_todos (session_id, items_json, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            items_json = excluded.items_json,
            updated_at = excluded.updated_at
        `).run(sid, JSON.stringify(normalized), now);
      }
    } else {
      memoryTodos.set(sid, normalized.map((item) => ({ ...item })));
      if (explanation) {
        memoryTodoExplanations.set(sid, explanation);
      } else {
        memoryTodoExplanations.delete(sid);
      }
    }

    return attachExplanation(normalized.map((item) => ({ ...item })), explanation);
  };

  /**
   * Create and persist a new pending plan record for a session.
   * @param {{ sessionId: string, title: string, content: string }} params
   */
  const submitPlan = ({ sessionId, title, content } = {}) => {
    const sid = requireSessionId(sessionId);
    const cleanTitle = typeof title === 'string' ? title.trim().slice(0, MAX_PLAN_TITLE_CHARS) : '';
    const cleanContent = typeof content === 'string' ? content.trim().slice(0, MAX_PLAN_CONTENT_CHARS) : '';
    if (!cleanTitle) {
      throw new Error('Plan title is required.');
    }
    if (!cleanContent) {
      throw new Error('Plan content is required.');
    }

    const plan = {
      id: `plan_${randomUUID()}`,
      sessionId: sid,
      title: cleanTitle,
      content: cleanContent,
      status: 'pending',
      createdAt: new Date().toISOString(),
      resolvedAt: null
    };

    if (db) {
      db.prepare(`
        INSERT INTO session_plans (id, session_id, title, content, status, created_at, resolved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(plan.id, plan.sessionId, plan.title, plan.content, plan.status, plan.createdAt, plan.resolvedAt);
    } else {
      memoryPlansById.set(plan.id, plan);
      const list = memoryPlansBySession.get(sid) || [];
      list.unshift(plan);
      memoryPlansBySession.set(sid, list);
    }

    return { ...plan };
  };

  /**
   * Fetch the most recent plan for a session, or `null` if none exist.
   * @param {string} sessionId
   */
  const getLatestPlan = (sessionId) => {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return null;

    if (db) {
      const row = db
        .prepare(`
          SELECT id, session_id, title, content, status, created_at, resolved_at
          FROM session_plans
          WHERE session_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1
        `)
        .get(sid);
      return row ? rowToPlan(row) : null;
    }

    const list = memoryPlansBySession.get(sid);
    return list && list.length > 0 ? { ...list[0] } : null;
  };

  /**
   * List plans for a session ordered newest-first.
   * @param {string} sessionId
   * @param {number} [limit=50]
   */
  const listPlans = (sessionId, limit = 50) => {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return [];
    const safeLimit = Math.min(Math.max(Math.floor(Number(limit) || 50), 1), 200);

    if (db) {
      const rows = db
        .prepare(`
          SELECT id, session_id, title, content, status, created_at, resolved_at
          FROM session_plans
          WHERE session_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?
        `)
        .all(sid, safeLimit);
      return rows.map(rowToPlan);
    }

    const list = memoryPlansBySession.get(sid) || [];
    return list.slice(0, safeLimit).map((plan) => ({ ...plan }));
  };

  /**
   * Resolve a plan as approved or rejected. On `'approve'`, flips the session's
   * work mode back to `'build'`.
   * @param {string} planId
   * @param {'approve' | 'reject'} decision
   */
  const resolvePlan = (planId, decision) => {
    const id = typeof planId === 'string' ? planId.trim() : '';
    if (!id) {
      throw new Error('planId is required.');
    }
    const cleanDecision = typeof decision === 'string' ? decision.trim().toLowerCase() : '';
    if (cleanDecision !== 'approve' && cleanDecision !== 'reject') {
      throw new Error(`Invalid plan decision "${decision}". Expected "approve" or "reject".`);
    }

    const nextStatus = cleanDecision === 'approve' ? 'approved' : 'rejected';
    const resolvedAt = new Date().toISOString();
    let updatedPlan = null;

    if (db) {
      const existing = db
        .prepare('SELECT id, session_id, title, content, status, created_at, resolved_at FROM session_plans WHERE id = ?')
        .get(id);
      if (!existing) return null;

      db.prepare('UPDATE session_plans SET status = ?, resolved_at = ? WHERE id = ?')
        .run(nextStatus, resolvedAt, id);

      updatedPlan = rowToPlan({
        ...existing,
        status: nextStatus,
        resolved_at: resolvedAt
      });
    } else {
      const existing = memoryPlansById.get(id);
      if (!existing) return null;
      existing.status = nextStatus;
      existing.resolvedAt = resolvedAt;
      updatedPlan = { ...existing };
    }

    if (cleanDecision === 'approve') {
      setWorkMode(updatedPlan.sessionId, 'build');
    }

    return updatedPlan;
  };

  return {
    getWorkMode,
    setWorkMode,
    getTodos,
    getTodoExplanation,
    setTodos,
    submitPlan,
    getLatestPlan,
    listPlans,
    resolvePlan
  };
}

/**
 * Format a todo checklist as readable text.
 * @param {Array<{ id: string, title: string, status: string }>} items
 * @returns {string}
 */
function formatTodoSummary(items) {
  if (items.length === 0) return 'Todo list is empty.';
  return items.map((item, idx) => `${idx + 1}. [${item.status}] ${item.title} (${item.id})`).join('\n');
}

/**
 * Create the `todo_write`, `todo_read`, `update_plan`, and `submit_plan` tool definitions wired
 * to a `createPlanTodoManager()` instance.
 *
 * @param {{ manager: ReturnType<typeof createPlanTodoManager>, getSessionId?: (ctx?: any) => string | null | undefined, getEmit?: (ctx?: any) => ((event: any) => void) | null | undefined }} options
 */
export function createPlanTodoTools({ manager, getSessionId, getEmit } = {}) {
  const resolveSessionId = (ctx) => {
    const raw = (typeof getSessionId === 'function' ? getSessionId(ctx) : undefined) ?? ctx?.sessionId;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  };

  const emitEvent = (ctx, event) => {
    const emit = typeof getEmit === 'function' ? getEmit(ctx) : null;
    if (typeof emit !== 'function') return;
    try {
      emit(event);
    } catch {
      // Never let event observer errors fail tool execution.
    }
  };

  const noSessionResult = () => ({
    content: 'No active sessionId available.',
    details: { ok: false, code: 'NO_SESSION' },
    isError: true
  });

  const todoWriteTool = {
    name: 'todo_write',
    label: 'Update Todo List',
    description: 'Create or replace the current session todo checklist (max 50 items).',
    promptSnippet: 'todo_write: Replace the session todo checklist (status: pending | in_progress | completed | failed, max 50).',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          maxItems: MAX_TODO_ITEMS,
          description: 'Full updated checklist for this session (max 50 items).',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Optional stable identifier for the item.' },
              title: { type: 'string', description: 'Short description of the task item.' },
              status: {
                type: 'string',
                enum: [...TODO_STATUSES],
                description: 'Task status.'
              }
            },
            required: ['title', 'status'],
            additionalProperties: false
          }
        }
      },
      required: ['items'],
      additionalProperties: false
    },
    execute: async (args = {}, ctx = {}) => {
      if (!manager || typeof manager.setTodos !== 'function') {
        return {
          content: 'Plan/todo manager is not available.',
          details: { ok: false, code: 'MANAGER_UNAVAILABLE' },
          isError: true
        };
      }
      const sessionId = resolveSessionId(ctx);
      if (!sessionId) return noSessionResult();

      try {
        const items = manager.setTodos(sessionId, args?.items);
        emitEvent(ctx, { type: 'todo_update', sessionId, items });
        return {
          content: `Updated todo list (${items.length} item${items.length === 1 ? '' : 's'}):\n${formatTodoSummary(items)}`,
          details: { ok: true, sessionId, count: items.length, items },
          isError: false
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: `Failed to update todo list: ${message}`,
          details: { ok: false, error: message },
          isError: true
        };
      }
    }
  };

  const todoReadTool = {
    name: 'todo_read',
    label: 'Read Todo List',
    description: 'Read the current session todo checklist.',
    promptSnippet: 'todo_read: Read the current session todo checklist.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false
    },
    execute: async (_args = {}, ctx = {}) => {
      if (!manager || typeof manager.getTodos !== 'function') {
        return {
          content: 'Plan/todo manager is not available.',
          details: { ok: false, code: 'MANAGER_UNAVAILABLE' },
          isError: true
        };
      }
      const sessionId = resolveSessionId(ctx);
      if (!sessionId) return noSessionResult();

      const items = manager.getTodos(sessionId);
      const explanation = typeof manager.getTodoExplanation === 'function'
        ? manager.getTodoExplanation(sessionId)
        : (typeof items?.explanation === 'string' && items.explanation.trim() ? items.explanation.trim() : null);
      const details = { ok: true, sessionId, count: items.length, items };
      let content = formatTodoSummary(items);
      if (explanation) {
        details.explanation = explanation;
        content = items.length === 0
          ? `${explanation}\n${content}`
          : `Explanation: ${explanation}\n${content}`;
      }
      return {
        content,
        details,
        isError: false
      };
    }
  };

  const updatePlanTool = {
    name: 'update_plan',
    label: 'Update Plan',
    description: 'Update the task plan checklist (Codex-compatible). Provide an optional explanation and ordered steps with status pending, in_progress, or completed. At most one step may be in_progress at a time.',
    promptSnippet: 'update_plan: Update the session plan (explanation?, plan: [{ step, status: pending | in_progress | completed }], max 1 in_progress, max 50).',
    parameters: {
      type: 'object',
      properties: {
        explanation: {
          type: 'string',
          description: 'Optional explanation of why the plan changed or current progress.'
        },
        plan: {
          type: 'array',
          maxItems: MAX_TODO_ITEMS,
          description: 'The ordered list of plan steps (max 50 steps, at most one in_progress).',
          items: {
            type: 'object',
            properties: {
              step: { type: 'string', description: 'Short non-empty description of the step.' },
              status: {
                type: 'string',
                enum: [...PLAN_STEP_STATUSES],
                description: 'Status of the step.'
              }
            },
            required: ['step', 'status'],
            additionalProperties: false
          }
        }
      },
      required: ['plan'],
      additionalProperties: false
    },
    execute: async (args = {}, ctx = {}) => {
      if (!manager || typeof manager.setTodos !== 'function') {
        return {
          content: 'Plan/todo manager is not available.',
          details: { ok: false, code: 'MANAGER_UNAVAILABLE' },
          isError: true
        };
      }
      const sessionId = resolveSessionId(ctx);
      if (!sessionId) return noSessionResult();

      try {
        const explanation = normalizeExplanation(args?.explanation);
        const planSteps = normalizePlanSteps(args?.plan);

        // Reuse IDs for unchanged step labels so UI rows stay stable across updates.
        const existingItems = typeof manager.getTodos === 'function' ? manager.getTodos(sessionId) : [];
        const existingIdsByTitle = new Map();
        for (const item of existingItems) {
          if (!item?.title || !item?.id) continue;
          const bucket = existingIdsByTitle.get(item.title) || [];
          bucket.push(item.id);
          existingIdsByTitle.set(item.title, bucket);
        }

        const nextItems = planSteps.map(({ step, status }) => {
          const reusedId = existingIdsByTitle.get(step)?.shift();
          return {
            ...(reusedId ? { id: reusedId } : {}),
            title: step,
            status
          };
        });

        const items = manager.setTodos(sessionId, nextItems, { explanation });
        const event = { type: 'todo_update', sessionId, items };
        if (explanation) {
          event.explanation = explanation;
        }
        emitEvent(ctx, event);

        const details = {
          ok: true,
          sessionId,
          count: items.length,
          items,
          plan: planSteps
        };
        if (explanation) {
          details.explanation = explanation;
        }
        return {
          content: `Updated plan (${items.length} step${items.length === 1 ? '' : 's'}):\n${formatPlanMarkdown(planSteps, explanation)}`,
          details,
          isError: false
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = error && typeof error === 'object' && 'code' in error ? error.code : 'INVALID_PLAN';
        return {
          content: `Failed to update plan: ${message}`,
          details: { ok: false, code, error: message },
          isError: true
        };
      }
    }
  };

  const submitPlanTool = {
    name: 'submit_plan',
    label: 'Submit Plan',
    description: 'Submit an implementation plan for user review and approval.',
    promptSnippet: 'submit_plan: Submit a plan (title, content) for user approval.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Concise title summarizing the plan.' },
        content: { type: 'string', description: 'Detailed implementation plan content.' }
      },
      required: ['title', 'content'],
      additionalProperties: false
    },
    execute: async (args = {}, ctx = {}) => {
      if (!manager || typeof manager.submitPlan !== 'function') {
        return {
          content: 'Plan/todo manager is not available.',
          details: { ok: false, code: 'MANAGER_UNAVAILABLE' },
          isError: true
        };
      }
      const sessionId = resolveSessionId(ctx);
      if (!sessionId) return noSessionResult();

      try {
        const plan = manager.submitPlan({
          sessionId,
          title: args?.title,
          content: args?.content
        });
        emitEvent(ctx, { type: 'plan_submitted', sessionId, plan });
        return {
          content: `Submitted plan "${plan.title}" (${plan.id}) for approval.`,
          details: { ok: true, sessionId, plan },
          isError: false
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: `Failed to submit plan: ${message}`,
          details: { ok: false, error: message },
          isError: true
        };
      }
    }
  };

  return [todoWriteTool, todoReadTool, updatePlanTool, submitPlanTool];
}
