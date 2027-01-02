// Layer 3 runtime module: multi-step engineering playbooks with SQLite + in-memory persistence
// and safe check-step execution. Zero external npm dependencies (Node built-ins + Layer 3 helpers).
import { randomBytes } from 'node:crypto';
import { evaluateCommandPolicy } from './exec-policy.js';
import { redactSecrets } from './redaction-trace.js';
import { runTerminalCommand } from './workbench-api.js';

const PLAYBOOK_VARIABLE_RE = /\{\{\s*([a-zA-Z0-9_.-]{1,48})\s*\}\}/g;
const MAX_PLAYBOOK_NAME_LENGTH = 80;
const MAX_PLAYBOOK_SLUG_LENGTH = 80;
const MAX_PLAYBOOK_ID_LENGTH = 64;
const MAX_PLAYBOOK_DESCRIPTION_LENGTH = 500;
const MIN_PLAYBOOK_STEPS = 1;
const MAX_PLAYBOOK_STEPS = 15;
const MAX_STEP_VALUE_LENGTH = 4000;
const MAX_STEP_LABEL_LENGTH = 120;
const VALID_STEP_KINDS = new Set(['prompt', 'slash', 'check']);

/**
 * Additional catastrophic command patterns rejected by `runCheckStep` on top of
 * `evaluateCommandPolicy`'s forbidden rules.
 * @type {ReadonlyArray<{ id: string, pattern: RegExp, reason: string }>}
 */
const CATASTROPHIC_CHECK_PATTERNS = Object.freeze([
  {
    id: 'system-shutdown-reboot',
    pattern: /(?:^|[;&|]\s*|\bsudo\s+|\bcmd(?:\.exe)?\s+\/c\s+)(?:shutdown|reboot|poweroff|halt|init\s+[06]|Stop-Computer|Restart-Computer)(?:\.exe)?(?=$|[\s;&|"'])/i,
    reason: 'Blocked catastrophic system shutdown or reboot command.'
  },
  {
    id: 'disk-format-command',
    pattern: /(?:^|[;&|]\s*|\bsudo\s+|\bcmd(?:\.exe)?\s+\/c\s+)(?:format(?:\.com|\.exe)?|Format-Volume|mkfs(?:\.[a-z0-9_+-]+)?)(?=$|[\s;&|"'])/i,
    reason: 'Blocked catastrophic disk format command.'
  },
  {
    id: 'windows-del-drive-root',
    pattern: /(?:^|[;&|]\s*|\bcmd(?:\.exe)?\s+\/c\s+)(?:del|erase|rd|rmdir|Remove-Item|ri)\b(?=[^\r\n;&|]*(?:\/[sq]\b|-Recurse\b|(?:\s|^)-[rRfF]\b))[^\r\n;&|]*\s["']?[a-zA-Z]:[\\/]\*?(?=$|[\s;&|"'])/i,
    reason: 'Blocked catastrophic recursive delete targeting a Windows drive root.'
  },
  {
    id: 'unix-rm-root-fallback',
    pattern: /(?:^|[;&|]\s*|\bsudo\s+|\bdoas\s+)rm\b[^\r\n;&|]*(?:\s-[a-zA-Z]*[rR]|\s--recursive)\b[^\r\n;&|]*\s["']?(?:\/\*?|~\/?\*?|\$HOME\/?\*?)["']?(?=$|[\s;&|])/i,
    reason: 'Blocked catastrophic recursive rm targeting root or home directory.'
  }
]);

/**
 * @typedef {'prompt' | 'slash' | 'check'} PlaybookStepKind
 *
 * @typedef {Object} PlaybookStep
 * @property {PlaybookStepKind} kind
 * @property {string} value
 * @property {boolean} [stopOnError]
 * @property {string} [label]
 *
 * @typedef {Object} Playbook
 * @property {string} id
 * @property {string} slug
 * @property {string} name
 * @property {string} description
 * @property {boolean} builtin
 * @property {PlaybookStep[]} steps
 * @property {string[]} [variables]
 * @property {boolean} [pinned]
 * @property {string | null} [lastRunAt]
 * @property {string} [createdAt]
 * @property {string} [updatedAt]
 */

/**
 * Create a 400 validation/domain error compatible with Layer 3 HTTP handlers.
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
 * Scan all steps' `value` for `{{varName}}` placeholders and return deduplicated `string[]`
 * in order of first appearance.
 * @param {Array<{ value?: unknown }> | null | undefined} steps
 * @returns {string[]}
 */
export function extractPlaybookVariables(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const seen = new Set();
  for (const step of steps) {
    if (!step || typeof step !== 'object' || typeof step.value !== 'string' || !step.value) {
      continue;
    }
    const re = new RegExp(PLAYBOOK_VARIABLE_RE.source, 'g');
    let match;
    while ((match = re.exec(step.value)) !== null) {
      seen.add(match[1]);
    }
  }
  return [...seen];
}

/**
 * Freeze a built-in playbook definition and its steps.
 * @param {Omit<Playbook, 'builtin' | 'variables'>} spec
 * @returns {Readonly<Playbook>}
 */
function defineBuiltinPlaybook(spec) {
  const frozenSteps = Object.freeze(
    spec.steps.map((step) => {
      /** @type {PlaybookStep} */
      const normalized = {
        kind: step.kind,
        value: step.value
      };
      if (step.stopOnError !== undefined) {
        normalized.stopOnError = Boolean(step.stopOnError);
      }
      if (typeof step.label === 'string' && step.label.trim()) {
        normalized.label = step.label.trim();
      }
      return Object.freeze(normalized);
    })
  );

  return Object.freeze({
    id: spec.id,
    slug: spec.slug,
    name: spec.name,
    description: spec.description,
    builtin: true,
    steps: /** @type {PlaybookStep[]} */ (/** @type {unknown} */ (frozenSteps))
  });
}

/** @type {readonly Readonly<Playbook>[]} */
export const BUILTIN_PLAYBOOKS = Object.freeze([
  defineBuiltinPlaybook({
    id: 'builtin-full-health-verify',
    slug: 'full-health-verify',
    name: '全量健康与冒烟验证 / Full Health & Smoke Verify',
    description: '依次执行诊断检查、语法/单元测试与 HTTP/SSE 冒烟测试，并汇总异常项。',
    steps: [
      { kind: 'slash', value: '/doctor', label: '诊断运行时环境' },
      { kind: 'check', value: 'npm.cmd run check', stopOnError: true, label: '运行语法与单元测试' },
      { kind: 'check', value: 'npm.cmd run smoke', stopOnError: true, label: '运行 HTTP/SSE 冒烟测试' },
      {
        kind: 'prompt',
        value: '总结当前健康检查和冒烟结果，列出任何需要注意的问题',
        label: '汇总健康与冒烟报告'
      }
    ]
  }),
  defineBuiltinPlaybook({
    id: 'builtin-git-review-prep',
    slug: 'git-review-prep',
    name: 'Git 审查与提交准备 / Git Review & Commit Prep',
    description: '查看当前 Git 改动摘要，按风险等级审查潜在缺陷并起草 Conventional Commit。',
    steps: [
      { kind: 'slash', value: '/git', label: '获取 Git 工作区状态与变更' },
      {
        kind: 'prompt',
        value: '审阅当前 Git 工作区的所有改动，按风险等级指出潜在 Bug，并起草一条 Conventional Commit 提交信息',
        label: '按风险等级审查并起草提交信息'
      }
    ]
  }),
  defineBuiltinPlaybook({
    id: 'builtin-arch-security-audit',
    slug: 'arch-security-audit',
    name: '架构与安全专项审计 / Architecture & Security Audit',
    description: '结合项目 3 层架构约束与安全审计清单，对指定目标开展边界与脱敏审查。',
    steps: [
      { kind: 'slash', value: '/arch', label: '加载项目架构依赖图' },
      {
        kind: 'prompt',
        value: '结合项目 3 层架构规则与安全审计清单，重点检查 {{target}} 的边界条件、路径穿越、SSRF 与密钥脱敏风险',
        label: '执行架构与安全审计'
      }
    ]
  }),
  defineBuiltinPlaybook({
    id: 'builtin-tdd-feature-flow',
    slug: 'tdd-feature-flow',
    name: 'TDD 特性开发闭环 / TDD Feature Flow',
    description: '先制定最小测试计划与接口契约，运行基线校验后完成实现与边界自查。',
    steps: [
      {
        kind: 'prompt',
        value: '先为 {{feature}} 设计最小测试计划与接口契约',
        label: '设计最小测试计划与契约'
      },
      { kind: 'check', value: 'npm.cmd run check', stopOnError: false, label: '运行基线检查' },
      {
        kind: 'prompt',
        value: '依据测试计划完成实现并自查边界情况',
        label: '完成实现并自查边界'
      }
    ]
  })
]);

const BUILTIN_BY_ID = new Map(BUILTIN_PLAYBOOKS.map((pb) => [pb.id, pb]));
const BUILTIN_BY_SLUG = new Map(BUILTIN_PLAYBOOKS.map((pb) => [pb.slug.toLowerCase(), pb]));

/**
 * Clone a PlaybookStep array into fresh plain objects.
 * @param {Array<PlaybookStep>} steps
 * @returns {PlaybookStep[]}
 */
function cloneSteps(steps) {
  return steps.map((step) => {
    /** @type {PlaybookStep} */
    const copy = {
      kind: step.kind,
      value: step.value
    };
    if (step.stopOnError !== undefined) {
      copy.stopOnError = Boolean(step.stopOnError);
    }
    if (typeof step.label === 'string' && step.label) {
      copy.label = step.label;
    }
    return copy;
  });
}

/**
 * Parse serialized `steps_json` safely.
 * @param {unknown} raw
 * @returns {PlaybookStep[]}
 */
function parseStepsJson(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string' && raw.trim()
      ? (() => {
          try {
            return JSON.parse(raw);
          } catch {
            return [];
          }
        })()
      : [];
  if (!Array.isArray(arr)) return [];
  /** @type {PlaybookStep[]} */
  const out = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const kind = /** @type {PlaybookStepKind} */ (String(item.kind ?? '').trim());
    if (!VALID_STEP_KINDS.has(kind)) continue;
    const value = typeof item.value === 'string' ? item.value : String(item.value ?? '');
    if (!value.trim()) continue;
    /** @type {PlaybookStep} */
    const step = { kind, value };
    if (item.stopOnError !== undefined) {
      step.stopOnError = Boolean(item.stopOnError);
    }
    if (typeof item.label === 'string' && item.label.trim()) {
      step.label = item.label.trim();
    }
    out.push(step);
  }
  return out;
}

/**
 * Format a built-in playbook with derived `variables` and optional `lastRunAt`.
 * @param {Readonly<Playbook>} pb
 * @param {string | null} [lastRunAt]
 * @returns {Playbook}
 */
function formatBuiltinPlaybook(pb, lastRunAt = null) {
  const steps = cloneSteps(pb.steps);
  return {
    id: pb.id,
    slug: pb.slug,
    name: pb.name,
    description: pb.description,
    builtin: true,
    steps,
    variables: extractPlaybookVariables(steps),
    pinned: false,
    lastRunAt
  };
}

/**
 * Format a custom DB row or in-memory record into a Playbook object.
 * @param {Record<string, any>} row
 * @returns {Playbook}
 */
function formatCustomPlaybook(row) {
  const steps = parseStepsJson(row.steps_json ?? row.steps);
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    description: String(row.description ?? ''),
    builtin: false,
    steps,
    variables: extractPlaybookVariables(steps),
    pinned: Boolean(row.pinned),
    lastRunAt: row.last_run_at ?? row.lastRunAt ?? null,
    createdAt: String(row.created_at ?? row.createdAt ?? ''),
    updatedAt: String(row.updated_at ?? row.updatedAt ?? '')
  };
}

/**
 * Convert an arbitrary string into a URL-safe lowercase slug.
 * @param {string} raw
 * @returns {string}
 */
function slugify(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, MAX_PLAYBOOK_SLUG_LENGTH);
}

/**
 * Check whether any step invokes `/run <target>` matching the playbook's own slug or id.
 * @param {PlaybookStep[]} steps
 * @param {string} slug
 * @param {string} id
 * @returns {boolean}
 */
function hasRecursiveRunStep(steps, slug, id) {
  const targetSlug = slug.toLowerCase();
  const targetId = id.toLowerCase();
  for (const step of steps) {
    const trimmed = step.value.trim();
    if (!trimmed) continue;
    if (step.kind !== 'slash' && !/^\/run\b/i.test(trimmed)) continue;
    const match = trimmed.match(/^\/run\s+([^\s]+)/i);
    if (!match) continue;
    const arg = match[1].replace(/^["']|["']$/g, '').toLowerCase();
    if (arg && (arg === targetSlug || arg === targetId)) {
      return true;
    }
  }
  return false;
}

/**
 * Validate and normalize an incoming `steps` array.
 * @param {unknown} rawSteps
 * @returns {PlaybookStep[]}
 */
function validateSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) {
    throw createBadRequestError('Playbook steps must be an array.', 'INVALID_PLAYBOOK_STEPS');
  }
  if (rawSteps.length < MIN_PLAYBOOK_STEPS || rawSteps.length > MAX_PLAYBOOK_STEPS) {
    throw createBadRequestError(
      `Playbook must contain between ${MIN_PLAYBOOK_STEPS} and ${MAX_PLAYBOOK_STEPS} steps.`,
      'INVALID_PLAYBOOK_STEPS'
    );
  }

  /** @type {PlaybookStep[]} */
  const normalized = [];
  for (let i = 0; i < rawSteps.length; i += 1) {
    const raw = rawSteps[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw createBadRequestError(`Playbook step #${i + 1} must be an object.`, 'INVALID_PLAYBOOK_STEP');
    }
    const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
    if (!VALID_STEP_KINDS.has(kind)) {
      throw createBadRequestError(
        `Playbook step #${i + 1} has invalid kind "${kind}". Expected 'prompt', 'slash', or 'check'.`,
        'INVALID_PLAYBOOK_STEP_KIND'
      );
    }
    const value = typeof raw.value === 'string' ? raw.value : '';
    if (!value.trim()) {
      throw createBadRequestError(
        `Playbook step #${i + 1} value must be a non-empty string.`,
        'INVALID_PLAYBOOK_STEP_VALUE'
      );
    }
    if (value.length > MAX_STEP_VALUE_LENGTH) {
      throw createBadRequestError(
        `Playbook step #${i + 1} value must not exceed ${MAX_STEP_VALUE_LENGTH} characters.`,
        'INVALID_PLAYBOOK_STEP_VALUE'
      );
    }

    /** @type {PlaybookStep} */
    const step = {
      kind: /** @type {PlaybookStepKind} */ (kind),
      value
    };
    if (raw.stopOnError !== undefined) {
      step.stopOnError = Boolean(raw.stopOnError);
    }
    if (raw.label !== undefined && raw.label !== null) {
      const label = String(raw.label).trim();
      if (label) {
        if (label.length > MAX_STEP_LABEL_LENGTH) {
          throw createBadRequestError(
            `Playbook step #${i + 1} label must not exceed ${MAX_STEP_LABEL_LENGTH} characters.`,
            'INVALID_PLAYBOOK_STEP_LABEL'
          );
        }
        step.label = label;
      }
    }
    normalized.push(step);
  }

  return normalized;
}

/**
 * Inspect a shell command for catastrophic patterns before running a check step.
 * @param {string} command
 * @returns {string | null} Reason string if blocked, or `null` if allowed.
 */
function findCatastrophicCommandReason(command) {
  for (const rule of CATASTROPHIC_CHECK_PATTERNS) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(command)) {
      return rule.reason;
    }
  }
  const policy = evaluateCommandPolicy(command, { mode: 'ask' });
  if (policy.decision === 'forbidden') {
    return policy.reason || 'Command rejected by execution safety policy.';
  }
  return null;
}

/**
 * Create a playbook store backed by SQLite (`dbHandle.db`) or an in-memory Map fallback.
 * @param {{ dbHandle?: { db?: import('node:sqlite').DatabaseSync } | import('node:sqlite').DatabaseSync | null }} [options]
 */
export function createPlaybookStore({ dbHandle = null } = {}) {
  const candidateDb =
    dbHandle && typeof dbHandle === 'object' && 'db' in dbHandle ? dbHandle.db : dbHandle;
  const db =
    candidateDb &&
    typeof candidateDb.exec === 'function' &&
    typeof candidateDb.prepare === 'function'
      ? /** @type {import('node:sqlite').DatabaseSync} */ (candidateDb)
      : null;

  /** @type {Map<string, Record<string, any>>} */
  const memoryPlaybooks = new Map();
  /** @type {Map<string, string>} */
  const builtinLastRunAt = new Map();

  if (db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS playbooks (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        steps_json TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        last_run_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  /**
   * Generate a unique `pb_<8-hex>` custom playbook ID.
   * @returns {string}
   */
  function generatePlaybookId() {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = `pb_${randomBytes(4).toString('hex')}`;
      if (BUILTIN_BY_ID.has(candidate) || BUILTIN_BY_SLUG.has(candidate)) continue;
      if (!getPlaybook(candidate)) return candidate;
    }
    return `pb_${randomBytes(6).toString('hex')}`;
  }

  /**
   * Find a custom playbook record by ID or slug.
   * @param {string} idOrSlug
   * @returns {Record<string, any> | null}
   */
  function findCustomRaw(idOrSlug) {
    if (db) {
      return (
        db
          .prepare(
            `SELECT id, slug, name, description, steps_json, pinned, last_run_at, created_at, updated_at
             FROM playbooks
             WHERE id = ? OR lower(slug) = lower(?)
             LIMIT 1`
          )
          .get(idOrSlug, idOrSlug) || null
      );
    }

    const byId = memoryPlaybooks.get(idOrSlug);
    if (byId) return byId;
    const lower = idOrSlug.toLowerCase();
    for (const row of memoryPlaybooks.values()) {
      if (String(row.slug).toLowerCase() === lower) {
        return row;
      }
    }
    return null;
  }

  /**
   * Resolve a unique clean slug for a custom playbook.
   * @param {string | undefined} requestedSlug
   * @param {string} name
   * @param {string} targetId
   * @returns {string}
   */
  function resolveSlug(requestedSlug, name, targetId) {
    const hasExplicitSlug = requestedSlug !== undefined && requestedSlug !== null && String(requestedSlug).trim() !== '';
    if (hasExplicitSlug) {
      const raw = String(requestedSlug).trim();
      if (/[\x00-\x1f\x7f]/.test(raw)) {
        throw createBadRequestError('Invalid playbook slug.', 'INVALID_PLAYBOOK_SLUG');
      }
      const cleaned = slugify(raw);
      if (!cleaned) {
        throw createBadRequestError('Playbook slug must contain valid alphanumeric characters.', 'INVALID_PLAYBOOK_SLUG');
      }
      if (BUILTIN_BY_SLUG.has(cleaned) || BUILTIN_BY_ID.has(cleaned)) {
        throw createBadRequestError(
          `Cannot use built-in playbook slug "${cleaned}".`,
          'BUILTIN_PLAYBOOK_IMMUTABLE'
        );
      }
      const existingBySlug = findCustomRaw(cleaned);
      if (existingBySlug && String(existingBySlug.id) !== targetId) {
        throw createBadRequestError(
          `Playbook slug "${cleaned}" is already in use.`,
          'DUPLICATE_PLAYBOOK_SLUG'
        );
      }
      return cleaned;
    }

    const base = slugify(name) || slugify(targetId) || `pb-${randomBytes(3).toString('hex')}`;
    const candidates = [base];
    for (let idx = 2; idx <= 20; idx += 1) {
      const suffix = `-${idx}`;
      const prefix = base.slice(0, Math.max(1, MAX_PLAYBOOK_SLUG_LENGTH - suffix.length));
      candidates.push(`${prefix}${suffix}`);
    }
    candidates.push(`${base.slice(0, Math.max(1, MAX_PLAYBOOK_SLUG_LENGTH - 7))}-${randomBytes(3).toString('hex')}`);

    for (const candidate of candidates) {
      if (BUILTIN_BY_SLUG.has(candidate) || BUILTIN_BY_ID.has(candidate)) continue;
      const existing = findCustomRaw(candidate);
      if (!existing || String(existing.id) === targetId) {
        return candidate;
      }
    }
    return targetId.toLowerCase();
  }

  /**
   * Retrieve a playbook by ID or slug (built-in or custom), or `null` if not found.
   * @param {string} idOrSlug
   * @returns {Playbook | null}
   */
  function getPlaybook(idOrSlug) {
    const key = typeof idOrSlug === 'string' ? idOrSlug.trim() : '';
    if (!key) return null;

    const builtin = BUILTIN_BY_ID.get(key) || BUILTIN_BY_SLUG.get(key.toLowerCase());
    if (builtin) {
      return formatBuiltinPlaybook(builtin, builtinLastRunAt.get(builtin.id) ?? null);
    }

    const row = findCustomRaw(key);
    return row ? formatCustomPlaybook(row) : null;
  }

  /**
   * List built-in playbooks followed by custom playbooks, each enriched with `variables`.
   * @returns {Playbook[]}
   */
  function listPlaybooks() {
    const customList = db
      ? db
          .prepare(
            `SELECT id, slug, name, description, steps_json, pinned, last_run_at, created_at, updated_at
             FROM playbooks
             ORDER BY pinned DESC, updated_at DESC, created_at DESC`
          )
          .all()
          .map(formatCustomPlaybook)
      : [...memoryPlaybooks.values()]
          .sort((a, b) => {
            const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
            if (pinDiff !== 0) return pinDiff;
            return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
          })
          .map(formatCustomPlaybook);

    return [
      ...BUILTIN_PLAYBOOKS.map((pb) => formatBuiltinPlaybook(pb, builtinLastRunAt.get(pb.id) ?? null)),
      ...customList
    ];
  }

  /**
   * Create or update a custom playbook.
   * @param {{
   *   id?: string,
   *   slug?: string,
   *   name: string,
   *   description?: string,
   *   steps: PlaybookStep[],
   *   pinned?: boolean
   * }} [input]
   * @returns {Playbook}
   */
  function savePlaybook({ id, slug, name, description = '', steps, pinned = false } = {}) {
    const normalizedName = typeof name === 'string' ? name.trim() : '';
    if (!normalizedName) {
      throw createBadRequestError('Playbook name must be a non-empty string.', 'INVALID_PLAYBOOK_NAME');
    }
    if (normalizedName.length > MAX_PLAYBOOK_NAME_LENGTH) {
      throw createBadRequestError(
        `Playbook name must not exceed ${MAX_PLAYBOOK_NAME_LENGTH} characters.`,
        'INVALID_PLAYBOOK_NAME'
      );
    }

    const normalizedDescription =
      typeof description === 'string' ? description.trim() : String(description ?? '').trim();
    if (normalizedDescription.length > MAX_PLAYBOOK_DESCRIPTION_LENGTH) {
      throw createBadRequestError(
        `Playbook description must not exceed ${MAX_PLAYBOOK_DESCRIPTION_LENGTH} characters.`,
        'INVALID_PLAYBOOK_DESCRIPTION'
      );
    }

    const normalizedSteps = validateSteps(steps);

    const requestedId = id === undefined || id === null ? '' : String(id).trim();
    if (requestedId) {
      if (BUILTIN_BY_ID.has(requestedId) || BUILTIN_BY_SLUG.has(requestedId.toLowerCase())) {
        throw createBadRequestError(
          `Cannot overwrite built-in playbook "${requestedId}".`,
          'BUILTIN_PLAYBOOK_IMMUTABLE'
        );
      }
      if (/[\x00-\x1f\x7f]/.test(requestedId) || requestedId.length > MAX_PLAYBOOK_ID_LENGTH) {
        throw createBadRequestError('Invalid playbook id.', 'INVALID_PLAYBOOK_ID');
      }
    }

    const targetId = requestedId || generatePlaybookId();
    const targetSlug = resolveSlug(slug, normalizedName, targetId);

    if (hasRecursiveRunStep(normalizedSteps, targetSlug, targetId)) {
      throw createBadRequestError(
        `Playbook steps cannot recursively invoke "/run ${targetSlug}".`,
        'RECURSIVE_PLAYBOOK_RUN'
      );
    }

    const existing = requestedId ? findCustomRaw(targetId) : null;
    const now = new Date().toISOString();
    const createdAt = existing?.created_at ? String(existing.created_at) : now;
    const updatedAt = now;
    const lastRunAt = existing?.last_run_at ?? null;
    const normalizedPinned = Boolean(pinned);

    if (db) {
      db.prepare(
        `INSERT INTO playbooks (
           id, slug, name, description, steps_json, pinned, last_run_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           slug = excluded.slug,
           name = excluded.name,
           description = excluded.description,
           steps_json = excluded.steps_json,
           pinned = excluded.pinned,
           updated_at = excluded.updated_at`
      ).run(
        targetId,
        targetSlug,
        normalizedName,
        normalizedDescription,
        JSON.stringify(normalizedSteps),
        normalizedPinned ? 1 : 0,
        lastRunAt,
        createdAt,
        updatedAt
      );
    } else {
      memoryPlaybooks.set(targetId, {
        id: targetId,
        slug: targetSlug,
        name: normalizedName,
        description: normalizedDescription,
        steps_json: JSON.stringify(normalizedSteps),
        pinned: normalizedPinned ? 1 : 0,
        last_run_at: lastRunAt,
        created_at: createdAt,
        updated_at: updatedAt
      });
    }

    return /** @type {Playbook} */ (getPlaybook(targetId));
  }

  /**
   * Delete a custom playbook by ID. Rejects deleting built-in playbooks.
   * @param {string} id
   * @returns {{ ok: true, deleted: boolean, id: string }}
   */
  function deletePlaybook(id) {
    const targetId = id === undefined || id === null ? '' : String(id).trim();
    if (
      targetId &&
      (BUILTIN_BY_ID.has(targetId) || BUILTIN_BY_SLUG.has(targetId.toLowerCase()))
    ) {
      throw createBadRequestError(
        `Cannot delete built-in playbook "${targetId}".`,
        'BUILTIN_PLAYBOOK_IMMUTABLE'
      );
    }
    if (!targetId) {
      return { ok: true, deleted: false, id: '' };
    }

    if (db) {
      const result = db.prepare('DELETE FROM playbooks WHERE id = ?').run(targetId);
      return { ok: true, deleted: Number(result?.changes || 0) > 0, id: targetId };
    }

    const deleted = memoryPlaybooks.delete(targetId);
    return { ok: true, deleted, id: targetId };
  }

  /**
   * Update `last_run_at` for a built-in or custom playbook by ID or slug.
   * @param {string} idOrSlug
   * @returns {Playbook | null}
   */
  function markRun(idOrSlug) {
    const key = typeof idOrSlug === 'string' ? idOrSlug.trim() : '';
    if (!key) return null;

    const now = new Date().toISOString();
    const builtin = BUILTIN_BY_ID.get(key) || BUILTIN_BY_SLUG.get(key.toLowerCase());
    if (builtin) {
      builtinLastRunAt.set(builtin.id, now);
      return formatBuiltinPlaybook(builtin, now);
    }

    const existing = findCustomRaw(key);
    if (!existing) return null;

    if (db) {
      db.prepare('UPDATE playbooks SET last_run_at = ? WHERE id = ?').run(now, existing.id);
    } else {
      existing.last_run_at = now;
    }
    return getPlaybook(String(existing.id));
  }

  /**
   * Execute a playbook `check` shell step safely inside `workspaceRoot` with secret redaction.
   * @param {{
   *   workspaceRoot: string,
   *   command: string,
   *   timeoutMs?: number,
   *   signal?: AbortSignal
   * }} options
   * @returns {Promise<{
   *   ok: boolean,
   *   exitCode: number | null,
   *   stdout: string,
   *   stderr: string,
   *   durationMs: number,
   *   timedOut: boolean,
   *   aborted: boolean
   * }>}
   */
  async function runCheckStep({ workspaceRoot, command, timeoutMs = 20000, signal } = /** @type {any} */ ({})) {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
      throw createBadRequestError('workspaceRoot must be a non-empty string.', 'INVALID_WORKSPACE_ROOT');
    }
    if (typeof command !== 'string' || !command.trim()) {
      throw createBadRequestError('Check command must be a non-empty string.', 'INVALID_COMMAND');
    }

    const blockedReason = findCatastrophicCommandReason(command);
    if (blockedReason) {
      throw createBadRequestError(blockedReason, 'CATASTROPHIC_COMMAND');
    }

    const result = await runTerminalCommand(workspaceRoot, command, {
      timeoutMs,
      signal
    });

    return {
      ok: result.exitCode === 0 && !result.timedOut && !result.aborted,
      exitCode: result.exitCode,
      stdout: redactSecrets(result.stdout),
      stderr: redactSecrets(result.stderr),
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      aborted: result.aborted
    };
  }

  return {
    listPlaybooks,
    getPlaybook,
    savePlaybook,
    deletePlaybook,
    markRun,
    runCheckStep
  };
}
