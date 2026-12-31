import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildCoachReport,
  buildVerticalShortsFilterGraph,
  buildSeasonMontagePlan
} from '../src/cs-demo/index.js';

function makeSyntheticSummary(mapName = 'de_mirage') {
  return {
    header: { mapName },
    mapName,
    tickrate: 64,
    score: { ct: 13, t: 9 },
    players: [
      { steamId: '76561198000000001', name: 'AcePlayer', team: 'CT', kills: 24, deaths: 14, assists: 5, adr: 92.4, hsPercent: 54.2, mvps: 4 },
      { steamId: '76561198000000002', name: 'Mate1', team: 'CT', kills: 16, deaths: 15, assists: 7, adr: 74.0, hsPercent: 40.0, mvps: 2 },
      { steamId: '76561198000000003', name: 'Enemy1', team: 'T', kills: 18, deaths: 18, assists: 3, adr: 80.1, hsPercent: 45.0, mvps: 2 }
    ],
    rounds: [
      { roundNum: 1, startTick: 1000, endTick: 5000, winner: 'CT' },
      { roundNum: 2, startTick: 6000, endTick: 10000, winner: 'T' },
      { roundNum: 3, startTick: 11000, endTick: 15000, winner: 'CT' }
    ],
    kills: [
      // Round 1: AcePlayer gets 3K opening
      { roundNum: 1, tick: 1500, attackerSteamId: '76561198000000001', attackerName: 'AcePlayer', attackerTeam: 'CT', victimSteamId: '76561198000000003', victimName: 'Enemy1', victimTeam: 'T', weapon: 'awp', headshot: false, attackerX: -1200, attackerY: -800, victimX: -600, victimY: -500 },
      { roundNum: 1, tick: 1650, attackerSteamId: '76561198000000001', attackerName: 'AcePlayer', attackerTeam: 'CT', victimSteamId: '76561198000000004', victimName: 'Enemy2', victimTeam: 'T', weapon: 'awp', headshot: true, attackerX: -1150, attackerY: -780, victimX: -550, victimY: -450 },
      { roundNum: 1, tick: 1820, attackerSteamId: '76561198000000001', attackerName: 'AcePlayer', attackerTeam: 'CT', victimSteamId: '76561198000000005', victimName: 'Enemy3', victimTeam: 'T', weapon: 'awp', headshot: false, attackerX: -1100, attackerY: -760, victimX: -500, victimY: -420 },
      // Round 2: AcePlayer dies first untraded (mistake round!)
      { roundNum: 2, tick: 6400, attackerSteamId: '76561198000000003', attackerName: 'Enemy1', attackerTeam: 'T', victimSteamId: '76561198000000001', victimName: 'AcePlayer', victimTeam: 'CT', weapon: 'ak47', headshot: true, victimX: -400, victimY: -200, victimPlace: 'Mid' },
      // Round 3: AcePlayer dies and Mate1 trades within 2 seconds
      { roundNum: 3, tick: 11500, attackerSteamId: '76561198000000003', attackerName: 'Enemy1', attackerTeam: 'T', victimSteamId: '76561198000000001', victimName: 'AcePlayer', victimTeam: 'CT', weapon: 'ak47', headshot: false, victimX: -420, victimY: -210, victimPlace: 'Mid' },
      { roundNum: 3, tick: 11600, attackerSteamId: '76561198000000002', attackerName: 'Mate1', attackerTeam: 'CT', victimSteamId: '76561198000000003', victimName: 'Enemy1', victimTeam: 'T', weapon: 'm4a1', headshot: true }
    ]
  };
}

describe('Wave 6: CS2 AI Coach Report, 9:16 Vertical Shorts & Multi-Demo Montage', () => {
  it('generates structured CS2 coach review report with opening duels, trade rate, heat zones, Top mistakes, Markdown & HTML', () => {
    const summary = makeSyntheticSummary('de_mirage');
    const report = buildCoachReport(summary, { player: 'AcePlayer' });

    assert.equal(report.player.name, 'AcePlayer');
    assert.equal(report.combat.openingKills, 1);
    assert.equal(report.combat.openingDeaths, 2);
    assert.equal(report.combat.tradedDeaths, 1);
    assert.equal(report.combat.untradedDeaths, 1);
    assert.equal(report.combat.tradeRate, 50);
    assert.equal(report.combat.multiKillCounts.k3, 1);
    assert.ok(report.topMistakeRounds.length >= 1);
    assert.equal(report.topMistakeRounds[0].roundNum, 2);
    assert.ok(report.heatmaps.kills.points.length === 3);
    assert.ok(report.heatmaps.deaths.points.length === 2);
    assert.match(report.markdown, /CS2 AI 教练复盘报告/);
    assert.match(report.html, /<!doctype html>/i);
  });

  it('builds 9:16 1080x1920 vertical shorts FFmpeg filter_complex graph cleanly', () => {
    const graph = buildVerticalShortsFilterGraph({ width: 1080, height: 1920, zoom: 1.1 });
    assert.equal(graph.width, 1080);
    assert.equal(graph.height, 1920);
    assert.match(graph.filterComplex, /split=2\[bg_src\]\[fg_src\]/);
    assert.match(graph.filterComplex, /boxblur=/);
    assert.match(graph.filterComplex, /\[vout\]$/);
  });

  it('plans a multi-demo season montage across matches with cumulative timeline & kill timestamps', () => {
    const s1 = makeSyntheticSummary('de_mirage');
    const s2 = makeSyntheticSummary('de_inferno');
    const plan = buildSeasonMontagePlan({
      demoPaths: ['/fake/match1.dem', '/fake/match2.dem'],
      player: 'AcePlayer',
      minKills: 3,
      maxClips: 6,
      parseSummaryFn: (p) => (p.includes('match2') ? s2 : s1)
    });

    assert.equal(plan.demoCount, 2);
    assert.equal(plan.clipCount, 2);
    assert.ok(plan.totalDurationSec > 0);
    assert.ok(plan.globalKillTimestampsSec.length >= 6);
    assert.equal(plan.timeline[0].order, 1);
    assert.equal(plan.timeline[1].order, 2);
    assert.ok(plan.timeline[1].montageStartSec > 0);
  });
});
