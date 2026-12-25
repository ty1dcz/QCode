/**
 * Broadcast-grade pure Node.js 2D tactical CS2 radar & killfeed highlight video renderer.
 *
 * Pipeline:
 * 1. Pre-renders a static dark obsidian broadcast layout + real radar PNG (decoded via FFmpeg
 *    rawvideo pre-pass, or a rich tactical blueprint fallback) into an RGBA Buffer once.
 * 2. Composites smooth tick-interpolated players, fading trails, sightline FOV cones,
 *    bullet tracers, impact shockwaves, smokes, molotov/inferno zones, flash/HE bursts,
 *    pulsing planted C4, live HP bars, and a kill-marked timeline scrubber per frame.
 * 3. Pipes `rawvideo rgba` directly into `ffmpeg` alongside a crisp UTF-8 `.ass` TrueType
 *    subtitle overlay (`libass` + `Microsoft YaHei` / `Consolas` for razor-sharp Chinese &
 *    English typography) and a clean pure-Node synthesized 48kHz stereo AAC audio bed.
 *
 * Zero Python, zero CS2 launch, zero external npm dependencies beyond Node built-ins + `./map-data.js`.
 */

import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getMapMeta, resolveRadarImage, worldToRadar } from './map-data.js';

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 720;
const DEFAULT_FPS = 30;
const DEFAULT_TICKRATE = 64;
const AUDIO_SAMPLE_RATE = 48000;

const CJK_FONT = 'Microsoft YaHei';
const MONO_FONT = 'Consolas';

// Canonical RGB palette (used for RGBA pixel buffer rasterization).
const PALETTE = Object.freeze({
  bgTop: [12, 16, 23],
  bgBottom: [9, 12, 18],
  panelBg: [17, 22, 31],
  panelBgAlt: [21, 27, 38],
  panelBorder: [38, 49, 68],
  panelBorderSoft: [29, 38, 53],
  radarBg: [11, 15, 22],
  radarGridMajor: [30, 40, 56],
  radarGridMinor: [20, 27, 39],
  radarRing: [42, 58, 82],
  ct: [77, 163, 255],       // #4da3ff
  ctBright: [130, 194, 255],
  ctDark: [31, 66, 108],
  t: [244, 183, 64],        // #f4b740
  tBright: [255, 214, 118],
  tDark: [107, 78, 22],
  gold: [255, 209, 102],    // #ffd166 spotlight accent
  red: [255, 71, 87],       // #ff4757 bomb / kill impact
  orange: [255, 134, 48],   // inferno / HE
  green: [74, 222, 128],    // high HP
  yellow: [250, 204, 21],   // mid HP
  smoke: [176, 190, 208],
  white: [245, 248, 255],
  muted: [134, 148, 171],
  scrubberBg: [24, 31, 44],
});

// Weapon display labels for compact sidebar / killfeed badges.
const WEAPON_LABELS = Object.freeze({
  ak47: 'AK-47',
  m4a1: 'M4A4',
  m4a1_silencer: 'M4A1-S',
  awp: 'AWP',
  deagle: 'DEAGLE',
  usp_silencer: 'USP-S',
  glock: 'GLOCK',
  hkp2000: 'P2000',
  p250: 'P250',
  fiveseven: 'FIVE-7',
  tec9: 'TEC-9',
  cz75a: 'CZ75',
  revolver: 'R8',
  elite: 'DUAL',
  ssg08: 'SSG08',
  sg556: 'SG553',
  aug: 'AUG',
  famas: 'FAMAS',
  galilar: 'GALIL',
  mp9: 'MP9',
  mac10: 'MAC-10',
  mp7: 'MP7',
  mp5sd: 'MP5-SD',
  ump45: 'UMP-45',
  p90: 'P90',
  bizon: 'BIZON',
  xm1014: 'XM1014',
  nova: 'NOVA',
  mag7: 'MAG-7',
  sawedoff: 'SAWED',
  negev: 'NEGEV',
  m249: 'M249',
  scar20: 'SCAR-20',
  g3sg1: 'G3SG1',
  hegrenade: 'HE',
  inferno: 'MOLY',
  molotov: 'MOLY',
  incgrenade: 'INC',
  flashbang: 'FLASH',
  smokegrenade: 'SMOKE',
  decoy: 'DECOY',
  taser: 'ZEUS',
  knife: 'KNIFE',
  knife_t: 'KNIFE',
  planted_c4: 'C4',
  c4: 'C4',
});

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpAngleDeg(a, b, t) {
  const diff = ((((b - a) % 360) + 540) % 360) - 180;
  return a + diff * t;
}

function easeOutCubic(t) {
  const u = 1 - clamp(t, 0, 1);
  return 1 - u * u * u;
}

function easeInOutQuad(t) {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
}

function formatWeapon(raw) {
  if (!raw) return '';
  let name = String(raw).trim().toLowerCase();
  name = name.replace(/^weapon_/, '').replace(/\s+/g, ' ');
  if (WEAPON_LABELS[name]) return WEAPON_LABELS[name];
  const displayAliases = {
    'desert eagle': 'DEAGLE',
    'five-seven': 'FIVE-7',
    'dual berettas': 'DUALS',
    'r8 revolver': 'R8',
    'cz75-auto': 'CZ75',
    'tec-9': 'TEC-9',
    'glock-18': 'GLOCK-18',
    'usp-s': 'USP-S',
    'm4a1-s': 'M4A1-S',
    'm4a4': 'M4A4',
    'ak-47': 'AK-47',
    'galil ar': 'GALIL',
    'ssg 08': 'SSG-08',
    'sg 553': 'SG 553',
    'sawed-off': 'SAWED',
    'scar-20': 'SCAR-20',
    'mac-10': 'MAC-10',
    'mp5-sd': 'MP5-SD',
    'ump-45': 'UMP-45',
    'pp-bizon': 'PP-BIZON',
    'zeus x27': 'ZEUS',
    'he grenade': 'HE',
    'high explosive grenade': 'HE',
    'incendiary grenade': 'INC',
    'smoke grenade': 'SMOKE',
    'flashbang': 'FLASH',
    'molotov': 'MOLY',
    'decoy grenade': 'DECOY',
    'c4 explosive': 'C4',
  };
  if (displayAliases[name]) return displayAliases[name];
  if (
    name.startsWith('knife') ||
    /(?:bayonet|karambit|butterfly|falchion|daggers|stiletto|talon|ursus|navaja|skeleton|nomad|paracord|survival|kukri|bowie|canis|cord|outdoor|gypsy|widowmaker)/.test(name)
  ) {
    return 'KNIFE';
  }
  if (name.includes('silencer')) {
    return name.replace('_silencer', '-S').toUpperCase();
  }
  return name.toUpperCase().slice(0, 10);
}

/**
 * Truncate display names nicely accounting for wide CJK glyphs.
 * @param {string} text
 * @param {number} maxUnits - Approximate visual width in half-width chars.
 * @returns {string}
 */
function truncateDisplay(text, maxUnits) {
  const str = String(text || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!str) return '';
  let units = 0;
  let out = '';
  for (const ch of str) {
    const code = ch.codePointAt(0) || 0;
    const w = code > 0x2e7f ? 1.85 : 1.0;
    if (units + w > maxUnits) {
      return out.length > 0 ? `${out.trimEnd()}…` : ch;
    }
    units += w;
    out += ch;
  }
  return out;
}

/**
 * Escape arbitrary text safely for ASS Dialogue lines (prevent brace/override injection).
 * @param {string} text
 * @returns {string}
 */
function escapeAssText(text) {
  return String(text ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\\/g, '＼')
    .replace(/\{/g, '｛')
    .replace(/\}/g, '｝')
    .replace(/\r?\n/g, ' ');
}

/**
 * Convert RGB tuple `[r, g, b]` to ASS `&HBBGGRR&` inline color tag value.
 * @param {[number, number, number]} rgb
 * @returns {string}
 */
function rgbToAssColor(rgb) {
  const r = clamp(Math.round(rgb[0]), 0, 255).toString(16).padStart(2, '0').toUpperCase();
  const g = clamp(Math.round(rgb[1]), 0, 255).toString(16).padStart(2, '0').toUpperCase();
  const b = clamp(Math.round(rgb[2]), 0, 255).toString(16).padStart(2, '0').toUpperCase();
  return `&H${b}${g}${r}&`;
}

/**
 * Convert RGB tuple `[r, g, b]` + alpha `[0..1]` (where 1 = opaque) to ASS Style `&HAABBGGRR`.
 * Note ASS alpha byte is inverted (`00` = opaque, `FF` = transparent).
 */
function rgbToAssStyleColor(rgb, alpha = 1) {
  const a = clamp(Math.round((1 - alpha) * 255), 0, 255).toString(16).padStart(2, '0').toUpperCase();
  const r = clamp(Math.round(rgb[0]), 0, 255).toString(16).padStart(2, '0').toUpperCase();
  const g = clamp(Math.round(rgb[1]), 0, 255).toString(16).padStart(2, '0').toUpperCase();
  const b = clamp(Math.round(rgb[2]), 0, 255).toString(16).padStart(2, '0').toUpperCase();
  return `&H${a}${b}${g}${r}`;
}

/**
 * Format seconds to ASS timestamp `H:MM:SS.cc`.
 * @param {number} sec
 * @returns {string}
 */
function formatAssTime(sec) {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const totalCs = Math.round(safe * 100);
  const cs = totalCs % 100;
  const totalS = Math.floor(totalCs / 100);
  const s = totalS % 60;
  const totalM = Math.floor(totalS / 60);
  const m = totalM % 60;
  const h = Math.floor(totalM / 60);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function formatClock(sec) {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function normalizeTeamLabel(teamOrNum) {
  if (teamOrNum === 'CT' || teamOrNum === 3 || teamOrNum === '3') return 'CT';
  if (teamOrNum === 'T' || teamOrNum === 2 || teamOrNum === '2') return 'T';
  return 'UNKNOWN';
}

function teamColor(team) {
  if (team === 'CT') return PALETTE.ct;
  if (team === 'T') return PALETTE.t;
  return PALETTE.muted;
}

function hpColor(hp) {
  if (hp >= 65) return PALETTE.green;
  if (hp >= 30) return PALETTE.yellow;
  return PALETTE.red;
}

function createAbortError(message = 'Radar render cancelled') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

// ---------------------------------------------------------------------------
// Layout & Coordinate Projection
// ---------------------------------------------------------------------------

/**
 * Compute proportional broadcast layout geometry for any `(width, height)`.
 * Designed crisply at 1280x720 with generous room for Chinese names & killfeed badges.
 */
function computeLayout(width, height) {
  const sx = width / 1280;
  const sy = height / 720;
  const u = Math.min(sx, sy);

  const pad = Math.round(16 * u);
  const headerH = Math.round(52 * sy);
  const footerH = Math.round(28 * sy);
  const availH = height - headerH - footerH - pad;
  const radarSize = Math.max(180, Math.min(availH, Math.round(width * 0.50)));
  const radarX = pad;
  const radarY = headerH + Math.round((availH - radarSize) / 2) + Math.round(6 * sy);

  const sideX = radarX + radarSize + pad;
  const sideW = Math.max(200, width - sideX - pad);
  const sideY = radarY;
  const sideH = radarSize;

  const gap = Math.round(12 * sy);
  const spotlightH = Math.round(sideH * 0.175);
  const rosterH = Math.round(sideH * 0.382);
  const killfeedY = sideY + spotlightH + gap + rosterH + gap;
  const killfeedH = Math.max(80, sideY + sideH - killfeedY);

  const rosterY = sideY + spotlightH + gap;
  const colGap = Math.round(10 * sx);
  const colW = Math.floor((sideW - colGap - Math.round(16 * sx)) / 2);
  const ctColX = sideX + Math.round(8 * sx);
  const tColX = ctColX + colW + colGap;

  const rosterHeadH = Math.round(28 * sy);
  const rowGap = Math.max(2, Math.round(3 * sy));
  const rowH = Math.max(18, Math.floor((rosterH - rosterHeadH - Math.round(8 * sy) - rowGap * 4) / 5));

  const kfHeadH = Math.round(28 * sy);
  const kfRowGap = Math.max(2, Math.round(3 * sy));
  const kfMaxRows = 6;
  const kfRowH = Math.max(18, Math.floor((killfeedH - kfHeadH - Math.round(8 * sy) - kfRowGap * (kfMaxRows - 1)) / kfMaxRows));

  const scrubX = pad;
  const scrubW = width - pad * 2;
  const scrubH = Math.max(4, Math.round(6 * sy));
  const scrubY = height - Math.round(footerH / 2) - Math.round(scrubH / 2);

  return {
    width,
    height,
    sx,
    sy,
    u,
    pad,
    headerH,
    footerH,
    radar: { x: radarX, y: radarY, size: radarSize },
    sidebar: { x: sideX, y: sideY, w: sideW, h: sideH },
    spotlight: { x: sideX, y: sideY, w: sideW, h: spotlightH },
    roster: {
      x: sideX,
      y: rosterY,
      w: sideW,
      h: rosterH,
      headH: rosterHeadH,
      ctX: ctColX,
      tX: tColX,
      colW,
      rowH,
      rowGap,
      rowsY: rosterY + rosterHeadH + Math.round(3 * sy),
    },
    killfeed: {
      x: sideX,
      y: killfeedY,
      w: sideW,
      h: killfeedH,
      headH: kfHeadH,
      rowH: kfRowH,
      rowGap: kfRowGap,
      rowsY: killfeedY + kfHeadH + Math.round(3 * sy),
      maxRows: kfMaxRows,
    },
    scrubber: { x: scrubX, y: scrubY, w: scrubW, h: scrubH },
    intro: {
      x: radarX + Math.round(radarSize * 0.08),
      y: radarY + Math.round(radarSize * 0.77),
      w: Math.round(radarSize * 0.84),
      h: Math.round(radarSize * 0.165),
    },
  };
}

/**
 * Create a world -> screen projector for the square tactical radar viewport.
 * When `useExactRadarImage` is true, locks to official 1:1 `worldToRadar()` coordinates so
 * dots align pixel-perfectly on the PNG. When schematic fallback is active, frames active
 * points generously with 1:1 aspect ratio so firefights remain big and crisp.
 */
function createRadarProjector(radarBox, mapMeta, useExactRadarImage, samplePoints) {
  if (useExactRadarImage || !samplePoints || samplePoints.length < 3) {
    return {
      worldUnitsToPx: (dist) => (dist / (mapMeta.scale || 5)) * (radarBox.size / 1024),
      project: (x, y, z = 0) => {
        const pt = worldToRadar(x, y, z, mapMeta, radarBox.size);
        return {
          x: radarBox.x + pt.px,
          y: radarBox.y + pt.py,
          level: pt.level,
        };
      },
      isFramed: false,
    };
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of samplePoints) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX)) {
    return createRadarProjector(radarBox, mapMeta, true, null);
  }
  const span = Math.max(1200, Math.max(maxX - minX, maxY - minY) * 1.28);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const scale = radarBox.size / span;
  const hasSplit = typeof mapMeta.lowerAltitude === 'number' && Number.isFinite(mapMeta.lowerAltitude);

  return {
    worldUnitsToPx: (dist) => dist * scale,
    project: (x, y, z = 0) => ({
      x: radarBox.x + (x - cx) * scale + radarBox.size / 2,
      y: radarBox.y + (cy - y) * scale + radarBox.size / 2,
      level: hasSplit && Number.isFinite(z) && z < mapMeta.lowerAltitude ? 'lower' : 'upper',
    }),
    isFramed: true,
    bounds: { cx, cy, span, scale },
  };
}

// ---------------------------------------------------------------------------
// Fast Anti-Aliased Pure-Node RGBA Software Rasterizer
// ---------------------------------------------------------------------------

function blendPixel(buf, W, H, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= W || y >= H || a <= 0.002) return;
  const idx = (y * W + x) * 4;
  if (a >= 0.998) {
    buf[idx] = r;
    buf[idx + 1] = g;
    buf[idx + 2] = b;
    buf[idx + 3] = 255;
    return;
  }
  const inv = 1 - a;
  buf[idx] = (buf[idx] * inv + r * a) | 0;
  buf[idx + 1] = (buf[idx + 1] * inv + g * a) | 0;
  buf[idx + 2] = (buf[idx + 2] * inv + b * a) | 0;
  buf[idx + 3] = 255;
}

function fillRect(buf, W, H, x, y, w, h, rgb, alpha = 1) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(W, Math.ceil(x + w));
  const y1 = Math.min(H, Math.ceil(y + h));
  const [r, g, b] = rgb;
  if (alpha >= 0.998) {
    for (let py = y0; py < y1; py += 1) {
      let idx = (py * W + x0) * 4;
      for (let px = x0; px < x1; px += 1) {
        buf[idx] = r;
        buf[idx + 1] = g;
        buf[idx + 2] = b;
        buf[idx + 3] = 255;
        idx += 4;
      }
    }
    return;
  }
  const inv = 1 - alpha;
  const ra = r * alpha;
  const ga = g * alpha;
  const ba = b * alpha;
  for (let py = y0; py < y1; py += 1) {
    let idx = (py * W + x0) * 4;
    for (let px = x0; px < x1; px += 1) {
      buf[idx] = (buf[idx] * inv + ra) | 0;
      buf[idx + 1] = (buf[idx + 1] * inv + ga) | 0;
      buf[idx + 2] = (buf[idx + 2] * inv + ba) | 0;
      buf[idx + 3] = 255;
      idx += 4;
    }
  }
}

/**
 * Signed distance to rounded rectangle centered at `(cx, cy)` with half-extents `(hx, hy)`.
 */
function sdfRoundRect(px, py, cx, cy, hx, hy, rad) {
  const qx = Math.abs(px - cx) - hx + rad;
  const qy = Math.abs(py - cy) - hy + rad;
  const ox = qx > 0 ? qx : 0;
  const oy = qy > 0 ? qy : 0;
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - rad;
}

function drawRoundedRect(buf, W, H, x, y, w, h, radius, fillRgb, fillAlpha, borderRgb = null, borderAlpha = 0, borderW = 1) {
  const rad = Math.min(radius, w / 2, h / 2);
  const cx = x + w / 2;
  const cy = y + h / 2;
  const hx = w / 2;
  const hy = h / 2;
  const x0 = Math.max(0, Math.floor(x - borderW - 1));
  const y0 = Math.max(0, Math.floor(y - borderW - 1));
  const x1 = Math.min(W, Math.ceil(x + w + borderW + 1));
  const y1 = Math.min(H, Math.ceil(y + h + borderW + 1));

  for (let py = y0; py < y1; py += 1) {
    for (let px = x0; px < x1; px += 1) {
      const d = sdfRoundRect(px + 0.5, py + 0.5, cx, cy, hx, hy, rad);
      if (d > borderW + 1) continue;
      if (fillRgb && fillAlpha > 0 && d < 0.75) {
        const cov = clamp(0.75 - d, 0, 1);
        blendPixel(buf, W, H, px, py, fillRgb[0], fillRgb[1], fillRgb[2], fillAlpha * cov);
      }
      if (borderRgb && borderAlpha > 0) {
        const bd = Math.abs(d) - borderW * 0.5;
        if (bd < 0.85) {
          const cov = clamp(0.85 - bd, 0, 1);
          blendPixel(buf, W, H, px, py, borderRgb[0], borderRgb[1], borderRgb[2], borderAlpha * cov);
        }
      }
    }
  }
}

function drawCircleClipped(buf, W, H, clip, cx, cy, radius, rgb, alpha) {
  if (radius <= 0.1 || alpha <= 0.002) return;
  const x0 = Math.max(clip.x0, Math.floor(cx - radius - 1.5));
  const y0 = Math.max(clip.y0, Math.floor(cy - radius - 1.5));
  const x1 = Math.min(clip.x1, Math.ceil(cx + radius + 1.5));
  const y1 = Math.min(clip.y1, Math.ceil(cy + radius + 1.5));
  const [r, g, b] = rgb;
  for (let py = y0; py < y1; py += 1) {
    const dy = py + 0.5 - cy;
    const dy2 = dy * dy;
    for (let px = x0; px < x1; px += 1) {
      const dx = px + 0.5 - cx;
      const d = Math.sqrt(dx * dx + dy2) - radius;
      if (d < 0.75) {
        const cov = d <= -0.75 ? 1 : clamp(0.5 - d / 1.5, 0, 1);
        blendPixel(buf, W, H, px, py, r, g, b, alpha * cov);
      }
    }
  }
}

function drawSoftGlowClipped(buf, W, H, clip, cx, cy, radius, rgb, alpha, power = 1.8) {
  if (radius <= 0.5 || alpha <= 0.002) return;
  const x0 = Math.max(clip.x0, Math.floor(cx - radius));
  const y0 = Math.max(clip.y0, Math.floor(cy - radius));
  const x1 = Math.min(clip.x1, Math.ceil(cx + radius));
  const y1 = Math.min(clip.y1, Math.ceil(cy + radius));
  const [r, g, b] = rgb;
  const invR = 1 / radius;
  for (let py = y0; py < y1; py += 1) {
    const dy = py + 0.5 - cy;
    const dy2 = dy * dy;
    for (let px = x0; px < x1; px += 1) {
      const dx = px + 0.5 - cx;
      const dist = Math.sqrt(dx * dx + dy2);
      if (dist >= radius) continue;
      const t = 1 - dist * invR;
      const a = alpha * Math.pow(t, power);
      blendPixel(buf, W, H, px, py, r, g, b, a);
    }
  }
}

function drawRingClipped(buf, W, H, clip, cx, cy, radius, thickness, rgb, alpha) {
  if (radius <= 0.1 || thickness <= 0.05 || alpha <= 0.002) return;
  const half = thickness * 0.5;
  const outer = radius + half + 1.5;
  const inner = Math.max(0, radius - half - 1.5);
  const inner2 = inner * inner;
  const x0 = Math.max(clip.x0, Math.floor(cx - outer));
  const y0 = Math.max(clip.y0, Math.floor(cy - outer));
  const x1 = Math.min(clip.x1, Math.ceil(cx + outer));
  const y1 = Math.min(clip.y1, Math.ceil(cy + outer));
  const [r, g, b] = rgb;
  for (let py = y0; py < y1; py += 1) {
    const dy = py + 0.5 - cy;
    const dy2 = dy * dy;
    for (let px = x0; px < x1; px += 1) {
      const dx = px + 0.5 - cx;
      const d2 = dx * dx + dy2;
      if (d2 < inner2) continue;
      const d = Math.abs(Math.sqrt(d2) - radius) - half;
      if (d < 0.75) {
        const cov = d <= -0.75 ? 1 : clamp(0.5 - d / 1.5, 0, 1);
        blendPixel(buf, W, H, px, py, r, g, b, alpha * cov);
      }
    }
  }
}

function drawDashedRingClipped(buf, W, H, clip, cx, cy, radius, thickness, rgb, alpha, segments = 20) {
  if (radius <= 0.5 || alpha <= 0.002) return;
  const half = thickness * 0.5;
  const outer = radius + half + 1.5;
  const inner = Math.max(0, radius - half - 1.5);
  const inner2 = inner * inner;
  const x0 = Math.max(clip.x0, Math.floor(cx - outer));
  const y0 = Math.max(clip.y0, Math.floor(cy - outer));
  const x1 = Math.min(clip.x1, Math.ceil(cx + outer));
  const y1 = Math.min(clip.y1, Math.ceil(cy + outer));
  const [r, g, b] = rgb;
  const step = segments / (Math.PI * 2);
  for (let py = y0; py < y1; py += 1) {
    const dy = py + 0.5 - cy;
    const dy2 = dy * dy;
    for (let px = x0; px < x1; px += 1) {
      const dx = px + 0.5 - cx;
      const d2 = dx * dx + dy2;
      if (d2 < inner2) continue;
      const d = Math.abs(Math.sqrt(d2) - radius) - half;
      if (d >= 0.75) continue;
      const ang = Math.atan2(dy, dx) + Math.PI;
      if (((ang * step) % 1) > 0.58) continue;
      const cov = d <= -0.75 ? 1 : clamp(0.5 - d / 1.5, 0, 1);
      blendPixel(buf, W, H, px, py, r, g, b, alpha * cov);
    }
  }
}

function drawLineClipped(buf, W, H, clip, x1, y1, x2, y2, thickness, rgb, alpha) {
  if (alpha <= 0.002) return;
  const half = thickness * 0.5;
  const pad = half + 1.5;
  const minX = Math.max(clip.x0, Math.floor(Math.min(x1, x2) - pad));
  const minY = Math.max(clip.y0, Math.floor(Math.min(y1, y2) - pad));
  const maxX = Math.min(clip.x1, Math.ceil(Math.max(x1, x2) + pad));
  const maxY = Math.min(clip.y1, Math.ceil(Math.max(y1, y2) + pad));
  const vx = x2 - x1;
  const vy = y2 - y1;
  const len2 = vx * vx + vy * vy;
  if (len2 < 0.0001) return;
  const invLen2 = 1 / len2;
  const [r, g, b] = rgb;
  for (let py = minY; py < maxY; py += 1) {
    const wy = py + 0.5 - y1;
    for (let px = minX; px < maxX; px += 1) {
      const wx = px + 0.5 - x1;
      let t = (wx * vx + wy * vy) * invLen2;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const dx = wx - t * vx;
      const dy = wy - t * vy;
      const d = Math.sqrt(dx * dx + dy * dy) - half;
      if (d < 0.75) {
        const cov = d <= -0.75 ? 1 : clamp(0.5 - d / 1.5, 0, 1);
        blendPixel(buf, W, H, px, py, r, g, b, alpha * cov);
      }
    }
  }
}

function drawDashedLineClipped(buf, W, H, clip, x1, y1, x2, y2, thickness, dashLen, gapLen, rgb, alpha) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 1) return;
  const ux = dx / len;
  const uy = dy / len;
  const stride = dashLen + gapLen;
  for (let dist = 0; dist < len; dist += stride) {
    const end = Math.min(len, dist + dashLen);
    drawLineClipped(buf, W, H, clip, x1 + ux * dist, y1 + uy * dist, x1 + ux * end, y1 + uy * end, thickness, rgb, alpha);
  }
}

/**
 * Draw translucent radial FOV sightline cone facing `screenAngleRad` (screen +Y is down).
 */
function drawFovConeClipped(buf, W, H, clip, cx, cy, angleRad, halfSpreadRad, range, rgb, alpha) {
  if (range <= 2 || alpha <= 0.002) return;
  const x0 = Math.max(clip.x0, Math.floor(cx - range));
  const y0 = Math.max(clip.y0, Math.floor(cy - range));
  const x1 = Math.min(clip.x1, Math.ceil(cx + range));
  const y1 = Math.min(clip.y1, Math.ceil(cy + range));
  const fx = Math.cos(angleRad);
  const fy = Math.sin(angleRad);
  const cosLimit = Math.cos(halfSpreadRad);
  const cosFeather = Math.cos(halfSpreadRad + 0.08);
  const invRange = 1 / range;
  const [r, g, b] = rgb;

  for (let py = y0; py < y1; py += 1) {
    const dy = py + 0.5 - cy;
    const dy2 = dy * dy;
    for (let px = x0; px < x1; px += 1) {
      const dx = px + 0.5 - cx;
      const d2 = dx * dx + dy2;
      if (d2 < 9 || d2 > range * range) continue;
      const dist = Math.sqrt(d2);
      const dot = (dx * fx + dy * fy) / dist;
      if (dot < cosFeather) continue;
      const edgeCov = dot >= cosLimit ? 1 : (dot - cosFeather) / Math.max(0.001, cosLimit - cosFeather);
      const falloff = Math.pow(1 - dist * invRange, 1.55);
      blendPixel(buf, W, H, px, py, r, g, b, alpha * edgeCov * falloff);
    }
  }
}

function drawArcClipped(buf, W, H, clip, cx, cy, radius, thickness, frac, rgb, alpha) {
  const f = clamp(frac, 0, 1);
  if (f <= 0.01 || alpha <= 0.002) return;
  const half = thickness * 0.5;
  const outer = radius + half + 1.5;
  const inner = Math.max(0, radius - half - 1.5);
  const inner2 = inner * inner;
  const x0 = Math.max(clip.x0, Math.floor(cx - outer));
  const y0 = Math.max(clip.y0, Math.floor(cy - outer));
  const x1 = Math.min(clip.x1, Math.ceil(cx + outer));
  const y1 = Math.min(clip.y1, Math.ceil(cy + outer));
  const maxAng = f * Math.PI * 2;
  const [r, g, b] = rgb;

  for (let py = y0; py < y1; py += 1) {
    const dy = py + 0.5 - cy;
    const dy2 = dy * dy;
    for (let px = x0; px < x1; px += 1) {
      const dx = px + 0.5 - cx;
      const d2 = dx * dx + dy2;
      if (d2 < inner2) continue;
      const d = Math.abs(Math.sqrt(d2) - radius) - half;
      if (d >= 0.75) continue;
      // Start at 12 o'clock (-PI/2) and sweep clockwise.
      let ang = Math.atan2(dy, dx) + Math.PI / 2;
      if (ang < 0) ang += Math.PI * 2;
      if (ang > maxAng) continue;
      const cov = d <= -0.75 ? 1 : clamp(0.5 - d / 1.5, 0, 1);
      blendPixel(buf, W, H, px, py, r, g, b, alpha * cov);
    }
  }
}

function drawDiamondClipped(buf, W, H, clip, cx, cy, halfSize, rgb, alpha) {
  const x0 = Math.max(clip.x0, Math.floor(cx - halfSize - 1.5));
  const y0 = Math.max(clip.y0, Math.floor(cy - halfSize - 1.5));
  const x1 = Math.min(clip.x1, Math.ceil(cx + halfSize + 1.5));
  const y1 = Math.min(clip.y1, Math.ceil(cy + halfSize + 1.5));
  const [r, g, b] = rgb;
  for (let py = y0; py < y1; py += 1) {
    const ady = Math.abs(py + 0.5 - cy);
    for (let px = x0; px < x1; px += 1) {
      const adx = Math.abs(px + 0.5 - cx);
      const d = adx + ady - halfSize;
      if (d < 0.75) {
        const cov = d <= -0.75 ? 1 : clamp(0.5 - d / 1.5, 0, 1);
        blendPixel(buf, W, H, px, py, r, g, b, alpha * cov);
      }
    }
  }
}

function drawFilledTriangleClipped(buf, W, H, clip, x0, y0, x1, y1, x2, y2, rgb, alpha) {
  const minX = Math.max(clip.x0, Math.floor(Math.min(x0, x1, x2) - 1));
  const minY = Math.max(clip.y0, Math.floor(Math.min(y0, y1, y2) - 1));
  const maxX = Math.min(clip.x1, Math.ceil(Math.max(x0, x1, x2) + 1));
  const maxY = Math.min(clip.y1, Math.ceil(Math.max(y0, y1, y2) + 1));
  const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
  if (Math.abs(area) < 0.01) return;
  const sign = area > 0 ? 1 : -1;
  const [r, g, b] = rgb;
  for (let py = minY; py < maxY; py += 1) {
    const qy = py + 0.5;
    for (let px = minX; px < maxX; px += 1) {
      const qx = px + 0.5;
      const e0 = ((x1 - x0) * (qy - y0) - (y1 - y0) * (qx - x0)) * sign;
      const e1 = ((x2 - x1) * (qy - y1) - (y2 - y1) * (qx - x1)) * sign;
      const e2 = ((x0 - x2) * (qy - y2) - (y0 - y2) * (qx - x2)) * sign;
      if (e0 >= -0.35 && e1 >= -0.35 && e2 >= -0.35) {
        blendPixel(buf, W, H, px, py, r, g, b, alpha);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Radar Image Pre-Decode (via FFmpeg rawvideo pipe)
// ---------------------------------------------------------------------------

/**
 * Decode a local radar PNG into an exact `size x size` RGBA Buffer via FFmpeg.
 * Zero extra npm packages required. Returns `null` if unavailable or decoding fails.
 */
function decodeRadarPngRgba(pngPath, size, ffmpegPath) {
  if (!pngPath || !ffmpegPath) return Promise.resolve(null);
  try {
    if (!fs.statSync(pngPath).isFile()) return Promise.resolve(null);
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const expected = size * size * 4;
    execFile(
      ffmpegPath,
      [
        '-v', 'error',
        '-i', pngPath,
        '-vf', `scale=${size}:${size}:flags=lanczos`,
        '-frames:v', '1',
        '-f', 'rawvideo',
        '-pix_fmt', 'rgba',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: Math.max(expected * 2, 16 * 1024 * 1024), timeout: 15000, windowsHide: true },
      (err, stdout) => {
        if (err || !Buffer.isBuffer(stdout) || stdout.length < expected) {
          resolve(null);
          return;
        }
        resolve(stdout.subarray(0, expected));
      }
    );
  });
}

// ---------------------------------------------------------------------------
// Timeline, Scoreboard & Player State Indexing
// ---------------------------------------------------------------------------

/**
 * Infer whether a specific round's live CT/T sides are swapped relative to end-of-match rosters.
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

function flipTeam(t) {
  if (t === 'CT') return 'T';
  if (t === 'T') return 'CT';
  return 'UNKNOWN';
}

/**
 * Compute accurate live CT/T score entering `roundNum` aligned to that round's actual sides.
 */
function computeScoreEnteringRound(parsedDemo, roundNum, currentRoundLiveTeamMap) {
  const rounds = Array.isArray(parsedDemo?.rounds) ? parsedDemo.rounds : [];
  const allKills = Array.isArray(parsedDemo?.kills) ? parsedDemo.kills : [];
  const players = Array.isArray(parsedDemo?.players) ? parsedDemo.players : [];
  if (rounds.length === 0) return { ct: 0, t: 0 };

  const endTeamBySid = new Map();
  for (const p of players) {
    if (p?.steamId && (p.team === 'CT' || p.team === 'T')) {
      endTeamBySid.set(p.steamId, p.team);
    }
  }

  let curSwapped = false;
  if (currentRoundLiveTeamMap && currentRoundLiveTeamMap.size > 0) {
    let same = 0;
    let sw = 0;
    for (const [sid, liveTeam] of currentRoundLiveTeamMap) {
      const endT = endTeamBySid.get(sid);
      if (endT === 'CT' || endT === 'T') {
        if (endT === liveTeam) same += 1;
        else sw += 1;
      }
    }
    curSwapped = sw > same;
  } else {
    const curKills = allKills.filter((k) => k.roundNum === roundNum);
    curSwapped = isRoundSwapped(curKills, endTeamBySid);
  }

  let endCt = 0;
  let endT = 0;
  for (const r of rounds) {
    if (!r || r.isWarmup || r.roundNum >= roundNum) continue;
    const w = normalizeTeamLabel(r.winnerTeam);
    if (w !== 'CT' && w !== 'T') continue;
    const rk = allKills.filter((k) => k.roundNum === r.roundNum);
    const sw = isRoundSwapped(rk, endTeamBySid);
    const endWinner = sw ? flipTeam(w) : w;
    if (endWinner === 'CT') endCt += 1;
    else if (endWinner === 'T') endT += 1;
  }
  return curSwapped ? { ct: endT, t: endCt } : { ct: endCt, t: endT };
}

/**
 * Group tick rows cleanly into per-player sorted timelines for fast binary/linear interpolation.
 */
function buildTickIndex(ticksData, clip, parsedDemo) {
  const rows = Array.isArray(ticksData?.rows) ? ticksData.rows : [];
  /** @type {Map<string, { steamId: string, name: string, team: string, samples: object[] }>} */
  const byPlayer = new Map();
  const samplePoints = [];
  const tickSet = new Set();
  const liveTeamMap = new Map();

  for (const row of rows) {
    const sid = row?.steamid || row?.steamId;
    if (!sid) continue;
    const team = normalizeTeamLabel(row.team_num ?? row.team);
    if (team === 'CT' || team === 'T') liveTeamMap.set(sid, team);
    const tick = Number(row.tick) || 0;
    tickSet.add(tick);
    if (!byPlayer.has(sid)) {
      byPlayer.set(sid, {
        steamId: sid,
        name: String(row.name || sid),
        team,
        samples: [],
      });
    }
    const entry = byPlayer.get(sid);
    if (row.name) entry.name = String(row.name);
    if (team === 'CT' || team === 'T') entry.team = team;
    const x = Number.isFinite(row.X) ? row.X : null;
    const y = Number.isFinite(row.Y) ? row.Y : null;
    const z = Number.isFinite(row.Z) ? row.Z : 0;
    if (x !== null && y !== null && row.is_alive !== false) {
      samplePoints.push({ x, y, z });
    }
    entry.samples.push({
      tick,
      x,
      y,
      z,
      yaw: Number.isFinite(row.yaw) ? row.yaw : 0,
      health: Number.isFinite(row.health) ? Math.max(0, Math.min(100, row.health)) : 0,
      isAlive: Boolean(row.is_alive) && (Number(row.health) || 0) > 0,
      weapon: row.active_weapon_name || null,
      flashDuration: Number.isFinite(row.flash_duration) ? row.flash_duration : 0,
      armor: Number.isFinite(row.armor_value) ? row.armor_value : 0,
      hasDefuser: Boolean(row.has_defuser),
      hasHelmet: Boolean(row.has_helmet),
      isScoped: Boolean(row.is_scoped),
      duckAmount: Number.isFinite(row.duck_amount) ? row.duck_amount : 0,
      team,
    });
  }

  for (const p of byPlayer.values()) {
    p.samples.sort((a, b) => a.tick - b.tick);
  }

  // Fallback player list from parsedDemo.players if ticksData wasn't supplied (e.g. unit test buildAssOverlay).
  if (byPlayer.size === 0 && Array.isArray(parsedDemo?.players)) {
    const roundKills = (parsedDemo.kills || []).filter((k) => k.roundNum === clip.roundNum);
    const endTeamBySid = new Map();
    for (const p of parsedDemo.players) endTeamBySid.set(p.steamId, p.team);
    const sw = isRoundSwapped(roundKills, endTeamBySid);
    for (const p of parsedDemo.players) {
      const t = sw ? flipTeam(p.team) : p.team;
      byPlayer.set(p.steamId, {
        steamId: p.steamId,
        name: p.name || p.steamId,
        team: t,
        samples: [],
      });
      if (t === 'CT' || t === 'T') liveTeamMap.set(p.steamId, t);
    }
  }

  const ticks = [...tickSet].sort((a, b) => a - b);
  return { byPlayer, ticks, samplePoints, liveTeamMap };
}

function applyKillDeathsToSnapshot(snap, clipKills, curTick) {
  let deadSet = null;
  for (const k of clipKills) {
    if (k.tick <= curTick && k.victimSteamId) {
      if (!deadSet) deadSet = new Set();
      deadSet.add(k.victimSteamId);
    }
  }
  if (!deadSet) return snap;
  for (const p of snap) {
    if (deadSet.has(p.steamId)) {
      p.isAlive = false;
      p.health = 0;
    }
  }
  return snap;
}

/**
 * Sample a player's smoothly interpolated state at fractional tick `curTick`.
 */
function samplePlayerAtTick(playerEntry, curTick) {
  const s = playerEntry.samples;
  if (!s || s.length === 0) {
    return {
      steamId: playerEntry.steamId,
      name: playerEntry.name,
      team: playerEntry.team,
      x: null,
      y: null,
      z: 0,
      yaw: 0,
      health: 100,
      isAlive: true,
      weapon: null,
      flashDuration: 0,
      armor: 0,
      hasDefuser: false,
      hasHelmet: false,
      isScoped: false,
    };
  }
  if (curTick <= s[0].tick) return { steamId: playerEntry.steamId, name: playerEntry.name, ...s[0] };
  const last = s[s.length - 1];
  if (curTick >= last.tick) return { steamId: playerEntry.steamId, name: playerEntry.name, ...last };

  let lo = 0;
  let hi = s.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (s[mid].tick <= curTick) lo = mid;
    else hi = mid;
  }
  const a = s[lo];
  const b = s[hi];
  const span = Math.max(1, b.tick - a.tick);
  const t = clamp((curTick - a.tick) / span, 0, 1);

  const canLerpPos = a.x !== null && a.y !== null && b.x !== null && b.y !== null && Math.hypot(b.x - a.x, b.y - a.y) < 420;
  const x = canLerpPos ? lerp(a.x, b.x, t) : (t < 0.5 ? a.x : b.x);
  const y = canLerpPos ? lerp(a.y, b.y, t) : (t < 0.5 ? a.y : b.y);
  const z = canLerpPos ? lerp(a.z, b.z, t) : (t < 0.5 ? a.z : b.z);
  const yaw = lerpAngleDeg(a.yaw, b.yaw, t);
  const alive = t < 0.99 ? a.isAlive : b.isAlive;
  const src = t < 0.5 ? a : b;

  return {
    steamId: playerEntry.steamId,
    name: playerEntry.name,
    team: src.team || playerEntry.team,
    x,
    y,
    z,
    yaw,
    health: Math.round(lerp(a.health, b.health, t < 0.95 ? 0 : 1)),
    isAlive: alive,
    weapon: src.weapon,
    flashDuration: Math.max(0, lerp(a.flashDuration, b.flashDuration, t)),
    armor: src.armor,
    hasDefuser: src.hasDefuser,
    hasHelmet: src.hasHelmet,
    isScoped: src.isScoped,
  };
}

/**
 * Resolve all kills relevant to `clip` (preferring all round kills inside window so killfeed
 * and dead markers are complete; falling back to `clip.kills`).
 */
function resolveClipKills(parsedDemo, clip) {
  const round = (parsedDemo?.rounds || []).find((r) => r.roundNum === clip.roundNum);
  const allKills = Array.isArray(parsedDemo?.kills) ? parsedDemo.kills : [];
  const startMin = round ? round.startTick : clip.startTick - 640;
  const windowKills = allKills.filter(
    (k) =>
      k &&
      k.roundNum === clip.roundNum &&
      k.tick >= startMin &&
      k.tick <= clip.endTick
  );
  if (windowKills.length > 0) {
    return [...windowKills].sort((a, b) => a.tick - b.tick);
  }
  return Array.isArray(clip?.kills) ? [...clip.kills].sort((a, b) => a.tick - b.tick) : [];
}

function buildSpotlightKillSet(clip) {
  const set = new Set();
  for (const k of clip?.kills || []) {
    if (k && Number.isFinite(k.tick)) set.add(`${k.tick}:${k.victimSteamId || k.victimName || ''}`);
  }
  return set;
}

function isSpotlightKill(kill, clip, spotlightSet) {
  if (!kill) return false;
  if (spotlightSet.has(`${kill.tick}:${kill.victimSteamId || kill.victimName || ''}`)) return true;
  if (clip?.playerSteamId && kill.attackerSteamId === clip.playerSteamId && !kill.isTeamKill && !kill.isSuicide) {
    return true;
  }
  return false;
}

function formatKillBadges(kill) {
  const badges = [];
  if (kill.headshot) badges.push(['HS', PALETTE.gold]);
  if (kill.wallbang) badges.push(['WB', PALETTE.orange]);
  if (kill.noscope) badges.push(['NS', PALETTE.ctBright]);
  if (kill.thrusmoke) badges.push(['SMK', PALETTE.smoke]);
  if (kill.airborne) badges.push(['AIR', PALETTE.ctBright]);
  if (kill.attackerblind) badges.push(['BLD', PALETTE.white]);
  return badges;
}

function resolveBombStateAtTick(bombEvents, curTick, tickrate) {
  let planted = null;
  let defused = null;
  let exploded = null;
  for (const ev of bombEvents || []) {
    if (!ev || ev.tick > curTick) continue;
    if (ev.type === 'planted') planted = ev;
    else if (ev.type === 'defused') defused = ev;
    else if (ev.type === 'exploded') exploded = ev;
  }
  if (!planted) return { status: 'none', event: null, remainingSec: null };
  if (exploded && exploded.tick >= planted.tick) return { status: 'exploded', event: exploded, remainingSec: 0 };
  if (defused && defused.tick >= planted.tick) return { status: 'defused', event: defused, remainingSec: 0 };
  const elapsed = (curTick - planted.tick) / tickrate;
  const remaining = Math.max(0, 40 - elapsed);
  return { status: 'planted', event: planted, remainingSec: remaining, elapsedSec: elapsed };
}

function pickActiveLevel(players, mapMeta, hasLowerImage, spotlightSteamId) {
  if (!hasLowerImage || typeof mapMeta?.lowerAltitude !== 'number') return 'upper';
  const spotlight = players.find((p) => p.steamId === spotlightSteamId && p.isAlive && p.x !== null);
  if (spotlight) {
    return spotlight.z < mapMeta.lowerAltitude ? 'lower' : 'upper';
  }
  let lowerCount = 0;
  let upperCount = 0;
  for (const p of players) {
    if (!p.isAlive || p.x === null) continue;
    if (p.z < mapMeta.lowerAltitude) lowerCount += 1;
    else upperCount += 1;
  }
  return lowerCount > upperCount ? 'lower' : 'upper';
}

// ---------------------------------------------------------------------------
// Static Broadcast Canvas Builder
// ---------------------------------------------------------------------------

/**
 * Draw the square tactical radar viewport (grid, concentric rings, toned radar PNG or
 * schematic fallback, bombsite A/B markers, inner vignette, and corner L-brackets).
 */
function drawRadarViewportBackground(
  buf,
  W,
  H,
  radar,
  u,
  radarRgba,
  mapMeta,
  samplePoints,
  projector,
  level = 'upper',
  { drawCornerPills = true, fillBase = false } = {},
) {
  const rx = radar.x;
  const ry = radar.y;
  const rs = radar.size;
  if (fillBase) {
    fillRect(buf, W, H, rx, ry, rs, rs, PALETTE.radarBg, 1);
    drawRoundedRect(buf, W, H, rx, ry, rs, rs, Math.round(6 * u), null, 0, PALETTE.panelBorder, 0.95, 1.5);
  }
  const clip = { x0: rx + 1, y0: ry + 1, x1: rx + rs - 1, y1: ry + rs - 1 };

  // Concentric blueprint rings & subtle coordinate grid inside radar viewport.
  const rcx = rx + rs / 2;
  const rcy = ry + rs / 2;
  const minorStep = rs / 16;
  for (let i = 1; i < 16; i += 1) {
    const posX = Math.round(rx + i * minorStep);
    const posY = Math.round(ry + i * minorStep);
    const isMajor = i % 4 === 0;
    const col = isMajor ? PALETTE.radarGridMajor : PALETTE.radarGridMinor;
    const al = isMajor ? 0.55 : 0.35;
    fillRect(buf, W, H, posX, ry + 1, 1, rs - 2, col, al);
    fillRect(buf, W, H, rx + 1, posY, rs - 2, 1, col, al);
  }
  drawRingClipped(buf, W, H, clip, rcx, rcy, rs * 0.22, 1, PALETTE.radarRing, 0.26);
  drawRingClipped(buf, W, H, clip, rcx, rcy, rs * 0.36, 1, PALETTE.radarRing, 0.22);
  drawDashedRingClipped(buf, W, H, clip, rcx, rcy, rs * 0.46, 1, PALETTE.radarRing, 0.24, 48);

  // Cardinal tick marks around bezel.
  const tickLen = Math.round(6 * u);
  for (let i = 1; i < 8; i += 1) {
    const p = i / 8;
    const px = Math.round(rx + p * rs);
    const py = Math.round(ry + p * rs);
    const tColor = i === 4 ? PALETTE.muted : PALETTE.panelBorder;
    fillRect(buf, W, H, px, ry + 1, 1, tickLen, tColor, 0.6);
    fillRect(buf, W, H, px, ry + rs - tickLen - 1, 1, tickLen, tColor, 0.6);
    fillRect(buf, W, H, rx + 1, py, tickLen, 1, tColor, 0.6);
    fillRect(buf, W, H, rx + rs - tickLen - 1, py, tickLen, 1, tColor, 0.6);
  }

  // Real radar PNG (alpha-blended over tactical grid with subtle dark silhouette drop + toning)
  // OR schematic density silhouette heatmap if no PNG exists.
  if (radarRgba && radarRgba.length >= rs * rs * 4) {
    // Pass A: subtle soft shadow offset beneath opaque map islands for crisp depth.
    const shOff = Math.max(1, Math.round(3 * u));
    for (let y = 0; y < rs; y += 1) {
      const dstY = ry + y + shOff;
      if (dstY <= ry || dstY >= ry + rs - 1) continue;
      for (let x = 0; x < rs; x += 1) {
        const dstX = rx + x + shOff;
        if (dstX <= rx || dstX >= rx + rs - 1) continue;
        const sa = radarRgba[(y * rs + x) * 4 + 3];
        if (sa > 90) {
          blendPixel(buf, W, H, dstX, dstY, 0, 0, 0, 0.42 * (sa / 255));
        }
      }
    }
    // Pass B: blend toned PNG itself (slightly desaturated/cooled so CT blue & T amber pop!).
    for (let y = 0; y < rs; y += 1) {
      const dstY = ry + y;
      if (dstY <= ry || dstY >= ry + rs - 1) continue;
      for (let x = 0; x < rs; x += 1) {
        const dstX = rx + x;
        if (dstX <= rx || dstX >= rx + rs - 1) continue;
        const si = (y * rs + x) * 4;
        const sa = radarRgba[si + 3] / 255;
        if (sa < 0.06) continue;
        const sr = radarRgba[si];
        const sg = radarRgba[si + 1];
        const sb = radarRgba[si + 2];
        // Broadcast toning: preserve warm orange bombsite outlines, calm loud greens, keep slate maps vivid.
        const isWarmOutline = sr > 155 && sr > sg + 25 && sr > sb + 40;
        const tr = isWarmOutline ? Math.min(255, sr * 1.08) : sr * 0.80 + 16;
        const tg = isWarmOutline ? Math.min(255, sg * 1.05) : sg * 0.80 + 20;
        const tb = isWarmOutline ? sb * 0.9 : sb * 0.80 + 26;
        blendPixel(buf, W, H, dstX, dstY, tr, tg, tb, sa * 0.94);
      }
    }
  } else {
    // Schematic fallback: render traversed player corridors as a subtle slate-teal blueprint glow.
    if (Array.isArray(samplePoints) && samplePoints.length > 0) {
      const stride = Math.max(1, Math.floor(samplePoints.length / 260));
      const rGlow = Math.max(8, Math.round(22 * u));
      for (let i = 0; i < samplePoints.length; i += stride) {
        const p = samplePoints[i];
        const sp = projector.project(p.x, p.y, p.z || 0);
        drawSoftGlowClipped(buf, W, H, clip, sp.x, sp.y, rGlow, [38, 62, 92], 0.09, 1.5);
      }
    }
  }

  // Bombsite A / B tactical zone markers (respect multi-level deck assignment).
  if (mapMeta?.bombSites) {
    for (const key of ['A', 'B']) {
      const site = mapMeta.bombSites[key];
      if (!site || !Number.isFinite(site.x) || !Number.isFinite(site.y)) continue;
      if (site.level && site.level !== level) continue;
      const pt = projector.project(site.x, site.y, site.z || 0);
      const zoneR = clamp(projector.worldUnitsToPx(150), 10 * u, 32 * u);
      drawSoftGlowClipped(buf, W, H, clip, pt.x, pt.y, zoneR * 1.4, PALETTE.orange, 0.10, 2.0);
      if (!radarRgba) {
        drawDashedRingClipped(buf, W, H, clip, pt.x, pt.y, zoneR, Math.max(1, 1.5 * u), PALETTE.orange, 0.65, 14);
      }
    }
  }

  // Subtle inner edge vignette inside radar box.
  const vigDepth = Math.max(10, Math.round(28 * u));
  for (let y = ry + 1; y < ry + rs - 1; y += 1) {
    const dyEdge = Math.min(y - ry, ry + rs - 1 - y);
    for (let x = rx + 1; x < rx + rs - 1; x += 1) {
      const dxEdge = Math.min(x - rx, rx + rs - 1 - x);
      const d = Math.min(dxEdge, dyEdge);
      if (d < vigDepth) {
        const a = Math.pow(1 - d / vigDepth, 2) * 0.42;
        blendPixel(buf, W, H, x, y, 5, 8, 14, a);
      }
    }
  }

  // Corner L-brackets on radar frame for razor-sharp tactical look.
  const brLen = Math.max(8, Math.round(16 * u));
  const brCol = PALETTE.gold;
  for (const [cx, cy, dx, dy] of [
    [rx, ry, 1, 1],
    [rx + rs, ry, -1, 1],
    [rx, ry + rs, 1, -1],
    [rx + rs, ry + rs, -1, -1],
  ]) {
    fillRect(buf, W, H, dx > 0 ? cx : cx - brLen, cy - (dy > 0 ? 0 : 2), brLen, 2, brCol, 0.72);
    fillRect(buf, W, H, cx - (dx > 0 ? 0 : 2), dy > 0 ? cy : cy - brLen, 2, brLen, brCol, 0.72);
  }

  // Subtle radar corner HUD badge pills (bottom-left level tag, top-left alive pill).
  if (drawCornerPills) {
    drawRoundedRect(buf, W, H, rx + Math.round(10 * u), ry + Math.round(10 * u), Math.round(132 * u), Math.round(24 * u), Math.round(6 * u), [10, 14, 21], 0.78, PALETTE.panelBorder, 0.7, 1);
    drawRoundedRect(buf, W, H, rx + Math.round(10 * u), ry + rs - Math.round(32 * u), Math.round(126 * u), Math.round(22 * u), Math.round(6 * u), [10, 14, 21], 0.78, PALETTE.panelBorder, 0.7, 1);
  }
}

function buildStaticBackground(layout, radarRgba, mapMeta, samplePoints, projector, level = 'upper') {
  const { width: W, height: H, radar, spotlight, roster, killfeed, scrubber } = layout;
  const buf = Buffer.alloc(W * H * 4);

  // 1. Subtle vertical obsidian gradient + subtle right radial vignette.
  for (let y = 0; y < H; y += 1) {
    const ty = y / Math.max(1, H - 1);
    const br = lerp(PALETTE.bgTop[0], PALETTE.bgBottom[0], ty);
    const bg = lerp(PALETTE.bgTop[1], PALETTE.bgBottom[1], ty);
    const bb = lerp(PALETTE.bgTop[2], PALETTE.bgBottom[2], ty);
    let idx = y * W * 4;
    for (let x = 0; x < W; x += 1) {
      const dx = (x - W * 0.35) / W;
      const dy = (y - H * 0.48) / H;
      const glow = Math.max(0, 1 - (dx * dx * 2.2 + dy * dy * 2.6)) * 5;
      buf[idx] = clamp((br + glow * 0.6) | 0, 0, 255);
      buf[idx + 1] = clamp((bg + glow * 0.8) | 0, 0, 255);
      buf[idx + 2] = clamp((bb + glow * 1.3) | 0, 0, 255);
      buf[idx + 3] = 255;
      idx += 4;
    }
  }

  // 2. Top header bar & hairline divider.
  fillRect(buf, W, H, 0, 0, W, layout.headerH, [14, 18, 26], 0.96);
  fillRect(buf, W, H, 0, layout.headerH - 1, W, 1, PALETTE.panelBorder, 0.9);
  // Subtle spotlight accent stripe left side of header.
  fillRect(buf, W, H, layout.pad, Math.round(11 * layout.sy), Math.max(3, Math.round(4 * layout.u)), layout.headerH - Math.round(22 * layout.sy), PALETTE.gold, 0.95);
  // Center scoreboard pill backdrop.
  const sbW = Math.round(316 * layout.sx);
  const sbH = Math.round(36 * layout.sy);
  const sbX = Math.round((W - sbW) / 2);
  const sbY = Math.round((layout.headerH - sbH) / 2);
  drawRoundedRect(buf, W, H, sbX, sbY, sbW, sbH, Math.round(8 * layout.u), [22, 28, 40], 0.95, PALETTE.panelBorder, 0.9, 1);

  // 3. Tactical Radar Viewport frame + contents.
  const radarRad = Math.round(12 * layout.u);
  drawRoundedRect(buf, W, H, radar.x - 1, radar.y - 1, radar.size + 2, radar.size + 2, radarRad + 1, PALETTE.radarBg, 1, PALETTE.panelBorder, 1, 1.2);
  drawRadarViewportBackground(buf, W, H, radar, layout.u, radarRgba, mapMeta, samplePoints, projector, level, { drawCornerPills: true });

  // 4. Right Sidebar Cards (Spotlight, Live Teams Roster, Live Killfeed).
  const cardRad = Math.round(10 * layout.u);
  drawRoundedRect(buf, W, H, spotlight.x, spotlight.y, spotlight.w, spotlight.h, cardRad, PALETTE.panelBg, 0.96, PALETTE.panelBorder, 0.9, 1);
  drawRoundedRect(buf, W, H, roster.x, roster.y, roster.w, roster.h, cardRad, PALETTE.panelBg, 0.96, PALETTE.panelBorder, 0.9, 1);
  drawRoundedRect(buf, W, H, killfeed.x, killfeed.y, killfeed.w, killfeed.h, cardRad, PALETTE.panelBg, 0.96, PALETTE.panelBorder, 0.9, 1);

  // Roster card header tint + vertical divider.
  fillRect(buf, W, H, roster.x + 1, roster.y + roster.headH, roster.w - 2, 1, PALETTE.panelBorderSoft, 1);
  fillRect(buf, W, H, Math.round(roster.x + roster.w / 2), roster.y + 8, 1, roster.h - 16, PALETTE.panelBorderSoft, 0.85);
  // Subtle CT/T colored top accent lines on roster header.
  fillRect(buf, W, H, roster.ctX, roster.y + 1, roster.colW, 2, PALETTE.ct, 0.85);
  fillRect(buf, W, H, roster.tX, roster.y + 1, roster.colW, 2, PALETTE.t, 0.85);

  // Killfeed card header divider.
  fillRect(buf, W, H, killfeed.x + 1, killfeed.y + killfeed.headH, killfeed.w - 2, 1, PALETTE.panelBorderSoft, 1);
  fillRect(buf, W, H, killfeed.x + Math.round(12 * layout.sx), killfeed.y + 1, Math.round(80 * layout.sx), 2, PALETTE.gold, 0.85);

  // Scrubber track background.
  drawRoundedRect(buf, W, H, scrubber.x, scrubber.y, scrubber.w, scrubber.h, scrubber.h / 2, PALETTE.scrubberBg, 1, PALETTE.panelBorderSoft, 0.8, 1);

  return buf;
}

// ---------------------------------------------------------------------------
// Per-Frame Dynamic Pixel Rendering
// ---------------------------------------------------------------------------

/**
 * Draw all dynamic tactical radar entities (utility, C4, trails, dead Xs, FOV cones,
 * bullet tracers, shockwaves, and alive player dots) clipped to `clip`.
 * Shared between full broadcast `drawDynamicFrame` and compact `renderMiniRadarClip`.
 */
function drawRadarViewportDynamic(buf, W, H, clip, u, state) {
  const {
    projector,
    players,
    trails,
    clipKills,
    spotlightKillSet,
    smokes,
    infernos,
    flashes,
    heGrenades,
    bombState,
    clip: clipMeta,
    curTick,
    curSec,
    tickrate,
    mapMeta,
    activeLevel = 'upper',
    isMultiLevel = false,
  } = state;
  const lowerAlt = isMultiLevel && typeof mapMeta?.lowerAltitude === 'number' ? mapMeta.lowerAltitude : null;
  const levelAlpha = (z) => {
    if (lowerAlt === null || !Number.isFinite(z)) return 1;
    const pLevel = z < lowerAlt ? 'lower' : 'upper';
    return pLevel === activeLevel ? 1 : 0.28;
  };

  // 1. Utility zones (drawn under players for clarity): Smokes & Infernos.
  const smokeR = clamp(projector.worldUnitsToPx(144), 14 * u, 42 * u);
  for (const sm of smokes) {
    if (sm.x === null || sm.y === null || curTick < sm.startTick || curTick > sm.endTick) continue;
    const ageSec = (curTick - sm.startTick) / tickrate;
    const remSec = (sm.endTick - curTick) / tickrate;
    const fadeIn = easeOutCubic(ageSec / 0.65);
    const fadeOut = remSec < 2.2 ? clamp(remSec / 2.2, 0, 1) : 1;
    const a = fadeIn * fadeOut;
    const p = projector.project(sm.x, sm.y, sm.z || 0);
    // Volumetric overlapping smoke puffs.
    const puffOff = smokeR * 0.28;
    drawCircleClipped(buf, W, H, clip, p.x, p.y, smokeR * fadeIn, [175, 190, 208], 0.44 * a);
    drawCircleClipped(buf, W, H, clip, p.x - puffOff, p.y - puffOff * 0.6, smokeR * 0.68 * fadeIn, [198, 210, 224], 0.28 * a);
    drawCircleClipped(buf, W, H, clip, p.x + puffOff, p.y + puffOff * 0.5, smokeR * 0.64 * fadeIn, [158, 174, 192], 0.26 * a);
    drawCircleClipped(buf, W, H, clip, p.x - puffOff * 0.4, p.y + puffOff * 0.85, smokeR * 0.56 * fadeIn, [188, 200, 215], 0.22 * a);
    drawDashedRingClipped(buf, W, H, clip, p.x, p.y, smokeR * fadeIn, Math.max(0.9, 1.3 * u), [220, 232, 244], 0.45 * a, 16);
  }

  const molyR = clamp(projector.worldUnitsToPx(135), 14 * u, 38 * u);
  for (const inf of infernos) {
    if (inf.x === null || inf.y === null || curTick < inf.startTick || curTick > inf.endTick) continue;
    const ageSec = (curTick - inf.startTick) / tickrate;
    const remSec = (inf.endTick - curTick) / tickrate;
    const flicker = 0.88 + 0.12 * Math.sin(curSec * 14 + (inf.entityId || 0));
    const a = easeOutCubic(ageSec / 0.35) * (remSec < 0.9 ? clamp(remSec / 0.9, 0, 1) : 1);
    const p = projector.project(inf.x, inf.y, inf.z || 0);
    drawSoftGlowClipped(buf, W, H, clip, p.x, p.y, molyR * 1.15 * flicker, PALETTE.orange, 0.48 * a, 1.4);
    drawCircleClipped(buf, W, H, clip, p.x, p.y, molyR * 0.58 * flicker, [255, 92, 42], 0.35 * a);
    drawDashedRingClipped(buf, W, H, clip, p.x, p.y, molyR * 0.92, Math.max(0.9, 1.4 * u), [255, 196, 86], 0.55 * a, 18);
  }

  // HE grenade blasts & Flashbang detonation bursts.
  for (const he of heGrenades) {
    if (he.x === null || he.y === null) continue;
    const ageSec = (curTick - he.tick) / tickrate;
    if (ageSec < 0 || ageSec > 0.95) continue;
    const t = ageSec / 0.95;
    const p = projector.project(he.x, he.y, he.z || 0);
    const rad = lerp(6 * u, clamp(projector.worldUnitsToPx(220), 26 * u, 60 * u), easeOutCubic(t));
    drawSoftGlowClipped(buf, W, H, clip, p.x, p.y, rad * 0.9, PALETTE.orange, (1 - t) * 0.52, 1.8);
    drawRingClipped(buf, W, H, clip, p.x, p.y, rad, 2.2 * u, [255, 224, 150], (1 - t) * 0.88);
  }
  for (const fl of flashes) {
    if (fl.x === null || fl.y === null) continue;
    const ageSec = (curTick - fl.tick) / tickrate;
    if (ageSec < 0 || ageSec > 0.65) continue;
    const t = ageSec / 0.65;
    const p = projector.project(fl.x, fl.y, fl.z || 0);
    const rad = lerp(4 * u, 30 * u, easeOutCubic(t));
    drawSoftGlowClipped(buf, W, H, clip, p.x, p.y, rad * 1.1, PALETTE.white, (1 - t) * 0.62, 2.1);
    drawRingClipped(buf, W, H, clip, p.x, p.y, rad, 1.6 * u, PALETTE.white, (1 - t) * 0.85);
  }

  // 2. Planted Bomb pulsing crimson indicator.
  if (bombState.status === 'planted' && bombState.event && bombState.event.x !== null && bombState.event.y !== null) {
    const bp = projector.project(bombState.event.x, bombState.event.y, bombState.event.z || 0);
    const freq = bombState.remainingSec < 10 ? 3.5 : 1.5;
    const pulse = (curSec * freq) % 1;
    const ringR = lerp(8 * u, 34 * u, pulse);
    drawSoftGlowClipped(buf, W, H, clip, bp.x, bp.y, 26 * u, PALETTE.red, 0.35 + 0.25 * (1 - pulse), 1.8);
    drawRingClipped(buf, W, H, clip, bp.x, bp.y, ringR, 2 * u, PALETTE.red, (1 - pulse) * 0.92);
    drawDiamondClipped(buf, W, H, clip, bp.x, bp.y, 6.5 * u, PALETTE.red, 1);
    drawDiamondClipped(buf, W, H, clip, bp.x, bp.y, 3.2 * u, PALETTE.white, 0.95);
  } else if (bombState.status === 'exploded' && bombState.event && bombState.event.x !== null) {
    const bp = projector.project(bombState.event.x, bombState.event.y, bombState.event.z || 0);
    const age = (curTick - bombState.event.tick) / tickrate;
    const t = clamp(age / 1.4, 0, 1);
    drawSoftGlowClipped(buf, W, H, clip, bp.x, bp.y, lerp(20 * u, 130 * u, easeOutCubic(t)), PALETTE.red, (1 - t * 0.7) * 0.8, 1.5);
    drawRingClipped(buf, W, H, clip, bp.x, bp.y, lerp(16 * u, 115 * u, easeOutCubic(t)), 3 * u, PALETTE.gold, (1 - t) * 0.9);
  }

  // 3. Fading movement trails behind alive players.
  for (const p of players) {
    if (!p.isAlive) continue;
    const trail = trails.get(p.steamId);
    if (!trail || trail.length < 2) continue;
    const isSpot = p.steamId === clipMeta.playerSteamId;
    const col = isSpot ? PALETTE.gold : teamColor(p.team);
    const lAlpha = levelAlpha(p.z);
    const n = trail.length;
    for (let i = 1; i < n; i += 1) {
      const a = trail[i - 1];
      const b = trail[i];
      if (Math.hypot(b.x - a.x, b.y - a.y) > 90 * u) continue;
      const frac = i / n;
      drawLineClipped(
        buf, W, H, clip,
        a.x, a.y, b.x, b.y,
        (isSpot ? 2.4 : 1.5) * u * (0.4 + 0.6 * frac),
        col,
        (isSpot ? 0.56 : 0.28) * frac * frac * lAlpha
      );
    }
  }

  // 4. Dead player X markers (subtle fading after death, bright flash right on kill).
  for (const k of clipKills) {
    if (k.tick > curTick || k.victimX === null || k.victimY === null) continue;
    const vp = projector.project(k.victimX, k.victimY, k.victimZ || 0);
    const ageSec = (curTick - k.tick) / tickrate;
    const spot = isSpotlightKill(k, clipMeta, spotlightKillSet);
    const xSize = (spot ? 6.0 : 4.6) * u;
    const fade = ageSec < 1.5 ? 1 : 0.42;
    const xCol = ageSec < 0.35 ? PALETTE.white : (spot ? PALETTE.red : teamColor(k.victimTeam));
    drawLineClipped(buf, W, H, clip, vp.x - xSize, vp.y - xSize, vp.x + xSize, vp.y + xSize, 2.0 * u, [10, 12, 18], 0.75 * fade);
    drawLineClipped(buf, W, H, clip, vp.x - xSize, vp.y + xSize, vp.x + xSize, vp.y - xSize, 2.0 * u, [10, 12, 18], 0.75 * fade);
    drawLineClipped(buf, W, H, clip, vp.x - xSize, vp.y - xSize, vp.x + xSize, vp.y + xSize, 1.4 * u, xCol, 0.85 * fade);
    drawLineClipped(buf, W, H, clip, vp.x - xSize, vp.y + xSize, vp.x + xSize, vp.y - xSize, 1.4 * u, xCol, 0.85 * fade);
  }

  // 5. FOV Sightline cones (drawn under player dots).
  for (const p of players) {
    if (!p.isAlive || p.x === null || p.y === null) continue;
    const sp = projector.project(p.x, p.y, p.z || 0);
    const isSpot = p.steamId === clipMeta.playerSteamId;
    const rad = (-p.yaw * Math.PI) / 180;
    const coneRange = (p.isScoped ? 98 : (isSpot ? 72 : 52)) * u;
    const halfSpread = p.isScoped ? 0.14 : (isSpot ? 0.36 : 0.32);
    const coneCol = isSpot ? PALETTE.gold : teamColor(p.team);
    const lAlpha = levelAlpha(p.z);
    drawFovConeClipped(buf, W, H, clip, sp.x, sp.y, rad, halfSpread, coneRange, coneCol, (isSpot ? 0.40 : 0.23) * lAlpha);
    if (p.isScoped) {
      drawLineClipped(buf, W, H, clip, sp.x, sp.y, sp.x + Math.cos(rad) * coneRange, sp.y + Math.sin(rad) * coneRange, 1.1 * u, coneCol, 0.6 * lAlpha);
    }
  }

  // 6. Bullet tracers & expanding impact shockwave rings on kills.
  for (const k of clipKills) {
    const ageSec = (curTick - k.tick) / tickrate;
    if (ageSec < 0 || ageSec > 0.72) continue;
    if (k.victimX === null || k.victimY === null) continue;
    const vp = projector.project(k.victimX, k.victimY, k.victimZ || 0);
    const spot = isSpotlightKill(k, clipMeta, spotlightKillSet);
    const t = ageSec / 0.72;
    const impactR = lerp(5 * u, (spot ? 30 : 20) * u, easeOutCubic(t));
    const ringCol = k.headshot ? PALETTE.gold : (spot ? PALETTE.white : PALETTE.red);
    drawRingClipped(buf, W, H, clip, vp.x, vp.y, impactR, (spot ? 2.4 : 1.7) * u, ringCol, (1 - t) * 0.92);
    if (ageSec < 0.25) {
      drawSoftGlowClipped(buf, W, H, clip, vp.x, vp.y, 16 * u, ringCol, (1 - ageSec / 0.25) * 0.75, 2.0);
    }

    if (k.attackerX !== null && k.attackerY !== null && ageSec < 0.52) {
      const ap = projector.project(k.attackerX, k.attackerY, k.attackerZ || 0);
      const tf = ageSec / 0.52;
      const tracerCol = k.noscope ? PALETTE.ctBright : k.wallbang ? PALETTE.orange : k.thrusmoke ? PALETTE.smoke : (k.headshot ? PALETTE.gold : PALETTE.white);
      const thickness = (spot ? 2.5 : 1.7) * u;
      if (k.thrusmoke || k.wallbang) {
        drawDashedLineClipped(buf, W, H, clip, ap.x, ap.y, vp.x, vp.y, thickness, 7 * u, 4 * u, tracerCol, (1 - tf) * 0.95);
      } else {
        drawLineClipped(buf, W, H, clip, ap.x, ap.y, vp.x, vp.y, thickness + 1.6 * u, tracerCol, (1 - tf) * 0.25);
        drawLineClipped(buf, W, H, clip, ap.x, ap.y, vp.x, vp.y, thickness, tracerCol, (1 - tf) * 0.96);
      }
      // Subtle muzzle spark at attacker.
      if (ageSec < 0.14) {
        drawCircleClipped(buf, W, H, clip, ap.x, ap.y, 5.5 * u * (1 - ageSec / 0.14), PALETTE.white, 0.85);
      }
    }
  }

  // 7. Alive player dots (draw spotlight player last so they always sit cleanly on top!).
  const ordered = [...players].filter((p) => p.isAlive && p.x !== null && p.y !== null);
  ordered.sort((a, b) => (a.steamId === clipMeta.playerSteamId ? 1 : b.steamId === clipMeta.playerSteamId ? -1 : 0));

  for (const p of ordered) {
    const sp = projector.project(p.x, p.y, p.z || 0);
    const isSpot = p.steamId === clipMeta.playerSteamId;
    const dotR = (isSpot ? 9.5 : 7.8) * u;
    const tCol = teamColor(p.team);
    const lAlpha = levelAlpha(p.z);
    const rad = (-p.yaw * Math.PI) / 180;
    const fx = Math.cos(rad);
    const fy = Math.sin(rad);

    // Flashbang blind halo.
    if (p.flashDuration > 0.25) {
      const fPulse = 0.55 + 0.45 * Math.sin(curSec * 16);
      const fAlpha = clamp(p.flashDuration / 2.2, 0.25, 0.9) * fPulse * lAlpha;
      drawSoftGlowClipped(buf, W, H, clip, sp.x, sp.y, dotR * 2.5, PALETTE.white, fAlpha * 0.48, 1.8);
      drawRingClipped(buf, W, H, clip, sp.x, sp.y, dotR + 5.5 * u, 1.8 * u, PALETTE.white, fAlpha);
    }

    // Spotlight pulsing halo ring.
    if (isSpot) {
      const pulse = 0.5 + 0.5 * Math.sin(curSec * 5.2);
      drawSoftGlowClipped(buf, W, H, clip, sp.x, sp.y, dotR * 2.6, PALETTE.gold, (0.26 + 0.14 * pulse) * lAlpha, 1.9);
      drawRingClipped(buf, W, H, clip, sp.x, sp.y, dotR + (3.8 + 1.8 * pulse) * u, 1.7 * u, PALETTE.gold, (0.72 + 0.24 * pulse) * lAlpha);
    }

    // Facing chevron nose right outside the player dot.
    const tipX = sp.x + fx * (dotR + 6.5 * u);
    const tipY = sp.y + fy * (dotR + 6.5 * u);
    const nx = -fy;
    const ny = fx;
    const baseDist = dotR + 0.5 * u;
    drawFilledTriangleClipped(
      buf, W, H, clip,
      tipX, tipY,
      sp.x + fx * baseDist + nx * 4.2 * u, sp.y + fy * baseDist + ny * 4.2 * u,
      sp.x + fx * baseDist - nx * 4.2 * u, sp.y + fy * baseDist - ny * 4.2 * u,
      isSpot ? PALETTE.gold : PALETTE.white,
      0.96 * lAlpha
    );

    // Dark outline + saturated team fill + subtle crisp white core ring.
    drawCircleClipped(buf, W, H, clip, sp.x, sp.y, dotR + 1.9 * u, [8, 10, 15], 0.94 * lAlpha);
    drawCircleClipped(buf, W, H, clip, sp.x, sp.y, dotR, tCol, 0.98 * lAlpha);
    if (p.health < 100 && p.health > 0) {
      drawArcClipped(buf, W, H, clip, sp.x, sp.y, dotR - 1.1 * u, 1.8 * u, p.health / 100, hpColor(p.health), 0.9 * lAlpha);
    }
    if (isSpot) {
      drawRingClipped(buf, W, H, clip, sp.x, sp.y, dotR + 0.4 * u, 1.3 * u, PALETTE.white, 0.92 * lAlpha);
    }
  }
}

function drawMiniFrame(buf, staticBg, layout, state) {
  buf.set(staticBg);
  const { width: W, height: H, radar, u } = layout;
  const clip = { x0: radar.x + 1, y0: radar.y + 1, x1: radar.x + radar.size - 1, y1: radar.y + radar.size - 1 };
  drawRadarViewportDynamic(buf, W, H, clip, u, state);
}

function drawDynamicFrame(buf, staticBg, layout, state) {
  buf.set(staticBg);
  const { width: W, height: H, radar, spotlight, roster, killfeed, scrubber, intro, u } = layout;
  const clip = { x0: radar.x + 1, y0: radar.y + 1, x1: radar.x + radar.size - 1, y1: radar.y + radar.size - 1 };
  const {
    players,
    clipKills,
    spotlightKillSet,
    clip: clipMeta,
    curTick,
    curSec,
    totalDurationSec,
    tickrate,
    allBombEvents,
    spotlightTeam,
  } = state;

  // Spotlight card left accent stripe matching spotlight player team.
  fillRect(buf, W, H, spotlight.x, spotlight.y + Math.round(10 * u), Math.max(3, Math.round(4 * u)), spotlight.h - Math.round(20 * u), teamColor(spotlightTeam), 0.96);

  // 1-7. Radar viewport dynamic entities.
  drawRadarViewportDynamic(buf, W, H, clip, u, state);

  // 8. Live Sidebar Roster HP Bars & Row Cards (aligned pixel-perfectly with ASS text!).
  const ctPlayers = players.filter((p) => p.team === 'CT').sort((a, b) => a.name.localeCompare(b.name));
  const tPlayers = players.filter((p) => p.team === 'T').sort((a, b) => a.name.localeCompare(b.name));

  const drawTeamRows = (list, colX, baseCol) => {
    for (let i = 0; i < Math.min(5, list.length); i += 1) {
      const p = list[i];
      const ry = roster.rowsY + i * (roster.rowH + roster.rowGap);
      const isSpot = p.steamId === clipMeta.playerSteamId;
      const alive = p.isAlive;
      const bg = isSpot ? [31, 36, 48] : (alive ? PALETTE.panelBgAlt : [14, 18, 25]);
      const border = isSpot ? PALETTE.gold : (alive ? PALETTE.panelBorderSoft : [22, 28, 38]);
      drawRoundedRect(buf, W, H, colX, ry, roster.colW, roster.rowH, Math.round(5 * u), bg, alive ? 0.96 : 0.58, border, isSpot ? 0.92 : 0.7, 1);

      // Left team strip.
      fillRect(buf, W, H, colX + 1, ry + 3, Math.max(2, Math.round(3 * u)), roster.rowH - 6, alive ? (isSpot ? PALETTE.gold : baseCol) : [48, 56, 70], alive ? 0.95 : 0.5);

      // Bottom HP bar.
      const barPadX = Math.round(8 * u);
      const barH = Math.max(3, Math.round(4 * u));
      const barX = colX + barPadX;
      const barW = roster.colW - barPadX * 2;
      const barY = ry + roster.rowH - barH - Math.round(3 * u);
      fillRect(buf, W, H, barX, barY, barW, barH, [12, 16, 23], 0.9);
      if (alive && p.health > 0) {
        const fillW = Math.round((clamp(p.health, 0, 100) / 100) * barW);
        fillRect(buf, W, H, barX, barY, fillW, barH, baseCol, 0.92);
      }
    }
  };
  drawTeamRows(ctPlayers, roster.ctX, PALETTE.ct);
  drawTeamRows(tPlayers, roster.tX, PALETTE.t);

  // 9. Live Killfeed Row Backdrops (newest kills at top, up to maxRows).
  const activeKills = clipKills.filter((k) => k.tick <= curTick).slice(-killfeed.maxRows).reverse();
  for (let i = 0; i < activeKills.length; i += 1) {
    const k = activeKills[i];
    const ageSec = (curTick - k.tick) / tickrate;
    const fadeIn = easeOutCubic(ageSec / 0.2);
    const spot = isSpotlightKill(k, clipMeta, spotlightKillSet);
    const ky = killfeed.rowsY + i * (killfeed.rowH + killfeed.rowGap);
    const kx = killfeed.x + Math.round(10 * layout.sx);
    const kw = killfeed.w - Math.round(20 * layout.sx);
    const bg = spot ? [34, 34, 42] : PALETTE.panelBgAlt;
    const border = spot ? PALETTE.gold : PALETTE.panelBorderSoft;
    drawRoundedRect(buf, W, H, kx, ky, kw, killfeed.rowH, Math.round(6 * u), bg, 0.94 * fadeIn, border, (spot ? 0.95 : 0.7) * fadeIn, spot ? 1.2 : 1);
    fillRect(buf, W, H, kx + 1, ky + 4, Math.max(2, Math.round(3 * u)), killfeed.rowH - 8, spot ? PALETTE.gold : teamColor(k.attackerTeam), 0.9 * fadeIn);
  }

  // 10. Bottom Timeline Scrubber Progress + Kill Pins + Bomb Pins + Playhead.
  const prog = totalDurationSec > 0 ? clamp(curSec / totalDurationSec, 0, 1) : 0;
  const fillW = Math.round(prog * scrubber.w);
  if (fillW > 2) {
    drawRoundedRect(buf, W, H, scrubber.x, scrubber.y, fillW, scrubber.h, scrubber.h / 2, teamColor(spotlightTeam), 0.95);
  }
  const tickSpan = Math.max(1, clipMeta.endTick - clipMeta.startTick);
  for (const k of clipKills) {
    if (k.tick < clipMeta.startTick || k.tick > clipMeta.endTick) continue;
    const px = scrubber.x + ((k.tick - clipMeta.startTick) / tickSpan) * scrubber.w;
    const spot = isSpotlightKill(k, clipMeta, spotlightKillSet);
    const pinCol = spot ? PALETTE.gold : teamColor(k.attackerTeam);
    fillRect(buf, W, H, px - 1, scrubber.y - Math.round(4 * u), spot ? 3 : 2, scrubber.h + Math.round(8 * u), pinCol, 0.92);
  }
  for (const be of allBombEvents || []) {
    if (be.tick < clipMeta.startTick || be.tick > clipMeta.endTick) continue;
    const px = scrubber.x + ((be.tick - clipMeta.startTick) / tickSpan) * scrubber.w;
    fillRect(buf, W, H, px - 1.5, scrubber.y - Math.round(5 * u), 3, scrubber.h + Math.round(10 * u), PALETTE.red, 0.95);
  }
  const headX = scrubber.x + fillW;
  drawCircleClipped(buf, W, H, { x0: 0, y0: 0, x1: W, y1: H }, headX, scrubber.y + scrubber.h / 2, Math.max(4, 5.5 * u), PALETTE.white, 0.98);

  // 11. Opening Intro Banner Glass Card (first 1.85s, smoothly fading out).
  if (curSec < 1.95) {
    const fadeIn = easeOutCubic(curSec / 0.22);
    const fadeOut = curSec > 1.48 ? 1 - easeInOutQuad((curSec - 1.48) / 0.45) : 1;
    const a = fadeIn * fadeOut;
    if (a > 0.02) {
      drawRoundedRect(buf, W, H, intro.x, intro.y, intro.w, intro.h, Math.round(12 * u), [10, 14, 22], 0.88 * a, PALETTE.gold, 0.85 * a, 1.4);
      fillRect(buf, W, H, intro.x + Math.round(12 * u), intro.y + Math.round(14 * u), Math.max(3, Math.round(4 * u)), intro.h - Math.round(28 * u), teamColor(spotlightTeam), 0.96 * a);
    }
  }
}

// ---------------------------------------------------------------------------
// Crisp TrueType ASS Subtitle Overlay Builder (Exported & Unit-Testable)
// ---------------------------------------------------------------------------

function buildAssDialogue(layer, startSec, endSec, style, text) {
  return `Dialogue: ${layer},${formatAssTime(startSec)},${formatAssTime(endSec)},${style},,0,0,0,,${text}`;
}

/**
 * Generate a complete UTF-8 ASS v4+ broadcast typography script aligned exactly to the
 * pure-Node pixel buffer layout. Supports Chinese & English player names seamlessly via
 * Windows `Microsoft YaHei` + monospace `Consolas`.
 *
 * Works cleanly with just `{ clip, parsedDemo, width, height, fps }` for unit tests; when
 * `ticksData` is supplied, also adds live per-tick HP/weapons, radar moving micro-labels,
 * and live bomb countdown timer.
 *
 * @param {object} params
 * @param {object} params.clip
 * @param {object} params.parsedDemo
 * @param {object} [params.ticksData]
 * @param {object} [params.mapMeta]
 * @param {number} [params.width=1280]
 * @param {number} [params.height=720]
 * @param {number} [params.fps=30]
 * @returns {string}
 */
export function buildAssOverlay({
  clip,
  parsedDemo,
  ticksData = null,
  mapMeta = null,
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  fps = DEFAULT_FPS,
  useExactRadar = true,
} = {}) {
  if (!clip || typeof clip !== 'object') {
    throw new Error('buildAssOverlay requires a valid clip object');
  }
  const W = Math.max(320, Math.round(Number(width) || DEFAULT_WIDTH));
  const H = Math.max(240, Math.round(Number(height) || DEFAULT_HEIGHT));
  const safeFps = Math.max(1, Number(fps) || DEFAULT_FPS);
  const layout = computeLayout(W, H);
  const { sx, sy, u, radar, spotlight, roster, killfeed, intro } = layout;

  const tickrate = Number(parsedDemo?.header?.tickrate) || DEFAULT_TICKRATE;
  const startTick = Number(clip.startTick) || 0;
  const endTick = Math.max(startTick + 1, Number(clip.endTick) || startTick + Math.round((clip.durationSec || 5) * tickrate));
  const totalDurationSec = Math.max(0.5, (endTick - startTick) / tickrate);

  const meta = mapMeta || getMapMeta(parsedDemo?.header?.mapName || 'unknown');
  const index = buildTickIndex(ticksData, clip, parsedDemo);
  const projector = createRadarProjector(radar, meta, Boolean(useExactRadar), index.samplePoints);

  const clipKills = resolveClipKills(parsedDemo, clip);
  const spotlightKillSet = buildSpotlightKillSet(clip);
  const bombEvents = Array.isArray(ticksData?.bombEvents) && ticksData.bombEvents.length > 0
    ? ticksData.bombEvents
    : (parsedDemo?.bombEvents || []).filter((e) => e.roundNum === clip.roundNum);

  const score = computeScoreEnteringRound(parsedDemo, clip.roundNum, index.liveTeamMap);
  const roundObj = (parsedDemo?.rounds || []).find((r) => r.roundNum === clip.roundNum);
  const freezeEndTick = roundObj?.freezeEndTick || startTick;

  const spotlightPlayerEntry = index.byPlayer.get(clip.playerSteamId);
  const spotlightTeam = normalizeTeamLabel(spotlightPlayerEntry?.team || clip.team);
  const spotColorAss = rgbToAssColor(teamColor(spotlightTeam));
  const goldAss = rgbToAssColor(PALETTE.gold);
  const ctAss = rgbToAssColor(PALETTE.ct);
  const tAss = rgbToAssColor(PALETTE.t);
  const whiteAss = rgbToAssColor(PALETTE.white);
  const mutedAss = rgbToAssColor(PALETTE.muted);
  const redAss = rgbToAssColor(PALETTE.red);

  const fontSize = (px) => Math.max(9, Math.round(px * u));

  const lines = [
    '[Script Info]',
    'Title: Q CS2 Tactical Replay Overlay',
    'ScriptType: v4.00+',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    `PlayResX: ${W}`,
    `PlayResY: ${H}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: UI,${CJK_FONT},${fontSize(14)},${rgbToAssStyleColor(PALETTE.white, 1)},${rgbToAssStyleColor(PALETTE.gold, 1)},${rgbToAssStyleColor([8, 11, 16], 0.9)},${rgbToAssStyleColor([0, 0, 0], 0.5)},0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1`,
    `Style: UIBold,${CJK_FONT},${fontSize(16)},${rgbToAssStyleColor(PALETTE.white, 1)},${rgbToAssStyleColor(PALETTE.gold, 1)},${rgbToAssStyleColor([8, 11, 16], 0.9)},${rgbToAssStyleColor([0, 0, 0], 0.5)},1,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1`,
    `Style: Mono,${MONO_FONT},${fontSize(14)},${rgbToAssStyleColor(PALETTE.white, 1)},${rgbToAssStyleColor(PALETTE.gold, 1)},${rgbToAssStyleColor([8, 11, 16], 0.9)},${rgbToAssStyleColor([0, 0, 0], 0.5)},1,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1`,
    `Style: RadarTag,${CJK_FONT},${fontSize(10.5)},${rgbToAssStyleColor(PALETTE.white, 0.96)},${rgbToAssStyleColor(PALETTE.gold, 1)},${rgbToAssStyleColor([6, 9, 14], 0.98)},${rgbToAssStyleColor([0, 0, 0], 0.4)},1,0,0,0,100,100,0,0,1,${(1.5 * u).toFixed(1)},0,5,0,0,0,1`,
    `Style: Site,${CJK_FONT},${fontSize(17)},${rgbToAssStyleColor(PALETTE.white, 0.9)},${rgbToAssStyleColor(PALETTE.orange, 1)},${rgbToAssStyleColor([8, 10, 14], 0.92)},${rgbToAssStyleColor([0, 0, 0], 0.4)},1,0,0,0,100,100,0,0,1,${(1.6 * u).toFixed(1)},0,5,0,0,0,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  // --- 1. Static Header Bar ---
  const mapTitle = escapeAssText((meta.displayName || meta.name || 'CS2').toUpperCase());
  const roundSub = `ROUND ${clip.roundNum || '?'}${roundObj?.isPistol ? '  ·  PISTOL' : ''}  ·  HIGHLIGHT`;
  lines.push(
    buildAssDialogue(
      2, 0, totalDurationSec, 'UIBold',
      `{\\an4\\pos(${Math.round(28 * sx)},${Math.round(19 * sy)})\\fs${fontSize(17)}\\c${whiteAss}}${mapTitle}`
    )
  );
  lines.push(
    buildAssDialogue(
      2, 0, totalDurationSec, 'UI',
      `{\\an4\\pos(${Math.round(28 * sx)},${Math.round(37 * sy)})\\fs${fontSize(10.5)}\\c${mutedAss}}${escapeAssText(roundSub)}`
    )
  );

  // Center scoreboard pill fixed labels & round score.
  const cx = Math.round(W / 2);
  const headerMidY = Math.round(layout.headerH / 2);
  lines.push(
    buildAssDialogue(
      2, 0, totalDurationSec, 'UIBold',
      `{\\an6\\pos(${cx - Math.round(92 * sx)},${headerMidY})\\fs${fontSize(12)}\\c${ctAss}}CT`
    ),
    buildAssDialogue(
      2, 0, totalDurationSec, 'Mono',
      `{\\an5\\pos(${cx - Math.round(62 * sx)},${headerMidY})\\fs${fontSize(19)}\\c${ctAss}}${score.ct}`
    ),
    buildAssDialogue(
      2, 0, totalDurationSec, 'Mono',
      `{\\an5\\pos(${cx + Math.round(62 * sx)},${headerMidY})\\fs${fontSize(19)}\\c${tAss}}${score.t}`
    ),
    buildAssDialogue(
      2, 0, totalDurationSec, 'UIBold',
      `{\\an4\\pos(${cx + Math.round(92 * sx)},${headerMidY})\\fs${fontSize(12)}\\c${tAss}}T`
    ),
    buildAssDialogue(
      2, 0, totalDurationSec, 'UIBold',
      `{\\an6\\pos(${W - layout.pad},${headerMidY})\\fs${fontSize(11)}\\c${mutedAss}}Q  ·  CS2 TACTICAL REPLAY`
    )
  );

  // --- 2. Spotlight Card ---
  const spLeft = spotlight.x + Math.round(18 * sx);
  const spRight = spotlight.x + spotlight.w - Math.round(16 * sx);
  const spTags = Array.isArray(clip.tags) ? clip.tags.slice(0, 6) : [];
  const tagLine = spTags.length > 0 ? spTags.map((t) => `[${escapeAssText(t)}]`).join('  ') : 'HIGHLIGHT';
  const spotHeader = `#${clip.rank || 1}  ·  R${clip.roundNum || '?'}  ·  ${spotlightTeam}`;
  const spotName = escapeAssText(truncateDisplay(clip.playerName || 'Player', 22));
  const rawSub = String(clip.subtitle || clip.title || `${clip.killCount || 0}K Highlight`)
    .replace(/\s*·\s*Score\s+\d+\s*$/i, '')
    .split(/\s*·\s*/)
    .map((part) => {
      const trimmed = part.trim();
      // Format weapon segment (e.g. `awp`, `deagle/ak47`, `deagle/bizon`, `glock`) uppercase cleanly.
      if (/^[a-z0-9_]+(?:\/[a-z0-9_]+)*$/i.test(trimmed) && !/^(CT|T|de_|cs_|ar_|gd_|dz_)/i.test(trimmed) && !/^\d/.test(trimmed)) {
        return trimmed.split('/').map((tok) => {
          const low = tok.toLowerCase();
          if (low === 'bizon') return 'PP-BIZON';
          return formatWeapon(tok);
        }).join(' / ');
      }
      return trimmed;
    })
    .join(' · ')
    .trim();
  const spotSub = escapeAssText(truncateDisplay(rawSub, 40));

  lines.push(
    buildAssDialogue(
      2, 0, totalDurationSec, 'UIBold',
      `{\\an7\\pos(${spLeft},${spotlight.y + Math.round(12 * sy)})\\fs${fontSize(11)}\\c${goldAss}}${escapeAssText(spotHeader)}`
    ),
    buildAssDialogue(
      2, 0, totalDurationSec, 'Mono',
      `{\\an9\\pos(${spRight},${spotlight.y + Math.round(12 * sy)})\\fs${fontSize(11)}\\c${mutedAss}}${Number(clip.score) || 0} PTS`
    ),
    buildAssDialogue(
      2, 0, totalDurationSec, 'UIBold',
      `{\\an4\\pos(${spLeft},${spotlight.y + Math.round(spotlight.h * 0.49)})\\fs${fontSize(23)}\\c${whiteAss}}${spotName}`
    ),
    buildAssDialogue(
      2, 0, totalDurationSec, 'UI',
      `{\\an4\\pos(${spLeft},${spotlight.y + Math.round(spotlight.h * 0.78)})\\fs${fontSize(11.5)}\\c${rgbToAssColor([196, 208, 226])}}${spotSub}`
    )
  );
  // Subtle tag strip bottom-right of spotlight card.
  lines.push(
    buildAssDialogue(
      2, 0, totalDurationSec, 'UIBold',
      `{\\an6\\pos(${spRight},${spotlight.y + Math.round(spotlight.h * 0.78)})\\fs${fontSize(10)}\\c${spotColorAss}}${tagLine}`
    )
  );

  // --- 3. Roster & Killfeed Static Card Headers ---
  const rHeadY = roster.y + Math.round(roster.headH / 2);
  lines.push(
    buildAssDialogue(
      2, 0, totalDurationSec, 'UIBold',
      `{\\an4\\pos(${roster.ctX + Math.round(4 * sx)},${rHeadY})\\fs${fontSize(11)}\\c${ctAss}}CT · COUNTER-TERRORISTS`
    ),
    buildAssDialogue(
      2, 0, totalDurationSec, 'UIBold',
      `{\\an6\\pos(${roster.tX + roster.colW - Math.round(4 * sx)},${rHeadY})\\fs${fontSize(11)}\\c${tAss}}TERRORISTS · T`
    ),
    buildAssDialogue(
      2, 0, totalDurationSec, 'UIBold',
      `{\\an4\\pos(${killfeed.x + Math.round(14 * sx)},${killfeed.y + Math.round(killfeed.headH / 2)})\\fs${fontSize(11)}\\c${whiteAss}}LIVE KILLFEED`
    )
  );

  // Radar Bombsite A/B labels (non-multi-level static; multi-level emitted per deck inside dynamic HUD loop).
  const isMultiLevelAss = typeof meta?.lowerAltitude === 'number';
  if (meta?.bombSites && !isMultiLevelAss) {
    for (const key of ['A', 'B']) {
      const site = meta.bombSites[key];
      if (!site || !Number.isFinite(site.x) || !Number.isFinite(site.y)) continue;
      const pt = projector.project(site.x, site.y, site.z || 0);
      lines.push(
        buildAssDialogue(
          1, 0, totalDurationSec, 'Site',
          `{\\an5\\pos(${Math.round(pt.x)},${Math.round(pt.y)})\\c${rgbToAssColor([255, 198, 120])}}${key}`
        )
      );
    }
  }

  // --- 4. Opening Intro Banner (0.0s .. 1.9s) ---
  const introEnd = Math.min(totalDurationSec, 1.9);
  if (introEnd > 0.4) {
    const ix = intro.x + Math.round(28 * u);
    const introTag = `ROUND ${clip.roundNum || '?'}  ·  ${spotlightTeam}  ·  ${escapeAssText(spTags.slice(0, 4).join(' / ') || 'HIGHLIGHT')}`;
    lines.push(
      buildAssDialogue(
        4, 0.05, introEnd, 'UIBold',
        `{\\an7\\fad(180,380)\\pos(${ix},${intro.y + Math.round(14 * u)})\\fs${fontSize(11)}\\c${goldAss}}${introTag}`
      ),
      buildAssDialogue(
        4, 0.05, introEnd, 'UIBold',
        `{\\an4\\fad(180,380)\\pos(${ix},${intro.y + Math.round(intro.h * 0.50)})\\fs${fontSize(26)}\\c${whiteAss}}${spotName}`
      ),
      buildAssDialogue(
        4, 0.05, introEnd, 'UI',
        `{\\an4\\fad(180,380)\\pos(${ix},${intro.y + Math.round(intro.h * 0.80)})\\fs${fontSize(13)}\\c${rgbToAssColor([206, 218, 236])}}${spotSub}`
      )
    );
  }

  // --- 5. Discrete-Interval Dynamic HUD (snapped to every kill timestamp for zero lag!) ---
  const killEventTimes = clipKills
    .map((k) => (k.tick - startTick) / tickrate)
    .filter((sec) => sec > 0 && sec < totalDurationSec);
  const hudPtsSet = new Set([0, totalDurationSec]);
  for (let t = 0; t < totalDurationSec; t += 0.5) hudPtsSet.add(Number(t.toFixed(3)));
  for (const kt of killEventTimes) hudPtsSet.add(Number(kt.toFixed(3)));
  const hudCheckpoints = [...hudPtsSet].sort((a, b) => a - b);

  const allPlayers = [...index.byPlayer.values()];
  const totalSpotKills = Math.max(Number(clip.killCount) || 0, clipKills.filter((k) => isSpotlightKill(k, clip, spotlightKillSet)).length);

  for (let hi = 0; hi < hudCheckpoints.length - 1; hi += 1) {
    const t = hudCheckpoints[hi];
    const tEnd = hudCheckpoints[hi + 1];
    if (tEnd - t < 0.015) continue;
    const curTick = startTick + (t + 0.004) * tickrate;
    const bomb = resolveBombStateAtTick(bombEvents, curTick, tickrate);

    // Center scoreboard clock or C4 countdown.
    let clockText;
    let clockColor = whiteAss;
    if (bomb.status === 'planted') {
      clockText = `C4 ${Math.ceil(bomb.remainingSec)}s`;
      clockColor = redAss;
    } else if (bomb.status === 'defused') {
      clockText = 'DEFUSED';
      clockColor = ctAss;
    } else if (bomb.status === 'exploded') {
      clockText = 'BOOM';
      clockColor = redAss;
    } else {
      const roundSec = Math.max(0, 115 - (curTick - freezeEndTick) / tickrate);
      clockText = formatClock(roundSec);
    }
    lines.push(
      buildAssDialogue(
        3, t, tEnd, 'Mono',
        `{\\an5\\pos(${cx},${headerMidY})\\fs${fontSize(13.5)}\\c${clockColor}}${escapeAssText(clockText)}`
      )
    );

    // Spotlight kill progress counter (`KILLS 2 / 4`).
    const doneSpotKills = clipKills.filter((k) => k.tick <= curTick && isSpotlightKill(k, clip, spotlightKillSet)).length;
    lines.push(
      buildAssDialogue(
        3, t, tEnd, 'UIBold',
        `{\\an6\\pos(${spRight},${spotlight.y + Math.round(spotlight.h * 0.49)})\\fs${fontSize(16)}\\c${doneSpotKills >= totalSpotKills && totalSpotKills > 0 ? goldAss : whiteAss}}${doneSpotKills} / ${totalSpotKills} K`
      )
    );

    // Sample players for alive counts, level indicator, and roster entries (frame-synced to deaths!).
    const snap = applyKillDeathsToSnapshot(
      allPlayers.map((entry) => samplePlayerAtTick(entry, curTick)),
      clipKills,
      curTick
    );
    const ctSnap = snap.filter((p) => p.team === 'CT').sort((a, b) => a.name.localeCompare(b.name));
    const tSnap = snap.filter((p) => p.team === 'T').sort((a, b) => a.name.localeCompare(b.name));
    const ctAlive = ctSnap.filter((p) => p.isAlive).length;
    const tAlive = tSnap.filter((p) => p.isAlive).length;

    // Top-left radar alive pill.
    lines.push(
      buildAssDialogue(
        3, t, tEnd, 'Mono',
        `{\\an4\\pos(${radar.x + Math.round(20 * u)},${radar.y + Math.round(22 * u)})\\fs${fontSize(11.5)}\\c${whiteAss}}{\\c${ctAss}}CT ${ctAlive}{\\c${mutedAss}}  vs  {\\c${tAss}}${tAlive} T`
      )
    );
    // Bottom-left radar level / map tag pill.
    const activeDeck = isMultiLevelAss ? pickActiveLevel(snap, meta, true, clip.playerSteamId) : 'upper';
    const levelText = isMultiLevelAss
      ? (activeDeck === 'lower' ? 'LOWER DECK' : 'UPPER DECK')
      : 'RADAR · 1:1';
    lines.push(
      buildAssDialogue(
        3, t, tEnd, 'Mono',
        `{\\an4\\pos(${radar.x + Math.round(20 * u)},${radar.y + radar.size - Math.round(21 * u)})\\fs${fontSize(10.5)}\\c${mutedAss}}${levelText}`
      )
    );
    if (isMultiLevelAss && meta?.bombSites) {
      for (const key of ['A', 'B']) {
        const site = meta.bombSites[key];
        if (!site || !Number.isFinite(site.x) || !Number.isFinite(site.y)) continue;
        if (site.level && site.level !== activeDeck) continue;
        const pt = projector.project(site.x, site.y, site.z || 0);
        lines.push(
          buildAssDialogue(
            1, t, tEnd, 'Site',
            `{\\an5\\pos(${Math.round(pt.x)},${Math.round(pt.y)})\\c${rgbToAssColor([255, 198, 120])}}${key}`
          )
        );
      }
    }

    const emitRosterCol = (list, colX, teamAssCol) => {
      for (let i = 0; i < Math.min(5, list.length); i += 1) {
        const p = list[i];
        const ry = roster.rowsY + i * (roster.rowH + roster.rowGap);
        const isSpot = p.steamId === clip.playerSteamId;
        const nameCol = !p.isAlive ? rgbToAssColor([96, 108, 128]) : (isSpot ? goldAss : whiteAss);
        const name = escapeAssText(truncateDisplay(p.name, 13.5));
        const weapon = p.isAlive ? escapeAssText(formatWeapon(p.weapon)) : 'ELIMINATED';
        const hpStr = p.isAlive ? `${p.health}` : '—';
        const extra = p.isAlive ? (p.hasDefuser ? 'DEF' : (p.armor > 0 ? (p.hasHelmet ? 'K+H' : 'KEV') : '')) : '';
        lines.push(
          buildAssDialogue(
            3, t, tEnd, 'UIBold',
            `{\\an4\\pos(${colX + Math.round(10 * u)},${ry + Math.round(roster.rowH * 0.34)})\\fs${fontSize(12)}\\c${nameCol}}${name}`
          ),
          buildAssDialogue(
            3, t, tEnd, 'Mono',
            `{\\an6\\pos(${colX + roster.colW - Math.round(8 * u)},${ry + Math.round(roster.rowH * 0.34)})\\fs${fontSize(11.5)}\\c${p.isAlive ? teamAssCol : rgbToAssColor([92, 102, 118])}}${hpStr}`
          ),
          buildAssDialogue(
            3, t, tEnd, 'Mono',
            `{\\an4\\pos(${colX + Math.round(10 * u)},${ry + Math.round(roster.rowH * 0.68)})\\fs${fontSize(9.5)}\\c${mutedAss}}${weapon}`
          )
        );
        if (extra) {
          lines.push(
            buildAssDialogue(
              3, t, tEnd, 'Mono',
              `{\\an6\\pos(${colX + roster.colW - Math.round(8 * u)},${ry + Math.round(roster.rowH * 0.68)})\\fs${fontSize(9)}\\c${rgbToAssColor([156, 172, 198])}}${extra}`
            )
          );
        }
      }
    };
    emitRosterCol(ctSnap, roster.ctX, ctAss);
    emitRosterCol(tSnap, roster.tX, tAss);
  }

  // --- 6. Live Killfeed Events (dynamic slots matching pixel backdrops!) ---
  const kfCheckpoints = [...new Set([0, ...killEventTimes.map((s) => Number(s.toFixed(3))), totalDurationSec])].sort((a, b) => a - b);
  for (let idx = 0; idx < kfCheckpoints.length - 1; idx += 1) {
    const segStart = kfCheckpoints[idx];
    const segEnd = kfCheckpoints[idx + 1];
    if (segEnd - segStart < 0.02) continue;
    const segTick = startTick + (segStart + 0.005) * tickrate;
    const occurred = clipKills.filter((k) => k.tick <= segTick);
    const visible = occurred.slice(-killfeed.maxRows).reverse();

    // Dynamic killfeed counter: shown / round total (e.g. `5 / 7 KILLS`).
    lines.push(
      buildAssDialogue(
        3, segStart, segEnd, 'Mono',
        `{\\an6\\pos(${killfeed.x + killfeed.w - Math.round(14 * sx)},${killfeed.y + Math.round(killfeed.headH / 2)})\\fs${fontSize(10.5)}\\c${mutedAss}}${occurred.length} / ${clipKills.length} KILLS`
      )
    );

    if (visible.length === 0) {
      lines.push(
        buildAssDialogue(
          3, segStart, segEnd, 'UI',
          `{\\an5\\pos(${killfeed.x + Math.round(killfeed.w / 2)},${killfeed.rowsY + Math.round(killfeed.rowH * 1.4)})\\fs${fontSize(12)}\\c${mutedAss}}等待击杀事件…`
        )
      );
      continue;
    }

    for (let i = 0; i < visible.length; i += 1) {
      const k = visible[i];
      const ky = killfeed.rowsY + i * (killfeed.rowH + killfeed.rowGap);
      const midY = ky + Math.round(killfeed.rowH / 2);
      const kx = killfeed.x + Math.round(10 * sx);
      const kw = killfeed.w - Math.round(20 * sx);
      const attCol = rgbToAssColor(teamColor(k.attackerTeam));
      const vicCol = rgbToAssColor(teamColor(k.victimTeam));
      const timeStr = formatClock(Math.max(0, k.secInRound ?? (k.tick - freezeEndTick) / tickrate));
      const attackerName = escapeAssText(truncateDisplay(k.attackerName || (k.isSuicide ? 'WORLD' : '?'), 14));
      const victimName = escapeAssText(truncateDisplay(k.victimName || '?', 14));
      const wepLabel = escapeAssText(formatWeapon(k.weapon) || 'KILL');
      const badges = formatKillBadges(k);
      const badgeText = badges.map(([lbl, rgb]) => ` {\\c${rgbToAssColor(rgb)}}[${lbl}]`).join('');
      const midText = `{\\c${rgbToAssColor([215, 224, 240])}}${wepLabel}${badgeText}`;
      const fadeTag = i === 0 && Math.abs(segStart - Math.max(0, (k.tick - startTick) / tickrate)) < 0.05 ? '\\fad(65,0)' : '';

      lines.push(
        buildAssDialogue(
          3, segStart, segEnd, 'Mono',
          `{${fadeTag}\\an4\\pos(${kx + Math.round(10 * sx)},${midY})\\fs${fontSize(10)}\\c${mutedAss}}${timeStr}`
        ),
        buildAssDialogue(
          3, segStart, segEnd, 'UIBold',
          `{${fadeTag}\\an6\\pos(${kx + Math.round(kw * 0.36)},${midY})\\fs${fontSize(11.5)}\\c${attCol}}${attackerName}`
        ),
        buildAssDialogue(
          3, segStart, segEnd, 'Mono',
          `{${fadeTag}\\an5\\pos(${kx + Math.round(kw * 0.545)},${midY})\\fs${fontSize(9.5)}}${midText}`
        ),
        buildAssDialogue(
          3, segStart, segEnd, 'UIBold',
          `{${fadeTag}\\an4\\pos(${kx + Math.round(kw * 0.72)},${midY})\\fs${fontSize(11.5)}\\c${vicCol}}${victimName}`
        )
      );
    }
  }

  // --- 7. Smoothly Moving Radar Player Name Micro-Labels (only when ticksData is supplied) ---
  if (ticksData && index.ticks.length > 1) {
    const labelStepSec = Math.max(0.12, 4 / safeFps); // ~7-8Hz smooth ASS \move keyframes
    const dotOffsetY = Math.round(17 * u);
    const rxMin = radar.x + Math.round(28 * u);
    const rxMax = radar.x + radar.size - Math.round(28 * u);
    const ryMin = radar.y + Math.round(18 * u);
    const ryMax = radar.y + radar.size - Math.round(16 * u);

    for (let t = 0; t < totalDurationSec; t += labelStepSec) {
      const tEnd = Math.min(totalDurationSec, t + labelStepSec);
      const tick0 = startTick + t * tickrate;
      const tick1 = startTick + tEnd * tickrate;
      for (const entry of index.byPlayer.values()) {
        const s0 = samplePlayerAtTick(entry, tick0);
        if (!s0.isAlive || s0.x === null || s0.y === null) continue;
        const s1 = samplePlayerAtTick(entry, tick1);
        const p0 = projector.project(s0.x, s0.y, s0.z || 0);
        const p1 = (s1.isAlive && s1.x !== null && s1.y !== null)
          ? projector.project(s1.x, s1.y, s1.z || 0)
          : p0;
        const x0 = Math.round(clamp(p0.x, rxMin, rxMax));
        const y0 = Math.round(clamp(p0.y + dotOffsetY, ryMin, ryMax));
        const x1 = Math.round(clamp(p1.x, rxMin, rxMax));
        const y1 = Math.round(clamp(p1.y + dotOffsetY, ryMin, ryMax));
        // Hide radar micro-labels underneath the opening intro glass card so it stays spotless.
        if (t < 1.9) {
          const padI = Math.round(10 * u);
          const inIntro =
            x0 >= intro.x - padI &&
            x0 <= intro.x + intro.w + padI &&
            y0 >= intro.y - padI &&
            y0 <= intro.y + intro.h + padI;
          if (inIntro) continue;
        }
        const isSpot = entry.steamId === clip.playerSteamId;
        const col = isSpot ? goldAss : (s0.team === 'CT' ? rgbToAssColor([206, 232, 255]) : rgbToAssColor([255, 234, 186]));
        const label = escapeAssText(truncateDisplay(entry.name, isSpot ? 13 : 10));
        const moveTag = (x0 !== x1 || y0 !== y1) ? `\\move(${x0},${y0},${x1},${y1})` : `\\pos(${x0},${y0})`;
        lines.push(
          buildAssDialogue(
            isSpot ? 2 : 1,
            t,
            tEnd,
            'RadarTag',
            `{\\an5${moveTag}\\c${col}}${label}`
          )
        );
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Pure-Node Broadcast Audio Bed Synthesizer (48kHz Stereo 16-bit PCM WAV)
// ---------------------------------------------------------------------------

/**
 * Generate a subtle broadcast-grade WAV audio bed aligned to exact kill/bomb timestamps:
 * - Warm barely-audible dark ambient floor (eliminates harsh dead silence)
 * - Soft crisp intro chime
 * - Subtle tactile tick + crystalline harmonic ping on spotlight kills (brighter on HS!)
 * - Soft lower thud on non-spotlight kills
 * - Gentle red-alert beep on bomb plant
 */
function buildSyntheticWav({ durationSec, clipKills, spotlightKillSet, clip, bombEvents, startTick, tickrate }) {
  const sampleRate = AUDIO_SAMPLE_RATE;
  const totalSamples = Math.max(1, Math.ceil(durationSec * sampleRate));
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  // Subtle ambient broadcast room tone bed (gentle 65Hz + 97.5Hz drone, audible yet unobtrusive).
  const bedGain = 0.024;
  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / sampleRate;
    const env = Math.min(1, t / 0.35) * Math.min(1, (durationSec - t) / 0.45);
    const wave = (Math.sin(t * Math.PI * 2 * 65.4) * 0.6 + Math.sin(t * Math.PI * 2 * 98.0) * 0.4) * bedGain * env;
    left[i] = wave;
    right[i] = wave;
  }

  const addTone = (atSec, freqStart, freqEnd, durSec, gain, pan = 0, harmonic = 0) => {
    const startIdx = Math.max(0, Math.floor(atSec * sampleRate));
    const len = Math.floor(durSec * sampleRate);
    const lGain = gain * Math.cos(((pan + 1) * Math.PI) / 4);
    const rGain = gain * Math.sin(((pan + 1) * Math.PI) / 4);
    let phase = 0;
    for (let j = 0; j < len && startIdx + j < totalSamples; j += 1) {
      const u = j / len;
      const t = j / sampleRate;
      const freq = lerp(freqStart, freqEnd, u);
      phase += (Math.PI * 2 * freq) / sampleRate;
      const env = Math.min(1, t / 0.004) * Math.exp(-u * 6.5);
      const val = (Math.sin(phase) + harmonic * Math.sin(phase * 2.02)) * env;
      left[startIdx + j] += val * lGain;
      right[startIdx + j] += val * rGain;
    }
  };

  // Gentle opening whoosh/chime.
  addTone(0.06, 220, 440, 0.28, 0.20, -0.15, 0.2);
  addTone(0.14, 523.25, 523.25, 0.42, 0.17, 0.15, 0.25);

  // Kill ticks (crisp tactile audio cues peaking around -6dB..-8dB, zero clipping).
  for (const k of clipKills) {
    const atSec = (k.tick - startTick) / tickrate;
    if (atSec < 0 || atSec > durationSec) continue;
    if (isSpotlightKill(k, clip, spotlightKillSet)) {
      addTone(atSec, k.headshot ? 1180 : 760, k.headshot ? 1620 : 540, 0.15, k.headshot ? 0.40 : 0.32, 0, 0.35);
      if (k.headshot) {
        addTone(atSec + 0.015, 2093, 2093, 0.20, 0.20, 0.1, 0.15);
      }
    } else {
      addTone(atSec, 340, 210, 0.10, 0.15, 0, 0.1);
    }
  }

  // Bomb planted beep.
  for (const be of bombEvents || []) {
    if (be.type !== 'planted') continue;
    const atSec = (be.tick - startTick) / tickrate;
    if (atSec < 0 || atSec > durationSec) continue;
    addTone(atSec, 988, 988, 0.12, 0.25, 0, 0);
    addTone(atSec + 0.18, 1318, 1318, 0.16, 0.23, 0, 0);
  }

  // Write RIFF/WAVE 16-bit PCM stereo header + interleaved samples.
  const dataBytes = totalSamples * 4;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(2, 22); // Stereo
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);

  let off = 44;
  for (let i = 0; i < totalSamples; i += 1) {
    wav.writeInt16LE(clamp(Math.round(left[i] * 32767), -32767, 32767), off);
    wav.writeInt16LE(clamp(Math.round(right[i] * 32767), -32767, 32767), off + 2);
    off += 4;
  }
  return wav;
}

// ---------------------------------------------------------------------------
// FFmpeg Process Runner & AbortSignal Tree Cleanup
// ---------------------------------------------------------------------------

/**
 * Normalize radar render quality preset (`'standard' | 'high' | 'ultra'`), defaulting to `'high'`.
 * @param {string | undefined} quality
 * @returns {'standard' | 'high' | 'ultra'}
 */
function normalizeRadarQuality(quality) {
  const key = String(quality ?? 'high').trim().toLowerCase();
  if (key === 'standard' || key === 'ultra') return key;
  return 'high';
}

/**
 * Build FFmpeg CLI arguments for piping raw RGBA radar frames (with optional ASS overlay & WAV audio).
 *
 * Quality presets:
 * - `standard`: QP/CRF 20 (`libx264 -preset veryfast`, `h264_nvenc -rc constqp -qp 20 -preset p5 -tune hq`)
 * - `high` (default): QP/CRF 16 (`libx264 -preset medium`, `h264_nvenc -rc vbr -cq 16 -b:v 0 -preset p5 -tune hq -spatial-aq 1`)
 * - `ultra`: QP/CRF 14 (`libx264 -preset slow`, `h264_nvenc -rc vbr -cq 14 -b:v 0 -preset p5 -tune hq -multipass fullres -spatial-aq 1`)
 *
 * @param {{
 *   width: number,
 *   height: number,
 *   fps: number,
 *   encoder: string,
 *   useAss?: boolean,
 *   outputPath: string,
 *   quality?: 'standard' | 'high' | 'ultra',
 *   includeAudio?: boolean,
 * }} opts
 * @returns {string[]}
 */
export function buildFfmpegArgs({
  width,
  height,
  fps,
  encoder,
  useAss = false,
  outputPath,
  quality = 'high',
  includeAudio = true,
}) {
  const preset = normalizeRadarQuality(quality);
  const gop = String(Math.max(1, Math.round(fps * 2)));
  const args = [
    '-y',
    '-hide_banner',
    '-loglevel', 'error',
    '-f', 'rawvideo',
    '-pix_fmt', 'rgba',
    '-s', `${width}x${height}`,
    '-r', String(fps),
    '-i', 'pipe:0',
  ];
  if (includeAudio) {
    args.push('-i', 'audio.wav');
  }
  if (useAss) {
    args.push('-vf', 'ass=overlay.ass');
  }
  if (encoder === 'h264_nvenc') {
    if (preset === 'ultra') {
      args.push(
        '-c:v', 'h264_nvenc',
        '-rc', 'vbr',
        '-cq', '14',
        '-b:v', '0',
        '-preset', 'p5',
        '-tune', 'hq',
        '-multipass', 'fullres',
        '-spatial-aq', '1',
      );
    } else if (preset === 'high') {
      args.push(
        '-c:v', 'h264_nvenc',
        '-rc', 'vbr',
        '-cq', '16',
        '-b:v', '0',
        '-preset', 'p5',
        '-tune', 'hq',
        '-spatial-aq', '1',
      );
    } else {
      args.push(
        '-c:v', 'h264_nvenc',
        '-preset', 'p5',
        '-tune', 'hq',
        '-rc', 'constqp',
        '-qp', '20',
      );
    }
    args.push('-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', gop);
  } else {
    const x264Preset = preset === 'ultra' ? 'slow' : preset === 'high' ? 'medium' : 'veryfast';
    const x264Crf = preset === 'ultra' ? '14' : preset === 'high' ? '16' : '20';
    args.push(
      '-c:v', 'libx264',
      '-preset', x264Preset,
      '-crf', x264Crf,
      '-profile:v', 'high',
      '-pix_fmt', 'yuv420p',
      '-g', gop,
    );
  }
  if (includeAudio) {
    args.push(
      '-c:a', 'aac',
      '-aac_coder', 'twoloop',
      '-b:a', '128k',
      '-ar', String(AUDIO_SAMPLE_RATE),
      '-ac', '2',
      '-shortest',
    );
  } else {
    args.push('-an');
  }
  args.push('-movflags', '+faststart', outputPath);
  return args;
}

/**
 * Resolve & Lanczos-decode upper (and optional lower deck) map radar PNG buffers.
 */
async function resolveAndDecodeRadars({ meta, radarImagePath, lowerRadarImagePath, size, ffmpegPath }) {
  let resolvedPng = null;
  let resolvedLowerPng = null;
  if (typeof radarImagePath === 'string' && radarImagePath.length > 0) {
    resolvedPng = radarImagePath;
    if (typeof lowerRadarImagePath === 'string' && lowerRadarImagePath.length > 0) {
      resolvedLowerPng = lowerRadarImagePath;
    } else if (lowerRadarImagePath === undefined && typeof meta?.lowerAltitude === 'number') {
      const siblingLower = radarImagePath.replace(/\.png$/i, '_lower.png');
      if (siblingLower !== radarImagePath && fs.existsSync(siblingLower)) resolvedLowerPng = siblingLower;
    }
  } else if (radarImagePath === undefined) {
    const found = resolveRadarImage(meta.name);
    if (found?.hasImage && found.path) {
      resolvedPng = found.path;
      if (found.lowerPath) resolvedLowerPng = found.lowerPath;
    }
  }

  const radarRgba = resolvedPng ? await decodeRadarPngRgba(resolvedPng, size, ffmpegPath) : null;
  const radarRgbaLower =
    radarRgba && resolvedLowerPng && typeof meta?.lowerAltitude === 'number'
      ? await decodeRadarPngRgba(resolvedLowerPng, size, ffmpegPath)
      : null;
  return { radarRgba, radarRgbaLower, usedRadarImage: Boolean(radarRgba) };
}

function killProcessTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    // Process may already have exited.
  }
  if (process.platform === 'win32' && proc.pid) {
    const pid = proc.pid;
    const timer = setTimeout(() => {
      if (proc.exitCode === null) {
        execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => {});
      }
    }, 650);
    timer.unref();
    proc.once('exit', () => clearTimeout(timer));
  }
}

async function runSingleEncodePass({
  ffmpegPath,
  tempDir,
  encoder,
  quality = 'high',
  useAss,
  includeAudio = true,
  renderFrame = drawDynamicFrame,
  outputPath,
  width,
  height,
  fps,
  totalFrames,
  layout,
  staticBg,
  staticBgLower = null,
  renderStateBase,
  onProgress,
  clipId,
  signal,
}) {
  if (signal?.aborted) throw createAbortError();

  const args = buildFfmpegArgs({ width, height, fps, encoder, useAss, outputPath, quality, includeAudio });
  const proc = spawn(ffmpegPath, args, {
    cwd: tempDir,
    stdio: ['pipe', 'ignore', 'pipe'],
    windowsHide: true,
  });

  let stderr = '';
  proc.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
    if (stderr.length > 8192) stderr = stderr.slice(-8192);
  });

  let earlyExitErr = null;
  let aborted = false;
  const exitPromise = new Promise((resolve) => {
    proc.once('error', (err) => {
      earlyExitErr = err;
      resolve(-1);
    });
    proc.once('close', (code) => {
      resolve(code ?? -1);
    });
  });

  const onAbort = () => {
    aborted = true;
    killProcessTree(proc);
  };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  // Prevent unhandled EPIPE if ffmpeg exits early (e.g. bad nvenc driver).
  let stdinClosed = false;
  proc.stdin.on('error', () => {
    stdinClosed = true;
  });

  const frameBuf = Buffer.allocUnsafe(width * height * 4);
  const { index, projector, tickrate, startTick, totalDurationSec } = renderStateBase;
  const allPlayers = [...index.byPlayer.values()];
  const trailHistorySec = 2.4;
  const trailMaxPts = Math.max(8, Math.round(trailHistorySec * fps));
  /** @type {Map<string, Array<{ x: number, y: number }>>} */
  const trails = new Map();

  let lastReportedPct = -1;
  try {
    for (let frame = 0; frame < totalFrames; frame += 1) {
      if (aborted || signal?.aborted) throw createAbortError();
      if (stdinClosed || earlyExitErr || proc.exitCode !== null) break;

      const curSec = frame / fps;
      const curTick = startTick + curSec * tickrate;
      const snap = applyKillDeathsToSnapshot(
        allPlayers.map((entry) => samplePlayerAtTick(entry, curTick)),
        renderStateBase.clipKills,
        curTick
      );

      for (const p of snap) {
        if (!p.isAlive || p.x === null || p.y === null) {
          trails.delete(p.steamId);
          continue;
        }
        const sp = projector.project(p.x, p.y, p.z || 0);
        if (!trails.has(p.steamId)) trails.set(p.steamId, []);
        const arr = trails.get(p.steamId);
        const prev = arr[arr.length - 1];
        if (!prev || Math.hypot(sp.x - prev.x, sp.y - prev.y) > 0.75) {
          arr.push({ x: sp.x, y: sp.y });
          if (arr.length > trailMaxPts) arr.shift();
        }
      }

      const bombState = resolveBombStateAtTick(renderStateBase.bombEvents, curTick, tickrate);
      const isMultiLevel = Boolean(staticBgLower) && typeof renderStateBase.mapMeta?.lowerAltitude === 'number';
      const activeLevel = isMultiLevel
        ? pickActiveLevel(snap, renderStateBase.mapMeta, true, renderStateBase.clip.playerSteamId)
        : 'upper';
      const activeBg = activeLevel === 'lower' && staticBgLower ? staticBgLower : staticBg;
      renderFrame(frameBuf, activeBg, layout, {
        ...renderStateBase,
        players: snap,
        trails,
        bombState,
        curTick,
        curSec,
        totalDurationSec,
        activeLevel,
        isMultiLevel,
      });

      try {
        const ok = proc.stdin.write(frameBuf);
        if (!ok && !stdinClosed && proc.exitCode === null) {
          const drainAc = new AbortController();
          try {
            await Promise.race([
              once(proc.stdin, 'drain', { signal: drainAc.signal }).catch(() => {}),
              exitPromise,
            ]);
          } finally {
            drainAc.abort();
          }
        }
      } catch (pipeErr) {
        if (aborted || signal?.aborted) throw createAbortError();
        stdinClosed = true;
        break;
      }

      if (onProgress) {
        const percent = Math.min(99, Math.round(((frame + 1) / totalFrames) * 100));
        if (percent >= lastReportedPct + 2 || frame === totalFrames - 1) {
          lastReportedPct = percent;
          onProgress({ clipId, frame: frame + 1, totalFrames, percent });
        }
      }
    }

    if (!stdinClosed && !proc.stdin.destroyed) {
      proc.stdin.end();
    }
    const exitCode = await exitPromise;
    if (aborted || signal?.aborted) throw createAbortError();
    if (earlyExitErr) throw earlyExitErr;
    if (exitCode !== 0) {
      const err = new Error(`ffmpeg exited with code ${exitCode}${stderr ? `: ${stderr.trim()}` : ''}`);
      err.exitCode = exitCode;
      err.stderr = stderr;
      throw err;
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (aborted) killProcessTree(proc);
  }
}

// ---------------------------------------------------------------------------
// Public Renderer API
// ---------------------------------------------------------------------------

/**
 * Render a broadcast-grade 2D tactical CS2 highlight clip to MP4 using pure Node.js RGBA
 * rasterization piped directly into `ffmpeg` with crisp `libass` TrueType typography and
 * a synthesized 48kHz stereo AAC audio bed.
 *
 * @param {object} options
 * @param {string} [options.demoPath]
 * @param {object} options.parsedDemo
 * @param {object} options.clip
 * @param {object} [options.ticksData]
 * @param {object} [options.mapMeta]
 * @param {string | null} [options.radarImagePath] - Pass `null` to force schematic fallback; leave `undefined` to auto-resolve local radar PNG.
 * @param {string} options.ffmpegPath
 * @param {string} [options.encoder='libx264']
 * @param {'standard' | 'high' | 'ultra'} [options.quality='high']
 * @param {string} options.outputPath
 * @param {number} [options.width=1280]
 * @param {number} [options.height=720]
 * @param {number} [options.fps=30]
 * @param {(info: { clipId: string, frame: number, totalFrames: number, percent: number }) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ outputPath: string, durationSec: number, width: number, height: number, fps: number, encoderUsed: string, quality: string, usedAss: boolean, usedRadarImage: boolean, engine: 'radar' }>}
 */
export async function renderRadarClip({
  demoPath = '',
  parsedDemo,
  clip,
  ticksData = null,
  mapMeta = null,
  radarImagePath = undefined,
  lowerRadarImagePath = undefined,
  ffmpegPath,
  encoder = 'libx264',
  quality = 'high',
  outputPath,
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  fps = DEFAULT_FPS,
  onProgress,
  signal,
} = {}) {
  if (!parsedDemo || !clip) {
    throw new Error('renderRadarClip requires parsedDemo and clip');
  }
  if (!ffmpegPath) {
    throw new Error('renderRadarClip requires ffmpegPath');
  }
  if (!outputPath) {
    throw new Error('renderRadarClip requires outputPath');
  }
  if (signal?.aborted) throw createAbortError();

  const W = Math.max(320, Math.round(Number(width) || DEFAULT_WIDTH) & ~1);
  const H = Math.max(240, Math.round(Number(height) || DEFAULT_HEIGHT) & ~1);
  const safeFps = Math.max(10, Math.min(120, Math.round(Number(fps) || DEFAULT_FPS)));
  const normalizedQuality = normalizeRadarQuality(quality);
  const tickrate = Number(parsedDemo?.header?.tickrate) || DEFAULT_TICKRATE;
  const startTick = Number(clip.startTick) || 0;
  const endTick = Math.max(startTick + 1, Number(clip.endTick) || startTick + Math.round((clip.durationSec || 5) * tickrate));
  const durationSec = Math.max(0.5, (endTick - startTick) / tickrate);
  const totalFrames = Math.max(1, Math.round(durationSec * safeFps));

  const meta = mapMeta || getMapMeta(parsedDemo?.header?.mapName || 'unknown');
  const layout = computeLayout(W, H);
  const index = buildTickIndex(ticksData, clip, parsedDemo);

  const { radarRgba, radarRgbaLower, usedRadarImage } = await resolveAndDecodeRadars({
    meta,
    radarImagePath,
    lowerRadarImagePath,
    size: layout.radar.size,
    ffmpegPath,
  });
  const projector = createRadarProjector(layout.radar, meta, usedRadarImage, index.samplePoints);
  const staticBg = buildStaticBackground(layout, radarRgba, meta, index.samplePoints, projector, 'upper');
  const staticBgLower = radarRgbaLower
    ? buildStaticBackground(layout, radarRgbaLower, meta, index.samplePoints, projector, 'lower')
    : null;

  const clipKills = resolveClipKills(parsedDemo, clip);
  const spotlightKillSet = buildSpotlightKillSet(clip);
  const spotlightPlayerEntry = index.byPlayer.get(clip.playerSteamId);
  const spotlightTeam = normalizeTeamLabel(spotlightPlayerEntry?.team || clip.team);

  const bombEvents = Array.isArray(ticksData?.bombEvents) && ticksData.bombEvents.length > 0
    ? ticksData.bombEvents
    : (parsedDemo?.bombEvents || []).filter((e) => e.roundNum === clip.roundNum);

  const smokes = Array.isArray(ticksData?.smokes) ? ticksData.smokes : [];
  const infernos = Array.isArray(ticksData?.infernos) ? ticksData.infernos : [];
  const flashes = Array.isArray(ticksData?.flashes) ? ticksData.flashes : [];
  const heGrenades = Array.isArray(ticksData?.heGrenades) ? ticksData.heGrenades : [];

  const resolvedOutput = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'q-cs-radar-'));

  try {
    const assText = buildAssOverlay({
      clip,
      parsedDemo,
      ticksData,
      mapMeta: meta,
      width: W,
      height: H,
      fps: safeFps,
      useExactRadar: usedRadarImage,
    });
    fs.writeFileSync(path.join(tempDir, 'overlay.ass'), assText, 'utf8');

    const wavBuf = buildSyntheticWav({
      durationSec,
      clipKills,
      spotlightKillSet,
      clip,
      bombEvents,
      startTick,
      tickrate,
    });
    fs.writeFileSync(path.join(tempDir, 'audio.wav'), wavBuf);

    const renderStateBase = {
      demoPath,
      index,
      projector,
      clipKills,
      spotlightKillSet,
      smokes,
      infernos,
      flashes,
      heGrenades,
      bombEvents,
      allBombEvents: bombEvents,
      clip,
      tickrate,
      startTick,
      totalDurationSec: durationSec,
      spotlightTeam,
      mapMeta: meta,
    };

    const candidates = [];
    const wantNvenc = encoder === 'h264_nvenc';
    if (wantNvenc) candidates.push({ enc: 'h264_nvenc', ass: true });
    candidates.push({ enc: 'libx264', ass: true });
    candidates.push({ enc: 'libx264', ass: false });

    let lastErr = null;
    let chosen = null;
    for (const c of candidates) {
      if (signal?.aborted) throw createAbortError();
      try {
        await runSingleEncodePass({
          ffmpegPath,
          tempDir,
          encoder: c.enc,
          quality: normalizedQuality,
          useAss: c.ass,
          includeAudio: true,
          renderFrame: drawDynamicFrame,
          outputPath: resolvedOutput,
          width: W,
          height: H,
          fps: safeFps,
          totalFrames,
          layout,
          staticBg,
          staticBgLower,
          renderStateBase,
          onProgress,
          clipId: clip.id || `r${clip.roundNum}`,
          signal,
        });
        chosen = c;
        break;
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) throw err;
        lastErr = err;
      }
    }

    if (!chosen) {
      throw lastErr || new Error('All radar FFmpeg encode strategies failed');
    }

    if (onProgress) {
      onProgress({ clipId: clip.id || `r${clip.roundNum}`, frame: totalFrames, totalFrames, percent: 100 });
    }

    return {
      outputPath: resolvedOutput,
      durationSec: Number(durationSec.toFixed(2)),
      width: W,
      height: H,
      fps: safeFps,
      encoderUsed: chosen.enc,
      quality: normalizedQuality,
      usedAss: chosen.ass,
      usedRadarImage,
      engine: 'radar',
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup failure on Windows if file handle is draining.
    }
  }
}

/**
 * Render a compact, square, video-only mini-radar MP4 suitable for FFmpeg PiP `overlay`
 * compositing on top of an HLAE 3D highlight clip.
 *
 * Reuses the exact map projection, Lanczos radar PNG decoding, utility zones, bomb state,
 * FOV cones, bullet tracers, trails, and player dots from `renderRadarClip`, with no sidebar,
 * no header/footer, no ASS subtitles, and no audio track.
 *
 * @param {object} options
 * @param {string} [options.demoPath]
 * @param {object} options.parsedDemo
 * @param {object} options.clip
 * @param {object} [options.ticksData]
 * @param {object} [options.mapMeta]
 * @param {string | null} [options.radarImagePath] - Pass `null` for schematic fallback; leave `undefined` to auto-resolve.
 * @param {string | null} [options.lowerRadarImagePath]
 * @param {string} options.ffmpegPath
 * @param {string} [options.encoder='libx264']
 * @param {'standard' | 'high' | 'ultra'} [options.quality='high']
 * @param {string} options.outputPath
 * @param {number} [options.size=280] - Square pixel dimension (even integer clamped to 160..640).
 * @param {number} [options.fps=30]
 * @param {(info: { clipId: string, frame: number, totalFrames: number, percent: number }) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ outputPath: string, durationSec: number, size: number, width: number, height: number, fps: number, encoderUsed: string, quality: string, usedRadarImage: boolean, hasAudio: false, engine: 'mini-radar' }>}
 */
export async function renderMiniRadarClip({
  demoPath = '',
  parsedDemo,
  clip,
  ticksData = null,
  mapMeta = null,
  radarImagePath = undefined,
  lowerRadarImagePath = undefined,
  ffmpegPath,
  encoder = 'libx264',
  quality = 'high',
  outputPath,
  size = 280,
  fps = DEFAULT_FPS,
  onProgress,
  signal,
} = {}) {
  if (!parsedDemo || !clip) {
    throw new Error('renderMiniRadarClip requires parsedDemo and clip');
  }
  if (!ffmpegPath) {
    throw new Error('renderMiniRadarClip requires ffmpegPath');
  }
  if (!outputPath) {
    throw new Error('renderMiniRadarClip requires outputPath');
  }
  if (signal?.aborted) throw createAbortError();

  const S = Math.max(160, Math.min(640, Math.round(Number(size) || 280))) & ~1;
  const safeFps = Math.max(10, Math.min(120, Math.round(Number(fps) || DEFAULT_FPS)));
  const normalizedQuality = normalizeRadarQuality(quality);
  const tickrate = Number(parsedDemo?.header?.tickrate) || DEFAULT_TICKRATE;
  const startTick = Number(clip.startTick) || 0;
  const endTick = Math.max(startTick + 1, Number(clip.endTick) || startTick + Math.round((clip.durationSec || 5) * tickrate));
  const durationSec = Math.max(0.5, (endTick - startTick) / tickrate);
  const totalFrames = Math.max(1, Math.round(durationSec * safeFps));

  const meta = mapMeta || getMapMeta(parsedDemo?.header?.mapName || 'unknown');
  const layout = {
    width: S,
    height: S,
    u: clamp(S / 480, 0.38, 1.25),
    radar: { x: 0, y: 0, size: S },
  };
  const index = buildTickIndex(ticksData, clip, parsedDemo);

  const { radarRgba, radarRgbaLower, usedRadarImage } = await resolveAndDecodeRadars({
    meta,
    radarImagePath,
    lowerRadarImagePath,
    size: S,
    ffmpegPath,
  });
  const projector = createRadarProjector(layout.radar, meta, usedRadarImage, index.samplePoints);

  const staticBg = Buffer.alloc(S * S * 4);
  drawRadarViewportBackground(staticBg, S, S, layout.radar, layout.u, radarRgba, meta, index.samplePoints, projector, 'upper', {
    drawCornerPills: false,
    fillBase: true,
  });

  let staticBgLower = null;
  if (radarRgbaLower) {
    staticBgLower = Buffer.alloc(S * S * 4);
    drawRadarViewportBackground(staticBgLower, S, S, layout.radar, layout.u, radarRgbaLower, meta, index.samplePoints, projector, 'lower', {
      drawCornerPills: false,
      fillBase: true,
    });
  }

  const clipKills = resolveClipKills(parsedDemo, clip);
  const spotlightKillSet = buildSpotlightKillSet(clip);
  const spotlightPlayerEntry = index.byPlayer.get(clip.playerSteamId);
  const spotlightTeam = normalizeTeamLabel(spotlightPlayerEntry?.team || clip.team);

  const bombEvents = Array.isArray(ticksData?.bombEvents) && ticksData.bombEvents.length > 0
    ? ticksData.bombEvents
    : (parsedDemo?.bombEvents || []).filter((e) => e.roundNum === clip.roundNum);

  const smokes = Array.isArray(ticksData?.smokes) ? ticksData.smokes : [];
  const infernos = Array.isArray(ticksData?.infernos) ? ticksData.infernos : [];
  const flashes = Array.isArray(ticksData?.flashes) ? ticksData.flashes : [];
  const heGrenades = Array.isArray(ticksData?.heGrenades) ? ticksData.heGrenades : [];

  const resolvedOutput = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'q-cs-miniradar-'));

  try {
    const renderStateBase = {
      demoPath,
      index,
      projector,
      clipKills,
      spotlightKillSet,
      smokes,
      infernos,
      flashes,
      heGrenades,
      bombEvents,
      allBombEvents: bombEvents,
      clip,
      tickrate,
      startTick,
      totalDurationSec: durationSec,
      spotlightTeam,
      mapMeta: meta,
    };

    const candidates = encoder === 'h264_nvenc' ? ['h264_nvenc', 'libx264'] : ['libx264'];
    let lastErr = null;
    let chosenEnc = null;
    for (const enc of candidates) {
      if (signal?.aborted) throw createAbortError();
      try {
        await runSingleEncodePass({
          ffmpegPath,
          tempDir,
          encoder: enc,
          quality: normalizedQuality,
          useAss: false,
          includeAudio: false,
          renderFrame: drawMiniFrame,
          outputPath: resolvedOutput,
          width: S,
          height: S,
          fps: safeFps,
          totalFrames,
          layout,
          staticBg,
          staticBgLower,
          renderStateBase,
          onProgress,
          clipId: clip.id || `r${clip.roundNum}`,
          signal,
        });
        chosenEnc = enc;
        break;
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) throw err;
        lastErr = err;
      }
    }

    if (!chosenEnc) {
      throw lastErr || new Error('All mini-radar FFmpeg encode strategies failed');
    }

    if (onProgress) {
      onProgress({ clipId: clip.id || `r${clip.roundNum}`, frame: totalFrames, totalFrames, percent: 100 });
    }

    return {
      outputPath: resolvedOutput,
      durationSec: Number(durationSec.toFixed(2)),
      size: S,
      width: S,
      height: S,
      fps: safeFps,
      encoderUsed: chosenEnc,
      quality: normalizedQuality,
      usedRadarImage,
      hasAudio: false,
      engine: 'mini-radar',
    };
  } catch (err) {
    try {
      fs.rmSync(resolvedOutput, { force: true });
    } catch {
      // Ignore cleanup failure for partial output.
    }
    throw err;
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup failure on Windows if file handle is draining.
    }
  }
}
