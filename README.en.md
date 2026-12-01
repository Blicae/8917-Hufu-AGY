<div align="center">

<img src="./assets/logo.png" width="88" alt="hufu-AGY logo" />

# hufu-AGY (Hufu)

**Zero-Dependency Headless Multi-Agent Orchestration Plugin for Antigravity Desktop (macOS / Windows)**

**English** · [简体中文](./README.md)

[![CI](https://github.com/Blicae/hufu-AGY/actions/workflows/ci.yml/badge.svg)](https://github.com/Blicae/hufu-AGY/actions/workflows/ci.yml)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24.0.0-339933)](https://nodejs.org/)
[![Zero Runtime Dependencies](https://img.shields.io/badge/runtime%20deps-0-blue)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow)](./LICENSE)

</div>

> **Keep your main chat session clean as a strategic advisor.** Delegate parallel worktree coding, verification gates, cross-family 40-char `HEAD SHA` code review, merge checks, and safe worktree cleanup to a zero-port control plane. Remote Linux workers execute via the built-in SSH runner; panels adapt polling throttling while open and pause when hidden, keeping GitLab, GitHub, and SSH calls within strict cooldowns.

---

## Key Features

- **Zero Runtime Dependencies & No Daemon**: `dependencies: {}` in `package.json`. Built on Node 24's built-in `node:sqlite` (WAL short transactions) and bundled into standalone ESM artifacts with no background daemon or port conflicts.
- **Built-in Local and SSH Runners**: `dist/local-runner.mjs` schedules `claude`, `codex`, `gemini`, and custom CLI templates on macOS / Windows. `dist/ssh-runner.mjs` runs headless workers on your own remote Linux hosts over SSH, with no extra console window. There is no resident background port. GitLab, GitHub, and SSH calls use cooldown limits.
- **Health Admission and Slim Submit (0.2.8)**: Before a start, Hufu runs `host_probe` (the remote op is `host-probe`) and releases work with Paced Burst, so a wave does not start all at once. `hufu_submit_ticket` needs a title and a branch; `hufu_submit_wave` submits one wave in one call. Omitted `base_sha` and worktree values are filled by `resolve-ref` / `ensure-worktree`. A `failed` ticket is re-queued with `hufu_append_input(..., retry: true)`. Shared remote `PATH`, `PI_CODING_AGENT_DIR`, and `CODEX_HOME` live once on `runner.ssh_hosts.<host>.env`. Omit `admission` to keep the built-in safe defaults.
- **2-Round Anti-Nitpick Review Convergence (0.2.9)**: Blocks re-reviewing the exact same failed `head_sha` without a new fix commit; narrows Round 2 to the incremental `prev_fail_head..head_sha` diff focused strictly on verifying prior blockers without inventing new edge-case nitpicks; trips after 2 consecutive failed reviews into an explicit owner decision card (`approve_override` after clean-tree verification, `retry_review` granting strictly 1 more check round, or `stop`).
- **Deterministic Quality & Safety Gates**:
  - **Cross-Family Review Lock**: Coding family and review family must differ (extensible via `runner.families`), preventing self-review.
  - **40-Char SHA Binding**: Reviews and merges bind to exact 40-char `HEAD SHA` and `merge_base` checks; post-review edits void prior approvals.
  - **Zero-Trust Worker Env**: Strips push tokens, SSH agent sockets, and nested agent env vars before spawning workers (`shell: false`).
  - **Split Budgets & 8-Gate Worktree GC**: Separates start failures, review rework limits (default max 2), and hop fuses; verifies cleanliness, branch identity, and stash state before removing worktrees.
- **Read-Only Warm-Paper Dashboard (MCP Apps `ui://hufu/panel`)**: warm-paper and warm-dark themes, four read-only tabs (总览 / 战报 / 评分 / 策略: overview, reports, scorecard, policy), a version mark in the header, and adaptive near-real-time refresh while the panel is open. Hidden tabs pause polling. Merge and cleanup still require trusted `workflow.auto_merge` / `gc.auto_delete` or an explicit confirmation.
- **Multi-Workspace Isolation & Dual-Surface Dashboard (0.2.10)**: maintains an isolated context pool per repository root so each project reads and writes its own `<git-common-dir>/hufu/hufu.sqlite`, automatically tracks `roots/list_changed`, locks conversation-scoped side panes (`aux_pane`) strictly to the active project, and shows a compact read-only workspace switcher in the left global plugin sidebar.
- **Zero-Token Watch, Orchestration Guards & Self-Check (0.2.11)**: emits ready-to-run `node dist/hooks.mjs watch --cwd <repo>` (`watch_cmd`) for zero-token wakeup; enforces `allowed_files` scope/wave collision guards, `verify_commands` pre-review checks with cross-process locking, and `review_group` coordination; auto-syncs untouched `depends_on` worktree bases on unlock, provides 1-shot `clean_commit` auto-nudge recovery and atomic `stop_intent` cancellation; separates stateless `remote-worker.py`, 5-CLI `token-ledger`, and `npm run doctor`.
- **Live Model Scorecard & Telemetry**: Tracks reliability, low-rework rate, review quality, and efficiency by model version + reasoning effort, separating infra timeouts/rate-limits from model quality.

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

`npm run doctor` checks Node.js 24 (`node:sqlite`), `git`, four-layer config loading, local coding executors and the active review pool, SSH target & required host fields, Windows `shell: false` spawn rules (`.cmd` npm shims / `.exe` / `.mjs`), and installed plugin parity (`13/13` files). Pass `--offline` to run offline without probing SSH or trackers. See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) for the module boundary map.

## Documentation

- [Architecture Map (0.2.11)](./docs/ARCHITECTURE.md)
- [Runner & Telemetry Protocol](./docs/RUNNER-PROTOCOL.md)
- [Advisor Rules](./rules/AGENTS.md)
- [Repo Config Example](./examples/config.example.json), [User Config Example](./examples/user-config.example.json), [Local Example](./examples/user-config-local.example.json) & [Remote SSH Example](./examples/user-config-remote-ssh.example.json)
- [Changelog](./CHANGELOG.md)
- [Contributing Guide](./CONTRIBUTING.md) · [Security Policy](./SECURITY.md)
- [MIT License](./LICENSE)
