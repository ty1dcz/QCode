#!/usr/bin/env node
// Offline deterministic performance benchmark using os.tmpdir() and test/mock-model.js.
// Zero network/API calls, zero PG/5433 mutations, automatic temp directory cleanup.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Agent } from '../src/core/agent.js';
import { SessionTree } from '../src/runtime/session-tree.js';
import { createCoreTools } from '../src/tools/core.js';
import { createMockModel } from '../test/mock-model.js';

const AGENT_TURNS = 50;
const TREE_TOTAL_ENTRIES = 500;
const BUILD_CONTEXT_ITERS = 30;
const COMPACT_ITERS = 10;
const JSONL_RELOAD_ITERS = 20;
const TOOL_ITERS = 50;

/**
 * Compute nearest-rank percentile from an array of numbers (ms).
 * @param {number[]} samples
 * @param {number} p
 * @returns {number}
 */
function percentile(samples, p) {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/**
 * Format a numeric value with fixed decimals.
 * @param {number} value
 * @param {number} [digits]
 * @returns {string}
 */
function fmt(value, digits = 3) {
  return Number.isFinite(value) ? value.toFixed(digits) : '-';
}

/**
 * Format a throughput figure with appropriate unit.
 * @param {number} count
 * @param {number} totalMs
 * @param {string} unit
 * @returns {string}
 */
function fmtRate(count, totalMs, unit = 'ops/s') {
  if (!totalMs || totalMs <= 0) return '-';
  const rate = (count / totalMs) * 1000;
  if (rate >= 10000) return `${Math.round(rate).toLocaleString('en-US')} ${unit}`;
  return `${rate.toFixed(1)} ${unit}`;
}

/**
 * Build a deterministic row object for the Markdown report table.
 */
function makeRow(name, iterations, samples, unit = 'ops/s', notes = '', totalOverrideMs = undefined) {
  const totalMs = totalOverrideMs ?? samples.reduce((sum, v) => sum + v, 0);
  const p50Ms = percentile(samples, 50);
  const p95Ms = percentile(samples, 95);
  return {
    name,
    iterations,
    totalMs,
    p50Ms,
    p95Ms,
    throughput: fmtRate(iterations, totalMs, unit),
    notes
  };
}

/**
 * Benchmark Agent loop overhead & event dispatch latency across 50 scripted turns.
 */
async function benchAgentLoop() {
  const scriptedTurns = Array.from({ length: AGENT_TURNS }, (_, i) => ({
    chunks: [`Turn ${i + 1} `, 'deterministic ', 'benchmark reply.'],
    usage: { prompt_tokens: 16 + i, completion_tokens: 8, total_tokens: 24 + i }
  }));

  const model = createMockModel(scriptedTurns);
  const agent = new Agent({
    systemPrompt: 'You are a benchmark test assistant.',
    model,
    tools: []
  });

  let eventCount = 0;
  let lastEmitTs = 0;
  /** @type {number[]} */
  const dispatchGapSamples = [];
  /** @type {number[]} */
  const listenerCostSamples = [];

  const unsubscribe = agent.subscribe(() => {
    const start = performance.now();
    if (lastEmitTs > 0) {
      dispatchGapSamples.push(start - lastEmitTs);
    }
    eventCount += 1;
    const end = performance.now();
    listenerCostSamples.push(end - start);
    lastEmitTs = end;
  });

  /** @type {number[]} */
  const turnDurations = [];
  const overallStart = performance.now();
  for (let i = 0; i < AGENT_TURNS; i += 1) {
    lastEmitTs = 0;
    const t0 = performance.now();
    await agent.prompt(`Benchmark prompt #${i + 1}`);
    turnDurations.push(performance.now() - t0);
  }
  const overallMs = performance.now() - overallStart;
  unsubscribe();

  const totalDispatches = listenerCostSamples.length;
  const rows = [
    makeRow(
      'Agent.prompt (loop overhead)',
      AGENT_TURNS,
      turnDurations,
      'turns/s',
      `${eventCount} events total (${(eventCount / AGENT_TURNS).toFixed(1)}/turn)`,
      overallMs
    ),
    makeRow(
      'Agent event dispatch gap',
      dispatchGapSamples.length,
      dispatchGapSamples,
      'ev/s',
      'inter-event emit interval within turn'
    )
  ];

  // Quick sanity check that all scripted turns ran.
  if (model.getCallCount() !== AGENT_TURNS) {
    throw new Error(`Expected ${AGENT_TURNS} mock model calls, got ${model.getCallCount()}`);
  }
  if (totalDispatches !== eventCount) {
    throw new Error('Event dispatch counter mismatch');
  }

  return rows;
}

/**
 * Create a deterministic 500-entry branched SessionTree.
 * Structure:
 * - Main trunk: 300 entries (user / assistant+toolCall / toolResult + periodic labels/custom)
 * - Side branch A (from entry #120): 100 entries
 * - Active branch B (from entry #240): 100 entries (starts with branch_summary)
 * Total: 500 entries.
 *
 * @param {string} cwd
 * @returns {{ tree: SessionTree, appendDurations: number[], appendTotalMs: number, entryCount: number, activeBranchLen: number }}
 */
function buildBranchedSessionTree(cwd) {
  const tree = SessionTree.create('bench-session-500', cwd);
  /** @type {number[]} */
  const appendDurations = [];
  const startAll = performance.now();
  const baseTs = 1_700_000_000_000;

  let seq = 0;
  let branchAParentId = null;
  let branchBParentId = null;

  const timedAppend = (fn) => {
    const t0 = performance.now();
    const entry = fn();
    appendDurations.push(performance.now() - t0);
    seq += 1;
    return entry;
  };

  const appendTurnStep = (label, idx) => {
    const mod = idx % 3;
    if (mod === 0) {
      return timedAppend(() =>
        tree.appendMessage({
          role: 'user',
          content: `[${label}] Request #${idx}: inspect module state and summarize changes deterministically.`,
          timestamp: baseTs + seq * 1000
        })
      );
    }
    if (mod === 1) {
      const callId = `tc_${label}_${idx}`;
      return timedAppend(() =>
        tree.appendMessage({
          role: 'assistant',
          content: '',
          toolCalls: [{ id: callId, name: 'read', arguments: { path: `src/mod-${idx % 12}.js`, offset: 1, limit: 80 } }],
          stopReason: 'toolUse',
          timestamp: baseTs + seq * 1000
        })
      );
    }
    const prevCallId = `tc_${label}_${idx - 1}`;
    return timedAppend(() =>
      tree.appendMessage({
        role: 'toolResult',
        toolCallId: prevCallId,
        toolName: 'read',
        content: `export const mod${(idx - 1) % 12} = { step: ${idx}, ok: true, payload: "${'x'.repeat(64)}" };`,
        isError: false,
        timestamp: baseTs + seq * 1000
      })
    );
  };

  // Main trunk: 300 entries (include 10 labels + 5 custom entries at regular intervals).
  for (let i = 0; i < 300; i += 1) {
    let entry;
    if (i > 0 && i % 30 === 0) {
      const targetId = tree.getLeafId();
      entry = timedAppend(() => tree.appendLabel(targetId, `milestone-${i}`));
    } else if (i > 0 && i % 60 === 15) {
      entry = timedAppend(() => tree.appendCustom('bench_meta', { step: i, tag: 'trunk' }));
    } else {
      entry = appendTurnStep('main', i);
    }
    if (i === 119) branchAParentId = entry.id;
    if (i === 239) branchBParentId = entry.id;
  }

  // Side branch A: 100 entries forked from entry #120.
  tree.setLeaf(branchAParentId);
  for (let i = 0; i < 100; i += 1) {
    appendTurnStep('branchA', i);
  }

  // Active branch B: 100 entries forked from entry #240 (1 branch_summary + 99 message entries).
  tree.setLeaf(branchBParentId);
  timedAppend(() =>
    tree.appendBranchSummary({
      fromId: branchAParentId,
      summary: 'Explored branchA alternative layout and confirmed trunk invariants.'
    })
  );
  for (let i = 0; i < 99; i += 1) {
    appendTurnStep('branchB', i);
  }

  const appendTotalMs = performance.now() - startAll;
  const activeBranchLen = tree.getBranch().length;

  return {
    tree,
    appendDurations,
    appendTotalMs,
    entryCount: tree.entries.length,
    activeBranchLen
  };
}

/**
 * Benchmark SessionTree append, buildContext, compact, and JSONL reload throughput.
 * @param {string} tempDir
 */
async function benchSessionTree(tempDir) {
  const { tree, appendDurations, appendTotalMs, entryCount, activeBranchLen } = buildBranchedSessionTree(tempDir);
  if (entryCount !== TREE_TOTAL_ENTRIES) {
    throw new Error(`Expected ${TREE_TOTAL_ENTRIES} tree entries, got ${entryCount}`);
  }

  // 1. buildContext across active branch
  /** @type {number[]} */
  const buildContextSamples = [];
  let contextMsgCount = 0;
  const buildStart = performance.now();
  for (let i = 0; i < BUILD_CONTEXT_ITERS; i += 1) {
    const t0 = performance.now();
    const ctx = tree.buildContext();
    buildContextSamples.push(performance.now() - t0);
    contextMsgCount = ctx.messages.length;
  }
  const buildTotalMs = performance.now() - buildStart;

  // 2. Serialize JSONL once to prepare fresh copies for compact() + reload benchmark
  const jsonlPath = path.join(tempDir, 'session-500.jsonl');
  const baselineJsonl = tree.toJsonl();
  const jsonlBytes = Buffer.byteLength(baselineJsonl, 'utf8');
  await writeFile(jsonlPath, baselineJsonl, 'utf8');

  // 3. compact({ keepRecent: 20 }) on fresh 500-entry trees (rebuilt outside timer)
  /** @type {number[]} */
  const compactSamples = [];
  let compactedMsgCount = 0;
  for (let i = 0; i < COMPACT_ITERS; i += 1) {
    const fresh = SessionTree.fromJsonl(baselineJsonl);
    fresh.setLeaf(tree.getLeafId());
    const t0 = performance.now();
    const entry = fresh.compact({ keepRecent: 20 });
    compactSamples.push(performance.now() - t0);
    if (!entry) throw new Error('Expected SessionTree.compact() to produce a compaction entry');
    compactedMsgCount = fresh.buildContext().messages.length;
  }

  // 4. JSONL reload throughput (disk read + SessionTree.fromJsonl)
  /** @type {number[]} */
  const reloadSamples = [];
  const reloadStart = performance.now();
  for (let i = 0; i < JSONL_RELOAD_ITERS; i += 1) {
    const t0 = performance.now();
    const raw = await readFile(jsonlPath, 'utf8');
    const reloaded = SessionTree.fromJsonl(raw);
    reloadSamples.push(performance.now() - t0);
    if (reloaded.entries.length !== TREE_TOTAL_ENTRIES) {
      throw new Error(`Expected ${TREE_TOTAL_ENTRIES} reloaded entries, got ${reloaded.entries.length}`);
    }
  }
  const reloadTotalMs = performance.now() - reloadStart;

  return [
    makeRow(
      'SessionTree append (branched)',
      entryCount,
      appendDurations,
      'entries/s',
      `active branch=${activeBranchLen} entries`,
      appendTotalMs
    ),
    makeRow(
      'SessionTree.buildContext',
      BUILD_CONTEXT_ITERS,
      buildContextSamples,
      'ops/s',
      `${contextMsgCount} msgs on active branch`,
      buildTotalMs
    ),
    makeRow(
      'SessionTree.compact (keepRecent=20)',
      COMPACT_ITERS,
      compactSamples,
      'ops/s',
      `post-compact context=${compactedMsgCount} msgs`
    ),
    makeRow(
      'SessionTree JSONL reload',
      JSONL_RELOAD_ITERS,
      reloadSamples,
      'reloads/s',
      `${(jsonlBytes / 1024).toFixed(1)} KB (${entryCount} entries)`,
      reloadTotalMs
    )
  ];
}

/**
 * Generate a deterministic 120-line JS fixture file for tool benchmarks.
 * @param {number} idx
 * @returns {string}
 */
function makeFixtureContent(idx) {
  const lines = [`// Fixture file #${idx}`];
  for (let i = 1; i <= 118; i += 1) {
    lines.push(`export const item_${i} = { index: ${i}, group: "g_${i % 6}", tag: "MARKER_${i}" };`);
  }
  lines.push(`export const footer = "END_FIXTURE_${idx}";`);
  return `${lines.join('\n')}\n`;
}

/**
 * Benchmark core tools: write, read (offset/limit), edit (single + multi-edit).
 * @param {string} tempDir
 */
async function benchCoreTools(tempDir) {
  const toolsRoot = path.join(tempDir, 'tools-workspace');
  const [readTool, writeTool, editTool] = createCoreTools({ workspaceRoot: toolsRoot });

  const filePaths = Array.from({ length: TOOL_ITERS }, (_, i) => `pkg/mod-${i}.js`);
  const payloads = Array.from({ length: TOOL_ITERS }, (_, i) => makeFixtureContent(i));
  const sampleBytes = Buffer.byteLength(payloads[0], 'utf8');

  // 1. write
  /** @type {number[]} */
  const writeSamples = [];
  const writeStart = performance.now();
  for (let i = 0; i < TOOL_ITERS; i += 1) {
    const t0 = performance.now();
    const res = await writeTool.execute({ path: filePaths[i], content: payloads[i] });
    writeSamples.push(performance.now() - t0);
    if (res.isError) throw new Error(`write failed: ${res.content}`);
  }
  const writeTotalMs = performance.now() - writeStart;

  // 2. read with offset/limit
  /** @type {number[]} */
  const readSamples = [];
  const readStart = performance.now();
  for (let i = 0; i < TOOL_ITERS; i += 1) {
    const t0 = performance.now();
    const res = await readTool.execute({ path: filePaths[i], offset: 25, limit: 40 });
    readSamples.push(performance.now() - t0);
    if (res.isError) throw new Error(`read failed: ${res.content}`);
  }
  const readTotalMs = performance.now() - readStart;

  // 3. edit (single replacement)
  /** @type {number[]} */
  const singleEditSamples = [];
  const singleEditStart = performance.now();
  for (let i = 0; i < TOOL_ITERS; i += 1) {
    const t0 = performance.now();
    const res = await editTool.execute({
      path: filePaths[i],
      oldText: 'tag: "MARKER_10"',
      newText: `tag: "UPDATED_${i}_10"`
    });
    singleEditSamples.push(performance.now() - t0);
    if (res.isError) throw new Error(`single edit failed: ${res.content}`);
  }
  const singleEditTotalMs = performance.now() - singleEditStart;

  // 4. edit (atomic multi-edit: 3 non-overlapping replacements)
  /** @type {number[]} */
  const multiEditSamples = [];
  const multiEditStart = performance.now();
  for (let i = 0; i < TOOL_ITERS; i += 1) {
    const t0 = performance.now();
    const res = await editTool.execute({
      path: filePaths[i],
      edits: [
        { oldText: 'tag: "MARKER_20"', newText: `tag: "MULTI_A_${i}"` },
        { oldText: 'tag: "MARKER_60"', newText: `tag: "MULTI_B_${i}"` },
        { oldText: 'tag: "MARKER_100"', newText: `tag: "MULTI_C_${i}"` }
      ]
    });
    multiEditSamples.push(performance.now() - t0);
    if (res.isError) throw new Error(`multi edit failed: ${res.content}`);
  }
  const multiEditTotalMs = performance.now() - multiEditStart;

  return [
    makeRow('core: write', TOOL_ITERS, writeSamples, 'ops/s', `${(sampleBytes / 1024).toFixed(1)} KB / 120 lines`, writeTotalMs),
    makeRow('core: read (offset=25, limit=40)', TOOL_ITERS, readSamples, 'ops/s', '40-line slice w/ hint', readTotalMs),
    makeRow('core: edit (single)', TOOL_ITERS, singleEditSamples, 'ops/s', '1 exact unique replacement', singleEditTotalMs),
    makeRow('core: edit (multi-edit x3)', TOOL_ITERS, multiEditSamples, 'ops/s', '3 atomic replacements', multiEditTotalMs)
  ];
}

/**
 * Render benchmark rows as a crisp Markdown table.
 * @param {Array<ReturnType<typeof makeRow>>} rows
 */
function printMarkdownTable(rows) {
  console.log('| Benchmark | Iters | Total (ms) | p50 (ms) | p95 (ms) | Throughput | Notes |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const row of rows) {
    console.log(
      `| ${row.name} | ${row.iterations} | ${fmt(row.totalMs, 2)} | ${fmt(row.p50Ms, 3)} | ${fmt(row.p95Ms, 3)} | ${row.throughput} | ${row.notes} |`
    );
  }
}

async function main() {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'agent-bench-'));
  try {
    console.log(`### Offline Benchmark Report (Node ${process.version}, ${process.platform}/${process.arch})\n`);

    const agentRows = await benchAgentLoop();
    const sessionRows = await benchSessionTree(tempDir);
    const toolRows = await benchCoreTools(tempDir);

    printMarkdownTable([...agentRows, ...sessionRows, ...toolRows]);
    console.log('\nTemp directory cleaned up automatically.');
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  process.stderr.write(`Fatal benchmark error: ${err?.message || err}\n`);
  process.exitCode = 1;
});
