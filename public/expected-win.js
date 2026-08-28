/**
 * Expected Win Calculator — factor-aware engine math for the dashboard.
 *
 * Computes expected win rate given strategy curve + zone multipliers + calibrated
 * tryAgain anchor + per-reward PACING. Mirrors distribution.engine.ts exactly:
 *
 *   effective_weight = base_weight
 *                    × distribution_factor  (strategy curve at current progress)
 *                    × zone_factor          (BOOST/REDUCED multipliers)
 *                    × pacing_factor        (per-reward drift correction, clamped 0.5–1.5)
 *
 * Try Again anchor stays at ×1.0. expectedWin = Σeffective / (Σeffective + anchor).
 *
 * Zero I/O — pure function. Works in browser (window.ExpectedWin) and Node (require()).
 *
 * Per-reward pacing inputs (quantity / distributedCount / available) are OPTIONAL:
 * they are attached by app.js from GET /api/rewards/stats/campaign. When absent,
 * pacing factors default to 1.0 and the availability filter is skipped, which is
 * equivalent to a pacing-OFF campaign with no live counters.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ExpectedWin = factory();
})(typeof self !== 'undefined' ? self : this, function () {

const INTENSITY = { LOW: 1, MEDIUM: 1.5, HIGH: 2 };

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function interpolateCurve(curve, progress) {
  if (!curve || curve.length === 0) return 1;
  const pts = curve.slice().sort((a, b) => a.position - b.position);
  if (progress <= pts[0].position) return pts[0].intensity;
  if (progress >= pts[pts.length - 1].position) return pts[pts.length - 1].intensity;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    if (progress >= a.position && progress <= b.position) {
      const t = (progress - a.position) / (b.position - a.position);
      return a.intensity + t * (b.intensity - a.intensity);
    }
  }
  return 1;
}

/**
 * Mirrors computePacingFactor in distribution.engine.ts.
 * drift = (actualDistributed − expectedByNow) / expectedTotal
 * factor = clamp(1 − drift × sensitivity, 0.5, 1.5)
 */
function computePacingFactor(enabled, actualDistributed, expectedTotal, progress, sensitivity) {
  if (!enabled) return 1.0;
  if (!(expectedTotal > 0)) return 1.0;
  if (!(progress > 0)) return 1.0;
  const expectedByNow = expectedTotal * progress;
  if (!(expectedByNow > 0)) return 1.0;
  const drift = (actualDistributed - expectedByNow) / expectedTotal;
  const raw = 1 - drift * sensitivity;
  return clamp(raw, 0.5, 1.5);
}

/**
 * compute(campaign, atMs, opts?)
 *
 * opts.liveWins — per-reward win counts from the CURRENT test run
 *   ({ rewardId: count }). During a live run the engine reads fresh counters
 *   every play, so its per-play pacing factor tightens as wins land. This models
 *   the MIDPOINT of the run: distributed = baseline + liveWins/2,
 *   available = baseline − liveWins/2. Without liveWins the snapshot (start-of-test
 *   or DB-current) is used as-is.
 */
function compute(campaign, atMs, opts) {
  if (!campaign) return null;
  opts = opts || {};
  const liveWins = opts.liveWins || {};
  const dc = campaign.distributionConfig || {};
  const rewards = campaign.rewards || [];
  const zones = campaign.distributionZones || dc.distributionZones || [];
  const p = campaign.tryAgainPercent ?? 30;
  const strategy = (dc.strategy || 'EVEN').toUpperCase();
  const customCurve = dc.customCurve || [];
  const pacingEnabled = !!dc.pacingEnabled;
  const pacingSensitivity = dc.pacingSensitivity ?? 2.0;

  // --- progress ---
  const start = campaign.startDate ? new Date(campaign.startDate).getTime() : 0;
  const end = campaign.endDate ? new Date(campaign.endDate).getTime() : 0;
  let progress = 0;
  if (end > start) {
    progress = Math.max(0, Math.min(1, (atMs - start) / (end - start)));
  }
  const elapsedH = ((atMs - start) / 3600000).toFixed(1);

  // --- distribution factor ---
  let distFactor;
  switch (strategy) {
    case 'EARLY':   distFactor = 1.5 - progress; break;
    case 'LATE':    distFactor = 0.5 + progress; break;
    case 'CUSTOM':  distFactor = interpolateCurve(customCurve, progress); break;
    default:        distFactor = 1; break;
  }

  // --- zone effects ---
  let blackout = false;
  let restrictedAllow = null;
  const activeZones = [];
  for (const z of zones) {
    const zs = z.startsAt ? new Date(z.startsAt).getTime() : 0;
    const ze = z.endsAt ? new Date(z.endsAt).getTime() : Infinity;
    if (atMs >= zs && atMs < ze) {
      activeZones.push(z);
      if (z.zoneType === 'NO_REWARD') blackout = true;
      if (z.zoneType === 'RESTRICTED') restrictedAllow = z.allowedRewardIds || [];
    }
  }
  const blackoutName = activeZones.find(z => z.zoneType === 'NO_REWARD')?.name;
  const restrictedName = activeZones.find(z => z.zoneType === 'RESTRICTED')?.name;

  // Midpoint counter adjustment: the engine saw counters advance during the run.
  const distributedAt = (r) => {
    const rid = r.rewardId || r.id;
    const base = r.distributedCount ?? 0;
    return base + ((liveWins[rid] || 0) / 2);
  };
  const availableAt = (r) => {
    const rid = r.rewardId || r.id;
    const base = r.available;
    if (base === undefined) return undefined;
    return base - ((liveWins[rid] || 0) / 2);
  };

  // --- eligibility filter (mirrors engine Step 2) ---
  // Drop weight<=0 (disabled) and, when live counters are attached, available<=0 (out of stock).
  const hasLiveStats = rewards.some(r => r.quantity !== undefined || r.available !== undefined);
  const excluded = { disabled: [], outOfStock: [] };
  const eligible = rewards.filter(r => {
    if ((r.weight ?? 1) <= 0) { excluded.disabled.push(r); return false; }
    if (hasLiveStats) {
      const avail = availableAt(r);
      if (avail !== undefined && avail <= 0) { excluded.outOfStock.push(r); return false; }
    }
    if (restrictedAllow && restrictedAllow.length > 0) {
      return restrictedAllow.includes(r.rewardId || r.id);
    }
    return true;
  });

  // --- zone factor (product of boost/reduced multipliers) ---
  let zoneFactor = 1;
  const boostReduce = activeZones.filter(z => z.zoneType === 'BOOST' || z.zoneType === 'REDUCED');
  for (const z of boostReduce) {
    const mult = INTENSITY[z.intensity] ?? 1;
    zoneFactor *= z.zoneType === 'BOOST' ? mult : (1 / mult);
  }

  // --- pool math (mirrors engine Step 3.2 + Step 4 + Step 5) ---
  // R = sum of BASE weights in the eligible pool (Try Again excluded).
  const R = eligible.reduce((sum, r) => sum + (r.weight ?? 0), 0);
  const nominalWin = p >= 100 ? 0 : (100 - p);
  let expectedWin = 0;
  let anchorWeight = 0;
  let effectivePool = 0;
  let effectiveSum = 0;
  const pacingPerReward = {};

  if (blackout) {
    expectedWin = 0;
  } else if (R > 0 && p < 100) {
    // Calibrated anchor — same formula as the engine.
    anchorWeight = (R * p) / (100 - p);

    // Per-reward effective weights: base × distFactor × zoneFactor × pacingFactor.
    // Try Again anchor is not a real reward here; it stays at ×1.0 (added separately).
    // Pacing uses MIDPOINT counters (baseline + liveWins/2) — the engine reads
    // live counters per play, so this reflects what it actually saw on average.
    const effectiveWeights = eligible.map(r => {
      const expectedTotal = r.quantity ?? r.maxAllocations ?? 0;
      const actualDistributed = distributedAt(r);
      const pacingFactor = computePacingFactor(
        pacingEnabled,
        actualDistributed,
        expectedTotal,
        progress,
        pacingSensitivity,
      );
      pacingPerReward[r.rewardId || r.id] = pacingFactor;
      return (r.weight ?? 0) * distFactor * zoneFactor * pacingFactor;
    });

    effectiveSum = effectiveWeights.reduce((s, w) => s + w, 0);
    effectivePool = effectiveSum + anchorWeight;
    expectedWin = effectiveSum / effectivePool * 100;
  }

  // --- per-reward shares among wins (factor-adjusted) ---
  const rewardShares = eligible.map((r, i) => {
    const rid = r.rewardId || r.id;
    const w = r.weight ?? 0;
    const eff = blackout || effectiveSum <= 0
      ? 0
      : w * distFactor * zoneFactor * (pacingPerReward[rid] ?? 1);
    return {
      id: rid,
      weight: w,
      eligible: true,
      pacingFactor: pacingPerReward[rid] ?? 1,
      shareAmongWins: blackout || effectiveSum <= 0 ? 0 : (eff / effectiveSum) * 100,
    };
  });

  // --- breakdown reason ---
  const parts = [];
  if (strategy !== 'EVEN') parts.push(`${strategy} ×${distFactor.toFixed(2)}`);
  if (activeZones.length) {
    parts.push(activeZones.map(z =>
      z.zoneType === 'RESTRICTED' ? `${z.zoneType}(${(z.allowedRewardIds||[]).length})`
      : `${z.zoneType}-${z.intensity}`
    ).join(' '));
    if (boostReduce.length) parts.push(`zone ×${zoneFactor.toFixed(2)}`);
  }
  if (blackout) parts.push('BLOCKED (all lose)');

  const pacingFactors = Object.values(pacingPerReward);
  if (pacingEnabled && pacingFactors.length) {
    const avg = pacingFactors.reduce((s, f) => s + f, 0) / pacingFactors.length;
    parts.push(`pacing ${avg >= 1 ? '×' : '×'}${avg.toFixed(2)} avg`);
  }

  // --- drivers: cascade attribution (strategy → zones → pacing) ---
  // Each ppImpact is measured against the previous stage so contributions sum
  // exactly to (expectedWin − nominalWin). Mirrors the engine's factor pipeline.
  const drivers = [];

  const winAt = (factorProduct) => {
    // effectiveSum under a partial factor product with a fixed anchor
    if (blackout || R <= 0 || p >= 100) return 0;
    const eff = eligible.reduce((s, r) => s + (r.weight ?? 0) * factorProduct, 0);
    const anchor = (R * p) / (100 - p);
    return (eff / (eff + anchor)) * 100;
  };

  if (blackout) {
    drivers.push({
      kind: 'blackout',
      direction: 'suppress',
      factor: 0,
      ppImpact: -nominalWin,
      detail: 'NO_REWARD zone active — all plays lose by design',
    });
  } else if (R > 0 && p < 100) {
    let stage = nominalWin;

    // Strategy
    if (Math.abs(distFactor - 1) > 1e-9) {
      const next = winAt(distFactor);
      drivers.push({
        kind: 'strategy',
        direction: distFactor > 1 ? 'boost' : 'suppress',
        factor: distFactor,
        ppImpact: next - stage,
        detail: `${strategy} curve at ${(progress * 100).toFixed(1)}% progress → ×${distFactor.toFixed(2)}`,
      });
      stage = next;
    }

    // Zones
    if (Math.abs(zoneFactor - 1) > 1e-9) {
      const next = winAt(distFactor * zoneFactor);
      drivers.push({
        kind: 'zone',
        direction: zoneFactor > 1 ? 'boost' : 'suppress',
        factor: zoneFactor,
        ppImpact: next - stage,
        detail: `active ${boostReduce.map(z => `${z.zoneType}-${z.intensity}`).join('+')} zones → ×${zoneFactor.toFixed(2)}`,
      });
      stage = next;
    }

    // Pacing
    const paced = pacingEnabled && pacingFactors.some(f => Math.abs(f - 1) > 1e-9);
    if (paced) {
      const next = expectedWin; // full factor product already computed above
      const avg = pacingFactors.reduce((s, f) => s + f, 0) / pacingFactors.length;
      drivers.push({
        kind: 'pacing',
        direction: avg > 1 ? 'boost' : 'suppress',
        factor: avg,
        ppImpact: next - stage,
        detail: `pacing ${avg >= 1 ? '×' : '×'}${avg.toFixed(2)} avg (sens ${pacingSensitivity})`,
      });
      stage = next;
    }
  }

  // Stockout / disabled
  const dropped = [...excluded.outOfStock, ...excluded.disabled];
  if (dropped.length) {
    drivers.push({
      kind: 'stockout',
      direction: 'suppress',
      factor: 0,
      ppImpact: null, // exact impact depends on remaining pool; shown as info
      detail: `${dropped.map(r => `${(r.rewardId || r.id).slice(0, 8)}…`).join(', ')} removed from pool (${excluded.outOfStock.length} out of stock, ${excluded.disabled.length} disabled) → loss share rises`,
    });
  }

  // Restricted zone
  if (restrictedAllow && restrictedAllow.length > 0) {
    drivers.push({
      kind: 'restricted',
      direction: 'neutral',
      factor: 1,
      ppImpact: null,
      detail: `RESTRICTED zone narrows pool to ${restrictedAllow.length} of ${rewards.length} rewards`,
    });
  }

  // Score gates (skill games) — flag only, not numerically modeled
  const scoreGated = rewards.some(r => (r.targetScore ?? 0) > 0);
  if (scoreGated) {
    drivers.push({
      kind: 'scoregate',
      direction: 'neutral',
      factor: 1,
      ppImpact: null,
      detail: 'score-gated rewards present; expected assumes submitted scores clear thresholds',
    });
  }

  drivers.sort((a, b) => (Math.abs(b.ppImpact ?? 0) - Math.abs(a.ppImpact ?? 0)));

  return {
    ok: true,
    nominalWin,
    expectedWin: Math.round(expectedWin * 10) / 10,
    progress: Math.round(progress * 1000) / 10,
    distFactor: Math.round(distFactor * 100) / 100,
    zoneFactor: Math.round(zoneFactor * 100) / 100,
    blackout,
    blackoutName,
    restrictedName,
    activeZoneNames: activeZones.map(z => z.zoneType),
    anchorWeight: Math.round(anchorWeight * 100) / 100,
    effectivePool: Math.round(effectivePool),
    pacingEnabled,
    rewardShares,
    drivers,
    scoreGated,
    hasLiveStats,
    reason: parts.join(' · ') || 'flat (EVEN, no zones)',
  };
}

return { compute };
});