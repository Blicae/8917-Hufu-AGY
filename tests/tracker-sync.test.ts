import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import * as bulletin from '../src/mcp-bulletin.ts';
import { evaluateAdmission } from '../src/admission.ts';
import type { TrackerProbe } from '../src/adapter-tracker.ts';
import { loadConfigWithSig } from '../src/config.ts';
import { syncInflight } from '../src/mcp-reconcile.ts';
import * as mrAutopublish from '../src/mr-autopublish.ts';
import { openCtx, setCampaign, snapshot, writeStateMd } from '../src/mcp-snapshot.ts';
import { runSubmitTicket, runSubmitWave } from '../src/mcp-submit.ts';
import { HufuStore } from '../src/store.ts';
import * as trackerSync from '../src/tracker-sync.ts';
import { detectRepoTracker, syncPlanTracker } from '../src/tracker-sync.ts';
import type { CampaignPlan, DetectedTracker, DispatchRecord, HufuConfig, TicketRecord, TrackerSnapshot } from '../src/types.ts';

function trackerRepo(t: TestContext) {
  // macOS 的 os.tmpdir() 是 /var/... 软链、Windows CI 为 8.3 短路径，取 realpathSync.native 保证两边路径一致。
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-tracker-')));
  assert.ok(path.resolve(dir).startsWith(fs.realpathSync.native(os.tmpdir()) + path.sep));
  const userFile = path.join(dir, 'user.json');
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { shell: false, windowsHide: true, stdio: 'pipe' });
  git('init', '--quiet');
  const env = { HUFU_USER_CONFIG: userFile, HUFU_CONFIG: '', HUFU_PROFILE: '', HUFU_DB_PATH: '', HUFU_TRACKER_PROJECT: undefined, HUFU_TARGET_BRANCH: undefined };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const write = (file: string, config: object) => {
    const abs = path.join(dir, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, JSON.stringify(config));
  };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, git, write };
}

test('canonical origins adapt cross-platform user defaults; profiles and enterprise origins keep their defaults', (t) => {
  const { dir, git, write } = trackerRepo(t);
  const load = () => loadConfigWithSig(dir).cfg;
  const defaults = { tracker: { kind: 'gitlab', cli: 'glab', project: 'example/other' }, profiles: { explicit: { tracker: { kind: 'gitlab' } } } };
  write('user.json', defaults);
  git('remote', 'add', 'origin', 'ssh://git@ssh.github.com/example/Hufu.git');
  assert.deepEqual(load().tracker, { ...defaults.tracker, kind: 'auto', cli: 'auto', target_branch: 'main' });
  assert.ok(load().config_meta?.warnings.includes('adapted_cross_platform_user_tracker'));
  write('user.json', { ...defaults, active_profile: 'explicit' });
  assert.equal(load().tracker.cli, 'glab');
  write('user.json', defaults);
  git('remote', 'set-url', 'origin', 'https://my-github-proxy.example.com/example/Hufu.git');
  assert.equal(load().tracker.kind, 'gitlab');
  write('user.json', { tracker: { kind: 'github', cli: 'gh' } });
  git('remote', 'set-url', 'origin', 'https://www.gitlab.com/example/Hufu.git');
  assert.equal(load().tracker.kind, 'auto');
  assert.equal(load().tracker.cli, 'auto');
});

test('local tracker overrides and publishing require trusted configuration; review admission uses its own cap', (t) => {
  const { dir, git, write } = trackerRepo(t);
  const load = () => loadConfigWithSig(dir).cfg;
  write('user.json', { runner: { admission: { max_concurrency: 2, max_review_concurrency: 5 } } });
  write('.hufu/config.json', { workflow: { auto_publish_mr: true } });
  assert.equal(load().workflow?.auto_publish_mr, false);
  const adm = load().runner.admission;
  assert.equal(adm?.max_review_concurrency, 5);
  assert.equal(evaluateAdmission(null, adm, { role: 'impl', recent429: 0, inFlight: 2 }).allowCount, 0);
  assert.equal(evaluateAdmission(null, adm, { role: 'review', recent429: 0, inFlight: 3 }).allowCount, 2);
  write('.hufu/config.local.json', { tracker: { kind: 'gitlab', project: 'example/other', target_branch: 'stable', cli: 'bad' }, workflow: { auto_publish_mr: true } });
  assert.deepEqual(load().tracker, { kind: 'gitlab', project: 'example/other', target_branch: 'stable', cli: 'auto' });
  assert.equal(load().workflow?.auto_publish_mr, true);
  git('add', '.hufu/config.local.json');
  assert.equal(load().workflow?.auto_publish_mr, false);
  write('user.json', { trusted_workspaces: [dir], runner: { admission: { max_review_concurrency: null } } });
  assert.equal(load().workflow?.auto_publish_mr, true);
  assert.equal(load().runner.admission?.max_review_concurrency, null);
  write('user.json', { runner: { admission: { max_review_concurrency: 1.5 } } });
  assert.equal(load().runner.admission?.max_review_concurrency, undefined);
});

test('workflow views expose the publication setting and keep verification commands private', (t) => {
  const { dir, write } = trackerRepo(t);
  write('user.json', { workflow: { final_verify_commands: [['git', 'status']] } });
  const c = openCtx(dir, 'test');
  try {
    assert.deepEqual(c.cfg.workflow?.final_verify_commands, [['git', 'status']]);
    const view = snapshot(c).workflow;
    assert.equal(view.auto_publish_mr, false);
    assert.equal('final_verify_commands' in view, false);
    const response = setCampaign(c, { plan: { goal: 'Ship' } }, { mutated: false });
    const { workflow } = JSON.parse(response.content[0]!.text);
    assert.equal(workflow.auto_publish_mr, false);
    assert.equal('final_verify_commands' in workflow, false);
    c.cfg.workflow = undefined;
    assert.equal(snapshot(c).workflow.auto_publish_mr, false);
  } finally { c.store.db.close(); }
});

test('a managed ticket worktree shares SQLite without driving other tickets', async (t) => {
  const { dir, git, write } = trackerRepo(t);
  write('user.json', {});
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-qm', 'fixture');
  const child = path.join(dir, '.git', 'hufu', 'worktrees', 'T-child');
  git('worktree', 'add', '-qb', 'ticket-child', child);
  const main = openCtx(dir, 'test'), nested = openCtx(child, 'test');
  try {
    assert.equal(main.managedTicketWorktree, false);
    assert.equal(nested.managedTicketWorktree, true);
    assert.equal(nested.store.dbDir, main.store.dbDir);
    main.store.putTicket(ticket('T-other', 'ready_to_merge'));
    assert.equal(nested.store.getTicket('T-other')?.state, 'ready_to_merge');
    nested.store.listTickets = () => assert.fail('managed ticket worktree must not scan shared tickets');
    await syncInflight(nested);
  } finally {
    nested.store.db.close();
    main.store.db.close();
  }
});

function config(tracker: Partial<HufuConfig['tracker']> = {}): HufuConfig {
  return { tracker: { kind: 'auto', cli: 'auto', project: '', target_branch: 'main', ...tracker } } as HufuConfig;
}

type Call = [file: string, args: string[]];
function cliFixture(steps: Array<[Call, string | Error]>) {
  const exec = (file: string, args: string[], options: { shell: boolean; windowsHide: boolean; timeout: number }) => {
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    if (args[0] === '--version') assert.equal(options.timeout, 4000);
    const step = steps.shift();
    assert.ok(step, `unexpected command: ${file} ${args.join(' ')}`);
    assert.deepEqual([file, args], step[0]);
    if (step[1] instanceof Error) throw step[1];
    return step[1];
  };
  return { exec, done: () => assert.deepEqual(steps, []) };
}

test('detects GitHub and GitLab origin paths and caches CLI readiness per executable', () => {
  const origin = (cwd: string): Call => ['git', ['-C', cwd, 'remote', 'get-url', 'origin']];
  const { exec, done } = cliFixture([
    [origin('/gh'), 'https://github.com/example/Hufu.git\n'],
    [['gh', ['--version']], 'gh version 2.105.0\n'],
    [origin('/gl'), 'git@gitlab.com:group/sub/repo.git\n'],
    [['glab', ['--version']], 'glab 1.107.0 (85b59ce)\n'],
    [origin('/gh'), 'https://github.com/example/Hufu.git\n'],
    [['custom-glab', ['--version']], new Error('ENOENT')],
  ]);
  const gh = { kind: 'github', project: 'example/Hufu', cli: 'gh', cli_ready: true };
  assert.deepEqual(detectRepoTracker('/gh', config({ kind: 'local' }), exec), gh);
  assert.deepEqual(detectRepoTracker('/gl', config(), exec), { kind: 'gitlab', project: 'group/sub/repo', cli: 'glab', cli_ready: true });
  assert.deepEqual(detectRepoTracker('/gh', config(), exec), gh);
  const explicit = config({ kind: 'gitlab', project: 'group/override', cli: 'custom-glab' });
  const missing = { kind: 'gitlab', project: 'group/override', cli: 'custom-glab', cli_ready: false };
  assert.deepEqual(detectRepoTracker('/unused', explicit, exec), missing);
  assert.deepEqual(detectRepoTracker('/unused', explicit, exec), missing);
  done();
});

const github: DetectedTracker = { kind: 'github', project: 'example/Hufu', cli: 'gh', cli_ready: true };
const gitlab: DetectedTracker = { kind: 'gitlab', project: 'group/sub/repo', cli: 'glab', cli_ready: true };
const plan: CampaignPlan = { campaign_id: 'C1', goal: 'Ship C1', streams: [{ id: 'core', label: 'Core' }], tracker_binding: { mode: 'bound_plan' } };

const reviewedSha = 'a'.repeat(40);
function ticket(id: string, state: TicketRecord['state'], extra: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id, state, title: 'Ship change', revision: 1, host: 'local', worktree: 'fixture-worktree', branch: `hufu/${id}`,
    target_branch: 'main', base_sha: 'b'.repeat(40), head_sha: reviewedSha, reviewed_sha: reviewedSha, author_family: 'coder',
    mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]',
    updated_at: '2026-01-01T00:00:00Z', ...extra,
  };
}

test('GitHub Issue sync matches precise ticket prefixes across pages, ignores PRs, and uses a redacted title', () => {
  const endpoint = 'repos/example/Hufu/issues';
  const { exec, done } = cliFixture([
    [['gh', ['api', `${endpoint}?milestone=7&state=all&per_page=100`, '--paginate', '--slurp']], '[[{"title":"[T-10] Other","number":10,"state":"open"},{"title":"[T-1] Pull request","number":12,"state":"open","pull_request":{}}],[{"title":"[T-2]","number":5,"state":"open"}]]'],
    [['gh', ['api', '-X', 'POST', endpoint, '-f', 'title=[T-1] Ship [REDACTED_SECRET] change', '-f', 'body=Hufu ticket `T-1` · stream `core`', '-F', 'milestone=7', '-f', 'labels[]=stream:core']], '{"number":13,"state":"open"}'],
    [['gh', ['api', '-X', 'PATCH', `${endpoint}/5`, '-f', 'state=closed']], '{"number":5,"state":"closed"}'],
  ]);
  const rows = [ticket('T-1', 'queued', { title: 'Ship ghp_' + 'a'.repeat(36) + '\nchange', stream_id: 'core' }), ticket('T-2', 'merged')];
  assert.deepEqual(trackerSync.syncTrackerTickets(github, { mode: 'bound_plan', milestone_number: 7, labels: ['stream:core'] }, rows, exec), { created: ['T-1'], closed: ['T-2'] });
  done();
});

test('GitLab creates a missing Issue once and only closes merged tickets with an already registered Issue', () => {
  const endpoint = 'projects/group%2Fsub%2Frepo/issues';
  const list: Call = ['glab', ['api', `${endpoint}?milestone=First%20release&state=all&per_page=100`, '--paginate']];
  const { exec, done } = cliFixture([
    [list, '[]'],
    [['glab', ['issue', 'create', '-R', 'group/sub/repo', '-t', '[T-1] Ship change', '-d', 'Hufu ticket `T-1` · stream `core`', '-m', 'First release', '-y', '-l', 'stream:core']], 'https://gitlab.com/group/sub/repo/-/issues/34\n'],
    [list, '[{"title":"[T-1] Ship change","iid":34,"state":"opened"}]'],
    [['glab', ['api', '-X', 'PUT', `${endpoint}/34`, '-f', 'state_event=close']], '{"iid":34,"state":"closed"}'],
  ]);
  const binding = { mode: 'bound_mr', milestone: 'First release', labels: ['stream:core'] } as const;
  const bound = { ...binding, labels: [...binding.labels] };
  const row = ticket('T-1', 'queued', { stream_id: 'core' });
  assert.deepEqual(trackerSync.syncTrackerTickets(gitlab, bound, [row], exec), { created: ['T-1'], closed: [] });
  assert.deepEqual(trackerSync.syncTrackerTickets(gitlab, bound, [{ ...row, state: 'merged' }, ticket('T-unregistered', 'merged')], exec, { createMissing: false }), { created: [], closed: ['T-1'] });
  done();
});

test('bound Issue observations avoid repeated CLI calls for open and closed tickets', (t) => {
  const store = new HufuStore(':memory:');
  t.after(() => store.db.close());
  const binding = { mode: 'bound_plan', kind: 'github', project: github.project, milestone_number: 7 };
  store.setMetaJson('campaign_plan', { ...plan, tracker_binding: binding });
  const cfg = config({ kind: 'github', project: github.project });
  const endpoint = 'repos/example/Hufu/issues';
  const origin: Call = ['git', ['-C', '/gh', 'remote', 'get-url', 'origin']];
  const list: Call = ['gh', ['api', `${endpoint}?milestone=7&state=all&per_page=100`, '--paginate', '--slurp', '--hostname', 'github.com']];
  const { exec, done } = cliFixture([
    [['gh', ['--version']], 'gh version 2.105.0\n'],
    [origin, 'https://github.com/example/Hufu.git\n'],
    [list, '[[{"title":"[T-1] Ship change","number":5,"state":"open"}]]'],
    [origin, 'https://github.com/example/Hufu.git\n'],
    [list, '[[{"title":"[T-1] Ship change","number":5,"state":"open"}]]'],
    [['gh', ['api', '-X', 'PATCH', `${endpoint}/5`, '-f', 'state=closed', '--hostname', 'github.com']], '{"number":5,"state":"closed"}'],
  ]);
  let calls = 0;
  const outsideTx: typeof exec = (file, args, opts) => {
    calls++;
    assert.equal(store.db.isTransaction, false);
    return exec(file, args, opts);
  };
  // 票必须先划入战役：未划入战役的票没有自己的绑定，绝不借用别的战役的 Milestone。
  const row = ticket('T-1', 'queued', { campaign_id: 'C1' });
  store.putTicket(row);
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'upsert', undefined, outsideTx);
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'upsert', undefined, outsideTx);
  assert.equal(calls, 3);
  store.saveTicket({ ...row, state: 'merged' });
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'close_merged', undefined, outsideTx);
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'close_merged', undefined, outsideTx);
  assert.equal(calls, 6);
  assert.deepEqual(store.getMetaJson('tracker_issue_sync:github:example/Hufu:7'), { 'T-1': 'closed' });
  done();
});

test('issue sync stays inside each campaign own milestone: no cross-campaign writes and no full-store fallback', (t) => {
  const store = new HufuStore(':memory:');
  t.after(() => store.db.close());
  const cfg = config({ kind: 'github', project: github.project });
  const bind = (id: string, milestone: number | null) => ({ campaign_id: id, goal: id, ...(milestone === null ? {} : { tracker_binding: { mode: 'bound_plan' as const, kind: 'github' as const, project: github.project, milestone_number: milestone } }) });
  store.setMetaJson('campaign_plan', bind('C-A', 7));
  store.setMetaJson('campaign_plan', bind('C-B', 9));
  store.setMetaJson('campaign_plan', bind('C-LOCAL', null));
  for (const [id, cid] of [['T-A', 'C-A'], ['T-B', 'C-B'], ['T-LOCAL', 'C-LOCAL'], ['T-LOOSE', undefined]] as const) store.putTicket(ticket(id, 'queued', cid ? { campaign_id: cid } : {}));
  const calls: string[] = [];
  const exec = ((file: string, args: string[]) => {
    calls.push(`${file} ${args.join(' ')}`);
    if (args[0] === '--version') return 'gh version 2.105.0\n';
    if (file === 'git') return 'https://github.com/example/Hufu.git\n';
    return args.includes('POST') ? '{"number":11,"state":"open"}' : '[]';
  }) as unknown as typeof execFileSync;
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'upsert', undefined, exec);
  const posts = calls.filter((c) => c.includes('POST'));
  assert.equal(posts.length, 2, `每个绑定战役只建自己的 Issue: ${posts.join(' | ')}`);
  assert.ok(posts.some((c) => c.includes('milestone=7') && c.includes('[T-A]')), posts.join(' | '));
  assert.ok(posts.some((c) => c.includes('milestone=9') && c.includes('[T-B]')), posts.join(' | '));
  for (const stray of ['T-LOOSE', 'T-LOCAL']) assert.equal(calls.some((c) => c.includes(stray)), false, `${stray} 不得被写进任何 Milestone`);
  const mark = calls.length;
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'upsert', [], exec);
  assert.equal(calls.length, mark, '空成员列表必须零次远端写');
  store.putTicket(ticket('T-A2', 'queued', { campaign_id: 'C-A' }));
  trackerSync.syncBoundTrackerIssuesBestEffort(store, '/gh', cfg, 'upsert', [store.getTicket('T-A2')!], exec);
  const fresh = calls.slice(mark);
  assert.ok(fresh.some((c) => c.includes('POST') && c.includes('milestone=7') && c.includes('[T-A2]')), fresh.join(' | '));
  assert.equal(fresh.some((c) => c.includes('milestone=9') || c.includes('T-B')), false, 'A 战役的票绝不能写进 B 战役的 Milestone');
});

test('ready tickets check immediately, claim successful publication and retry transient failures after authorization fallback', async (t) => {
  const { dir, git, write } = trackerRepo(t);
  git('remote', 'add', 'origin', 'https://github.com/example/Hufu.git');
  write('user.json', { workflow: { auto_publish_mr: true } });
  const c = openCtx(dir, 'test');
  try {
    assert.equal(c.engine.project, github.project, 'merge gates must use the same origin project as MR publication');
    const url = 'https://github.com/example/Hufu/pull/42';
    const findCalls: string[] = [], publishCalls: string[] = [];
    const good = ticket('T-good', 'queued'), denied = ticket('T-denied', 'ready_to_merge');
    c.adapter.findMrByBranch = async (_project, branch) => { findCalls.push(branch); return null; };
    c.adapter.publishMr = async (_host, _worktree, project, branch, target, expected, title, body, guard) => {
      publishCalls.push(branch);
      assert.deepEqual([project, target, expected, c.store.db.isTransaction, guard?.()], [github.project, 'main', reviewedSha, false, true]);
      assert.match(title, /^\[T-(good|denied)\]/);
      assert.match(body, /^Hufu ticket /);
      return branch === denied.branch ? { ok: false, code: 'push_auth', guidance: 'git push, then hufu_bind_mr' } : { ok: true, iid: 42, url };
    };
    c.adapter.probeTracker = async () => ({ schema_version: 1, project: github.project, kind: 'github', iid: 42, url, state: 'opened', source_sha: reviewedSha, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null, source_branch: good.branch, target_branch: 'main' });
    const events: string[] = [];
    const hooks = { bindMr: mrAutopublish.bindMr, expired: () => false, skipAuditDedup: (_c: typeof c, _id: string, _rev: number, event: string, reason: string) => { events.push(`${event}/${reason}`); return true; } };
    const injection = setCampaign(c, { plan: { goal: 'Ship', workflow: { auto_publish_mr: true } } }, { mutated: false });
    assert.ok('isError' in injection && injection.isError);
    assert.equal(snapshot(c).workflow?.auto_publish_mr, true);
    c.store.putTicket(good);
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), false);
    c.store.saveTicket({ ...good, state: 'ready_to_merge' });
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.equal(c.store.getTicket(good.id)?.mr_iid, 42);
    assert.deepEqual(findCalls, [good.branch, good.branch]);
    assert.ok(c.store.why(good.id).some((entry) => entry.event_type === 'auto_publish_mr' && entry.summary === '#42'));
    c.store.putTicket(denied);
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.equal(c.store.getTicket(denied.id)?.state, 'ready_to_merge');
    assert.equal(c.store.getTicket(denied.id)?.mr_iid, null);
    c.mrLookupAt?.clear();
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.deepEqual(publishCalls, [good.branch, denied.branch, denied.branch]);
    const deniedAudit = 'auto_publish_skip/push_auth exit_code=null: push_auth · git push, then hufu_bind_mr';
    assert.deepEqual(events, [deniedAudit, deniedAudit]);
  } finally { c.store.db.close(); }
});

test('an explicit backend cannot publish to a project inferred from the opposite platform', async (t) => {
  const { dir, git, write } = trackerRepo(t);
  git('remote', 'add', 'origin', 'https://github.com/example/Hufu.git');
  write('user.json', { active_profile: 'preferred', profiles: { preferred: { tracker: { kind: 'gitlab' }, workflow: { auto_publish_mr: true } } } });
  const c = openCtx(dir, 'test');
  try {
    c.store.putTicket(ticket('T-1', 'ready_to_merge'));
    assert.equal(c.cfg.tracker.kind, 'gitlab');
    assert.equal(c.detectedTracker.kind, 'github');
    let lookups = 0, publishes = 0;
    c.adapter.findMrByBranch = async () => { lookups++; return null; };
    c.adapter.publishMr = async () => { publishes++; return { ok: false }; };
    const changed = await mrAutopublish.reconcileReadyTicketMrs(c, { bindMr: mrAutopublish.bindMr, expired: () => false, skipAuditDedup: () => false });
    assert.equal(changed, false);
    assert.deepEqual([lookups, publishes, c.engine.project], [0, 0, '']);
  } finally { c.store.db.close(); }
});

test('a configured project keeps its path while origin resolves the auto backend and API host', () => {
  const host = 'github.example.com', endpoint = 'repos/example/Hufu/milestones?state=all';
  const { exec, done } = cliFixture([
    [['git', ['-C', '/enterprise', 'remote', 'get-url', 'origin']], `git@${host}:example/Other.git\n`],
    [['gh', ['--version']], 'gh version 2.105.0\n'],
    [['gh', ['api', endpoint, '--paginate', '--slurp', '--hostname', host]], '[[{"title":"C1","number":4}]]'],
    [['gh', ['label', 'create', 'stream:core', '--repo', `${host}/example/Hufu`, '--color', '1D76DB', '--description', 'Core', '--force']], ''],
  ]);
  const detected = detectRepoTracker('/enterprise', config({ project: 'example/Hufu' }), exec);
  assert.deepEqual(detected, github);
  assert.equal(syncPlanTracker(detected, plan, exec).milestone_number, 4);
  done();
});

test('an explicit GitHub project and backend still pin the API and labels to the origin host', () => {
  const host = 'github.example.com';
  const { exec, done } = cliFixture([
    [['gh', ['--version']], 'gh version 2.105.0\n'],
    [['git', ['-C', '/enterprise', 'remote', 'get-url', 'origin']], `git@${host}:example/Hufu.git\n`],
    [['gh', ['api', 'repos/example/Hufu/milestones?state=all', '--paginate', '--slurp', '--hostname', host]], '[[{"title":"C1","number":4}]]'],
    [['gh', ['label', 'create', 'stream:core', '--repo', `${host}/example/Hufu`, '--color', '1D76DB', '--description', 'Core', '--force']], ''],
  ]);
  const detected = detectRepoTracker('/enterprise', config({ project: 'example/Hufu', kind: 'github' }), exec);
  assert.deepEqual(detected, github);
  assert.equal(syncPlanTracker(detected, plan, exec).milestone_number, 4);
  done();
});

test('self-hosted GitLab Issue sync preserves the web origin protocol and port', () => {
  const host = 'gitlab.example.test:8080', project = 'group/sub/repo', root = `http://${host}/${project}`;
  const { exec, done } = cliFixture([
    [['git', ['-C', '/enterprise', 'remote', 'get-url', 'origin']], `${root}.git\n`],
    [['glab', ['--version']], 'glab 1.85.0\n'],
    [['glab', ['api', `projects/${encodeURIComponent(project)}/issues?milestone=First%20release&state=all&per_page=100`, '--paginate', '--hostname', host]], '[]'],
    [['glab', ['issue', 'create', '-R', root, '-t', '[T-1] Ship change', '-d', 'Hufu ticket `T-1` · stream `core`', '-m', 'First release', '-y']], `${root}/-/issues/34\n`],
  ]);
  const detected = detectRepoTracker('/enterprise', config(), exec);
  const binding = { mode: 'bound_plan', milestone: 'First release' } as const;
  assert.deepEqual(trackerSync.syncTrackerTickets(detected, binding, [ticket('T-1', 'queued', { stream_id: 'core' })], exec), { created: ['T-1'], closed: [] });
  done();
});

test('GitHub reuses an existing milestone from later pages and synchronizes its stream labels', () => {
  const url = 'https://github.com/example/Hufu/milestone/7';
  const { exec, done } = cliFixture([
    [['gh', ['api', 'repos/example/Hufu/milestones?state=all', '--paginate', '--slurp']], JSON.stringify([[{ title: 'Other', number: 3 }], [{ title: 'Roadmap', number: 7, html_url: url }]])],
    [['gh', ['label', 'create', 'stream:core', '--repo', 'example/Hufu', '--color', '1D76DB', '--description', 'Core', '--force']], ''],
  ]);
  const result = syncPlanTracker(github, { ...plan, milestone: 'Fallback', tracker_binding: { mode: 'bound_mr', milestone: 'Roadmap' } }, exec);
  assert.deepEqual({ ...result, synced_at: undefined }, { mode: 'bound_mr', kind: 'github', project: 'example/Hufu', milestone: 'Roadmap', milestone_number: 7, milestone_url: url, labels: ['stream:core'], synced_at: undefined });
  assert.ok(Number.isFinite(Date.parse(result.synced_at!)));
  done();
});

test('GitHub creates a missing milestone and all stream labels', () => {
  const ms = 'repos/example/Hufu/milestones';
  const { exec, done } = cliFixture([
    [['gh', ['api', `${ms}?state=all`, '--paginate', '--slurp']], '[[]]'],
    [['gh', ['api', '-X', 'POST', ms, '-f', 'title=C1', '-f', 'description=Ship C1']], '{"title":"C1","number":8,"html_url":"https://github.com/example/Hufu/milestone/8"}'],
    [['gh', ['label', 'create', 'stream:core', '--repo', 'example/Hufu', '--color', '1D76DB', '--description', 'Core', '--force']], ''],
    [['gh', ['label', 'create', 'stream:docs', '--repo', 'example/Hufu', '--color', '1D76DB', '--description', 'Docs', '--force']], ''],
  ]);
  const result = syncPlanTracker(github, { ...plan, streams: [...plan.streams!, { id: 'docs', label: 'Docs' }] }, exec);
  assert.equal(result.milestone_number, 8);
  assert.deepEqual(result.labels, ['stream:core', 'stream:docs']);
  done();
});

test('GitLab creates a milestone once and treats an existing project label as success on retry', () => {
  const project = 'projects/group%2Fsub%2Frepo';
  const url = 'https://gitlab.com/group/sub/repo/-/milestones/5';
  const milestone = JSON.stringify({ title: 'M1', iid: 5, id: 12044, web_url: url });
  const list: Call = ['glab', ['api', `${project}/milestones`, '--paginate']];
  const label: Call = ['glab', ['api', '-X', 'POST', `${project}/labels`, '-f', 'name=stream:core', '-f', 'color=#1D76DB', '-f', 'description=Core']];
  const conflict = Object.assign(new Error('exit 1'), { stderr: 'glab: Label already exists (HTTP 409)' });
  const { exec, done } = cliFixture([
    [list, '[]'],
    [['glab', ['api', '-X', 'POST', `${project}/milestones`, '-f', 'title=M1', '-f', 'description=Ship C1']], milestone],
    [label, '{"name":"stream:core"}'],
    [list, `[${milestone}]`],
    [label, conflict],
  ]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = syncPlanTracker(gitlab, { ...plan, milestone: 'M1' }, exec);
    assert.equal(result.milestone_number, 5);
    assert.equal(result.milestone_url, url);
    assert.deepEqual(result.labels, ['stream:core']);
  }
  done();
});

test('local and unset bindings are side-effect free and unsafe remote projects are rejected', () => {
  const noExec = () => assert.fail('unexpected tracker command');
  const local = { ...github, kind: 'local' as const, cli: 'git' };
  for (const result of [
    syncPlanTracker(github, { ...plan, tracker_binding: { mode: 'local_only' } }, noExec),
    syncPlanTracker(github, { ...plan, tracker_binding: null }, noExec),
    syncPlanTracker(local, plan, noExec),
  ]) assert.equal(result.mode, 'local_only');
  assert.throws(() => syncPlanTracker({ ...github, project: 'example/--hostname=evil' }, plan, noExec), /invalid_tracker_project/);
});

test('today counts local midnight, includes either dispatch timestamp once and sums known tokens', (t) => {
  const store = new HufuStore(':memory:');
  t.after(() => store.db.close());
  const midnight = new Date(2026, 2, 8), tomorrow = new Date(2026, 2, 9);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 2, 8, 12) });
  const start = midnight.toISOString(), yesterday = new Date(midnight.getTime() - 1).toISOString(), end = tomorrow.toISOString();
  const dispatch = (id: string, created_at: string, finished_at: string | null, input_tokens: number | null, output_tokens: number | null): DispatchRecord => ({
    dispatch_id: id, ticket_id: 'T1', revision: 1, role: 'impl', executor: 'coder', family: 'coder', host: 'local',
    state: finished_at ? 'pass' : 'running', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null,
    receipt_path: 'fixture.json', created_at, finished_at, input_tokens, output_tokens,
  });
  const tickets = [
    { state: 'merged', updated_at: start }, { state: 'merged', updated_at: yesterday },
    { state: 'merged', updated_at: end }, { state: 'ready_to_merge', updated_at: start },
  ] as TicketRecord[];
  store.insertDispatch(dispatch('both-today', start, start, 20, 8));
  store.insertDispatch(dispatch('finished-today', yesterday, start, 3, 12));
  store.insertDispatch(dispatch('created-today', start, null, null, null));
  store.insertDispatch(dispatch('yesterday', yesterday, yesterday, 100, 200));
  store.insertDispatch(dispatch('tomorrow', end, null, 100, 200));
  assert.deepEqual(bulletin.computeTodayWorkload(store, tickets), { merged_tickets: 1, dispatches: 3, input_tokens: 23, output_tokens: 20 });
});

test('campaign prompts for remote binding and still uses local merge semantics', (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-tracker-')));
  const allowedDir = fs.realpathSync.native(os.tmpdir()) + path.sep;
  assert.ok(path.resolve(dir).startsWith(allowedDir));
  let ctx: ReturnType<typeof openCtx> | undefined;
  t.after(() => {
    ctx?.store.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const env = { HUFU_DB_PATH: '', HUFU_TRACKER_PROJECT: '', HUFU_USER_CONFIG: path.join(dir, 'user.json') };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  fs.writeFileSync(env.HUFU_USER_CONFIG, JSON.stringify({ tracker: { kind: 'local' } }));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { shell: false, windowsHide: true, stdio: 'pipe' });
  git('init', '--quiet');
  git('remote', 'add', 'origin', 'https://github.com/example/Hufu.git');
  const c = ctx = openCtx(dir, 'test');
  const flag = { mutated: false };
  const result = setCampaign(c, { plan: { goal: 'Ship C1' } }, flag);
  const data = JSON.parse(result.content[0]!.text);
  assert.equal(data.binding_prompt_hint, '检测到远端仓库 github:example/Hufu，开跑前请向用户显性确认绑定模式（bound_plan / bound_mr / local_only）');
  const board = snapshot(c);
  assert.equal(board.detected_tracker.kind, 'github');
  assert.equal(c.project, 'example/Hufu');
  assert.equal(board.tracker_kind, 'local');
  assert.deepEqual(board.today_workload, { merged_tickets: 0, dispatches: 0, input_tokens: 0, output_tokens: 0 });
  const invalid = setCampaign(c, { plan: { ...plan, tracker_binding: { mode: 'other' } }, sync_remote: true }, { mutated: false });
  assert.equal(invalid.content[0]!.text, 'invalid_tracker_binding');
  const mismatch = setCampaign(c, { plan: { ...plan, tracker_binding: { mode: 'bound_plan', kind: 'gitlab' } }, sync_remote: true }, { mutated: false });
  assert.equal(mismatch.content[0]!.text, 'tracker_binding_target_mismatch');
  assert.deepEqual(c.store.getMetaJson('campaign_plan'), { goal: 'Ship C1' });
  const local = setCampaign(c, { plan: { ...plan, tracker_binding: { mode: 'local_only' } }, sync_remote: true }, flag);
  assert.equal(JSON.parse(local.content[0]!.text).binding_prompt_hint, undefined);
  assert.equal(flag.mutated, true);
  writeStateMd(c);
  assert.match(fs.readFileSync(path.join(dir, '.hufu', 'STATE.md'), 'utf8'), /- 远端绑定: local_only/);
  git('remote', 'set-url', 'origin', '../local.git');
  const fallback = setCampaign(c, { plan, sync_remote: true }, flag);
  assert.equal(JSON.parse(fallback.content[0]!.text).plan.tracker_binding.mode, 'local_only');
  assert.equal(c.store.getMetaJson<CampaignPlan>('campaign_plan')?.tracker_binding?.kind, 'local');
});

const behindSha = 'c'.repeat(40);
const boundTicket = (id: string, iid: number) => ticket(id, 'ready_to_merge', { mr_iid: iid, mr_url: `https://github.com/example/Hufu/pull/${iid}` });
/** 与 mcp-reconcile 同义的审计钩子：同 (事件, 原因, 版本) 只落一次。 */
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
async function catchUpFixture(t: TestContext, workflow: Record<string, unknown>, run: (f: { c: ReturnType<typeof openCtx>; pushes: string[]; hooks: ReturnType<typeof auditingHooks>; setOutcome: (next: { ok: true; sync: 'fast_forward' } | { ok: false; code: string; error?: string }) => void; remoteHeads: Map<number, string>; sourceOf: Map<number, Partial<TrackerProbe>>; pushed: Set<string> }) => Promise<void>, config: object = {}) {
  const { dir, git, write } = trackerRepo(t);
  git('remote', 'add', 'origin', 'https://github.com/example/Hufu.git');
  write('user.json', { workflow, ...config });
  const c = openCtx(dir, 'test');
  try {
    const pushes: string[] = [];
    let outcome: { ok: true; sync: 'fast_forward' } | { ok: false; code: string; error?: string } = { ok: true, sync: 'fast_forward' };
    // 远端 MR 头：#8 已对齐 reviewed 提交，其余落后；成功的补推会把该分支的 MR 头推到 reviewed 提交。
    const remoteHeads = new Map<number, string>([[8, reviewedSha]]);
    // 绑定 MR 的源分支 / fork 标识：默认与同名票据分支一致，各用例按需覆盖。
    const sourceOf = new Map<number, Partial<TrackerProbe>>([7, 8, 9].map((iid) => { const name = { 7: 'behind', 8: 'aligned', 9: 'diverged' }[iid]!; return [iid, { source_branch: `hufu/T-${name}` }]; }));
    const pushed = new Set<string>();
    c.adapter.probeTracker = async (_project: string, iid: number) => ({
      schema_version: 1, project: github.project, kind: 'github', iid, url: `https://github.com/${github.project}/pull/${iid}`, forked: false,
      state: 'opened', source_sha: [...pushed].includes(sourceOf.get(iid)?.source_branch ?? '') ? reviewedSha : (remoteHeads.get(iid) ?? behindSha), result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null,
      target_branch: 'main', ...sourceOf.get(iid),
    });
    // pushMrBranch 由 TrackerOps 提供（RunnerAdapter 接口之外），这里只替换实现。
    Object.assign(c.adapter, { pushMrBranch: async (_host: string, _worktree: string, branch: string, sha: string, guard?: () => boolean) => { pushes.push(`${branch}@${sha.slice(0, 8)}:${guard?.()}`); if (outcome.ok) pushed.add(branch); return outcome; } });
    await run({ c, pushes, hooks: auditingHooks(c), setOutcome: (next) => { outcome = next; }, remoteHeads, sourceOf, pushed });
  } finally { c.store.db.close(); }
}

test('a bound MR behind the reviewed SHA is fast-forwarded once under auto_publish_mr; an aligned MR is left alone and divergence parks the ticket', async (t) => {
  await catchUpFixture(t, { auto_publish_mr: true, auto_merge: true }, async ({ c, pushes, hooks, setOutcome }) => {
    c.store.putTicket(boundTicket('T-aligned', 8));
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), false);
    assert.deepEqual(pushes, []);
    c.store.putTicket(boundTicket('T-behind', 7));
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), false);
    assert.deepEqual(pushes, ['hufu/T-behind@aaaaaaaa:true']);
    assert.ok(c.store.why('T-behind').some((e) => e.event_type === 'auto_publish_mr' && e.summary === 'catch-up #7 fast_forward cccccccc->aaaaaaaa'));
    assert.equal(c.store.getTicket('T-behind')?.state, 'ready_to_merge');
    setOutcome({ ok: false, code: 'diverged', error: 'remote branch is not an ancestor' });
    c.store.putTicket(boundTicket('T-diverged', 9));
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), false);
    assert.equal(pushes.length, 2);
    assert.ok(c.store.why('T-diverged').some((e) => e.event_type === 'auto_publish_skip' && e.summary === 'diverged: remote branch is not an ancestor'));
    assert.equal(c.store.getTicket('T-diverged')?.state, 'ready_to_merge');
  });
});

test('auto_merge alone never grants push permission to a lagging MR', async (t) => {
  await catchUpFixture(t, { auto_merge: true }, async ({ c, pushes, hooks }) => {
    c.store.putTicket(boundTicket('T-behind', 7));
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.deepEqual(pushes, []);
    assert.ok(c.store.why('T-behind').some((e) => e.event_type === 'auto_publish_skip' && e.summary === 'behind_mr: auto_publish_mr is not authorized'));
    assert.equal(c.store.getTicket('T-behind')?.state, 'ready_to_merge');
  });
});

test('a transient catch-up failure releases its claim and the same reviewed SHA is retried once the worktree is clean', async (t) => {
  await catchUpFixture(t, { auto_publish_mr: true }, async ({ c, pushes, hooks, setOutcome, sourceOf }) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    sourceOf.set(7, { source_branch: 'hufu/T-flaky' });
    c.store.putTicket(boundTicket('T-flaky', 7));
    setOutcome({ ok: false, code: 'dirty', error: 'worktree is not clean' });
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.equal(pushes.length, 1);
    assert.ok(c.store.why('T-flaky').some((e) => e.event_type === 'auto_publish_skip' && e.summary === 'dirty: worktree is not clean'));
    assert.equal(c.store.getTicket('T-flaky')?.state, 'ready_to_merge');
    // 轮询节流窗口内不重复探测；窗口过后条件恢复即重试。
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), false);
    assert.equal(pushes.length, 1);
    setOutcome({ ok: true, sync: 'fast_forward' });
    t.mock.timers.tick(31_000);
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.deepEqual(pushes, ['hufu/T-flaky@aaaaaaaa:true', 'hufu/T-flaky@aaaaaaaa:true']);
    assert.ok(c.store.why('T-flaky').some((e) => e.event_type === 'auto_publish_mr' && e.summary === 'catch-up #7 fast_forward cccccccc->aaaaaaaa'));
    // 成功后同一提交不再触碰远端。
    t.mock.timers.tick(31_000);
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), false);
    assert.equal(pushes.length, 2);
  });
});

test('a push that leaves the bound MR behind is never recorded as a catch-up or a permanent skip', async (t) => {
  await catchUpFixture(t, { auto_publish_mr: true }, async ({ c, pushes, hooks, pushed }) => {
    c.store.putTicket(boundTicket('T-lag', 7));
    // git push 回执成功，但 tracker 侧 MR 源提交没有跟上。
    t.mock.method(c.adapter, 'probeTracker', async (_project: string, iid: number) => ({ schema_version: 1, project: github.project, kind: 'github', iid, url: `https://github.com/${github.project}/pull/${iid}`, forked: false, state: 'opened', source_sha: behindSha, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null, source_branch: 'hufu/T-lag', target_branch: 'main' }));
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), false);
    assert.equal(pushes.length, 1);
    assert.equal(c.store.why('T-lag').some((e) => e.event_type === 'auto_publish_mr'), false);
    assert.equal(c.store.why('T-lag').some((e) => e.event_type === 'auto_publish_skip' && e.summary === 'catchup_unconfirmed: #7 source cccccccc != reviewed'), false);
    assert.equal(pushed.size, 1);
  });
});

test('a lagging MR is pushed only when it really sources from the ticket branch on the origin project', async (t) => {
  await catchUpFixture(t, { auto_publish_mr: true }, async ({ c, pushes, hooks, sourceOf }) => {
    sourceOf.set(11, { source_branch: 'hufu/someone-else' });
    sourceOf.set(12, { source_branch: null });
    sourceOf.set(13, { forked: true, source_project: 'someone/Hufu', source_branch: 'hufu/T-fork' });
    const cases: Array<[string, number, string]> = [
      ['T-other-branch', 11, 'source_branch_mismatch: hufu/someone-else'],
      ['T-no-branch', 12, 'source_branch_unknown'],
      ['T-fork', 13, 'fork_source'],
    ];
    for (const [id, iid] of cases) c.store.putTicket(boundTicket(id, iid));
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.deepEqual(pushes, [], 'no push may update origin for an MR it does not belong to');
    for (const [id, , reason] of cases) {
      assert.ok(c.store.why(id).some((e) => e.event_type === 'auto_publish_skip' && e.summary === `behind_mr: ${reason}`), id);
      assert.equal(c.store.getTicket(id)!.state, 'ready_to_merge');
    }
  });
});

test('a lagging MR is pushed only when the worktree origin really is the repository the MR lives in', async (t) => {
  // 票据项目指向上游而 origin 是个人 fork：同名分支的上游 MR 落后，推 fork 不会让 MR 前进，所以一下都不能推。
  const upstream = { tracker: { kind: 'github', project: 'upstream/Hufu' } };
  let sourceSha = behindSha;
  const probe = async (_project: string, iid: number) => ({ schema_version: 1, project: 'upstream/Hufu', kind: 'github', iid, url: `https://github.com/upstream/Hufu/pull/${iid}`, forked: false, source_branch: 'hufu/T-upstream', state: 'opened', source_sha: sourceSha, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null, target_branch: 'main' });
  await catchUpFixture(t, { auto_publish_mr: true }, async ({ c, pushes, hooks }) => {
    t.mock.method(c.adapter, 'probeTracker', probe);
    c.store.putTicket(boundTicket('T-upstream', 14));
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.deepEqual(pushes, [], 'no push may update the personal fork for an MR that lives upstream');
    assert.ok(c.store.why('T-upstream').some((e) => e.event_type === 'auto_publish_skip' && e.summary === 'behind_mr: origin_project_mismatch: example/Hufu'));
    assert.equal(c.store.getTicket('T-upstream')?.state, 'ready_to_merge');
  }, upstream);
  // origin 就是 MR 所在仓库（scp 写法、主机名前缀不同）时放行补推。
  await catchUpFixture(t, { auto_publish_mr: true }, async ({ c, pushes, hooks }) => {
    execFileSync('git', ['-C', c.cwd, 'remote', 'set-url', 'origin', 'git@www.github.com:upstream/Hufu.git'], { shell: false, windowsHide: true, stdio: 'ignore' });
    t.mock.method(c.adapter, 'probeTracker', probe);
    Object.assign(c.adapter, { pushMrBranch: async (_h: string, _w: string, branch: string, sha: string, guard?: () => boolean) => { pushes.push(`${branch}@${sha.slice(0, 8)}:${guard?.()}`); sourceSha = sha; return { ok: true, sync: 'fast_forward' }; } });
    c.store.putTicket(boundTicket('T-upstream', 14));
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.deepEqual(pushes, ['hufu/T-upstream@aaaaaaaa:true']);
    assert.ok(c.store.why('T-upstream').some((e) => e.event_type === 'auto_publish_mr' && e.summary === 'catch-up #14 fast_forward cccccccc->aaaaaaaa'));
  }, upstream);
});

test('a lagging MR on a remote-host worktree is not pushed: its origin cannot be verified from here', async (t) => {
  await catchUpFixture(t, { auto_publish_mr: true }, async ({ c, pushes, hooks, sourceOf }) => {
    sourceOf.set(14, { source_branch: 'hufu/T-remote' });
    c.store.putTicket({ ...boundTicket('T-remote', 14), host: 'ssh-box', worktree: '/srv/wt/T-remote' });
    assert.equal(await mrAutopublish.reconcileReadyTicketMrs(c, hooks), true);
    assert.deepEqual(pushes, []);
    assert.ok(c.store.why('T-remote').some((e) => e.event_type === 'auto_publish_skip' && e.summary === 'behind_mr: push_target_unverified'));
  });
});

test('catch-up target check fails closed on unknown fork state, unparseable MR url, host and project mismatch', () => {
  const origin = { host: 'gitlab.example.com', project: 'grp/proj' }, ok = { url: 'https://gitlab.example.com/grp/proj/-/merge_requests/7', forked: false };
  assert.equal(trackerSync.catchUpTargetError(ok, origin, 'grp/proj'), '');
  assert.equal(trackerSync.catchUpTargetError({ ...ok, url: 'https://www.gitlab.example.com/grp/proj/-/merge_requests/7' }, origin, 'grp/proj'), '');
  assert.equal(trackerSync.catchUpTargetError({ ...ok, forked: undefined }, origin, 'grp/proj'), 'fork_source_unknown');
  assert.equal(trackerSync.catchUpTargetError({ ...ok, forked: true }, origin, 'grp/proj'), 'fork_source');
  assert.equal(trackerSync.catchUpTargetError({ ...ok, url: '' }, origin, 'grp/proj'), 'mr_url_unknown');
  assert.equal(trackerSync.catchUpTargetError({ ...ok, url: 'https://gitlab.example.com/grp/fork/-/merge_requests/7' }, origin, 'grp/proj'), 'mr_project_mismatch: grp/fork');
  assert.equal(trackerSync.catchUpTargetError(ok, origin, 'other/proj'), 'origin_project_mismatch: grp/proj');
  assert.equal(trackerSync.catchUpTargetError({ ...ok, url: 'https://gitlab.example.cn/grp/proj/-/merge_requests/7' }, origin, 'grp/proj'), 'mr_host_mismatch: gitlab.example.cn');
  assert.equal(trackerSync.catchUpTargetError(ok, { host: '', project: '' }, 'grp/proj'), 'origin_project_mismatch: unknown');
});

test('builtin Orca telemetry starts only on an explicit telemetry.command === "builtin"', async (t) => {
  const cases = [
    { name: 'unset', telemetry: undefined as Record<string, unknown> | undefined, started: 0, mode: 'off' },
    { name: 'builtin', telemetry: { command: 'builtin' }, started: 1, mode: 'gate' },
    { name: 'builtin but mode off', telemetry: { command: 'builtin', mode: 'off' }, started: 0, mode: 'off' },
  ];
  for (const tc of cases) {
    await t.test(tc.name, async (t) => {
      const { dir, git, write } = trackerRepo(t);
      git('remote', 'add', 'origin', 'https://github.com/example/Hufu.git');
      write('user.json', tc.telemetry ? { telemetry: tc.telemetry } : {});
      const c = openCtx(dir, 'test');
      try {
        let started = 0;
        c.builtinTelemetry = async () => { started += 1; return { source: 'builtin-orca', stale: false, checked_at: new Date().toISOString(), pools: {} }; };
        assert.equal(snapshot(c).telemetry ?? null, null, 'a poll never waits for telemetry');
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(started, tc.started);
        assert.equal(snapshot(c).telemetry?.source ?? null, tc.started ? 'builtin-orca' : null);
        assert.equal(c.cfg.telemetry?.mode ?? 'off', tc.mode);
      } finally { c.store.db.close(); }
    });
  }
});

test('the snapshot carries golden slots, read-only capsule digests and the folded STATE.md summary', (t) => {
  const { dir, write } = trackerRepo(t);
  write('user.json', {});
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-capsule-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const restore = () => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
  for (const key of Object.keys(saved)) process.env[key] = home;
  const c = openCtx(dir, 'test');
  type Snap = ReturnType<typeof snapshot> & { slots: Array<{ id: string }>; capsules: Array<Record<string, unknown>>; state_doc: { lines: string[]; version: number; truncated: boolean } | null };
  try {
    let snap = snapshot(c) as Snap;
    assert.deepEqual(snap.slots.map((s) => s.id), ['std-feature-dual', 'safe-refactor-guard', 'parallel-test-fill', 'triage-race-3x']);
    assert.deepEqual(snap.capsules, [], 'a missing capsule directory must not block the poll');
    assert.equal(snap.state_doc, null);
    c.store.putTicket(ticket('T-1', 'queued'));
    writeStateMd(c);
    snap = snapshot(c) as Snap;
    assert.equal(snap.state_doc?.truncated, false);
    assert.ok(snap.state_doc!.lines.some((line) => line.startsWith('- 待拍板:')), JSON.stringify(snap.state_doc!.lines));
    assert.deepEqual(snap.state_doc!.lines.filter((line) => line.startsWith('<!--')), [], 'the hook cursor comment stays out of the summary');
    assert.ok(Number.isInteger(snap.state_doc!.version));
    const capsules = path.join(home, '.hufu', 'capsules');
    fs.mkdirSync(capsules, { recursive: true });
    fs.writeFileSync(path.join(capsules, 'attestation-key.json'), JSON.stringify({ key_id: 'secret-key', private_key: 'pem' }));
    fs.writeFileSync(path.join(capsules, 'cap-a.json'), JSON.stringify({
      schema_version: 1, capsule_id: 'cap-a', scope: 'orchestrator', status: 'active', stack_bucket: 'orchestrator',
      match: { engines: [], platforms: [], file_globs: [], error_regex: '', excludes: [] },
      patch: { coder_hint: 'keep waves small ghp_' + 'x'.repeat(36), reviewer_rule: '', verify_guard_regex: '' },
      fitness: { confidence: 0.9, verified_saves: 2, false_alarms: 0, last_verified_at: new Date().toISOString(), dep_major: null },
      provenance_chain: [],
    }));
    fs.writeFileSync(path.join(capsules, 'broken.json'), '{not json');
    fs.writeFileSync(path.join(capsules, 'notes.txt'), 'ignored');
    snap = snapshot(c) as Snap;
    assert.equal(snap.capsules.length, 1);
    assert.equal(snap.capsules[0]!.capsule_id, 'cap-a');
    assert.match(String(snap.capsules[0]!.summary), /^keep waves small/);
    assert.doesNotMatch(JSON.stringify(snap.capsules), /ghp_|attestation-key/);
    assert.equal(Number(snap.capsules[0]!.bytes) > 0, true);
  } finally { restore(); c.store.db.close(); }
});

test('submit accepts ticket timeout_seconds and a wave slot, rejects malformed values and merges slot rules into tips', async (t) => {
  const { dir, git, write } = trackerRepo(t);
  write('user.json', { runner: { admission: { enabled: false } } });
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-qm', 'fixture');
  const c = openCtx(dir, 'test');
  const flag = { mutated: false };
  const isErr = (res: unknown) => Boolean((res as { isError?: boolean }).isError);
  try {
    for (const timeout_seconds of [10, 'abc', 0, -60, true]) {
      assert.equal(isErr(await runSubmitTicket(c, { id: 'T-BAD', title: 'bad', timeout_seconds }, flag)), true, String(timeout_seconds));
    }
    assert.equal(c.store.getTicket('T-BAD'), undefined);
    const single = await runSubmitTicket(c, { id: 'T-TIMEOUT', title: 'timed', timeout_seconds: 1800, slot: 'std-feature-dual', allowed_files: ['src/a.ts'] }, flag);
    assert.equal(isErr(single), false);
    assert.equal(c.store.getTicket('T-TIMEOUT')?.timeout_seconds, 1800);
    assert.match(c.store.getTicket('T-TIMEOUT')?.tips ?? '', /slot_port: 3100/);
    assert.match(c.store.getTicket('T-TIMEOUT')?.tips ?? '', /allowed_files 必须显式声明/);
    assert.equal(isErr(await runSubmitWave(c, { kick: false, slot: 'nope', tickets: [{ id: 'W-X', title: 'x' }] }, flag)), true);
    assert.equal(c.store.getTicket('W-X'), undefined);
    const wave = await runSubmitWave(c, { kick: false, slot: 'std-feature-dual', tickets: [
      { id: 'W-A', title: 'a', allowed_files: ['src/a.ts'], timeout_seconds: '900' },
      { id: 'W-B', title: 'b', allowed_files: ['src/b.ts'], timeout_seconds: 2400, depends_on: ['W-A'] },
    ] }, flag);
    assert.equal(isErr(wave), false);
    assert.deepEqual([c.store.getTicket('W-A')?.timeout_seconds, c.store.getTicket('W-B')?.timeout_seconds], [900, 2400]);
    const view = (wave as unknown as { structuredContent: { slot: Record<string, unknown> } }).structuredContent.slot;
    assert.deepEqual([view.id, view.ports, view.waves], ['std-feature-dual', { 'W-A': 3100, 'W-B': 3110 }, [{ index: 1, task_ids: ['W-A'] }, { index: 2, task_ids: ['W-B'] }]]);
    assert.match(c.store.getTicket('W-B')?.tips ?? '', /slot_port: 3110/);
    assert.equal(c.store.getTicket('W-B')?.wave, 1, 'the slot plan never rewrites the declared campaign wave');
  } finally { c.store.db.close(); }
});

test('review group mode defaults to serial and accepts context_only', (t) => {
  const { dir, write } = trackerRepo(t);
  const mode = () => loadConfigWithSig(dir).cfg.workflow?.review_group_mode;
  assert.equal(mode(), 'serial');
  write('user.json', { workflow: { review_group_mode: 'context_only' } });
  assert.equal(mode(), 'context_only');
  write('user.json', { workflow: { review_group_mode: 'unknown' } });
  assert.equal(mode(), 'serial');
});
