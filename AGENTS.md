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
   - 面板为纯只读态势看板（无输入表单与写按钮，仅调用 `hufu_ui_poll`）；预授权开启（`workflow.auto_merge` / `gc.auto_delete`）且门禁全绿时，由引擎自动执行合入与工作树安全清理，异常仅单线暂挂并提示主对话；
   - 严禁在 `BEGIN IMMEDIATE` 与 `COMMIT` 之间出现 `await`、`spawn` 或网络调用；
   - 严禁在 TS 侧手写进程树强杀/Job Object/SSH 远端查杀（取消一律走 `adapter.ts` 调用执行底座命令）。
4. **范围边界红线（禁止擅自堆复杂框架）**：
   - 不做独立后台 Daemon、不做复合硬插话 `interrupt`、不做 `--resume` 多厂商续接、不做真 Event Sourcing 重放、不做回执重写追问、不挂 `PreToolUse`/`PostToolUse` Hook（仅 `SessionStart`、`PreInvocation` 增量状态注入、`Stop`）；`0.1.1+` 支持轻量化 `wave` 与 `depends_on` 自动解锁、多 Tracker（`auto`/`gitlab`/`github`/`local`）及可配置 `review_mode`；`0.2.13` 看板为暖纸/暖暗双主题纯只读四页签（总览 / 战报 / 评分 / 策略）并内嵌纯只读水墨合流全景沙盘（`panorama.ts`），顶栏展示版本与无人值守状态标识，支持令牌过期无感重连（`ui://hufu/panel`）、跨仓/会话物理隔离、计划目标与发版态势记录、SQLite 7 日+当日实时评分聚合、会话临时置顶策略与可选插件化 `telemetry.command` 额度透传。
5. **工程质量与交付纪律**：
   - TDD 先红后绿（使用 Node 24 内置 `node --test`），测试夹具必须回放真实命令样本，不造假绿；
   - 实现与审查必须异家族分离，严禁自审；
   - 版本与变更纪律：严格使用三段式语义版本 `X.Y.Z`（禁 `v1`/`v2`）——常规迭代默认只升末段（`0.1.0` → `0.1.1`）；中段（`0.2.0`）仅在用户明确确认中版本时进位，首段（`1.0.0`）仅在用户明确宣布正式版/大跨度升级时进位，严禁擅自升中段或首段；发布时同步更新 `package.json`、`plugin.json` 与 `CHANGELOG.md`（按标准变更记录格式）；
   - 开源提交署名统一使用 `Blicae <248330750+Blicae@users.noreply.github.com>`（仓库局部配置）。

## 0.2.13 行为摘要

- **Plan 级有界无人值守（`hooks.mjs autopilot`）**：围绕已定案 `Plan` 实行 30s 原子 PID 租约单活驱动（与 IDE `mcp-server` 自动互让），串联编码、校验、同 `review_group` 领域按 `(wave, id)` 串审接力、自动合入、冲突自动泊车（`merge_conflict`）、工作树清理与可信全盘终验（`workflow.final_verify_commands`），收敛后输出脱敏晨报至 `git-common-dir/hufu/autopilot-report.md` 并自动退出。
- **四层领域模型与水墨合流沙盘**：落盘 `State → Plan → Stream → Ticket` 四层关系、跨进程只追加 `usage-ledger.jsonl` 与审查效率独立口径（`90s~480s`），总览支持列表与纯只读 SVG 水墨合流全景沙盘一键切换。
- **零串仓物理隔离与面板无感重连**：未绑定工作区返回显式 `unbound` 快照，新会话重置 `session-health` 压缩计数；持久化 `~/.hufu/ui-token` 并在 `token_stale` 时自动重读 `ui://hufu/panel` 刷新令牌恢复轮询。
- **活跃工作区自适应与计划路线可选绑定**。未绑定的看板可自动预览唯一活跃工作区。GitHub / GitLab 仓库可由 Origin 识别，立项时按用户选择绑定四层计划路线，并按需幂等同步远端 Milestone 与 `stream:*` 标签。
- **动态健康准入、3 梯队注水路由与防空转瘦提交**：派发前做 `host_probe` 按 Paced Burst 小批放行；`route-rank.ts` 合并主机级 `ssh_hosts.<host>.executors` 并执行 3 梯队（主力注水 + `max_concurrency` 溢出 → 溢位补位 → `escalation` 压轴救场）与 `INFRA_TIMEOUT` 同票换人/滑窗冷却；`ensureWorktree` 自动挂载已忽略的 `node_modules`/`.venv` 软链，门禁提取报错尾部且返修硬封顶防空转；`failed` 票用 `hufu_append_input(..., retry: true)` 重新入队。

## 常用命令

```bash
npm run typecheck   # tsc --noEmit
npm test            # node --test tests/*.test.ts
npm run build       # 构建 dist/*.mjs 与单文件 dist/app.html
```
