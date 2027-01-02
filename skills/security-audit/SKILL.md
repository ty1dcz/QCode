---
name: security-audit
description: Audit web and Node.js projects for path traversal, SSRF, XSS, command injection, secret hygiene, and SQLite safety.
---

# Web & Node.js Security Audit

Use this workflow when asked to audit a codebase, server route, tool handler, or PR for security vulnerabilities.

## 1. Map the Attack Surface
- Use `list_files` and `search_files` to locate trust boundaries: HTTP route handlers, static file servers, file-system helpers, outbound `fetch`/HTTP clients, subprocess invocations, SQLite queries, and HTML/DOM rendering.
- Trace untrusted inputs (query params, path params, request bodies, headers, uploaded filenames, environment/config overrides, and LLM/tool arguments) from entry point to dangerous sink.
- Read full functions with `read` around each sink so validation helpers, middleware, and error paths are checked in context.

## 2. Audit Core Vulnerability Classes

### Path Traversal & Static File Serving
- Verify that user-supplied paths are decoded (once, rejecting invalid `%` sequences and `\0` null bytes) **before** normalization and boundary checks.
- Confirm containment uses canonical paths (`fs.realpathSync` / `fs.promises.realpath`) plus `path.relative(root, target)` (checking `!rel.startsWith('..') && !path.isAbsolute(rel)`), preventing `..` traversal, sibling-prefix bypasses (`/app/public-secret` vs `/app/public`), and symlink escapes.
- Ensure static servers strictly serve from their designated root (e.g., `public/`) and reject dotfiles or hidden config files if unintended.

### SSRF (Server-Side Request Forgery)
- Check any outbound `fetch`, `http.request`, or URL-fetching tool driven by user or remote input.
- Enforce an explicit protocol allowlist (`https:` / `http:` only; block `file:`, `gopher:`, `data:`).
- Block loopback (`127.0.0.0/8`, `::1`), link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), private RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), CGNAT (`100.64.0.0/10`), and IPv6 ULA/mapped IPv4 addresses.
- Watch for DNS rebinding and HTTP redirects: validate resolved IP addresses before connecting and disable automatic redirects (or re-validate every `Location` hop).

### XSS (Cross-Site Scripting) & Browser Context
- Check server-rendered HTML and client DOM code (`public/`) for raw interpolation into `innerHTML`, `outerHTML`, `document.write`, `insertAdjacentHTML`, or template strings.
- Prefer `textContent` / `createTextNode` or strict HTML entity escaping (`&`, `<`, `>`, `"`, `'`).
- Validate user-controlled `href` / `src` attributes against safe schemes (`https:`, `http:`, relative paths) to block `javascript:` and `data:text/html` URIs.
- Inspect `eval`, `new Function`, dynamic `<script>` injection, `postMessage` handlers (missing `event.origin` checks), CSP headers, and cookie flags (`HttpOnly`, `Secure`, `SameSite`).

### Command Injection
- Search for `child_process` (`exec`, `execSync`, `spawn`, `spawnSync`, `execFile`) and shell invocation helpers.
- Flag string interpolation into shell commands or `shell: true` with untrusted arguments; require `execFile` / `spawn` with `shell: false` and explicit argument arrays.
- Where shell execution is unavoidable, verify strict argument allowlisting, quoting/escaping for the target shell (POSIX vs Windows PowerShell/CMD), and rejection of command separators (`;`, `|`, `&`, `` ` ``, `$()`, newlines).

### Secret Hygiene
- Search for hardcoded API keys, tokens, passwords, private keys, connection strings, and `.env` references in tracked source, tests, fixtures, and client-side `public/` bundles.
- Check error handlers, debug logs, and HTTP responses to confirm stack traces, `process.env`, bearer headers, and local absolute filesystem paths are not leaked to callers.
- Verify `.gitignore` excludes `.env`, session/database artifacts, and local credential files.

### SQLite Safety
- Inspect all `node:sqlite` / SQLite calls for string concatenation or template interpolation in SQL statements; require bound parameters (`?`, `$name`, `@name`).
- Verify that read-only endpoints or tools (like `sqlite_query`) enforce read-only execution (read-only connection/pragma, single-statement restriction, or strict statement allowlist) so `ATTACH`, `PRAGMA`, `INSERT`, `UPDATE`, `DELETE`, or `DROP` cannot slip through.
- Check dynamic `ORDER BY`, column, or table names against explicit allowlists, and ensure FTS5 `MATCH` user queries are sanitized/quoted against syntax errors or operator abuse.

## 3. Report Findings Clearly
- Present findings ordered by severity: **`critical`**, **`high`**, **`medium`**, **`low`**.
- For each finding, include:
  - Exact file path and line range
  - Vulnerable code pattern and concrete exploit / failure scenario
  - Minimal, idiomatic remediation matching the repo's architecture (e.g., zero extra dependencies)
- Summarize audited areas that passed cleanly and note any unverified paths or test gaps.
