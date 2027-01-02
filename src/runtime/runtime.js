// Layer 3: AgentRuntime — integrates config, AI client, agent core, JSONL session tree/store,
// AGENTS.md prompt loading, uploads/vision hydration, and modular tools/extensions.
import path from 'node:path';
import { loadConfig } from '../config.js';
import { createUserMessage } from '../ai/types.js';
import { ModelClient, isLoopbackBaseUrl } from '../ai/model-client.js';
import { fetchRemoteEmbedding } from './memory-semantic.js';
import { createCompactingTransform } from '../core/context.js';
import { createSessionStore, SqliteSessionStore } from './session-store.js';
import { openAppDatabase } from './sqlite-db.js';
import { createMemoryRepository, createRenderJobStore } from './sqlite-store.js';
import {
  PERMISSION_MODES,
  READ_ONLY_TOOLS,
  createPermissionManager
} from './permissions.js';
import { createCheckpointStore } from './checkpoints.js';
import { createProcessManager } from './process-manager.js';
import { SESSION_WORK_MODES, createPlanTodoManager } from './plan-todo.js';
import { createMcpManager } from './mcp-client.js';
import { findRipgrepBinary } from '../tools/pack-coding.js';
import { resolveSearchProvider } from '../tools/pack-web.js';
import { DEFAULT_CDP_ENDPOINT, createCdpManager } from '../tools/pack-cdp.js';
import { createUsageTracker } from './usage-tracker.js';
import { sealSecret, openSecret } from './secret-box.js';
import { createLspManager } from './lsp-client.js';
import { createWorktreeManager } from './worktree-manager.js';
import { createBestOfNManager } from './best-of-n.js';
import { createChatArenaManager } from './chat-arena.js';
import { createPlaybookStore } from './playbooks.js';
import { createKnowledgeStudio } from './knowledge-studio.js';
import { createLifeHub } from './life-hub.js';
import { createRoundtableManager } from './roundtable.js';
import { createMindMapStore } from './mindmap-store.js';
import { createLedgerStore, LEDGER_CATEGORIES } from './toolbox-ledger.js';
import {
  clusterMemories,
  findSemanticDuplicates,
  buildMemoryExportPayload,
  planMemoryImport
} from './memory-atlas.js';
import { createPromptLibrary } from './prompt-library.js';
import { runHealthDoctor } from './health-doctor.js';
import { analyzeArchitectureGraph } from './arch-graph.js';
import { indexWorkspaceSymbols } from './symbol-index.js';
import { createTools } from '../tools/index.js';
import { createExtensionManager } from './extension-loader.js';
import { createTerminalSessionManager } from './terminal-session.js';
import { executeRunStream } from './run-stream.js';
import { parseUnifiedDiffHunks, applySingleHunkRevert, applySingleHunkForward } from './hunk-patcher.js';
import {
  createAutomationManager,
  probeOptionalRuntimeCapabilities
} from './automation.js';
import {
  recordTraceInMap,
  getTracesFromMap,
  clearTracesInMap
} from './redaction-trace.js';
import { resolveCompactMaxTokens } from './context-metrics.js';
import {
  META_PERMISSION_MODE_KEY,
  META_WEB_SEARCH_CONFIG_KEY,
  META_CDP_CONFIG_KEY,
  META_RUNTIME_SETTINGS_KEY,
  SEARCH_PROVIDER_SET,
  normalizeThinkingLevel,
  clampMaxToolRounds,
  readMetaJson,
  writeMetaJson,
  normalizeValidatedCdpEndpoint,
  buildPublicSearchConfig,
  applySearchConfigPatch,
  applyRuntimeSettingsPatch
} from './runtime-settings.js';
import {
  APP_ROOT_WORKSPACE_ID,
  META_WORKSPACES_KEY,
  META_ACTIVE_WORKSPACE_KEY,
  isExistingDirectory,
  sameFsPath,
  assertAbsoluteLocalPath,
  validateWorkspaceName,
  validateWorkspaceAlias,
  matchWorkspaceForPath,
  resolveWorkspaceDisplayName,
  validateProjectWorkspaceId,
  loadWorkspaceStateFromMeta,
  formatWorkspacesState,
  prepareNewWorkspaceDirectory,
  prepareOpenWorkspaceTarget,
  cleanupEmptyWorkspaceDir,
  readWorkspaceFallbackFile,
  writeWorkspaceFallbackFile
} from './workspace-manager.js';
import { createModelService } from './services/model-service.js';
import { createSessionService } from './services/session-service.js';
import { createToolRuntimeService } from './services/tool-runtime.js';

/**
 * @typedef {Object} SessionState
 * @property {string} sessionId
 * @property {SessionTree} tree
 * @property {Agent | null} agent
 * @property {AbortController | null} controller
 * @property {boolean} isStreaming
 * @property {boolean} abortedByReset
 * @property {Promise<any> | null} activeRunPromise
 * @property {Promise<void>} persistChain
 * @property {{ steering: number, followUp: number }} queueCounts
 * @property {Set<string>} activatedToolNames
 * @property {((event: Record<string, any>) => void) | null} onEvent
 */

/**
 * Stateful runtime tying together all three pi-inspired layers.
 */
export class AgentRuntime {
  /**
   * @param {Object} [options]
   * @param {Partial<import('../config.js').AppConfig>} [options.config]
   * @param {{ stream: (opts: any) => AsyncIterable<any>, setModel?: (m: string) => void, setReasoningEffort?: (l: string) => void } | null} [options.model]
   * @param {any} [options.sessionStore]
   * @param {string} [options.workspaceRoot]
   * @param {string} [options.appRoot]
   * @param {'all' | string | string[]} [options.enabledPacks]
   * @param {Array<(api: any) => void>} [options.extensions]
   * @param {boolean} [options.includeLegacyAliases]
   * @param {string} [options.thinkingLevel]
   * @param {boolean} [options.autoTitle]
   */
  constructor(options = {}) {
    this.config = options.config ? loadConfig(options.config) : loadConfig();
    this.workspaceRoot = path.resolve(options.workspaceRoot ?? this.config.workspaceRoot ?? process.cwd());
    this.appRoot = path.resolve(options.appRoot ?? this.workspaceRoot);
    this._defaultWorkspacesParent = path.join(this.appRoot, 'workspaces');
    /** @type {Array<{ id: string, name: string, path: string, createdAt: string, lastUsedAt: string }>} */
    this._workspaces = [];
    this._activeWorkspaceId = APP_ROOT_WORKSPACE_ID;
    this._workspaceSwitching = false;
    this._contextRebuildChain = Promise.resolve();
    this.enabledPacks = options.enabledPacks ?? this.config.enabledToolPacks ?? 'all';
    this.extensions = Array.isArray(options.extensions) ? options.extensions : [];
    this.includeLegacyAliases = options.includeLegacyAliases ?? true;

    this.thinkingLevel = normalizeThinkingLevel(
      options.thinkingLevel ?? this.config.thinkingLevel ?? process.env.THINKING_LEVEL,
      'off'
    );
    /** @type {Set<string>} */
    this._customModels = new Set();
    /** @type {Array<{ id: string, name: string, baseUrl: string, model: string, apiKey: string, createdAt: string, updatedAt: string }>} */
    this._modelProfiles = [];
    /** @type {string | null} */
    this._activeProfileId = null;
    this._envBaseUrl = this.config.openAiBaseUrl;
    this._envApiKey = this.config.openAiApiKey;

    const VALID_INIT_PROTOCOLS = new Set(['chat_completions', 'responses', 'anthropic_messages', 'gemini_native']);
    this._apiProtocol = VALID_INIT_PROTOCOLS.has(options.config?.apiProtocol)
      ? options.config.apiProtocol
      : 'chat_completions';
    this._modelRouting = { researchProfileId: null, workerProfileId: null, utilityProfileId: null };
    this._dockerSandbox = { enabled: false, image: 'node:22-slim', networkDisabled: true, readOnlyRoot: false };
    /** @type {Map<string, any>} */
    this._activeSubagents = new Map();
    this.terminalSessions = createTerminalSessionManager({
      getWorkspaceRoot: () => this.workspaceRoot
    });
    this.extensionManager = createExtensionManager({
      appRoot: this.appRoot,
      getWorkspaceRoot: () => this.workspaceRoot,
      readMetaJson: (key, fallback) => this._readMetaJson(key, fallback),
      writeMetaJson: (key, value) => this._writeMetaJson(key, value)
    });
    this._execPolicyRules = [];

    this.model = options.model ?? new ModelClient({
      apiKey: this.config.openAiApiKey,
      baseUrl: this.config.openAiBaseUrl,
      model: this.config.openAiModel,
      reasoningEffort: this.thinkingLevel,
      apiProtocol: this._apiProtocol
    });
    if (typeof this.model?.setReasoningEffort === 'function') {
      this.model.setReasoningEffort(this.thinkingLevel);
    }

    this._resolvedSessionDir = path.resolve(this.appRoot, this.config.sessionDir || '.agent-sessions');
    this.outputDir = path.resolve(this.workspaceRoot, this.config.outputDir || 'outputs');
    this.outputDirLabel = (path.relative(this.workspaceRoot, this.outputDir) || this.outputDir).replace(/\\/g, '/');
    const requestedStore = options.sessionStore
      ? (options.sessionStore instanceof SqliteSessionStore ? 'sqlite' : 'jsonl')
      : (this.config.sessionStore === 'jsonl' ? 'jsonl' : 'sqlite');
    this.sessionStoreMode = requestedStore;
    this._ownsDb = false;
    /** @type {ReturnType<typeof openAppDatabase> | null} */
    this.dbHandle = null;

    if (options.sessionStore) {
      this.sessionStore = options.sessionStore;
      this.dbHandle = typeof options.sessionStore.getDbHandle === 'function'
        ? options.sessionStore.getDbHandle()
        : null;
    } else if (this.sessionStoreMode === 'sqlite') {
      this.dbHandle = openAppDatabase({
        dbPath: this.config.sqliteDbPath || undefined,
        workspaceRoot: this.appRoot,
      });
      this._ownsDb = true;
      this.sessionStore = createSessionStore({
        mode: 'sqlite',
        db: this.dbHandle,
        sessionDir: this._resolvedSessionDir,
        cwd: this.appRoot,
        workspaceRoot: this.appRoot,
      });
    } else {
      this.sessionStore = createSessionStore({
        mode: 'jsonl',
        sessionDir: this._resolvedSessionDir,
        cwd: this.appRoot,
      });
    }

    this.memoryStore = this.dbHandle ? createMemoryRepository(this.dbHandle) : null;
    this.promptLibrary = createPromptLibrary({ dbHandle: this.dbHandle });
    this.playbookStore = createPlaybookStore({ dbHandle: this.dbHandle });
    this.knowledgeStudio = createKnowledgeStudio({ dbHandle: this.dbHandle });
    this.lifeHub = createLifeHub({ dbHandle: this.dbHandle });
    this.mindMapStore = createMindMapStore({ dbHandle: this.dbHandle });
    this.ledgerStore = createLedgerStore({ dbHandle: this.dbHandle });
    this.roundtable = createRoundtableManager({
      dbHandle: this.dbHandle,
      resolveModelClient: async () => ({
        client: this.model,
        modelName: this.model?.model || this.config.openAiModel
      })
    });
    this.renderJobStore = this.dbHandle ? createRenderJobStore(this.dbHandle) : null;
    this.permissionManager = createPermissionManager({
      initialMode: this.config.permissionMode || 'auto',
    });
    this.checkpointStore = createCheckpointStore({ dbHandle: this.dbHandle });
    this.processManager = createProcessManager();
    this.planTodoManager = createPlanTodoManager({ dbHandle: this.dbHandle });
    this.mcpManager = createMcpManager({
      dbHandle: this.dbHandle,
      onToolsChanged: () => this._scheduleMcpContextRebuild()
    });
    this.usageTracker = createUsageTracker({
      dbHandle: this.dbHandle,
      defaultContextWindow: this.config.contextWindowTokens
    });
    this._lspWorkspaceRoot = this.workspaceRoot;
    this.lspManager = createLspManager({ workspaceRoot: this.workspaceRoot });
    this.worktreeManager = createWorktreeManager({
      storageRoot: path.join(this.appRoot, '.agent-data'),
      ...(this.config.gitPath ? { gitPath: this.config.gitPath } : {})
    });
    this.automationManager = createAutomationManager({
      dbHandle: this.dbHandle,
      onTriggerTask: (task) => this._handleScheduledTask(task)
    });
    this._webSearchConfig = {
      provider: 'auto',
      tavilyApiKey: '',
      braveApiKey: '',
      serperApiKey: '',
      searxngUrl: ''
    };
    this._cdpConfig = {
      endpoint: DEFAULT_CDP_ENDPOINT,
      allowInChat: false,
      allowNonLoopback: false
    };
    this.cdpManager = createCdpManager({
      getConfig: () => this._getEffectiveCdpConfig(),
      uploadsRoot: this.appRoot
    });
    /** @type {Map<string, { id: string, sessionId: string, workspaceRoot: string, label: string }>} */
    this._activeCheckpoints = new Map();
    /** @type {Map<string, (event: Record<string, any>) => void>} */
    this._activeSessionEmit = new Map();
    /** @type {WeakSet<object>} */
    this._approvedSubagentCtxs = new WeakSet();
    /** @type {Map<string, Array<Record<string, any>>>} */
    this._sessionTraces = new Map();
    this._deferredToolsEnabled = options.config?.deferredToolsEnabled !== undefined
      ? Boolean(options.config.deferredToolsEnabled)
      : true;
    /** @type {string | null} */
    this._lastActiveSessionId = null;
    /** @type {Array<{ path: string, dir: string, content: string }>} */
    this.contextFiles = [];
    /** @type {import('./extensions.js').ToolRegistry | null} */
    this.toolRegistry = null;
    /** @type {import('./extensions.js').ExtensionHost | null} */
    this.extensionHost = null;
    /** @type {Array<any>} */
    this.tools = [];
    /** @type {Array<any>} */
    this._hookedTools = [];
    /** @type {Map<string, any>} */
    this._hookedToolMap = new Map();
    /** @type {Array<any>} */
    this._activeProjectTools = [];
    /** @type {Array<any>} */
    this._activeProjectHookedTools = [];
    /** @type {Array<any>} */
    this._deferredTools = [];
    /** @type {Set<string>} */
    this._deferredToolNames = new Set();
    /** @type {Map<string, string>} */
    this._toolPackMap = new Map();
    /** @type {Array<any>} */
    this._chatHookedTools = [];
    /** @type {string[]} */
    this.resolvedEnabledPacks = [];
    this.systemPrompt = this.config.systemPrompt || '';
    this._chatSystemPrompt = this.config.systemPrompt || '';

    this._compactingTransform = createCompactingTransform({
      maxMessages: this.config.maxContextMessages,
      keepRecent: this.config.keepRecentMessages,
      maxTokens: resolveCompactMaxTokens(this.config.contextWindowTokens, this.config.compactTokenThreshold)
    });

    this._autoTitleEnabled = options.autoTitle !== undefined
      ? Boolean(options.autoTitle)
      : (options.model === undefined && String(process.env.AUTO_SESSION_TITLE ?? '1').trim() !== '0');
    /** @type {Map<string, AbortController>} */
    this._titleGenInFlight = new Map();
    /** @type {Set<Promise<void>>} */
    this._pendingTitleTasks = new Set();

    /** @type {Map<string, SessionState>} */
    this._sessions = new Map();
    /** @type {Map<string, Promise<SessionState>>} */
    this._sessionLoadPromises = new Map();
    this._initialized = false;
    /** @type {Promise<this> | null} */
    this._initPromise = null;
    this._closed = false;

    this.modelService = createModelService(this);
    this.sessionService = createSessionService(this);
    this.toolRuntime = createToolRuntimeService(this);
    this.bestOfNManager = createBestOfNManager({
      getWorkspaceRoot: () => this.workspaceRoot,
      getWorktreeManager: () => this.worktreeManager,
      resolveModel: (profileId) => this.resolveModelForRole('worker', profileId),
      getToolsForCwd: (targetCwd) => this.toolRuntime.buildIsolatedWorktreeTools(targetCwd),
      getThinkingLevel: () => this.thinkingLevel,
      getPermissionCheck: () => async (toolName, args, ctx) => {
        const sid = ctx?.sessionId ?? this._lastActiveSessionId;
        return this.permissionManager.checkAndAwaitApproval({
          sessionId: sid,
          toolName,
          args,
          planMode: false,
          signal: ctx?.signal
        });
      }
    });
    this.chatArena = createChatArenaManager({
      dbHandle: this.dbHandle,
      getSessionMessages: async (sessionId) => {
        const id = typeof sessionId === 'string' ? sessionId.trim() : '';
        if (!id) return [];
        const existsInMemory = this._sessions.has(id);
        const existsInStore = typeof this.sessionStore?.exists === 'function'
          ? await this.sessionStore.exists(id)
          : false;
        if (!existsInMemory && !existsInStore) return [];
        const state = await this.sessionService._getSessionState(id);
        return state.tree.buildContext().messages;
      },
      resolveModelClient: async (slot = {}) => {
        const profileId = typeof slot?.profileId === 'string' ? slot.profileId.trim() : '';
        const explicitModel = typeof slot?.model === 'string' ? slot.model.trim() : '';
        if (profileId && Array.isArray(this._modelProfiles)) {
          const profile = this._modelProfiles.find((p) => p && p.id === profileId);
          if (profile) {
            return {
              client: this.resolveModelForRole('research', profileId),
              modelName: explicitModel || profile.model
            };
          }
        }
        if (explicitModel && explicitModel !== this.config.openAiModel && this.model instanceof ModelClient) {
          return {
            client: new ModelClient({
              apiKey: this.config.openAiApiKey,
              baseUrl: this.config.openAiBaseUrl,
              model: explicitModel,
              temperature: this.config.temperature,
              reasoningEffort: slot?.thinkingLevel || this.thinkingLevel,
              apiProtocol: this._apiProtocol
            }),
            modelName: explicitModel
          };
        }
        return {
          client: this.model,
          modelName: explicitModel || this.model?.model || this.config.openAiModel
        };
      },
      getReadOnlyTools: () => (this._hookedTools || []).filter((t) => READ_ONLY_TOOLS.has(t?.name)),
      getSystemPrompt: async ({ sessionId } = {}) => {
        const id = typeof sessionId === 'string' ? sessionId.trim() : '';
        if (id) {
          const meta = await this.sessionService.getSessionMeta(id);
          if (meta?.mode === 'chat') return this._chatSystemPrompt || this.systemPrompt || '';
        }
        return this.systemPrompt || '';
      },
      commitWinnerToSession: async (sessionId, messages = []) => {
        const id = typeof sessionId === 'string' ? sessionId.trim() : '';
        if (!id || !Array.isArray(messages) || messages.length === 0) {
          return { committed: false };
        }
        const state = await this.sessionService._getSessionState(id);
        if (state.isStreaming) {
          const err = new Error('Target session is currently streaming.');
          err.statusCode = 409;
          err.code = 'SESSION_STREAMING';
          throw err;
        }
        for (const msg of messages) {
          state.tree.appendMessage(msg);
        }
        state.persistChain = (state.persistChain || Promise.resolve())
          .then(() => this.sessionStore.saveTree(state.tree));
        await state.persistChain;
        return {
          committed: true,
          sessionId: state.sessionId,
          leafId: state.tree.getLeafId(),
          appended: messages.length
        };
      }
    });
  }

  /**
   * Initialize local JSONL session store, AGENTS.md context files,
   * modular tools/extensions, and the assembled system prompt.
   * Idempotent: safe to call multiple times.
   * @returns {Promise<this>}
   */
  async init() {
    if (this._initialized) return this;
    if (this._initPromise) return this._initPromise;

    this._initPromise = (async () => {
      await this.sessionStore.init();

      if (
        typeof this.sessionStore.migrateFromJsonlDir === 'function' &&
        !this.sessionStore.hasMigratedJsonl?.()
      ) {
        try {
          const mig = await this.sessionStore.migrateFromJsonlDir(this._resolvedSessionDir);
          if (mig?.imported > 0 || mig?.errors?.length > 0) {
            console.log(
              `[runtime] Migrated ${mig.imported} JSONL session(s) into SQLite (skipped=${mig.skipped}, errors=${mig.errors.length}).`
            );
          }
        } catch (error) {
          console.warn(`[runtime] JSONL migration warning: ${error?.message || error}`);
        }
      }

      this._loadPersistedModelState();
      this._loadPersistedWorkspaceState();
      this._loadPersistedPermissionMode();
      this._loadPersistedWebSearchConfig();
      this._loadPersistedCdpConfig();
      this._loadPersistedRuntimeSettings();
    this.extensionManager?.reloadPersisted?.();
      await this._rebuildWorkspaceContext();

      this._initialized = true;
      return this;
    })();

    try {
      return await this._initPromise;
    } catch (error) {
      this._initPromise = null;
      throw error;
    }
  }

  // --- Tool runtime & workspace context facades (delegated to this.toolRuntime) ---
  _buildWorkspaceContext(targetRoot, options) { return this.toolRuntime._buildWorkspaceContext(targetRoot, options); }
  _commitWorkspaceContext(built) { return this.toolRuntime._commitWorkspaceContext(built); }
  _runWithContextRebuildLock(fn) { return this.toolRuntime._runWithContextRebuildLock(fn); }
  _rebuildWorkspaceContext(targetRoot) { return this.toolRuntime._rebuildWorkspaceContext(targetRoot); }
  _scheduleMcpContextRebuild() { return this.toolRuntime._scheduleMcpContextRebuild(); }

  /** @returns {Promise<void>} */
  async _ensureInitialized() {
    if (!this._initialized) {
      await this.init();
    }
  }

  _buildHookedTools(registry, host) { return this.toolRuntime._buildHookedTools(registry, host); }

  // --- Session lifecycle facades (delegated to this.sessionService) ---
  _formatHistory(tree) { return this.sessionService._formatHistory(tree); }

  _resolveWorkspaceDisplayName(mode, workspaceId, cwd = '') {
    return resolveWorkspaceDisplayName(this._workspaces, mode, workspaceId, cwd);
  }

  _getSessionMetaFromTree(tree) { return this.sessionService._getSessionMetaFromTree(tree); }

  _validateProjectWorkspaceId(rawWorkspaceId) {
    return validateProjectWorkspaceId(this._workspaces, rawWorkspaceId);
  }

  _resolveWorkspacePath(workspaceId) {
    if (workspaceId === APP_ROOT_WORKSPACE_ID) return this.appRoot;
    if (workspaceId) {
      const found = this._workspaces.find((ws) => ws.id === workspaceId);
      if (found?.path) return found.path;
    }
    return this.workspaceRoot;
  }

  _createUnpersistedSessionTree(sessionId, defaults) { return this.sessionService._createUnpersistedSessionTree(sessionId, defaults); }
  getSessionMeta(sessionId) { return this.sessionService.getSessionMeta(sessionId); }
  _getSessionState(sessionId, defaults) { return this.sessionService._getSessionState(sessionId, defaults); }
  getOrCreateSession(sessionId) { return this.sessionService.getOrCreateSession(sessionId); }
  createSession(cwd, opts) { return this.sessionService.createSession(cwd, opts); }
  listSessions(limit, filter) { return this.sessionService.listSessions(limit, filter); }
  searchMessages(query, options) { return this.sessionService.searchMessages(query, options); }

  /**
   * List persisted cross-session long-term memories.
   * @param {{ category?: string, limit?: number }} [options]
   */
  async listMemories(options = {}) {
    await this._ensureInitialized();
    if (!this.memoryStore) return [];
    return this.memoryStore.list(options);
  }

  discoverLocalModels() { return this.modelService.discoverLocalModels(); }

  /**
   * Search persisted cross-session long-term memories (hybrid lexical + semantic).
   * @param {string} query
   * @param {{ category?: string, limit?: number, hybrid?: boolean }} [options]
   */
  async searchMemories(query, options = {}) {
    await this._ensureInitialized();
    if (!this.memoryStore) return [];
    if (options.hybrid !== false && typeof this.memoryStore.searchHybrid === 'function') {
      let queryEmbedding = null;
      if (this.config?.embeddingModel && this.model instanceof ModelClient && (this.model.apiKey || isLoopbackBaseUrl(this.model.baseUrl))) {
        const emb = await fetchRemoteEmbedding(query, {
          baseUrl: this.model.baseUrl,
          apiKey: this.model.apiKey,
          model: this.config.embeddingModel
        });
        if (emb?.vector) queryEmbedding = emb.vector;
      }
      return this.memoryStore.searchHybrid(query, { ...options, queryEmbedding });
    }
    return this.memoryStore.search(query, options);
  }

  /**
   * Save or update a persistent long-term memory entry (and asynchronously embed if configured).
   * @param {{ key?: string, content: string, category?: string, tags?: string[], sourceSessionId?: string | null }} input
   */
  async saveMemory(input = {}) {
    await this._ensureInitialized();
    if (!this.memoryStore) {
      const err = new Error('Long-term memory requires SQLite session store.');
      err.statusCode = 501;
      throw err;
    }
    const saved = this.memoryStore.save({
      ...input,
      sourceSessionId: input.sourceSessionId ?? this._lastActiveSessionId ?? null,
    });
    if (
      saved?.id &&
      this.config?.embeddingModel &&
      typeof this.memoryStore.saveEmbedding === 'function' &&
      this.model instanceof ModelClient &&
      (this.model.apiKey || isLoopbackBaseUrl(this.model.baseUrl))
    ) {
      const text = [saved.key, saved.content, saved.category, ...(saved.tags || [])].filter(Boolean).join(' ');
      fetchRemoteEmbedding(text, {
        baseUrl: this.model.baseUrl,
        apiKey: this.model.apiKey,
        model: this.config.embeddingModel
      }).then((emb) => {
        if (emb?.vector && !this._closed) {
          this.memoryStore.saveEmbedding(saved.id, emb.vector, emb.model);
        }
      }).catch(() => {});
    }
    return saved;
  }

  /**
   * Delete a persistent long-term memory entry by id or key.
   * @param {string} idOrKey
   */
  async deleteMemory(idOrKey) {
    await this._ensureInitialized();
    if (!this.memoryStore) {
      const err = new Error('Long-term memory requires SQLite session store.');
      err.statusCode = 501;
      throw err;
    }
    return this.memoryStore.remove(idOrKey);
  }

  getHistory(sessionId) { return this.sessionService.getHistory(sessionId); }
  getTree(sessionId) { return this.sessionService.getTree(sessionId); }
  branchSession(sessionId, leafId) { return this.sessionService.branchSession(sessionId, leafId); }
  forkSession(sessionId, entryId) { return this.sessionService.forkSession(sessionId, entryId); }
  compactSession(sessionId, options) { return this.sessionService.compactSession(sessionId, options); }
  renameSession(sessionId, rawTitle) { return this.sessionService.renameSession(sessionId, rawTitle); }
  _scheduleAutoSessionTitle(params) { return this.sessionService._scheduleAutoSessionTitle(params); }
  updateSessionMeta(sessionId, patch) { return this.sessionService.updateSessionMeta(sessionId, patch); }
  deleteSession(sessionId, options) { return this.sessionService.deleteSession(sessionId, options); }
  exportSession(sessionId, options) { return this.sessionService.exportSession(sessionId, options); }
  resetSession(sessionId) { return this.sessionService.resetSession(sessionId); }

  /**
   * Non-streaming chat convenience wrapping `runStream`.
   * @param {{ sessionId?: string, message?: string, attachments?: Array<any>, signal?: AbortSignal, mode?: 'chat' | 'project', workspaceId?: string | null }} params
   * @returns {Promise<{ answer: string, toolRounds: number, usage: any, metrics: any, cacheHit: boolean, sessionId: string, leafId: string | null }>}
   */
  async chat({ sessionId, message, attachments, signal, mode, workspaceId }) {
    const result = await this.runStream({ sessionId, message, attachments, signal, mode, workspaceId });
    return {
      answer: result.answer,
      toolRounds: result.toolRounds,
      usage: result.usage,
      metrics: result.metrics ?? null,
      cacheHit: result.cacheHit,
      sessionId: result.sessionId,
      leafId: result.leafId
    };
  }

  /**
   * Run a streaming agent turn, emitting pi SSE events and persisting new messages to the SessionTree.
   * Optional `mode` and `workspaceId` only apply when creating a brand-new unpersisted session.
   * @param {{ sessionId?: string, message?: string, attachments?: Array<any>, signal?: AbortSignal, onEvent?: (event: Record<string, any>) => void, mode?: 'chat' | 'project', workspaceId?: string | null }} params
   * @returns {Promise<{ answer: string, toolRounds: number, usage: any, metrics?: any, cacheHit: boolean, aborted?: boolean, sessionId: string, leafId: string | null }>}
   */
  runStream(params = {}) {
    return executeRunStream(this, params);
  }

  /**
   * Inject a steering message into an active streaming run.
   * @param {string} sessionId
   * @param {string} message
   * @param {Array<any>} [attachments]
   * @returns {{ ok: true, queued: 'steering', counts: { steering: number, followUp: number } } | { ok: false, reason: 'not_streaming' }}
   */
  steer(sessionId, message, attachments) {
    const state = this._sessions.get(sessionId);
    if (!state || !state.isStreaming || !state.agent) {
      return { ok: false, reason: 'not_streaming' };
    }
    const rawAttachments = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
    const input = rawAttachments.length > 0
      ? createUserMessage(typeof message === 'string' ? message : String(message ?? ''), Date.now(), rawAttachments)
      : message;
    const counts = state.agent.steer(input);
    state.queueCounts = counts;
    state.onEvent?.({ type: 'queue_update', steering: counts.steering, followUp: counts.followUp });
    return { ok: true, queued: 'steering', counts };
  }

  /**
   * Queue a follow-up message to run after the current turn completes.
   * @param {string} sessionId
   * @param {string} message
   * @param {Array<any>} [attachments]
   * @returns {{ ok: true, queued: 'followUp', counts: { steering: number, followUp: number } } | { ok: false, reason: 'not_streaming' }}
   */
  followUp(sessionId, message, attachments) {
    const state = this._sessions.get(sessionId);
    if (!state || !state.isStreaming || !state.agent) {
      return { ok: false, reason: 'not_streaming' };
    }
    const rawAttachments = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
    const input = rawAttachments.length > 0
      ? createUserMessage(typeof message === 'string' ? message : String(message ?? ''), Date.now(), rawAttachments)
      : message;
    const counts = state.agent.followUp(input);
    state.queueCounts = counts;
    state.onEvent?.({ type: 'queue_update', steering: counts.steering, followUp: counts.followUp });
    return { ok: true, queued: 'followUp', counts };
  }

  _wrapModelForUsage(baseModel, meta) { return this.modelService._wrapModelForUsage(baseModel, meta); }

  /**
   * Classify whether a mid-stream user message should interrupt remaining tool calls (`steering`)
   * or wait until the current turn finishes (`followUp`).
   * Uses zero-latency heuristic rules first; when tools are actively running and intent is ambiguous,
   * asks the configured model with a short timeout before falling back to `'steering'`.
   * @param {string} rawText
   * @param {{ activeTools?: boolean, sessionId?: string }} [opts]
   * @returns {Promise<{ mode: 'steering' | 'followUp', source: string }>}
   */
  async classifyQueueIntent(rawText, { activeTools = false, sessionId } = {}) {
    const text = String(rawText ?? '').trim();
    if (!text) return { mode: 'followUp', source: 'empty' };

    const steerStartRe = /^(停|等等|先停|先别|别|不要|算了|不对|不是|错了|改成|换成|改为|其实|忘记|取消|停止|马上|立刻|优先)|^(wait|stop|no[, ]|actually|instead|cancel|abort|never\s?mind|hold on)/i;
    const steerMidRe = /(别再|不要再|改成|换成|改为|重新按|换个|换一|太长了|太短了|重来)/i;
    const followUpStartRe = /^(顺便|另外|还有|此外|等(一)?下完|做完(再|后)|写完(再|后)|讲完(再|后)|说完(再|后)|搞完(再|后)|然后|接着|下一步|最后再)|^(also|after that|after this|when you'?re done|next[, ]|then[, ]|by the way|btw)/i;
    const followUpMidRe = /(做完之后|完成之后|讲完之后|说完之后|结束后再|完事后再|再帮我)/i;

    if (steerStartRe.test(text) || steerMidRe.test(text)) {
      return { mode: 'steering', source: 'rule' };
    }
    if (followUpStartRe.test(text) || followUpMidRe.test(text)) {
      return { mode: 'followUp', source: 'rule' };
    }

    if (!activeTools) {
      return { mode: 'followUp', source: 'default-no-tools' };
    }

    if (this.model?.apiKey && typeof this.model?.stream === 'function') {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      timer.unref?.();
      const startedAt = performance.now();
      let classifyUsage = null;
      try {
        let out = '';
        for await (const ev of this.model.stream({
          model: this.config.openAiModel,
          systemPrompt: 'Classify the user message sent while an AI agent is executing tools. Reply with ONLY one word: "steer" if it corrects, redirects, narrows, or cancels current work; "followup" if it adds a separate next task after current work finishes.',
          messages: [{ role: 'user', content: text.slice(0, 400) }],
          tools: [],
          signal: controller.signal,
        })) {
          if (ev?.type === 'usage' && ev.usage && typeof ev.usage === 'object') {
            classifyUsage = ev.usage;
          } else if (ev?.type === 'text_delta' && typeof ev.delta === 'string') {
            out += ev.delta;
            if (out.length >= 24) break;
          } else if (ev?.type === 'done' || ev?.type === 'error') {
            if (ev?.type === 'done') {
              const doneUsage = ev.usage ?? ev.message?.usage;
              if (doneUsage && typeof doneUsage === 'object') {
                classifyUsage = doneUsage;
              }
            }
            break;
          }
        }
        const normalized = out.trim().toLowerCase();
        if (normalized.includes('follow')) return { mode: 'followUp', source: 'llm' };
        if (normalized.includes('steer')) return { mode: 'steering', source: 'llm' };
      } catch {
        // Fallback cleanly on timeout or classifier error.
      } finally {
        clearTimeout(timer);
        if (classifyUsage && typeof classifyUsage === 'object') {
          try {
            this.usageTracker.recordUsage({
              sessionId: sessionId || this._lastActiveSessionId || 'default',
              model: this.config.openAiModel,
              usage: classifyUsage,
              durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
              source: 'classify'
            });
          } catch (err) {
            console.warn(`[runtime] Failed to record classify usage: ${err?.message || err}`);
          }
        }
      }
    }

    return { mode: 'steering', source: 'default-active-tools' };
  }

  /**
   * Queue a mid-stream message using automatic (`mode: 'auto'`) or explicit routing.
   * @param {string} sessionId
   * @param {string} message
   * @param {Array<any>} [attachments]
   * @param {{ mode?: 'auto' | 'steering' | 'followUp' }} [opts]
   */
  async queueMessage(sessionId, message, attachments, { mode = 'auto' } = {}) {
    const state = this._sessions.get(sessionId);
    if (!state || !state.isStreaming || !state.agent) {
      return { ok: false, reason: 'not_streaming' };
    }

    let targetMode = mode;
    let source = 'explicit';
    if (mode !== 'steering' && mode !== 'followUp') {
      const activeTools = Array.isArray(state.agent.state?.pendingToolCalls) && state.agent.state.pendingToolCalls.length > 0;
      const decision = await this.classifyQueueIntent(message, { activeTools, sessionId });
      targetMode = decision.mode;
      source = decision.source;
    }

    // Re-check streaming state in case turn ended during async classification.
    if (!state.isStreaming || !state.agent) {
      return { ok: false, reason: 'not_streaming' };
    }

    const res = targetMode === 'steering'
      ? this.steer(sessionId, message, attachments)
      : this.followUp(sessionId, message, attachments);
    if (!res.ok) return res;
    return { ...res, source };
  }

  /**
   * Switch the latest queued item between `steering` and `followUp`.
   * @param {string} sessionId
   * @param {'steering' | 'followUp'} from
   * @param {'steering' | 'followUp'} to
   */
  switchQueuedMode(sessionId, from, to) {
    const state = this._sessions.get(sessionId);
    if (!state || !state.isStreaming || !state.agent || typeof state.agent.moveLastQueued !== 'function') {
      return { ok: false, reason: 'not_streaming' };
    }
    const res = state.agent.moveLastQueued(from, to);
    state.queueCounts = res.counts;
    state.onEvent?.({ type: 'queue_update', steering: res.counts.steering, followUp: res.counts.followUp });
    return { ok: res.moved, counts: res.counts, queued: res.moved ? to : from };
  }

  /**
   * Abort an active streaming run for a session.
   * @param {string} sessionId
   * @returns {{ ok: boolean }}
   */
  abort(sessionId) {
    const id = String(sessionId || '').trim();
    if (id) {
      this.permissionManager.cancelSessionPending(id);
    }
    const state = id ? this._sessions.get(id) : null;
    if (!state || !state.isStreaming) {
      return { ok: false };
    }
    state.controller?.abort(new DOMException('Aborted by user', 'AbortError'));
    state.agent?.abort();
    return { ok: true };
  }

  _loadPersistedPermissionMode() {
    try {
      const db = this.dbHandle?.db;
      if (!db) return;
      const row = db.prepare('SELECT v FROM meta WHERE k = ?').get(META_PERMISSION_MODE_KEY);
      if (!row?.v) return;
      let saved = String(row.v).trim();
      if (saved.startsWith('"') && saved.endsWith('"')) {
        try {
          saved = JSON.parse(saved);
        } catch {
          // Keep raw string.
        }
      }
      if (typeof saved === 'string' && PERMISSION_MODES.includes(saved.trim().toLowerCase())) {
        this.permissionManager.setMode(saved.trim().toLowerCase());
      }
    } catch {
      // Ignore meta read failures and keep configured/default mode.
    }
  }

  _persistPermissionMode(mode) {
    try {
      const db = this.dbHandle?.db;
      if (!db) return;
      db.prepare(`
        INSERT INTO meta (k, v) VALUES (?, ?)
        ON CONFLICT(k) DO UPDATE SET v = excluded.v
      `).run(META_PERMISSION_MODE_KEY, mode);
    } catch (err) {
      console.warn(`[runtime] Failed to persist permission mode: ${err?.message || err}`);
    }
  }

  getPermissionState() {
    return {
      mode: this.permissionManager.getMode(),
      modes: [...PERMISSION_MODES],
      pendingApprovals: this.permissionManager.listPendingApprovals(),
    };
  }

  async setPermissionMode(mode) {
    await this._ensureInitialized();
    let nextMode;
    try {
      nextMode = this.permissionManager.setMode(mode);
    } catch (err) {
      err.statusCode = 400;
      err.code = 'INVALID_PERMISSION_MODE';
      throw err;
    }
    this._persistPermissionMode(nextMode);
    return this.getPermissionState();
  }

  resolveApproval(requestId, decision) {
    return this.permissionManager.resolveApproval(requestId, decision);
  }

  async getWorkModeState(sessionId) {
    await this._ensureInitialized();
    const sid = String(sessionId || '').trim();
    return {
      sessionId: sid,
      workMode: this.planTodoManager.getWorkMode(sid),
      workModes: [...SESSION_WORK_MODES],
      latestPlan: this.planTodoManager.getLatestPlan(sid),
      plans: this.planTodoManager.listPlans(sid),
      todos: this.planTodoManager.getTodos(sid),
    };
  }

  async setSessionWorkMode(sessionId, mode) {
    await this._ensureInitialized();
    const sid = String(sessionId || '').trim();
    const normalizedMode = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
    if (normalizedMode === 'plan' && sid) {
      const meta = await this.getSessionMeta(sid);
      if (meta?.mode === 'chat') {
        const err = new Error('聊天模式不支持计划模式');
        err.statusCode = 400;
        err.code = 'INVALID_WORK_MODE';
        throw err;
      }
    }
    try {
      this.planTodoManager.setWorkMode(sid, mode);
    } catch (err) {
      err.statusCode = 400;
      err.code = 'INVALID_WORK_MODE';
      throw err;
    }
    return this.getWorkModeState(sid);
  }

  async getSessionTodos(sessionId) {
    await this._ensureInitialized();
    const sid = String(sessionId || '').trim();
    const items = this.planTodoManager.getTodos(sid);
    return {
      sessionId: sid,
      items,
      count: items.length,
    };
  }

  async resolvePlan(planId, decision) {
    await this._ensureInitialized();
    let plan;
    try {
      plan = this.planTodoManager.resolvePlan(planId, decision);
    } catch (err) {
      err.statusCode = 400;
      err.code = 'INVALID_PLAN_DECISION';
      throw err;
    }
    if (!plan) {
      const err = new Error(`Plan not found: ${planId}`);
      err.statusCode = 404;
      err.code = 'PLAN_NOT_FOUND';
      throw err;
    }
    const workMode = this.planTodoManager.getWorkMode(plan.sessionId);
    const emitFn = this._activeSessionEmit.get(plan.sessionId);
    if (typeof emitFn === 'function') {
      try {
        emitFn({ type: 'plan_resolved', sessionId: plan.sessionId, plan, workMode });
      } catch {
        // Ignore observer errors.
      }
    }
    return { ok: true, plan, workMode };
  }

  async listCheckpoints(sessionId, opts = {}) {
    await this._ensureInitialized();
    return this.checkpointStore.listCheckpoints(String(sessionId || '').trim(), opts);
  }

  async getCheckpointDetail(checkpointId) {
    await this._ensureInitialized();
    return this.checkpointStore.getCheckpointDetail(String(checkpointId || '').trim());
  }

  async rollbackCheckpoint(checkpointId) {
    await this._ensureInitialized();
    return this.checkpointStore.rollbackCheckpoint(String(checkpointId || '').trim());
  }

  async deleteCheckpoint(checkpointId) {
    await this._ensureInitialized();
    const cpId = String(checkpointId || '').trim();
    if (!cpId) {
      const err = new Error('checkpointId is required.');
      err.statusCode = 400;
      err.code = 'INVALID_CHECKPOINT_ID';
      throw err;
    }
    const res = this.checkpointStore.deleteCheckpoint(cpId);
    if (!res?.deleted) {
      const err = new Error(`Checkpoint not found: ${cpId}`);
      err.statusCode = 404;
      err.code = 'CHECKPOINT_NOT_FOUND';
      throw err;
    }
    return res;
  }

  async _resolveCheckpointHunk({ checkpointId, relPath, hunkIndex } = {}) {
    await this._ensureInitialized();
    const cpId = typeof checkpointId === 'string' ? checkpointId.trim() : '';
    const rawRelPath = typeof relPath === 'string' ? relPath.trim() : '';
    const idx = Number(hunkIndex);
    if (!cpId) {
      const err = new Error('checkpointId is required.');
      err.statusCode = 400;
      err.code = 'INVALID_CHECKPOINT_ID';
      throw err;
    }
    if (!rawRelPath || rawRelPath.includes('\0')) {
      const err = new Error('relPath is required.');
      err.statusCode = 400;
      err.code = 'INVALID_PATH';
      throw err;
    }
    if (
      path.isAbsolute(rawRelPath) ||
      /^[a-zA-Z]:/.test(rawRelPath) ||
      rawRelPath.split(/[\\/]/).includes('..')
    ) {
      const err = new Error(`Path escapes workspace root: ${rawRelPath}`);
      err.statusCode = 403;
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    if (!Number.isInteger(idx) || idx < 0) {
      const err = new Error('hunkIndex must be a non-negative integer.');
      err.statusCode = 400;
      err.code = 'INVALID_HUNK_INDEX';
      throw err;
    }

    const detail = this.checkpointStore.getCheckpointDetail(cpId);
    if (!detail) {
      const err = new Error(`Checkpoint not found: ${cpId}`);
      err.statusCode = 404;
      err.code = 'CHECKPOINT_NOT_FOUND';
      throw err;
    }
    if (detail.status === 'rolled_back') {
      const err = new Error(`Checkpoint ${cpId} has already been rolled back.`);
      err.statusCode = 409;
      err.code = 'CHECKPOINT_ROLLED_BACK';
      throw err;
    }
    if (!detail.workspaceRoot) {
      const err = new Error('Checkpoint is missing workspaceRoot metadata.');
      err.statusCode = 400;
      err.code = 'INVALID_CHECKPOINT';
      throw err;
    }

    const normalizedRel = rawRelPath.replace(/\\/g, '/');
    const file = (detail.files || []).find((f) => f.relPath === normalizedRel);
    if (!file) {
      const err = new Error(`File not found in checkpoint ${cpId}: ${normalizedRel}`);
      err.statusCode = 404;
      err.code = 'CHECKPOINT_FILE_NOT_FOUND';
      throw err;
    }
    if (file.truncated === true) {
      const err = new Error(`Diff for ${normalizedRel} is truncated and cannot be hunk-patched safely.`);
      err.statusCode = 409;
      err.code = 'DIFF_TRUNCATED';
      throw err;
    }
    if (file.skippedReason || !file.unified) {
      const err = new Error(`No patchable diff available for ${normalizedRel}.`);
      err.statusCode = 400;
      err.code = 'NO_DIFF_FOR_FILE';
      throw err;
    }

    const parsed = parseUnifiedDiffHunks(file.unified);
    const hunk = parsed.hunks.find((h) => h.index === idx) ?? parsed.hunks[idx];
    if (!hunk) {
      const err = new Error(`Hunk #${idx} not found for ${normalizedRel}.`);
      err.statusCode = 400;
      err.code = 'HUNK_NOT_FOUND';
      throw err;
    }

    const absPath = path.resolve(detail.workspaceRoot, file.relPath);
    return { absPath, workspaceRoot: detail.workspaceRoot, hunk };
  }

  async revertCheckpointHunk({ checkpointId, relPath, hunkIndex } = {}) {
    const resolved = await this._resolveCheckpointHunk({ checkpointId, relPath, hunkIndex });
    return applySingleHunkRevert(resolved);
  }

  async applyCheckpointHunk({ checkpointId, relPath, hunkIndex } = {}) {
    const resolved = await this._resolveCheckpointHunk({ checkpointId, relPath, hunkIndex });
    return applySingleHunkForward(resolved);
  }

  _loadPersistedWebSearchConfig() {
    const saved = this._readMetaJson(META_WEB_SEARCH_CONFIG_KEY, null);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    const rawProvider = typeof saved.provider === 'string' ? saved.provider.trim().toLowerCase() : 'auto';
    this._webSearchConfig = {
      provider: SEARCH_PROVIDER_SET.has(rawProvider) ? rawProvider : 'auto',
      tavilyApiKey: typeof saved.tavilyApiKey === 'string' ? openSecret(saved.tavilyApiKey).trim() : '',
      braveApiKey: typeof saved.braveApiKey === 'string' ? openSecret(saved.braveApiKey).trim() : '',
      serperApiKey: typeof saved.serperApiKey === 'string' ? openSecret(saved.serperApiKey).trim() : '',
      searxngUrl: typeof saved.searxngUrl === 'string' ? saved.searxngUrl.trim().replace(/\/+$/, '') : ''
    };
  }

  _getEffectiveSearchConfig() {
    return {
      provider: this._webSearchConfig.provider || 'auto',
      tavilyApiKey: this._webSearchConfig.tavilyApiKey || String(process.env.TAVILY_API_KEY || '').trim(),
      braveApiKey: this._webSearchConfig.braveApiKey || String(process.env.BRAVE_API_KEY || '').trim(),
      serperApiKey: this._webSearchConfig.serperApiKey || String(process.env.SERPER_API_KEY || '').trim(),
      searxngUrl: this._webSearchConfig.searxngUrl || String(process.env.SEARXNG_BASE_URL || '').trim()
    };
  }

  async getSearchConfigPublic() {
    await this._ensureInitialized();
    return buildPublicSearchConfig(this._webSearchConfig, this._getEffectiveSearchConfig());
  }

  async updateSearchConfig(patch = {}) {
    await this._ensureInitialized();
    const next = applySearchConfigPatch(this._webSearchConfig, patch);
    this._webSearchConfig = next;
    this._writeMetaJson(META_WEB_SEARCH_CONFIG_KEY, {
      ...next,
      tavilyApiKey: sealSecret(next.tavilyApiKey),
      braveApiKey: sealSecret(next.braveApiKey),
      serperApiKey: sealSecret(next.serperApiKey)
    });
    return this.getSearchConfigPublic();
  }

  _normalizeValidatedCdpEndpoint(rawEndpoint, allowNonLoopback) {
    return normalizeValidatedCdpEndpoint(rawEndpoint, allowNonLoopback);
  }

  _loadPersistedCdpConfig() {
    const saved = this._readMetaJson(META_CDP_CONFIG_KEY, null);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    const allowInChat = saved.allowInChat === true;
    const allowNonLoopback = saved.allowNonLoopback === true;
    let endpoint = DEFAULT_CDP_ENDPOINT;
    if (typeof saved.endpoint === 'string' && saved.endpoint.trim()) {
      try {
        endpoint = this._normalizeValidatedCdpEndpoint(saved.endpoint.trim(), allowNonLoopback);
      } catch {
        endpoint = DEFAULT_CDP_ENDPOINT;
      }
    }
    this._cdpConfig = { endpoint, allowInChat, allowNonLoopback };
  }

  _getEffectiveCdpConfig() {
    return {
      endpoint: this._cdpConfig.endpoint || DEFAULT_CDP_ENDPOINT,
      allowInChat: Boolean(this._cdpConfig.allowInChat),
      allowNonLoopback: Boolean(this._cdpConfig.allowNonLoopback)
    };
  }

  async getCdpState() {
    await this._ensureInitialized();
    const config = this._getEffectiveCdpConfig();
    const status = this.cdpManager.getStatus();
    let probe;
    try {
      probe = await this.cdpManager.probe();
    } catch (err) {
      probe = { ok: false, error: err?.message || String(err) };
    }
    return { config, status, probe };
  }

  async updateCdpConfig(patch = {}) {
    await this._ensureInitialized();
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      const err = new Error('CDP config patch must be an object.');
      err.statusCode = 400;
      err.code = 'INVALID_CDP_CONFIG';
      throw err;
    }

    const prevAllowInChat = Boolean(this._cdpConfig.allowInChat);
    const next = this._getEffectiveCdpConfig();

    if (patch.allowNonLoopback !== undefined) {
      if (typeof patch.allowNonLoopback !== 'boolean') {
        const err = new Error('allowNonLoopback must be a boolean.');
        err.statusCode = 400;
        err.code = 'INVALID_CDP_CONFIG';
        throw err;
      }
      next.allowNonLoopback = patch.allowNonLoopback;
    }

    if (patch.allowInChat !== undefined) {
      if (typeof patch.allowInChat !== 'boolean') {
        const err = new Error('allowInChat must be a boolean.');
        err.statusCode = 400;
        err.code = 'INVALID_CDP_CONFIG';
        throw err;
      }
      next.allowInChat = patch.allowInChat;
    }

    let rawEndpoint = next.endpoint;
    if (patch.endpoint !== undefined) {
      if (typeof patch.endpoint !== 'string' || !patch.endpoint.trim()) {
        const err = new Error('endpoint must be a non-empty URL string.');
        err.statusCode = 400;
        err.code = 'INVALID_CDP_CONFIG';
        throw err;
      }
      rawEndpoint = patch.endpoint.trim();
    }
    next.endpoint = this._normalizeValidatedCdpEndpoint(rawEndpoint, next.allowNonLoopback);

    this._cdpConfig = next;
    this._writeMetaJson(META_CDP_CONFIG_KEY, next);
    if (next.allowInChat !== prevAllowInChat) {
      await this._rebuildWorkspaceContext();
    }
    return this.getCdpState();
  }

  async connectCdp(endpoint) {
    await this._ensureInitialized();
    const target = endpoint !== undefined && endpoint !== null && String(endpoint).trim() !== ''
      ? this._normalizeValidatedCdpEndpoint(String(endpoint).trim(), this._cdpConfig.allowNonLoopback)
      : undefined;
    const res = await this.cdpManager.connect(target);
    if (this._deferredToolsEnabled) {
      await this._rebuildWorkspaceContext();
    }
    return res;
  }

  async disconnectCdp() {
    await this._ensureInitialized();
    const res = await this.cdpManager.disconnect();
    if (this._deferredToolsEnabled) {
      await this._rebuildWorkspaceContext();
    }
    return res;
  }

  async selectCdpTab(tabIndex) {
    await this._ensureInitialized();
    const isValidType =
      (typeof tabIndex === 'number' && Number.isInteger(tabIndex) && tabIndex >= 0) ||
      (typeof tabIndex === 'string' && /^\d+$/.test(tabIndex.trim()));
    if (!isValidType) {
      const err = new Error('tabIndex must be a non-negative integer.');
      err.statusCode = 400;
      err.code = 'INVALID_CDP_TAB_INDEX';
      throw err;
    }
    try {
      return await this.cdpManager.selectTab(Number(tabIndex));
    } catch (err) {
      const msg = err?.message || String(err);
      if (err && typeof err === 'object' && !err.statusCode) {
        if (/invalid tabIndex|open tab indices|expected an integer|no open browser tabs/i.test(msg)) {
          err.statusCode = 400;
          err.code = err.code || 'INVALID_CDP_TAB_INDEX';
        } else if (/not connected/i.test(msg)) {
          err.statusCode = 409;
          err.code = err.code || 'CDP_NOT_CONNECTED';
        }
      }
      throw err;
    }
  }

  getUsageSummary(opts) { return this.modelService.getUsageSummary(opts); }
  listModelMeta() { return this.modelService.listModelMeta(); }
  setModelMeta(model, patch) { return this.modelService.setModelMeta(model, patch); }
  getRepoMap(opts) { return this.toolRuntime.getRepoMap(opts); }

  async listPromptTemplates(opts = {}) {
    await this._ensureInitialized();
    return this.promptLibrary.listTemplates(opts);
  }

  async savePromptTemplate(input = {}) {
    await this._ensureInitialized();
    return this.promptLibrary.saveTemplate(input);
  }

  async deletePromptTemplate(id) {
    await this._ensureInitialized();
    return this.promptLibrary.deleteTemplate(id);
  }

  async runHealthDoctor() {
    await this._ensureInitialized();
    return runHealthDoctor({
      appRoot: this.appRoot,
      workspaceRoot: this.workspaceRoot,
      config: this.config,
      runtime: this
    });
  }

  async getArchitectureGraph(opts = {}) {
    await this._ensureInitialized();
    return analyzeArchitectureGraph(this.workspaceRoot, opts);
  }

  async searchWorkspaceSymbols(opts = {}) {
    await this._ensureInitialized();
    return indexWorkspaceSymbols(this.workspaceRoot, opts);
  }

  // --- Live Side-by-Side Chat Arena ---
  async streamChatArena(opts = {}) {
    await this._ensureInitialized();
    return this.chatArena.streamArena(opts);
  }

  abortChatArena(arenaId) {
    return this.chatArena.abortArena(arenaId);
  }

  async pickArenaWinner(arenaId, opts = {}) {
    await this._ensureInitialized();
    return this.chatArena.pickWinner(arenaId, opts);
  }

  async getArenaLeaderboard() {
    await this._ensureInitialized();
    return this.chatArena.getLeaderboard();
  }

  async listArenaRuns() {
    await this._ensureInitialized();
    return this.chatArena.listRuns();
  }

  // --- FlowRec Multi-Step Playbooks ---
  async listPlaybooks() {
    await this._ensureInitialized();
    return this.playbookStore.listPlaybooks();
  }

  async savePlaybook(input = {}) {
    await this._ensureInitialized();
    return this.playbookStore.savePlaybook(input);
  }

  async deletePlaybook(id) {
    await this._ensureInitialized();
    return this.playbookStore.deletePlaybook(id);
  }

  async runPlaybookCheckStep({ command, timeoutMs, signal } = {}) {
    await this._ensureInitialized();
    return this.playbookStore.runCheckStep({
      workspaceRoot: this.workspaceRoot,
      command,
      timeoutMs,
      signal
    });
  }

  // --- Memory Atlas (Clustering, Polarity-Safe Dedupe, Merge & Vault Import/Export) ---
  _requireMemoryStore() {
    if (!this.memoryStore) {
      const err = new Error('Long-term memory store is unavailable in JSONL-only mode.');
      err.statusCode = 503;
      err.code = 'MEMORY_STORE_UNAVAILABLE';
      throw err;
    }
    return this.memoryStore;
  }

  async getMemoryClusters(opts = {}) {
    await this._ensureInitialized();
    const store = this._requireMemoryStore();
    const memories = store.list({ category: opts.category, limit: 200 });
    const embeddingsById = store.getEmbeddingsMap();
    return clusterMemories(memories, {
      embeddingsById,
      ...(opts.simThreshold !== undefined ? { simThreshold: opts.simThreshold } : {})
    });
  }

  async findMemoryDuplicates(opts = {}) {
    await this._ensureInitialized();
    const store = this._requireMemoryStore();
    const memories = store.list({ category: opts.category, limit: 200 });
    const embeddingsById = store.getEmbeddingsMap();
    return findSemanticDuplicates(memories, {
      embeddingsById,
      ...(opts.threshold !== undefined ? { threshold: opts.threshold } : {}),
      ...(opts.maxPairs !== undefined ? { maxPairs: opts.maxPairs } : {})
    });
  }

  async mergeMemories({ keepId, dropIds = [], mergedContent, mergedTags } = {}) {
    await this._ensureInitialized();
    const store = this._requireMemoryStore();
    const all = store.list({ limit: 200 });
    const byId = new Map(all.map((m) => [m.id, m]));
    const keep = byId.get(String(keepId || '').trim());
    if (!keep) {
      const err = new Error(`Memory not found: ${keepId}`);
      err.statusCode = 404;
      err.code = 'MEMORY_NOT_FOUND';
      throw err;
    }

    const targets = [];
    for (const rawDrop of Array.isArray(dropIds) ? dropIds : []) {
      const id = String(rawDrop || '').trim();
      if (!id || id === keep.id) continue;
      const rec = byId.get(id);
      if (rec) targets.push(rec);
    }
    if (targets.length === 0) {
      const err = new Error('No valid duplicate memories found to merge.');
      err.statusCode = 404;
      err.code = 'MEMORY_NOT_FOUND';
      throw err;
    }

    const nextContent =
      typeof mergedContent === 'string' && mergedContent.trim()
        ? mergedContent.trim()
        : keep.content;
    const tagSet = new Set();
    const nextTags = [];
    const tagSources = Array.isArray(mergedTags)
      ? [mergedTags]
      : [keep.tags || [], ...targets.map((t) => t.tags || [])];
    for (const src of tagSources) {
      for (const rawTag of Array.isArray(src) ? src : []) {
        const tag = String(rawTag ?? '').trim();
        if (!tag || tagSet.has(tag.toLowerCase())) continue;
        tagSet.add(tag.toLowerCase());
        nextTags.push(tag);
      }
    }

    const updated = store.save({
      key: keep.key,
      content: nextContent,
      category: keep.category,
      tags: nextTags,
      sourceSessionId: keep.sourceSessionId
    });

    const removedIds = [];
    for (const target of targets) {
      const del = store.remove(target.id);
      if (del?.deleted) removedIds.push(target.id);
    }

    return { ok: true, memory: updated, removedIds };
  }

  async exportMemories() {
    await this._ensureInitialized();
    const store = this._requireMemoryStore();
    const memories = store.list({ limit: 200 });
    return buildMemoryExportPayload(memories);
  }

  async importMemories(payload, { dryRun = false } = {}) {
    await this._ensureInitialized();
    const store = this._requireMemoryStore();
    const incoming = Array.isArray(payload)
      ? payload
      : (payload && typeof payload === 'object' && Array.isArray(payload.memories) ? payload.memories : null);
    if (!incoming) {
      const err = new Error('Import payload must provide a memories array.');
      err.statusCode = 400;
      err.code = 'INVALID_IMPORT_PAYLOAD';
      throw err;
    }
    const existing = store.list({ limit: 200 });
    const embeddingsById = store.getEmbeddingsMap();
    const plan = planMemoryImport(incoming, existing, { embeddingsById });
    if (dryRun) {
      return {
        dryRun: true,
        importedCount: 0,
        summary: plan.summary,
        items: plan.items,
        plan
      };
    }

    let importedCount = 0;
    for (const item of plan.items) {
      if (item.action === 'add' || item.action === 'update_key') {
        const m = item.memory || item;
        store.save({
          key: m.key || undefined,
          content: m.content,
          category: m.category || 'general',
          tags: Array.isArray(m.tags) ? m.tags : []
        });
        importedCount += 1;
      }
    }

    return {
      dryRun: false,
      importedCount,
      summary: plan.summary,
      items: plan.items,
      plan
    };
  }

  // --- Non-Destructive Session Context Pruning ---
  pruneSessionContext(sessionId, payload) {
    return this.sessionService.pruneSessionContext(sessionId, payload);
  }

  restoreSessionContext(sessionId, payload) {
    return this.sessionService.restoreSessionContext(sessionId, payload);
  }

  // --- Personal Life OS: Knowledge Studio, Focus/Habits Hub, Roundtable, MindMaps & Ledger ---
  async listKbNotes(opts = {}) {
    await this._ensureInitialized();
    return this.knowledgeStudio.listNotes(opts);
  }

  async saveKbNote(body = {}) {
    await this._ensureInitialized();
    return this.knowledgeStudio.saveNote(body);
  }

  async deleteKbNote(id) {
    await this._ensureInitialized();
    return this.knowledgeStudio.deleteNote(id);
  }

  async getKbGraph() {
    await this._ensureInitialized();
    return this.knowledgeStudio.getKnowledgeGraph();
  }

  async listKbCards(opts = {}) {
    await this._ensureInitialized();
    return {
      cards: this.knowledgeStudio.listCards(opts),
      stats: this.knowledgeStudio.getCardStats()
    };
  }

  async saveKbCard(body = {}) {
    await this._ensureInitialized();
    const card = this.knowledgeStudio.saveCard(body);
    return { card, stats: this.knowledgeStudio.getCardStats() };
  }

  async reviewKbCard(id, quality) {
    await this._ensureInitialized();
    return this.knowledgeStudio.reviewCard(id, quality);
  }

  async deleteKbCard(id) {
    await this._ensureInitialized();
    return this.knowledgeStudio.deleteCard(id);
  }

  async getLifeDashboard() {
    await this._ensureInitialized();
    return this.lifeHub.getDashboardSummary();
  }

  async saveLifeHabit(body = {}) {
    await this._ensureInitialized();
    return this.lifeHub.saveHabit(body);
  }

  async toggleLifeHabit(id, dayIso) {
    await this._ensureInitialized();
    return this.lifeHub.toggleHabitCheckin(id, dayIso);
  }

  async deleteLifeHabit(id) {
    await this._ensureInitialized();
    return this.lifeHub.deleteHabit(id);
  }

  async logLifeFocusSession(body = {}) {
    await this._ensureInitialized();
    return this.lifeHub.logFocusSession(body);
  }

  async saveLifeCapture(body = {}) {
    await this._ensureInitialized();
    return this.lifeHub.saveCapture(body);
  }

  async deleteLifeCapture(id) {
    await this._ensureInitialized();
    return this.lifeHub.deleteCapture(id);
  }

  async listRoundtablePresets() {
    await this._ensureInitialized();
    return this.roundtable.listPresets();
  }

  async listRoundtableRuns(limit = 20) {
    await this._ensureInitialized();
    return this.roundtable.listRuns(limit);
  }

  async getRoundtableRun(id) {
    await this._ensureInitialized();
    return this.roundtable.getRun(id);
  }

  async deleteRoundtableRun(id) {
    await this._ensureInitialized();
    return this.roundtable.deleteRun(id);
  }

  async streamRoundtable(opts = {}) {
    await this._ensureInitialized();
    return this.roundtable.streamRoundtable(opts);
  }

  abortRoundtable(runId) {
    return this.roundtable.abortRun(runId);
  }

  async listMindMaps() {
    await this._ensureInitialized();
    return this.mindMapStore.listMaps();
  }

  async getMindMap(id) {
    await this._ensureInitialized();
    return this.mindMapStore.getMap(id);
  }

  async saveMindMap(body = {}) {
    await this._ensureInitialized();
    return this.mindMapStore.saveMap(body);
  }

  async deleteMindMap(id) {
    await this._ensureInitialized();
    return this.mindMapStore.deleteMap(id);
  }

  async listLedgerEntries(opts = {}) {
    await this._ensureInitialized();
    return {
      entries: this.ledgerStore.listEntries(opts),
      categories: LEDGER_CATEGORIES
    };
  }

  async addLedgerEntry(body = {}) {
    await this._ensureInitialized();
    const entry = this.ledgerStore.addEntry(body);
    const month = typeof entry.dateIso === 'string' && entry.dateIso.length >= 7
      ? entry.dateIso.slice(0, 7)
      : undefined;
    return {
      entry,
      summary: this.ledgerStore.getMonthlySummary(month)
    };
  }

  async deleteLedgerEntry(id) {
    await this._ensureInitialized();
    return this.ledgerStore.deleteEntry(id);
  }

  async getLedgerSummary(monthIso) {
    await this._ensureInitialized();
    return this.ledgerStore.getMonthlySummary(monthIso);
  }

  async setLedgerBudget(monthIso, limitAmount) {
    await this._ensureInitialized();
    return this.ledgerStore.setMonthlyBudget(monthIso, limitAmount);
  }

  async exportLedgerCsv(monthIso) {
    await this._ensureInitialized();
    return this.ledgerStore.exportCsv(monthIso);
  }

  async listWorktrees({ repoRoot } = {}) {
    await this._ensureInitialized();
    return this.worktreeManager.listWorktrees({ repoRoot });
  }

  async createWorktree({ repoRoot, label, baseRef } = {}) {
    await this._ensureInitialized();
    return this.worktreeManager.createWorktree({
      repoRoot: repoRoot === undefined ? this.workspaceRoot : repoRoot,
      label,
      baseRef
    });
  }

  async getWorktreeDiff(id) {
    await this._ensureInitialized();
    return this.worktreeManager.getWorktreeDiff(id);
  }

  async mergeWorktree(id, opts) {
    await this._ensureInitialized();
    return this.worktreeManager.mergeWorktree(id, opts);
  }

  async discardWorktree(id) {
    await this._ensureInitialized();
    return this.worktreeManager.discardWorktree(id);
  }

  async activateWorktree(id) {
    await this._ensureInitialized();
    const targetId = String(id || '').trim();
    const worktrees = await this.worktreeManager.listWorktrees();
    const wt = worktrees.find((item) => item.id === targetId);
    if (!wt) {
      const err = new Error('Worktree 不存在');
      err.statusCode = 404;
      err.code = 'WORKTREE_NOT_FOUND';
      throw err;
    }
    if (wt.exists === false) {
      const err = new Error('Worktree 目录已不存在，请刷新或丢弃该记录');
      err.statusCode = 404;
      err.code = 'WORKTREE_MISSING';
      throw err;
    }
    const label = wt.label ? `WT: ${wt.label}` : `WT: ${wt.branch}`;
    const wsResult = await this.openWorkspace({
      path: wt.path,
      name: label,
      activate: true,
    });
    return {
      ok: true,
      worktree: wt,
      ...wsResult,
    };
  }

  async getLspStatus() {
    await this._ensureInitialized();
    return this.lspManager.getStatus();
  }

  async queryLsp(opts = {}) {
    await this._ensureInitialized();
    const rawFilePath = typeof opts?.filePath === 'string' ? opts.filePath.trim() : '';
    if (rawFilePath) {
      const cleaned = process.platform === 'win32'
        ? rawFilePath.replace(/^\\\\\?\\([a-zA-Z]:[\\/])/, '$1')
        : rawFilePath;
      const rootAbs = path.resolve(this._lspWorkspaceRoot || this.workspaceRoot);
      const targetAbs = path.isAbsolute(cleaned)
        ? path.resolve(cleaned)
        : path.resolve(rootAbs, cleaned);
      const rel = path.relative(rootAbs, targetAbs);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)) {
        const err = new Error(`File path escapes workspace root: ${rawFilePath}`);
        err.statusCode = 403;
        err.code = 'PATH_TRAVERSAL';
        throw err;
      }
    }
    const result = await this.lspManager.query(opts);
    if (result && result.ok === false && result.code === 'PATH_TRAVERSAL') {
      const err = new Error(result.reason || 'File path escapes workspace root.');
      err.statusCode = 403;
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    return result;
  }

  async getAutomationState() {
    await this._ensureInitialized();
    return {
      hooks: this.automationManager.listHooks(),
      tasks: this.automationManager.listTasks(),
      fallbackChain: this.automationManager.getFallbackChain(),
      optionalCapabilities: probeOptionalRuntimeCapabilities()
    };
  }

  async saveHook(hook) {
    await this._ensureInitialized();
    try {
      return this.automationManager.saveHook(hook);
    } catch (err) {
      err.statusCode = 400;
      err.code = err.code || 'INVALID_HOOK';
      throw err;
    }
  }

  async deleteHook(id) {
    await this._ensureInitialized();
    return this.automationManager.deleteHook(id);
  }

  async saveTask(task) {
    await this._ensureInitialized();
    try {
      if (task && typeof task === 'object' && !Array.isArray(task)) {
        const hasWorkspaceId = task.workspaceId !== undefined && task.workspaceId !== null && String(task.workspaceId).trim() !== '';
        let effectiveMode = task.sessionMode !== undefined
          ? (task.sessionMode === 'project' ? 'project' : 'chat')
          : undefined;
        if (effectiveMode === undefined && task.id && hasWorkspaceId) {
          const existing = this.automationManager.listTasks().find((t) => t.id === String(task.id).trim());
          effectiveMode = existing?.sessionMode;
        }
        if (effectiveMode === 'project' && hasWorkspaceId) {
          this._validateProjectWorkspaceId(task.workspaceId);
        }
      }
      return this.automationManager.saveTask(task);
    } catch (err) {
      err.statusCode = 400;
      err.code = err.code || 'INVALID_TASK';
      throw err;
    }
  }

  async deleteTask(id) {
    await this._ensureInitialized();
    return this.automationManager.deleteTask(id);
  }

  async runTaskNow(id) {
    await this._ensureInitialized();
    try {
      return await this.automationManager.runTaskNow(id);
    } catch (err) {
      const msg = err?.message || String(err);
      if (/not found/i.test(msg)) {
        err.statusCode = 404;
        err.code = 'TASK_NOT_FOUND';
      } else {
        err.statusCode = 400;
        err.code = err.code || 'INVALID_TASK';
      }
      throw err;
    }
  }

  setFallbackChain(profileIds) { return this.modelService.setFallbackChain(profileIds); }

  async _handleScheduledTask(task) {
    if (this._closed) {
      return { ok: false, error: 'Runtime is closed.' };
    }
    try {
      await this._ensureInitialized();
      const sessionMode = task?.sessionMode === 'project' ? 'project' : 'chat';
      const opts = { mode: sessionMode };
      if (sessionMode === 'project' && task?.workspaceId) {
        opts.workspaceId = task.workspaceId;
      }
      const created = await this.createSession(undefined, opts);
      const result = await this.chat({
        sessionId: created.sessionId,
        message: task.prompt,
        mode: sessionMode,
        ...(sessionMode === 'project' && task?.workspaceId ? { workspaceId: task.workspaceId } : {})
      });
      return { ok: true, sessionId: created.sessionId, answer: result.answer };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[runtime] Scheduled task "${task?.name || task?.id || 'unknown'}" failed: ${message}`);
      return { ok: false, error: message };
    }
  }

  _annotateProcessWorkspace(proc) {
    if (!proc || typeof proc !== 'object') return proc;
    const match = matchWorkspaceForPath(proc.cwd, {
      appRoot: this.appRoot,
      workspaces: this._workspaces,
      activeWorkspaceId: this._activeWorkspaceId,
      activeWorkspaceRoot: this.workspaceRoot,
    });
    return {
      ...proc,
      workspaceId: match.workspaceId,
      workspaceName: match.workspaceName,
      inActiveWorkspace: match.inActiveWorkspace,
    };
  }

  listProcesses() {
    return this.processManager.list().map((proc) => this._annotateProcessWorkspace(proc));
  }

  getProcessStatus(id, opts = {}) {
    const status = this.processManager.getStatus(String(id || '').trim(), opts);
    return status ? this._annotateProcessWorkspace(status) : status;
  }

  async sendProcessInput(id, text, opts = {}) {
    try {
      return await this.processManager.sendInput(String(id || '').trim(), text, opts);
    } catch (err) {
      const msg = err?.message || String(err);
      if (/not found/i.test(msg)) {
        err.statusCode = 404;
        err.code = 'PROCESS_NOT_FOUND';
      } else if (/not running|not writable/i.test(msg)) {
        err.statusCode = 409;
        err.code = 'PROCESS_NOT_RUNNING';
      } else {
        err.statusCode = 400;
        err.code = 'INVALID_PROCESS_INPUT';
      }
      throw err;
    }
  }

  killProcess(id) {
    return this.processManager.kill(String(id || '').trim());
  }

  async listMcpServers() {
    await this._ensureInitialized();
    return this.mcpManager.listServers();
  }

  async saveMcpServer(cfg) {
    await this._ensureInitialized();
    return this.mcpManager.saveServer(cfg);
  }

  async connectMcpServer(id) {
    await this._ensureInitialized();
    const result = await this.mcpManager.connectServer(id);
    await this._rebuildWorkspaceContext();
    return result;
  }

  async disconnectMcpServer(id) {
    await this._ensureInitialized();
    const result = await this.mcpManager.disconnectServer(id);
    await this._rebuildWorkspaceContext();
    return result;
  }

  async deleteMcpServer(id) {
    await this._ensureInitialized();
    const result = await this.mcpManager.deleteServer(id);
    await this._rebuildWorkspaceContext();
    return result;
  }

  _readMetaJson(key, fallback) {
    return readMetaJson(this.dbHandle, key, fallback);
  }

  _writeMetaJson(key, value) {
    writeMetaJson(this.dbHandle, key, value);
  }

  // --- Model connection & profile facades (delegated to this.modelService) ---
  _applyModelConnection(opts) { return this.modelService._applyModelConnection(opts); }
  _loadPersistedModelState() { return this.modelService._loadPersistedModelState(); }
  _persistModelSettings() { return this.modelService._persistModelSettings(); }
  _persistModelProfiles() { return this.modelService._persistModelProfiles(); }
  getModelSettings() { return this.modelService.getModelSettings(); }
  updateModelSettings(patch) { return this.modelService.updateModelSettings(patch); }
  saveModelProfile(input) { return this.modelService.saveModelProfile(input); }
  activateModelProfile(id) { return this.modelService.activateModelProfile(id); }
  deleteModelProfile(id) { return this.modelService.deleteModelProfile(id); }
  testModelConnection(opts) { return this.modelService.testModelConnection(opts); }

  _loadPersistedWorkspaceState() {
    let saved = [];
    let savedActiveId = APP_ROOT_WORKSPACE_ID;
    if (this.dbHandle?.db) {
      saved = this._readMetaJson(META_WORKSPACES_KEY, []);
      savedActiveId = this._readMetaJson(META_ACTIVE_WORKSPACE_KEY, APP_ROOT_WORKSPACE_ID);
    } else {
      const fallback = readWorkspaceFallbackFile(this.appRoot);
      if (fallback) {
        saved = fallback.workspaces;
        savedActiveId = fallback.activeWorkspaceId;
      }
    }
    const loaded = loadWorkspaceStateFromMeta({
      savedWorkspaces: saved,
      savedActiveId,
      appRoot: this.appRoot,
      currentActiveId: this._activeWorkspaceId,
      currentWorkspaceRoot: this.workspaceRoot
    });
    this._workspaces = loaded.workspaces;
    this._activeWorkspaceId = loaded.activeWorkspaceId;
    this.workspaceRoot = loaded.workspaceRoot;
  }

  _persistWorkspaceState() {
    if (this.dbHandle?.db) {
      this._writeMetaJson(META_WORKSPACES_KEY, this._workspaces);
      this._writeMetaJson(META_ACTIVE_WORKSPACE_KEY, this._activeWorkspaceId);
    } else {
      writeWorkspaceFallbackFile(this.appRoot, {
        workspaces: this._workspaces,
        activeWorkspaceId: this._activeWorkspaceId
      });
    }
  }

  _assertNotStreaming() {
    if (this._workspaceSwitching) {
      const err = new Error('正在切换项目空间，请稍后再试');
      err.statusCode = 409;
      err.code = 'WORKSPACE_SWITCH_BUSY';
      throw err;
    }
    for (const state of this._sessions.values()) {
      if (state?.isStreaming) {
        const err = new Error('当前有会话正在生成回复，请等待完成或停止后再切换项目空间');
        err.statusCode = 409;
        err.code = 'WORKSPACE_SWITCH_BUSY';
        throw err;
      }
    }
  }

  _getActiveWorkspaceName() {
    if (this._activeWorkspaceId === APP_ROOT_WORKSPACE_ID) {
      return 'Q 工作区 (本体)';
    }
    const found = this._workspaces.find((ws) => ws.id === this._activeWorkspaceId);
    return found?.name || path.basename(this.workspaceRoot) || this.workspaceRoot;
  }

  /**
   * Return saved project workspaces and active workspace metadata.
   */
  getWorkspacesState() {
    return formatWorkspacesState({
      appRoot: this.appRoot,
      workspaceRoot: this.workspaceRoot,
      defaultParentDir: this._defaultWorkspacesParent,
      activeWorkspaceId: this._activeWorkspaceId,
      activeWorkspaceName: this._getActiveWorkspaceName(),
      workspaces: this._workspaces,
      outputDir: this.outputDir,
      outputDirLabel: this.outputDirLabel
    });
  }

  /**
   * Create a new project workspace folder on disk, register it, and optionally hot-switch to it.
   */
  async createWorkspace({ name, parentDir, activate = true } = {}) {
    await this._ensureInitialized();
    const validName = validateWorkspaceName(name);

    const hasExplicitParent = parentDir !== undefined && parentDir !== null && String(parentDir).trim() !== '';
    let resolvedParent = this._defaultWorkspacesParent;
    if (hasExplicitParent) {
      resolvedParent = assertAbsoluteLocalPath(
        String(parentDir).trim(),
        '父目录路径无效',
        '父目录必须是绝对路径'
      );
    }

    const targetPath = path.resolve(resolvedParent, validName);
    if (!sameFsPath(path.dirname(targetPath), resolvedParent)) {
      const err = new Error('项目目录必须位于父目录之下');
      err.statusCode = 403;
      err.code = 'WORKSPACE_PATH_TRAVERSAL';
      throw err;
    }

    if (activate) {
      this._assertNotStreaming();
      this._workspaceSwitching = true;
    }

    let record;
    let committed = false;
    try {
      record = prepareNewWorkspaceDirectory({
        validName,
        hasExplicitParent,
        resolvedParent,
        defaultWorkspacesParent: this._defaultWorkspacesParent
      });

      if (activate) {
        await this._runWithContextRebuildLock(async () => {
          const built = await this._buildWorkspaceContext(record.path, {
            workspaceName: record.name
          });
          this._workspaces.unshift(record);
          this.workspaceRoot = built.workspaceRoot;
          this._activeWorkspaceId = record.id;
          this._commitWorkspaceContext(built);
          this._persistWorkspaceState();
          committed = true;
        });
      } else {
        this._workspaces.unshift(record);
        this._persistWorkspaceState();
        committed = true;
      }
    } catch (err) {
      if (record?.path && !committed) {
        cleanupEmptyWorkspaceDir(record.path);
      }
      throw err;
    } finally {
      if (activate) {
        this._workspaceSwitching = false;
      }
    }

    return {
      workspace: {
        ...record,
        isDefault: false,
        exists: true,
        active: this._activeWorkspaceId === record.id,
      },
      ...this.getWorkspacesState(),
      status: this.getStatus(),
    };
  }

  /**
   * Register and optionally hot-switch to an existing directory on disk.
   */
  async openWorkspace({ path: rawPath, name, activate = true } = {}) {
    await this._ensureInitialized();
    const target = prepareOpenWorkspaceTarget({
      rawPath,
      name,
      appRoot: this.appRoot,
      workspaces: this._workspaces
    });

    if (activate) {
      this._assertNotStreaming();
      this._workspaceSwitching = true;
    }

    try {
      if (target.isAppRoot) {
        if (activate && this._activeWorkspaceId !== APP_ROOT_WORKSPACE_ID) {
          await this._runWithContextRebuildLock(async () => {
            const built = await this._buildWorkspaceContext(this.appRoot, {
              workspaceName: 'Q 工作区 (本体)'
            });
            this._activeWorkspaceId = APP_ROOT_WORKSPACE_ID;
            this.workspaceRoot = built.workspaceRoot;
            this._commitWorkspaceContext(built);
            this._persistWorkspaceState();
          });
        }
        return {
          workspace: {
            id: APP_ROOT_WORKSPACE_ID,
            name: 'Q 工作区 (本体)',
            path: this.appRoot,
            isDefault: true,
            exists: true,
            active: this._activeWorkspaceId === APP_ROOT_WORKSPACE_ID,
          },
          ...this.getWorkspacesState(),
          status: this.getStatus(),
        };
      }

      const nextRecord = target.record;
      if (activate) {
        await this._runWithContextRebuildLock(async () => {
          const built = await this._buildWorkspaceContext(target.targetPath, {
            workspaceName: nextRecord.name
          });
          this._workspaces = [nextRecord, ...this._workspaces.filter((ws) => ws.id !== nextRecord.id)];
          this.workspaceRoot = built.workspaceRoot;
          this._activeWorkspaceId = nextRecord.id;
          this._commitWorkspaceContext(built);
          this._persistWorkspaceState();
        });
      } else {
        this._workspaces = [nextRecord, ...this._workspaces.filter((ws) => ws.id !== nextRecord.id)];
        this._persistWorkspaceState();
      }

      return {
        workspace: {
          ...nextRecord,
          isDefault: false,
          exists: true,
          active: this._activeWorkspaceId === nextRecord.id,
        },
        ...this.getWorkspacesState(),
        status: this.getStatus(),
      };
    } finally {
      if (activate) {
        this._workspaceSwitching = false;
      }
    }
  }

  /**
   * Hot-switch the active project workspace by ID without restarting the server.
   */
  async activateWorkspace(id) {
    await this._ensureInitialized();
    const targetId = String(id || '').trim();
    if (!targetId) {
      const err = new Error('workspace id is required');
      err.statusCode = 400;
      throw err;
    }

    let nextRoot = this.appRoot;
    let found = null;
    if (targetId !== APP_ROOT_WORKSPACE_ID) {
      found = this._workspaces.find((ws) => ws.id === targetId);
      if (!found) {
        const err = new Error('项目空间不存在');
        err.statusCode = 404;
        err.code = 'WORKSPACE_NOT_FOUND';
        throw err;
      }
      if (!isExistingDirectory(found.path)) {
        const err = new Error('该项目空间对应的文件夹已不存在');
        err.statusCode = 400;
        err.code = 'WORKSPACE_DIR_MISSING';
        throw err;
      }
      nextRoot = found.path;
    } else if (!isExistingDirectory(nextRoot)) {
      const err = new Error('默认 Q 工作区目录不存在');
      err.statusCode = 400;
      err.code = 'WORKSPACE_DIR_MISSING';
      throw err;
    }

    if (targetId === this._activeWorkspaceId && sameFsPath(this.workspaceRoot, nextRoot)) {
      return {
        ...this.getWorkspacesState(),
        status: this.getStatus(),
      };
    }

    this._assertNotStreaming();
    this._workspaceSwitching = true;
    try {
      const nextWorkspaceName = targetId === APP_ROOT_WORKSPACE_ID
        ? 'Q 工作区 (本体)'
        : (found?.name || path.basename(nextRoot) || nextRoot);
      await this._runWithContextRebuildLock(async () => {
        const built = await this._buildWorkspaceContext(nextRoot, {
          workspaceName: nextWorkspaceName
        });
        this._activeWorkspaceId = targetId;
        this.workspaceRoot = built.workspaceRoot;
        if (found) {
          found.lastUsedAt = new Date().toISOString();
        }
        this._commitWorkspaceContext(built);
        this._persistWorkspaceState();
      });
    } finally {
      this._workspaceSwitching = false;
    }

    return {
      ...this.getWorkspacesState(),
      status: this.getStatus(),
    };
  }

  /**
   * Rename a saved project workspace's display alias without touching files or folders on disk.
   */
  async renameWorkspace(id, name) {
    await this._ensureInitialized();
    const targetId = String(id || '').trim();
    if (!targetId || targetId === APP_ROOT_WORKSPACE_ID) {
      const err = new Error('默认 Q 工作区不能重命名');
      err.statusCode = 400;
      err.code = 'CANNOT_RENAME_DEFAULT_WORKSPACE';
      throw err;
    }
    const found = this._workspaces.find((ws) => ws.id === targetId);
    if (!found) {
      const err = new Error('项目空间不存在');
      err.statusCode = 404;
      err.code = 'WORKSPACE_NOT_FOUND';
      throw err;
    }

    const nextName = validateWorkspaceAlias(name);
    found.name = nextName;
    this._persistWorkspaceState();

    if (targetId === this._activeWorkspaceId && typeof this.systemPrompt === 'string') {
      const escaped = nextName
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      this.systemPrompt = this.systemPrompt.replace(
        /<workspace_name>[\s\S]*?<\/workspace_name>/,
        () => `<workspace_name>${escaped}</workspace_name>`
      );
    }

    return {
      workspace: {
        ...found,
        isDefault: false,
        exists: isExistingDirectory(found.path),
        active: this._activeWorkspaceId === found.id,
      },
      ...this.getWorkspacesState(),
      status: this.getStatus(),
    };
  }

  /**
   * Remove a workspace metadata record. NEVER deletes user files on disk.
   */
  async deleteWorkspace(id) {
    await this._ensureInitialized();
    const targetId = String(id || '').trim();
    if (!targetId || targetId === APP_ROOT_WORKSPACE_ID) {
      const err = new Error('默认 Q 工作区不能移除');
      err.statusCode = 400;
      err.code = 'CANNOT_DELETE_DEFAULT_WORKSPACE';
      throw err;
    }
    const idx = this._workspaces.findIndex((ws) => ws.id === targetId);
    if (idx === -1) {
      const err = new Error('项目空间不存在');
      err.statusCode = 404;
      err.code = 'WORKSPACE_NOT_FOUND';
      throw err;
    }

    const wasActive = this._activeWorkspaceId === targetId;
    if (wasActive) {
      this._assertNotStreaming();
      this._workspaceSwitching = true;
    }

    try {
      if (wasActive) {
        await this._runWithContextRebuildLock(async () => {
          const built = await this._buildWorkspaceContext(this.appRoot, {
            workspaceName: 'Q 工作区 (本体)'
          });
          const currentIdx = this._workspaces.findIndex((ws) => ws.id === targetId);
          if (currentIdx === -1) {
            const err = new Error('项目空间不存在');
            err.statusCode = 404;
            err.code = 'WORKSPACE_NOT_FOUND';
            throw err;
          }
          this._workspaces.splice(currentIdx, 1);
          this._activeWorkspaceId = APP_ROOT_WORKSPACE_ID;
          this.workspaceRoot = built.workspaceRoot;
          this._commitWorkspaceContext(built);
          this._persistWorkspaceState();
        });
      } else {
        const currentIdx = this._workspaces.findIndex((ws) => ws.id === targetId);
        if (currentIdx === -1) {
          const err = new Error('项目空间不存在');
          err.statusCode = 404;
          err.code = 'WORKSPACE_NOT_FOUND';
          throw err;
        }
        this._workspaces.splice(currentIdx, 1);
        this._persistWorkspaceState();
      }
    } finally {
      if (wasActive) {
        this._workspaceSwitching = false;
      }
    }

    return {
      deletedId: targetId,
      ...this.getWorkspacesState(),
      status: this.getStatus(),
    };
  }

  resolveModelForRole(role, explicitProfileId) { return this.modelService.resolveModelForRole(role, explicitProfileId); }
  listExtensions() { return this.toolRuntime.listExtensions(); }
  setExtensionEnabled(id, enabled) { return this.toolRuntime.setExtensionEnabled(id, enabled); }
  listActiveSubagents() { return this.toolRuntime.listActiveSubagents(); }
  abortSubagent(subagentId) { return this.toolRuntime.abortSubagent(subagentId); }

  _loadPersistedRuntimeSettings() {
    const saved = this._readMetaJson(META_RUNTIME_SETTINGS_KEY, null);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    if (saved.maxToolRounds !== undefined) {
      const n = Number(saved.maxToolRounds);
      if (Number.isFinite(n)) {
        this.config.maxToolRounds = clampMaxToolRounds(n, this.config.maxToolRounds);
      }
    }
    if (typeof saved.deferredToolsEnabled === 'boolean') {
      this._deferredToolsEnabled = saved.deferredToolsEnabled;
    }
    if (['chat_completions', 'responses', 'anthropic_messages', 'gemini_native'].includes(saved.apiProtocol)) {
      this._apiProtocol = saved.apiProtocol;
      this._applyModelConnection({ apiProtocol: this._apiProtocol });
    }
    if (Array.isArray(saved.execPolicyRules)) {
      try {
        this._execPolicyRules = this.permissionManager.setExecPolicyRules(saved.execPolicyRules);
      } catch {
        this._execPolicyRules = [];
      }
    }
    if (saved.modelRouting && typeof saved.modelRouting === 'object') {
      const cleanId = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : null);
      this._modelRouting = {
        researchProfileId: cleanId(saved.modelRouting.researchProfileId),
        workerProfileId: cleanId(saved.modelRouting.workerProfileId),
        utilityProfileId: cleanId(saved.modelRouting.utilityProfileId)
      };
    }
    if (saved.dockerSandbox && typeof saved.dockerSandbox === 'object') {
      const nextDocker = {
        enabled: Boolean(saved.dockerSandbox.enabled),
        image: typeof saved.dockerSandbox.image === 'string' && saved.dockerSandbox.image.trim()
          ? saved.dockerSandbox.image.trim()
          : 'node:22-slim',
        networkDisabled: saved.dockerSandbox.networkDisabled !== false,
        readOnlyRoot: saved.dockerSandbox.readOnlyRoot === true
      };
      if (typeof saved.dockerSandbox.memoryLimit === 'string' && /^\d+[mgk]$/i.test(saved.dockerSandbox.memoryLimit.trim())) {
        nextDocker.memoryLimit = saved.dockerSandbox.memoryLimit.trim();
      }
      if (saved.dockerSandbox.pidsLimit !== undefined && saved.dockerSandbox.pidsLimit !== null && saved.dockerSandbox.pidsLimit !== '') {
        const pids = Number(saved.dockerSandbox.pidsLimit);
        if (Number.isFinite(pids) && pids >= 16) {
          nextDocker.pidsLimit = Math.min(1024, Math.floor(pids));
        }
      }
      this._dockerSandbox = nextDocker;
    }
  }

  _persistRuntimeSettings() {
    this._writeMetaJson(META_RUNTIME_SETTINGS_KEY, {
      maxToolRounds: this.config.maxToolRounds,
      deferredToolsEnabled: Boolean(this._deferredToolsEnabled),
      apiProtocol: this._apiProtocol,
      execPolicyRules: this._execPolicyRules,
      modelRouting: this._modelRouting,
      dockerSandbox: this._dockerSandbox,
      updatedAt: new Date().toISOString()
    });
  }

  async getRuntimeSettings() {
    await this._ensureInitialized();
    return {
      maxToolRounds: this.config.maxToolRounds,
      deferredToolsEnabled: Boolean(this._deferredToolsEnabled),
      apiProtocol: this._apiProtocol,
      execPolicyRules: this.permissionManager.getExecPolicyRules(),
      modelRouting: { ...this._modelRouting },
      dockerSandbox: { ...this._dockerSandbox }
    };
  }

  async updateRuntimeSettings(patch = {}) {
    await this._ensureInitialized();
    const {
      maxToolRounds: nextMaxToolRounds,
      deferredToolsEnabled: nextDeferred,
      deferredChanged,
      apiProtocol: nextApiProtocol,
      apiProtocolChanged,
      execPolicyRules: nextExecPolicyRules,
      execPolicyRulesChanged,
      modelRouting: nextRouting,
      dockerSandbox: nextDocker
    } = applyRuntimeSettingsPatch(
      {
        maxToolRounds: this.config.maxToolRounds,
        deferredToolsEnabled: Boolean(this._deferredToolsEnabled),
        apiProtocol: this._apiProtocol,
        execPolicyRules: this.permissionManager.getExecPolicyRules(),
        modelRouting: this._modelRouting,
        dockerSandbox: this._dockerSandbox
      },
      patch
    );

    this.config.maxToolRounds = nextMaxToolRounds;
    this._deferredToolsEnabled = nextDeferred;
    this._apiProtocol = nextApiProtocol;
    this._modelRouting = nextRouting;
    this._dockerSandbox = nextDocker;
    if (apiProtocolChanged) {
      this._applyModelConnection({ apiProtocol: nextApiProtocol });
    }
    if (execPolicyRulesChanged) {
      this._execPolicyRules = this.permissionManager.setExecPolicyRules(nextExecPolicyRules);
    } else {
      this._execPolicyRules = nextExecPolicyRules;
    }
    this._persistRuntimeSettings();

    if (deferredChanged) {
      await this._rebuildWorkspaceContext();
    }

    return {
      ok: true,
      maxToolRounds: this.config.maxToolRounds,
      deferredToolsEnabled: Boolean(this._deferredToolsEnabled),
      apiProtocol: this._apiProtocol,
      execPolicyRules: this.permissionManager.getExecPolicyRules(),
      modelRouting: { ...this._modelRouting },
      dockerSandbox: { ...this._dockerSandbox }
    };
  }

  recordSessionTrace(sessionId, trace) {
    return recordTraceInMap(this._sessionTraces, sessionId, trace);
  }

  async getSessionTraces(sessionId) {
    await this._ensureInitialized();
    return getTracesFromMap(this._sessionTraces, sessionId);
  }

  async clearSessionTraces(sessionId) {
    await this._ensureInitialized();
    return clearTracesInMap(this._sessionTraces, sessionId);
  }

  getContextBreakdown(sessionId) { return this.sessionService.getContextBreakdown(sessionId); }

  /**
   * Return current runtime status summary.
   */
  getStatus() {
    const toolNames = this.toolRegistry ? this.toolRegistry.list().map((tool) => tool.name) : [];
    const contextFilePaths = this.contextFiles.map((file) => (
      path.relative(this.workspaceRoot, file.path) || file.path
    ));
    const processCount = this.processManager
      .list()
      .filter((proc) => proc.status === 'running')
      .length;
    const mcpConnectedCount = this.mcpManager
      .listServers()
      .filter((srv) => srv.connected)
      .length;
    const modelMeta = this.usageTracker.getModelMeta(this.config.openAiModel);
    let searchProvider = 'duckduckgo';
    try {
      searchProvider = resolveSearchProvider(this._getEffectiveSearchConfig());
    } catch {
      searchProvider = 'duckduckgo';
    }
    return {
      model: this.config.openAiModel,
      contextWindowTokens: modelMeta.contextWindowTokens,
      modelMeta,
      searchProvider,
      lspAvailable: this.lspManager.getStatus().available,
      optionalCapabilities: probeOptionalRuntimeCapabilities(),
      thinkingLevel: this.thinkingLevel,
      baseUrl: this.config.openAiBaseUrl,
      appRoot: this.appRoot,
      workspaceRoot: this.workspaceRoot,
      activeWorkspaceId: this._activeWorkspaceId,
      activeWorkspaceName: this._getActiveWorkspaceName(),
      defaultWorkspacesDir: this._defaultWorkspacesParent,
      outputDir: this.outputDir,
      defaultOutputDir: this.outputDirLabel,
      sessionStore: this.sessionStoreMode,
      sqliteDbPath: this.dbHandle?.dbPath || null,
      permissionMode: this.permissionManager.getMode(),
      processCount,
      mcpConnectedCount,
      cdpConnected: Boolean(this.cdpManager.getStatus().connected),
      cdpAllowInChat: Boolean(this._cdpConfig.allowInChat),
      ripgrepAvailable: Boolean(findRipgrepBinary()),
      features: {
        ftsSearch: typeof this.sessionStore?.searchMessages === 'function',
        memory: Boolean(this.memoryStore),
        persistentJobs: Boolean(this.renderJobStore),
      },
      toolCount: toolNames.length,
      tools: toolNames,
      activeToolCount: this._activeProjectHookedTools.length || toolNames.length,
      deferredToolCount: this._deferredToolNames.size,
      maxToolRounds: this.config.maxToolRounds,
      deferredToolsEnabled: Boolean(this._deferredToolsEnabled),
      apiProtocol: this._apiProtocol,
      chatToolCount: this._chatHookedTools.length,
      chatTools: this._chatHookedTools.map((tool) => tool.name),
      enabledPacks: this.resolvedEnabledPacks.length ? this.resolvedEnabledPacks : this.enabledPacks,
      contextFiles: contextFilePaths
    };
  }

  /**
   * Abort active runs and close storage backends cleanly.
   * @returns {Promise<void>}
   */
  async close() {
    if (this._closed) return;
    this._closed = true;

    for (const controller of this._titleGenInFlight.values()) {
      controller.abort(new DOMException('Runtime shutting down', 'AbortError'));
    }
    this._titleGenInFlight.clear();

    this.permissionManager.cancelSessionPending();
    this.automationManager?.stopScheduler?.();
    this.terminalSessions?.closeAll?.();

    if (this._initPromise) {
      try {
        await this._initPromise;
      } catch {
        // Init failed; proceed with cleanup of any opened resources.
      }
    }

    const pending = [];
    for (const state of this._sessions.values()) {
      state.abortedByReset = true;
      if (state.isStreaming) {
        state.controller?.abort(new DOMException('Runtime shutting down', 'AbortError'));
        state.agent?.abort();
      }
      if (state.activeRunPromise) pending.push(state.activeRunPromise);
      if (state.persistChain) pending.push(state.persistChain);
    }
    for (const task of this._pendingTitleTasks) {
      pending.push(task);
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
    if (this._pendingTitleTasks.size > 0) {
      await Promise.allSettled([...this._pendingTitleTasks]);
    }
    this._sessions.clear();

    try {
      await this._contextRebuildChain;
    } catch {
      // Ignore rebuild failures during shutdown.
    }

    try {
      await this.processManager.shutdownAll();
    } catch (error) {
      console.warn(`[runtime] Error shutting down processes: ${error?.message || error}`);
    }
    try {
      await this.bestOfNManager?.close?.();
    } catch {
      // Ignore Best-of-N cleanup errors during shutdown.
    }
    try {
      await this.mcpManager.disconnectAll();
    } catch (error) {
      console.warn(`[runtime] Error disconnecting MCP servers: ${error?.message || error}`);
    }
    try {
      await this.cdpManager?.disconnect?.();
    } catch (error) {
      console.warn(`[runtime] Error disconnecting CDP: ${error?.message || error}`);
    }
    try {
      await this.lspManager?.shutdownAll?.();
    } catch (error) {
      console.warn(`[runtime] Error shutting down LSP servers: ${error?.message || error}`);
    }

    try {
      await this.sessionStore?.close?.();
    } catch (error) {
      console.warn(`[runtime] Error closing sessionStore: ${error?.message || error}`);
    }
    if (this._ownsDb && this.dbHandle) {
      try {
        this.dbHandle.close();
      } catch (error) {
        console.warn(`[runtime] Error closing SQLite DB: ${error?.message || error}`);
      }
      this.dbHandle = null;
    }
  }
}

/**
 * Factory creating a new AgentRuntime instance. Call `await runtime.init()` before use
 * (methods also lazily initialize on first call).
 * @param {ConstructorParameters<typeof AgentRuntime>[0]} [options]
 * @returns {AgentRuntime}
 */
export function createAgentRuntime(options = {}) {
  return new AgentRuntime(options);
}
