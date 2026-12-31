/**
 * Pure-data AI Esports Coach tactical review generator for CS2 `.dem` replays.
 * Computes opening duels, trade efficiency, utility effectiveness, kill/death spatial
 * heat zones, economy pressure, and Top 3 reviewable mistake rounds, with Markdown & HTML export.
 * Zero external dependencies.
 */
import { getMapMeta, worldToRadar, resolveCallout } from './map-data.js';
import { detectHighlights, detectLowlights } from './highlights.js';

const HTML_ESCAPE = Object.freeze({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' });
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPE[c]);
const pct = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 10 : 0);

/**
 * Resolve target player record from parsed demo summary (by steamId or fuzzy name match).
 * @param {Record<string, any>} summary
 * @param {string} [playerQuery]
 */
function resolveTargetPlayer(summary, playerQuery = '') {
  const players = Array.isArray(summary?.players) ? summary.players : [];
  if (!players.length) return null;
  const q = String(playerQuery || '').trim().toLowerCase();
  if (q) {
    const exact = players.find(
      (p) => String(p.steamId || p.steamid || '').toLowerCase() === q
        || String(p.name || '').toLowerCase() === q
    );
    if (exact) return exact;
    const partial = players.find(
      (p) => String(p.name || '').toLowerCase().includes(q)
        || String(p.steamId || p.steamid || '').toLowerCase().includes(q)
    );
    if (partial) return partial;
  }
  return [...players].sort((a, b) => (Number(b.kills) || 0) - (Number(a.kills) || 0))[0];
}

/**
 * Group world coordinates into spatial callout/grid heatmap clusters.
 * @param {Array<{ x: number | null, y: number | null, z?: number | null, place?: string, roundNum?: number }>} points
 * @param {any} mapMeta
 */
function buildHeatmapClusters(points, mapMeta) {
  /** @type {Map<string, { zone: string, count: number, sumRx: number, sumRy: number, rounds: number[] }>} */
  const buckets = new Map();
  const normalizedPoints = [];

  for (const pt of points) {
    const x = Number(pt.x);
    const y = Number(pt.y);
    const z = Number.isFinite(Number(pt.z)) ? Number(pt.z) : 0;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const radar = mapMeta ? worldToRadar(x, y, z, mapMeta, 1000) : null;
    const rx = radar ? Math.max(0, Math.min(1, radar.x / 1000)) : 0.5;
    const ry = radar ? Math.max(0, Math.min(1, radar.y / 1000)) : 0.5;
    const zone = resolveCallout(mapMeta, x, y, z, pt.place || '') || '未知区域';

    normalizedPoints.push({ rx: Math.round(rx * 1000) / 1000, ry: Math.round(ry * 1000) / 1000, zone, roundNum: pt.roundNum || 0 });
    const entry = buckets.get(zone) || { zone, count: 0, sumRx: 0, sumRy: 0, rounds: [] };
    entry.count += 1;
    entry.sumRx += rx;
    entry.sumRy += ry;
    if (pt.roundNum && !entry.rounds.includes(pt.roundNum)) entry.rounds.push(pt.roundNum);
    buckets.set(zone, entry);
  }

  const zones = Array.from(buckets.values())
    .map((b) => ({
      zone: b.zone,
      count: b.count,
      rx: Math.round((b.sumRx / b.count) * 1000) / 1000,
      ry: Math.round((b.sumRy / b.count) * 1000) / 1000,
      rounds: b.rounds.slice(0, 12)
    }))
    .sort((a, b) => b.count - a.count);

  return { points: normalizedPoints, topZones: zones.slice(0, 8) };
}

/**
 * Analyze a parsed CS2 demo summary and generate a structured tactical coach report.
 *
 * @param {Record<string, any>} summary Output of `parseDemoSummary()`
 * @param {{ player?: string }} [options]
 */
export function buildCoachReport(summary, { player = '' } = {}) {
  const target = resolveTargetPlayer(summary, player);
  const targetId = String(target?.steamId || target?.steamid || '');
  const targetName = String(target?.name || player || 'Player');
  const mapName = String(summary?.header?.mapName || summary?.mapName || 'unknown');
  const mapMeta = getMapMeta(mapName);
  const tickrate = Number(summary?.tickrate) || 64;
  const rounds = Array.isArray(summary?.rounds) ? summary.rounds : [];
  const kills = Array.isArray(summary?.kills) ? summary.kills : [];

  const isTarget = (id, name) => (
    (targetId && String(id || '') === targetId) ||
    (!targetId && name && String(name).toLowerCase() === targetName.toLowerCase())
  );

  // Per-round kill indexing
  /** @type {Map<number, Array<Record<string, any>>>} */
  const killsByRound = new Map();
  for (const k of kills) {
    const r = Number(k.roundNum ?? k.round ?? 0);
    if (!killsByRound.has(r)) killsByRound.set(r, []);
    killsByRound.get(r).push(k);
  }

  let openingKills = 0;
  let openingDeaths = 0;
  let tradedDeaths = 0;
  let untradedDeaths = 0;
  let flashAssistKills = 0;
  let blindDeaths = 0;
  let multiKillCounts = { k2: 0, k3: 0, k4: 0, k5: 0 };
  const killPoints = [];
  const deathPoints = [];
  const mistakeCandidates = [];
  const TRADE_WINDOW_TICKS = Math.round(tickrate * 4.5);

  for (const [roundNum, rKillsRaw] of killsByRound.entries()) {
    const rKills = [...rKillsRaw].sort((a, b) => (Number(a.tick) || 0) - (Number(b.tick) || 0));
    if (!rKills.length) continue;

    // Opening duel check
    const first = rKills[0];
    if (isTarget(first.attackerSteamId, first.attackerName)) openingKills += 1;
    if (isTarget(first.victimSteamId, first.victimName)) openingDeaths += 1;

    let roundTargetKills = 0;
    let roundTargetDeath = null;

    for (let i = 0; i < rKills.length; i += 1) {
      const k = rKills[i];
      if (isTarget(k.attackerSteamId, k.attackerName) && !isTarget(k.victimSteamId, k.victimName)) {
        roundTargetKills += 1;
        if (k.assistedFlash) flashAssistKills += 1;
        killPoints.push({
          x: k.attackerX ?? k.attacker_X ?? null,
          y: k.attackerY ?? k.attacker_Y ?? null,
          z: k.attackerZ ?? k.attacker_Z ?? 0,
          place: k.attackerPlace || '',
          roundNum
        });
      }
      if (isTarget(k.victimSteamId, k.victimName)) {
        roundTargetDeath = k;
        if (k.attackerBlind || k.victimBlind) blindDeaths += 1;
        deathPoints.push({
          x: k.victimX ?? k.victim_X ?? null,
          y: k.victimY ?? k.victim_Y ?? null,
          z: k.victimZ ?? k.victim_Z ?? 0,
          place: k.victimPlace || '',
          roundNum
        });
        // Check if teammate traded killer within 4.5s
        const deathTick = Number(k.tick) || 0;
        const killerId = String(k.attackerSteamId || '');
        const wasTraded = Boolean(killerId) && rKills.some(
          (later) => Number(later.tick) > deathTick
            && Number(later.tick) - deathTick <= TRADE_WINDOW_TICKS
            && String(later.victimSteamId || '') === killerId
        );
        if (wasTraded) tradedDeaths += 1;
        else untradedDeaths += 1;
      }
    }

    if (roundTargetKills === 2) multiKillCounts.k2 += 1;
    else if (roundTargetKills === 3) multiKillCounts.k3 += 1;
    else if (roundTargetKills === 4) multiKillCounts.k4 += 1;
    else if (roundTargetKills >= 5) multiKillCounts.k5 += 1;

    // Score reviewable mistake rounds (0-kill untraded opening death, early death, team-flash)
    if (roundTargetDeath && roundTargetKills === 0) {
      const isOpeningDeath = roundTargetDeath === first;
      const deathTick = Number(roundTargetDeath.tick) || 0;
      const killerId = String(roundTargetDeath.attackerSteamId || '');
      const wasTraded = Boolean(killerId) && rKills.some(
        (later) => Number(later.tick) > deathTick
          && Number(later.tick) - deathTick <= TRADE_WINDOW_TICKS
          && String(later.victimSteamId || '') === killerId
      );
      const severity = (isOpeningDeath ? 45 : 20) + (!wasTraded ? 35 : 0) + (roundTargetDeath.headshot ? 5 : 0);
      const zone = resolveCallout(
        mapMeta,
        Number(roundTargetDeath.victimX ?? roundTargetDeath.victim_X),
        Number(roundTargetDeath.victimY ?? roundTargetDeath.victim_Y),
        Number(roundTargetDeath.victimZ ?? roundTargetDeath.victim_Z) || 0,
        roundTargetDeath.victimPlace || ''
      ) || '交火区';
      const reasons = [];
      if (isOpeningDeath) reasons.push('首杀对枪落败');
      if (!wasTraded) reasons.push('阵亡后未被队友补枪（站位孤立）');
      if (!reasons.length) reasons.push('零击杀阵亡');
      mistakeCandidates.push({
        roundNum,
        severity,
        zone,
        weapon: String(roundTargetDeath.weapon || 'unknown'),
        killer: String(roundTargetDeath.attackerName || 'Opponent'),
        isOpeningDeath,
        wasTraded,
        summary: `第 ${roundNum} 回合在「${zone}」被 ${roundTargetDeath.attackerName || '对手'} (${roundTargetDeath.weapon || '武器'}) 击杀：${reasons.join('，')}。`,
        advice: isOpeningDeath && !wasTraded
          ? `首杀对枪前先用道具（闪光/烟雾）压缩对手架点角度，并确认队友处于 1.5 秒内可补枪距离。`
          : `在「${zone}」交火时优先依赖掩体与交叉火力，避免无道具干拉。`
      });
    }
  }

  // Highlights & lowlights integration
  let topHighlights = [];
  let lowlights = [];
  try {
    const hl = detectHighlights(summary, { player: targetId || targetName, maxClips: 5 });
    topHighlights = Array.isArray(hl?.clips) ? hl.clips : [];
  } catch {}
  try {
    const ll = detectLowlights(summary, { player: targetId || targetName, maxClips: 5 });
    lowlights = Array.isArray(ll?.clips) ? ll.clips : [];
  } catch {}

  const killsCount = Number(target?.kills) || 0;
  const deathsCount = Number(target?.deaths) || 0;
  const assistsCount = Number(target?.assists) || 0;
  const adr = Number(target?.adr) || 0;
  const hsPercent = Number(target?.hsPercent) || 0;
  const kdRatio = deathsCount > 0 ? Math.round((killsCount / deathsCount) * 100) / 100 : killsCount;
  const openingTotal = openingKills + openingDeaths;
  const openingWinRate = pct(openingKills, openingTotal);
  const tradeRate = pct(tradedDeaths, tradedDeaths + untradedDeaths);

  const killHeatmap = buildHeatmapClusters(killPoints, mapMeta);
  const deathHeatmap = buildHeatmapClusters(deathPoints, mapMeta);

  const topMistakeRounds = mistakeCandidates
    .sort((a, b) => b.severity - a.severity || a.roundNum - b.roundNum)
    .slice(0, 3);

  // Actionable coaching takeaways
  const recommendations = [];
  if (openingTotal >= 3 && openingWinRate < 45) {
    recommendations.push(`首杀胜率偏低（${openingKills}胜/${openingDeaths}负，${openingWinRate}%）：建议减少无道具干拉首对，优先让队友反闪或默认控图后再提速。`);
  } else if (openingKills >= 4 && openingWinRate >= 55) {
    recommendations.push(`首杀突破表现亮眼（${openingKills}胜/${openingDeaths}负，${openingWinRate}%）：继续保持前期控图压迫，并提醒队友跟紧补枪扩大优势。`);
  }
  if (untradedDeaths >= 4 && tradeRate < 35) {
    recommendations.push(`阵亡被补枪率仅 ${tradeRate}%（${untradedDeaths} 次孤立阵亡）：注意与队友保持同步节奏，减少单人脱节前压。`);
  }
  if (deathHeatmap.topZones.length > 0 && deathHeatmap.topZones[0].count >= 3) {
    const danger = deathHeatmap.topZones[0];
    recommendations.push(`高频阵亡热区集中在「${danger.zone}」（${danger.count} 次，回合 ${danger.rounds.join(', ')}）：建议复盘该点位站位与撤退路线，换用更灵活的非常规站位。`);
  }
  if (adr < 70 && rounds.length >= 10) {
    recommendations.push(`场均伤害 ADR 偏低（${adr.toFixed(1)}）：可提高手雷/燃烧弹前期消耗与残局保枪/反清时的输出效率。`);
  }
  if (!recommendations.length) {
    recommendations.push(`整体发挥稳健（K/D ${kdRatio}，ADR ${adr.toFixed(1)}，爆头率 ${hsPercent.toFixed(1)}%）：可重点复盘高光与残局节奏进一步拉高上限。`);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    mapName,
    mapDisplayName: mapMeta?.displayName || mapName,
    score: {
      ct: Number(summary?.score?.ct ?? summary?.ctScore ?? 0),
      t: Number(summary?.score?.t ?? summary?.tScore ?? 0),
      totalRounds: rounds.length
    },
    player: {
      name: targetName,
      steamId: targetId,
      team: String(target?.team || ''),
      kills: killsCount,
      deaths: deathsCount,
      assists: assistsCount,
      kdRatio,
      adr: Math.round(adr * 10) / 10,
      hsPercent: Math.round(hsPercent * 10) / 10,
      mvps: Number(target?.mvps) || 0
    },
    combat: {
      openingKills,
      openingDeaths,
      openingWinRate,
      tradedDeaths,
      untradedDeaths,
      tradeRate,
      multiKillCounts,
      flashAssistKills,
      blindDeaths
    },
    heatmaps: {
      kills: killHeatmap,
      deaths: deathHeatmap
    },
    topMistakeRounds,
    topHighlights: topHighlights.map((c) => ({
      id: c.id,
      roundNum: c.roundNum,
      title: c.title || `R${c.roundNum} ${c.killCount || 0}K`,
      killCount: c.killCount || 0,
      tags: c.tags || []
    })),
    lowlightCount: lowlights.length,
    recommendations
  };

  return {
    ...report,
    markdown: formatCoachReportMarkdown(report),
    html: formatCoachReportHtml(report)
  };
}

/**
 * Format coach report as crisp Chinese Markdown.
 * @param {Record<string, any>} r
 */
export function formatCoachReportMarkdown(r) {
  const lines = [
    `# CS2 AI 教练复盘报告 — ${r.player.name} (${r.mapDisplayName})`,
    '',
    `- **比分**：CT ${r.score.ct} : ${r.score.t} T（共 ${r.score.totalRounds} 回合）`,
    `- **核心战绩**：\`${r.player.kills} / ${r.player.deaths} / ${r.player.assists}\` · K/D \`${r.player.kdRatio}\` · ADR \`${r.player.adr}\` · 爆头率 \`${r.player.hsPercent}%\``,
    `- **首杀对枪**：${r.combat.openingKills} 胜 / ${r.combat.openingDeaths} 负（胜率 **${r.combat.openingWinRate}%**）`,
    `- **团队补枪率**：**${r.combat.tradeRate}%**（已补枪 ${r.combat.tradedDeaths} 次 / 孤立阵亡 ${r.combat.untradedDeaths} 次）`,
    `- **多杀统计**：2K×${r.combat.multiKillCounts.k2} · 3K×${r.combat.multiKillCounts.k3} · 4K×${r.combat.multiKillCounts.k4} · 5K×${r.combat.multiKillCounts.k5}`,
    '',
    '## 1. 高频阵亡与击杀热区',
    ''
  ];

  if (r.heatmaps.deaths.topZones.length) {
    lines.push('**高频阵亡区域**：');
    for (const z of r.heatmaps.deaths.topZones.slice(0, 5)) {
      lines.push(`- **${z.zone}**：${z.count} 次（回合 ${z.rounds.join(', ')}）`);
    }
    lines.push('');
  }
  if (r.heatmaps.kills.topZones.length) {
    lines.push('**高频击杀区域**：');
    for (const z of r.heatmaps.kills.topZones.slice(0, 5)) {
      lines.push(`- **${z.zone}**：${z.count} 次（回合 ${z.rounds.join(', ')}）`);
    }
    lines.push('');
  }

  lines.push('## 2. 本局关键失误 Top 3（重点复盘回合）', '');
  if (r.topMistakeRounds.length) {
    r.topMistakeRounds.forEach((m, idx) => {
      lines.push(`${idx + 1}. **R${m.roundNum} · ${m.zone}** — ${m.summary}`);
      lines.push(`   - 改进建议：${m.advice}`);
    });
  } else {
    lines.push('- 本局未检测到明显高危零击杀失误回合。');
  }

  lines.push('', '## 3. 教练综合建议', '');
  for (const rec of r.recommendations) {
    lines.push(`- ${rec}`);
  }

  if (r.topHighlights.length) {
    lines.push('', '## 4. 本局高光时刻', '');
    for (const hl of r.topHighlights) {
      lines.push(`- **R${hl.roundNum}**：${hl.title}${hl.tags?.length ? ` \`[${hl.tags.join(', ')}]\`` : ''}`);
    }
  }

  return `${lines.join('\n').trim()}\n`;
}

/**
 * Format coach report as a self-contained dark-mode HTML dashboard.
 * @param {Record<string, any>} r
 */
export function formatCoachReportHtml(r) {
  const mistakeHtml = r.topMistakeRounds.length
    ? r.topMistakeRounds.map((m, idx) =>
        `<div class="item"><strong>#${idx + 1} R${esc(m.roundNum)} · ${esc(m.zone)}</strong><p>${esc(m.summary)}</p><p class="advice">建议：${esc(m.advice)}</p></div>`
      ).join('')
    : '<p class="muted">本局未检测到高危失误回合。</p>';
  const recHtml = r.recommendations.map((rec) => `<li>${esc(rec)}</li>`).join('');
  const zoneHtml = r.heatmaps.deaths.topZones.slice(0, 5)
    .map((z) => `<span class="chip">${esc(z.zone)} ×${esc(z.count)}</span>`)
    .join('') || '<span class="muted">暂无数据</span>';

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8"/><title>CS2 教练复盘 — ${esc(r.player.name)}</title>
<style>
  body{margin:0;padding:24px;background:#0e1117;color:#e6edf3;font:14px/1.6 system-ui,sans-serif}
  main{max-width:860px;margin:0 auto;display:grid;gap:14px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
  .card{background:#161b22;border:1px solid #2b323d;border-radius:10px;padding:14px}
  .kpi-val{font-size:22px;font-weight:700;color:#58a6ff}.kpi-lbl{font-size:12px;color:#8b949e}
  .item{padding:10px 0;border-top:1px solid #262c36}.item:first-child{border-top:0}
  .advice{color:#7ee787;margin:4px 0 0}.muted{color:#8b949e}
  .chip{display:inline-block;margin:3px 6px 3px 0;padding:3px 9px;border-radius:99px;background:#21262d;font-size:12px}
</style></head>
<body><main>
  <div class="card"><h1 style="margin:0 0 6px;font-size:20px">CS2 AI 教练复盘 — ${esc(r.player.name)} (${esc(r.mapDisplayName)})</h1>
  <div class="muted">CT ${esc(r.score.ct)} : ${esc(r.score.t)} T · 共 ${esc(r.score.totalRounds)} 回合</div></div>
  <div class="grid">
    <div class="card"><div class="kpi-val">${esc(r.player.kills)}/${esc(r.player.deaths)}/${esc(r.player.assists)}</div><div class="kpi-lbl">K/D/A (K/D ${esc(r.player.kdRatio)})</div></div>
    <div class="card"><div class="kpi-val">${esc(r.player.adr)}</div><div class="kpi-lbl">ADR 场均伤害</div></div>
    <div class="card"><div class="kpi-val">${esc(r.combat.openingWinRate)}%</div><div class="kpi-lbl">首杀胜率 (${esc(r.combat.openingKills)}W/${esc(r.combat.openingDeaths)}L)</div></div>
    <div class="card"><div class="kpi-val">${esc(r.combat.tradeRate)}%</div><div class="kpi-lbl">阵亡补枪率</div></div>
  </div>
  <div class="card"><h2 style="margin:0 0 8px;font-size:15px">高频阵亡热区</h2>${zoneHtml}</div>
  <div class="card"><h2 style="margin:0 0 8px;font-size:15px">关键失误 Top 3</h2>${mistakeHtml}</div>
  <div class="card"><h2 style="margin:0 0 8px;font-size:15px">教练改进建议</h2><ul>${recHtml}</ul></div>
</main></body></html>`;
}
