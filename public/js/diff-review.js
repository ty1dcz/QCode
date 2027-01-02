// Interactive Multi-File Unified/Split Diff Review Component.
// Vanilla ESM browser JS, zero external dependencies.
// Strictly XSS-safe: built exclusively with createElement / textContent (never innerHTML).

import {
  parseMultiFileUnifiedDiff,
  buildSplitHunkRows,
  appendWordDiffParts,
} from './diff-engine.js';

let fallbackCommentSeq = 0;

function createCommentId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  fallbackCommentSeq += 1;
  return `diff-comment-${Date.now()}-${fallbackCommentSeq}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function normalizeSide(side) {
  const s = String(side || '').toLowerCase().trim();
  if (s === 'old' || s === 'del' || s === 'delete' || s === 'left' || s === '-') {
    return 'old';
  }
  return 'new';
}

function normalizeCommentItem(item) {
  if (!item || typeof item !== 'object') return null;
  const commentText = String(item.comment ?? '').trim();
  if (!commentText) return null;
  const lineNo = item.lineNo !== undefined && item.lineNo !== null && String(item.lineNo).trim() !== ''
    ? Number(item.lineNo) || String(item.lineNo).trim()
    : '';
  return {
    id: item.id ? String(item.id) : createCommentId(),
    file: String(item.file || ''),
    side: normalizeSide(item.side),
    lineNo,
    lineText: String(item.lineText ?? ''),
    comment: commentText,
  };
}

function normalizeComments(comments) {
  if (!Array.isArray(comments)) return [];
  const out = [];
  for (const item of comments) {
    const normalized = normalizeCommentItem(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

function safeBacktickFence(text) {
  const matches = String(text || '').match(/`+/g);
  let maxLen = 2;
  if (matches) {
    for (const m of matches) {
      if (m.length > maxLen) maxLen = m.length;
    }
  }
  return '`'.repeat(Math.max(3, maxLen + 1));
}

/**
 * Format inline diff review comments into a structured Chinese + Markdown prompt for Q.
 * @param {Array<{ id?: string, file: string, side: string, lineNo: number|string, lineText: string, comment: string }>} comments
 * @returns {string}
 */
export function formatBatchReviewPrompt(comments) {
  const normalized = normalizeComments(comments);
  if (!normalized.length) return '';

  const byFile = new Map();
  for (const item of normalized) {
    const fileKey = item.file.trim() || '(未指定文件)';
    if (!byFile.has(fileKey)) byFile.set(fileKey, []);
    byFile.get(fileKey).push(item);
  }

  const lines = [
    `请根据以下逐行代码审阅批注（共 ${normalized.length} 条，涉及 ${byFile.size} 个文件）检查并修改对应代码；即使行号有轻微偏移，也请依据引用位置与原代码片段精确定位：`,
  ];

  for (const [filePath, items] of byFile.entries()) {
    lines.push('', `### \`${filePath}\``, '');
    items.forEach((item, idx) => {
      const sideTag = item.side === 'old' ? '-old' : '+new';
      const lineLabel = item.lineNo !== '' ? String(item.lineNo) : '?';
      const snippet = String(item.lineText ?? '').replace(/\r\n/g, '\n');
      const fence = safeBacktickFence(snippet);
      lines.push(`${idx + 1}. **\`${filePath}:${lineLabel}\` (${sideTag})**`);
      lines.push('   原代码片段：');
      lines.push(`   ${fence}`);
      lines.push(`   ${snippet}`);
      lines.push(`   ${fence}`);
      lines.push(`   审阅意见：${item.comment}`);
      if (idx < items.length - 1) lines.push('');
    });
  }

  return lines.join('\n');
}

function normalizeLineKind(rawKind) {
  const k = String(rawKind || '').toLowerCase();
  if (k === 'add' || k === '+' || k === 'insert' || k === 'added') return 'add';
  if (k === 'del' || k === '-' || k === 'delete' || k === 'deleted' || k === 'remove') return 'del';
  if (k === 'meta' || k === 'no-newline' || k === 'header') return 'meta';
  return 'ctx';
}

function detectPrefixedLines(lines) {
  let sawCodeLine = false;
  for (const line of lines) {
    if (!line || typeof line !== 'object') continue;
    if (line.content !== undefined || line.prefix !== undefined || Array.isArray(line.parts)) {
      return false;
    }
    const kind = normalizeLineKind(line.kind ?? line.type);
    if (kind === 'meta') continue;
    const raw = String(line.text ?? line.raw ?? '');
    if (kind === 'add') {
      sawCodeLine = true;
      if (!raw.startsWith('+')) return false;
    } else if (kind === 'del') {
      sawCodeLine = true;
      if (!raw.startsWith('-')) return false;
    } else if (kind === 'ctx' && raw !== '') {
      sawCodeLine = true;
      if (!raw.startsWith(' ')) return false;
    }
  }
  return sawCodeLine;
}

function extractLineText(line, kind, stripSigil) {
  if (line.content !== undefined && line.content !== null) {
    return String(line.content);
  }
  const raw = String(line.text ?? line.raw ?? '');
  if (!stripSigil) return raw;
  if (kind === 'add' && raw.startsWith('+')) return raw.slice(1);
  if (kind === 'del' && raw.startsWith('-')) return raw.slice(1);
  if (kind === 'ctx' && raw.startsWith(' ')) return raw.slice(1);
  return raw;
}

function normalizeParsedDiff(rawDiff, fallbackPath) {
  const text = String(rawDiff ?? '');
  if (!text.trim()) {
    return { files: [], additions: 0, deletions: 0, totalHunks: 0 };
  }

  const parsed = parseMultiFileUnifiedDiff(text, fallbackPath);
  const rawFiles = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.files) ? parsed.files : []);

  let totalAdditions = 0;
  let totalDeletions = 0;
  let totalHunks = 0;

  const files = rawFiles.map((file) => {
    const rawPath = file?.path
      || (file?.newPath && file.newPath !== '/dev/null' ? file.newPath : '')
      || (file?.oldPath && file.oldPath !== '/dev/null' ? file.oldPath : '')
      || fallbackPath
      || 'diff';
    const path = String(rawPath);
    const rawHunks = Array.isArray(file?.hunks) ? file.hunks : [];
    let fileAdd = typeof file?.additions === 'number' ? file.additions : 0;
    let fileDel = typeof file?.deletions === 'number' ? file.deletions : 0;
    const countFromLines = typeof file?.additions !== 'number' || typeof file?.deletions !== 'number';

    const hunks = rawHunks.map((hunk) => {
      const rawLines = Array.isArray(hunk?.lines)
        ? hunk.lines
        : (Array.isArray(hunk?.rows) ? hunk.rows : []);
      const stripSigil = detectPrefixedLines(rawLines);
      const lines = rawLines.map((line) => {
        const kind = normalizeLineKind(line?.kind ?? line?.type);
        if (countFromLines) {
          if (kind === 'add') fileAdd += 1;
          else if (kind === 'del') fileDel += 1;
        }
        return {
          raw: line,
          kind,
          oldNo: line?.oldNo ?? line?.oldLine ?? line?.oldLineNo ?? '',
          newNo: line?.newNo ?? line?.newLine ?? line?.newLineNo ?? '',
          text: extractLineText(line || {}, kind, stripSigil),
          parts: line?.parts ?? line?.wordParts ?? line?.diffParts ?? null,
        };
      });

      totalHunks += 1;
      return {
        raw: hunk,
        header: String(hunk?.header ?? hunk?.heading ?? ''),
        lines,
      };
    });

    totalAdditions += fileAdd;
    totalDeletions += fileDel;

    return {
      path,
      oldPath: String(file?.oldPath || ''),
      newPath: String(file?.newPath || ''),
      status: String(file?.status || ''),
      isBinary: Boolean(file?.isBinary),
      metaLines: Array.isArray(file?.metaLines)
        ? file.metaLines
        : (Array.isArray(file?.meta) ? file.meta : []),
      additions: fileAdd,
      deletions: fileDel,
      hunks,
    };
  });

  if (typeof parsed?.additions === 'number') totalAdditions = parsed.additions;
  if (typeof parsed?.deletions === 'number') totalDeletions = parsed.deletions;

  return {
    files,
    additions: totalAdditions,
    deletions: totalDeletions,
    totalHunks,
  };
}

function normalizeSplitCell(cell, fallbackSide) {
  if (!cell || typeof cell !== 'object') return null;
  if (cell.empty || cell.isEmpty || cell.kind === 'empty' || cell.type === 'empty') {
    return null;
  }
  const lineNo = cell.lineNo ?? cell.oldNo ?? cell.newNo ?? cell.no ?? '';
  const text = cell.content ?? cell.text ?? null;
  if (lineNo === '' && text === null) return null;
  const kind = normalizeLineKind(
    cell.kind ?? cell.type ?? (fallbackSide === 'old' ? 'del' : 'add')
  );
  return {
    kind,
    lineNo,
    text: text === null ? '' : String(text),
    parts: cell.parts ?? cell.wordParts ?? cell.diffParts ?? null,
  };
}

function getSplitRowsForHunk(hunk) {
  try {
    const inputRows = Array.isArray(hunk.raw?.rows) && hunk.raw.rows.length > 0
      ? hunk.raw.rows
      : (Array.isArray(hunk.lines) ? hunk.lines : []);
    const raw = buildSplitHunkRows(inputRows);
    const rows = Array.isArray(raw) ? raw : (Array.isArray(raw?.rows) ? raw.rows : []);
    return rows.map((row) => {
      const leftSrc = row?.left ?? row?.old ?? (
        row?.leftText !== undefined || row?.oldText !== undefined || row?.leftNo !== undefined || row?.oldNo !== undefined
          ? {
              kind: row.leftKind ?? row.oldKind ?? (row.kind === 'ctx' ? 'ctx' : 'del'),
              lineNo: row.leftNo ?? row.oldNo ?? '',
              text: row.leftText ?? row.oldText ?? '',
              parts: row.leftParts ?? row.oldParts ?? null,
            }
          : null
      );
      const rightSrc = row?.right ?? row?.new ?? (
        row?.rightText !== undefined || row?.newText !== undefined || row?.rightNo !== undefined || row?.newNo !== undefined
          ? {
              kind: row.rightKind ?? row.newKind ?? (row.kind === 'ctx' ? 'ctx' : 'add'),
              lineNo: row.rightNo ?? row.newNo ?? '',
              text: row.rightText ?? row.newText ?? '',
              parts: row.rightParts ?? row.newParts ?? null,
            }
          : null
      );
      const leftCell = normalizeSplitCell(leftSrc, 'old');
      const rightCell = normalizeSplitCell(rightSrc, 'new');
      if (leftCell && !leftCell.parts && Array.isArray(row?.wordDiff?.leftParts)) {
        leftCell.parts = row.wordDiff.leftParts;
      }
      if (rightCell && !rightCell.parts && Array.isArray(row?.wordDiff?.rightParts)) {
        rightCell.parts = row.wordDiff.rightParts;
      }
      return {
        left: leftCell,
        right: rightCell,
      };
    });
  } catch {
    return [];
  }
}

function buildUnifiedWordPartsMap(hunk) {
  const map = new Map();
  const hasInlineParts = hunk.lines.some((l) => Array.isArray(l.parts) && l.parts.length > 0);
  if (hasInlineParts) return map;

  const splitRows = getSplitRowsForHunk(hunk);
  for (const row of splitRows) {
    if (row.left && row.left.kind === 'del' && Array.isArray(row.left.parts) && row.left.parts.length > 0) {
      map.set(`del:${row.left.lineNo}`, row.left.parts);
    }
    if (row.right && row.right.kind === 'add' && Array.isArray(row.right.parts) && row.right.parts.length > 0) {
      map.set(`add:${row.right.lineNo}`, row.right.parts);
    }
  }
  return map;
}

function renderCodeContent(codeEl, text, parts, kind) {
  codeEl.textContent = '';
  if (Array.isArray(parts) && parts.length > 0 && (kind === 'add' || kind === 'del')) {
    try {
      const changedClass = kind === 'del' ? 'diff-word-del' : 'diff-word-add';
      appendWordDiffParts(codeEl, parts, changedClass);
      if (codeEl.childNodes.length > 0) return;
    } catch {
      codeEl.textContent = '';
    }
  }
  codeEl.textContent = text === '' ? ' ' : text;
}

function createCommentTriggerButton(onClick) {
  const btn = el('button', 'diff-comment-trigger', '+');
  btn.type = 'button';
  btn.title = '添加行内审阅批注';
  btn.setAttribute('aria-label', '添加行内审阅批注');
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  return btn;
}

/**
 * Create an interactive multi-file diff review view supporting Unified & Split modes,
 * hunk walkthrough stepper, inline line comments, and batch review prompt submission.
 *
 * @param {object} [options]
 * @param {string} [options.rawDiff]
 * @param {string} [options.fallbackPath]
 * @param {'unified'|'split'} [options.mode]
 * @param {Array<{ id?: string, file: string, side: string, lineNo: number|string, lineText: string, comment: string }>} [options.comments]
 * @param {(mode: 'unified'|'split') => void} [options.onModeChange]
 * @param {(comments: Array<object>) => void} [options.onCommentsChange]
 * @param {(prompt: string, comments: Array<object>) => void} [options.onSendReview]
 * @returns {{ el: HTMLElement, focusHunk: (index: number) => void }}
 */
export function createDiffReviewView({
  rawDiff = '',
  fallbackPath = '',
  mode = 'unified',
  comments = [],
  onModeChange,
  onCommentsChange,
  onSendReview,
} = {}) {
  let currentMode = mode === 'split' ? 'split' : 'unified';
  let reviewComments = normalizeComments(comments);
  let activeComposer = null;
  const parsed = normalizeParsedDiff(rawDiff, fallbackPath);
  let activeHunkIndex = parsed.totalHunks > 0 ? 0 : -1;
  let hunkElements = [];

  const root = el('div', 'diff-review-view');
  root.dataset.mode = currentMode;

  // --- Top Interactive Review Bar ---
  const reviewBar = el('div', 'diff-review-bar');

  const modeGroup = el('div', 'diff-mode-toggle');
  modeGroup.setAttribute('role', 'group');
  modeGroup.setAttribute('aria-label', '差异视图模式');

  const unifiedBtn = el('button', 'diff-mode-btn', 'Unified');
  unifiedBtn.type = 'button';
  unifiedBtn.dataset.mode = 'unified';

  const splitBtn = el('button', 'diff-mode-btn', 'Split');
  splitBtn.type = 'button';
  splitBtn.dataset.mode = 'split';

  modeGroup.append(unifiedBtn, splitBtn);

  const stepper = el('div', 'diff-hunk-stepper');
  const prevBtn = el('button', 'diff-stepper-btn ghost-button small-button', '上一块');
  prevBtn.type = 'button';
  const hunkCounterEl = el('span', 'diff-hunk-counter tabular-nums');
  const nextBtn = el('button', 'diff-stepper-btn ghost-button small-button', '下一块');
  nextBtn.type = 'button';
  stepper.append(prevBtn, hunkCounterEl, nextBtn);

  const statsEl = el('div', 'diff-review-stats tabular-nums');
  const addStat = el('span', 'diff-stat-add', `+${parsed.additions}`);
  const delStat = el('span', 'diff-stat-del', `-${parsed.deletions}`);
  const sepStat = el('span', 'diff-stat-sep', '·');
  const hunkStat = el('span', 'diff-stat-hunks', `${parsed.totalHunks} 块`);
  statsEl.append(addStat, delStat, sepStat, hunkStat);

  reviewBar.append(modeGroup, stepper, statsEl);
  root.appendChild(reviewBar);

  const bodyEl = el('div', 'diff-review-body');
  root.appendChild(bodyEl);

  let trayEl = null;

  function emitCommentsChange() {
    if (typeof onCommentsChange === 'function') {
      onCommentsChange(reviewComments.map((c) => ({ ...c })));
    }
  }

  function syncModeButtons() {
    root.dataset.mode = currentMode;
    unifiedBtn.classList.toggle('is-active', currentMode === 'unified');
    unifiedBtn.setAttribute('aria-pressed', String(currentMode === 'unified'));
    splitBtn.classList.toggle('is-active', currentMode === 'split');
    splitBtn.setAttribute('aria-pressed', String(currentMode === 'split'));
  }

  function syncHunkStepper({ scroll = false } = {}) {
    const total = hunkElements.length;
    if (total === 0) {
      activeHunkIndex = -1;
      hunkCounterEl.textContent = '块 0/0';
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      return;
    }

    if (activeHunkIndex < 0) activeHunkIndex = 0;
    if (activeHunkIndex >= total) activeHunkIndex = total - 1;

    hunkElements.forEach((hunkEl, idx) => {
      hunkEl.classList.toggle('is-active-hunk', idx === activeHunkIndex);
    });

    hunkCounterEl.textContent = `块 ${activeHunkIndex + 1}/${total}`;
    prevBtn.disabled = activeHunkIndex <= 0;
    nextBtn.disabled = activeHunkIndex >= total - 1;

    if (scroll) {
      const target = hunkElements[activeHunkIndex];
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }
  }

  function focusHunk(index) {
    if (!hunkElements.length) return;
    const numeric = Number(index);
    if (!Number.isFinite(numeric)) return;
    activeHunkIndex = Math.max(0, Math.min(hunkElements.length - 1, Math.trunc(numeric)));
    syncHunkStepper({ scroll: true });
  }

  function syncTray() {
    if (reviewComments.length === 0) {
      if (trayEl) {
        trayEl.remove();
        trayEl = null;
      }
      return;
    }

    if (!trayEl) {
      trayEl = el('div', 'diff-review-tray');
      root.appendChild(trayEl);
    } else {
      trayEl.textContent = '';
    }

    const fileCount = new Set(reviewComments.map((c) => c.file || '(未指定文件)')).size;
    const summaryEl = el(
      'span',
      'diff-review-tray-summary',
      `已添加 ${reviewComments.length} 条审阅批注（涉及 ${fileCount} 个文件）`
    );

    const actionsEl = el('div', 'diff-review-tray-actions');

    const clearBtn = el('button', 'ghost-button small-button diff-tray-clear-btn', '清空');
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', () => {
      reviewComments = [];
      if (activeComposer?.editingId) activeComposer = null;
      emitCommentsChange();
      renderDiffBody();
      syncTray();
    });

    const sendBtn = el('button', 'primary-button small-button diff-tray-send-btn', '发送全部批注给 Q');
    sendBtn.type = 'button';
    sendBtn.addEventListener('click', () => {
      if (!reviewComments.length) return;
      const snapshot = reviewComments.map((c) => ({ ...c }));
      const prompt = formatBatchReviewPrompt(snapshot);
      if (typeof onSendReview === 'function') {
        onSendReview(prompt, snapshot);
      }
    });

    actionsEl.append(clearBtn, sendBtn);
    trayEl.append(summaryEl, actionsEl);
  }

  function buildCommentCard(comment) {
    const card = el('div', 'diff-comment-card');
    card.dataset.commentId = comment.id;

    const head = el('div', 'diff-comment-card-head');
    const anchorInfo = el(
      'span',
      'diff-comment-anchor',
      `${comment.side === 'old' ? '-old' : '+new'} · L${comment.lineNo !== '' ? comment.lineNo : '?'}`
    );

    const actions = el('div', 'diff-comment-card-actions');
    const editBtn = el('button', 'ghost-button small-button diff-comment-edit-btn', '编辑');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => {
      activeComposer = {
        file: comment.file,
        side: comment.side,
        lineNo: comment.lineNo,
        lineText: comment.lineText,
        editingId: comment.id,
        draft: comment.comment,
      };
      renderDiffBody({ focusComposer: true });
    });

    const deleteBtn = el('button', 'ghost-button small-button danger-hover diff-comment-delete-btn', '删除');
    deleteBtn.type = 'button';
    deleteBtn.addEventListener('click', () => {
      reviewComments = reviewComments.filter((c) => c.id !== comment.id);
      if (activeComposer?.editingId === comment.id) {
        activeComposer = null;
      }
      emitCommentsChange();
      renderDiffBody();
      syncTray();
    });

    actions.append(editBtn, deleteBtn);
    head.append(anchorInfo, actions);

    const body = el('div', 'diff-comment-body', comment.comment);
    card.append(head, body);
    return card;
  }

  function buildInlineComposer(composerState) {
    const box = el('div', 'diff-comment-composer');
    const meta = el(
      'div',
      'diff-comment-composer-meta',
      `${composerState.editingId ? '编辑批注' : '添加批注'} · ${composerState.side === 'old' ? '-old' : '+new'} L${composerState.lineNo !== '' ? composerState.lineNo : '?'}`
    );

    const textarea = document.createElement('textarea');
    textarea.className = 'diff-comment-textarea';
    textarea.rows = 3;
    textarea.placeholder = '输入代码审阅批注…（Ctrl+Enter 保存，Esc 取消）';
    textarea.value = composerState.draft ?? '';

    const footer = el('div', 'diff-comment-composer-actions');
    const cancelBtn = el('button', 'ghost-button small-button diff-comment-cancel-btn', '取消');
    cancelBtn.type = 'button';
    const saveBtn = el(
      'button',
      'primary-button small-button diff-comment-save-btn',
      composerState.editingId ? '更新批注' : '保存批注'
    );
    saveBtn.type = 'button';

    const closeComposer = () => {
      activeComposer = null;
      renderDiffBody();
    };

    const submitComposer = () => {
      const value = textarea.value.trim();
      if (!value) {
        textarea.focus();
        return;
      }
      if (composerState.editingId) {
        reviewComments = reviewComments.map((c) =>
          c.id === composerState.editingId ? { ...c, comment: value } : c
        );
      } else {
        reviewComments = [
          ...reviewComments,
          {
            id: createCommentId(),
            file: composerState.file,
            side: composerState.side,
            lineNo: composerState.lineNo,
            lineText: composerState.lineText,
            comment: value,
          },
        ];
      }
      activeComposer = null;
      emitCommentsChange();
      renderDiffBody();
      syncTray();
    };

    cancelBtn.addEventListener('click', closeComposer);
    saveBtn.addEventListener('click', submitComposer);
    textarea.addEventListener('input', () => {
      if (activeComposer) activeComposer.draft = textarea.value;
    });
    textarea.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        submitComposer();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeComposer();
      }
    });

    footer.append(cancelBtn, saveBtn);
    box.append(meta, textarea, footer);
    return { box, textarea };
  }

  function openComposerForLine(file, side, lineNo, lineText) {
    activeComposer = {
      file,
      side: normalizeSide(side),
      lineNo,
      lineText: String(lineText ?? ''),
      editingId: null,
      draft: '',
    };
    renderDiffBody({ focusComposer: true });
  }

  function matchUnifiedLineComments(filePath, line) {
    return reviewComments.filter((c) => {
      if (c.file !== filePath) return false;
      const lineNoStr = String(c.lineNo);
      if (line.kind === 'del') {
        return c.side === 'old' && String(line.oldNo) === lineNoStr;
      }
      if (line.kind === 'add') {
        return c.side === 'new' && String(line.newNo) === lineNoStr;
      }
      return (
        (c.side === 'old' && String(line.oldNo) === lineNoStr) ||
        (c.side === 'new' && String(line.newNo) === lineNoStr)
      );
    });
  }

  function isComposerAtUnifiedLine(filePath, line) {
    if (!activeComposer || activeComposer.file !== filePath) return false;
    const compLine = String(activeComposer.lineNo);
    if (line.kind === 'del') {
      return activeComposer.side === 'old' && String(line.oldNo) === compLine;
    }
    if (line.kind === 'add') {
      return activeComposer.side === 'new' && String(line.newNo) === compLine;
    }
    return (
      (activeComposer.side === 'old' && String(line.oldNo) === compLine) ||
      (activeComposer.side === 'new' && String(line.newNo) === compLine)
    );
  }

  function matchSplitCellComments(filePath, side, cell) {
    if (!cell) return [];
    const targetSide = normalizeSide(side);
    const cellLineStr = String(cell.lineNo);
    return reviewComments.filter(
      (c) => c.file === filePath && c.side === targetSide && String(c.lineNo) === cellLineStr
    );
  }

  function isComposerAtSplitCell(filePath, side, cell) {
    if (!activeComposer || !cell || activeComposer.file !== filePath) return false;
    return (
      activeComposer.side === normalizeSide(side) &&
      String(activeComposer.lineNo) === String(cell.lineNo)
    );
  }

  function appendThreadEntries(container, matchedComments, showComposer, composerFocusRef) {
    if (!matchedComments.length && !showComposer) return;
    for (const comment of matchedComments) {
      if (showComposer && activeComposer?.editingId === comment.id) {
        const { box, textarea } = buildInlineComposer(activeComposer);
        container.appendChild(box);
        composerFocusRef.textarea = textarea;
      } else {
        container.appendChild(buildCommentCard(comment));
      }
    }
    if (showComposer && !activeComposer?.editingId) {
      const { box, textarea } = buildInlineComposer(activeComposer);
      container.appendChild(box);
      composerFocusRef.textarea = textarea;
    }
  }

  function renderUnifiedHunk(hunkEl, filePath, hunk, composerFocusRef) {
    const linesWrap = el('div', 'diff-unified-lines');
    const wordPartsMap = buildUnifiedWordPartsMap(hunk);

    for (const line of hunk.lines) {
      if (line.kind === 'meta') {
        const metaRow = el('div', 'diff-line is-meta');
        metaRow.appendChild(el('span', 'line-code', line.text));
        linesWrap.appendChild(metaRow);
        continue;
      }

      const lineComments = matchUnifiedLineComments(filePath, line);
      const showComposer = isComposerAtUnifiedLine(filePath, line);

      const row = el(
        'div',
        `diff-line${line.kind === 'ctx' ? ' is-ctx' : ` is-${line.kind}`}${lineComments.length ? ' has-comments' : ''}`
      );

      const anchorSide = line.kind === 'del' ? 'old' : 'new';
      const anchorLineNo = line.kind === 'del' ? line.oldNo : (line.newNo !== '' ? line.newNo : line.oldNo);

      const trigger = createCommentTriggerButton(() => {
        openComposerForLine(filePath, anchorSide, anchorLineNo, line.text);
      });

      const oldLn = el('span', 'line-no is-old', line.oldNo);
      const newLn = el('span', 'line-no is-new', line.newNo);
      const signChar = line.kind === 'add' ? '+' : (line.kind === 'del' ? '-' : ' ');
      const signEl = el('span', 'diff-line-sign', signChar);

      const codeEl = el('span', 'line-code');
      const partsKey = line.kind === 'del'
        ? `del:${line.oldNo}`
        : (line.kind === 'add' ? `add:${line.newNo}` : '');
      const parts = line.parts || (partsKey ? wordPartsMap.get(partsKey) : null);
      renderCodeContent(codeEl, line.text, parts, line.kind);

      row.append(trigger, oldLn, newLn, signEl, codeEl);
      linesWrap.appendChild(row);

      if (lineComments.length > 0 || showComposer) {
        const threadEl = el('div', 'diff-line-thread');
        appendThreadEntries(threadEl, lineComments, showComposer, composerFocusRef);
        linesWrap.appendChild(threadEl);
      }
    }

    hunkEl.appendChild(linesWrap);
  }

  function buildSplitCellEl(filePath, side, cell, hasComments) {
    const sideClass = side === 'old' ? 'is-left' : 'is-right';
    if (!cell) {
      const emptyCell = el('div', `diff-split-cell ${sideClass} is-empty`);
      emptyCell.setAttribute('aria-hidden', 'true');
      return emptyCell;
    }

    const kindClass = cell.kind === 'ctx' ? 'is-ctx' : `is-${cell.kind}`;
    const cellEl = el(
      'div',
      `diff-split-cell ${sideClass} ${kindClass}${hasComments ? ' has-comments' : ''}`
    );

    const trigger = createCommentTriggerButton(() => {
      openComposerForLine(filePath, side, cell.lineNo, cell.text);
    });
    const lnEl = el('span', 'line-no', cell.lineNo);
    const signChar = cell.kind === 'add' ? '+' : (cell.kind === 'del' ? '-' : ' ');
    const signEl = el('span', 'diff-line-sign', signChar);
    const codeEl = el('span', 'line-code');
    renderCodeContent(codeEl, cell.text, cell.parts, cell.kind);

    cellEl.append(trigger, lnEl, signEl, codeEl);
    return cellEl;
  }

  function renderSplitHunk(hunkEl, filePath, hunk, composerFocusRef) {
    const grid = el('div', 'diff-split-grid');
    const splitRows = getSplitRowsForHunk(hunk);

    for (const row of splitRows) {
      const leftComments = matchSplitCellComments(filePath, 'old', row.left);
      const rightComments = matchSplitCellComments(filePath, 'new', row.right);
      const showLeftComposer = isComposerAtSplitCell(filePath, 'old', row.left);
      const showRightComposer = isComposerAtSplitCell(filePath, 'new', row.right);

      const leftCellEl = buildSplitCellEl(filePath, 'old', row.left, leftComments.length > 0);
      const rightCellEl = buildSplitCellEl(filePath, 'new', row.right, rightComments.length > 0);
      grid.append(leftCellEl, rightCellEl);

      if (leftComments.length || rightComments.length || showLeftComposer || showRightComposer) {
        const threadRow = el('div', 'diff-split-thread-row');
        threadRow.style.gridColumn = '1 / -1';

        const leftSlot = el('div', 'diff-split-thread-slot is-left');
        appendThreadEntries(leftSlot, leftComments, showLeftComposer, composerFocusRef);

        const rightSlot = el('div', 'diff-split-thread-slot is-right');
        appendThreadEntries(rightSlot, rightComments, showRightComposer, composerFocusRef);

        threadRow.append(leftSlot, rightSlot);
        grid.appendChild(threadRow);
      }
    }

    hunkEl.appendChild(grid);
  }

  function renderDiffBody({ focusComposer = false } = {}) {
    bodyEl.textContent = '';
    hunkElements = [];
    const composerFocusRef = { textarea: null };

    if (!parsed.files.length) {
      const emptyEl = el('div', 'diff-review-empty', '暂无可审阅的文本差异。');
      bodyEl.appendChild(emptyEl);
      syncHunkStepper({ scroll: false });
      return;
    }

    const frag = document.createDocumentFragment();
    let globalHunkIdx = 0;

    for (const file of parsed.files) {
      const fileSection = el('section', 'diff-file-section');
      fileSection.dataset.filePath = file.path;

      const fileHeader = el('div', 'diff-file-header');
      const fileTitleWrap = el('div', 'diff-file-title-wrap');
      if (file.status) {
        fileTitleWrap.appendChild(el('span', 'diff-file-status', file.status));
      }
      const filePathEl = el('span', 'diff-file-path', file.path);
      filePathEl.title = file.path;
      fileTitleWrap.appendChild(filePathEl);

      const fileStats = el('div', 'diff-file-stats tabular-nums');
      fileStats.append(
        el('span', 'diff-stat-add', `+${file.additions}`),
        el('span', 'diff-stat-del', `-${file.deletions}`)
      );

      fileHeader.append(fileTitleWrap, fileStats);
      fileSection.appendChild(fileHeader);

      if (file.metaLines.length > 0) {
        const metaBlock = el('div', 'diff-file-meta');
        for (const metaLine of file.metaLines) {
          metaBlock.appendChild(el('div', 'diff-line is-meta', String(metaLine)));
        }
        fileSection.appendChild(metaBlock);
      }

      if (file.isBinary) {
        fileSection.appendChild(el('div', 'diff-binary-note', '二进制文件变更，无法逐行审阅。'));
      } else if (!file.hunks.length) {
        fileSection.appendChild(el('div', 'diff-empty-hunks', '此文件无文本代码块变更。'));
      } else {
        for (const hunk of file.hunks) {
          const hunkIdx = globalHunkIdx++;
          const hunkEl = el('div', 'diff-hunk');
          hunkEl.dataset.hunkIndex = String(hunkIdx);

          const hunkHead = el('div', 'diff-hunk-header', hunk.header || `@@ 块 ${hunkIdx + 1} @@`);
          hunkHead.addEventListener('click', () => {
            activeHunkIndex = hunkIdx;
            syncHunkStepper({ scroll: false });
          });
          hunkEl.appendChild(hunkHead);

          if (currentMode === 'split') {
            renderSplitHunk(hunkEl, file.path, hunk, composerFocusRef);
          } else {
            renderUnifiedHunk(hunkEl, file.path, hunk, composerFocusRef);
          }

          hunkElements.push(hunkEl);
          fileSection.appendChild(hunkEl);
        }
      }

      frag.appendChild(fileSection);
    }

    bodyEl.appendChild(frag);
    syncHunkStepper({ scroll: false });

    if (focusComposer && composerFocusRef.textarea) {
      const ta = composerFocusRef.textarea;
      const focusNow = () => {
        if (typeof ta.focus === 'function') ta.focus();
        ta.selectionStart = ta.selectionEnd = ta.value.length;
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(focusNow);
      } else {
        focusNow();
      }
    }
  }

  function setMode(nextMode) {
    const normalized = nextMode === 'split' ? 'split' : 'unified';
    if (normalized === currentMode) return;
    currentMode = normalized;
    syncModeButtons();
    renderDiffBody();
    if (typeof onModeChange === 'function') {
      onModeChange(currentMode);
    }
  }

  unifiedBtn.addEventListener('click', () => setMode('unified'));
  splitBtn.addEventListener('click', () => setMode('split'));

  prevBtn.addEventListener('click', () => {
    if (activeHunkIndex > 0) focusHunk(activeHunkIndex - 1);
  });
  nextBtn.addEventListener('click', () => {
    if (activeHunkIndex < hunkElements.length - 1) focusHunk(activeHunkIndex + 1);
  });

  syncModeButtons();
  renderDiffBody();
  syncTray();

  return {
    el: root,
    focusHunk,
  };
}
