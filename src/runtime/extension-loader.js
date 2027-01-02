// Layer 3: Dynamic extension discovery and enable/disable manager for `extensions/*.js`.
// Zero external dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const META_EXTENSIONS_ENABLED_KEY = 'enabled_extensions_v1';
const SAFE_EXT_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

/**
 * Scan candidate `extensions/` directories for loadable `.js` extension files.
 * Excludes dotfiles, READMEs, and `safety-guard.js` (which is always built-in).
 *
 * @param {{ appRoot?: string, workspaceRoot?: string }} [options]
 * @returns {Array<{ id: string, name: string, filePath: string, source: 'builtin' | 'workspace', description: string }>}
 */
export function discoverExtensions({ appRoot = process.cwd(), workspaceRoot = '' } = {}) {
  const dirs = [];
  if (appRoot) dirs.push({ dir: path.resolve(appRoot, 'extensions'), source: /** @type {'builtin'} */ ('builtin') });
  if (workspaceRoot && path.resolve(workspaceRoot) !== path.resolve(appRoot || '')) {
    dirs.push({ dir: path.resolve(workspaceRoot, 'extensions'), source: /** @type {'workspace'} */ ('workspace') });
  }

  /** @type {Map<string, { id: string, name: string, filePath: string, source: 'builtin' | 'workspace', description: string }>} */
  const found = new Map();

  for (const { dir, source } of dirs) {
    if (!fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.js') || ent.name.startsWith('.')) continue;
      const id = ent.name.slice(0, -3);
      if (!SAFE_EXT_ID_RE.test(id)) continue;
      if (id === 'safety-guard') continue; // Built-in safety-guard is always enforced by PermissionManager
      // Prevent untrusted workspace extensions from shadowing built-in extension IDs.
      if (source === 'workspace' && found.has(id)) continue;
      const filePath = path.join(dir, ent.name);
      let description = '';
      try {
        const head = fs.readFileSync(filePath, 'utf8').slice(0, 600);
        const commentMatch = head.match(/\/\*\*([\s\S]*?)\*\//) || head.match(/^\/\/\s*(.+)$/m);
        if (commentMatch) {
          description = commentMatch[1]
            .replace(/^\s*\*\s?/gm, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 180);
        }
      } catch {
        // Ignore read preview errors
      }
      found.set(id, {
        id,
        name: id,
        filePath,
        source,
        description: description || `Extension module (${ent.name})`
      });
    }
  }

  return Array.from(found.values()).sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Resolve an extension module's factory function from its ESM exports.
 * Supports `default` function, `create*Extension` named export, or `register` export.
 *
 * @param {Record<string, any>} mod
 * @param {Record<string, any>} [factoryOpts]
 * @returns {((api: any) => void) | null}
 */
function resolveExtensionFunction(mod, factoryOpts = {}) {
  if (!mod || typeof mod !== 'object') return null;
  if (typeof mod.default === 'function') {
    const res = mod.default.length <= 1 ? mod.default : null;
    if (res) {
      // Distinguish direct extension `(api) => void` vs factory `create*(opts) => (api) => void`
      if (mod.default.name && /^create[A-Z]/.test(mod.default.name)) {
        const built = mod.default(factoryOpts);
        return typeof built === 'function' ? built : null;
      }
      return mod.default;
    }
  }
  for (const [key, val] of Object.entries(mod)) {
    if (typeof val !== 'function') continue;
    if (/^create[A-Z].*Extension$/.test(key)) {
      const built = val(factoryOpts);
      if (typeof built === 'function') return built;
    }
  }
  if (typeof mod.register === 'function') return mod.register;
  return null;
}

/**
 * Create a persistent extension manager supporting discovery, enable/disable toggle,
 * and dynamic loading into `ExtensionHost`.
 *
 * @param {{
 *   appRoot?: string,
 *   getWorkspaceRoot?: () => string,
 *   readMetaJson?: (key: string, fallback: any) => any,
 *   writeMetaJson?: (key: string, value: any) => void
 * }} [options]
 */
export function createExtensionManager({
  appRoot = process.cwd(),
  getWorkspaceRoot = () => appRoot,
  readMetaJson,
  writeMetaJson
} = {}) {
  /** @type {Set<string>} */
  const enabledIds = new Set();
  /** @type {Map<string, string>} */
  const loadErrors = new Map();

  const loadPersisted = () => {
    if (typeof readMetaJson !== 'function') return;
    const saved = readMetaJson(META_EXTENSIONS_ENABLED_KEY, []);
    if (Array.isArray(saved)) {
      enabledIds.clear();
      for (const id of saved) {
        if (typeof id === 'string' && SAFE_EXT_ID_RE.test(id.trim())) {
          enabledIds.add(id.trim());
        }
      }
    }
  };

  const persist = () => {
    if (typeof writeMetaJson === 'function') {
      writeMetaJson(META_EXTENSIONS_ENABLED_KEY, Array.from(enabledIds).sort());
    }
  };

  loadPersisted();

  /**
   * List all discovered extensions with current enabled state and any last load error.
   */
  function listExtensions() {
    const discovered = discoverExtensions({
      appRoot,
      workspaceRoot: typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : appRoot
    });
    return discovered.map((ext) => ({
      ...ext,
      enabled: enabledIds.has(ext.id),
      error: loadErrors.get(ext.id) || null
    }));
  }

  /**
   * Enable or disable an extension by ID and persist the state.
   * @param {string} id
   * @param {boolean} enabled
   */
  function setExtensionEnabled(id, enabled) {
    const cleanId = String(id ?? '').trim();
    if (!SAFE_EXT_ID_RE.test(cleanId)) {
      const err = new Error(`Invalid extension id: ${id}`);
      err.statusCode = 400;
      throw err;
    }
    const discovered = discoverExtensions({
      appRoot,
      workspaceRoot: typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : appRoot
    });
    const found = discovered.find((e) => e.id === cleanId);
    if (!found) {
      const err = new Error(`Extension not found: ${cleanId}`);
      err.statusCode = 404;
      throw err;
    }
    if (enabled) enabledIds.add(cleanId);
    else enabledIds.delete(cleanId);
    loadErrors.delete(cleanId);
    persist();
    return {
      ok: true,
      extension: { ...found, enabled: enabledIds.has(cleanId), error: null },
      extensions: listExtensions()
    };
  }

  /**
   * Dynamically import all currently enabled extensions and return executable `(api) => void` hooks.
   * @param {Record<string, any>} [factoryOpts]
   * @returns {Promise<Array<(api: any) => void>>}
   */
  async function loadEnabledExtensionFns(factoryOpts = {}) {
    loadErrors.clear();
    const discovered = discoverExtensions({
      appRoot,
      workspaceRoot: typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : appRoot
    });
    /** @type {Array<(api: any) => void>} */
    const fns = [];
    for (const ext of discovered) {
      if (!enabledIds.has(ext.id)) continue;
      try {
        let cacheTag = '';
        try {
          cacheTag = `?mtime=${Math.floor(fs.statSync(ext.filePath).mtimeMs)}`;
        } catch {
          cacheTag = '';
        }
        const mod = await import(`${pathToFileURL(ext.filePath).href}${cacheTag}`);
        const fn = resolveExtensionFunction(mod, {
          cwd: typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : appRoot,
          ...factoryOpts
        });
        if (!fn) {
          loadErrors.set(ext.id, 'No compatible extension export found');
          continue;
        }
        fns.push(fn);
      } catch (err) {
        loadErrors.set(ext.id, err instanceof Error ? err.message : String(err));
      }
    }
    return fns;
  }

  return {
    listExtensions,
    setExtensionEnabled,
    loadEnabledExtensionFns,
    reloadPersisted: loadPersisted
  };
}
