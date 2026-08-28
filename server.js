const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const LoadEngine = require('./engine.js');
const ExpectedWin = require('./public/expected-win.js');
const DriftNote = require('./public/drift-note.js');

// ═══════════════════════════════════════════════════════════════════════════════
// Gami5 Load Test Dashboard — Proxy Server
// ═══════════════════════════════════════════════════════════════════════════════
//
// Usage:
//   node start-dashboard.js                                    # → localhost:3000
//   node start-dashboard.js http://localhost:3000               # → explicit local
//   node start-dashboard.js https://dev.gami5.ai/gami5         # → dev server
//   node start-dashboard.js https://staging.gami5.ai           # → staging
//   node start-dashboard.js https://app.gami5.ai               # → production
//
// ═══════════════════════════════════════════════════════════════════════════════

const TARGET_BFF = process.argv[2] || 'http://localhost:3000';
const targetUrl = new URL(TARGET_BFF);
const PORT = parseInt(process.env.PORT || '4321', 10);

const engine = new LoadEngine(TARGET_BFF);

// Report helpers for the campaign-aware plan (mirrors app.js)
function fmtLimits(lim) {
  const f = (v) => (v > 0 ? String(v) : '∞');
  return `daily ${f(lim && lim.daily)} · weekly ${f(lim && lim.weekly)} · monthly ${f(lim && lim.monthly)} · campaign ${f(lim && lim.campaign)}`;
}
function fmtN(n) {
  if (n === Infinity) return '∞';
  if (n === undefined || n === null) return '—';
  return n.toLocaleString();
}

// Store active SSE connections
const sseClients = new Set();

// ── Auto Report + Log on Test Stop ─────────────────────────────────────────
let lastReport = null;
let currentLogFile = null;

engine.on('started', (state) => {
  const ts = new Date(state.startTime).toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
  const logDir = path.join(__dirname, 'logs');
  if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
  currentLogFile = path.join(logDir, `dashboard-errors_${ts}.log`);
  fs.writeFileSync(currentLogFile, '', 'utf8');
});

engine.on('log', (e) => {
  if (!currentLogFile) return;
  const line = `[${e.time}] [${e.level.toUpperCase()}] [${e.id}] ${e.message}\n`;
  fs.appendFile(currentLogFile, line, 'utf8', () => {});
});

engine.on('stopped', ({ reason, state }) => {
  const snapshot = engine.getStateAndPool();
  if (!snapshot) return;

  const ts = state.startTime
    ? new Date(state.startTime).toISOString().slice(0, 16).replace('T', '_').replace(':', '-')
    : new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');

  const logFile = currentLogFile || 'unknown.log';

  // Generate markdown report
  const durationMs = state.endTime ? state.endTime - state.startTime : Date.now() - state.startTime;
  const durationSec = (durationMs / 1000).toFixed(1);
  const startISO = new Date(state.startTime).toISOString();
  const endISO = new Date(state.endTime || Date.now()).toISOString();
  const lat = snapshot.lat || {};
  const cfg = state.cfg || {};
  const winRate = state.playsCompleted > 0 ? ((state.wins / state.playsCompleted) * 100).toFixed(1) : '0.0';
  const completionRate = state.flowsInitiated > 0 ? ((state.playsCompleted / state.flowsInitiated) * 100).toFixed(1) : '0.0';
  const errorRate = state.flowsInitiated > 0 ? ((state.unexpectedErrors / state.flowsInitiated) * 100).toFixed(1) : '0.0';
  const avgRps = durationSec > 0 ? (state.playsCompleted / durationSec).toFixed(1) : '0.0';
  const targetRps = cfg.burstSize && cfg.intervalMs ? ((cfg.burstSize / cfg.intervalMs) * 1000).toFixed(1) : '—';
  const sustainableRps = snapshot.state?.sustainableRps ?? '—';
  const simCpuAvg = snapshot.state?.simCpuAvg ?? '—';
  const expectedWinRate = state.tryAgainPercent != null ? (100 - state.tryAgainPercent).toFixed(1) : null;
  const actualWinRate = state.playsCompleted > 0 ? ((state.wins / state.playsCompleted) * 100).toFixed(1) : '0.0';
  const rewardWins = state.rewardWins || {};

  // Factor-aware expected win rate
  const runMidpoint = (state.startTime || Date.now()) + ((Date.now() - (state.startTime || Date.now())) / 2);
  const factorCalc = state.campaignPublic
    ? ExpectedWin.compute(state.campaignPublic, runMidpoint, { liveWins: state.rewardWins || {} })
    : null;
  const factorExpectedWin = factorCalc?.expectedWin?.toFixed(1) ?? expectedWinRate;

const stepNames = {
    s1: 'Step 1 · Campaign Load', s2: 'Step 2 · Eligibility', s3: 'Step 3 · Session',
    s4: 'Step 4 · Start Play', s5: 'Step 5 · Complete Play'
  };
  const slaTargets = { s1: 300, s2: 300, s3: 500, s4: 500, s5: cfg.p95 || 1000 };
  const slaTag = (step, p95) => {
    if (!p95) return '';
    return p95 <= slaTargets[step] ? '✅' : (p95 <= slaTargets[step] * 1.5 ? '⚠️' : '❌');
  };
  const latTable = ['s1', 's2', 's3', 's4', 's5'].map(s => {
    const d = lat[s] || {};
    return `| ${stepNames[s]} | ${d.calls ?? 0} | ${d.cps ?? 0} | ${d.p50 ?? '—'}ms | ${d.p80 ?? '—'}ms | ${d.p95 ?? '—'}ms | ${d.p99 ?? '—'}ms | ${d.max ?? '—'}ms | ${slaTag(s, d.p95)} |`;
  }).join('\n');

  const errLog = state.errorLog || [];
  const errByStep = {};
  errLog.forEach(e => {
    const m = (e.message || '').match(/^(Step \d|S\d)[^:]*/);
    const key = m ? m[0].trim() : 'Other';
    errByStep[key] = (errByStep[key] || 0) + 1;
  });
  const errTable = Object.entries(errByStep).sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `| ${k} | ${v} |`).join('\n');

  const topErrPlayers = (snapshot.pool || [])
    .filter(p => p.errorCount > 0)
    .sort((a, b) => b.errorCount - a.errorCount)
    .slice(0, 10)
    .map(p => `| ${p.id} | ${p.plays} | ${p.wins} | ${p.errorCount} | ${p.poolState} |`)
    .join('\n');

  const md = `# Gami5 Load Test Report

**Campaign:** \`${cfg.campaignId || '?'}\`
**Started:** ${startISO}
**Ended:** ${endISO}
**Duration:** ${durationSec}s
**Stop reason:** ${reason || 'MANUAL'}
**Log:** \`${logFile}\`

---

## Test Configuration

| Parameter | Value |
|---|---|
| Players | ${cfg.playerCount} |
| Burst Size | ${cfg.burstSize} |
| Burst Interval | ${cfg.intervalMs}ms |
| Think Time | ${cfg.thinkMinMs || '?'}–${cfg.thinkMaxMs || '?'}ms |
| Duration | ${cfg.durationMs === Infinity ? '∞' : cfg.durationMs + 'ms'} |
| SLA P95 | ${cfg.p95}ms |
| Session Model | ${cfg.stickySession ? 'Sticky (1 session per player — realistic)' : 'Fresh per play (worst case — every play is a new visit)'} |

---

## Results

| Metric | Value |
|---|---|
| Flows Initiated | ${(state.flowsInitiated || 0).toLocaleString()} |
| Plays Started | ${(state.playsStarted || 0).toLocaleString()} |
| Plays Completed | ${(state.playsCompleted || 0).toLocaleString()} |
| Wins | ${(state.wins || 0).toLocaleString()} |
| Try Again | ${(state.tryAgain || 0).toLocaleString()} |
| Win Rate | ${winRate}% |
| Completion Rate | ${completionRate}% |
| Error Rate | ${errorRate}% (${(state.unexpectedErrors || 0).toLocaleString()} errors) |
| Limit Blocks | ${(state.limitBlocks || 0).toLocaleString()} |
| Claim Failures | ${(state.claimFailures || 0).toLocaleString()} |
| Respawns (fresh IDs) | ${(state.respawns || 0).toLocaleString()} |
| Avg Completed RPS | ${avgRps} |
| Target RPS | ${targetRps} |
| Sustainable RPS | ${sustainableRps} |
| Simulator CPU (avg) | ${simCpuAvg}% |
| Skipped Bursts | ${state.skippedBursts || 0} |
| Pool-Starved Dispatches | ${(state.poolStarved || 0).toLocaleString()} |
| Complete Retries | ${state.retries || 0} |

${state.skippedBursts > 0 ? `\n> ⚠️ Pool exhausted ${state.skippedBursts} times during run — actual RPS below target. Consider raising player count or reducing burst.\n` : ''}
${(state.poolStarved || 0) > 0 ? `\n> ⚠️ ${(state.poolStarved || 0).toLocaleString()} burst slots went unfilled (pool starved) — raise players or lower burst.\n` : ''}

---

## Campaign-Aware Plan

| Parameter | Value |
|---|---|
| Campaign limits | ${fmtLimits(cfg.campaignLimits || {})} |
| Plays per player (over duration) | ${fmtN(cfg.playsPerPlayer)} |
| Required unique players | ${fmtN(cfg.requiredPlayers)} |
| Limiting factor | ${cfg.limitingFactor || '—'} |
| **Est. unique users served** | **${fmtN(cfg.usersServed)}** |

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
${factorCalc ? `\n> Progress ${factorCalc.progress}% · ${factorCalc.reason}${factorCalc.blackout ? ' · ALL plays lose (blackout active)' : ''}${factorCalc.pacingEnabled && factorCalc.rewardShares.some(s => s.pacingFactor !== 1) ? ` · per-reward pacing ${factorCalc.rewardShares.map(s => `${s.id.slice(0,8)}…×${s.pacingFactor.toFixed(2)}`).join(', ')}` : ''}\n` : ''}

${factorCalc && state.playsCompleted > 0 ? `> **Drift explanation:**\n>\n> ${DriftNote.buildDriftNote(factorCalc, parseFloat(actualWinRate), state.playsCompleted).split('\n').join('\n> ')}\n` : ''}

${Object.keys(rewardWins).length ? `\n**Per-reward wins:**\n| Reward ID | Wins |\n|---|---|\n${Object.entries(rewardWins).sort((a,b) => b[1] - a[1]).map(([id, c]) => `| ${id} | ${c} |`).join('\n')}\n` : ''}

---

## Latency

| Step | Calls | Call/s | P50 | P80 | P95 | P99 | Max | SLA |
|---|---|---|---|---|---|---|---|---|
${latTable}

---

## Errors

| Type | Count |
|---|---|
${errTable || '| None | 0 |'}

---

## Top Errored Players

| ID | Plays | Wins | Errors | State |
|---|---|---|---|---|
${topErrPlayers || '| — | — | — | — | — |'}

---
*Generated by Gami5 Load Test Dashboard at ${new Date().toISOString()}*
`;

  const reportDir = path.join(__dirname, 'results');
  if (!fs.existsSync(reportDir)) fs.mkdirSync(reportDir, { recursive: true });
  const reportFile = path.join(reportDir, `report_${ts}.md`);
  try {
    fs.writeFileSync(reportFile, md, 'utf8');
    lastReport = md;
    console.log(`  📄 Report written: ${reportFile}`);
  } catch (e) { console.error('  Report write failed:', e.message); }

  console.log(`  ✅ Test ended (${reason || 'MANUAL'}). ${state.playsCompleted} plays completed, ${state.wins} wins.`);

  // Push the final stopped state to every SSE client immediately
  const finalPayload = JSON.stringify(engine.getStateAndPool());
  for (const client of sseClients) {
    try { client.write(`data: ${finalPayload}\n\n`); } catch (e) { /* client gone */ }
  }
});

// ── Hot Reload ──────────────────────────────────────────────────────────────
const reloadClients = new Set();
const DASHBOARD_DIR = __dirname;
let debounceTimer = null;

function notifyReload(type) {
  const payload = JSON.stringify({ type, time: Date.now() });
  for (const client of reloadClients) {
    client.write(`data: ${payload}\n\n`);
  }
}

function restartServer() {
  console.log('\n  🔄 Backend changed — restarting server...\n');
  for (const client of reloadClients) client.end();
  for (const client of sseClients) client.end();
  const child = spawn(process.execPath, process.argv, {
    detached: true,
    stdio: 'inherit',
    cwd: DASHBOARD_DIR,
  });
  child.unref();
  process.exit(0);
}

const BACKEND_EXTS = new Set(['.js']);
const BACKEND_FILES = new Set(['engine.js', 'server.js']);
const FRONTEND_FILES = new Set(['index.html', 'style.css', 'app.js']);

fs.watch(DASHBOARD_DIR, { recursive: true }, (eventType, filename) => {
  if (!filename) return;
  const ext = path.extname(filename);
  const base = path.basename(filename);
  const isBackend = ext === '.js' && BACKEND_FILES.has(base);
  const isFrontend = FRONTEND_FILES.has(base) || ext === '.css';

  if (!isBackend && !isFrontend) return;
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    console.log(`  📝 Changed: ${filename}`);
    if (isBackend) {
      restartServer();
    } else {
      notifyReload('frontend');
    }
  }, 300);
});

// Broadcast engine state to all connected SSE clients.
// Broadcast whenever a state exists (running OR stopped) so the final
// stopped frame reaches the UI — otherwise the dashboard freezes on RUNNING.
setInterval(() => {
  if (sseClients.size > 0 && engine.state) {
    const payload = JSON.stringify(engine.getStateAndPool());
    for (const client of sseClients) {
      client.write(`data: ${payload}\n\n`);
    }
  }
}, 500);

// Detect environment name for display
function detectEnv(url) {
  const host = url.hostname;
  if (host === 'localhost' || host === '127.0.0.1') return 'LOCAL';
  if (host.includes('dev.') || host.includes('-dev')) return 'DEV';
  if (host.includes('staging') || host.includes('stg')) return 'STAGING';
  return 'PRODUCTION';
}
const ENV_NAME = detectEnv(targetUrl);

// MIME types for static files
const MIME = {
  '.html': 'text/html',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.json': 'application/json',
  '.png':  'image/png',
  '.svg':  'image/svg+xml',
};

const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 500 });
const httpsKeepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 500 });

http.createServer((req, res) => {
  // ── 0. Load Engine Control APIs ────────────────────────────────────────────
  if (req.url === '/api/test/start' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const config = JSON.parse(body);
        engine.startTest(config);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  else if (req.url === '/api/test/prepare' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const config = JSON.parse(body);
        const snapshot = engine.prepareTest(config);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: snapshot }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  else if (req.url === '/api/test/stop' && req.method === 'POST') {
    engine.stopTest('MANUAL');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    return;
  }
  else if (req.url === '/api/test/report' && req.method === 'GET') {
    res.writeHead(lastReport ? 200 : 404, { 'Content-Type': 'text/markdown' });
    res.end(lastReport || 'No report available yet.');
    return;
  }
  else if (req.url === '/api/test/stream' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    
    // Send initial state immediately if running
    if (engine.state) {
      res.write(`data: ${JSON.stringify(engine.getStateAndPool())}\n\n`);
    }
    return;
  }
  else if (req.url === '/api/reload' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    reloadClients.add(res);
    req.on('close', () => reloadClients.delete(res));
    return;
  }

  // ── 1. Proxy API requests to the target BFF ────────────────────────────────
  if (req.url.startsWith('/api/') || req.url.startsWith('/health/')) {
    let currentTargetUrl = targetUrl;
    if (req.headers['x-proxy-url']) {
      try {
        currentTargetUrl = new URL(req.headers['x-proxy-url']);
      } catch (e) {
        console.error("Invalid x-proxy-url:", req.headers['x-proxy-url']);
      }
      delete req.headers['x-proxy-url'];
    }

    const isHttps = currentTargetUrl.protocol === 'https:';
    const options = {
      hostname: currentTargetUrl.hostname,
      port: currentTargetUrl.port || (isHttps ? 443 : 80),
      path: (currentTargetUrl.pathname === '/' ? '' : currentTargetUrl.pathname.replace(/\/$/, '')) + req.url,
      method: req.method,
      headers: { ...req.headers },
      agent: isHttps ? httpsKeepAliveAgent : keepAliveAgent
    };

    // Overwrite host header so remote server accepts it
    options.headers.host = currentTargetUrl.host;

    // Inject the custom cookie from the dashboard UI
    if (req.headers['x-proxy-cookie']) {
      options.headers.cookie = req.headers['x-proxy-cookie'];
      delete options.headers['x-proxy-cookie'];
    }

    const client = isHttps ? https : http;

    const proxyReq = client.request(options, (proxyRes) => {
      // Add CORS headers for the dashboard
      const headers = { ...proxyRes.headers };
      headers['access-control-allow-origin'] = '*';
      headers['access-control-allow-headers'] = 'Content-Type, x-proxy-cookie, x-proxy-url';
      res.writeHead(proxyRes.statusCode, headers);
      proxyRes.pipe(res);
    });

    proxyReq.on('error', (e) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Proxy failed to reach ${TARGET_BFF}: ${e.message}` }));
    });

    req.pipe(proxyReq);
  }
  // ── 2. Handle CORS preflight ─────────────────────────────────────────────
  else if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-proxy-cookie, x-proxy-url',
      'Access-Control-Max-Age': '86400',
    });
    res.end();
  }
  // ── 3. Serve campaign_ids.json from file system ──────────────────────────
  else if (req.url === '/data/campaign_ids.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    try {
      res.end(fs.readFileSync(path.join(__dirname, 'data', 'campaign_ids.json')));
    } catch (e) {
      res.end('{}');
    }
  }
  // ── 4. Handle Persistent Error Logging ───────────────────────────────────
  else if (req.method === 'POST' && req.url === '/proxy/log') {
    let body = '';
    req.on('data', chunk => { body += chunk.toString(); });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body);
        const testId = payload.testId || 'global';
        const logLine = `[${new Date().toISOString()}] [${payload.level.toUpperCase()}] [${payload.playerId}] ${payload.message}\n`;
        const logDir = path.join(__dirname, 'logs');
        if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
        
        const filename = testId === 'global' ? 'dashboard-errors.log' : `dashboard-errors_${testId}.log`;
        fs.appendFileSync(path.join(logDir, filename), logLine);
        
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  }
  // ── 5. Handle Report Saving ───────────────────────────────────────────────
  else if (req.method === 'POST' && req.url === '/proxy/save-report') {
    let body = '';
    req.on('data', chunk => { body += chunk.toString(); });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body);
        // payload.filename is relative path like test/load-test/dashboard/results/report_...md or results/report_...md
        let targetPath;
        if (path.isAbsolute(payload.filename)) {
          targetPath = payload.filename;
        } else if (payload.filename.startsWith('test/load-test/dashboard/')) {
          const workspaceRoot = path.resolve(__dirname, '..', '..', '..');
          targetPath = path.join(workspaceRoot, payload.filename);
        } else if (payload.filename.startsWith('test/load-test/')) {
          const workspaceRoot = path.resolve(__dirname, '..', '..', '..');
          targetPath = path.join(workspaceRoot, payload.filename);
        } else {
          targetPath = path.join(__dirname, payload.filename);
        }
        const targetDir = path.dirname(targetPath);
        if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
        fs.writeFileSync(targetPath, payload.content, 'utf8');
        console.log(`  📄 Report saved: ${targetPath}`);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: true, path: targetPath }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  }
  // ── 5. Serve dashboard HTML ──────────────────────────────────────────────
  else if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
  }
  // ── 6. Serve static files ────────────────────────────────────────────────
  else {
    const ext = path.extname(req.url);
    const mime = MIME[ext];
    if (mime) {
      const filePath = path.join(__dirname, 'public', req.url);
      if (fs.existsSync(filePath)) {
        res.writeHead(200, { 'Content-Type': mime });
        res.end(fs.readFileSync(filePath));
        return;
      }
    }
    res.writeHead(404);
    res.end('Not found');
  }
}).listen(PORT, () => {
  const envColors = { LOCAL: '\x1b[32m', DEV: '\x1b[33m', STAGING: '\x1b[35m', PRODUCTION: '\x1b[31m' };
  const c = envColors[ENV_NAME] || '\x1b[37m';
  const r = '\x1b[0m';

  console.log('');
  console.log(`  ╔══════════════════════════════════════════════════════════════╗`);
  console.log(`  ║  ${c}GAMI5${r} Load Test Dashboard v2                               ║`);
  console.log(`  ╠══════════════════════════════════════════════════════════════╣`);
  console.log(`  ║  Dashboard:   http://localhost:${PORT}                        ║`);
  console.log(`  ║  Proxying to: ${TARGET_BFF.padEnd(45)}║`);
  console.log(`  ║  Environment: ${c}${ENV_NAME.padEnd(45)}${r}║`);
  console.log(`  ╚══════════════════════════════════════════════════════════════╝`);
  console.log('');

  if (ENV_NAME === 'LOCAL') {
    console.log(`  💡 To test other environments:`);
    console.log(`     Dev:     node start-dashboard.js https://dev.gami5.ai/gami5`);
    console.log(`     Staging: node start-dashboard.js https://staging.gami5.ai`);
    console.log('');
  }
});
