/**
 * Turn timer extension for Q's ExtensionHost.
 *
 * Tracks execution latency per `tool_call` / `tool_result` pair using
 * `performance.now()`, logs a concise `console.warn` when a single tool call
 * exceeds 2000ms, and clears pending state on `session_start`.
 */

import { performance } from 'node:perf_hooks';

const SLOW_TOOL_THRESHOLD_MS = 2000;

/**
 * Q ExtensionHost entry point for tracking tool execution latency.
 * Never blocks or mutates `tool_call` or `tool_result` payloads.
 *
 * @param {{ on: (eventName: string, handler: (payload: any) => any) => () => void }} api
 */
export default function turnTimerExtension({ on }) {
  /** @type {Map<string, number[]>} */
  const pendingStartsByTool = new Map();

  on('session_start', () => {
    pendingStartsByTool.clear();
  });

  on('tool_call', (payload) => {
    if (payload?.block === true || payload?.cancelled === true) {
      return;
    }

    const toolName = String(payload?.toolName ?? 'unknown');
    let queue = pendingStartsByTool.get(toolName);
    if (!queue) {
      queue = [];
      pendingStartsByTool.set(toolName, queue);
    }
    queue.push(performance.now());
  });

  on('tool_result', (payload) => {
    const toolName = String(payload?.toolName ?? 'unknown');
    const queue = pendingStartsByTool.get(toolName);
    if (!queue || queue.length === 0) {
      return;
    }

    const startedAt = queue.shift();
    if (queue.length === 0) {
      pendingStartsByTool.delete(toolName);
    }

    if (typeof startedAt !== 'number') {
      return;
    }

    const durationMs = Math.max(0, performance.now() - startedAt);
    if (durationMs > SLOW_TOOL_THRESHOLD_MS) {
      console.warn(`[turn-timer] Slow tool "${toolName}" took ${Math.round(durationMs)}ms (> ${SLOW_TOOL_THRESHOLD_MS}ms)`);
    }
  });
}
