// Q — Voice Dictation, Markdown-Clean Podcast TTS Reader & Speaking Practice Studio
// Vanilla browser ESM, zero build step, zero extra dependencies, strictly XSS-safe DOM.

import { showToast } from './state.js';

const STORAGE_KEY = 'q-voice-prefs-v1';
const STYLE_ELEMENT_ID = 'voice-studio-styles';
const PODCAST_BAR_ID = 'voice-podcast-bar';
const MODAL_OVERLAY_ID = 'voice-studio-modal-overlay';
const MAX_CHUNK_CHARS = 220;

const SUPPORTED_LANGS = Object.freeze([
  { code: 'zh-CN', label: '中文 (zh-CN)', shortLabel: '中文' },
  { code: 'en-US', label: 'English (en-US)', shortLabel: 'EN' },
  { code: 'ja-JP', label: '日本語 (ja-JP)', shortLabel: '日本語' },
]);

const SPEED_CYCLE_STEPS = Object.freeze([0.8, 1.0, 1.25, 1.5, 2.0]);

const SAMPLE_TEST_TEXTS = Object.freeze({
  'zh-CN': '你好，欢迎来到 Q 语音与播客朗读工作室。现在你听到的是清晰自然的播客朗读试听效果，祝你今天灵感满满！',
  'en-US': 'Hello! Welcome to the Q Voice and Podcast Studio. This is a quick voice preview to help you pick a natural speed and tone.',
  'ja-JP': 'こんにちは！Q 音声・ポッドキャストスタジオへようこそ。自然な話し方と聞きやすいスピードをお試しいただけます。',
});

const DEFAULT_PREFS = Object.freeze({
  lang: 'zh-CN',
  rate: 1.0,
  voiceURI: '',
  autoRead: false,
  autoSend: false,
});

/**
 * Fun, non-coding voice practice personas for spoken language & conversation coaching.
 */
export const VOICE_PRACTICE_PRESETS = Object.freeze([
  Object.freeze({
    id: 'ielts-coach',
    icon: '🇬🇧',
    title: '雅思/托福口语陪练考官',
    label: '🇬🇧 雅思/托福口语陪练考官',
    lang: 'en-US',
    langLabel: 'en-US',
    description: '模拟真实口语考官提问，每轮给简短自然点评与地道高分替换表达。',
    tags: Object.freeze(['Part 1–3', '即时润色', '口语提分']),
    prompt:
      "Let's start a voice-friendly IELTS/TOEFL speaking practice session! Please act as a warm, encouraging speaking examiner. Keep each reply short and conversational (2 to 4 natural spoken sentences, avoiding heavy markdown lists) so it sounds great when read aloud. Start by greeting me and asking one engaging speaking question. After each of my answers, briefly suggest 1 or 2 more natural expressions and ask a follow-up question.",
  }),
  Object.freeze({
    id: 'daily-english',
    icon: '☕',
    title: '轻松日常英语聊天伙伴',
    label: '☕ 轻松日常英语聊天伙伴',
    lang: 'en-US',
    langLabel: 'en-US',
    description: '像在街角咖啡馆闲聊的老朋友，聊聊电影、旅行、美食与今天的小确幸。',
    tags: Object.freeze(['咖啡馆闲聊', '轻松无压力', '地道口语']),
    prompt:
      "Hey! Let's have a relaxed, coffee-shop style English voice chat. Be my friendly everyday conversation partner—warm, curious, and natural. Keep each reply brief and conversational (2 to 3 sentences, no long lists) so it feels like a real spoken dialogue. Gently suggest a more natural phrasing only when helpful, and start by asking me something fun about my day, favorite food, movies, or travel.",
  }),
  Object.freeze({
    id: 'japanese-chat',
    icon: '🇯🇵',
    title: '日语日常情景对话练习',
    label: '🇯🇵 日语日常情景对话练习',
    lang: 'ja-JP',
    langLabel: 'ja-JP',
    description: '在咖啡店点单、东京旅行、日常寒暄等情景中开口说日语，附轻量小提示。',
    tags: Object.freeze(['情景对话', '自然敬语', '温和纠错']),
    prompt:
      'こんにちは！これから日本語で日常情景の音声会話練習をしましょう。優しいネイティブの会話パートナーとして、カフェ・旅行・日常の話題から一つ選んで自然に話しかけてください。音声で聞き取りやすいように、毎回の返答は短く自然な話し言葉（2〜3文ほど）にして、必要があれば最後に一言だけ丁寧なアドバイスを添えてください。まずは気軽に挨拶して始めてください。',
  }),
  Object.freeze({
    id: 'socrates-walk',
    icon: '🏛️',
    title: '苏格拉底语音哲学散步',
    label: '🏛️ 苏格拉底语音哲学散步',
    lang: 'zh-CN',
    langLabel: 'zh-CN',
    description: '像在雅典林荫道散步般闲聊好奇心、幸福与日常困惑，在温和追问中碰撞灵感。',
    tags: Object.freeze(['播客漫谈', '启发式追问', '放松思辨']),
    prompt:
      '你好！请化身成一位温和、幽默又充满好奇心的现代苏格拉底，陪我来一场轻松的语音哲学散步。请用像播客对谈一样自然亲切的口语回复我（每次控制在 3 到 4 句话，不要使用长列表或复杂排版），先用一个贴近日常又让人眼前一亮的小问题开启我们的散步吧。',
  }),
]);

// --- Safe Utilities ---

function safeToast(message, type = 'info', durationMs = 2600) {
  try {
    if (typeof showToast === 'function') {
      showToast(message, type, durationMs);
    }
  } catch {
    // Ignore toast failures in minimal/headless DOM contexts.
  }
}

function clampRate(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_PREFS.rate;
  const clamped = Math.min(2.0, Math.max(0.7, num));
  return Math.round(clamped * 100) / 100;
}

function formatRate(rate) {
  const r = clampRate(rate);
  if (Math.abs(r - Math.round(r)) < 0.001) return `${r.toFixed(1)}x`;
  if (Math.abs(r * 10 - Math.round(r * 10)) < 0.001) return `${r.toFixed(1)}x`;
  return `${r.toFixed(2)}x`;
}

function normalizeLang(lang) {
  const value = String(lang || '').trim();
  if (SUPPORTED_LANGS.some((item) => item.code === value)) {
    return value;
  }
  const lower = value.toLowerCase();
  if (lower.startsWith('en')) return 'en-US';
  if (lower.startsWith('ja')) return 'ja-JP';
  return 'zh-CN';
}

function langBase(lang) {
  return String(lang || '').trim().toLowerCase().split(/[-_]/)[0] || '';
}

function langMatches(voiceLang, targetLang) {
  const v = String(voiceLang || '').trim().toLowerCase().replace(/_/g, '-');
  const t = String(targetLang || '').trim().toLowerCase().replace(/_/g, '-');
  if (!v || !t) return false;
  return v === t || langBase(v) === langBase(t);
}

function loadPrefs() {
  const base = { ...DEFAULT_PREFS };
  try {
    if (typeof localStorage === 'undefined') return base;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return base;
    return {
      lang: normalizeLang(parsed.lang),
      rate: clampRate(parsed.rate),
      voiceURI: typeof parsed.voiceURI === 'string' ? parsed.voiceURI : '',
      autoRead: Boolean(parsed.autoRead),
      autoSend: Boolean(parsed.autoSend),
    };
  } catch {
    return base;
  }
}

function savePrefs(prefs) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        lang: normalizeLang(prefs.lang),
        rate: clampRate(prefs.rate),
        voiceURI: typeof prefs.voiceURI === 'string' ? prefs.voiceURI : '',
        autoRead: Boolean(prefs.autoRead),
        autoSend: Boolean(prefs.autoSend),
      })
    );
  } catch {
    // Ignore storage quota or restricted context errors.
  }
}

function getSpeechRecognitionCtor() {
  if (typeof window === 'undefined') return null;
  const ctor = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  return typeof ctor === 'function' ? ctor : null;
}

function getSpeechSynthesisApi() {
  if (typeof window === 'undefined') return null;
  const synth = window.speechSynthesis || null;
  const hasUtterance = typeof window.SpeechSynthesisUtterance === 'function';
  if (!synth || typeof synth.speak !== 'function' || !hasUtterance) {
    return null;
  }
  return synth;
}

function createEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

// --- Markdown Cleaning & Natural Podcast Sentence Chunking ---

function cleanMarkdownForSpeech(rawText) {
  let text = String(rawText ?? '');
  if (!text.trim()) return '';

  text = text.replace(/\r\n?/g, '\n');

  // 1. Replace fenced code blocks (closed and unclosed trailing) with natural spoken placeholder.
  text = text.replace(
    /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?)?\n[ \t]*\2[ \t]*(?=\n|$)/g,
    '$1一段代码。\n'
  );
  text = text.replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*[\s\S]*$/g, '$1一段代码。\n');

  // 2. Strip HTML comments and convert structural HTML tags into pauses.
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(
    /<\/?(?:p|div|li|tr|h[1-6]|blockquote|section|article|pre|ul|ol|table|thead|tbody)[^>]*>/gi,
    '\n'
  );
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, '');

  // 3. Remove reference link definition lines.
  text = text.replace(/^[ \t]*\[[^\]]+\]:[ \t]*\S+.*$/gm, '');

  // 4. Images: keep alt text if meaningful.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt) => {
    const cleanAlt = String(alt || '').trim();
    return cleanAlt ? `图片，${cleanAlt}` : '';
  });

  // 5. Markdown links: read label naturally, replace URL-only labels with "链接".
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, (_m, label) => {
    const cleanLabel = String(label || '').trim();
    if (!cleanLabel || /^(?:https?:\/\/|www\.)/i.test(cleanLabel)) {
      return '链接';
    }
    return cleanLabel;
  });
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');

  // 6. Autolinks & bare URLs -> "链接".
  text = text.replace(/<https?:\/\/[^>]+>/gi, '链接');
  text = text.replace(/\b(?:https?:\/\/|www\.)[^\s<>()[\]"'，。！？；：、]+/gi, '链接');

  // 7. Inline code: strip backticks while keeping readable content.
  text = text.replace(/`+([^`\n]+)`+/g, '$1');
  text = text.replace(/`/g, '');

  // 8. Headings: strip leading # markers and add natural sentence pause.
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm, (_m, heading) => {
    const cleanHeading = String(heading || '').trim();
    if (!cleanHeading) return '';
    return /[。！？.!?：:；;]$/.test(cleanHeading) ? cleanHeading : `${cleanHeading}。`;
  });

  // 9. Horizontal rules.
  text = text.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '\n');

  // 10. Blockquotes.
  text = text.replace(/^[ \t]*>[ \t]?/gm, '');

  // 11. Markdown tables.
  text = text.replace(
    /^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*:?-{2,}:?[ \t]*\|?[ \t]*$/gm,
    ''
  );
  text = text.replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_m, row) => {
    const cells = String(row || '')
      .split('|')
      .map((c) => c.trim())
      .filter(Boolean);
    return cells.length ? `${cells.join('，')}。` : '';
  });

  // 12. Task checkboxes & unordered list bullets.
  text = text.replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/gm, '');
  text = text.replace(/^[ \t]*[-*+][ \t]+/gm, '');

  // 13. Bold, italic, strikethrough.
  text = text.replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  text = text.replace(/___([^_\n]+)___/g, '$1');
  text = text.replace(/__([^_\n]+)__/g, '$1');
  text = text.replace(/~~([^~\n]+)~~/g, '$1');
  text = text.replace(
    /(^|[\s(（【「『“"'，。！？、：；])\*([^*\n]+)\*(?=$|[\s)）】」』”"'，。！？、：；.,!?])/g,
    '$1$2'
  );
  text = text.replace(
    /(^|[\s(（【「『“"'，。！？、：；])_([^_\n]+)_(?=$|[\s)）】」』”"'，。！？、：；.,!?])/g,
    '$1$2'
  );
  text = text.replace(/\*\*/g, '').replace(/~~/g, '');

  // 14. Unescape backslash-escaped markdown characters.
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1');

  // 15. Clean extra spacing while preserving line breaks for natural phrasing.
  text = text
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();

  return text;
}

function hasCjkChars(str) {
  return /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/.test(str);
}

function splitLongSentence(sentence, maxLen) {
  const clean = sentence.trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];

  const pieces = [];
  // Prefer splitting on clause boundaries first.
  const clauseRegex = /[^，,、：:；;—–]+(?:[，,、：:；;—–]+|$)/g;
  const clauses = clean.match(clauseRegex) || [clean];
  let current = '';

  const pushSliceHard = (segment) => {
    let rest = segment.trim();
    while (rest.length > maxLen) {
      let cut = -1;
      // Try splitting on whitespace near maxLen for Latin text.
      const windowStr = rest.slice(0, maxLen + 1);
      const lastSpace = windowStr.lastIndexOf(' ');
      if (lastSpace >= Math.floor(maxLen * 0.45)) {
        cut = lastSpace;
      } else {
        cut = maxLen;
      }
      const head = rest.slice(0, cut).trim();
      if (head) pieces.push(head);
      rest = rest.slice(cut).trim();
    }
    if (rest) pieces.push(rest);
  };

  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause) continue;
    if (clause.length > maxLen) {
      if (current) {
        pieces.push(current);
        current = '';
      }
      pushSliceHard(clause);
      continue;
    }
    if (!current) {
      current = clause;
    } else {
      const joiner = hasCjkChars(current) || hasCjkChars(clause) ? '' : ' ';
      if (current.length + joiner.length + clause.length <= maxLen) {
        current = `${current}${joiner}${clause}`;
      } else {
        pieces.push(current);
        current = clause;
      }
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

function splitParagraphIntoSentences(paragraph) {
  const text = paragraph.trim();
  if (!text) return [];

  const sentences = [];
  const abbrevPattern = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|U\.S|U\.K)$/i;
  let start = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    let isBoundary = false;

    if (ch === '。' || ch === '！' || ch === '？' || ch === '；') {
      isBoundary = true;
    } else if (ch === '!' || ch === '?' || ch === ';') {
      const next = text[i + 1] || '';
      if (!next || /\s|["'”’」』)）]/.test(next) || hasCjkChars(next)) {
        isBoundary = true;
      }
    } else if (ch === '.') {
      const prev = text[i - 1] || '';
      const next = text[i + 1] || '';
      // Avoid splitting decimals like 3.14, ellipsis mid-run, or common abbreviations.
      const isDecimal = /\d/.test(prev) && /\d/.test(next);
      const isMidEllipsis = next === '.';
      const prefix = text.slice(Math.max(start, i - 12), i);
      const isAbbrev = abbrevPattern.test(prefix);
      if (!isDecimal && !isMidEllipsis && !isAbbrev && (!next || /\s|["'”’」』)）]/.test(next))) {
        isBoundary = true;
      }
    }

    if (isBoundary) {
      // Include trailing closing punctuation/quotes attached to the sentence.
      while (i + 1 < text.length && /[。！？!?."”’'」』）)]/.test(text[i + 1])) {
        i += 1;
      }
      const chunk = text.slice(start, i + 1).trim();
      if (chunk) sentences.push(chunk);
      start = i + 1;
    }
  }

  const tail = text.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

function splitIntoSpeechChunks(cleanText, maxLen = MAX_CHUNK_CHARS) {
  const input = String(cleanText || '').trim();
  if (!input) return [];

  const hardMax = Math.max(40, Math.min(MAX_CHUNK_CHARS, Number(maxLen) || MAX_CHUNK_CHARS));
  const paragraphs = input.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];

  for (const para of paragraphs) {
    const rawSentences = splitParagraphIntoSentences(para);
    const isCjk = hasCjkChars(para);
    // CJK speaks ~4 chars/sec so shorter chunk ceilings prevent Chrome's 15-second cutoff even at 0.8x.
    const sentenceCap = isCjk ? Math.min(hardMax, 110) : hardMax;
    const mergeCap = isCjk ? Math.min(sentenceCap, 56) : Math.min(sentenceCap, 155);

    const normalized = [];
    for (const s of rawSentences) {
      const parts = splitLongSentence(s, sentenceCap);
      for (const p of parts) {
        if (p) normalized.push(p);
      }
    }

    let buffer = '';
    for (const seg of normalized) {
      if (!buffer) {
        buffer = seg;
        continue;
      }
      const joiner = isCjk ? '' : ' ';
      if (buffer.length + joiner.length + seg.length <= mergeCap) {
        buffer = `${buffer}${joiner}${seg}`;
      } else {
        chunks.push(buffer);
        buffer = seg;
      }
    }
    if (buffer) chunks.push(buffer);
  }

  return chunks;
}

// --- Scoped Stylesheet Injection ---

function ensureVoiceStudioStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(STYLE_ELEMENT_ID)) return;

  const style = document.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = `
/* Q Voice & Podcast Studio Scoped Styles */
#${MODAL_OVERLAY_ID} .agent-modal-dialog {
  width: min(740px, 100%);
}

.vs-root {
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--text);
}

.vs-status-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.vs-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: 11.5px;
  line-height: 1.4;
}

.vs-badge-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--text-dim);
  flex-shrink: 0;
}

.vs-badge.is-ok {
  border-color: var(--success-border);
  background: var(--success-soft);
  color: var(--success);
}
.vs-badge.is-ok .vs-badge-dot {
  background: var(--success);
}

.vs-badge.is-warn {
  border-color: var(--warning-border);
  background: var(--warning-soft);
  color: var(--warning);
}
.vs-badge.is-warn .vs-badge-dot {
  background: var(--warning);
}

.vs-badge.is-live {
  border-color: var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
}
.vs-badge.is-live .vs-badge-dot {
  background: var(--danger);
  animation: vs-pulse 1.1s ease-in-out infinite;
}

.vs-badge.is-playing {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-text);
}
.vs-badge.is-playing .vs-badge-dot {
  background: var(--accent);
  animation: vs-pulse 1.1s ease-in-out infinite;
}

.vs-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
}

.vs-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.vs-section-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--text-muted);
}

.vs-section-hint {
  font-size: 11.5px;
  color: var(--text-dim);
}

/* Tactile Dictation Hero */
.vs-dictation-hero {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.vs-dictation-cta {
  width: 100%;
  min-height: 48px;
  padding: 10px 16px;
  border-radius: 8px;
  border: 1px solid var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-text);
  font-size: 14px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  cursor: pointer;
  transition: background-color 0.14s ease, border-color 0.14s ease, transform 0.1s ease;
}

.vs-dictation-cta:hover:not(:disabled) {
  border-color: var(--accent);
  background: var(--bg-selected);
  color: var(--text);
}

.vs-dictation-cta:active:not(:disabled) {
  transform: scale(0.992);
}

.vs-dictation-cta.is-listening {
  border-color: var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
  box-shadow: 0 0 0 2px var(--danger-soft);
}

.vs-dictation-cta:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.vs-transcript-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  min-height: 76px;
}

.vs-transcript-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.vs-transcript-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-dim);
}

.vs-transcript-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.vs-mini-btn {
  height: 22px;
  padding: 0 8px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-muted);
  font-size: 11px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
}

.vs-mini-btn:hover:not(:disabled) {
  border-color: var(--border-strong);
  background: var(--bg-hover);
  color: var(--text);
}

.vs-transcript-body {
  font-size: 13px;
  line-height: 1.55;
  color: var(--text);
  white-space: pre-wrap;
  word-break: break-word;
  min-height: 22px;
}

.vs-transcript-placeholder {
  color: var(--text-dim);
  font-size: 12.5px;
}

.vs-transcript-interim {
  color: var(--accent-text);
  opacity: 0.9;
}

/* Controls Grid */
.vs-controls-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 12px;
}

.vs-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.vs-field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
}

.vs-select {
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text);
  font-size: 12.5px;
  outline: none;
}

.vs-select:hover {
  border-color: var(--border-strong);
}

.vs-select:focus {
  border-color: var(--border-focus);
}

/* Rate Slider Row */
.vs-rate-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
}

.vs-rate-label-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 112px;
}

.vs-rate-value {
  min-width: 44px;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-text);
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  text-align: center;
}

.vs-slider {
  flex: 1 1 160px;
  min-width: 120px;
  accent-color: var(--accent);
  cursor: pointer;
}

.vs-btn {
  height: 32px;
  padding: 0 12px;
  border-radius: 6px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elevated);
  color: var(--text);
  font-size: 12.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  white-space: nowrap;
}

.vs-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--accent-border);
}

.vs-btn.is-primary {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-text);
}

.vs-btn.is-primary:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--text);
}

/* Toggle Switches */
.vs-switches {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.vs-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  cursor: pointer;
  user-select: none;
}

.vs-switch-row:hover {
  border-color: var(--border-strong);
}

.vs-switch-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.vs-switch-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
}

.vs-switch-desc {
  font-size: 11.5px;
  color: var(--text-muted);
}

.vs-switch-control {
  position: relative;
  width: 38px;
  height: 22px;
  flex-shrink: 0;
}

.vs-switch-input {
  position: absolute;
  inset: 0;
  opacity: 0;
  margin: 0;
  cursor: pointer;
}

.vs-switch-track {
  position: absolute;
  inset: 0;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elevated);
  transition: background-color 0.14s ease, border-color 0.14s ease;
  pointer-events: none;
}

.vs-switch-track::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  background: var(--text-muted);
  transition: transform 0.14s ease, background-color 0.14s ease;
}

.vs-switch-input:checked + .vs-switch-track {
  border-color: var(--accent);
  background: var(--accent);
}

.vs-switch-input:checked + .vs-switch-track::after {
  transform: translateX(16px);
  background: #ffffff;
}

.vs-switch-input:focus-visible + .vs-switch-track {
  outline: 1.5px solid var(--border-focus);
  outline-offset: 2px;
}

/* Practice Persona Cards */
.vs-presets-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.vs-preset-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 13px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text);
  text-align: left;
  transition: border-color 0.14s ease, background-color 0.14s ease, transform 0.12s ease;
}

.vs-preset-card:hover {
  border-color: var(--accent-border);
  background: var(--bg-hover);
  transform: translateY(-1px);
}

.vs-preset-card:active {
  transform: translateY(0);
}

.vs-preset-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.vs-preset-title-wrap {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.vs-preset-icon {
  font-size: 18px;
  line-height: 1;
  flex-shrink: 0;
}

.vs-preset-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  line-height: 1.35;
}

.vs-preset-lang {
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 10.5px;
  white-space: nowrap;
  flex-shrink: 0;
}

.vs-preset-desc {
  font-size: 12px;
  line-height: 1.48;
  color: var(--text-secondary);
}

.vs-preset-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: auto;
  flex-wrap: wrap;
}

.vs-preset-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.vs-preset-tag {
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
  color: var(--text-muted);
  font-size: 10.5px;
}

.vs-preset-cta {
  font-size: 11px;
  font-weight: 500;
  color: var(--accent-text);
  white-space: nowrap;
}

/* Floating Podcast Mini-Player Bar */
#${PODCAST_BAR_ID} {
  position: fixed;
  right: 20px;
  bottom: 116px;
  z-index: 80;
  width: min(392px, calc(100vw - 32px));
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 13px;
  border-radius: 10px;
  border: 1px solid var(--border-strong);
  background: var(--bg-elevated);
  color: var(--text);
  box-shadow: 0 14px 36px rgb(0 0 0 / 0.34);
  animation: slide-up 0.16s ease-out;
}

:root[data-theme="light"] #${PODCAST_BAR_ID} {
  background: var(--bg-canvas);
  box-shadow: 0 12px 32px rgb(29 27 25 / 0.14), 0 1px 3px rgb(29 27 25 / 0.06);
}

#${PODCAST_BAR_ID}[hidden] {
  display: none !important;
}

.vs-bar-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.vs-bar-heading {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.vs-wave {
  display: inline-flex;
  align-items: flex-end;
  gap: 2px;
  height: 13px;
  width: 14px;
  flex-shrink: 0;
}

.vs-wave span {
  display: block;
  width: 3px;
  height: 5px;
  border-radius: 999px;
  background: var(--accent);
  animation: vs-wave-bar 0.9s ease-in-out infinite;
}

.vs-wave span:nth-child(2) {
  animation-delay: 0.2s;
  height: 11px;
}

.vs-wave span:nth-child(3) {
  animation-delay: 0.4s;
  height: 7px;
}

#${PODCAST_BAR_ID}.is-paused .vs-wave span {
  animation: none;
  height: 4px;
  opacity: 0.55;
}

.vs-bar-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.vs-bar-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.vs-bar-progress-pill {
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-canvas);
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.vs-bar-snippet {
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.vs-bar-track {
  width: 100%;
  height: 3px;
  border-radius: 999px;
  background: var(--border);
  overflow: hidden;
}

.vs-bar-track-fill {
  height: 100%;
  width: 0%;
  border-radius: 999px;
  background: var(--accent);
  transition: width 0.18s ease;
}

.vs-bar-controls {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.vs-bar-btn-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.vs-bar-btn {
  height: 27px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--border-strong);
  background: var(--bg-canvas);
  color: var(--text);
  font-size: 12px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
}

.vs-bar-btn:hover {
  background: var(--bg-hover);
}

.vs-bar-btn.is-primary {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-text);
}

.vs-bar-btn.is-danger {
  border-color: var(--danger-border);
  background: var(--danger-soft);
  color: var(--danger);
}

.vs-speed-pill {
  height: 27px;
  min-width: 48px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--border-strong);
  background: var(--bg-canvas);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.vs-speed-pill:hover {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent-text);
}

@keyframes vs-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}

@keyframes vs-wave-bar {
  0%, 100% { height: 4px; }
  50% { height: 13px; }
}

@media (max-width: 640px) {
  .vs-controls-grid,
  .vs-presets-grid {
    grid-template-columns: 1fr;
  }

  #${PODCAST_BAR_ID} {
    right: 12px;
    left: 12px;
    width: auto;
    bottom: 96px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .vs-badge.is-live .vs-badge-dot,
  .vs-badge.is-playing .vs-badge-dot,
  .vs-wave span,
  #${PODCAST_BAR_ID} {
    animation: none;
  }
}
`;
  document.head.appendChild(style);
}

// --- Main Studio Initializer ---

/**
 * Initialize Q's Voice Dictation, Podcast TTS Reader, and Speaking Practice Studio.
 *
 * @param {object} [options]
 * @param {(opts: { id: string, title: string, type: string, onCleanup?: () => void }) => { overlay: HTMLElement, body: HTMLElement, close?: () => void, isOpen: () => boolean }} [options.openAgentModal]
 * @param {(text: string) => void} [options.onDictationInterim]
 * @param {(text: string) => void} [options.onDictationFinal]
 * @param {(text: string) => void} [options.onAutoSendText]
 * @param {(preset: typeof VOICE_PRACTICE_PRESETS[number]) => void} [options.onStartRoleplayPrompt]
 * @param {(state: Record<string, any>) => void} [options.onStateChange]
 */
export function initVoiceStudio({
  openAgentModal,
  onDictationInterim,
  onDictationFinal,
  onAutoSendText,
  onStartRoleplayPrompt,
  onStateChange,
} = {}) {
  const SpeechRecognitionCtor = getSpeechRecognitionCtor();
  const speechSynth = getSpeechSynthesisApi();
  const hasRecognition = Boolean(SpeechRecognitionCtor);
  const hasSynthesis = Boolean(speechSynth);

  let destroyed = false;
  let prefs = loadPrefs();
  /** @type {SpeechSynthesisVoice[]} */
  let availableVoices = [];

  // Dictation state
  let recognition = null;
  let listening = false;
  let manualStopRequested = false;
  let finalEmittedThisRun = false;
  let previewFinalText = '';
  let previewInterimText = '';

  // Podcast TTS playback state
  let playSeq = 0;
  let currentUtterance = null;
  const playback = {
    active: false,
    paused: false,
    title: '播客朗读',
    lang: prefs.lang,
    chunks: [],
    index: 0,
  };

  // Floating Podcast Bar DOM refs
  let barEl = null;
  let barTitleEl = null;
  let barProgressPillEl = null;
  let barSnippetEl = null;
  let barTrackFillEl = null;
  let barPauseBtn = null;
  let barSpeedBtn = null;

  // Open Modal DOM refs (detached when modal closes)
  let activeModalHandle = null;
  let modalRefs = null;

  // --- Voices Management ---

  function readVoicesSafely() {
    if (!speechSynth || typeof speechSynth.getVoices !== 'function') return [];
    try {
      const list = speechSynth.getVoices();
      return Array.isArray(list) ? list.filter((v) => v && typeof v.name === 'string') : [];
    } catch {
      return [];
    }
  }

  function refreshVoices() {
    availableVoices = readVoicesSafely();
    syncModalVoiceOptions();
    syncModalStatusBadges();
  }

  function findVoiceByURI(uri) {
    if (!uri) return null;
    return availableVoices.find((v) => v.voiceURI === uri) || null;
  }

  function scoreVoice(voice, targetLang) {
    let score = 0;
    const vLang = String(voice.lang || '').toLowerCase().replace(/_/g, '-');
    const tLang = String(targetLang || '').toLowerCase().replace(/_/g, '-');
    const name = String(voice.name || '').toLowerCase();

    if (vLang === tLang) score += 60;
    else if (langBase(vLang) === langBase(tLang)) score += 35;

    if (name.includes('natural') || name.includes('neural') || name.includes('online')) score += 20;
    if (name.includes('google') || name.includes('microsoft')) score += 10;
    if (voice.localService) score += 4;
    if (voice.default) score += 2;
    return score;
  }

  function pickVoiceForLang(targetLang, preferredURI) {
    if (!availableVoices.length) {
      availableVoices = readVoicesSafely();
    }
    if (!availableVoices.length) return null;

    if (preferredURI) {
      const exact = findVoiceByURI(preferredURI);
      if (exact) return exact;
    }

    const candidates = availableVoices.filter((v) => langMatches(v.lang, targetLang));
    if (!candidates.length) return null;
    candidates.sort((a, b) => scoreVoice(b, targetLang) - scoreVoice(a, targetLang));
    return candidates[0] || null;
  }

  // --- State Broadcast ---

  function getConfig() {
    return {
      lang: prefs.lang,
      rate: prefs.rate,
      voiceURI: prefs.voiceURI,
      autoRead: prefs.autoRead,
      autoSend: prefs.autoSend,
    };
  }

  function emitStateChange() {
    if (destroyed || typeof onStateChange !== 'function') return;
    try {
      onStateChange({
        isListening: listening,
        isSpeaking: playback.active,
        isPaused: playback.active && playback.paused,
        autoRead: prefs.autoRead,
        autoSend: prefs.autoSend,
        lang: prefs.lang,
        rate: prefs.rate,
        voiceURI: prefs.voiceURI,
        chunkIndex: playback.active ? playback.index : -1,
        chunkCount: playback.active ? playback.chunks.length : 0,
        title: playback.active ? playback.title : '',
        currentSnippet: playback.active ? (playback.chunks[playback.index] || '') : '',
        capabilities: {
          speechRecognition: hasRecognition,
          speechSynthesis: hasSynthesis,
        },
      });
    } catch {
      // Ignore external callback errors.
    }
  }

  function updatePrefs(patch, { silent = false } = {}) {
    const next = {
      lang: patch.lang !== undefined ? normalizeLang(patch.lang) : prefs.lang,
      rate: patch.rate !== undefined ? clampRate(patch.rate) : prefs.rate,
      voiceURI: patch.voiceURI !== undefined ? String(patch.voiceURI || '') : prefs.voiceURI,
      autoRead: patch.autoRead !== undefined ? Boolean(patch.autoRead) : prefs.autoRead,
      autoSend: patch.autoSend !== undefined ? Boolean(patch.autoSend) : prefs.autoSend,
    };
    prefs = next;
    savePrefs(prefs);
    syncPodcastBar();
    syncModalControls();
    if (!silent) emitStateChange();
  }

  // --- Floating Podcast Mini-Player Bar ---

  function ensurePodcastBar() {
    if (destroyed || typeof document === 'undefined' || !document.body) return null;
    ensureVoiceStudioStyles();

    const existing = document.getElementById(PODCAST_BAR_ID);
    if (existing && barEl === existing) return barEl;
    if (existing) existing.remove();

    barEl = createEl('aside', 'vs-podcast-bar');
    barEl.id = PODCAST_BAR_ID;
    barEl.hidden = true;
    barEl.setAttribute('role', 'region');
    barEl.setAttribute('aria-label', '播客朗读播放器');

    const topRow = createEl('div', 'vs-bar-top');
    const heading = createEl('div', 'vs-bar-heading');

    const wave = createEl('span', 'vs-wave');
    wave.setAttribute('aria-hidden', 'true');
    wave.append(createEl('span'), createEl('span'), createEl('span'));

    barTitleEl = createEl('span', 'vs-bar-title', '播客朗读');
    heading.append(wave, barTitleEl);

    const meta = createEl('div', 'vs-bar-meta');
    barProgressPillEl = createEl('span', 'vs-bar-progress-pill', '0 / 0 句');
    meta.appendChild(barProgressPillEl);

    if (typeof openAgentModal === 'function') {
      const studioBtn = createEl('button', 'vs-mini-btn', '工作室');
      studioBtn.type = 'button';
      studioBtn.title = '打开语音对话与播客朗读工作室';
      studioBtn.setAttribute('aria-label', '打开语音工作室');
      studioBtn.addEventListener('click', () => openVoiceModal());
      meta.appendChild(studioBtn);
    }

    topRow.append(heading, meta);

    barSnippetEl = createEl('div', 'vs-bar-snippet');
    barSnippetEl.setAttribute('aria-live', 'polite');

    const track = createEl('div', 'vs-bar-track');
    track.setAttribute('aria-hidden', 'true');
    barTrackFillEl = createEl('div', 'vs-bar-track-fill');
    track.appendChild(barTrackFillEl);

    const controlsRow = createEl('div', 'vs-bar-controls');
    const btnGroup = createEl('div', 'vs-bar-btn-group');

    barPauseBtn = createEl('button', 'vs-bar-btn is-primary', '暂停');
    barPauseBtn.type = 'button';
    barPauseBtn.setAttribute('aria-label', '暂停或继续朗读');
    barPauseBtn.addEventListener('click', () => pauseResumeSpeaking());

    const stopBtn = createEl('button', 'vs-bar-btn is-danger', '停止');
    stopBtn.type = 'button';
    stopBtn.setAttribute('aria-label', '停止朗读');
    stopBtn.addEventListener('click', () => stopSpeaking());

    btnGroup.append(barPauseBtn, stopBtn);

    barSpeedBtn = createEl('button', 'vs-speed-pill', formatRate(prefs.rate));
    barSpeedBtn.type = 'button';
    barSpeedBtn.title = '点击循环切换朗读语速';
    barSpeedBtn.setAttribute('aria-label', '切换朗读语速');
    barSpeedBtn.addEventListener('click', () => cyclePlaybackSpeed());

    controlsRow.append(btnGroup, barSpeedBtn);
    barEl.append(topRow, barSnippetEl, track, controlsRow);
    document.body.appendChild(barEl);

    return barEl;
  }

  function syncPodcastBar() {
    if (!barEl) {
      if (!playback.active) return;
      ensurePodcastBar();
    }
    if (!barEl) return;

    if (!playback.active || !playback.chunks.length) {
      barEl.hidden = true;
      barEl.classList.remove('is-paused');
      return;
    }

    const total = playback.chunks.length;
    const currentIdx = Math.min(Math.max(0, playback.index), total - 1);
    const snippet = playback.chunks[currentIdx] || '';
    const pct = Math.round(((currentIdx + 1) / total) * 100);

    barEl.hidden = false;
    barEl.classList.toggle('is-paused', playback.paused);
    if (barTitleEl) {
      barTitleEl.textContent = playback.paused
        ? `${playback.title} · 已暂停`
        : playback.title;
    }
    if (barProgressPillEl) {
      barProgressPillEl.textContent = `${currentIdx + 1} / ${total} 句`;
    }
    if (barSnippetEl) {
      barSnippetEl.textContent = snippet;
    }
    if (barTrackFillEl) {
      barTrackFillEl.style.width = `${pct}%`;
    }
    if (barPauseBtn) {
      barPauseBtn.textContent = playback.paused ? '继续' : '暂停';
    }
    if (barSpeedBtn) {
      barSpeedBtn.textContent = formatRate(prefs.rate);
    }
  }

  function cyclePlaybackSpeed() {
    const current = clampRate(prefs.rate);
    let nextRate = SPEED_CYCLE_STEPS[0];
    for (const step of SPEED_CYCLE_STEPS) {
      if (step > current + 0.01) {
        nextRate = step;
        break;
      }
    }
    updatePrefs({ rate: nextRate });

    // Apply immediately to current chunk when actively playing.
    if (playback.active && !playback.paused && speechSynth) {
      const seq = ++playSeq;
      try {
        speechSynth.cancel();
      } catch {
        // Ignore cancel errors.
      }
      speakChunkAt(playback.index, seq);
    }
  }

  // --- Podcast TTS Engine ---

  function resetPlaybackState({ cancelSynth = true, notify = true } = {}) {
    playSeq += 1;
    currentUtterance = null;
    if (cancelSynth && speechSynth) {
      try {
        speechSynth.cancel();
      } catch {
        // Ignore speechSynthesis cancel errors.
      }
    }
    const wasActive = playback.active;
    playback.active = false;
    playback.paused = false;
    playback.chunks = [];
    playback.index = 0;
    syncPodcastBar();
    syncModalStatusBadges();
    syncModalTestButton();
    if (notify && wasActive) {
      emitStateChange();
    }
  }

  function speakChunkAt(index, seq) {
    if (destroyed || seq !== playSeq || !speechSynth) return;

    if (index >= playback.chunks.length) {
      resetPlaybackState({ cancelSynth: false, notify: true });
      return;
    }

    playback.index = index;
    playback.active = true;
    playback.paused = false;
    syncPodcastBar();
    syncModalStatusBadges();
    syncModalTestButton();
    emitStateChange();

    const chunkText = playback.chunks[index];
    let utterance;
    try {
      utterance = new window.SpeechSynthesisUtterance(chunkText);
    } catch {
      resetPlaybackState({ cancelSynth: false, notify: true });
      safeToast('当前浏览器环境无法创建语音朗读任务', 'warning');
      return;
    }

    const chosenVoice = pickVoiceForLang(playback.lang, prefs.voiceURI);
    if (chosenVoice) {
      utterance.voice = chosenVoice;
      utterance.lang = chosenVoice.lang || playback.lang;
    } else {
      utterance.lang = playback.lang;
    }
    utterance.rate = clampRate(prefs.rate);
    utterance.pitch = 1.0;

    currentUtterance = utterance;

    utterance.onend = () => {
      if (destroyed || seq !== playSeq) return;
      currentUtterance = null;
      speakChunkAt(index + 1, seq);
    };

    utterance.onerror = (event) => {
      if (destroyed || seq !== playSeq) return;
      currentUtterance = null;
      const errCode = String(event?.error || '');
      if (errCode === 'canceled' || errCode === 'interrupted') {
        return;
      }
      resetPlaybackState({ cancelSynth: false, notify: true });
      safeToast('语音朗读被中断或当前设备不支持朗读输出', 'warning');
    };

    try {
      speechSynth.speak(utterance);
    } catch {
      resetPlaybackState({ cancelSynth: false, notify: true });
      safeToast('语音朗读启动失败，请检查系统语音服务', 'warning');
    }
  }

  function speakText(rawText, options = {}) {
    if (destroyed) return false;
    if (!hasSynthesis || !speechSynth) {
      safeToast('当前浏览器不支持语音朗读 (SpeechSynthesis)', 'warning');
      return false;
    }

    const cleaned = cleanMarkdownForSpeech(rawText);
    const chunks = splitIntoSpeechChunks(cleaned, MAX_CHUNK_CHARS);
    if (!chunks.length) {
      return false;
    }

    const opts = options && typeof options === 'object' ? options : {};
    const title = String(opts.title || '播客朗读').trim() || '播客朗读';
    const lang = opts.lang ? normalizeLang(opts.lang) : prefs.lang;

    // Cancel any previous playback cleanly before queuing the new text.
    const seq = ++playSeq;
    currentUtterance = null;
    try {
      speechSynth.cancel();
    } catch {
      // Ignore cancel errors.
    }

    playback.active = true;
    playback.paused = false;
    playback.title = title;
    playback.lang = lang;
    playback.chunks = chunks;
    playback.index = 0;

    ensurePodcastBar();
    speakChunkAt(0, seq);
    return true;
  }

  function stopSpeaking() {
    resetPlaybackState({ cancelSynth: true, notify: true });
  }

  function pauseResumeSpeaking() {
    if (destroyed || !playback.active || !speechSynth) return false;

    if (!playback.paused) {
      playback.paused = true;
      try {
        speechSynth.pause();
      } catch {
        // Ignore browser pause errors.
      }
      syncPodcastBar();
      syncModalStatusBadges();
      emitStateChange();
      return true;
    }

    playback.paused = false;
    let resumed = false;
    try {
      speechSynth.resume();
      resumed = Boolean(speechSynth.speaking || speechSynth.pending);
    } catch {
      resumed = false;
    }

    // Chromium fallback: if the paused utterance was dropped by the engine, restart current chunk.
    if (!resumed) {
      const seq = ++playSeq;
      try {
        speechSynth.cancel();
      } catch {
        // Ignore cancel errors.
      }
      speakChunkAt(playback.index, seq);
      return false;
    }

    syncPodcastBar();
    syncModalStatusBadges();
    emitStateChange();
    return false;
  }

  // --- Voice Dictation Engine ---

  function mapRecognitionError(errorCode) {
    switch (String(errorCode || '').toLowerCase()) {
      case 'not-allowed':
      case 'service-not-allowed':
        return '麦克风权限未授权，请在浏览器地址栏允许使用麦克风';
      case 'audio-capture':
        return '未检测到可用麦克风设备';
      case 'no-speech':
        return '未检测到说话声音，请靠近麦克风再试一次';
      case 'network':
        return '语音识别服务暂时不可用，请检查网络连接';
      case 'language-not-supported':
        return `当前浏览器不支持所选语言 (${prefs.lang}) 的语音识别`;
      case 'aborted':
        return '';
      default:
        return errorCode ? `语音识别出错：${errorCode}` : '语音识别未能启动';
    }
  }

  function emitFinalDictation(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    finalEmittedThisRun = true;
    previewFinalText = previewFinalText ? `${previewFinalText} ${clean}` : clean;
    previewInterimText = '';
    syncModalTranscript();

    try {
      if (prefs.autoSend && typeof onAutoSendText === 'function') {
        onAutoSendText(clean);
      } else if (typeof onDictationFinal === 'function') {
        onDictationFinal(clean);
      }
    } catch {
      // Ignore caller callback errors.
    }
  }

  function stopDictationInternal({ abort = false } = {}) {
    manualStopRequested = true;
    const rec = recognition;
    if (!rec) {
      if (listening) {
        listening = false;
        syncModalDictationUi();
        syncModalStatusBadges();
        emitStateChange();
      }
      return;
    }
    try {
      if (abort && typeof rec.abort === 'function') {
        rec.abort();
      } else if (typeof rec.stop === 'function') {
        rec.stop();
      }
    } catch {
      recognition = null;
      listening = false;
      syncModalDictationUi();
      syncModalStatusBadges();
      emitStateChange();
    }
  }

  function startDictationInternal() {
    if (destroyed) return false;
    if (!hasRecognition || !SpeechRecognitionCtor) {
      safeToast('当前浏览器不支持语音识别，建议使用 Chrome 或 Edge', 'warning');
      return false;
    }

    // Stop active TTS playback so the mic never records speaker output.
    if (playback.active) {
      stopSpeaking();
    }

    let rec;
    try {
      rec = new SpeechRecognitionCtor();
    } catch {
      safeToast('语音识别初始化失败', 'warning');
      return false;
    }

    manualStopRequested = false;
    finalEmittedThisRun = false;
    previewInterimText = '';
    rec.lang = prefs.lang;
    rec.interimResults = true;
    rec.continuous = !prefs.autoSend;
    rec.maxAlternatives = 1;

    rec.onstart = () => {
      if (destroyed || recognition !== rec) return;
      listening = true;
      syncModalDictationUi();
      syncModalStatusBadges();
      emitStateChange();
    };

    rec.onresult = (event) => {
      if (destroyed || recognition !== rec) return;
      const results = event?.results;
      if (!results) return;

      const startIdx = Number.isInteger(event.resultIndex) ? event.resultIndex : 0;
      let newlyFinal = '';
      let currentInterim = '';

      for (let i = startIdx; i < results.length; i += 1) {
        const result = results[i];
        const transcript = String(result?.[0]?.transcript || '');
        if (!transcript) continue;
        if (result.isFinal) {
          newlyFinal += transcript;
        } else {
          currentInterim += transcript;
        }
      }

      const trimmedInterim = currentInterim.trim();
      previewInterimText = trimmedInterim;
      syncModalTranscript();

      if (trimmedInterim && typeof onDictationInterim === 'function') {
        try {
          onDictationInterim(trimmedInterim);
        } catch {
          // Ignore interim listener errors.
        }
      }

      const trimmedFinal = newlyFinal.trim();
      if (trimmedFinal) {
        emitFinalDictation(trimmedFinal);
      }
    };

    rec.onerror = (event) => {
      if (destroyed || recognition !== rec) return;
      const msg = mapRecognitionError(event?.error);
      if (msg) {
        safeToast(msg, 'warning', 3200);
      }
      listening = false;
      recognition = null;
      previewInterimText = '';
      syncModalDictationUi();
      syncModalTranscript();
      syncModalStatusBadges();
      emitStateChange();
    };

    rec.onend = () => {
      if (destroyed || recognition !== rec) return;
      const danglingInterim = previewInterimText.trim();
      listening = false;
      recognition = null;
      previewInterimText = '';

      // If user manually stopped before browser finalized a short phrase, flush it cleanly.
      if (manualStopRequested && !finalEmittedThisRun && danglingInterim) {
        emitFinalDictation(danglingInterim);
      } else {
        syncModalTranscript();
      }

      syncModalDictationUi();
      syncModalStatusBadges();
      emitStateChange();
    };

    recognition = rec;
    try {
      rec.start();
      listening = true;
      syncModalDictationUi();
      syncModalStatusBadges();
      emitStateChange();
      return true;
    } catch {
      recognition = null;
      listening = false;
      syncModalDictationUi();
      syncModalStatusBadges();
      safeToast('无法启动语音识别，请确认麦克风权限正常', 'warning');
      return false;
    }
  }

  function toggleDictation(forceState) {
    if (destroyed) return false;
    const wantListen = typeof forceState === 'boolean' ? forceState : !listening;
    if (wantListen) {
      if (listening) return true;
      return startDictationInternal();
    }
    if (!listening) return false;
    stopDictationInternal({ abort: false });
    return false;
  }

  // --- Modal UI Sync Helpers ---

  function syncModalStatusBadges() {
    if (!modalRefs) return;
    const { sttBadge, sttBadgeText, ttsBadge, ttsBadgeText } = modalRefs;

    if (sttBadge && sttBadgeText) {
      sttBadge.className = 'vs-badge';
      if (!hasRecognition) {
        sttBadge.classList.add('is-warn');
        sttBadgeText.textContent = '语音识别不可用（当前浏览器不支持）';
      } else if (listening) {
        sttBadge.classList.add('is-live');
        sttBadgeText.textContent = `正在聆听 · ${prefs.lang}`;
      } else {
        sttBadge.classList.add('is-ok');
        sttBadgeText.textContent = '语音识别就绪';
      }
    }

    if (ttsBadge && ttsBadgeText) {
      ttsBadge.className = 'vs-badge';
      if (!hasSynthesis) {
        ttsBadge.classList.add('is-warn');
        ttsBadgeText.textContent = '语音朗读不可用（当前浏览器不支持）';
      } else if (playback.active) {
        ttsBadge.classList.add('is-playing');
        ttsBadgeText.textContent = playback.paused
          ? `播客已暂停 (${playback.index + 1}/${playback.chunks.length})`
          : `正在朗读 (${playback.index + 1}/${playback.chunks.length})`;
      } else {
        ttsBadge.classList.add('is-ok');
        const count = availableVoices.length;
        ttsBadgeText.textContent = count > 0 ? `播客朗读就绪 · ${count} 声线` : '播客朗读就绪 · 默认声线';
      }
    }
  }

  function syncModalVoiceOptions() {
    if (!modalRefs?.voiceSelect) return;
    const select = modalRefs.voiceSelect;
    select.textContent = '';

    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = hasSynthesis
      ? '自动匹配当前语言最佳声线 (系统默认)'
      : '当前浏览器无可用朗读声线';
    select.appendChild(defaultOpt);

    if (!hasSynthesis) {
      select.value = '';
      select.disabled = true;
      return;
    }

    select.disabled = false;
    const voices = availableVoices.length ? availableVoices : readVoicesSafely();
    if (!voices.length) {
      select.value = '';
      return;
    }

    const matched = [];
    const others = [];
    for (const v of voices) {
      if (langMatches(v.lang, prefs.lang)) {
        matched.push(v);
      } else {
        others.push(v);
      }
    }

    const sortByQuality = (a, b) => scoreVoice(b, prefs.lang) - scoreVoice(a, prefs.lang);
    matched.sort(sortByQuality);
    others.sort((a, b) => String(a.lang || '').localeCompare(String(b.lang || '')) || a.name.localeCompare(b.name));

    const appendGroup = (label, list) => {
      if (!list.length) return;
      const group = document.createElement('optgroup');
      group.label = label;
      for (const v of list) {
        const opt = document.createElement('option');
        opt.value = v.voiceURI;
        opt.textContent = `${v.name} (${v.lang || 'default'})`;
        group.appendChild(opt);
      }
      select.appendChild(group);
    };

    appendGroup(`推荐声线 (${prefs.lang})`, matched);
    appendGroup('其他语言声线', others);

    const hasSavedVoice = prefs.voiceURI && voices.some((v) => v.voiceURI === prefs.voiceURI);
    select.value = hasSavedVoice ? prefs.voiceURI : '';
  }

  function syncModalTestButton() {
    if (!modalRefs?.testBtn) return;
    const btn = modalRefs.testBtn;
    btn.disabled = !hasSynthesis;
    btn.textContent = playback.active ? '⏹️ 停止试听' : '🔊 测试试听';
  }

  function syncModalDictationUi() {
    if (!modalRefs?.dictationBtn) return;
    const btn = modalRefs.dictationBtn;
    btn.disabled = !hasRecognition;
    btn.classList.toggle('is-listening', listening);
    btn.setAttribute('aria-pressed', listening ? 'true' : 'false');
    if (!hasRecognition) {
      btn.textContent = '🎙️ 当前浏览器不支持语音输入';
    } else if (listening) {
      btn.textContent = '⏹️ 停止语音输入（正在聆听…）';
    } else {
      btn.textContent = '🎙️ 开始语音输入';
    }
  }

  function syncModalTranscript() {
    if (!modalRefs?.transcriptBody) return;
    const body = modalRefs.transcriptBody;
    body.textContent = '';

    const hasContent = Boolean(previewFinalText || previewInterimText);
    if (modalRefs.clearTranscriptBtn) {
      modalRefs.clearTranscriptBtn.disabled = !hasContent;
    }
    if (modalRefs.transcriptHintEl) {
      modalRefs.transcriptHintEl.textContent = listening
        ? (prefs.autoSend ? '免提模式：停顿后自动发送' : '实时聆听中…')
        : (hasContent ? '已转写文本' : '待命');
    }

    if (!hasContent) {
      const placeholder = createEl(
        'span',
        'vs-transcript-placeholder',
        hasRecognition
          ? '点击上方按钮开始说话，实时语音转写结果将显示在这里…'
          : '当前浏览器环境未启用 Web SpeechRecognition，仍可使用下方播客朗读与口语陪练卡片。'
      );
      body.appendChild(placeholder);
      return;
    }

    if (previewFinalText) {
      body.appendChild(document.createTextNode(previewFinalText));
    }
    if (previewInterimText) {
      if (previewFinalText) body.appendChild(document.createTextNode(' '));
      const interimSpan = createEl('span', 'vs-transcript-interim', previewInterimText);
      body.appendChild(interimSpan);
    }
  }

  function syncModalControls() {
    if (!modalRefs) return;
    if (modalRefs.langSelect && modalRefs.langSelect.value !== prefs.lang) {
      modalRefs.langSelect.value = prefs.lang;
    }
    if (modalRefs.rateSlider) {
      modalRefs.rateSlider.value = String(clampRate(prefs.rate));
    }
    if (modalRefs.rateValueEl) {
      modalRefs.rateValueEl.textContent = formatRate(prefs.rate);
    }
    if (modalRefs.autoReadInput) {
      modalRefs.autoReadInput.checked = Boolean(prefs.autoRead);
    }
    if (modalRefs.autoSendInput) {
      modalRefs.autoSendInput.checked = Boolean(prefs.autoSend);
    }
    syncModalVoiceOptions();
    syncModalDictationUi();
    syncModalTranscript();
    syncModalStatusBadges();
    syncModalTestButton();
  }

  // --- Voice & Speaking Practice Modal ---

  function closeModalHandle(handle) {
    if (!handle) return;
    if (typeof handle.close === 'function') {
      handle.close();
      return;
    }
    const closeBtn = handle.overlay?.querySelector?.('.modal-header .icon-btn');
    if (closeBtn && typeof closeBtn.click === 'function') {
      closeBtn.click();
    }
  }

  function createSwitchRow({ id, title, desc, checked, onChange }) {
    const label = createEl('label', 'vs-switch-row');
    label.setAttribute('for', id);

    const copy = createEl('div', 'vs-switch-copy');
    const titleEl = createEl('span', 'vs-switch-title', title);
    const descEl = createEl('span', 'vs-switch-desc', desc);
    copy.append(titleEl, descEl);

    const control = createEl('span', 'vs-switch-control');
    const input = document.createElement('input');
    input.id = id;
    input.type = 'checkbox';
    input.className = 'vs-switch-input';
    input.checked = Boolean(checked);
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-checked', input.checked ? 'true' : 'false');
    input.addEventListener('change', () => {
      input.setAttribute('aria-checked', input.checked ? 'true' : 'false');
      onChange(input.checked);
    });

    const track = createEl('span', 'vs-switch-track');
    track.setAttribute('aria-hidden', 'true');

    control.append(input, track);
    label.append(copy, control);
    return { row: label, input };
  }

  function openVoiceModal() {
    if (destroyed || typeof openAgentModal !== 'function') return null;
    ensureVoiceStudioStyles();
    availableVoices = readVoicesSafely();

    const modal = openAgentModal({
      id: MODAL_OVERLAY_ID,
      title: '语音对话与播客朗读工作室',
      type: 'voice-studio',
      onCleanup: () => {
        activeModalHandle = null;
        modalRefs = null;
      },
    });
    if (!modal || !modal.body) return modal || null;
    activeModalHandle = modal;

    const root = createEl('div', 'vs-root');

    // 1. Browser Capability Status Row
    const statusRow = createEl('div', 'vs-status-row');

    const sttBadge = createEl('span', 'vs-badge');
    const sttDot = createEl('span', 'vs-badge-dot');
    sttDot.setAttribute('aria-hidden', 'true');
    const sttBadgeText = createEl('span');
    sttBadge.append(sttDot, sttBadgeText);

    const ttsBadge = createEl('span', 'vs-badge');
    const ttsDot = createEl('span', 'vs-badge-dot');
    ttsDot.setAttribute('aria-hidden', 'true');
    const ttsBadgeText = createEl('span');
    ttsBadge.append(ttsDot, ttsBadgeText);

    statusRow.append(sttBadge, ttsBadge);

    // 2. Tactile Voice Dictation Zone + Live Transcript Preview
    const dictationCard = createEl('section', 'vs-card vs-dictation-hero');
    dictationCard.setAttribute('aria-label', '实时语音输入');

    const dictationBtn = createEl('button', 'vs-dictation-cta');
    dictationBtn.type = 'button';
    dictationBtn.addEventListener('click', () => {
      toggleDictation();
    });

    const transcriptBox = createEl('div', 'vs-transcript-box');
    const transcriptHead = createEl('div', 'vs-transcript-head');
    const transcriptLabel = createEl('span', 'vs-transcript-label', '实时转写预览');

    const transcriptActions = createEl('div', 'vs-transcript-actions');
    const transcriptHintEl = createEl('span', 'vs-section-hint', '待命');
    const clearTranscriptBtn = createEl('button', 'vs-mini-btn', '清空');
    clearTranscriptBtn.type = 'button';
    clearTranscriptBtn.addEventListener('click', () => {
      previewFinalText = '';
      previewInterimText = '';
      syncModalTranscript();
    });
    transcriptActions.append(transcriptHintEl, clearTranscriptBtn);
    transcriptHead.append(transcriptLabel, transcriptActions);

    const transcriptBody = createEl('div', 'vs-transcript-body');
    transcriptBody.setAttribute('aria-live', 'polite');

    transcriptBox.append(transcriptHead, transcriptBody);
    dictationCard.append(dictationBtn, transcriptBox);

    // 3. Language, Voice, Rate & Podcast Switches Card
    const settingsCard = createEl('section', 'vs-card');
    settingsCard.setAttribute('aria-label', '语音与播客设置');

    const settingsHead = createEl('div', 'vs-section-head');
    settingsHead.append(
      createEl('h3', 'vs-section-title', '语音与播客设置'),
      createEl('span', 'vs-section-hint', '设置自动保存在本地浏览器')
    );

    const controlsGrid = createEl('div', 'vs-controls-grid');

    // Language <select>
    const langField = createEl('label', 'vs-field');
    langField.appendChild(createEl('span', 'vs-field-label', '识别与朗读语言'));
    const langSelect = createEl('select', 'vs-select');
    langSelect.setAttribute('aria-label', '识别与朗读语言');
    for (const item of SUPPORTED_LANGS) {
      const opt = document.createElement('option');
      opt.value = item.code;
      opt.textContent = item.label;
      langSelect.appendChild(opt);
    }
    langSelect.value = prefs.lang;
    langSelect.addEventListener('change', () => {
      const nextLang = normalizeLang(langSelect.value);
      const currentVoice = findVoiceByURI(prefs.voiceURI);
      const nextVoiceURI =
        currentVoice && !langMatches(currentVoice.lang, nextLang) ? '' : prefs.voiceURI;
      updatePrefs({ lang: nextLang, voiceURI: nextVoiceURI });
    });
    langField.appendChild(langSelect);

    // TTS Voice <select>
    const voiceField = createEl('label', 'vs-field');
    voiceField.appendChild(createEl('span', 'vs-field-label', 'TTS 朗读声线'));
    const voiceSelect = createEl('select', 'vs-select');
    voiceSelect.setAttribute('aria-label', 'TTS 朗读声线');
    voiceSelect.addEventListener('change', () => {
      updatePrefs({ voiceURI: voiceSelect.value });
    });
    voiceField.appendChild(voiceSelect);

    controlsGrid.append(langField, voiceField);

    // Speech Rate Slider + Test Preview Button
    const rateRow = createEl('div', 'vs-rate-row');
    const rateLabelGroup = createEl('div', 'vs-rate-label-group');
    rateLabelGroup.appendChild(createEl('span', 'vs-field-label', '朗读语速'));
    const rateValueEl = createEl('span', 'vs-rate-value', formatRate(prefs.rate));
    rateLabelGroup.appendChild(rateValueEl);

    const rateSlider = document.createElement('input');
    rateSlider.type = 'range';
    rateSlider.className = 'vs-slider';
    rateSlider.min = '0.7';
    rateSlider.max = '2.0';
    rateSlider.step = '0.05';
    rateSlider.value = String(clampRate(prefs.rate));
    rateSlider.setAttribute('aria-label', '朗读语速调节');
    rateSlider.addEventListener('input', () => {
      const nextRate = clampRate(rateSlider.value);
      rateValueEl.textContent = formatRate(nextRate);
      updatePrefs({ rate: nextRate });
    });

    const testBtn = createEl('button', 'vs-btn is-primary', '🔊 测试试听');
    testBtn.type = 'button';
    testBtn.addEventListener('click', () => {
      if (playback.active) {
        stopSpeaking();
        return;
      }
      const sample = SAMPLE_TEST_TEXTS[prefs.lang] || SAMPLE_TEST_TEXTS['zh-CN'];
      speakText(sample, { title: '试听效果', lang: prefs.lang });
    });

    rateRow.append(rateLabelGroup, rateSlider, testBtn);

    // Podcast Mode & Auto-Send Switches
    const switchesWrap = createEl('div', 'vs-switches');

    const autoReadSwitch = createSwitchRow({
      id: 'vs-switch-autoread',
      title: '自动朗读 Q 的每条回复 (播客对话模式)',
      desc: '自动清理 Markdown 符号与代码块，像播客节目一样分句自然朗读',
      checked: prefs.autoRead,
      onChange: (checked) => {
        updatePrefs({ autoRead: checked });
        safeToast(checked ? '已开启播客自动朗读模式' : '已关闭自动朗读', 'info', 1800);
      },
    });

    const autoSendSwitch = createSwitchRow({
      id: 'vs-switch-autosend',
      title: '说完自动发送 (免提语音对话)',
      desc: '语音识别停顿完成后直接发送消息，解放双手畅聊',
      checked: prefs.autoSend,
      onChange: (checked) => {
        updatePrefs({ autoSend: checked });
        safeToast(checked ? '已开启免提自动发送' : '已关闭自动发送（识别后填入输入框）', 'info', 2000);
      },
    });

    switchesWrap.append(autoReadSwitch.row, autoSendSwitch.row);
    settingsCard.append(settingsHead, controlsGrid, rateRow, switchesWrap);

    // 4. Fun Speaking Practice Preset Cards
    const presetsCard = createEl('section', 'vs-card');
    presetsCard.setAttribute('aria-label', '外语口语与语音陪练场景');

    const presetsHead = createEl('div', 'vs-section-head');
    presetsHead.append(
      createEl('h3', 'vs-section-title', '外语口语 / 语音陪练场景'),
      createEl('span', 'vs-section-hint', '点击卡片自动配好语言并开启播客朗读')
    );

    const presetsGrid = createEl('div', 'vs-presets-grid');
    for (const preset of VOICE_PRACTICE_PRESETS) {
      const cardBtn = createEl('button', 'vs-preset-card');
      cardBtn.type = 'button';
      cardBtn.setAttribute('data-preset-id', preset.id);

      const top = createEl('div', 'vs-preset-top');
      const titleWrap = createEl('div', 'vs-preset-title-wrap');
      titleWrap.append(
        createEl('span', 'vs-preset-icon', preset.icon),
        createEl('span', 'vs-preset-title', preset.title)
      );
      const langPill = createEl('span', 'vs-preset-lang', preset.lang);
      top.append(titleWrap, langPill);

      const desc = createEl('div', 'vs-preset-desc', preset.description);

      const footer = createEl('div', 'vs-preset-footer');
      const tagsWrap = createEl('div', 'vs-preset-tags');
      for (const tag of preset.tags) {
        tagsWrap.appendChild(createEl('span', 'vs-preset-tag', tag));
      }
      const cta = createEl('span', 'vs-preset-cta', '开始陪练 →');
      footer.append(tagsWrap, cta);

      cardBtn.append(top, desc, footer);

      cardBtn.addEventListener('click', () => {
        const currentVoice = findVoiceByURI(prefs.voiceURI);
        const nextVoiceURI =
          currentVoice && !langMatches(currentVoice.lang, preset.lang) ? '' : prefs.voiceURI;
        updatePrefs({
          lang: preset.lang,
          voiceURI: nextVoiceURI,
          autoRead: true,
        });
        safeToast(`已切换至「${preset.title}」(${preset.lang})，自动朗读已开启`, 'success', 2600);
        closeModalHandle(modal);
        try {
          onStartRoleplayPrompt?.(preset);
        } catch {
          // Ignore callback errors.
        }
      });

      presetsGrid.appendChild(cardBtn);
    }

    presetsCard.append(presetsHead, presetsGrid);

    root.append(statusRow, dictationCard, settingsCard, presetsCard);
    modal.body.appendChild(root);

    modalRefs = {
      sttBadge,
      sttBadgeText,
      ttsBadge,
      ttsBadgeText,
      dictationBtn,
      transcriptBody,
      transcriptHintEl,
      clearTranscriptBtn,
      langSelect,
      voiceSelect,
      rateSlider,
      rateValueEl,
      testBtn,
      autoReadInput: autoReadSwitch.input,
      autoSendInput: autoSendSwitch.input,
    };

    syncModalControls();
    return modal;
  }

  // --- Lifecycle Wiring ---

  const handleVoicesChanged = () => {
    if (destroyed) return;
    refreshVoices();
  };

  const handleBeforeUnload = () => {
    if (speechSynth) {
      try {
        speechSynth.cancel();
      } catch {
        // Ignore errors during unload.
      }
    }
  };

  if (speechSynth) {
    availableVoices = readVoicesSafely();
    if (typeof speechSynth.addEventListener === 'function') {
      speechSynth.addEventListener('voiceschanged', handleVoicesChanged);
    }
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', handleBeforeUnload);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;

    stopDictationInternal({ abort: true });
    resetPlaybackState({ cancelSynth: true, notify: false });

    if (speechSynth && typeof speechSynth.removeEventListener === 'function') {
      speechSynth.removeEventListener('voiceschanged', handleVoicesChanged);
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    }

    if (activeModalHandle) {
      closeModalHandle(activeModalHandle);
      activeModalHandle = null;
    }
    modalRefs = null;

    if (barEl) {
      barEl.remove();
      barEl = null;
      barTitleEl = null;
      barProgressPillEl = null;
      barSnippetEl = null;
      barTrackFillEl = null;
      barPauseBtn = null;
      barSpeedBtn = null;
    }
  }

  return {
    openVoiceModal,
    toggleDictation,
    speakText,
    stopSpeaking,
    pauseResumeSpeaking,
    isSpeaking: () => playback.active,
    isListening: () => listening,
    isAutoReadEnabled: () => Boolean(prefs.autoRead),
    getConfig,
    destroy,
  };
}
