// Q — Session Lifecycle, Streaming, Checkpoints & Slash Command Controller
import * as api from './api.js';
import {
  getState,
  setState,
  showToast,
  extractContextTokensFromMetrics,
} from './state.js';

export function initSessionController({
  storageKeys,
  writeStorage,
  getWelcomeMeta,
  extractSessionMeta,
  inferSessionTitle,
  normalizeSessionsPayload,
  formatHelpMarkdown,
  openInspectorTab,
  ensureCsDemoMounted,
  onOpenWorktrees,
  onOpenBestOfN,
  onOpenChatArena,
  onOpenPlaybooks,
  onOpenMemoryAtlas,
  onOpenKnowledge,
  onOpenLifeHub,
  onOpenRoundtable,
  onOpenMindMap,
  onOpenVoiceStudio,
  onOpenToolbox,
  onAssistantAutoSpeak,
  onRecordPlaybookStep,
  onOpenPrompts,
  onOpenDoctor,
  onOpenArchGraph,
  onToggleZen,
  onTurnCompleteSound,
  getWorkModeSeq,
  closeAgentModal,
  closePermissionPopover,
  refreshProcessesState,
  workspace,
  getModules,
}) {
  let activeController = null;
  let loadSessionSeq = 0;
  /** @type {'loop_detected' | 'max_rounds' | null} */
  let lastDoneLimitReason = null;

  function persistSessionId(nextId) {
    writeStorage(storageKeys.sessionId, nextId);
    setState({ sessionId: nextId });
  }

  async function handleRollbackCheckpoint(checkpointId) {
    const { chat, sidebar } = getModules();
    try {
      const res = await api.rollbackCheckpoint(checkpointId);
      chat?.markCheckpointRolledBack?.(checkpointId);
      const restoredCount = Array.isArray(res?.restored) ? res.restored.length : 0;
      const deletedCount = Array.isArray(res?.deleted) ? res.deleted.length : 0;
      showToast(`已回滚改动（恢复 ${restoredCount} 个，删除 ${deletedCount} 个）`, 'success', 2400);
      api.getGitOverview().then((git) => {
        if (git) setState({ git });
      }).catch(() => {});
      sidebar?.markExplorerDirty?.();
      return res;
    } catch (err) {
      showToast(`回滚失败：${err?.message || '未知错误'}`, 'error');
      throw err;
    }
  }

  async function handleRevertCheckpointHunk({ checkpointId, relPath, hunkIndex }) {
    const { sidebar } = getModules();
    try {
      const res = await api.revertCheckpointHunk(checkpointId, { relPath, hunkIndex });
      const lines = Number(res?.linesReverted) || 0;
      const drift = Number(res?.drift) || 0;
      const driftNote = drift ? `（偏移 ${drift > 0 ? `+${drift}` : drift} 行）` : '';
      showToast(
        `已撤销块 #${Number(hunkIndex) + 1}：${relPath}${lines ? `（${lines} 行）` : ''}${driftNote}`,
        'success',
        2400
      );
      api.getGitOverview().then((git) => {
        if (git) setState({ git });
      }).catch(() => {});
      sidebar?.markExplorerDirty?.();
      return res;
    } catch (err) {
      const isMismatch = err?.status === 409 || err?.code === 'HUNK_MISMATCH';
      const msg = isMismatch
        ? `该代码块内容已变动，无法安全撤销（${err?.message || 'HUNK_MISMATCH'}）`
        : `撤销代码块失败：${err?.message || '未知错误'}`;
      showToast(msg, isMismatch ? 'warning' : 'error', 3600);
      throw err;
    }
  }

  async function handleApplyCheckpointHunk({ checkpointId, relPath, hunkIndex }) {
    const { sidebar } = getModules();
    try {
      const res = await api.applyCheckpointHunk(checkpointId, { relPath, hunkIndex });
      const lines = Number(res?.linesApplied) || 0;
      const drift = Number(res?.drift) || 0;
      const driftNote = drift ? `（偏移 ${drift > 0 ? `+${drift}` : drift} 行）` : '';
      showToast(
        `已重做块 #${Number(hunkIndex) + 1}：${relPath}${lines ? `（${lines} 行）` : ''}${driftNote}`,
        'success',
        2400
      );
      api.getGitOverview().then((git) => {
        if (git) setState({ git });
      }).catch(() => {});
      sidebar?.markExplorerDirty?.();
      return res;
    } catch (err) {
      const isMismatch = err?.status === 409 || err?.code === 'HUNK_MISMATCH';
      const msg = isMismatch
        ? `该代码块内容已变动，无法安全重做（${err?.message || 'HUNK_MISMATCH'}）`
        : `重做代码块失败：${err?.message || '未知错误'}`;
      showToast(msg, isMismatch ? 'warning' : 'error', 3600);
      throw err;
    }
  }

  function hydrateSessionPendingCards(sessionId, workData, permData) {
    const { chat } = getModules();
    const isChat = getState('sessionMode') === 'chat';
    const latestPlan = !isChat ? (workData?.latestPlan || null) : null;
    const allApprovals = Array.isArray(permData?.pendingApprovals) ? permData.pendingApprovals : [];
    const pendingApprovals = allApprovals.filter(
      (a) => a && (!a.sessionId || String(a.sessionId) === String(sessionId))
    );
    chat?.hydratePendingCards?.({ latestPlan, pendingApprovals });
  }

  async function refreshPostTurnData(sessionId, { includeHistory = true } = {}) {
    const { chat, inspector, sidebar } = getModules();
    const myWorkSeq = getWorkModeSeq();
    const [sessionsRes, historyRes, treeRes, statsRes, gitRes, workRes, procRes] = await Promise.allSettled([
      api.listSessions(),
      includeHistory ? api.getHistory(sessionId) : Promise.resolve(null),
      api.getTree(sessionId),
      api.getSessionStats(sessionId),
      api.getGitOverview(),
      api.getWorkMode(sessionId),
      api.listProcesses(),
    ]);
    const isSameSession = sessionId === getState('sessionId');

    if (includeHistory && isSameSession && !getState('isStreaming') && historyRes.status === 'fulfilled' && historyRes.value) {
      const historyPayload = historyRes.value;
      const freshHistory = Array.isArray(historyPayload?.history)
        ? historyPayload.history
        : Array.isArray(historyPayload)
          ? historyPayload
          : null;
      if (freshHistory) {
        setState({ history: freshHistory });
        chat?.syncEntryIdsFromHistory?.(freshHistory);
      }
    }

    if (sessionsRes.status === 'fulfilled') {
      const sessions = normalizeSessionsPayload(sessionsRes.value);
      setState(
        isSameSession
          ? {
              sessions,
              sessionTitle: inferSessionTitle(getState('history'), sessions, sessionId),
            }
          : { sessions }
      );
    }
    if (isSameSession && treeRes.status === 'fulfilled' && treeRes.value) {
      setState({
        tree: treeRes.value,
        leafId: treeRes.value.leafId || null,
      });
      if (getState('rightTab') === 'tree') {
        inspector?.refreshTree();
      }
    }
    if (isSameSession && statsRes.status === 'fulfilled' && statsRes.value) {
      setState({ stats: statsRes.value });
      if (getState('rightTab') === 'stats') {
        inspector?.refreshStats();
      }
    }
    if (isSameSession && getState('rightTab') === 'context') {
      inspector?.refreshContextBreakdown?.();
    }
    if (gitRes.status === 'fulfilled' && gitRes.value) {
      setState({ git: gitRes.value });
    }
    if (isSameSession && getState('sessionMode') !== 'chat') {
      sidebar?.markExplorerDirty?.();
    }
    if (isSameSession && workRes.status === 'fulfilled' && workRes.value) {
      setState({
        ...(myWorkSeq === getWorkModeSeq() ? { workMode: workRes.value.workMode || 'build' } : {}),
        sessionTodos: Array.isArray(workRes.value.todos) ? workRes.value.todos : [],
      });
    }
    if (procRes.status === 'fulfilled' && Array.isArray(procRes.value?.processes)) {
      setState({ backgroundProcesses: procRes.value.processes });
    }
  }

  async function syncWorkspaceForSession(sessionMeta, { myLoadSeq, retryOn409 = false } = {}) {
    if (!sessionMeta || sessionMeta.mode !== 'project' || !sessionMeta.workspaceId) return;
    const isStale = () => myLoadSeq !== undefined && myLoadSeq !== loadSessionSeq;
    const targetWsId = String(sessionMeta.workspaceId);
    const currentWsId = String(getState('health')?.activeWorkspaceId || '');
    if (targetWsId === currentWsId) return;

    const currentWsState = workspace.getState();
    let knownWorkspaces = Array.isArray(currentWsState?.workspaces)
      ? currentWsState.workspaces
      : null;
    if (!knownWorkspaces) {
      try {
        const wsListPayload = await api.listWorkspaces();
        if (isStale()) return;
        if (wsListPayload && Array.isArray(wsListPayload.workspaces)) {
          workspace.setState(wsListPayload);
          knownWorkspaces = wsListPayload.workspaces;
        }
      } catch {
        knownWorkspaces = null;
      }
    }
    const matchedWs = knownWorkspaces
      ? knownWorkspaces.find((w) => w && String(w.id) === targetWsId && w.exists !== false)
      : null;
    if (!matchedWs) {
      if (knownWorkspaces) {
        showToast(
          `会话关联的项目「${sessionMeta.workspaceName || targetWsId}」不存在或已移除，保留当前项目`,
          'info',
          2800
        );
      }
      return;
    }

    const retryDelays = retryOn409 ? [200, 400] : [];
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      try {
        const activated = await api.activateWorkspace(targetWsId);
        if (isStale()) return;
        workspace.applyState(activated, { notify: false, skipSwitchToast: true });
        const displayName =
          sessionMeta.workspaceName ||
          activated?.activeWorkspaceName ||
          matchedWs.name ||
          targetWsId;
        showToast(`已随会话切换到项目：${displayName}`, 'info', 2400);
        return;
      } catch (err) {
        if (isStale()) return;
        if (err?.status === 409 && attempt < retryDelays.length) {
          await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
          if (isStale()) return;
          continue;
        }
        if (err?.status === 409) {
          showToast('当前有运行中的任务，未随会话切换项目空间', 'warning', 2800);
        } else {
          showToast(`未能随会话切换项目空间：${err?.message || '未知错误'}`, 'warning', 2800);
        }
        return;
      }
    }
  }

  async function loadSession(nextSessionId, { showStatus = true, skipWorkspaceSync = false, keepModalOpen = false } = {}) {
    const { chat, composer, inspector } = getModules();
    if (!nextSessionId) return;
    if (!keepModalOpen) closeAgentModal();
    closePermissionPopover();
    const myLoadSeq = ++loadSessionSeq;
    const wasStreaming = Boolean(getState('isStreaming'));
    if (activeController) {
      try {
        activeController.abort();
      } catch {
        // Ignore abort error.
      }
      activeController = null;
    }

    const prevSessionId = getState('sessionId');
    persistSessionId(nextSessionId);
    if (prevSessionId && String(prevSessionId) !== String(nextSessionId)) {
      composer?.clearMentions?.();
    }
    if (showStatus) composer?.setStatus('正在加载会话…');

    const [historyRes, treeRes, statsRes, workRes, permRes] = await Promise.allSettled([
      api.getHistory(nextSessionId),
      api.getTree(nextSessionId),
      api.getSessionStats(nextSessionId),
      api.getWorkMode(nextSessionId),
      api.getPermissions(),
    ]);
    if (myLoadSeq !== loadSessionSeq) return;

    const historyPayload = historyRes.status === 'fulfilled' ? historyRes.value : null;
    const history = Array.isArray(historyPayload?.history)
      ? historyPayload.history
      : Array.isArray(historyPayload)
        ? historyPayload
        : [];
    const sessionMeta = extractSessionMeta(historyPayload, getState('sessions'), nextSessionId);
    const tree = treeRes.status === 'fulfilled' ? treeRes.value : null;
    const stats = statsRes.status === 'fulfilled' ? statsRes.value : null;
    const workData = workRes.status === 'fulfilled' ? workRes.value : null;
    const permData = permRes.status === 'fulfilled' ? permRes.value : null;
    const payloadTitle = typeof historyPayload?.title === 'string' ? historyPayload.title.trim() : '';
    const resolvedTitle = (payloadTitle && payloadTitle !== '新对话')
      ? payloadTitle
      : inferSessionTitle(history, getState('sessions'), nextSessionId, historyPayload);

    setState({
      history,
      tree,
      leafId: tree?.leafId || null,
      stats,
      liveContext: null,
      sessionMode: sessionMeta.mode,
      sessionWorkspaceId: sessionMeta.workspaceId,
      sessionWorkspaceName: sessionMeta.workspaceName,
      sessionTitle: resolvedTitle,
      ...(permData?.mode ? { permissionMode: permData.mode } : {}),
      workMode: workData?.workMode || 'build',
      sessionTodos: Array.isArray(workData?.todos) ? workData.todos : [],
      isStreaming: false,
      queueCounts: { steering: 0, followUp: 0 },
    });

    if (history.length > 0) {
      chat?.renderHistory(history);
    } else {
      chat?.renderWelcome(getWelcomeMeta());
    }
    hydrateSessionPendingCards(nextSessionId, workData, permData);

    if (getState('rightTab') === 'tree') inspector?.refreshTree();
    if (getState('rightTab') === 'stats') inspector?.refreshStats();
    if (getState('rightTab') === 'context') inspector?.refreshContextBreakdown?.();
    composer?.setStatus('就绪');

    if (!skipWorkspaceSync) {
      await syncWorkspaceForSession(sessionMeta, {
        myLoadSeq,
        retryOn409: wasStreaming,
      });
    }
  }

  async function handleNewSession(opts = {}) {
    const { chat, composer } = getModules();
    if (getState('isStreaming')) {
      showToast('正在生成回复，请先停止后再新建对话', 'warning');
      return;
    }
    const currentHealth = getState('health') || {};
    const activeWorkspaceId = String(currentHealth.activeWorkspaceId || '');
    const inNonDefaultProject =
      getState('sessionMode') === 'project' &&
      Boolean(activeWorkspaceId) &&
      activeWorkspaceId !== 'app_root';
    const targetMode =
      opts?.mode === 'chat'
        ? 'chat'
        : opts?.mode === 'project'
          ? 'project'
          : (inNonDefaultProject ? 'project' : 'chat');
    const modeLabel = targetMode === 'chat' ? '聊天' : '项目对话';
    const requestedWorkspaceId =
      targetMode === 'project' && typeof opts?.workspaceId === 'string' && opts.workspaceId.trim()
        ? opts.workspaceId.trim()
        : undefined;
    try {
      const created = await api.createSession({
        mode: targetMode,
        ...(requestedWorkspaceId ? { workspaceId: requestedWorkspaceId } : {}),
      });
      const nextId = created?.sessionId || created?.id;
      if (!nextId) {
        throw new Error('服务器未返回会话 ID');
      }
      const createdMode =
        created?.mode === 'chat' || created?.mode === 'project' ? created.mode : targetMode;
      const health = getState('health') || {};
      const createdWsId =
        createdMode === 'chat'
          ? null
          : (created?.workspaceId ?? requestedWorkspaceId ?? health.activeWorkspaceId ?? null);
      const createdWsName =
        createdMode === 'chat'
          ? ''
          : (created?.workspaceName || health.activeWorkspaceName || '');
      const createdLabel = createdMode === 'chat' ? '聊天' : '项目对话';
      closeAgentModal();
      closePermissionPopover();
      persistSessionId(nextId);
      setState({
        history: [],
        tree: null,
        leafId: null,
        stats: null,
        liveContext: null,
        sessionTitle: '新对话',
        sessionMode: createdMode,
        sessionWorkspaceId: createdWsId,
        sessionWorkspaceName: createdWsName,
        workMode: 'build',
        sessionTodos: [],
        queueCounts: { steering: 0, followUp: 0 },
      });
      chat?.renderWelcome(getWelcomeMeta());
      composer?.clearMentions?.();
      composer?.clearAttachments?.();
      composer?.setStatus(`已创建${createdLabel}`);
      if (!opts?.skipFocus) {
        composer?.focus();
      }
      if (!opts?.quiet) {
        showToast(`已创建${createdLabel}`, 'success');
      }
      await refreshPostTurnData(nextId, { includeHistory: false });
      return nextId;
    } catch (err) {
      composer?.setStatus(`新建${modeLabel}失败`);
      showToast(`新建${modeLabel}失败：${err?.message || '未知错误'}`, 'error');
      return null;
    }
  }

  async function handleWorkspaceActivated({
    workspaceId,
    workspaceName,
    reason = 'activate',
    deletedId = null,
    forceNewSession = false,
  } = {}) {
    if (getState('isStreaming')) return;
    const health = getState('health') || {};
    const targetWsId = String(workspaceId || health.activeWorkspaceId || '').trim();
    if (!targetWsId) return;

    const currentMode = getState('sessionMode');
    const currentWsId = getState('sessionWorkspaceId') ? String(getState('sessionWorkspaceId')) : '';

    if (reason === 'delete') {
      // If user was in standalone chat or a different project, leave their session untouched.
      if (currentMode === 'chat') return;
      if (deletedId && currentWsId && currentWsId !== String(deletedId)) return;
    }

    if (reason === 'create' || forceNewSession) {
      await handleNewSession({ mode: 'project', workspaceId: targetWsId, quiet: true });
      return;
    }

    // Already on a project session bound to the target workspace.
    if (currentMode === 'project' && currentWsId === targetWsId) {
      if (workspaceName && getState('sessionWorkspaceName') !== workspaceName) {
        setState({ sessionWorkspaceName: workspaceName });
      }
      return;
    }

    let sessionsList = Array.isArray(getState('sessions')) ? getState('sessions') : [];
    const findMatchingSession = (list) =>
      list.find((s) => s && s.mode !== 'chat' && String(s.workspaceId || '') === targetWsId);

    let matched = findMatchingSession(sessionsList);
    if (!matched) {
      try {
        const res = await api.listSessions(60);
        const fresh = normalizeSessionsPayload(res);
        setState({ sessions: fresh });
        sessionsList = fresh;
        matched = findMatchingSession(fresh);
      } catch {
        // Fall through to creating a new session.
      }
    }

    if (matched?.sessionId) {
      await loadSession(matched.sessionId, { showStatus: false, skipWorkspaceSync: true });
      return;
    }

    await handleNewSession({ mode: 'project', workspaceId: targetWsId, quiet: true });
  }

  async function handleClearSession() {
    const { chat, composer } = getModules();
    const sessionId = getState('sessionId');
    if (!sessionId) return;
    if (getState('isStreaming')) {
      showToast('请先停止当前生成后再清空', 'warning');
      return;
    }
    const prevMode = getState('sessionMode') === 'chat' ? 'chat' : 'project';
    const prevWorkspaceId = prevMode === 'project' ? (getState('sessionWorkspaceId') ?? null) : null;
    try {
      await api.resetSession(sessionId);
    } catch (err) {
      showToast(`清空失败：${err.message}`, 'error');
      return;
    }

    const modeLabel = prevMode === 'chat' ? '聊天' : '项目对话';
    const health = getState('health') || {};
    let nextId = sessionId;
    let nextMode = prevMode;
    let nextWsId = prevMode === 'chat' ? null : (health.activeWorkspaceId ?? prevWorkspaceId ?? null);
    let nextWsName = prevMode === 'chat' ? '' : (health.activeWorkspaceName || '');
    let recreated = false;
    try {
      const created = await api.createSession({ mode: prevMode });
      const createdId = created?.sessionId || created?.id;
      if (!createdId) {
        throw new Error('服务器未返回新会话 ID');
      }
      nextId = createdId;
      nextMode = created?.mode === 'chat' || created?.mode === 'project' ? created.mode : prevMode;
      nextWsId = nextMode === 'chat' ? null : (created?.workspaceId ?? health.activeWorkspaceId ?? null);
      nextWsName = nextMode === 'chat' ? '' : (created?.workspaceName || health.activeWorkspaceName || '');
      recreated = true;
      persistSessionId(nextId);
    } catch (err) {
      showToast(`会话已清空，但重建${modeLabel}失败：${err?.message || '未知错误'}`, 'error');
    }

    closeAgentModal();
    closePermissionPopover();
    setState({
      history: [],
      tree: null,
      leafId: null,
      stats: null,
      liveContext: null,
      sessionTitle: '新对话',
      sessionMode: nextMode,
      sessionWorkspaceId: nextWsId,
      sessionWorkspaceName: nextWsName,
      workMode: 'build',
      sessionTodos: [],
      queueCounts: { steering: 0, followUp: 0 },
    });
    chat?.renderWelcome(getWelcomeMeta());
    composer?.setStatus('已清空当前对话');
    if (recreated) {
      showToast('当前对话已清空', 'success');
    }
    await refreshPostTurnData(nextId);
  }

  async function handleCompactSession() {
    const { composer, sidebar } = getModules();
    const sessionId = getState('sessionId');
    if (!sessionId) return;
    if (getState('isStreaming')) {
      showToast('请等待当前回合完成后再压缩上下文', 'warning');
      return;
    }
    composer?.setStatus('正在压缩上下文…');
    try {
      const result = await api.compactSession(sessionId, { useLlm: true });
      const compacted = result?.compacted !== false;
      if (compacted) {
        const srcLabel = result?.source === 'llm'
          ? '（LLM 摘要）'
          : result?.source
            ? `（${result.source}）`
            : '';
        if (result?.warning) {
          showToast(`上下文已压缩${srcLabel}：${result.warning}`, 'warning', 3200);
        } else {
          showToast(`上下文压缩完成${srcLabel}`, 'success');
        }
        await loadSession(sessionId, { showStatus: false, skipWorkspaceSync: true });
        await sidebar?.refreshSessions();
      } else {
        showToast(result?.message || '当前会话无需压缩', 'info');
      }
      composer?.setStatus('就绪');
    } catch (err) {
      composer?.setStatus('压缩失败');
      showToast(`压缩失败：${err.message}`, 'error');
    }
  }

  async function handleBranch(leafId, { openTree = true, silent = false } = {}) {
    const { inspector } = getModules();
    const sessionId = getState('sessionId');
    if (!sessionId || (leafId !== null && !leafId)) return false;
    if (getState('isStreaming')) {
      showToast('请先停止当前生成后再切换分支', 'warning');
      return false;
    }
    try {
      await api.branchSession(sessionId, leafId);
      if (!silent) showToast('已切换分支', 'success');
      await loadSession(sessionId, { showStatus: false, skipWorkspaceSync: true });
      if (openTree) {
        const wasTreeTab = getState('rightTab') === 'tree';
        openInspectorTab('tree');
        if (!wasTreeTab) {
          inspector?.refreshTree();
        }
      }
      return true;
    } catch (err) {
      if (!silent) showToast(`切换分支失败：${err.message}`, 'error');
      throw err;
    }
  }

  async function handleRenameSession(sessionId, rawTitle) {
    if (!sessionId) return null;
    const trimmed = String(rawTitle ?? '').trim();
    if (!trimmed) return null;
    try {
      const res = await api.renameSession(sessionId, trimmed);
      const nextTitle = (typeof res?.title === 'string' && res.title.trim()) ? res.title.trim() : trimmed;
      const nextTitleSource = res?.titleSource || 'manual';
      const targetId = String(sessionId);
      const currentSessions = getState('sessions');
      const patch = {};
      if (Array.isArray(currentSessions)) {
        let changed = false;
        const nextSessions = currentSessions.map((item) => {
          if (!item || String(item.sessionId || item.id) !== targetId) return item;
          changed = true;
          return {
            ...item,
            title: nextTitle,
            titleSource: nextTitleSource,
          };
        });
        if (changed) {
          patch.sessions = nextSessions;
        }
      }
      if (targetId === String(getState('sessionId'))) {
        patch.sessionTitle = nextTitle;
      }
      if (Object.keys(patch).length > 0) {
        setState(patch);
      }
      return res;
    } catch (err) {
      showToast(`重命名失败：${err?.message || '未知错误'}`, 'error');
      return null;
    }
  }

  async function handleFork(entryId) {
    const { sidebar, inspector } = getModules();
    const sessionId = getState('sessionId');
    if (!sessionId || !entryId) return;
    if (getState('isStreaming')) {
      showToast('请先停止当前生成后再分叉会话', 'warning');
      return;
    }
    try {
      const result = await api.forkSession(sessionId, entryId);
      const newSessionId = result?.sessionId || result?.id;
      if (!newSessionId) {
        throw new Error('服务器未返回新会话 ID');
      }
      showToast('已分叉创建新会话', 'success');
      await sidebar?.refreshSessions();
      const wasTreeTab = getState('rightTab') === 'tree';
      await loadSession(newSessionId, { showStatus: false });
      openInspectorTab('tree');
      if (!wasTreeTab) {
        inspector?.refreshTree();
      }
    } catch (err) {
      showToast(`分叉失败：${err.message}`, 'error');
    }
  }

  function handleStreamEvent(event) {
    const { chat, composer, inspector } = getModules();
    if (!event || typeof event !== 'object') return;
    chat?.handleEvent(event);

    if (event.queue && typeof event.queue === 'object') {
      setState({
        queueCounts: {
          steering: Number(event.queue.steering || 0),
          followUp: Number(event.queue.followUp || 0),
        },
      });
    }

    switch (event.type) {
      case 'queue_update':
        setState({
          queueCounts: {
            steering: Number(event.steering ?? event.counts?.steering ?? 0),
            followUp: Number(event.followUp ?? event.counts?.followUp ?? 0),
          },
        });
        break;
      case 'status':
        if (event.status === 'thinking') composer?.setStatus('正在思考…');
        else if (event.status === 'tool_start') composer?.setStatus(`正在调用 ${event.name || '工具'}…`);
        else if (event.status === 'tool_end') composer?.setStatus('正在整理结果…');
        else if (event.status === 'cache_hit') composer?.setStatus('应用缓存命中');
        else if (event.status === 'steering') composer?.setStatus('已插入引导消息');
        break;
      case 'tool_execution_start':
        composer?.setStatus(`正在调用 ${event.toolName || event.name || '工具'}…`);
        break;
      case 'tool_execution_end':
        composer?.setStatus('正在整理结果…');
        if (
          event.toolName === 'start_background_command' ||
          event.toolName === 'process_kill'
        ) {
          void refreshProcessesState();
        }
        break;
      case 'approval_required':
        composer?.setStatus('等待操作审批…');
        break;
      case 'approval_resolved':
        composer?.setStatus('已处理审批，继续执行…');
        break;
      case 'todo_update':
        if (Array.isArray(event.items)) {
          setState({ sessionTodos: event.items });
        }
        break;
      case 'auto_compact':
        composer?.setStatus('已自动摘要压缩上下文');
        showToast(
          event.warning ? `已自动摘要压缩（${event.warning}）` : '已自动摘要压缩上下文',
          'info',
          2600
        );
        break;
      case 'model_fallback': {
        const nextModel = event.toModel || event.to || event.model || '';
        composer?.setStatus(nextModel ? `已切换备用模型：${nextModel}` : '已切换备用模型');
        showToast(
          nextModel ? `主模型不可用，已切换备用模型：${nextModel}` : '主模型不可用，已切换备用模型',
          'warning',
          3000
        );
        break;
      }
      case 'hooks_result': {
        const list = Array.isArray(event.results)
          ? event.results
          : (Array.isArray(event.hooks) ? event.hooks : []);
        const passed = list.length > 0
          ? list.filter((r) => r && r.ok !== false).length
          : (Number(event.passed ?? event.okCount ?? 0) || 0);
        const failed = list.length > 0
          ? (list.length - passed)
          : (Number(event.failed ?? event.failCount ?? 0) || 0);
        if (passed + failed > 0) {
          const msg = `改后 Hooks：${passed} 通过${failed > 0 ? ` · ${failed} 失败` : ''}`;
          composer?.setStatus(msg);
          if (failed > 0) showToast(msg, 'warning', 3200);
        }
        break;
      }
      case 'plan_submitted':
        composer?.setStatus('等待计划审批…');
        break;
      case 'plan_resolved': {
        if (!event.sessionId || String(event.sessionId) === String(getState('sessionId'))) {
          const planId = event.plan?.id || event.planId;
          const status = event.plan?.status || event.status || (event.decision === 'approve' ? 'approved' : event.decision === 'reject' ? 'rejected' : undefined);
          if (planId && status) {
            chat?.markPlanResolved?.(planId, status);
          }
          if (event.workMode) {
            setState({ workMode: event.workMode });
          }
          composer?.setStatus(status === 'approved' ? '计划已批准' : '计划已处理');
        }
        break;
      }
      case 'message_start':
      case 'message_update':
        if (event.message?.role === 'assistant') composer?.setStatus('正在生成回复…');
        break;
      case 'message_end': {
        if (event.role === 'assistant' || event.message?.role === 'assistant') {
          const msg = event.message || {};
          const tokens = extractContextTokensFromMetrics(msg.metrics, msg.usage, { allowCumulativeFallback: true });
          if (tokens > 0) {
            setState({ liveContext: { sessionId: getState('sessionId'), tokens } });
          }
        }
        break;
      }
      case 'llm_trace':
        if (event.trace) {
          inspector?.appendLiveTrace?.(event.trace);
        } else if (getState('rightOpen') && getState('rightTab') === 'stats') {
          inspector?.refreshTraces?.();
        }
        break;
      case 'loop_warning': {
        const msg = event.message || '检测到重复调用/连续失败，已提示模型切换策略…';
        composer?.setStatus(msg);
        break;
      }
      case 'subagent_start':
        composer?.setStatus(`子任务启动：${event.role || 'subagent'}…`);
        break;
      case 'subagent_progress':
        if (event.statusText) {
          composer?.setStatus(`子任务：${event.statusText}`);
        } else if (event.toolName) {
          composer?.setStatus(`子任务调用 ${event.toolName}…`);
        }
        break;
      case 'subagent_end':
        composer?.setStatus(event.status === 'done' ? '子任务完成，正在汇总…' : event.status === 'aborted' ? '子任务已中止' : '子任务执行失败');
        break;
      case 'tools_activated': {
        const list = Array.isArray(event.tools) ? event.tools.filter(Boolean).map(String) : [];
        if (list.length > 0) {
          const preview = list.slice(0, 2).join('、');
          showToast(`已按需激活工具：${preview}${list.length > 2 ? ' 等' : ''}`, 'info', 2600);
        }
        if (getState('rightOpen') && getState('rightTab') === 'context') {
          inspector?.refreshContextBreakdown?.();
        }
        break;
      }
      case 'session_title': {
        if (event.title) {
          const targetId = event.sessionId ? String(event.sessionId) : String(getState('sessionId') || '');
          const currentSessions = getState('sessions');
          const patch = {};
          if (Array.isArray(currentSessions) && targetId) {
            let changed = false;
            const nextSessions = currentSessions.map((item) => {
              if (!item || String(item.sessionId || item.id) !== targetId) return item;
              changed = true;
              return {
                ...item,
                title: event.title,
                ...(event.titleSource ? { titleSource: event.titleSource } : {}),
              };
            });
            if (changed) {
              patch.sessions = nextSessions;
            }
          }
          if (!event.sessionId || String(event.sessionId) === String(getState('sessionId'))) {
            patch.sessionTitle = event.title;
          }
          if (Object.keys(patch).length > 0) {
            setState(patch);
          }
        }
        break;
      }
      case 'stream_retry': {
        const attempt = Number(event.attempt) || 1;
        const maxRetries = Number(event.maxRetries) || 3;
        composer?.setStatus(`连接中断，正在自动重试 (${attempt}/${maxRetries})…`);
        break;
      }
      case 'error':
        composer?.setStatus(`出错：${event.error || event.message || '未知错误'}`);
        break;
      case 'done':
        if (event.leafId) setState({ leafId: event.leafId });
        if (!event.aborted) {
          const doneTokens = extractContextTokensFromMetrics(event.metrics, event.usage, {
            allowCumulativeFallback: false,
          });
          if (doneTokens > 0) {
            setState({ liveContext: { sessionId: getState('sessionId'), tokens: doneTokens } });
          }
        }
        if (event.limitReached === true) {
          lastDoneLimitReason = event.limitReason === 'loop_detected' ? 'loop_detected' : 'max_rounds';
          composer?.setStatus(
            lastDoneLimitReason === 'loop_detected'
              ? '检测到重复工具调用打转，已暂停总结'
              : '已达到单轮工具调用上限，已整理当前进度'
          );
        } else {
          lastDoneLimitReason = null;
          composer?.setStatus('就绪');
        }
        break;
      default:
        break;
    }
  }

  async function handleQueue(rawText, attachments = []) {
    const { composer } = getModules();
    const text = String(rawText ?? '').trim();
    const safeAttachments = Array.isArray(attachments) ? attachments : [];
    if (!text && safeAttachments.length === 0) return;
    const sessionId = getState('sessionId');
    try {
      const res = await api.queueChat(sessionId, text, safeAttachments, 'auto');
      const mode = res?.queued === 'steering' ? 'steering' : 'followUp';
      const counts = res?.counts ?? res?.queue;
      const nextCounts = counts
        ? { steering: Number(counts.steering || 0), followUp: Number(counts.followUp || 0) }
        : (() => {
            const current = getState('queueCounts') || { steering: 0, followUp: 0 };
            return mode === 'steering'
              ? { steering: current.steering + 1, followUp: current.followUp }
              : { steering: current.steering, followUp: current.followUp + 1 };
          })();
      setState({ queueCounts: nextCounts });
      composer?.updateQueueBadge?.(nextCounts, { lastMode: mode });
      const label = mode === 'steering' ? '插话' : '追问';
      composer?.setStatus(`已自动按「${label}」排队`);
      showToast(`已自动按「${label}」排队`, 'info', 1800);
    } catch (err) {
      showToast(`发送排队失败：${err.message}`, 'error');
    }
  }

  async function handleSwitchQueueMode(from, to) {
    const { composer } = getModules();
    const sessionId = getState('sessionId');
    try {
      const res = await api.switchQueuedMode(sessionId, from, to);
      if (res?.counts) {
        const nextCounts = {
          steering: Number(res.counts.steering || 0),
          followUp: Number(res.counts.followUp || 0),
        };
        setState({ queueCounts: nextCounts });
        composer?.updateQueueBadge?.(nextCounts, { lastMode: res.ok ? to : from });
        if (res.ok) {
          const label = to === 'steering' ? '插话' : '追问';
          composer?.setStatus(`已切换为「${label}」排队`);
          showToast(`已切换为「${label}」`, 'info', 1500);
        }
      }
    } catch (err) {
      showToast(`切换队列失败：${err.message}`, 'error');
    }
  }

  async function handleSteer(rawText, attachments = []) {
    const { composer } = getModules();
    const text = String(rawText ?? '').trim();
    const safeAttachments = Array.isArray(attachments) ? attachments : [];
    if (!text && safeAttachments.length === 0) return;
    const sessionId = getState('sessionId');
    try {
      const res = await api.steerChat(sessionId, text, safeAttachments);
      const counts = res?.counts ?? res?.queue;
      if (counts) {
        setState({
          queueCounts: {
            steering: Number(counts.steering || 0),
            followUp: Number(counts.followUp || 0),
          },
        });
      } else {
        const current = getState('queueCounts') || { steering: 0, followUp: 0 };
        setState({ queueCounts: { steering: current.steering + 1, followUp: current.followUp } });
      }
      composer?.setStatus('已排队 Steer 引导');
      showToast('已加入 Steering 队列', 'info', 1800);
    } catch (err) {
      showToast(`Steer 失败：${err.message}`, 'error');
    }
  }

  async function handleFollowUp(rawText, attachments = []) {
    const { composer } = getModules();
    const text = String(rawText ?? '').trim();
    const safeAttachments = Array.isArray(attachments) ? attachments : [];
    if (!text && safeAttachments.length === 0) return;
    const sessionId = getState('sessionId');
    try {
      const res = await api.followUpChat(sessionId, text, safeAttachments);
      const counts = res?.counts ?? res?.queue;
      if (counts) {
        setState({
          queueCounts: {
            steering: Number(counts.steering || 0),
            followUp: Number(counts.followUp || 0),
          },
        });
      } else {
        const current = getState('queueCounts') || { steering: 0, followUp: 0 };
        setState({ queueCounts: { steering: current.steering, followUp: current.followUp + 1 } });
      }
      composer?.setStatus('已排队追问 Follow-up');
      showToast('已加入 Follow-up 队列', 'info', 1800);
    } catch (err) {
      showToast(`追问排队失败：${err.message}`, 'error');
    }
  }

  async function handleAbort() {
    const { composer } = getModules();
    const sessionId = getState('sessionId');
    composer?.setStatus('正在停止生成…');
    try {
      await api.abortChat(sessionId);
    } catch {
      // Fallback to aborting fetch stream directly.
    }
    if (activeController) {
      try {
        activeController.abort();
      } catch {
        // Ignore abort errors.
      }
    }
  }

  async function handleSend(rawText, attachments = []) {
    const { chat, composer } = getModules();
    const text = String(rawText ?? '').trim();
    const safeAttachments = Array.isArray(attachments) ? attachments : [];
    if (!text && safeAttachments.length === 0) return;

    if (text.startsWith('/') && !text.includes('\n') && safeAttachments.length === 0) {
      const [cmd, ...rest] = text.split(/\s+/);
      if (handleSlashCommand(cmd.toLowerCase(), rest.join(' '))) {
        return;
      }
    }

    if (text) {
      onRecordPlaybookStep?.({ type: 'prompt', text });
    }

    if (getState('isStreaming')) {
      await handleQueue(text, safeAttachments);
      return;
    }

    const sessionId = getState('sessionId');
    const controller = new AbortController();
    activeController = controller;

    setState({
      isStreaming: true,
      queueCounts: { steering: 0, followUp: 0 },
    });
    composer?.setStatus('正在发送…');

    const prevHistory = Array.isArray(getState('history')) ? getState('history') : [];
    const userItem = safeAttachments.length > 0
      ? { role: 'user', content: text, attachments: safeAttachments }
      : { role: 'user', content: text };
    const fallbackTitle = text || safeAttachments[0]?.name || '新对话';
    const currentTitle = String(getState('sessionTitle') || '').trim();
    const shouldInferFallbackTitle = prevHistory.length === 0 && (!currentTitle || currentTitle === '新对话');
    setState({
      history: [...prevHistory, userItem],
      sessionTitle: shouldInferFallbackTitle
        ? inferSessionTitle([{ role: 'user', content: fallbackTitle }], [], sessionId)
        : getState('sessionTitle'),
    });

    chat?.startStreamTurn(text, safeAttachments);

    let aborted = false;
    lastDoneLimitReason = null;
    try {
      const currentMode = getState('sessionMode') === 'chat' ? 'chat' : 'project';
      await api.streamChat({
        sessionId,
        message: text,
        attachments: safeAttachments,
        mode: currentMode,
        signal: controller.signal,
        onEvent: handleStreamEvent,
      });
      if (sessionId === getState('sessionId')) {
        chat?.finishStream({ aborted: false });
        if (!lastDoneLimitReason) {
          composer?.setStatus('就绪');
        }
        onTurnCompleteSound?.('done');
        if (typeof onAssistantAutoSpeak === 'function') {
          const hist = getState('history');
          if (Array.isArray(hist)) {
            for (let i = hist.length - 1; i >= 0; i -= 1) {
              if (hist[i]?.role === 'assistant' && hist[i]?.content) {
                onAssistantAutoSpeak(String(hist[i].content));
                break;
              }
            }
          }
        }
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        aborted = true;
        if (sessionId === getState('sessionId')) {
          chat?.finishStream({ aborted: true, message: '已停止生成' });
          composer?.setStatus('已停止生成');
        }
      } else if (sessionId === getState('sessionId')) {
        chat?.setError(err?.message || '请求失败');
        chat?.finishStream({ aborted: true });
        composer?.setStatus(`出错：${err?.message || '请求失败'}`);
        showToast(`发送失败：${err?.message || '请求失败'}`, 'error');
        onTurnCompleteSound?.('error');
      }
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
      if (sessionId === getState('sessionId')) {
        setState({
          isStreaming: false,
          queueCounts: { steering: 0, followUp: 0 },
        });
        if (!aborted) {
          composer?.focus();
        }
        await refreshPostTurnData(sessionId);
      }
    }
  }

  const SETTINGS_TAB_ALIASES = Object.freeze({
    general: 'general',
    常规: 'general',
    环境: 'general',
    外观: 'general',
    theme: 'general',
    主题: 'general',
    runtime: 'runtime',
    permission: 'runtime',
    permissions: 'runtime',
    policy: 'runtime',
    execpolicy: 'runtime',
    权限: 'runtime',
    策略: 'runtime',
    mcp: 'mcp',
    server: 'mcp',
    servers: 'mcp',
    服务器: 'mcp',
    cdp: 'cdp',
    browser: 'cdp',
    chrome: 'cdp',
    edge: 'cdp',
    浏览器: 'cdp',
    search: 'search',
    web: 'search',
    搜索: 'search',
    联网: 'search',
    联网搜索: 'search',
    automation: 'automation',
    hooks: 'automation',
    hook: 'automation',
    cron: 'automation',
    task: 'automation',
    tasks: 'automation',
    fallback: 'automation',
    自动化: 'automation',
    定时: 'automation',
    故障转移: 'automation',
    usage: 'usage',
    cost: 'usage',
    model: 'usage',
    models: 'usage',
    token: 'usage',
    tokens: 'usage',
    用量: 'usage',
    费用: 'usage',
    模型: 'usage',
    updates: 'updates',
    update: 'updates',
    version: 'updates',
    更新: 'updates',
    软件更新: 'updates',
    shortcuts: 'shortcuts',
    shortcut: 'shortcuts',
    keys: 'shortcuts',
    keyboard: 'shortcuts',
    快捷键: 'shortcuts',
  });

  function resolveSettingsTabAlias(rawArgs) {
    const rawArg = String(rawArgs ?? '').trim().toLowerCase();
    if (!rawArg) return '';
    if (SETTINGS_TAB_ALIASES[rawArg]) return SETTINGS_TAB_ALIASES[rawArg];
    const firstToken = rawArg.split(/\s+/)[0] || '';
    return (firstToken && SETTINGS_TAB_ALIASES[firstToken]) || '';
  }

  function handleSlashCommand(rawCmd, args = '') {
    const { chat, sidebar, inspector, terminal, overlays } = getModules();
    const raw = String(rawCmd ?? '').trim().toLowerCase();
    const cmd = raw ? (raw.startsWith('/') ? raw : `/${raw}`) : '';
    switch (cmd) {
      case '/new':
        handleNewSession();
        return true;
      case '/compact':
        onRecordPlaybookStep?.({ type: 'slash', text: '/compact' });
        handleCompactSession();
        return true;
      case '/clear':
        handleClearSession();
        return true;
      case '/tree':
        openInspectorTab('tree');
        inspector?.refreshTree();
        return true;
      case '/stats':
        openInspectorTab('stats');
        inspector?.refreshStats();
        return true;
      case '/git':
        sidebar?.setView('git');
        sidebar?.refreshGit();
        return true;
      case '/files':
        sidebar?.setView('explorer');
        return true;
      case '/tools':
        sidebar?.setView('tools');
        return true;
      case '/skills':
        openInspectorTab('context');
        inspector?.refreshContext();
        return true;
      case '/terminal':
        terminal?.toggle();
        return true;
      case '/settings': {
        const tab = resolveSettingsTabAlias(args);
        overlays?.openSettings(tab ? { tab } : undefined);
        return true;
      }
      case '/demo':
        openInspectorTab('cs-demo');
        ensureCsDemoMounted();
        return true;
      case '/worktree':
      case '/worktrees':
        onOpenWorktrees?.();
        return true;
      case '/best-of-n':
      case '/bon':
        onOpenBestOfN?.();
        return true;
      case '/arena':
        onOpenChatArena?.();
        return true;
      case '/playbooks':
      case '/playbook':
      case '/macro':
        onOpenPlaybooks?.();
        return true;
      case '/atlas':
      case '/memory-atlas':
        onOpenMemoryAtlas?.();
        return true;
      case '/notes':
      case '/kb':
        onOpenKnowledge?.({ tab: 'notes' });
        return true;
      case '/cards':
      case '/flashcards':
        onOpenKnowledge?.({ tab: 'cards' });
        return true;
      case '/focus':
      case '/pomodoro':
      case '/life':
        onOpenLifeHub?.({ tab: 'focus' });
        return true;
      case '/habits':
        onOpenLifeHub?.({ tab: 'habits' });
        return true;
      case '/captures':
        onOpenLifeHub?.({ tab: 'captures' });
        return true;
      case '/council':
      case '/debate':
      case '/roundtable':
        onOpenRoundtable?.({ topic: args || '' });
        return true;
      case '/mindmap':
        onOpenMindMap?.();
        return true;
      case '/voice':
      case '/speak':
        onOpenVoiceStudio?.();
        return true;
      case '/toolbox':
      case '/ledger':
        onOpenToolbox?.({ tab: cmd === '/ledger' ? 'ledger' : 'ledger' });
        return true;
      case '/prompts':
      case '/prompt':
        onOpenPrompts?.();
        return true;
      case '/doctor':
        onRecordPlaybookStep?.({ type: 'slash', text: '/doctor' });
        onOpenDoctor?.();
        return true;
      case '/arch':
        onOpenArchGraph?.();
        return true;
      case '/zen':
        onToggleZen?.();
        return true;
      case '/export': {
        const sid = getState('sessionId');
        const fmtRaw = String(args || 'markdown').trim().toLowerCase();
        const format = fmtRaw === 'replay'
          ? 'replay'
          : fmtRaw === 'html'
            ? 'html'
            : (fmtRaw === 'jsonl' || fmtRaw === 'codex' ? 'jsonl' : 'markdown');
        if (sid) {
          const href = api.getExportSessionUrl(sid, { format, download: true });
          const link = document.createElement('a');
          link.href = href;
          link.download = '';
          document.body.appendChild(link);
          link.click();
          link.remove();
          showToast(`正在导出当前会话（${format.toUpperCase()}）`, 'success', 2000);
        }
        return true;
      }
      case '/help': {
        const helpHistory = Array.isArray(getState('history')) ? getState('history') : [];
        const helpItem = {
          role: 'assistant',
          content: formatHelpMarkdown(),
          metrics: null,
        };
        setState({ history: [...helpHistory, helpItem] });
        chat?.renderHistory(getState('history'));
        return true;
      }
      default:
        return false;
    }
  }

  async function handleEditUserMessage({ entryId, parentId, text, attachments = [] } = {}) {
    const cleanText = String(text ?? '').trim();
    const safeAttachments = Array.isArray(attachments) ? attachments : [];
    if ((!cleanText && safeAttachments.length === 0) || getState('isStreaming')) return;
    const sessionId = getState('sessionId');
    if (!sessionId) return;
    let targetParent = parentId ?? null;
    if (entryId && targetParent === null) {
      let tree = getState('tree');
      let entries = Array.isArray(tree?.entries) ? tree.entries : [];
      let found = entries.find((e) => e && e.id === entryId);
      if (!found) {
        try {
          tree = await api.getTree(sessionId);
          if (tree) setState({ tree, leafId: tree.leafId || null });
          entries = Array.isArray(tree?.entries) ? tree.entries : [];
          found = entries.find((e) => e && e.id === entryId);
        } catch {
          // Proceed with null root if tree lookup fails.
        }
      }
      if (found) targetParent = found.parentId ?? null;
    }
    try {
      const ok = await handleBranch(targetParent, { openTree: false, silent: true });
      if (!ok) return;
      await handleSend(cleanText, safeAttachments);
    } catch (err) {
      showToast(`编辑重发失败：${err?.message || '未知错误'}`, 'error');
    }
  }

  async function handleRegenerateAssistant(assistantEntryId) {
    if (!assistantEntryId || getState('isStreaming')) return;
    const sessionId = getState('sessionId');
    if (!sessionId) return;
    let history = Array.isArray(getState('history')) ? getState('history') : [];
    let idx = history.findIndex((m) => m && (m.entryId === assistantEntryId || m.id === assistantEntryId));
    if (idx < 0) {
      try {
        const fresh = await api.getHistory(sessionId);
        const freshHistory = Array.isArray(fresh?.history) ? fresh.history : (Array.isArray(fresh) ? fresh : []);
        if (freshHistory.length > 0 && sessionId === getState('sessionId')) {
          history = freshHistory;
          setState({ history: freshHistory });
          idx = history.findIndex((m) => m && (m.entryId === assistantEntryId || m.id === assistantEntryId));
        }
      } catch {
        // Ignore refresh error; handled below.
      }
    }
    if (idx < 0) return;
    let userMsg = null;
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (history[i]?.role === 'user') {
        userMsg = history[i];
        break;
      }
    }
    if (!userMsg) {
      showToast('未找到对应的用户提问，无法重新生成', 'warning');
      return;
    }
    const userText = String(userMsg.content || '').trim();
    const userAttachments = Array.isArray(userMsg.attachments) ? userMsg.attachments : [];
    if (!userText && userAttachments.length === 0) return;
    let parentId = userMsg.parentId ?? null;
    if (parentId === null && userMsg.entryId) {
      let tree = getState('tree');
      let entries = Array.isArray(tree?.entries) ? tree.entries : [];
      let found = entries.find((e) => e && e.id === userMsg.entryId);
      if (!found) {
        try {
          tree = await api.getTree(sessionId);
          if (tree) setState({ tree, leafId: tree.leafId || null });
          entries = Array.isArray(tree?.entries) ? tree.entries : [];
          found = entries.find((e) => e && e.id === userMsg.entryId);
        } catch {
          // Proceed with null root.
        }
      }
      if (found) parentId = found.parentId ?? null;
    }
    try {
      const ok = await handleBranch(parentId, { openTree: false, silent: true });
      if (!ok) return;
      await handleSend(userText, userAttachments);
    } catch (err) {
      showToast(`重新生成失败：${err?.message || '未知错误'}`, 'error');
    }
  }

  async function handleRetryLastError() {
    if (getState('isStreaming')) return;
    const history = Array.isArray(getState('history')) ? getState('history') : [];
    let lastUser = null;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i]?.role === 'user') {
        lastUser = history[i];
        break;
      }
    }
    if (!lastUser) {
      showToast('没有可重试的上一条提问', 'warning');
      return;
    }
    const userText = String(lastUser.content || '').trim();
    const userAttachments = Array.isArray(lastUser.attachments) ? lastUser.attachments : [];
    if (!userText && userAttachments.length === 0) return;
    if (lastUser.entryId) {
      let parentId = lastUser.parentId ?? null;
      if (parentId === null) {
        const tree = getState('tree');
        const entries = Array.isArray(tree?.entries) ? tree.entries : [];
        const found = entries.find((e) => e && e.id === lastUser.entryId);
        if (found) parentId = found.parentId ?? null;
      }
      try {
        await handleBranch(parentId, { openTree: false, silent: true });
      } catch {
        // If branch fails (e.g. failed turn wasn't persisted), fall through and send directly.
      }
    }
    await handleSend(userText, userAttachments);
  }

  return {
    getLoadSessionSeq: () => loadSessionSeq,
    hydrateSessionPendingCards,
    syncWorkspaceForSession,
    handleWorkspaceActivated,
    loadSession,
    handleNewSession,
    handleClearSession,
    handleCompactSession,
    handleBranch,
    handleFork,
    handleRenameSession,
    handleEditUserMessage,
    handleRegenerateAssistant,
    handleRetryLastError,
    handleRollbackCheckpoint,
    handleRevertCheckpointHunk,
    handleApplyCheckpointHunk,
    handleQueue,
    handleSwitchQueueMode,
    handleSteer,
    handleFollowUp,
    handleAbort,
    handleSend,
    handleSlashCommand,
  };
}
