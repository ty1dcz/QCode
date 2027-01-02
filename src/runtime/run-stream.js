// Layer 3 helper: extracted streaming turn execution (`executeRunStream`) for AgentRuntime.
import { createHash } from 'node:crypto';
import { createUserMessage } from '../ai/types.js';
import { ModelClient } from '../ai/model-client.js';
import { createCompactingTransform, defaultConvertToLlm } from '../core/context.js';
import { Agent } from '../core/agent.js';
import { formatEnvironmentContext } from './prompt-loader.js';
import { hydrateAttachmentsForLlm, stripInlineDataForStorage } from './uploads.js';
import { READ_ONLY_TOOLS } from './permissions.js';
import { buildExtractiveSummary, estimatePromptTokens, shouldAutoCompact, summarizeWithLlm } from './compactor.js';
import {
  isRetryableModelError,
  formatRuntimeErrorMessage,
  isAbortError,
  redactSecrets
} from './redaction-trace.js';
import {
  resolveCompactMaxTokens,
  computeCacheRate,
  shouldPersistMessage,
  computeCompactionSlice
} from './context-metrics.js';
import { sanitizeToolResultDetails } from './tool-guards.js';
import {
  normalizeOptionalSessionMode,
  urlOriginKey,
  isLoopbackUrl
} from './runtime-settings.js';

const ENV_CONTEXT_BLOCK_RE = /<environment_context>[\s\S]*?<\/environment_context>/;

/**
 * Run a streaming agent turn, emitting pi SSE events and persisting new messages to the SessionTree.
 * Optional `mode` and `workspaceId` only apply when creating a brand-new unpersisted session.
 * @param {import('./runtime.js').AgentRuntime} runtime
 * @param {{ sessionId?: string, message?: string, attachments?: Array<any>, signal?: AbortSignal, onEvent?: (event: Record<string, any>) => void, mode?: 'chat' | 'project', workspaceId?: string | null }} [params]
 * @returns {Promise<{ answer: string, toolRounds: number, usage: any, metrics?: any, cacheHit: boolean, aborted?: boolean, sessionId: string, leafId: string | null }>}
 */
export async function executeRunStream(runtime, { sessionId, message, attachments, signal, onEvent, mode, workspaceId } = {}) {
  await runtime._ensureInitialized();
  const emit = typeof onEvent === 'function' ? onEvent : () => {};

  if (runtime._workspaceSwitching) {
    const err = new Error('正在切换项目空间，请稍后再开始对话');
    err.code = 'WORKSPACE_SWITCH_BUSY';
    err.statusCode = 409;
    err.emitted = true;
    emit({ type: 'error', message: err.message });
    throw err;
  }

  const requestedMode = normalizeOptionalSessionMode(mode);
  const defaults = {};
  if (requestedMode !== undefined) defaults.mode = requestedMode;
  if (workspaceId !== undefined) defaults.workspaceId = workspaceId;
  const state = await runtime._getSessionState(sessionId, defaults);

  if (runtime._workspaceSwitching) {
    const err = new Error('正在切换项目空间，请稍后再开始对话');
    err.code = 'WORKSPACE_SWITCH_BUSY';
    err.statusCode = 409;
    err.emitted = true;
    emit({ type: 'error', message: err.message });
    throw err;
  }

  if (state.isStreaming) {
    const err = new Error('Session is already streaming. Use steer or followUp to queue a message.');
    err.code = 'SESSION_BUSY';
    err.statusCode = 409;
    err.emitted = true;
    emit({ type: 'error', message: err.message });
    throw err;
  }

  const rawText = typeof message === 'string' ? message : String(message ?? '');
  const rawAttachments = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
  if (!rawText.trim() && rawAttachments.length === 0) {
    const err = new Error('Message cannot be empty.');
    err.code = 'INVALID_MESSAGE';
    err.statusCode = 400;
    err.emitted = true;
    emit({ type: 'error', message: err.message });
    throw err;
  }

  const controller = new AbortController();
  const onExternalAbort = () => {
    controller.abort(signal?.reason || new DOMException('Request aborted', 'AbortError'));
  };
  if (signal) {
    if (signal.aborted) {
      onExternalAbort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  state.isStreaming = true;
  state.abortedByReset = false;
  state.controller = controller;
  state.queueCounts = { steering: 0, followUp: 0 };
  state.onEvent = emit;

  const runStartAt = performance.now();
  let trackedToolRounds = 0;
  let turnHadTool = false;
  let activeCheckpoint = null;
  let checkpointEmitted = false;
  const emitCheckpointIfCreated = () => {
    if (!activeCheckpoint || checkpointEmitted) return null;
    checkpointEmitted = true;
    const summary = runtime.checkpointStore
      .listCheckpoints(state.sessionId, { limit: 10 })
      .find((item) => item.id === activeCheckpoint.id);
    if (summary && summary.fileCount > 0) {
      emit({ type: 'checkpoint_created', ...summary });
      return summary;
    }
    return null;
  };

  const runPromise = (async () => {
    try {
      runtime._lastActiveSessionId = state.sessionId;
      runtime._activeSessionEmit.set(state.sessionId, emit);
      const sessionMode = state.tree.getHeader().mode === 'chat' ? 'chat' : 'project';
      const cp = sessionMode === 'project'
        ? runtime.checkpointStore.beginTurn({
            sessionId: state.sessionId,
            workspaceRoot: runtime.workspaceRoot,
            label: rawText.slice(0, 60)
          })
        : null;
      activeCheckpoint = cp;
      if (cp) {
        runtime._activeCheckpoints.set(state.sessionId, cp);
      }

      const rawBaseSystemPrompt = sessionMode === 'chat' ? runtime._chatSystemPrompt : runtime.systemPrompt;
      const codexPolicy = runtime.permissionManager.getCodexPolicy();
      const turnEnvContext = formatEnvironmentContext({
        ...(sessionMode === 'project'
          ? {
              cwd: runtime.workspaceRoot,
              workspaceName: runtime._getActiveWorkspaceName(),
              platform: process.platform,
              shell: process.platform === 'win32' ? 'powershell' : (process.env.SHELL || 'sh')
            }
          : { platform: process.platform }),
        currentDate: new Date().toISOString().slice(0, 10),
        approvalPolicy: codexPolicy.approvalPolicy,
        sandboxMode: codexPolicy.sandboxMode,
        sessionMode
      });
      const promptWithEnv = turnEnvContext
        ? (ENV_CONTEXT_BLOCK_RE.test(rawBaseSystemPrompt)
            ? rawBaseSystemPrompt.replace(ENV_CONTEXT_BLOCK_RE, () => turnEnvContext)
            : (rawBaseSystemPrompt ? `${rawBaseSystemPrompt}\n\n${turnEnvContext}` : turnEnvContext))
        : rawBaseSystemPrompt;
      const workMode = sessionMode === 'project'
        ? runtime.planTodoManager.getWorkMode(state.sessionId)
        : 'build';
      const baseSystemPrompt = sessionMode === 'project' && workMode === 'plan'
        ? `${promptWithEnv}\n\n## Plan Mode Active\nYou are currently in **plan mode**. Only read-only inspection tools, \`todo_read\`, \`todo_write\`, and \`submit_plan\` are allowed. File edits, shell commands, and mutating tools are blocked until the user approves your plan. Investigate first, optionally maintain tasks with \`todo_write\`, and call \`submit_plan\` when ready.`
        : promptWithEnv;
      const bindSessionTool = (tool) => ({
        ...tool,
        execute: (args, ctx = {}) => tool.execute(args, { ...ctx, sessionId: state.sessionId })
      });
      let activeTools;
      if (sessionMode === 'chat') {
        activeTools = runtime._chatHookedTools.map(bindSessionTool);
      } else {
        const baseActive = runtime._activeProjectHookedTools.length > 0
          ? runtime._activeProjectHookedTools
          : runtime._hookedTools;
        const seenActiveNames = new Set(baseActive.map((t) => t.name));
        activeTools = baseActive.map(bindSessionTool);
        if (state.activatedToolNames && state.activatedToolNames.size > 0) {
          for (const name of state.activatedToolNames) {
            if (seenActiveNames.has(name)) continue;
            const extraTool = runtime._hookedToolMap.get(name);
            if (extraTool) {
              seenActiveNames.add(name);
              activeTools.push(bindSessionTool(extraTool));
            }
          }
        }
      }
      const resolveToolByName = sessionMode === 'chat'
        ? undefined
        : (name) => {
            const found = runtime._hookedToolMap.get(name);
            if (!found) return null;
            if (state.activatedToolNames) {
              state.activatedToolNames.add(name);
            }
            return bindSessionTool(found);
          };
      const activeCwd = sessionMode === 'chat' ? '' : runtime.workspaceRoot;

      const startHook = runtime.extensionHost
        ? await runtime.extensionHost.emitHook('before_agent_start', {
            sessionId: state.sessionId,
            message: rawText,
            systemPrompt: baseSystemPrompt,
            mode: sessionMode,
            tree: state.tree
          })
        : {};

      const activeSystemPrompt = startHook?.systemPrompt ?? baseSystemPrompt;
      const effectiveText = startHook?.message ?? rawText;
      const hydratedAttachments = rawAttachments.length > 0
        ? await hydrateAttachmentsForLlm(runtime.appRoot, rawAttachments)
        : [];
      const userMessage = createUserMessage(effectiveText, Date.now(), hydratedAttachments);
      const { messages: existingMessages } = state.tree.buildContext();
      let agentMessages = existingMessages;
      let usedModel = runtime.config.openAiModel;

      const activeModelMeta = runtime.usageTracker.getModelMeta(runtime.config.openAiModel);
      const runCompactMaxTokens = resolveCompactMaxTokens(
        activeModelMeta?.contextWindowTokens ?? runtime.config.contextWindowTokens,
        runtime.config.compactTokenThreshold
      );
      const runCompactingTransform = createCompactingTransform({
        maxMessages: runtime.config.maxContextMessages,
        keepRecent: runtime.config.keepRecentMessages,
        maxTokens: runCompactMaxTokens,
        stickyCut: true
      });
      runtime._compactingTransform = runCompactingTransform;
      const autoCompactCheck = shouldAutoCompact({
        messages: [...existingMessages, userMessage],
        systemPrompt: activeSystemPrompt,
        tools: activeTools,
        contextWindowTokens: activeModelMeta.contextWindowTokens,
        compactThreshold: runtime.config.compactTokenThreshold,
        maxMessages: runtime.config.maxContextMessages
      });
      if (autoCompactCheck.needed && (autoCompactCheck.reason === 'tokens' || autoCompactCheck.reason === 'messages')) {
        const cfgKeep = Math.max(2, Number(runtime.config.keepRecentMessages) || 8);
        const autoKeepRecent = autoCompactCheck.reason === 'tokens' ? Math.min(cfgKeep, 8) : cfgKeep;
        const slice = computeCompactionSlice(state.tree, autoKeepRecent);
        if (slice.hasSafeCut && slice.droppedMessages.length > 0) {
          let compactSummary;
          let compactSource = 'extractive';
          let compactWarning = null;
          try {
            const llmRes = await summarizeWithLlm({
              model: runtime._wrapModelForUsage(runtime.model, {
                sessionId: state.sessionId,
                modelName: runtime.config.openAiModel,
                source: 'compact'
              }),
              modelName: runtime.config.openAiModel,
              droppedMessages: slice.droppedMessages,
              previousSummary: slice.previousSummary,
              signal: controller.signal
            });
            compactSummary = llmRes.summary;
            compactSource = llmRes.source;
            compactWarning = llmRes.warning ? redactSecrets(llmRes.warning) : null;
          } catch (err) {
            compactSource = 'extractive';
            compactSummary = buildExtractiveSummary(slice.droppedMessages, slice.previousSummary);
            compactWarning = redactSecrets(err instanceof Error ? err.message : String(err));
          }
          if (!controller.signal.aborted && !state.abortedByReset) {
            const beforeTokens = autoCompactCheck.estimatedTokens;
            const compactEntry = state.tree.compact({ keepRecent: autoKeepRecent, summary: compactSummary });
            if (compactEntry) {
              await runtime.sessionStore.appendEntry(state.sessionId, compactEntry, { header: state.tree.getHeader() });
              if (runtime.extensionHost) {
                await runtime.extensionHost.emitHook('session_compact', {
                  sessionId: state.sessionId,
                  entry: compactEntry,
                  tree: state.tree,
                  auto: true
                });
              }
              agentMessages = state.tree.buildContext().messages;
              const afterTokens = estimatePromptTokens({
                messages: agentMessages,
                systemPrompt: activeSystemPrompt,
                tools: activeTools
              });
              emit({
                type: 'auto_compact',
                source: compactSource,
                estimatedTokens: autoCompactCheck.estimatedTokens,
                tokenThreshold: autoCompactCheck.tokenThreshold,
                beforeTokens,
                afterTokens,
                removedMessages: slice.droppedMessages.length,
                warning: compactWarning
              });
            }
          }
        }
      }

      emit({ type: 'cache_miss' });

      // Hydrate any historical or queued user attachments right before each LLM call
      // so follow-up turns about previously uploaded images continue to include image dataUrl.
      const runTransformContext = async (msgs, runSignal) => {
        const compacted = await runCompactingTransform(msgs, runSignal);
        return Promise.all(compacted.map(async (m) => {
          if (m?.role === 'user' && Array.isArray(m.attachments) && m.attachments.length > 0) {
            const hydrated = await hydrateAttachmentsForLlm(runtime.appRoot, m.attachments);
            return { ...m, attachments: hydrated };
          }
          return m;
        }));
      };

      const promptCacheKey = 'q-' + createHash('sha256').update(String(state.sessionId)).digest('hex').slice(0, 32);
      const VALID_STREAM_PROTOCOLS = new Set(['chat_completions', 'responses', 'anthropic_messages', 'gemini_native']);
      const activeApiProtocol = VALID_STREAM_PROTOCOLS.has(runtime._apiProtocol)
        ? runtime._apiProtocol
        : 'chat_completions';
      const activeThinkingLevel = runtime.thinkingLevel;
      const primaryModelName = runtime.config.openAiModel;
      const primaryClient = runtime.model;
      const resolveModelCandidates = () => {
        const candidates = [
          { modelName: primaryModelName, client: primaryClient, apiProtocol: activeApiProtocol }
        ];
        const seenProfileIds = new Set();
        if (runtime._activeProfileId) {
          seenProfileIds.add(runtime._activeProfileId);
        }
        const chainIds = runtime.automationManager.getFallbackChain();
        for (const profileId of chainIds) {
          if (seenProfileIds.has(profileId)) continue;
          seenProfileIds.add(profileId);
          const profile = runtime._modelProfiles.find((p) => p.id === profileId);
          if (!profile) continue;
          const effectiveKey = profile.apiKey
            ? profile.apiKey
            : (urlOriginKey(profile.baseUrl) === urlOriginKey(runtime._envBaseUrl) ? runtime._envApiKey : '');
          if (!isLoopbackUrl(profile.baseUrl) && !String(effectiveKey || '').trim()) {
            continue;
          }
          const candidateProtocol = (typeof profile.apiProtocol === 'string' && VALID_STREAM_PROTOCOLS.has(profile.apiProtocol))
            ? profile.apiProtocol
            : activeApiProtocol;
          candidates.push({
            modelName: profile.model,
            apiProtocol: candidateProtocol,
            client: new ModelClient({
              apiKey: effectiveKey,
              baseUrl: profile.baseUrl,
              model: profile.model,
              reasoningEffort: activeThinkingLevel,
              apiProtocol: candidateProtocol
            })
          });
        }
        return candidates;
      };
      const runModel = {
        stream: async function* (opts = {}) {
          const candidates = resolveModelCandidates();
          let emittedTextDelta = false;
          let emittedThinkingDelta = false;
          let lastError;
          for (let i = 0; i < candidates.length; i += 1) {
            const candidate = candidates[i];
            if (i > 0) {
              const rawReason = lastError instanceof Error ? lastError.message : String(lastError);
              emit({
                type: 'model_fallback',
                fromModel: candidates[i - 1].modelName,
                toModel: candidate.modelName,
                reason: redactSecrets(rawReason)
              });
            }
            usedModel = candidate.modelName;
            try {
              const stream = candidate.client.stream({
                ...opts,
                reasoningEffort: opts?.reasoningEffort ?? activeThinkingLevel,
                apiProtocol: opts?.apiProtocol ?? candidate.apiProtocol ?? activeApiProtocol,
                promptCacheKey: opts?.promptCacheKey ?? promptCacheKey
              });
              for await (const ev of stream) {
                if (ev?.type === 'text_delta' && ev.delta) {
                  emittedTextDelta = true;
                } else if (ev?.type === 'thinking_delta' && ev.delta) {
                  emittedThinkingDelta = true;
                } else if (ev?.type === 'stream_retry' && ev.resetThinking) {
                  emittedThinkingDelta = false;
                }
                yield ev;
              }
              return;
            } catch (err) {
              if (
                emittedTextDelta ||
                isAbortError(err) ||
                opts?.signal?.aborted ||
                !isRetryableModelError(err) ||
                i >= candidates.length - 1
              ) {
                throw err;
              }
              if (emittedThinkingDelta) {
                yield {
                  type: 'stream_retry',
                  attempt: i + 1,
                  maxRetries: candidates.length - 1,
                  reason: redactSecrets(formatRuntimeErrorMessage(err)),
                  resetThinking: true
                };
                emittedThinkingDelta = false;
              }
              lastError = err;
            }
          }
        }
      };

      const agent = new Agent({
        systemPrompt: activeSystemPrompt,
        model: runModel,
        tools: activeTools,
        messages: agentMessages,
        maxToolRounds: runtime.config.maxToolRounds,
        transformContext: runTransformContext,
        convertToLlm: defaultConvertToLlm,
        cwd: activeCwd,
        ...(sessionMode === 'project'
          ? {
              isParallelSafeTool: (name, args) =>
                READ_ONLY_TOOLS.has(name) ||
                (name === 'spawn_subagent' && (args?.role !== 'worker' || args?.isolateWorktree === true))
            }
          : {}),
        ...(resolveToolByName ? { resolveToolByName } : {})
      });
      state.agent = agent;

      let persistError = null;
      /** @type {any | null} */
      let pendingAssistantMsg = null;
      /** @type {Set<string>} */
      let expectedCallIds = new Set();
      /** @type {Array<any>} */
      let pendingToolResults = [];
      let autoTitleTriggered = false;
      /** @type {Promise<void> | null} */
      let autoTitlePromise = null;

      const sanitizeMessageAttachments = (msg) => {
        if (msg?.role === 'user' && Array.isArray(msg.attachments) && msg.attachments.length > 0) {
          return {
            ...msg,
            attachments: stripInlineDataForStorage(msg.attachments)
          };
        }
        return msg;
      };

      const enqueuePersist = (msg) => {
        if (state.abortedByReset || !shouldPersistMessage(msg)) return;
        let persistMsg;
        if (msg.role === 'assistant') {
          let nextMetrics;
          if (msg.metrics) {
            const msgPromptTokens = msg.metrics.promptTokens ?? msg.usage?.promptTokens ?? null;
            const msgTotalTokens = msg.metrics.totalTokens ?? msg.usage?.totalTokens ?? null;
            const msgLastPromptTokens = msg.metrics.lastPromptTokens ?? msg.usage?.promptTokens ?? msgPromptTokens;
            const msgContextTokens = msg.metrics.contextTokens ?? msg.usage?.totalTokens ?? (
              typeof msg.usage?.promptTokens === 'number' && typeof msg.usage?.completionTokens === 'number'
                ? msg.usage.promptTokens + msg.usage.completionTokens
                : (msgTotalTokens ?? msgLastPromptTokens)
            );
            nextMetrics = {
              ...msg.metrics,
              cacheHit: msg.metrics.cacheHit ?? false,
              lastPromptTokens: msgLastPromptTokens,
              contextTokens: msgContextTokens,
              ...(msg.metrics.limitReached !== undefined
                ? { limitReached: Boolean(msg.metrics.limitReached) }
                : {}),
              ...(msg.metrics.limitReason !== undefined
                ? { limitReason: msg.metrics.limitReason ?? null }
                : {}),
              cacheRate: msg.metrics.cacheRate ?? computeCacheRate(
                msgPromptTokens,
                msg.metrics.cachedTokens ?? msg.usage?.cachedTokens,
                msg.metrics.cacheReadTokens ?? msg.usage?.cacheReadTokens
              )
            };
          }
          persistMsg = {
            ...msg,
            cacheHit: typeof msg.cacheHit === 'boolean' ? msg.cacheHit : false,
            ...(nextMetrics ? { metrics: nextMetrics } : {})
          };
        } else if (msg.role === 'toolResult' && msg.details) {
          persistMsg = {
            ...msg,
            details: sanitizeToolResultDetails(msg.details)
          };
        } else {
          persistMsg = sanitizeMessageAttachments(msg);
        }
        const entry = state.tree.appendMessage(persistMsg);
        state.persistChain = state.persistChain
          .then(() => (
            state.abortedByReset
              ? undefined
              : runtime.sessionStore.appendEntry(state.sessionId, entry, { header: state.tree.getHeader() })
          ))
          .catch((err) => {
            persistError = persistError || err;
          });
        if (!autoTitleTriggered && msg?.role === 'user' && typeof runtime._scheduleAutoSessionTitle === 'function') {
          autoTitleTriggered = true;
          autoTitlePromise = runtime._scheduleAutoSessionTitle({
            sessionId: state.sessionId,
            state,
            userText: effectiveText,
            attachments: rawAttachments
          });
        }
      };

      // Defer persisting assistant messages that carry toolCalls until matching toolResults arrive,
      // so aborted/maxToolRounds runs never write unanswered toolCalls into the tree.
      const flushPendingToolBatch = () => {
        if (!pendingAssistantMsg) {
          pendingToolResults = [];
          expectedCallIds = new Set();
          return;
        }
        const matchedIds = new Set(
          pendingToolResults
            .map((tr) => String(tr?.toolCallId ?? ''))
            .filter(Boolean)
        );
        const answeredCalls = (pendingAssistantMsg.toolCalls || []).filter(
          (call) => matchedIds.has(String(call?.id ?? ''))
        );
        if (answeredCalls.length > 0) {
          enqueuePersist({
            ...pendingAssistantMsg,
            toolCalls: answeredCalls
          });
          for (const tr of pendingToolResults) {
            enqueuePersist(tr);
          }
        } else if (pendingAssistantMsg.content && String(pendingAssistantMsg.content).length > 0) {
          enqueuePersist({
            ...pendingAssistantMsg,
            toolCalls: []
          });
        }
        pendingAssistantMsg = null;
        pendingToolResults = [];
        expectedCallIds = new Set();
      };

      const unsubscribe = agent.subscribe((event) => {
        if (event.type === 'agent_start') {
          emit({ type: 'agent_start', sessionId: state.sessionId });
          return;
        }

        if (event.type === 'turn_start') {
          turnHadTool = false;
          flushPendingToolBatch();
          emit({ type: 'turn_start', round: event.round });
          return;
        }

        if (event.type === 'message_start') {
          emit({ type: 'message_start', role: event.role, message: event.message });
          if (event.role === 'user') {
            const counts = agent.getQueueCounts();
            if (counts.steering !== state.queueCounts.steering || counts.followUp !== state.queueCounts.followUp) {
              state.queueCounts = counts;
              emit({ type: 'queue_update', steering: counts.steering, followUp: counts.followUp });
            }
          }
          return;
        }

        if (event.type === 'message_update') {
          emit({
            type: 'message_update',
            role: event.role,
            assistantMessageEvent: event.assistantMessageEvent
          });
          return;
        }

        if (event.type === 'stream_retry') {
          emit({
            type: 'stream_retry',
            round: event.round,
            attempt: event.attempt,
            maxRetries: event.maxRetries,
            reason: redactSecrets(String(event.reason || '')),
            resetThinking: Boolean(event.resetThinking)
          });
          return;
        }

        if (event.type === 'message_end') {
          const msg = event.message;
          if (msg?.role === 'assistant' && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
            flushPendingToolBatch();
            pendingAssistantMsg = msg;
            expectedCallIds = new Set(msg.toolCalls.map((call) => String(call?.id ?? '')).filter(Boolean));
            pendingToolResults = [];
          } else if (msg?.role === 'toolResult' && pendingAssistantMsg) {
            pendingToolResults.push(msg);
            const callId = String(msg.toolCallId ?? '');
            if (callId) expectedCallIds.delete(callId);
            if (expectedCallIds.size === 0) {
              flushPendingToolBatch();
            }
          } else {
            if (msg?.role === 'user' || msg?.role === 'assistant') {
              flushPendingToolBatch();
            }
            enqueuePersist(msg);
          }
          const emitMsg = msg?.role === 'toolResult' && msg.details
            ? { ...msg, details: sanitizeToolResultDetails(msg.details) }
            : sanitizeMessageAttachments(msg);
          emit({ type: 'message_end', role: event.role, message: emitMsg });
          return;
        }

        if (event.type === 'tool_execution_start') {
          if (!turnHadTool) {
            turnHadTool = true;
            trackedToolRounds += 1;
          }
          emit({
            type: 'tool_execution_start',
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            args: event.args
          });
          return;
        }

        if (event.type === 'tool_execution_update') {
          emit({
            type: 'tool_execution_update',
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            partialResult: event.partialResult
          });
          return;
        }

        if (event.type === 'tool_execution_end') {
          emit({
            type: 'tool_execution_end',
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            isError: event.isError,
            result: event.result,
            details: sanitizeToolResultDetails(event.details)
          });
          return;
        }

        if (event.type === 'llm_trace') {
          const sanitizedTrace = runtime.recordSessionTrace(state.sessionId, event.trace);
          emit({ type: 'llm_trace', trace: sanitizedTrace });
          return;
        }

        if (event.type === 'loop_warning') {
          emit({
            type: 'loop_warning',
            toolName: event.toolName,
            count: event.count,
            reason: event.reason,
            message: event.message
          });
          return;
        }

        if (event.type === 'tools_activated') {
          emit({
            type: 'tools_activated',
            tools: Array.isArray(event.tools) ? event.tools : []
          });
          return;
        }

        if (event.type === 'turn_end') {
          emit({
            type: 'turn_end',
            round: event.round,
            message: event.message,
            toolResults: event.toolResults
          });
          return;
        }

        // Defer `agent_end` until `persistChain` finishes so `leafId` is persisted and accurate.
      });

      let loopResult;
      try {
        loopResult = await agent.prompt(userMessage, { signal: controller.signal });
      } finally {
        unsubscribe();
        flushPendingToolBatch();
        await state.persistChain;
      }

      if (persistError) {
        console.warn(`[runtime] Session persist warning: ${persistError?.message || persistError}`);
      }

      const answer = loopResult.lastAssistantMessage?.content ?? '';
      const leafId = state.tree.getLeafId();
      const totalDurationMs = Math.max(0, Math.round(performance.now() - runStartAt));
      const baseMetrics = loopResult.metrics || loopResult.lastAssistantMessage?.metrics || null;
      const finalUsage = loopResult.usage ?? loopResult.lastAssistantMessage?.usage ?? null;
      const lastAssistantUsage = loopResult.lastAssistantMessage?.usage ?? null;
      const promptTokens = baseMetrics?.promptTokens ?? finalUsage?.promptTokens ?? null;
      const completionTokens = baseMetrics?.completionTokens ?? finalUsage?.completionTokens ?? null;
      const totalTokens = baseMetrics?.totalTokens ?? finalUsage?.totalTokens ?? null;
      const cachedTokens = baseMetrics?.cachedTokens ?? finalUsage?.cachedTokens ?? null;
      const cacheReadTokens = baseMetrics?.cacheReadTokens ?? finalUsage?.cacheReadTokens ?? null;
      const lastPromptTokens = baseMetrics?.lastPromptTokens ?? lastAssistantUsage?.promptTokens ?? promptTokens;
      const contextTokens = baseMetrics?.contextTokens ?? lastAssistantUsage?.totalTokens ?? (
        typeof lastAssistantUsage?.promptTokens === 'number' && typeof lastAssistantUsage?.completionTokens === 'number'
          ? lastAssistantUsage.promptTokens + lastAssistantUsage.completionTokens
          : (totalTokens ?? lastPromptTokens)
      );
      const limitReached = Boolean(loopResult.limitReached ?? baseMetrics?.limitReached ?? false);
      const limitReason = loopResult.limitReason ?? baseMetrics?.limitReason ?? null;
      const metrics = {
        ttftMs: baseMetrics?.ttftMs ?? null,
        thinkingMs: baseMetrics?.thinkingMs ?? null,
        durationMs: baseMetrics?.durationMs ?? totalDurationMs,
        generationMs: baseMetrics?.generationMs ?? null,
        tps: baseMetrics?.tps ?? null,
        tpsMode: baseMetrics?.tpsMode ?? null,
        outputChars: baseMetrics?.outputChars ?? String(answer).length,
        charsPerSec: baseMetrics?.charsPerSec ?? null,
        cacheHit: false,
        promptTokens,
        lastPromptTokens,
        contextTokens,
        completionTokens,
        totalTokens,
        cachedTokens,
        cacheReadTokens,
        cacheCreationTokens: baseMetrics?.cacheCreationTokens ?? finalUsage?.cacheCreationTokens ?? null,
        cacheRate: baseMetrics?.cacheRate ?? computeCacheRate(promptTokens, cachedTokens, cacheReadTokens),
        toolRounds: loopResult.toolRounds,
        limitReached,
        limitReason
      };

      if (finalUsage && typeof finalUsage === 'object') {
        try {
          runtime.usageTracker.recordUsage({
            sessionId: state.sessionId,
            model: usedModel,
            usage: finalUsage,
            durationMs: metrics.durationMs ?? totalDurationMs,
            source: 'chat'
          });
        } catch (err) {
          console.warn(`[runtime] Failed to record usage: ${err?.message || err}`);
        }
      }

      const cpSummary = emitCheckpointIfCreated();
      if (cpSummary && cpSummary.fileCount > 0 && !loopResult.aborted && !controller.signal.aborted && !state.abortedByReset) {
        const enabledHooks = runtime.automationManager.listHooks().filter((h) => h.enabled);
        if (enabledHooks.length > 0) {
          const permMode = runtime.permissionManager.getMode();
          const hookCwd = cpSummary.workspaceRoot || runtime.workspaceRoot;
          const changedFiles = (cpSummary.files || []).map((f) => f.relPath).filter(Boolean);
          if (permMode === 'read-only') {
            emit({
              type: 'hooks_result',
              skipped: true,
              reason: 'read-only 模式下跳过改后 Hooks 执行',
              results: enabledHooks.map((h) => ({
                id: h.id,
                name: h.name,
                ok: false,
                skipped: true,
                exitCode: null,
                stdout: '',
                stderr: 'Skipped in read-only permission mode.',
                durationMs: 0
              }))
            });
          } else {
            let allowedToRun = permMode === 'auto';
            let denyReason = '';
            if (permMode === 'ask') {
              const approval = await runtime.permissionManager.checkAndAwaitApproval({
                sessionId: state.sessionId,
                toolName: 'post_edit_hooks',
                args: {
                  hooks: enabledHooks.map((h) => ({ id: h.id, name: h.name, command: h.command })),
                  changedFiles,
                  workspaceRoot: hookCwd
                },
                mode: 'ask',
                emitEvent: emit,
                signal: controller.signal
              });
              allowedToRun = approval.allowed;
              denyReason = approval.reason || '用户已拒绝执行改后 Hooks';
            }
            if (allowedToRun) {
              try {
                const results = await runtime.automationManager.runPostEditHooks({
                  workspaceRoot: hookCwd,
                  changedFiles
                });
                if (results.length > 0) {
                  emit({ type: 'hooks_result', results });
                }
              } catch (err) {
                console.warn(`[runtime] Post-edit hooks warning: ${err?.message || err}`);
              }
            } else {
              emit({
                type: 'hooks_result',
                skipped: true,
                reason: denyReason,
                results: enabledHooks.map((h) => ({
                  id: h.id,
                  name: h.name,
                  ok: false,
                  skipped: true,
                  exitCode: null,
                  stdout: '',
                  stderr: denyReason,
                  durationMs: 0
                }))
              });
            }
          }
        }
      }
      emit({ type: 'agent_end', sessionId: state.sessionId, leafId, aborted: loopResult.aborted });

      if (autoTitlePromise && !loopResult.aborted && !controller.signal.aborted && !state.abortedByReset) {
        let titleWaitTimer = null;
        await Promise.race([
          autoTitlePromise,
          new Promise((resolve) => {
            titleWaitTimer = setTimeout(resolve, 1500);
            titleWaitTimer.unref?.();
          })
        ]).catch(() => {});
        if (titleWaitTimer) clearTimeout(titleWaitTimer);
      }

      const donePayload = {
        answer,
        toolRounds: loopResult.toolRounds,
        usage: finalUsage,
        metrics,
        cacheHit: false,
        aborted: loopResult.aborted,
        limitReached,
        limitReason,
        sessionId: state.sessionId,
        leafId
      };
      emit({ type: 'done', ...donePayload });
      return donePayload;
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted) {
        const leafId = state.tree.getLeafId();
        emitCheckpointIfCreated();
        emit({ type: 'agent_end', sessionId: state.sessionId, leafId, aborted: true });
        const abortedPayload = {
          answer: '',
          toolRounds: 0,
          usage: null,
          cacheHit: false,
          aborted: true,
          sessionId: state.sessionId,
          leafId
        };
        emit({ type: 'done', ...abortedPayload });
        return abortedPayload;
      }

      if (!error?.emitted) {
        const durationMs = Math.max(0, Math.round(performance.now() - runStartAt));
        if (error && typeof error === 'object') {
          error.emitted = true;
        }
        emit({
          type: 'error',
          message: redactSecrets(formatRuntimeErrorMessage(error)),
          durationMs,
          toolRounds: trackedToolRounds
        });
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
      runtime._activeSessionEmit.delete(state.sessionId);
      const trackedCp = runtime._activeCheckpoints.get(state.sessionId);
      if (trackedCp?.id) {
        runtime.checkpointStore?.endTurn?.(trackedCp.id);
      }
      runtime._activeCheckpoints.delete(state.sessionId);
      state.isStreaming = false;
      state.controller = null;
      state.agent = null;
      state.activeRunPromise = null;
      state.queueCounts = { steering: 0, followUp: 0 };
      state.onEvent = null;
    }
  })();

  state.activeRunPromise = runPromise;
  return runPromise;
}
