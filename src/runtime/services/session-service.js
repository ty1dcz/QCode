// Layer 3 service: session lifecycle, tree branching/forking, compaction, titles, export & context metrics.
import { randomUUID } from 'node:crypto';
import { ModelClient, isLoopbackBaseUrl } from '../../ai/model-client.js';
import { SessionTree } from '../session-tree.js';
import { SqliteSessionStore } from '../session-store.js';
import { exportSessionTranscript } from '../session-export.js';
import { mapPermissionToCodexPolicy } from '../exec-policy.js';
import {
  normalizeManualTitle,
  extractFirstUserSummaryInput,
  generateSessionTitle
} from '../session-title.js';
import { formatMemoriesPromptSection } from '../memory.js';
import { buildExtractiveSummary, summarizeWithLlm } from '../compactor.js';
import {
  computeCompactionSlice,
  formatSessionHistoryEntries,
  calculateContextBreakdown
} from '../context-metrics.js';
import { normalizeOptionalSessionMode } from '../runtime-settings.js';

/**
 * Create the session lifecycle service bound to an `AgentRuntime` instance.
 * Reads and mutates `rt._sessions`, `rt.sessionStore`, and related runtime state directly.
 * @param {Record<string, any>} rt
 */
export function createSessionService(rt) {
  const invoke = (name, ...args) => (
    typeof rt?.[name] === 'function' ? rt[name](...args) : service[name](...args)
  );
  const ensureInitialized = async () => {
    if (typeof rt?._ensureInitialized === 'function') {
      await rt._ensureInitialized();
    }
  };

  const service = {
    /**
     * Build display history entries along the active branch of a SessionTree.
     * @param {SessionTree} tree
     */
    _formatHistory(tree) {
      const history = formatSessionHistoryEntries(tree);
      const meta = invoke('_getSessionMetaFromTree', tree);
      return {
        sessionId: tree.getHeader().id,
        history,
        leafId: tree.getLeafId(),
        mode: meta.mode,
        workspaceId: meta.workspaceId,
        workspaceName: meta.workspaceName,
        title: typeof tree.getTitle === 'function' ? tree.getTitle() : '新对话',
        titleSource: typeof tree.getTitleSource === 'function' ? tree.getTitleSource() : 'auto'
      };
    },

    _getSessionMetaFromTree(tree) {
      const header = tree?.getHeader?.() || {};
      const mode = header.mode === 'chat' ? 'chat' : 'project';
      const workspaceId = mode === 'chat' ? null : (header.workspaceId ?? null);
      const cwd = mode === 'chat' ? '' : (header.cwd || '');
      return {
        mode,
        workspaceId,
        workspaceName: rt._resolveWorkspaceDisplayName(mode, workspaceId, cwd)
      };
    },

    _createUnpersistedSessionTree(sessionId, defaults = {}) {
      const mode = defaults?.mode === 'chat' ? 'chat' : 'project';
      let workspaceId = null;
      if (mode === 'project') {
        if (defaults?.workspaceId !== undefined && defaults?.workspaceId !== null) {
          workspaceId = rt._validateProjectWorkspaceId(defaults.workspaceId);
        } else {
          workspaceId = rt._activeWorkspaceId;
        }
      }
      const sessionCwd = mode === 'chat' ? '' : rt._resolveWorkspacePath(workspaceId);
      return SessionTree.create(sessionId, sessionCwd, undefined, { mode, workspaceId });
    },

    /**
     * Return resolved mode and workspace metadata for a session without mutating in-memory state or firing hooks.
     * @param {string} sessionId
     * @returns {Promise<{ mode: 'chat' | 'project', workspaceId: string | null, workspaceName: string }>}
     */
    async getSessionMeta(sessionId) {
      await ensureInitialized();
      const id = String(sessionId || '').trim();
      const defaultMeta = () => {
        const workspaceId = rt._activeWorkspaceId;
        return {
          mode: 'project',
          workspaceId,
          workspaceName: rt._resolveWorkspaceDisplayName('project', workspaceId, rt.workspaceRoot)
        };
      };
      if (!id) {
        return defaultMeta();
      }
      const existing = rt._sessions.get(id);
      if (existing) {
        return invoke('_getSessionMetaFromTree', existing.tree);
      }
      const existsInStore = typeof rt.sessionStore.exists === 'function'
        ? await rt.sessionStore.exists(id)
        : null;
      if (existsInStore === false) {
        return defaultMeta();
      }
      if (rt.sessionStore instanceof SqliteSessionStore && rt.dbHandle?.db) {
        const row = rt.dbHandle.db
          .prepare('SELECT cwd, mode, workspace_id FROM sessions WHERE id = ?')
          .get(id);
        if (!row) {
          return defaultMeta();
        }
        const mode = row.mode === 'chat' ? 'chat' : 'project';
        const workspaceId = mode === 'chat' ? null : (row.workspace_id ?? null);
        const cwd = mode === 'chat' ? '' : (row.cwd || '');
        return {
          mode,
          workspaceId,
          workspaceName: rt._resolveWorkspaceDisplayName(mode, workspaceId, cwd)
        };
      }
      const tree = await rt.sessionStore.load(id);
      return invoke('_getSessionMetaFromTree', tree);
    },

    /**
     * Ensure a session state exists in memory, loading from sessionStore if needed.
     * `defaults` are applied ONLY when the session does not yet exist in memory or storage.
     * @param {string} [sessionId]
     * @param {{ mode?: 'chat' | 'project', workspaceId?: string | null }} [defaults]
     */
    async _getSessionState(sessionId, defaults = {}) {
      await ensureInitialized();
      const id = String(sessionId || '').trim() || randomUUID();
      const existing = rt._sessions.get(id);
      if (existing) {
        const isEmptyTree = (tree) => (
          typeof tree?.getEntries === 'function'
            ? tree.getEntries().length === 0
            : (tree?.entries?.length ?? 0) === 0
        );
        if (isEmptyTree(existing.tree) && !existing.isStreaming && defaults?.mode) {
          const existsInStore = typeof rt.sessionStore.exists === 'function'
            ? await rt.sessionStore.exists(id)
            : null;
          if (
            existsInStore === false &&
            rt._sessions.get(id) === existing &&
            isEmptyTree(existing.tree) &&
            !existing.isStreaming
          ) {
            existing.tree = invoke('_createUnpersistedSessionTree', id, defaults);
            existing.agent = null;
          }
        }
        return existing;
      }

      const existsInStore = typeof rt.sessionStore.exists === 'function'
        ? await rt.sessionStore.exists(id)
        : null;

      let tree;
      let isNew;
      if (existsInStore === false) {
        tree = invoke('_createUnpersistedSessionTree', id, defaults);
        isNew = true;
      } else {
        tree = await rt.sessionStore.load(id);
        if (existsInStore === null && tree.entries.length === 0 && (defaults?.mode || defaults?.workspaceId !== undefined)) {
          tree = invoke('_createUnpersistedSessionTree', id, defaults);
        }
        isNew = tree.entries.length === 0;
      }

      const state = {
        sessionId: id,
        tree,
        agent: null,
        controller: null,
        isStreaming: false,
        abortedByReset: false,
        activeRunPromise: null,
        persistChain: Promise.resolve(),
        queueCounts: { steering: 0, followUp: 0 },
        activatedToolNames: new Set(),
        onEvent: null
      };
      rt._sessions.set(id, state);

      if (rt.extensionHost) {
        await rt.extensionHost.emitHook('session_start', {
          sessionId: id,
          tree,
          isNew
        });
      }
      return state;
    },

    /**
     * Retrieve an existing session or initialize a new in-memory SessionTree.
     * @param {string} [sessionId]
     * @returns {Promise<{ sessionId: string, tree: SessionTree }>}
     */
    async getOrCreateSession(sessionId) {
      const state = await invoke('_getSessionState', sessionId);
      return { sessionId: state.sessionId, tree: state.tree };
    },

    /**
     * Create and persist a brand new session.
     * @param {string} [cwd]
     * @param {{ mode?: 'chat' | 'project', workspaceId?: string | null }} [opts]
     */
    async createSession(cwd, opts = {}) {
      await ensureInitialized();
      const sessionId = randomUUID();
      const mode = normalizeOptionalSessionMode(opts?.mode) ?? 'project';
      let workspaceId = null;
      if (mode === 'project') {
        if (opts?.workspaceId === undefined) {
          workspaceId = rt._activeWorkspaceId;
        } else if (opts.workspaceId === null) {
          workspaceId = null;
        } else {
          workspaceId = rt._validateProjectWorkspaceId(opts.workspaceId);
        }
      }
      const sessionCwd = mode === 'chat' ? '' : (cwd || rt._resolveWorkspacePath(workspaceId));
      const tree = SessionTree.create(sessionId, sessionCwd, undefined, { mode, workspaceId });
      await rt.sessionStore.saveTree(tree);

      const state = {
        sessionId,
        tree,
        agent: null,
        controller: null,
        isStreaming: false,
        abortedByReset: false,
        activeRunPromise: null,
        persistChain: Promise.resolve(),
        queueCounts: { steering: 0, followUp: 0 },
        activatedToolNames: new Set(),
        onEvent: null
      };
      rt._sessions.set(sessionId, state);

      if (rt.extensionHost) {
        await rt.extensionHost.emitHook('session_start', {
          sessionId,
          tree,
          isNew: true
        });
      }

      const workspaceName = rt._resolveWorkspaceDisplayName(mode, workspaceId, sessionCwd);
      return { sessionId, mode, workspaceId, workspaceName, tree };
    },

    /**
     * List recent sessions from the configured session store.
     * @param {number} [limit]
     * @param {{ mode?: 'all' | 'chat' | 'project', workspaceId?: string }} [filter]
     */
    async listSessions(limit = 50, filter = {}) {
      await ensureInitialized();
      const items = await rt.sessionStore.listSessions(limit, filter);
      return items.map((item) => {
        const mode = item.mode === 'chat' ? 'chat' : 'project';
        const workspaceId = mode === 'chat' ? null : (item.workspaceId ?? null);
        const workspaceName = rt._resolveWorkspaceDisplayName(mode, workspaceId, item.cwd || '');
        return {
          ...item,
          mode,
          workspaceId,
          workspaceName
        };
      });
    },

    /**
     * Full-text search across persisted session entries (FTS5 trigram + LIKE fallback).
     * @param {string} query
     * @param {{ sessionId?: string, mode?: 'all' | 'chat' | 'project', workspaceId?: string, limit?: number }} [options]
     */
    async searchMessages(query, options = {}) {
      await ensureInitialized();
      if (typeof rt.sessionStore.searchMessages !== 'function') {
        return [];
      }
      const results = await rt.sessionStore.searchMessages(query, options);
      return results.map((item) => {
        const mode = item.mode === 'chat' ? 'chat' : 'project';
        const workspaceId = mode === 'chat' ? null : (item.workspaceId ?? null);
        const workspaceName = rt._resolveWorkspaceDisplayName(mode, workspaceId, item.cwd || '');
        return {
          ...item,
          mode,
          workspaceId,
          workspaceName
        };
      });
    },

    /**
     * Return formatted branch history for a session.
     * @param {string} sessionId
     */
    async getHistory(sessionId) {
      await ensureInitialized();
      const id = String(sessionId || '').trim();
      if (id) {
        const existing = rt._sessions.get(id);
        if (existing) {
          return invoke('_formatHistory', existing.tree);
        }
        const existsInStore = typeof rt.sessionStore.exists === 'function'
          ? await rt.sessionStore.exists(id)
          : null;
        if (existsInStore === false) {
          return invoke('_formatHistory', invoke('_createUnpersistedSessionTree', id));
        }
      }
      const state = await invoke('_getSessionState', sessionId);
      return invoke('_formatHistory', state.tree);
    },

    /**
     * Return the full session tree snapshot.
     * @param {string} sessionId
     */
    async getTree(sessionId) {
      await ensureInitialized();
      const id = String(sessionId || '').trim();
      if (id) {
        const existing = rt._sessions.get(id);
        if (existing) {
          return existing.tree.getTree();
        }
        const existsInStore = typeof rt.sessionStore.exists === 'function'
          ? await rt.sessionStore.exists(id)
          : null;
        if (existsInStore === false) {
          return invoke('_createUnpersistedSessionTree', id).getTree();
        }
      }
      const state = await invoke('_getSessionState', sessionId);
      return state.tree.getTree();
    },

    /**
     * Switch the active branch leaf of a session and persist the updated tree.
     * @param {string} sessionId
     * @param {string | null} leafId
     */
    async branchSession(sessionId, leafId) {
      const state = await invoke('_getSessionState', sessionId);
      if (state.isStreaming) {
        const err = new Error('Cannot switch branch while session is streaming.');
        err.code = 'SESSION_BUSY';
        err.statusCode = 409;
        throw err;
      }
      state.tree.setLeaf(leafId);
      state.agent = null;
      await rt.sessionStore.saveTree(state.tree);
      return invoke('_formatHistory', state.tree);
    },

    /**
     * Fork a session branch at `entryId` into a new independent session.
     * @param {string} sessionId
     * @param {string | null} entryId
     */
    async forkSession(sessionId, entryId) {
      const state = await invoke('_getSessionState', sessionId);
      const newSessionId = randomUUID();
      const forkedTree = state.tree.fork(entryId, newSessionId);
      await rt.sessionStore.saveTree(forkedTree);

      rt._sessions.set(newSessionId, {
        sessionId: newSessionId,
        tree: forkedTree,
        agent: null,
        controller: null,
        isStreaming: false,
        abortedByReset: false,
        activeRunPromise: null,
        persistChain: Promise.resolve(),
        queueCounts: { steering: 0, followUp: 0 },
        activatedToolNames: new Set(),
        onEvent: null
      });

      if (rt.extensionHost) {
        await rt.extensionHost.emitHook('session_start', {
          sessionId: newSessionId,
          tree: forkedTree,
          isNew: false,
          forkedFrom: sessionId
        });
      }

      return invoke('_formatHistory', forkedTree);
    },

    /**
     * Compact older turns on the active branch into a `compaction` entry preserving recent tool pairs.
     * @param {string} sessionId
     * @param {{ keepRecent?: number, summary?: string, useLlm?: boolean }} [options]
     */
    async compactSession(sessionId, { keepRecent = 8, summary, useLlm = true } = {}) {
      const state = await invoke('_getSessionState', sessionId);
      if (state.isStreaming) {
        const err = new Error('Cannot compact while session is streaming.');
        err.code = 'SESSION_BUSY';
        err.statusCode = 409;
        throw err;
      }

      const explicitSummary = typeof summary === 'string' && summary.trim() ? summary.trim() : undefined;
      let finalSummary = explicitSummary;
      let source = explicitSummary ? 'custom' : 'extractive';
      let warning;

      const leafBefore = state.tree.getLeafId();
      if (!finalSummary) {
        const slice = computeCompactionSlice(state.tree, keepRecent);
        if (slice.hasSafeCut && slice.droppedMessages.length > 0) {
          if (useLlm === false) {
            finalSummary = buildExtractiveSummary(slice.droppedMessages, slice.previousSummary);
            source = 'extractive';
          } else {
            const wrappedModel = typeof rt._wrapModelForUsage === 'function'
              ? rt._wrapModelForUsage(rt.model, {
                  sessionId: state.sessionId,
                  modelName: rt.config.openAiModel,
                  source: 'compact'
                })
              : rt.model;
            const llmRes = await summarizeWithLlm({
              model: wrappedModel,
              modelName: rt.config.openAiModel,
              droppedMessages: slice.droppedMessages,
              previousSummary: slice.previousSummary
            });
            if (state.isStreaming || state.abortedByReset || state.tree.getLeafId() !== leafBefore) {
              const err = new Error('Session changed while compaction summary was running.');
              err.code = 'SESSION_BUSY';
              err.statusCode = 409;
              throw err;
            }
            finalSummary = llmRes.summary;
            source = llmRes.source;
            warning = llmRes.warning;
          }
        }
      }

      const entry = state.tree.compact({ keepRecent, summary: finalSummary });
      if (entry) {
        state.agent = null;
        await rt.sessionStore.appendEntry(state.sessionId, entry, { header: state.tree.getHeader() });
        if (rt.extensionHost) {
          await rt.extensionHost.emitHook('session_compact', {
            sessionId: state.sessionId,
            entry,
            tree: state.tree
          });
        }
      }

      const { history, leafId } = invoke('_formatHistory', state.tree);
      return {
        compacted: Boolean(entry),
        entry,
        history,
        leafId,
        source: entry ? source : 'none',
        ...(entry && warning ? { warning } : {})
      };
    },

    /**
     * Manually rename a session, locking its title against automatic LLM updates.
     * @param {string} sessionId
     * @param {string} rawTitle
     * @returns {Promise<{ ok: true, sessionId: string, title: string, titleSource: 'manual' }>}
     */
    async renameSession(sessionId, rawTitle) {
      await ensureInitialized();
      const id = String(sessionId || '').trim();
      if (!id) {
        const err = new Error('sessionId is required.');
        err.statusCode = 400;
        err.code = 'INVALID_SESSION_ID';
        throw err;
      }

      const cleanTitle = normalizeManualTitle(rawTitle, 60);
      if (!cleanTitle) {
        const err = new Error('title must be a non-empty string.');
        err.statusCode = 400;
        err.code = 'INVALID_SESSION_TITLE';
        throw err;
      }

      rt._titleGenInFlight.get(id)?.abort();

      const state = rt._sessions.get(id);
      if (state) {
        state.tree.setTitle(cleanTitle, 'manual');
        if (state.persistChain) {
          await state.persistChain.catch(() => {});
        }
      }

      const res = typeof rt.sessionStore.updateTitle === 'function'
        ? await rt.sessionStore.updateTitle(id, cleanTitle, { source: 'manual', onlyIfAuto: false })
        : { updated: false, reason: 'not_found' };

      if (!res?.updated && res?.reason === 'not_found') {
        const targetState = await invoke('_getSessionState', id);
        targetState.tree.setTitle(cleanTitle, 'manual');
        await rt.sessionStore.saveTree(targetState.tree);
      }

      const emitFn = rt._activeSessionEmit.get(id);
      if (typeof emitFn === 'function') {
        try {
          emitFn({ type: 'session_title', sessionId: id, title: cleanTitle, titleSource: 'manual' });
        } catch {
          // Ignore observer errors.
        }
      }

      return { ok: true, sessionId: id, title: cleanTitle, titleSource: 'manual' };
    },

    /**
     * Schedule non-blocking LLM session title summarization for sessions whose titleSource is still `'auto'`.
     * Never throws or disrupts an active turn.
     * @param {{ sessionId?: string, state?: any, userText?: string, attachments?: Array<any> }} [params]
     * @returns {Promise<void> | null}
     */
    _scheduleAutoSessionTitle({ sessionId, state, userText = '', attachments = [] } = {}) {
      if (!rt._autoTitleEnabled || rt._closed) return null;
      if (!sessionId || !state || state.abortedByReset) return null;
      if (rt._titleGenInFlight.has(sessionId)) return null;
      if (state.tree?.getTitleSource?.() !== 'auto') return null;
      if (!rt.model || typeof rt.model.stream !== 'function') return null;
      if (
        rt.model instanceof ModelClient &&
        !rt.model.apiKey &&
        !isLoopbackBaseUrl(rt.model.baseUrl)
      ) {
        return null;
      }

      const fallbackAttachmentNames = Array.isArray(attachments)
        ? attachments
            .map((att) => (typeof att === 'string' ? att : att?.name || att?.fileName || ''))
            .map((name) => String(name || '').trim())
            .filter(Boolean)
        : [];
      const fallbackUserText = typeof userText === 'string' ? userText.trim() : String(userText ?? '').trim();

      const extracted = extractFirstUserSummaryInput(state.tree) || { userText: '', attachmentNames: [] };
      const extractedText = typeof extracted.userText === 'string' ? extracted.userText.trim() : '';
      const extractedAttachments = Array.isArray(extracted.attachmentNames)
        ? extracted.attachmentNames.map((name) => String(name || '').trim()).filter(Boolean)
        : [];

      const input = (extractedText || extractedAttachments.length > 0)
        ? { userText: extractedText, attachmentNames: extractedAttachments }
        : { userText: fallbackUserText, attachmentNames: fallbackAttachmentNames };

      if (!input.userText && input.attachmentNames.length === 0) {
        return null;
      }

      const titleController = new AbortController();
      rt._titleGenInFlight.set(sessionId, titleController);

      /** @type {Promise<void>} */
      let task;
      task = (async () => {
        await Promise.resolve();
        try {
          if (
            rt._closed ||
            titleController.signal.aborted ||
            state.abortedByReset ||
            state.tree?.getTitleSource?.() !== 'auto'
          ) {
            return;
          }

          const generated = await generateSessionTitle({
            model: rt.model,
            userText: input.userText,
            attachmentNames: input.attachmentNames,
            signal: titleController.signal,
            timeoutMs: 15000
          });

          if (
            !generated ||
            rt._closed ||
            titleController.signal.aborted ||
            state.abortedByReset ||
            state.tree?.getTitleSource?.() !== 'auto'
          ) {
            return;
          }

          if (state.persistChain) {
            await state.persistChain.catch(() => {});
          }

          if (
            rt._closed ||
            titleController.signal.aborted ||
            state.abortedByReset ||
            state.tree?.getTitleSource?.() !== 'auto'
          ) {
            return;
          }

          const res = typeof rt.sessionStore.updateTitle === 'function'
            ? await rt.sessionStore.updateTitle(sessionId, generated, { source: 'llm', onlyIfAuto: true })
            : null;

          if (
            res?.updated &&
            !rt._closed &&
            !titleController.signal.aborted &&
            !state.abortedByReset &&
            state.tree?.getTitleSource?.() === 'auto'
          ) {
            const finalTitle = typeof res.title === 'string' && res.title ? res.title : generated;
            state.tree.setTitle(finalTitle, 'llm');
            const emitFn = rt._activeSessionEmit.get(sessionId);
            if (typeof emitFn === 'function') {
              try {
                emitFn({ type: 'session_title', sessionId, title: finalTitle, titleSource: 'llm' });
              } catch {
                // Ignore observer errors.
              }
            }
          }
        } catch {
          // Swallow all errors silently — auto-title must never crash a turn.
        } finally {
          if (rt._titleGenInFlight.get(sessionId) === titleController) {
            rt._titleGenInFlight.delete(sessionId);
          }
          rt._pendingTitleTasks.delete(task);
        }
      })();

      rt._pendingTitleTasks.add(task);
      return task;
    },

    /**
     * Update session metadata (`pinned`, `archived`, `tags`).
     * @param {string} sessionId
     * @param {{ pinned?: boolean, archived?: boolean, tags?: string[] }} patch
     */
    async updateSessionMeta(sessionId, patch = {}) {
      await ensureInitialized();
      const id = String(sessionId || '').trim();
      if (!id) {
        const err = new Error('sessionId is required.');
        err.statusCode = 400;
        err.code = 'INVALID_SESSION_ID';
        throw err;
      }
      const cleanPatch = {};
      if (patch.pinned !== undefined) cleanPatch.pinned = Boolean(patch.pinned);
      if (patch.archived !== undefined) cleanPatch.archived = Boolean(patch.archived);
      if (patch.tags !== undefined) {
        cleanPatch.tags = Array.isArray(patch.tags) ? patch.tags : [];
      }

      const state = rt._sessions.get(id);
      if (state) {
        state.tree.setMeta(cleanPatch);
        if (state.persistChain) {
          await state.persistChain.catch(() => {});
        }
      }

      if (typeof rt.sessionStore.updateSessionMeta === 'function') {
        const res = await rt.sessionStore.updateSessionMeta(id, cleanPatch);
        if (!res?.updated && res?.reason === 'not_found') {
          if (!state) {
            const err = new Error(`Session not found: ${id}`);
            err.statusCode = 404;
            err.code = 'SESSION_NOT_FOUND';
            throw err;
          }
          await rt.sessionStore.saveTree(state.tree);
          return { ok: true, sessionId: id, ...state.tree.getMeta() };
        }
        return {
          ok: true,
          sessionId: id,
          pinned: Boolean(res.pinned),
          archived: Boolean(res.archived),
          tags: Array.isArray(res.tags) ? res.tags : []
        };
      }

      const targetState = await invoke('_getSessionState', id);
      const meta = targetState.tree.setMeta(cleanPatch);
      await rt.sessionStore.saveTree(targetState.tree);
      return { ok: true, sessionId: id, ...meta };
    },

    /**
     * Permanently delete a session and clean up in-memory state.
     * Rejects with HTTP 409 if the session is actively streaming unless `force: true`.
     * @param {string} sessionId
     * @param {{ force?: boolean }} [options]
     * @returns {Promise<{ ok: true, deleted: boolean, sessionId: string }>}
     */
    async deleteSession(sessionId, { force = false } = {}) {
      await ensureInitialized();
      const id = String(sessionId || '').trim();
      if (!id) {
        const err = new Error('sessionId is required.');
        err.statusCode = 400;
        err.code = 'INVALID_SESSION_ID';
        throw err;
      }

      const state = rt._sessions.get(id);
      if (state?.isStreaming && !force) {
        const err = new Error('Cannot delete a session while it is actively streaming.');
        err.statusCode = 409;
        err.code = 'SESSION_BUSY';
        throw err;
      }

      const hadInMemory = Boolean(state);
      rt._titleGenInFlight.get(id)?.abort();
      rt.permissionManager.cancelSessionPending(id);
      rt.permissionManager.clearSessionApprovals(id);
      rt._sessionTraces.delete(id);

      if (state) {
        state.abortedByReset = true;
        if (state.isStreaming) {
          state.controller?.abort(new DOMException('Session deleted', 'AbortError'));
          state.agent?.abort();
        }
        const pending = [state.activeRunPromise, state.persistChain].filter(Boolean);
        if (pending.length > 0) {
          await Promise.allSettled(pending);
        }
        if (rt._sessions.get(id) === state) {
          rt._sessions.delete(id);
        }
      }

      let deletedInStore = false;
      if (typeof rt.sessionStore.deleteSession === 'function') {
        const res = await rt.sessionStore.deleteSession(id);
        deletedInStore = Boolean(res?.deleted);
      } else {
        const existed = typeof rt.sessionStore.exists === 'function'
          ? await rt.sessionStore.exists(id)
          : false;
        await rt.sessionStore.clearSession(id);
        deletedInStore = existed;
      }

      return { ok: true, deleted: deletedInStore || hadInMemory, sessionId: id };
    },

    /**
     * Export a session's active branch to `'markdown' | 'html' | 'jsonl'` (redacted Codex rollout).
     * @param {string} sessionId
     * @param {{ format?: 'markdown' | 'md' | 'html' | 'jsonl', includeThinking?: boolean, includeTools?: boolean, fullTree?: boolean }} [options]
     */
    async exportSession(sessionId, {
      format = 'markdown',
      includeThinking = false,
      includeTools = true,
      fullTree = false
    } = {}) {
      await ensureInitialized();
      const id = String(sessionId || '').trim();
      if (!id) {
        const err = new Error('sessionId is required.');
        err.statusCode = 400;
        err.code = 'INVALID_SESSION_ID';
        throw err;
      }

      const existsInMemory = rt._sessions.has(id);
      const existsInStore = typeof rt.sessionStore.exists === 'function'
        ? await rt.sessionStore.exists(id)
        : true;
      if (!existsInMemory && existsInStore === false) {
        const err = new Error(`Session not found: ${id}`);
        err.statusCode = 404;
        err.code = 'SESSION_NOT_FOUND';
        throw err;
      }

      const state = await invoke('_getSessionState', id);
      const header = state.tree.getHeader();
      const title = state.tree.getTitle();
      const entries = fullTree ? state.tree.getTree().entries : state.tree.getBranch();
      const codexPolicy = mapPermissionToCodexPolicy(rt.permissionManager?.getMode?.() || 'ask');

      return exportSessionTranscript({
        sessionId: id,
        title,
        header,
        entries,
        format,
        includeThinking: Boolean(includeThinking),
        includeTools: includeTools !== false,
        sandboxMode: codexPolicy.sandboxMode,
        approvalPolicy: codexPolicy.approvalPolicy
      });
    },

    /**
     * Clear a session from storage and evict its in-memory state.
     * @param {string} sessionId
     * @returns {Promise<{ ok: true }>}
     */
    async resetSession(sessionId) {
      await ensureInitialized();
      const id = String(sessionId || '').trim();
      if (!id) return { ok: true };

      rt._titleGenInFlight.get(id)?.abort();
      rt.permissionManager.cancelSessionPending(id);
      rt.permissionManager.clearSessionApprovals(id);
      rt._sessionTraces.delete(id);

      const state = rt._sessions.get(id);
      if (state) {
        state.abortedByReset = true;
        if (state.isStreaming) {
          state.controller?.abort(new DOMException('Session reset', 'AbortError'));
          state.agent?.abort();
        }
        const pending = [state.activeRunPromise, state.persistChain].filter(Boolean);
        if (pending.length > 0) {
          await Promise.allSettled(pending);
        }
        if (rt._sessions.get(id) === state) {
          rt._sessions.delete(id);
        }
      }

      await rt.sessionStore.clearSession(id);
      return { ok: true };
    },

    /**
     * Compute a token-usage breakdown across prompt, context files, memory, tools, and messages.
     * @param {string} sessionId
     */
    async getContextBreakdown(sessionId) {
      await ensureInitialized();
      const id = String(sessionId || '').trim() || 'default';
      let tree;
      let activatedNames = null;
      const existing = rt._sessions.get(id);
      if (existing) {
        tree = existing.tree;
        activatedNames = existing.activatedToolNames || null;
      } else {
        const existsInStore = typeof rt.sessionStore.exists === 'function'
          ? await rt.sessionStore.exists(id)
          : null;
        tree = existsInStore === false
          ? invoke('_createUnpersistedSessionTree', id)
          : await rt.sessionStore.load(id);
      }

      const header = tree.getHeader?.() || {};
      const sessionMode = header.mode === 'chat' ? 'chat' : 'project';
      const modelMeta = rt.usageTracker.getModelMeta(rt.config.openAiModel);
      const contextWindowTokens = Number(modelMeta?.contextWindowTokens ?? rt.config.contextWindowTokens) || 128000;

      const rawPrompt = sessionMode === 'chat' ? rt._chatSystemPrompt : rt.systemPrompt;
      const memoryBlockText = rt.memoryStore ? formatMemoriesPromptSection(rt.memoryStore) : '';
      const contextFilesText = sessionMode === 'chat'
        ? ''
        : rt.contextFiles.map((f) => String(f?.content || '')).filter(Boolean).join('\n\n');

      let activeToolsList = [];
      let deferredToolsList = [];
      if (sessionMode === 'chat') {
        activeToolsList = rt._chatHookedTools;
        deferredToolsList = [];
      } else {
        const baseActive = rt._activeProjectHookedTools.length > 0
          ? rt._activeProjectHookedTools
          : rt._hookedTools;
        const activeNameSet = new Set(baseActive.map((t) => t.name));
        activeToolsList = [...baseActive];
        if (activatedNames && activatedNames.size > 0) {
          for (const name of activatedNames) {
            if (activeNameSet.has(name)) continue;
            const tool = rt._hookedToolMap.get(name);
            if (tool) {
              activeNameSet.add(name);
              activeToolsList.push(tool);
            }
          }
        }
        deferredToolsList = rt._deferredTools.filter((t) => !activeNameSet.has(t.name));
      }

      return calculateContextBreakdown({
        sessionId: id,
        tree,
        contextWindowTokens,
        rawPrompt,
        memoryBlockText,
        contextFilesText,
        activeToolsList,
        deferredToolsList
      });
    }
  };

  return service;
}
