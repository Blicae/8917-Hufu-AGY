# hufu-AGY · Agent 开发协作地图

> 本文件是项目级 Agent 协作入口（保持简洁、不堆历史版本流水）。
> 架构与模块边界见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)，各版本变更见 [CHANGELOG.md](./CHANGELOG.md)；[docs/archive/SPEC-v1.3.md](./docs/archive/SPEC-v1.3.md) 与 [docs/archive/TICKETS-v1.md](./docs/archive/TICKETS-v1.md) 仅为历史一期归档。

## 铁律（违反任一条直接拒收）

1. **简洁优先与零运行时依赖**：核心代码保持克制、高内聚，全仓 `src/**/*.ts` 严守 `<= 650` 行健康区间（`npm run loc` 零 WARN）；`package.json` **零运行时 `dependencies`**（仅构建期允许 `devDependencies`），持久化只用 Node 24 内置 `node:sqlite`。
2. **安全与开源卫生红线**：
   - 严禁写入任何凭据、Token、私钥、真实人名、客户业务正文、家目录绝对路径或私有内网主机名/IP；
   - 运行态 SQLite 库只能放在 `git-common-dir/hufu/hufu.sqlite` 或用户目录 `~/.hufu/`，**绝不放进可删除的 worktree 或插件目录**；
   - 派发 Worker 时环境变量剥离推送凭据，`spawn` 永远 `shell: false` 与 `windowsHide: true`，prompt/diff 走文件传参（防 Windows 8,191 字节命令行截断）。
3. **权责隔离红线**：
   - 面板为纯只读态势看板（零输入表单、零写按钮、零外部直链 `<a href="https://...">`，仅调用只读工具）；预授权开启（`workflow.auto_merge` / `gc.auto_delete`）且门禁全绿时，由引擎自动执行合入与工作树安全清理，异常仅单线暂挂并提示主对话；
   - 严禁在 `BEGIN IMMEDIATE` 与 `COMMIT` 之间出现 `await`、`spawn` 或网络调用；
   - 严禁在 TS 侧手写进程树强杀/Job Object/SSH 远端查杀（取消一律走 `adapter.ts` 调用执行底座命令）。
4. **架构与范围边界**：
   - 100% 纯 TypeScript（远端 Linux 仅运行零依赖 ESM `dist/remote-worker.mjs`，零 Python）；
   - 不做独立后台 Daemon、不做复合硬插话 `interrupt`、不做 `--resume` 多厂商续接、不做真 Event Sourcing 重放、不做回执重写追问、不挂 `PreToolUse`/`PostToolUse` Hook（仅 `SessionStart`、`PreInvocation` 增量状态注入、`Stop`）。
5. **工程质量与评审纪律**：
   - TDD 先红后绿（使用 Node 24 内置 `node --test`），测试夹具必须回放真实命令样本，不造假绿；
   - 实现与审查必须异家族分离，严禁自审，自动/手动盲审均最多 2 轮；
   - 开源提交署名统一使用 `Blicae <248330750+Blicae@users.noreply.github.com>`（仓库局部配置）。

## 发版纪律（Release SOP）

严格使用纯数字三段式语义版本 `X.Y.Z`（禁 `v` 前缀；常规迭代只升末段，中段/首段进位须用户明确确认）。每次发版必须走完以下 7 步闭环：

1. **Bug 清零闸门**：发版前复盘实跑暴露的高痛点 Bug，能手术刀直修的须先修完并通过异家族盲审，剩余大项明确登记至下版路线或灵感匣。
2. **版本与内部文档原子对齐**：同步更新 `package.json`、`package-lock.json`、`plugin.json`、`rules/AGENTS.md`（如有变更）、`CHANGELOG.md`（逐条核销本版真实合入，不夸大不漏记）与 `docs/ROADMAP.md`。
3. **README 变动报批门禁**：新功能或行为变化影响 `README.md` / `README.en.md`（`README.en.md` 会被发布流同步为 `plugin-dist/README.md` 商店首页）时，**必须先向维护者列出修改摘要并获同意后再落盘**。
4. **本地全门禁终验**：`npm run typecheck` + `npm run loc`（0 WARN / 0 FAIL）+ `npm run build` + 全量单测零真回归 + 真浏览器宽/窄双主题实测 + 14 文件隔离打包卫生扫描（0 命中）+ `agy plugin validate --strict` + `node dist/hooks.mjs doctor --cwd . --offline --json`。
5. **GitHub 完整发布**：推送 `main` → 打并推纯数字 Tag `X.Y.Z` → 等待 Actions `CI` 与 `Release plugin-dist`（核验 `plugin-dist/latest.json` 与 `SHA256SUMS.txt`）双绿 → 创建 GitHub Release `hufu-AGY X.Y.Z` 并上传 `hufu-agy-X.Y.Z.zip`、`hufu-agy-X.Y.Z.tar.gz`、`SHA256SUMS.txt` → 关闭对应 Milestone。
6. **本机同步与清场**：执行 `npm run install:plugin` 更新本机插件，清理已合入的遗留工作树，保持工作区干净。
7. **人工收尾项**：仅留两项需人操作——在 IDE Customizations 关/开一次 `hufu-agy` 重载新进程；如需更新商店则提交 Marketplace 表单。

## 常用命令

```bash
npm run typecheck   # tsc --noEmit
npm run loc         # 校验全仓 src/**/*.ts <= 650 行
npm test            # node --test tests/*.test.ts
npm run build       # 构建 dist/*.mjs 与单文件 dist/app.html
```
