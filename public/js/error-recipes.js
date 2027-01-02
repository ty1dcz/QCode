// Q — Runtime Error Recipe Classifier & XSS-Safe Recovery Card Builder (zero dependencies)

/**
 * @typedef {Object} ErrorRecoveryAction
 * @property {string} id
 * @property {string} label
 * @property {boolean} [primary]
 * @property {string} [port]
 */

/**
 * @typedef {Object} ErrorClassification
 * @property {string} id
 * @property {string} title
 * @property {'warn' | 'error'} severity
 * @property {string} cause
 * @property {ErrorRecoveryAction[]} actions
 * @property {string | null} [port]
 */

const AUTH_401_RE = /\b(?:401|403)\b|invalid api key|unauthorized|incorrect api key/i;
const RATE_LIMIT_429_RE = /\b429\b|rate limit|too many requests|quota/i;
const CONTEXT_OVERFLOW_RE =
  /context length|maximum context|too many tokens|token limit|prompt is too long/i;
const PORT_BUSY_RE = /EADDRINUSE|address already in use|端口.*占用/i;
const GIT_DIRTY_RE = /uncommitted|working tree.*clean|merge conflict|CONFLICT|有未提交改动/i;
const NETWORK_TIMEOUT_RE =
  /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|连接超时|terminated/i;

const PORT_EXTRACTORS = [
  /(?:端口|port)\s*[:：#]?\s*(\d{2,5})/i,
  /(?:127\.0\.0\.1|0\.0\.0\.0|localhost|\[::\]|::1?|\*):(\d{2,5})/i,
  /EADDRINUSE[^0-9\n]*:(\d{2,5})/i,
  /:(\d{2,5})\b/,
];

function extractMessageText(rawMessage) {
  if (rawMessage === null || rawMessage === undefined) return '';
  if (typeof rawMessage === 'string') return rawMessage.trim();
  if (typeof rawMessage === 'object' && typeof rawMessage.message === 'string') {
    return rawMessage.message.trim();
  }
  return String(rawMessage).trim();
}

function extractBusyPort(text) {
  for (const pattern of PORT_EXTRACTORS) {
    const match = pattern.exec(text);
    if (!match || !match[1]) continue;
    const num = Number(match[1]);
    if (Number.isInteger(num) && num >= 1 && num <= 65535) {
      return String(num);
    }
  }
  return null;
}

/**
 * Classify a runtime error message into a known recovery recipe.
 *
 * @param {string | Error | { message?: string } | null | undefined} rawMessage
 * @returns {ErrorClassification | null}
 */
export function classifyRuntimeError(rawMessage) {
  const text = extractMessageText(rawMessage);
  if (!text) return null;

  if (AUTH_401_RE.test(text)) {
    return {
      id: 'auth_401',
      title: '模型鉴权失败 (401/403)',
      severity: 'error',
      cause: 'API Key 无效、已过期，或当前端点无访问权限。',
      actions: [
        { id: 'open_model_config', label: '检查 API Key 与端点', primary: true },
        { id: 'open_doctor', label: '运行 /doctor' },
      ],
    };
  }

  if (RATE_LIMIT_429_RE.test(text)) {
    return {
      id: 'rate_limit_429',
      title: '触发速率或配额限制 (429)',
      severity: 'warn',
      cause: '请求过于频繁或当前模型额度已耗尽，可切换备用模型或稍后重试。',
      actions: [
        { id: 'open_model_config', label: '切换备用模型', primary: true },
        { id: 'retry_delayed', label: '3 秒后重试' },
      ],
    };
  }

  if (CONTEXT_OVERFLOW_RE.test(text)) {
    return {
      id: 'context_overflow',
      title: '上下文长度超出限制',
      severity: 'warn',
      cause: '当前会话历史或输入内容超过模型最大上下文窗口。',
      actions: [
        { id: 'compact_and_retry', label: '压缩上下文并重试', primary: true },
        { id: 'open_context_treemap', label: '打开上下文裁剪树图' },
      ],
    };
  }

  if (PORT_BUSY_RE.test(text)) {
    const port = extractBusyPort(text);
    const action = {
      id: 'ask_diagnose_port',
      label: '让 Q 排查占用进程',
      primary: true,
    };
    if (port) {
      action.port = port;
    }
    return {
      id: 'port_busy',
      title: port ? `端口 ${port} 已被占用` : '端口已被占用 (EADDRINUSE)',
      severity: 'error',
      cause: port
        ? `端口 ${port} 正在被其他进程占用，导致服务无法启动或监听。`
        : '目标端口正在被其他进程占用，导致服务无法启动或监听。',
      port,
      actions: [action],
    };
  }

  if (GIT_DIRTY_RE.test(text)) {
    return {
      id: 'git_dirty',
      title: 'Git 工作区存在未提交改动或冲突',
      severity: 'warn',
      cause: '当前仓库工作区不干净或存在合并冲突，部分 Git 操作已暂停。',
      actions: [
        { id: 'open_git', label: '查看 Git 变更', primary: true },
        { id: 'ask_resolve_git', label: '让 Q 协助处理冲突/暂存' },
      ],
    };
  }

  if (NETWORK_TIMEOUT_RE.test(text)) {
    return {
      id: 'network_timeout',
      title: '网络连接失败或请求超时',
      severity: 'error',
      cause: '无法连接到目标服务（连接被拒绝、DNS 解析失败、请求超时或连接中断）。',
      actions: [
        { id: 'open_model_config', label: '测试模型连接', primary: true },
        { id: 'retry_now', label: '立即重试' },
      ],
    };
  }

  return null;
}

/**
 * Build an XSS-safe DOM recovery card element for a classified runtime error.
 *
 * @param {string | Error | { message?: string } | null | undefined} rawMessage
 * @param {{ onAction?: (action: ErrorRecoveryAction, classification: ErrorClassification, event: MouseEvent) => void }} [options]
 * @returns {HTMLElement | null}
 */
export function buildErrorRecoveryCard(rawMessage, { onAction } = {}) {
  const classification = classifyRuntimeError(rawMessage);
  if (!classification) return null;

  const isWarn = classification.severity === 'warn';

  const cardEl = document.createElement('div');
  cardEl.className = `inline-agent-card recovery-card is-${isWarn ? 'warn' : 'error'}`;
  cardEl.dataset.recipeId = classification.id;
  cardEl.dataset.severity = classification.severity;
  if (classification.port) {
    cardEl.dataset.port = classification.port;
  }
  cardEl.setAttribute('role', 'region');
  cardEl.setAttribute('aria-label', classification.title);

  const head = document.createElement('div');
  head.className = 'inline-card-head';

  const titleGroup = document.createElement('div');
  titleGroup.className = 'inline-card-title-group';

  const badge = document.createElement('span');
  badge.className = `agent-status-pill ${isWarn ? 'is-warn' : 'is-err'}`;
  badge.textContent = isWarn ? '建议恢复' : '异常诊断';

  const titleEl = document.createElement('span');
  titleEl.className = 'recovery-card-title';
  titleEl.style.fontSize = '12.5px';
  titleEl.style.fontWeight = '600';
  titleEl.style.color = 'var(--text)';
  titleEl.style.overflowWrap = 'anywhere';
  titleEl.textContent = classification.title;

  titleGroup.append(badge, titleEl);
  head.appendChild(titleGroup);

  if (classification.port) {
    const portPill = document.createElement('span');
    portPill.className = 'agent-status-pill';
    portPill.style.fontFamily = 'var(--font-mono)';
    portPill.textContent = `:${classification.port}`;
    head.appendChild(portPill);
  }

  const causeEl = document.createElement('div');
  causeEl.className = 'recovery-card-cause';
  causeEl.style.padding = '8px 11px';
  causeEl.style.fontSize = '12px';
  causeEl.style.lineHeight = '1.48';
  causeEl.style.color = 'var(--text-secondary)';
  causeEl.style.overflowWrap = 'anywhere';
  causeEl.textContent = classification.cause;

  const actionsEl = document.createElement('div');
  actionsEl.className = 'plan-card-actions recovery-card-actions';

  for (const action of classification.actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `inline-card-btn${action.primary ? ' is-primary' : ''}`;
    btn.dataset.actionId = action.id;
    btn.textContent = action.label;
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (typeof onAction === 'function') {
        onAction(action, classification, event);
      }
    });
    actionsEl.appendChild(btn);
  }

  cardEl.append(head, causeEl, actionsEl);
  return cardEl;
}
