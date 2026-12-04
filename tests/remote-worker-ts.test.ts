import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defaultSshExec, loadRemoteWorkerSource, REMOTE_BOOT, runSshOp, type SshExecFn } from '../src/ssh-runner.ts';
import { PLUGIN_FILES } from '../scripts/install-plugin.ts';
import { isAlive, procState, seesEndMarker, seesProtocolError } from '../src/remote-worker.ts';

const root = process.cwd();
const src = path.join(root, 'src', 'remote-worker.ts');
const dist = path.join(root, 'dist', 'remote-worker.mjs');
type Out = Record<string, any>;
const out = (res: { out: unknown }): Out => res.out as Out;

/** 远端执行机就是 dist/remote-worker.mjs 的打包文本；缺失时先按项目构建脚本自建一次（产物落在被忽略的 dist/）。 */
function ensureBuilt(): void {
  if (!fs.existsSync(dist)) execFileSync(process.execPath, ['scripts/build.ts'], { cwd: root, stdio: 'ignore', shell: false, windowsHide: true });
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], {
    cwd, encoding: 'utf8', shell: false, windowsHide: true,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Hufu Test', GIT_AUTHOR_EMAIL: 'hufu-test@example.com', GIT_COMMITTER_NAME: 'Hufu Test', GIT_COMMITTER_EMAIL: 'hufu-test@example.com', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function initRepo(repo: string): string {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  return git(repo, ['rev-parse', 'HEAD']);
}

/** 把 ssh 命令行里的 Node 引导器交给本机 node 执行、stdin 原样转发，模拟一台远端执行机。 */
const localNodeExec: SshExecFn = async (_bin, args, opts) => {
  const match = (args.at(-1) ?? '').match(/^node --input-type=module -e "([\s\S]+)"$/);
  assert.ok(match?.[1], `unexpected Node bootstrap: ${args.at(-1)}`);
  return defaultSshExec(process.execPath, ['--input-type=module', '-e', match[1]], opts);
};

async function until<T>(fn: () => Promise<T | null>, timeoutMs = 10_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await fn();
    if (value !== null) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('condition did not settle before timeout');
}

test('build emits one self-contained Node 20 ESM worker and keeps the 14-file plugin manifest', () => {
  // Avoid overwriting dist/mcp-server.mjs during parallel test runs (which would trip live mcp_drift write brakes in mcp-e2e).
  if (!fs.existsSync(dist) || fs.statSync(src).mtimeMs > fs.statSync(dist).mtimeMs) {
    execFileSync(process.execPath, ['scripts/build.ts'], { cwd: root, stdio: 'pipe', shell: false, windowsHide: true });
  }
  assert.equal(fs.existsSync(dist), true);
  assert.equal(fs.existsSync(path.join(root, 'src', 'remote-worker.py')), false);
  assert.equal(fs.existsSync(path.join(root, 'dist', 'remote-worker.py')), false);
  assert.equal(PLUGIN_FILES.length, 14);
  assert.ok(PLUGIN_FILES.includes('dist/remote-worker.mjs'));
  assert.equal(PLUGIN_FILES.includes('dist/remote-worker.py' as never), false);
  assert.equal(loadRemoteWorkerSource(), fs.readFileSync(dist, 'utf8'));
  const source = fs.readFileSync(src, 'utf8'), bundled = fs.readFileSync(dist, 'utf8');
  assert.ok(source.split(/\r?\n/).length <= 650, `remote-worker.ts has ${source.split(/\r?\n/).length} lines`);
  assert.doesNotMatch(source, /node:sqlite|shell\s*:\s*true|\b(?:skip|todo)\s*\(/);
  assert.doesNotMatch(bundled, /node:sqlite/);
  // 单一出处：远端直接复用仓内的断言不变量、路径白名单、工作树登记解析、环境剥离与 monorepo 忽略规则，不再跨语言双写。
  for (const dep of ['./verify-counts.ts', './types.ts', './adapter-tracker.ts', './adapter.ts', './env.ts']) assert.match(source, new RegExp(`from '${dep.replace(/\./g, '\\.')}'`));
  const runner = fs.readFileSync(path.join(root, 'src', 'ssh-runner.ts'), 'utf8');
  assert.match(runner, /node --input-type=module -e/);
  assert.equal(runner.includes('finalize_js'), false);
  assert.equal(runner.includes('loadFinalizeJs'), false);
  // 引导器不进业务，脚本文本走 stdin：命令行必须短到远离 Windows 8,191 字节上限。
  const boot = runner.match(/const REMOTE_BOOT = `([^`]+)`/)?.[1] ?? '';
  assert.match(boot, /__HUFU_PAYLOAD__/);
  assert.ok(boot.length < 600, `REMOTE_BOOT is ${boot.length} chars`);
});

test('process helpers reject zombies and recognize generic terminal frames', () => {
  assert.equal(procState('4242 (code (worker) x) Z 1 4241 4241'), 'Z');
  assert.equal(procState('7 (a (b) c) R 1 0 0'), 'R');
  assert.equal(procState('77 (node) X 0 0'), 'X');
  assert.equal(procState('no parens here'), '');
  for (const pid of [0, -5, Number.NaN, null, undefined, '7']) assert.equal(isAlive(pid), false);
  const jsonType = (line: string) => { try { const v = JSON.parse(line); return v && typeof v.type === 'string' ? v.type : null; } catch { return null; } };
  const lines = ['{"type":"exec.result","usage":{"input_tokens":7}}', '{"type":"result","is_error":true}', '{"type":"turn.completed"}', '{"type":"end"}', 'VERDICT: PASS', '{"type":"item.completed"}', '{broken', 'not json', '[1,2]', '{"type":"error"}', '{"type":"result","subtype":"error"}', ''];
  const endTypes = ['exec.result', 'result', 'turn.completed', 'end'];
  assert.deepEqual(lines.map((line) => seesEndMarker(line, 'review')), lines.map((line) => endTypes.includes(jsonType(line) ?? '') || /^VERDICT:\s*(?:PASS|FAIL|ASK)\b/i.test(line)));
  assert.deepEqual(lines.map((line) => seesEndMarker(line, 'impl')), lines.map((line) => endTypes.includes(jsonType(line) ?? '')));
  assert.deepEqual(lines.filter(seesProtocolError), ['{"type":"result","is_error":true}', '{"type":"error"}', '{"type":"result","subtype":"error"}']);
  assert.equal(seesProtocolError('{"type":"error","error":{"message":"Reconnecting (1/5)"}}'), false);
});

test('standalone remote worker runs without starting the SSH runner entry point', () => {
  ensureBuilt();
  const result = spawnSync(process.execPath, [dist], {
    input: JSON.stringify({ op: 'resolve-ref', req: {} }), encoding: 'utf8', shell: false, windowsHide: true,
  });
  assert.doesNotMatch(result.stderr, /usage: ssh-runner/);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), { sha: null, error: 'missing repo_dir' });
});

test('SSH bootstrap puts only a safely quoted host PATH before Node', async () => {
  ensureBuilt();
  const configured = "/opt/node with spaces/bin:/opt/it's/bin:$(printf fixture)";
  for (const [value, prefix] of [
    [configured, "PATH='/opt/node with spaces/bin:/opt/it'\\''s/bin:$(printf fixture)' "],
    ['', ''], ['/bad\npath', ''], ['/bad\0path', ''], ['/bad\x7fpath', ''],
  ] as const) {
    const exec: SshExecFn = async (_bin, args) => {
      assert.equal(args.at(-1), prefix + REMOTE_BOOT);
      return { code: 0, stdout: '{}', stderr: '' };
    };
    assert.equal((await runSshOp('resolve-ref', { host: 'box' }, { sshHosts: { box: { env: { PATH: value } } } }, exec)).code, 0);
  }
});

test('host-probe and resolve-ref execute through the Node bootstrap', async () => {
  ensureBuilt();
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ts-probe-')));
  try {
    const repo = path.join(tmp, 'repo'), runs = path.join(tmp, 'runs');
    const head = initRepo(repo);
    git(repo, ['branch', 'feat/中文', head]);
    const env = { sshHosts: { box: { ssh_host: 'compute.example.test', runs_dir: runs, repo_dir: repo } } };
    const probe = await runSshOp('host-probe', { host: 'box' }, env, localNodeExec);
    assert.equal(probe.code, 0, JSON.stringify(probe.out));
    const health = out(probe);
    assert.equal(health.host, 'box');
    assert.ok(health.cpu_cores >= 1);
    assert.ok(health.disk_avail_gib > 0);
    assert.ok(health.disk_used_pct >= 0 && health.disk_used_pct <= 100);
    assert.equal(typeof health.mem_total_gib, 'number');
    assert.match(health.sampled_at, /^\d{4}-\d{2}-\d{2}T/);
    if (process.platform !== 'linux') assert.equal(health.load1, null);
    assert.equal(out(await runSshOp('resolve-ref', { host: 'box', worktree: repo, ref: 'feat/中文' }, env, localNodeExec)).sha, head);
    assert.equal(out(await runSshOp('resolve-ref', { host: 'box', worktree: repo, ref: 'feat/../x' }, env, localNodeExec)).sha, null);
    assert.equal(out(await runSshOp('resolve-ref', { host: 'box', worktree: repo, ref: 'HEAD' }, { sshHosts: { box: { ssh_host: 'compute.example.test', runs_dir: runs } } }, localNodeExec)).sha, null);
    const missing = path.join(tmp, 'gone');
    const invoke = (op: string, req: Out) => defaultSshExec(process.execPath, [dist], {
      stdinText: JSON.stringify({ op, req: { worktree: missing, ...req }, host_cfg: { repo_dir: '~/repo' } }),
      timeoutMs: 5000,
    });
    const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME', oldHome = process.env[homeKey];
    process.env[homeKey] = tmp;
    try {
      const ancestor = await invoke('is-ancestor', { sha: head, target_ref: 'main' });
      assert.deepEqual(JSON.parse(ancestor.stdout), { is_ancestor: true });
      const gc = await invoke('gc', { branch: 'feat/中文', expected_sha: head });
      assert.deepEqual(JSON.parse(gc.stdout), { removed: true, already_gone: true });
      assert.equal(git(repo, ['branch', '--list', 'feat/中文']), '');
    } finally {
      if (oldHome === undefined) delete process.env[homeKey]; else process.env[homeKey] = oldHome;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('start/status/cancel replay real detached children and preserve slot/env without persisting secrets', async () => {
  ensureBuilt();
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ts-lifecycle-')));
  const savedContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    const wt = path.join(tmp, 'wt'), runs = path.join(tmp, 'runs'), prompt = path.join(tmp, 'prompt.md');
    fs.mkdirSync(wt);
    fs.writeFileSync(prompt, 'hello from stdin');
    const program = "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{process.stdout.write(JSON.stringify({prompt:s,slot:process.env.HUFU_SLOT_PORT,host:process.env.HUFU_HOST_EXTRA,spec:process.env.HUFU_SPEC_EXTRA,token:process.env.GITLAB_TOKEN||null,specJson:process.env.HUFU_SPEC_ENV_JSON||null})+String.fromCharCode(10));setTimeout(()=>process.exit(0),150)});";
    const env = {
      executors: { node: { command: process.execPath, args: ['-e', program], prompt_mode: 'stdin' as const, env: { HUFU_SPEC_EXTRA: 'from-spec', GITLAB_TOKEN: 'must-not-leak' } } },
      sshHosts: { box: { ssh_host: 'compute.example.test', runs_dir: runs, env: { HUFU_HOST_EXTRA: 'from-host' } } },
    };
    const startReq = { host: 'box', dispatch_id: 'd:complete', worktree: wt, branch: 'feat/x', prompt_path: prompt, receipt_path: path.join(tmp, 'complete-receipt.json'), executor: 'node', role: 'impl', slot_port: 3100 };
    const started = await runSshOp('start', startReq, env, localNodeExec);
    assert.equal(out(started).remote, 'alive', JSON.stringify(started.out));
    // status 取回原始产物后由控制面 finalizeRawResult 收成 observation，故这里等 dead，再读远端落盘的 result.json。
    const done = await until(async () => {
      const status = out(await runSshOp('status', startReq, env, localNodeExec));
      return status.remote === 'dead' ? status : null;
    });
    assert.equal(done.kind, 'done', JSON.stringify(done));
    const runDirs = fs.readdirSync(runs);
    assert.equal(runDirs.length, 1);
    const runDir = path.join(runs, runDirs[0]!);
    const raw: Out = JSON.parse(fs.readFileSync(path.join(runDir, 'result.json'), 'utf8'));
    assert.equal(raw.hufu_raw_result, true);
    assert.equal(raw.exit_code, 0, JSON.stringify(raw));
    // 规格/宿主环境变量只经 worker 进程环境传给 CLI：放行自定义键，Git 凭据一律剥离，承载它们的注入变量也不再向下传。
    assert.deepEqual(JSON.parse(raw.stdout.trim()), { prompt: 'hello from stdin', slot: '3100', host: 'from-host', spec: 'from-spec', token: null, specJson: null });
    assert.equal(JSON.stringify(fs.readFileSync(path.join(runDir, 'state.json'), 'utf8')).includes('must-not-leak'), false);
    assert.equal(fs.existsSync(path.join(runDir, 'worker.mjs')), true);
    assert.equal(fs.existsSync(path.join(runDir, 'worker.py')), false);
    assert.equal(fs.existsSync(path.join(runDir, 'finalize.mjs')), false);

    const prefix = 'progress '.repeat(11) + 'curl --token ';
    const progress = "if (process.platform !== 'win32') process.on('SIGTERM', () => {});"
      + 'process.stdout.write(' + JSON.stringify(prefix + 'fixture-') + ');'
      + "setTimeout(() => process.stdout.write('value\\n'), 150);setInterval(() => {}, 1000);";
    const hangingEnv = { ...env, executors: { node: { command: process.execPath, args: ['-e', progress], prompt_mode: 'stdin' as const } } };
    const cancelReq = { ...startReq, dispatch_id: 'd-cancel', receipt_path: path.join(tmp, 'cancel-receipt.json') };
    assert.equal(out(await runSshOp('start', cancelReq, hangingEnv, localNodeExec)).remote, 'alive');
    const childPid = (): number | null => { try { return Number(fs.readFileSync(path.join(runs, fs.readdirSync(runs).find((name) => JSON.parse(fs.readFileSync(path.join(runs, name, 'state.json'), 'utf8')).req.dispatch_id === 'd-cancel')!, 'child.pid'), 'utf8')); } catch { return null; } };
    const pid = await until(async () => { const value = childPid(); return value && value > 0 ? value : null; });
    try {
      const livePath = path.join(runs, fs.readdirSync(runs).find((name) => name !== runDirs[0])!, 'live.json');
      const live = await until(async () => fs.existsSync(livePath) ? JSON.parse(fs.readFileSync(livePath, 'utf8')) : null);
      const expected = (prefix + '[REDACTED_SECRET]').slice(0, 120);
      assert.equal(live.activity, expected);
      assert.equal(out(await runSshOp('status', cancelReq, hangingEnv, localNodeExec)).activity, expected);
    } finally {
      assert.equal(out(await runSshOp('cancel', cancelReq, hangingEnv, localNodeExec)).remote, 'dead');
    }
    assert.equal(isAlive(pid), false, 'cancel must terminate the detached CLI child');
    const final = await until(async () => { const status = out(await runSshOp('status', cancelReq, hangingEnv, localNodeExec)); return status.remote === 'dead' ? status : null; });
    assert.equal(final.remote, 'dead');
  } finally {
    if (savedContext !== undefined) process.env.NODE_TEST_CONTEXT = savedContext;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('remote start reports a dead receipt when the worker spawn has no PID', async (t) => {
  ensureBuilt();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ts-spawn-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const runs = path.join(tmp, 'runs');
  const missing = path.join(tmp, 'missing-node');
  const exec: SshExecFn = async (_bin, args, opts) => {
    const boot = args.at(-1)!.match(/^node --input-type=module -e "([\s\S]+)"$/)![1];
    return defaultSshExec(process.execPath, ['--input-type=module', '-e', 'process.execPath = ' + JSON.stringify(missing) + ';' + boot], opts);
  };
  const env = { executors: { fixture: { command: process.execPath } }, sshHosts: { box: { runs_dir: runs } } };
  const req = { host: 'box', executor: 'fixture', worktree: tmp, dispatch_id: 'spawn-failure' };
  const result = out(await runSshOp('start', req, env, exec));
  assert.equal(result.remote, 'dead');
  assert.equal(result.error_code, 'SPAWN_FAIL');
  const rdir = path.join(runs, fs.readdirSync(runs)[0]!);
  assert.equal(fs.existsSync(path.join(rdir, 'worker.pid')), false);
  assert.equal(out(await runSshOp('status', req, env, localNodeExec)).error_code, 'SPAWN_FAIL');
});

test('inspect uses the adapter monorepo ignored-file rules', async () => {
  ensureBuilt();
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ts-mono-')));
  try {
    const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'wt');
    initRepo(repo);
    fs.writeFileSync(path.join(repo, '.gitignore'), '.coverage\n.eslintcache\ndist\n.custom-cache\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-m', 'ignore caches']);
    git(repo, ['worktree', 'add', '-b', 'feat/mono', wt]);
    for (const rel of ['.coverage', 'apps/api/.coverage', 'apps/web/.eslintcache', 'apps/web/.custom-cache']) {
      fs.mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true });
      fs.writeFileSync(path.join(wt, rel), 'cache\n');
    }
    fs.writeFileSync(path.join(wt, 'dist'), 'ordinary file\n');
    fs.mkdirSync(path.join(wt, 'ordinary'));
    fs.writeFileSync(path.join(wt, 'ordinary', 'dist'), 'ordinary file\n');
    const env = { sshHosts: { box: { runs_dir: path.join(tmp, 'runs'), repo_dir: repo } } };
    const allow = ['dist', '.coverage', '.eslintcache', '.custom-cache'];
    const view = out(await runSshOp('inspect', { host: 'box', worktree: wt, allowed_ignored_dirs: allow }, env, localNodeExec));
    // 内置缓存文件在 Monorepo 子目录下同样算预期缓存；自定义放行名仍按 adapter 规则逐级列出；同名普通文件（dist）算多余产物。
    assert.equal(view.clean, true);
    assert.deepEqual(view.extra_ignored.sort(), ['apps/web/.custom-cache', 'dist', 'ordinary/dist']);
    assert.deepEqual(out(await runSshOp('inspect', { host: 'box', worktree: wt, allowed_ignored_dirs: [] }, env, localNodeExec)).extra_ignored.sort(), ['.coverage', 'apps/api/.coverage', 'apps/web/.custom-cache', 'apps/web/.eslintcache', 'dist', 'ordinary/dist']);
    assert.deepEqual(out(await runSshOp('inspect', { host: 'box', worktree: path.join(tmp, 'missing') }, env, localNodeExec)), { clean: false, missing: true, head_sha: null, stash_count: -1, extra_ignored: [], status_text: 'missing worktree' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('verify-patch enforces scope and assertion invariants in a clean detached room', async () => {
  ensureBuilt();
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ts-verify-')));
  const savedContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    const repo = path.join(tmp, 'repo'), runs = path.join(tmp, 'runs'), wtRoot = path.join(tmp, 'rooms');
    initRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'));
    fs.mkdirSync(path.join(repo, 'tests'));
    fs.writeFileSync(path.join(repo, 'src', 'ok.ts'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(repo, 'tests', 'skip.test.ts'), "const test = require('node:test');\ntest('runs', () => {});\ntest('skip', { skip: true }, () => {});\n");
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'base']);
    const base = git(repo, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(repo, 'src', 'ok.ts'), 'export const ok = 2;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'head']);
    const head = git(repo, ['rev-parse', 'HEAD']);
    const env = { sshHosts: { box: { runs_dir: runs, repo_dir: repo, worktrees_root: wtRoot, env: { HUFU_VERIFY_HOST: 'from-host', FORCE_COLOR: '1', GITLAB_TOKEN: 'blocked' } } } };
    const verify = async (req: Record<string, unknown>) => out(await runSshOp('verify-patch', { host: 'box', worktree: repo, base_sha: base, head_sha: head, ...req }, env, localNodeExec));
    const worktrees = () => git(repo, ['worktree', 'list', '--porcelain']).split('\n\n').filter(Boolean).length;
    const strays = () => fs.existsSync(wtRoot) ? fs.readdirSync(wtRoot).filter((name) => name.startsWith('hufu-verify-')) : [];
    const exitWith = (code: number) => [process.execPath, '-e', `process.exit(${code})`];
    assert.deepEqual(await verify({ allowed_files: ['src/ok.ts'], verify_commands: [exitWith(0)] }), { ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true });
    assert.equal(worktrees(), 1);
    assert.deepEqual(strays(), []);
    const envProbe = [process.execPath, '-e', "if(process.env.HUFU_VERIFY_HOST!=='from-host'||process.env.NO_COLOR!=='1'||process.env.FORCE_COLOR||process.env.GITLAB_TOKEN||process.env.HUFU_WORKER||process.env.HUFU_DISABLE_HOOKS)process.exit(9)"];
    assert.equal((await verify({ allowed_files: ['src/ok.ts'], verify_commands: [envProbe] })).ok, true);
    const noisy = await verify({ allowed_files: ['src/ok.ts'], verify_commands: [[process.execPath, '-e', "process.stdout.write('x'.repeat(2 * 1024 * 1024))"]] });
    assert.equal(noisy.ok, false);
    assert.match(noisy.summary, /output exceeded/);

    const zeroCmd = [process.execPath, '--test', 'none*.test.ts'];
    assert.deepEqual(await verify({ allowed_files: ['src/ok.ts'], verify_commands: [zeroCmd] }), { ok: false, exit_code: 0, summary: 'assertion_invariant: test command executed 0 tests (exit 0 fake green)', assertions_run: 0, assertions_skipped: 0, command: zeroCmd, verifier_cleaned: true });
    const skippedCmd = [process.execPath, '--test', 'tests/skip.test.ts'];
    assert.deepEqual(await verify({ allowed_files: ['src/ok.ts'], verify_commands: [skippedCmd] }), { ok: false, exit_code: 0, summary: 'assertion_invariant: 1 test(s) skipped; every test must execute', assertions_run: 1, assertions_skipped: 1, command: skippedCmd, verifier_cleaned: true });
    const failing = await verify({ allowed_files: ['src/ok.ts'], verify_commands: [[process.execPath, '-e', "process.stderr.write('Error: boom glpat-abcdefghijklmnopqrstuvwxyz0123\\n');process.exit(2)"]] });
    assert.equal(failing.ok, false);
    assert.equal(failing.exit_code, 2);
    assert.match(failing.summary, /Error: boom/);
    // 失败摘要会带回命令输出，必须经控制面同一套脱敏后再落回执。
    assert.equal(failing.summary.includes('glpat-abcdefghijklmnopqrstuvwxyz0123'), false);
    assert.equal(failing.verifier_cleaned, true);
    assert.equal(worktrees(), 1);

    fs.writeFileSync(path.join(repo, 'src', 'other.ts'), 'export const other = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'outside']);
    const wide = git(repo, ['rev-parse', 'HEAD']);
    const scoped = await verify({ head_sha: wide, allowed_files: ['src/ok.ts'], verify_commands: [] });
    assert.equal(scoped.code, 'scope_violation');
    assert.deepEqual(scoped.outside, ['src/other.ts']);
    assert.equal(scoped.verifier_cleaned, true);
    assert.equal((await verify({ head_sha: wide, allowed_files: [], verify_commands: [exitWith(0)] })).ok, true, 'empty allowed_files means unrestricted scope');
    assert.equal(worktrees(), 1);
    assert.deepEqual(strays(), []);
  } finally {
    if (savedContext !== undefined) process.env.NODE_TEST_CONTEXT = savedContext;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('remote timeout ignores heartbeat frames and grants grace for work in progress', async (t) => {
  ensureBuilt();
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ts-progress-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const prompt = path.join(tmp, 'prompt.md'), runs = path.join(tmp, 'runs');
  fs.writeFileSync(prompt, 'test timeout accounting');
  async function run(program: string, dispatch_id: string) {
    const wt = path.join(tmp, dispatch_id);
    initRepo(wt);
    const env = {
      executors: { node: { command: process.execPath, args: ['-e', program], prompt_mode: 'stdin' as const } },
      sshHosts: { box: { ssh_host: 'compute.example.test', runs_dir: runs } },
    };
    const req = { host: 'box', dispatch_id, worktree: wt, branch: 'main', prompt_path: prompt, receipt_path: path.join(tmp, dispatch_id + '.json'), executor: 'node', role: 'impl', timeout_ms: 2400 };
    const started = out(await runSshOp('start', req, env, localNodeExec));
    assert.equal(started.remote, 'alive', JSON.stringify(started));
    await until(async () => {
      const status = out(await runSshOp('status', req, env, localNodeExec));
      return status.remote === 'dead' ? status : null;
    });
    const dir = fs.readdirSync(runs).find((x) => x.startsWith(dispatch_id + '_'))!;
    return JSON.parse(fs.readFileSync(path.join(runs, dir, 'result.json'), 'utf8')) as Out;
  }
  const heartbeat = 'let i=0; setInterval(()=>{console.log(JSON.stringify({type:"heartbeat",tick:i}));console.error("keepalive "+ (++i));},150);';
  const finish = 'setTimeout(()=>process.exit(0),3200);';
  const [fake, output, file] = await Promise.all([
    run(heartbeat + finish, 'heartbeat'),
    run(heartbeat + 'setTimeout(()=>console.log("Updated parser assertions"),2200);' + finish, 'output'),
    run(heartbeat + 'setTimeout(()=>require("node:fs").writeFileSync("progress.txt","changed"),2200);' + finish, 'file'),
  ]);
  assert.match(fake.stdout, /"type":"heartbeat"/);
  assert.equal(fake.timed_out, true, JSON.stringify(fake));
  assert.equal(output.timed_out, false, JSON.stringify(output));
  assert.equal(output.exit_code, 0);
  assert.equal(file.timed_out, false, JSON.stringify(file));
  assert.equal(file.exit_code, 0);
});
