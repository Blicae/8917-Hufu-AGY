import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { defaultExec, LocalRunnerAdapter, parseGlabMrOutput, type RunnerExec, type RunResult } from '../src/adapter.ts';
import { classifyPlanScope } from '../src/autopilot.ts';
import { loadConfig } from '../src/config.ts';
import { runGcPrune, runReconcile, syncInflight } from '../src/mcp-reconcile.ts';
import { autoMergeReadyTickets, bindMr, reconcileReadyTicketMrs } from '../src/mr-autopublish.ts';
import { openCtx, probeIdentityOf, type Ctx } from '../src/mcp-snapshot.ts';
import { defaultSshExec, runSshOp } from '../src/ssh-runner.ts';
import { DEFAULT_ALLOWED_IGNORED_DIRS, type TicketRecord, type TrackerSnapshot } from '../src/types.ts';

const project = 'fixture/repo', url = 'https://gitlab.example.test/fixture/repo/-/merge_requests/42';
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const failure = (stderr: string, code: number | null = 1, timedOut = false) => ({ code, stdout: '', stderr, timedOut });
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'core.hooksPath=', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function repo(t: TestContext, close?: () => void) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-mrfix-')));
  t.after(() => { close?.(); fs.rmSync(dir, { recursive: true, force: true }); });
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Fixture');
  git(dir, 'config', 'user.email', 'fixture@example.test');
  git(dir, 'commit', '--allow-empty', '-m', 'base');
  return dir;
}

test('glab warning lines preserve MR JSON and detailed merge status', () => {
  const doc = { iid: 42, state: 'opened', sha: A, merge_status: 'can_be_merged', detailed_merge_status: 'checking' };
  assert.equal(parseGlabMrOutput(`warning: checking configuration\n${JSON.stringify(doc)}\n`).merge_status, 'checking');
  assert.equal(parseGlabMrOutput(`warning: checking configuration\n${JSON.stringify(doc, null, 2)}\n`).merge_status, 'checking');
  assert.equal(parseGlabMrOutput(JSON.stringify({ ...doc, detailed_merge_status: null })).merge_status, 'can_be_merged');
  assert.equal(parseGlabMrOutput('warning only').iid, 0);
});

test('glab retries unrouted API then falls back to mr create, while 401 and 403 stop immediately', async (t) => {
  const dir = repo(t);
  git(dir, 'remote', 'add', 'origin', 'ssh://git@gitlab.example.test:2222/fixture/repo.git');
  const scenarios = [
    { name: 'unrouted', responses: [failure('HTTP 404 Not Found'), ok(`warning: configuration\n${JSON.stringify({ iid: 42, web_url: url })}`)], expected: { ok: true, iid: 42, url } },
    { name: 'cli', responses: [failure('HTTP 404 Not Found'), failure('HTTP 502 Bad Gateway'), ok(`Creating merge request for feature into main\n\x1b[32m${url}\x1b[0m\n`)], expected: { ok: true, iid: 42, url } },
    { name: 'plain-cli', responses: [failure('HTTP 404 Not Found'), failure('HTTP 404 Not Found'), failure('unknown repository'), ok(url)], expected: { ok: true, iid: 42, url } },
    { name: 'auth', responses: [failure('HTTP 401 Unauthorized: token=fixture-secret-value', 9)], expected: { ok: false, code: 'tracker_auth', exit_code: 9, prefix: 'api_create:' } },
    { name: 'forbidden', responses: [failure('HTTP 403 Forbidden')], expected: { ok: false, code: 'tracker_auth', exit_code: 1, prefix: 'api_create:' } },
    { name: 'timeout', responses: Array.from({ length: 4 }, () => failure('connection closed', null, true)), expected: { ok: false, code: 'failed', exit_code: null, prefix: 'timeout:' } },
    { name: 'parse', responses: [ok('unrecognized output')], expected: { ok: false, code: 'failed', exit_code: 0, prefix: 'parse_response:' } },
  ];
  for (const { name, responses, expected } of scenarios) {
    const calls: string[][] = [];
    const adapter = publishAdapter(dir, async (_bin, args, { env }) => {
      assert.equal(env?.NO_COLOR, '1');
      assert.equal(env?.FORCE_COLOR, undefined);
      assert.equal(env?.CLICOLOR_FORCE, undefined);
      if (args[1] === 'list') return ok('[]');
      calls.push(args);
      return responses[calls.length - 1] ?? failure('unexpected request');
    });
    const actual = await publish(adapter, dir);
    if (expected.ok) assert.deepEqual(actual, expected, name);
    else {
      assert.equal(actual.code, expected.code, name);
      assert.equal(actual.exit_code, expected.exit_code, name);
      assert.ok(actual.error?.startsWith(expected.prefix!), actual.error);
      assert.doesNotMatch(actual.error ?? '', /fixture-secret-value/);
    }
    assert.equal(calls.length, responses.length, name);
    assert.deepEqual(calls[0]!.slice(-2), ['--hostname', 'gitlab.example.test']);
    if (calls[1]) assert.ok(!calls[1].includes('--hostname'));
    const create = ['--source-branch', 'feature', '--target-branch', 'main', '--title', 'Review', '--description', 'Body', '--yes'];
    if (calls[2]) assert.deepEqual(calls[2], ['mr', 'create', '-R', `https://gitlab.example.test/${project}`, ...create]);
    if (calls[3]) assert.deepEqual(calls[3], ['mr', 'create', '-R', project, ...create]);
  }
});

function publishAdapter(dir: string, tracker: RunnerExec, pushResult: RunResult = ok(), kind: 'gitlab' | 'github' = 'gitlab') {
  const cfg = loadConfig(dir);
  cfg.tracker = { ...cfg.tracker, kind, cli: kind === 'github' ? 'gh' : 'glab' };
  const ad = new LocalRunnerAdapter(cfg, { repoDir: dir, baseEnv: { FORCE_COLOR: '1', CLICOLOR_FORCE: '1' }, exec: async (bin, args, opts) => bin === 'git' ? args[2] === 'push' ? pushResult : ok(A) : tracker(bin, args, opts) });
  ad.inspectWorktree = async () => ({ clean: true, head_sha: A, stash_count: 0, extra_ignored: [], status_text: '' });
  return ad;
}
const publish = (ad: LocalRunnerAdapter, dir: string) => ad.publishMr('local', dir, project, 'feature', 'main', A, 'Review', 'Body');

for (const kind of ['gitlab', 'github'] as const) test(`${kind} creates a new MR for a reused branch and preserves live head-mismatch checks`, async (t) => {
  const dir = repo(t);
  const oldUrl = `${url}1`, prior = kind === 'github' ? { number: 421, url: oldUrl, headRefOid: B } : { iid: 421, web_url: oldUrl, sha: B };
  let active = false, posts = 0;
  const ad = publishAdapter(dir, async (_bin, args) => {
    if (args[1] === 'list') return ok(active || args.includes('--merged') || args.includes('merged') ? JSON.stringify([prior], null, 2) : '[]');
    assert.equal(args[0], 'api');
    posts++;
    return ok(JSON.stringify(kind === 'github' ? { number: 42, html_url: url } : { iid: 42, web_url: url }));
  }, ok(), kind);
  assert.equal((await ad.findMrByBranch(project, 'feature', 'main'))?.state, 'merged');
  assert.deepEqual(await publish(ad, dir), { ok: true, iid: 42, url });
  active = true;
  assert.equal((await ad.findMrByBranch(project, 'feature', 'main'))?.state, 'opened');
  assert.equal((await publish(ad, dir)).code, 'head_mismatch');
  assert.equal(posts, 1);
});

test('GitHub recovers PR creation after a timeout or a 5xx response', async (t) => {
  const dir = repo(t);
  for (const error of [failure('connection closed', null, true), failure('HTTP 502 Bad Gateway')]) {
    let posts = 0;
    const ad = publishAdapter(dir, async (_bin, args) => {
      if (args[0] === 'api') { posts++; return error; }
      return ok(posts > 0 ? JSON.stringify([{ number: 42, url, headRefOid: A }]) : '[]');
    }, ok(), 'github');
    assert.deepEqual(await publish(ad, dir), { ok: true, iid: 42, url });
    assert.equal(posts, 1);
  }
});

test('GitLab reuses an MR created before an API timeout or 502 instead of falling back', async (t) => {
  const dir = repo(t);
  git(dir, 'remote', 'add', 'origin', 'ssh://git@gitlab.example.test:2222/fixture/repo.git');
  for (const failedPosts of [[failure('connection closed', null, true)], [failure('HTTP 404 Not Found'), failure('HTTP 502 Bad Gateway')]]) {
    const calls: string[] = [];
    let posts = 0;
    const adapter = publishAdapter(dir, async (_bin, args) => {
      if (args[0] === 'api') {
        calls.push('post');
        return failedPosts[posts++] ?? failure('unexpected second creation');
      }
      assert.equal(args[1], 'list', 'must look up the branch before falling back to mr create');
      calls.push('list');
      return posts === failedPosts.length ? ok(JSON.stringify([{ iid: 42, web_url: url, sha: A }])) : ok('[]');
    });
    assert.deepEqual(await publish(adapter, dir), { ok: true, iid: 42, url });
    assert.deepEqual(calls, failedPosts.length === 1
      ? ['list', 'list', 'post', 'list']
      : ['list', 'list', 'post', 'list', 'list', 'post', 'list']);
  }
});

test('409 reuses a branch MR after one backoff and push failure never reaches glab', async (t) => {
  const dir = repo(t);
  let posts = 0, lists = 0;
  const adapter = publishAdapter(dir, async (_bin, args) => {
    if (args[0] === 'api') { posts++; return failure('HTTP 409 Conflict'); }
    return ++lists < 4 ? ok('[]') : ok(JSON.stringify([{ iid: 42, web_url: url, sha: A }]));
  });
  assert.deepEqual(await publish(adapter, dir), { ok: true, iid: 42, url });
  assert.deepEqual([posts, lists], [1, 4]);
  const refused = await publish(publishAdapter(dir, async () => assert.fail('glab after failed push'), failure('remote: Permission denied', 128)), dir);
  assert.deepEqual({ code: refused.code, exit: refused.exit_code, error: refused.error }, { code: 'push_auth', exit: 128, error: 'push: remote: Permission denied' });
});

function context(t: TestContext, kind: 'local' | 'gitlab' | 'github' = 'gitlab') {
  let c: Ctx | undefined;
  const old = process.env.HUFU_USER_CONFIG;
  const dir = repo(t, () => {
    if (c) { c.stale = true; c.store.db.close(); }
    if (old === undefined) delete process.env.HUFU_USER_CONFIG;
    else process.env.HUFU_USER_CONFIG = old;
  });
  if (kind !== 'local') git(dir, 'remote', 'add', 'origin', `https://${kind === 'github' ? 'github.com' : 'gitlab.example.test'}/${project}.git`);
  const config = path.join(dir, '.git', 'fixture-config.json');
  fs.writeFileSync(config, JSON.stringify({ schema_version: 1, trusted_workspaces: [dir], tracker: { kind, ...(kind !== 'local' ? { project } : {}), target_branch: 'main' }, runner: { families: { reviewer: 'claude' } }, workflow: { review_mode: 'single', auto_publish_mr: true, auto_merge: true }, gc: { auto_delete: true } }));
  process.env.HUFU_USER_CONFIG = config;
  return c = openCtx(dir, '');
}

function ticket(c: Ctx, id: string, fields: Partial<TicketRecord> = {}) {
  return c.store.putTicket({ id, title: id, state: 'ready_to_merge', revision: 1, host: 'local', worktree: path.join(c.cwd, `.git/wt-${id}`), branch: `feat/${id}`, target_branch: 'main', base_sha: B, head_sha: A, reviewed_sha: A, author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: c.store.now(), ...fields });
}

function snapshotOf(row: TicketRecord, fields: Partial<TrackerSnapshot> = {}): TrackerSnapshot {
  return { schema_version: 1, iid: row.mr_iid ?? 42, project, url: row.mr_url ?? url, state: 'opened', source_sha: row.reviewed_sha, source_branch: row.branch, result_sha: null, target_branch: 'main', target_tip: C, ci_state: 'success', ci_head_sha: row.reviewed_sha, ...fields };
}

function reviewed(c: Ctx, row: TicketRecord, kind: 'gitlab' | 'local') {
  const d = c.engine.blank(row, 'review', 'reviewer', 'claude', 'round');
  c.store.insertDispatch({ ...d, state: 'pass', finished_at: c.store.now(), head_sha: row.reviewed_sha });
  c.store.audit(row.id, 'review_bound', 'single', d.dispatch_id, { review_mode: 'single', executors: ['reviewer'], round_handle: 'round', head_sha: row.reviewed_sha, merge_base: row.base_sha, target_tip: row.base_sha, target_branch: row.target_branch, tracker_kind: kind, project: kind === 'local' ? '' : project });
}

test('publication ignores a prior merged MR and audits only a current successful bind', async (t) => {
  const c = context(t);
  const row = ticket(c, 'reuse');
  const key = `auto_publish_mr_attempt:${JSON.stringify([row.id, row.revision, A])}`;
  const hooks = { bindMr, skipAuditDedup: () => assert.fail('a stale publish must be silent'), expired: () => false };
  c.adapter.findMrByBranch = async () => ({ iid: 12, url, source_sha: B, state: 'merged' });
  c.adapter.publishMr = async () => {
    c.store.saveTicket({ ...row, state: 'queued', reviewed_sha: null });
    return { ok: true, iid: 42, url };
  };
  assert.equal(await reconcileReadyTicketMrs(c, hooks), false);
  assert.equal(c.store.getTicket(row.id)?.state, 'queued');
  assert.equal(c.store.getMetaJson(key), null);
  assert.equal(c.store.why(row.id).some((e) => e.event_type === 'auto_publish_mr'), false);

  c.store.saveTicket(row);
  c.adapter.publishMr = async () => ({ ok: true, iid: 42, url });
  c.adapter.probeTracker = async () => {
    c.store.saveTicket({ ...row, state: 'waiting_human' });
    return snapshotOf(row);
  };
  assert.equal(await reconcileReadyTicketMrs(c, hooks), false);
  assert.equal(c.store.getTicket(row.id)?.mr_iid, null);
  assert.equal(c.store.getMetaJson(key), null);
  assert.equal(c.store.why(row.id).some((e) => e.event_type === 'auto_publish_mr'), false);

  c.store.saveTicket(row);
  c.adapter.probeTracker = async (_project, iid) => {
    assert.equal(iid, 42);
    return snapshotOf(row);
  };
  assert.equal(await reconcileReadyTicketMrs(c, hooks), true);
  assert.equal(c.store.getTicket(row.id)?.mr_iid, 42);
  assert.equal(c.store.why(row.id).filter((e) => e.event_type === 'auto_publish_mr').length, 1);
});

test('an active publish claim does not cool down lookup or park automated merge', async (t) => {
  const c = context(t);
  const row = ticket(c, 'claim');
  reviewed(c, row, 'gitlab');
  const key = `auto_publish_mr_attempt:${JSON.stringify([row.id, row.revision, A])}`;
  c.store.setMetaJson(key, { at: Date.now() });
  c.adapter.findMrByBranch = async () => null;
  let publishes = 0;
  c.adapter.publishMr = async () => { publishes++; return { ok: true, iid: 42, url }; };
  c.adapter.probeTracker = async () => snapshotOf(row);
  const hooks = { bindMr, skipAuditDedup: () => assert.fail('active publication must not park merge'), expired: () => false, groupInflight: () => false };
  assert.equal(await reconcileReadyTicketMrs(c, hooks), false);
  assert.equal(await autoMergeReadyTickets(c, hooks), false);
  assert.equal(publishes, 0);
  c.store.db.prepare('DELETE FROM meta WHERE key=?').run(key);
  assert.equal(await reconcileReadyTicketMrs(c, hooks), true);
  assert.equal(publishes, 1);
  assert.equal(c.store.getTicket(row.id)?.mr_iid, 42);
});

test('push authentication and pre-push hook failures park on the first attempt', async (t) => {
  const c = context(t);
  const auth = ticket(c, 'push_auth'), hook = ticket(c, 'hook_failed');
  for (const row of [auth, hook]) reviewed(c, row, 'gitlab');
  const attempts: string[] = [];
  c.adapter.findMrByBranch = async () => null;
  c.adapter.publishMr = async (_host, _wt, _project, branch) => {
    attempts.push(branch);
    return branch === auth.branch
      ? { ok: false, code: 'push_auth', exit_code: 128, error: 'push: remote: Permission denied' }
      : { ok: false, code: 'hook_failed', exit_code: 1, error: 'push: pre-push hook failed' };
  };
  await syncInflight(c, 'autopilot');
  assert.deepEqual(attempts.sort(), [auth.branch, hook.branch].sort());
  const scope = classifyPlanScope(c, [auth.id, hook.id]);
  for (const row of [auth, hook]) {
    const event = c.store.why(row.id).find((e) => e.event_type === 'auto_publish_skip')!;
    assert.equal(JSON.parse(event.payload_json).parked, true);
    assert.equal(scope.dead.get(row.id), event.summary);
  }
  c.mrLookupAt?.clear();
  await syncInflight(c, 'autopilot');
  assert.equal(attempts.length, 2);
});

test('publication retries exceptions and transient stderr twice, then audits the terminal diagnostic and exit code', async (t) => {
  const c = context(t);
  const row = ticket(c, 'retry');
  const recovered = ticket(c, 'recovered');
  const thrown = ticket(c, 'thrown');
  ticket(c, 'permanent');
  c.adapter.findMrByBranch = async () => null;
  const attempts = new Map<string, number>();
  c.adapter.publishMr = async (_host, _wt, _project, branch) => {
    const n = (attempts.get(branch) ?? 0) + 1;
    attempts.set(branch, n);
    if (branch.endsWith('permanent')) return { ok: false, code: 'tracker_auth', exit_code: 1, error: 'api_create: HTTP 403 Forbidden' };
    if (branch === recovered.branch && n === 2) return { ok: true, iid: 42, url };
    if (branch === thrown.branch) throw new Error('tracker stream closed unexpectedly');
    if (n === 1) throw new Error('temporary connection failure');
    return { ok: false, code: 'failed', exit_code: 128, error: 'push: token=fixture-secret-value Connection reset by peer' };
  };
  c.adapter.probeTracker = async () => snapshotOf(recovered);
  for (const r of [row, recovered]) reviewed(c, r, 'gitlab');
  c.adapter.mergeMr = async () => ({ merged: false, error: 'ci' });
  c.adapter.isAncestor = async () => false;
  await syncInflight(c, 'autopilot');
  assert.deepEqual([attempts.get(row.branch), attempts.get(recovered.branch), attempts.get('feat/permanent')], [3, 2, 1]);
  assert.equal(c.store.getTicket(recovered.id)?.mr_iid, 42);
  const event = c.store.why(row.id).find((x) => x.event_type === 'auto_publish_skip')!;
  assert.match(event.summary, /failed.*exit_code=128.*Connection reset by peer/);
  assert.doesNotMatch(event.summary + event.payload_json, /fixture-secret-value/);
  assert.deepEqual(JSON.parse(event.payload_json), { rev: 1, code: 'failed', exit_code: 128, error: 'push: token=[REDACTED_SECRET] Connection reset by peer', parked: true });
  assert.equal(classifyPlanScope(c, [row.id]).dead.get(row.id), event.summary);
  assert.equal(attempts.get(thrown.branch), 3);
  assert.match(c.store.why(thrown.id).find((x) => x.event_type === 'auto_publish_skip')?.summary ?? '', /exit_code=null: tracker stream closed unexpectedly/);
});

test('autopilot adopts the created MR on the next cycle when the first bind probe lags', async (t) => {
  const c = context(t);
  const row = ticket(c, 'bind-lag');
  reviewed(c, row, 'gitlab');
  let visible = false, publishes = 0, lookups = 0;
  c.adapter.findMrByBranch = async () => { lookups++; return visible ? { iid: 42, url, source_sha: A } : null; };
  c.adapter.publishMr = async () => { publishes++; return { ok: true, iid: 42, url }; };
  c.adapter.probeTracker = async () => snapshotOf(row, { state: visible ? 'opened' : 'unknown', target_tip: B });
  c.adapter.inspectWorktree = async () => ({ clean: true, head_sha: A, stash_count: 0, extra_ignored: [], status_text: '' });
  c.adapter.checkMergeBase = async () => ({ merge_base: B, is_ancestor: true });
  c.adapter.isAncestor = async () => false;
  c.adapter.mergeMr = async () => ({ merged: true });

  await syncInflight(c, 'autopilot');
  assert.equal(c.store.getTicket(row.id)?.mr_iid, null);
  const skip = c.store.why(row.id).find((e) => e.event_type === 'auto_publish_skip')!;
  assert.match(skip.summary, /parse_response: mr_not_opened/);
  assert.equal(JSON.parse(skip.payload_json).parked, false);
  const scope = classifyPlanScope(c, [row.id]);
  assert.equal(scope.dead.get(row.id), undefined);
  assert.equal(scope.runnable, 1);

  c.autopilotParked = new Set(scope.dead.keys());
  visible = true;
  await syncInflight(c, 'autopilot');
  assert.deepEqual([publishes, lookups], [1, 2]);
  assert.equal(c.store.getTicket(row.id)?.mr_iid, 42);
  assert.equal(c.store.getTicket(row.id)?.state, 'merged');
});

function sshLoopbackExec(bin: string, args: string[], opts: Parameters<RunnerExec>[2]) {
  if (bin !== process.execPath || !args.includes('--request')) return defaultExec(bin, args, opts);
  const req = JSON.parse(fs.readFileSync(args.at(-1)!, 'utf8'));
  const op = args.at(-3)!;
  return runSshOp(op, req, { sshHosts: { runner: {} } }, async (_ssh, argv, runOpts) => {
    const code = argv.at(-1)?.match(/^node --input-type=module -e "([\s\S]+)"$/)?.[1];
    assert.ok(code);
    return defaultSshExec(process.execPath, ['--input-type=module', '-e', code], runOpts);
  }).then((r) => ({ code: r.code, stdout: JSON.stringify(r.out), stderr: '' }));
}

test('merge-base fetches the exact missing target commit locally and through the remote worker without moving refs', async (t) => {
  const origin = repo(t), work = repo(t);
  const base = git(origin, 'rev-parse', 'HEAD');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'fetch', 'origin', 'main');
  git(work, 'switch', '-C', 'feature', base);
  git(work, 'commit', '--allow-empty', '-m', 'feature');
  const head = git(work, 'rev-parse', 'HEAD');
  const cfg = loadConfig(work);
  cfg.runner = { ...cfg.runner, command: 'builtin', ssh_hosts: { runner: {} } };
  const ad = new LocalRunnerAdapter(cfg, { repoDir: work, exec: sshLoopbackExec });
  for (const host of ['local', 'runner']) {
    git(origin, 'commit', '--allow-empty', '-m', host);
    const tip = git(origin, 'rev-parse', 'HEAD'), refs = git(work, 'show-ref');
    const result = await ad.checkMergeBase(host, work, head, tip, undefined, host === 'local' ? 'origin/main' : 'refs/heads/main');
    assert.equal(result.merge_base, base, host);
    assert.equal(result.is_ancestor, false, host);
    assert.equal(git(work, 'rev-parse', 'HEAD'), head);
    assert.equal(git(work, 'show-ref'), refs);
    assert.equal(git(work, 'status', '--porcelain'), '');
    assert.equal((await ad.checkMergeBase(host, work, head, tip, undefined, 'missing-target')).merge_base, base);
    assert.equal((await ad.checkMergeBase(host, work, head, C, undefined, 'missing-target')).error, 'merge_base_fetch_failed');
    assert.equal((await ad.checkMergeBase(host, work, head, C, undefined, 'main')).error, 'merge_base_fetch_failed', 'fetch did not obtain the exact snapshot');
  }
});

test('merge-base retries old Git fetch and checks the configured or fallback PR head ref', async (t) => {
  const origin = repo(t), work = repo(t);
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', 'origin', 'HEAD:refs/pull/42/head');
  const head = git(work, 'rev-parse', 'HEAD');
  const cfg = loadConfig(work);
  const fetches: string[][] = [];
  const ad = new LocalRunnerAdapter(cfg, { repoDir: work, exec: (bin, args, opts) => {
    if (args.includes('fetch')) {
      fetches.push(args.slice(2));
      if (args.includes('--no-write-fetch-head')) return Promise.resolve(failure("error: unknown option `no-write-fetch-head'"));
    }
    return defaultExec(bin, args, opts);
  } });
  for (const kind of ['github', 'auto', 'gitlab'] as const) {
    cfg.tracker.kind = kind;
    fetches.length = 0;
    git(origin, 'commit', '--allow-empty', '-m', kind);
    if (kind === 'gitlab') git(origin, 'update-ref', 'refs/merge-requests/42/head', head);
    const tip = git(origin, 'rev-parse', 'HEAD');
    const result = await ad.checkMergeBase('local', work, head, tip, 42, 'origin/main');
    assert.equal(result.error, undefined);
    assert.equal(result.mr_head_contains, true);
    const fetch = ['-c', 'gc.auto=0', 'fetch', '--no-tags', '--refmap='];
    assert.deepEqual(fetches.slice(0, 2), [
      [...fetch, '--no-write-fetch-head', 'origin', 'refs/heads/main'],
      [...fetch, 'origin', 'refs/heads/main'],
    ]);
    assert.deepEqual(fetches.slice(2).map((args) => args.at(-1)), kind === 'github' ? ['refs/pull/42/head'] : kind === 'gitlab' ? ['refs/merge-requests/42/head'] : ['refs/merge-requests/42/head', 'refs/pull/42/head']);
  }
});

test('merge gate retries fetch failures and requires a confirmed nonoverlap when the reviewed base changes', async (t) => {
  const c = context(t);
  const row = ticket(c, 'gate', { mr_iid: 42, mr_url: url });
  reviewed(c, row, 'gitlab');
  c.adapter.inspectWorktree = async () => ({ clean: true, head_sha: A, stash_count: 0, extra_ignored: [], status_text: '' });
  c.adapter.probeTracker = async () => snapshotOf(row);
  c.adapter.checkMergeBase = async () => ({ merge_base: null, is_ancestor: false, error: 'merge_base_fetch_failed' as const });
  c.adapter.isAncestor = async () => true;
  let merges = 0;
  c.adapter.mergeMr = async () => { merges++; return { merged: true }; };
  assert.deepEqual(await c.engine.approveMerge(row.id), { ok: false, reason: 'merge_base_fetch_failed' });
  c.store.audit(row.id, 'auto_merge_skip', 'merge_base_fetch_failed', null, { rev: 1 });
  assert.equal(classifyPlanScope(c, [row.id], { mergeTries: new Map() }).dead.has(row.id), false);
  c.adapter.checkMergeBase = async () => ({ merge_base: C, is_ancestor: true });
  for (const overlap of [true, null, false]) {
    c.adapter.changedFilesOverlap = async () => overlap;
    const res = await c.engine.approveMerge(row.id);
    assert.equal(res.ok, overlap === false);
    if (overlap === true) assert.equal(res.reason, 'merge_base');
    if (overlap === null) assert.equal(res.reason, 'merge_base_unavailable');
  }
  assert.equal(merges, 1);
});

for (const kind of ['gitlab', 'github'] as const) test(`${kind} reconciles rebase/squash via manual and tracker sync only for matching branches`, async (t) => {
  const c = context(t, kind);
  c.adapter.isAncestor = async () => false;
  c.adapter.inspectWorktree = async () => ({ clean: false, head_sha: null, stash_count: 0, extra_ignored: [], status_text: '' });
  const manual = ticket(c, 'manual', { mr_iid: 42, mr_url: url, state: 'queued', reviewed_sha: null });
  const sync = ticket(c, 'sync', { mr_iid: 43, mr_url: url });
  const source = ticket(c, 'source', { mr_iid: 44, mr_url: url });
  const target = ticket(c, 'target', { mr_iid: 45, mr_url: url });
  const queued = ticket(c, 'queued', { mr_iid: 46, mr_url: url, state: 'queued', reviewed_sha: null });
  const waiting = ticket(c, 'waiting', { mr_iid: 47, mr_url: url, state: 'waiting_human' });
  const unreviewed = ticket(c, 'unreviewed', { mr_iid: 48, mr_url: url, reviewed_sha: null });
  const snaps = [snapshotOf(manual, { state: 'merged', source_sha: C }), snapshotOf(sync, { state: 'merged', source_sha: C, source_branch: null }), snapshotOf(source, { state: 'merged', source_sha: A, source_branch: 'feat/other' }), snapshotOf(target, { state: 'merged', source_sha: C, target_branch: 'other' }), ...[queued, waiting, unreviewed].map((row) => snapshotOf(row, { state: 'merged', source_sha: C }))];
  c.adapter.probeTracker = async (_p, iid) => snaps.find((s) => s.iid === iid)!;
  await runReconcile(c, { ticket_ids: [manual.id, source.id, target.id] }, { mutated: false });
  const ident = c.probeIdentity = probeIdentityOf(c);
  c.probeCache = new Map(snaps.map((snap) => [`${ident}:${snap.iid}`, { snap, at: Date.now() }]));
  await syncInflight(c, 'autopilot');
  for (const row of [manual, sync]) {
    assert.equal(c.store.getTicket(row.id)?.state, 'merged');
    assert.equal(c.store.why(row.id).find((e) => e.event_type === 'reconcile_indirect_merge')?.summary, `MR !${row.mr_iid} 已在远端合入（rebase/squash）`);
  }
  for (const row of [source, target, queued, waiting, unreviewed]) assert.equal(c.store.getTicket(row.id)?.state, row.state);
});

function queueGc(c: Ctx, row: TicketRecord) {
  c.store.putGc({ ticket_id: row.id, host: row.host, worktree: row.worktree, branch: row.branch, state: 'blocked', reason: 'missing_worktree', attempts: 1, updated_at: c.store.now() });
  c.store.putCard({ id: `card:${row.id}:gc`, ticket_id: row.id, expected_revision: row.revision, kind: 'gc_blocked', title: 'GC', body: 'GC', options_json: null, decision: null, decided_at: null });
}
const gcOf = (c: Ctx, id: string) => c.store.db.prepare('SELECT state, reason FROM gc_queue WHERE ticket_id=?').get(id);

test('GC acknowledges retired hosts only with evidence, and explicit prune_missing closes confirmed queue entries', async (t) => {
  const c = context(t, 'local');
  const retired = ticket(c, 'retired', { host: 'retired', state: 'merged' });
  const unverified = ticket(c, 'unverified', { host: 'retired', state: 'merged' });
  const missing = ticket(c, 'missing', { state: 'merged' });
  const unmerged = ticket(c, 'unmerged', { host: 'retired' });
  for (const row of [retired, unverified, missing, unmerged]) queueGc(c, row);
  c.store.audit(retired.id, 'reconcile_indirect_merge', 'merged', null, { revision: 1, sha: A, merged: true });
  c.adapter.inspectWorktree = async (host) => {
    assert.equal(host, 'local', 'retired hosts are not contacted');
    return { clean: false, missing: true, head_sha: null, stash_count: -1, extra_ignored: [], status_text: 'missing' };
  };
  c.adapter.resolveRef = async () => null;
  c.adapter.isAncestor = async () => false;
  c.adapter.removeWorktreeSafe = async () => assert.fail('metadata-only GC must not delete files');
  assert.equal((await c.engine.gcWorktree(retired.id)).reason, 'decommissioned_host_pruned');
  assert.equal((await c.engine.gcWorktree(unverified.id)).state, 'blocked');
  for (const args of [{ prune_missing: true, confirm: true }, { prune_missing: true, dry_run: false }, { dry_run: false, confirm: true }]) {
    await runGcPrune(c, { ...args, ticket_ids: [missing.id, unverified.id] }, { mutated: false });
    assert.ok(c.store.listGc().filter((g) => [missing.id, unverified.id].includes(g.ticket_id)).every((g) => g.state === 'blocked'));
  }
  const flag = { mutated: false };
  await runGcPrune(c, { dry_run: false, confirm: true, prune_missing: true }, flag);
  assert.equal(flag.mutated, true);
  for (const row of [unverified, missing]) {
    assert.equal(gcOf(c, row.id)?.state, 'done');
    assert.equal(gcOf(c, row.id)?.reason, 'pruned_missing');
  }
  assert.equal(gcOf(c, retired.id)?.reason, 'decommissioned_host_pruned');
  assert.equal(gcOf(c, unmerged.id)?.state, 'blocked');
  assert.deepEqual(c.store.listOpenCards().map((card) => card.ticket_id), [unmerged.id]);
  assert.ok(c.store.why(missing.id).some((e) => e.event_type === 'gc_pruned'));
});

test('GC checks external or explicitly listed runner hosts before pruning missing worktrees', async (t) => {
  const c = context(t, 'local');
  const row = ticket(c, 'remote', { host: 'runner', state: 'merged' });
  queueGc(c, row);
  let inspections = 0;
  c.adapter.inspectWorktree = async (host) => {
    assert.equal(host, row.host);
    inspections++;
    return { clean: false, missing: false, head_sha: null, stash_count: -1, extra_ignored: [], status_text: '' };
  };
  c.adapter.removeWorktreeSafe = async () => ({ removed: false, error: 'inspection_failed' });
  for (const runner of [{ command: 'fixture-runner', hosts: [] }, { command: 'builtin', hosts: [row.host] }]) {
    Object.assign(c.cfg.runner, runner);
    await runGcPrune(c, { dry_run: false, confirm: true, prune_missing: true }, { mutated: false });
    assert.equal(gcOf(c, row.id)?.state, 'blocked');
    assert.equal(c.store.getMetaJson(`gc_lock:${row.id}`), null);
  }
  assert.equal(inspections, 2);
});

test('remote inspect and GC preserve configured ignored files and still block unexpected ignored files', async (t) => {
  const dir = repo(t), wt = path.join(dir, '.git', 'fixture-worktree');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.hypothesis/\n.fixture-cache\n.extra\n');
  git(dir, 'add', '.gitignore');
  git(dir, 'commit', '-m', 'ignore caches');
  const sha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'worktree', 'add', '-b', 'feature', wt);
  fs.mkdirSync(path.join(wt, '.hypothesis'));
  fs.writeFileSync(path.join(wt, '.hypothesis', 'samples'), 'cache');
  fs.writeFileSync(path.join(wt, '.fixture-cache'), 'cache');
  fs.writeFileSync(path.join(wt, '.extra'), 'cache');
  const cfg = loadConfig(dir);
  cfg.runner = { ...cfg.runner, command: 'builtin', ssh_hosts: { runner: {} } };
  cfg.gc = { ...cfg.gc, allowed_ignored_dirs: [...DEFAULT_ALLOWED_IGNORED_DIRS, '.fixture-cache'], extra_allowed_ignored_dirs: ['.fixture-cache'] };
  const ad = new LocalRunnerAdapter(cfg, { repoDir: dir, exec: sshLoopbackExec });
  assert.deepEqual((await ad.inspectWorktree('runner', wt)).extra_ignored, ['.extra']);
  assert.equal((await ad.removeWorktreeSafe('runner', wt, 'feature', sha)).removed, false);
  fs.unlinkSync(path.join(wt, '.extra'));
  assert.equal((await ad.removeWorktreeSafe('runner', wt, 'feature', sha)).removed, true);
});

test('large review diff promotes full coverage without admitting the author family', async (t) => {
  const c = context(t, 'local'), dir = c.cwd;
  const base = git(dir, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'large.txt'), 'x'.repeat(8192));
  git(dir, 'add', 'large.txt'); git(dir, 'commit', '-m', 'large patch');
  const head = git(dir, 'rev-parse', 'HEAD');
  c.engine.reviewPool = ['narrow', 'same-family', 'wide', 'worktree'];
  c.engine.executors = {
    narrow: { command: process.execPath, family: 'claude', review_diff_mode: 'inline', review_diff_max_bytes: 1024 },
    'same-family': { command: process.execPath, family: 'openai', review_diff_mode: 'worktree' },
    wide: { command: process.execPath, family: 'claude', review_diff_mode: 'inline', review_diff_max_bytes: 16384 },
    worktree: { command: process.execPath, family: 'gemini', review_diff_mode: 'worktree' },
  };
  const seen: string[] = [];
  c.adapter.start = async (r) => { seen.push(r.executor); return { schema_version: 1, dispatch_id: r.dispatch_id, remote: 'alive', kind: 'started' }; };
  const begin = (id: string, from = base, to = head) => {
    const wt = path.join(dir, '.git', `review-${id}`);
    git(dir, 'worktree', 'add', '--detach', wt, to);
    return c.engine.beginReviews(ticket(c, id, { state: 'queued', worktree: wt, base_sha: from, head_sha: to, reviewed_sha: null }).id);
  };
  assert.deepEqual((await begin('wide')).executors, ['wide']);
  c.engine.executors.wide!.review_diff_max_bytes = 2048;
  assert.deepEqual((await begin('full')).executors, ['worktree']);
  fs.writeFileSync(path.join(dir, 'small.txt'), 'small\n');
  git(dir, 'add', 'small.txt'); git(dir, 'commit', '-m', 'small patch');
  assert.deepEqual((await begin('small', head, git(dir, 'rev-parse', 'HEAD'))).executors, ['narrow']);
  assert.deepEqual(seen, ['wide', 'worktree', 'narrow']);
});

test('autopilot resumes ready tickets within campaign streams and completes merge and GC', (t) => {
  const c = context(t, 'local'), dir = c.cwd;
  const base = git(dir, 'rev-parse', 'HEAD');
  for (const stream of ['in', 'out']) {
    const wt = path.join(dir, '.git', `ready-${stream}`), branch = `feat/${stream}`;
    git(dir, 'worktree', 'add', '-b', branch, wt);
    git(wt, 'commit', '--allow-empty', '-m', stream);
    const head = git(wt, 'rev-parse', 'HEAD');
    reviewed(c, ticket(c, stream, { stream_id: stream, worktree: wt, branch, base_sha: base, head_sha: head, reviewed_sha: head }), 'local');
  }
  const resume = () => {
    const out = execFileSync(process.execPath, [path.resolve('dist/hooks.mjs'), 'autopilot', '--cwd', dir, '--interval', '250', '--max-minutes', '1', '--json'], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 45_000, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(JSON.parse(out.trim().split(/\r?\n/).at(-1)!).outcome, 'completed');
  };
  c.store.setMetaJson('campaign_plan', { goal: 'resume', streams: [{ id: 'in' }] });
  resume();
  assert.equal(c.store.getTicket('in')?.state, 'merged');
  assert.equal(c.store.getTicket('out')?.state, 'ready_to_merge');
  assert.equal(gcOf(c, 'in')?.state, 'done');
  c.store.setMetaJson('campaign_plan', { goal: 'resume remaining' });
  resume();
  assert.equal(c.store.getTicket('out')?.state, 'merged');
});
