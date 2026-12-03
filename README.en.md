<div align="center">

<img src="./assets/logo.png" width="92" alt="hufu-AGY logo" />

# hufu-AGY

### You set direction and boundaries. Mechanisms guard parallel delivery.

Protect human attention and flow: people own direction, boundaries, and decisions; parallel implementation, clean-room gates, cross-family blind review, and Autopilot run on deterministic mechanisms and verifiable evidence.

<p>
  <a href="https://github.com/Blicae/hufu-AGY/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Blicae/hufu-AGY/ci.yml?style=flat&colorA=1c1917&colorB=b83b2a&label=CI" alt="CI" /></a>
  <a href="https://github.com/Blicae/hufu-AGY/releases"><img src="https://img.shields.io/github/v/release/Blicae/hufu-AGY?style=flat&colorA=1c1917&colorB=b83b2a&label=release" alt="Release" /></a>
  <a href="https://github.com/Blicae/hufu-AGY/stargazers"><img src="https://img.shields.io/github/stars/Blicae/hufu-AGY?style=flat&colorA=1c1917&colorB=b83b2a&label=stars" alt="Stars" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D24-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="Node.js >= 24" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/runtime%20deps-0-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="Zero Runtime Dependencies" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="License: MIT" /></a>
</p>

**English** · [简体中文](./README.md)

[Key Designs](#six-key-designs) · [Install](#3-minute-install) · [Upgrade](#lossless-upgrades) · [First Ticket](#your-first-ticket-in-60-seconds) · [Doctor](#environment-self-check) · [Roadmap](./docs/ROADMAP.md) · [Docs](#documentation--security)

<sub>Claude Code · Codex · Gemini CLI · Grok CLI · Native Headless CLIs · Local &amp; Remote Linux SSH</sub>

<br />

<img src="./docs/assets/workflow-en.svg" alt="hufu-AGY cross-family verified multi-agent orchestration workflow" width="100%" />

</div>

---

## Six Key Designs

### 01 · 100% TypeScript, one native 14-file plugin

The control plane and the workers are **100% TypeScript**, with **zero third-party runtime dependencies**. Local development, the panel, and `node:sqlite` need **Node.js >= 24**. A remote Linux host receives only the packed `dist/remote-worker.mjs`: **no Python and no npm install**, just **Node >= 20**. Hufu works through stdio MCP and three lifecycle hooks—no resident daemon, no listening port, no external database. Sources, local/SSH runners, the read-only panel, and three skills ship as **14 verifiable files**.

### 02 · Four-level model × five read-only tabs, without chat noise

**`State → Plan → Stream → Ticket`** persists goals, routes, and minimal units of work, with `Wave` scheduling dependencies and parallelism. The strictly read-only V16 board has five tabs: **Overview, Plan, Feed, Scores, and Policy**. Overview switches between a task list and an SVG ink-flow panorama. None of the tabs exposes a mutating control. Read the blocks as task progress, in flight, execution hosts and concurrency, session state, and paused for confirmation.

`hooks.notify_mode: "milestone"` only surfaces milestones, breakers, and genuine decisions. Routine activity injects **zero bytes** into your main conversation.

### 03 · Cross-family blind review × clean-room gates, evidence before verdicts

- Coding and review families must differ. Every review binds to the exact **40-character `HEAD SHA`**; round two checks only prior blockers and their fixes, with a hard **2-round** cap.
- Patches are replayed in a separate clean worktree before `verify_commands` run. Assertion invariants reject zero-test, all-skipped, and missing-summary false greens.
- For genuinely hard cases, Hufu Counsel can guide cross-family expert escalation or arbitration. `workflow.escalation_rounds` (default `1`, allowed `0/1/2`) limits additional rounds; actual dispatch still requires runbook rules, trusted authorization, and existing gates. Expert opinions never bypass clean-room or review evidence.

### 04 · Physical separation for execution, experience, and ideas

| Asset | Location | Boundary |
|---|---|---|
| Execution slots | `<git-common-dir>/hufu/hufu.sqlite` (the repo-level `.git/hufu/` layout) | WAL short transactions; survives worktree cleanup; never committed |
| Shareable experience capsules | `capsules/` | Worker/orchestrator layers, recursive redaction, optional Ed25519 DSSE attestation |
| Two-level spark box | `<git-common-dir>/hufu/sparks/` and `~/.hufu/sparks/` | Project/global scopes; 100% local and private; naturally outside Git |

Share reusable lessons without sharing private context.

### 05 · Explicit Hufu Counsel, compatible and unobtrusive

`hufu-counsel` is enabled explicitly with `display.counsel_active` and layers onto other skills and personas. Counsel moves through three states. The board never executes them:

1. **Divergence** offers two or three concrete paths and the tradeoff.
2. **Battle Map launch sandbox** is the read-only 30-second launch wizard and plan preview. It copies a launch prompt. It does not write the repo or merge.
3. **Execution** leads with the conclusion and the next action. Process detail stays on the board.

A lightweight hook anchor after compaction, or during a long conversation, prevents mode fade.

Only genuine positive resonance or negative friction may append one private observation to `~/.hufu/counsel-prefs.jsonl`. The hook reads at most three recent valid observations within a 300-byte budget, but injects only a text-free signal that resonance or friction occurred; raw `scene` and `takeaway` text never enters the host model context. **No soliciting praise, no flattery, no self-credit.**

Display names are yours to choose through `display.terms`. The shipped defaults are Autopilot (`自动推进`), Report (`战报`), Capsules (`兵书残页`), Sparks (`灵感匣`, the local idea pool), Counsel (`虎符参谋`), and Runbook (`值守手册`). The launch wizard calls an orchestration template a 锦囊. Override any key; for example set `capsules` to `经验规则` or `autopilot` to `无人值守`. The live Autopilot pill on the panel currently reads `无人值守`.

### 06 · Autopilot, progressive Runbook, and a five-dimension ledger

- **Autopilot**: `hooks.mjs autopilot` advances an agreed Plan under a 30-second atomic PID lease, covering implementation, clean-room verification, serialized review, pre-authorized merges, conflict parking, and final verification. It is not a resident service. The default display term is `自动推进`.
- **Hot/cold ledger**: the current month is hot `ledger/YYYY-MM.jsonl`, closed months are cold `ledger/YYYY-MM.jsonl.gz`, and `ledger/rollup.json` is a rebuildable monthly rollup under `<git-common-dir>/hufu/ledger/`.
- **Monorepo shared dependencies**: clean rooms and worktrees link ignored `node_modules` and `.venv` from the main checkout (a symlink, or a junction on Windows) and unlink them before removal so `git worktree remove` is not stuck on the link. `ENOENT` and timeouts are recorded as `verify_infra` orchestrator experience, not as model failures.
- **Zero-form Runbook**: during a feed retrospective, a mature non-critical habit is added to `~/.hufu/runbook.json` only after your explicit approval.
- **Outcome-based evidence**: `Pass@1`, `Pass^3`, Bayesian smoothing, DORA-style stage timing, rework, and final outcomes are recorded by model version and thinking effort. Infrastructure failures stay separate from model performance; scores feed deterministic three-tier routing.

`host_probe` and Paced Burst pace dispatch across local and remote Linux SSH runners. Worker credentials are stripped before launch, every subprocess uses `shell: false`, and merge/worktree cleanup decisions pass hard safety gates rather than prompt-only promises.

---

## 3-Minute Install

> The control plane needs **Node.js >= 24.0.0** and at least two signed-in, cross-family CLIs with headless support, such as `claude` and `codex`. A remote SSH host only needs **Node >= 20** to run `dist/remote-worker.mjs`. It does not need Python or this plugin.

### Option A: Install from source

```bash
git clone https://github.com/Blicae/hufu-AGY.git
cd hufu-AGY
npm ci
npm run install:plugin
```

The installer builds and verifies 14 delivery files under `~/.gemini/config/plugins/hufu-agy/`. Override the destination with `--dest <dir>` or `HUFU_PLUGIN_DIR`. To update later:

```bash
git pull && npm ci && npm run install:plugin
```

### Option B: Use a prebuilt Release

Download `hufu-agy-<version>.zip` (or `.tar.gz`) and `SHA256SUMS.txt` from [Releases](https://github.com/Blicae/hufu-AGY/releases), verify the archive, and extract it over the plugin directory. No `npm install` is required.

Then ask your main chat:

```text
Run hufu-setup to scan and guide my Hufu environment setup.
```

Presets for `claude`, `codex`, `gemini`, and `grok` usually eliminate custom `executors` entries. Initial setup asks only whether to keep the default display vocabulary. Choose your topology:

- [Local-only configuration](./examples/user-config-local.example.json)
- [Local control + remote Linux SSH](./examples/user-config-remote-ssh.example.json)
- [Full user configuration](./examples/user-config.example.json) · [Repository configuration](./examples/config.example.json)

## Lossless Upgrades

For **0.2.11–0.2.13 → 0.2.14**:

1. Record a baseline with `node <plugin_dir>/dist/hooks.mjs doctor --cwd <repo> --json`, then follow `hufu-setup` to sync all 14 files.
2. Keep `<git-common-dir>/hufu/`; SQLite `schema_version=5` migrates automatically. **Do not delete the database.**
3. Replace legacy external quota scripts with `telemetry.command: "builtin"`, move retired wrappers back to native CLIs, and audit every existing `review_args` entry for privileged options.
4. **Restart the MCP Server**: disable and re-enable `hufu-agy` under Antigravity `Customizations → Installed`, reopen the Hufu panel, and reload the window. Do not judge the upgrade through an old process.
5. Recheck with `doctor --offline --json` and confirm plans, tickets, scores, and feed history remain intact.

## Your First Ticket in 60 Seconds

Give the main chat one small, bounded task:

```text
Create a local_only Hufu plan with one ticket for <specific small task>;
restrict its write set to <files> and use <command> for verification.
```

1. Submit through `hufu_submit_ticket` or `hufu_submit_wave`. Declare `depends_on` for multi-ticket DAGs; choose remote binding or `local_only` before the first GitHub / GitLab campaign.
2. Start the zero-token, settle-only watcher in the background:

   ```bash
   node <plugin_dir>/dist/hooks.mjs watch --cwd <repo>
   ```

3. Observe through the read-only panel while the main chat receives only milestones and decision cards. One-click setup uses the actual installation entry point: run `npm run install:plugin` in a source checkout or enable the plugin from the Marketplace. Both register `dist/hooks.mjs` for `SessionStart`, `PreInvocation`, and `Stop` through the bundled `hooks.json`. `node <plugin_dir>/dist/hooks.mjs --event SessionStart` is the host's invocation after registration, not an init command; there is no separate resident installer.

   With a fully agreed Plan and trusted pre-authorization, use `hooks.mjs autopilot` instead.
4. Verify the real commit, clean-room checks, and cross-family review. After manual or integration-branch completion, reconcile with `hufu_reconcile` / `hufu_close_ticket`.

## Environment Self-Check

```bash
node <plugin_dir>/dist/hooks.mjs doctor --cwd <repo> --offline --json
# From a source checkout:
npm run doctor -- --cwd <repo> --offline
```

Doctor checks Node 24, `node:sqlite`, Git, four-layer configuration, local/SSH executors, Windows `shell: false` launch rules, and **14/14** plugin parity. Remove `--offline` to verify trackers online. Parse failures report only the file and location, never the configuration contents.

## Documentation & Security

- [Architecture and Security Boundaries (0.2.14)](./docs/ARCHITECTURE.md): pure TypeScript module map, 14-file inventory, four-layer configuration isolation, and worker trust boundaries
- [Guardrail Contract](./docs/GUARDRAIL-CONTRACT.md) · [Runner and Telemetry Protocol](./docs/RUNNER-PROTOCOL.md) · [0.2.15 Roadmap](./docs/ROADMAP.md)
- [Hufu Counsel Skill](./skills/hufu-counsel/SKILL.md) · [Setup / Upgrade Skill](./skills/hufu-setup/SKILL.md) · [Advisor Rules](./rules/AGENTS.md)
- [Changelog](./CHANGELOG.md) · [Contributing Guide](./CONTRIBUTING.en.md) · [贡献指南](./CONTRIBUTING.md) · [Security Policy](./SECURITY.md) · [MIT License](./LICENSE)

## Star History

<a href="https://www.star-history.com/#Blicae/hufu-AGY&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&legend=top-left" />
  </picture>
</a>
