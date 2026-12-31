import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  MAP_METADATA,
  SUPPORTED_MAPS,
  normalizeMapName,
  getMapMeta,
  formatPlaceName,
  resolveCallout,
  worldToRadar,
  resolveRadarImage,
} from '../src/cs-demo/map-data.js';
import {
  detectCsDemoEnv,
  pickBestEncoder,
  listAvailableDemos,
  listDemoArchives,
  extractDemoArchive,
} from '../src/cs-demo/deps-manager.js';
import {
  openDemoIndex,
  upsertDemoMeta,
  enrichAndSearchDemos,
} from '../src/cs-demo/demo-index.js';
import {
  parseDemoSummary,
  extractClipTicks,
} from '../src/cs-demo/parser.js';
import {
  detectHighlights,
  detectLowlights,
  buildStoryboard,
} from '../src/cs-demo/highlights.js';
import {
  resolveQualityCrf,
  buildFfmpegEncoderArgs,
  buildSandboxVideoConfig,
  buildHlaeLaunchArgs,
  buildHlaeClipConfig,
  buildMirvCmdXml,
  RecordingGate,
  renderHlaeClip,
} from '../src/cs-demo/hlae-renderer.js';
import {
  buildAssOverlay,
  renderRadarClip,
  renderMiniRadarClip,
} from '../src/cs-demo/radar-renderer.js';
import {
  BUILTIN_BGM_PRESETS,
  listAvailableBgms,
  resolveBgmSelection,
  mixBgmIntoVideo,
  applyBgmToRenderedVideo,
  probeVideo,
  extractThumbnail,
  concatClips,
  buildAtempoChain,
  computeSlowMoWindows,
  applySlowMoPostProcess,
  createRenderJobManager,
} from '../src/cs-demo/video-pipeline.js';
import {
  BGM_SAMPLE_RATE,
  listBgmComposeStyles,
  composeOriginalBgm,
  saveComposedBgm,
  analyzeStoryboardForBgm,
} from '../src/cs-demo/bgm-composer.js';
import { createCsDemoRouter } from '../src/cs-demo/http-routes.js';
import { createCsDemoPack } from '../src/tools/pack-cs-demo.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const REAL_DEMO_PATH = process.env.CS_TEST_DEMO_PATH
  ? path.resolve(process.env.CS_TEST_DEMO_PATH)
  : '';
const REAL_DEMO_PLAYER = (process.env.CS_TEST_PLAYER || '').trim();
const REAL_DEMO_ASSIST_PLAYER = (process.env.CS_TEST_ASSIST_PLAYER || '').trim();
const HAS_REAL_DEMO = Boolean(REAL_DEMO_PATH) && fs.existsSync(REAL_DEMO_PATH);

async function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makePlayers() {
  return [
    { steamId: '76561198000000001', name: 'Alpha', team: 'CT' },
    { steamId: '76561198000000002', name: 'Bravo', team: 'CT' },
    { steamId: '76561198000000003', name: 'Charlie', team: 'CT' },
    { steamId: '76561198000000004', name: 'Delta', team: 'CT' },
    { steamId: '76561198000000005', name: 'Echo', team: 'CT' },
    { steamId: '76561198000000011', name: '焰火玩家', team: 'T' },
    { steamId: '76561198000000012', name: 'T2', team: 'T' },
    { steamId: '76561198000000013', name: 'T3', team: 'T' },
    { steamId: '76561198000000014', name: 'T4', team: 'T' },
    { steamId: '76561198000000015', name: 'T5', team: 'T' },
  ];
}

function makeKill({
  tick,
  roundNum,
  attackerSteamId,
  attackerName,
  attackerTeam,
  victimSteamId,
  victimName,
  victimTeam,
  weapon = 'ak47',
  headshot = false,
  wallbang = false,
  noscope = false,
  thrusmoke = false,
  attackerblind = false,
  airborne = false,
  isTeamKill = false,
  isSuicide = false,
  isKnife = false,
  isZeus = false,
  isFirstKill = false,
  attackerX = -1000,
  attackerY = 500,
  attackerZ = 64,
  victimX = -600,
  victimY = 700,
  victimZ = 64,
}) {
  return {
    tick,
    roundNum,
    secInRound: Number(((tick % 10000) / 64).toFixed(2)),
    attackerSteamId,
    attackerName,
    attackerTeam,
    victimSteamId,
    victimName,
    victimTeam,
    assisterSteamId: null,
    assisterName: null,
    weapon,
    headshot,
    wallbang,
    penetrated: wallbang ? 1 : 0,
    noscope,
    thrusmoke,
    attackerblind,
    airborne,
    assistedflash: false,
    isTeamKill,
    isSuicide,
    isKnife,
    isZeus,
    isFirstKill,
    victimAliveAfter: 0,
    attackerX,
    attackerY,
    attackerZ,
    victimX,
    victimY,
    victimZ,
  };
}

function makeSyntheticDemo({ rounds, kills, bombEvents = [], players = makePlayers(), mapName = 'de_ancient', tickrate = 64 }) {
  return {
    demoPath: 'D:\\demos\\synthetic_test.dem',
    fileName: 'synthetic_test.dem',
    fileSize: 123456,
    header: {
      mapName,
      tickrate,
      serverName: 'Synthetic CS2',
      clientName: 'GOTV',
      playbackTicks: 100000,
      playbackTimeSec: 1562.5,
    },
    players,
    rounds,
    kills,
    grenades: [],
    bombEvents,
    stats: {
      totalRounds: rounds.filter((r) => !r.isWarmup).length,
      totalKills: kills.filter((k) => !k.isTeamKill && !k.isSuicide).length,
      totalHeadshots: kills.filter((k) => k.headshot && !k.isTeamKill && !k.isSuicide).length,
      totalDurationSec: 1562.5,
      ctScore: rounds.filter((r) => !r.isWarmup && r.winnerTeam === 'CT').length,
      tScore: rounds.filter((r) => !r.isWarmup && r.winnerTeam === 'T').length,
    },
  };
}

function ffprobeStreams(ffprobePath, filePath) {
  const out = execFileSync(
    ffprobePath,
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
    { encoding: 'utf8', windowsHide: true },
  );
  return JSON.parse(out);
}

// ---------------------------------------------------------------------------
// 1. map-data.js
// ---------------------------------------------------------------------------

describe('map-data.js', () => {
  it('exposes all 9 frozen competitive maps', () => {
    assert.ok(Object.isFrozen(MAP_METADATA));
    assert.ok(Object.isFrozen(SUPPORTED_MAPS));
    assert.equal(SUPPORTED_MAPS.length, 9);
    for (const m of [
      'de_mirage',
      'de_dust2',
      'de_inferno',
      'de_ancient',
      'de_anubis',
      'de_nuke',
      'de_vertigo',
      'de_overpass',
      'de_train',
    ]) {
      assert.ok(SUPPORTED_MAPS.includes(m), `Missing map ${m}`);
      assert.ok(Object.isFrozen(MAP_METADATA[m]));
    }
  });

  it('normalizes map names from paths, workshop prefixes, extensions, and casing', () => {
    assert.equal(normalizeMapName('  DE_ANCIENT  '), 'de_ancient');
    assert.equal(normalizeMapName('workshop/3070244462/de_mirage.bsp'), 'de_mirage');
    assert.equal(normalizeMapName('maps\\DE_NUKE.VPK'), 'de_nuke');
    assert.equal(normalizeMapName('de_train.dem'), 'de_train');
    assert.equal(normalizeMapName('de_bad!map$name'), 'de_badmapname');
    assert.equal(normalizeMapName(''), '');
    assert.equal(normalizeMapName(null), '');
    assert.equal(normalizeMapName(undefined), '');
  });

  it('resolves aliases and returns fallback metadata for unknown maps', () => {
    assert.equal(getMapMeta('ancient').name, 'de_ancient');
    assert.equal(getMapMeta('workshop/999/Mirage.bsp').name, 'de_mirage');

    const unknown = getMapMeta('de_custom_test_arena');
    assert.equal(unknown.isFallback, true);
    assert.equal(unknown.name, 'de_custom_test_arena');
    assert.equal(unknown.displayName, 'Custom Test Arena');
    assert.ok(Number.isFinite(unknown.pos_x));
    assert.ok(Number.isFinite(unknown.pos_y));
    assert.ok(unknown.scale > 0);
    assert.ok(unknown.bombSites.A && unknown.bombSites.B);

    const empty = getMapMeta('');
    assert.equal(empty.isFallback, true);
    assert.equal(empty.name, 'unknown');
  });

  it('projects world coordinates with exact linear scaling and multi-level altitude splits', () => {
    const ancient = getMapMeta('de_ancient');
    const origin = worldToRadar(ancient.pos_x, ancient.pos_y, 0, ancient, 1024);
    assert.equal(origin.px, 0);
    assert.equal(origin.py, 0);
    assert.equal(origin.level, 'upper');

    const a1024 = worldToRadar(ancient.bombSites.A.x, ancient.bombSites.A.y, ancient.bombSites.A.z, ancient, 1024);
    const a512 = worldToRadar(ancient.bombSites.A.x, ancient.bombSites.A.y, ancient.bombSites.A.z, ancient, 512);
    assert.ok(a1024.px > 0 && a1024.px < 1024);
    assert.ok(a1024.py > 0 && a1024.py < 1024);
    assert.ok(Math.abs(a512.px - a1024.px / 2) < 1e-9);
    assert.ok(Math.abs(a512.py - a1024.py / 2) < 1e-9);

    const nuke = getMapMeta('de_nuke');
    assert.equal(worldToRadar(0, 0, nuke.lowerAltitude, nuke).level, 'upper');
    assert.equal(worldToRadar(0, 0, nuke.lowerAltitude - 1, nuke).level, 'lower');
    assert.equal(worldToRadar(0, 0, nuke.lowerAltitude + 100, nuke).level, 'upper');

    const vertigo = getMapMeta('de_vertigo');
    assert.equal(worldToRadar(0, 0, vertigo.lowerAltitude, vertigo).level, 'upper');
    assert.equal(worldToRadar(0, 0, vertigo.lowerAltitude - 10, vertigo).level, 'lower');
    assert.equal(worldToRadar(0, 0, vertigo.lowerAltitude + 50, vertigo).level, 'upper');

    const train = getMapMeta('de_train');
    assert.equal(worldToRadar(0, 0, train.lowerAltitude, train).level, 'upper');
    assert.equal(worldToRadar(0, 0, train.lowerAltitude - 1, train).level, 'lower');
    assert.equal(worldToRadar(0, 0, train.lowerAltitude + 20, train).level, 'upper');

    // Accepts map name string directly too.
    const byName = worldToRadar(ancient.pos_x, ancient.pos_y, 0, 'de_ancient', 1024);
    assert.equal(byName.px, 0);
    assert.equal(byName.py, 0);
  });

  it('resolves existing workspace radar images including dual-layer de_nuke and unknown fallback', async () => {
    // Only assert against untracked local tools-bin/radars assets when present on disk.
    const localRadarsDir = path.join(REPO_ROOT, 'tools-bin', 'radars');
    if (fs.existsSync(path.join(localRadarsDir, 'de_ancient.png')) && fs.existsSync(path.join(localRadarsDir, 'de_nuke.png'))) {
      const ancient = resolveRadarImage('de_ancient', { workspaceRoot: REPO_ROOT });
      assert.equal(ancient.hasImage, true);
      assert.ok(ancient.path && fs.existsSync(ancient.path));

      const nuke = resolveRadarImage('de_nuke', { workspaceRoot: REPO_ROOT });
      assert.equal(nuke.hasImage, true);
      assert.ok(nuke.path && fs.existsSync(nuke.path));
      assert.ok(nuke.lowerPath && fs.existsSync(nuke.lowerPath));
    }

    const missing = resolveRadarImage('de_not_a_real_map_xyz', { workspaceRoot: REPO_ROOT });
    assert.equal(missing.hasImage, false);
    assert.equal(missing.path, null);

    await withTempDir('cs-map-radar-', async (tmp) => {
      const emptyRes = resolveRadarImage('de_ancient', { workspaceRoot: tmp });
      assert.equal(emptyRes.hasImage, false);
      assert.equal(emptyRes.path, null);

      const radarsDir = path.join(tmp, 'tools-bin', 'radars');
      fs.mkdirSync(radarsDir, { recursive: true });
      const upper = path.join(radarsDir, 'de_nuke.png');
      const lower = path.join(radarsDir, 'de_nuke_lower.png');
      fs.writeFileSync(upper, 'upper');
      fs.writeFileSync(lower, 'lower');

      const resolved = resolveRadarImage('de_nuke', { workspaceRoot: tmp });
      assert.equal(resolved.hasImage, true);
      assert.equal(resolved.path, path.resolve(upper));
      assert.equal(resolved.lowerPath, path.resolve(lower));
    });
  });
});

// ---------------------------------------------------------------------------
// 2. deps-manager.js
// ---------------------------------------------------------------------------

describe('deps-manager.js', () => {
  it('detectCsDemoEnv returns complete shape and honors 15s cache vs forceRefresh', () => {
    const env1 = detectCsDemoEnv({ workspaceRoot: REPO_ROOT, forceRefresh: true });
    assert.ok(env1.ffmpeg && typeof env1.ffmpeg.available === 'boolean');
    assert.ok(env1.ffprobe && typeof env1.ffprobe.available === 'boolean');
    assert.ok(env1.encoders && Array.isArray(env1.encoders.list));
    assert.equal(env1.bestEncoder, pickBestEncoder(env1));
    assert.ok(env1.cs2 && typeof env1.cs2.available === 'boolean');
    assert.ok(env1.hlae && typeof env1.hlae.available === 'boolean');
    assert.ok(env1.demoparser && typeof env1.demoparser.available === 'boolean');
    assert.equal(typeof env1.cs2Running, 'boolean');
    assert.ok(env1.directories && env1.directories.demosDir);
    assert.ok(env1.radars && typeof env1.radars.count === 'number');

    const env2 = detectCsDemoEnv({ workspaceRoot: REPO_ROOT });
    assert.equal(env2.checkedAt, env1.checkedAt);
    assert.equal(env2, env1);

    const env3 = detectCsDemoEnv({ workspaceRoot: REPO_ROOT, forceRefresh: true });
    assert.notEqual(env3, env1);
  });

  it('pickBestEncoder enforces priority nvenc > qsv > amf > libx264 across input shapes', () => {
    assert.equal(pickBestEncoder(null), 'libx264');
    assert.equal(pickBestEncoder({}), 'libx264');
    assert.equal(pickBestEncoder({ encoders: { libx264: true } }), 'libx264');
    assert.equal(pickBestEncoder({ encoders: { h264_amf: true, libx264: true } }), 'h264_amf');
    assert.equal(pickBestEncoder({ encoders: { h264_qsv: true, h264_amf: true, libx264: true } }), 'h264_qsv');
    assert.equal(pickBestEncoder({ encoders: { h264_nvenc: true, h264_qsv: true, h264_amf: true, libx264: true } }), 'h264_nvenc');
    assert.equal(pickBestEncoder({ h264_qsv: true, libx264: true }), 'h264_qsv');
    assert.equal(pickBestEncoder(['libx264', 'h264_amf']), 'h264_amf');
    assert.equal(pickBestEncoder(['hevc_nvenc']), 'libx264');
  });

  it('listAvailableDemos scans temp workspace + Steam replays, deduplicates preferring workspace, and sorts newest first', async () => {
    await withTempDir('cs-demos-test-', async (tmp) => {
      const wsDir = path.join(tmp, 'ws');
      const wsDemos = path.join(wsDir, 'demos');
      const fakeCs2Dir = path.join(tmp, 'fake-cs2');
      const fakeBin = path.join(fakeCs2Dir, 'game', 'bin', 'win64');
      const fakeReplays = path.join(fakeCs2Dir, 'game', 'csgo', 'replays');

      fs.mkdirSync(wsDemos, { recursive: true });
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.mkdirSync(fakeReplays, { recursive: true });
      fs.writeFileSync(path.join(fakeBin, 'cs2.exe'), 'dummy');

      const dupWs = path.join(wsDemos, 'match_dup.dem');
      const wsOnly = path.join(wsDemos, 'match_ws_only.DEM');
      const ignoredTxt = path.join(wsDemos, 'notes.txt');
      const dupSteam = path.join(fakeReplays, 'match_dup.dem');
      const steamOnly = path.join(fakeReplays, 'match_steam_only.dem');

      fs.writeFileSync(dupWs, 'A'.repeat(120));
      fs.writeFileSync(wsOnly, 'B'.repeat(80));
      fs.writeFileSync(ignoredTxt, 'not a demo');
      fs.writeFileSync(dupSteam, 'C'.repeat(120)); // same basename + byte size -> deduped to workspace
      fs.writeFileSync(steamOnly, 'D'.repeat(64));

      const t1 = new Date('2025-01-01T00:00:00Z');
      const t2 = new Date('2025-01-02T00:00:00Z');
      const t3 = new Date('2025-01-03T00:00:00Z');
      fs.utimesSync(dupWs, t1, t1);
      fs.utimesSync(dupSteam, t3, t3); // newer in steam, but workspace entry wins dedup
      fs.utimesSync(wsOnly, t2, t2);
      fs.utimesSync(steamOnly, t3, t3);

      const prevCs2Path = process.env.CS2_PATH;
      process.env.CS2_PATH = fakeCs2Dir;
      try {
        const wsList = listAvailableDemos({ workspaceRoot: wsDir, includeSteamReplays: false });
        assert.equal(wsList.length, 2);
        assert.deepEqual(wsList.map((d) => d.name), ['match_ws_only.DEM', 'match_dup.dem']);
        assert.ok(wsList.every((d) => d.source === 'workspace'));
        assert.ok(wsList.every((d) => /^[0-9a-f]{12}$/.test(d.id)));

        const merged = listAvailableDemos({ workspaceRoot: wsDir, includeSteamReplays: true });
        const byName = new Map(merged.map((d) => [d.name, d]));
        // Real Steam library replays may also appear on this machine; verify all fixture items & global dedup/sort invariants.
        assert.ok(merged.length >= 3);
        const dupEntries = merged.filter((d) => d.name.toLowerCase() === 'match_dup.dem');
        assert.equal(dupEntries.length, 1, 'match_dup.dem must be deduplicated');
        assert.equal(dupEntries[0].source, 'workspace');
        assert.equal(dupEntries[0].path, path.resolve(dupWs));
        assert.equal(byName.get('match_ws_only.DEM')?.source, 'workspace');
        assert.equal(byName.get('match_steam_only.dem')?.source, 'steam');

        const seenPaths = new Set();
        const seenNameSize = new Set();
        for (let i = 0; i < merged.length; i += 1) {
          const d = merged[i];
          const pKey = process.platform === 'win32' ? d.path.toLowerCase() : d.path;
          const nsKey = `${d.name.toLowerCase()}:${d.size}`;
          assert.ok(!seenPaths.has(pKey), `Duplicate path: ${d.path}`);
          assert.ok(!seenNameSize.has(nsKey), `Duplicate name:size: ${nsKey}`);
          seenPaths.add(pKey);
          seenNameSize.add(nsKey);
          if (i > 0) {
            assert.ok(merged[i - 1].mtimeMs >= d.mtimeMs, 'Demos must be sorted newest first');
          }
        }
      } finally {
        if (prevCs2Path === undefined) delete process.env.CS2_PATH;
        else process.env.CS2_PATH = prevCs2Path;
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 3. parser.js & highlights.js
// ---------------------------------------------------------------------------

describe('highlights.js & parser.js', () => {
  it('detects Ace/4K/3K/2K rapid, warmup/TK/suicide exclusion, and specials', () => {
    const p = makePlayers();
    const rounds = [
      // Warmup round should be ignored completely.
      { roundNum: 0, startTick: 100, freezeEndTick: 150, endTick: 2000, windowEndTick: 2100, winnerTeam: 'CT', isWarmup: true },
      // R1: Alpha Ace (5K) + warmup exclusion
      { roundNum: 1, startTick: 3000, freezeEndTick: 3500, endTick: 9000, windowEndTick: 9200, winnerTeam: 'CT', isWarmup: false },
      // R2: Bravo 4K with knife + wallbang + airborne
      { roundNum: 2, startTick: 10000, freezeEndTick: 10500, endTick: 16000, windowEndTick: 16200, winnerTeam: 'CT', isWarmup: false },
      // R3: Charlie 3K with noscope + thrusmoke + attackerblind
      { roundNum: 3, startTick: 17000, freezeEndTick: 17500, endTick: 23000, windowEndTick: 23200, winnerTeam: 'CT', isWarmup: false },
      // R4: Delta 2K rapid (<= 4s) vs Echo 2K slow (> 4s)
      { roundNum: 4, startTick: 24000, freezeEndTick: 24500, endTick: 30000, windowEndTick: 30200, winnerTeam: 'CT', isWarmup: false },
    ];

    const kills = [
      // Warmup kill (must be excluded)
      makeKill({ tick: 500, roundNum: 0, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[5].steamId, victimName: p[5].name, victimTeam: 'T' }),
      // R1: Alpha Ace + 1 teamkill + 1 suicide (must NOT inflate killCount to 6/7)
      ...[0, 1, 2, 3, 4].map((i) =>
        makeKill({
          tick: 4000 + i * 200,
          roundNum: 1,
          attackerSteamId: p[0].steamId,
          attackerName: p[0].name,
          attackerTeam: 'CT',
          victimSteamId: p[5 + i].steamId,
          victimName: p[5 + i].name,
          victimTeam: 'T',
          headshot: true,
          isFirstKill: i === 0,
        }),
      ),
      makeKill({ tick: 5100, roundNum: 1, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[1].steamId, victimName: p[1].name, victimTeam: 'CT', isTeamKill: true }),
      makeKill({ tick: 5200, roundNum: 1, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[0].steamId, victimName: p[0].name, victimTeam: 'CT', isSuicide: true, weapon: 'world' }),
      // R2: Bravo 4K (knife, wallbang, airborne)
      makeKill({ tick: 11000, roundNum: 2, attackerSteamId: p[1].steamId, attackerName: p[1].name, attackerTeam: 'CT', victimSteamId: p[5].steamId, victimName: p[5].name, victimTeam: 'T', weapon: 'knife', isKnife: true }),
      makeKill({ tick: 11300, roundNum: 2, attackerSteamId: p[1].steamId, attackerName: p[1].name, attackerTeam: 'CT', victimSteamId: p[6].steamId, victimName: p[6].name, victimTeam: 'T', wallbang: true }),
      makeKill({ tick: 11600, roundNum: 2, attackerSteamId: p[1].steamId, attackerName: p[1].name, attackerTeam: 'CT', victimSteamId: p[7].steamId, victimName: p[7].name, victimTeam: 'T', airborne: true }),
      makeKill({ tick: 11900, roundNum: 2, attackerSteamId: p[1].steamId, attackerName: p[1].name, attackerTeam: 'CT', victimSteamId: p[8].steamId, victimName: p[8].name, victimTeam: 'T' }),
      // R3: Charlie 3K (noscope, thrusmoke, attackerblind)
      makeKill({ tick: 18000, roundNum: 3, attackerSteamId: p[2].steamId, attackerName: p[2].name, attackerTeam: 'CT', victimSteamId: p[5].steamId, victimName: p[5].name, victimTeam: 'T', weapon: 'awp', noscope: true }),
      makeKill({ tick: 18400, roundNum: 3, attackerSteamId: p[2].steamId, attackerName: p[2].name, attackerTeam: 'CT', victimSteamId: p[6].steamId, victimName: p[6].name, victimTeam: 'T', thrusmoke: true }),
      makeKill({ tick: 18800, roundNum: 3, attackerSteamId: p[2].steamId, attackerName: p[2].name, attackerTeam: 'CT', victimSteamId: p[7].steamId, victimName: p[7].name, victimTeam: 'T', attackerblind: true }),
      // R4: Delta 2K rapid (1.5s span) vs Echo 2K slow (10s span, separated so no cross-player >55% overlap)
      makeKill({ tick: 25000, roundNum: 4, attackerSteamId: p[3].steamId, attackerName: p[3].name, attackerTeam: 'CT', victimSteamId: p[5].steamId, victimName: p[5].name, victimTeam: 'T' }),
      makeKill({ tick: 25096, roundNum: 4, attackerSteamId: p[3].steamId, attackerName: p[3].name, attackerTeam: 'CT', victimSteamId: p[6].steamId, victimName: p[6].name, victimTeam: 'T' }),
      makeKill({ tick: 27000, roundNum: 4, attackerSteamId: p[4].steamId, attackerName: p[4].name, attackerTeam: 'CT', victimSteamId: p[7].steamId, victimName: p[7].name, victimTeam: 'T' }),
      makeKill({ tick: 27640, roundNum: 4, attackerSteamId: p[4].steamId, attackerName: p[4].name, attackerTeam: 'CT', victimSteamId: p[8].steamId, victimName: p[8].name, victimTeam: 'T' }),
    ];

    const demo = makeSyntheticDemo({ rounds, kills });
    const res = detectHighlights(demo, { maxClips: 10, maxTotalSec: 300 });

    const ace = res.clips.find((c) => c.roundNum === 1 && c.playerName === 'Alpha');
    assert.ok(ace, 'ACE clip missing');
    assert.equal(ace.killCount, 5);
    assert.ok(ace.tags.includes('ACE'));
    assert.ok(ace.tags.includes('ALL_HS'));
    assert.ok(ace.tags.includes('ENTRY'));

    const fourK = res.clips.find((c) => c.roundNum === 2 && c.playerName === 'Bravo');
    assert.ok(fourK, '4K clip missing');
    assert.equal(fourK.killCount, 4);
    assert.ok(fourK.tags.includes('4K'));
    assert.ok(fourK.tags.includes('KNIFE'));
    assert.ok(fourK.tags.includes('WALLBANG'));
    assert.ok(fourK.tags.includes('AIRBORNE'));

    const threeK = res.clips.find((c) => c.roundNum === 3 && c.playerName === 'Charlie');
    assert.ok(threeK, '3K clip missing');
    assert.equal(threeK.killCount, 3);
    assert.ok(threeK.tags.includes('3K'));
    assert.ok(threeK.tags.includes('NOSCOPE'));
    assert.ok(threeK.tags.includes('THRU_SMOKE'));
    assert.ok(threeK.tags.includes('BLIND'));

    const rapid2k = res.clips.find((c) => c.roundNum === 4 && c.playerName === 'Delta');
    const slow2k = res.clips.find((c) => c.roundNum === 4 && c.playerName === 'Echo');
    assert.ok(rapid2k && slow2k);
    assert.ok(rapid2k.tags.includes('2K'));
    assert.ok(rapid2k.tags.includes('RAPID'));
    assert.ok(!slow2k.tags.includes('RAPID'));
    assert.ok(rapid2k.score > slow2k.score);

    // Alias filtering check.
    assert.equal(detectHighlights(demo, { types: ['wb'] }).clips[0].playerName, 'Bravo');
    assert.equal(detectHighlights(demo, { types: ['ns'] }).clips[0].playerName, 'Charlie');
    assert.equal(detectHighlights(demo, { types: ['smoke'] }).clips[0].playerName, 'Charlie');
  });

  it('scores 1vX clutches (won vs lost) and late/clutch defuses accurately', () => {
    const p = makePlayers();
    const rounds = [
      { roundNum: 1, startTick: 1000, freezeEndTick: 1200, endTick: 8000, windowEndTick: 8100, winnerTeam: 'CT', bombPlanted: true, bombDefused: true, isWarmup: false },
      { roundNum: 2, startTick: 10000, freezeEndTick: 10200, endTick: 17000, windowEndTick: 17100, winnerTeam: 'T', isWarmup: false },
    ];
    const kills = [
      // R1: 2 Ts die, then 4 CT teammates die -> Alpha enters 1v3 clutch, kills 3 T, defuses!
      makeKill({ tick: 1800, roundNum: 1, attackerSteamId: p[1].steamId, attackerName: p[1].name, attackerTeam: 'CT', victimSteamId: p[8].steamId, victimName: p[8].name, victimTeam: 'T' }),
      makeKill({ tick: 1900, roundNum: 1, attackerSteamId: p[2].steamId, attackerName: p[2].name, attackerTeam: 'CT', victimSteamId: p[9].steamId, victimName: p[9].name, victimTeam: 'T' }),
      makeKill({ tick: 2000, roundNum: 1, attackerSteamId: p[5].steamId, attackerName: p[5].name, attackerTeam: 'T', victimSteamId: p[1].steamId, victimName: p[1].name, victimTeam: 'CT' }),
      makeKill({ tick: 2200, roundNum: 1, attackerSteamId: p[6].steamId, attackerName: p[6].name, attackerTeam: 'T', victimSteamId: p[2].steamId, victimName: p[2].name, victimTeam: 'CT' }),
      makeKill({ tick: 2400, roundNum: 1, attackerSteamId: p[7].steamId, attackerName: p[7].name, attackerTeam: 'T', victimSteamId: p[3].steamId, victimName: p[3].name, victimTeam: 'CT' }),
      makeKill({ tick: 2600, roundNum: 1, attackerSteamId: p[5].steamId, attackerName: p[5].name, attackerTeam: 'T', victimSteamId: p[4].steamId, victimName: p[4].name, victimTeam: 'CT' }),
      makeKill({ tick: 3500, roundNum: 1, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[5].steamId, victimName: p[5].name, victimTeam: 'T' }),
      makeKill({ tick: 3800, roundNum: 1, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[6].steamId, victimName: p[6].name, victimTeam: 'T' }),
      makeKill({ tick: 4100, roundNum: 1, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[7].steamId, victimName: p[7].name, victimTeam: 'T' }),

      // R2: 2 Ts die, then 4 CT teammates die leaving Alpha in 1v3; Alpha gets 2 kills then dies (lost clutch).
      makeKill({ tick: 10800, roundNum: 2, attackerSteamId: p[1].steamId, attackerName: p[1].name, attackerTeam: 'CT', victimSteamId: p[8].steamId, victimName: p[8].name, victimTeam: 'T' }),
      makeKill({ tick: 10900, roundNum: 2, attackerSteamId: p[2].steamId, attackerName: p[2].name, attackerTeam: 'CT', victimSteamId: p[9].steamId, victimName: p[9].name, victimTeam: 'T' }),
      makeKill({ tick: 11000, roundNum: 2, attackerSteamId: p[5].steamId, attackerName: p[5].name, attackerTeam: 'T', victimSteamId: p[1].steamId, victimName: p[1].name, victimTeam: 'CT' }),
      makeKill({ tick: 11200, roundNum: 2, attackerSteamId: p[6].steamId, attackerName: p[6].name, attackerTeam: 'T', victimSteamId: p[2].steamId, victimName: p[2].name, victimTeam: 'CT' }),
      makeKill({ tick: 11400, roundNum: 2, attackerSteamId: p[7].steamId, attackerName: p[7].name, attackerTeam: 'T', victimSteamId: p[3].steamId, victimName: p[3].name, victimTeam: 'CT' }),
      makeKill({ tick: 11600, roundNum: 2, attackerSteamId: p[5].steamId, attackerName: p[5].name, attackerTeam: 'T', victimSteamId: p[4].steamId, victimName: p[4].name, victimTeam: 'CT' }),
      makeKill({ tick: 12500, roundNum: 2, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[5].steamId, victimName: p[5].name, victimTeam: 'T' }),
      makeKill({ tick: 12800, roundNum: 2, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[6].steamId, victimName: p[6].name, victimTeam: 'T' }),
      makeKill({ tick: 13200, roundNum: 2, attackerSteamId: p[7].steamId, attackerName: p[7].name, attackerTeam: 'T', victimSteamId: p[0].steamId, victimName: p[0].name, victimTeam: 'CT' }),
    ];
    const bombEvents = [
      { tick: 2500, roundNum: 1, type: 'planted', playerSteamId: p[5].steamId, site: 'A', x: -1227, y: 713, z: 56 },
      { tick: 4700, roundNum: 1, type: 'defused', playerSteamId: p[0].steamId, site: 'A', x: -1227, y: 713, z: 56 },
    ];

    const demo = makeSyntheticDemo({ rounds, kills, bombEvents });
    const res = detectHighlights(demo, { player: p[0].steamId, maxClips: 10 });
    const won = res.clips.find((c) => c.roundNum === 1);
    const lost = res.clips.find((c) => c.roundNum === 2);
    assert.ok(won && lost);
    assert.ok(won.tags.includes('CLUTCH'));
    assert.ok(won.tags.includes('CLUTCH_WIN'));
    assert.ok(won.tags.includes('DEFUSE'));
    assert.ok(lost.tags.includes('CLUTCH'));
    assert.ok(!lost.tags.includes('CLUTCH_WIN'));
    assert.ok(won.score > lost.score);

    const sb = buildStoryboard(demo, res);
    assert.equal(sb.version, 1);
    assert.equal(sb.segments.length, res.clips.length);
    assert.equal(sb.summary.totalDurationSec, res.summary.totalDurationSec);
    assert.equal(sb.segments[0].timelineStartSec, 0);
    assert.ok(sb.segments[0].bombEvents.length >= 1);
    if (sb.segments.length > 1) {
      assert.ok(Math.abs(sb.segments[1].timelineStartSec - sb.segments[0].timelineEndSec) < 0.02);
    }
  });

  it('suppresses heavy cross-player overlaps and honors player, minKills, maxClipSec, maxTotalSec', () => {
    const p = makePlayers();
    const rounds = [
      { roundNum: 1, startTick: 1000, freezeEndTick: 1200, endTick: 8000, windowEndTick: 8100, winnerTeam: 'CT', isWarmup: false },
      { roundNum: 2, startTick: 10000, freezeEndTick: 10200, endTick: 18000, windowEndTick: 18100, winnerTeam: 'T', isWarmup: false },
    ];
    const kills = [
      // Overlapping cross-player multi-kills at exact same ticks in R1: Alpha 3K vs Bravo 2K.
      makeKill({ tick: 3000, roundNum: 1, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[5].steamId, victimName: p[5].name, victimTeam: 'T' }),
      makeKill({ tick: 3050, roundNum: 1, attackerSteamId: p[1].steamId, attackerName: p[1].name, attackerTeam: 'CT', victimSteamId: p[6].steamId, victimName: p[6].name, victimTeam: 'T' }),
      makeKill({ tick: 3100, roundNum: 1, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[7].steamId, victimName: p[7].name, victimTeam: 'T' }),
      makeKill({ tick: 3150, roundNum: 1, attackerSteamId: p[1].steamId, attackerName: p[1].name, attackerTeam: 'CT', victimSteamId: p[8].steamId, victimName: p[8].name, victimTeam: 'T' }),
      makeKill({ tick: 3200, roundNum: 1, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[9].steamId, victimName: p[9].name, victimTeam: 'T' }),
      // R2: CJK player gets 3K spread across 25 seconds (exercises maxClipSec tightening).
      makeKill({ tick: 11000, roundNum: 2, attackerSteamId: p[5].steamId, attackerName: p[5].name, attackerTeam: 'T', victimSteamId: p[0].steamId, victimName: p[0].name, victimTeam: 'CT' }),
      makeKill({ tick: 12000, roundNum: 2, attackerSteamId: p[5].steamId, attackerName: p[5].name, attackerTeam: 'T', victimSteamId: p[1].steamId, victimName: p[1].name, victimTeam: 'CT' }),
      makeKill({ tick: 12800, roundNum: 2, attackerSteamId: p[5].steamId, attackerName: p[5].name, attackerTeam: 'T', victimSteamId: p[2].steamId, victimName: p[2].name, victimTeam: 'CT' }),
    ];
    const demo = makeSyntheticDemo({ rounds, kills });

    const all = detectHighlights(demo, { maxClips: 10, maxClipSec: 12, maxTotalSec: 300 });
    const r1Clips = all.clips.filter((c) => c.roundNum === 1);
    assert.equal(r1Clips.length, 1, 'Heavily overlapping lower-scored R1 clip should be suppressed');
    assert.equal(r1Clips[0].playerName, 'Alpha');

    for (const c of all.clips) {
      assert.ok(c.durationSec <= 12.05, `Clip ${c.id} exceeded maxClipSec: ${c.durationSec}`);
    }

    const capped = detectHighlights(demo, { maxClips: 10, maxClipSec: 12, maxTotalSec: 14 });
    assert.equal(capped.clips.length, 1);
    assert.ok(capped.summary.totalDurationSec <= 14);

    const byName = detectHighlights(demo, { player: '焰火' });
    assert.equal(byName.clips.length, 1);
    assert.equal(byName.clips[0].playerName, '焰火玩家');

    const min3 = detectHighlights(demo, { minKills: 4 });
    assert.equal(min3.clips.length, 0);
  });

  it('splits wide 4K/5K rounds into 2 segments when splitGapSec > 0, supports comma-separated types, and preserves single-clip default', () => {
    const p = makePlayers();
    const rounds = [
      { roundNum: 1, startTick: 1000, freezeEndTick: 1100, endTick: 6000, windowEndTick: 6200, winnerTeam: 'CT', isWarmup: false },
      { roundNum: 2, startTick: 10000, freezeEndTick: 10100, endTick: 16000, windowEndTick: 16200, winnerTeam: 'CT', isWarmup: false },
    ];
    const kills = [
      // R1: Alpha 4K with 20s gap (1280 ticks @ 64 tickrate) between kill 2 and kill 3.
      makeKill({ tick: 1500, roundNum: 1, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[5].steamId, victimName: p[5].name, victimTeam: 'T' }),
      makeKill({ tick: 1628, roundNum: 1, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[6].steamId, victimName: p[6].name, victimTeam: 'T' }),
      makeKill({ tick: 2908, roundNum: 1, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[7].steamId, victimName: p[7].name, victimTeam: 'T' }),
      makeKill({ tick: 3036, roundNum: 1, attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT', victimSteamId: p[8].steamId, victimName: p[8].name, victimTeam: 'T' }),

      // R2: Bravo 5K (ACE) with 22s gap (1408 ticks) between kill 2 and kill 3.
      makeKill({ tick: 10500, roundNum: 2, attackerSteamId: p[1].steamId, attackerName: p[1].name, attackerTeam: 'CT', victimSteamId: p[5].steamId, victimName: p[5].name, victimTeam: 'T' }),
      makeKill({ tick: 10628, roundNum: 2, attackerSteamId: p[1].steamId, attackerName: p[1].name, attackerTeam: 'CT', victimSteamId: p[6].steamId, victimName: p[6].name, victimTeam: 'T' }),
      makeKill({ tick: 12036, roundNum: 2, attackerSteamId: p[1].steamId, attackerName: p[1].name, attackerTeam: 'CT', victimSteamId: p[7].steamId, victimName: p[7].name, victimTeam: 'T' }),
      makeKill({ tick: 12164, roundNum: 2, attackerSteamId: p[1].steamId, attackerName: p[1].name, attackerTeam: 'CT', victimSteamId: p[8].steamId, victimName: p[8].name, victimTeam: 'T' }),
      makeKill({ tick: 12292, roundNum: 2, attackerSteamId: p[1].steamId, attackerName: p[1].name, attackerTeam: 'CT', victimSteamId: p[9].steamId, victimName: p[9].name, victimTeam: 'T' }),
    ];
    const demo = makeSyntheticDemo({ rounds, kills });

    // Comma-separated types filter + splitGapSec: 12
    const splitRes = detectHighlights(demo, { types: '4k,5k', splitGapSec: 12, maxClips: 10 });
    assert.equal(splitRes.clips.length, 2);

    const fourK = splitRes.clips.find((c) => c.roundNum === 1);
    const fiveK = splitRes.clips.find((c) => c.roundNum === 2);
    assert.ok(fourK && fiveK);

    assert.equal(fourK.killCount, 4);
    assert.ok(Array.isArray(fourK.segments) && fourK.segments.length === 2);
    assert.equal(fourK.segments.reduce((s, seg) => s + seg.kills.length, 0), 4);
    const fourKSegSum = Math.round(fourK.segments.reduce((s, seg) => s + seg.durationSec, 0) * 100) / 100;
    assert.equal(fourK.durationSec, fourKSegSum);
    assert.equal(fourK.startTick, fourK.segments[0].startTick);
    assert.equal(fourK.endTick, fourK.segments[1].endTick);
    assert.equal(fourK.segments[0].index, 1);
    assert.equal(fourK.segments[0].total, 2);
    assert.equal(fourK.segments[1].index, 2);
    assert.equal(fourK.segments[1].total, 2);

    assert.equal(fiveK.killCount, 5);
    assert.ok(Array.isArray(fiveK.segments) && fiveK.segments.length === 2);
    assert.equal(fiveK.segments.reduce((s, seg) => s + seg.kills.length, 0), 5);
    const fiveKSegSum = Math.round(fiveK.segments.reduce((s, seg) => s + seg.durationSec, 0) * 100) / 100;
    assert.equal(fiveK.durationSec, fiveKSegSum);

    const sb = buildStoryboard(demo, splitRes);
    assert.equal(sb.segments.length, 2);
    assert.ok(Array.isArray(sb.segments[0].subSegments) && sb.segments[0].subSegments.length === 2);
    assert.equal(sb.summary.totalDurationSec, splitRes.summary.totalDurationSec);

    // Single-clip behavior preserved when splitGapSec is omitted or 0.
    const omitted = detectHighlights(demo, { types: '4k,5k', maxClips: 10 });
    assert.equal(omitted.clips.length, 2);
    for (const c of omitted.clips) {
      assert.equal(c.segments, undefined, `Expected single clip without segments when splitGapSec is omitted for ${c.id}`);
    }

    const disabled = detectHighlights(demo, { types: '4k,5k', splitGapSec: 0, maxClips: 10 });
    assert.equal(disabled.clips.length, 2);
    for (const c of disabled.clips) {
      assert.equal(c.segments, undefined, `Expected single clip without segments when splitGapSec=0 for ${c.id}`);
    }
  });

  it('real demo integration: parses de_ancient accurately and matches Valve scoreboard invariants', { skip: !HAS_REAL_DEMO }, () => {
    const parsed = parseDemoSummary(REAL_DEMO_PATH);
    assert.equal(parsed.header.mapName, 'de_ancient');
    assert.equal(parsed.header.tickrate, 64);
    assert.equal(parsed.stats.totalRounds, 23);
    assert.equal(parsed.stats.ctScore, 10);
    assert.equal(parsed.stats.tScore, 13);
    assert.equal(parsed.stats.ctScore + parsed.stats.tScore, parsed.stats.totalRounds);
    assert.equal(parsed.stats.totalKills, 171);
    assert.equal(parsed.stats.totalHeadshots, 56);
    assert.equal(parsed.players.length, 10);

    const sumKills = parsed.players.reduce((s, p) => s + p.kills, 0);
    assert.equal(sumKills, 171);
    if (REAL_DEMO_ASSIST_PLAYER) {
      const assistPlayer = parsed.players.find((p) => p.name === REAL_DEMO_ASSIST_PLAYER);
      assert.ok(assistPlayer);
      assert.ok(Number.isFinite(assistPlayer.assists));
    }

    for (const pl of parsed.players) {
      assert.ok(Number.isFinite(pl.adr));
      assert.ok(Number.isFinite(pl.hsPercent));
      assert.ok(Number.isFinite(pl.kast));
      assert.ok(Number.isFinite(pl.kdr));
    }

    const hl = detectHighlights(parsed, { maxClips: 8 });
    assert.ok(hl.clips.length >= 1 && hl.clips.length <= 8);
    assert.ok(hl.clips[0].score >= hl.clips[hl.clips.length - 1].score);
    const sb = buildStoryboard(parsed, hl);
    assert.equal(sb.segments.length, hl.clips.length);
    assert.equal(sb.demo.mapName, 'de_ancient');

    const topClip = hl.clips[0];
    const ticks = extractClipTicks(REAL_DEMO_PATH, {
      startTick: topClip.startTick,
      endTick: Math.min(topClip.endTick, topClip.startTick + 128),
      tickStep: 4,
      playersFilter: [topClip.playerSteamId],
    });
    assert.ok(ticks.ticks.length > 0);
    assert.ok(ticks.rows.length > 0);
    assert.ok(Array.isArray(ticks.supportedFields) && ticks.supportedFields.length >= 10);
    const uniquePlayers = new Set(ticks.rows.map((r) => String(r.steamid ?? r.steamId ?? r.player_steamid)));
    assert.equal(uniquePlayers.size, 1);

    if (REAL_DEMO_PLAYER) {
      const player4k = detectHighlights(parsed, { player: REAL_DEMO_PLAYER, minKills: 4, splitGapSec: 12 });
      assert.ok(player4k.clips.length >= 0);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. hlae-renderer.js
// ---------------------------------------------------------------------------

describe('hlae-renderer.js', () => {
  const baseLaunch = {
    hlaePath: 'D:\\tools\\hlae\\HLAE.exe',
    hookDllPath: 'D:\\tools\\hlae\\x64\\AfxHookSource2.dll',
    cs2Path: 'C:\\Steam\\cs2.exe',
    demoPath: 'D:\\demos\\sample.dem',
    width: 1280,
    height: 720,
  };

  it('enforces mandatory -insecure flag and rejects unsafe flags, control chars, and traversal cfg', () => {
    const ok = buildHlaeLaunchArgs({ ...baseLaunch, cfgFileName: '_q_cs_clip_test.cfg' });
    assert.equal(ok.safetyCheck.insecureFlagPresent, true);
    assert.ok(ok.cmdLine.startsWith('-insecure '), `cmdLine should begin with -insecure: ${ok.cmdLine}`);

    const badFlags = [
      ['-secure'],
      ['--secure'],
      ['-noinsecure'],
      ['!-insecure'],
      ['-insecure 0'],
      ['+insecure 0'],
      ['-insecure', '0'],
      ['foo\nbar'],
      ['foo\rbar'],
      ['foo\0bar'],
    ];
    for (const extraCmdArgs of badFlags) {
      // Note: separate ['-insecure', '0'] check might only trigger if flagged; verify exact behavior.
      assert.throws(
        () => buildHlaeLaunchArgs({ ...baseLaunch, extraCmdArgs }),
        `Expected throw for extraCmdArgs=${JSON.stringify(extraCmdArgs)}`,
      );
    }

    for (const cfgFileName of ['../evil.cfg', '..\\bad.cfg', 'sub/clip.cfg', 'notcfg.txt', 'bad;name.cfg']) {
      assert.throws(
        () => buildHlaeLaunchArgs({ ...baseLaunch, cfgFileName }),
        `Expected throw for cfgFileName=${cfgFileName}`,
      );
    }
  });

  it('generates valid Source 2 mirv_streams cfg with {QUOTE}, \\\\, and demo_gototick before spec_player slot', () => {
    const cfg = buildHlaeClipConfig({
      demoPath: 'D:\\demos\\match.dem',
      clip: { id: 'r12_test', startTick: 71376, endTick: 72161, roundNum: 12, userId: 2, playerName: 'PlayerOne', title: 'R12 3K' },
      playerSteamId: '76561198000000099',
      outputDir: 'D:\\renders\\tmp',
      ffmpegPath: 'D:\\tools\\ffmpeg.exe',
      encoder: 'h264_nvenc',
      fps: 60,
      tickrate: 64,
      hlaePath: baseLaunch.hlaePath,
      hookDllPath: baseLaunch.hookDllPath,
      cs2Path: baseLaunch.cs2Path,
    });

    assert.match(cfg.cfgText, /mirv_streams record screen enabled 1/);
    assert.match(cfg.cfgText, /mirv_streams record startMovieWav 1/);
    assert.match(cfg.cfgText, /mirv_streams record fps 60/);
    assert.match(cfg.cfgText, /\{QUOTE\}.*\\\\video\.mp4\{QUOTE\}/);
    assert.match(cfg.cfgText, /attackerMatch=x76561198000000099/);
    assert.match(cfg.cfgText, /spec_player 3/);
    const activeCfgLines = cfg.cfgText
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n');
    assert.ok(!/host_framerate/i.test(activeCfgLines), 'Should use Source 2 mirv_streams record fps, not Source 1 host_framerate');

    const scheduled = [...cfg.cfgText.matchAll(/^mirv_cmd addAtTick (\d+) "([^"]+)"$/gm)].map((m) => ({
      tick: Number(m[1]),
      cmd: m[2],
    }));
    assert.ok(scheduled.length >= 4);
    for (const s of scheduled) {
      assert.ok(s.tick >= 96, `Tick ${s.tick} must be >= 96`);
    }
    const gotoEntry = scheduled.find((s) => s.cmd.startsWith('demo_gototick '));
    const specEntry = scheduled.find((s) => s.cmd.startsWith('spec_player '));
    assert.ok(gotoEntry && specEntry);
    assert.ok(gotoEntry.tick < specEntry.tick, 'demo_gototick must run strictly prior to spec_player');
  });

  it('dryRun: true writes zero files to cfg dir or ffmpeg.ini', async () => {
    await withTempDir('cs-hlae-dry-', async (tmp) => {
      const cfgDir = path.join(tmp, 'cs2', 'game', 'csgo', 'cfg');
      const binDir = path.join(tmp, 'cs2', 'game', 'bin', 'win64');
      const hlaeDir = path.join(tmp, 'hlae');
      const outDir = path.join(tmp, 'renders');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(hlaeDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'cs2.exe'), '');
      const demoFile = path.join(tmp, 'demo.dem');
      fs.writeFileSync(demoFile, 'fake demo header');
      const result = await renderHlaeClip({
        env: {
          cs2: { available: true, path: path.join(binDir, 'cs2.exe'), dir: path.join(tmp, 'cs2') },
          hlae: { available: true, path: path.join(hlaeDir, 'HLAE.exe'), dir: hlaeDir, hookDllPath: path.join(hlaeDir, 'x64', 'AfxHookSource2.dll') },
          ffmpeg: { available: true, path: path.join(tmp, 'ffmpeg.exe') },
          bestEncoder: 'libx264',
        },
        demoPath: demoFile,
        clip: { id: 'dry1', startTick: 5000, endTick: 5640, playerSteamId: '76561198000000099', title: 'Dry Run Clip' },
        outputPath: path.join(outDir, 'dry1.mp4'),
        dryRun: true,
      });

      assert.equal(result.dryRun, true);
      assert.equal(result.engine, 'hlae');
      assert.equal(result.mode, 'netcon-xml');
      assert.equal(result.safetyCheck.insecureFlagPresent, true);
      assert.equal(result.safetyCheck.sandboxedUserCfg, true);
      assert.ok(result.launchCommand.includes('-insecure'));
      assert.ok(typeof result.commandsXml === 'string' && result.commandsXml.includes('mirv_streams'));
      assert.equal(fs.readdirSync(cfgDir).length, 0);
      assert.equal(fs.existsSync(path.join(hlaeDir, 'ffmpeg', 'ffmpeg.ini')), false);
      assert.equal(fs.existsSync(outDir), false);
    });
  });

  it('builds sorted XML-escaped mirv_cmd XML and enforces RecordingGate settle semantics', () => {
    const xml = buildMirvCmdXml([
      { tick: 500, cmd: 'echo "b & c"' },
      { tick: 100, cmd: 'demo_gototick 98' },
      { tick: 100, cmd: 'spec_mode 1' },
    ]);
    assert.ok(xml.includes('<commandSystem>') && xml.includes('<commands>'));
    assert.ok(xml.indexOf('demo_gototick 98') < xml.indexOf('spec_mode 1'));
    assert.ok(xml.indexOf('spec_mode 1') < xml.indexOf('b &amp; c'));
    assert.ok(!xml.includes('"b & c"'), 'XML text must escape & and quotes');

    const gate = new RecordingGate(3000);
    assert.equal(gate.observe(1, 2, 'settle', 1000), true);
    assert.equal(gate.takeRecordingDue(2500), null);
    assert.throws(() => gate.observe(1, 2, 'start', 2600), /settle/i);
    const due = gate.takeRecordingDue(4000);
    assert.ok(due && due.includes('demo_resume') && due.includes('mirv_streams record start'));
  });
});

// ---------------------------------------------------------------------------
// 5. radar-renderer.js
// ---------------------------------------------------------------------------

describe('radar-renderer.js', () => {
  it('buildAssOverlay escapes special ASS characters and preserves CJK with and without ticksData', () => {
    const p = makePlayers();
    p[5].name = '焰火玩家{\\b}\nX';
    const rounds = [
      { roundNum: 5, startTick: 1000, freezeEndTick: 1100, endTick: 4000, winnerTeam: 'T', isWarmup: false },
    ];
    const kills = [
      makeKill({
        tick: 1300,
        roundNum: 5,
        attackerSteamId: p[5].steamId,
        attackerName: p[5].name,
        attackerTeam: 'T',
        victimSteamId: p[0].steamId,
        victimName: 'Victim{1}\\2',
        victimTeam: 'CT',
        headshot: true,
        thrusmoke: true,
      }),
    ];
    const demo = makeSyntheticDemo({ rounds, kills, players: p });
    const clip = {
      id: 'cjk_escape',
      rank: 1,
      roundNum: 5,
      playerSteamId: p[5].steamId,
      playerName: p[5].name,
      team: 'T',
      killCount: 1,
      tags: ['THRU_SMOKE'],
      title: 'R5 · 焰火玩家 · {测试}\\击杀',
      subtitle: 'T · de_ancient · ak47',
      startTick: 1200,
      endTick: 1296,
      durationSec: 1.5,
      kills,
    };

    const assNoTicks = buildAssOverlay({ clip, parsedDemo: demo, ticksData: null, width: 640, height: 360, fps: 15 });
    assert.ok(assNoTicks.includes('[V4+ Styles]'));
    assert.ok(assNoTicks.includes('[Events]'));
    assert.ok(assNoTicks.includes('Microsoft YaHei'));
    assert.ok(assNoTicks.includes('焰火玩家'));
    assert.ok(assNoTicks.includes('＼b｝'), 'Backslash and closing brace should be escaped to fullwidth');
    assert.ok(assNoTicks.includes('｛') && assNoTicks.includes('｝'), 'Braces should be escaped to fullwidth');
    assert.ok(!assNoTicks.includes('{\\b}'), 'Injected ASS override tag must not appear raw');

    const ticksData = {
      startTick: 1200,
      endTick: 1296,
      tickStep: 8,
      ticks: [1200, 1248, 1296],
      rows: [
        { tick: 1200, steamid: p[5].steamId, name: p[5].name, team_num: 2, X: -1000, Y: 500, Z: 64, yaw: 45, health: 100, armor_value: 100, has_helmet: true, has_defuser: false, is_alive: true, is_scoped: false, active_weapon_name: 'ak47', flash_duration: 0 },
        { tick: 1248, steamid: p[5].steamId, name: p[5].name, team_num: 2, X: -900, Y: 520, Z: 64, yaw: 48, health: 100, armor_value: 100, has_helmet: true, has_defuser: false, is_alive: true, is_scoped: false, active_weapon_name: 'ak47', flash_duration: 0 },
        { tick: 1296, steamid: p[5].steamId, name: p[5].name, team_num: 2, X: -850, Y: 540, Z: 64, yaw: 50, health: 100, armor_value: 100, has_helmet: true, has_defuser: false, is_alive: true, is_scoped: false, active_weapon_name: 'ak47', flash_duration: 0 },
        { tick: 1200, steamid: p[0].steamId, name: 'Victim{1}\\2', team_num: 3, X: -600, Y: 700, Z: 64, yaw: 200, health: 100, armor_value: 100, has_helmet: true, has_defuser: true, is_alive: true, is_scoped: false, active_weapon_name: 'm4a1_silencer', flash_duration: 0 },
      ],
      smokes: [{ entityId: 1, startTick: 1200, endTick: 1296, x: -780, y: 600, z: 64 }],
      infernos: [],
      flashes: [],
      heGrenades: [],
      bombEvents: [],
    };
    const assWithTicks = buildAssOverlay({ clip, parsedDemo: demo, ticksData, width: 640, height: 360, fps: 15 });
    assert.ok(assWithTicks.includes('[Events]'));
    assert.ok(assWithTicks.includes('焰火玩家'));
    assert.ok(assWithTicks.includes('Victim｛1｝＼2'));
  });

  it('renders a tiny 1.5s synthetic MP4 probed as h264 + aac and handles AbortSignal', async () => {
    const env = detectCsDemoEnv({ workspaceRoot: REPO_ROOT });
    if (!env.ffmpeg.available || !env.ffprobe.available) return;

    const p = makePlayers();
    const demo = makeSyntheticDemo({
      rounds: [{ roundNum: 1, startTick: 1000, freezeEndTick: 1100, endTick: 3000, winnerTeam: 'T', isWarmup: false }],
      kills: [
        makeKill({
          tick: 1250,
          roundNum: 1,
          attackerSteamId: p[5].steamId,
          attackerName: p[5].name,
          attackerTeam: 'T',
          victimSteamId: p[0].steamId,
          victimName: p[0].name,
          victimTeam: 'CT',
          headshot: true,
        }),
      ],
      players: p,
    });
    const clip = {
      id: 'synth_15',
      rank: 1,
      roundNum: 1,
      playerSteamId: p[5].steamId,
      playerName: p[5].name,
      team: 'T',
      killCount: 1,
      tags: ['HS'],
      title: 'R1 · 焰火玩家 · 1K',
      subtitle: 'T · de_ancient · ak47',
      startTick: 1200,
      endTick: 1296, // 96 ticks / 64 = 1.5s
      durationSec: 1.5,
      kills: demo.kills,
    };

    await withTempDir('cs-radar-render-', async (tmp) => {
      const outPath = path.join(tmp, 'tiny.mp4');
      const res = await renderRadarClip({
        parsedDemo: demo,
        clip,
        radarImagePath: null,
        ffmpegPath: env.ffmpeg.path,
        encoder: 'libx264',
        outputPath: outPath,
        width: 640,
        height: 360,
        fps: 15,
      });
      assert.equal(res.engine, 'radar');
      assert.ok(fs.existsSync(outPath) && fs.statSync(outPath).size > 1024);

      const probe = ffprobeStreams(env.ffprobe.path, outPath);
      const video = probe.streams.find((s) => s.codec_type === 'video');
      const audio = probe.streams.find((s) => s.codec_type === 'audio');
      assert.ok(video && video.codec_name === 'h264');
      assert.ok(audio && audio.codec_name === 'aac');
      assert.ok(Number(probe.format.duration) >= 1.2 && Number(probe.format.duration) <= 2.2);

      // Pre-aborted AbortSignal.
      const preAbort = new AbortController();
      preAbort.abort();
      await assert.rejects(
        () => renderRadarClip({
          parsedDemo: demo,
          clip,
          radarImagePath: null,
          ffmpegPath: env.ffmpeg.path,
          encoder: 'libx264',
          outputPath: path.join(tmp, 'preabort.mp4'),
          width: 640,
          height: 360,
          fps: 15,
          signal: preAbort.signal,
        }),
        /Abort/i,
      );

      // Mid-render AbortSignal cancellation.
      const midAbort = new AbortController();
      const abortOut = path.join(tmp, 'midabort.mp4');
      await assert.rejects(
        () => renderRadarClip({
          parsedDemo: demo,
          clip: { ...clip, endTick: 1200 + 64 * 5, durationSec: 5 },
          radarImagePath: null,
          ffmpegPath: env.ffmpeg.path,
          encoder: 'libx264',
          outputPath: abortOut,
          width: 640,
          height: 360,
          fps: 15,
          signal: midAbort.signal,
          onProgress: () => midAbort.abort(),
        }),
        /Abort/i,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// 6. video-pipeline.js
// ---------------------------------------------------------------------------

function makeTestMp4(ffmpegPath, outPath, durationSec = 1.0, freq = 440) {
  execFileSync(
    ffmpegPath,
    [
      '-y',
      '-f', 'lavfi',
      '-i', `color=c=#182030:s=320x180:r=15:d=${durationSec}`,
      '-f', 'lavfi',
      '-i', `sine=frequency=${freq}:sample_rate=48000:duration=${durationSec}`,
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-ar', '48000',
      '-ac', '2',
      '-shortest',
      '-movflags', '+faststart',
      outPath,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
  );
}

function rawHttpRequest({ port, method = 'GET', path: reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

describe('video-pipeline.js', () => {
  it('probeVideo, extractThumbnail, and concatClips (1-clip & 2-clip)', async () => {
    const env = detectCsDemoEnv({ workspaceRoot: REPO_ROOT });
    if (!env.ffmpeg.available || !env.ffprobe.available) return;

    await withTempDir('cs-pipeline-test-', async (tmp) => {
      const c1 = path.join(tmp, 'clip1.mp4');
      const c2 = path.join(tmp, 'clip2.mp4');
      makeTestMp4(env.ffmpeg.path, c1, 1.0, 440);
      makeTestMp4(env.ffmpeg.path, c2, 1.0, 660);

      const p1 = await probeVideo(c1, env.ffprobe.path);
      assert.equal(p1.video?.codec, 'h264');
      assert.equal(p1.video?.width, 320);
      assert.equal(p1.video?.height, 180);
      assert.equal(p1.audio?.codec, 'aac');
      assert.ok(p1.durationSec >= 0.8 && p1.durationSec <= 1.3);

      const thumb = path.join(tmp, 'thumb.jpg');
      const tRes = await extractThumbnail(c1, thumb, { ffmpegPath: env.ffmpeg.path, atSec: 99 }); // short-clip 0s retry
      assert.ok(fs.existsSync(tRes.path) && tRes.sizeBytes > 100);

      const out1 = path.join(tmp, 'concat1.mp4');
      const r1 = await concatClips([c1], out1, { ffmpegPath: env.ffmpeg.path, ffprobePath: env.ffprobe.path });
      assert.equal(r1.clipCount, 1);
      assert.equal(r1.method, 'remux');
      assert.ok(fs.existsSync(out1) && r1.sizeBytes > 500);

      const out2 = path.join(tmp, 'concat2.mp4');
      const r2 = await concatClips([c1, c2], out2, { ffmpegPath: env.ffmpeg.path, ffprobePath: env.ffprobe.path });
      assert.equal(r2.clipCount, 2);
      assert.ok(['concat-demuxer', 'filter-complex'].includes(r2.method));
      const p2 = await probeVideo(out2, env.ffprobe.path);
      assert.equal(p2.video?.codec, 'h264');
      assert.equal(p2.audio?.codec, 'aac');
      assert.ok(p2.durationSec >= 1.6 && p2.durationSec <= 2.5);
    });
  });

  it('createRenderJobManager enforces strict renders/ containment against traversal', async () => {
    await withTempDir('cs-jobmgr-test-', async (tmp) => {
      const rendersDir = path.join(tmp, 'renders');
      fs.mkdirSync(rendersDir, { recursive: true });
      const safeFile = path.join(rendersDir, 'ok.mp4');
      const secretFile = path.join(tmp, 'secret.mp4');
      fs.writeFileSync(safeFile, 'ok');
      fs.writeFileSync(secretFile, 'secret');

      const mgr = createRenderJobManager({ workspaceRoot: tmp });
      assert.ok(mgr.getOutputFile('ok.mp4'));
      assert.equal(mgr.getOutputFile('../secret.mp4'), null);
      assert.equal(mgr.getOutputFile('..\\secret.mp4'), null);
      assert.equal(mgr.getOutputFile(secretFile), null);
      assert.equal(mgr.getOutputFile('sub/ok.mp4'), null);
      assert.equal(mgr.getOutputFile('ok.mp4\0.jpg'), null);
      assert.equal(mgr.getOutputFile('missing.mp4'), null);
      assert.deepEqual(mgr.listJobs(), []);
      assert.equal(mgr.getJob('nonexistent'), null);
    });
  });

  it('listAvailableBgms returns built-in presets plus valid local audio files in bgm/', async () => {
    await withTempDir('cs-bgm-list-', async (tmp) => {
      const bgmDir = path.join(tmp, 'bgm');
      fs.mkdirSync(bgmDir, { recursive: true });
      fs.writeFileSync(path.join(bgmDir, 'track_a.wav'), Buffer.alloc(64, 1));
      fs.writeFileSync(path.join(bgmDir, '.hidden.wav'), Buffer.alloc(64, 1));
      fs.writeFileSync(path.join(bgmDir, 'readme.txt'), 'not audio');
      fs.writeFileSync(path.join(bgmDir, 'empty.wav'), Buffer.alloc(0));

      const catalog = listAvailableBgms({ workspaceRoot: tmp });
      assert.equal(catalog.bgmDir, path.resolve(bgmDir));
      const presetIds = catalog.presets.map((p) => p.id);
      assert.deepEqual(presetIds, ['pulse', 'cinematic', 'tense']);
      assert.ok(catalog.presets.every((p) => p.source === 'builtin' && p.bpm > 0 && p.name));
      assert.equal(BUILTIN_BGM_PRESETS.length, 3);

      assert.equal(catalog.files.length, 1);
      assert.equal(catalog.files[0].id, 'track_a.wav');
      assert.equal(catalog.files[0].name, 'track_a.wav');
      assert.equal(catalog.files[0].source, 'local');
      assert.equal(catalog.files[0].sizeBytes, 64);
    });
  });

  it('resolveBgmSelection resolves none/auto/presets/local files and rejects traversal, absolute, invalid ext, and missing files', async () => {
    await withTempDir('cs-bgm-resolve-', async (tmp) => {
      const bgmDir = path.join(tmp, 'bgm');
      fs.mkdirSync(bgmDir, { recursive: true });
      const validWav = path.join(bgmDir, 'my_song.wav');
      fs.writeFileSync(validWav, Buffer.alloc(128, 2));
      fs.writeFileSync(path.join(bgmDir, 'empty.wav'), Buffer.alloc(0));

      for (const noneVal of [undefined, null, '', '   ', 'none', 'NONE', 'off']) {
        assert.deepEqual(resolveBgmSelection(noneVal, tmp), { mode: 'none' });
      }

      const autoSel = resolveBgmSelection('auto', tmp);
      assert.equal(autoSel.mode, 'builtin');
      assert.equal(autoSel.id, 'pulse');

      for (const id of ['pulse', 'cinematic', 'tense', 'PULSE']) {
        const sel = resolveBgmSelection(id, tmp);
        assert.equal(sel.mode, 'builtin');
        assert.equal(sel.id, id.toLowerCase());
        assert.ok(sel.preset && sel.preset.expr);
      }

      const fileSel = resolveBgmSelection('my_song.wav', tmp);
      assert.equal(fileSel.mode, 'file');
      assert.equal(fileSel.id, 'my_song.wav');
      assert.equal(fileSel.path, fs.realpathSync(validWav));

      assert.throws(() => resolveBgmSelection('../evil.mp3', tmp), /Access denied/i);
      assert.throws(() => resolveBgmSelection('..\\evil.mp3', tmp), /Access denied/i);
      assert.throws(() => resolveBgmSelection(validWav, tmp), /Access denied/i);
      assert.throws(() => resolveBgmSelection('C:\\Windows\\Media\\chimes.wav', tmp), /Access denied/i);
      assert.throws(() => resolveBgmSelection('notes.txt', tmp), /Unsupported BGM/i);
      assert.throws(() => resolveBgmSelection('missing.wav', tmp), /not found/i);
      assert.throws(() => resolveBgmSelection('empty.wav', tmp), /empty/i);
    });
  });

  it('mixBgmIntoVideo mixes built-in pulse preset and looped local .wav (ducking true/false) with clean temp cleanup', async () => {
    const env = detectCsDemoEnv({ workspaceRoot: REPO_ROOT });
    if (!env.ffmpeg.available || !env.ffprobe.available) return;

    await withTempDir('cs-bgm-mix-', async (tmp) => {
      const bgmDir = path.join(tmp, 'bgm');
      fs.mkdirSync(bgmDir, { recursive: true });
      const videoIn = path.join(tmp, 'source_2s.mp4');
      const localWav = path.join(bgmDir, 'loop_1s.wav');
      makeTestMp4(env.ffmpeg.path, videoIn, 2.0, 440);
      execFileSync(
        env.ffmpeg.path,
        [
          '-y',
          '-f', 'lavfi',
          '-i', 'sine=frequency=220:sample_rate=48000:duration=1.0',
          '-ac', '2',
          localWav,
        ],
        { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
      );
      const srcProbe = await probeVideo(videoIn, env.ffprobe.path);

      const cases = [
        { name: 'pulse_duck', bgm: 'pulse', bgmDucking: true, mode: 'builtin' },
        { name: 'pulse_noduck', bgm: 'pulse', bgmDucking: false, mode: 'builtin' },
        { name: 'wav_duck', bgm: 'loop_1s.wav', bgmDucking: true, mode: 'file' },
        { name: 'wav_noduck', bgm: 'loop_1s.wav', bgmDucking: false, mode: 'file' },
      ];

      for (const tc of cases) {
        const outPath = path.join(tmp, `${tc.name}.mp4`);
        const res = await mixBgmIntoVideo({
          videoPath: videoIn,
          outputPath: outPath,
          bgm: tc.bgm,
          workspaceRoot: tmp,
          bgmVolume: 0.3,
          bgmDucking: tc.bgmDucking,
          ffmpegPath: env.ffmpeg.path,
          ffprobePath: env.ffprobe.path,
        });

        assert.equal(res.applied, true, `case ${tc.name}`);
        assert.equal(res.mode, tc.mode, `case ${tc.name}`);
        assert.equal(res.ducking, tc.bgmDucking, `case ${tc.name}`);
        assert.ok(fs.existsSync(outPath) && fs.statSync(outPath).size > 1000, `case ${tc.name}`);

        const mixedProbe = await probeVideo(outPath, env.ffprobe.path);
        assert.equal(mixedProbe.audio?.codec, 'aac', `case ${tc.name}`);
        assert.equal(mixedProbe.audio?.sampleRate, 48000, `case ${tc.name}`);
        assert.equal(mixedProbe.audio?.channels, 2, `case ${tc.name}`);
        assert.ok(
          Math.abs(mixedProbe.durationSec - srcProbe.durationSec) <= 0.25,
          `case ${tc.name}: expected duration ~${srcProbe.durationSec}s, got ${mixedProbe.durationSec}s`,
        );

        const leftovers = fs.readdirSync(tmp).filter((f) => f.startsWith('.tmp-bgm-'));
        assert.deepEqual(leftovers, [], `case ${tc.name}: leftover temp files found: ${leftovers.join(', ')}`);
      }
    });
  });

  it('applyBgmToRenderedVideo remixes MP4 with bgm="compose", updates companion storyboard, cleans temp dirs, and rejects traversal', async () => {
    const env = detectCsDemoEnv({ workspaceRoot: REPO_ROOT });
    if (!env.ffmpeg.available || !env.ffprobe.available) return;

    await withTempDir('cs-bgm-apply-', async (tmp) => {
      const rendersDir = path.join(tmp, 'renders');
      fs.mkdirSync(rendersDir, { recursive: true });
      const outsideMp4 = path.join(tmp, 'outside.mp4');
      const srcName = 'source_reel.mp4';
      const srcPath = path.join(rendersDir, srcName);
      makeTestMp4(env.ffmpeg.path, srcPath, 2.0, 440);
      fs.copyFileSync(srcPath, outsideMp4);

      const companionPath = path.join(rendersDir, `${srcName}.storyboard.json`);
      fs.writeFileSync(
        companionPath,
        JSON.stringify({
          version: 1,
          demo: { tickrate: 64 },
          summary: { totalDurationSec: 2.0 },
          segments: [
            {
              id: 'r1_awp_test',
              killCount: 2,
              tags: ['2K'],
              subSegments: [
                { startTick: 1000, endTick: 1064, durationSec: 1.0, kills: [{ tick: 1032, weapon: 'awp' }] },
                { startTick: 2000, endTick: 2064, durationSec: 1.0, kills: [{ tick: 2032, weapon: 'awp' }] },
              ],
            },
          ],
        }),
      );

      const res = await applyBgmToRenderedVideo({
        videoPath: srcName,
        outputName: 'remixed_reel.mp4',
        bgm: 'compose',
        bgmStyle: 'epic',
        bgmBpm: 126,
        bgmKey: 'D',
        bgmScale: 'minor',
        bgmSeed: 'apply-seed-1',
        bgmVolume: 0.3,
        bgmDucking: true,
        workspaceRoot: tmp,
        ffmpegPath: env.ffmpeg.path,
        ffprobePath: env.ffprobe.path,
      });

      assert.equal(res.ok, true);
      assert.equal(res.outputFileName, 'remixed_reel.mp4');
      assert.equal(res.bgm?.applied, true);
      assert.equal(res.bgm?.mode, 'compose');
      assert.ok(res.bgm?.score && res.bgm.score.style === 'epic');
      assert.equal(res.bgm.score.bpm, 126);
      assert.equal(res.bgm.score.key, 'D');
      assert.equal(res.bgm.score.killSyncCount, 2);
      assert.deepEqual(res.bgm.score.killTimestampsSec, [0.5, 1.5]);
      assert.ok(fs.existsSync(res.outputPath) && fs.statSync(res.outputPath).size > 1000);

      const probed = await probeVideo(res.outputPath, env.ffprobe.path);
      assert.equal(probed.video?.codec, 'h264');
      assert.equal(probed.audio?.codec, 'aac');
      assert.equal(probed.audio?.sampleRate, 48000);
      assert.equal(probed.audio?.channels, 2);

      assert.ok(res.storyboardPath && fs.existsSync(res.storyboardPath));
      const updatedSb = JSON.parse(fs.readFileSync(res.storyboardPath, 'utf8'));
      assert.equal(updatedSb.bgm?.mode, 'compose');
      assert.deepEqual(updatedSb.bgm?.score, res.bgm.score);
      assert.equal(updatedSb.output?.bgm?.mode, 'compose');
      assert.deepEqual(updatedSb.output?.bgm?.score, res.bgm.score);
      assert.equal(updatedSb.remixedFrom, srcName);

      const leftovers = fs.readdirSync(rendersDir).filter((f) => f.startsWith('.tmp-apply-'));
      assert.deepEqual(leftovers, [], `Leftover .tmp-apply-* entries: ${leftovers.join(', ')}`);

      // Strict traversal rejections on videoPath and outputName.
      for (const badVideo of ['../outside.mp4', '..\\outside.mp4', outsideMp4, 'C:\\Windows\\foo.mp4']) {
        await assert.rejects(
          () => applyBgmToRenderedVideo({
            videoPath: badVideo,
            bgm: 'compose',
            workspaceRoot: tmp,
            ffmpegPath: env.ffmpeg.path,
            ffprobePath: env.ffprobe.path,
          }),
          /Access denied|Invalid|renders/i,
        );
      }
      for (const badOut of ['../evil.mp4', '..\\evil.mp4', 'sub/evil.mp4', 'C:\\evil.mp4']) {
        await assert.rejects(
          () => applyBgmToRenderedVideo({
            videoPath: srcName,
            outputName: badOut,
            bgm: 'compose',
            workspaceRoot: tmp,
            ffmpegPath: env.ffmpeg.path,
            ffprobePath: env.ffprobe.path,
          }),
          /Invalid outputName|traversal/i,
        );
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 6b. bgm-composer.js
// ---------------------------------------------------------------------------

function inspectWavBuffer(buf) {
  assert.ok(Buffer.isBuffer(buf) && buf.length > 44, 'WAV buffer must be > 44 bytes');
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  assert.equal(buf.toString('ascii', 12, 16), 'fmt ');
  assert.equal(buf.readUInt32LE(16), 16, 'PCM fmt chunk size must be 16');
  assert.equal(buf.readUInt16LE(20), 1, 'Audio format must be PCM (1)');
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const byteRate = buf.readUInt32LE(28);
  const blockAlign = buf.readUInt16LE(32);
  const bitsPerSample = buf.readUInt16LE(34);
  assert.equal(buf.toString('ascii', 36, 40), 'data');
  const dataBytes = buf.readUInt32LE(40);
  assert.equal(buf.readUInt32LE(4), 36 + dataBytes, 'RIFF chunk size mismatch');
  assert.equal(buf.length, 44 + dataBytes, 'Buffer length mismatch');
  assert.equal(byteRate, sampleRate * channels * (bitsPerSample / 8));
  assert.equal(blockAlign, channels * (bitsPerSample / 8));

  let peak = 0;
  let sumSq = 0;
  const sampleCount = dataBytes / 2;
  for (let off = 44; off < 44 + dataBytes; off += 2) {
    const s = buf.readInt16LE(off);
    const norm = s < 0 ? Math.abs(s) / 32768 : s / 32767;
    if (norm > peak) peak = norm;
    sumSq += norm * norm;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, sampleCount));
  return { channels, sampleRate, bitsPerSample, dataBytes, durationSec: dataBytes / byteRate, peak, rms };
}

describe('bgm-composer.js', () => {
  const EXPECTED_STYLES = ['epic', 'phonk', 'trap', 'synthwave', 'cinematic', 'rock'];

  it('listBgmComposeStyles returns all 6 styles with metadata', () => {
    const styles = listBgmComposeStyles();
    assert.equal(styles.length, 6);
    assert.deepEqual(styles.map((s) => s.id), EXPECTED_STYLES);
    for (const s of styles) {
      assert.ok(s.name && s.description);
      assert.ok(Number.isFinite(s.bpm) && s.bpm >= 70 && s.bpm <= 180);
      assert.ok(typeof s.key === 'string' && s.key.length > 0);
      assert.ok(typeof s.scale === 'string' && s.scale.length > 0);
      assert.ok(Array.isArray(s.progression) && s.progression.length > 0);
    }
  });

  it('composeOriginalBgm synthesizes valid non-silent normalized 48kHz 16-bit stereo PCM WAV for all 6 styles', () => {
    for (const style of EXPECTED_STYLES) {
      const res = composeOriginalBgm({ durationSec: 3, style, seed: `style-check-${style}` });
      assert.equal(res.sampleRate, BGM_SAMPLE_RATE);
      assert.equal(res.sampleRate, 48_000);
      assert.equal(res.channels, 2);
      assert.equal(res.durationSec, 3);
      assert.equal(res.score?.style, style);

      const wav = inspectWavBuffer(res.wavBuffer);
      assert.equal(wav.sampleRate, 48_000);
      assert.equal(wav.channels, 2);
      assert.equal(wav.bitsPerSample, 16);
      assert.equal(wav.durationSec, 3);
      assert.ok(wav.rms > 0.01, `Style ${style} appears silent (rms=${wav.rms})`);
      assert.ok(wav.peak > 0.1 && wav.peak <= 1.0, `Style ${style} invalid peak=${wav.peak}`);
    }
  });

  it('composeOriginalBgm is deterministic for identical seed and differs across seeds', () => {
    const a = composeOriginalBgm({ durationSec: 3, style: 'epic', seed: 'fixed-seed-42' });
    const b = composeOriginalBgm({ durationSec: 3, style: 'epic', seed: 'fixed-seed-42' });
    const c = composeOriginalBgm({ durationSec: 3, style: 'epic', seed: 'other-seed-99' });

    assert.equal(Buffer.compare(a.wavBuffer, b.wavBuffer), 0, 'Same seed must produce byte-identical WAV');
    assert.equal(a.score.seed, b.score.seed);
    assert.notEqual(Buffer.compare(a.wavBuffer, c.wavBuffer), 0, 'Different seeds must produce different WAV');
    assert.notEqual(a.score.seed, c.score.seed);
  });

  it('composeOriginalBgm honors custom agent-authored melodyNotes, chordProgression, bpm, key, and scale', () => {
    const melodyNotes = ['D4', null, 'F4', 'A4', 'C5', 'D5'];
    const chordProgression = ['i', 'iv', 'VII', 'III'];
    const res = composeOriginalBgm({
      durationSec: 3,
      style: 'synthwave',
      title: 'Agent Custom Anthem',
      bpm: 135,
      key: 'F#',
      scale: 'dorian',
      chordProgression,
      melodyNotes,
      seed: 'custom-score-1',
    });

    assert.equal(res.score.title, 'Agent Custom Anthem');
    assert.equal(res.score.melodySource, 'agent-custom');
    assert.deepEqual(res.score.chordProgression, chordProgression);
    assert.equal(res.score.bpm, 135);
    assert.equal(res.score.key, 'F#');
    assert.equal(res.score.scale, 'dorian');
    assert.deepEqual(res.score.melodyPreview, ['D4', '-', 'F4', 'A4', 'C5', 'D5']);

    const wav = inspectWavBuffer(res.wavBuffer);
    assert.equal(wav.durationSec, 3);
    assert.ok(wav.rms > 0.01 && wav.peak <= 1.0);
  });

  it('analyzeStoryboardForBgm computes exact kill timestamps across split subSegments and recommends epic for AWP 4K', () => {
    const storyboard = {
      version: 1,
      demo: { tickrate: 64 },
      summary: { totalDurationSec: 21.33 },
      segments: [
        {
          id: 'r17_awp_4k',
          killCount: 4,
          tags: ['4K'],
          subSegments: [
            {
              index: 1,
              total: 2,
              startTick: 1000,
              endTick: 1448,
              durationSec: 7,
              kills: [{ tick: 1256, weapon: 'awp' }], // +4.0s
            },
            {
              index: 2,
              total: 2,
              startTick: 3000,
              endTick: 3917,
              durationSec: 14.33,
              kills: [
                { tick: 3256, weapon: 'awp' }, // 7 + 4.0 = 11.0s
                { tick: 3600, weapon: 'awp' }, // 7 + 9.375 = 16.375s (~16.38s)
                { tick: 3725, weapon: 'awp' }, // 7 + 11.328125 = 18.328s (~18.33s)
              ],
            },
          ],
        },
      ],
    };

    const analyzed = analyzeStoryboardForBgm(storyboard);
    assert.equal(analyzed.durationSec, 21.33);
    assert.equal(analyzed.recommendedStyle, 'epic');
    assert.deepEqual(analyzed.killTimestampsSec, [4, 11, 16.375, 18.328]);
    assert.match(analyzed.summary, /4 kills.*4 AWP.*epic/i);

    // Exact decimal check matching Part 1 (7s, kill @ 4s) + Part 2 (14.33s, kills @ 11s, 16.38s, 18.33s) on 100-tick.
    const exact100 = analyzeStoryboardForBgm({
      ...storyboard,
      demo: { tickrate: 100 },
      segments: [
        {
          ...storyboard.segments[0],
          subSegments: [
            { startTick: 1000, endTick: 1700, durationSec: 7, kills: [{ tick: 1400, weapon: 'awp' }] },
            {
              startTick: 3000,
              endTick: 4433,
              durationSec: 14.33,
              kills: [
                { tick: 3400, weapon: 'awp' },
                { tick: 3938, weapon: 'awp' },
                { tick: 4133, weapon: 'awp' },
              ],
            },
          ],
        },
      ],
    });
    assert.deepEqual(exact100.killTimestampsSec, [4, 11, 16.38, 18.33]);
    assert.equal(exact100.recommendedStyle, 'epic');
  });

  it('saveComposedBgm writes safely inside temp bgm/ and rejects traversal, dotfiles, reserved names, and drive paths', async () => {
    await withTempDir('cs-bgm-save-', async (tmp) => {
      const { wavBuffer } = composeOriginalBgm({ durationSec: 2, style: 'trap', seed: 'save-test' });
      const saved = saveComposedBgm({ workspaceRoot: tmp, fileName: 'my_track.wav', wavBuffer });

      assert.equal(saved.name, 'my_track.wav');
      assert.equal(saved.id, 'my_track.wav');
      assert.equal(saved.sizeBytes, wavBuffer.length);
      assert.equal(saved.url, '/api/cs-demo/bgm/file/my_track.wav');
      assert.ok(fs.existsSync(saved.path));
      assert.equal(Buffer.compare(fs.readFileSync(saved.path), wavBuffer), 0);

      for (const badName of ['../evil.wav', '..\\evil.wav', '.hidden.wav', 'CON.wav', 'con.wav', 'C:\\evil.wav', 'D:evil.wav']) {
        assert.throws(
          () => saveComposedBgm({ workspaceRoot: tmp, fileName: badName, wavBuffer }),
          /Invalid BGM fileName/i,
          `Expected rejection for fileName=${badName}`,
        );
      }
      assert.deepEqual(fs.readdirSync(path.join(tmp, 'bgm')), ['my_track.wav']);
    });
  });
});

// ---------------------------------------------------------------------------
// 7. pack-cs-demo.js
// ---------------------------------------------------------------------------

describe('pack-cs-demo.js', () => {
  const EXPECTED_TOOLS = [
    'cs_demo_env',
    'cs_demo_list',
    'cs_demo_extract',
    'cs_demo_analyze',
    'cs_demo_highlights',
    'cs_demo_render_plan',
    'cs_demo_render',
    'cs_demo_compose_bgm',
    'cs_demo_apply_bgm',
    'cs_demo_probe',
    'cs_demo_coach_report',
    'cs_demo_montage',
  ];

  it('registers all 12 tools with strict valid JSON schemas', () => {
    const tools = createCsDemoPack({ workspaceRoot: REPO_ROOT });
    assert.equal(tools.length, 12);
    const names = tools.map((t) => t.name);
    for (const expected of EXPECTED_TOOLS) {
      assert.ok(names.includes(expected), `Missing tool ${expected}`);
    }
    for (const tool of tools) {
      assert.ok(tool.label && typeof tool.description === 'string' && typeof tool.execute === 'function');
      assert.equal(tool.parameters.type, 'object');
      assert.equal(tool.parameters.additionalProperties, false);
      assert.ok(tool.parameters.properties && typeof tool.parameters.properties === 'object');
      for (const reqKey of tool.parameters.required || []) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(tool.parameters.properties, reqKey),
          `Required prop ${reqKey} missing from ${tool.name}.parameters.properties`,
        );
      }
    }
  });

  it('executes cs_demo_env, cs_demo_list, cs_demo_render_plan, and rejects path traversal', async () => {
    const tools = createCsDemoPack({ workspaceRoot: REPO_ROOT });
    const byName = new Map(tools.map((t) => [t.name, t]));

    const envRes = await byName.get('cs_demo_env').execute({});
    assert.ok(envRes.ffmpeg && envRes.ffprobe && envRes.bestEncoder && envRes.demoparser);
    assert.equal(typeof envRes.cs2Running, 'boolean');
    assert.ok(envRes.bgm && Array.isArray(envRes.bgm.presets) && Array.isArray(envRes.bgm.files));
    assert.deepEqual(envRes.bgm.presets.map((p) => p.id), ['pulse', 'cinematic', 'tense']);
    assert.ok(Array.isArray(envRes.bgm.composeStyles) && envRes.bgm.composeStyles.length === 6);
    assert.deepEqual(
      envRes.bgm.composeStyles.map((s) => s.id),
      ['epic', 'phonk', 'trap', 'synthwave', 'cinematic', 'rock'],
    );

    for (const toolName of ['cs_demo_render_plan', 'cs_demo_render']) {
      const props = byName.get(toolName).parameters.properties;
      for (const field of ['bgm', 'bgmVolume', 'bgmDucking', 'splitGapSec']) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(props, field),
          `Missing schema property "${field}" on ${toolName}`,
        );
      }
    }
    assert.ok(
      Object.prototype.hasOwnProperty.call(byName.get('cs_demo_highlights').parameters.properties, 'splitGapSec'),
      'Missing schema property "splitGapSec" on cs_demo_highlights',
    );

    const listRes = await byName.get('cs_demo_list').execute({ includeSteamReplays: false });
    assert.ok(Array.isArray(listRes.demos));

    // Strict traversal rejections across demo & probe tools.
    for (const badPath of ['../package.json', '..\\package.json', 'C:\\Windows\\win.ini', 'demos/../../../package.json']) {
      await assert.rejects(
        async () => byName.get('cs_demo_analyze').execute({ demoPath: badPath }),
        /Access denied|Invalid|not found|\.dem/i,
      );
      await assert.rejects(
        async () => byName.get('cs_demo_render_plan').execute({ demoPath: badPath }),
        /Access denied|Invalid|not found|\.dem/i,
      );
    }
    await assert.rejects(
      async () => byName.get('cs_demo_probe').execute({ videoPath: '../package.json' }),
      /Access denied|Invalid|\.mp4|renders/i,
    );
    await assert.rejects(
      async () => byName.get('cs_demo_render').execute({ demoPath: 'match.dem', outputName: '../evil.mp4' }),
      /Invalid|Access denied|outputName|basename|not found/i,
    );

    if (HAS_REAL_DEMO) {
      const plan = await byName.get('cs_demo_render_plan').execute({
        demoPath: path.basename(REAL_DEMO_PATH),
        engine: 'hlae',
        ...(REAL_DEMO_PLAYER ? { player: REAL_DEMO_PLAYER } : {}),
        maxClips: 1,
      });
      assert.equal(plan.dryRun, true);
      assert.equal(plan.engine, 'hlae');
      assert.equal(plan.mapName, 'de_ancient');
      assert.ok(plan.storyboard && plan.storyboard.segments.length === 1);
      assert.ok(plan.hlaePlan);
      assert.equal(plan.hlaePlan.safetyCheck.insecureFlagPresent, true);
      assert.ok(plan.hlaePlan.clips.length === 1);
      assert.ok(plan.hlaePlan.clips[0].launchCommand.includes('-insecure'));
      assert.equal(plan.hlaePlan.clips[0].safetyCheck.sandboxedUserCfg, true);
      assert.ok(typeof plan.hlaePlan.clips[0].commandsXml === 'string');
    }

    // Live execute cs_demo_compose_bgm inside an isolated temp workspace root.
    await withTempDir('cs-pack-bgm-', async (tmp) => {
      const tmpTools = createCsDemoPack({ workspaceRoot: tmp });
      const tmpByName = new Map(tmpTools.map((t) => [t.name, t]));
      const composed = await tmpByName.get('cs_demo_compose_bgm').execute({
        style: 'phonk',
        durationSec: 3,
        bpm: 132,
        key: 'F#',
        scale: 'phrygian',
        melodyNotes: ['F#4', null, 'G4', 'A4', 'C#5'],
        fileName: 'pack_test.wav',
        seed: 'pack-seed',
      });
      assert.equal(composed.ok, true);
      assert.equal(composed.fileName, 'pack_test.wav');
      assert.equal(composed.url, '/api/cs-demo/bgm/file/pack_test.wav');
      assert.equal(composed.durationSec, 3);
      assert.equal(composed.sampleRate, 48_000);
      assert.equal(composed.channels, 2);
      assert.equal(composed.score.melodySource, 'agent-custom');
      const savedPath = path.join(tmp, 'bgm', 'pack_test.wav');
      assert.ok(fs.existsSync(savedPath));
      const wav = inspectWavBuffer(fs.readFileSync(savedPath));
      assert.equal(wav.sampleRate, 48_000);
      assert.equal(wav.channels, 2);
      assert.ok(wav.rms > 0.01 && wav.peak <= 1.0);

      await assert.rejects(
        () => tmpByName.get('cs_demo_compose_bgm').execute({ durationSec: 2, fileName: '../evil.wav' }),
        /Invalid BGM fileName/i,
      );
      await assert.rejects(
        () => tmpByName.get('cs_demo_apply_bgm').execute({ videoPath: '../outside.mp4', bgm: 'compose' }),
        /Access denied|Invalid|renders/i,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// 8. http-routes.js
// ---------------------------------------------------------------------------

describe('http-routes.js', () => {
  it('handles /env, /demos, /analyze, /highlights, /plan, /outputs, traversal 403 guards, and HTTP 206/416 Range streaming', async () => {
    await withTempDir('cs-http-test-', async (tmp) => {
      const demosDir = path.join(tmp, 'demos');
      const rendersDir = path.join(tmp, 'renders');
      fs.mkdirSync(demosDir, { recursive: true });
      fs.mkdirSync(rendersDir, { recursive: true });

      const sampleName = 'range_sample.mp4';
      const payload = Buffer.alloc(4096);
      for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
      fs.writeFileSync(path.join(rendersDir, sampleName), payload);
      fs.writeFileSync(path.join(rendersDir, 'range_sample.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      fs.writeFileSync(
        path.join(rendersDir, `${sampleName}.storyboard.json`),
        JSON.stringify({ version: 1, segments: [] }),
      );
      fs.writeFileSync(path.join(rendersDir, 'blocked.txt'), 'nope');
      fs.writeFileSync(path.join(tmp, 'outside.mp4'), 'secret');

      // Use REPO_ROOT if real demo exists so /analyze, /highlights, /plan run end-to-end too.
      const mediaRouter = createCsDemoRouter({ workspaceRoot: tmp });
      const repoRouter = HAS_REAL_DEMO ? createCsDemoRouter({ workspaceRoot: REPO_ROOT }) : null;

      const server = http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (url.pathname.startsWith('/api/cs-demo/repo/')) {
          res.writeHead(404);
          res.end();
          return;
        }
        const activeRouter = req.headers['x-use-repo'] === '1' && repoRouter ? repoRouter : mediaRouter;
        const handled = await activeRouter.handleRequest(req, res, url, {});
        if (!handled) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not handled' }));
        }
      });

      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();

      try {
        // Non-cs-demo path returns false (404 fallback).
        const miss = await rawHttpRequest({ port, path: '/api/other' });
        assert.equal(miss.statusCode, 404);

        // GET /api/cs-demo/env & /demos
        const envRes = await rawHttpRequest({ port, path: '/api/cs-demo/env' });
        assert.equal(envRes.statusCode, 200);
        const envJson = JSON.parse(envRes.body.toString('utf8'));
        assert.ok(envJson.ffmpeg && envJson.bestEncoder);

        const demosRes = await rawHttpRequest({ port, path: '/api/cs-demo/demos' });
        assert.equal(demosRes.statusCode, 200);
        assert.ok(Array.isArray(JSON.parse(demosRes.body.toString('utf8')).demos));

        // GET /api/cs-demo/bgm & POST /api/cs-demo/bgm/upload
        const bgmListRes = await rawHttpRequest({ port, path: '/api/cs-demo/bgm' });
        assert.equal(bgmListRes.statusCode, 200);
        const bgmListJson = JSON.parse(bgmListRes.body.toString('utf8'));
        assert.deepEqual(bgmListJson.presets.map((p) => p.id), ['pulse', 'cinematic', 'tense']);
        assert.ok(Array.isArray(bgmListJson.composeStyles) && bgmListJson.composeStyles.length === 6);
        assert.deepEqual(
          bgmListJson.composeStyles.map((s) => s.id),
          ['epic', 'phonk', 'trap', 'synthwave', 'cinematic', 'rock'],
        );
        assert.ok(Array.isArray(bgmListJson.files));
        assert.ok(bgmListJson.bgmDir);

        // Minimal valid 44-byte RIFF/WAVE header + 16 bytes of PCM silence.
        const wavBuf = Buffer.alloc(60);
        wavBuf.write('RIFF', 0);
        wavBuf.writeUInt32LE(52, 4);
        wavBuf.write('WAVE', 8);
        wavBuf.write('fmt ', 12);
        wavBuf.writeUInt32LE(16, 16);
        wavBuf.writeUInt16LE(1, 20);
        wavBuf.writeUInt16LE(1, 22);
        wavBuf.writeUInt32LE(8000, 24);
        wavBuf.writeUInt32LE(16000, 28);
        wavBuf.writeUInt16LE(2, 32);
        wavBuf.writeUInt16LE(16, 34);
        wavBuf.write('data', 36);
        wavBuf.writeUInt32LE(16, 40);

        const uploadOk = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/cs-demo/bgm/upload',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileName: 'test_track.wav', dataBase64: wavBuf.toString('base64') }),
        });
        assert.equal(uploadOk.statusCode, 201);
        const uploadOkJson = JSON.parse(uploadOk.body.toString('utf8'));
        assert.equal(uploadOkJson.ok, true);
        assert.equal(uploadOkJson.file.name, 'test_track.wav');

        const bgmAfter = JSON.parse((await rawHttpRequest({ port, path: '/api/cs-demo/bgm' })).body.toString('utf8'));
        const uploadedEntry = bgmAfter.files.find((f) => f.name === 'test_track.wav');
        assert.ok(uploadedEntry);
        assert.equal(uploadedEntry.url, '/api/cs-demo/bgm/file/test_track.wav');

        for (const badName of ['../evil.wav', '..\\evil.wav', 'sub/evil.wav', 'C:\\evil.wav']) {
          const uploadTrav = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/cs-demo/bgm/upload',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileName: badName, dataBase64: wavBuf.toString('base64') }),
          });
          assert.equal(uploadTrav.statusCode, 403, `Expected 403 for upload fileName=${badName}`);
        }

        const uploadBadExt = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/cs-demo/bgm/upload',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileName: 'notes.txt', dataBase64: Buffer.from('hello').toString('base64') }),
        });
        assert.equal(uploadBadExt.statusCode, 400);

        // GET /api/cs-demo/outputs (includes companion jpg & storyboard)
        const outRes = await rawHttpRequest({ port, path: '/api/cs-demo/outputs' });
        assert.equal(outRes.statusCode, 200);
        const outputs = JSON.parse(outRes.body.toString('utf8')).outputs;
        assert.equal(outputs.length, 1);
        assert.equal(outputs[0].name, sampleName);
        assert.equal(outputs[0].url, `/api/cs-demo/media/${sampleName}`);
        assert.equal(outputs[0].thumbnailUrl, '/api/cs-demo/media/range_sample.jpg');
        assert.ok(outputs[0].storyboard);

        // HTTP 200 full media & HEAD
        const full = await rawHttpRequest({ port, path: `/api/cs-demo/media/${sampleName}` });
        assert.equal(full.statusCode, 200);
        assert.equal(full.headers['accept-ranges'], 'bytes');
        assert.equal(full.headers['x-content-type-options'], 'nosniff');
        assert.equal(full.body.length, payload.length);
        assert.ok(full.body.equals(payload));

        const head = await rawHttpRequest({ port, method: 'HEAD', path: `/api/cs-demo/media/${sampleName}` });
        assert.equal(head.statusCode, 200);
        assert.equal(Number(head.headers['content-length']), payload.length);
        assert.equal(head.body.length, 0);

        // HTTP 206 Partial Content Range streaming
        const r206 = await rawHttpRequest({
          port,
          path: `/api/cs-demo/media/${sampleName}`,
          headers: { Range: 'bytes=0-1023' },
        });
        assert.equal(r206.statusCode, 206);
        assert.equal(r206.headers['content-range'], `bytes 0-1023/${payload.length}`);
        assert.equal(Number(r206.headers['content-length']), 1024);
        assert.ok(r206.body.equals(payload.subarray(0, 1024)));

        const suffix = await rawHttpRequest({
          port,
          path: `/api/cs-demo/media/${sampleName}`,
          headers: { Range: 'bytes=-100' },
        });
        assert.equal(suffix.statusCode, 206);
        assert.equal(suffix.headers['content-range'], `bytes 3996-4095/${payload.length}`);
        assert.ok(suffix.body.equals(payload.subarray(3996)));

        // Invalid / unsatisfiable ranges -> 416
        for (const badRange of ['bytes=999999-1000000', 'bytes=500-100', 'bytes=0-10, 20-30', 'items=0-5']) {
          const r416 = await rawHttpRequest({
            port,
            path: `/api/cs-demo/media/${sampleName}`,
            headers: { Range: badRange },
          });
          assert.equal(r416.statusCode, 416, `Expected 416 for Range: ${badRange}`);
          assert.equal(r416.headers['content-range'], `bytes */${payload.length}`);
        }

        // Strict 403 traversal guards & disallowed extension
        for (const badMedia of [
          '/api/cs-demo/media/../outside.mp4',
          '/api/cs-demo/media/%2e%2e/outside.mp4',
          '/api/cs-demo/media/%252e%252e%252foutside.mp4',
          '/api/cs-demo/media/blocked.txt',
        ]) {
          const blocked = await rawHttpRequest({ port, path: badMedia });
          assert.equal(blocked.statusCode, 403, `Expected 403 for ${badMedia}, got ${blocked.statusCode}`);
        }

        // Missing safe media -> 404, missing job -> 404, wrong method -> 405
        assert.equal((await rawHttpRequest({ port, path: '/api/cs-demo/media/does_not_exist.mp4' })).statusCode, 404);
        assert.equal((await rawHttpRequest({ port, path: '/api/cs-demo/jobs/no_such_job' })).statusCode, 404);
        assert.equal((await rawHttpRequest({ port, method: 'POST', path: '/api/cs-demo/env' })).statusCode, 405);

        // Traversal on POST /analyze and POST /render outputName
        const badAnalyze = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/cs-demo/analyze',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ demoPath: '../outside.mp4' }),
        });
        assert.equal(badAnalyze.statusCode, 403);

        // Use an existing demo file so parseSafeOutputName runs and returns 403.
        const dummyDemo = 'dummy.dem';
        fs.writeFileSync(path.join(demosDir, dummyDemo), 'header');
        const badRender = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/cs-demo/render',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ demoPath: dummyDemo, outputName: '../evil.mp4' }),
        });
        assert.equal(badRender.statusCode, 403);

        // Real demo /analyze (with caching), /highlights, /plan
        if (repoRouter) {
          const demoBase = path.basename(REAL_DEMO_PATH);
          const a1 = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/cs-demo/analyze',
            headers: { 'Content-Type': 'application/json', 'x-use-repo': '1' },
            body: JSON.stringify({ demoPath: demoBase }),
          });
          assert.equal(a1.statusCode, 200);
          const a1Json = JSON.parse(a1.body.toString('utf8'));
          assert.equal(a1Json.header.mapName, 'de_ancient');
          assert.equal(a1Json.stats.totalKills, 171);

          const a2 = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/cs-demo/analyze',
            headers: { 'Content-Type': 'application/json', 'x-use-repo': '1' },
            body: JSON.stringify({ demoPath: demoBase }),
          });
          assert.equal(a2.statusCode, 200);
          assert.equal(JSON.parse(a2.body.toString('utf8')).cached, true);

          const hlRes = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/cs-demo/highlights',
            headers: { 'Content-Type': 'application/json', 'x-use-repo': '1' },
            body: JSON.stringify({ demoPath: demoBase, ...(REAL_DEMO_PLAYER ? { player: REAL_DEMO_PLAYER } : {}), maxClips: 3 }),
          });
          assert.equal(hlRes.statusCode, 200);
          const hlJson = JSON.parse(hlRes.body.toString('utf8'));
          assert.ok(hlJson.clips.length >= 1 && hlJson.clips.length <= 3);
          assert.ok(hlJson.storyboard && hlJson.storyboard.segments.length === hlJson.clips.length);

          const planRes = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/cs-demo/plan',
            headers: { 'Content-Type': 'application/json', 'x-use-repo': '1' },
            body: JSON.stringify({ demoPath: demoBase, engine: 'hlae', ...(REAL_DEMO_PLAYER ? { player: REAL_DEMO_PLAYER } : {}), maxClips: 1 }),
          });
          assert.equal(planRes.statusCode, 200);
          const planJson = JSON.parse(planRes.body.toString('utf8'));
          assert.equal(planJson.dryRun, true);
          assert.equal(planJson.hlaePlan.safetyCheck.insecureFlagPresent, true);
          assert.ok(planJson.hlaePlan.clips[0].launchCommand.includes('-insecure'));

          const bgmPlanRes = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/cs-demo/plan',
            headers: { 'Content-Type': 'application/json', 'x-use-repo': '1' },
            body: JSON.stringify({
              demoPath: demoBase,
              bgm: 'pulse',
              bgmVolume: 0.3,
              minKills: 4,
            }),
          });
          assert.equal(bgmPlanRes.statusCode, 200);
          const bgmPlanJson = JSON.parse(bgmPlanRes.body.toString('utf8'));
          assert.equal(bgmPlanJson.dryRun, true);
          assert.equal(bgmPlanJson.splitGapSec, 12);
          assert.equal(bgmPlanJson.bgm.mode, 'builtin');
          assert.equal(bgmPlanJson.bgm.id, 'pulse');
          assert.equal(bgmPlanJson.bgm.volume, 0.3);
          assert.equal(bgmPlanJson.bgm.ducking, true);
          assert.ok(bgmPlanJson.clips.length >= 1, 'Expected at least 1 clip in /plan with minKills: 4');
          assert.ok(Array.isArray(bgmPlanJson.clips[0].segments));
        }
      } finally {
        mediaRouter.close();
        repoRouter?.close();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  it('handles /bgm/compose, /bgm/file/:name (200/HEAD/206/403), and /bgm/apply (200 + 403 traversal)', async () => {
    const env = detectCsDemoEnv({ workspaceRoot: REPO_ROOT });
    await withTempDir('cs-http-bgm-', async (tmp) => {
      const rendersDir = path.join(tmp, 'renders');
      const bgmDir = path.join(tmp, 'bgm');
      fs.mkdirSync(rendersDir, { recursive: true });
      fs.mkdirSync(bgmDir, { recursive: true });
      fs.writeFileSync(path.join(tmp, 'outside.wav'), 'secret-wav');
      fs.writeFileSync(path.join(tmp, 'outside.mp4'), 'secret-mp4');

      const hasFfmpeg = Boolean(env.ffmpeg.available && env.ffprobe.available);
      if (hasFfmpeg) {
        makeTestMp4(env.ffmpeg.path, path.join(rendersDir, 'sample.mp4'), 2.0, 440);
        fs.writeFileSync(
          path.join(rendersDir, 'sample.mp4.storyboard.json'),
          JSON.stringify({
            version: 1,
            demo: { tickrate: 64 },
            summary: { totalDurationSec: 2.0 },
            segments: [
              {
                id: 'clip1',
                killCount: 2,
                tags: ['2K'],
                subSegments: [
                  { startTick: 100, endTick: 164, durationSec: 1.0, kills: [{ tick: 132, weapon: 'awp' }] },
                  { startTick: 300, endTick: 364, durationSec: 1.0, kills: [{ tick: 332, weapon: 'awp' }] },
                ],
              },
            ],
          }),
        );
      }

      const router = createCsDemoRouter({ workspaceRoot: tmp });
      const server = http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const handled = await router.handleRequest(req, res, url, {});
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();

      try {
        // POST /api/cs-demo/bgm/compose
        const composeRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/cs-demo/bgm/compose',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            style: 'synthwave',
            title: 'HTTP Synth',
            durationSec: 3,
            bpm: 112,
            key: 'E',
            scale: 'minor',
            melodyNotes: ['E4', null, 'G4', 'B4'],
            fileName: 'http_synth.wav',
            seed: 'http-seed-1',
          }),
        });
        assert.equal(composeRes.statusCode, 201);
        const composeJson = JSON.parse(composeRes.body.toString('utf8'));
        assert.equal(composeJson.ok, true);
        assert.equal(composeJson.file?.name, 'http_synth.wav');
        assert.equal(composeJson.file?.url, '/api/cs-demo/bgm/file/http_synth.wav');
        assert.equal(composeJson.durationSec, 3);
        assert.equal(composeJson.score?.melodySource, 'agent-custom');
        assert.equal(composeJson.score?.style, 'synthwave');

        const diskWav = fs.readFileSync(path.join(bgmDir, 'http_synth.wav'));
        assert.ok(diskWav.length > 44);

        // GET /api/cs-demo/bgm/file/:name (200, HEAD, 206, 416, 403 traversal)
        const bgmGet = await rawHttpRequest({ port, path: composeJson.file.url });
        assert.equal(bgmGet.statusCode, 200);
        assert.equal(bgmGet.headers['accept-ranges'], 'bytes');
        assert.equal(bgmGet.headers['x-content-type-options'], 'nosniff');
        assert.equal(bgmGet.headers['content-type'], 'audio/wav');
        assert.ok(bgmGet.body.equals(diskWav));

        const bgmHead = await rawHttpRequest({ port, method: 'HEAD', path: composeJson.file.url });
        assert.equal(bgmHead.statusCode, 200);
        assert.equal(Number(bgmHead.headers['content-length']), diskWav.length);
        assert.equal(bgmHead.body.length, 0);

        const bgm206 = await rawHttpRequest({
          port,
          path: composeJson.file.url,
          headers: { Range: 'bytes=0-1023' },
        });
        assert.equal(bgm206.statusCode, 206);
        assert.equal(bgm206.headers['content-range'], `bytes 0-1023/${diskWav.length}`);
        assert.ok(bgm206.body.equals(diskWav.subarray(0, 1024)));

        const bgm416 = await rawHttpRequest({
          port,
          path: composeJson.file.url,
          headers: { Range: 'bytes=9999999-10000000' },
        });
        assert.equal(bgm416.statusCode, 416);

        for (const badBgmPath of [
          '/api/cs-demo/bgm/file/../outside.wav',
          '/api/cs-demo/bgm/file/%2e%2e/outside.wav',
          '/api/cs-demo/bgm/file/%252e%252e%252foutside.wav',
        ]) {
          const blocked = await rawHttpRequest({ port, path: badBgmPath });
          assert.equal(blocked.statusCode, 403, `Expected 403 for ${badBgmPath}, got ${blocked.statusCode}`);
        }

        if (hasFfmpeg) {
          // POST /api/cs-demo/bgm/apply (200)
          const applyRes = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/cs-demo/bgm/apply',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              videoName: 'sample.mp4',
              outputName: 'sample_remixed.mp4',
              bgm: 'compose',
              bgmStyle: 'epic',
              bgmBpm: 124,
              bgmVolume: 0.3,
              bgmDucking: true,
            }),
          });
          assert.equal(applyRes.statusCode, 200);
          const applyJson = JSON.parse(applyRes.body.toString('utf8'));
          assert.equal(applyJson.ok, true);
          assert.equal(applyJson.outputFileName, 'sample_remixed.mp4');
          assert.equal(applyJson.bgm?.mode, 'compose');
          assert.ok(applyJson.bgm?.score && applyJson.bgm.score.killSyncCount === 2);

          const remixedProbe = await probeVideo(path.join(rendersDir, 'sample_remixed.mp4'), env.ffprobe.path);
          assert.equal(remixedProbe.video?.codec, 'h264');
          assert.equal(remixedProbe.audio?.codec, 'aac');
          assert.equal(remixedProbe.audio?.sampleRate, 48000);
          assert.equal(remixedProbe.audio?.channels, 2);

          const updatedSb = JSON.parse(
            fs.readFileSync(path.join(rendersDir, 'sample_remixed.mp4.storyboard.json'), 'utf8'),
          );
          assert.equal(updatedSb.bgm?.mode, 'compose');
          assert.deepEqual(updatedSb.bgm?.score, applyJson.bgm.score);

          const leftovers = fs.readdirSync(rendersDir).filter((f) => f.startsWith('.tmp-apply-'));
          assert.deepEqual(leftovers, []);

          // Traversal rejections (403) on videoName and outputName.
          for (const badVideoName of ['../outside.mp4', '%2e%2e/outside.mp4', 'sub/sample.mp4', 'C:\\outside.mp4']) {
            const bad = await rawHttpRequest({
              port,
              method: 'POST',
              path: '/api/cs-demo/bgm/apply',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ videoName: badVideoName, bgm: 'compose' }),
            });
            assert.equal(bad.statusCode, 403, `Expected 403 for videoName=${badVideoName}, got ${bad.statusCode}`);
          }
          for (const badOutputName of ['../evil.mp4', '..\\evil.mp4', 'sub/evil.mp4', 'C:\\evil.mp4']) {
            const bad = await rawHttpRequest({
              port,
              method: 'POST',
              path: '/api/cs-demo/bgm/apply',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ videoName: 'sample.mp4', outputName: badOutputName, bgm: 'compose' }),
            });
            assert.equal(bad.statusCode, 403, `Expected 403 for outputName=${badOutputName}, got ${bad.statusCode}`);
          }
        }
      } finally {
        router.close();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  it('guards composer against prototype-chain keys, caps kill timestamps/notes, and rejects invalid HTTP compose params', async () => {
    const protoRes = composeOriginalBgm({
      durationSec: 2,
      style: 'constructor',
      scale: '__proto__',
      key: 'constructor',
      killTimestampsSec: Array.from({ length: 200 }, (_, i) => (i < 100 ? 0.5 : 0.5 + i * 0.0005)),
      melodyNotes: Array.from({ length: 200 }, () => 'D4'),
      bassNotes: Array.from({ length: 200 }, () => 'D2'),
      title: 'T'.repeat(300),
      seed: 'audit-guard',
    });
    assert.equal(protoRes.score.style, 'epic');
    assert.equal(protoRes.score.scale, 'minor');
    assert.equal(protoRes.score.key, 'D');
    assert.equal(protoRes.score.killSyncCount, 1); // clustered within 0.15s
    assert.equal(protoRes.score.title.length, 160);
    assert.ok(protoRes.wavBuffer.length > 44);

    const cappedRes = composeOriginalBgm({
      durationSec: 20,
      killTimestampsSec: Array.from({ length: 100 }, (_, i) => i * 0.2),
      seed: 'audit-cap',
    });
    assert.equal(cappedRes.score.killSyncCount, 64);

    await withTempDir('cs-bgm-audit-http-', async (tmp) => {
      const router = createCsDemoRouter({ workspaceRoot: tmp });
      const server = http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const handled = await router.handleRequest(req, res, url, {});
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      try {
        for (const payload of [
          { scale: '__proto__', durationSec: 3 },
          { scale: 'invalid_scale', durationSec: 3 },
          { energyCurve: 'invalid_curve', durationSec: 3 },
          { energyCurve: [0.5, 1.0], durationSec: 3 },
          { chordProgression: [{ nested: true }], durationSec: 3 },
          { melodyNotes: [{ note: 'D4' }], durationSec: 3 },
          { bpm: true, durationSec: 3 },
          { bpm: [120], durationSec: 3 },
          { durationSec: 301 },
          { durationSec: 1 },
        ]) {
          const res = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/cs-demo/bgm/compose',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          assert.equal(res.statusCode, 400, `Expected 400 for ${JSON.stringify(payload)}, got ${res.statusCode}`);
        }
      } finally {
        router.close();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  it('streams POST /api/cs-demo/demos/upload into demos/, validates PBDEMS2 magic, and rejects bad extension/traversal/oversize', async () => {
    await withTempDir('cs-demo-upload-http-', async (tmp) => {
      const router = createCsDemoRouter({ workspaceRoot: tmp });
      const server = http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const handled = await router.handleRequest(req, res, url, {});
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      try {
        const validPayload = Buffer.concat([Buffer.from('PBDEMS2\0', 'ascii'), Buffer.alloc(64, 7)]);
        const okRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/cs-demo/demos/upload?fileName=match_test.dem',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: validPayload,
        });
        assert.equal(okRes.statusCode, 201);
        const okJson = JSON.parse(okRes.body.toString('utf8'));
        assert.equal(okJson.ok, true);
        assert.equal(okJson.demo?.name, 'match_test.dem');
        assert.equal(okJson.demo?.source, 'workspace');
        assert.equal(okJson.demo?.size, validPayload.length);
        assert.ok(fs.readFileSync(path.join(tmp, 'demos', 'match_test.dem')).equals(validPayload));

        const badMagic = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/cs-demo/demos/upload?fileName=fake.dem',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: Buffer.from('NOTADEMO12345678', 'ascii'),
        });
        assert.equal(badMagic.statusCode, 400);

        const badExt = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/cs-demo/demos/upload?fileName=evil.txt',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: validPayload,
        });
        assert.equal(badExt.statusCode, 400);

        const badTraversal = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/cs-demo/demos/upload?fileName=..%2Fescape.dem',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: validPayload,
        });
        assert.equal(badTraversal.statusCode, 403);

        const badSize = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/cs-demo/demos/upload?fileName=huge.dem',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(2 * 1024 * 1024 * 1024),
          },
        });
        assert.equal(badSize.statusCode, 413);

        const leftovers = fs.readdirSync(path.join(tmp, 'demos')).filter((f) => f.includes('.tmp-'));
        assert.deepEqual(leftovers, []);
      } finally {
        router.close();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 9. CS2 Demo v2 optimizations (callouts, index, archives, lowlights, clarity, slowMo, PiP, xfade)
// ---------------------------------------------------------------------------

describe('cs-demo v2 optimizations', () => {
  it('calibrates callouts across all 9 maps and resolves place names cleanly', () => {
    assert.equal(SUPPORTED_MAPS.length, 9);
    for (const mapName of SUPPORTED_MAPS) {
      const meta = getMapMeta(mapName);
      assert.ok(Array.isArray(meta.callouts) && meta.callouts.length >= 12, `${mapName} callouts`);
      for (const c of meta.callouts) {
        const pt = worldToRadar(c.x, c.y, c.z ?? 0, meta, 1024);
        assert.ok(pt.px >= 0 && pt.px <= 1024 && pt.py >= 0 && pt.py <= 1024, `${mapName}:${c.name} in bounds`);
      }
    }
    assert.equal(formatPlaceName('BombsiteA'), 'A 点');
    assert.equal(formatPlaceName('TSideLower'), 'T 下层');
    const byPlace = resolveCallout('de_ancient', 0, 0, 0, 'BombsiteB');
    assert.equal(byPlace?.source, 'place_name');
    assert.equal(byPlace?.label, 'B 点');
    const byCoord = resolveCallout('de_ancient', -575, -454, 66, '');
    assert.equal(byCoord?.source, 'callout');
    assert.equal(byCoord?.label, '中路');
  });

  it('extracts .dem.gz safely, validates PBDEMS2 header, and indexes/searches via SQLite', async () => {
    await withTempDir('q-v2-idx-', async (tmp) => {
      const demosDir = path.join(tmp, 'demos');
      fs.mkdirSync(demosDir, { recursive: true });
      const validDemo = Buffer.concat([Buffer.from('PBDEMS2\0', 'ascii'), Buffer.alloc(1024, 0x2a)]);
      const gzPath = path.join(demosDir, 'my_match.dem.gz');
      fs.writeFileSync(gzPath, gzipSync(validDemo));

      const archives = listDemoArchives({ workspaceRoot: tmp, includeSteamReplays: false, includeExtraDirs: false });
      assert.equal(archives.length, 1);
      assert.equal(archives[0].format, 'gz');

      const extracted = await extractDemoArchive({ archivePath: gzPath, workspaceRoot: tmp });
      assert.equal(extracted.ok, true);
      assert.equal(extracted.fileName, 'my_match.dem');
      assert.equal(fs.existsSync(gzPath), true);

      const badGz = path.join(demosDir, 'fake.dem.gz');
      fs.writeFileSync(badGz, gzipSync(Buffer.from('NOT_A_DEMO_FILE_12345', 'ascii')));
      await assert.rejects(() => extractDemoArchive({ archivePath: badGz, workspaceRoot: tmp }), /magic|header|invalid/i);

      const idx = openDemoIndex({ workspaceRoot: tmp, dbPath: ':memory:' });
      try {
        const entry = { id: 'e1', name: 'my_match.dem', path: extracted.outputPath, size: extracted.size, mtimeMs: 123456, source: 'workspace' };
        const fakeSummary = {
          fileName: 'my_match.dem',
          header: { mapName: 'de_mirage', tickrate: 64 },
          stats: { totalRounds: 24, ctScore: 13, tScore: 11, totalKills: 160, totalDurationSec: 2100 },
          players: [{ steamId: '76561198000000001', name: 'Tester', team: 'CT', kills: 25, deaths: 12, assists: 5, adr: 98 }],
          rounds: [{ roundNum: 1, startTick: 100, endTick: 5000, freezeEndTick: 200, winnerTeam: 'CT', isWarmup: false, isPistol: true }],
          kills: [],
          bombEvents: [],
        };
        upsertDemoMeta(entry, fakeSummary, { index: idx });
        const found = await enrichAndSearchDemos({
          demos: [entry],
          map: 'mirage',
          player: 'Tester',
          query: '13:11',
          index: idx,
        });
        assert.equal(found.matchedCount, 1);
        assert.equal(found.demos[0].score, '13:11');
        assert.equal(found.demos[0].indexed, true);
      } finally {
        idx.close();
      }
    });
  });

  it('detects economy highlights and lowlights modes cleanly', () => {
    const p = [
      { steamId: '76561198000000001', userId: 1, name: 'AceGuy', team: 'CT', kills: 2, deaths: 1, assists: 0, damage: 200, adr: 100, hsPercent: 50, kdr: 2, kast: 100, mvps: 1 },
      { steamId: '76561198000000002', userId: 2, name: 'Ally', team: 'CT', kills: 0, deaths: 1, assists: 0, damage: 0, adr: 0, hsPercent: 0, kdr: 0, kast: 0, mvps: 0 },
      { steamId: '76561198000000003', userId: 3, name: 'Enemy', team: 'T', kills: 1, deaths: 1, assists: 0, damage: 100, adr: 50, hsPercent: 0, kdr: 1, kast: 100, mvps: 0 },
    ];
    const demo = {
      fileName: 'synth.dem',
      header: { mapName: 'de_ancient', tickrate: 64 },
      stats: { totalRounds: 1, ctScore: 1, tScore: 0 },
      players: p,
      rounds: [{
        roundNum: 2,
        startTick: 1000,
        freezeEndTick: 1500,
        endTick: 6000,
        winnerTeam: 'CT',
        isWarmup: false,
        isPistol: false,
        bombPlanted: true,
        bombDefused: false,
        bombExploded: true,
        economy: { ctEquipAvg: 1200, tEquipAvg: 4200, ctRoundType: 'ECO', tRoundType: 'FULL_BUY' },
        nearDefuseMiss: { tick: 5600, playerSteamId: p[1].steamId, playerName: p[1].name, hasKit: true, secBeforeExplode: 4.5, site: 'A' },
      }],
      kills: [
        {
          tick: 2200, roundNum: 2, secInRound: 10.9,
          attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT',
          victimSteamId: p[2].steamId, victimName: p[2].name, victimTeam: 'T',
          weapon: 'deagle', headshot: true, assistedflash: true, isFirstKill: true,
          attackerPlace: 'BombsiteA', victimPlace: 'MainHall',
          victimShotsInDuel: 8, victimDamageInDuel: 0,
        },
        {
          tick: 3000, roundNum: 2, secInRound: 23.4,
          attackerSteamId: p[0].steamId, attackerName: p[0].name, attackerTeam: 'CT',
          victimSteamId: p[1].steamId, victimName: p[1].name, victimTeam: 'CT',
          weapon: 'hegrenade', isTeamKill: true, isSuicide: false,
        },
      ],
      bombEvents: [],
      teamDamageEvents: [],
    };
    const hl = detectHighlights(demo, { maxClips: 5 });
    assert.equal(hl.mode, 'highlights');
    assert.ok(hl.clips[0].tags.includes('ECO_WIN'));
    assert.ok(hl.clips[0].tags.includes('FLASH_ASSIST'));
    assert.equal(hl.clips[0].callout?.label, 'A 点');

    const ll = detectLowlights(demo, { maxClips: 5 });
    assert.equal(ll.mode, 'lowlights');
    assert.ok(ll.clips.some((c) => c.tags.includes('TEAM_KILL')));
    assert.ok(ll.clips.some((c) => c.tags.includes('WHIFF')));
    assert.ok(ll.clips.some((c) => c.tags.includes('NEAR_DEFUSE')));
    const sb = buildStoryboard(demo, ll);
    assert.equal(sb.mode, 'lowlights');
  });

  it('supports quality presets, sandbox video config, and slowMo scheduling in HLAE', () => {
    assert.equal(resolveQualityCrf('standard'), 19);
    assert.equal(resolveQualityCrf('high'), 16);
    assert.equal(resolveQualityCrf('ultra'), 13);
    assert.equal(resolveQualityCrf('high', 22), 22);

    const nvenc = buildFfmpegEncoderArgs('h264_nvenc', { fps: 60, quality: 'high' });
    assert.match(nvenc.args, /-rc vbr -cq 16/);
    assert.match(nvenc.args, /-temporal-aq 1/);

    const videoCfg = buildSandboxVideoConfig({ width: 1920, height: 1080, quality: 'high' });
    assert.match(videoCfg, /"setting\.defaultres"\s+"1920"/);
    assert.match(videoCfg, /"setting\.defaultresheight"\s+"1080"/);
    assert.match(videoCfg, /"setting\.r_csgo_fsr_upscaling"\s+"0"/);
    assert.match(videoCfg, /"setting\.mat_viewportscale"\s+"1\.000000"/);

    const cfg = buildHlaeClipConfig({
      demoPath: path.join(os.tmpdir(), 'test.dem'),
      clip: {
        id: 'slow_test',
        startTick: 1000,
        endTick: 2200,
        playerSteamId: '76561198000000001',
        focusTicks: [1500, 1900],
      },
      outputDir: path.join(os.tmpdir(), 'out'),
      ffmpegPath: 'ffmpeg.exe',
      width: 1920,
      height: 1080,
      fps: 60,
      quality: 'high',
      slowMo: true,
    });
    assert.ok(cfg.slowMoWindows.length === 1);
    assert.match(cfg.commandsXml, /demo_timescale 0\.45/);
    assert.match(cfg.commandsXml, /demo_timescale 1/);
  });

  it('renders xfade transitions and mini-radar PiP clip with real FFmpeg when available', async () => {
    const env = detectCsDemoEnv({ workspaceRoot: REPO_ROOT });
    if (!env.ffmpeg?.available || !env.ffprobe?.available) return;
    await withTempDir('q-v2-fx-', async (tmp) => {
      const c1 = path.join(tmp, 'c1.mp4');
      const c2 = path.join(tmp, 'c2.mp4');
      const xfadeOut = path.join(tmp, 'xfade.mp4');
      for (const [p, color] of [[c1, '0x1e293b'], [c2, '0x0f766e']]) {
        execFileSync(env.ffmpeg.path, [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', `color=c=${color}:s=640x360:r=30:d=1.2`,
          '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
          '-t', '1.2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', p,
        ], { windowsHide: true });
      }
      const res = await concatClips([c1, c2], xfadeOut, {
        ffmpegPath: env.ffmpeg.path,
        ffprobePath: env.ffprobe.path,
        encoder: 'libx264',
        quality: 'high',
        transition: 'fadeblack',
        fadeSec: 0.3,
      });
      assert.equal(res.method, 'xfade');
      assert.ok(res.durationSec > 1.8 && res.durationSec < 2.3);

      const pipOut = path.join(tmp, 'pip.mp4');
      const pip = await renderMiniRadarClip({
        parsedDemo: {
          header: { mapName: 'de_ancient', tickrate: 64 },
          players: [{ steamId: '76561198000000001', name: 'P1', team: 'CT' }],
          kills: [],
          bombEvents: [],
          grenades: [],
        },
        clip: { id: 'p1', roundNum: 1, startTick: 100, endTick: 164, playerSteamId: '76561198000000001', playerName: 'P1', team: 'CT', kills: [] },
        ffmpegPath: env.ffmpeg.path,
        encoder: 'libx264',
        quality: 'high',
        outputPath: pipOut,
        size: 200,
        fps: 15,
      });
      assert.equal(pip.width, 200);
      assert.equal(pip.height, 200);
      assert.equal(pip.hasAudio, false);
    });
  });

  it('chains atempo safely and extends clip duration with FFmpeg slowMo post-processing', async () => {
    assert.equal(buildAtempoChain(0.45), 'atempo=0.5,atempo=0.900000');
    assert.equal(buildAtempoChain(0.25), 'atempo=0.5,atempo=0.500000');
    assert.equal(buildAtempoChain(0.75), 'atempo=0.750000');

    const windows = computeSlowMoWindows(
      { startTick: 1000, endTick: 1640, focusTicks: [1300, 1500] },
      true,
      10,
      64,
    );
    assert.equal(windows.length, 1);
    assert.equal(windows[0].factor, 0.45);
    assert.ok(windows[0].endSec > windows[0].startSec);

    const env = detectCsDemoEnv({ workspaceRoot: REPO_ROOT });
    if (!env.ffmpeg?.available || !env.ffprobe?.available) return;
    await withTempDir('q-v2-slowmo-', async (tmp) => {
      const src = path.join(tmp, 'src.mp4');
      const out = path.join(tmp, 'slow.mp4');
      execFileSync(env.ffmpeg.path, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=640x360:r=60:d=3.0',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3.0',
        '-t', '3.0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src,
      ], { windowsHide: true });
      const res = await applySlowMoPostProcess({
        inputPath: src,
        outputPath: out,
        windows: [{ startSec: 1.0, endSec: 2.0, factor: 0.45 }],
        ffmpegPath: env.ffmpeg.path,
        ffprobePath: env.ffprobe.path,
        encoder: 'libx264',
        fps: 60,
        quality: 'high',
      });
      assert.equal(res.applied, true);
      // 1s normal + 1s / 0.45 (~2.22s) slow + 1s normal = ~4.22s
      assert.ok(res.durationSec > 4.0 && res.durationSec < 4.5, `Expected ~4.22s, got ${res.durationSec}`);
      const probed = await probeVideo(out, env.ffprobe.path);
      assert.equal(probed.audio?.codec, 'aac');
      assert.equal(Math.round(probed.video?.fps || 0), 60);
    });
  });
});
