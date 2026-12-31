# Q Architecture

This document describes the architecture of **Q** (`v1.0.11+`). Inspired by [badlogic/pi-mono](https://github.com/badlogic/pi-mono) and aligned with the official `pi-web` single-sidebar workbench UI, it uses a strict 3-layer architecture in **vanilla JavaScript ESM + JSDoc**, with **zero build step**, built-in Node **SQLite** (`.agent-data/q.db` with FTS5 + hybrid semantic memory) plus JSONL v3 fallback, and only `playwright-core` + `@laihoe/demoparser2` as runtime npm dependencies.

> Use `npm.cmd run check` (`scripts/check-syntax.mjs`) to verify both syntax and strict 3-layer dependency boundaries (`src/ai/` → `src/core/` → `src/runtime/` + `src/routes/` + `src/tools/` + `src/cs-demo/`).

---

## 1. Why Redesign? (Problems Solved)

The original flat starter codebase (`src/agent.js`, `src/model-client.js`, `src/tools.js`, `src/memory.js`, `src/storage.js`, `src/server.js`) worked well as a first demo, but had structural limitations:

| Limitation in Old Layout | Fix in **Q** Architecture |
| --- | --- |
| `memory.trim()` blindly sliced the last 20 messages, risking orphaned `tool` results without matching `assistant.tool_calls` (API `400`). | Turn-boundary-safe `createCompactingTransform()` and `sanitizeToolPairs()` in `src/core/context.js` plus tool-pair-safe tree compaction in `src/runtime/session-tree.js`. |
| `run()` and `runStream()` duplicated the agent loop; no `AbortSignal` propagation into tool execution; no mid-run redirection. | Single pure `agentLoop()` in `src/core/agent-loop.js` emitting typed pi events, propagating `AbortSignal`, attaching per-reply telemetry (`ttftMs`, `tps`, `cacheRate`, `usage`), and supporting dual `steering` / `followUp` queues. |
| Hard startup dependency on an external database. | Pure local append-only **JSONL v3 tree sessions** (`.agent-sessions/*.jsonl`) — zero database setup, instant startup, lossless branching/forking. |
| Monolithic `src/tools.js` registered all tools at once with no extension lifecycle. | 4 surgical core tools (`read`, `write`, `edit`, `run_command`) + 3 toggleable packs (`files`, `web`, `data`) + `ExtensionHost` hooks + `AGENTS.md` & `SKILL.md` discovery. |
| Static file handler joined project root with raw `url.pathname`. | Strict `public/` containment in `src/server.js` blocking `..`, `%2e%2e`, `%5c`, and null bytes. |

---

## 2. Old vs. New 3-Layer Architecture

```mermaid
flowchart LR
  subgraph Old["Old Flat Architecture"]
    OSrv["src/server.js"] --> OAgent["src/agent.js (duplicated loops)"]
    OAgent --> OModel["src/model-client.js"]
    OAgent --> OMem["src/memory.js (blind slice)"]
    OAgent --> OTools["src/tools.js (monolith)"]
    OSrv --> OStore["src/storage.js (external DB)"]
  end

  subgraph New["New 3-Layer Architecture (pi-inspired)"]
    subgraph L3["Layer 3: Runtime, Tools & Entrypoints"]
      Srv["src/server.js (HTTP/SSE)"] --> RT["src/runtime/runtime.js"]
      CLI["src/cli.js (REPL)"] --> RT
      RT --> Tree["session-tree.js + session-store.js (JSONL)"]
      RT --> Prompt["prompt-loader.js (AGENTS.md) + skills.js"]
      RT --> Ext["extensions.js + src/tools/* (21 tools)"]
      Srv --> WB["workbench-api.js (files/git/term/stats)"]
    end

    subgraph L2["Layer 2: Agent Core (src/core/)"]
      Agent["agent.js (state + queues)"] --> Loop["agent-loop.js (pure loop + metrics)"]
      Loop --> Ctx["context.js (transform + convert)"]
    end

    subgraph L1["Layer 1: AI Provider (src/ai/)"]
      MC["model-client.js (unified stream)"] --> Types["types.js (AgentMessage + usage)"]
    end

    RT --> Agent
    Loop --> MC
    Tree -.-> Types
  end
```

### Dependency Rule

Dependencies flow strictly downward with **zero circular imports**:

`src/server.js` / `src/cli.js` → `src/runtime/*` + `src/tools/*` → `src/core/*` → `src/ai/*`

---

## 3. Module Map

| Layer | Path | Responsibility |
| --- | --- | --- |
| Config | `src/config.js` | Loads `.env` (without overriding `process.env`), exports `loadConfig(overrides)` and default `config`. |
| L1 (`pi-ai`) | `src/ai/types.js` | JSDoc typedefs, message constructors (`user`, `assistant`, `toolResult`, `compactionSummary`, `custom`), `AssistantMetrics`, `normalizeUsage(raw)`. |
| L1 (`pi-ai`) | `src/ai/model-client.js` | `ModelClient` with `stream()` async iterable, `chat()` helper, SSE chunk assembly, `stream_options` 400 fallback, `AbortSignal`, missing-key handling. |
| L2 (`pi-agent-core`) | `src/core/context.js` | `defaultConvertToLlm()`, `createCompactingTransform()`, `estimateTokens()`, `sanitizeToolPairs()`. |
| L2 (`pi-agent-core`) | `src/core/agent-loop.js` | Pure `agentLoop(prompts, context, config, signal, emit)` driving turns, tools, dual queues, telemetry metrics (`ttftMs`, `tps`, `cacheRate`), and event emission. |
| L2 (`pi-agent-core`) | `src/core/agent.js` | Stateful `Agent` wrapper managing `state`, subscribers, `prompt()`, `steer()`, `followUp()`, `abort()`, `replaceMessages()`, `reset()`. |
| L3 (`pi-coding-agent`) | `src/runtime/session-tree.js` | Pure append-only v3 tree (`SessionTree`) supporting `parentId` chaining, branching, labels, custom entries, `fork()`, `compact()`, and legacy flat-array migration. |
| L3 (`pi-coding-agent`) | `src/runtime/session-store.js` | Local `JsonlSessionStore`, `sanitizeSessionId()`, and `createSessionStore()`. |
| L3 (`pi-coding-agent`) | `src/runtime/prompt-loader.js` | `loadContextFiles()` upward discovery (`AGENTS.md`, `.pi/AGENTS.md`) and `assembleSystemPrompt()`. |
| L3 (`pi-coding-agent`) | `src/runtime/skills.js` | `discoverSkills()`, `parseSkillFrontmatter()`, `formatSkillsPromptSection()`, `createSkillsExtension()`. |
| L3 (`pi-coding-agent`) | `src/runtime/extensions.js` | `normalizeToolResult()`, `ToolRegistry`, and `ExtensionHost` lifecycle hooks. |
| L3 (`pi-coding-agent`) | `src/runtime/workbench-api.js` | Path-safe workspace tree/file/search, Git overview/diff, skills/context listing, terminal exec, and `computeSessionStats()`. |
| L3 (`pi-coding-agent`) | `src/tools/core.js` | 4 surgical core tools: `read`, `write`, `edit`, `run_command`. |
| L3 (`pi-coding-agent`) | `src/tools/pack-files.js` | `list_files`, `search_files`, `append_text_file`, `get_file_info`, `git_status`, `git_diff` (+ legacy `read_text_file`, `write_text_file`). |
| L3 (`pi-coding-agent`) | `src/tools/pack-web.js` | `web_fetch` (Playwright headless Chrome or raw HTML), `web_search` (DuckDuckGo), `get_weather` (wttr.in). |
| L3 (`pi-coding-agent`) | `src/tools/pack-data.js` | `get_current_time`, `calculator`, `read_json_file`, `write_json_file`, `read_csv_file`, `sqlite_query` (read-only). |
| L3 (`pi-coding-agent`) | `src/tools/index.js` | `AVAILABLE_PACKS` (`['files', 'web', 'data', 'cs-demo']`) and `createTools()` assembling 4 core tools, selected packs (28 tools; 29 total with auto-wired `load_skill`), and extensions. |
| L3 (`pi-coding-agent`) | `src/runtime/runtime.js` | `AgentRuntime` / `createAgentRuntime()` coordinating all layers per session. |
| Entrypoints | `src/server.js` | Exportable `createAppServer()` HTTP/SSE server + workbench routes + hardened static file handler. |
| Entrypoints | `src/cli.js` | Interactive terminal REPL & `--print` single-shot mode. |
| Entrypoints | `public/` | **Q** single-sidebar Web UI aligned with official `pi-web` (modular ES JS + 5 modular CSS files). |
| Entrypoints | `desktop/` | Isolated **Q Desktop** Electron client (`main.cjs`, `preload.cjs`, `launcher.html`, `icon.png`) spawning `src/server.js` via system Node on an ephemeral port. |

---

## 4. Message Boundary (`transformContext` → `convertToLlm`)

Before **every** LLM call, canonical `AgentMessage` history passes through two pure steps:

1. **`transformContext(messages, signal)`**: Trims older turns only at clean turn boundaries (`maxContextMessages` / `keepRecentMessages`) so an `assistant` message with `toolCalls` is never separated from its matching `toolResult` messages.
2. **`convertToLlm(messages)`**: Maps canonical messages into OpenAI Chat Completions wire format:
   - `user` → `{ role: "user", content }`
   - `assistant` → `{ role: "assistant", content, tool_calls? }` (strips `usage` & `metrics`)
   - `toolResult` → `{ role: "tool", tool_call_id, content }`
   - `compactionSummary` → `{ role: "user", content: "<context summary>" }`
   - `custom` entries with `displayOnly: true` (or not marked `includeInLlm`) are stripped so UI-only annotations never pollute the prompt.

---

## 5. Event Lifecycle (Agent Core → SSE)

Every run emits a single deterministic sequence of typed events consumed identically by the HTTP SSE stream, the **Q** web UI (`public/js/`), and the terminal CLI (`src/cli.js`):

```mermaid
sequenceDiagram
  autonumber
  participant C as "Client (Q UI / CLI)"
  participant RT as "AgentRuntime"
  participant L as "agentLoop"
  participant M as "ModelClient"
  participant T as "ToolRegistry"

  C->>RT: "POST /api/chat/stream (message)"
  RT->>L: "agentLoop(prompts, context, config, signal, emit)"
  L-->>C: "agent_start"

  loop "Each Turn (up to MAX_TOOL_ROUNDS)"
    L-->>C: "turn_start (round)"
    L-->>C: "message_start (assistant)"
    L->>M: "stream(convertToLlm(transformContext(messages)))"
    M-->>L: "text_delta / toolcall_delta"
    L-->>C: "message_update (assistantMessageEvent)"
    M-->>L: "done (message, usage)"
    L-->>C: "message_end (assistant, metrics)"

    opt "Model returned toolCalls"
      loop "Each toolCall"
        L-->>C: "tool_execution_start (toolCallId, toolName, args)"
        L->>T: "execute(name, args, { signal, onUpdate, cwd })"
        T-->>L: "partialResult -> tool_execution_update"
        T-->>L: "{ content, details, isError }"
        L-->>C: "tool_execution_end (isError, result)"
      end
    end
    L-->>C: "turn_end (round)"
  end

  L-->>C: "agent_end (metrics)"
  RT-->>C: "done (answer, toolRounds, usage, metrics, sessionId, leafId)"
```

---

## 6. Dual Queues: Steering vs. Follow-Up

The loop distinguishes two user-input queues during an active run:

- **`steering` (`POST /api/chat/steer`)**: Interrupts mid-run to redirect the agent. Checked before each model call and **after every individual tool execution**. If steering arrives during a multi-tool batch, remaining tool calls are skipped with `isError: true` (`"Skipped due to queued user steering."`), the steering message is injected immediately, and a new turn begins.
- **`followUp` (`POST /api/chat/followup`)**: Waits patiently until the current turn finishes with no tool calls and no pending steering, then injects the queued message as a continuation turn before the agent goes idle.

```mermaid
flowchart TD
  Start["Turn Start"] --> DrainS1["Drain steering queue"]
  DrainS1 --> CallModel["Call ModelClient.stream()"]
  CallModel --> HasTools{"Has toolCalls?"}

  HasTools -- "Yes" --> ExecTool["Execute next toolCall"]
  ExecTool --> CheckAbort{"AbortSignal triggered?"}
  CheckAbort -- "Yes" --> EndAbort["Emit turn_end & agent_end (aborted)"]
  CheckAbort -- "No" --> CheckSteer{"Steering queued?"}
  CheckSteer -- "Yes" --> SkipRest["Skip remaining toolCalls (isError: true)"]
  SkipRest --> TurnEndS["Emit turn_end"]
  TurnEndS --> Start
  CheckSteer -- "No" --> MoreTools{"More toolCalls?"}
  MoreTools -- "Yes" --> ExecTool
  MoreTools -- "No" --> TurnEndT["Emit turn_end"]
  TurnEndT --> Start

  HasTools -- "No" --> CheckSteer2{"Steering queued?"}
  CheckSteer2 -- "Yes" --> TurnEndS
  CheckSteer2 -- "No" --> CheckFU{"Follow-up queued?"}
  CheckFU -- "Yes" --> DrainFU["Drain followUp queue"]
  DrainFU --> TurnEndFU["Emit turn_end"]
  TurnEndFU --> Start
  CheckFU -- "No" --> EndDone["Emit turn_end & agent_end"]
```

---

## 7. Append-Only JSONL Session Tree, Branching & Compaction

Each session file (`.agent-sessions/<safeId>.jsonl`) follows a pi v3 append-only JSONL format:

- Line 1 (header): `{ "type": "session", "version": 3, "id": "...", "createdAt": "...", "cwd": "..." }`
- Subsequent lines (entries): `{ "id": "...", "parentId": "...", "type": "message|compaction|branch_summary|label|custom", "timestamp": "..." }`

Because entries are immutable and linked via `parentId`, switching branches never deletes history:

```mermaid
flowchart TD
  H["Header (version: 3)"] --> U1["e1: user 'Inspect repo'"]
  U1 --> A1["e2: assistant (toolCalls: read)"]
  A1 --> T1["e3: toolResult (read)"]
  T1 --> A2["e4: assistant 'Summary...'"]

  A2 --> U2a["e5: user 'Option A'"]
  U2a --> A3a["e6: assistant 'Plan A...' (Branch A)"]

  A2 --> U2b["e7: user 'Option B'"]
  U2b --> A3b["e8: assistant 'Plan B...'"]
  A3b --> C1["e9: compaction (firstKeptEntryId: e7, summary)"]
  C1 --> U3["e10: user 'Add fork API' (active leafId)"]

  L1["label 'baseline' -> targetId: e4 (does not move leafId)"] -.-> A2
```

- **Active branch (`getBranch(leafId)`)**: Walks `parentId` from `leafId` back to the root.
- **Branching (`POST /api/sessions/:id/branch`)**: Moves `leafId` to any existing entry ID without discarding sibling branches.
- **Forking (`POST /api/sessions/:id/fork`)**: Extracts the ancestor path up to `entryId` into a brand-new session ID with a fresh header.
- **Compaction (`POST /api/sessions/:id/compact`)**: Picks a safe `firstKeptEntryId` at a turn boundary (never splitting an `assistant.toolCalls` from its `toolResult`s), appends a `compaction` entry with a deterministic summary, and lets `buildContext()` emit `[compactionSummary, ...keptTail]`.
- **Legacy migration**: `SessionTree.fromLegacyMessages()` converts old flat `{ role, content, tool_calls, tool_call_id }` arrays into valid linear trees without losing tool pairs.

---

## 8. Q UI Architecture (Official `pi-web` Parity)

The frontend (`public/`) mirrors the clean flat single-sidebar feel of official `pi-web`:

- **Single `.left-dock`** with brand header (`Q`), horizontal icon nav strip (`Sessions` / `Explorer` / `Git` / `Tools` / `Search`), and compact footer (settings + dark/light theme toggle).
- **`52px` topbar** displaying session title, clickable `workspaceRoot` path, and 5 icon-only buttons (`Compact`, `Tree`, `Terminal`, `Inspector`, `Reset`).
- **Editorial chat stage** with `Thought ›` shimmer, inline Artifact cards, grouped tool execution timeline, compact icon-only hover actions, and tabular-nums `.message-metrics` footer (`TTFT`, `TPS`, provider `cache %`, tokens, duration, tool rounds).
- **Composer footer** with upward-opening model selector (`#model-pill`) and `%/128k` context progress bar.
- **Right Inspector Dock** (code preview, colored Git diff, session tree, SVG telemetry dashboard, context/skills) and **Bottom Terminal Drawer**.

---

## 9. CS2 Demo Dual-Engine Pipeline & Security

`src/cs-demo/` adds an end-to-end CS2 `.dem` highlight parser and renderer accessible via **7 `cs_demo_*` agent tools** (plus `skills/cs-demo-editor/SKILL.md`), the standalone CLI (`scripts/cs-demo.js`), and the lazy **Demo** Inspector tab (`public/js/cs-demo-studio.js` over `/api/cs-demo/*`):

```mermaid
flowchart LR
  Src["demos/*.dem or Steam replays/*.dem (read-only)"] --> Parse["parser.js (LRU cache)"]
  Parse --> HL["highlights.js (multi-kill / clutch storyboard)"]
  HL --> Choice{"engine"}
  Choice -- "radar (default)" --> Radar["radar-renderer.js (official PNG + libass + NVENC/x264)"]
  Choice -- "hlae (3D)" --> HLAE["hlae-renderer.js (-insecure + USRLOCALCSGO + mirv_cmd)"]
  Radar --> Out["renders/*.mp4 + thumb + storyboard.json"]
  HLAE --> Out
  Out --> Probe["ffprobe / cs_demo_probe"]
  Out --> Media["GET /api/cs-demo/media/:file (HTTP 206 Range)"]
```

### CS2 Demo Security Boundaries

- **VAC safety (`hlae`)**: Every generated CS2/HLAE launch plan enforces `-insecure` and isolates user config under `USRLOCALCSGO`, checks `cs2Running`, and requires explicit dry-run review (`cs_demo_render_plan` / `POST /api/cs-demo/plan`).
- **Strict filesystem containment**: Demo inputs are restricted to workspace `demos/*.dem` or discovered Steam `replays/` entries (never written). Video probing and media streaming are restricted via `realpathSync` strictly inside `renders/` with allowed extensions only (`.mp4`, `.jpg`, `.jpeg`, `.json`). Raw traversal checks run against `req.url` before `URL` normalization collapses `..`.
- **Safe Range streaming**: `GET|HEAD /api/cs-demo/media/:file` serves `206 Partial Content` for valid byte ranges, returns `416` on invalid/unsatisfiable ranges, sets `X-Content-Type-Options: nosniff`, and destroys streams on client disconnect.
- **No scraping / bot-gate bypass**: Users supply their own `.dem` files (from CS2/Steam, 5E, Perfect World, or FACEIT); anti-bot-protected sites like HLTV are never scraped.

---

## 10. Security & Testing

- **Path traversal protection**: `src/server.js` inspects the raw request path before `new URL()` normalization, allows only `/`, `/favicon.ico` (`204`), `/public/*`, and direct assets resolving strictly inside `public/` (`resolved.startsWith(publicRoot + path.sep)`). Traversal sequences (`..`, `%2e%2e`, `%5c`, `\0`, double-encoded dots) return `403`. JSON bodies are capped at 1 MB (`413`).
- **Session ID sanitization**: `JsonlSessionStore` sanitizes IDs before composing `.jsonl` filenames so traversal segments cannot escape `SESSION_DIR`.
- **Workspace API guards**: `src/runtime/workbench-api.js` enforces strict containment inside `workspaceRoot` for file tree, file preview, search, Git diff, and terminal `cwdRel`.
- **Read-only SQLite**: `sqlite_query` executes strictly read-only queries via `node:sqlite`.
- **Zero-dependency test suite (`npm.cmd test`)**: Built on Node's native `node:test` + `node:assert/strict` with a scripted `test/mock-model.js` provider, `os.tmpdir()` isolation, and ephemeral server ports (`server.listen(0)`). Requires no API keys or external database.
- **Self-contained smoke check (`npm.cmd run smoke`)**: Boots `createAppServer()` with a mock model and verifies health, tools, sessions, chat, SSE streaming, tree/compact/fork, and path traversal defenses end to end.
