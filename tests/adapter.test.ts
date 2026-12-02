import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as trackerModule from '../src/adapter-tracker.ts';
import * as adapterModule from '../src/adapter.ts';
import { CODEX_REVIEW_ARGS_POSIX, CODEX_REVIEW_ARGS_WINDOWS, codexReviewArgs, commandMarksFor, createAdapter, defaultExec, defaultProbePid, dispatchCommandMark, judgeMarkedLiveness, parseGhPrOutput, parseGlabMrOutput, procStateOf, withDefaultCodexReview, type RunnerExec } from '../src/adapter.ts';
import { HufuEngine } from '../src/engine.ts';
import { HufuStore } from '../src/store.ts';
import type { HufuConfig, RunnerAdapter, TicketRecord, WorktreeInspection } from '../src/types.ts';
import type { VerifyPatchCall } from '../src/verify-gate.ts';

const HEAD = 'b'.repeat(40);
const BASE = '1'.repeat(40);

function cfg(over: Partial<HufuConfig> = {}): HufuConfig {
  return {
    schema_version: 1,
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    ...over,
    tracker: { kind: 'gitlab' as const, cli: 'glab', project: 'grp/proj', target_branch: 'main', ...over.tracker },
    runner: { command: process.execPath, args: [] as string[], target_host: 'local', coding_executors: [], review_executors: [], ...over.runner },
    gc: { auto_delete: false, allowed_ignored_dirs: ['.venv', 'node_modules'], ...over.gc },
  };
}

function ticket(p: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: 't1', title: 't', state: 'queued', revision: 1, host: 'local', worktree: '/wt/a', branch: 'feat',
    target_branch: 'main', base_sha: BASE, head_sha: null, reviewed_sha: null, author_family: 'coder-a',
    mr_iid: 7, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]',
    updated_at: '2026-01-01T00:00:00.000Z', ...p,
  };
}

function engineAdapter(over: Partial<RunnerAdapter> = {}): RunnerAdapter & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async start(req) { calls.push(`start:${req.dispatch_id}`); return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; },
    async status(id) { calls.push(`status:${id}`); return { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
    async cancel(id) { calls.push(`cancel:${id}`); return { remote: 'dead' }; },
    async probeTracker() { return { schema_version: 1, project: 'p', iid: 7, url: 'u', state: 'opened', source_sha: HEAD, result_sha: null, target_tip: HEAD, ci_state: 'success', ci_head_sha: HEAD }; },
    async inspectWorktree(): Promise<WorktreeInspection> { return { clean: true, head_sha: HEAD, stash_count: 0, extra_ignored: [], status_text: '' }; },
    async removeWorktreeSafe() { calls.push('remove'); return { removed: true }; },
    async mergeMr() { calls.push('merge'); return { merged: true }; },
    async checkMergeBase() { return { merge_base: BASE, is_ancestor: true, mr_head_contains: true }; },
    ...over,
  };
}

function boot(ad = engineAdapter()) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ad-')));
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  const engine = new HufuEngine(store, ad, { project: 'p', families: { 'coder-a': 'minimax', 'reviewer-a': 'openai', 'reviewer-b': 'grok', codex: 'openai' } });
  return { dir, store, engine, ad };
}

function markAdapter(opts: {
  id?: string;
  stdout?: unknown;
  code?: number | null;
  timedOut?: boolean;
  workerPid?: number;
  childPid?: number;
  probePid?: (pid: number) => boolean | 'unknown';
  readProcessCommand?: (pid: number) => string | null;
  platform?: NodeJS.Platform;
  command?: string;
  executors?: HufuConfig['runner']['executors'];
}) {
  const id = opts.id ?? 'd-mark';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-mark-'));
  const receipt = path.join(dir, 'receipt.json');
  if (opts.workerPid) fs.writeFileSync(path.join(dir, 'worker.pid'), String(opts.workerPid));
  if (opts.childPid) fs.writeFileSync(path.join(dir, 'child.pid'), String(opts.childPid));
  const envs: NodeJS.ProcessEnv[] = [];
  const exec: RunnerExec = async (_bin, _args, run) => {
    if (run.env) envs.push(run.env);
    const stdout = typeof opts.stdout === 'string' ? opts.stdout : JSON.stringify(opts.stdout ?? { schema_version: 1, dispatch_id: id, remote: 'alive' });
    return { code: opts.code === undefined ? 0 : opts.code, stdout, stderr: '', ...(opts.timedOut ? { timedOut: true } : {}) };
  };
  const ad = createAdapter(cfg({ runner: { command: opts.command ?? process.execPath, args: [], target_host: 'local', coding_executors: [], review_executors: [], ...(opts.executors ? { executors: opts.executors } : {}) } }), {
    exec, platform: opts.platform ?? 'linux', probePid: opts.probePid ?? (() => false), readProcessCommand: opts.readProcessCommand ?? (() => null),
  });
  return { ad, receipt, dir, envs, id, statePath: path.join(dir, 'state.json') };
}

test('command mark keeps unknown inflight and treats a recycled worker pid as dead', async () => {
  const marks = commandMarksFor('d/1:x', path.join(os.tmpdir(), 'hufu-marks', 'receipt.json'));
  const stateMark = marks[1]!.replace(/\\/g, '/');
  assert.equal(dispatchCommandMark('d/1:x'), 'hufu-dispatch:d_1_x');
  assert.equal(judgeMarkedLiveness(marks, [{ role: 'worker', alive: true, command: `node ${stateMark}` }]), 'alive');
  assert.equal(judgeMarkedLiveness(marks, [{ role: 'worker', alive: true, command: 'notepad.exe' }]), 'dead');
  assert.equal(judgeMarkedLiveness(marks, [{ role: 'worker', alive: true, command: null }]), 'unknown');
  assert.equal(judgeMarkedLiveness(marks, [{ role: 'child', alive: true, command: 'codex exec' }]), 'unknown');
  assert.equal(judgeMarkedLiveness(marks, [{ role: 'worker', alive: false, command: null }]), 'unknown');
  assert.equal(judgeMarkedLiveness(marks, [{ role: 'worker', alive: true, command: 'notepad' }, { role: 'child', alive: true, command: stateMark.toUpperCase() }]), 'alive');

  const own = markAdapter({ id: 'd-own', workerPid: 11, childPid: 12, probePid: () => true, readProcessCommand: () => null });
  const ownObs = await createAdapter(cfg(), {
    exec: async () => ({ code: 0, stdout: JSON.stringify({ schema_version: 1, dispatch_id: own.id, remote: 'alive' }), stderr: '' }),
    platform: 'linux',
    probePid: () => true,
    readProcessCommand: (pid) => pid === 12 ? 'codex exec --ephemeral -' : `node worker --state ${own.statePath.replace(/\\/g, '/').toUpperCase()}`,
  }).status(own.id, 'local', own.receipt);
  assert.equal(ownObs.remote, 'alive');
  assert.equal(ownObs.kind, undefined);

  const reused = markAdapter({
    id: 'd-reuse',
    workerPid: 42,
    probePid: () => true,
    readProcessCommand: () => 'C:\\Windows\\System32\\notepad.exe',
  });
  const reusedObs = await reused.ad.status(reused.id, 'local', reused.receipt);
  assert.equal(reusedObs.remote, 'dead');
  assert.equal(reusedObs.kind, 'error');
  assert.equal(reusedObs.summary, 'pid reused: command mark mismatch');

  const unreadable = markAdapter({ workerPid: 7, probePid: () => true, readProcessCommand: () => null });
  const unreadObs = await unreadable.ad.status(unreadable.id, 'local', unreadable.receipt);
  assert.equal(unreadObs.remote, 'unknown');
  assert.equal(unreadObs.kind, undefined);
  assert.equal(unreadObs.summary, 'command mark unverified; keep inflight');

  // A live pid whose command line cannot be read right now, with the run log just written, stays alive: no liveness_unknown churn.
  const busy = markAdapter({ id: 'd-busy', workerPid: 10, probePid: () => true, readProcessCommand: () => null, platform: 'win32', stdout: { schema_version: 1, dispatch_id: 'd-busy', remote: 'alive', activity_recent: true } });
  const busyObs = await busy.ad.status(busy.id, 'local', busy.receipt);
  assert.equal(busyObs.remote, 'alive');
  assert.equal(busyObs.activity_recent, true);
  // A read command line that contradicts the mark is still a recycled pid, whatever the log says.
  const recycled = markAdapter({ id: 'd-busy-reuse', workerPid: 13, probePid: () => true, readProcessCommand: () => 'C:\\Windows\\System32\\notepad.exe', platform: 'win32', stdout: { schema_version: 1, dispatch_id: 'd-busy-reuse', remote: 'alive', activity_recent: true } });
  assert.equal((await recycled.ad.status(recycled.id, 'local', recycled.receipt)).remote, 'dead');

  const signaled = markAdapter({ workerPid: 8, probePid: () => 'unknown' });
  const signaledObs = await signaled.ad.status(signaled.id, 'local', signaled.receipt);
  assert.equal(signaledObs.remote, 'unknown');
  assert.equal(signaledObs.kind, undefined);

  const childOnly = markAdapter({ childPid: 9, probePid: () => true, readProcessCommand: () => 'codex exec --sandbox read-only --ephemeral -' });
  assert.equal((await childOnly.ad.status(childOnly.id, 'local', childOnly.receipt)).remote, 'unknown');

  const allDead = markAdapter({ workerPid: 10, childPid: 13, probePid: () => false });
  assert.equal((await allDead.ad.status(allDead.id, 'local', allDead.receipt)).remote, 'unknown');

  const trusted = markAdapter({ id: 'd-trust' });
  const trustedObs = await trusted.ad.status(trusted.id, 'local', trusted.receipt);
  assert.equal(trustedObs.remote, 'alive');
  assert.equal(trustedObs.kind, undefined);

  const passed = markAdapter({ id: 'd-pass', stdout: { schema_version: 1, dispatch_id: 'd-pass', remote: 'unknown', summary: 'runner unsure' } });
  const passedObs = await passed.ad.status(passed.id, 'local', passed.receipt);
  assert.equal(passedObs.remote, 'unknown');
  assert.equal(passedObs.kind, undefined);
  assert.equal(passedObs.summary, 'runner unsure');

  const quota = markAdapter({
    id: 'd-quota',
    workerPid: 99,
    probePid: () => true,
    readProcessCommand: () => 'notepad.exe',
    stdout: { schema_version: 1, dispatch_id: 'd-quota', remote: 'dead', kind: 'error', error_code: 'QUOTA_FREEZE', summary: 'freeze' },
  });
  const quotaObs = await quota.ad.status(quota.id, 'local', quota.receipt);
  assert.equal(quotaObs.remote, 'dead');
  assert.equal(quotaObs.error_code, 'QUOTA_FREEZE');
  assert.equal(quotaObs.summary, 'freeze');

  const reuseEngine = markAdapter({
    id: 'd-reuse-eng',
    workerPid: 4242,
    probePid: () => true,
    readProcessCommand: () => 'notepad.exe',
    stdout: { schema_version: 1, dispatch_id: 'd-reuse-eng', remote: 'alive' },
  });
  const reuseStore = new HufuStore(path.join(reuseEngine.dir, 'hufu.sqlite'));
  const reuseEng = new HufuEngine(reuseStore, reuseEngine.ad, { project: 'p', families: { 'coder-a': 'minimax' } });
  reuseStore.putTicket(ticket({ id: 'reuse', worktree: '/wt/reuse' }));
  assert.equal(reuseStore.claimWorktreeDispatch('reuse', {
    dispatch_id: 'd-reuse-eng', ticket_id: 'reuse', revision: 1, role: 'impl', executor: 'coder-a', family: 'minimax',
    host: 'local', state: 'inflight', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null,
    receipt_path: reuseEngine.receipt, created_at: '2026-01-01T00:00:00.000Z', finished_at: null,
  }), true);
  await reuseEng.reconcileOnBoot();
  assert.equal(reuseStore.dispatch('d-reuse-eng')!.state, 'error');
  assert.notEqual(reuseStore.dispatch('d-reuse-eng')!.state, 'done');
  assert.equal(reuseStore.hasInflight('reuse'), false);
  assert.equal(reuseStore.getTicket('reuse')!.state, 'queued');
  assert.equal(reuseStore.getTicket('reuse')!.start_fails, 1);
  reuseStore.db.close();

  const keep = markAdapter({ id: 'd-keep', timedOut: true, code: null, stdout: '' });
  const keepStore = new HufuStore(path.join(keep.dir, 'hufu.sqlite'));
  const keepEng = new HufuEngine(keepStore, keep.ad, { project: 'p', families: { 'coder-a': 'minimax' } });
  keepStore.putTicket(ticket({ id: 'keep', worktree: '/wt/keep' }));
  assert.equal(keepStore.claimWorktreeDispatch('keep', {
    dispatch_id: 'd-keep', ticket_id: 'keep', revision: 1, role: 'impl', executor: 'coder-a', family: 'minimax',
    host: 'local', state: 'inflight', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null,
    receipt_path: keep.receipt, created_at: '2026-01-01T00:00:00.000Z', finished_at: null,
  }), true);
  await keepEng.reconcileOnBoot();
  assert.equal(keepStore.dispatch('d-keep')!.finished_at, null);
  assert.equal(keepStore.getTicket('keep')!.state, 'launching');
  assert.equal(keepStore.hasInflight('keep'), true);
  assert.ok(keepStore.why('keep').some((e) => e.event_type === 'liveness_unknown'));
  keepStore.putTicket(ticket({ id: 'keep2', worktree: '/wt/keep', branch: 'other' }));
  assert.equal((await keepEng.kick('keep2')).reason, 'worktree_busy');
  await keepEng.ingest({ schema_version: 1, dispatch_id: 'd-keep', remote: 'unknown', kind: 'error', error_code: 'SPAWN_FAIL', summary: 'lost start' });
  assert.equal(keepStore.getTicket('keep')!.state, 'cancel_uncertain');
  assert.equal(keepStore.hasInflight('keep'), false);
  keepStore.db.close();
});

test('adapter occupancy guard blocks waiting_human and cancel_uncertain worktrees', async () => {
  const { store, engine, ad } = boot();
  store.putTicket(ticket({ id: 'human', worktree: 'D:\\Wt\\Busy\\', state: 'waiting_human' }));
  store.putTicket(ticket({ id: 'q', worktree: 'd:/wt/busy', branch: 'q' }));
  assert.equal(store.isWorktreeProtected('D:/wt/busy/', 'local'), 'human');
  assert.equal(store.worktreeBusy('d:/wt/busy', 'local'), 'human');
  assert.equal((await engine.kick('q')).reason, 'worktree_busy');
  assert.equal(store.claimWorktreeDispatch('q', engine.blank(store.getTicket('q')!, 'impl', 'coder-a', 'minimax')), false);
  assert.equal(store.hostActiveCount('local'), 0);
  store.putTicket(ticket({ id: 'cu', worktree: '/wt/cu', state: 'cancel_uncertain' }));
  assert.equal(store.isWorktreeProtected('/wt/cu', 'local'), 'cu');
  store.putTicket(ticket({ id: 'gone', worktree: '/wt/gone', state: 'stopped' }));
  assert.equal(store.isWorktreeProtected('/wt/gone', 'local'), undefined);
  store.putTicket(ticket({ id: 'merged', worktree: '/wt/hold', branch: 'merged', state: 'merged', reviewed_sha: HEAD, head_sha: HEAD }));
  store.putTicket(ticket({ id: 'hold', worktree: '/wt/hold', branch: 'hold', state: 'waiting_human' }));
  assert.equal((await engine.gcWorktree('merged')).reason, 'worktree_busy');
  store.putTicket(ticket({ id: 'merged-cu', worktree: '/wt/hold-cu', branch: 'mcu', state: 'merged', reviewed_sha: HEAD, head_sha: HEAD }));
  store.putTicket(ticket({ id: 'hold-cu', worktree: '/wt/hold-cu', branch: 'hcu', state: 'cancel_uncertain' }));
  assert.equal((await engine.gcWorktree('merged-cu')).reason, 'worktree_busy');
  assert.equal(ad.calls.includes('remove'), false);
  store.putTicket(ticket({ id: 'gpu', host: 'gpu', worktree: '/wt/hold', branch: 'gpu' }));
  assert.equal(store.isWorktreeProtected('/wt/hold', 'gpu'), undefined);
  assert.equal((await engine.kick('gpu')).ok, true);
  store.db.close();
});

test('adapter finishStuckReview closes sibling reviews onto one decision card', async () => {
  const cancelled: string[] = [];
  const { store, engine } = boot(engineAdapter({ async cancel(id) { cancelled.push(id); return { remote: 'dead' }; } }));
  const handle = `${HEAD}#round`;
  store.putTicket(ticket({ id: 'stk', worktree: '/wt/stk', state: 'reviewing', head_sha: HEAD, revision: 2 }));
  const stuck = engine.blank(store.getTicket('stk')!, 'review', 'reviewer-a', 'openai', handle);
  const sibling = engine.blank(store.getTicket('stk')!, 'review', 'reviewer-b', 'grok', handle);
  store.insertDispatch(stuck);
  store.insertDispatch(sibling);
  await engine.finishStuckReview(stuck.dispatch_id, 'review_timeout');
  assert.deepEqual(cancelled, [sibling.dispatch_id]);
  assert.equal(store.getTicket('stk')!.state, 'waiting_human');
  assert.equal(store.hasInflight('stk'), false);
  assert.equal(store.dispatch(sibling.dispatch_id)!.state, 'cancelled');
  const card = store.listOpenCards().find((c) => c.id === 'card:stk:review_stuck:2');
  assert.ok(card);
  assert.deepEqual(JSON.parse(card.options_json ?? '[]'), ['retry_review', 'stop']);
  store.db.close();

  const uncertain = boot(engineAdapter({ async cancel() { return { remote: 'unknown' }; } }));
  uncertain.store.putTicket(ticket({ id: 'stu', worktree: '/wt/stu', state: 'reviewing', head_sha: HEAD, revision: 4 }));
  const left = uncertain.engine.blank(uncertain.store.getTicket('stu')!, 'review', 'reviewer-a', 'openai', handle);
  const right = uncertain.engine.blank(uncertain.store.getTicket('stu')!, 'review', 'reviewer-b', 'grok', handle);
  uncertain.store.insertDispatch(left);
  uncertain.store.insertDispatch(right);
  await uncertain.engine.finishStuckReview(left.dispatch_id, 'stuck');
  assert.equal(uncertain.store.getTicket('stu')!.state, 'cancel_uncertain');
  assert.notEqual(uncertain.store.getTicket('stu')!.state, 'queued');
  assert.notEqual(uncertain.store.getTicket('stu')!.state, 'reviewing');
  const held = uncertain.store.listOpenCards().find((c) => c.id === 'card:stu:review_stuck:4');
  assert.ok(held);
  assert.deepEqual(JSON.parse(held.options_json ?? '[]'), ['retry_review', 'stop']);
  assert.equal(uncertain.store.hasInflight('stu'), false);
  uncertain.store.db.close();

  let raceEng: HufuEngine | undefined;
  const race = boot(engineAdapter({
    async cancel(id) {
      await raceEng!.ingest({
        schema_version: 1, dispatch_id: id, remote: 'dead', kind: 'done', exit_code: 0, summary: 'l_uncertain',
        review: { family: 'grok', head_sha: HEAD, verdict: 'fail', summary_path: '' },
      });
      return { remote: 'dead' };
    },
  }));
  raceEng = race.engine;
  const raceHandle = `${HEAD}#gap`;
  race.store.putTicket(ticket({ id: 'gap', worktree: '/wt/gap', state: 'reviewing', head_sha: HEAD, author_family: 'coder-a', revision: 5 }));
  race.store.audit('gap', 'review_bound', 'enter', null, { round_handle: raceHandle, executors: ['reviewer-a', 'reviewer-b'] });
  const gapStuck = race.engine.blank(race.store.getTicket('gap')!, 'review', 'reviewer-a', 'openai', raceHandle);
  const gapSibling = race.engine.blank(race.store.getTicket('gap')!, 'review', 'reviewer-b', 'grok', raceHandle);
  race.store.insertDispatch(gapStuck);
  race.store.insertDispatch(gapSibling);
  await race.engine.finishStuckReview(gapStuck.dispatch_id, 'review_timeout');
  assert.equal(race.store.getTicket('gap')!.state, 'waiting_human');
  assert.notEqual(race.store.getTicket('gap')!.state, 'queued');
  assert.equal(race.store.getTicket('gap')!.review_fails, 0);
  assert.equal(race.store.getTicket('gap')!.pending_input_json.includes('review_fail:'), false);
  const gapCard = race.store.listOpenCards().find((c) => c.id === 'card:gap:review_stuck:5');
  assert.ok(gapCard);
  assert.match(gapCard.body, /review_timeout/);
  assert.match(gapCard.body, /head_sha:/);
  assert.deepEqual(JSON.parse(gapCard.options_json ?? '[]'), ['retry_review', 'stop']);
  race.store.db.close();
});

test('adapter generic card stop clears inflight and does not fall back to queued', async () => {
  const { store, engine } = boot();
  store.putTicket(ticket({ id: 'gst', worktree: '/wt/gst', state: 'queued' }));
  const live = engine.blank(store.getTicket('gst')!, 'impl', 'coder-a', 'minimax');
  store.insertDispatch(live);
  store.putCard({ id: 'card:gst', ticket_id: 'gst', expected_revision: 1, kind: 'error', title: 'boom', body: 'x', options_json: JSON.stringify(['retry', 'stop']), decision: null, decided_at: null });
  assert.equal((await engine.answerCard('card:gst', 'stop')).ok, true);
  assert.equal(store.getTicket('gst')!.state, 'stopped');
  assert.equal(store.hasInflight('gst'), false);
  assert.notEqual(store.dispatch(live.dispatch_id)!.finished_at, null);
  assert.equal((store.db.prepare(`SELECT decision FROM cards WHERE id='card:gst'`).get() as { decision: string }).decision, 'stop');
  store.putTicket(ticket({ id: 'gcap', worktree: '/wt/gcap', state: 'waiting_human' }));
  store.putCard({ id: 'card:gcap:review_cap:1', ticket_id: 'gcap', expected_revision: 1, kind: 'ask', title: 'cap', body: 'b', options_json: null, decision: null, decided_at: null });
  assert.equal((await engine.answerCard('card:gcap:review_cap:1', 'stop')).ok, false);
  assert.equal(store.getTicket('gcap')!.state, 'waiting_human');
  store.db.close();

  const locked = boot(engineAdapter({ async cancel() { return { remote: 'unknown' }; } }));
  locked.store.putTicket(ticket({ id: 'gu', worktree: '/wt/gu', state: 'running' }));
  const pending = locked.engine.blank(locked.store.getTicket('gu')!, 'impl', 'coder-a', 'minimax');
  locked.store.insertDispatch(pending);
  locked.store.putCard({ id: 'card:gu', ticket_id: 'gu', expected_revision: 1, kind: 'ask', title: 'q', body: 'b', options_json: null, decision: null, decided_at: null });
  assert.equal((await locked.engine.answerCard('card:gu', '停止')).ok, true);
  assert.equal(locked.store.getTicket('gu')!.state, 'cancel_uncertain');
  assert.equal(locked.store.hasInflight('gu'), false);
  assert.notEqual(locked.store.dispatch(pending.dispatch_id)!.finished_at, null);
  locked.store.db.close();
});

test('windows builtin codex review args drop read-only sandbox while preserving explicit review_args', async () => {
  const winArgs: string[] = codexReviewArgs('win32');
  assert.equal(winArgs.some((arg) => arg === '--ephemeral'), true);
  assert.equal(winArgs.some((arg) => arg === '--sandbox'), false);
  assert.equal(winArgs.some((arg) => arg === '--dangerously-bypass-approvals-and-sandbox'), false);
  assert.deepEqual(winArgs, [...CODEX_REVIEW_ARGS_WINDOWS]);
  assert.deepEqual(codexReviewArgs('linux'), [...CODEX_REVIEW_ARGS_POSIX]);
  const injected = withDefaultCodexReview(undefined, 'win32');
  assert.deepEqual(injected?.codex?.review_args, [...CODEX_REVIEW_ARGS_WINDOWS]);
  assert.deepEqual(withDefaultCodexReview({ codex: { command: 'codex', args: ['exec'] } }, 'win32')?.codex?.review_args, [...CODEX_REVIEW_ARGS_WINDOWS]);
  assert.deepEqual(withDefaultCodexReview({ codex: { command: 'codex', review_args: [...CODEX_REVIEW_ARGS_POSIX] } }, 'win32')?.codex?.review_args, [...CODEX_REVIEW_ARGS_POSIX]);
  assert.deepEqual(withDefaultCodexReview({ codex: { command: 'codex', review_args: ['exec', '--ephemeral', '-'] } }, 'win32')?.codex?.review_args, ['exec', '--ephemeral', '-']);
  assert.equal(withDefaultCodexReview(undefined, 'linux'), undefined);

  const win = markAdapter({ command: 'builtin', platform: 'win32', id: 'd-win' });
  await win.ad.status(win.id, 'local', win.receipt);
  const winDoc = JSON.parse(String(win.envs[0]?.HUFU_RUNNER_EXECUTORS_JSON)) as { codex: { command: string; review_args: string[]; args: string[]; prompt_mode: string } };
  assert.equal(winDoc.codex.command, 'codex');
  assert.equal(winDoc.codex.review_args.some((arg) => arg === '--ephemeral'), true);
  assert.equal(winDoc.codex.review_args.some((arg) => arg === 'read-only'), false);
  assert.equal(winDoc.codex.review_args.some((arg) => arg === '--dangerously-bypass-approvals-and-sandbox'), false);
  assert.deepEqual(winDoc.codex.review_args, [...CODEX_REVIEW_ARGS_WINDOWS]);
  assert.equal(winDoc.codex.prompt_mode, 'stdin');
  assert.equal(winDoc.codex.args.some((arg) => arg === '--ephemeral'), true);

  const linux = markAdapter({ command: 'builtin', platform: 'linux', id: 'd-lin' });
  await linux.ad.status(linux.id, 'local', linux.receipt);
  assert.equal(linux.envs[0]?.HUFU_RUNNER_EXECUTORS_JSON, undefined);

  const custom = markAdapter({
    command: 'builtin', platform: 'win32', id: 'd-custom',
    executors: { codex: { command: 'codex', args: ['exec', '--ephemeral', '-'], review_args: ['exec', '--sandbox', 'workspace-write', '--ephemeral', '-'], family: 'openai', prompt_mode: 'stdin', review_diff_mode: 'inline' } },
  });
  await custom.ad.status(custom.id, 'local', custom.receipt);
  const customDoc = JSON.parse(String(custom.envs[0]?.HUFU_RUNNER_EXECUTORS_JSON)) as { codex: { review_args: string[] } };
  assert.deepEqual(customDoc.codex.review_args, ['exec', '--sandbox', 'workspace-write', '--ephemeral', '-']);

  const explicitPosix = markAdapter({
    command: 'builtin', platform: 'win32', id: 'd-posix',
    executors: { codex: { command: 'codex', args: ['keep-impl'], review_args: [...CODEX_REVIEW_ARGS_POSIX], family: 'openai', prompt_mode: 'stdin' } },
  });
  await explicitPosix.ad.status(explicitPosix.id, 'local', explicitPosix.receipt);
  const explicitPosixDoc = JSON.parse(String(explicitPosix.envs[0]?.HUFU_RUNNER_EXECUTORS_JSON)) as { codex: { review_args: string[]; args: string[] } };
  assert.deepEqual(explicitPosixDoc.codex.review_args, [...CODEX_REVIEW_ARGS_POSIX]);
  assert.deepEqual(explicitPosixDoc.codex.args, ['keep-impl']);

  const remote = markAdapter({
    command: 'builtin', platform: 'win32', id: 'd-remote',
    executors: { codex: { command: 'codex', review_args: [...CODEX_REVIEW_ARGS_POSIX] } },
  });
  await remote.ad.status(remote.id, 'gpu-box', remote.receipt);
  const remoteDoc = JSON.parse(String(remote.envs[0]?.HUFU_RUNNER_EXECUTORS_JSON)) as { codex: { review_args: string[] } };
  assert.deepEqual(remoteDoc.codex.review_args, [...CODEX_REVIEW_ARGS_POSIX]);

  const remoteBare = markAdapter({ command: 'builtin', platform: 'win32', id: 'd-remote-bare' });
  await remoteBare.ad.status(remoteBare.id, 'gpu-box', remoteBare.receipt);
  assert.equal(remoteBare.envs[0]?.HUFU_RUNNER_EXECUTORS_JSON, undefined);
});

test('judgeMarkedLiveness returns unknown when worker PID is recycled while child may still be alive', () => {
  const marks = ['hufu-dispatch:d-1', '/tmp/d-1/state.json'];
  assert.equal(judgeMarkedLiveness(marks, [
    { role: 'worker', alive: true, command: 'node other-process.js' },
    { role: 'child', alive: true, command: 'codex exec --ephemeral -' },
  ]), 'unknown');
  assert.equal(judgeMarkedLiveness(marks, [
    { role: 'worker', alive: true, command: 'node other-process.js' },
    { role: 'child', alive: 'unknown', command: null },
  ]), 'unknown');
  assert.equal(judgeMarkedLiveness(marks, [
    { role: 'worker', alive: true, command: 'node other-process.js' },
    { role: 'child', alive: false, command: null },
  ]), 'dead');
});

test('local ensureWorktree syncFromSha fast-forwards untouched worktrees and rejects moved/dirty/diverged trees', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-sync-wt-')));
  const repo = path.join(dir, 'repo');
  const wt = path.join(dir, 'wt-dep');
  const git = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'safe.directory=*', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', shell: false, windowsHide: true,
  }).trim();
  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'runner@example.com']);
    git(repo, ['config', 'user.name', 'runner']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-m', 'c1']);
    const base1 = git(repo, ['rev-parse', 'HEAD']);

    const ad = createAdapter(cfg(), { repoDir: repo });
    assert.ok(ad.ensureWorktree);
    const created = await ad.ensureWorktree!('local', wt, 'feat/dep', base1);
    assert.equal(created.ok, true);
    assert.equal(created.created, true);

    // Advance main to base2
    fs.writeFileSync(path.join(repo, 'b.txt'), 'v2\n');
    git(repo, ['add', 'b.txt']);
    git(repo, ['commit', '-m', 'c2']);
    const base2 = git(repo, ['rev-parse', 'HEAD']);

    // Dirty worktree refuses sync
    fs.writeFileSync(path.join(wt, 'untracked.txt'), 'dirty\n');
    const dirtySync = await ad.ensureWorktree!('local', wt, 'feat/dep', base2, base1);
    assert.equal(dirtySync.ok, false);
    assert.equal(dirtySync.error, 'worktree_dirty');
    fs.unlinkSync(path.join(wt, 'untracked.txt'));

    // Untouched clean worktree fast-forwards cleanly
    const synced = await ad.ensureWorktree!('local', wt, 'feat/dep', base2, base1);
    assert.equal(synced.ok, true);
    assert.equal(synced.synced, true);
    assert.equal(git(wt, ['rev-parse', 'HEAD']), base2);

    // Worktree with own commit refuses sync as worktree_head_moved
    fs.writeFileSync(path.join(wt, 'own.txt'), 'own\n');
    git(wt, ['add', 'own.txt']);
    git(wt, ['commit', '-m', 'own']);
    const moved = await ad.ensureWorktree!('local', wt, 'feat/dep', base2, base1);
    assert.equal(moved.ok, false);
    assert.equal(moved.error, 'worktree_head_moved');

    // Non-ancestor target refuses sync
    git(repo, ['checkout', '--orphan', 'orphan']);
    git(repo, ['reset', '--hard']);
    fs.writeFileSync(path.join(repo, 'o.txt'), 'orphan\n');
    git(repo, ['add', 'o.txt']);
    git(repo, ['commit', '-m', 'orphan']);
    const orphanSha = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', 'main']);
    const wt2 = path.join(dir, 'wt-dep-2');
    assert.equal((await ad.ensureWorktree!('local', wt2, 'feat/dep2', base1)).ok, true);
    const notAnc = await ad.ensureWorktree!('local', wt2, 'feat/dep2', orphanSha, base1);
    assert.equal(notAnc.ok, false);
    assert.equal(notAnc.error, 'base_not_ancestor');

    // Ignored local file matching upstream newly-added path refuses sync instead of overwriting
    fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'ignored.env\n');
    fs.writeFileSync(path.join(wt2, 'ignored.env'), 'keep-local-secret\n');
    fs.writeFileSync(path.join(repo, 'ignored.env'), 'upstream-tracked\n');
    git(repo, ['add', '-f', 'ignored.env']);
    git(repo, ['commit', '-m', 'add ignored.env']);
    const base3 = git(repo, ['rev-parse', 'HEAD']);
    const ignConflict = await ad.ensureWorktree!('local', wt2, 'feat/dep2', base3, base1);
    assert.equal(ignConflict.ok, false);
    assert.equal(ignConflict.error, 'worktree_ignored_conflict');
    assert.equal(fs.readFileSync(path.join(wt2, 'ignored.env'), 'utf8'), 'keep-local-secret\n');

    // Rename (R) into an ignored file path also triggers worktree_ignored_conflict via --no-renames
    fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'ignored.env\nrenamed-ignored.txt\n');
    fs.writeFileSync(path.join(wt2, 'renamed-ignored.txt'), 'keep-rename-secret\n');
    git(repo, ['mv', 'a.txt', 'renamed-ignored.txt']);
    git(repo, ['commit', '-m', 'rename a.txt']);
    const base4 = git(repo, ['rev-parse', 'HEAD']);
    const renConflict = await ad.ensureWorktree!('local', wt2, 'feat/dep2', base4, base1);
    assert.equal(renConflict.ok, false);
    assert.equal(renConflict.error, 'worktree_ignored_conflict');
    assert.equal(fs.readFileSync(path.join(wt2, 'renamed-ignored.txt'), 'utf8'), 'keep-rename-secret\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('defaultProbePid reads Linux Z/X zombies as dead while other platforms ignore /proc state', () => {
  // /proc/<pid>/stat：comm 可含空格与括号，调度状态位在最后一个 ")" 之后。
  assert.equal(procStateOf('4242 (code (worker) x) Z 1 4241 4241'), 'Z');
  assert.equal(procStateOf('7 (a (b) c) R 1 0 0'), 'R');
  assert.equal(procStateOf('77 (node) X 0 0'), 'X');
  assert.equal(procStateOf('no parens here'), '');
  assert.equal(procStateOf(''), '');
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.ok(exited.pid && exited.pid > 0);
  // 僵尸对 kill(pid, 0) 仍可见：必须按状态位判死，否则已退出的 worker 会被当作存活。
  for (const state of ['Z', 'X']) assert.equal(defaultProbePid(process.pid, 'linux', () => state), false, state);
  assert.equal(defaultProbePid(process.pid, 'linux', () => 'S'), true);
  assert.equal(defaultProbePid(exited.pid, 'linux', () => 'R'), false);
  assert.equal(defaultProbePid(exited.pid, 'darwin', () => 'Z'), false);
  assert.equal(defaultProbePid(process.pid, 'darwin', () => 'Z'), true, 'non-Linux hosts never consult /proc state');
  assert.equal(defaultProbePid(0, 'linux', () => 'R'), false);
  assert.equal(defaultProbePid(-1, 'linux', () => 'R'), false);
  assert.equal(defaultProbePid(1.5, 'linux', () => 'R'), false);
  assert.equal(defaultProbePid(process.pid), true);
});

test('adapter.ts re-exports the tracker parsers split into adapter-tracker.ts without changing behaviour', () => {
  // 原样 re-export：同一函数对象，既有调用方与测试零破坏。
  assert.equal(parseGlabMrOutput, trackerModule.parseGlabMrOutput);
  assert.equal(parseGhPrOutput, trackerModule.parseGhPrOutput);
  for (const name of ['buildWorkerEnv', 'withDefaultCodexReview', 'codexReviewArgs', 'dispatchCommandMark', 'commandMarksFor', 'judgeMarkedLiveness', 'toObs', 'defaultExec', 'defaultProbePid', 'LocalRunnerAdapter', 'createAdapter']) {
    assert.equal(typeof (adapterModule as Record<string, unknown>)[name], 'function', `${name} must stay exported from adapter.ts`);
  }
  assert.equal(CODEX_REVIEW_ARGS_POSIX, adapterModule.CODEX_REVIEW_ARGS_POSIX);
  assert.equal(CODEX_REVIEW_ARGS_WINDOWS, adapterModule.CODEX_REVIEW_ARGS_WINDOWS);
  assert.equal(typeof (adapterModule as Record<string, unknown>).buildWorkerEnv, 'function');
  const SRC = 'a'.repeat(40), RESULT = 'b'.repeat(40), CI = 'c'.repeat(40), TIP = 'd'.repeat(40);
  const url = 'https://gitlab.example.test/grp/proj/-/merge_requests/9';
  assert.deepEqual(parseGlabMrOutput(JSON.stringify({ iid: 9, state: 'merged', web_url: url, references: { full: 'grp/proj!9' }, sha: SRC, diff_refs: { head_sha: SRC }, merge_commit_sha: RESULT, head_pipeline: { status: 'success', sha: CI } }), TIP), {
    schema_version: 1, kind: 'gitlab', project: 'grp/proj!9', iid: 9, url, state: 'merged', source_sha: SRC, result_sha: RESULT, target_tip: TIP, ci_state: 'success', ci_head_sha: CI,
  });
  const ghUrl = 'https://github.example.test/grp/proj/pull/7';
  assert.deepEqual(parseGhPrOutput(JSON.stringify({ number: 7, url: ghUrl, state: 'MERGED', headRefOid: SRC, baseRefOid: RESULT, mergeCommit: { oid: RESULT }, statusCheckRollup: [{ conclusion: 'SUCCESS' }, { state: 'NEUTRAL' }] })), {
    schema_version: 1, kind: 'github', project: '', iid: 7, url: ghUrl, state: 'merged', source_sha: SRC, result_sha: RESULT, target_tip: RESULT, ci_state: 'success', ci_head_sha: SRC,
  });
  // Tracker 与 MR/合入操作迁入基类，实例方法与既有 t.mock.method(prototype) 用法保持兼容。
  const ad = createAdapter(cfg());
  assert.ok(ad instanceof trackerModule.TrackerOps);
  for (const name of ['detectTracker', 'probeTracker', 'findMrByBranch', 'publishMr', 'fetchMrDetail', 'mergeMr', 'mergeLocal', 'resolveRef', 'isAncestor', 'checkMergeBase', 'changedFilesOverlap']) {
    assert.equal(typeof (ad as unknown as Record<string, unknown>)[name], 'function', name);
  }
  assert.equal(adapterModule.parseGlabMrOutput(JSON.stringify({ iid: 1 }), TIP).target_tip, TIP);
});

test('verifyPatch forwards the whitelist patch op to the remote runner and fails closed on transport errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu adapter verify '));
  const seen: Array<{ op: string; payload: Record<string, unknown>; timeoutMs?: number }> = [];
  let reply = { code: 0, stdout: JSON.stringify({ ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true, assertions_run: 4, assertions_skipped: 0 }), stderr: '' };
  const exec: RunnerExec = async (bin, args, opts) => {
    if (!args[0]?.endsWith('ssh-runner.ts') && !args[0]?.endsWith('ssh-runner.mjs')) return defaultExec(bin, args, opts);
    seen.push({ op: args[1]!, payload: JSON.parse(fs.readFileSync(args.at(-1)!, 'utf8')), timeoutMs: opts.timeoutMs });
    return reply;
  };
  try {
    const ad = createAdapter(cfg({ runner: { command: 'builtin', args: [], target_host: 'local', coding_executors: [], review_executors: [], ssh_hosts: { 'remote-box': {} } } }), { exec, repoDir: dir });
    const SRC = 'a'.repeat(40), HEAD = 'b'.repeat(40), commands = [['node', '--test', 'tests/']];
    assert.deepEqual(await ad.verifyPatch!('remote-box', '/srv/wt', SRC, HEAD, ['src/ok.ts'], commands), { ok: true, exit_code: 0, summary: 'verify_patch: ok', assertions_run: 4, assertions_skipped: 0, verifier_cleaned: true });
    assert.deepEqual(seen, [{ op: 'verify-patch', payload: { host: 'remote-box', worktree: '/srv/wt', base_sha: SRC, head_sha: HEAD, allowed_files: ['src/ok.ts'], verify_commands: commands }, timeoutMs: 1_100_000 }]);
    reply = { code: 1, stdout: '', stderr: 'ssh verify-patch failed (255)' };
    const failed = await ad.verifyPatch!('remote-box', '/srv/wt', SRC, HEAD, ['src/ok.ts'], commands);
    assert.equal(failed?.ok, false);
    assert.match(failed?.summary ?? '', /^verify_patch: ssh verify-patch failed/);
    reply = { code: 0, stdout: JSON.stringify({ ok: false, exit_code: 0, summary: 'assertion_invariant: test command executed 0 tests (exit 0 fake green)', assertions_run: 0, assertions_skipped: 0, command: commands[0], verifier_cleaned: true }), stderr: '' };
    assert.deepEqual(await ad.verifyPatch!('remote-box', '/srv/wt', SRC, HEAD, ['src/ok.ts'], commands), { ok: false, exit_code: 0, summary: 'assertion_invariant: test command executed 0 tests (exit 0 fake green)', assertions_run: 0, assertions_skipped: 0, verifier_cleaned: true, command: commands[0] });
    // 引擎剩余预算作为第 7 参传入：同时压低 runner 超时并写进远端请求，且永不超过 op 上限。
    seen.length = 0;
    reply = { code: 0, stdout: JSON.stringify({ ok: false, exit_code: 1, summary: 'verify_patch: verify budget exhausted', budget_exhausted: true, verifier_cleaned: true }), stderr: '' };
    assert.deepEqual(await (ad.verifyPatch as VerifyPatchCall)('remote-box', '/srv/wt', SRC, HEAD, ['src/ok.ts'], commands, { timeoutMs: 5000 }), { ok: false, exit_code: 1, summary: 'verify_patch: verify budget exhausted', budget_exhausted: true, verifier_cleaned: true });
    assert.deepEqual(seen, [{ op: 'verify-patch', payload: { host: 'remote-box', worktree: '/srv/wt', base_sha: SRC, head_sha: HEAD, allowed_files: ['src/ok.ts'], verify_commands: commands, timeout_ms: 5000 }, timeoutMs: 5000 }]);
    await (ad.verifyPatch as VerifyPatchCall)('remote-box', '/srv/wt', SRC, HEAD, ['src/ok.ts'], commands, { timeoutMs: 9_000_000 });
    assert.deepEqual([seen.at(-1)?.timeoutMs, seen.at(-1)?.payload.timeout_ms], [1_100_000, 1_100_000], 'a budget above the op cap is clamped to the cap');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
