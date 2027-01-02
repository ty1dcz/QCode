// Layer 3 helper: tool pack classification, patch path guards, approval/search extension factories.
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { buildApprovalExtension } from './permissions.js';

export const LEGACY_ALIAS_TOOLS = new Set(['read_text_file', 'write_text_file']);

export const TOOL_PACK_LOOKUP = new Map([
  ['read', 'core'],
  ['write', 'core'],
  ['edit', 'core'],
  ['apply_patch', 'core'],
  ['view_image', 'core'],
  ['run_command', 'core'],
  ['tool_search', 'meta'],
  ['list_files', 'files'],
  ['search_files', 'files'],
  ['append_text_file', 'files'],
  ['get_file_info', 'files'],
  ['git_status', 'files'],
  ['git_diff', 'files'],
  ['read_text_file', 'legacy'],
  ['write_text_file', 'legacy'],
  ['glob', 'coding'],
  ['delete_file', 'coding'],
  ['move_file', 'coding'],
  ['start_background_command', 'coding'],
  ['process_status', 'coding'],
  ['process_input', 'coding'],
  ['process_kill', 'coding'],
  ['list_processes', 'coding'],
  ['git_log', 'coding'],
  ['git_blame', 'coding'],
  ['git_branch', 'coding'],
  ['git_stage', 'coding'],
  ['git_commit', 'coding'],
  ['web_fetch', 'web'],
  ['web_search', 'web'],
  ['get_weather', 'web'],
  ['get_current_time', 'data'],
  ['calculator', 'data'],
  ['read_json_file', 'data'],
  ['write_json_file', 'data'],
  ['read_csv_file', 'data'],
  ['sqlite_query', 'data'],
  ['get_diagnostics', 'intel'],
  ['find_symbols', 'intel'],
  ['find_references', 'intel'],
  ['repo_map', 'intel'],
  ['todo_read', 'plan'],
  ['todo_write', 'plan'],
  ['update_plan', 'plan'],
  ['submit_plan', 'plan'],
  ['memory_save', 'memory'],
  ['memory_search', 'memory'],
  ['memory_list', 'memory'],
  ['memory_delete', 'memory'],
  ['load_skill', 'skills'],
  ['spawn_subagent', 'subagent'],
]);

export const CDP_TOOLS = new Set([
  'cdp_status',
  'cdp_tabs',
  'cdp_snapshot',
  'cdp_screenshot',
  'cdp_connect',
  'cdp_disconnect',
  'cdp_navigate',
  'cdp_click',
  'cdp_type',
  'cdp_eval',
]);

export const CHAT_MODE_ALLOWED_TOOLS = new Set([
  'web_fetch',
  'web_search',
  'get_weather',
  'get_current_time',
  'calculator',
  'memory_save',
  'memory_search',
  'memory_list',
  'memory_delete',
]);

export function classifyToolPack(toolName) {
  const name = String(toolName || '').trim();
  if (name.startsWith('cs_demo_')) return 'cs-demo';
  if (CDP_TOOLS.has(name) || name.startsWith('cdp_')) return 'cdp';
  if (name.startsWith('mcp__')) return 'mcp';
  return TOOL_PACK_LOOKUP.get(name) || 'other';
}

export function sanitizeToolResultDetails(details) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return details;
  let next = details;

  if (Array.isArray(details.activateTools)) {
    const hasObjects = details.activateTools.some((item) => item && typeof item === 'object');
    if (hasObjects) {
      next = {
        ...next,
        activateTools: details.activateTools
          .map((item) => (typeof item === 'string' ? item : item?.name))
          .filter(Boolean)
      };
    }
  }

  // Strip multi-MB inline image data URLs (e.g. from view_image) before SQLite persistence & SSE broadcast.
  if (typeof next.imageDataUrl === 'string' && next.imageDataUrl.length > 4096) {
    const copy = { ...next };
    copy.imageDataUrlOmitted = true;
    copy.imageDataUrlBytes = next.imageDataUrl.length;
    delete copy.imageDataUrl;
    next = copy;
  }

  return next;
}

export function resolveCanonicalPathForGuard(targetPath) {
  const resolved = path.resolve(targetPath);
  const missingSegments = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = realpathSync(cursor);
      return missingSegments.length > 0
        ? path.join(real, ...missingSegments.reverse())
        : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function isPathInsideAllowedRoot(targetPath, allowedRoot) {
  const canonicalTarget = resolveCanonicalPathForGuard(targetPath);
  const canonicalRoot = resolveCanonicalPathForGuard(allowedRoot);
  const rel = path.relative(
    process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot,
    process.platform === 'win32' ? canonicalTarget.toLowerCase() : canonicalTarget
  );
  return !rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel));
}

export function extractPatchFilePaths(args) {
  if (!args || typeof args !== 'object') return [];
  const paths = [];
  const seen = new Set();
  const pushPath = (raw) => {
    if (typeof raw !== 'string') return;
    let cleaned = raw.trim().replace(/^["']|["']$/g, '');
    if (!cleaned || cleaned === '/dev/null' || cleaned.includes('\0')) return;
    if (cleaned.startsWith('a/') || cleaned.startsWith('b/')) {
      cleaned = cleaned.slice(2);
    }
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    paths.push(cleaned);
  };

  pushPath(args.path);
  pushPath(args.filePath);

  if (Array.isArray(args.files)) {
    for (const entry of args.files) {
      if (entry && typeof entry === 'object') {
        pushPath(entry.path);
        pushPath(entry.filePath);
        pushPath(entry.moveTo);
      }
    }
  }

  const patchText = [args.patch, args.input, args.diff, args.text]
    .find((val) => typeof val === 'string' && val.trim().length > 0);
  if (patchText) {
    for (const line of patchText.split(/\r?\n/)) {
      const codexMatch = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$/.exec(line);
      if (codexMatch) {
        pushPath(codexMatch[1]);
        continue;
      }
      const moveMatch = /^\*\*\*\s+Move\s+to:\s*(.+)$/.exec(line);
      if (moveMatch) {
        pushPath(moveMatch[1]);
        continue;
      }
      const gitDiffMatch = /^diff\s+--git\s+a\/(.+?)\s+b\/(.+)$/.exec(line);
      if (gitDiffMatch) {
        pushPath(gitDiffMatch[1]);
        pushPath(gitDiffMatch[2]);
        continue;
      }
      const headerMatch = /^(?:---|\+\+\+)\s+(?:[ab]\/)?([^\t\r\n]+)/.exec(line);
      if (headerMatch) {
        const candidate = headerMatch[1].trim();
        if (candidate && candidate !== '/dev/null') {
          pushPath(candidate);
        }
      }
    }
  }
  return paths;
}

/**
 * Wrap `buildApprovalExtension` with runtime-specific guards for `_subagentPreApproved`,
 * `tool_search`, and `apply_patch`.
 */
export function createRuntimeApprovalExtension({ permissionManager, getSessionId, getEmit, getPlanMode }) {
  const baseApprovalExtension = buildApprovalExtension({
    permissionManager,
    getSessionId,
    getEmit,
    getPlanMode
  });
  return ({ on }) => {
    baseApprovalExtension({
      on: (eventName, handler) => on(eventName, (payload) => {
        if (payload?._subagentPreApproved) return undefined;
        if (payload?.toolName === 'tool_search') return undefined;
        if (payload?.toolName === 'apply_patch') {
          const sid = getSessionId(payload);
          const planMode = getPlanMode(payload);
          if (planMode) {
            return {
              block: true,
              reason: 'Plan mode is active. File edits via apply_patch are blocked until the plan is approved.'
            };
          }
          const permMode = permissionManager.getMode();
          if (permMode === 'read-only') {
            return {
              block: true,
              reason: 'Read-only permission mode blocks apply_patch.'
            };
          }
          if (permMode === 'ask') {
            const emitFn = getEmit(payload) || undefined;
            return permissionManager.checkAndAwaitApproval({
              sessionId: sid,
              toolName: 'apply_patch',
              args: payload.args,
              mode: 'ask',
              planMode: false,
              emitEvent: emitFn,
              signal: payload.signal
            }).then((result) => (
              result?.allowed
                ? undefined
                : { block: true, reason: result?.reason || 'User denied apply_patch.' }
            ));
          }
          return undefined;
        }
        return handler(payload);
      })
    });
  };
}

/**
 * Guard `apply_patch` target paths so every patched file stays inside `resolvedRoot`.
 * @param {string} resolvedRoot
 */
export function createPatchGuardExtension(resolvedRoot) {
  return ({ on }) => {
    on('tool_call', (payload) => {
      if (payload?.toolName !== 'apply_patch') return undefined;
      const cwd = payload?.cwd ?? resolvedRoot;
      const targetPaths = extractPatchFilePaths(payload?.args);
      for (const rawPath of targetPaths) {
        const absTarget = path.isAbsolute(rawPath)
          ? path.resolve(rawPath)
          : path.resolve(cwd, rawPath);
        if (!isPathInsideAllowedRoot(absTarget, resolvedRoot)) {
          return {
            block: true,
            reason: `Blocked apply_patch path outside allowed workspace root: ${rawPath}`
          };
        }
      }
      return undefined;
    });
  };
}

/**
 * Create the `tool_search` meta-tool extension for discovering and activating deferred tools on demand.
 */
export function createToolSearchExtension({
  getSessionId,
  getSessionState,
  getHookedToolMap,
  getToolPackMap,
  getDeferredToolNames
}) {
  return ({ registerTool }) => {
    registerTool({
      name: 'tool_search',
      label: 'Tool Search',
      description: 'Search deferred and active project tools by keyword or pack (e.g. "cs-demo", "cdp", "legacy", "render", "browser") and optionally activate matching tools for this session.',
      promptSnippet: 'Search deferred/active tools by query or pack and activate them on demand',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Optional search keyword matching tool name, description, or pack.'
          },
          pack: {
            type: 'string',
            description: 'Optional pack filter (e.g. "cs-demo", "cdp", "legacy", "coding", "files", "web", "data", "intel", "mcp").'
          },
          activate: {
            type: 'boolean',
            description: 'When true (default), activate matching deferred tools for this session.'
          }
        }
      },
      execute: async (args = {}, ctx = {}) => {
        const sessionId = getSessionId(ctx);
        const state = sessionId ? getSessionState(sessionId) : null;
        const hookedToolMap = getHookedToolMap();
        const toolPackMap = getToolPackMap();
        const deferredToolNames = getDeferredToolNames();
        const rawQuery = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';
        const rawPack = typeof args?.pack === 'string' ? args.pack.trim().toLowerCase() : '';
        const shouldActivate = args?.activate !== false;
        const terms = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];

        const candidates = [];
        for (const tool of hookedToolMap.values()) {
          if (!tool || tool.name === 'tool_search') continue;
          const pack = toolPackMap.get(tool.name) || classifyToolPack(tool.name);
          if (rawPack && pack.toLowerCase() !== rawPack) continue;

          const isDeferred = deferredToolNames.has(tool.name);
          const isActivated = Boolean(state?.activatedToolNames?.has(tool.name));
          if (terms.length === 0) {
            if (!rawPack && !isDeferred) continue;
            candidates.push({ tool, pack, isDeferred, isActivated, score: isDeferred ? 2 : 1 });
            continue;
          }

          const nameLower = tool.name.toLowerCase();
          const descLower = `${tool.description || ''} ${tool.promptSnippet || ''}`.toLowerCase();
          const packLower = pack.toLowerCase();
          let score = 0;
          let allMatch = true;
          for (const term of terms) {
            if (nameLower.includes(term)) {
              score += nameLower === term ? 10 : 5;
            } else if (packLower.includes(term)) {
              score += 4;
            } else if (descLower.includes(term)) {
              score += 2;
            } else {
              allMatch = false;
              break;
            }
          }
          if (allMatch && score > 0) {
            candidates.push({ tool, pack, isDeferred, isActivated, score: score + (isDeferred ? 1 : 0) });
          }
        }

        candidates.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
        const limited = candidates.slice(0, 25);

        const activatedNames = [];
        const activateTools = [];
        if (shouldActivate) {
          for (const item of limited) {
            const name = item.tool.name;
            const alreadyActive = !item.isDeferred || item.isActivated;
            if (alreadyActive) continue;
            if (state?.activatedToolNames) {
              state.activatedToolNames.add(name);
            }
            item.isActivated = true;
            activatedNames.push(name);
            const rawHooked = hookedToolMap.get(name);
            if (rawHooked) {
              activateTools.push({
                ...rawHooked,
                execute: (tArgs, tCtx = {}) => rawHooked.execute(tArgs, { ...tCtx, sessionId })
              });
            }
          }
        }

        const matches = limited.map((item) => {
          const firstLine = String(item.tool.description || item.tool.promptSnippet || '')
            .split(/\r?\n/)[0]
            .replace(/\s+/g, ' ')
            .trim();
          const desc = firstLine.length > 140 ? `${firstLine.slice(0, 139).trimEnd()}…` : firstLine;
          return {
            name: item.tool.name,
            pack: item.pack,
            deferred: item.isDeferred,
            activated: !item.isDeferred || item.isActivated,
            description: desc,
            parameters: Object.keys(item.tool.parameters?.properties || {})
          };
        });

        if (matches.length === 0) {
          return {
            content: `No matching tools found${rawQuery ? ` for "${rawQuery}"` : ''}${rawPack ? ` in pack "${rawPack}"` : ''}.`,
            details: { matches: [], activatedNames: [], activateTools: [] },
            isError: false
          };
        }

        const lines = matches.map((m) => {
          const stateTag = m.deferred ? (m.activated ? 'activated' : 'deferred') : 'active';
          const paramsStr = m.parameters.length > 0 ? `(${m.parameters.join(', ')})` : '()';
          return `- ${m.name}${paramsStr} [${m.pack}, ${stateTag}]: ${m.description}`;
        });
        const header = activatedNames.length > 0
          ? `Found ${matches.length} tool(s); activated ${activatedNames.length}: ${activatedNames.join(', ')}`
          : `Found ${matches.length} tool(s):`;

        return {
          content: `${header}\n${lines.join('\n')}`,
          details: { matches, activatedNames, activateTools },
          isError: false
        };
      }
    });
  };
}
