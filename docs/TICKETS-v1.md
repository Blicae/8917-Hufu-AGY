# `hufu-AGY` 一期施工票单（v1.3）

> **历史一期归档规格**：本票单只记录一期施工范围。现行行为以当前代码与 [CHANGELOG.md](../CHANGELOG.md) 为准。文中的执行器名称均为中性示例。
>
> **基线规格**：[docs/SPEC-v1.3.md](./SPEC-v1.3.md)（`src/` 核心 TS 严格 **`≤ 1,200 行`**，零运行时 npm 依赖，Node `>= 24.0.0`）  
> **编排波次**：`T0（地基契约） → Wave 1 并行 [T1, T2, T3]（零文件重叠） → Wave 2 集成 [T4]`  
> **审查纪律**：每张票实现与审查异家族分离（推荐编码 `coder-a`/`coder-b`，前端 `T3` 可用 `kimi`，双审固定 `reviewer-a + reviewer-b`），全票通过 `npm run typecheck && npm test && npm run loc` 方可合入。

---

## T0 · 地基契约与构建脚手架

- **依赖**：无（最先完成，锁定所有下游接口）
- **文件范围**：`src/types.ts`、`scripts/build.mjs`
- **行数预算**：`src/types.ts ≤ 80 行`（`scripts/` 不计入 `src/`）
- **任务要点**：
  1. 编写 `src/types.ts`：完整固化 `SPEC-v1.3.md §5` 中的 `Sha40` 校验工具、`DispatchRequest`、`DispatchObservation`、`TrackerSnapshot`、`RunnerAdapter`、4 现态表记录类型（`TicketRecord`、`DispatchRecord`、`CardRecord`、`GcRecord`）、`AuditRecord` 与配置结构 `HufuConfig`（含加载 `examples/config.example.json` 兼容格式与环境变量回退）。
  2. 编写 `scripts/build.mjs`：使用 `esbuild` 将 `src/mcp-server.ts`、`src/hooks.ts` 打包为 Node 24 ESM 零依赖产物 `dist/mcp-server.mjs` 与 `dist/hooks.mjs`，并将 `src/ui/panel.ts` 与 `@modelcontextprotocol/ext-apps` 打包为严格 CSP 兼容的单文件内联 `dist/app.html`（无任何外链资源）。
  3. **外部无头底座前置补丁（仓外同步约 40 行）**：对接外部无头 runner 前，核验远端主机 `loginctl enable-linger` 生效，补齐 runner `cancel` 退出等待（返回 `{ dispatch_id, remote: "dead" | "unknown" }`）及 `status --json` 归一化三态（`remote: "alive" | "dead" | "unknown"`）。
- **完成判据**：
  - `npm install` 后 `npm run typecheck && npm run loc` 通过；
  - `scripts/build.mjs` 存在入口占位时能正常构建出 `dist/` 产物。

---

## Wave 1（三路完全无文件冲突，可并行直派）

### T1 · SQLite 状态存储与单票状态机引擎

- **依赖**：`T0`
- **文件范围**：`src/store.ts`、`src/engine.ts`、`tests/store-engine.test.ts`
- **行数预算**：`src/store.ts ≤ 160 行` + `src/engine.ts ≤ 280 行`（合计 `≤ 440 行`）
- **红线约束**：
  - `src/engine.ts` **严禁 `import 'node:child_process'`**（所有外部进程操作只通过注入的 `RunnerAdapter`）；
  - `BEGIN IMMEDIATE` 与 `COMMIT` 之间**严禁出现 `await`、`spawn` 或网络调用**；
  - 绝不执行 `WIP commit` / `git stash` / `git clean`。
- **任务要点**：
  1. `src/store.ts`：
     - 解析数据库路径：优先 `<git-common-dir>/hufu/hufu.sqlite`，非 Git 目录回退 `~/.hufu/w/<repo_hash>/hufu.sqlite`；
     - 打开 `node:sqlite` `DatabaseSync` 后立即设置 `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;`；校验 `schema_version`，不匹配直接抛错不自动破坏性迁移；
     - 建表 `tickets`、`dispatches`、`cards`、`gc_queue`、`audit_log`；提供短事务 `claimWorktreeDispatch`、`claimBranchMerge`、原子幂等 `decideCard`（`UPDATE cards SET decision=?, decided_at=? WHERE id=? AND decision IS NULL`）、以及 `why(ticketId)` 审计查询。
  2. `src/engine.ts`：
     - 实现单票状态机：`queued → launching → running → reviewing → ready_to_merge → merging → merged`，以及 `waiting_human`、`stopped`、`cancel_uncertain`、`failed`；
     - 守住 2 条锁不变量（同 `worktree` 单活跃写、同 `target_branch` 单合入）；
     - 异家族双审锁定：一期 `coder-a/coder-b` 编码，`reviewer-a + reviewer-b` 双审（禁止同家族互审）；
     - Clean Commit Gate（进审前验净树且 `HEAD !== base_sha`；审查弄脏工作树则该 `ReviewVerdict` 直接作废）；
     - `append` 软追加（写入 `pending_input_json` 并递增 `revision`，立刻作废旧待合入态）；`stop` 停止后续派发并调 `adapter.cancel`，返回 `unknown` 则置 `cancel_uncertain` 锁住 worktree；
     - 双预算与熔断：`start_fails <= 3`（429 退避不扣）、`review_fails <= 2`、`hops <= 8`（人工回答不清零）；
     - 重启对齐 `reconcileOnBoot()`：仅对在飞且无终态回执的 `dispatch_id` 调一次 `adapter.status`（`alive` 维持、`dead` 按回执迁移、`unknown` 进 `cancel_uncertain`）；
     - 人类专属 `approveMerge()`（实时重验 `HEAD === reviewed_sha`、`CI === success`、`merge_base` 未被改写、`source_sha === reviewed_sha`）与 8 条工作树安全清理前置编排 `gcWorktree()`。
  3. `tests/store-engine.test.ts`：使用 `node --test` + 内存/临时 SQLite + Mock `RunnerAdapter`，必含：
     - **必过硬验收 ①**：远端已接单后模拟强杀进程，重新实例化 Store + Engine 调 `reconcileOnBoot()`，确认 `alive` 不双写、`unknown` 锁死该 worktree 拒派新任务；
     - **必过硬验收 ②**：双独立 SQLite 连接并发裁决同一张 `card.id`，确认严格只有一方返回已消费、另一方返回幂等冲突且状态不双推进；
     - 审查脏树作废、429 不扣启动预算、`append` 递增 `revision` 作废旧合入资格、同 worktree / 同 target_branch 互斥。

---

### T2 · 外挂无头 Runner 适配器与安全工作树清理

- **依赖**：`T0`
- **文件范围**：`src/adapter.ts`、`tests/adapter-gc.test.ts`
- **行数预算**：`src/adapter.ts ≤ 140 行`
- **红线约束**：
  - 所有子进程调用强制 `spawn(..., { shell: false })`；
  - prompt / diff 强制通过文件传参，严禁拼接长命令行参数；
  - 严禁调用全局 `git worktree prune`；严禁对符号链接 / Windows Junction 递归删除。
- **任务要点**：
  1. `src/adapter.ts`：实现 `RunnerAdapter` 接口：
     - `start(req)` / `status(dispatchId, host)` / `cancel(dispatchId, host)`：按配置调用外部无头 runner CLI，读取 `receipt_path` 结构化 JSON 并归一化 `DispatchObservation`（含透传 `QUOTA_FREEZE` 与 `retry_after_sec`）；派发环境强制剥离 GitLab/GitHub 推送凭据并注入 `GIT_TERMINAL_PROMPT=0`、`GIT_SSH_COMMAND=false`、`ForwardAgent=no`；
     - `probeTracker(project, iid)`：调用 `glab` 只读获取 MR 与 Pipeline 状态，显式区分 `source_sha`、`result_sha`、`target_tip`、`ci_state`、`ci_head_sha`；
     - `inspectWorktree(host, worktree)`：检查 `git status --porcelain --untracked-files=all`、`git rev-parse HEAD`、`git stash list` 以及白名单外（`.venv / node_modules / .direnv / __pycache__ / dist`）的 ignored 路径；
     - `removeWorktreeSafe(host, worktree, branch)`：落实 `SPEC-v1.3.md §4.2` 第 6–8 条——对已知共享依赖路径先 `lstat`，符号链接/Windows Junction 只 `unlink`（遇 `EPERM`/`EISDIR` 回退 `rmdir`）防穿透；仅执行单路径 `git worktree remove <path>`；退出码 `0` 后再 `git branch -D <branch>`；遇 NTFS 文件锁定返回 `{ removed: false, deferred: true, error }` 并保留分支。
  2. `tests/adapter-gc.test.ts`：在临时目录创建真实 Git 仓与 worktree：
     - 验证环境变量脱敏与 `shell: false` 路径含空格/特殊字符安全；
     - 验证白名单外 ignored 文件被 `inspectWorktree` 检出并阻断清理；
     - 验证外部目标目录挂接符号链接（Windows 用 Junction / Symlink）时，`removeWorktreeSafe` 只解除链接、**目标目录及内部哨兵文件 100% 完好无损**；
     - 验证 `glab` JSON 解析夹具准确区分 Squash/Rebase 后的 `source_sha` 与 `result_sha`。

---

### T3 · 低频 Hooks 与 `aux_pane` 极简单页看板

- **依赖**：`T0`
- **文件范围**：`src/hooks.ts`、`src/ui/panel.ts`、`tests/hooks.test.ts`
- **行数预算**：`src/hooks.ts ≤ 45 行` + `src/ui/panel.ts ≤ 175 行`（合计 `≤ 220 行`）
- **红线约束**：
  - `hooks.ts` **绝不导入 `node:sqlite`**，单次执行 `< 150 ms`；
  - `panel.ts` **严格遵守默认 CSP**（零外链脚本/字体、`fetch` 或 WebSocket），所有数据只通过 `app.callServerTool()` 走 MCP 通道；
  - **串行单飞轮询**：必须等上一次 `hufu_ui_poll` 返回后才安排下一次 `setTimeout`，`document.hidden` 时立即暂停（遵守 AGY 单 App 4 并发上限）。
- **任务要点**：
  1. `src/hooks.ts`：
     - 根据 CLI 参数或 stdin JSON 区分 `SessionStart` 与 `Stop`；
     - `SessionStart`：读取当前项目 `.hufu/STATE.md`（超 `2 KB` 硬截断并附提示），格式化为极简 `injectSteps` 输出，文件不存在时静默通过；
     - `Stop`：仅执行 `fs.statSync(transcriptPath).size`，超过 `2 * 1024 * 1024` 字节时输出一行温和 `metadata.user_markdown` 建议换新窗，绝不读取日志正文。
  2. `src/ui/panel.ts`：
     - 基于 `@modelcontextprotocol/ext-apps` 构建紧凑三区单页板：
       - 🔴 **待拍板区**：展示阻塞卡（`ask` / `error` / `cancel_uncertain` / `gc_blocked`），提供快捷选项按钮调 `hufu_ui_decide_card` 及「送参谋讨论」按钮调 `app.sendMessage()`；
       - 🟢 **待合入区**：展示已过异家族双审 + CI 绿灯的票，显示 `reviewed_sha`（前 8 位）与 MR 链接，仅人类点击后调 `hufu_ui_approve_merge`；
       - ⚪ **在飞进度 + 待清理区**：展示在飞票状态/跳数，以及 `gc_queue` 中待清理工作树按钮（调 `hufu_ui_gc_worktree`，展示锁定/阻断原因）。
     - 内联轻 CSS（支持宿主亮/暗变量，无需任何第三方 UI 库）。
  3. `tests/hooks.test.ts`：
     - 实测 `SessionStart` 缺失文件、正常文件、超 2KB 截断 3 种用例；
     - 实测 `Stop` 小于 2MB 静默、大于 2MB 触发温和提醒，并断言执行耗时与零正文读取。

---

## Wave 2（集成联调与端到端真机验收）

### T4 · 零依赖 stdio MCP Server、插件清单与真机闭环验收

- **依赖**：`T1`、`T2`、`T3`
- **文件范围**：`src/mcp-server.ts`、`plugin.json`、`hooks.json`、`mcp_config.json`、`rules/AGENTS.md`、`tests/mcp-e2e.test.ts`
- **行数预算**：`src/mcp-server.ts ≤ 220 行`（汇总全仓 `src/` 必须 **`≤ 1,200 行`**）
- **红线约束**：
  - MCP Server 零第三方 SDK，手写极简 stdio JSON-RPC 2.0 协议帧；
  - **`tools/list` 对 LLM 参谋仅暴露 6 个工具**，严禁把 `hufu_ui_approve_merge` / `hufu_ui_gc_worktree` / `hufu_ui_decide_card` / `hufu_ui_poll` 暴露给 LLM（严格设置 `_meta.ui.visibility: ["app"]` 并在服务端校验权限边界）。
- **任务要点**：
  1. `src/mcp-server.ts`：
     - 实现 MCP `initialize`、`tools/list`、`tools/call`、`resources/list`、`resources/read`；
     - 参谋 6 工具：`hufu_board_summary`、`hufu_submit_ticket`、`hufu_append_input`、`hufu_answer_card`、`hufu_stop_ticket`、`hufu_why`；
     - 面板 4 app-only 工具：`hufu_ui_poll`（纯读本地 SQLite `< 5 ms`）、`hufu_ui_decide_card`、`hufu_ui_approve_merge`、`hufu_ui_gc_worktree`；
     - `ui://hufu/panel` 资源提供 `dist/app.html`（MIME `text/html;profile=mcp-app`）；
     - 状态变化后原子刷新 `.hufu/STATE.md`（严格 `≤ 2 KB`）。
  2. 编写 Antigravity 原生插件清单：`plugin.json`、`hooks.json`（仅 `SessionStart` + `Stop`，执行 `node ./dist/hooks.mjs`）、`mcp_config.json`（启动 `node ./dist/mcp-server.mjs`）、`rules/AGENTS.md`（`≤ 8 行` 极简参谋纪律）。
  3. `tests/mcp-e2e.test.ts`：
     - 启动真实 `node dist/mcp-server.mjs` 子进程，通过 stdio JSON-RPC 验证：
       - 工具隔离检查（6 参谋工具 + 4 app-only 工具元数据完整）；
       - 完整闭环：提交票 → 模拟推进与卡点问答 → `hufu_why` 查因果 → 面板合入 → 安全清理 → `STATE.md` 体积 `≤ 2 KB`；
     - 跑全套检查：`npm run typecheck && npm run build && npm test && npm run loc`。
  4. **真机验收（上线前最后一道门）**：
     - 将编译产物安装至本机 Antigravity 插件目录，打开 `aux_pane` 验证三区看板与 `sendMessage`；
     - 用真实业务仓库跑通 **① 1 张真票端到端闭环 ② 远端接单后强杀 MCP 重启确认不双写 ③ 双窗并发答同一张卡仅消费一次**，进入 14 天真业务指标观察期。
