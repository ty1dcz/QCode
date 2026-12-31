/**
 * Lightweight 2D Web Canvas replay data extractor for CS2 `.dem` rounds.
 * Normalizes player positions, view angles (yaw), utility zones, and kill markers
 * into `[0..1, 0..1]` radar space so the browser can scrub and play rounds smoothly
 * without waiting for FFmpeg rendering.
 * Zero external dependencies.
 */
import { getMapMeta, normalizeMapName, worldToRadar } from './map-data.js';
import { extractClipTicks, parseDemoSummary } from './parser.js';

const CANVAS_NORM = 1000;

/**
 * Normalize a world `(x, y, z)` point into `[0..1, 0..1]` radar coordinates.
 * @param {number | null | undefined} x
 * @param {number | null | undefined} y
 * @param {number | null | undefined} z
 * @param {any} mapMeta
 * @returns {{ rx: number, ry: number } | null}
 */
function toNormalizedRadar(x, y, z, mapMeta) {
  const nx = Number(x);
  const ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
  const nz = Number.isFinite(Number(z)) ? Number(z) : 0;
  const pt = mapMeta ? worldToRadar(nx, ny, nz, mapMeta, CANVAS_NORM) : null;
  if (!pt) return null;
  return {
    rx: Math.round(Math.max(0, Math.min(1, pt.x / CANVAS_NORM)) * 1000) / 1000,
    ry: Math.round(Math.max(0, Math.min(1, pt.y / CANVAS_NORM)) * 1000) / 1000
  };
}

/**
 * Build a compact browser-playable 2D tactical replay payload for a specific round
 * (or custom tick window) of a CS2 `.dem` file.
 *
 * @param {string} demoPath
 * @param {{
 *   summary?: Record<string, any>,
 *   roundNum?: number,
 *   startTick?: number,
 *   endTick?: number,
 *   tickStep?: number
 * }} [options]
 */
export function buildInteractiveReplayData(demoPath, {
  summary = null,
  roundNum = 1,
  startTick,
  endTick,
  tickStep = 8
} = {}) {
  const parsed = summary || parseDemoSummary(demoPath);
  const tickrate = Number(parsed?.tickrate) || 64;
  const mapName = normalizeMapName(parsed?.header?.mapName || parsed?.mapName || 'unknown');
  const mapMeta = getMapMeta(mapName);
  const rounds = Array.isArray(parsed?.rounds) ? parsed.rounds : [];
  const targetRound = rounds.find((r) => Number(r.roundNum ?? r.number) === Number(roundNum)) || rounds[0] || null;

  const sTick = Number.isFinite(Number(startTick))
    ? Math.max(0, Math.floor(Number(startTick)))
    : Math.max(0, Math.floor(Number(targetRound?.startTick ?? targetRound?.freezeEndTick ?? 0)));
  const eTick = Number.isFinite(Number(endTick))
    ? Math.max(sTick, Math.floor(Number(endTick)))
    : Math.max(sTick + Math.round(tickrate * 10), Math.floor(Number(targetRound?.endTick ?? (sTick + tickrate * 45))));
  const safeStep = Math.max(2, Math.min(32, Math.floor(Number(tickStep) || 8)));

  const extracted = extractClipTicks(demoPath, {
    startTick: sTick,
    endTick: eTick,
    tickStep: safeStep
  });

  const rawFrames = Array.isArray(extracted?.frames) ? extracted.frames : [];
  const frames = rawFrames.map((f) => {
    const tick = Number(f.tick) || sTick;
    const players = (Array.isArray(f.players) ? f.players : [])
      .map((p) => {
        const pos = toNormalizedRadar(p.x ?? p.X, p.y ?? p.Y, p.z ?? p.Z, mapMeta);
        if (!pos) return null;
        return {
          id: String(p.steamId || p.steamid || p.name || ''),
          name: String(p.name || ''),
          team: String(p.team || (Number(p.teamNum ?? p.team_num) === 3 ? 'CT' : 'T')),
          rx: pos.rx,
          ry: pos.ry,
          yaw: Number.isFinite(Number(p.yaw)) ? Math.round(Number(p.yaw)) : 0,
          hp: Math.max(0, Math.min(100, Math.round(Number(p.health ?? p.hp ?? (p.alive === false ? 0 : 100))))),
          alive: p.alive !== undefined ? Boolean(p.alive) : (Number(p.health ?? p.hp ?? 1) > 0),
          weapon: String(p.activeWeapon || p.weapon || ''),
          hasC4: Boolean(p.hasC4 || p.has_bomb)
        };
      })
      .filter(Boolean);
    return {
      tick,
      sec: Math.round(((tick - sTick) / tickrate) * 100) / 100,
      players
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
      victimPos: toNormalizedRadar(k.victimX ?? k.victim_X, k.victimY ?? k.victim_Y, k.victimZ ?? k.victim_Z, mapMeta)
    }));

  const mapZones = (list) => (Array.isArray(list) ? list : [])
    .map((z) => {
      const pos = toNormalizedRadar(z.x, z.y, z.z, mapMeta);
      if (!pos) return null;
      return {
        startTick: Number(z.startTick ?? z.tick ?? sTick),
        endTick: Number(z.endTick ?? ((Number(z.tick) || sTick) + tickrate * 1.5)),
        rx: pos.rx,
        ry: pos.ry
      };
    })
    .filter(Boolean);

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
    heGrenades: mapZones(extracted?.heGrenades)
  };
}
