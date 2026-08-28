# Gami5 Load Test & Distribution Simulator

A standalone, browser-based load testing dashboard and simulation engine for the Gami5 gamification platform. It simulates realistic, concurrent player traffic (spin wheel, scratch card, instant win, skill games) through the exact 5-step client API lifecycle to benchmark backend throughput, latency, and reward distribution accuracy.

---

## Features

- **Real 5-Step API Emulation:** Executes the exact client API flow (`public config` → `eligibility` → `create session` → `start play` → `complete play & claim`).
- **Concurrent Player Pool:** Fixed pool of $N$ unique players with configurable burst rate, think time, and in-place respawn when play limits are reached.
- **Real-Time SSE Telemetry:** Live 500ms streaming updates of throughput, step latencies (P50, P80, P95, P99, Max), error rates, and pool states.
- **Distribution Drift Verification:** Compares real-time distribution outcomes against configured campaign `tryAgainPercent`, pacing curves, and base weights.
- **Auto Markdown Reports & Logs:** Automatically saves markdown test summaries into `results/` and detailed error logs into `logs/` upon stopping a test run.
- **Zero External Dependencies:** Built completely with native Node.js standard libraries (`http`, `crypto`, `events`, `fs`, `path`).

---

## Directory Structure

```
dashboard/
├── CONTEXT.md           # Architecture context and design rationale
├── README.md            # Usage and setup guide
├── .gitignore           # Git ignore rules for logs and reports
├── engine.js            # Headless player pool and simulation engine
├── server.js            # Node.js proxy server & SSE stream hub
├── logs/                # Auto-generated runtime logs (git-ignored, .gitkeep preserved)
├── results/             # Auto-generated markdown test reports (git-ignored, .gitkeep preserved)
└── public/              # Browser dashboard UI
    ├── index.html       # Single-page dashboard application
    ├── app.js           # Frontend logic, charts (Chart.js), and SSE listener
    ├── style.css        # Dashboard styling (dark theme)
    ├── drift-note.js    # Statistical drift explanations
    └── expected-win.js  # Expected probability math helpers
```

---

## Quick Start

### 1. Prerequisites
- Node.js 18+ (no `npm install` needed — runs on pure Node.js stdlib).
- Running Gami5 backend services (BFF at `http://localhost:3000` or remote staging/prod environment).

### 2. Start the Dashboard Server

To test against your **local BFF** (default `http://localhost:3000` on port `4321`):
```bash
node server.js
```

To test against a **specific environment** (e.g. dev, staging, prod):
```bash
# Explicit local BFF
node server.js http://localhost:3000

# Remote dev environment
node server.js https://dev.gami5.ai/gami5

# Staging environment
node server.js https://staging.gami5.ai

# Custom dashboard port (via PORT env)
PORT=8080 node server.js http://localhost:3000
```

### 3. Open the Dashboard in Browser
Open your browser and navigate to:
```
http://localhost:4321
```

---

## How to Run a Load Test

1. **Select / Paste Campaign ID:**
   - Choose a seeded campaign from the dropdown or paste an active Campaign ID.
2. **Configure Load Parameters:**
   - **Pool Size ($N$):** Number of concurrent player identities (e.g., `50`–`500`).
   - **Burst Size:** How many players are dispatched per tick (e.g., `5`–`20`).
   - **Burst Interval:** Milliseconds between dispatch ticks (e.g., `100ms`).
   - **Think Time:** Simulated gameplay duration between plays (e.g., `500ms`–`2000ms`).
   - **Sticky Sessions (Optional):** Toggle ON to reuse 1 session per player, or leave OFF (default) to simulate worst-case fresh browser sessions per play.
3. **Start Test:** Click **"Start Test"**. Watch live metrics, step-by-step latency graphs, and win/loss ratios.
4. **Stop & Review Reports:**
   - Click **"Stop Test"** (or let it run to a target play count).
   - An automated markdown report is generated in `results/report_<TIMESTAMP>.md`.
   - Detailed per-player error logs are captured in `logs/dashboard-errors_<TIMESTAMP>.log`.

---

## Git / Source Control Setup

To initialize this folder as its own standalone repository and push to GitHub:

```bash
cd test/load-test/dashboard

# 1. Initialize git
git init

# 2. Stage files (logs/ and results/ contents are automatically ignored)
git add .

# 3. Commit
git commit -m "Initial commit: Gami5 distribution load testing dashboard"

# 4. Set remote and push
git remote add origin https://github.com/ketan-n-gami5/distribution-testing.git
git branch -M main
git push -u origin main
```

