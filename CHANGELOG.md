# 更新日志（Changelog）

本文件按 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/) 与三段式语义版本（`X.Y.Z`）记录 `hufu-AGY` 的发布变更。

## [0.2.16] - 2026-12-04

### 新增

- **真多战役并行与跨战役合流（[campaign-store.ts](./src/campaign-store.ts)、[mcp-submit.ts](./src/mcp-submit.ts)、[submit-validate.ts](./src/submit-validate.ts)、[autopilot.ts](./src/autopilot.ts)）**：
  - SQLite 在 `schema_version = 5` 上无损扩展 `campaigns` 表与 `tickets.campaign_id` 字段，多场活跃战役同时存活而非单槽位覆盖；旧库热升级只回填显式名单交集，旧槽 `meta['campaign_plan']` 原样保留，重复开库幂等；
  - 每场战役维护独立计划书原文（主工作树 `.hufu/plans/<cid>.md`），linked worktree 解析回主工作树并共享同一份；计划书读写一律在事务外原子完成，超限写入被拒且不留半截文件；
  - 战役 C 的票可跨战役 `depends_on` 战役 A 与 B 的票：A/B 未全合入时 C 被上游锁死（`autopilot` 拒绝占租约并点名阻塞票），A/B 全合入后自动解锁；同波跨战役写集碰撞（含单票独立提交与跨战役空写集＝全仓重叠）一律拦截且不留库。
- **多战役快照与看板投影（[mcp-snapshot.ts](./src/mcp-snapshot.ts)、[views.ts](./src/ui/views.ts)、[panorama.ts](./src/ui/panorama.ts)、[views-tabs.ts](./src/ui/views-tabs.ts)）**：
  - `snapshot.campaigns[]` 按 `CampaignView` 输出全量计数，分母与合入数不受 `done` / `history_done` 的 200 条显示窗口截断；有界历史计数与独立历史行分离，展开开关不改变分母；
  - V16 沙盘升级为多战役多框布局：分色 `Stream` 徽标、卡片原地展开、整链依赖金线高亮与战役快切；计划书走单源原文预览，登记闸门与脱敏口径统一。
- **只读远端更新胶囊与 mcp-drift 接力（[update-check.ts](./src/update-check.ts)、[mcp-drift.ts](./src/mcp-drift.ts)、[panel-actions.ts](./src/ui/panel-actions.ts)）**：
  - 顶栏只读更新胶囊只展示远端版本与手动升级指引，零自动安装、零写按钮；请求地址硬编码不可覆盖、拒绝重定向、响应体按 4KB 封顶、只解析受信任白名单字段，失败写 1h 短退避并保留上次有效值；
  - 三方版本漂移期间变更类工具一律刹车，3s 定时同步与 `force` 轮询零副作用，只读看板继续可用；更新胶囊与漂移横幅严格互斥。
- **自动推进悬浮痕迹、值守手册只读明细与参谋默认开启（[snapshot-views.ts](./src/snapshot-views.ts)、[config.ts](./src/config.ts)、[hooks.ts](./src/hooks.ts)、[panel.ts](./src/ui/panel.ts)、[views-tabs.ts](./src/ui/views-tabs.ts)）**：
  - 顶栏「自动推进」可点开只读痕迹悬浮层（状态、PID、进度与本轮开跑之后的里程碑，痕迹随既有 `runbook_stats` 下发）；总览可只读查看最近一轮战报；策略页值守手册三张指标卡可展开真实规则（含路径与标签）、免打断命中与待沉淀候选，并同步展示虎符参谋只读开关状态；
  - 虎符参谋开关 `display.counsel_active` 改为默认开启（`true`），支持受信任用户层显式设 `false` 关闭，未授信仓库注入与 `quiet` 静默模式边界保持不变。看板继续保持零写按钮、零输入表单。
- **红队边界回归补测（[multicampaign-redteam.test.ts](./tests/multicampaign-redteam.test.ts)）**：
  - 覆盖端到端多战役合流、>200 张历史完成票的计数与规模边界、linked worktree 共享计划书与 Windows 保留设备名 / 路径穿越拒收、远端更新与漂移全状态机、竖版顶栏 CSS 换行/溢出与切屏可见性门禁，以及全仓 `loc` 零 FAIL 零 WARN 与隔离目录打包卫生扫描。

### 修复

- **工作区看板按入口分权锁定（[panel.ts](./src/ui/panel.ts)、[panel-actions.ts](./src/ui/panel-actions.ts)）**：左侧全局总看板（`isGlobalSurface`）保留多项目 `▾` 切换器以支持跨仓巡检；工作区 / 对话内侧栏一旦绑定当前仓库即隐藏 `▾` 并锁定当前工作区（同时拦截 `ws-toggle` / `ws-pick`，冷启动 `unbound` 态仍允许一次性认领并随后自动锁定），保留 `lastWorkspaceId` 多对话隔离不回退。
- **自动推进痕迹按本轮开跑时间收口（[snapshot-views.ts](./src/snapshot-views.ts)、[views-tabs.ts](./src/ui/views-tabs.ts)、[panel.css](./src/ui/panel.css)）**：同一计划续跑时，已合入票仍留在 `ticket_ids`，痕迹只采集 `started_at` 及之后的里程碑，上一轮合入、免打断与冲突不再占用本轮 12 条名额；已生效规则抽屉展示路径前缀与标签。`panel.css` 只并排相邻单行规则，选择器与声明不变，行数回到 650 以内。
- **竖版顶栏溢出根治（[panel.css](./src/ui/panel.css)、[panel.ts](./src/ui/panel.ts)）**：宽窗切到 `.surface-narrow`（428px 侧栏）时 `.hdr` 受控换行、裁剪溢出、零横向滚动，`.brand` 与 `.hdr-right` 均 `min-width: 0` 可收缩，右侧控件独占一行；保留 `#surface-btn` 可随时切回宽屏，只有真实窄宿主（`<= 520px`）才隐藏切屏按钮。
- **竖版时钟、计划书竞态与无计划书战役隔离**：窄屏保留当前时钟可见性；关闭 `openPlanDoc` 迟到响应覆盖与旧回退分支；无计划书的战役不再互相借用计划书或旧槽镜像。
- **编排顺畅度 4 项专项修复（[routing.ts](./src/routing.ts)、[runbook.ts](./src/runbook.ts)、[verify-patch.ts](./src/verify-patch.ts)、[verify-gate.ts](./src/verify-gate.ts)、[adapter.ts](./src/adapter.ts)、[remote-worker.ts](./src/remote-worker.ts)）**：
  - `hufu_append_input` 追加需求在 R1 `impl_done` 清空 `pending_input_json` 后仍从审计账本稳定回填进后续返修轮次的 `context.json`，不再在越界/审稿返修时静默丢失（同时保持资料隔离不注入 `prompt.md`）；
  - 收紧 `runbook.ts` 安全红线正则中的孤立词「注入」为明确注入攻击类型（`SQL/命令/提示词/代码/脚本/XSS/模板注入`），不再误拦正常审稿措辞并短路一阶专家急诊；
  - 净室、本地兜底与远端校验单命令超时支持复用票面 `timeout_seconds`（默认仍 120s、显式超 120s 时放宽至封顶 600s），避免长耗时测试套误判 `verify_infra`；
  - `clean_commit_nudge` 补提交优先路由回刚刚产出脏工作树的原 `impl` 执行器（覆盖 `coding_pin` 且跳过同错换道，不可用时平滑回落），避免把补提交甩给其他执行器空转。
- **6 文件瘦身与运行边界（[routing.ts](./src/routing.ts)、[verify-gate.ts](./src/verify-gate.ts)、[hooks.ts](./src/hooks.ts)、[mcp-submit.ts](./src/mcp-submit.ts)、[ui/panel.ts](./src/ui/panel.ts)、[ui/views.ts](./src/ui/views.ts)）**：对超过 650 行的核心文件做职责拆薄降熵，全仓 `src/**/*.ts` 回落到 `<= 650` 行的健康区间。

### 验证

- `npm run loc`（全仓 64 个 `src/**/*.ts` 零 FAIL 零 WARN，全部 `<= 650` 行）、`npm run typecheck`（`0` 错误）、`npm run build`（6/6）、全量单测零真回归、`node dist/hooks.mjs doctor --cwd . --offline --json`（`ok: true`），以及真 Chrome Headless 宽/窄双主题实测全部通过；运行时 `dependencies` 为 `{}`。
- 隔离目录打包 14 个交付文件 + `latest.json` 后做开源卫生扫描（私钥 / 令牌 / 内网主机 / RFC1918 / 家目录路径）`0` 命中，并通过 `agy plugin validate --strict`；`latest.json` 绝不进入 `PLUGIN_FILES`。

## [0.2.15] - 2026-12-04

### 新增

- **全仓 100% 纯 TypeScript 去 Python（[remote-worker.ts](./src/remote-worker.ts)、[ssh-runner.ts](./src/ssh-runner.ts)、[win-shim.ts](./src/win-shim.ts)）**：
  - 移除远端 `remote-worker.py`，改为 esbuild 打包的单文件 ESM `dist/remote-worker.mjs`（远端 Linux 仅需 Node >= 20、零 Python、零 npm 依赖），安装器同步清理历史遗留的 `dist/remote-worker.py`；
  - 补齐 SSH 非登录 Shell `PATH` 自检与 Windows `.cmd`/`.ps1` npm 垫片解析，保持全仓子进程 `shell: false` 与 `windowsHide: true`。
- **Monorepo 共享依赖软链、`verify_infra` 归因与原生 Glob 写集（[shared-deps.ts](./src/shared-deps.ts)、[verify-gate.ts](./src/verify-gate.ts)、[slots.ts](./src/slots.ts)）**：
  - 工作树与净室裁判树自动探测并挂载主仓已被忽略的子目录 `node_modules` / `.venv`（POSIX 软链 / Windows junction），`git worktree remove` 前自动摘链并修复失踪工作树谱系核验与依赖空壳安全自愈；
  - 校验命令 `ENOENT` / 超时归类为 `verify_infra` 编排层经验并首击停牌止损，不扣模型分；`allowed_files` 支持原生单级 / 递归 Glob 匹配并与同波写集碰撞检查共享同一语义。
- **零 Shell 声明式护栏契约与真归因闭环（[guardrails.ts](./src/guardrails.ts)、[capsules.ts](./src/capsules.ts)、[engine.ts](./src/engine.ts)）**：
  - 落地声明式 `guardrails` 契约，支持 `pre_review` 与 `post_outcome` 结局回写、同错指纹升级及 `HUFU_SLOT_PORT` 错峰端口全链路透传；零样本草稿强制保持 `advisory`，经验证并绑定内容 digest 后方允许晋升 `enforce`。
- **冷热三层存储、安全 `stop-all` 与 MCP 三方漂移刹车（[ledger-tiering.ts](./src/ledger-tiering.ts)、[runs-gc.ts](./src/runs-gc.ts)、[mcp-drift.ts](./src/mcp-drift.ts)、[hooks.ts](./src/hooks.ts)）**：
  - 账本落地当月热 `.jsonl`、跨月 `node:zlib` 压缩 `.jsonl.gz` 与可重建月度 `rollup.json`，叠加 `runs/` TTL 清理控制过程体积；
  - 新增安全仓库级 `hooks.mjs stop-all`（沿既定取消协议逐票收口，不暴力删锁）、`hooks.mjs init` 引导脚手架，以及运行中进程 / 磁盘构建 / 已装插件三方版本漂移告警横幅。
- **MR 自动发布 / 调度排空 / 值守手册闭环（[mr-autopublish.ts](./src/mr-autopublish.ts)、[sync-dispatch.ts](./src/sync-dispatch.ts)、[runbook.ts](./src/runbook.ts)）**：
  - 补齐 `auto_publish_mr` 吞错修复、远端 `merge-base` 预 fetch、大 Diff 审校路由防爆仓与跨主机并发槽隔离；
  - 根治远端假心跳超时逃逸与多进程抢锁，打通 Runbook 候选采集、自动免打断计数与策略页成长轨迹（红线永留人工）。
- **V16 纯只读游戏化五页签看板（[panorama.ts](./src/ui/panorama.ts)、[views-tabs.ts](./src/ui/views-tabs.ts)、[views.ts](./src/ui/views.ts)、[panel.ts](./src/ui/panel.ts)、[wizard.ts](./src/ui/wizard.ts)）**：
  - 宽屏左侧重铸 V16 自由拖拽/滚轮缩放波次沙盘：`PLAN` 大框 + 波次机箱 + 无左彩条光晕卡片 + 分色 `Stream` 徽标 + 卡片原地展开与 SVG 贝塞尔金线实时重锚 + 悬停完整上下游依赖链高亮与无关节点压暗；
  - 右侧总览精简为 4 KPI → 双层晶格任务进度矩阵（本机蓝框 / 远端橙框，悬停连线、点击直跳展开左画板卡片）→ 运行中任务 → STAGE HUD 路线推进，移除不稳定的外部额度与主机并发面板；
  - 计划书支持按波次折叠/展开与只读原文 `A-/100%/A+` 字号缩放；战报升级为按日期分段 + 左轴时间刻度与耗时的纵向时间轴；评分直出 4 项国际指标与默认展开四维构成条；策略页在未接入外部额度时自动隐藏冗余权重并明示原生 CLI 直驱（无需 Orca）。
- **国际开源文档与 `plugin-dist` 自动发布流水线（[README.en.md](./README.en.md)、[release-plugin-dist.yml](./.github/workflows/release-plugin-dist.yml)）**：
  - 补齐英文核心文档、贡献指南与带全仓开源卫生门禁的 `plugin-dist` 孤儿分支自动打包流水线。

### 修复（含发版前 4 批红队专项加固 R1–R4）

- **并发、租约与状态机加固**：修复 `autopilot` 心跳抗 `SQLITE_BUSY` 抖动、MCP `await` 跨边界重检外部租约、`review_stuck` 带追加输入卡死、`expand_test_scope` 严格禁入生产路径与回滚保护，以及 `auto_publish_skip` 版本域自愈。
- **GC、远端执行与安全边界加固**：修复撤权后工作树安全泊车、`missing_worktree` 从主仓/远端 `repo_dir` 核验祖先关系、自动 `gcWorktree` 豁免外部 runner 与 `runner.hosts`、Windows `codex` 审校参数适配及全仓 `shell: false` + `windowsHide: true` 递归卫生校验。

### 验证

- `npm run loc`（全仓 55 个 `src/**/*.ts` 严格 `<= 800` 行，合计 `19,677` 行，零 Python 源码、`dependencies: {}`）、`npm run typecheck`（`0` 错误）、`npm run build`、全量 `npm test`（`746/746` 用例通过，0 失败 0 跳过）、151 个追踪文件开源卫生扫描（`0` 命中）、`node dist/hooks.mjs doctor --cwd . --offline --json`（`ok: true`）与实时 Chromium 宽窄屏双主题视觉核验全部通过。

## [0.2.14] - 2026-12-03

### 新增

- **五维扩展评测账本与票级结案汇总**：`usage-ledger.jsonl` 在不改 SQLite schema 的前提下追加任务体量 / diff、实现 / 校验 / 审查 / 人工等待拆时、失败根因、思考 Token / 提交后滞留及结果结算维度；合入后以幂等 meta 键追加唯一票级汇总行，旧账本行保持兼容且不参与重复 Token 聚合。
- **四大核心算法直接导入核验（[patent-algorithms.test.ts](./tests/patent-algorithms.test.ts)）**：以固定输入覆盖 P-01 测试断言计数与既有 `parkOnGateCap()` 两轮门禁熔断、P-02 贝叶斯平滑 / Pass³ / 确定性路由、P-03 Ed25519 DSSE 防篡改 / 纪元重算 / 600 字节与 5ms 匹配预算 / 180 天 Stale 归档，以及 P-04 写集冲突 / 错峰端口 / 目录 Merkle 确定性指纹。
- **黄金插槽与双层兵书残页口径**：文档明确 worker / orchestrator 经验胶囊、声明式并行模板、Git / 目录双快照与当前运行时边界，不夸大未纳入本版的内核能力。
- **显性虎符参谋与静默心流默契观察（[hufu-counsel](./skills/hufu-counsel/SKILL.md)、[hooks.ts](./src/hooks.ts)）**：参谋可如水叠加其他 Skill / 人设，压缩重锚或长对话达到条件时注入轻陪伴锚；只在真实正向共振 / 负向摩擦发生时追加本机私有 `~/.hufu/counsel-prefs.jsonl`。Hook 安全只读最近 3 条有效观察并以 300 UTF-8 字节封顶，缺失或损坏静默降级；只注入共振 / 摩擦的非原文提示，`scene` 与 `takeaway` 原文不进入宿主模型上下文，绝不索要评价或自揽功劳。
- **开放显示词表、异族专家有界仲裁与零填表值守手册**：`display.terms` 开放夜巡 / 战报 / 兵书残页 / 灵感匣 / 虎符参谋 / 值守手册称呼；`workflow.escalation_rounds` 默认 `1` 且可配 `0/1/2`，由 `loadConfig` 归一化并约束专家急诊 / 会审仲裁的追加轮次，实际派发仍须满足值守手册、可信授权与既有门禁。项目 / 全局双级灵感匣保持本机私有，战报复盘仅在用户明确点头后将成熟非高危习惯沉淀到 `~/.hufu/runbook.json`。

### 变更

- **新装与存量无损升级统一指南（[hufu-setup](./skills/hufu-setup/SKILL.md)）**：补齐本机 CLI 扫描、SSH 子账号无头登录态冒烟、三梯队配置、永久 `State → Plan → Stream → Ticket` + 横向 `Wave`、60 秒首票闭环与 0.2.11–0.2.13 升级流程；明确 SQLite `schema_version=5` 自动迁移、MCP Server / 面板 / 窗口重载和 doctor 复检。升级时强制清理所有存量执行器的高权限 `review_args`，并明确 Windows 物理只读审查需使用经过验证的隔离执行环境。
- **遥测与原生 CLI 示例收敛**：四份 JSON 示例默认展示 `hooks.notify_mode: "milestone"`、`telemetry.command: "builtin"`、通用 `orca_command` / `quota_snapshot_path` 和编码三梯队；移除退役包装器、旧外部额度脚本与不安全的审查隔离示例。
- **14 文件原生插件与 V16 纯只读双形态沙盘**：将 `hufu-counsel` 纳入安装器与 Doctor 共用的唯一 `PLUGIN_FILES` 清单，交付校验由 13 项升为 14 项；文档统一四层 `State → Plan → Stream → Ticket + Wave`、列表 / SVG 水墨合流全景与 `milestone` 零过程噪声口径。
- **0.2.14 架构收官与开源门面升级**：中英文 README 首屏聚焦「你定方向与边界，机制守住并行交付 · 不阻断心智与心流」，按零依赖、四层沙盘、异家族盲审与双树净室、物理三分离、显性参谋、夜巡 / 值守手册 / 5 维评测六项关键设计重排；补齐 3 分钟安装、无损升级与 MCP 重启提醒、60 秒首票、Doctor 动线与 [0.2.15 路线锚点](./docs/ROADMAP.md)，同步 [ARCHITECTURE.md](./docs/ARCHITECTURE.md) 与 14 文件原子安装校验。
- **灵感匣双层规范与外脑单向兼容**：`hufu-counsel` / `hufu-setup` 确立「结构化提炼 + 原始原话附录」双层记录防二次信息衰减，并支持仅限用户层 `~/.hufu/config.json` 显式授权的纯单向外部知识库导出（默认关闭、项目私密默认 `local_only`）。

### 修复（红蓝对抗全仓扫雷 18 项收净）

- **配置信任边界与内置预设**：`applyExecutorTiers` 不再凭空合成空壳 `ExecutorSpec` 覆写内置 CLI 预设；`stripUntrusted` 强制剥离未信任仓库注入的 `coding_tiers` / `review_tiers` / 未授信执行器并封顶 `hooks.state_md_max_bytes`；`HufuEngine` 与 `EngineRouting` 全链路透传 `coding_tiers` / `review_tiers`。
- **状态机、SQLite 事务与并发安全**：`HufuStore.tx()` 嵌套事务启用 SQLite `SAVEPOINT` 防止被拒裁决假关单；根治 `hufu_append_input` 命中首轮在飞编码的三连死锁/搁浅；`runbook` 移除无标签 `'none'` 误放行并将 `scope_violation` / `verify_timeout` 严格限定为 `gate_cap`；补齐二阶仲裁 `syncInflight` 收敛、多进程 `merge_lock` 租约、`autopilot` 心跳保护与失租不覆写共享战报。
- **SSH / 跨平台净室门禁与 12345 实战加固**：修复 `ssh-runner.ts` 大包 stdin 缺失 `error` 监听导致的未捕获 `EPIPE` 崩锁与 `verify-patch` 漏传 `hostCfg.env`；抽离 `src/verify-counts.ts` 拆瘦 `verify-gate.ts` 并修复 ANSI/`Tests ` 假红与多套件覆盖假绿绕过；封堵 Worker 环境 Git HTTPS `credential.helper` 与 `GIT_HTTP_EXTRAHEADER`；修复 `adapter-tracker.ts` 缺 `cwd`/`--hostname` 与 SSH 传输端口混入 HTTPS API 的自建 GitLab 路由缺陷；补齐 `mr-autopublish` 退避复核与 `local-runner` 退出清删 `worker.pid`；删除 1 行空壳 `src/runner-io.ts`。
- **路由评分、兵书残页与 V16 看板**：修复无 Orca 时 `poolPressure(null)=-1` 导致的贝叶斯排序反转、`CAP_DEC` 补齐 `BLOCKED`、`soft_cap_pct > 80` 与远端快照 `stale` 透传；`mcp-snapshot.ts` 改走 `capsules.ts` 规范扫描，彻底杜绝将私钥文件名 `attestation-key.json` 暴露为残页；修复 V16 全景沙盘每 1.5s 叠加监听器与拖拽断触；节流 `hooks.ts` 参谋陪伴锚并尊重 `quiet`；`install-plugin.ts` 升至 `14/14` 原子替换。

### 验证

- `npm run loc`（全仓 `src/**/*.ts` 严格 `<= 800` 行，合计 `15,737` 行）、`npm run typecheck`（`0` 错误）、`npm run build`、全量 `npm test`（`500/500` 全绿，0 失败 0 跳过）、`npm run install:plugin`（`14/14` 字节对齐）与 `node dist/hooks.mjs doctor --cwd . --offline --json`（`ok: true`）全部通过；运行时 `dependencies` 为 `{}`。

## [0.2.13] - 2026-12-02

### 新增

- **工作区自适应感知、多仓 Tracker 适配与四层计划路线绑定（[workspace.ts](./src/workspace.ts)、[config.ts](./src/config.ts)、[tracker-sync.ts](./src/tracker-sync.ts)、[mcp-reconcile.ts](./src/mcp-reconcile.ts)）**：
  - `hooks.ts` 登记近期活跃工作区并在单活跃仓未绑定时自动打开只读预览；`parseOriginTracker` 自动识别 GitHub / GitLab Origin，用户级配置跨平台时自动回退 `auto`；
  - `hufu_set_campaign` 支持立项确认后幂等同步远端 Milestone、`stream:*` 标签与工单 Issue（合入或关单时自动回写关闭远端 Issue），并在 `today_workload` 提供今日合入数、外模派发数与进出 Token 聚合。
- **受控分支推送、自动建绑 MR/PR 与权限自检引导（[adapter.ts](./src/adapter.ts)、[mcp-reconcile.ts](./src/mcp-reconcile.ts)、[scripts/doctor.ts](./scripts/doctor.ts)、[skills/hufu-setup/SKILL.md](./skills/hufu-setup/SKILL.md)）**：
  - 新增 `workflow.auto_publish_mr` 可信预授权链路（严格经 `GIT_TRACE2_EVENT` 校验 `pre-push` 钩子，精准区分 `hook_failed`、`push_auth` 与 `tracker_auth`，自动幂等复用已有 MR/PR 并在缺权限时单线暂挂给出 `doctor` / `hufu_bind_mr` 引导）。
- **路由层降熵拆分与 3 梯队注水溢出 / 超时故障转移（[route-rank.ts](./src/route-rank.ts)、[review-prompt.ts](./src/review-prompt.ts)、[routing.ts](./src/routing.ts)、[config.ts](./src/config.ts)）**：
  - 将纯排序与提示词组装拆入 `route-rank.ts`（`132` 行）与 `review-prompt.ts`（`102` 行），`routing.ts` 净降至 `646` 行；新增 `effectiveExecutors` 统一合并 `ssh_hosts.<host>.executors`（支持局部字段覆写与声明式 `coding_tiers` / `review_tiers` 回填）；
  - 支持单执行器 `max_concurrency` 事务级原子限流、Tier 1 主力注水均衡 → Tier 2 溢位补位 → Tier 3 `escalation` 压轴救场、单票 `INFRA_TIMEOUT` 自动换人与主机近 1h 连续超时滑窗冷却（成功即清零连败计数）、票据标签 `thinking:*` 档位覆盖，以及仓内覆盖用户级 `coding_executors` 的透明告警。

### 修复与编排提效

- **20 路高并发压测稳定性根治（[local-runner.ts](./src/local-runner.ts)、[ssh-runner.ts](./src/ssh-runner.ts)、[remote-worker.py](./src/remote-worker.py)、[verify-gate.ts](./src/verify-gate.ts)、[autopilot.ts](./src/autopilot.ts)、[mcp-cards.ts](./src/mcp-cards.ts)）**：
  - 过滤 Grok 等流式 JSON 巨型 `signature` 帧，确保 `summary` 与 `review-summary.md` 提取脱敏助手正文；未知 SSH 主机 `status`/`cancel` 返回 `remote: 'unknown'` 不误判死亡；GC 白名单严格区分目录段与同名根普通文件（保护根文件 `dist` 不被误删）；
  - 同波次零文件交集（`changedFilesOverlap === false`）合入免除伪 `merge_base` 拒绝；`autopilot` 在手工补绑 `hufu_bind_mr` 后自动解封历史 `not_ready`，远端合入跳过无效本地工作树校验；`review_cap` 新增 `retry_impl` 携带最新审查摘要原地退回编码。
- **编排防空转与降本止损四项引擎修复（[adapter.ts](./src/adapter.ts)、[remote-worker.py](./src/remote-worker.py)、[verify-gate.ts](./src/verify-gate.ts)、[review-prompt.ts](./src/review-prompt.ts)）**：
  - `ensureWorktree` 新建或同步工作树时自动为已声明忽略的 `node_modules` / `.venv` 建立目录 Junction/软链，彻底消除新工作树首轮因缺依赖报错 `Cannot find module '.../tsc'` 的整轮 Token 浪费；
  - `summarizeVerifyFailure` 改为提取关键 `✖`/`Error` 报错行与输出尾部（替代原截头 800 字导致失败栈被前排 `✔` 淹没的缺陷），并将单轮进审门禁自动打回硬封顶在最多 2 轮返修（超限立停生成 `gate_cap` 卡防 8 跳空转）；
  - 审查提示词强制禁用重型外部审查 Skill 与构建/测试命令，直接聚焦 `Inline Diff` 极速盲审。
- **看板工作区续绑与执行器徽章统一聚合（[mcp-snapshot.ts](./src/mcp-snapshot.ts)、[mcp-bulletin.ts](./src/mcp-bulletin.ts)、[ui/views.ts](./src/ui/views.ts)、[ui/panel.ts](./src/ui/panel.ts)）**：
  - 修复 `revision` 递增间隙 `lastImpl` 查空回退裸 `author_family` 把同一模型拆成两个标签的问题，任务行徽章与顶部汇总条（不限 3 项截断，含原地重试排队票）统一按规范执行器显示名聚合，同时恢复重启续绑、今日统计午夜保留与窄栏加高沙盘。

### 验证

- `npm run loc`、`npm run typecheck`（`0` 错误）、`npm run build`、`npm run install:plugin`（`13/13` 字节对齐）与 `npm run doctor -- --offline --json`（`ok: true`）全部通过；全部 `src/**/*.ts` 单文件严格 `<= 800` 行，运行时 `dependencies` 为 `{}`。

## [0.2.12] - 2026-12-02

### 新增

- **Plan 级有界无人值守闭环（[autopilot.ts](./src/autopilot.ts)、[mcp-reconcile.ts](./src/mcp-reconcile.ts)、[mcp-server.ts](./src/mcp-server.ts)、[hooks.ts](./src/hooks.ts)）**：
  - 新增 `node dist/hooks.mjs autopilot --cwd <repo> [--tickets ...] [--interval 3000] [--max-minutes 360]` 有界伴随驱动器，基于 SQLite `BEGIN IMMEDIATE` 30s 原子 PID 租约实现 Single Active Driver Lease（外部 `autopilot` 存活时 IDE `mcp-server` 自动退让 `syncInflight`、动态绑定 `reconcileOnBoot` 与 Paced Burst 定时器，租约丢失立即中止副作用退出）；
  - 实现同 `review_group` 领域内多线按 `(wave, id)` 偏序串审接力（前序审查结论核对 `head_sha` 后与 `allowed_files` 一并透传后序，异领域组保持并行），并在本地合入冲突时自动 `merge --abort` 保护主干干净、建 `merge_conflict` 卡安全泊车至 `waiting_human`；
  - 严守 `D-09` 可信边界：`workflow.final_verify_commands` 仅从受信任用户配置或 `trusted_workspaces` 加载（不可信仓及 `hufu_set_campaign` 注入均被拦截，公开快照隐藏命令正文并遮蔽回显敏感参数），在主工作树核验本轮新合入提交祖先关系后执行终验，落盘脱敏晨报至 `git-common-dir/hufu/autopilot-report.md` 并按收敛态退出；
  - 看板顶栏（`#ap-pill`）与总览（`.ap-strip` + `· 串审排队`）实时展示经进程存活核验的无人值守进度，断连期间自动降级为「重连核验中」防僵尸绿灯。
- **四层领域模型、水墨合流全景沙盘与显性信源打标（[panorama.ts](./src/ui/panorama.ts)、[store.ts](./src/store.ts)、[mcp-bulletin.ts](./src/mcp-bulletin.ts)、[token-ledger.ts](./src/token-ledger.ts)）**：
  - 升级 `State → Plan → Stream → Ticket` 四层结构（无损兼容自动补齐 `tickets.stream_id` 并输出 `StreamSummary` 与 `actor_from → actor_to` 流转链路），新增零依赖纯只读 SVG 水墨合流全景沙盘 `panorama.ts`；
  - 拆分审查角色效率独立计分曲线（`90s~480s`），新增跨进程幂等追加的 `usage-ledger.jsonl` 外模用量账本，并在控制面文本响应与参谋规范统一启用 `【虎符 · 态势/派单/因果/无人值守战报】` 显性信源前缀。

### 修复与重构

- **跨仓/会话物理隔离与看板断连无感自愈（[mcp-server.ts](./src/mcp-server.ts)、[mcp-snapshot.ts](./src/mcp-snapshot.ts)、[hooks.ts](./src/hooks.ts)、[panel.ts](./src/ui/panel.ts)、[verify-gate.ts](./src/verify-gate.ts)）**：
  - 根治未锚定项目时误抓取首个历史仓、新对话残留旧窗压缩计数与跨仓运行时缓存串扰问题，未绑定时返回显式 `unbound: true` 快照并按会话 `conversation_id` 精确重置 `compactions / reanchors`；
  - 将 `uiToken` 持久化至本机 `~/.hufu/ui-token`（`0600`），移除面板 `connState === 'stale'` 永久冻结逻辑，遇到 `token_stale` 时通过 `app.readServerResource({ uri: 'ui://hufu/panel' })` 无感刷新令牌自动重连；修复 `compact: true` 冲空面板在飞列表、同步 `runOneVerify` 阻塞 MCP 事件循环及校验子进程误带 `HUFU_WORKER` 环境变量三大稳定性缺陷。
- **全仓模块化降熵拆分（`D-11`）**：
  - 将巨石文件按高内聚边界拆分为 `cli-usage.ts`、`runner-shared.ts`、`verify-gate.ts`、`routing.ts`、`mcp-submit.ts`、`mcp-bulletin.ts`、`ui/views.ts`、`ui/panorama.ts` 与 `autopilot.ts`，在合入全部 `0.2.12` 新能力后将 `src/` 总行数从 `12,457` 行净压缩至 `11,591` 行，全部 29 个 `src/**/*.ts` 单文件严格 `<= 800` 行，保持运行时零依赖（`dependencies: {}`）。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/local-runner.mjs`、`dist/ssh-runner.mjs`、`dist/remote-worker.py`、`dist/app.html`）
- `npm test` 全部通过（`218/218` 用例全绿、0 失败 0 跳过）
- `npm run loc` 通过（`src/` 合计 `11,591` 行，单文件最大 `785` 行；`package.json` 运行时 `dependencies` 为 `{}`）
- `npm run install:plugin` 与 `npm run doctor -- --offline --json` 返回 `ok: true`

## [0.2.11] - 2026-12-01

### 新增

- **内置零 Token 事件唤醒（[watch.ts](./src/watch.ts)、[hooks.ts](./src/hooks.ts)、[mcp-snapshot.ts](./src/mcp-snapshot.ts)）**：
  - 将零 Token 事件唤醒命令收编为插件内建能力 `node dist/hooks.mjs watch --cwd <repo>`（按需懒加载 `node:sqlite`，避免在普通钩子静默路径引入 stderr 噪声，并在静默轮询期间推进基线游标）；
  - 提交单票（`hufu_submit_ticket`）或波次（`hufu_submit_wave`）时自动返回可直接挂后台的 `watch_cmd`。
- **多 CLI 真实用量账本与额度探针桥接（[token-ledger.ts](./src/token-ledger.ts)、`telemetry-bridge`）**：
  - 新增 5 种 headless CLI（Claude / Codex / Gemini / Grok / Pi）真实 token 用量提取器与只追加账本（`token-ledger`），缺失字段保持 `null` 而不臆测补齐；
  - 新增 fail-open 额度探针桥接（优先读取 Orca 实时窗口限流，降级回退快照并自动脱敏凭据）。
- **远端无状态哑执行器（[remote-worker.py](./src/remote-worker.py)、[ssh-runner.ts](./src/ssh-runner.ts)）**：
  - 将远端执行面抽离为独立无状态 Python 哑执行器 `dist/remote-worker.py`，仅负责子进程托管、流式采样与原始产物回传，由控制面 `finalizeRawResult` 统一解析裁决与脱敏，消除远端/本地两套逻辑分叉。
- **编排护栏与批量复核（[engine.ts](./src/engine.ts)、[store.ts](./src/store.ts)、[mcp-reconcile.ts](./src/mcp-reconcile.ts)、[mcp-snapshot.ts](./src/mcp-snapshot.ts)）**：
  - 新增 `allowed_files` 改文件越界与同波次写冲突守卫、`verify_commands` 审前本地验证门禁及跨进程验证锁（`verify_lock`）、`review_group` 同域任务合并审查协调与卡点接管卡片；
  - 升级 `formatWhy` 提供人类可读的票据卡点归因与下一步动作指引。
- **环境自检与架构地图（[doctor.ts](./scripts/doctor.ts)、[ARCHITECTURE.md](./docs/ARCHITECTURE.md)）**：
  - 新增 `npm run doctor`（支持 `--offline --json`），覆盖 Node.js 24 / `node:sqlite`、Git、配置分层校验、Windows `.cmd`/`.mjs` 外部执行器可达性、`UNC` 路径安全拦截与已安装插件一致性体检，并补齐 `0.2.11` 架构地图文档。

### 修复与加固

- **评分与归因真实化（[store.ts](./src/store.ts)、[engine.ts](./src/engine.ts)、[adapter.ts](./src/adapter.ts)）**：
  - 修复跨 `head_sha` 洗分、真实派发失败漏记分、派发命令行与退出归因错位及审计日志脱敏问题；
  - 上报真实 runner 元数据并修复由 `stderr` 关键字误判引发的假性额度冻结（`quota_from_stderr`）。
- **观测式超时与存活守护（[local-runner.ts](./src/local-runner.ts)、[adapter.ts](./src/adapter.ts)）**：
  - 基于真实流式输出与文件活动状态驱动超时判定，避免有产出的慢任务被静态阈值提前强杀；
  - 补齐 `--mark` 进程命令标记校验、PID 复用保守 `unknown` 判定、Windows 内置 Codex 评审参数预设（`--ephemeral -`，避免受限于读沙箱）以及通用卡片 `stop` 与 `review_stuck` 接管状态机修复。
- **控制面拆分、卫生门禁与看板打磨（[mcp-server.ts](./src/mcp-server.ts)、[mcp-cards.ts](./src/mcp-cards.ts)、[panel.ts](./src/ui/panel.ts)、[admission.ts](./src/admission.ts)、[hygiene.test.ts](./tests/hygiene.test.ts)）**：
  - 将 `mcp-server.ts` 模块化拆分为 `mcp-snapshot.ts`、`mcp-cards.ts`、`mcp-reconcile.ts` 并强化控制面响应与命令参数的展示期脱敏；
  - 校准实测 headless CLI 内存准入基线、打磨只读看板自适应紧凑水位，并将 `tests/hygiene.test.ts` 升级为覆盖 `src/` 与 `scripts/` 的递归静态卫生检查。
- **依赖基线对齐、未提交自救与停止竞态加固（[adapter.ts](./src/adapter.ts)、[remote-worker.py](./src/remote-worker.py)、[engine.ts](./src/engine.ts)、[store.ts](./src/store.ts)、[mcp-reconcile.ts](./src/mcp-reconcile.ts)、[mcp-cards.ts](./src/mcp-cards.ts)）**：
  - `depends_on` 依赖解锁后对尚未动手且干净的下游 worktree 自动执行安全 fast-forward 对齐最新基线（支持远端 tracker `origin/<target_branch>` 探测，并前置 `--no-renames` 新增/重命名路径碰撞检测防止覆盖本地忽略文件，审计记录 `base_synced`）；
  - 强化编码阶段提交硬约束；工作树存在未提交改动时在同修订内提供一次自动补提交提醒（`clean_commit_nudge`），仍失败则生成带状态摘要与 `retry_impl` / `stop` 的 `clean_commit` 接管卡片，且全量汇总历史所有已完工 `impl` 家族确保跨家族审查隔离；
  - `stopTicket` 与 `answerCard` 停止分支在异步取消前先持久化跨进程 `stop_intent` 锁，并在起派、审查、合入认领（`claimBranchMerge`）及 `adapter.start` 返回前后做事务级核验，关闭停止/重入竞态窗口。
- **引导规范统一与开源首页精装修（[SKILL.md](./skills/hufu-setup/SKILL.md)、[README.md](./README.md)、[README.en.md](./README.en.md)、[ARCHITECTURE.md](./docs/ARCHITECTURE.md)）**：
  - 移除示例用户配置中的过时硬编码 `admission` 覆盖，在 `hufu-setup` 补充 Codex `--json` / Grok `streaming-json` / `pi` 无审批参数推荐与 `npm run doctor` 自检步骤；
  - 更新中英文首页 Hero 视觉、补充 `10 秒闭环流水线` Mermaid 图、5 维工程壁垒对比、5 大主题核心能力、`0.2.11` 与 `13` 文件插件清单说明；在 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) 补齐四层配置隔离与 Worker 零信任环境剥离表，并将一期归档文档迁移至 [docs/archive/](./docs/archive/)。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/local-runner.mjs`、`dist/ssh-runner.mjs`、`dist/remote-worker.py`、`dist/app.html`）
- `npm test` 全部通过（`204/204` 用例全绿、0 失败 0 跳过）
- `npm run loc` 通过（`src/` 合计 `12,457` 行；`package.json` 运行时 `dependencies` 为 `{}`）
- `npm run install:plugin` 与 `npm run doctor -- --offline --json` 返回 `ok: true`（已安装插件 `13/13` 一致）

## [0.2.10] - 2026-11-30

### 修复与改进

- **多工作区 / 多项目物理隔离与侧边栏串台修复（[workspace.ts](./src/workspace.ts)、[types.ts](./src/types.ts)、[mcp-server.ts](./src/mcp-server.ts)、[panel.ts](./src/ui/panel.ts)、[panel.css](./src/ui/panel.css)）**：
  - 修复 `isSelfPluginDir()` 将带 `.git` 的插件源码仓库本身误判为安装目录导致拒绝绑定的问题；
  - 将 MCP 控制面从全局单仓实例升级为「多工作区上下文池（`ctxPool`）」，不再因首个绑定的项目锁死整个进程或无故报 `cwd_conflict`（仅显式设置 `HUFU_CWD` 时保持严格锁定），同时按 `ticket_id` / `card_id` 精确归属路由，并响应 `notifications/roots/list_changed` 自动跟随当前活动项目，确保每个仓库各自读写自己的 `hufu.sqlite`、绝不串台；
  - 区分 Antigravity 宿主表面语义：从对话内打开的右侧面板（`aux_pane`）严格聚焦锁定当前项目；从左侧全局栏打开的总看板（`global`）在顶栏提供紧凑只读项目切换器，支持多项目间独立秒切观测。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/local-runner.mjs`、`dist/ssh-runner.mjs`、`dist/app.html`）
- `npm test` 全部通过（`96/96` 用例全绿、0 失败 0 跳过）
- `npm run loc` 通过（`src/` 合计 `9,532` 行；`package.json` 运行时 `dependencies` 为 `{}`；全仓开源卫生正则 `git grep` 零私有信息命中）

## [0.2.9] - 2026-11-30

### 新增

- **两轮收敛、第 2 轮增量复核锁与防挑刺审查护栏（[engine.ts](./src/engine.ts)）**：
  - `beginReviews()` 拦截同提交重复复审：若工作树当前 `head_sha` 等于上一轮失败审查提交 `prevFail.head`，直接阻断并挂出 `card:<id>:same_head:<rev>`（`same_head_after_fail`），要求产生新提交后方可复核；
  - `beginReviews()` 与 `continueReviewRound()` 在第 2 轮（`review_fails >= 1`）通过 `isAncestor(prevFail.head, head_sha)` 自动收窄 `diff_base` 为 `prevFail.head`（若分支历史已改写则回退至全量基线并保留 `review_bound.merge_base` 不被覆盖），同时通过 `buildReviewPrompt()` 注入上一轮阻塞摘要、强制锁死「仅核对上轮阻塞项是否修好及修法有无新阻塞、禁止扩面找新边角与报建议」，并明确写出 4 条防挑刺硬规则（真实用法触发路径、多条件凑齐算建议不判 `FAIL`、同类问题归并报全、普通单测降权审查）。
- **两轮熔断负责人裁决闭环（[engine.ts](./src/engine.ts)、[mcp-server.ts](./src/mcp-server.ts)）**：
  - `submitReview()` 达 `max_review_fails`（默认 `2`）后，`card:<id>:review_cap:<rev>` 选项升级为 `['approve_override', 'retry_review', 'stop']`；
  - 新增 `verifyApproveOverride()`，对 `approve_override` 实时核验工作树干净且 `HEAD` 与已入审 `review_bound.head_sha` 一致，通过后写入 `owner_override` 审计并转 `ready_to_merge`；`autoMergeEvidenceOk()` 同步支持基于 `cards.decision = 'approve_override'` 与 `owner_override` 审计凭证的可信自动合入放行；
  - 修复 `retry_review` 清零漏洞：不再将 `review_fails` 重置为 `0`，改为置为 `Math.max(0, Math.min(maxReview, 2) - 1)`，严格只多放行 1 轮返修复核。
- **开箱即用双场景适配与引导（[README.md](./README.md)、[README.en.md](./README.en.md)、[hufu-setup](./skills/hufu-setup/SKILL.md)、[rules/AGENTS.md](./rules/AGENTS.md)）**：
  - 精简 [user-config-local.example.json](./examples/user-config-local.example.json)（纯本机开发）与 [user-config-remote-ssh.example.json](./examples/user-config-remote-ssh.example.json)（本机控盘 + 自有远端 Linux SSH 算力机），直接复用内置 5-CLI 预设、消除过时 `executors` 覆写与默认不存在的探针路径；
  - [hufu-setup](./skills/hufu-setup/SKILL.md) 与中英文 README 补齐双场景分流清单、非登录 SSH 冒烟探测与 `Windows PowerShell / macOS / Linux` 插件安装指引；[rules/AGENTS.md](./rules/AGENTS.md) 明确参谋手动与自动审查统一遵守 2 轮封顶规则。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/local-runner.mjs`、`dist/ssh-runner.mjs`、`dist/app.html`）
- `npm test` 全部通过（`94/94` 用例全绿、0 失败 0 跳过）
- `npm run loc` 通过（`src/` 合计 `9,337` 行；`package.json` 运行时 `dependencies` 为 `{}`；全仓开源卫生正则 `git grep` 零私有信息命中）

## [0.2.8] - 2026-11-30

### 新增

- **动态宿主机健康准入与 Paced Burst 渐进放行**：新增 [admission.ts](./src/admission.ts)、[adapter.ts](./src/adapter.ts) `hostProbe` 与 [ssh-runner.ts](./src/ssh-runner.ts) `host-probe`，按宿主机内存、负载比、可用磁盘与最近 60 秒 429 频次分 `green / yellow / red` 三区门控（`inFlight === 0` 单票保底滴灌与可配置 `admission` 阈值），并在 [engine.ts](./src/engine.ts) / [mcp-server.ts](./src/mcp-server.ts) 实现分批渐进拉起与按主机隔离的 429 记录。
- **瘦提交 `hufu_submit_ticket` 与整波次原子 DAG 提交 `hufu_submit_wave`**：[mcp-server.ts](./src/mcp-server.ts)、[adapter.ts](./src/adapter.ts) 与 [ssh-runner.ts](./src/ssh-runner.ts) 支持仅传 `id` / `title` 自动派生分支、解析 `base_sha` 并按需初始化隔离工作树（`resolve-ref` / `ensure-worktree`），以及单次原子校验环路依赖并持久化整波次的 `hufu_submit_wave`。
- **主机级公共环境与远端非登录探活**：[types.ts](./src/types.ts)、[mcp-server.ts](./src/mcp-server.ts) 与 [ssh-runner.ts](./src/ssh-runner.ts) 新增 `runner.ssh_hosts.<host>.env`（执行器 `env` 可逐键覆盖，两者均不落盘 `state.json`）；[hufu-setup](./skills/hufu-setup/SKILL.md) 补齐非登录 SSH 环境目录（`PI_CODING_AGENT_DIR`、`CODEX_HOME`、`PATH`）与只读鉴权探活指引。
- **失败票原地重试（`hufu_append_input(..., retry: true)`）**：[engine.ts](./src/engine.ts) 新增 `retryInPlace()` 并在 `hufu_append_input` 支持 `retry: true`，原地重置 `failed` 票的连续失败计数与退避冷却并重新入队（同步校验工作树/分支未被后继活跃票占用），无需作废旧票重提。
- **Orca 对齐 5-CLI 内置预设与本机内联审查脱敏**：[local-runner.ts](./src/local-runner.ts) 与 [ssh-runner.ts](./src/ssh-runner.ts) 对称内置 `claude`、`codex`、`gemini`、`grok`、`pi` 预设，并让本机 `local-runner` 对称支持 `review_diff_mode: "inline"` 与先全量脱敏再截断，详见 [RUNNER-PROTOCOL.md](./docs/RUNNER-PROTOCOL.md)。
- **看板宿主机健康胶囊、Antigravity 原生主题自适配与 Swarm 式瀑布流减噪**：[panel.ts](./src/ui/panel.ts) 与 [panel.css](./src/ui/panel.css) 顶栏新增只读 `#host-pill` 宿主机健康胶囊，默认 `themePref: "auto"` 跟随宿主 `getHostContext()` / `onhostcontextchanged` 与 CSS 变量同步亮暗主题（支持 `auto → light → dark`）；移除总览与战报中 `按批次 / 第 X 波` 折叠分组，改为按任务编号（`tk-id`）与北京时间（`UTC+8`）展示的 Swarm 式任务瀑布流（默认展示「全量流水」，保留「交付纪要」视图）；严格限定仅已合入（`merged`）在顶栏、任务行与门禁横幅显示实心绿点，已过检待合入统一改为空心绿环，并以北京时间 `00:00` 为界自动收起前一日已合入及已取消任务（勾选「显示历史已合入 / 已取消」可随时展开），降低长期项目对注意力的争夺。

### 修复与加固

- **工作树与分支安全边界**：[adapter.ts](./src/adapter.ts) `ensureWorktree` 与 [ssh-runner.ts](./src/ssh-runner.ts) `_parse_worktrees` 校验 `git worktree list --porcelain` 注册状态及目标分支提交，在非 Windows 卷区分路径大小写，拒绝覆盖游离目录、已注册他支或指向不同 commit 的同名分支，并返回 `branch_created` 标志；[mcp-server.ts](./src/mcp-server.ts) 与 [store.ts](./src/store.ts) 通过 SQLite `acquireMetaLock` 为提交流程提供带 30 秒心跳续约的跨进程串行锁 `withSubmitLock` 并在最终入库事务二次复核持锁与工作树占用，`rollbackPreSubmit()` 逐项核对活跃占用并透传 `keep_branch` 至本机/内置 SSH `gc`（仅在新建分支时删分支、对非内建外部 Runner 拒绝发送以防误删既有分支），[engine.ts](./src/engine.ts) `savePromptExclusive()` 原子创建且结合提交窗口防复写与误清；单票与波次内显式 `target_branch` 无法解析时均直接报错（不因波次 `HEAD` 回退而放行）；`uniqueSlug` 缩短并在 `hufu_submit_wave` 按宿主机隔离 `worktree`/`branch` 且顺序对称拦截碰撞；本机与远端 `resolve-ref` 均严格校验证明为合法 commit（不被同名轻量 tag 劫持且远端强制要求 `host_cfg.repo_dir`）。
- **内联审查脱敏与 UTF-8 引用解析**：[env.ts](./src/env.ts) `redactInlineDiff`、[local-runner.ts](./src/local-runner.ts) 与 [ssh-runner.ts](./src/ssh-runner.ts) `redact_inline` 对称补齐 PEM 私钥、Slack 凭据、转义引号/JSON 与未加引号多行键值及跨 `\ No newline at end of file` 的多行 `Bearer` 遮蔽，坚持先整段匹配多行私钥/`Bearer`/键值再兜底独立令牌，并消除全局忽略大小写标志以免紧随 `Bearer` 行的正常代码 `continue` 被误吞；远端 `resolve-ref` 支持 UTF-8 分支名并优先解析 `refs/heads/<ref>`。
- **信任隔离、家族防自审与主机级 429 隔离**：[types.ts](./src/types.ts) `stripUntrusted` 拦截不可信非对象配置区块覆写（`runner`、`tracker`、`workflow` 等）并在主控显式配置 `tracker.kind` 时无条件阻止仓内配置跨平台改写（含域名包含 `github`/`gitlab` 的自托管实例）；新增 `resolveExecutorFamily()` 与内置 `pi` 家族映射，[mcp-server.ts](./src/mcp-server.ts) 热重载同步更新 `engine.sshHosts` 且在 `computeMergeGate` / `autoMergeEvidenceOk` 统一使用宿主机级家族解析，[engine.ts](./src/engine.ts) 在 `beginReviews` 与 `continueReviewRound` 的 `store.tx` 事务内二次核验作者/审查不同家族（并在无待审项竞态时安全转为 `nothing_pending -> maybeReady`）且按宿主 `hostActiveCount` 原子核查 `max_concurrency`；`executorFreezeKey()` 对远端主机与含冒号执行器名做转义隔离，避免 429 冷却串台。
- **准入红线、并发收口与波次原子回滚**：[admission.ts](./src/admission.ts) 将 `disk_low` 与 `load_high` 置于 `mem_low` 之前，[mcp-server.ts](./src/mcp-server.ts) `admissionFor` 仅在磁盘/负载/429 均未触红时启用低内存单票滴灌；[store.ts](./src/store.ts) `hostActiveCount()` 精准叠加在飞派发、未结 `cancel_uncertain` 卡片与无卡 `cancel_uncertain` 票据并在 SQLite `BEGIN IMMEDIATE` 事务内原子强制 `maxHostInFlight`、支持顺序完成双审；`hufu_submit_wave` 先写工作树（全程 `try/catch` 回滚）与 prompt 后入库并按波次规模放大 `kick_pending` 租约及节流异常清理防止多进程抢跑与死租；[RUNNER-PROTOCOL.md](./docs/RUNNER-PROTOCOL.md) 对齐 `host`、`branch_created`、`repo_dir` 与 `gc` `keep_branch` 外部契约；[mcp-server.ts](./src/mcp-server.ts) `trackKeyOf` / [panel.ts](./src/ui/panel.ts) `rowKeyOf` 按宿主机隔离轨道分组，`done` 列表按最近更新时间统一排序。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/local-runner.mjs`、`dist/ssh-runner.mjs`、`dist/app.html`）
- `npm test` 全部通过（`92/92` 用例全绿、0 失败 0 跳过）
- `npm run loc` 通过（`src/` 合计 `9,193` 行；`package.json` 运行时 `dependencies` 为 `{}`；全仓开源卫生正则 `rg` 0 命中）

## [0.2.7] - 2026-11-30

### 新增

- **远端内联审查 Diff 喂审（`review_diff_mode: "inline"`）**：[types.ts](./src/types.ts)、[engine.ts](./src/engine.ts) 与 [ssh-runner.ts](./src/ssh-runner.ts) 支持在远端审查前按统一验证后的 `base_sha..head_sha` 与字节上限（默认 `122880` 字节）生成 `git diff` 与 `--stat` 内联附加到 `prompt.txt`，规避只读沙箱受限环境下的容器阻塞；缺少合法 SHA 或 `git diff` 失败时直接 `SPAWN_FAIL` 阻断，绝不静默放行无补丁审查。
- **远端 SSH 返修上下文透传（`context_text`）**：[ssh-runner.ts](./src/ssh-runner.ts) 在远端派发 `start` 时随 payload 一并携带 `context_text` 并落盘为 `<rdir>/context.json`（`0600` 权限），同步将 `prompt.txt` 与 `state.json` 中的本机 Windows/正反斜杠 `context.json` 路径改写为远端真实路径，彻底解决 Windows 主控 + Linux 远端解卡返修指令丢失问题。
- **看板版本胶囊与自适应准实时刷新**：[mcp-server.ts](./src/mcp-server.ts)、[panel.ts](./src/ui/panel.ts) 与 [panel.css](./src/ui/panel.css) 在构建期注入单一 `__HUFU_VERSION__` 与服务端版本对比横幅，支持 `1.5s / 3s / 8s` 自适应刷新、焦点回流唤醒、隐藏标签页暂停与 `token_stale` 停轮询；本地每秒平滑递增运行耗时，且仅 `.tick-elapsed` 变更时不重建视图 DOM，避免轮询丢失键盘焦点。
- **全仓规范与说明对齐**：补充 `dist/ssh-runner.mjs`、`runner.ssh_hosts`、`{thinking}`、`context_text` 说明与规则优先级约束；构建与安装清单对齐 `assets/` 并内置缺失入口/版本不一致硬门禁；`package-lock.json` 正式入库支持直接 `npm ci`。

### 变更

- **默认忽略目录跟随插件升级**：[types.ts](./src/types.ts) 中省略 `gc.allowed_ignored_dirs` 即继承内置最新默认（支持 `@defaults` 显式展开、`extra_allowed_ignored_dirs` 追加、`exclude_ignored_dirs` 剔除）；旧自定义清单缺失内置目录时在 `config_meta.warnings` 提示；示例与初始化技能瘦身不再整段抄写默认列表。
- **独立提示词命名空间与脱敏复用**：[engine.ts](./src/engine.ts) 迁移票据提示词至 `tickets/v2/<prefix>_<sha8>/prompt.md` 并对历史唯一 ASCII/中文旧目录做无冲突兼容回读；[env.ts](./src/env.ts) 抽离单一 `redactSecrets()` 共用脱敏器，统一覆盖 [hooks.ts](./src/hooks.ts) 与 [mcp-server.ts](./src/mcp-server.ts)。

### 修复

- **不可信仓库与状态边界加固**：未列入 `trusted_workspaces` 的仓库配置完整校验并剥离不匹配或无 `origin` 的 `tracker` 配置与 `gc` 白名单扩写，`configSignature()` 纳入远端 `origin` 变化并绑定完整 `probeIdentityOf` + `mr_iid` 详情重验；`writeStateMd()` 改用随机名 + `O_EXCL` 排他写防外部符号链接替换；`readPanelHtml()` 移除仓库内 `cwd/dist/app.html` 回退；`reconcileTicketMerge()` 在 `viaDirect` 与 `viaAncestor` 均严禁 `curSha === base_sha` 零提交票误核销。
- **跨实例 GC 并发锁、POSIX 进程组清理与协议硬化**：[engine.ts](./src/engine.ts) 对 `gc_lock` 释放、`persistDrop` 与收尾更新执行事务内 `owner` CAS 核验并保护本进程活跃 GC；[local-runner.ts](./src/local-runner.ts) 在 POSIX 使用独立进程组查杀与组存活判定并关闭 `spawn` 后立即取消窗口；[hooks.ts](./src/hooks.ts) 修复 `highToken`（360k）高水位短路并扩展 `gldt-`/`glrt-`/`AKIA`/`AIza`/多行 `Bearer` 及 `-` 边界脱敏（先脱敏后截断）与 UID 隔离临时目录；[mcp-server.ts](./src/mcp-server.ts) 加固 LSP 单行 `Content-Length` 匹配、16KB 帧头/16MB 正文上限及战报/实时活动/因果链深层脱敏。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/local-runner.mjs`、`dist/ssh-runner.mjs`、`dist/app.html`）
- `npm test` 全部通过（`78/78` 用例全绿、0 失败 0 跳过，覆盖四层信任边界、`gc_lock` CAS、中文票号哈希与兼容、SSH `context.json` 路径改写与内联 Diff 失败闭环、零提交票禁直接核销、Hook/MCP 全链路脱敏、LSP 帧限与面板版本/轮询/状态边界）
- `npm run loc` 通过（`src/` 合计 `7,531` 行，较 `0.2.6` 收尾基线 `6,857` 行新增 `+674` 行；`package.json` 运行时 `dependencies` 为 `{}`；全仓开源卫生正则 `rg` 0 命中）
- 异家族独立只读复核（两轮内联代码与安全审计）：Round-1（9 项 P1 + 4 项 P2）与 Round-2 发现（含脱敏正则连字符边界回归及全部细化项）已全部修复并经 78/78 实测闭环

## [0.2.6] - 2026-11-30

### 修复与新增

- **废除 `Stop` 强拦截、改由 `PreInvocation` 软提醒（P0）**：[hooks.ts](./src/hooks.ts)、[hufu-handoff](./skills/hufu-handoff/SKILL.md) 与 [AGENTS.md](./rules/AGENTS.md) 彻底移除 `Stop` Hook 的 `decision: "continue"` 强拦截（根治桌面端模型正式回复被折叠或吞没的问题）；`Stop` 仅静默持久化转录扫描游标与会话健康投影并恒返空，滚动交接提示改为下一轮 `PreInvocation` 以轻量软提醒注入。
- **MCP 重载/重启侧栏显式断连提示（P0）**：[mcp-server.ts](./src/mcp-server.ts) 在旧侧栏使用过期 `_ui_token` 轮询 `hufu_ui_poll` / `hufu_ui_ticket_detail` 时返回 `token_stale` 错误码；[panel.ts](./src/ui/panel.ts) 与 [panel.css](./src/ui/panel.css) 新增 `#conn-banner` 警示条与「已断开」状态标识，彻底消除侧栏静默冻结假象。
- **拆分 `stopped`（已取消）与 `failed`（异常）统计（P1）**：[types.ts](./src/types.ts)、[mcp-server.ts](./src/mcp-server.ts) 与 [panel.ts](./src/ui/panel.ts) 将 `stopped` 从 `failed` 与全盘推进率分母中拆出（按 `已合 / (总数 - 已取消)` 计算，中性灰格 `.mx-cancel` 渲染）。
- **`hufu_reconcile` 批量核销终态未合旧账（P1）**：[mcp-server.ts](./src/mcp-server.ts) `hufu_reconcile` 新增 `include_terminal_non_merged?: boolean`（并在显式传 `ticket_ids` + `force_close: true` 时放行 `stopped`/`failed`），支持按 `MR`/`isAncestor` 自动或批量归档早年失败但已通过整合分支合入的旧票。
- **根治 `gc_queue` 阻塞堆积与新增 `hufu_gc_prune`（P1）**：[types.ts](./src/types.ts) 默认 `allowed_ignored_dirs` 扩充 `.pytest_cache`、`.mypy_cache`、`.ruff_cache`、`.vitest`、`coverage`、`htmlcov`；[engine.ts](./src/engine.ts) `gcWorktree()` 兼容 `0.2.4` 遗留空载荷与常规合并事件以 100% 自愈 `missing_worktree`；[adapter.ts](./src/adapter.ts)、[ssh-runner.ts](./src/ssh-runner.ts)、[mcp-server.ts](./src/mcp-server.ts) 与 [AGENTS.md](./rules/AGENTS.md) 新增受控 `hufu_gc_prune` 工具（默认 `dry_run=true` 只预览，需 `dry_run=false, confirm=true` 才清理，支持 `force_dirty` 且仅操作 `state='merged'` 非主工作树）。
- **交接快照三态展示与 8KB 可配上限（P1/P2）**：[hooks.ts](./src/hooks.ts)、[types.ts](./src/types.ts) 与 [hufu-handoff](./skills/hufu-handoff/SKILL.md) 将交接快照默认上限设为 `4096` 字节（`4KB`）、支持通过 `hooks.handoff.max_bytes` 放宽至 `8192` 字节（`8KB`）；[panel.ts](./src/ui/panel.ts) 细化三态展示（`本窗已建档` / `本窗待建档·可接棒 <owner>` / `无交接快照`），补强待合/异常票距今耗时与对账建议提示，并在战报按批次视图新增「折叠已完成批次」快捷开关。
- **水墨虎插件与看板双端 Logo 定稿**：定版高清精修去噪水墨虎徽章（[logo.png](./assets/logo.png) `512×512` 作为插件图标），并由 [build.ts](./scripts/build.ts) 将 `64×64` 高清微缩图（[logo-panel.png](./assets/logo-panel.png)）构建期内联进单文件 `dist/app.html`，同步展示于右侧看板顶栏 `<h1>虎符</h1>` 左侧及页面 favicon（零外链、适配暖白/暖暗双主题）。

### 验证

- `npm run typecheck`、`npm run build`、`npm test`（覆盖 `Stop` 零拦截与 `PreInvocation` 软提醒及冷却退避、`token_stale`、`stopped` 分母剥离、`include_terminal_non_merged`、历史 `missing_worktree` 自愈、`hufu_gc_prune` 预览与强清、`DEF_DIRS` 与 `8KB max_bytes`）全部通过

## [0.2.5] - 2026-11-30

### 修复与新增

- **修复内置 `ssh-runner` 拒绝含冒号 `dispatch_id`（P0）**：[ssh-runner.ts](./src/ssh-runner.ts) 的 `DISPATCH_RE` 放行 `:` 并提升上限至 256 字符（兼容 `<ticket>:<role>:<executor>:<rev>:<ts>-<n>` 规则）；`run_dir_for()` 将非 `[A-Za-z0-9._-]` 字符安全归一为 `_` 且校验目录未逃逸 `runs_root`。
- **修复 `hufu_reconcile` 缺失工作树自愈恒为空（P1）**：[engine.ts](./src/engine.ts) `gcWorktree()` 新增 `healMissingOnly?: boolean` 只核销不删目录保护分支（允许人工收口审计票据自愈并关闭 `gc_blocked` 卡片；工作树尚在磁盘时立即恢复原状态不触发删除），[mcp-server.ts](./src/mcp-server.ts) 中 `hufu_reconcile`（覆盖 `blocked`/`deferred`/`ready`）与 `syncInflight` 停止传入导致短路的 `() => false`。
- **对账提示与紧凑摘要可读性优化**：`hufu_reconcile` 未匹配合并且未传 `force_close` 时保留 `reason: "not_merged_yet"` 并附带变基/整合分支手动核销 `hint`；`hufu_board_summary({ compact: true })` 在摘要文本附带当前配置层与 `runner(host)`，并在结构体同步返回 `config_meta`。
- **插件元数据完善**：完善 [plugin.json](./plugin.json) 的 `displayName`、`logo`、`author`、`repository` 与 `suggestedPrompts`。

### 验证

- `npm run typecheck`、`npm run build`、`npm test`（含真实 `REMOTE_PY` 含冒号 `dispatch_id` 的 `start/status/cancel` 全链路测试，以及 `gc.auto_delete: false` 下 `hufu_reconcile` 自愈缺失工作树与不误删在盘工作树测试）全部通过

## [0.2.4] - 2026-11-29

### 新增与改进

- **内置零依赖通用 SSH 远端 Runner（`dist/ssh-runner.mjs`）**：[ssh-runner.ts](./src/ssh-runner.ts)、[types.ts](./src/types.ts) 与 [adapter.ts](./src/adapter.ts) 新增 `runner.ssh_hosts` 配置（仓内不可信 `.hufu/config.json` 自动剥离防注入），通过 `shell: false, windowsHide: true` 与超短 stdin 引导协议直连任意远端 Linux 算力机完成 `start` / `status` / `cancel` / `inspect` / `merge-base` / `is-ancestor` / `merge-local` / `gc` 全流程，彻底摆脱外部 Python Runner 依赖；配套新增本机与远端 SSH 双标杆配置模板（[user-config-local.example.json](./examples/user-config-local.example.json)、[user-config-remote-ssh.example.json](./examples/user-config-remote-ssh.example.json)）并升级 [hufu-setup](./skills/hufu-setup/SKILL.md) 四步初始化向导。
- **单仓多规划并行隔离、交接诊断态与压缩水位校准**：[hooks.ts](./src/hooks.ts) 新增多窗口分槽 `.hufu/handoffs/<owner>.md`、`SessionStart` 多槽位索引与 `接棒 <owner>` 精确加载；修复 `ownerMatchesConv` 同时兼容对话 UUID 前缀与 `sha256` owner；`inspectHandoff()` 细化 `bad_header` / `other_window` / `worktree_skipped` / `over_budget` / `stale` / `due` 诊断与 `slots` 列表；新增 `hooks.handoff.allow_worktree` 与压缩后 `tx_bytes_since_compaction` 重置；[mcp-server.ts](./src/mcp-server.ts) 新增 `plan.campaign_id` 对 `.hufu/states/<campaign_id>.md` 的隔离快照。
- **间接合入自动核销、人工收口工具、Worker 活性续命与 GC 自愈**：[mcp-server.ts](./src/mcp-server.ts) 新增 `hufu_reconcile` 与 `hufu_close_ticket` 参谋工具及巡检期 `isAncestor`/Squash 间接合入自动归档；[engine.ts](./src/engine.ts) 在编码提示注入定向单测约束，并在 `gcWorktree()` 对外部已删除的已合工作树自动自愈清理 `gc_queue` 与 `gc_blocked` 卡片；[local-runner.ts](./src/local-runner.ts) 与 [ssh-runner.ts](./src/ssh-runner.ts) 均实装「输出活跃自动续命宽限」防止长跑测试被超时误杀。
- **看板 11 项实战交互升级**：[panel.ts](./src/ui/panel.ts)、[panel.css](./src/ui/panel.css) 与 [mcp-server.ts](./src/mcp-server.ts) 新增顶部「上次同步 `HH:MM:SS` + 立即对账刷新 `↻`」按钮、增量水位与可点击「前轮欠账」中文明细、通用发版态势条（`current_version → next_version` + `readiness` + `checklist`，未设即隐）、`≤200` 格 1:1 点阵及默认隐藏已合入/已终止开关、工作组头「仅统计此刻在飞执行器 + 全桶守恒计数」、1 句话人性化门禁 + 折叠 7 项 + 内联 MR 详情与改动文件预览、默认按批次分组+彩色徽章+自动隐藏空 Token 栏的战报页，以及高对比分档着色 7 日/4 维评分图。

### 验证

- `npm run typecheck`、`npm run build`、`npm test`（含 `child_process` Windows 无窗静态守卫、`ssh-runner`、`reconcile`/`close_ticket`/GC 自愈、多窗 HANDOFF 与 `liveness grace` 全量用例）全部通过
- 运行时零依赖（`package.json` `dependencies` 为空），开源卫生扫描 0 命中

## [0.2.3] - 2026-11-29

### 修复与新增

- **安全四层配置分层与彻底去私有化（阶段整改项）**：[types.ts](./src/types.ts) 重构 `loadConfigWithSig()` 并提供联合层签名热加载 `configSignature()`：`~/.hufu/config.json` 受信任用户层（支持 `profiles`、`workspace_bindings`、`trusted_workspaces`、`runner` 与 `telemetry`）→ 仓内 `.hufu/config.json`（默认剥离并审计记录不可信命令、`extra_instructions` 与静默 `auto_merge`/`auto_delete` 开关，防止陌生仓库 RCE 与越权）→ 未跟踪 `.hufu/config.local.json`（可选授权开关与 `profile` 覆盖）→ `HUFU_CONFIG`/`HUFU_*` 显式覆盖；彻底删除插件目录自动扫描外部额度脚本、`examples/config.example.json` 运行回退，以及源内所有私有执行器与模型别名默认值；同步修复 `hufu_set_campaign` 写回时仅写差量策略字段。
- **Telemetry 感知调度大脑与异构 CLI 收口**：[engine.ts](./src/engine.ts) 将 `getTelemetry` 软门、`routing` 策略（`80%` 软红线避让、`burn_pressure` / 临期紧迫度排序、票据 `tags` 亲和、`coding_boost`/`review_boost` 重排、`roles`/`hosts` 过滤）收口至统一 `rankCandidates()` 管线，并将 `codex`/`gpt` 与历史别名统一归一化至 `'openai'`（支持 `review_mode: 'standard'`）；[adapter.ts](./src/adapter.ts) 支持 `runner.local_fallback` 混合调度、`detectTracker` 非 GitHub/GitLab 退回 `'local'`、独立 [env.ts](./src/env.ts) 环境变量防误杀隔离；[local-runner.ts](./src/local-runner.ts) 收紧精确预设匹配（防前缀误配写入权限）、修正 `{model}`/`--model` 传参位置、修复 `handleCancel` 终态回执与非阻塞超时查杀，并同步更新 [RUNNER-PROTOCOL.md](./docs/RUNNER-PROTOCOL.md) 与 Schema v5（`tickets.tags_json` + 主机维度 `worktreeBusy`）。
- **Antigravity 多环境防纠偏统一适配与纯只读 MCP 收官（阶段整改项）**：抽出统一 [workspace.ts](./src/workspace.ts) 消除仓根/Monorepo 子目录/Linked Worktree/非 Git 目录路径分裂；[hooks.ts](./src/hooks.ts) 解耦无 `STATE.md` 场景的 `HANDOFF.md` 压缩重锚与 `warnPrompt`、按工作树分片 `session-health.json`（保留近 5 个会话记录）、Linked Worktree `Stop` 静默保护工作树洁净、新增 Worker/Subagent 入口硬短路，并实装 `接棒` / `resume handoff` 一键快照注入；[mcp-server.ts](./src/mcp-server.ts) 彻底移除遗留 4 个 `hufu_ui_*` 写接口兑现纯只读面板铁律（并拒绝 `review_mode: 'none'` 自动合入），新增 [hufu-setup](./skills/hufu-setup/SKILL.md) 引导技能与 [user-config.example.json](./examples/user-config.example.json)。
- **总览全盘点阵进度条与 Swarm 风格可折叠工作组卡片**：[panel.ts](./src/ui/panel.ts) 与 [panel.css](./src/ui/panel.css) 将总览下方横向波次条重构为「顶部全盘状态点阵卡 + 纵向可折叠工作组卡片」——支持 `≤100` 条 1:1 交互点亮格（悬停看波次/任务/驱动 CLI，点击展开定位）与 `>100` 条百格归一；活跃工作组直接显示标题、驱动 CLI 分布与每条任务的执行器徽标，已收口批次自动折入底部归档栏，支持多波次长跑不变形。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/local-runner.mjs`、`dist/app.html`）
- `npm test` 全部通过（含四层配置安全信任边界、零外部额度脚本隐式扫描、Telemetry 路由排序、`tags` 亲和、无 `STATE.md` / 子目录 / Worktree / Worker 防纠偏六场景矩阵、精确预设与凭证保留、`review_mode='none'` 禁自动合入与纯只读 MCP E2E）
- 运行时零依赖（`package.json` `dependencies` 为空），开源卫生扫描 0 命中

## [0.2.2] - 2026-11-29

### 修复与新增

- **真实压缩检测与官方 Hook 协议对齐（阶段整改项）**：[hooks.ts](./src/hooks.ts) 废弃尾窗 64KB 裸字符串 `<CONTEXT_SUMMARY>` 扫描与 `Stop` 顶层 `metadata.user_markdown` 短路返回，改为游标增量 JSONL 结构化解析（优先识别 `CHECKPOINT(SYSTEM)`、统计 `USER_INPUT` 用户轮次与 `PLANNER_RESPONSE` 实测 `context_tokens`，兼容通用 `compact_boundary` 与体积缩水兜底），并将 `2MB` / `compactions >= 4` 换窗提醒与双语接棒口令迁入次轮 `PreInvocation` 的官方 `injectSteps[].systemMessage.metadata.user_markdown`；`session-health.json` 改为按当前活跃会话投影，彻底消除跨会话计数永增。
- **双层语义交接与安全边界闭环**：新增主会话语义交接层 `.hufu/HANDOFF.md`（硬上限 `3072 B`、5 段式并将「已定决策与已证伪死胡同」负向约束前置至第 2 段），`SessionStart` 仅注入无正文的纯元数据索引与双语接棒协议，`PreInvocation` 压缩重锚时对同窗口 `owner` 交接稿做 `lstatSync` 符号链接防御 + 路径校验 + 高置信凭据脱敏并包裹 `<hufu_handoff_snapshot>` 数据围栏注入；`Stop` 滚动检查点新增 `auto_init: false`（不侵入无关仓库）、压缩后未推进防毁锚保护与 Plan 模式未写入指数退避，同步在 [adapter.ts](./src/adapter.ts) `mergeLocal` 中精准排除 `.hufu/HANDOFF.md`。
- **去私有化内置技能与双罗盘只读看板**：新增开源通用极薄内置技能 [hufu-handoff](./skills/hufu-handoff/SKILL.md) 与 [rules/AGENTS.md](./rules/AGENTS.md) 指引；[types.ts](./src/types.ts) 与 [config.example.json](./examples/config.example.json) 扩展 `hooks.handoff.*` 与 `compaction_warn_count`；[mcp-server.ts](./src/mcp-server.ts)、[panel.ts](./src/ui/panel.ts) 与 [panel.css](./src/ui/panel.css) 将总览护航卡升级为纯只读「主会话双罗盘护航」（并列展示 `STATE.md` 真实水位与 `HANDOFF.md` 鲜活度/更新时刻/距今轮次/体积/骨架完整度与内联可复制接棒口令，零业务正文暴露）。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/local-runner.mjs`、`dist/app.html`）
- `npm test` 全部通过（54/54，含真实/超长 `CHECKPOINT` 流式增量解析、字面量抗误报、Plan 退避、双窗 hex `owner` 隔离、junction/symlink+TOCTOU/截断 PEM 脱敏、`mergeLocal -uall` 洁净门禁与看板只读 E2E）
- 运行时零依赖（`package.json` `dependencies` 为空，`npm run loc` `src/` 合计 4609 行）；同步异家族只读代码审查（异家族独立复核模型多轮复核收口全部长行/安全/隔离边界）与双语安装清单同步（含 `skills/`）

## [0.2.1] - 2026-11-29

### 修复与升级

- **Windows 静默子进程与零弹窗修复**：[mcp-server.ts](./src/mcp-server.ts) 为 `repoOriginHost()` 补全 `shell: false, windowsHide: true` 并对 `ctx.originHostMemo` 做会话级缓存，消除轮询路径同步 Git 调用带来的延迟与控制台闪烁；[store-engine.test.ts](./tests/store-engine.test.ts) 新增 `src/*.ts` 全部 `child_process` 调用的 `windowsHide: true` 静态防回归守卫。
- **主会话防偏移护航与上下文压缩检测**：[hooks.ts](./src/hooks.ts) 新增仓外持久化 `session-health.json`（按会话 `conversationId` 独立追踪转录基线，支持转录体积骤降与 `<CONTEXT_SUMMARY>`/`"compact_boundary"` 增量检测、`Stop` 跨事件挂起 `pending_reanchor` 并于下次 `PreInvocation` 强制全量重锚 `STATE.md`，同时保持 `Stop > 2MB` 零读取快路径）；[mcp-server.ts](./src/mcp-server.ts) 在 `snapshot().guard` 与 `.hufu/STATE.md` 顶部摘要中暴露 `compactions`、`reanchors` 与跨波次未收口 `prior_debt`。
- **实时动作探针与执行账本（Schema v4）**：[store.ts](./src/store.ts) 与 [types.ts](./src/types.ts) 无损升级至 Schema v4（`dispatches` 新增 `input_tokens`、`output_tokens`、`cache_read_tokens`、`duration_ms`、`live_activity`），提供 `liveBusyByExecutor()`；[local-runner.ts](./src/local-runner.ts)、[adapter.ts](./src/adapter.ts) 与 [engine.ts](./src/engine.ts) 实现 2 秒节流 `live.json` 动作采集（退出清理）、CLI 可选 JSON `usage` 提取（无上报不伪造 0）与调度耗时/Token 账本落库；`hufu_set_campaign` 支持写入 `plan.wave_slots` 波次约定插槽。
- **Claude 编辑部暖纸 4 页签极简看板**：重写 [panel.css](./src/ui/panel.css) 与 [panel.ts](./src/ui/panel.ts) 为 Claude 暖纸色调（浅色 `#FAF9F5`/`#FFFFFF`，暖暗 `#191817`/`#22211F`）与离线 `Noto Serif SC`/`Noto Sans SC` 排印，去除全部玻璃模糊、渐变、跳动秒表与右侧覆盖抽屉，全部详情均原位向下展开；总览新增「主会话防偏移护航」盾与有状态波次视图，战报默认按票据归并「交付纪要」与按 `dispatch_id` 去重的 3 列执行账本，策略页实现窄屏防折行右对齐忙闲与明确中文重置时长（无遥测时优雅隐藏额度条）。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/local-runner.mjs`、`dist/app.html`）
- `npm test` 全部通过（53/53，含 Schema v4、跨会话与偏移窗口压缩重锚、Windows 无窗静态守卫、实时探针与 `guard`/`busy_executors` E2E）
- 运行时零依赖（`package.json` `DEPS=0`，`npm run loc` 总计 4159 行），开源卫生扫描 0 命中
- 异家族只读独立复核（编码/复核执行器与异家族独立复核模型，两轮封顶）：Round-1 与 Round-2 检出的跨 `Stop`/`PreInvocation` 悬空 `pending_reanchor`、并发多会话基线隔离（并入按 `conversationId` 隔离的游标文件）、64KB 滑窗偏移追踪、回退路径工作树校验、数值字段 XSS 收敛与战报 `dispatch_id` 去重/保留未上报 `null` 等全部问题均已修复并通过 53/53 单测实证收口

## [0.2.0] - 2026-11-29

### 新增与通用化

- **内置零依赖通用 Runner（`dist/local-runner.mjs`）**：[local-runner.ts](./src/local-runner.ts)、[adapter.ts](./src/adapter.ts) 与 [build.ts](./scripts/build.ts) 内置脱离式本地无头 Runner（仅限 `host: "local"`），原生预设 `claude`、`codex`、`gemini`，并支持在 `.hufu/config.json` 通过 `runner.executors` 自定义任意 CLI 命令/参数模板/提示词传参模式（`stdin`/`file`）与 `runner.families` 自定义家族归类；显式配置外部 Runner（如 Python 脚本）即使沿用旧省略池也继续 100% 向后兼容。
- **配置默认通用化与能力发现去耦合**：[types.ts](./src/types.ts)、[engine.ts](./src/engine.ts) 与 [mcp-server.ts](./src/mcp-server.ts) 将默认配置切换为 `tracker.kind: "auto"`、`runner.command: "builtin"`、`coding_executors: ["claude", "codex"]`、`review_executors: ["codex", "claude", "gemini"]`、`workflow.review_mode: "single"` 与 `enabled_skills: []`；扩展通用模型家族映射（`claude`、`gemini`、`deepseek`、`qwen`、`opencode`、`gpt`），空白仓库 `detectCapabilities()` 动态扫描项目 `.agents/skills` 与显式启用技能而不再注入硬编码私有技能。
- **面板品牌扩展、双语文档与跨平台 CI**：[panel.ts](./src/ui/panel.ts) 与 [panel.css](./src/ui/panel.css) 补充 `claude`、`gemini` SVG 图标及通用首字母降级徽标，远端链接文案兼容 GitHub/GitLab；新增中英双语 [README.md](./README.md) / [README.en.md](./README.en.md)、[Runner 与额度遥测协议文档](./docs/RUNNER-PROTOCOL.md)、通用 [config.example.json](./examples/config.example.json) 及覆盖 `ubuntu`/`macos`/`windows` Node 24 的 [CI 工作流](./.github/workflows/ci.yml)。
- **额度遥测超时与冷重试优化**：[mcp-server.ts](./src/mcp-server.ts) 将遥测命令超时放宽至 `10000ms` 并将失败空缓存重试冷却缩短至 `15000ms`。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/local-runner.mjs`、`dist/app.html`）
- `npm test` 全部通过（50/50，含内置 `local-runner` 全链路与边界单测；`npm run loc` 总计 4015 行，运行时零依赖 `DEPS=0`，开源卫生扫描 0 命中）
- 异家族只读独立复核（编码/复核执行器与异家族独立复核模型，两轮封顶）：Round-1（10 项 P1）与 Round-2（5 项 P1：仅采信 stdout 尾行、先落 `started` 再派生、省略 `family` 按命令归一化、移除 `prompt_mode: "arg"`、保持 `unknown` 回执不降级与单 PID 停止）已全部修复并经 50/50 单测实证收口

## [0.1.5] - 2026-11-28

### 修复与新增

- **【P0】纠偏复核官与编码返工评分逻辑**：[store.ts](./src/store.ts) 修复 `scorecardHistory()` 将复核官 `fail` 有效拦截误扣为低质量的严重失真（复核官 `pass` / `fail` / `ask` 均计为高质量并统计 `intercepts` / `passes`，仅 `error` / `void` 扣分）；编码模型单次打回仅扣 `low_rev`，不再在 `quality` 维度重复惩罚（仅 `error` / `void`、终态 `failed` / `stopped` 或同修订未真正过审且被打回 >= 2 次才扣 `quality`）；同一模型版本+思考档位若来自不同执行器（`executor`）则独立分桶统计。
- **【P1】评分视图合并与旧历史折叠**：[types.ts](./src/types.ts)、[store.ts](./src/store.ts) 新增 `executor`、`legacy`、`intercepts`、`passes` 字段；[panel.ts](./src/ui/panel.ts) 评分页支持 `按版本`（同日存在版本化新记录时默认折叠 `历史未标版本 (N 条)`）与 `按执行器汇总`（跨版本加权聚合），独立复核卡片直接展示「有效拦截 / 放行」次数，策略页梯队分按 `executor` 精确对齐且支持 `gpt` 系列图标匹配。
- **【P1】策略页置顶默认回退与额度自动发现**：[mcp-server.ts](./src/mcp-server.ts) 新增通用 `resolveTelemetryCmd()` 自动发现同目录或已安装插件中的外部额度脚本（零私有硬编码，异步非阻塞点亮「梯队」额度条）；[panel.ts](./src/ui/panel.ts) 未调用 `hufu_set_campaign(policy)` 时自动回退展示 `.hufu/config.json` 首选执行器并标注「来自配置默认」。
- **【P0】已合入幽灵票自动收官与 `hufu_bind_mr` 放行已合 MR**：[mcp-server.ts](./src/mcp-server.ts) 与 [adapter.ts](./src/adapter.ts) 优先识别 `tr.state === 'merged'`，对已绑定或通过 `findMrByBranch()`（含 `--merged` 兜底）反查到的已合 MR 自动落库 `merged` 并入 `gc_queue`；`hufu_bind_mr` 放行绑定已合 MR 并同步收官；`cancel_uncertain` 卡按 15s 节流后台探活，仅在远端确证 `remote === 'dead'` 时自动解卡。
- **【P1/P2】时间轴方向泳道、总览瘦身与窄屏直达详情**：[panel.ts](./src/ui/panel.ts) 与 [panel.css](./src/ui/panel.css) 为总览新增去重后顶部 3 指标（`待合入 / 推进中 / 已合入`）、未发版窗口单行胶囊降噪与默认仅展开当前活跃波次（其余波次折叠为「历史波次」）；将「今日方向泳道」重构为 `编码 → 复核 → 合入` 三段横向进度条卡片；`<= 560px` 窄侧栏取消两段跳，一步直达顶部带 `← 返回` 的原位内嵌详情页，宽屏保持右侧滑出抽屉（100% 纯只读）。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/app.html`）
- `npm test` 全部通过（48/48，`npm run loc` 总计 3609 行，运行时零依赖 `DEPS=0`，开源卫生扫描 0 命中）
- 异家族只读独立复核（异家族独立复核模型，两轮封顶）：Round-1 与方案 A 增量复核发现的评分/分桶/额度与已合 MR 同源 SHA / `cancel_uncertain` 防竞态边界已全部补齐并经单测验证收口

## [0.1.4] - 2026-11-28

### 新增

- **「待合入」7 道门禁子状态与后补绑定 MR（`hufu_bind_mr`）**：在 [mcp-server.ts](./src/mcp-server.ts) 新增非阻塞 15s TTL 门禁探测计算 `merge_gate`（明确拆出 `排队自动合入`、`等待推送远端`、`CI 运行中`、`CI 失败待修`、`缺 MR 绑定（无法自动合）`、`基准分支已前进`、`人工门禁暂扣`）；新增 `hufu_bind_mr` 与 `findMrByBranch()` 按分支低频自动反查唯一 opened MR，并允许无原始 `mr_iid` 票据后补绑定后通过全部 7 道门禁自动合入。
- **视觉成组、可展开阶段时间轴与内置 GitLab 详情抽屉**：在 [mcp-server.ts](./src/mcp-server.ts) 新增 `APP_ONLY` 接口 `hufu_ui_ticket_detail`（15s TTL 缓存聚合 `fetchMrDetail` 与 SQLite 证据链）及语义化 `stage`/`detail` 公告流；[panel.ts](./src/ui/panel.ts) 与 [panel.css](./src/ui/panel.css) 保持 100% 纯只读并支持总览 `按波次 / 按目标分支` 成组、`N 轮` 折叠卡、`model_version · thinking` 胶囊、时间轴 `时间流 / 今日方向泳道` 点击展开，以及右侧滑出内置详情抽屉。
- **Schema v3 评分卡纠偏与送审/清理/解卡链路修复**：[store.ts](./src/store.ts) 无损升级至 Schema v3（`dispatches` 新增 `model_version`、`thinking`、`head_sha`），按 `model_version · thinking` 分组评分、按提交/时间窗精准归因消除 R1 审回连坐 R2 PASS，并将 `INFRA_TIMEOUT` / `INFRA_SLOTS_FULL` / `INFRA_MAX_TURNS` / `QUOTA_FREEZE` 从模型分中剥离单列；[adapter.ts](./src/adapter.ts) 与 外部编排脚本 同步按当前工作树分支统计 `stash` 且支持嵌套 `__pycache__`/`.venv` 白名单；[engine.ts](./src/engine.ts) 在送审 `review-prompt.md` 自动注入完整 `impl_done` 自测摘要；新增 `confirmed_dead_stop` 一步归档，且 `openCtx` 自动清理 0 字节残留 `.hufu/hufu.sqlite`。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/app.html`）
- `npm test` 全部通过（47/47，`npm run loc` 总计 3374 行，运行时零依赖 `DEPS=0`，开源卫生扫描 0 命中）
- 异家族只读独立复核（异家族独立复核模型，两轮封顶）：Round-1 发现的 5 项 P1 全量修复；Round-2 发现的 2 项并发边界 P1（依赖解锁重试与在飞兄弟停票防竞态）已补齐并发保护并通过单测，按两轮封顶规则收口

## [0.1.3] - 2026-11-28

### 新增

- **`cancel_uncertain` 参谋侧核实解卡与 `review_cap` 裁决卡**：在 [mcp-server.ts](./src/mcp-server.ts) 放行 `hufu_answer_card` 对 `cancel_uncertain` 卡执行 `confirmed_dead` / `已确认停止` 解卡（其余非法决定与写锁冲突仍强拒，且未解除的 `cancel_uncertain` 阻止旁路旧卡覆盖）；[engine.ts](./src/engine.ts) 使用独立 `:cu` 卡 ID 避免与 `ask` 卡冲突、在连续 `maxReview` 轮复核仍存在阻塞缺陷时转入 `waiting_human` 发出 `retry_review / stop` 裁决卡（停票同步关闭非待确认悬空卡，在飞兄弟取消完成前拦截 `review_cap` 误裁），且审查提示词明确区分阻塞项与非阻塞建议。
- **`.hufu/config.json` 内容签名原地策略热加载**：`snapshot()` 与 `syncInflight()` 基于配置文件内容签名原地刷新 `workflow`、`gc`、`budgets`、`hooks`、`telemetry` 与执行器池，改开或关闭 `workflow.auto_merge` / `gc.auto_delete` 无需重启 MCP 立即生效；`tracker.*` 与 `runner.command`/`args`/`target_host` 随进程锁定，且在合入与清理最终执行前二次核验实时磁盘授权与 `review_bound` 项目/平台绑定。
- **`QUOTA_FREEZE` 冷却追踪、自动绕池与环境/上下文隔离**：[engine.ts](./src/engine.ts) 将限流窗口记入 `dispatches.retry_after_at` 与 `meta` `executor_freeze:<executor>`（上限 8 天且并发只保留最长冷却期），编码与审查遇全池冻结均有可恢复冷却审计，未启动兄弟派发本地取消不误触 `cancel_uncertain`，早先派发成功不会误清较新冻结；[adapter.ts](./src/adapter.ts) 剥离父 Agent 运行态环境变量并保留 `CODEX_HOME`，`kick()` 将外部追问（含伪造 `review_fail:` 前缀转义与旧库过滤）与脏树状态隔离写入 `context.json`（经 `DispatchRequest.context_path` 透传）。
- **推进方向归并、上下文减负与纯只读看板清爽化**：[mcp-server.ts](./src/mcp-server.ts) 将同 MR 或同波次同分支的多次重试票归并为 `tracks` 方向条线并按去重方向统计 `waves`，新增 `hufu_board_summary({ compact: true })` 精简参谋摘要与 `.hufu/STATE.md` 战役目标防偏移摘要，并在 SQLite 查询侧过滤 `alive`/`claim_worktree`/`claim_merge`/`upsert`/`review_bound`/`reconcile_alive` 内部噪音；[panel.ts](./src/ui/panel.ts) 与 [panel.css](./src/ui/panel.css) 重整总览波次双层真进度条、按票去重告警与「历史轮次残留」标注、`推进方向` 分桶与折叠历史尝试、时间轴中文标签与相邻重复 `×N` 折叠，隐藏空态占位。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/app.html`）
- `npm test` 全部通过（45/45，`npm run loc` 总计 3018 行，运行时零依赖 `DEPS=0`，开源卫生扫描 0 命中）
- 异家族只读独立复核（异家族独立复核模型）：真实阻断缺陷全部清零，终轮余项为上游 CLI 原子性边界与 P2 记账，按两轮封顶规则由负责人拍板放行

## [0.1.2] - 2026-11-28

### 新增

- **纯只读单列 4 页液态玻璃看板**：重构 [panel.ts](./src/ui/panel.ts) 与 [panel.css](./src/ui/panel.css) 为 100% 纯只读态势看板（总览 / 发版、时间轴、评分、策略），零输入表单与写操作按钮，仅通过 `hufu_ui_poll` 轮询与可选 HTTP(S) 只读票据外链；内置 5 个官方 MIT 矢量品牌图标、常驻 `.tab-pill` 液滴高光滑移及方向感知切页动效。
- **战役计划、发版态势与会话置顶工具（`hufu_set_campaign`）**：在 [mcp-server.ts](./src/mcp-server.ts) 新增 `hufu_set_campaign`，支持参谋记录计划目标/文档/里程碑、生产发版 4 步态势（`campaign_plan` / `release_state`）及按会话隔离的临时置顶策略（`session_policy:<sessionId>`）。
- **SQLite 近 7 日 + 当日实时 4 维模型评分**：在 [store.ts](./src/store.ts) 新增 `scorecardHistory(7)`，基于已结束调度与复核结果按 UTC 日历日聚合可靠度（35）、低返修（25）、复核质量（25）与效率（15）四维得分（无样本日如实归零、不补假分）。
- **受可信配置授权的全自动合入与清理**：当本地可信配置开启 `workflow.auto_merge` / `gc.auto_delete` 且门禁全绿时，引擎在后台自动完成主干合入与工作树安全移除，异常按 `(ticket_id, revision, reason)` 去重记账并写回 `STATE.md` 提示主对话。
- **可选插件化非阻塞额度透传**：在 [types.ts](./src/types.ts) 与 [mcp-server.ts](./src/mcp-server.ts) 新增通用 `telemetry.command` 配置及内存 TTL 缓存，`execFile`（`shell: false`）异步采集且不阻塞 `hufu_ui_poll`。

### 变更与安全加固

- 移除 `src/ ≤ 2,000` 行硬截断红线（[AGENTS.md](./AGENTS.md)、[scripts/loc.ts](./scripts/loc.ts)），保留精简克制规范与行数统计；[scripts/build.ts](./scripts/build.ts) 启用 `charset: 'utf8'` 输出单文件产物。
- 禁止模型可见工具修改 `auto_merge` / `auto_delete`，配置加载严格校验字面 `=== true`，自动合入/清理每票重读可信配置并在加载出错时 fail-closed；自动合入前严格重验锁定 `review_mode`（包括 `none` 模式一致性）及对应异族 `pass` 回执。
- 加固 `engine.ts` / `mcp-server.ts` 置顶执行器白名单与 `sessionId` 会话隔离；加固面板 `asSnap` 对象数组深层校验、`Object.hasOwn` 枚举约束与 HTTP(S) 外链协议校验。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/app.html`）
- `npm test` 通过（`42/42` 测试全通过，含 4 项新增 0.1.2 单测与 E2E）
- `npm run loc` 通过（`src/` 合计 `2,427` 行；运行时 `dependencies` 为 `0`）
- 异家族只读独立复核（异家族独立复核模型）：全量审查与三轮闭环复检最终结论 `VERDICT: PASS`

## [0.1.1] - 2026-11-28

### 新增

- **三档响应式监控看板与实时战报流**：在 [panel.ts](./src/ui/panel.ts) 与 [panel.css](./src/ui/panel.css) 中重构面板为监控台与人类拍板网关，支持 `<680px` 四页签、`680–1120px` 双栏与 `>1120px` 宽屏表格式 + 右侧抽屉三档响应式布局、可折叠 Wave 分组、筛选器、两步合入防抖确认及宿主能力按需显示。
- **双入口挂载与实时配置热更新**：在 [mcp-server.ts](./src/mcp-server.ts) 为 `PANE_META` 增加 `aux_pane`（`虎符`）与 `global`（`虎符 · 看板`）双入口；新增只读技能探测 `detectCapabilities` 与仅限面板的 `hufu_ui_set_config`（支持切换 `review_mode`、`tracker.kind`、`auto_detect_skills` 与按需技能开关并热更新当前上下文）。
- **无限波次与依赖 DAG 调度**：SQLite `schema_version` 平滑迁移至 `2`（为 `tickets` 增加 `wave`、`depends_on_json`、`skills_json`、`tips`），提交时事务内防自环/传递环与重复建票，上游全部 `merged` 后 `syncInflight` 自动记录 `dep_unlocked` 并放行下游派发。
- **多 Tracker 与可配置非强迫式审查**：在 [adapter.ts](./src/adapter.ts) 与 [engine.ts](./src/engine.ts) 支持 `tracker.kind`（`auto | gitlab | github | local`）及基于解析后的远端主机判别、`mergeLocal` / `isAncestor` 本地安全合入与 CAS 原子删分支；支持 `review_mode`（`matt | single | dual | none`）及非作者异家族审查选拔、缺额 fail-closed 保护和按需锦囊提示注入。
- **Antigravity 原生增量 Hook 与 2KB 实时简报**：升级 `STATE.md` 为带 `<!-- hufu:v=N -->` 游标与 `## Latest Bulletin` 的 `<= 60` 行 / `<= 2KB` 状态视图，配合 [hooks.json](./hooks.json) 与 [hooks.ts](./src/hooks.ts) 实现 `SessionStart`、基于版本/哈希游标的零多余 token `PreInvocation` 增量注入及 `> 2MB` 转录告警。

### 修复

- 排除虎符自身写入的 `.hufu/STATE.md` 免于阻塞本地 `mergeLocal` 主工作树洁净检查，并将 `worktreeBusy` 延伸至所有未结束的 `dispatches`。
- 修复面板 `applyConfig` 重建 `HufuEngine` 时 `starting` 集合与异步 `kick` 脱钩的问题，同时锁定每轮 `review_bound` 执行器列表防审查中途切换模式降级。
- 修复 `detectTracker` 按远端域名主机判别而非仓库路径误匹配、切换 Tracker 时正确回落至 `gh`/`glab` 默认 CLI、`reconcileOnBoot` 恢复已全 pass 的 `reviewing` 票、以及 `approveMergeLocal` 重验源树洁净与 `merge_base` 基线。
- 加固 `mergeLocal` SHA 锁定与冲突自动 `--abort`、本地/远端 GC 的 `expected_sha` 校验、异常非零退出回执屏蔽、`PreInvocation` 目录 realpath 与同版本正文变化重注检查。

### 验证

- `npm run typecheck` 通过（`tsc --noEmit`）
- `npm run build` 通过（`dist/mcp-server.mjs`、`dist/hooks.mjs`、`dist/app.html`）
- `npm run loc` 通过（`src/` 合计 `1,938` 行，满足 `<= 2,000` 红线；运行时 `dependencies` 为 `0`）
- `npm test` 通过（`38/38` 测试全部通过）

## [0.1.0] - 2026-11-27

### 新增

- 初始发布 `hufu-AGY`（`0.1.0`）：提供基于 Node 24 内置 `node:sqlite` 与零运行时依赖的无头多 Agent 调度底座。
- 实现隔离分支/工作树异步编排与双审门禁（编码、审查、`approveMerge` 多重强门禁、`gcWorktree` 8 谓词安全清理与符号链接隔离）。
- 实现 MCP Server（6 个参谋工具与 `APP_ONLY` 人类拍板工具严格权限隔离）、`ui://hufu/panel` 单文件监控面板与 `SessionStart` / `Stop` Hook 集成。
