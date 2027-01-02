// Q — Project Workspaces Popover & Shared Workspace Controller
import * as api from './api.js';
import {
  getState,
  setState,
  showToast,
} from './state.js';

const PARENT_DIR_STORAGE_KEY = 'js-agent-ws-parent-dir';
const CONFIRM_DELETE_MS = 3200;

function readSavedParentDir() {
  try {
    if (typeof localStorage === 'undefined') return '';
    return String(localStorage.getItem(PARENT_DIR_STORAGE_KEY) || '').trim();
  } catch {
    return '';
  }
}

function writeSavedParentDir(dir, defaultDir = '') {
  try {
    if (typeof localStorage === 'undefined') return;
    const clean = String(dir || '').trim();
    const cleanDefault = String(defaultDir || '').trim();
    if (
      !clean ||
      (cleanDefault && clean.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() ===
        cleanDefault.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase())
    ) {
      localStorage.removeItem(PARENT_DIR_STORAGE_KEY);
    } else {
      localStorage.setItem(PARENT_DIR_STORAGE_KEY, clean);
    }
  } catch {
    // Ignore storage quota/access errors.
  }
}

export function initWorkspacePopover({
  workspacePathBtn,
  newProjectBtn,
  clamp,
  onCloseModelPopover,
  onUpdateWorkspacePathDisplay,
  onWorkspaceActivated,
  onWorkspaceRootChanged,
  getSidebar,
  getInspector,
}) {
  // Project Workspaces Popover (anchored to #workspace-path, #new-project-btn, or sidebar buttons)
  let workspacePopoverEl = null;
  let workspaceAnchorEl = null;
  let workspaceState = null;
  let workspaceBusy = false;
  let pickingFolder = false;
  let inlineError = '';
  let editingWorkspaceId = null;
  let confirmingDeleteId = null;
  let confirmingDeleteTimer = null;
  let wsDraft = { name: '', parentDir: readSavedParentDir(), openPath: '' };
  let wsRefs = null;

  function normalizeRootForCompare(rawPath) {
    return String(rawPath || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase();
  }

  function clearDeleteConfirm() {
    confirmingDeleteId = null;
    if (confirmingDeleteTimer) {
      clearTimeout(confirmingDeleteTimer);
      confirmingDeleteTimer = null;
    }
  }

  function joinPreviewPath(parentDir, name) {
    const cleanParent = String(parentDir || '').trim();
    const cleanName = String(name || '').trim();
    if (!cleanParent && !cleanName) return '';
    if (!cleanParent) return cleanName;
    if (!cleanName) return cleanParent;
    const sep = cleanParent.includes('\\') || /^[a-zA-Z]:/.test(cleanParent) ? '\\' : '/';
    const trimmedParent = cleanParent.replace(/[\\/]+$/, '');
    return `${trimmedParent}${sep}${cleanName}`;
  }

  function publishWorkspacesToStore(payload) {
    if (!payload || typeof payload !== 'object') return;
    const list = Array.isArray(payload.workspaces) ? payload.workspaces : null;
    const meta = {
      appRoot: payload.appRoot || '',
      workspaceRoot: payload.workspaceRoot || '',
      defaultParentDir: payload.defaultParentDir || '',
      activeWorkspaceId: payload.activeWorkspaceId || '',
      activeWorkspaceName: payload.activeWorkspaceName || '',
    };
    setState({
      ...(list ? { workspaces: list } : {}),
      workspacesMeta: meta,
    });
  }

  function setWorkspaceAnchorExpanded(el, expanded) {
    if (el && typeof el.setAttribute === 'function') {
      el.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }
  }

  function setInlineError(message) {
    inlineError = String(message || '').trim();
    if (!wsRefs?.errorEl) return;
    if (!inlineError) {
      wsRefs.errorEl.hidden = true;
      wsRefs.errorEl.textContent = '';
    } else {
      wsRefs.errorEl.hidden = false;
      wsRefs.errorEl.textContent = inlineError;
    }
    positionWorkspacePopover();
  }

  function updateCreatePathPreview() {
    if (!wsRefs?.previewEl) return;
    const name = (wsRefs.nameInput?.value ?? wsDraft.name).trim();
    const defaultDir = String(workspaceState?.defaultParentDir || '').trim();
    const parent = ((wsRefs.parentInput?.value ?? wsDraft.parentDir) || defaultDir).trim();
    if (wsRefs.resetParentBtn) {
      const isCustom = Boolean(
        parent &&
        defaultDir &&
        normalizeRootForCompare(parent) !== normalizeRootForCompare(defaultDir)
      );
      wsRefs.resetParentBtn.hidden = !isCustom;
    }
    if (!name) {
      wsRefs.previewEl.textContent = parent
        ? `新项目文件夹将创建在：${parent}`
        : '新项目将自动创建在默认工作区目录下';
      wsRefs.previewEl.classList.remove('has-name');
      return;
    }
    wsRefs.previewEl.textContent = `将创建目录：${joinPreviewPath(parent, name)}`;
    wsRefs.previewEl.classList.add('has-name');
  }

  function closeWorkspacePopover({ restoreFocus = false } = {}) {
    if (!workspacePopoverEl) return;
    const prevAnchor = workspaceAnchorEl || workspacePathBtn;
    workspacePopoverEl.remove();
    workspacePopoverEl = null;
    wsRefs = null;
    inlineError = '';
    editingWorkspaceId = null;
    clearDeleteConfirm();
    setWorkspaceAnchorExpanded(workspaceAnchorEl, false);
    setWorkspaceAnchorExpanded(workspacePathBtn, false);
    setWorkspaceAnchorExpanded(newProjectBtn, false);
    workspaceAnchorEl = null;
    document.removeEventListener('pointerdown', handleWorkspaceOutsideClick, true);
    window.removeEventListener('resize', positionWorkspacePopover);
    if (restoreFocus && prevAnchor && prevAnchor.isConnected && typeof prevAnchor.focus === 'function') {
      try { prevAnchor.focus(); } catch {}
    }
  }

  function handleWorkspaceOutsideClick(event) {
    if (!workspacePopoverEl) return;
    const target = event.target;
    const toastContainer = document.getElementById('toast-container');
    if (
      workspacePopoverEl.contains(target) ||
      workspacePathBtn?.contains(target) ||
      newProjectBtn?.contains(target) ||
      workspaceAnchorEl?.contains(target) ||
      toastContainer?.contains(target)
    ) {
      return;
    }
    closeWorkspacePopover();
  }

  function positionWorkspacePopover() {
    if (!workspacePopoverEl) return;
    const popWidth = Math.min(452, window.innerWidth - 24);
    const popHeight = workspacePopoverEl.offsetHeight || 400;
    const isUsableRect = (r) => r && (r.width > 0 || r.height > 0);
    let rect = workspaceAnchorEl?.getBoundingClientRect?.();
    if (!isUsableRect(rect) && workspacePathBtn && workspaceAnchorEl !== workspacePathBtn) {
      rect = workspacePathBtn.getBoundingClientRect();
    }
    if (!isUsableRect(rect)) {
      workspacePopoverEl.style.left = '16px';
      workspacePopoverEl.style.top = '52px';
      return;
    }
    const left = clamp(rect.left, 12, Math.max(12, window.innerWidth - popWidth - 12));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const top = spaceBelow >= popHeight || spaceBelow >= rect.top
      ? Math.min(rect.bottom + 6, Math.max(12, window.innerHeight - popHeight - 12))
      : Math.max(12, rect.top - popHeight - 6);
    workspacePopoverEl.style.left = `${Math.round(left)}px`;
    workspacePopoverEl.style.top = `${Math.round(top)}px`;
  }

  function applyWorkspaceState(
    payload,
    { notify = false, skipSwitchToast = false, refreshSideViews = false } = {}
  ) {
    if (!payload || typeof payload !== 'object') return { rootChanged: false };
    workspaceState = payload;
    if (!wsDraft.parentDir && payload.defaultParentDir) {
      wsDraft.parentDir = payload.defaultParentDir;
    }
    const prevHealth = getState('health') || {};
    const statusPatch = payload.status && typeof payload.status === 'object' ? payload.status : {};
    const nextHealth = {
      ...prevHealth,
      ...statusPatch,
      appRoot: payload.appRoot || statusPatch.appRoot || prevHealth.appRoot,
      workspaceRoot: payload.workspaceRoot || statusPatch.workspaceRoot || prevHealth.workspaceRoot,
      activeWorkspaceId: payload.activeWorkspaceId || statusPatch.activeWorkspaceId || prevHealth.activeWorkspaceId,
      activeWorkspaceName: payload.activeWorkspaceName || statusPatch.activeWorkspaceName || prevHealth.activeWorkspaceName,
      defaultWorkspacesDir: payload.defaultParentDir || statusPatch.defaultWorkspacesDir || prevHealth.defaultWorkspacesDir,
      outputDir: payload.outputDir || statusPatch.outputDir || prevHealth.outputDir,
      defaultOutputDir: payload.defaultOutputDir || statusPatch.defaultOutputDir || prevHealth.defaultOutputDir,
    };
    const prevId = prevHealth.activeWorkspaceId || '';
    const nextId = nextHealth.activeWorkspaceId || '';
    const prevNorm = normalizeRootForCompare(prevHealth.workspaceRoot);
    const nextNorm = normalizeRootForCompare(nextHealth.workspaceRoot);
    const idChanged = Boolean(nextId && prevId && prevId !== nextId);
    const pathChanged = Boolean(nextNorm && prevNorm !== nextNorm);
    const rootChanged = idChanged || pathChanged;

    const list = Array.isArray(payload.workspaces) ? payload.workspaces : null;
    const currentSessionWsId = getState('sessionWorkspaceId') ? String(getState('sessionWorkspaceId')) : '';
    const updatedCurrentSessionWs = currentSessionWsId && list
      ? list.find((w) => w && String(w.id) === currentSessionWsId)
      : null;

    setState({
      health: nextHealth,
      ...(list ? { workspaces: list } : {}),
      ...(updatedCurrentSessionWs?.name ? { sessionWorkspaceName: updatedCurrentSessionWs.name } : {}),
      workspacesMeta: {
        appRoot: nextHealth.appRoot || '',
        workspaceRoot: nextHealth.workspaceRoot || '',
        defaultParentDir: nextHealth.defaultWorkspacesDir || '',
        activeWorkspaceId: nextHealth.activeWorkspaceId || '',
        activeWorkspaceName: nextHealth.activeWorkspaceName || '',
      },
    });
    onUpdateWorkspacePathDisplay?.(nextHealth);

    if (rootChanged || refreshSideViews) {
      const sidebar = getSidebar?.();
      const inspector = getInspector?.();
      sidebar?.refreshExplorer?.(true, { resetExpanded: true });
      sidebar?.clearSearch?.();
      sidebar?.refreshGit?.();
      sidebar?.refreshTools?.();
      inspector?.resetForWorkspaceSwitch?.();
      onWorkspaceRootChanged?.(nextHealth);
      if (notify && !skipSwitchToast && rootChanged) {
        const nextLabel = nextHealth.activeWorkspaceName || nextHealth.workspaceRoot;
        showToast(`已切换到项目空间：${nextLabel}`, 'success', 2200);
      }
    }

    return {
      rootChanged,
      activeWorkspaceId: nextId,
      activeWorkspaceName: nextHealth.activeWorkspaceName || '',
      workspaceRoot: nextHealth.workspaceRoot || '',
    };
  }

  async function activateWorkspaceById(id, { forceNewSession = false, silent = false } = {}) {
    const targetId = String(id || '').trim();
    if (!targetId || workspaceBusy) return null;

    const currentList = Array.isArray(workspaceState?.workspaces)
      ? workspaceState.workspaces
      : (Array.isArray(getState('workspaces')) ? getState('workspaces') : []);
    const targetWs = currentList.find((w) => w && String(w.id) === targetId);
    const currentActiveId = String(getState('health')?.activeWorkspaceId || '');
    const alreadyActive = targetId === currentActiveId;

    workspaceBusy = true;
    clearDeleteConfirm();
    setInlineError('');
    syncWorkspacePopoverControls();
    renderWorkspaceList();

    try {
      if (alreadyActive) {
        if (workspacePopoverEl) closeWorkspacePopover();
        if (
          forceNewSession ||
          getState('sessionMode') === 'chat' ||
          String(getState('sessionWorkspaceId') || '') !== targetId
        ) {
          await onWorkspaceActivated?.({
            workspaceId: targetId,
            workspaceName: targetWs?.name || getState('health')?.activeWorkspaceName || '',
            workspaceRoot: targetWs?.path || getState('health')?.workspaceRoot || '',
            reason: 'activate',
            forceNewSession,
          });
        }
        return workspaceState;
      }

      const res = await api.activateWorkspace(targetId);
      const applied = applyWorkspaceState(res, { notify: !silent });
      if (workspacePopoverEl) closeWorkspacePopover();
      await onWorkspaceActivated?.({
        workspaceId: applied.activeWorkspaceId || targetId,
        workspaceName: applied.activeWorkspaceName || targetWs?.name || '',
        workspaceRoot: applied.workspaceRoot || targetWs?.path || '',
        reason: 'activate',
        forceNewSession,
      });
      return res;
    } catch (err) {
      const msg = `切换项目失败：${err.message}`;
      setInlineError(msg);
      showToast(msg, 'error');
      return null;
    } finally {
      workspaceBusy = false;
      if (workspacePopoverEl) {
        syncWorkspacePopoverControls();
        renderWorkspaceList();
        positionWorkspacePopover();
      }
    }
  }

  async function renameWorkspaceById(id, rawName) {
    const targetId = String(id || '').trim();
    const nextName = String(rawName ?? '').trim();
    if (!targetId || !nextName || workspaceBusy) return null;
    workspaceBusy = true;
    clearDeleteConfirm();
    setInlineError('');
    syncWorkspacePopoverControls();
    renderWorkspaceList();
    try {
      const res = await api.renameWorkspace(targetId, nextName);
      applyWorkspaceState(res, { notify: false, skipSwitchToast: true });
      const currentSessions = getState('sessions');
      if (Array.isArray(currentSessions) && currentSessions.length > 0) {
        const finalName = res?.workspace?.name || nextName;
        let changed = false;
        const nextSessions = currentSessions.map((s) => {
          if (!s || String(s.workspaceId || '') !== targetId) return s;
          changed = true;
          return { ...s, workspaceName: finalName };
        });
        if (changed) setState({ sessions: nextSessions });
      }
      showToast(`已重命名项目为「${res?.workspace?.name || nextName}」`, 'success', 2000);
      return res;
    } catch (err) {
      const msg = `重命名失败：${err.message}`;
      setInlineError(msg);
      showToast(msg, 'error');
      return null;
    } finally {
      workspaceBusy = false;
      editingWorkspaceId = null;
      if (workspacePopoverEl) {
        syncWorkspacePopoverControls();
        renderWorkspaceList();
        positionWorkspacePopover();
      }
    }
  }

  async function deleteWorkspaceById(id) {
    const targetId = String(id || '').trim();
    if (!targetId || workspaceBusy) return null;
    workspaceBusy = true;
    clearDeleteConfirm();
    editingWorkspaceId = null;
    setInlineError('');
    syncWorkspacePopoverControls();
    renderWorkspaceList();
    try {
      const res = await api.deleteWorkspace(targetId);
      const applied = applyWorkspaceState(res, { notify: true, skipSwitchToast: true });
      await onWorkspaceActivated?.({
        workspaceId: applied.activeWorkspaceId,
        workspaceName: applied.activeWorkspaceName,
        workspaceRoot: applied.workspaceRoot,
        reason: 'delete',
        deletedId: targetId,
      });
      showToast('已从列表移除（磁盘文件未删除）', 'info', 2000);
      return res;
    } catch (err) {
      const msg = `移除失败：${err.message}`;
      setInlineError(msg);
      showToast(msg, 'error');
      return null;
    } finally {
      workspaceBusy = false;
      if (workspacePopoverEl) {
        syncWorkspacePopoverControls();
        renderWorkspaceList();
        positionWorkspacePopover();
      }
    }
  }

  function syncWorkspacePopoverControls() {
    if (!wsRefs) return;
    wsRefs.refreshBtn.disabled = workspaceBusy;
    wsRefs.nameInput.disabled = workspaceBusy;
    wsRefs.parentInput.disabled = workspaceBusy;
    wsRefs.openInput.disabled = workspaceBusy;
    if (wsRefs.browseParentBtn) wsRefs.browseParentBtn.disabled = workspaceBusy || pickingFolder;
    if (wsRefs.resetParentBtn) wsRefs.resetParentBtn.disabled = workspaceBusy || pickingFolder;
    if (wsRefs.browseOpenBtn) wsRefs.browseOpenBtn.disabled = workspaceBusy || pickingFolder;
    wsRefs.createOnlyBtn.disabled = workspaceBusy;
    wsRefs.createBtn.disabled = workspaceBusy;
    wsRefs.openBtn.disabled = workspaceBusy;
    if (!wsRefs.parentInput.value && wsDraft.parentDir && document.activeElement !== wsRefs.parentInput) {
      wsRefs.parentInput.value = wsDraft.parentDir;
    }
    updateCreatePathPreview();
  }

  function renderWorkspaceList() {
    if (!wsRefs?.listEl) return;
    const listEl = wsRefs.listEl;
    while (listEl.firstChild) {
      listEl.removeChild(listEl.firstChild);
    }
    const items = Array.isArray(workspaceState?.workspaces) ? workspaceState.workspaces : [];
    if (wsRefs.countEl) {
      wsRefs.countEl.textContent = items.length > 0 ? String(items.length) : '';
      wsRefs.countEl.hidden = items.length === 0;
    }
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'workspace-note';
      empty.textContent = workspaceState ? '暂无项目空间' : '正在加载项目空间…';
      listEl.appendChild(empty);
      return;
    }

    for (const ws of items) {
      const isEditing = !ws.isDefault && editingWorkspaceId === ws.id;
      const isConfirming = !ws.isDefault && confirmingDeleteId === ws.id;

      const row = document.createElement('div');
      row.className = `workspace-row${ws.active ? ' is-active' : ''}${isEditing ? ' is-editing' : ''}`;
      row.dataset.workspaceId = ws.id;

      if (isEditing) {
        const editWrap = document.createElement('div');
        editWrap.className = 'workspace-row-pick is-editing';

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'workspace-rename-input';
        input.maxLength = 80;
        input.value = ws.name || '';
        input.setAttribute('aria-label', '重命名项目空间');

        let committed = false;
        const finishRename = async (save) => {
          if (committed) return;
          committed = true;
          const nextName = input.value.trim();
          editingWorkspaceId = null;
          if (save && nextName && nextName !== (ws.name || '').trim()) {
            await renameWorkspaceById(ws.id, nextName);
          } else if (workspacePopoverEl) {
            renderWorkspaceList();
          }
        };

        input.addEventListener('click', (e) => e.stopPropagation());
        input.addEventListener('keydown', (e) => {
          if (e.isComposing) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            void finishRename(true);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            void finishRename(false);
          }
        });
        input.addEventListener('blur', () => {
          void finishRename(true);
        });

        const pathEl = document.createElement('span');
        pathEl.className = 'workspace-row-path';
        pathEl.textContent = ws.path;
        editWrap.append(input, pathEl);
        row.appendChild(editWrap);

        queueMicrotask(() => {
          if (input.isConnected) {
            input.focus();
            input.select();
          }
        });
      } else {
        const pickBtn = document.createElement('button');
        pickBtn.type = 'button';
        pickBtn.className = 'workspace-row-pick';
        pickBtn.disabled = workspaceBusy || ws.exists === false;
        pickBtn.title = ws.exists === false ? '该文件夹已不存在' : ws.path;

        const titleLine = document.createElement('div');
        titleLine.className = 'workspace-row-title';
        const nameEl = document.createElement('span');
        nameEl.className = 'workspace-row-name';
        nameEl.textContent = ws.name || ws.path;
        titleLine.appendChild(nameEl);

        if (ws.isDefault) {
          const b = document.createElement('span');
          b.className = 'workspace-badge';
          b.textContent = '本体';
          titleLine.appendChild(b);
        }
        if (ws.active) {
          const b = document.createElement('span');
          b.className = 'workspace-badge is-active';
          b.textContent = '当前';
          titleLine.appendChild(b);
        }
        if (ws.exists === false) {
          const b = document.createElement('span');
          b.className = 'workspace-badge is-missing';
          b.textContent = '目录缺失';
          titleLine.appendChild(b);
        }

        const pathEl = document.createElement('span');
        pathEl.className = 'workspace-row-path';
        pathEl.textContent = ws.path;
        pickBtn.append(titleLine, pathEl);

        pickBtn.addEventListener('click', () => {
          void activateWorkspaceById(ws.id);
        });

        row.appendChild(pickBtn);

        if (!ws.isDefault) {
          const rowActions = document.createElement('div');
          rowActions.className = 'workspace-row-actions';

          const renameBtn = document.createElement('button');
          renameBtn.type = 'button';
          renameBtn.className = 'workspace-row-rename';
          renameBtn.textContent = '✎';
          renameBtn.title = '重命名项目显示名称（不修改磁盘目录）';
          renameBtn.setAttribute('aria-label', `重命名项目 ${ws.name || ws.path}`);
          renameBtn.disabled = workspaceBusy;
          renameBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            clearDeleteConfirm();
            editingWorkspaceId = ws.id;
            renderWorkspaceList();
          });

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = `model-profile-del${isConfirming ? ' is-confirming' : ''}`;
          delBtn.textContent = isConfirming ? '确认' : '×';
          delBtn.title = isConfirming
            ? '再次点击确认从列表移除（不会删除磁盘文件）'
            : '从列表移除（不会删除磁盘文件）';
          delBtn.setAttribute(
            'aria-label',
            isConfirming ? `确认移除项目 ${ws.name || ws.path}` : `移除项目 ${ws.name || ws.path}`
          );
          delBtn.disabled = workspaceBusy;
          delBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            if (confirmingDeleteId !== ws.id) {
              clearDeleteConfirm();
              confirmingDeleteId = ws.id;
              confirmingDeleteTimer = setTimeout(() => {
                clearDeleteConfirm();
                if (workspacePopoverEl) renderWorkspaceList();
              }, CONFIRM_DELETE_MS);
              renderWorkspaceList();
              showToast(`再次点击确认从列表移除「${ws.name || ws.path}」（不删磁盘文件）`, 'warning', 2800);
              return;
            }
            clearDeleteConfirm();
            void deleteWorkspaceById(ws.id);
          });

          rowActions.append(renameBtn, delBtn);
          row.appendChild(rowActions);
        }
      }

      listEl.appendChild(row);
    }
  }

  async function pickFolderInto(draftKey, getLiveInput, dialogOpts = {}) {
    if (pickingFolder || workspaceBusy || typeof window.desktopAPI?.pickFolder !== 'function') return;
    pickingFolder = true;
    syncWorkspacePopoverControls();
    try {
      const liveInput = getLiveInput();
      const defaultPath = (liveInput?.value || wsDraft[draftKey] || workspaceState?.defaultParentDir || '').trim();
      const picked = await window.desktopAPI.pickFolder({
        ...(dialogOpts.title ? { title: dialogOpts.title } : {}),
        ...(defaultPath ? { defaultPath } : {}),
      });
      if (picked?.ok && picked.path) {
        wsDraft[draftKey] = picked.path;
        if (draftKey === 'parentDir') {
          writeSavedParentDir(picked.path, workspaceState?.defaultParentDir);
        }
        const currentInput = getLiveInput();
        if (currentInput) currentInput.value = picked.path;
        setInlineError('');
        updateCreatePathPreview();
      } else if (picked && picked.ok === false && picked.error) {
        const msg = `选择文件夹失败：${picked.error}`;
        setInlineError(msg);
        showToast(msg, 'error');
      }
    } catch (err) {
      const msg = `选择文件夹失败：${err?.message || '未知错误'}`;
      setInlineError(msg);
      showToast(msg, 'error');
    } finally {
      pickingFolder = false;
      syncWorkspacePopoverControls();
    }
  }

  async function submitCreateWorkspace({ activate = true } = {}) {
    if (workspaceBusy) return;
    const name = (wsRefs?.nameInput?.value ?? wsDraft.name).trim();
    wsDraft.name = wsRefs?.nameInput?.value ?? wsDraft.name;
    if (!name) {
      setInlineError('请输入项目名称');
      showToast('请输入项目名称', 'error');
      wsRefs?.nameInput?.focus();
      return;
    }
    const parentDir = (wsRefs?.parentInput?.value ?? wsDraft.parentDir).trim();
    wsDraft.parentDir = wsRefs?.parentInput?.value ?? wsDraft.parentDir;
    workspaceBusy = true;
    clearDeleteConfirm();
    setInlineError('');
    syncWorkspacePopoverControls();
    renderWorkspaceList();
    try {
      const res = await api.createWorkspace({
        name,
        parentDir: parentDir || undefined,
        activate,
      });
      writeSavedParentDir(parentDir, res?.defaultParentDir || workspaceState?.defaultParentDir);
      wsDraft.name = '';
      if (wsRefs?.nameInput) {
        wsRefs.nameInput.value = '';
      }
      if (activate) {
        const applied = applyWorkspaceState(res, { notify: false });
        closeWorkspacePopover();
        await onWorkspaceActivated?.({
          workspaceId: res?.workspace?.id || applied.activeWorkspaceId,
          workspaceName: res?.workspace?.name || applied.activeWorkspaceName || name,
          workspaceRoot: res?.workspace?.path || applied.workspaceRoot,
          reason: 'create',
        });
        showToast(`已创建并切换到项目：${res?.workspace?.name || name}`, 'success', 2600);
      } else {
        applyWorkspaceState(res, { notify: false, skipSwitchToast: true });
        showToast(`已创建项目空间：${res?.workspace?.name || name}（可继续创建下一个）`, 'success', 2600);
        if (workspacePopoverEl) {
          syncWorkspacePopoverControls();
          renderWorkspaceList();
          positionWorkspacePopover();
          wsRefs?.nameInput?.focus();
        }
      }
    } catch (err) {
      const msg = `创建项目失败：${err.message}`;
      setInlineError(msg);
      showToast(msg, 'error');
    } finally {
      workspaceBusy = false;
      if (workspacePopoverEl) {
        syncWorkspacePopoverControls();
        renderWorkspaceList();
        positionWorkspacePopover();
      }
    }
  }

  async function submitOpenWorkspace() {
    if (workspaceBusy) return;
    const rawPath = wsRefs?.openInput?.value ?? wsDraft.openPath;
    wsDraft.openPath = rawPath;
    const targetPath = rawPath.trim();
    if (!targetPath) {
      setInlineError('请输入或选择文件夹路径');
      showToast('请输入或选择文件夹路径', 'error');
      wsRefs?.openInput?.focus();
      return;
    }
    workspaceBusy = true;
    clearDeleteConfirm();
    setInlineError('');
    syncWorkspacePopoverControls();
    renderWorkspaceList();
    try {
      const res = await api.openWorkspace({ path: targetPath, activate: true });
      wsDraft.openPath = '';
      const applied = applyWorkspaceState(res, { notify: false });
      closeWorkspacePopover();
      await onWorkspaceActivated?.({
        workspaceId: res?.workspace?.id || applied.activeWorkspaceId,
        workspaceName: res?.workspace?.name || applied.activeWorkspaceName,
        workspaceRoot: res?.workspace?.path || applied.workspaceRoot,
        reason: 'open',
      });
      showToast(`已打开并切换到项目：${res?.workspace?.name || applied.activeWorkspaceName || targetPath}`, 'success', 2600);
    } catch (err) {
      const msg = `打开文件夹失败：${err.message}`;
      setInlineError(msg);
      showToast(msg, 'error');
    } finally {
      workspaceBusy = false;
      if (workspacePopoverEl) {
        syncWorkspacePopoverControls();
        renderWorkspaceList();
        positionWorkspacePopover();
      }
    }
  }

  function mountWorkspacePopoverDOM() {
    if (!workspacePopoverEl) return;
    while (workspacePopoverEl.firstChild) {
      workspacePopoverEl.removeChild(workspacePopoverEl.firstChild);
    }

    const header = document.createElement('div');
    header.className = 'model-popover-head-row';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'workspace-popover-title-wrap';
    const title = document.createElement('div');
    title.className = 'model-popover-title';
    title.textContent = '项目空间';
    const countEl = document.createElement('span');
    countEl.className = 'workspace-count-badge tabular-nums';
    countEl.hidden = true;
    titleWrap.append(title, countEl);

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'model-cfg-toggle-btn';
    refreshBtn.textContent = '刷新';
    refreshBtn.addEventListener('click', async () => {
      try {
        setInlineError('');
        const fresh = await api.listWorkspaces();
        applyWorkspaceState(fresh);
        if (workspacePopoverEl) {
          syncWorkspacePopoverControls();
          renderWorkspaceList();
          positionWorkspacePopover();
        }
      } catch (err) {
        const msg = `刷新项目空间失败：${err.message}`;
        setInlineError(msg);
        showToast(msg, 'error');
      }
    });
    header.append(titleWrap, refreshBtn);
    workspacePopoverEl.appendChild(header);

    const errorEl = document.createElement('div');
    errorEl.className = 'workspace-inline-error';
    errorEl.setAttribute('role', 'alert');
    errorEl.hidden = !inlineError;
    errorEl.textContent = inlineError;
    workspacePopoverEl.appendChild(errorEl);

    // 1. Saved workspaces list
    const listSection = document.createElement('div');
    listSection.className = 'model-popover-section';
    const listEl = document.createElement('div');
    listEl.className = 'workspace-list';
    listSection.appendChild(listEl);
    workspacePopoverEl.appendChild(listSection);

    const canPickFolder = typeof window.desktopAPI?.pickFolder === 'function';

    // 2. Create new workspace form
    const createForm = document.createElement('div');
    createForm.className = 'workspace-form';
    const createTitle = document.createElement('div');
    createTitle.className = 'model-popover-title';
    createTitle.textContent = '新建项目空间';

    const nameLabel = document.createElement('label');
    nameLabel.className = 'workspace-field-label';
    nameLabel.textContent = '项目名称';
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'workspace-input';
    nameInput.placeholder = '项目名称（例如：my-project）';
    nameInput.value = wsDraft.name;
    nameInput.addEventListener('input', () => {
      wsDraft.name = nameInput.value;
      if (inlineError) setInlineError('');
      updateCreatePathPreview();
    });
    nameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        void submitCreateWorkspace({ activate: true });
      }
    });

    const parentLabel = document.createElement('label');
    parentLabel.className = 'workspace-field-label';
    parentLabel.textContent = '父目录绝对路径（新项目将创建在此目录下，自动记住上次目录）';

    const parentRow = document.createElement('div');
    parentRow.className = 'workspace-path-row';
    const parentInput = document.createElement('input');
    parentInput.type = 'text';
    parentInput.className = 'workspace-input';
    parentInput.placeholder = '父目录绝对路径';
    parentInput.value = wsDraft.parentDir || workspaceState?.defaultParentDir || '';
    parentInput.addEventListener('input', () => {
      wsDraft.parentDir = parentInput.value;
      writeSavedParentDir(parentInput.value, workspaceState?.defaultParentDir);
      if (inlineError) setInlineError('');
      updateCreatePathPreview();
    });
    parentRow.appendChild(parentInput);

    const resetParentBtn = document.createElement('button');
    resetParentBtn.type = 'button';
    resetParentBtn.className = 'model-cfg-toggle-btn';
    resetParentBtn.textContent = '默认';
    resetParentBtn.title = '恢复默认父目录';
    resetParentBtn.hidden = true;
    resetParentBtn.addEventListener('click', () => {
      const def = String(workspaceState?.defaultParentDir || '').trim();
      wsDraft.parentDir = def;
      parentInput.value = def;
      writeSavedParentDir('', def);
      setInlineError('');
      updateCreatePathPreview();
    });
    parentRow.appendChild(resetParentBtn);

    let browseParentBtn = null;
    if (canPickFolder) {
      browseParentBtn = document.createElement('button');
      browseParentBtn.type = 'button';
      browseParentBtn.className = 'model-cfg-toggle-btn';
      browseParentBtn.textContent = '浏览';
      browseParentBtn.title = '选择父目录（将在此目录下新建项目文件夹）';
      browseParentBtn.addEventListener('click', () => {
        void pickFolderInto('parentDir', () => wsRefs?.parentInput, {
          title: '选择父目录（将在此目录下新建项目文件夹）',
        });
      });
      parentRow.appendChild(browseParentBtn);
    }

    const previewEl = document.createElement('div');
    previewEl.className = 'workspace-path-preview';

    const createActions = document.createElement('div');
    createActions.className = 'model-conn-actions';
    const createOnlyBtn = document.createElement('button');
    createOnlyBtn.type = 'button';
    createOnlyBtn.className = 'model-cfg-toggle-btn';
    createOnlyBtn.textContent = '仅创建';
    createOnlyBtn.title = '创建项目并加入列表，不关闭窗口，方便连续新建多个项目（流式生成时也可使用）';
    createOnlyBtn.addEventListener('click', () => {
      void submitCreateWorkspace({ activate: false });
    });

    const createBtn = document.createElement('button');
    createBtn.type = 'button';
    createBtn.className = 'model-cfg-toggle-btn model-apply-btn is-primary';
    createBtn.textContent = '创建并切换';
    createBtn.addEventListener('click', () => {
      void submitCreateWorkspace({ activate: true });
    });
    createActions.append(createOnlyBtn, createBtn);
    createForm.append(createTitle, nameLabel, nameInput, parentLabel, parentRow, previewEl, createActions);
    workspacePopoverEl.appendChild(createForm);

    // 3. Open existing folder form
    const openForm = document.createElement('div');
    openForm.className = 'workspace-form';
    const openTitle = document.createElement('div');
    openTitle.className = 'model-popover-title';
    openTitle.textContent = '打开已有文件夹';

    const openRow = document.createElement('div');
    openRow.className = 'workspace-path-row';
    const openInput = document.createElement('input');
    openInput.type = 'text';
    openInput.className = 'workspace-input';
    openInput.placeholder = '输入文件夹绝对路径';
    openInput.value = wsDraft.openPath;
    openInput.addEventListener('input', () => {
      wsDraft.openPath = openInput.value;
      if (inlineError) setInlineError('');
    });
    openInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        void submitOpenWorkspace();
      }
    });
    openRow.appendChild(openInput);

    let browseOpenBtn = null;
    if (canPickFolder) {
      browseOpenBtn = document.createElement('button');
      browseOpenBtn.type = 'button';
      browseOpenBtn.className = 'model-cfg-toggle-btn';
      browseOpenBtn.textContent = '浏览';
      browseOpenBtn.title = '选择已有项目文件夹';
      browseOpenBtn.addEventListener('click', () => {
        void pickFolderInto('openPath', () => wsRefs?.openInput, {
          title: '选择已有项目文件夹',
        });
      });
      openRow.appendChild(browseOpenBtn);
    }

    const openActions = document.createElement('div');
    openActions.className = 'model-conn-actions';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'model-cfg-toggle-btn';
    openBtn.textContent = '打开并切换';
    openBtn.addEventListener('click', () => {
      void submitOpenWorkspace();
    });
    openActions.appendChild(openBtn);
    openForm.append(openTitle, openRow, openActions);
    workspacePopoverEl.appendChild(openForm);

    const note = document.createElement('p');
    note.className = 'workspace-note';
    note.textContent = '支持同时管理多个项目空间；切换后自动联动对应项目的会话、文件浏览器、检视器、搜索、Git 与终端。';
    workspacePopoverEl.appendChild(note);

    wsRefs = {
      countEl,
      errorEl,
      refreshBtn,
      listEl,
      nameInput,
      parentInput,
      resetParentBtn,
      browseParentBtn,
      previewEl,
      createOnlyBtn,
      createBtn,
      openInput,
      browseOpenBtn,
      openBtn,
    };

    syncWorkspacePopoverControls();
    renderWorkspaceList();
  }

  async function openWorkspacePopover(anchorEl = workspacePathBtn, { focus = '' } = {}) {
    onCloseModelPopover?.();
    const nextAnchor = anchorEl || workspacePathBtn;
    if (workspaceAnchorEl && workspaceAnchorEl !== nextAnchor) {
      setWorkspaceAnchorExpanded(workspaceAnchorEl, false);
    }
    workspaceAnchorEl = nextAnchor;
    if (workspacePopoverEl) {
      syncWorkspacePopoverControls();
      renderWorkspaceList();
      positionWorkspacePopover();
      setWorkspaceAnchorExpanded(workspaceAnchorEl, true);
      if (focus === 'create') wsRefs?.nameInput?.focus();
      else if (focus === 'open') wsRefs?.openInput?.focus();
      return;
    }
    inlineError = '';
    editingWorkspaceId = null;
    clearDeleteConfirm();
    workspacePopoverEl = document.createElement('div');
    workspacePopoverEl.className = 'workspace-popover';
    workspacePopoverEl.setAttribute('role', 'dialog');
    workspacePopoverEl.setAttribute('aria-label', '项目空间管理');
    mountWorkspacePopoverDOM();
    document.body.appendChild(workspacePopoverEl);
    positionWorkspacePopover();
    setWorkspaceAnchorExpanded(workspaceAnchorEl, true);

    if (focus === 'create') {
      queueMicrotask(() => wsRefs?.nameInput?.focus());
    } else if (focus === 'open') {
      queueMicrotask(() => wsRefs?.openInput?.focus());
    }

    document.addEventListener('pointerdown', handleWorkspaceOutsideClick, true);
    window.addEventListener('resize', positionWorkspacePopover);

    try {
      const fresh = await api.listWorkspaces();
      applyWorkspaceState(fresh);
      if (workspacePopoverEl) {
        syncWorkspacePopoverControls();
        renderWorkspaceList();
        positionWorkspacePopover();
      }
    } catch (err) {
      const msg = `读取项目空间失败：${err.message}`;
      setInlineError(msg);
      showToast(msg, 'error');
    }
  }

  workspacePathBtn?.setAttribute('aria-haspopup', 'dialog');
  workspacePathBtn?.setAttribute('aria-expanded', 'false');
  workspacePathBtn?.addEventListener('click', () => {
    if (workspacePopoverEl) closeWorkspacePopover();
    else void openWorkspacePopover(workspacePathBtn);
  });

  newProjectBtn?.setAttribute('aria-haspopup', 'dialog');
  newProjectBtn?.setAttribute('aria-expanded', 'false');
  newProjectBtn?.addEventListener('click', () => {
    if (workspacePopoverEl && workspaceAnchorEl === newProjectBtn) closeWorkspacePopover();
    else void openWorkspacePopover(newProjectBtn, { focus: 'create' });
  });

  return {
    open: openWorkspacePopover,
    close: closeWorkspacePopover,
    isOpen: () => Boolean(workspacePopoverEl),
    applyState: applyWorkspaceState,
    activateById: activateWorkspaceById,
    renameById: renameWorkspaceById,
    deleteById: deleteWorkspaceById,
    getState: () => workspaceState,
    setState: (next) => {
      workspaceState = next;
      publishWorkspacesToStore(next);
    },
    seedDefaultParentDir: (dir) => {
      if (!wsDraft.parentDir && dir) wsDraft.parentDir = dir;
    },
  };
}
