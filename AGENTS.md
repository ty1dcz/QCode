# AGENTS.md — Q

Repository instructions for coding agents working in **Q**.
This file is automatically discovered and injected into the system prompt by
`src/runtime/prompt-loader.js` (`loadContextFiles`).

## Architecture Rules

- **Strict 3-layer separation** (zero circular dependencies):
  1. `src/ai/` — LLM client, streaming SSE parser, message types, usage normalization.
  2. `src/core/` — Pure agent loop, turn-safe context transform, steering/follow-up queues, `Agent` wrapper.
  3. `src/runtime/` + `src/tools/` — Append-only local JSONL tree sessions, `AGENTS.md` prompt loader, tool registry, extension host, workbench APIs, and HTTP/CLI entrypoints.
- **No build step & zero extra dependencies**: Keep vanilla JavaScript ESM (`"type": "module"`) with JSDoc types. Do not introduce TypeScript compilation, bundlers, or external schema libraries.
- **Tool-pair invariant**: Never slice or compact messages inside an `assistant` tool-call turn. Every `toolResult` must keep its matching `assistant.toolCalls` message.
- **Local-only persistence**: Sessions, FTS5 search index, render jobs, and long-term memories are stored locally in SQLite (`.agent-data/q.db`, WAL mode via built-in `node:sqlite`), with legacy `.agent-sessions/*.jsonl` files preserved as backup (`SESSION_STORE=jsonl` fallback supported).
- **Default Output Directories**:
  - `outputs/` — Default folder for newly generated standalone files (reports, Markdown, TXT, JSON, CSV, exports) when the user does not specify an output path. Do **not** scatter generated files in the project root.
  - `renders/` — CS2 highlight videos (`.mp4`), thumbnails (`.jpg`), and companion `.storyboard.json`.
  - `bgm/` — Composed original and uploaded BGM audio tracks.
  - Only write outside these folders when the user explicitly names a target path or asks to edit existing project files.
- **Security**: Static file serving in `src/server.js` must stay strictly inside `public/`. Reject path traversal (`..`, encoded dots, null bytes). `sqlite_query` is read-only.

## Verification Commands

- Run all unit & integration tests (no API key or external services required):
  ```powershell
  npm.cmd test
  ```
- Run the self-contained HTTP/SSE/security smoke check on an ephemeral port:
  ```powershell
  npm.cmd run smoke
  ```
- Syntax check a single file:
  ```powershell
  node --check src/path/to/file.js
  ```

## Conventions

- Use `read` / `write` / `edit` for file operations (`edit` requires exact unique matches).
- Keep tool errors normalized as `{ content, details, isError: true }` instead of crashing the loop.
- Never commit `.env` or `.agent-sessions/`.
- Keep personal data, API keys, and local paths out of tracked files.
