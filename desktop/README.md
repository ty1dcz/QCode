# Q Desktop (Electron)

Isolated Electron desktop client for `d:\code\agent-practice-swarm`. It spawns the existing Node.js backend (`../src/server.js`) as a child process using the **system `node`** runtime (falling back to Electron's bundled Node via `ELECTRON_RUN_AS_NODE=1` only if `node` is not on `PATH`), so built-in `node:sqlite` (Node v26+), `pg`, and `playwright-core` all work with zero ABI friction.

## Quick Start

```powershell
cd d:\code\agent-practice-swarm\desktop
npm install
npm start
```

> On Windows PowerShell setups where `npm.ps1` is blocked by execution policy, use `npm.cmd install` and `npm.cmd start`.

What happens on launch:
1. Shows `launcher.html` immediately with live startup steps and expandable stdout/stderr logs.
2. Allocates a free ephemeral port on `127.0.0.1` (never collides with port `3000`).
3. Spawns `node ../src/server.js` with `PORT=<freePort>` and `cwd=<workspace>`.
4. Merges `.env` defaults cleanly (`process.env` > `<workspace>/.env` > `<repoRoot>/.env`).
5. Polls `GET http://127.0.0.1:<port>/api/health` until `200 OK`, then loads the app UI.
6. Shuts down the backend child tree cleanly on quit (`taskkill /T /F` on Windows, `SIGTERM`/`SIGKILL` on POSIX).

## Switching Workspaces

You can point the desktop client at any project folder in three ways:
- **Menu bar**: `File -> Choose Workspace Folder…` (`Ctrl/Cmd+O`) — restarts the backend with the new `cwd` and reloads the window.
- **CLI flag**: `npx electron . --workspace "C:\path\to\project"` (or `--workspace=...`).
- **Environment variable**: `AGENT_WORKSPACE_ROOT="C:\path\to\project" npm start`.

## Automated Smoke Test

Run an automated headless check that boots the backend on an ephemeral port using a temporary `SESSION_DIR`, verifies `/api/health` and page load in a hidden `BrowserWindow`, prints `PASS`, shuts down the backend cleanly, and exits `0`:

```powershell
npm run smoke-test
# or:
npx electron . --smoke-test
```

## Security & IPC

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`.
- External `http(s)` links open in the default OS browser via `shell.openExternal`.
- Single-instance lock enabled for interactive launches (bypassed for `--smoke-test`).
- `preload.cjs` exposes only `window.desktopAPI` with whitelisted handlers:
  - `getInfo`, `getServerUrl`, `openExternal`, `openSessionsFolder`, `selectWorkspace`, `pickFolder`, `restartServer`, `getLogs`
  - Updater: `getUpdaterState`, `saveUpdaterConfig`, `checkForUpdates`, `downloadUpdate`, `installUpdate`
  - Event listeners: `onStatus`, `onLog`, `onServerError`, `onServerReady`, `onUpdaterState`

## In-App Updates & Releasing

Current version is **`1.0.1`** (upcoming **`1.0.2`** after the current coding-agent wave). Packaged builds integrate **tokenless in-app updates** via `updater.cjs` and `electron-updater` (dev mode and `--smoke-test` disable update checks/downloads). The default feed in `package.json` (`build.publish`) targets the **public** GitHub repository `https://github.com/ty1dcz/QCode` (`private: false`), so end users do **not** need a GitHub PAT to check, download, or install updates.

### Automated Release (GitHub Actions)

`../.github/workflows/release.yml` automates Windows x64 builds and publishing on `windows-latest` with Node.js 24:
- **Triggers**: Push a `v*` tag matching `desktop/package.json` `version` (e.g. `v1.0.1`, upcoming `v1.0.2`), or run manually via `workflow_dispatch` (optional `tag` input).
- **Pipeline**: Validates `tag == v<version>`, runs `npm ci` for root and `desktop/`, executes `npm run build:installer` (allowlist staging + privacy audit + NSIS build), verifies all 3 outputs, and publishes a non-draft GitHub Release uploading:
  - `Q-Setup-<v>-x64.exe` — NSIS x64 installer
  - `Q-Setup-<v>-x64.exe.blockmap` — differential update map
  - `latest.yml` — `electron-updater` version and SHA-512 manifest

### Manual Local Release Build (`--publish never`)

`desktop/package.json` configures `electron-builder` with:

```powershell
"dist": "electron-builder --win nsis --publish never"
```

From the repository root, build a clean privacy-audited Windows installer (runs `scripts/prepare-installer.mjs` allowlist staging, then `npm --prefix desktop run dist`):

```powershell
npm.cmd run build:installer
```

This writes the same 3 required release artifacts (`Q-Setup-<v>-x64.exe`, `.blockmap`, `latest.yml`) to `desktop/dist/` (version `<v>` comes from `desktop/package.json`).

### Publishing & Client Setup

1. For automated releases, bump `desktop/package.json` (e.g. to `1.0.2`) and push the matching tag (`v1.0.2`), or trigger `workflow_dispatch`. For manual releases, create a non-draft GitHub Release on `https://github.com/ty1dcz/QCode` and upload all **3** artifacts above.
2. End users on the public `ty1dcz/QCode` feed (`private: false`) update directly with **no PAT required**. In **设置 → 软件更新**, optional configuration is only needed for private forks or custom feeds:
   - **GitHub Releases**: custom owner/repo + optional Fine-grained read-only PAT with `Contents: Read` (or `GH_TOKEN` / `GITHUB_TOKEN` env var).
   - **Generic HTTPS feed**: an `https://` URL serving `latest.yml` (loopback `http://127.0.0.1` / `localhost` allowed for local testing).
3. Any saved token is encrypted at rest with Windows DPAPI (`safeStorage`) in `.agent-data/updater-token.dpapi` and is never committed to the repository or bundled into the installer. Note that `quitAndInstall(false, true)` stops the backend child process first and runs the NSIS installer with auto-relaunch.

## Upcoming 1.0.2 Backend Capabilities

The bundled backend (`resources/app-server`) ships the following coding-agent upgrades in this wave:
- Multi-file tolerant atomic `apply_patch` tool and faster ripgrep discovery / `.gitignore`-aware fallback search.
- Project-mode deferred tool loading via the `tool_search` meta-tool (`chat` mode remains strictly 9 tools).
- Context token breakdown view (`GET /api/sessions/:id/context-breakdown`, Inspector 「上下文」 tab).
- Per-round LLM Request Trace diagnostics (`GET/DELETE /api/sessions/:id/traces`, Inspector 「统计」 tab).
- Repeated-call / error loop detection (`loop_warning` / `loop_detected`) with a one-click 「继续执行」 button.
- Persisted runtime settings (`GET/POST /api/runtime/settings`: `maxToolRounds` 10–200, `deferredToolsEnabled`).

## Packaging (`electron-builder`)

`desktop/package.json` already includes `electron-builder` (`devDependencies`), `electron-updater` (`dependencies`), and the `dist` script (`electron-builder --win nsis --publish never`).

- `files` bundles `main.cjs`, `preload.cjs`, `updater.cjs`, `launcher.html`, `icon.png`, and `package.json` inside `app.asar`.
- `extraResources` ships the privacy-audited `.pack-stage/app-server` directory generated by `../scripts/prepare-installer.mjs` (allowlisting `src`, `public`, `skills`, `extensions`, root `node_modules`, `package.json`, `package-lock.json`, and `.env.example`, with zero `.env`, databases, chats, or media files) to `resources/app-server`.
- Run `npm.cmd run build:installer` from the repository root rather than calling `electron-builder` directly so staging and the privacy audit always run first.
