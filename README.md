<div align="center">

<img src="https://raw.githubusercontent.com/Blicae/hufu-AGY/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/assets/logo.png" width="92" alt="hufu-AGY logo" />

# hufu-AGY

### You set direction and boundaries. Mechanisms guard parallel delivery.

Protect human attention and flow: people own direction, boundaries, and decisions; parallel implementation, clean-room gates, cross-family blind review, and Autopilot run on deterministic mechanisms and verifiable evidence.

<p>
  <a href="https://github.com/Blicae/hufu-AGY/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Blicae/hufu-AGY/ci.yml?style=flat&colorA=1c1917&colorB=b83b2a&label=CI" alt="CI" /></a>
  <a href="https://github.com/Blicae/hufu-AGY/releases"><img src="https://img.shields.io/github/v/release/Blicae/hufu-AGY?style=flat&colorA=1c1917&colorB=b83b2a&label=release" alt="Release" /></a>
  <a href="https://github.com/Blicae/hufu-AGY/stargazers"><img src="https://img.shields.io/github/stars/Blicae/hufu-AGY?style=flat&colorA=1c1917&colorB=b83b2a&label=stars" alt="Stars" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D24-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="Node.js >= 24" /></a>
  <a href="https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/package.json"><img src="https://img.shields.io/badge/runtime%20deps-0-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="Zero Runtime Dependencies" /></a>
  <a href="https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/LICENSE"><img src="https://img.shields.io/badge/license-MIT-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="License: MIT" /></a>
</p>

**English** · [简体中文](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/README.md)

[Key Designs](#six-key-designs) · [Install](#3-minute-install) · [Upgrade](#lossless-upgrades) · [First Ticket](#your-first-ticket-in-60-seconds) · [Doctor](#environment-self-check) · [Roadmap](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/docs/ROADMAP.md) · [Docs](#documentation--security)

<sub>Claude Code · Codex · Gemini CLI · Grok CLI · Native Headless CLIs · Local &amp; Remote Linux SSH</sub>

<br />

<img src="https://raw.githubusercontent.com/Blicae/hufu-AGY/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/docs/assets/workflow-en.svg" alt="hufu-AGY cross-family verified multi-agent orchestration workflow" width="100%" />

</div>

---

## Six Key Designs

### 01 · 100% TypeScript, one native 14-file plugin

The control plane and the workers are **100% TypeScript**, with **zero third-party runtime dependencies**. Local development, the panel, and `node:sqlite` need **Node.js >= 24**. A remote Linux host receives only the packed `dist/remote-worker.mjs`: **no Python and no npm install**, just **Node >= 20**. Hufu works through stdio MCP and three lifecycle hooks—no resident daemon, no listening port, no external database. Sources, local/SSH runners, the read-only panel, and three skills ship as **14 verifiable files**.

### 02 · Four-level model × five read-only tabs, without chat noise

**`State → Plan → Stream → Ticket`** persists goals, routes, and minimal units of work, with `Wave` scheduling dependencies and parallelism. The strictly read-only V16 gamified board has five tabs: **Overview, Plan, Feed, Scores, and Policy**:

- **Overview & V16 Free-Drag Sandbox**: pan and scroll-zoom freely across wave chassis with `Fit` / `Active Wave`, explicit `PLAN` zone framing, color-coded `Stream` pills, in-place card expansion with live-anchored SVG Bezier wires, and hover-triggered full transitive dependency highlighting that dims unrelated nodes. The side rail keeps focus crisp with the **Crystal Progress Matrix** (sky-blue local border / warm-amber remote border; click any cell to focus and expand its card), **In-Flight Monitor**, and **STAGE HUD** stream progress banners.
- **Plan / Feed / Scores / Policy**: collapsible wave blocks with `A-/100%/A+` zoomable plan preview; dated vertical timeline feed with left-rail timestamps, actor route chips, and card jump; scorecards with `Pass@1`, `Pass^3`, net interception, cost, and default-open 4-dimension bars; and native CLI tiered routing policy (**works 100% standalone without Orca**), Runbook growth stats, experience guardrails, and orchestration templates. None of the tabs exposes a mutating control.

`hooks.notify_mode: "milestone"` only surfaces milestones, breakers, and genuine decisions. Routine activity injects **zero bytes** into your main conversation.

**Parallel campaigns with cross-campaign convergence (0.2.16)**: several campaigns stay active at once, each owning its plan document. A ticket in campaign C may `depends_on` tickets in campaigns A and B: C stays locked upstream until both are fully merged, then unlocks automatically. Same-wave cross-campaign write-set collisions (including single-ticket submissions and cross-campaign empty write sets) are always rejected. The header adds a read-only update capsule (remote version and manual upgrade guidance only—never an automatic install or mutating control, mutually exclusive with the MCP drift banner) and a clickable read-only Autopilot trace popover; workspace sidebars auto-lock once bound (cross-repo switching stays in the global left-rail board); and the Policy tab expands read-only Runbook rules/hits/candidates alongside the read-only Hufu Counsel status.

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

`hufu-counsel` is **enabled by default** in initialized Hufu workspaces (set `display.counsel_active: false` in `~/.hufu/config.json` to opt out; uninitialized repositories stay silent) and layers onto other skills and personas. Counsel moves through three states. The board never executes them:

1. **Divergence** offers two or three concrete paths and the tradeoff.
2. **Battle Map launch sandbox** is the read-only 30-second launch wizard and plan preview. It copies a launch prompt. It does not write the repo or merge.
3. **Execution** leads with the conclusion and the next action. Process detail stays on the board.

A lightweight hook anchor after compaction, or during a long conversation, prevents mode fade.

Only genuine positive resonance or negative friction may append one private observation to `~/.hufu/counsel-prefs.jsonl`. The hook reads at most three recent valid observations within a 300-byte budget, but injects only a text-free signal that resonance or friction occurred; raw `scene` and `takeaway` text never enters the host model context. **No soliciting praise, no flattery, no self-credit.**

Display names are yours to choose through `display.terms`. The shipped defaults are Autopilot (`自动推进`), Report (`战报`), Capsules (`兵书残页`), Sparks (`灵感匣`, the local idea pool), Counsel (`虎符参谋`), and Runbook (`值守手册`), with built-in orchestration presets labeled `编排模板` (Orchestration Templates). Override any key in `display.terms` and both the control plane and dashboard stay in sync.

### 06 · Autopilot, declarative guardrails, and hot/cold storage

- **Autopilot**: `hooks.mjs autopilot` advances an agreed Plan under a 30-second atomic PID lease, covering implementation, clean-room verification, `review_group` serialized review, pre-authorized merges, conflict parking, and final verification. It is not a resident service.
- **Zero-shell declarative guardrails & native globs**: `allowed_files` supports native single-level and recursive globs with same-wave write-set collision checks; experience rules start as zero-sample `advisory` and may promote to digest-bound `enforce` only after verified outcome evidence.
- **Hot/cold storage & safe operations**: current-month hot `ledger/YYYY-MM.jsonl`, closed-month gzipped `ledger/YYYY-MM.jsonl.gz`, rebuildable monthly `ledger/rollup.json`, and `runs/` TTL cleanup bound disk growth; paired with safe repo-scoped `stop-all` and MCP version-drift warnings.
- **Monorepo shared dependencies & self-healing GC**: clean rooms and worktrees link ignored `node_modules` and `.venv` from the main checkout (symlinks on POSIX, junctions on Windows) and unlink them safely before `git worktree remove`. `ENOENT` and timeouts record as `verify_infra` orchestrator experience rather than penalizing models.
- **Zero-form Runbook & standalone tiered routing**: mature low-risk habits are added to `~/.hufu/runbook.json` only after explicit approval. Outcome-based `Pass@1`, `Pass^3`, Bayesian smoothing, and four-dimension scores drive deterministic native CLI tiered routing—external quota telemetry is strictly optional, so Hufu runs at full capability without Orca.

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

- [Local-only configuration](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/examples/user-config-local.example.json)
- [Local control + remote Linux SSH](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/examples/user-config-remote-ssh.example.json)
- [Full user configuration](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/examples/user-config.example.json) · [Repository configuration](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/examples/config.example.json)

## Lossless Upgrades

For **0.2.11–0.2.15 → 0.2.16**:

1. Record a baseline with `node <plugin_dir>/dist/hooks.mjs doctor --cwd <repo> --json`, then follow `hufu-setup` or run `npm run install:plugin` to sync all 14 files (the installer automatically removes the retired `dist/remote-worker.py`).
2. Keep `<git-common-dir>/hufu/`; SQLite `schema_version=5` migrates automatically. **Do not delete the database.**
3. External quota telemetry is strictly optional (native CLI tiered routing works without Orca). If you previously ran legacy quota scripts, switch to `telemetry.command: "builtin"`, move retired wrappers back to native CLIs, and audit every existing `review_args` entry for privileged options.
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

- [Architecture and Security Boundaries (0.2.16)](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/docs/ARCHITECTURE.md): pure TypeScript module map, 14-file inventory, four-layer configuration isolation, and worker trust boundaries
- [Guardrail Contract](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/docs/GUARDRAIL-CONTRACT.md) · [Runner and Telemetry Protocol](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/docs/RUNNER-PROTOCOL.md) · [0.2.17 Roadmap](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/docs/ROADMAP.md)
- [Hufu Counsel Skill](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/skills/hufu-counsel/SKILL.md) · [Setup / Upgrade Skill](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/skills/hufu-setup/SKILL.md) · [Advisor Rules](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/rules/AGENTS.md)
- [Changelog](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/CHANGELOG.md) · [Contributing Guide](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/CONTRIBUTING.en.md) · [贡献指南](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/CONTRIBUTING.md) · [Security Policy](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/SECURITY.md) · [MIT License](https://github.com/Blicae/hufu-AGY/blob/79b68e841d17ef2ad1aaa052c3d2ce80b6666078/LICENSE)

## Star History

<a href="https://www.star-history.com/#Blicae/hufu-AGY&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&legend=top-left" />
  </picture>
</a>
