# Extensions Guide

Extensions customize `AgentRuntime` and `ToolRegistry` through the lightweight pi-style `ExtensionHost` defined in `src/runtime/extensions.js`.

An extension is a factory function receiving the host API:

```js
/**
 * @param {{
 *   registerTool: (tool: ToolDefinition) => ToolRegistry,
 *   on: (eventName: string, handler: (payload: any) => any) => () => void,
 *   addPromptSection: (section: string | { id?: string, title?: string, content: string }) => ExtensionHost,
 *   cwd: string
 * }} api
 */
function myExtension({ registerTool, on, addPromptSection, cwd }) {
  // Register tools, subscribe to lifecycle hooks, or inject prompt sections.
}
```

## Included Examples

### 1. `safety-guard.js`

Blocks catastrophic shell commands in `run_command` and optionally enforces `allowedRoots` containment on write tools (`write`, `edit`, `write_text_file`, `append_text_file`) and `run_command` working directories. Also adds a concise policy note via `addPromptSection`.

```js
import { createSafetyGuardExtension } from './extensions/safety-guard.js';

const safetyGuard = createSafetyGuardExtension({
  // Optional: extra RegExp, string, or { id?, pattern, reason? } rules
  // merged with DEFAULT_BLOCKED_PATTERNS.
  blockedPatterns: [/\bcurl\b[^\r\n|]*\|\s*(?:sh|bash)\b/i],

  // Optional: restrict writes (and commands unless allowCommandsOutsideRoot is true).
  allowedRoots: [process.cwd()],

  // Optional: defaults to false. When true, commands may run outside allowedRoots
  // while blockedPatterns are still enforced.
  allowCommandsOutsideRoot: false
});
```

When a call violates policy, the `tool_call` hook returns:

```js
{ block: true, reason: '[safety-guard] ...' }
```

### 2. `audit-logger.js`

Subscribes to all five lifecycle hooks, tracks per-tool execution durations (`durationMs`), writes structured JSONL records to `logFile` (creating parent directories lazily) and/or calls `logger(entry)`, and registers a read-only `get_audit_stats` tool returning `{ runs, toolCalls, toolErrors, compactions, avgToolMs }`.

```js
import { createAuditLoggerExtension } from './extensions/audit-logger.js';

const auditLogger = createAuditLoggerExtension({
  logFile: './.agent-logs/audit.jsonl',
  logger: (entry) => console.log('[audit]', entry.event, entry.toolName ?? entry.sessionId ?? '')
});
```

## Wiring Into `createAgentRuntime`

Pass an array of extension functions to `createAgentRuntime({ extensions: [...] })`. Place `safety-guard` **before** `audit-logger` so `audit-logger` sees `blocked: true` on rejected tool calls and does not record a pending start timestamp for them.

```js
import { createAgentRuntime } from './src/runtime/runtime.js';
import { createSafetyGuardExtension } from './extensions/safety-guard.js';
import { createAuditLoggerExtension } from './extensions/audit-logger.js';

const runtime = createAgentRuntime({
  workspaceRoot: process.cwd(),
  extensions: [
    createSafetyGuardExtension({ allowedRoots: [process.cwd()] }),
    createAuditLoggerExtension({ logFile: './.agent-logs/audit.jsonl' })
  ]
});

await runtime.init();
```

## Wiring Into `createTools`

When using the tool layer directly without `AgentRuntime`, pass `extensions` to `createTools({ extensions: [...] })`:

```js
import { createTools } from './src/tools/index.js';
import { createSafetyGuardExtension } from './extensions/safety-guard.js';
import { createAuditLoggerExtension } from './extensions/audit-logger.js';

const { registry, host, tools } = createTools({
  workspaceRoot: process.cwd(),
  extensions: [
    createSafetyGuardExtension({ allowedRoots: [process.cwd()] }),
    createAuditLoggerExtension({ logger: (entry) => console.log(entry) })
  ]
});

// Emit hooks manually when bypassing AgentRuntime:
const callHook = await host.emitHook('tool_call', {
  toolName: 'run_command',
  args: { command: 'echo hello' },
  cwd: host.cwd
});

if (!callHook.block) {
  const result = await registry.execute('run_command', callHook.args ?? { command: 'echo hello' }, { cwd: host.cwd });
  await host.emitHook('tool_result', {
    toolName: 'run_command',
    args: callHook.args,
    result,
    isError: result.isError,
    cwd: host.cwd
  });
}
```

## Lifecycle Hooks Reference

Hooks run sequentially in registration order. Returning a plain object merges its properties into the payload passed to subsequent handlers and back to `AgentRuntime`.

| Hook | Payload | Supported Return Override |
| --- | --- | --- |
| `session_start` | `{ sessionId, tree, isNew, forkedFrom? }` | — |
| `before_agent_start` | `{ sessionId, message, systemPrompt, tree }` | `{ systemPrompt?, message? }` |
| `tool_call` | `{ toolName, args, cwd, signal? }` | `{ block: true, reason }` / `{ cancelled: true, reason }` / `{ args }` |
| `tool_result` | `{ toolName, args, result, isError, cwd }` | `{ result }` |
| `session_compact` | `{ sessionId, entry, tree }` | — |

## Minimal Custom Extension Template

```js
export function createBannerExtension({ tag = 'custom' } = {}) {
  return ({ registerTool, on, addPromptSection, cwd }) => {
    addPromptSection({
      id: `banner-${tag}`,
      title: 'Custom Policy',
      content: `Active workspace root: ${cwd}`
    });

    on('before_agent_start', ({ message }) => ({
      message: `[${tag}] ${message}`
    }));

    registerTool({
      name: 'ping_extension',
      label: 'Ping Extension',
      description: 'Verify that the custom extension is active.',
      promptSnippet: 'ping_extension: Return a health-check string.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => ({ content: `pong:${tag}`, details: { ok: true }, isError: false })
    });
  };
}
```
