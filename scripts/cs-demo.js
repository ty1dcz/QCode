#!/usr/bin/env node
/**
 * Standalone CLI for the CS2 Demo Agent pipeline.
 *
 * Usage:
 *   node scripts/cs-demo.js env [--json]
 *   node scripts/cs-demo.js list [--json]
 *   node scripts/cs-demo.js bgm [--json]
 *   node scripts/cs-demo.js compose-bgm [--style epic|phonk|trap|synthwave|cinematic|rock|auto] [--bpm N] [--key D] [--scale minor] [--duration SEC] [--demo <demo>] [--player X] [--min-kills N] [--types ...] [--title "..."] [--seed X] [--no-sync-kills] [--out name.wav] [--json]
 *   node scripts/cs-demo.js apply-bgm <video.mp4> --bgm <compose|preset|file> [--bgm-style ...] [--bgm-bpm N] [--bgm-key X] [--bgm-volume 0..1] [--no-duck] [--out name.mp4] [--json]
 *   node scripts/cs-demo.js analyze <demo> [--json]
 *   node scripts/cs-demo.js highlights <demo> [--player X] [--min-kills N] [--max-clips N] [--types a,b] [--json]
 *   node scripts/cs-demo.js plan <demo> [--engine hlae|radar|auto] [--player X] [--min-kills N] [--max-clips N] [--json]
 *   node scripts/cs-demo.js render <demo> [--engine radar|hlae|auto] [--player X] [--min-kills N] [--max-clips N] [--width N] [--height N] [--fps N] [--out name.mp4] [--json]
 *   node scripts/cs-demo.js probe <video.mp4> [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeStoryboardForBgm,
  applyBgmToRenderedVideo,
  buildStoryboard,
  composeOriginalBgm,
  detectCsDemoEnv,
  detectHighlights,
  listAvailableDemos,
  listAvailableBgms,
  listBgmComposeStyles,
  parseDemoSummary,
  probeVideo,
  renderHighlightReel,
  saveComposedBgm,
} from '../src/cs-demo/index.js';

/**
 * Parse positional arguments and `--flag value` / `--flag=value` options.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const positionals = [];
  /** @type {Record<string, string | boolean>} */
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positionals.push(token);
  }

  return { positionals, flags };
}

function parseIntFlag(value, fallback) {
  if (value === undefined || value === true || value === '') return fallback;
  const num = Number.parseInt(String(value), 10);
  return Number.isFinite(num) ? num : fallback;
}

function parseFloatFlag(value, fallback) {
  if (value === undefined || value === true || value === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function parseTypesFlag(value) {
  if (!value || value === true) return undefined;
  const list = String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function formatDuration(sec) {
  const total = Math.max(0, Number(sec) || 0);
  const mins = Math.floor(total / 60);
  const rem = total - mins * 60;
  return mins > 0 ? `${mins}m ${rem.toFixed(1)}s` : `${rem.toFixed(2)}s`;
}

function resolveDemoArg(input, workspaceRoot) {
  if (!input) {
    throw new Error('Missing <demo> argument. Run `node scripts/cs-demo.js list` to see available demos.');
  }
  if (path.isAbsolute(input)) return input;
  const demos = listAvailableDemos({ workspaceRoot });
  const match = demos.find(
    (d) => d.id === input || d.name.toLowerCase() === path.basename(input).toLowerCase(),
  );
  if (match) return match.path;
  return path.resolve(workspaceRoot, input);
}

function resolveVideoArg(input, workspaceRoot) {
  if (!input) {
    throw new Error('Missing <video.mp4> argument.');
  }
  if (path.isAbsolute(input)) return input;
  const direct = path.resolve(workspaceRoot, input);
  if (fs.existsSync(direct)) return direct;
  const inRenders = path.resolve(workspaceRoot, 'renders', input);
  if (fs.existsSync(inRenders)) return inRenders;
  return direct;
}

function collectBgmFlags(flags) {
  const bgmBpm = flags['bgm-bpm'] !== undefined ? parseFloatFlag(flags['bgm-bpm'], undefined) : undefined;
  return {
    ...(typeof flags.bgm === 'string' ? { bgm: flags.bgm } : {}),
    ...(typeof flags['bgm-style'] === 'string' ? { bgmStyle: flags['bgm-style'] } : {}),
    ...(bgmBpm !== undefined ? { bgmBpm } : {}),
    ...(typeof flags['bgm-key'] === 'string' ? { bgmKey: flags['bgm-key'] } : {}),
    ...(typeof flags['bgm-scale'] === 'string' ? { bgmScale: flags['bgm-scale'] } : {}),
    ...(typeof flags['bgm-title'] === 'string' ? { bgmTitle: flags['bgm-title'] } : {}),
    ...(flags['bgm-volume'] !== undefined ? { bgmVolume: parseFloatFlag(flags['bgm-volume'], 0.25) } : {}),
    ...(flags['no-duck'] ? { bgmDucking: false } : {}),
  };
}

function printUsage() {
  console.log([
    'CS2 Demo Agent CLI',
    '',
    'Commands:',
    '  env                                       Show detected FFmpeg/ffprobe/encoders/CS2/HLAE/demoparser2 status',
    '  list                                      List available .dem replays in demos/ and Steam replays/',
    '  bgm                                       List built-in BGM presets, compose styles, and local tracks in bgm/',
    '  compose-bgm [options]                     Compose an original kill-synced WAV track into bgm/',
    '  apply-bgm <video.mp4> --bgm <ref> [opts]  Mix/replace BGM on an already-rendered MP4 inside renders/',
    '  analyze <demo>                            Parse match header, score, rounds, and scoreboard',
    '  highlights <demo> [options]               Detect & rank highlight clips',
    '  plan <demo> [--engine hlae|radar|auto]    Dry-run storyboard + HLAE -insecure launch preview',
    '  render <demo> [--engine radar|hlae|auto]  Render highlight reel MP4 + thumbnail + storyboard',
    '  probe <video.mp4>                         Inspect video metadata via ffprobe',
    '',
    'Options:',
    '  --player <name|steamId>   Filter highlights to one player',
    '  --min-kills <N>           Minimum kills per highlight (default: 1)',
    '  --max-clips <N>           Maximum clips to select (default: 8 for highlights, 6 for plan/render)',
    '  --types <a,b,c>           Filter tags (e.g. ace,4k,3k,clutch,smoke,wallbang,noscope,knife)',
    '  --engine <hlae|radar|auto>  Default: hlae (real first-person CS2 3D POV)',
    '  --width <N> --height <N>  Output resolution (default: 1280x720)',
    '  --fps <N>                 Output frame rate (default: 30)',
    '  --pre-roll <sec>          Seconds before first kill (default: 4)',
    '  --post-roll <sec>         Seconds after last kill (default: 3)',
    '  --split-gap <sec>         Split wide multi-kill rounds when gap > N sec (auto: 12 for 4K/5K/ACE)',
    '  --bgm <compose|preset|file|none>  BGM source: compose, preset (pulse|cinematic|tense|auto|none), or file in bgm/',
    '  --bgm-style <style>       Compose style for plan/render/apply-bgm (epic|phonk|trap|synthwave|cinematic|rock|auto)',
    '  --bgm-bpm <N>             Override composed BGM BPM (70..180) for plan/render/apply-bgm',
    '  --bgm-key <key>           Override composed BGM musical key (e.g. D, Am, F#) for plan/render/apply-bgm',
    '  --bgm-scale <scale>       Override composed BGM scale (e.g. minor, phrygian) for plan/render/apply-bgm',
    '  --bgm-title <title>       Title metadata for composed BGM in plan/render/apply-bgm',
    '  --bgm-seed <val>          Seed for composed BGM in apply-bgm',
    '  --bgm-volume <0..1>       BGM mix volume (default: 0.25)',
    '  --no-duck                 Disable automatic BGM ducking during action audio',
    '  --style <style>           compose-bgm style (epic|phonk|trap|synthwave|cinematic|rock|auto)',
    '  --bpm <N>                 compose-bgm tempo (70..180)',
    '  --key <key>               compose-bgm musical key (e.g. D)',
    '  --scale <scale>           compose-bgm scale (e.g. minor)',
    '  --duration <sec>          compose-bgm duration in seconds',
    '  --demo <demo>             compose-bgm demo to analyze for duration and kill timestamps',
    '  --title <text>            compose-bgm track title',
    '  --seed <val>              compose-bgm deterministic seed',
    '  --no-sync-kills           compose-bgm without kill-timestamp accent sync',
    '  --out <name>              Output file name (in renders/ for render/apply-bgm, in bgm/ for compose-bgm)',
    '  --workspace <dir>         Workspace root override (default: cwd)',
    '  --json                    Print structured JSON output',
  ].join('\n'));
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = String(positionals[0] || '').toLowerCase();
  const asJson = Boolean(flags.json);
  const workspaceRoot = path.resolve(typeof flags.workspace === 'string' ? flags.workspace : process.cwd());

  if (!command || flags.help) {
    printUsage();
    return;
  }

  const controller = new AbortController();
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
    controller.abort();
  };
  process.once('SIGINT', onSigint);

  try {
    switch (command) {
      case 'env': {
        const env = detectCsDemoEnv({ workspaceRoot, forceRefresh: true });
        if (asJson) {
          console.log(JSON.stringify(env, null, 2));
          return;
        }
        console.log(`Workspace:   ${env.workspaceRoot}`);
        console.log(`FFmpeg:      ${env.ffmpeg.available ? env.ffmpeg.path : 'MISSING'}${env.ffmpeg.hasLibass ? ' (libass)' : ''}`);
        console.log(`ffprobe:     ${env.ffprobe.available ? env.ffprobe.path : 'MISSING'}`);
        console.log(`Encoders:    ${env.encoders.list.join(', ') || 'none'} (best: ${env.bestEncoder})`);
        console.log(`demoparser2: ${env.demoparser.available ? `v${env.demoparser.version || 'unknown'}` : `MISSING (${env.demoparser.error})`}`);
        console.log(`CS2:         ${env.cs2.available ? env.cs2.path : 'MISSING'} (running: ${env.cs2Running ? 'YES' : 'no'})`);
        console.log(`HLAE:        ${env.hlae.available ? `${env.hlae.path} + ${env.hlae.hookDllPath}` : 'MISSING'}`);
        console.log(`Radars:      ${env.radars.count} PNGs (${env.radars.maps.join(', ') || 'none'})`);
        return;
      }

      case 'list': {
        const demos = listAvailableDemos({ workspaceRoot });
        if (asJson) {
          console.log(JSON.stringify({ demos }, null, 2));
          return;
        }
        if (demos.length === 0) {
          console.log('No .dem files found in demos/ or Steam replays/.');
          return;
        }
        for (const demo of demos) {
          const when = new Date(demo.mtimeMs).toISOString().replace('T', ' ').slice(0, 19);
          console.log(`[${demo.source}] ${demo.name}  (${formatBytes(demo.size)}, ${when})`);
          console.log(`  ${demo.path}`);
        }
        return;
      }

      case 'analyze': {
        const demoPath = resolveDemoArg(positionals[1], workspaceRoot);
        const summary = parseDemoSummary(demoPath);
        if (asJson) {
          console.log(JSON.stringify(summary, null, 2));
          return;
        }
        console.log(`Demo:   ${summary.fileName} (${formatBytes(summary.fileSize)})`);
        console.log(`Map:    ${summary.header.mapName} | Tickrate: ${summary.header.tickrate} | Rounds: ${summary.stats.totalRounds}`);
        console.log(`Score:  CT ${summary.stats.ctScore} : ${summary.stats.tScore} T | Kills: ${summary.stats.totalKills} (HS ${summary.stats.totalHeadshots})`);
        console.log(`Server: ${summary.header.serverName}`);
        console.log('');
        console.log('Team  Player                 K/D/A       HS%    ADR    KAST   MVP');
        console.log('----  ---------------------  ----------  -----  -----  -----  ---');
        const sorted = [...summary.players].sort((a, b) => (b.kills - a.kills) || (b.damage - a.damage));
        for (const p of sorted) {
          const team = String(p.team || '?').padEnd(4);
          const name = String(p.name || p.steamId).slice(0, 21).padEnd(21);
          const kda = `${p.kills}/${p.deaths}/${p.assists}`.padEnd(10);
          const hs = `${Number(p.hsPercent ?? 0).toFixed(0)}%`.padStart(5);
          const adr = Number(p.adr ?? 0).toFixed(1).padStart(5);
          const kast = `${Number(p.kast ?? 0).toFixed(0)}%`.padStart(5);
          const mvps = String(p.mvps ?? 0).padStart(3);
          console.log(`${team}  ${name}  ${kda}  ${hs}  ${adr}  ${kast}  ${mvps}`);
        }
        return;
      }

      case 'bgm': {
        const catalog = listAvailableBgms({ workspaceRoot });
        const composeStyles = listBgmComposeStyles();
        if (asJson) {
          console.log(JSON.stringify({ ...catalog, composeStyles }, null, 2));
          return;
        }
        console.log('Built-in BGM presets:');
        for (const p of catalog.presets) {
          console.log(`  ${p.id.padEnd(10)} ${p.name} (${p.bpm} BPM) — ${p.description}`);
        }
        console.log('');
        console.log('Original BGM compose styles:');
        for (const s of composeStyles) {
          console.log(`  ${s.id.padEnd(10)} ${s.name} (${s.bpm} BPM, ${s.key} ${s.scale}) — ${s.description}`);
        }
        console.log('');
        console.log(`Local BGM tracks (${catalog.bgmDir}):`);
        if (catalog.files.length === 0) {
          console.log('  (none — drop .mp3/.wav/.m4a/.flac/.ogg/.aac files here)');
        } else {
          for (const f of catalog.files) {
            console.log(`  ${f.name}  (${formatBytes(f.sizeBytes)})`);
          }
        }
        return;
      }

      case 'compose-bgm': {
        let analysis = null;
        if (typeof flags.demo === 'string' && flags.demo.trim()) {
          const demoPath = resolveDemoArg(flags.demo, workspaceRoot);
          const parsedDemo = parseDemoSummary(demoPath);
          const minKills = parseIntFlag(flags['min-kills'], 1);
          const types = parseTypesFlag(flags.types);
          const autoSplit = minKills >= 4 || (types && types.some((t) => /^(4K|5K|ACE)$/i.test(t)));
          const splitGapSec = flags['split-gap'] !== undefined
            ? parseFloatFlag(flags['split-gap'], 0)
            : autoSplit ? 12 : 0;
          const highlights = detectHighlights(parsedDemo, {
            player: typeof flags.player === 'string' ? flags.player : undefined,
            minKills,
            maxClips: parseIntFlag(flags['max-clips'], 6),
            types,
            preRollSec: parseFloatFlag(flags['pre-roll'], 4),
            postRollSec: parseFloatFlag(flags['post-roll'], 3),
            ...(splitGapSec > 0 ? { splitGapSec } : {}),
          });
          const storyboard = buildStoryboard(parsedDemo, highlights);
          analysis = analyzeStoryboardForBgm(storyboard);
        }

        const requestedStyle = typeof flags.style === 'string' ? flags.style.trim().toLowerCase() : undefined;
        const durationSec = flags.duration !== undefined
          ? parseFloatFlag(flags.duration, undefined)
          : analysis?.durationSec;
        const bpm = flags.bpm !== undefined ? parseFloatFlag(flags.bpm, undefined) : undefined;
        const syncKills = !flags['no-sync-kills'];
        const resolvedStyle = requestedStyle && requestedStyle !== 'auto'
          ? requestedStyle
          : (analysis?.recommendedStyle || requestedStyle || 'auto');

        const composed = await composeOriginalBgm({
          style: resolvedStyle,
          ...(bpm !== undefined ? { bpm } : {}),
          ...(typeof flags.key === 'string' ? { key: flags.key } : {}),
          ...(typeof flags.scale === 'string' ? { scale: flags.scale } : {}),
          ...(durationSec !== undefined ? { durationSec } : {}),
          ...(analysis?.killTimestampsSec ? { killTimestampsSec: analysis.killTimestampsSec } : {}),
          ...(typeof flags.title === 'string' ? { title: flags.title } : {}),
          ...(typeof flags.seed === 'string' ? { seed: flags.seed } : {}),
          syncKills,
        });

        const saved = await saveComposedBgm({
          workspaceRoot,
          ...(typeof flags.out === 'string' ? { fileName: flags.out } : {}),
          wavBuffer: composed.wavBuffer,
        });

        if (asJson) {
          console.log(JSON.stringify({
            ok: true,
            file: saved,
            durationSec: composed.durationSec,
            sampleRate: composed.sampleRate,
            channels: composed.channels,
            score: composed.score,
            ...(analysis ? { analysis } : {}),
          }, null, 2));
          return;
        }
        console.log(`Composed: ${saved.path}`);
        console.log(`File:     ${saved.name} (${formatBytes(saved.sizeBytes)}) | Duration: ${formatDuration(composed.durationSec)}`);
        console.log(`Audio:    ${composed.sampleRate} Hz, ${composed.channels} ch | Sync kills: ${syncKills ? 'on' : 'off'}`);
        if (composed.score) {
          const s = composed.score;
          const details = [s.title, s.style, s.bpm ? `${s.bpm} BPM` : '', [s.key, s.scale].filter(Boolean).join(' ')].filter(Boolean).join(' | ');
          if (details) console.log(`Score:    ${details}`);
        }
        if (analysis?.summary) {
          console.log(`Analysis: ${analysis.summary}`);
        }
        return;
      }

      case 'apply-bgm': {
        const videoPath = resolveVideoArg(positionals[1], workspaceRoot);
        if (typeof flags.bgm !== 'string' || !flags.bgm.trim()) {
          throw new Error('Missing --bgm <compose|preset|file> argument.');
        }
        const env = detectCsDemoEnv({ workspaceRoot });
        const bgmOpts = collectBgmFlags(flags);
        const result = await applyBgmToRenderedVideo({
          videoPath,
          ...(typeof flags.out === 'string' ? { outputName: flags.out } : {}),
          ...bgmOpts,
          ...(typeof flags['bgm-seed'] === 'string' ? { bgmSeed: flags['bgm-seed'] } : {}),
          bgm: flags.bgm.trim(),
          workspaceRoot,
          ...(env.ffmpeg?.path ? { ffmpegPath: env.ffmpeg.path } : {}),
          ...(env.ffprobe?.path ? { ffprobePath: env.ffprobe.path } : {}),
          signal: controller.signal,
        });
        if (asJson) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(`Output:     ${result.outputPath}`);
        console.log(`URL:        ${result.outputUrl}`);
        console.log(`Duration:   ${formatDuration(result.durationSec)} | Size: ${formatBytes(result.sizeBytes)}`);
        if (result.bgm) {
          console.log(`BGM:        ${result.bgm.name || result.bgm.mode || flags.bgm}${result.bgm.volume !== undefined ? ` @ ${Math.round(result.bgm.volume * 100)}%` : ''}${result.bgm.ducking ? ' (ducking)' : ''}`);
        }
        if (result.storyboardPath) {
          console.log(`Storyboard: ${result.storyboardPath}`);
        }
        return;
      }

      case 'highlights': {
        const demoPath = resolveDemoArg(positionals[1], workspaceRoot);
        const parsedDemo = parseDemoSummary(demoPath);
        const minKills = parseIntFlag(flags['min-kills'], 1);
        const types = parseTypesFlag(flags.types);
        const autoSplit = minKills >= 4 || (types && types.some((t) => /^(4K|5K|ACE)$/i.test(t)));
        const splitGapSec = flags['split-gap'] !== undefined
          ? parseFloatFlag(flags['split-gap'], 0)
          : autoSplit ? 12 : 0;
        const highlights = detectHighlights(parsedDemo, {
          player: typeof flags.player === 'string' ? flags.player : undefined,
          minKills,
          maxClips: parseIntFlag(flags['max-clips'], 8),
          types,
          preRollSec: parseFloatFlag(flags['pre-roll'], 4),
          postRollSec: parseFloatFlag(flags['post-roll'], 3),
          ...(splitGapSec > 0 ? { splitGapSec } : {}),
        });
        if (asJson) {
          console.log(JSON.stringify({ mapName: parsedDemo.header.mapName, ...highlights }, null, 2));
          return;
        }
        console.log(`Map: ${parsedDemo.header.mapName} | Selected ${highlights.summary.selectedCount}/${highlights.summary.totalCandidates} highlights (${formatDuration(highlights.summary.totalDurationSec)})`);
        for (const c of highlights.clips) {
          const tags = c.tags.length > 0 ? ` [${c.tags.join(', ')}]` : '';
          const parts = Array.isArray(c.segments) && c.segments.length > 1 ? `, ${c.segments.length} parts` : '';
          console.log(`#${c.rank}  R${String(c.roundNum).padEnd(2)}  ${c.title}  (score ${c.score}, ${c.durationSec.toFixed(1)}s${parts}, ticks ${c.startTick}..${c.endTick})${tags}`);
        }
        return;
      }

      case 'plan': {
        const demoPath = resolveDemoArg(positionals[1], workspaceRoot);
        const plan = await renderHighlightReel({
          demoPath,
          workspaceRoot,
          trustedPath: true,
          engine: typeof flags.engine === 'string' ? flags.engine : 'hlae',
          player: typeof flags.player === 'string' ? flags.player : undefined,
          minKills: parseIntFlag(flags['min-kills'], 1),
          maxClips: parseIntFlag(flags['max-clips'], 6),
          types: parseTypesFlag(flags.types),
          width: parseIntFlag(flags.width, 1280),
          height: parseIntFlag(flags.height, 720),
          fps: parseIntFlag(flags.fps, 30),
          preRollSec: parseFloatFlag(flags['pre-roll'], 4),
          postRollSec: parseFloatFlag(flags['post-roll'], 3),
          ...(flags['split-gap'] !== undefined ? { splitGapSec: parseFloatFlag(flags['split-gap'], 0) } : {}),
          ...collectBgmFlags(flags),
          dryRun: true,
          signal: controller.signal,
        });
        if (asJson) {
          console.log(JSON.stringify(plan, null, 2));
          return;
        }
        console.log(`Plan (${plan.engine}, ${plan.encoder}, ${plan.width}x${plan.height} @ ${plan.fps}fps)`);
        console.log(`Demo: ${plan.demoName} (${plan.mapName})${plan.bgm && plan.bgm.mode !== 'none' ? ` | BGM: ${plan.bgm.name} @ ${Math.round((plan.bgm.volume ?? 0.25) * 100)}%` : ''}`);
        console.log(`Clips: ${plan.clips.length} | Total: ${formatDuration(plan.highlights.summary.totalDurationSec)}`);
        for (const c of plan.clips) {
          const parts = Array.isArray(c.segments) && c.segments.length > 1 ? `, ${c.segments.length} parts` : '';
          console.log(`  #${c.rank}  ${c.title}  (${c.durationSec.toFixed(1)}s${parts}, score ${c.score})`);
        }
        if (plan.hlaePlan?.clips?.[0]) {
          const first = plan.hlaePlan.clips[0];
          console.log('');
          console.log(`First clip HLAE VAC-safe launch command (mode: ${first.mode || 'legacy'}, -insecure enforced):`);
          console.log(first.launchCommand);
          if (first.commandsXml) {
            console.log('');
            console.log('First clip mirv_cmd XML preview:');
            console.log(first.commandsXml);
          }
          if (first.cfgText) {
            console.log('');
            console.log('First clip .cfg preview:');
            console.log(first.cfgText);
          }
        }
        return;
      }

      case 'render': {
        const demoPath = resolveDemoArg(positionals[1], workspaceRoot);
        let lastLineLen = 0;
        const result = await renderHighlightReel({
          demoPath,
          workspaceRoot,
          trustedPath: true,
          engine: typeof flags.engine === 'string' ? flags.engine : 'hlae',
          player: typeof flags.player === 'string' ? flags.player : undefined,
          minKills: parseIntFlag(flags['min-kills'], 1),
          maxClips: parseIntFlag(flags['max-clips'], 6),
          types: parseTypesFlag(flags.types),
          width: parseIntFlag(flags.width, 1280),
          height: parseIntFlag(flags.height, 720),
          fps: parseIntFlag(flags.fps, 30),
          preRollSec: parseFloatFlag(flags['pre-roll'], 4),
          postRollSec: parseFloatFlag(flags['post-roll'], 3),
          ...(flags['split-gap'] !== undefined ? { splitGapSec: parseFloatFlag(flags['split-gap'], 0) } : {}),
          ...collectBgmFlags(flags),
          outputName: typeof flags.out === 'string' ? flags.out : undefined,
          dryRun: false,
          signal: controller.signal,
          onProgress: asJson
            ? undefined
            : (info) => {
                const line = `[${String(info.percent).padStart(3)}%] ${info.message}`;
                const padded = line.length < lastLineLen ? line + ' '.repeat(lastLineLen - line.length) : line;
                lastLineLen = line.length;
                process.stdout.write(`\r${padded}`);
              },
        });
        if (!asJson && lastLineLen > 0) process.stdout.write('\n');
        if (asJson) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(`Output:     ${result.outputPath}`);
        console.log(`Thumbnail:  ${result.thumbnailPath}`);
        console.log(`Storyboard: ${result.storyboardPath}`);
        console.log(`Engine:     ${result.engine} (${result.encoder}, ${result.concatMethod})${result.bgm?.applied ? ` | BGM: ${result.bgm.name} @ ${Math.round(result.bgm.volume * 100)}%${result.bgm.ducking ? ' (ducking)' : ''}` : ''}`);
        console.log(`Duration:   ${formatDuration(result.durationSec)} | Size: ${formatBytes(result.sizeBytes)} | Clips: ${result.clips.length}`);
        return;
      }

      case 'probe': {
        const videoArg = positionals[1];
        if (!videoArg) {
          throw new Error('Missing <video.mp4> argument.');
        }
        const env = detectCsDemoEnv({ workspaceRoot });
        const info = await probeVideo(path.resolve(videoArg), env.ffprobe?.path || undefined);
        if (asJson) {
          console.log(JSON.stringify(info, null, 2));
          return;
        }
        console.log(`File:     ${info.path}`);
        console.log(`Format:   ${info.format || 'unknown'} | Size: ${formatBytes(info.sizeBytes)} | Duration: ${formatDuration(info.durationSec)} | Bitrate: ${Math.round(info.bitRate / 1000)} kbps`);
        console.log(`Video:    ${info.video ? `${info.video.codec} ${info.video.width}x${info.video.height} @ ${info.video.fps} fps` : 'none'}`);
        console.log(`Audio:    ${info.audio ? `${info.audio.codec} ${info.audio.sampleRate} Hz ${info.audio.channels} ch` : 'none'}`);
        return;
      }

      default:
        throw new Error(`Unknown command "${command}". Run with --help for usage.`);
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
    if (interrupted) {
      process.exitCode = 130;
    }
  }
}

main().catch((err) => {
  if (err?.name === 'AbortError') {
    console.error('\nCancelled.');
    process.exitCode = 130;
  } else {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
});
