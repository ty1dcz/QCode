// Layer 3: AgentRuntime — integrates config, AI client, agent core, JSONL session tree/store,
// AGENTS.md prompt loading, uploads/vision hydration, and modular tools/extensions.
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { createUserMessage } from '../ai/types.js';
import { ModelClient, isLoopbackBaseUrl } from '../ai/model-client.js';
import { createCompactingTransform } from '../core/context.js';
import { SessionTree } from './session-tree.js';
import { createSessionStore, SqliteSessionStore } from './session-store.js';
import {
  normalizeManualTitle,
  extractFirstUserSummaryInput,
  generateSessionTitle
} from './session-title.js';
import { openAppDatabase } from './sqlite-db.js';
import { createMemoryRepository, createRenderJobStore } from './sqlite-store.js';
import { createMemoryExtension, formatMemoriesPromptSection } from './memory.js';
import { assembleSystemPrompt, formatEnvironmentContext, loadContextFiles } from './prompt-loader.js';
import { createSkillsExtension } from './skills.js';
import { createTools } from '../tools/index.js';
import {
  PERMISSION_MODES,
  createPermissionManager,
  createSafetyGuardExtension
} from './permissions.js';
import { createCheckpointStore, captureToolBefore, captureToolAfter } from './checkpoints.js';
import { createProcessManager } from './process-manager.js';
import { SESSION_WORK_MODES, createPlanTodoManager, createPlanTodoTools } from './plan-todo.js';
import { createMcpManager } from './mcp-client.js';
import { createSubagentTool } from './subagent.js';
import { findRipgrepBinary } from '../tools/pack-coding.js';
import { buildExtractiveSummary, summarizeWithLlm } from './compactor.js';
import { resolveSearchProvider } from '../tools/pack-web.js';
import { DEFAULT_CDP_ENDPOINT, createCdpManager } from '../tools/pack-cdp.js';
import { createUsageTracker } from './usage-tracker.js';
import { sealSecret, openSecret } from './secret-box.js';
import { createLspManager } from './lsp-client.js';
import { buildRepoMap } from './repo-map.js';
import { createWorktreeManager } from './worktree-manager.js';
import { executeRunStream } from './run-stream.js';
import { parseUnifiedDiffHunks, applySingleHunkRevert } from './hunk-patcher.js';
import {
  createAutomationManager,
  probeOptionalRuntimeCapabilities
} from './automation.js';
import {
  recordTraceInMap,
  getTracesFromMap,
  clearTracesInMap
} from './redaction-trace.js';
import {
  resolveCompactMaxTokens,
  computeCompactionSlice,
  formatSessionHistoryEntries,
  calculateContextBreakdown
} from './context-metrics.js';
import {
  LEGACY_ALIAS_TOOLS,
  CDP_TOOLS,
  CHAT_MODE_ALLOWED_TOOLS,
  classifyToolPack,
  extractPatchFilePaths,
  createRuntimeApprovalExtension,
  createPatchGuardExtension,
  createToolSearchExtension
} from './tool-guards.js';
import {
  VALID_THINKING_LEVELS,
  META_MODEL_SETTINGS_KEY,
  META_MODEL_PROFILES_KEY,
  META_PERMISSION_MODE_KEY,
  META_WEB_SEARCH_CONFIG_KEY,
  META_CDP_CONFIG_KEY,
  META_RUNTIME_SETTINGS_KEY,
  SEARCH_PROVIDER_SET,
  normalizeBaseUrl,
  urlOriginKey,
  maskApiKey,
  sanitizeProfilePublic,
  normalizeOptionalSessionMode,
  normalizeThinkingLevel,
  clampMaxToolRounds,
  readMetaJson,
  writeMetaJson,
  normalizeValidatedCdpEndpoint,
  buildPublicSearchConfig,
  applySearchConfigPatch,
  applyRuntimeSettingsPatch,
  parsePersistedModelProfiles,
  buildModelProfileRecord,
  probeModelConnection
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

    this._apiProtocol = options.config?.apiProtocol === 'responses' ? 'responses' : 'chat_completions';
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
    this._initialized = false;
    /** @type {Promise<this> | null} */
    this._initPromise = null;
    this._closed = false;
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

  /**
   * Build context files, tools, extensions, outputDir, and systemPrompt locally for `targetRoot`
   * without mutating runtime state so failed rebuilds leave the current workspace intact.
   * CS2 Demo tools stay rooted at `appRoot` so `tools-bin/`, `demos/`, `renders/`, and `bgm/` stay shared.
   * @param {string} targetRoot
   * @param {{ workspaceName?: string }} [options]
   */
  async _buildWorkspaceContext(targetRoot, options = {}) {
    const resolvedRoot = path.resolve(targetRoot);
    const outputDir = path.resolve(resolvedRoot, this.config.outputDir || 'outputs');
    const outputDirLabel = (path.relative(resolvedRoot, outputDir) || outputDir).replace(/\\/g, '/');
    const isExternalWorkspace = !sameFsPath(resolvedRoot, this.appRoot);

    const contextFiles = await loadContextFiles(resolvedRoot, {
      stopAtDir: isExternalWorkspace ? resolvedRoot : undefined
    });

    const extraSkillDirs = [];
    if (isExternalWorkspace) {
      extraSkillDirs.push(path.join(this.appRoot, 'skills'), path.join(this.appRoot, '.pi', 'skills'));
    }
    const builtinSkillsDir = (process.env.Q_BUILTIN_SKILLS_DIR || '').trim();
    if (builtinSkillsDir && isExistingDirectory(builtinSkillsDir)) {
      const resolvedBuiltin = path.resolve(builtinSkillsDir);
      if (!extraSkillDirs.some((d) => sameFsPath(d, resolvedBuiltin))) {
        extraSkillDirs.push(resolvedBuiltin);
      }
    }

    const approvalExtension = createRuntimeApprovalExtension({
      permissionManager: this.permissionManager,
      getSessionId: (ctx) => ctx?.sessionId ?? this._lastActiveSessionId,
      getEmit: (ctx) => this._activeSessionEmit.get(ctx?.sessionId ?? this._lastActiveSessionId) || null,
      getPlanMode: (ctx) => this.planTodoManager.getWorkMode(ctx?.sessionId ?? this._lastActiveSessionId) === 'plan'
    });

    const patchGuardExtension = createPatchGuardExtension(resolvedRoot);

    const toolSearchExtension = createToolSearchExtension({
      getSessionId: (ctx) => ctx?.sessionId ?? this._lastActiveSessionId,
      getSessionState: (sessionId) => this._sessions.get(sessionId) || null,
      getHookedToolMap: () => this._hookedToolMap,
      getToolPackMap: () => this._toolPackMap,
      getDeferredToolNames: () => this._deferredToolNames
    });

    const planTodoExtension = ({ registerTool }) => {
      const planTodoTools = createPlanTodoTools({
        manager: this.planTodoManager,
        getSessionId: (ctx) => ctx?.sessionId ?? this._lastActiveSessionId,
        getEmit: (ctx) => this._activeSessionEmit.get(ctx?.sessionId ?? this._lastActiveSessionId) || null
      });
      for (const tool of planTodoTools) {
        registerTool(tool);
      }
    };

    const subagentExtension = ({ registerTool }) => {
      registerTool(createSubagentTool({
        getModel: () => this.model,
        getTools: () => this._hookedTools,
        getWorkspaceRoot: () => this.workspaceRoot,
        getThinkingLevel: () => this.thinkingLevel,
        getEmit: (ctx) => this._activeSessionEmit.get(ctx?.sessionId ?? this._lastActiveSessionId) || null,
        getPermissionCheck: () => async (toolName, args, ctx) => {
          const sid = ctx?.sessionId ?? this._lastActiveSessionId;
          const emitFn = this._activeSessionEmit.get(sid) || undefined;
          const planMode = this.planTodoManager.getWorkMode(sid) === 'plan';
          const result = await this.permissionManager.checkAndAwaitApproval({
            sessionId: sid,
            toolName,
            args,
            planMode,
            emitEvent: emitFn,
            signal: ctx?.signal
          });
          if (result.allowed && ctx && typeof ctx === 'object') {
            this._approvedSubagentCtxs.add(ctx);
          }
          return result;
        }
      }));
    };

    const mcpExtension = ({ registerTool }) => {
      for (const tool of this.mcpManager.getRegisteredTools()) {
        registerTool(tool);
      }
    };

    const repoMapExtension = ({ registerTool }) => {
      registerTool({
        name: 'repo_map',
        description: 'Build a compact ranked code structure index (Repo Map) of files and key symbols (JS/TS, Java/Spring, MyBatis XML, Python, Go, Rust) for the workspace. Use this early when exploring an unfamiliar or large repository.',
        parameters: {
          type: 'object',
          properties: {
            focusQuery: {
              type: 'string',
              description: 'Optional keywords, class/method/file names to boost in ranking.'
            },
            subpath: {
              type: 'string',
              description: 'Optional relative subdirectory inside the workspace to scope indexing.'
            },
            maxTokens: {
              type: 'number',
              description: 'Token budget for the returned outline (200-8000, default 1600).'
            },
            maxFiles: {
              type: 'number',
              description: 'Maximum number of ranked files to include (default 60).'
            }
          }
        },
        execute: async (args = {}) => {
          try {
            const map = await buildRepoMap({
              workspaceRoot: resolvedRoot,
              lspManager: this.lspManager,
              focusQuery: typeof args?.focusQuery === 'string' ? args.focusQuery : '',
              subpath: typeof args?.subpath === 'string' ? args.subpath : '',
              ...(Number.isFinite(Number(args?.maxTokens)) ? { maxTokens: Number(args.maxTokens) } : {}),
              ...(Number.isFinite(Number(args?.maxFiles)) ? { maxFiles: Number(args.maxFiles) } : {})
            });
            return {
              content: map.markdown,
              details: {
                fileCount: map.fileCount,
                totalFilesScanned: map.totalFilesScanned,
                truncated: map.truncated,
                cached: map.cached,
                estimatedTokens: map.estimatedTokens
              },
              isError: false
            };
          } catch (error) {
            return {
              content: `repo_map failed: ${error instanceof Error ? error.message : String(error)}`,
              details: { code: error?.code || 'REPO_MAP_ERROR' },
              isError: true
            };
          }
        }
      });
    };

    const effectiveExtensions = [
      createSafetyGuardExtension({ allowedRoots: [resolvedRoot] }),
      patchGuardExtension,
      approvalExtension,
      planTodoExtension,
      subagentExtension,
      mcpExtension,
      repoMapExtension,
      toolSearchExtension,
      createSkillsExtension({ workspaceRoot: resolvedRoot, extraDirs: extraSkillDirs }),
      ...(this.memoryStore
        ? [createMemoryExtension({ memoryStore: this.memoryStore, getSessionId: (ctx) => ctx?.sessionId ?? this._lastActiveSessionId })]
        : []),
      ...this.extensions
    ];

    const { registry, host, tools, enabledPacks } = createTools({
      workspaceRoot: resolvedRoot,
      csDemoRoot: this.appRoot,
      enabledPacks: this.enabledPacks,
      gitPath: this.config.gitPath || undefined,
      chromePath: this.config.chromePath || undefined,
      getSearchConfig: () => this._getEffectiveSearchConfig(),
      includeLegacyAliases: this.includeLegacyAliases,
      processManager: this.processManager,
      cdpManager: this.cdpManager,
      uploadsRoot: this.appRoot,
      extensions: effectiveExtensions
    });

    const hookedTools = this._buildHookedTools(registry, host);
    const hookedToolMap = new Map(hookedTools.map((t) => [t.name, t]));
    const toolPackMap = new Map(tools.map((t) => [t.name, classifyToolPack(t.name)]));
    const cdpConnected = Boolean(
      typeof this.cdpManager?.isConnected === 'function'
        ? this.cdpManager.isConnected()
        : this.cdpManager?.getStatus?.()?.connected
    );
    const deferredToolNames = new Set();
    if (this._deferredToolsEnabled) {
      for (const tool of tools) {
        if (tool.name === 'tool_search' || tool.name === 'apply_patch') continue;
        const pack = toolPackMap.get(tool.name);
        if (pack === 'cs-demo') {
          deferredToolNames.add(tool.name);
        } else if (pack === 'cdp' && !cdpConnected) {
          deferredToolNames.add(tool.name);
        } else if (LEGACY_ALIAS_TOOLS.has(tool.name)) {
          deferredToolNames.add(tool.name);
        }
      }
    }
    const activeProjectTools = tools.filter((t) => !deferredToolNames.has(t.name));
    const activeProjectHookedTools = hookedTools.filter((t) => !deferredToolNames.has(t.name));
    const deferredTools = tools.filter((t) => deferredToolNames.has(t.name));

    const allowCdpInChat = Boolean(this._cdpConfig.allowInChat);
    const isAllowedInChat = (tool) => (
      CHAT_MODE_ALLOWED_TOOLS.has(tool.name) ||
      (allowCdpInChat && CDP_TOOLS.has(tool.name))
    );
    const chatTools = tools.filter(isAllowedInChat);
    const chatHookedTools = hookedTools.filter(isAllowedInChat);
    const rendersLine = isExternalWorkspace
      ? `- CS2 highlight videos, thumbnails, and storyboards stay in \`${path.join(this.appRoot, 'renders')}\` (handled automatically by \`cs_demo_render\`).`
      : '- CS2 highlight videos, thumbnails, and storyboards stay in `renders/` (handled automatically by `cs_demo_render`).';
    const bgmLine = isExternalWorkspace
      ? `- Original and uploaded BGM audio files stay in \`${path.join(this.appRoot, 'bgm')}\` (handled automatically by \`cs_demo_compose_bgm\`).`
      : '- Original and uploaded BGM audio files stay in `bgm/` (handled automatically by `cs_demo_compose_bgm`).';

    const outputPolicySection = {
      title: 'Default Output Directory',
      content: [
        `When generating any new standalone output file (reports, markdown, text, JSON, CSV, summaries, exported data, etc.) and the user did NOT specify an output path, ALWAYS save it under \`${outputDirLabel}/\` (for example \`${outputDirLabel}/report.md\` or \`${outputDirLabel}/export.json\`). Never scatter generated output files into the workspace root.`,
        rendersLine,
        bgmLine,
        '- Only write outside these folders when the user explicitly gives a target path or asks to edit existing project files.',
      ].join('\n'),
    };

    const explorationEfficiencySection = {
      title: 'Large Repository Exploration',
      content: [
        '- Use `repo_map` (with optional `focusQuery` / `subpath`) first on unfamiliar or large repositories to locate key files and symbols.',
        '- Prefer `search_files` / `glob` over blind recursive directory dumps to locate relevant files and symbols quickly.',
        '- Read targeted line ranges (`offset`/`limit`) instead of loading entire large files into context.',
        '- Batch independent read-only tool calls in parallel to minimize round trips and token growth.'
      ].join('\n'),
    };

    const extraPromptSections = [outputPolicySection, explorationEfficiencySection];
    if (deferredTools.length > 0) {
      /** @type {Map<string, string[]>} */
      const byPack = new Map();
      for (const tool of deferredTools) {
        const pack = toolPackMap.get(tool.name) || 'other';
        if (!byPack.has(pack)) byPack.set(pack, []);
        byPack.get(pack).push(tool.name);
      }
      const packLines = [...byPack.entries()].map(([pack, names]) => `- ${pack}: ${names.join(', ')}`);
      extraPromptSections.push({
        title: 'Deferred Tools (On-Demand)',
        content: [
          'The following domain/legacy tools are deferred to save context tokens. Call `tool_search({ query, pack, activate: true })` to inspect and activate them when needed:',
          ...packLines
        ].join('\n')
      });
    }
    extraPromptSections.push(...host.getPromptSections());

    const codexPolicy = this.permissionManager.getCodexPolicy();
    const resolvedWorkspaceName =
      typeof options?.workspaceName === 'string' && options.workspaceName.trim()
        ? options.workspaceName.trim()
        : this._getActiveWorkspaceName();
    const projectEnvContext = formatEnvironmentContext({
      cwd: resolvedRoot,
      platform: process.platform,
      shell: process.platform === 'win32' ? 'powershell' : (process.env.SHELL || 'sh'),
      approvalPolicy: codexPolicy.approvalPolicy,
      sandboxMode: codexPolicy.sandboxMode,
      currentDate: new Date().toISOString().slice(0, 10),
      workspaceName: resolvedWorkspaceName,
      sessionMode: 'project'
    });

    const systemPrompt = assembleSystemPrompt({
      basePrompt: this.config.systemPrompt,
      contextFiles,
      tools: activeProjectTools,
      cwd: resolvedRoot,
      environmentContext: projectEnvContext,
      extraSections: extraPromptSections
    });

    const chatSystemPrompt = assembleSystemPrompt({
      basePrompt: this.config.systemPrompt,
      contextFiles: [],
      tools: chatTools,
      cwd: '',
      extraSections: [
        {
          title: 'Session Mode',
          content: allowCdpInChat
            ? 'You are in standalone chat mode (聊天). This conversation is NOT bound to any project workspace. Local filesystem, terminal, Git, data-file, and CS2 demo tools are disabled. CDP browser control tools (`cdp_*`) are enabled by user setting alongside web search/fetch, weather, time, calculator, and cross-session long-term memory tools. Do not claim to have read or modified local project files.'
            : 'You are in standalone chat mode (聊天). This conversation is NOT bound to any project workspace. Local filesystem, terminal, Git, data-file, and CS2 demo tools are disabled. Use only web search/fetch, weather, time, calculator, and cross-session long-term memory tools when helpful. Do not claim to have read or modified local project files.'
        }
      ]
    });

    return {
      workspaceRoot: resolvedRoot,
      outputDir,
      outputDirLabel,
      contextFiles,
      toolRegistry: registry,
      extensionHost: host,
      tools,
      resolvedEnabledPacks: enabledPacks,
      hookedTools,
      hookedToolMap,
      toolPackMap,
      activeProjectTools,
      activeProjectHookedTools,
      deferredTools,
      deferredToolNames,
      chatHookedTools,
      systemPrompt,
      chatSystemPrompt,
    };
  }

  _commitWorkspaceContext(built) {
    this.outputDir = built.outputDir;
    this.outputDirLabel = built.outputDirLabel;
    this.contextFiles = built.contextFiles;
    this.toolRegistry = built.toolRegistry;
    this.extensionHost = built.extensionHost;
    this.tools = built.tools;
    this.resolvedEnabledPacks = built.resolvedEnabledPacks;
    this._hookedTools = built.hookedTools;
    this._hookedToolMap = built.hookedToolMap;
    this._toolPackMap = built.toolPackMap;
    this._activeProjectTools = built.activeProjectTools;
    this._activeProjectHookedTools = built.activeProjectHookedTools;
    this._deferredTools = built.deferredTools;
    this._deferredToolNames = built.deferredToolNames;
    this._chatHookedTools = built.chatHookedTools;
    this.systemPrompt = built.systemPrompt;
    this._chatSystemPrompt = built.chatSystemPrompt;
    if (built.workspaceRoot && !sameFsPath(this._lspWorkspaceRoot, built.workspaceRoot)) {
      const oldLsp = this.lspManager;
      this.lspManager = createLspManager({ workspaceRoot: built.workspaceRoot });
      this._lspWorkspaceRoot = built.workspaceRoot;
      oldLsp?.shutdownAll?.().catch(() => {});
    }
  }

  /**
   * Serialize context rebuilds and workspace switches so concurrent MCP events
   * and `activateWorkspace` calls never race or commit a stale workspace root.
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  _runWithContextRebuildLock(fn) {
    const run = this._contextRebuildChain.then(fn, fn);
    this._contextRebuildChain = run.catch(() => {});
    return run;
  }

  /**
   * Reload context files, tools, extensions, outputDir, and systemPrompt for the active `workspaceRoot`.
   */
  async _rebuildWorkspaceContext(targetRoot) {
    return this._runWithContextRebuildLock(async () => {
      if (this._closed) return;
      const effectiveRoot = targetRoot ?? this.workspaceRoot;
      const built = await this._buildWorkspaceContext(effectiveRoot);
      if (this._closed) return;
      this._commitWorkspaceContext(built);
    });
  }

  /**
   * Schedule a serialized context rebuild after an MCP server update or unexpected exit.
   */
  _scheduleMcpContextRebuild() {
    if (this._closed) return;
    this._runWithContextRebuildLock(async () => {
      if (this._closed || !this._initialized) return;
      const built = await this._buildWorkspaceContext(this.workspaceRoot);
      if (this._closed) return;
      this._commitWorkspaceContext(built);
    }).catch((err) => {
      console.warn(`[runtime] Failed to rebuild workspace context after MCP change: ${err?.message || err}`);
    });
  }

  /** @returns {Promise<void>} */
  async _ensureInitialized() {
    if (!this._initialized) {
      await this.init();
    }
  }

  /**
   * Wrap registered tools so `tool_call` and `tool_result` extension hooks run cleanly.
   * @param {import('./extensions.js').ToolRegistry} registry
   * @param {import('./extensions.js').ExtensionHost} host
   */
  _buildHookedTools(registry, host) {
    return registry.list().map((tool) => ({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      promptSnippet: tool.promptSnippet,
      parameters: tool.parameters,
      execute: async (args, ctx = {}) => {
        const cwd = ctx?.cwd ?? this.workspaceRoot;
        const sessionId = ctx?.sessionId ?? this._lastActiveSessionId;
        const isSubagentPreApproved = Boolean(ctx && this._approvedSubagentCtxs.has(ctx));
        if (isSubagentPreApproved) {
          this._approvedSubagentCtxs.delete(ctx);
        }

        const callHook = await host.emitHook('tool_call', {
          toolName: tool.name,
          args,
          cwd,
          sessionId,
          signal: ctx?.signal,
          ...(isSubagentPreApproved ? { _subagentPreApproved: true } : {})
        });

        if (callHook?.block === true || callHook?.cancelled === true) {
          return {
            content: callHook.reason || `Tool call blocked by extension: ${tool.name}`,
            details: { blocked: true, toolName: tool.name },
            isError: true
          };
        }

        const effectiveArgs = callHook?.args !== undefined ? callHook.args : args;
        const sessionState = sessionId ? this._sessions.get(sessionId) : null;
        const sessionMode = sessionState?.tree?.getHeader?.()?.mode === 'chat' ? 'chat' : 'project';
        const activeCheckpoint = sessionId && sessionMode !== 'chat'
          ? (this._activeCheckpoints.get(sessionId) || null)
          : null;
        const activeEmit = sessionId ? (this._activeSessionEmit.get(sessionId) || null) : null;

        const beforeStates = [];
        if (activeCheckpoint) {
          if (tool.name === 'apply_patch') {
            for (const patchPath of extractPatchFilePaths(effectiveArgs)) {
              const bs = captureToolBefore({
                checkpointStore: this.checkpointStore,
                activeCheckpoint,
                toolName: 'edit',
                args: { path: patchPath },
                cwd
              });
              if (bs) beforeStates.push(bs);
            }
          } else {
            const bs = captureToolBefore({
              checkpointStore: this.checkpointStore,
              activeCheckpoint,
              toolName: tool.name,
              args: effectiveArgs,
              cwd
            });
            if (bs) beforeStates.push(bs);
          }
        }

        const result = await registry.execute(tool.name, effectiveArgs, {
          ...ctx,
          ...(sessionId ? { sessionId } : {})
        });

        for (const bs of beforeStates) {
          captureToolAfter({
            checkpointStore: this.checkpointStore,
            beforeState: bs,
            isError: Boolean(result?.isError),
            onEvent: activeEmit
          });
        }

        const resultHook = await host.emitHook('tool_result', {
          toolName: tool.name,
          args: effectiveArgs,
          result,
          isError: result.isError,
          cwd,
          sessionId
        });

        return resultHook?.result !== undefined ? resultHook.result : result;
      }
    }));
  }

  /**
   * Build display history entries along the active branch of a SessionTree.
   * @param {SessionTree} tree
   * @returns {{ sessionId: string, history: Array<{ role: string, content: string, entryId: string, parentId: string | null, toolNames?: string[], isError?: boolean, timestamp?: number }>, leafId: string | null, mode: 'chat' | 'project', workspaceId: string | null, workspaceName: string, title: string, titleSource: 'auto' | 'llm' | 'manual' }}
   */
  _formatHistory(tree) {
    const history = formatSessionHistoryEntries(tree);
    const meta = this._getSessionMetaFromTree(tree);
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
  }

  _resolveWorkspaceDisplayName(mode, workspaceId, cwd = '') {
    return resolveWorkspaceDisplayName(this._workspaces, mode, workspaceId, cwd);
  }

  _getSessionMetaFromTree(tree) {
    const header = tree?.getHeader?.() || {};
    const mode = header.mode === 'chat' ? 'chat' : 'project';
    const workspaceId = mode === 'chat' ? null : (header.workspaceId ?? null);
    const cwd = mode === 'chat' ? '' : (header.cwd || '');
    return {
      mode,
      workspaceId,
      workspaceName: this._resolveWorkspaceDisplayName(mode, workspaceId, cwd)
    };
  }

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

  _createUnpersistedSessionTree(sessionId, defaults = {}) {
    const mode = defaults?.mode === 'chat' ? 'chat' : 'project';
    let workspaceId = null;
    if (mode === 'project') {
      if (defaults?.workspaceId !== undefined && defaults?.workspaceId !== null) {
        workspaceId = this._validateProjectWorkspaceId(defaults.workspaceId);
      } else {
        workspaceId = this._activeWorkspaceId;
      }
    }
    const sessionCwd = mode === 'chat' ? '' : this._resolveWorkspacePath(workspaceId);
    return SessionTree.create(sessionId, sessionCwd, undefined, { mode, workspaceId });
  }

  /**
   * Return resolved mode and workspace metadata for a session without mutating in-memory state or firing hooks.
   * @param {string} sessionId
   * @returns {Promise<{ mode: 'chat' | 'project', workspaceId: string | null, workspaceName: string }>}
   */
  async getSessionMeta(sessionId) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim();
    const defaultMeta = () => {
      const workspaceId = this._activeWorkspaceId;
      return {
        mode: 'project',
        workspaceId,
        workspaceName: this._resolveWorkspaceDisplayName('project', workspaceId, this.workspaceRoot)
      };
    };
    if (!id) {
      return defaultMeta();
    }
    const existing = this._sessions.get(id);
    if (existing) {
      return this._getSessionMetaFromTree(existing.tree);
    }
    const existsInStore = typeof this.sessionStore.exists === 'function'
      ? await this.sessionStore.exists(id)
      : null;
    if (existsInStore === false) {
      return defaultMeta();
    }
    if (this.sessionStore instanceof SqliteSessionStore && this.dbHandle?.db) {
      const row = this.dbHandle.db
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
        workspaceName: this._resolveWorkspaceDisplayName(mode, workspaceId, cwd)
      };
    }
    const tree = await this.sessionStore.load(id);
    return this._getSessionMetaFromTree(tree);
  }

  /**
   * Ensure a session state exists in memory, loading from sessionStore if needed.
   * `defaults` are applied ONLY when the session does not yet exist in memory or storage.
   * @param {string} [sessionId]
   * @param {{ mode?: 'chat' | 'project', workspaceId?: string | null }} [defaults]
   * @returns {Promise<SessionState>}
   */
  async _getSessionState(sessionId, defaults = {}) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim() || randomUUID();
    const existing = this._sessions.get(id);
    if (existing) {
      const isEmptyTree = (tree) => (
        typeof tree?.getEntries === 'function'
          ? tree.getEntries().length === 0
          : (tree?.entries?.length ?? 0) === 0
      );
      if (isEmptyTree(existing.tree) && !existing.isStreaming && defaults?.mode) {
        const existsInStore = typeof this.sessionStore.exists === 'function'
          ? await this.sessionStore.exists(id)
          : null;
        if (
          existsInStore === false &&
          this._sessions.get(id) === existing &&
          isEmptyTree(existing.tree) &&
          !existing.isStreaming
        ) {
          existing.tree = this._createUnpersistedSessionTree(id, defaults);
          existing.agent = null;
        }
      }
      return existing;
    }

    const existsInStore = typeof this.sessionStore.exists === 'function'
      ? await this.sessionStore.exists(id)
      : null;

    let tree;
    let isNew;
    if (existsInStore === false) {
      tree = this._createUnpersistedSessionTree(id, defaults);
      isNew = true;
    } else {
      tree = await this.sessionStore.load(id);
      if (existsInStore === null && tree.entries.length === 0 && (defaults?.mode || defaults?.workspaceId !== undefined)) {
        tree = this._createUnpersistedSessionTree(id, defaults);
      }
      isNew = tree.entries.length === 0;
    }

    /** @type {SessionState} */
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
    this._sessions.set(id, state);

    if (this.extensionHost) {
      await this.extensionHost.emitHook('session_start', {
        sessionId: id,
        tree,
        isNew
      });
    }
    return state;
  }

  /**
   * Retrieve an existing session or initialize a new in-memory SessionTree.
   * @param {string} [sessionId]
   * @returns {Promise<{ sessionId: string, tree: SessionTree }>}
   */
  async getOrCreateSession(sessionId) {
    const state = await this._getSessionState(sessionId);
    return { sessionId: state.sessionId, tree: state.tree };
  }

  /**
   * Create and persist a brand new session.
   * @param {string} [cwd]
   * @param {{ mode?: 'chat' | 'project', workspaceId?: string | null }} [opts]
   * @returns {Promise<{ sessionId: string, mode: 'chat' | 'project', workspaceId: string | null, workspaceName: string, tree: SessionTree }>}
   */
  async createSession(cwd, opts = {}) {
    await this._ensureInitialized();
    const sessionId = randomUUID();
    const mode = normalizeOptionalSessionMode(opts?.mode) ?? 'project';
    let workspaceId = null;
    if (mode === 'project') {
      if (opts?.workspaceId === undefined) {
        workspaceId = this._activeWorkspaceId;
      } else if (opts.workspaceId === null) {
        workspaceId = null;
      } else {
        workspaceId = this._validateProjectWorkspaceId(opts.workspaceId);
      }
    }
    const sessionCwd = mode === 'chat' ? '' : (cwd || this._resolveWorkspacePath(workspaceId));
    const tree = SessionTree.create(sessionId, sessionCwd, undefined, { mode, workspaceId });
    await this.sessionStore.saveTree(tree);

    /** @type {SessionState} */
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
    this._sessions.set(sessionId, state);

    if (this.extensionHost) {
      await this.extensionHost.emitHook('session_start', {
        sessionId,
        tree,
        isNew: true
      });
    }

    const workspaceName = this._resolveWorkspaceDisplayName(mode, workspaceId, sessionCwd);
    return { sessionId, mode, workspaceId, workspaceName, tree };
  }

  /**
   * List recent sessions from the configured session store.
   * @param {number} [limit]
   * @param {{ mode?: 'all' | 'chat' | 'project', workspaceId?: string }} [filter]
   * @returns {Promise<Array<{ sessionId: string, title: string, updatedAt: string, leafId?: string | null, entryCount?: number, mode: 'chat' | 'project', workspaceId: string | null, workspaceName: string }>>}
   */
  async listSessions(limit = 50, filter = {}) {
    await this._ensureInitialized();
    const items = await this.sessionStore.listSessions(limit, filter);
    return items.map((item) => {
      const mode = item.mode === 'chat' ? 'chat' : 'project';
      const workspaceId = mode === 'chat' ? null : (item.workspaceId ?? null);
      const workspaceName = this._resolveWorkspaceDisplayName(mode, workspaceId, item.cwd || '');
      return {
        ...item,
        mode,
        workspaceId,
        workspaceName
      };
    });
  }

  /**
   * Full-text search across persisted session entries (FTS5 trigram + LIKE fallback).
   * @param {string} query
   * @param {{ sessionId?: string, mode?: 'all' | 'chat' | 'project', workspaceId?: string, limit?: number }} [options]
   */
  async searchMessages(query, options = {}) {
    await this._ensureInitialized();
    if (typeof this.sessionStore.searchMessages !== 'function') {
      return [];
    }
    const results = await this.sessionStore.searchMessages(query, options);
    return results.map((item) => {
      const mode = item.mode === 'chat' ? 'chat' : 'project';
      const workspaceId = mode === 'chat' ? null : (item.workspaceId ?? null);
      const workspaceName = this._resolveWorkspaceDisplayName(mode, workspaceId, item.cwd || '');
      return {
        ...item,
        mode,
        workspaceId,
        workspaceName
      };
    });
  }

  /**
   * List persisted cross-session long-term memories.
   * @param {{ category?: string, limit?: number }} [options]
   */
  async listMemories(options = {}) {
    await this._ensureInitialized();
    if (!this.memoryStore) return [];
    return this.memoryStore.list(options);
  }

  /**
   * Search persisted cross-session long-term memories.
   * @param {string} query
   * @param {{ category?: string, limit?: number }} [options]
   */
  async searchMemories(query, options = {}) {
    await this._ensureInitialized();
    if (!this.memoryStore) return [];
    return this.memoryStore.search(query, options);
  }

  /**
   * Save or update a persistent long-term memory entry.
   * @param {{ key?: string, content: string, category?: string, tags?: string[], sourceSessionId?: string | null }} input
   */
  async saveMemory(input = {}) {
    await this._ensureInitialized();
    if (!this.memoryStore) {
      const err = new Error('Long-term memory requires SQLite session store.');
      err.statusCode = 501;
      throw err;
    }
    return this.memoryStore.save({
      ...input,
      sourceSessionId: input.sourceSessionId ?? this._lastActiveSessionId ?? null,
    });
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

  /**
   * Return formatted branch history for a session.
   * @param {string} sessionId
   * @returns {Promise<{ sessionId: string, history: Array<{ role: string, content: string, entryId: string, parentId: string | null, toolNames?: string[], isError?: boolean, timestamp?: number }>, leafId: string | null }>}
   */
  async getHistory(sessionId) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim();
    if (id) {
      const existing = this._sessions.get(id);
      if (existing) {
        return this._formatHistory(existing.tree);
      }
      const existsInStore = typeof this.sessionStore.exists === 'function'
        ? await this.sessionStore.exists(id)
        : null;
      if (existsInStore === false) {
        return this._formatHistory(this._createUnpersistedSessionTree(id));
      }
    }
    const state = await this._getSessionState(sessionId);
    return this._formatHistory(state.tree);
  }

  /**
   * Return the full session tree snapshot.
   * @param {string} sessionId
   * @returns {Promise<{ sessionId: string, header: Object, leafId: string | null, entries: Array<Object> }>}
   */
  async getTree(sessionId) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim();
    if (id) {
      const existing = this._sessions.get(id);
      if (existing) {
        return existing.tree.getTree();
      }
      const existsInStore = typeof this.sessionStore.exists === 'function'
        ? await this.sessionStore.exists(id)
        : null;
      if (existsInStore === false) {
        return this._createUnpersistedSessionTree(id).getTree();
      }
    }
    const state = await this._getSessionState(sessionId);
    return state.tree.getTree();
  }

  /**
   * Switch the active branch leaf of a session and persist the updated tree.
   * @param {string} sessionId
   * @param {string | null} leafId
   */
  async branchSession(sessionId, leafId) {
    const state = await this._getSessionState(sessionId);
    if (state.isStreaming) {
      const err = new Error('Cannot switch branch while session is streaming.');
      err.code = 'SESSION_BUSY';
      err.statusCode = 409;
      throw err;
    }
    state.tree.setLeaf(leafId);
    state.agent = null;
    await this.sessionStore.saveTree(state.tree);
    return this._formatHistory(state.tree);
  }

  /**
   * Fork a session branch at `entryId` into a new independent session.
   * @param {string} sessionId
   * @param {string | null} entryId
   * @returns {Promise<{ sessionId: string, history: Array<any>, leafId: string | null }>}
   */
  async forkSession(sessionId, entryId) {
    const state = await this._getSessionState(sessionId);
    const newSessionId = randomUUID();
    const forkedTree = state.tree.fork(entryId, newSessionId);
    await this.sessionStore.saveTree(forkedTree);

    this._sessions.set(newSessionId, {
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

    if (this.extensionHost) {
      await this.extensionHost.emitHook('session_start', {
        sessionId: newSessionId,
        tree: forkedTree,
        isNew: false,
        forkedFrom: sessionId
      });
    }

    return this._formatHistory(forkedTree);
  }

  /**
   * Compact older turns on the active branch into a `compaction` entry preserving recent tool pairs.
   * @param {string} sessionId
   * @param {{ keepRecent?: number, summary?: string, useLlm?: boolean }} [options]
   * @returns {Promise<{ compacted: boolean, entry: Object | null, history: Array<any>, leafId: string | null, source: string, warning?: string }>}
   */
  async compactSession(sessionId, { keepRecent = 8, summary, useLlm = true } = {}) {
    const state = await this._getSessionState(sessionId);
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
          const llmRes = await summarizeWithLlm({
            model: this._wrapModelForUsage(this.model, {
              sessionId: state.sessionId,
              modelName: this.config.openAiModel,
              source: 'compact'
            }),
            modelName: this.config.openAiModel,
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
      await this.sessionStore.appendEntry(state.sessionId, entry, { header: state.tree.getHeader() });
      if (this.extensionHost) {
        await this.extensionHost.emitHook('session_compact', {
          sessionId: state.sessionId,
          entry,
          tree: state.tree
        });
      }
    }

    const { history, leafId } = this._formatHistory(state.tree);
    return {
      compacted: Boolean(entry),
      entry,
      history,
      leafId,
      source: entry ? source : 'none',
      ...(entry && warning ? { warning } : {})
    };
  }

  /**
   * Manually rename a session, locking its title against automatic LLM updates.
   * @param {string} sessionId
   * @param {string} rawTitle
   * @returns {Promise<{ ok: true, sessionId: string, title: string, titleSource: 'manual' }>}
   */
  async renameSession(sessionId, rawTitle) {
    await this._ensureInitialized();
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

    this._titleGenInFlight.get(id)?.abort();

    const state = this._sessions.get(id);
    if (state) {
      state.tree.setTitle(cleanTitle, 'manual');
      if (state.persistChain) {
        await state.persistChain.catch(() => {});
      }
    }

    const res = typeof this.sessionStore.updateTitle === 'function'
      ? await this.sessionStore.updateTitle(id, cleanTitle, { source: 'manual', onlyIfAuto: false })
      : { updated: false, reason: 'not_found' };

    if (!res?.updated && res?.reason === 'not_found') {
      const targetState = await this._getSessionState(id);
      targetState.tree.setTitle(cleanTitle, 'manual');
      await this.sessionStore.saveTree(targetState.tree);
    }

    const emitFn = this._activeSessionEmit.get(id);
    if (typeof emitFn === 'function') {
      try {
        emitFn({ type: 'session_title', sessionId: id, title: cleanTitle, titleSource: 'manual' });
      } catch {
        // Ignore observer errors.
      }
    }

    return { ok: true, sessionId: id, title: cleanTitle, titleSource: 'manual' };
  }

  /**
   * Schedule non-blocking LLM session title summarization for sessions whose titleSource is still `'auto'`.
   * Never throws or disrupts an active turn.
   * @param {{ sessionId: string, state: SessionState, userText?: string, attachments?: Array<any> }} [params]
   * @returns {Promise<void> | null}
   */
  _scheduleAutoSessionTitle({ sessionId, state, userText = '', attachments = [] } = {}) {
    if (!this._autoTitleEnabled || this._closed) return null;
    if (!sessionId || !state || state.abortedByReset) return null;
    if (this._titleGenInFlight.has(sessionId)) return null;
    if (state.tree?.getTitleSource?.() !== 'auto') return null;
    if (!this.model || typeof this.model.stream !== 'function') return null;
    if (
      this.model instanceof ModelClient &&
      !this.model.apiKey &&
      !isLoopbackBaseUrl(this.model.baseUrl)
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
    this._titleGenInFlight.set(sessionId, titleController);

    /** @type {Promise<void>} */
    let task;
    task = (async () => {
      await Promise.resolve();
      try {
        if (
          this._closed ||
          titleController.signal.aborted ||
          state.abortedByReset ||
          state.tree?.getTitleSource?.() !== 'auto'
        ) {
          return;
        }

        const generated = await generateSessionTitle({
          model: this.model,
          userText: input.userText,
          attachmentNames: input.attachmentNames,
          signal: titleController.signal,
          timeoutMs: 15000
        });

        if (
          !generated ||
          this._closed ||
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
          this._closed ||
          titleController.signal.aborted ||
          state.abortedByReset ||
          state.tree?.getTitleSource?.() !== 'auto'
        ) {
          return;
        }

        const res = typeof this.sessionStore.updateTitle === 'function'
          ? await this.sessionStore.updateTitle(sessionId, generated, { source: 'llm', onlyIfAuto: true })
          : null;

        if (
          res?.updated &&
          !this._closed &&
          !titleController.signal.aborted &&
          !state.abortedByReset &&
          state.tree?.getTitleSource?.() === 'auto'
        ) {
          const finalTitle = typeof res.title === 'string' && res.title ? res.title : generated;
          state.tree.setTitle(finalTitle, 'llm');
          const emitFn = this._activeSessionEmit.get(sessionId);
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
        if (this._titleGenInFlight.get(sessionId) === titleController) {
          this._titleGenInFlight.delete(sessionId);
        }
        this._pendingTitleTasks.delete(task);
      }
    })();

    this._pendingTitleTasks.add(task);
    return task;
  }

  /**
   * Clear a session from storage and evict its in-memory state.
   * @param {string} sessionId
   * @returns {Promise<{ ok: true }>}
   */
  async resetSession(sessionId) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim();
    if (!id) return { ok: true };

    this._titleGenInFlight.get(id)?.abort();
    this.permissionManager.cancelSessionPending(id);
    this.permissionManager.clearSessionApprovals(id);
    this._sessionTraces.delete(id);

    const state = this._sessions.get(id);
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
      if (this._sessions.get(id) === state) {
        this._sessions.delete(id);
      }
    }

    await this.sessionStore.clearSession(id);
    return { ok: true };
  }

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

  _wrapModelForUsage(baseModel, { sessionId, modelName, source }) {
    if (!baseModel || typeof baseModel.stream !== 'function') return baseModel;
    const tracker = this.usageTracker;
    const startedAt = performance.now();
    let recorded = false;
    const record = (usage) => {
      if (recorded || !usage || typeof usage !== 'object') return;
      recorded = true;
      try {
        tracker.recordUsage({
          sessionId: sessionId || this._lastActiveSessionId || 'default',
          model: modelName || baseModel.model || this.config.openAiModel,
          usage,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          source
        });
      } catch (err) {
        console.warn(`[runtime] Failed to record ${source} usage: ${err?.message || err}`);
      }
    };
    return {
      stream: async function* (opts = {}) {
        const inner = baseModel.stream(opts);
        for await (const ev of inner) {
          if (ev?.type === 'usage' && ev.usage && typeof ev.usage === 'object') {
            record(ev.usage);
          } else if (ev?.type === 'done') {
            const doneUsage = ev.usage ?? ev.message?.usage;
            if (doneUsage && typeof doneUsage === 'object') {
              record(doneUsage);
            }
          }
          yield ev;
        }
      }
    };
  }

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

  async revertCheckpointHunk({ checkpointId, relPath, hunkIndex } = {}) {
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
      const err = new Error(`Diff for ${normalizedRel} is truncated and cannot be hunk-reverted safely.`);
      err.statusCode = 409;
      err.code = 'DIFF_TRUNCATED';
      throw err;
    }
    if (file.skippedReason || !file.unified) {
      const err = new Error(`No revertible diff available for ${normalizedRel}.`);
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
    return applySingleHunkRevert({
      absPath,
      workspaceRoot: detail.workspaceRoot,
      hunk
    });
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

  async getUsageSummary(opts = {}) {
    await this._ensureInitialized();
    return this.usageTracker.getUsageSummary(opts);
  }

  async listModelMeta() {
    await this._ensureInitialized();
    return this.usageTracker.listModelMeta();
  }

  async setModelMeta(model, patch) {
    await this._ensureInitialized();
    try {
      return this.usageTracker.setModelMeta(model, patch);
    } catch (err) {
      if (err instanceof TypeError || err instanceof RangeError) {
        err.statusCode = 400;
        err.code = 'INVALID_MODEL_META';
      }
      throw err;
    }
  }

  async getRepoMap(opts = {}) {
    await this._ensureInitialized();
    try {
      return await buildRepoMap({
        workspaceRoot: this.workspaceRoot,
        lspManager: this.lspManager,
        subpath: typeof opts?.subpath === 'string' ? opts.subpath : '',
        focusQuery: typeof opts?.focusQuery === 'string' ? opts.focusQuery : '',
        ...(opts?.maxTokens !== undefined && opts?.maxTokens !== '' ? { maxTokens: Number(opts.maxTokens) } : {}),
        ...(opts?.maxFiles !== undefined && opts?.maxFiles !== '' ? { maxFiles: Number(opts.maxFiles) } : {})
      });
    } catch (error) {
      if (
        !error?.statusCode &&
        (error?.code === 'PATH_TRAVERSAL' || /escapes workspace root|null byte/i.test(String(error?.message || '')))
      ) {
        error.code = 'PATH_TRAVERSAL';
        error.statusCode = 403;
      }
      throw error;
    }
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

  async setFallbackChain(profileIds) {
    await this._ensureInitialized();
    try {
      return this.automationManager.setFallbackChain(profileIds);
    } catch (err) {
      err.statusCode = 400;
      err.code = err.code || 'INVALID_FALLBACK_CHAIN';
      throw err;
    }
  }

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

  _applyModelConnection({ baseUrl, model, thinkingLevel, apiKey, apiProtocol } = {}) {
    if (baseUrl !== undefined) {
      const normalized = normalizeBaseUrl(baseUrl);
      this.config.openAiBaseUrl = normalized;
      if (typeof this.model?.setBaseUrl === 'function') {
        this.model.setBaseUrl(normalized);
      }
    }
    if (model !== undefined) {
      const nextModel = String(model ?? '').trim();
      if (!nextModel) {
        const err = new Error('Model name must not be empty.');
        err.code = 'INVALID_MODEL';
        err.statusCode = 400;
        throw err;
      }
      this.config.openAiModel = nextModel;
      this._customModels.add(nextModel);
      if (typeof this.model?.setModel === 'function') {
        this.model.setModel(nextModel);
      }
    }
    if (thinkingLevel !== undefined) {
      const nextLevel = String(thinkingLevel ?? '').trim().toLowerCase();
      if (!VALID_THINKING_LEVELS.has(nextLevel)) {
        const err = new Error(`Invalid thinkingLevel: ${thinkingLevel}. Must be one of ${[...VALID_THINKING_LEVELS].join(', ')}.`);
        err.code = 'INVALID_THINKING_LEVEL';
        err.statusCode = 400;
        throw err;
      }
      this.thinkingLevel = nextLevel;
      if (typeof this.model?.setReasoningEffort === 'function') {
        this.model.setReasoningEffort(nextLevel);
      }
    }
    if (apiKey !== undefined) {
      const nextKey = String(apiKey ?? '').trim();
      this.config.openAiApiKey = nextKey;
      if (typeof this.model?.setApiKey === 'function') {
        this.model.setApiKey(nextKey);
      }
    }
    if (apiProtocol !== undefined) {
      if (apiProtocol !== 'chat_completions' && apiProtocol !== 'responses') {
        const err = new Error('apiProtocol must be "chat_completions" or "responses".');
        err.code = 'INVALID_API_PROTOCOL_SETTING';
        err.statusCode = 400;
        throw err;
      }
      this._apiProtocol = apiProtocol;
    }
    if (this.model && typeof this.model === 'object' && ('apiProtocol' in this.model || apiProtocol !== undefined)) {
      this.model.apiProtocol = this._apiProtocol;
    }
  }

  _loadPersistedModelState() {
    const savedProfiles = this._readMetaJson(META_MODEL_PROFILES_KEY, []);
    this._modelProfiles = parsePersistedModelProfiles(savedProfiles);

    const saved = this._readMetaJson(META_MODEL_SETTINGS_KEY, null);
    if (!saved || typeof saved !== 'object') return;
    if (Array.isArray(saved.customModels)) {
      for (const m of saved.customModels) {
        if (typeof m === 'string' && m.trim()) this._customModels.add(m.trim());
      }
    }
    if (typeof saved.activeProfileId === 'string' && this._modelProfiles.some((p) => p.id === saved.activeProfileId)) {
      this._activeProfileId = saved.activeProfileId;
    }

    try {
      const patch = {};
      if (typeof saved.baseUrl === 'string' && saved.baseUrl.trim()) patch.baseUrl = saved.baseUrl;
      if (typeof saved.model === 'string' && saved.model.trim()) patch.model = saved.model;
      if (typeof saved.thinkingLevel === 'string' && VALID_THINKING_LEVELS.has(saved.thinkingLevel)) {
        patch.thinkingLevel = saved.thinkingLevel;
      }
      if (saved.hasCustomApiKey && typeof saved.apiKey === 'string') {
        patch.apiKey = openSecret(saved.apiKey);
      } else if (patch.baseUrl && urlOriginKey(patch.baseUrl) !== urlOriginKey(this._envBaseUrl)) {
        const activeProfile = this._activeProfileId
          ? this._modelProfiles.find((p) => p.id === this._activeProfileId)
          : null;
        patch.apiKey = activeProfile?.apiKey || '';
      }
      if (Object.keys(patch).length > 0) {
        this._applyModelConnection(patch);
      }
    } catch (err) {
      console.warn(`[runtime] Failed to restore persisted model settings: ${err?.message || err}`);
    }
  }

  _persistModelSettings() {
    const usesCustomKey = this.config.openAiApiKey !== this._envApiKey;
    this._writeMetaJson(META_MODEL_SETTINGS_KEY, {
      baseUrl: this.config.openAiBaseUrl,
      model: this.config.openAiModel,
      thinkingLevel: this.thinkingLevel,
      hasCustomApiKey: usesCustomKey,
      ...(usesCustomKey ? { apiKey: sealSecret(this.config.openAiApiKey) } : {}),
      activeProfileId: this._activeProfileId,
      customModels: [...this._customModels].slice(-50),
      updatedAt: new Date().toISOString(),
    });
  }

  _persistModelProfiles() {
    this._writeMetaJson(
      META_MODEL_PROFILES_KEY,
      this._modelProfiles.map((p) => ({
        ...p,
        apiKey: sealSecret(p.apiKey),
      }))
    );
  }

  /**
   * Return current model, endpoint, thinking-level settings, and saved provider profiles.
   * Never exposes raw API keys over HTTP.
   */
  getModelSettings() {
    const envModels = String(process.env.OPENAI_MODELS || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const availableModels = [];
    for (const candidate of [
      this.config.openAiModel,
      ...this._modelProfiles.map((p) => p.model),
      ...envModels,
      ...this._customModels,
    ]) {
      const trimmed = String(candidate || '').trim();
      if (trimmed && !availableModels.includes(trimmed)) {
        availableModels.push(trimmed);
      }
    }
    const activeKey = this.config.openAiApiKey || '';
    const modelMeta = this.usageTracker.getModelMeta(this.config.openAiModel);
    return {
      model: this.config.openAiModel,
      contextWindowTokens: modelMeta.contextWindowTokens,
      availableModels,
      thinkingLevel: this.thinkingLevel,
      baseUrl: this.config.openAiBaseUrl,
      hasApiKey: Boolean(activeKey),
      apiKeyMasked: maskApiKey(activeKey),
      activeProfileId: this._activeProfileId,
      profiles: this._modelProfiles.map(sanitizeProfilePublic),
      modelMeta,
      modelsMeta: this.usageTracker.listModelMeta(),
    };
  }

  /**
   * Update active model, Base URL, API Key, and/or thinking intensity level live and persist in SQLite.
   * When switching to a different origin without specifying `apiKey`, does NOT silently leak the old key
   * unless `useCurrentKey: true` is explicitly passed.
   */
  updateModelSettings(patch = {}) {
    const nextPatch = {};
    const prevOrigin = urlOriginKey(this.config.openAiBaseUrl);
    let originChanged = false;

    if (patch.baseUrl !== undefined) {
      nextPatch.baseUrl = normalizeBaseUrl(patch.baseUrl);
      originChanged = urlOriginKey(nextPatch.baseUrl) !== prevOrigin;
    }
    if (patch.model !== undefined) {
      if (typeof patch.model !== 'string' || !patch.model.trim()) {
        const err = new Error('Model name must be a non-empty string.');
        err.code = 'INVALID_MODEL';
        err.statusCode = 400;
        throw err;
      }
      nextPatch.model = patch.model.trim();
    }
    if (patch.thinkingLevel !== undefined) {
      const nextLevel = typeof patch.thinkingLevel === 'string'
        ? patch.thinkingLevel.trim().toLowerCase()
        : '';
      if (!VALID_THINKING_LEVELS.has(nextLevel)) {
        const err = new Error(`Invalid thinkingLevel: ${patch.thinkingLevel}. Must be one of ${[...VALID_THINKING_LEVELS].join(', ')}.`);
        err.code = 'INVALID_THINKING_LEVEL';
        err.statusCode = 400;
        throw err;
      }
      nextPatch.thinkingLevel = nextLevel;
    }

    if (patch.clearApiKey === true) {
      nextPatch.apiKey = '';
    } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
      nextPatch.apiKey = patch.apiKey.trim();
    } else if (originChanged && !patch.useCurrentKey) {
      nextPatch.apiKey = urlOriginKey(nextPatch.baseUrl) === urlOriginKey(this._envBaseUrl)
        ? this._envApiKey
        : '';
    }

    if (originChanged || nextPatch.model !== undefined) {
      const matching = this._modelProfiles.find(
        (p) =>
          urlOriginKey(p.baseUrl) === urlOriginKey(nextPatch.baseUrl ?? this.config.openAiBaseUrl) &&
          p.model === (nextPatch.model ?? this.config.openAiModel)
      );
      this._activeProfileId = matching ? matching.id : null;
    }

    this._applyModelConnection(nextPatch);
    this._persistModelSettings();
    return this.getModelSettings();
  }

  /**
   * Save (create or update) a named Base URL + Model + optional API Key profile.
   */
  saveModelProfile(input = {}) {
    const existingIdx = input.id ? this._modelProfiles.findIndex((p) => p.id === String(input.id)) : -1;
    const prev = existingIdx >= 0 ? this._modelProfiles[existingIdx] : null;
    const profile = buildModelProfileRecord({
      input,
      existingProfile: prev,
      currentBaseUrl: this.config.openAiBaseUrl,
      currentApiKey: this.config.openAiApiKey,
      envBaseUrl: this._envBaseUrl,
      envApiKey: this._envApiKey
    });

    if (existingIdx >= 0) {
      this._modelProfiles[existingIdx] = profile;
    } else {
      this._modelProfiles.unshift(profile);
    }
    this._customModels.add(profile.model);
    this._persistModelProfiles();

    if (input.activate === true) {
      this._activeProfileId = profile.id;
      this._applyModelConnection({ baseUrl: profile.baseUrl, model: profile.model, apiKey: profile.apiKey });
      this._persistModelSettings();
    }

    return {
      profile: sanitizeProfilePublic(profile),
      ...this.getModelSettings(),
    };
  }

  /**
   * Activate a saved profile by ID.
   */
  activateModelProfile(id) {
    const profile = this._modelProfiles.find((p) => p.id === String(id || ''));
    if (!profile) {
      const err = new Error('Model profile not found');
      err.statusCode = 404;
      throw err;
    }
    const effectiveKey = profile.apiKey
      ? profile.apiKey
      : (urlOriginKey(profile.baseUrl) === urlOriginKey(this._envBaseUrl) ? this._envApiKey : '');
    this._activeProfileId = profile.id;
    this._applyModelConnection({
      baseUrl: profile.baseUrl,
      model: profile.model,
      apiKey: effectiveKey,
    });
    this._persistModelSettings();
    return this.getModelSettings();
  }

  /**
   * Delete a saved profile by ID.
   */
  deleteModelProfile(id) {
    const target = String(id || '');
    const idx = this._modelProfiles.findIndex((p) => p.id === target);
    if (idx === -1) {
      const err = new Error('Model profile not found');
      err.statusCode = 404;
      throw err;
    }
    this._modelProfiles.splice(idx, 1);
    if (this._activeProfileId === target) {
      this._activeProfileId = null;
      this._persistModelSettings();
    }
    this._persistModelProfiles();
    return this.getModelSettings();
  }

  /**
   * Probe an OpenAI-compatible endpoint (`GET <baseUrl>/models`) with an 8s timeout.
   */
  async testModelConnection({ baseUrl, apiKey, useCurrentKey = false } = {}) {
    return probeModelConnection({
      baseUrl,
      apiKey,
      useCurrentKey,
      currentBaseUrl: this.config.openAiBaseUrl,
      currentApiKey: this.config.openAiApiKey,
      envBaseUrl: this._envBaseUrl,
      envApiKey: this._envApiKey
    });
  }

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
    if (saved.apiProtocol === 'chat_completions' || saved.apiProtocol === 'responses') {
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
  }

  _persistRuntimeSettings() {
    this._writeMetaJson(META_RUNTIME_SETTINGS_KEY, {
      maxToolRounds: this.config.maxToolRounds,
      deferredToolsEnabled: Boolean(this._deferredToolsEnabled),
      apiProtocol: this._apiProtocol,
      execPolicyRules: this._execPolicyRules,
      updatedAt: new Date().toISOString()
    });
  }

  async getRuntimeSettings() {
    await this._ensureInitialized();
    return {
      maxToolRounds: this.config.maxToolRounds,
      deferredToolsEnabled: Boolean(this._deferredToolsEnabled),
      apiProtocol: this._apiProtocol,
      execPolicyRules: this.permissionManager.getExecPolicyRules()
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
      execPolicyRulesChanged
    } = applyRuntimeSettingsPatch(
      {
        maxToolRounds: this.config.maxToolRounds,
        deferredToolsEnabled: Boolean(this._deferredToolsEnabled),
        apiProtocol: this._apiProtocol,
        execPolicyRules: this.permissionManager.getExecPolicyRules()
      },
      patch
    );

    this.config.maxToolRounds = nextMaxToolRounds;
    this._deferredToolsEnabled = nextDeferred;
    this._apiProtocol = nextApiProtocol;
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
      execPolicyRules: this.permissionManager.getExecPolicyRules()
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

  async getContextBreakdown(sessionId) {
    await this._ensureInitialized();
    const id = String(sessionId || '').trim() || 'default';
    let tree;
    let activatedNames = null;
    const existing = this._sessions.get(id);
    if (existing) {
      tree = existing.tree;
      activatedNames = existing.activatedToolNames || null;
    } else {
      const existsInStore = typeof this.sessionStore.exists === 'function'
        ? await this.sessionStore.exists(id)
        : null;
      tree = existsInStore === false
        ? this._createUnpersistedSessionTree(id)
        : await this.sessionStore.load(id);
    }

    const header = tree.getHeader?.() || {};
    const sessionMode = header.mode === 'chat' ? 'chat' : 'project';
    const modelMeta = this.usageTracker.getModelMeta(this.config.openAiModel);
    const contextWindowTokens = Number(modelMeta?.contextWindowTokens ?? this.config.contextWindowTokens) || 128000;

    const rawPrompt = sessionMode === 'chat' ? this._chatSystemPrompt : this.systemPrompt;
    const memoryBlockText = this.memoryStore ? formatMemoriesPromptSection(this.memoryStore) : '';
    const contextFilesText = sessionMode === 'chat'
      ? ''
      : this.contextFiles.map((f) => String(f?.content || '')).filter(Boolean).join('\n\n');

    let activeToolsList = [];
    let deferredToolsList = [];
    if (sessionMode === 'chat') {
      activeToolsList = this._chatHookedTools;
      deferredToolsList = [];
    } else {
      const baseActive = this._activeProjectHookedTools.length > 0
        ? this._activeProjectHookedTools
        : this._hookedTools;
      const activeNameSet = new Set(baseActive.map((t) => t.name));
      activeToolsList = [...baseActive];
      if (activatedNames && activatedNames.size > 0) {
        for (const name of activatedNames) {
          if (activeNameSet.has(name)) continue;
          const tool = this._hookedToolMap.get(name);
          if (tool) {
            activeNameSet.add(name);
            activeToolsList.push(tool);
          }
        }
      }
      deferredToolsList = this._deferredTools.filter((t) => !activeNameSet.has(t.name));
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
