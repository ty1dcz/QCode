// Interactive 2D Tactical Minimap Replay Viewer for CS2 Demo Studio (zero external dependencies).
// Renders live player positions, yaw view cones, smokes/molotovs/flashes, kill markers,
// cached offscreen 512x512 kill/death heatmap overlays, clickable pure-SVG round economy curves,
// playback speed controls, and one-click clip start/end marker selection.

const SVG_NS = 'http://www.w3.org/2000/svg';
const HEATMAP_SIZE = 512;
const CT_COLOR = '#4da3ff';
const T_COLOR = '#f2b84b';
const NEUTRAL_COLOR = '#7f8792';

const HEATMAP_MODE_OPTIONS = [
  { mode: 'off', label: '关' },
  { mode: 'all', label: '全部' },
  { mode: 'CT', label: 'CT' },
  { mode: 'T', label: 'T' }
];
const VALID_HEATMAP_MODES = new Set(HEATMAP_MODE_OPTIONS.map((o) => o.mode));

const HEATMAP_PALETTE_STOPS = {
  // Cool cyan/blue radial intensity
  CT: [
    { stop: 0.0, r: 16, g: 76, b: 196, a: 0 },
    { stop: 0.25, r: 28, g: 132, b: 238, a: 108 },
    { stop: 0.6, r: 44, g: 198, b: 255, a: 174 },
    { stop: 1.0, r: 196, g: 248, b: 255, a: 214 }
  ],
  // Warm amber/terracotta radial intensity
  T: [
    { stop: 0.0, r: 158, g: 56, b: 28, a: 0 },
    { stop: 0.25, r: 204, g: 88, b: 36, a: 112 },
    { stop: 0.6, r: 242, g: 152, b: 48, a: 178 },
    { stop: 1.0, r: 255, g: 224, b: 132, a: 216 }
  ],
  // Thermal amber-red-gold gradient
  all: [
    { stop: 0.0, r: 214, g: 120, b: 24, a: 0 },
    { stop: 0.28, r: 232, g: 92, b: 32, a: 118 },
    { stop: 0.62, r: 236, g: 48, b: 42, a: 184 },
    { stop: 1.0, r: 255, g: 222, b: 96, a: 222 }
  ]
};

/** @type {Record<string, Uint8Array>} */
const PALETTE_LUTS = {};

function getPaletteLut(mode) {
  const key = HEATMAP_PALETTE_STOPS[mode] ? mode : 'all';
  if (PALETTE_LUTS[key]) return PALETTE_LUTS[key];

  const stops = HEATMAP_PALETTE_STOPS[key];
  const lut = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i += 1) {
    const t = i / 255;
    let s0 = stops[0];
    let s1 = stops[stops.length - 1];
    for (let j = 0; j < stops.length - 1; j += 1) {
      if (t >= stops[j].stop && t <= stops[j + 1].stop) {
        s0 = stops[j];
        s1 = stops[j + 1];
        break;
      }
    }
    const span = Math.max(1e-6, s1.stop - s0.stop);
    const localT = Math.max(0, Math.min(1, (t - s0.stop) / span));
    const idx = i * 4;
    lut[idx] = Math.round(s0.r + (s1.r - s0.r) * localT);
    lut[idx + 1] = Math.round(s0.g + (s1.g - s0.g) * localT);
    lut[idx + 2] = Math.round(s0.b + (s1.b - s0.b) * localT);
    lut[idx + 3] = Math.round(s0.a + (s1.a - s0.a) * localT);
  }
  PALETTE_LUTS[key] = lut;
  return lut;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) {
      node.setAttribute(k, String(v));
    }
  }
  return node;
}

function normalizeTeam(raw) {
  if (raw === 3 || raw === '3') return 'CT';
  if (raw === 2 || raw === '2') return 'T';
  const s = String(raw || '').trim().toUpperCase();
  if (s === 'CT' || s === 'COUNTER-TERRORIST' || s === 'COUNTERTERRORISTS') return 'CT';
  if (s === 'T' || s === 'TERRORIST' || s === 'TERRORISTS') return 'T';
  return '';
}

function normalizeHeatmapMode(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (VALID_HEATMAP_MODES.has(trimmed)) return trimmed;
    const upper = trimmed.toUpperCase();
    if (upper === 'CT' || upper === 'T') return upper;
    const lower = trimmed.toLowerCase();
    if (lower === 'off' || lower === 'all') return lower;
  }
  return 'off';
}

function toFiniteNumber(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : NaN;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/**
 * Validate and clamp a normalized `[0..1]` radar coordinate.
 * Rejects NaN, Infinity, null, empty strings, and out-of-bounds world coordinates.
 * @param {unknown} val
 * @returns {number}
 */
function toUnitCoord(val) {
  const n = toFiniteNumber(val);
  if (!Number.isFinite(n) || n < -0.05 || n > 1.05) return NaN;
  return Math.max(0, Math.min(1, n));
}

/**
 * Extract normalized kill/death points for the heatmap overlay.
 * Prefers `replayData.matchKills`, with safe fallback to round kill events (`replayData.kills`).
 * @param {Record<string, any>} replayData
 * @returns {Array<{ nx: number, ny: number, team: string, killer: string, victim: string, round: number }>}
 */
function extractHeatmapPoints(replayData) {
  const points = [];
  const hasMatchKills = Array.isArray(replayData?.matchKills) && replayData.matchKills.length > 0;

  if (hasMatchKills) {
    for (const item of replayData.matchKills) {
      if (!item || typeof item !== 'object') continue;
      const nx = toUnitCoord(item.nx !== undefined ? item.nx : item.rx);
      const ny = toUnitCoord(item.ny !== undefined ? item.ny : item.ry);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) continue;
      const roundNum = toFiniteNumber(item.round ?? item.roundNum);
      points.push({
        nx,
        ny,
        team: normalizeTeam(item.team ?? item.attackerTeam ?? item.victimTeam),
        killer: String(item.killer ?? item.attacker ?? ''),
        victim: String(item.victim ?? ''),
        round: Number.isFinite(roundNum) ? Math.round(roundNum) : 0
      });
    }
    return points;
  }

  // Fallback: extract normalized kill coordinates from round events (`replayData.kills`)
  const fallbackEvents = Array.isArray(replayData?.kills)
    ? replayData.kills
    : Array.isArray(replayData?.events)
      ? replayData.events
      : [];
  const defaultRound = toFiniteNumber(replayData?.roundNum);

  for (const k of fallbackEvents) {
    if (!k || typeof k !== 'object') continue;
    const candidates = [k.victimPos, k.attackerPos, k];
    let nx = NaN;
    let ny = NaN;
    for (const pos of candidates) {
      if (!pos || typeof pos !== 'object') continue;
      const cx = toUnitCoord(pos.nx !== undefined ? pos.nx : pos.rx);
      const cy = toUnitCoord(pos.ny !== undefined ? pos.ny : pos.ry);
      if (Number.isFinite(cx) && Number.isFinite(cy)) {
        nx = cx;
        ny = cy;
        break;
      }
    }
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) continue;
    const roundNum = toFiniteNumber(k.round ?? k.roundNum ?? defaultRound);
    points.push({
      nx,
      ny,
      team: normalizeTeam(k.team ?? k.attackerTeam ?? k.victimTeam),
      killer: String(k.killer ?? k.attacker ?? ''),
      victim: String(k.victim ?? ''),
      round: Number.isFinite(roundNum) ? Math.round(roundNum) : 0
    });
  }

  return points;
}

/**
 * Filter kill points by heatmap mode ('off' | 'all' | 'CT' | 'T').
 */
function filterHeatmapPoints(allPoints, mode) {
  if (mode === 'off') return [];
  if (mode === 'all') return allPoints;
  return allPoints.filter((pt) => pt.team === mode);
}

/**
 * Render filtered kill/death points onto an offscreen 512x512 canvas using smooth radial gradients
 * and LUT palette colorization. Called only when replayData or filter mode changes.
 * @param {HTMLCanvasElement} offscreenCanvas
 * @param {Array<{ nx: number, ny: number }>} points
 * @param {'off' | 'all' | 'CT' | 'T'} mode
 * @returns {number} Number of valid points rendered
 */
function renderHeatmapToCanvas(offscreenCanvas, points, mode) {
  const hCtx = offscreenCanvas?.getContext?.('2d', { willReadFrequently: true }) || offscreenCanvas?.getContext?.('2d');
  if (!hCtx) return 0;

  const size = HEATMAP_SIZE;
  hCtx.clearRect(0, 0, size, size);

  if (mode === 'off' || !Array.isArray(points) || points.length === 0) {
    return 0;
  }

  const validPoints = [];
  for (const pt of points) {
    const cx = pt.nx * size;
    const cy = pt.ny * size;
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
    validPoints.push({ cx, cy });
  }
  if (!validPoints.length) return 0;

  const count = validPoints.length;
  const radius = count > 90 ? 22 : count > 32 ? 26 : 31;
  const peakAlpha = Math.max(0.16, Math.min(0.46, 2.25 / Math.sqrt(count)));
  const midAlpha = peakAlpha * 0.5;

  // Stage 1: accumulate smooth radial alpha density
  hCtx.save();
  hCtx.globalCompositeOperation = 'source-over';
  for (const { cx, cy } of validPoints) {
    const grad = hCtx.createRadialGradient(cx, cy, 0, cx, cy, radius);
    grad.addColorStop(0, `rgba(0, 0, 0, ${peakAlpha.toFixed(3)})`);
    grad.addColorStop(0.48, `rgba(0, 0, 0, ${midAlpha.toFixed(3)})`);
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    hCtx.fillStyle = grad;
    hCtx.beginPath();
    hCtx.arc(cx, cy, radius, 0, Math.PI * 2);
    hCtx.fill();
  }
  hCtx.restore();

  // Stage 2: map density alpha through the mode's 256-step color LUT
  if (typeof hCtx.getImageData === 'function' && typeof hCtx.putImageData === 'function') {
    try {
      const imgData = hCtx.getImageData(0, 0, size, size);
      const data = imgData.data;
      let maxAlpha = 0;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] > maxAlpha) maxAlpha = data[i];
      }
      if (maxAlpha === 0) return 0;

      // Floor denominator prevents a single isolated kill from normalizing to peak hotspot color
      const normDenom = Math.max(maxAlpha, 165);
      const lut = getPaletteLut(mode);
      for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3];
        if (a === 0) continue;
        const lutIdx = Math.min(255, Math.round((a / normDenom) * 255)) * 4;
        data[i] = lut[lutIdx];
        data[i + 1] = lut[lutIdx + 1];
        data[i + 2] = lut[lutIdx + 2];
        data[i + 3] = lut[lutIdx + 3];
      }
      hCtx.putImageData(imgData, 0, 0);
      return count;
    } catch {
      // Fallback below if canvas pixel readback is restricted
    }
  }

  // Fallback path if getImageData/putImageData is unavailable
  const stops = HEATMAP_PALETTE_STOPS[mode] || HEATMAP_PALETTE_STOPS.all;
  const inner = stops[stops.length - 1];
  const mid = stops[Math.max(0, stops.length - 2)];
  hCtx.clearRect(0, 0, size, size);
  for (const { cx, cy } of validPoints) {
    const grad = hCtx.createRadialGradient(cx, cy, 0, cx, cy, radius);
    grad.addColorStop(0, `rgba(${inner.r}, ${inner.g}, ${inner.b}, ${(peakAlpha * 0.95).toFixed(3)})`);
    grad.addColorStop(0.5, `rgba(${mid.r}, ${mid.g}, ${mid.b}, ${(midAlpha * 0.85).toFixed(3)})`);
    grad.addColorStop(1, `rgba(${mid.r}, ${mid.g}, ${mid.b}, 0)`);
    hCtx.fillStyle = grad;
    hCtx.beginPath();
    hCtx.arc(cx, cy, radius, 0, Math.PI * 2);
    hCtx.fill();
  }
  return count;
}

/**
 * Sanitize `replayData.roundEconomy` entries.
 * @param {unknown} rawList
 */
function normalizeRoundEconomy(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const result = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const raw = rawList[i];
    if (!raw || typeof raw !== 'object') continue;
    const roundVal = toFiniteNumber(raw.round ?? raw.roundNum);
    const round = Number.isFinite(roundVal) && roundVal > 0 ? Math.round(roundVal) : i + 1;
    const ctRaw = toFiniteNumber(raw.ctEquip);
    const tRaw = toFiniteNumber(raw.tEquip);
    const ctEquip = Number.isFinite(ctRaw) && ctRaw >= 0 ? Math.round(ctRaw) : 0;
    const tEquip = Number.isFinite(tRaw) && tRaw >= 0 ? Math.round(tRaw) : 0;
    const ctBuy = typeof raw.ctBuy === 'string' && raw.ctBuy.trim() ? raw.ctBuy.trim() : '—';
    const tBuy = typeof raw.tBuy === 'string' && raw.tBuy.trim() ? raw.tBuy.trim() : '—';
    const winnerTeam = normalizeTeam(raw.winner);
    const winner = winnerTeam || (typeof raw.winner === 'string' && raw.winner.trim() ? raw.winner.trim() : '—');
    const killsRaw = toFiniteNumber(raw.kills);
    const kills = Number.isFinite(killsRaw) && killsRaw >= 0 ? Math.round(killsRaw) : 0;
    result.push({ round, ctEquip, tEquip, ctBuy, tBuy, winner, winnerTeam, kills });
  }
  return result;
}

function computeNiceEconomyMax(entries) {
  let maxVal = 0;
  for (const e of entries) {
    if (e.ctEquip > maxVal) maxVal = e.ctEquip;
    if (e.tEquip > maxVal) maxVal = e.tEquip;
  }
  if (maxVal <= 0) return 5000;
  if (maxVal <= 5000) return Math.max(1000, Math.ceil(maxVal / 1000) * 1000);
  if (maxVal <= 30000) return Math.ceil(maxVal / 5000) * 5000;
  return Math.ceil(maxVal / 10000) * 10000;
}

function formatCompactDollar(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return '$0';
  if (n >= 1000) {
    const k = n / 1000;
    return Number.isInteger(k) ? `$${k}k` : `$${k.toFixed(1)}k`;
  }
  return `$${Math.round(n)}`;
}

function formatDollar(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n < 0) return '$0';
  return `$${Math.round(n).toLocaleString('en-US')}`;
}

function formatEconStatus(entry) {
  return `R${entry.round} · CT ${formatDollar(entry.ctEquip)} (${entry.ctBuy}) vs T ${formatDollar(entry.tEquip)} (${entry.tBuy}) · 胜方: ${entry.winner}`;
}

/**
 * Build the clickable pure-SVG Round Economy Curve section.
 */
function buildEconomySection({ entries, activeRound, onSelectRound, on }) {
  const section = document.createElement('div');
  section.className = 'cs-econ-section';

  const header = document.createElement('div');
  header.className = 'cs-econ-header';

  const title = document.createElement('span');
  title.className = 'cs-econ-title';
  title.textContent = '回合经济曲线';

  const legend = document.createElement('span');
  legend.className = 'cs-econ-legend';

  const makeLegendItem = (label, modClass) => {
    const item = document.createElement('span');
    item.className = `cs-econ-legend-item ${modClass}`;
    const swatch = document.createElement('span');
    swatch.className = 'cs-econ-legend-swatch';
    swatch.setAttribute('aria-hidden', 'true');
    const txt = document.createElement('span');
    txt.textContent = label;
    item.append(swatch, txt);
    return item;
  };
  legend.append(makeLegendItem('CT', 'is-ct'), makeLegendItem('T', 'is-t'));
  header.append(title, legend);

  const VIEW_W = 640;
  const VIEW_H = 140;
  const PAD_LEFT = 46;
  const PAD_RIGHT = 16;
  const PAD_TOP = 14;
  const PAD_BOTTOM = 32;
  const PLOT_W = VIEW_W - PAD_LEFT - PAD_RIGHT;
  const PLOT_H = VIEW_H - PAD_TOP - PAD_BOTTOM;
  const PLOT_Y1 = PAD_TOP + PLOT_H;
  const DOT_Y = 120;
  const LABEL_Y = 135;

  const yMax = computeNiceEconomyMax(entries);
  const count = entries.length;
  const xForIndex = (idx) => (count <= 1 ? PAD_LEFT + PLOT_W / 2 : PAD_LEFT + (idx / (count - 1)) * PLOT_W);
  const yForValue = (val) => PLOT_Y1 - (Math.max(0, Math.min(yMax, val)) / yMax) * PLOT_H;

  const xs = entries.map((_, idx) => xForIndex(idx));
  const ctYs = entries.map((e) => yForValue(e.ctEquip));
  const tYs = entries.map((e) => yForValue(e.tEquip));

  const activeIdx = entries.findIndex((e) => e.round === activeRound);
  const defaultIdx = activeIdx >= 0 ? activeIdx : 0;

  const svg = svgEl('svg', {
    role: 'img',
    'aria-label': '回合经济曲线',
    class: 'cs-econ-svg',
    viewBox: `0 0 ${VIEW_W} ${VIEW_H}`,
    width: '100%',
    preserveAspectRatio: 'xMidYMid meet'
  });

  // 1. Horizontal subtle gridlines and Y-axis labels
  const gridGroup = svgEl('g', { class: 'cs-econ-grid-group', 'aria-hidden': 'true' });
  const gridRatios = [
    { ratio: 1, label: formatCompactDollar(yMax), opacity: '0.14' },
    { ratio: 0.5, label: formatCompactDollar(yMax / 2), opacity: '0.1' },
    { ratio: 0, label: '$0', opacity: '0.22' }
  ];
  for (const g of gridRatios) {
    const gy = Number((PLOT_Y1 - g.ratio * PLOT_H).toFixed(2));
    gridGroup.appendChild(
      svgEl('line', {
        class: 'cs-econ-grid',
        x1: PAD_LEFT,
        y1: gy,
        x2: VIEW_W - PAD_RIGHT,
        y2: gy,
        stroke: 'currentColor',
        'stroke-opacity': g.opacity,
        'stroke-width': '1',
        'stroke-dasharray': g.ratio === 0 ? undefined : '3 3'
      })
    );
    const lbl = svgEl('text', {
      class: 'cs-econ-axis-label',
      x: PAD_LEFT - 6,
      y: (gy + 3.5).toFixed(2),
      'text-anchor': 'end',
      fill: 'currentColor',
      opacity: '0.62',
      'font-size': '10',
      'font-family': 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    });
    lbl.textContent = g.label;
    gridGroup.appendChild(lbl);
  }
  svg.appendChild(gridGroup);

  // 2. Active-round vertical highlight marker
  const stepWidth = count > 1 ? PLOT_W / (count - 1) : 28;
  const bandW = Math.max(10, Math.min(24, stepWidth * 0.72));
  if (activeIdx >= 0) {
    const ax = xs[activeIdx];
    svg.appendChild(
      svgEl('rect', {
        class: 'cs-econ-active-band',
        x: (ax - bandW / 2).toFixed(2),
        y: PAD_TOP,
        width: bandW.toFixed(2),
        height: PLOT_H,
        rx: '2',
        fill: CT_COLOR,
        'fill-opacity': '0.12',
        'aria-hidden': 'true'
      })
    );
    svg.appendChild(
      svgEl('line', {
        class: 'cs-econ-active-line',
        x1: ax.toFixed(2),
        y1: PAD_TOP - 2,
        x2: ax.toFixed(2),
        y2: PLOT_Y1 + 4,
        stroke: '#ecebe8',
        'stroke-opacity': '0.65',
        'stroke-width': '1.25',
        'stroke-dasharray': '3 2',
        'aria-hidden': 'true'
      })
    );
  }

  // Dynamic hover/focus crosshair (hidden until hovered/focused)
  const hoverLine = svgEl('line', {
    class: 'cs-econ-hover-line',
    x1: xs[defaultIdx].toFixed(2),
    y1: PAD_TOP - 2,
    x2: xs[defaultIdx].toFixed(2),
    y2: PLOT_Y1 + 4,
    stroke: 'currentColor',
    'stroke-opacity': '0.4',
    'stroke-width': '1',
    visibility: 'hidden',
    'aria-hidden': 'true'
  });
  svg.appendChild(hoverLine);

  // 3. CT polyline + T polyline across rounds
  const ctPointsStr = xs.map((x, i) => `${x.toFixed(2)},${ctYs[i].toFixed(2)}`).join(' ');
  const tPointsStr = xs.map((x, i) => `${x.toFixed(2)},${tYs[i].toFixed(2)}`).join(' ');

  if (count > 1) {
    svg.appendChild(
      svgEl('polyline', {
        class: 'cs-econ-line-ct',
        fill: 'none',
        stroke: CT_COLOR,
        'stroke-width': '2',
        'stroke-linejoin': 'round',
        'stroke-linecap': 'round',
        points: ctPointsStr,
        'aria-hidden': 'true'
      })
    );
    svg.appendChild(
      svgEl('polyline', {
        class: 'cs-econ-line-t',
        fill: 'none',
        stroke: T_COLOR,
        'stroke-width': '2',
        'stroke-linejoin': 'round',
        'stroke-linecap': 'round',
        points: tPointsStr,
        'aria-hidden': 'true'
      })
    );
  }

  // Dynamic highlight dots snapping to CT & T curves on active/hovered round
  const ctPointDot = svgEl('circle', {
    class: 'cs-econ-point-ct',
    cx: xs[defaultIdx].toFixed(2),
    cy: ctYs[defaultIdx].toFixed(2),
    r: '3.5',
    fill: CT_COLOR,
    stroke: '#151413',
    'stroke-width': '1.25',
    'aria-hidden': 'true'
  });
  const tPointDot = svgEl('circle', {
    class: 'cs-econ-point-t',
    cx: xs[defaultIdx].toFixed(2),
    cy: tYs[defaultIdx].toFixed(2),
    r: '3.5',
    fill: T_COLOR,
    stroke: '#151413',
    'stroke-width': '1.25',
    'aria-hidden': 'true'
  });
  svg.append(ctPointDot, tPointDot);

  // 4. Round winner colored indicator dots + sparse round labels along bottom axis
  const winnersGroup = svgEl('g', { class: 'cs-econ-winners', 'aria-hidden': 'true' });
  const labelStep = Math.max(1, Math.ceil(count / 8));
  for (let i = 0; i < count; i += 1) {
    const entry = entries[i];
    const x = xs[i];
    const isActive = i === activeIdx;
    const teamMod = entry.winnerTeam === 'CT' ? 'is-ct' : entry.winnerTeam === 'T' ? 'is-t' : 'is-unknown';
    const dotFill = entry.winnerTeam === 'CT' ? CT_COLOR : entry.winnerTeam === 'T' ? T_COLOR : NEUTRAL_COLOR;

    winnersGroup.appendChild(
      svgEl('circle', {
        class: `cs-econ-winner-dot ${teamMod}${isActive ? ' is-active' : ''}`,
        cx: x.toFixed(2),
        cy: DOT_Y,
        r: isActive ? '4.2' : '3',
        fill: dotFill,
        stroke: isActive ? '#f0f6fc' : 'none',
        'stroke-width': isActive ? '1.4' : '0'
      })
    );

    const isLast = i === count - 1;
    const prevWasShown = i > 0 && (i - 1) % labelStep === 0;
    if (i === 0 || i % labelStep === 0 || (isLast && !prevWasShown)) {
      const rLabel = svgEl('text', {
        class: 'cs-econ-round-label',
        x: x.toFixed(2),
        y: LABEL_Y,
        'text-anchor': i === 0 && count > 1 ? 'start' : isLast && count > 1 ? 'end' : 'middle',
        fill: 'currentColor',
        opacity: isActive ? '0.92' : '0.52',
        'font-size': '9.5',
        'font-family': 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
      });
      rLabel.textContent = `R${entry.round}`;
      winnersGroup.appendChild(rLabel);
    }
  }
  svg.appendChild(winnersGroup);

  // 5. Compact status line below SVG
  const statusEl = document.createElement('div');
  statusEl.className = 'cs-econ-status tabular-nums';
  statusEl.setAttribute('aria-live', 'polite');
  statusEl.textContent = formatEconStatus(entries[defaultIdx]);

  function showRoundPreview(idx, showHoverGuide) {
    const safeIdx = Math.max(0, Math.min(count - 1, idx));
    const entry = entries[safeIdx];
    statusEl.textContent = formatEconStatus(entry);
    const xStr = xs[safeIdx].toFixed(2);
    ctPointDot.setAttribute('cx', xStr);
    ctPointDot.setAttribute('cy', ctYs[safeIdx].toFixed(2));
    tPointDot.setAttribute('cx', xStr);
    tPointDot.setAttribute('cy', tYs[safeIdx].toFixed(2));
    if (showHoverGuide) {
      hoverLine.setAttribute('x1', xStr);
      hoverLine.setAttribute('x2', xStr);
      hoverLine.setAttribute('visibility', 'visible');
    } else {
      hoverLine.setAttribute('visibility', 'hidden');
    }
  }

  // 6. Accessible interactive hit targets per round
  const hitsGroup = svgEl('g', { class: 'cs-econ-hits' });
  const canSelectRound = typeof onSelectRound === 'function';
  const hitNodes = [];

  for (let i = 0; i < count; i += 1) {
    const entry = entries[i];
    const leftEdge = i === 0 ? PAD_LEFT : (xs[i - 1] + xs[i]) / 2;
    const rightEdge = i === count - 1 ? VIEW_W - PAD_RIGHT : (xs[i] + xs[i + 1]) / 2;
    const hitX = count <= 1 ? PAD_LEFT : leftEdge;
    const hitW = Math.max(8, count <= 1 ? PLOT_W : rightEdge - leftEdge);
    const isActive = i === activeIdx;

    const hitAttrs = {
      class: `cs-econ-hit${isActive ? ' is-active' : ''}${canSelectRound ? ' is-clickable' : ''}`,
      tabindex: '0',
      role: 'button',
      'aria-label': `${formatEconStatus(entry)}${canSelectRound ? '，点击切换回合' : ''}`,
      'data-round': String(entry.round)
    };
    if (isActive) {
      hitAttrs['aria-current'] = 'step';
    }
    const hitGroup = svgEl('g', hitAttrs);
    if (canSelectRound && hitGroup.style) {
      hitGroup.style.cursor = 'pointer';
    }

    const titleNode = svgEl('title');
    titleNode.textContent = formatEconStatus(entry);
    hitGroup.appendChild(titleNode);

    hitGroup.appendChild(
      svgEl('rect', {
        x: hitX.toFixed(2),
        y: (PAD_TOP - 4).toFixed(2),
        width: hitW.toFixed(2),
        height: (DOT_Y - PAD_TOP + 12).toFixed(2),
        fill: 'transparent'
      })
    );

    on(hitGroup, 'mouseenter', () => showRoundPreview(i, true));
    on(hitGroup, 'focus', () => showRoundPreview(i, true));
    on(hitGroup, 'click', () => {
      showRoundPreview(i, true);
      if (canSelectRound) onSelectRound(entry.round);
    });
    on(hitGroup, 'keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        if (canSelectRound) onSelectRound(entry.round);
      } else if (ev.key === 'ArrowLeft' && i > 0) {
        ev.preventDefault();
        hitNodes[i - 1]?.focus();
      } else if (ev.key === 'ArrowRight' && i < count - 1) {
        ev.preventDefault();
        hitNodes[i + 1]?.focus();
      }
    });

    hitNodes.push(hitGroup);
    hitsGroup.appendChild(hitGroup);
  }
  svg.appendChild(hitsGroup);

  on(svg, 'mouseleave', () => showRoundPreview(defaultIdx, false));
  on(svg, 'focusout', (ev) => {
    if (!ev.relatedTarget || !svg.contains(ev.relatedTarget)) {
      showRoundPreview(defaultIdx, false);
    }
  });

  section.append(header, svg, statusEl);
  return section;
}

/**
 * Mount an interactive 2D CS2 tactical replay canvas inside `hostEl`.
 *
 * @param {{
 *   hostEl: HTMLElement,
 *   replayData: Record<string, any>,
 *   onSelectClipRange?: (range: { startTick: number, endTick: number, roundNum: number }) => void,
 *   onSelectRound?: (roundNum: number) => void,
 *   initialHeatmapMode?: 'off' | 'all' | 'CT' | 'T',
 *   onHeatmapModeChange?: (mode: 'off' | 'all' | 'CT' | 'T') => void
 * }} opts
 */
export function mountCsReplayViewer({
  hostEl,
  replayData,
  onSelectClipRange,
  onSelectRound,
  initialHeatmapMode = 'off',
  onHeatmapModeChange
} = {}) {
  if (!hostEl || !replayData || !Array.isArray(replayData.frames) || !replayData.frames.length) {
    return null;
  }

  hostEl.textContent = '';
  const frames = replayData.frames;
  const kills = Array.isArray(replayData.kills) ? replayData.kills : [];
  const smokes = Array.isArray(replayData.smokes) ? replayData.smokes : [];
  const infernos = Array.isArray(replayData.infernos) ? replayData.infernos : [];
  const flashes = Array.isArray(replayData.flashes) ? replayData.flashes : [];
  const allHeatmapPoints = extractHeatmapPoints(replayData);
  const roundEconomy = normalizeRoundEconomy(replayData.roundEconomy);

  /** @type {Array<() => void>} */
  const cleanups = [];
  function on(target, type, handler, opts) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler, opts);
    cleanups.push(() => target.removeEventListener(type, handler, opts));
  }

  const root = document.createElement('div');
  root.className = 'cs-replay-viewer';

  const header = document.createElement('div');
  header.className = 'cs-replay-header';
  const titleEl = document.createElement('span');
  titleEl.className = 'cs-replay-title';
  titleEl.textContent = `2D 战术回放 · ${replayData.mapDisplayName || replayData.mapName} · R${replayData.roundNum}`;
  const timeEl = document.createElement('span');
  timeEl.className = 'cs-replay-time tabular-nums';
  header.append(titleEl, timeEl);

  // Offscreen 512x512 heatmap cache (rebuilt ONLY when replayData or filter mode changes)
  let heatmapMode = normalizeHeatmapMode(initialHeatmapMode);
  let heatmapCanvas = document.createElement('canvas');
  heatmapCanvas.width = HEATMAP_SIZE;
  heatmapCanvas.height = HEATMAP_SIZE;
  let cachedHeatmapReplay = null;
  let cachedHeatmapMode = null;
  let cachedHeatmapCount = 0;

  // Heatmap toolbar pill toggle ("热力图: 关 | 全部 | CT | T")
  const heatmapBar = document.createElement('div');
  heatmapBar.className = 'cs-heatmap-bar csd-quick-filters';
  heatmapBar.setAttribute('role', 'group');
  heatmapBar.setAttribute('aria-label', '击杀热力图筛选');

  const heatmapLabel = document.createElement('span');
  heatmapLabel.className = 'cs-heatmap-label csd-field-label';
  heatmapLabel.textContent = '热力图:';

  const heatmapPillsWrap = document.createElement('div');
  heatmapPillsWrap.className = 'cs-heatmap-pills';

  const heatmapCountEl = document.createElement('span');
  heatmapCountEl.className = 'cs-heatmap-count tabular-nums';

  /** @type {Map<string, HTMLButtonElement>} */
  const heatmapButtons = new Map();

  function syncHeatmapToolbarUi() {
    for (const [mode, btn] of heatmapButtons.entries()) {
      const active = mode === heatmapMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    if (heatmapMode === 'off') {
      heatmapCountEl.textContent = allHeatmapPoints.length > 0 ? `${allHeatmapPoints.length} 击杀点` : '';
    } else if (cachedHeatmapCount === 0) {
      heatmapCountEl.textContent = '无击杀坐标';
    } else if (heatmapMode === 'all') {
      heatmapCountEl.textContent = `${cachedHeatmapCount} 击杀`;
    } else {
      heatmapCountEl.textContent = `${heatmapMode} ${cachedHeatmapCount} 击杀`;
    }
  }

  function ensureHeatmapCache() {
    if (!heatmapCanvas) return;
    if (cachedHeatmapReplay === replayData && cachedHeatmapMode === heatmapMode) {
      return;
    }
    const filtered = filterHeatmapPoints(allHeatmapPoints, heatmapMode);
    cachedHeatmapCount = renderHeatmapToCanvas(heatmapCanvas, filtered, heatmapMode);
    cachedHeatmapReplay = replayData;
    cachedHeatmapMode = heatmapMode;
    syncHeatmapToolbarUi();
  }

  function setHeatmapMode(nextMode, { notify = true } = {}) {
    const normalized = normalizeHeatmapMode(nextMode);
    if (normalized === heatmapMode && cachedHeatmapReplay === replayData && cachedHeatmapMode === heatmapMode) {
      return;
    }
    heatmapMode = normalized;
    ensureHeatmapCache();
    drawFrame(currentIdx);
    if (notify && typeof onHeatmapModeChange === 'function') {
      onHeatmapModeChange(heatmapMode);
    }
  }

  for (const opt of HEATMAP_MODE_OPTIONS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `csd-tier-chip cs-heatmap-pill is-mode-${opt.mode.toLowerCase()}`;
    btn.dataset.heatmapMode = opt.mode;
    btn.textContent = opt.label;
    on(btn, 'click', () => setHeatmapMode(opt.mode));
    heatmapButtons.set(opt.mode, btn);
    heatmapPillsWrap.appendChild(btn);
  }
  heatmapBar.append(heatmapLabel, heatmapPillsWrap, heatmapCountEl);

  const canvas = document.createElement('canvas');
  canvas.className = 'cs-replay-canvas';
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');

  const controls = document.createElement('div');
  controls.className = 'cs-replay-controls';

  const playBtn = document.createElement('button');
  playBtn.type = 'button';
  playBtn.className = 'ghost-button small-button';
  playBtn.textContent = '播放';

  const speedBtn = document.createElement('button');
  speedBtn.type = 'button';
  speedBtn.className = 'ghost-button small-button';
  const speeds = [0.5, 1, 2];
  let speedIdx = 1;
  speedBtn.textContent = '1x';

  const slider = document.createElement('input');
  slider.type = 'range';
  slider.className = 'cs-replay-slider';
  slider.min = '0';
  slider.max = String(Math.max(0, frames.length - 1));
  slider.value = '0';

  const markClipBtn = document.createElement('button');
  markClipBtn.type = 'button';
  markClipBtn.className = 'ghost-button small-button';
  markClipBtn.textContent = '设为剪辑区间';
  markClipBtn.title = '将当前时间点前后 8 秒设为高光剪辑区间';

  controls.append(playBtn, speedBtn, slider, markClipBtn);

  const killStrip = document.createElement('div');
  killStrip.className = 'cs-replay-kills';
  for (const k of kills) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'cs-replay-kill-chip';
    const kSec = toFiniteNumber(k?.sec);
    chip.textContent = `${(Number.isFinite(kSec) ? kSec : 0).toFixed(1)}s ${k.attacker} → ${k.victim} (${k.weapon})`;
    on(chip, 'click', () => {
      const idx = frames.findIndex((f) => f.tick >= k.tick);
      if (idx >= 0) {
        currentIdx = idx;
        slider.value = String(idx);
        drawFrame(idx);
      }
    });
    killStrip.appendChild(chip);
  }

  root.append(header, heatmapBar, canvas, controls, killStrip);

  if (roundEconomy.length > 0) {
    const activeRound = toFiniteNumber(replayData.roundNum);
    const econSection = buildEconomySection({
      entries: roundEconomy,
      activeRound: Number.isFinite(activeRound) ? Math.round(activeRound) : -1,
      onSelectRound,
      on
    });
    root.appendChild(econSection);
  }

  hostEl.appendChild(root);

  let destroyed = false;
  let currentIdx = 0;
  let playing = false;
  let rafId = null;
  let lastTs = 0;

  // Load radar PNG background gracefully (falls back to tactical grid if unavailable)
  let radarImg = null;
  let pendingRadarImg = null;
  if (replayData.radarUrl && typeof Image === 'function') {
    const img = new Image();
    pendingRadarImg = img;
    img.onload = () => {
      if (destroyed) return;
      radarImg = img;
      drawFrame(currentIdx);
    };
    img.src = replayData.radarUrl;
  }

  function drawFrame(idx) {
    if (destroyed || !ctx) return;
    const frame = frames[Math.max(0, Math.min(frames.length - 1, idx))];
    if (!frame) return;
    const W = canvas.width;
    const H = canvas.height;

    ctx.clearRect(0, 0, W, H);
    if (radarImg) {
      ctx.drawImage(radarImg, 0, 0, W, H);
      ctx.fillStyle = 'rgba(8, 12, 18, 0.22)';
      ctx.fillRect(0, 0, W, H);
    } else {
      ctx.fillStyle = '#0f141c';
      ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = 'rgba(255,255,255,0.06)';
      for (let g = 64; g < W; g += 64) {
        ctx.beginPath(); ctx.moveTo(g, 0); ctx.lineTo(g, H); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(0, g); ctx.lineTo(W, g); ctx.stroke();
      }
    }

    // Composite cached offscreen 512x512 heatmap onto main radar canvas (zero per-frame rebuild)
    if (heatmapMode !== 'off' && heatmapCanvas && cachedHeatmapCount > 0) {
      ctx.save();
      ctx.globalAlpha = 0.88;
      ctx.drawImage(heatmapCanvas, 0, 0, W, H);
      ctx.restore();
    }

    const tick = frame.tick;

    // Draw active smokes & infernos
    for (const s of smokes) {
      if (tick >= s.startTick && tick <= s.endTick) {
        const rx = toFiniteNumber(s.rx);
        const ry = toFiniteNumber(s.ry);
        if (!Number.isFinite(rx) || !Number.isFinite(ry)) continue;
        ctx.beginPath();
        ctx.arc(rx * W, ry * H, 18, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(205, 215, 226, 0.52)';
        ctx.fill();
      }
    }
    for (const inf of infernos) {
      if (tick >= inf.startTick && tick <= inf.endTick) {
        const rx = toFiniteNumber(inf.rx);
        const ry = toFiniteNumber(inf.ry);
        if (!Number.isFinite(rx) || !Number.isFinite(ry)) continue;
        ctx.beginPath();
        ctx.arc(rx * W, ry * H, 14, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 110, 48, 0.55)';
        ctx.fill();
      }
    }
    for (const fl of flashes) {
      if (tick >= fl.startTick && tick <= fl.endTick) {
        const rx = toFiniteNumber(fl.rx);
        const ry = toFiniteNumber(fl.ry);
        if (!Number.isFinite(rx) || !Number.isFinite(ry)) continue;
        ctx.beginPath();
        ctx.arc(rx * W, ry * H, 10, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 255, 200, 0.78)';
        ctx.fill();
      }
    }

    // Draw recent kill tracer lines (within last 2.5 seconds)
    const traceWindow = (replayData.tickrate || 64) * 2.5;
    for (const k of kills) {
      if (tick >= k.tick && tick - k.tick <= traceWindow && k.attackerPos && k.victimPos) {
        const ax = toFiniteNumber(k.attackerPos.rx);
        const ay = toFiniteNumber(k.attackerPos.ry);
        const vx = toFiniteNumber(k.victimPos.rx);
        const vy = toFiniteNumber(k.victimPos.ry);
        if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(vx) || !Number.isFinite(vy)) {
          continue;
        }
        ctx.strokeStyle = k.headshot ? 'rgba(255, 92, 92, 0.9)' : 'rgba(255, 210, 80, 0.8)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(ax * W, ay * H);
        ctx.lineTo(vx * W, vy * H);
        ctx.stroke();
      }
    }

    // Draw players + view cones
    for (const p of frame.players || []) {
      const rx = toFiniteNumber(p?.rx);
      const ry = toFiniteNumber(p?.ry);
      if (!Number.isFinite(rx) || !Number.isFinite(ry)) continue;
      const px = rx * W;
      const py = ry * H;
      const isCt = p.team === 'CT';
      const fill = isCt ? CT_COLOR : T_COLOR;

      if (!p.alive) {
        ctx.strokeStyle = isCt ? 'rgba(77,163,255,0.45)' : 'rgba(242,184,75,0.45)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(px - 4, py - 4); ctx.lineTo(px + 4, py + 4);
        ctx.moveTo(px + 4, py - 4); ctx.lineTo(px - 4, py + 4);
        ctx.stroke();
        continue;
      }

      // Yaw view cone
      const yawVal = toFiniteNumber(p.yaw);
      const rad = (-(Number.isFinite(yawVal) ? yawVal : 0) * Math.PI) / 180;
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.arc(px, py, 20, rad - 0.32, rad + 0.32);
      ctx.closePath();
      ctx.fillStyle = isCt ? 'rgba(77,163,255,0.2)' : 'rgba(242,184,75,0.2)';
      ctx.fill();

      // Player dot
      ctx.beginPath();
      ctx.arc(px, py, 6, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = p.hasC4 ? '#ff4d4d' : '#0b0e14';
      ctx.lineWidth = 1.8;
      ctx.stroke();

      // Player short label
      ctx.font = '10px ui-monospace, sans-serif';
      ctx.fillStyle = '#f0f6fc';
      ctx.textAlign = 'center';
      ctx.fillText(String(p.name || '').slice(0, 10), px, py - 9);
    }

    const fSec = toFiniteNumber(frame.sec);
    const durSec = toFiniteNumber(replayData.durationSec);
    timeEl.textContent = `${(Number.isFinite(fSec) ? fSec : 0).toFixed(1)}s / ${(Number.isFinite(durSec) ? durSec : 0).toFixed(1)}s · tick ${frame.tick}`;
  }

  function stepAnimation(ts) {
    if (destroyed || !playing) return;
    if (!lastTs) lastTs = ts;
    const dtSec = (ts - lastTs) / 1000;
    const frameInterval = frames.length > 1
      ? Math.max(0.03, (frames[1].sec - frames[0].sec) / speeds[speedIdx])
      : 0.125;
    if (dtSec >= frameInterval) {
      lastTs = ts;
      currentIdx += 1;
      if (currentIdx >= frames.length) {
        currentIdx = frames.length - 1;
        playing = false;
        playBtn.textContent = '播放';
        drawFrame(currentIdx);
        return;
      }
      slider.value = String(currentIdx);
      drawFrame(currentIdx);
    }
    rafId = requestAnimationFrame(stepAnimation);
  }

  on(playBtn, 'click', () => {
    playing = !playing;
    if (playing && currentIdx >= frames.length - 1) {
      currentIdx = 0;
      slider.value = '0';
    }
    playBtn.textContent = playing ? '暂停' : '播放';
    lastTs = 0;
    if (playing) rafId = requestAnimationFrame(stepAnimation);
    else if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  });

  on(speedBtn, 'click', () => {
    speedIdx = (speedIdx + 1) % speeds.length;
    speedBtn.textContent = `${speeds[speedIdx]}x`;
  });

  on(slider, 'input', () => {
    currentIdx = Math.max(0, Math.min(frames.length - 1, Number(slider.value) || 0));
    drawFrame(currentIdx);
  });

  on(markClipBtn, 'click', () => {
    const f = frames[currentIdx];
    if (!f || typeof onSelectClipRange !== 'function') return;
    const padTicks = Math.round((replayData.tickrate || 64) * 6);
    onSelectClipRange({
      roundNum: replayData.roundNum,
      startTick: Math.max(replayData.startTick, f.tick - padTicks),
      endTick: Math.min(replayData.endTick, f.tick + padTicks)
    });
  });

  ensureHeatmapCache();
  drawFrame(0);

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    playing = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (pendingRadarImg) {
      pendingRadarImg.onload = null;
      pendingRadarImg.onerror = null;
      pendingRadarImg = null;
    }
    radarImg = null;
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // Ignore cleanup errors on detached nodes
      }
    }
    cleanups.length = 0;
    if (heatmapCanvas) {
      heatmapCanvas.width = 0;
      heatmapCanvas.height = 0;
      heatmapCanvas = null;
    }
    root.remove();
  }

  return {
    destroy,
    unmount: destroy,
    setHeatmapMode: (mode) => setHeatmapMode(mode, { notify: false }),
    getHeatmapMode: () => heatmapMode
  };
}
