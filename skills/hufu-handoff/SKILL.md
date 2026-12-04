---
name: hufu-handoff
description: Write or refresh .hufu/handoffs/<owner>.md (or legacy .hufu/HANDOFF.md) for semantic session handoff and anti-compaction reanchoring. Use when Hufu PreInvocation checkpoint prompts a refresh, context is near compaction, or switching to a fresh window.
---

# `hufu-handoff` · 语义交接覆写规范

当收到【虎符滚动检查点（软提醒）】、上下文接近压缩或需要换窗交接时，**先完整处理并回答当前用户请求**，再顺手按以下铁律**整文件覆写**检查点指定的槽位文件（优先 `.hufu/handoffs/<owner>.md`，若沿用单文件则覆写 `.hufu/HANDOFF.md`，禁止追加流水账）：

1. **只读保护与零打断**：若当前处于 Plan 或只读模式无法写文件，直接忽略此提醒，正常完成回复，绝不强行报错或反复重试；任何情况下都不得因刷新交接文档而省略或截断对用户的正式回复。
2. **多窗分槽与首行归属**：单仓多窗口并行规划时各窗口独立写入 `.hufu/handoffs/<owner>.md` 互不覆盖；若在 linked worktree 中需建档，请在配置启用 `hooks.handoff.allow_worktree: true`。体积默认控制在 **4096 字节（4KB）以内**（可在 `hooks.handoff.max_bytes` 配至 **8192 字节 / 8KB**）；首行固定写入 `<!-- hufu-handoff:v=1 owner=<shortConvId> -->`；已完结事项删去过程正文。
3. **固定 5 段结构**（负面结论前置防截断丢失）：
   - `## 1. 当前主线与未完目标`：3–5 条，仅列仍在推进的目标。
   - `## 2. 已定决策与已证伪死胡同`：只写确认的架构裁决与「别做什么 / 为什么不行」一句话硬结论，严禁排查流水账。
   - `## 3. 当前真相快照`：一行现状（分支 / MR / 关键指标）。
   - `## 4. 下一步卡点与待拍板项`：明确阻塞关系与下一步首动作。
   - `## 5. 外部文件与产物指针`：仅写路径、URL、Issue 号或推荐技能名，禁止抄录长报告正文。
4. **脱敏红线**：严禁写入任何密钥、Token、私钥、口令、PII 或受控业务正文。
5. **经验分流原则**：本会话短期避坑留第 2 段（随战役结束自然淘汰）；项目级长期约定请按需沉淀至仓库工程文档（如 `AGENTS.md` / `docs/`）。
6. **收尾输出**：先完整回答用户问题；若本轮顺手覆写了交接快照，可在正式回复末尾附一行简短中文确认及可复制接棒口令：`接棒 <owner>`（绝不替代正式回复）。
