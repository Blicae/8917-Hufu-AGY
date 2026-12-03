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
   - 不做独立后台 Daemon、不做复合硬插话 `interrupt`、不做 `--resume` 多厂商续接、不做真 Event Sourcing 重放、不做回执重写追问、不挂 `PreToolUse`/`PostToolUse` Hook（仅 `SessionStart`、`PreInvocation` 增量状态注入、`Stop`）；`0.1.1+` 支持轻量化 `wave` 与 `depends_on` 自动解锁、多 Tracker（`auto`/`gitlab`/`github`/`local`）及可配置 `review_mode`；`0.2.15` 实现全仓 100% 纯 TypeScript（远端零 Python）、零 Shell 声明式护栏与原生 Glob、Monorepo 依赖软链与 GC 自愈、冷热三层存储与安全 `stop-all`、默认 `milestone` 零过程污染通知，以及暖纸/暖暗双主题纯只读五页签 V16 游戏化沙盘看板（总览 / 计划书 / 战报 / 评分 / 策略）。
5. **工程质量与交付纪律**：
   - TDD 先红后绿（使用 Node 24 内置 `node --test`），测试夹具必须回放真实命令样本，不造假绿；
   - 实现与审查必须异家族分离，严禁自审；
   - 版本与变更纪律：严格使用三段式语义版本 `X.Y.Z`（禁 `v1`/`v2`）——常规迭代默认只升末段（`0.1.0` → `0.1.1`）；中段（`0.2.0`）仅在用户明确确认中版本时进位，首段（`1.0.0`）仅在用户明确宣布正式版/大跨度升级时进位，严禁擅自升中段或首段；发布时同步更新 `package.json`、`plugin.json` 与 `CHANGELOG.md`（按标准变更记录格式）；
   - 开源提交署名统一使用 `Blicae <248330750+Blicae@users.noreply.github.com>`（仓库局部配置）。

## 0.2.15 行为摘要

- **全仓纯 TS 去 Python 与跨平台执行面**：远端 Linux 仅运行单文件 ESM `dist/remote-worker.mjs`（Node >= 20、零 Python、零运行时依赖），补齐 SSH 非登录 Shell PATH 自检、Windows `.cmd`/`.ps1` shim 解析、Monorepo 共享依赖自动软链 / junction 与 GC 摘链自愈、`verify_infra` 首击停牌。
- **永久四级领域模型与 V16 纯只读五页签看板**：落盘 `State → Plan → Stream → Ticket` + 横向 `Wave`，`hooks.notify_mode` 默认 `milestone` 零过程噪声。宽屏左侧为自由拖拽/缩放的 V16 波次沙盘（`PLAN` 外框 + 分色 `Stream` 徽标 + 卡片原地展开与整链依赖金线高亮），右侧收敛双层晶格矩阵（本机蓝框 / 远端橙框，点击定位左画板）、运行中任务、STAGE HUD 路线推进、波次可折叠且原文可缩放的计划书、日期分组左轴时间刻度战报、默认展开四维评分卡与无 Orca 强绑定的原生 CLI 策略路由。
- **零 Shell 声明式护栏、冷热存储与安全运维**：`allowed_files` 支持原生单级/递归 Glob 与同波写集防撞；`guardrails.ts` + `capsules.ts` 实现零样本只观察与真结局归因闭环；`ledger-tiering.ts` + `runs-gc.ts` 控制过程存储膨胀；支持仓库级安全 `stop-all`、MCP 三方版本漂移提醒与 `Runbook` 值守手册成长闭环。
- **Plan 级有界自动推进与三梯队路由**：`hooks.mjs autopilot` 以 30s 原子 PID 租约单活驱动编码、净室校验、同 `review_group` 串审接力、自动合入、冲突泊车与可信全盘终验；`scorecard.ts` + `route-rank.ts` 以贝叶斯平滑与 `Pass^3` 驱动原生 CLI 三梯队直驱路由（外部 Orca 额度遥测完全可选）。

## 常用命令

```bash
npm run typecheck   # tsc --noEmit
npm test            # node --test tests/*.test.ts
npm run build       # 构建 dist/*.mjs 与单文件 dist/app.html
```
