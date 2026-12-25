/**
 * CS2 `.dem` parser built on `@laihoe/demoparser2` v0.42+.
 * Extracts match summaries, rounds, kills, grenades, bomb events, player stats
 * (including KAST%, ADR, HS%, MVPs), and lightweight per-clip tick snapshots.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  listGameEvents,
  parseEvents,
  parseHeader,
  parsePlayerInfo,
  parseTicks,
} from '@laihoe/demoparser2';

const DEFAULT_TICKRATE = 64;
const TRADE_WINDOW_SEC = 5;
const SMOKE_FALLBACK_SEC = 18;
const INFERNO_FALLBACK_SEC = 7;

const SUMMARY_EVENT_NAMES = [
  'round_announce_match_start',
  'round_prestart',
  'round_start',
  'round_freeze_end',
  'round_end',
  'round_officially_ended',
  'round_announce_last_round_half',
  'cs_win_panel_match',
  'player_death',
  'player_hurt',
  'bomb_planted',
  'bomb_defused',
  'bomb_exploded',
  'smokegrenade_detonate',
  'flashbang_detonate',
  'hegrenade_detonate',
  'inferno_startburn',
];

const SUMMARY_PLAYER_PROPS = ['team_num', 'team_name', 'X', 'Y', 'Z'];
const SUMMARY_OTHER_PROPS = ['total_rounds_played', 'is_warmup_period', 'game_time'];

const SCOREBOARD_TICK_PROPS = [
  'user_id',
  'team_num',
  'mvps',
  'score',
  'kills_total',
  'deaths_total',
  'assists_total',
  'damage_total',
  'headshot_kills_total',
];

const CLIP_TICK_FIELDS = [
  'team_num',
  'X',
  'Y',
  'Z',
  'yaw',
  'health',
  'is_alive',
  'active_weapon_name',
  'flash_duration',
  'armor_value',
  'has_defuser',
  'has_helmet',
  'is_scoped',
  'duck_amount',
  'in_reload',
];

const CLIP_EVENT_NAMES = [
  'smokegrenade_detonate',
  'smokegrenade_expired',
  'inferno_startburn',
  'inferno_expire',
  'flashbang_detonate',
  'hegrenade_detonate',
  'bomb_planted',
  'bomb_defused',
  'bomb_exploded',
];

/** Verified bombsite coordinate anchors for numeric CS2 site entity IDs. */
const VERIFIED_BOMBSITE_ANCHORS = {
  de_ancient: {
    A: { x: -1350, y: 730 },
    B: { x: 810, y: 5 },
  },
};

/**
 * Round a floating-point number to `digits` decimals.
 * @param {number} value
 * @param {number} [digits=2]
 * @returns {number}
 */
function roundTo(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round((value + 1e-9) * factor) / factor;
}

/**
 * Convert a finite value to number or `null`.
 * @param {unknown} value
 * @returns {number | null}
 */
function toFiniteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * Normalize a SteamID64 string; rejects null, empty, `'0'`, and negative/invalid IDs.
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeSteamId(value) {
  if (value === null || value === undefined) return null;
  const str = String(value).trim();
  if (!str || str === '0' || str.startsWith('-')) return null;
  if (!/^\d+$/.test(str)) return null;
  return str;
}

/**
 * Normalize team representation from CS2 events/ticks to `'CT' | 'T' | 'SPEC' | 'UNKNOWN'`.
 * @param {unknown} teamNum
 * @param {unknown} [teamName]
 * @returns {'CT' | 'T' | 'SPEC' | 'UNKNOWN'}
 */
function normalizeTeam(teamNum, teamName) {
  const num = Number(teamNum);
  if (num === 3) return 'CT';
  if (num === 2) return 'T';
  if (num === 1) return 'SPEC';

  const name = String(teamName || '').trim().toUpperCase();
  if (name === 'CT' || name === 'COUNTER-TERRORIST' || name === 'COUNTERTERRORIST') return 'CT';
  if (name === 'T' || name === 'TERRORIST') return 'T';
  if (name === 'SPEC' || name === 'SPECTATOR') return 'SPEC';
  return 'UNKNOWN';
}

/**
 * Flip `'CT' <-> 'T'`.
 * @param {string} team
 * @returns {string}
 */
function flipTeam(team) {
  if (team === 'CT') return 'T';
  if (team === 'T') return 'CT';
  return team;
}

/**
 * Clean weapon string (strip optional `weapon_` prefix).
 * @param {unknown} rawWeapon
 * @returns {string}
 */
function normalizeWeapon(rawWeapon) {
  const w = String(rawWeapon || '').trim().toLowerCase();
  return w.startsWith('weapon_') ? w.slice(7) : w;
}

/**
 * Determine whether a weapon string is a knife/melee weapon.
 * @param {string} weapon
 * @returns {boolean}
 */
function isKnifeWeapon(weapon) {
  return /^(knife|bayonet|karambit|fists|melee|axe|hammer|spanner)/.test(weapon);
}

/**
 * Resolve CS2 bomb site entity ID or string into `'A'`, `'B'`, or raw string.
 * @param {unknown} rawSite
 * @param {number | null} x
 * @param {number | null} y
 * @param {string} mapName
 * @returns {string}
 */
function resolveBombSite(rawSite, x, y, mapName) {
  if (typeof rawSite === 'string') {
    const clean = rawSite.trim().toUpperCase();
    if (clean === 'A' || clean === 'B') return clean;
  }

  const anchors = VERIFIED_BOMBSITE_ANCHORS[String(mapName || '').toLowerCase()];
  if (anchors && x !== null && y !== null) {
    const distA = Math.hypot(x - anchors.A.x, y - anchors.A.y);
    const distB = Math.hypot(x - anchors.B.x, y - anchors.B.y);
    return distA <= distB ? 'A' : 'B';
  }

  if (rawSite === null || rawSite === undefined || rawSite === '') return '';
  return String(rawSite);
}

/**
 * Group an array of event objects by `event_name`.
 * @param {object[]} events
 * @returns {Map<string, object[]>}
 */
function groupEventsByName(events) {
  const map = new Map();
  if (!Array.isArray(events)) return map;
  for (const ev of events) {
    const name = ev?.event_name;
    if (!name) continue;
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(ev);
  }
  for (const list of map.values()) {
    list.sort((a, b) => (Number(a.tick) || 0) - (Number(b.tick) || 0));
  }
  return map;
}

/**
 * Safely parse multiple events in a single pass over the `.dem` file.
 * Filters against `listGameEvents` only if the full batch throws.
 * @param {string} demoPath
 * @param {string[]} eventNames
 * @param {string[]} playerExtra
 * @param {string[]} otherExtra
 * @returns {object[]}
 */
function safeParseEvents(demoPath, eventNames, playerExtra, otherExtra) {
  try {
    return parseEvents(demoPath, eventNames, playerExtra, otherExtra) || [];
  } catch {
    let available = new Set(eventNames);
    try {
      const listed = listGameEvents(demoPath);
      if (Array.isArray(listed) && listed.length > 0) {
        available = new Set([...listed, 'round_end', 'round_start']);
      }
    } catch {
      // Ignore listing failure and fall back to trying each event.
    }
    const filtered = eventNames.filter((n) => available.has(n));
    try {
      return parseEvents(demoPath, filtered, playerExtra, otherExtra) || [];
    } catch {
      const merged = [];
      for (const name of filtered) {
        try {
          const rows = parseEvents(demoPath, [name], playerExtra, otherExtra) || [];
          merged.push(...rows);
        } catch {
          // Skip unsupported event name.
        }
      }
      return merged;
    }
  }
}

/**
 * Estimate server tickrate from event `(tick, game_time)` pairs.
 * Snaps near standard rates (32, 64, 128) and falls back to 64 for CS2 subtick.
 * @param {object[]} events
 * @returns {number}
 */
function estimateTickrate(events) {
  const anchors = [];
  for (const ev of events) {
    if (ev?.is_warmup_period === true) continue;
    const tick = toFiniteOrNull(ev?.tick);
    const gt = toFiniteOrNull(ev?.game_time);
    if (tick !== null && gt !== null && tick > 0 && gt > 0) {
      anchors.push({ tick, gt });
    }
  }
  if (anchors.length < 2) return DEFAULT_TICKRATE;

  anchors.sort((a, b) => a.tick - b.tick);
  const first = anchors[0];
  const samples = [];
  for (let i = 1; i < anchors.length; i += 1) {
    const dtick = anchors[i].tick - first.tick;
    const dtime = anchors[i].gt - first.gt;
    if (dtick >= 640 && dtime >= 5) {
      const rate = dtick / dtime;
      if (rate >= 16 && rate <= 256) samples.push(rate);
    }
  }
  if (samples.length === 0) return DEFAULT_TICKRATE;

  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  for (const std of [32, 64, 128]) {
    if (Math.abs(median - std) / std <= 0.04) return std;
  }
  return roundTo(median, 2);
}

/**
 * Safe `parseTicks` wrapper that gracefully degrades unsupported fields.
 * @param {string} demoPath
 * @param {string[]} fields
 * @param {number[] | null} wantedTicks
 * @param {string[] | null} wantedPlayers
 * @returns {{ rows: object[], usedFields: string[] }}
 */
function safeParseTicks(demoPath, fields, wantedTicks, wantedPlayers) {
  const ticksArg = Array.isArray(wantedTicks) && wantedTicks.length > 0 ? wantedTicks : undefined;
  const playersArg =
    Array.isArray(wantedPlayers) && wantedPlayers.length > 0 ? wantedPlayers : undefined;

  try {
    const rows = parseTicks(demoPath, fields, ticksArg, playersArg) || [];
    const present = new Set();
    if (rows.length > 0) {
      const sampleCount = Math.min(rows.length, 25);
      for (let i = 0; i < sampleCount; i += 1) {
        for (const key of Object.keys(rows[i])) present.add(key);
      }
    }
    const usedFields = fields.filter((f) => present.size === 0 || present.has(f));
    return { rows, usedFields };
  } catch {
    // Binary/single-field fallback to drop only unsupported prop(s).
    const probeTicks = ticksArg ? [ticksArg[0]] : undefined;
    const supported = [];
    for (const f of fields) {
      try {
        parseTicks(demoPath, [f], probeTicks, playersArg);
        supported.push(f);
      } catch {
        // Unsupported property in this demoparser2 version.
      }
    }
    if (supported.length === 0) return { rows: [], usedFields: [] };
    const rows = parseTicks(demoPath, supported, ticksArg, playersArg) || [];
    return { rows, usedFields: supported };
  }
}

/**
 * Determine match start tick (after warmup and any knife round resets).
 * @param {Map<string, object[]>} byName
 * @returns {number}
 */
function findMatchStartTick(byName) {
  const announces = byName.get('round_announce_match_start') || [];
  const liveAnnounces = announces.filter((e) => e.is_warmup_period !== true);
  if (liveAnnounces.length > 0) {
    // Use the latest match-start announcement with total_rounds_played === 0
    // so warmup/knife-round restarts are cleanly skipped.
    const zeroReset = liveAnnounces.filter((e) => (Number(e.total_rounds_played) || 0) === 0);
    const chosen = zeroReset.length > 0 ? zeroReset[zeroReset.length - 1] : liveAnnounces[0];
    return Number(chosen.tick) || 0;
  }

  const freezeEnds = (byName.get('round_freeze_end') || []).filter(
    (e) => e.is_warmup_period !== true && (Number(e.total_rounds_played) || 0) === 0
  );
  if (freezeEnds.length > 0) return Number(freezeEnds[freezeEnds.length - 1].tick) || 0;

  return 0;
}

/**
 * Build live rounds array excluding warmup and knife rounds.
 * @param {Map<string, object[]>} byName
 * @param {number} matchStartTick
 * @returns {Array<{ roundNum: number, startTick: number, freezeEndTick: number, endTick: number, windowEndTick: number, winnerTeam: string, reason: string, isWarmup: boolean, isPistol: boolean, bombPlanted: boolean, bombDefused: boolean, bombExploded: boolean, killsCount: number }>}
 */
function buildRounds(byName, matchStartTick, tickrate) {
  const rawRoundEnds = (byName.get('round_end') || []).filter(
    (e) => e.is_warmup_period !== true && (Number(e.tick) || 0) >= matchStartTick
  );

  // Deduplicate round_end events by `round` / `total_rounds_played` (or very close tick).
  const roundEnds = [];
  for (const ev of rawRoundEnds) {
    const tick = Number(ev.tick) || 0;
    const prev = roundEnds[roundEnds.length - 1];
    const sameRoundNum =
      prev &&
      ev.round !== undefined &&
      prev.round !== undefined &&
      Number(ev.round) === Number(prev.round);
    if (prev && (tick - prev.tick <= 32 || sameRoundNum)) {
      roundEnds[roundEnds.length - 1] = ev;
    } else {
      roundEnds.push(ev);
    }
  }

  const rawStarts = (
    byName.get('round_start')?.length ? byName.get('round_start') : byName.get('round_prestart')
  ) || [];
  const freezeEnds = (byName.get('round_freeze_end') || []).filter(
    (e) => e.is_warmup_period !== true
  );
  const lastRoundHalfTicks = (byName.get('round_announce_last_round_half') || []).map(
    (e) => Number(e.tick) || 0
  );

  const rounds = [];
  let prevEndTick = -1;
  let prevWasLastOfHalf = false;

  for (let i = 0; i < roundEnds.length; i += 1) {
    const re = roundEnds[i];
    const endTick = Number(re.tick) || 0;
    const roundNum = i + 1;

    // Pick the round_start inside (prevEndTick, endTick].
    const matchingStarts = rawStarts.filter((s) => {
      const st = Number(s.tick) || 0;
      return st > prevEndTick && st <= endTick;
    });
    let startTick =
      matchingStarts.length > 0
        ? Number(matchingStarts[matchingStarts.length - 1].tick) || 0
        : prevEndTick >= 0
          ? prevEndTick + 1
          : matchStartTick;

    if (i === 0 && matchStartTick > startTick && matchStartTick <= endTick) {
      startTick = matchStartTick;
    }

    const matchingFreeze = freezeEnds.filter((fe) => {
      const ft = Number(fe.tick) || 0;
      return ft >= startTick && ft <= endTick;
    });
    const freezeEndTick =
      matchingFreeze.length > 0 ? Number(matchingFreeze[0].tick) || startTick : startTick;

    const isLastOfHalf = lastRoundHalfTicks.some((t) => t >= startTick && t <= endTick);
    const isPistol = roundNum === 1 || prevWasLastOfHalf;
    prevWasLastOfHalf = isLastOfHalf;

    rounds.push({
      roundNum,
      startTick,
      freezeEndTick,
      endTick,
      windowEndTick: endTick + Math.round(tickrate * 2),
      winnerTeam: normalizeTeam(null, re.winner),
      reason: String(re.reason || ''),
      isWarmup: false,
      isPistol,
      bombPlanted: false,
      bombDefused: false,
      bombExploded: false,
      killsCount: 0,
    });

    prevEndTick = endTick;
  }

  // Extend each round's event assignment window up to the next round's startTick - 1
  // so post-round-end C4 blast deaths (e.g. +4 ticks) stay attached to their round.
  for (let i = 0; i < rounds.length - 1; i += 1) {
    rounds[i].windowEndTick = Math.max(rounds[i].endTick, rounds[i + 1].startTick - 1);
  }

  return rounds;
}

/**
 * Find the round matching `tick` inside `[round.startTick, round.windowEndTick]`.
 * @param {object[]} rounds
 * @param {number} tick
 * @returns {object | null}
 */
function findRoundForTick(rounds, tick) {
  let lo = 0;
  let hi = rounds.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = rounds[mid];
    if (tick < r.startTick) hi = mid - 1;
    else if (tick > r.windowEndTick) lo = mid + 1;
    else return r;
  }
  return null;
}

/**
 * Decide whether a round's teams are swapped compared to end-of-match team assignments.
 * @param {Array<{ steamId: string, team: string }>} observations
 * @param {Map<string, string>} endTeamBySteamId
 * @returns {boolean}
 */
function isRoundSwapped(observations, endTeamBySteamId) {
  let same = 0;
  let swapped = 0;
  for (const obs of observations) {
    if (obs.team !== 'CT' && obs.team !== 'T') continue;
    const endTeam = endTeamBySteamId.get(obs.steamId);
    if (endTeam !== 'CT' && endTeam !== 'T') continue;
    if (obs.team === endTeam) same += 1;
    else swapped += 1;
  }
  return swapped > same;
}

/**
 * Parse a CS2 `.dem` replay into a clean structured summary.
 *
 * @param {string} demoPath
 * @param {object} [options={}]
 * @param {boolean} [options.includeTicks=false] - Optionally include sampled full-match ticks.
 * @param {number} [options.tickStep=4] - Sampling step when `includeTicks` is true.
 * @returns {object}
 */
export function parseDemoSummary(demoPath, { includeTicks = false, tickStep = 4 } = {}) {
  if (!demoPath || typeof demoPath !== 'string') {
    throw new Error('demoPath must be a non-empty string');
  }
  const stat = fs.statSync(demoPath);
  const fileName = path.basename(demoPath);
  const fileSize = stat.size;

  const rawHeader = parseHeader(demoPath) || {};
  const rawPlayers = parsePlayerInfo(demoPath) || [];
  const rawEvents = safeParseEvents(
    demoPath,
    SUMMARY_EVENT_NAMES,
    SUMMARY_PLAYER_PROPS,
    SUMMARY_OTHER_PROPS
  );
  const byName = groupEventsByName(rawEvents);

  const tickrate = estimateTickrate(rawEvents);
  const matchStartTick = findMatchStartTick(byName);
  const rounds = buildRounds(byName, matchStartTick, tickrate);

  let playbackTicks = 0;
  for (const ev of rawEvents) {
    const t = Number(ev?.tick) || 0;
    if (t > playbackTicks) playbackTicks = t;
  }
  const playbackTimeSec = roundTo(playbackTicks / tickrate, 2);

  // Build player registry from parsePlayerInfo (end-of-match teams).
  /** @type {Map<string, object>} */
  const playersMap = new Map();
  /** @type {Map<string, string>} */
  const endTeamBySteamId = new Map();

  for (const p of rawPlayers) {
    const steamId = normalizeSteamId(p?.steamid);
    if (!steamId) continue;
    const team = normalizeTeam(p?.team_number);
    endTeamBySteamId.set(steamId, team);
    playersMap.set(steamId, {
      steamId,
      userId: null,
      name: String(p?.name || steamId),
      team,
      kills: 0,
      deaths: 0,
      assists: 0,
      headshots: 0,
      damage: 0,
      adr: 0,
      mvps: 0,
      hsPercent: 0,
      kdr: 0,
      kast: 0,
    });
  }

  const ensurePlayer = (steamId, name, team) => {
    if (!steamId) return null;
    if (!playersMap.has(steamId)) {
      const resolvedTeam = endTeamBySteamId.get(steamId) || team || 'UNKNOWN';
      endTeamBySteamId.set(steamId, resolvedTeam);
      playersMap.set(steamId, {
        steamId,
        userId: null,
        name: String(name || steamId),
        team: resolvedTeam,
        kills: 0,
        deaths: 0,
        assists: 0,
        headshots: 0,
        damage: 0,
        adr: 0,
        mvps: 0,
        hsPercent: 0,
        kdr: 0,
        kast: 0,
      });
    } else if (name && playersMap.get(steamId).name === steamId) {
      playersMap.get(steamId).name = String(name);
    }
    return playersMap.get(steamId);
  };

  // Track round team-swap observations to score matches accurately across halftime.
  /** @type {Map<number, Array<{ steamId: string, team: string }>>} */
  const teamObsByRound = new Map();
  const recordTeamObs = (roundNum, steamId, team) => {
    if (!steamId || (team !== 'CT' && team !== 'T')) return;
    if (!teamObsByRound.has(roundNum)) teamObsByRound.set(roundNum, []);
    teamObsByRound.get(roundNum).push({ steamId, team });
  };

  const mapName = String(rawHeader.map_name || 'unknown');

  // Parse bomb events first so rounds get bomb flags.
  // For exploded/defused events, inherit planted C4 coordinates/site because CS2
  // emits the planter/defuser's position (which may be far across the map on explosion).
  const bombEvents = [];
  const plantedByRound = new Map();
  const bombEventTypes = [
    ['bomb_planted', 'planted'],
    ['bomb_defused', 'defused'],
    ['bomb_exploded', 'exploded'],
  ];
  for (const [evName, type] of bombEventTypes) {
    for (const ev of byName.get(evName) || []) {
      const tick = Number(ev.tick) || 0;
      const round = findRoundForTick(rounds, tick);
      if (!round) continue;
      const playerSteamId = normalizeSteamId(ev.user_steamid);
      let x = toFiniteOrNull(ev.user_X);
      let y = toFiniteOrNull(ev.user_Y);
      let z = toFiniteOrNull(ev.user_Z);
      let site = resolveBombSite(ev.site, x, y, mapName);
      if (type === 'planted') {
        round.bombPlanted = true;
        plantedByRound.set(round.roundNum, { site, x, y, z });
      } else {
        const planted = plantedByRound.get(round.roundNum);
        if (planted) {
          if (planted.site) site = planted.site;
          if (type === 'exploded' && planted.x !== null && planted.y !== null) {
            x = planted.x;
            y = planted.y;
            z = planted.z;
          }
        }
        if (type === 'defused') round.bombDefused = true;
        else if (type === 'exploded') round.bombExploded = true;
      }
      if (playerSteamId) {
        recordTeamObs(round.roundNum, playerSteamId, normalizeTeam(ev.user_team_num, ev.user_team_name));
      }
      bombEvents.push({
        tick,
        roundNum: round.roundNum,
        type,
        playerSteamId,
        site,
        x,
        y,
        z,
      });
    }
  }
  bombEvents.sort((a, b) => a.tick - b.tick);

  // Parse grenade detonations.
  const grenades = [];
  const grenadeSpecs = [
    ['smokegrenade_detonate', 'smoke'],
    ['flashbang_detonate', 'flash'],
    ['hegrenade_detonate', 'he'],
    ['inferno_startburn', 'molotov'],
  ];
  for (const [evName, type] of grenadeSpecs) {
    for (const ev of byName.get(evName) || []) {
      const tick = Number(ev.tick) || 0;
      const round = findRoundForTick(rounds, tick);
      if (!round) continue;
      const throwerSteamId = normalizeSteamId(ev.user_steamid);
      if (throwerSteamId) {
        recordTeamObs(round.roundNum, throwerSteamId, normalizeTeam(ev.user_team_num, ev.user_team_name));
      }
      grenades.push({
        tick,
        roundNum: round.roundNum,
        type,
        throwerSteamId,
        x: toFiniteOrNull(ev.x ?? ev.user_X),
        y: toFiniteOrNull(ev.y ?? ev.user_Y),
        z: toFiniteOrNull(ev.z ?? ev.user_Z),
      });
    }
  }
  grenades.sort((a, b) => a.tick - b.tick);

  // Parse player_death events cleanly into kills.
  const kills = [];
  const firstKillDoneByRound = new Set();
  const teamDeathCountByRound = new Map(); // `${roundNum}:${team}` -> deaths
  const teamSizeByRound = new Map();

  // Pass 1: collect team observations and initial deaths per round.
  const rawLiveDeaths = [];
  for (const ev of byName.get('player_death') || []) {
    if (ev?.is_warmup_period === true) continue;
    const tick = Number(ev.tick) || 0;
    const round = findRoundForTick(rounds, tick);
    if (!round) continue;

    const attackerSteamId = normalizeSteamId(ev.attacker_steamid);
    const victimSteamId = normalizeSteamId(ev.user_steamid);
    if (!victimSteamId) continue;
    const assisterSteamId = normalizeSteamId(ev.assister_steamid);

    const attackerTeam = attackerSteamId
      ? normalizeTeam(ev.attacker_team_num, ev.attacker_team_name)
      : 'UNKNOWN';
    const victimTeam = normalizeTeam(ev.user_team_num, ev.user_team_name);

    recordTeamObs(round.roundNum, victimSteamId, victimTeam);
    if (attackerSteamId) recordTeamObs(round.roundNum, attackerSteamId, attackerTeam);

    rawLiveDeaths.push({ ev, tick, round, attackerSteamId, victimSteamId, assisterSteamId, attackerTeam, victimTeam });
  }

  // Pre-compute each team's headcount per round (typically 5).
  for (const r of rounds) {
    const endTeamCT = [...endTeamBySteamId.values()].filter((t) => t === 'CT').length || 5;
    const endTeamT = [...endTeamBySteamId.values()].filter((t) => t === 'T').length || 5;
    const swapped = isRoundSwapped(teamObsByRound.get(r.roundNum) || [], endTeamBySteamId);
    teamSizeByRound.set(`${r.roundNum}:CT`, swapped ? endTeamT : endTeamCT);
    teamSizeByRound.set(`${r.roundNum}:T`, swapped ? endTeamCT : endTeamT);
  }

  for (const item of rawLiveDeaths) {
    const { ev, tick, round, attackerSteamId, victimSteamId, assisterSteamId, attackerTeam, victimTeam } = item;
    const weapon = normalizeWeapon(ev.weapon);
    const isTeamKill =
      Boolean(attackerSteamId) &&
      attackerSteamId !== victimSteamId &&
      (attackerTeam === 'CT' || attackerTeam === 'T') &&
      attackerTeam === victimTeam;
    const isSuicide =
      Boolean(attackerSteamId && attackerSteamId === victimSteamId) || weapon === 'world';
    const isWorldOrBomb = !attackerSteamId || weapon === 'planted_c4' || weapon === 'trigger_hurt';
    const isFrag = Boolean(attackerSteamId) && !isTeamKill && !isSuicide && !isWorldOrBomb;

    const penetrated = Number(ev.penetrated) || 0;
    const wallbang = penetrated > 0;
    const headshot = Boolean(ev.headshot);
    const isKnife = isKnifeWeapon(weapon);
    const isZeus = weapon === 'taser';
    const isFirstKill = isFrag && !firstKillDoneByRound.has(round.roundNum);
    if (isFirstKill) firstKillDoneByRound.add(round.roundNum);

    const deathKey = `${round.roundNum}:${victimTeam}`;
    const nextDeaths = (teamDeathCountByRound.get(deathKey) || 0) + 1;
    teamDeathCountByRound.set(deathKey, nextDeaths);
    const startSize = teamSizeByRound.get(deathKey) || 5;
    const victimAliveAfter = Math.max(0, startSize - nextDeaths);

    const secInRound = roundTo(Math.max(0, (tick - round.freezeEndTick) / tickrate), 2);
    round.killsCount += isFrag ? 1 : 0;

    const attackerName = attackerSteamId ? String(ev.attacker_name || playersMap.get(attackerSteamId)?.name || attackerSteamId) : null;
    const victimName = String(ev.user_name || playersMap.get(victimSteamId)?.name || victimSteamId);
    const assisterName = assisterSteamId
      ? String(ev.assister_name || playersMap.get(assisterSteamId)?.name || assisterSteamId)
      : null;

    const killObj = {
      tick,
      roundNum: round.roundNum,
      secInRound,
      attackerSteamId: isFrag || isTeamKill || isSuicide ? attackerSteamId : null,
      attackerName,
      attackerTeam,
      victimSteamId,
      victimName,
      victimTeam,
      assisterSteamId,
      assisterName,
      weapon,
      headshot,
      wallbang,
      penetrated,
      noscope: Boolean(ev.noscope),
      thrusmoke: Boolean(ev.thrusmoke),
      attackerblind: Boolean(ev.attackerblind),
      airborne: Boolean(ev.attackerinair ?? ev.airborne),
      assistedflash: Boolean(ev.assistedflash),
      isTeamKill,
      isSuicide,
      isKnife,
      isZeus,
      isFirstKill,
      victimAliveAfter,
      attackerX: toFiniteOrNull(ev.attacker_X),
      attackerY: toFiniteOrNull(ev.attacker_Y),
      attackerZ: toFiniteOrNull(ev.attacker_Z),
      victimX: toFiniteOrNull(ev.user_X),
      victimY: toFiniteOrNull(ev.user_Y),
      victimZ: toFiniteOrNull(ev.user_Z),
    };
    kills.push(killObj);

    const victimPlayer = ensurePlayer(victimSteamId, victimName, victimTeam);
    if (victimPlayer) victimPlayer.deaths += 1;

    if (isFrag) {
      const attackerPlayer = ensurePlayer(attackerSteamId, attackerName, attackerTeam);
      if (attackerPlayer) {
        attackerPlayer.kills += 1;
        if (headshot) attackerPlayer.headshots += 1;
      }
    }

    // CS2 still awards an enemy assist when a player dies to a teamkill or bomb/world
    // (e.g. player A assisted enemy player B's death to teammate C's HE grenade).
    if (assisterSteamId && assisterSteamId !== victimSteamId && assisterSteamId !== attackerSteamId) {
      const assisterTeam = normalizeTeam(ev.assister_team_num, ev.assister_team_name);
      if (assisterTeam !== victimTeam) {
        const assisterPlayer = ensurePlayer(assisterSteamId, assisterName, assisterTeam);
        if (assisterPlayer) assisterPlayer.assists += 1;
      }
    }
  }

  // Fallback damage accumulation from player_hurt (ignoring warmup, self, and team damage).
  const hurtDamageByPlayer = new Map();
  for (const ev of byName.get('player_hurt') || []) {
    if (ev?.is_warmup_period === true) continue;
    const tick = Number(ev.tick) || 0;
    const round = findRoundForTick(rounds, tick);
    if (!round) continue;
    const attackerSteamId = normalizeSteamId(ev.attacker_steamid);
    const victimSteamId = normalizeSteamId(ev.user_steamid);
    if (!attackerSteamId || !victimSteamId || attackerSteamId === victimSteamId) continue;
    const attackerTeam = normalizeTeam(ev.attacker_team_num, ev.attacker_team_name);
    const victimTeam = normalizeTeam(ev.user_team_num, ev.user_team_name);
    recordTeamObs(round.roundNum, attackerSteamId, attackerTeam);
    recordTeamObs(round.roundNum, victimSteamId, victimTeam);
    if (attackerTeam !== 'UNKNOWN' && attackerTeam === victimTeam) continue;
    const dmg = Math.max(0, Number(ev.dmg_health) || 0);
    const remHp = Math.max(0, Number(ev.health) || 0);
    const effectiveDmg = Math.min(dmg, Math.min(100, dmg + remHp) - remHp > 0 ? Math.min(100, dmg) : dmg);
    hurtDamageByPlayer.set(attackerSteamId, (hurtDamageByPlayer.get(attackerSteamId) || 0) + effectiveDmg);
  }

  // Pull Valve end-of-match scoreboard snapshot (MVPs, official damage_total, etc.).
  const finalTick = rounds.length > 0 ? rounds[rounds.length - 1].endTick : playbackTicks;
  if (finalTick > 0) {
    const { rows: endRows } = safeParseTicks(demoPath, SCOREBOARD_TICK_PROPS, [finalTick], null);
    for (const row of endRows) {
      const sid = normalizeSteamId(row?.steamid);
      if (!sid) continue;
      const p = playersMap.get(sid);
      if (!p) continue;
      if (row.user_id !== undefined && row.user_id !== null && Number.isInteger(Number(row.user_id)) && Number(row.user_id) >= 0) {
        p.userId = Number(row.user_id);
      }
      if (row.mvps !== undefined && row.mvps !== null) p.mvps = Number(row.mvps) || 0;
      if (row.damage_total !== undefined && row.damage_total !== null && Number(row.damage_total) > 0) {
        p.damage = Math.round(Number(row.damage_total));
      }
    }
  }

  // Compute match score aligned to ending CT/T teams across halftime swaps.
  let ctScore = 0;
  let tScore = 0;
  for (const r of rounds) {
    if (r.winnerTeam !== 'CT' && r.winnerTeam !== 'T') continue;
    const swapped = isRoundSwapped(teamObsByRound.get(r.roundNum) || [], endTeamBySteamId);
    const endingWinner = swapped ? flipTeam(r.winnerTeam) : r.winnerTeam;
    if (endingWinner === 'CT') ctScore += 1;
    else if (endingWinner === 'T') tScore += 1;
  }

  // Compute KAST% across live rounds.
  const tradeWindowTicks = Math.round(TRADE_WINDOW_SEC * tickrate);
  const kastCounts = new Map();
  for (const sid of playersMap.keys()) kastCounts.set(sid, 0);

  if (rounds.length > 0) {
    const deathsByRound = new Map();
    for (const k of kills) {
      if (!deathsByRound.has(k.roundNum)) deathsByRound.set(k.roundNum, []);
      deathsByRound.get(k.roundNum).push(k);
    }

    for (const r of rounds) {
      const rDeaths = deathsByRound.get(r.roundNum) || [];
      const died = new Set();
      const gotKA = new Set();
      const traded = new Set();

      for (const k of rDeaths) {
        if (k.victimSteamId) died.add(k.victimSteamId);
        if (k.attackerSteamId && !k.isTeamKill && !k.isSuicide) {
          gotKA.add(k.attackerSteamId);
          if (k.assisterSteamId && k.assisterSteamId !== k.victimSteamId) {
            gotKA.add(k.assisterSteamId);
          }
          // Check if this frag traded a teammate who died within tradeWindowTicks.
          for (const prev of rDeaths) {
            if (prev.tick > k.tick) break;
            if (k.tick - prev.tick > tradeWindowTicks) continue;
            if (
              prev.victimSteamId &&
              prev.victimTeam === k.attackerTeam &&
              prev.attackerSteamId === k.victimSteamId
            ) {
              traded.add(prev.victimSteamId);
            }
          }
        }
      }

      for (const sid of playersMap.keys()) {
        if (gotKA.has(sid) || !died.has(sid) || traded.has(sid)) {
          kastCounts.set(sid, (kastCounts.get(sid) || 0) + 1);
        }
      }
    }
  }

  const totalRounds = rounds.length;
  const players = [...playersMap.values()].map((p) => {
    const damage = p.damage > 0 ? p.damage : Math.round(hurtDamageByPlayer.get(p.steamId) || 0);
    const adr = totalRounds > 0 ? roundTo(damage / totalRounds, 1) : 0;
    const hsPercent = p.kills > 0 ? roundTo((p.headshots / p.kills) * 100, 1) : 0;
    const kdr = p.deaths > 0 ? roundTo(p.kills / p.deaths, 2) : roundTo(p.kills, 2);
    const kast = totalRounds > 0 ? roundTo(((kastCounts.get(p.steamId) || 0) / totalRounds) * 100, 1) : 0;
    return {
      ...p,
      damage,
      adr,
      hsPercent,
      kdr,
      kast,
    };
  });
  players.sort((a, b) => b.kills - a.kills || b.damage - a.damage || a.deaths - b.deaths);

  const fragKills = kills.filter((k) => k.attackerSteamId && !k.isTeamKill && !k.isSuicide);
  const totalKills = fragKills.length;
  const totalHeadshots = fragKills.filter((k) => k.headshot).length;
  const totalDurationSec =
    rounds.length > 0
      ? roundTo(Math.max(0, (rounds[rounds.length - 1].endTick - rounds[0].startTick) / tickrate), 2)
      : playbackTimeSec;

  const summary = {
    demoPath,
    fileName,
    fileSize,
    header: {
      mapName,
      tickrate,
      serverName: String(rawHeader.server_name || ''),
      clientName: String(rawHeader.client_name || ''),
      playbackTicks,
      playbackTimeSec,
    },
    players,
    rounds,
    kills,
    grenades,
    bombEvents,
    stats: {
      totalRounds,
      totalKills,
      totalHeadshots,
      totalDurationSec,
      ctScore,
      tScore,
    },
  };

  if (includeTicks && playbackTicks > 0) {
    const step = Math.max(1, Math.floor(Number(tickStep) || 4));
    const wantedTicks = [];
    for (let t = matchStartTick; t <= playbackTicks; t += step) {
      wantedTicks.push(t);
    }
    const { rows } = safeParseTicks(demoPath, CLIP_TICK_FIELDS, wantedTicks, null);
    summary.ticks = rows;
  }

  return summary;
}

/**
 * Pair start/expire utility events (smoke or inferno) into active tick intervals
 * overlapping `[startTick, endTick]`.
 * @param {object[]} startEvents
 * @param {object[]} expireEvents
 * @param {number} startTick
 * @param {number} endTick
 * @param {number} fallbackDurationTicks
 * @returns {Array<{ entityId: number | null, startTick: number, endTick: number, x: number | null, y: number | null, z: number | null, throwerSteamId: string | null }>}
 */
function buildActiveZones(startEvents, expireEvents, startTick, endTick, fallbackDurationTicks) {
  const expireByEntity = new Map();
  for (const ev of expireEvents) {
    const key = ev.entityid ?? ev.entity_id;
    if (key === undefined || key === null) continue;
    if (!expireByEntity.has(key)) expireByEntity.set(key, []);
    expireByEntity.get(key).push(Number(ev.tick) || 0);
  }

  const zones = [];
  for (const ev of startEvents) {
    const sTick = Number(ev.tick) || 0;
    const entityId = ev.entityid ?? ev.entity_id ?? null;
    let eTick = sTick + fallbackDurationTicks;
    if (entityId !== null && expireByEntity.has(entityId)) {
      const candidates = expireByEntity.get(entityId);
      const match = candidates.find((t) => t >= sTick);
      if (match !== undefined) eTick = match;
    }
    if (eTick < startTick || sTick > endTick) continue;
    zones.push({
      entityId: entityId !== null ? Number(entityId) : null,
      startTick: sTick,
      endTick: eTick,
      x: toFiniteOrNull(ev.x ?? ev.user_X),
      y: toFiniteOrNull(ev.y ?? ev.user_Y),
      z: toFiniteOrNull(ev.z ?? ev.user_Z),
      throwerSteamId: normalizeSteamId(ev.user_steamid),
    });
  }
  return zones;
}

/**
 * Extract lightweight per-tick player snapshots and active utility zones ONLY for `[startTick, endTick]`.
 *
 * @param {string} demoPath
 * @param {object} options
 * @param {number} options.startTick
 * @param {number} options.endTick
 * @param {number} [options.tickStep=2]
 * @param {string[]} [options.playersFilter] - Optional list of SteamID64 strings to keep.
 * @returns {{
 *   startTick: number, endTick: number, tickStep: number,
 *   ticks: number[], rows: object[], supportedFields: string[],
 *   smokes: object[], infernos: object[], flashes: object[], heGrenades: object[], bombEvents: object[]
 * }}
 */
export function extractClipTicks(demoPath, { startTick, endTick, tickStep = 2, playersFilter } = {}) {
  if (!demoPath || typeof demoPath !== 'string') {
    throw new Error('demoPath must be a non-empty string');
  }
  const sTick = Math.max(0, Math.floor(Number(startTick) || 0));
  const eTick = Math.max(sTick, Math.floor(Number(endTick) || sTick));
  const step = Math.max(1, Math.floor(Number(tickStep) || 2));

  const wantedTicks = [];
  for (let t = sTick; t <= eTick; t += step) wantedTicks.push(t);
  if (wantedTicks[wantedTicks.length - 1] !== eTick) wantedTicks.push(eTick);

  const normalizedPlayers = Array.isArray(playersFilter)
    ? playersFilter.map(normalizeSteamId).filter(Boolean)
    : null;

  const { rows, usedFields } = safeParseTicks(
    demoPath,
    CLIP_TICK_FIELDS,
    wantedTicks,
    normalizedPlayers
  );

  // Pull utility & bomb events for active smokes/infernos/flashes/HE/C4 inside clip window.
  const rawEvents = safeParseEvents(demoPath, CLIP_EVENT_NAMES, ['X', 'Y', 'Z', 'team_num'], ['game_time']);
  const byName = groupEventsByName(rawEvents);
  const header = parseHeader(demoPath) || {};
  const mapName = String(header.map_name || 'unknown');
  const tickrate = estimateTickrate(rawEvents);

  const smokeFallbackTicks = Math.round(SMOKE_FALLBACK_SEC * tickrate);
  const infernoFallbackTicks = Math.round(INFERNO_FALLBACK_SEC * tickrate);
  const fxPadTicks = Math.round(tickrate * 1.5);

  const smokes = buildActiveZones(
    byName.get('smokegrenade_detonate') || [],
    byName.get('smokegrenade_expired') || [],
    sTick,
    eTick,
    smokeFallbackTicks
  );
  const infernos = buildActiveZones(
    byName.get('inferno_startburn') || [],
    byName.get('inferno_expire') || [],
    sTick,
    eTick,
    infernoFallbackTicks
  );

  const flashes = (byName.get('flashbang_detonate') || [])
    .filter((ev) => {
      const t = Number(ev.tick) || 0;
      return t >= sTick - fxPadTicks && t <= eTick;
    })
    .map((ev) => ({
      tick: Number(ev.tick) || 0,
      x: toFiniteOrNull(ev.x ?? ev.user_X),
      y: toFiniteOrNull(ev.y ?? ev.user_Y),
      z: toFiniteOrNull(ev.z ?? ev.user_Z),
      throwerSteamId: normalizeSteamId(ev.user_steamid),
    }));

  const heGrenades = (byName.get('hegrenade_detonate') || [])
    .filter((ev) => {
      const t = Number(ev.tick) || 0;
      return t >= sTick - fxPadTicks && t <= eTick;
    })
    .map((ev) => ({
      tick: Number(ev.tick) || 0,
      x: toFiniteOrNull(ev.x ?? ev.user_X),
      y: toFiniteOrNull(ev.y ?? ev.user_Y),
      z: toFiniteOrNull(ev.z ?? ev.user_Z),
      throwerSteamId: normalizeSteamId(ev.user_steamid),
    }));

  const bombEvents = [];
  const plantedRaw = (byName.get('bomb_planted') || [])
    .filter((ev) => {
      const t = Number(ev.tick) || 0;
      return t >= sTick - Math.round(tickrate * 45) && t <= eTick;
    })
    .map((ev) => {
      const x = toFiniteOrNull(ev.user_X);
      const y = toFiniteOrNull(ev.user_Y);
      const z = toFiniteOrNull(ev.user_Z);
      return {
        tick: Number(ev.tick) || 0,
        type: 'planted',
        playerSteamId: normalizeSteamId(ev.user_steamid),
        site: resolveBombSite(ev.site, x, y, mapName),
        x,
        y,
        z,
      };
    });
  bombEvents.push(...plantedRaw);
  const lastPlant = plantedRaw.length > 0 ? plantedRaw[plantedRaw.length - 1] : null;
  for (const [evName, type] of [
    ['bomb_defused', 'defused'],
    ['bomb_exploded', 'exploded'],
  ]) {
    for (const ev of byName.get(evName) || []) {
      const t = Number(ev.tick) || 0;
      if (t < sTick || t > eTick) continue;
      let x = toFiniteOrNull(ev.user_X);
      let y = toFiniteOrNull(ev.user_Y);
      let z = toFiniteOrNull(ev.user_Z);
      let site = resolveBombSite(ev.site, x, y, mapName);
      if (lastPlant && lastPlant.tick <= t) {
        if (lastPlant.site) site = lastPlant.site;
        if (type === 'exploded' && lastPlant.x !== null && lastPlant.y !== null) {
          x = lastPlant.x;
          y = lastPlant.y;
          z = lastPlant.z;
        }
      }
      bombEvents.push({
        tick: t,
        type,
        playerSteamId: normalizeSteamId(ev.user_steamid),
        site,
        x,
        y,
        z,
      });
    }
  }
  bombEvents.sort((a, b) => a.tick - b.tick);

  // Normalize tick row field defaults cleanly.
  const normalizedRows = rows.map((r) => ({
    tick: Number(r.tick) || 0,
    steamid: normalizeSteamId(r.steamid),
    name: String(r.name || ''),
    team_num: Number(r.team_num) || 0,
    X: toFiniteOrNull(r.X),
    Y: toFiniteOrNull(r.Y),
    Z: toFiniteOrNull(r.Z),
    yaw: toFiniteOrNull(r.yaw) ?? 0,
    health: toFiniteOrNull(r.health) ?? 0,
    is_alive: Boolean(r.is_alive),
    active_weapon_name: r.active_weapon_name ? String(r.active_weapon_name) : null,
    flash_duration: toFiniteOrNull(r.flash_duration) ?? 0,
    armor_value: toFiniteOrNull(r.armor_value) ?? 0,
    has_defuser: Boolean(r.has_defuser),
    has_helmet: Boolean(r.has_helmet),
    is_scoped: Boolean(r.is_scoped),
    duck_amount: toFiniteOrNull(r.duck_amount) ?? 0,
    in_reload: Boolean(r.in_reload),
  }));

  const uniqueTicks = [...new Set(normalizedRows.map((r) => r.tick))].sort((a, b) => a - b);

  return {
    startTick: sTick,
    endTick: eTick,
    tickStep: step,
    ticks: uniqueTicks,
    rows: normalizedRows,
    supportedFields: usedFields,
    smokes,
    infernos,
    flashes,
    heGrenades,
    bombEvents,
  };
}
