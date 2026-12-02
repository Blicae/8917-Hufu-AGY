import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildWorkerEnv, createAdapter, defaultExec, parseGhPrOutput, parseGlabMrOutput, type RunnerExec } from '../src/adapter.ts';
import type { DispatchRequest, HufuConfig } from '../src/types.ts';

const sha = (ch: string) => ch.repeat(40);
const SRC = sha('a');
const RESULT = sha('b');
const CI = sha('c');
const TIP = sha('d');

function cfg(over: Partial<HufuConfig> = {}): HufuConfig {
  return {
    schema_version: 1,
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    ...over,
    tracker: { kind: 'gitlab' as const, cli: 'glab', project: 'grp/proj', target_branch: 'main', ...over.tracker },
    runner: { command: process.execPath, args: [] as string[], target_host: 'local', coding_executors: [], review_executors: [], ...over.runner },
    gc: { auto_delete: false, allowed_ignored_dirs: ['.venv', 'node_modules', '.direnv', '__pycache__', 'dist'], ...over.gc },
  };
}

function git(cwd: string, args: string[]) {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(run.status, 0, `${args.join(' ')}\n${run.stderr}`);
  return run.stdout.trim();
}

test('buildWorkerEnv strips push credentials, keeps LLM tokens, and sets HUFU_WORKER guard', () => {
  const env = buildWorkerEnv({
    PATH: 'C:\\Program Files\\Git\\cmd', GITLAB_TOKEN: 'gl', GLAB_TOKEN: 'g', GH_TOKEN: 'h',
    GITHUB_TOKEN: 'gh', CI_JOB_TOKEN: 'ci', GIT_ASKPASS: 'ask', SSH_AUTH_SOCK: '/tmp/sock',
    GITLAB_PRIVATE_TOKEN: 'p', GL_TOKEN: 'glt', GITHUB_PAT: 'pat', GH_ENTERPRISE_TOKEN: 'ent',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: 'Authorization: Bearer sec',
    GIT_CONFIG_PARAMETERS: "'credential.helper=store'", GIT_HTTP_EXTRAHEADER: 'Authorization: Bearer sec',
    HUFU_RUNNER_EXECUTORS_JSON: '{}',
    ANTHROPIC_AUTH_TOKEN: 'ant-ok', CLAUDE_CODE_OAUTH_TOKEN: 'cl-ok', HF_TOKEN: 'hf-ok', KEEP_ME: 'ok',
  }, ['CUSTOM_PASS', 'GITLAB_TOKEN'], { CUSTOM_EXTRA: 'ext-ok', GH_TOKEN: 'blocked' });
  for (const key of ['GITLAB_TOKEN', 'GLAB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'CI_JOB_TOKEN', 'GIT_ASKPASS', 'SSH_AUTH_SOCK', 'GITLAB_PRIVATE_TOKEN', 'GL_TOKEN', 'GITHUB_PAT', 'GH_ENTERPRISE_TOKEN', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_HTTP_EXTRAHEADER', 'HUFU_RUNNER_EXECUTORS_JSON']) {
    assert.equal(env[key], undefined, key);
  }
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'ant-ok');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'cl-ok');
  assert.equal(env.HF_TOKEN, 'hf-ok');
  assert.equal(env.KEEP_ME, 'ok');
  assert.equal(env.CUSTOM_EXTRA, 'ext-ok');
  assert.equal(env.HUFU_WORKER, '1');
  assert.equal(env.HUFU_DISABLE_HOOKS, '1');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_SSH_COMMAND, 'false');
  assert.equal(env.ForwardAgent, 'no');
  assert.equal(env.GIT_CONFIG_PARAMETERS, "'core.sshCommand=false' 'ssh.forwardAgent=false' 'credential.helper=' 'credential.interactive=never'");
  assert.equal(env.GCM_INTERACTIVE, 'never');
  assert.equal(env.PATH, 'C:\\Program Files\\Git\\cmd');
});

test('parseGlabMrOutput separates squash and rebase source_sha from result_sha', () => {
  const squash = parseGlabMrOutput(JSON.stringify({
    iid: 9, state: 'merged', web_url: 'https://gitlab.example/grp/proj/-/merge_requests/9',
    references: { full: 'grp/proj!9' }, sha: SRC, diff_refs: { head_sha: SRC },
    squash_commit_sha: RESULT, merge_commit_sha: null, head_pipeline: { status: 'success', sha: CI },
  }), TIP);
  assert.equal(squash.kind, 'gitlab');
  assert.equal(squash.source_sha, SRC);
  assert.equal(squash.result_sha, RESULT);
  assert.notEqual(squash.source_sha, squash.result_sha);
  assert.equal(squash.target_tip, TIP);
  assert.equal(squash.ci_state, 'success');
  assert.equal(squash.ci_head_sha, CI);
  assert.equal(squash.state, 'merged');

  const rebase = parseGlabMrOutput(JSON.stringify({
    iid: 10, state: 'merged', sha: SRC, diff_refs: { head_sha: SRC }, rebase_commit_sha: RESULT,
    pipeline: { status: 'success', sha: CI }, target_branch_sha: TIP,
  }));
  assert.equal(rebase.source_sha, SRC);
  assert.equal(rebase.result_sha, RESULT);
  assert.equal(rebase.target_tip, TIP);
  assert.equal(rebase.ci_head_sha, CI);
});

test('runner argv keeps spaced paths under shell:false and forwards quota receipt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu adapter '));
  const script = path.join(root, 'mock runner', 'cli.mjs');
  const seen = path.join(root, 'seen.json');
  const receipt = path.join(root, 'receipt dir', 'out.json');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.mkdirSync(path.dirname(receipt), { recursive: true });
  fs.writeFileSync(script, `
import fs from 'node:fs';
const argv = process.argv;
const reqPath = argv[argv.indexOf('--request') + 1];
const req = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
const prev = fs.existsSync(${JSON.stringify(seen)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(seen)}, 'utf8')) : [];
prev.push({ argv, receipt_path: req.receipt_path, gitlab: process.env.GITLAB_TOKEN ?? null, prompt: process.env.GIT_TERMINAL_PROMPT, ssh: process.env.GIT_SSH_COMMAND });
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(prev));
if (argv.includes('start')) {
  fs.writeFileSync(req.receipt_path, JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', error_code: 'QUOTA_FREEZE', retry_after_sec: 17 }));
}
`);
  const calls: string[][] = [];
  const exec: RunnerExec = async (bin, args, opts) => {
    calls.push([bin, ...args]);
    assert.equal(opts.env?.GITLAB_TOKEN, undefined);
    assert.equal(opts.env?.GIT_TERMINAL_PROMPT, '0');
    return defaultExec(bin, args, opts);
  };
  const adapter = createAdapter(cfg({ runner: { command: process.execPath, args: [script], target_host: 'local', coding_executors: [], review_executors: [] } }), {
    exec, baseEnv: { GITLAB_TOKEN: 'super-secret', GH_TOKEN: 'nope' },
  });
  const req: DispatchRequest = {
    schema_version: 1, ticket_id: 'T1', dispatch_id: 'D1', revision: 1, host: 'local',
    worktree: path.join(root, 'work tree'), branch: 'feat', prompt_path: path.join(root, 'prompt file.md'),
    receipt_path: receipt, executor: 'coder-a', role: 'impl',
  };
  fs.mkdirSync(req.worktree, { recursive: true });
  const obs = await adapter.start(req);
  assert.equal(obs.error_code, 'QUOTA_FREEZE');
  assert.equal(obs.retry_after_sec, 17);
  assert.equal(obs.dispatch_id, 'D1');
  const status = await adapter.status('D1', 'local');
  assert.equal(status.error_code, 'QUOTA_FREEZE');
  assert.equal(status.retry_after_sec, 17);
  const log = JSON.parse(fs.readFileSync(seen, 'utf8')) as Array<{ argv: string[]; receipt_path: string; gitlab: string | null }>;
  assert.equal(log.length, 2);
  assert.ok(log[0]!.argv.includes(script));
  assert.equal(log[0]!.receipt_path, receipt);
  assert.equal(log[1]!.receipt_path, receipt);
  assert.equal(log[0]!.gitlab, null);
  assert.ok(calls.every((row) => row.includes('--request')));
  assert.ok(calls.every((row) => !row.some((part) => /\bgit\b/.test(part) && part.includes('prune'))));
  fs.rmSync(root, { recursive: true, force: true });
});

test('inspectWorktree reports ignored files outside the allow list', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu inspect '));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 't@example.com']);
  git(root, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(root, '.gitignore'), 'secrets/\nnode_modules/\ndist\n');
  fs.writeFileSync(path.join(root, 'keep.txt'), 'ok\n');
  git(root, ['add', '.gitignore', 'keep.txt']);
  git(root, ['commit', '-m', 'init']);
  fs.mkdirSync(path.join(root, 'secrets'));
  fs.writeFileSync(path.join(root, 'secrets', 'local.env'), 'TOKEN=1\n');
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'pkg.txt'), 'x\n');
  fs.writeFileSync(path.join(root, 'dist'), 'ignored-regular-file\n');
  const view = await createAdapter(cfg(), { exec: defaultExec }).inspectWorktree('local', root);
  assert.equal(view.clean, true);
  assert.match(view.head_sha ?? '', /^[0-9a-f]{40}$/);
  assert.equal(view.stash_count, 0);
  assert.ok(view.extra_ignored.some((rel) => rel === 'secrets' || rel.startsWith('secrets/')));
  assert.ok(view.extra_ignored.includes('dist'));
  assert.equal(view.extra_ignored.some((rel) => rel === 'node_modules' || rel.startsWith('node_modules/')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('removeWorktreeSafe unlinks a junction and leaves the sentinel tree intact', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu gc '));
  const repo = path.join(root, 'main repo');
  const wt = path.join(root, 'feature tree');
  const outside = path.join(root, 'outside data');
  const sentinel = path.join(outside, 'sentinel.txt');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't@example.com']);
  git(repo, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  git(repo, ['worktree', 'add', '-b', 'feat/gc', wt]);
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(sentinel, 'keep-me\n');
  const link = path.join(wt, 'node_modules');
  fs.symlinkSync(outside, link, 'junction');
  assert.equal(fs.readFileSync(path.join(link, 'sentinel.txt'), 'utf8'), 'keep-me\n');
  const calls: string[][] = [];
  const exec: RunnerExec = async (bin, args, opts) => {
    calls.push(args);
    assert.equal(bin === 'git' || bin === process.execPath, true);
    return defaultExec(bin, args, opts);
  };
  const result = await createAdapter(cfg(), { exec }).removeWorktreeSafe('local', wt, 'feat/gc');
  assert.deepEqual(result, { removed: true });
  assert.equal(fs.existsSync(sentinel), true);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep-me\n');
  assert.equal(fs.existsSync(outside), true);
  assert.equal(fs.existsSync(wt), false);
  const trees = git(repo, ['worktree', 'list', '--porcelain']);
  assert.equal(trees.includes(wt), false);
  const branches = git(repo, ['branch']);
  assert.equal(branches.includes('feat/gc'), false);
  assert.equal(calls.some((args) => args.includes('prune')), false);
  assert.ok(calls.some((args) => args.includes('worktree') && args.includes('remove') && args.includes(wt)));
  assert.ok(calls.some((args) => args.includes('update-ref') && args.includes('-d') && args.includes('refs/heads/feat/gc')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('probeTracker keeps glab auth token, drops failed stdout, and uses MR target_branch', async () => {
  const seenCalls: Array<{ args: string[]; token?: string }> = [];
  const execFail: RunnerExec = async (_bin, args, opts) => {
    seenCalls.push({ args, token: opts.env?.GLAB_TOKEN });
    return { code: 1, stdout: JSON.stringify({ iid: 9, state: 'merged', sha: SRC }), stderr: 'auth err' };
  };
  const failSnap = await createAdapter(cfg(), { exec: execFail, baseEnv: { GLAB_TOKEN: 'keep-for-glab' } }).probeTracker('grp/proj', 9);
  assert.equal(failSnap.state, 'unknown');
  assert.equal(failSnap.source_sha, null);
  assert.equal(seenCalls[0]?.token, 'keep-for-glab');

  const branchQueries: string[] = [];
  const execOk: RunnerExec = async (_bin, args) => {
    branchQueries.push(args.join(' '));
    if (args[0] === 'mr') return { code: 0, stdout: JSON.stringify({ iid: 9, state: 'opened', target_branch: 'release/1.0', sha: SRC }), stderr: '' };
    return { code: 0, stdout: JSON.stringify({ commit: { id: TIP } }), stderr: '' };
  };
  const okSnap = await createAdapter(cfg(), { exec: execOk }).probeTracker('grp/proj', 9);
  assert.equal(okSnap.target_tip, TIP);
  assert.ok(branchQueries[1]?.includes('release%2F1.0'));
});

test('self-hosted GitLab tracker commands use the origin host and repository cwd', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-glab-host-'));
  try {
    git(root, ['init', '-b', 'main']);
    git(root, ['remote', 'add', 'origin', 'https://gitlab.example.com:12345/grp/proj.git']);
    const calls: Array<{ args: string[]; cwd?: string }> = [];
    const exec: RunnerExec = async (_bin, args, opts) => {
      calls.push({ args, cwd: opts.cwd });
      if (args[0] === 'mr') return { code: 0, stdout: JSON.stringify({ iid: 4, state: 'opened', sha: SRC, target_branch: 'main' }), stderr: '' };
      return { code: 0, stdout: JSON.stringify({ commit: { id: TIP } }), stderr: '' };
    };
    const adapter = createAdapter(cfg(), { exec, repoDir: root });
    const snap = await adapter.probeTracker('grp/proj', 4);
    assert.equal(snap.target_tip, TIP);
    assert.deepEqual(calls[0], { args: ['mr', 'view', '4', '-R', 'gitlab.example.com:12345/grp/proj', '-F', 'json'], cwd: root });
    assert.deepEqual(calls[1], { args: ['api', 'projects/grp%2Fproj/repository/branches/main', '--hostname', 'gitlab.example.com:12345'], cwd: root });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('removeWorktreeSafe refuses mismatched branch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu safe '));
  const repo = path.join(root, 'repo'), wt = path.join(root, 'wt');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't@example.com']);
  git(repo, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['commit', '-m', 'init']);
  git(repo, ['worktree', 'add', '-b', 'feat/real', wt]);
  const ad = createAdapter(cfg(), { exec: defaultExec });
  const mismatch = await ad.removeWorktreeSafe('local', wt, 'feat/other');
  assert.equal(mismatch.removed, false);
  assert.equal(fs.existsSync(wt), true);
  assert.deepEqual(await ad.removeWorktreeSafe('local', wt, 'feat/real'), { removed: true });
  fs.rmSync(root, { recursive: true, force: true });
});

test('removeWorktreeSafe revoking guard inside dropVerifiedBranch preserves branch and resumes pendingDrop', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu dropguard '));
  const repo = path.join(root, 'repo'), wt = path.join(root, 'wt');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't@example.com']);
  git(repo, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['commit', '-m', 'init']);
  git(repo, ['worktree', 'add', '-b', 'feat/drop-guard', wt]);
  const ad = createAdapter(cfg(), { exec: defaultExec });
  let guardCalls = 0;
  const paused = await ad.removeWorktreeSafe('local', wt, 'feat/drop-guard', undefined, undefined, () => ++guardCalls < 3);
  assert.equal(paused.removed, false);
  assert.equal(paused.deferred, true);
  assert.equal(paused.error, 'auth_revoked');
  assert.ok(paused.pending_drop);
  assert.equal(guardCalls, 3);
  assert.equal(fs.existsSync(wt), false);
  assert.equal(git(repo, ['branch']).includes('feat/drop-guard'), true);
  assert.equal(ad.hasPendingDrop?.(wt, 'feat/drop-guard'), true);
  // Fresh adapter restored via restorePendingDrop refuses to delete if checked out in another worktree, then deletes once detached
  const wt2 = path.join(root, 'wt2');
  git(repo, ['worktree', 'add', wt2, 'feat/drop-guard']);
  const ad2 = createAdapter(cfg(), { exec: defaultExec });
  ad2.restorePendingDrop?.(wt, paused.pending_drop!);
  const checkedOut = await ad2.removeWorktreeSafe('local', wt, 'feat/drop-guard', undefined, undefined, () => true);
  assert.equal(checkedOut.removed, false);
  assert.equal(checkedOut.error, 'branch checked out in another worktree');
  assert.deepEqual(checkedOut.pending_drop, paused.pending_drop);
  assert.equal(git(repo, ['branch']).includes('feat/drop-guard'), true);
  git(repo, ['worktree', 'remove', wt2]);
  const resumed = await ad2.removeWorktreeSafe('local', wt, 'feat/drop-guard', undefined, undefined, () => true);
  assert.deepEqual(resumed, { removed: true });
  assert.equal(git(repo, ['branch']).includes('feat/drop-guard'), false);
  assert.equal(ad2.hasPendingDrop?.(wt, 'feat/drop-guard'), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('inspectWorktree ignores main-branch stash and nested cache dirs, while catching same-branch stash and .env', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu nest '));
  const repo = path.join(root, 'repo'), wt = path.join(root, 'wt');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't@example.com']);
  git(repo, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '__pycache__/\n.venv/\n.env\n');
  fs.writeFileSync(path.join(repo, 'app.py'), 'x=1\n');
  git(repo, ['add', '.gitignore', 'app.py']);
  git(repo, ['commit', '-m', 'init']);
  git(repo, ['worktree', 'add', '-b', 'feat/nested-cache', wt]);
  fs.writeFileSync(path.join(repo, 'app.py'), 'x=2\n');
  git(repo, ['stash', 'push', '-m', 'main-only']);
  fs.mkdirSync(path.join(wt, 'scripts', 'gate', '__pycache__'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'scripts', 'gate', '__pycache__', 'a.pyc'), 'x');
  fs.mkdirSync(path.join(wt, 'apps', 'backend', '.venv'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'apps', 'backend', '.venv', 'pyvenv.cfg'), 'home=x\n');
  const ad = createAdapter(cfg(), { exec: defaultExec });
  const okView = await ad.inspectWorktree('local', wt);
  assert.equal(okView.clean, true);
  assert.equal(okView.stash_count, 0);
  assert.deepEqual(okView.extra_ignored, []);
  fs.writeFileSync(path.join(wt, 'apps', 'backend', '.env'), 'SECRET=1\n');
  const envView = await ad.inspectWorktree('local', wt);
  assert.deepEqual(envView.extra_ignored, ['apps/backend/.env']);
  fs.unlinkSync(path.join(wt, 'apps', 'backend', '.env'));
  fs.writeFileSync(path.join(wt, 'app.py'), 'x=3\n');
  git(wt, ['stash', 'push', '-m', 'feat-stash']);
  const brView = await ad.inspectWorktree('local', wt);
  assert.equal(brView.stash_count, 1);
  git(wt, ['stash', 'drop', 'stash@{0}']);
  assert.deepEqual(await ad.removeWorktreeSafe('local', wt, 'feat/nested-cache'), { removed: true });
  fs.rmSync(root, { recursive: true, force: true });
});

test('non-local host routing preserves roEnv, omits start cwd, and handles inspect/merge-base/gc', async () => {
  const seen: Array<{ op: string; payload: Record<string, any>; opts: { cwd?: string; env?: NodeJS.ProcessEnv } }> = [];
  let mode: 'ok' | 'fail' | 'deferred' | 'bad_rc_true' = 'ok';
  const exec: RunnerExec = async (_bin, args, opts) => {
    const op = args[0] ?? '';
    const reqPath = args[args.indexOf('--request') + 1]!;
    const payload = JSON.parse(fs.readFileSync(reqPath, 'utf8')) as Record<string, any>;
    seen.push({ op, payload, opts });
    if (op === 'start') return { code: 0, stdout: '{}', stderr: '' };
    if (op === 'inspect') {
      if (mode === 'fail') return { code: 1, stdout: 'not-json', stderr: 'ssh unreachable' };
      return { code: 0, stdout: JSON.stringify({ clean: true, head_sha: SRC, stash_count: 0, extra_ignored: ['tmp.bak'], status_text: '' }), stderr: '' };
    }
    if (op === 'merge-base') {
      if (mode === 'fail') return { code: 1, stdout: '', stderr: 'fetch err' };
      return { code: 0, stdout: JSON.stringify({ merge_base: RESULT, is_ancestor: true, mr_head_contains: false }), stderr: '' };
    }
    if (op === 'gc') {
      if (mode === 'deferred') return { code: 1, stdout: JSON.stringify({ removed: false, deferred: true, error: 'EBUSY lock' }), stderr: '' };
      if (mode === 'bad_rc_true') return { code: 1, stdout: JSON.stringify({ removed: true }), stderr: 'partial fail' };
      if (mode === 'fail') return { code: 1, stdout: 'broken', stderr: 'gc crash' };
      return { code: 0, stdout: JSON.stringify({ removed: true }), stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected ${op}` };
  };

  const ad = createAdapter(cfg(), { exec, baseEnv: { SSH_AUTH_SOCK: '/tmp/agent.sock', GITLAB_TOKEN: 'sec' } });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu remote '));
  const localWt = path.join(root, 'wt');
  fs.mkdirSync(localWt, { recursive: true });
  const receipt = path.join(root, 'receipt.json');

  await ad.start({
    schema_version: 1, ticket_id: 'TR1', dispatch_id: 'DR1', revision: 1,
    host: 'remote-box', worktree: '/srv/wt', branch: 'feat/x', prompt_path: path.join(root, 'p.md'),
    receipt_path: receipt, executor: 'coder-a', role: 'impl',
  });
  await ad.start({
    schema_version: 1, ticket_id: 'TR2', dispatch_id: 'DR2', revision: 1,
    host: 'local', worktree: localWt, branch: 'feat/y', prompt_path: path.join(root, 'p2.md'),
    receipt_path: receipt, executor: 'coder-a', role: 'impl',
  });
  assert.equal(seen[0]?.op, 'start');
  assert.equal(seen[0]?.opts.cwd, undefined);
  assert.equal(seen[0]?.opts.env?.SSH_AUTH_SOCK, '/tmp/agent.sock');
  assert.equal(seen[0]?.opts.env?.GITLAB_TOKEN, undefined);
  assert.equal(seen[0]?.opts.env?.HUFU_WORKER, '1');
  assert.equal(seen[0]?.opts.env?.GIT_SSH_COMMAND, undefined);
  assert.equal(seen[1]?.op, 'start');
  assert.equal(seen[1]?.opts.cwd, localWt);
  assert.equal(seen[1]?.opts.env?.GIT_SSH_COMMAND, 'false');
  assert.equal(seen[1]?.opts.env?.SSH_AUTH_SOCK, undefined);

  const insp = await ad.inspectWorktree('remote-box', '/srv/wt');
  assert.equal(insp.clean, true);
  assert.equal(insp.head_sha, SRC);
  assert.equal(insp.stash_count, 0);
  assert.deepEqual(insp.extra_ignored, ['tmp.bak']);
  assert.deepEqual(seen[2]?.payload.allowed_ignored_dirs, cfg().gc.allowed_ignored_dirs);
  assert.equal(seen[2]?.opts.env?.SSH_AUTH_SOCK, '/tmp/agent.sock');

  const mb = await ad.checkMergeBase!('remote-box', '/srv/wt', SRC, TIP, 42);
  assert.deepEqual(mb, { merge_base: RESULT, is_ancestor: true, mr_head_contains: false });
  assert.equal(seen[3]?.payload.mr_iid, 42);

  assert.deepEqual(await ad.removeWorktreeSafe('remote-box', '/srv/wt', 'feat/x'), { removed: true });
  mode = 'deferred';
  assert.deepEqual(await ad.removeWorktreeSafe('remote-box', '/srv/wt', 'feat/x'), { removed: false, deferred: true, error: 'EBUSY lock' });
  mode = 'bad_rc_true';
  assert.equal((await ad.removeWorktreeSafe('remote-box', '/srv/wt', 'feat/x')).removed, false);
  mode = 'fail';
  assert.equal((await ad.inspectWorktree('remote-box', '/srv/wt')).clean, false);
  assert.deepEqual(await ad.checkMergeBase!('remote-box', '/srv/wt', SRC, TIP), { merge_base: null, is_ancestor: false });
  assert.equal((await ad.removeWorktreeSafe('remote-box', '/srv/wt', 'feat/x')).removed, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('detectTracker classifies auto remotes and honors an explicit kind', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu detect '));
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu detect bare '));
  git(root, ['init', '-b', 'main']);
  const seen: Array<{ args: string[]; prompt?: string; token?: string }> = [];
  const exec: RunnerExec = async (bin, args, opts) => {
    seen.push({ args, prompt: opts.env?.GIT_TERMINAL_PROMPT, token: opts.env?.GH_TOKEN });
    assert.equal(bin, 'git');
    return defaultExec(bin, args, opts);
  };
  const auto = createAdapter(cfg({ tracker: { kind: 'auto', cli: 'auto', project: 'grp/proj', target_branch: 'main' } }), {
    exec, baseEnv: { GIT_TERMINAL_PROMPT: '1', GH_TOKEN: 'keep-for-read' },
  });
  assert.equal(await auto.detectTracker!(root), 'local');
  assert.equal(await auto.detectTracker!(bare), 'local');
  git(root, ['remote', 'add', 'origin', 'https://github.com/org/repo.git']);
  assert.equal(await auto.detectTracker!(root), 'github');
  git(root, ['remote', 'set-url', 'origin', 'git@GitHub.com:org/repo.git']);
  assert.equal(await auto.detectTracker!(root), 'github');
  git(root, ['remote', 'set-url', 'origin', 'ssh://git@github.com/org/repo.git']);
  assert.equal(await auto.detectTracker!(root), 'github');
  git(root, ['remote', 'set-url', 'origin', 'https://gitlab.example/grp/proj.git']);
  assert.equal(await auto.detectTracker!(root), 'gitlab');
  git(root, ['remote', 'set-url', 'origin', 'https://gitlab.example/github-mirror/proj.git']);
  assert.equal(await auto.detectTracker!(root), 'gitlab');
  git(root, ['remote', 'set-url', 'origin', 'git@gitlab.example:grp/proj.git']);
  assert.equal(await auto.detectTracker!(root), 'gitlab');
  git(root, ['remote', 'remove', 'origin']);
  assert.equal(await auto.detectTracker!(root), 'local');
  git(root, ['remote', 'add', 'origin', '../not-a-url']);
  const stored = git(root, ['remote', 'get-url', 'origin']);
  assert.equal(stored.includes('://'), false);
  assert.equal(stored.includes('@'), false);
  assert.equal(await auto.detectTracker!(root), 'local');
  assert.ok(seen.length > 0);
  assert.ok(seen.every((row) => row.prompt === '0' && row.token === 'keep-for-read'));
  assert.ok(seen.every((row) => row.args[1] === root || row.args[1] === bare));
  assert.deepEqual(seen[0]!.args.slice(2), ['remote', 'get-url', 'origin']);

  const calls: string[][] = [];
  const spy: RunnerExec = async (_bin, args) => { calls.push(args); return { code: 0, stdout: 'https://gitlab.example/grp/proj.git\n', stderr: '' }; };
  const forced = createAdapter(cfg({ tracker: { kind: 'github', cli: 'gh', project: 'org/repo', target_branch: 'main' } }), { exec: spy });
  assert.equal(await forced.detectTracker!(root), 'github');
  const localKind = createAdapter(cfg({ tracker: { kind: 'local', cli: 'auto', project: 'grp/proj', target_branch: 'main' } }), { exec: spy });
  assert.equal(await localKind.detectTracker!(root), 'local');
  const glKind = createAdapter(cfg({ tracker: { kind: 'gitlab', cli: 'glab', project: 'grp/proj', target_branch: 'main' } }), { exec: spy });
  assert.equal(await glKind.detectTracker!(root), 'gitlab');
  assert.equal(calls.length, 0);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(bare, { recursive: true, force: true });
});

test('parseGhPrOutput maps pull state, shas, and statusCheckRollup', () => {
  const base = { number: 9, url: 'https://github.com/org/repo/pull/9', headRefOid: SRC, baseRefOid: TIP, mergeCommit: { oid: RESULT } };
  const open = parseGhPrOutput(JSON.stringify({ ...base, state: 'OPEN', statusCheckRollup: [{ conclusion: 'SUCCESS' }, { conclusion: 'NEUTRAL' }, { state: 'SKIPPED' }] }), sha('e'));
  assert.equal(open.kind, 'github');
  assert.equal(open.iid, 9);
  assert.equal(open.url, 'https://github.com/org/repo/pull/9');
  assert.equal(open.state, 'opened');
  assert.equal(open.source_sha, SRC);
  assert.equal(open.result_sha, RESULT);
  assert.equal(open.target_tip, sha('e'));
  assert.equal(open.ci_state, 'success');
  assert.equal(open.ci_head_sha, SRC);

  const merged = parseGhPrOutput(JSON.stringify({ ...base, state: 'MERGED', statusCheckRollup: [{ conclusion: 'SUCCESS' }] }));
  assert.equal(merged.state, 'merged');
  assert.equal(merged.target_tip, TIP);
  const closed = parseGhPrOutput(JSON.stringify({ ...base, state: 'CLOSED', statusCheckRollup: [] }));
  assert.equal(closed.state, 'closed');
  assert.equal(closed.ci_state, 'unknown');
  assert.equal(closed.ci_head_sha, null);
  assert.equal(parseGhPrOutput(JSON.stringify({ state: 'DRAFT' })).state, 'unknown');
  assert.equal(parseGhPrOutput('').kind, 'github');
  assert.equal(parseGhPrOutput('').source_sha, null);

  for (const conclusion of ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED']) {
    const snap = parseGhPrOutput(JSON.stringify({ ...base, state: 'OPEN', statusCheckRollup: [{ conclusion: 'SUCCESS' }, { conclusion }] }));
    assert.equal(snap.ci_state, 'failed', conclusion);
    assert.equal(snap.ci_head_sha, SRC);
  }
  for (const status of ['PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED', 'WAITING']) {
    const viaState = parseGhPrOutput(JSON.stringify({ headRefOid: SRC, state: 'OPEN', statusCheckRollup: [{ state: status }] }));
    const viaStatus = parseGhPrOutput(JSON.stringify({ headRefOid: SRC, state: 'OPEN', statusCheckRollup: [{ status }] }));
    assert.equal(viaState.ci_state, 'running', status);
    assert.equal(viaStatus.ci_state, 'running', status);
    assert.equal(viaStatus.ci_head_sha, SRC);
  }
  const mixed = parseGhPrOutput(JSON.stringify({ headRefOid: 'nope', state: 'OPEN', statusCheckRollup: [{ conclusion: 'SUCCESS' }, { conclusion: 'BOGUS' }] }));
  assert.equal(mixed.ci_state, 'unknown');
  assert.equal(mixed.ci_head_sha, null);
  assert.equal(mixed.source_sha, null);
});

test('github and local probeTracker and mergeMr use the matching CLI', async () => {
  const calls: Array<{ bin: string; args: string[]; token?: string }> = [];
  let mode: 'oid' | 'branch' | 'fail' = 'oid';
  const exec: RunnerExec = async (bin, args, opts) => {
    calls.push({ bin, args, token: opts.env?.GH_TOKEN });
    if (mode === 'fail') return { code: 1, stdout: JSON.stringify({ state: 'MERGED', headRefOid: SRC }), stderr: 'denied' };
    if (args[0] === 'pr' && args[1] === 'view') {
      const doc = mode === 'oid'
        ? { number: 9, url: 'https://github.com/org/repo/pull/9', state: 'OPEN', headRefOid: SRC, baseRefOid: TIP, baseRefName: 'release/1.0', mergeCommit: { oid: RESULT }, statusCheckRollup: [{ conclusion: 'SUCCESS' }] }
        : { number: 9, url: 'https://github.com/org/repo/pull/9', state: 'OPEN', headRefOid: SRC, baseRefName: 'release/1.0', statusCheckRollup: [{ conclusion: 'FAILURE' }, { status: 'IN_PROGRESS' }] };
      return { code: 0, stdout: JSON.stringify(doc), stderr: '' };
    }
    if (args[0] === 'api') return { code: 0, stdout: JSON.stringify({ commit: { sha: TIP } }), stderr: '' };
    if (args[0] === 'pr' && args[1] === 'merge') return { code: 0, stdout: 'merged\n', stderr: '' };
    return { code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
  };
  const gh = createAdapter(cfg({ tracker: { kind: 'github', cli: 'auto', project: 'org/repo', target_branch: 'main' } }), { exec, baseEnv: { GH_TOKEN: 'keep-for-gh' } });
  const snap = await gh.probeTracker('org/repo', 9);
  assert.equal(snap.kind, 'github');
  assert.equal(snap.project, 'org/repo');
  assert.equal(snap.iid, 9);
  assert.equal(snap.state, 'opened');
  assert.equal(snap.source_sha, SRC);
  assert.equal(snap.result_sha, RESULT);
  assert.equal(snap.target_tip, TIP);
  assert.equal(snap.ci_state, 'success');
  assert.equal(snap.ci_head_sha, SRC);
  assert.equal(calls[0]?.bin, 'gh');
  assert.equal(calls[0]?.token, 'keep-for-gh');
  assert.deepEqual(calls[0]?.args, ['pr', 'view', '9', '-R', 'org/repo', '--json', 'number,url,state,headRefOid,headRefName,baseRefOid,baseRefName,mergeCommit,statusCheckRollup']);
  assert.equal(calls.length, 1);

  calls.length = 0;
  mode = 'branch';
  const named = createAdapter(cfg({ tracker: { kind: 'github', cli: 'gh-custom', project: 'org/repo', target_branch: 'main' } }), { exec });
  const branched = await named.probeTracker('org/repo', 9);
  assert.equal(branched.target_tip, TIP);
  assert.equal(branched.ci_state, 'failed');
  assert.equal(branched.ci_head_sha, SRC);
  assert.equal(calls[0]?.bin, 'gh-custom');
  assert.equal(calls[1]?.bin, 'gh-custom');
  assert.deepEqual(calls[1]?.args, ['api', 'repos/org/repo/branches/release%2F1.0']);

  calls.length = 0;
  mode = 'fail';
  const failed = await gh.probeTracker('org/repo', 9);
  assert.equal(failed.state, 'unknown');
  assert.equal(failed.source_sha, null);
  assert.equal(failed.kind, 'github');

  calls.length = 0;
  mode = 'oid';
  assert.deepEqual(await named.mergeMr!('org/repo', 9, SRC), { merged: true });
  assert.deepEqual(calls[0]?.args, ['pr', 'merge', '9', '-R', 'org/repo', '--match-head-commit', SRC, '--merge']);
  calls.length = 0;
  const deny: RunnerExec = async (bin, args) => {
    calls.push({ bin, args });
    return { code: 1, stdout: '', stderr: 'merge rejected' };
  };
  const denied = createAdapter(cfg({ tracker: { kind: 'github', cli: 'gh', project: 'org/repo', target_branch: 'main' } }), { exec: deny });
  assert.deepEqual(await denied.mergeMr!('org/repo', 9, SRC), { merged: false, error: 'merge rejected' });

  const localCalls: string[][] = [];
  const local = createAdapter(cfg({ tracker: { kind: 'local', cli: 'auto', project: 'grp/proj', target_branch: 'main' } }), {
    exec: async (_bin, args) => { localCalls.push(args); return { code: 0, stdout: '', stderr: '' }; },
  });
  assert.deepEqual(await local.probeTracker('grp/proj', 4), {
    schema_version: 1, kind: 'local', project: 'grp/proj', iid: 4, url: '', state: 'unknown',
    source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null,
  });
  assert.deepEqual(await local.mergeMr!('grp/proj', 4, SRC), { merged: false, error: 'local tracker uses mergeLocal' });
  assert.equal(localCalls.length, 0);

  const glCalls: Array<{ bin: string; args: string[] }> = [];
  const gl = createAdapter(cfg({ tracker: { kind: 'gitlab', cli: 'auto', project: 'grp/proj', target_branch: 'main' } }), {
    exec: async (bin, args) => {
      glCalls.push({ bin, args });
      if (args[0] === 'mr') return { code: 0, stdout: JSON.stringify({ iid: 4, state: 'opened', sha: SRC, target_branch: 'main' }), stderr: '' };
      return { code: 0, stdout: JSON.stringify({ commit: { id: TIP } }), stderr: '' };
    },
  });
  const glSnap = await gl.probeTracker('grp/proj', 4);
  assert.equal(glSnap.kind, 'gitlab');
  assert.equal(glSnap.target_tip, TIP);
  assert.equal(glCalls[0]?.bin, 'glab');
  assert.equal(glCalls[0]?.args[0], 'mr');
});

function linkedRepo(label: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), label));
  const main = path.join(root, 'main');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(main, { recursive: true });
  git(main, ['init', '-b', 'main']);
  git(main, ['config', 'user.email', 't@example.com']);
  git(main, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(main, 'a.txt'), 'base\n');
  git(main, ['add', 'a.txt']);
  git(main, ['commit', '-m', 'init']);
  git(main, ['worktree', 'add', '-b', 'feat/merge', wt]);
  fs.writeFileSync(path.join(wt, 'a.txt'), 'feature\n');
  git(wt, ['add', 'a.txt']);
  git(wt, ['commit', '-m', 'feat']);
  return { root, main, wt, head: git(wt, ['rev-parse', 'HEAD']), mainHead: git(main, ['rev-parse', 'HEAD']) };
}

test('mergeLocal fast-fails dirty main, wrong branch, and head mismatch before a no-ff merge', async () => {
  const ok = linkedRepo('hufu merge ');
  fs.mkdirSync(path.join(ok.main, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(ok.main, '.hufu', 'STATE.md'), '# state\n');
  const calls: string[][] = [];
  const exec: RunnerExec = async (bin, args, opts) => {
    calls.push(args);
    assert.equal(bin, 'git');
    assert.equal(opts.env?.GIT_SSH_COMMAND, 'false');
    assert.equal(opts.env?.GITLAB_TOKEN, undefined);
    return defaultExec(bin, args, opts);
  };
  const ad = createAdapter(cfg({ tracker: { kind: 'local', cli: 'auto', project: 'grp/proj', target_branch: 'main' } }), {
    exec, baseEnv: { GITLAB_TOKEN: 'strip-me' },
  });
  assert.deepEqual(await ad.mergeLocal!('local', ok.wt, 'feat/merge', 'main', ok.head), { merged: true });
  assert.equal(fs.readFileSync(path.join(ok.main, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'feature\n');
  assert.equal(git(ok.main, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
  assert.equal(git(ok.main, ['log', '-1', '--format=%s']), "Merge branch 'feat/merge'");
  assert.equal(git(ok.main, ['rev-parse', 'HEAD^1']), ok.mainHead);
  assert.equal(git(ok.main, ['rev-parse', 'HEAD^2']), ok.head);
  assert.ok(calls.some((args) => args.includes('merge') && args.includes('--no-ff') && args.includes(ok.head)));
  fs.rmSync(ok.root, { recursive: true, force: true });

  const conflict = linkedRepo('hufu conflict ');
  fs.writeFileSync(path.join(conflict.main, 'a.txt'), 'main edit\n');
  git(conflict.main, ['add', 'a.txt']);
  git(conflict.main, ['commit', '-m', 'conflict']);
  const cRes = await ad.mergeLocal!('local', conflict.wt, 'feat/merge', 'main', conflict.head);
  assert.equal(cRes.merged, false);
  assert.equal(fs.existsSync(path.join(conflict.main, '.git', 'MERGE_HEAD')), false);
  assert.equal(git(conflict.main, ['status', '--porcelain']), '');
  fs.rmSync(conflict.root, { recursive: true, force: true });

  const badGc = linkedRepo('hufu gc sha ');
  assert.deepEqual(await ad.removeWorktreeSafe('local', badGc.wt, 'feat/merge', sha('f')), { removed: false, error: 'blocked by worktree inspection' });
  fs.rmSync(badGc.root, { recursive: true, force: true });

  const dirty = linkedRepo('hufu dirty ');
  fs.writeFileSync(path.join(dirty.main, 'a.txt'), 'dirty\n');
  const dirtyAd = createAdapter(cfg(), { exec: defaultExec });
  const dirtyRes = await dirtyAd.mergeLocal!('local', dirty.wt, 'feat/merge', 'main', dirty.head);
  assert.equal(dirtyRes.merged, false);
  assert.equal(dirtyRes.error, 'main worktree is dirty');
  assert.equal(git(dirty.main, ['rev-parse', 'HEAD']), dirty.mainHead);
  fs.rmSync(dirty.root, { recursive: true, force: true });

  // Untracked .hufu/STATE.md and .hufu/HANDOFF.md must NOT block mergeLocal, while dirty .hufu/config.json still blocks
  const hufuLocal = linkedRepo('hufu handoff merge ');
  fs.mkdirSync(path.join(hufuLocal.main, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(hufuLocal.main, '.hufu', 'STATE.md'), '# state\n');
  fs.writeFileSync(path.join(hufuLocal.main, '.hufu', 'HANDOFF.md'), '# handoff\n');
  fs.mkdirSync(path.join(hufuLocal.main, '.hufu', 'handoffs'), { recursive: true });
  fs.mkdirSync(path.join(hufuLocal.main, '.hufu', 'states'), { recursive: true });
  fs.writeFileSync(path.join(hufuLocal.main, '.hufu', 'handoffs', 'abc123.md'), '# handoff note\n');
  fs.writeFileSync(path.join(hufuLocal.main, '.hufu', 'states', 'coder-a.md'), '# state note\n');
  const hufuAd = createAdapter(cfg({ tracker: { kind: 'local', cli: 'auto', project: 'grp/proj', target_branch: 'main' } }), { exec: defaultExec });
  assert.deepEqual(await hufuAd.mergeLocal!('local', hufuLocal.wt, 'feat/merge', 'main', hufuLocal.head), { merged: true });
  fs.rmSync(hufuLocal.root, { recursive: true, force: true });

  const hufuDirtyCfg = linkedRepo('hufu dirty cfg ');
  fs.mkdirSync(path.join(hufuDirtyCfg.main, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(hufuDirtyCfg.main, '.hufu', 'HANDOFF.md'), '# handoff\n');
  fs.writeFileSync(path.join(hufuDirtyCfg.main, '.hufu', 'config.json'), '{}\n');
  assert.deepEqual(await hufuAd.mergeLocal!('local', hufuDirtyCfg.wt, 'feat/merge', 'main', hufuDirtyCfg.head), { merged: false, error: 'main worktree is dirty' });
  fs.rmSync(hufuDirtyCfg.root, { recursive: true, force: true });

  // Tracked and modified .hufu/HANDOFF.md must STILL block mergeLocal
  const hufuTracked = linkedRepo('hufu tracked handoff ');
  fs.mkdirSync(path.join(hufuTracked.main, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(hufuTracked.main, '.hufu', 'HANDOFF.md'), '# tracked\n');
  git(hufuTracked.main, ['add', '.hufu/HANDOFF.md']);
  git(hufuTracked.main, ['commit', '-m', 'track handoff']);
  fs.writeFileSync(path.join(hufuTracked.main, '.hufu', 'HANDOFF.md'), '# modified tracked\n');
  assert.deepEqual(await hufuAd.mergeLocal!('local', hufuTracked.wt, 'feat/merge', 'main', hufuTracked.head), { merged: false, error: 'main worktree is dirty' });
  fs.rmSync(hufuTracked.root, { recursive: true, force: true });

  const wrong = linkedRepo('hufu branch ');
  git(wrong.main, ['checkout', '-b', 'other']);
  const wrongRes = await dirtyAd.mergeLocal!('local', wrong.wt, 'feat/merge', 'main', wrong.head);
  assert.equal(wrongRes.merged, false);
  assert.equal(wrongRes.error, 'target branch mismatch');
  assert.equal(git(wrong.main, ['rev-parse', 'main']), wrong.mainHead);
  fs.rmSync(wrong.root, { recursive: true, force: true });

  const mismatch = linkedRepo('hufu head ');
  assert.deepEqual(await dirtyAd.mergeLocal!('local', mismatch.wt, 'feat/merge', 'main', sha('e')), { merged: false, error: 'worktree head mismatch' });
  assert.equal(git(mismatch.main, ['rev-parse', 'HEAD']), mismatch.mainHead);
  assert.equal((await dirtyAd.mergeLocal!('local', mismatch.main, 'main', 'main', mismatch.mainHead)).error, 'refuses main worktree');
  fs.rmSync(mismatch.root, { recursive: true, force: true });

  const seen: Array<{ op: string; payload: Record<string, unknown>; ssh?: string; sock?: string }> = [];
  const remoteExec: RunnerExec = async (_bin, args, opts) => {
    const op = args[0] ?? '';
    const reqPath = args[args.indexOf('--request') + 1]!;
    seen.push({ op, payload: JSON.parse(fs.readFileSync(reqPath, 'utf8')), ssh: opts.env?.GIT_SSH_COMMAND, sock: opts.env?.SSH_AUTH_SOCK });
    if (seen.length === 1) return { code: 0, stdout: JSON.stringify({ merged: true }), stderr: '' };
    return { code: 2, stdout: JSON.stringify({ merged: true, error: 'rejected' }), stderr: 'nope' };
  };
  const remote = createAdapter(cfg(), { exec: remoteExec, baseEnv: { SSH_AUTH_SOCK: '/tmp/agent.sock', GITLAB_TOKEN: 'sec' } });
  assert.deepEqual(await remote.mergeLocal!('remote-box', '/srv/wt', 'feat/merge', 'main', SRC), { merged: true });
  assert.equal(seen[0]?.op, 'merge-local');
  assert.deepEqual(seen[0]?.payload, { host: 'remote-box', worktree: '/srv/wt', branch: 'feat/merge', target_branch: 'main', expected_sha: SRC });
  assert.equal(seen[0]?.ssh, undefined);
  assert.equal(seen[0]?.sock, '/tmp/agent.sock');
  assert.deepEqual(await remote.mergeLocal!('remote-box', '/srv/wt', 'feat/merge', 'main', SRC), { merged: false, error: 'rejected' });
});

test('isAncestor checks local history and a non-local runner flag', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu ancestor '));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 't@example.com']);
  git(root, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(root, 'a.txt'), '1\n');
  git(root, ['add', 'a.txt']);
  git(root, ['commit', '-m', 'one']);
  const first = git(root, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(root, 'a.txt'), '2\n');
  git(root, ['add', 'a.txt']);
  git(root, ['commit', '-m', 'two']);
  const second = git(root, ['rev-parse', 'HEAD']);
  const calls: string[][] = [];
  const exec: RunnerExec = async (bin, args, opts) => {
    calls.push(args);
    assert.equal(bin, 'git');
    assert.equal(opts.env?.GITLAB_TOKEN, undefined);
    assert.equal(opts.env?.GIT_SSH_COMMAND, 'false');
    return defaultExec(bin, args, opts);
  };
  const ad = createAdapter(cfg(), { exec, baseEnv: { GITLAB_TOKEN: 'strip-me' } });
  assert.equal(await ad.isAncestor!('local', root, first, 'HEAD'), true);
  assert.equal(await ad.isAncestor!('local', root, first, second), true);
  assert.equal(await ad.isAncestor!('local', root, second, first), false);
  assert.ok(calls.some((args) => args.includes('--is-ancestor') && args.includes(first) && args.includes('HEAD')));
  fs.rmSync(root, { recursive: true, force: true });

  const seen: Array<{ op: string; payload: Record<string, unknown>; ssh?: string; sock?: string }> = [];
  let body: Record<string, unknown> = { is_ancestor: true };
  let code = 0;
  const remote = createAdapter(cfg(), {
    exec: async (_bin, args, opts) => {
      const op = args[0] ?? '';
      const reqPath = args[args.indexOf('--request') + 1]!;
      seen.push({ op, payload: JSON.parse(fs.readFileSync(reqPath, 'utf8')), ssh: opts.env?.GIT_SSH_COMMAND, sock: opts.env?.SSH_AUTH_SOCK });
      return { code, stdout: JSON.stringify(body), stderr: '' };
    },
    baseEnv: { SSH_AUTH_SOCK: '/tmp/agent.sock', GITLAB_TOKEN: 'sec' },
  });
  assert.equal(await remote.isAncestor!('remote-box', '/srv/wt', SRC, 'refs/heads/main'), true);
  assert.equal(seen[0]?.op, 'is-ancestor');
  assert.deepEqual(seen[0]?.payload, { host: 'remote-box', worktree: '/srv/wt', sha: SRC, target_ref: 'refs/heads/main' });
  assert.equal(seen[0]?.ssh, undefined);
  assert.equal(seen[0]?.sock, '/tmp/agent.sock');
  body = { is_ancestor: false };
  assert.equal(await remote.isAncestor!('remote-box', '/srv/wt', SRC, 'refs/heads/main'), false);
  body = { is_ancestor: true };
  code = 1;
  assert.equal(await remote.isAncestor!('remote-box', '/srv/wt', SRC, 'refs/heads/main'), false);
});

test('local env_passthrough survives the runner env and blocked keys stay stripped', async () => {
  const seen: NodeJS.ProcessEnv[] = [];
  const exec: RunnerExec = async (_bin, _args, opts) => {
    seen.push({ ...(opts.env ?? {}) });
    return { code: 0, stdout: '', stderr: '' };
  };
  const prevTok = process.env.MY_PASSTHROUGH_TOKEN;
  const prevSock = process.env.SSH_AUTH_SOCK;
  const prevNest = process.env.HUFU_RUNNER_SECRET;
  process.env.MY_PASSTHROUGH_TOKEN = 'kept-token';
  process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
  process.env.HUFU_RUNNER_SECRET = 'nope';
  try {
    const ad = createAdapter(cfg({
      runner: {
        command: 'builtin', args: [], target_host: 'local', coding_executors: ['coder-a'], review_executors: [],
        executors: { 'coder-a': { command: 'coder', prompt_mode: 'stdin', env_passthrough: ['MY_PASSTHROUGH_TOKEN', 'SSH_AUTH_SOCK', 'HUFU_RUNNER_SECRET'] } },
      },
    }), { exec });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-pass-'));
    const prompt = path.join(root, 'p.md');
    const receipt = path.join(root, 'receipt.json');
    fs.writeFileSync(prompt, 'go');
    await ad.start({
      schema_version: 1, ticket_id: 't', dispatch_id: 'd-pass', revision: 1, host: 'local', worktree: root, branch: 'feat',
      prompt_path: prompt, receipt_path: receipt, executor: 'coder-a', role: 'impl',
    });
    const env = seen[0]!;
    assert.equal(env.MY_PASSTHROUGH_TOKEN, 'kept-token');
    assert.equal(env.SSH_AUTH_SOCK, undefined);
    assert.equal(env.HUFU_RUNNER_SECRET, undefined);
    assert.equal(typeof env.HUFU_RUNNER_EXECUTORS_JSON, 'string');
  } finally {
    if (prevTok === undefined) delete process.env.MY_PASSTHROUGH_TOKEN; else process.env.MY_PASSTHROUGH_TOKEN = prevTok;
    if (prevSock === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = prevSock;
    if (prevNest === undefined) delete process.env.HUFU_RUNNER_SECRET; else process.env.HUFU_RUNNER_SECRET = prevNest;
  }
});

test('invalid tracker projects never reach the host API', async () => {
  const calls: string[][] = [];
  const exec: RunnerExec = async (_bin, args) => { calls.push(args); return { code: 0, stdout: '[]', stderr: '' }; };
  const gh = createAdapter(cfg({ tracker: { kind: 'github', cli: 'gh', project: 'org/repo', target_branch: 'main' } }), { exec });
  assert.equal(await gh.findMrByBranch!('not a repo', 'feat', 'main'), null);
  assert.equal(await gh.findMrByBranch!('../org/repo', 'feat', 'main'), null);
  const snap = await gh.probeTracker('org/../repo', 3);
  assert.equal(snap.state, 'unknown');
  assert.equal(calls.length, 0);
  assert.deepEqual(await gh.mergeMr!('-bad/repo', 1, sha('a')), { merged: false, error: 'invalid tracker project' });
});
