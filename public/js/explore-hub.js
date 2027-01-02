// Q — Explore Hub Popover Launcher & Topbar Mini Focus Pill
// Gives users 1-click access to all non-coding Creative, Learning, Focus, Voice & AI Studios.
// Strictly XSS-safe DOM construction (createElement / textContent only, zero innerHTML).

const HUB_SECTIONS = Object.freeze([
  {
    title: '知识与创意工坊',
    items: [
      { id: 'knowledge', icon: '📚', label: '第二大脑知识库', desc: '双链笔记、知识图谱与 SM-2 记忆抽认卡', shortcut: '/notes' },
      { id: 'mindmap', icon: '🗺️', label: '思维导图白板', desc: '交互式 SVG 导图，支持导出 SVG / PNG', shortcut: '/mindmap' },
      { id: 'voice', icon: '🎙️', label: '语音与播客模式', desc: '免提语音对话、外语口语陪练与长文朗读', shortcut: '/voice' },
    ],
  },
  {
    title: '专注与日常效率',
    items: [
      { id: 'life', icon: '🍅', label: '专注番茄与白噪音', desc: 'Web Audio 6 路动态白噪音、习惯热力图与灵感速记', shortcut: '/focus' },
      { id: 'toolbox', icon: '🧰', label: '生活效率百宝箱', desc: '智能记账预算、跨时区世界时钟、决策转盘与密码', shortcut: '/toolbox' },
      { id: 'atlas', icon: '🧠', label: 'Memory Atlas', desc: '长期记忆语义聚类、极性安全去重与备份', shortcut: '/atlas' },
    ],
  },
  {
    title: 'AI 智囊与对比实验',
    items: [
      { id: 'roundtable', icon: '🏛️', label: '圆桌智囊团', desc: '多角色多轮辩论、人生决策与创业点子拷问', shortcut: '/council' },
      { id: 'arena', icon: '⚔️', label: 'Live Chat Arena', desc: '双模型并发盲测竞技场与 Elo 排行榜', shortcut: '/arena' },
      { id: 'playbooks', icon: '🎬', label: '工作流 Playbooks', desc: '多步骤自动化编排与实时宏录制', shortcut: '/playbooks' },
      { id: 'prompts', icon: '✨', label: 'Prompt 与人设库', desc: '可复用参数化模板与多元角色人设', shortcut: '/prompts' },
      { id: 'cs-demo', icon: '🎮', label: 'CS2 Demo 工作室', desc: '2D 战术热力图、经济曲线与高光视频剪辑', shortcut: '/demo' },
    ],
  },
]);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function formatTimerClock(sec) {
  const safe = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Initialize the Topbar Explore Hub popover and Mini Focus Timer Pill.
 * @param {{
 *   triggerBtn?: HTMLElement | null,
 *   timerPillBtn?: HTMLElement | null,
 *   onBeforeOpen?: () => void,
 *   handlers?: Record<string, () => void>,
 * }} [options]
 */
export function initExploreHub({
  triggerBtn = null,
  timerPillBtn = null,
  onBeforeOpen,
  handlers = {},
} = {}) {
  let popoverEl = null;
  let openState = false;
  let cleanupListeners = null;

  function close({ restoreFocus = false } = {}) {
    if (!openState) return;
    openState = false;
    if (cleanupListeners) {
      cleanupListeners();
      cleanupListeners = null;
    }
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
    if (triggerBtn) {
      triggerBtn.classList.remove('is-active');
      triggerBtn.setAttribute('aria-expanded', 'false');
      if (restoreFocus && triggerBtn.isConnected) {
        try { triggerBtn.focus(); } catch {}
      }
    }
  }

  function positionPopover(pop) {
    if (!triggerBtn || !pop) return;
    const rect = triggerBtn.getBoundingClientRect();
    const popW = Math.min(420, window.innerWidth - 20);
    pop.style.width = `${popW}px`;
    const left = Math.max(10, Math.min(window.innerWidth - popW - 10, rect.right - popW));
    const top = Math.min(window.innerHeight - 120, rect.bottom + 8);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function open() {
    if (openState) {
      close();
      return;
    }
    onBeforeOpen?.();
    openState = true;

    const pop = el('div', 'explore-hub-popover');
    pop.id = 'explore-hub-popover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '探索空间与生活效率工坊');

    const head = el('div', 'explore-hub-head');
    head.append(
      el('span', 'explore-hub-title', '探索空间 · Q 全能工坊'),
      el('span', 'explore-hub-sub', '学习 · 专注 · 创意 · 决策 · 生活')
    );
    pop.appendChild(head);

    const body = el('div', 'explore-hub-body');
    for (const section of HUB_SECTIONS) {
      const secEl = el('div', 'explore-hub-section');
      secEl.appendChild(el('div', 'explore-hub-section-title', section.title));
      const grid = el('div', 'explore-hub-grid');

      for (const item of section.items) {
        const handler = handlers[item.id];
        if (typeof handler !== 'function') continue;

        const card = el('button', 'explore-hub-item');
        card.type = 'button';
        card.dataset.hubItem = item.id;

        const iconEl = el('span', 'explore-hub-icon', item.icon);
        iconEl.setAttribute('aria-hidden', 'true');

        const main = el('span', 'explore-hub-main');
        const row = el('span', 'explore-hub-item-row');
        row.append(
          el('span', 'explore-hub-item-label', item.label),
          el('span', 'explore-hub-shortcut', item.shortcut)
        );
        main.append(row, el('span', 'explore-hub-item-desc', item.desc));
        card.append(iconEl, main);

        card.addEventListener('click', () => {
          close();
          handler();
        });
        grid.appendChild(card);
      }

      if (grid.childElementCount > 0) {
        secEl.appendChild(grid);
        body.appendChild(secEl);
      }
    }

    pop.appendChild(body);
    document.body.appendChild(pop);
    popoverEl = pop;
    positionPopover(pop);

    if (triggerBtn) {
      triggerBtn.classList.add('is-active');
      triggerBtn.setAttribute('aria-expanded', 'true');
    }

    const onDocPointerDown = (e) => {
      if (!popoverEl) return;
      if (popoverEl.contains(e.target) || triggerBtn?.contains(e.target)) return;
      close();
    };
    const onResize = () => positionPopover(popoverEl);
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close({ restoreFocus: true });
      }
    };

    document.addEventListener('pointerdown', onDocPointerDown, true);
    window.addEventListener('resize', onResize);
    document.addEventListener('keydown', onKeyDown, true);
    cleanupListeners = () => {
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }

  function updateFocusPill(timerState) {
    if (!timerPillBtn) return;
    const running = Boolean(timerState?.running);
    const audioPlaying = Boolean(timerState?.audioPlaying);
    const remainingSec = Number(timerState?.remainingSec || 0);
    if (!running && !audioPlaying) {
      timerPillBtn.hidden = true;
      return;
    }
    timerPillBtn.hidden = false;
    const parts = [];
    if (running) {
      const icon = timerState?.mode === 'focus' ? '🍅' : '☕';
      parts.push(`${icon} ${formatTimerClock(remainingSec)}`);
    }
    if (audioPlaying) {
      parts.push('🎧');
    }
    timerPillBtn.textContent = parts.join(' ');
    timerPillBtn.title = running
      ? `专注中：${timerState?.label || '番茄钟'}（点击打开专注与白噪音面板）`
      : '白噪音播放中（点击打开混音台）';
  }

  triggerBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    open();
  });

  timerPillBtn?.addEventListener('click', () => {
    handlers.life?.();
  });

  return {
    open,
    close,
    isOpen: () => openState,
    updateFocusPill,
  };
}
