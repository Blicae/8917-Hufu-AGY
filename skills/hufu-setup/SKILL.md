---
name: hufu-setup
description: Set up or upgrade Hufu with init and doctor, then verify local or SSH execution, quota snapshots, and monorepo dependencies.
---

# Hufu 接入 / Setup

## 中文

1. **准备运行环境。** 本机控制端运行 `hooks.mjs`、Doctor 和 SQLite，需要 Node.js **24+** 与 Git。纯执行的 Linux SSH 主机需要 Node.js **20+**、Git、目标 CLI 和项目工具链。为专用 SSH 账号准备可信 `known_hosts`，确认非登录会话的 `PATH` 能找到 Node。执行器目录可设在 `runner.ssh_hosts.<host>.env.PATH`，供对应远端任务使用。
2. **预览，再应用。** 从已加载插件的 `dist/` 运行下方命令。`init` 检查常用 CLI 的启动入口，预览用户配置和仓库声明配置的新增字段。确认后用 `--apply` 逐文件原子补齐。原有配置值和自定义字段保留。对选定 CLI 单独验证登录态和只读审查能力，确保编码与审查至少使用两个不同家族。
3. **配置分层。** 用户层 `~/.hufu/config.json` 放执行器、SSH、顶层 `telemetry: { "command": "builtin" }` 和显示偏好。执行器的 `telemetry_pool` 应匹配实际配额池 ID。仓库 `.hufu/config.json` 只放可共享声明。从 `display.terms.autopilot` 可自定义默认称呼「自动推进」。本机授权留在未跟踪的 `config.local.json`。
4. **远端自检。** 去掉 `--offline` 后，Doctor 用 BatchMode 探测 SSH。`Linger=no` 时，由远端管理员执行 `sudo loginctl enable-linger <ssh-user>`。若配置 `runner.ssh_hosts.<host>.quota_snapshot_path`，使用预脱敏的只读 JSON 和绝对 Linux 路径。文件建议 `0640`，归专用配额组，SSH 用户加组并取得必要的父目录遍历权限，重新连接后复检。
5. **Monorepo。** 虎符从主仓浅扫根级及子目录中的 `node_modules` 和 `.venv`，供工作树与净室校验复用。非标准布局在可信配置中用 `runner.shared_dep_paths` 或 `runner.ssh_hosts.<host>.shared_dep_paths` 追加仓库相对目录（如 `apps/web/vendor`），与自动结果合并。路径须处于仓库内。
6. **升级与首票。** 保留 `<git-common-dir>/hufu/` 及其中的 SQLite。更新插件文件后，在 Customizations 中关闭并重新开启 Hufu，重开面板。用 `hufu_board_summary({ compact: true })` 核对状态；若需由 Doctor 核对正在运行的 MCP，仅将该次调用的 `structuredContent.mcp_drift` 对象保存为 JSON，再传 `--mcp-state <file>`。首次可跑一张 `local_only` 小票，明确 `allowed_files` 与定向 `verify_commands`，核对提交、异家族审查和门禁结果。

## English

1. **Check runtimes.** The local controller runs `hooks.mjs`, Doctor, and SQLite, so it requires Node.js **24+** and Git. A Linux SSH worker needs Node.js **20+**, Git, the selected CLIs, and the project toolchain. Pre-trust the host key and verify Node on the non-login SSH `PATH`. Set `runner.ssh_hosts.<host>.env.PATH` for remote tasks that need additional CLI directories.
2. **Preview, then apply.** Run the commands below using the plugin's `dist/` directory. `init` locates CLI entry points and previews additions to both config layers. `--apply` writes each config atomically and preserves existing values and custom fields. Check login and read-only reviewer isolation separately. Use two distinct CLI families for coding and review.
3. **Keep private settings in the user layer.** Put executors, SSH settings, top-level `telemetry: { "command": "builtin" }`, and display preferences in `~/.hufu/config.json`. Match executor `telemetry_pool` values to real pool IDs. Use `<repo>/.hufu/config.json` for shared declarations and an untracked `config.local.json` for local grants. Override the autopilot label through `display.terms.autopilot`.
4. **Check SSH and snapshot permissions.** Omit `--offline` to probe over BatchMode SSH. For `Linger=no`, have a host administrator run `sudo loginctl enable-linger <ssh-user>`. Point `runner.ssh_hosts.<host>.quota_snapshot_path` at a sanitized, read-only JSON snapshot on an absolute Linux path. Use mode `0640`, a dedicated reader group, and directory traversal only where needed. Reconnect as the worker account and rerun Doctor.
5. **Reuse monorepo dependencies.** Hufu discovers root and nested `node_modules` and `.venv` directories from the main checkout and reuses them in worktrees and clean-room verification. Add unusual repository-relative directories through `runner.shared_dep_paths` or `runner.ssh_hosts.<host>.shared_dep_paths`. Explicit entries extend discovery and must stay within the repository.
6. **Upgrade and validate.** Keep `<git-common-dir>/hufu/` and its SQLite database. After replacing plugin files, toggle Hufu off and on in Customizations and reopen the panel. Run `hufu_board_summary({ compact: true })`. To check the running MCP process with Doctor, save only the fresh `structuredContent.mcp_drift` object as JSON and pass `--mcp-state <file>`. Start with one `local_only` ticket with explicit `allowed_files` and focused `verify_commands`. Check the commit, independent review, and verification result.

## 命令 / Commands

```sh
node "<plugin_dir>/dist/hooks.mjs" init --cwd "<repo>"
node "<plugin_dir>/dist/hooks.mjs" init --cwd "<repo>" --apply
node "<plugin_dir>/dist/hooks.mjs" doctor --cwd "<repo>" --offline --json
node "<plugin_dir>/dist/hooks.mjs" doctor --cwd "<repo>" --json
```

源码配置示例 / Source config examples — `examples/user-config-local.example.json` · `examples/user-config-remote-ssh.example.json`
