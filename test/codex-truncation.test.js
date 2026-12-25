import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  APPROX_BYTES_PER_TOKEN,
  approxTokenCount,
  countLines,
  formattedTruncateText,
  truncateTextByTokens,
  truncateUtf8HeadTail
} from '../src/core/output-truncation.js';
import {
  CORE_MAX_COMMAND_OUTPUT_BYTES,
  createCoreTools
} from '../src/tools/core.js';

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'codex-trunc-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('output-truncation (Codex head/tail)', () => {
  it('approxTokenCount follows UTF-8 bytes / 4 heuristic cleanly', () => {
    assert.equal(APPROX_BYTES_PER_TOKEN, 4);
    assert.equal(approxTokenCount(''), 0);
    assert.equal(approxTokenCount('abcd'), 1);
    assert.equal(approxTokenCount('abcde'), 2);
    // CJK char is 3 UTF-8 bytes: 4 chars = 12 bytes -> 3 tokens.
    assert.equal(approxTokenCount('中文测试'), 3);
    // Emoji is 4 UTF-8 bytes -> 1 token per emoji.
    assert.equal(approxTokenCount('😀😀😀'), 3);
  });

  it('passes through text unchanged when below all limits', () => {
    const sample = 'line-1\nline-2\nline-3\n';
    assert.equal(countLines(sample), 3);
    assert.equal(truncateUtf8HeadTail(sample, 1024), sample);
    assert.equal(truncateTextByTokens(sample, 256), sample);

    const res = formattedTruncateText(sample, { maxTokens: 256, maxBytes: 1024, maxLines: 10 });
    assert.equal(res.truncated, false);
    assert.equal(res.text, sample);
    assert.equal(res.droppedTokens, 0);
    assert.equal(res.totalLines, 3);
    assert.equal(res.originalBytes, Buffer.byteLength(sample, 'utf8'));
    assert.equal(res.finalBytes, res.originalBytes);
    assert.equal(res.originalTokens, approxTokenCount(sample));
    assert.ok(!res.text.includes('Warning: truncated output'));
  });

  it('preserves head and tail halves of a large build log with standardized header', () => {
    const lines = [
      '=== BUILD START: project-alpha ===',
      ...Array.from({ length: 400 }, (_, i) => `[step ${String(i + 1).padStart(3, '0')}] compiling module_${i + 1}.js with flags -O2 --target=es2024`),
      '=== BUILD COMPLETE: EXIT 0 ==='
    ];
    const log = lines.join('\n');
    const originalBytes = Buffer.byteLength(log, 'utf8');
    const originalTokens = approxTokenCount(log);

    const byTokens = truncateTextByTokens(log, 200);
    assert.ok(byTokens.startsWith('=== BUILD START: project-alpha ==='));
    assert.ok(byTokens.endsWith('=== BUILD COMPLETE: EXIT 0 ==='));
    assert.match(byTokens, /…\d+ tokens truncated…/);
    assert.ok(approxTokenCount(byTokens) <= 200);

    const formatted = formattedTruncateText(log, { maxBytes: 1024 });
    assert.equal(formatted.truncated, true);
    assert.equal(formatted.originalBytes, originalBytes);
    assert.equal(formatted.originalTokens, originalTokens);
    assert.equal(formatted.totalLines, lines.length);
    assert.ok(formatted.droppedTokens > 0);
    assert.ok(formatted.finalBytes <= 1024, `expected finalBytes <= 1024, got ${formatted.finalBytes}`);
    assert.equal(formatted.finalBytes, Buffer.byteLength(formatted.text, 'utf8'));

    const expectedHeader = `Warning: truncated output (original token count: ${originalTokens})\nTotal output lines: ${lines.length}\n\n`;
    assert.ok(formatted.text.startsWith(expectedHeader));
    assert.ok(formatted.text.includes('=== BUILD START: project-alpha ==='));
    assert.ok(formatted.text.includes('=== BUILD COMPLETE: EXIT 0 ==='));
    assert.match(formatted.text, /…\d+ tokens truncated…/);
  });

  it('supports maxLines truncation cleanly with warning header', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `row-${i + 1}`);
    const text = lines.join('\n');
    const res = formattedTruncateText(text, { maxLines: 10 });
    assert.equal(res.truncated, true);
    assert.equal(res.totalLines, 100);
    assert.ok(res.droppedTokens > 0);
    assert.ok(res.text.startsWith(`Warning: truncated output (original token count: ${approxTokenCount(text)})\nTotal output lines: 100\n\n`));
    assert.ok(res.text.includes('row-1\nrow-2\nrow-3\nrow-4\nrow-5'));
    assert.ok(res.text.includes('row-96\nrow-97\nrow-98\nrow-99\nrow-100'));
    assert.ok(!res.text.includes('\nrow-50\n'));
    assert.match(res.text, /…\d+ tokens truncated…/);
  });

  it('never produces U+FFFD or split surrogate pairs for CJK, accents, and emoji across arbitrary byte caps', () => {
    const mixed = [
      '起点🚀你好世界',
      '中文日志测试🔥🎉✅ café résumé naïve 日本語テスト 한국어 😀😃😄😁'.repeat(200),
      '终点✅完结'
    ].join('\n');

    // Sweep odd/misaligned byte boundaries so cuts land inside 2-, 3-, and 4-byte UTF-8 sequences.
    for (let maxBytes = 120; maxBytes <= 180; maxBytes += 1) {
      const cut = truncateUtf8HeadTail(mixed, maxBytes);
      assert.ok(Buffer.byteLength(cut, 'utf8') <= maxBytes, `exceeded ${maxBytes} bytes`);
      assert.equal(cut.includes('\uFFFD'), false, `found U+FFFD at maxBytes=${maxBytes}`);
      assert.equal(LONE_SURROGATE_RE.test(cut), false, `found lone surrogate at maxBytes=${maxBytes}`);

      const fmt = formattedTruncateText(mixed, { maxBytes: maxBytes + 120 });
      assert.equal(fmt.truncated, true);
      assert.ok(fmt.finalBytes <= maxBytes + 120);
      assert.equal(fmt.text.includes('\uFFFD'), false, `found U+FFFD in formatted output at maxBytes=${maxBytes + 120}`);
      assert.equal(LONE_SURROGATE_RE.test(fmt.text), false, `found lone surrogate in formatted output at maxBytes=${maxBytes + 120}`);
    }
  });

  it('run_command truncates >24 KB output with Codex header and preserved head+tail', async () => {
    await withTempDir(async (dir) => {
      const runCommand = createCoreTools({ workspaceRoot: dir }).find((t) => t.name === 'run_command');
      assert.ok(runCommand);

      const script = [
        "process.stdout.write('HEAD_SENTINEL\\n')",
        "for (let i = 1; i <= 900; i++) process.stdout.write('LINE_' + String(i).padStart(4, '0') + '_中文🚀_' + 'X'.repeat(40) + '\\n')",
        "process.stdout.write('TAIL_SENTINEL\\n')"
      ].join('; ');
      const cmd = `node -e "${script}"`;

      const res = await runCommand.execute({ command: cmd, timeoutMs: 15_000 });
      assert.equal(res.isError, false);
      assert.equal(res.details.truncated, true);

      const outBytes = Buffer.byteLength(res.content, 'utf8');
      assert.ok(outBytes <= CORE_MAX_COMMAND_OUTPUT_BYTES, `expected <= ${CORE_MAX_COMMAND_OUTPUT_BYTES} bytes, got ${outBytes}`);
      assert.match(res.content, /^Warning: truncated output \(original token count: \d+\)\nTotal output lines: 902\n\n/);
      assert.ok(res.content.includes('HEAD_SENTINEL'));
      assert.ok(res.content.includes('TAIL_SENTINEL'));
      assert.match(res.content, /…\d+ tokens truncated…/);
      assert.equal(res.content.includes('\uFFFD'), false);
      assert.equal(LONE_SURROGATE_RE.test(res.content), false);
    });
  });

  it('run_command handles combined stdout+stderr exceeding 24 KB with a single warning header', async () => {
    await withTempDir(async (dir) => {
      const runCommand = createCoreTools({ workspaceRoot: dir }).find((t) => t.name === 'run_command');
      const script = [
        "process.stdout.write('STDOUT_HEAD\\n' + 'A'.repeat(16000) + '\\nSTDOUT_END\\n')",
        "process.stderr.write('STDERR_HEAD\\n' + 'B'.repeat(16000) + '\\nSTDERR_TAIL\\n')"
      ].join('; ');
      const cmd = `node -e "${script}"`;

      const res = await runCommand.execute({ command: cmd, timeoutMs: 15_000 });
      assert.equal(res.isError, false);
      assert.equal(res.details.truncated, true);
      assert.ok(Buffer.byteLength(res.content, 'utf8') <= CORE_MAX_COMMAND_OUTPUT_BYTES);

      const headerMatches = res.content.match(/Warning: truncated output \(original token count: \d+\)/g) || [];
      assert.equal(headerMatches.length, 1, 'expected exactly one warning header');
      assert.ok(res.content.includes('STDOUT_HEAD'));
      assert.ok(res.content.includes('STDERR_TAIL'));
      assert.equal(res.content.includes('\uFFFD'), false);
    });
  });

  it('run_command preserves tiny stderr when stdout alone overflows 24 KB', async () => {
    await withTempDir(async (dir) => {
      const runCommand = createCoreTools({ workspaceRoot: dir }).find((t) => t.name === 'run_command');
      const script = [
        "process.stdout.write('BIG_HEAD\\n' + 'Z'.repeat(30000) + '\\nBIG_END\\n')",
        "process.stderr.write('tiny-err-msg\\n')"
      ].join('; ');
      const cmd = `node -e "${script}"`;

      const res = await runCommand.execute({ command: cmd, timeoutMs: 15_000 });
      assert.equal(res.isError, false);
      assert.equal(res.details.truncated, true);
      assert.ok(Buffer.byteLength(res.content, 'utf8') <= CORE_MAX_COMMAND_OUTPUT_BYTES);
      const headerMatches = res.content.match(/Warning: truncated output \(original token count: \d+\)/g) || [];
      assert.equal(headerMatches.length, 1, 'expected exactly one warning header');
      assert.ok(res.content.includes('BIG_HEAD'));
      assert.ok(res.content.includes('tiny-err-msg'));
      assert.equal(res.content.includes('\uFFFD'), false);
    });
  });
});
