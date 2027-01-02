// Layer 3 Runtime Module: Dual-Model Chat Arena Engine.
// Runs two independent read-only Agents side-by-side (including blind mode),
// multiplexes SSE slot events, computes Elo ratings with SQLite persistence
// (and in-memory fallback), and atomically commits the winning turn to session history.
import { randomUUID } from 'node:crypto';
import { Agent } from '../core/agent.js';
import { defaultConvertToLlm, sanitizeToolPairs } from '../core/context.js';
import { isAbortError, redactSecrets } from './redaction-trace.js';

const MAX_PROMPT_LENGTH = 24_000;
const MAX_TOOL_ROUNDS = 6;
const MAX_RUN_HISTORY = 30;
const MAX_RECENT_VOTES = 50;
const PROMPT_PREVIEW_LENGTH = 160;
const ELO_K = 24;
const INITIAL_ELO = 1500;
const BOTH_BAD_PENALTY = -4;
const VALID_WINNERS = new Set(['A', 'B', 'tie', 'both_bad']);

const ARENA_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS arena_votes (
  id TEXT PRIMARY KEY,
  arena_id TEXT NOT NULL,
  prompt_preview TEXT NOT NULL,
  model_a TEXT NOT NULL,
  model_b TEXT NOT NULL,
  winner TEXT NOT NULL,
  blind_mode INTEGER NOT NULL DEFAULT 0,
  ttft_a INTEGER,
  ttft_b INTEGER,
  duration_a INTEGER,
  duration_b INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_arena_votes_created_at
  ON arena_votes (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_arena_votes_arena_id
  ON arena_votes (arena_id);

CREATE TABLE IF NOT EXISTS arena_ratings (
  model TEXT PRIMARY KEY,
  elo REAL NOT NULL DEFAULT 1500,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  ties INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
`;

/**
 * Create an HTTP-friendly Error with `statusCode` and `code`.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} code
 * @returns {Error & { statusCode: number, code: string }}
 */
function createArenaError(message, statusCode, code) {
  const err = /** @type {Error & { statusCode: number, code: string }} */ (new Error(message));
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Deep-clone plain JSON-serializable structures safely.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneValue(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

/**
 * Round Elo value cleanly to 2 decimal places.
 * @param {number} value
 * @returns {number}
 */
function roundElo(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Compute expected Elo score for player A against player B.
 * @param {number} rA
 * @param {number} rB
 * @returns {number}
 */
function expectedEloScore(rA, rB) {
  return 1 / (1 + 10 ** ((rB - rA) / 400));
}

/**
 * Extract plain text from an assistant message `content` field.
 * @param {any} content
 * @returns {string}
 */
function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
      return '';
    })
    .join('');
}

/**
 * Build a concise prompt preview for vote persistence.
 * @param {string} prompt
 * @returns {string}
 */
function buildPromptPreview(prompt) {
  const normalized = String(prompt ?? '').replace(/\s+/g, ' ').trim();
  if (normalized.length <= PROMPT_PREVIEW_LENGTH) return normalized;
  return `${normalized.slice(0, PROMPT_PREVIEW_LENGTH - 1)}…`;
}

/**
 * Normalize a resolved model client return value into `{ client, modelName }`.
 * @param {any} resolved
 * @param {Record<string, any>} slotConfig
 * @returns {{ client: { stream: Function, model?: string }, modelName: string }}
 */
function normalizeResolvedClient(resolved, slotConfig = {}) {
  const baseClient = resolved && typeof resolved.stream === 'function'
    ? resolved
    : (resolved?.client && typeof resolved.client.stream === 'function' ? resolved.client : null);

  const fallbackName =
    (typeof slotConfig?.model === 'string' && slotConfig.model.trim()) ||
    (typeof slotConfig?.profileId === 'string' && slotConfig.profileId.trim()) ||
    'unknown';

  const rawModelName =
    (typeof resolved?.modelName === 'string' && resolved.modelName.trim()) ||
    (typeof resolved?.model === 'string' && resolved.model.trim()) ||
    (typeof resolved?.name === 'string' && resolved.name.trim()) ||
    (typeof baseClient?.model === 'string' && baseClient.model.trim()) ||
    (typeof baseClient?.name === 'string' && baseClient.name.trim()) ||
    fallbackName;

  if (!baseClient) {
    throw createArenaError(
      `Model client unavailable for "${rawModelName}".`,
      503,
      'MODEL_UNAVAILABLE'
    );
  }

  const rawThinking = slotConfig?.thinkingLevel;
  const thinkingLevel = typeof rawThinking === 'string' && rawThinking.trim()
    ? rawThinking.trim().toLowerCase()
    : undefined;

  const client = thinkingLevel !== undefined
    ? {
        model: rawModelName,
        stream: (opts = {}) => baseClient.stream({
          ...opts,
          reasoningEffort: opts?.reasoningEffort ?? thinkingLevel
        })
      }
    : baseClient;

  return { client, modelName: rawModelName };
}

/**
 * Build a rating summary object with derived `matches` and `winRate`.
 * @param {{ model: string, elo: number, wins: number, losses: number, ties: number, updated_at?: string, updatedAt?: string }} row
 */
function formatRatingEntry(row) {
  const wins = Number(row.wins) || 0;
  const losses = Number(row.losses) || 0;
  const ties = Number(row.ties) || 0;
  const matches = wins + losses + ties;
  return {
    model: row.model,
    elo: roundElo(Number(row.elo) || INITIAL_ELO),
    wins,
    losses,
    ties,
    matches,
    winRate: matches > 0 ? Number((wins / matches).toFixed(4)) : 0,
    updatedAt: row.updated_at ?? row.updatedAt ?? null
  };
}

/**
 * Extract only the assistant + toolResult turn messages produced after the initial prompt,
 * ensuring every toolCall / toolResult pair is intact.
 * @param {Array<any>} rawNewMessages
 * @returns {Array<any>}
 */
function extractCleanAssistantMessages(rawNewMessages) {
  if (!Array.isArray(rawNewMessages) || rawNewMessages.length === 0) return [];
  const startIdx = rawNewMessages[0]?.role === 'user' ? 1 : 0;
  const tail = rawNewMessages
    .slice(startIdx)
    .filter((msg) => msg && typeof msg === 'object' && (msg.role === 'assistant' || msg.role === 'toolResult'));
  return sanitizeToolPairs(cloneValue(tail));
}

/**
 * Create a Dual-Model Chat Arena Manager.
 *
 * @param {Object} [options]
 * @param {{ db?: any } | null} [options.dbHandle]
 * @param {(sessionId: string) => Promise<Array<any>> | Array<any>} [options.getSessionMessages]
 * @param {(slot: { profileId?: string, model?: string, thinkingLevel?: string }) => Promise<any> | any} [options.resolveModelClient]
 * @param {(ctx?: { sessionId?: string }) => Promise<Array<import('../ai/types.js').ToolDefinition>> | Array<import('../ai/types.js').ToolDefinition>} [options.getReadOnlyTools]
 * @param {(ctx?: { sessionId?: string }) => Promise<string> | string} [options.getSystemPrompt]
 * @param {(sessionId: string, messages: Array<any>) => Promise<any> | any} [options.commitWinnerToSession]
 */
export function createChatArenaManager({
  dbHandle = null,
  getSessionMessages,
  resolveModelClient,
  getReadOnlyTools,
  getSystemPrompt,
  commitWinnerToSession
} = {}) {
  /** @type {Map<string, any>} */
  const runs = new Map();
  /** @type {Map<string, AbortController>} */
  const activeArenas = new Map();
  /** @type {Map<string, { model: string, elo: number, wins: number, losses: number, ties: number, updatedAt: string }>} */
  const memoryRatings = new Map();
  /** @type {Array<Record<string, any>>} */
  const memoryVotes = [];

  /**
   * Return the active SQLite database instance if available and open.
   * @returns {any | null}
   */
  const getDb = () => {
    const db = dbHandle?.db;
    if (!db) return null;
    if (typeof db.isOpen === 'boolean' && !db.isOpen) return null;
    return db;
  };

  const initialDb = getDb();
  if (initialDb) {
    initialDb.exec(ARENA_SCHEMA_SQL);
  }

  /**
   * Ensure `runs` stays bounded to at most `MAX_RUN_HISTORY` entries.
   */
  const pruneRunsIfNeeded = () => {
    while (runs.size > MAX_RUN_HISTORY) {
      let evictKey = null;
      for (const [id, record] of runs.entries()) {
        if (record.status !== 'running') {
          evictKey = id;
          break;
        }
      }
      if (evictKey === null) {
        evictKey = runs.keys().next().value;
      }
      if (evictKey === undefined || evictKey === null) break;
      runs.delete(evictKey);
    }
  };

  /**
   * Build a public summary snapshot of a run, masking model names when blind and unvoted.
   * @param {any} run
   */
  const serializeRunSummary = (run) => {
    const revealModels = !run.blindMode || Boolean(run.voted);
    const labelA = revealModels ? run.modelA : '模型 A';
    const labelB = revealModels ? run.modelB : '模型 B';

    const formatSlotSummary = (slotData, label, modelName) => ({
      label,
      model: revealModels ? modelName : null,
      ok: Boolean(slotData?.ok),
      aborted: Boolean(slotData?.aborted),
      contentLength: typeof slotData?.content === 'string' ? slotData.content.length : 0,
      thinkingLength: typeof slotData?.thinking === 'string' ? slotData.thinking.length : 0,
      toolCount: Array.isArray(slotData?.toolCalls) ? slotData.toolCalls.length : 0,
      metrics: slotData?.metrics ? { ...slotData.metrics } : null,
      error: slotData?.error ?? null
    });

    return {
      arenaId: run.arenaId,
      sessionId: run.sessionId ?? null,
      promptPreview: run.promptPreview,
      blindMode: Boolean(run.blindMode),
      status: run.status,
      aborted: Boolean(run.aborted),
      voted: Boolean(run.voted),
      winner: run.winner ?? null,
      modelA: revealModels ? run.modelA : null,
      modelB: revealModels ? run.modelB : null,
      slotA: formatSlotSummary(run.slotA, labelA, run.modelA),
      slotB: formatSlotSummary(run.slotB, labelB, run.modelB),
      createdAt: run.createdAt,
      finishedAt: run.finishedAt ?? null,
      votedAt: run.votedAt ?? null
    };
  };

  /**
   * Execute a single arena slot using an isolated Agent restricted to read-only tools.
   * @param {Object} params
   * @param {string} params.arenaId
   * @param {'A' | 'B'} params.slotKey
   * @param {{ client: any, modelName: string, error: string | null }} params.resolved
   * @param {string} params.systemPrompt
   * @param {Array<any>} params.readOnlyTools
   * @param {Array<any>} params.baseHistory
   * @param {any} params.userMessage
   * @param {AbortSignal} params.signal
   * @param {() => number} params.nextSeq
   * @param {(ev: Record<string, any>) => void} params.emit
   */
  const executeSlot = async ({
    arenaId,
    slotKey,
    resolved,
    systemPrompt,
    readOnlyTools,
    baseHistory,
    userMessage,
    signal,
    nextSeq,
    emit
  }) => {
    const slotStartAt = performance.now();
    let firstTokenAt = null;
    let contentText = '';
    let thinkingText = '';
    /** @type {Array<{ id: string, name: string, arguments: any, isError?: boolean }>} */
    const toolCalls = [];
    /** @type {Map<string, number>} */
    const toolCallIndexById = new Map();
    let errorEmitted = false;
    let slotError = null;
    let lastAssistantMessage = null;
    let lastMetrics = null;
    let agentEndedAborted = false;

    const emitSlotEvent = (event) => {
      emit({
        type: 'slot_event',
        arenaId,
        slot: slotKey,
        seq: nextSeq(),
        event
      });
    };

    if (resolved.error || !resolved.client) {
      const errMsg = redactSecrets(resolved.error || 'Model client unavailable');
      emitSlotEvent({ type: 'error', message: errMsg });
      const metrics = {
        ttftMs: null,
        durationMs: Math.max(0, Math.round(performance.now() - slotStartAt)),
        tps: null,
        totalTokens: null,
        promptTokens: null,
        completionTokens: null
      };
      emit({
        type: 'slot_done',
        arenaId,
        slot: slotKey,
        ok: false,
        content: '',
        thinking: '',
        toolCalls: [],
        metrics,
        error: errMsg
      });
      return {
        ok: false,
        aborted: false,
        content: '',
        thinking: '',
        toolCalls: [],
        metrics,
        error: errMsg,
        newMessages: []
      };
    }

    const agent = new Agent({
      systemPrompt,
      model: resolved.client,
      tools: [...readOnlyTools],
      messages: cloneValue(baseHistory),
      maxToolRounds: MAX_TOOL_ROUNDS,
      convertToLlm: defaultConvertToLlm
    });

    const unsubscribe = agent.subscribe((ev) => {
      if (!ev || typeof ev !== 'object') return;

      if (ev.type === 'message_update' && ev.assistantMessageEvent) {
        const inner = ev.assistantMessageEvent;
        if (inner.type === 'text_delta' && typeof inner.delta === 'string' && inner.delta.length > 0) {
          if (firstTokenAt === null) firstTokenAt = performance.now();
          contentText += inner.delta;
          emitSlotEvent({ type: 'text_delta', delta: inner.delta });
        } else if (inner.type === 'thinking_delta' && typeof inner.delta === 'string' && inner.delta.length > 0) {
          if (firstTokenAt === null) firstTokenAt = performance.now();
          thinkingText += inner.delta;
          emitSlotEvent({ type: 'thinking_delta', delta: inner.delta });
        } else if (inner.type === 'stream_retry' && inner.resetThinking) {
          thinkingText = '';
        }
        return;
      }

      if (ev.type === 'tool_execution_start') {
        const id = String(ev.toolCallId ?? '');
        const entry = {
          id,
          name: String(ev.toolName ?? ''),
          arguments: cloneValue(ev.args ?? {})
        };
        if (id) toolCallIndexById.set(id, toolCalls.length);
        toolCalls.push(entry);
        emitSlotEvent({
          type: 'tool_execution_start',
          toolCallId: entry.id,
          toolName: entry.name,
          args: entry.arguments
        });
        return;
      }

      if (ev.type === 'tool_execution_end') {
        const id = String(ev.toolCallId ?? '');
        const isError = Boolean(ev.isError);
        const idx = id ? toolCallIndexById.get(id) : undefined;
        if (idx !== undefined && toolCalls[idx]) {
          toolCalls[idx].isError = isError;
        }
        emitSlotEvent({
          type: 'tool_execution_end',
          toolCallId: id,
          toolName: String(ev.toolName ?? ''),
          isError,
          result: ev.result,
          details: ev.details
        });
        return;
      }

      if (ev.type === 'message_end' && ev.role === 'assistant' && ev.message) {
        lastAssistantMessage = ev.message;
        const msgText = contentToText(ev.message.content);
        if (msgText) contentText = msgText;
        if (typeof ev.message.thinking === 'string' && ev.message.thinking) {
          thinkingText = ev.message.thinking;
        }
        if (ev.message.stopReason === 'error' && ev.message.errorMessage && !errorEmitted) {
          errorEmitted = true;
          slotError = redactSecrets(ev.message.errorMessage);
          emitSlotEvent({ type: 'error', message: slotError });
        }
        return;
      }

      if (ev.type === 'agent_end') {
        lastMetrics = ev.metrics ?? null;
        agentEndedAborted = Boolean(ev.aborted);
      }
    });

    let newMessages = [];
    let ok = false;
    let aborted = false;

    try {
      const result = await agent.prompt(cloneValue(userMessage), { signal });
      aborted = Boolean(result?.aborted || agentEndedAborted || signal.aborted);
      const finalAssistant = result?.lastAssistantMessage || lastAssistantMessage;

      if (finalAssistant) {
        const finalText = contentToText(finalAssistant.content);
        if (finalText) contentText = finalText;
        if (typeof finalAssistant.thinking === 'string' && finalAssistant.thinking) {
          thinkingText = finalAssistant.thinking;
        }
        if (finalAssistant.stopReason === 'error') {
          slotError = redactSecrets(finalAssistant.errorMessage || slotError || 'Model execution failed');
          if (!errorEmitted) {
            errorEmitted = true;
            emitSlotEvent({ type: 'error', message: slotError });
          }
        }
      }

      if (aborted && !slotError) {
        slotError = 'Aborted';
      }

      ok = !aborted && !slotError;
      lastMetrics = result?.metrics ?? lastMetrics;
      newMessages = extractCleanAssistantMessages(result?.newMessages || []);
    } catch (error) {
      aborted = Boolean(isAbortError(error) || signal.aborted);
      const cleanMessage = redactSecrets(
        aborted ? 'Aborted' : (error instanceof Error ? error.message : String(error))
      );
      slotError = cleanMessage;
      if (!aborted && !errorEmitted) {
        errorEmitted = true;
        emitSlotEvent({ type: 'error', message: cleanMessage });
      }
      ok = false;
      const tailMessages = Array.isArray(agent.state?.messages)
        ? agent.state.messages.slice(baseHistory.length)
        : [];
      newMessages = extractCleanAssistantMessages(tailMessages);
    } finally {
      try {
        unsubscribe();
      } catch {
        // Ignore unsubscribe failures.
      }
    }

    const fallbackDurationMs = Math.max(0, Math.round(performance.now() - slotStartAt));
    const fallbackTtftMs = firstTokenAt !== null ? Math.max(0, Math.round(firstTokenAt - slotStartAt)) : null;
    const usage = lastAssistantMessage?.usage ?? null;
    const promptTokens = lastMetrics?.promptTokens ?? usage?.promptTokens ?? null;
    const completionTokens = lastMetrics?.completionTokens ?? usage?.completionTokens ?? null;
    const totalTokens = lastMetrics?.totalTokens ?? usage?.totalTokens ?? null;
    const durationMs = typeof lastMetrics?.durationMs === 'number' ? lastMetrics.durationMs : fallbackDurationMs;
    const ttftMs = typeof lastMetrics?.ttftMs === 'number' ? lastMetrics.ttftMs : fallbackTtftMs;
    const tps = typeof lastMetrics?.tps === 'number' ? lastMetrics.tps : null;

    const metrics = {
      ttftMs,
      durationMs,
      tps,
      totalTokens,
      promptTokens,
      completionTokens
    };

    emit({
      type: 'slot_done',
      arenaId,
      slot: slotKey,
      ok,
      content: contentText,
      thinking: thinkingText,
      toolCalls,
      metrics,
      error: ok ? null : (slotError || 'Execution failed')
    });

    return {
      ok,
      aborted,
      content: contentText,
      thinking: thinkingText,
      toolCalls,
      metrics,
      error: ok ? null : (slotError || 'Execution failed'),
      newMessages
    };
  };

  /**
   * Stream a dual-model arena comparison concurrently and multiplex events via `onEvent`.
   *
   * @param {Object} params
   * @param {string} [params.sessionId]
   * @param {string} params.prompt
   * @param {{ profileId?: string, model?: string, thinkingLevel?: string }} [params.slotA]
   * @param {{ profileId?: string, model?: string, thinkingLevel?: string }} [params.slotB]
   * @param {boolean} [params.blindMode]
   * @param {AbortSignal} [params.signal]
   * @param {(event: Record<string, any>) => void} [params.onEvent]
   */
  const streamArena = async ({
    sessionId,
    prompt,
    slotA = {},
    slotB = {},
    blindMode = false,
    signal,
    onEvent
  } = {}) => {
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw createArenaError('prompt must be a non-empty string.', 400, 'INVALID_PROMPT');
    }
    if (prompt.length > MAX_PROMPT_LENGTH) {
      throw createArenaError(
        `prompt exceeds maximum length of ${MAX_PROMPT_LENGTH} characters.`,
        400,
        'PROMPT_TOO_LONG'
      );
    }

    const emit = typeof onEvent === 'function' ? onEvent : () => {};
    const arenaId = `arena_${randomUUID().slice(0, 10)}`;
    const isBlind = Boolean(blindMode);
    const createdAt = new Date().toISOString();

    const rawHistory = (typeof getSessionMessages === 'function'
      ? await getSessionMessages(sessionId)
      : []) || [];
    const baseHistory = Array.isArray(rawHistory) ? cloneValue(rawHistory) : [];

    const userMessage = {
      role: 'user',
      content: prompt,
      timestamp: Date.now()
    };

    const rawTools = (typeof getReadOnlyTools === 'function'
      ? await getReadOnlyTools({ sessionId })
      : []) || [];
    const readOnlyTools = Array.isArray(rawTools) ? rawTools : [];

    const systemPrompt = typeof getSystemPrompt === 'function'
      ? String((await getSystemPrompt({ sessionId })) ?? '')
      : '';

    const resolveSlot = async (slotCfg, defaultLabel) => {
      try {
        if (typeof resolveModelClient !== 'function') {
          throw createArenaError('resolveModelClient is not configured.', 503, 'MODEL_UNAVAILABLE');
        }
        const rawResolved = await resolveModelClient(slotCfg || {});
        const { client, modelName } = normalizeResolvedClient(rawResolved, slotCfg || {});
        return { client, modelName, error: null };
      } catch (err) {
        const fallbackName =
          (typeof slotCfg?.model === 'string' && slotCfg.model.trim()) ||
          (typeof slotCfg?.profileId === 'string' && slotCfg.profileId.trim()) ||
          defaultLabel;
        return {
          client: null,
          modelName: fallbackName,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    };

    const [resolvedA, resolvedB] = await Promise.all([
      resolveSlot(slotA, 'Model A'),
      resolveSlot(slotB, 'Model B')
    ]);

    const modelNameA = resolvedA.modelName;
    const modelNameB = resolvedB.modelName;

    const arenaController = new AbortController();
    const onExternalAbort = () => {
      arenaController.abort(signal?.reason || new DOMException('Arena aborted', 'AbortError'));
    };
    if (signal) {
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    activeArenas.set(arenaId, arenaController);

    const runRecord = {
      arenaId,
      sessionId: sessionId ?? null,
      promptPreview: buildPromptPreview(prompt),
      blindMode: isBlind,
      modelA: modelNameA,
      modelB: modelNameB,
      userMessage,
      status: 'running',
      aborted: false,
      voted: false,
      winner: null,
      slotA: null,
      slotB: null,
      createdAt,
      finishedAt: null,
      votedAt: null
    };

    runs.set(arenaId, runRecord);
    pruneRunsIfNeeded();

    let seq = 0;
    const nextSeq = () => {
      seq += 1;
      return seq;
    };

    emit({
      type: 'arena_start',
      arenaId,
      blindMode: isBlind,
      slotA: {
        label: isBlind ? '模型 A' : modelNameA,
        model: isBlind ? null : modelNameA
      },
      slotB: {
        label: isBlind ? '模型 B' : modelNameB,
        model: isBlind ? null : modelNameB
      }
    });

    try {
      const [outcomeA, outcomeB] = await Promise.allSettled([
        executeSlot({
          arenaId,
          slotKey: 'A',
          resolved: resolvedA,
          systemPrompt,
          readOnlyTools,
          baseHistory,
          userMessage,
          signal: arenaController.signal,
          nextSeq,
          emit
        }),
        executeSlot({
          arenaId,
          slotKey: 'B',
          resolved: resolvedB,
          systemPrompt,
          readOnlyTools,
          baseHistory,
          userMessage,
          signal: arenaController.signal,
          nextSeq,
          emit
        })
      ]);

      const unwrapOutcome = (outcome) => {
        if (outcome.status === 'fulfilled') return outcome.value;
        const msg = redactSecrets(outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason));
        return {
          ok: false,
          aborted: arenaController.signal.aborted,
          content: '',
          thinking: '',
          toolCalls: [],
          metrics: {
            ttftMs: null,
            durationMs: 0,
            tps: null,
            totalTokens: null,
            promptTokens: null,
            completionTokens: null
          },
          error: msg,
          newMessages: []
        };
      };

      runRecord.slotA = unwrapOutcome(outcomeA);
      runRecord.slotB = unwrapOutcome(outcomeB);
      runRecord.aborted = Boolean(arenaController.signal.aborted || (runRecord.slotA.aborted && runRecord.slotB.aborted));
      runRecord.status = runRecord.aborted
        ? 'aborted'
        : (runRecord.slotA.ok || runRecord.slotB.ok ? 'completed' : 'failed');
      runRecord.finishedAt = new Date().toISOString();

      const summary = serializeRunSummary(runRecord);
      emit({
        type: 'arena_done',
        arenaId,
        summary
      });
      return summary;
    } finally {
      activeArenas.delete(arenaId);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  };

  /**
   * Abort an active arena comparison run.
   *
   * @param {string} arenaId
   * @returns {{ ok: boolean, arenaId: string }}
   */
  const abortArena = (arenaId) => {
    const controller = typeof arenaId === 'string' ? activeArenas.get(arenaId) : null;
    if (!controller) {
      return { ok: false, arenaId: String(arenaId ?? '') };
    }
    if (!controller.signal.aborted) {
      controller.abort(new DOMException('Arena aborted', 'AbortError'));
    }
    return { ok: true, arenaId };
  };

  /**
   * Read an existing rating row from SQLite or memory fallback.
   * @param {any | null} db
   * @param {string} model
   * @param {string} nowIso
   */
  const readRating = (db, model, nowIso) => {
    if (db) {
      const row = db
        .prepare('SELECT model, elo, wins, losses, ties, updated_at FROM arena_ratings WHERE model = ?')
        .get(model);
      if (row) {
        return {
          model: row.model,
          elo: Number(row.elo),
          wins: Number(row.wins) || 0,
          losses: Number(row.losses) || 0,
          ties: Number(row.ties) || 0,
          updatedAt: row.updated_at
        };
      }
    } else {
      const existing = memoryRatings.get(model);
      if (existing) return { ...existing };
    }
    return {
      model,
      elo: INITIAL_ELO,
      wins: 0,
      losses: 0,
      ties: 0,
      updatedAt: nowIso
    };
  };

  /**
   * Record a user vote, update Elo ratings, and optionally commit the winning turn to the session.
   *
   * @param {string} arenaId
   * @param {{ winner: 'A' | 'B' | 'tie' | 'both_bad', commit?: boolean }} [options]
   */
  const pickWinner = async (arenaId, { winner, commit = true } = {}) => {
    if (typeof winner !== 'string' || !VALID_WINNERS.has(winner)) {
      throw createArenaError(
        'winner must be one of "A", "B", "tie", or "both_bad".',
        400,
        'INVALID_WINNER'
      );
    }
    if (typeof arenaId !== 'string' || !arenaId.trim()) {
      throw createArenaError('Invalid arenaId.', 400, 'INVALID_ARENA_ID');
    }

    const db = getDb();
    if (db) {
      const existingVote = db
        .prepare('SELECT id FROM arena_votes WHERE arena_id = ? LIMIT 1')
        .get(arenaId);
      if (existingVote) {
        throw createArenaError(`Arena "${arenaId}" has already been voted on.`, 409, 'ALREADY_VOTED');
      }
    }

    const run = runs.get(arenaId);
    if (!run) {
      throw createArenaError(`Arena "${arenaId}" not found.`, 404, 'ARENA_NOT_FOUND');
    }
    if (run.voted) {
      throw createArenaError(`Arena "${arenaId}" has already been voted on.`, 409, 'ALREADY_VOTED');
    }
    if (run.status === 'running') {
      throw createArenaError(`Arena "${arenaId}" is still running.`, 409, 'ARENA_RUNNING');
    }

    const nowIso = new Date().toISOString();
    const voteId = `vote_${randomUUID().slice(0, 12)}`;
    const modelA = run.modelA;
    const modelB = run.modelB;

    const currentA = readRating(db, modelA, nowIso);
    const currentB = modelB === modelA ? currentA : readRating(db, modelB, nowIso);

    const expA = expectedEloScore(currentA.elo, currentB.elo);
    const expB = 1 - expA;

    let scoreA = 0.5;
    let scoreB = 0.5;
    let winA = 0;
    let lossA = 0;
    let tieA = 0;
    let winB = 0;
    let lossB = 0;
    let tieB = 0;
    let penalty = 0;

    if (winner === 'A') {
      scoreA = 1;
      scoreB = 0;
      winA = 1;
      lossB = 1;
    } else if (winner === 'B') {
      scoreA = 0;
      scoreB = 1;
      lossA = 1;
      winB = 1;
    } else if (winner === 'tie') {
      tieA = 1;
      tieB = 1;
    } else if (winner === 'both_bad') {
      tieA = 1;
      tieB = 1;
      penalty = BOTH_BAD_PENALTY;
    }

    let nextA;
    let nextB;

    if (modelA === modelB) {
      const merged = {
        model: modelA,
        elo: roundElo(currentA.elo + penalty),
        wins: currentA.wins + winA + winB,
        losses: currentA.losses + lossA + lossB,
        ties: currentA.ties + tieA + tieB,
        updatedAt: nowIso
      };
      nextA = merged;
      nextB = merged;
    } else {
      nextA = {
        model: modelA,
        elo: roundElo(currentA.elo + ELO_K * (scoreA - expA) + penalty),
        wins: currentA.wins + winA,
        losses: currentA.losses + lossA,
        ties: currentA.ties + tieA,
        updatedAt: nowIso
      };
      nextB = {
        model: modelB,
        elo: roundElo(currentB.elo + ELO_K * (scoreB - expB) + penalty),
        wins: currentB.wins + winB,
        losses: currentB.losses + lossB,
        ties: currentB.ties + tieB,
        updatedAt: nowIso
      };
    }

    const ttftA = typeof run.slotA?.metrics?.ttftMs === 'number' ? Math.round(run.slotA.metrics.ttftMs) : null;
    const ttftB = typeof run.slotB?.metrics?.ttftMs === 'number' ? Math.round(run.slotB.metrics.ttftMs) : null;
    const durationA = typeof run.slotA?.metrics?.durationMs === 'number' ? Math.round(run.slotA.metrics.durationMs) : null;
    const durationB = typeof run.slotB?.metrics?.durationMs === 'number' ? Math.round(run.slotB.metrics.durationMs) : null;

    if (db) {
      const upsertRating = db.prepare(`
        INSERT INTO arena_ratings (model, elo, wins, losses, ties, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(model) DO UPDATE SET
          elo = excluded.elo,
          wins = excluded.wins,
          losses = excluded.losses,
          ties = excluded.ties,
          updated_at = excluded.updated_at
      `);
      const insertVote = db.prepare(`
        INSERT INTO arena_votes (
          id, arena_id, prompt_preview, model_a, model_b, winner, blind_mode,
          ttft_a, ttft_b, duration_a, duration_b, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      db.exec('BEGIN IMMEDIATE;');
      try {
        upsertRating.run(nextA.model, nextA.elo, nextA.wins, nextA.losses, nextA.ties, nextA.updatedAt);
        if (modelB !== modelA) {
          upsertRating.run(nextB.model, nextB.elo, nextB.wins, nextB.losses, nextB.ties, nextB.updatedAt);
        }
        insertVote.run(
          voteId,
          arenaId,
          run.promptPreview,
          modelA,
          modelB,
          winner,
          run.blindMode ? 1 : 0,
          ttftA,
          ttftB,
          durationA,
          durationB,
          nowIso
        );
        db.exec('COMMIT;');
      } catch (err) {
        try {
          db.exec('ROLLBACK;');
        } catch {
          // Ignore rollback error.
        }
        throw err;
      }
    } else {
      memoryRatings.set(nextA.model, nextA);
      if (modelB !== modelA) {
        memoryRatings.set(nextB.model, nextB);
      }
      memoryVotes.unshift({
        id: voteId,
        arenaId,
        promptPreview: run.promptPreview,
        modelA,
        modelB,
        winner,
        blindMode: Boolean(run.blindMode),
        ttftA,
        ttftB,
        durationA,
        durationB,
        createdAt: nowIso
      });
    }

    run.voted = true;
    run.winner = winner;
    run.votedAt = nowIso;

    let committed = false;
    if (commit && (winner === 'A' || winner === 'B') && typeof commitWinnerToSession === 'function') {
      const winningSlot = winner === 'A' ? run.slotA : run.slotB;
      const pairedResponses = sanitizeToolPairs(cloneValue(winningSlot?.newMessages || []));
      if (pairedResponses.length > 0) {
        const messagesToCommit = [cloneValue(run.userMessage), ...pairedResponses];
        await commitWinnerToSession(run.sessionId, messagesToCommit);
        committed = true;
      }
    }

    const formattedA = formatRatingEntry(nextA);
    const formattedB = formatRatingEntry(nextB);

    return {
      ok: true,
      arenaId,
      voteId,
      winner,
      modelA,
      modelB,
      ratings: {
        [modelA]: formattedA,
        [modelB]: formattedB
      },
      modelARating: formattedA,
      modelBRating: formattedB,
      committed
    };
  };

  /**
   * Return the Elo leaderboard sorted by rating descending along with recent votes.
   *
   * @returns {{ ratings: Array<{ model: string, elo: number, wins: number, losses: number, ties: number, matches: number, winRate: number, updatedAt: string | null }>, recentVotes: Array<Record<string, any>> }}
   */
  const getLeaderboard = () => {
    const db = getDb();
    if (db) {
      const ratingRows = db
        .prepare('SELECT model, elo, wins, losses, ties, updated_at FROM arena_ratings ORDER BY elo DESC, wins DESC, model ASC')
        .all();
      const voteRows = db
        .prepare(`
          SELECT id, arena_id, prompt_preview, model_a, model_b, winner, blind_mode,
                 ttft_a, ttft_b, duration_a, duration_b, created_at
          FROM arena_votes
          ORDER BY created_at DESC
          LIMIT ?
        `)
        .all(MAX_RECENT_VOTES);

      return {
        ratings: ratingRows.map(formatRatingEntry),
        recentVotes: voteRows.map((row) => ({
          id: row.id,
          arenaId: row.arena_id,
          promptPreview: row.prompt_preview,
          modelA: row.model_a,
          modelB: row.model_b,
          winner: row.winner,
          blindMode: Boolean(row.blind_mode),
          ttftA: row.ttft_a ?? null,
          ttftB: row.ttft_b ?? null,
          durationA: row.duration_a ?? null,
          durationB: row.duration_b ?? null,
          createdAt: row.created_at
        }))
      };
    }

    const ratings = [...memoryRatings.values()]
      .map(formatRatingEntry)
      .sort((a, b) => (b.elo - a.elo) || (b.wins - a.wins) || a.model.localeCompare(b.model));

    return {
      ratings,
      recentVotes: memoryVotes.slice(0, MAX_RECENT_VOTES).map((v) => ({ ...v }))
    };
  };

  /**
   * List recent in-memory arena runs (newest first), masking model names if blind and unvoted.
   *
   * @returns {Array<Record<string, any>>}
   */
  const listRuns = () => {
    return [...runs.values()]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((run) => serializeRunSummary(run));
  };

  return {
    streamArena,
    abortArena,
    pickWinner,
    getLeaderboard,
    listRuns
  };
}
