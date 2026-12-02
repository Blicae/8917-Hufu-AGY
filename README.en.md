<div align="center">

<img src="./assets/logo.png" width="92" alt="hufu-AGY logo" />

# hufu-AGY

### Stop letting one agent grade its own homework.

Run parallel coding worktrees off-thread, enforce cross-family review on exact 40-char SHAs, and wake your main chat only when a decision is needed.

<p>
  <a href="https://github.com/Blicae/hufu-AGY/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Blicae/hufu-AGY/ci.yml?style=flat&colorA=1c1917&colorB=b83b2a&label=CI" alt="CI" /></a>
  <a href="https://github.com/Blicae/hufu-AGY/releases"><img src="https://img.shields.io/github/v/release/Blicae/hufu-AGY?style=flat&colorA=1c1917&colorB=b83b2a&label=release" alt="Release" /></a>
  <a href="https://github.com/Blicae/hufu-AGY/stargazers"><img src="https://img.shields.io/github/stars/Blicae/hufu-AGY?style=flat&colorA=1c1917&colorB=b83b2a&label=stars" alt="Stars" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D24-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="Node.js >= 24" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/runtime%20deps-0-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="Zero Runtime Dependencies" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="License: MIT" /></a>
</p>

**English** · [简体中文](./README.md)

[Why Hufu](#what-problem-does-it-solve) · [See It Work](#see-it-in-action) · [By the Numbers](#by-the-numbers) · [QuickStart](#3-minute-quickstart) · [Doctor](#environment-self-check) · [Docs](#documentation)

<sub>Works with Claude Code · Codex · Gemini CLI · Grok CLI · Native Headless CLIs · Local &amp; Remote Linux SSH</sub>

<br />

<img src="./docs/assets/workflow-en.svg" alt="hufu-AGY cross-family verified multi-agent orchestration workflow" width="100%" />

</div>

---

## What Problem Does It Solve?

Running multiple coding agents in parallel rarely fails because models cannot write code—it fails on three operational gaps:

1. **Babysitting 3 terminal panes burns your attention**
   Branches collide, logs flood your main chat, and half-finished tasks linger. `hufu-AGY` runs each ticket in an isolated Git worktree (locally or over SSH on Linux hosts) so your **main Antigravity chat stays clean as a strategic advisor**.
2. **Same-family self-review turns into rubber-stamping**
   One model family reviewing its own patch misses its own blind spots. Hufu enforces a strict **coding family ≠ review family** lock bound to the exact 40-char `HEAD SHA`, runs local `verify_commands` before review, and caps anti-nitpick loops at 2 incremental rounds before surfacing an owner decision card.
3. **Long chats compact and forget what is in flight**
   The permanent **`State → Plan → Stream → Ticket`** model, horizontal `Wave` schedule, dependency edges, and dispatch state persist in per-repo `node:sqlite` (WAL short transactions) plus `.hufu/STATE.md` delta re-anchoring. A zero-token `hooks.mjs watch` listener wakes your main session only for milestones or real decisions.

---

## See It in Action

Send one instruction in Antigravity chat:

```text
Split this refactor into 3 parallel worktrees with Hufu (code with claude, cross-family review with codex), and advance them off-thread.
```

The control plane prepares missing base refs and worktrees, throttles launches via `host_probe` + Paced Burst, and emits a **zero-token wakeup command**:

```text
✓ Queued wave-auth (3 tickets: T1-schema -> T2-api, T3-guard), base refs and worktrees ready
  watch_cmd: node dist/hooks.mjs watch --cwd /path/to/repo

  [Off-Thread] T1-schema (claude) ──▶ verify_commands ✓ ──▶ codex review PASS (40-char SHA lock) ──▶ green merge & safe GC
  [Off-Thread] T3-guard  (claude) ──▶ verify_commands ✓ ──▶ codex review FAIL (caught race bug)  ──▶ 1 rework ──▶ PASS ──▶ merge
  [Main Chat]  0 polling tokens burned; wakes only if a 2-round cap or dirty tree needs your call:
               [hufu-watch] WAKEUP · decision card card:T3:review_cap (approve_override / retry_review / stop)
```

Open either the left global plugin sidebar or the project-locked side panel for **4 read-only tabs (Overview / Feed / Scorecard / Policy)**, list and ink-flow panorama views, and 7-day model evidence. The default `milestone` hook keeps process noise off the main chat; the panel has zero mutating buttons.

---

## By the Numbers

| Dimension | Typical Multi-Agent Scripts / Daemons | **hufu-AGY** |
|---|---|---|
| **Runtime npm dependencies** | Dozens of external packages | **`0`** (Node.js 24 built-in `node:sqlite`, standalone ESM bundles) |
| **Resident ports / background daemons** | Always-on web/API ports | **`0`** (stdio MCP + 3 lightweight hooks + zero-token `watch`) |
| **Review isolation & convergence** | Self-review or manual diff inspection | **Cross-family lock** + **40-char `HEAD SHA`** + pre-review checks + **`2`-round** cap |
| **Merge & worktree safety** | Manual cleanup or raw `rm -rf` | **`7` merge gates** + **`8` worktree GC safety gates** |
| **Dashboard & worker trust boundary** | Mutating UI / full host env passthrough | **Strictly read-only 4-tab panel** + **zero-trust env stripping** + `shell: false` + **`4`-layer config isolation** |

> **Built by dogfooding Hufu**: `hufu-AGY` itself is hardened through multi-wave dispatches and cross-family reviews. Real command fixtures plus direct module tests pin the four algorithm contracts: assertion invariants, deterministic routing, signed capsules, and deterministic snapshots.

<details>
<summary>Expand full capability matrix &amp; 5-dimension engineering comparison</summary>

### 5-Dimension Engineering Comparison

| Dimension | Prompt / Skill Templates | External Worktree TUI / Web Kanban | Heavy Resident Daemon Frameworks | **hufu-AGY** |
|---|---|---|---|---|
| **Host Integration** | Soft prompt constraints; state drifts easily | Standalone TUI or external web service outside the IDE | Resident daemon / bound listening ports | **Native Antigravity MCP App + 3 lightweight hooks, zero bound ports** |
| **Review Integrity** | Same-session soft rule; same-family blind spots | Manual diff reading; no family lock | Generic pipeline; no family isolation | **Cross-family lock + 40-char `HEAD SHA` binding + pre-review `verify_commands` + 2-round anti-nitpick cap** |
| **Persistence & Crash Recovery** | No persistent state machine | Tied to terminal sessions; hard to reconcile | External DB + many runtime dependencies | **0 runtime deps (Node 24 `node:sqlite` WAL short tx); automatic `reconcileOnBoot`** |
| **Host Load & Rate Protection** | Unaware of host load or 429s | Manual slot control or blind fan-out | Static concurrency slots | **`host_probe` admission + Paced Burst + cooldown windows + zero-token `hooks.mjs watch`** |
| **UI & Execution Attack Surface** | No dashboard | Dashboard exposes mutating buttons | Broad privileged control surface | **Strictly read-only 4-tab panel + zero-trust worker env stripping + `shell: false` + 4-layer config trust isolation** |

### Core Mechanism Inventory

- **Multi-Workspace Isolation & Dual-Surface Dashboard**: Isolates `<git-common-dir>/hufu/hufu.sqlite` per repository root, follows `roots/list_changed`, locks conversation-scoped side panes (`aux_pane`) to the active repo, and offers a read-only workspace switcher in the global plugin sidebar.
- **Deterministic Orchestration Guards**: Enforces `allowed_files` scope/wave collision checks, `verify_commands` pre-review gates with cross-process `verify_lock`, `review_group` coordination, fast-forward base alignment for untouched `depends_on` worktrees (with ignored-file collision detection), 1-shot `clean_commit` auto-nudge recovery, and atomic `stop_intent` cancellation.
- **Local + Remote Linux SSH Headless Execution**: `dist/local-runner.mjs` and `dist/ssh-runner.mjs` + stateless `dist/remote-worker.py` centralize verdict parsing, redaction, and quota detection (`finalizeRawResult`); presets cover `claude`, `codex`, `gemini`, and `grok`, while other native CLIs use separate coding and read-only review arguments. Shared remote `PATH` / `CODEX_HOME` stays once on `runner.ssh_hosts.<host>.env`.
- **Multi-CLI Usage Ledger & 7-Day Causal Scorecard**: `token-ledger` records only verifiable token counts and scores models by version + thinking effort while isolating infra timeouts/slots/429s. Bayesian smoothing and Pass³ feed deterministic three-tier routing; `telemetry.command: "builtin"` reads Orca or redacted snapshots directly.
- **Two-Layer Experience Capsules & Golden Slots**: worker / orchestrator capsules support Ed25519 DSSE attestation, deterministic Top-3 matching, a 600-byte budget, and 180-day stale archival. Declarative slots reject overlapping write sets, schedule `depends_on`, and stagger ports; Git and folder snapshots provide reproducible workspace fingerprints.

</details>

---

## 3-Minute QuickStart

### 1. Build & Install the Plugin (One-Command Sync or Release Archive)

> Prerequisites: **Node.js >= 24.0.0** and at least two cross-family headless CLIs installed and signed in (e.g. `claude` and `codex`, or `gemini`).

**Option A: One-command install & upgrade from source (recommended for teams)**

```bash
git clone https://github.com/Blicae/hufu-AGY.git
cd hufu-AGY
npm ci
npm run install:plugin
```

`npm run install:plugin` builds the standalone bundles and syncs all 13 verified plugin files into `~/.gemini/config/plugins/hufu-agy/` (override with `--dest <dir>` or `HUFU_PLUGIN_DIR`, with SHA256 verification). To update later:

```bash
git pull && npm ci && npm run install:plugin
```

**Option B: Download prebuilt archive from GitHub Releases**

Download `hufu-agy-<version>.zip` (or `.tar.gz`) and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/Blicae/hufu-AGY/releases), then extract into `~/.gemini/config/plugins/hufu-agy/` (no `npm install` needed).

<details>
<summary>Alternative: manual copy commands (including assets/ icon)</summary>

Link or copy `plugin.json`, `hooks.json`, `mcp_config.json`, `assets/`, `rules/`, `skills/`, and `dist/` (built via `npm run build`) into your Antigravity plugin directory (omitting `assets/` drops the plugin icon):

- **macOS / Linux**:
  ```bash
  mkdir -p ~/.gemini/config/plugins/hufu-agy
  cp -R plugin.json hooks.json mcp_config.json assets rules skills dist ~/.gemini/config/plugins/hufu-agy/
  ```
- **Windows (PowerShell)**:
  ```powershell
  $dst = "$env:USERPROFILE\.gemini\config\plugins\hufu-agy"
  New-Item -ItemType Directory -Force $dst | Out-Null
  Copy-Item -Recurse -Force plugin.json,hooks.json,mcp_config.json,assets,rules,skills,dist $dst
  ```

</details>

### 2. Guided Setup & Two Ready-to-Use Topologies

Hufu ships presets for `claude`, `codex`, `gemini`, and `grok`, so you usually **do not need custom `executors` entries**. Other native CLIs use their official headless options directly rather than a retired wrapper. Ask Antigravity to run `hufu-setup` (scan, probe, configure, self-check), or choose one of the two templates in `~/.hufu/config.json`:

| Topology | Who it's for | Template (`~/.hufu/config.json`) | Prerequisites |
|---|---|---|---|
| **Scenario A: Local Machine Only** | Parallel worktree coding & cross-family review directly on your desktop/laptop | [user-config-local.example.json](./examples/user-config-local.example.json) (`target_host: "local"` + `worktrees_root`) | Node >= 24, writable `worktrees_root`, and >=2 signed-in cross-family CLIs |
| **Scenario B: Local Advisor + Own Linux SSH Box** | Antigravity UI on macOS/Windows, workers executing headless on your Linux workstation/GPU server | [user-config-remote-ssh.example.json](./examples/user-config-remote-ssh.example.json) (`target_host: "remote-linux"` + `ssh_hosts`) | Key-based `ssh -o BatchMode=yes` + `known_hosts`; remote `node >= 24`, `python3`, `git`, signed-in CLIs, and non-login `PATH` in `ssh_hosts.<host>.env` |

1. **Trusted User Layer** (`~/.hufu/config.json`, also see [examples/user-config.example.json](./examples/user-config.example.json)): holds `profiles`, `workspace_bindings`, `tracker`, `runner.command` / `executors` / `ssh_hosts`, allowed `hosts`, and optional `telemetry.command` probes. Put shared remote variables on `ssh_hosts.<host>.env` once, plus `worktrees_root`. `admission` is optional and uses safe built-in defaults when omitted.
2. **Repo Declarative Layer** (`<repo>/.hufu/config.json`, see [examples/config.example.json](./examples/config.example.json)): holds shareable `workflow.review_mode`, `budgets`, and `hooks` settings. Omit `gc.allowed_ignored_dirs` and `hooks.handoff.max_bytes` to inherit the current plugin defaults; add directories with `gc.extra_allowed_ignored_dirs`. Unless listed in `trusted_workspaces`, executable commands, `tracker`, `gc.allowed_ignored_dirs`, and silent `auto_merge` / `gc.auto_delete` inside that repo file are stripped. Local grants go in an untracked `.hufu/config.local.json` (add `.hufu/` to `.gitignore` first):

```json
{
  "schema_version": 1,
  "workflow": {
    "review_mode": "single",
    "auto_merge": true
  },
  "gc": { "auto_delete": true }
}
```

### 3. Lossless Upgrade to 0.2.14

Follow `hufu-setup` to sync the 13 delivery files and record a baseline with `node <plugin_dir>/dist/hooks.mjs doctor --cwd <repo> --json`. Replace legacy external quota scripts with `telemetry.command: "builtin"`, move retired wrappers and misplaced repo executors back to native CLIs and `~/.hufu/config.json`. Audit every existing executor's `review_args`, remove privileged options, and restore the CLI's official read-only review mode; on Windows, use a verified isolated execution environment when filesystem-level read-only isolation is required. SQLite `schema_version=5` migrates without data loss—**do not delete the database**. Restart `hufu-agy` under Antigravity `Customizations → Installed`, reopen the panel, reload the window, then recheck with `doctor --offline --json`.

### 4. Dispatch & Daily Control

Persist decisions as **`State → Plan → Stream → Ticket`**, with `Wave` as the horizontal schedule; choose remote binding or `local_only` before the first GitHub / GitLab campaign. Submit with slim `hufu_submit_ticket` (title + branch) or one-shot `hufu_submit_wave`. The control plane fills a missing `base_sha` and worktree, then paces starts with `host_probe` and Paced Burst. Re-queue a `failed` ticket with `hufu_append_input(..., retry: true)`; use `hooks.mjs autopilot` for bounded plan-level progress or `watch` for settle-only wakeups.

---

## When to Use Hufu vs. Lightweight Single-Loop Scripts

| Dimension | Lightweight Single-Task Loop | Hufu (`hufu-AGY`) |
|---|---|---|
| **Best for** | Small single-branch changes | Multi-worktree parallelism, wave dependencies, unattended PR/MR batches |
| **Context & Models** | Single-thread loop | Multi-model pools, enforced cross-family review, `.hufu/STATE.md` delta injection |
| **Safety & Observability** | Prompt-driven conventions | SQLite worktree/branch locks, 40-char SHA gates, read-only dashboard & 7-day scorecard |

---

## Environment Self-Check

```bash
npm run doctor
npm run --silent doctor -- --json
npm run doctor -- --cwd <repo> --offline
```

`npm run doctor` checks Node.js 24 (`node:sqlite`), `git`, four-layer config loading, local coding executors and the active review pool, SSH target & required host fields, Windows `shell: false` spawn rules (`.cmd` npm shims / `.exe` / `.mjs`), and installed plugin parity (`13/13` files). Pass `--offline` to run offline without probing SSH or trackers. See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the module boundary map and security isolation tables.

---

## Documentation

- [Architecture Map & Security Boundaries (0.2.14)](./docs/ARCHITECTURE.md)
- [Runner & Telemetry Protocol](./docs/RUNNER-PROTOCOL.md)
- [Advisor Rules](./rules/AGENTS.md)
- [Repo Config Example](./examples/config.example.json), [User Config Example](./examples/user-config.example.json), [Local Example](./examples/user-config-local.example.json) & [Remote SSH Example](./examples/user-config-remote-ssh.example.json)
- [Changelog](./CHANGELOG.md) · [Contributing Guide](./CONTRIBUTING.md) · [Security Policy](./SECURITY.md) · [MIT License](./LICENSE)

## Star History

<a href="https://www.star-history.com/#Blicae/hufu-AGY&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&legend=top-left" />
  </picture>
</a>
