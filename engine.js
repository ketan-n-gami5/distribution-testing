const http = require('http');
const https = require('https');
const EventEmitter = require('events');

class LoadEngine extends EventEmitter {
  constructor(targetUrlStr) {
    super();
    this.initialTargetUrl = new URL(targetUrlStr);
    this.targetUrl = new URL(targetUrlStr);
    this.isHttps = this.targetUrl.protocol === 'https:';
    this.agent = this.isHttps
      ? new https.Agent({ keepAlive: true, maxSockets: 1000 })
      : new http.Agent({ keepAlive: true, maxSockets: 1000 });
    this.client = this.isHttps ? https : http;

    this.pool = {
      all: [],
      available: [],
      active: new Set(),
      cooldown: new Map(),
      retired: new Set()
    };
    this.state = null;
    this.CFG = null;
    this.testRunPrefix = Math.floor(Date.now() / 1000).toString(16).slice(-4);
    this.idSeq = 0;
    // Simulator CPU tracking — tells us if the harness (not the backend) is the cap.
    this.cpuAvgPct = 0;
    this.cpuAvgN = 0;
    this.cpuLast = null;
  }

  // --- Core Engine Control ---

  // Single place that updates targetUrl, isHttps, agent, and client together.
  // Must always be called whenever the target URL changes so the http.Agent
  // and client module stay in sync with the protocol (http vs https).
  _applyTargetUrl(urlStr) {
    try {
      const parsed = new URL(urlStr);
      this.targetUrl = parsed;
      this.isHttps = parsed.protocol === 'https:';
      this.agent = this.isHttps
        ? new https.Agent({ keepAlive: true, maxSockets: 1000 })
        : new http.Agent({ keepAlive: true, maxSockets: 1000 });
      this.client = this.isHttps ? https : http;
    } catch (e) {
      console.error('Invalid targetUrl — keeping previous:', urlStr);
    }
  }

  prepareTest(config) {
    this.CFG = config;
    this._applyTargetUrl(config.baseUrl || this.initialTargetUrl.toString());
    this.testRunPrefix = Math.floor(Date.now() / 1000).toString(16).slice(-4);
    this.idSeq = 0;
    this.state = this.freshState(this.CFG);
    this.state.campaignPublic = config.campaignPublic || null;
    this.pool = { all: [], available: [], active: new Set(), cooldown: new Map(), retired: new Set() };
    const players = this.generatePlayers(this.CFG.playerCount);
    this.initPool(players);
    this.state.running = false;
    return this.getStateAndPool();
  }

  startTest(config) {
    this.CFG = config;
    // Apply URL/agent/client update — prepareTest also calls this, but we call
    // it here too so that if the pool was already prepared (skip-prepare path)
    // the engine still points at the right environment.
    this._applyTargetUrl(config.baseUrl || this.initialTargetUrl.toString());

    if (!this.state || this.pool.all.length === 0 || !this.state.cfg ||
        this.state.cfg.playerCount !== config.playerCount || this.state.startTime) {
      this.prepareTest(config);
    }

    this.state.running = true;
    this.state.startTime = Date.now();
    this.CFG.rampMs = this.CFG.rampMs ?? 0;

    // Ensure the report path always has campaign context. config.campaignPublic
    // is attached by the browser at start; keep it even if prepareTest ran first
    // (prepare never carries it, so state.campaignPublic would otherwise stay null).
    if (config.campaignPublic) this.state.campaignPublic = config.campaignPublic;

    if (this.CFG.durationMs > 0) {
      this.state.endTime = this.state.startTime + this.CFG.durationMs;
      this.state.endTimer = setTimeout(() => this.stopTest('TIMER'), this.CFG.durationMs);
    }

    // Ramp-up
    this.state.effectiveBurst = 1;
    this.state.rampElapsed = 0;
    this.state.rampTimer = setInterval(() => {
      this.state.rampElapsed += 500;
      const progress = Math.min(1, this.state.rampElapsed / this.CFG.rampMs);
      this.state.effectiveBurst = Math.max(1, Math.round(this.CFG.burstSize * progress));
      if (progress >= 1) clearInterval(this.state.rampTimer);
    }, 500);

    this.state.burstTimer = setInterval(() => this.burstLoop(), this.CFG.intervalMs);
    this.emit('started', this.state);
  }

  stopTest(reason = 'MANUAL') {
    if (!this.state || (!this.state.running && !this.state.draining)) return;
    this.state.running = false;
    this.state.draining = true;
    this.state.stopReason = reason;
    clearInterval(this.state.burstTimer);
    clearTimeout(this.state.endTimer);
    clearInterval(this.state.rampTimer);
    this.state.burstTimer = null;
    this.state.endTimer = null;
    this.state.rampTimer = null;

    const drainStart = Date.now();
    const drainCheck = setInterval(() => {
      if (this.pool.active.size === 0 || Date.now() - drainStart > 15000) {
        clearInterval(drainCheck);
        this.state.draining = false;
        this.emit('stopped', { reason, state: this.state });
      }
    }, 200);
  }

  getStateAndPool() {
    if (!this.state) return null;

    const poolView = this.pool.all.map(p => ({
      index: p.index,
      id: p.id,
      poolState: p.poolState,
      displayState: p.displayState,
      plays: p.plays,
      wins: p.wins,
      limitHits: p.limitHits,
      lastResult: p.lastResult,
      sessionId: p.sessionId,
      cooldownUntil: p.cooldownUntil
    }));

    const data = {
      state: {
        cfg: this.state.cfg,
        running: this.state.running,
        draining: this.state.draining,
        startTime: this.state.startTime,
        endTime: this.state.endTime,
        flowsInitiated: this.state.flowsInitiated,
        playsStarted: this.state.playsStarted,
        playsCompleted: this.state.playsCompleted,
        wins: this.state.wins,
        tryAgain: this.state.tryAgain,
        claimFailures: this.state.claimFailures,
        limitBlocks: this.state.limitBlocks,
        unexpectedErrors: this.state.unexpectedErrors,
        skippedBursts: this.state.skippedBursts,
        poolStarved: this.state.poolStarved,
        dispatchScheduled: this.state.dispatchScheduled,
        retries: this.state.retries,
        respawns: this.state.respawns,
        effectiveBurst: this.state.effectiveBurst,
        tryAgainPercent: this.state.tryAgainPercent,
        sustainableRps: this.computeSustainableRps(),
        simCpuAvg: this.sampleCpuPct(),
        rewardWins: this.state.rewardWins,
      },
      pool: poolView,
      stats: this.getPoolStats(),
      lat: this.computeLatPercentiles(),
      logs: [...this.state.recentLogs],
    };
    this.state.recentLogs = [];
    return data;
  }

  computeSustainableRps() {
    const steps = ['s1', 's2', 's3', 's4', 's5'];
    let totalFlowMs = 0;
    let count = 0;
    for (const step of steps) {
      const d = this.state.lat[step];
      if (d && d.length > 0) {
        const sorted = [...d].sort((a, b) => a - b);
        totalFlowMs += sorted[Math.floor(sorted.length / 2)] || 0;
        count++;
      }
    }
    if (count === 0 || this.pool.all.length === 0) return 0;
    const avgThinkMs = (this.CFG.thinkMinMs + this.CFG.thinkMaxMs) / 2;
    const avgCycleMs = totalFlowMs + avgThinkMs;
    return avgCycleMs > 0 ? Math.round((this.pool.all.length / (avgCycleMs / 1000)) * 10) / 10 : 0;
  }

  // Sample the simulator process CPU since the last call (~500ms apart via SSE).
  // Returns a running average of the single-threaded harness CPU%. If this is
  // pinned near 100% during a plateau, the simulator — not the backend — is the cap.
  sampleCpuPct() {
    const now = Date.now();
    const usage = process.cpuUsage();
    if (this.cpuLast) {
      const dtUs = (now - this.cpuLast.ts) * 1000;
      if (dtUs > 0) {
        const usedUs =
          (usage.user - this.cpuLast.usage.user) +
          (usage.system - this.cpuLast.usage.system);
        const pct = Math.min(100, Math.max(0, (usedUs / dtUs) * 100));
        this.cpuAvgPct = (this.cpuAvgPct * this.cpuAvgN + pct) / (this.cpuAvgN + 1);
        this.cpuAvgN++;
      }
    }
    this.cpuLast = { ts: now, usage };
    return Math.round(this.cpuAvgPct);
  }

  computeRollingCps(step) {
    const now = Date.now();
    const window = this.state.rollingWindow;
    while (window.length > 0 && now - window[0].ts > 12000) window.shift();
    
    if (window.length < 2) return 0;
    const oldest = window[0];
    const newest = window[window.length - 1];
    const elapsedSec = (newest.ts - oldest.ts) / 1000;
    if (elapsedSec < 1) return 0;
    return Math.round(((newest.calls[step] - oldest.calls[step]) / elapsedSec) * 10) / 10;
  }

  computeLatPercentiles() {
    const steps = ['s1', 's2', 's3', 's4', 's5'];
    const result = {};
    for (const step of steps) {
      const arr = this.state.lat[step] || [];
      const calls = this.state.calls?.[step] ?? arr.length;
      let cps = this.computeRollingCps(step);
      if (!this.state.running && !this.state.draining && this.state.startTime) {
        const dur = ((this.state.endTime || Date.now()) - this.state.startTime) / 1000;
        cps = dur > 0 ? (calls / dur).toFixed(1) : 0;
      }
      if (!arr.length) {
        result[step] = { calls, cps, p50: null, p80: null, p95: null, p99: null, max: null };
        continue;
      }
      const sorted = [...arr].sort((a, b) => a - b);
      result[step] = {
        calls,
        cps,
        p50: this.percentile(sorted, 50),
        p80: this.percentile(sorted, 80),
        p95: this.percentile(sorted, 95),
        p99: this.percentile(sorted, 99),
        max: sorted[sorted.length - 1],
      };
    }
    return result;
  }

  percentile(sorted, p) {
    const idx = Math.ceil((p / 100) * sorted.length) - 1;
    return sorted[Math.max(0, idx)];
  }

  // --- HTTP Wrapper ---
  async apiFetch(method, p, body) {
    const t0 = performance.now();
    return new Promise((resolve) => {
      const options = {
        hostname: this.targetUrl.hostname,
        port: this.targetUrl.port || (this.isHttps ? 443 : 80),
        path: (this.targetUrl.pathname === '/' ? '' : this.targetUrl.pathname.replace(/\/$/, '')) + p,
        method: method,
        agent: this.agent,
        headers: {}
      };

      options.headers.host = this.targetUrl.host;
      if (this.CFG.cookie) options.headers.cookie = this.CFG.cookie;

      if (body !== undefined) {
        options.headers['Content-Type'] = 'application/json';
      }

      const req = this.client.request(options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          const ms = Math.round(performance.now() - t0);
          let json = null;
          try { json = JSON.parse(data); } catch (e) {}
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, ms });
        });
      });

      req.on('error', (e) => {
        const ms = Math.round(performance.now() - t0);
        resolve({ ok: false, status: 0, json: null, ms, networkError: e.message });
      });

      if (body !== undefined) req.write(JSON.stringify(body));
      req.end();
    });
  }

  // --- Flow Engine (Steps 1-5) ---
  async runPlayerFlow(player) {
    const campaignId = this.CFG.campaignId;

    try {
      // Retry path: complete a previously-failed play (idempotent)
      if (player.pendingPlayId) {
        this.state.retries++;
        await this.completePlay(player, player.pendingPlayId);
        return;
      }

      this.state.flowsInitiated++;
      let gameTemplateId = 'unknown';

      // Step 1: Campaign Load (cached per player)
      let s1Data;
      if (player.s1Data) {
        s1Data = player.s1Data;
      } else {
        const s1 = await this.apiFetch('GET', `/api/campaigns/${campaignId}/public`);
        this.state.lat.s1.push(s1.ms);
        this.state.calls.s1++;
        if (!s1.ok || !s1.json?.data) {
          const parsed = this.parseApiResponse(s1.json, s1.status);
          this.addLog('err', player.id, `Step1 Failed: ${parsed.message}`);
          player.displayState = 'error';
          player.errorCount++;
          this.state.unexpectedErrors++;
          return;
        }
        player.s1Data = s1.json.data;
        s1Data = player.s1Data;
        // Fallback campaign context for the report if the browser never attached it.
        if (!this.state.campaignPublic) this.state.campaignPublic = s1Data;
        if (this.state.tryAgainPercent === null && s1Data?.tryAgainPercent != null) {
          this.state.tryAgainPercent = s1Data.tryAgainPercent;
        }
      }
      gameTemplateId = s1Data?.gameTemplateId ?? 'unknown';

      // Step 2: Eligibility
      const s2 = await this.apiFetch('GET', `/api/game-session/eligibility?campaignId=${campaignId}&playerId=${encodeURIComponent(player.id)}`);
      this.state.lat.s2.push(s2.ms);
      this.state.calls.s2++;
      if (!s2.ok) {
        const parsed = this.parseApiResponse(s2.json, s2.status);
        // If campaign is ended/inactive, the test cannot proceed. Stop the test completely to prevent a death loop.
        if (parsed.message.includes('ended') || parsed.message.includes('not active')) {
          this.addLog('err', player.id, `FATAL: ${parsed.message}. Stopping test.`);
          this.stopTest('CAMPAIGN_ENDED');
          return;
        }
        this.addLog('err', player.id, `Step2 Failed: ${parsed.message}`);
        player.displayState = 'error';
        player.errorCount++;
        this.state.unexpectedErrors++;
        return;
      }

      if (s2.json?.data?.eligible === false) {
        const reason = s2.json?.data?.reason ?? 'LIMIT_REACHED';
        this.blockAndRespawn(player, reason, 'Step2');
        return;
      }

      // Step 3: Session (idempotent POST).
      // Worst-case default: fresh session per play — every play is an independent
      // browser visit, so the session endpoint is stressed at play rate.
      // Sticky mode (stickySession=true): reuse one session per player — the
      // realistic lower bound, matching a user who stays on the page.
      if (!this.CFG.stickySession || !player.sessionId) {
        const s3 = await this.apiFetch('POST', `/api/game-session`, { campaignId, playerId: player.id, gameTemplateId });
        this.state.lat.s3.push(s3.ms);
        this.state.calls.s3++;
        if (!s3.ok || !s3.json?.data?.sessionId) {
          const parsed = this.parseApiResponse(s3.json, s3.status);
          if (/LIMIT|BLOCK|COOLDOWN|REJECT|ACTIVE/i.test(parsed.code)) {
            this.blockAndRespawn(player, parsed.code, 'Step3');
            return;
          }
          this.addLog('err', player.id, `Step3 Failed: ${parsed.message}`);
          player.displayState = 'error';
          player.errorCount++;
          this.state.unexpectedErrors++;
          return;
        }
        player.sessionId = s3.json.data.sessionId;
      }
      const sessionId = player.sessionId;

      // Step 4: Start Play (returns playId only; one IN_PROGRESS play per session)
      const s4 = await this.apiFetch('POST', `/api/game-session/${sessionId}/play`);
      this.state.lat.s4.push(s4.ms);
      this.state.calls.s4++;
      if (!s4.ok) {
        const parsed = this.parseApiResponse(s4.json, s4.status);
        if (/LIMIT|BLOCK|COOLDOWN|REJECT|CONCURRENT/i.test(parsed.code)) {
          this.blockAndRespawn(player, parsed.code, 'Step4');
          return;
        }
        this.addLog('err', player.id, `Step4 Failed: ${parsed.message}`);
        player.displayState = 'error';
        player.errorCount++;
        this.state.unexpectedErrors++;
        return;
      }
      const playId = s4.json?.data?.playId;
      this.state.playsStarted++;
      if (!playId) {
        this.addLog('err', player.id, 'Step4 returned no playId');
        player.displayState = 'error';
        player.errorCount++;
        this.state.unexpectedErrors++;
        return;
      }

      // Think time = gameplay duration (play is IN_PROGRESS during this)
      const tMin = this.CFG.thinkMinMs ?? 1000;
      const tMax = this.CFG.thinkMaxMs ?? 3000;
      const thinkMs = Math.floor(Math.random() * (tMax - tMin + 1)) + tMin;
      await new Promise(r => setTimeout(r, thinkMs));

      // Step 5: Complete Play (JIT reward decision lives here, idempotent)
      await this.completePlay(player, playId);

    } catch (err) {
      this.addLog('err', player.id, `Unhandled Exception: ${err.message}`);
      player.displayState = 'error';
      player.errorCount++;
      this.state.unexpectedErrors++;
    } finally {
      this.checkinPlayer(player);
    }
  }

  async completePlay(player, playId) {
    const randomScore = 100 + Math.floor(Math.random() * 19) * 50;
    const s5 = await this.apiFetch('PATCH', `/api/game-play/${playId}/complete`, { score: randomScore });
    this.state.lat.s5.push(s5.ms);
    this.state.calls.s5++;
    if (!s5.ok) {
      const parsed = this.parseApiResponse(s5.json, s5.status);
      this.addLog('err', player.id, `Step5 Failed: ${parsed.message}`);
      player.retryCount = (player.retryCount || 0) + 1;
      if (player.retryCount >= 3) {
        player.pendingPlayId = null;
        player.retryCount = 0;
        player.displayState = 'error';
        player.errorCount++;
        this.state.unexpectedErrors++;
        return;
      }
      player.pendingPlayId = playId;
      this.addLog('info', player.id, `Step5 failed, will retry (${player.retryCount}/3).`);
      this.sendToCooldown(player, 5000, null);
      return;
    }

    player.pendingPlayId = null;
    player.retryCount = 0;
    this.state.playsCompleted++;
    player.plays++;

    const resultData = s5.json?.data ?? {};
    const hasReward = !!resultData.hasReward;
    const rId = resultData.rewardId ?? null;

    if (hasReward && rId) {
      player.wins++;
      this.state.wins++;
      this.state.rewardWins[rId] = (this.state.rewardWins[rId] || 0) + 1;
      player.displayState = 'win';
      player.lastResult = `Won ${rId}`;
      this.addLog('win', player.id, `Won reward: ${rId}`);
      // No cooldown — recycle immediately via checkinPlayer
    } else {
      this.state.tryAgain++;
      player.displayState = 'try-again';
      if (resultData.warning === 'REWARD_CLAIM_FAILED') {
        this.state.claimFailures++;
        player.lastResult = 'Claim failed';
        this.addLog('info', player.id, 'Reward claim failed. Returning to pool.');
      } else {
        player.lastResult = 'Try Again';
        this.addLog('info', player.id, 'Try again. Returning to pool.');
      }
    }
  }

  // --- Burst Loop ---
  // Closed-loop scheduler: every tick computes how many plays SHOULD have been
  // dispatched by now (burstRate × elapsed) and sends the difference. Cold
  // starts and momentary pool shortages are therefore caught up automatically
  // within the next interval, so cumulative delivered load matches the target
  // exactly for ANY test duration (bounded by true pool capacity).
  burstLoop() {
    if (!this.state.running) return;

    this.state.rollingWindow.push({
      ts: Date.now(),
      calls: { ...this.state.calls }
    });

    if (this.state.endTime && Date.now() >= this.state.endTime) {
      this.stopTest();
      return;
    }

    const intervalMs = Math.max(1, this.CFG.intervalMs ?? 1000);
    const burstSize = this.state.effectiveBurst ?? this.CFG.burstSize;
    const burstRate = (burstSize / intervalMs) * 1000; // plays/sec

    const elapsedMs = Math.max(0, Date.now() - this.state.startTime);
    const expectedTotal = Math.floor((burstRate * elapsedMs) / 1000);
    let want = expectedTotal - (this.state.dispatchScheduled || 0);

    // Catch-up cap: never fire more than 2 bursts worth in one tick so a cold
    // start recovers smoothly instead of stampeding the backend.
    const maxCatchUp = burstSize * 2;
    if (want > maxCatchUp) want = maxCatchUp;
    if (want <= 0) return;

    // Chunk the want across the interval so checkouts ride random returns.
    const CHUNKS = 10;
    const base = Math.floor(want / CHUNKS);
    const remainder = want % CHUNKS;

    for (let i = 0; i < CHUNKS; i++) {
      const size = base + (i < remainder ? 1 : 0);
      if (!size) continue;
      setTimeout(() => {
        if (!this.state.running) return;
        const checked = this.checkoutPlayers(size);
        // Only count what actually left the pool; the next tick's closed loop
        // re-dispatches anything short of the expected schedule.
        this.state.dispatchScheduled += checked.length;
        if (checked.length < size) {
          this.state.poolStarved += size - checked.length;
        }
        for (const player of checked) {
          const delay = Math.floor(Math.random() * intervalMs);
          setTimeout(() => this.runPlayerFlow(player), delay);
        }
      }, (intervalMs / CHUNKS) * i);
    }
  }

  // --- Helpers ---
  parseApiResponse(json, status) {
    if (!json) return { statusCode: status, code: status === 0 ? 'NETWORK_ERROR' : 'HTTP_ERROR', message: status === 0 ? 'Connection refused / Reset' : `HTTP ${status}` };
    return {
      statusCode: json.statusCode ?? status,
      code: json.error?.code ?? 'UNKNOWN',
      message: json.error?.message ?? json.message ?? JSON.stringify(json)
    };
  }

  addLog(level, id, message) {
    const entry = { level, id, message, time: new Date().toISOString() };
    this.state.recentLogs.push(entry);
    if (level === 'err') {
      this.state.errorLog.push(entry);
    }
    this.emit('log', entry);
  }

  generatePlayers(count, startIndex = 0) {
    const players = [];
    for (let i = 0; i < count; i++) {
      const actualIndex = startIndex + i;
      this.idSeq++;
      const id = `fp_${this.testRunPrefix}_${String(this.idSeq).padStart(4, '0')}`;
      players.push({
        index: actualIndex,
        id,
        sessionId: null,
        s1Data: null,
        pendingPlayId: null,
        retryCount: 0,
        poolState: 'available',
        displayState: 'available',
        plays: 0,
        wins: 0,
        limitHits: 0,
        lastResult: '',
        cooldownUntil: null,
        nextAvailableAt: null,
        errorCount: 0,
      });
    }
    return players;
  }

  initPool(players) {
    this.pool.all = players;
    this.pool.available = players.map((_, i) => i);
    this.pool.active.clear();
    this.pool.cooldown.clear();
    this.pool.retired.clear();
  }

  checkoutPlayers(count) {
    this.processCooldowns();
    const checked = [];
    const actualCount = Math.min(count, this.pool.available.length);
    for (let i = 0; i < actualCount; i++) {
      const idx = this.pool.available.shift();
      this.pool.active.add(idx);
      this.pool.all[idx].poolState = 'active';
      this.pool.all[idx].displayState = 'active';
      checked.push(this.pool.all[idx]);
    }
    return checked;
  }

  checkinPlayer(player) {
    this.pool.active.delete(player.index);
    // Retired or already respawned — skip
    if (player.poolState === 'retired' || player.poolState === 'cooldown') return;
    // Error → respawn in place
    if (player.displayState === 'error') {
      this.respawnPlayer(player, 'error');
      return;
    }
    this.pool.available.push(player.index);
    player.poolState = 'available';
  }

  respawnPlayer(player, reason) {
    this.pool.active.delete(player.index);
    this.pool.cooldown.delete(player.index);
    this.pool.retired.delete(player.index);
    player.poolState = 'retired';
    const replacement = this.generatePlayers(1, player.index)[0];
    this.pool.all[player.index] = replacement;
    this.pool.available.push(player.index);
    this.state.respawns++;
  }

  blockAndRespawn(player, code, step) {
    player.limitHits++;
    this.state.limitBlocks++;
    this.addLog('cooldown', player.id, `${step} blocked: ${code}. Respawned fresh player.`);
    this.pool.active.delete(player.index);
    this.pool.cooldown.delete(player.index);
    player.poolState = 'retired';
    const replacement = this.generatePlayers(1, player.index)[0];
    this.pool.all[player.index] = replacement;
    this.pool.available.push(player.index);
    this.state.respawns++;
  }

  sendToCooldown(player, cooldownMs, nextAvailableAt) {
    this.pool.active.delete(player.index);
    player.poolState = 'cooldown';
    player.displayState = 'cooldown';
    player.cooldownUntil = Date.now() + cooldownMs;
    player.nextAvailableAt = nextAvailableAt || null;
    this.pool.cooldown.set(player.index, {
      until: player.cooldownUntil,
      nextAvailableAt: nextAvailableAt,
    });
  }

  processCooldowns() {
    const now = Date.now();
    for (const [idx, cd] of this.pool.cooldown) {
      const releaseTime = cd.nextAvailableAt ? new Date(cd.nextAvailableAt).getTime() : cd.until;
      if (now >= releaseTime) {
        this.pool.cooldown.delete(idx);
        this.pool.available.push(idx);
        this.pool.all[idx].poolState = 'available';
        this.pool.all[idx].displayState = 'available';
        this.pool.all[idx].cooldownUntil = null;
      }
    }
  }

  getPoolStats() {
    this.processCooldowns();
    return {
      total: this.pool.all.length,
      available: this.pool.available.length,
      active: this.pool.active.size,
      cooldown: this.pool.cooldown.size,
      retired: this.pool.retired.size,
    };
  }

  freshState(cfg) {
    return {
      cfg,
      running: false,
      draining: false,
      startTime: null,
      endTime: null,
      burstTimer: null,
      uiTimer: null,
      cooldownTimer: null,
      endTimer: null,
      rampTimer: null,
      effectiveBurst: 1,
      rampElapsed: 0,
      flowsInitiated: 0,
      playsStarted: 0,
      playsCompleted: 0,
      wins: 0,
      tryAgain: 0,
      claimFailures: 0,
      limitBlocks: 0,
      unexpectedErrors: 0,
      skippedBursts: 0,
      poolStarved: 0,
      dispatchScheduled: 0,
      retries: 0,
      respawns: 0,
      tryAgainPercent: null,
      rewardWins: {},
      campaignPublic: null,
      lat: { s1: [], s2: [], s3: [], s4: [], s5: [] },
      calls: { s1: 0, s2: 0, s3: 0, s4: 0, s5: 0 },
      rollingWindow: [],
      recentLogs: [],
      errorLog: [],
    };
  }
}

module.exports = LoadEngine;
