/**
 * Audit logger extension for the pi-style ExtensionHost.
 *
 * Subscribes to `session_start`, `before_agent_start`, `tool_call`,
 * `tool_result`, and `session_compact`. Records structured JSONL entries
 * to `logFile` (creating parent directories lazily) and/or invokes a
 * custom `logger(entry)` callback. Exposes a read-only `get_audit_stats` tool.
 */

import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

/**
 * @typedef {Object} AuditEntry
 * @property {string} timestamp
 * @property {string} event
 * @property {string} [sessionId]
 * @property {boolean} [isNew]
 * @property {string} [forkedFrom]
 * @property {number} [messageLength]
 * @property {string} [messagePreview]
 * @property {string} [toolName]
 * @property {any} [args]
 * @property {string} [cwd]
 * @property {boolean} [blocked]
 * @property {string} [reason]
 * @property {boolean} [isError]
 * @property {number | null} [durationMs]
 * @property {string} [entryId]
 * @property {number} [summaryLength]
 */

/**
 * @typedef {Object} AuditStats
 * @property {number} runs
 * @property {number} toolCalls
 * @property {number} toolErrors
 * @property {number} compactions
 * @property {number} avgToolMs
 */

/**
 * @typedef {Object} AuditLoggerOptions
 * @property {string} [logFile]
 *   Optional path to a JSONL file. Parent directories are created lazily on first write.
 * @property {(entry: AuditEntry) => any} [logger]
 *   Optional callback invoked for every recorded audit entry.
 */

/**
 * Produce a JSON-safe snapshot of an arbitrary value without throwing on circular references.
 * @param {any} value
 * @returns {any}
 */
function sanitizeForJson(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

/**
 * Create a short preview string without bloating log entries.
 * @param {any} value
 * @param {number} [maxLength=120]
 * @returns {string}
 */
function previewText(value, maxLength = 120) {
  const str = typeof value === 'string' ? value : String(value ?? '');
  return str.length > maxLength ? `${str.slice(0, maxLength)}…` : str;
}

/**
 * Round a duration in milliseconds to 2 decimal places.
 * @param {number} value
 * @returns {number}
 */
function roundMs(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Create a pi-style audit logger extension.
 *
 * @param {AuditLoggerOptions} [options]
 * @returns {(api: { registerTool: Function, on: Function, addPromptSection: Function, cwd: string }) => void}
 */
export function createAuditLoggerExtension({ logFile, logger } = {}) {
  const resolvedLogFile = typeof logFile === 'string' && logFile.trim()
    ? path.resolve(logFile)
    : null;
  const hasLoggerFn = typeof logger === 'function';

  /** @type {Map<string, number[]>} */
  const startTimesByTool = new Map();
  let dirCreated = false;
  let writeChain = Promise.resolve();

  const state = {
    runs: 0,
    toolCalls: 0,
    toolErrors: 0,
    compactions: 0,
    totalToolMs: 0,
    timedToolCount: 0
  };

  /**
   * Compute the current in-memory audit summary.
   * @returns {AuditStats}
   */
  const getStats = () => ({
    runs: state.runs,
    toolCalls: state.toolCalls,
    toolErrors: state.toolErrors,
    compactions: state.compactions,
    avgToolMs: state.timedToolCount > 0 ? roundMs(state.totalToolMs / state.timedToolCount) : 0
  });

  /**
   * Emit an entry to `logger` and/or append it as JSONL to `logFile`.
   * @param {AuditEntry} entry
   * @returns {Promise<void>}
   */
  const record = async (entry) => {
    if (hasLoggerFn) {
      await logger(entry);
    }

    if (!resolvedLogFile) return;

    const line = `${JSON.stringify(entry)}\n`;
    const task = writeChain.then(async () => {
      if (!dirCreated) {
        await mkdir(path.dirname(resolvedLogFile), { recursive: true });
        dirCreated = true;
      }
      await appendFile(resolvedLogFile, line, 'utf8');
    });

    // Keep the queue alive even if an individual write fails, while propagating to the caller.
    writeChain = task.catch(() => {});
    await task;
  };

  return function auditLoggerExtension({ registerTool, on }) {
    on('session_start', async (payload) => {
      /** @type {AuditEntry} */
      const entry = {
        timestamp: new Date().toISOString(),
        event: 'session_start',
        sessionId: payload?.sessionId,
        isNew: Boolean(payload?.isNew)
      };
      if (payload?.forkedFrom) entry.forkedFrom = payload.forkedFrom;
      await record(entry);
    });

    on('before_agent_start', async (payload) => {
      state.runs += 1;
      const rawMessage = typeof payload?.message === 'string'
        ? payload.message
        : String(payload?.message ?? '');
      await record({
        timestamp: new Date().toISOString(),
        event: 'before_agent_start',
        sessionId: payload?.sessionId,
        messageLength: rawMessage.length,
        messagePreview: previewText(rawMessage)
      });
    });

    on('tool_call', async (payload) => {
      state.toolCalls += 1;
      const toolName = String(payload?.toolName ?? 'unknown');
      const blocked = payload?.block === true || payload?.cancelled === true;

      if (!blocked) {
        const queue = startTimesByTool.get(toolName) || [];
        queue.push(performance.now());
        startTimesByTool.set(toolName, queue);
      }

      /** @type {AuditEntry} */
      const entry = {
        timestamp: new Date().toISOString(),
        event: 'tool_call',
        toolName,
        args: sanitizeForJson(payload?.args ?? {}),
        cwd: payload?.cwd
      };
      if (blocked) {
        entry.blocked = true;
        if (payload?.reason) entry.reason = String(payload.reason);
      }
      await record(entry);
    });

    on('tool_result', async (payload) => {
      const toolName = String(payload?.toolName ?? 'unknown');
      const isError = Boolean(payload?.isError ?? payload?.result?.isError);
      if (isError) state.toolErrors += 1;

      const queue = startTimesByTool.get(toolName);
      let durationMs = null;
      if (queue && queue.length > 0) {
        const startedAt = queue.shift();
        if (queue.length === 0) startTimesByTool.delete(toolName);
        if (typeof startedAt === 'number') {
          durationMs = roundMs(Math.max(0, performance.now() - startedAt));
          state.totalToolMs += durationMs;
          state.timedToolCount += 1;
        }
      }

      await record({
        timestamp: new Date().toISOString(),
        event: 'tool_result',
        toolName,
        isError,
        durationMs,
        cwd: payload?.cwd
      });
    });

    on('session_compact', async (payload) => {
      state.compactions += 1;
      /** @type {AuditEntry} */
      const entry = {
        timestamp: new Date().toISOString(),
        event: 'session_compact',
        sessionId: payload?.sessionId
      };
      if (payload?.entry?.id) entry.entryId = payload.entry.id;
      if (typeof payload?.entry?.summary === 'string') {
        entry.summaryLength = payload.entry.summary.length;
      }
      await record(entry);
    });

    registerTool({
      name: 'get_audit_stats',
      label: 'Get Audit Stats',
      description: 'Return in-memory audit counters (runs, toolCalls, toolErrors, compactions, avgToolMs).',
      promptSnippet: 'get_audit_stats: Read-only audit counters for runs, tool calls, errors, compactions, and average tool duration.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      execute: async () => {
        const stats = getStats();
        return {
          content: JSON.stringify(stats, null, 2),
          details: stats,
          isError: false
        };
      }
    });
  };
}
