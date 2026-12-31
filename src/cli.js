#!/usr/bin/env node
// Layer 3 (pi-coding-agent): Standalone terminal coding agent REPL and single-shot CLI.
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { loadConfig } from './config.js';
import { createAgentRuntime } from './runtime/runtime.js';

/**
 * Print CLI usage information.
 */
function printUsage() {
  console.log([
    'Usage: node src/cli.js [options]',
    '',
    'Options:',
    '  --session <id>          Resume or create a specific session ID',
    '  --packs <list>          Tool packs: all or comma-separated (files,web,data,coding,intel,cdp,cs-demo)',
    '  --mode <mode>           Permission mode: read-only | ask | auto',
    '  --model <name>          Override model name for this session',
    '  --protocol <proto>      API protocol: chat_completions | responses | anthropic_messages | gemini_native',
    '  --print "<prompt>"      Single-shot non-interactive mode',
    '  -h, --help              Show this help message',
    '',
    'REPL slash commands:',
    '  /help                         Show available slash commands',
    '  /new [chat|project]           Start a new session',
    '  /sessions                     List saved sessions',
    '  /delete <sessionId>           Delete a saved session',
    '  /tree                         Show the current session entry tree',
    '  /branch <entryId|root>        Switch active branch leaf (use "root" for null)',
    '  /fork <entryId>               Fork branch at <entryId> into a new session',
    '  /compact                      Compact older turns while preserving tool pairs',
    '  /export [md|html|jsonl] [out] Export current session (default: outputs/)',
    '  /mode [read-only|ask|auto]    Inspect or switch permission mode',
    '  /plan [build|plan]            Inspect or switch work mode (build / plan)',
    '  /model [name]                 Inspect or switch active model',
    '  /checkpoints                  List file edit checkpoints for this session',
    '  /rollback <checkpointId>      Rollback a file edit checkpoint',
    '  /worktrees                    List active Git worktrees',
    '  /mcp                          List configured MCP servers',
    '  /memory [list|search <q>]     Inspect or search long-term memories',
    '  /extensions                   List discovered runtime extensions',
    '  /tools                        List active tools and enabled packs',
    '  /status                       Show runtime configuration and status',
    '  /exit                         Close the CLI gracefully'
  ].join('\n'));
}

/**
 * Parse command-line arguments without external dependencies.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const opts = {
    sessionId: '',
    packs: '',
    mode: '',
    model: '',
    protocol: '',
    printPrompt: null,
    help: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }

    const eqIndex = arg.indexOf('=');
    const flag = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    const inlineValue = eqIndex === -1 ? undefined : arg.slice(eqIndex + 1);

    const readValue = () => {
      if (inlineValue !== undefined) return inlineValue;
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for option ${flag}`);
      }
      i += 1;
      return argv[i];
    };

    if (flag === '--session') {
      opts.sessionId = readValue();
    } else if (flag === '--packs') {
      opts.packs = readValue();
    } else if (flag === '--mode') {
      opts.mode = readValue();
    } else if (flag === '--model') {
      opts.model = readValue();
    } else if (flag === '--protocol') {
      opts.protocol = readValue();
    } else if (flag === '--print' || flag === '-p') {
      opts.printPrompt = readValue();
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

/**
 * Format tool arguments into a concise one-line preview.
 * @param {any} args
 * @returns {string}
 */
function formatArgsPreview(args) {
  if (!args || typeof args !== 'object') return '';
  const pairs = Object.entries(args)
    .slice(0, 3)
    .map(([key, value]) => {
      let text = typeof value === 'string' ? value : JSON.stringify(value);
      if (text && text.length > 40) text = `${text.slice(0, 37)}...`;
      return `${key}=${text}`;
    });
  const suffix = Object.keys(args).length > 3 ? ', ...' : '';
  return pairs.length ? `(${pairs.join(', ')}${suffix})` : '';
}

/**
 * Format a single text snippet for compact display.
 * @param {any} value
 * @param {number} [maxLen]
 * @returns {string}
 */
function summarizeText(value, maxLen = 64) {
  const raw = typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((item) => (typeof item === 'string' ? item : item?.text || '')).join(' ')
      : JSON.stringify(value ?? '');
  const singleLine = raw.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 3)}...`;
}

/**
 * Render a session tree into readable terminal lines.
 * @param {{ sessionId: string, leafId?: string | null, entries?: any[] }} tree
 * @returns {string}
 */
function formatTree(tree) {
  const entries = Array.isArray(tree?.entries) ? tree.entries : [];
  if (!entries.length) {
    return `Session ${tree?.sessionId || '(unknown)'} has no entries yet.`;
  }

  const lines = [`Session: ${tree.sessionId} (leaf: ${tree.leafId || 'none'}, entries: ${entries.length})`];
  const childrenMap = new Map();
  const knownIds = new Set(entries.map((entry) => entry.id));

  for (const entry of entries) {
    const parentKey = entry.parentId && knownIds.has(entry.parentId) ? entry.parentId : '__root__';
    if (!childrenMap.has(parentKey)) childrenMap.set(parentKey, []);
    childrenMap.get(parentKey).push(entry);
  }

  const describeEntry = (entry) => {
    const marker = entry.id === tree.leafId ? ' [LEAF]' : '';
    const shortId = String(entry.id || '').slice(0, 10);
    if (entry.type === 'message') {
      const msg = entry.message || {};
      const role = msg.role || 'unknown';
      const detail = role === 'toolResult'
        ? `${msg.toolName || 'tool'}${msg.isError ? ' (error)' : ''}: ${summarizeText(msg.content, 48)}`
        : summarizeText(msg.content, 56) || (Array.isArray(msg.toolCalls) && msg.toolCalls.length
          ? `[tool calls: ${msg.toolCalls.map((c) => c.name).join(', ')}]`
          : '(empty)');
      return `${shortId} message/${role}: ${detail}${marker}`;
    }
    if (entry.type === 'compaction') {
      return `${shortId} compaction (keep from ${String(entry.firstKeptEntryId || '').slice(0, 10)}): ${summarizeText(entry.summary, 48)}${marker}`;
    }
    if (entry.type === 'branch_summary') {
      return `${shortId} branch_summary: ${summarizeText(entry.summary, 48)}${marker}`;
    }
    if (entry.type === 'label') {
      return `${shortId} label -> ${String(entry.targetId || '').slice(0, 10)}: ${entry.label || ''}${marker}`;
    }
    return `${shortId} ${entry.type || 'entry'}${marker}`;
  };

  const walk = (parentKey, prefix) => {
    const kids = childrenMap.get(parentKey) || [];
    kids.forEach((child, idx) => {
      const isLast = idx === kids.length - 1;
      lines.push(`${prefix}${isLast ? '└─ ' : '├─ '}${describeEntry(child)}`);
      walk(child.id, `${prefix}${isLast ? '   ' : '│  '}`);
    });
  };

  walk('__root__', '');
  return lines.join('\n');
}

/**
 * Format usage metrics concisely.
 * @param {any} usage
 * @returns {string}
 */
function formatUsage(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const parts = [];
  if (typeof usage.promptTokens === 'number') parts.push(`in:${usage.promptTokens}`);
  if (typeof usage.completionTokens === 'number') parts.push(`out:${usage.completionTokens}`);
  if (typeof usage.cachedTokens === 'number' && usage.cachedTokens > 0) parts.push(`cached:${usage.cachedTokens}`);
  if (typeof usage.totalTokens === 'number') parts.push(`total:${usage.totalTokens}`);
  return parts.length ? parts.join(' ') : '';
}

/**
 * Run one prompt turn through the runtime and stream output live to stdout.
 * @param {any} runtime
 * @param {string} sessionId
 * @param {string} message
 * @param {AbortSignal} signal
 */
async function executePrompt(runtime, sessionId, message, signal, { askApproval } = {}) {
  let needsNewlineBeforeTool = false;
  let emittedAnyText = false;
  let hadError = false;
  let lastUsage = null;
  let cacheHit = false;
  let lastLeafId = null;

  const onEvent = (event) => {
    if (!event || typeof event !== 'object') return;
    switch (event.type) {
      case 'cache_hit':
        cacheHit = true;
        break;
      case 'approval_required': {
        if (needsNewlineBeforeTool) {
          process.stdout.write('\n');
          needsNewlineBeforeTool = false;
        }
        const reqId = event.requestId;
        const toolName = event.toolName || 'tool';
        const preview = formatArgsPreview(event.args);
        if (typeof askApproval === 'function' && reqId) {
          void askApproval(`Approve ${toolName}${preview ? ` ${preview}` : ''}? [y=once / a=always / n=deny]: `)
            .then((answer) => {
              const norm = String(answer || 'n').trim().toLowerCase();
              const decision = norm === 'a' || norm === 'always'
                ? 'allow_session'
                : (norm === 'y' || norm === 'yes' ? 'allow_once' : 'deny');
              runtime.resolveApproval(reqId, decision);
            })
            .catch(() => {
              runtime.resolveApproval(reqId, 'deny');
            });
        } else if (reqId) {
          runtime.resolveApproval(reqId, 'deny');
        }
        break;
      }
      case 'message_update': {
        const delta = event.assistantMessageEvent?.type === 'text_delta'
          ? event.assistantMessageEvent.delta
          : (typeof event.delta === 'string' ? event.delta : '');
        if (delta) {
          process.stdout.write(delta);
          needsNewlineBeforeTool = !delta.endsWith('\n');
          emittedAnyText = true;
        }
        break;
      }
      case 'tool_execution_start': {
        if (needsNewlineBeforeTool) {
          process.stdout.write('\n');
          needsNewlineBeforeTool = false;
        }
        const preview = formatArgsPreview(event.args);
        process.stdout.write(`▸ ${event.toolName || 'tool'}${preview ? ` ${preview}` : ''}\n`);
        break;
      }
      case 'tool_execution_end': {
        const icon = event.isError ? '✗' : '✓';
        const brief = summarizeText(event.result, 80);
        process.stdout.write(`  ${icon} ${event.toolName || 'tool'}${brief ? `: ${brief}` : ''}\n`);
        break;
      }
      case 'done': {
        if (!emittedAnyText && event.answer) {
          process.stdout.write(event.answer);
          needsNewlineBeforeTool = !String(event.answer).endsWith('\n');
          emittedAnyText = true;
        }
        if (event.usage) lastUsage = event.usage;
        if (event.cacheHit) cacheHit = true;
        if (event.leafId) lastLeafId = event.leafId;
        break;
      }
      case 'error': {
        hadError = true;
        if (needsNewlineBeforeTool) {
          process.stdout.write('\n');
          needsNewlineBeforeTool = false;
        }
        process.stderr.write(`✗ Error: ${event.message || 'Unknown error'}\n`);
        break;
      }
      default:
        break;
    }
  };

  try {
    const result = await runtime.runStream({ sessionId, message, signal, onEvent });
    if (needsNewlineBeforeTool) {
      process.stdout.write('\n');
      needsNewlineBeforeTool = false;
    } else if (emittedAnyText) {
      // Ensure prompt always returns on a fresh line.
    }
    const usageText = formatUsage(result?.usage || lastUsage);
    const metaParts = [];
    if (cacheHit || result?.cacheHit) metaParts.push('cache:hit');
    if (typeof result?.toolRounds === 'number' && result.toolRounds > 0) metaParts.push(`rounds:${result.toolRounds}`);
    if (usageText) metaParts.push(usageText);
    const leafId = result?.leafId || lastLeafId;
    if (leafId) metaParts.push(`leaf:${String(leafId).slice(0, 10)}`);
    if (metaParts.length && !hadError) {
      process.stdout.write(`[${metaParts.join(' | ')}]\n`);
    }
    return { ok: !hadError, result };
  } catch (err) {
    if (needsNewlineBeforeTool) process.stdout.write('\n');
    if (err?.name === 'AbortError' || signal?.aborted) {
      process.stdout.write('[aborted]\n');
      return { ok: false, aborted: true };
    }
    process.stderr.write(`✗ Error: ${err?.message || String(err)}\n`);
    return { ok: false, error: err };
  }
}

/**
 * Main CLI entrypoint.
 */
async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    printUsage();
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    printUsage();
    return;
  }

  const overrides = {};
  if (opts.packs) overrides.enabledToolPacks = opts.packs;
  if (opts.model) overrides.openAiModel = opts.model;
  if (opts.protocol) overrides.apiProtocol = opts.protocol;
  const config = loadConfig(overrides);

  const runtime = createAgentRuntime({ config });
  await runtime.init();
  if (opts.mode && ['read-only', 'ask', 'auto'].includes(opts.mode.toLowerCase())) {
    await runtime.setPermissionMode(opts.mode.toLowerCase());
  }

  let activeAbortController = null;
  let closing = false;
  let lastSigintAt = 0;

  const closeGracefully = async (exitCode = 0) => {
    if (closing) return;
    closing = true;
    try {
      activeAbortController?.abort();
    } catch {
      // Ignore abort errors during shutdown.
    }
    try {
      await runtime.close?.();
    } catch (err) {
      process.stderr.write(`Warning during close: ${err?.message || err}\n`);
    }
    if (exitCode !== 0) process.exitCode = exitCode;
  };

  let session = await runtime.getOrCreateSession(opts.sessionId || undefined);
  let sessionId = session.sessionId;

  // Single-shot non-interactive mode.
  if (opts.printPrompt !== null) {
    const controller = new AbortController();
    activeAbortController = controller;
    const onSigint = () => {
      controller.abort();
      process.exitCode = 130;
    };
    process.once('SIGINT', onSigint);
    try {
      const outcome = await executePrompt(runtime, sessionId, opts.printPrompt, controller.signal);
      await closeGracefully(outcome.ok ? 0 : 1);
    } finally {
      process.removeListener('SIGINT', onSigint);
      activeAbortController = null;
    }
    return;
  }

  // Interactive REPL mode.
  const status = await runtime.getStatus?.();
  console.log(`agent-practice CLI (model: ${status?.model || config.openAiModel}, store: ${status?.sessionStore || 'jsonl'})`);
  console.log(`Session: ${sessionId} | Type /help for commands, /exit to quit.`);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: '> '
  });

  let rlClosed = false;
  const finishRepl = async (exitCode = 0) => {
    if (closing) return;
    if (!rlClosed) {
      rlClosed = true;
      rl.close();
    }
    await closeGracefully(exitCode);
  };

  const handleSigint = () => {
    if (activeAbortController) {
      activeAbortController.abort();
      runtime.abort?.(sessionId);
      activeAbortController = null;
      process.stdout.write('\n[aborting active run... press Ctrl+C again to exit]\n');
      lastSigintAt = Date.now();
      return;
    }
    const now = Date.now();
    if (now - lastSigintAt < 2000) {
      process.stdout.write('\nGoodbye.\n');
      void finishRepl(0);
      return;
    }
    lastSigintAt = now;
    process.stdout.write('\nPress Ctrl+C again within 2s (or type /exit) to exit.\n');
    if (!rlClosed) rl.prompt();
  };

  rl.on('SIGINT', handleSigint);
  rl.on('close', () => {
    rlClosed = true;
    if (!closing) {
      void closeGracefully(0);
    }
  });

  /**
   * Handle slash commands inside the REPL.
   * @param {string} line
   * @returns {Promise<boolean>} true if handled
   */
  const handleCommand = async (line) => {
    const [cmdRaw, ...rest] = line.trim().split(/\s+/);
    const cmd = cmdRaw.toLowerCase();
    const arg = rest.join(' ').trim();

    switch (cmd) {
      case '/help':
        printUsage();
        return true;

      case '/new': {
        const requestedMode = arg === 'chat' || arg === 'project' ? arg : undefined;
        const created = await runtime.createSession(undefined, requestedMode ? { mode: requestedMode } : {});
        session = created;
        sessionId = created.sessionId;
        console.log(`New session: ${sessionId} (mode: ${created.mode})`);
        return true;
      }

      case '/delete': {
        if (!arg) {
          console.log('Usage: /delete <sessionId>');
          return true;
        }
        const res = await runtime.deleteSession(arg);
        console.log(res.deleted ? `Deleted session: ${arg}` : `Session not found: ${arg}`);
        if (arg === sessionId) {
          const fresh = await runtime.createSession();
          session = fresh;
          sessionId = fresh.sessionId;
          console.log(`Switched to fresh session: ${sessionId}`);
        }
        return true;
      }

      case '/mode': {
        if (!arg) {
          const perms = await runtime.getPermissions();
          console.log(`Permission mode: ${perms.mode} (read-only | ask | auto)`);
          return true;
        }
        const next = arg.toLowerCase();
        if (!['read-only', 'ask', 'auto'].includes(next)) {
          console.log('Usage: /mode [read-only|ask|auto]');
          return true;
        }
        await runtime.setPermissionMode(next);
        console.log(`Permission mode switched to: ${next}`);
        return true;
      }

      case '/plan': {
        if (!arg) {
          const wm = await runtime.getSessionWorkMode(sessionId);
          console.log(`Work mode: ${wm.workMode} (build | plan)`);
          return true;
        }
        const next = arg.toLowerCase();
        if (next !== 'build' && next !== 'plan') {
          console.log('Usage: /plan [build|plan]');
          return true;
        }
        await runtime.setSessionWorkMode(sessionId, next);
        console.log(`Work mode switched to: ${next}`);
        return true;
      }

      case '/model': {
        if (!arg) {
          const info = await runtime.getModelSettings();
          console.log(`Model: ${info.model} (baseUrl: ${info.baseUrl}, thinking: ${info.thinkingLevel})`);
          return true;
        }
        const updated = await runtime.updateModelSettings({ model: arg });
        console.log(`Switched model to: ${updated.model}`);
        return true;
      }

      case '/export': {
        const [fmtRaw = 'markdown', outTarget] = rest;
        const format = fmtRaw.toLowerCase();
        const exported = await runtime.exportSession(sessionId, { format });
        const dest = outTarget
          ? path.resolve(runtime.workspaceRoot, outTarget)
          : path.resolve(runtime.workspaceRoot, 'outputs', exported.filename);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, exported.content, 'utf8');
        console.log(`Exported (${exported.format}) -> ${dest}`);
        return true;
      }

      case '/checkpoints': {
        const cps = await runtime.listCheckpoints(sessionId, { limit: 20 });
        if (!cps.length) console.log('No checkpoints for this session.');
        else {
          for (const cp of cps) {
            console.log(`  ${cp.id}  [${cp.status}]  files:${cp.fileCount ?? 0}  ${cp.label || ''}`);
          }
        }
        return true;
      }

      case '/rollback': {
        if (!arg) {
          console.log('Usage: /rollback <checkpointId>');
          return true;
        }
        const res = await runtime.rollbackCheckpoint(arg);
        console.log(`Rolled back ${arg}: restored ${res.restored?.length ?? 0}, deleted ${res.deleted?.length ?? 0}.`);
        return true;
      }

      case '/worktrees': {
        const wts = await runtime.listWorktrees();
        if (!wts.length) console.log('No Git worktrees.');
        else {
          for (const wt of wts) {
            console.log(`  ${wt.id}  [${wt.status}]  ${wt.branch}  ${wt.path}`);
          }
        }
        return true;
      }

      case '/mcp': {
        const servers = await runtime.listMcpServers();
        if (!servers.length) console.log('No MCP servers configured.');
        else {
          for (const s of servers) {
            console.log(`  ${s.id}  ${s.name}  [${s.status || 'disconnected'}]  tools:${s.toolCount ?? 0}`);
          }
        }
        return true;
      }

      case '/memory': {
        const [sub = 'list', ...qParts] = rest;
        const q = qParts.join(' ').trim();
        if (sub === 'search' && q) {
          const hits = await runtime.searchMemories(q, { limit: 15 });
          if (!hits.length) console.log('No matching memories.');
          else hits.forEach((m) => console.log(`  [${m.category}] ${m.key}: ${summarizeText(m.content, 80)}`));
        } else {
          const items = await runtime.listMemories({ limit: 20 });
          if (!items.length) console.log('No memories stored.');
          else items.forEach((m) => console.log(`  [${m.category}] ${m.key}: ${summarizeText(m.content, 80)}`));
        }
        return true;
      }

      case '/extensions': {
        const exts = await runtime.listExtensions();
        if (!exts.length) console.log('No extensions discovered.');
        else exts.forEach((e) => console.log(`  [${e.enabled ? 'ON ' : 'OFF'}] ${e.id} (${e.source}) - ${e.description}`));
        return true;
      }

      case '/sessions': {
        const sessions = await runtime.listSessions(25);
        if (!sessions.length) {
          console.log('No saved sessions.');
        } else {
          for (const item of sessions) {
            const active = item.sessionId === sessionId ? '* ' : '  ';
            const updated = item.updatedAt ? new Date(item.updatedAt).toISOString() : '';
            const count = typeof item.entryCount === 'number' ? ` (${item.entryCount} entries)` : '';
            console.log(`${active}${item.sessionId}  ${item.title || '新对话'}${count}${updated ? `  ${updated}` : ''}`);
          }
        }
        return true;
      }

      case '/tree': {
        const tree = await runtime.getTree(sessionId);
        console.log(formatTree(tree));
        return true;
      }

      case '/branch': {
        if (!arg) {
          console.log('Usage: /branch <entryId|root>');
          return true;
        }
        const targetLeaf = arg.toLowerCase() === 'root' || arg.toLowerCase() === 'null' ? null : arg;
        const res = await runtime.branchSession(sessionId, targetLeaf);
        console.log(`Switched leaf to ${res.leafId ?? 'root'} (${res.history?.length ?? 0} messages on branch).`);
        return true;
      }

      case '/fork': {
        if (!arg) {
          console.log('Usage: /fork <entryId>');
          return true;
        }
        const res = await runtime.forkSession(sessionId, arg);
        sessionId = res.sessionId;
        console.log(`Forked into new session: ${sessionId} (leaf: ${res.leafId}, ${res.history?.length ?? 0} messages).`);
        return true;
      }

      case '/compact': {
        const res = await runtime.compactSession(sessionId);
        if (res?.compacted) {
          console.log(`Compacted session. New leaf: ${res.leafId} (${res.history?.length ?? 0} context messages).`);
        } else {
          console.log('Nothing to compact right now.');
        }
        return true;
      }

      case '/tools': {
        const st = await runtime.getStatus();
        const packs = Array.isArray(st?.enabledPacks) ? st.enabledPacks.join(', ') : (st?.enabledPacks || 'all');
        const tools = Array.isArray(st?.tools) ? st.tools : [];
        console.log(`Enabled packs: ${packs} (${tools.length} tools)`);
        for (const tool of tools) {
          const name = typeof tool === 'string' ? tool : tool?.name;
          const desc = typeof tool === 'object' && tool?.description ? ` - ${summarizeText(tool.description, 64)}` : '';
          console.log(`  - ${name}${desc}`);
        }
        return true;
      }

      case '/status': {
        const st = await runtime.getStatus();
        const packs = Array.isArray(st?.enabledPacks) ? st.enabledPacks.join(', ') : (st?.enabledPacks || 'all');
        console.log([
          `Session:    ${sessionId}`,
          `Model:      ${st?.model || config.openAiModel}`,
          `Base URL:   ${st?.baseUrl || config.openAiBaseUrl}`,
          `Store:      ${st?.sessionStore || 'jsonl'}`,
          `Tools:      ${st?.toolCount ?? (st?.tools?.length || 0)} (packs: ${packs})`,
          `Context:    ${Array.isArray(st?.contextFiles) && st.contextFiles.length ? st.contextFiles.map((f) => f.path || f).join(', ') : 'none'}`
        ].join('\n'));
        return true;
      }

      case '/exit':
      case '/quit':
        console.log('Goodbye.');
        await finishRepl(0);
        return true;

      default:
        console.log(`Unknown command: ${cmd}. Type /help for available commands.`);
        return true;
    }
  };

  let chain = Promise.resolve();
  rl.prompt();

  rl.on('line', (rawLine) => {
    chain = chain.then(async () => {
      if (closing) return;
      const line = rawLine.trim();
      if (!line) {
        if (!rlClosed && !closing) rl.prompt();
        return;
      }

      try {
        if (line.startsWith('/')) {
          await handleCommand(line);
        } else {
          const controller = new AbortController();
          activeAbortController = controller;
          const askApproval = (promptText) => new Promise((resolveAnswer) => {
            if (rlClosed) return resolveAnswer('n');
            rl.question(promptText, (ans) => resolveAnswer(ans));
          });
          try {
            await executePrompt(runtime, sessionId, line, controller.signal, { askApproval });
          } finally {
            activeAbortController = null;
          }
        }
      } catch (err) {
        process.stderr.write(`✗ ${err?.message || String(err)}\n`);
      }

      if (!rlClosed && !closing) rl.prompt();
    });
  });
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMainModule) {
  main().catch((err) => {
    process.stderr.write(`Fatal CLI error: ${err?.message || err}\n`);
    process.exitCode = 1;
  });
}
