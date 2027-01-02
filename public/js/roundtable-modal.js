// Q — Roundtable Council Modal (Multi-persona live streaming debate, customizer & replay history)
// Vanilla browser ESM, zero build step, zero extra dependencies, strictly XSS-safe DOM (no innerHTML).
import { showToast } from './state.js';
import { renderMarkdown, attachCopyHandler } from './markdown.js';

const STYLE_ELEMENT_ID = 'roundtable-modal-styles';
const MIN_SEATS = 2;
const MAX_SEATS = 5;
const DELETE_CONFIRM_RESET_MS = 4000;
const HEAVY_MD_THROTTLE_MS = 36;
const HEAVY_MD_CHAR_THRESHOLD = 1800;

const SEAT_COLOR_PALETTE = Object.freeze([
  '#5b9cf0',
  '#5cc493',
  '#f59e42',
  '#a78bfa',
  '#f07a72',
  '#4bb8a8',
]);

const DEFAULT_AVATARS = Object.freeze(['🧠', '🔍', '🔥', '⚖️', '🌿', '🧭']);

const FALLBACK_PRESETS = Object.freeze([
  {
    id: 'life-decision',
    icon: '🎯',
    name: '人生重大决策',
    description: '多维度拆解重大抉择的长期复利、隐性风险与内心真实诉求',
    defaultRounds: 2,
    sampleTopic: '30 岁在稳定大厂晋升与加入高潜早期创业公司之间如何选择？',
    personas: [
      {
        id: 'rational-analyst',
        name: '理性分析师',
        role: '第一性原理与期望值计算',
        avatar: '📊',
        color: '#5b9cf0',
        stance: '用概率、机会成本与可逆性框架量化选项，警惕情绪偏见与沉没成本。',
      },
      {
        id: 'long-termist',
        name: '十年复利派',
        role: '长期主义与职业护城河',
        avatar: '🌱',
        color: '#5cc493',
        stance: '站在 5-10 年周期审视个人能力复利、稀缺性与人生上限。',
      },
      {
        id: 'devils-advocate',
        name: '魔鬼代言人',
        role: '风险压力测试',
        avatar: '🔥',
        color: '#f07a72',
        stance: '专门挑刺与推演最坏情境，暴露被忽视的盲区、退出成本与黑天鹅。',
      },
      {
        id: 'inner-voice',
        name: '生活哲学家',
        role: '幸福感与价值对齐',
        avatar: '🌙',
        color: '#a78bfa',
        stance: '关注精力消耗、亲密关系与人生意义，追问“哪种生活十年后不后悔”。',
      },
    ],
  },
  {
    id: 'startup-roast',
    icon: '🚀',
    name: '创业点子拷问',
    description: '投资人、用户、增长与技术视角连环灵魂拷问，挤干商业幻想水分',
    defaultRounds: 2,
    sampleTopic: '做一个面向自由职业者的 AI 自动发票整理与季度税务预警小工具，收月费 39 元。',
    personas: [
      {
        id: 'vc-skeptic',
        name: '挑剔投资人',
        role: '商业模式与壁垒审查',
        avatar: '💼',
        color: '#f59e42',
        stance: '追问 PMF、付费意愿、毛利结构、获客成本与大厂抄袭后的护城河。',
      },
      {
        id: 'target-user',
        name: '一线目标用户',
        role: '真实痛点与替代方案',
        avatar: '🙋',
        color: '#5cc493',
        stance: '从真实日常工作流出发，质疑“为什么不用免费表格或现有工具代替”。',
      },
      {
        id: 'growth-hacker',
        name: '冷启动增长官',
        role: '分发渠道与留存飞轮',
        avatar: '📈',
        color: '#5b9cf0',
        stance: '聚焦前 1000 个种子用户怎么零预算获取，拆解传播钩子与续费动力。',
      },
      {
        id: 'pragmatic-cto',
        name: '务实架构师',
        role: 'MVP 范围与交付成本',
        avatar: '🛠️',
        color: '#4bb8a8',
        stance: '砍掉伪需求，评估两周内能上线的最小可行版本与隐性合规/运维坑。',
      },
    ],
  },
  {
    id: 'interdisciplinary',
    icon: '📚',
    name: '跨学科沙龙',
    description: '打通演化生物、行为经济、历史社会与科技哲学，产生降维洞见',
    defaultRounds: 2,
    sampleTopic: '当生成式 AI 让内容创作趋近零成本，人类社会的“稀缺与信任”将如何重构？',
    personas: [
      {
        id: 'bio-thinker',
        name: '演化生物学者',
        role: '适应性与博弈均衡',
        avatar: '🧬',
        color: '#5cc493',
        stance: '用自然选择、信号理论与生态位竞争解释群体行为与系统演化。',
      },
      {
        id: 'behavior-econ',
        name: '行为经济学家',
        role: '激励机制与认知偏差',
        avatar: '🪙',
        color: '#f59e42',
        stance: '剖析真实激励结构、边际效用、信息不对称与群体非理性均衡。',
      },
      {
        id: 'historian',
        name: '历史与社会学者',
        role: '周期镜像与制度变迁',
        avatar: '🏛️',
        color: '#5b9cf0',
        stance: '对照印刷术、工业革命等历史节点，洞察技术冲击下的权力与阶层重组。',
      },
      {
        id: 'tech-philosopher',
        name: '科技哲学家',
        role: '伦理边界与主体性',
        avatar: '🔭',
        color: '#a78bfa',
        stance: '追问概念前提、意义建构与人的主体价值，跳出工具理性局限。',
      },
    ],
  },
  {
    id: 'oxford-debate',
    icon: '⚖️',
    name: '正反深度辩论赛',
    description: '正反锋芒交锋 + 犀利质询 + 中立裁判长，穿透情绪直达核心分歧',
    defaultRounds: 2,
    sampleTopic: '远程办公应该成为知识型企业的默认制度，还是会长期削弱组织创新力？',
    personas: [
      {
        id: 'pro-debater',
        name: '正方一辩',
        role: '核心立论与价值捍卫',
        avatar: '🔵',
        color: '#2563eb',
        stance: '坚定支持正方立场，构建严密逻辑链条并有力回应反方攻击。',
      },
      {
        id: 'con-debater',
        name: '反方一辩',
        role: '反方拆解与反证攻防',
        avatar: '🔴',
        color: '#dc2626',
        stance: '坚定捍卫反方立场，直击正方隐含前提与现实执行中的结构漏洞。',
      },
      {
        id: 'cross-examiner',
        name: '犀利质询官',
        role: '双方漏洞追问与极限拷问',
        avatar: '🔍',
        color: '#f59e0b',
        stance: '不站队任何一方，抛出最难回避的边界反例与尖锐质询。',
      },
      {
        id: 'chief-judge',
        name: '中立裁判长',
        role: '交锋复盘与阶段裁决',
        avatar: '⚖️',
        color: '#8b5cf6',
        stance: '评估双方论证严密性与回应质量，点出决定胜负的核心交锋点。',
      },
    ],
  },
  {
    id: 'story-writers',
    icon: '✍️',
    name: '创意故事编剧室',
    description: '世界观架构师、悬疑反转大师与人物情感导演联手打磨高张力故事',
    defaultRounds: 1,
    sampleTopic: '一部 12 集近未来悬疑短剧：记忆可以被合法典当，主角是一名记忆典当行鉴定师。',
    personas: [
      {
        id: 'world-architect',
        name: '世界观架构师',
        role: '规则设定与内在逻辑',
        avatar: '🌍',
        color: '#0ea5e9',
        stance: '用令人拍案叫绝的核心规则撑起故事世界，确保设定自洽与社会质感。',
      },
      {
        id: 'twist-master',
        name: '悬疑反转大师',
        role: '叙事钩子与高潮反转',
        avatar: '🌀',
        color: '#8b5cf6',
        stance: '痴迷于信息差、草蛇灰线与意料之外、情理之中的结构反转。',
      },
      {
        id: 'character-director',
        name: '人物情感导演',
        role: '欲望冲突与成长弧光',
        avatar: '🎭',
        color: '#f43f5e',
        stance: '聚焦主角的隐秘伤口、两难抉择与情感共鸣，让故事直击人心。',
      },
    ],
  },
  {
    id: 'career-negotiation',
    icon: '🧭',
    name: '职场沟通与谈判军师',
    description: 'HRD、谈判策略师与高情商教练联手推演谈薪、晋升与破局话术',
    defaultRounds: 1,
    sampleTopic: '手里已有竞争对手高出 25% 的 Offer，但仍希望留在现团队争取升职加薪，该如何谈？',
    personas: [
      {
        id: 'senior-hrd',
        name: '资深 HRD',
        role: '组织视角与薪酬带宽',
        avatar: '👔',
        color: '#3b82f6',
        stance: '拆解公司定级预算、审批底层逻辑与隐性红线，避免踩中关系雷区。',
      },
      {
        id: 'negotiation-strategist',
        name: '谈判策略师',
        role: '筹码盘点、BATNA 与节奏',
        avatar: '♟️',
        color: '#8b5cf6',
        stance: '梳理双方底牌、锚定报价与让步梯度，掌握谈判主动权。',
      },
      {
        id: 'eq-coach',
        name: '高情商沟通教练',
        role: '共情表达与落地话术',
        avatar: '💬',
        color: '#10b981',
        stance: '将犀利诉求转化为不卑不亢、兼顾双方体面的具体可说句式。',
      },
    ],
  },
]);

const ROUNDTABLE_MODAL_CSS = `
.agent-modal-dialog.roundtable-modal-dialog {
  width: min(1100px, 95vw);
  max-width: 95vw;
  max-height: 90dvh;
}

.rt-tabs-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
}

.rt-tab-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.rt-tab-btn {
  height: 30px;
  padding: 0 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.rt-tab-btn:hover {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text);
}

.rt-tab-btn.is-active {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text);
  font-weight: 600;
}

.rt-tab-count {
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  color: var(--text-muted);
}

.rt-tab-btn.is-active .rt-tab-count {
  border-color: var(--accent-border);
  color: var(--accent-text);
}

.rt-view {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.rt-view[hidden] {
  display: none;
}

.rt-error-banner {
  padding: 9px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.rt-replay-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-text);
  font-size: 12px;
}

.rt-section-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.rt-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.rt-section-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-secondary);
  letter-spacing: 0.01em;
}

.rt-preset-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.rt-preset-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  text-align: left;
  padding: 10px 12px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text);
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}

.rt-preset-card:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}

.rt-preset-card.is-selected {
  background: var(--accent-soft);
  border-color: var(--accent-border);
}

.rt-preset-card-top {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.rt-preset-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rt-preset-card.is-selected .rt-preset-title {
  color: var(--accent-text);
}

.rt-preset-desc {
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--text-muted);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.rt-roster-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 11px 13px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
}

.rt-roster-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.rt-seat-chips {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  flex: 1 1 280px;
  min-width: 0;
}

.rt-seat-chip {
  --rt-seat-color: var(--accent);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px 4px 6px;
  border-radius: 999px;
  border: 1px solid var(--border);
  border-left: 3px solid var(--rt-seat-color);
  background: var(--bg-canvas);
  font-size: 12px;
  max-width: 100%;
}

.rt-seat-avatar {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--rt-seat-color) 18%, var(--bg-elevated));
  border: 1px solid color-mix(in srgb, var(--rt-seat-color) 45%, var(--border));
  font-size: 11.5px;
  flex-shrink: 0;
}

.rt-seat-chip-name {
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
}

.rt-seat-chip-role {
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 150px;
}

.rt-customizer-toggle {
  height: 26px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  flex-shrink: 0;
}

.rt-customizer-toggle:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text);
}

.rt-customizer-toggle.is-open {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-text);
}

.rt-customizer-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px dashed var(--border);
}

.rt-seat-editor-row {
  --rt-seat-color: var(--accent);
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  border-left: 3px solid var(--rt-seat-color);
  background: var(--bg-canvas);
}

.rt-seat-editor-main {
  display: grid;
  grid-template-columns: 44px minmax(110px, 0.85fr) minmax(130px, 1fr) auto auto;
  gap: 6px;
  align-items: center;
}

.rt-input {
  width: 100%;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border);
  background: var(--bg-input);
  color: var(--text);
  font-size: 12px;
}

.rt-input:focus {
  outline: none;
  border-color: var(--border-focus);
}

.rt-input-avatar {
  text-align: center;
  padding: 0 4px;
}

.rt-color-swatches {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.rt-color-swatch {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 1.5px solid transparent;
  cursor: pointer;
  padding: 0;
  flex-shrink: 0;
}

.rt-color-swatch.is-selected {
  border-color: var(--text);
  transform: scale(1.12);
}

.rt-seat-remove-btn {
  width: 26px;
  height: 26px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-muted);
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.rt-seat-remove-btn:hover:not(:disabled) {
  border-color: var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
}

.rt-customizer-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.rt-topic-form {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 12px 13px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
}

.rt-topic-input {
  width: 100%;
  min-height: 74px;
  resize: vertical;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.55;
}

.rt-topic-input:focus {
  outline: none;
  border-color: var(--border-focus);
}

.rt-topic-input::placeholder {
  color: var(--text-dim);
}

.rt-controls-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.rt-controls-left,
.rt-controls-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.rt-rounds-select {
  width: auto;
  min-width: 126px;
  height: 30px;
}

.rt-sample-btn {
  height: 26px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px dashed var(--border-strong);
  background: transparent;
  color: var(--text-muted);
  font-size: 11.5px;
  cursor: pointer;
}

.rt-sample-btn:hover:not(:disabled) {
  border-color: var(--accent-border);
  color: var(--accent-text);
  background: var(--accent-soft);
}

/* Live Seat Ring / Speaking Bar */
.rt-speaking-bar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
}

.rt-speaking-bar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.rt-speaking-status-text {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
}

.rt-ring-seats {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.rt-ring-seat {
  --rt-seat-color: var(--accent);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px 5px 7px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  font-size: 12px;
  color: var(--text-secondary);
  transition: border-color 0.16s ease, background-color 0.16s ease, color 0.16s ease;
}

.rt-ring-seat.is-speaking {
  border-color: var(--rt-seat-color);
  background: color-mix(in srgb, var(--rt-seat-color) 15%, var(--bg-canvas));
  color: var(--text);
  font-weight: 600;
}

.rt-ring-seat.is-spoken {
  border-color: color-mix(in srgb, var(--rt-seat-color) 42%, var(--border));
  color: var(--text);
}

.rt-ring-seat.is-error {
  border-color: var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
}

.rt-pulse-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--rt-seat-color, var(--accent));
  animation: rt-pulse 1.15s ease-in-out infinite;
  flex-shrink: 0;
}

@keyframes rt-pulse {
  0%, 100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.3;
    transform: scale(0.75);
  }
}

.rt-ring-tag {
  font-size: 10.5px;
  color: var(--text-muted);
}

.rt-ring-seat.is-speaking .rt-ring-tag {
  color: var(--rt-seat-color);
  font-weight: 600;
}

/* Stage Feed & Speaker Cards */
.rt-stage-feed {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 120px;
}

.rt-stage-empty {
  padding: 26px 18px;
  text-align: center;
  border: 1px dashed var(--border-strong);
  border-radius: 8px;
  color: var(--text-muted);
  font-size: 12.5px;
  line-height: 1.65;
}

.rt-round-group {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.rt-round-divider {
  display: flex;
  align-items: center;
  gap: 10px;
}

.rt-round-divider::before,
.rt-round-divider::after {
  content: '';
  flex: 1 1 0;
  height: 1px;
  background: var(--border);
}

.rt-round-badge {
  padding: 2px 10px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.rt-round-cards {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.rt-speaker-card {
  --rt-seat-color: var(--accent);
  border: 1px solid var(--border);
  border-left: 3.5px solid var(--rt-seat-color);
  border-radius: 8px;
  background: var(--bg-canvas);
  overflow: hidden;
  animation: slide-up 0.14s ease-out;
}

.rt-speaker-card.is-speaking {
  border-color: color-mix(in srgb, var(--rt-seat-color) 55%, var(--border));
  border-left-color: var(--rt-seat-color);
}

.rt-speaker-card.is-error {
  border-color: var(--danger-border);
  border-left-color: var(--danger);
}

.rt-speaker-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 9px 13px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
}

.rt-speaker-identity {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 200px;
}

.rt-speaker-avatar {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--rt-seat-color) 18%, var(--bg-canvas));
  border: 1px solid color-mix(in srgb, var(--rt-seat-color) 48%, var(--border));
  font-size: 14px;
  flex-shrink: 0;
}

.rt-speaker-meta {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  min-width: 0;
}

.rt-speaker-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}

.rt-role-badge {
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--rt-seat-color) 42%, var(--border));
  background: color-mix(in srgb, var(--rt-seat-color) 12%, var(--bg-canvas));
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 500;
}

.rt-speaker-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.rt-speaking-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--rt-seat-color) 48%, var(--border));
  background: color-mix(in srgb, var(--rt-seat-color) 14%, var(--bg-canvas));
  color: var(--text);
  font-size: 11px;
  font-weight: 600;
}

.rt-speaker-body {
  padding: 12px 15px;
}

.rt-markdown-body {
  font-size: 13px;
  line-height: 1.65;
  color: var(--text);
}

.rt-markdown-body > :first-child {
  margin-top: 0;
}

.rt-markdown-body > :last-child {
  margin-bottom: 0;
}

.rt-card-placeholder {
  font-size: 12px;
  color: var(--text-dim);
}

.rt-card-error {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
}

/* Moderator Synthesis Verdict Card */
.rt-synthesis-card {
  --rt-seat-color: var(--warning);
  border: 1.5px solid var(--accent-border);
  border-radius: 9px;
  background: color-mix(in srgb, var(--accent-soft) 45%, var(--bg-canvas));
  overflow: hidden;
  animation: slide-up 0.16s ease-out;
}

.rt-synthesis-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border-bottom: 1px solid var(--accent-border);
  background: var(--accent-soft);
}

.rt-synthesis-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
}

.rt-synthesis-icon {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-canvas);
  border: 1px solid var(--accent-border);
  font-size: 14px;
  flex-shrink: 0;
}

.rt-synthesis-title {
  font-size: 13.5px;
  font-weight: 700;
  color: var(--accent-text);
}

.rt-synthesis-sub {
  font-size: 11px;
  color: var(--text-muted);
}

.rt-synthesis-body {
  padding: 14px 16px;
}

/* Post-Discussion Action Bar */
.rt-action-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 13px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
}

.rt-action-buttons {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* History View */
.rt-history-list {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.rt-history-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
}

.rt-history-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.rt-history-main {
  flex: 1 1 260px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.rt-history-topic {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.rt-history-meta {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--text-muted);
}

.rt-history-seats {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.rt-history-seat-mini {
  --rt-seat-color: var(--accent);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--border);
  border-left: 2.5px solid var(--rt-seat-color);
  background: var(--bg-canvas);
  font-size: 11px;
  color: var(--text-secondary);
}

.rt-history-snippet {
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.rt-history-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

@media (max-width: 860px) {
  .rt-preset-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .rt-seat-editor-main {
    grid-template-columns: 44px minmax(0, 1fr) minmax(0, 1fr);
  }
}

@media (max-width: 560px) {
  .rt-preset-grid {
    grid-template-columns: 1fr;
  }
}
`;

function ensureRoundtableStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(STYLE_ELEMENT_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = ROUNDTABLE_MODAL_CSS;
  document.head.appendChild(style);
}

function safeToast(message, type = 'info', durationMs = 2600) {
  try {
    if (typeof showToast === 'function') {
      showToast(message, type, durationMs);
    }
  } catch {
    // Ignore toast failures in minimal DOM environments.
  }
}

function encodeId(id) {
  return encodeURIComponent(String(id ?? ''));
}

function toSafeText(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  const str = String(value).trim();
  return str || fallback;
}

function sanitizeHexColor(raw, fallbackIndex = 0) {
  const candidate = String(raw ?? '').trim();
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(candidate)) {
    return candidate;
  }
  return SEAT_COLOR_PALETTE[Math.abs(fallbackIndex) % SEAT_COLOR_PALETTE.length];
}

function formatTimestamp(ts) {
  if (ts === undefined || ts === null || ts === '') return '';
  let date = null;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const ms = ts < 1e12 ? ts * 1000 : ts;
    date = new Date(ms);
  } else {
    date = new Date(String(ts));
  }
  if (!date || Number.isNaN(date.getTime())) return String(ts);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatDurationMs(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(value >= 10000 ? 1 : 2)}s`;
}

function formatPresetTitle(icon, name) {
  const safeIcon = toSafeText(icon);
  const safeName = toSafeText(name, '圆桌场景');
  if (!safeIcon) return safeName;
  if (safeName.startsWith(safeIcon)) return safeName;
  return `${safeIcon} ${safeName}`;
}

function tryParseJson(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== '[' && trimmed[0] !== '{')) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

/**
 * Strictly XSS-safe Markdown mount using `renderMarkdown` + `DOMParser` + `document.importNode`.
 * Zero `innerHTML` anywhere.
 * @param {HTMLElement} container
 * @param {string} markdownText
 */
function mountSafeMarkdown(container, markdownText) {
  if (!container) return;
  const text = String(markdownText ?? '');
  const html = renderMarkdown(text);
  container.textContent = '';
  if (!html) return;

  if (typeof DOMParser === 'function' && typeof document.importNode === 'function') {
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const frag = document.createDocumentFragment();
    for (const node of Array.from(parsed.body.childNodes)) {
      frag.appendChild(document.importNode(node, true));
    }
    container.appendChild(frag);
  } else {
    container.textContent = text;
  }
}

async function copyTextToClipboard(text) {
  const str = String(text ?? '');
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(str);
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = str;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
  textarea.remove();
  if (!ok) {
    throw new Error('Clipboard copy failed');
  }
}

function downloadMarkdownFile(filename, content) {
  const blob = new Blob([String(content ?? '')], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revoke errors.
    }
  }, 1500);
}

function buildExportFilename(topic) {
  const slug = String(topic ?? '')
    .trim()
    .replace(/[\\/:*?"<>|\r\n]+/g, '-')
    .replace(/\s+/g, '-')
    .slice(0, 36)
    .replace(/^-+|-+$/g, '');
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '-',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
  ].join('');
  return `roundtable-${slug || 'minutes'}-${stamp}.md`;
}

function parseSseBlock(rawBlock) {
  const lines = String(rawBlock ?? '').split(/\r?\n/);
  const dataLines = [];
  let eventName = '';

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      let value = line.slice(5);
      if (value.startsWith(' ')) value = value.slice(1);
      dataLines.push(value);
    }
  }

  if (!dataLines.length) return null;
  const rawData = dataLines.join('\n').trim();
  if (!rawData || rawData === '[DONE]') return null;

  try {
    const parsed = JSON.parse(rawData);
    if (eventName && parsed && typeof parsed === 'object' && !parsed.type) {
      return { type: eventName, ...parsed };
    }
    return parsed;
  } catch {
    return null;
  }
}

async function requestJson(url, { method = 'GET', body, signal } = {}) {
  const response = await fetch(url, {
    method,
    signal,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await response.json().catch(() => null)
    : null;

  if (!response.ok) {
    const err = new Error(
      data?.error || data?.message || response.statusText || `HTTP ${response.status}`
    );
    err.status = response.status;
    err.code = data?.code || null;
    err.data = data;
    throw err;
  }
  return data;
}

/**
 * Consume `POST /api/roundtable/stream` via `fetch` + `ReadableStream` SSE parser.
 * @param {Record<string, any>} payload
 * @param {{ signal?: AbortSignal, onEvent?: (event: any) => void }} [opts]
 */
async function streamRoundtableSse(payload, { signal, onEvent } = {}) {
  const response = await fetch('/api/roundtable/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });

  if (!response.ok) {
    const errData = await response.json().catch(() => null);
    const err = new Error(
      errData?.error || errData?.message || response.statusText || `HTTP ${response.status}`
    );
    err.status = response.status;
    err.code = errData?.code || null;
    err.data = errData;
    throw err;
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    throw new Error('浏览器不支持流式响应读取');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastDone = null;

  const dispatchBlock = (block) => {
    const event = parseSseBlock(block);
    if (!event) return;
    const lowerType = String(event.type || '').toLowerCase();
    if (lowerType === 'done' || lowerType === 'roundtable_done' || lowerType === 'run_done') {
      lastDone = event;
    }
    if (typeof onEvent === 'function') {
      onEvent(event);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: true });
      }
      if (done) {
        buffer += decoder.decode();
      }

      const boundary = /\r?\n\r?\n/;
      let match = boundary.exec(buffer);
      while (match) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        dispatchBlock(block);
        match = boundary.exec(buffer);
      }

      if (done) {
        if (buffer.trim()) {
          dispatchBlock(buffer);
          buffer = '';
        }
        break;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors.
    }
  }

  return lastDone;
}

function createApiAdapter(apiClient) {
  const client = apiClient && typeof apiClient === 'object' ? apiClient : {};
  return {
    listPresets: (signal) =>
      typeof client.listRoundtablePresets === 'function'
        ? client.listRoundtablePresets()
        : requestJson('/api/roundtable/presets', { signal }),
    listRuns: (signal) =>
      typeof client.listRoundtableRuns === 'function'
        ? client.listRoundtableRuns()
        : requestJson('/api/roundtable/runs', { signal }),
    getRun: async (id, signal) => {
      if (typeof client.getRoundtableRun === 'function') {
        return client.getRoundtableRun(id);
      }
      return requestJson(`/api/roundtable/runs/${encodeId(id)}`, { signal });
    },
    deleteRun: async (id) => {
      if (typeof client.deleteRoundtableRun === 'function') {
        return client.deleteRoundtableRun(id);
      }
      return requestJson(`/api/roundtable/runs/${encodeId(id)}`, { method: 'DELETE' });
    },
    abortRun: async (id) => {
      if (!id) return null;
      if (typeof client.abortRoundtable === 'function') {
        return client.abortRoundtable(id);
      }
      if (typeof client.abortRoundtableRun === 'function') {
        return client.abortRoundtableRun(id);
      }
      return requestJson(`/api/roundtable/${encodeId(id)}/abort`, {
        method: 'POST',
        body: {},
      }).catch(() => null);
    },
  };
}

function normalizePersona(raw, index = 0) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const name = toSafeText(obj.name ?? obj.personaName ?? obj.speakerName ?? obj.title, `角色 ${index + 1}`);
  const role = toSafeText(obj.role ?? obj.subtitle ?? obj.badge ?? obj.label, '智囊成员');
  const stance = toSafeText(
    obj.stance ?? obj.perspective ?? obj.viewpoint ?? obj.prompt ?? obj.systemPrompt ?? obj.description,
    ''
  );
  const avatar = toSafeText(
    obj.avatar ?? obj.emoji ?? obj.icon,
    DEFAULT_AVATARS[index % DEFAULT_AVATARS.length]
  ).slice(0, 4);
  const color = sanitizeHexColor(obj.color ?? obj.accentColor, index);
  const id = toSafeText(obj.id ?? obj.personaId ?? obj.speakerId ?? obj.seatId, `seat-${index + 1}`);
  return { id, name, role, stance, avatar, color };
}

function clonePersonas(personas) {
  return (Array.isArray(personas) ? personas : []).map((p, idx) => normalizePersona(p, idx));
}

function normalizePresetsPayload(raw) {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.presets)
      ? raw.presets
      : Array.isArray(raw?.items)
        ? raw.items
        : [];
  if (!list.length) return [];

  return list.map((item, idx) => {
    const obj = item && typeof item === 'object' ? item : {};
    const id = toSafeText(obj.id ?? obj.presetId ?? obj.slug, `preset-${idx + 1}`);
    const rawPersonas = tryParseJson(obj.personas ?? obj.seats ?? obj.roles ?? obj.participants);
    const personas = Array.isArray(rawPersonas) && rawPersonas.length
      ? rawPersonas.slice(0, MAX_SEATS).map((p, pIdx) => normalizePersona(p, pIdx))
      : clonePersonas(FALLBACK_PRESETS[idx % FALLBACK_PRESETS.length].personas);
    const defaultRoundsRaw = Number(obj.defaultRounds ?? obj.rounds ?? 2);
    const fallbackPreset = FALLBACK_PRESETS.find((f) => f.id === id) || FALLBACK_PRESETS[idx % FALLBACK_PRESETS.length];
    return {
      id,
      icon: toSafeText(obj.icon ?? obj.emoji, '💬'),
      name: toSafeText(obj.name ?? obj.title ?? obj.label, `场景 ${idx + 1}`),
      description: toSafeText(obj.description ?? obj.desc ?? obj.summary, ''),
      defaultRounds: defaultRoundsRaw === 1 ? 1 : 2,
      sampleTopic: toSafeText(
        obj.sampleTopic ?? obj.exampleTopic ?? obj.placeholderTopic,
        fallbackPreset?.sampleTopic || ''
      ),
      personas,
    };
  });
}

function normalizeRunTurns(rawRun, fallbackPersonas = []) {
  const rawTurns = tryParseJson(
    rawRun?.turns ??
      rawRun?.speeches ??
      rawRun?.messages ??
      rawRun?.entries ??
      rawRun?.transcript
  );

  const personaById = new Map();
  const personaByName = new Map();
  for (const p of fallbackPersonas) {
    personaById.set(p.id, p);
    personaByName.set(p.name, p);
  }

  const out = [];
  const pushTurn = (entry, fallbackRound = 1, idx = 0) => {
    if (!entry || typeof entry !== 'object') return;
    const roundNum = Math.max(1, Number(entry.round ?? entry.roundNum ?? fallbackRound) || 1);
    const rawSpeaker = entry.persona ?? entry.speaker ?? entry.seat ?? null;
    const lookupId = toSafeText(entry.personaId ?? entry.speakerId ?? rawSpeaker?.id);
    const lookupName = toSafeText(entry.personaName ?? entry.speakerName ?? entry.name ?? rawSpeaker?.name);
    const basePersona =
      (lookupId && personaById.get(lookupId)) ||
      (lookupName && personaByName.get(lookupName)) ||
      null;
    const persona = normalizePersona(
      {
        ...(basePersona || {}),
        ...(rawSpeaker && typeof rawSpeaker === 'object' ? rawSpeaker : {}),
        ...(lookupId ? { id: lookupId } : {}),
        ...(lookupName ? { name: lookupName } : {}),
        ...(entry.role ? { role: entry.role } : {}),
        ...(entry.avatar ? { avatar: entry.avatar } : {}),
        ...(entry.color ? { color: entry.color } : {}),
        ...(entry.stance ? { stance: entry.stance } : {}),
      },
      idx
    );
    const text = String(entry.text ?? entry.content ?? entry.speech ?? entry.message ?? '');
    const rawErr = entry.error ? String(entry.error) : '';
    const isAbortedErr = rawErr === '已中止' || /^aborted$/i.test(rawErr);
    const status = toSafeText(
      entry.status,
      isAbortedErr ? 'aborted' : rawErr ? 'error' : 'done'
    ).toLowerCase();
    out.push({
      key: toSafeText(entry.turnId ?? entry.id, `r${roundNum}-${persona.id}-${idx}`),
      round: roundNum,
      persona,
      text,
      status: status === 'error' ? 'error' : status === 'aborted' ? 'aborted' : 'done',
      error: isAbortedErr ? '' : rawErr,
      durationMs: Number.isFinite(Number(entry.durationMs ?? entry.elapsedMs))
        ? Number(entry.durationMs ?? entry.elapsedMs)
        : null,
      dirty: false,
      lastRenderAt: 0,
    });
  };

  if (Array.isArray(rawTurns)) {
    rawTurns.forEach((entry, idx) => pushTurn(entry, 1, idx));
  } else if (Array.isArray(rawRun?.rounds)) {
    rawRun.rounds.forEach((roundObj, rIdx) => {
      const rNum = Number(roundObj?.round ?? rIdx + 1) || rIdx + 1;
      const items = roundObj?.turns ?? roundObj?.speeches ?? roundObj?.messages ?? [];
      if (Array.isArray(items)) {
        items.forEach((entry, idx) => pushTurn(entry, rNum, idx));
      }
    });
  }

  return out;
}

function normalizeSynthesis(rawRun) {
  const raw = rawRun?.synthesis ?? rawRun?.moderatorSummary ?? rawRun?.summary ?? rawRun?.verdict;
  if (!raw) {
    return { active: false, status: 'idle', text: '', error: '', durationMs: null, dirty: false, lastRenderAt: 0 };
  }
  if (typeof raw === 'string') {
    return {
      active: Boolean(raw.trim()),
      status: raw.trim() ? 'done' : 'idle',
      text: raw,
      error: '',
      durationMs: null,
      dirty: false,
      lastRenderAt: 0,
    };
  }
  if (typeof raw === 'object') {
    const text = String(raw.text ?? raw.content ?? raw.markdown ?? raw.summary ?? '');
    const err = raw.error ? String(raw.error) : '';
    const status = err ? 'error' : text.trim() ? 'done' : toSafeText(raw.status, 'idle');
    return {
      active: Boolean(text.trim() || err),
      status,
      text,
      error: err,
      durationMs: Number.isFinite(Number(raw.durationMs ?? raw.elapsedMs))
        ? Number(raw.durationMs ?? raw.elapsedMs)
        : null,
      dirty: false,
      lastRenderAt: 0,
    };
  }
  return { active: false, status: 'idle', text: '', error: '', durationMs: null, dirty: false, lastRenderAt: 0 };
}

function normalizeRunRecord(raw, presets = []) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const id = toSafeText(obj.id ?? obj.runId ?? obj.roundtableId, '');
  const topic = toSafeText(obj.topic ?? obj.question ?? obj.prompt ?? obj.title, '未命名圆桌讨论');
  const presetId = toSafeText(obj.presetId ?? obj.preset_id ?? obj.preset?.id ?? (typeof obj.preset === 'string' ? obj.preset : ''));
  const matchedPreset = presets.find((p) => p.id === presetId) || null;
  const presetName = toSafeText(
    obj.presetName ?? obj.preset_name ?? obj.preset?.name ?? matchedPreset?.name,
    presetId ? presetId : '自定义圆桌'
  );
  const presetIcon = toSafeText(
    obj.presetIcon ?? obj.preset_icon ?? obj.preset?.icon ?? matchedPreset?.icon,
    '🏛️'
  );
  const parsedPersonas = tryParseJson(obj.personas ?? obj.personas_json ?? obj.seats ?? obj.participants);
  const personas = Array.isArray(parsedPersonas)
    ? parsedPersonas.map((p, idx) => normalizePersona(p, idx))
    : [];
  const personasCountRaw = Number(obj.personasCount ?? obj.personaCount ?? obj.seatCount ?? personas.length);
  const personasCount = Number.isFinite(personasCountRaw) && personasCountRaw > 0 ? personasCountRaw : personas.length;
  const roundsRaw = Number(obj.rounds ?? obj.totalRounds ?? obj.roundCount ?? 2);
  const rounds = Number.isFinite(roundsRaw) && roundsRaw >= 1 ? roundsRaw : 2;
  const turns = normalizeRunTurns(obj, personas);
  const transcriptCountRaw = Number(obj.transcriptCount ?? obj.turnCount ?? turns.length);
  const transcriptCount = Number.isFinite(transcriptCountRaw) && transcriptCountRaw >= 0 ? transcriptCountRaw : turns.length;
  const synthesis = normalizeSynthesis(obj);
  const createdAt = obj.createdAt ?? obj.created_at ?? obj.updatedAt ?? obj.updated_at ?? obj.timestamp ?? '';
  const status = toSafeText(obj.status, synthesis.text || turns.length ? 'completed' : 'done').toLowerCase();
  const synthesisPreview = toSafeText(
    obj.synthesisPreview ?? obj.summaryPreview ?? synthesis.text ?? turns[0]?.text,
    ''
  );

  return {
    id,
    topic,
    presetId,
    presetIcon,
    presetName,
    personas,
    personasCount,
    rounds,
    transcriptCount,
    turns,
    synthesis,
    synthesisPreview,
    createdAt,
    status,
    hasFullTranscript: turns.length > 0 || Boolean(synthesis.text),
  };
}

function resolveDeltaText(event) {
  if (typeof event?.delta === 'string') return event.delta;
  if (typeof event?.text === 'string') return event.text;
  if (typeof event?.content === 'string') return event.content;
  if (typeof event?.token === 'string') return event.token;
  return '';
}

function formatRunStatusBadge(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'running' || s === 'streaming') return { text: '进行中', cls: 'is-warn' };
  if (s === 'aborted' || s === 'cancelled') return { text: '已中止', cls: 'is-warn' };
  if (s === 'error' || s === 'failed') return { text: '异常', cls: 'is-err' };
  return { text: '已完成', cls: 'is-ok' };
}

function formatRoundHeading(roundNum, totalRounds, customLabel = '') {
  if (customLabel) return customLabel;
  if (roundNum === 1) {
    return totalRounds > 1 ? '第 1 轮 · 独立破题与核心立场' : '第 1 轮 · 快评交锋';
  }
  if (roundNum === 2) {
    return '第 2 轮 · 深度反驳与观点碰撞';
  }
  return `第 ${roundNum} 轮 · 延伸交锋`;
}

/**
 * Initialize the Roundtable Council modal controller.
 *
 * @param {Object} [options]
 * @param {(opts: { id: string, title: string, type: string, onCleanup?: () => void }) => { overlay: HTMLElement, body: HTMLElement, isOpen: () => boolean, close?: () => void }} [options.openAgentModal]
 * @param {Record<string, any>} [options.apiClient]
 * @param {(compiledMarkdownPrompt: string) => void} [options.onSendToChat]
 * @returns {{ openRoundtableModal: (opts?: { topic?: string }) => any }}
 */
export function initRoundtableModal({ openAgentModal, apiClient, onSendToChat } = {}) {
  const api = createApiAdapter(apiClient);

  function openRoundtableModal({ topic: initialTopic = '' } = {}) {
    if (typeof openAgentModal !== 'function') {
      return null;
    }

    ensureRoundtableStyles();

    // --- Modal State ---
    let activeTab = 'stage';
    let presetsLoadedFromServer = false;
    let presets = FALLBACK_PRESETS.map((p) => ({
      ...p,
      personas: clonePersonas(p.personas),
    }));
    let selectedPresetId = presets[0]?.id || 'life-decision';
    let activePersonas = clonePersonas(presets[0]?.personas || []);
    let selectedRounds = presets[0]?.defaultRounds || 2;
    let customizerOpen = false;

    let isStreaming = false;
    let currentRunId = '';
    let currentTopic = typeof initialTopic === 'string' ? initialTopic : '';
    let currentRound = 1;
    let totalRounds = selectedRounds;
    let activeSpeakerKey = '';
    let activeSpeakerPersonaId = '';
    let moderatorSpeaking = false;
    let replayingRunMeta = null; // { id, createdAt, presetName } | null
    let bannerError = '';

    /** @type {Array<{ key: string, round: number, persona: any, text: string, status: string, error: string, durationMs: number|null, startedAt?: number, dirty: boolean, lastRenderAt: number }>} */
    let turns = [];
    /** @type {Map<number, string>} */
    const roundLabels = new Map();
    /** @type {Map<string, { card: HTMLElement, statusWrap: HTMLElement, durationEl: HTMLElement, bodyEl: HTMLElement, placeholderEl: HTMLElement, errorEl: HTMLElement }>} */
    const turnDomMap = new Map();
    /** @type {Map<number, { group: HTMLElement, badge: HTMLElement, cardsWrap: HTMLElement }>} */
    const roundDomMap = new Map();

    let synthesisState = {
      active: false,
      status: 'idle',
      text: '',
      error: '',
      durationMs: null,
      startedAt: 0,
      dirty: false,
      lastRenderAt: 0,
    };

    // History state
    let historyLoaded = false;
    let historyLoading = false;
    let historyError = '';
    let historyRuns = [];
    const deleteConfirmTimers = new Map();
    const deleteConfirmIds = new Set();
    const deletingIds = new Set();

    // Controllers & rAF
    let streamController = null;
    let presetsController = null;
    let historyController = null;
    let rafId = null;

    const cancelPendingRaf = () => {
      if (rafId !== null) {
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
        } else {
          clearTimeout(rafId);
        }
        rafId = null;
      }
    };

    const clearAllDeleteTimers = () => {
      for (const timer of deleteConfirmTimers.values()) {
        clearTimeout(timer);
      }
      deleteConfirmTimers.clear();
      deleteConfirmIds.clear();
    };

    const abortActiveStream = ({ notifyServer = true } = {}) => {
      if (streamController) {
        try {
          streamController.abort();
        } catch {
          // Ignore abort errors.
        }
        streamController = null;
      }
      if (notifyServer && currentRunId) {
        void api.abortRun(currentRunId);
      }
    };

    const abortBackgroundRequests = () => {
      for (const ctrl of [presetsController, historyController]) {
        if (ctrl) {
          try {
            ctrl.abort();
          } catch {
            // Ignore abort errors.
          }
        }
      }
      presetsController = null;
      historyController = null;
    };

    const modal = openAgentModal({
      id: 'roundtable-modal-overlay',
      title: '圆桌智囊团 · 多角色辩论与头脑风暴',
      type: 'roundtable',
      onCleanup: () => {
        abortActiveStream({ notifyServer: isStreaming });
        abortBackgroundRequests();
        cancelPendingRaf();
        clearAllDeleteTimers();
        isStreaming = false;
      },
    });

    const dialogEl = modal.overlay?.querySelector?.('.agent-modal-dialog, .modal-dialog');
    if (dialogEl) {
      dialogEl.classList.add('roundtable-modal-dialog');
    }

    // --- Top Tabs Bar ---
    const tabsBar = document.createElement('div');
    tabsBar.className = 'rt-tabs-bar';

    const tabGroup = document.createElement('div');
    tabGroup.className = 'rt-tab-group';
    tabGroup.setAttribute('role', 'tablist');
    tabGroup.setAttribute('aria-label', '圆桌智囊团视图切换');

    const stageTabBtn = document.createElement('button');
    stageTabBtn.type = 'button';
    stageTabBtn.className = 'rt-tab-btn is-active';
    stageTabBtn.setAttribute('data-rt-tab', 'stage');
    stageTabBtn.setAttribute('role', 'tab');
    stageTabBtn.setAttribute('aria-selected', 'true');
    stageTabBtn.textContent = '圆桌讨论室';

    const historyTabBtn = document.createElement('button');
    historyTabBtn.type = 'button';
    historyTabBtn.className = 'rt-tab-btn';
    historyTabBtn.setAttribute('data-rt-tab', 'history');
    historyTabBtn.setAttribute('role', 'tab');
    historyTabBtn.setAttribute('aria-selected', 'false');

    const historyTabLabel = document.createElement('span');
    historyTabLabel.textContent = '历史圆桌记录';
    const historyCountBadge = document.createElement('span');
    historyCountBadge.className = 'rt-tab-count';
    historyCountBadge.hidden = true;
    historyTabBtn.append(historyTabLabel, historyCountBadge);

    tabGroup.append(stageTabBtn, historyTabBtn);

    const headerHint = document.createElement('span');
    headerHint.className = 'agent-modal-meta';
    headerHint.textContent = '多角色交锋推演 · 流式实时发言 · 主持人行动方案';

    tabsBar.append(tabGroup, headerHint);

    // --- Error Banner ---
    const errorBannerEl = document.createElement('div');
    errorBannerEl.className = 'rt-error-banner';
    errorBannerEl.setAttribute('role', 'alert');
    errorBannerEl.hidden = true;

    const renderBanner = () => {
      if (!bannerError) {
        errorBannerEl.hidden = true;
        errorBannerEl.textContent = '';
        return;
      }
      errorBannerEl.hidden = false;
      errorBannerEl.textContent = bannerError;
    };

    // --- Stage & History Views ---
    const stageView = document.createElement('div');
    stageView.className = 'rt-view';
    stageView.setAttribute('data-rt-panel', 'stage');

    const historyView = document.createElement('div');
    historyView.className = 'rt-view';
    historyView.setAttribute('data-rt-panel', 'history');
    historyView.hidden = true;

    // --- Replay Banner ---
    const replayBannerEl = document.createElement('div');
    replayBannerEl.className = 'rt-replay-banner';
    replayBannerEl.hidden = true;

    const replayBannerText = document.createElement('span');
    const replayNewBtn = document.createElement('button');
    replayNewBtn.type = 'button';
    replayNewBtn.className = 'ghost-button small-button';
    replayNewBtn.textContent = '清空并开启新圆桌';
    replayBannerEl.append(replayBannerText, replayNewBtn);

    // --- Preset Strip ---
    const presetSection = document.createElement('section');
    presetSection.className = 'rt-section-block';
    presetSection.setAttribute('aria-label', '圆桌场景预设');

    const presetHead = document.createElement('div');
    presetHead.className = 'rt-section-head';
    const presetTitle = document.createElement('span');
    presetTitle.className = 'rt-section-label';
    presetTitle.textContent = '选择智囊团场景';
    const presetMeta = document.createElement('span');
    presetMeta.className = 'agent-modal-meta';
    presetMeta.textContent = '点击场景切换默认角色阵容';
    presetHead.append(presetTitle, presetMeta);

    const presetGridEl = document.createElement('div');
    presetGridEl.className = 'rt-preset-grid';

    presetSection.append(presetHead, presetGridEl);

    // --- Persona Roster Preview + Collapsible Customizer ---
    const rosterBox = document.createElement('section');
    rosterBox.className = 'rt-roster-box';
    rosterBox.setAttribute('aria-label', '圆桌席位与角色立场');

    const rosterTop = document.createElement('div');
    rosterTop.className = 'rt-roster-top';

    const seatChipsEl = document.createElement('div');
    seatChipsEl.className = 'rt-seat-chips';

    const customizerToggleBtn = document.createElement('button');
    customizerToggleBtn.type = 'button';
    customizerToggleBtn.className = 'rt-customizer-toggle';
    customizerToggleBtn.setAttribute('aria-expanded', 'false');
    customizerToggleBtn.textContent = '自定义角色立场 ▾';

    rosterTop.append(seatChipsEl, customizerToggleBtn);

    const customizerPanel = document.createElement('div');
    customizerPanel.className = 'rt-customizer-panel';
    customizerPanel.hidden = true;

    const seatEditorListEl = document.createElement('div');
    seatEditorListEl.style.display = 'flex';
    seatEditorListEl.style.flexDirection = 'column';
    seatEditorListEl.style.gap = '7px';

    const customizerFooter = document.createElement('div');
    customizerFooter.className = 'rt-customizer-footer';

    const customizerFooterLeft = document.createElement('div');
    customizerFooterLeft.style.display = 'inline-flex';
    customizerFooterLeft.style.alignItems = 'center';
    customizerFooterLeft.style.gap = '8px';

    const addSeatBtn = document.createElement('button');
    addSeatBtn.type = 'button';
    addSeatBtn.className = 'ghost-button small-button';
    addSeatBtn.textContent = '+ 添加席位';

    const resetPresetSeatsBtn = document.createElement('button');
    resetPresetSeatsBtn.type = 'button';
    resetPresetSeatsBtn.className = 'ghost-button small-button';
    resetPresetSeatsBtn.textContent = '恢复预设角色';

    customizerFooterLeft.append(addSeatBtn, resetPresetSeatsBtn);

    const seatCountMetaEl = document.createElement('span');
    seatCountMetaEl.className = 'agent-modal-meta tabular-nums';

    customizerFooter.append(customizerFooterLeft, seatCountMetaEl);
    customizerPanel.append(seatEditorListEl, customizerFooter);
    rosterBox.append(rosterTop, customizerPanel);

    // --- Topic & Controls Form ---
    const topicForm = document.createElement('form');
    topicForm.className = 'rt-topic-form';

    const topicInput = document.createElement('textarea');
    topicInput.className = 'rt-topic-input';
    topicInput.placeholder = '输入你想讨论的任何话题、纠结的人生选择、创意点子或辩题…';
    topicInput.setAttribute('aria-label', '圆桌讨论话题');
    topicInput.value = currentTopic;

    const controlsRow = document.createElement('div');
    controlsRow.className = 'rt-controls-row';

    const controlsLeft = document.createElement('div');
    controlsLeft.className = 'rt-controls-left';

    const roundsSelect = document.createElement('select');
    roundsSelect.className = 'agent-select rt-rounds-select';
    roundsSelect.setAttribute('aria-label', '讨论轮数');

    const optRound1 = document.createElement('option');
    optRound1.value = '1';
    optRound1.textContent = '1 轮快评';

    const optRound2 = document.createElement('option');
    optRound2.value = '2';
    optRound2.textContent = '2 轮交锋';

    roundsSelect.append(optRound1, optRound2);
    roundsSelect.value = String(selectedRounds);

    const sampleTopicBtn = document.createElement('button');
    sampleTopicBtn.type = 'button';
    sampleTopicBtn.className = 'rt-sample-btn';
    sampleTopicBtn.textContent = '填入示例议题';

    controlsLeft.append(roundsSelect, sampleTopicBtn);

    const controlsRight = document.createElement('div');
    controlsRight.className = 'rt-controls-right';

    const shortcutHint = document.createElement('span');
    shortcutHint.className = 'agent-modal-meta';
    shortcutHint.textContent = 'Ctrl/Cmd + Enter 发起';

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'inline-card-btn is-danger';
    stopBtn.textContent = '中止';
    stopBtn.hidden = true;

    const startBtn = document.createElement('button');
    startBtn.type = 'submit';
    startBtn.className = 'inline-card-btn is-primary';
    startBtn.textContent = '开始圆桌讨论';

    controlsRight.append(shortcutHint, stopBtn, startBtn);
    controlsRow.append(controlsLeft, controlsRight);
    topicForm.append(topicInput, controlsRow);

    // --- Live Seat Ring / Speaking Bar ---
    const speakingBarEl = document.createElement('div');
    speakingBarEl.className = 'rt-speaking-bar';
    speakingBarEl.hidden = true;

    const speakingBarHead = document.createElement('div');
    speakingBarHead.className = 'rt-speaking-bar-head';

    const speakingStatusEl = document.createElement('div');
    speakingStatusEl.className = 'rt-speaking-status-text';

    const speakingRoundMetaEl = document.createElement('span');
    speakingRoundMetaEl.className = 'agent-modal-meta tabular-nums';

    speakingBarHead.append(speakingStatusEl, speakingRoundMetaEl);

    const ringSeatsEl = document.createElement('div');
    ringSeatsEl.className = 'rt-ring-seats';

    speakingBarEl.append(speakingBarHead, ringSeatsEl);

    // --- Live Stage Feed ---
    const stageFeedEl = document.createElement('div');
    stageFeedEl.className = 'rt-stage-feed';
    attachCopyHandler(stageFeedEl);

    const stageEmptyEl = document.createElement('div');
    stageEmptyEl.className = 'rt-stage-empty';
    stageEmptyEl.textContent =
      '选择一个智囊团场景并输入你的话题。各位角色将按轮次依次发表独立观点与互相交锋，最终由圆桌主持人凝练核心共识、关键分歧与可执行行动方案。';

    const roundsContainerEl = document.createElement('div');
    roundsContainerEl.style.display = 'flex';
    roundsContainerEl.style.flexDirection = 'column';
    roundsContainerEl.style.gap = '14px';

    // --- Highlighted Moderator Synthesis Verdict Card ---
    const synthesisCardEl = document.createElement('section');
    synthesisCardEl.className = 'rt-synthesis-card';
    synthesisCardEl.setAttribute('aria-label', '主持人总结与行动方案');
    synthesisCardEl.hidden = true;

    const synthesisHeadEl = document.createElement('div');
    synthesisHeadEl.className = 'rt-synthesis-head';

    const synthesisTitleWrap = document.createElement('div');
    synthesisTitleWrap.className = 'rt-synthesis-title-wrap';

    const synthesisIcon = document.createElement('span');
    synthesisIcon.className = 'rt-synthesis-icon';
    synthesisIcon.textContent = '🎙️';
    synthesisIcon.setAttribute('aria-hidden', 'true');

    const synthesisTitleBlock = document.createElement('div');
    const synthesisTitle = document.createElement('div');
    synthesisTitle.className = 'rt-synthesis-title';
    synthesisTitle.textContent = '主持人总结与行动方案';
    const synthesisSub = document.createElement('div');
    synthesisSub.className = 'rt-synthesis-sub';
    synthesisSub.textContent = 'Moderator Synthesis · 共识提炼、核心分歧与落地步骤';
    synthesisTitleBlock.append(synthesisTitle, synthesisSub);
    synthesisTitleWrap.append(synthesisIcon, synthesisTitleBlock);

    const synthesisStatusWrap = document.createElement('div');
    synthesisStatusWrap.className = 'rt-speaker-right';

    synthesisHeadEl.append(synthesisTitleWrap, synthesisStatusWrap);

    const synthesisBodyWrap = document.createElement('div');
    synthesisBodyWrap.className = 'rt-synthesis-body';

    const synthesisPlaceholderEl = document.createElement('div');
    synthesisPlaceholderEl.className = 'rt-card-placeholder';
    synthesisPlaceholderEl.textContent = '圆桌主持人正在综合各方观点，提炼最终行动方案…';

    const synthesisMarkdownEl = document.createElement('div');
    synthesisMarkdownEl.className = 'assistant-content rt-markdown-body';
    synthesisMarkdownEl.hidden = true;

    const synthesisErrorEl = document.createElement('div');
    synthesisErrorEl.className = 'rt-card-error';
    synthesisErrorEl.hidden = true;

    synthesisBodyWrap.append(synthesisPlaceholderEl, synthesisMarkdownEl, synthesisErrorEl);
    synthesisCardEl.append(synthesisHeadEl, synthesisBodyWrap);

    stageFeedEl.append(stageEmptyEl, roundsContainerEl, synthesisCardEl);

    // --- Post-Discussion Action Bar ---
    const actionBarEl = document.createElement('div');
    actionBarEl.className = 'rt-action-bar';
    actionBarEl.hidden = true;

    const actionBarMetaEl = document.createElement('span');
    actionBarMetaEl.className = 'agent-modal-meta';

    const actionButtonsWrap = document.createElement('div');
    actionButtonsWrap.className = 'rt-action-buttons';

    const copyMinutesBtn = document.createElement('button');
    copyMinutesBtn.type = 'button';
    copyMinutesBtn.className = 'ghost-button small-button';
    copyMinutesBtn.textContent = '复制全部纪要 (Markdown)';

    const exportMdBtn = document.createElement('button');
    exportMdBtn.type = 'button';
    exportMdBtn.className = 'ghost-button small-button';
    exportMdBtn.textContent = '导出 .md';

    const sendToChatBtn = document.createElement('button');
    sendToChatBtn.type = 'button';
    sendToChatBtn.className = 'inline-card-btn is-primary';
    sendToChatBtn.textContent = '带回当前对话继续聊';

    actionButtonsWrap.append(copyMinutesBtn, exportMdBtn, sendToChatBtn);
    actionBarEl.append(actionBarMetaEl, actionButtonsWrap);

    stageView.append(
      replayBannerEl,
      presetSection,
      rosterBox,
      topicForm,
      speakingBarEl,
      stageFeedEl,
      actionBarEl
    );

    // --- History View ---
    const historyToolbar = document.createElement('div');
    historyToolbar.className = 'agent-modal-toolbar';

    const historyMetaEl = document.createElement('span');
    historyMetaEl.className = 'agent-modal-meta';
    historyMetaEl.textContent = '已保存的圆桌讨论记录与回放';

    const refreshHistoryBtn = document.createElement('button');
    refreshHistoryBtn.type = 'button';
    refreshHistoryBtn.className = 'ghost-button small-button';
    refreshHistoryBtn.textContent = '刷新记录';

    historyToolbar.append(historyMetaEl, refreshHistoryBtn);

    const historyContentEl = document.createElement('div');
    historyContentEl.className = 'rt-history-list';

    historyView.append(historyToolbar, historyContentEl);

    modal.body.append(tabsBar, errorBannerEl, stageView, historyView);

    // --- Helpers ---
    function getSelectedPreset() {
      return presets.find((p) => p.id === selectedPresetId) || presets[0] || null;
    }

    function isNearBottom() {
      const scroller = modal.body;
      if (!scroller) return false;
      return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
    }

    function scrollStageToBottomIfNeeded(wasNearBottom) {
      if (!wasNearBottom || !modal.body) return;
      modal.body.scrollTop = modal.body.scrollHeight;
    }

    function renderReplayBanner() {
      if (!replayingRunMeta) {
        replayBannerEl.hidden = true;
        return;
      }
      replayBannerEl.hidden = false;
      const timePart = replayingRunMeta.createdAt ? ` · ${formatTimestamp(replayingRunMeta.createdAt)}` : '';
      replayBannerText.textContent = `正在查看历史圆桌回放（${replayingRunMeta.presetName}${timePart}）`;
    }

    function renderPresetStrip() {
      presetGridEl.textContent = '';
      for (const preset of presets) {
        const isSelected = preset.id === selectedPresetId;
        const card = document.createElement('button');
        card.type = 'button';
        card.className = `rt-preset-card${isSelected ? ' is-selected' : ''}`;
        card.setAttribute('data-rt-preset', preset.id);
        card.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
        card.disabled = isStreaming;

        const topRow = document.createElement('div');
        topRow.className = 'rt-preset-card-top';

        const titleEl = document.createElement('span');
        titleEl.className = 'rt-preset-title';
        titleEl.textContent = formatPresetTitle(preset.icon, preset.name);

        const countPill = document.createElement('span');
        countPill.className = 'agent-status-pill';
        countPill.textContent = `${preset.personas.length} 席`;

        topRow.append(titleEl, countPill);
        card.appendChild(topRow);

        if (preset.description) {
          const descEl = document.createElement('span');
          descEl.className = 'rt-preset-desc';
          descEl.textContent = preset.description;
          card.appendChild(descEl);
        }

        card.addEventListener('click', () => {
          if (isStreaming) return;
          selectedPresetId = preset.id;
          activePersonas = clonePersonas(preset.personas);
          selectedRounds = preset.defaultRounds === 1 ? 1 : 2;
          roundsSelect.value = String(selectedRounds);
          renderPresetStrip();
          renderRosterPreview();
          renderCustomizerRows();
          syncControlsState();
        });

        presetGridEl.appendChild(card);
      }

      const activePreset = getSelectedPreset();
      sampleTopicBtn.hidden = !activePreset?.sampleTopic;
      if (activePreset?.sampleTopic) {
        sampleTopicBtn.title = activePreset.sampleTopic;
      }
    }

    function renderRosterPreview() {
      seatChipsEl.textContent = '';
      activePersonas.forEach((persona, idx) => {
        const chip = document.createElement('span');
        chip.className = 'rt-seat-chip';
        chip.style.setProperty('--rt-seat-color', sanitizeHexColor(persona.color, idx));
        chip.title = persona.stance
          ? `${persona.name}（${persona.role}）：${persona.stance}`
          : `${persona.name}（${persona.role}）`;

        const avatarEl = document.createElement('span');
        avatarEl.className = 'rt-seat-avatar';
        avatarEl.textContent = persona.avatar || DEFAULT_AVATARS[idx % DEFAULT_AVATARS.length];
        avatarEl.setAttribute('aria-hidden', 'true');

        const nameEl = document.createElement('span');
        nameEl.className = 'rt-seat-chip-name';
        nameEl.textContent = persona.name || `角色 ${idx + 1}`;

        const roleEl = document.createElement('span');
        roleEl.className = 'rt-seat-chip-role';
        roleEl.textContent = persona.role || '';

        chip.append(avatarEl, nameEl);
        if (persona.role) chip.appendChild(roleEl);
        seatChipsEl.appendChild(chip);
      });

      seatCountMetaEl.textContent = `${activePersonas.length} / ${MAX_SEATS} 席位`;
      addSeatBtn.disabled = isStreaming || activePersonas.length >= MAX_SEATS;
      addSeatBtn.textContent =
        activePersonas.length >= MAX_SEATS ? `已达 ${MAX_SEATS} 席上限` : `+ 添加席位 (${activePersonas.length}/${MAX_SEATS})`;
    }

    function renderCustomizerRows() {
      seatEditorListEl.textContent = '';
      activePersonas.forEach((persona, idx) => {
        const row = document.createElement('div');
        row.className = 'rt-seat-editor-row';
        row.style.setProperty('--rt-seat-color', sanitizeHexColor(persona.color, idx));

        const mainRow = document.createElement('div');
        mainRow.className = 'rt-seat-editor-main';

        const avatarInput = document.createElement('input');
        avatarInput.type = 'text';
        avatarInput.className = 'rt-input rt-input-avatar';
        avatarInput.maxLength = 4;
        avatarInput.value = persona.avatar;
        avatarInput.disabled = isStreaming;
        avatarInput.setAttribute('aria-label', `席位 ${idx + 1} 头像`);
        avatarInput.addEventListener('input', () => {
          persona.avatar = avatarInput.value.trim().slice(0, 4) || DEFAULT_AVATARS[idx % DEFAULT_AVATARS.length];
          renderRosterPreview();
        });

        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.className = 'rt-input';
        nameInput.placeholder = '角色姓名';
        nameInput.value = persona.name;
        nameInput.disabled = isStreaming;
        nameInput.setAttribute('aria-label', `席位 ${idx + 1} 角色名`);
        nameInput.addEventListener('input', () => {
          persona.name = nameInput.value;
          renderRosterPreview();
        });

        const roleInput = document.createElement('input');
        roleInput.type = 'text';
        roleInput.className = 'rt-input';
        roleInput.placeholder = '身份 / 视角标签';
        roleInput.value = persona.role;
        roleInput.disabled = isStreaming;
        roleInput.setAttribute('aria-label', `席位 ${idx + 1} 身份标签`);
        roleInput.addEventListener('input', () => {
          persona.role = roleInput.value;
          renderRosterPreview();
        });

        const swatchWrap = document.createElement('div');
        swatchWrap.className = 'rt-color-swatches';
        swatchWrap.setAttribute('aria-label', `席位 ${idx + 1} 颜色`);
        for (const colorHex of SEAT_COLOR_PALETTE) {
          const swatch = document.createElement('button');
          swatch.type = 'button';
          swatch.className = `rt-color-swatch${persona.color.toLowerCase() === colorHex.toLowerCase() ? ' is-selected' : ''}`;
          swatch.style.backgroundColor = colorHex;
          swatch.disabled = isStreaming;
          swatch.title = `选择颜色 ${colorHex}`;
          swatch.setAttribute('aria-label', `设为颜色 ${colorHex}`);
          swatch.addEventListener('click', () => {
            if (isStreaming) return;
            persona.color = colorHex;
            row.style.setProperty('--rt-seat-color', colorHex);
            for (const btn of swatchWrap.querySelectorAll('.rt-color-swatch')) {
              btn.classList.toggle('is-selected', btn === swatch);
            }
            renderRosterPreview();
          });
          swatchWrap.appendChild(swatch);
        }

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'rt-seat-remove-btn';
        removeBtn.textContent = '✕';
        removeBtn.title = activePersonas.length <= MIN_SEATS ? `至少保留 ${MIN_SEATS} 位角色` : '移除该席位';
        removeBtn.setAttribute('aria-label', `移除席位 ${persona.name || idx + 1}`);
        removeBtn.disabled = isStreaming || activePersonas.length <= MIN_SEATS;
        removeBtn.addEventListener('click', () => {
          if (isStreaming || activePersonas.length <= MIN_SEATS) return;
          activePersonas.splice(idx, 1);
          renderRosterPreview();
          renderCustomizerRows();
          syncControlsState();
        });

        mainRow.append(avatarInput, nameInput, roleInput, swatchWrap, removeBtn);

        const stanceInput = document.createElement('input');
        stanceInput.type = 'text';
        stanceInput.className = 'rt-input';
        stanceInput.placeholder = '输入该角色的立场、思考框架或发言风格…';
        stanceInput.value = persona.stance;
        stanceInput.disabled = isStreaming;
        stanceInput.setAttribute('aria-label', `席位 ${idx + 1} 立场描述`);
        stanceInput.addEventListener('input', () => {
          persona.stance = stanceInput.value;
          renderRosterPreview();
        });

        row.append(mainRow, stanceInput);
        seatEditorListEl.appendChild(row);
      });
    }

    function renderSpeakingBar() {
      const hasActivity = isStreaming || turns.length > 0 || synthesisState.active;
      speakingBarEl.hidden = !hasActivity;
      if (!hasActivity) return;

      speakingStatusEl.textContent = '';
      if (isStreaming && moderatorSpeaking) {
        const dot = document.createElement('span');
        dot.className = 'rt-pulse-dot';
        dot.style.setProperty('--rt-seat-color', 'var(--accent)');
        const lbl = document.createElement('span');
        lbl.textContent = '🎙️ 圆桌主持人正在凝练总结与行动方案…';
        speakingStatusEl.append(dot, lbl);
      } else if (isStreaming && activeSpeakerKey) {
        const activeTurn = turns.find((t) => t.key === activeSpeakerKey);
        const dot = document.createElement('span');
        dot.className = 'rt-pulse-dot';
        dot.style.setProperty('--rt-seat-color', activeTurn?.persona?.color || 'var(--accent)');
        const lbl = document.createElement('span');
        lbl.textContent = activeTurn
          ? `${activeTurn.persona.avatar} ${activeTurn.persona.name} 正在发言…`
          : '圆桌讨论进行中…';
        speakingStatusEl.append(dot, lbl);
      } else if (isStreaming) {
        const dot = document.createElement('span');
        dot.className = 'rt-pulse-dot';
        const lbl = document.createElement('span');
        lbl.textContent = '正在召集圆桌智囊团…';
        speakingStatusEl.append(dot, lbl);
      } else if (synthesisState.status === 'done') {
        const lbl = document.createElement('span');
        lbl.textContent = '✓ 本场圆桌讨论已完成 · 主持人已出具总结方案';
        speakingStatusEl.appendChild(lbl);
      } else {
        const lbl = document.createElement('span');
        lbl.textContent = `已记录 ${turns.length} 条席位发言`;
        speakingStatusEl.appendChild(lbl);
      }

      speakingRoundMetaEl.textContent = `第 ${Math.min(currentRound, Math.max(1, totalRounds))} / ${Math.max(1, totalRounds)} 轮 · ${activePersonas.length} 席`;

      ringSeatsEl.textContent = '';
      activePersonas.forEach((persona, idx) => {
        const seatTurns = turns.filter((t) => t.persona.id === persona.id || t.persona.name === persona.name);
        const isCurrent = isStreaming && !moderatorSpeaking && (
          activeSpeakerPersonaId === persona.id ||
          seatTurns.some((t) => t.key === activeSpeakerKey && t.status === 'speaking')
        );
        const hasError = seatTurns.some((t) => t.status === 'error');
        const hasSpoken = seatTurns.some((t) => t.status === 'done');

        const seatEl = document.createElement('div');
        seatEl.className = `rt-ring-seat${isCurrent ? ' is-speaking' : hasError ? ' is-error' : hasSpoken ? ' is-spoken' : ''}`;
        seatEl.style.setProperty('--rt-seat-color', sanitizeHexColor(persona.color, idx));

        if (isCurrent) {
          const pulse = document.createElement('span');
          pulse.className = 'rt-pulse-dot';
          seatEl.appendChild(pulse);
        }

        const av = document.createElement('span');
        av.textContent = persona.avatar || DEFAULT_AVATARS[idx % DEFAULT_AVATARS.length];
        av.setAttribute('aria-hidden', 'true');

        const nm = document.createElement('span');
        nm.textContent = persona.name;

        const tag = document.createElement('span');
        tag.className = 'rt-ring-tag';
        tag.textContent = isCurrent
          ? '正在发言…'
          : hasError
            ? '出错'
            : hasSpoken
              ? `✓ ${seatTurns.filter((t) => t.status === 'done').length}轮`
              : '候场';

        seatEl.append(av, nm, tag);
        ringSeatsEl.appendChild(seatEl);
      });

      // Moderator seat in ring
      const modSeat = document.createElement('div');
      const modDone = synthesisState.status === 'done';
      const modErr = synthesisState.status === 'error';
      modSeat.className = `rt-ring-seat${moderatorSpeaking ? ' is-speaking' : modErr ? ' is-error' : modDone ? ' is-spoken' : ''}`;
      modSeat.style.setProperty('--rt-seat-color', '#5b9cf0');

      if (moderatorSpeaking) {
        const pulse = document.createElement('span');
        pulse.className = 'rt-pulse-dot';
        modSeat.appendChild(pulse);
      }

      const modAv = document.createElement('span');
      modAv.textContent = '🎙️';
      modAv.setAttribute('aria-hidden', 'true');
      const modName = document.createElement('span');
      modName.textContent = '主持人';
      const modTag = document.createElement('span');
      modTag.className = 'rt-ring-tag';
      modTag.textContent = moderatorSpeaking ? '正在总结…' : modErr ? '出错' : modDone ? '✓ 已总结' : '待总结';

      modSeat.append(modAv, modName, modTag);
      ringSeatsEl.appendChild(modSeat);
    }

    function ensureRoundGroupDom(roundNum) {
      let refs = roundDomMap.get(roundNum);
      if (refs) {
        refs.badge.textContent = formatRoundHeading(roundNum, totalRounds, roundLabels.get(roundNum) || '');
        return refs;
      }

      const group = document.createElement('div');
      group.className = 'rt-round-group';
      group.setAttribute('data-rt-round', String(roundNum));

      const divider = document.createElement('div');
      divider.className = 'rt-round-divider';

      const badge = document.createElement('span');
      badge.className = 'rt-round-badge';
      badge.textContent = formatRoundHeading(roundNum, totalRounds, roundLabels.get(roundNum) || '');

      divider.appendChild(badge);

      const cardsWrap = document.createElement('div');
      cardsWrap.className = 'rt-round-cards';

      group.append(divider, cardsWrap);

      // Insert in ascending round order.
      let inserted = false;
      for (const existing of Array.from(roundsContainerEl.children)) {
        const existingRound = Number(existing.getAttribute('data-rt-round')) || 0;
        if (existingRound > roundNum) {
          roundsContainerEl.insertBefore(group, existing);
          inserted = true;
          break;
        }
      }
      if (!inserted) {
        roundsContainerEl.appendChild(group);
      }

      refs = { group, badge, cardsWrap };
      roundDomMap.set(roundNum, refs);
      return refs;
    }

    function updateTurnCardHeader(turn, refs) {
      refs.card.classList.toggle('is-speaking', turn.status === 'speaking');
      refs.card.classList.toggle('is-error', turn.status === 'error');

      refs.statusWrap.textContent = '';
      if (turn.durationMs != null) {
        const durStr = formatDurationMs(turn.durationMs);
        if (durStr) {
          refs.durationEl.textContent = durStr;
          refs.statusWrap.appendChild(refs.durationEl);
        }
      }

      if (turn.status === 'speaking') {
        const pill = document.createElement('span');
        pill.className = 'rt-speaking-pill';
        const dot = document.createElement('span');
        dot.className = 'rt-pulse-dot';
        const txt = document.createElement('span');
        txt.textContent = '正在发言…';
        pill.append(dot, txt);
        refs.statusWrap.appendChild(pill);
      } else {
        const pill = document.createElement('span');
        const statusMeta =
          turn.status === 'error'
            ? { text: '发言出错', cls: 'is-err' }
            : turn.status === 'aborted'
              ? { text: '已中止', cls: 'is-warn' }
              : { text: '已发言', cls: 'is-ok' };
        pill.className = `agent-status-pill ${statusMeta.cls}`;
        pill.textContent = statusMeta.text;
        refs.statusWrap.appendChild(pill);
      }
    }

    function ensureTurnCardDom(turn) {
      let refs = turnDomMap.get(turn.key);
      if (refs) return refs;

      stageEmptyEl.hidden = true;
      const roundRefs = ensureRoundGroupDom(turn.round);

      const card = document.createElement('article');
      card.className = 'rt-speaker-card';
      card.style.setProperty('--rt-seat-color', sanitizeHexColor(turn.persona.color, 0));

      const head = document.createElement('div');
      head.className = 'rt-speaker-head';

      const identity = document.createElement('div');
      identity.className = 'rt-speaker-identity';

      const avatar = document.createElement('span');
      avatar.className = 'rt-speaker-avatar';
      avatar.textContent = turn.persona.avatar || '💬';
      avatar.setAttribute('aria-hidden', 'true');

      const meta = document.createElement('div');
      meta.className = 'rt-speaker-meta';

      const nameEl = document.createElement('span');
      nameEl.className = 'rt-speaker-name';
      nameEl.textContent = turn.persona.name;

      meta.appendChild(nameEl);

      if (turn.persona.role) {
        const roleBadge = document.createElement('span');
        roleBadge.className = 'rt-role-badge';
        roleBadge.textContent = turn.persona.role;
        meta.appendChild(roleBadge);
      }

      identity.append(avatar, meta);

      const statusWrap = document.createElement('div');
      statusWrap.className = 'rt-speaker-right';

      const durationEl = document.createElement('span');
      durationEl.className = 'agent-modal-meta tabular-nums';

      head.append(identity, statusWrap);

      const bodyWrap = document.createElement('div');
      bodyWrap.className = 'rt-speaker-body';

      const placeholderEl = document.createElement('div');
      placeholderEl.className = 'rt-card-placeholder';
      placeholderEl.textContent = '正在组织观点…';

      const bodyEl = document.createElement('div');
      bodyEl.className = 'assistant-content rt-markdown-body';
      bodyEl.hidden = true;

      const errorEl = document.createElement('div');
      errorEl.className = 'rt-card-error';
      errorEl.hidden = true;

      bodyWrap.append(placeholderEl, bodyEl, errorEl);
      card.append(head, bodyWrap);
      roundRefs.cardsWrap.appendChild(card);

      refs = { card, statusWrap, durationEl, bodyEl, placeholderEl, errorEl };
      turnDomMap.set(turn.key, refs);
      updateTurnCardHeader(turn, refs);
      return refs;
    }

    function renderTurnBody(turn) {
      const refs = ensureTurnCardDom(turn);
      updateTurnCardHeader(turn, refs);

      if (turn.text) {
        refs.placeholderEl.hidden = true;
        refs.bodyEl.hidden = false;
        mountSafeMarkdown(refs.bodyEl, turn.text);
      } else {
        refs.bodyEl.hidden = true;
        refs.bodyEl.textContent = '';
        refs.placeholderEl.hidden = turn.status === 'error';
        refs.placeholderEl.textContent =
          turn.status === 'speaking'
            ? '正在组织观点…'
            : turn.status === 'aborted'
              ? '（发言已中止）'
              : '（无发言内容）';
      }

      if (turn.error) {
        refs.errorEl.hidden = false;
        refs.errorEl.textContent = turn.error;
      } else {
        refs.errorEl.hidden = true;
        refs.errorEl.textContent = '';
      }
    }

    function renderSynthesisCard() {
      if (!synthesisState.active) {
        synthesisCardEl.hidden = true;
        return;
      }
      stageEmptyEl.hidden = true;
      synthesisCardEl.hidden = false;

      synthesisStatusWrap.textContent = '';
      if (synthesisState.durationMs != null) {
        const dur = formatDurationMs(synthesisState.durationMs);
        if (dur) {
          const durEl = document.createElement('span');
          durEl.className = 'agent-modal-meta tabular-nums';
          durEl.textContent = dur;
          synthesisStatusWrap.appendChild(durEl);
        }
      }

      if (synthesisState.status === 'streaming') {
        const pill = document.createElement('span');
        pill.className = 'rt-speaking-pill';
        pill.style.setProperty('--rt-seat-color', 'var(--accent)');
        const dot = document.createElement('span');
        dot.className = 'rt-pulse-dot';
        const txt = document.createElement('span');
        txt.textContent = '正在凝练方案…';
        pill.append(dot, txt);
        synthesisStatusWrap.appendChild(pill);
      } else {
        const pill = document.createElement('span');
        const meta =
          synthesisState.status === 'error'
            ? { text: '总结出错', cls: 'is-err' }
            : synthesisState.status === 'aborted'
              ? { text: '已中止', cls: 'is-warn' }
              : { text: '最终结论', cls: 'is-ok' };
        pill.className = `agent-status-pill ${meta.cls}`;
        pill.textContent = meta.text;
        synthesisStatusWrap.appendChild(pill);
      }

      if (synthesisState.text) {
        synthesisPlaceholderEl.hidden = true;
        synthesisMarkdownEl.hidden = false;
        mountSafeMarkdown(synthesisMarkdownEl, synthesisState.text);
      } else {
        synthesisMarkdownEl.hidden = true;
        synthesisMarkdownEl.textContent = '';
        synthesisPlaceholderEl.hidden = synthesisState.status === 'error';
        synthesisPlaceholderEl.textContent =
          synthesisState.status === 'aborted'
            ? '（主持人总结已中止）'
            : '圆桌主持人正在综合各方观点，提炼最终行动方案…';
      }

      if (synthesisState.error) {
        synthesisErrorEl.hidden = false;
        synthesisErrorEl.textContent = synthesisState.error;
      } else {
        synthesisErrorEl.hidden = true;
        synthesisErrorEl.textContent = '';
      }
    }

    function flushDirtyMarkdown({ force = false } = {}) {
      if (!modal.isOpen()) return;
      const now = performance.now();
      const nearBottom = isNearBottom();
      let anyUpdated = false;
      let stillDirty = false;

      for (const turn of turns) {
        if (!turn.dirty) continue;
        const shouldThrottle =
          !force &&
          turn.text.length > HEAVY_MD_CHAR_THRESHOLD &&
          now - turn.lastRenderAt < HEAVY_MD_THROTTLE_MS;
        if (shouldThrottle) {
          stillDirty = true;
          continue;
        }
        turn.dirty = false;
        turn.lastRenderAt = now;
        renderTurnBody(turn);
        anyUpdated = true;
      }

      if (synthesisState.dirty) {
        const shouldThrottle =
          !force &&
          synthesisState.text.length > HEAVY_MD_CHAR_THRESHOLD &&
          now - synthesisState.lastRenderAt < HEAVY_MD_THROTTLE_MS;
        if (shouldThrottle) {
          stillDirty = true;
        } else {
          synthesisState.dirty = false;
          synthesisState.lastRenderAt = now;
          renderSynthesisCard();
          anyUpdated = true;
        }
      }

      if (anyUpdated) {
        scrollStageToBottomIfNeeded(nearBottom);
      }
      if (stillDirty && isStreaming) {
        scheduleMarkdownFlush();
      }
    }

    function scheduleMarkdownFlush() {
      if (rafId !== null) return;
      const tick = () => {
        rafId = null;
        flushDirtyMarkdown({ force: false });
      };
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(tick);
      } else {
        rafId = setTimeout(tick, 16);
      }
    }

    function clearStageTranscript() {
      turns = [];
      roundLabels.clear();
      turnDomMap.clear();
      roundDomMap.clear();
      roundsContainerEl.textContent = '';
      activeSpeakerKey = '';
      activeSpeakerPersonaId = '';
      moderatorSpeaking = false;
      synthesisState = {
        active: false,
        status: 'idle',
        text: '',
        error: '',
        durationMs: null,
        startedAt: 0,
        dirty: false,
        lastRenderAt: 0,
      };
      stageEmptyEl.hidden = false;
      synthesisCardEl.hidden = true;
      renderSpeakingBar();
      syncControlsState();
    }

    function compileRoundtableMarkdown() {
      const topicText = toSafeText(topicInput.value || currentTopic, '未命名话题');
      const preset = getSelectedPreset();
      const presetLabel = replayingRunMeta?.presetName
        ? replayingRunMeta.presetName
        : preset
          ? formatPresetTitle(preset.icon, preset.name)
          : '自定义圆桌';
      const seatsLine = activePersonas
        .map((p) => `${p.avatar} ${p.name}${p.role ? `（${p.role}）` : ''}`)
        .join('、');
      const timeLabel = formatTimestamp(replayingRunMeta?.createdAt || Date.now());

      const lines = [
        `# 圆桌智囊团纪要：${topicText}`,
        '',
        `- **讨论场景**：${presetLabel}`,
        `- **讨论轮数**：${totalRounds} 轮`,
        `- **参与席位**：${seatsLine || '未指定'}`,
        `- **记录时间**：${timeLabel}`,
        '',
        '---',
      ];

      const groupedByRound = new Map();
      for (const turn of turns) {
        if (!groupedByRound.has(turn.round)) groupedByRound.set(turn.round, []);
        groupedByRound.get(turn.round).push(turn);
      }

      const sortedRounds = Array.from(groupedByRound.keys()).sort((a, b) => a - b);
      for (const rNum of sortedRounds) {
        lines.push('', `## ${formatRoundHeading(rNum, totalRounds, roundLabels.get(rNum) || '')}`);
        for (const turn of groupedByRound.get(rNum)) {
          const rolePart = turn.persona.role ? `（${turn.persona.role}）` : '';
          lines.push('', `### ${turn.persona.avatar} ${turn.persona.name}${rolePart}`);
          if (turn.persona.stance) {
            lines.push(`> 立场：${turn.persona.stance}`);
            lines.push('');
          }
          lines.push(turn.text.trim() || '（无内容）');
        }
      }

      if (synthesisState.active && synthesisState.text.trim()) {
        lines.push('', '---', '', '## 🎙️ 主持人总结与行动方案', '', synthesisState.text.trim());
      }

      return lines.join('\n').trim();
    }

    function buildSendToChatPrompt() {
      const topicText = toSafeText(topicInput.value || currentTopic, '圆桌讨论议题');
      const minutes = compileRoundtableMarkdown();
      return [
        `以下是刚刚在「圆桌智囊团」中关于《${topicText}》的多角色辩论纪要与主持人行动方案，请基于各方观点与关键分歧，帮我继续深入追问、细化可执行方案：`,
        '',
        minutes,
      ].join('\n');
    }

    function syncControlsState() {
      topicInput.disabled = isStreaming;
      roundsSelect.disabled = isStreaming;
      sampleTopicBtn.disabled = isStreaming;
      customizerToggleBtn.disabled = isStreaming;
      resetPresetSeatsBtn.disabled = isStreaming;
      addSeatBtn.disabled = isStreaming || activePersonas.length >= MAX_SEATS;
      startBtn.disabled = isStreaming;
      startBtn.textContent = isStreaming ? '圆桌讨论进行中…' : '开始圆桌讨论';
      stopBtn.hidden = !isStreaming;
      stopBtn.disabled = !isStreaming;

      for (const card of presetGridEl.querySelectorAll('.rt-preset-card')) {
        card.disabled = isStreaming;
      }

      const hasExportableContent =
        !isStreaming && (turns.some((t) => t.text.trim()) || Boolean(synthesisState.text.trim()));
      actionBarEl.hidden = !hasExportableContent;
      if (hasExportableContent) {
        const spokenCount = turns.filter((t) => t.text.trim()).length;
        const synthPart = synthesisState.text.trim() ? ' · 含主持人总结方案' : '';
        actionBarMetaEl.textContent = `共 ${spokenCount} 条角色发言${synthPart}`;
      }
    }

    // --- Speaker Resolution & SSE Event Dispatcher ---
    function resolvePersonaFromEvent(event) {
      const rawObj = event?.persona ?? event?.speaker ?? event?.seat ?? null;
      const rawId = toSafeText(
        event?.personaId ?? event?.speakerId ?? event?.seatId ?? rawObj?.id
      );
      const rawName = toSafeText(
        event?.personaName ?? event?.speakerName ?? event?.name ?? rawObj?.name
      );
      const seatIndex = Number(event?.seatIndex ?? event?.speakerIndex ?? event?.personaIndex);

      let matched = null;
      if (rawId) {
        matched = activePersonas.find((p) => p.id === rawId) || null;
      }
      if (!matched && rawName) {
        matched = activePersonas.find((p) => p.name === rawName) || null;
      }
      if (!matched && Number.isInteger(seatIndex) && seatIndex >= 0 && seatIndex < activePersonas.length) {
        matched = activePersonas[seatIndex];
      }

      return normalizePersona(
        {
          ...(matched || {}),
          ...(rawObj && typeof rawObj === 'object' ? rawObj : {}),
          ...(rawId ? { id: rawId } : {}),
          ...(rawName ? { name: rawName } : {}),
          ...(event?.role ? { role: event.role } : {}),
          ...(event?.avatar ? { avatar: event.avatar } : {}),
          ...(event?.color ? { color: event.color } : {}),
          ...(event?.stance ? { stance: event.stance } : {}),
        },
        Number.isInteger(seatIndex) && seatIndex >= 0 ? seatIndex : turns.length
      );
    }

    function findOrCreateTurn(event, { createIfMissing = true } = {}) {
      const turnId = toSafeText(event?.turnId ?? event?.speechId);
      if (turnId) {
        const byId = turns.find((t) => t.key === turnId);
        if (byId) return byId;
      }

      const explicitRound = Number(event?.round ?? event?.roundNum);
      const roundNum = Number.isFinite(explicitRound) && explicitRound >= 1
        ? explicitRound
        : currentRound || 1;

      const rawId = toSafeText(
        event?.personaId ?? event?.speakerId ?? event?.seatId ?? event?.persona?.id ?? event?.speaker?.id
      );
      const rawName = toSafeText(
        event?.personaName ?? event?.speakerName ?? event?.name ?? event?.persona?.name ?? event?.speaker?.name
      );

      if (rawId || rawName) {
        for (let i = turns.length - 1; i >= 0; i -= 1) {
          const t = turns[i];
          if (t.round === roundNum && ((rawId && t.persona.id === rawId) || (rawName && t.persona.name === rawName))) {
            return t;
          }
        }
      } else if (activeSpeakerKey) {
        const current = turns.find((t) => t.key === activeSpeakerKey);
        if (current) return current;
      }

      if (!createIfMissing) return null;

      const persona = resolvePersonaFromEvent(event);
      const key = turnId || `r${roundNum}-${persona.id}-${turns.length}`;
      const turn = {
        key,
        round: roundNum,
        persona,
        text: '',
        status: 'speaking',
        error: '',
        durationMs: null,
        startedAt: performance.now(),
        dirty: false,
        lastRenderAt: 0,
      };
      turns.push(turn);
      ensureTurnCardDom(turn);
      return turn;
    }

    function handleRoundtableEvent(event) {
      if (!event || typeof event !== 'object' || !modal.isOpen()) return;

      const maybeRunId = toSafeText(event.runId ?? event.roundtableId ?? (event.type === 'roundtable_start' ? event.id : ''));
      if (maybeRunId) {
        currentRunId = maybeRunId;
      }

      const type = String(event.type || '').toLowerCase();

      // 1. Run start
      if (type === 'roundtable_start' || type === 'start' || type === 'init' || type === 'run_start') {
        const rCount = Number(event.rounds ?? event.totalRounds);
        if (Number.isFinite(rCount) && rCount >= 1) {
          totalRounds = rCount;
        }
        const serverPersonas = tryParseJson(event.personas ?? event.seats ?? event.participants);
        if (Array.isArray(serverPersonas) && serverPersonas.length >= MIN_SEATS) {
          activePersonas = serverPersonas.slice(0, MAX_SEATS).map((p, idx) => normalizePersona(p, idx));
          renderRosterPreview();
          renderCustomizerRows();
        }
        renderSpeakingBar();
        return;
      }

      // 2. Round start / done
      if (type === 'round_start' || type === 'round_begin') {
        const rNum = Number(event.round ?? event.roundNum ?? (Number.isFinite(Number(event.roundIndex)) ? Number(event.roundIndex) + 1 : currentRound));
        if (Number.isFinite(rNum) && rNum >= 1) {
          currentRound = rNum;
        }
        const tRounds = Number(event.totalRounds ?? event.rounds);
        if (Number.isFinite(tRounds) && tRounds >= 1) {
          totalRounds = tRounds;
        }
        const label = toSafeText(event.label ?? event.title);
        if (label) {
          roundLabels.set(currentRound, label);
        }
        ensureRoundGroupDom(currentRound);
        renderSpeakingBar();
        return;
      }

      if (type === 'round_done' || type === 'round_end' || type === 'round_complete') {
        flushDirtyMarkdown({ force: true });
        renderSpeakingBar();
        return;
      }

      // 3. Speaker turn start
      if (
        type === 'speaker_start' ||
        type === 'turn_start' ||
        type === 'persona_start' ||
        type === 'seat_start' ||
        type === 'speech_start'
      ) {
        const explicitRound = Number(event.round ?? event.roundNum);
        if (Number.isFinite(explicitRound) && explicitRound >= 1) {
          currentRound = explicitRound;
        }
        moderatorSpeaking = false;
        const turn = findOrCreateTurn(event, { createIfMissing: true });
        turn.status = 'speaking';
        turn.startedAt = performance.now();
        activeSpeakerKey = turn.key;
        activeSpeakerPersonaId = turn.persona.id;
        const nearBottom = isNearBottom();
        renderTurnBody(turn);
        renderSpeakingBar();
        scrollStageToBottomIfNeeded(nearBottom);
        return;
      }

      // 4. Speaker delta
      if (
        type === 'speaker_delta' ||
        type === 'turn_delta' ||
        type === 'persona_delta' ||
        type === 'speech_delta' ||
        type === 'text_delta' ||
        type === 'delta' ||
        type === 'content_delta' ||
        type === 'token'
      ) {
        const delta = resolveDeltaText(event);
        if (!delta) return;

        // If moderator is currently speaking and event has no speaker identifier, route to synthesis.
        const hasSpeakerInfo = Boolean(
          event.personaId || event.speakerId || event.seatId || event.persona || event.speaker || event.turnId
        );
        if (moderatorSpeaking && !hasSpeakerInfo) {
          synthesisState.active = true;
          synthesisState.status = 'streaming';
          synthesisState.text += delta;
          synthesisState.dirty = true;
          scheduleMarkdownFlush();
          return;
        }

        const turn = findOrCreateTurn(event, { createIfMissing: true });
        if (turn.status !== 'speaking') {
          turn.status = 'speaking';
          activeSpeakerKey = turn.key;
          activeSpeakerPersonaId = turn.persona.id;
          renderSpeakingBar();
        }
        turn.text += delta;
        turn.dirty = true;
        scheduleMarkdownFlush();
        return;
      }

      // 5. Speaker done / error
      if (
        type === 'speaker_done' ||
        type === 'turn_done' ||
        type === 'persona_done' ||
        type === 'speech_done' ||
        type === 'speaker_end' ||
        type === 'turn_end' ||
        type === 'speaker_complete'
      ) {
        const turn = findOrCreateTurn(event, { createIfMissing: true });
        const finalText = typeof event.text === 'string'
          ? event.text
          : typeof event.content === 'string'
            ? event.content
            : typeof event.fullText === 'string'
              ? event.fullText
              : '';
        if (finalText && (!turn.text || finalText.length >= turn.text.length)) {
          turn.text = finalText;
        }
        if (event.error) {
          const errStr = String(event.error);
          if (errStr === '已中止' || /abort/i.test(errStr)) {
            turn.status = 'aborted';
            turn.error = '';
          } else {
            turn.error = errStr;
            turn.status = 'error';
          }
        } else {
          turn.status = 'done';
        }
        const explicitDur = Number(event.durationMs ?? event.elapsedMs);
        turn.durationMs = Number.isFinite(explicitDur) && explicitDur >= 0
          ? explicitDur
          : turn.startedAt
            ? Math.max(0, performance.now() - turn.startedAt)
            : null;
        turn.dirty = false;
        if (activeSpeakerKey === turn.key) {
          activeSpeakerKey = '';
          activeSpeakerPersonaId = '';
        }
        renderTurnBody(turn);
        renderSpeakingBar();
        return;
      }

      if (type === 'speaker_error' || type === 'turn_error' || type === 'persona_error') {
        const turn = findOrCreateTurn(event, { createIfMissing: true });
        turn.status = 'error';
        turn.error = String(event.error || event.message || '该角色发言生成失败');
        turn.dirty = false;
        if (activeSpeakerKey === turn.key) {
          activeSpeakerKey = '';
          activeSpeakerPersonaId = '';
        }
        renderTurnBody(turn);
        renderSpeakingBar();
        return;
      }

      // 6. Moderator Synthesis (`synthesis_*` and aliases)
      if (
        type === 'synthesis_start' ||
        type === 'moderator_start' ||
        type === 'verdict_start' ||
        type === 'summary_start'
      ) {
        flushDirtyMarkdown({ force: true });
        activeSpeakerKey = '';
        activeSpeakerPersonaId = '';
        moderatorSpeaking = true;
        synthesisState.active = true;
        synthesisState.status = 'streaming';
        synthesisState.error = '';
        synthesisState.startedAt = performance.now();
        const nearBottom = isNearBottom();
        renderSynthesisCard();
        renderSpeakingBar();
        scrollStageToBottomIfNeeded(nearBottom);
        return;
      }

      if (
        type === 'synthesis_delta' ||
        type === 'moderator_delta' ||
        type === 'verdict_delta' ||
        type === 'summary_delta'
      ) {
        const delta = resolveDeltaText(event);
        if (!delta) return;
        if (!synthesisState.active) {
          moderatorSpeaking = true;
          synthesisState.active = true;
          synthesisState.status = 'streaming';
          synthesisState.startedAt = performance.now();
          renderSpeakingBar();
        }
        synthesisState.text += delta;
        synthesisState.dirty = true;
        scheduleMarkdownFlush();
        return;
      }

      if (
        type === 'synthesis_done' ||
        type === 'moderator_done' ||
        type === 'verdict_done' ||
        type === 'summary_done' ||
        type === 'synthesis_end' ||
        type === 'synthesis_complete'
      ) {
        moderatorSpeaking = false;
        synthesisState.active = true;
        const finalText = typeof event.text === 'string'
          ? event.text
          : typeof event.content === 'string'
            ? event.content
            : typeof event.synthesis === 'string'
              ? event.synthesis
              : '';
        if (finalText && (!synthesisState.text || finalText.length >= synthesisState.text.length)) {
          synthesisState.text = finalText;
        }
        if (event.error) {
          const errStr = String(event.error);
          if (errStr === '已中止' || /abort/i.test(errStr)) {
            synthesisState.status = 'aborted';
            synthesisState.error = '';
          } else {
            synthesisState.error = errStr;
            synthesisState.status = 'error';
          }
        } else {
          synthesisState.status = 'done';
        }
        const explicitDur = Number(event.durationMs ?? event.elapsedMs);
        synthesisState.durationMs = Number.isFinite(explicitDur) && explicitDur >= 0
          ? explicitDur
          : synthesisState.startedAt
            ? Math.max(0, performance.now() - synthesisState.startedAt)
            : null;
        synthesisState.dirty = false;
        renderSynthesisCard();
        renderSpeakingBar();
        return;
      }

      if (type === 'synthesis_error' || type === 'moderator_error') {
        moderatorSpeaking = false;
        synthesisState.active = true;
        synthesisState.status = 'error';
        synthesisState.error = String(event.error || event.message || '主持人总结生成失败');
        synthesisState.dirty = false;
        renderSynthesisCard();
        renderSpeakingBar();
        return;
      }

      // 7. Complete / Aborted / Error
      if (type === 'roundtable_done' || type === 'done' || type === 'complete' || type === 'run_done') {
        activeSpeakerKey = '';
        activeSpeakerPersonaId = '';
        moderatorSpeaking = false;

        if (event.aborted === true) {
          markActiveAsAborted();
          flushDirtyMarkdown({ force: true });
          historyLoaded = false;
          return;
        }

        // If backend sent final synthesis text only on done, pick it up gracefully.
        const doneSynthesis = typeof event.synthesis === 'string'
          ? event.synthesis
          : typeof event.summary === 'string'
            ? event.summary
            : typeof event.run?.synthesis === 'string'
              ? event.run.synthesis
              : '';
        if (doneSynthesis && !synthesisState.text) {
          synthesisState.active = true;
          synthesisState.text = doneSynthesis;
          synthesisState.status = 'done';
          synthesisState.dirty = true;
        }

        for (const turn of turns) {
          if (turn.status === 'speaking') {
            turn.status = turn.error ? 'error' : 'done';
            turn.dirty = true;
          }
        }
        if (synthesisState.status === 'streaming') {
          synthesisState.status = synthesisState.error ? 'error' : 'done';
          synthesisState.dirty = true;
        }

        flushDirtyMarkdown({ force: true });
        renderSynthesisCard();
        renderSpeakingBar();
        historyLoaded = false;
        return;
      }

      if (type === 'roundtable_aborted' || type === 'aborted') {
        markActiveAsAborted();
        return;
      }

      if (type === 'roundtable_error' || type === 'error' || type === 'run_error') {
        bannerError = String(event.error || event.message || '圆桌讨论流式执行出错');
        renderBanner();
        activeSpeakerKey = '';
        activeSpeakerPersonaId = '';
        moderatorSpeaking = false;
        renderSpeakingBar();
      }
    }

    function markActiveAsAborted() {
      activeSpeakerKey = '';
      activeSpeakerPersonaId = '';
      moderatorSpeaking = false;
      for (const turn of turns) {
        if (turn.status === 'speaking') {
          turn.status = 'aborted';
          turn.dirty = false;
          renderTurnBody(turn);
        }
      }
      if (synthesisState.status === 'streaming') {
        synthesisState.status = 'aborted';
        synthesisState.dirty = false;
        renderSynthesisCard();
      }
      renderSpeakingBar();
    }

    // --- Actions ---
    async function handleStartRoundtable(e) {
      if (e) e.preventDefault();
      if (isStreaming) return;

      const topicText = topicInput.value.trim();
      if (!topicText) {
        bannerError = '请先输入想要讨论的话题、问题或辩题。';
        renderBanner();
        topicInput.focus();
        return;
      }

      const sanitizedPersonas = activePersonas
        .slice(0, MAX_SEATS)
        .map((p, idx) => normalizePersona(p, idx));
      if (sanitizedPersonas.length < MIN_SEATS) {
        bannerError = `圆桌讨论至少需要 ${MIN_SEATS} 位角色席位。`;
        renderBanner();
        return;
      }

      activePersonas = sanitizedPersonas;
      currentTopic = topicText;
      selectedRounds = roundsSelect.value === '1' ? 1 : 2;
      totalRounds = selectedRounds;
      currentRound = 1;
      currentRunId = '';
      replayingRunMeta = null;
      bannerError = '';
      renderBanner();
      renderReplayBanner();
      renderRosterPreview();
      renderCustomizerRows();
      clearStageTranscript();

      isStreaming = true;
      stageEmptyEl.hidden = true;
      renderSpeakingBar();
      syncControlsState();

      const controller = new AbortController();
      streamController = controller;

      const selectedPreset = getSelectedPreset();
      const personasCustomized =
        !selectedPreset ||
        !presetsLoadedFromServer ||
        selectedPreset.personas.length !== activePersonas.length ||
        selectedPreset.personas.some((base, i) => {
          const cur = activePersonas[i];
          return (
            !cur ||
            cur.id !== base.id ||
            cur.name !== base.name ||
            cur.role !== base.role ||
            cur.stance !== base.stance ||
            cur.avatar !== base.avatar ||
            cur.color.toLowerCase() !== base.color.toLowerCase()
          );
        });

      const payload = {
        topic: topicText,
        presetId: selectedPresetId,
        rounds: selectedRounds,
        ...(personasCustomized
          ? {
              customPersonas: activePersonas.map((p) => ({
                id: p.id,
                name: p.name,
                role: p.role,
                stance: p.stance,
                avatar: p.avatar,
                color: p.color,
              })),
            }
          : {}),
      };

      try {
        await streamRoundtableSse(payload, {
          signal: controller.signal,
          onEvent: handleRoundtableEvent,
        });
        if (!modal.isOpen()) return;
        for (const turn of turns) {
          if (turn.status === 'speaking') {
            turn.status = turn.error ? 'error' : 'done';
            turn.dirty = true;
          }
        }
        if (synthesisState.status === 'streaming') {
          synthesisState.status = synthesisState.error ? 'error' : 'done';
          synthesisState.dirty = true;
        }
        activeSpeakerKey = '';
        activeSpeakerPersonaId = '';
        moderatorSpeaking = false;
        flushDirtyMarkdown({ force: true });
        renderSynthesisCard();
        renderSpeakingBar();
        historyLoaded = false;
      } catch (err) {
        if (!modal.isOpen()) return;
        if (err?.name === 'AbortError') {
          markActiveAsAborted();
          safeToast('已中止圆桌讨论', 'info', 2000);
        } else {
          bannerError = err?.message || '圆桌讨论请求失败，请检查模型配置或稍后重试。';
          renderBanner();
          markActiveAsAborted();
        }
      } finally {
        if (streamController === controller) {
          streamController = null;
        }
        isStreaming = false;
        cancelPendingRaf();
        if (modal.isOpen()) {
          renderSpeakingBar();
          syncControlsState();
        }
      }
    }

    async function loadPresets() {
      if (presetsController) {
        try {
          presetsController.abort();
        } catch {
          // Ignore abort errors.
        }
      }
      const ctrl = new AbortController();
      presetsController = ctrl;
      try {
        const res = await api.listPresets(ctrl.signal);
        if (!modal.isOpen()) return;
        const normalized = normalizePresetsPayload(res);
        if (normalized.length > 0) {
          presetsLoadedFromServer = true;
          presets = normalized;
          if (!replayingRunMeta && !isStreaming) {
            const exists = presets.some((p) => p.id === selectedPresetId);
            if (!exists) {
              selectedPresetId = presets[0].id;
            }
            const curPreset = getSelectedPreset();
            if (curPreset && turns.length === 0) {
              activePersonas = clonePersonas(curPreset.personas);
              selectedRounds = curPreset.defaultRounds === 1 ? 1 : 2;
              roundsSelect.value = String(selectedRounds);
            }
          }
          renderPresetStrip();
          renderRosterPreview();
          renderCustomizerRows();
          syncControlsState();
        }
      } catch (err) {
        if (err?.name === 'AbortError') return;
        // Silently keep built-in fallback presets so UI remains usable offline.
      } finally {
        if (presetsController === ctrl) {
          presetsController = null;
        }
      }
    }

    function updateHistoryCountBadge() {
      if (historyRuns.length > 0) {
        historyCountBadge.hidden = false;
        historyCountBadge.textContent = String(historyRuns.length);
      } else {
        historyCountBadge.hidden = true;
        historyCountBadge.textContent = '';
      }
    }

    function applyRunReplayToStage(run) {
      if (isStreaming) {
        abortActiveStream({ notifyServer: true });
        isStreaming = false;
      }

      clearStageTranscript();
      bannerError = '';
      renderBanner();

      currentRunId = run.id;
      currentTopic = run.topic;
      topicInput.value = run.topic;

      if (run.presetId && presets.some((p) => p.id === run.presetId)) {
        selectedPresetId = run.presetId;
      }
      if (run.personas.length > 0) {
        activePersonas = clonePersonas(run.personas.slice(0, MAX_SEATS));
      }

      selectedRounds = run.rounds === 1 ? 1 : 2;
      roundsSelect.value = String(selectedRounds);
      totalRounds = Math.max(
        run.rounds,
        run.turns.reduce((max, t) => Math.max(max, t.round), 1)
      );
      currentRound = totalRounds;

      replayingRunMeta = {
        id: run.id,
        createdAt: run.createdAt,
        presetName: formatPresetTitle(run.presetIcon, run.presetName),
      };

      turns = run.turns.map((t) => ({ ...t, dirty: false }));
      synthesisState = { ...run.synthesis, dirty: false };

      renderReplayBanner();
      renderPresetStrip();
      renderRosterPreview();
      renderCustomizerRows();

      if (turns.length > 0) {
        stageEmptyEl.hidden = true;
        for (const turn of turns) {
          ensureTurnCardDom(turn);
          renderTurnBody(turn);
        }
      }
      renderSynthesisCard();
      renderSpeakingBar();
      syncControlsState();
      switchTab('stage');
      if (modal.body) {
        modal.body.scrollTop = 0;
      }
      safeToast('已加载历史圆桌回放', 'success', 2000);
    }

    async function handleReplayRun(runSummary, replayBtn) {
      if (!runSummary) return;
      if (runSummary.hasFullTranscript || !runSummary.id) {
        applyRunReplayToStage(runSummary);
        return;
      }

      const prevText = replayBtn.textContent;
      replayBtn.disabled = true;
      replayBtn.textContent = '加载中…';
      try {
        const detail = await api.getRun(runSummary.id);
        if (!modal.isOpen()) return;
        const normalized = normalizeRunRecord(detail?.run ?? detail, presets);
        applyRunReplayToStage(normalized);
      } catch (err) {
        if (!modal.isOpen()) return;
        safeToast(`加载圆桌回放失败：${err?.message || '未知错误'}`, 'error', 2800);
      } finally {
        if (modal.isOpen()) {
          replayBtn.disabled = false;
          replayBtn.textContent = prevText;
        }
      }
    }

    async function handleDeleteRun(run) {
      if (!run?.id || deletingIds.has(run.id)) return;

      if (!deleteConfirmIds.has(run.id)) {
        deleteConfirmIds.add(run.id);
        const timer = setTimeout(() => {
          deleteConfirmIds.delete(run.id);
          deleteConfirmTimers.delete(run.id);
          if (modal.isOpen()) renderHistoryList();
        }, DELETE_CONFIRM_RESET_MS);
        deleteConfirmTimers.set(run.id, timer);
        renderHistoryList();
        return;
      }

      const existingTimer = deleteConfirmTimers.get(run.id);
      if (existingTimer) {
        clearTimeout(existingTimer);
        deleteConfirmTimers.delete(run.id);
      }
      deleteConfirmIds.delete(run.id);
      deletingIds.add(run.id);
      renderHistoryList();

      try {
        await api.deleteRun(run.id);
        if (!modal.isOpen()) return;
        historyRuns = historyRuns.filter((item) => item.id !== run.id);
        if (replayingRunMeta?.id === run.id) {
          replayingRunMeta = null;
          renderReplayBanner();
        }
        updateHistoryCountBadge();
        safeToast('已删除圆桌讨论记录', 'info', 2200);
      } catch (err) {
        if (!modal.isOpen()) return;
        safeToast(`删除记录失败：${err?.message || '未知错误'}`, 'error', 2800);
      } finally {
        deletingIds.delete(run.id);
        if (modal.isOpen()) renderHistoryList();
      }
    }

    function renderHistoryList() {
      historyContentEl.textContent = '';

      if (historyLoading) {
        const loading = document.createElement('div');
        loading.className = 'agent-modal-empty';
        loading.textContent = '正在加载历史圆桌记录…';
        historyContentEl.appendChild(loading);
        return;
      }

      if (historyError) {
        const errBox = document.createElement('div');
        errBox.className = 'rt-error-banner';
        errBox.textContent = historyError;
        historyContentEl.appendChild(errBox);
        return;
      }

      historyMetaEl.textContent = historyRuns.length
        ? `共 ${historyRuns.length} 条圆桌讨论记录`
        : '暂无已保存的圆桌讨论记录';

      if (!historyRuns.length) {
        const empty = document.createElement('div');
        empty.className = 'agent-modal-empty';
        empty.textContent = '还没有历史圆桌记录。先去「圆桌讨论室」发起一场多角色头脑风暴吧。';
        historyContentEl.appendChild(empty);
        return;
      }

      for (const run of historyRuns) {
        const card = document.createElement('article');
        card.className = 'rt-history-card';

        const head = document.createElement('div');
        head.className = 'rt-history-head';

        const main = document.createElement('div');
        main.className = 'rt-history-main';

        const topicEl = document.createElement('div');
        topicEl.className = 'rt-history-topic';
        topicEl.textContent = run.topic;

        const metaRow = document.createElement('div');
        metaRow.className = 'rt-history-meta';

        const presetBadge = document.createElement('span');
        presetBadge.className = 'agent-status-pill';
        presetBadge.textContent = formatPresetTitle(run.presetIcon, run.presetName);

        const countSpan = document.createElement('span');
        const speechesPart = run.transcriptCount > 0 ? ` · ${run.transcriptCount} 条发言` : '';
        countSpan.textContent = `${run.personasCount || run.personas.length || 0} 位角色 · ${run.rounds} 轮${speechesPart}`;

        const statusMeta = formatRunStatusBadge(run.status);
        const statusPill = document.createElement('span');
        statusPill.className = `agent-status-pill ${statusMeta.cls}`;
        statusPill.textContent = statusMeta.text;

        metaRow.append(presetBadge, countSpan, statusPill);

        if (run.createdAt) {
          const timeSpan = document.createElement('span');
          timeSpan.className = 'tabular-nums';
          timeSpan.textContent = formatTimestamp(run.createdAt);
          metaRow.appendChild(timeSpan);
        }

        main.append(topicEl, metaRow);

        if (run.personas.length > 0) {
          const seatsRow = document.createElement('div');
          seatsRow.className = 'rt-history-seats';
          run.personas.slice(0, MAX_SEATS).forEach((p, idx) => {
            const mini = document.createElement('span');
            mini.className = 'rt-history-seat-mini';
            mini.style.setProperty('--rt-seat-color', sanitizeHexColor(p.color, idx));
            mini.textContent = `${p.avatar} ${p.name}`;
            seatsRow.appendChild(mini);
          });
          main.appendChild(seatsRow);
        }

        if (run.synthesisPreview) {
          const snippet = document.createElement('div');
          snippet.className = 'rt-history-snippet';
          snippet.textContent = run.synthesisPreview.replace(/\s+/g, ' ').slice(0, 180);
          main.appendChild(snippet);
        }

        const actions = document.createElement('div');
        actions.className = 'rt-history-actions';

        const replayBtn = document.createElement('button');
        replayBtn.type = 'button';
        replayBtn.className = 'inline-card-btn is-primary';
        replayBtn.textContent = '查看回放';
        replayBtn.addEventListener('click', () => void handleReplayRun(run, replayBtn));

        const isDeleting = deletingIds.has(run.id);
        const isConfirming = deleteConfirmIds.has(run.id);
        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = `ghost-button small-button danger-hover${isConfirming ? ' is-danger' : ''}`;
        deleteBtn.disabled = isDeleting || !run.id;
        deleteBtn.textContent = isDeleting ? '删除中…' : isConfirming ? '确认删除？' : '删除';
        deleteBtn.addEventListener('click', () => void handleDeleteRun(run));

        actions.append(replayBtn, deleteBtn);
        head.append(main, actions);
        card.appendChild(head);
        historyContentEl.appendChild(card);
      }
    }

    async function loadHistory({ force = false } = {}) {
      if (historyLoading && !force) return;
      if (historyController) {
        try {
          historyController.abort();
        } catch {
          // Ignore abort errors.
        }
      }
      const ctrl = new AbortController();
      historyController = ctrl;
      historyLoading = true;
      historyError = '';
      refreshHistoryBtn.disabled = true;
      renderHistoryList();

      try {
        const res = await api.listRuns(ctrl.signal);
        if (!modal.isOpen()) return;
        const rawList = Array.isArray(res)
          ? res
          : Array.isArray(res?.runs)
            ? res.runs
            : Array.isArray(res?.items)
              ? res.items
              : Array.isArray(res?.history)
                ? res.history
                : [];
        historyRuns = rawList.map((item) => normalizeRunRecord(item, presets));
        historyLoaded = true;
        updateHistoryCountBadge();
      } catch (err) {
        if (err?.name === 'AbortError' || !modal.isOpen()) return;
        historyError = err?.message || '获取历史圆桌记录失败';
      } finally {
        if (historyController === ctrl) {
          historyController = null;
        }
        historyLoading = false;
        refreshHistoryBtn.disabled = false;
        if (modal.isOpen()) {
          renderHistoryList();
        }
      }
    }

    function switchTab(nextTab) {
      activeTab = nextTab === 'history' ? 'history' : 'stage';
      const isStage = activeTab === 'stage';

      stageTabBtn.classList.toggle('is-active', isStage);
      stageTabBtn.setAttribute('aria-selected', isStage ? 'true' : 'false');
      historyTabBtn.classList.toggle('is-active', !isStage);
      historyTabBtn.setAttribute('aria-selected', !isStage ? 'true' : 'false');

      stageView.hidden = !isStage;
      historyView.hidden = isStage;

      if (!isStage && !historyLoaded) {
        void loadHistory();
      }
    }

    // --- Event Listeners ---
    stageTabBtn.addEventListener('click', () => switchTab('stage'));
    historyTabBtn.addEventListener('click', () => switchTab('history'));

    customizerToggleBtn.addEventListener('click', () => {
      if (isStreaming) return;
      customizerOpen = !customizerOpen;
      customizerPanel.hidden = !customizerOpen;
      customizerToggleBtn.classList.toggle('is-open', customizerOpen);
      customizerToggleBtn.setAttribute('aria-expanded', customizerOpen ? 'true' : 'false');
      customizerToggleBtn.textContent = customizerOpen ? '收起角色立场 ▴' : '自定义角色立场 ▾';
    });

    addSeatBtn.addEventListener('click', () => {
      if (isStreaming || activePersonas.length >= MAX_SEATS) return;
      const idx = activePersonas.length;
      activePersonas.push({
        id: `custom-seat-${Date.now()}-${idx + 1}`,
        name: `新席位 ${idx + 1}`,
        role: '独立观察者',
        avatar: DEFAULT_AVATARS[idx % DEFAULT_AVATARS.length],
        color: SEAT_COLOR_PALETTE[idx % SEAT_COLOR_PALETTE.length],
        stance: '从独特第三方视角提出补充洞见与关键反问。',
      });
      renderRosterPreview();
      renderCustomizerRows();
      syncControlsState();
    });

    resetPresetSeatsBtn.addEventListener('click', () => {
      if (isStreaming) return;
      const preset = getSelectedPreset();
      if (!preset) return;
      activePersonas = clonePersonas(preset.personas);
      renderRosterPreview();
      renderCustomizerRows();
      syncControlsState();
      safeToast('已恢复当前场景默认角色阵容', 'info', 1800);
    });

    roundsSelect.addEventListener('change', () => {
      selectedRounds = roundsSelect.value === '1' ? 1 : 2;
      if (!isStreaming) totalRounds = selectedRounds;
    });

    sampleTopicBtn.addEventListener('click', () => {
      if (isStreaming) return;
      const preset = getSelectedPreset();
      if (!preset?.sampleTopic) return;
      topicInput.value = preset.sampleTopic;
      currentTopic = preset.sampleTopic;
      topicInput.focus();
    });

    topicForm.addEventListener('submit', (e) => void handleStartRoundtable(e));
    topicInput.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void handleStartRoundtable();
      }
    });

    stopBtn.addEventListener('click', () => {
      if (!isStreaming) return;
      abortActiveStream({ notifyServer: true });
    });

    replayNewBtn.addEventListener('click', () => {
      replayingRunMeta = null;
      currentRunId = '';
      renderReplayBanner();
      clearStageTranscript();
      topicInput.focus();
    });

    copyMinutesBtn.addEventListener('click', async () => {
      const md = compileRoundtableMarkdown();
      if (!md) return;
      try {
        await copyTextToClipboard(md);
        copyMinutesBtn.textContent = '已复制纪要 ✓';
        safeToast('已复制全部圆桌纪要 (Markdown)', 'success', 2200);
        setTimeout(() => {
          if (modal.isOpen()) {
            copyMinutesBtn.textContent = '复制全部纪要 (Markdown)';
          }
        }, 1600);
      } catch {
        safeToast('复制失败，请检查剪贴板权限', 'error', 2400);
      }
    });

    exportMdBtn.addEventListener('click', () => {
      const md = compileRoundtableMarkdown();
      if (!md) return;
      const filename = buildExportFilename(topicInput.value || currentTopic);
      downloadMarkdownFile(filename, md);
      safeToast(`已导出 ${filename}`, 'success', 2200);
    });

    sendToChatBtn.addEventListener('click', async () => {
      const promptText = buildSendToChatPrompt();
      if (!promptText) return;
      if (typeof onSendToChat === 'function') {
        try {
          onSendToChat(promptText);
          safeToast('已将圆桌纪要带回当前对话', 'success', 2200);
          modal.close?.();
        } catch (err) {
          safeToast(`带回对话失败：${err?.message || '未知错误'}`, 'error', 2600);
        }
      } else {
        try {
          await copyTextToClipboard(promptText);
          safeToast('未绑定对话输入框，已为您复制圆桌续聊提示词', 'info', 2600);
        } catch {
          safeToast('无法带回对话，请手动复制纪要', 'warning', 2400);
        }
      }
    });

    refreshHistoryBtn.addEventListener('click', () => void loadHistory({ force: true }));

    // --- Initial Render & Fetch ---
    renderPresetStrip();
    renderRosterPreview();
    renderCustomizerRows();
    renderReplayBanner();
    renderSpeakingBar();
    syncControlsState();

    void loadPresets();

    if (typeof initialTopic === 'string' && initialTopic.trim()) {
      requestAnimationFrame(() => {
        if (modal.isOpen()) topicInput.focus();
      });
    }

    return modal;
  }

  return { openRoundtableModal };
}
