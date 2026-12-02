# hufu-AGY · Agent 开发协作地图

> 本文件是项目级 Agent 入口（保持极短地图化）。
> **[docs/archive/SPEC-v1.3.md](./docs/archive/SPEC-v1.3.md) 与 [docs/archive/TICKETS-v1.md](./docs/archive/TICKETS-v1.md) 是历史一期设计归档**，只保留当时的施工边界与票单。现行行为以当前代码与 [CHANGELOG.md](./CHANGELOG.md) 为准。

## 铁律（违反任一条直接拒收）

1. **简洁优先与零运行时依赖**：核心代码保持克制、极简、高内聚，避免过度抽象；`package.json` **零运行时 `dependencies`**（仅构建期允许 `devDependencies`），数据持久化只用 Node 24 内置 `node:sqlite`。
2. **安全与开源卫生红线**：
   - 严禁写入任何凭据、Token、私钥、真实人名、客户业务正文或私有内网主机名/IP；
   - 运行态 SQLite 库只能放在 `git-common-dir/hufu/hufu.sqlite` 或用户目录 `~/.hufu/`，**绝不放进可删除的 worktree 或插件目录**；
   - 派发 Worker 时环境变量剥离推送凭据，`spawn` 永远 `shell: false`，prompt/diff 走文件传参（防 Windows 8,191 字节命令行截断）。
3. **权责隔离红线**：
   - 面板为纯只读态势看板（无输入表单与写按钮，仅调用 `hufu_ui_poll` 等只读工具）；预授权开启（`workflow.auto_merge` / `gc.auto_delete`）且门禁全绿时，由引擎自动执行合入与工作树安全清理，异常仅单线暂挂并提示主对话；
   - 严禁在 `BEGIN IMMEDIATE` 与 `COMMIT` 之间出现 `await`、`spawn` 或网络调用；
   - 严禁在 TS 侧手写进程树强杀/Job Object/SSH 远端查杀（取消一律走 `adapter.ts` 调用执行底座命令）。
4. **范围边界红线（禁止擅自堆复杂框架）**：
   - 不做独立后台 Daemon、不做复合硬插话 `interrupt`、不做 `--resume` 多厂商续接、不做真 Event Sourcing 重放、不做回执重写追问、不挂 `PreToolUse`/`PostToolUse` Hook（仅 `SessionStart`、`PreInvocation` 增量状态注入、`Stop`）；`0.1.1+` 支持轻量化 `wave` 与 `depends_on` 自动解锁、多 Tracker（`auto`/`gitlab`/`github`/`local`）及可配置 `review_mode`；`0.2.14` 默认 `milestone` 零过程污染通知，看板为暖纸/暖暗双主题纯只读四页签（总览 / 战报 / 评分 / 策略）并内嵌列表与纯只读水墨合流全景沙盘（`panorama.ts`），支持跨仓/会话物理隔离、四级计划模型、SQLite 评分聚合、黄金插槽、双层经验胶囊与内置 `telemetry.command: "builtin"` 额度透传。
5. **工程质量与交付纪律**：
   - TDD 先红后绿（使用 Node 24 内置 `node --test`），测试夹具必须回放真实命令样本，不造假绿；
   - 实现与审查必须异家族分离，严禁自审；
   - 版本与变更纪律：严格使用三段式语义版本 `X.Y.Z`（禁 `v1`/`v2`）——常规迭代默认只升末段（`0.1.0` → `0.1.1`）；中段（`0.2.0`）仅在用户明确确认中版本时进位，首段（`1.0.0`）仅在用户明确宣布正式版/大跨度升级时进位，严禁擅自升中段或首段；发布时同步更新 `package.json`、`plugin.json` 与 `CHANGELOG.md`（按标准变更记录格式）；
   - 开源提交署名统一使用 `Blicae <248330750+Blicae@users.noreply.github.com>`（仓库局部配置）。

## 0.2.14 行为摘要

- **永久四级领域模型与零过程污染**：落盘 `State → Plan → Stream → Ticket`，横向以 `Wave` 组织 DAG 节拍；看板看过程，主会话只收里程碑与真裁决。`hooks.notify_mode` 默认 `milestone`，平时 0 字节静默，大盘口检用 `hufu_board_summary({ compact: true })`。
- **Plan 级有界无人值守（`hooks.mjs autopilot`）**：围绕已定案 Plan 实行 30s 原子 PID 租约单活驱动，串联编码、净室校验、同 `review_group` 串审接力、自动合入、冲突泊车、工作树清理与可信全盘终验，收敛后输出脱敏战报并退出；只需到态唤醒时用零 Token `hooks.mjs watch`。
- **双层兵书残页与黄金插槽**：`capsules.ts` 分离 worker / orchestrator 经验，提供确定性匹配、600 字节预算、180 天 Stale 归档与 Ed25519 DSSE 封签；`slots.ts` 提供声明式并行模板、同波写集不相交校验、依赖分层和错峰端口。本版核验的是这些已落地纯函数与运行时调用，不宣称未实现的内核挂载能力。
- **评分、三梯队与本机 + SSH 路由**：`scorecard.ts` 以贝叶斯平滑和 Pass^3 聚合真实表现，`route-rank.ts` 默认确定性排序并执行 Tier 1 主力、Tier 2 补位、escalation 救场；`telemetry.command: "builtin"` 复用 Orca 实时数据或脱敏快照，`host_probe` + Paced Burst 控制派发。
- **纯只读双形态沙盘与物理隔离**：四页签看板支持列表与 SVG 水墨合流全景，令牌过期无感重连；每仓数据库固定在 `<git-common-dir>/hufu/hufu.sqlite`，未绑定工作区显式 `unbound`，不立二级传话代理，不让过程日志污染主会话。
- **显性参谋与私有默契**：`hufu-counsel` 通过 `display.counsel_active` 开关并支持 `display.terms` 开放词表；真实共振 / 摩擦以最近 3 条、300 字节预算轻量重锚，零填表值守手册只在用户点头后沉淀成熟非高危习惯。

## 常用命令

```bash
npm run typecheck   # tsc --noEmit
npm test            # node --test tests/*.test.ts
npm run build       # 构建 dist/*.mjs 与单文件 dist/app.html
```
