<div align="center">

<img src="./assets/logo.png" width="92" alt="hufu-AGY logo" />

# hufu-AGY（虎符）

### 你定方向与边界，机制守住并行交付。

不阻断人的心智与心流：人专注方向、边界与裁决；并行写、净室门禁、异族盲审与夜巡兜底交给确定性机制和可核验证据。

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

### 01 · 零运行时依赖，14 文件原生轻量插件

Node.js 24 自带 `node:sqlite`，运行时第三方依赖为 **0**。插件通过 stdio MCP 与 3 个生命周期 Hook 工作；没有常驻 Daemon，没有监听端口，也不用维护外部数据库。源码、本机 / SSH Runner、只读面板和三个 Skill 收敛为 **14 个可校验交付文件**。

### 02 · 四层插槽 × V16 双形态全景，过程不吵你

**`State → Plan → Stream → Ticket`** 持久化目标、路线与最小工单，横向用 `Wave` 组织依赖和并行。V16 纯只读沙盘可切换任务列表与 SVG 水墨合流全景，总览 / 战报 / 评分 / 策略四页签只看事实，不提供写按钮。

`hooks.notify_mode: "milestone"` 默认只推送里程碑、失败熔断与待拍板裁决；日常过程保持 **0 字节注入**，主会话不必沦为第二个终端。

### 03 · 异家族盲审 × 双树净室门禁，证据先于结论

- 编码家族与审查家族强制不同，审查绑定完整 **40 位 `HEAD SHA`**；第 2 轮只看上轮阻塞和修法回归，最多 **2 轮**，防止无限挑刺。
- 补丁在独立净室工作树重放并执行 `verify_commands`；断言不变量拦截零用例、全跳过和无汇总假绿。
- 真遇到疑难可由参谋引导异族专家急诊 / 会审仲裁，`workflow.escalation_rounds` 默认 `1`，可配 `0/1/2` 限制追加轮次；实际派发仍须满足值守手册、可信授权与既有门禁，专家意见不能绕过净室与审查证据。

### 04 · 物理三分离：执行、经验、灵感各归其位

| 资产 | 位置 | 边界 |
|---|---|---|
| 执行插槽 | `<git-common-dir>/hufu/hufu.sqlite`（即仓级 `.git/hufu/` 体系） | WAL 短事务；不随 worktree 删除，不进 Git |
| 可共享兵书残页 | `capsules/` | worker / orchestrator 双层经验，递归脱敏，支持 Ed25519 DSSE 封签 |
| 双级灵感匣 | `<git-common-dir>/hufu/sparks/` 与 `~/.hufu/sparks/` | 项目级 / 全局级，100% 本机私有，天然不进 Git |

经验可以分享，私有上下文不必跟着分享。

### 05 · 显性「虎符参谋」，有陪伴，不邀功

`hufu-counsel` 由 `display.counsel_active` 显式开关，如水叠加在其他 Skill 与人设之上。发散时给出可选路径，执行时先给结论；压缩重锚或长对话达到条件时，Hook 用轻陪伴锚防止节奏淡化。

真实协作出现正向共振或负向摩擦时，才静默追加一条本机观察到 `~/.hufu/counsel-prefs.jsonl`。Hook 只读最近 3 条有效观察（300 字节预算），仅注入是否出现共振 / 摩擦的非原文提示；`scene` 与 `takeaway` 原文不进入宿主模型上下文。**不索要点赞、不讨好、不自揽功劳。**

词表也可换成你的习惯：`display.terms` 开放「夜巡 / 战报 / 兵书残页 / 灵感匣 / 虎符参谋 / 值守手册」六项称呼。

### 06 · 夜巡、值守手册与 5 维评测，形成长期闭环

- **有界夜巡**：`hooks.mjs autopilot` 以 30 秒原子 PID 租约单活推进已定案 Plan，串联编码、净室校验、串审、预授权合入、冲突泊车与终验；它不是常驻服务。
- **零填表值守手册**：战报复盘时，只有你明确点头，成熟且非高危的习惯才增量写入 `~/.hufu/runbook.json`。
- **结果导向账本**：按模型版本与思考档位记录 `Pass@1`、`Pass^3`、贝叶斯平滑、DORA 阶段拆时、返工和结果结算；基建故障与模型表现分开归因，评分再进入确定性三梯队列路由。

此外，`host_probe` + Paced Burst 控制派发节奏，本机与远端 Linux SSH 共用控制面；Worker 启动前剥离推送凭据，所有子进程使用 `shell: false`。合入与 Worktree 清理各自经过硬门禁，不靠一句提示词保证安全。

---

## 3 分钟安装

> 需要 **Node.js >= 24.0.0**，以及至少两个已登录、支持无头模式的不同家族 CLI，例如 `claude` 与 `codex`。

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

适用于 **0.2.11–0.2.13 → 0.2.14**：

1. 先运行 `node <plugin_dir>/dist/hooks.mjs doctor --cwd <repo> --json` 留基线，再按 `hufu-setup` 更新 14 个交付文件。
2. 保留 `<git-common-dir>/hufu/`；SQLite `schema_version=5` 自动无损迁移，**不要删库**。
3. 将旧外部额度脚本切到 `telemetry.command: "builtin"`，把退役包装器迁回原生 CLI，并逐个清理存量 `review_args` 中的高权限参数。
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

3. 看板只读观察；主会话只收里程碑与裁决卡。整份 Plan 已定案且预授权齐备时，可改用 `hooks.mjs autopilot` 夜巡。
4. 完成后核对真实提交、净室验证和异家族审查；手工或整合作业分支收尾后，用 `hufu_reconcile` / `hufu_close_ticket` 清账。

## 环境自检

```bash
node <plugin_dir>/dist/hooks.mjs doctor --cwd <repo> --offline --json
# 源码仓也可用：
npm run doctor -- --cwd <repo> --offline
```

Doctor 检查 Node 24、`node:sqlite`、Git、四层配置、本机 / SSH 执行器、Windows `shell: false` 启动规则与插件 **14/14** 一致性。需要联机核验 Tracker 时去掉 `--offline`；配置解析失败只报文件名与位置，不回显原文。

## 文档与安全

- [架构说明与安全边界（0.2.14）](./docs/ARCHITECTURE.md)：模块地图、14 文件清单、四层配置隔离与 Worker 零信任边界
- [Runner 与额度遥测接入协议](./docs/RUNNER-PROTOCOL.md) · [0.2.15 路线锚点](./docs/ROADMAP.md)
- [虎符参谋 Skill](./skills/hufu-counsel/SKILL.md) · [初始化 / 升级 Skill](./skills/hufu-setup/SKILL.md) · [协作规则](./rules/AGENTS.md)
- [变更日志](./CHANGELOG.md) · [贡献指南](./CONTRIBUTING.md) · [安全政策](./SECURITY.md) · [MIT License](./LICENSE)

## Star History

<a href="https://www.star-history.com/#Blicae/hufu-AGY&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Blicae%2Fhufu-AGY&type=date&legend=top-left" />
  </picture>
</a>
