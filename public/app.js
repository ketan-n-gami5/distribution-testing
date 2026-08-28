
// ═══════════════════════════════════════════════════════════════════════════════
// ██  GAMI5 LOAD TEST DASHBOARD v2 — COMPLETE SIMULATION ENGINE
// ═══════════════════════════════════════════════════════════════════════════════

const STORAGE_KEY = 'gami5_dashboard_v2';

// ── GLOBAL STATE ─────────────────────────────────────────────────────────────

let CFG = {};
let state = null;
let baselineDbAnalytics = null;
let cachedCampaignData = null;
let rpsChart = null;
let latChart = null;

// Chart tracking (for computing live deltas)
let chartHistory = { labels: [], rps: [], p50: [], p80: [], p95: [] };
let lastPlaysCompleted = 0;
let chartTick = 0;
let logCount = 0;
let allLogs = [];
let analyticsRefreshTimer = null;

// Campaign-aware auto-config state
let campaignLimits = null;          // { daily, weekly, monthly, campaign } from the public endpoint
let campaignLimitsCampaignId = null; // which campaign the cached limits belong to
// Neutral "typical flow" used by the estimate — updated only from HEALTHY completed
// runs, so a previous collapse can never leak into the prediction.
let lastHealthyFlowMs = 300;
const MAX_SPAWN_PLAYERS = 10000;    // practical identity cap for the in-browser sim

// Player Pool State
let pool = {
  all: [],        // All generated players
  available: [],  // Set of indices of available players
  active: new Set(),    // Currently checked out (in-flight)
  cooldown: new Map(),  // index → { until: timestamp, nextAvailableAt? }
  retired: new Set(),   // Permanently retired (only for errors beyond retry)
  stats: null,
  lat: null,
};

// ── TABS NAVIGATION ──────────────────────────────────────────────────────────

function setBadges(text, cls) {
  const badge = document.getElementById('status-badge');
  if (badge) { badge.textContent = text; badge.className = cls; }
  const sim = document.getElementById('badge-sim');
  if (sim) { sim.textContent = text.toUpperCase(); }
}

document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const tabId = btn.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    const pane = document.getElementById(tabId);
    if (pane) pane.classList.add('active');
    if (tabId === 'tab-players') renderPlayerTable();
    if (tabId === 'tab-analytics') fetchLiveAnalyticsAudit();
    if (tabId === 'tab-campaign') fetchCampaignPreview();
    saveConfig();
  });
});

function toggleSection(sectionId) {
  document.getElementById(sectionId).classList.toggle('collapsed');
}

// ── TOAST NOTIFICATIONS ──────────────────────────────────────────────────────

function showToast(msg, type = 'info', duration = 4000) {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = msg;
  container.appendChild(toast);
  setTimeout(() => {
    toast.classList.add('removing');
    setTimeout(() => toast.remove(), 300);
  }, duration);
}

// ── DURATION PARSER ──────────────────────────────────────────────────────────

function parseDuration(str) {
  if (!str) return null;
  str = str.trim().toLowerCase();
  if (str === '∞' || str === 'inf' || str === 'infinite') return Infinity;
  const match = str.match(/^(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|hr|d|day)?s?$/);
  if (!match) {
    const num = parseFloat(str);
    return isNaN(num) ? null : num * 1000; // bare number = seconds
  }
  const val = parseFloat(match[1]);
  const unit = match[2] || 's';
  switch (unit) {
    case 's': case 'sec': return val * 1000;
    case 'm': case 'min': return val * 60 * 1000;
    case 'h': case 'hr':  return val * 3600 * 1000;
    case 'd': case 'day': return val * 86400 * 1000;
    default: return val * 1000;
  }
}

function formatDuration(ms) {
  if (ms === Infinity) return '∞';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

// ── CONFIGURATION ────────────────────────────────────────────────────────────

function readConfig() {
  const durationStr = document.getElementById('cfg-duration').value;
  const durationMs = parseDuration(durationStr);

  const rpsInput = document.getElementById('cfg-rps');
  let burstSize = 100, intervalMs = 1000;
  if (rpsInput) {
    const rps = parseInt(rpsInput.value);
    // Use 1-second intervals (batching) to prevent Node.js event loop starvation on local machines.
    // Firing every 100ms forces too many context switches and artificially inflates latency.
    intervalMs = 1000;
    burstSize = rps;
  } else {
    burstSize = parseInt(document.getElementById('cfg-burst').value);
    intervalMs = parseInt(document.getElementById('cfg-interval').value);
  }

  CFG = {
    baseUrl:      document.getElementById('cfg-url').value.replace(/\/$/, '').trim(),
    campaignId:   (document.getElementById('cfg-campaign').value || '').trim(),
    playerCount:  parseInt(document.getElementById('cfg-players').value),
    burstSize:    burstSize,
    intervalMs:   intervalMs,
    thinkMinMs:   parseInt(document.getElementById('cfg-think-min').value),
    thinkMaxMs:   parseInt(document.getElementById('cfg-think-max').value),
    durationMs:   durationMs,
    durationStr:  durationStr,
    p70:          parseInt(document.getElementById('cfg-p70').value),
    p80:          parseInt(document.getElementById('cfg-p80').value),
    p95:          parseInt(document.getElementById('cfg-p95').value),
    cookie:       document.getElementById('cfg-cookie').value.trim(),
    stickySession: document.getElementById('cfg-sticky') ? document.getElementById('cfg-sticky').checked : false,
  };

  // Attach the campaign-aware plan (limits read from the public endpoint)
  const plan = computeAutoPlan(CFG);
  Object.assign(CFG, plan);
  CFG.campaignLimits = campaignLimits;

  document.getElementById('lbl-active-campaign').textContent = CFG.campaignId ? `${CFG.campaignId.slice(0, 8)}…` : '—';
  updateCookieStatus();
  updateEnvBadge();
  return CFG;
}

// ── CAMPAIGN-AWARE AUTO-CONFIG ────────────────────────────────────────────────

// Fetch the campaign's real distribution limits from the public endpoint so the
// test can be sized correctly (no manual guesswork, no accidental limit blocks).
async function ensureCampaignLimits() {
  const id = (document.getElementById('cfg-campaign').value || '').trim();
  if (!id || (campaignLimitsCampaignId === id && campaignLimits)) return;

  try {
    const res = await apiFetch('GET', `/api/campaigns/${encodeURIComponent(id)}/public`);
    const data = res.json?.data ?? res.json;
    const dc = data?.distributionConfig || {};
    window.campaignPublicData = data;
    campaignLimits = {
      daily:   dc.dailyLimit ?? null,
      weekly:  dc.weeklyLimit ?? null,
      monthly: dc.monthlyLimit ?? null,
      campaign: dc.campaignLimit ?? null,
      tryAgainPercent: data.tryAgainPercent ?? null,
    };
    campaignLimitsCampaignId = id;
    showToast('Campaign limits loaded: ' + fmtLimits(campaignLimits), 'success');
  } catch (e) {
    campaignLimits = null;
    campaignLimitsCampaignId = id;
    showToast('Could not fetch campaign limits — assuming no limits', 'info');
  }
  const lbl = document.getElementById('lbl-limits');
  if (lbl) {
    lbl.textContent = campaignLimits ? `limits: ${fmtLimits(campaignLimits)}` : 'limits: not loaded';
    lbl.classList.toggle('loaded', !!campaignLimits);
  }
  updateOverview();
}

function fmtLimits(lim) {
  const f = (v) => (v > 0 ? String(v) : '∞');
  return `daily ${f(lim?.daily)} · weekly ${f(lim?.weekly)} · monthly ${f(lim?.monthly)} · campaign ${f(lim?.campaign)}`;
}

// Compact chip row for all four campaign limit fields — unset → ∞.
function limitsChipsHtml(lim) {
  if (!lim) return '<span style="color:var(--text-dim)">not loaded</span>';
  const chip = (label, v) =>
    `<span style="display:inline-flex;align-items:center;gap:4px;background:var(--bg-2);border:1px solid var(--border-subtle);border-radius:5px;padding:1px 7px;font-family:var(--mono);font-size:10px;color:${v > 0 ? 'var(--text-secondary)' : 'var(--text-dim)'};"><span style="color:var(--text-dim);">${label}</span> ${v > 0 ? v.toLocaleString() : '∞'}</span>`;
  return [['daily', lim.daily], ['weekly', lim.weekly], ['monthly', lim.monthly], ['campaign', lim.campaign]]
    .map(([l, v]) => chip(l, v)).join(' ');
}

function fmtN(n) {
  if (n === Infinity) return '∞';
  if (n === undefined || n === null) return '—';
  return n.toLocaleString();
}

// Segmented "Session Model" control (Worst-case vs Sticky). Keeps a hidden
// #cfg-sticky checkbox in sync because readConfig() reads it.
function stickyMode(mode) {
  const cb = document.getElementById('cfg-sticky');
  if (cb) cb.checked = mode === 'sticky';
  document.querySelectorAll('#seg-session .seg-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.sess === mode));
  updateOverview();
}

function initStickySeg() {
  const cb = document.getElementById('cfg-sticky');
  const mode = cb && cb.checked ? 'sticky' : 'worst';
  document.querySelectorAll('#seg-session .seg-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.sess === mode));
}

// Compute how the test should be configured given the campaign's real limits.
// Returns the plan fields that readConfig attaches to CFG (used by both the
// live estimate and the auto-generated report).
function computeAutoPlan(cfg) {
  const burstRate = cfg.burstSize && cfg.intervalMs ? (cfg.burstSize / cfg.intervalMs) * 1000 : 0;
  const D = cfg.durationMs ?? 0;
  const lim = campaignLimits || {};

  // Calendar windows are per-day/week/month; a sub-day test still burns one
  // window (the current day/week/month).
  const Ddays   = D === Infinity ? Infinity : Math.max(1, Math.ceil(D / 86400000));
  const Dweeks  = D === Infinity ? Infinity : Math.max(1, Math.ceil(D / 604800000));
  const Dmonths = D === Infinity ? Infinity : Math.max(1, Math.ceil(D / 2592000000));

  const limDaily   = lim.daily   > 0 ? lim.daily : Infinity;
  const limWeekly  = lim.weekly  > 0 ? lim.weekly : Infinity;
  const limMonthly = lim.monthly > 0 ? lim.monthly : Infinity;
  const limCampaig = lim.campaign> 0 ? lim.campaign : Infinity;

  const playsPerPlayer = Math.min(
    limCampaig,
    limDaily * Ddays,
    limWeekly * Dweeks,
    limMonthly * Dmonths,
  );

  const totalPlays = D === Infinity ? Infinity : burstRate * (D / 1000);

  // Pool recycling: each player occupies a slot for one full cycle (think + flow).
  // Chunked dispatch spreads checkouts across the interval, so only a small
  // buffer above the in-flight count is needed (no full-burst-free-at-once).
  const avgThinkMs = ((cfg.thinkMinMs ?? 1000) + (cfg.thinkMaxMs ?? 3000)) / 2;
  const cycleMs = avgThinkMs + lastHealthyFlowMs;
  const recyclingPlayers = burstRate > 0 && cycleMs > 0
    ? Math.ceil(burstRate * (cycleMs / 1000)) + Math.max(5, Math.ceil(cfg.burstSize * 0.2))
    : 0;

  // "Unique users served" is only meaningful when the per-player limit BINDS —
  // i.e. the campaign's cap is smaller than the total plays, so at least some
  // user would hit their limit and a fresh user must take over. Otherwise reach
  // is unconstrained (every play could be a distinct user) → show unbounded.
  const limitBinds = totalPlays !== Infinity && playsPerPlayer !== Infinity && playsPerPlayer < totalPlays;
  const limitPlayers = limitBinds ? Math.ceil(totalPlays / playsPerPlayer) : 0;
  const requiredPlayers = Math.max(recyclingPlayers, limitPlayers);
  const usersServed = limitBinds ? limitPlayers : Infinity;

  const limitingFactor =
    recyclingPlayers >= limitPlayers ? 'Pool recycling (cycle time)' : 'Player limits (per-user cap)';

  return {
    burstRate,
    playsPerPlayer: isFinite(playsPerPlayer) ? playsPerPlayer : Infinity,
    totalPlays: totalPlays === Infinity ? Infinity : Math.floor(totalPlays),
    requiredPlayers: requiredPlayers === Infinity ? Infinity : requiredPlayers,
    usersServed: usersServed === Infinity ? Infinity : usersServed,
    limitingFactor,
    recyclingPlayers: recyclingPlayers === Infinity ? Infinity : recyclingPlayers,
    limitPlayers: limitPlayers === Infinity ? Infinity : limitPlayers,
    limitBinds,
  };
}

// Auto-fill the Simulated Players field from the computed plan. No hard cap —
// the TRUE requirement is always shown; if it exceeds what the in-browser sim
// can realistically spawn, we fill the practical maximum and warn.
async function autoConfig() {
  await ensureCampaignLimits();
  readConfig();
  const required = CFG.requiredPlayers;
  if (required === Infinity) {
    showToast('Unbounded requirement — set a finite duration or add limits', 'info');
    return;
  }
  const fill = Math.min(Math.round(required * 1.15), MAX_SPAWN_PLAYERS); // +15% margin absorbs random think-time returns
  const el = document.getElementById('cfg-players');
  el.value = fill;
  document.getElementById('lbl-players').textContent = fill.toLocaleString();
  if (required > MAX_SPAWN_PLAYERS) {
    showToast(`Needs ~${required.toLocaleString()} players — sim runs ${fill.toLocaleString()} + fresh-identity respawns to represent the rest`, 'warning', 6000);
  } else {
    showToast(`Auto-filled ${fill.toLocaleString()} players for the configured burst + campaign limits`, 'success');
  }
  updateOverview();
}

function updateCookieStatus() {
  const el = document.getElementById('lbl-cookie-status');
  if (CFG.cookie) {
    el.textContent = 'Active';
    el.className = 'h-val ok';
  } else {
    el.textContent = 'Missing';
    el.className = 'h-val warn';
  }
}

function updateEnvBadge() {
  const el = document.getElementById('env-tag');
  const url = CFG.baseUrl || 'http://localhost';
  if (url.includes('localhost') || url.includes('127.0.0.1') || !CFG.baseUrl) {
    el.textContent = 'LOCAL'; el.className = 'env-badge local';
  } else if (url.includes('dev.')) {
    el.textContent = 'DEV'; el.className = 'env-badge dev';
  } else if (url.includes('staging') || url.includes('stg')) {
    el.textContent = 'STAGING'; el.className = 'env-badge staging';
  } else {
    el.textContent = 'PROD'; el.className = 'env-badge production';
  }
}

function updateOverview() {
  readConfig();
  if (!CFG.durationMs && CFG.durationMs !== Infinity) {
    document.getElementById('cfg-overview').innerHTML = `<span style="color:var(--red)">⚠ Invalid duration format. Use: 120, 5m, 2h, 1d, ∞</span>`;
    return;
  }
  const burstRps = CFG.burstRate || ((CFG.burstSize / CFG.intervalMs) * 1000);

  // Neutral estimate from config only — never from the live latency array,
  // so a previous collapsed run cannot leak a stale "pool can sustain X/s".
  const avgThinkSec = ((CFG.thinkMinMs + CFG.thinkMaxMs) / 2) / 1000;
  const poolRps = CFG.playerCount / (avgThinkSec + lastHealthyFlowMs / 1000);
  const sustainableRps = Math.min(burstRps, poolRps);
  const totalEst = CFG.durationMs === Infinity ? '∞' : Math.floor(sustainableRps * CFG.durationMs / 1000).toLocaleString();
  const durLabel = CFG.durationMs === Infinity ? '∞ (manual stop)' : formatDuration(CFG.durationMs);
  const bindsPool = burstRps > poolRps;

  const plan = CFG;
  const players = CFG.playerCount || 0;
  const poolTooSmall = players > 0 && players < plan.recyclingPlayers;
  const planOverSpawn = plan.requiredPlayers > MAX_SPAWN_PLAYERS;

  const limitLine = plan.limitBinds
    ? `Per-player cap in ${durLabel}: <strong>${fmtN(plan.playsPerPlayer)}</strong> plays → binds`
    : `Per-player cap in ${durLabel}: <strong>${fmtN(plan.playsPerPlayer)}</strong> → does not bind`;

  const usersLine = plan.limitBinds
    ? `Est. unique users served: <strong style="color:var(--text-primary)">${fmtN(plan.usersServed)}</strong> (needed to stay under the per-player cap)`
    : `Est. unique users served: <strong style="color:var(--text-primary)">∞</strong> (no per-player limit binds — reach is unlimited)`;

  const bottleneckHtml = bindsPool
    ? `<span style="color:var(--yellow)">Pool capacity (reduce think time or add players)</span>`
    : `<span style="color:var(--green)">Backend throughput</span>`;

  const planHtml = `
    <div style="margin-top:8px; padding-top:8px; border-top:1px solid var(--border-subtle); font-size:11px; line-height:1.7; color:var(--text-secondary);">
      <div style="margin-bottom:2px;">Campaign limits: ${limitsChipsHtml(campaignLimits)}</div>
      <div>${limitLine}</div>
      <div>Required players: <strong style="color:var(--yellow)">${fmtN(plan.requiredPlayers)}</strong> — ${plan.limitingFactor}${plan.limitPlayers > 0 ? ` · limit-required ${fmtN(plan.limitPlayers)}` : ''}</div>
      <div>${usersLine}</div>
      ${poolTooSmall ? `<div style="color:var(--red); margin-top:2px;">⚠ Pool too small for this burst — target ${burstRps.toFixed(1)}/s but pool can sustain ~${poolRps.toFixed(1)}/s. Use ⚡ Auto-Config.</div>` : ''}
      ${planOverSpawn ? `<div style="color:var(--yellow); margin-top:2px;">⚠ True requirement (~${fmtN(plan.requiredPlayers)}) exceeds the sim's spawn ceiling — it will run ${MAX_SPAWN_PLAYERS.toLocaleString()} players and use fresh-identity respawns for the rest.</div>` : ''}
      ${!campaignLimits ? `<div style="color:var(--text-dim); margin-top:2px;">Limits not loaded — press ⚡ Auto-Config to fetch from the campaign.</div>` : ''}
    </div>`;

  document.getElementById('cfg-overview').innerHTML =
    `Dispatch: <strong style="color:var(--text-primary)">${burstRps.toFixed(1)}/s</strong> (${CFG.burstSize} burst · ${CFG.intervalMs}ms) <span style="color:var(--text-secondary)">[pool can sustain ~${poolRps.toFixed(1)}/s]</span><br>` +
    `Est output: ~<strong style="color:var(--text-primary)">${totalEst}</strong> plays in ${durLabel} · Limiting factor: ${bottleneckHtml}<br>` +
    `Think time: ${(CFG.thinkMinMs/1000).toFixed(1)}–${(CFG.thinkMaxMs/1000).toFixed(1)}s between plays · <strong style="color:var(--text-primary)">${CFG.playerCount}</strong> sessions max` +
    (CFG.stickySession ? `<br><span style="color:var(--text-dim)">Sticky sessions ON — each player reuses one session (realistic lower bound)</span>` : '') +
    planHtml;
  saveConfig();
}

// Record the flow latency from a HEALTHY completed run so the config-based
// estimate stays realistic without inheriting collapse numbers.
function updateLastHealthyFlow() {
  const s5 = pool.lat?.s5;
  if (!s5 || !s5.p50) return;
  const p95 = s5.p95 ?? Infinity;
  const sla = state?.cfg?.p95 || 1000;
  if (p95 <= sla) {
    const sum = (pool.lat.s1?.p50 || 0) + (pool.lat.s2?.p50 || 0) + (pool.lat.s3?.p50 || 0) + (pool.lat.s4?.p50 || 0) + (pool.lat.s5?.p50 || 0);
    if (sum > 0) lastHealthyFlowMs = Math.round(sum);
  }
}

// ── LOCALSTORAGE PERSISTENCE ─────────────────────────────────────────────────

function saveConfig() {
  try {
    const data = {
      url: document.getElementById('cfg-url').value,
      campaignId: document.getElementById('cfg-campaign').value,
      cookie: document.getElementById('cfg-cookie').value,
      players: document.getElementById('cfg-players').value,
      burst: document.getElementById('cfg-burst').value,
      interval: document.getElementById('cfg-interval').value,
      thinkMin: document.getElementById('cfg-think-min').value,
      thinkMax: document.getElementById('cfg-think-max') ? document.getElementById('cfg-think-max').value : 4000,
      rps: document.getElementById('cfg-rps') ? document.getElementById('cfg-rps').value : 30,
      duration: document.getElementById('cfg-duration').value,
      p70: document.getElementById('cfg-p70').value,
      p80: document.getElementById('cfg-p80').value,
      p95: document.getElementById('cfg-p95').value,
      activeTab: document.querySelector('.tab-btn.active')?.dataset.tab || 'tab-simulator',
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch (e) { /* quota exceeded or private mode */ }
}

function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    if (data.url) document.getElementById('cfg-url').value = data.url;
    if (data.campaignId) document.getElementById('cfg-campaign').value = data.campaignId;
    if (data.cookie) document.getElementById('cfg-cookie').value = data.cookie;
    if (data.players) { document.getElementById('cfg-players').value = data.players; document.getElementById('lbl-players').textContent = data.players; }
    if (data.rps && document.getElementById('cfg-rps')) {
      document.getElementById('cfg-rps').value = data.rps;
      document.getElementById('lbl-rps').textContent = data.rps;
    }
    // Load legacy fields and think times
    if (data.burst && document.getElementById('cfg-burst')) document.getElementById('cfg-burst').value = data.burst;
    if (data.interval && document.getElementById('cfg-interval')) document.getElementById('cfg-interval').value = data.interval;
    if (data.thinkMin && document.getElementById('cfg-think-min')) document.getElementById('cfg-think-min').value = data.thinkMin;
    if (data.thinkMax && document.getElementById('cfg-think-max')) document.getElementById('cfg-think-max').value = data.thinkMax;
    if (data.duration) document.getElementById('cfg-duration').value = data.duration;
    if (data.p70) document.getElementById('cfg-p70').value = data.p70;
    if (data.p80) document.getElementById('cfg-p80').value = data.p80;
    if (data.p95) document.getElementById('cfg-p95').value = data.p95;
    if (data.activeTab) {
      const btn = document.querySelector(`.tab-btn[data-tab="${data.activeTab}"]`);
      if (btn) btn.click();
    }
  } catch (e) { /* corrupt data */ }
}

function clearAllStorage() {
  localStorage.removeItem(STORAGE_KEY);
  showToast('All saved data cleared. Reloading...', 'success');
  setTimeout(() => location.reload(), 500);
}

// ── SSE FRONTEND CLIENT ───────────────────────────────────────────────────────

// state and pool are already declared globally above
let eventSource = null;
let uiUpdateTimer = null;

function connectSSE() {
  if (eventSource) return;
  eventSource = new EventSource('/api/test/stream');
  
  eventSource.onmessage = (e) => {
    const data = JSON.parse(e.data);
    state = data.state;
    pool.all = data.pool;
    pool.stats = data.stats;
    pool.lat = data.lat;

    if (data.logs && data.logs.length > 0) {
      const mappedLogs = data.logs.map(e => ({
        time: e.time ? e.time.slice(11, 23) : new Date().toISOString().slice(11, 23),
        type: e.level || 'info',
        playerId: e.id && e.id.length > 20 ? e.id.slice(0, 20) + '…' : (e.id || 'system'),
        msg: e.message || ''
      }));
      allLogs.push(...mappedLogs);
      if (allLogs.length > 2000) allLogs = allLogs.slice(-2000);
      mappedLogs.forEach(e => {
        logCount++;
        appendLogElement(e);
      });
      document.getElementById('lbl-log-badge').textContent = logCount;
    }

    // Auto-refresh the analytics drift audit while a test is running so the
    // DB comparison stays live. 5s interval; cleared when the test stops.
    if (state.running && !analyticsRefreshTimer) {
      analyticsRefreshTimer = setInterval(() => {
        const pane = document.getElementById('tab-analytics');
        if (pane && pane.classList.contains('active')) fetchLiveAnalyticsAudit();
      }, 5000);
    } else if (!state.running && analyticsRefreshTimer) {
      clearInterval(analyticsRefreshTimer);
      analyticsRefreshTimer = null;
    }

    // On first message after start: ensure grid is built
    const grid = document.getElementById('player-grid');
    if (grid && pool.all.length > 0 && grid.children.length === 0) {
      buildPlayerGrid(pool.all);
    }

    if (state.running && !uiUpdateTimer) {
      uiUpdateTimer = setInterval(() => {
        updateCounters();
        updatePoolStatus();
        updateLatencyCards();
        chartTick++;
        if (chartTick % 4 === 0) updateCharts(); // every ~2s

        // Add new players (RETIRE_REPLACE)
        const g = document.getElementById('player-grid');
        if (g && pool.all.length > g.children.length) {
          for (let i = g.children.length; i < pool.all.length; i++) {
            addPlayerCellToGrid(pool.all[i]);
          }
        }

        pool.all.forEach(p => refreshPlayerCell(p));
      }, 500);
    } else if (!state.running && !state.draining && uiUpdateTimer) {
      clearInterval(uiUpdateTimer);
      uiUpdateTimer = null;
      // Render final state once
      updateCounters();
      updateLatencyCards();
      updateLastHealthyFlow();
      updateCharts();
      pool.all.forEach(p => refreshPlayerCell(p));
      // Reset buttons for next run
      document.getElementById('btn-prepare').disabled = false;
      document.getElementById('btn-start').disabled = false;
      document.getElementById('btn-stop').disabled = true;
      document.getElementById('btn-export').disabled = false;
      const reason = state.stopReason || 'MANUAL';
      setBadges('DONE', 'done');
      showToast(`Test ended (${reason}). ${state.playsCompleted || 0} plays, ${state.wins || 0} wins.`, 'success');
    } else if (!state.running && state.draining) {
      setBadges('DRAINING...', 'preparing');
    }
  };

  eventSource.onerror = () => {
    console.error('SSE connection lost.');
    if (uiUpdateTimer) {
      clearInterval(uiUpdateTimer);
      uiUpdateTimer = null;
    }
    eventSource.close();
    eventSource = null;
    setTimeout(connectSSE, 3000);
  };
}

// Connect on load
connectSSE();
initStickySeg();

function setVal(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = typeof val === 'number' ? val.toLocaleString() : val;
}

function updateCounters() {
  if (!state) return;
  setVal('s-initiated', state.flowsInitiated);
  setVal('s-started', state.playsStarted);
  setVal('s-completed', state.playsCompleted);
  setVal('s-wins', state.wins);
  setVal('s-try', state.tryAgain);
  setVal('s-limit', state.limitBlocks);
  setVal('s-errors', state.unexpectedErrors);
  setVal('s-respawns', state.respawns || 0);
  setVal('s-claim-failures', state.claimFailures || 0);

  const winRate = state.playsCompleted > 0 ? ((state.wins / state.playsCompleted) * 100).toFixed(1) : '—';
  setVal('s-win-rate', `${winRate}% win rate`);

  const tryRate = state.playsCompleted > 0 ? ((state.tryAgain / state.playsCompleted) * 100).toFixed(1) : '—';
  const tryCfg = state.tryAgainPercent || '—';
  setVal('s-try-rate', `${tryRate}% rate (cfg: ${tryCfg}%)`);

  // Sustainability indicator
  if (state.sustainableRps > 0) {
    const targetRps = state.cfg ? ((state.cfg.burstSize / state.cfg.intervalMs) * 1000).toFixed(1) : '—';
    const sustainEl = document.getElementById('s-sustainability');
    if (sustainEl) {
      const sustainable = parseFloat(state.sustainableRps);
      const target = parseFloat(targetRps);
      if (target > sustainable) {
        sustainEl.textContent = `⚠ Target ${targetRps}/s > Sustainable ~${sustainable}/s`;
        sustainEl.style.color = 'var(--yellow)';
      } else {
        sustainEl.textContent = `✓ Target ${targetRps}/s · Sustainable ~${sustainable}/s`;
        sustainEl.style.color = 'var(--green)';
      }
    }
  }

  // Update timer (countdown when endTime exists, elapsed otherwise)
  if (state.startTime) {
    let displayMs;
    if (state.endTime && state.running) {
      displayMs = Math.max(0, state.endTime - Date.now());
    } else if (state.endTime) {
      displayMs = 0; // stopped — show 00:00:00
    } else {
      displayMs = Date.now() - state.startTime; // ∞ mode — show elapsed
    }
    const totalSec = Math.floor(displayMs / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const prefix = (state.endTime && state.running) ? '−' : (state.endTime ? ' ' : '+');
    document.getElementById('timer-display').textContent =
      `${prefix}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
}

function updatePoolStatus() {
  if (!pool || !pool.stats) return;
  setVal('s-pool-avail', pool.stats.available);
  setVal('s-pool-detail', `${pool.stats.active} active / ${pool.stats.cooldown} cooldown / ${pool.stats.retired} retired`);
  const hdrPool = document.getElementById('lbl-pool-status');
  if (hdrPool) hdrPool.textContent = pool.all.length ? `${pool.all.length} players` : '—';
  const badge = document.getElementById('badge-player-count');
  if (badge) badge.textContent = pool.all.length;
}

function updateLatencyCards() {
  if (!pool || !pool.lat) return;
  const steps = ['s1', 's2', 's3', 's4', 's5'];
  for (const step of steps) {
    const d = pool.lat[step];
    if (!d) continue;
    setVal(`l-${step}-calls`, d.calls ?? '—');
    setVal(`l-${step}-cps`, d.cps != null ? `${d.cps}/s` : '—');
    setVal(`l-${step}-p50`, d.p50 != null ? `${d.p50}ms` : '—');
    setVal(`l-${step}-p80`, d.p80 != null ? `${d.p80}ms` : '—');
    setVal(`l-${step}-p95`, d.p95 != null ? `${d.p95}ms` : '—');
  }
}

async function prepareTest() {
  readConfig();
  if (!CFG.campaignId) {
    showToast('Enter a Campaign ID first', 'error');
    return;
  }
  setBadges('PREPARING', 'preparing');
  
  try {
    const res = await fetch('/api/test/prepare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(CFG)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    
    state = data.data.state;
    pool.all = data.data.pool;
    pool.stats = data.data.stats;
    pool.lat = data.data.lat;
    
    buildPlayerGrid(pool.all);
    updateCounters();
    updatePoolStatus();
    updateLatencyCards();
    chartHistory = { labels: [], rps: [], p50: [], p80: [], p95: [] };
    lastPlaysCompleted = 0;
    chartTick = 0;
    if (rpsChart) { rpsChart.data.labels = []; rpsChart.data.datasets[0].data = []; rpsChart.update('none'); }
    if (latChart) { latChart.data.labels = []; latChart.data.datasets.forEach(d => d.data = []); latChart.update('none'); }
    
    // Snapshot DB baseline for drift comparison (non-blocking)
    baselineDbAnalytics = null;
    if (CFG.cookie) {
      apiFetch('GET', `/api/analytics/game/overview?campaignId=${CFG.campaignId}`).then(res => {
        if (res.ok && res.json) {
          const d = res.json.data || res.json;
          baselineDbAnalytics = {
            rewardsDistributed: d.rewardsDistributed ?? 0,
            playAttemptsStarted: d.playAttemptsStarted ?? 0,
            playAttemptsCompleted: d.playAttemptsCompleted ?? 0,
          };
        }
      }).catch(() => {}); // ignore — drift tab handles null baseline
    }
    
    setBadges('READY', 'ready');
    document.getElementById('btn-start').disabled = false;
    document.getElementById('btn-export').disabled = false;
    showToast(`Pool ready: ${pool.all.length} players. Click Start to begin.`, 'success');
  } catch (err) {
    showToast(`Prepare failed: ${err.message}`, 'error');
    setBadges('ERROR', 'error');
  }
}

async function startTest() {
  readConfig();
  if (!CFG.campaignId) {
    showToast('Enter a Campaign ID first', 'error');
    return;
  }
  
  document.getElementById('btn-prepare').disabled = true;
  document.getElementById('btn-start').disabled = true;
  document.getElementById('btn-stop').disabled = false;
  document.getElementById('btn-export').disabled = true;
  
  setBadges('STARTING...', 'preparing');
  
  try {
    // Ensure campaign data is available for factor-aware expected win calc
    if (!window.campaignPublicData || window.campaignPublicData.campaignId !== CFG.campaignId) {
      try {
        const cr = await apiFetch('GET', `/api/campaigns/${encodeURIComponent(CFG.campaignId)}/public`);
        window.campaignPublicData = await enrichCampaignWithLiveStats(cr.json?.data ?? cr.json);
      } catch (_) { /* inspector will show nominal fallback */ }
    } else {
      // Data already cached from the inspector; make sure live counters are present
      // (a previous run may have advanced the counters).
      window.campaignPublicData = await enrichCampaignWithLiveStats(window.campaignPublicData);
    }

    const res = await fetch('/api/test/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...CFG, campaignPublic: window.campaignPublicData || null })
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    showToast('🚀 Load simulation started on backend!', 'success');
    setBadges('RUNNING', 'running');
    chartHistory = { labels: [], rps: [], p50: [], p80: [], p95: [] };
    lastPlaysCompleted = 0;
    chartTick = 0;
  } catch (err) {
    showToast('Failed to start test', 'error');
    document.getElementById('btn-prepare').disabled = false;
    document.getElementById('btn-start').disabled = false;
    document.getElementById('btn-stop').disabled = true;
    setBadges('ERROR', 'error');
  }
}

function resetTest() {
  if (state && state.running) {
    fetch('/api/test/stop', { method: 'POST' }).catch(() => {});
  }
  state = null;
  pool = { all: [], available: [], active: new Set(), cooldown: new Map(), retired: new Set(), stats: null, lat: null };
  resetCharts();
  buildPlayerGrid([]);
  clearLog();
  allLogs = [];
  setBadges('IDLE', '');
  document.getElementById('timer-display').textContent = '00:00:00';
  document.getElementById('btn-prepare').disabled = false;
  document.getElementById('btn-start').disabled = true;
  document.getElementById('btn-stop').disabled = true;
  document.getElementById('btn-export').disabled = true;
  ['s-initiated','s-started','s-completed','s-wins','s-try','s-limit','s-errors'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = '0';
  });
  setVal('s-win-rate', '— win rate');
  setVal('s-rps', '0.0');
  setVal('s-pool-avail', '0');
  showToast('Dashboard reset', 'success');
}

async function stopTest() {
  document.getElementById('btn-stop').disabled = true;
  try {
    await fetch('/api/test/stop', { method: 'POST' });
    showToast('Stop command sent', 'info');
    setBadges('STOPPING...', 'preparing');
  } catch (err) {
    showToast('Failed to send stop command', 'error');
  }
  
  document.getElementById('btn-start').disabled = false;
  document.getElementById('btn-prepare').disabled = false;
  document.getElementById('btn-export').disabled = false;
} 

// ── CHARTS ───────────────────────────────────────────────────────────────────

function initCharts() {
  const chartOptions = (showLegend = false) => ({
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    plugins: {
      legend: { display: showLegend, labels: { color: '#a0adc8', boxWidth: 10, font: { size: 10, family: "'Inter', sans-serif" } } }
    },
    scales: {
      x: { ticks: { color: '#6e7da0', font: { size: 10 }, maxRotation: 0 }, grid: { color: '#232942' } },
      y: { ticks: { color: '#6e7da0', font: { size: 10 } }, grid: { color: '#232942' }, min: 0 }
    }
  });

  rpsChart = new Chart(document.getElementById('chart-rps').getContext('2d'), {
    type: 'line',
    data: {
      labels: [],
      datasets: [{
        label: 'RPS',
        data: [],
        borderColor: '#06b6d4',
        backgroundColor: 'rgba(6,182,212,0.08)',
        fill: true,
        tension: 0.35,
        pointRadius: 0,
        borderWidth: 2,
      }],
    },
    options: chartOptions(),
  });

  latChart = new Chart(document.getElementById('chart-latency').getContext('2d'), {
    type: 'line',
    data: {
      labels: [],
      datasets: [
        { label: 'P50', data: [], borderColor: '#22c55e', backgroundColor: 'transparent', tension: 0.35, pointRadius: 0, borderWidth: 1.5 },
        { label: 'P80', data: [], borderColor: '#f59e0b', backgroundColor: 'transparent', tension: 0.35, pointRadius: 0, borderWidth: 1.5 },
        { label: 'P95', data: [], borderColor: '#f43f5e', backgroundColor: 'transparent', tension: 0.35, pointRadius: 0, borderWidth: 2 },
      ],
    },
    options: chartOptions(true),
  });
}

function resetCharts() {
  if (rpsChart) { rpsChart.data.labels = []; rpsChart.data.datasets[0].data = []; rpsChart.update('none'); }
  if (latChart) { latChart.data.labels = []; latChart.data.datasets.forEach(d => d.data = []); latChart.update('none'); }
}

function updateCharts() {
  if (!state || !state.startTime) return;
  const elapsed = (Date.now() - state.startTime) / 1000;
  if (elapsed < 1) return;

  const completedDelta = (state.playsCompleted || 0) - lastPlaysCompleted;
  lastPlaysCompleted = state.playsCompleted || 0;
  const rps = pool.lat?.s5?.cps ?? 0;
  const label = `${Math.floor(elapsed)}s`;

  // RPS chart
  chartHistory.labels.push(label);
  chartHistory.rps.push(parseFloat(rps));
  chartHistory.p50.push(pool.lat?.s5?.p50 ?? null);
  chartHistory.p80.push(pool.lat?.s5?.p80 ?? null);
  chartHistory.p95.push(pool.lat?.s5?.p95 ?? null);

  // Trim to last 60 points
  if (chartHistory.labels.length > 60) {
    chartHistory.labels.shift();
    chartHistory.rps.shift();
    chartHistory.p50.shift();
    chartHistory.p80.shift();
    chartHistory.p95.shift();
  }

  if (rpsChart) {
    rpsChart.data.labels = [...chartHistory.labels];
    rpsChart.data.datasets[0].data = [...chartHistory.rps];
    rpsChart.update('none');
  }
  if (latChart) {
    latChart.data.labels = [...chartHistory.labels];
    latChart.data.datasets[0].data = [...chartHistory.p50];
    latChart.data.datasets[1].data = [...chartHistory.p80];
    latChart.data.datasets[2].data = [...chartHistory.p95];
    latChart.update('none');
  }

  // RPS badge + stat
  const rpsBadge = document.getElementById('live-rps-badge');
  if (rpsBadge) rpsBadge.textContent = `${rps} RPS`;
  setVal('s-rps', rps);

  // P95 badge
  const latBadge = document.getElementById('live-lat-badge');
  const p95 = pool.lat?.s5?.p95;
  if (latBadge) latBadge.textContent = `P95: ${p95 != null ? p95 + 'ms' : '—'}`;
}

// ── PLAYER GRID ──────────────────────────────────────────────────────────────

const STATE_ICONS = { available: '·', active: '▶', win: '★', 'try-again': '○', cooldown: '⏳', retired: '✕', error: '!' };

function buildPlayerGrid(players) {
  const grid = document.getElementById('player-grid');
  grid.innerHTML = '';
  players.forEach(p => {
    addPlayerCellToGrid(p);
  });
}

function addPlayerCellToGrid(p) {
  const grid = document.getElementById('player-grid');
  const cell = document.createElement('div');
  cell.className = 'player-cell available';
  cell.id = `pc-${p.index}`;
  cell.textContent = STATE_ICONS.available;
  cell.addEventListener('mouseenter', (e) => showTooltip(e, p));
  cell.addEventListener('mouseleave', hideTooltip);
  grid.appendChild(cell);
}

function refreshPlayerCell(player) {
  const cell = document.getElementById(`pc-${player.index}`);
  if (!cell) return;
  cell.className = `player-cell ${player.displayState}`;
  cell.textContent = STATE_ICONS[player.displayState] ?? '·';
}

function showTooltip(e, player) {
  const tt = document.getElementById('player-tooltip');
  const cdUntil = player.cooldownUntil ? new Date(player.cooldownUntil).toLocaleTimeString() : '—';
  tt.innerHTML = `
    <div class="tt-id">${player.id}</div>
    <div class="tt-row"><span class="tt-key">Pool State</span><span class="tt-val">${player.poolState.toUpperCase()}</span></div>
    <div class="tt-row"><span class="tt-key">Display</span><span class="tt-val">${player.displayState.toUpperCase()}</span></div>
    <div class="tt-row"><span class="tt-key">Plays</span><span class="tt-val">${player.plays}</span></div>
    <div class="tt-row"><span class="tt-key">Wins</span><span class="tt-val">${player.wins}</span></div>
    <div class="tt-row"><span class="tt-key">Limit Hits</span><span class="tt-val">${player.limitHits}</span></div>
    <div class="tt-row"><span class="tt-key">Session</span><span class="tt-val">${player.sessionId ? player.sessionId.slice(0, 10) + '…' : 'None'}</span></div>
    <div class="tt-row"><span class="tt-key">Last Result</span><span class="tt-val">${player.lastResult || '—'}</span></div>
    <div class="tt-row"><span class="tt-key">Cooldown Until</span><span class="tt-val">${cdUntil}</span></div>
    <div class="tt-row"><span class="tt-key">Errors</span><span class="tt-val">${player.errorCount}</span></div>
  `;
  tt.style.display = 'block';
  tt.style.left = Math.min(e.clientX + 14, window.innerWidth - 270) + 'px';
  tt.style.top  = Math.min(e.clientY + 14, window.innerHeight - 300) + 'px';
}

function hideTooltip() { document.getElementById('player-tooltip').style.display = 'none'; }

// ── EVENT LOG ────────────────────────────────────────────────────────────────

function addLog(type, playerId, msg) {
  const entry = {
    time: new Date().toISOString().slice(11, 23),
    type,
    playerId: playerId.length > 20 ? playerId.slice(0, 20) + '…' : playerId,
    msg,
  };

  allLogs.push(entry);
  if (allLogs.length > 2000) allLogs = allLogs.slice(-2000);

  logCount++;
  document.getElementById('lbl-log-badge').textContent = logCount;
  appendLogElement(entry);

  if (type === 'err') {
    const testId = (state && state.startTime) ? new Date(state.startTime).toISOString().replace(/[:.]/g, '-') : 'global';
    fetch('/proxy/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'error', playerId, message: msg, testId })
    }).catch(e => console.error('Failed to log error to backend:', e));
  }
}

function appendLogElement(entry) {
  const filterType = document.getElementById('log-filter-select').value;
  const searchText = document.getElementById('log-search').value.toLowerCase().trim();

  if (filterType !== 'all' && entry.type !== filterType) return;
  if (searchText && !entry.playerId.toLowerCase().includes(searchText) && !entry.msg.toLowerCase().includes(searchText)) return;

  const container = document.getElementById('log-container');
  const line = document.createElement('div');
  line.className = `log-line ${entry.type}`;
  line.innerHTML = `<span class="log-time">${entry.time}</span><span class="log-pid">${entry.playerId}</span><span class="log-msg">${entry.msg}</span>`;
  container.prepend(line);

  while (container.children.length > 500) container.removeChild(container.lastChild);
}

function renderFilteredLog() {
  const container = document.getElementById('log-container');
  container.innerHTML = '';
  const logs = allLogs;
  const filterType = document.getElementById('log-filter-select').value;
  const searchText = document.getElementById('log-search').value.toLowerCase().trim();

  const filtered = logs.filter(e => {
    if (filterType !== 'all' && e.type !== filterType) return false;
    if (searchText && !e.playerId.toLowerCase().includes(searchText) && !e.msg.toLowerCase().includes(searchText)) return false;
    return true;
  });

  filtered.slice(-500).reverse().forEach(entry => {
    const line = document.createElement('div');
    line.className = `log-line ${entry.type}`;
    line.innerHTML = `<span class="log-time">${entry.time}</span><span class="log-pid">${entry.playerId}</span><span class="log-msg">${entry.msg}</span>`;
    container.appendChild(line);
  });
}

function clearLog() {
  document.getElementById('log-container').innerHTML = '';
  logCount = 0;
  document.getElementById('lbl-log-badge').textContent = '0';
}

// ── ANALYTICS DRIFT AUDIT ────────────────────────────────────────────────────

async function fetchLiveAnalyticsAudit() {
  readConfig();
  if (!CFG.campaignId || !CFG.cookie) {
    setDriftBadge('NEEDS COOKIE', 'warn', 'Enter a Merchant Auth Cookie to compare simulator results against backend DB.');
    return;
  }

  const res = await apiFetch('GET', `/api/analytics/game/overview?campaignId=${CFG.campaignId}`);
  if (!res.ok || !res.json) {
    setDriftBadge('FETCH FAILED', 'fail', `Failed: HTTP ${res.status}`);
    return;
  }

  const dbData = res.json.data || res.json;
  const dbStarted   = dbData.playAttemptsStarted ?? 0;
  const dbCompleted = dbData.playAttemptsCompleted ?? 0;
  const dbWins      = dbData.rewardsDistributed ?? 0;

  // Stamp the refresh time so a stale snapshot is self-evident.
  const tsEl = document.getElementById('db-refresh-time');
  if (tsEl) tsEl.textContent = `DB counters: refreshed ${new Date().toLocaleTimeString()}`;

  // Re-enrich campaign reward counters so the drift-tab factor-aware expected
  // win reflects the latest live state (not the test-start snapshot).
  if (CFG.campaignId) {
    try {
      const cr = await apiFetch('GET', `/api/campaigns/${encodeURIComponent(CFG.campaignId)}/public`);
      const fresh = await enrichCampaignWithLiveStats(cr.json?.data ?? cr.json);
      if (fresh) {
        window.campaignPublicData = fresh;
        cachedCampaignData = fresh;
      }
    } catch (_) { /* keep previous enrichment; refresh is non-fatal */ }
  }

  const simWins      = state ? state.wins : 0;
  const simStarted   = state ? state.playsStarted : 0;
  const simCompleted = state ? state.playsCompleted : 0;

  const baseWins = baselineDbAnalytics ? (baselineDbAnalytics.rewardsDistributed ?? 0) : 0;
  const baseStarted = baselineDbAnalytics ? (baselineDbAnalytics.playAttemptsStarted ?? 0) : 0;
  const baseCompleted = baselineDbAnalytics ? (baselineDbAnalytics.playAttemptsCompleted ?? 0) : 0;

  const deltaWins = dbWins - baseWins;
  const deltaStarted = dbStarted - baseStarted;
  const deltaCompleted = dbCompleted - baseCompleted;

  document.getElementById('db-sim-wins').textContent = simWins.toLocaleString();
  document.getElementById('db-actual-wins').textContent = deltaWins.toLocaleString();

  const driftWins = simWins - deltaWins;
  const driftStarted = simStarted - deltaStarted;
  const driftCompleted = simCompleted - deltaCompleted;

  const elDriftWins = document.getElementById('db-drift-wins');
  elDriftWins.textContent = driftWins > 0 ? `+${driftWins}` : driftWins;
  elDriftWins.style.color = driftWins === 0 ? 'var(--green)' : 'var(--red)';

  document.getElementById('db-sim-started').textContent = simStarted.toLocaleString();
  document.getElementById('db-delta-started').textContent = baselineDbAnalytics ? deltaStarted.toLocaleString() : '—';
  
  const elDriftStarted = document.getElementById('db-drift-started');
  elDriftStarted.textContent = baselineDbAnalytics ? (driftStarted > 0 ? `+${driftStarted}` : driftStarted) : '—';
  elDriftStarted.style.color = driftStarted === 0 ? 'var(--green)' : 'var(--red)';

  document.getElementById('db-sim-completed').textContent = simCompleted.toLocaleString();
  document.getElementById('db-delta-completed').textContent = baselineDbAnalytics ? deltaCompleted.toLocaleString() : '—';
  
  const elDriftCompleted = document.getElementById('db-drift-completed');
  elDriftCompleted.textContent = baselineDbAnalytics ? (driftCompleted > 0 ? `+${driftCompleted}` : driftCompleted) : '—';
  elDriftCompleted.style.color = driftCompleted === 0 ? 'var(--green)' : 'var(--red)';

  if (driftWins === 0 && driftStarted === 0 && driftCompleted === 0 && state) {
    setDriftBadge('PERFECT MATCH', 'ok', `Simulator telemetry matches DB exactly!`);
  } else if (state) {
    setDriftBadge('DRIFT DETECTED', 'fail', `Mismatch in one or more metrics.`);
  } else {
    setDriftBadge('BASELINE ONLY', 'warn', `DB current: ${dbWins} rewards. Start a test to compare.`);
  }

  // Reward inventory
  const rewards = dbData.rewards || [];
  const tbody = document.getElementById('tbl-inventory-body');
  if (!rewards.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No reward data.</td></tr>';
  } else {
    tbody.innerHTML = rewards.map(r => {
      const dist = r.distributed ?? r.distributedCount ?? r.claimedCount ?? 0;
      const total = r.allocated ?? r.totalInventory ?? r.totalQuantity ?? 0;
      const remaining = r.available ?? (total > 0 ? total - dist : '∞');
      const pct = r.utilizationPercent !== undefined ? r.utilizationPercent.toFixed(1) : (total > 0 ? ((dist / total) * 100).toFixed(1) : '—');
      const statusClass = total > 0 && dist >= total ? 'red' : (total > 0 && dist / total > 0.8 ? 'yellow' : 'green');
      return `
        <tr>
          <td>${(r.rewardId || r.id || '—').slice(0, 12)}…</td>
          <td style="color:var(--text-primary); font-weight:600;">${r.rewardTitle || r.title || r.name || 'Reward'}</td>
          <td style="color:var(--green);">${dist}</td>
          <td>${total || '∞'}</td>
          <td style="color:var(--yellow);">${remaining}</td>
          <td><span class="badge ${statusClass}">${pct}%</span></td>
        </tr>
      `;
    }).join('');
  }

  // Re-render the set-vs-observed card with freshly enriched counters.
  if (cachedCampaignData) {
    const pane = document.getElementById('tab-campaign');
    if (pane && pane.classList.contains('active')) renderCampaignInspector(cachedCampaignData);
  }
}

function setDriftBadge(txt, cls, sub) {
  const b = document.getElementById('drift-status-badge');
  b.textContent = txt;
  b.className = `drift-badge ${cls}`;
  document.getElementById('drift-title').textContent = txt;
  document.getElementById('drift-subtitle').textContent = sub;
  document.getElementById('badge-drift').textContent = cls === 'ok' ? '✓' : (cls === 'fail' ? '✕' : '—');
}

// ── PLAYER TABLE ─────────────────────────────────────────────────────────────

function renderPlayerTable() {
  const tbody = document.getElementById('tbl-players-body');
  if (!pool.all.length) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty-state">Click "Prepare Test" to initialize players.</td></tr>';
    return;
  }

  const filterState = document.getElementById('player-filter').value;
  const searchText = document.getElementById('player-search').value.toLowerCase().trim();

  let filtered = pool.all.filter(p => {
    if (filterState !== 'all') {
      if (filterState === 'win') { if (p.wins === 0) return false; }
      else if (p.poolState !== filterState && p.displayState !== filterState) return false;
    }
    if (searchText && !p.id.toLowerCase().includes(searchText)) return false;
    return true;
  });

  tbody.innerHTML = filtered.slice(0, 200).map(p => {
    const stateClass = p.displayState === 'win' ? 'green' : (p.displayState === 'error' ? 'red' : (p.displayState === 'cooldown' ? 'yellow' : ''));
    const cdUntil = p.cooldownUntil ? new Date(p.cooldownUntil).toLocaleTimeString() : '—';
    return `
      <tr>
        <td>${p.index + 1}</td>
        <td style="color:var(--accent);">${p.id}</td>
        <td><span class="badge ${stateClass}">${p.displayState.toUpperCase()}</span></td>
        <td>${p.plays}</td>
        <td style="color:var(--green); font-weight:700;">${p.wins}</td>
        <td>${p.limitHits > 0 ? `<span class="badge yellow">${p.limitHits}×</span>` : '<span class="badge">0</span>'}</td>
        <td style="font-size:10px;">${p.sessionId ? p.sessionId.slice(0, 12) + '…' : '—'}</td>
        <td>${p.lastResult || '—'}</td>
        <td style="font-size:10px;">${cdUntil}</td>
      </tr>
    `;
  }).join('');
}

// ── EXPORT RESULTS ───────────────────────────────────────────────────────────

function exportResults() {
  if (!state) return;
  generateReport();
}

async function generateReport() {
  if (!state) return;

  const durationMs = state.endTime ? state.endTime - state.startTime : Date.now() - state.startTime;
  const durationSec = (durationMs / 1000).toFixed(1);
  const startISO = new Date(state.startTime).toISOString();
  const endISO = state.endTime ? new Date(state.endTime).toISOString() : new Date().toISOString();
  const ts = startISO.slice(0, 16).replace('T', '_').replace(':', '-');
  const logFile = `test/load-test/dashboard/logs/dashboard-errors.log`;
  const reportFile = `test/load-test/dashboard/results/report_${ts}.md`;

  // Compute latency stats
  const latStats = {};
  ['s1', 's2', 's3', 's4', 's5'].forEach(step => {
    const d = pool.lat?.[step] ?? {};
    latStats[step] = {
      calls: d.calls ?? 0,
      cps: d.cps ?? 0,
      p50: d.p50 ?? null,
      p80: d.p80 ?? null,
      p95: d.p95 ?? null,
      p99: d.p99 ?? null,
      max: d.max ?? null,
    };
  });

  const winRate = state.playsCompleted > 0 ? ((state.wins / state.playsCompleted) * 100).toFixed(1) : '0.0';
  const completionRate = state.flowsInitiated > 0 ? ((state.playsCompleted / state.flowsInitiated) * 100).toFixed(1) : '0.0';
  const errorRate = state.flowsInitiated > 0 ? ((state.unexpectedErrors / state.flowsInitiated) * 100).toFixed(1) : '0.0';
  const avgRps = durationSec > 0 ? (state.playsCompleted / durationSec).toFixed(1) : '0.0';
  const targetRps = state.cfg ? ((state.cfg.burstSize / state.cfg.intervalMs) * 1000).toFixed(1) : '—';
  const sustainableRps = state.sustainableRps ?? '—';
  const expectedWinRate = state.tryAgainPercent != null ? (100 - state.tryAgainPercent).toFixed(1) : null;
  const actualWinRate = state.playsCompleted > 0 ? ((state.wins / state.playsCompleted) * 100).toFixed(1) : '0.0';
  const rewardWins = state.rewardWins || {};

  // Factor-aware expected win rate (accounts for strategy curve + active zones + live pacing)
  const factorCalc = window.ExpectedWin?.compute
    ? window.ExpectedWin.compute(window.campaignPublicData, state.startTime + (Date.now() - state.startTime) / 2, { liveWins: state.rewardWins || {} })
    : null;
  const factorExpectedWin = factorCalc?.expectedWin?.toFixed(1) ?? expectedWinRate;

  const stepNames = { s1: 'Step 1 · Campaign Load', s2: 'Step 2 · Eligibility', s3: 'Step 3 · Session', s4: 'Step 4 · Start Play', s5: 'Step 5 · Complete Play' };
  const slaTargets = { s1: 300, s2: 300, s3: 500, s4: 500, s5: state.cfg.p95 };

  function slaTag(step, p95) {
    if (!p95) return '';
    return p95 <= slaTargets[step] ? '✅' : (p95 <= slaTargets[step] * 1.5 ? '⚠️' : '❌');
  }

  const latTable = ['s1', 's2', 's3', 's4', 's5'].map(s => {
    const st = latStats[s];
    return `| ${stepNames[s]} | ${st.calls.toLocaleString()} | ${st.p50 ?? '—'}ms | ${st.p80 ?? '—'}ms | ${st.p95 ?? '—'}ms | ${st.p99 ?? '—'}ms | ${st.max ?? '—'}ms | ${slaTag(s, st.p95)} |`;
  }).join('\n');

  // Error analysis from log state
  const errLog = state.log.filter(e => e.type === 'err');
  const errByStep = {};
  errLog.forEach(e => {
    const m = e.msg.match(/^(Step \d|S\d)[^:]*/);
    const key = m ? m[0].trim() : 'Other';
    errByStep[key] = (errByStep[key] || 0) + 1;
  });
  const errTable = Object.entries(errByStep).sort((a,b) => b[1]-a[1])
    .map(([k,v]) => `| ${k} | ${v} |`).join('\n');

  // Top errored players
  const topErrPlayers = [...pool.all]
    .filter(p => p.errorCount > 0)
    .sort((a,b) => b.errorCount - a.errorCount)
    .slice(0, 10)
    .map(p => `| ${p.id} | ${p.plays} | ${p.wins} | ${p.errorCount} | ${p.poolState} |`)
    .join('\n');

  const md = `# Gami5 Load Test Report

**Campaign:** \`${state.cfg.campaignId}\`
**Started:** ${startISO}
**Ended:** ${endISO}
**Duration:** ${durationSec}s
**Log File:** \`${logFile}\`

---

## 📊 Test Configuration

| Parameter | Value |
|---|---|
| Simulated Players | ${state.cfg.playerCount} |
| Burst Size | ${state.cfg.burstSize} |
| Burst Interval | ${state.cfg.intervalMs}ms |
| Think Time | ${state.cfg.thinkMinMs}–${state.cfg.thinkMaxMs}ms |
| Target Duration | ${state.cfg.durationMs === Infinity ? '∞' : state.cfg.durationMs + 'ms'} |
| SLA P95 Target (Step 5) | ${state.cfg.p95}ms |
| Session Model | ${state.cfg.stickySession ? 'Sticky (1 session per player — realistic)' : 'Fresh per play (worst case — every play is a new visit)'} |

---

## 📈 Results Summary

| Metric | Value |
|---|---|
| Flows Initiated | ${state.flowsInitiated.toLocaleString()} |
| Plays Started (Step 4 OK) | ${state.playsStarted.toLocaleString()} |
| Plays Completed (Step 5 OK) | ${state.playsCompleted.toLocaleString()} |
| Wins (Coupons Issued) | ${state.wins.toLocaleString()} |
| Try Again | ${state.tryAgain.toLocaleString()} |
| Win Rate | ${winRate}% |
| Flow Completion Rate | ${completionRate}% |
| Error Rate | ${errorRate}% (${state.unexpectedErrors.toLocaleString()} errors) |
| Limit Blocks | ${state.limitBlocks.toLocaleString()} |
| Claim Failures | ${(state.claimFailures || 0).toLocaleString()} |
| Respawns (fresh IDs) | ${(state.respawns || 0).toLocaleString()} |
| Avg Completed RPS | ${avgRps} |
| Target RPS | ${targetRps} |
| Sustainable RPS | ${sustainableRps} |
| Skipped Bursts | ${state.skippedBursts} |
| Pool-Starved Dispatches | ${(state.poolStarved || 0).toLocaleString()} |
| Complete Retries | ${state.retries || 0} |
${state.skippedBursts > 0 ? `| ⚠️ Warning | Pool could not sustain target RPS — ${state.skippedBursts} bursts skipped |\n` : ''}
${(state.poolStarved || 0) > 0 ? `| ⚠️ Warning | ${(state.poolStarved || 0).toLocaleString()} burst slots went unfilled (pool starved) — raise players or lower burst |\n` : ''}
---

## 🎯 Campaign-Aware Plan

| Parameter | Value |
|---|---|
| Campaign limits | ${fmtLimits(state.cfg.campaignLimits || {}) || '—'} |
| Plays per player (over duration) | ${fmtN(state.cfg.playsPerPlayer)} |
| Required unique players | ${fmtN(state.cfg.requiredPlayers)} |
| Limiting factor | ${state.cfg.limitingFactor || '—'} |
| **Est. unique users served** | **${fmtN(state.cfg.usersServed)}** |

> "Unique users served" = how many distinct end-users the platform would serve at this burst over the configured duration, respecting the campaign's per-player limits.
---

## Distribution Analysis

| Metric | Value |
|---|---|
| Configured tryAgainPercent | ${state.tryAgainPercent ?? '—'}% |
| Expected win (nominal) | ${expectedWinRate ?? '—'}% |
| Expected win (factor-aware) | ${factorExpectedWin}% |
| Actual win rate | ${actualWinRate}% |
| Drift vs factor-aware | ${factorCalc ? (Math.abs(parseFloat(actualWinRate) - parseFloat(factorExpectedWin)) <= 5 ? '✅ Within 5%' : '⚠️ Drift detected') : '—'} |
| Reward claim failures | ${(state.claimFailures || 0).toLocaleString()} |
${factorCalc ? `\n> Progress ${factorCalc.progress}% · ${factorCalc.reason}${factorCalc.blackout ? ' · ALL plays lose (blackout active)' : ''}${factorCalc.pacingEnabled && factorCalc.rewardShares.some(s => s.pacingFactor !== 1) ? ` · per-reward pacing ${factorCalc.rewardShares.map(s => `${s.id.slice(0,8)}…×${s.pacingFactor.toFixed(2)}`).join(', ')}` : ''}\n` : ''} |

${factorCalc && state.playsCompleted > 0 && window.DriftNote ? `\n> **Drift explanation:**\n>\n> ${window.DriftNote.buildDriftNote(factorCalc, parseFloat(actualWinRate), state.playsCompleted).split('\n').join('\n> ')}\n` : ''}

${Object.keys(rewardWins).length ? `\n**Per-reward wins:**\n| Reward ID | Wins |\n|---|---|\n${Object.entries(rewardWins).sort((a,b) => b[1] - a[1]).map(([id, c]) => `| ${id} | ${c} |`).join('\n')}\n` : ''}
---

## ⏱️ API Latency Breakdown

| Step | Calls | Call/s | P50 | P80 | P95 | P99 | Max | SLA |
|---|---|---|---|---|---|---|---|---|
${latTable}

> SLA targets: Steps 1–2 = 300ms, Steps 3–4 = 500ms, Step 5 = ${state.cfg.p95}ms

---

## ❌ Error Breakdown

| Error Type | Count |
|---|---|
${errTable || '| None | 0 |'}

**Total errors logged to disk:** ${state.unexpectedErrors.toLocaleString()}
**See:** \`${logFile}\` for full error log with player IDs and timestamps.

---

## 👥 Top Errored Players

| Player ID | Plays | Wins | Errors | Final State |
|---|---|---|---|---|
${topErrPlayers || '| — | — | — | — | — |'}

---

## 🩺 Diagnosis Notes

${state.unexpectedErrors > 0 ? `- **${state.unexpectedErrors} unexpected errors** (${errorRate}% of flows). Check \`${logFile}\` for details.` : '- No unexpected errors. ✅'}
${latStats.s5.p95 && latStats.s5.p95 > state.cfg.p95 ? `- **Step5 P95 = ${latStats.s5.p95}ms** exceeds target of ${state.cfg.p95}ms ❌` : `- Step5 P95 within SLA ✅`}
${state.flowsInitiated > state.playsStarted ? `- **${state.flowsInitiated - state.playsStarted} flows failed before S5** (eligibility/session/network issues)` : ''}
${state.playsStarted > state.playsCompleted ? `- **${state.playsStarted - state.playsCompleted} plays started but not completed** (S5 failures — play started but complete call failed)` : ''}

---
*Generated by Gami5 Load Test Dashboard v2 at ${new Date().toISOString()}*
`;

  // Save to disk via proxy
  try {
    const saveRes = await fetch('/proxy/save-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: reportFile, content: md }),
    });
    if (saveRes.ok) {
      addLog('info', 'system', `✅ Report saved to disk: ${reportFile}`);
      showToast(`Report saved: ${reportFile.split('/').pop()}`, 'success');
    } else {
      addLog('err', 'system', `Report save failed: ${saveRes.status}`);
    }
  } catch (e) {
    addLog('err', 'system', `Report save failed (proxy not reachable): ${e.message}`);
  }

  // Always download in browser regardless of server save
  const blob = new Blob([md], { type: 'text/markdown' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `report_${ts}.md`;
  a.click();
  URL.revokeObjectURL(url);
}

// ── INITIALIZATION ───────────────────────────────────────────────────────────

window.addEventListener('DOMContentLoaded', () => {
  loadConfig();
  initCharts();
  updateOverview();
  addLog('info', 'system', 'Gami5 Load Test Dashboard v2 initialized. Configure parameters and click "Prepare Test".');
});
// ── HTTP FETCH WRAPPER ───────────────────────────────────────────────────────
async function apiFetch(method, path, body) {
  const t0 = performance.now();
  const targetPath = path; // always relative — let the server proxy forward it
  const opts = {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  };
  
  if (CFG.baseUrl) {
    opts.headers['x-proxy-url'] = CFG.baseUrl;
  }
  if (CFG.cookie) {
    opts.headers['x-proxy-cookie'] = CFG.cookie;
  }
  try {
    const res  = await fetch(targetPath, opts);
    const ms   = Math.round(performance.now() - t0);
    const json = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, json, ms };
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    return { ok: false, status: 0, json: null, ms, networkError: e.message };
  }
}

// ── CAMPAIGN DETECTION & PREVIEW ─────────────────────────────────────────────

/**
 * Fetches live per-reward counters (GET /api/rewards/stats/campaign) and merges
 * them into campaignPublicData.rewards[] so ExpectedWin.compute can model pacing
 * and drop out-of-stock rewards exactly like the engine.
 *
 * Requires the merchant auth cookie (already sent via x-proxy-cookie). Non-fatal:
 * on failure the caller falls back to nominal (pacing OFF) expectations.
 */
async function enrichCampaignWithLiveStats(campaignData) {
  if (!campaignData || !CFG.cookie) return campaignData;
  const rewards = campaignData.rewards || [];
  const rewardIds = rewards.map(r => r.rewardId || r.id).filter(Boolean);
  if (!rewardIds.length) return campaignData;
  try {
    const res = await apiFetch(
      'GET',
      `/api/rewards/stats/campaign?campaignId=${encodeURIComponent(CFG.campaignId)}&rewardIds=${rewardIds.join(',')}`
    );
    const stats = (res.json && (res.json.data || res.json))?.stats || [];
    if (!stats.length) return campaignData;
    const byId = {};
    for (const s of stats) byId[s.rewardId || s.reward_id] = s;
    campaignData.rewards = rewards.map(r => {
      const id = r.rewardId || r.id;
      const s = byId[id];
      if (!s) return r;
      return {
        ...r,
        quantity: s.maxAllocations ?? s.max_allocations,
        distributedCount: s.distributedCount ?? s.distributed_count,
        available: s.remaining ?? (s.maxAllocations - s.distributedCount),
      };
    });
    return campaignData;
  } catch (_) {
    return campaignData; // fall back to nominal — pacing won't be modeled
  }
}

async function detectCampaigns() {
  readConfig();
  if (!CFG.cookie) {
    showToast('Paste a merchant auth cookie first', 'error');
    return;
  }
  addLog('info', 'system', 'Detecting active campaigns...');
  const res = await apiFetch('GET', '/api/campaigns?status=ACTIVE&limit=50');

  if (res.status === 401 || res.status === 403) {
    showToast('Cookie is invalid or expired (401/403)', 'error');
    return;
  }
  if (!res.ok) {
    showToast(`Detection failed: HTTP ${res.status}`, 'error');
    return;
  }
  const items = res.json?.data?.items ?? res.json?.data?.campaigns ?? res.json?.data ?? [];
  if (!Array.isArray(items) || !items.length) {
    showToast('No active campaigns found', 'warn');
    return;
  }

  const sel = document.getElementById('cfg-campaign-select');
  sel.innerHTML = '<option value="">— Select Campaign —</option>';
  items.forEach(c => {
    const id = c.campaignId || c.id;
    const name = c.campaignName || c.name || 'Campaign';
    const isEnded = c.endDate && new Date(c.endDate) < new Date();

    const opt = document.createElement('option');
    opt.value = id;
    if (isEnded) {
      opt.textContent = `🔴 [ENDED] ${name} (${id.slice(0, 8)}…)`;
      opt.style.color = '#ff4444';
    } else {
      opt.textContent = `🟢 [ACTIVE] ${name} (${id.slice(0, 8)}…)`;
      opt.style.color = '#44ff44';
    }
    sel.appendChild(opt);
  });
  document.getElementById('campaign-list').style.display = 'block';

  showToast(`Found ${items.length} active campaigns`, 'success');
  addLog('info', 'system', `✅ Found ${items.length} active campaigns.`);
}

function selectCampaign(id) {
  if (!id) return;
  document.getElementById('cfg-campaign').value = id;
  readConfig();
  addLog('info', 'system', `Campaign selected: ${id}`);
  fetchCampaignPreview();
}

async function fetchCampaignPreview() {
  readConfig();
  if (!CFG.campaignId) {
    showToast('Enter a Campaign ID first', 'warn');
    return;
  }
  addLog('info', 'system', `Fetching campaign preview: ${CFG.campaignId.slice(0,8)}...`);
  const res = await apiFetch('GET', `/api/campaigns/${CFG.campaignId}/public`);

  if (!res.ok || !res.json?.data) {
    showToast(`Failed to fetch campaign: HTTP ${res.status}`, 'error');
    return;
  }
  cachedCampaignData = await enrichCampaignWithLiveStats(res.json.data);
  renderCampaignInspector(cachedCampaignData);
  showToast('Campaign data loaded', 'success');
}

/**
 * Refresh button for the Set vs Observed card: re-fetches the public campaign
 * + live per-reward counters, then re-renders the inspector so the factor-aware
 * expected win reflects the current DB state (not the test-start snapshot).
 */
async function refreshCampaignLiveStats() {
  readConfig();
  if (!CFG.campaignId) {
    showToast('Enter a Campaign ID first', 'warn');
    return;
  }
  if (cachedCampaignData) {
    cachedCampaignData = await enrichCampaignWithLiveStats(cachedCampaignData);
    renderCampaignInspector(cachedCampaignData);
    showToast('Live stats refreshed', 'success');
  } else {
    fetchCampaignPreview();
  }
}

function renderCampaignInspector(data) {
  const dc = data.distributionConfig || {};
  const rewards = data.rewards || [];
  const totalWeight = rewards.reduce((sum, r) => sum + (r.weight ?? 1), 0);

  // Distribution Config card (most useful for load testers)
  const configHTML = `
    <div class="section-card" style="margin-top:16px;">
      <div class="section-header"><div class="section-title">⚙ Distribution Config</div></div>
      <div class="details-grid">
        <div class="detail-item"><label>Strategy</label><span class="badge cyan">${dc.strategy || 'EVEN'}</span></div>
        <div class="detail-item"><label>Pacing</label><span>${dc.pacingEnabled ? 'ON (' + (dc.pacingSensitivity || 2.0) + 'x)' : 'OFF'}</span></div>
        <div class="detail-item"><label>Try Again %</label><span style="color:var(--yellow)">${data.tryAgainPercent ?? 30}%</span></div>
        <div class="detail-item"><label>Daily Limit</label><span>${dc.dailyLimit ?? '∞'}</span></div>
        <div class="detail-item"><label>Weekly Limit</label><span>${dc.weeklyLimit ?? '∞'}</span></div>
        <div class="detail-item"><label>Monthly Limit</label><span>${dc.monthlyLimit ?? '∞'}</span></div>
        <div class="detail-item"><label>Campaign Limit</label><span>${dc.campaignLimit ?? '∞'}</span></div>
        <div class="detail-item"><label>Game Template</label><span>${data.gameTemplateId ?? '—'}</span></div>
      </div>
    </div>`;

  // Zone state helpers — shared by rewards + zones tables
  const zonesAll = data.distributionZones || dc.distributionZones || [];
  const now = Date.now();
  const zoneState = (z) => {
    const s = z.startsAt ? new Date(z.startsAt).getTime() : 0;
    const e = z.endsAt ? new Date(z.endsAt).getTime() : Infinity;
    if (now >= s && now < e) return { state: 'active', minsLeft: Math.round((e - now) / 60000) };
    if (now < s) return { state: 'upcoming', minsUntil: Math.round((s - now) / 60000) };
    return { state: 'ended' };
  };
  const activeRestricted = zonesAll.filter(z => z.zoneType === 'RESTRICTED' && zoneState(z).state === 'active');
  const allowedSet = new Set(activeRestricted.flatMap(z => z.allowedRewardIds || []));
  const rewardStatus = (rid) => {
    if (activeRestricted.length) {
      return allowedSet.has(rid)
        ? `<span class="badge green">✓ Allowed</span>`
        : `<span class="badge red" title="Blocked by: ${activeRestricted.map(z => z.name).join(', ')}">✕ Blocked</span>`;
    }
    const soon = zonesAll.filter(z => z.zoneType === 'RESTRICTED' && zoneState(z).state === 'upcoming');
    if (soon.length) {
      const inList = soon.some(z => (z.allowedRewardIds || []).includes(rid));
      return inList
        ? `<span class="badge cyan" title="Zone starts soon">⏳ allowed soon</span>`
        : `<span class="badge yellow" title="Zone starts soon">⏳ will block</span>`;
    }
    return `<span style="color:var(--text-dim)">—</span>`;
  };

  // Distribution — Set vs Observed (configured vs the last test run)
  const plays = state?.playsCompleted || 0;
  const wins = state?.wins || 0;
  const trys = state?.tryAgain || 0;
  const rewardWins = state?.rewardWins || {};
  const tryCfg = data.tryAgainPercent ?? 30;

  // Factor-aware expected (computed at now for inspector, midpoint for report)
  const factorCalc = window.ExpectedWin?.compute ? window.ExpectedWin.compute(data, Date.now(), { liveWins: state?.rewardWins || {} }) : null;
  const factorExpectedWin = factorCalc?.expectedWin ?? (100 - tryCfg);

  let setVsObservedHTML;
  if (plays > 0) {
    const obsWin = (wins / plays * 100).toFixed(1);
    const obsTry = (trys / plays * 100).toFixed(1);
    const rewardRows = rewards.map(r => {
      const id = r.rewardId || r.id || '';
      const w = r.weight ?? 1;
      const cShare = totalWeight > 0 ? ((w / totalWeight) * 100).toFixed(1) : '—';
      const ow = rewardWins[id] || 0;
      const oShare = wins > 0 ? ((ow / wins) * 100).toFixed(1) : '0.0';
      // Expected share among wins from factor calc (factor-adjusted)
      const eShare = factorCalc?.rewardShares?.find(s => s.id === id);
      const expectedPct = eShare ? eShare.shareAmongWins.toFixed(1) : '—';
      const pace = factorCalc?.pacingEnabled && eShare ? ` · pace ×${eShare.pacingFactor.toFixed(2)}` : '';
      const blockedWithWins = activeRestricted.length && !allowedSet.has(id) && ow > 0;
      return `<tr${blockedWithWins ? ' style="background:rgba(244,63,94,0.08);"' : ''}>
        <td>${id.slice(0, 16)}…${blockedWithWins ? ' <span class="badge red" title="A restricted-zone-blocked reward won — possible engine bug!">⚠ won while blocked</span>' : ''}</td>
        <td>w=${w} · ${cShare}% of pool${activeRestricted.length && !allowedSet.has(id) ? ' · 🚫 blocked now' : ''}</td>
        <td>${ow.toLocaleString()} wins · ${oShare}% of wins</td>
        <td>${expectedPct}%${pace}</td>
      </tr>`;
    }).join('');
    const drift = Math.abs(parseFloat(obsWin) - factorExpectedWin) <= 5;
    const setWin = (100 - tryCfg).toFixed(1);
    setVsObservedHTML = `
      <div class="section-card" style="margin-top:16px;">
        <div class="section-header">
          <div class="section-title">🎯 Distribution — Set vs Observed</div>
          <span class="badge ${drift ? 'green' : 'yellow'}">${drift ? '✅ Within 5%' : '⚠ Drift'}</span>
          <button class="btn btn-ghost btn-sm" onclick="refreshCampaignLiveStats()" style="margin-left:auto;">🔄 Refresh</button>
        </div>
        <table class="data-table">
          <thead><tr><th>Metric</th><th>Set (configured)</th><th>Expected (factor-aware)</th><th>Observed (test)</th></tr></thead>
          <tbody>
            <tr><td>Try Again</td><td>${tryCfg}%</td><td>${factorCalc ? `${(100 - factorExpectedWin).toFixed(1)}%` : '—'}</td><td>${obsTry}% (${trys.toLocaleString()})</td></tr>
            <tr>
              <td>Win rate</td>
              <td>${setWin}% (nominal)</td>
              <td>${factorCalc ? `${factorExpectedWin.toFixed(1)}%` : `${setWin}% (nominal — no live stats)`}</td>
              <td>${obsWin}% (${wins.toLocaleString()} wins / ${plays.toLocaleString()})</td>
            </tr>
            ${rewardRows}
          </tbody>
        </table>
        ${factorCalc ? `<div style="font-size:11px;color:var(--text-dim);margin-top:8px;">Factor-aware: progress ${factorCalc.progress}% · ${factorCalc.reason}${factorCalc.blackout ? ' · ALL plays lose (blackout)' : ''}. Anchored W=${factorCalc.anchorWeight}, effective pool=${factorCalc.effectivePool}. Shares above are factor-adjusted (weight × dist × zone × pacing) conditional among wins.</div>` : ''}
        ${factorCalc && plays > 0 && window.DriftNote ? `<div style="font-size:11px;color:var(--text-dim);margin-top:8px;white-space:pre-line;border-top:1px dashed var(--border,#333);padding-top:6px;">${window.DriftNote.buildDriftNote(factorCalc, wins / plays * 100, plays)}</div>` : ''}
        ${!factorCalc ? `<div style="font-size:11px;color:var(--text-dim);margin-top:8px;">Set shares are weight-based within the reward pool (excludes the Try Again anchor). Campaign data not loaded — open the inspector tab before starting a test.</div>` : ''}
      </div>`;
  } else {
    setVsObservedHTML = `
      <div class="section-card" style="margin-top:16px;">
        <div class="section-header"><div class="section-title">🎯 Distribution — Set vs Observed</div></div>
        <div class="empty-state" style="padding:20px;">No test run yet — run a test, then reopen this tab to compare set vs observed.</div>
      </div>`;
  }

  // Rewards table (weight + live restriction status)
  let rewardsHTML = '';
  if (rewards.length) {
    rewardsHTML = `
      <div class="section-card" style="margin-top:16px;">
        <div class="section-header"><div class="section-title">🎁 Rewards (${rewards.length})</div>
        ${activeRestricted.length ? `<span class="badge red">${activeRestricted.length} restricted zone active</span>` : ''}
        </div>
        <table class="data-table">
          <thead><tr><th>Reward ID</th><th>Weight</th><th>Share</th><th>Restriction</th></tr></thead>
          <tbody>
            ${rewards.map(r => {
              const w = r.weight ?? 1;
              const pct = totalWeight > 0 ? ((w / totalWeight) * 100).toFixed(1) : '—';
              const rid = r.rewardId || r.id || '';
              return `
                <tr>
                  <td>${rid.slice(0, 16)}…</td>
                  <td><span class="reward-row-weight">${w}</span></td>
                  <td>${pct}%</td>
                  <td>${rewardStatus(rid)}</td>
                </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>`;
  }

  // Zones table with live state
  let zonesHTML = '';
  if (zonesAll.length) {
    const stateBadge = (z) => {
      const st = zoneState(z);
      if (st.state === 'active') return `<span class="badge red">🔴 ACTIVE · ${st.minsLeft}m left</span>`;
      if (st.state === 'upcoming') return `<span class="badge yellow">⏳ in ${st.minsUntil}m</span>`;
      return `<span style="color:var(--text-dim)">ended</span>`;
    };
    zonesHTML = `
      <div class="section-card" style="margin-top:16px;">
        <div class="section-header"><div class="section-title">🗺 Distribution Zones</div></div>
        <table class="data-table">
          <thead><tr><th>Name</th><th>Type</th><th>Intensity</th><th>State</th><th>Start</th><th>End</th></tr></thead>
          <tbody>
            ${zonesAll.map(z => `
              <tr>
                <td style="color:var(--text-primary);font-weight:600;">${z.name || '—'}</td>
                <td><span class="badge ${z.zoneType === 'NO_REWARD' ? 'red' : 'cyan'}">${z.zoneType || '—'}</span></td>
                <td>${z.intensity ?? '—'}</td>
                <td>${stateBadge(z)}</td>
                <td>${z.startsAt || '—'}</td>
                <td>${z.endsAt || '—'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>`;
  }

  // Pool exhaustion estimate
  let exhaustionHTML = '';
  const dailyLimit = dc.dailyLimit || 0;
  const campaignLimit = dc.campaignLimit || 0;
  if (dailyLimit > 0 || campaignLimit > 0) {
    const rps = (CFG.burstSize / CFG.intervalMs) * 1000;
    const maxPlaysPerDay = dailyLimit * CFG.playerCount;
    const estTimeToExhaust = dailyLimit > 0 && rps > 0 ? formatDuration((maxPlaysPerDay / rps) * 1000) : '—';
    exhaustionHTML = `
      <div class="section-card" style="margin-top:16px; border-color: rgba(245,158,11,0.3);">
        <div class="section-header"><div class="section-title">📊 Pool Exhaustion Estimate</div></div>
        <div class="details-grid">
          ${dailyLimit ? `<div class="detail-item"><label>Max Plays / Day</label><span>${maxPlaysPerDay.toLocaleString()}</span></div>` : ''}
          ${dailyLimit ? `<div class="detail-item"><label>Est. Time to Exhaustion</label><span style="color:var(--yellow)">${estTimeToExhaust}</span></div>` : ''}
          ${campaignLimit ? `<div class="detail-item"><label>Campaign Total</label><span>${(campaignLimit * CFG.playerCount).toLocaleString()}</span></div>` : ''}
        </div>
      </div>`;
  }

  const container = document.getElementById('campaign-inspector-content');
  if (container) {
    container.innerHTML = configHTML + setVsObservedHTML + rewardsHTML + zonesHTML + exhaustionHTML;
  }
}
