---
name: cs-demo-editor
description: Analyze CS2 .dem replays, score highlights, preview dry-run storyboards or HLAE -insecure commands, render highlight MP4s, and verify output metadata with ffprobe.
---

# CS2 Demo Highlight Editor

Use this workflow whenever the user wants to inspect Counter-Strike 2 (`.dem`) replays, review match stats/scoreboard, detect highlight plays, or produce highlight videos.

## Workflow Order

1. **`cs_demo_env` — Check Readiness**
   - Confirm `ffmpeg`, `ffprobe`, hardware encoder (`h264_nvenc` / `libx264`), `@laihoe/demoparser2`, `cs2`, `hlae`, `cs2Running`, radar assets, and `bgm` (`presets`, `composeStyles`, local `files`).
   - If `ffmpeg` is missing, stop and tell the user what needs to be installed before rendering.

2. **`cs_demo_list` — Discover & Search Replays**
   - List available `.dem` files across `demos/`, Steam `replays/`, and configured Perfect World / 5E / custom directories (`CS_DEMO_DIRS` or `.agent-data/cs-demo-dirs.json`).
   - Supports SQLite metadata search (`query`, `map`, `player`, `tag`, `indexMissing: true`) and lists discoverable demo archives (`.gz`/`.zip`/`.tar.bz2`).
   - Use **`cs_demo_extract`** to safely extract a discovered archive into `demos/` (verifies `PBDEMS2`/`HL2DEMO` magic header, never modifies the source archive).
   - Always pass discovered filenames/ids or paths from `cs_demo_list`—never request arbitrary system paths.

3. **`cs_demo_analyze` — Parse Match & Scoreboard**
   - Read map name, tickrate, final score (`CT : T`), round count, bomb events, and player scoreboard (`K/D/A`, `HS%`, `ADR`, `KAST`, `MVP`).
   - Present a concise summary table before jumping to video edits.

4. **`cs_demo_highlights` — Detect & Filter Moments (or Lowlights)**
   - Score highlights across `ACE`, `4K`, `3K`, `2K`, `CLUTCH` (1vX), `ECO_WIN`, `PISTOL`, `FLASH_ASSIST`, `KNIFE`, `ZEUS`, `NOSCOPE`, `THRU_SMOKE` (`smoke`), `WALLBANG`, `AIRBORNE`, `BLIND`, `DEFUSE`, and `ENTRY`, enriched with CS2 map callouts (`callout`).
   - Pass `mode: "lowlights"` for funny fail reels (`TEAM_KILL`, `SUICIDE`, `NEAR_DEFUSE`, `TEAM_FLASH`, `WHIFF`, `TEAM_DAMAGE`, `FIRST_DEATH`).
   - For **4K / 5K / ACE requests**, pass `minKills: 4` (or `minKills: 5` / `types: ["4K","5K","ACE"]`). Wide multi-kill rounds automatically split dead-air gaps (`splitGapSec: 12`) into sequential sub-segments so **every kill** (4/4 or 5/5) is captured instead of dropped.
   - If the user did not specify which demo, check demos from `cs_demo_list` and report clearly which matches actually contain that player's 4K/5K rounds (never invent missing 5Ks).
   - Use filters when requested: `player` (exact SteamID64 or name substring), `minKills`, `maxClips`, `types`, `preRollSec`, `postRollSec`, `maxClipSec`, `maxTotalSec`, `splitGapSec`.

5. **Confirm Player, Clip Selection, Engine & BGM**
   - Before starting a long render, confirm with the user:
     - **Target player** (specific player vs all players) and clip count/IDs (e.g., 4K/5K rounds).
     - **Engine**:
       - `hlae` (default): **real first-person 3D CS2 game POV** of the target player via `AfxHookSource2.dll` (`spec_player <user_id + 1>`, `-insecure`, isolated `USRLOCALCSGO`) + FFmpeg pipe with real game audio. Confirm CS2 is closed (`cs2Running: false`) and Steam is running first.
       - `radar` (optional fallback): 2D tactical sandbox replay MP4 — use **only** when the user explicitly requests a 2D overview or when CS2/HLAE is unavailable.
     - **BGM**: `none`, **`compose`** (AI original 48 kHz stereo WAV synced with risers/sub-drops on every kill; override via `bgmStyle`, `bgmBpm`, `bgmKey`, `bgmScale`, `bgmTitle`), built-in preset (`pulse` 128 BPM, `cinematic` 100 BPM, `tense` 112 BPM — discoverable via `cs_demo_env.bgm`), or a local audio filename inside `bgm/`, plus `bgmVolume` (`0..1`, default `0.25`) and `bgmDucking` (default `true`).
     - **Quality**: default to **`1920×1080` @ `60 fps`** and `quality: "high"` (CRF/CQ 16; `"ultra"` = 13, `"standard"` = 19) for crisp footage. Optional fragmovie extras: `slowMo` (kill slow-motion in HLAE), `radarPip` (2D mini-radar PiP corner overlay in HLAE), `transition` (`none`/`fade`/`fadeblack`/`fadewhite`/`dissolve`/`wipeleft`/`circleopen`), `titleCard`, `aspect` (`16:9` or `9:16` with `verticalMode: "blur" | "crop"`), and `outputName` (basename inside `renders/`).

6. **`cs_demo_render_plan` — Dry-Run Preview**
   - Preview the storyboard, sub-segments, BGM choice (`compose`/preset/file), and EDL without writing videos or launching CS2.
   - For `engine: "hlae"`, inspect `hlaePlan` (`launchCommand`, `.cfg`, `commandsXml`, `safetyCheck`) and verify `insecureFlagPresent: true` and `sandboxedUserCfg: true` before offering a live launch.

7. **`cs_demo_render` — Render Highlight Video**
   - Execute the confirmed render into `renders/` (`radar` or `hlae`) with optional `bgm` (including `"compose"` + `bgmStyle`/`bgmBpm`/`bgmKey`/`bgmScale`/`bgmTitle`), `bgmVolume`, `bgmDucking`, and `splitGapSec`.
   - Progress streams automatically; cancellation via `AbortSignal` cleans up child processes and temp files.
   - Only pass a plain `.mp4` filename for `outputName` (no slashes or `..`).

8. **Original BGM Composition & Instant Remix**
   - **`cs_demo_compose_bgm`** — Synthesize a standalone royalty-free 48 kHz stereo WAV saved in `bgm/`. Either auto-derive style & exact kill timestamps from `demoPath` (+ `player`/`minKills`/`types`/`clipIds`/`splitGapSec`), or author your own score directly with `style`/`mood` (`epic`/`phonk`/`trap`/`synthwave`/`cinematic`/`rock`/`auto`), `bpm` (70–180), `key`, `scale`, `chordProgression`, `melodyNotes` (16th-note array with `null`/`"-"` rests), `bassNotes`, `drumDensity`, `energyCurve`, `durationSec`, `killTimestampsSec`, `syncKills`, `seed`, and `fileName`.
   - **`cs_demo_apply_bgm`** — Remix any existing `.mp4` inside `renders/` in <1s via lossless `-c:v copy` (no CS2 relaunch!). Automatically reads companion `.storyboard.json` so `bgm: "compose"` syncs risers/drops to exact kill timestamps. Accepts `videoPath`, `outputName`, `bgm`, `bgmStyle`, `bgmBpm`, `bgmKey`, `bgmScale`, `bgmTitle`, `bgmSeed`, `bgmVolume`, and `bgmDucking`.

9. **`cs_demo_probe` — Verify Final Output**
   - Run `cs_demo_probe` on the rendered `.mp4` in `renders/` to confirm non-zero duration, codec (`h264`), resolution, fps, audio stream (`aac`), and file size.
   - Report the relative path (`renders/<name>.mp4`), media URL (`/api/cs-demo/media/<name>.mp4`), probe summary, and clips included.

## Safety Rules

- **VAC Safety (MANDATORY for HLAE)**: Live HLAE rendering **must always** launch CS2 with `-insecure` (and isolated `USRLOCALCSGO`). Never suggest removing `-insecure`, adding `-secure`, or running HLAE against VAC-secured servers.
- **Do Not Interrupt Live Games**: If `cs2Running` is `true`, refuse live `hlae` rendering and ask the user to close CS2 (or offer `engine: "radar"` instead).
- **Read-Only Steam Replays**: Never move, edit, or delete files inside Steam's `replays/` folder.
- **Path Boundaries**: Demo tools only access `.dem` files inside `demos/` or discovered Steam `replays/`, and `cs_demo_probe` only inspects video files inside `renders/`.
