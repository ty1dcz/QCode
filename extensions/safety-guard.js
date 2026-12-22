/**
 * Safety guard extension for the pi-style ExtensionHost.
 *
 * Inspects `tool_call` events to:
 * - Block catastrophic shell commands in `run_command`, `start_background_command`,
 *   and `process_input`.
 * - Optionally restrict write-capable file tools (and shell command working
 *   directories) to a set of `allowedRoots`.
 * - Inject a concise safety policy note into the system prompt.
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {Object} BlockedPatternRule
 * @property {string} [id]
 * @property {RegExp} pattern
 * @property {string} reason
 */

/**
 * @typedef {Object} SafetyGuardOptions
 * @property {Array<RegExp | string | { id?: string, pattern: RegExp | string, reason?: string }>} [blockedPatterns]
 *   Additional patterns merged with `DEFAULT_BLOCKED_PATTERNS`.
 * @property {string[]} [allowedRoots]
 *   When non-empty, write tools (`write`, `edit`, `write_text_file`, `append_text_file`,
 *   `write_json_file`, `delete_file`, `move_file`) and shell command working directories
 *   must stay inside one of these directories.
 * @property {boolean} [allowCommandsOutsideRoot=false]
 *   Allow `run_command` to run with a `directory`/`cwd` outside `allowedRoots`.
 *   Command pattern blocking still applies.
 */

const WRITE_TOOLS = new Set([
  'write',
  'edit',
  'write_text_file',
  'append_text_file',
  'write_json_file',
  'delete_file',
  'move_file'
]);
const WRITE_PATH_KEYS = ['path', 'filePath', 'from', 'source', 'to', 'destination'];

/**
 * Match a command or stdin text against compiled blocked rules.
 * @param {string} text
 * @param {BlockedPatternRule[]} rules
 * @returns {BlockedPatternRule | null}
 */
function matchBlockedRule(text, rules) {
  if (typeof text !== 'string' || !text) return null;
  for (const rule of rules) {
    // Reset lastIndex in case a caller passed a global/sticky RegExp.
    if (rule.pattern.global || rule.pattern.sticky) {
      rule.pattern.lastIndex = 0;
    }
    if (rule.pattern.test(text)) {
      return rule;
    }
  }
  return null;
}

/**
 * Built-in catastrophic command rules (POSIX + Windows/PowerShell).
 * @type {ReadonlyArray<BlockedPatternRule>}
 */
export const DEFAULT_BLOCKED_PATTERNS = Object.freeze([
  {
    id: 'unix-rm-root',
    pattern: /(?:^|[;&|]\s*|\bsudo\s+)rm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*\s+(?:-[a-zA-Z]*[fF][a-zA-Z]*\s+)?|-[a-zA-Z]*[fF][a-zA-Z]*\s+-[a-zA-Z]*[rR][a-zA-Z]*\s+|--recursive\s+--force\s+|--force\s+--recursive\s+)(?:--no-preserve-root\s+)?(?:\/\*?|~\/?\*?|"\s*\/\*?\s*"|'\s*\/\*?\s*'|\$HOME\/?\*?)(?=$|[\s;&|"'`])/i,
    reason: 'Blocked destructive recursive delete targeting filesystem root or home directory.'
  },
  {
    id: 'ps-remove-item-root',
    pattern: /(?:^|[;&|]\s*)(?:Remove-Item|ri|del|erase|rd|rmdir)\b(?=[^\r\n;&|]*(?:-Recurse\b|(?:\s|^)-r(?=\s)|\/s\b))[^\r\n;&|]*\s["']?[a-zA-Z]:[\\/]\*?(?=$|[\s;&|"'])/i,
    reason: 'Blocked recursive deletion targeting a drive root.'
  },
  {
    id: 'format-volume',
    pattern: /\bFormat-Volume\b/i,
    reason: 'Blocked Format-Volume command.'
  },
  {
    id: 'clear-disk',
    pattern: /\bClear-Disk\b/i,
    reason: 'Blocked Clear-Disk command.'
  },
  {
    id: 'remove-partition',
    pattern: /\bRemove-Partition\b/i,
    reason: 'Blocked Remove-Partition command.'
  },
  {
    id: 'diskpart',
    pattern: /(?:^|[;&|]\s*|\bcmd(?:\.exe)?\s+\/c\s+)diskpart(?:\.exe)?(?=$|[\s;&|"'])/i,
    reason: 'Blocked diskpart command.'
  },
  {
    id: 'windows-format-drive',
    pattern: /(?:^|[;&|]\s*)format(?:\.com)?\s+[a-zA-Z]:(?=$|[\s;&|"'])/i,
    reason: 'Blocked Windows drive format command.'
  },
  {
    id: 'unix-mkfs',
    pattern: /(?:^|[;&|]\s*|\bsudo\s+)mkfs(?:\.[a-z0-9_+-]+)?\b/i,
    reason: 'Blocked filesystem formatting (mkfs) command.'
  },
  {
    id: 'unix-dd-device',
    pattern: /(?:^|[;&|]\s*|\bsudo\s+)dd\b[^\r\n;&|]*\bof=\/dev\//i,
    reason: 'Blocked raw device write via dd.'
  },
  {
    id: 'unix-fdisk-parted',
    pattern: /(?:^|[;&|]\s*|\bsudo\s+)(?:fdisk|sfdisk|gdisk|parted)\s+\/dev\//i,
    reason: 'Blocked disk partitioning command targeting a device.'
  },
  {
    id: 'fork-bomb',
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: 'Blocked shell fork bomb.'
  },
  {
    id: 'unix-chmod-root',
    pattern: /(?:^|[;&|]\s*|\bsudo\s+)chmod\s+(?:-R|--recursive)\s+777\s+\/(?=$|[\s;&|"'])/i,
    reason: 'Blocked recursive chmod 777 on filesystem root.'
  },
  {
    id: 'windows-bcdedit',
    pattern: /(?:^|[;&|]\s*)bcdedit(?:\.exe)?\b/i,
    reason: 'Blocked bcdedit boot configuration modification.'
  },
  {
    id: 'windows-reg-delete-system',
    pattern: /\breg(?:\.exe)?\s+delete\s+(?:HKLM|HKEY_LOCAL_MACHINE|HKCR|HKEY_CLASSES_ROOT)\b/i,
    reason: 'Blocked destructive Windows system registry deletion.'
  }
]);

/**
 * Compile user-supplied blocked patterns into normalized rule objects.
 * @param {SafetyGuardOptions['blockedPatterns']} customPatterns
 * @returns {BlockedPatternRule[]}
 */
function compileBlockedRules(customPatterns) {
  const rules = [...DEFAULT_BLOCKED_PATTERNS];
  if (!Array.isArray(customPatterns)) return rules;

  for (let i = 0; i < customPatterns.length; i += 1) {
    const entry = customPatterns[i];
    if (entry instanceof RegExp) {
      rules.push({
        id: `custom-${i}`,
        pattern: entry,
        reason: `Blocked command matching safety rule: ${entry.source}`
      });
    } else if (typeof entry === 'string' && entry.length > 0) {
      const pattern = new RegExp(entry, 'i');
      rules.push({
        id: `custom-${i}`,
        pattern,
        reason: `Blocked command matching safety rule: ${entry}`
      });
    } else if (entry && typeof entry === 'object' && entry.pattern) {
      const pattern = entry.pattern instanceof RegExp
        ? entry.pattern
        : new RegExp(String(entry.pattern), 'i');
      rules.push({
        id: entry.id || `custom-${i}`,
        pattern,
        reason: entry.reason || `Blocked command matching safety rule: ${pattern.source}`
      });
    }
  }

  return rules;
}

/**
 * Resolve the deepest existing ancestor of `targetPath` via `realpathSync` to detect symlink escapes.
 * @param {string} targetPath
 * @returns {string}
 */
function resolveCanonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const missingSegments = [];
  let cursor = resolved;

  while (true) {
    try {
      const real = fs.realpathSync(cursor);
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

/**
 * Check whether `targetPath` is logically and canonically contained within `rootPath`.
 * @param {string} targetPath
 * @param {string} rootPath
 * @returns {boolean}
 */
function isWithinRoot(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  if (rel === '') return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Check whether `targetPath` is inside at least one entry in `roots`.
 * Guards against `..` traversal, sibling prefix bypasses, cross-drive paths, and symlink escapes.
 * @param {string} targetPath
 * @param {Array<{ resolved: string, canonical: string }>} roots
 * @returns {boolean}
 */
function isAllowedPath(targetPath, roots) {
  const resolvedTarget = path.resolve(targetPath);
  const canonicalTarget = resolveCanonicalPath(resolvedTarget);

  return roots.some((root) => (
    isWithinRoot(resolvedTarget, root.resolved) &&
    isWithinRoot(canonicalTarget, root.canonical)
  ));
}

/**
 * Create a pi-style safety guard extension.
 *
 * @param {SafetyGuardOptions} [options]
 * @returns {(api: { registerTool: Function, on: Function, addPromptSection: Function, cwd: string }) => void}
 */
export function createSafetyGuardExtension({
  blockedPatterns,
  allowedRoots,
  allowCommandsOutsideRoot = false
} = {}) {
  const rules = compileBlockedRules(blockedPatterns);
  const normalizedRoots = Array.isArray(allowedRoots)
    ? allowedRoots
      .filter((root) => typeof root === 'string' && root.trim().length > 0)
      .map((root) => {
        const resolved = path.resolve(root);
        return {
          resolved,
          canonical: resolveCanonicalPath(resolved)
        };
      })
    : [];

  return function safetyGuardExtension({ on, addPromptSection, cwd }) {
    const rootNote = normalizedRoots.length > 0
      ? `File writes (${[...WRITE_TOOLS].join(', ')}) are restricted to allowed roots: ${normalizedRoots.map((r) => r.resolved).join(', ')}.${allowCommandsOutsideRoot ? '' : ' Shell commands must also run inside an allowed root.'}`
      : 'No allowedRoots write restriction is configured.';

    addPromptSection({
      id: 'safety-guard',
      title: 'Safety Guard',
      content: [
        'Destructive shell commands (root deletions, disk formatting, partitioning, raw device writes, fork bombs, system registry/boot edits) are blocked by policy.',
        rootNote
      ].join(' ')
    });

    on('tool_call', (payload) => {
      const toolName = payload?.toolName;
      const args = payload?.args && typeof payload.args === 'object' ? payload.args : {};
      const effectiveCwd = path.resolve(payload?.cwd || cwd || process.cwd());

      if (toolName === 'run_command' || toolName === 'start_background_command') {
        const command = typeof args.command === 'string' ? args.command : '';
        const matchedRule = matchBlockedRule(command, rules);
        if (matchedRule) {
          return {
            block: true,
            reason: `[safety-guard] ${matchedRule.reason}`
          };
        }

        if (normalizedRoots.length > 0 && !allowCommandsOutsideRoot) {
          const rawDir = toolName === 'start_background_command'
            ? (args.cwd ?? args.directory)
            : args.directory;
          if (rawDir !== undefined && (typeof rawDir !== 'string' || rawDir.includes('\0'))) {
            return {
              block: true,
              reason: `[safety-guard] Invalid directory argument for ${toolName}.`
            };
          }
          const targetDir = rawDir ? path.resolve(effectiveCwd, rawDir) : effectiveCwd;
          if (!isAllowedPath(targetDir, normalizedRoots)) {
            return {
              block: true,
              reason: `[safety-guard] Command directory "${targetDir}" is outside allowedRoots.`
            };
          }
        }

        return undefined;
      }

      if (toolName === 'process_input') {
        const inputText = typeof args.text === 'string' ? args.text : '';
        const matchedRule = matchBlockedRule(inputText, rules);
        if (matchedRule) {
          return {
            block: true,
            reason: `[safety-guard] ${matchedRule.reason}`
          };
        }
        return undefined;
      }

      if (WRITE_TOOLS.has(toolName) && normalizedRoots.length > 0) {
        const pathsToCheck = [];
        if (toolName === 'move_file') {
          const srcVal = args.from ?? args.source;
          const dstVal = args.to ?? args.destination;
          pathsToCheck.push({ label: 'from', value: srcVal }, { label: 'to', value: dstVal });
        } else {
          pathsToCheck.push({ label: 'path', value: args.path ?? args.filePath });
        }

        for (const key of WRITE_PATH_KEYS) {
          if (args[key] !== undefined && !pathsToCheck.some((item) => item.value === args[key])) {
            pathsToCheck.push({ label: key, value: args[key] });
          }
        }

        for (const entry of pathsToCheck) {
          const rawPath = entry.value;
          if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
            return {
              block: true,
              reason: `[safety-guard] Invalid or missing ${entry.label} path for tool "${toolName}".`
            };
          }

          const targetPath = path.resolve(effectiveCwd, rawPath);
          if (!isAllowedPath(targetPath, normalizedRoots)) {
            return {
              block: true,
              reason: `[safety-guard] Path "${targetPath}" is outside allowedRoots for tool "${toolName}".`
            };
          }
        }
      }

      return undefined;
    });
  };
}
