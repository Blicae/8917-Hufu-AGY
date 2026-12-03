---
name: hufu-setup
description: Guide users through installing Hufu, scanning native headless CLIs, probing optional SSH compute hosts, generating safe two-layer configs, upgrading without data loss, and running a first-ticket self-check. Use when initializing or upgrading Hufu.
---

# `hufu-setup` · 新装与无损升级统一指南

适用于**全新安装**与**0.2.11–0.2.13 → 0.2.14+ 存量升级**，兼容纯本机和本机控盘 + 远端 Linux SSH 两种拓扑。全程不写凭据，不读取私钥正文，不把个人执行器、主机或额度配置写进项目 Git。

## 一、全新安装：先扫、先探、再配、自检

### 1. 先扫（只读，不改文件）

- 检查本机已安装、已登录且支持无头模式的原生 CLI。`claude`、`codex`、`gemini`、`grok` 已有内置编码与审查预设，通常无需重写 `executors`；`zcode`、`mcode`、`kimi` 等其他原生 CLI 只有在确认其官方无头参数后才新增配置。
- 仅列出 `~/.ssh/config` 中的主机别名，不读取私钥；检查是否已有 `~/.hufu/config.json`。
- 识别 Git 仓库 / Linked Worktree / 非 Git 目录、`origin` 类型与现有 `.hufu/`。
- 安装或更新插件时使用源码 `npm ci && npm run install:plugin`，或解压对应 Release 预构建包；完整交付清单为 14 个文件。

### 2. 先探（用户确认后再执行）

**场景 A：纯本机**

- 使用 `runner.command: "builtin"`、`target_host: "local"`、`hosts: ["local"]`。
- 配置不与主仓库形成父子覆盖冲突的 `runner.worktrees_root`。
- 至少准备两个不同家族且已登录的 CLI，分别进入 `coding_executors` 与 `review_executors`。

**场景 B：自有远端 Linux SSH 算力机**

- 使用专用子账号，设置 `target_host` 与 `runner.ssh_hosts.<host>` 的 `ssh_host`、`repo_dir`、`worktrees_root`、`runs_dir` 和必要的 `env`；远端无需另装虎符插件。
- 先跑一条只读、非登录 shell 冒烟，不用登录 shell 掩盖环境缺失：

```bash
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 <ssh_host> 'echo "PATH=$PATH"; command -v node git python3 claude codex gemini grok; node -v; python3 --version; ls -ld "<repo_dir>" "${CODEX_HOME:-$HOME/.codex}" 2>&1'
```

- 核对远端 `node >= 24`、`git`、`python3`、目标 CLI 与已信任的 `known_hosts`。非登录 shell 找不到 CLI 时，把目录写进宿主级 `runner.ssh_hosts.<host>.env.PATH`，不要逐执行器复制。
- 对每个入选 CLI，再以该子账号执行一次其官方最小无头登录态冒烟：确认命令退出为 0、出现正常助手响应且没有登录提示。只用无敏感内容的最小提示，不打印环境变量或凭据；失败时先修登录态，不派真实工单。
- 若启用自动发布 / 合入，核验执行主机的 `git push` 权限和控制端 `gh auth status` / `glab auth status`；缺权限时保留手工推送与 `hufu_bind_mr`。

### 3. 再配（先展示 diff，再落盘）

首次初始化只轻问一句：**是否沿用默认显示词表（夜巡 / 战报 / 兵书残页 / 灵感匣 / 虎符参谋 / 值守手册），或改成自己顺手的称呼？** 选择结果写入 `~/.hufu/config.json` 的 `display.terms`；沿用默认则无需额外填写。

- **受信任用户层 `~/.hufu/config.json`**：保存 `profiles`、`workspace_bindings`、`trusted_workspaces`、`runner.executors`、`runner.ssh_hosts`、梯队、`telemetry` 和主机列表。参考 `examples/user-config-local.example.json`、`examples/user-config-remote-ssh.example.json` 与 `examples/user-config.example.json`。
- **仓库声明层 `<repo>/.hufu/config.json`**：只放可共享的 `workflow.review_mode`、`budgets`、`hooks` 等声明。个人授权放未跟踪的 `.hufu/config.local.json`；不要把仓内误写的执行器、SSH、遥测命令或授权字段留在项目 Git。
- **三梯队**：编码用 `coding_tiers.tier1` 主力注水、`tier2` 溢位补位、`escalation` 压轴救场；审查按当前实现配置 `review_tiers.tier1 / tier2`。梯队成员必须同时出现在对应执行器池中。
- **内置额度遥测**：优先 `telemetry.command: "builtin"`。本机自动尝试 Orca；远端主机可按需配置通用 `runner.ssh_hosts.<host>.orca_command`（默认 `orca`）或 `quota_snapshot_path`（预脱敏快照的绝对路径）。只有自定义探针才需符合 `docs/RUNNER-PROTOCOL.md` 的 JSON 契约。
- 省略 `admission`、`gc.allowed_ignored_dirs` 与 `hooks.handoff.max_bytes` 即继承安全默认；追加忽略目录使用 `gc.extra_allowed_ignored_dirs`。
- `hooks.notify_mode: "milestone"` 让平时保持 0 字节静默，仅注入里程碑与真裁决，过程留在看板。
- **参谋与显示偏好**：`display.counsel_active` 显式控制虎符参谋；`display.terms` 用 `autopilot / report / capsules / sparks / counsel / runbook` 六个键覆盖默认称呼。`workflow.escalation_rounds` 默认 `1`，可配 `0/1/2`，由 `loadConfig` 归一化并约束异族专家急诊 / 会审仲裁的追加轮次；实际派发仍须满足值守手册、可信授权与既有门禁。
- **零填表值守手册**：无需初始化表单；战报复盘时，只有用户对成熟、非高危习惯明确点头，才把它增量沉淀到本机私有的 `~/.hufu/runbook.json`。
- **灵感匣双层模板**：上层结构化提炼问题、价值、候选路径与唤醒条件；下层固定为 `## 原始原话附录`，一字未改保留用户口语原话与时间戳，防止多次提炼造成二次信息衰减。
- **可选 L1 授权纯单向导出**：导出到用户自有第二大脑 / 个人知识库的配置只能放 `~/.hufu/config.json`，绝不放进 L2 仓库配置；默认关闭，项目私密内容默认 `local_only`。只有用户明确授权后才可纯单向追加，或委托宿主本地 Skill；不做双向同步、不覆盖存量、不绑死目标格式。

#### 审查参数必须与编码参数分离

- `args` 用于编码；`review_args` 用于只读审查。不得把编码侧的全权限自动化参数复制到审查侧。
- Codex 在 macOS / Linux 的只读审查参数为 `['exec', '--sandbox', 'read-only', '--ephemeral', '-']`；Windows 内置预设为 `['exec', '--ephemeral', '-']`，省略该平台不兼容的沙箱参数，**不宣称与 POSIX 具有等价 OS 沙箱**，仍由内联脱敏 diff、异家族审查和进审门禁约束。Windows 上需要物理只读隔离时，必须改用经过验证的隔离执行环境承载审查，不能把内联 diff 或提示词约束当作文件系统写保护。
- Claude 审查使用 `--permission-mode plan`；Grok 审查只开放 `Read,Grep,Glob` 并禁止 `Write,Edit,Bash`。
- 接入其他原生 CLI 时，先查其官方 `--help`：编码侧配置官方无头参数与 `{prompt_file}` / stdin；审查侧单独配置官方只读模式，只保留读取、搜索和内联 diff 所需能力。不要用退役包装器转调，也不要为省事关闭审查隔离。

### 4. 自检与永久四层模型

运行：

```bash
node <plugin_dir>/dist/hooks.mjs doctor --cwd <repo> --offline --json
```

需要联机核验 Tracker 时去掉 `--offline`。确认 Node 24、Git、配置分层、执行器可达性、Windows 启动合规性与插件 `14/14` 一致性均通过，再用 `hufu_board_summary({ cwd: "<repo>", compact: true })` 核对配置来源、跨家族执行器、主机健康与 Tracker。

虎符永久采用 **`State → Plan → Stream → Ticket`** 四级领域模型，横向以 **`Wave`** 表示执行节拍：State 是当前事实快照，Plan 是定案目标，Stream 是计划路线，Ticket 是最小执行单元，Wave 只组织先后与并行关系。可执行 Plan 持久化在 `<git-common-dir>/hufu/hufu.sqlite`，不是聊天附件。

## 二、老版本平滑升级（0.2.11–0.2.13 → 0.2.14+）

1. **更新 14 个交付文件**：源码执行 `git pull && npm ci && npm run install:plugin`；预构建包则校验 SHA256 后覆盖安装。先运行 `node <plugin_dir>/dist/hooks.mjs doctor --cwd <repo> --json` 留下升级前基线。
2. **保留数据**：SQLite `schema_version=5` 会无损自动迁移，无需删库、重建 Plan 或清空 `runs/`；不要删除 `<git-common-dir>/hufu/`。
3. **切换内置遥测**：把旧外部额度脚本的 `telemetry.command / args` 替换为 `command: "builtin"`、`args: []`，按需补齐通用 `orca_command` 或 `quota_snapshot_path`；自定义脚本不再是默认链路。
4. **替换退役包装器**：把旧转调执行器迁到对应原生 CLI 的官方无头配置，分别核实 `args` 与只读 `review_args`；不要沿用包装器名称充当执行器预设。
5. **清理所有存量审查权限**：逐项检查用户层、仓库声明层和本机授权层中每个执行器的 `review_args`，包括从未使用包装器的原生 Codex 等内置预设，不得只检查刚替换的执行器。删除任何绕过审批或沙箱、开放工作区写入、自动执行命令或继承编码侧全权限的参数；macOS / Linux 的 Codex 审查重置为 `['exec', '--sandbox', 'read-only', '--ephemeral', '-']`，其他 CLI 按其官方只读模式重配。Windows 的 Codex 内置参数 `['exec', '--ephemeral', '-']` 不提供等价 OS 沙箱；需要物理只读隔离时，选用经过验证的隔离执行环境承载审查，确认审查进程不能写入源码工作树后再恢复派票。
6. **迁回私有执行配置**：将仓内 `.hufu/config.json` 误写的 `runner.command / executors / ssh_hosts / telemetry.command` 等迁回 `~/.hufu/config.json`；仓内只留声明式配置，本机自动合入授权留在被忽略的 `config.local.json`。
7. **重载生效**：在 Antigravity `Customizations → Installed` 中关闭再开启 `hufu-agy` 以重启 MCP Server，重开 Hufu 面板，并重载当前窗口；不要沿用旧进程判断新版本能力。
8. **升级后复检**：运行 `node <plugin_dir>/dist/hooks.mjs doctor --cwd <repo> --offline --json`，再用紧凑看板摘要确认计划、票据、评分与历史战报仍在。异常按输出修复，不以删库作为迁移手段。

## 三、装完后 60 秒跑通第一张真实工单

1. 对主会话说：「用虎符建立一个 `local_only` 计划，把 <一个明确小任务> 落成一张工单；写集只含 <文件>，验证命令为 <命令>。」GitHub / GitLab 首次立项时先明确选择远端绑定或 `local_only`。
2. 需要模板时选择黄金插槽：常规特性双审、安全重构、并行补测或三路分诊；单票保持小写集、明确 `allowed_files` 与 `verify_commands`。
3. 用 `hufu_submit_ticket` 或 `hufu_submit_wave` 入队，确认返回的 Plan / Stream / Ticket 与 Wave 已落盘；整盘多票优先一次声明 `depends_on`。
4. 后台运行 `node <plugin_dir>/dist/hooks.mjs watch --cwd <repo>`，看板只读观察过程；主会话只接收里程碑、失败熔断和待拍板裁决。
5. 工单完成后核对真实提交、异家族审查与验证结果；手工合入或整合作业分支收尾后，用 `hufu_reconcile` / `hufu_close_ticket` 清账。

审查达到两轮上限出现 `review_cap` 时，由用户裁决；需要带意见返工时使用 `hufu_answer_card({ card_id, decision: "retry_impl", note })`，只需重审时选择 `retry_review`。
