// Layer 3 service: workspace context/tool assembly, extension hooks, subagents & repo map.
import path from 'node:path';
import { createMemoryExtension } from '../memory.js';
import { assembleSystemPrompt, formatEnvironmentContext, loadContextFiles } from '../prompt-loader.js';
import { createSkillsExtension } from '../skills.js';
import { createTools } from '../../tools/index.js';
import { createSafetyGuardExtension } from '../permissions.js';
import { captureToolBefore, captureToolAfter } from '../checkpoints.js';
import { createPlanTodoTools } from '../plan-todo.js';
import { createSubagentTool } from '../subagent.js';
import { createLspManager } from '../lsp-client.js';
import { buildRepoMap } from '../repo-map.js';
import { runCommandInDockerSandbox } from '../docker-sandbox.js';
import {
  LEGACY_ALIAS_TOOLS,
  CDP_TOOLS,
  CHAT_MODE_ALLOWED_TOOLS,
  classifyToolPack,
  extractPatchFilePaths,
  createRuntimeApprovalExtension,
  createPatchGuardExtension,
  createToolSearchExtension
} from '../tool-guards.js';
import { isExistingDirectory, sameFsPath } from '../workspace-manager.js';

/**
 * Create the tool runtime service bound to an `AgentRuntime` instance.
 * Encapsulates workspace context rebuilding, extension hooks, subagent inspection, and repo map queries.
 * @param {Record<string, any>} rt
 */
export function createToolRuntimeService(rt) {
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
     * Build worktree-scoped tools wrapped with `createSafetyGuardExtension` & `createPatchGuardExtension`
     * so isolated subagents and Best-of-N candidates cannot escape their assigned worktree root.
     * @param {string} targetCwd
     */
    buildIsolatedWorktreeTools(targetCwd) {
      const resolvedCwd = path.resolve(String(targetCwd || rt.workspaceRoot));
      const { registry, host } = createTools({
        workspaceRoot: resolvedCwd,
        enabledPacks: ['files', 'coding', 'data', 'intel'],
        gitPath: rt.config.gitPath,
        processManager: rt.processManager,
        extensions: [
          createSafetyGuardExtension({ allowedRoots: [resolvedCwd] }),
          createPatchGuardExtension(resolvedCwd)
        ]
      });
      return registry.list().map((tool) => ({
        ...tool,
        execute: async (args, ctx = {}) => {
          const callHook = await host.emitHook('tool_call', {
            toolName: tool.name,
            args,
            cwd: ctx?.cwd ?? resolvedCwd,
            sessionId: ctx?.sessionId,
            signal: ctx?.signal
          });
          if (callHook?.block === true || callHook?.cancelled === true) {
            return {
              content: callHook.reason || `Tool call blocked by worktree safety guard: ${tool.name}`,
              details: { blocked: true, toolName: tool.name },
              isError: true
            };
          }
          const effectiveArgs = callHook?.args !== undefined ? callHook.args : args;
          return registry.execute(tool.name, effectiveArgs, {
            ...ctx,
            cwd: ctx?.cwd ?? resolvedCwd
          });
        }
      }));
    },

    /**
     * Build context files, tools, extensions, outputDir, and systemPrompt locally for `targetRoot`
     * without mutating runtime state so failed rebuilds leave the current workspace intact.
     * CS2 Demo tools stay rooted at `appRoot` so `tools-bin/`, `demos/`, `renders/`, and `bgm/` stay shared.
     * @param {string} targetRoot
     * @param {{ workspaceName?: string }} [options]
     */
    async _buildWorkspaceContext(targetRoot, options = {}) {
      const resolvedRoot = path.resolve(targetRoot);
      const outputDir = path.resolve(resolvedRoot, rt.config.outputDir || 'outputs');
      const outputDirLabel = (path.relative(resolvedRoot, outputDir) || outputDir).replace(/\\/g, '/');
      const isExternalWorkspace = !sameFsPath(resolvedRoot, rt.appRoot);

      const contextFiles = await loadContextFiles(resolvedRoot, {
        stopAtDir: isExternalWorkspace ? resolvedRoot : undefined
      });

      const extraSkillDirs = [];
      if (isExternalWorkspace) {
        extraSkillDirs.push(path.join(rt.appRoot, 'skills'), path.join(rt.appRoot, '.pi', 'skills'));
      }
      const builtinSkillsDir = (process.env.Q_BUILTIN_SKILLS_DIR || '').trim();
      if (builtinSkillsDir && isExistingDirectory(builtinSkillsDir)) {
        const resolvedBuiltin = path.resolve(builtinSkillsDir);
        if (!extraSkillDirs.some((d) => sameFsPath(d, resolvedBuiltin))) {
          extraSkillDirs.push(resolvedBuiltin);
        }
      }

      const approvalExtension = createRuntimeApprovalExtension({
        permissionManager: rt.permissionManager,
        getSessionId: (ctx) => ctx?.sessionId ?? rt._lastActiveSessionId,
        getEmit: (ctx) => rt._activeSessionEmit.get(ctx?.sessionId ?? rt._lastActiveSessionId) || null,
        getPlanMode: (ctx) => rt.planTodoManager.getWorkMode(ctx?.sessionId ?? rt._lastActiveSessionId) === 'plan'
      });

      const patchGuardExtension = createPatchGuardExtension(resolvedRoot);

      const toolSearchExtension = createToolSearchExtension({
        getSessionId: (ctx) => ctx?.sessionId ?? rt._lastActiveSessionId,
        getSessionState: (sessionId) => rt._sessions.get(sessionId) || null,
        getHookedToolMap: () => rt._hookedToolMap,
        getToolPackMap: () => rt._toolPackMap,
        getDeferredToolNames: () => rt._deferredToolNames
      });

      const planTodoExtension = ({ registerTool }) => {
        const planTodoTools = createPlanTodoTools({
          manager: rt.planTodoManager,
          getSessionId: (ctx) => ctx?.sessionId ?? rt._lastActiveSessionId,
          getEmit: (ctx) => rt._activeSessionEmit.get(ctx?.sessionId ?? rt._lastActiveSessionId) || null
        });
        for (const tool of planTodoTools) {
          registerTool(tool);
        }
      };

      const subagentExtension = ({ registerTool }) => {
        registerTool(createSubagentTool({
          getModel: (role, explicitProfileId) => rt.resolveModelForRole(role, explicitProfileId),
          getTools: () => rt._hookedTools,
          getToolsForCwd: (targetCwd) => service.buildIsolatedWorktreeTools(targetCwd),
          getWorkspaceRoot: () => rt.workspaceRoot,
          getThinkingLevel: () => rt.thinkingLevel,
          worktreeManager: rt.worktreeManager,
          activeSubagents: rt._activeSubagents,
          getEmit: (ctx) => rt._activeSessionEmit.get(ctx?.sessionId ?? rt._lastActiveSessionId) || null,
          getPermissionCheck: () => async (toolName, args, ctx) => {
            const sid = ctx?.sessionId ?? rt._lastActiveSessionId;
            const emitFn = rt._activeSessionEmit.get(sid) || undefined;
            const planMode = rt.planTodoManager.getWorkMode(sid) === 'plan';
            const result = await rt.permissionManager.checkAndAwaitApproval({
              sessionId: sid,
              toolName,
              args,
              planMode,
              emitEvent: emitFn,
              signal: ctx?.signal
            });
            if (result.allowed && ctx && typeof ctx === 'object') {
              rt._approvedSubagentCtxs.add(ctx);
            }
            return result;
          }
        }));
      };

      const mcpExtension = ({ registerTool }) => {
        for (const tool of rt.mcpManager.getRegisteredTools()) {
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
                lspManager: rt.lspManager,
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

      const dynamicExtFns = rt.extensionManager
        ? await rt.extensionManager.loadEnabledExtensionFns({ cwd: resolvedRoot })
        : [];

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
        ...(rt.memoryStore
          ? [createMemoryExtension({ memoryStore: rt.memoryStore, getSessionId: (ctx) => ctx?.sessionId ?? rt._lastActiveSessionId })]
          : []),
        ...dynamicExtFns,
        ...rt.extensions
      ];

      const { registry, host, tools, enabledPacks } = createTools({
        workspaceRoot: resolvedRoot,
        csDemoRoot: rt.appRoot,
        enabledPacks: rt.enabledPacks,
        gitPath: rt.config.gitPath || undefined,
        chromePath: rt.config.chromePath || undefined,
        getSearchConfig: () => rt._getEffectiveSearchConfig(),
        includeLegacyAliases: rt.includeLegacyAliases,
        processManager: rt.processManager,
        cdpManager: rt.cdpManager,
        uploadsRoot: rt.appRoot,
        extensions: effectiveExtensions
      });

      const hookedTools = invoke('_buildHookedTools', registry, host);
      const hookedToolMap = new Map(hookedTools.map((t) => [t.name, t]));
      const toolPackMap = new Map(tools.map((t) => [t.name, classifyToolPack(t.name)]));
      const cdpConnected = Boolean(
        typeof rt.cdpManager?.isConnected === 'function'
          ? rt.cdpManager.isConnected()
          : rt.cdpManager?.getStatus?.()?.connected
      );
      const deferredToolNames = new Set();
      if (rt._deferredToolsEnabled) {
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

      const allowCdpInChat = Boolean(rt._cdpConfig.allowInChat);
      const isAllowedInChat = (tool) => (
        CHAT_MODE_ALLOWED_TOOLS.has(tool.name) ||
        (allowCdpInChat && CDP_TOOLS.has(tool.name))
      );
      const chatTools = tools.filter(isAllowedInChat);
      const chatHookedTools = hookedTools.filter(isAllowedInChat);
      const rendersLine = isExternalWorkspace
        ? `- CS2 highlight videos, thumbnails, and storyboards stay in \`${path.join(rt.appRoot, 'renders')}\` (handled automatically by \`cs_demo_render\`).`
        : '- CS2 highlight videos, thumbnails, and storyboards stay in `renders/` (handled automatically by `cs_demo_render`).';
      const bgmLine = isExternalWorkspace
        ? `- Original and uploaded BGM audio files stay in \`${path.join(rt.appRoot, 'bgm')}\` (handled automatically by \`cs_demo_compose_bgm\`).`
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

      const codexPolicy = rt.permissionManager.getCodexPolicy();
      const resolvedWorkspaceName =
        typeof options?.workspaceName === 'string' && options.workspaceName.trim()
          ? options.workspaceName.trim()
          : rt._getActiveWorkspaceName();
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
        basePrompt: rt.config.systemPrompt,
        contextFiles,
        tools: activeProjectTools,
        cwd: resolvedRoot,
        environmentContext: projectEnvContext,
        extraSections: extraPromptSections
      });

      const chatSystemPrompt = assembleSystemPrompt({
        basePrompt: rt.config.systemPrompt,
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
    },

    _commitWorkspaceContext(built) {
      rt.outputDir = built.outputDir;
      rt.outputDirLabel = built.outputDirLabel;
      rt.contextFiles = built.contextFiles;
      rt.toolRegistry = built.toolRegistry;
      rt.extensionHost = built.extensionHost;
      rt.tools = built.tools;
      rt.resolvedEnabledPacks = built.resolvedEnabledPacks;
      rt._hookedTools = built.hookedTools;
      rt._hookedToolMap = built.hookedToolMap;
      rt._toolPackMap = built.toolPackMap;
      rt._activeProjectTools = built.activeProjectTools;
      rt._activeProjectHookedTools = built.activeProjectHookedTools;
      rt._deferredTools = built.deferredTools;
      rt._deferredToolNames = built.deferredToolNames;
      rt._chatHookedTools = built.chatHookedTools;
      rt.systemPrompt = built.systemPrompt;
      rt._chatSystemPrompt = built.chatSystemPrompt;
      if (built.workspaceRoot && !sameFsPath(rt._lspWorkspaceRoot, built.workspaceRoot)) {
        const oldLsp = rt.lspManager;
        rt.lspManager = createLspManager({ workspaceRoot: built.workspaceRoot });
        rt._lspWorkspaceRoot = built.workspaceRoot;
        oldLsp?.shutdownAll?.().catch(() => {});
      }
    },

    /**
     * Serialize context rebuilds and workspace switches so concurrent MCP events
     * and `activateWorkspace` calls never race or commit a stale workspace root.
     * @template T
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    _runWithContextRebuildLock(fn) {
      const run = rt._contextRebuildChain.then(fn, fn);
      rt._contextRebuildChain = run.catch(() => {});
      return run;
    },

    /**
     * Reload context files, tools, extensions, outputDir, and systemPrompt for the active `workspaceRoot`.
     * @param {string} [targetRoot]
     */
    async _rebuildWorkspaceContext(targetRoot) {
      return invoke('_runWithContextRebuildLock', async () => {
        if (rt._closed) return;
        const effectiveRoot = targetRoot ?? rt.workspaceRoot;
        const built = await invoke('_buildWorkspaceContext', effectiveRoot);
        if (rt._closed) return;
        invoke('_commitWorkspaceContext', built);
      });
    },

    /**
     * Schedule a serialized context rebuild after an MCP server update or unexpected exit.
     */
    _scheduleMcpContextRebuild() {
      if (rt._closed) return;
      invoke('_runWithContextRebuildLock', async () => {
        if (rt._closed || !rt._initialized) return;
        const built = await invoke('_buildWorkspaceContext', rt.workspaceRoot);
        if (rt._closed) return;
        invoke('_commitWorkspaceContext', built);
      }).catch((err) => {
        console.warn(`[runtime] Failed to rebuild workspace context after MCP change: ${err?.message || err}`);
      });
    },

    /**
     * Wrap registered tools so `tool_call` and `tool_result` extension hooks run cleanly.
     * @param {import('../extensions.js').ToolRegistry} registry
     * @param {import('../extensions.js').ExtensionHost} host
     */
    _buildHookedTools(registry, host) {
      return registry.list().map((tool) => ({
        name: tool.name,
        label: tool.label,
        description: tool.description,
        promptSnippet: tool.promptSnippet,
        parameters: tool.parameters,
        execute: async (args, ctx = {}) => {
          const cwd = ctx?.cwd ?? rt.workspaceRoot;
          const sessionId = ctx?.sessionId ?? rt._lastActiveSessionId;
          const isSubagentPreApproved = Boolean(ctx && rt._approvedSubagentCtxs.has(ctx));
          if (isSubagentPreApproved) {
            rt._approvedSubagentCtxs.delete(ctx);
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
          const sessionState = sessionId ? rt._sessions.get(sessionId) : null;
          const sessionMode = sessionState?.tree?.getHeader?.()?.mode === 'chat' ? 'chat' : 'project';
          const activeCheckpoint = sessionId && sessionMode !== 'chat'
            ? (rt._activeCheckpoints.get(sessionId) || null)
            : null;
          const activeEmit = sessionId ? (rt._activeSessionEmit.get(sessionId) || null) : null;

          const beforeStates = [];
          if (activeCheckpoint) {
            if (tool.name === 'apply_patch') {
              for (const patchPath of extractPatchFilePaths(effectiveArgs)) {
                const bs = captureToolBefore({
                  checkpointStore: rt.checkpointStore,
                  activeCheckpoint,
                  toolName: 'edit',
                  args: { path: patchPath },
                  cwd
                });
                if (bs) beforeStates.push(bs);
              }
            } else {
              const bs = captureToolBefore({
                checkpointStore: rt.checkpointStore,
                activeCheckpoint,
                toolName: tool.name,
                args: effectiveArgs,
                cwd
              });
              if (bs) beforeStates.push(bs);
            }
          }

          let result;
          if (tool.name === 'run_command' && rt._dockerSandbox?.enabled) {
            try {
              const cwdRel = typeof effectiveArgs?.directory === 'string' ? effectiveArgs.directory : '';
              const res = await runCommandInDockerSandbox({
                command: effectiveArgs?.command || '',
                workspaceRoot: cwd,
                cwdRel,
                config: rt._dockerSandbox,
                timeoutMs: effectiveArgs?.timeoutMs,
                signal: ctx?.signal,
                onUpdate: typeof ctx?.onUpdate === 'function'
                  ? (chunk) => ctx.onUpdate({ content: chunk, details: { sandboxed: true } })
                  : undefined
              });
              const combined = [res.stdout, res.stderr ? `[stderr]\n${res.stderr}` : '']
                .filter(Boolean)
                .join('\n')
                .trim() || `(docker sandbox exited with code ${res.exitCode})`;
              result = {
                content: combined,
                details: { ...res, ok: res.exitCode === 0 && !res.timedOut && !res.aborted },
                isError: res.exitCode !== 0 || res.timedOut || res.aborted
              };
            } catch (dockerErr) {
              result = {
                content: `Docker 沙箱执行失败: ${dockerErr instanceof Error ? dockerErr.message : String(dockerErr)}`,
                details: { ok: false, sandboxed: true, error: String(dockerErr) },
                isError: true
              };
            }
          } else {
            result = await registry.execute(tool.name, effectiveArgs, {
              ...ctx,
              ...(sessionId ? { sessionId } : {})
            });
          }

          for (const bs of beforeStates) {
            captureToolAfter({
              checkpointStore: rt.checkpointStore,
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
    },

    /**
     * List discovered `extensions/*.js` modules and their enabled state.
     */
    async listExtensions() {
      await ensureInitialized();
      return rt.extensionManager.listExtensions();
    },

    /**
     * Toggle an extension by ID and rebuild workspace hooks cleanly.
     * @param {string} id
     * @param {boolean} enabled
     */
    async setExtensionEnabled(id, enabled) {
      await ensureInitialized();
      const res = rt.extensionManager.setExtensionEnabled(id, Boolean(enabled));
      await invoke('_rebuildWorkspaceContext');
      return res;
    },

    /**
     * Return currently running subagents.
     */
    listActiveSubagents() {
      const out = [];
      for (const item of rt._activeSubagents.values()) {
        out.push({
          subagentId: item.subagentId,
          sessionId: item.sessionId,
          role: item.role,
          task: item.task,
          model: item.model,
          worktreeId: item.worktreeId,
          worktreeBranch: item.worktreeBranch,
          startedAt: item.startedAt
        });
      }
      return out;
    },

    /**
     * Abort a specific running subagent by ID without aborting the parent turn.
     * @param {string} subagentId
     */
    abortSubagent(subagentId) {
      const id = String(subagentId || '').trim();
      const entry = rt._activeSubagents.get(id);
      if (!entry || typeof entry.abort !== 'function') {
        return { ok: false, aborted: false, subagentId: id };
      }
      const aborted = Boolean(entry.abort());
      return { ok: true, aborted, subagentId: id };
    },

    /**
     * Build a ranked workspace Repo Map index (guarding against path traversal).
     * @param {Record<string, any>} [opts]
     */
    async getRepoMap(opts = {}) {
      await ensureInitialized();
      try {
        return await buildRepoMap({
          workspaceRoot: rt.workspaceRoot,
          lspManager: rt.lspManager,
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
  };

  return service;
}
