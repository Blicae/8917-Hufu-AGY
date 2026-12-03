# Contributing

Issues and pull requests are welcome. hufu-AGY is a small Antigravity orchestration plugin: no resident daemon, no listening port, and no third-party runtime dependency. Please read this guide before sending code.

[简体中文](./CONTRIBUTING.md)

## Local development and tests

The control plane needs **Node.js >= 24.0.0**. It uses the built-in `node:sqlite` module and `node --test`.

```bash
npm ci
npm run typecheck
npm run build
npm test
npm run loc
npm run install:plugin   # build, then sync into ~/.gemini/config/plugins/hufu-agy
```

After you change `src/`, run `npm run build` before end-to-end tests. Those tests start `dist/mcp-server.mjs` and the packed panel `dist/app.html`.

A focused check runs one file:

```bash
node --test tests/guardrails.test.ts
```

## Remote SSH is pure TypeScript

`dist/ssh-runner.mjs` ships `dist/remote-worker.mjs` to the remote host and evaluates it as an ES module. The remote host needs **Node.js >= 20** and Git. It does not need Python, a plugin install, or `npm install`. Do not add a second worker implementation, and do not make the remote path import a runtime package.

The laptop or desktop that hosts the control plane, SQLite, and the panel still needs Node.js >= 24.

## Engineering rules

1. **Zero runtime dependencies.** `package.json` `dependencies` stays `{}` or is omitted. Build and type packages belong in `devDependencies`. Persistence uses Node 24 `node:sqlite` with short WAL transactions.
2. **Process and trust boundaries.** Child processes use `shell: false` and, on Windows, `windowsHide: true`. Strip push credentials, SSH agent variables, and nested-agent variables before a worker starts. Pass prompts and diffs by file. Never put the SQLite state database in a disposable worktree or in the plugin install directory. The panel stays read-only. Do not mix asynchronous I/O into a SQLite write transaction.
3. **800-line red line.** `npm run loc` counts every `src/**/*.ts` file. More than 800 lines fails. More than 650 lines warns so the next change can split the file first.
4. **TDD by sample replay.** For a bug or a gate change, first add a failing test that replays a concrete sample: a diff, a verify transcript, an error fingerprint, or a settled review outcome. Then change the implementation until that sample passes. Do not treat a prompt, a chat summary, or an unscored counter as evidence. Guardrail outcomes replay only host records that match the same ticket, revision, and `HEAD` SHA. See [docs/GUARDRAIL-CONTRACT.md](./docs/GUARDRAIL-CONTRACT.md).
5. **Cross-family review.** The coding family and the review family must differ. Dual-review slots need two reviewers that also differ from each other. Do not review a change you authored in the same family. Review binds to the full 40-character `HEAD` SHA.
6. **Open-source hygiene.** Before you push, search the diff for anything that does not belong in a public tree:
   - private product or tenant codenames
   - internal hostnames (names ending in `.internal`, `.corp`, `.intra`, or `.lan`)
   - real personal names, home-directory paths, and private account identifiers
   - credentials, private keys, PATs, and RFC1918 addresses used as real endpoints

   Examples stay on placeholders such as `<ssh_host>` and `~/.hufu/`. CI runs the same hygiene scan. `tests/hygiene.test.ts` covers `src/` and `scripts/`.

## Versions and pull requests

- Versions are `X.Y.Z` (for example `0.2.14`). A release updates `package.json`, `plugin.json`, and `CHANGELOG.md` together.
- Before opening a pull request:
  1. `npm run typecheck && npm run build && npm test && npm run loc` is green.
  2. New config fields are shown in `examples/` and, when user-facing, in `README.md` and `README.en.md`.
  3. The diff is only the task at hand. It does not contain `.hufu/`, `.env`, or a personal path.
