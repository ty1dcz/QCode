// Layer 3 helper: filesystem path checks, workspace validation, metadata loading, and directory setup.
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';

export const APP_ROOT_WORKSPACE_ID = 'app_root';
export const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
export const META_WORKSPACES_KEY = 'workspaces';
export const META_ACTIVE_WORKSPACE_KEY = 'active_workspace_id';
const WORKSPACE_FALLBACK_FILENAME = 'workspaces.json';

export function isExistingDirectory(targetPath) {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

export function normalizeFsPath(targetPath) {
  let resolved = path.resolve(String(targetPath || ''));
  if (process.platform === 'win32') {
    if (/^\\\\\?\\[a-zA-Z]:$/.test(resolved)) {
      resolved = `${resolved}\\`;
    } else if (/^\\\\\?\\[a-zA-Z]:[\\/]/.test(resolved)) {
      resolved = resolved.slice(4);
    }
    if (/^[a-zA-Z]:$/.test(resolved)) {
      resolved = `${resolved}\\`;
    }
    return resolved.toLowerCase();
  }
  return resolved;
}

export function sameFsPath(a, b) {
  return normalizeFsPath(a) === normalizeFsPath(b);
}

export function assertAbsoluteLocalPath(rawInput, invalidMsg, relativeMsg) {
  const input = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!input || /[\x00-\x1f\x7f]/.test(input)) {
    const err = new Error(invalidMsg);
    err.statusCode = 400;
    err.code = 'INVALID_WORKSPACE_PATH';
    throw err;
  }

  if (process.platform === 'win32') {
    if (/^\\\\\?\\UNC[\\/]/i.test(input) || /^\/\/\?\/UNC[\\/]/i.test(input)) {
      const err = new Error('不支持网络共享 (UNC) 路径');
      err.statusCode = 400;
      err.code = 'INVALID_WORKSPACE_PATH';
      throw err;
    }
    const isExtendedLocalDrive = /^\\\\\?\\[a-zA-Z]:[\\/]/.test(input);
    if (!isExtendedLocalDrive && /^(\\\\|\/\/)/.test(input)) {
      const err = new Error('不支持网络共享 (UNC) 或设备路径');
      err.statusCode = 400;
      err.code = 'INVALID_WORKSPACE_PATH';
      throw err;
    }
    if (!isExtendedLocalDrive && !/^[a-zA-Z]:[\\/]/.test(input)) {
      const err = new Error(relativeMsg);
      err.statusCode = 400;
      err.code = 'INVALID_WORKSPACE_PATH';
      throw err;
    }
  } else if (!path.isAbsolute(input)) {
    const err = new Error(relativeMsg);
    err.statusCode = 400;
    err.code = 'INVALID_WORKSPACE_PATH';
    throw err;
  }

  let resolved = path.resolve(input);
  if (process.platform === 'win32' && /^\\\\\?\\[a-zA-Z]:$/.test(resolved)) {
    resolved = `${resolved}\\`;
  }
  return resolved;
}

export function sanitizeWorkspaceDisplayName(raw, fallbackPath) {
  const cleaned = typeof raw === 'string'
    ? raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
    : '';
  if (cleaned) return cleaned.slice(0, 80);
  const fallback = String(path.basename(fallbackPath) || fallbackPath || '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim();
  return (fallback || 'workspace').slice(0, 80);
}

export function validateWorkspaceAlias(raw) {
  const cleaned = typeof raw === 'string'
    ? raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
    : '';
  if (!cleaned || cleaned.length > 80) {
    const err = new Error('项目名称不能为空，且长度不能超过 80 个字符');
    err.statusCode = 400;
    err.code = 'INVALID_WORKSPACE_NAME';
    throw err;
  }
  return cleaned;
}

function isSameOrInsideFsPath(candidatePath, baseDir) {
  const normCandidate = normalizeFsPath(candidatePath);
  const normBase = normalizeFsPath(baseDir);
  if (!normCandidate || !normBase) return false;
  if (normCandidate === normBase) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const prefix = normBase.endsWith(sep) ? normBase : `${normBase}${sep}`;
  return normCandidate.startsWith(prefix);
}

/**
 * Resolve which registered workspace owns `targetPath` (picking the most specific/deepest path match
 * so subdirectories under `<appRoot>/workspaces/<proj>` match `<proj>` rather than `app_root`).
 * @param {string} targetPath
 * @param {{ appRoot: string, workspaces: Array<{ id: string, name: string, path: string }>, activeWorkspaceId: string, activeWorkspaceRoot?: string }} ctx
 */
export function matchWorkspaceForPath(targetPath, { appRoot, workspaces = [], activeWorkspaceId, activeWorkspaceRoot = '' } = {}) {
  const raw = typeof targetPath === 'string' ? targetPath.trim() : '';
  if (!raw) {
    return { workspaceId: null, workspaceName: '', inActiveWorkspace: false };
  }

  /** @type {Array<{ id: string, name: string, path: string, normLen: number }>} */
  const candidates = [];
  for (const ws of workspaces) {
    if (!ws?.id || !ws?.path) continue;
    if (isSameOrInsideFsPath(raw, ws.path)) {
      candidates.push({
        id: ws.id,
        name: ws.name || path.basename(ws.path) || ws.path,
        path: ws.path,
        normLen: normalizeFsPath(ws.path).length,
      });
    }
  }
  if (appRoot && isSameOrInsideFsPath(raw, appRoot)) {
    candidates.push({
      id: APP_ROOT_WORKSPACE_ID,
      name: 'Q 工作区 (本体)',
      path: appRoot,
      normLen: normalizeFsPath(appRoot).length,
    });
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.normLen - a.normLen);
    const best = candidates[0];
    return {
      workspaceId: best.id,
      workspaceName: best.name,
      inActiveWorkspace: best.id === activeWorkspaceId,
    };
  }

  const inActive = Boolean(activeWorkspaceRoot && isSameOrInsideFsPath(raw, activeWorkspaceRoot));
  return {
    workspaceId: null,
    workspaceName: path.basename(raw) || raw,
    inActiveWorkspace: inActive,
  };
}

export function validateWorkspaceName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name || name.length > 80) {
    const err = new Error('项目名称不能为空，且长度不能超过 80 个字符');
    err.statusCode = 400;
    err.code = 'INVALID_WORKSPACE_NAME';
    throw err;
  }
  if (
    name === '.' ||
    name === '..' ||
    /[\x00-\x1f\x7f<>:"/\\|?*]/.test(name) ||
    /[. ]$/.test(name) ||
    WINDOWS_RESERVED_NAME_RE.test(name)
  ) {
    const err = new Error('项目名称包含非法字符或为系统保留名');
    err.statusCode = 400;
    err.code = 'INVALID_WORKSPACE_NAME';
    throw err;
  }
  return name;
}

export function resolveWorkspaceDisplayName(workspaces, mode, workspaceId, cwd = '') {
  if (mode === 'chat') return '聊天';
  if (workspaceId === APP_ROOT_WORKSPACE_ID) return 'Q 工作区 (本体)';
  if (workspaceId) {
    const found = workspaces.find((ws) => ws.id === workspaceId);
    if (found?.name) return found.name;
  }
  if (cwd) {
    return path.basename(cwd) || cwd;
  }
  return '项目空间';
}

export function validateProjectWorkspaceId(workspaces, rawWorkspaceId) {
  if (typeof rawWorkspaceId !== 'string') {
    const err = new Error('Invalid workspaceId. Must be a string.');
    err.statusCode = 400;
    err.code = 'INVALID_WORKSPACE_ID';
    throw err;
  }
  const trimmed = rawWorkspaceId.trim();
  if (!trimmed) {
    const err = new Error('Invalid workspaceId.');
    err.statusCode = 400;
    err.code = 'INVALID_WORKSPACE_ID';
    throw err;
  }
  if (trimmed === APP_ROOT_WORKSPACE_ID || workspaces.some((ws) => ws.id === trimmed)) {
    return trimmed;
  }
  const err = new Error(`Unknown workspaceId: ${trimmed}`);
  err.statusCode = 400;
  err.code = 'UNKNOWN_WORKSPACE_ID';
  throw err;
}

export function loadWorkspaceStateFromMeta({
  savedWorkspaces,
  savedActiveId,
  appRoot,
  currentActiveId,
  currentWorkspaceRoot
}) {
  const workspaces = Array.isArray(savedWorkspaces)
    ? savedWorkspaces
        .filter((ws) => ws && typeof ws.id === 'string' && typeof ws.path === 'string' && ws.path.trim())
        .filter((ws) => ws.id !== APP_ROOT_WORKSPACE_ID && !sameFsPath(ws.path, appRoot))
        .map((ws) => ({
          id: ws.id,
          name: String(ws.name || path.basename(ws.path) || ws.path).trim().slice(0, 80),
          path: path.resolve(ws.path),
          createdAt: ws.createdAt || new Date().toISOString(),
          lastUsedAt: ws.lastUsedAt || new Date().toISOString(),
        }))
    : [];

  if (typeof savedActiveId === 'string' && savedActiveId && savedActiveId !== APP_ROOT_WORKSPACE_ID) {
    const target = workspaces.find((ws) => ws.id === savedActiveId);
    if (target && isExistingDirectory(target.path)) {
      return {
        workspaces,
        activeWorkspaceId: target.id,
        workspaceRoot: target.path
      };
    }
    if (currentActiveId !== APP_ROOT_WORKSPACE_ID) {
      return {
        workspaces,
        activeWorkspaceId: APP_ROOT_WORKSPACE_ID,
        workspaceRoot: appRoot
      };
    }
    return {
      workspaces,
      activeWorkspaceId: APP_ROOT_WORKSPACE_ID,
      workspaceRoot: currentWorkspaceRoot
    };
  }
  if (currentActiveId !== APP_ROOT_WORKSPACE_ID) {
    return {
      workspaces,
      activeWorkspaceId: APP_ROOT_WORKSPACE_ID,
      workspaceRoot: appRoot
    };
  }
  return {
    workspaces,
    activeWorkspaceId: APP_ROOT_WORKSPACE_ID,
    workspaceRoot: currentWorkspaceRoot
  };
}

export function formatWorkspacesState({
  appRoot,
  workspaceRoot,
  defaultParentDir,
  activeWorkspaceId,
  activeWorkspaceName,
  workspaces,
  outputDir,
  outputDirLabel
}) {
  return {
    appRoot,
    workspaceRoot,
    defaultParentDir,
    activeWorkspaceId,
    activeWorkspaceName,
    outputDir,
    defaultOutputDir: outputDirLabel,
    workspaces: [
      {
        id: APP_ROOT_WORKSPACE_ID,
        name: 'Q 工作区 (本体)',
        path: appRoot,
        isDefault: true,
        exists: true,
        active: activeWorkspaceId === APP_ROOT_WORKSPACE_ID,
      },
      ...workspaces.map((ws) => ({
        ...ws,
        isDefault: false,
        exists: isExistingDirectory(ws.path),
        active: activeWorkspaceId === ws.id,
      })),
    ],
  };
}

/**
 * Validate parent/name and create a new empty workspace directory safely (never overwriting existing files/dirs).
 */
export function prepareNewWorkspaceDirectory({ validName, hasExplicitParent, resolvedParent, defaultWorkspacesParent }) {
  const targetPath = path.resolve(resolvedParent, validName);
  if (!hasExplicitParent || sameFsPath(resolvedParent, defaultWorkspacesParent)) {
    mkdirSync(defaultWorkspacesParent, { recursive: true });
  } else {
    let parentStat;
    try {
      parentStat = statSync(resolvedParent);
    } catch (statErr) {
      if (statErr?.code === 'ENOENT' || statErr?.code === 'ENOTDIR') {
        const err = new Error('指定的父目录不存在或不是目录');
        err.statusCode = 400;
        err.code = 'INVALID_WORKSPACE_PATH';
        throw err;
      }
      throw statErr;
    }
    if (!parentStat.isDirectory()) {
      const err = new Error('指定的父目录不存在或不是目录');
      err.statusCode = 400;
      err.code = 'INVALID_WORKSPACE_PATH';
      throw err;
    }
  }

  try {
    const existingStat = lstatSync(targetPath);
    const err = new Error(
      existingStat.isDirectory()
        ? '同名目录已存在，请换个名称或使用「打开已有文件夹」'
        : '目标路径已存在同名文件或链接'
    );
    err.statusCode = 409;
    err.code = 'WORKSPACE_ALREADY_EXISTS';
    throw err;
  } catch (statErr) {
    if (statErr?.statusCode === 409) throw statErr;
    if (statErr?.code !== 'ENOENT') throw statErr;
  }

  try {
    mkdirSync(targetPath, { recursive: false });
  } catch (mkErr) {
    if (mkErr?.code === 'EEXIST') {
      const err = new Error('同名目录或文件已存在，请换个名称或使用「打开已有文件夹」');
      err.statusCode = 409;
      err.code = 'WORKSPACE_ALREADY_EXISTS';
      throw err;
    }
    throw mkErr;
  }

  const now = new Date().toISOString();
  return {
    id: `ws_${randomUUID().slice(0, 8)}`,
    name: validName,
    path: targetPath,
    createdAt: now,
    lastUsedAt: now,
  };
}

/**
 * Validate an existing directory path and build/update the corresponding workspace metadata record.
 */
export function prepareOpenWorkspaceTarget({ rawPath, name, appRoot, workspaces }) {
  const targetPath = assertAbsoluteLocalPath(
    typeof rawPath === 'string' ? rawPath.trim() : '',
    '请填写有效的文件夹路径',
    '文件夹路径必须是绝对路径'
  );
  if (!isExistingDirectory(targetPath)) {
    const err = new Error('指定的文件夹不存在或不是目录');
    err.statusCode = 400;
    err.code = 'WORKSPACE_NOT_FOUND';
    throw err;
  }

  if (sameFsPath(targetPath, appRoot)) {
    return { isAppRoot: true, targetPath, record: null };
  }

  const now = new Date().toISOString();
  const existing = workspaces.find((ws) => sameFsPath(ws.path, targetPath));
  const cleanedCustomName = typeof name === 'string'
    ? name.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
    : '';
  const displayName = sanitizeWorkspaceDisplayName(name, targetPath);

  const record = existing
    ? {
        ...existing,
        lastUsedAt: now,
        ...(cleanedCustomName ? { name: displayName } : {}),
      }
    : {
        id: `ws_${randomUUID().slice(0, 8)}`,
        name: displayName,
        path: targetPath,
        createdAt: now,
        lastUsedAt: now,
      };

  return { isAppRoot: false, targetPath, record };
}

/**
 * Best-effort cleanup of a freshly created empty workspace directory when a subsequent
 * workspace activation / context rebuild step fails before metadata is committed.
 * Uses `rmdirSync` (non-recursive) so it can NEVER remove pre-existing user files.
 * @param {string} targetPath
 */
export function cleanupEmptyWorkspaceDir(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return;
  try {
    rmdirSync(targetPath);
  } catch {
    // Ignore cleanup errors (e.g. non-empty or already removed).
  }
}

function resolveWorkspaceFallbackPath(appRoot) {
  return path.join(path.resolve(String(appRoot || process.cwd())), '.agent-data', WORKSPACE_FALLBACK_FILENAME);
}

/**
 * Read persisted workspace metadata from the JSON fallback file (used when SQLite is disabled,
 * e.g. `SESSION_STORE=jsonl`).
 * @param {string} appRoot
 * @returns {{ workspaces: any[], activeWorkspaceId: string } | null}
 */
export function readWorkspaceFallbackFile(appRoot) {
  try {
    const filePath = resolveWorkspaceFallbackPath(appRoot);
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces : [],
      activeWorkspaceId: typeof parsed.activeWorkspaceId === 'string'
        ? parsed.activeWorkspaceId
        : APP_ROOT_WORKSPACE_ID
    };
  } catch {
    return null;
  }
}

/**
 * Persist workspace metadata atomically to the JSON fallback file when SQLite is unavailable.
 * @param {string} appRoot
 * @param {{ workspaces: any[], activeWorkspaceId: string }} payload
 */
export function writeWorkspaceFallbackFile(appRoot, { workspaces, activeWorkspaceId }) {
  try {
    const filePath = resolveWorkspaceFallbackPath(appRoot);
    const dir = path.dirname(filePath);
    mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(
      dir,
      `.${WORKSPACE_FALLBACK_FILENAME}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    );
    const body = JSON.stringify({
      workspaces: Array.isArray(workspaces) ? workspaces : [],
      activeWorkspaceId: typeof activeWorkspaceId === 'string'
        ? activeWorkspaceId
        : APP_ROOT_WORKSPACE_ID,
      updatedAt: new Date().toISOString()
    }, null, 2);
    try {
      writeFileSync(tmpPath, body, 'utf8');
      renameSync(tmpPath, filePath);
    } catch (writeErr) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // Ignore temp file cleanup failure.
      }
      throw writeErr;
    }
  } catch (err) {
    console.warn(`[runtime] Failed to persist workspace fallback file: ${err?.message || err}`);
  }
}
