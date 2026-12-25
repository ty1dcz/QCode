// Layer 2 (pi-agent-core): Token-aware UTF-8-safe head/tail output truncation.
// Modeled after openai/codex `codex-rs/utils/output-truncation/src/lib.rs`.
// Zero external dependencies; must NOT import from src/runtime/ or src/tools/.

/**
 * Matches Codex's `APPROX_BYTES_PER_TOKEN = 4` heuristic.
 * For ASCII text this is ~4 chars/token; for 3-byte CJK chars it yields ~0.75 tokens/char;
 * for 4-byte emoji it yields ~1 token/char.
 */
export const APPROX_BYTES_PER_TOKEN = 4;

/**
 * Coerce unknown input values to a string safely.
 * @param {string | null | undefined} text
 * @returns {string}
 */
function normalizeText(text) {
  if (typeof text === 'string') return text;
  if (text === null || text === undefined) return '';
  return String(text);
}

/**
 * Fast UTF-8 byte-based token estimator matching Codex's `len.div_ceil(4)` heuristic.
 *
 * Why `Buffer.byteLength(text, 'utf8') / 4`:
 * - Native C++ byte counting in Node.js (O(n), zero allocations).
 * - Naturally assigns higher weight to multibyte UTF-8 text (CJK ~0.75 tok/char, emoji ~1 tok/char)
 *   and ~0.25 tok/char to ASCII.
 * - Directly monotonic with UTF-8 byte budgets (`approxTokenCount(s) <= T` iff `bytes(s) <= T * 4`).
 *
 * @param {string | null | undefined} text
 * @returns {number}
 */
export function approxTokenCount(text) {
  const input = normalizeText(text);
  if (!input) return 0;
  return Math.ceil(Buffer.byteLength(input, 'utf8') / APPROX_BYTES_PER_TOKEN);
}

/**
 * Count logical lines in a string without allocating an intermediate array.
 * A single trailing newline does not add an extra blank line (matches `splitLines` in core tools).
 * @param {string} text
 * @returns {number}
 */
export function countLines(text) {
  const input = normalizeText(text);
  if (!input) return 0;
  let count = 1;
  for (let i = 0; i < input.length; i += 1) {
    if (input.charCodeAt(i) === 10) count += 1;
  }
  if (input.charCodeAt(input.length - 1) === 10) count -= 1;
  return count;
}

/**
 * Format Codex's standardized truncation warning header.
 * @param {number} originalTokens
 * @param {number} totalLines
 * @returns {string}
 */
export function formatTruncationHeader(originalTokens, totalLines) {
  return `Warning: truncated output (original token count: ${originalTokens})\nTotal output lines: ${totalLines}\n\n`;
}

/**
 * Default Codex middle-drop marker.
 * @param {{ droppedTokens: number, droppedBytes: number, totalBytes: number, originalTokens: number }} info
 * @returns {string}
 */
function defaultTruncationMarker({ droppedTokens }) {
  return `…${droppedTokens} tokens truncated…`;
}

/**
 * Resolve a caller-provided marker string or formatter function.
 * @param {string | ((info: { droppedTokens: number, droppedBytes: number, totalBytes: number, originalTokens: number }) => string) | undefined} marker
 * @param {{ droppedTokens: number, droppedBytes: number, totalBytes: number, originalTokens: number }} info
 * @returns {string}
 */
function resolveMarker(marker, info) {
  if (typeof marker === 'function') return String(marker(info));
  if (typeof marker === 'string') return marker;
  return defaultTruncationMarker(info);
}

/**
 * Trim any incomplete multi-byte UTF-8 sequence (or stray trailing bytes) at the end of `buf`.
 * Prevents U+FFFD replacement characters and split UTF-16 surrogate pairs upon decoding.
 * @param {Buffer} buf
 * @returns {Buffer}
 */
export function trimIncompleteUtf8End(buf) {
  if (!buf.length) return buf;
  let i = buf.length - 1;
  while (i >= 0 && (buf[i] & 0b1100_0000) === 0b1000_0000) {
    i -= 1;
  }
  if (i < 0) return Buffer.alloc(0);
  const lead = buf[i];
  let expectedLen = 1;
  if ((lead & 0b1000_0000) === 0) expectedLen = 1;
  else if ((lead & 0b1110_0000) === 0b1100_0000) expectedLen = 2;
  else if ((lead & 0b1111_0000) === 0b1110_0000) expectedLen = 3;
  else if ((lead & 0b1111_1000) === 0b1111_0000) expectedLen = 4;
  else return buf.subarray(0, i);

  const actualLen = buf.length - i;
  if (actualLen < expectedLen) return buf.subarray(0, i);
  if (actualLen > expectedLen) return buf.subarray(0, i + expectedLen);
  return buf;
}

/**
 * Trim any leading UTF-8 continuation bytes at the start of `buf`.
 * Prevents U+FFFD replacement characters and split UTF-16 surrogate pairs upon decoding.
 * @param {Buffer} buf
 * @returns {Buffer}
 */
export function trimIncompleteUtf8Start(buf) {
  let start = 0;
  while (start < buf.length && (buf[start] & 0b1100_0000) === 0b1000_0000) {
    start += 1;
  }
  return buf.subarray(start);
}

/**
 * Build a UTF-8-safe 50%/50% head+tail middle-drop from separate head and tail Buffers.
 * @param {Buffer} headBuf
 * @param {Buffer} tailBuf
 * @param {number} totalBytes
 * @param {number} maxBytes
 * @param {string | ((info: { droppedTokens: number, droppedBytes: number, totalBytes: number, originalTokens: number }) => string) | undefined} marker
 * @returns {{ text: string, truncated: boolean, droppedBytes: number, droppedTokens: number }}
 */
function sliceHeadTailBuffersInternal(headBuf, tailBuf, totalBytes, maxBytes, marker) {
  const originalTokens = totalBytes === 0 ? 0 : Math.ceil(totalBytes / APPROX_BYTES_PER_TOKEN);
  const limitBytes = Math.max(0, Math.floor(maxBytes));

  if (limitBytes === 0) {
    return {
      text: '',
      truncated: totalBytes > 0,
      droppedBytes: totalBytes,
      droppedTokens: originalTokens
    };
  }

  // Reserve space using the upper-bound width (totalBytes / originalTokens have >= digits than dropped counts).
  const markerEstimate = resolveMarker(marker, {
    droppedBytes: totalBytes,
    droppedTokens: originalTokens,
    totalBytes,
    originalTokens
  });
  const markerEstimateBytes = Buffer.byteLength(markerEstimate, 'utf8');

  if (limitBytes <= markerEstimateBytes) {
    const sliced = trimIncompleteUtf8End(headBuf.subarray(0, Math.min(headBuf.length, limitBytes)));
    const droppedBytes = Math.max(0, totalBytes - sliced.length);
    return {
      text: sliced.toString('utf8'),
      truncated: true,
      droppedBytes,
      droppedTokens: droppedBytes === 0 ? 0 : Math.ceil(droppedBytes / APPROX_BYTES_PER_TOKEN)
    };
  }

  const available = limitBytes - markerEstimateBytes;
  let headBudget = Math.floor(available / 2);
  let tailBudget = available - headBudget;

  // Redistribute unused budget if one side is shorter than its 50% share.
  if (headBuf.length < headBudget) {
    tailBudget = Math.min(tailBuf.length, tailBudget + (headBudget - headBuf.length));
    headBudget = headBuf.length;
  } else if (tailBuf.length < tailBudget) {
    headBudget = Math.min(headBuf.length, headBudget + (tailBudget - tailBuf.length));
    tailBudget = tailBuf.length;
  }

  const cleanHead = trimIncompleteUtf8End(headBuf.subarray(0, Math.min(headBuf.length, headBudget)));
  const cleanTail = trimIncompleteUtf8Start(tailBuf.subarray(Math.max(0, tailBuf.length - tailBudget)));
  const droppedBytes = Math.max(0, totalBytes - cleanHead.length - cleanTail.length);
  const droppedTokens = droppedBytes === 0 ? 0 : Math.ceil(droppedBytes / APPROX_BYTES_PER_TOKEN);
  const finalMarker = resolveMarker(marker, {
    droppedBytes,
    droppedTokens,
    totalBytes,
    originalTokens
  });

  return {
    text: `${cleanHead.toString('utf8')}${finalMarker}${cleanTail.toString('utf8')}`,
    truncated: true,
    droppedBytes,
    droppedTokens
  };
}

/**
 * Truncate UTF-8 text using a 50%/50% head+tail middle-drop without splitting
 * multibyte UTF-8 characters or UTF-16 surrogate pairs.
 * @param {string} text
 * @param {number} maxBytes
 * @param {{ marker?: string | ((info: { droppedTokens: number, droppedBytes: number, totalBytes: number, originalTokens: number }) => string) }} [options]
 * @returns {string}
 */
export function truncateUtf8HeadTail(text, maxBytes, { marker } = {}) {
  const input = normalizeText(text);
  if (!Number.isFinite(maxBytes) || maxBytes < 0) return input;
  const limitBytes = Math.floor(maxBytes);
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= limitBytes) return input;
  return sliceHeadTailBuffersInternal(buf, buf, buf.length, limitBytes, marker).text;
}

/**
 * Truncate text to a token budget using a 50%/50% UTF-8-safe head+tail middle-drop,
 * inserting `…${droppedTokens} tokens truncated…` by default.
 * @param {string} text
 * @param {number} maxTokens
 * @param {{ marker?: string | ((info: { droppedTokens: number, droppedBytes: number, totalBytes: number, originalTokens: number }) => string) }} [options]
 * @returns {string}
 */
export function truncateTextByTokens(text, maxTokens, { marker } = {}) {
  const input = normalizeText(text);
  if (!Number.isFinite(maxTokens) || maxTokens < 0) return input;
  const limitTokens = Math.floor(maxTokens);
  if (approxTokenCount(input) <= limitTokens) return input;
  return truncateUtf8HeadTail(input, limitTokens * APPROX_BYTES_PER_TOKEN, { marker });
}

/**
 * Compute effective body byte cap given optional `maxBytes` / `maxTokens` limits and header size.
 * - For `maxBytes`: always reserves `headerBytes` so `finalBytes <= maxBytes` when `maxBytes >= headerBytes`.
 * - For `maxTokens`: reserves `headerBytes` when the token budget is large enough to preserve head/marker/tail
 *   (`tokenBytes > headerBytes + 64`), otherwise caps the body at `tokenBytes`.
 * @param {{ maxBytes?: number, maxTokens?: number, headerBytes: number }} params
 * @returns {number}
 */
function computeBodyByteBudget({ maxBytes, maxTokens, headerBytes }) {
  let budget = Infinity;
  if (Number.isFinite(maxBytes) && maxBytes >= 0) {
    budget = Math.min(budget, Math.max(0, Math.floor(maxBytes) - headerBytes));
  }
  if (Number.isFinite(maxTokens) && maxTokens >= 0) {
    const tokenBytes = Math.floor(maxTokens) * APPROX_BYTES_PER_TOKEN;
    const tokenBodyBudget = tokenBytes > headerBytes + 64 ? tokenBytes - headerBytes : tokenBytes;
    budget = Math.min(budget, tokenBodyBudget);
  }
  return budget;
}

/**
 * Apply token, byte, and/or line limits with Codex's standardized warning header.
 *
 * When truncated, prepends:
 * `Warning: truncated output (original token count: ${originalTokens})\nTotal output lines: ${totalLines}\n\n`
 *
 * @param {string} text
 * @param {{
 *   maxTokens?: number,
 *   maxBytes?: number,
 *   maxLines?: number,
 *   marker?: string | ((info: { droppedTokens: number, droppedBytes: number, totalBytes: number, originalTokens: number }) => string)
 * }} [options]
 * @returns {{
 *   text: string,
 *   truncated: boolean,
 *   originalTokens: number,
 *   totalLines: number,
 *   droppedTokens: number,
 *   originalBytes: number,
 *   finalBytes: number
 * }}
 */
export function formattedTruncateText(text, { maxTokens, maxBytes, maxLines, marker } = {}) {
  const input = normalizeText(text);
  const originalBytes = Buffer.byteLength(input, 'utf8');
  const originalTokens = approxTokenCount(input);
  const totalLines = countLines(input);

  const exceedsTokens = Number.isFinite(maxTokens) && maxTokens >= 0 && originalTokens > Math.floor(maxTokens);
  const exceedsBytes = Number.isFinite(maxBytes) && maxBytes >= 0 && originalBytes > Math.floor(maxBytes);
  const exceedsLines = Number.isFinite(maxLines) && maxLines >= 0 && totalLines > Math.floor(maxLines);

  if (!exceedsTokens && !exceedsBytes && !exceedsLines) {
    return {
      text: input,
      truncated: false,
      originalTokens,
      totalLines,
      droppedTokens: 0,
      originalBytes,
      finalBytes: originalBytes
    };
  }

  const header = formatTruncationHeader(originalTokens, totalLines);
  const headerBytes = Buffer.byteLength(header, 'utf8');
  const bodyByteBudget = computeBodyByteBudget({ maxBytes, maxTokens, headerBytes });

  if (exceedsLines) {
    const limitLines = Math.floor(maxLines);
    const hasTrailingNewline = input.endsWith('\n');
    const normalized = input.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    if (normalized.endsWith('\n')) lines.pop();

    const headCount = Math.ceil(limitLines / 2);
    const tailCount = Math.floor(limitLines / 2);
    const headStr = headCount > 0 ? lines.slice(0, headCount).join('\n') : '';
    const tailStr = tailCount > 0
      ? `${lines.slice(lines.length - tailCount).join('\n')}${hasTrailingNewline ? '\n' : ''}`
      : '';
    const headBuf = Buffer.from(headStr, 'utf8');
    const tailBuf = Buffer.from(tailStr, 'utf8');
    const effectiveLineMarker = marker !== undefined
      ? marker
      : ({ droppedTokens }) => `${headCount > 0 ? '\n' : ''}…${droppedTokens} tokens truncated…${tailCount > 0 ? '\n' : ''}`;

    const sliced = sliceHeadTailBuffersInternal(
      headBuf,
      tailBuf,
      originalBytes,
      Number.isFinite(bodyByteBudget) ? bodyByteBudget : originalBytes,
      effectiveLineMarker
    );
    const out = `${header}${sliced.text}`;
    return {
      text: out,
      truncated: true,
      originalTokens,
      totalLines,
      droppedTokens: sliced.droppedTokens,
      originalBytes,
      finalBytes: Buffer.byteLength(out, 'utf8')
    };
  }

  const buf = Buffer.from(input, 'utf8');
  const sliced = sliceHeadTailBuffersInternal(buf, buf, originalBytes, bodyByteBudget, marker);
  const out = `${header}${sliced.text}`;
  return {
    text: out,
    truncated: true,
    originalTokens,
    totalLines,
    droppedTokens: sliced.droppedTokens,
    originalBytes,
    finalBytes: Buffer.byteLength(out, 'utf8')
  };
}

/**
 * Format bounded streaming head/tail buffers using the exact original stream byte and line counts.
 * When `totalBytes <= headBuf.length + tailBuf.length`, delegates directly to `formattedTruncateText`.
 * @param {Buffer} headBuf
 * @param {Buffer} tailBuf
 * @param {number} totalBytes
 * @param {number} totalLines
 * @param {{
 *   maxTokens?: number,
 *   maxBytes?: number,
 *   marker?: string | ((info: { droppedTokens: number, droppedBytes: number, totalBytes: number, originalTokens: number }) => string)
 * }} [options]
 * @returns {{
 *   text: string,
 *   truncated: boolean,
 *   originalTokens: number,
 *   totalLines: number,
 *   droppedTokens: number,
 *   originalBytes: number,
 *   finalBytes: number
 * }}
 */
export function formatHeadTailBuffers(headBuf, tailBuf, totalBytes, totalLines, { maxTokens, maxBytes, marker } = {}) {
  if (totalBytes <= headBuf.length + tailBuf.length) {
    const fullText = Buffer.concat([headBuf, tailBuf]).toString('utf8');
    return formattedTruncateText(fullText, { maxTokens, maxBytes, marker });
  }

  const originalBytes = totalBytes;
  const originalTokens = originalBytes === 0 ? 0 : Math.ceil(originalBytes / APPROX_BYTES_PER_TOKEN);
  const header = formatTruncationHeader(originalTokens, totalLines);
  const headerBytes = Buffer.byteLength(header, 'utf8');
  const rawBudget = computeBodyByteBudget({ maxBytes, maxTokens, headerBytes });
  const bodyByteBudget = Number.isFinite(rawBudget) ? rawBudget : headBuf.length + tailBuf.length;

  const sliced = sliceHeadTailBuffersInternal(headBuf, tailBuf, originalBytes, bodyByteBudget, marker);
  const out = `${header}${sliced.text}`;
  return {
    text: out,
    truncated: true,
    originalTokens,
    totalLines,
    droppedTokens: sliced.droppedTokens,
    originalBytes,
    finalBytes: Buffer.byteLength(out, 'utf8')
  };
}
