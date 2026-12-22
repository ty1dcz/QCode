/**
 * CS2 competitive map radar metadata, world-to-radar projection, and local radar image lookup.
 * Zero-dependency Node ESM module.
 *
 * Overview calibration values (`pos_x`, `pos_y`, `scale`, `rotate`, `zoom`, `lowerAltitude`)
 * match Valve's Source 2 `resource/overviews/<map>.txt` files for 1024x1024 radar textures.
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {object} BombSiteAnchor
 * @property {number} x Source 2 world X coordinate.
 * @property {number} y Source 2 world Y coordinate.
 * @property {number} [z] Optional Source 2 world Z coordinate (used for multi-level maps).
 * @property {'upper'|'lower'} [level] Optional floor indicator for multi-level maps.
 */

/**
 * @typedef {object} Cs2MapMeta
 * @property {string} name Normalized map identifier (e.g. `'de_ancient'`).
 * @property {string} displayName Human-readable map title.
 * @property {number} pos_x World X coordinate at radar pixel `(0, 0)` (top-left corner).
 * @property {number} pos_y World Y coordinate at radar pixel `(0, 0)` (top-left corner).
 * @property {number} scale Source 2 world units per pixel on the reference 1024x1024 radar.
 * @property {number} [rotate] Optional Valve overview `rotate` flag.
 * @property {number} [zoom] Optional Valve overview `zoom` factor.
 * @property {number} [lowerAltitude] Z-threshold below which entities render on the `'lower'` layer.
 * @property {{ A: BombSiteAnchor, B: BombSiteAnchor }} bombSites Approximate bombsite centers in world units.
 * @property {string} accentColor Hex accent color for UI badges and fallback radar overlays.
 * @property {boolean} [isFallback] True when synthesized for an unknown or workshop map.
 */

/**
 * Official CS2 competitive map metadata keyed by normalized map name.
 * `de_ancient` bombsite anchors are verified from real CS2 demo `bomb_planted` events;
 * `de_mirage` and `de_inferno` derive from Valve overview `bombA`/`bombB` ratios;
 * remaining bombsite anchors are approximate world coordinates intended for fallback schematics.
 *
 * @type {Readonly<Record<string, Readonly<Cs2MapMeta>>>}
 */
export const MAP_METADATA = Object.freeze({
  de_mirage: Object.freeze({
    name: 'de_mirage',
    displayName: 'Mirage',
    pos_x: -3230,
    pos_y: 1713,
    scale: 5.0,
    rotate: 0,
    zoom: 0,
    bombSites: Object.freeze({
      A: Object.freeze({ x: -465, y: -2178 }),
      B: Object.freeze({ x: -2052, y: 279 }),
    }),
    accentColor: '#e09f3e',
  }),
  de_dust2: Object.freeze({
    name: 'de_dust2',
    displayName: 'Dust II',
    pos_x: -2476,
    pos_y: 3239,
    scale: 4.4,
    rotate: 1,
    zoom: 1.1,
    bombSites: Object.freeze({
      A: Object.freeze({ x: 1126, y: 2566 }),
      B: Object.freeze({ x: -1580, y: 2550 }),
    }),
    accentColor: '#d4a373',
  }),
  de_inferno: Object.freeze({
    name: 'de_inferno',
    displayName: 'Inferno',
    pos_x: -2087,
    pos_y: 3870,
    scale: 4.9,
    bombSites: Object.freeze({
      A: Object.freeze({ x: 1978, y: 408 }),
      B: Object.freeze({ x: 372, y: 2766 }),
    }),
    accentColor: '#e76f51',
  }),
  de_ancient: Object.freeze({
    name: 'de_ancient',
    displayName: 'Ancient',
    pos_x: -2953,
    pos_y: 2164,
    scale: 5.0,
    rotate: 0,
    zoom: 0,
    bombSites: Object.freeze({
      A: Object.freeze({ x: -1227, y: 713, z: 56 }),
      B: Object.freeze({ x: 798, y: 4, z: 131 }),
    }),
    accentColor: '#52b788',
  }),
  de_anubis: Object.freeze({
    name: 'de_anubis',
    displayName: 'Anubis',
    pos_x: -2796,
    pos_y: 3328,
    scale: 5.22,
    bombSites: Object.freeze({
      A: Object.freeze({ x: 962, y: 1501 }),
      B: Object.freeze({ x: -1282, y: 614 }),
    }),
    accentColor: '#f4a261',
  }),
  de_nuke: Object.freeze({
    name: 'de_nuke',
    displayName: 'Nuke',
    pos_x: -3453,
    pos_y: 2887,
    scale: 7.0,
    lowerAltitude: -495,
    bombSites: Object.freeze({
      A: Object.freeze({ x: 817, y: -893, z: -416, level: 'upper' }),
      B: Object.freeze({ x: 677, y: -963, z: -767, level: 'lower' }),
    }),
    accentColor: '#4ea8de',
  }),
  de_vertigo: Object.freeze({
    name: 'de_vertigo',
    displayName: 'Vertigo',
    pos_x: -3168,
    pos_y: 1762,
    scale: 4.0,
    lowerAltitude: 11700,
    bombSites: Object.freeze({
      A: Object.freeze({ x: -408, y: -1078, z: 11776, level: 'upper' }),
      B: Object.freeze({ x: -2168, y: 522, z: 11776, level: 'upper' }),
    }),
    accentColor: '#90e0ef',
  }),
  de_overpass: Object.freeze({
    name: 'de_overpass',
    displayName: 'Overpass',
    pos_x: -4831,
    pos_y: 1781,
    scale: 5.2,
    rotate: 0,
    zoom: 0,
    bombSites: Object.freeze({
      A: Object.freeze({ x: -2231, y: 689 }),
      B: Object.freeze({ x: -1035, y: 273 }),
    }),
    accentColor: '#8ecae6',
  }),
  de_train: Object.freeze({
    name: 'de_train',
    displayName: 'Train',
    pos_x: -2308,
    pos_y: 2078,
    scale: 4.082077,
    lowerAltitude: -50,
    bombSites: Object.freeze({
      A: Object.freeze({ x: 19, y: 241, z: -128, level: 'upper' }),
      B: Object.freeze({ x: -308, y: -943, z: -128, level: 'lower' }),
    }),
    accentColor: '#adb5bd',
  }),
});

/** List of all built-in competitive map identifiers. */
export const SUPPORTED_MAPS = Object.freeze(Object.keys(MAP_METADATA));

/**
 * Normalize a raw CS2 map name (strips workshop paths, directories, `.bsp` suffix, and case).
 * @param {string | null | undefined} mapName
 * @returns {string}
 */
export function normalizeMapName(mapName) {
  if (typeof mapName !== 'string') return '';
  let value = mapName.trim().toLowerCase().replace(/\\/g, '/');
  if (!value) return '';
  // Strip workshop/<id>/<map> or maps/<map>.bsp prefixes
  const slashIdx = value.lastIndexOf('/');
  if (slashIdx >= 0) {
    value = value.slice(slashIdx + 1);
  }
  value = value.replace(/\.(bsp|vpk|dem)$/i, '');
  value = value.replace(/[^a-z0-9_-]/g, '');
  return value;
}

/**
 * Format an unknown map name into a clean display label.
 * @param {string} mapName
 * @returns {string}
 */
function formatDisplayName(mapName) {
  if (!mapName) return 'Unknown Map';
  const stripped = mapName.replace(/^(de|cs|ar|gd|dz)_/, '');
  return stripped
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/**
 * Retrieve map metadata for a CS2 map name, returning safe fallback metadata for unknown or workshop maps.
 * @param {string | null | undefined} mapName
 * @returns {Cs2MapMeta}
 */
export function getMapMeta(mapName) {
  const normalized = normalizeMapName(mapName);
  if (normalized && Object.prototype.hasOwnProperty.call(MAP_METADATA, normalized)) {
    return MAP_METADATA[normalized];
  }
  const prefixed = normalized ? `de_${normalized}` : '';
  if (prefixed && Object.prototype.hasOwnProperty.call(MAP_METADATA, prefixed)) {
    return MAP_METADATA[prefixed];
  }
  const fallbackName = normalized || 'unknown';
  return {
    name: fallbackName,
    displayName: formatDisplayName(fallbackName),
    pos_x: -3000,
    pos_y: 3000,
    scale: 6.0,
    bombSites: {
      A: { x: -600, y: 600 },
      B: { x: 600, y: -600 },
    },
    accentColor: '#6c7a89',
    isFallback: true,
  };
}

/**
 * Convert Source 2 3D world coordinates into 2D pixel coordinates on a square radar canvas.
 * Properly classifies `'upper'` vs `'lower'` layers for multi-level maps (`de_nuke`, `de_vertigo`, `de_train`).
 *
 * @param {number} x World X coordinate.
 * @param {number} y World Y coordinate.
 * @param {number} z World Z coordinate (altitude).
 * @param {Cs2MapMeta | string | null | undefined} mapMeta Map metadata object (or map name).
 * @param {number} [canvasSize=1024] Target square canvas width/height in pixels.
 * @returns {{ px: number, py: number, level: 'upper' | 'lower' }}
 */
export function worldToRadar(x, y, z, mapMeta, canvasSize = 1024) {
  const meta =
    mapMeta && typeof mapMeta === 'object' && Number.isFinite(mapMeta.pos_x) && Number.isFinite(mapMeta.pos_y) && Number.isFinite(mapMeta.scale) && mapMeta.scale !== 0
      ? mapMeta
      : getMapMeta(typeof mapMeta === 'string' ? mapMeta : mapMeta?.name);

  const size = Number.isFinite(canvasSize) && canvasSize > 0 ? canvasSize : 1024;
  const ratio = size / 1024;
  const wx = Number(x);
  const wy = Number(y);
  const wz = Number(z);

  const px = Number.isFinite(wx) ? ((wx - meta.pos_x) / meta.scale) * ratio : size / 2;
  const py = Number.isFinite(wy) ? ((meta.pos_y - wy) / meta.scale) * ratio : size / 2;

  const hasSplit = typeof meta.lowerAltitude === 'number' && Number.isFinite(meta.lowerAltitude);
  const level = hasSplit && Number.isFinite(wz) && wz < meta.lowerAltitude ? 'lower' : 'upper';

  return { px, py, level };
}

/**
 * Return the first existing file path from a list of candidates.
 * @param {string[]} candidates
 * @returns {string | null}
 */
function firstExistingFile(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return path.resolve(candidate);
    } catch {
      // Missing or inaccessible file — continue checking next candidate.
    }
  }
  return null;
}

/**
 * Resolve local radar PNG files (`<map>.png` and optional `<map>_lower.png`) for a CS2 map.
 * Checks `<workspaceRoot>/tools-bin/radars/` first, then optional `<cs2Dir>/game/csgo/panorama/images/overheadmaps/`.
 *
 * @param {string | null | undefined} mapName
 * @param {{ workspaceRoot?: string, cs2Dir?: string | null }} [options]
 * @returns {{ path: string | null, lowerPath?: string, hasImage: boolean }}
 */
export function resolveRadarImage(mapName, { workspaceRoot = process.cwd(), cs2Dir = null } = {}) {
  const meta = getMapMeta(mapName);
  const key = meta.name;
  if (!key || key === 'unknown') {
    return { path: null, hasImage: false };
  }

  const localRadarsDir = path.join(workspaceRoot, 'tools-bin', 'radars');
  const upperCandidates = [
    path.join(localRadarsDir, `${key}.png`),
    path.join(localRadarsDir, `${key}_radar_psd.png`),
    path.join(localRadarsDir, `${key}_radar.png`),
  ];
  const lowerCandidates = [
    path.join(localRadarsDir, `${key}_lower.png`),
    path.join(localRadarsDir, `${key}_lower_radar_psd.png`),
    path.join(localRadarsDir, `${key}_lower_radar.png`),
  ];

  if (cs2Dir && typeof cs2Dir === 'string') {
    const overheadDir = path.join(cs2Dir, 'game', 'csgo', 'panorama', 'images', 'overheadmaps');
    upperCandidates.push(
      path.join(overheadDir, `${key}_radar_psd.png`),
      path.join(overheadDir, `${key}_radar.png`),
      path.join(overheadDir, `${key}.png`),
    );
    lowerCandidates.push(
      path.join(overheadDir, `${key}_lower_radar_psd.png`),
      path.join(overheadDir, `${key}_lower_radar.png`),
      path.join(overheadDir, `${key}_lower.png`),
    );
  }

  const upperPath = firstExistingFile(upperCandidates);
  const lowerPath = firstExistingFile(lowerCandidates);

  if (!upperPath) {
    return { path: null, hasImage: false };
  }
  return lowerPath
    ? { path: upperPath, lowerPath, hasImage: true }
    : { path: upperPath, hasImage: true };
}
