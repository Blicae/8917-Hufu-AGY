import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { LocalRunnerAdapter, defaultExec, type RunResult, type RunnerExec } from '../src/adapter.ts';
import type { TrackerProbe } from '../src/adapter-tracker.ts';
import { openCtx, setCampaign } from '../src/mcp-snapshot.ts';
import * as mrAutopublish from '../src/mr-autopublish.ts';
import { defaultSshExec, finalizeRawResult, runSshOp, type SshExecFn } from '../src/ssh-runner.ts';

/** 把 ssh 命令行里的 Node 引导器交给本机 node 执行、stdin 原样转发。 */
const localNodeExec: SshExecFn = async (_bin, args, opts) => {
  const boot = (args.at(-1) ?? '').match(/^node --input-type=module -e "([\s\S]+)"$/)?.[1];
  assert.ok(boot, `unexpected Node bootstrap: ${args.at(-1)}`);
  return defaultSshExec(process.execPath, ['--input-type=module', '-e', boot], opts);
};
import type { DispatchRequest, HufuConfig, TicketRecord } from '../src/types.ts';

const sha = 'a'.repeat(40);
const reviewText = 'Reviewed the diff.\n\nVERDICT: PASS';
const signature = 'QUJD'.repeat(3000);
const reviewStart = { type: 'text', data: 'Reviewed the diff.\n\n' };
const reviewEnd = { type: 'text', data: 'VERDICT: PASS' };
const usageFrame = { type: 'usage', signature, usage: { input_tokens: 100, output_tokens: 10 } };
const endFrame = { type: 'end', stopReason: 'end_turn', usage: { input_tokens: 200, output_tokens: 20 } };
const jsonl = (frames: object[]) => frames.map((frame) => JSON.stringify(frame)).join('\n');
const stream = jsonl([reviewStart, reviewEnd, usageFrame, endFrame]);

function tmp(t: TestContext): string {
  // macOS 的 os.tmpdir() 是 /var/... 软链、Windows CI 为 8.3 短路径，取 realpathSync.native 保证两边路径一致。
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-runner-gc-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Grok stream keeps the assistant review and usage instead of signature frames', (t) => {
  const runDir = tmp(t), summaryPath = path.join(runDir, 'review-summary.md');
  fs.writeFileSync(summaryPath, stream);
  const obs = finalizeRawResult({ executor: 'grok', family: 'grok', dispatch_id: 'd1', role: 'review', exit_code: 0, head_sha: sha, stdout: stream, combined: stream, run_dir: runDir });
  assert.equal(obs.summary, reviewText);
  assert.equal(obs.review?.verdict, 'pass');
  assert.equal(obs.usage?.input_tokens, 200);
  assert.equal(fs.readFileSync(summaryPath, 'utf8'), reviewText);
});

test('a new quoted assignment is redacted even after an unclosed quote in assistant text', () => {
  const data = ['API_KEY="first-fixture', 'PASSWORD="second-fixture"', 'VERDICT: PASS'].join('\n');
  const obs = finalizeRawResult({ executor: 'grok', role: 'review', exit_code: 0, head_sha: sha, stdout: jsonl([{ type: 'text', data }]) });
  assert.equal(obs.summary?.includes('first-fixture'), false);
  assert.equal(obs.summary?.includes('second-fixture'), false);
  assert.equal(obs.review?.verdict, 'pass');
});

test('a wrapped quoted value is redacted from the review artifact and observation', (t) => {
  const runDir = tmp(t);
  const data = ['API_KEY="first-fragment', 'second-fragment=="', 'Reviewed both changes.', 'VERDICT: PASS'].join('\n');
  const stdout = jsonl([{ type: 'text', data }, usageFrame, endFrame]);
  const obs = finalizeRawResult({ executor: 'grok', role: 'review', exit_code: 0, head_sha: sha, stdout, run_dir: runDir });
  const expected = 'API_KEY="[REDACTED_SECRET]"\nReviewed both changes.\nVERDICT: PASS';
  assert.equal(obs.summary, expected);
  assert.equal(fs.readFileSync(path.join(runDir, 'review-summary.md'), 'utf8'), expected);
  assert.equal(obs.review?.verdict, 'pass');
});

test('SSH status saves a recovered raw review on its execution host', async (t) => {
  const runDir = tmp(t), summaryPath = path.join(runDir, 'review-summary.md');
  fs.writeFileSync(summaryPath, 'controller fixture');
  const result = { hufu_raw_result: true, executor: 'grok', dispatch_id: 'd1', role: 'review', exit_code: 0, head_sha: sha, stdout: stream, run_dir: runDir };
  const remoteRoot = tmp(t), remoteDir = path.join(remoteRoot, 'd1');
  fs.mkdirSync(remoteDir);
  fs.writeFileSync(path.join(remoteDir, 'state.json'), JSON.stringify({ req: { dispatch_id: 'd1' } }));
  fs.writeFileSync(path.join(remoteDir, 'result.json'), JSON.stringify(result));
  const status = await runSshOp('status', { host: 'remote', dispatch_id: 'd1' }, { sshHosts: { remote: { runs_dir: remoteRoot } } }, async (_bin, _args, { stdinText }) => {
    return ok(run(process.execPath, [path.resolve('dist/remote-worker.mjs')], remoteRoot, stdinText));
  });
  assert.equal((status.out as { summary: string }).summary, reviewText);
  assert.equal(fs.readFileSync(summaryPath, 'utf8'), 'controller fixture');
  const remoteSummary = path.join(remoteDir, 'review-summary.md');
  assert.equal((status.out as { review: { summary_path: string } }).review.summary_path, remoteSummary);
  assert.equal(fs.readFileSync(remoteSummary, 'utf8'), reviewText);
});

test('SSH finalization recovers assistant text from a legacy combined log', () => {
  const obs = finalizeRawResult({ executor: 'grok', role: 'review', exit_code: 0, head_sha: sha, stdout: jsonl([usageFrame, endFrame]), combined: stream });
  assert.equal(obs.summary, reviewText);
  assert.equal(obs.review?.verdict, 'pass');
});

test('SSH finalization surfaces stderr when a failed stream has no assistant text', () => {
  const stdout = jsonl([usageFrame]), stderr = 'fatal: CLI could not open the worktree';
  const obs = finalizeRawResult({ executor: 'grok', exit_code: 1, stdout, stderr, combined: `${stderr}\n${stdout}` });
  assert.equal(obs.summary, stderr);
});

test('a failed stream with no assistant text or stderr omits opaque signatures from its fallback', () => {
  const stdout = jsonl([usageFrame, endFrame]);
  const obs = finalizeRawResult({ executor: 'grok', exit_code: 1, stdout, combined: stdout });
  assert.equal(obs.usage?.input_tokens, 200);
  assert.doesNotMatch(obs.summary ?? '', /(?:QUJD){4}/);
});

test('SSH worker retains the review before a long stream of signed frames', (t) => {
  const { dir, base } = repo(t);
  const runDir = tmp(t), state = path.join(runDir, 'state.json'), replay = path.join(runDir, 'replay.jsonl');
  fs.writeFileSync(replay, jsonl([reviewStart, reviewEnd, ...Array(400).fill(usageFrame), endFrame]));
  fs.writeFileSync(state, JSON.stringify({
    req: { dispatch_id: 'd-long', worktree: dir, head_sha: base, executor: 'grok', role: 'review' },
    launch: { argv: [process.execPath, '-e', 'require("node:fs").createReadStream(process.argv[1]).pipe(process.stdout)', replay], prompt_mode: 'file' },
  }));
  run(process.execPath, [path.resolve('dist/remote-worker.mjs'), '--worker', state], dir);
  const obs = finalizeRawResult(JSON.parse(fs.readFileSync(path.join(runDir, 'result.json'), 'utf8')));
  assert.equal(obs.summary, reviewText);
  assert.equal(obs.review?.verdict, 'pass');
  assert.equal(obs.usage?.input_tokens, 200);
  assert.equal(fs.readFileSync(path.join(runDir, 'review-summary.md'), 'utf8'), reviewText);
});

test('local runner preserves the whole review when signature frames exceed the raw tail', async (t) => {
  const { dir, base } = repo(t);
  const runDir = tmp(t), cli = path.join(runDir, 'replay.mjs'), receipt = path.join(runDir, 'receipt.json');
  const prompt = path.join(runDir, 'prompt.md');
  fs.writeFileSync(prompt, 'Review the fixture.');
  const replay = jsonl([reviewStart, ...Array(400).fill(usageFrame), reviewEnd, endFrame]);
  fs.writeFileSync(cli, `process.stdin.resume(); process.stdin.on('end', () => console.log(${JSON.stringify(replay)}));`);
  const req: DispatchRequest = {
    schema_version: 1, ticket_id: 'T1', dispatch_id: 'd1', revision: 1, role: 'review', executor: 'grok', host: 'local',
    worktree: dir, branch: 'main', head_sha: base, prompt_path: prompt, receipt_path: receipt,
  };
  const adapter = makeAdapter(dir, undefined, 'gitlab', { grok: { command: cli, args: [], family: 'grok' } });
  await adapter.start(req);
  const deadline = Date.now() + 10_000;
  do {
    const obs = await adapter.status(req.dispatch_id, 'local', receipt);
    if (obs.remote === 'dead') {
      assert.equal(obs.summary, reviewText);
      assert.equal(obs.review?.verdict, 'pass');
      assert.equal(obs.usage?.input_tokens, 200);
      assert.equal(fs.readFileSync(path.join(runDir, 'review-summary.md'), 'utf8'), reviewText);
      return;
    }
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail('review did not finish');
});

test('SSH operations preserve liveness when host configuration is unavailable', async (t) => {
  const receipt = path.join(tmp(t), 'receipt.json');
  const noSsh = async () => assert.fail('invalid host must not invoke SSH');
  const env = { sshHosts: { invalid: { ssh_host: '-bad-target' }, control: { ssh_host: 'bad\u0007target' } } };
  for (const host of ['unregistered', 'invalid', 'control', '', 'local']) {
    const req = { host, dispatch_id: 'd1', receipt_path: receipt };
    for (const op of ['status', 'cancel']) {
      const res = await runSshOp(op, req, env, noSsh);
      assert.equal(res.code, 0);
      assert.deepEqual(res.out, { schema_version: 1, dispatch_id: 'd1', remote: 'unknown', summary: (res.out as { summary: string }).summary });
      assert.ok((res.out as { summary: string }).summary);
    }
    const res = await runSshOp('start', req, env, noSsh);
    assert.equal((res.out as { remote: string }).remote, 'dead');
    assert.equal((res.out as { error_code: string }).error_code, host && host !== 'local' ? 'SPAWN_FAIL' : 'UNSUPPORTED');
  }
  assert.equal(fs.existsSync(receipt), false);
});

test('a reachable SSH host with no record of the dispatch cannot declare it dead', async (t) => {
  const root = tmp(t), receipt = path.join(root, 'receipt.json');
  const req = { host: 'remote', dispatch_id: 'unseen', receipt_path: receipt };
  const env = { sshHosts: { remote: { runs_dir: root } } };
  const exec = async (_bin: string, _args: string[], { stdinText }: { stdinText?: string }) => {
    return ok(run(process.execPath, [path.resolve('dist/remote-worker.mjs')], root, stdinText));
  };
  for (const op of ['status', 'cancel']) {
    const res = await runSshOp(op, req, env, exec);
    assert.equal(res.code, 0);
    assert.equal((res.out as { remote: string }).remote, 'unknown');
  }
  assert.equal(JSON.parse(fs.readFileSync(receipt, 'utf8')).remote, 'unknown');
  assert.equal(fs.existsSync(path.join(root, 'unseen', 'receipt.json')), false);
});

test('local status and cancel leave a remote dispatch untouched', async (t) => {
  const dir = tmp(t), receipt = path.join(dir, 'receipt.json');
  const req = { host: 'local', dispatch_id: 'd1', receipt_path: receipt };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ req: { ...req, host: 'remote' } }));
  const adapter = makeAdapter(dir);
  assert.equal((await adapter.status('d1', 'local', receipt)).remote, 'unknown');
  assert.equal((await adapter.cancel('d1', 'local', receipt)).remote, 'unknown');
  assert.equal(fs.existsSync(receipt), false);
  assert.equal(fs.existsSync(path.join(dir, 'cancel.flag')), false);
});

test('adapter reports an unregistered start as a launch failure without writing a receipt', async (t) => {
  const dir = tmp(t), receipt = path.join(dir, 'receipt.json');
  const req: DispatchRequest = {
    schema_version: 1, ticket_id: 'T1', dispatch_id: 'd1', revision: 1, role: 'impl', executor: 'grok', host: 'unregistered',
    worktree: dir, branch: 'main', prompt_path: path.join(dir, 'prompt.md'), receipt_path: receipt,
  };
  const obs = await makeAdapter(dir).start(req);
  assert.equal(obs.remote, 'dead');
  assert.equal(obs.error_code, 'SPAWN_FAIL');
  assert.match(obs.summary ?? '', /unregistered ssh host/);
  assert.equal(fs.existsSync(receipt), false);
});

function makeAdapter(dir: string, exec?: RunnerExec, kind: 'github' | 'gitlab' = 'gitlab', executors?: HufuConfig['runner']['executors']) {
  const cfg: HufuConfig = {
    schema_version: 1,
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    tracker: { kind, cli: 'auto', project: 'group/project', target_branch: 'main' },
    runner: { command: 'builtin', args: [], target_host: 'local', coding_executors: [], review_executors: [], ssh_hosts: { remote: {} }, executors },
    gc: { auto_delete: false, allowed_ignored_dirs: ['dist', '.coverage', '.eslintcache'] },
  };
  return new LocalRunnerAdapter(cfg, { repoDir: dir, exec, baseEnv: { HUFU_WORKER: '1', HUFU_DISABLE_HOOKS: '1' } });
}

function run(bin: string, args: string[], cwd: string, input?: string): string {
  const res = spawnSync(bin, args, { cwd, input, encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(res.status, 0, `${bin} ${args.join(' ')}\n${res.error ?? res.stderr}`);
  return res.stdout.trim();
}

function repo(t: TestContext) {
  const dir = tmp(t);
  const git = (...args: string[]) => run('git', args, dir);
  const commit = (message: string) => {
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.coverage\n.eslintcache\ndist\n*.tsbuildinfo\n*.keep\n');
  return { dir, git, commit, base: commit('base') };
}

test('GC accepts cache files and directories while preserving same-named regular files on both runners', async (t) => {
  const { dir } = repo(t);
  for (const file of ['.coverage', '.eslintcache', 'dist', 'tsconfig.tsbuildinfo', 'unknown.keep']) fs.writeFileSync(path.join(dir, file), 'fixture');
  fs.mkdirSync(path.join(dir, 'nested', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'nested', 'dist', 'bundle.js'), 'fixture');
  fs.mkdirSync(path.join(dir, 'ordinary'));
  fs.writeFileSync(path.join(dir, 'ordinary', 'dist'), 'fixture');
  const local = await makeAdapter(dir).inspectWorktree('local', dir);
  const remote = await makeAdapter(dir, remoteSsh).inspectWorktree('remote', dir);
  for (const view of [local, remote]) {
    assert.equal(view.clean, true);
    assert.deepEqual(view.extra_ignored.sort(), ['dist', 'ordinary/dist', 'unknown.keep']);
  }
  const noAllowlist = await makeAdapter(dir).inspectWorktree('local', dir, []);
  assert.deepEqual(noAllowlist.extra_ignored.sort(), ['.coverage', '.eslintcache', 'dist', 'nested/dist', 'ordinary/dist', 'tsconfig.tsbuildinfo', 'unknown.keep']);
});

/** 把 ssh-runner op 交给本机 Node 跑 dist/remote-worker.mjs，模拟一台远端执行机；`host` 为该主机的 ssh_hosts 配置。 */
function remoteSshWith(host: Record<string, unknown> = {}): RunnerExec {
  return async (bin, args, opts) => {
    if (!args[0]?.endsWith('ssh-runner.ts') && !args[0]?.endsWith('ssh-runner.mjs')) return defaultExec(bin, args, opts);
    const req = JSON.parse(fs.readFileSync(args.at(-1)!, 'utf8'));
    const out = await runSshOp(args[1]!, req, { sshHosts: { remote: host } }, localNodeExec);
    return { code: out.code, stdout: JSON.stringify(out.out), stderr: '' };
  };
}
const remoteSsh: RunnerExec = remoteSshWith();

test('same-wave overlap uses exact paths and returns unknown for a failed diff', async (t) => {
  const { dir, base, git, commit } = repo(t);
  fs.writeFileSync(path.join(dir, 'shared file.txt'), 'first');
  const a = commit('first');
  fs.writeFileSync(path.join(dir, 'shared file.txt'), 'second');
  const b = commit('second');
  git('switch', '-c', 'other', base);
  fs.writeFileSync(path.join(dir, 'other.txt'), 'separate');
  const c = commit('separate');
  const adapter = makeAdapter(dir, remoteSsh);
  for (const host of ['local', 'remote']) {
    assert.equal(await adapter.changedFilesOverlap(host, dir, base.toUpperCase(), a, b), true);
    assert.equal(await adapter.changedFilesOverlap(host, dir, base, a, c), false);
    assert.equal(await adapter.changedFilesOverlap(host, dir, base, a, sha), null);
    assert.equal(await adapter.changedFilesOverlap(host, dir, base, a, 'HEAD'), null);
  }
});

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
const failed = (stderr: string): RunResult => ({ code: 1, stdout: '', stderr });

test('self-hosted GitLab tracker commands preserve web ports but never route APIs to SSH ports', async (t) => {
  const { dir, git } = repo(t), tip = 'd'.repeat(40);
  git('remote', 'add', 'origin', 'https://gitlab.example.com:12345/grp/proj.git');
  const calls: Array<{ args: string[]; cwd?: string }> = [];
  const exec: RunnerExec = async (_bin, args, opts) => {
    calls.push({ args, cwd: opts.cwd });
    if (args[0] === 'mr') return ok(JSON.stringify({ iid: 4, state: 'opened', sha, target_branch: 'main' }));
    return ok(JSON.stringify({ commit: { id: tip } }));
  };
  const snap = await makeAdapter(dir, exec).probeTracker('grp/proj', 4);
  assert.equal(snap.target_tip, tip);
  assert.deepEqual(calls[0], { args: ['mr', 'view', '4', '-R', 'gitlab.example.com:12345/grp/proj', '-F', 'json'], cwd: dir });
  assert.deepEqual(calls[1], { args: ['api', 'projects/grp%2Fproj/repository/branches/main', '--hostname', 'gitlab.example.com:12345'], cwd: dir });

  git('remote', 'set-url', 'origin', 'ssh://git@gitlab.example.com:2222/grp/proj.git');
  calls.length = 0;
  const sshSnap = await makeAdapter(dir, exec).probeTracker('grp/proj', 4);
  assert.equal(sshSnap.target_tip, tip);
  assert.deepEqual(calls[0], { args: ['mr', 'view', '4', '-R', 'gitlab.example.com/grp/proj', '-F', 'json'], cwd: dir });
  assert.deepEqual(calls[1], { args: ['api', 'projects/grp%2Fproj/repository/branches/main', '--hostname', 'gitlab.example.com'], cwd: dir });
});

test('controlled publish runs the actual pre-push hook, creates and then reuses a merge request', async (t) => {
  const { dir, git, base } = repo(t);
  const origin = path.join(tmp(t), 'origin.git');
  git('init', '--bare', origin);
  git('remote', 'add', 'origin', origin);
  git('switch', '-c', 'feature');
  const hook = path.join(dir, '.git', 'hooks', 'pre-push');
  fs.writeFileSync(hook, '#!/bin/sh\n[ -z "$HUFU_WORKER$HUFU_DISABLE_HOOKS" ] || exit 2\ntouch .git/hook-ran\n', { mode: 0o755 });
  const url = 'https://gitlab.example.test/group/project/-/merge_requests/42';
  let created = false, posts = 0;
  const adapter = makeAdapter(dir, async (bin, args, opts) => {
    if (bin !== 'glab') return remoteSsh(bin, args, opts);
    if (args[0] === 'mr') return ok(JSON.stringify(created ? [{ iid: 42, web_url: url, sha: base, target_branch: 'main' }] : []));
    assert.deepEqual(args, ['api', '-X', 'POST', 'projects/group%2Fproject/merge_requests', '-f', 'source_branch=feature', '-f', 'target_branch=main', '-f', 'title=Review', '-f', 'description=Verbatim body']);
    assert.equal(run('git', ['-C', origin, 'rev-parse', 'refs/heads/feature'], dir), base);
    ++posts;
    created = true;
    return ok(JSON.stringify({ iid: 42, web_url: url }));
  });
  for (const host of ['local', 'remote']) {
    fs.rmSync(path.join(dir, '.git', 'hook-ran'), { force: true });
    assert.deepEqual(await adapter.publishMr(host, dir, 'group/project', 'feature', 'main', base, 'Review', 'Verbatim body'), { ok: true, iid: 42, url });
    assert.equal(fs.existsSync(path.join(dir, '.git', 'hook-ran')), true, host);
  }
  assert.equal(posts, 1);
});

test('a silent pre-push hook refusal stops publication on both execution hosts', async (t) => {
  const { dir, git, base } = repo(t);
  const origin = path.join(tmp(t), 'origin.git');
  git('init', '--bare', origin);
  git('remote', 'add', 'origin', origin);
  git('switch', '-c', 'feature');
  fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const adapter = makeAdapter(dir, async (bin, args, opts) => {
    assert.notEqual(bin, 'glab', 'the tracker must not be called after a refused push');
    return remoteSsh(bin, args, opts);
  });
  for (const host of ['local', 'remote']) {
    const result = await adapter.publishMr(host, dir, 'group/project', 'feature', 'main', base, 'Review', 'Body');
    assert.equal(result.code, 'hook_failed', host);
    assert.match(result.error ?? '', /pre-push/);
  }
  assert.equal(run('git', ['-C', origin, 'for-each-ref', '--format=%(refname)'], dir), '');
});

test('remote publish preserves the SSH failure diagnostic and skips the tracker', async (t) => {
  const { dir, git, base } = repo(t);
  git('switch', '-c', 'feature');
  const diagnostic = 'Permission denied (publickey).';
  const adapter = makeAdapter(dir, async (bin, args, opts) => {
    assert.notEqual(bin, 'glab');
    if (!args.includes('publish-branch')) return remoteSsh(bin, args, opts);
    const req = JSON.parse(fs.readFileSync(args.at(-1)!, 'utf8'));
    const response = await runSshOp('publish-branch', req, { sshHosts: { remote: {} } }, async () => failed(diagnostic));
    return { code: response.code, stdout: JSON.stringify(response.out), stderr: '' };
  });
  const result = await adapter.publishMr('remote', dir, 'group/project', 'feature', 'main', base, 'Review', 'Body');
  assert.equal(result.code, 'push_auth');
  assert.equal(result.error, `push: ${diagnostic}`);
  assert.match(result.guidance ?? '', /doctor.*hufu-setup.*hufu_bind_mr/);
});

test('controlled publish reports hook, push and tracker auth errors and recovers duplicate PR creation', async (t) => {
  const { dir, git, base, commit } = repo(t);
  git('switch', '-c', 'feature');
  git('branch', 'unreviewed');
  fs.writeFileSync(path.join(dir, 'change.txt'), 'reviewed');
  const head = commit('reviewed');
  let push = failed('error: pre-push hook declined'), create = failed('gh: HTTP 401: Bad credentials'), existing = false;
  let existingHead: string | undefined;
  const url = 'https://github.example.test/group/project/pull/7';
  const adapter = makeAdapter(dir, async (bin, args, opts) => {
    if (bin === 'git' && args[2] === 'push') {
      assert.deepEqual(args, ['-C', dir, 'push', '-u', 'origin', 'refs/heads/feature:refs/heads/feature']);
      assert.equal(opts.env?.HUFU_WORKER, undefined);
      assert.equal(opts.env?.HUFU_DISABLE_HOOKS, undefined);
      return push;
    }
    if (bin === 'gh' && args[0] === 'pr') return ok(JSON.stringify(existing ? [{ number: 7, url, headRefOid: existingHead }] : []));
    if (bin === 'gh') {
      assert.deepEqual(args, ['api', '-X', 'POST', 'repos/group/project/pulls', '-f', 'title=Review', '-f', 'head=feature', '-f', 'base=main', '-f', 'body=Body']);
      if (/already exists/.test(create.stderr)) existing = true;
      return create;
    }
    return defaultExec(bin, args, opts);
  }, 'github');
  const publish = (guard?: () => boolean) => adapter.publishMr('local', dir, 'group/project', 'feature', 'main', head, 'Review', 'Body', guard);
  assert.equal((await publish(() => false)).error, 'push: authorization revoked');
  assert.equal((await adapter.publishMr('local', dir, 'group/project', 'unreviewed', 'main', head, 'Review', 'Body')).code, 'head_mismatch');
  assert.equal((await adapter.publishMr('local', dir, 'group/project', 'feature', 'main', base, 'Review', 'Body')).code, 'head_mismatch');
  assert.equal((await publish()).code, 'hook_failed');
  push = failed('fatal: could not read Username: terminal prompts disabled');
  const auth = await publish();
  assert.equal(auth.code, 'push_auth');
  assert.match(auth.guidance ?? '', /doctor.*hufu-setup.*hufu_bind_mr/);
  push = ok();
  const tracker = await publish();
  assert.equal(tracker.code, 'tracker_auth');
  assert.match(tracker.guidance ?? '', /gh auth login/);
  create = ok(JSON.stringify({ number: 7, html_url: url }));
  assert.deepEqual(await publish(), { ok: true, iid: 7, url });
  create = failed('gh: A pull request already exists for group:feature (HTTP 422)');
  assert.deepEqual(await publish(), { ok: true, iid: 7, url });
  existingHead = base;
  assert.equal((await publish()).code, 'head_mismatch');
  existing = false;
  create = ok(JSON.stringify({ number: 7, html_url: url, head: { sha: base } }));
  assert.equal((await publish()).code, 'head_mismatch');
});

test('linking shared deps adds /<name> to info/exclude when .gitignore only has the directory rule, idempotently on both runners', async (t) => {
  const { dir, git, commit } = repo(t);
  // 仅目录规则：POSIX 上 node_modules 软链不是目录，`node_modules/` 不匹配，建链后工作树变脏（脏树死锁）。
  const ignore = '.coverage\n.eslintcache\ndist\n*.tsbuildinfo\n*.keep\nnode_modules/\n.venv/\n';
  fs.writeFileSync(path.join(dir, '.gitignore'), ignore);
  const base = commit('ignore deps as directories');
  for (const name of ['node_modules', '.venv']) fs.mkdirSync(path.join(dir, name, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'export default 1;\n');
  const exclude = path.join(dir, '.git', 'info', 'exclude');
  fs.writeFileSync(exclude, 'local-only.txt'); // 既有内容无结尾换行
  const root = path.join(dir, '.git', 'hufu', 'worktrees');
  const unlink = (wt: string, name: string) => { try { fs.unlinkSync(path.join(wt, name)); } catch { fs.rmdirSync(path.join(wt, name)); } };
  const expected = 'local-only.txt\n/.venv\n/node_modules\n';

  const local = makeAdapter(dir);
  const wt = path.join(root, 'T-LINK');
  assert.equal((await local.ensureWorktree!('local', wt, 'hufu/T-LINK', base)).ok, true);
  assert.equal(fs.readFileSync(path.join(wt, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'export default 1;\n');
  // 既有条目保留并补上换行；根级条目各追加一次；受跟踪的 .gitignore 绝不改动。
  assert.equal(fs.readFileSync(exclude, 'utf8'), expected);
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), ignore);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal((await local.inspectWorktree('local', wt)).clean, true);
  assert.equal((await local.ensureWorktree!('local', wt, 'hufu/T-LINK', base)).ok, true);
  assert.equal(fs.readFileSync(exclude, 'utf8'), expected, 'repeat ensure keeps a single entry');
  unlink(wt, 'node_modules');
  unlink(wt, '.venv');
  await local.ensureWorktree!('local', wt, 'hufu/T-LINK', base);
  assert.equal(fs.readFileSync(exclude, 'utf8'), expected, 'relinking after a dropped link dedupes against existing entries');
  assert.equal((await local.inspectWorktree('local', wt)).clean, true);
  assert.equal(fs.readFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'export default 1;\n', 'the shared dependency tree is never touched');

  // 远端执行机（dist/remote-worker.mjs）同构：同一条 info/exclude 幂等去重，建链后工作树干净。
  const remote = makeAdapter(dir, remoteSshWith({ repo_dir: dir, worktrees_root: root }));
  const wt2 = path.join(root, 'T-LINK-R');
  assert.equal((await remote.ensureWorktree!('remote', wt2, 'hufu/T-LINK-R', base)).ok, true);
  assert.equal(fs.readFileSync(exclude, 'utf8'), expected);
  assert.equal((await remote.inspectWorktree('remote', wt2)).clean, true);
  if (process.platform !== 'win32') assert.equal(fs.existsSync(path.join(wt2, 'node_modules', 'pkg', 'index.js')), true);
});
function mrTicket(id: string, extra: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id, state: 'ready_to_merge', title: 'Ship change', revision: 1, host: 'local', worktree: 'fixture-worktree', branch: `hufu/${id}`,
    target_branch: 'main', base_sha: 'b'.repeat(40), head_sha: sha, reviewed_sha: sha, author_family: 'coder', mr_iid: null, mr_url: null,
    start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: '2026-01-01T00:00:00Z', ...extra,
  };
}

function mrContext(t: TestContext) {
  const { dir, git } = repo(t);
  git('remote', 'add', 'origin', 'https://github.com/example/Hufu.git');
  const values: Record<string, string | undefined> = { HUFU_USER_CONFIG: path.join(dir, 'user.json'), HUFU_CONFIG: '', HUFU_PROFILE: '', HUFU_DB_PATH: '', HUFU_TRACKER_PROJECT: undefined, HUFU_TARGET_BRANCH: undefined };
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  fs.writeFileSync(values.HUFU_USER_CONFIG!, JSON.stringify({ workflow: { auto_publish_mr: true } }));
  const c = openCtx(dir, 'test');
  setCampaign(c, { plan: { goal: 'Ship', workflow: { auto_publish_mr: true } } }, { mutated: false });
  return c;
}

function auditingHooks(c: ReturnType<typeof openCtx>) {
  return {
    bindMr: mrAutopublish.bindMr, expired: () => false,
    skipAuditDedup: (_c: unknown, id: string, revision: number, event: string, reason: string) => {
      const seen = c.store.why(id).some((e) => e.event_type === event && e.summary === reason && (JSON.parse(e.payload_json) as { rev?: number }).rev === revision);
      if (!seen) c.store.audit(id, event, reason, null, { rev: revision });
      return true;
    },
  };
}

test('first MR publication uses a TTL claim and releases it after a transient failure', async (t) => {
  const c = mrContext(t);
  try {
    const good = mrTicket('T-good'), denied = mrTicket('T-denied'), url = 'https://github.com/example/Hufu/pull/42';
    const publishCalls: string[] = [], events: unknown[] = [];
    c.adapter.findMrByBranch = async () => null;
    c.adapter.publishMr = async (_host, _worktree, _project, branch, _target, _expected, _title, _body, guard) => {
      assert.equal(guard?.(), true);
      assert.equal(c.store.db.isTransaction, false);
      publishCalls.push(branch);
      return branch === denied.branch
        ? { ok: false, code: 'push_auth', exit_code: 128, error: 'push: terminal prompts disabled', guidance: 'git push, then hufu_bind_mr' }
        : { ok: true, iid: 42, url };
    };
    c.adapter.probeTracker = async () => ({ schema_version: 1, project: 'example/Hufu', kind: 'github', iid: 42, url, state: 'opened', source_sha: sha, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null, source_branch: good.branch, target_branch: 'main' });
    const hooks = {
      ...auditingHooks(c),
      skipAuditDedup: (_c: unknown, _id: string, _rev: number, event: string, reason: string, payload?: Record<string, unknown>) => {
        events.push({ event, reason, payload });
        return true;
      },
    };
    c.store.putTicket(good);
    c.store.putTicket(denied);
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.equal(c.store.getTicket(good.id)?.mr_iid, 42);
    const successKey = `auto_publish_mr_attempt:${JSON.stringify([good.id, good.revision, sha])}`;
    const failedKey = `auto_publish_mr_attempt:${JSON.stringify([denied.id, denied.revision, sha])}`;
    assert.equal(typeof (c.store.getMetaJson(successKey) as { at?: unknown })?.at, 'number');
    assert.equal(c.store.getMetaJson(failedKey), null);
    c.mrLookupAt?.clear();
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.equal(publishCalls.length, 3);
    assert.deepEqual([...publishCalls.slice(0, 2)].sort(), [denied.branch, good.branch].sort());
    assert.equal(publishCalls[2], denied.branch);
    assert.equal(c.store.getMetaJson(failedKey), null);
    const skipped = {
      event: 'auto_publish_skip',
      reason: 'push_auth exit_code=128: push: terminal prompts disabled · git push, then hufu_bind_mr',
      payload: { code: 'push_auth', exit_code: 128, error: 'push: terminal prompts disabled', parked: true },
    };
    assert.deepEqual(events, [skipped, skipped]);
  } finally { c.store.db.close(); }
});

test('catch-up rechecks tracker refresh with backoff and leaves no permanent skip marker', async (t) => {
  const c = mrContext(t);
  try {
    const behind = 'c'.repeat(40), row = mrTicket('T-lag', { mr_iid: 7, mr_url: 'https://github.com/example/Hufu/pull/7' });
    let probes = 0, pushes = 0;
    c.adapter.probeTracker = async (_project, iid): Promise<TrackerProbe> => {
      probes++;
      return { schema_version: 1, project: 'example/Hufu', kind: 'github', iid, url: row.mr_url!, forked: false, state: 'opened', source_sha: behind, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null, source_branch: row.branch, target_branch: 'main' };
    };
    Object.assign(c.adapter, { pushMrBranch: async () => { pushes++; return { ok: true, sync: 'fast_forward' }; } });
    c.store.putTicket(row);
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, auditingHooks(c)), false);
    assert.equal(pushes, 1);
    assert.equal(probes, 4);
    assert.equal(c.store.why(row.id).some((e) => e.event_type === 'auto_publish_mr' || e.event_type === 'auto_publish_skip'), false);
    const key = `auto_catchup_mr_attempt:${JSON.stringify([row.id, row.revision, sha, behind])}`;
    assert.equal(c.store.getMetaJson(key), null);
  } finally { c.store.db.close(); }
});

test('branch catch-up separates aligned, fast-forward and diverged on both runners and never force-pushes', async (t) => {
  const { dir, git, base, commit } = repo(t);
  const origin = path.join(tmp(t), 'origin.git');
  git('init', '--bare', origin);
  git('remote', 'add', 'origin', origin);
  git('switch', '-c', 'feature');
  git('push', '-q', 'origin', 'feature');
  const remoteRef = (branch: string) => run('git', ['-C', origin, 'rev-parse', `refs/heads/${branch}`], dir);
  const adapter = makeAdapter(dir, remoteSsh);
  const outcome = async (...args: Parameters<typeof adapter.pushMrBranch>) => { const r = await adapter.pushMrBranch(...args); return r.ok ? `ok:${r.sync}` : r.code; };
  // 远端已是 reviewed 提交：已一致，不推。
  assert.deepEqual(await adapter.pushMrBranch('local', dir, 'feature', base), { ok: true, sync: 'aligned' });
  fs.writeFileSync(path.join(dir, 'change.txt'), 'reviewed');
  const head = commit('reviewed');
  git('branch', 'fresh', head);
  // 远端没有该分支：新建。
  assert.deepEqual(await adapter.pushMrBranch('local', dir, 'fresh', head), { ok: true, sync: 'created' });
  assert.equal(remoteRef('fresh'), head);
  // 一个与 reviewed 提交分叉的远端头。
  git('switch', '-q', '-c', 'other', base);
  fs.writeFileSync(path.join(dir, 'other.txt'), 'other');
  const other = commit('other');
  git('switch', '-q', 'feature');
  for (const host of ['local', 'remote']) {
    // 远端头落后：同源可快进补推。
    git('push', '-q', '-f', 'origin', `${base}:refs/heads/feature`);
    assert.deepEqual(await adapter.pushMrBranch(host, dir, 'feature', head), { ok: true, sync: 'fast_forward' }, host);
    assert.equal(remoteRef('feature'), head, host);
    // 远端头分叉：不推、不强推，远端原样保留。
    git('push', '-q', '-f', 'origin', `${other}:refs/heads/feature`);
    assert.equal(await outcome(host, dir, 'feature', head), 'diverged', host);
    assert.equal(remoteRef('feature'), other, host);
  }
  // 授权在推送前被撤销：不推。
  git('push', '-q', '-f', 'origin', `${base}:refs/heads/feature`);
  assert.equal(await outcome('local', dir, 'feature', head, () => false), 'auth_revoked');
  assert.equal(remoteRef('feature'), base);
  // 工作树落后于 reviewed 提交 / 不干净：不推。
  git('reset', '-q', '--hard', base);
  assert.equal(await outcome('local', dir, 'feature', head), 'head_mismatch');
  git('reset', '-q', '--hard', head);
  fs.writeFileSync(path.join(dir, 'dirty.txt'), 'dirty');
  assert.equal(await outcome('local', dir, 'feature', head), 'dirty');
  fs.rmSync(path.join(dir, 'dirty.txt'));
  // 标准 pre-push 钩子照常生效，绝不 --no-verify。
  const hook = path.join(dir, '.git', 'hooks', 'pre-push');
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal(await outcome('local', dir, 'feature', head), 'hook_failed');
  assert.equal(remoteRef('feature'), base);
  fs.rmSync(hook);
  assert.deepEqual(await adapter.pushMrBranch('local', dir, 'feature', head), { ok: true, sync: 'fast_forward' });
  assert.equal(remoteRef('feature'), head);
});
