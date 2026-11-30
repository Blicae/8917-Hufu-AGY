# 虎符架构（0.2.11）

当前代码的控制面与执行面地图。运行时 `dependencies` 为 0，产物由 Node.js 24 直接执行，没有常驻监听端口。本文件描述 0.2.11 的模块边界；`package.json` 与 `plugin.json` 的版本字段仍为 `0.2.10`，发布时再一起改号。

```mermaid
flowchart LR
  chat[Antigravity 主对话] --> mcp[mcp-server.mjs]
  panel[只读面板 app.html] --> mcp
  mcp --> engine[Engine]
  mcp --> admit[Admission]
  engine --> store[(SQLite WAL)]
  engine --> adapter[adapter]
  adapter --> local[local-runner]
  adapter --> ssh[ssh-runner]
  ssh --> worker[remote-worker.py]
  worker --> fin[finalizeRawResult]
  hooks[hooks.mjs] --> state[".hufu/STATE.md"]
  watch["hooks.mjs watch"] --> store
```

## MCP 控制面与只读面板

`src/mcp-server.ts` 构建为 `dist/mcp-server.mjs`。`mcp_config.json` 用 `node` 拉起它，走 stdio，不监听端口。

主对话调用的工具负责写入与推进：`hufu_submit_ticket`、`hufu_submit_wave`、`hufu_append_input`、`hufu_answer_card`、`hufu_reconcile`、`hufu_gc_prune` 等。配置通过 `loadConfigWithSig()` 分层加载，`configSignature()` 变化时热更新。

面板资源是 `ui://hufu/panel`（`src/ui/panel.ts` 打成 `dist/app.html`）。四个页签是总览、战报、评分、策略。面板只调用三个只读工具：

- `hufu_ui_poll`：按活跃状态节流轮询，隐藏标签页暂停
- `hufu_ui_ticket_detail`：票据与 MR/CI 详情
- `hufu_ui_doc_preview`：脱敏预览 `STATE.md` / HANDOFF

面板不提交、不合入、不删除。右侧面板锁定当前项目；左侧全局看板只读切换项目。每个仓库一个上下文，状态库在 `<git-common-dir>/hufu/hufu.sqlite`。`roots/list_changed` 时跟随工作区。

## Engine、Store、Admission、Token Ledger

`src/engine.ts` 管票据生命周期、波次 DAG、异家族审查、40 位 `HEAD SHA`、起派 / 返修 / 总跳数预算，以及额度冻结。它通过 `src/adapter.ts` 调用本机或 SSH runner，不直接拉起 CLI。

`src/store.ts` 使用 `node:sqlite` 的 `DatabaseSync`，打开时设置 `journal_mode=WAL`、`busy_timeout=5000`、`synchronous=NORMAL`。写入放在短同步事务里。`meta.schema_version` 现为 `5`。`resolveDbPath()` 拒绝把库放进可删除的 worktree 或插件目录。

`src/admission.ts` 的 `evaluateAdmission()` 由 MCP 服务在新的 start 之前调用。本机用 `host_probe`，远端用 `ssh-runner` 的 `host-probe`。绿区按 Paced Burst 小批放行，黄区只在没有在途任务时滴一单，红区暂停新的 start 且不把票据判失败。省略 `admission` 即用内置默认。额度遥测仍是另一道门。

`src/token-ledger.ts` 的 `extractCliUsage()` 解析 Claude、Codex、Gemini、OpenAI 兼容与 Grok 输出。确认不了的用量保持 `null`。本机 runner 在写回执前调用它；远端则在 `finalizeRawResult()` 里调用。Engine 的 `finishDispatch()` 把 `input_tokens`、`output_tokens`、`cache_read_tokens`、`duration_ms` 写进 `dispatches`。评分页读这些列。`appendLedgerEntry()` 是调用方自备路径的 JSONL 追加账本，只追加、不改旧行，不在引擎热路径上。

## local-runner、ssh-runner、哑执行器与 finalizeRawResult

`runner.command` 为 `builtin` 且主机是 `local` 时，适配器执行 `dist/local-runner.mjs`。预设是 `claude`、`codex`、`gemini`、`grok`、`pi`。子进程一律 `shell: false`、`windowsHide: true`。Windows 上的 npm `.cmd` 垫片解析成 `node <entry>`，不经过 `cmd.exe`。Verdict、429 与 Token 在 TypeScript 里收口。

目标主机落在 `runner.ssh_hosts` 时，适配器执行 `dist/ssh-runner.mjs`。SSH 参数固定带 `BatchMode=yes`、`StrictHostKeyChecking=yes`，同样 `shell: false`、`windowsHide: true`。启动载荷走 stdin 上的一段 JSON。`ssh_host`（缺省则用别名）若以 `-` 开头或含 CR/LF/NUL，runner 拒绝连接。`repo_dir` 作为 `git -C` 的一个参数交给哑执行器，路径中间的空格保留。

`src/remote-worker.py` 是哑执行器：按控制面给的 argv 拉起 CLI，采集 stdout、stderr、退出码和 `HEAD`，并执行 `host-probe`、`resolve-ref`、`ensure-worktree`、merge、gc 这些 git 操作。它不解释 Verdict，不算 Token，不把 `env` 写进 `state.json`。原始结果写成 `hufu_raw_result: true`。

`finalizeRawResult()`（`src/ssh-runner.ts`）把这份原始结果收成 `DispatchObservation`：启动失败、取消、超时、stderr 尾部的 429、审查 Verdict 与 40 位 SHA、实现票的 HEAD、以及 `extractCliUsage()` 的用量。远端用随载荷下发的 `finalize.mjs` 执行 `ssh-runner --finalize-raw`；控制面若仍收到 `hufu_raw_result`，会再收口一次。规则只活在 TypeScript 里。

## Hooks 与 `hooks.mjs watch` 零 Token 唤醒

`src/hooks.ts` 构建为 `dist/hooks.mjs`。`hooks.json` 只挂 `SessionStart`、`PreInvocation`、`Stop`，向主对话注入截断后的 `.hufu/STATE.md` 增量。`HUFU_DISABLE_HOOKS=1` 或 `HUFU_WORKER=1` 时直接返回，避免 worker 再套一层钩子。

发完波次后可以把 `node dist/hooks.mjs watch --cwd <repo>` 挂成后台任务（`src/watch.ts`）。它只读同一份 SQLite：出现新卡片、票据进入提醒态，或在途任务全部闲下来时，打印一行 `[hufu-watch] WAKEUP` 并以 0 退出，把主会话叫醒。默认间隔 3 秒，超时 3600 秒。库锁忙时吞掉错误，等到截止再退出。模型不轮询看板。

## 配置分层

`loadConfigWithSig()` 按四层合并：`~/.hufu/config.json`（或 `HUFU_USER_CONFIG`）、仓库 `.hufu/config.json`、未跟踪的 `.hufu/config.local.json`、`HUFU_CONFIG`。未列入 `trusted_workspaces` 的仓库层会被剥掉可执行命令、`ssh_hosts`、`auto_merge` 与 `gc.auto_delete`。字段表见 [RUNNER-PROTOCOL.md](./RUNNER-PROTOCOL.md)。

`npm run doctor`（`scripts/doctor.ts`）读的就是这一层结果，并检查 Node 24、`node:sqlite`、`git`、本机编码池与引擎实际审查池、SSH 字面量与必填字段，以及插件目录一致性。审查池取非空的 `workflow.review_executors`，否则取 `runner.review_executors`。本机命令按 local-runner 的 `shell: false` 规则判断：Windows 上普通 `.cmd`/`.bat` 会 `EINVAL`，只有 `.exe` 和能解开成 `node <entry>` 的 npm `.cmd` 垫片算可达。SSH 目标拒绝前导 `-`、空白和控制字符；`repo_dir` 允许空格，仍拒绝控制字符。JSON 解析失败时诊断只保留文件名、`SyntaxError` 和位置，不回显原文。诊断不调用 `ssh`。
