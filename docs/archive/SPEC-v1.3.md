# `hufu-AGY` 最终施工规格正本（v1.3-LOCKED）

> **历史一期归档规格**：本文冻结的是一期设计边界（2026-11-27）。现行行为以当前代码与 [CHANGELOG.md](../../CHANGELOG.md) 为准。文中的执行器名称均为中性示例，不代表内置默认执行器。
>
> **状态**：已通过十问会诊 + `3/3` 三方独立异家族盲审（Google + OpenAI + xAI）并由项目负责人终审定稿  
> **日期**：2026-11-27  
> **硬预算**：`src/` 核心自研 TypeScript 代码严格 **`≤ 1,200 行`**（目标 ~1,000 行），**零运行时 npm 依赖**，Node `>= 24.0.0`（内置 `node:sqlite` WAL）。

---

## 一、产品边界与一期「坚决不做」清单

一期只解决两个核心痛点：**① 将执行尾气彻底隔离出 Antigravity 主对话窗并保障跨会话不断链；② 提供多并发、防双写、带 40 位 SHA 异家族双审门禁的单票无头闭环。**

### 一期明确不做（防范围膨胀硬红线）
1. **不做额度探针与额度监控大组件**（配额选择与 429 冷却完全复用外挂无头执行底座）。
2. **不做独立后台 Daemon / 端口 / Named Pipe / Unix Socket**（采纳 `2:1` 多数派：共享本机 SQLite WAL + 微秒级 `BEGIN IMMEDIATE` 短事务抢占）。
3. **不做真 Event Sourcing 投影重放**（改为 4 张规范化现态表 + 1 张同事务只追加 `audit_log`）。
4. **不做复合原子硬插话 `interrupt`**（仅保留 `append` 软追加 + 显式 `stop`；TS 不手写进程树强杀/Job Object/SSH 查杀，取消只调底座 `--cancel`）。
5. **不做 `--resume` 多厂商续接与回执错自动追问 ≤2 次**（统一无状态增量续跑；解析失败直接出异常卡留原产物）。
6. **不做 `lane` / `depends_on` 调度框架**（仅守 2 条不变量：同 `worktree` 单写、同 `target_branch` 单合入）。
7. **不做 GitLab + GitHub 双栈与 6 家 CLI 混战**（一期仅接 GitLab `glab`；固定 `coder-a/coder-b` 编码、`reviewer-a + reviewer-b` 异家族双审）。
8. **一期默认不开自动删目录/分支**（先出待清理清单 + 面板按钮触发安全清理，连续 14 天零误报再开自动）。
9. **不挂高频 `PreToolUse` / `PostToolUse` Hook**（仅挂低频 `SessionStart` + `Stop`）。
10. **不绑定任何第三方方法论 Skill**（任务卡仅提供可选 `skills` / `promptSnippets` 字符串数组挂点）。

---

## 二、目录结构与代码行数预算

```text
hufu-AGY/
├── plugin.json                 # Antigravity 原生插件清单（Mac + Windows 自动加载）
├── hooks.json                  # 仅 SessionStart + Stop（统一 node ./dist/hooks.mjs）
├── mcp_config.json             # 注册 hufu_agy stdio MCP Server
├── rules/AGENTS.md             # ≤8 行：参谋只发卡不盯执行，禁止二级传话蜂
├── src/
│   ├── types.ts      (~80 行)  # 共享类型 + 5 份 Adapter JSON 契约 + 40 位 SHA 校验
│   ├── store.ts      (~160 行) # node:sqlite WAL：4 现态表 + audit_log + claim 短事务 + why()
│   ├── engine.ts     (~280 行) # 单票状态机 + 2 条锁不变量 + append/stop + ask 无状态续跑 + 双预算 + MAX_HOPS=8 + 8 条安全清理谓词
│   ├── adapter.ts    (~140 行) # 3 个窄函数：dispatch / cancel / probe（含 429 透传、环境变量零信任脱敏）
│   ├── mcp-server.ts (~220 行) # 零依赖 stdio MCP Server（6 参谋工具 + 4 app-only 面板工具 + ui:// 资源）
│   ├── hooks.ts      (~45 行)  # SessionStart 读 ≤2KB STATE.md；Stop 仅 fs.statSync 体积提醒换窗
│   └── ui/panel.ts   (~175 行) # aux_pane 极简单页板（红待拍板一键 sendMessage / 绿待合入人类合入按钮 / 灰在飞 + 待清理区）
├── scripts/build.mjs           # 构建 dist/*.mjs 与单文件 dist/app.html（用户装插件零 npm install）
└── tests/                      # node --test 单测 + 强杀恢复/双窗并发/NTFS 软链安全夹具
```

- **总预算**：`src/` 目标 **`~1,100 行`**，CI / `npm run loc` 硬红线 **`≤ 1,200 行`**。

---

## 三、数据模型与并发单写架构（无 Daemon 极简方案）

### 3.1 数据库物理位置（防误删、防热更新丢数据）
- 优先落盘在 **`<git-common-dir>/hufu/hufu.sqlite`**（由 `git rev-parse --git-common-dir` 解析，主仓与所有 worktree 天然共享同一份状态库，且绝不随 worktree 删除或插件更新丢失）；非 Git 目录回退 `~/.hufu/w/<repo_hash>/hufu.sqlite`。
- 打开 `DatabaseSync` 立即执行：`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;`；`schema_version` 不匹配则拒绝启动并亮红牌，不做破坏性自动迁移。

### 3.2 四现态表 + 一审计表
1. `tickets`：`id, title, state, revision, host, worktree, branch, target_branch, base_sha, head_sha, reviewed_sha, author_family, mr_iid, mr_url, start_fails, review_fails, hops, pending_input_json, updated_at`
2. `dispatches`：`dispatch_id (PK), ticket_id, revision, role ('impl'|'review'), executor, family, host, state, remote_handle, exit_code, error_code, retry_after_at, receipt_path, created_at, finished_at`
3. `cards`：`id (PK), ticket_id, expected_revision, kind ('ask'|'error'|'cancel_uncertain'|'gc_blocked'), title, body, options_json, decision, decided_at`（裁决语句强制 `UPDATE cards SET decision=?, decided_at=? WHERE id=? AND decision IS NULL`，先写赢，防双窗/面板+参谋双消费！）
4. `gc_queue`：`ticket_id (PK), host, worktree, branch, state ('ready'|'blocked'|'deferred'|'done'), reason, attempts, updated_at`
5. `audit_log`：`seq (PK), ticket_id, dispatch_id, event_type, summary, payload_json, created_at`（与现态变更同事务写入，`hufu_why` 直接 `SELECT`）

### 3.3 微秒级短事务抢占铁律
- **`BEGIN IMMEDIATE` 与 `COMMIT` 之间严禁出现 `await`、`spawn` 或任何网络/SSH 调用！**
- 两条核心锁不变量：
  1. 同一 `worktree` 最多 1 张票处于 `launching | running | cancel_uncertain`；
  2. 同一 `target_branch` 最多 1 张票处于 `merging`。
- **关窗与重启对齐语义**：关闭最后一个 Antigravity 窗口后，桌面停止派新步，远端已接管的任务继续运行；下次任意窗口打开后的首次只读对齐，仅对「本地 PID 已死且无 exit receipt」的在飞 `dispatch_id` 调一次 `adapter.status(dispatch_id)`：`alive` 保持 `running` 不重派；`dead` 按回执迁移；`unknown`/断网转 `cancel_uncertain` 保留写锁亮红牌等人确认——**宁可卡死，绝不双写**。

---

## 四、状态机、安全边界与清理契约

### 4.1 编码 / 审查 / 合入硬规则
1. **异家族硬锁**：一期 `coder-a/coder-b` 专职编码，`reviewer-a + reviewer-b` 专职双审（若未来开放 `reviewer-b` 编码，审查集合自动收敛为 `{reviewer-a, reviewer-b} - {author_family}`，绝不补同家族）。
2. **零信任 Worker 环境**：派发 Worker 时剥离能 push 的 GitLab/GitHub Token，设置 `GIT_TERMINAL_PROMPT=0`、`GIT_SSH_COMMAND=false`、`ForwardAgent=no`；`spawn` 永远 `shell: false`；prompt/diff 全走文件传参。
3. **Clean Commit Gate 与审计真实性**：
   - 进 `reviewing` 前强验工作树干净且 `HEAD != base_sha`；审查结论强绑 `reviewed_sha === head_sha`（40 位小写 hex）并记录 `target_tip` 与 `merge_base`；
   - 审查进程若把工作树弄脏，该 `ReviewVerdict` 直接作废；
   - **合入权绝不给 LLM**：`hufu_approve_merge` 只作 `aux_pane` 的 `visibility: ["app"]` 人类专属按钮；点击瞬间实时重验 `HEAD === reviewed_sha`、`CI === success`（`unknown` 拒合）、且检查 `merge_base` 未被目标分支冲突改写；区分「平台已合入（`state=merged`）」与「合入版本确实过双审（`source_sha === reviewed_sha`）」。
4. **软追加 & 停止 & 脏树保留**：
   - `append` 追加进 `pending_input_json` 并递增 `revision`（立即作废旧版待合入资格），当前轮退出后优先消费再进 CI/审查；
   - `stop` 停止后续派发并可调用 `adapter.cancel(dispatch_id)`，返回 `unknown` 则置 `cancel_uncertain` 锁死该 worktree；
   - **绝不打 WIP commit / stash / `git clean`**：原地保留工作区与暂存区，下一轮无状态续跑 prompt 文件携带 `git status --porcelain` + 暂存/未暂存/未跟踪路径清单 + 人类裁决。
5. **预算与熔断**：`start_fails <= 3`（仅基础设施/起派失败计数，429 退避不扣）、`review_fails <= 2`（代码审查打回计数）、`hops <= 8`（跨轮累计，人工回答不清零）。

### 4.2 工作树安全清理（一期默认按钮触发，8 条铁谓词不可交换）
1. 票状态为 `merged`，且该 worktree 上无 `launching | running | cancel_uncertain`；
2. `git status --porcelain --untracked-files=all` 完全为空且 `git stash list` 为空；
3. 被忽略文件仅落在白名单（`.venv / node_modules / .direnv / __pycache__ / dist`），名单外存在本地忽略资料则停删；
4. `local HEAD == reviewed_sha`（40 位 hex）；
5. 外部 MR `state == merged` 且满足其一：① `mr.source_sha == reviewed_sha`；或 ② 不可变引用 `refs/merge-requests/<iid>/head` 证明 `merge-base --is-ancestor <local_head> FETCH_HEAD`（兼容 Squash/Rebase 与网页补丁；若网页有补提交则先标 `gc_blocked` 由人工确认「本地无独有数据仍回收」，且仍强守 1–4 与 6–8）；
6. 已知共享依赖路径先 `lstat`，符号链接/Windows Junction 只 `unlink`（遇 `EPERM`/`EISDIR` 回退 `rmdir`），绝不递归删除穿透共享目录；
7. 仅对该单路径执行 `git worktree remove <path>`（`shell: false`），**严禁全局 `git worktree prune`**；
8. 第 7 步退出码为 `0` 后才执行 `git branch -D <branch>`；NTFS 占用失败则记 `gc_deferred` 保留分支并露出锁定路径。

---

## 五、`adapter.ts` 最小解耦契约（引擎永不 `import 'node:child_process'`）

```ts
export type Sha40 = string; // /^[0-9a-f]{40}$/

export interface DispatchRequest {
  schema_version: 1;
  ticket_id: string;
  dispatch_id: string;        // 派发前落盘的唯一幂等键
  revision: number;
  host: string;               // 'local' | 远端别名
  worktree: string;
  branch: string;
  prompt_path: string;        // 强制文件传参，规避 Windows 8191 字节限制
  receipt_path: string;       // runner 落盘结构化回执路径
  executor: string;           // 'coder-a' | 'coder-b' | 'reviewer-a' | 'reviewer-b'
  role: 'impl' | 'review';
  author_family?: string;
  head_sha?: Sha40;           // role='review' 必填
}

export interface DispatchObservation {
  schema_version: 1;
  dispatch_id: string;
  remote: 'alive' | 'dead' | 'unknown';
  kind?: 'started' | 'ask' | 'done' | 'error';
  exit_code?: number | null;
  error_code?: 'QUOTA_FREEZE' | 'SPAWN_FAIL' | 'UNSUPPORTED' | 'CANCEL_UNKNOWN';
  retry_after_sec?: number;
  ask?: { title: string; text: string; options?: string[]; about: string };
  review?: { family: string; head_sha: Sha40; verdict: 'pass' | 'fail' | 'ask'; summary_path: string };
  summary?: string;           // ≤500 字，杜绝尾气回灌主对话
}

export interface TrackerSnapshot {
  schema_version: 1;
  project: string;
  iid: number;
  url: string;
  state: 'opened' | 'merged' | 'closed' | 'unknown';
  source_sha: Sha40 | null;
  result_sha: Sha40 | null;
  target_tip: Sha40 | null;
  ci_state: 'pending' | 'running' | 'success' | 'failed' | 'unknown';
  ci_head_sha: Sha40 | null;
}

export interface RunnerAdapter {
  start(req: DispatchRequest): Promise<DispatchObservation>;
  status(dispatchId: string, host: string): Promise<DispatchObservation>;
  cancel(dispatchId: string, host: string): Promise<{ remote: 'dead' | 'unknown' }>;
  probeTracker(project: string, iid: number): Promise<TrackerSnapshot>;
  inspectWorktree(host: string, worktree: string): Promise<{ clean: boolean; head_sha: Sha40 | null; stash_count: number; extra_ignored: string[]; status_text: string }>;
  removeWorktreeSafe(host: string, worktree: string, branch: string): Promise<{ removed: boolean; deferred?: boolean; error?: string }>;
}
```

---

## 六、MCP 工具面、Hooks 与 `aux_pane` 看板

1. **参谋 LLM 专用 6 工具**（零合入权、零删树权）：`hufu_board_summary`、`hufu_submit_ticket`、`hufu_append_input`、`hufu_answer_card`、`hufu_stop_ticket`、`hufu_why`。
2. **`aux_pane` 人类专属 app-only 工具**（`visibility: ["app"]`，模型不可见不可调用）：
   - `hufu_ui_poll`（纯读本机 SQLite `<5ms`，前端上一次返回后再定时串行轮询，隐藏即暂停）；
   - `hufu_ui_decide_card`（单事务幂等裁决）；
   - `hufu_ui_approve_merge`（实时重验 HEAD/CI/merge-base 后执行合入）；
   - `hufu_ui_gc_worktree`（执行 8 条谓词后清理单个工作树）。
3. **Hooks（`hooks.json` 仅 2 项，目标 `<150 ms`）**：
   - `SessionStart`：读取 `≤ 2 KB` 静态 `.hufu/STATE.md`（含红灯计数与简短路径）注入 `injectSteps`，**不打开 SQLite**；
   - `Stop`：仅执行 `fs.statSync(transcriptPath).size`，超过 `2 MB` 时用 `metadata.user_markdown` 弹一行温和换窗提醒，**不读文件内容**。

---

## 七、14 天真业务验收指标与硬止损线

- **开工硬止损**：Day 1 结束前 CLI 跑不通 1 张真票端到端闭环，或 `src/` 超出 `1,200 行`、或第 2 天无法通过「远端接单后强杀 MCP → 另一窗口重启确认不双写 + 双窗同时答同一张卡仅消费一次」验收，立即停建。
- **14 天试用只盯 3 个采用指标**：
  1. 每个工作日有几张真票主动用本插件驱动；
  2. 每天有几次被迫切回终端手工救场；
  3. 每天有几次执行日志回流污染主对话窗口。
