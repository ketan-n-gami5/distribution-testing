/**
 * Drift Note builder — explains the observed-vs-expected win-rate divergence
 * using ONLY the factors the distribution engine actually applies. Every line
 * is derived from the drivers computed by expected-win.js; no hardcoded prose.
 *
 * Works in browser (window.DriftNote) and Node (require()).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DriftNote = factory();
})(typeof self !== 'undefined' ? self : this, function () {

const DIRECTION = {
  boost: 'boosts win rate',
  suppress: 'suppresses win rate',
  neutral: '',
};

function fmtPp(v) {
  if (v === null || v === undefined || !isFinite(v)) return null;
  const s = v > 0 ? '+' : '';
  return `${s}${v.toFixed(1)}pp`;
}

function driverLine(d) {
  const sign = fmtPp(d.ppImpact);
  const dir = DIRECTION[d.direction] || '';
  const impact = sign ? ` (${sign}, ${dir})` : '';
  return `- **${d.kind}**: ${d.detail}${impact}`;
}

/**
 * @param factorCalc   result of ExpectedWin.compute(...)
 * @param observedWin  observed win rate in % (number)
 * @param plays        total completed plays (for the CI band)
 * @returns markdown string (may be empty if no calc)
 */
function buildDriftNote(factorCalc, observedWin, plays) {
  if (!factorCalc) return '';
  const lines = [];
  const drivers = (factorCalc.drivers || []).filter(d => d.kind !== 'noise');

  // Pacing is configured but live counters weren't attached — the expected win
  // CANNOT model pacing, so any observed-expected gap is likely a data gap, not
  // an engine error. Say that explicitly instead of blaming a mismatch.
  if (factorCalc.pacingEnabled && !factorCalc.hasLiveStats) {
    lines.push('Pacing is ON for this campaign, but live per-reward counters were not attached (requires the merchant cookie via the inspector tab). Without counters the expected win cannot model pacing, so the configured factors below are incomplete — the real expected win will be lower/higher per the pacing formula.');
  }

  if (drivers.length) {
    lines.push('Divergence from the configured win rate is explained by engine factors:');
    drivers.forEach(d => lines.push(driverLine(d)));
  }

  // Statistical closeout — compare residual gap to the 95% CI band.
  const expected = factorCalc.expectedWin;
  if (isFinite(expected) && isFinite(observedWin) && plays > 0) {
    const p = expected / 100;
    const ci = 1.96 * Math.sqrt((p * (1 - p)) / plays) * 100;
    const gap = Math.abs(observedWin - expected);
    const band = `95% CI ±${ci.toFixed(1)}pp over ${plays.toLocaleString()} plays`;
    if (gap <= ci) {
      lines.push(`Observed ${observedWin.toFixed(1)}% vs expected ${expected.toFixed(1)}% — the ${gap.toFixed(1)}pp gap is within the ${band}; remaining difference is sampling noise, not engine error.`);
    } else {
      const cause = factorCalc.pacingEnabled && !factorCalc.hasLiveStats
        ? 'Residual divergence is most likely because pacing counters were not attached — attach the merchant cookie and re-run to get the pacing-aware expectation.'
        : 'Residual divergence is not explained by configured factors; investigate counters/config mismatch.';
      lines.push(`Observed ${observedWin.toFixed(1)}% vs expected ${expected.toFixed(1)}% — the ${gap.toFixed(1)}pp gap EXCEEDS the ${band}. ${cause}`);
    }
  }

  return lines.join('\n');
}

return { buildDriftNote };
});