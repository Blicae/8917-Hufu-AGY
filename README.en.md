<div align="center">

<img src="./assets/logo.png" width="96" alt="hufu-AGY logo" />

# hufu-AGY (Hufu)

**Cross-Family Verified Multi-Agent Governance & Crash-Safe SQLite Orchestrator for Google Antigravity**

**English** · [简体中文](./README.md)

[![CI](https://github.com/Blicae/hufu-AGY/actions/workflows/ci.yml/badge.svg)](https://github.com/Blicae/hufu-AGY/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Blicae/hufu-AGY?label=release)](https://github.com/Blicae/hufu-AGY/releases)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24.0.0-339933)](https://nodejs.org/)
[![Zero Runtime Dependencies](https://img.shields.io/badge/runtime%20deps-0-blue)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow)](./LICENSE)

</div>

> **Keep your main chat session clean as a strategic advisor.** Delegate parallel worktree coding, pre-review checks, cross-family 40-char `HEAD SHA` code review, merge checks, and safe worktree cleanup to a zero-port control plane. Remote Linux workers execute via the stateless SSH runner; panels adapt polling throttling while open and pause when hidden, keeping GitLab, GitHub, and SSH calls within strict cooldowns.

---

## 10-Second Deterministic Pipeline

Unlike simple worktree-launching scripts where branches run unchecked, every ticket in `hufu-AGY` traverses a deterministic gate chain:

```mermaid
flowchart LR
  queued["queued"] --> admit["host_probe + Paced Burst"]
  admit --> run["running Worktree Coding"]
  run --> verify["verify_commands Pre-Check"]
  verify --> rev["reviewing Cross-Family + 40-char SHA"]
  rev --> rtm["ready_to_merge 7 Merge Gates"]
  rtm --> merged["merged Target Branch"]
  merged --> gc["gc 8 Safety Cleanup Gates"]
  rev -. "2-Round Cap / Escalate" .-> human["waiting_human Owner Card"]
```

---

## Why hufu-AGY? 5 Engineering Barriers

| Dimension | Prompt / Skill Templates | External Worktree TUI / Web Kanban | Heavy Resident Daemon Frameworks | **hufu-AGY** |
|---|---|---|---|---|
| **Host Integration** | Soft prompt constraints; state drifts easily | Standalone TUI or external web service outside the IDE | Resident daemon / bound listening ports | **Native Antigravity MCP App + 3 lightweight hooks, zero bound ports** |
| **Review Integrity** | Same-session soft rule; same-family blind spots | Manual diff reading; no family lock | Generic pipeline; no family isolation | **Cross-family lock + 40-char `HEAD SHA` binding + pre-review `verify_commands` + 2-round anti-nitpick cap** |
| **Persistence & Crash Recovery** | No persistent state machine | Tied to terminal sessions; hard to reconcile | External DB + many runtime dependencies | **0 runtime deps (Node 24 `node:sqlite` WAL short tx); automatic `reconcileOnBoot`** |
| **Host Load & Rate Protection** | Unaware of host load or 429s | Manual slot control or blind fan-out | Static concurrency slots | **`host_probe` admission + Paced Burst + cooldown windows + zero-token `hooks.mjs watch`** |
| **UI & Execution Attack Surface** | No dashboard | Dashboard exposes mutating buttons | Broad privileged control surface | **Strictly read-only 4-tab panel + zero-trust worker env stripping + `shell: false` + 4-layer config trust isolation** |

---

## Core Capabilities

- **Zero-Dependency Crash-Safe Control Plane**: `dependencies: {}` in `package.json`, built on Node 24's built-in `node:sqlite` (WAL short transactions) with no bound daemon ports; isolates state per repo in `<git-common-dir>/hufu/hufu.sqlite` and follows `roots/list_changed` automatically.
- **Cross-Family Lock & Deterministic Quality Gates**: Enforces separate coding and review model families (`runner.families`), binds reviews and merges to exact 40-char `HEAD SHA` and `merge_base` checks, runs pre-review `verify_commands` under cross-process `verify_lock`, guards `allowed_files` scope/wave write collisions, coordinates batches via `review_group`, caps anti-nitpick review loops at 2 incremental rounds before owner decision cards (`approve_override` / `retry_review` / `stop`), fast-forwards clean untouched `depends_on` bases on unlock (with ignored-file collision checks), provides 1-shot `clean_commit` recovery and atomic `stop_intent` cancellation, and runs 8 cleanup checks before removing worktrees.
- **Local & Remote Linux SSH Headless Dispatch**: `dist/local-runner.mjs` schedules built-in presets (`claude`, `codex`, `gemini`, `grok`, `pi`) and custom templates on macOS / Windows; `dist/ssh-runner.mjs` isolates remote execution to stateless `dist/remote-worker.py` while `finalizeRawResult` centralizes verdicts, redaction, and quota detection in TypeScript; `host_probe` + Paced Burst guard every launch and shared remote env (`PATH`, `CODEX_HOME`, etc.) lives once in `runner.ssh_hosts.<host>.env`.
- **Read-Only Dual-Surface Dashboard & Live Scorecard**: Warm-paper / warm-dark 4-tab MCP App (`ui://hufu/panel`: overview, feed, scorecard, policy) with zero mutating buttons, strict project lock in conversation side panes (`aux_pane`), read-only switcher in the global plugin sidebar, 5-CLI `token-ledger`, 7-day causal model scorecard by version + thinking effort (isolating infra failures from model scores), and optional `telemetry.command` quota probes.
- **Zero-Token Watch & Self-Check**: Slim `hufu_submit_ticket`, batch `hufu_submit_wave`, and `hufu_append_input(..., retry: true)`; automatically returns ready-to-run `node dist/hooks.mjs watch --cwd <repo>` for zero-token wakeup; includes deterministic offline/JSON `npm run doctor`.

---

## 3-Minute Local QuickStart (No GitLab / GitHub Required)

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

Hufu ships built-in presets for `claude`, `codex`, `gemini`, `grok`, and `pi`, so you usually **do not need custom `executors` entries**. Ask Antigravity to run `hufu-setup` (scan, probe, configure, self-check), or choose one of the two templates in `~/.hufu/config.json`:

| Topology | Who it's for | Template (`~/.hufu/config.json`) | Prerequisites |
|---|---|---|---|
| **Scenario A: Local Machine Only** | Parallel worktree coding & cross-family review directly on your desktop/laptop | [user-config-local.example.json](./examples/user-config-local.example.json) (`target_host: "local"` + `worktrees_root`) | Node >= 24, writable `worktrees_root`, and >=2 signed-in cross-family CLIs |
| **Scenario B: Local Advisor + Own Linux SSH Box** | Antigravity UI on macOS/Windows, workers executing headless on your Linux workstation/GPU server | [user-config-remote-ssh.example.json](./examples/user-config-remote-ssh.example.json) (`target_host: "gpu-box"` + `ssh_hosts`) | Key-based `ssh -o BatchMode=yes` + `known_hosts`; remote `node >= 24`, `python3`, `git`, signed-in CLIs, and non-login `PATH` in `ssh_hosts.<host>.env` |

1. **Trusted User Layer** (`~/.hufu/config.json`, also see [examples/user-config.example.json](./examples/user-config.example.json)): holds `profiles`, `workspace_bindings`, `tracker`, `runner.command` / `executors` / `ssh_hosts`, allowed `hosts`, and optional `telemetry.command` probes. Put shared remote variables on `ssh_hosts.<host>.env` once, plus `worktrees_root`. `admission` is optional and uses safe built-in defaults when omitted.
2. **Repo Declarative Layer** (`<repo>/.hufu/config.json`, see [examples/config.example.json](./examples/config.example.json)): holds shareable `workflow.review_mode`, `budgets`, and `hooks` settings. Omit `gc.allowed_ignored_dirs` and `hooks.handoff.max_bytes` to inherit the current plugin defaults; add directories with `gc.extra_allowed_ignored_dirs`. The sample `tracker` block applies only after the checkout is listed in `trusted_workspaces`. Otherwise executable commands, `tracker`, `gc.allowed_ignored_dirs`, and silent `auto_merge` / `gc.auto_delete` inside that repo file are stripped. Local grants go in an untracked `.hufu/config.local.json` (add `.hufu/` to `.gitignore` first):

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

### 3. Dispatch Work from Antigravity Chat

Submit with slim `hufu_submit_ticket` (title + branch) or one-shot `hufu_submit_wave`. The control plane fills a missing `base_sha` and worktree, then paces starts with `host_probe` and Paced Burst. Coding, cross-family review, merge checks, and worktree cleanup stay off-thread. Re-queue a `failed` ticket with `hufu_append_input(..., retry: true)`. `.hufu/STATE.md` and the Hufu panel update live.

---

## When to Use Hufu vs. Lightweight Single-Loop Scripts

| Dimension | Lightweight Single-Task Loop | Hufu (`hufu-AGY`) |
|---|---|---|
| **Best for** | Small single-branch changes | Multi-worktree parallelism, wave dependencies, unattended PR/MR batches |
| **Context & Models** | Single-thread loop | Multi-model pools, enforced cross-family review, `.hufu/STATE.md` delta injection |
| **Safety & Observability** | Prompt-driven conventions | SQLite worktree/branch locks, 40-char SHA gates, warm-paper read-only dashboard & 7-day scorecard |

---

## Environment Self-Check

```bash
npm run doctor
npm run --silent doctor -- --json
npm run doctor -- --cwd <repo> --offline
```

`npm run doctor` checks Node.js 24 (`node:sqlite`), `git`, four-layer config loading, local coding executors and the active review pool, SSH target & required host fields, Windows `shell: false` spawn rules (`.cmd` npm shims / `.exe` / `.mjs`), and installed plugin parity (`13/13` files). Pass `--offline` to run offline without probing SSH or trackers. See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the module boundary map and security isolation tables.

## Documentation

- [Architecture Map & Security Boundaries (0.2.11)](./docs/ARCHITECTURE.md)
- [Runner & Telemetry Protocol](./docs/RUNNER-PROTOCOL.md)
- [Advisor Rules](./rules/AGENTS.md)
- [Repo Config Example](./examples/config.example.json), [User Config Example](./examples/user-config.example.json), [Local Example](./examples/user-config-local.example.json) & [Remote SSH Example](./examples/user-config-remote-ssh.example.json)
- [Changelog](./CHANGELOG.md)
- [Contributing Guide](./CONTRIBUTING.md) · [Security Policy](./SECURITY.md)
- [MIT License](./LICENSE)
