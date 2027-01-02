// Q — Knowledge Studio Modal (Bi-directional Wiki-Link Notes, SM-2 Flashcards & SVG Knowledge Graph)
// Vanilla browser ESM, zero build step, zero extra dependencies, strictly XSS-safe DOM.
import { showToast } from './state.js';
import { renderMarkdown } from './markdown.js';

const STYLE_ELEMENT_ID = 'knowledge-modal-styles';
const SVG_NS = 'http://www.w3.org/2000/svg';
const CONFIRM_RESET_MS = 4000;
const SEARCH_DEBOUNCE_MS = 220;
const DEFAULT_DECK = '默认卡组';
const WIKILINK_RE = /\[\[([^\[\]\r\n]+?)\]\]/g;

const SM2_GRADES = Object.freeze([
  { key: '1', quality: 1, label: '重来', tone: 'danger', desc: '重新记忆' },
  { key: '2', quality: 2, label: '困难', tone: 'warning', desc: '勉强想起' },
  { key: '3', quality: 3, label: '良好', tone: 'accent', desc: '正常回忆' },
  { key: '4', quality: 4, label: '简单', tone: 'success', desc: '轻松秒答' },
]);

const KNOWLEDGE_MODAL_CSS = `
.agent-modal-dialog.knowledge-modal-dialog {
  width: min(1160px, 95vw);
  max-width: 95vw;
  height: min(820px, 89dvh);
  max-height: 89dvh;
}

.agent-modal-dialog.knowledge-modal-dialog .agent-modal-body {
  flex: 1 1 0;
  min-height: 0;
  overflow: hidden;
  padding: 14px 18px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.kb-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}

.kb-tablist {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.kb-tab-btn {
  height: 32px;
  padding: 0 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text-muted);
  font-size: 12.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.kb-tab-btn:hover {
  background: var(--bg-elevated);
  border-color: var(--border-strong, var(--border));
  color: var(--text);
}

.kb-tab-btn.is-active {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text, var(--accent));
  font-weight: 600;
}

.kb-tab-count {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.kb-tab-btn.is-active .kb-tab-count {
  border-color: var(--accent-border);
  color: var(--accent-text, var(--accent));
}

.kb-tab-count.has-due {
  border-color: var(--warning-border, var(--warning));
  background: var(--warning-soft, var(--bg-elevated));
  color: var(--warning);
}

.kb-topbar-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.kb-btn {
  height: 30px;
  padding: 0 11px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text);
  font-size: 12px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  white-space: nowrap;
  cursor: pointer;
}

.kb-btn:hover:not(:disabled) {
  background: var(--bg-hover, var(--bg-elevated));
  border-color: var(--border-strong, var(--accent-border));
}

.kb-btn-sm {
  height: 26px;
  padding: 0 9px;
  font-size: 11.5px;
}

.kb-btn-primary {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text, var(--accent));
  font-weight: 600;
}

.kb-btn-primary:hover:not(:disabled) {
  background: var(--accent-soft);
  border-color: var(--accent);
}

.kb-btn-danger {
  color: var(--danger);
  border-color: var(--danger-border, var(--border));
  background: transparent;
}

.kb-btn-danger:hover:not(:disabled),
.kb-btn-danger.is-confirming {
  background: var(--danger-soft, transparent);
  border-color: var(--danger);
  color: var(--danger);
}

.kb-btn-success {
  color: var(--success);
  border-color: var(--success-border, var(--success));
  background: var(--success-soft, transparent);
}

.kb-btn-accent-ghost {
  background: var(--bg-surface);
  border-color: var(--accent-border);
  color: var(--accent-text, var(--accent));
}

.kb-btn-accent-ghost:hover:not(:disabled) {
  background: var(--accent-soft);
  border-color: var(--accent);
}

.kb-btn-active {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent-text, var(--accent));
}

.kb-banner-slot {
  flex-shrink: 0;
}

.kb-error-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 6px;
  border: 1px solid var(--danger-border, var(--danger));
  background: var(--danger-soft, var(--bg-elevated));
  color: var(--danger);
  font-size: 12px;
}

.kb-notice-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border-radius: 6px;
  border: 1px solid var(--accent-border);
  background: var(--accent-soft);
  color: var(--text);
  font-size: 12px;
}

.kb-panel {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow: hidden;
}

.kb-panel[hidden] {
  display: none !important;
}

.kb-input,
.kb-select,
.kb-textarea {
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text);
  font-size: 12.5px;
  transition: border-color 0.12s ease;
}

.kb-input,
.kb-select {
  height: 32px;
  padding: 0 10px;
}

.kb-textarea {
  padding: 10px 12px;
  line-height: 1.6;
  resize: none;
}

.kb-input:focus,
.kb-select:focus,
.kb-textarea:focus {
  outline: none;
  border-color: var(--border-focus, var(--accent));
}

.kb-input::placeholder,
.kb-textarea::placeholder {
  color: var(--text-muted);
}

/* ── Tab 1: Bi-directional Notes ─────────────────────────────────── */
.kb-notes-layout {
  flex: 1 1 0;
  min-height: 0;
  display: grid;
  grid-template-columns: 276px minmax(0, 1fr);
  gap: 12px;
  overflow: hidden;
}

.kb-notes-rail {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  overflow: hidden;
}

.kb-rail-head {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex-shrink: 0;
}

.kb-rail-search-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.kb-rail-search-row .kb-input {
  flex: 1 1 0;
  min-width: 0;
}

.kb-active-tag-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--accent-border);
  background: var(--accent-soft);
  font-size: 11.5px;
  color: var(--accent-text, var(--accent));
}

.kb-note-list {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-right: 2px;
}

.kb-note-item {
  width: 100%;
  text-align: left;
  padding: 9px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text);
  display: flex;
  flex-direction: column;
  gap: 5px;
  cursor: pointer;
}

.kb-note-item:hover {
  border-color: var(--border-strong, var(--accent-border));
  background: var(--bg-hover, var(--bg-surface));
}

.kb-note-item.is-selected {
  border-color: var(--accent-border);
  background: var(--accent-soft);
}

.kb-note-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.kb-note-item-title-wrap {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1 1 0;
}

.kb-pin-icon {
  color: var(--warning);
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.kb-note-item-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.kb-backlink-badge {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}

.kb-note-item.is-selected .kb-backlink-badge {
  border-color: var(--accent-border);
  color: var(--accent-text, var(--accent));
}

.kb-note-item-tags {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.kb-tag-chip {
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-muted);
  font-size: 10.5px;
  line-height: 1.4;
  max-width: 120px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.kb-tag-chip.is-clickable {
  cursor: pointer;
}

.kb-tag-chip.is-clickable:hover {
  border-color: var(--accent-border);
  color: var(--accent-text, var(--accent));
}

.kb-note-editor-pane {
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-width: 0;
  min-height: 0;
  padding: 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  overflow: hidden;
}

.kb-editor-header {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  flex-shrink: 0;
}

.kb-title-input {
  flex: 1 1 220px;
  min-width: 0;
  height: 36px;
  padding: 0 11px;
  font-size: 14.5px;
  font-weight: 600;
}

.kb-mode-switch {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  gap: 2px;
}

.kb-mode-btn {
  height: 26px;
  padding: 0 9px;
  border-radius: 4px;
  font-size: 11.5px;
  color: var(--text-muted);
  background: transparent;
}

.kb-mode-btn:hover {
  color: var(--text);
}

.kb-mode-btn.is-active {
  background: var(--bg-canvas);
  border: 1px solid var(--border);
  color: var(--text);
  font-weight: 600;
}

.kb-editor-meta-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  flex-shrink: 0;
}

.kb-tags-input {
  flex: 1 1 220px;
  min-width: 0;
}

.kb-editor-hint {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}

.kb-editor-workspace {
  flex: 1 1 0;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  overflow: hidden;
}

.kb-editor-workspace.is-mode-edit,
.kb-editor-workspace.is-mode-preview {
  grid-template-columns: minmax(0, 1fr);
}

.kb-editor-col {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-canvas);
  overflow: hidden;
}

.kb-col-label {
  padding: 5px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elevated);
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
}

.kb-md-textarea {
  flex: 1 1 0;
  min-height: 0;
  width: 100%;
  border: 0;
  border-radius: 0;
  background: var(--bg-canvas);
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.65;
  padding: 12px;
  overflow-y: auto;
}

.kb-md-preview {
  flex: 1 1 0;
  min-height: 0;
  padding: 12px 14px;
  overflow-y: auto;
  font-size: 13px;
  line-height: 1.65;
  color: var(--text);
  overflow-wrap: anywhere;
}

.kb-md-preview h1,
.kb-md-preview h2,
.kb-md-preview h3,
.kb-md-preview h4 {
  margin: 0.7em 0 0.35em;
  line-height: 1.35;
  color: var(--text);
}

.kb-md-preview h1:first-child,
.kb-md-preview h2:first-child,
.kb-md-preview h3:first-child,
.kb-md-preview p:first-child {
  margin-top: 0;
}

.kb-md-preview p {
  margin: 0 0 0.65em;
}

.kb-md-preview ul,
.kb-md-preview ol {
  margin: 0 0 0.65em;
  padding-left: 1.35em;
}

.kb-md-preview blockquote {
  margin: 0 0 0.7em;
  padding: 6px 12px;
  border-left: 3px solid var(--accent-border);
  background: var(--bg-elevated);
  color: var(--text-muted);
}

.kb-md-preview pre {
  margin: 0 0 0.7em;
  padding: 10px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  overflow-x: auto;
  font-size: 12px;
}

.kb-md-preview code {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--bg-elevated);
  font-size: 0.92em;
}

.kb-md-preview pre code {
  padding: 0;
  background: transparent;
}

.kb-preview-empty {
  color: var(--text-muted);
  font-size: 12.5px;
  padding: 16px 0;
  text-align: center;
}

.kb-wikilink-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 7px;
  margin: 0 1px;
  border-radius: 999px;
  border: 1px solid var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-text, var(--accent));
  font-size: 0.92em;
  font-weight: 500;
  line-height: 1.55;
  vertical-align: baseline;
  cursor: pointer;
}

.kb-wikilink-pill:hover {
  border-color: var(--accent);
}

.kb-wikilink-pill.is-missing {
  border-style: dashed;
  border-color: var(--warning-border, var(--warning));
  background: var(--warning-soft, var(--bg-elevated));
  color: var(--warning);
}

.kb-wikilink-pill.is-missing:hover {
  border-color: var(--warning);
}

.kb-editor-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  flex-shrink: 0;
}

.kb-editor-actions-group {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.kb-dirty-indicator {
  font-size: 11px;
  color: var(--warning);
  font-weight: 500;
}

.kb-backlinks-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  flex-shrink: 0;
  min-height: 38px;
}

.kb-backlinks-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-muted);
  white-space: nowrap;
}

.kb-backlinks-list {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  flex: 1 1 0;
  min-width: 0;
}

.kb-backlink-pill {
  height: 24px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text);
  font-size: 11.5px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}

.kb-backlink-pill:hover {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-text, var(--accent));
}

.kb-backlinks-empty {
  font-size: 11.5px;
  color: var(--text-muted);
}

/* ── Tab 2: Flashcards SM-2 ──────────────────────────────────────── */
.kb-cards-scroll {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-right: 2px;
}

.kb-stats-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  flex-shrink: 0;
}

.kb-stat-card {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.kb-stat-label {
  font-size: 11px;
  color: var(--text-muted);
}

.kb-stat-value {
  font-family: var(--font-mono);
  font-size: 20px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1.25;
  color: var(--text);
}

.kb-stat-value.is-warning {
  color: var(--warning);
}

.kb-stat-value.is-success {
  color: var(--success);
}

.kb-stat-value.is-accent {
  color: var(--accent-text, var(--accent));
}

.kb-cards-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.kb-cards-filter-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.kb-card-form {
  padding: 12px 14px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.kb-card-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.kb-form-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.kb-form-field.is-full {
  grid-column: 1 / -1;
}

.kb-form-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
}

.kb-review-stage {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
}

.kb-review-stage-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.kb-review-meta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--text-muted);
}

.kb-flashcard-scene {
  perspective: 1100px;
  width: 100%;
}

.kb-flashcard {
  position: relative;
  display: grid;
  grid-template-areas: "face";
  width: 100%;
  transform-style: preserve-3d;
  transition: transform 0.34s cubic-bezier(0.22, 1, 0.36, 1);
  cursor: pointer;
}

.kb-flashcard.is-flipped {
  transform: rotateY(180deg);
}

.kb-card-face {
  grid-area: face;
  backface-visibility: hidden;
  -webkit-backface-visibility: hidden;
  min-height: 204px;
  max-height: 310px;
  padding: 16px 20px;
  border-radius: 8px;
  border: 1px solid var(--border-strong, var(--border));
  background: var(--bg-canvas);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 12px;
  overflow-y: auto;
}

.kb-card-face-front:hover {
  border-color: var(--accent-border);
}

.kb-card-face-back {
  transform: rotateY(180deg);
  border-color: var(--accent-border);
  background: var(--bg-surface);
}

.kb-card-face-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.kb-face-tag {
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.05em;
  color: var(--text-muted);
}

.kb-face-tag.is-answer {
  color: var(--accent-text, var(--accent));
}

.kb-card-main-content {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 10px;
  font-size: 14.5px;
  line-height: 1.65;
  color: var(--text);
}

.kb-card-main-content .kb-md-preview {
  padding: 0;
  overflow: visible;
  font-size: 14.5px;
}

.kb-card-question-recap {
  font-size: 12px;
  color: var(--text-muted);
  padding-bottom: 8px;
  border-bottom: 1px dashed var(--border);
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.kb-card-hint-box {
  padding: 8px 11px;
  border-radius: 6px;
  border: 1px solid var(--warning-border, var(--warning));
  background: var(--warning-soft, var(--bg-elevated));
  color: var(--text);
  font-size: 12.5px;
}

.kb-card-face-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--text-muted);
}

.kb-grade-bar {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}

.kb-grade-btn {
  padding: 9px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  cursor: pointer;
}

.kb-grade-btn-top {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
}

.kb-grade-btn-sub {
  font-size: 11px;
  color: var(--text-muted);
  font-family: var(--font-mono);
}

.kb-grade-btn.tone-danger {
  border-color: var(--danger-border, var(--danger));
  color: var(--danger);
}
.kb-grade-btn.tone-danger:hover:not(:disabled) {
  background: var(--danger-soft, var(--bg-elevated));
  border-color: var(--danger);
}

.kb-grade-btn.tone-warning {
  border-color: var(--warning-border, var(--warning));
  color: var(--warning);
}
.kb-grade-btn.tone-warning:hover:not(:disabled) {
  background: var(--warning-soft, var(--bg-elevated));
  border-color: var(--warning);
}

.kb-grade-btn.tone-accent {
  border-color: var(--accent-border);
  color: var(--accent-text, var(--accent));
}
.kb-grade-btn.tone-accent:hover:not(:disabled) {
  background: var(--accent-soft);
  border-color: var(--accent);
}

.kb-grade-btn.tone-success {
  border-color: var(--success-border, var(--success));
  color: var(--success);
}
.kb-grade-btn.tone-success:hover:not(:disabled) {
  background: var(--success-soft, var(--bg-elevated));
  border-color: var(--success);
}

.kb-celebrate-box {
  padding: 26px 18px;
  border-radius: 8px;
  border: 1px solid var(--success-border, var(--border));
  background: var(--bg-canvas);
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 8px;
}

.kb-celebrate-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
}

.kb-celebrate-sub {
  font-size: 12.5px;
  color: var(--text-muted);
  max-width: 440px;
}

.kb-cards-list-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.kb-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.kb-section-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
}

.kb-card-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
}

.kb-card-row-main {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.kb-card-row-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
}

.kb-card-row-front {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.kb-card-row-back {
  font-size: 11.5px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kb-card-row-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.kb-pill {
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-muted);
  font-size: 10.5px;
  font-weight: 500;
  white-space: nowrap;
}

.kb-pill.is-due {
  border-color: var(--warning-border, var(--warning));
  background: var(--warning-soft, var(--bg-elevated));
  color: var(--warning);
}

.kb-pill.is-mastered {
  border-color: var(--success-border, var(--success));
  background: var(--success-soft, var(--bg-elevated));
  color: var(--success);
}

/* ── Tab 3: Knowledge Graph ──────────────────────────────────────── */
.kb-graph-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  flex-shrink: 0;
}

.kb-graph-legend {
  display: inline-flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--text-muted);
}

.kb-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.kb-legend-line {
  width: 22px;
  height: 0;
  border-top: 2px solid var(--accent);
}

.kb-legend-line.is-dashed {
  border-top-style: dashed;
  border-top-color: var(--text-muted);
}

.kb-graph-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-muted);
  cursor: pointer;
  user-select: none;
}

.kb-graph-check input {
  accent-color: var(--accent);
}

.kb-graph-stage {
  flex: 1 1 0;
  min-height: 300px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  position: relative;
}

.kb-graph-svg {
  width: 100%;
  height: 100%;
  max-height: 100%;
  display: block;
}

.kb-graph-node {
  cursor: pointer;
  transition: opacity 0.14s ease;
}

.kb-graph-node:focus {
  outline: none;
}

.kb-graph-edge {
  transition: opacity 0.14s ease, stroke-width 0.14s ease;
}

.kb-graph-stage.has-hover .kb-graph-node:not(.is-highlighted) {
  opacity: 0.34;
}

.kb-graph-stage.has-hover .kb-graph-edge:not(.is-highlighted) {
  opacity: 0.14;
}

.kb-graph-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  font-size: 12px;
  color: var(--text-muted);
  flex-shrink: 0;
}

.kb-empty-state {
  padding: 26px 16px;
  border-radius: 8px;
  border: 1px dashed var(--border-strong, var(--border));
  background: var(--bg-canvas);
  text-align: center;
  color: var(--text-muted);
  font-size: 12.5px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

@media (prefers-reduced-motion: reduce) {
  .kb-flashcard {
    transition: none;
  }
}

@media (max-width: 860px) {
  .kb-notes-layout {
    grid-template-columns: 1fr;
    grid-template-rows: 210px minmax(0, 1fr);
  }

  .kb-editor-workspace {
    grid-template-columns: 1fr;
  }

  .kb-stats-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .kb-grade-bar {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .kb-card-form-grid {
    grid-template-columns: 1fr;
  }
}
`;

function ensureKnowledgeStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(STYLE_ELEMENT_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = KNOWLEDGE_MODAL_CSS;
  document.head.appendChild(style);
}

function safeToast(message, type = 'info', durationMs = 2600) {
  try {
    if (typeof showToast === 'function') {
      showToast(message, type, durationMs);
    }
  } catch {
    // Ignore toast failures in minimal/headless test environments.
  }
}

function encodeId(id) {
  return encodeURIComponent(String(id ?? ''));
}

function buildQuery(params) {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== '') {
      qs.set(key, String(value));
    }
  }
  const str = qs.toString();
  return str ? `?${str}` : '';
}

async function fallbackRequestJson(url, { method = 'GET', body } = {}) {
  const response = await fetch(url, {
    method,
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
    err.data = data;
    throw err;
  }
  return data;
}

function createApiAdapter(apiClient) {
  const client = apiClient && typeof apiClient === 'object' ? apiClient : {};
  return {
    listKbNotes: ({ query, tag } = {}) =>
      typeof client.listKbNotes === 'function'
        ? client.listKbNotes({ query, tag })
        : fallbackRequestJson(
            `/api/kb/notes${buildQuery({
              q: query || undefined,
              query: query || undefined,
              tag: tag || undefined,
            })}`
          ),
    saveKbNote: (payload) =>
      typeof client.saveKbNote === 'function'
        ? client.saveKbNote(payload)
        : fallbackRequestJson('/api/kb/notes', { method: 'POST', body: payload }),
    deleteKbNote: (id) =>
      typeof client.deleteKbNote === 'function'
        ? client.deleteKbNote(id)
        : fallbackRequestJson(`/api/kb/notes/${encodeId(id)}`, { method: 'DELETE' }),
    getKbGraph: () =>
      typeof client.getKbGraph === 'function'
        ? client.getKbGraph()
        : fallbackRequestJson('/api/kb/graph'),
    listKbCards: ({ deck, dueOnly } = {}) =>
      typeof client.listKbCards === 'function'
        ? client.listKbCards({ deck, dueOnly })
        : fallbackRequestJson(
            `/api/kb/cards${buildQuery({
              deck: deck || undefined,
              dueOnly: dueOnly ? '1' : undefined,
            })}`
          ),
    saveKbCard: (payload) =>
      typeof client.saveKbCard === 'function'
        ? client.saveKbCard(payload)
        : fallbackRequestJson('/api/kb/cards', { method: 'POST', body: payload }),
    reviewKbCard: (id, quality) =>
      typeof client.reviewKbCard === 'function'
        ? client.reviewKbCard(id, quality)
        : fallbackRequestJson(`/api/kb/cards/${encodeId(id)}/review`, {
            method: 'POST',
            body: { quality },
          }),
    deleteKbCard: (id) =>
      typeof client.deleteKbCard === 'function'
        ? client.deleteKbCard(id)
        : fallbackRequestJson(`/api/kb/cards/${encodeId(id)}`, { method: 'DELETE' }),
  };
}

function extractErrorMessage(err, fallback = '请求失败') {
  const data = err?.data && typeof err.data === 'object' ? err.data : null;
  const msg = String(err?.message || data?.error || data?.message || fallback).trim();
  return msg || fallback;
}

function parseTimestampMs(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return null;
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const num = Number(raw);
  if (Number.isFinite(num) && /^\d+(\.\d+)?$/.test(String(raw).trim())) {
    if (num <= 0) return null;
    return num < 1e12 ? num * 1000 : num;
  }
  const parsed = Date.parse(String(raw));
  return Number.isNaN(parsed) ? null : parsed;
}

function isSameLocalDay(msA, msB) {
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return false;
  const a = new Date(msA);
  const b = new Date(msB);
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function normalizeTags(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，\n]/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const cleaned = String(item ?? '').trim().replace(/^#+/, '').trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

function extractWikilinks(markdown) {
  const text = String(markdown ?? '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]+`/g, '');
  const seen = new Set();
  const links = [];
  const re = new RegExp(WIKILINK_RE.source, 'g');
  let match;
  while ((match = re.exec(text)) !== null) {
    const raw = String(match[1] || '').split('|')[0].trim();
    if (!raw) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    links.push(raw);
  }
  return links;
}

function normalizeNote(raw, fallbackIdx = 0) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const id = String(obj.id ?? obj.noteId ?? `note-${fallbackIdx}`).trim();
  const title = String(obj.title ?? obj.name ?? '未命名笔记').trim() || '未命名笔记';
  const content = String(obj.content ?? obj.body ?? obj.markdown ?? '');
  const tags = normalizeTags(obj.tags);
  const pinned = Boolean(obj.pinned ?? obj.isPinned ?? obj.is_pinned);
  const outlinks = Array.isArray(obj.outlinks ?? obj.links ?? obj.wikilinks)
    ? (obj.outlinks ?? obj.links ?? obj.wikilinks)
        .map((item) => (typeof item === 'string' ? item : item?.title || item?.target || ''))
        .map((s) => String(s).trim())
        .filter(Boolean)
    : extractWikilinks(content);
  const backlinksRaw = Array.isArray(obj.backlinks) ? obj.backlinks : [];
  const backlinks = backlinksRaw
    .map((item) => {
      if (typeof item === 'string') return { id: '', title: item.trim() };
      if (item && typeof item === 'object') {
        return {
          id: String(item.id ?? item.noteId ?? '').trim(),
          title: String(item.title ?? item.name ?? '').trim(),
        };
      }
      return null;
    })
    .filter((b) => b && (b.id || b.title));
  const rawCount = Number(obj.backlinkCount ?? obj.backlinksCount ?? obj.backlink_count);
  const backlinkCount =
    Number.isFinite(rawCount) && rawCount >= 0 ? Math.floor(rawCount) : backlinks.length;
  const updatedAt = parseTimestampMs(
    obj.updatedAt ?? obj.updated_at ?? obj.createdAt ?? obj.created_at
  );
  return {
    id,
    title,
    content,
    tags,
    pinned,
    outlinks,
    backlinks,
    backlinkCount,
    updatedAt,
  };
}

function extractNotesList(res) {
  const arr = Array.isArray(res)
    ? res
    : Array.isArray(res?.notes)
      ? res.notes
      : Array.isArray(res?.items)
        ? res.items
        : Array.isArray(res?.data)
          ? res.data
          : [];
  return arr.map((item, idx) => normalizeNote(item, idx)).filter((n) => n.id);
}

function normalizeCard(raw, fallbackIdx = 0) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const id = String(obj.id ?? obj.cardId ?? `card-${fallbackIdx}`).trim();
  const deck = String(obj.deck ?? obj.deckName ?? obj.deck_name ?? DEFAULT_DECK).trim() || DEFAULT_DECK;
  const front = String(obj.front ?? obj.question ?? '').trim();
  const back = String(obj.back ?? obj.answer ?? '').trim();
  const hint = String(obj.hint ?? '').trim();
  const noteId = obj.noteId ?? obj.note_id ?? null;
  const repetitionsRaw = Number(obj.repetitions ?? obj.reps ?? 0);
  const repetitions = Number.isFinite(repetitionsRaw) && repetitionsRaw >= 0 ? Math.floor(repetitionsRaw) : 0;
  const intervalRaw = Number(obj.interval ?? obj.intervalDays ?? obj.interval_days ?? 0);
  const interval = Number.isFinite(intervalRaw) && intervalRaw >= 0 ? intervalRaw : 0;
  const efRaw = Number(obj.easeFactor ?? obj.ease_factor ?? obj.ef ?? 2.5);
  const easeFactor = Number.isFinite(efRaw) && efRaw >= 1.3 ? efRaw : 2.5;
  const dueAt = parseTimestampMs(
    obj.dueAt ?? obj.due_at ?? obj.nextReviewAt ?? obj.next_review_at
  );
  const lastReviewedAt = parseTimestampMs(
    obj.lastReviewedAt ?? obj.last_reviewed_at ?? obj.reviewedAt ?? obj.reviewed_at
  );
  const explicitDue =
    typeof obj.isDue === 'boolean'
      ? obj.isDue
      : typeof obj.due === 'boolean'
        ? obj.due
        : null;
  return {
    id,
    deck,
    front,
    back,
    hint,
    noteId,
    repetitions,
    interval,
    easeFactor,
    dueAt,
    lastReviewedAt,
    explicitDue,
  };
}

function isCardDue(card, nowMs = Date.now()) {
  if (!card) return false;
  if (typeof card.explicitDue === 'boolean') return card.explicitDue;
  if (card.dueAt === null || card.dueAt === undefined) return true;
  return card.dueAt <= nowMs;
}

function isCardMastered(card) {
  if (!card) return false;
  return card.repetitions >= 2 && card.interval >= 6;
}

function previewSm2NextIntervalDays(card, quality) {
  const reps = card?.repetitions || 0;
  const interval = card?.interval || 0;
  const ef = card?.easeFactor || 2.5;
  if (quality < 3) return 1;
  let nextInterval;
  if (reps === 0) {
    nextInterval = 1;
  } else if (reps === 1) {
    nextInterval = 6;
  } else {
    nextInterval = Math.max(1, Math.round(interval * ef));
  }
  if (quality === 3) {
    nextInterval = Math.max(1, Math.round(nextInterval * 0.8));
  } else if (quality === 5) {
    nextInterval = Math.max(nextInterval + 1, Math.round(nextInterval * 1.3));
  }
  return nextInterval;
}

function formatDueBadge(card, nowMs = Date.now()) {
  if (isCardDue(card, nowMs)) return { text: '待复习', cls: 'is-due' };
  const diffDays = Math.max(1, Math.ceil((card.dueAt - nowMs) / 86400000));
  if (isCardMastered(card)) return { text: `已掌握 · ${diffDays}天后`, cls: 'is-mastered' };
  return { text: `${diffDays}天后复习`, cls: '' };
}

function normalizeCardsResponse(res) {
  const obj = res && typeof res === 'object' ? res : {};
  const rawCards = Array.isArray(res)
    ? res
    : Array.isArray(obj.cards)
      ? obj.cards
      : Array.isArray(obj.items)
        ? obj.items
        : Array.isArray(obj.data)
          ? obj.data
          : [];
  const cards = rawCards.map((item, idx) => normalizeCard(item, idx)).filter((c) => c.id);
  const rawStats =
    (obj.stats && typeof obj.stats === 'object' && obj.stats) ||
    (obj.summary && typeof obj.summary === 'object' && obj.summary) ||
    null;
  const rawDecks = Array.isArray(obj.decks) ? obj.decks : [];
  return { cards, rawStats, rawDecks };
}

function normalizeGraphResponse(res) {
  const obj = res && typeof res === 'object' ? res : {};
  const rawNodes = Array.isArray(obj.nodes) ? obj.nodes : [];
  const rawEdges = Array.isArray(obj.edges)
    ? obj.edges
    : Array.isArray(obj.links)
      ? obj.links
      : [];

  const nodes = rawNodes
    .map((n, idx) => {
      if (!n || typeof n !== 'object') return null;
      const id = String(n.id ?? n.noteId ?? `node-${idx}`).trim();
      const title = String(n.title ?? n.label ?? n.name ?? id).trim() || id;
      const tags = normalizeTags(n.tags);
      const pinned = Boolean(n.pinned ?? n.isPinned);
      const rawDegree = Number(n.degree ?? n.connections ?? n.weight ?? 0);
      return {
        id,
        title,
        tags,
        pinned,
        baseDegree: Number.isFinite(rawDegree) && rawDegree >= 0 ? rawDegree : 0,
      };
    })
    .filter(Boolean);

  const byId = new Map();
  const byTitle = new Map();
  for (const n of nodes) {
    byId.set(n.id, n.id);
    byTitle.set(n.title.toLowerCase(), n.id);
  }

  const resolveEndpoint = (val) => {
    const str = String(val ?? '').trim();
    if (!str) return null;
    if (byId.has(str)) return byId.get(str);
    const lower = str.toLowerCase();
    if (byTitle.has(lower)) return byTitle.get(lower);
    return null;
  };

  const edgeSeen = new Set();
  const edges = [];
  for (const e of rawEdges) {
    if (!e || typeof e !== 'object') continue;
    const source = resolveEndpoint(e.source ?? e.from ?? e.fromId);
    const target = resolveEndpoint(e.target ?? e.to ?? e.toId);
    if (!source || !target || source === target) continue;
    const rawType = String(e.type ?? e.kind ?? e.relation ?? 'wiki').toLowerCase();
    const type = rawType.includes('tag') ? 'tag' : 'wiki';
    const pairKey =
      type === 'tag'
        ? `${type}:${source < target ? `${source}\0${target}` : `${target}\0${source}`}`
        : `${type}:${source}\0${target}`;
    if (edgeSeen.has(pairKey)) continue;
    edgeSeen.add(pairKey);
    edges.push({
      source,
      target,
      type,
      label: String(e.label ?? e.tag ?? '').trim(),
    });
  }

  return { nodes, edges };
}

function createSvgEl(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) {
      node.setAttribute(k, String(v));
    }
  }
  if (text !== null && text !== undefined) {
    node.textContent = String(text);
  }
  return node;
}

function createPinIconSvg(size = 13) {
  const svg = createSvgEl('svg', {
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });
  svg.appendChild(
    createSvgEl('path', {
      d: 'M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z',
    })
  );
  return svg;
}

function createCheckBadgeSvg(size = 36) {
  const svg = createSvgEl('svg', {
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'var(--success)',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });
  svg.appendChild(createSvgEl('circle', { cx: '12', cy: '12', r: '9' }));
  svg.appendChild(createSvgEl('path', { d: 'm8.5 12.5 2.4 2.4 4.8-5.2' }));
  return svg;
}

function truncateText(text, maxLen = 18) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Replace `[[Title]]` occurrences inside parsed text nodes (skipping code/pre/links)
 * with strictly XSS-safe `<button class="kb-wikilink-pill">` elements.
 */
function transformWikilinksInNode(root, doc, existingTitles) {
  const SKIP_TAGS = new Set(['CODE', 'PRE', 'A', 'BUTTON', 'SCRIPT', 'STYLE']);
  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 1) {
      if (SKIP_TAGS.has(node.tagName)) return;
      for (const child of Array.from(node.childNodes)) {
        walk(child);
      }
      return;
    }
    if (node.nodeType !== 3) return;
    const text = node.nodeValue || '';
    if (!text.includes('[[')) return;

    const re = new RegExp(WIKILINK_RE.source, 'g');
    let lastIndex = 0;
    let match;
    let hasMatch = false;
    const frag = doc.createDocumentFragment();

    while ((match = re.exec(text)) !== null) {
      hasMatch = true;
      if (match.index > lastIndex) {
        frag.appendChild(doc.createTextNode(text.slice(lastIndex, match.index)));
      }
      const rawInner = String(match[1] || '');
      const pipeIdx = rawInner.indexOf('|');
      const target = (pipeIdx >= 0 ? rawInner.slice(0, pipeIdx) : rawInner).trim();
      const display = (pipeIdx >= 0 ? rawInner.slice(pipeIdx + 1) : rawInner).trim() || target;

      if (target) {
        const exists = existingTitles ? existingTitles.has(target.toLowerCase()) : false;
        const pill = doc.createElement('button');
        pill.type = 'button';
        pill.className = `kb-wikilink-pill${exists ? ' is-existing' : ' is-missing'}`;
        pill.setAttribute('data-wiki-target', target);
        pill.title = exists
          ? `跳转至笔记「${target}」`
          : `笔记「${target}」尚未存在，点击创建`;
        pill.textContent = display;
        frag.appendChild(pill);
      } else {
        frag.appendChild(doc.createTextNode(match[0]));
      }
      lastIndex = re.lastIndex;
    }

    if (!hasMatch) return;
    if (lastIndex < text.length) {
      frag.appendChild(doc.createTextNode(text.slice(lastIndex)));
    }
    node.parentNode?.replaceChild(frag, node);
  };

  walk(root);
}

/**
 * Safely render Markdown via `renderMarkdown` + `DOMParser` + `document.importNode` (zero unsafe DOM injection).
 */
function mountSafeMarkdown(
  container,
  markdownText,
  { enableWikilinks = false, existingTitles = null, onWikiClick = null, emptyText = '暂无内容可预览…' } = {}
) {
  container.replaceChildren();
  const src = String(markdownText ?? '');
  if (!src.trim()) {
    const empty = document.createElement('div');
    empty.className = 'kb-preview-empty';
    empty.textContent = emptyText;
    container.appendChild(empty);
    return;
  }

  const html = renderMarkdown(src);
  if (typeof DOMParser === 'undefined') {
    const fallback = document.createElement('div');
    fallback.style.whiteSpace = 'pre-wrap';
    fallback.textContent = src;
    container.appendChild(fallback);
    return;
  }

  const parsed = new DOMParser().parseFromString(html, 'text/html');
  for (const unsafe of Array.from(parsed.body.querySelectorAll('script, iframe, object, embed, style'))) {
    unsafe.remove();
  }

  if (enableWikilinks) {
    transformWikilinksInNode(parsed.body, parsed, existingTitles);
  }

  const frag = document.createDocumentFragment();
  for (const child of Array.from(parsed.body.childNodes)) {
    frag.appendChild(document.importNode(child, true));
  }
  container.appendChild(frag);

  if (enableWikilinks && typeof onWikiClick === 'function') {
    for (const pill of container.querySelectorAll('button.kb-wikilink-pill')) {
      pill.addEventListener('click', (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        const target = pill.getAttribute('data-wiki-target') || '';
        if (target) onWikiClick(target);
      });
    }
  }
}

function isEditableTarget(target) {
  if (!target || !(target instanceof Element)) return false;
  if (target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
    return true;
  }
  return Boolean(target.isContentEditable);
}

/**
 * Pure-JS radial + force-relaxed layout on a 760x400 canvas.
 */
function computeKnowledgeGraphLayout(nodes, edges, width = 760, height = 400, seedOffset = 0) {
  const cx = width / 2;
  const cy = height / 2;
  const degreeMap = new Map();
  for (const n of nodes) degreeMap.set(n.id, n.baseDegree || 0);
  for (const e of edges) {
    degreeMap.set(e.source, (degreeMap.get(e.source) || 0) + 1);
    degreeMap.set(e.target, (degreeMap.get(e.target) || 0) + 1);
  }

  const dense = nodes.length > 18;
  const positioned = nodes.map((n) => {
    const degree = degreeMap.get(n.id) || 0;
    const label = truncateText(n.title, dense ? 13 : 16);
    const estTextW = Math.min(dense ? 114 : 148, Math.max(54, label.length * (dense ? 7.6 : 8.6) + 16));
    const pillW = Math.round(estTextW + Math.min(26, degree * 4));
    const pillH = Math.round((dense ? 24 : 28) + Math.min(10, degree * 1.8));
    return {
      ...n,
      degree,
      label,
      w: pillW,
      h: pillH,
      x: cx,
      y: cy,
      vx: 0,
      vy: 0,
    };
  });

  if (positioned.length === 0) return { positioned, byId: new Map() };
  if (positioned.length === 1) {
    positioned[0].x = cx;
    positioned[0].y = cy;
    return { positioned, byId: new Map([[positioned[0].id, positioned[0]]]) };
  }

  // Radial concentric seeding sorted by degree (hubs near center, leaves on outer ring)
  const ordered = [...positioned].sort(
    (a, b) => b.degree - a.degree || a.title.localeCompare(b.title)
  );
  const total = ordered.length;
  ordered.forEach((node, idx) => {
    const ringRatio = total <= 6 ? 0.62 : 0.22 + (idx / Math.max(1, total - 1)) * 0.72;
    const angle = idx * 2.399963229728653 + seedOffset * 0.65; // Golden angle
    node.x = cx + Math.cos(angle) * (width * 0.36) * ringRatio;
    node.y = cy + Math.sin(angle) * (height * 0.37) * ringRatio;
  });

  const byId = new Map(positioned.map((n) => [n.id, n]));
  const iterations = Math.min(110, Math.max(55, positioned.length * 4));
  const area = width * height;
  const idealDist = Math.sqrt(area / Math.max(2, positioned.length)) * 0.78;

  for (let step = 0; step < iterations; step += 1) {
    const cooling = 1 - step / (iterations + 6);
    for (const n of positioned) {
      n.vx = 0;
      n.vy = 0;
    }

    // Pairwise repulsion with pill bounding-box awareness
    for (let i = 0; i < positioned.length; i += 1) {
      const a = positioned[i];
      for (let j = i + 1; j < positioned.length; j += 1) {
        const b = positioned[j];
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        let distSq = dx * dx + dy * dy;
        if (distSq < 1) {
          dx = ((i - j) % 2 === 0 ? 1 : -1) * 1.5;
          dy = ((i + j) % 2 === 0 ? 1 : -1) * 1.5;
          distSq = dx * dx + dy * dy;
        }
        const dist = Math.sqrt(distSq);
        const minSepX = (a.w + b.w) * 0.54 + 14;
        const minSepY = (a.h + b.h) * 0.62 + 12;
        const overlapBoost =
          Math.abs(dx) < minSepX && Math.abs(dy) < minSepY ? 2.4 : 1.0;
        const force = ((idealDist * idealDist) / distSq) * 0.12 * overlapBoost;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }
    }

    // Spring attraction along edges (wiki stronger than tag)
    for (const e of edges) {
      const a = byId.get(e.source);
      const b = byId.get(e.target);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      const targetLen = e.type === 'wiki' ? Math.max(115, idealDist * 0.85) : Math.max(145, idealDist * 1.15);
      const stiffness = e.type === 'wiki' ? 0.065 : 0.028;
      const pull = (dist - targetLen) * stiffness;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      a.vx += fx;
      a.vy += fy;
      b.vx -= fx;
      b.vy -= fy;
    }

    // Gentle elliptical gravity toward center + clamped displacement
    const maxMove = 18 * cooling + 2;
    for (const n of positioned) {
      n.vx += (cx - n.x) * 0.018;
      n.vy += (cy - n.y) * 0.032;
      const mag = Math.sqrt(n.vx * n.vx + n.vy * n.vy);
      if (mag > maxMove) {
        n.vx = (n.vx / mag) * maxMove;
        n.vy = (n.vy / mag) * maxMove;
      }
      const padX = Math.max(54, n.w / 2 + 14);
      const padY = Math.max(28, n.h / 2 + 14);
      n.x = Math.max(padX, Math.min(width - padX, n.x + n.vx));
      n.y = Math.max(padY, Math.min(height - padY, n.y + n.vy));
    }
  }

  return { positioned, byId };
}

function buildFlashcardPromptFromNote(note) {
  const title = String(note?.title || '未命名笔记').trim();
  const tags = Array.isArray(note?.tags) && note.tags.length ? note.tags.join(', ') : '无';
  const content = String(note?.content || '').trim();
  const snippet = content.length > 4200 ? `${content.slice(0, 4200)}\n…（已截断）` : content;
  const deck = (Array.isArray(note?.tags) && note.tags[0]) || title || DEFAULT_DECK;

  return [
    `请根据我知识库中的笔记《${title}》，提炼 5～8 张高质量的 SM-2 抽认卡（Q&A Flashcards）。`,
    `要求：`,
    `1. 每张卡片包含：卡组（deck，建议「${deck}」）、正面问题（front，聚焦单一核心概念/原理/易错点）、背面答案（back，精炼准确，可含简短公式或代码）、可选提示（hint）。`,
    `2. 优先覆盖概念区分、边界条件、因果机制与实战应用，避免空泛背诵题。`,
    `3. 如果当前环境支持知识库抽认卡保存工具，请直接帮我批量写入抽认卡库并汇报已创建的卡片列表；否则请按清晰结构输出，方便我录入。`,
    ``,
    `---`,
    `笔记标题：${title}`,
    `标签：${tags}`,
    `笔记正文：`,
    snippet || '（正文为空，请根据标题整理核心概念抽认卡）',
  ].join('\n');
}

/**
 * Initialize Knowledge Studio Modal (Bi-directional Notes, SM-2 Flashcards & Knowledge Graph).
 *
 * @param {Object} [options]
 * @param {(opts: { id: string, title: string, type: string, onCleanup?: () => void }) => { overlay: HTMLElement, body: HTMLElement, isOpen?: () => boolean, close?: () => void }} [options.openAgentModal]
 * @param {Record<string, any>} [options.apiClient]
 * @param {(prompt: string, meta?: { note?: any }) => void} [options.onAskQ]
 * @returns {{ openKnowledgeModal: (opts?: { tab?: 'notes' | 'cards' | 'graph' }) => any }}
 */
export function initKnowledgeModal({ openAgentModal, apiClient, onAskQ } = {}) {
  const api = createApiAdapter(apiClient);

  /**
   * Open the Knowledge Studio modal.
   * @param {{ tab?: 'notes' | 'cards' | 'graph' }} [opts]
   */
  function openKnowledgeModal({ tab = 'notes' } = {}) {
    if (typeof openAgentModal !== 'function') {
      return null;
    }

    ensureKnowledgeStyles();

    let activeTab = tab === 'cards' || tab === 'graph' ? tab : 'notes';
    let disposed = false;
    let bannerError = null;

    // --- Notes State ---
    let notes = [];
    let allNotesIndex = new Map(); // id -> note (for backlink resolution & wikilink lookup)
    let notesLoading = false;
    let notesSaving = false;
    let notesLoadSeq = 0;
    let searchQuery = '';
    let activeTagFilter = '';
    let selectedNoteId = null;
    let editorMode = 'split'; // 'split' | 'edit' | 'preview'
    let draft = { title: '', tagsText: '', content: '', pinned: false };
    let isDirty = false;
    let pendingWikiCreate = null; // string | null
    let confirmDeleteNote = false;
    let confirmDeleteNoteTimer = null;
    let searchDebounceTimer = null;

    // --- Flashcards State ---
    let cards = [];
    let allKnownDecks = [];
    let serverCardStats = null;
    let cardsLoading = false;
    let cardsLoadedOnce = false;
    let cardsLoadSeq = 0;
    let selectedDeck = '';
    let showAddCardForm = false;
    let savingCard = false;
    let reviewingCard = false;
    let currentReviewCardId = null;
    let isCardFlipped = false;
    let showCardHint = false;
    let sessionReviewedIds = new Set();
    let confirmDeleteCardIds = new Set();
    const confirmCardTimers = new Map();
    const deletingCardIds = new Set();

    // --- Graph State ---
    let graphData = null;
    let graphLoading = false;
    let graphStale = true;
    let graphLoadSeq = 0;
    let showTagEdges = true;
    let graphLayoutSeed = 0;

    let keydownHandler = null;

    const clearNoteConfirmTimer = () => {
      if (confirmDeleteNoteTimer) {
        clearTimeout(confirmDeleteNoteTimer);
        confirmDeleteNoteTimer = null;
      }
      confirmDeleteNote = false;
    };

    const clearAllTimers = () => {
      clearNoteConfirmTimer();
      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }
      for (const timer of confirmCardTimers.values()) {
        clearTimeout(timer);
      }
      confirmCardTimers.clear();
      confirmDeleteCardIds.clear();
    };

    const modal = openAgentModal({
      id: 'knowledge-modal-overlay',
      title: '知识库与抽认卡 · 第二大脑工作室',
      type: 'knowledge-studio',
      onCleanup: () => {
        disposed = true;
        clearAllTimers();
        if (keydownHandler) {
          document.removeEventListener('keydown', keydownHandler);
          keydownHandler = null;
        }
      },
    });

    if (!modal || !modal.body) {
      return null;
    }

    const dialogEl = modal.overlay?.querySelector?.('.agent-modal-dialog');
    if (dialogEl) {
      dialogEl.classList.add('knowledge-modal-dialog');
    }

    const isStillOpen = () =>
      !disposed && (typeof modal.isOpen !== 'function' || modal.isOpen());

    const closeModal = () => {
      if (!isStillOpen()) return;
      if (typeof modal.close === 'function') {
        modal.close();
        return;
      }
      const closeBtn = modal.overlay?.querySelector?.('.modal-close-btn');
      if (closeBtn && typeof closeBtn.click === 'function') {
        closeBtn.click();
        return;
      }
      modal.overlay?.click?.();
    };

    // =========================================================================
    // Topbar & Error Banner
    // =========================================================================
    const topbar = document.createElement('div');
    topbar.className = 'kb-topbar';

    const tabList = document.createElement('div');
    tabList.className = 'kb-tablist';
    tabList.setAttribute('role', 'tablist');
    tabList.setAttribute('aria-label', '知识库功能切换');

    const makeTabBtn = (tabKey, label) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'kb-tab-btn';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('data-kb-tab', tabKey);
      const textEl = document.createElement('span');
      textEl.textContent = label;
      const badgeEl = document.createElement('span');
      badgeEl.className = 'kb-tab-count';
      badgeEl.textContent = '0';
      btn.append(textEl, badgeEl);
      btn.addEventListener('click', () => switchTab(tabKey));
      return { btn, badgeEl };
    };

    const notesTab = makeTabBtn('notes', '双链笔记');
    const cardsTab = makeTabBtn('cards', '抽认卡复习');
    const graphTab = makeTabBtn('graph', '知识图谱');
    tabList.append(notesTab.btn, cardsTab.btn, graphTab.btn);

    const topbarActions = document.createElement('div');
    topbarActions.className = 'kb-topbar-actions';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'kb-btn kb-btn-sm';
    refreshBtn.textContent = '刷新';
    refreshBtn.addEventListener('click', () => {
      if (activeTab === 'notes') void loadNotes();
      else if (activeTab === 'cards') void loadCards();
      else if (activeTab === 'graph') void loadGraph({ force: true });
    });
    topbarActions.appendChild(refreshBtn);

    topbar.append(tabList, topbarActions);

    const bannerSlot = document.createElement('div');
    bannerSlot.className = 'kb-banner-slot';
    bannerSlot.hidden = true;

    const renderBanner = () => {
      if (!isStillOpen()) return;
      bannerSlot.replaceChildren();
      if (!bannerError) {
        bannerSlot.hidden = true;
        return;
      }
      bannerSlot.hidden = false;
      const box = document.createElement('div');
      box.className = 'kb-error-banner';
      box.setAttribute('role', 'alert');

      const msg = document.createElement('span');
      msg.textContent = bannerError;

      const dismissBtn = document.createElement('button');
      dismissBtn.type = 'button';
      dismissBtn.className = 'kb-btn kb-btn-sm kb-btn-danger';
      dismissBtn.textContent = '关闭';
      dismissBtn.addEventListener('click', () => {
        bannerError = null;
        renderBanner();
      });

      box.append(msg, dismissBtn);
      bannerSlot.appendChild(box);
    };

    const setBannerError = (msg) => {
      bannerError = msg ? String(msg) : null;
      renderBanner();
    };

    // =========================================================================
    // Tab 1: Bi-directional Notes DOM
    // =========================================================================
    const notesPanel = document.createElement('div');
    notesPanel.className = 'kb-panel';
    notesPanel.setAttribute('role', 'tabpanel');

    const notesLayout = document.createElement('div');
    notesLayout.className = 'kb-notes-layout';

    // Left rail
    const notesRail = document.createElement('div');
    notesRail.className = 'kb-notes-rail';

    const railHead = document.createElement('div');
    railHead.className = 'kb-rail-head';

    const railSearchRow = document.createElement('div');
    railSearchRow.className = 'kb-rail-search-row';

    const noteSearchInput = document.createElement('input');
    noteSearchInput.type = 'search';
    noteSearchInput.className = 'kb-input';
    noteSearchInput.placeholder = '搜索笔记标题、内容…';
    noteSearchInput.setAttribute('aria-label', '搜索双链笔记');

    const newNoteBtn = document.createElement('button');
    newNoteBtn.type = 'button';
    newNoteBtn.className = 'kb-btn kb-btn-primary';
    newNoteBtn.textContent = '+ 新建笔记';

    railSearchRow.append(noteSearchInput, newNoteBtn);

    const activeTagBar = document.createElement('div');
    activeTagBar.className = 'kb-active-tag-bar';
    activeTagBar.hidden = true;

    railHead.append(railSearchRow, activeTagBar);

    const noteListEl = document.createElement('div');
    noteListEl.className = 'kb-note-list';

    notesRail.append(railHead, noteListEl);

    // Right editor pane
    const editorPane = document.createElement('div');
    editorPane.className = 'kb-note-editor-pane';

    const editorHeader = document.createElement('div');
    editorHeader.className = 'kb-editor-header';

    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'kb-input kb-title-input';
    titleInput.placeholder = '输入笔记标题…';
    titleInput.setAttribute('aria-label', '笔记标题');

    const pinToggleBtn = document.createElement('button');
    pinToggleBtn.type = 'button';
    pinToggleBtn.className = 'kb-btn';
    pinToggleBtn.setAttribute('aria-pressed', 'false');

    const modeSwitch = document.createElement('div');
    modeSwitch.className = 'kb-mode-switch';
    modeSwitch.setAttribute('role', 'group');
    modeSwitch.setAttribute('aria-label', '编辑器视图模式');

    const modeButtons = new Map();
    for (const m of [
      { id: 'split', label: '分栏' },
      { id: 'edit', label: '编辑' },
      { id: 'preview', label: '预览' },
    ]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'kb-mode-btn';
      btn.textContent = m.label;
      btn.addEventListener('click', () => {
        editorMode = m.id;
        syncEditorMode();
      });
      modeButtons.set(m.id, btn);
      modeSwitch.appendChild(btn);
    }

    editorHeader.append(titleInput, pinToggleBtn, modeSwitch);

    const editorMetaRow = document.createElement('div');
    editorMetaRow.className = 'kb-editor-meta-row';

    const tagsInput = document.createElement('input');
    tagsInput.type = 'text';
    tagsInput.className = 'kb-input kb-tags-input';
    tagsInput.placeholder = '标签（逗号分隔，例如：架构, SM-2, 复习）';
    tagsInput.setAttribute('aria-label', '笔记标签');

    const editorHint = document.createElement('span');
    editorHint.className = 'kb-editor-hint';
    editorHint.textContent = '使用 [[双链标题]] 建立反向链接 · Ctrl+S 保存';

    editorMetaRow.append(tagsInput, editorHint);

    const wikiCreateSlot = document.createElement('div');
    wikiCreateSlot.hidden = true;

    const editorWorkspace = document.createElement('div');
    editorWorkspace.className = 'kb-editor-workspace';

    const editCol = document.createElement('div');
    editCol.className = 'kb-editor-col';
    const editColLabel = document.createElement('div');
    editColLabel.className = 'kb-col-label';
    editColLabel.textContent = 'Markdown 编辑';
    const contentTextarea = document.createElement('textarea');
    contentTextarea.className = 'kb-textarea kb-md-textarea';
    contentTextarea.placeholder =
      '在这里记录你的思考、学习总结或架构笔记…\n\n支持 Markdown 与 [[双链标题]] 互链。';
    contentTextarea.setAttribute('aria-label', '笔记 Markdown 内容');
    editCol.append(editColLabel, contentTextarea);

    const previewCol = document.createElement('div');
    previewCol.className = 'kb-editor-col';
    const previewColLabel = document.createElement('div');
    previewColLabel.className = 'kb-col-label';
    const previewColTitle = document.createElement('span');
    previewColTitle.textContent = '实时预览（点击 [[双链]] 可跳转）';
    const previewLinkCount = document.createElement('span');
    previewColLabel.append(previewColTitle, previewLinkCount);
    const previewHost = document.createElement('div');
    previewHost.className = 'kb-md-preview';
    previewCol.append(previewColLabel, previewHost);

    editorWorkspace.append(editCol, previewCol);

    const editorActions = document.createElement('div');
    editorActions.className = 'kb-editor-actions';

    const actionsLeft = document.createElement('div');
    actionsLeft.className = 'kb-editor-actions-group';

    const saveNoteBtn = document.createElement('button');
    saveNoteBtn.type = 'button';
    saveNoteBtn.className = 'kb-btn kb-btn-primary';
    saveNoteBtn.textContent = '保存笔记';

    const deleteNoteBtn = document.createElement('button');
    deleteNoteBtn.type = 'button';
    deleteNoteBtn.className = 'kb-btn kb-btn-danger';
    deleteNoteBtn.textContent = '删除笔记';

    const dirtyBadge = document.createElement('span');
    dirtyBadge.className = 'kb-dirty-indicator';
    dirtyBadge.hidden = true;
    dirtyBadge.textContent = '● 有未保存修改';

    actionsLeft.append(saveNoteBtn, deleteNoteBtn, dirtyBadge);

    const actionsRight = document.createElement('div');
    actionsRight.className = 'kb-editor-actions-group';

    const askQFlashcardsBtn = document.createElement('button');
    askQFlashcardsBtn.type = 'button';
    askQFlashcardsBtn.className = 'kb-btn kb-btn-accent-ghost';
    askQFlashcardsBtn.textContent = '✨ 让 Q 从此笔记生成抽认卡';

    actionsRight.appendChild(askQFlashcardsBtn);
    editorActions.append(actionsLeft, actionsRight);

    const backlinksBar = document.createElement('div');
    backlinksBar.className = 'kb-backlinks-bar';

    editorPane.append(
      editorHeader,
      editorMetaRow,
      wikiCreateSlot,
      editorWorkspace,
      editorActions,
      backlinksBar
    );

    notesLayout.append(notesRail, editorPane);
    notesPanel.appendChild(notesLayout);

    // =========================================================================
    // Tab 2: Flashcards SM-2 DOM
    // =========================================================================
    const cardsPanel = document.createElement('div');
    cardsPanel.className = 'kb-panel';
    cardsPanel.setAttribute('role', 'tabpanel');

    const cardsScroll = document.createElement('div');
    cardsScroll.className = 'kb-cards-scroll';

    const statsGrid = document.createElement('div');
    statsGrid.className = 'kb-stats-grid';

    const makeStatCard = (label, tone = '') => {
      const card = document.createElement('div');
      card.className = 'kb-stat-card';
      const lbl = document.createElement('span');
      lbl.className = 'kb-stat-label';
      lbl.textContent = label;
      const val = document.createElement('span');
      val.className = `kb-stat-value${tone ? ` ${tone}` : ''}`;
      val.textContent = '0';
      card.append(lbl, val);
      return { card, val };
    };

    const statTotal = makeStatCard('总卡片');
    const statDue = makeStatCard('今日待复习', 'is-warning');
    const statMastered = makeStatCard('已掌握', 'is-success');
    const statReviewed = makeStatCard('今日已复习', 'is-accent');
    statsGrid.append(statTotal.card, statDue.card, statMastered.card, statReviewed.card);

    const cardsToolbar = document.createElement('div');
    cardsToolbar.className = 'kb-cards-toolbar';

    const cardsFilterGroup = document.createElement('div');
    cardsFilterGroup.className = 'kb-cards-filter-group';

    const deckLabel = document.createElement('label');
    deckLabel.className = 'kb-form-label';
    deckLabel.textContent = '卡组筛选';

    const deckSelect = document.createElement('select');
    deckSelect.className = 'kb-select';
    deckSelect.setAttribute('aria-label', '按卡组筛选抽认卡');
    cardsFilterGroup.append(deckLabel, deckSelect);

    const toggleAddCardBtn = document.createElement('button');
    toggleAddCardBtn.type = 'button';
    toggleAddCardBtn.className = 'kb-btn kb-btn-primary';
    toggleAddCardBtn.textContent = '+ 新增卡片';
    toggleAddCardBtn.setAttribute('aria-expanded', 'false');

    cardsToolbar.append(cardsFilterGroup, toggleAddCardBtn);

    // Collapsible Add Card Form
    const addCardForm = document.createElement('form');
    addCardForm.className = 'kb-card-form';
    addCardForm.hidden = true;

    const addCardGrid = document.createElement('div');
    addCardGrid.className = 'kb-card-form-grid';

    const deckDatalistId = `kb-decks-list-${Date.now()}`;
    const deckDatalist = document.createElement('datalist');
    deckDatalist.id = deckDatalistId;

    const cardDeckInput = document.createElement('input');
    cardDeckInput.type = 'text';
    cardDeckInput.className = 'kb-input';
    cardDeckInput.setAttribute('list', deckDatalistId);
    cardDeckInput.placeholder = DEFAULT_DECK;
    cardDeckInput.value = DEFAULT_DECK;
    cardDeckInput.setAttribute('aria-label', '抽认卡所属卡组');

    const cardHintInput = document.createElement('input');
    cardHintInput.type = 'text';
    cardHintInput.className = 'kb-input';
    cardHintInput.placeholder = '可选提示线索…';
    cardHintInput.setAttribute('aria-label', '抽认卡提示');

    const cardFrontInput = document.createElement('textarea');
    cardFrontInput.className = 'kb-textarea';
    cardFrontInput.rows = 2;
    cardFrontInput.required = true;
    cardFrontInput.placeholder = '正面 / 问题（支持 Markdown）';
    cardFrontInput.setAttribute('aria-label', '抽认卡正面问题');

    const cardBackInput = document.createElement('textarea');
    cardBackInput.className = 'kb-textarea';
    cardBackInput.rows = 3;
    cardBackInput.required = true;
    cardBackInput.placeholder = '背面 / 答案（支持 Markdown）';
    cardBackInput.setAttribute('aria-label', '抽认卡背面答案');

    const wrapField = (labelText, inputEl, full = false) => {
      const wrap = document.createElement('label');
      wrap.className = `kb-form-field${full ? ' is-full' : ''}`;
      const lbl = document.createElement('span');
      lbl.className = 'kb-form-label';
      lbl.textContent = labelText;
      wrap.append(lbl, inputEl);
      return wrap;
    };

    addCardGrid.append(
      wrapField('卡组 (Deck)', cardDeckInput),
      wrapField('提示 (Hint，可选)', cardHintInput),
      wrapField('正面问题 (Front)', cardFrontInput, true),
      wrapField('背面答案 (Back)', cardBackInput, true)
    );

    const addCardActions = document.createElement('div');
    addCardActions.style.display = 'flex';
    addCardActions.style.justifyContent = 'flex-end';
    addCardActions.style.gap = '8px';

    const cancelAddCardBtn = document.createElement('button');
    cancelAddCardBtn.type = 'button';
    cancelAddCardBtn.className = 'kb-btn';
    cancelAddCardBtn.textContent = '取消';

    const submitAddCardBtn = document.createElement('button');
    submitAddCardBtn.type = 'submit';
    submitAddCardBtn.className = 'kb-btn kb-btn-primary';
    submitAddCardBtn.textContent = '保存卡片';

    addCardActions.append(cancelAddCardBtn, submitAddCardBtn);
    addCardForm.append(deckDatalist, addCardGrid, addCardActions);

    const reviewStageHost = document.createElement('div');
    const cardsListHost = document.createElement('div');
    cardsListHost.className = 'kb-cards-list-section';

    cardsScroll.append(statsGrid, cardsToolbar, addCardForm, reviewStageHost, cardsListHost);
    cardsPanel.appendChild(cardsScroll);

    // =========================================================================
    // Tab 3: Knowledge Graph DOM
    // =========================================================================
    const graphPanel = document.createElement('div');
    graphPanel.className = 'kb-panel';
    graphPanel.setAttribute('role', 'tabpanel');

    const graphToolbar = document.createElement('div');
    graphToolbar.className = 'kb-graph-toolbar';

    const graphLegend = document.createElement('div');
    graphLegend.className = 'kb-graph-legend';

    const makeLegend = (label, dashed = false) => {
      const item = document.createElement('span');
      item.className = 'kb-legend-item';
      const line = document.createElement('span');
      line.className = `kb-legend-line${dashed ? ' is-dashed' : ''}`;
      const txt = document.createElement('span');
      txt.textContent = label;
      item.append(line, txt);
      return item;
    };

    const graphSummaryText = document.createElement('span');
    graphSummaryText.textContent = '知识图谱';
    graphLegend.append(
      graphSummaryText,
      makeLegend('双链 [[Wiki]]', false),
      makeLegend('共享标签', true)
    );

    const graphControls = document.createElement('div');
    graphControls.className = 'kb-editor-actions-group';

    const tagEdgeLabel = document.createElement('label');
    tagEdgeLabel.className = 'kb-graph-check';
    const tagEdgeCheckbox = document.createElement('input');
    tagEdgeCheckbox.type = 'checkbox';
    tagEdgeCheckbox.checked = true;
    tagEdgeCheckbox.addEventListener('change', () => {
      showTagEdges = tagEdgeCheckbox.checked;
      renderGraphPanel();
    });
    tagEdgeLabel.append(tagEdgeCheckbox, document.createTextNode('显示标签连线'));

    const relayoutBtn = document.createElement('button');
    relayoutBtn.type = 'button';
    relayoutBtn.className = 'kb-btn kb-btn-sm';
    relayoutBtn.textContent = '重新排布';
    relayoutBtn.addEventListener('click', () => {
      graphLayoutSeed += 1;
      renderGraphPanel();
    });

    graphControls.append(tagEdgeLabel, relayoutBtn);
    graphToolbar.append(graphLegend, graphControls);

    const graphStage = document.createElement('div');
    graphStage.className = 'kb-graph-stage';

    const graphStatusBar = document.createElement('div');
    graphStatusBar.className = 'kb-graph-status';
    const graphHoverText = document.createElement('span');
    graphHoverText.textContent = '点击图谱中任意节点即可跳转至对应双链笔记';
    const graphHoverMeta = document.createElement('span');
    graphHoverMeta.textContent = '';
    graphStatusBar.append(graphHoverText, graphHoverMeta);

    graphPanel.append(graphToolbar, graphStage, graphStatusBar);

    modal.body.replaceChildren(topbar, bannerSlot, notesPanel, cardsPanel, graphPanel);

    // =========================================================================
    // Helper Functions (Notes, Backlinks & Tab Sync)
    // =========================================================================
    function getKnownTitlesSet() {
      const titles = new Set();
      for (const n of allNotesIndex.values()) {
        if (n.title) titles.add(n.title.toLowerCase());
      }
      for (const n of notes) {
        if (n.title) titles.add(n.title.toLowerCase());
      }
      return titles;
    }

    function computeBacklinksForNote(noteTitle, excludeId = null) {
      const targetKey = String(noteTitle || '').trim().toLowerCase();
      if (!targetKey) return [];
      const seen = new Map();

      // Merge backend-supplied backlinks on the selected note if present
      const current = excludeId ? allNotesIndex.get(excludeId) : null;
      if (current && Array.isArray(current.backlinks)) {
        for (const bl of current.backlinks) {
          const key = bl.id || bl.title.toLowerCase();
          if (!key || bl.id === excludeId) continue;
          seen.set(key, { id: bl.id, title: bl.title || bl.id });
        }
      }

      // Scan known notes so newly saved links appear immediately
      const pool = allNotesIndex.size >= notes.length ? Array.from(allNotesIndex.values()) : notes;
      for (const other of pool) {
        if (!other || other.id === excludeId) continue;
        const links = extractWikilinks(other.content);
        if (links.some((t) => t.toLowerCase() === targetKey)) {
          seen.set(other.id, { id: other.id, title: other.title });
        }
      }
      return Array.from(seen.values());
    }

    function updateTabBadges() {
      const noteCount = Math.max(allNotesIndex.size, notes.length);
      notesTab.badgeEl.textContent = String(noteCount);

      const dueCount = getCardStats().dueToday;
      cardsTab.badgeEl.textContent = String(dueCount);
      cardsTab.badgeEl.classList.toggle('has-due', dueCount > 0);

      const nodeCount = graphData?.nodes?.length ?? noteCount;
      graphTab.badgeEl.textContent = String(nodeCount);
    }

    function syncTabsUi() {
      const map = [
        ['notes', notesTab.btn, notesPanel],
        ['cards', cardsTab.btn, cardsPanel],
        ['graph', graphTab.btn, graphPanel],
      ];
      for (const [key, btn, panel] of map) {
        const active = activeTab === key;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
        panel.hidden = !active;
      }
      const busy =
        (activeTab === 'notes' && notesLoading) ||
        (activeTab === 'cards' && cardsLoading) ||
        (activeTab === 'graph' && graphLoading);
      refreshBtn.disabled = busy;
      refreshBtn.textContent = busy ? '刷新中…' : '刷新';
      updateTabBadges();
    }

    function switchTab(nextTab) {
      if (nextTab !== 'notes' && nextTab !== 'cards' && nextTab !== 'graph') return;
      activeTab = nextTab;
      syncTabsUi();
      if (nextTab === 'cards' && !cardsLoadedOnce && !cardsLoading) {
        void loadCards();
      } else if (nextTab === 'graph' && (graphStale || !graphData) && !graphLoading) {
        void loadGraph();
      }
    }

    // =========================================================================
    // Tab 1: Notes Rendering & Actions
    // =========================================================================
    function syncEditorMode() {
      editorWorkspace.classList.remove('is-mode-split', 'is-mode-edit', 'is-mode-preview');
      editorWorkspace.classList.add(`is-mode-${editorMode}`);
      editCol.hidden = editorMode === 'preview';
      previewCol.hidden = editorMode === 'edit';
      for (const [id, btn] of modeButtons.entries()) {
        btn.classList.toggle('is-active', id === editorMode);
        btn.setAttribute('aria-pressed', id === editorMode ? 'true' : 'false');
      }
    }

    function syncPinButton() {
      pinToggleBtn.replaceChildren(
        createPinIconSvg(13),
        document.createTextNode(draft.pinned ? '已置顶' : '置顶')
      );
      pinToggleBtn.classList.toggle('kb-btn-active', Boolean(draft.pinned));
      pinToggleBtn.setAttribute('aria-pressed', draft.pinned ? 'true' : 'false');
    }

    function syncEditorControls() {
      dirtyBadge.hidden = !isDirty;
      saveNoteBtn.disabled = notesSaving;
      saveNoteBtn.textContent = notesSaving ? '保存中…' : '保存笔记';
      deleteNoteBtn.disabled = notesSaving || !selectedNoteId;
      deleteNoteBtn.classList.toggle('is-confirming', confirmDeleteNote);
      deleteNoteBtn.textContent = confirmDeleteNote ? '确认删除？' : '删除笔记';
      syncPinButton();
    }

    function renderWikiCreatePrompt() {
      wikiCreateSlot.replaceChildren();
      if (!pendingWikiCreate) {
        wikiCreateSlot.hidden = true;
        return;
      }
      wikiCreateSlot.hidden = false;
      const targetTitle = pendingWikiCreate;

      const box = document.createElement('div');
      box.className = 'kb-notice-banner';

      const msg = document.createElement('span');
      msg.textContent = `双链笔记「${targetTitle}」尚未创建，是否立即新建并开始编辑？`;

      const btns = document.createElement('div');
      btns.className = 'kb-editor-actions-group';

      const createBtn = document.createElement('button');
      createBtn.type = 'button';
      createBtn.className = 'kb-btn kb-btn-sm kb-btn-primary';
      createBtn.textContent = `+ 创建「${truncateText(targetTitle, 14)}」`;
      createBtn.addEventListener('click', () => {
        const sourceTitle = draft.title.trim();
        pendingWikiCreate = null;
        openNewNoteDraft({
          title: targetTitle,
          content: sourceTitle ? `关联笔记：[[${sourceTitle}]]\n\n` : '',
        });
        safeToast(`已初始化新笔记「${targetTitle}」，点击保存即可创建`, 'info', 2200);
      });

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'kb-btn kb-btn-sm';
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', () => {
        pendingWikiCreate = null;
        renderWikiCreatePrompt();
      });

      btns.append(createBtn, cancelBtn);
      box.append(msg, btns);
      wikiCreateSlot.appendChild(box);
    }

    function handleWikilinkClick(targetTitle) {
      const targetKey = String(targetTitle || '').trim().toLowerCase();
      if (!targetKey) return;
      const pool = Array.from(allNotesIndex.values());
      const match =
        pool.find((n) => n.title.toLowerCase() === targetKey) ||
        notes.find((n) => n.title.toLowerCase() === targetKey);
      if (match) {
        pendingWikiCreate = null;
        selectNote(match);
        safeToast(`已跳转至「${match.title}」`, 'info', 1600);
      } else {
        pendingWikiCreate = String(targetTitle).trim();
        renderWikiCreatePrompt();
      }
    }

    function renderLivePreview() {
      const links = extractWikilinks(draft.content);
      previewLinkCount.textContent = links.length > 0 ? `${links.length} 条出链` : '';
      mountSafeMarkdown(previewHost, draft.content, {
        enableWikilinks: true,
        existingTitles: getKnownTitlesSet(),
        onWikiClick: handleWikilinkClick,
        emptyText: '开始在左侧输入 Markdown，支持 [[双链标题]] 互链预览…',
      });
    }

    function renderBacklinksBar() {
      backlinksBar.replaceChildren();
      const titleForBacklinks = draft.title.trim();
      const backlinks = titleForBacklinks
        ? computeBacklinksForNote(titleForBacklinks, selectedNoteId)
        : [];

      const label = document.createElement('span');
      label.className = 'kb-backlinks-label';
      label.textContent = `反向链接 (${backlinks.length})`;

      const list = document.createElement('div');
      list.className = 'kb-backlinks-list';

      if (backlinks.length === 0) {
        const empty = document.createElement('span');
        empty.className = 'kb-backlinks-empty';
        empty.textContent = titleForBacklinks
          ? `暂无其他笔记引用 [[${titleForBacklinks}]]`
          : '保存并命名笔记后，引用此标题的笔记将自动显示于此';
        list.appendChild(empty);
      } else {
        for (const bl of backlinks) {
          const pill = document.createElement('button');
          pill.type = 'button';
          pill.className = 'kb-backlink-pill';
          pill.textContent = `← ${bl.title}`;
          pill.title = `跳转至引用笔记「${bl.title}」`;
          pill.addEventListener('click', () => {
            const target =
              (bl.id && allNotesIndex.get(bl.id)) ||
              notes.find((n) => n.id === bl.id) ||
              Array.from(allNotesIndex.values()).find(
                (n) => n.title.toLowerCase() === bl.title.toLowerCase()
              );
            if (target) {
              selectNote(target);
            } else {
              handleWikilinkClick(bl.title);
            }
          });
          list.appendChild(pill);
        }
      }

      backlinksBar.append(label, list);
    }

    function selectNote(note) {
      clearNoteConfirmTimer();
      pendingWikiCreate = null;
      selectedNoteId = note?.id || null;
      draft = {
        title: note?.title || '',
        tagsText: Array.isArray(note?.tags) ? note.tags.join(', ') : '',
        content: note?.content || '',
        pinned: Boolean(note?.pinned),
      };
      isDirty = false;
      titleInput.value = draft.title;
      tagsInput.value = draft.tagsText;
      contentTextarea.value = draft.content;
      renderWikiCreatePrompt();
      syncEditorControls();
      renderLivePreview();
      renderBacklinksBar();
      renderNotesList();
    }

    function openNewNoteDraft({ title = '', content = '', tagsText = '' } = {}) {
      clearNoteConfirmTimer();
      pendingWikiCreate = null;
      selectedNoteId = null;
      draft = { title, tagsText, content, pinned: false };
      isDirty = Boolean(title || content || tagsText);
      titleInput.value = draft.title;
      tagsInput.value = draft.tagsText;
      contentTextarea.value = draft.content;
      renderWikiCreatePrompt();
      syncEditorControls();
      renderLivePreview();
      renderBacklinksBar();
      renderNotesList();
      if (title) {
        contentTextarea.focus();
      } else {
        titleInput.focus();
      }
    }

    function renderActiveTagFilter() {
      activeTagBar.replaceChildren();
      if (!activeTagFilter) {
        activeTagBar.hidden = true;
        return;
      }
      activeTagBar.hidden = false;
      const lbl = document.createElement('span');
      lbl.textContent = `标签筛选：#${activeTagFilter}`;
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'kb-btn kb-btn-sm';
      clearBtn.textContent = '清除';
      clearBtn.addEventListener('click', () => {
        activeTagFilter = '';
        renderActiveTagFilter();
        void loadNotes();
      });
      activeTagBar.append(lbl, clearBtn);
    }

    function renderNotesList() {
      if (!isStillOpen()) return;
      noteListEl.replaceChildren();
      renderActiveTagFilter();

      if (notesLoading && notes.length === 0) {
        const loading = document.createElement('div');
        loading.className = 'kb-empty-state';
        loading.textContent = '正在加载双链笔记…';
        noteListEl.appendChild(loading);
        return;
      }

      if (notes.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'kb-empty-state';
        const txt = document.createElement('div');
        txt.textContent =
          searchQuery || activeTagFilter
            ? '没有匹配当前筛选条件的笔记'
            : '知识库还是空的，创建你的第一篇双链笔记吧';
        empty.appendChild(txt);
        if (!searchQuery && !activeTagFilter) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'kb-btn kb-btn-sm kb-btn-primary';
          btn.textContent = '+ 创建第一篇笔记';
          btn.addEventListener('click', () => openNewNoteDraft());
          empty.appendChild(btn);
        }
        noteListEl.appendChild(empty);
        return;
      }

      const sorted = [...notes].sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });

      for (const note of sorted) {
        const isSelected = note.id === selectedNoteId;
        const computedBacklinks = computeBacklinksForNote(note.title, note.id);
        const backlinkCount = Math.max(note.backlinkCount || 0, computedBacklinks.length);

        const item = document.createElement('div');
        item.className = `kb-note-item${isSelected ? ' is-selected' : ''}`;
        item.setAttribute('role', 'button');
        item.setAttribute('tabindex', '0');
        item.setAttribute('aria-current', isSelected ? 'true' : 'false');

        const top = document.createElement('div');
        top.className = 'kb-note-item-top';

        const titleWrap = document.createElement('div');
        titleWrap.className = 'kb-note-item-title-wrap';
        if (note.pinned) {
          const pinSpan = document.createElement('span');
          pinSpan.className = 'kb-pin-icon';
          pinSpan.title = '已置顶';
          pinSpan.appendChild(createPinIconSvg(12));
          titleWrap.appendChild(pinSpan);
        }
        const titleNode = document.createElement('span');
        titleNode.className = 'kb-note-item-title';
        titleNode.textContent = note.title;
        titleWrap.appendChild(titleNode);
        top.appendChild(titleWrap);

        if (backlinkCount > 0) {
          const blBadge = document.createElement('span');
          blBadge.className = 'kb-backlink-badge';
          blBadge.title = `${backlinkCount} 条反向链接`;
          blBadge.textContent = `← ${backlinkCount}`;
          top.appendChild(blBadge);
        }

        item.appendChild(top);

        if (note.tags.length > 0) {
          const tagsRow = document.createElement('div');
          tagsRow.className = 'kb-note-item-tags';
          for (const tag of note.tags.slice(0, 4)) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'kb-tag-chip is-clickable';
            chip.textContent = `#${tag}`;
            chip.title = `按标签 #${tag} 筛选`;
            chip.addEventListener('click', (evt) => {
              evt.stopPropagation();
              activeTagFilter = activeTagFilter === tag ? '' : tag;
              renderActiveTagFilter();
              void loadNotes();
            });
            tagsRow.appendChild(chip);
          }
          if (note.tags.length > 4) {
            const more = document.createElement('span');
            more.className = 'kb-tag-chip';
            more.textContent = `+${note.tags.length - 4}`;
            tagsRow.appendChild(more);
          }
          item.appendChild(tagsRow);
        }

        item.addEventListener('click', () => selectNote(note));
        item.addEventListener('keydown', (evt) => {
          if (evt.key === 'Enter' || evt.key === ' ') {
            evt.preventDefault();
            selectNote(note);
          }
        });

        noteListEl.appendChild(item);
      }
    }

    async function loadNotes({ selectId = null, keepSelection = true } = {}) {
      const seq = ++notesLoadSeq;
      notesLoading = true;
      syncTabsUi();
      renderNotesList();

      try {
        const res = await api.listKbNotes({
          query: searchQuery.trim() || undefined,
          tag: activeTagFilter || undefined,
        });
        if (!isStillOpen() || seq !== notesLoadSeq) return;

        const fetched = extractNotesList(res);
        notes = fetched;

        // Maintain full index when unfiltered, or merge updated notes into index
        if (!searchQuery.trim() && !activeTagFilter) {
          allNotesIndex = new Map(fetched.map((n) => [n.id, n]));
        } else {
          for (const n of fetched) {
            allNotesIndex.set(n.id, n);
          }
        }

        setBannerError(null);

        const preferredId = selectId || (keepSelection ? selectedNoteId : null);
        const preferred = preferredId
          ? fetched.find((n) => n.id === preferredId) || allNotesIndex.get(preferredId)
          : null;

        if (preferred && !isDirty) {
          selectNote(preferred);
        } else if (!selectedNoteId && !isDirty && fetched.length > 0) {
          selectNote(fetched[0]);
        } else {
          renderNotesList();
          renderLivePreview();
          renderBacklinksBar();
        }
      } catch (err) {
        if (!isStillOpen() || seq !== notesLoadSeq) return;
        const msg = extractErrorMessage(err, '加载双链笔记失败');
        setBannerError(msg);
        safeToast(msg, 'error', 3000);
      } finally {
        if (seq === notesLoadSeq) {
          notesLoading = false;
          if (isStillOpen()) {
            syncTabsUi();
            renderNotesList();
          }
        }
      }
    }

    async function handleSaveNote() {
      if (notesSaving) return;
      const title = titleInput.value.trim();
      if (!title) {
        safeToast('请先输入笔记标题', 'warning', 2200);
        titleInput.focus();
        return;
      }

      const tags = normalizeTags(tagsInput.value);
      const content = contentTextarea.value;
      const payload = {
        ...(selectedNoteId ? { id: selectedNoteId } : {}),
        title,
        content,
        tags,
        pinned: Boolean(draft.pinned),
      };

      notesSaving = true;
      syncEditorControls();

      try {
        const res = await api.saveKbNote(payload);
        if (!isStillOpen()) return;
        const savedRaw = res?.note && typeof res.note === 'object' ? res.note : res;
        const saved = normalizeNote(
          {
            ...payload,
            ...(savedRaw && typeof savedRaw === 'object' ? savedRaw : {}),
            updatedAt: savedRaw?.updatedAt ?? savedRaw?.updated_at ?? Date.now(),
          },
          0
        );
        selectedNoteId = saved.id;
        allNotesIndex.set(saved.id, saved);
        isDirty = false;
        graphStale = true;
        setBannerError(null);
        safeToast(`已保存笔记「${saved.title}」`, 'success', 2000);
        await loadNotes({ selectId: saved.id, keepSelection: true });
      } catch (err) {
        if (!isStillOpen()) return;
        const msg = extractErrorMessage(err, '保存笔记失败');
        setBannerError(msg);
        safeToast(msg, 'error', 3200);
      } finally {
        notesSaving = false;
        if (isStillOpen()) syncEditorControls();
      }
    }

    async function handleDeleteNote() {
      if (!selectedNoteId || notesSaving) return;
      if (!confirmDeleteNote) {
        confirmDeleteNote = true;
        syncEditorControls();
        confirmDeleteNoteTimer = setTimeout(() => {
          confirmDeleteNote = false;
          confirmDeleteNoteTimer = null;
          if (isStillOpen()) syncEditorControls();
        }, CONFIRM_RESET_MS);
        return;
      }

      const targetId = selectedNoteId;
      const targetTitle = draft.title || '该笔记';
      clearNoteConfirmTimer();
      notesSaving = true;
      syncEditorControls();

      try {
        await api.deleteKbNote(targetId);
        if (!isStillOpen()) return;
        allNotesIndex.delete(targetId);
        notes = notes.filter((n) => n.id !== targetId);
        selectedNoteId = null;
        isDirty = false;
        graphStale = true;
        setBannerError(null);
        safeToast(`已删除笔记「${targetTitle}」`, 'info', 2000);

        if (notes.length > 0) {
          selectNote(notes[0]);
        } else {
          openNewNoteDraft();
        }
        updateTabBadges();
      } catch (err) {
        if (!isStillOpen()) return;
        const msg = extractErrorMessage(err, '删除笔记失败');
        setBannerError(msg);
        safeToast(msg, 'error', 3200);
      } finally {
        notesSaving = false;
        if (isStillOpen()) syncEditorControls();
      }
    }

    function handleAskQFlashcards() {
      const title = titleInput.value.trim();
      const content = contentTextarea.value.trim();
      if (!title && !content) {
        safeToast('请先选择或填写笔记内容', 'warning', 2200);
        return;
      }
      const noteSnapshot = {
        id: selectedNoteId,
        title: title || '未命名笔记',
        tags: normalizeTags(tagsInput.value),
        content: contentTextarea.value,
      };
      const prompt = buildFlashcardPromptFromNote(noteSnapshot);
      if (typeof onAskQ === 'function') {
        try {
          onAskQ(prompt, { note: noteSnapshot });
          safeToast(`已让 Q 为《${noteSnapshot.title}》生成抽认卡`, 'success', 2200);
          closeModal();
        } catch (err) {
          safeToast(extractErrorMessage(err, '调用 Q 生成抽认卡失败'), 'error', 3000);
        }
      } else if (navigator?.clipboard?.writeText) {
        navigator.clipboard
          .writeText(prompt)
          .then(() => safeToast('已复制生成抽认卡提示词到剪贴板', 'info', 2400))
          .catch(() => safeToast('当前环境未配置 onAskQ 回调', 'warning', 2400));
      } else {
        safeToast('当前环境未配置 onAskQ 回调', 'warning', 2400);
      }
    }

    // Bind Notes events
    newNoteBtn.addEventListener('click', () => openNewNoteDraft());
    saveNoteBtn.addEventListener('click', () => void handleSaveNote());
    deleteNoteBtn.addEventListener('click', () => void handleDeleteNote());
    askQFlashcardsBtn.addEventListener('click', () => handleAskQFlashcards());

    pinToggleBtn.addEventListener('click', () => {
      draft.pinned = !draft.pinned;
      isDirty = true;
      syncEditorControls();
    });

    titleInput.addEventListener('input', () => {
      draft.title = titleInput.value;
      isDirty = true;
      syncEditorControls();
      renderBacklinksBar();
    });

    tagsInput.addEventListener('input', () => {
      draft.tagsText = tagsInput.value;
      isDirty = true;
      syncEditorControls();
    });

    contentTextarea.addEventListener('input', () => {
      draft.content = contentTextarea.value;
      isDirty = true;
      syncEditorControls();
      renderLivePreview();
    });

    noteSearchInput.addEventListener('input', () => {
      searchQuery = noteSearchInput.value;
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => {
        searchDebounceTimer = null;
        if (isStillOpen()) void loadNotes();
      }, SEARCH_DEBOUNCE_MS);
    });

    // =========================================================================
    // Tab 2: Flashcards SM-2 Rendering & Actions
    // =========================================================================
    function getFilteredDeckCards() {
      if (!selectedDeck) return cards;
      return cards.filter((c) => c.deck === selectedDeck);
    }

    function getDueQueue() {
      const now = Date.now();
      return getFilteredDeckCards()
        .filter((c) => isCardDue(c, now))
        .sort((a, b) => (a.dueAt || 0) - (b.dueAt || 0));
    }

    function getCardStats() {
      const now = Date.now();
      const scoped = getFilteredDeckCards();
      const computedTotal = scoped.length;
      const computedDue = scoped.filter((c) => isCardDue(c, now)).length;
      const computedMastered = scoped.filter((c) => isCardMastered(c)).length;

      const reviewedIdsToday = new Set(sessionReviewedIds);
      for (const c of scoped) {
        if (c.lastReviewedAt && isSameLocalDay(c.lastReviewedAt, now)) {
          reviewedIdsToday.add(c.id);
        }
      }
      const computedReviewedToday = reviewedIdsToday.size;

      if (!selectedDeck && serverCardStats && typeof serverCardStats === 'object') {
        const pick = (keys, fallback) => {
          for (const k of keys) {
            const n = Number(serverCardStats[k]);
            if (Number.isFinite(n) && n >= 0) return Math.floor(n);
          }
          return fallback;
        };
        return {
          total: pick(['total', 'totalCards', 'total_cards'], computedTotal),
          dueToday: pick(['due', 'dueToday', 'dueCount', 'due_today'], computedDue),
          mastered: pick(['mastered', 'masteredCards', 'masteredCount', 'mastered_count'], computedMastered),
          reviewedToday: Math.max(
            computedReviewedToday,
            pick(['reviewedToday', 'reviewed_today', 'todayReviewed'], 0)
          ),
        };
      }

      return {
        total: computedTotal,
        dueToday: computedDue,
        mastered: computedMastered,
        reviewedToday: computedReviewedToday,
      };
    }

    function getActiveReviewCard() {
      const due = getDueQueue();
      if (due.length === 0) {
        currentReviewCardId = null;
        return null;
      }
      const found = currentReviewCardId ? due.find((c) => c.id === currentReviewCardId) : null;
      if (found) return found;
      currentReviewCardId = due[0].id;
      isCardFlipped = false;
      showCardHint = false;
      return due[0];
    }

    function renderDeckSelect() {
      const deckSet = new Set(allKnownDecks);
      for (const c of cards) {
        if (c.deck) deckSet.add(c.deck);
      }
      const decks = Array.from(deckSet).sort((a, b) => a.localeCompare(b));

      deckSelect.replaceChildren();
      const allOpt = document.createElement('option');
      allOpt.value = '';
      allOpt.textContent = !selectedDeck ? `全部卡组 (${cards.length})` : '全部卡组';
      deckSelect.appendChild(allOpt);

      for (const d of decks) {
        const opt = document.createElement('option');
        opt.value = d;
        const count = cards.filter((c) => c.deck === d).length;
        opt.textContent = count > 0 ? `${d} (${count})` : d;
        if (d === selectedDeck) opt.selected = true;
        deckSelect.appendChild(opt);
      }
      if (!selectedDeck) deckSelect.value = '';

      deckDatalist.replaceChildren();
      for (const d of decks) {
        const opt = document.createElement('option');
        opt.value = d;
        deckDatalist.appendChild(opt);
      }
    }

    function toggleCardFlip() {
      const active = getActiveReviewCard();
      if (!active || reviewingCard) return;
      isCardFlipped = !isCardFlipped;
      renderReviewStage();
    }

    function renderStatsBar() {
      const stats = getCardStats();
      statTotal.val.textContent = String(stats.total);
      statDue.val.textContent = String(stats.dueToday);
      statDue.val.className = `kb-stat-value ${stats.dueToday > 0 ? 'is-warning' : 'is-success'}`;
      statMastered.val.textContent = String(stats.mastered);
      statReviewed.val.textContent = String(stats.reviewedToday);
      updateTabBadges();
    }

    function renderReviewStage() {
      reviewStageHost.replaceChildren();
      const stage = document.createElement('div');
      stage.className = 'kb-review-stage';

      if (cardsLoading && !cardsLoadedOnce) {
        const loading = document.createElement('div');
        loading.className = 'kb-empty-state';
        loading.textContent = '正在加载抽认卡队列…';
        stage.appendChild(loading);
        reviewStageHost.appendChild(stage);
        return;
      }

      const scopedCards = getFilteredDeckCards();
      const dueQueue = getDueQueue();
      const activeCard = getActiveReviewCard();

      if (!activeCard) {
        const celebrate = document.createElement('div');
        celebrate.className = 'kb-celebrate-box';

        if (scopedCards.length === 0) {
          const title = document.createElement('div');
          title.className = 'kb-celebrate-title';
          title.textContent = selectedDeck
            ? `卡组「${selectedDeck}」暂无抽认卡`
            : '还没有抽认卡，创建第一张或让 Q 从笔记生成吧';
          const sub = document.createElement('div');
          sub.className = 'kb-celebrate-sub';
          sub.textContent = '支持 SM-2 间隔重复算法：点击卡片或按 Space 翻面，按 1-4 快速评分。';

          const ctaRow = document.createElement('div');
          ctaRow.className = 'kb-editor-actions-group';
          const addBtn = document.createElement('button');
          addBtn.type = 'button';
          addBtn.className = 'kb-btn kb-btn-primary';
          addBtn.textContent = '+ 立即新增卡片';
          addBtn.addEventListener('click', () => setAddCardFormVisible(true));
          ctaRow.appendChild(addBtn);

          if (selectedDeck) {
            const allBtn = document.createElement('button');
            allBtn.type = 'button';
            allBtn.className = 'kb-btn';
            allBtn.textContent = '查看全部卡组';
            allBtn.addEventListener('click', () => {
              selectedDeck = '';
              void loadCards();
            });
            ctaRow.appendChild(allBtn);
          }

          celebrate.append(title, sub, ctaRow);
        } else {
          const stats = getCardStats();
          celebrate.appendChild(createCheckBadgeSvg(38));

          const title = document.createElement('div');
          title.className = 'kb-celebrate-title';
          title.textContent = selectedDeck
            ? `卡组「${selectedDeck}」今日复习已全部完成！`
            : '今日待复习抽认卡已全部清零！';

          const sub = document.createElement('div');
          sub.className = 'kb-celebrate-sub';
          sub.textContent = `今日已复习 ${stats.reviewedToday} 张 · 已掌握 ${stats.mastered} / ${stats.total} 张，记忆曲线持续巩固中。`;

          const ctaRow = document.createElement('div');
          ctaRow.className = 'kb-editor-actions-group';
          const addMoreBtn = document.createElement('button');
          addMoreBtn.type = 'button';
          addMoreBtn.className = 'kb-btn kb-btn-primary';
          addMoreBtn.textContent = '+ 继续新增卡片';
          addMoreBtn.addEventListener('click', () => setAddCardFormVisible(true));
          ctaRow.appendChild(addMoreBtn);

          if (selectedDeck) {
            const allBtn = document.createElement('button');
            allBtn.type = 'button';
            allBtn.className = 'kb-btn';
            allBtn.textContent = '切换至全部卡组';
            allBtn.addEventListener('click', () => {
              selectedDeck = '';
              void loadCards();
            });
            ctaRow.appendChild(allBtn);
          }

          celebrate.append(title, sub, ctaRow);
        }

        stage.appendChild(celebrate);
        reviewStageHost.appendChild(stage);
        return;
      }

      // Queue header
      const head = document.createElement('div');
      head.className = 'kb-review-stage-head';

      const leftMeta = document.createElement('div');
      leftMeta.className = 'kb-review-meta';
      const deckPill = document.createElement('span');
      deckPill.className = 'kb-pill';
      deckPill.textContent = activeCard.deck;
      const queueLabel = document.createElement('span');
      queueLabel.textContent = `待复习剩余 ${dueQueue.length} 张`;
      leftMeta.append(deckPill, queueLabel);

      const rightMeta = document.createElement('div');
      rightMeta.className = 'kb-review-meta';
      rightMeta.textContent = `间隔 ${activeCard.interval || 0} 天 · EF ${activeCard.easeFactor.toFixed(2)} · 连续 ${activeCard.repetitions} 次`;

      head.append(leftMeta, rightMeta);

      // 3D Flip Scene
      const scene = document.createElement('div');
      scene.className = 'kb-flashcard-scene';

      const flipCard = document.createElement('div');
      flipCard.className = `kb-flashcard${isCardFlipped ? ' is-flipped' : ''}`;
      flipCard.setAttribute('role', 'button');
      flipCard.setAttribute('tabindex', '0');
      flipCard.setAttribute(
        'aria-label',
        isCardFlipped ? '已翻转至答案面，点击切回问题面' : '点击或按空格键翻转查看答案'
      );
      flipCard.addEventListener('click', () => toggleCardFlip());
      flipCard.addEventListener('keydown', (evt) => {
        if (evt.key === 'Enter') {
          evt.preventDefault();
          toggleCardFlip();
        }
      });

      // Front Face
      const frontFace = document.createElement('div');
      frontFace.className = 'kb-card-face kb-card-face-front';

      const frontTop = document.createElement('div');
      frontTop.className = 'kb-card-face-top';
      const frontTag = document.createElement('span');
      frontTag.className = 'kb-face-tag';
      frontTag.textContent = '问题 · FRONT';
      frontTop.appendChild(frontTag);

      if (activeCard.hint) {
        const hintBtn = document.createElement('button');
        hintBtn.type = 'button';
        hintBtn.className = `kb-btn kb-btn-sm${showCardHint ? ' kb-btn-active' : ''}`;
        hintBtn.textContent = showCardHint ? '隐藏提示' : '显示提示';
        hintBtn.addEventListener('click', (evt) => {
          evt.stopPropagation();
          showCardHint = !showCardHint;
          renderReviewStage();
        });
        frontTop.appendChild(hintBtn);
      }

      const frontMain = document.createElement('div');
      frontMain.className = 'kb-card-main-content';
      const frontMd = document.createElement('div');
      frontMd.className = 'kb-md-preview';
      mountSafeMarkdown(frontMd, activeCard.front, { emptyText: '（空问题）' });
      frontMain.appendChild(frontMd);

      if (activeCard.hint && showCardHint) {
        const hintBox = document.createElement('div');
        hintBox.className = 'kb-card-hint-box';
        hintBox.textContent = `提示：${activeCard.hint}`;
        frontMain.appendChild(hintBox);
      }

      const frontFoot = document.createElement('div');
      frontFoot.className = 'kb-card-face-foot';
      const cueLeft = document.createElement('span');
      cueLeft.textContent = '点击卡片翻转查看答案';
      const cueRight = document.createElement('span');
      const kbdSpace = document.createElement('kbd');
      kbdSpace.textContent = 'Space';
      cueRight.append(kbdSpace, document.createTextNode(' 翻面'));
      frontFoot.append(cueLeft, cueRight);

      frontFace.append(frontTop, frontMain, frontFoot);

      // Back Face
      const backFace = document.createElement('div');
      backFace.className = 'kb-card-face kb-card-face-back';

      const backTop = document.createElement('div');
      backTop.className = 'kb-card-face-top';
      const backTag = document.createElement('span');
      backTag.className = 'kb-face-tag is-answer';
      backTag.textContent = '答案 · BACK';
      const flipBackBtn = document.createElement('button');
      flipBackBtn.type = 'button';
      flipBackBtn.className = 'kb-btn kb-btn-sm';
      flipBackBtn.textContent = '回看问题';
      flipBackBtn.addEventListener('click', (evt) => {
        evt.stopPropagation();
        toggleCardFlip();
      });
      backTop.append(backTag, flipBackBtn);

      const backMain = document.createElement('div');
      backMain.className = 'kb-card-main-content';
      const recap = document.createElement('div');
      recap.className = 'kb-card-question-recap';
      recap.textContent = `Q: ${activeCard.front}`;
      const backMd = document.createElement('div');
      backMd.className = 'kb-md-preview';
      mountSafeMarkdown(backMd, activeCard.back, { emptyText: '（空答案）' });
      backMain.append(recap, backMd);

      const backFoot = document.createElement('div');
      backFoot.className = 'kb-card-face-foot';
      const gradeHint = document.createElement('span');
      gradeHint.textContent = '请根据回忆清晰度评分（快捷键 1 / 2 / 3 / 4）';
      backFoot.appendChild(gradeHint);

      backFace.append(backTop, backMain, backFoot);

      flipCard.append(frontFace, backFace);
      scene.appendChild(flipCard);
      stage.append(head, scene);

      // SM-2 Grading Buttons (shown once flipped)
      if (isCardFlipped) {
        const gradeBar = document.createElement('div');
        gradeBar.className = 'kb-grade-bar';

        for (const grade of SM2_GRADES) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `kb-grade-btn tone-${grade.tone}`;
          btn.disabled = reviewingCard;
          btn.setAttribute('data-grade-key', grade.key);
          btn.setAttribute('data-quality', String(grade.quality));

          const topLine = document.createElement('span');
          topLine.className = 'kb-grade-btn-top';
          const kbd = document.createElement('kbd');
          kbd.textContent = grade.key;
          const lbl = document.createElement('span');
          lbl.textContent = grade.label;
          topLine.append(kbd, document.createTextNode(' '), lbl);

          const nextDays = previewSm2NextIntervalDays(activeCard, grade.quality);
          const subLine = document.createElement('span');
          subLine.className = 'kb-grade-btn-sub';
          subLine.textContent = `${grade.desc} · 约 ${nextDays} 天`;

          btn.append(topLine, subLine);
          btn.addEventListener('click', () => void handleReviewCard(activeCard, grade));
          gradeBar.appendChild(btn);
        }

        stage.appendChild(gradeBar);
      }

      reviewStageHost.appendChild(stage);
    }

    function renderCardsList() {
      cardsListHost.replaceChildren();
      const scoped = getFilteredDeckCards();

      const head = document.createElement('div');
      head.className = 'kb-section-head';
      const title = document.createElement('span');
      title.className = 'kb-section-title';
      title.textContent = selectedDeck
        ? `卡组「${selectedDeck}」全部卡片 (${scoped.length})`
        : `全部抽认卡 (${scoped.length})`;
      head.appendChild(title);
      cardsListHost.appendChild(head);

      if (scoped.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'kb-empty-state';
        empty.textContent = '当前卡组尚无卡片。';
        cardsListHost.appendChild(empty);
        return;
      }

      const now = Date.now();
      for (const card of scoped) {
        const row = document.createElement('div');
        row.className = 'kb-card-row';

        const main = document.createElement('div');
        main.className = 'kb-card-row-main';

        const rowHead = document.createElement('div');
        rowHead.className = 'kb-card-row-head';

        const deckPill = document.createElement('span');
        deckPill.className = 'kb-pill';
        deckPill.textContent = card.deck;

        const frontEl = document.createElement('span');
        frontEl.className = 'kb-card-row-front';
        frontEl.textContent = card.front || '（空问题）';

        rowHead.append(deckPill, frontEl);

        const backEl = document.createElement('div');
        backEl.className = 'kb-card-row-back';
        backEl.textContent = card.back || '（空答案）';

        main.append(rowHead, backEl);

        const meta = document.createElement('div');
        meta.className = 'kb-card-row-meta';

        const dueBadge = formatDueBadge(card, now);
        const statusPill = document.createElement('span');
        statusPill.className = `kb-pill${dueBadge.cls ? ` ${dueBadge.cls}` : ''}`;
        statusPill.textContent = dueBadge.text;

        const isConfirming = confirmDeleteCardIds.has(card.id);
        const isDeleting = deletingCardIds.has(card.id);
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = `kb-btn kb-btn-sm kb-btn-danger${isConfirming ? ' is-confirming' : ''}`;
        delBtn.disabled = isDeleting;
        delBtn.textContent = isDeleting ? '删除中…' : isConfirming ? '确认删除？' : '删除';
        delBtn.addEventListener('click', () => void handleDeleteCard(card));

        meta.append(statusPill, delBtn);
        row.append(main, meta);
        cardsListHost.appendChild(row);
      }
    }

    function renderCardsPanel() {
      if (!isStillOpen()) return;
      renderDeckSelect();
      renderStatsBar();
      renderReviewStage();
      renderCardsList();
    }

    function setAddCardFormVisible(visible) {
      showAddCardForm = Boolean(visible);
      addCardForm.hidden = !showAddCardForm;
      toggleAddCardBtn.setAttribute('aria-expanded', showAddCardForm ? 'true' : 'false');
      toggleAddCardBtn.textContent = showAddCardForm ? '收起表单' : '+ 新增卡片';
      if (showAddCardForm) {
        if (selectedDeck) cardDeckInput.value = selectedDeck;
        cardFrontInput.focus();
      }
    }

    async function loadCards({ preserveSelection = true } = {}) {
      const seq = ++cardsLoadSeq;
      cardsLoading = true;
      syncTabsUi();
      if (!cardsLoadedOnce) renderReviewStage();

      try {
        const res = await api.listKbCards({
          deck: selectedDeck || undefined,
          dueOnly: false,
        });
        if (!isStillOpen() || seq !== cardsLoadSeq) return;

        const normalized = normalizeCardsResponse(res);
        cards = normalized.cards;
        cardsLoadedOnce = true;
        if (!selectedDeck) {
          serverCardStats = normalized.rawStats;
          const deckSet = new Set(normalized.rawDecks.map((d) => String(d).trim()).filter(Boolean));
          for (const c of cards) deckSet.add(c.deck);
          allKnownDecks = Array.from(deckSet);
        } else {
          for (const d of normalized.rawDecks) {
            const clean = String(d).trim();
            if (clean && !allKnownDecks.includes(clean)) allKnownDecks.push(clean);
          }
          for (const c of cards) {
            if (c.deck && !allKnownDecks.includes(c.deck)) allKnownDecks.push(c.deck);
          }
        }

        if (!preserveSelection) {
          currentReviewCardId = null;
          isCardFlipped = false;
          showCardHint = false;
        }
        setBannerError(null);
      } catch (err) {
        if (!isStillOpen() || seq !== cardsLoadSeq) return;
        const msg = extractErrorMessage(err, '加载抽认卡失败');
        setBannerError(msg);
        safeToast(msg, 'error', 3000);
      } finally {
        if (seq === cardsLoadSeq) {
          cardsLoading = false;
          if (isStillOpen()) {
            syncTabsUi();
            renderCardsPanel();
          }
        }
      }
    }

    async function handleSaveCard(event) {
      event.preventDefault();
      if (savingCard) return;

      const deck = cardDeckInput.value.trim() || DEFAULT_DECK;
      const front = cardFrontInput.value.trim();
      const back = cardBackInput.value.trim();
      const hint = cardHintInput.value.trim();

      if (!front || !back) {
        safeToast('请填写抽认卡的正面问题与背面答案', 'warning', 2200);
        return;
      }

      savingCard = true;
      submitAddCardBtn.disabled = true;
      submitAddCardBtn.textContent = '保存中…';

      try {
        const payload = { deck, front, back, ...(hint ? { hint } : {}) };
        await api.saveKbCard(payload);
        if (!isStillOpen()) return;
        cardFrontInput.value = '';
        cardBackInput.value = '';
        cardHintInput.value = '';
        if (!allKnownDecks.includes(deck)) allKnownDecks.push(deck);
        setAddCardFormVisible(false);
        setBannerError(null);
        safeToast(`已添加抽认卡到「${deck}」`, 'success', 2000);
        await loadCards();
      } catch (err) {
        if (!isStillOpen()) return;
        const msg = extractErrorMessage(err, '保存抽认卡失败');
        setBannerError(msg);
        safeToast(msg, 'error', 3200);
      } finally {
        savingCard = false;
        if (isStillOpen()) {
          submitAddCardBtn.disabled = false;
          submitAddCardBtn.textContent = '保存卡片';
        }
      }
    }

    async function handleReviewCard(card, grade) {
      if (!card || reviewingCard) return;
      reviewingCard = true;
      renderReviewStage();

      try {
        const res = await api.reviewKbCard(card.id, grade.quality);
        if (!isStillOpen()) return;

        sessionReviewedIds.add(card.id);
        const returnedRaw =
          res?.card && typeof res.card === 'object'
            ? res.card
            : res && typeof res === 'object' && res.id
              ? res
              : null;
        const returnedCard = returnedRaw ? normalizeCard(returnedRaw, 0) : null;
        if (res?.stats && typeof res.stats === 'object' && !selectedDeck) {
          serverCardStats = res.stats;
        } else {
          serverCardStats = null;
        }

        const nowMs = Date.now();
        const fallbackDays = previewSm2NextIntervalDays(card, grade.quality);
        const updatedCard = returnedCard
          ? {
              ...returnedCard,
              lastReviewedAt: returnedCard.lastReviewedAt || nowMs,
            }
          : {
              ...card,
              repetitions: grade.quality < 3 ? 0 : card.repetitions + 1,
              interval: fallbackDays,
              dueAt: nowMs + fallbackDays * 86400000,
              lastReviewedAt: nowMs,
              explicitDue: false,
            };

        cards = cards.map((c) => (c.id === card.id ? updatedCard : c));
        isCardFlipped = false;
        showCardHint = false;
        const remainingDue = getDueQueue();
        const nextCard = remainingDue.find((c) => c.id !== card.id) || remainingDue[0] || null;
        currentReviewCardId = nextCard ? nextCard.id : null;
        setBannerError(null);

        const nextDays = Math.max(1, Math.round(updatedCard.interval || fallbackDays));
        safeToast(`评分「${grade.label}」· 下次复习约 ${nextDays} 天后`, 'success', 1800);
        renderCardsPanel();
      } catch (err) {
        if (!isStillOpen()) return;
        const msg = extractErrorMessage(err, '提交复习评分失败');
        setBannerError(msg);
        safeToast(msg, 'error', 3000);
      } finally {
        reviewingCard = false;
        if (isStillOpen()) renderReviewStage();
      }
    }

    async function handleDeleteCard(card) {
      if (!card || deletingCardIds.has(card.id)) return;
      if (!confirmDeleteCardIds.has(card.id)) {
        confirmDeleteCardIds.add(card.id);
        const prev = confirmCardTimers.get(card.id);
        if (prev) clearTimeout(prev);
        const timer = setTimeout(() => {
          confirmDeleteCardIds.delete(card.id);
          confirmCardTimers.delete(card.id);
          if (isStillOpen()) renderCardsList();
        }, CONFIRM_RESET_MS);
        confirmCardTimers.set(card.id, timer);
        renderCardsList();
        return;
      }

      const prevTimer = confirmCardTimers.get(card.id);
      if (prevTimer) {
        clearTimeout(prevTimer);
        confirmCardTimers.delete(card.id);
      }
      confirmDeleteCardIds.delete(card.id);
      deletingCardIds.add(card.id);
      renderCardsList();

      try {
        await api.deleteKbCard(card.id);
        if (!isStillOpen()) return;
        cards = cards.filter((c) => c.id !== card.id);
        if (currentReviewCardId === card.id) {
          currentReviewCardId = null;
          isCardFlipped = false;
          showCardHint = false;
        }
        serverCardStats = null;
        safeToast('已删除抽认卡', 'info', 1800);
        renderCardsPanel();
      } catch (err) {
        if (!isStillOpen()) return;
        const msg = extractErrorMessage(err, '删除抽认卡失败');
        setBannerError(msg);
        safeToast(msg, 'error', 3000);
      } finally {
        deletingCardIds.delete(card.id);
        if (isStillOpen()) renderCardsList();
      }
    }

    deckSelect.addEventListener('change', () => {
      selectedDeck = deckSelect.value;
      currentReviewCardId = null;
      isCardFlipped = false;
      showCardHint = false;
      void loadCards({ preserveSelection: false });
    });

    toggleAddCardBtn.addEventListener('click', () => setAddCardFormVisible(!showAddCardForm));
    cancelAddCardBtn.addEventListener('click', () => setAddCardFormVisible(false));
    addCardForm.addEventListener('submit', (evt) => void handleSaveCard(evt));

    // =========================================================================
    // Tab 3: Knowledge Graph Rendering & Interactions
    // =========================================================================
    function jumpToNoteFromGraph(node) {
      activeTab = 'notes';
      syncTabsUi();

      const existing =
        allNotesIndex.get(node.id) ||
        notes.find((n) => n.id === node.id) ||
        Array.from(allNotesIndex.values()).find(
          (n) => n.title.toLowerCase() === node.title.toLowerCase()
        );

      if (existing) {
        selectNote(existing);
        safeToast(`已定位至笔记「${existing.title}」`, 'info', 1600);
      } else {
        searchQuery = '';
        activeTagFilter = '';
        noteSearchInput.value = '';
        void loadNotes({ selectId: node.id, keepSelection: false });
      }
    }

    function renderGraphPanel() {
      if (!isStillOpen()) return;
      graphStage.replaceChildren();
      graphStage.classList.remove('has-hover');

      if (graphLoading && !graphData) {
        const loading = document.createElement('div');
        loading.className = 'kb-empty-state';
        loading.textContent = '正在构建知识图谱拓扑…';
        graphStage.appendChild(loading);
        return;
      }

      const nodes = graphData?.nodes || [];
      const allEdges = graphData?.edges || [];
      const visibleEdges = showTagEdges
        ? allEdges
        : allEdges.filter((e) => e.type === 'wiki');

      const wikiEdgeCount = allEdges.filter((e) => e.type === 'wiki').length;
      const tagEdgeCount = allEdges.filter((e) => e.type === 'tag').length;
      graphSummaryText.textContent = `${nodes.length} 个节点 · ${wikiEdgeCount} 条双链 · ${tagEdgeCount} 条标签连线`;
      updateTabBadges();

      if (nodes.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'kb-empty-state';
        const msg = document.createElement('div');
        msg.textContent = '暂无图谱节点：在双链笔记中使用 [[标题]] 或添加相同标签，即可自动生成知识网络。';
        const goNotesBtn = document.createElement('button');
        goNotesBtn.type = 'button';
        goNotesBtn.className = 'kb-btn kb-btn-primary';
        goNotesBtn.textContent = '前往双链笔记';
        goNotesBtn.addEventListener('click', () => switchTab('notes'));
        empty.append(msg, goNotesBtn);
        graphStage.appendChild(empty);
        return;
      }

      const { positioned, byId } = computeKnowledgeGraphLayout(
        nodes,
        visibleEdges,
        760,
        400,
        graphLayoutSeed
      );

      const svg = createSvgEl('svg', {
        class: 'kb-graph-svg',
        role: 'img',
        'aria-label': '双链知识图谱',
        viewBox: '0 0 760 400',
        preserveAspectRatio: 'xMidYMid meet',
      });

      const edgeLayer = createSvgEl('g');
      const nodeLayer = createSvgEl('g');

      const adjacency = new Map();
      for (const n of positioned) adjacency.set(n.id, new Set([n.id]));
      const edgeElements = [];
      const nodeElements = new Map();

      // Render tag edges first, then solid wiki edges on top
      const orderedEdges = [...visibleEdges].sort((a, b) =>
        a.type === b.type ? 0 : a.type === 'tag' ? -1 : 1
      );

      for (const e of orderedEdges) {
        const a = byId.get(e.source);
        const b = byId.get(e.target);
        if (!a || !b) continue;
        adjacency.get(e.source)?.add(e.target);
        adjacency.get(e.target)?.add(e.source);

        const isWiki = e.type === 'wiki';
        const line = createSvgEl('line', {
          class: 'kb-graph-edge',
          x1: a.x.toFixed(1),
          y1: a.y.toFixed(1),
          x2: b.x.toFixed(1),
          y2: b.y.toFixed(1),
          stroke: isWiki ? 'var(--accent)' : 'var(--text-muted)',
          'stroke-width': isWiki ? '1.8' : '1.25',
          'stroke-opacity': isWiki ? '0.68' : '0.42',
          ...(isWiki ? {} : { 'stroke-dasharray': '4 4' }),
        });
        if (e.label) {
          line.appendChild(createSvgEl('title', {}, isWiki ? `双链：${a.title} → ${b.title}` : `共享标签：#${e.label}`));
        }
        edgeLayer.appendChild(line);
        edgeElements.push({ el: line, source: e.source, target: e.target });
      }

      const setHoverFocus = (focusNode) => {
        if (!focusNode) {
          graphStage.classList.remove('has-hover');
          for (const g of nodeElements.values()) g.classList.remove('is-highlighted');
          for (const item of edgeElements) item.el.classList.remove('is-highlighted');
          graphHoverText.textContent = '点击图谱中任意节点即可跳转至对应双链笔记';
          graphHoverMeta.textContent = '';
          return;
        }
        const neighbors = adjacency.get(focusNode.id) || new Set([focusNode.id]);
        graphStage.classList.add('has-hover');
        for (const [id, g] of nodeElements.entries()) {
          g.classList.toggle('is-highlighted', neighbors.has(id));
        }
        for (const item of edgeElements) {
          const hit = item.source === focusNode.id || item.target === focusNode.id;
          item.el.classList.toggle('is-highlighted', hit);
        }
        const tagsStr = focusNode.tags.length ? ` · ${focusNode.tags.map((t) => `#${t}`).join(' ')}` : '';
        graphHoverText.textContent = `节点：${focusNode.title}${tagsStr}`;
        graphHoverMeta.textContent = `${focusNode.degree} 条连接 · 点击跳转`;
      };

      const dense = positioned.length > 18;
      for (const n of positioned) {
        const g = createSvgEl('g', {
          class: 'kb-graph-node',
          transform: `translate(${(n.x - n.w / 2).toFixed(1)}, ${(n.y - n.h / 2).toFixed(1)})`,
          role: 'button',
          tabindex: '0',
          'aria-label': `打开笔记 ${n.title}（${n.degree} 条连接）`,
        });

        const tooltipParts = [n.title, `连接数：${n.degree}`];
        if (n.tags.length) tooltipParts.push(`标签：${n.tags.map((t) => `#${t}`).join(' ')}`);
        g.appendChild(createSvgEl('title', {}, tooltipParts.join('\n')));

        const isHub = n.degree >= 3 || n.pinned;
        const rect = createSvgEl('rect', {
          x: '0',
          y: '0',
          width: n.w,
          height: n.h,
          rx: Math.round(n.h / 2),
          ry: Math.round(n.h / 2),
          fill: isHub ? 'var(--accent-soft)' : 'var(--bg-elevated)',
          stroke: n.pinned
            ? 'var(--warning)'
            : isHub
              ? 'var(--accent)'
              : 'var(--border-strong, var(--border))',
          'stroke-width': isHub ? '1.8' : '1.2',
        });

        const text = createSvgEl(
          'text',
          {
            x: (n.w / 2).toFixed(1),
            y: (n.h / 2 + 4).toFixed(1),
            'text-anchor': 'middle',
            fill: 'var(--text)',
            'font-size': dense ? '10.5' : '11.5',
            'font-weight': isHub ? '600' : '500',
          },
          n.label
        );

        g.append(rect, text);

        if (n.degree > 0) {
          const badgeR = 8;
          const badge = createSvgEl('circle', {
            cx: (n.w - 4).toFixed(1),
            cy: '4',
            r: String(badgeR),
            fill: 'var(--bg-canvas)',
            stroke: 'var(--accent-border)',
            'stroke-width': '1.2',
          });
          const badgeTxt = createSvgEl(
            'text',
            {
              x: (n.w - 4).toFixed(1),
              y: '7.5',
              'text-anchor': 'middle',
              fill: 'var(--accent-text, var(--accent))',
              'font-size': '9',
              'font-weight': '700',
              'font-family': 'var(--font-mono)',
            },
            String(n.degree)
          );
          g.append(badge, badgeTxt);
        }

        g.addEventListener('mouseenter', () => setHoverFocus(n));
        g.addEventListener('mouseleave', () => setHoverFocus(null));
        g.addEventListener('focus', () => setHoverFocus(n));
        g.addEventListener('blur', () => setHoverFocus(null));
        g.addEventListener('click', () => jumpToNoteFromGraph(n));
        g.addEventListener('keydown', (evt) => {
          if (evt.key === 'Enter' || evt.key === ' ') {
            evt.preventDefault();
            jumpToNoteFromGraph(n);
          }
        });

        nodeElements.set(n.id, g);
        nodeLayer.appendChild(g);
      }

      svg.append(edgeLayer, nodeLayer);
      graphStage.appendChild(svg);
    }

    async function loadGraph({ force = false } = {}) {
      if (!force && !graphStale && graphData) {
        renderGraphPanel();
        return;
      }
      const seq = ++graphLoadSeq;
      graphLoading = true;
      syncTabsUi();
      renderGraphPanel();

      try {
        const res = await api.getKbGraph();
        if (!isStillOpen() || seq !== graphLoadSeq) return;
        graphData = normalizeGraphResponse(res);
        graphStale = false;
        setBannerError(null);
      } catch (err) {
        if (!isStillOpen() || seq !== graphLoadSeq) return;
        const msg = extractErrorMessage(err, '加载知识图谱失败');
        setBannerError(msg);
        safeToast(msg, 'error', 3000);
      } finally {
        if (seq === graphLoadSeq) {
          graphLoading = false;
          if (isStillOpen()) {
            syncTabsUi();
            renderGraphPanel();
          }
        }
      }
    }

    // =========================================================================
    // Keyboard Shortcuts (Cleaned up in onCleanup)
    // =========================================================================
    keydownHandler = (event) => {
      if (!isStillOpen()) return;

      // Ctrl/Cmd + S saves note in Notes tab
      if (
        activeTab === 'notes' &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        String(event.key || '').toLowerCase() === 's'
      ) {
        event.preventDefault();
        void handleSaveNote();
        return;
      }

      // Flashcards shortcuts: Space to flip, 1/2/3/4 to grade (only when not typing in an input)
      if (activeTab !== 'cards') return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;

      const activeCard = getActiveReviewCard();
      if (!activeCard || reviewingCard) return;

      if (event.code === 'Space' || event.key === ' ') {
        event.preventDefault();
        toggleCardFlip();
        return;
      }

      if (isCardFlipped && ['1', '2', '3', '4'].includes(event.key)) {
        const grade = SM2_GRADES.find((g) => g.key === event.key);
        if (grade) {
          event.preventDefault();
          void handleReviewCard(activeCard, grade);
        }
      }
    };
    document.addEventListener('keydown', keydownHandler);

    // =========================================================================
    // Initial Mount & Data Fetch
    // =========================================================================
    syncEditorMode();
    syncEditorControls();
    renderLivePreview();
    renderBacklinksBar();
    syncTabsUi();

    // Preload notes & cards counts so topbar badges stay accurate across tabs
    void loadNotes();
    void loadCards();
    if (activeTab === 'graph') {
      void loadGraph({ force: true });
    }

    return modal;
  }

  return { openKnowledgeModal };
}
