<div align="center">

<img src="./assets/logo.png" width="88" alt="hufu-AGY logo" />

# hufu-AGY（虎符）

**面向 Antigravity 桌面端（macOS / Windows）的零依赖无头多 Agent 研发编排插件**

**简体中文** · [English](./README.en.md)

[![CI](https://github.com/Blicae/hufu-AGY/actions/workflows/ci.yml/badge.svg)](https://github.com/Blicae/hufu-AGY/actions/workflows/ci.yml)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24.0.0-339933)](https://nodejs.org/)
[![Zero Runtime Dependencies](https://img.shields.io/badge/runtime%20deps-0-blue)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow)](./LICENSE)

</div>

> **让主对话窗保持干净的「战略参谋」。** 把多波次并行编码、CI 核验、异家族 40 位 `HEAD SHA` 代码审查、安全合入与 worktree 清理下沉到无常驻端口的控制面：远端 Linux 算力由内置 SSH Runner 无头执行，面板打开时按活跃状态自适应节流轮询，GitLab / GitHub / SSH 严格冷却限流，隐藏标签页自动暂停。

---

## 核心特性

- **零运行时依赖 · 无独立守护进程**：`package.json` 运行时 `dependencies` 为 **0**，纯 Node 24 原生 `node:sqlite`（WAL 短事务）构建为单文件产物；无后台常驻端口，零端口冲突。
- **内置本机与 SSH 无头调度**：`dist/local-runner.mjs` 在 macOS / Windows 本机调度 `claude`、`codex`、`gemini` 及自定义 CLI 模板；`dist/ssh-runner.mjs` 通过 SSH 在自有远端 Linux 主机上无黑窗执行 Worker。无后台常驻端口。GitLab / GitHub / SSH 访问按冷却窗口限流。
- **动态健康准入与瘦提交（0.2.8）**：派发前做 `host_probe`（远端即 `host-probe`），按 Paced Burst 小批放行，不把一整波同时拉起。`hufu_submit_ticket` 只需标题和分支，同一波用 `hufu_submit_wave`；省略的 `base_sha` 与 worktree 由 `resolve-ref` / `ensure-worktree` 补齐。`failed` 票用 `hufu_append_input(..., retry: true)` 重新入队。远端共用的 `PATH`、`PI_CODING_AGENT_DIR`、`CODEX_HOME` 只写在 `runner.ssh_hosts.<host>.env`。省略 `admission` 即用内置安全默认。
- **两轮收敛与防挑刺审查门禁（0.2.9）**：复核轮自动禁止在未提交修复的同一 `head_sha` 上反复刷审；第 2 轮默认收窄至 `prev_fail_head..head_sha` 增量 diff 并锚定上轮阻塞清单复核，明文禁报多条件极端边角与普通测试挑刺；连续 2 轮仍未过审即自动熔断并交用户一句话裁决（`approve_override` 核验净树后拍板放行、`retry_review` 仅追加 1 轮返修复核，或 `stop` 终止）。
- **确定性质量与安全门禁**：
  - **异家族硬锁**：编码家族与审查家族强制隔离（支持自定义 `runner.families`），杜绝自写自审；
  - **40 位 SHA 强绑定**：审查通过只认完整 40 位 `HEAD SHA` 与基线 `merge_base`，审后改代码自动作废重审；
  - **零信任剥离凭据**：向 Worker 派发时自动剥离推送 Token / SSH Agent / 嵌套 Agent 环境变量，全链路 `shell: false`；
  - **双预算熔断 + 8 门禁清理**：分离起派故障、审查返修（默认 2 轮封顶）与总跳数熔断；worktree 清理前执行 8 项干净度/分支/未提交/越权目录校验。
- **暖纸 / 暖暗双主题纯只读四页签看板（MCP Apps `ui://hufu/panel`）**：总览 / 战报 / 评分 / 策略，顶栏带版本标识；面板打开时按活跃状态自适应节流刷新，隐藏标签页自动暂停。合入与清理严格走受信任配置预授权（`workflow.auto_merge` / `gc.auto_delete`）或显式确认。
- **多工作区物理隔离与双面看板（0.2.10）**：MCP 控制面按项目根目录维护独立上下文池，每个仓库各自读写自己的 `<git-common-dir>/hufu/hufu.sqlite`，响应 `roots/list_changed` 自动跟随；对话内打开的右侧面板严格锁定当前项目，从左侧全局插件栏打开的总看板则在顶栏提供紧凑只读项目切换器。
- **零 Token 唤醒、编排护栏与环境体检（0.2.11）**：派发后自动给出 `node dist/hooks.mjs watch --cwd <repo>`（零 Token 后台事件唤醒）；支持 `allowed_files` 越界与同波写冲突守卫、`verify_commands` 审前本地验证与跨进程锁、`review_group` 批次协调，以及依赖解锁基线自动对齐、`clean_commit` 一次性自动补提交回捞与 `stop_intent` 停止保护；提供无状态远端 `remote-worker.py`、5-CLI `token-ledger` 与 `npm run doctor` 自检。
- **模型实战评分卡与额度水位**：按「模型版本 + 思考档位」持续聚合最近 7 日可靠性、少返工、质量与效率得分（基建超时/满槽/限流自动剥离不误扣模型分），并可选接入外部额度遥测脚本。

---

## 3 分钟本地 QuickStart（无需 GitLab / GitHub）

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

插件内置 `claude`、`codex`、`gemini`、`grok`、`pi` 五套非交互编码与只读审查预设，通常**无需手写 `executors`**。可直接向 Antigravity 主对话下达 `按 hufu-setup 引导我配置虎符环境`，或在 `~/.hufu/config.json` 按自己所属场景二选一配置：

| 场景 | 适用人群 | 核心配置 (`~/.hufu/config.json`) | 上手关键点 |
|---|---|---|---|
| **场景 A：纯本机开发** | 仅在本机跑多 worktree 并行编码 + 异家族审查 | 参考 [本机示例](./examples/user-config-local.example.json)（`target_host: "local"` + `worktrees_root`） | 本机安装并登录 ≥2 个不同家族 CLI，保证 `node >= 24` 与可写 `worktrees_root` |
| **场景 B：本机控盘 + 自有 Linux SSH 算力机** | Windows/macOS 本机运行 Antigravity，编码与大并发跑在远端 Linux 工作站/GPU 机 | 参考 [远端 SSH 示例](./examples/user-config-remote-ssh.example.json)（`target_host: "gpu-box"` + `ssh_hosts`） | 本机与算力机事先配通 SSH 免密 + `known_hosts`；远端需 `node >= 24`、`python3`、`git` 与已登录 CLI；把非登录 `PATH`/`CODEX_HOME` 等填进 `ssh_hosts.<host>.env` |

1. **受信任用户层**（`~/.hufu/config.json`，另见完整字段参考 [user-config.example.json](./examples/user-config.example.json)）：存放个人 `profiles`、`workspace_bindings`、`tracker`、`runner.command` / `executors` / `ssh_hosts`、主机允许列表及可选 `telemetry.command` 探针。远端共用环境写在 `ssh_hosts.<host>.env`（不要按执行器复制），并写上 `worktrees_root`。`admission` 可省略，省略即自动使用安全默认。
2. **仓库声明层**（`<repo>/.hufu/config.json`，见 [examples/config.example.json](./examples/config.example.json)）：存放可共享的 `workflow.review_mode`、`budgets`、`hooks`。省略 `gc.allowed_ignored_dirs` 与 `hooks.handoff.max_bytes` 即跟随插件当前默认；只需追加忽略目录时写 `gc.extra_allowed_ignored_dirs`。示例里的 `tracker` 只在该仓库列入 `trusted_workspaces` 后生效。未列入时，仓内 `.hufu/config.json` 里的可执行命令、`tracker`、`gc.allowed_ignored_dirs`，以及静默 `auto_merge` / `gc.auto_delete` 会被剥离。本机授权写入未跟踪的 `.hufu/config.local.json`（建议先将 `.hufu/` 加入 `.gitignore`）：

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

### 3. 在 Antigravity 主对话下达拆票指令

```text
用虎符按 2 个并行 worktree 拆解本次改造（编码 claude，复核 codex），提交后自动推进并在左侧/右侧虎符面板观察进度。
```

主对话调用瘦身后的 `hufu_submit_ticket`（标题 + 分支）或一次提交一波的 `hufu_submit_wave`。省略的 `base_sha` 与 worktree 由控制面补齐，实际起派仍受 `host_probe` 与 Paced Burst 限制。后台完成「worktree 编码 → 异家族只读复核 → 合入 `main` → 安全清理 worktree」，不把大段 CLI 日志塞回主对话。`failed` 票用 `hufu_append_input(..., retry: true)` 重新入队。

---

## 适用边界：什么时候用「虎符」vs「轻量单线自循环」？

| 维度 | 轻量循环脚本 / 单线 Prompt 闭环 | 虎符 `hufu-AGY` |
|---|---|---|
| **典型场景** | 单需求、单分支、改几个文件的快速实现 | 真实工程仓多模块并行、多波次依赖、夜间批量跑 MR/PR |
| **模型与上下文** | 单模型直跑或单会话多轮返修 | 多模型并行 + 异家族复核 + 零 Token 副官（`.hufu/STATE.md` 增量同步） |
| **安全性与可观测** | 靠 Prompt 约束，并发易冲突或误动工作树 | SQLite 锁 worktree/目标分支 + 40 位 SHA 门禁 + 可视化看板 & 模型评分卡 |
| **建议** | 小活直接用轻量循环，省配置 | 并发 ≥ 2 条线、需要跨模型审查或无人值守自动合入时上虎符 |

---

## 环境自检

```bash
npm run doctor
npm run --silent doctor -- --json
npm run doctor -- --cwd <repo> --offline
```

`npm run doctor` 检查 Node.js 24 与 `node:sqlite`、`git`、配置分层、本机编码执行器与引擎实际审查池（非空的 `workflow.review_executors`，否则 `runner.review_executors`）、SSH 主机字面量与必填字段，以及插件目录和构建产物是否一致。Windows 上按 runner 的 `shell: false` 启动规则判断：普通 `.cmd` 会 `EINVAL`，不能算可用；能解开的 npm `.cmd` 垫片和 `.exe` 可以。`repo_dir` 允许空格，控制字符仍判失败。配置解析失败时只报告文件名、`SyntaxError` 和位置，不回显原文。插件目录尚未安装时该检查为警告。`npm run --silent doctor -- --json` 向 stdout 打印结构化结果，`--silent` 去掉 npm 横幅，输出可以直接解析。`--offline` 下诊断不做网络访问。模块地图见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

## 常用文档与协议

- [架构说明（0.2.11）](./docs/ARCHITECTURE.md)
- [Runner 与额度遥测接入协议](./docs/RUNNER-PROTOCOL.md)（自定义 CLI 模板 / 远端 Runner / `telemetry.command`）
- [Antigravity 参谋协作规则](./rules/AGENTS.md)
- [示例仓库配置](./examples/config.example.json)、[示例用户环境配置](./examples/user-config.example.json)、[本机示例](./examples/user-config-local.example.json) & [远端 SSH 示例](./examples/user-config-remote-ssh.example.json)
- [变更日志](./CHANGELOG.md)
- [贡献指南](./CONTRIBUTING.md) · [安全政策](./SECURITY.md)
- [MIT License](./LICENSE)
