# Gami5 Load Test & Distribution Simulator — Context

## What We're Building

A **browser-based load testing dashboard** for the Gami5 gamification platform. It simulates real users playing campaign games (spin wheel, scratch card, etc.) at configurable rates to test:
1. **Throughput** — how many concurrent users/API calls the backend can handle
2. **Reward distribution correctness** — are rewards distributed per the configured tryAgainPercent and strategy

## Architecture

```
Browser (index.html + app.js + style.css)
  ↕ SSE (live stats, 500ms)
Node.js server (server.js — proxy + engine + API)
  ↕ HTTP proxy
Gami5 BFF (:3000) → microservices (game-service, reward-service, merchant-service)
```

- **`engine.js`** — Pure simulation engine. Creates a pool of N unique player identities, fires them through a 5-step API flow (matching the real frontend's flow). Tracks latency, wins, errors, respawns.
- **`server.js`** — HTTP server: proxies API calls to BFF, serves static files, runs the engine, pushes live state via SSE, auto-generates reports on test stop.
- **`public/index.html`** — Dashboard UI: config panel, live stats cards, throughput/latency charts, player pool grid, campaign inspector, distribution drift tab.
- **`public/app.js`** — Frontend logic: reads config, connects to SSE, updates UI, renders charts (Chart.js), handles prepare/start/stop/export.
- **`public/style.css`** — Dark theme styling.

Run: `node dashboard/server.js` (proxies to BFF at `:3000`).

## The 5-Step Player Flow

Each simulated player goes through the exact same API calls as the real frontend:

```
Step 1: GET  /api/campaigns/:id/public        → campaign config (cached per player)
Step 2: GET  /api/game-session/eligibility     → check if player is eligible
Step 3: POST /api/game-session                 → create/reuse session (idempotent)
Step 4: POST /api/game-session/:sessionId/play → start a play (returns playId)
Step 5: PATCH /api/game-play/:playId/complete  → complete play (JIT reward decision)
```

## Pool Model (Fixed N, Respawn on Limit)

```
Pool of N unique player slots (constant size)
    │
    ├─→ Burst scheduler fires available players through the 5-step flow
    │   (burstSize players every intervalMs)
    │
    ├─→ Think time (500-3000ms) = gameplay duration between plays
    │
    ├─→ Player completes → returns to pool immediately (no cooldown)
    │   (winner recycles instantly; try-again recycles instantly)
    │
    └─→ Player hits daily limit → mark "blocked", fresh identity in SAME slot
        (new unique ID, same pool position, N stays constant)
```

Key rules:
- Pool size N never grows (replacements happen in-place)
- No artificial cooldowns on wins (removed 60s lockout)
- Think time is the only throttle between a player's plays
- `tryAgainPercent` is extracted from campaign S1 data

### Session Model (important — do not "fix")

By default the sim POSTs the session endpoint **on every play cycle** (S3). This is
**deliberate** — it models the **worst case** where every play is an independent
browser visit (a user re-enters the campaign page for each play, or new devices
arrive), so the session endpoint is stressed at the same rate as plays. The
**Sticky Sessions** toggle (default off) switches to the realistic lower bound:
one session reused per player, matching a user who stays on the page. Do not
change the default behavior — both modes are intentional extremes to compare.

## Engine State Tracking

The engine tracks these metrics (pushed via SSE every 500ms):
- `flowsInitiated`, `playsStarted`, `playsCompleted` — funnel
- `wins`, `tryAgain`, `claimFailures` — reward distribution
- `limitBlocks`, `respawns` — limit handling
- `unexpectedErrors`, `retries` — error handling
- `skippedBursts` — pool exhaustion indicator
- `lat.s1..s5` — latency arrays per step (P50/P80/P95/P99 computed)
- `rewardWins` — per-reward win counts (keyed by rewardId)
- `tryAgainPercent` — extracted from campaign config
- `sustainableRps` — computed from N / (avgThink + avgFlow)

## Real Backend Endpoints

All calls go through the dashboard proxy (`server.js`) which forwards to BFF (`:3000`):

| Step | Method | Path | Response |
|------|--------|------|----------|
| S1 | GET | `/api/campaigns/:id/public` | `{gameTemplateId, tryAgainPercent, distributionConfig, rewards}` |
| S2 | GET | `/api/game-session/eligibility?campaignId=X&playerId=Y` | `{eligible, reason?, nextAvailableAt?}` |
| S3 | POST | `/api/game-session` `{campaignId, playerId, gameTemplateId}` | `{sessionId}` (idempotent) |
| S4 | POST | `/api/game-session/:sessionId/play` | `{playId, expiresAt}` |
| S5 | PATCH | `/api/game-play/:playId/complete` `{score:100}` | `{hasReward, rewardId?, couponCode?, warning?}` |

## Current Status

### Working
- 5-step flow matches real frontend exactly (worst-case session-per-play by default, sticky toggle available)
- Pool stays fixed at N (in-place respawn on limit)
- SSE live stats, charts, player grid
- Auto-report + log on test stop
- Countdown timer (remaining, not elapsed)
- Distribution analysis (win rate vs configured, per-reward breakdown)
- Sustainability calc (target RPS vs achievable)
- Campaign inspector (distribution config, rewards, zones)
- Distribution drift tab (simulator vs DB comparison)
- **Pacing-aware expected win**: the factor-aware calculator mirrors
  `distribution.engine.ts` exactly — per-reward `pacing_factor =
  clamp(1 − ((distributed − maxAlloc×progress)/maxAlloc) × sensitivity, 0.5, 1.5)`,
  effective weight = `base × strategy × zone × pacing`, and out-of-stock rewards
  (`available ≤ 0`) are dropped from the pool. Live per-reward counters are fetched
  from `GET /api/rewards/stats/campaign` (needs the merchant cookie) and merged into
  the campaign data used by the drift tab + reports. WITHOUT the cookie (or before
  enrichment), pacing is not modeled and the expected win falls back to nominal —
  so a paced campaign will show an apparent "drift" until live counters are attached.
- **Three-column set vs observed**: `Set (configured)` stays the merchant's intent
  (weights + tryAgainPercent); `Expected (factor-aware)` is what the engine actually
  targets including pacing; `Observed` is what the sim measured. Drift verdict
  compares Observed vs Expected (factor-aware), not vs Set.
- **Midpoint pacing model**: because the engine reads live counters per play, the
  expected win is computed at the RUN MIDPOINT — `distributed = baseline + liveWins/2`,
  `available = baseline − liveWins/2` — where `liveWins` is the test's own per-reward
  wins. A start-snapshot expectation would be too loose; an end-snapshot too tight;
  the midpoint matches what the engine actually experienced on average.
- **Drift explanation note**: reports and the drift tab render an auto-generated
  `Drift explanation` block (`public/drift-note.js`) that decomposes the observed-vs-
  expected divergence into the engine factors actually active — `pacing` (with the
  per-reward factor and avg), `strategy` curve, `zone` multipliers, `blackout`,
  `stockout` (out-of-stock rewards dropped), `restricted`, and `scoregate` (skill
  thresholds flagged, not numerically modeled). Each driver's pp impact is computed
  by cascade attribution (strategy → zones → pacing) so contributions sum to the
  total divergence, then the residual gap is checked against the 95% CI band
  (±1.96×√(p(1−p)/N)): within band = sampling noise; outside band = mismatch to
  investigate. If pacing is ON but live counters weren't attached, the note says so
  explicitly instead of blaming a config mismatch.
- **Campaign-aware auto-config**: fetches the campaign's real limits
  (`daily/weekly/monthly/campaign`) from the public endpoint and computes the
  required unique players, plays-per-player, and unique users served — so the
  test is sized correctly for ANY campaign, no manual guessing, no accidental
  limit blocks
- **Neutral config-based estimate**: "pool can sustain" is computed from config
  + last *healthy* run, never from a stale collapsed latency snapshot
- **Pool-starved counter**: burst slots that went unfilled are counted (was
  previously silent)

### Known Issues
1. **Reward-service DB pool (`max:10`)** is the real bottleneck. At 25+ RPS, the `reward_counters` query times out (`connectionTimeoutMillis: 10000`). This is a genuine backend limit — the load test correctly finds it. Options: increase DB pool, reduce simulator concurrency, or accept the limit.
2. **Comparing a capped campaign (C10, daily limit 2) to an unlimited one (C1, daily 10000) is apples-vs-oranges for latency.** The capped campaign forces ~10× more unique players (and thus more Step-1 campaign loads + session creations), but the dominant latency driver at 100 RPS is the reward-service pool / `reward_batches` hot-row claim — NOT the campaign limits. A test with 29,793 claims at 100 RPS on an unlimited campaign stayed at 156ms P95; a capped campaign with 5,990 claims hit 3.4s P95. The simulator is correct; the campaigns are not directly comparable.

## Config Panel

| Field | Default | Meaning |
|-------|---------|---------|
| BFF Base URL | localhost:3000 | Target backend |
| Campaign ID | — | Campaign to test |
| Simulated Players | 1000 | Pool size N (concurrent unique users) — ⚡ Auto-Config fills this |
| Burst Size | 100 | Players dispatched per burst |
| Burst Interval | 1000ms | Time between bursts |
| Think Time | 1000-3000ms | Gameplay duration (min-max) |
| Sticky Sessions | Off | Off = fresh session per play (worst case); On = reuse 1 session per player |
| Duration | 5m | Test length (∞ for manual stop) |
| SLA P95 | 1000ms | Step 5 latency target |
| ⚡ Auto-Config | — | Fetches campaign limits, computes + fills required players, shows unique users served |

## Report Output

Auto-generated markdown report on test stop:
- Test Configuration
- Results (funnel, win rate, error rate, respawns, claim failures, target vs sustainable RPS)
- Distribution Analysis (configured tryAgainPercent vs actual, per-reward wins, drift indicator)
- Latency Breakdown (per-step P50/P80/P95/P99 with SLA tags)
- Error Breakdown
- Top Errored Players
- Diagnosis Notes
