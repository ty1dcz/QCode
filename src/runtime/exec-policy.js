/**
 * Codex-inspired ExecPolicy command rule engine and sandbox/approval policy mapping.
 *
 * Authentically mirrors `openai/codex` (`codex-rs/execpolicy`, `sandbox_mode`,
 * and `approval_policy`) while staying zero-dependency vanilla Node.js ESM:
 * - Maps Q's `'read-only' | 'ask' | 'auto'` permission modes to Codex
 *   `{ sandboxMode, approvalPolicy }`.
 * - Parses chained shell commands (`;`, `&&`, `||`, `|`, `&`, newlines) while
 *   respecting quotes and escapes, and unwraps common wrappers
 *   (`powershell -Command`, `pwsh -c`, `cmd /c`, `bash -c`, `env VAR=val`).
 * - Evaluates EVERY segment (plus pipe chains, command substitutions, and
 *   base64-encoded PowerShell payloads); most-restrictive verdict wins:
 *   `'forbidden' > 'prompt' > 'allow'`.
 */

import path from 'node:path';
import { DEFAULT_BLOCKED_PATTERNS } from '../../extensions/safety-guard.js';

/**
 * Codex sandbox modes.
 * @type {ReadonlyArray<'read-only' | 'workspace-write' | 'danger-full-access'>}
 */
export const SANDBOX_MODES = Object.freeze([
  'read-only',
  'workspace-write',
  'danger-full-access'
]);

/**
 * Codex approval policies.
 * @type {ReadonlyArray<'untrusted' | 'on-request' | 'never'>}
 */
export const APPROVAL_POLICIES = Object.freeze([
  'untrusted',
  'on-request',
  'never'
]);

/**
 * @typedef {'allow' | 'prompt' | 'forbidden'} PolicyDecision
 * @typedef {'read-only' | 'workspace-write' | 'danger-full-access'} SandboxMode
 * @typedef {'untrusted' | 'on-request' | 'never'} ApprovalPolicy
 * @typedef {{ id?: string, decision: PolicyDecision, prefix: string[], reason?: string }} CustomPrefixRule
 */

const SANDBOX_MODE_SET = new Set(SANDBOX_MODES);
const DECISION_SET = new Set(['allow', 'prompt', 'forbidden']);
const DECISION_RANK = Object.freeze({
  allow: 1,
  prompt: 2,
  forbidden: 3
});

const MAX_UNWRAP_DEPTH = 5;

const CODEX_POLICY_BY_MODE = Object.freeze({
  'read-only': Object.freeze({ sandboxMode: 'read-only', approvalPolicy: 'untrusted' }),
  ask: Object.freeze({ sandboxMode: 'workspace-write', approvalPolicy: 'on-request' }),
  auto: Object.freeze({ sandboxMode: 'danger-full-access', approvalPolicy: 'never' })
});

const SHELL_WRAPPERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ash', 'ksh']);
const POWERSHELL_WRAPPERS = new Set(['powershell', 'pwsh']);
const PRIVILEGE_PREFIXES = new Set(['sudo', 'doas']);
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DANGEROUS_ENV_KEYS = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'BASH_ENV',
  'ENV',
  'PATH'
]);

const WRITE_CMDLETS = new Set([
  'out-file',
  'set-content',
  'tee-object',
  'add-content',
  'clear-content'
]);

const PS_VALUE_FLAGS = new Set([
  '-executionpolicy',
  '-ep',
  '-windowstyle',
  '-w',
  '-outputformat',
  '-of',
  '-inputformat',
  '-if',
  '-version',
  '-configurationname',
  '-config'
]);

const PS_SWITCH_FLAGS = new Set([
  '-noprofile',
  '-nop',
  '-noninteractive',
  '-noni',
  '-nologo',
  '-nol',
  '-sta',
  '-mta',
  '-noexit',
  '-noe'
]);

const PS_ENCODED_FLAGS = new Set(['-encodedcommand', '-enc', '-ec']);
const PS_COMMAND_FLAGS = new Set(['-command', '-c']);

const CMD_SWITCH_FLAGS = new Set([
  '/d',
  '/q',
  '/s',
  '/a',
  '/u',
  '/e:on',
  '/e:off',
  '/v:on',
  '/v:off',
  '/f:on',
  '/f:off',
  '/x',
  '/y'
]);

const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-c', '--chdir']);
const ENV_SWITCH_FLAGS = new Set(['-i', '--ignore-environment', '-0', '--null', '-v', '--debug']);

const EXTRA_FORBIDDEN_RULES = Object.freeze([
  {
    id: 'unix-rm-root-strict',
    pattern: /(?:^|[;&|]\s*|\bsudo\s+|\bdoas\s+)rm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*\s+(?:-[a-zA-Z-]+\s+)*-[a-zA-Z]*[fF][a-zA-Z]*\s+|-[a-zA-Z]*[fF][a-zA-Z]*\s+(?:-[a-zA-Z-]+\s+)*-[a-zA-Z]*[rR][a-zA-Z]*\s+|-[a-zA-Z]*(?:[rR][a-zA-Z]*[fF]|[fF][a-zA-Z]*[rR])[a-zA-Z]*\s+|--recursive\s+(?:--[a-z-]+\s+)*--force\s+|--force\s+(?:--[a-z-]+\s+)*--recursive\s+)(?:--(?:no-preserve-root)?\s+)*(?:["']?\/\*?["']?|["']?~\/?\*?["']?|["']?\$HOME\/?\*?["']?)(?=$|[\s;&|"'`])/i,
    reason: 'Blocked destructive recursive delete targeting filesystem root or home directory.'
  },
  {
    id: 'ps-remove-item-root-strict',
    pattern: /(?:^|[;&|]\s*)(?:Remove-Item|ri|rm|del|erase|rd|rmdir)\b(?=[^\r\n;&|]*(?:-Recurse\b|(?:\s|^)-[rR]\b|\/s\b))[^\r\n;&|]*\s["']?[a-zA-Z]:[\\/]\*?(?=$|[\s;&|"'])/i,
    reason: 'Blocked recursive deletion targeting a drive root.'
  },
  {
    id: 'raw-disk-wipe',
    pattern: /\b(?:wipefs|shred)\b[^\r\n;&|]*\/dev\/|\bdd\b[^\r\n;&|]*\bof=(?:\/dev\/|\\\\\.\\PhysicalDrive)|\b(?:Set-Content|Out-File|Add-Content)\b[^\r\n;&|]*\\\\\.\\PhysicalDrive/i,
    reason: 'Blocked raw disk wipe or direct device write.'
  },
  {
    id: 'cmd-fork-bomb',
    pattern: /%0\s*\|\s*%0/,
    reason: 'Blocked Windows cmd fork bomb.'
  },
  {
    id: 'pipe-remote-to-shell',
    pattern: /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|lwp-download)(?:\.exe)?\b[^;\r\n&|]*\|[^;\r\n&|]*(?:\b(?:sudo|doas|env|command)\s+)*\b(?:sh|bash|zsh|dash|ash|ksh|pwsh|powershell|cmd|iex|invoke-expression|python3?|node|perl|ruby)(?:\.exe)?(?=$|[\s;&|"'])/i,
    reason: 'Blocked piping remote download directly into a shell or script interpreter.'
  },
  {
    id: 'ps-download-exec',
    pattern: /\b(?:iex|invoke-expression)\b[^\r\n;&|]*\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring|downloaddata)\b|\b(?:bash|sh|zsh|source|\.)\s+<\(\s*(?:curl|wget)\b|\b(?:bash|sh|zsh)\s+-[a-z]*c[a-z]*\s+["']?\$\(\s*(?:curl|wget)\b/i,
    reason: 'Blocked remote download-and-execute pattern.'
  },
  {
    id: 'credential-ssh-access',
    pattern: /(?:~|\$HOME|\$env:USERPROFILE|%USERPROFILE%|\/root|\/home\/[^/\s"']+|[a-zA-Z]:[\\/]Users[\\/][^\\/\s"']+)[\\/]\.ssh\b|(?:^|[\s"'=/\\])\.ssh[\\/](?:id_[a-z0-9_]+|authorized_keys|known_hosts|config)\b/i,
    reason: 'Blocked access to SSH directory or key material (~/.ssh).'
  },
  {
    id: 'credential-file-access',
    pattern: /(?:~|\$HOME|\$env:USERPROFILE|%USERPROFILE%|\/root|\/home\/[^/\s"']+|[a-zA-Z]:[\\/]Users[\\/][^\\/\s"']+)[\\/](?:\.aws[\\/]credentials|\.kube[\\/]config|\.netrc|\.npmrc|\.pypirc)\b|(?:^|[\s"'=])\/etc\/shadow\b/i,
    reason: 'Blocked access to sensitive credential file.'
  },
  {
    id: 'credential-exfil-http',
    pattern: /\b(?:curl|wget|invoke-restmethod|invoke-webrequest|irm|iwr)\b[^\r\n;&|]*(?:--data(?:-binary|-raw|-urlencode)?\s*@?|--upload-file\s+|-d\s*@|-T\s+|-F\s+[^;\r\n|]*=@)[^\r\n;&|]*(?:\.ssh|id_rsa|id_ed25519|credentials|\.env\b|secret|token|\.pem\b)|\b(?:printenv|env|Get-ChildItem\s+Env:|cat\s+[^\r\n|]*\.env\b|type\s+[^\r\n|]*\.env\b|Get-Content\s+[^\r\n|]*\.env\b)[^;\r\n&|]*\|[^;\r\n&|]*\b(?:curl|wget|invoke-restmethod|invoke-webrequest|irm|iwr|nc|ncat)\b/i,
    reason: 'Blocked potential credential exfiltration over network.'
  }
]);

const ALL_FORBIDDEN_RULES = Object.freeze([
  ...DEFAULT_BLOCKED_PATTERNS,
  ...EXTRA_FORBIDDEN_RULES
]);

const GIT_DISALLOWED_FLAGS = new Set(['-c', '--exec-path', '--output', '-o', '--ext-diff', '--textconv']);

/**
 * Map Q's permission mode (`'read-only' | 'ask' | 'auto'`) to Codex
 * `{ sandboxMode, approvalPolicy }`.
 *
 * Unknown values fail safely to the `'ask'` mapping (`workspace-write` / `on-request`).
 *
 * @param {string | undefined | null} mode
 * @returns {{ sandboxMode: SandboxMode, approvalPolicy: ApprovalPolicy }}
 */
export function mapPermissionToCodexPolicy(mode) {
  const normalized = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  const mapped = CODEX_POLICY_BY_MODE[normalized] || CODEX_POLICY_BY_MODE.ask;
  return { sandboxMode: mapped.sandboxMode, approvalPolicy: mapped.approvalPolicy };
}

/**
 * Normalize a command executable name for rule comparison.
 * Strips directory path segments, lowercases, and removes trailing `.exe`.
 *
 * @param {string} raw
 * @returns {string}
 */
function normalizeCommandName(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const base = path.win32.basename(path.posix.basename(trimmed));
  return base.toLowerCase().replace(/\.exe$/, '');
}

/**
 * Test a text string against all built-in forbidden rules.
 *
 * @param {string} text
 * @returns {{ id: string, reason: string } | null}
 */
function matchForbiddenRule(text) {
  if (typeof text !== 'string' || !text) return null;
  for (const rule of ALL_FORBIDDEN_RULES) {
    if (rule.pattern.global || rule.pattern.sticky) {
      rule.pattern.lastIndex = 0;
    }
    if (rule.pattern.test(text)) {
      return {
        id: rule.id || 'forbidden-command',
        reason: rule.reason || 'Blocked by execpolicy forbidden rule.'
      };
    }
  }
  return null;
}

/**
 * If `text` is enclosed in a single matching pair of single or double quotes,
 * return the unwrapped inner text; otherwise return `text` unchanged.
 * Properly rejects strings like `"a" && "b"` where the opening quote closes early.
 *
 * @param {string} text
 * @returns {string}
 */
function stripOuterMatchingQuotes(text) {
  const trimmed = text.trim();
  if (trimmed.length < 2) return trimmed;
  const quote = trimmed[0];
  if (quote !== '"' && quote !== "'") return trimmed;

  if (quote === "'") {
    let i = 1;
    while (i < trimmed.length) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (i === trimmed.length - 1) {
          return trimmed.slice(1, -1).replace(/''/g, "'");
        }
        return trimmed;
      }
      i += 1;
    }
    return trimmed;
  }

  let i = 1;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if ((ch === '\\' && (trimmed[i + 1] === '"' || trimmed[i + 1] === '\\')) ||
        (ch === '`' && (trimmed[i + 1] === '"' || trimmed[i + 1] === '`'))) {
      i += 2;
      continue;
    }
    if (ch === '"') {
      if (i === trimmed.length - 1) {
        return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1').replace(/`(["`])/g, '$1');
      }
      return trimmed;
    }
    i += 1;
  }
  return trimmed;
}

/**
 * Split a shell command string on top-level chained separators
 * (`;`, `&&`, `||`, `|`, `|&`, `&`, `\r`, `\n`) while respecting quotes and escapes.
 * Preserves stream-merge redirections such as `2>&1`.
 *
 * @param {string} command
 * @returns {string[]}
 */
function splitTopLevelSegments(command) {
  const segments = [];
  let buf = '';
  /** @type {null | "'" | '"'} */
  let quote = null;

  const flush = () => {
    const trimmed = buf.trim();
    if (trimmed) segments.push(trimmed);
    buf = '';
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];

    if (quote === "'") {
      if (ch === "'" && next === "'") {
        buf += "''";
        i += 1;
        continue;
      }
      if (ch === "'") {
        quote = null;
      }
      buf += ch;
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && (next === '"' || next === '\\' || next === '\n' || next === '\r')) {
        buf += ch + (next ?? '');
        i += 1;
        continue;
      }
      if (ch === '`' && (next === '"' || next === '`')) {
        buf += ch + (next ?? '');
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
      }
      buf += ch;
      continue;
    }

    // Outside quotes
    if (ch === '\\' && next !== undefined && ';|&\'"\\`\n\r \t'.includes(next)) {
      buf += ch + next;
      i += 1;
      continue;
    }
    if (ch === '`' && next !== undefined && ';|&\'"\\`\n\r'.includes(next)) {
      buf += ch + next;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '\r' || ch === '\n' || ch === ';') {
      flush();
      continue;
    }
    if (ch === '|') {
      flush();
      if (next === '|' || next === '&') {
        i += 1;
      }
      continue;
    }
    if (ch === '&') {
      if (next === '&') {
        flush();
        i += 1;
        continue;
      }
      // Keep redirections like `2>&1` or `>&2` intact.
      if (buf.endsWith('>')) {
        buf += ch;
        continue;
      }
      flush();
      continue;
    }
    buf += ch;
  }

  flush();
  return segments;
}

/**
 * Tokenize a single shell segment with source offsets, respecting quotes and escapes.
 *
 * @param {string} segment
 * @returns {{ tokens: Array<{ value: string, start: number, end: number }>, hadUnclosedQuote: boolean }}
 */
function tokenizeSegmentWithOffsets(segment) {
  /** @type {Array<{ value: string, start: number, end: number }>} */
  const tokens = [];
  let i = 0;
  let hadUnclosedQuote = false;

  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i])) i += 1;
    if (i >= segment.length) break;

    const start = i;
    let value = '';
    /** @type {null | "'" | '"'} */
    let quote = null;

    while (i < segment.length) {
      const ch = segment[i];
      const next = segment[i + 1];

      if (quote === "'") {
        if (ch === "'" && next === "'") {
          value += "'";
          i += 2;
          continue;
        }
        if (ch === "'") {
          quote = null;
          i += 1;
          continue;
        }
        value += ch;
        i += 1;
        continue;
      }

      if (quote === '"') {
        if ((ch === '\\' && (next === '"' || next === '\\')) ||
            (ch === '`' && (next === '"' || next === '`'))) {
          value += next;
          i += 2;
          continue;
        }
        if (ch === '"') {
          quote = null;
          i += 1;
          continue;
        }
        value += ch;
        i += 1;
        continue;
      }

      if (/\s/.test(ch)) break;
      if (ch === '\\' && next !== undefined && '\'";|&\\` \t'.includes(next)) {
        value += next;
        i += 2;
        continue;
      }
      if (ch === '`' && next !== undefined && '\'";|&\\`'.includes(next)) {
        value += next;
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        i += 1;
        continue;
      }
      value += ch;
      i += 1;
    }

    if (quote !== null) {
      hadUnclosedQuote = true;
    }
    tokens.push({ value, start, end: i });
  }

  return { tokens, hadUnclosedQuote };
}

/**
 * Decode a base64 UTF-16LE PowerShell `-EncodedCommand` payload when valid.
 * @param {string} raw
 * @returns {string | null}
 */
function tryDecodePowershellEncodedCommand(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const cleaned = raw.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
    return null;
  }
  try {
    const buf = Buffer.from(cleaned, 'base64');
    if (buf.length === 0 || buf.length % 2 !== 0) return null;
    const decoded = buf.toString('utf16le').replace(/\0/g, '').trim();
    return decoded || null;
  } catch {
    return null;
  }
}

/**
 * Recursively split and unwrap a shell command into leaf command segments.
 *
 * @param {string} command
 * @param {number} depth
 * @param {string[]} rawUnwrappedStrings
 * @param {string[]} encodedPayloads
 * @returns {string[]}
 */
function parseShellSegmentsInternal(command, depth, rawUnwrappedStrings, encodedPayloads) {
  if (typeof command !== 'string' || !command.trim()) return [];
  if (depth > MAX_UNWRAP_DEPTH) return [command.trim()];

  const topSegments = splitTopLevelSegments(command);
  const out = [];

  for (const seg of topSegments) {
    const { tokens } = tokenizeSegmentWithOffsets(seg);
    if (tokens.length === 0) continue;

    const head = normalizeCommandName(tokens[0].value);

    // 1. env [options] [NAME=VAL ...] COMMAND [ARGS ...]
    if (head === 'env' && tokens.length > 1) {
      let idx = 1;
      let unsafeEnv = false;
      /** @type {string[]} */
      const extraSplitStrings = [];
      while (idx < tokens.length) {
        const tok = tokens[idx].value;
        const lower = tok.toLowerCase();
        if (ENV_SWITCH_FLAGS.has(lower)) {
          idx += 1;
          continue;
        }
        if (ENV_VALUE_FLAGS.has(lower)) {
          idx += 2;
          continue;
        }
        if (lower === '-s' || lower === '--split-string') {
          if (tokens[idx + 1]) extraSplitStrings.push(tokens[idx + 1].value);
          idx += 2;
          continue;
        }
        if (lower.startsWith('--unset=') || lower.startsWith('--chdir=')) {
          idx += 1;
          continue;
        }
        if (tok === '--') {
          idx += 1;
          break;
        }
        if (ENV_ASSIGNMENT_RE.test(tok)) {
          const eqIdx = tok.indexOf('=');
          const envKey = tok.slice(0, eqIdx).toUpperCase();
          if (DANGEROUS_ENV_KEYS.has(envKey)) {
            unsafeEnv = true;
          }
          idx += 1;
          continue;
        }
        break;
      }

      if (extraSplitStrings.length > 0 && idx >= tokens.length) {
        for (const inner of extraSplitStrings) {
          rawUnwrappedStrings.push(inner);
          out.push(...parseShellSegmentsInternal(inner, depth + 1, rawUnwrappedStrings, encodedPayloads));
        }
        continue;
      }

      if (!unsafeEnv && idx < tokens.length) {
        const tail = seg.slice(tokens[idx].start).trim();
        if (tail) {
          rawUnwrappedStrings.push(tail);
          out.push(...parseShellSegmentsInternal(tail, depth + 1, rawUnwrappedStrings, encodedPayloads));
          continue;
        }
      }
      if (unsafeEnv && idx < tokens.length) {
        // Still inspect the inner command for forbidden rules, while keeping the full segment so it cannot be auto-allowed.
        const tail = seg.slice(tokens[idx].start).trim();
        if (tail) {
          rawUnwrappedStrings.push(tail);
          encodedPayloads.push(tail);
        }
        out.push(seg);
        continue;
      }
    }

    // 2. powershell / pwsh [-flags] -Command|-c <cmd>
    if (POWERSHELL_WRAPPERS.has(head) && tokens.length > 1) {
      let idx = 1;
      let unwrapped = false;
      while (idx < tokens.length) {
        const tok = tokens[idx].value;
        const lower = tok.toLowerCase();
        if (PS_SWITCH_FLAGS.has(lower)) {
          idx += 1;
          continue;
        }
        if (PS_VALUE_FLAGS.has(lower)) {
          idx += 2;
          continue;
        }
        if (PS_ENCODED_FLAGS.has(lower)) {
          const decoded = tryDecodePowershellEncodedCommand(tokens[idx + 1]?.value || '');
          if (decoded) {
            rawUnwrappedStrings.push(decoded);
            encodedPayloads.push(decoded);
          }
          break;
        }
        if (PS_COMMAND_FLAGS.has(lower) && tokens[idx + 1]) {
          const rawTail = seg.slice(tokens[idx + 1].start).trim();
          const inner = stripOuterMatchingQuotes(rawTail);
          if (inner && inner !== seg) {
            rawUnwrappedStrings.push(inner);
            out.push(...parseShellSegmentsInternal(inner, depth + 1, rawUnwrappedStrings, encodedPayloads));
            unwrapped = true;
          }
          break;
        }
        break;
      }
      if (unwrapped) continue;
    }

    // 3. cmd [/flags] /c|/k <cmd>
    if (head === 'cmd' && tokens.length > 1) {
      let idx = 1;
      let unwrapped = false;
      while (idx < tokens.length) {
        const lower = tokens[idx].value.toLowerCase();
        if (CMD_SWITCH_FLAGS.has(lower)) {
          idx += 1;
          continue;
        }
        if ((lower === '/c' || lower === '/k') && tokens[idx + 1]) {
          const rawTail = seg.slice(tokens[idx + 1].start).trim();
          const inner = stripOuterMatchingQuotes(rawTail);
          if (inner && inner !== seg) {
            rawUnwrappedStrings.push(inner);
            out.push(...parseShellSegmentsInternal(inner, depth + 1, rawUnwrappedStrings, encodedPayloads));
            unwrapped = true;
          }
          break;
        }
        break;
      }
      if (unwrapped) continue;
    }

    // 4. bash / sh / zsh / dash / ash / ksh [-flags] -c <cmd>
    if (SHELL_WRAPPERS.has(head) && tokens.length > 1) {
      let idx = 1;
      let unwrapped = false;
      while (idx < tokens.length) {
        const tok = tokens[idx].value;
        const lower = tok.toLowerCase();
        if (lower === '-o' || lower === '+o') {
          idx += 2;
          continue;
        }
        if (lower === '--login' || lower === '--noprofile' || lower === '--norc' || lower === '--posix') {
          idx += 1;
          continue;
        }
        if (/^-[a-z]*c[a-z]*$/i.test(tok) && tokens[idx + 1]) {
          const inner = tokens[idx + 1].value.trim();
          if (inner && inner !== seg) {
            rawUnwrappedStrings.push(inner);
            out.push(...parseShellSegmentsInternal(inner, depth + 1, rawUnwrappedStrings, encodedPayloads));
            unwrapped = true;
          }
          break;
        }
        if (/^-[a-z]+$/i.test(tok)) {
          idx += 1;
          continue;
        }
        break;
      }
      if (unwrapped) continue;
    }

    out.push(seg);
  }

  return out;
}

/**
 * Split chained shell commands (`;`, `&&`, `||`, `|`, `&`, newlines) while
 * respecting single/double quotes and escapes, and unwrap common wrappers
 * (`powershell -Command`, `pwsh -c`, `cmd /c`, `bash -c`, `env VAR=val`).
 *
 * @param {string} command
 * @returns {string[]}
 */
export function parseShellSegments(command) {
  return parseShellSegmentsInternal(command, 0, [], []);
}

/**
 * Detect unquoted output redirection operators (`>`, `>>`, `>|`, `1>`, `2>`, `*>`, `&>`)
 * or PowerShell output-writing cmdlets (`Out-File`, `Set-Content`, `Tee-Object`, `Add-Content`, `Clear-Content`).
 *
 * @param {string} segment
 * @param {string} head
 * @returns {string | null}
 */
function detectRedirectionOrWriteCmdlet(segment, head) {
  if (WRITE_CMDLETS.has(head)) {
    return `Output-writing cmdlet "${head}" is not read-only.`;
  }

  /** @type {null | "'" | '"'} */
  let quote = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    const next = segment[i + 1];

    if (quote === "'") {
      if (ch === "'" && next === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if ((ch === '\\' && (next === '"' || next === '\\')) ||
          (ch === '`' && (next === '"' || next === '`'))) {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }

    if (ch === '\\' && next !== undefined && '\'";|&\\`>'.includes(next)) {
      i += 1;
      continue;
    }
    if (ch === '`' && next !== undefined && '\'";|&\\`>'.includes(next)) {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '>') {
      return next === '>'
        ? 'Output append redirection (>>) is not read-only.'
        : 'Output redirection (>) is not read-only.';
    }
  }

  return null;
}

/**
 * Extract command/process substitutions (`$(...)`, `<(...)`, `>(...)`, and backtick pairs)
 * occurring outside single quotes so they can be evaluated and never silently auto-allowed.
 *
 * @param {string} segment
 * @returns {string[]}
 */
function extractCommandSubstitutions(segment) {
  /** @type {string[]} */
  const found = [];
  /** @type {null | "'" | '"'} */
  let quote = null;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    const next = segment[i + 1];

    if (quote === "'") {
      if (ch === "'" && next === "'") {
        i += 1;
        continue;
      }
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if ((ch === '\\' && (next === '"' || next === '\\' || next === '$' || next === '`')) ||
          (ch === '`' && (next === '"' || next === '`'))) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
    } else {
      if (ch === '\\' && next !== undefined && '\'";|&\\`$<>'.includes(next)) {
        i += 1;
        continue;
      }
      if (ch === "'") {
        quote = "'";
        continue;
      }
      if (ch === '"') {
        quote = '"';
        continue;
      }
    }

    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      let depth = 1;
      let j = i + 2;
      while (j < segment.length && depth > 0) {
        if (segment[j] === '(') depth += 1;
        else if (segment[j] === ')') depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        const inner = segment.slice(i + 2, j - 1).trim();
        if (inner) found.push(inner);
        i = j - 1;
      } else {
        found.push(segment.slice(i + 2).trim());
        break;
      }
      continue;
    }

    if (ch === '`' && next !== undefined && !'\'";|&\\`\n\r'.includes(next)) {
      const closeIdx = segment.indexOf('`', i + 1);
      if (closeIdx > i + 1) {
        const inner = segment.slice(i + 1, closeIdx).trim();
        if (inner) found.push(inner);
        i = closeIdx;
      }
    }
  }

  return found;
}

/**
 * Strip leading safe inline `VAR=value` assignments from a token list.
 * Returns `{ tokens, hasUnsafeEnv }`.
 *
 * @param {string[]} tokens
 * @returns {{ tokens: string[], hasUnsafeEnv: boolean }}
 */
function stripLeadingEnvAssignments(tokens) {
  let idx = 0;
  let hasUnsafeEnv = false;
  while (idx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[idx])) {
    const key = tokens[idx].slice(0, tokens[idx].indexOf('=')).toUpperCase();
    if (DANGEROUS_ENV_KEYS.has(key)) {
      hasUnsafeEnv = true;
    }
    idx += 1;
  }
  return { tokens: tokens.slice(idx), hasUnsafeEnv };
}

/**
 * Match a custom Codex-style prefix rule against tokenized segment args.
 *
 * @param {string[]} tokens
 * @param {CustomPrefixRule[]} customRules
 * @returns {{ decision: PolicyDecision, ruleId: string, reason: string } | null}
 */
function matchCustomPrefixRule(tokens, customRules) {
  if (!Array.isArray(customRules) || customRules.length === 0 || tokens.length === 0) {
    return null;
  }

  /** @type {{ decision: PolicyDecision, ruleId: string, reason: string, prefixLen: number } | null} */
  let best = null;

  for (let i = 0; i < customRules.length; i += 1) {
    const rule = customRules[i];
    if (!rule || typeof rule !== 'object') continue;
    if (!DECISION_SET.has(rule.decision)) continue;
    if (!Array.isArray(rule.prefix) || rule.prefix.length === 0) continue;
    if (rule.prefix.length > tokens.length) continue;

    let matched = true;
    for (let j = 0; j < rule.prefix.length; j += 1) {
      const expected = rule.prefix[j];
      if (typeof expected !== 'string' || !expected) {
        matched = false;
        break;
      }
      if (j === 0) {
        if (normalizeCommandName(tokens[0]) !== normalizeCommandName(expected)) {
          matched = false;
          break;
        }
      } else if (tokens[j] !== expected) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    const ruleId = typeof rule.id === 'string' && rule.id.trim()
      ? rule.id.trim()
      : `custom-prefix-${i}`;
    const reason = typeof rule.reason === 'string' && rule.reason.trim()
      ? rule.reason.trim()
      : `Matched custom execpolicy prefix rule "${ruleId}" (${rule.prefix.join(' ')}).`;

    if (
      !best ||
      DECISION_RANK[rule.decision] > DECISION_RANK[best.decision] ||
      (DECISION_RANK[rule.decision] === DECISION_RANK[best.decision] && rule.prefix.length > best.prefixLen)
    ) {
      best = { decision: rule.decision, ruleId, reason, prefixLen: rule.prefix.length };
    }
  }

  return best ? { decision: best.decision, ruleId: best.ruleId, reason: best.reason } : null;
}

/**
 * Check whether a tokenized segment matches a built-in read-only allow rule.
 *
 * @param {string[]} tokens
 * @returns {{ ruleId: string, reason: string } | null}
 */
function matchBuiltInAllowRule(tokens) {
  if (tokens.length === 0) return null;
  const head = normalizeCommandName(tokens[0]);
  const rest = tokens.slice(1);

  if (head === 'git') {
    if (rest.length === 1 && rest[0] === '--version') {
      return { ruleId: 'allow-git-version', reason: 'Allowed read-only command: git --version.' };
    }
    const sub = (rest[0] || '').toLowerCase();
    const readOnlySubs = new Set(['status', 'diff', 'log', 'show', 'rev-parse']);
    if (!readOnlySubs.has(sub)) return null;
    for (const arg of rest.slice(1)) {
      const flagName = arg.split('=')[0].toLowerCase();
      if (GIT_DISALLOWED_FLAGS.has(flagName)) return null;
    }
    return { ruleId: `allow-git-${sub}`, reason: `Allowed read-only command: git ${sub}.` };
  }

  if (head === 'node') {
    if (rest.length === 1 && (rest[0] === '--version' || rest[0] === '-v')) {
      return { ruleId: 'allow-node-version', reason: `Allowed read-only command: node ${rest[0]}.` };
    }
    return null;
  }

  if (head === 'npm') {
    if (rest.length === 1 && (rest[0] === '--version' || rest[0] === '-v')) {
      return { ruleId: 'allow-npm-version', reason: `Allowed read-only command: npm ${rest[0]}.` };
    }
    return null;
  }

  if (head === 'rg') {
    for (const arg of rest) {
      if (arg === '--pre' || arg.startsWith('--pre=') || arg === '--pre-glob' || arg.startsWith('--pre-glob=')) {
        return null;
      }
    }
    return { ruleId: 'allow-rg', reason: 'Allowed read-only command: rg.' };
  }

  if (head === 'where' || head === 'which') {
    // Guard against PowerShell `Where-Object { ... }` scriptblock alias.
    if (rest.some((arg) => arg.includes('{') || arg.includes('}') || arg.toLowerCase() === '-filterscript')) {
      return null;
    }
    return { ruleId: `allow-${head}`, reason: `Allowed read-only command: ${head}.` };
  }

  const simpleReadOnly = new Map([
    ['ls', 'allow-ls'],
    ['dir', 'allow-dir'],
    ['pwd', 'allow-pwd'],
    ['get-childitem', 'allow-get-childitem'],
    ['get-location', 'allow-get-location'],
    ['select-string', 'allow-select-string'],
    ['findstr', 'allow-findstr'],
    ['echo', 'allow-echo']
  ]);

  const ruleId = simpleReadOnly.get(head);
  if (ruleId) {
    return { ruleId, reason: `Allowed read-only command: ${head}.` };
  }

  return null;
}

/**
 * Evaluate a single leaf command segment.
 *
 * @param {string} segment
 * @param {CustomPrefixRule[]} customRules
 * @param {number} depth
 * @returns {{ decision: PolicyDecision, ruleId: string, reason: string }}
 */
function evaluateSingleSegment(segment, customRules, depth) {
  const forbidden = matchForbiddenRule(segment);
  if (forbidden) {
    return { decision: 'forbidden', ruleId: forbidden.id, reason: forbidden.reason };
  }

  // Check command substitutions (`$(...)`, `<(...)`, backticks) recursively.
  const substitutions = depth < MAX_UNWRAP_DEPTH ? extractCommandSubstitutions(segment) : [];
  for (const subCmd of substitutions) {
    const subSegments = parseShellSegmentsInternal(subCmd, depth + 1, [], []);
    for (const subSeg of subSegments) {
      const subVerdict = evaluateSingleSegment(subSeg, customRules, depth + 1);
      if (subVerdict.decision === 'forbidden') {
        return subVerdict;
      }
    }
  }

  const { tokens: rawTokensWithOffsets, hadUnclosedQuote } = tokenizeSegmentWithOffsets(segment);
  const rawTokens = rawTokensWithOffsets.map((t) => t.value);
  if (rawTokens.length === 0) {
    return { decision: 'prompt', ruleId: 'empty-segment', reason: 'Empty command segment requires approval.' };
  }

  const { tokens, hasUnsafeEnv } = stripLeadingEnvAssignments(rawTokens);
  if (tokens.length === 0) {
    return { decision: 'prompt', ruleId: 'env-only', reason: 'Environment assignment requires approval.' };
  }

  const head = normalizeCommandName(tokens[0]);

  // Never auto-allow privilege escalation prefixes, and inspect the inner command for forbidden rules.
  if (PRIVILEGE_PREFIXES.has(head) && tokens.length > 1) {
    const innerForbidden = matchForbiddenRule(tokens.slice(1).join(' '));
    if (innerForbidden) {
      return { decision: 'forbidden', ruleId: innerForbidden.id, reason: innerForbidden.reason };
    }
    const customOnFull = matchCustomPrefixRule(tokens, customRules);
    if (customOnFull && customOnFull.decision === 'forbidden') {
      return customOnFull;
    }
    return {
      decision: 'prompt',
      ruleId: 'privilege-escalation-prompt',
      reason: `Privileged command prefix "${head}" requires approval.`
    };
  }

  // Custom forbidden/prompt/allow prefix rules (forbidden always wins over built-in allow).
  const customMatch = matchCustomPrefixRule(tokens, customRules);
  if (customMatch?.decision === 'forbidden') {
    return customMatch;
  }

  if (hadUnclosedQuote) {
    return {
      decision: 'prompt',
      ruleId: 'unclosed-quote',
      reason: 'Command contains an unclosed quote and requires approval.'
    };
  }

  if (hasUnsafeEnv) {
    return {
      decision: 'prompt',
      ruleId: 'unsafe-env-override',
      reason: 'Command sets a sensitive environment variable and requires approval.'
    };
  }

  if (substitutions.length > 0) {
    return {
      decision: 'prompt',
      ruleId: 'command-substitution',
      reason: 'Command contains shell command substitution and requires approval.'
    };
  }

  // Output redirection and PowerShell write cmdlets can never be classified as read-only allow.
  const redirectionReason = detectRedirectionOrWriteCmdlet(segment, head);
  if (redirectionReason) {
    return {
      decision: 'prompt',
      ruleId: 'redirection-demoted',
      reason: redirectionReason
    };
  }

  if (customMatch) {
    return customMatch;
  }

  const builtInAllow = matchBuiltInAllowRule(tokens);
  if (builtInAllow) {
    return { decision: 'allow', ruleId: builtInAllow.ruleId, reason: builtInAllow.reason };
  }

  return {
    decision: 'prompt',
    ruleId: 'default-prompt',
    reason: `Command "${head}" is not in the read-only allowlist and requires approval.`
  };
}

/**
 * Evaluate a shell command against ExecPolicy rules.
 *
 * Evaluates every parsed segment (plus full command, unwrapped pipe chains,
 * command substitutions, and decoded PowerShell `-EncodedCommand` payloads).
 * Most-restrictive verdict wins: `'forbidden' > 'prompt' > 'allow'`.
 *
 * @param {string} command
 * @param {{
 *   mode?: string,
 *   sandboxMode?: SandboxMode,
 *   customRules?: CustomPrefixRule[]
 * }} [options]
 * @returns {{
 *   decision: PolicyDecision,
 *   ruleId: string,
 *   reason: string,
 *   segments: string[],
 *   sandboxMode: SandboxMode,
 *   approvalPolicy: ApprovalPolicy
 * }}
 */
export function evaluateCommandPolicy(command, {
  mode = 'ask',
  sandboxMode: overrideSandboxMode,
  customRules = []
} = {}) {
  const mapped = mapPermissionToCodexPolicy(mode);
  const sandboxMode = SANDBOX_MODE_SET.has(overrideSandboxMode)
    ? /** @type {SandboxMode} */ (overrideSandboxMode)
    : mapped.sandboxMode;
  const approvalPolicy = mapped.approvalPolicy;

  if (typeof command !== 'string' || !command.trim()) {
    return {
      decision: 'prompt',
      ruleId: 'empty-command',
      reason: 'Empty or invalid command requires approval.',
      segments: [],
      sandboxMode,
      approvalPolicy
    };
  }

  /** @type {string[]} */
  const rawUnwrappedStrings = [command];
  /** @type {string[]} */
  const encodedPayloads = [];
  const segments = parseShellSegmentsInternal(command, 0, rawUnwrappedStrings, encodedPayloads);

  // Check full raw command and every unwrapped chain string so cross-segment
  // pipe attacks (`curl ... | sh`, `irm ... | iex`) are always blocked.
  for (const text of rawUnwrappedStrings) {
    const forbidden = matchForbiddenRule(text);
    if (forbidden) {
      return {
        decision: 'forbidden',
        ruleId: forbidden.id,
        reason: forbidden.reason,
        segments,
        sandboxMode,
        approvalPolicy
      };
    }
  }

  if (segments.length === 0) {
    return {
      decision: 'prompt',
      ruleId: 'empty-command',
      reason: 'Empty command requires approval.',
      segments: [],
      sandboxMode,
      approvalPolicy
    };
  }

  const normalizedCustomRules = Array.isArray(customRules) ? customRules : [];

  /** @type {{ decision: PolicyDecision, ruleId: string, reason: string }} */
  let aggregate = {
    decision: 'allow',
    ruleId: 'allow-all-segments',
    reason: 'All command segments matched read-only allow rules.'
  };

  // Obfuscated payloads (`-EncodedCommand` or dangerous `env` overrides) can never be auto-allowed.
  if (encodedPayloads.length > 0) {
    for (const payload of encodedPayloads) {
      const decodedSegments = parseShellSegmentsInternal(payload, 1, [], []);
      for (const decodedSeg of decodedSegments) {
        const sub = evaluateSingleSegment(decodedSeg, normalizedCustomRules, 1);
        if (sub.decision === 'forbidden') {
          return {
            decision: 'forbidden',
            ruleId: sub.ruleId,
            reason: sub.reason,
            segments,
            sandboxMode,
            approvalPolicy
          };
        }
      }
    }
    aggregate = {
      decision: 'prompt',
      ruleId: 'encoded-command-prompt',
      reason: 'Encoded or wrapped sensitive command requires approval.'
    };
  }

  for (const segment of segments) {
    const verdict = evaluateSingleSegment(segment, normalizedCustomRules, 0);
    if (verdict.decision === 'forbidden') {
      return {
        decision: 'forbidden',
        ruleId: verdict.ruleId,
        reason: verdict.reason,
        segments,
        sandboxMode,
        approvalPolicy
      };
    }
    if (DECISION_RANK[verdict.decision] > DECISION_RANK[aggregate.decision]) {
      aggregate = verdict;
    } else if (aggregate.ruleId === 'allow-all-segments' && verdict.decision === 'allow') {
      aggregate = verdict;
    }
  }

  return {
    decision: aggregate.decision,
    ruleId: aggregate.ruleId,
    reason: aggregate.reason,
    segments,
    sandboxMode,
    approvalPolicy
  };
}
