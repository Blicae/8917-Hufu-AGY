import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HufuEngine } from '../src/engine.ts';
import { FULL_SUMMARY_MAX, extractReviewBlockers } from '../src/review-prompt.ts';
import { applyBayesianFactor, rankCandidates } from '../src/route-rank.ts';
import { DEF_ROUTING, isReviewSandboxInitFailure } from '../src/routing.ts';
import { RAW_TAIL_MAX, RUNNER_SUMMARY_MAX, runnerResultSummary } from '../src/runner-shared.ts';
import { computeAvgCostUsd, computeBayesianScore, computeNetInterceptRate, computePassK3 } from '../src/scorecard.ts';
import { compileSlotWave, getGoldenSlot, listGoldenSlots, writeSetsOverlap, type SlotWaveConflict, type SlotWavePlan } from '../src/slots.ts';
import { HufuStore } from '../src/store.ts';
import type { DispatchObservation, DispatchRecord, ExecutorSpec, HostHealthSnapshot, RunnerAdapter, TelemetrySnapshot, TicketRecord } from '../src/types.ts';

const BASE = '1'.repeat(40), HEAD = 'b'.repeat(40), TIP = '3'.repeat(40);
const SLOT_IDS = ['std-feature-dual', 'safe-refactor-guard', 'parallel-test-fill', 'triage-race-3x'];

function tmp(): string { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-slots-'))); }
function health(zone: HostHealthSnapshot['zone']): HostHealthSnapshot {
  return {
    host: 'local', sampled_at: '2026-12-02T00:00:00.000Z', mem_total_gib: 32, mem_avail_gib: 6, mem_used_pct: 81, cpu_cores: 8,
    load1: 2.4, load_ratio: 0.3, disk_avail_gib: 120, disk_used_pct: 40, in_flight: 3, recent_429_count_60s: 0, zone,
  };
}
function ticket(p: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: 't1', title: 't', state: 'queued', revision: 1, host: 'local', worktree: '/wt/a', branch: 'feat',
    target_branch: 'main', base_sha: BASE, head_sha: null, reviewed_sha: null, author_family: 'alpha',
    mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: '2026-01-01T00:00:00.000Z', ...p,
  };
}
function adapter(over: Partial<RunnerAdapter> = {}): RunnerAdapter {
  return {
    async start(req) { return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; },
    async status(id) { return { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
    async cancel() { return { remote: 'dead' }; },
    async probeTracker() { return { schema_version: 1, project: 'p', iid: 7, url: 'u', state: 'opened', source_sha: HEAD, result_sha: null, target_tip: TIP, ci_state: 'success', ci_head_sha: HEAD }; },
    async inspectWorktree() { return { clean: true, head_sha: HEAD, stash_count: 0, extra_ignored: [], status_text: '' }; },
    async removeWorktreeSafe() { return { removed: true }; },
    async checkMergeBase() { return { merge_base: '2'.repeat(40), is_ancestor: true, mr_head_contains: true }; },
    ...over,
  };
}
function row(p: Partial<DispatchRecord> & Pick<DispatchRecord, 'dispatch_id' | 'executor' | 'role'>): DispatchRecord {
  const now = new Date().toISOString();
  return {
    ticket_id: 'T', revision: 1, family: 'x', host: 'local', state: 'done', remote_handle: null, exit_code: 0, error_code: null,
    retry_after_at: null, receipt_path: '/r', created_at: now, finished_at: now, ...p,
  };
}
function plan(...args: Parameters<typeof compileSlotWave>): SlotWavePlan {
  const result = compileSlotWave(...args);
  if (!result.ok) assert.fail(result.detail);
  return result;
}
function conflict(...args: Parameters<typeof compileSlotWave>): SlotWaveConflict {
  const result = compileSlotWave(...args);
  if (result.ok) assert.fail('expected a rejected wave');
  return result;
}
const fillTasks = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, allowed_files: [`tests/${id}.test.ts`] }));
const raceTasks = ['x', 'y', 'z'].map((id) => ({ id, allowed_files: [`diag/${id}`] }));

test('four golden slots compile parallel wave DAGs with staggered ports', () => {
  assert.deepEqual(listGoldenSlots().map((s) => s.id), SLOT_IDS);
  for (const id of SLOT_IDS) {
    const slot = getGoldenSlot(id);
    assert.ok(slot, id);
    assert.equal(slot.id, id);
    assert.ok(slot.port_base != null && slot.port_stride != null && slot.max_parallel != null);
    assert.ok(slot.rules?.length);
  }
  assert.equal(getGoldenSlot('nope'), null);
  const feature = plan('std-feature-dual', [
    { id: 'api', allowed_files: ['src/api.ts', 'tests/api.test.ts'] },
    { id: 'web', allowed_files: ['src/web/'] },
    { id: 'cli', allowed_files: ['src/cli.ts'], depends_on: ['api'] },
  ]);
  assert.deepEqual(feature.waves, [{ index: 1, task_ids: ['api', 'web'] }, { index: 2, task_ids: ['cli'] }]);
  assert.deepEqual(feature.tasks.map((t) => [t.id, t.wave, t.port, t.suggest_host]), [['api', 1, 3100, 'local'], ['web', 1, 3110, 'local'], ['cli', 2, 3120, 'local']]);
  assert.equal(feature.parallel, 4);
  assert.equal(feature.slot.review_mode, 'dual');
  assert.deepEqual(plan('safe-refactor-guard', [{ id: 'a', allowed_files: ['src/a.ts'] }, { id: 'b', allowed_files: ['tests/b.test.ts'] }]).tasks.map((t) => t.port), [3400, 3405]);
  const fill = plan('parallel-test-fill', fillTasks);
  assert.deepEqual(fill.tasks.map((t) => t.port), [3200, 3207, 3214, 3221, 3228]);
  assert.equal(fill.parallel, 6);
  assert.equal(fill.slot.review_mode, 'single');
  const race = plan('triage-race-3x', raceTasks);
  assert.deepEqual(race.tasks.map((t) => t.port), [3300, 3301, 3302]);
  assert.deepEqual(race.waves, [{ index: 1, task_ids: ['x', 'y', 'z'] }]);
  assert.deepEqual(compileSlotWave('nope', []), { ok: false, error: 'unknown_slot', detail: 'unknown golden slot: nope' });
  assert.equal(conflict('std-feature-dual', [{ id: 'a' }, { id: 'a' }]).error, 'duplicate_task');
  assert.deepEqual(compileSlotWave('std-feature-dual', [{ id: 'a', depends_on: ['b'] }, { id: 'b', depends_on: ['a'] }]), { ok: false, error: 'dep_cycle', detail: 'dependency cycle among depends_on' });
});

test('write-set conflicts inside one parallel wave are intercepted, serialized waves are not', () => {
  assert.equal(writeSetsOverlap(['src/a.ts'], ['src/a.tsx']), false);
  assert.equal(writeSetsOverlap(['src/a.ts'], ['src/a.ts']), true);
  assert.equal(writeSetsOverlap(['src'], ['src/deep/a.ts']), true);
  assert.equal(writeSetsOverlap(['src'], ['src2/a.ts']), false);
  assert.equal(writeSetsOverlap([], ['src/a.ts']), true);
  const clash = conflict('std-feature-dual', [
    { id: 'api', allowed_files: ['src/api.ts', 'tests/api.test.ts'] },
    { id: 'api-2', allowed_files: ['src/api.ts'] },
  ]);
  assert.equal(clash.error, 'write_set_conflict');
  assert.deepEqual(clash.conflicts, [['api', 'api-2']]);
  assert.match(clash.detail, /api×api-2/);
  assert.equal(conflict('std-feature-dual', [{ id: 'dir', allowed_files: ['src/'] }, { id: 'file', allowed_files: ['src/b.ts'] }]).error, 'write_set_conflict');
  assert.equal(conflict('std-feature-dual', [{ id: 'open' }, { id: 'file', allowed_files: ['src/b.ts'] }]).conflicts?.length, 1);
  const serialized = plan('std-feature-dual', [{ id: 'first', allowed_files: ['src/x.ts'] }, { id: 'second', allowed_files: ['src/x.ts'], depends_on: ['first'] }]);
  assert.deepEqual(serialized.waves.map((w) => w.task_ids), [['first'], ['second']]);
});

test('yellow and red local zones overflow spare seats onto available ssh hosts', () => {
  const hosts = ['box-a', 'box-b'];
  const green = plan('parallel-test-fill', fillTasks, { health: health('green'), sshHosts: hosts });
  assert.equal(green.local_zone, 'green');
  assert.deepEqual(green.overflow_to, []);
  assert.deepEqual(green.tasks.map((t) => t.suggest_host), Array(5).fill('local'));
  const yellow = plan('parallel-test-fill', fillTasks, { health: health('yellow'), sshHosts: hosts });
  assert.equal(yellow.local_zone, 'yellow');
  assert.deepEqual(yellow.overflow_to, ['box-a', 'box-b']);
  assert.deepEqual(yellow.tasks.map((t) => t.suggest_host), ['local', 'local', 'local', 'box-a', 'box-b']);
  const red = plan('triage-race-3x', raceTasks, { health: health('red'), sshHosts: hosts });
  assert.equal(red.local_zone, 'red');
  assert.deepEqual(red.overflow_to, ['box-a', 'box-b']);
  assert.deepEqual(red.tasks.map((t) => t.suggest_host), ['box-a', 'box-b', 'box-a']);
  assert.deepEqual(plan('triage-race-3x', raceTasks.slice(0, 1), { health: health('red'), sshHosts: hosts }).overflow_to, ['box-a']);
  // 健康未知、没有可用 ssh 主机、或插槽声明不可溢出时，任务全部留在本机
  const unknown = plan('parallel-test-fill', fillTasks, { health: null, sshHosts: hosts });
  assert.equal(unknown.local_zone, 'unknown');
  assert.deepEqual(unknown.tasks.map((t) => t.suggest_host), Array(5).fill('local'));
  const noHosts = plan('parallel-test-fill', fillTasks, { health: health('red') });
  assert.equal(noHosts.local_zone, 'red');
  assert.deepEqual(noHosts.tasks.map((t) => t.suggest_host), Array(5).fill('local'));
  assert.deepEqual(noHosts.overflow_to, []);
  const guard = plan('safe-refactor-guard', [{ id: 'a', allowed_files: ['src/a.ts'] }, { id: 'b', allowed_files: ['src/b.ts'] }], { health: health('red'), sshHosts: hosts });
  assert.equal(guard.slot.overflow_to_ssh, false);
  assert.deepEqual(guard.overflow_to, []);
  assert.deepEqual(guard.tasks.map((t) => t.suggest_host), ['local', 'local']);
});

test('bayesian smoothing, Pass^3, net intercept rate and honest cost stay pure math', () => {
  assert.equal(computeBayesianScore(1, 100, 50), 66.7);
  assert.equal(computeBayesianScore(0, 100, 50), 50);
  assert.equal(computeBayesianScore(10, 100, 50), 91.7);
  assert.equal(computeBayesianScore(100, 80, 60), 79.6);
  assert.equal(computePassK3(100), 100);
  assert.equal(computePassK3(50), 12.5);
  assert.equal(computePassK3(66.7), 29.7);
  assert.equal(computePassK3(0), 0);
  assert.equal(computePassK3(-5), 0);
  assert.equal(computePassK3(150), 100);
  assert.equal(computeNetInterceptRate(3, 1, 4), 50);
  assert.equal(computeNetInterceptRate(1, 1, 2), 0);
  assert.equal(computeNetInterceptRate(1, 3, 2), 0);
  assert.equal(computeNetInterceptRate(2, 0, 0), 0);
  const pricing = { input_per_mtok: 2, output_per_mtok: 8, cache_read_per_mtok: 0.2 };
  assert.equal(computeAvgCostUsd([{ input_tokens: 1_000_000, output_tokens: 500_000, cache_read_tokens: 1_000_000 }], pricing), 6.2);
  assert.equal(computeAvgCostUsd([{ input_tokens: 1_000_000 }, { input_tokens: 3_000_000 }], pricing), 4);
  assert.equal(computeAvgCostUsd([{ input_tokens: 1_000_000 }], null), null);
  assert.equal(computeAvgCostUsd([], pricing), null);
});

test('scorecard fills bayes_score, pass_k3, net_intercept_rate and null cost; owner_override false positives are deducted', () => {
  const store = new HufuStore(path.join(tmp(), 'hufu.sqlite'));
  const sha4 = '4'.repeat(40), sha6 = '6'.repeat(40);
  const now = new Date().toISOString();
  store.putTicket(ticket({ id: 'T-dual', state: 'queued' }));
  store.insertDispatch(row({ dispatch_id: 'dual-e', ticket_id: 'T-dual', executor: 'seat-coder', role: 'impl', head_sha: sha4, duration_ms: 285_000 }));
  store.insertDispatch(row({ dispatch_id: 'dual-a', ticket_id: 'T-dual', executor: 'seat-a', role: 'review', state: 'fail', duration_ms: 90_000, created_at: now, finished_at: now }));
  store.insertDispatch(row({ dispatch_id: 'dual-b', ticket_id: 'T-dual', executor: 'seat-b', role: 'review', state: 'pass', duration_ms: 120_000, input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0 }));
  store.insertDispatch(row({ dispatch_id: 'dual-x', ticket_id: 'T-dual', executor: 'seat-x', role: 'review', state: 'error', duration_ms: 100_000 }));
  store.audit('T-dual', 'review_verdict', 'seat-a:fail', 'dual-a', { head: sha4 });
  store.audit('T-dual', 'review_verdict', 'seat-a:fail', 'dual-a', { head: sha4 });
  store.putTicket(ticket({ id: 'T-ov', state: 'ready_to_merge', revision: 2, head_sha: sha6 }));
  store.insertDispatch(row({ dispatch_id: 'ov-e', ticket_id: 'T-ov', executor: 'ov-coder', role: 'impl', head_sha: sha6 }));
  store.insertDispatch(row({ dispatch_id: 'ov-r', ticket_id: 'T-ov', executor: 'ov-review', role: 'review', state: 'fail' }));
  store.audit('T-ov', 'review_verdict', 'ov-review:fail', 'ov-r', { head: sha6 });
  store.audit('T-ov', 'owner_override', sha6, null, { revision: 2, review_fails: 2 });
  try {
    const models = store.scorecardHistory(1, new Date(), { tzOffsetMin: 0 }).flatMap((d) => d.models);
    const byId = (executor: string) => { const m = models.find((x) => x.executor === executor); assert.ok(m, executor); return m; };
    const seatA = byId('seat-a'), seatB = byId('seat-b'), seatX = byId('seat-x'), ovReview = byId('ov-review'), coder = byId('seat-coder');
    assert.equal(seatA.intercepts, 1);
    assert.equal(seatA.net_intercept_rate, 100);
    assert.equal(ovReview.intercepts, 1);
    assert.equal(ovReview.net_intercept_rate, 0);
    assert.equal(seatB.net_intercept_rate, 0);
    assert.equal(seatB.pass_k3, 100);
    assert.equal(seatX.pass_k3, 0);
    for (const m of models) assert.equal(m.avg_cost_usd, null);
    const runs = models.reduce((s, m) => s + m.runs, 0);
    const priorMean = models.reduce((s, m) => s + m.score * m.runs, 0) / runs;
    for (const m of models) assert.equal(m.bayes_score, computeBayesianScore(m.runs, m.score, priorMean));
    assert.notEqual(coder.bayes_score, coder.score);
    const priced = store.scorecardHistory(1, new Date(), { tzOffsetMin: 0, pricing: { input_per_mtok: 2, output_per_mtok: 8 } }).flatMap((d) => d.models).find((x) => x.executor === 'seat-b');
    assert.equal(priced?.avg_cost_usd, 2);
  } finally { store.db.close(); }
});

function tel(burns: Record<string, number>): TelemetrySnapshot {
  const pools: TelemetrySnapshot['pools'] = {};
  for (const [pool, burn_pressure] of Object.entries(burns)) pools[pool] = { pool, decision: 'ADMIT', used_pct: 10, cap_pct: 80, hours_to_reset: 24, burn_pressure };
  return { source: 'probe', stale: false, checked_at: '2026-01-01T00:00:00.000Z', pools };
}
function rank(pool: string[], ctx: Parameters<typeof rankCandidates>[2], executors: Record<string, ExecutorSpec>, snapshot: TelemetrySnapshot | null, fam: Record<string, string>) {
  return rankCandidates('impl', pool, ctx, executors, DEF_ROUTING, snapshot, (ex) => fam[ex] ?? '', () => false);
}

test('bayesian factor is deterministic at epsilon 0 and injected epsilon only explores within a tier', () => {
  assert.equal(applyBayesianFactor(0, 0, 0), 1);
  assert.equal(applyBayesianFactor(0.8, 0, 0.6), 1);
  assert.ok(Math.abs(applyBayesianFactor(1, 5, 0.6) - ((5 * 1 + 2 * 0.6) / 7) / 0.6) < 1e-12);
  assert.ok(Math.abs(applyBayesianFactor(0.2, 5, 0.6) - ((5 * 0.2 + 2 * 0.6) / 7) / 0.6) < 1e-12);
  assert.ok(applyBayesianFactor(0.2, 5, 0.6) < 1 && applyBayesianFactor(1, 5, 0.6) > 1);
  assert.equal(applyBayesianFactor(1, 5, 0.6, 0.5, () => 0), applyBayesianFactor(1, 5, 0.6) * 0.5);
  assert.equal(applyBayesianFactor(1, 5, 0.6, 0.5, () => 1), applyBayesianFactor(1, 5, 0.6) * 1.5);
  assert.equal(applyBayesianFactor(1, 5, 0.6, 0.5, () => 7), applyBayesianFactor(1, 5, 0.6) * 1.5);
  const execs: Record<string, ExecutorSpec> = {
    a: { command: 'a', family: 'fa', roles: ['impl'], telemetry_pool: 'pool-a' },
    b: { command: 'b', family: 'fb', roles: ['impl'], telemetry_pool: 'pool-b' },
    c: { command: 'c', family: 'fc', roles: ['impl'], coding_tier: 2, telemetry_pool: 'pool-c' },
  };
  const fam = { a: 'fa', b: 'fb', c: 'fc' }, snapshot = tel({ 'pool-a': 10, 'pool-b': 9, 'pool-c': 100 });
  let calls = 0;
  const counting = () => { calls += 1; return 0; };
  assert.deepEqual(rank(['a', 'b', 'c'], { host: 'lab', epsilon: 0, rng: counting }, execs, snapshot, fam).ordered, ['a', 'b', 'c']);
  assert.equal(calls, 0);
  const seq = (values: number[]) => { const queue = [...values]; return () => queue.shift()!; };
  assert.deepEqual(rank(['a', 'b'], { host: 'lab', epsilon: 0.5, rng: seq([0, 1]) }, execs, snapshot, fam).ordered, ['b', 'a']);
  assert.deepEqual(rank(['a', 'b'], { host: 'lab', epsilon: 0.5, rng: seq([0.2, 0.8]) }, execs, snapshot, fam).ordered, ['b', 'a']);
  assert.deepEqual(rank(['a', 'b'], { host: 'lab', epsilon: 0.5, rng: seq([0.9, 0.1]) }, execs, snapshot, fam).ordered, ['a', 'b']);
  // 贝叶斯因子作注水压力的乘子：有历史的小样本向先验收缩，无历史者保持原压力
  const bayes = { a: { raw: 1, runs: 5 }, b: { raw: 0.2, runs: 5 } };
  assert.deepEqual(rank(['b', 'c', 'a'], { host: 'lab', bayes, priorMean: 0.6 }, execs, snapshot, fam).ordered, ['a', 'b', 'c']);
  assert.deepEqual(rank(['b', 'a'], { host: 'lab', bayes, priorMean: 0.6 }, execs, tel({ 'pool-a': 6, 'pool-b': 9, 'pool-c': 100 }), fam).ordered, ['a', 'b']);
  // 探索扰动与贝叶斯乘子都只在同梯队内比较，梯队与 pin 不被跨越
  assert.deepEqual(rank(['c', 'a'], { host: 'lab', epsilon: 0.5, rng: seq([1, 0]) }, execs, snapshot, fam).ordered, ['a', 'c']);
  assert.deepEqual(rank(['b', 'a'], { host: 'lab', pin: 'b', epsilon: 0.5, rng: seq([0, 1]) }, execs, snapshot, fam).ordered, ['b', 'a']);
});

const SANDBOX_ERROR = 'bwrap: Failed to create new namespace: Operation not permitted (EPERM)';
const REVIEWERS: Record<string, ExecutorSpec> = {
  coder: { command: 'coder', family: 'alpha', roles: ['impl'] },
  'rev-a': { command: 'rev-a', family: 'beta', roles: ['review'] },
  'rev-b': { command: 'rev-b', family: 'gamma', roles: ['review'] },
  'rev-c': { command: 'rev-c', family: 'delta', roles: ['review'] },
};
function boot(start: RunnerAdapter['start'], reviewExecutors = ['rev-a', 'rev-b', 'rev-c']) {
  const store = new HufuStore(path.join(tmp(), 'hufu.sqlite'));
  const engine = new HufuEngine(store, adapter({ start }), {
    project: 'p', codingExecutors: ['coder'], reviewExecutors, executors: REVIEWERS,
    families: { coder: 'alpha', 'rev-a': 'beta', 'rev-b': 'gamma', 'rev-c': 'delta' },
    workflow: { review_mode: 'single', review_executors: [], auto_detect_skills: false, enabled_skills: [], extra_instructions: [] },
  });
  return { store, engine };
}
const alive = (req: { dispatch_id: string }): DispatchObservation => ({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' });

test('sandbox init failures fall back to another cross-family reviewer without consuming review_fails', async () => {
  assert.equal(isReviewSandboxInitFailure({ kind: 'error', error_code: 'SPAWN_FAIL', summary: 'CLI spawn failed (ENOENT)' }), true);
  assert.equal(isReviewSandboxInitFailure({ kind: 'error', summary: SANDBOX_ERROR }), true);
  assert.equal(isReviewSandboxInitFailure({ kind: 'done', review: { family: 'beta', head_sha: HEAD, verdict: 'ask', summary_path: '' }, summary: 'sandbox: EPERM while initializing the review sandbox' }), true);
  assert.equal(isReviewSandboxInitFailure({ kind: 'ask', ask: { title: 'sandbox', text: 'EPERM', about: 'review' } }), true);
  assert.equal(isReviewSandboxInitFailure({ kind: 'error', summary: 'worker timeout after 60000ms' }), false);
  assert.equal(isReviewSandboxInitFailure({ kind: 'error', error_code: 'INFRA_TIMEOUT', summary: SANDBOX_ERROR }), false);
  assert.equal(isReviewSandboxInitFailure({ kind: 'error', error_code: 'QUOTA_FREEZE', summary: SANDBOX_ERROR }), false);
  assert.equal(isReviewSandboxInitFailure({ kind: 'done', review: { family: 'beta', head_sha: HEAD, verdict: 'fail', summary_path: '' }, summary: SANDBOX_ERROR }), false);
  assert.equal(isReviewSandboxInitFailure({ kind: 'done', review: { family: 'beta', head_sha: HEAD, verdict: 'pass', summary_path: '' }, summary: 'VERDICT: PASS' }), false);
  assert.equal(isReviewSandboxInitFailure({ kind: 'done', review: { family: 'beta', head_sha: HEAD, verdict: 'ask', summary_path: '' }, summary: 'VERDICT: ASK\n是否要兼容旧接口？' }), false);
  assert.equal(isReviewSandboxInitFailure({ kind: 'done', review: { family: 'beta', head_sha: HEAD, verdict: 'ask', summary_path: '' }, summary: '[P1] src/sandbox.ts 的 sandbox 初始化顺序有误' }), false);
  assert.equal(isReviewSandboxInitFailure({ kind: 'done', review: { family: 'beta', head_sha: HEAD, verdict: 'ask', summary_path: '' }, summary: `sandbox ${'正文'.repeat(400)}` }), false);
  assert.equal(isReviewSandboxInitFailure({ kind: 'error', summary: 'worktree HEAD changed during review' }), false);

  const started: string[] = [];
  const sandboxBoom: RunnerAdapter['start'] = async (req) => {
    if (req.role === 'review' && req.executor === 'rev-a') {
      return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', exit_code: 1, summary: SANDBOX_ERROR };
    }
    started.push(`${req.role}:${req.executor}`);
    return alive(req);
  };
  const { store, engine } = boot(sandboxBoom);
  try {
    store.putTicket(ticket({ id: 'fb', worktree: '/wt/fb' }));
    assert.deepEqual(await engine.beginReviews('fb'), { ok: true, executors: ['rev-a'] });
    const bound = store.lastPayload('fb', 'review_bound')!;
    const failed = store.db.prepare(`SELECT dispatch_id, state, error_code FROM dispatches WHERE ticket_id='fb' AND executor='rev-a'`).get() as { dispatch_id: string; state: string; error_code: string };
    assert.equal(failed.state, 'error');
    assert.equal(failed.error_code, 'SANDBOX_INIT');
    const next = store.inflight().find((d) => d.ticket_id === 'fb')!;
    assert.equal(next.executor, 'rev-b');
    assert.equal(next.role, 'review');
    assert.equal(next.remote_handle, bound.round_handle);
    assert.deepEqual(started, ['review:rev-b']);
    const fallback = store.why('fb').filter((e) => e.event_type === 'review_fallback');
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0]!.dispatch_id, failed.dispatch_id);
    assert.deepEqual([fallback[0]!.payload_json.includes('"from":"rev-a"'), fallback[0]!.payload_json.includes('"to":"rev-b"')], [true, true]);
    assert.equal(store.getTicket('fb')!.state, 'reviewing');
    assert.equal(store.getTicket('fb')!.review_fails, 0);
    assert.equal(store.getTicket('fb')!.pending_input_json.includes('review_fail:'), false);
    assert.deepEqual(store.listOpenCards(), []);
    const rebound = store.lastPayload('fb', 'review_bound')!;
    assert.equal(rebound.round_handle, bound.round_handle);
    assert.deepEqual(rebound.executors, ['rev-b']);
    // 备选审查器通过后，顶替的席位让票正常进入待合入
    await engine.ingest({ schema_version: 1, dispatch_id: next.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, review: { family: 'gamma', head_sha: HEAD, verdict: 'pass', summary_path: '' }, summary: 'VERDICT: PASS' });
    assert.equal(store.getTicket('fb')!.state, 'ready_to_merge');
    assert.equal(store.getTicket('fb')!.reviewed_sha, HEAD);
  } finally { store.db.close(); }

  // 无合格备选异族审查器（只剩同族）→ 走既有 review_stuck 挂卡
  const solo = boot(sandboxBoom, ['rev-a', 'rev-a2']);
  solo.engine.executors = { ...REVIEWERS, 'rev-a2': { command: 'rev-a2', family: 'beta', roles: ['review'] } };
  try {
    solo.store.putTicket(ticket({ id: 'park', worktree: '/wt/park' }));
    assert.equal((await solo.engine.beginReviews('park')).ok, true);
    assert.equal(solo.store.getTicket('park')!.state, 'waiting_human');
    assert.ok(solo.store.listOpenCards().some((c) => c.id === 'card:park:review_stuck:1'));
    assert.equal(solo.store.why('park').some((e) => e.event_type === 'review_fallback'), false);
    assert.equal(solo.store.inflight().length, 0);
  } finally { solo.store.db.close(); }

  // 全部备选都撞沙箱：顺延封顶在审查池长度内，最终挂卡而不是无限换人
  const allBoom: RunnerAdapter['start'] = async (req) => req.role === 'review'
    ? { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', exit_code: 1, summary: SANDBOX_ERROR }
    : alive(req);
  const exhausted = boot(allBoom);
  try {
    exhausted.store.putTicket(ticket({ id: 'loop', worktree: '/wt/loop' }));
    await exhausted.engine.beginReviews('loop');
    assert.equal(exhausted.store.why('loop').filter((e) => e.event_type === 'review_fallback').length, exhausted.engine.reviewPool.length - 1);
    assert.equal(exhausted.store.getTicket('loop')!.state, 'waiting_human');
    assert.equal(exhausted.store.getTicket('loop')!.review_fails, 0);
    assert.ok(exhausted.store.listOpenCards().some((c) => c.id === 'card:loop:review_stuck:1'));
    assert.equal(exhausted.store.inflight().length, 0);
    assert.equal(exhausted.engine.starting.size, 0);
  } finally { exhausted.store.db.close(); }

  // 异常 ASK（无 VERDICT 的沙箱报错）同样顺延；真实 ASK 与 INFRA_TIMEOUT 仍走既有链路
  const askBoom: RunnerAdapter['start'] = async (req) => req.role === 'review' && req.executor === 'rev-a'
    ? { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, summary: 'sandbox EPERM: cannot initialize', review: { family: 'beta', head_sha: HEAD, verdict: 'ask', verdict_invalid: true, summary_path: '' } }
    : alive(req);
  const ask = boot(askBoom);
  try {
    ask.store.putTicket(ticket({ id: 'ask', worktree: '/wt/ask' }));
    await ask.engine.beginReviews('ask');
    assert.equal(ask.store.getTicket('ask')!.state, 'reviewing');
    assert.equal(ask.store.inflight().find((d) => d.ticket_id === 'ask')?.executor, 'rev-b');
    assert.equal(ask.store.why('ask').some((e) => e.event_type === 'review_fallback'), true);
    assert.deepEqual(ask.store.listOpenCards(), []);
  } finally { ask.store.db.close(); }
  const realAsk: RunnerAdapter['start'] = async (req) => req.role === 'review'
    ? { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, summary: 'VERDICT: ASK\nsandbox 相关的旧接口是否需要兼容？', review: { family: 'beta', head_sha: HEAD, verdict: 'ask', summary_path: '' } }
    : alive(req);
  const human = boot(realAsk);
  try {
    human.store.putTicket(ticket({ id: 'real-ask', worktree: '/wt/rask' }));
    await human.engine.beginReviews('real-ask');
    assert.equal(human.store.getTicket('real-ask')!.state, 'waiting_human');
    assert.equal(human.store.why('real-ask').some((e) => e.event_type === 'review_fallback'), false);
    assert.deepEqual(human.store.listOpenCards().map((c) => c.kind), ['ask']);
  } finally { human.store.db.close(); }
  const timeout: RunnerAdapter['start'] = async (req) => req.role === 'review'
    ? { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', error_code: 'INFRA_TIMEOUT', summary: SANDBOX_ERROR }
    : alive(req);
  const stuck = boot(timeout);
  try {
    stuck.store.putTicket(ticket({ id: 'timeout', worktree: '/wt/timeout' }));
    await stuck.engine.beginReviews('timeout');
    assert.equal(stuck.store.getTicket('timeout')!.state, 'waiting_human');
    assert.equal(stuck.store.why('timeout').some((e) => e.event_type === 'review_fallback'), false);
    assert.ok(stuck.store.listOpenCards().some((c) => c.id === 'card:timeout:review_stuck:1'));
  } finally { stuck.store.db.close(); }
});

test('dual review replaces only the sandbox-failed seat and the round still completes', async () => {
  const started: string[] = [];
  const start: RunnerAdapter['start'] = async (req) => {
    if (req.role === 'review' && req.executor === 'rev-b') {
      return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', exit_code: 1, summary: SANDBOX_ERROR };
    }
    started.push(`${req.role}:${req.executor}`);
    return alive(req);
  };
  const store = new HufuStore(path.join(tmp(), 'hufu.sqlite'));
  const engine = new HufuEngine(store, adapter({ start }), {
    project: 'p', codingExecutors: ['coder'], reviewExecutors: ['rev-a', 'rev-b', 'rev-c'], executors: REVIEWERS,
    families: { coder: 'alpha', 'rev-a': 'beta', 'rev-b': 'gamma', 'rev-c': 'delta' },
  });
  try {
    store.putTicket(ticket({ id: 'dual', worktree: '/wt/dual' }));
    assert.deepEqual(await engine.beginReviews('dual'), { ok: true, executors: ['rev-a', 'rev-b'] });
    const bound = store.lastPayload('dual', 'review_bound')!;
    assert.equal(engine.workflow.review_mode, 'dual');
    assert.deepEqual(bound.executors, ['rev-a', 'rev-c']);
    assert.deepEqual(started, ['review:rev-a', 'review:rev-c']);
    const seats = store.db.prepare(`SELECT executor, state, remote_handle FROM dispatches WHERE ticket_id='dual' AND role='review' ORDER BY rowid`).all() as Array<{ executor: string; state: string; remote_handle: string }>;
    assert.deepEqual(seats.map((s) => [s.executor, s.state]), [['rev-a', 'inflight'], ['rev-b', 'error'], ['rev-c', 'inflight']]);
    assert.ok(seats.every((s) => s.remote_handle === bound.round_handle));
    assert.equal(store.getTicket('dual')!.state, 'reviewing');
    assert.equal(store.getTicket('dual')!.review_fails, 0);
    assert.deepEqual(store.listOpenCards(), []);
    for (const d of store.inflight().filter((x) => x.ticket_id === 'dual')) {
      await engine.ingest({ schema_version: 1, dispatch_id: d.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, review: { family: d.family, head_sha: HEAD, verdict: 'pass', summary_path: '' }, summary: 'VERDICT: PASS' });
    }
    assert.equal(store.getTicket('dual')!.state, 'ready_to_merge');
  } finally { store.db.close(); }
});

test('review_fail feedback keeps the executor prefix and carries at least 2000 chars of redacted blockers', async () => {
  const secret = 'sk-' + 'abcdefghijklmnopqrstuvwxyz123456';
  const dir = tmp(), summaryPath = path.join(dir, 'review-summary.md');
  const blockers = ['[P0] src/pay.ts:42 金额为负时仍放行扣款，必须先钳到 0', '[P1] src/pay.ts:77 汇率取整用 Math.floor 导致少算一分钱', '阻断：缺少幂等键，重放请求会重复扣款'];
  const body = Array.from({ length: 40 }, (_, i) => `补充说明 ${i + 1}：${'边界说明文字'.repeat(9)}`).join('\n');
  fs.writeFileSync(summaryPath, [`审查结论先行。token ${secret}`, ...blockers, '## 其他建议', body, 'VERDICT: FAIL'].join('\n'));
  const hint = `（完整审查摘要：${summaryPath}）`;
  const feedback = extractReviewBlockers('fix edge case', summaryPath);
  assert.ok(feedback.startsWith('fix edge case [P0] src/pay.ts:42'), feedback.slice(0, 80));
  assert.equal(feedback.includes(secret), false);
  assert.ok(feedback.includes('[REDACTED_SECRET]'));
  for (const line of blockers) assert.ok(feedback.includes(line), line);
  assert.ok(feedback.endsWith(hint));
  assert.equal(feedback.includes('VERDICT: FAIL'), false);
  const core = [...feedback].length - [...hint].length;
  assert.ok(core >= 2000, `core ${core}`);
  assert.ok([...feedback].length <= FULL_SUMMARY_MAX, `total ${[...feedback].length}`);
  assert.equal(extractReviewBlockers('fix edge case', path.join(dir, 'missing.md')), 'fix edge case');
  assert.equal(extractReviewBlockers('', null), '未提供审查摘要');
  assert.ok(extractReviewBlockers('', summaryPath).startsWith('[P0] src/pay.ts:42'));
  assert.equal([...extractReviewBlockers('x'.repeat(5000), null)].length, FULL_SUMMARY_MAX);
  assert.equal([...extractReviewBlockers('x'.repeat(5000), null, 300)].length, 300);

  // 模型正文放宽到 2400；原始输出兜底仍是诊断噪声，维持 1200
  assert.equal([...runnerResultSummary('审'.repeat(3000), '', '', 0)].length, RUNNER_SUMMARY_MAX);
  assert.equal([...runnerResultSummary('', 'Z'.repeat(1600), '', 0)].length, RAW_TAIL_MAX);

  // 引擎回灌：`review_fail:<executor>:` 前缀保留，阻塞段来自本次派发运行目录内的摘要文件，full_summary 留存上限提到 2400
  const store = new HufuStore(path.join(tmp(), 'hufu.sqlite'));
  try {
    const engine = new HufuEngine(store, adapter(), { project: 'p', families: { 'rev-a': 'beta', alpha: 'alpha' } });
    const receipt = path.join(dir, 'receipt.json');
    const seed = (id: string) => {
      store.putTicket(ticket({ id, state: 'reviewing', head_sha: HEAD }));
      store.insertDispatch(row({ dispatch_id: `${id}-review`, ticket_id: id, executor: 'rev-a', role: 'review', family: 'beta', state: 'inflight', remote_handle: HEAD, finished_at: null, receipt_path: receipt }));
    };
    seed('rf');
    assert.deepEqual(await engine.submitReview('rf', 'rev-a', 'fail', HEAD, 'rf-review', 'fix edge case', undefined, false, summaryPath), { ok: true, voided: false });
    const pending = JSON.parse(store.getTicket('rf')!.pending_input_json) as string[];
    assert.equal(pending.length, 1);
    assert.ok(pending[0]!.startsWith('review_fail:rev-a:fix edge case [P0] src/pay.ts:42'));
    assert.ok(pending[0]!.endsWith(hint));
    assert.ok([...pending[0]!].length <= FULL_SUMMARY_MAX + 'review_fail:rev-a:'.length);
    // 运行目录之外的摘要路径不读，只回灌回执摘要本身
    const elsewhere = path.join(tmp(), 'review-summary.md');
    fs.copyFileSync(summaryPath, elsewhere);
    seed('rf-outside');
    assert.equal((await engine.submitReview('rf-outside', 'rev-a', 'fail', HEAD, 'rf-outside-review', 'fix edge case', undefined, false, elsewhere)).ok, true);
    assert.equal(JSON.parse(store.getTicket('rf-outside')!.pending_input_json)[0], 'review_fail:rev-a:fix edge case');
    // mcp-e2e 的 runner 把审查提示词当 summary_path 回传（与回执同目录）：`review_fail:<executor>:<摘要>` 前缀契约依旧成立
    const e2ePrompt = path.join(dir, 'review-prompt.md');
    fs.writeFileSync(e2ePrompt, ['# 只读审查 t (rev-a) · 第 1/2 轮', '', '- branch: feat', '## 原始需求', '实现功能', 'VERDICT: FAIL'].join('\n'));
    seed('rf-e2e');
    assert.equal((await engine.submitReview('rf-e2e', 'rev-a', 'fail', HEAD, 'rf-e2e-review', 'fix edge case', undefined, false, e2ePrompt)).ok, true);
    const e2ePending = JSON.parse(store.getTicket('rf-e2e')!.pending_input_json)[0] as string;
    assert.ok(e2ePending.startsWith('review_fail:rev-a:fix edge case # 只读审查 t (rev-a)'), e2ePending.slice(0, 120));
    assert.equal(e2ePending.includes('VERDICT: FAIL'), false);
    seed('rf-long');
    assert.equal((await engine.submitReview('rf-long', 'rev-a', 'fail', HEAD, 'rf-long-review', '审'.repeat(2300))).ok, true);
    assert.equal(store.lastPayload('rf-long', 'review_verdict')!.full_summary, '审'.repeat(2300));
    assert.equal(JSON.parse(store.getTicket('rf-long')!.pending_input_json)[0], 'review_fail:rev-a:' + '审'.repeat(2300));
    seed('rf-cap');
    assert.equal((await engine.submitReview('rf-cap', 'rev-a', 'fail', HEAD, 'rf-cap-review', '审'.repeat(2600))).ok, true);
    assert.equal(store.lastPayload('rf-cap', 'review_verdict')!.full_summary, '审'.repeat(2400));
  } finally { store.db.close(); }
});
