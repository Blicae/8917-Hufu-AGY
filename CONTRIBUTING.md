# 贡献指南（Contributing）

欢迎向 `hufu-AGY` 提交 Issue 与 Pull Request！本项目定位为轻量、克制、无后台守护进程的 Antigravity 多 Agent 编排插件，提交代码前请先阅读以下工程约定。

## 本地开发与验证

环境要求：**Node.js >= 24.0.0**（使用内置 `node:sqlite` 与 `node --test`）。

```bash
npm ci
npm run typecheck
npm run build
npm test
npm run install:plugin   # 构建并同步安装到 ~/.gemini/config/plugins/hufu-agy
```

> 修改 `src/` 后，请先执行 `npm run build` 再运行 `npm test`，因为端到端测试会直接启动 `dist/mcp-server.mjs` 与打包后的面板 `dist/app.html`。

## 工程红线

1. **零运行时依赖**：`package.json` 中的 `dependencies` 必须保持为 `{}`（仅构建与类型检查允许放在 `devDependencies`）。数据存储仅使用 Node 24 内置 `node:sqlite` WAL 短事务。
2. **安全与权限边界**：
   - 全链路子进程调用遵守 `shell: false`，Windows 下必须传 `windowsHide: true`；
   - 派发 Worker 前剥离推送凭据、SSH Agent 与嵌套 Agent 环境变量，Prompt 与 Diff 走文件传参；
   - 严禁将 SQLite 状态库写入可删除的 worktree 或插件安装目录；
   - 看板面板保持只读态势观测，预授权合入/清理严格受受信任配置控制，SQLite 写入事务内严禁混入异步 I/O。
3. **TDD 与异家族分离**：修 Bug 或加功能应先补可复现单测，再完成实现；涉及编码与审查机制的改动必须保留异家族隔离（禁止自写自审）。
4. **开源卫生**：禁止向代码、测试、配置示例或文档中引入任何个人账号、真实人名、私钥 Token、私网 IP / 内部主机名或业务库代号。
5. **代码克制**：避免过度抽象与并行重复实现，保持现有窄接口与短事务风格。

## 版本规范与提交流程

- 版本号严格采用三段式语义版本（`X.Y.Z`，如 `0.2.10`）；发布或调整版本时需同步更新 `package.json`、`plugin.json` 与 `CHANGELOG.md`。
- 提交 PR 前请确认：
  1. `npm run typecheck && npm run build && npm test` 全绿；
  2. 新增配置字段已在 `examples/` 与 `README.md` / `README.en.md` 同步说明（如有变更）；
  3. 仅包含与当前任务直接相关的 diff，不包含本地 `.hufu/`、`.env` 或个人路径残留。
