// Layer 3 runtime module: parameterized prompt template library with SQLite + in-memory persistence.
// Zero external npm dependencies (Node built-ins only).
import { randomBytes } from 'node:crypto';

const TEMPLATE_VARIABLE_RE = /\{\{\s*([a-zA-Z0-9_.-]{1,48})\s*\}\}/g;
const MAX_TEMPLATE_NAME_LENGTH = 80;
const MAX_TEMPLATE_CONTENT_LENGTH = 16000;
const MAX_TEMPLATE_ID_LENGTH = 64;

/**
 * @typedef {Object} PromptTemplate
 * @property {string} id
 * @property {string} name
 * @property {string} category
 * @property {string} description
 * @property {string} content
 * @property {string[]} tags
 * @property {boolean} isPersona
 * @property {boolean} builtin
 * @property {string[]} variables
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
 * Extract deduplicated `{{varName}}` variable names in order of first appearance.
 * @param {string} content
 * @returns {string[]}
 */
export function extractTemplateVariables(content) {
  if (typeof content !== 'string' || !content) return [];
  const seen = new Set();
  const re = new RegExp(TEMPLATE_VARIABLE_RE.source, 'g');
  let match;
  while ((match = re.exec(content)) !== null) {
    seen.add(match[1]);
  }
  return [...seen];
}

/**
 * Render a prompt template by replacing `{{varName}}` placeholders with provided values.
 * Placeholders whose keys are omitted, undefined, or null remain intact.
 * @param {string} content
 * @param {Record<string, unknown>} [values]
 * @returns {string}
 */
export function renderPromptTemplate(content, values = {}) {
  const source = typeof content === 'string' ? content : String(content ?? '');
  if (!source) return '';
  const map = values && typeof values === 'object' ? values : {};
  return source.replace(TEMPLATE_VARIABLE_RE, (fullMatch, name) => {
    if (!Object.prototype.hasOwnProperty.call(map, name)) return fullMatch;
    const value = map[name];
    if (value === undefined || value === null) return fullMatch;
    return String(value);
  });
}

/**
 * Freeze a built-in template definition and attach derived read-only metadata.
 * @param {Omit<PromptTemplate, 'builtin' | 'variables'>} spec
 * @returns {Readonly<PromptTemplate>}
 */
function defineBuiltinTemplate(spec) {
  return Object.freeze({
    id: spec.id,
    name: spec.name,
    category: spec.category,
    description: spec.description,
    content: spec.content,
    tags: /** @type {string[]} */ (Object.freeze([...spec.tags])),
    isPersona: Boolean(spec.isPersona),
    builtin: true,
    variables: /** @type {string[]} */ (Object.freeze(extractTemplateVariables(spec.content)))
  });
}

/** @type {readonly Readonly<PromptTemplate>[]} */
export const BUILTIN_PROMPT_TEMPLATES = Object.freeze([
  defineBuiltinTemplate({
    id: 'builtin-dev-implement',
    name: '功能实现与重构 / Implement & Refactor',
    category: 'dev',
    description: '围绕目标文件与需求完成最小侵入式实现或重构，保持现有风格与边界安全。',
    tags: ['dev', 'implement', 'refactor'],
    isPersona: false,
    content: [
      '请基于项目现有架构与代码风格，在 `{{file}}` 中实现或重构以下目标：{{topic}}。',
      '',
      '要求 / Requirements:',
      '1. 先阅读相关上下文与调用方，避免重复逻辑或破坏既有接口契约。',
      '2. 保持改动最小且内聚，补充必要的 JSDoc 与关键边界校验。',
      '3. 完成后运行对应的语法检查或测试命令并汇报验证结果。'
    ].join('\n')
  }),
  defineBuiltinTemplate({
    id: 'builtin-dev-tests',
    name: '边界测试补全 / Unit Tests & Edge Cases',
    category: 'dev',
    description: '为指定模块设计并补充覆盖正常路径与异常边界的自动化测试。',
    tags: ['dev', 'testing', 'edge-cases'],
    isPersona: false,
    content: [
      '请针对 `{{file}}` 的核心逻辑（聚焦：{{topic}}）梳理测试矩阵并补充单元测试。',
      '',
      '覆盖维度 / Coverage Checklist:',
      '- 正常输入与默认值路径 (Happy path & defaults)',
      '- 空值、非法类型、越界长度与并发/幂等边界 (Null, invalid, boundary & idempotency)',
      '- 失败分支与规范化错误码/状态码断言 (Error paths & status codes)'
    ].join('\n')
  }),
  defineBuiltinTemplate({
    id: 'builtin-review-security',
    name: '代码与安全审查 / Code & Security Review',
    category: 'review',
    description: '按高标准审查指定文件的正确性、安全风险、资源泄漏与可维护性问题。',
    tags: ['review', 'security', 'quality'],
    isPersona: false,
    content: [
      '请对 `{{file}}` 进行全面 Code Review 与安全审计 / Perform a thorough code & security review:',
      '',
      '重点检查 / Focus Areas:',
      '1. Correctness & Edge Cases: 空值、异步竞态、未捕获异常、状态不一致。',
      '2. Security & Input Validation: 路径穿越、注入风险、权限校验、敏感信息泄露。',
      '3. Maintainability: 重复代码、过深嵌套、冗余依赖及与项目架构规则的偏离。',
      '',
      '请按严重程度（Critical / High / Medium / Low）列出具体行号与可落地的修复建议。'
    ].join('\n')
  }),
  defineBuiltinTemplate({
    id: 'builtin-arch-tradeoffs',
    name: '架构与权衡分析 / Architecture & Trade-offs',
    category: 'arch',
    description: '对比多种技术方案的复杂度、耦合度、演进成本与回滚策略。',
    tags: ['arch', 'design', 'tradeoffs'],
    isPersona: false,
    content: [
      '请围绕主题「{{topic}}」（相关模块：`{{file}}`）进行架构设计与技术方案权衡分析。',
      '',
      '输出结构 / Deliverables:',
      '1. 约束与目标 (Constraints & Goals)：明确分层边界、持久化与兼容性约束。',
      '2. 候选方案对比 (Options Comparison)：列出 2-3 个可行方案的优缺点与复杂度。',
      '3. 推荐方案与演进路径 (Recommendation & Migration)：给出模块划分、接口签名与回滚策略。'
    ].join('\n')
  }),
  defineBuiltinTemplate({
    id: 'builtin-debug-rootcause',
    name: '根因定位与修复 / Root-Cause Debugging',
    category: 'debug',
    description: '根据报错信息与可疑文件追踪调用链，定位根因而非掩盖症状。',
    tags: ['debug', 'root-cause', 'triage'],
    isPersona: false,
    content: [
      '请排查并定位以下异常的根本原因 / Diagnose and fix the root cause:',
      '',
      '- 错误信息 / Error: `{{error}}`',
      '- 关联文件 / Suspected File: `{{file}}`',
      '',
      '排查步骤 / Steps:',
      '1. 沿调用链复现并定位触发条件，区分表象与根因。',
      '2. 说明为何会发生该问题，以及修复方案为何安全且不引入回归。',
      '3. 给出修复代码并验证原失败场景恢复正常。'
    ].join('\n')
  }),
  defineBuiltinTemplate({
    id: 'builtin-debug-perf',
    name: '性能与并发排查 / Perf & Concurrency Triage',
    category: 'debug',
    description: '定位延迟毛刺、内存增长、锁争用或异步并发异常问题。',
    tags: ['debug', 'performance', 'concurrency'],
    isPersona: false,
    content: [
      '请分析「{{topic}}」场景下的性能瓶颈或并发异常（现象/报错：`{{error}}`）。',
      '',
      '分析视角 / Diagnostic Lens:',
      '- 热路径 I/O、重复计算、N+1 查询与大对象分配',
      '- 异步竞态、未释放定时器/句柄与背压失控',
      '- 给出可量化的优化方案与验证指标 (Latency / Memory / Throughput)。'
    ].join('\n')
  }),
  defineBuiltinTemplate({
    id: 'builtin-persona-staff',
    name: '务实首席工程师 / Pragmatic Staff Engineer',
    category: 'persona',
    description: '切换为重落地、少空谈、先看代码再下判断的资深工程师协作风格。',
    tags: ['persona', 'staff', 'pragmatic'],
    isPersona: true,
    content: [
      '请切换至【务实首席工程师 / Pragmatic Staff Engineer】对话风格：',
      '- Evidence-first: 先核查真实文件与测试结果，不臆测未读代码。',
      '- Minimal & Clean: 优先选择简单、可维护、零冗余依赖的实现，避免过度设计。',
      '- Direct & Concise: 结论先行，明确指出风险、假设与下一步可验证动作。'
    ].join('\n')
  }),
  defineBuiltinTemplate({
    id: 'builtin-persona-auditor',
    name: '严苛安全与稳定性审计员 / Strict Reliability Auditor',
    category: 'persona',
    description: '切换为对抗性思维，专注重放边界漏洞、故障模式与防御性加固。',
    tags: ['persona', 'security', 'reliability'],
    isPersona: true,
    content: [
      '请切换至【严苛安全与稳定性审计员 / Strict Reliability Auditor】对话风格：',
      '- Adversarial Mindset: 主动假设输入恶意、磁盘已满、网络超时与并发重入。',
      '- Defense in Depth: 严格校验边界、路径安全、权限隔离与错误收敛。',
      '- Zero Hand-waving: 对每一处潜在缺陷给出具体触发路径与可验证的加固方案。'
    ].join('\n')
  })
]);

const BUILTIN_TEMPLATE_MAP = new Map(BUILTIN_PROMPT_TEMPLATES.map((tpl) => [tpl.id, tpl]));

/**
 * Clone a built-in template into a fresh plain object with derived variables.
 * @param {Readonly<PromptTemplate>} tpl
 * @returns {PromptTemplate}
 */
function formatBuiltinTemplate(tpl) {
  return {
    id: tpl.id,
    name: tpl.name,
    category: tpl.category,
    description: tpl.description,
    content: tpl.content,
    tags: [...tpl.tags],
    isPersona: Boolean(tpl.isPersona),
    builtin: true,
    variables: extractTemplateVariables(tpl.content)
  };
}

/**
 * Parse serialized tags JSON safely.
 * @param {unknown} raw
 * @returns {string[]}
 */
function parseTagsJson(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item ?? '').trim()).filter(Boolean);
  }
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => String(item ?? '').trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Normalize an incoming tags list into a deduplicated string array.
 * @param {unknown} tags
 * @returns {string[]}
 */
function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  for (const raw of tags) {
    const tag = String(raw ?? '').trim();
    if (tag) seen.add(tag);
  }
  return [...seen];
}

/**
 * Format a custom DB row or in-memory record into a PromptTemplate object.
 * @param {Record<string, any>} row
 * @returns {PromptTemplate}
 */
function formatCustomRecord(row) {
  const content = String(row.content ?? '');
  return {
    id: String(row.id),
    name: String(row.name),
    category: String(row.category || 'custom'),
    description: String(row.description ?? ''),
    content,
    tags: parseTagsJson(row.tags_json ?? row.tags),
    isPersona: Boolean(row.is_persona ?? row.isPersona),
    builtin: false,
    variables: extractTemplateVariables(content),
    createdAt: String(row.created_at ?? row.createdAt ?? ''),
    updatedAt: String(row.updated_at ?? row.updatedAt ?? '')
  };
}

/**
 * Create a prompt template library backed by SQLite (`dbHandle.db`) or an in-memory Map fallback.
 * @param {{ dbHandle?: { db?: import('node:sqlite').DatabaseSync } | null }} [options]
 */
export function createPromptLibrary({ dbHandle = null } = {}) {
  const db =
    dbHandle?.db &&
    typeof dbHandle.db.exec === 'function' &&
    typeof dbHandle.db.prepare === 'function'
      ? dbHandle.db
      : null;

  /** @type {Map<string, PromptTemplate>} */
  const memoryTemplates = new Map();

  if (db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS prompt_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        is_persona INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  /**
   * Generate a unique `pt_<8-hex>` custom template ID.
   * @returns {string}
   */
  function generateTemplateId() {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = `pt_${randomBytes(4).toString('hex')}`;
      if (BUILTIN_TEMPLATE_MAP.has(candidate)) continue;
      if (!getTemplate(candidate)) return candidate;
    }
    return `pt_${randomBytes(6).toString('hex')}`;
  }

  /**
   * Retrieve a template by ID (custom or built-in), or `null` if not found.
   * @param {string} id
   * @returns {PromptTemplate | null}
   */
  function getTemplate(id) {
    const targetId = typeof id === 'string' ? id.trim() : '';
    if (!targetId) return null;
    const builtin = BUILTIN_TEMPLATE_MAP.get(targetId);
    if (builtin) return formatBuiltinTemplate(builtin);

    if (db) {
      const row = db
        .prepare(
          `SELECT id, name, category, description, content, tags_json, is_persona, created_at, updated_at
           FROM prompt_templates WHERE id = ?`
        )
        .get(targetId);
      return row ? formatCustomRecord(row) : null;
    }

    const saved = memoryTemplates.get(targetId);
    return saved ? formatCustomRecord(saved) : null;
  }

  /**
   * List built-in and saved custom templates with optional category and search query filters.
   * @param {{ category?: string, query?: string }} [filters]
   * @returns {PromptTemplate[]}
   */
  function listTemplates({ category, query } = {}) {
    /** @type {PromptTemplate[]} */
    const customList = db
      ? db
          .prepare(
            `SELECT id, name, category, description, content, tags_json, is_persona, created_at, updated_at
             FROM prompt_templates
             ORDER BY updated_at DESC, created_at DESC`
          )
          .all()
          .map(formatCustomRecord)
      : [...memoryTemplates.values()]
          .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
          .map(formatCustomRecord);

    let items = [
      ...BUILTIN_PROMPT_TEMPLATES.map(formatBuiltinTemplate),
      ...customList
    ];

    const categoryFilter = typeof category === 'string' ? category.trim().toLowerCase() : '';
    if (categoryFilter) {
      items = items.filter((tpl) => tpl.category.toLowerCase() === categoryFilter);
    }

    const queryFilter = typeof query === 'string' ? query.trim().toLowerCase() : '';
    if (queryFilter) {
      items = items.filter((tpl) => {
        const haystack = [
          tpl.id,
          tpl.name,
          tpl.category,
          tpl.description,
          tpl.content,
          ...tpl.tags
        ]
          .join('\n')
          .toLowerCase();
        return haystack.includes(queryFilter);
      });
    }

    return items;
  }

  /**
   * Create or update a custom prompt template.
   * @param {{
   *   id?: string,
   *   name: string,
   *   category?: string,
   *   description?: string,
   *   content: string,
   *   tags?: string[],
   *   isPersona?: boolean
   * }} [input]
   * @returns {PromptTemplate}
   */
  function saveTemplate({
    id,
    name,
    category = 'custom',
    description = '',
    content,
    tags = [],
    isPersona = false
  } = {}) {
    const normalizedName = typeof name === 'string' ? name.trim() : '';
    if (!normalizedName) {
      throw createBadRequestError('Template name must be a non-empty string.', 'INVALID_TEMPLATE_NAME');
    }
    if (normalizedName.length > MAX_TEMPLATE_NAME_LENGTH) {
      throw createBadRequestError(
        `Template name must not exceed ${MAX_TEMPLATE_NAME_LENGTH} characters.`,
        'INVALID_TEMPLATE_NAME'
      );
    }

    const rawContent = typeof content === 'string' ? content : '';
    if (!rawContent.trim()) {
      throw createBadRequestError('Template content must be a non-empty string.', 'INVALID_TEMPLATE_CONTENT');
    }
    if (rawContent.length > MAX_TEMPLATE_CONTENT_LENGTH) {
      throw createBadRequestError(
        `Template content must not exceed ${MAX_TEMPLATE_CONTENT_LENGTH} characters.`,
        'INVALID_TEMPLATE_CONTENT'
      );
    }

    const requestedId = id === undefined || id === null ? '' : String(id).trim();
    if (requestedId) {
      if (BUILTIN_TEMPLATE_MAP.has(requestedId)) {
        throw createBadRequestError(
          `Cannot overwrite built-in template "${requestedId}".`,
          'BUILTIN_TEMPLATE_IMMUTABLE'
        );
      }
      if (/[\x00-\x1f\x7f]/.test(requestedId) || requestedId.length > MAX_TEMPLATE_ID_LENGTH) {
        throw createBadRequestError('Invalid template id.', 'INVALID_TEMPLATE_ID');
      }
    }

    const targetId = requestedId || generateTemplateId();
    const normalizedCategory =
      typeof category === 'string' && category.trim() ? category.trim().toLowerCase() : 'custom';
    const normalizedDescription =
      typeof description === 'string' ? description.trim() : String(description ?? '').trim();
    const normalizedTags = normalizeTags(tags);
    const normalizedIsPersona = Boolean(isPersona);

    const now = new Date().toISOString();
    const existing = getTemplate(targetId);
    const createdAt = existing && !existing.builtin && existing.createdAt ? existing.createdAt : now;
    const updatedAt = now;

    if (db) {
      db.prepare(
        `INSERT INTO prompt_templates (
           id, name, category, description, content, tags_json, is_persona, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           category = excluded.category,
           description = excluded.description,
           content = excluded.content,
           tags_json = excluded.tags_json,
           is_persona = excluded.is_persona,
           updated_at = excluded.updated_at`
      ).run(
        targetId,
        normalizedName,
        normalizedCategory,
        normalizedDescription,
        rawContent,
        JSON.stringify(normalizedTags),
        normalizedIsPersona ? 1 : 0,
        createdAt,
        updatedAt
      );
    } else {
      memoryTemplates.set(targetId, {
        id: targetId,
        name: normalizedName,
        category: normalizedCategory,
        description: normalizedDescription,
        content: rawContent,
        tags: normalizedTags,
        isPersona: normalizedIsPersona,
        builtin: false,
        variables: extractTemplateVariables(rawContent),
        createdAt,
        updatedAt
      });
    }

    return /** @type {PromptTemplate} */ (getTemplate(targetId));
  }

  /**
   * Delete a custom prompt template by ID. Rejects deleting built-in templates.
   * @param {string} id
   * @returns {{ ok: true, deleted: boolean, id: string }}
   */
  function deleteTemplate(id) {
    const targetId = id === undefined || id === null ? '' : String(id).trim();
    if (targetId && BUILTIN_TEMPLATE_MAP.has(targetId)) {
      throw createBadRequestError(
        `Cannot delete built-in template "${targetId}".`,
        'BUILTIN_TEMPLATE_IMMUTABLE'
      );
    }
    if (!targetId) {
      return { ok: true, deleted: false, id: '' };
    }

    if (db) {
      const result = db.prepare('DELETE FROM prompt_templates WHERE id = ?').run(targetId);
      return { ok: true, deleted: Number(result?.changes || 0) > 0, id: targetId };
    }

    const deleted = memoryTemplates.delete(targetId);
    return { ok: true, deleted, id: targetId };
  }

  return {
    listTemplates,
    getTemplate,
    saveTemplate,
    deleteTemplate
  };
}
