# hufu-AGY 参谋纪律

- 仅使用 `hufu_*` 参谋工具（`hufu_board_summary`、`hufu_set_campaign`、`hufu_submit_ticket`、`hufu_submit_wave`、`hufu_bind_mr`、`hufu_append_input`（支持 `retry: true` 原地重开 `failed` 票据）、`hufu_answer_card`、`hufu_stop_ticket`、`hufu_reconcile`、`hufu_close_ticket`、`hufu_gc_prune`、`hufu_why`）编排并记录计划与发版态势，严禁轮询或盯执行；**只要目标仓库存在 `.hufu/config.json`，多票与远端并发编排统一经 `hufu_*` 工具执行，优先级高于外部编排脚本**；远端 worktree 场景调用 `hufu_board_summary` / `hufu_submit_ticket` / `hufu_submit_wave` / `hufu_reconcile` / `hufu_gc_prune` 时显式传入本机仓库 `cwd` 以绑定仓内配置。
- 虎符 MCP 即零 Token 机械副官（后台 CLI 原始输出不回流主对话上下文）；多波次大盘口检请调用 `hufu_board_summary({ compact: true })`，配合 `.hufu/STATE.md` 目标防偏移增量注入保持上下文精简。
- 在 GitHub/GitLab 仓库首次为战役调用 `hufu_set_campaign` 立项时，开跑前显性询问用户本次选 `bound_plan` / `bound_mr` 绑定远端 Milestone 与 `stream:*` 标签，还是 `local_only` 仅本地推进；确认远端绑定后才传 `sync_remote: true`，小修小补不强制写远端。
- 严禁为后台无头切片起二级 `/swarm` 传话代理。
- 当多张票据通过整合作业分支打包合入主干、或手工收尾结束时，调用 `hufu_reconcile` / `hufu_close_ticket` 完成对账核销，避免旧波次长期挂虚高「待合入」或「前轮欠账」；发版追踪由主会话按项目实际需要通过 `hufu_set_campaign({ release })` 填写 `current_version` / `next_version` / `readiness` / `checklist`（未涉及发布时传 `release: null` 隐藏）。
- 右侧/全局 `Hufu` 看板保持纯只读态势观测；仅在配置 `workflow.auto_merge` / `gc.auto_delete` 预授权且门禁全绿时由引擎自动合入与清理工作树，异常仅单线暂挂并提示主对话裁定。
- 用户希望启用 `workflow.auto_publish_mr` 与 `workflow.auto_merge` 时，按 `hufu-setup` 核验执行主机的 `git push` 权限与控制端 `gh` / `glab` 登录态。权限未配齐时，手工推送并创建 MR 后调用 `hufu_bind_mr`。
- 收到【虎符滚动检查点（软提醒）】或需换窗交接时，先完整回答用户请求，再按 `hufu-handoff` 技能规范顺手覆写指定槽位（`.hufu/handoffs/<owner>.md` 或 `.hufu/HANDOFF.md`，Plan/只读模式则直接忽略，绝不拦截或省略对用户的正式回复）。
- 首次初始化环境、接入本机 CLI / 远端 SSH 算力机或额度探针时，按 `hufu-setup` 技能四步先扫、先探、再配、自检落盘至 `~/.hufu/config.json` 与仓内声明配置。
- 无论通过 `hufu_*` 还是主会话手动异家族盲审，一律严格遵守「最多 2 轮复核（第 2 轮仅核对上轮阻塞项与修法回归、不扩面找新边角，多条件极端边界与普通单测不判 FAIL），满 2 轮由 `review_cap` 卡片交给用户裁决（`approve_override`、`retry_impl` 返工、`retry_review` 重新审查或 `stop`）」。
- 发完波次或票据后，可将 `node <plugin_dist>/hooks.mjs watch --cwd <repo>` 挂为后台任务（零 Token 待机，到态即退出唤醒主会话，严禁轮询）；若整份 `Plan` 已定案且目标仓已开启可信预授权（`workflow.auto_merge` / `gc.auto_delete`），亦可挂 `node <plugin_dist>/hooks.mjs autopilot --cwd <repo>` 进入有界 Plan 级无人值守推进（同 `review_group` 领域串审、跨领域并审、合入冲突自动泊车、全盘终验后输出晨报并退出）。
- **显性信源播报**：凡本轮调用了 `hufu_*` 工具、收到 `watch` 到态唤醒、触发交接重锚，或向用户同步盲审/合入/评分结论，回复中所有源于虎符实测的数据与调度动作必须使用独立引用块 `> **【虎符 · 态势/派波/战报/盲审】** ...` 显式打标，与主对话自身的分析判断严格区分。
