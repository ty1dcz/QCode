import { createHash, randomUUID } from 'node:crypto';
import {
  access,
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises';
import path from 'node:path';
import { SessionTree } from './session-tree.js';
import { SqliteSessionStore } from './sqlite-store.js';

export { SqliteSessionStore };

/**
 * Sanitize a sessionId into a safe single filename component (no path traversal).
 * Adds a short hash suffix when characters are rewritten to avoid collisions.
 * @param {string} sessionId
 * @returns {string}
 */
export function sanitizeSessionId(sessionId) {
  const raw = String(sessionId ?? '').trim();
  if (!raw) return 'default';

  const cleaned = raw
    .replace(/\.\.+/g, '_')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');

  const base = (cleaned || 'session').slice(0, 80);
  if (base === raw && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) {
    return base;
  }

  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return `${base}_${hash}`;
}

/**
 * Append-only JSONL session store backed by `<sessionDir>/<safeId>.jsonl`.
 */
export class JsonlSessionStore {
  /**
   * @param {Object} [options]
   * @param {string} [options.sessionDir]
   * @param {string} [options.cwd]
   */
  constructor({ sessionDir = '.agent-sessions', cwd = process.cwd() } = {}) {
    this.sessionDir = path.resolve(sessionDir);
    this.cwd = cwd;
  }

  /**
   * Resolve the safe JSONL file path for a given sessionId, asserting containment.
   * @param {string} sessionId
   * @returns {string}
   */
  _filePath(sessionId) {
    const safeName = `${sanitizeSessionId(sessionId)}.jsonl`;
    const resolved = path.resolve(this.sessionDir, safeName);
    const relative = path.relative(this.sessionDir, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`Invalid session path for id: ${sessionId}`);
    }
    return resolved;
  }

  async _ensureDir() {
    await mkdir(this.sessionDir, { recursive: true });
  }

  async init() {
    // Directory is created lazily on first write.
  }

  /**
   * @param {string} sessionId
   * @returns {Promise<boolean>}
   */
  async exists(sessionId) {
    try {
      await access(this._filePath(sessionId));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @param {string} sessionId
   * @returns {Promise<SessionTree>}
   */
  async load(sessionId) {
    const filePath = this._filePath(sessionId);
    try {
      const text = await readFile(filePath, 'utf8');
      return SessionTree.fromJsonl(text, sessionId, this.cwd);
    } catch (error) {
      if (error.code === 'ENOENT') {
        return SessionTree.create(sessionId, this.cwd);
      }
      throw error;
    }
  }

  /**
   * Write the entire tree atomically via temp file + rename.
   * @param {SessionTree} tree
   * @returns {Promise<void>}
   */
  async saveTree(tree) {
    await this._ensureDir();
    const filePath = this._filePath(tree.getHeader().id);
    const tmpPath = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(tmpPath, tree.toJsonl(), 'utf8');
      await rename(tmpPath, filePath);
    } catch (error) {
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
  }

  /**
   * Append a single entry to the session's JSONL file. Writes header first if file is new.
   * @param {string} sessionId
   * @param {Object} entry
   * @param {{ header?: Object }} [meta]
   * @returns {Promise<void>}
   */
  async appendEntry(sessionId, entry, meta = {}) {
    await this._ensureDir();
    const filePath = this._filePath(sessionId);
    const fileExists = await this.exists(sessionId);
    if (!fileExists) {
      const header = meta.header || {
        type: 'session',
        version: 3,
        id: sessionId,
        createdAt: new Date().toISOString(),
        cwd: this.cwd,
        mode: 'project',
        workspaceId: null
      };
      await writeFile(filePath, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`, 'utf8');
      return;
    }
    await appendFile(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  }

  /**
   * Update a session's title and title source in its JSONL header.
   * @param {string} sessionId
   * @param {string} title
   * @param {{ source?: 'auto' | 'llm' | 'manual', onlyIfAuto?: boolean }} [options]
   * @returns {Promise<{ updated: boolean, sessionId: string, title?: string, titleSource?: 'auto' | 'llm' | 'manual', reason?: 'not_found' | 'locked' }>}
   */
  async updateTitle(sessionId, title, { source = 'manual', onlyIfAuto = false } = {}) {
    const id = String(sessionId);
    if (!(await this.exists(id))) {
      return { updated: false, sessionId: id, reason: 'not_found' };
    }
    const tree = await this.load(id);
    if (onlyIfAuto && tree.getTitleSource() !== 'auto') {
      return {
        updated: false,
        sessionId: id,
        title: tree.getTitle(),
        titleSource: tree.getTitleSource(),
        reason: 'locked'
      };
    }
    const cleanTitle = tree.setTitle(title, source);
    await this.saveTree(tree);
    return {
      updated: true,
      sessionId: id,
      title: cleanTitle,
      titleSource: tree.getTitleSource()
    };
  }

  /**
   * @param {number} [limit]
   * @param {{ mode?: 'all' | 'chat' | 'project', workspaceId?: string }} [filter]
   * @returns {Promise<Array<{ sessionId: string, title: string, titleSource: 'auto' | 'llm' | 'manual', updatedAt: string, leafId: string | null, entryCount: number, mode: 'chat' | 'project', workspaceId: string | null, cwd: string }>>}
   */
  async listSessions(limit = 50, filter = {}) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
    const opts = filter && typeof filter === 'object' ? filter : {};
    const rawMode = typeof opts.mode === 'string' ? opts.mode.trim().toLowerCase() : '';
    const filterMode = rawMode === 'chat' || rawMode === 'project' ? rawMode : null;
    const filterWorkspaceId = typeof opts.workspaceId === 'string' && opts.workspaceId.trim()
      ? opts.workspaceId.trim()
      : null;

    let fileNames;
    try {
      fileNames = await readdir(this.sessionDir);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }

    const sessions = [];
    for (const fileName of fileNames) {
      if (!fileName.endsWith('.jsonl')) continue;
      const fullPath = path.join(this.sessionDir, fileName);
      try {
        const [info, text] = await Promise.all([stat(fullPath), readFile(fullPath, 'utf8')]);
        const fallbackId = fileName.slice(0, -'.jsonl'.length);
        const tree = SessionTree.fromJsonl(text, fallbackId, this.cwd);
        const header = tree.getHeader();
        const mode = header.mode === 'chat' ? 'chat' : 'project';
        const workspaceId = mode === 'chat' ? null : (header.workspaceId ?? null);
        const meta = tree.getMeta();
        if (filterMode && mode !== filterMode) continue;
        if (filterWorkspaceId && workspaceId !== filterWorkspaceId) continue;
        const archivedFilter = typeof opts.archived === 'string'
          ? opts.archived.trim().toLowerCase()
          : (opts.includeArchived ? 'all' : 'exclude');
        if (archivedFilter === 'only' || archivedFilter === 'true') {
          if (!meta.archived) continue;
        } else if (archivedFilter !== 'all' && meta.archived) {
          continue;
        }
        sessions.push({
          sessionId: header.id,
          title: tree.getTitle(),
          titleSource: tree.getTitleSource(),
          updatedAt: info.mtime.toISOString(),
          leafId: tree.getLeafId(),
          entryCount: tree.entries.length,
          mode,
          workspaceId,
          cwd: mode === 'chat' ? '' : (header.cwd || ''),
          pinned: meta.pinned,
          archived: meta.archived,
          tags: meta.tags
        });
      } catch {
        // Skip unreadable or corrupted files during listing.
      }
    }

    sessions.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0;
    });
    return sessions.slice(0, safeLimit);
  }

  /**
   * Update session header metadata (`pinned`, `archived`, `tags`).
   * @param {string} sessionId
   * @param {{ pinned?: boolean, archived?: boolean, tags?: string[] }} patch
   */
  async updateSessionMeta(sessionId, patch = {}) {
    const id = String(sessionId);
    if (!(await this.exists(id))) {
      return { updated: false, sessionId: id, reason: 'not_found' };
    }
    const tree = await this.load(id);
    const meta = tree.setMeta(patch);
    await this.saveTree(tree);
    return { updated: true, sessionId: id, ...meta };
  }

  /**
   * Permanently delete a session JSONL file.
   * @param {string} sessionId
   * @returns {Promise<{ deleted: boolean, sessionId: string }>}
   */
  async deleteSession(sessionId) {
    const id = String(sessionId);
    try {
      await unlink(this._filePath(id));
      return { deleted: true, sessionId: id };
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { deleted: false, sessionId: id };
      }
      throw error;
    }
  }

  /**
   * @param {string} sessionId
   * @returns {Promise<void>}
   */
  async clearSession(sessionId) {
    await this.deleteSession(sessionId);
  }

  async close() {
    // Nothing to release.
  }
}

/**
 * Create a SessionStore instance (`sqlite` by default, or `jsonl`).
 * @param {Object} [options]
 * @param {'sqlite' | 'jsonl'} [options.mode]
 * @param {'sqlite' | 'jsonl'} [options.sessionStore]
 * @param {string} [options.sessionDir]
 * @param {string} [options.dbPath]
 * @param {{ db: import('node:sqlite').DatabaseSync, dbPath: string, close: () => void }} [options.db]
 * @param {string} [options.cwd]
 * @param {string} [options.workspaceRoot]
 * @returns {SqliteSessionStore | JsonlSessionStore}
 */
export function createSessionStore({
  mode,
  sessionStore,
  sessionDir = '.agent-sessions',
  dbPath,
  db,
  cwd = process.cwd(),
  workspaceRoot
} = {}) {
  const resolvedMode = String(mode ?? sessionStore ?? 'sqlite').trim().toLowerCase();
  if (resolvedMode === 'jsonl') {
    return new JsonlSessionStore({ sessionDir, cwd });
  }
  return new SqliteSessionStore({ db, dbPath, sessionDir, cwd, workspaceRoot });
}
