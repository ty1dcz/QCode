// Command Palette (Ctrl+K) and Settings Modal overlays (strictly XSS-safe DOM rendering).
import {
  compactSession,
  getCdpStatus,
  getHealth,
  getModels,
  getPermissions,
  getRuntimeSettings,
  getWorkspaceTree,
  listExtensions,
  listMcpServers,
  listSessions,
  saveRuntimeSettings,
  searchWorkspaceSymbols,
  setPermissionMode,
  toggleExtension,
} from './api.js';
import { getState, setState, showToast, subscribe } from './state.js';
import { normalizeCdpStatus } from './agent-modals.js';

const THEME_STORAGE_KEY = 'js-agent-theme';
const FILE_CACHE_TTL_MS = 30_000;
const MAX_PALETTE_RESULTS = 45;
const MAX_FILES_RESULTS = 20;
const MAX_SESSIONS_RESULTS = 10;

const SHORTCUTS = [
  { keys: 'Ctrl + K', desc: '打开命令面板（搜索命令 / 会话 / 文件 / @符号）' },
  { keys: 'Ctrl + P', desc: '快速跳转工作区代码符号 (@symbol)' },
  { keys: 'Ctrl + Shift + F', desc: '在当前会话消息中查找并高亮文本' },
  { keys: 'Ctrl + Shift + Z', desc: '切换无干扰专注阅读模式 (Zen Mode)' },
  { keys: 'Ctrl + ,', desc: '打开 / 关闭设置窗口' },
  { keys: 'Ctrl + N', desc: '新建对话' },
  { keys: 'Ctrl + B', desc: '展开 / 折叠左侧边栏' },
  { keys: 'Ctrl + J', desc: '打开 / 隐藏底部终端' },
  { keys: 'Ctrl + I', desc: '展开 / 折叠右侧检视器' },
  { keys: 'Enter', desc: '发送消息（流式生成时自动按插话/追问排队）' },
  { keys: 'Shift + Enter', desc: '在输入框中换行' },
  { keys: '↑ / ↓', desc: '浏览终端历史或补全菜单项' },
  { keys: 'Esc', desc: '关闭当前弹窗、面板或补全菜单' },
];

const COPY_ICON_SHAPES = [
  ['rect', { width: 14, height: 14, x: 8, y: 8, rx: 2, ry: 2 }],
  ['path', { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' }],
];

async function copyTextToClipboard(text) {
  const str = String(text ?? '');
  if (!str) return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch {
      // Fall through to textarea fallback.
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function createSvgIcon(shapes, size = 15) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
    svg.appendChild(node);
  }
  return svg;
}

const SETTINGS_NAV_GROUPS = [
  {
    label: '常规',
    items: [
      {
        id: 'general',
        label: '常规与环境',
        title: '常规与环境',
        subtitle: '查看运行环境状态、外观主题与工作台快捷操作',
        keywords: '常规 环境 状态 模型 model baseurl url sqlite 存储 上下文 窗口 工具包 主题 theme dark light 深色 浅色 快捷',
        icon: [
          ['line', { x1: 4, y1: 21, x2: 4, y2: 14 }],
          ['line', { x1: 4, y1: 10, x2: 4, y2: 3 }],
          ['line', { x1: 12, y1: 21, x2: 12, y2: 12 }],
          ['line', { x1: 12, y1: 8, x2: 12, y2: 3 }],
          ['line', { x1: 20, y1: 21, x2: 20, y2: 16 }],
          ['line', { x1: 20, y1: 12, x2: 20, y2: 3 }],
          ['line', { x1: 2, y1: 14, x2: 6, y2: 14 }],
          ['line', { x1: 10, y1: 8, x2: 14, y2: 8 }],
          ['line', { x1: 18, y1: 16, x2: 22, y2: 16 }],
        ],
      },
      {
        id: 'runtime',
        label: '权限与策略',
        title: '权限与运行策略',
        subtitle: '配置工具审批档位、轮数上限、接口协议与 ExecPolicy 命令规则',
        keywords: '权限 只读 询问 自动 工作模式 计划 执行 轮数 maxToolRounds 延迟加载 接口协议 protocol responses chat execpolicy 命令规则 白名单 模型路由 routing research worker utility docker 扩展',
        icon: [
          ['path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }],
          ['path', { d: 'm9 12 2 2 4-4' }],
        ],
      },
    ],
  },
  {
    label: '工具与集成',
    items: [
      {
        id: 'mcp',
        label: 'MCP 服务器',
        title: 'MCP 服务器管理',
        subtitle: '配置并连接外部 stdio / HTTP / SSE 工具服务',
        keywords: 'mcp 服务器 server stdio http sse 外部工具',
        mounted: true,
        icon: [
          ['path', { d: 'M12 22v-5' }],
          ['path', { d: 'M9 8V2' }],
          ['path', { d: 'M15 8V2' }],
          ['path', { d: 'M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z' }],
        ],
      },
      {
        id: 'cdp',
        label: 'CDP 浏览器',
        title: 'CDP 浏览器连接',
        subtitle: '连接本机 Chrome / Edge 远程调试端口并管理活动标签页',
        keywords: 'cdp 浏览器 chrome edge 调试端口 9222 标签页',
        mounted: true,
        icon: [
          ['circle', { cx: 12, cy: 12, r: 10 }],
          ['path', { d: 'M2 12h20' }],
          ['path', { d: 'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z' }],
        ],
      },
      {
        id: 'search',
        label: '联网搜索',
        title: '联网搜索配置',
        subtitle: '选择搜索提供方并安全管理 API 密钥',
        keywords: '联网搜索 web search tavily brave serper searxng duckduckgo api key',
        mounted: true,
        icon: [
          ['circle', { cx: 11, cy: 11, r: 8 }],
          ['path', { d: 'm21 21-4.3-4.3' }],
        ],
      },
      {
        id: 'automation',
        label: '自动化与 Hooks',
        title: '自动化与故障转移',
        subtitle: '管理改后 Hooks、定时任务、模型故障转移链与可选能力',
        keywords: '自动化 hooks 定时任务 cron schedule 故障转移 fallback lsp docker pty',
        mounted: true,
        icon: [
          ['polygon', { points: '13 2 3 14 12 14 11 22 21 10 12 10 13 2' }],
        ],
      },
    ],
  },
  {
    label: '数据与系统',
    items: [
      {
        id: 'usage',
        label: '用量与模型',
        title: '用量与模型配置',
        subtitle: '查看 Token 用量、估算费用并覆写上下文窗口与单价',
        keywords: '用量 费用 tokens cost price 单价 上下文窗口 模型配置 统计',
        mounted: true,
        icon: [
          ['path', { d: 'M3 3v18h18' }],
          ['path', { d: 'm19 9-5 5-4-4-3 3' }],
        ],
      },
      {
        id: 'updates',
        label: '软件更新',
        title: '软件更新',
        subtitle: '检查客户端新版本并配置 GitHub / Generic 更新源',
        keywords: '软件更新 update 版本 github generic token prerelease',
        icon: [
          ['path', { d: 'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }],
          ['path', { d: 'M3 3v5h5' }],
          ['path', { d: 'M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16' }],
          ['path', { d: 'M16 16h5v5' }],
        ],
      },
      {
        id: 'shortcuts',
        label: '快捷键',
        title: '快捷键速查',
        subtitle: '工作台全局键盘快捷键一览',
        keywords: '快捷键 shortcuts keyboard ctrl esc',
        icon: [
          ['rect', { width: 20, height: 14, x: 2, y: 5, rx: 2 }],
          ['path', { d: 'M6 9h.01M10 9h.01M14 9h.01M18 9h.01M8 13h.01M12 13h.01M16 13h.01M7 17h10' }],
        ],
      },
    ],
  },
];

const SETTINGS_TAB_MAP = new Map(
  SETTINGS_NAV_GROUPS.flatMap((group) => group.items.map((item) => [item.id, item]))
);

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function formatContextWindowLabel(tokens) {
  const n = Number(tokens);
  const safe = Number.isFinite(n) && n >= 1024 ? Math.round(n) : 128000;
  if (safe >= 1_000_000) {
    const m = safe / 1_000_000;
    return Math.abs(m - Math.round(m)) < 0.08 ? `${Math.round(m)}M` : `${Number(m.toFixed(1))}M`;
  }
  if (safe >= 1024 && safe % 1024 === 0 && safe % 1000 !== 0) {
    const kBin = safe / 1024;
    if (kBin >= 1024) return `${Math.round(kBin / 1024)}M`;
    return `${kBin}k`;
  }
  return `${Math.round(safe / 1000)}k`;
}

function formatSearchProviderLabel(raw) {
  if (!raw) return 'duckduckgo';
  if (typeof raw === 'object') {
    const resolved = raw.resolvedProvider || raw.provider;
    if (resolved) return String(resolved);
    return 'duckduckgo';
  }
  return String(raw);
}

function applyTheme(theme) {
  const normalized = theme === 'light' ? 'light' : 'dark';
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', normalized);
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(THEME_STORAGE_KEY, normalized);
    }
  } catch {
    // Ignore storage errors.
  }
  setState({ theme: normalized });
  return normalized;
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const time = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(time)) return '';
  const diffSec = Math.floor((Date.now() - time) / 1000);
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const days = Math.floor(diffSec / 86400);
  if (days < 7) return `${days} 天前`;
  const d = new Date(time);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/**
 * Fuzzy match score & matched indices for highlighting.
 * Returns null if query does not match target.
 * @param {string} target
 * @param {string} query
 * @returns {{ score: number, indices: number[] } | null}
 */
function fuzzyMatch(target, query) {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, indices: [] };

  const text = String(target ?? '');
  const lower = text.toLowerCase();

  // Exact substring match gets top priority.
  const subIdx = lower.indexOf(q);
  if (subIdx !== -1) {
    const indices = [];
    for (let i = 0; i < q.length; i += 1) indices.push(subIdx + i);
    let score = 120 - subIdx * 0.5;
    if (subIdx === 0) score += 60;
    else if (/[\/\\_\-\s.]/.test(lower[subIdx - 1])) score += 35;
    score -= Math.min(20, (text.length - q.length) * 0.15);
    return { score, indices };
  }

  // Fallback character-by-character subsequence fuzzy match.
  const indices = [];
  let tIdx = 0;
  let score = 0;
  let consecutive = 0;

  for (let qIdx = 0; qIdx < q.length; qIdx += 1) {
    const ch = q[qIdx];
    const found = lower.indexOf(ch, tIdx);
    if (found === -1) return null;
    indices.push(found);

    if (found === 0) {
      score += 20;
    } else if (/[\/\\_\-\s.]/.test(lower[found - 1])) {
      score += 14;
    } else if (found === tIdx && qIdx > 0) {
      consecutive += 1;
      score += 10 + consecutive * 3;
    } else {
      consecutive = 0;
      score += 3;
    }

    tIdx = found + 1;
  }

  score -= Math.min(18, (text.length - q.length) * 0.1);
  return { score, indices };
}

/**
 * Append text with matched characters highlighted safely via <mark> elements.
 */
function appendHighlightedText(container, text, indices) {
  const str = String(text ?? '');
  if (!indices || indices.length === 0) {
    container.textContent = str;
    return;
  }
  const indexSet = new Set(indices);
  let i = 0;
  while (i < str.length) {
    const isHit = indexSet.has(i);
    let j = i + 1;
    while (j < str.length && indexSet.has(j) === isHit) j += 1;
    const slice = str.slice(i, j);
    if (isHit) {
      container.appendChild(createEl('mark', 'palette-match', slice));
    } else {
      container.appendChild(document.createTextNode(slice));
    }
    i = j;
  }
}

/**
 * Normalize flexible `actions` passed from main.js (array of descriptors or map of functions).
 * @param {any} rawActions
 */
function normalizeActions(rawActions) {
  if (Array.isArray(rawActions)) {
    return rawActions
      .filter((item) => item && typeof item.run === 'function')
      .map((item, idx) => ({
        id: item.id || `action-${idx}`,
        label: item.label || item.title || item.id || `Action ${idx + 1}`,
        subtitle: item.description || item.subtitle || '',
        shortcut: item.shortcut || '',
        keywords: item.keywords || '',
        group: item.group || '命令',
        run: item.run,
      }));
  }

  const map = rawActions && typeof rawActions === 'object' ? rawActions : {};
  const specs = [
    { key: 'newChat', id: 'new-chat', label: '新建对话', subtitle: '开始一个新的空白会话', shortcut: 'Ctrl+N', keywords: 'new chat create' },
    { key: 'compact', id: 'compact', label: '压缩当前上下文', subtitle: '总结早期对话并保留最近回合', shortcut: '', keywords: 'compact summarize context' },
    { key: 'clear', id: 'clear', label: '清空当前对话', subtitle: '重置当前会话历史消息', shortcut: '', keywords: 'clear reset delete' },
    { key: 'toggleTheme', id: 'toggle-theme', label: '切换深色 / 浅色主题', subtitle: '在 Dark 与 Light 模式间切换', shortcut: '', keywords: 'theme dark light' },
    { key: 'toggleTerminal', id: 'toggle-terminal', label: '切换底部终端', subtitle: '展开或收起集成终端抽屉', shortcut: 'Ctrl+J', keywords: 'terminal console shell' },
    { key: 'toggleInspector', id: 'toggle-inspector', label: '切换右侧检视器', subtitle: '展开或收起预览/差异/树/统计面板', shortcut: 'Ctrl+I', keywords: 'inspector right dock panel' },
    { key: 'toggleLeft', id: 'toggle-left', label: '切换左侧边栏', subtitle: '展开或收起左侧导航停靠区', shortcut: 'Ctrl+B', keywords: 'sidebar left dock' },
    { key: 'openSessions', id: 'open-sessions', label: '打开历史会话面板', subtitle: '浏览、切换或管理对话', shortcut: '', keywords: 'sessions history list' },
    { key: 'openExplorer', id: 'open-explorer', label: '打开文件浏览器', subtitle: '浏览工作区文件树', shortcut: '', keywords: 'explorer files tree' },
    { key: 'openGit', id: 'open-git', label: '打开 Git 变更面板', subtitle: '查看分支与未提交修改', shortcut: '', keywords: 'git diff status branch' },
    { key: 'openTools', id: 'open-tools', label: '打开工具与技能面板', subtitle: '查看已注册工具、Skills 与 AGENTS.md', shortcut: '', keywords: 'tools skills context' },
    { key: 'openSearch', id: 'open-search', label: '打开工作区搜索', subtitle: '按关键词搜索项目文件内容', shortcut: '', keywords: 'search find grep' },
    { key: 'findInChat', id: 'find-in-chat', label: '在当前会话中查找', subtitle: '高亮并跳转当前对话中的匹配文本', shortcut: 'Ctrl+Shift+F', keywords: 'find search chat message highlight 查找 搜索 当前会话' },
    { key: 'openStats', id: 'open-stats', label: '查看性能与缓存统计', subtitle: '打开右侧 Telemetry & Cache 仪表板', shortcut: '', keywords: 'stats metrics ttft tps cache' },
    { key: 'openTree', id: 'open-tree', label: '查看会话树与分支', subtitle: '打开右侧 Session Tree 视图', shortcut: '', keywords: 'tree branch fork' },
    { key: 'openContext', id: 'open-context', label: '查看上下文与技能详情', subtitle: '打开右侧 Context & Skills 标签页', shortcut: '', keywords: 'context agents skill md' },
    { key: 'runTests', id: 'run-tests', label: '运行测试 (npm.cmd test)', subtitle: '在集成终端执行项目测试套件', shortcut: '', keywords: 'test npm run' },
    { key: 'switchPermissionMode', id: 'switch-permission-mode', label: '切换权限模式（只读 / 询问 / 自动）', subtitle: '循环切换当前工具审批策略', shortcut: '', keywords: 'permission mode read-only ask auto 权限 只读 询问 自动' },
    { key: 'toggleWorkMode', id: 'toggle-work-mode', label: '切换计划 / 执行模式', subtitle: '在 plan（只规划）与 build（执行）之间切换', shortcut: '', keywords: 'plan build work mode 计划 执行' },
    { key: 'openProcesses', id: 'open-processes', label: '查看后台进程', subtitle: '检查后台运行任务日志、输入 stdin 或停止进程', shortcut: '', keywords: 'process background task logs kill 后台 进程 任务' },
    { key: 'openCheckpoints', id: 'open-checkpoints', label: '查看文件快照与回滚', subtitle: '查看本会话各轮修改 diff 并一键撤销', shortcut: '', keywords: 'checkpoint snapshot rollback undo diff 快照 回滚 撤销' },
    { key: 'openWorktrees', id: 'open-worktrees', label: 'Git Worktree 隔离管理', subtitle: '创建隔离 worktree 执行重构、查看 Diff、合并或丢弃', shortcut: '', keywords: 'worktree git branch isolate merge diff 隔离 分支 合并' },
    { key: 'openBestOfN', id: 'open-best-of-n', label: 'Best-of-N 多路并行方案对比', subtitle: '同时在多个隔离 Worktree 中运行候选方案并排对比 Diff 一键合入', shortcut: '', keywords: 'best of n compare parallel multi agent diff worktree 并行 对比 方案 竞速' },
    { key: 'openChatArena', id: 'open-chat-arena', label: 'Live Chat Arena · 双模型盲测竞技场 (/arena)', subtitle: '同屏并发流式对比两个模型并投票计入 Elo 排行榜', shortcut: '', keywords: 'arena compare battle elo blind dual model 竞技场 盲测 对比 模型 排行' },
    { key: 'openPlaybooks', id: 'open-playbooks', label: 'Workflow Playbooks · 多步编排与宏录制 (/playbooks)', subtitle: '运行或录制含 {{变量}} 的 prompt / slash / check 多步工作流', shortcut: '', keywords: 'playbook macro workflow record automation 编排 工作流 宏 录制' },
    { key: 'toggleMacroRec', id: 'toggle-macro-rec', label: '开始 / 停止录制工作流宏', subtitle: '自动捕获后续对话提示词与斜杠命令并保存为可复用 Playbook', shortcut: '', keywords: 'record macro playbook 录制 宏' },
    { key: 'openMemoryAtlas', id: 'open-memory-atlas', label: 'Memory Atlas · 记忆聚类、去重与备份 (/atlas)', subtitle: '语义聚类图谱、防误删极性去重合并及 JSON Vault 导入导出', shortcut: '', keywords: 'memory atlas cluster dedupe merge backup vault 记忆 聚类 去重 备份' },
    { key: 'openKnowledge', id: 'open-knowledge', label: '第二大脑知识库与 SM-2 抽认卡 (/notes)', subtitle: '双链 [[笔记]]、SVG 知识图谱与间隔重复记忆卡片复习', shortcut: '', keywords: 'notes wiki knowledge graph flashcard sm2 study 笔记 双链 图谱 抽认卡 复习 学习' },
    { key: 'openFlashcards', id: 'open-flashcards', label: '开始今日抽认卡复习 (/cards)', subtitle: '直接进入 SM-2 3D 翻转卡片复习界面', shortcut: '', keywords: 'cards flashcard review sm2 anki 抽认卡 记忆 复习' },
    { key: 'openLifeHub', id: 'open-life-hub', label: '专注番茄钟与动态白噪音 (/focus)', subtitle: '6 路实时白噪音混音、番茄专注计时、习惯热力图与灵感速记', shortcut: '', keywords: 'focus pomodoro ambient noise rain ocean habit streak capture 番茄钟 专注 白噪音 雨声 习惯 打卡 灵感' },
    { key: 'openRoundtable', id: 'open-roundtable', label: '圆桌智囊团 · 多角色辩论 (/council)', subtitle: '邀请 3-5 位不同立场专家围绕人生决策、创业或创意展开多轮交锋', shortcut: '', keywords: 'council roundtable debate brainstorm persona decision 圆桌 智囊团 辩论 头脑风暴 决策 创意' },
    { key: 'openMindMap', id: 'open-mindmap', label: '交互式思维导图白板 (/mindmap)', subtitle: '可视化思维导图，一键将 Q 回复转为导图并导出 SVG / PNG / MD', shortcut: '', keywords: 'mindmap diagram brainstorm svg png outline 思维导图 白板 脑图 导图' },
    { key: 'openVoiceStudio', id: 'open-voice-studio', label: '语音对话与播客朗读模式 (/voice)', subtitle: '免提语音输入、外语口语陪练（雅思/日语/日常英语）与长文播客朗读', shortcut: '', keywords: 'voice speech tts mic podcast english japanese ielts 语音 朗读 播客 口语 英语 日语' },
    { key: 'openToolbox', id: 'open-toolbox', label: '生活效率百宝箱 · 记账/时钟/转盘 (/toolbox)', subtitle: '个人记账预算图表、跨时区世界时钟换算、决策转盘与密码生成', shortcut: '', keywords: 'toolbox ledger budget expense clock timezone unit wheel password 百宝箱 记账 预算 时钟 换算 转盘 抽签 密码' },
    { key: 'openPrompts', id: 'open-prompts', label: 'Prompt 与人设模板库', subtitle: '浏览、新建并填写带 {{变量}} 的可复用提示词模板', shortcut: '', keywords: 'prompt template snippet persona 提示词 模板 人设' },
    { key: 'openDoctor', id: 'open-doctor', label: '系统健康诊断 (/doctor)', subtitle: '检查 Node、SQLite WAL、Git、ripgrep、API 与 .env 安全卫生', shortcut: '', keywords: 'doctor health diagnostic check env sqlite 诊断 自检 环境' },
    { key: 'openArchGraph', id: 'open-arch-graph', label: 'ESM 3 层架构依赖图 (/arch)', subtitle: '可视化检查 AI / Core / Runtime / UI 依赖与循环依赖', shortcut: '', keywords: 'arch architecture graph dependency cycle layer 架构 依赖 循环' },
    { key: 'jumpSymbol', id: 'jump-symbol', label: '跳转工作区代码符号 (@symbol)', subtitle: '按函数/类/导出名快速定位到源码行号', shortcut: 'Ctrl+P', keywords: 'symbol function class goto jump 符号 函数 类 跳转' },
    { key: 'toggleZen', id: 'toggle-zen', label: '切换专注阅读模式 (Zen Mode)', subtitle: '一键收起所有侧栏与终端，专注对话阅读', shortcut: 'Ctrl+Shift+Z', keywords: 'zen focus distraction free reading 专注 阅读' },
    { key: 'toggleSound', id: 'toggle-sound', label: '切换任务完成柔和提示音', subtitle: '开启或关闭回复完成时的轻柔 Web Audio 提示音', shortcut: '', keywords: 'sound chime audio notify 提示音 声音 音效' },
    { key: 'exportReplay', id: 'export-replay', label: '导出交互式会话回放 (.replay.html)', subtitle: '生成离线自包含动画播放器，支持倍速与时间轴回放', shortcut: '', keywords: 'export replay cinema movie html 导出 回放 动画' },
    { key: 'openMcpServers', id: 'open-mcp-servers', label: 'MCP 服务器管理', subtitle: '配置、连接、断开或删除外部 stdio / HTTP / SSE MCP 工具服务', shortcut: '', keywords: 'mcp server stdio http sse tools 服务器 工具' },
    { key: 'openCdp', id: 'open-cdp', label: 'CDP 浏览器 / 连接 Chrome', subtitle: '连接本机 Chrome / Edge 远程调试端口，查看标签页与聊天模式授权', shortcut: '', keywords: 'cdp chrome edge browser debug port 9222 浏览器 调试 远程 连接 标签页' },
    { key: 'openUsage', id: 'open-usage', label: '用量与模型窗口', subtitle: '查看 Token 用量、估算费用与上下文窗口/单价覆写', shortcut: '', keywords: 'usage tokens cost price context window model meta 用量 费用 窗口 单价 模型' },
    { key: 'openSearchConfig', id: 'open-search-config', label: '联网搜索配置', subtitle: '配置 Tavily / Brave / Serper / SearXNG / DuckDuckGo 搜索提供方', shortcut: '', keywords: 'search web tavily brave serper searxng duckduckgo 联网 搜索 配置' },
    { key: 'openAutomation', id: 'open-automation', label: '自动化 / Hooks / 故障转移', subtitle: '管理改后 Hooks、定时任务、模型故障转移链与可选能力', shortcut: '', keywords: 'automation hooks cron schedule task fallback lsp docker pty 自动化 定时 故障转移' },
    { key: 'openRuntimeSettings', id: 'open-runtime-settings', label: '权限与运行策略', subtitle: '调整工具审批档位、轮数上限、接口协议与 ExecPolicy 规则', shortcut: '', keywords: 'permission runtime policy execpolicy api protocol 权限 策略 轮数 协议' },
    { key: 'openShortcuts', id: 'open-shortcuts', label: '快捷键速查', subtitle: '查看工作台全部全局键盘快捷键', shortcut: '', keywords: 'shortcuts keyboard keys hotkeys 快捷键 键盘' },
    { key: 'openSettings', id: 'open-settings', label: '打开设置与运行环境', subtitle: '查看模型、存储、工具包与快捷键', shortcut: 'Ctrl+,', keywords: 'settings config health' },
  ];

  const list = [];
  for (const spec of specs) {
    if (typeof map[spec.key] === 'function') {
      list.push({
        id: spec.id,
        label: spec.label,
        subtitle: spec.subtitle,
        shortcut: spec.shortcut,
        keywords: spec.keywords,
        group: '命令',
        run: map[spec.key],
      });
    }
  }

  // Also include any custom action objects passed directly inside the map.
  const knownKeys = new Set(specs.map((s) => s.key));
  for (const [key, value] of Object.entries(map)) {
    if (knownKeys.has(key)) continue;
    if (value && typeof value.run === 'function') {
      list.push({
        id: value.id || key,
        label: value.label || key,
        subtitle: value.description || value.subtitle || '',
        shortcut: value.shortcut || '',
        keywords: value.keywords || '',
        group: value.group || '命令',
        run: value.run,
      });
    }
  }

  return list;
}

function flattenTreeFiles(entries, out = []) {
  if (!Array.isArray(entries)) return out;
  for (const entry of entries) {
    if (!entry) continue;
    if (entry.type === 'file' && entry.path) {
      out.push({ path: entry.path, name: entry.name || entry.path, ext: entry.ext || '' });
    } else if (entry.type === 'dir' && Array.isArray(entry.children)) {
      flattenTreeFiles(entry.children, out);
    }
  }
  return out;
}

function getBasename(relPath) {
  const parts = String(relPath || '').split(/[\\/]/);
  return parts[parts.length - 1] || relPath;
}

const FOCUSABLE_SELECTOR =
  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

function trapFocusInContainer(container, event) {
  if (!container || event.key !== 'Tab' || event.isComposing) return;
  const focusables = Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter((el) => {
    if (!(el instanceof HTMLElement)) return false;
    if (el.hidden || el.disabled || el.tabIndex < 0) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') return false;
    return true;
  });
  if (focusables.length === 0) {
    event.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (!active || !container.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
    return;
  }
  if (event.shiftKey) {
    if (
      active === first ||
      Boolean(first.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_PRECEDING)
    ) {
      event.preventDefault();
      last.focus();
    }
  } else if (
    active === last ||
    Boolean(last.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING)
  ) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * Initialize Command Palette (`#palette-overlay`) and Settings Modal (`#settings-overlay`).
 * @param {{ actions?: any, settingsPanels?: Record<string, Function>, onOpenFile?: (path: string) => void, onSelectSession?: (sessionId: string) => void, onBeforeOpenPalette?: () => void, onBeforeOpenSettings?: () => void }} [options]
 */
export function initOverlays({
  actions,
  settingsPanels = {},
  onOpenFile,
  onSelectSession,
  onBeforeOpenPalette,
  onBeforeOpenSettings,
} = {}) {
  const paletteOverlay = document.getElementById('palette-overlay');
  const paletteDialog = paletteOverlay?.querySelector('.palette-dialog');
  const paletteInput = document.getElementById('palette-input');
  const paletteList = document.getElementById('palette-list');
  const openPaletteBtn = document.getElementById('open-palette');

  const settingsOverlay = document.getElementById('settings-overlay');
  const settingsDialog = settingsOverlay?.querySelector('.settings-dialog');
  const settingsNav = document.getElementById('settings-nav');
  const settingsSearchInput = document.getElementById('settings-search-input');
  const settingsSearchKbd = document.getElementById('settings-search-kbd');
  const settingsSearchClear = document.getElementById('settings-search-clear');
  const settingsSidebarFooter = document.getElementById('settings-sidebar-footer');
  const settingsPaneTitle = document.getElementById('settings-pane-title');
  const settingsPaneSubtitle = document.getElementById('settings-pane-subtitle');
  const settingsBody = document.getElementById('settings-body');
  const openSettingsBtn = document.getElementById('open-settings');
  const closeSettingsBtn = document.getElementById('close-settings');
  const settingsUpdateBadge = document.getElementById('settings-update-badge');
  const sidebarUpdateBadge = document.getElementById('sidebar-update-badge');
  const toggleLeftBtn = document.getElementById('toggle-left');
  const DEFAULT_SETTINGS_TITLE = openSettingsBtn?.getAttribute('title') || '设置与运行环境 (Ctrl+,)';
  const DEFAULT_SETTINGS_ARIA = openSettingsBtn?.getAttribute('aria-label') || '打开设置';
  const DEFAULT_TOGGLE_LEFT_TITLE = toggleLeftBtn?.getAttribute('title') || '展开/折叠左侧面板 (Ctrl+B)';

  const normalizedActions = normalizeActions(actions);
  const actionMap = !Array.isArray(actions) && actions && typeof actions === 'object' ? actions : {};

  let previousFocusEl = null;
  let visibleItems = [];
  let selectedIndex = 0;

  let cachedFiles = [];
  let filesFetchedAt = 0;
  let filesLoading = false;
  let filesSeq = 0;
  let symbolResults = [];
  let symbolLoading = false;
  let symbolSeq = 0;
  let symbolTimer = null;
  let symbolAbort = null;
  let lastWorkspaceRoot = getState('health')?.workspaceRoot || '';
  let sessionsFetching = false;
  let settingsLoading = false;
  let settingsError = '';
  let activeSettingsTab = 'general';
  let settingsNavQuery = '';
  let workModeBusy = false;
  let mountedSettingsPanel = null;
  let mountedSettingsTabId = null;
  let panelMountSeq = 0;
  const navButtons = new Map();
  const navIndicators = new Map();
  let navGroupEntries = [];
  let settingsNavEmptyEl = null;

  const API_PROTOCOL_OPTIONS = [
    { value: 'chat_completions', label: 'Chat Completions（默认）' },
    { value: 'responses', label: 'OpenAI Responses API（/v1/responses）' },
    { value: 'anthropic_messages', label: 'Anthropic Messages API（/v1/messages · 自动缓存断点）' },
    { value: 'gemini_native', label: 'Gemini Native API（streamGenerateContent）' },
  ];

  const VALID_API_PROTOCOL_SET = new Set([
    'chat_completions',
    'responses',
    'anthropic_messages',
    'gemini_native',
  ]);

  const EXEC_POLICY_MAX_RULES = 50;
  const EXEC_POLICY_DECISION_OPTIONS = [
    { value: 'allow', label: 'allow 放行' },
    { value: 'prompt', label: 'prompt 询问' },
    { value: 'forbidden', label: 'forbidden 禁止' },
  ];
  const EXEC_POLICY_DECISION_SET = new Set(['allow', 'prompt', 'forbidden']);

  const MODEL_ROUTING_ROLES = [
    {
      field: 'researchProfileId',
      id: 'runtime-routing-research',
      label: 'Research 子 Agent',
      desc: '只读代码探索 / 并行调研',
    },
    {
      field: 'workerProfileId',
      id: 'runtime-routing-worker',
      label: 'Worker 子 Agent',
      desc: '隔离 Worktree 编码 / 重构',
    },
    {
      field: 'utilityProfileId',
      id: 'runtime-routing-utility',
      label: 'Utility 辅助任务',
      desc: '自动会话标题 / 智能上下文压缩',
    },
  ];

  function normalizeApiProtocol(value) {
    return VALID_API_PROTOCOL_SET.has(value) ? value : 'chat_completions';
  }

  function normalizeExecPolicyDecision(value) {
    return EXEC_POLICY_DECISION_SET.has(value) ? value : 'prompt';
  }

  function normalizeExecPolicyRules(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const rule of raw) {
      if (!rule || typeof rule !== 'object') continue;
      const prefix = Array.isArray(rule.prefix)
        ? rule.prefix.map((p) => String(p ?? '').trim()).filter(Boolean)
        : typeof rule.prefix === 'string'
          ? rule.prefix.trim().split(/\s+/).filter(Boolean)
          : [];
      if (prefix.length === 0) continue;
      const item = {
        decision: normalizeExecPolicyDecision(rule.decision),
        prefix,
      };
      if (typeof rule.id === 'string' && rule.id.trim()) {
        item.id = rule.id.trim();
      }
      if (typeof rule.reason === 'string' && rule.reason.trim()) {
        item.reason = rule.reason.trim();
      }
      out.push(item);
      if (out.length >= EXEC_POLICY_MAX_RULES) break;
    }
    return out;
  }

  function normalizeModelRouting(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const cleanId = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : null);
    return {
      researchProfileId: cleanId(src.researchProfileId),
      workerProfileId: cleanId(src.workerProfileId),
      utilityProfileId: cleanId(src.utilityProfileId),
    };
  }

  function normalizeDockerSandbox(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const image =
      typeof src.image === 'string' && src.image.trim()
        ? src.image.trim()
        : 'node:22-slim';
    return {
      enabled: Boolean(src.enabled),
      image,
      networkDisabled: src.networkDisabled !== false,
      readOnlyRoot: src.readOnlyRoot === true,
    };
  }

  function normalizeModelProfiles(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((p) => p && typeof p === 'object' && typeof p.id === 'string' && p.id.trim())
      .map((p) => {
        const id = p.id.trim();
        const model = typeof p.model === 'string' ? p.model.trim() : '';
        const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : (model || id);
        return {
          id,
          name,
          model,
          baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl.trim() : '',
        };
      });
  }

  let runtimeSettings = {
    maxToolRounds: 0,
    deferredToolsEnabled: true,
    apiProtocol: 'chat_completions',
    execPolicyRules: [],
    modelRouting: {
      researchProfileId: null,
      workerProfileId: null,
      utilityProfileId: null,
    },
    dockerSandbox: {
      enabled: false,
      image: 'node:22-slim',
      networkDisabled: true,
      readOnlyRoot: false,
    },
  };
  let modelProfiles = [];
  let modelProfilesLoaded = false;
  let modelProfilesSeq = 0;
  let runtimeDataSeq = 0;
  let runtimeDraft = {
    maxToolRounds: '0',
    deferredToolsEnabled: true,
    apiProtocol: 'chat_completions',
  };
  let execPolicyDraft = {
    decision: 'allow',
    prefix: '',
    reason: '',
  };
  let runtimeDraftDirty = false;
  let runtimeBusy = false;
  let runtimeMessage = '';
  let runtimeMessageIsError = false;
  let routingMessage = '';
  let routingMessageIsError = false;
  let execPolicyMessage = '';
  let execPolicyMessageIsError = false;

  function applyModelProfiles(rawProfiles) {
    const nextProfiles = normalizeModelProfiles(rawProfiles);
    const changed = !modelProfilesLoaded || JSON.stringify(nextProfiles) !== JSON.stringify(modelProfiles);
    modelProfiles = nextProfiles;
    modelProfilesLoaded = true;
    return changed;
  }

  function syncRuntimeDraft(data) {
    if (!data || typeof data !== 'object') return;
    const maxRounds = data.maxToolRounds !== undefined
      ? Number(data.maxToolRounds)
      : runtimeSettings.maxToolRounds;
    const normalizedRounds = Number.isFinite(maxRounds) && maxRounds >= 0 ? Math.round(maxRounds) : 0;
    const deferred = data.deferredToolsEnabled !== undefined
      ? data.deferredToolsEnabled !== false
      : runtimeSettings.deferredToolsEnabled;
    const apiProtocol = data.apiProtocol !== undefined
      ? normalizeApiProtocol(data.apiProtocol)
      : runtimeSettings.apiProtocol;
    const execPolicyRules = data.execPolicyRules !== undefined
      ? normalizeExecPolicyRules(data.execPolicyRules)
      : runtimeSettings.execPolicyRules;
    const modelRouting = data.modelRouting !== undefined
      ? normalizeModelRouting(data.modelRouting)
      : runtimeSettings.modelRouting;
    const dockerSandbox = data.dockerSandbox !== undefined
      ? normalizeDockerSandbox(data.dockerSandbox)
      : runtimeSettings.dockerSandbox;
    runtimeSettings = {
      maxToolRounds: normalizedRounds,
      deferredToolsEnabled: deferred,
      apiProtocol,
      execPolicyRules,
      modelRouting,
      dockerSandbox,
    };
    if (!runtimeDraftDirty) {
      runtimeDraft.maxToolRounds = String(normalizedRounds);
    }
    runtimeDraft.deferredToolsEnabled = deferred;
    runtimeDraft.apiProtocol = apiProtocol;
  }

  async function refreshRuntimeTabData() {
    const runtimeReqSeq = ++runtimeDataSeq;
    const modelsReqSeq = ++modelProfilesSeq;
    const [runtimeRes, modelsRes] = await Promise.allSettled([
      getRuntimeSettings(),
      getModels(),
    ]);
    let changed = false;
    if (
      runtimeReqSeq === runtimeDataSeq &&
      runtimeRes.status === 'fulfilled' &&
      runtimeRes.value &&
      typeof runtimeRes.value === 'object'
    ) {
      const prevSnapshot = JSON.stringify(runtimeSettings);
      syncRuntimeDraft(runtimeRes.value);
      if (JSON.stringify(runtimeSettings) !== prevSnapshot) {
        changed = true;
      }
    }
    if (modelsReqSeq === modelProfilesSeq) {
      if (modelsRes.status === 'fulfilled' && modelsRes.value && typeof modelsRes.value === 'object') {
        if (applyModelProfiles(modelsRes.value.profiles)) {
          changed = true;
        }
      } else if (!modelProfilesLoaded) {
        modelProfiles = [];
        modelProfilesLoaded = true;
        changed = true;
      }
    }
    if (changed && getState('settingsOpen') && activeSettingsTab === 'runtime' && !runtimeBusy) {
      const activeEl = document.activeElement;
      const editingInRuntime =
        activeEl &&
        settingsBody?.contains(activeEl) &&
        /^(INPUT|SELECT|TEXTAREA)$/.test(activeEl.tagName);
      if (!editingInRuntime) {
        renderSettings();
      }
    }
  }

  async function persistExecPolicyRules(
    nextRules,
    successText,
    { clearDraft = false, refocusPrefix = false } = {}
  ) {
    runtimeDataSeq += 1;
    runtimeBusy = true;
    execPolicyMessage = '';
    execPolicyMessageIsError = false;
    if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
    try {
      const res = await saveRuntimeSettings({ execPolicyRules: nextRules });
      syncRuntimeDraft(res || {
        ...runtimeSettings,
        execPolicyRules: nextRules,
      });
      if (clearDraft) {
        execPolicyDraft.prefix = '';
        execPolicyDraft.reason = '';
      }
      execPolicyMessage = successText;
      execPolicyMessageIsError = false;
      showToast(successText, 'success', 1800);
    } catch (err) {
      execPolicyMessage = `保存规则失败：${err?.message || '未知错误'}`;
      execPolicyMessageIsError = true;
      showToast(execPolicyMessage, 'error');
    } finally {
      runtimeBusy = false;
      if (getState('settingsOpen') && activeSettingsTab === 'runtime') {
        renderSettings();
        if (refocusPrefix) {
          settingsBody?.querySelector('.exec-policy-prefix-input')?.focus();
        }
      }
    }
  }

  const hasDesktopUpdater =
    typeof window !== 'undefined' &&
    typeof window.desktopAPI?.getUpdaterState === 'function';
  let updaterState = null;
  let updaterBusy = false;
  let updaterBusyAction = '';
  let updaterFormOpen = false;
  let updaterTokenVisible = false;
  let updaterMessage = '';
  let updaterMessageIsError = false;
  let updaterDraft = {
    sourceType: 'github',
    repoSlug: 'ty1dcz/QCode',
    genericUrl: '',
    token: '',
    clearToken: false,
    autoCheck: true,
    allowPrerelease: false,
  };
  let updaterDraftDirty = false;
  let lastNotifiedUpdateKey = '';

  function syncUpdateBadge(snap, { notify = false } = {}) {
    const status = snap?.status || 'idle';
    const ver = typeof snap?.availableVersion === 'string' ? snap.availableVersion.trim() : '';
    const verLabel = ver ? `v${ver}` : '新版本';
    const isDownloading = status === 'downloading';
    const hasActionableUpdate = status === 'available' || isDownloading || status === 'downloaded';

    for (const dot of [settingsUpdateBadge, sidebarUpdateBadge]) {
      if (!dot) continue;
      dot.hidden = !hasActionableUpdate;
      dot.classList.toggle('is-downloading', isDownloading);
      if (hasActionableUpdate) {
        dot.setAttribute('data-status', status);
      } else {
        dot.removeAttribute('data-status');
      }
    }

    if (!openSettingsBtn) return;

    if (status === 'available') {
      const msg = `发现新版本 ${verLabel}（点击打开设置更新）`;
      openSettingsBtn.setAttribute('title', msg);
      openSettingsBtn.setAttribute('aria-label', msg);
      toggleLeftBtn?.setAttribute('title', `${DEFAULT_TOGGLE_LEFT_TITLE} · 发现新版本 ${verLabel}`);
      const notifyKey = `available:${ver || 'latest'}`;
      if (notify && lastNotifiedUpdateKey !== notifyKey) {
        lastNotifiedUpdateKey = notifyKey;
        showToast(`发现新版本 ${verLabel}，点击左下角设置图标查看`, 'info', 4500);
      }
      return;
    }

    if (isDownloading) {
      const pct = Math.max(0, Math.min(100, Number(snap?.progressPercent) || 0)).toFixed(0);
      const msg = `新版本 ${verLabel} 下载中（${pct}%）…`;
      openSettingsBtn.setAttribute('title', msg);
      openSettingsBtn.setAttribute('aria-label', msg);
      toggleLeftBtn?.setAttribute('title', `${DEFAULT_TOGGLE_LEFT_TITLE} · ${msg}`);
      return;
    }

    if (status === 'downloaded') {
      const msg = `新版本 ${verLabel} 已下载，点击打开设置重启安装`;
      openSettingsBtn.setAttribute('title', msg);
      openSettingsBtn.setAttribute('aria-label', msg);
      toggleLeftBtn?.setAttribute('title', `${DEFAULT_TOGGLE_LEFT_TITLE} · ${verLabel} 待重启安装`);
      const notifyKey = `downloaded:${ver || 'latest'}`;
      if (notify && lastNotifiedUpdateKey !== notifyKey) {
        lastNotifiedUpdateKey = notifyKey;
        showToast(`新版本 ${verLabel} 已下载完成，打开设置即可重启安装`, 'success', 5000);
      }
      return;
    }

    openSettingsBtn.setAttribute('title', DEFAULT_SETTINGS_TITLE);
    openSettingsBtn.setAttribute('aria-label', DEFAULT_SETTINGS_ARIA);
    toggleLeftBtn?.setAttribute('title', DEFAULT_TOGGLE_LEFT_TITLE);
  }

  function applyUpdaterState(snap, { notify = false } = {}) {
    if (!snap || typeof snap !== 'object') return;
    updaterState = snap;
    syncUpdaterDraftFromState(snap);
    syncUpdateBadge(snap, { notify });
    if (getState('settingsOpen')) {
      updateSettingsNavIndicators();
      updateSettingsSidebarFooter();
      if (activeSettingsTab === 'updates' || activeSettingsTab === 'general') {
        renderSettings();
      }
    }
  }

  function syncUpdaterDraftFromState(snap) {
    if (!snap?.config || updaterDraftDirty) return;
    const cfg = snap.config;
    updaterDraft = {
      sourceType: cfg.sourceType === 'generic' ? 'generic' : 'github',
      repoSlug: `${cfg.owner || 'ty1dcz'}/${cfg.repo || 'QCode'}`,
      genericUrl: cfg.genericUrl || '',
      token: '',
      clearToken: false,
      autoCheck: cfg.autoCheck !== false,
      allowPrerelease: Boolean(cfg.allowPrerelease),
    };
  }

  async function refreshUpdaterState({ notify = false } = {}) {
    if (!hasDesktopUpdater) {
      syncUpdateBadge(null);
      return;
    }
    try {
      const snap = await window.desktopAPI.getUpdaterState();
      if (snap && typeof snap === 'object') {
        applyUpdaterState(snap, { notify });
      }
    } catch (err) {
      updaterMessage = `读取更新状态失败：${err?.message || '未知错误'}`;
      updaterMessageIsError = true;
      if (getState('settingsOpen') && activeSettingsTab === 'updates') renderSettings();
    }
  }

  if (hasDesktopUpdater && typeof window.desktopAPI?.onUpdaterState === 'function') {
    window.desktopAPI.onUpdaterState((snap) => {
      applyUpdaterState(snap, { notify: true });
    });
  }
  if (hasDesktopUpdater) {
    refreshUpdaterState({ notify: true });
  }

  function formatBytesCompact(bytes) {
    const num = Number(bytes) || 0;
    if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
    if (num >= 1024) return `${(num / 1024).toFixed(0)} KB`;
    return `${num} B`;
  }

  function buildUpdaterSection() {
    const section = createEl('section', 'settings-section');
    const head = createEl('div', 'updater-section-head');
    head.appendChild(createEl('h4', 'settings-group-title', '版本与更新源'));

    if (!hasDesktopUpdater) {
      section.appendChild(head);
      const note = createEl(
        'div',
        'settings-kv updater-card',
        ''
      );
      note.appendChild(createEl('span', 'settings-k', '当前在浏览器模式运行，应用内更新仅在 Q 桌面客户端中可用。'));
      section.appendChild(note);
      return section;
    }

    const cfgToggleBtn = createEl(
      'button',
      'settings-btn',
      updaterFormOpen ? '收起更新源配置' : '配置更新源'
    );
    cfgToggleBtn.type = 'button';
    cfgToggleBtn.addEventListener('click', () => {
      updaterFormOpen = !updaterFormOpen;
      if (updaterFormOpen) {
        updaterDraftDirty = false;
        syncUpdaterDraftFromState(updaterState);
      } else {
        updaterTokenVisible = false;
      }
      if (getState('settingsOpen') && activeSettingsTab === 'updates') renderSettings();
    });
    head.appendChild(cfgToggleBtn);
    section.appendChild(head);

    const card = createEl('div', 'settings-kv updater-card');
    const snap = updaterState || {
      status: 'idle',
      currentVersion: '1.0.0',
      supported: true,
      isPackaged: true,
      config: { sourceType: 'github', owner: 'ty1dcz', repo: 'QCode', hasToken: false, tokenSource: 'none' },
    };
    const cfg = snap.config || {};
    const statusMap = {
      idle: { label: '就绪', cls: '' },
      checking: { label: '检查中…', cls: 'is-warn' },
      available: { label: `发现 v${snap.availableVersion || ''}`, cls: 'is-ok' },
      'not-available': { label: '已是最新', cls: 'is-ok' },
      downloading: { label: '下载中…', cls: 'is-warn' },
      downloaded: { label: '待重启安装', cls: 'is-ok' },
      error: { label: '更新异常', cls: 'is-danger' },
      disabled: { label: '开发模式', cls: 'is-warn' },
    };
    const badgeInfo = statusMap[snap.status] || statusMap.idle;

    const topRow = createEl('div', 'updater-header-row');
    const versionInfo = createEl('div', 'updater-version-info');
    versionInfo.appendChild(
      createEl('span', 'settings-v', `当前版本 v${snap.currentVersion || '—'}`)
    );
    const sourceText = cfg.sourceType === 'generic'
      ? `Generic: ${cfg.genericUrl || '未配置'}`
      : `GitHub: ${cfg.owner || 'ty1dcz'}/${cfg.repo || 'QCode'} · Token ${
          cfg.tokenSource === 'dpapi'
            ? '已加密保存'
            : cfg.tokenSource === 'env'
              ? '来自环境变量'
              : '未配置'
        }`;
    versionInfo.appendChild(createEl('span', 'settings-k', sourceText));
    topRow.append(versionInfo, createEl('span', `agent-status-pill ${badgeInfo.cls}`, badgeInfo.label));
    card.appendChild(topRow);

    if (snap.status === 'downloading') {
      const pct = Math.max(0, Math.min(100, Number(snap.progressPercent) || 0));
      const track = createEl('div', 'updater-progress-track');
      const fill = createEl('div', 'updater-progress-fill');
      fill.style.width = `${pct.toFixed(1)}%`;
      track.appendChild(fill);
      card.appendChild(track);
      const speedText = snap.bytesPerSecond > 0 ? `${formatBytesCompact(snap.bytesPerSecond)}/s` : '计算中…';
      const detail = `${pct.toFixed(1)}% · ${formatBytesCompact(snap.transferredBytes)} / ${formatBytesCompact(snap.totalBytes)} · ${speedText}`;
      card.appendChild(createEl('span', 'settings-k tabular-nums', detail));
    }

    if (snap.releaseNotes && (snap.status === 'available' || snap.status === 'downloaded')) {
      const notes = createEl('pre', 'updater-notes', snap.releaseNotes);
      card.appendChild(notes);
    }

    if (snap.error) {
      card.appendChild(createEl('div', 'updater-feedback is-error', snap.error));
    } else if (cfg.storageWarning) {
      card.appendChild(createEl('div', 'updater-feedback is-error', cfg.storageWarning));
    } else if (updaterMessage) {
      card.appendChild(
        createEl('div', `updater-feedback${updaterMessageIsError ? ' is-error' : ' is-ok'}`, updaterMessage)
      );
    } else if (snap.status === 'not-available') {
      card.appendChild(
        createEl('div', 'updater-feedback is-ok', `当前已是最新版本（v${snap.currentVersion}）。`)
      );
    } else if (snap.status === 'downloaded') {
      card.appendChild(
        createEl('div', 'updater-feedback is-ok', `v${snap.availableVersion} 已下载并校验完成，点击重启即可覆盖安装（个人数据保留在 %APPDATA%\\Q\\）。`)
      );
    }

    const actions = createEl('div', 'updater-actions');
    const checkBtn = createEl(
      'button',
      'settings-btn',
      snap.status === 'checking' ? '检查中…' : '检查更新'
    );
    checkBtn.type = 'button';
    checkBtn.disabled = updaterBusy || snap.status === 'checking' || snap.status === 'downloading';
    checkBtn.addEventListener('click', async () => {
      updaterBusy = true;
      updaterBusyAction = 'check';
      updaterMessage = '';
      updaterMessageIsError = false;
      if (getState('settingsOpen') && activeSettingsTab === 'updates') renderSettings();
      try {
        const res = await window.desktopAPI.checkForUpdates();
        if (res?.state) applyUpdaterState(res.state, { notify: false });
        if (res && res.ok === false) {
          updaterMessage = res.error || '检查更新失败。';
          updaterMessageIsError = true;
        }
      } catch (err) {
        updaterMessage = err?.message || '检查更新失败。';
        updaterMessageIsError = true;
      } finally {
        updaterBusy = false;
        updaterBusyAction = '';
        if (getState('settingsOpen') && activeSettingsTab === 'updates') renderSettings();
      }
    });
    actions.appendChild(checkBtn);

    if (snap.status === 'available') {
      const dlBtn = createEl('button', 'updater-primary-btn', `下载 v${snap.availableVersion}`);
      dlBtn.type = 'button';
      dlBtn.disabled = updaterBusy;
      dlBtn.addEventListener('click', async () => {
        updaterBusy = true;
        updaterBusyAction = 'download';
        updaterMessage = '';
        updaterMessageIsError = false;
        if (getState('settingsOpen') && activeSettingsTab === 'updates') renderSettings();
        try {
          const res = await window.desktopAPI.downloadUpdate();
          if (res?.state) applyUpdaterState(res.state, { notify: false });
          if (res && res.ok === false) {
            updaterMessage = res.error || '下载更新失败。';
            updaterMessageIsError = true;
          }
        } catch (err) {
          updaterMessage = err?.message || '下载更新失败。';
          updaterMessageIsError = true;
        } finally {
          updaterBusy = false;
          updaterBusyAction = '';
          if (getState('settingsOpen') && activeSettingsTab === 'updates') renderSettings();
        }
      });
      actions.appendChild(dlBtn);
    }

    if (snap.status === 'downloaded') {
      const installBtn = createEl('button', 'updater-primary-btn', '立即重启并安装');
      installBtn.type = 'button';
      installBtn.disabled = updaterBusy || !snap.canInstall;
      installBtn.addEventListener('click', async () => {
        updaterBusy = true;
        updaterBusyAction = 'install';
        updaterMessage = '';
        updaterMessageIsError = false;
        if (getState('settingsOpen') && activeSettingsTab === 'updates') renderSettings();
        try {
          const res = await window.desktopAPI.installUpdate();
          if (res && res.ok === false) {
            updaterMessage = res.error || '启动安装程序失败。';
            updaterMessageIsError = true;
            updaterBusy = false;
            updaterBusyAction = '';
          }
        } catch (err) {
          updaterMessage = err?.message || '启动安装程序失败。';
          updaterMessageIsError = true;
          updaterBusy = false;
          updaterBusyAction = '';
        }
        if (getState('settingsOpen') && activeSettingsTab === 'updates') renderSettings();
      });
      actions.appendChild(installBtn);
    }

    card.appendChild(actions);

    if (updaterFormOpen) {
      const form = createEl('div', 'updater-form');

      const typeRow = createEl('div', 'theme-switcher');
      for (const opt of [
        { id: 'github', label: 'GitHub Releases' },
        { id: 'generic', label: '自定义 Generic 源' },
      ]) {
        const isActiveType = updaterDraft.sourceType === opt.id;
        const btn = createEl(
          'button',
          `theme-option${isActiveType ? ' is-active' : ''}`,
          opt.label
        );
        btn.type = 'button';
        btn.disabled = updaterBusy;
        btn.setAttribute('aria-pressed', isActiveType ? 'true' : 'false');
        btn.addEventListener('click', () => {
          if (updaterDraft.sourceType === opt.id) return;
          updaterDraft.sourceType = opt.id;
          updaterDraftDirty = true;
          if (getState('settingsOpen') && activeSettingsTab === 'updates') renderSettings();
        });
        typeRow.appendChild(btn);
      }
      form.appendChild(typeRow);

      if (updaterDraft.sourceType === 'github') {
        const repoField = createEl('label', 'updater-field');
        repoField.appendChild(createEl('span', 'settings-k', 'GitHub 仓库 (owner/repo)'));
        const repoInput = createEl('input', 'updater-input');
        repoInput.type = 'text';
        repoInput.disabled = updaterBusy;
        repoInput.placeholder = 'ty1dcz/QCode';
        repoInput.value = updaterDraft.repoSlug;
        repoInput.addEventListener('input', () => {
          updaterDraft.repoSlug = repoInput.value;
          updaterDraftDirty = true;
        });
        repoField.appendChild(repoInput);
        form.appendChild(repoField);

        const tokenField = createEl('div', 'updater-field');
        const tokenLabel = createEl(
          'label',
          'settings-k',
          '私有仓库只读 Token（Fine-grained PAT，仅需 Contents: Read；通过 Windows DPAPI 加密保存，留空保持不变）'
        );
        tokenLabel.htmlFor = 'updater-github-token-input';
        tokenField.appendChild(tokenLabel);
        let clearCb = null;
        const tokenControls = createEl('div', 'search-key-controls');
        const tokenInput = createEl('input', 'updater-input');
        tokenInput.id = 'updater-github-token-input';
        tokenInput.type = updaterTokenVisible ? 'text' : 'password';
        tokenInput.style.flex = '1 1 0';
        tokenInput.style.minWidth = '0';
        tokenInput.disabled = updaterBusy;
        tokenInput.autocomplete = 'off';
        tokenInput.placeholder = cfg.tokenSource === 'dpapi'
          ? '已加密保存（输入新 Token 可覆盖）'
          : 'github_pat_...（公开仓库或已设 GH_TOKEN 可留空）';
        tokenInput.value = updaterDraft.token;

        const tokenEyeBtn = createEl(
          'button',
          'inline-card-btn search-key-eye-btn',
          updaterTokenVisible ? '隐藏' : '显示'
        );
        tokenEyeBtn.type = 'button';
        tokenEyeBtn.disabled = updaterBusy;
        tokenEyeBtn.setAttribute('aria-pressed', updaterTokenVisible ? 'true' : 'false');
        tokenEyeBtn.setAttribute('aria-label', '显示或隐藏 GitHub Token');

        const syncTokenVisibility = () => {
          tokenInput.type = updaterTokenVisible ? 'text' : 'password';
          tokenEyeBtn.textContent = updaterTokenVisible ? '隐藏' : '显示';
          tokenEyeBtn.setAttribute('aria-pressed', updaterTokenVisible ? 'true' : 'false');
        };

        tokenEyeBtn.addEventListener('click', () => {
          if (updaterBusy || tokenInput.disabled) return;
          updaterTokenVisible = !updaterTokenVisible;
          syncTokenVisibility();
        });

        tokenInput.addEventListener('input', () => {
          updaterDraft.token = tokenInput.value;
          if (tokenInput.value) {
            updaterDraft.clearToken = false;
            if (clearCb) clearCb.checked = false;
          }
          updaterDraftDirty = true;
        });
        tokenControls.append(tokenInput, tokenEyeBtn);
        tokenField.appendChild(tokenControls);
        form.appendChild(tokenField);

        if (cfg.tokenSource === 'dpapi') {
          const clearRow = createEl('label', 'updater-checkbox');
          clearCb = document.createElement('input');
          clearCb.type = 'checkbox';
          clearCb.disabled = updaterBusy;
          clearCb.checked = Boolean(updaterDraft.clearToken);
          clearCb.addEventListener('change', () => {
            updaterDraft.clearToken = clearCb.checked;
            if (clearCb.checked) {
              updaterDraft.token = '';
              tokenInput.value = '';
              updaterTokenVisible = false;
              syncTokenVisibility();
            }
            updaterDraftDirty = true;
          });
          clearRow.append(clearCb, createEl('span', 'settings-k', '清除已保存的 GitHub Token'));
          form.appendChild(clearRow);
        }
      } else {
        const urlField = createEl('label', 'updater-field');
        urlField.appendChild(createEl('span', 'settings-k', '更新源目录 URL（需包含 latest.yml、安装包 .exe 和 .blockmap，仅限 HTTPS 或本机回环）'));
        const urlInput = createEl('input', 'updater-input');
        urlInput.type = 'url';
        urlInput.disabled = updaterBusy;
        urlInput.placeholder = 'https://updates.example.com/q/';
        urlInput.value = updaterDraft.genericUrl;
        urlInput.addEventListener('input', () => {
          updaterDraft.genericUrl = urlInput.value;
          updaterDraftDirty = true;
        });
        urlField.appendChild(urlInput);
        form.appendChild(urlField);
      }

      const autoRow = createEl('label', 'updater-checkbox');
      const autoCb = document.createElement('input');
      autoCb.type = 'checkbox';
      autoCb.disabled = updaterBusy;
      autoCb.checked = Boolean(updaterDraft.autoCheck);
      autoCb.addEventListener('change', () => {
        updaterDraft.autoCheck = autoCb.checked;
        updaterDraftDirty = true;
      });
      autoRow.append(autoCb, createEl('span', 'settings-k', '启动时自动检查更新（仅在已配置更新源/Token 时静默执行）'));
      form.appendChild(autoRow);

      const preRow = createEl('label', 'updater-checkbox');
      const preCb = document.createElement('input');
      preCb.type = 'checkbox';
      preCb.disabled = updaterBusy;
      preCb.checked = Boolean(updaterDraft.allowPrerelease);
      preCb.addEventListener('change', () => {
        updaterDraft.allowPrerelease = preCb.checked;
        updaterDraftDirty = true;
      });
      preRow.append(preCb, createEl('span', 'settings-k', '允许接收预发布版本（Pre-release）'));
      form.appendChild(preRow);

      const saveRow = createEl('div', 'updater-actions');
      const saveBtn = createEl(
        'button',
        'updater-primary-btn',
        updaterBusy && updaterBusyAction === 'save' ? '保存中…' : '保存更新配置'
      );
      saveBtn.type = 'button';
      saveBtn.disabled = updaterBusy;
      saveBtn.addEventListener('click', async () => {
        updaterBusy = true;
        updaterBusyAction = 'save';
        updaterMessage = '';
        updaterMessageIsError = false;
        if (getState('settingsOpen') && activeSettingsTab === 'updates') renderSettings();
        try {
          const res = await window.desktopAPI.saveUpdaterConfig({
            sourceType: updaterDraft.sourceType,
            repoSlug: updaterDraft.repoSlug,
            genericUrl: updaterDraft.genericUrl,
            token: updaterDraft.token,
            clearToken: updaterDraft.clearToken,
            autoCheck: updaterDraft.autoCheck,
            allowPrerelease: updaterDraft.allowPrerelease,
          });
          if (res?.ok === false) {
            updaterMessage = res.error || '保存配置失败。';
            updaterMessageIsError = true;
          } else {
            updaterDraftDirty = false;
            updaterDraft.token = '';
            updaterDraft.clearToken = false;
            updaterTokenVisible = false;
            if (res?.state) {
              updaterState = res.state;
              syncUpdateBadge(res.state, { notify: false });
              updateSettingsNavIndicators();
              updateSettingsSidebarFooter();
            }
            syncUpdaterDraftFromState(updaterState);
            updaterMessage = '更新配置已保存。';
            updaterMessageIsError = false;
            updaterFormOpen = false;
          }
        } catch (err) {
          updaterMessage = err?.message || '保存配置失败。';
          updaterMessageIsError = true;
        } finally {
          updaterBusy = false;
          updaterBusyAction = '';
          if (getState('settingsOpen') && activeSettingsTab === 'updates') renderSettings();
        }
      });
      saveRow.appendChild(saveBtn);
      form.appendChild(saveRow);

      card.appendChild(form);
    }

    section.appendChild(card);
    return section;
  }

  function ensureFilesLoaded() {
    const now = Date.now();
    if (filesLoading || (cachedFiles.length > 0 && now - filesFetchedAt < FILE_CACHE_TTL_MS)) {
      return;
    }
    const mySeq = ++filesSeq;
    filesLoading = true;
    getWorkspaceTree('', 4)
      .then((data) => {
        if (mySeq !== filesSeq) return;
        const flat = [];
        const entries = Array.isArray(data?.entries) ? data.entries : [];

        for (const entry of entries) {
          if (!entry) continue;
          if (entry.type === 'file' && entry.path) {
            flat.push({
              path: entry.path,
              name: entry.name || getBasename(entry.path),
              ext: entry.ext || '',
            });
          } else if (entry.type === 'dir' && Array.isArray(entry.children)) {
            flattenTreeFiles(entry.children, flat);
          }
        }

        const seen = new Set();
        cachedFiles = flat.filter((f) => {
          if (!f.path || seen.has(f.path)) return false;
          seen.add(f.path);
          return true;
        });
        filesFetchedAt = Date.now();
        if (getState('paletteOpen')) {
          renderPaletteList();
        }
      })
      .catch(() => {
        // Keep palette usable for commands and sessions even if workspace tree fails.
      })
      .finally(() => {
        if (mySeq === filesSeq) {
          filesLoading = false;
        }
      });
  }

  function ensureSessionsLoaded() {
    const existing = getState('sessions');
    if (sessionsFetching || (Array.isArray(existing) && existing.length > 0)) return;
    sessionsFetching = true;
    listSessions(30)
      .then((data) => {
        const list = Array.isArray(data?.sessions) ? data.sessions : Array.isArray(data) ? data : [];
        if (list.length > 0) {
          setState({ sessions: list });
          if (getState('paletteOpen')) {
            renderPaletteList();
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        sessionsFetching = false;
      });
  }

  function fetchPaletteSymbols(symQuery) {
    if (symbolTimer) {
      clearTimeout(symbolTimer);
      symbolTimer = null;
    }
    if (symbolAbort) {
      try { symbolAbort.abort(); } catch {}
      symbolAbort = null;
    }
    const seq = ++symbolSeq;
    symbolLoading = true;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    symbolAbort = ac;
    symbolTimer = setTimeout(async () => {
      symbolTimer = null;
      try {
        const res = await searchWorkspaceSymbols({
          query: symQuery,
          limit: 35,
          signal: ac?.signal,
        });
        if (seq !== symbolSeq) return;
        symbolResults = Array.isArray(res?.symbols) ? res.symbols : [];
      } catch (err) {
        if (err?.name === 'AbortError' || seq !== symbolSeq) return;
        symbolResults = [];
      } finally {
        if (seq === symbolSeq) {
          symbolLoading = false;
          symbolAbort = null;
          if (getState('paletteOpen')) renderPaletteList();
        }
      }
    }, symQuery ? 120 : 10);
  }

  function buildPaletteItems(rawQuery) {
    const trimmedStart = rawQuery.trimStart();
    if (trimmedStart.startsWith('@')) {
      const symQuery = trimmedStart.slice(1).trim();
      const items = symbolResults.map((sym) => {
        const nameMatch = symQuery ? fuzzyMatch(sym.name || '', symQuery) : null;
        return {
          type: 'symbol',
          group: '工作区符号 (@symbol)',
          label: sym.name || '(anonymous)',
          subtitle: `${sym.path}:${sym.line}${sym.signature ? `  ·  ${sym.signature}` : ''}`,
          shortcut: `L${sym.line}`,
          badge: String(sym.kind || 'SYM').toUpperCase().slice(0, 4),
          score: nameMatch ? nameMatch.score : 0,
          indices: nameMatch ? nameMatch.indices : [],
          execute: () => {
            if (typeof onOpenFile === 'function') {
              onOpenFile(sym.path, sym.line);
            }
          },
        };
      });
      const flat = items.slice(0, MAX_PALETTE_RESULTS);
      return {
        flat,
        displayGroups: flat.length ? [{ name: '工作区符号 (@symbol)', items: flat }] : [],
      };
    }

    const commandsOnly = trimmedStart.startsWith('>');
    const query = commandsOnly ? trimmedStart.slice(1).trim() : rawQuery.trim();
    const groups = [];

    // 1. Workbench actions / commands
    const actionMatches = [];
    for (const action of normalizedActions) {
      if (action.id === 'toggle-work-mode' && getState('sessionMode') === 'chat') {
        continue;
      }
      const labelMatch = fuzzyMatch(action.label, query);
      const kwMatch = query ? fuzzyMatch(`${action.subtitle} ${action.keywords}`, query) : null;
      if (!query || labelMatch || kwMatch) {
        actionMatches.push({
          type: 'action',
          group: action.group || '命令',
          label: action.label,
          subtitle: action.subtitle,
          shortcut: action.shortcut,
          badge: 'CMD',
          score: labelMatch ? labelMatch.score + 25 : kwMatch ? kwMatch.score : 0,
          indices: labelMatch ? labelMatch.indices : [],
          execute: () => action.run(),
        });
      }
    }
    // Always ensure built-in Open Settings / Toggle Theme actions exist if not provided.
    const existingIds = new Set(normalizedActions.map((a) => a.id));
    if (!existingIds.has('check-updates')) {
      const m = fuzzyMatch('检查应用更新', query);
      if (!query || m) {
        actionMatches.push({
          type: 'action',
          group: '命令',
          label: '检查应用更新',
          subtitle: '打开设置并检查 GitHub Releases 新版本',
          shortcut: '',
          badge: 'CMD',
          score: m ? m.score + 8 : 0,
          indices: m ? m.indices : [],
          execute: () => {
            openSettings({ tab: 'updates' });
            if (hasDesktopUpdater && typeof window.desktopAPI?.checkForUpdates === 'function') {
              window.desktopAPI.checkForUpdates().then((res) => {
                if (res?.state) applyUpdaterState(res.state, { notify: false });
              }).catch(() => {});
            }
          },
        });
      }
    }
    if (!existingIds.has('open-settings')) {
      const m = fuzzyMatch('打开设置与运行环境', query);
      if (!query || m) {
        actionMatches.push({
          type: 'action',
          group: '命令',
          label: '打开设置与运行环境',
          subtitle: '查看模型、存储、工具包与快捷键',
          shortcut: 'Ctrl+,',
          badge: 'CMD',
          score: m ? m.score + 10 : 0,
          indices: m ? m.indices : [],
          execute: () => openSettings(),
        });
      }
    }
    if (!existingIds.has('toggle-theme')) {
      const m = fuzzyMatch('切换深色 / 浅色主题', query);
      if (!query || m) {
        actionMatches.push({
          type: 'action',
          group: '命令',
          label: '切换深色 / 浅色主题',
          subtitle: '在 Dark 与 Light 模式间切换',
          shortcut: '',
          badge: 'CMD',
          score: m ? m.score + 5 : 0,
          indices: m ? m.indices : [],
          execute: () => {
            const next = getState('theme') === 'light' ? 'dark' : 'light';
            applyTheme(next);
            showToast(`已切换为${next === 'dark' ? '深色' : '浅色'}主题`, 'info', 1600);
          },
        });
      }
    }

    if (query) {
      actionMatches.sort((a, b) => b.score - a.score);
    }
    if (actionMatches.length) {
      groups.push({ name: '命令', items: actionMatches });
    }

    if (!commandsOnly) {
      // 2. Sessions
      const sessions = Array.isArray(getState('sessions')) ? getState('sessions') : [];
      const activeSessionId = getState('sessionId');
      const sessionMatches = [];
      for (const s of sessions) {
        const id = s?.sessionId || s?.id || '';
        if (!id) continue;
        const title = s?.title || s?.name || `会话 ${id.slice(0, 8)}`;
        const m = fuzzyMatch(title, query) || (query ? fuzzyMatch(id, query) : null);
        if (!query || m) {
          const timeText = formatRelativeTime(s?.updatedAt || s?.lastActivityAt || s?.createdAt);
          sessionMatches.push({
            type: 'session',
            group: '会话',
            label: title,
            subtitle: id === activeSessionId ? `当前会话${timeText ? ` · ${timeText}` : ''}` : timeText,
            badge: id === activeSessionId ? '当前' : '会话',
            score: m ? m.score + (id === activeSessionId ? 5 : 0) : 0,
            indices: m ? m.indices : [],
            execute: () => {
              if (typeof onSelectSession === 'function') {
                onSelectSession(id);
              }
            },
          });
        }
      }
      if (query) sessionMatches.sort((a, b) => b.score - a.score);
      if (sessionMatches.length) {
        groups.push({ name: '会话', items: sessionMatches.slice(0, MAX_SESSIONS_RESULTS) });
      }

      // 3. Workspace files
      const fileMatches = [];
      for (const f of cachedFiles) {
        const nameMatch = fuzzyMatch(f.name, query);
        const pathMatch = query ? fuzzyMatch(f.path, query) : null;
        if (!query || nameMatch || pathMatch) {
          const extLabel = f.ext ? f.ext.replace(/^\./, '').toUpperCase().slice(0, 4) : 'FILE';
          fileMatches.push({
            type: 'file',
            group: '文件',
            label: f.name,
            subtitle: f.path,
            badge: extLabel,
            score: nameMatch ? nameMatch.score + 15 : pathMatch ? pathMatch.score : 0,
            indices: query ? (pathMatch ? [] : nameMatch?.indices || []) : [],
            execute: () => {
              if (typeof onOpenFile === 'function') {
                onOpenFile(f.path);
              }
            },
          });
        }
      }
      if (query) fileMatches.sort((a, b) => b.score - a.score);
      if (fileMatches.length) {
        groups.push({ name: '文件', items: fileMatches.slice(0, MAX_FILES_RESULTS) });
      }
    }

    // Flatten with overall cap while preserving group headings.
    const flat = [];
    const displayGroups = [];
    for (const group of groups) {
      if (flat.length >= MAX_PALETTE_RESULTS) break;
      const remaining = MAX_PALETTE_RESULTS - flat.length;
      const sliced = group.items.slice(0, remaining);
      if (sliced.length) {
        displayGroups.push({ name: group.name, items: sliced });
        for (const item of sliced) flat.push(item);
      }
    }

    return { flat, displayGroups };
  }

  function updateSelectionDom() {
    if (!paletteList) return;
    const rows = paletteList.querySelectorAll('.palette-item[data-idx]');
    for (const row of rows) {
      const idx = Number(row.getAttribute('data-idx'));
      const active = idx === selectedIndex;
      row.classList.toggle('is-selected', active);
      row.setAttribute('aria-selected', active ? 'true' : 'false');
      if (active) {
        row.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function runSelected(idx) {
    const item = visibleItems[idx];
    if (!item) return;
    closePalette({ restoreFocus: false });
    try {
      const result = item.execute();
      if (result && typeof result.catch === 'function') {
        result.catch((err) => {
          showToast(err?.message || '命令执行失败', 'error');
        });
      }
    } catch (err) {
      showToast(err?.message || '命令执行失败', 'error');
    }
  }

  function renderPaletteList() {
    if (!paletteList) return;
    paletteList.textContent = '';

    const rawQuery = paletteInput ? paletteInput.value : '';
    const { flat, displayGroups } = buildPaletteItems(rawQuery);
    visibleItems = flat;

    if (selectedIndex >= visibleItems.length) selectedIndex = 0;
    if (selectedIndex < 0) selectedIndex = 0;

    if (!visibleItems.length) {
      const isSym = rawQuery.trimStart().startsWith('@');
      const empty = createEl(
        'div',
        'palette-empty',
        isSym
          ? (symbolLoading ? '正在索引工作区代码符号…' : '未找到匹配的符号（尝试输入函数名或类名）')
          : (filesLoading ? '正在索引工作区文件…' : '未找到匹配的命令、会话或文件')
      );
      paletteList.appendChild(empty);
      return;
    }

    let runningIdx = 0;
    for (const group of displayGroups) {
      const heading = createEl('div', 'palette-group-label', group.name);
      heading.setAttribute('role', 'presentation');
      paletteList.appendChild(heading);

      for (const item of group.items) {
        const idx = runningIdx;
        runningIdx += 1;

        const row = createEl('button', `palette-item palette-item-${item.type}`);
        row.type = 'button';
        row.setAttribute('role', 'option');
        row.setAttribute('data-idx', String(idx));
        row.setAttribute('aria-selected', idx === selectedIndex ? 'true' : 'false');
        if (idx === selectedIndex) row.classList.add('is-selected');

        const left = createEl('span', 'palette-item-left');
        const badge = createEl('span', 'palette-item-icon', item.badge === 'CMD' ? '›' : item.type === 'session' ? '💬' : '📄');
        if (item.badge && item.type === 'file') {
          badge.textContent = item.badge.slice(0, 2);
          badge.style.fontSize = '9px';
          badge.style.fontFamily = 'var(--font-mono)';
          badge.style.fontWeight = '700';
        }

        const main = createEl('span', 'palette-item-main');
        const label = createEl('span', 'palette-item-title');
        appendHighlightedText(label, item.label, item.indices);
        main.appendChild(label);
        if (item.subtitle) {
          main.appendChild(createEl('span', 'palette-item-desc', item.subtitle));
        }

        left.append(badge, main);
        row.appendChild(left);
        if (item.shortcut) {
          row.appendChild(createEl('kbd', '', item.shortcut));
        }

        row.addEventListener('mouseenter', () => {
          if (selectedIndex !== idx) {
            selectedIndex = idx;
            updateSelectionDom();
          }
        });
        row.addEventListener('click', () => runSelected(idx));

        paletteList.appendChild(row);
      }
    }
  }

  function openPalette({ initialQuery = '' } = {}) {
    onBeforeOpenPalette?.();
    if (getState('settingsOpen')) closeSettings();
    previousFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setState({ paletteOpen: true });
    if (paletteOverlay) paletteOverlay.hidden = false;
    if (paletteInput) {
      paletteInput.value = typeof initialQuery === 'string' ? initialQuery : '';
      selectedIndex = 0;
    }
    if (typeof initialQuery === 'string' && initialQuery.trimStart().startsWith('@')) {
      fetchPaletteSymbols(initialQuery.trimStart().slice(1).trim());
    }
    renderPaletteList();
    ensureSessionsLoaded();
    ensureFilesLoaded();
    requestAnimationFrame(() => {
      paletteInput?.focus();
      if (paletteInput && paletteInput.value) {
        paletteInput.setSelectionRange(paletteInput.value.length, paletteInput.value.length);
      }
    });
  }

  function closePalette({ restoreFocus = true } = {}) {
    if (!getState('paletteOpen') && (!paletteOverlay || paletteOverlay.hidden)) return;
    setState({ paletteOpen: false });
    if (paletteOverlay) paletteOverlay.hidden = true;
    if (restoreFocus && previousFocusEl && typeof previousFocusEl.focus === 'function') {
      previousFocusEl.focus();
    }
    previousFocusEl = null;
  }

  function togglePalette() {
    if (getState('paletteOpen')) {
      closePalette();
      return false;
    }
    openPalette();
    return true;
  }

  // --- Settings Modal ---

  function buildStatusRow(label, valueNodeOrText, { copyValue = '', actionLabel = '', onAction = null } = {}) {
    const row = createEl('div', 'settings-kv');
    const head = createEl('div', 'settings-kv-head');
    head.appendChild(createEl('span', 'settings-k', label));

    const copyText = typeof copyValue === 'string' ? copyValue.trim() : '';
    const hasAction = Boolean(actionLabel) && typeof onAction === 'function';
    const hasCopy = Boolean(copyText);

    if (hasAction || hasCopy) {
      const actions = createEl('div', 'settings-kv-actions');
      if (hasAction) {
        const actionBtn = createEl('button', 'settings-kv-action-btn', actionLabel);
        actionBtn.type = 'button';
        actionBtn.addEventListener('click', () => onAction());
        actions.appendChild(actionBtn);
      }
      if (hasCopy) {
        const copyBtn = createEl('button', 'settings-kv-action-btn is-copy');
        copyBtn.type = 'button';
        copyBtn.title = '复制';
        copyBtn.setAttribute('aria-label', `复制${label}`);
        copyBtn.appendChild(createSvgIcon(COPY_ICON_SHAPES, 12));
        let resetTimer = null;
        copyBtn.addEventListener('click', async () => {
          const ok = await copyTextToClipboard(copyText);
          if (!ok) {
            showToast('复制失败，请手动复制', 'error', 1800);
            return;
          }
          copyBtn.textContent = '已复制';
          copyBtn.classList.add('is-copied');
          showToast('已复制到剪贴板', 'success', 1400);
          if (resetTimer) clearTimeout(resetTimer);
          resetTimer = setTimeout(() => {
            resetTimer = null;
            if (!copyBtn.isConnected) return;
            copyBtn.textContent = '';
            copyBtn.appendChild(createSvgIcon(COPY_ICON_SHAPES, 12));
            copyBtn.classList.remove('is-copied');
          }, 1400);
        });
        actions.appendChild(copyBtn);
      }
      head.appendChild(actions);
    }

    row.appendChild(head);
    const val = createEl('div', 'settings-v');
    if (typeof valueNodeOrText === 'string' || typeof valueNodeOrText === 'number') {
      val.textContent = String(valueNodeOrText);
    } else if (valueNodeOrText instanceof Node) {
      val.appendChild(valueNodeOrText);
    }
    row.appendChild(val);
    return row;
  }

  function unmountSettingsPanel() {
    panelMountSeq += 1;
    const activePanel = mountedSettingsPanel;
    mountedSettingsPanel = null;
    mountedSettingsTabId = null;
    if (activePanel && typeof activePanel.destroy === 'function') {
      try {
        activePanel.destroy();
      } catch {
        // Ignore panel cleanup errors.
      }
    }
  }

  function normalizeSettingsTab(tabId) {
    const id = typeof tabId === 'string' ? tabId.trim() : '';
    return SETTINGS_TAB_MAP.has(id) ? id : 'general';
  }

  function getVisibleSettingsTabIds() {
    const visible = [];
    for (const [id, btn] of navButtons.entries()) {
      if (!btn.hidden) visible.push(id);
    }
    return visible;
  }

  function syncSettingsSearchKbd() {
    if (!settingsSearchKbd || !settingsSearchInput) return;
    const isFocused = document.activeElement === settingsSearchInput;
    settingsSearchKbd.hidden = Boolean(settingsSearchInput.value) || isFocused;
  }

  function applySettingsNavFilter() {
    const raw = typeof settingsNavQuery === 'string' ? settingsNavQuery : '';
    const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let totalVisible = 0;

    for (const group of navGroupEntries) {
      let groupVisible = 0;
      for (const entry of group.items) {
        const haystack = `${entry.item.id} ${entry.item.label || ''} ${entry.item.title || ''} ${entry.item.subtitle || ''} ${entry.item.keywords || ''}`.toLowerCase();
        const matched = tokens.length === 0 || tokens.every((tok) => haystack.includes(tok));
        entry.btn.hidden = !matched;
        if (matched) {
          groupVisible += 1;
          totalVisible += 1;
        }
      }
      group.groupEl.hidden = groupVisible === 0;
    }

    if (settingsNavEmptyEl) {
      settingsNavEmptyEl.hidden = totalVisible > 0;
    }
    if (settingsSearchClear) {
      settingsSearchClear.hidden = !raw;
    }
    syncSettingsSearchKbd();
  }

  function resetSettingsNavFilter() {
    settingsNavQuery = '';
    if (settingsSearchInput) {
      settingsSearchInput.value = '';
    }
    applySettingsNavFilter();
  }

  function updateSettingsSidebarFooter() {
    if (!settingsSidebarFooter) return;
    settingsSidebarFooter.textContent = '';
    const health = getState('health') || {};
    const model = typeof health.model === 'string' ? health.model.trim() : '';
    const version = typeof updaterState?.currentVersion === 'string' && updaterState.currentVersion.trim()
      ? `v${updaterState.currentVersion.trim()}`
      : '';
    const primary = createEl('span', 'settings-sidebar-meta-primary', version ? `Q ${version}` : 'Q');
    if (model) {
      const modelBtn = createEl('button', 'settings-sidebar-model-btn', model);
      modelBtn.type = 'button';
      modelBtn.title = '点击查看用量与模型配置';
      modelBtn.setAttribute('aria-label', `当前模型 ${model}，点击查看用量与模型配置`);
      modelBtn.addEventListener('click', () => {
        if (navButtons.get('usage')?.hidden) {
          resetSettingsNavFilter();
        }
        selectSettingsTab('usage');
      });
      settingsSidebarFooter.append(primary, modelBtn);
    } else {
      const secondary = createEl('span', 'settings-sidebar-meta-secondary', '—');
      settingsSidebarFooter.append(primary, secondary);
    }
  }

  function updateSettingsNavIndicators() {
    const mcpSlot = navIndicators.get('mcp');
    if (mcpSlot) {
      mcpSlot.textContent = '';
      const mcpServers = Array.isArray(getState('mcpServers')) ? getState('mcpServers') : [];
      const connectedCount = mcpServers.filter((s) => s && s.connected).length;
      if (connectedCount > 0) {
        const badge = createEl('span', 'settings-nav-badge is-ok', String(connectedCount));
        badge.title = `已连接 ${connectedCount} 个 MCP 服务器`;
        mcpSlot.appendChild(badge);
      }
    }

    const cdpSlot = navIndicators.get('cdp');
    if (cdpSlot) {
      cdpSlot.textContent = '';
      const cdpStatus = getState('cdpStatus');
      if (cdpStatus?.connected) {
        const dot = createEl('span', 'settings-nav-dot is-ok');
        dot.title = 'CDP 已连接';
        cdpSlot.appendChild(dot);
      } else if (cdpStatus?.reachable) {
        const dot = createEl('span', 'settings-nav-dot is-warn');
        dot.title = 'CDP 调试端口可达';
        cdpSlot.appendChild(dot);
      }
    }

    const updatesSlot = navIndicators.get('updates');
    if (updatesSlot) {
      updatesSlot.textContent = '';
      const status = updaterState?.status || 'idle';
      if (status === 'available' || status === 'downloaded') {
        const dot = createEl('span', 'settings-nav-dot is-ok');
        dot.title = status === 'downloaded' ? '新版本待重启安装' : '发现新版本';
        updatesSlot.appendChild(dot);
      } else if (status === 'downloading') {
        const dot = createEl('span', 'settings-nav-dot is-warn');
        dot.title = '正在下载更新';
        updatesSlot.appendChild(dot);
      }
    }
  }

  function syncSettingsNavActive() {
    const meta = SETTINGS_TAB_MAP.get(activeSettingsTab) || SETTINGS_TAB_MAP.get('general');
    for (const [id, btn] of navButtons.entries()) {
      const isSelected = id === activeSettingsTab;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      btn.tabIndex = isSelected ? 0 : -1;
    }
    if (settingsPaneTitle && meta) {
      settingsPaneTitle.textContent = meta.title || meta.label;
    }
    if (settingsPaneSubtitle && meta) {
      settingsPaneSubtitle.textContent = meta.subtitle || '';
    }
    if (settingsBody) {
      settingsBody.setAttribute('aria-labelledby', `settings-tab-${activeSettingsTab}`);
      settingsBody.dataset.activeTab = activeSettingsTab;
    }
  }

  function renderSettingsNav() {
    if (!settingsNav) return;
    settingsNav.textContent = '';
    navButtons.clear();
    navIndicators.clear();
    navGroupEntries = [];

    for (const group of SETTINGS_NAV_GROUPS) {
      const groupEl = createEl('div', 'settings-nav-group');
      const labelEl = createEl('div', 'settings-nav-group-label', group.label);
      const listEl = createEl('div', 'settings-nav-list');
      const groupItems = [];

      for (const item of group.items) {
        const btn = createEl('button', 'settings-nav-item');
        btn.type = 'button';
        btn.id = `settings-tab-${item.id}`;
        btn.dataset.settingsTab = item.id;
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-controls', 'settings-body');
        btn.setAttribute('aria-selected', item.id === activeSettingsTab ? 'true' : 'false');
        btn.tabIndex = item.id === activeSettingsTab ? 0 : -1;

        const iconWrap = createEl('span', 'settings-nav-icon');
        iconWrap.appendChild(createSvgIcon(item.icon, 15));

        const textEl = createEl('span', 'settings-nav-label', item.label);
        const indicatorEl = createEl('span', 'settings-nav-indicator');
        indicatorEl.setAttribute('aria-hidden', 'true');

        btn.append(iconWrap, textEl, indicatorEl);
        btn.addEventListener('click', () => {
          selectSettingsTab(item.id);
        });
        btn.addEventListener('keydown', (event) => {
          if (event.isComposing) return;
          if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) {
            if (settingsSearchInput) {
              event.preventDefault();
              settingsSearchInput.focus();
              settingsSearchInput.select?.();
            }
            return;
          }
          const visibleIds = getVisibleSettingsTabIds();
          if (visibleIds.length === 0) return;
          const idx = visibleIds.indexOf(item.id);
          let nextIdx = -1;
          if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
            nextIdx = idx === -1 ? 0 : (idx + 1) % visibleIds.length;
          } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
            nextIdx = idx === -1 ? visibleIds.length - 1 : (idx - 1 + visibleIds.length) % visibleIds.length;
          } else if (event.key === 'Home') {
            nextIdx = 0;
          } else if (event.key === 'End') {
            nextIdx = visibleIds.length - 1;
          }
          if (nextIdx !== -1) {
            event.preventDefault();
            const nextId = visibleIds[nextIdx];
            selectSettingsTab(nextId);
            navButtons.get(nextId)?.focus();
          }
        });

        navButtons.set(item.id, btn);
        navIndicators.set(item.id, indicatorEl);
        groupItems.push({ id: item.id, item, btn });
        listEl.appendChild(btn);
      }

      groupEl.append(labelEl, listEl);
      navGroupEntries.push({ groupEl, items: groupItems });
      settingsNav.appendChild(groupEl);
    }

    settingsNavEmptyEl = createEl('div', 'settings-nav-empty', '未找到匹配的设置项');
    settingsNavEmptyEl.hidden = true;
    settingsNav.appendChild(settingsNavEmptyEl);

    syncSettingsNavActive();
    updateSettingsNavIndicators();
    updateSettingsSidebarFooter();
    applySettingsNavFilter();
  }

  function renderGeneralTab() {
    if (!settingsBody) return;
    const health = getState('health') || {};
    const theme = getState('theme') === 'light' ? 'light' : 'dark';

    // Actionable desktop update callout banner
    if (hasDesktopUpdater) {
      const uStatus = updaterState?.status || 'idle';
      if (uStatus === 'available' || uStatus === 'downloading' || uStatus === 'downloaded') {
        const callout = createEl('div', 'settings-callout is-info');
        const ver = typeof updaterState?.availableVersion === 'string' && updaterState.availableVersion.trim()
          ? `v${updaterState.availableVersion.trim()}`
          : '新版本';
        const textWrap = createEl('div', 'settings-callout-text');
        let headline = `发现可用更新 ${ver}`;
        let desc = '前往「软件更新」查看更新说明并下载安装。';
        if (uStatus === 'downloading') {
          const pct = Math.max(0, Math.min(100, Number(updaterState?.progressPercent) || 0)).toFixed(0);
          headline = `正在下载更新 ${ver}（${pct}%）`;
          desc = '下载完成后可一键重启并覆盖安装，个人数据将完整保留。';
        } else if (uStatus === 'downloaded') {
          headline = `新版本 ${ver} 已下载完成`;
          desc = '前往「软件更新」即可重启并完成安装。';
        }
        textWrap.append(
          createEl('div', 'settings-callout-title', headline),
          createEl('div', 'settings-callout-desc', desc)
        );
        const goBtn = createEl('button', 'settings-btn', '前往软件更新');
        goBtn.type = 'button';
        goBtn.addEventListener('click', () => selectSettingsTab('updates'));
        callout.append(textWrap, goBtn);
        settingsBody.appendChild(callout);
      }
    }

    // Section 1: Runtime Environment Status
    const statusSection = createEl('section', 'settings-section');
    const statusHead = createEl('div', 'settings-group-head');
    statusHead.appendChild(createEl('h4', 'settings-group-title', '运行环境状态'));
    const refreshBtn = createEl(
      'button',
      'settings-btn',
      settingsLoading ? '刷新中…' : '刷新状态'
    );
    refreshBtn.type = 'button';
    refreshBtn.disabled = settingsLoading;
    refreshBtn.addEventListener('click', () => refreshHealth());
    statusHead.appendChild(refreshBtn);
    statusSection.appendChild(statusHead);

    if (settingsError) {
      statusSection.appendChild(createEl('div', 'settings-inline-error', settingsError));
    }

    const kvGrid = createEl('div', 'settings-grid');
    kvGrid.appendChild(
      buildStatusRow('模型', health.model || '—', {
        copyValue: health.model,
        actionLabel: typeof actionMap.openModelConfig === 'function' ? '切换' : '',
        onAction: () => {
          closeSettings();
          actionMap.openModelConfig?.();
        },
      })
    );
    kvGrid.appendChild(
      buildStatusRow('接口地址', health.baseUrl || '—', {
        copyValue: health.baseUrl,
      })
    );
    const storeLabel = health.sessionStore === 'sqlite'
      ? `SQLite (${health.sqliteDbPath ? health.sqliteDbPath.split(/[\\/]/).slice(-2).join('/') : '.agent-data/q.db'})`
      : 'JSONL 会话树（本地）';
    kvGrid.appendChild(buildStatusRow('会话存储', storeLabel));

    const toolCount =
      health.toolCount ??
      (Array.isArray(health.tools) ? health.tools.length : null) ??
      (Array.isArray(getState('tools')) ? getState('tools').length : 0);
    kvGrid.appendChild(buildStatusRow('已加载工具数', `${toolCount} 个`));

    const ctxWindowRaw = Number(health?.modelMeta?.contextWindowTokens || health?.contextWindowTokens || 128000);
    const ctxWindowTokens = Number.isFinite(ctxWindowRaw) && ctxWindowRaw >= 1024 ? Math.round(ctxWindowRaw) : 128000;
    kvGrid.appendChild(
      buildStatusRow(
        '上下文窗口',
        `${formatContextWindowLabel(ctxWindowTokens)} (${ctxWindowTokens.toLocaleString('en-US')} tokens)`
      )
    );
    kvGrid.appendChild(
      buildStatusRow('联网搜索提供方', formatSearchProviderLabel(health.searchProvider))
    );

    const packsRaw = health.enabledPacks ?? getState('enabledPacks');
    const packsText =
      Array.isArray(packsRaw) && packsRaw.length > 0
        ? packsRaw.join(', ')
        : typeof packsRaw === 'string' && packsRaw.trim()
          ? packsRaw
          : '无';
    kvGrid.appendChild(buildStatusRow('启用工具包', packsText));

    const ctxFiles = Array.isArray(health.contextFiles)
      ? health.contextFiles
      : Array.isArray(getState('contextFiles'))
        ? getState('contextFiles').map((f) => (typeof f === 'string' ? f : f?.path || ''))
        : [];
    const validCtx = ctxFiles.filter(Boolean);
    const ctxRow = buildStatusRow(
      '上下文文件',
      validCtx.length > 0 ? validCtx.join(' · ') : '未发现上下文文件'
    );
    kvGrid.appendChild(ctxRow);

    statusSection.appendChild(kvGrid);
    settingsBody.appendChild(statusSection);

    // Section 2: Services & Connections Overview
    const servicesSection = createEl('section', 'settings-section');
    const servicesHead = createEl('div', 'settings-group-head');
    servicesHead.appendChild(createEl('h4', 'settings-group-title', '服务与连接概览'));
    servicesSection.appendChild(servicesHead);

    const servicesCard = createEl('div', 'settings-card');

    // MCP Servers row
    const mcpServers = Array.isArray(getState('mcpServers')) ? getState('mcpServers') : [];
    const connectedCount = mcpServers.filter((s) => s && s.connected).length;
    const mcpToolCount = mcpServers.reduce((sum, s) => sum + (Number(s?.toolCount) || 0), 0);

    const mcpRow = createEl('div', 'settings-row');
    const mcpInfo = createEl('div', 'settings-row-info');
    mcpInfo.append(
      createEl('div', 'settings-row-label', 'MCP 服务器'),
      createEl(
        'div',
        'settings-row-desc',
        `已保存 ${mcpServers.length} · 已连接 ${connectedCount} · ${mcpToolCount} 个工具`
      )
    );
    const mcpControl = createEl('div', 'settings-row-control');
    mcpControl.appendChild(
      createEl(
        'span',
        `agent-status-pill${connectedCount > 0 ? ' is-ok' : ''}`,
        connectedCount > 0 ? `已连接 ${connectedCount}` : mcpServers.length > 0 ? '未连接' : '未配置'
      )
    );
    const manageMcpBtn = createEl('button', 'settings-btn', '管理');
    manageMcpBtn.type = 'button';
    manageMcpBtn.addEventListener('click', () => selectSettingsTab('mcp'));
    mcpControl.appendChild(manageMcpBtn);
    mcpRow.append(mcpInfo, mcpControl);
    servicesCard.appendChild(mcpRow);

    // CDP Browser row
    const cdpStatus = getState('cdpStatus');
    const cdpConnected = Boolean(cdpStatus?.connected);
    const cdpReachable = Boolean(cdpStatus?.reachable);

    const cdpRow = createEl('div', 'settings-row');
    const cdpInfo = createEl('div', 'settings-row-info');
    const cdpDescText = cdpConnected
      ? `${cdpStatus?.browser ? `${cdpStatus.browser} · ` : ''}${Number(cdpStatus?.tabCount) || 0} 个标签页`
      : cdpReachable
        ? `调试端口可达（${cdpStatus?.endpoint || 'http://127.0.0.1:9222'}）`
        : '尚未连接本机 Chrome / Edge 远程调试端口';
    cdpInfo.append(
      createEl('div', 'settings-row-label', 'CDP 浏览器'),
      createEl('div', 'settings-row-desc', cdpDescText)
    );
    const cdpControl = createEl('div', 'settings-row-control');
    cdpControl.appendChild(
      createEl(
        'span',
        `agent-status-pill${cdpConnected ? ' is-ok' : cdpReachable ? ' is-warn' : ''}`,
        cdpConnected ? '已连接' : cdpReachable ? '端口可达' : '未连接'
      )
    );
    const configCdpBtn = createEl('button', 'settings-btn', '配置');
    configCdpBtn.type = 'button';
    configCdpBtn.addEventListener('click', () => selectSettingsTab('cdp'));
    cdpControl.appendChild(configCdpBtn);
    cdpRow.append(cdpInfo, cdpControl);
    servicesCard.appendChild(cdpRow);

    servicesSection.appendChild(servicesCard);
    settingsBody.appendChild(servicesSection);

    // Section 3: Appearance / Theme Cards
    const themeSection = createEl('section', 'settings-section');
    const themeHead = createEl('div', 'settings-group-head');
    themeHead.appendChild(createEl('h4', 'settings-group-title', '外观主题'));
    themeSection.appendChild(themeHead);

    const themeCards = createEl('div', 'settings-theme-cards');
    for (const option of [
      { id: 'dark', title: '深色 Dark', desc: '低眩光深灰画布，适合长时间编码' },
      { id: 'light', title: '浅色 Light', desc: '高对比清爽画布，适合明亮环境' },
    ]) {
      const isSelected = theme === option.id;
      const card = createEl('button', `settings-theme-card${isSelected ? ' is-active' : ''}`);
      card.type = 'button';
      card.dataset.themeChoice = option.id;
      card.setAttribute('aria-pressed', isSelected ? 'true' : 'false');

      const preview = createEl('div', `settings-theme-preview is-${option.id}`);
      preview.setAttribute('aria-hidden', 'true');

      const previewSide = createEl('div', 'settings-theme-preview-side');
      previewSide.append(
        createEl('span', 'settings-theme-preview-bar is-short'),
        createEl('span', 'settings-theme-preview-bar is-mid'),
        createEl('span', 'settings-theme-preview-bar')
      );

      const previewMain = createEl('div', 'settings-theme-preview-main');
      previewMain.append(
        createEl('span', 'settings-theme-preview-bubble'),
        createEl('span', 'settings-theme-preview-line'),
        createEl('span', 'settings-theme-preview-line is-short')
      );

      preview.append(previewSide, previewMain);

      const meta = createEl('div', 'settings-theme-card-meta');
      const textWrap = createEl('div', 'settings-theme-card-text');
      textWrap.append(
        createEl('span', 'settings-theme-card-title', option.title),
        createEl('span', 'settings-theme-card-desc', option.desc)
      );
      const check = createEl('span', `settings-theme-check${isSelected ? ' is-checked' : ''}`);
      check.setAttribute('aria-hidden', 'true');
      if (isSelected) {
        check.appendChild(createSvgIcon([['polyline', { points: '20 6 9 17 4 12' }]], 12));
      }
      meta.append(textWrap, check);

      card.append(preview, meta);
      card.addEventListener('click', () => {
        if (getState('theme') === option.id) return;
        applyTheme(option.id);
      });
      themeCards.appendChild(card);
    }
    themeSection.appendChild(themeCards);
    settingsBody.appendChild(themeSection);

    // Section 4: Quick Actions
    const actionsSection = createEl('section', 'settings-section');
    const actionsHead = createEl('div', 'settings-group-head');
    actionsHead.appendChild(createEl('h4', 'settings-group-title', '快捷操作'));
    actionsSection.appendChild(actionsHead);

    const actionsCard = createEl('div', 'settings-card settings-actions-card');
    const actionsRow = createEl('div', 'settings-actions-row');

    const modelCfgBtn = createEl('button', 'settings-btn', '配置模型与端点 URL');
    modelCfgBtn.type = 'button';
    modelCfgBtn.addEventListener('click', () => {
      closeSettings();
      if (typeof actionMap.openModelConfig === 'function') {
        actionMap.openModelConfig();
      }
    });

    const compactBtn = createEl('button', 'settings-btn', '压缩当前上下文');
    compactBtn.type = 'button';
    compactBtn.addEventListener('click', async () => {
      closeSettings();
      if (typeof actionMap.compact === 'function') {
        await actionMap.compact();
        return;
      }
      const sid = getState('sessionId');
      if (!sid) return;
      try {
        await compactSession(sid);
        showToast('上下文已压缩', 'success');
      } catch (err) {
        showToast(err?.message || '压缩失败', 'error');
      }
    });

    const paletteBtn = createEl('button', 'settings-btn', '打开命令面板 (Ctrl+K)');
    paletteBtn.type = 'button';
    paletteBtn.addEventListener('click', () => {
      closeSettings();
      openPalette();
    });

    const reloadBtn = createEl('button', 'settings-btn danger-hover', '重新加载工作台');
    reloadBtn.type = 'button';
    reloadBtn.addEventListener('click', () => {
      if (typeof actionMap.restart === 'function') {
        closeSettings();
        actionMap.restart();
        return;
      }
      window.location.reload();
    });

    actionsRow.append(modelCfgBtn, compactBtn, paletteBtn, reloadBtn);
    actionsCard.appendChild(actionsRow);
    actionsSection.appendChild(actionsCard);
    settingsBody.appendChild(actionsSection);
  }

  function renderRuntimeTab() {
    if (!settingsBody) return;

    // Section 1: Permission & Work Mode
    const permSection = createEl('section', 'settings-section');
    const permHead = createEl('div', 'settings-group-head');
    permHead.appendChild(createEl('h4', 'settings-group-title', '权限与工作模式'));
    permSection.appendChild(permHead);

    const permCard = createEl('div', 'settings-card');

    const permRow = createEl('div', 'settings-row');
    const permInfo = createEl('div', 'settings-row-info');
    permInfo.append(
      createEl('div', 'settings-row-label', '默认权限档位'),
      createEl('div', 'settings-row-desc', '控制文件写入、命令执行与外部工具调用的审批策略')
    );
    const permControl = createEl('div', 'settings-row-control');
    const permSwitcher = createEl('div', 'theme-switcher');
    const currentPerm = getState('permissionMode') || 'auto';
    for (const opt of [
      { id: 'read-only', label: '只读' },
      { id: 'ask', label: '询问' },
      { id: 'auto', label: '自动' },
    ]) {
      const btn = createEl(
        'button',
        `theme-option${currentPerm === opt.id ? ' is-active' : ''}`,
        opt.label
      );
      btn.type = 'button';
      btn.setAttribute('aria-pressed', currentPerm === opt.id ? 'true' : 'false');
      btn.addEventListener('click', async () => {
        if ((getState('permissionMode') || 'auto') === opt.id) return;
        try {
          if (typeof actionMap.setPermissionMode === 'function') {
            await actionMap.setPermissionMode(opt.id);
          } else {
            const res = await setPermissionMode(opt.id);
            setState({ permissionMode: res?.mode || opt.id });
            showToast(`权限模式已设为：${opt.label}`, 'success', 1800);
          }
        } catch (err) {
          showToast(`切换权限模式失败：${err?.message || '未知错误'}`, 'error');
        }
        if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
      });
      permSwitcher.appendChild(btn);
    }
    permControl.appendChild(permSwitcher);
    permRow.append(permInfo, permControl);
    permCard.appendChild(permRow);

    const isChatSession = getState('sessionMode') === 'chat';
    const isPlan = getState('workMode') === 'plan';
    const workRow = createEl('div', 'settings-row');
    const workInfo = createEl('div', 'settings-row-info');
    workInfo.append(
      createEl('div', 'settings-row-label', '当前工作模式'),
      createEl(
        'div',
        'settings-row-desc',
        isChatSession
          ? '聊天模式仅支持执行模式；新建项目对话后可切换计划模式'
          : '在执行模式（Build）与只规划不修改的计划模式（Plan）间切换'
      )
    );
    const workControl = createEl('div', 'settings-row-control');
    if (!isChatSession && typeof actionMap.toggleWorkMode === 'function') {
      const workSwitcher = createEl('div', 'theme-switcher');
      const currentWorkMode = isPlan ? 'plan' : 'build';
      for (const opt of [
        { id: 'build', label: '执行' },
        { id: 'plan', label: '计划' },
      ]) {
        const isActiveWork = currentWorkMode === opt.id;
        const btn = createEl(
          'button',
          `theme-option${isActiveWork ? ' is-active' : ''}`,
          opt.label
        );
        btn.type = 'button';
        btn.disabled = workModeBusy;
        btn.setAttribute('aria-pressed', isActiveWork ? 'true' : 'false');
        btn.addEventListener('click', async () => {
          const liveMode = getState('workMode') === 'plan' ? 'plan' : 'build';
          if (liveMode === opt.id || workModeBusy) return;
          workModeBusy = true;
          try {
            await actionMap.toggleWorkMode();
          } catch (err) {
            showToast(`切换工作模式失败：${err?.message || '未知错误'}`, 'error');
          } finally {
            workModeBusy = false;
            if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
          }
        });
        workSwitcher.appendChild(btn);
      }
      workControl.appendChild(workSwitcher);
    } else {
      workControl.appendChild(
        createEl(
          'span',
          `agent-status-pill${!isChatSession && isPlan ? ' is-warn' : ' is-ok'}`,
          !isChatSession && isPlan ? '当前：计划模式' : '当前：执行模式'
        )
      );
    }
    workRow.append(workInfo, workControl);
    permCard.appendChild(workRow);

    permSection.appendChild(permCard);
    settingsBody.appendChild(permSection);

    // Section 2: Runtime & Tool Strategy
    const runtimeSection = createEl('section', 'settings-section');
    const runtimeHead = createEl('div', 'settings-group-head');
    runtimeHead.appendChild(createEl('h4', 'settings-group-title', '运行与工具策略'));
    runtimeSection.appendChild(runtimeHead);

    const runtimeCard = createEl('div', 'settings-card runtime-settings-card');

    // Max tool rounds row
    const roundsRow = createEl('div', 'settings-row runtime-settings-row');
    const roundsInfo = createEl('div', 'settings-row-info');
    roundsInfo.append(
      createEl('div', 'settings-row-label', '单轮最大工具轮数（0 为不限）'),
      createEl('div', 'settings-row-desc', '可设为 0（不限轮数）或 10–1000 之间的整数轮数')
    );
    const roundsInputGroup = createEl('div', 'settings-row-control runtime-settings-input-group');
    const roundsInput = createEl('input', 'runtime-settings-number');
    roundsInput.type = 'number';
    roundsInput.min = '0';
    roundsInput.max = '1000';
    roundsInput.step = '1';
    roundsInput.disabled = runtimeBusy;
    roundsInput.value = String(runtimeDraft.maxToolRounds);
    roundsInput.setAttribute('aria-label', '单轮最大工具轮数 (0 为不限，或 10-1000)');

    const hasUnsavedRounds = () =>
      runtimeDraftDirty &&
      String(runtimeDraft.maxToolRounds).trim() !== String(runtimeSettings.maxToolRounds);

    const saveRoundsBtn = createEl('button', 'settings-btn', runtimeBusy ? '保存中…' : '保存');
    saveRoundsBtn.type = 'button';
    saveRoundsBtn.disabled = runtimeBusy;
    saveRoundsBtn.classList.toggle('is-primary', hasUnsavedRounds());

    roundsInput.addEventListener('input', () => {
      runtimeDraft.maxToolRounds = roundsInput.value;
      runtimeDraftDirty = String(roundsInput.value).trim() !== String(runtimeSettings.maxToolRounds);
      saveRoundsBtn.classList.toggle('is-primary', hasUnsavedRounds());
    });
    roundsInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        if (!saveRoundsBtn.disabled) {
          saveRoundsBtn.click();
        }
      }
    });
    saveRoundsBtn.addEventListener('click', async () => {
      const parsed = Number(runtimeDraft.maxToolRounds);
      if (
        !Number.isFinite(parsed) ||
        !Number.isInteger(parsed) ||
        (parsed !== 0 && (parsed < 10 || parsed > 1000))
      ) {
        runtimeMessage = '请输入 0（不限轮数）或 10–1000 之间的整数轮数。';
        runtimeMessageIsError = true;
        if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
        return;
      }
      runtimeDataSeq += 1;
      runtimeBusy = true;
      runtimeMessage = '';
      runtimeMessageIsError = false;
      if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
      try {
        const res = await saveRuntimeSettings({ maxToolRounds: parsed });
        runtimeDraftDirty = false;
        syncRuntimeDraft(res || {
          ...runtimeSettings,
          maxToolRounds: parsed,
        });
        runtimeMessage = runtimeSettings.maxToolRounds === 0
          ? '已保存：单轮最大工具轮数 不限'
          : `已保存：单轮最大工具轮数 ${runtimeSettings.maxToolRounds}`;
        runtimeMessageIsError = false;
        showToast(runtimeMessage, 'success', 1800);
      } catch (err) {
        runtimeMessage = `保存失败：${err?.message || '未知错误'}`;
        runtimeMessageIsError = true;
        showToast(runtimeMessage, 'error');
      } finally {
        runtimeBusy = false;
        if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
      }
    });

    roundsInputGroup.append(roundsInput, saveRoundsBtn);
    roundsRow.append(roundsInfo, roundsInputGroup);
    runtimeCard.appendChild(roundsRow);

    // Deferred tools toggle row
    const deferRow = createEl('div', 'settings-row');
    const deferInfo = createEl('div', 'settings-row-info');
    deferInfo.append(
      createEl('div', 'settings-row-label', '按需延迟加载低频工具包（cs-demo / cdp）'),
      createEl('div', 'settings-row-desc', '开启后仅在需要时激活低频工具以节省上下文 Token')
    );
    const deferControl = createEl('div', 'settings-row-control');
    const deferToggle = createEl('label', 'runtime-settings-toggle');
    const deferCb = createEl('input', 'settings-switch-input');
    deferCb.type = 'checkbox';
    deferCb.disabled = runtimeBusy;
    deferCb.checked = Boolean(runtimeSettings.deferredToolsEnabled);
    deferCb.setAttribute('aria-label', '按需延迟加载低频工具包（cs-demo / cdp）');
    deferCb.addEventListener('change', async () => {
      const nextVal = deferCb.checked;
      runtimeDataSeq += 1;
      runtimeBusy = true;
      runtimeMessage = '';
      runtimeMessageIsError = false;
      if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
      try {
        const res = await saveRuntimeSettings({ deferredToolsEnabled: nextVal });
        syncRuntimeDraft(res || {
          ...runtimeSettings,
          deferredToolsEnabled: nextVal,
        });
        runtimeMessage = runtimeSettings.deferredToolsEnabled
          ? '已开启按需延迟加载低频工具包。'
          : '已关闭按需延迟加载低频工具包。';
        runtimeMessageIsError = false;
        showToast(runtimeMessage, 'success', 1800);
      } catch (err) {
        runtimeMessage = `切换失败：${err?.message || '未知错误'}`;
        runtimeMessageIsError = true;
        showToast(runtimeMessage, 'error');
      } finally {
        runtimeBusy = false;
        if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
      }
    });
    deferToggle.appendChild(deferCb);
    deferControl.appendChild(deferToggle);
    deferRow.append(deferInfo, deferControl);
    runtimeCard.appendChild(deferRow);

    // API protocol row
    const protocolRow = createEl('div', 'settings-row runtime-settings-row');
    const protocolInfo = createEl('div', 'settings-row-info');
    const protocolLabel = createEl('label', 'settings-row-label', '接口协议');
    protocolLabel.htmlFor = 'runtime-api-protocol-select';
    protocolInfo.append(
      protocolLabel,
      createEl('div', 'settings-row-desc', '选择与模型端点通信的 OpenAI 兼容协议格式')
    );
    const protocolControl = createEl('div', 'settings-row-control');
    const protocolSelect = createEl('select', 'runtime-settings-select');
    protocolSelect.id = 'runtime-api-protocol-select';
    protocolSelect.disabled = runtimeBusy;
    protocolSelect.setAttribute('aria-label', '接口协议');
    for (const opt of API_PROTOCOL_OPTIONS) {
      const optionEl = document.createElement('option');
      optionEl.value = opt.value;
      optionEl.textContent = opt.label;
      protocolSelect.appendChild(optionEl);
    }
    protocolSelect.value = normalizeApiProtocol(runtimeSettings.apiProtocol);
    protocolSelect.addEventListener('change', async () => {
      const nextVal = normalizeApiProtocol(protocolSelect.value);
      runtimeDataSeq += 1;
      runtimeBusy = true;
      runtimeMessage = '';
      runtimeMessageIsError = false;
      if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
      try {
        const res = await saveRuntimeSettings({ apiProtocol: nextVal });
        syncRuntimeDraft(res || {
          ...runtimeSettings,
          apiProtocol: nextVal,
        });
        const protoOption = API_PROTOCOL_OPTIONS.find((o) => o.value === runtimeSettings.apiProtocol);
        runtimeMessage = `已切换接口协议：${protoOption ? protoOption.label : runtimeSettings.apiProtocol}。`;
        runtimeMessageIsError = false;
        showToast(runtimeMessage, 'success', 1800);
      } catch (err) {
        runtimeMessage = `切换接口协议失败：${err?.message || '未知错误'}`;
        runtimeMessageIsError = true;
        showToast(runtimeMessage, 'error');
      } finally {
        runtimeBusy = false;
        if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
      }
    });
    protocolControl.appendChild(protocolSelect);
    protocolRow.append(protocolInfo, protocolControl);
    runtimeCard.appendChild(protocolRow);

    if (runtimeMessage) {
      const fbRow = createEl('div', 'settings-row-feedback');
      fbRow.appendChild(
        createEl('div', `runtime-settings-feedback${runtimeMessageIsError ? ' is-error' : ''}`, runtimeMessage)
      );
      runtimeCard.appendChild(fbRow);
    }

    runtimeSection.appendChild(runtimeCard);
    settingsBody.appendChild(runtimeSection);

    // Section 3: Multi-Role Model Routing
    const routingSection = createEl('section', 'settings-section');
    const routingHead = createEl('div', 'settings-group-head');
    routingHead.appendChild(createEl('h4', 'settings-group-title', '多角色模型路由（Model Routing）'));
    routingSection.appendChild(routingHead);
    routingSection.appendChild(
      createEl(
        'div',
        'settings-row-desc',
        '将不同子 Agent 与辅助任务分别绑定到已保存的模型配置（Profile），未指定时自动跟随当前主模型。'
      )
    );

    if (modelProfilesLoaded && modelProfiles.length === 0) {
      const emptyCallout = createEl('div', 'settings-callout is-info');
      const emptyInfo = createEl('div', 'settings-row-info');
      emptyInfo.append(
        createEl('div', 'settings-callout-title', '尚未保存任何模型配置（Profile）'),
        createEl(
          'div',
          'settings-callout-desc',
          '当前所有角色均跟随主模型。可在模型配置弹窗中保存多个模型 Profile，再回到此处按角色分别路由。'
        )
      );
      emptyCallout.appendChild(emptyInfo);
      if (typeof actionMap.openModelConfig === 'function') {
        const cfgBtn = createEl('button', 'settings-btn', '配置模型');
        cfgBtn.type = 'button';
        cfgBtn.addEventListener('click', () => {
          closeSettings();
          actionMap.openModelConfig();
        });
        emptyCallout.appendChild(cfgBtn);
      }
      routingSection.appendChild(emptyCallout);
    }

    const routingCard = createEl('div', 'settings-card');
    const currentRouting = normalizeModelRouting(runtimeSettings.modelRouting);
    const profileById = new Map(modelProfiles.map((p) => [p.id, p]));

    for (const role of MODEL_ROUTING_ROLES) {
      const roleRow = createEl('div', 'settings-row runtime-settings-row');
      const roleInfo = createEl('div', 'settings-row-info');
      const roleLabel = createEl('label', 'settings-row-label', role.label);
      roleLabel.htmlFor = role.id;
      roleInfo.append(roleLabel, createEl('div', 'settings-row-desc', role.desc));

      const roleControl = createEl('div', 'settings-row-control');
      const roleSelect = createEl('select', 'runtime-settings-select');
      roleSelect.id = role.id;
      roleSelect.disabled = runtimeBusy;
      roleSelect.setAttribute('aria-label', `${role.label}（${role.desc}）`);

      const defaultOpt = document.createElement('option');
      defaultOpt.value = '';
      defaultOpt.textContent = '跟随主模型（默认）';
      roleSelect.appendChild(defaultOpt);

      for (const profile of modelProfiles) {
        const opt = document.createElement('option');
        opt.value = profile.id;
        opt.textContent = profile.model ? `${profile.name} · ${profile.model}` : profile.name;
        roleSelect.appendChild(opt);
      }

      const currentId = currentRouting[role.field] || '';
      if (currentId && !profileById.has(currentId)) {
        const fallbackOpt = document.createElement('option');
        fallbackOpt.value = currentId;
        fallbackOpt.textContent = `已保存配置（${currentId} · 未在当前列表中）`;
        roleSelect.appendChild(fallbackOpt);
      }

      roleSelect.value = currentId;
      roleSelect.addEventListener('change', async () => {
        const nextProfileId = roleSelect.value.trim() || null;
        const nextRouting = {
          ...normalizeModelRouting(runtimeSettings.modelRouting),
          [role.field]: nextProfileId,
        };
        runtimeDataSeq += 1;
        runtimeBusy = true;
        routingMessage = '';
        routingMessageIsError = false;
        if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
        try {
          const res = await saveRuntimeSettings({ modelRouting: nextRouting });
          syncRuntimeDraft(res || {
            ...runtimeSettings,
            modelRouting: nextRouting,
          });
          const savedId = runtimeSettings.modelRouting?.[role.field] || null;
          const savedProfile = savedId ? modelProfiles.find((p) => p.id === savedId) : null;
          const targetLabel = savedProfile
            ? (savedProfile.model ? `${savedProfile.name} · ${savedProfile.model}` : savedProfile.name)
            : (savedId || '跟随主模型（默认）');
          routingMessage = `已保存 ${role.label} 路由：${targetLabel}`;
          routingMessageIsError = false;
          showToast(routingMessage, 'success', 1800);
        } catch (err) {
          routingMessage = `保存 ${role.label} 路由失败：${err?.message || '未知错误'}`;
          routingMessageIsError = true;
          showToast(routingMessage, 'error');
        } finally {
          runtimeBusy = false;
          if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
        }
      });

      roleControl.appendChild(roleSelect);
      roleRow.append(roleInfo, roleControl);
      routingCard.appendChild(roleRow);
    }

    if (routingMessage) {
      const fbRow = createEl('div', 'settings-row-feedback');
      fbRow.appendChild(
        createEl('div', `runtime-settings-feedback${routingMessageIsError ? ' is-error' : ''}`, routingMessage)
      );
      routingCard.appendChild(fbRow);
    }

    routingSection.appendChild(routingCard);
    settingsBody.appendChild(routingSection);

    // Section 4: Custom ExecPolicy Command Rules
    const policyWrap = createEl('section', 'settings-section');
    const currentRules = Array.isArray(runtimeSettings.execPolicyRules)
      ? runtimeSettings.execPolicyRules
      : [];

    const policyHead = createEl('div', 'settings-group-head');
    policyHead.appendChild(createEl('h4', 'settings-group-title', '自定义 ExecPolicy 命令规则'));
    const countBadge = createEl(
      'span',
      `exec-policy-count${currentRules.length >= EXEC_POLICY_MAX_RULES ? ' is-limit' : ''}`,
      `${currentRules.length} / ${EXEC_POLICY_MAX_RULES}`
    );
    policyHead.appendChild(countBadge);
    policyWrap.appendChild(policyHead);

    const execPolicySection = createEl('div', 'settings-card exec-policy-section');

    if (currentRules.length === 0) {
      execPolicySection.appendChild(
        createEl('div', 'exec-policy-empty', '暂无自定义规则，在下方添加命令前缀策略。')
      );
    } else {
      const rulesList = createEl('div', 'exec-policy-list');
      rulesList.setAttribute('role', 'list');
      currentRules.forEach((rule, index) => {
        const decision = normalizeExecPolicyDecision(rule.decision);
        const prefixText = Array.isArray(rule.prefix) ? rule.prefix.join(' ') : String(rule.prefix || '');
        const item = createEl('div', 'exec-policy-item');
        item.setAttribute('role', 'listitem');

        const pill = createEl('span', `exec-policy-pill is-${decision}`, decision);
        const ruleMain = createEl('div', 'exec-policy-rule-main');
        ruleMain.appendChild(createEl('code', 'exec-policy-prefix', prefixText));
        if (rule.reason) {
          ruleMain.appendChild(createEl('span', 'exec-policy-reason', rule.reason));
        }

        const delBtn = createEl('button', 'exec-policy-delete-btn', '删除');
        delBtn.type = 'button';
        delBtn.disabled = runtimeBusy;
        delBtn.setAttribute('aria-label', `删除规则 ${decision} ${prefixText}`);
        delBtn.addEventListener('click', () => {
          const nextRules = currentRules.filter((_, idx) => idx !== index);
          persistExecPolicyRules(nextRules, `已删除规则：${decision} ${prefixText}`);
        });

        item.append(pill, ruleMain, delBtn);
        rulesList.appendChild(item);
      });
      execPolicySection.appendChild(rulesList);
    }

    const policyForm = createEl('form', 'exec-policy-form');
    policyForm.noValidate = true;

    const decisionSelect = createEl('select', 'exec-policy-select');
    decisionSelect.disabled = runtimeBusy;
    decisionSelect.setAttribute('aria-label', '命令规则策略');
    for (const opt of EXEC_POLICY_DECISION_OPTIONS) {
      const optionEl = document.createElement('option');
      optionEl.value = opt.value;
      optionEl.textContent = opt.label;
      decisionSelect.appendChild(optionEl);
    }
    decisionSelect.value = normalizeExecPolicyDecision(execPolicyDraft.decision);
    decisionSelect.addEventListener('change', () => {
      execPolicyDraft.decision = normalizeExecPolicyDecision(decisionSelect.value);
    });

    const prefixInput = createEl('input', 'exec-policy-input exec-policy-prefix-input');
    prefixInput.type = 'text';
    prefixInput.disabled = runtimeBusy;
    prefixInput.placeholder = '命令前缀，如 mvn test';
    prefixInput.value = execPolicyDraft.prefix;
    prefixInput.setAttribute('aria-label', '命令前缀');
    prefixInput.addEventListener('input', () => {
      execPolicyDraft.prefix = prefixInput.value;
    });

    const reasonInput = createEl('input', 'exec-policy-input exec-policy-reason-input');
    reasonInput.type = 'text';
    reasonInput.disabled = runtimeBusy;
    reasonInput.placeholder = '原因（可选）';
    reasonInput.value = execPolicyDraft.reason;
    reasonInput.setAttribute('aria-label', '规则原因（可选）');
    reasonInput.addEventListener('input', () => {
      execPolicyDraft.reason = reasonInput.value;
    });

    const addRuleBtn = createEl('button', 'settings-btn exec-policy-add-btn', '添加规则');
    addRuleBtn.type = 'submit';
    addRuleBtn.disabled = runtimeBusy;

    policyForm.addEventListener('submit', (event) => {
      event.preventDefault();
      if (runtimeBusy) return;
      if (currentRules.length >= EXEC_POLICY_MAX_RULES) {
        execPolicyMessage = `最多支持 ${EXEC_POLICY_MAX_RULES} 条自定义命令规则。`;
        execPolicyMessageIsError = true;
        if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
        return;
      }
      const prefix = execPolicyDraft.prefix.trim().split(/\s+/).filter(Boolean);
      if (prefix.length === 0) {
        execPolicyMessage = '请输入命令前缀（如 mvn test）。';
        execPolicyMessageIsError = true;
        if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
        return;
      }
      const decision = normalizeExecPolicyDecision(execPolicyDraft.decision);
      const normalizedPrefix = prefix.join(' ');
      const isDuplicate = currentRules.some(
        (r) =>
          normalizeExecPolicyDecision(r.decision) === decision &&
          (Array.isArray(r.prefix) ? r.prefix.join(' ') : String(r.prefix || '').trim()) === normalizedPrefix
      );
      if (isDuplicate) {
        execPolicyMessage = '该命令前缀与策略规则已存在，无需重复添加。';
        execPolicyMessageIsError = true;
        if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
        return;
      }
      const reason = execPolicyDraft.reason.trim();
      const newRule = reason ? { decision, prefix, reason } : { decision, prefix };
      const nextRules = [...currentRules, newRule];
      persistExecPolicyRules(
        nextRules,
        `已添加规则：${decision} ${normalizedPrefix}`,
        { clearDraft: true, refocusPrefix: true }
      );
    });

    policyForm.append(decisionSelect, prefixInput, reasonInput, addRuleBtn);
    execPolicySection.appendChild(policyForm);

    if (execPolicyMessage) {
      execPolicySection.appendChild(
        createEl('div', `exec-policy-feedback${execPolicyMessageIsError ? ' is-error' : ''}`, execPolicyMessage)
      );
    }

    policyWrap.appendChild(execPolicySection);
    settingsBody.appendChild(policyWrap);

    // Section 4: Optional Docker Sandbox & Dynamic Extensions
    const advSection = createEl('section', 'settings-section');
    advSection.appendChild(createEl('h4', 'settings-group-title', '容器沙箱与动态扩展'));
    const advCard = createEl('div', 'settings-card');

    const dockerRow = createEl('div', 'settings-row');
    const dockerInfo = createEl('div', 'settings-row-info');
    dockerInfo.append(
      createEl('div', 'settings-row-label', 'Docker 命令沙箱（实验性）'),
      createEl('div', 'settings-row-desc', '开启后 run_command 将在 --network=none --cap-drop=ALL 的隔离容器内执行（需本机运行 Docker）。')
    );
    const dockerControl = createEl('div', 'settings-row-control');
    const dockerEnabled = Boolean(runtimeSettings.dockerSandbox?.enabled);
    const dockerToggle = createEl('button', `settings-btn${dockerEnabled ? ' is-active' : ''}`, dockerEnabled ? '已开启' : '未开启');
    dockerToggle.type = 'button';
    dockerToggle.disabled = runtimeBusy;
    dockerToggle.addEventListener('click', async () => {
      runtimeDataSeq += 1;
      runtimeBusy = true;
      try {
        const nextDocker = {
          ...normalizeDockerSandbox(runtimeSettings.dockerSandbox),
          enabled: !dockerEnabled,
        };
        const res = await saveRuntimeSettings({
          dockerSandbox: nextDocker,
        });
        syncRuntimeDraft(res || {
          ...runtimeSettings,
          dockerSandbox: nextDocker,
        });
        showToast(!dockerEnabled ? '已启用 Docker 命令沙箱' : '已关闭 Docker 命令沙箱', 'success', 1800);
      } catch (err) {
        showToast(`更新 Docker 沙箱设置失败：${err?.message || '未知错误'}`, 'error');
      } finally {
        runtimeBusy = false;
        if (getState('settingsOpen') && activeSettingsTab === 'runtime') renderSettings();
      }
    });
    dockerControl.appendChild(dockerToggle);
    dockerRow.append(dockerInfo, dockerControl);
    advCard.appendChild(dockerRow);

    const extListHost = createEl('div', 'settings-row');
    const extInfo = createEl('div', 'settings-row-info');
    extInfo.append(
      createEl('div', 'settings-row-label', '动态扩展模块 (extensions/*.js)'),
      createEl('div', 'settings-row-desc', '自动发现并热启停项目扩展钩子（无需重启服务）。')
    );
    const extControl = createEl('div', 'settings-row-control');
    extControl.style.flexWrap = 'wrap';
    extControl.style.gap = '6px';
    extControl.textContent = '加载中…';
    listExtensions().then((res) => {
      extControl.textContent = '';
      const list = Array.isArray(res?.extensions) ? res.extensions : [];
      if (!list.length) {
        extControl.appendChild(createEl('span', 'settings-row-desc', '未发现扩展文件'));
        return;
      }
      for (const ext of list) {
        const btn = createEl('button', `settings-btn${ext.enabled ? ' is-active' : ''}`, `${ext.id} · ${ext.enabled ? '开' : '关'}`);
        btn.type = 'button';
        btn.title = ext.description || ext.id;
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            const toggled = await toggleExtension(ext.id, !ext.enabled);
            ext.enabled = Boolean(toggled?.extension?.enabled);
            btn.className = `settings-btn${ext.enabled ? ' is-active' : ''}`;
            btn.textContent = `${ext.id} · ${ext.enabled ? '开' : '关'}`;
            showToast(`扩展 ${ext.id} 已${ext.enabled ? '启用' : '停用'}`, 'success', 1600);
          } catch (err) {
            showToast(`切换扩展失败：${err?.message || '未知错误'}`, 'error');
          } finally {
            btn.disabled = false;
          }
        });
        extControl.appendChild(btn);
      }
    }).catch(() => {
      extControl.textContent = '加载失败';
    });
    extListHost.append(extInfo, extControl);
    advCard.appendChild(extListHost);

    advSection.appendChild(advCard);
    settingsBody.appendChild(advSection);
  }

  function renderShortcutsTab() {
    if (!settingsBody) return;
    const kbSection = createEl('section', 'settings-section');
    const card = createEl('div', 'settings-card settings-shortcuts-card');
    const table = createEl('table', 'shortcuts-table');
    const tbody = document.createElement('tbody');
    for (const sc of SHORTCUTS) {
      const tr = document.createElement('tr');
      const tdDesc = createEl('td', '', sc.desc);
      const tdKey = createEl('td');
      tdKey.appendChild(createEl('kbd', '', sc.keys));
      tr.append(tdDesc, tdKey);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    card.appendChild(table);
    kbSection.appendChild(card);
    settingsBody.appendChild(kbSection);
  }

  function renderSettings({ forceRemount = false } = {}) {
    if (!settingsBody) return;
    if (settingsNav && navButtons.size === 0) {
      renderSettingsNav();
    } else {
      syncSettingsNavActive();
      updateSettingsNavIndicators();
      updateSettingsSidebarFooter();
    }

    const tabMeta = SETTINGS_TAB_MAP.get(activeSettingsTab) || SETTINGS_TAB_MAP.get('general');
    if (tabMeta?.mounted) {
      if (!forceRemount && mountedSettingsTabId === activeSettingsTab && mountedSettingsPanel) {
        return;
      }
      unmountSettingsPanel();
      settingsBody.textContent = '';
      settingsBody.scrollTop = 0;
      const mountFn = settingsPanels && typeof settingsPanels[activeSettingsTab] === 'function'
        ? settingsPanels[activeSettingsTab]
        : null;
      if (!mountFn) {
        settingsBody.appendChild(createEl('div', 'agent-modal-empty', '此设置面板暂不可用'));
        return;
      }
      const tabId = activeSettingsTab;
      const mountSeq = panelMountSeq;
      const isActive = () =>
        Boolean(getState('settingsOpen')) &&
        activeSettingsTab === tabId &&
        panelMountSeq === mountSeq;
      mountedSettingsTabId = tabId;
      mountedSettingsPanel = mountFn(settingsBody, { isActive }) || { destroy() {} };
      return;
    }

    const prevScrollTop = forceRemount ? 0 : settingsBody.scrollTop;
    unmountSettingsPanel();
    settingsBody.textContent = '';

    if (activeSettingsTab === 'general') {
      renderGeneralTab();
    } else if (activeSettingsTab === 'runtime') {
      renderRuntimeTab();
    } else if (activeSettingsTab === 'updates') {
      settingsBody.appendChild(buildUpdaterSection());
    } else if (activeSettingsTab === 'shortcuts') {
      renderShortcutsTab();
    } else {
      renderGeneralTab();
    }

    settingsBody.scrollTop = prevScrollTop;
  }

  function selectSettingsTab(tabId, { forceRemount = false } = {}) {
    const nextTab = normalizeSettingsTab(tabId);
    const changed = nextTab !== activeSettingsTab;
    activeSettingsTab = nextTab;
    if (!getState('settingsOpen')) {
      syncSettingsNavActive();
      return;
    }
    if (!changed && !forceRemount) {
      return;
    }
    if (changed && settingsBody) {
      settingsBody.scrollTop = 0;
    }
    renderSettings({ forceRemount: forceRemount || changed });
    if (nextTab === 'updates') {
      refreshUpdaterState();
    } else if (nextTab === 'runtime') {
      refreshRuntimeTabData();
    }
  }

  async function refreshHealth() {
    if (settingsLoading) return;
    settingsLoading = true;
    settingsError = '';
    const runtimeReqSeq = ++runtimeDataSeq;
    const modelsReqSeq = ++modelProfilesSeq;
    if (getState('settingsOpen') && activeSettingsTab === 'general') renderSettings();
    try {
      const [healthRes, permRes, mcpRes, cdpRes, runtimeRes, modelsRes] = await Promise.allSettled([
        getHealth(),
        getPermissions(),
        listMcpServers(),
        getCdpStatus(),
        getRuntimeSettings(),
        getModels(),
      ]);
      const nextPatch = {};
      if (healthRes.status === 'fulfilled' && healthRes.value && typeof healthRes.value === 'object') {
        const data = healthRes.value;
        nextPatch.health = data;
        nextPatch.tools = Array.isArray(data.tools) ? data.tools : getState('tools');
        nextPatch.enabledPacks = data.enabledPacks ?? getState('enabledPacks');
      } else if (healthRes.status === 'rejected') {
        settingsError = `无法获取运行状态: ${healthRes.reason?.message || '网络错误'}`;
      }
      if (permRes.status === 'fulfilled' && permRes.value?.mode) {
        nextPatch.permissionMode = permRes.value.mode;
      }
      if (mcpRes.status === 'fulfilled' && Array.isArray(mcpRes.value?.servers)) {
        nextPatch.mcpServers = mcpRes.value.servers;
      }
      if (cdpRes.status === 'fulfilled' && cdpRes.value && typeof cdpRes.value === 'object') {
        nextPatch.cdpStatus = normalizeCdpStatus(cdpRes.value);
      }
      if (
        runtimeReqSeq === runtimeDataSeq &&
        runtimeRes.status === 'fulfilled' &&
        runtimeRes.value &&
        typeof runtimeRes.value === 'object'
      ) {
        syncRuntimeDraft(runtimeRes.value);
      }
      if (modelsReqSeq === modelProfilesSeq) {
        if (modelsRes.status === 'fulfilled' && modelsRes.value && typeof modelsRes.value === 'object') {
          applyModelProfiles(modelsRes.value.profiles);
        } else if (!modelProfilesLoaded) {
          modelProfiles = [];
          modelProfilesLoaded = true;
        }
      }
      if (Object.keys(nextPatch).length > 0) {
        setState(nextPatch);
      }
    } catch (error) {
      settingsError = `无法获取运行状态: ${error?.message || '网络错误'}`;
    } finally {
      settingsLoading = false;
      if (getState('settingsOpen')) {
        updateSettingsNavIndicators();
        updateSettingsSidebarFooter();
        if (activeSettingsTab === 'general' || activeSettingsTab === 'runtime') {
          const activeEl = document.activeElement;
          const editingInRuntime =
            activeSettingsTab === 'runtime' &&
            activeEl &&
            settingsBody?.contains(activeEl) &&
            /^(INPUT|SELECT|TEXTAREA)$/.test(activeEl.tagName);
          if (!editingInRuntime) {
            renderSettings();
          }
        }
      }
    }
  }

  function openSettings(options = {}) {
    const requestedRaw = typeof options === 'string' ? options : options?.tab;
    const targetTab = normalizeSettingsTab(requestedRaw);

    onBeforeOpenSettings?.();
    if (getState('paletteOpen')) closePalette({ restoreFocus: false });

    const alreadyOpen = Boolean(getState('settingsOpen')) && Boolean(settingsOverlay && !settingsOverlay.hidden);
    if (alreadyOpen) {
      resetSettingsNavFilter();
      if (targetTab !== activeSettingsTab) {
        selectSettingsTab(targetTab);
      } else if (targetTab === 'runtime') {
        refreshRuntimeTabData();
      }
      return;
    }

    previousFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    activeSettingsTab = targetTab;
    setState({ settingsOpen: true });
    if (settingsOverlay) settingsOverlay.hidden = false;
    if (settingsNav && navButtons.size === 0) {
      renderSettingsNav();
    }
    resetSettingsNavFilter();
    renderSettings({ forceRemount: true });
    refreshHealth();
    refreshUpdaterState();
    requestAnimationFrame(() => {
      const activeNavBtn = navButtons.get(activeSettingsTab);
      if (activeNavBtn && typeof activeNavBtn.focus === 'function') {
        activeNavBtn.focus();
      } else {
        closeSettingsBtn?.focus();
      }
    });
  }

  function closeSettings() {
    const wasOpen = Boolean(getState('settingsOpen')) || Boolean(settingsOverlay && !settingsOverlay.hidden);
    updaterTokenVisible = false;
    unmountSettingsPanel();
    resetSettingsNavFilter();
    if (!wasOpen) return;
    setState({ settingsOpen: false });
    if (settingsOverlay) settingsOverlay.hidden = true;
    if (previousFocusEl && typeof previousFocusEl.focus === 'function') {
      previousFocusEl.focus();
    }
    previousFocusEl = null;
  }

  // --- Event wiring ---

  openPaletteBtn?.addEventListener('click', () => openPalette());
  openSettingsBtn?.addEventListener('click', () => openSettings());
  closeSettingsBtn?.addEventListener('click', () => closeSettings());

  settingsSearchInput?.addEventListener('input', () => {
    settingsNavQuery = settingsSearchInput.value;
    applySettingsNavFilter();
  });

  settingsSearchInput?.addEventListener('focus', syncSettingsSearchKbd);
  settingsSearchInput?.addEventListener('blur', syncSettingsSearchKbd);

  settingsSearchInput?.addEventListener('keydown', (event) => {
    if (event.isComposing) return;

    if (event.key === 'Escape') {
      if (settingsSearchInput.value) {
        event.preventDefault();
        event.stopPropagation();
        resetSettingsNavFilter();
      }
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      const firstVisibleId = getVisibleSettingsTabIds()[0];
      if (firstVisibleId) {
        selectSettingsTab(firstVisibleId);
        navButtons.get(firstVisibleId)?.focus();
      }
      return;
    }

    if (event.key === 'ArrowDown') {
      const firstVisibleId = getVisibleSettingsTabIds()[0];
      if (firstVisibleId) {
        event.preventDefault();
        navButtons.get(firstVisibleId)?.focus();
      }
    }
  });

  settingsSearchClear?.addEventListener('click', () => {
    resetSettingsNavFilter();
    settingsSearchInput?.focus();
  });

  paletteOverlay?.addEventListener('click', (event) => {
    if (event.target === paletteOverlay) closePalette();
  });

  settingsOverlay?.addEventListener('click', (event) => {
    if (event.target === settingsOverlay) closeSettings();
  });

  paletteInput?.addEventListener('input', () => {
    selectedIndex = 0;
    const val = paletteInput.value || '';
    if (val.trimStart().startsWith('@')) {
      fetchPaletteSymbols(val.trimStart().slice(1).trim());
    }
    renderPaletteList();
  });

  paletteInput?.addEventListener('keydown', (event) => {
    if (event.isComposing) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (visibleItems.length > 0) {
        selectedIndex = (selectedIndex + 1) % visibleItems.length;
        updateSelectionDom();
      }
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (visibleItems.length > 0) {
        selectedIndex = (selectedIndex - 1 + visibleItems.length) % visibleItems.length;
        updateSelectionDom();
      }
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      if (visibleItems.length > 0) {
        runSelected(selectedIndex);
      }
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      closePalette();
    }
  });

  // Escape closing & focus trap when focus is inside the settings modal or palette overlay.
  paletteOverlay?.addEventListener('keydown', (event) => {
    if (event.key === 'Tab' && !event.isComposing) {
      trapFocusInContainer(paletteDialog, event);
      return;
    }
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      closePalette();
    }
  });

  settingsOverlay?.addEventListener('keydown', (event) => {
    if (event.key === 'Tab' && !event.isComposing) {
      trapFocusInContainer(settingsDialog, event);
      return;
    }
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      closeSettings();
      return;
    }
    if (
      event.key === '/' &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.isComposing &&
      settingsSearchInput &&
      settingsSearchInput.offsetParent !== null
    ) {
      const target = event.target;
      const isEditable =
        target instanceof HTMLElement &&
        (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
      if (!isEditable) {
        event.preventDefault();
        settingsSearchInput.focus();
        settingsSearchInput.select?.();
      }
    }
  });

  // Keep UI synchronized if external code toggles state directly.
  subscribe('health', (health) => {
    const nextRoot = health?.workspaceRoot || '';
    if (nextRoot !== lastWorkspaceRoot) {
      lastWorkspaceRoot = nextRoot;
      cachedFiles = [];
      filesFetchedAt = 0;
      filesSeq += 1;
      filesLoading = false;
    }
    if (getState('settingsOpen')) {
      updateSettingsSidebarFooter();
      if (activeSettingsTab === 'general') renderSettings();
    }
  });

  subscribe('theme', () => {
    if (getState('settingsOpen') && activeSettingsTab === 'general') {
      renderSettings();
    }
  });

  subscribe(['permissionMode', 'workMode', 'sessionMode'], () => {
    if (getState('settingsOpen') && activeSettingsTab === 'runtime') {
      renderSettings();
    }
  });

  subscribe(['mcpServers', 'cdpStatus'], () => {
    if (getState('settingsOpen')) {
      updateSettingsNavIndicators();
      if (activeSettingsTab === 'general') renderSettings();
    }
  });

  subscribe('paletteOpen', (isOpen) => {
    if (paletteOverlay) paletteOverlay.hidden = !isOpen;
  });

  subscribe('settingsOpen', (isOpen) => {
    if (settingsOverlay) settingsOverlay.hidden = !isOpen;
    if (!isOpen) {
      updaterTokenVisible = false;
      unmountSettingsPanel();
      resetSettingsNavFilter();
    }
  });

  renderSettingsNav();

  return { openPalette, closePalette, togglePalette, openSettings, closeSettings, selectSettingsTab };
}
