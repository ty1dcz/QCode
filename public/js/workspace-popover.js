// Q — Project Workspaces Popover
import * as api from './api.js';
import {
  getState,
  setState,
  showToast,
} from './state.js';

export function initWorkspacePopover({
  workspacePathBtn,
  newProjectBtn,
  clamp,
  onCloseModelPopover,
  onUpdateWorkspacePathDisplay,
  getSidebar,
  getInspector,
}) {
  // Project Workspaces Popover (anchored to #workspace-path or explorer + button)
  let workspacePopoverEl = null;
  let workspaceAnchorEl = null;
  let workspaceState = null;
  let workspaceBusy = false;
  let pickingFolder = false;
  let wsDraft = { name: '', parentDir: '', openPath: '' };
  let wsRefs = null;

  function normalizeRootForCompare(rawPath) {
    return String(rawPath || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase();
  }

  function setWorkspaceAnchorExpanded(el, expanded) {
    if (el && typeof el.setAttribute === 'function') {
      el.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }
  }

  function closeWorkspacePopover() {
    if (!workspacePopoverEl) return;
    workspacePopoverEl.remove();
    workspacePopoverEl = null;
    wsRefs = null;
    setWorkspaceAnchorExpanded(workspaceAnchorEl, false);
    setWorkspaceAnchorExpanded(workspacePathBtn, false);
    setWorkspaceAnchorExpanded(newProjectBtn, false);
    workspaceAnchorEl = null;
    document.removeEventListener('pointerdown', handleWorkspaceOutsideClick, true);
    window.removeEventListener('resize', positionWorkspacePopover);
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
    const popWidth = Math.min(440, window.innerWidth - 24);
    const popHeight = workspacePopoverEl.offsetHeight || 360;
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

  function applyWorkspaceState(payload, { notify = false, skipSwitchToast = false } = {}) {
    if (!payload || typeof payload !== 'object') return;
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
    setState({ health: nextHealth });
    onUpdateWorkspacePathDisplay?.(nextHealth);
    if (rootChanged) {
      const sidebar = getSidebar?.();
      const inspector = getInspector?.();
      sidebar?.refreshExplorer?.(true, { resetExpanded: true });
      sidebar?.clearSearch?.();
      sidebar?.refreshGit?.();
      sidebar?.refreshTools?.();
      inspector?.resetForWorkspaceSwitch?.();
      if (notify && !skipSwitchToast) {
        const nextLabel = nextHealth.activeWorkspaceName || nextHealth.workspaceRoot;
        const isProjectSession = getState('sessionMode') !== 'chat';
        const historyList = getState('history');
        const hasMessages = Array.isArray(historyList) && historyList.length > 0;
        const sessionWsId = getState('sessionWorkspaceId') ? String(getState('sessionWorkspaceId')) : '';
        const fromOtherProject = sessionWsId
          ? Boolean(nextId && sessionWsId !== String(nextId))
          : hasMessages;
        if (isProjectSession && hasMessages && fromOtherProject) {
          const origName = getState('sessionWorkspaceName') || prevHealth.activeWorkspaceName || '原项目';
          showToast(
            `已切换到「${nextLabel}」。当前会话仍归属「${origName}」，点击「+ 项目对话」可为新项目开新会话`,
            'info',
            4200
          );
        } else {
          showToast(`已切换项目空间：${nextLabel}`, 'success', 2200);
        }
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
    if (wsRefs.browseOpenBtn) wsRefs.browseOpenBtn.disabled = workspaceBusy || pickingFolder;
    wsRefs.createBtn.disabled = workspaceBusy;
    wsRefs.openBtn.disabled = workspaceBusy;
    if (!wsRefs.parentInput.value && wsDraft.parentDir && document.activeElement !== wsRefs.parentInput) {
      wsRefs.parentInput.value = wsDraft.parentDir;
    }
  }

  function renderWorkspaceList() {
    if (!wsRefs?.listEl) return;
    const listEl = wsRefs.listEl;
    while (listEl.firstChild) {
      listEl.removeChild(listEl.firstChild);
    }
    const items = Array.isArray(workspaceState?.workspaces) ? workspaceState.workspaces : [];
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'workspace-note';
      empty.textContent = workspaceState ? '暂无项目空间' : '正在加载项目空间…';
      listEl.appendChild(empty);
      return;
    }

    for (const ws of items) {
      const row = document.createElement('div');
      row.className = `workspace-row${ws.active ? ' is-active' : ''}`;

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

      pickBtn.addEventListener('click', async () => {
        if (ws.active) {
          closeWorkspacePopover();
          getSidebar?.()?.setView?.('explorer');
          return;
        }
        workspaceBusy = true;
        syncWorkspacePopoverControls();
        renderWorkspaceList();
        try {
          const res = await api.activateWorkspace(ws.id);
          applyWorkspaceState(res, { notify: true });
          closeWorkspacePopover();
          getSidebar?.()?.setView?.('explorer');
        } catch (err) {
          showToast(`切换项目失败：${err.message}`, 'error');
        } finally {
          workspaceBusy = false;
          if (workspacePopoverEl) {
            syncWorkspacePopoverControls();
            renderWorkspaceList();
          }
        }
      });

      row.appendChild(pickBtn);

      if (!ws.isDefault) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'model-profile-del';
        delBtn.textContent = '×';
        delBtn.title = '从列表移除（不会删除磁盘文件）';
        delBtn.disabled = workspaceBusy;
        delBtn.addEventListener('click', async (event) => {
          event.stopPropagation();
          workspaceBusy = true;
          syncWorkspacePopoverControls();
          renderWorkspaceList();
          try {
            const res = await api.deleteWorkspace(ws.id);
            applyWorkspaceState(res, { notify: true, skipSwitchToast: true });
            showToast('已从列表移除（磁盘文件未删除）', 'info', 2000);
          } catch (err) {
            showToast(`移除失败：${err.message}`, 'error');
          } finally {
            workspaceBusy = false;
            if (workspacePopoverEl) {
              syncWorkspacePopoverControls();
              renderWorkspaceList();
              positionWorkspacePopover();
            }
          }
        });
        row.appendChild(delBtn);
      }

      listEl.appendChild(row);
    }
  }

  async function pickFolderInto(draftKey, getLiveInput) {
    if (pickingFolder || workspaceBusy || typeof window.desktopAPI?.pickFolder !== 'function') return;
    pickingFolder = true;
    syncWorkspacePopoverControls();
    try {
      const picked = await window.desktopAPI.pickFolder();
      if (picked?.ok && picked.path) {
        wsDraft[draftKey] = picked.path;
        const liveInput = getLiveInput();
        if (liveInput) liveInput.value = picked.path;
      } else if (picked && picked.ok === false && picked.error) {
        showToast(`选择文件夹失败：${picked.error}`, 'error');
      }
    } catch (err) {
      showToast(`选择文件夹失败：${err?.message || '未知错误'}`, 'error');
    } finally {
      pickingFolder = false;
      syncWorkspacePopoverControls();
    }
  }

  async function submitCreateWorkspace() {
    if (workspaceBusy) return;
    const name = (wsRefs?.nameInput?.value ?? wsDraft.name).trim();
    wsDraft.name = wsRefs?.nameInput?.value ?? wsDraft.name;
    if (!name) {
      showToast('请输入项目名称', 'error');
      wsRefs?.nameInput?.focus();
      return;
    }
    const parentDir = (wsRefs?.parentInput?.value ?? wsDraft.parentDir).trim();
    wsDraft.parentDir = wsRefs?.parentInput?.value ?? wsDraft.parentDir;
    workspaceBusy = true;
    syncWorkspacePopoverControls();
    renderWorkspaceList();
    try {
      const res = await api.createWorkspace({
        name,
        parentDir: parentDir || undefined,
        activate: true,
      });
      wsDraft.name = '';
      applyWorkspaceState(res, { notify: true });
      closeWorkspacePopover();
      getSidebar?.()?.setView?.('explorer');
    } catch (err) {
      showToast(`创建项目失败：${err.message}`, 'error');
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
      showToast('请输入或选择文件夹路径', 'error');
      wsRefs?.openInput?.focus();
      return;
    }
    workspaceBusy = true;
    syncWorkspacePopoverControls();
    renderWorkspaceList();
    try {
      const res = await api.openWorkspace({ path: targetPath, activate: true });
      wsDraft.openPath = '';
      applyWorkspaceState(res, { notify: true });
      closeWorkspacePopover();
      getSidebar?.()?.setView?.('explorer');
    } catch (err) {
      showToast(`打开文件夹失败：${err.message}`, 'error');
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
    const title = document.createElement('div');
    title.className = 'model-popover-title';
    title.textContent = '项目空间';
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'model-cfg-toggle-btn';
    refreshBtn.textContent = '刷新';
    refreshBtn.addEventListener('click', async () => {
      try {
        const fresh = await api.listWorkspaces();
        applyWorkspaceState(fresh);
        if (workspacePopoverEl) {
          syncWorkspacePopoverControls();
          renderWorkspaceList();
          positionWorkspacePopover();
        }
      } catch (err) {
        showToast(`刷新项目空间失败：${err.message}`, 'error');
      }
    });
    header.append(title, refreshBtn);
    workspacePopoverEl.appendChild(header);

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

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'workspace-input';
    nameInput.placeholder = '项目名称（例如：my-project）';
    nameInput.value = wsDraft.name;
    nameInput.addEventListener('input', () => { wsDraft.name = nameInput.value; });
    nameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        submitCreateWorkspace();
      }
    });

    const parentRow = document.createElement('div');
    parentRow.className = 'workspace-path-row';
    const parentInput = document.createElement('input');
    parentInput.type = 'text';
    parentInput.className = 'workspace-input';
    parentInput.placeholder = '父目录绝对路径';
    parentInput.value = wsDraft.parentDir || workspaceState?.defaultParentDir || '';
    parentInput.addEventListener('input', () => { wsDraft.parentDir = parentInput.value; });
    parentRow.appendChild(parentInput);

    let browseParentBtn = null;
    if (canPickFolder) {
      browseParentBtn = document.createElement('button');
      browseParentBtn.type = 'button';
      browseParentBtn.className = 'model-cfg-toggle-btn';
      browseParentBtn.textContent = '浏览';
      browseParentBtn.addEventListener('click', () => {
        pickFolderInto('parentDir', () => wsRefs?.parentInput);
      });
      parentRow.appendChild(browseParentBtn);
    }

    const createActions = document.createElement('div');
    createActions.className = 'model-conn-actions';
    const createBtn = document.createElement('button');
    createBtn.type = 'button';
    createBtn.className = 'model-cfg-toggle-btn model-apply-btn is-primary';
    createBtn.textContent = '创建并切换';
    createBtn.addEventListener('click', submitCreateWorkspace);
    createActions.appendChild(createBtn);
    createForm.append(createTitle, nameInput, parentRow, createActions);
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
    openInput.addEventListener('input', () => { wsDraft.openPath = openInput.value; });
    openInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        submitOpenWorkspace();
      }
    });
    openRow.appendChild(openInput);

    let browseOpenBtn = null;
    if (canPickFolder) {
      browseOpenBtn = document.createElement('button');
      browseOpenBtn.type = 'button';
      browseOpenBtn.className = 'model-cfg-toggle-btn';
      browseOpenBtn.textContent = '浏览';
      browseOpenBtn.addEventListener('click', () => {
        pickFolderInto('openPath', () => wsRefs?.openInput);
      });
      openRow.appendChild(browseOpenBtn);
    }

    const openActions = document.createElement('div');
    openActions.className = 'model-conn-actions';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'model-cfg-toggle-btn';
    openBtn.textContent = '打开并切换';
    openBtn.addEventListener('click', submitOpenWorkspace);
    openActions.appendChild(openBtn);
    openForm.append(openTitle, openRow, openActions);
    workspacePopoverEl.appendChild(openForm);

    const note = document.createElement('p');
    note.className = 'workspace-note';
    note.textContent = '切换仅变更文件浏览器、搜索、Git、终端与工具根目录；历史会话、长期记忆、模型配置与 CS2 素材保留在本体工作区。';
    workspacePopoverEl.appendChild(note);

    wsRefs = {
      refreshBtn,
      listEl,
      nameInput,
      parentInput,
      browseParentBtn,
      createBtn,
      openInput,
      browseOpenBtn,
      openBtn,
    };

    syncWorkspacePopoverControls();
    renderWorkspaceList();
  }

  async function openWorkspacePopover(anchorEl = workspacePathBtn) {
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
      return;
    }
    workspacePopoverEl = document.createElement('div');
    workspacePopoverEl.className = 'workspace-popover';
    workspacePopoverEl.setAttribute('role', 'dialog');
    workspacePopoverEl.setAttribute('aria-label', '项目空间管理');
    mountWorkspacePopoverDOM();
    document.body.appendChild(workspacePopoverEl);
    positionWorkspacePopover();
    setWorkspaceAnchorExpanded(workspaceAnchorEl, true);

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
      showToast(`读取项目空间失败：${err.message}`, 'error');
    }
  }

  workspacePathBtn?.setAttribute('aria-haspopup', 'dialog');
  workspacePathBtn?.setAttribute('aria-expanded', 'false');
  workspacePathBtn?.addEventListener('click', () => {
    if (workspacePopoverEl) closeWorkspacePopover();
    else openWorkspacePopover(workspacePathBtn);
  });

  newProjectBtn?.setAttribute('aria-haspopup', 'dialog');
  newProjectBtn?.setAttribute('aria-expanded', 'false');
  newProjectBtn?.addEventListener('click', () => {
    if (workspacePopoverEl && workspaceAnchorEl === newProjectBtn) closeWorkspacePopover();
    else openWorkspacePopover(newProjectBtn);
  });

  return {
    open: openWorkspacePopover,
    close: closeWorkspacePopover,
    isOpen: () => Boolean(workspacePopoverEl),
    applyState: applyWorkspaceState,
    getState: () => workspaceState,
    setState: (next) => { workspaceState = next; },
    seedDefaultParentDir: (dir) => {
      if (!wsDraft.parentDir && dir) wsDraft.parentDir = dir;
    },
  };
}
