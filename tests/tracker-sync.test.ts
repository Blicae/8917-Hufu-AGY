import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as bulletin from '../src/mcp-bulletin.ts';
import { openCtx, setCampaign, snapshot, writeStateMd } from '../src/mcp-snapshot.ts';
import { HufuStore } from '../src/store.ts';
import { detectRepoTracker, syncPlanTracker } from '../src/tracker-sync.ts';
import type { CampaignPlan, DetectedTracker, DispatchRecord, HufuConfig, TicketRecord } from '../src/types.ts';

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-tracker-'));
  const allowedDir = path.resolve(os.tmpdir()) + path.sep;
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
