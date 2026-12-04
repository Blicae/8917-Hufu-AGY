# 虎符架构（0.2.16）

本文件描述当前代码的控制面、执行面、持久化与纯函数算法边界。架构是 **100% 纯 TypeScript**：控制面由 Node.js 24 直接执行，运行时 `dependencies` 为 0；远端只跑打包后的 `dist/remote-worker.mjs`（Node >= 20，零 Python、零运行时依赖）。不启动独立 Daemon，不监听常驻端口。运行边界按 `core / sandbox-ui / agy-bridge` 三层划分，并由 [arch-boundary.test.ts](../tests/arch-boundary.test.ts) 静态固化成会红的门禁。

```mermaid
flowchart LR
  chat[Antigravity 主对话] --> mcp[mcp-server.mjs]
  panel[纯只读面板 app.html] --> mcp
  hooks[hooks.mjs 生命周期 Hook] --> notify[milestone 增量通知]
  hooks --> counsel[hooks.ts 参谋陪伴锚]
  counsel --> prefs[(私有默契观察)]
  watch[hooks.mjs watch / autopilot] --> store[(SQLite WAL)]
  mcp --> engine[Engine + Gates + Routing]
  mcp --> admission[Admission]
  engine --> store
  engine --> slots[Golden Slots]
  engine --> capsules[Capsules + DSSE]
  engine --> score[Scorecard + Route Rank]
  engine --> adapter[Runner Adapter]
  adapter --> local[local-runner.mjs]
  adapter --> ssh[ssh-runner.mjs]
  ssh --> worker[remote-worker.mjs]
  local --> ledger[Token Ledger]
  worker --> finalize[finalizeRawResult]
  mcp --> telemetry[Built-in Orca Telemetry]
```

## 三层运行边界（core / sandbox-ui / agy-bridge）

`0.2.16` 把运行边界从文档约定变成静态契约：`tests/arch-boundary.test.ts` 用 TypeScript 编译器 AST（不用正则）解析 `src` 下全部 `.ts` 的导入边，只把编译后仍然存在的边计入运行时闭包，正确区分 `import type`、全 `type` 具名导入与类型位置的 `typeof import(...)` 这三类编译期擦除边，再按四条规则验收。带插值的动态导入、`createRequire` / `getBuiltinModule` 这类无法静态证明的加载方式一律 fail-closed 判违规；注释与字符串里的导入文本不会被误判成边。

| 层 | 职责 | 允许的依赖方向 |
|---|---|---|
| **core** | 领域、存储、门禁、路由、执行底座与控制面业务模块 | 只依赖 core 自身；零 `src/hooks.ts`、零 `src/ui/**` |
| **sandbox-ui** | 浏览器沙盘 `src/ui/**`，纯只读渲染 | 运行时只依赖 `src/ui/**` 与构建期 devDependencies 裸包；对服务端只允许纯类型导入 |
| **agy-bridge** | 宿主接线与入口聚合 | 单向依赖 core；core 不反向导入 |

**core**（领域与执行内核）当前真实模块：

- 领域与配置：`types.ts`、`config.ts`、`workspace.ts`、`env.ts`、`runbook.ts`；
- 存储与账本：`store.ts`（`node:sqlite`）、`scorecard.ts`、`token-ledger.ts`、`ledger-tiering.ts`、`runs-gc.ts`；
- 引擎、门禁与路由：`engine.ts`、`engine-merge.ts`、`sync-dispatch.ts`、`routing.ts`、`routing-health.ts`（W1 新拆）、`route-rank.ts`、`review-prompt.ts`、`verify-gate.ts`、`verify-patch.ts`（W1 新拆）、`verify-counts.ts`、`guardrails.ts`、`capsules.ts`、`capsules-crypto.ts`、`slots.ts`、`admission.ts`、`submit-validate.ts`（W1 新拆）；
- 执行底座：`adapter.ts`、`adapter-tracker.ts`、`runner-shared.ts`、`shared-deps.ts`、`win-shim.ts`、`local-runner.ts`、`ssh-runner.ts`、`remote-worker.ts`、`remote-finalize.ts`、`cli-usage.ts`；
- 控制面业务（不含宿主协议胶水）：`mcp-submit.ts`、`mcp-cards.ts`、`mcp-reconcile.ts`、`mcp-snapshot.ts`、`mcp-bulletin.ts`、`snapshot-views.ts`、`mcp-drift.ts`、`tracker-sync.ts`、`mr-autopublish.ts`、`orca-telemetry.ts`；
- 会话、交接与值守：`handoff.ts`、`session-health.ts`（W1 新拆）、`transcript-scan.ts`（W1 新拆）、`hooks-notify.ts`、`watch.ts`、`init-scaffold.ts`。

**sandbox-ui** 由 `src/ui/panel.ts`（打包入口）、`panel-actions.ts`（W1 新拆）、`views.ts`、`views-board.ts`（W1 新拆）、`views-tabs.ts`、`panorama.ts`、`wizard.ts` 与 `panel.css` 组成。面板入口的运行时闭包恰好等于 `src/ui/**`：零 `node:*` 运行时导入，零 `require` / `createRequire` / `getBuiltinModule` / `process` 值引用（按 AST 值位置判定，注释与字符串不算）；对服务端只有 `src/types.ts` 与 `src/mcp-bulletin.ts` 的纯类型导入；唯一裸包 `@modelcontextprotocol/ext-apps` 来自 devDependencies，与 `scripts/build.ts` 的 `platform: 'browser'` + `format: 'iife'` 单文件打包契约一致。

**agy-bridge** 只有三个薄接线入口：`mcp-server.ts`（MCP stdio 入口）、`hooks.ts`（`SessionStart` / `PreInvocation` / `Stop` 生命周期，以及 `watch` / `autopilot` / `init` / `doctor` 一次性命令）、`autopilot.ts`（无人值守驱动）。入口之间可以互相聚合（如 `mcp-server.ts` 拉起 `autopilot.ts`），但 core 永不反向导入这三者。

远端执行面是 core 内部的第二道边界：从 `src/remote-worker.ts` 出发的传递运行时闭包零 `node:sqlite` 运行时导入、零 `src/store.ts`、零 `src/ui/**`、零 `src/mcp-*`、零裸包（远端没有 `node_modules`），也不把 `src/` 之外的宿主脚本拖进远端包，因此远端仍只需 Node >= 20 的单文件 ESM。类型位置的 `node:sqlite`（`import type` / `typeof import`）编译后被擦除，不计入违规；无替换模板字面量的动态导入照样计入闭包，无法静态解析的动态导入与模块加载器绕行按 fail-closed 判违规。

### 为 `hufud` / `npx hufu` 预留的解耦面

- **core 与宿主无关**：core 不 import 宿主接线层与沙盘，独立本地进程 `hufud` 可直接复用存储、引擎、门禁、路由与执行底座，不必先拉起编辑器宿主；
- **sandbox-ui 可整体搬用**：沙盘运行时闭包封闭在 `src/ui/**` 内，服务端只以类型形式出现，`npx hufu` 全屏看板可原样复用同一份沙盘代码，只需替换取数通道（当前只读 `hufu_ui_poll`、`hufu_ui_ticket_detail`、`hufu_ui_doc_preview`）；
- **agy-bridge 是唯一要换的面**：把 stdio MCP 与 Hook 入口换成独立进程的入口与传输即可，core 与 sandbox-ui 不动；
- **边界不靠自觉**：规则 A（沙盘）、规则 B（远端 Worker 闭包）、规则 C（core 不反向依赖 `hooks.ts` 与 `src/ui/**`）与规则 D（W1 瘦身后的 6 个核心文件与 7 个新拆子模块全部 `<= 650` 行）把上述解耦面变成会红的门禁。

## 永久四级领域模型

虎符以 **`State → Plan → Stream → Ticket`** 为永久领域模型，横向以 **`Wave`** 表示执行节拍，而不是另起一套聊天任务模型：

| 层级 / 横轴 | 职责 | 当前落地 |
|---|---|---|
| **State** | 某一时点的目标、进度、异常与发版事实快照 | `.hufu/STATE.md` 增量锚点、SQLite 快照与只读看板 |
| **Plan** | 用户已定案的完整目标与范围 | `campaign_plan`、目标分支、发版态势和整盘依赖 |
| **Stream** | Plan 下的一条计划路线，可对应 Milestone / MR | `stream_id`、`stream:*` 标签与可选远端同步 |
| **Ticket** | 最小执行单元，绑定写集、验证、审查与提交 | `tickets`、`depends_on`、`allowed_files`、`verify_commands` |
| **Wave** | Ticket 的先后与并行节拍 | `wave`、DAG 解锁、同波写集冲突检查 |

可执行 Plan 与票据存于 `<git-common-dir>/hufu/hufu.sqlite`（`meta.schema_version=5`），升级自动迁移，无需删库。GitHub / GitLab 首次立项由用户选择 `bound_plan`、`bound_mr` 或 `local_only`；只有明确确认后才执行远端同步。

**看板看过程，主会话只收里程碑与真裁决。** `hooks.notify_mode` 默认 `milestone`，普通轮次不注入过程文本；主会话用 `hufu_board_summary({ compact: true })` 做大盘口检，不轮询后台 Worker。

## MCP 控制面与纯只读面板

`src/mcp-server.ts` 构建为 `dist/mcp-server.mjs`，由 `mcp_config.json` 通过 Node 以 stdio 拉起。控制面按职责拆分为：

- `mcp-submit.ts`：单票、整波 DAG、四层计划路线、黄金插槽与补充输入；
- `mcp-cards.ts`：真问询、复核封顶、冲突与清理异常裁决；
- `mcp-reconcile.ts`：在途推进、合入、核销、清理与自动发布；
- `mcp-snapshot.ts` / `snapshot-views.ts` / `mcp-bulletin.ts`：紧凑看板快照、运行态投影、里程碑、评分与脱敏汇总；
- `mcp-drift.ts` / `workspace.ts` / `tracker-sync.ts` / `mr-autopublish.ts`：三方版本漂移检测、多工作区隔离、Origin 识别与可选远端绑定 / 自动发布。

`loadConfigWithSig()` 分层加载配置，`configSignature()` 变化时热更新。票据生命周期由 `engine.ts` / `engine-merge.ts` / `sync-dispatch.ts` 管理，越界、净室校验、零 Shell 声明式护栏、合入与清理由 `verify-gate.ts`、`guardrails.ts`、`shared-deps.ts`、`runs-gc.ts` 等模块执行硬门禁。

面板资源为 `ui://hufu/panel`，由 `src/ui/panel.ts`、`views.ts`、`views-tabs.ts`、`panorama.ts` 与 `wizard.ts` 打成单文件 `dist/app.html`。V16 纯只读游戏化看板有五个页签：**总览、计划书、战报、评分、策略**。宽屏左侧为自由拖拽/缩放的波次沙盘（`PLAN` 外框 + 波次机箱 + 卡片原地展开与完整依赖链金线高亮），右侧收敛任务进度双层晶格矩阵（本机蓝框 / 远端橙框，点击直跳定位左画板卡片）、运行中任务、STAGE HUD 路线推进、可折叠与可缩放计划书、日期分组左轴时间刻度战报、默认展开四维评分卡及无 Orca 强绑定的原生 CLI 策略页；没有提交、合入或删除按钮，仅调用 `hufu_ui_poll`、`hufu_ui_ticket_detail`、`hufu_ui_doc_preview`。

参谋三态都停在只读面：**发散**给出路径；**Battle Map 发车沙盘**是 30 秒发车向导与计划书预览，只复制立项口令；**执行**先给结论。向导不写仓库。

每个仓库使用独立数据库与上下文；右侧面板锁定当前项目，左侧全局看板只读切换工作区。未绑定工作区返回显式 `unbound`；`roots/list_changed` 跟随工作区。`~/.hufu/ui-token` 持久化面板令牌，`token_stale` 时重读资源恢复连接。

## 执行、门禁与证据链

### Engine、Store 与 Admission

`engine.ts` 管票据状态机、波次 DAG、异家族审查、40 位 `HEAD SHA`、起派 / 返修 / 总跳数预算与额度冻结。`store.ts` 使用 Node 24 内置 `node:sqlite`，开启 WAL、`busy_timeout=5000`、`synchronous=NORMAL`；写入使用短同步事务，事务内不执行进程或网络调用。`resolveDbPath()` 拒绝把运行库放进可删除的 worktree 或插件目录。

`admission.ts` 在新 start 前执行 `host_probe`：绿区按 Paced Burst 小批放行，黄区限流，红区暂停新派发而不把票据误判为模型失败。`adapter.ts` 是执行底座边界，本机与远端共用检查、取消、合入和清理协议。

### 多战役存储：`schema_version = 5` 幂等建表与 `ensureColumn` 无损热升级

`store.ts` 的建库与升级全部落在同一个 `BEGIN IMMEDIATE` 事务里，策略只有「加表、加列、不改写既有行」：

1. 打开既有库时先读 `meta.schema_version`，只接受 `1..5`，其它值直接抛 `schema_version mismatch`，不猜也不静默降级；
2. 用 `CREATE TABLE IF NOT EXISTS` 幂等建 `meta` / `tickets` / `dispatches` / `cards` / `gc_queue` / `audit_log`，并 `INSERT OR IGNORE` 写入 `schema_version=5`；
3. `ensureColumn()` 只做 `ALTER TABLE ... ADD COLUMN`，列名与声明只来自本文件字面量（拒绝外部字符串），且不改 `schema_version`；`tickets.stream_id` 缺失时从既有 `tags_json` 幂等回填；
4. 全部补列完成后才把 `meta.schema_version` 置为 `5`，而 `setMetaJson()` 对 `schema_version` 直接抛 `schema_version is immutable`。

读写两侧都为跨版本共存留了余地：写入用 `bindCols()` 只绑定语句声明的列，`SELECT *` 读到的未来新增列不会传给旧语句（否则 `node:sqlite` 会抛 `Unknown named parameter`）；新增列与新增表对旧语句不可见，旧语句在新库上仍能跑，无需删库重建。

**兼容范围与读写权限（已核实）**：`0.2.15`（发布提交 `e822761`）与当前 `0.2.16` 工作分支的 `src/store.ts` 逐字节一致（`git diff e822761 HEAD -- src/store.ts` 为空），且 `0.2.15` 已接受 `schema_version = 5`；因此「旧进程继续打开同一个库」只在这条 `0.2.15 → 0.2.16` 路径上核验过，更早版本不在本轮承诺内。这不是只读兼容：`HufuStore` 构造即 `new DatabaseSync(dbPath)` 并设置 WAL，构造体内进入 `BEGIN IMMEDIATE`，会幂等建表、按需 `ALTER TABLE ... ADD COLUMN`、回填 `tickets.stream_id`，并在事务末尾 `UPDATE meta SET value='5'`。所以旧进程或回滚后的版本打开同一个库**需要写权限**，不能把这份兼容表述成「数据库可按只读权限重新打开」。多战役扩展沿用同一策略增量落地。

### 审前净室与两轮封顶

`verify-gate.ts` 先校验 `allowed_files` 范围，再在基于 `baseSha` 的 detached 工作树重放白名单补丁并运行 `verify_commands`；所有出口核验裁判目录与 Git 登记均已清理。`parseTestAssertionInvariant()` 识别常见测试运行器汇总，拦截零用例、全跳过与无汇总假绿；门禁首次实现加两次返修仍失败时，`parkOnGateCap()` 触发第三轮熔断泊车，不继续空转。

异家族审查绑定精确提交；第 2 轮仅核上轮阻塞与修法回归。达到上限生成 `review_cap` 卡，交用户选择覆盖、返修、重审或停止。净室补丁重放和断言计数是当前已实现的运行能力，不宣称未纳入本版的内核挂载或机密计算能力。

### 本机与 SSH Runner

`runner.command: "builtin"` 且目标为 `local` 时，适配器执行 `dist/local-runner.mjs`。远端目标执行 `dist/ssh-runner.mjs`，把同一份纯 TypeScript `dist/remote-worker.mjs` 经 stdin 推到远端，再用 `node --input-type=module` 当 ESM 执行。远端不安装虎符、不需要 Python，只要 **Node >= 20**。Worker 采集 stdout、stderr、退出码、HEAD 与 Git 操作结果，裁决仍回到控制面的 `finalizeRawResult()`。子进程一律 `shell: false`、`windowsHide: true`，Windows npm 垫片解析为 `node <entry>`，不经过命令解释器。

Monorepo 与净室会自动探测主仓里已被 Git 忽略的共享依赖目录 `node_modules` 与 `.venv`，在工作树或裁判树上接成软链（Windows 为 junction），并在 `git worktree remove` 之前摘链。只剩这些链接的残壳按缺失工作树上报，不当成活树。校验命令出现 `ENOENT` 或超时且事务已提交时，门禁以 `verify_infra` 蒸馏一条 orchestrator 经验；这是编排层故障，不记入模型评分。

`finalizeRawResult()` 统一收口启动失败、取消、超时、429、审查 Verdict、实现 HEAD 与 Token 用量。共享远端环境只配置一次于 `runner.ssh_hosts.<host>.env`。内置预设与自定义原生 CLI 分开描述编码 `args` 和只读 `review_args`；Windows 与 POSIX 的 Codex 审查参数差异由 `runner-shared.ts` 明确定义。

## 四大纯函数算法底座

`tests/patent-algorithms.test.ts` 直接 import 当前模块，使用固定输入核验下列纯函数与既有 `EngineGates.parkOnGateCap()` 状态机分支；这些测试是算法契约核验，不代表额外的未实现运行时特性。

| 编号 | 模块 | 当前实现的核验点 |
|---|---|---|
| **P-01** | `verify-gate.ts` | 测试断言计数不变量；按不同失败 hop 判定两轮返修后的泊车熔断 |
| **P-02** | `scorecard.ts`、`route-rank.ts` | 两次观测先验的贝叶斯平滑、Pass³、相对先验乘子与 `epsilon=0` 确定性排序 |
| **P-03** | `capsules.ts`、`capsules-crypto.ts` | Ed25519 DSSE 签名 / 验签 / 篡改拒绝、跨纪元分数重算、Top 3 与 600 UTF-8 字节匹配预算、180 天 Stale 归档 |
| **P-04** | `slots.ts`、`guardrails.ts`（及算法夹具 `tests/snapshot-provider-fixture.ts`） | 同波原生 Glob 写集不相交、依赖分层与错峰端口；零 Shell 护栏与目录内容 Merkle 确定性指纹 |

### 评分与路由

`token-ledger.ts` 只记录可确认的真实 Token；`scorecard.ts` 按本地自然日聚合可靠度、低返工、复核质量与效率，基建故障独立豁免，并计算贝叶斯分和 Pass³。`route-rank.ts` 合并主机执行器与历史评分，执行 Tier 1 主力注水、Tier 2 溢位补位、escalation 压轴救场，以及同票超时换人和主机冷却。默认无随机探索，排序可复现。

### 双层经验胶囊

`capsules/` 分为 worker 与 orchestrator 两类经验：前者沉淀代码失败与修法，后者沉淀编排事故与处置。默认显示词仍是「兵书残页」，`display.terms.capsules` 可改成「经验规则」。派单前以纯代码匹配错误、引擎、平台和文件 glob；Stale、亲和度熔断、排除项或封签不符均不注入。orchestrator 胶囊可携带 Ed25519 DSSE 封签，绑定内容指纹与原始计分底账。导出前递归脱敏，私有根目录默认为 `~/.hufu/capsules/`。护栏从 `advisory` 升到 `enforce` 的条件见 [GUARDRAIL-CONTRACT.md](./GUARDRAIL-CONTRACT.md)：零样本禁止硬拦，enforce 还必须绑定胶囊内容 digest。

### 黄金插槽与双快照

六个声明式编排插槽里，前四个是可选黄金模板，后两个是所有模板共用的绑定。模板只声明并行度、审查形态、端口与溢出策略，不含命令或脚本。契约见 [GUARDRAIL-CONTRACT.md](./GUARDRAIL-CONTRACT.md)。

| 插槽 | 标识 | 要点 |
|---|---|---|
| 标准特性双审 | `std-feature-dual` | 写集显式且同波不相交；两名审查者异于作者且彼此异族 |
| 安全重构守卫 | `safe-refactor-guard` | 窄写集，必须带 `verify_commands` |
| 并行补测 | `parallel-test-fill` | 只写测试，每票一个错峰端口 |
| 三路竞速分诊 | `triage-race-3x` | 三路写集不相交 |
| 波次 DAG | `depends_on` | 成环即 `dep_cycle`；同波写集重叠即拒绝 |
| 错峰端口 | `slot_port:<ticket_id>` | `port_base + index * port_stride`；未知模板 `unknown_slot` |

黄区 / 红区可按模板建议 SSH 溢出。算法核验夹具 `tests/snapshot-provider-fixture.ts` 对 Git 工作区与非 Git 目录提供按规范路径排序的内容 Merkle 根对比基线。

### 冷热三层账本

`ledger-tiering.ts` 把用量账本分成三层，都在 `<git-common-dir>/hufu/ledger/`：当月热 `YYYY-MM.jsonl`、跨月冷 `YYYY-MM.jsonl.gz`（Node 内置 `node:zlib`）、可重建的月度 `rollup.json`。文件写入发生在 SQLite 事务之外；追加与压缩共用跨进程锁。

## Hooks、Watch 与有界 Autopilot

`hooks.json` 只挂 `SessionStart`、`PreInvocation`、`Stop`。`hooks.ts` 与 `hooks-notify.ts` 维护每会话游标、压缩重锚和里程碑通知；`HUFU_DISABLE_HOOKS=1` 或 `HUFU_WORKER=1` 时直接退出，避免 Worker 嵌套钩子。参谋开启时，`hooks.ts` 只做薄接线，且仅当工作区已有 `.hufu/STATE.md`（本工作树，或 linked worktree 回退到主仓）时，在压缩重锚或新用户轮次达到 12 轮后触发轻陪伴锚。未初始化、没有 `STATE.md` 的普通仓库保持静默。

`src/runbook.ts` 提供开放词表、值守手册匹配与专家急诊 / 会审仲裁纯函数；`src/hooks.ts` 负责陪伴锚和私有默契只读边界。后者安全读取 `~/.hufu/counsel-prefs.jsonl` 的尾部小窗口，逐行核验 `{ ts, kind, scene, takeaway }`，仅取最近 3 条有效观察并以 300 UTF-8 字节封顶；文件缺失、损坏、非普通文件或不可读均静默降级，Hook 绝不写入该文件。进入宿主模型上下文的只有“存在共振 / 摩擦”的固定非原文提示，`scene` 与 `takeaway` 原文始终留在本机。

一键接入走实际安装入口：源码仓运行 `npm run install:plugin`，Marketplace 则启用插件。随包 `hooks.json` 负责注册 `dist/hooks.mjs` 的 `SessionStart`、`PreInvocation` 与 `Stop`；`node dist/hooks.mjs --event SessionStart` 只是宿主完成注册后的调用命令，并不执行初始化。没有单独的常驻安装器。

`node dist/hooks.mjs watch --cwd <repo>` 只读 SQLite，出现新卡片、提醒态或在途任务收敛时打印一次唤醒并退出。`node dist/hooks.mjs autopilot --cwd <repo>`（自动推进 / Autopilot）围绕已定案 Plan 使用 30 秒原子 PID 租约单活推进，支持同 `review_group` 串审、预授权自动合入与清树、冲突泊车及可信终验；收敛后将脱敏战报写入 `<git-common-dir>/hufu/autopilot-report.md`。两者都不是常驻服务。默认显示词是「自动推进」；面板运行态状态条目前写「无人值守」。`display.terms` 可覆盖。

## 参谋词表、默契与值守手册

`display.counsel_active` 默认开启 `hufu-counsel`（已初始化虎符、存在 `.hufu/STATE.md` 的工作区启用参谋三态主服务；普通仓库不注入），不改变其他 Skill 或人设。如需关闭，在受信任用户层 `~/.hufu/config.json` 显式设置 `display.counsel_active: false`，或将 `hooks.notify_mode` 设为 `quiet`；仓库层该字段会被剥离。`display.terms` 的代码默认是 `autopilot=自动推进`、`report=战报`、`capsules=兵书残页`、`sparks=灵感匣`（待办池）、`counsel=虎符参谋`、`runbook=值守手册`。编排模板在发车向导里称作锦囊；`capsules` 可覆盖为「经验规则」，`autopilot` 可覆盖为「无人值守」。需要异族专家急诊 / 会审仲裁时，`loadConfig` 将 `workflow.escalation_rounds`（默认 `1`，允许 `0/1/2`）归一化并约束追加轮次；实际派发仍须满足值守手册、可信授权与既有门禁，专家意见不替代引擎门禁。

`hufu-counsel` 只在真实协作出现正向共振或负向摩擦时追加一条观察，不索取评价、不讨好、不记录敏感业务正文。项目灵感写 `<git-common-dir>/hufu/sparks/`，跨项目灵感写 `~/.hufu/sparks/`，两级灵感匣均本机私有且天然不进 Git。战报复盘时，只有用户明确点头，成熟且非高危的习惯才增量写入 `~/.hufu/runbook.json`；没有初始化表单，也不借手册自动执行发布、合入、删除或权限变更。

## 配置、目录与隐私边界

| 位置 | 用途 | Git 边界 |
|---|---|---|
| `~/.hufu/` | 用户全局 `config.json`、面板令牌、跨项目经验胶囊库、`counsel-prefs.jsonl`、`runbook.json`、全局 `sparks/` | 用户私有，绝不进项目 Git |
| `<repo>/.hufu/` | 可共享 `config.json` 与本机 `config.local.json`、`STATE.md`、`signals.json`、`handoffs/` | 仅建议共享声明式 `config.json`；运行态与个人授权应被忽略 |
| `<git-common-dir>/hufu/` | `hufu.sqlite`、`runs/`、`worktrees/`、项目 `sparks/`、autopilot 战报 | 属本项目但天然不进 Git，不随 worktree 删除 |

配置合并遵循受信任用户层优先、未授权仓库强制剥离可执行与静默自动字段：

| 层级 | 来源 | 信任与剥离策略 |
|---|---|---|
| **L1 用户层** | `~/.hufu/config.json` 或 `HUFU_USER_CONFIG` | 持有 profiles、执行器、SSH、遥测、Tracker 与可信工作区 |
| **L2 仓库层** | `<repo>/.hufu/config.json` | 默认不可信；未授权时剥离执行命令、自动授权与敏感 GC 字段，Tracker 须匹配 Origin |
| **L3 本机授权层** | `<repo>/.hufu/config.local.json` | 未跟踪；允许本机显式自动合入 / 清理，不提升不可信执行命令权限 |
| **L4 环境覆写层** | `HUFU_CONFIG` | 运行时最终覆写并进入配置签名 |

`telemetry.command: "builtin"` 使用 `orca-telemetry.ts` 采集本机 Orca `account list --json`，并按 SSH 主机配置读取通用 `orca_command` 或 `quota_snapshot_path`。输出仅保留安全池 ID、数值与枚举；故障 fail-open 为无计量数据，不阻断业务。自定义探针仍遵循 [RUNNER-PROTOCOL.md](./RUNNER-PROTOCOL.md)。

`env.ts` 在 Worker、SSH Runner 与自定义探针启动前剥离推送凭据、宿主嵌套标识和交互认证变量，强制 `GIT_TERMINAL_PROMPT=0`，禁止 Git SSH 推送通道与 Agent 转发。诊断和展示只保留脱敏摘要，不回显配置原文或凭据。

`npm run doctor` 与 `node dist/hooks.mjs doctor` 检查 Node 24、SQLite、Git、四层配置、本机 / SSH 执行器、Windows 启动规则和已安装插件一致性；`--offline` 禁止网络探测。存量升级由 `hufu-setup` 引导，保留 `schema_version=5` 数据库并在重启 MCP Server、重开面板后复检。

## 14 文件交付清单

安装器与 Doctor 共用 `PLUGIN_FILES` 作为唯一清单，逐文件校验 SHA256；`assets/logo-panel.png` 在构建期内联进 `app.html`，不另占交付项。

```text
plugin.json
hooks.json
mcp_config.json
assets/logo.png
rules/AGENTS.md
skills/hufu-setup/SKILL.md
skills/hufu-handoff/SKILL.md
skills/hufu-counsel/SKILL.md
dist/mcp-server.mjs
dist/hooks.mjs
dist/local-runner.mjs
dist/ssh-runner.mjs
dist/remote-worker.mjs
dist/app.html
```

> 一期历史设计归档位于 [archive/SPEC-v1.3.md](./archive/SPEC-v1.3.md) 与 [archive/TICKETS-v1.md](./archive/TICKETS-v1.md)，不作为当前行为依据。
