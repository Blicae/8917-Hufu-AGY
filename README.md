<div align="center">

<img src="./assets/logo.png" width="92" alt="hufu-AGY logo" />

# hufu-AGY（虎符）

### 你定方向与边界，机制守住并行交付。

不阻断人的心智与心流：人专注方向、边界与裁决；并行写、净室门禁、异族盲审与自动推进兜底交给确定性机制和可核验证据。

<p>
  <a href="https://github.com/Blicae/hufu-AGY/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Blicae/hufu-AGY/ci.yml?style=flat&colorA=1c1917&colorB=b83b2a&label=CI" alt="CI" /></a>
  <a href="https://github.com/Blicae/hufu-AGY/releases"><img src="https://img.shields.io/github/v/release/Blicae/hufu-AGY?style=flat&colorA=1c1917&colorB=b83b2a&label=release" alt="Release" /></a>
  <a href="https://github.com/Blicae/hufu-AGY/stargazers"><img src="https://img.shields.io/github/stars/Blicae/hufu-AGY?style=flat&colorA=1c1917&colorB=b83b2a&label=stars" alt="Stars" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D24-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="Node.js >= 24" /></a>
  <a href="./package.json"><img src="https://img.shields.io/badge/runtime%20deps-0-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="Zero Runtime Dependencies" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-1c1917?style=flat&colorA=1c1917&colorB=b83b2a" alt="License: MIT" /></a>
</p>

**简体中文** · [English](./README.en.md)

[六个关键设计](#六个关键设计) · [3 分钟安装](#3-分钟安装) · [无损升级](#老版本平滑升级) · [60 秒首票](#60-秒跑通首票) · [环境自检](#环境自检) · [路线锚点](./docs/ROADMAP.md) · [文档与安全](#文档与安全)

<sub>Claude Code · Codex · Gemini CLI · Grok CLI · Native Headless CLIs · Local &amp; Remote Linux SSH</sub>

<br />

<img src="./docs/assets/workflow-zh.svg" alt="hufu-AGY 异家族审查多 Agent 编排闭环图" width="100%" />

</div>

---

## 六个关键设计

### 01 · 100% 纯 TypeScript，14 文件原生轻量插件

控制面与执行面都是 **100% 纯 TypeScript**。本机开发、面板与 `node:sqlite` 需要 **Node.js >= 24**，运行时第三方依赖为 **0**。远端 Linux 只接收打包好的 `dist/remote-worker.mjs`：**零 Python、零 npm 依赖**，只要 **Node >= 20**。插件通过 stdio MCP 与 3 个生命周期 Hook 工作；没有常驻 Daemon，没有监听端口，也不用维护外部数据库。源码、本机 / SSH Runner、只读面板和三个 Skill 收敛为 **14 个可校验交付文件**。

### 02 · 四层模型 × 五行只读页签，过程不吵你

**`State → Plan → Stream → Ticket`** 持久化目标、路线与最小工单，横向用 `Wave` 组织依赖和并行。V16 纯只读游戏化看板有五个页签：**总览、计划书、战报、评分、策略**：

- **总览与 V16 自由波次沙盘**：支持自由拖拽平移、滚轮缩放、`全览适应` / `聚焦活跃波`、`PLAN` 外框与分色 `Stream` 徽标、卡片原地展开并实时重锚 SVG 贝塞尔连线、悬停高亮完整上下游依赖链并压暗无关节点；右侧以**任务进度双层晶格矩阵**（本机蓝框 / 远端橙框，点击直跳定位左画板卡片）、**运行中任务**与 **STAGE HUD 路线推进**收敛全局态势。
- **计划书 / 战报 / 评分 / 策略**：计划书支持各波次折叠与原文 `A-/100%/A+` 缩放；战报默认按日期分段 + 左侧时间刻度轴展示 `[发送方 ──▶ 接收方]` 链路与回执；评分直出首过率 / `Pass^3` / 净拦截 / 单票均耗及默认展开四维构成条；策略页展示原生 CLI 梯队路由（**不依赖 Orca 也可 100% 独立运行**）、值守手册成长轨迹、经验护栏与编排模板。五个页签纯只读，无写按钮。

`hooks.notify_mode: "milestone"` 默认只推送里程碑、失败熔断与待拍板裁决；日常过程保持 **0 字节注入**，主会话不必沦为第二个终端。

**多场活跃战役并行与跨战役合流（0.2.16）**：多场战役可同时存活，各自维护独立计划书原文；战役 C 的票可以跨战役 `depends_on` 战役 A 与 B 的票——A/B 未全合入时 C 被上游锁死，全合入后自动解锁；同波跨战役写集碰撞（含单票独立提交与跨战役空写集）一律拦截。顶栏提供只读更新胶囊（只展示远端版本与手动升级指引，零自动安装、零写按钮，与 MCP 漂移横幅严格互斥）与可点开的「自动推进」只读痕迹悬浮层；工作区侧栏绑定后自动锁定当前仓（跨仓切换统一收口到左侧全局总看板）；策略页支持值守手册三卡展开真实规则/命中/候选明细，并同步展示虎符参谋只读开关状态。

### 03 · 异家族盲审 × 双树净室门禁，证据先于结论

- 编码家族与审查家族强制不同，审查绑定完整 **40 位 `HEAD SHA`**；第 2 轮只看上轮阻塞和修法回归，最多 **2 轮**，防止无限挑刺。
- 补丁在独立净室工作树重放并执行 `verify_commands`；断言不变量拦截零用例、全跳过和无汇总假绿。
- 真遇到疑难可由参谋引导异族专家急诊 / 会审仲裁，`workflow.escalation_rounds` 默认 `1`，可配 `0/1/2` 限制追加轮次；实际派发仍须满足值守手册、可信授权与既有门禁，专家意见不能绕过净室与审查证据。

### 04 · 物理三分离：执行、经验、灵感各归其位

| 资产 | 位置 | 边界 |
|---|---|---|
| 执行插槽 | `<git-common-dir>/hufu/hufu.sqlite`（即仓级 `.git/hufu/` 体系） | WAL 短事务；不随 worktree 删除，不进 Git |
| 可共享经验胶囊 | `capsules/` | worker / orchestrator 双层经验，递归脱敏，支持 Ed25519 DSSE 封签。默认称呼仍是「兵书残页」，可用 `display.terms.capsules` 改成「经验规则」 |
| 双级灵感匣 | `<git-common-dir>/hufu/sparks/` 与 `~/.hufu/sparks/` | 项目级 / 全局级，100% 本机私有，天然不进 Git |

经验可以分享，私有上下文不必跟着分享。

### 05 · 显性「虎符参谋」，有陪伴，不邀功

`hufu-counsel` 在已初始化的虎符工作区**默认开启**（如需关闭，可在 `~/.hufu/config.json` 显式设 `display.counsel_active: false`；未初始化的普通仓库保持静默），如水叠加在其他 Skill 与人设之上。参谋按三态推进，看板不替主会话执行：

1. **发散**：给出 2–3 条可落地路径与取舍。
2. **Battle Map 发车沙盘**：只读的 30 秒发车向导与计划书预览，生成立项口令供复制。它不写仓库、不合入。
3. **执行**：先给结论与下一动作；过程留在看板。

压缩重锚或长对话达到条件时，Hook 用轻陪伴锚防止节奏淡化。

真实协作出现正向共振或负向摩擦时，才静默追加一条本机观察到 `~/.hufu/counsel-prefs.jsonl`。Hook 只读最近 3 条有效观察（300 字节预算），仅注入是否出现共振 / 摩擦的非原文提示；`scene` 与 `takeaway` 原文不进入宿主模型上下文。**不索要点赞、不讨好、不自揽功劳。**

词表也可换成你的习惯。代码默认是 `autopilot=自动推进`、`report=战报`、`capsules=兵书残页`、`sparks=灵感匣`（待办池）、`counsel=虎符参谋`、`runbook=值守手册`，编排预设统一称为「编排模板」。`display.terms` 支持整键覆盖（例如把胶囊改成「经验规则」），全链路与看板自动同步。

### 06 · 自动推进、声明式护栏与冷热存储，形成长期闭环

- **自动推进 / Autopilot**：`hooks.mjs autopilot` 以 30 秒原子 PID 租约单活推进已定案 Plan，串联编码、净室校验、同 `review_group` 串审、预授权合入、冲突泊车与终验；它不是常驻服务。默认显示词是「自动推进」。
- **零 Shell 声明式护栏与原生 Glob**：`allowed_files` 支持原生单级 / 递归 Glob 与写集碰撞检测；经验规则遵循零样本仅观察（`advisory`）、经真实结局回放验证后才允许绑定内容摘要升格 `enforce`，拒绝凭空硬拦。
- **冷热三层存储与安全运维**：当月热文件 `ledger/YYYY-MM.jsonl`、跨月冷文件 `ledger/YYYY-MM.jsonl.gz`、可重建月度 `ledger/rollup.json` 与 `runs/` TTL 清理协同防膨胀；提供安全仓库级 `stop-all` 与 MCP 三方版本漂移提醒。
- **Monorepo 共享依赖与 GC 自愈**：净室与工作树自动把主仓已忽略的 `node_modules` 与 `.venv` 接成软链（Windows 为 junction），移除前先摘链；`ENOENT` 与超时记为 `verify_infra` 编排经验，不扣模型分。
- **零填表值守手册与无 Orca 直驱评分路由**：战报复盘时仅在用户明确点头后沉淀成熟低风险习惯到 `~/.hufu/runbook.json`；按模型版本与思考档位记录 `Pass@1`、`Pass^3`、贝叶斯平滑与四维拆解，直接驱动原生 CLI 三梯队路由（外部额度遥测完全可选，未装 Orca 照样全功能运行）。

此外，`host_probe` + Paced Burst 控制派发节奏，本机与远端 Linux SSH 共用控制面；Worker 启动前剥离推送凭据，所有子进程使用 `shell: false`。合入与 Worktree 清理各自经过硬门禁，不靠一句提示词保证安全。

---

## 3 分钟安装

> 控制面需要 **Node.js >= 24.0.0**，以及至少两个已登录、支持无头模式的不同家族 CLI，例如 `claude` 与 `codex`。远端 SSH 主机只需要 **Node >= 20** 来跑 `dist/remote-worker.mjs`，不必安装 Python 或本插件。

### 方式 A：源码安装

```bash
git clone https://github.com/Blicae/hufu-AGY.git
cd hufu-AGY
npm ci
npm run install:plugin
```

安装器会构建并校验 14 个交付文件，同步到 `~/.gemini/config/plugins/hufu-agy/`。可用 `--dest <目录>` 或 `HUFU_PLUGIN_DIR` 改目标。以后更新：

```bash
git pull && npm ci && npm run install:plugin
```

### 方式 B：Release 预构建包

从 [Releases](https://github.com/Blicae/hufu-AGY/releases) 下载对应版本的 `hufu-agy-<version>.zip`（或 `.tar.gz`）与 `SHA256SUMS.txt`，校验后解压覆盖到上述插件目录，无需再执行 `npm install`。

然后对主会话说：

```text
按 hufu-setup 扫描并引导我配置虎符环境。
```

内置 `claude`、`codex`、`gemini`、`grok` 预设，通常无需手写 `executors`。首次初始化只需回答显示词表是否沿用默认；本机与 SSH 配置分别参考：

- [纯本机配置](./examples/user-config-local.example.json)
- [本机控盘 + 远端 Linux SSH](./examples/user-config-remote-ssh.example.json)
- [完整用户配置](./examples/user-config.example.json) · [仓库声明式配置](./examples/config.example.json)

## 老版本平滑升级

适用于 **0.2.11–0.2.15 → 0.2.16**：

1. 先运行 `node <plugin_dir>/dist/hooks.mjs doctor --cwd <repo> --json` 留基线，再按 `hufu-setup` 或 `npm run install:plugin` 更新 14 个交付文件（安装器会自动清理退役的 `dist/remote-worker.py`）。
2. 保留 `<git-common-dir>/hufu/`；SQLite `schema_version=5` 自动无损迁移，**不要删库**。
3. 外部额度遥测完全可选（不装 Orca 照样按原生 CLI 梯队与评分直驱）；若曾使用旧额度脚本可迁至 `telemetry.command: "builtin"`，并清理存量 `review_args` 中的高权限参数。
4. **重启 MCP Server**：在 Antigravity `Customizations → Installed` 中关闭再开启 `hufu-agy`，重开 Hufu 面板并重载窗口；不要沿用旧进程判断新版能力。
5. 用 `doctor --offline --json` 复检，确认计划、票据、评分与历史战报仍在。

## 60 秒跑通首票

对主会话发出一个边界明确的小任务：

```text
用虎符建立一个 local_only 计划，把 <明确小任务> 落成一张工单；
写集只含 <文件>，验证命令为 <命令>。
```

1. 用 `hufu_submit_ticket` 或 `hufu_submit_wave` 入队；多票一次声明 `depends_on`，GitHub / GitLab 首次立项先确认远端绑定或 `local_only`。
2. 后台运行零 Token 到态唤醒：

   ```bash
   node <plugin_dir>/dist/hooks.mjs watch --cwd <repo>
   ```

3. 看板只读观察；主会话只收里程碑与裁决卡。一键接入使用实际安装入口：源码仓运行 `npm run install:plugin`，Marketplace 则启用插件；两者都通过随包 `hooks.json` 注册 `dist/hooks.mjs` 的 `SessionStart`、`PreInvocation` 与 `Stop`。`node <plugin_dir>/dist/hooks.mjs --event SessionStart` 是宿主完成注册后的调用命令，不是初始化命令，也没有单独的常驻安装器。

   整份 Plan 已定案且预授权齐备时，可改用 `hooks.mjs autopilot` 自动推进。
4. 完成后核对真实提交、净室验证和异家族审查；手工或整合作业分支收尾后，用 `hufu_reconcile` / `hufu_close_ticket` 清账。

## 环境自检

```bash
node <plugin_dir>/dist/hooks.mjs doctor --cwd <repo> --offline --json
# 源码仓也可用：
npm run doctor -- --cwd <repo> --offline
```

Doctor 检查 Node 24、`node:sqlite`、Git、四层配置、本机 / SSH 执行器、Windows `shell: false` 启动规则与插件 **14/14** 一致性。需要联机核验 Tracker 时去掉 `--offline`；配置解析失败只报文件名与位置，不回显原文。

## 文档与安全

- [架构说明与安全边界（0.2.16）](./docs/ARCHITECTURE.md)：纯 TypeScript 模块地图、14 文件清单、四层配置隔离与 Worker 零信任边界
- [声明式护栏契约](./docs/GUARDRAIL-CONTRACT.md) · [Runner 与额度遥测接入协议](./docs/RUNNER-PROTOCOL.md) · [0.2.17 路线锚点](./docs/ROADMAP.md)
- [虎符参谋 Skill](./skills/hufu-counsel/SKILL.md) · [初始化 / 升级 Skill](./skills/hufu-setup/SKILL.md) · [协作规则](./rules/AGENTS.md)
- [变更日志](./CHANGELOG.md) · [贡献指南](./CONTRIBUTING.md) · [English contributing guide](./CONTRIBUTING.en.md) · [安全政策](./SECURITY.md) · [MIT License](./LICENSE)

## Star History

<a href="https://www.star-history.com/#Blicae/hufu-AGY&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&legend=top-left" />
  </picture>
</a>
