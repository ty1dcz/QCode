// Structured Data Explorer: RFC-4180 CSV/TSV parser, JSON/JSONL table parser,
// paginated/sortable table + pure-SVG mini-chart explorer, and read-only SQLite explorer.
// Vanilla ESM browser JS, zero external dependencies, strictly XSS-safe DOM (no innerHTML).

const SVG_NS = 'http://www.w3.org/2000/svg';
const STYLE_ELEMENT_ID = 'q-data-explorer-styles';
const MAX_JSON_COLUMNS = 40;
const DEFAULT_MAX_ROWS = 5000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_SPARKLINE_POINTS = 240;

// --- Pure Data & Parsing Helpers (Safe in Browser and Node) ---

/**
 * Strip UTF-8 BOM if present at start of text.
 * @param {string} text
 * @returns {string}
 */
function stripBom(text) {
  if (typeof text !== 'string') return '';
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Auto-detect ',' vs '\t' delimiter outside quoted fields in CSV/TSV text.
 * @param {string} text
 * @returns {string}
 */
function detectCsvDelimiter(text) {
  const sampleLimit = Math.min(text.length, 16384);
  let commaCount = 0;
  let tabCount = 0;
  let linesSeen = 0;
  let inQuotes = false;

  for (let i = 0; i < sampleLimit; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i += 1;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      commaCount += 1;
    } else if (ch === '\t') {
      tabCount += 1;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      linesSeen += 1;
      if (linesSeen >= 12 && (commaCount > 0 || tabCount > 0)) break;
    }
  }

  if (tabCount > 0 && tabCount > commaCount) return '\t';
  return ',';
}

/**
 * Full state-machine RFC-4180 CSV/TSV parser.
 * Supports quoted fields, escaped `""` quotes, embedded commas/tabs/newlines inside quotes,
 * auto-detecting `,` vs `\t` delimiter when omitted, and row cap truncation.
 *
 * @param {string} text
 * @param {{ delimiter?: string, maxRows?: number }} [options]
 * @returns {{ headers: string[], rows: string[][], truncated: boolean }}
 */
export function parseCsvRfc4180(text, { delimiter, maxRows = DEFAULT_MAX_ROWS } = {}) {
  const source = stripBom(typeof text === 'string' ? text : String(text ?? ''));
  if (!source.trim()) {
    return { headers: [], rows: [], truncated: false };
  }

  const limit = Number.isFinite(Number(maxRows)) && Number(maxRows) >= 0
    ? Math.floor(Number(maxRows))
    : DEFAULT_MAX_ROWS;
  const sep = typeof delimiter === 'string' && delimiter.length > 0
    ? delimiter[0]
    : detectCsvDelimiter(source);

  const STATE_START = 0;
  const STATE_UNQUOTED = 1;
  const STATE_QUOTED = 2;
  const STATE_QUOTE_IN_QUOTED = 3;

  let state = STATE_START;
  let field = '';
  let currentRow = [];
  /** @type {string[] | null} */
  let headers = null;
  /** @type {string[][]} */
  const rows = [];
  let truncated = false;

  const commitRow = (row) => {
    if (headers === null) {
      headers = row;
      return true;
    }
    if (rows.length >= limit) {
      truncated = true;
      return false;
    }
    rows.push(row);
    return true;
  };

  const len = source.length;
  let stopped = false;

  for (let i = 0; i < len; i += 1) {
    const ch = source[i];

    if (state === STATE_START) {
      if (ch === '"') {
        state = STATE_QUOTED;
      } else if (ch === sep) {
        currentRow.push(field);
        field = '';
      } else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && source[i + 1] === '\n') i += 1;
        currentRow.push(field);
        field = '';
        const shouldContinue = commitRow(currentRow);
        currentRow = [];
        if (!shouldContinue) {
          stopped = true;
          break;
        }
      } else {
        field += ch;
        state = STATE_UNQUOTED;
      }
      continue;
    }

    if (state === STATE_UNQUOTED) {
      if (ch === sep) {
        currentRow.push(field);
        field = '';
        state = STATE_START;
      } else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && source[i + 1] === '\n') i += 1;
        currentRow.push(field);
        field = '';
        const shouldContinue = commitRow(currentRow);
        currentRow = [];
        state = STATE_START;
        if (!shouldContinue) {
          stopped = true;
          break;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (state === STATE_QUOTED) {
      if (ch === '"') {
        state = STATE_QUOTE_IN_QUOTED;
      } else {
        field += ch;
      }
      continue;
    }

    // STATE_QUOTE_IN_QUOTED
    if (ch === '"') {
      field += '"';
      state = STATE_QUOTED;
    } else if (ch === sep) {
      currentRow.push(field);
      field = '';
      state = STATE_START;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      currentRow.push(field);
      field = '';
      const shouldContinue = commitRow(currentRow);
      currentRow = [];
      state = STATE_START;
      if (!shouldContinue) {
        stopped = true;
        break;
      }
    } else {
      field += ch;
      state = STATE_UNQUOTED;
    }
  }

  if (!stopped) {
    const hasPendingCell = state !== STATE_START || currentRow.length > 0 || field.length > 0;
    if (hasPendingCell) {
      currentRow.push(field);
      commitRow(currentRow);
    }
  }

  if (!headers) {
    return { headers: [], rows: [], truncated: false };
  }

  let maxCols = headers.length;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].length > maxCols) maxCols = rows[i].length;
  }

  const normalizedHeaders = headers.slice();
  while (normalizedHeaders.length < maxCols) {
    normalizedHeaders.push(`col_${normalizedHeaders.length + 1}`);
  }

  const normalizedRows = rows.map((row) => {
    if (row.length === maxCols) return row;
    const padded = row.slice();
    while (padded.length < maxCols) padded.push('');
    return padded;
  });

  return {
    headers: normalizedHeaders,
    rows: normalizedRows,
    truncated,
  };
}

/**
 * Flatten an arbitrary JS value into a concise cell string.
 * @param {unknown} value
 * @param {{ nullAsEmpty?: boolean }} [options]
 * @returns {string}
 */
function flattenCellValue(value, { nullAsEmpty = true } = {}) {
  if (value === undefined) return '';
  if (value === null) return nullAsEmpty ? '' : 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Determine human-readable JSON value type label.
 * @param {unknown} value
 * @returns {string}
 */
function getJsonValueType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Build a table representation from an already-parsed JSON array.
 * @param {unknown[]} items
 * @param {number} limit
 * @returns {{ headers: string[], rows: string[][], ok: boolean, truncated: boolean }}
 */
function buildTableFromArray(items, limit) {
  if (items.length === 0) {
    return { headers: [], rows: [], ok: true, truncated: false };
  }

  const truncated = items.length > limit;
  const sliced = items.slice(0, limit);
  const hasPlainObject = sliced.some(
    (item) => item !== null && typeof item === 'object' && !Array.isArray(item),
  );

  if (hasPlainObject) {
    /** @type {string[]} */
    const headers = [];
    const seen = new Set();
    let hasPrimitiveItem = false;

    for (let i = 0; i < sliced.length; i += 1) {
      const item = sliced[i];
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const keys = Object.keys(item);
        for (let k = 0; k < keys.length; k += 1) {
          const key = keys[k];
          if (!seen.has(key)) {
            if (headers.length >= MAX_JSON_COLUMNS) break;
            seen.add(key);
            headers.push(key);
          }
        }
      } else {
        hasPrimitiveItem = true;
      }
      if (headers.length >= MAX_JSON_COLUMNS && !hasPrimitiveItem) break;
    }

    if (hasPrimitiveItem && !seen.has('value') && headers.length < MAX_JSON_COLUMNS) {
      headers.push('value');
    }

    const rows = sliced.map((item) => {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        return headers.map((col) => (
          Object.prototype.hasOwnProperty.call(item, col)
            ? flattenCellValue(item[col], { nullAsEmpty: true })
            : ''
        ));
      }
      return headers.map((col) => (col === 'value' ? flattenCellValue(item, { nullAsEmpty: false }) : ''));
    });

    return { headers, rows, ok: true, truncated };
  }

  const allArrays = sliced.every((item) => Array.isArray(item));
  if (allArrays) {
    let maxCols = 0;
    for (let i = 0; i < sliced.length; i += 1) {
      const arrLen = /** @type {unknown[]} */ (sliced[i]).length;
      if (arrLen > maxCols) maxCols = arrLen;
    }
    const colCount = Math.min(maxCols, MAX_JSON_COLUMNS);
    const headers = Array.from({ length: colCount }, (_, idx) => `col_${idx + 1}`);
    const rows = sliced.map((arr) => {
      const list = /** @type {unknown[]} */ (arr);
      return headers.map((_, idx) => (idx < list.length ? flattenCellValue(list[idx], { nullAsEmpty: true }) : ''));
    });
    return { headers, rows, ok: true, truncated };
  }

  const headers = ['index', 'type', 'value'];
  const rows = sliced.map((item, idx) => [
    String(idx),
    getJsonValueType(item),
    flattenCellValue(item, { nullAsEmpty: false }),
  ]);
  return { headers, rows, ok: true, truncated };
}

/**
 * Parse JSON or JSONL text into a table structure.
 * - Array of objects -> column union (max 40 cols) and flattened cell strings
 * - Plain object -> `['key', 'type', 'value']` rows
 * - JSONL -> parsed line-by-line and converted via array-to-table
 *
 * @param {string} text
 * @param {{ maxRows?: number }} [options]
 * @returns {{ headers: string[], rows: string[][], ok: boolean, error?: string, truncated?: boolean }}
 */
export function parseJsonToTable(text, { maxRows = DEFAULT_MAX_ROWS } = {}) {
  const source = stripBom(typeof text === 'string' ? text : String(text ?? '')).trim();
  if (!source) {
    return { headers: [], rows: [], ok: false, error: '内容为空，无法解析 JSON。' };
  }

  const limit = Number.isFinite(Number(maxRows)) && Number(maxRows) >= 0
    ? Math.floor(Number(maxRows))
    : DEFAULT_MAX_ROWS;

  try {
    const parsed = JSON.parse(source);
    if (Array.isArray(parsed)) {
      return buildTableFromArray(parsed, limit);
    }
    if (parsed !== null && typeof parsed === 'object') {
      const entries = Object.entries(parsed);
      const truncated = entries.length > limit;
      const rows = entries.slice(0, limit).map(([key, value]) => [
        key,
        getJsonValueType(value),
        flattenCellValue(value, { nullAsEmpty: false }),
      ]);
      return {
        headers: ['key', 'type', 'value'],
        rows,
        ok: true,
        truncated,
      };
    }
    return {
      headers: ['type', 'value'],
      rows: limit > 0 ? [[getJsonValueType(parsed), flattenCellValue(parsed, { nullAsEmpty: false })]] : [],
      ok: true,
      truncated: limit === 0,
    };
  } catch (jsonErr) {
    const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length > 0) {
      /** @type {unknown[]} */
      const items = [];
      let jsonlValid = true;
      for (let i = 0; i < lines.length; i += 1) {
        try {
          items.push(JSON.parse(lines[i]));
        } catch {
          jsonlValid = false;
          break;
        }
      }
      if (jsonlValid) {
        return buildTableFromArray(items, limit);
      }
    }

    return {
      headers: [],
      rows: [],
      ok: false,
      error: jsonErr instanceof Error ? jsonErr.message : 'JSON 解析失败',
    };
  }
}

// --- Numeric Analysis & Formatting Helpers ---

/**
 * Parse a table cell string into a finite number when valid, or null otherwise.
 * Accepts standard decimals, scientific notation, and comma-grouped numbers (e.g. `1,234.56`).
 * @param {string} raw
 * @returns {number | null}
 */
function parseNumericCell(raw) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  let normalized = trimmed;
  if (/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(normalized)) {
    normalized = normalized.replace(/,/g, '');
  }
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(normalized)) {
    return null;
  }
  const num = Number(normalized);
  return Number.isFinite(num) ? num : null;
}

/**
 * Determine whether a column should be sorted numerically (all non-empty cells parse as numbers).
 * @param {string[][]} rows
 * @param {number} colIdx
 * @returns {boolean}
 */
function isStrictNumericColumn(rows, colIdx) {
  let nonEmpty = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const val = String(rows[i]?.[colIdx] ?? '').trim();
    if (!val || val === 'null' || val === 'NULL' || val === '-') continue;
    nonEmpty += 1;
    if (parseNumericCell(val) === null) return false;
  }
  return nonEmpty > 0;
}

/**
 * Detect columns suitable for mini-chart visualization (>= 70% non-empty values numeric).
 * @param {string[]} headers
 * @param {string[][]} rows
 * @returns {Array<{ index: number, name: string, count: number }>}
 */
function detectNumericColumns(headers, rows) {
  /** @type {Array<{ index: number, name: string, count: number }>} */
  const result = [];
  for (let colIdx = 0; colIdx < headers.length; colIdx += 1) {
    let nonEmpty = 0;
    let numericCount = 0;
    for (let r = 0; r < rows.length; r += 1) {
      const raw = String(rows[r]?.[colIdx] ?? '').trim();
      if (!raw || raw === 'null' || raw === 'NULL' || raw === '-') continue;
      nonEmpty += 1;
      if (parseNumericCell(raw) !== null) numericCount += 1;
    }
    if (numericCount > 0 && nonEmpty > 0 && numericCount / nonEmpty >= 0.7) {
      result.push({
        index: colIdx,
        name: headers[colIdx] || `col_${colIdx + 1}`,
        count: numericCount,
      });
    }
  }
  return result;
}

/**
 * Compute summary statistics for an array of finite numbers.
 * @param {number[]} values
 * @returns {{ count: number, min: number, max: number, avg: number, median: number } | null}
 */
function computeNumericStats(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const count = values.length;
  let min = values[0];
  let max = values[0];
  let sum = 0;

  for (let i = 0; i < count; i += 1) {
    const v = values[i];
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }

  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(count / 2);
  const median = count % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;

  return {
    count,
    min,
    max,
    avg: sum / count,
    median,
  };
}

/**
 * Format a numeric value concisely for axis labels and stat cards.
 * @param {number} num
 * @returns {string}
 */
function formatStatNumber(num) {
  if (!Number.isFinite(num)) return '-';
  if (Number.isInteger(num)) return num.toLocaleString();
  const abs = Math.abs(num);
  if (abs >= 1000) return num.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (abs >= 1) return num.toLocaleString(undefined, { maximumFractionDigits: 3 });
  if (abs === 0) return '0';
  return Number(num.toPrecision(4)).toString();
}

// --- Safe DOM & Stylesheet Helpers ---

function ensureExplorerStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(STYLE_ELEMENT_ID)) return;

  const style = document.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = `
.data-explorer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  color: var(--text, #ecebe8);
  font-family: var(--font-sans, system-ui, sans-serif);
  font-size: 12px;
}

.de-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  background: var(--bg-elevated, #1c1b19);
  border: 1px solid var(--border, #2c2a27);
  border-radius: var(--radius-md, 6px);
}

.de-toolbar-left,
.de-toolbar-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.de-title {
  font-weight: 600;
  font-size: 12.5px;
  color: var(--text, #ecebe8);
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.de-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.4;
  background: var(--bg-surface, #151413);
  border: 1px solid var(--border, #2c2a27);
  color: var(--text-secondary, #c4bfb7);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.de-pill.is-warn {
  background: var(--warning-soft, rgba(245, 158, 66, 0.12));
  border-color: var(--warning-border, rgba(245, 158, 66, 0.34));
  color: var(--warning, #f59e42);
}

.de-search-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.de-input,
.de-select {
  height: 26px;
  padding: 0 8px;
  border-radius: var(--radius-sm, 4px);
  border: 1px solid var(--border, #2c2a27);
  background: var(--bg-input, #151413);
  color: var(--text, #ecebe8);
  font-size: 12px;
  font-family: inherit;
  min-width: 0;
}

.de-input:focus,
.de-select:focus {
  outline: 1px solid var(--border-focus, #5b9cf0);
  border-color: var(--border-focus, #5b9cf0);
}

.de-input::placeholder {
  color: var(--text-dim, #6c6761);
}

.de-search-input {
  width: 170px;
}

.de-seg-group {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: var(--radius-sm, 4px);
  border: 1px solid var(--border, #2c2a27);
  background: var(--bg-surface, #151413);
  gap: 2px;
}

.de-seg-btn,
.de-btn {
  height: 22px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: 3px;
  background: transparent;
  color: var(--text-muted, #9b958d);
  font-size: 11.5px;
  font-family: inherit;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  white-space: nowrap;
}

.de-btn {
  height: 26px;
  padding: 0 10px;
  border-color: var(--border, #2c2a27);
  background: var(--bg-surface, #151413);
  color: var(--text-secondary, #c4bfb7);
  border-radius: var(--radius-sm, 4px);
}

.de-seg-btn:hover,
.de-btn:hover:not(:disabled) {
  background: var(--bg-hover, #22201e);
  color: var(--text, #ecebe8);
}

.de-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.de-seg-btn.is-active {
  background: var(--accent-soft, rgba(91, 156, 240, 0.13));
  border-color: var(--accent-border, rgba(91, 156, 240, 0.34));
  color: var(--accent-text, #8bbcf7);
  font-weight: 500;
}

.de-btn.is-primary {
  background: var(--accent-soft, rgba(91, 156, 240, 0.13));
  border-color: var(--accent-border, rgba(91, 156, 240, 0.34));
  color: var(--accent-text, #8bbcf7);
}

.de-table-wrap {
  position: relative;
  max-height: 440px;
  overflow: auto;
  border: 1px solid var(--border, #2c2a27);
  border-radius: var(--radius-md, 6px);
  background: var(--bg-surface, #151413);
}

.de-table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 12px;
  text-align: left;
}

.de-table thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--bg-elevated, #1c1b19);
  border-bottom: 1px solid var(--border-strong, #3b3834);
  border-right: 1px solid var(--border-subtle, #23211e);
  padding: 0;
  font-weight: 600;
  color: var(--text-secondary, #c4bfb7);
  white-space: nowrap;
}

.de-table thead th:last-child,
.de-table tbody td:last-child {
  border-right: none;
}

.de-th-btn {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 7px 9px;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  text-align: left;
}

.de-th-btn:hover {
  background: var(--bg-hover, #22201e);
  color: var(--text, #ecebe8);
}

.de-sort-ind {
  font-size: 10px;
  color: var(--text-dim, #6c6761);
  flex-shrink: 0;
}

.de-sort-ind.is-sorted {
  color: var(--accent-text, #8bbcf7);
}

.de-table tbody tr:hover td {
  background: var(--bg-hover, #22201e);
}

.de-table tbody td {
  padding: 5px 9px;
  border-bottom: 1px solid var(--border-subtle, #23211e);
  border-right: 1px solid var(--border-subtle, #23211e);
  color: var(--text, #ecebe8);
  font-variant-numeric: tabular-nums;
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: top;
}

.de-table tbody td.is-numeric {
  text-align: right;
  font-family: var(--font-mono, monospace);
}

.de-table tbody td.is-empty-cell {
  color: var(--text-dim, #6c6761);
}

.de-pagination {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid var(--border, #2c2a27);
  border-radius: var(--radius-md, 6px);
  background: var(--bg-elevated, #1c1b19);
  font-size: 11.5px;
  color: var(--text-muted, #9b958d);
  font-variant-numeric: tabular-nums;
}

.de-pagination-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.de-chart-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--border, #2c2a27);
  border-radius: var(--radius-md, 6px);
  background: var(--bg-surface, #151413);
}

.de-chart-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.de-stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(96px, 1fr));
  gap: 8px;
}

.de-stat-card {
  padding: 7px 9px;
  border-radius: var(--radius-sm, 4px);
  border: 1px solid var(--border-subtle, #23211e);
  background: var(--bg-elevated, #1c1b19);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.de-stat-label {
  font-size: 10.5px;
  color: var(--text-muted, #9b958d);
}

.de-stat-value {
  font-size: 13px;
  font-weight: 600;
  color: var(--text, #ecebe8);
  font-family: var(--font-mono, monospace);
  font-variant-numeric: tabular-nums;
}

.de-chart-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 10px;
}

.de-chart-card {
  padding: 9px 10px;
  border-radius: var(--radius-sm, 4px);
  border: 1px solid var(--border-subtle, #23211e);
  background: var(--bg-elevated, #1c1b19);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.de-chart-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary, #c4bfb7);
}

.de-svg {
  width: 100%;
  height: auto;
  display: block;
}

.de-empty {
  padding: 24px 14px;
  text-align: center;
  border: 1px solid var(--border, #2c2a27);
  border-radius: var(--radius-md, 6px);
  background: var(--bg-surface, #151413);
  color: var(--text-muted, #9b958d);
  font-size: 12px;
  line-height: 1.5;
}

.de-empty.is-error {
  border-color: var(--danger-border, rgba(240, 122, 114, 0.34));
  background: var(--danger-soft, rgba(240, 122, 114, 0.12));
  color: var(--error, #f07a72);
}

.de-sqlite-bar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--border, #2c2a27);
  border-radius: var(--radius-md, 6px);
  background: var(--bg-elevated, #1c1b19);
}

.de-sqlite-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.de-sqlite-sql-input {
  flex: 1 1 220px;
  font-family: var(--font-mono, monospace);
}
`;
  document.head.appendChild(style);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function svgEl(tag, attrs = {}, text = null) {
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

// --- Pure-SVG Mini-Charts ---

/**
 * Render a pure-SVG histogram for a numeric series.
 * @param {number[]} values
 * @param {{ min: number, max: number }} stats
 * @returns {SVGSVGElement}
 */
function buildHistogramSvg(values, stats) {
  const width = 360;
  const height = 148;
  const padLeft = 34;
  const padRight = 10;
  const padTop = 12;
  const padBottom = 24;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const svg = svgEl('svg', {
    class: 'de-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': '数值分布直方图',
  });

  const binCount = stats.min === stats.max
    ? 1
    : Math.min(16, Math.max(5, Math.ceil(Math.sqrt(values.length))));
  const bins = new Array(binCount).fill(0);
  const span = stats.max - stats.min;

  for (let i = 0; i < values.length; i += 1) {
    if (span === 0) {
      bins[0] += 1;
    } else {
      let idx = Math.floor(((values[i] - stats.min) / span) * binCount);
      if (idx >= binCount) idx = binCount - 1;
      if (idx < 0) idx = 0;
      bins[idx] += 1;
    }
  }

  const maxBinCount = Math.max(1, ...bins);

  // Horizontal guide lines
  for (let step = 0; step <= 2; step += 1) {
    const y = padTop + (plotH * step) / 2;
    svg.appendChild(svgEl('line', {
      x1: padLeft,
      y1: y,
      x2: width - padRight,
      y2: y,
      stroke: 'var(--border-subtle, #23211e)',
      'stroke-width': 1,
    }));
  }

  // Y-axis max and 0 labels
  svg.appendChild(svgEl('text', {
    x: padLeft - 5,
    y: padTop + 4,
    'text-anchor': 'end',
    fill: 'var(--text-dim, #6c6761)',
    'font-size': 9.5,
  }, String(maxBinCount)));
  svg.appendChild(svgEl('text', {
    x: padLeft - 5,
    y: padTop + plotH,
    'text-anchor': 'end',
    fill: 'var(--text-dim, #6c6761)',
    'font-size': 9.5,
  }, '0'));

  // Bars
  const slotW = plotW / binCount;
  const barGap = Math.min(4, slotW * 0.18);
  const barW = Math.max(2, slotW - barGap);

  for (let i = 0; i < binCount; i += 1) {
    const count = bins[i];
    const barH = count === 0 ? 0 : Math.max(2, (count / maxBinCount) * plotH);
    const x = padLeft + i * slotW + (slotW - barW) / 2;
    const y = padTop + plotH - barH;

    const rangeStart = span === 0 ? stats.min : stats.min + (span * i) / binCount;
    const rangeEnd = span === 0 ? stats.max : stats.min + (span * (i + 1)) / binCount;

    const rect = svgEl('rect', {
      x: x.toFixed(2),
      y: y.toFixed(2),
      width: barW.toFixed(2),
      height: barH.toFixed(2),
      rx: 2,
      fill: 'var(--accent, #5b9cf0)',
      'fill-opacity': count === 0 ? '0.12' : '0.82',
    });
    rect.appendChild(svgEl('title', {}, `${formatStatNumber(rangeStart)} ~ ${formatStatNumber(rangeEnd)}: ${count} 条`));
    svg.appendChild(rect);
  }

  // Baseline + X-axis min/mid/max labels
  svg.appendChild(svgEl('line', {
    x1: padLeft,
    y1: padTop + plotH,
    x2: width - padRight,
    y2: padTop + plotH,
    stroke: 'var(--border-strong, #3b3834)',
    'stroke-width': 1,
  }));

  svg.appendChild(svgEl('text', {
    x: padLeft,
    y: height - 6,
    'text-anchor': 'start',
    fill: 'var(--text-muted, #9b958d)',
    'font-size': 9.5,
  }, formatStatNumber(stats.min)));

  if (span > 0) {
    svg.appendChild(svgEl('text', {
      x: padLeft + plotW / 2,
      y: height - 6,
      'text-anchor': 'middle',
      fill: 'var(--text-dim, #6c6761)',
      'font-size': 9.5,
    }, formatStatNumber((stats.min + stats.max) / 2)));

    svg.appendChild(svgEl('text', {
      x: width - padRight,
      y: height - 6,
      'text-anchor': 'end',
      fill: 'var(--text-muted, #9b958d)',
      'font-size': 9.5,
    }, formatStatNumber(stats.max)));
  }

  return svg;
}

/**
 * Downsample numeric series uniformly while preserving start/end points.
 * @param {number[]} values
 * @param {number} maxPoints
 * @returns {number[]}
 */
function downsampleSeries(values, maxPoints) {
  if (values.length <= maxPoints) return values;
  const sampled = [];
  const step = (values.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i += 1) {
    sampled.push(values[Math.round(i * step)]);
  }
  return sampled;
}

/**
 * Render a pure-SVG trend sparkline for a numeric series in row order.
 * @param {number[]} values
 * @param {{ min: number, max: number, avg: number }} stats
 * @returns {SVGSVGElement}
 */
function buildSparklineSvg(values, stats) {
  const width = 360;
  const height = 148;
  const padLeft = 10;
  const padRight = 10;
  const padTop = 14;
  const padBottom = 24;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const svg = svgEl('svg', {
    class: 'de-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': '序列趋势折线图',
  });

  const series = downsampleSeries(values, MAX_SPARKLINE_POINTS);
  const span = stats.max - stats.min;
  const mapY = (val) => {
    if (span === 0) return padTop + plotH / 2;
    return padTop + plotH - ((val - stats.min) / span) * plotH;
  };

  // Average reference dashed line
  const avgY = mapY(stats.avg);
  svg.appendChild(svgEl('line', {
    x1: padLeft,
    y1: avgY.toFixed(2),
    x2: width - padRight,
    y2: avgY.toFixed(2),
    stroke: 'var(--text-dim, #6c6761)',
    'stroke-width': 1,
    'stroke-dasharray': '3 3',
  }));

  const coords = series.map((val, idx) => {
    const x = series.length === 1
      ? padLeft + plotW / 2
      : padLeft + (idx / (series.length - 1)) * plotW;
    const y = mapY(val);
    return { x, y, val };
  });

  if (coords.length > 1) {
    const polyPoints = coords.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ');
    const baseY = (padTop + plotH).toFixed(2);
    const areaPoints = `${coords[0].x.toFixed(2)},${baseY} ${polyPoints} ${coords[coords.length - 1].x.toFixed(2)},${baseY}`;

    svg.appendChild(svgEl('polygon', {
      points: areaPoints,
      fill: 'var(--accent, #5b9cf0)',
      'fill-opacity': '0.14',
    }));

    svg.appendChild(svgEl('polyline', {
      points: polyPoints,
      fill: 'none',
      stroke: 'var(--accent, #5b9cf0)',
      'stroke-width': 1.75,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }));
  }

  // Highlight first and last points with tooltips
  const endpoints = coords.length === 1 ? [coords[0]] : [coords[0], coords[coords.length - 1]];
  for (let i = 0; i < endpoints.length; i += 1) {
    const pt = endpoints[i];
    const dot = svgEl('circle', {
      cx: pt.x.toFixed(2),
      cy: pt.y.toFixed(2),
      r: 3,
      fill: 'var(--accent-text, #8bbcf7)',
      stroke: 'var(--bg-elevated, #1c1b19)',
      'stroke-width': 1.2,
    });
    dot.appendChild(svgEl('title', {}, `${i === 0 ? '起点' : '终点'}: ${formatStatNumber(pt.val)}`));
    svg.appendChild(dot);
  }

  // Bottom legend labels
  svg.appendChild(svgEl('text', {
    x: padLeft,
    y: height - 6,
    'text-anchor': 'start',
    fill: 'var(--text-muted, #9b958d)',
    'font-size': 9.5,
  }, `#1 (${formatStatNumber(values[0])})`));

  svg.appendChild(svgEl('text', {
    x: width / 2,
    y: height - 6,
    'text-anchor': 'middle',
    fill: 'var(--text-dim, #6c6761)',
    'font-size': 9.5,
  }, `均值 ${formatStatNumber(stats.avg)}`));

  svg.appendChild(svgEl('text', {
    x: width - padRight,
    y: height - 6,
    'text-anchor': 'end',
    fill: 'var(--text-muted, #9b958d)',
    'font-size': 9.5,
  }, `#${values.length} (${formatStatNumber(values[values.length - 1])})`));

  return svg;
}

// --- Data Explorer Component ---

/**
 * Render an interactive structured data explorer (`HTMLElement` `.data-explorer`).
 * Includes row/col pills, live search filter, `[表格 | 迷你图表]` toggle,
 * sticky-header sortable & paginated table, and zero-dep pure-SVG mini-chart view.
 *
 * @param {{
 *   title?: string,
 *   headers?: string[],
 *   rows?: string[][],
 *   truncated?: boolean,
 *   pageSize?: number
 * }} [options]
 * @returns {HTMLElement}
 */
export function renderDataExplorer({
  title = '',
  headers = [],
  rows = [],
  truncated = false,
  pageSize = DEFAULT_PAGE_SIZE,
} = {}) {
  ensureExplorerStyles();

  const safeHeaders = Array.isArray(headers) ? headers.map((h) => String(h ?? '')) : [];
  const safeRows = Array.isArray(rows)
    ? rows.map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? '')) : [String(r ?? '')]))
    : [];
  const safePageSize = Number.isFinite(Number(pageSize)) && Number(pageSize) >= 1
    ? Math.floor(Number(pageSize))
    : DEFAULT_PAGE_SIZE;

  const colCount = safeHeaders.length;
  const numericColCache = safeHeaders.map((_, idx) => isStrictNumericColumn(safeRows, idx));
  const chartableNumericCols = detectNumericColumns(safeHeaders, safeRows);

  const state = {
    view: /** @type {'table' | 'chart'} */ ('table'),
    search: '',
    sortCol: -1,
    sortDir: /** @type {'none' | 'asc' | 'desc'} */ ('none'),
    page: 1,
    selectedChartCol: chartableNumericCols.length > 0 ? chartableNumericCols[0].index : -1,
  };

  const root = el('div', 'data-explorer');

  // --- Toolbar ---
  const toolbar = el('div', 'de-toolbar');
  const leftGroup = el('div', 'de-toolbar-left');
  const rightGroup = el('div', 'de-toolbar-right');

  if (title) {
    const titleNode = el('span', 'de-title', title);
    titleNode.title = title;
    leftGroup.appendChild(titleNode);
  }

  const rowPill = el('span', 'de-pill tabular-nums');
  const colPill = el('span', 'de-pill tabular-nums', `${colCount.toLocaleString()} 列`);
  leftGroup.append(rowPill, colPill);

  if (truncated) {
    const truncPill = el('span', 'de-pill is-warn', `已截断至前 ${safeRows.length.toLocaleString()} 行`);
    leftGroup.appendChild(truncPill);
  }

  const searchWrap = el('div', 'de-search-wrap');
  const searchInput = /** @type {HTMLInputElement} */ (el('input', 'de-input de-search-input'));
  searchInput.type = 'search';
  searchInput.placeholder = '搜索过滤行...';
  searchInput.setAttribute('aria-label', '搜索过滤表格行');
  searchWrap.appendChild(searchInput);

  const viewToggle = el('div', 'de-seg-group');
  viewToggle.setAttribute('role', 'tablist');
  viewToggle.setAttribute('aria-label', '视图切换');

  const tableTabBtn = /** @type {HTMLButtonElement} */ (el('button', 'de-seg-btn is-active', '表格'));
  tableTabBtn.type = 'button';
  tableTabBtn.setAttribute('role', 'tab');
  tableTabBtn.setAttribute('aria-selected', 'true');

  const chartTabBtn = /** @type {HTMLButtonElement} */ (el('button', 'de-seg-btn', '迷你图表'));
  chartTabBtn.type = 'button';
  chartTabBtn.setAttribute('role', 'tab');
  chartTabBtn.setAttribute('aria-selected', 'false');

  viewToggle.append(tableTabBtn, chartTabBtn);
  rightGroup.append(searchWrap, viewToggle);
  toolbar.append(leftGroup, rightGroup);

  const bodyContainer = el('div');
  root.append(toolbar, bodyContainer);

  // --- Data Pipeline ---
  function getFilteredAndSortedRows() {
    const query = state.search.trim().toLowerCase();
    let working = safeRows;

    if (query) {
      working = safeRows.filter((row) => {
        for (let c = 0; c < row.length; c += 1) {
          if (String(row[c] ?? '').toLowerCase().includes(query)) return true;
        }
        return false;
      });
    }

    if (state.sortCol >= 0 && state.sortDir !== 'none') {
      const col = state.sortCol;
      const dir = state.sortDir === 'asc' ? 1 : -1;
      const numeric = numericColCache[col] === true;
      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

      working = working.slice().sort((a, b) => {
        const rawA = String(a[col] ?? '');
        const rawB = String(b[col] ?? '');
        if (numeric) {
          const numA = parseNumericCell(rawA);
          const numB = parseNumericCell(rawB);
          if (numA === null && numB === null) return 0;
          if (numA === null) return 1;
          if (numB === null) return -1;
          return (numA - numB) * dir;
        }
        return collator.compare(rawA, rawB) * dir;
      });
    }

    return working;
  }

  function updateRowPill(filteredLen) {
    const totalLen = safeRows.length;
    if (state.search.trim()) {
      rowPill.textContent = `${filteredLen.toLocaleString()} / ${totalLen.toLocaleString()} 行`;
    } else {
      rowPill.textContent = `${totalLen.toLocaleString()} 行`;
    }
  }

  function renderTableView(workingRows) {
    if (colCount === 0) {
      bodyContainer.appendChild(el('div', 'de-empty', '没有可显示的列数据。'));
      return;
    }

    const totalRows = workingRows.length;
    const totalPages = Math.max(1, Math.ceil(totalRows / safePageSize));
    if (state.page > totalPages) state.page = totalPages;
    if (state.page < 1) state.page = 1;

    const startIdx = (state.page - 1) * safePageSize;
    const endIdx = Math.min(totalRows, startIdx + safePageSize);
    const pageRows = workingRows.slice(startIdx, endIdx);

    const tableWrap = el('div', 'de-table-wrap');
    const table = el('table', 'de-table');
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');

    for (let c = 0; c < colCount; c += 1) {
      const th = document.createElement('th');
      const isSorted = state.sortCol === c && state.sortDir !== 'none';
      const ariaSort = isSorted ? (state.sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
      th.setAttribute('aria-sort', ariaSort);

      const btn = /** @type {HTMLButtonElement} */ (el('button', 'de-th-btn'));
      btn.type = 'button';
      const colLabel = safeHeaders[c] || `col_${c + 1}`;
      const labelSpan = el('span', '', colLabel);
      const indSpan = el(
        'span',
        isSorted ? 'de-sort-ind is-sorted' : 'de-sort-ind',
        isSorted ? (state.sortDir === 'asc' ? '↑' : '↓') : '⇅',
      );
      btn.append(labelSpan, indSpan);
      btn.title = `点击按 "${colLabel}" 排序`;

      btn.addEventListener('click', () => {
        if (state.sortCol !== c) {
          state.sortCol = c;
          state.sortDir = 'asc';
        } else if (state.sortDir === 'asc') {
          state.sortDir = 'desc';
        } else if (state.sortDir === 'desc') {
          state.sortCol = -1;
          state.sortDir = 'none';
        } else {
          state.sortDir = 'asc';
        }
        state.page = 1;
        renderBody();
      });

      th.appendChild(btn);
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    if (pageRows.length === 0) {
      const emptyTr = document.createElement('tr');
      const emptyTd = document.createElement('td');
      emptyTd.colSpan = colCount;
      emptyTd.className = 'is-empty-cell';
      emptyTd.textContent = state.search.trim() ? '没有匹配搜索条件的数据行。' : '暂无数据行。';
      emptyTr.appendChild(emptyTd);
      tbody.appendChild(emptyTr);
    } else {
      const frag = document.createDocumentFragment();
      for (let r = 0; r < pageRows.length; r += 1) {
        const row = pageRows[r];
        const tr = document.createElement('tr');
        for (let c = 0; c < colCount; c += 1) {
          const cellVal = String(row[c] ?? '');
          const td = document.createElement('td');
          td.className = 'tabular-nums';
          if (numericColCache[c] && cellVal !== '') {
            td.classList.add('is-numeric');
          }
          if (cellVal === '') {
            td.classList.add('is-empty-cell');
            td.textContent = '';
          } else {
            td.textContent = cellVal;
            td.title = cellVal;
          }
          tr.appendChild(td);
        }
        frag.appendChild(tr);
      }
      tbody.appendChild(frag);
    }

    table.appendChild(tbody);
    tableWrap.appendChild(table);
    bodyContainer.appendChild(tableWrap);

    // Pagination bar
    const pagination = el('div', 'de-pagination');
    const rangeText = totalRows === 0
      ? '第 0 / 0 页 · 共 0 行'
      : `第 ${state.page} / ${totalPages} 页 · 显示 ${(startIdx + 1).toLocaleString()}–${endIdx.toLocaleString()} / ${totalRows.toLocaleString()} 行`;
    const infoSpan = el('span', '', rangeText);

    const actions = el('div', 'de-pagination-actions');
    const prevBtn = /** @type {HTMLButtonElement} */ (el('button', 'de-btn', '上一页'));
    prevBtn.type = 'button';
    prevBtn.disabled = state.page <= 1;
    prevBtn.addEventListener('click', () => {
      if (state.page > 1) {
        state.page -= 1;
        renderBody();
      }
    });

    const nextBtn = /** @type {HTMLButtonElement} */ (el('button', 'de-btn', '下一页'));
    nextBtn.type = 'button';
    nextBtn.disabled = state.page >= totalPages;
    nextBtn.addEventListener('click', () => {
      if (state.page < totalPages) {
        state.page += 1;
        renderBody();
      }
    });

    actions.append(prevBtn, nextBtn);
    pagination.append(infoSpan, actions);
    bodyContainer.appendChild(pagination);
  }

  function renderChartView(workingRows) {
    if (chartableNumericCols.length === 0) {
      bodyContainer.appendChild(el('div', 'de-empty', '当前数据中没有检测到可用于绘图的数值列。'));
      return;
    }

    const panel = el('div', 'de-chart-panel');
    const header = el('div', 'de-chart-header');
    const selectWrap = el('div', 'de-toolbar-left');
    const selectLabel = el('label', 'de-stat-label', '数值列:');
    const colSelect = /** @type {HTMLSelectElement} */ (el('select', 'de-select'));
    colSelect.setAttribute('aria-label', '选择数值列');

    for (let i = 0; i < chartableNumericCols.length; i += 1) {
      const colInfo = chartableNumericCols[i];
      const opt = document.createElement('option');
      opt.value = String(colInfo.index);
      opt.textContent = colInfo.name;
      if (colInfo.index === state.selectedChartCol) opt.selected = true;
      colSelect.appendChild(opt);
    }

    colSelect.addEventListener('change', () => {
      state.selectedChartCol = Number(colSelect.value);
      renderBody();
    });

    selectWrap.append(selectLabel, colSelect);
    header.appendChild(selectWrap);
    panel.appendChild(header);

    const activeColIdx = state.selectedChartCol >= 0
      ? state.selectedChartCol
      : chartableNumericCols[0].index;

    /** @type {number[]} */
    const values = [];
    for (let r = 0; r < workingRows.length; r += 1) {
      const parsed = parseNumericCell(workingRows[r]?.[activeColIdx]);
      if (parsed !== null) values.push(parsed);
    }

    const stats = computeNumericStats(values);
    if (!stats) {
      panel.appendChild(el('div', 'de-empty', '当前过滤结果下该列没有有效数值。'));
      bodyContainer.appendChild(panel);
      return;
    }

    const statsGrid = el('div', 'de-stats-grid');
    const statItems = [
      ['count (数量)', stats.count.toLocaleString()],
      ['min (最小)', formatStatNumber(stats.min)],
      ['max (最大)', formatStatNumber(stats.max)],
      ['avg (均值)', formatStatNumber(stats.avg)],
      ['median (中位数)', formatStatNumber(stats.median)],
    ];

    for (let i = 0; i < statItems.length; i += 1) {
      const [label, val] = statItems[i];
      const card = el('div', 'de-stat-card');
      card.append(el('span', 'de-stat-label', label), el('span', 'de-stat-value', val));
      statsGrid.appendChild(card);
    }
    panel.appendChild(statsGrid);

    const chartsGrid = el('div', 'de-chart-grid');

    const histCard = el('div', 'de-chart-card');
    histCard.append(el('div', 'de-chart-title', '分布直方图'), buildHistogramSvg(values, stats));

    const sparkCard = el('div', 'de-chart-card');
    sparkCard.append(el('div', 'de-chart-title', '行序趋势折线'), buildSparklineSvg(values, stats));

    chartsGrid.append(histCard, sparkCard);
    panel.appendChild(chartsGrid);
    bodyContainer.appendChild(panel);
  }

  function renderBody() {
    while (bodyContainer.firstChild) {
      bodyContainer.removeChild(bodyContainer.firstChild);
    }

    const workingRows = getFilteredAndSortedRows();
    updateRowPill(workingRows.length);

    if (state.view === 'chart') {
      renderChartView(workingRows);
    } else {
      renderTableView(workingRows);
    }
  }

  // --- Event Listeners ---
  searchInput.addEventListener('input', () => {
    state.search = searchInput.value;
    state.page = 1;
    renderBody();
  });

  tableTabBtn.addEventListener('click', () => {
    if (state.view === 'table') return;
    state.view = 'table';
    tableTabBtn.classList.add('is-active');
    chartTabBtn.classList.remove('is-active');
    tableTabBtn.setAttribute('aria-selected', 'true');
    chartTabBtn.setAttribute('aria-selected', 'false');
    renderBody();
  });

  chartTabBtn.addEventListener('click', () => {
    if (state.view === 'chart') return;
    state.view = 'chart';
    chartTabBtn.classList.add('is-active');
    tableTabBtn.classList.remove('is-active');
    chartTabBtn.setAttribute('aria-selected', 'true');
    tableTabBtn.setAttribute('aria-selected', 'false');
    renderBody();
  });

  renderBody();
  return root;
}

// --- SQLite Explorer Helpers & Component ---

/**
 * Strip SQL comments and validate that SQL is a single read-only SELECT/PRAGMA/WITH statement.
 * @param {string} sql
 * @returns {{ ok: boolean, error?: string, cleaned: string }}
 */
function validateReadOnlySql(sql) {
  const raw = String(sql ?? '').trim();
  if (!raw) {
    return { ok: false, error: '请输入只读 SELECT 或 PRAGMA SQL 查询语句。', cleaned: '' };
  }
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ')
    .trim();
  const withoutTrailingSemicolon = stripped.replace(/;+\s*$/, '').trim();
  if (!withoutTrailingSemicolon) {
    return { ok: false, error: '请输入有效的 SQL 查询语句。', cleaned: '' };
  }
  if (withoutTrailingSemicolon.includes(';')) {
    return { ok: false, error: '只允许执行单条只读查询语句。', cleaned: '' };
  }
  if (!/^(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(withoutTrailingSemicolon)) {
    return { ok: false, error: '仅允许只读 SELECT / PRAGMA / WITH 查询。', cleaned: '' };
  }
  return { ok: true, cleaned: raw };
}

/**
 * Quote a SQLite identifier safely.
 * @param {string} name
 * @returns {string}
 */
function quoteSqliteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/**
 * Extract table names from diverse sqlite_master or metadata response shapes.
 * @param {any} response
 * @returns {string[]}
 */
function extractTableNames(response) {
  if (!response || typeof response !== 'object') return [];
  const candidate = response.tables
    ?? response.data?.tables
    ?? response.rows
    ?? response.result?.rows
    ?? response.data?.rows;

  if (!Array.isArray(candidate)) return [];
  /** @type {string[]} */
  const names = [];
  const seen = new Set();

  for (let i = 0; i < candidate.length; i += 1) {
    const item = candidate[i];
    let name = '';
    if (typeof item === 'string') {
      name = item;
    } else if (Array.isArray(item)) {
      name = String(item[0] ?? '');
    } else if (item && typeof item === 'object') {
      name = String(item.name ?? item.table ?? item.tableName ?? '');
    }
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

/**
 * Normalize SQLite query API result into `{ headers, rows, truncated }`.
 * Supports `{ columns, rows }`, `{ headers, rows }`, and `{ rows: Object[] }`.
 * @param {any} response
 * @returns {{ headers: string[], rows: string[][], truncated: boolean }}
 */
function normalizeSqliteResult(response) {
  const payload = response?.result && typeof response.result === 'object' ? response.result : response;
  const rawRows = Array.isArray(payload?.rows) ? payload.rows : [];
  const truncated = Boolean(payload?.truncated);

  const explicitHeaders = Array.isArray(payload?.columns)
    ? payload.columns
    : Array.isArray(payload?.headers)
      ? payload.headers
      : null;

  if (explicitHeaders) {
    const headers = explicitHeaders.map((h) => String(h ?? ''));
    const rows = rawRows.map((row) => {
      if (Array.isArray(row)) {
        return headers.map((_, idx) => flattenCellValue(row[idx], { nullAsEmpty: true }));
      }
      if (row && typeof row === 'object') {
        return headers.map((col) => flattenCellValue(row[col], { nullAsEmpty: true }));
      }
      return [flattenCellValue(row, { nullAsEmpty: true })];
    });
    return { headers, rows, truncated };
  }

  if (rawRows.length > 0 && rawRows[0] && typeof rawRows[0] === 'object' && !Array.isArray(rawRows[0])) {
    /** @type {string[]} */
    const headers = [];
    const seen = new Set();
    for (let i = 0; i < rawRows.length; i += 1) {
      const rowObj = rawRows[i];
      if (!rowObj || typeof rowObj !== 'object') continue;
      for (const key of Object.keys(rowObj)) {
        if (!seen.has(key)) {
          seen.add(key);
          headers.push(key);
        }
      }
    }
    const rows = rawRows.map((rowObj) => (
      headers.map((col) => flattenCellValue(rowObj?.[col], { nullAsEmpty: true }))
    ));
    return { headers, rows, truncated };
  }

  if (rawRows.length > 0 && Array.isArray(rawRows[0])) {
    const colCount = rawRows[0].length;
    const headers = Array.from({ length: colCount }, (_, i) => `col_${i + 1}`);
    const rows = rawRows.map((r) => headers.map((_, idx) => flattenCellValue(r[idx], { nullAsEmpty: true })));
    return { headers, rows, truncated };
  }

  return { headers: [], rows: [], truncated };
}

/**
 * Render a read-only SQLite database explorer (`HTMLElement`).
 * Lists tables from `sqlite_master` via `apiClient.queryWorkspaceSqlite({ path: filePath })`,
 * provides a table `<select>`, a read-only `SELECT / PRAGMA` SQL bar (`执行只读查询`),
 * and mounts `renderDataExplorer(...)` for the returned result rows.
 *
 * @param {{
 *   filePath?: string,
 *   apiClient?: { queryWorkspaceSqlite?: (params: { path?: string, sql?: string }) => Promise<any> }
 * }} [options]
 * @returns {HTMLElement}
 */
export function renderSqliteExplorer({ filePath = '', apiClient } = {}) {
  ensureExplorerStyles();

  const root = el('div', 'data-explorer de-sqlite-root');

  const controlsBar = el('div', 'de-sqlite-bar');
  const topRow = el('div', 'de-sqlite-row');
  const sqlRow = el('div', 'de-sqlite-row');

  const filePill = el('span', 'de-pill', filePath || 'SQLite 数据库');
  filePill.title = filePath || '';

  const tableLabel = el('label', 'de-stat-label', '数据表:');
  const tableSelect = /** @type {HTMLSelectElement} */ (el('select', 'de-select'));
  tableSelect.setAttribute('aria-label', '选择 SQLite 数据表');

  const placeholderOpt = document.createElement('option');
  placeholderOpt.value = '';
  placeholderOpt.textContent = '加载中...';
  tableSelect.appendChild(placeholderOpt);
  tableSelect.disabled = true;

  const refreshBtn = /** @type {HTMLButtonElement} */ (el('button', 'de-btn', '刷新表列表'));
  refreshBtn.type = 'button';

  topRow.append(filePill, tableLabel, tableSelect, refreshBtn);

  const sqlInput = /** @type {HTMLInputElement} */ (el('input', 'de-input de-sqlite-sql-input'));
  sqlInput.type = 'text';
  sqlInput.placeholder = '输入只读 SELECT 或 PRAGMA 查询...';
  sqlInput.setAttribute('aria-label', '只读 SQL 查询语句');

  const runBtn = /** @type {HTMLButtonElement} */ (el('button', 'de-btn is-primary', '执行只读查询'));
  runBtn.type = 'button';

  sqlRow.append(sqlInput, runBtn);
  controlsBar.append(topRow, sqlRow);

  const resultMount = el('div');
  root.append(controlsBar, resultMount);

  let querySeq = 0;

  function setStatusMessage(message, isError = false) {
    while (resultMount.firstChild) {
      resultMount.removeChild(resultMount.firstChild);
    }
    resultMount.appendChild(el('div', isError ? 'de-empty is-error' : 'de-empty', message));
  }

  async function runQuery(sql, queryTitle = '') {
    if (!apiClient || typeof apiClient.queryWorkspaceSqlite !== 'function') {
      setStatusMessage('apiClient.queryWorkspaceSqlite 不可用。', true);
      return;
    }

    const validation = validateReadOnlySql(sql);
    if (!validation.ok) {
      setStatusMessage(validation.error || '非法查询语句。', true);
      return;
    }

    const currentSeq = ++querySeq;
    runBtn.disabled = true;
    setStatusMessage('正在执行只读查询...');

    try {
      const res = await apiClient.queryWorkspaceSqlite({
        path: filePath,
        sql: validation.cleaned,
      });
      if (currentSeq !== querySeq) return;

      const { headers, rows, truncated } = normalizeSqliteResult(res);
      while (resultMount.firstChild) {
        resultMount.removeChild(resultMount.firstChild);
      }

      if (headers.length === 0 && rows.length === 0) {
        setStatusMessage('查询成功，返回 0 行结果。');
        return;
      }

      const explorer = renderDataExplorer({
        title: queryTitle || tableSelect.value || '查询结果',
        headers,
        rows,
        truncated,
      });
      resultMount.appendChild(explorer);
    } catch (err) {
      if (currentSeq !== querySeq) return;
      const msg = err instanceof Error ? err.message : String(err ?? '查询失败');
      setStatusMessage(`SQLite 查询失败: ${msg}`, true);
    } finally {
      if (currentSeq === querySeq) {
        runBtn.disabled = false;
      }
    }
  }

  async function loadTables() {
    if (!apiClient || typeof apiClient.queryWorkspaceSqlite !== 'function') {
      tableSelect.disabled = true;
      setStatusMessage('apiClient.queryWorkspaceSqlite 不可用。', true);
      return;
    }

    tableSelect.disabled = true;
    refreshBtn.disabled = true;
    setStatusMessage('正在读取 sqlite_master 表列表...');

    try {
      const res = await apiClient.queryWorkspaceSqlite({ path: filePath });
      const tables = extractTableNames(res);

      while (tableSelect.firstChild) {
        tableSelect.removeChild(tableSelect.firstChild);
      }

      if (tables.length === 0) {
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = '（无可用表）';
        tableSelect.appendChild(emptyOpt);
        tableSelect.disabled = true;
        setStatusMessage('该 SQLite 数据库中未发现用户表。');
        return;
      }

      for (let i = 0; i < tables.length; i += 1) {
        const opt = document.createElement('option');
        opt.value = tables[i];
        opt.textContent = tables[i];
        tableSelect.appendChild(opt);
      }
      tableSelect.disabled = false;

      const defaultTable = tables[0];
      tableSelect.value = defaultTable;
      const initialSql = `SELECT * FROM ${quoteSqliteIdent(defaultTable)} LIMIT 200`;
      sqlInput.value = initialSql;
      await runQuery(initialSql, defaultTable);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? '读取表列表失败');
      setStatusMessage(`无法加载 SQLite 表列表: ${msg}`, true);
    } finally {
      refreshBtn.disabled = false;
    }
  }

  tableSelect.addEventListener('change', () => {
    const selected = tableSelect.value;
    if (!selected) return;
    const sql = `SELECT * FROM ${quoteSqliteIdent(selected)} LIMIT 200`;
    sqlInput.value = sql;
    void runQuery(sql, selected);
  });

  refreshBtn.addEventListener('click', () => {
    void loadTables();
  });

  runBtn.addEventListener('click', () => {
    void runQuery(sqlInput.value, '自定义只读查询');
  });

  sqlInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void runQuery(sqlInput.value, '自定义只读查询');
    }
  });

  void loadTables();
  return root;
}
