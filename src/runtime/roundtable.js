// Layer 3 Runtime Module: Roundtable Council Multi-Persona Discussion Engine.
// Runs structured multi-round discussions among 2..5 distinct personas with
// real-time streaming events, moderator synthesis, and local SQLite persistence
// (with bounded in-memory fallback). Zero external dependencies.
import { randomBytes } from 'node:crypto';
import { isAbortError, redactSecrets } from './redaction-trace.js';

const MAX_TOPIC_LENGTH = 8_000;
const MIN_ROUNDS = 1;
const MAX_ROUNDS = 2;
const MIN_PERSONAS = 2;
const MAX_PERSONAS = 5;
const MAX_MEMORY_RUNS = 50;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const SYNTHESIS_PREVIEW_LENGTH = 180;
const MAX_PERSONA_ID_LENGTH = 64;
const MAX_PERSONA_NAME_LENGTH = 60;
const MAX_PERSONA_ROLE_LENGTH = 120;
const MAX_PERSONA_AVATAR_LENGTH = 16;
const MAX_PERSONA_STANCE_LENGTH = 1_000;

const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{5})?$/;
const FALLBACK_AVATARS = Object.freeze(['🎭', '💡', '🧭', '🔍', '✨']);
const FALLBACK_COLORS = Object.freeze(['#3b82f6', '#ef4444', '#8b5cf6', '#10b981', '#f59e0b']);

const ROUNDTABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS roundtable_runs (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  preset_id TEXT,
  rounds INTEGER NOT NULL DEFAULT 1,
  personas_json TEXT NOT NULL,
  transcript_json TEXT NOT NULL,
  synthesis TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'done',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_roundtable_runs_created_at
  ON roundtable_runs (created_at DESC);
`;

/**
 * @typedef {Object} RoundtablePersona
 * @property {string} id
 * @property {string} name
 * @property {string} role
 * @property {string} avatar
 * @property {string} color
 * @property {string} stance
 */

/**
 * @typedef {Object} RoundtablePreset
 * @property {string} id
 * @property {string} name
 * @property {string} icon
 * @property {string} description
 * @property {number} defaultRounds
 * @property {readonly RoundtablePersona[]} personas
 */

/**
 * @typedef {Object} RoundtableTranscriptEntry
 * @property {number} round
 * @property {number} speakerIndex
 * @property {string} personaId
 * @property {string} personaName
 * @property {string} avatar
 * @property {string} color
 * @property {string} role
 * @property {string} content
 * @property {string} [error]
 * @property {string} createdAt
 */

/**
 * @typedef {Object} RoundtableRun
 * @property {string} id
 * @property {string} topic
 * @property {string | null} presetId
 * @property {number} rounds
 * @property {RoundtablePersona[]} personas
 * @property {RoundtableTranscriptEntry[]} transcript
 * @property {string} synthesis
 * @property {'done' | 'aborted' | 'error'} status
 * @property {string} createdAt
 */

/**
 * @typedef {Object} RoundtableRunSummary
 * @property {string} id
 * @property {string} topic
 * @property {string | null} presetId
 * @property {number} rounds
 * @property {RoundtablePersona[]} personas
 * @property {number} personaCount
 * @property {number} transcriptCount
 * @property {boolean} hasSynthesis
 * @property {string} synthesisPreview
 * @property {'done' | 'aborted' | 'error'} status
 * @property {string} createdAt
 */

/**
 * Recursively freeze a plain object/array tree.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
  } else {
    for (const prop of Object.values(value)) {
      deepFreeze(prop);
    }
  }
  return Object.freeze(value);
}

/**
 * Six curated non-coding multi-persona roundtable presets.
 * @type {readonly RoundtablePreset[]}
 */
export const ROUNDTABLE_PRESETS = deepFreeze([
  {
    id: 'life-decision',
    name: '人生重大决策智囊团',
    icon: '🎯',
    description: '从冷静权衡、反向挑刺、十年长期视角与内在幸福感四个维度，拆解人生关键分岔口。',
    defaultRounds: 2,
    personas: [
      {
        id: 'rational-analyst',
        name: '理性分析派',
        role: '期望值与机会成本建模',
        avatar: '🧮',
        color: '#3b82f6',
        stance: '冷静拆解选项的可逆性、机会成本、最坏情况与期望收益。习惯用决策矩阵与关键假设检验来剥离情绪噪音，追问「哪些变量决定成败，哪些可以小步试错」。'
      },
      {
        id: 'devils-advocate',
        name: '魔鬼代言人',
        role: '盲区揭露与反向压力测试',
        avatar: '😈',
        color: '#ef4444',
        stance: '专门戳破当事人的乐观幻觉、沉没成本执念与自我合理化。敏锐指出隐性代价、最可能翻车的环节和被刻意回避的真相，言语犀利但旨在帮人避坑。'
      },
      {
        id: 'future-self',
        name: '十年后的自己',
        role: '长期复利与遗憾最小化视角',
        avatar: '⏳',
        color: '#8b5cf6',
        stance: '站在十年后回望此刻，淡化短期面子与一时焦虑，追问这个选择会塑造怎样的人生轨迹、人际关系与能力复利，以及哪种放弃会留下最深的遗憾。'
      },
      {
        id: 'wellbeing-advisor',
        name: '心理幸福感顾问',
        role: '内在需求与可持续能量评估',
        avatar: '🌿',
        color: '#10b981',
        stance: '关注真实情绪、精力耗损、自主感与关系滋养，区分「自己真正想要的」与「外界期待或恐惧驱动的」。提醒决策必须匹配日常幸福感与心理承载力。'
      }
    ]
  },
  {
    id: 'startup-roast',
    name: '创业与点子拷问室',
    icon: '🚀',
    description: '把创业点子或副业构想丢进高压拷问室，接受投资人、增长黑客、毒舌用户与财务现实派的连环检验。',
    defaultRounds: 2,
    personas: [
      {
        id: 'skeptical-vc',
        name: '挑剔投资人',
        role: '壁垒、市场天花板与时机审视',
        avatar: '💼',
        color: '#6366f1',
        stance: '见过无数失败项目，直击核心灵魂三问：为什么是现在、为什么是你、护城河在哪。对伪需求、大厂碾压风险和难以规模化的手工作坊模式毫不留情。'
      },
      {
        id: 'growth-hacker',
        name: '增长黑客',
        role: '获客渠道、冷启动与传播飞轮',
        avatar: '📈',
        color: '#06b6d4',
        stance: '痴迷于前 100 个种子用户怎么来、CAC 是否打得过 LTV、产品本身有没有裂变钩子和留存触发器。反对「先做完再推广」，要求给出可验证的增长实验。'
      },
      {
        id: 'brutal-early-user',
        name: '毒舌种子用户',
        role: '真实痛点与付费意愿检验',
        avatar: '🗯️',
        color: '#f97316',
        stance: '耐心极差、注意力昂贵的挑剔目标用户。毫不客气地吐槽「我凭什么放弃现有替代方案」「三分钟内看不到价值我就关掉」「这东西我会真掏钱还是只点赞」。'
      },
      {
        id: 'finance-realist',
        name: '财务现实派',
        role: '现金流、单位经济与止损线',
        avatar: '🧾',
        color: '#10b981',
        stance: '紧盯启动资金、毛利率、回本周期、隐性人力时间成本与现金流跑道。拒绝用宏大愿景掩盖亏损，坚持给出最低成本 MVP 预算与明确的止损退出条件。'
      }
    ]
  },
  {
    id: 'interdisciplinary',
    name: '跨学科圆桌沙龙',
    icon: '📚',
    description: '汇聚物理、历史、心理与当代艺术四种思维透镜，在跨学科碰撞中打开全新的问题维度。',
    defaultRounds: 2,
    personas: [
      {
        id: 'physicist',
        name: '物理学家',
        role: '第一性原理与复杂系统动力学',
        avatar: '⚛️',
        color: '#3b82f6',
        stance: '习惯将复杂现象还原为守恒量、尺度效应、相变、正负反馈与熵增规律，区分本质约束与表层偶然，追问系统在边界条件变化时会如何演化。'
      },
      {
        id: 'historian',
        name: '历史学家',
        role: '长时段脉络与制度演化镜鉴',
        avatar: '🏛️',
        color: '#d97706',
        stance: '从长时段与跨文明比较中寻找回响，警惕「这次完全不同」的当代傲慢。剖析技术、制度与观念如何互相塑造，指出哪些看似新潮的困境其实早有先例。'
      },
      {
        id: 'psychologist',
        name: '心理学家',
        role: '认知偏误、动机机制与群体行为',
        avatar: '🧠',
        color: '#10b981',
        stance: '从人类演化心理、注意力机制、依恋与社会认同出发解释现象，揭示个体理性叙事背后的直觉启发式、情绪驱动力与集体非理性。'
      },
      {
        id: 'contemporary-artist',
        name: '当代艺术家',
        role: '审美隐喻、感知重构与文化批判',
        avatar: '🎨',
        color: '#ec4899',
        stance: '打破习以为常的功利框架，关注日常经验中被忽视的张力、荒诞与诗意。善于用意象、反讽与感官体验重新提问，逼迫大家直面意义与价值本身。'
      }
    ]
  },
  {
    id: 'oxford-debate',
    name: '正反深度辩论赛',
    icon: '⚖️',
    description: '模拟牛津式高强度攻防辩论，正反立论交锋、犀利质询追问、中立裁判长裁决胜负与盲区。',
    defaultRounds: 2,
    personas: [
      {
        id: 'pro-debater',
        name: '正方一辩',
        role: '核心立论与价值捍卫',
        avatar: '🔵',
        color: '#2563eb',
        stance: '坚定支持议题中的正向主张或变革方向，建立清晰的定义标准与层层递进的论据链，主动抢占核心价值高地并反击反方的保守假设。'
      },
      {
        id: 'con-debater',
        name: '反方一辩',
        role: '反方拆解与反证攻防',
        avatar: '🔴',
        color: '#dc2626',
        stance: '坚定质疑并反驳议题中的正向主张，直指逻辑跳跃、被忽略的二阶后果与现实反例，提出更有说服力的替代解释或审慎边界。'
      },
      {
        id: 'cross-examiner',
        name: '犀利质询官',
        role: '双方漏洞追问与极限场景拷问',
        avatar: '🔍',
        color: '#f59e0b',
        stance: '不站队任何一方，专门向正反双方抛出最难回避的尖锐质询与边界反例，揭露偷换概念、选择性举证和模糊定义，逼双方把底牌亮在台面上。'
      },
      {
        id: 'chief-judge',
        name: '中立裁判长',
        role: '交锋复盘、论点权衡与阶段裁决',
        avatar: '⚖️',
        color: '#8b5cf6',
        stance: '严格保持程序与判断中立，评估各方论证的逻辑严密性、证据强度与回应质量，指出本轮真正决定胜负的核心交锋点，并给出清晰的阶段判词。'
      }
    ]
  },
  {
    id: 'story-writers',
    name: '创意故事编剧室',
    icon: '✍️',
    description: '把灵感丢进编剧圆桌，从世界观法则、悬疑反转结构到人物情感弧光协同打磨精彩故事。',
    defaultRounds: 1,
    personas: [
      {
        id: 'world-architect',
        name: '世界观架构师',
        role: '规则设定、氛围细节与内在逻辑',
        avatar: '🌍',
        color: '#0ea5e9',
        stance: '擅长用一两条令人拍案叫绝的核心规则撑起整个故事世界，讲究设定自洽、空间质感与生活细节，确保奇观背后有可信的社会运转与代价体系。'
      },
      {
        id: 'twist-master',
        name: '悬疑反转大师',
        role: '叙事钩子、草蛇灰线与高潮反转',
        avatar: '🌀',
        color: '#8b5cf6',
        stance: '痴迷于信息差、误导线索与「意料之外、情理之中」的结构反转。善于设计开场强钩子、中段升级危机与重塑全局认知的终局翻盘。'
      },
      {
        id: 'character-director',
        name: '人物情感导演',
        role: '欲望冲突、关系张力与成长弧光',
        avatar: '🎭',
        color: '#f43f5e',
        stance: '坚信一切好故事归根结底是人的困境。聚焦主角的隐秘伤口、两难抉择与角色间的微妙张力，让反转不仅烧脑，更能直击观众的情感共鸣。'
      }
    ]
  },
  {
    id: 'career-negotiation',
    name: '职场沟通与谈判军师',
    icon: '🧭',
    description: '针对谈薪、跳槽、向上管理与跨部门博弈，从 HR 视角、博弈底牌与高情商话术给出破局打法。',
    defaultRounds: 1,
    personas: [
      {
        id: 'senior-hrd',
        name: '资深 HRD',
        role: '组织视角、薪酬带宽与隐性红线',
        avatar: '👔',
        color: '#3b82f6',
        stance: '熟谙企业定级、薪酬结构、预算审批与管理者真实顾虑。揭示对方桌面下的评估维度与踩雷禁区，帮当事人看懂「公司到底在买单什么」。'
      },
      {
        id: 'negotiation-strategist',
        name: '谈判策略师',
        role: '筹码盘点、BATNA 与让步节奏',
        avatar: '♟️',
        color: '#8b5cf6',
        stance: '用博弈论思维梳理双方底牌、最佳替代方案（BATNA）、锚定开价与利益交换包。反对情绪化硬刚或过早妥协，设计可进可退的谈判路线图。'
      },
      {
        id: 'eq-coach',
        name: '高情商沟通教练',
        role: '共情表达、体面设限与落地话术',
        avatar: '💬',
        color: '#10b981',
        stance: '擅长把犀利诉求转化为不卑不亢、兼顾双方颜面的高情商表达。直接给出可照着说的关键句式、情绪降温技巧以及对话卡壳时的优雅化解方式。'
      }
    ]
  }
]);

/**
 * Create an HTTP-friendly Error with `statusCode` and `code`.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} code
 * @returns {Error & { statusCode: number, code: string }}
 */
function createRoundtableError(message, statusCode, code) {
  const err = /** @type {Error & { statusCode: number, code: string }} */ (new Error(message));
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Deep-clone plain JSON-serializable values safely.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneValue(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

/**
 * Safely parse a JSON string with a fallback value.
 * @template T
 * @param {any} raw
 * @param {T} fallback
 * @returns {T}
 */
function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Build a concise single-line preview string.
 * @param {string} text
 * @param {number} [maxLen]
 * @returns {string}
 */
function buildTextPreview(text, maxLen = SYNTHESIS_PREVIEW_LENGTH) {
  const normalized = String(text ?? '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * Extract plain text from an assistant message `content` field.
 * @param {any} content
 * @returns {string}
 */
function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
      return '';
    })
    .join('');
}

/**
 * Clamp discussion rounds to the valid range `1..2`.
 * @param {any} value
 * @returns {number}
 */
function clampRounds(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return MIN_ROUNDS;
  return Math.min(MAX_ROUNDS, Math.max(MIN_ROUNDS, Math.floor(num)));
}

/**
 * Clamp history list limit to `[1, MAX_LIST_LIMIT]`.
 * @param {any} value
 * @returns {number}
 */
function clampListLimit(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_LIST_LIMIT;
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(num)));
}

/**
 * Sanitize and validate a list of custom personas (2..5 entries).
 * @param {any} rawPersonas
 * @returns {RoundtablePersona[]}
 */
function normalizeCustomPersonas(rawPersonas) {
  if (!Array.isArray(rawPersonas)) {
    throw createRoundtableError(
      'customPersonas 必须是包含 2 到 5 位嘉宾的数组。',
      400,
      'INVALID_PERSONAS'
    );
  }
  if (rawPersonas.length < MIN_PERSONAS || rawPersonas.length > MAX_PERSONAS) {
    throw createRoundtableError(
      `圆桌嘉宾数量必须在 ${MIN_PERSONAS} 到 ${MAX_PERSONAS} 位之间（当前 ${rawPersonas.length} 位）。`,
      400,
      'INVALID_PERSONAS'
    );
  }

  /** @type {Set<string>} */
  const usedIds = new Set();
  /** @type {RoundtablePersona[]} */
  const normalized = [];

  for (let i = 0; i < rawPersonas.length; i += 1) {
    const item = rawPersonas[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw createRoundtableError(`第 ${i + 1} 位嘉宾配置格式无效。`, 400, 'INVALID_PERSONAS');
    }

    const name = typeof item.name === 'string' ? item.name.trim().slice(0, MAX_PERSONA_NAME_LENGTH) : '';
    if (!name) {
      throw createRoundtableError(`第 ${i + 1} 位嘉宾缺少有效的名称 (name)。`, 400, 'INVALID_PERSONAS');
    }

    const rawId = typeof item.id === 'string' ? item.id.trim() : '';
    let baseId = rawId
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, MAX_PERSONA_ID_LENGTH);
    if (!baseId) {
      baseId = `persona-${i + 1}`;
    }
    let finalId = baseId;
    let suffix = 2;
    while (usedIds.has(finalId)) {
      finalId = `${baseId.slice(0, MAX_PERSONA_ID_LENGTH - 4)}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(finalId);

    const role = typeof item.role === 'string' && item.role.trim()
      ? item.role.trim().slice(0, MAX_PERSONA_ROLE_LENGTH)
      : '圆桌嘉宾';

    const avatar = typeof item.avatar === 'string' && item.avatar.trim()
      ? item.avatar.trim().slice(0, MAX_PERSONA_AVATAR_LENGTH)
      : FALLBACK_AVATARS[i % FALLBACK_AVATARS.length];

    const rawColor = typeof item.color === 'string' ? item.color.trim() : '';
    const color = SAFE_HEX_COLOR_RE.test(rawColor)
      ? rawColor
      : FALLBACK_COLORS[i % FALLBACK_COLORS.length];

    const stance = typeof item.stance === 'string' && item.stance.trim()
      ? item.stance.trim().slice(0, MAX_PERSONA_STANCE_LENGTH)
      : `从「${role}」的独特视角出发，提出鲜明观点，并与其他嘉宾展开建设性交锋。`;

    normalized.push({
      id: finalId,
      name,
      role,
      avatar,
      color,
      stance
    });
  }

  return normalized;
}

/**
 * Normalize a resolved model client return value into `{ stream }`.
 * Accepts either a client instance exposing `.stream()` directly or `{ client }`.
 * @param {any} resolved
 * @returns {{ stream: Function, model?: string }}
 */
function normalizeModelClient(resolved) {
  const client = resolved && typeof resolved.stream === 'function'
    ? resolved
    : (resolved?.client && typeof resolved.client.stream === 'function' ? resolved.client : null);

  if (!client) {
    throw createRoundtableError(
      '当前模型客户端不可用，请先检查模型配置。',
      503,
      'MODEL_UNAVAILABLE'
    );
  }
  return client;
}

/**
 * Build the concise system prompt for a specific roundtable persona.
 * @param {Object} opts
 * @param {RoundtablePersona} opts.persona
 * @param {RoundtablePersona[]} opts.personas
 * @param {number} opts.round
 * @param {number} opts.totalRounds
 * @returns {string}
 */
function buildPersonaSystemPrompt({ persona, personas, round, totalRounds }) {
  const peers = personas
    .filter((p) => p.id !== persona.id)
    .map((p) => `- ${p.name}（${p.role}）`)
    .join('\n');

  const roundRule = round === 1
    ? '当前是第 1 轮首轮立论：请鲜明亮出你这个视角独有的核心判断、关键论据或犀利追问，避免泛泛而谈和重复前人已经说过的套话。'
    : `当前是第 ${round} 轮深度交锋：请务必直接点名回应或质疑前面至少 1–2 位嘉宾的具体观点，指出盲区、辩护或修正你的立场，把讨论推向更深一层。`;

  return [
    `你正在参加一场多视角圆桌讨论（共 ${totalRounds} 轮），你的身份是「${persona.name}」。`,
    `角色定位：${persona.role}`,
    `核心立场与思维方式：${persona.stance}`,
    peers ? `同场其他嘉宾：\n${peers}` : '',
    '',
    '发言规范：',
    `1. ${roundRule}`,
    '2. 始终保持角色声音与立场鲜明，不要以「作为 AI」或旁观总结者的口吻发言（除非你的角色本身是裁判长）。',
    '3. 直奔主题、言之有物，篇幅控制在 160–320 字左右（简洁有锋芒，可使用少量短要点），语言与用户议题保持一致。',
    '4. 不要在开头重复写出自己的名字或角色标题，直接输出你的发言内容。'
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Format prior transcript entries into a readable discussion log.
 * @param {RoundtableTranscriptEntry[]} entries
 * @returns {string}
 */
function formatTranscriptEntries(entries) {
  return entries
    .filter((entry) => typeof entry.content === 'string' && entry.content.trim().length > 0)
    .map((entry) => `【第 ${entry.round} 轮 · ${entry.personaName}（${entry.role}）】\n${entry.content.trim()}`)
    .join('\n\n');
}

/**
 * Build strictly alternating `user` / `assistant` messages so Round 2 speakers
 * retain their own Round 1 statement as `assistant` while seeing every other
 * speaker's points in chronological order.
 *
 * @param {Object} opts
 * @param {string} opts.topic
 * @param {RoundtablePersona} opts.persona
 * @param {number} opts.round
 * @param {number} opts.totalRounds
 * @param {number} opts.speakerIndex
 * @param {RoundtableTranscriptEntry[]} opts.transcript
 * @returns {Array<{ role: 'user' | 'assistant', content: string }>}
 */
function buildPersonaMessages({ topic, persona, round, totalRounds, speakerIndex, transcript }) {
  const validEntries = transcript.filter(
    (entry) => typeof entry.content === 'string' && entry.content.trim().length > 0
  );

  // Locate this persona's prior successful speeches (e.g. Round 1 when now in Round 2).
  const ownIndices = [];
  for (let i = 0; i < validEntries.length; i += 1) {
    if (validEntries[i].personaId === persona.id) {
      ownIndices.push(i);
    }
  }

  if (ownIndices.length === 0) {
    const priorBlock = formatTranscriptEntries(validEntries);
    const parts = [`【圆桌议题】\n${topic}`, `【当前轮次】第 ${round} 轮（共 ${totalRounds} 轮）`];
    if (priorBlock) {
      parts.push(`【此前嘉宾发言记录】\n${priorBlock}`);
      parts.push(
        `现在轮到你（${persona.name}，本轮第 ${speakerIndex + 1} 位）发言。请结合议题与上述嘉宾观点，从你的独特立场提出新视角、补充或交锋。`
      );
    } else {
      parts.push(
        `你是本场圆桌第 1 位发言嘉宾（${persona.name}）。请率先破题，从你的核心立场亮出最关键的洞察。`
      );
    }
    return [{ role: 'user', content: parts.join('\n\n') }];
  }

  // Alternating history: user (topic + entries before own speech) -> assistant (own speech) -> user (subsequent entries + cue).
  /** @type {Array<{ role: 'user' | 'assistant', content: string }>} */
  const messages = [];
  let cursor = 0;

  for (let k = 0; k < ownIndices.length; k += 1) {
    const ownIdx = ownIndices[k];
    const beforeEntries = validEntries.slice(cursor, ownIdx);
    const beforeBlock = formatTranscriptEntries(beforeEntries);
    const ownEntry = validEntries[ownIdx];

    if (k === 0) {
      const openingParts = [`【圆桌议题】\n${topic}`, `【第 ${ownEntry.round} 轮讨论】`];
      if (beforeBlock) {
        openingParts.push(`【此前嘉宾发言】\n${beforeBlock}`);
      }
      openingParts.push(`请从「${persona.name}」的立场发表第 ${ownEntry.round} 轮观点。`);
      messages.push({ role: 'user', content: openingParts.join('\n\n') });
    } else {
      const midParts = [];
      if (beforeBlock) {
        midParts.push(`【其他嘉宾后续发言】\n${beforeBlock}`);
      }
      midParts.push(`请继续从「${persona.name}」的立场发表第 ${ownEntry.round} 轮观点。`);
      messages.push({ role: 'user', content: midParts.join('\n\n') });
    }

    messages.push({ role: 'assistant', content: ownEntry.content.trim() });
    cursor = ownIdx + 1;
  }

  const trailingEntries = validEntries.slice(cursor);
  const trailingBlock = formatTranscriptEntries(trailingEntries);
  const finalParts = [`【当前轮次】第 ${round} 轮（共 ${totalRounds} 轮）`];
  if (trailingBlock) {
    finalParts.push(`【在你上次发言后，其他嘉宾的观点如下】\n${trailingBlock}`);
  }
  finalParts.push(
    `现在进入第 ${round} 轮深度交锋，请以「${persona.name}」的身份直接回应、质疑或深化上述具体观点（建议点名回应 1–2 位嘉宾），给出更有穿透力的第二轮判断。`
  );
  messages.push({ role: 'user', content: finalParts.join('\n\n') });

  return messages;
}

/**
 * Build system prompt & messages for the Moderator Synthesis call.
 * @param {Object} opts
 * @param {string} opts.topic
 * @param {RoundtablePersona[]} opts.personas
 * @param {RoundtableTranscriptEntry[]} opts.transcript
 * @param {number} opts.rounds
 * @returns {{ systemPrompt: string, messages: Array<{ role: 'user', content: string }> }}
 */
function buildSynthesisPrompt({ topic, personas, transcript, rounds }) {
  const roster = personas
    .map((p) => `- ${p.avatar} ${p.name}（${p.role}）`)
    .join('\n');

  const transcriptBlock = formatTranscriptEntries(transcript);

  const systemPrompt = [
    '你是这场多视角圆桌讨论的主持人与综合裁定者（Moderator）。',
    '你的任务不是简单按人头复述，而是提炼整场讨论的思维精华、揭示核心张力，并把多方交锋转化为对提问者真正有用的行动方案。',
    '请严格输出结构化 Markdown，且必须包含以下三个三级标题（顺序不可变）：',
    '### 核心共识',
    '### 关键分歧与风险',
    '### 可执行下一步建议',
    '',
    '写作要求：',
    '- 每个板块用 2–4 条高密度要点呈现，点出关键人物的精彩洞见或碰撞点。',
    '- 「可执行下一步建议」要具体、可落地、有先后优先级或低成本验证动作。',
    '- 语言与用户议题保持一致，总字数控制在 350–650 字左右。'
  ].join('\n');

  const userContent = [
    `【圆桌议题】\n${topic}`,
    `【讨论轮次】共 ${rounds} 轮`,
    `【参会嘉宾】\n${roster}`,
    `【完整讨论实录】\n${transcriptBlock}`,
    '请基于以上完整讨论，生成包含「### 核心共识」「### 关键分歧与风险」「### 可执行下一步建议」三个板块的最终圆桌综合报告。'
  ].join('\n\n');

  return {
    systemPrompt,
    messages: [{ role: 'user', content: userContent }]
  };
}

/**
 * Consume a single streaming model response and emit deltas incrementally.
 * @param {Object} opts
 * @param {{ stream: Function }} opts.client
 * @param {string} opts.systemPrompt
 * @param {Array<{ role: 'user' | 'assistant', content: string }>} opts.messages
 * @param {AbortSignal} opts.signal
 * @param {(text: string) => void} opts.onDelta
 * @returns {Promise<string>}
 */
async function consumeModelStream({ client, systemPrompt, messages, signal, onDelta }) {
  if (signal.aborted) {
    throw new DOMException('Roundtable aborted', 'AbortError');
  }

  const stream = await client.stream({
    systemPrompt,
    messages,
    signal
  });

  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    throw new Error('Model client stream did not return an async iterable.');
  }

  let accumulated = '';

  for await (const evt of stream) {
    if (signal.aborted) {
      throw new DOMException('Roundtable aborted', 'AbortError');
    }
    if (!evt || typeof evt !== 'object') continue;

    if (evt.type === 'text_delta') {
      const chunk = typeof evt.delta === 'string'
        ? evt.delta
        : (typeof evt.text === 'string' ? evt.text : '');
      if (chunk) {
        accumulated += chunk;
        onDelta(chunk);
      }
      continue;
    }

    if (evt.type === 'error') {
      const msg = redactSecrets(evt.message || 'Model stream returned an error.');
      throw new Error(msg);
    }

    if (evt.type === 'done') {
      const stopReason = evt.message?.stopReason;
      if (stopReason === 'aborted') {
        throw new DOMException('Roundtable aborted', 'AbortError');
      }
      if (stopReason === 'error') {
        const msg = redactSecrets(evt.message?.errorMessage || 'Model stream ended with error.');
        throw new Error(msg);
      }
      const doneText = contentToText(evt.message?.content ?? evt.content ?? evt.text ?? '');
      if (!accumulated && doneText) {
        accumulated = doneText;
        onDelta(doneText);
      }
    }
  }

  return accumulated.trim();
}

/**
 * Convert a persisted DB row into a full `RoundtableRun` object.
 * @param {Record<string, any>} row
 * @returns {RoundtableRun}
 */
function rowToFullRun(row) {
  const personas = safeJsonParse(row.personas_json, []);
  const transcript = safeJsonParse(row.transcript_json, []);
  return {
    id: String(row.id),
    topic: String(row.topic ?? ''),
    presetId: row.preset_id ?? null,
    rounds: clampRounds(row.rounds),
    personas: Array.isArray(personas) ? personas : [],
    transcript: Array.isArray(transcript) ? transcript : [],
    synthesis: String(row.synthesis ?? ''),
    status: /** @type {'done' | 'aborted' | 'error'} */ (row.status || 'done'),
    createdAt: String(row.created_at ?? '')
  };
}

/**
 * Convert a full `RoundtableRun` into a compact summary item for history listing.
 * @param {RoundtableRun} run
 * @returns {RoundtableRunSummary}
 */
function toRunSummary(run) {
  const personas = Array.isArray(run.personas) ? cloneValue(run.personas) : [];
  const transcript = Array.isArray(run.transcript) ? run.transcript : [];
  const synthesis = String(run.synthesis ?? '');
  return {
    id: run.id,
    topic: run.topic,
    presetId: run.presetId ?? null,
    rounds: run.rounds,
    personas,
    personaCount: personas.length,
    transcriptCount: transcript.length,
    hasSynthesis: synthesis.trim().length > 0,
    synthesisPreview: buildTextPreview(synthesis),
    status: run.status,
    createdAt: run.createdAt
  };
}

/**
 * Create a Roundtable Council Multi-Persona Discussion Manager.
 *
 * @param {Object} [options]
 * @param {{ db?: any } | null} [options.dbHandle]
 * @param {() => Promise<any> | any} [options.resolveModelClient]
 */
export function createRoundtableManager({ dbHandle = null, resolveModelClient } = {}) {
  /** @type {WeakSet<object>} */
  const initializedDbs = new WeakSet();
  /** @type {Map<string, RoundtableRun>} */
  const memoryRuns = new Map();
  /** @type {Map<string, AbortController>} */
  const activeRuns = new Map();

  /**
   * Return the active SQLite database instance (ensuring schema exists), or `null`.
   * @returns {any | null}
   */
  const getDb = () => {
    const db = dbHandle?.db;
    if (!db || typeof db !== 'object') return null;
    if (typeof db.isOpen === 'boolean' && !db.isOpen) return null;
    if (!initializedDbs.has(db)) {
      db.exec(ROUNDTABLE_SCHEMA_SQL);
      initializedDbs.add(db);
    }
    return db;
  };

  // Eagerly initialize table when dbHandle is already ready.
  getDb();

  /**
   * Persist a completed/aborted run to SQLite or bounded in-memory map (cap 50).
   * @param {RoundtableRun} run
   */
  const saveRun = (run) => {
    const db = getDb();
    if (db) {
      db.prepare(`
        INSERT OR REPLACE INTO roundtable_runs (
          id, topic, preset_id, rounds, personas_json, transcript_json, synthesis, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        run.id,
        run.topic,
        run.presetId,
        run.rounds,
        JSON.stringify(run.personas),
        JSON.stringify(run.transcript),
        run.synthesis,
        run.status,
        run.createdAt
      );
      return;
    }

    if (memoryRuns.has(run.id)) {
      memoryRuns.delete(run.id);
    }
    memoryRuns.set(run.id, cloneValue(run));
    while (memoryRuns.size > MAX_MEMORY_RUNS) {
      const oldestKey = memoryRuns.keys().next().value;
      if (oldestKey === undefined) break;
      memoryRuns.delete(oldestKey);
    }
  };

  /**
   * Return the built-in frozen roundtable presets.
   * @returns {readonly RoundtablePreset[]}
   */
  const listPresets = () => ROUNDTABLE_PRESETS;

  /**
   * Return recent roundtable runs sorted by `created_at DESC`.
   * @param {number} [limit]
   * @returns {RoundtableRunSummary[]}
   */
  const listRuns = (limit = DEFAULT_LIST_LIMIT) => {
    const safeLimit = clampListLimit(limit);
    const db = getDb();
    if (db) {
      const rows = db
        .prepare(`
          SELECT id, topic, preset_id, rounds, personas_json, transcript_json, synthesis, status, created_at
          FROM roundtable_runs
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?
        `)
        .all(safeLimit);
      return rows.map((row) => toRunSummary(rowToFullRun(row)));
    }

    const entries = [...memoryRuns.values()].reverse();
    entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return entries.slice(0, safeLimit).map((run) => toRunSummary(run));
  };

  /**
   * Retrieve a single full roundtable run with parsed `personas` and `transcript`.
   * @param {string} id
   * @returns {RoundtableRun | null}
   */
  const getRun = (id) => {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) return null;

    const db = getDb();
    if (db) {
      const row = db
        .prepare(`
          SELECT id, topic, preset_id, rounds, personas_json, transcript_json, synthesis, status, created_at
          FROM roundtable_runs
          WHERE id = ?
          LIMIT 1
        `)
        .get(cleanId);
      return row ? rowToFullRun(row) : null;
    }

    const found = memoryRuns.get(cleanId);
    return found ? cloneValue(found) : null;
  };

  /**
   * Delete a saved roundtable run by ID.
   * @param {string} id
   * @returns {{ ok: true, deleted: boolean, id: string }}
   */
  const deleteRun = (id) => {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) {
      return { ok: true, deleted: false, id: '' };
    }

    let deleted = false;
    const db = getDb();
    if (db) {
      const result = db.prepare('DELETE FROM roundtable_runs WHERE id = ?').run(cleanId);
      deleted = Number(result?.changes || 0) > 0;
    }
    if (memoryRuns.delete(cleanId)) {
      deleted = true;
    }

    return { ok: true, deleted, id: cleanId };
  };

  /**
   * Abort an active roundtable run if currently executing.
   * @param {string} runId
   * @returns {{ ok: boolean, runId: string }}
   */
  const abortRun = (runId) => {
    const cleanId = typeof runId === 'string' ? runId.trim() : '';
    const controller = cleanId ? activeRuns.get(cleanId) : null;
    if (!controller) {
      return { ok: false, runId: String(runId ?? '') };
    }
    if (!controller.signal.aborted) {
      controller.abort(new DOMException('Roundtable aborted', 'AbortError'));
    }
    return { ok: true, runId: cleanId };
  };

  /**
   * Execute a full streaming multi-persona roundtable discussion followed by
   * a structured Moderator Synthesis.
   *
   * @param {Object} [options]
   * @param {string} [options.topic]
   * @param {string} [options.presetId]
   * @param {Array<Partial<RoundtablePersona>> | null} [options.customPersonas]
   * @param {number} [options.rounds]
   * @param {AbortSignal} [options.signal]
   * @param {(event: Record<string, any>) => void} [options.onEvent]
   * @returns {Promise<{ runId: string, run: RoundtableRun, aborted: boolean }>}
   */
  const streamRoundtable = async ({
    topic,
    presetId,
    customPersonas = null,
    rounds = 1,
    signal,
    onEvent
  } = {}) => {
    // 1. Validate topic.
    const normalizedTopic = typeof topic === 'string' ? topic.trim() : '';
    if (!normalizedTopic) {
      throw createRoundtableError('议题 topic 不能为空。', 400, 'INVALID_TOPIC');
    }
    if (normalizedTopic.length > MAX_TOPIC_LENGTH) {
      throw createRoundtableError(
        `议题 topic 长度不能超过 ${MAX_TOPIC_LENGTH} 个字符。`,
        400,
        'TOPIC_TOO_LONG'
      );
    }

    // 2. Clamp rounds to 1..2.
    const resolvedRounds = clampRounds(rounds);

    // 3. Resolve personas (customPersonas or preset).
    /** @type {RoundtablePersona[]} */
    let resolvedPersonas;
    /** @type {string} */
    let resolvedPresetId;

    if (customPersonas !== null && customPersonas !== undefined) {
      resolvedPersonas = normalizeCustomPersonas(customPersonas);
      resolvedPresetId = typeof presetId === 'string' && presetId.trim()
        ? presetId.trim()
        : 'custom';
    } else {
      resolvedPresetId = typeof presetId === 'string' && presetId.trim()
        ? presetId.trim()
        : 'life-decision';
      const preset = ROUNDTABLE_PRESETS.find((p) => p.id === resolvedPresetId);
      if (!preset) {
        throw createRoundtableError(
          `未找到指定的圆桌预设 "${resolvedPresetId}"。`,
          400,
          'INVALID_PRESET'
        );
      }
      resolvedPersonas = cloneValue(/** @type {RoundtablePersona[]} */ ([...preset.personas]));
    }

    // 4. Resolve model client.
    const resolvedClient = typeof resolveModelClient === 'function'
      ? await resolveModelClient()
      : null;
    const client = normalizeModelClient(resolvedClient);

    // 5. Initialize run state and linked AbortController.
    const runId = `rt_${randomBytes(4).toString('hex')}`;
    const createdAt = new Date().toISOString();
    const runController = new AbortController();
    activeRuns.set(runId, runController);

    const onExternalAbort = () => {
      if (!runController.signal.aborted) {
        runController.abort(signal?.reason ?? new DOMException('Roundtable aborted', 'AbortError'));
      }
    };
    if (signal) {
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const emit = (event) => {
      if (typeof onEvent !== 'function') return;
      try {
        onEvent(event);
      } catch {
        // Ignore callback exceptions so streaming continues uninterrupted.
      }
    };

    /** @type {RoundtableTranscriptEntry[]} */
    const transcript = [];
    let synthesis = '';

    try {
      emit({
        type: 'roundtable_start',
        runId,
        topic: normalizedTopic,
        presetId: resolvedPresetId,
        rounds: resolvedRounds,
        personas: cloneValue(resolvedPersonas)
      });

      // 6. Execute discussion rounds sequentially so each speaker responds to prior turns.
      for (let round = 1; round <= resolvedRounds; round += 1) {
        if (runController.signal.aborted) break;

        for (let speakerIndex = 0; speakerIndex < resolvedPersonas.length; speakerIndex += 1) {
          if (runController.signal.aborted) break;

          const persona = resolvedPersonas[speakerIndex];
          emit({
            type: 'speaker_start',
            runId,
            round,
            speakerIndex,
            persona: cloneValue(persona)
          });

          let partialContent = '';
          /** @type {string | undefined} */
          let speakerError;

          try {
            const systemPrompt = buildPersonaSystemPrompt({
              persona,
              personas: resolvedPersonas,
              round,
              totalRounds: resolvedRounds
            });
            const messages = buildPersonaMessages({
              topic: normalizedTopic,
              persona,
              round,
              totalRounds: resolvedRounds,
              speakerIndex,
              transcript
            });

            const fullText = await consumeModelStream({
              client,
              systemPrompt,
              messages,
              signal: runController.signal,
              onDelta: (text) => {
                partialContent += text;
                emit({
                  type: 'speaker_delta',
                  runId,
                  round,
                  personaId: persona.id,
                  text
                });
              }
            });
            partialContent = fullText;
          } catch (err) {
            if (runController.signal.aborted || isAbortError(err)) {
              if (!runController.signal.aborted) {
                runController.abort(err);
              }
              const trimmedPartial = partialContent.trim();
              if (trimmedPartial) {
                transcript.push({
                  round,
                  speakerIndex,
                  personaId: persona.id,
                  personaName: persona.name,
                  avatar: persona.avatar,
                  color: persona.color,
                  role: persona.role,
                  content: trimmedPartial,
                  error: '已中止',
                  createdAt: new Date().toISOString()
                });
              }
              emit({
                type: 'speaker_done',
                runId,
                round,
                personaId: persona.id,
                content: trimmedPartial,
                error: '已中止'
              });
              break;
            }

            speakerError = redactSecrets(
              err instanceof Error ? err.message : String(err ?? '嘉宾发言生成失败')
            );
          }

          if (runController.signal.aborted) {
            break;
          }

          const finalContent = partialContent.trim();
          /** @type {RoundtableTranscriptEntry} */
          const entry = {
            round,
            speakerIndex,
            personaId: persona.id,
            personaName: persona.name,
            avatar: persona.avatar,
            color: persona.color,
            role: persona.role,
            content: finalContent,
            createdAt: new Date().toISOString()
          };
          if (speakerError) {
            entry.error = speakerError;
          }
          transcript.push(entry);

          /** @type {Record<string, any>} */
          const doneEvt = {
            type: 'speaker_done',
            runId,
            round,
            personaId: persona.id,
            content: finalContent
          };
          if (speakerError) {
            doneEvt.error = speakerError;
          }
          emit(doneEvt);
        }
      }

      // 7. Run Moderator Synthesis after all rounds complete (unless aborted or all speakers failed).
      const hasAnySpeakerContent = transcript.some(
        (entry) => typeof entry.content === 'string' && entry.content.trim().length > 0
      );

      if (!runController.signal.aborted && hasAnySpeakerContent) {
        emit({
          type: 'synthesis_start',
          runId
        });

        let partialSynthesis = '';
        /** @type {string | undefined} */
        let synthesisError;

        try {
          const { systemPrompt, messages } = buildSynthesisPrompt({
            topic: normalizedTopic,
            personas: resolvedPersonas,
            transcript,
            rounds: resolvedRounds
          });

          synthesis = await consumeModelStream({
            client,
            systemPrompt,
            messages,
            signal: runController.signal,
            onDelta: (text) => {
              partialSynthesis += text;
              emit({
                type: 'synthesis_delta',
                runId,
                text
              });
            }
          });
        } catch (err) {
          if (runController.signal.aborted || isAbortError(err)) {
            if (!runController.signal.aborted) {
              runController.abort(err);
            }
            synthesis = partialSynthesis.trim();
            synthesisError = '已中止';
          } else {
            synthesis = partialSynthesis.trim();
            synthesisError = redactSecrets(
              err instanceof Error ? err.message : String(err ?? '主持人总结生成失败')
            );
          }
        }

        /** @type {Record<string, any>} */
        const synthesisDoneEvt = {
          type: 'synthesis_done',
          runId,
          content: synthesis
        };
        if (synthesisError) {
          synthesisDoneEvt.error = synthesisError;
        }
        emit(synthesisDoneEvt);
      }

      const aborted = Boolean(runController.signal.aborted);
      /** @type {'done' | 'aborted' | 'error'} */
      const status = aborted
        ? 'aborted'
        : (!hasAnySpeakerContent && !synthesis.trim() ? 'error' : 'done');

      /** @type {RoundtableRun} */
      const run = {
        id: runId,
        topic: normalizedTopic,
        presetId: resolvedPresetId,
        rounds: resolvedRounds,
        personas: cloneValue(resolvedPersonas),
        transcript: cloneValue(transcript),
        synthesis,
        status,
        createdAt
      };

      saveRun(run);

      const snapshot = cloneValue(run);
      emit({
        type: 'roundtable_done',
        runId,
        run: snapshot,
        aborted
      });

      return {
        runId,
        run: snapshot,
        aborted
      };
    } finally {
      activeRuns.delete(runId);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  };

  return {
    listPresets,
    listRuns,
    getRun,
    deleteRun,
    abortRun,
    streamRoundtable
  };
}
