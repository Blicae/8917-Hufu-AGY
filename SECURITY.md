# 安全政策（Security Policy）

## 安全边界与设计原则（Security Model）

`hufu-AGY` 在设计上采用多层零信任隔离：

- **受信任用户层 vs. 仓库声明层隔离**：用户本机配置 `~/.hufu/config.json` 与未加入 `trusted_workspaces` 的仓库内 `.hufu/config.json` 严格分权；未受信任仓库中的可执行命令、`tracker`、`runner.ssh_hosts`、`gc.allowed_ignored_dirs` 与静默自动合入/清理开关会被剥离。
- **Worker 零信任环境与防注入**：派发后台 Worker 时自动剥离 Git/GitLab/GitHub 推送 Token 与敏感环境变量，子进程调用全部禁用 shell（`shell: false`），Prompt 与 Diff 通过临时文件传递并做密钥打码（redaction）。
- **40 位 SHA 门禁与 8 门禁清理**：代码审查与自动合入强制校验完整 40 位 `HEAD SHA` 与 `merge_base`；worktree 清理前执行干净度、分支归属、stash 状态、越权目录与软链/挂载点校验。
- **无常驻监听端口**：控制面仅通过本地 stdio MCP 与宿主通信，不监听 TCP/HTTP 端口。

Hufu isolates trusted user config (`~/.hufu/config.json`) from untrusted repository configs, strips push credentials before spawning workers with `shell: false`, binds reviews and merges to full 40-char Git SHAs, runs 8 safety gates before worktree cleanup, and opens no listening network port.

## 漏洞上报（Reporting a Vulnerability）

如发现安全漏洞、凭据泄露路径或工作树越权风险，请**不要公开提交 Issue**，请通过 GitHub Security Advisories 私密上报：

- 私密上报入口 / Private Advisory: <https://github.com/Blicae/hufu-AGY/security/advisories/new>

请在报告中尽量附带复现步骤、影响范围与运行环境（OS、Node 版本、Hufu 版本），我们会在确认后优先发布修复版本。
