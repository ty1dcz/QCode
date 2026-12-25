import { ExtensionHost, ToolRegistry } from '../runtime/extensions.js';
import { createCoreTools } from './core.js';
import { createViewImageTool } from './view-image.js';
import { createFilesPack } from './pack-files.js';
import { createWebPack } from './pack-web.js';
import { createDataPack } from './pack-data.js';
import { createCsDemoPack } from './pack-cs-demo.js';
import { createCodingPack } from './pack-coding.js';
import { createIntelPack } from './pack-intel.js';
import { createCdpPack } from './pack-cdp.js';

export const AVAILABLE_PACKS = ['files', 'web', 'data', 'cs-demo', 'coding', 'intel', 'cdp'];

/**
 * Resolve `enabledPacks` option ('all', array, or comma-separated string) into a deduplicated list.
 * @param {string | string[] | undefined | null} enabledPacks
 * @returns {string[]}
 */
function resolveEnabledPacks(enabledPacks) {
  if (enabledPacks === undefined || enabledPacks === null || enabledPacks === 'all' || enabledPacks === '*') {
    return [...AVAILABLE_PACKS];
  }

  const rawList = Array.isArray(enabledPacks)
    ? enabledPacks
    : String(enabledPacks).split(',');

  const normalized = rawList
    .map((item) => String(item).trim().toLowerCase())
    .filter(Boolean);

  if (normalized.includes('all') || normalized.includes('*')) {
    return [...AVAILABLE_PACKS];
  }

  const valid = new Set(AVAILABLE_PACKS);
  const resolved = [];
  for (const pack of normalized) {
    if (valid.has(pack) && !resolved.includes(pack)) {
      resolved.push(pack);
    }
  }
  return resolved;
}

/**
 * Build the ToolRegistry and ExtensionHost with the 4 core tools always registered,
 * optional modular tool packs, and any user/runtime extensions.
 *
 * @param {Object} [options]
 * @param {string} [options.workspaceRoot]
 * @param {string} [options.csDemoRoot]
 * @param {string | string[]} [options.enabledPacks]
 * @param {string} [options.gitPath]
 * @param {string} [options.chromePath]
 * @param {() => Record<string, any>} [options.getSearchConfig]
 * @param {boolean} [options.includeLegacyAliases]
 * @param {any} [options.processManager]
 * @param {any} [options.cdpManager]
 * @param {string} [options.uploadsRoot]
 * @param {Array<(api: any) => void>} [options.extensions]
 */
export function createTools({
  workspaceRoot = process.cwd(),
  csDemoRoot,
  enabledPacks = 'all',
  gitPath,
  chromePath,
  getSearchConfig,
  includeLegacyAliases = true,
  processManager,
  cdpManager,
  uploadsRoot,
  extensions = []
} = {}) {
  const registry = new ToolRegistry();
  const host = new ExtensionHost({ registry, cwd: workspaceRoot });
  const resolvedPacks = resolveEnabledPacks(enabledPacks);

  // Core 4 tools are always registered.
  const coreTools = createCoreTools({ workspaceRoot });
  for (const tool of coreTools) {
    registry.register(tool);
  }
  const coreRead = registry.get('read');
  const coreWrite = registry.get('write');

  // Project-mode multimodal local image tool (chat mode filters via CHAT_MODE_ALLOWED_TOOLS).
  const viewImageTool = createViewImageTool({ workspaceRoot });
  registry.register(viewImageTool);
  // Ensure parallelSafe is preserved even when ToolRegistry.register() does not copy custom flags.
  const registeredViewImage = registry.get('view_image');
  if (registeredViewImage && viewImageTool.parallelSafe === true && registeredViewImage.parallelSafe !== true) {
    registeredViewImage.parallelSafe = true;
  }

  // Register enabled optional tool packs.
  for (const pack of resolvedPacks) {
    let packTools = [];
    if (pack === 'files') {
      packTools = createFilesPack({
        workspaceRoot,
        gitPath,
        includeLegacyAliases,
        coreRead,
        coreWrite
      });
    } else if (pack === 'web') {
      packTools = createWebPack({ chromePath, getSearchConfig });
    } else if (pack === 'data') {
      packTools = createDataPack({ workspaceRoot });
    } else if (pack === 'cs-demo') {
      packTools = createCsDemoPack({ workspaceRoot: csDemoRoot || workspaceRoot });
    } else if (pack === 'coding') {
      packTools = createCodingPack({ workspaceRoot, processManager, gitPath });
    } else if (pack === 'intel') {
      packTools = createIntelPack({ workspaceRoot });
    } else if (pack === 'cdp') {
      packTools = createCdpPack({ cdpManager, uploadsRoot: uploadsRoot || workspaceRoot });
    }
    for (const tool of packTools) {
      registry.register(tool);
    }
  }

  // Load any additional extensions through ExtensionHost.
  if (Array.isArray(extensions)) {
    for (const extensionFn of extensions) {
      if (typeof extensionFn === 'function') {
        host.use(extensionFn);
      }
    }
  }

  return {
    registry,
    host,
    tools: registry.list(),
    enabledPacks: resolvedPacks
  };
}
