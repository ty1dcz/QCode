import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  detectCsDemoEnv,
  renderSeasonMontage,
  createRenderJobManager,
  probeVideo,
} from '../src/cs-demo/index.js';
import { createCsDemoRouter } from '../src/cs-demo/http-routes.js';
import { openAppDatabase } from '../src/runtime/sqlite-db.js';
import { createRenderJobStore } from '../src/runtime/sqlite-store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

async function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeSyntheticSummary(mapName = 'de_mirage', { killsInRound1 = 3 } = {}) {
  const kills = [];
  for (let i = 0; i < killsInRound1; i += 1) {
    kills.push({
      roundNum: 1,
      tick: 1400 + i * 24,
      attackerSteamId: '76561198000000001',
      attackerName: 'AcePlayer',
      attackerTeam: 'CT',
      victimSteamId: `7656119800000001${i}`,
      victimName: `Enemy${i + 1}`,
      victimTeam: 'T',
      weapon: 'awp',
      headshot: i % 2 === 0,
      attackerX: -1200 + i * 20,
      attackerY: -800,
      victimX: -600,
      victimY: -500,
    });
  }

  return {
    header: { mapName, tickrate: 64 },
    mapName,
    tickrate: 64,
    score: { ct: 13, t: 9 },
    players: [
      { steamId: '76561198000000001', name: 'AcePlayer', team: 'CT', kills: 24, deaths: 12, assists: 4, adr: 95, hsPercent: 50, mvps: 4 },
      { steamId: '76561198000000010', name: 'Enemy1', team: 'T', kills: 15, deaths: 18, assists: 2, adr: 72, hsPercent: 40, mvps: 1 },
    ],
    rounds: [
      { roundNum: 1, startTick: 1300, freezeEndTick: 1368, endTick: 1620, windowEndTick: 1650, winnerTeam: 'CT', isWarmup: false },
    ],
    kills,
    bombEvents: [],
    grenades: [],
  };
}

function makeSyntheticClipMp4(ffmpegPath, outPath, { durationSec = 1.8, color = '0x1e293b', freq = 440, width = 640, height = 360, fps = 30 } = {}) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  execFileSync(
    ffmpegPath,
    [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `color=c=${color}:s=${width}x${height}:r=${fps}:d=${durationSec}`,
      '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=48000:duration=${durationSec}`,
      '-t', String(durationSec),
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
      '-movflags', '+faststart',
      outPath,
    ],
    { windowsHide: true },
  );
}

function rawHttpRequest({ port, method = 'GET', path: reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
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

async function waitForJobTerminal(manager, jobId, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = manager.getJob(jobId);
    if (job && job.status !== 'queued' && job.status !== 'running') {
      return job;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for job ${jobId} to settle`);
}

describe('CS2 Multi-Demo Season Montage render pipeline, job queue & HTTP routes', () => {
  it('rejects empty demoPaths, zero matched clips, traversal outputName, and pre-aborted signals cleanly', async () => {
    await withTempDir('q-montage-err-', async (tmp) => {
      await assert.rejects(
        () => renderSeasonMontage({ workspaceRoot: tmp, demoPaths: [] }),
        /non-empty demoPaths/i,
      );

      await assert.rejects(
        () =>
          renderSeasonMontage({
            workspaceRoot: tmp,
            demoPaths: [path.join(tmp, 'demos', 'm1.dem')],
            player: 'AcePlayer',
            minKills: 5,
            parseSummaryFn: () => makeSyntheticSummary('de_mirage', { killsInRound1: 2 }),
          }),
        /No highlights found/i,
      );

      for (const badOut of ['../evil.mp4', '..\\evil.mp4', 'sub/evil.mp4', 'C:\\evil.mp4', '.hidden.mp4']) {
        await assert.rejects(
          () =>
            renderSeasonMontage({
              workspaceRoot: tmp,
              demoPaths: [path.join(tmp, 'demos', 'm1.dem')],
              outputName: badOut,
              parseSummaryFn: () => makeSyntheticSummary('de_mirage', { killsInRound1: 3 }),
            }),
          /Invalid outputName/i,
          `Expected invalid outputName rejection for ${badOut}`,
        );
      }

      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () =>
          renderSeasonMontage({
            workspaceRoot: tmp,
            demoPaths: [path.join(tmp, 'demos', 'm1.dem')],
            signal: ac.signal,
            parseSummaryFn: () => makeSyntheticSummary('de_mirage', { killsInRound1: 3 }),
          }),
        (err) => err?.name === 'AbortError',
      );
    });
  });

  it('renders an end-to-end 16:9 multi-demo montage with unified kill-synced BGM, thumbnail, storyboard & temp cleanup', async () => {
    const env = detectCsDemoEnv({ workspaceRoot: REPO_ROOT });
    if (!env.ffmpeg?.available || !env.ffprobe?.available) return;

    await withTempDir('q-montage-16x9-', async (tmp) => {
      const demosDir = path.join(tmp, 'demos');
      fs.mkdirSync(demosDir, { recursive: true });
      const d1 = path.join(demosDir, 'match_mirage.dem');
      const d2 = path.join(demosDir, 'match_inferno.dem');
      fs.writeFileSync(d1, 'PBDEMS2\0dummy1');
      fs.writeFileSync(d2, 'PBDEMS2\0dummy2');

      const s1 = makeSyntheticSummary('de_mirage', { killsInRound1: 4 });
      const s2 = makeSyntheticSummary('de_inferno', { killsInRound1: 3 });
      const events = [];

      const res = await renderSeasonMontage({
        workspaceRoot: tmp,
        demoPaths: [d1, d2],
        player: 'AcePlayer',
        minKills: 3,
        maxClips: 4,
        width: 640,
        height: 360,
        fps: 30,
        quality: 'standard',
        transition: 'fade',
        transitionSec: 0.35,
        bgm: 'compose',
        bgmStyle: 'epic',
        bgmSeed: 'montage-test-seed',
        outputName: 'season_s1_test',
        aspect: '16:9',
        onProgress: (info) => events.push(info),
        parseSummaryFn: (p) => (p.toLowerCase().includes('inferno') ? s2 : s1),
        renderClipFn: async ({ index, outputPath, ffmpegPath }) => {
          makeSyntheticClipMp4(ffmpegPath, outputPath, {
            durationSec: 1.8,
            color: index === 0 ? '0x1e293b' : '0x0f766e',
            freq: index === 0 ? 440 : 523,
            width: 640,
            height: 360,
            fps: 30,
          });
        },
      });

      assert.equal(res.kind, 'montage');
      assert.equal(res.demoCount, 2);
      assert.equal(res.clipCount, 2);
      assert.equal(res.aspect, '16:9');
      assert.equal(res.outputFileName, 'season_s1_test.mp4');
      assert.equal(res.outputUrl, '/api/cs-demo/media/season_s1_test.mp4');
      assert.ok(fs.existsSync(res.outputPath), 'Final stitched MP4 should exist inside renders/');
      assert.equal(path.dirname(res.outputPath), fs.realpathSync(path.join(tmp, 'renders')));

      // Verify stitched video & mixed audio via ffprobe
      const probed = await probeVideo(res.outputPath, env.ffprobe.path);
      assert.equal(probed.video?.codec, 'h264');
      assert.equal(probed.video?.width, 640);
      assert.equal(probed.video?.height, 360);
      assert.equal(probed.audio?.codec, 'aac');
      assert.equal(probed.audio?.sampleRate, 48000);
      assert.equal(probed.audio?.channels, 2);
      assert.ok(probed.durationSec > 2.6 && probed.durationSec < 4.0, `Unexpected montage duration: ${probed.durationSec}`);

      // Verify unified original BGM composition
      assert.equal(res.bgm?.applied, true);
      assert.equal(res.bgm?.mode, 'compose');
      assert.ok(res.bgm?.fileName && fs.existsSync(path.join(tmp, 'bgm', res.bgm.fileName)));
      assert.equal(res.bgm?.score?.style, 'epic');
      assert.ok(res.bgm?.score?.killSyncCount >= 1);

      // Verify companion JPEG thumbnail
      assert.ok(res.thumbnailPath && fs.existsSync(res.thumbnailPath));
      const thumbBytes = fs.readFileSync(res.thumbnailPath);
      assert.ok(thumbBytes.length > 100);
      assert.equal(thumbBytes[0], 0xff);
      assert.equal(thumbBytes[1], 0xd8);

      // Verify companion .storyboard.json with multi-demo provenance + timeline
      assert.ok(res.storyboardPath && fs.existsSync(res.storyboardPath));
      const sb = JSON.parse(fs.readFileSync(res.storyboardPath, 'utf8'));
      assert.equal(sb.kind, 'season-montage');
      assert.equal(sb.demoCount, 2);
      assert.equal(sb.clipCount, 2);
      assert.equal(sb.analyzedDemos.length, 2);
      assert.equal(sb.timeline.length, 2);
      assert.equal(sb.timeline[0].mapName, 'de_mirage');
      assert.equal(sb.timeline[1].mapName, 'de_inferno');
      assert.ok(Array.isArray(sb.globalKillTimestampsSec) && sb.globalKillTimestampsSec.length >= 6);
      assert.equal(sb.output.fileName, 'season_s1_test.mp4');

      // Verify progress events & clean temp dir removal
      const stages = new Set(events.map((e) => e.stage));
      for (const expectedStage of ['plan', 'render', 'concat', 'bgm', 'thumbnail', 'probe', 'done']) {
        assert.ok(stages.has(expectedStage), `Missing progress stage "${expectedStage}"`);
      }
      assert.ok(events.every((e) => Number.isFinite(e.progress) && e.progress >= 0 && e.progress <= 100));
      const leftovers = fs.readdirSync(path.join(tmp, 'renders')).filter((n) => n.startsWith('.tmp-montage-'));
      assert.deepEqual(leftovers, []);
    });
  });

  it('converts final montage to 1080x1920 when aspect="9:16" and supports bgm="none"', async () => {
    const env = detectCsDemoEnv({ workspaceRoot: REPO_ROOT });
    if (!env.ffmpeg?.available || !env.ffprobe?.available) return;

    await withTempDir('q-montage-9x16-', async (tmp) => {
      const demosDir = path.join(tmp, 'demos');
      fs.mkdirSync(demosDir, { recursive: true });
      const d1 = path.join(demosDir, 'match_a.dem');
      const d2 = path.join(demosDir, 'match_b.dem');
      fs.writeFileSync(d1, 'PBDEMS2\0a');
      fs.writeFileSync(d2, 'PBDEMS2\0b');

      const s1 = makeSyntheticSummary('de_mirage', { killsInRound1: 3 });
      const s2 = makeSyntheticSummary('de_ancient', { killsInRound1: 3 });

      const res = await renderSeasonMontage({
        workspaceRoot: tmp,
        demoPaths: [d1, d2],
        player: 'AcePlayer',
        minKills: 3,
        maxClips: 2,
        width: 640,
        height: 360,
        fps: 30,
        quality: 'standard',
        transition: 'none',
        bgm: 'none',
        aspect: '9:16',
        outputName: 'vertical_montage.mp4',
        parseSummaryFn: (p) => (p.toLowerCase().includes('match_b') ? s2 : s1),
        renderClipFn: async ({ outputPath, ffmpegPath }) => {
          makeSyntheticClipMp4(ffmpegPath, outputPath, {
            durationSec: 1.2,
            color: '0x334155',
            freq: 330,
            width: 640,
            height: 360,
            fps: 30,
          });
        },
      });

      assert.equal(res.aspect, '9:16');
      assert.equal(res.bgm?.applied, false);
      assert.equal(res.bgm?.mode, 'none');

      const probed = await probeVideo(res.outputPath, env.ffprobe.path);
      assert.equal(probed.video?.width, 1080);
      assert.equal(probed.video?.height, 1920);
      assert.ok(fs.existsSync(res.thumbnailPath));
      assert.ok(fs.existsSync(res.storyboardPath));
      const sb = JSON.parse(fs.readFileSync(res.storyboardPath, 'utf8'));
      assert.equal(sb.aspect, '9:16');
      assert.equal(sb.output.width, 1080);
      assert.equal(sb.output.height, 1920);
    });
  });

  it('queues, persists, completes, and recovers montage jobs via createRenderJobManager.startMontageJob + SQLite jobStore', async () => {
    const env = detectCsDemoEnv({ workspaceRoot: REPO_ROOT });
    await withTempDir('q-montage-jobs-', async (tmp) => {
      const dbHandle = openAppDatabase({ dbPath: ':memory:' });
      try {
        const jobStore = createRenderJobStore(dbHandle);
        const manager = createRenderJobManager({ workspaceRoot: tmp, jobStore });

        assert.throws(() => manager.startMontageJob({}), /non-empty params\.demoPaths/i);
        assert.throws(() => manager.startMontageJob({ demoPaths: [] }), /non-empty params\.demoPaths/i);

        if (env.ffmpeg?.available && env.ffprobe?.available) {
          const demosDir = path.join(tmp, 'demos');
          fs.mkdirSync(demosDir, { recursive: true });
          const d1 = path.join(demosDir, 'j1.dem');
          const d2 = path.join(demosDir, 'j2.dem');
          fs.writeFileSync(d1, 'PBDEMS2\0j1');
          fs.writeFileSync(d2, 'PBDEMS2\0j2');

          const initial = manager.startMontageJob({
            demoPaths: [d1, d2],
            player: 'AcePlayer',
            minKills: 3,
            maxClips: 2,
            width: 640,
            height: 360,
            fps: 30,
            quality: 'standard',
            bgm: 'none',
            outputName: 'queued_montage.mp4',
            parseSummaryFn: (p) => makeSyntheticSummary(p.includes('j2') ? 'de_inferno' : 'de_mirage', { killsInRound1: 3 }),
            renderClipFn: async ({ outputPath, ffmpegPath }) => {
              makeSyntheticClipMp4(ffmpegPath, outputPath, { durationSec: 1.0, width: 640, height: 360, fps: 30 });
            },
          });

          assert.equal(initial.status, 'queued');
          assert.equal(initial.kind, 'montage');

          const done = await waitForJobTerminal(manager, initial.id);
          assert.equal(done.status, 'done', `Expected done, got error=${done.error}`);
          assert.equal(done.progress, 100);
          assert.equal(done.outputUrl, '/api/cs-demo/media/queued_montage.mp4');
          assert.equal(done.thumbnailUrl, '/api/cs-demo/media/queued_montage.jpg');
          assert.equal(done.storyboardUrl, '/api/cs-demo/media/queued_montage.mp4.storyboard.json');
          assert.equal(done.clips.length, 2);

          const stored = jobStore.getJob(initial.id);
          assert.equal(stored?.status, 'done');
          assert.equal(stored?.params?.kind, 'montage');
          assert.deepEqual(stored?.params?.demoPaths, [d1, d2]);
        }

        // Verify restart recovery & resumeJob for an interrupted montage job
        const now = new Date().toISOString();
        jobStore.upsertJob(
          {
            id: 'montage_interrupted_1',
            status: 'running',
            engine: 'radar',
            demoName: 'Season Montage (2 demos)',
            player: 'AcePlayer',
            progress: 45,
            stage: 'render',
            message: 'Rendering before restart',
            createdAt: now,
          },
          {
            kind: 'montage',
            demoPaths: [path.join(tmp, 'demos', 'missing_a.dem'), path.join(tmp, 'demos', 'missing_b.dem')],
            engine: 'radar',
            player: 'AcePlayer',
            minKills: 3,
          },
        );

        const manager2 = createRenderJobManager({ workspaceRoot: tmp, jobStore });
        const recovered = manager2.getJob('montage_interrupted_1');
        assert.equal(recovered?.status, 'interrupted');
        assert.equal(recovered?.kind, 'montage');
        assert.equal(recovered?.canResume, true);

        const resumed = manager2.resumeJob('montage_interrupted_1');
        assert.equal(resumed?.status, 'queued');
        const settled = await waitForJobTerminal(manager2, 'montage_interrupted_1');
        assert.equal(settled.status, 'error');
        assert.match(settled.error || '', /No highlights found/i);
      } finally {
        dbHandle.close();
      }
    });
  });

  it('handles POST /api/cs-demo/montage/render (202 + traversal 403 guards) and POST /api/cs-demo/montage', async () => {
    await withTempDir('q-montage-http-', async (tmp) => {
      const demosDir = path.join(tmp, 'demos');
      fs.mkdirSync(demosDir, { recursive: true });
      fs.writeFileSync(path.join(tmp, 'outside.dem'), 'PBDEMS2\0outside');
      fs.writeFileSync(path.join(demosDir, 'notes.txt'), 'not a demo');
      fs.writeFileSync(path.join(demosDir, 'match1.dem'), 'PBDEMS2\0m1');
      fs.writeFileSync(path.join(demosDir, 'match2.dem'), 'PBDEMS2\0m2');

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
        // Method guard -> 405
        const getRes = await rawHttpRequest({ port, method: 'GET', path: '/api/cs-demo/montage/render' });
        assert.equal(getRes.statusCode, 405);

        // Traversal in demoPaths -> 403
        for (const badDemo of ['../outside.dem', '..\\outside.dem', path.join(tmp, 'outside.dem'), 'notes.txt']) {
          const badRes = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/cs-demo/montage/render',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ demoPaths: [badDemo] }),
          });
          assert.equal(badRes.statusCode, 403, `Expected 403 for demoPaths=[${badDemo}], got ${badRes.statusCode}`);
        }

        // Traversal in /montage preview demoPaths -> 403
        const badPreview = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/cs-demo/montage',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ demoPaths: ['../outside.dem'] }),
        });
        assert.equal(badPreview.statusCode, 403);

        // Traversal in outputName -> 403
        for (const badOut of ['../evil.mp4', '..\\evil.mp4', 'sub/evil.mp4', 'C:\\evil.mp4']) {
          const badOutRes = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/cs-demo/montage/render',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ demoPaths: ['match1.dem'], outputName: badOut }),
          });
          assert.equal(badOutRes.statusCode, 403, `Expected 403 for outputName=${badOut}, got ${badOutRes.statusCode}`);
        }

        // Traversal in bgm -> 403
        const badBgmRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/cs-demo/montage/render',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ demoPaths: ['match1.dem'], bgm: '../secret.wav' }),
        });
        assert.equal(badBgmRes.statusCode, 403);

        // Valid request -> 202 { job }
        const okRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/cs-demo/montage/render',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            demoPaths: ['match1.dem', 'match2.dem'],
            player: 'AcePlayer',
            minKills: 3,
            maxClips: 6,
            bgm: 'compose',
            bgmStyle: 'phonk',
            aspect: '9:16',
            outputName: 'season_http_test.mp4',
          }),
        });
        assert.equal(okRes.statusCode, 202, `Expected 202, got ${okRes.statusCode}: ${okRes.body.toString('utf8')}`);
        const okJson = JSON.parse(okRes.body.toString('utf8'));
        assert.ok(okJson.job && okJson.job.id);
        assert.equal(okJson.job.kind, 'montage');
        assert.equal(okJson.job.status, 'queued');
        assert.equal(okJson.job.demoName, 'Season Montage (2 demos)');

        // Job is queryable via GET /api/cs-demo/jobs/:id
        const pollRes = await rawHttpRequest({
          port,
          method: 'GET',
          path: `/api/cs-demo/jobs/${encodeURIComponent(okJson.job.id)}`,
        });
        assert.equal(pollRes.statusCode, 200);
        const pollJson = JSON.parse(pollRes.body.toString('utf8'));
        assert.equal(pollJson.job.id, okJson.job.id);
        assert.equal(pollJson.job.kind, 'montage');
      } finally {
        router.close();
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });
});
