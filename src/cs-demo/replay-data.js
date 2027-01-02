/**
 * Lightweight 2D Web Canvas replay data extractor for CS2 `.dem` rounds.
 * Normalizes player positions, view angles (yaw), utility zones, kill markers,
 * full-match kill heatpoints, per-round economy breakdown, and utility summaries
 * into `[0..1, 0..1]` radar space so the browser can scrub and play rounds smoothly
 * without waiting for FFmpeg rendering.
 * Zero external dependencies.
 */
import fs from 'node:fs';
import { getMapMeta, normalizeMapName, worldToRadar } from './map-data.js';
import { extractClipTicks, parseDemoSummary } from './parser.js';

const CANVAS_NORM = 1000;

/**
 * Approximate CS2 weapon purchase prices (USD) for deterministic economy fallback
 * when explicit freeze-end equipment tick snapshots are absent.
 */
const WEAPON_PRICE_MAP = Object.freeze({
  awp: 4750,
  scar20: 5000,
  g3sg1: 5000,
  m249: 5200,
  aug: 3300,
  m4a1: 3100,
  m4a4: 3100,
  sg556: 3000,
  m4a1_silencer: 2900,
  ak47: 2700,
  p90: 2350,
  famas: 2050,
  xm1014: 2000,
  galilar: 1800,
  ssg08: 1700,
  negev: 1700,
  mp7: 1500,
  mp5sd: 1500,
  bizon: 1400,
  mag7: 1300,
  mp9: 1250,
  ump45: 1200,
  sawedoff: 1100,
  mac10: 1050,
  nova: 1050,
  deagle: 700,
  revolver: 600,
  fiveseven: 500,
  tec9: 500,
  cz75a: 500,
  p250: 300,
  elite: 300,
  usp_silencer: 200,
  hkp2000: 200,
  glock: 200,
});

const DEFAULT_PISTOLS = new Set(['glock', 'usp_silencer', 'hkp2000']);
const UPGRADED_PISTOLS = new Set(['deagle', 'revolver', 'fiveseven', 'tec9', 'cz75a', 'p250', 'elite']);

/**
 * Convert a raw value to a finite number, strictly rejecting `null`, `undefined`,
 * empty strings, booleans, `NaN`, and `±Infinity`.
 * @param {unknown} value
 * @returns {number}
 */
function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return NaN;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
}

/**
 * Return true if a raw coordinate value was explicitly provided as a non-finite number
 * (e.g. `NaN`, `Infinity`, `-Infinity`, or non-numeric string).
 * @param {unknown} value
 * @returns {boolean}
 */
function isExplicitNonFinite(value) {
  if (value === null || value === undefined || value === '') return false;
  if (typeof value === 'boolean') return true;
  const num = Number(value);
  return !Number.isFinite(num);
}

/**
 * Clamp a finite number to `[0, 1]` and round to 3 decimal places.
 * @param {number} value
 * @returns {number}
 */
function clamp01(value) {
  return Math.round(Math.max(0, Math.min(1, value)) * 1000) / 1000;
}

/**
 * Normalize a team indicator into `'CT' | 'T' | ''`.
 * @param {unknown} teamName
 * @param {unknown} [teamNum]
 * @returns {'CT' | 'T' | ''}
 */
function normalizeTeamLabel(teamName, teamNum) {
  const num = toFiniteNumber(teamNum);
  if (num === 3) return 'CT';
  if (num === 2) return 'T';
  const str = String(teamName ?? '').trim().toUpperCase();
  if (str === 'CT' || str === 'COUNTER-TERRORIST' || str === 'COUNTERTERRORIST' || str === '3') return 'CT';
  if (str === 'T' || str === 'TERRORIST' || str === '2') return 'T';
  return '';
}

/**
 * Normalize a weapon string (strip optional `weapon_` prefix and lowercase).
 * @param {unknown} rawWeapon
 * @returns {string}
 */
function cleanWeaponName(rawWeapon) {
  const w = String(rawWeapon || '').trim().toLowerCase();
  return w.startsWith('weapon_') ? w.slice(7) : w;
}

/**
 * Normalize a world `(x, y, z)` point into `[0..1, 0..1]` radar coordinates.
 * Strictly rejects missing, `null`, `NaN`, or non-finite inputs.
 * @param {number | null | undefined} x
 * @param {number | null | undefined} y
 * @param {number | null | undefined} z
 * @param {any} mapMeta
 * @returns {{ rx: number, ry: number } | null}
 */
function toNormalizedRadar(x, y, z, mapMeta) {
  const wx = toFiniteNumber(x);
  const wy = toFiniteNumber(y);
  if (!Number.isFinite(wx) || !Number.isFinite(wy)) return null;
  const rawZ = toFiniteNumber(z);
  const wz = Number.isFinite(rawZ) ? rawZ : 0;
  const pt = mapMeta ? worldToRadar(wx, wy, wz, mapMeta, CANVAS_NORM) : null;
  if (!pt) return null;
  const rawPx = toFiniteNumber(pt.px ?? pt.x);
  const rawPy = toFiniteNumber(pt.py ?? pt.y);
  if (!Number.isFinite(rawPx) || !Number.isFinite(rawPy)) return null;
  return {
    rx: clamp01(rawPx / CANVAS_NORM),
    ry: clamp01(rawPy / CANVAS_NORM),
  };
}

/**
 * Group flat per-tick rows (from `extractClipTicks`) into `{ tick, players }[]` frames
 * when pre-grouped `frames` are not provided.
 * @param {Record<string, any> | null | undefined} extracted
 * @returns {Array<{ tick: number, players: Array<Record<string, any>> }>}
 */
function extractRawFrames(extracted) {
  if (Array.isArray(extracted?.frames)) return extracted.frames;
  const rows = Array.isArray(extracted?.rows) ? extracted.rows : [];
  if (rows.length === 0) return [];
  /** @type {Map<number, Array<Record<string, any>>>} */
  const byTick = new Map();
  for (const row of rows) {
    const t = toFiniteNumber(row?.tick);
    if (!Number.isFinite(t)) continue;
    const tick = Math.floor(t);
    if (!byTick.has(tick)) byTick.set(tick, []);
    byTick.get(tick).push(row);
  }
  return [...byTick.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([tick, players]) => ({ tick, players }));
}

/**
 * Resolve world `(x, y, z)` coordinates for a match kill event.
 * Prefers victim position (kill site), falling back to attacker or direct `x/y` when absent.
 * Returns `null` if coordinates are missing, `NaN`, or non-finite.
 * @param {Record<string, any>} k
 * @returns {{ x: number, y: number, z: number } | null}
 */
function resolveKillWorldCoords(k) {
  if (!k || typeof k !== 'object') return null;

  const vRawX = k.victimX ?? k.victim_X ?? k.user_X;
  const vRawY = k.victimY ?? k.victim_Y ?? k.user_Y;
  const vRawZ = k.victimZ ?? k.victim_Z ?? k.user_Z;
  if (isExplicitNonFinite(vRawX) || isExplicitNonFinite(vRawY)) return null;
  const vx = toFiniteNumber(vRawX);
  const vy = toFiniteNumber(vRawY);
  if (Number.isFinite(vx) && Number.isFinite(vy)) {
    const vz = toFiniteNumber(vRawZ);
    return { x: vx, y: vy, z: Number.isFinite(vz) ? vz : 0 };
  }

  const aRawX = k.attackerX ?? k.attacker_X;
  const aRawY = k.attackerY ?? k.attacker_Y;
  const aRawZ = k.attackerZ ?? k.attacker_Z;
  if (isExplicitNonFinite(aRawX) || isExplicitNonFinite(aRawY)) return null;
  const ax = toFiniteNumber(aRawX);
  const ay = toFiniteNumber(aRawY);
  if (Number.isFinite(ax) && Number.isFinite(ay)) {
    const az = toFiniteNumber(aRawZ);
    return { x: ax, y: ay, z: Number.isFinite(az) ? az : 0 };
  }

  const dRawX = k.x ?? k.X;
  const dRawY = k.y ?? k.Y;
  const dRawZ = k.z ?? k.Z;
  if (isExplicitNonFinite(dRawX) || isExplicitNonFinite(dRawY)) return null;
  const dx = toFiniteNumber(dRawX);
  const dy = toFiniteNumber(dRawY);
  if (Number.isFinite(dx) && Number.isFinite(dy)) {
    const dz = toFiniteNumber(dRawZ);
    return { x: dx, y: dy, z: Number.isFinite(dz) ? dz : 0 };
  }

  return null;
}

/**
 * Infer a round number for a tick from parsed rounds when a kill lacks an explicit round number.
 * @param {Array<Record<string, any>>} rounds
 * @param {number} tick
 * @returns {number}
 */
function inferRoundFromTick(rounds, tick) {
  if (!Number.isFinite(tick) || !Array.isArray(rounds) || rounds.length === 0) return 0;
  for (let i = 0; i < rounds.length; i += 1) {
    const r = rounds[i];
    const start = toFiniteNumber(r?.startTick ?? r?.freezeEndTick);
    const end = toFiniteNumber(r?.windowEndTick ?? r?.endTick);
    if (Number.isFinite(start) && Number.isFinite(end) && tick >= start && tick <= end) {
      const rn = toFiniteNumber(r?.roundNum ?? r?.number);
      return Number.isFinite(rn) && rn > 0 ? Math.floor(rn) : i + 1;
    }
  }
  return 0;
}

/**
 * Build full-match normalized kill markers for radar heatmap & tactical review.
 * Strictly filters out entries with missing, `NaN`, or non-finite coordinates,
 * and clamps `nx`/`ny` to `[0, 1]`.
 *
 * @param {Array<Record<string, any>>} allKills
 * @param {Array<Record<string, any>>} rounds
 * @param {any} mapMeta
 * @returns {Array<{ x: number, y: number, nx: number, ny: number, team: string, killer: string, victim: string, weapon: string, headshot: boolean, round: number, tick: number }>}
 */
function buildMatchKills(allKills, rounds, mapMeta) {
  const out = [];
  for (const k of allKills) {
    const coords = resolveKillWorldCoords(k);
    if (!coords) continue;
    const norm = toNormalizedRadar(coords.x, coords.y, coords.z, mapMeta);
    if (!norm || !Number.isFinite(norm.rx) || !Number.isFinite(norm.ry)) continue;

    const rawTick = toFiniteNumber(k.tick);
    const tick = Number.isFinite(rawTick) ? Math.max(0, Math.floor(rawTick)) : 0;
    const rawRound = toFiniteNumber(k.roundNum ?? k.round);
    const round = Number.isFinite(rawRound) && rawRound > 0
      ? Math.floor(rawRound)
      : inferRoundFromTick(rounds, tick);

    out.push({
      x: coords.x,
      y: coords.y,
      nx: clamp01(norm.rx),
      ny: clamp01(norm.ry),
      team: normalizeTeamLabel(k.attackerTeam ?? k.team, k.attackerTeamNum ?? k.attacker_team_num),
      killer: String(k.attackerName ?? k.killer ?? k.attacker ?? ''),
      victim: String(k.victimName ?? k.victim ?? ''),
      weapon: String(k.weapon || ''),
      headshot: Boolean(k.headshot),
      round,
      tick,
    });
  }
  out.sort((a, b) => a.tick - b.tick || a.round - b.round);
  return out;
}

/**
 * Classify a 5-player team equipment total into `'ECO' | 'FORCE' | 'HALF' | 'FULL'`.
 * @param {number} equipValue
 * @returns {'ECO' | 'FORCE' | 'HALF' | 'FULL'}
 */
function classifyTeamBuy(equipValue) {
  const val = Number.isFinite(equipValue) ? Math.max(0, equipValue) : 0;
  if (val < 7500) return 'ECO';
  if (val < 13000) return 'FORCE';
  if (val < 19500) return 'HALF';
  return 'FULL';
}

/**
 * Estimate a single player's loadout value from a weapon name when explicit economy ticks are missing.
 * @param {string} rawWeapon
 * @returns {number | null}
 */
function estimateLoadoutFromWeapon(rawWeapon) {
  const w = cleanWeaponName(rawWeapon);
  if (!w || !Object.prototype.hasOwnProperty.call(WEAPON_PRICE_MAP, w)) return null;
  const base = WEAPON_PRICE_MAP[w];
  if (DEFAULT_PISTOLS.has(w)) return base + 600; // pistol round / eco armor or util
  if (UPGRADED_PISTOLS.has(w)) return base + 1000; // upgraded pistol + vest/util
  return base + 1350; // primary weapon + helmet/kevlar + utility
}

/**
 * Deterministically estimate a 5-player team equipment total from round metadata and
 * observed weapons when explicit economy data is unavailable.
 * @param {{ roundNum: number, isPistol: boolean, teamKills: Array<Record<string, any>>, wonPrevRound: boolean }} opts
 * @returns {number}
 */
function estimateTeamEquipFallback({ roundNum, isPistol, teamKills, wonPrevRound }) {
  const loadoutSamples = [];
  for (const k of teamKills) {
    const est = estimateLoadoutFromWeapon(k?.weapon);
    if (est !== null && Number.isFinite(est)) {
      loadoutSamples.push(est);
    }
  }
  if (loadoutSamples.length > 0) {
    const avg = loadoutSamples.reduce((sum, v) => sum + v, 0) / loadoutSamples.length;
    return Math.max(0, Math.round(avg * 5));
  }
  if (isPistol || roundNum === 1 || roundNum === 13) return 4000;
  if (roundNum === 2 || roundNum === 14) return wonPrevRound ? 16500 : 9500;
  if (roundNum === 3 || roundNum === 15) return wonPrevRound ? 20500 : 14500;
  return 21000;
}

/**
 * Build per-round economy & outcome rows sorted ascending by round number.
 * Never emits `NaN` or `undefined` numbers; buy tags are strictly `'ECO' | 'FORCE' | 'HALF' | 'FULL'`.
 *
 * @param {Array<Record<string, any>>} rounds
 * @param {Array<Record<string, any>>} allKills
 * @returns {Array<{ round: number, ctEquip: number, tEquip: number, ctBuy: 'ECO' | 'FORCE' | 'HALF' | 'FULL', tBuy: 'ECO' | 'FORCE' | 'HALF' | 'FULL', winner: string, winReason: string, kills: number }>}
 */
function buildRoundEconomy(rounds, allKills) {
  /** @type {Map<number, Array<Record<string, any>>>} */
  const killsByRound = new Map();
  for (const k of allKills) {
    const rawR = toFiniteNumber(k?.roundNum ?? k?.round);
    const rawTick = toFiniteNumber(k?.tick);
    const rNum = Number.isFinite(rawR) && rawR > 0
      ? Math.floor(rawR)
      : inferRoundFromTick(rounds, rawTick);
    if (rNum <= 0) continue;
    if (!killsByRound.has(rNum)) killsByRound.set(rNum, []);
    killsByRound.get(rNum).push(k);
  }

  /** @type {Array<{ roundNum: number, raw: Record<string, any> }>} */
  const normalizedRounds = [];
  const seenRounds = new Set();

  if (Array.isArray(rounds) && rounds.length > 0) {
    for (let i = 0; i < rounds.length; i += 1) {
      const r = rounds[i] || {};
      const parsedNum = toFiniteNumber(r.roundNum ?? r.number ?? r.round);
      const roundNum = Number.isFinite(parsedNum) && parsedNum > 0 ? Math.floor(parsedNum) : i + 1;
      if (seenRounds.has(roundNum)) continue;
      seenRounds.add(roundNum);
      normalizedRounds.push({ roundNum, raw: r });
    }
  } else if (killsByRound.size > 0) {
    for (const rNum of killsByRound.keys()) {
      if (seenRounds.has(rNum)) continue;
      seenRounds.add(rNum);
      normalizedRounds.push({ roundNum: rNum, raw: { roundNum: rNum } });
    }
  }

  normalizedRounds.sort((a, b) => a.roundNum - b.roundNum);

  let prevWinner = '';
  const result = [];
  for (const { roundNum, raw: r } of normalizedRounds) {
    const rKills = killsByRound.get(roundNum) || [];
    const ctKills = rKills.filter((k) => normalizeTeamLabel(k.attackerTeam ?? k.team, k.attackerTeamNum ?? k.attacker_team_num) === 'CT');
    const tKills = rKills.filter((k) => normalizeTeamLabel(k.attackerTeam ?? k.team, k.attackerTeamNum ?? k.attacker_team_num) === 'T');
    const isPistol = Boolean(r.isPistol);

    const eco = r.economy && typeof r.economy === 'object' ? r.economy : null;
    const explicitCtTotal = toFiniteNumber(eco?.ctEquipTotal ?? r.ctEquip);
    const explicitCtAvg = toFiniteNumber(eco?.ctEquipAvg);
    const ctEquip = Number.isFinite(explicitCtTotal) && explicitCtTotal >= 0
      ? Math.round(explicitCtTotal)
      : Number.isFinite(explicitCtAvg) && explicitCtAvg >= 0
        ? Math.round(explicitCtAvg * 5)
        : estimateTeamEquipFallback({ roundNum, isPistol, teamKills: ctKills, wonPrevRound: prevWinner === 'CT' });

    const explicitTTotal = toFiniteNumber(eco?.tEquipTotal ?? r.tEquip);
    const explicitTAvg = toFiniteNumber(eco?.tEquipAvg);
    const tEquip = Number.isFinite(explicitTTotal) && explicitTTotal >= 0
      ? Math.round(explicitTTotal)
      : Number.isFinite(explicitTAvg) && explicitTAvg >= 0
        ? Math.round(explicitTAvg * 5)
        : estimateTeamEquipFallback({ roundNum, isPistol, teamKills: tKills, wonPrevRound: prevWinner === 'T' });

    const winner = normalizeTeamLabel(r.winnerTeam ?? r.winner);
    const rawReason = String(r.winReason ?? r.reason ?? '').trim();
    const winReason = rawReason
      || (r.bombDefused ? 'bomb_defused' : r.bombExploded ? 'target_bombed' : '');

    const rawKillsCount = toFiniteNumber(r.killsCount ?? r.kills);
    const kills = Number.isFinite(rawKillsCount) && rawKillsCount >= 0
      ? Math.floor(rawKillsCount)
      : rKills.length;

    result.push({
      round: roundNum,
      ctEquip,
      tEquip,
      ctBuy: classifyTeamBuy(ctEquip),
      tBuy: classifyTeamBuy(tEquip),
      winner,
      winReason,
      kills,
    });

    prevWinner = winner;
  }

  return result;
}

/**
 * Compute match-wide utility deployment counts and total blinded duration in seconds.
 * Always returns safe finite non-negative numeric defaults (never `NaN`).
 *
 * @param {Record<string, any> | null | undefined} parsed
 * @param {Record<string, any> | null | undefined} extracted
 * @returns {{ flashes: number, smokes: number, molotovs: number, heGrenades: number, blindedTotalSec: number }}
 */
function buildUtilitySummary(parsed, extracted) {
  let flashes = 0;
  let smokes = 0;
  let molotovs = 0;
  let heGrenades = 0;

  const grenades = Array.isArray(parsed?.grenades) ? parsed.grenades : [];
  for (const g of grenades) {
    const type = String(g?.type ?? g?.grenadeType ?? '').trim().toLowerCase();
    if (type === 'flash' || type === 'flashbang') flashes += 1;
    else if (type === 'smoke' || type === 'smokegrenade') smokes += 1;
    else if (type === 'molotov' || type === 'incgrenade' || type === 'incendiary' || type === 'inferno') molotovs += 1;
    else if (type === 'he' || type === 'hegrenade') heGrenades += 1;
  }

  const extFlashes = Array.isArray(extracted?.flashes) ? extracted.flashes.length : 0;
  const extSmokes = Array.isArray(extracted?.smokes) ? extracted.smokes.length : 0;
  const extMolotovs = Array.isArray(extracted?.infernos) ? extracted.infernos.length : 0;
  const extHe = Array.isArray(extracted?.heGrenades) ? extracted.heGrenades.length : 0;

  flashes = Math.max(flashes, extFlashes);
  smokes = Math.max(smokes, extSmokes);
  molotovs = Math.max(molotovs, extMolotovs);
  heGrenades = Math.max(heGrenades, extHe);

  const explicitUtil = parsed?.utilitySummary || parsed?.stats?.utilitySummary || null;
  if (explicitUtil && typeof explicitUtil === 'object') {
    const ef = toFiniteNumber(explicitUtil.flashes);
    const es = toFiniteNumber(explicitUtil.smokes);
    const em = toFiniteNumber(explicitUtil.molotovs);
    const eh = toFiniteNumber(explicitUtil.heGrenades);
    if (Number.isFinite(ef) && ef >= 0) flashes = Math.max(flashes, Math.floor(ef));
    if (Number.isFinite(es) && es >= 0) smokes = Math.max(smokes, Math.floor(es));
    if (Number.isFinite(em) && em >= 0) molotovs = Math.max(molotovs, Math.floor(em));
    if (Number.isFinite(eh) && eh >= 0) heGrenades = Math.max(heGrenades, Math.floor(eh));
  }

  let blindedSec = 0;
  const blinds = Array.isArray(parsed?.blinds) ? parsed.blinds : [];
  if (blinds.length > 0) {
    for (const b of blinds) {
      const dur = toFiniteNumber(b?.durationSec ?? b?.blind_duration ?? b?.duration);
      if (Number.isFinite(dur) && dur > 0) blindedSec += dur;
    }
  } else if (Array.isArray(parsed?.players) && parsed.players.length > 0) {
    for (const p of parsed.players) {
      const enemySec = toFiniteNumber(p?.utility?.enemyFlashSec);
      const teamSec = toFiniteNumber(p?.utility?.teamFlashSec);
      if (Number.isFinite(enemySec) && enemySec > 0) blindedSec += enemySec;
      if (Number.isFinite(teamSec) && teamSec > 0) blindedSec += teamSec;
    }
  }
  if (blindedSec === 0 && explicitUtil && typeof explicitUtil === 'object') {
    const eb = toFiniteNumber(explicitUtil.blindedTotalSec);
    if (Number.isFinite(eb) && eb > 0) blindedSec = eb;
  }

  const blindedTotalSec = Number.isFinite(blindedSec) && blindedSec > 0
    ? Math.round(blindedSec * 100) / 100
    : 0;

  return {
    flashes,
    smokes,
    molotovs,
    heGrenades,
    blindedTotalSec,
  };
}

/**
 * Build a compact browser-playable 2D tactical replay payload for a specific round
 * (or custom tick window) of a CS2 `.dem` file, enriched with match-wide kill points,
 * per-round economy breakdown, and utility summary.
 *
 * @param {string} demoPath
 * @param {{
 *   summary?: Record<string, any>,
 *   roundNum?: number,
 *   startTick?: number,
 *   endTick?: number,
 *   tickStep?: number,
 *   extractTicksFn?: (demoPath: string, opts: { startTick: number, endTick: number, tickStep: number }) => Record<string, any>
 * }} [options]
 */
export function buildInteractiveReplayData(demoPath, {
  summary = null,
  roundNum = 1,
  startTick,
  endTick,
  tickStep = 8,
  extractTicksFn = extractClipTicks,
} = {}) {
  const parsed = summary || parseDemoSummary(demoPath);
  const rawTickrate = toFiniteNumber(parsed?.header?.tickrate ?? parsed?.tickrate);
  const tickrate = Number.isFinite(rawTickrate) && rawTickrate > 0 ? rawTickrate : 64;
  const mapName = normalizeMapName(parsed?.header?.mapName || parsed?.mapName || 'unknown');
  const mapMeta = getMapMeta(mapName);
  const rounds = Array.isArray(parsed?.rounds) ? parsed.rounds : [];
  const targetRound = rounds.find((r) => Number(r.roundNum ?? r.number) === Number(roundNum)) || rounds[0] || null;

  const rawStartTick = toFiniteNumber(startTick);
  const fallbackStartTick = toFiniteNumber(targetRound?.startTick ?? targetRound?.freezeEndTick);
  const sTick = Number.isFinite(rawStartTick)
    ? Math.max(0, Math.floor(rawStartTick))
    : Math.max(0, Math.floor(Number.isFinite(fallbackStartTick) ? fallbackStartTick : 0));

  const rawEndTick = toFiniteNumber(endTick);
  const fallbackEndTick = toFiniteNumber(targetRound?.endTick);
  const eTick = Number.isFinite(rawEndTick)
    ? Math.max(sTick, Math.floor(rawEndTick))
    : Math.max(
        sTick + Math.round(tickrate * 10),
        Math.floor(Number.isFinite(fallbackEndTick) ? fallbackEndTick : (sTick + tickrate * 45)),
      );
  const safeStep = Math.max(2, Math.min(32, Math.floor(Number(tickStep) || 8)));

  let extracted = null;
  const canInvokeDefaultExtract = typeof demoPath === 'string'
    && demoPath.trim().length > 0
    && fs.existsSync(demoPath)
    && fs.statSync(demoPath).isFile()
    && fs.statSync(demoPath).size >= 32;

  if (typeof extractTicksFn === 'function') {
    if (extractTicksFn !== extractClipTicks || !summary || canInvokeDefaultExtract) {
      extracted = extractTicksFn(demoPath, {
        startTick: sTick,
        endTick: eTick,
        tickStep: safeStep,
      });
    }
  }

  const rawFrames = extractRawFrames(extracted);
  const frames = rawFrames.map((f) => {
    const tick = Number(f.tick) || sTick;
    const players = (Array.isArray(f.players) ? f.players : [])
      .map((p) => {
        const pos = toNormalizedRadar(p.x ?? p.X, p.y ?? p.Y, p.z ?? p.Z, mapMeta);
        if (!pos) return null;
        const alive = p.alive !== undefined
          ? Boolean(p.alive)
          : p.is_alive !== undefined
            ? Boolean(p.is_alive)
            : (Number(p.health ?? p.hp ?? 1) > 0);
        const rawHp = toFiniteNumber(p.health ?? p.hp);
        const hp = Math.max(0, Math.min(100, Math.round(Number.isFinite(rawHp) ? rawHp : (alive ? 100 : 0))));
        const rawYaw = toFiniteNumber(p.yaw);
        return {
          id: String(p.steamId || p.steamid || p.name || ''),
          name: String(p.name || ''),
          team: String(p.team || (Number(p.teamNum ?? p.team_num) === 3 ? 'CT' : 'T')),
          rx: pos.rx,
          ry: pos.ry,
          yaw: Number.isFinite(rawYaw) ? Math.round(rawYaw) : 0,
          hp,
          alive,
          weapon: String(p.activeWeapon || p.active_weapon_name || p.weapon || ''),
          hasC4: Boolean(p.hasC4 || p.has_bomb),
        };
      })
      .filter(Boolean);
    return {
      tick,
      sec: Math.round(((tick - sTick) / tickrate) * 100) / 100,
      players,
    };
  });

  const allKills = Array.isArray(parsed?.kills) ? parsed.kills : [];
  const kills = allKills
    .filter((k) => {
      const t = Number(k.tick) || 0;
      return t >= sTick && t <= eTick;
    })
    .map((k) => ({
      tick: Number(k.tick) || sTick,
      sec: Math.round((((Number(k.tick) || sTick) - sTick) / tickrate) * 100) / 100,
      attacker: String(k.attackerName || ''),
      attackerTeam: String(k.attackerTeam || ''),
      victim: String(k.victimName || ''),
      victimTeam: String(k.victimTeam || ''),
      weapon: String(k.weapon || ''),
      headshot: Boolean(k.headshot),
      attackerPos: toNormalizedRadar(k.attackerX ?? k.attacker_X, k.attackerY ?? k.attacker_Y, k.attackerZ ?? k.attacker_Z, mapMeta),
      victimPos: toNormalizedRadar(k.victimX ?? k.victim_X, k.victimY ?? k.victim_Y, k.victimZ ?? k.victim_Z, mapMeta),
    }));

  const mapZones = (list) => (Array.isArray(list) ? list : [])
    .map((z) => {
      const pos = toNormalizedRadar(z.x, z.y, z.z, mapMeta);
      if (!pos) return null;
      return {
        startTick: Number(z.startTick ?? z.tick ?? sTick),
        endTick: Number(z.endTick ?? ((Number(z.tick) || sTick) + tickrate * 1.5)),
        rx: pos.rx,
        ry: pos.ry,
      };
    })
    .filter(Boolean);

  const matchKills = buildMatchKills(allKills, rounds, mapMeta);
  const roundEconomy = buildRoundEconomy(rounds, allKills);
  const utilitySummary = buildUtilitySummary(parsed, extracted);

  return {
    mapName,
    mapDisplayName: mapMeta?.displayName || mapName,
    radarUrl: `/api/cs-demo/radar/${encodeURIComponent(mapName)}`,
    roundNum: Number(targetRound?.roundNum ?? targetRound?.number ?? roundNum),
    totalRounds: rounds.length,
    tickrate,
    startTick: sTick,
    endTick: eTick,
    durationSec: Math.round(((eTick - sTick) / tickrate) * 100) / 100,
    frameCount: frames.length,
    frames,
    kills,
    smokes: mapZones(extracted?.smokes),
    infernos: mapZones(extracted?.infernos),
    flashes: mapZones(extracted?.flashes),
    heGrenades: mapZones(extracted?.heGrenades),
    matchKills,
    roundEconomy,
    utilitySummary,
  };
}
