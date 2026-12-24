// Layer 3 (runtime): LLM-driven structured context compaction with deterministic fallback.
import { estimateTokens, isSubstantiveUserMessage } from '../core/context.js';

const MAX_EXTRACTIVE_CHARS = 3200;
const MAX_GOAL_CHARS = 600;
const MAX_COMPACTION_INPUT_CHARS = 24000;
const MAX_PREVIOUS_SUMMARY_INPUT_CHARS = 3500;
const MAX_LLM_SUMMARY_CHARS = 4000;
const DEFAULT_TIMEOUT_MS = 45000;
const MISSING_KEY_NOTICE_MARKERS = ['尚未配置 API Key', '未配置 OPENAI_API_KEY'];

const HEADING_GOALS = '## 目标';
const HEADING_DONE = '## 已完成与改动文件';
const HEADING_DECISIONS = '## 关键决策与约束';
const HEADING_NEXT = '## 待解决 / 下一步';

const SECTION_HEADINGS = [
  HEADING_GOALS,
  HEADING_DONE,
  HEADING_DECISIONS,
  HEADING_NEXT
];

const COMPACTION_SYSTEM_PROMPT = [
  '你是对话上下文压缩器。请将提供的历史对话与工具记录压缩为一份高信息密度、可直接用于续接工作的结构化摘要。',
  '严格使用以下四个 Markdown 二级标题，不要添加多余开场白或结束语：',
  HEADING_GOALS,
  HEADING_DONE,
  HEADING_DECISIONS,
  HEADING_NEXT,
  '要求：在 `## 目标` 下务必原文保留用户最早且最核心的实质性任务目标（最多约 600 字符），不要因后续大量工具调用或“继续/ok”等简短追问而丢失；同时保留具体文件路径、关键符号名、命令、报错信息、已确认约束与未完成事项；删除寒暄、重复输出和无关日志；控制在简洁要点内。'
].join('\n');

const PATH_ARG_KEYS = [
  'path',
  'filePath',
  'file_path',
  'file',
  'filename',
  'target',
  'targetPath',
  'target_path',
  'source',
  'src',
  'dest',
  'destination',
  'oldPath',
  'newPath',
  'dir',
  'directory'
];

const DECISION_PATTERN = /(决定|约束|必须|不要|禁止|保留|兼容|约定|默认|阈值|采用|切换|回退|方案|decide|decision|constraint|must\b|should not|do not|never\b|keep\b|compat|convention|fallback|require)/i;

/**
 * 判断消息是否为工具结果消息（兼容 canonical `toolResult` 和旧格式 `tool`）。
 * @param {any} msg
 * @returns {boolean}
 */
function isToolResult(msg) {
  return msg?.role === 'toolResult' || msg?.role === 'tool';
}

/**
 * 将消息 content 安全转为文本（忽略大段 base64 图片数据，避免污染摘要与输入）。
 * @param {any} content
 * @returns {string}
 */
function contentToSafeText(content) {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (part.type === 'image_url') return '[image]';
          if (typeof part.text === 'string') return part.text;
          try {
            return JSON.stringify(part);
          } catch {
            return '[object]';
          }
        }
        return String(part ?? '');
      })
      .join('\n');
  }
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

/**
 * 单行压缩空白并截断到指定长度。
 * @param {any} value
 * @param {number} maxLen
 * @returns {string}
 */
function singleLineTruncate(value, maxLen = 140) {
  const normalized = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/**
 * 多行截断，长输出优先保留头部与尾部以保留关键报错或结论。
 * @param {string} text
 * @param {number} maxLen
 * @param {boolean} [keepTail]
 * @returns {string}
 */
function truncateBlock(text, maxLen, keepTail = true) {
  const normalized = String(text ?? '').trim();
  if (normalized.length <= maxLen) return normalized;
  if (maxLen <= 32) return `${normalized.slice(0, Math.max(0, maxLen - 1))}…`;
  if (!keepTail) {
    return `${normalized.slice(0, maxLen - 1).trimEnd()}…`;
  }
  const headLen = Math.floor(maxLen * 0.68);
  const tailLen = Math.max(0, maxLen - headLen - 28);
  const omitted = normalized.length - headLen - tailLen;
  return `${normalized.slice(0, headLen).trimEnd()}\n... [已省略 ${omitted} 字符] ...\n${normalized.slice(normalized.length - tailLen).trimStart()}`;
}

/**
 * 规范化读取助手消息中的 toolCalls（兼容 `toolCalls` 与 OpenAI `tool_calls`）。
 * @param {any} msg
 * @returns {Array<{ id: string, name: string, arguments: any }>}
 */
function getNormalizedToolCalls(msg) {
  if (msg?.role !== 'assistant') return [];
  const raw = Array.isArray(msg.toolCalls)
    ? msg.toolCalls
    : (Array.isArray(msg.tool_calls) ? msg.tool_calls : []);
  return raw
    .filter((call) => call && typeof call === 'object')
    .map((call) => {
      const name = String(call.name ?? call.function?.name ?? 'tool');
      let args = call.arguments ?? call.function?.arguments ?? {};
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          // 保留原始字符串以便后续做 patch/文本提取
        }
      }
      return {
        id: String(call.id ?? ''),
        name,
        arguments: args
      };
    });
}

/**
 * 从工具参数或结果对象中提取文件路径。
 * @param {any} value
 * @param {Set<string>} out
 */
function collectPathsFromObject(value, out) {
  if (!value) return;
  if (typeof value === 'string') {
    const patchMatches = value.matchAll(/^\*{3}\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm);
    for (const match of patchMatches) {
      const candidate = match[1]?.trim();
      if (candidate) out.add(candidate);
    }
    return;
  }
  if (typeof value !== 'object') return;

  for (const key of PATH_ARG_KEYS) {
    const val = value[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed && trimmed.length <= 260) {
        out.add(trimmed);
      }
    }
  }
  for (const listKey of ['paths', 'files']) {
    if (Array.isArray(value[listKey])) {
      for (const item of value[listKey]) {
        if (typeof item === 'string') {
          const trimmed = item.trim();
          if (trimmed && trimmed.length <= 260) out.add(trimmed);
        }
      }
    }
  }
  if (typeof value.patch === 'string') {
    collectPathsFromObject(value.patch, out);
  }
}

/**
 * 安全序列化工具 schema 数组，用于 token 估算。
 * @param {any} tools
 * @returns {string}
 */
function serializeToolSchemas(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return '';
  try {
    const normalized = tools
      .filter((tool) => tool && typeof tool === 'object')
      .map((tool) => {
        if (tool.type === 'function' && tool.function) {
          return {
            type: 'function',
            function: {
              name: tool.function.name ?? '',
              description: tool.function.description ?? '',
              parameters: tool.function.parameters ?? {}
            }
          };
        }
        return {
          name: tool.name ?? '',
          description: tool.description ?? '',
          parameters: tool.parameters ?? {}
        };
      });
    return normalized.length > 0 ? JSON.stringify(normalized) : '';
  } catch {
    return '';
  }
}

/**
 * 估算完整请求提示词的 token 数（消息 + systemPrompt + tool schema 开销）。
 * @param {Object} [opts]
 * @param {Array<Record<string, any>>} [opts.messages]
 * @param {string} [opts.systemPrompt]
 * @param {Array<Record<string, any>>} [opts.tools]
 * @returns {number}
 */
export function estimatePromptTokens({ messages = [], systemPrompt = '', tools = [] } = {}) {
  let total = estimateTokens(Array.isArray(messages) ? messages : []);

  if (systemPrompt !== undefined && systemPrompt !== null) {
    const sysText = typeof systemPrompt === 'string' ? systemPrompt : contentToSafeText(systemPrompt);
    if (sysText.length > 0) {
      total += estimateTokens([{ role: 'system', content: sysText }]);
    }
  }

  const toolJson = serializeToolSchemas(tools);
  if (toolJson.length > 0) {
    total += estimateTokens([{ role: 'system', content: toolJson }]);
  }

  return total;
}

/**
 * 判断当前上下文是否需要自动压缩。
 * @param {Object} [opts]
 * @param {Array<Record<string, any>>} [opts.messages]
 * @param {string} [opts.systemPrompt]
 * @param {Array<Record<string, any>>} [opts.tools]
 * @param {number} [opts.contextWindowTokens]
 * @param {number} [opts.compactThreshold]
 * @param {number} [opts.compactRatio]
 * @param {number} [opts.maxMessages]
 * @returns {{ needed: boolean, reason: 'tokens' | 'messages' | null, estimatedTokens: number, tokenThreshold: number, messageCount: number }}
 */
export function shouldAutoCompact({
  messages = [],
  systemPrompt = '',
  tools = [],
  contextWindowTokens = 128000,
  compactThreshold = 0,
  compactRatio = 0.78,
  maxMessages = 60
} = {}) {
  const msgList = Array.isArray(messages) ? messages : [];
  const messageCount = msgList.length;
  const ctxWindow = Math.max(1, Number(contextWindowTokens) || 128000);
  const rawThreshold = Number(compactThreshold) || 0;
  const rawRatio = Number(compactRatio);
  const ratio = Number.isFinite(rawRatio) && rawRatio > 0 ? Math.min(1, rawRatio) : 0.78;
  const tokenThreshold = rawThreshold > 0
    ? Math.min(Math.floor(rawThreshold), ctxWindow)
    : Math.floor(ctxWindow * ratio);
  const estimatedTokens = estimatePromptTokens({ messages: msgList, systemPrompt, tools });

  if (tokenThreshold > 0 && estimatedTokens >= tokenThreshold) {
    return {
      needed: true,
      reason: 'tokens',
      estimatedTokens,
      tokenThreshold,
      messageCount
    };
  }

  const maxMsgs = Number(maxMessages);
  if (Number.isFinite(maxMsgs) && maxMsgs > 0 && messageCount > maxMsgs) {
    return {
      needed: true,
      reason: 'messages',
      estimatedTokens,
      tokenThreshold,
      messageCount
    };
  }

  return {
    needed: false,
    reason: null,
    estimatedTokens,
    tokenThreshold,
    messageCount
  };
}

/**
 * 解析上一份结构化摘要（若含四个标准标题则按节归类，否则归入 goals）。
 * @param {string} raw
 * @returns {{ goals: string[], done: string[], decisions: string[], next: string[] }}
 */
function parseStructuredSummary(raw) {
  /** @type {{ goals: string[], done: string[], decisions: string[], next: string[] }} */
  const parsed = { goals: [], done: [], decisions: [], next: [] };
  const text = String(raw ?? '').trim();
  if (!text) return parsed;

  const lines = text.split(/\r?\n/);
  /** @type {'goals' | 'done' | 'decisions' | 'next' | null} */
  let current = null;
  let matchedAnyHeading = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^##\s*目标/.test(line)) {
      current = 'goals';
      matchedAnyHeading = true;
      continue;
    }
    if (/^##\s*已完成/.test(line)) {
      current = 'done';
      matchedAnyHeading = true;
      continue;
    }
    if (/^##\s*关键决策/.test(line)) {
      current = 'decisions';
      matchedAnyHeading = true;
      continue;
    }
    if (/^##\s*待解决/.test(line)) {
      current = 'next';
      matchedAnyHeading = true;
      continue;
    }
    if (current) {
      const isBullet = /^[-*]\s+/.test(line);
      const cleaned = line.replace(/^[-*]\s*/, '').trim();
      if (!cleaned || cleaned === '无') continue;
      if (current === 'goals' && !isBullet && parsed.goals.length > 0) {
        parsed.goals[parsed.goals.length - 1] += `\n${cleaned}`;
      } else {
        parsed[current].push(cleaned);
      }
    }
  }

  if (!matchedAnyHeading) {
    const fallbackLines = lines
      .map((l) => l.trim().replace(/^[-*]\s*/, ''))
      .filter(Boolean)
      .slice(0, 6);
    for (const line of fallbackLines) {
      parsed.goals.push(singleLineTruncate(line, 180));
    }
  }

  return parsed;
}

/**
 * 按去重规则与字符预算格式化一个 Markdown 小节。
 * @param {string} heading
 * @param {string[]} items
 * @param {number} maxItems
 * @param {number} maxChars
 * @param {boolean} [keepEnd]
 * @returns {string}
 */
function formatSection(heading, items, maxItems, maxChars, keepEnd = true) {
  const unique = [];
  const seen = new Set();
  for (const item of items) {
    const clean = String(item ?? '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(clean);
  }
  const selected = keepEnd ? unique.slice(-maxItems) : unique.slice(0, maxItems);
  if (selected.length === 0) {
    return `${heading}\n- 无`;
  }

  const lines = [heading];
  let used = heading.length;
  for (const item of selected) {
    const bullet = `- ${singleLineTruncate(item, 220)}`;
    if (used + 1 + bullet.length > maxChars && lines.length > 1) {
      break;
    }
    lines.push(bullet);
    used += 1 + bullet.length;
  }
  return lines.join('\n');
}

/**
 * 保留用户目标原文（不压缩换行），仅在超出上限时截断。
 * @param {any} value
 * @param {number} [maxLen]
 * @returns {string}
 */
function truncateGoalVerbatim(value, maxLen = MAX_GOAL_CHARS) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/**
 * 格式化 `## 目标` 小节，始终原文保留最早一条实质性目标（最多 MAX_GOAL_CHARS 字符），
 * 再补充最近的其他需求要点。
 * @param {string[]} items
 * @param {number} maxItems
 * @param {number} maxChars
 * @returns {string}
 */
function formatGoalsSection(items, maxItems, maxChars) {
  const unique = [];
  const seen = new Set();
  for (const item of items) {
    const clean = String(item ?? '').trim();
    if (!clean || clean === '无') continue;
    const key = clean.replace(/\s+/g, ' ').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(clean);
  }
  if (unique.length === 0) {
    return `${HEADING_GOALS}\n- 无`;
  }

  const primaryGoal = truncateGoalVerbatim(unique[0], MAX_GOAL_CHARS);
  const tailLimit = Math.max(0, maxItems - 1);
  const tailItems = tailLimit > 0 ? unique.slice(1).slice(-tailLimit) : [];
  const lines = [HEADING_GOALS, `- ${primaryGoal}`];
  let used = HEADING_GOALS.length + 3 + primaryGoal.length;

  for (const item of tailItems) {
    const bullet = `- ${singleLineTruncate(item, 220)}`;
    if (used + 1 + bullet.length > maxChars) {
      break;
    }
    lines.push(bullet);
    used += 1 + bullet.length;
  }
  return lines.join('\n');
}

/**
 * 确定性抽取式摘要回退实现（有界约 3200 字符，可合并 previousSummary）。
 * @param {Array<Record<string, any>>} droppedMessages
 * @param {string} [previousSummary]
 * @returns {string}
 */
export function buildExtractiveSummary(droppedMessages, previousSummary = '') {
  const msgs = Array.isArray(droppedMessages) ? droppedMessages.filter((m) => m && typeof m === 'object') : [];
  const prevText = String(previousSummary ?? '').trim();

  if (msgs.length === 0) {
    if (!prevText) return '';
    return prevText.length > MAX_EXTRACTIVE_CHARS
      ? `${prevText.slice(0, MAX_EXTRACTIVE_CHARS - 1).trimEnd()}…`
      : prevText;
  }

  const prior = parseStructuredSummary(prevText);
  /** @type {string[]} */
  const goals = [];
  /** @type {string[]} */
  const done = [...prior.done];
  /** @type {string[]} */
  const decisions = [...prior.decisions];
  /** @type {string[]} */
  const next = [...prior.next];

  /** @type {Map<string, number>} */
  const toolCounts = new Map();
  /** @type {Map<string, string>} */
  const callIdToTool = new Map();
  /** @type {Set<string>} */
  const touchedFiles = new Set();
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const userRequests = [];
  /** @type {string[]} */
  const substantiveUserRequests = [];
  let earliestRawUser = '';
  let earliestSubstantiveUser = '';
  /** @type {string[]} */
  const assistantHighlights = [];

  let userCount = 0;
  let assistantCount = 0;
  let toolResultCount = 0;
  let toolErrorCount = 0;

  for (const msg of msgs) {
    if (msg.role === 'compactionSummary') {
      const embedded = String(msg.summary ?? '').trim();
      if (embedded && embedded !== prevText) {
        const parsedEmbedded = parseStructuredSummary(embedded);
        goals.push(...parsedEmbedded.goals);
        done.push(...parsedEmbedded.done);
        decisions.push(...parsedEmbedded.decisions);
        next.push(...parsedEmbedded.next);
      }
      continue;
    }

    if (msg.role === 'user') {
      userCount += 1;
      const rawText = contentToSafeText(msg.content).trim();
      if (rawText) {
        if (!earliestRawUser) {
          earliestRawUser = truncateGoalVerbatim(rawText, MAX_GOAL_CHARS);
        }
        const single = singleLineTruncate(rawText, 180);
        if (single) userRequests.push(single);
        if (isSubstantiveUserMessage(msg)) {
          if (!earliestSubstantiveUser) {
            earliestSubstantiveUser = truncateGoalVerbatim(rawText, MAX_GOAL_CHARS);
          }
          if (single) substantiveUserRequests.push(single);
        }
      }
      if (Array.isArray(msg.attachments)) {
        for (const att of msg.attachments) {
          const ref = att?.path || att?.name;
          if (typeof ref === 'string' && ref.trim()) touchedFiles.add(ref.trim());
        }
      }
      continue;
    }

    if (msg.role === 'assistant') {
      assistantCount += 1;
      const calls = getNormalizedToolCalls(msg);
      for (const call of calls) {
        if (call.id) callIdToTool.set(call.id, call.name);
        toolCounts.set(call.name, (toolCounts.get(call.name) || 0) + 1);
        collectPathsFromObject(call.arguments, touchedFiles);
      }
      if (msg.stopReason === 'error' || msg.errorMessage) {
        const errText = singleLineTruncate(msg.errorMessage || contentToSafeText(msg.content) || 'assistant error', 180);
        errors.push(`assistant 错误: ${errText}`);
      }
      const text = contentToSafeText(msg.content).trim();
      if (text) {
        const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        let capturedDecision = false;
        for (const line of lines) {
          if (DECISION_PATTERN.test(line)) {
            decisions.push(singleLineTruncate(line.replace(/^[-*]\s*/, ''), 180));
            capturedDecision = true;
          }
        }
        if (!capturedDecision) {
          assistantHighlights.push(singleLineTruncate(text, 160));
        }
      }
      continue;
    }

    if (isToolResult(msg)) {
      toolResultCount += 1;
      const callId = String(msg.toolCallId ?? msg.tool_call_id ?? '');
      const toolName = String(msg.toolName ?? msg.name ?? callIdToTool.get(callId) ?? 'tool');
      if (msg.details && typeof msg.details === 'object') {
        collectPathsFromObject(msg.details, touchedFiles);
      }
      if (msg.isError) {
        toolErrorCount += 1;
        const errSnippet = singleLineTruncate(contentToSafeText(msg.content), 180) || 'unknown error';
        errors.push(`${toolName} 失败: ${errSnippet}`);
      }
      continue;
    }
  }

  const priorSubstantiveGoal = prior.goals.find((g) => isSubstantiveUserMessage({ role: 'user', content: g }));
  const earliestMsgGoal = earliestSubstantiveUser || earliestRawUser;
  const orderedGoals = [];
  if (priorSubstantiveGoal) {
    orderedGoals.push(priorSubstantiveGoal);
  }
  if (earliestMsgGoal) {
    orderedGoals.push(earliestMsgGoal);
  }
  orderedGoals.push(...prior.goals, ...goals);
  const recentGoalPool = substantiveUserRequests.length > 0 ? substantiveUserRequests : userRequests;
  orderedGoals.push(...recentGoalPool.slice(-4));

  const countParts = [`压缩了 ${msgs.length} 条历史消息（用户 ${userCount}，助手 ${assistantCount}，工具结果 ${toolResultCount}${toolErrorCount ? `，错误 ${toolErrorCount}` : ''}）`];
  done.unshift(countParts[0]);

  if (toolCounts.size > 0) {
    const toolSummary = Array.from(toolCounts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 12)
      .map(([name, count]) => `${name}×${count}`)
      .join(', ');
    done.push(`调用工具: ${toolSummary}`);
  }

  if (touchedFiles.size > 0) {
    const files = Array.from(touchedFiles).slice(0, 16);
    const suffix = touchedFiles.size > files.length ? ` 等共 ${touchedFiles.size} 项` : '';
    done.push(`涉及文件: ${files.join(', ')}${suffix}`);
  }

  if (assistantHighlights.length > 0) {
    done.push(...assistantHighlights.slice(-3));
  }

  next.push(...errors.slice(-4));
  const latestFocusGoal = substantiveUserRequests[substantiveUserRequests.length - 1]
    || userRequests[userRequests.length - 1]
    || '';
  if (errors.length === 0 && latestFocusGoal && next.length === 0) {
    next.push(`继续关注最近需求: ${latestFocusGoal}`);
  }

  const sections = [
    formatGoalsSection(orderedGoals, 6, 1100),
    formatSection(HEADING_DONE, done, 8, 760, false),
    formatSection(HEADING_DECISIONS, decisions, 6, 540, true),
    formatSection(HEADING_NEXT, next, 6, 540, true)
  ];

  const summary = sections.join('\n\n');
  return summary.length > MAX_EXTRACTIVE_CHARS
    ? `${summary.slice(0, MAX_EXTRACTIVE_CHARS - 1).trimEnd()}…`
    : summary;
}

/**
 * 将单条消息格式化为适合压缩模型阅读的文本块。
 * @param {Record<string, any>} msg
 * @param {Map<string, string>} callIdToTool
 * @returns {string}
 */
function formatMessageForCompaction(msg, callIdToTool) {
  if (!msg || typeof msg !== 'object') return '';

  if (msg.role === 'user') {
    const body = truncateBlock(contentToSafeText(msg.content), 2000, true);
    const attNames = Array.isArray(msg.attachments)
      ? msg.attachments.map((a) => a?.name || a?.path).filter(Boolean)
      : [];
    const attSuffix = attNames.length > 0 ? `\n[Attachments: ${attNames.join(', ')}]` : '';
    return `[User]\n${body || '(empty)'}${attSuffix}`;
  }

  if (msg.role === 'assistant') {
    const parts = [];
    const body = truncateBlock(contentToSafeText(msg.content), 2000, true);
    if (body) parts.push(body);
    const calls = getNormalizedToolCalls(msg);
    for (const call of calls) {
      if (call.id) callIdToTool.set(call.id, call.name);
      let argText = '';
      try {
        argText = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {});
      } catch {
        argText = '{}';
      }
      parts.push(`[ToolCall ${call.name}] ${truncateBlock(argText, 300, false)}`);
    }
    if (msg.errorMessage) {
      parts.push(`[Error] ${singleLineTruncate(msg.errorMessage, 300)}`);
    }
    return `[Assistant]\n${parts.join('\n') || '(empty)'}`;
  }

  if (isToolResult(msg)) {
    const callId = String(msg.toolCallId ?? msg.tool_call_id ?? '');
    const toolName = String(msg.toolName ?? msg.name ?? callIdToTool.get(callId) ?? 'tool');
    const tag = msg.isError ? `${toolName} ERROR` : toolName;
    const body = truncateBlock(contentToSafeText(msg.content), 1200, true);
    return `[ToolResult ${tag}]\n${body || '(empty)'}`;
  }

  if (msg.role === 'compactionSummary') {
    const body = truncateBlock(String(msg.summary ?? ''), 2000, false);
    return `[PreviousSummary]\n${body}`;
  }

  if (msg.role === 'system') {
    const body = truncateBlock(contentToSafeText(msg.content), 800, false);
    return body ? `[System]\n${body}` : '';
  }

  if (msg.role === 'custom') {
    if (msg.displayOnly === true || msg.includeInLlm !== true) return '';
    const body = truncateBlock(contentToSafeText(msg.content), 800, true);
    return body ? `[Custom ${msg.customType || 'note'}]\n${body}` : '';
  }

  return '';
}

/**
 * Escape literal compaction delimiter closing tags inside untrusted message or summary text.
 * @param {string} text
 * @returns {string}
 */
function escapeCompactionTags(text) {
  return String(text ?? '').replace(
    /<\/(conversation_to_compact|previous_summary)(\s[^>]*)?>/gi,
    (match) => `&lt;${match.slice(1, -1)}&gt;`
  );
}

/**
 * 构建供压缩模型使用的输入文本（总长安全控制在 24k 字符以内）。
 * @param {Array<Record<string, any>>} droppedMessages
 * @param {string} [previousSummary]
 * @returns {string}
 */
export function buildCompactionPromptInput(droppedMessages, previousSummary = '') {
  const msgs = Array.isArray(droppedMessages) ? droppedMessages : [];
  const prevTrimmed = String(previousSummary ?? '').trim();
  const safePrev = prevTrimmed
    ? escapeCompactionTags(truncateBlock(prevTrimmed, MAX_PREVIOUS_SUMMARY_INPUT_CHARS, false))
    : '';
  const prevBlock = safePrev
    ? `<previous_summary>\n${safePrev}\n</previous_summary>\n\n`
    : '';

  const instructionFooter = [
    '',
    '请基于以上内容生成简洁的结构化续接摘要，必须包含以下四个标题：',
    HEADING_GOALS,
    HEADING_DONE,
    HEADING_DECISIONS,
    HEADING_NEXT
  ].join('\n');

  const openTag = '<conversation_to_compact>\n';
  const closeTag = '\n</conversation_to_compact>\n';
  const fixedOverhead = prevBlock.length + openTag.length + closeTag.length + instructionFooter.length;
  const transcriptBudget = Math.max(500, MAX_COMPACTION_INPUT_CHARS - fixedOverhead);

  /** @type {Map<string, string>} */
  const callIdToTool = new Map();
  const formattedBlocks = msgs
    .map((msg) => formatMessageForCompaction(msg, callIdToTool))
    .filter(Boolean)
    .map((block) => escapeCompactionTags(block));

  let transcript = formattedBlocks.join('\n\n');
  if (transcript.length > transcriptBudget) {
    // 优先保留最早目标（约 25%）与最近上下文（约 75%）。
    const headBudget = Math.floor(transcriptBudget * 0.25);
    const tailBudget = Math.floor(transcriptBudget * 0.72);
    const headParts = [];
    let headLen = 0;
    let headEndIdx = 0;

    for (let i = 0; i < formattedBlocks.length; i += 1) {
      const block = formattedBlocks[i];
      const nextLen = headLen + (headParts.length ? 2 : 0) + block.length;
      if (headParts.length > 0 && nextLen > headBudget) break;
      headParts.push(block.length > headBudget ? truncateBlock(block, headBudget, false) : block);
      headLen = headParts.join('\n\n').length;
      headEndIdx = i + 1;
      if (headLen >= headBudget) break;
    }

    const tailParts = [];
    let tailLen = 0;
    let tailStartIdx = formattedBlocks.length;

    for (let i = formattedBlocks.length - 1; i >= headEndIdx; i -= 1) {
      const block = formattedBlocks[i];
      const nextLen = tailLen + (tailParts.length ? 2 : 0) + block.length;
      if (tailParts.length > 0 && nextLen > tailBudget) break;
      tailParts.unshift(block.length > tailBudget ? truncateBlock(block, tailBudget, true) : block);
      tailLen = tailParts.join('\n\n').length;
      tailStartIdx = i;
      if (tailLen >= tailBudget) break;
    }

    const omittedCount = Math.max(0, tailStartIdx - headEndIdx);
    const marker = `\n\n... [已省略 ${omittedCount} 条中间消息以控制长度] ...\n\n`;
    transcript = `${headParts.join('\n\n')}${marker}${tailParts.join('\n\n')}`;
    if (transcript.length > transcriptBudget) {
      transcript = truncateBlock(transcript, transcriptBudget, true);
    }
  }

  const prompt = `${prevBlock}${openTag}${transcript || '(无可压缩消息)'}${closeTag}${instructionFooter}`;
  return prompt.length > MAX_COMPACTION_INPUT_CHARS
    ? prompt.slice(0, MAX_COMPACTION_INPUT_CHARS)
    : prompt;
}

/**
 * 调用 LLM 流式生成结构化上下文摘要；任何缺省、超时或报错均无痛回退到确定性抽取式摘要。
 * @param {Object} [opts]
 * @param {{ stream?: Function }} [opts.model]
 * @param {string} [opts.modelName]
 * @param {Array<Record<string, any>>} [opts.droppedMessages]
 * @param {string} [opts.previousSummary]
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ summary: string, source: 'llm' | 'extractive', warning?: string }>}
 */
export async function summarizeWithLlm({
  model,
  modelName,
  droppedMessages,
  previousSummary = '',
  signal,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  const msgs = Array.isArray(droppedMessages) ? droppedMessages : [];
  if (!model || typeof model.stream !== 'function' || msgs.length === 0) {
    return {
      summary: buildExtractiveSummary(msgs, previousSummary),
      source: 'extractive'
    };
  }

  if (signal?.aborted) {
    return {
      summary: buildExtractiveSummary(msgs, previousSummary),
      source: 'extractive',
      warning: 'Compaction aborted before LLM request; fell back to extractive summary.'
    };
  }

  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : DEFAULT_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  let hitCap = false;
  /** @type {AsyncIterator<any> | null} */
  let activeIterator = null;

  const onExternalAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    }
  };
  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    if (!controller.signal.aborted) {
      controller.abort(new DOMException(`Compaction timed out after ${effectiveTimeout}ms`, 'TimeoutError'));
    }
  }, effectiveTimeout);
  timer.unref?.();

  /** @type {(err: any) => void} */
  let rejectAbort = () => {};
  const abortPromise = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  abortPromise.catch(() => {});

  const onControllerAbort = () => {
    if (hitCap) return;
    const reason = timedOut
      ? new Error(`Compaction LLM call timed out after ${effectiveTimeout}ms`)
      : (controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error('Compaction LLM call aborted'));
    rejectAbort(reason);
  };
  controller.signal.addEventListener('abort', onControllerAbort, { once: true });

  const safeCloseIterator = (it) => {
    if (!it || typeof it.return !== 'function') return;
    try {
      Promise.resolve(it.return()).catch(() => {});
    } catch {
      // 忽略迭代器清理时的同步异常，避免掩盖回退结果。
    }
  };

  let collected = '';

  const collectStream = async () => {
    const promptInput = buildCompactionPromptInput(msgs, previousSummary);
    const streamOpts = {
      systemPrompt: COMPACTION_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: promptInput }],
      tools: [],
      reasoningEffort: 'off',
      signal: controller.signal,
      ...(modelName ? { model: modelName } : {})
    };
    const stream = model.stream(streamOpts);
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
      throw new Error('Model stream did not return an async iterable.');
    }
    const iterator = stream[Symbol.asyncIterator]();
    activeIterator = iterator;
    try {
      while (!controller.signal.aborted) {
        const { value: event, done } = await iterator.next();
        if (done) break;
        if (!event || typeof event !== 'object') continue;
        if (event.type === 'error') {
          throw new Error(event.error?.message || event.message || 'Compaction LLM stream emitted an error event.');
        }
        if (event.type === 'text_delta' && typeof event.delta === 'string') {
          collected += event.delta;
          if (collected.length >= MAX_LLM_SUMMARY_CHARS) {
            collected = collected.slice(0, MAX_LLM_SUMMARY_CHARS);
            hitCap = true;
            if (!controller.signal.aborted) {
              controller.abort(new DOMException('Summary cap reached', 'AbortError'));
            }
            break;
          }
        } else if (event.type === 'done' && !collected && typeof event.message?.content === 'string') {
          collected = event.message.content.slice(0, MAX_LLM_SUMMARY_CHARS);
        }
      }
    } catch (err) {
      if (hitCap) return;
      throw err;
    } finally {
      activeIterator = null;
      safeCloseIterator(iterator);
    }
  };

  try {
    const streamTask = collectStream();
    streamTask.catch(() => {});
    await Promise.race([streamTask, abortPromise]);

    const finalSummary = collected.trim().slice(0, MAX_LLM_SUMMARY_CHARS);
    if (!finalSummary) {
      return {
        summary: buildExtractiveSummary(msgs, previousSummary),
        source: 'extractive',
        warning: 'Model returned an empty compaction summary; fell back to extractive summary.'
      };
    }

    if (MISSING_KEY_NOTICE_MARKERS.some((marker) => finalSummary.includes(marker))) {
      return {
        summary: buildExtractiveSummary(msgs, previousSummary),
        source: 'extractive',
        warning: 'Model API key is not configured (OPENAI_API_KEY); fell back to extractive summary.'
      };
    }

    return {
      summary: finalSummary,
      source: 'llm'
    };
  } catch (err) {
    const detail = timedOut
      ? `Compaction LLM call timed out after ${effectiveTimeout}ms`
      : (err instanceof Error ? err.message : String(err));
    return {
      summary: buildExtractiveSummary(msgs, previousSummary),
      source: 'extractive',
      warning: `${detail}; fell back to extractive summary.`
    };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    controller.signal.removeEventListener('abort', onControllerAbort);
    if (activeIterator) {
      safeCloseIterator(activeIterator);
      activeIterator = null;
    }
  }
}
