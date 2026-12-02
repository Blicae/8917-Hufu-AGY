<div align="center">

<img src="./assets/logo.png" width="92" alt="hufu-AGY logo" />

# hufu-AGY（虎符）

### 别让同一个模型，自己写完又自己给自己打 100 分。

让多路 Coding Agent 在后台并行写完、拉另一个模型家族验收过关再合入——平时不烦你，卡点才发卡，主对话窗永远干净。

<p>
  <a href="https://github.com/Blicae/hufu-AGY/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Blicae/hufu-AGY/ci.yml?style=flat&colorA=1c1917&colorB=b83b2a&label=CI" alt="CI" /></a>
  <a href="https://github.com/Blicae/hufu-AGY/releases"><img src="https://img.shields.io/github/v/release/Blicae/hufu-AGY?style=flat&colorA=1c1917&colorB=b83b2a&label=release" alt="Release" /></a>
  <a href="https://github.com/Blicae/hufu-AGY/stargazers"><img src="https://img.shields.io/github/stars/Blicae/hufu-AGY?style=flat&colorA=1c1917&colorB=b83b2a&label=stars" alt="Stars" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D24-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="Node.js >= 24" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/runtime%20deps-0-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="Zero Runtime Dependencies" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="License: MIT" /></a>
</p>

**简体中文** · [English](./README.en.md)

[它解决什么痛点](#它解决什么痛点) · [真实跑一遍长什么样](#真实跑一遍长什么样) · [硬核反差](#硬核反差为什么靠得住) · [3 分钟上手](#3-分钟本地上手) · [环境自检](#环境自检) · [文档与安全](#文档与安全)

<sub>Works with Claude Code · Codex · Gemini CLI · Grok CLI · Native Headless CLIs · Local &amp; Remote Linux SSH</sub>

<br />

<img src="./docs/assets/workflow-zh.svg" alt="hufu-AGY 异家族审查多 Agent 编排闭环图" width="100%" />

</div>

---

## 它解决什么痛点？

同时跑多个 Coding Agent 时，真正卡住你的从来不是“不会写代码”，而是这三件事：

1. **同时盯 3 个终端窗口，人先被拖垮**
   改 A 忘了 B、切分支手误覆写、日志把主对话窗塞爆。虎符把并行工单放进物理隔离的 Git Worktree，本机与远端 Linux 算力机全程无黑窗静默推进，**主对话只做战略参谋**。
2. **让同一家模型自己审自己，永远橡皮图章**
   同源模型很容易放过自己的隐性假设和并发漏洞。虎符用硬规则锁死「编码家族 ≠ 审查家族」+ 完整 40 位 `HEAD SHA` 强绑定：审前先过本地构建与单测，发现问题按增量 diff 最多复核 2 轮，仍卡住就弹裁决卡给你拍板。
3. **对话一压缩，前面拆的活全失忆**
   永久四级 **`State → Plan → Stream → Ticket`** 与横向 `Wave` 全部落盘在仓级独立 SQLite（WAL 短事务）与 `.hufu/STATE.md` 增量锚点；后台用零 Token 事件脚本 `hooks.mjs watch` 守望，**没出事不耗 1 个主会话 Token**，出里程碑或真裁决再叫醒你。

---

## 真实跑一遍长什么样？

你在 Antigravity 主对话只说一句话：

```text
用虎符把这次改造拆成 3 个并行 worktree（编码 claude，异家族复核 codex），提交后自动推进。
```

控制面在本地补齐基线与 worktree，按宿主机健康度滴灌放行，并随手给你一条**零 Token 唤醒命令**：

```text
✓ 已入队 wave-auth（3 张工单：T1-schema -> T2-api, T3-guard），基线对齐与工作树已就绪
  watch_cmd: node dist/hooks.mjs watch --cwd /path/to/repo

  [后台并行] T1-schema (claude) ──▶ verify_commands ✓ ──▶ codex 异族复核 PASS (40位SHA锁定) ──▶ 绿灯合入 & 安全清理
  [后台并行] T3-guard  (claude) ──▶ verify_commands ✓ ──▶ codex 异族复核 FAIL (抓到并发竞态) ──▶ 自动返修 1 轮 ──▶ 复核 PASS ──▶ 合入
  [主对话窗] 全程 0 轮询 Token 消耗；仅在 2 轮未过或需要人工取舍时收到：
             [hufu-watch] WAKEUP · 待拍板卡 card:T3:review_cap（approve_override / retry_review / stop）
```

打开 Antigravity 左侧全局总看板或右侧当前项目只读面板，就能看到**四页签（总览 / 战报 / 评分 / 策略）**、列表与水墨合流全景双形态沙盘，以及近 7 日各模型真实战绩。`milestone` Hook 默认静默，过程只留在看板；面板没有任何写按钮，外部仓库内容无法通过界面诱导越权。

---

## 硬核反差：为什么靠得住？

| 对比维度 | 常见多 Agent 脚本 / 重后台框架 | **hufu-AGY（虎符）** |
|---|---|---|
| **运行时外部依赖** | 数十个 npm / Python 第三方包 | **`0`**（纯 Node.js 24 原生 `node:sqlite` 构建为单文件产物） |
| **常驻守护进程与端口** | 自起后台 Daemon 或占用 Web/API 端口 | **`0`**（纯 stdio MCP + 3 个轻量生命周期 Hook + 零 Token `watch`） |
| **代码审查真实隔离** | 同模型自审，或全靠人工肉眼盯 Diff | **异家族硬锁** + **40 位 `HEAD SHA`** + 审前 `verify_commands` + **`2` 轮**防挑刺封顶 |
| **合入与清理防炸树** | 人工手动收尾，或直接 `rm -rf` | **`7` 道合入门禁** + **`8` 道 Worktree 安全清理门禁**（防误删未提交/错分支/Stash） |
| **面板与环境安全边界** | 面板带写按钮 / 完整透传宿主环境变量 | **纯只读四页签面板** + **Worker 凭据零信任剥离** + `shell: false` + **`4` 层配置信任隔离** |

> **吃自己的狗粮（Dogfooding）**：`hufu-AGY` 自身的大量并发重构与硬化补丁，通过虎符拆波次、跨模型家族互相审查收口；真实命令样本与四大核心算法直接核验单测持续守住断言计数、确定性路由、经验胶囊和快照边界。

<details>
<summary>展开查看完整能力矩阵与 5 维工程对比</summary>

### 5 维工程壁垒对比

| 对比维度 | 纯提示词 / Skill 模板 | 外部 Worktree TUI / Web 看板 | 常驻重后台编排框架 | **hufu-AGY** |
|---|---|---|---|---|
| **宿主集成形态** | 纯对话约束，容易漂移丢状态 | 独立桌面或外部 Web 服务，脱离宿主 | 常驻独立进程 / 监听端口 | **Antigravity 原生 MCP App + 3 个轻量 Hook，无常驻端口** |
| **审查可信度** | 同会话软约束，易同源盲区自审放水 | 依赖人工看 Diff，缺少家族隔离 | 通用流水线，缺少异族硬锁 | **异家族硬锁 + 40 位 `HEAD SHA` 强绑定 + 审前 `verify_commands` + 2 轮防挑刺收敛** |
| **持久化与崩溃自愈** | 无持久化状态机 | 依赖本地终端，崩溃后难对账 | 外部数据库 + 多第三方依赖 | **零运行时依赖（Node 24 `node:sqlite` WAL 短事务），重启 `reconcileOnBoot` 自动自愈** |
| **宿主机与限流保护** | 无硬件与限流感知 | 手工控并发或硬开多槽 | 静态固定并发槽位 | **`host_probe` 健康准入 + Paced Burst 滴灌放行 + 冷却限流 + 零 Token `hooks.mjs watch` 唤醒** |
| **面板与执行攻击面** | 无面板 | 面板暴露写操作入口 | 重控制面权限集中 | **纯只读四页签看板 + Worker 凭据零信任剥离 + `shell: false` + 四层配置信任隔离** |

### 核心机制清单

- **多工作区物理隔离与双面看板**：每个仓库读写独立 `<git-common-dir>/hufu/hufu.sqlite`，响应 `roots/list_changed` 自动跟随；右侧面板锁定当前项目，左侧全局栏提供只读切换器，暖纸 / 暖暗双主题随活跃状态自适应节流。
- **确定性编排护栏**：支持 `allowed_files` 改文件越界与同波写冲突守卫、`verify_commands` 审前本地验证与跨进程 `verify_lock`、`review_group` 同域批次协调；`depends_on` 解锁后对干净下游 worktree 自动 fast-forward 对齐基线（前置忽略文件碰撞检测）；支持 `clean_commit` 一次性自救与原子 `stop_intent` 停票保护。
- **本机 + 远端 Linux SSH 无头调度**：本机 `dist/local-runner.mjs` 与远端 `dist/ssh-runner.mjs` + 无状态哑执行器 `dist/remote-worker.py` 协同，统一在控制面完成 `finalizeRawResult` 裁决与脱敏；内置 `claude`、`codex`、`gemini`、`grok` 预设，其他原生 CLI 通过独立编码 / 只读审查参数接入，远端共用 `PATH` / `CODEX_HOME` 等只填在 `runner.ssh_hosts.<host>.env`。
- **真实多 CLI 用量账本与 7 日因果评分卡**：`token-ledger` 精确采集可确认的真实 Token，按「模型版本 + 思考档位」聚合可靠度、少返工、质量分与效率分，自动剥离超时 / 满槽 / 429 基建故障；贝叶斯平滑与 Pass³ 进入确定性三梯队路由，`telemetry.command: "builtin"` 直接复用 Orca 或脱敏快照。
- **双层兵书残页与黄金插槽**：worker / orchestrator 经验胶囊提供 Ed25519 DSSE 封签、确定性 Top 3 匹配、600 字节预算和 180 天 Stale 归档；声明式黄金插槽校验同波写集、编排 `depends_on` 并分配错峰端口。Git / 非 Git 双快照为真实工作区状态提供可复现指纹。

</details>

---

## 3 分钟本地上手

### 1. 一键构建与安装插件（或直接下载 Release 预构建包）

> 环境要求：本机安装 **Node.js >= 24.0.0**，并已登录至少两个不同家族的 CLI（例如 `claude` 与 `codex`，或 `gemini`）。

**方式一：源码一键安装与同步更新（推荐团队协作/随拉随更）**

```bash
git clone https://github.com/Blicae/hufu-AGY.git
cd hufu-AGY
npm ci
npm run install:plugin
```

`npm run install:plugin` 会自动执行构建并将全部 13 个插件交付文件同步到 `~/.gemini/config/plugins/hufu-agy/`（可通过 `--dest <目录>` 或环境变量 `HUFU_PLUGIN_DIR` 自定义目标，并做 SHA256 一致性校验）。后续随仓库更新只需执行：

```bash
git pull && npm ci && npm run install:plugin
```

**方式二：下载 GitHub Releases 预构建插件包**

从 [Releases 页面](https://github.com/Blicae/hufu-AGY/releases) 下载对应版本的 `hufu-agy-<version>.zip`（或 `.tar.gz`）与 `SHA256SUMS.txt`，直接解压覆盖到 Antigravity 插件目录 `~/.gemini/config/plugins/hufu-agy/` 即可（无需额外执行 `npm install`）。

<details>
<summary>备选：手动复制插件文件清单（含 assets/ 图标）</summary>

将根目录 `plugin.json`、`hooks.json`、`mcp_config.json`、`assets/`、`rules/`、`skills/` 与 `dist/`（执行 `npm run build` 生成）复制到你的 Antigravity 插件目录（缺少 `assets/` 时插件图标不会装上）：

- **macOS / Linux**：
  ```bash
  mkdir -p ~/.gemini/config/plugins/hufu-agy
  cp -R plugin.json hooks.json mcp_config.json assets rules skills dist ~/.gemini/config/plugins/hufu-agy/
  ```
- **Windows (PowerShell)**：
  ```powershell
  $dst = "$env:USERPROFILE\.gemini\config\plugins\hufu-agy"
  New-Item -ItemType Directory -Force $dst | Out-Null
  Copy-Item -Recurse -Force plugin.json,hooks.json,mcp_config.json,assets,rules,skills,dist $dst
  ```

</details>

### 2. 环境引导与两类开箱场景（先扫 · 先探 · 再配 · 自检）

插件内置 `claude`、`codex`、`gemini`、`grok` 非交互编码与只读审查预设，通常**无需手写 `executors`**；其他原生 CLI 按其官方无头参数接入，不再通过退役包装器转调。可直接向 Antigravity 主对话下达 `按 hufu-setup 引导我配置虎符环境`，或在 `~/.hufu/config.json` 按自己所属场景二选一配置：

| 场景 | 适用人群 | 核心配置 (`~/.hufu/config.json`) | 上手关键点 |
|---|---|---|---|
| **场景 A：纯本机开发** | 仅在本机跑多 worktree 并行编码 + 异家族审查 | 参考 [本机示例](./examples/user-config-local.example.json)（`target_host: "local"` + `worktrees_root`） | 本机安装并登录 ≥2 个不同家族 CLI，保证 `node >= 24` 与可写 `worktrees_root` |
| **场景 B：本机控盘 + 自有 Linux SSH 算力机** | Windows/macOS 本机运行 Antigravity，编码与大并发跑在远端 Linux 工作站/GPU 机 | 参考 [远端 SSH 示例](./examples/user-config-remote-ssh.example.json)（`target_host: "remote-linux"` + `ssh_hosts`） | 本机与算力机事先配通 SSH 免密 + `known_hosts`；远端需 `node >= 24`、`python3`、`git` 与已登录 CLI；把非登录 `PATH`/`CODEX_HOME` 等填进 `ssh_hosts.<host>.env` |

1. **受信任用户层**（`~/.hufu/config.json`，另见完整字段参考 [user-config.example.json](./examples/user-config.example.json)）：存放个人 `profiles`、`workspace_bindings`、`tracker`、`runner.command` / `executors` / `ssh_hosts`、主机允许列表及可选 `telemetry.command` 探针。远端共用环境写在 `ssh_hosts.<host>.env`（不要按执行器复制），并写上 `worktrees_root`。`admission` 可省略，省略即自动使用安全默认。
2. **仓库声明层**（`<repo>/.hufu/config.json`，见 [examples/config.example.json](./examples/config.example.json)）：存放可共享的 `workflow.review_mode`、`budgets`、`hooks`。省略 `gc.allowed_ignored_dirs` 与 `hooks.handoff.max_bytes` 即跟随插件当前默认；只需追加忽略目录时写 `gc.extra_allowed_ignored_dirs`。未列入 `trusted_workspaces` 时，仓内可执行命令、`tracker`、`gc.allowed_ignored_dirs` 及静默 `auto_merge` / `gc.auto_delete` 会被剥离。本机授权写入未跟踪的 `.hufu/config.local.json`（建议先将 `.hufu/` 加入 `.gitignore`）：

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

### 3. 0.2.14 存量无损升级

按 `hufu-setup` 更新 13 个交付文件，运行 `node <plugin_dir>/dist/hooks.mjs doctor --cwd <repo> --json` 留基线；将旧外部额度脚本切到 `telemetry.command: "builtin"`，把退役包装器与仓内误写执行器迁回原生 CLI 和 `~/.hufu/config.json`。逐一清理所有存量执行器 `review_args` 中的高权限参数并重配官方只读审查；Windows 需要物理只读隔离时，使用经过验证的隔离执行环境。SQLite `schema_version=5` 自动无损迁移，**不要删库**。最后在 Antigravity `Customizations → Installed` 中重启 `hufu-agy`、重开面板并重载窗口，再跑 `doctor --offline --json` 复检。

### 4. 派发与日常控制

定案按 **`State → Plan → Stream → Ticket`** 落盘，横向以 `Wave` 组织依赖；GitHub / GitLab 首次立项先确认远端绑定或 `local_only`。主对话调用瘦身后的 `hufu_submit_ticket`（标题 + 分支）或一次提交一波的 `hufu_submit_wave`。省略的 `base_sha` 与 worktree 由控制面补齐，实际起派受 `host_probe` 与 Paced Burst 限制。`failed` 票用 `hufu_append_input(..., retry: true)` 原地重开；整盘无人值守可挂 `hooks.mjs autopilot`，只需到态唤醒则挂 `watch`。

---

## 什么时候用虎符 vs 轻量单线循环？

| 维度 | 轻量循环脚本 / 单线 Prompt 闭环 | 虎符 `hufu-AGY` |
|---|---|---|
| **典型场景** | 单需求、单分支、改几个文件的快速实现 | 真实工程仓多模块并行、多波次依赖、夜间批量跑 MR/PR |
| **模型与上下文** | 单模型直跑或单会话多轮返修 | 多模型并行 + 异家族复核 + 零 Token 副官（`.hufu/STATE.md` 增量同步） |
| **安全性与可观测** | 靠 Prompt 约束，并发易冲突或误动工作树 | SQLite 锁 worktree/目标分支 + 40 位 SHA 门禁 + 只读看板 & 模型评分卡 |

---

## 环境自检

```bash
npm run doctor
npm run --silent doctor -- --json
npm run doctor -- --cwd <repo> --offline
```

`npm run doctor` 检查 Node.js 24 与 `node:sqlite`、`git`、配置分层、本机编码执行器与引擎实际审查池（非空的 `workflow.review_executors`，否则 `runner.review_executors`）、SSH 主机字面量与必填字段，以及插件目录和构建产物是否一致。Windows 上按 runner 的 `shell: false` 启动规则判断：普通 `.cmd` 会 `EINVAL`，能解开的 npm `.cmd` 垫片和 `.exe` 可以。`repo_dir` 允许空格，控制字符仍判失败。配置解析失败时只报告文件名、`SyntaxError` 和位置，不回显原文。`--offline` 下不做网络访问。模块地图与安全边界表见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

---

## 文档与安全

- [架构说明与安全边界（0.2.14）](./docs/ARCHITECTURE.md)（含永久四级模型、四大算法底座、四层配置隔离与 Worker 零信任边界）
- [Runner 与额度遥测接入协议](./docs/RUNNER-PROTOCOL.md)（自定义 CLI 模板 / 远端 Runner / `telemetry.command`）
- [Antigravity 参谋协作规则](./rules/AGENTS.md)
- [示例仓库配置](./examples/config.example.json)、[示例用户环境配置](./examples/user-config.example.json)、[本机示例](./examples/user-config-local.example.json) & [远端 SSH 示例](./examples/user-config-remote-ssh.example.json)
- [变更日志](./CHANGELOG.md) · [贡献指南](./CONTRIBUTING.md) · [安全政策](./SECURITY.md) · [MIT License](./LICENSE)

## Star History

<a href="https://www.star-history.com/#Blicae/hufu-AGY&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&legend=top-left" />
  </picture>
</a>
