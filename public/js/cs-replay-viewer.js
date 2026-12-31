// Interactive 2D Tactical Minimap Replay Viewer for CS2 Demo Studio (zero external dependencies).
// Renders live player positions, yaw view cones, smokes/molotovs/flashes, kill markers,
// playback speed controls, and one-click clip start/end marker selection on HTML5 Canvas.

/**
 * Mount an interactive 2D CS2 tactical replay canvas inside `hostEl`.
 *
 * @param {{
 *   hostEl: HTMLElement,
 *   replayData: Record<string, any>,
 *   onSelectClipRange?: (range: { startTick: number, endTick: number, roundNum: number }) => void
 * }} opts
 */
export function mountCsReplayViewer({ hostEl, replayData, onSelectClipRange } = {}) {
  if (!hostEl || !replayData || !Array.isArray(replayData.frames) || !replayData.frames.length) {
    return null;
  }

  hostEl.textContent = '';
  const frames = replayData.frames;
  const kills = Array.isArray(replayData.kills) ? replayData.kills : [];
  const smokes = Array.isArray(replayData.smokes) ? replayData.smokes : [];
  const infernos = Array.isArray(replayData.infernos) ? replayData.infernos : [];
  const flashes = Array.isArray(replayData.flashes) ? replayData.flashes : [];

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
    chip.textContent = `${k.sec.toFixed(1)}s ${k.attacker} → ${k.victim} (${k.weapon})`;
    chip.addEventListener('click', () => {
      const idx = frames.findIndex((f) => f.tick >= k.tick);
      if (idx >= 0) {
        currentIdx = idx;
        slider.value = String(idx);
        drawFrame(idx);
      }
    });
    killStrip.appendChild(chip);
  }

  root.append(header, canvas, controls, killStrip);
  hostEl.appendChild(root);

  // Load radar PNG background gracefully (falls back to tactical grid if unavailable)
  let radarImg = null;
  if (replayData.radarUrl && typeof Image === 'function') {
    const img = new Image();
    img.onload = () => {
      radarImg = img;
      drawFrame(currentIdx);
    };
    img.src = replayData.radarUrl;
  }

  let currentIdx = 0;
  let playing = false;
  let rafId = null;
  let lastTs = 0;

  function drawFrame(idx) {
    if (!ctx) return;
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

    const tick = frame.tick;

    // Draw active smokes & infernos
    for (const s of smokes) {
      if (tick >= s.startTick && tick <= s.endTick) {
        ctx.beginPath();
        ctx.arc(s.rx * W, s.ry * H, 18, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(205, 215, 226, 0.52)';
        ctx.fill();
      }
    }
    for (const inf of infernos) {
      if (tick >= inf.startTick && tick <= inf.endTick) {
        ctx.beginPath();
        ctx.arc(inf.rx * W, inf.ry * H, 14, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 110, 48, 0.55)';
        ctx.fill();
      }
    }
    for (const fl of flashes) {
      if (tick >= fl.startTick && tick <= fl.endTick) {
        ctx.beginPath();
        ctx.arc(fl.rx * W, fl.ry * H, 10, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 255, 200, 0.78)';
        ctx.fill();
      }
    }

    // Draw recent kill tracer lines (within last 2.5 seconds)
    const traceWindow = (replayData.tickrate || 64) * 2.5;
    for (const k of kills) {
      if (tick >= k.tick && tick - k.tick <= traceWindow && k.attackerPos && k.victimPos) {
        ctx.strokeStyle = k.headshot ? 'rgba(255, 92, 92, 0.9)' : 'rgba(255, 210, 80, 0.8)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(k.attackerPos.rx * W, k.attackerPos.ry * H);
        ctx.lineTo(k.victimPos.rx * W, k.victimPos.ry * H);
        ctx.stroke();
      }
    }

    // Draw players + view cones
    for (const p of frame.players || []) {
      const px = p.rx * W;
      const py = p.ry * H;
      const isCt = p.team === 'CT';
      const fill = isCt ? '#4da3ff' : '#f2b84b';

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
      const rad = (-p.yaw * Math.PI) / 180;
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

    timeEl.textContent = `${frame.sec.toFixed(1)}s / ${(replayData.durationSec || 0).toFixed(1)}s · tick ${frame.tick}`;
  }

  function stepAnimation(ts) {
    if (!playing) return;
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

  playBtn.addEventListener('click', () => {
    playing = !playing;
    if (playing && currentIdx >= frames.length - 1) {
      currentIdx = 0;
      slider.value = '0';
    }
    playBtn.textContent = playing ? '暂停' : '播放';
    lastTs = 0;
    if (playing) rafId = requestAnimationFrame(stepAnimation);
    else if (rafId) cancelAnimationFrame(rafId);
  });

  speedBtn.addEventListener('click', () => {
    speedIdx = (speedIdx + 1) % speeds.length;
    speedBtn.textContent = `${speeds[speedIdx]}x`;
  });

  slider.addEventListener('input', () => {
    currentIdx = Math.max(0, Math.min(frames.length - 1, Number(slider.value) || 0));
    drawFrame(currentIdx);
  });

  markClipBtn.addEventListener('click', () => {
    const f = frames[currentIdx];
    if (!f || typeof onSelectClipRange !== 'function') return;
    const padTicks = Math.round((replayData.tickrate || 64) * 6);
    onSelectClipRange({
      roundNum: replayData.roundNum,
      startTick: Math.max(replayData.startTick, f.tick - padTicks),
      endTick: Math.min(replayData.endTick, f.tick + padTicks)
    });
  });

  drawFrame(0);

  return {
    destroy() {
      playing = false;
      if (rafId) cancelAnimationFrame(rafId);
      root.remove();
    }
  };
}
