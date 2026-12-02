---
name: hufu-setup
description: Guide users through scanning local headless agent CLIs, probing optional SSH compute hosts/telemetry probes, generating safe two-layer Hufu configs (~/.hufu/config.json trusted user profile + clean repo .hufu/config.json), and running a quick self-check. Use when initializing Hufu in a new machine or repository.
---

# `hufu-setup` · 先扫、先探、再配、自检四步初始化向导

当用户在全新机器或仓库要求初始化、配置、接管算力机或排查虎符环境时，严格按以下四步交互执行（全面兼容**场景 A：纯本机**与**场景 B：自有远端 Linux SSH 算力机**）：

1. **先扫（只读勘测，不改任何文件）**：
   - 检查本机已安装且可执行的无头智能体 CLI（`claude`、`codex`、`gemini`、`grok`、`pi` 已内置 Orca 对齐的非交互编码与只读审查预设，**无需重复写进 `executors`**；仅在需要固定模型、思考档位或新增第三方 CLI 时才写 `executors`）；
   - 读取用户本机 `~/.ssh/config`（仅列主机别名，不碰私钥）及是否已有 `~/.hufu/config.json`；
   - 检测当前仓库类型（Git 仓库 / Linked Worktree / 非 Git 目录）、`origin` 远端归属（GitHub / GitLab / 本地）以及是否已有 `.hufu/`。

2. **先探（确认后轻探，分流 A/B 场景）**：
   - 询问或识别用户属于哪类使用场景（模板见 `examples/user-config-local.example.json` 与 `examples/user-config-remote-ssh.example.json`）：
     - **场景 A（纯本机开发）**：`runner.command = "builtin"`、`target_host = "local"`、`hosts = ["local"]`，直接调用本机无头 CLI。必填项只有 `runner.worktrees_root`（可写绝对路径，且与主仓库不在同一包含父子覆盖关系的冲突目录下），以及至少 2 个不同家族且已完成登录的 CLI（放入 `coding_executors` / `review_executors`）。
     - **场景 B（本机控盘 + 自有远端 Linux SSH 算力机）**：`runner.command = "builtin"`、`target_host = "<host-alias>"` + 配置 `runner.ssh_hosts.<host-alias>`（`ssh_host`、`repo_dir`、`worktrees_root`、`runs_dir`、`env`），由内置零依赖 `ssh-runner` 直连远端执行，无需在远端另装任何插件；可开启 `local_fallback: true` 允许本机兜底。
   - 若选用场景 B，经用户确认后执行 **1 条只读非登录 SSH 冒烟探测**（`ssh -o BatchMode=yes` 走**非登录、非交互 shell**，不加载 `~/.bashrc` / `~/.profile`，严禁改用 `bash -lc` 掩盖环境缺失）：
     ```bash
     ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 <ssh_host> 'echo "PATH=$PATH"; command -v node pnpm uv git python3 claude codex gemini; node -v; python3 --version; ls -ld "<repo_dir>" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${CODEX_HOME:-$HOME/.codex}" 2>&1'
     ```
   - 核对要点：① 远端需 `node >= 24`、`git`、`python3` 与目标 CLI；② 若交互终端里有而 `BatchMode=yes` 下找不到，把对应目录写进宿主级 `runner.ssh_hosts.<host>.env.PATH`（与 `PI_CODING_AGENT_DIR`、`CODEX_HOME` 一起放，不要按执行器复制）；③ `repo_dir` 必须是远端已存在的真实 Git 仓库，且配置好 `~/.ssh/known_hosts`（`StrictHostKeyChecking=yes` 要求主机指纹已信任）。
   - 若用户还需接入自定义额度探针（`telemetry.command`），验证其标准输出符合 `docs/RUNNER-PROTOCOL.md` JSON 契约；
   - 若用户希望过审后全自动创建并合入 MR，先核验目标执行主机对该仓库源分支的 `git push` 权限，再核验控制端对应实例的登录态（GitHub 用 `gh auth status`，GitLab 用 `glab auth status`）。权限齐备且用户选择启用后，配置 `workflow.auto_publish_mr` 和 `workflow.auto_merge`。权限未配齐时，保留手工推送、创建 MR 后调用 `hufu_bind_mr` 的流程。
   - `admission` 省略即使用内置安全默认（`host_probe` + Paced Burst）；严禁把私有主机名、凭据、私钥或个人路径写入开源项目仓的 `.hufu/config.json`。

3. **再配（安全双层落盘，先展示 diff 再写入）**：
   - **受信任用户层**（`~/.hufu/config.json`）：存放 `profiles`、`workspace_bindings`、`trusted_workspaces`、`runner.command`、`runner.ssh_hosts`、`runner.executors`、`telemetry.command` 与默认 `hosts`；若需覆写自定义 `executors`（例如固定模型或接入国产模型），推荐沿用一致的无审批 + 流式参数以打通实时观测与 `token-ledger`：
     - `codex`：在 `args` 与 `review_args` 中包含 `--dangerously-bypass-approvals-and-sandbox --json --ephemeral -`；
     - `grok`：包含 `--always-approve --output-format streaming-json`（审查侧加 `--tools Read,Grep,Glob --disallowed-tools Write`）；
     - 国产模型经 `pi` 调度（MiniMax / GLM / Kimi 等）：包含 `-p --no-session --no-mcp --no-skills --no-approve`（审查侧加 `--tools read,grep,find,ls`）。
   - **仓库声明层**（`<repo>/.hufu/config.json`）存放可入库共享的 `workflow.review_mode`、`budgets`（`max_review_fails` 上限为 2）与 `hooks`。本机个人授权（`workflow.auto_publish_mr`、`workflow.auto_merge`、`gc.auto_delete`）可写入未跟踪且被 Git 忽略的 `.hufu/config.local.json`。
   - **默认值继承**：写入用户层或仓库层时，省略 `admission`、`gc.allowed_ignored_dirs` 与 `hooks.handoff.max_bytes` 即跟随插件当前校准默认值；只需追加忽略目录时写 `gc.extra_allowed_ignored_dirs`。

4. **收尾自检（一轮通检）**：
   - 运行 `npm run --silent doctor -- --cwd "<repo>" --offline --json` 验证 Node.js 24、Git、配置分层、本机/SSH 执行器可达性、Windows `.cmd` 启动合规性与已安装插件一致性（`13/13`）；
   - 开启自动 MR 后，去掉 `--offline` 再运行 doctor，确认 `tracker_auth` 通过。执行主机的推送权限按第 2 步单独核验。
   - 调用 `hufu_board_summary({ cwd: "<repo>", compact: true })` 验证以下 4 项：
     1. `config_meta.sources` 包含预期的 `~/.hufu/config.json` 与仓内 `.hufu/config.json`，无非预期 `warnings` 或剥离告警；
     2. `executors.coding` 与 `executors.review` 至少存在跨家族组合；
     3. `host_health.zone` 在场景 A/B 目标主机上正常可探测（非长期 `probe_unavailable` 或配置错主机名）；
     4. `tracker_kind` 与目标分支（如 `main`）符合当前仓库预期。

审查达到上限出现 `review_cap` 卡片时，可选 `retry_impl` 让实现方按复核反馈返工。只需重新审查时选 `retry_review`。
