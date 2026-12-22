---
name: repo-tour
description: Map a Node.js repository architecture, entry points, modules, scripts, and tests using list_files, search_files, and read.
---

# Node.js Repository Tour

Use this workflow when exploring an unfamiliar repository or explaining how the codebase is organized.

## 1. Map Top-Level Structure
- Call `list_files` on the repo root to identify `package.json`, source directories (`src/`, `lib/`), `test/`, `scripts/`, and docs (`README.md`, `AGENTS.md`).
- Call `read` on `package.json` to inspect `"type"`, `"main"`, `"scripts"`, and key dependencies.

## 2. Trace Entry Points & Boundaries
- Use `read` on the main entry point(s) (e.g., `src/server.js`, `src/cli.js`, `src/index.js`).
- Use `search_files` to trace imports, exports, HTTP routes, CLI commands, and environment variables (`process.env`).
- Group files by responsibility/layer (e.g., core logic, runtime/persistence, I/O tools, UI/API).

## 3. Inspect Verification & Conventions
- Check `test/` with `list_files` and read one representative test file to see the test runner and mocking style.
- Summarize:
  1. Purpose and runtime stack
  2. Directory/layer map
  3. Main execution flow (entry point -> core -> output)
  4. Key commands (`start`, `dev`, `test`) and notable caveats
