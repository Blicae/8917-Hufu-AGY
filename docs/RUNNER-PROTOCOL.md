# Runner & Telemetry Protocol (`0.2.9`)

Hufu separates the **control plane** (`mcp-server.mjs` + SQLite + Git worktree gates) from **worker execution**.

- `dist/local-runner.mjs` runs headless CLIs on the operator machine. Supported desktops are Antigravity on macOS and Windows.
- `dist/ssh-runner.mjs` runs the same worker protocol on a remote Linux host over SSH (`shell: false`, `windowsHide: true`, no extra console window). Turn it on with `runner.command: "builtin"` plus `runner.ssh_hosts` in the trusted user config.
- Custom local CLI templates still belong in `~/.hufu/config.json`. An external `runner.command` remains available for other pools. Desktop scheduling is macOS and Windows. Remote Linux execution is `dist/ssh-runner.mjs`.

---

## 0. Configuration Trust & Layering Model

1. **Trusted User Layer (`~/.hufu/config.json` or `HUFU_USER_CONFIG`, plus `HUFU_CONFIG`)**:
   - Holds `profiles`, `workspace_bindings`, `trusted_workspaces`, executable commands (`runner.command`, `runner.args`, `runner.executors`, `runner.ssh_hosts`, `runner.families`, `runner.hosts`, `runner.local_fallback`, `telemetry.command`, `telemetry.args`, `tracker.cli`), `runner.worktrees_root`, `runner.admission`, and operator overrides. `ssh_hosts.<alias>.env`, `worktrees_root`, and `admission` are trusted-user fields. An untrusted repo copy cannot set them.
2. **Repo Layer (`<worktreeRoot>/.hufu/config.json`, untrusted by default)**:
   - Deep-merged for declarative preferences that do not retarget execution: `workflow.review_mode`, `budgets`, `hooks`, and executor ID ordering.
   - **Stripped** unless the repo root is listed in `trusted_workspaces`: executable paths, `runner.ssh_hosts`, `workflow.extra_instructions`, `workflow.auto_merge`, `gc.auto_delete`, the whole `tracker` object, and `gc.allowed_ignored_dirs`.
   - An untracked `.hufu/config.local.json` may grant local `auto_merge` / `gc.auto_delete` for that checkout. Tracker targeting for an untrusted repo belongs in the trusted user layer.

### Ignored-directory inheritance (`gc`)

Omit `gc.allowed_ignored_dirs` to inherit the plugin's current built-in allowlist. Copying that list into a config freezes an old snapshot and blocks later default additions.

- `gc.extra_allowed_ignored_dirs`: directory names appended to the effective allowlist.
- `gc.exclude_ignored_dirs`: directory names removed from the effective allowlist.
- `gc.allowed_ignored_dirs`: full replacement of the built-in list. Trusted layers only. Untrusted repo copies of this key are stripped, so a clone cannot shrink the cleanup allowlist.
- `hooks.handoff.max_bytes`: omit it unless you intend to pin a custom cap. The plugin default applies when the key is absent.

---

## 1. Built-in Runner (`runner.command = "builtin"`)

When `runner.command` is omitted or set to `"builtin"` and the dispatch host is `local` (or `host === "local"` with `runner.local_fallback: true`), Hufu executes `dist/local-runner.mjs` via Node 24 (`shell: false`). On Windows, npm `.cmd`/`.bat` wrappers pointing to a `.js`/`.mjs`/`.cjs` entry (and `.exe` binaries) are resolved directly to `node <entry.js>` / `<binary>.exe` without invoking `cmd.exe`.

When `runner.target_host` names a key of `runner.ssh_hosts`, the control plane executes `dist/ssh-runner.mjs` instead. `runner.ssh_hosts` is trusted-user configuration only; an untrusted repo cannot inject it. The runner opens `ssh` with `BatchMode=yes`, `StrictHostKeyChecking=yes`, `shell: false`, and `windowsHide: true`, then sends a short JSON bootstrap on stdin. The remote side is the stateless `remote-worker.mjs` bundle (Node >= 20), pushed as script text on the same stdin and executed through a short `node --input-type=module -e` bootstrap. No separate runner package is installed.

`runner.ssh_hosts.<alias>` accepts `ssh_host`, `ssh_args`, `repo_dir`, `worktrees_root`, `runs_dir`, `executors`, `thinking`, `timeout_ms`, `env`, `admission`, and `env_passthrough`. Supported operations are `start`, `status`, `cancel`, `inspect`, `merge-base`, `is-ancestor`, `merge-local`, `gc`, `host-probe`, `resolve-ref`, and `ensure-worktree`.

For `start`, the controller reads the local prompt file and sends it inline as `prompt_text`. Follow-up context (pending input, review feedback, dirty-tree status) is available as `context_path` on the controller. SSH `start` also carries the same payload inline as `context_text`, because the remote host cannot read the controller filesystem. The SSH worker uses `context_text` when it is present, and reads `context_path` otherwise.

`runner.worktrees_root` and `runner.admission` apply to the local host. A key on `ssh_hosts.<alias>` overrides the runner-level value for that remote host. Omit `admission` entirely to keep the built-in Paced Burst defaults below.

### Host environment (`ssh_hosts.<alias>.env`)

`ssh -o BatchMode=yes` runs a non-login, non-interactive shell. It does not source `~/.bashrc` or `~/.profile`. Put shared remote variables on the host once, not on every executor:

```json
"env": {
  "PATH": "/home/user/.local/bin:/usr/local/bin:/usr/bin:/bin",
  "PI_CODING_AGENT_DIR": "/home/user/.pi/agent",
  "CODEX_HOME": "/home/user/.codex"
}
```

On `start`, the worker environment is built in this order. Later entries override the same key:

1. The remote process environment (the non-login shell).
2. `host_cfg.env`, copied from `ssh_hosts.<alias>.env`.
3. `spec.env`, the executor's own `env`.

`spec.env` wins over `host_cfg.env`. Neither map is written to `state.json`. Both are applied only in the worker process and stripped before the CLI is spawned. `env_passthrough` stays a list of names, not a value map. Push tokens, `ASKPASS`, and `SSH_AUTH_SOCK` are dropped from both maps. `GIT_TERMINAL_PROMPT=0`, `GIT_SSH_COMMAND=false`, `HUFU_WORKER=1`, and `HUFU_DISABLE_HOOKS=1` are forced after the merge.

`dist/local-runner.mjs` has no `host_cfg.env`. It already keeps `spec.env` out of `state.json`. The same override rule applies when a local executor sets `env`.

### `host-probe`, `resolve-ref`, `ensure-worktree`

These three ops are builtin `dist/ssh-runner.mjs` operations. They do not write `runs_dir/<id>/state.json`. When an external custom `runner.command` is configured for remote hosts, it receives these ops if used: `host-probe` is optional (missing/failing `host-probe` degrades to `probe_unavailable`), while `resolve-ref` and `ensure-worktree` are required if slim submissions omit `base_sha` or `worktree`. On `host === "local"` the control plane produces the same results with local git, without SSH.

`host-probe` is read-only. The control plane calls it (`host_probe`) before admitting new starts to collect host memory, CPU core count, load average, and disk space metrics (use `hufu-setup` for interactive `PATH` / CLI auth smoke checks). Request:

```json
{ "host": "gpu-box" }
```

The stdout is the admission health snapshot in the next section.

`resolve-ref` is read-only. It resolves a branch, `refs/heads/...`, or a 40-character SHA inside `repo_dir` (never a caller-supplied path outside that repo).

```json
{ "host": "gpu-box", "worktree": "/home/user/workspace/repo", "ref": "main" }
```

```json
{ "sha": "<40-hex or null>" }
```

`ensure-worktree` creates or reuses one linked worktree at the required `worktree` path under `worktrees_root` (derived by the control plane from `worktrees_root` / `runs_dir`). An existing registered worktree already on `branch` is returned with `created: false, branch_created: false` and is not reset. A branch checked out elsewhere or pointing at a different commit is refused. The main worktree is refused.

```json
{
  "host": "gpu-box",
  "worktree": "/home/user/workspace/worktrees/feat-node-build",
  "branch": "feat/node-build",
  "base_sha": "<40-hex>"
}
```

```json
{
  "ok": true,
  "worktree": "/home/user/workspace/worktrees/feat-node-build",
  "created": true,
  "branch_created": true
}
```

### Admission health snapshot

`host-probe` prints this raw host health snapshot (enriched on control plane into `HostHealthSnapshot` for UI and `evaluateAdmission`).

```json
{
  "host": "gpu-box",
  "sampled_at": "2026-11-30T00:00:00Z",
  "mem_total_gib": 64,
  "mem_avail_gib": 40.5,
  "mem_used_pct": 36.7,
  "cpu_cores": 8,
  "load1": 0.4,
  "load_ratio": 0.05,
  "disk_avail_gib": 40.0,
  "disk_used_pct": 40.0
}
```

| `zone` | Meaning |
|---|---|
| `green` | Healthy: starts up to `min(burst_step, headroom, max_concurrency - in_flight)` new dispatches per burst, then paces with `pace_interval_ms`. |
| `yellow` | Warm (`recent429 >= 1`, `mem_avail < mem_reserve + est * 2`, `load_ratio >= 1.3`, or `disk_used_pct >= 85`): drips at most `1` dispatch when `in_flight === 0`. |
| `red` | Overloaded (`mem_avail < mem_reserve`, `disk_avail < 15` or `disk_used_pct >= 90`, `load_ratio >= 2.0`, `recent429 >= 3`, or `in_flight >= max_concurrency`): holds new starts (`allowCount: 0`) without failing the ticket. |

Built-in defaults when `admission` or any of its keys is omitted:

| Key | Default |
|---|---|
| `enabled` | `true` |
| `mem_reserve_gib` | `max(8, round(mem_total_gib * 0.15))` |
| `est_mem_per_ticket_gib` | `3.5` |
| `est_mem_per_review_gib` | `1.5` |
| `burst_step` | `clamp(floor(cpu_cores / 2), 2, 8)` |
| `pace_interval_ms` | `6000` (clamped `1000..60000`) |
| `max_concurrency` | `null` (unlimited beyond memory headroom) |

Quota telemetry stays a separate pool gate. Admission does not replace it.

### Slim submit

`hufu_submit_ticket` requires only `title`. `host` defaults to `runner.target_host`. When `branch` is omitted, the control plane generates `hufu/<slug>`. When `base_sha` is omitted, it resolves `target_branch` (or `HEAD`) via `resolve-ref`. When `worktree` is omitted, it creates an isolated worktree via `ensure-worktree`. Callers that already have them may still pass them.

`hufu_submit_wave` validates the whole wave + existing DAG for dependency cycles atomically, resolves a shared `base_sha`, creates isolated worktrees, optionally binds session `coding_pin` / `review_pin`, and starts ready tickets using Paced Burst admission.

```json
{
  "wave": 2,
  "host": "gpu-box",
  "tickets": [
    { "id": "T-a", "title": "Build the node worker", "branch": "feat/node-build", "prompt": "..." },
    { "id": "T-b", "title": "Review the worker tests", "branch": "feat/node-build-tests", "depends_on": ["T-a"] }
  ]
}
```

`hufu_append_input` with `retry: true` is the reopen path for `state: "failed"`. It resets failure counters, optionally appends `text`, bumps `revision`, and returns the ticket to `queued` so admission can start it again. Without `retry: true`, `text` is required and `failed` tickets stay failed.

### Built-in Executor Presets (Exact ID Match Only)

Hufu isolates every ticket in its own worktree, strips VCS push credentials, and guards reviews against worktree edits (`review_void`). Built-in presets therefore use non-interactive execution flags across OS sandboxes:

| Exact executor ID | Binary | Coding args | Review args & diff mode | Normalized family |
|---|---|---|---|---|
| `claude` | `claude` | `-p --output-format text --dangerously-skip-permissions` | `-p --output-format text --permission-mode plan` | `claude` |
| `codex` | `codex` | `exec --dangerously-bypass-approvals-and-sandbox --ephemeral -` | `exec --sandbox read-only --ephemeral -` (`review_diff_mode: "inline"`) | `openai` |
| `gemini` | `gemini` | `--yolo` | *(stdin)* (`review_diff_mode: "inline"`) | `gemini` |
| `grok` | `grok` | `--prompt-file {prompt_file} --cwd {worktree} --no-memory --no-subagents --disable-web-search --always-approve` | `... --tools Read,Grep,Glob --disallowed-tools Write --always-approve` (`prompt_mode: "file"`) | `grok` |
| `pi` | `pi` | `-p --no-session --no-mcp --no-skills --no-approve @{prompt_file}` | `... --tools read,grep,find,ls @{prompt_file}` (`prompt_mode: "file"`) | `pi` |

Custom aliases, model variants, or explicit overrides (e.g., on hosts where `codex --sandbox read-only` hits Windows ACL Error 5 or container `bwrap` restrictions, configure `review_args: ["exec", "--dangerously-bypass-approvals-and-sandbox", "--ephemeral", "-"]` with `review_diff_mode: "inline"`) can be registered under `runner.executors` in `~/.hufu/config.json`. Both `dist/local-runner.mjs` and `dist/ssh-runner.mjs` redact secrets before building `review_diff_mode: "inline"` prompts.

### Custom Executor Templates (`runner.executors` & `runner.families`)

```json
{
  "runner": {
    "command": "builtin",
    "hosts": ["local"],
    "coding_executors": ["my-coder", "claude"],
    "review_executors": ["codex", "my-reviewer"],
    "executors": {
      "my-coder": {
        "command": "aider",
        "args": ["--yes", "--message-file", "{prompt_file}"],
        "prompt_mode": "file",
        "family": "deepseek",
        "roles": ["impl"],
        "tags": ["backend"],
        "telemetry_pool": "deepseek-main"
      },
      "my-reviewer": {
        "command": "gemini",
        "args": ["--model", "gemini-2.5-pro"],
        "prompt_mode": "stdin",
        "family": "gemini",
        "roles": ["review"]
      }
    }
  }
}
```

Supported placeholders in `args` / `review_args`: `{prompt_file}`, `{worktree}`, `{branch}`, `{role}`, `{ticket_id}`, `{dispatch_id}`, `{model}`, `{thinking}`.  
`{thinking}` resolves from the dispatch request, then the executor spec, then the SSH host `thinking`. `dist/local-runner.mjs` substitutes the placeholder only when that value is non-empty. `dist/ssh-runner.mjs` always substitutes it, using an empty string when no value is set.  
When `model` is set without `{model}` or `--model`/`-m`, the runner inserts `--model <model>` before trailing `--` or `-`.  
Supported `prompt_mode` values: `"stdin"` (default, avoids Windows 8,191-char CLI limits) or `"file"` (uses `{prompt_file}` or appends `prompt_path`).

Reviewers using `local-runner.mjs` **must** emit the verdict on the **final non-empty line** of stdout (`PASS` | `FAIL` | `ASK`):

```text
VERDICT: PASS
```

Any trailing non-empty line or unparseable output safely fail-closes to `ask`.

---

## 2. External Runner CLI Contract

Any external executable/script configured via `runner.command` + `runner.args` must implement:

```bash
<runner> start  --request <request.json>
<runner> status --request <request.json>
<runner> cancel --request <request.json>
# Required for non-local hosts (host !== "local"):
<runner> inspect     --request <request.json>
<runner> merge-base  --request <request.json>
<runner> is-ancestor --request <request.json>
<runner> merge-local --request <request.json>
<runner> gc          --request <request.json>
```

`host-probe` is optional for an external `runner.command` (missing/failing `host-probe` degrades to `probe_unavailable`); `resolve-ref` and `ensure-worktree` are required only when slim submissions on non-local hosts omit `base_sha` or `worktree` (otherwise `dist/ssh-runner.mjs` provides all three builtin ops).

For `gc --request`, the control plane passes `{ "host", "worktree", "branch", "target_branch", "expected_sha"?, "force_dirty"?, "keep_branch"?, "allowed_ignored_dirs" }`. When `"keep_branch": true` (used by pre-submit rollback on pre-existing branches), `dist/ssh-runner.mjs` removes only the worktree directory and **must not** delete `refs/heads/<branch>`. External custom `runner.command` instances are not sent `"keep_branch": true` rollback requests because legacy external `gc` implementations may delete the branch unconditionally.

### `DispatchRequest` (input `--request` JSON for `start`)

```json
{
  "schema_version": 1,
  "ticket_id": "T-1",
  "dispatch_id": "T-1:impl:claude:1:...",
  "revision": 1,
  "host": "local",
  "worktree": "/abs/path/to/wt",
  "branch": "feat/example",
  "prompt_path": "/abs/path/to/prompt.md",
  "receipt_path": "/abs/path/to/receipt.json",
  "context_path": "/abs/path/to/context.json",
  "context_text": "{\"pending_inputs\":[],\"review_feedback\":[],\"dirty_status\":\"\"}",
  "thinking": "high",
  "executor": "claude",
  "role": "impl",
  "author_family": "claude"
}
```

`context_text` is the inline copy of that context for `dist/ssh-runner.mjs`. Local dispatches carry `context_path`. `thinking` is optional and feeds the `{thinking}` placeholder.

### `DispatchObservation` (stdout JSON & `receipt_path` JSON)

- **Started**: `{"schema_version":1,"dispatch_id":"...","remote":"alive","kind":"started"}`
- **Coding done**: `{"schema_version":1,"dispatch_id":"...","remote":"dead","kind":"done","exit_code":0,"head_sha":"<40-hex>","summary":"...","model_version":"...","thinking":"high"}`
- **Review done**:
  ```json
  {
    "schema_version": 1,
    "dispatch_id": "...",
    "remote": "dead",
    "kind": "done",
    "exit_code": 0,
    "review": {
      "family": "openai",
      "head_sha": "<40-char hex>",
      "verdict": "pass",
      "summary_path": "/abs/path/to/review-summary.md"
    },
    "model_version": "gpt-...",
    "thinking": "high"
  }
  ```
- **Error / Quota**: `kind: "error"`, optional `error_code` (`"QUOTA_FREEZE" | "SPAWN_FAIL" | "UNSUPPORTED" | "CANCEL_UNKNOWN" | "INFRA_TIMEOUT" | "INFRA_SLOTS_FULL" | "INFRA_MAX_TURNS"`), optional `retry_after_sec`.

---

## 3. Quota Telemetry Contract (`telemetry.command`)

Optional `telemetry` block in `~/.hufu/config.json` (never auto-discovered from plugins) powers both the Policy tab and telemetry-aware routing (`routing.strategy: "telemetry_aware"`):

```json
{
  "telemetry": {
    "command": "python3",
    "args": ["/path/to/quota_probe.py"],
    "ttl_ms": 60000,
    "mode": "gate"
  },
  "routing": {
    "strategy": "telemetry_aware",
    "soft_cap_pct": 80,
    "urgent_weight_exp": 1.25,
    "on_all_capped": "freeze",
    "stale_policy": "ignore"
  }
}
```

- `telemetry.mode`: `"off"` | `"display"` | `"gate"` (defaults to `"gate"` when `command` is configured).
- `routing.stale_policy`: `"ignore"` (soft gate: probe failure/timeout/stale ignores gate and falls back cleanly) or `"strict"` (treats pools with stale telemetry as unavailable).

Expected stdout JSON:

```json
{
  "snapshot_meta": { "source": "custom", "stale": false },
  "checked_at": "2026-11-29T00:00:00Z",
  "pools": {
    "claude": {
      "pool": "claude",
      "decision": "ADMIT",
      "used_pct": 24.5,
      "cap_pct": 80.0,
      "hours_to_reset": 12.0,
      "soft_warn": false,
      "burn_pressure": 3.2,
      "reason": "healthy"
    }
  }
}
```
