---
name: perf-profiler
description: Profile and optimize Node.js event-loop blocking, memory leaks, SQLite queries, and browser DOM or rendering bottlenecks.
---

# Performance Profiler & Bottleneck Guide

Use this workflow when diagnosing slow responses, high CPU/memory usage, database stalls, or janky browser UI rendering.

## 1. Establish Baseline & Scope
- Identify the symptom (high p99 latency, UI frame drops, growing RSS/heap, slow SQLite queries, or unresponsive HTTP/SSE streams) and locate the hot path using `search_files` and `read`.
- Measure before optimizing: capture reproducible timings or profiles with `run_command` or `cdp_*` tools so improvements are verified against real numbers.

## 2. Profile by Subsystem

### Node.js Event-Loop Blocking
- Search for synchronous APIs on request/agent hot paths: `fs.*Sync`, `crypto.*Sync`, `zlib.*Sync`, large `JSON.parse`/`JSON.stringify`, and tight CPU-bound loops.
- Inspect regular expressions used on untrusted or large text for catastrophic backtracking (ReDoS).
- Measure event-loop lag with `perf_hooks.monitorEventLoopDelay()` or capture CPU hotspots:
  - `node --cpu-prof <entrypoint>` (inspect `.cpuprofile` self-time vs total-time)
  - Check SSE/streaming flush paths for per-chunk quadratic string concatenation or redundant serialization.
- Fix by switching to async/streaming I/O, bounding regexes, chunking heavy work across ticks/workers, or caching immutable derived data.

### Memory Leaks & Unbounded Growth
- Search for module-level `Map`, `Set`, array caches, or session registries that grow without eviction, TTL, or max-size bounds.
- Check `EventEmitter` / `AbortSignal` listeners, `setInterval` timers, open file handles, and child processes for missing cleanup on disconnect, error, or `session_start` / shutdown.
- Watch for closures retaining large buffers, ASTs, or message histories across turns.
- Inspect memory trends using `process.memoryUsage()` (`rss`, `heapUsed`, `external`, `arrayBuffers`) or `node --heap-prof` / `--inspect` heap snapshots to compare retained objects across repeated iterations.

### SQLite Query Performance
- Inspect schema definitions, indexes, and queries in `src/` (and run `EXPLAIN QUERY PLAN <sql>` via `sqlite_query` or `node` when diagnosing slow queries).
- Flag `SCAN <tableName>` on large tables where a `SEARCH ... USING INDEX` or covering index is expected.
- Check for N+1 query loops inside `for` / `map` handlers; batch with `IN (...)` or `JOIN` and wrap multi-row writes in a single transaction (`BEGIN ... COMMIT`).
- Verify `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = NORMAL`, and `PRAGMA busy_timeout` are configured, and ensure `FTS5` queries avoid leading wildcards or unbounded scans.

### Browser DOM & Rendering Bottlenecks
- Inspect client scripts and CSS in `public/` (and live pages via `cdp_*` tools if available) for:
  - **Layout thrashing**: reading layout properties (`offsetWidth`, `offsetHeight`, `scrollTop`, `getBoundingClientRect`) immediately after DOM mutations inside loops; batch reads before writes.
  - **Unbounded DOM growth**: rendering thousands of chat/log rows without pagination, windowing, or `content-visibility: auto`.
  - **High-frequency handlers**: unthrottled `scroll`, `resize`, `mousemove`, or SSE token-render updates mutating the DOM on every event instead of batching via `requestAnimationFrame`.
  - **Expensive CSS/paints**: large blurred shadows, animated layout properties (`top`/`left`/`width`) instead of GPU-composited `transform`/`opacity`.

## 3. Verify & Report
- Re-run the benchmark, `EXPLAIN QUERY PLAN`, profile, or UI trace after the fix using the same workload.
- Report:
  1. Root cause with exact file path and line range
  2. Quantified before/after metrics (latency, memory, query plan, or frame time)
  3. Any behavioral or memory/CPU trade-offs introduced by the optimization
