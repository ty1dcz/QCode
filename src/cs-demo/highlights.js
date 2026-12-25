/**
 * Deterministic CS2 highlight & lowlight detection and storyboard/EDL generation.
 * Zero external dependencies — pure Node ESM.
 */

import * as mapData from './map-data.js';

const ROUND_EPS = 1e-6;

/**
 * Clamp a number between min and max.
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/**
 * Round a floating-point number to `digits` decimals.
 * @param {number} value
 * @param {number} [digits=2]
 * @returns {number}
 */
function roundTo(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round((value + ROUND_EPS) * factor) / factor;
}

/**
 * Normalize tag aliases for `options.types` filtering.
 * @param {string} rawType
 * @returns {string}
 */
function normalizeTypeFilter(rawType) {
  const key = String(rawType || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  const aliases = {
    MULTIKILL: 'MULTI_KILL',
    MULTI: 'MULTI_KILL',
    MULTI_KILL: 'MULTI_KILL',
    SMOKE: 'THRU_SMOKE',
    THROUGH_SMOKE: 'THRU_SMOKE',
    THRUSMOKE: 'THRU_SMOKE',
    BLIND: 'BLIND',
    FLASH: 'BLIND',
    FLASHED: 'BLIND',
    WB: 'WALLBANG',
    NS: 'NOSCOPE',
    HS: 'HS',
    HEADSHOT: 'HS',
    AIR: 'AIRBORNE',
    JUMP: 'AIRBORNE',
    CLUTCH_WIN: 'CLUTCH',
    CLUTCH_DEFUSE: 'DEFUSE',
    OPENING: 'ENTRY',
    FIRST_KILL: 'ENTRY',
    ECO_ROUND: 'ECO',
    ECOWIN: 'ECO_WIN',
    PISTOL_ROUND: 'PISTOL',
    FLASHASSIST: 'FLASH_ASSIST',
    TK: 'TEAM_KILL',
    TEAMKILL: 'TEAM_KILL',
    TEAM_FLASH: 'TEAM_FLASH',
    TEAMFLASH: 'TEAM_FLASH',
    FLASH_TEAM: 'TEAM_FLASH',
    SELF: 'SUICIDE',
    SELF_KILL: 'SUICIDE',
    DEFUSE_MISS: 'NEAR_DEFUSE',
    NEAR_DEFUSE_MISS: 'NEAR_DEFUSE',
    MISS: 'WHIFF',
    AIRBALL: 'WHIFF',
    TEAM_DMG: 'TEAM_DAMAGE',
    FF: 'TEAM_DAMAGE',
    FRIENDLY_FIRE: 'TEAM_DAMAGE',
    OPENING_DEATH: 'FIRST_DEATH',
  };
  return aliases[key] || key;
}

/**
 * Safely resolve map metadata via `map-data.js`.
 * @param {string} mapName
 * @returns {object | null}
 */
function safeGetMapMeta(mapName) {
  if (!mapName || typeof mapData.getMapMeta !== 'function') return null;
  try {
    return mapData.getMapMeta(mapName) || null;
  } catch {
    return null;
  }
}

/**
 * Safely resolve a CS2 callout `{ name, zh, label, source }` for a kill event.
 * Guards against concurrent upgrades to `map-data.js`.
 * @param {object | null} mapMeta
 * @param {object | null | undefined} kill
 * @param {boolean} [preferVictim=false]
 * @returns {{ name: string, zh: string, label: string, source: string } | null}
 */
function resolveClipCallout(mapMeta, kill, preferVictim = false) {
  if (!kill || typeof mapData.resolveCallout !== 'function') return null;
  const x = preferVictim
    ? (kill.victimX ?? kill.attackerX ?? null)
    : (kill.attackerX ?? kill.victimX ?? null);
  const y = preferVictim
    ? (kill.victimY ?? kill.attackerY ?? null)
    : (kill.attackerY ?? kill.victimY ?? null);
  const z = preferVictim
    ? (kill.victimZ ?? kill.attackerZ ?? null)
    : (kill.attackerZ ?? kill.victimZ ?? null);
  const placeName = preferVictim
    ? (kill.victimPlace || kill.attackerPlace || null)
    : (kill.attackerPlace || kill.victimPlace || null);
  try {
    return mapData.resolveCallout(mapMeta, x, y, z, placeName) || null;
  } catch {
    return null;
  }
}

/**
 * Resolve a CS2 callout using raw coordinates / site fallback when no kill object applies.
 * @param {object | null} mapMeta
 * @param {number | null} x
 * @param {number | null} y
 * @param {number | null} z
 * @param {string | null} placeName
 * @returns {{ name: string, zh: string, label: string, source: string } | null}
 */
function resolvePointCallout(mapMeta, x, y, z, placeName) {
  if (typeof mapData.resolveCallout !== 'function') return null;
  try {
    return mapData.resolveCallout(mapMeta, x, y, z, placeName) || null;
  } catch {
    return null;
  }
}

/**
 * Check if a kill counts as a legitimate player frag for highlights.
 * @param {object} kill
 * @returns {boolean}
 */
function isFragKill(kill) {
  if (!kill || !kill.attackerSteamId) return false;
  if (kill.isTeamKill || kill.isSuicide) return false;
  const weapon = String(kill.weapon || '').toLowerCase();
  if (weapon === 'planted_c4' || weapon === 'world' || weapon === 'trigger_hurt') {
    return false;
  }
  return true;
}

/**
 * Check whether a parsed round is eligible for highlights.
 * @param {object | undefined} round
 * @returns {boolean}
 */
function isLiveRound(round) {
  return Boolean(round && !round.isWarmup);
}

/**
 * Infer whether teams in `roundNum` are swapped compared to `parsedDemo.players`
 * (end-of-match team assignments).
 * @param {object[]} roundKills
 * @param {Map<string, string>} endTeamBySteamId
 * @returns {boolean}
 */
function isRoundSwapped(roundKills, endTeamBySteamId) {
  let same = 0;
  let swapped = 0;
  for (const k of roundKills) {
    if (k.attackerSteamId && (k.attackerTeam === 'CT' || k.attackerTeam === 'T')) {
      const endTeam = endTeamBySteamId.get(k.attackerSteamId);
      if (endTeam === 'CT' || endTeam === 'T') {
        if (endTeam === k.attackerTeam) same += 1;
        else swapped += 1;
      }
    }
    if (k.victimSteamId && (k.victimTeam === 'CT' || k.victimTeam === 'T')) {
      const endTeam = endTeamBySteamId.get(k.victimSteamId);
      if (endTeam === 'CT' || endTeam === 'T') {
        if (endTeam === k.victimTeam) same += 1;
        else swapped += 1;
      }
    }
  }
  return swapped > same;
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
 * Detect 1vX clutch states across a single round chronologically.
 * Tracks alive CT and T players from `round_start` through every `player_death`.
 *
 * @param {object} round
 * @param {object[]} roundDeaths - ALL deaths in the round (incl. TK, suicide, bomb)
 * @param {object[]} allPlayers - parsedDemo.players
 * @param {Map<string, string>} endTeamBySteamId
 * @returns {Map<string, { playerSteamId: string, playerName: string, team: string, enemies: number, won: boolean, startTick: number, clutchKillTicks: number[], clutchKillsCount: number }>}
 */
function detectRoundClutches(round, roundDeaths, allPlayers, endTeamBySteamId) {
  const result = new Map();
  const swapped = isRoundSwapped(roundDeaths, endTeamBySteamId);

  const aliveCT = new Set();
  const aliveT = new Set();
  const nameBySteamId = new Map();

  for (const p of allPlayers) {
    if (!p.steamId) continue;
    nameBySteamId.set(p.steamId, p.name || p.steamId);
    if (p.team !== 'CT' && p.team !== 'T') continue;
    const roundTeam = swapped ? flipTeam(p.team) : p.team;
    if (roundTeam === 'CT') aliveCT.add(p.steamId);
    else aliveT.add(p.steamId);
  }

  // Ensure any player seen in deaths (e.g. stand-in/bot) is tracked on the right side.
  for (const d of roundDeaths) {
    if (d.victimSteamId) {
      nameBySteamId.set(d.victimSteamId, d.victimName || nameBySteamId.get(d.victimSteamId) || d.victimSteamId);
      if (!aliveCT.has(d.victimSteamId) && !aliveT.has(d.victimSteamId)) {
        if (d.victimTeam === 'CT') aliveCT.add(d.victimSteamId);
        else if (d.victimTeam === 'T') aliveT.add(d.victimSteamId);
      }
    }
    if (d.attackerSteamId) {
      nameBySteamId.set(d.attackerSteamId, d.attackerName || nameBySteamId.get(d.attackerSteamId) || d.attackerSteamId);
      if (!aliveCT.has(d.attackerSteamId) && !aliveT.has(d.attackerSteamId)) {
        if (d.attackerTeam === 'CT') aliveCT.add(d.attackerSteamId);
        else if (d.attackerTeam === 'T') aliveT.add(d.attackerSteamId);
      }
    }
  }

  const orderedDeaths = [...roundDeaths].sort((a, b) => a.tick - b.tick);
  const activeClutches = new Map(); // team -> clutch object

  for (const d of orderedDeaths) {
    // Credit kills made while already inside a 1vX clutch before eliminating victim.
    if (isFragKill(d) && activeClutches.has(d.attackerTeam)) {
      const clutch = activeClutches.get(d.attackerTeam);
      if (clutch.playerSteamId === d.attackerSteamId && d.tick >= clutch.startTick) {
        clutch.clutchKillTicks.push(d.tick);
        clutch.clutchKillsCount += 1;
      }
    }

    // Eliminate victim.
    if (d.victimSteamId) {
      aliveCT.delete(d.victimSteamId);
      aliveT.delete(d.victimSteamId);
    }

    // Check if CT entered a 1vX clutch (X >= 2).
    if (aliveCT.size === 1 && aliveT.size >= 2 && !activeClutches.has('CT')) {
      const [steamId] = aliveCT;
      activeClutches.set('CT', {
        playerSteamId: steamId,
        playerName: nameBySteamId.get(steamId) || steamId,
        team: 'CT',
        enemies: aliveT.size,
        won: round.winnerTeam === 'CT',
        startTick: d.tick,
        clutchKillTicks: [],
        clutchKillsCount: 0,
      });
    }

    // Check if T entered a 1vX clutch (X >= 2).
    if (aliveT.size === 1 && aliveCT.size >= 2 && !activeClutches.has('T')) {
      const [steamId] = aliveT;
      activeClutches.set('T', {
        playerSteamId: steamId,
        playerName: nameBySteamId.get(steamId) || steamId,
        team: 'T',
        enemies: aliveCT.size,
        won: round.winnerTeam === 'T',
        startTick: d.tick,
        clutchKillTicks: [],
        clutchKillsCount: 0,
      });
    }
  }

  for (const clutch of activeClutches.values()) {
    if (clutch.won || clutch.clutchKillsCount >= 2) {
      result.set(clutch.playerSteamId, clutch);
    }
  }
  return result;
}

/**
 * Compute late/clutch defuses per round.
 * A defuse counts when the defuser is the last alive CT or the defuse finishes
 * within 5s of round end while at least 1 enemy is alive (or right after a 1vX).
 *
 * @param {object} round
 * @param {object[]} roundBombEvents
 * @param {object[]} roundDeaths
 * @param {Map<string, object>} roundClutches
 * @param {number} tickrate
 * @returns {Map<string, { tick: number, site: string }>}
 */
function detectClutchDefuses(round, roundBombEvents, roundDeaths, roundClutches, tickrate, allPlayers, endTeamBySteamId) {
  const result = new Map();
  const defuseEvent = roundBombEvents.find((b) => b.type === 'defused' && b.playerSteamId);
  if (!defuseEvent) return result;

  const swapped = isRoundSwapped(roundDeaths, endTeamBySteamId);
  const aliveCT = new Set();
  const aliveT = new Set();
  for (const p of allPlayers) {
    if (!p.steamId || (p.team !== 'CT' && p.team !== 'T')) continue;
    const roundTeam = swapped ? flipTeam(p.team) : p.team;
    if (roundTeam === 'CT') aliveCT.add(p.steamId);
    else aliveT.add(p.steamId);
  }
  for (const d of roundDeaths) {
    if (d.tick > defuseEvent.tick) continue;
    if (d.victimSteamId) {
      aliveCT.delete(d.victimSteamId);
      aliveT.delete(d.victimSteamId);
    }
  }

  const isClutcher = roundClutches.has(defuseEvent.playerSteamId);
  const tAlive = aliveT.size;
  const ctAlive = aliveCT.size;
  const plantEvent = roundBombEvents.find((b) => b.type === 'planted');
  const bombElapsedSec = plantEvent ? (defuseEvent.tick - plantEvent.tick) / tickrate : 0;
  const isLateDefuse = bombElapsedSec >= 33; // <7s remaining on 40s C4 timer.

  if (isClutcher || isLateDefuse || ctAlive <= 1 || tAlive >= 1) {
    result.set(defuseEvent.playerSteamId, {
      tick: defuseEvent.tick,
      site: defuseEvent.site || '',
    });
  }
  return result;
}

/**
 * Split sorted focus ticks into tight contiguous sub-segments whenever the gap between
 * consecutive actions exceeds `splitGapTicks`, so wide 4K/5K rounds keep every kill
 * without padding long stretches of dead air.
 *
 * @param {number[]} focusTicks
 * @param {object[]} kills
 * @param {object} round
 * @param {number} preRollTicks
 * @param {number} postRollTicks
 * @param {number} maxClipTicks
 * @param {number} splitGapTicks
 * @returns {Array<{ index: number, total: number, startTick: number, endTick: number, startSec: number, endSec: number, durationSec: number, focusTicks: number[], kills: object[] }>}
 */
function buildSplitSegments(focusTicks, kills, round, preRollTicks, postRollTicks, maxClipTicks, splitGapTicks, tickrate) {
  const sorted = [...focusTicks].sort((a, b) => a - b);
  const minBound = Math.max(0, round.startTick);
  const maxBound = Math.max(minBound, round.endTick + postRollTicks);
  const rawGroups = [];

  for (const ft of sorted) {
    const prevGroup = rawGroups[rawGroups.length - 1];
    const wouldSpanExceed = prevGroup
      ? (Math.min(maxBound, ft + postRollTicks) - Math.max(minBound, prevGroup[0] - preRollTicks)) > maxClipTicks
      : false;
    if (prevGroup && ft - prevGroup[prevGroup.length - 1] <= splitGapTicks && !wouldSpanExceed) {
      prevGroup.push(ft);
    } else {
      rawGroups.push([ft]);
    }
  }

  // Merge adjacent groups whose padded windows already touch or overlap; keep disjoint when unmergeable.
  const merged = [];
  for (const group of rawGroups) {
    let start = Math.round(clamp(group[0] - preRollTicks, minBound, maxBound));
    let end = Math.round(clamp(group[group.length - 1] + postRollTicks, minBound, maxBound));
    if (end - start > maxClipTicks) {
      end = Math.round(clamp(start + maxClipTicks, minBound, maxBound));
    }
    const prev = merged[merged.length - 1];
    if (prev && start <= prev.endTick && end - prev.startTick <= maxClipTicks) {
      prev.endTick = Math.max(prev.endTick, end);
      prev.focusTicks.push(...group);
    } else {
      if (prev && start < prev.endTick) {
        start = prev.endTick;
      }
      if (end > start) {
        merged.push({ startTick: start, endTick: end, focusTicks: [...group] });
      }
    }
  }

  const total = merged.length;
  return merged.map((seg, idx) => {
    const segKills = kills.filter((k) => k.tick >= seg.startTick && k.tick <= seg.endTick);
    const segFocus = seg.focusTicks.filter((ft) => ft >= seg.startTick && ft <= seg.endTick);
    const startSec = roundTo(seg.startTick / tickrate, 2);
    const endSec = roundTo(seg.endTick / tickrate, 2);
    const durationSec = roundTo(Math.max(0.5, (seg.endTick - seg.startTick) / tickrate), 2);
    return {
      index: idx + 1,
      total,
      startTick: seg.startTick,
      endTick: seg.endTick,
      startSec,
      endSec,
      durationSec,
      focusTicks: segFocus,
      kills: segKills,
    };
  });
}

/**
 * Compute capped `[startTick, endTick]` strictly inside the round window while
 * maximizing covered focus ticks (tie-breaking toward later ticks for clutches/defuses).
 *
 * @param {number[]} focusTicks
 * @param {object} round
 * @param {number} preRollTicks
 * @param {number} postRollTicks
 * @param {number} maxClipTicks
 * @param {boolean} preferLate
 * @returns {{ startTick: number, endTick: number }}
 */
function computeClipBounds(focusTicks, round, preRollTicks, postRollTicks, maxClipTicks, preferLate) {
  const sorted = [...focusTicks].sort((a, b) => a - b);
  const minBound = Math.max(0, round.startTick);
  const maxBound = Math.max(minBound, round.endTick + postRollTicks);

  let startTick = clamp(sorted[0] - preRollTicks, minBound, maxBound);
  let endTick = clamp(sorted[sorted.length - 1] + postRollTicks, minBound, maxBound);

  if (endTick - startTick > maxClipTicks) {
    let bestStart = startTick;
    let bestEnd = startTick + maxClipTicks;
    let bestCount = -1;
    let bestScoreTick = -1;

    for (let i = 0; i < sorted.length; i += 1) {
      const candidateEnd = clamp(sorted[i] + postRollTicks, minBound, maxBound);
      const candidateStart = clamp(candidateEnd - maxClipTicks, minBound, candidateEnd);
      const inside = sorted.filter((ft) => ft >= candidateStart && ft <= candidateEnd);
      const count = inside.length;
      const isBetter =
        count > bestCount ||
        (count === bestCount && preferLate && candidateEnd > bestScoreTick) ||
        (count === bestCount && !preferLate && i === 0);
      if (isBetter && inside.length > 0) {
        bestCount = count;
        // Tighten bounds to the actual focus ticks inside the winning window
        // so we never pad dead air before the first kill in the window.
        bestStart = clamp(inside[0] - preRollTicks, minBound, maxBound);
        bestEnd = clamp(inside[inside.length - 1] + postRollTicks, minBound, maxBound);
        if (bestEnd - bestStart > maxClipTicks) {
          bestEnd = clamp(bestStart + maxClipTicks, minBound, maxBound);
        }
        bestScoreTick = candidateEnd;
      }
    }

    startTick = bestStart;
    endTick = bestEnd;
  }

  return {
    startTick: Math.round(startTick),
    endTick: Math.round(endTick),
  };
}

const WEAPON_LABELS = {
  awp: 'AWP',
  ak47: 'AK-47',
  'ak-47': 'AK-47',
  m4a1_silencer: 'M4A1-S',
  m4a1: 'M4A4',
  m4a4: 'M4A4',
  usp_silencer: 'USP-S',
  hkp2000: 'P2000',
  deagle: 'DEAGLE',
  fiveseven: 'FIVE-7',
  tec9: 'TEC-9',
  cz75a: 'CZ75-A',
  revolver: 'R8',
  elite: 'DUALIES',
  glock: 'GLOCK-18',
  p250: 'P250',
  galilar: 'GALIL',
  famas: 'FAMAS',
  sg556: 'SG 553',
  aug: 'AUG',
  ssg08: 'SSG 08',
  g3sg1: 'G3SG1',
  scar20: 'SCAR-20',
  mac10: 'MAC-10',
  mp9: 'MP9',
  mp7: 'MP7',
  mp5sd: 'MP5-SD',
  ump45: 'UMP-45',
  p90: 'P90',
  bizon: 'PP-BIZON',
  nova: 'NOVA',
  xm1014: 'XM1014',
  mag7: 'MAG-7',
  sawedoff: 'SAWED-OFF',
  m249: 'M249',
  negev: 'NEGEV',
  hegrenade: 'HE',
  flashbang: 'FLASH',
  smokegrenade: 'SMOKE',
  molotov: 'MOLOTOV',
  incgrenade: 'INC',
  inferno: 'MOLOTOV',
  decoy: 'DECOY',
  taser: 'ZEUS',
  planted_c4: 'C4',
};

/**
 * Format a raw CS2 weapon token into a crisp display label.
 * @param {string} rawWeapon
 * @returns {string}
 */
function formatWeaponLabel(rawWeapon) {
  const key = String(rawWeapon || '').trim().toLowerCase().replace(/^weapon_/, '');
  if (!key) return '';
  if (WEAPON_LABELS[key]) return WEAPON_LABELS[key];
  if (/^(knife|bayonet|karambit)/.test(key)) return 'KNIFE';
  return key.replace(/_/g, ' ').toUpperCase();
}

/**
 * Format a clean human-readable highlight title and subtitle.
 * @param {object} cand
 * @param {string} mapName
 * @returns {{ title: string, subtitle: string }}
 */
function formatClipText(cand, mapName) {
  const tags = cand.tags;
  const parts = [];
  if (tags.includes('ACE')) parts.push('ACE');
  else if (cand.killCount >= 2) parts.push(`${cand.killCount}K`);

  if (cand.clutch) {
    parts.push(`1v${cand.clutch.enemies}${cand.clutch.won ? ' Clutch' : ''}`);
  }
  if (tags.includes('KNIFE')) parts.push('Knife');
  if (tags.includes('ZEUS')) parts.push('Zeus');
  if (tags.includes('NOSCOPE')) parts.push('Noscope');
  if (tags.includes('THRU_SMOKE')) parts.push('Smoke Kill');
  if (tags.includes('WALLBANG')) parts.push('Wallbang');
  if (tags.includes('AIRBORNE')) parts.push('Airborne');
  if (tags.includes('BLIND')) parts.push('Blind Kill');
  if (tags.includes('DEFUSE') && parts.length === 0) parts.push('Clutch Defuse');
  if (tags.includes('ENTRY') && parts.length === 0) parts.push('Opening Kill');
  if (parts.length === 0) parts.push(cand.killCount === 1 ? 'Highlight Kill' : `${cand.killCount}K`);

  const title = `R${cand.roundNum} · ${cand.playerName} · ${parts.slice(0, 2).join(' ')}`;
  const weapons = [...new Set(cand.kills.map((k) => formatWeaponLabel(k.weapon)).filter(Boolean))];
  const weaponStr = weapons.length > 0 ? weapons.slice(0, 2).join(' / ') : 'UTILITY';
  const hsStr = cand.headshotCount > 0 ? ` · ${cand.headshotCount} HS` : '';
  const mapStr = mapName ? ` · ${mapName}` : '';
  const calloutStr = cand.callout?.label ? ` · ${cand.callout.label}` : '';
  const subtitle = `${cand.team}${mapStr}${calloutStr} · ${weaponStr}${hsStr} · Score ${cand.score}`;
  return { title, subtitle };
}

/**
 * Format a crisp bilingual Chinese/English lowlight title and subtitle.
 * @param {object} cand
 * @param {string} mapName
 * @returns {{ title: string, subtitle: string }}
 */
function formatLowlightText(cand, mapName) {
  const tags = cand.tags;
  const parts = [];
  if (tags.includes('TEAM_KILL')) parts.push('误杀队友 (TK)');
  if (tags.includes('SUICIDE')) {
    const suicideKill = cand.kills.find((k) => k.isSuicide);
    const w = String(suicideKill?.weapon || '').toLowerCase();
    if (w === 'world' || w === 'fall') parts.push('摔死/自杀');
    else if (w === 'hegrenade') parts.push('自爆');
    else if (w === 'molotov' || w === 'incgrenade' || w === 'inferno') parts.push('自烧');
    else parts.push('自爆/自烧');
  }
  if (tags.includes('NEAR_DEFUSE') && cand.nearDefuseMiss) {
    const reqSec = cand.nearDefuseMiss.hasKit ? 5 : 10;
    const secBefore = Number(cand.nearDefuseMiss.secBeforeExplode) || 0;
    if (secBefore < reqSec) {
      parts.push(`差${roundTo(Math.max(0.1, reqSec - secBefore), 1).toFixed(1)}秒没拆掉`);
    } else {
      parts.push(`爆前${secBefore.toFixed(1)}秒拆包失败`);
    }
  }
  if (tags.includes('TEAM_FLASH')) {
    parts.push('全白闪队友');
  }
  if (tags.includes('WHIFF') && cand.whiffInfo) {
    parts.push(`空枪马枪 (${cand.whiffInfo.shots}发${cand.whiffInfo.damage}伤)`);
  }
  if (tags.includes('TEAM_DAMAGE') && cand.teamDamageAmount > 0) {
    parts.push(`友伤${Math.round(cand.teamDamageAmount)}血`);
  }
  if (tags.includes('FIRST_DEATH')) {
    parts.push('白给首死');
  }
  if (parts.length === 0) parts.push('下饭失误');

  const title = `R${cand.roundNum} · ${cand.playerName} · ${parts.slice(0, 2).join(' + ')}`;
  const weapons = [...new Set(cand.kills.map((k) => formatWeaponLabel(k.weapon)).filter(Boolean))];
  const weaponStr = weapons.length > 0
    ? weapons.slice(0, 2).join(' / ')
    : (tags.includes('NEAR_DEFUSE') ? 'C4' : 'UTILITY');
  const mapStr = mapName ? ` · ${mapName}` : '';
  const calloutStr = cand.callout?.label ? ` · ${cand.callout.label}` : '';
  const subtitle = `${cand.team}${mapStr}${calloutStr} · ${weaponStr} · Fail ${cand.score}`;
  return { title, subtitle };
}

/**
 * Detect and deterministically score highlight clips from a `parseDemoSummary()` result.
 *
 * @param {object} parsedDemo
 * @param {object} [options={}]
 * @param {string} [options.player] - Filter by exact SteamID64 OR case-insensitive name substring.
 * @param {number} [options.minKills=1] - Minimum kills in the round for a player candidate.
 * @param {string[]} [options.types] - Optional tag filter list (e.g. `['ace', 'clutch', 'noscope']`).
 * @param {number} [options.maxClips=8]
 * @param {number} [options.preRollSec=4]
 * @param {number} [options.postRollSec=3]
 * @param {number} [options.maxClipSec=35]
 * @param {number} [options.maxTotalSec=180]
 * @param {boolean} [options.includeKnife=true]
 * @param {boolean} [options.includeClutches=true]
 * @param {boolean} [options.includeMultiKills=true]
 * @param {boolean} [options.includeSpecials=true]
 * @returns {{
 *   clips: Array<{
 *     id: string, rank: number, score: number, roundNum: number,
 *     playerSteamId: string, playerName: string, team: string,
 *     killCount: number, tags: string[], title: string, subtitle: string,
 *     startTick: number, endTick: number, startSec: number, endSec: number,
 *     durationSec: number, focusTicks: number[], kills: object[]
 *   }>,
 *   summary: { totalCandidates: number, selectedCount: number, totalDurationSec: number }
 * }}
 */
export function detectHighlights(parsedDemo, options = {}) {
  if (options?.mode === 'lowlights') {
    return detectLowlights(parsedDemo, options);
  }

  const {
    player,
    minKills = 1,
    types,
    maxClips = 8,
    preRollSec = 4,
    postRollSec = 3,
    maxClipSec = 35,
    maxTotalSec = 180,
    splitGapSec = 0,
    includeKnife = true,
    includeClutches = true,
    includeMultiKills = true,
    includeSpecials = true,
  } = options || {};

  const tickrate = Number(parsedDemo?.header?.tickrate) > 0 ? Number(parsedDemo.header.tickrate) : 64;
  const mapName = parsedDemo?.header?.mapName || '';
  const mapMeta = safeGetMapMeta(mapName);
  const allPlayers = Array.isArray(parsedDemo?.players) ? parsedDemo.players : [];
  const allRounds = Array.isArray(parsedDemo?.rounds) ? parsedDemo.rounds : [];
  const allKills = Array.isArray(parsedDemo?.kills) ? parsedDemo.kills : [];
  const allBombEvents = Array.isArray(parsedDemo?.bombEvents) ? parsedDemo.bombEvents : [];

  const preRollTicks = Math.max(0, Math.round(preRollSec * tickrate));
  const postRollTicks = Math.max(0, Math.round(postRollSec * tickrate));
  const maxClipTicks = Math.max(Math.round(tickrate), Math.round(maxClipSec * tickrate));
  const splitGapTicks = Number(splitGapSec) > 0 ? Math.round(Number(splitGapSec) * tickrate) : 0;

  const endTeamBySteamId = new Map();
  const playerNameBySteamId = new Map();
  const userIdBySteamId = new Map();
  for (const p of allPlayers) {
    if (p.steamId) {
      endTeamBySteamId.set(p.steamId, p.team);
      playerNameBySteamId.set(p.steamId, p.name || p.steamId);
      if (Number.isInteger(p.userId) && p.userId >= 0) {
        userIdBySteamId.set(p.steamId, p.userId);
      }
    }
  }

  const playerFilter = typeof player === 'string' && player.trim() ? player.trim() : null;
  const playerFilterLower = playerFilter ? playerFilter.toLowerCase() : null;

  const matchesPlayer = (steamId, name) => {
    if (!playerFilter) return true;
    if (steamId === playerFilter) return true;
    if (name && name.toLowerCase().includes(playerFilterLower)) return true;
    return false;
  };

  const normalizedTypes = typeof types === 'string'
    ? types.split(',').map((s) => s.trim()).filter(Boolean)
    : Array.isArray(types) ? types : [];
  const typeSet =
    normalizedTypes.length > 0
      ? new Set(normalizedTypes.map(normalizeTypeFilter).filter(Boolean))
      : null;

  const roundMap = new Map();
  for (const r of allRounds) {
    if (isLiveRound(r)) roundMap.set(r.roundNum, r);
  }

  const deathsByRound = new Map();
  for (const k of allKills) {
    if (!roundMap.has(k.roundNum)) continue;
    if (!deathsByRound.has(k.roundNum)) deathsByRound.set(k.roundNum, []);
    deathsByRound.get(k.roundNum).push(k);
  }

  const bombByRound = new Map();
  for (const b of allBombEvents) {
    if (!roundMap.has(b.roundNum)) continue;
    if (!bombByRound.has(b.roundNum)) bombByRound.set(b.roundNum, []);
    bombByRound.get(b.roundNum).push(b);
  }

  const candidates = [];

  for (const [roundNum, round] of roundMap.entries()) {
    const roundDeaths = deathsByRound.get(roundNum) || [];
    const roundBombEvents = bombByRound.get(roundNum) || [];
    const roundClutches = detectRoundClutches(round, roundDeaths, allPlayers, endTeamBySteamId);
    const roundDefuses = detectClutchDefuses(
      round,
      roundBombEvents,
      roundDeaths,
      roundClutches,
      tickrate,
      allPlayers,
      endTeamBySteamId
    );

    /** @type {Map<string, object[]>} */
    const fragsByAttacker = new Map();
    for (const k of roundDeaths) {
      if (!isFragKill(k)) continue;
      if (!fragsByAttacker.has(k.attackerSteamId)) {
        fragsByAttacker.set(k.attackerSteamId, []);
      }
      fragsByAttacker.get(k.attackerSteamId).push(k);
    }

    const candidateSteamIds = new Set(fragsByAttacker.keys());
    if (includeClutches) {
      for (const sid of roundClutches.keys()) candidateSteamIds.add(sid);
      for (const sid of roundDefuses.keys()) candidateSteamIds.add(sid);
    }

    for (const steamId of candidateSteamIds) {
      const kills = (fragsByAttacker.get(steamId) || []).sort((a, b) => a.tick - b.tick);
      const clutch = includeClutches ? roundClutches.get(steamId) || null : null;
      const defuse = roundDefuses.get(steamId) || null;
      const playerName =
        kills[0]?.attackerName ||
        clutch?.playerName ||
        playerNameBySteamId.get(steamId) ||
        steamId;
      const team =
        kills[0]?.attackerTeam ||
        clutch?.team ||
        endTeamBySteamId.get(steamId) ||
        'UNKNOWN';

      if (!matchesPlayer(steamId, playerName)) continue;

      const killCount = kills.length;
      if (killCount < minKills) continue;

      let score = 0;
      const tags = new Set();

      // Multi-kill scoring.
      if (includeMultiKills && killCount >= 2) {
        if (killCount >= 5) {
          score += 100;
          tags.add('ACE');
          tags.add('5K');
          tags.add('MULTI_KILL');
        } else if (killCount === 4) {
          score += 75;
          tags.add('4K');
          tags.add('MULTI_KILL');
        } else if (killCount === 3) {
          score += 50;
          tags.add('3K');
          tags.add('MULTI_KILL');
        } else {
          score += 22;
          tags.add('2K');
          tags.add('MULTI_KILL');
        }

        const spanSec = (kills[kills.length - 1].tick - kills[0].tick) / tickrate;
        if (spanSec <= 4) {
          score += 12;
          tags.add('RAPID');
        }
      }

      // 1vX clutch scoring.
      if (clutch && clutch.enemies >= 2) {
        score += 18 * clutch.enemies + (clutch.won ? 25 : 0);
        tags.add('CLUTCH');
        tags.add(`1V${clutch.enemies}`);
        if (clutch.won) tags.add('CLUTCH_WIN');
      }

      // Per-kill bonuses.
      let headshotCount = 0;
      let hasSpecialOrKnife = false;
      for (const k of kills) {
        if (includeKnife && (k.isKnife || k.isZeus)) {
          score += 30;
          tags.add(k.isKnife ? 'KNIFE' : 'ZEUS');
          hasSpecialOrKnife = true;
        }
        if (includeSpecials) {
          if (k.noscope) {
            score += 20;
            tags.add('NOSCOPE');
            hasSpecialOrKnife = true;
          }
          if (k.thrusmoke) {
            score += 18;
            tags.add('THRU_SMOKE');
            hasSpecialOrKnife = true;
          }
          if (k.wallbang) {
            score += 14;
            tags.add('WALLBANG');
            hasSpecialOrKnife = true;
          }
          if (k.airborne) {
            score += 16;
            tags.add('AIRBORNE');
            hasSpecialOrKnife = true;
          }
          if (k.attackerblind) {
            score += 14;
            tags.add('BLIND');
            hasSpecialOrKnife = true;
          }
        }
        if (k.headshot) {
          headshotCount += 1;
          score += 4;
        }
        if (k.assistedflash) {
          score += 6;
          tags.add('FLASH_ASSIST');
        }
        if (k.isFirstKill) {
          score += 8;
          tags.add('ENTRY');
        }
      }

      if (round.isPistol) {
        tags.add('PISTOL');
      }

      if (round.economy) {
        const teamBuyType =
          team === 'CT' ? round.economy.ctRoundType : team === 'T' ? round.economy.tRoundType : null;
        const enemyBuyType =
          team === 'CT' ? round.economy.tRoundType : team === 'T' ? round.economy.ctRoundType : null;
        if (
          (teamBuyType === 'ECO' || teamBuyType === 'FORCE') &&
          enemyBuyType === 'FULL_BUY' &&
          (round.winnerTeam === team || killCount >= 2)
        ) {
          score += 15;
          tags.add('ECO');
          if (round.winnerTeam === team) tags.add('ECO_WIN');
        }
      }

      if (headshotCount > 0) {
        tags.add('HS');
        if (killCount >= 2 && headshotCount === killCount) tags.add('ALL_HS');
      }

      if (defuse) {
        score += 15;
        tags.add('DEFUSE');
      }

      // Skip plain unremarkable 1-kill rounds with no special/clutch/entry/defuse.
      if (killCount < 2 && !clutch && !defuse && !hasSpecialOrKnife && !tags.has('ENTRY')) {
        continue;
      }
      if (score <= 0) continue;

      // Apply optional `types` filter.
      if (typeSet) {
        let matched = false;
        for (const t of tags) {
          if (typeSet.has(t)) {
            matched = true;
            break;
          }
        }
        if (!matched) continue;
      }

      const focusTicks = kills.map((k) => k.tick);
      if (defuse) focusTicks.push(defuse.tick);
      if (focusTicks.length === 0 && clutch) focusTicks.push(clutch.startTick);
      focusTicks.sort((a, b) => a - b);

      let startTick;
      let endTick;
      let startSec;
      let endSec;
      let durationSec;
      let segments = null;

      if (splitGapTicks > 0 && focusTicks.length > 1) {
        const splitSegs = buildSplitSegments(
          focusTicks,
          kills,
          round,
          preRollTicks,
          postRollTicks,
          maxClipTicks,
          splitGapTicks,
          tickrate
        );
        if (splitSegs.length > 1) {
          segments = splitSegs;
          startTick = splitSegs[0].startTick;
          endTick = splitSegs[splitSegs.length - 1].endTick;
          startSec = splitSegs[0].startSec;
          endSec = splitSegs[splitSegs.length - 1].endSec;
          durationSec = roundTo(splitSegs.reduce((sum, s) => sum + s.durationSec, 0), 2);
        }
      }

      if (!segments) {
        const bounds = computeClipBounds(
          focusTicks,
          round,
          preRollTicks,
          postRollTicks,
          maxClipTicks,
          Boolean(clutch?.won || defuse)
        );
        startTick = bounds.startTick;
        endTick = bounds.endTick;
        startSec = roundTo(startTick / tickrate, 2);
        endSec = roundTo(endTick / tickrate, 2);
        durationSec = roundTo(Math.max(0.5, (endTick - startTick) / tickrate), 2);
      }

      const callout = resolveClipCallout(mapMeta, kills[0] || null, false);
      const tagList = [...tags];
      const cand = {
        id: `r${roundNum}_${steamId.slice(-6)}_${startTick}`,
        rank: 0,
        score,
        roundNum,
        playerSteamId: steamId,
        userId: userIdBySteamId.has(steamId) ? userIdBySteamId.get(steamId) : null,
        playerName,
        team,
        killCount,
        headshotCount,
        clutch,
        tags: tagList,
        title: '',
        subtitle: '',
        startTick,
        endTick,
        startSec,
        endSec,
        durationSec,
        focusTicks,
        kills,
        ...(callout ? { callout } : {}),
        ...(segments ? { segments } : {}),
      };
      const formatted = formatClipText(cand, mapName);
      cand.title = formatted.title;
      cand.subtitle = formatted.subtitle;
      candidates.push(cand);
    }
  }

  // Sort deterministically: score desc -> killCount desc -> roundNum asc -> startTick asc.
  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      b.killCount - a.killCount ||
      a.roundNum - b.roundNum ||
      a.startTick - b.startTick
  );

  // Merge/suppress heavy cross-player overlapping sequences while honoring maxClips & maxTotalSec.
  const selected = [];
  let totalDurationSec = 0;

  for (const cand of candidates) {
    if (selected.length >= maxClips) break;

    let duplicateOverlap = false;
    for (const prev of selected) {
      if (prev.roundNum !== cand.roundNum) continue;
      const overlap = Math.min(prev.endTick, cand.endTick) - Math.max(prev.startTick, cand.startTick);
      if (overlap <= 0) continue;
      if (prev.playerSteamId === cand.playerSteamId) {
        // Merge same-player overlapping clips cleanly.
        prev.startTick = Math.min(prev.startTick, cand.startTick);
        prev.endTick = Math.max(prev.endTick, cand.endTick);
        if (prev.endTick - prev.startTick > maxClipTicks) {
          prev.endTick = prev.startTick + maxClipTicks;
        }
        prev.startSec = roundTo(prev.startTick / tickrate, 2);
        prev.endSec = roundTo(prev.endTick / tickrate, 2);
        prev.durationSec = roundTo((prev.endTick - prev.startTick) / tickrate, 2);
        prev.focusTicks = [...new Set([...prev.focusTicks, ...cand.focusTicks])].sort((a, b) => a - b);
        duplicateOverlap = true;
        break;
      }
      const shorter = Math.min(prev.endTick - prev.startTick, cand.endTick - cand.startTick);
      if (shorter > 0 && overlap / shorter > 0.55) {
        duplicateOverlap = true;
        break;
      }
    }
    if (duplicateOverlap) continue;

    if (selected.length > 0 && totalDurationSec + cand.durationSec > maxTotalSec) {
      continue;
    }

    selected.push(cand);
    totalDurationSec = roundTo(totalDurationSec + cand.durationSec, 2);
  }

  const clips = selected.map((c, idx) => ({
    id: c.id,
    rank: idx + 1,
    score: c.score,
    roundNum: c.roundNum,
    playerSteamId: c.playerSteamId,
    userId: c.userId,
    playerName: c.playerName,
    team: c.team,
    killCount: c.killCount,
    tags: c.tags,
    title: c.title,
    subtitle: c.subtitle,
    startTick: c.startTick,
    endTick: c.endTick,
    startSec: c.startSec,
    endSec: c.endSec,
    durationSec: c.durationSec,
    focusTicks: c.focusTicks,
    kills: c.kills,
    ...(c.callout ? { callout: c.callout } : {}),
    ...(Array.isArray(c.segments) && c.segments.length > 1 ? { segments: c.segments } : {}),
    mode: 'highlights',
  }));

  return {
    mode: 'highlights',
    clips,
    summary: {
      mode: 'highlights',
      totalCandidates: candidates.length,
      selectedCount: clips.length,
      totalDurationSec: roundTo(
        clips.reduce((sum, c) => sum + c.durationSec, 0),
        2
      ),
    },
  };
}

/**
 * Detect and deterministically score lowlight / fail clips (下饭集锦) from a
 * `parseDemoSummary()` result using the same filter and output contract as
 * `detectHighlights()`.
 *
 * @param {object} parsedDemo
 * @param {object} [options={}]
 * @param {string} [options.player] - Filter by exact SteamID64 OR case-insensitive name substring.
 * @param {number} [options.minKills=0] - Treated as minimum fail incidents per clip (default `0`).
 * @param {string[] | string} [options.types] - Optional tag filter list (e.g. `['tk', 'whiff', 'team_flash']`).
 * @param {number} [options.maxClips=8]
 * @param {number} [options.preRollSec=4]
 * @param {number} [options.postRollSec=3]
 * @param {number} [options.maxClipSec=35]
 * @param {number} [options.maxTotalSec=180]
 * @returns {{
 *   mode: 'lowlights',
 *   clips: object[],
 *   summary: { mode: 'lowlights', totalCandidates: number, selectedCount: number, totalDurationSec: number }
 * }}
 */
export function detectLowlights(parsedDemo, options = {}) {
  const {
    player,
    minKills = 0,
    types,
    maxClips = 8,
    preRollSec = 4,
    postRollSec = 3,
    maxClipSec = 35,
    maxTotalSec = 180,
  } = options || {};

  const tickrate = Number(parsedDemo?.header?.tickrate) > 0 ? Number(parsedDemo.header.tickrate) : 64;
  const mapName = parsedDemo?.header?.mapName || '';
  const mapMeta = safeGetMapMeta(mapName);
  const allPlayers = Array.isArray(parsedDemo?.players) ? parsedDemo.players : [];
  const allRounds = Array.isArray(parsedDemo?.rounds) ? parsedDemo.rounds : [];
  const allKills = Array.isArray(parsedDemo?.kills) ? parsedDemo.kills : [];
  const allTeamDamageEvents = Array.isArray(parsedDemo?.teamDamageEvents) ? parsedDemo.teamDamageEvents : [];
  const allNearDefuseMisses = Array.isArray(parsedDemo?.nearDefuseMisses) ? parsedDemo.nearDefuseMisses : [];
  const allBombEvents = Array.isArray(parsedDemo?.bombEvents) ? parsedDemo.bombEvents : [];

  const preRollTicks = Math.max(0, Math.round(preRollSec * tickrate));
  const postRollTicks = Math.max(0, Math.round(postRollSec * tickrate));
  const maxClipTicks = Math.max(Math.round(tickrate), Math.round(maxClipSec * tickrate));

  const endTeamBySteamId = new Map();
  const playerNameBySteamId = new Map();
  const userIdBySteamId = new Map();
  for (const p of allPlayers) {
    if (!p?.steamId) continue;
    endTeamBySteamId.set(p.steamId, p.team);
    playerNameBySteamId.set(p.steamId, p.name || p.steamId);
    if (Number.isInteger(p.userId) && p.userId >= 0) {
      userIdBySteamId.set(p.steamId, p.userId);
    }
  }

  const playerFilter = typeof player === 'string' && player.trim() ? player.trim() : null;
  const playerFilterLower = playerFilter ? playerFilter.toLowerCase() : null;
  const matchesPlayer = (steamId, name) => {
    if (!playerFilter) return true;
    if (steamId === playerFilter) return true;
    if (name && name.toLowerCase().includes(playerFilterLower)) return true;
    return false;
  };

  const normalizedTypes = typeof types === 'string'
    ? types.split(',').map((s) => s.trim()).filter(Boolean)
    : Array.isArray(types) ? types : [];
  const typeSet =
    normalizedTypes.length > 0
      ? new Set(normalizedTypes.map(normalizeTypeFilter).filter(Boolean))
      : null;

  const roundMap = new Map();
  for (const r of allRounds) {
    if (isLiveRound(r)) roundMap.set(r.roundNum, r);
  }

  const deathsByRound = new Map();
  for (const k of allKills) {
    if (!roundMap.has(k.roundNum)) continue;
    if (!deathsByRound.has(k.roundNum)) deathsByRound.set(k.roundNum, []);
    deathsByRound.get(k.roundNum).push(k);
  }

  const teamDmgByRound = new Map();
  for (const inc of allTeamDamageEvents) {
    if (!roundMap.has(inc.roundNum)) continue;
    if (!teamDmgByRound.has(inc.roundNum)) teamDmgByRound.set(inc.roundNum, []);
    teamDmgByRound.get(inc.roundNum).push(inc);
  }

  const ndmByRound = new Map();
  for (const ndm of allNearDefuseMisses) {
    if (!roundMap.has(ndm.roundNum)) continue;
    if (!ndmByRound.has(ndm.roundNum)) ndmByRound.set(ndm.roundNum, ndm);
  }

  const bombByRound = new Map();
  for (const b of allBombEvents) {
    if (!roundMap.has(b.roundNum)) continue;
    if (!bombByRound.has(b.roundNum)) bombByRound.set(b.roundNum, []);
    bombByRound.get(b.roundNum).push(b);
  }

  const minIncidents = Math.max(0, Number(minKills) || 0);
  const candidates = [];

  for (const [roundNum, round] of roundMap.entries()) {
    const roundDeaths = deathsByRound.get(roundNum) || [];
    const roundTeamDmg = teamDmgByRound.get(roundNum) || [];
    const roundBombEvents = bombByRound.get(roundNum) || [];
    const ndm = round.nearDefuseMiss || ndmByRound.get(roundNum) || null;

    /** @type {Map<string, object>} */
    const bucketByPlayer = new Map();
    const ensureBucket = (steamId, playerName, team) => {
      if (!steamId) return null;
      if (!bucketByPlayer.has(steamId)) {
        bucketByPlayer.set(steamId, {
          roundNum,
          playerSteamId: steamId,
          playerName: playerName || playerNameBySteamId.get(steamId) || steamId,
          team: team && team !== 'UNKNOWN' ? team : (endTeamBySteamId.get(steamId) || 'UNKNOWN'),
          score: 0,
          incidentCount: 0,
          tags: new Set(),
          focusTicks: [],
          kills: [],
          nearDefuseMiss: null,
          whiffInfo: null,
          teamDamageAmount: 0,
          calloutKill: null,
          calloutPreferVictim: false,
          calloutPoint: null,
        });
      }
      return bucketByPlayer.get(steamId);
    };

    const tkPairs = new Set();

    for (const k of roundDeaths) {
      if (k.isTeamKill && k.attackerSteamId) {
        const b = ensureBucket(k.attackerSteamId, k.attackerName, k.attackerTeam);
        b.score += 70;
        b.incidentCount += 1;
        b.tags.add('TEAM_KILL');
        b.focusTicks.push(k.tick);
        b.kills.push(k);
        if (!b.calloutKill) {
          b.calloutKill = k;
          b.calloutPreferVictim = false;
        }
        tkPairs.add(`${k.attackerSteamId}:${k.victimSteamId}`);
      } else if (k.isSuicide && k.victimSteamId) {
        const b = ensureBucket(k.victimSteamId, k.victimName, k.victimTeam);
        b.score += 65;
        b.incidentCount += 1;
        b.tags.add('SUICIDE');
        b.focusTicks.push(k.tick);
        b.kills.push(k);
        if (!b.calloutKill) {
          b.calloutKill = k;
          b.calloutPreferVictim = true;
        }
      } else if (isFragKill(k)) {
        if (k.victimWasFlashedByTeammate && k.teamFlasherSteamId) {
          const b = ensureBucket(k.teamFlasherSteamId, k.teamFlasherName, k.victimTeam);
          b.score += 50;
          b.incidentCount += 1;
          b.tags.add('TEAM_FLASH');
          b.focusTicks.push(k.tick);
          b.kills.push(k);
          if (!b.calloutKill) {
            b.calloutKill = k;
            b.calloutPreferVictim = true;
          }
        }
        if ((k.victimShotsInDuel ?? 0) >= 5 && (k.victimDamageInDuel ?? 0) <= 25 && k.victimSteamId) {
          const b = ensureBucket(k.victimSteamId, k.victimName, k.victimTeam);
          b.score += 45;
          b.incidentCount += 1;
          b.tags.add('WHIFF');
          b.focusTicks.push(k.tick);
          b.kills.push(k);
          const shots = Number(k.victimShotsInDuel) || 0;
          const damage = Math.round(Number(k.victimDamageInDuel) || 0);
          if (!b.whiffInfo || shots > b.whiffInfo.shots) {
            b.whiffInfo = { shots, damage };
          }
          if (!b.calloutKill) {
            b.calloutKill = k;
            b.calloutPreferVictim = true;
          }
        }
        if (k.isFirstKill && (k.victimDamageInDuel ?? 0) === 0 && k.victimSteamId) {
          const b = ensureBucket(k.victimSteamId, k.victimName, k.victimTeam);
          b.score += 25;
          b.incidentCount += 1;
          b.tags.add('FIRST_DEATH');
          b.focusTicks.push(k.tick);
          if (!b.kills.includes(k)) b.kills.push(k);
          if (!b.calloutKill) {
            b.calloutKill = k;
            b.calloutPreferVictim = true;
          }
        }
      }
    }

    if (ndm && ndm.playerSteamId) {
      const b = ensureBucket(ndm.playerSteamId, ndm.playerName, 'CT');
      b.score += 60;
      b.incidentCount += 1;
      b.tags.add('NEAR_DEFUSE');
      b.focusTicks.push(ndm.tick);
      if (Number.isFinite(ndm.explodeTick)) b.focusTicks.push(ndm.explodeTick);
      b.nearDefuseMiss = ndm;
      const planted = roundBombEvents.find((ev) => ev.type === 'planted');
      if (!b.calloutPoint) {
        b.calloutPoint = {
          x: planted?.x ?? null,
          y: planted?.y ?? null,
          z: planted?.z ?? null,
          placeName: ndm.site ? `Bombsite${ndm.site}` : null,
        };
      }
    }

    for (const inc of roundTeamDmg) {
      if ((Number(inc.damage) || 0) < 40) continue;
      if (tkPairs.has(`${inc.attackerSteamId}:${inc.victimSteamId}`)) continue;
      const b = ensureBucket(inc.attackerSteamId, inc.attackerName, inc.attackerTeam);
      b.score += 35;
      b.incidentCount += 1;
      b.tags.add('TEAM_DAMAGE');
      b.teamDamageAmount += Number(inc.damage) || 0;
      b.focusTicks.push(inc.endTick ?? inc.tick);
    }

    for (const b of bucketByPlayer.values()) {
      if (b.score <= 0 || b.focusTicks.length === 0) continue;
      if (!matchesPlayer(b.playerSteamId, b.playerName)) continue;
      if (minIncidents > 0 && b.incidentCount < minIncidents) continue;

      if (typeSet) {
        let matched = false;
        for (const t of b.tags) {
          if (typeSet.has(t)) {
            matched = true;
            break;
          }
        }
        if (!matched) continue;
      }

      const focusTicks = [...new Set(b.focusTicks)].sort((a, c) => a - c);
      const { startTick, endTick } = computeClipBounds(
        focusTicks,
        round,
        preRollTicks,
        postRollTicks,
        maxClipTicks,
        Boolean(b.nearDefuseMiss)
      );
      const startSec = roundTo(startTick / tickrate, 2);
      const endSec = roundTo(endTick / tickrate, 2);
      const durationSec = roundTo(Math.max(0.5, (endTick - startTick) / tickrate), 2);
      const uniqueKills = [...new Set(b.kills)].sort((a, c) => a.tick - c.tick);
      const callout = b.calloutKill
        ? resolveClipCallout(mapMeta, b.calloutKill, b.calloutPreferVictim)
        : (b.calloutPoint
          ? resolvePointCallout(
              mapMeta,
              b.calloutPoint.x,
              b.calloutPoint.y,
              b.calloutPoint.z,
              b.calloutPoint.placeName
            )
          : null);

      const cand = {
        id: `ll_r${roundNum}_${b.playerSteamId.slice(-6)}_${startTick}`,
        rank: 0,
        score: b.score,
        roundNum,
        playerSteamId: b.playerSteamId,
        userId: userIdBySteamId.has(b.playerSteamId) ? userIdBySteamId.get(b.playerSteamId) : null,
        playerName: b.playerName,
        team: b.team,
        killCount: uniqueKills.length,
        incidentCount: b.incidentCount,
        tags: [...b.tags],
        title: '',
        subtitle: '',
        startTick,
        endTick,
        startSec,
        endSec,
        durationSec,
        focusTicks,
        kills: uniqueKills,
        nearDefuseMiss: b.nearDefuseMiss,
        whiffInfo: b.whiffInfo,
        teamDamageAmount: b.teamDamageAmount,
        ...(callout ? { callout } : {}),
      };
      const formatted = formatLowlightText(cand, mapName);
      cand.title = formatted.title;
      cand.subtitle = formatted.subtitle;
      candidates.push(cand);
    }
  }

  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      b.incidentCount - a.incidentCount ||
      a.roundNum - b.roundNum ||
      a.startTick - b.startTick
  );

  const selected = [];
  let totalDurationSec = 0;

  for (const cand of candidates) {
    if (selected.length >= maxClips) break;

    let duplicateOverlap = false;
    for (const prev of selected) {
      if (prev.roundNum !== cand.roundNum) continue;
      const overlap = Math.min(prev.endTick, cand.endTick) - Math.max(prev.startTick, cand.startTick);
      if (overlap <= 0) continue;
      const shorter = Math.min(prev.endTick - prev.startTick, cand.endTick - cand.startTick);
      if (shorter > 0 && overlap / shorter > 0.55) {
        duplicateOverlap = true;
        break;
      }
    }
    if (duplicateOverlap) continue;
    if (selected.length > 0 && totalDurationSec + cand.durationSec > maxTotalSec) continue;

    selected.push(cand);
    totalDurationSec = roundTo(totalDurationSec + cand.durationSec, 2);
  }

  const clips = selected.map((c, idx) => ({
    id: c.id,
    rank: idx + 1,
    score: c.score,
    roundNum: c.roundNum,
    playerSteamId: c.playerSteamId,
    userId: c.userId,
    playerName: c.playerName,
    team: c.team,
    killCount: c.killCount,
    tags: c.tags,
    title: c.title,
    subtitle: c.subtitle,
    startTick: c.startTick,
    endTick: c.endTick,
    startSec: c.startSec,
    endSec: c.endSec,
    durationSec: c.durationSec,
    focusTicks: c.focusTicks,
    kills: c.kills,
    ...(c.callout ? { callout: c.callout } : {}),
    mode: 'lowlights',
  }));

  return {
    mode: 'lowlights',
    clips,
    summary: {
      mode: 'lowlights',
      totalCandidates: candidates.length,
      selectedCount: clips.length,
      totalDurationSec: roundTo(
        clips.reduce((sum, c) => sum + c.durationSec, 0),
        2
      ),
    },
  };
}

/**
 * Build a clean JSON storyboard / EDL suitable for UI preview and both renderers.
 *
 * @param {object} parsedDemo
 * @param {object} highlights - Output from `detectHighlights()`
 * @returns {object}
 */
export function buildStoryboard(parsedDemo, highlights) {
  const clips = Array.isArray(highlights?.clips) ? highlights.clips : [];
  const allBombEvents = Array.isArray(parsedDemo?.bombEvents) ? parsedDemo.bombEvents : [];
  const allRounds = Array.isArray(parsedDemo?.rounds) ? parsedDemo.rounds : [];
  const roundMap = new Map(allRounds.map((r) => [r.roundNum, r]));
  const mode = highlights?.mode || 'highlights';

  let cursorSec = 0;
  const segments = clips.map((clip, index) => {
    const timelineStartSec = roundTo(cursorSec, 2);
    const timelineEndSec = roundTo(cursorSec + clip.durationSec, 2);
    cursorSec = timelineEndSec;

    const bombEvents = allBombEvents.filter(
      (b) => b.roundNum === clip.roundNum && b.tick >= clip.startTick && b.tick <= clip.endTick
    );
    const round = roundMap.get(clip.roundNum);

    return {
      order: index + 1,
      id: clip.id,
      rank: clip.rank,
      roundNum: clip.roundNum,
      playerSteamId: clip.playerSteamId,
      userId: clip.userId ?? null,
      playerName: clip.playerName,
      team: clip.team,
      title: clip.title,
      subtitle: clip.subtitle,
      tags: clip.tags,
      score: clip.score,
      killCount: clip.killCount,
      startTick: clip.startTick,
      endTick: clip.endTick,
      startSec: clip.startSec,
      endSec: clip.endSec,
      durationSec: clip.durationSec,
      timelineStartSec,
      timelineEndSec,
      transitionIn: 'fade',
      transitionOut: 'fade',
      focusTicks: clip.focusTicks,
      kills: clip.kills,
      ...(clip.callout ? { callout: clip.callout } : {}),
      ...(round?.economy ? { economy: round.economy } : {}),
      ...(Array.isArray(clip.segments) && clip.segments.length > 1 ? { subSegments: clip.segments } : {}),
      bombEvents,
    };
  });

  return {
    version: 1,
    mode,
    generatedAt: new Date().toISOString(),
    order: 'ranked',
    demo: {
      demoPath: parsedDemo?.demoPath || '',
      fileName: parsedDemo?.fileName || '',
      mapName: parsedDemo?.header?.mapName || 'unknown',
      tickrate: parsedDemo?.header?.tickrate || 64,
      playbackTimeSec: parsedDemo?.header?.playbackTimeSec || 0,
      ctScore: parsedDemo?.stats?.ctScore ?? 0,
      tScore: parsedDemo?.stats?.tScore ?? 0,
      totalRounds: parsedDemo?.stats?.totalRounds ?? 0,
      totalKills: parsedDemo?.stats?.totalKills ?? 0,
    },
    summary: {
      mode,
      totalCandidates: highlights?.summary?.totalCandidates ?? clips.length,
      selectedCount: clips.length,
      totalDurationSec: roundTo(cursorSec, 2),
    },
    segments,
  };
}
