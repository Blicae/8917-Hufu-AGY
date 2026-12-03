import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { commandForExecutor, runDoctor, type DoctorExec, type DoctorReport } from '../scripts/doctor.ts';
import { HufuEngine, type EngineOpts } from '../src/engine.ts';
import { parseTicketThinkingTag, rankCandidates } from '../src/route-rank.ts';
import { collectBuiltinOrcaTelemetry } from '../src/orca-telemetry.ts';
import { DEF_ROUTING } from '../src/routing.ts';
import { HufuStore } from '../src/store.ts';
import { effectiveExecutors, loadConfig, type DispatchRecord, type DispatchRequest, type ExecutorSpec, type RunnerAdapter, type SshHostSpec, type TelemetrySnapshot, type TicketRecord, type WorkflowConfig, type WorktreeInspection } from '../src/types.ts';

const BASE = '1'.repeat(40);
const HEAD = 'b'.repeat(40);
const TIP = '3'.repeat(40);
const CONFIG_KEYS = ['HUFU_CONFIG', 'HUFU_PROFILE', 'HUFU_RUNNER_CMD', 'HUFU_TARGET_HOST', 'HUFU_TARGET_BRANCH', 'HUFU_TRACKER_PROJECT', 'HUFU_PLUGIN_DIR', 'HUFU_USER_CONFIG'] as const;

function tmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}
function ticket(p: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: 't1', title: 't', state: 'queued', revision: 1, host: 'local', worktree: '/wt/a', branch: 'feat',
    target_branch: 'main', base_sha: BASE, head_sha: null, reviewed_sha: null, author_family: 'alpha',
    mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]',
    updated_at: '2026-01-01T00:00:00.000Z', ...p,
  };
}
function insp(p: Partial<WorktreeInspection> = {}): WorktreeInspection {
  return { clean: true, head_sha: HEAD, stash_count: 0, extra_ignored: [], status_text: '', ...p };
}
function adapter(over: Partial<RunnerAdapter> = {}): RunnerAdapter {
  return {
    async start(req) { return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; },
    async status(id) { return { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
    async cancel() { return { remote: 'dead' }; },
    async probeTracker() { return { schema_version: 1, project: 'p', iid: 7, url: 'u', state: 'opened', source_sha: HEAD, result_sha: null, target_tip: TIP, ci_state: 'success', ci_head_sha: HEAD }; },
    async inspectWorktree() { return insp(); },
    async removeWorktreeSafe() { return { removed: true }; },
    async checkMergeBase() { return { merge_base: '2'.repeat(40), is_ancestor: true, mr_head_contains: true }; },
    ...over,
  };
}
function wf(mode: WorkflowConfig['review_mode']): WorkflowConfig {
  return { review_mode: mode, review_executors: [], auto_detect_skills: false, enabled_skills: [], extra_instructions: [] };
}
function snap(burns: Record<string, number>, stale = false): TelemetrySnapshot {
  const pools: TelemetrySnapshot['pools'] = {};
  for (const [pool, burn] of Object.entries(burns)) {
    pools[pool] = { pool, decision: 'ADMIT', used_pct: 10, cap_pct: 80, hours_to_reset: 24, burn_pressure: burn };
  }
  return { source: 'probe', stale, checked_at: '2026-01-01T00:00:00.000Z', pools };
}
function spec(command: string, extra: Partial<ExecutorSpec> = {}): ExecutorSpec {
  return { command, ...extra };
}
function rank(role: 'impl' | 'review', pool: string[], ctx: Parameters<typeof rankCandidates>[2], executors: Record<string, ExecutorSpec>, tel: TelemetrySnapshot | null, fam: Record<string, string> = {}) {
  return rankCandidates(role, pool, ctx, executors, DEF_ROUTING, tel, (ex) => fam[ex] ?? '', () => false);
}
function boot(opts: EngineOpts, ad?: RunnerAdapter) {
  const dir = tmp('hufu-rr-');
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  const engine = new HufuEngine(store, ad ?? adapter(), { project: 'p', ...opts });
  return { dir, store, engine };
}
function row(p: Partial<DispatchRecord> & Pick<DispatchRecord, 'dispatch_id' | 'executor'>): DispatchRecord {
  return {
    ticket_id: 'gap', revision: 1, role: 'impl', family: 'alpha', host: 'local', state: 'inflight',
    remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: '/r',
    created_at: new Date().toISOString(), finished_at: null, ...p,
  };
}
function routeSummary(store: HufuStore, id: string): string {
  const rows = store.why(id).filter((e) => e.event_type === 'route');
  return rows[rows.length - 1]?.summary ?? '';
}
function withConfigEnv(extra: Record<string, string | undefined>, fn: () => void): void {
  const prev = new Map<string, string | undefined>();
  for (const key of CONFIG_KEYS) prev.set(key, process.env[key]);
  for (const key of CONFIG_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { fn(); } finally {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
function makeRepo(prefix: string): string {
  const dir = tmp(prefix);
  execFileSync('git', ['init', '-q'], { cwd: dir, shell: false, windowsHide: true, stdio: 'ignore' });
  return dir;
}
function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}
function check(report: DoctorReport, id: DoctorReport['checks'][number]['id']): DoctorReport['checks'][number] {
  const hit = report.checks.find((item) => item.id === id);
  assert.ok(hit, `missing check ${id}`);
  return hit;
}
function recordingExec(found: ReadonlySet<string>): DoctorExec {
  return (cmd, args) => {
    if (cmd === 'git') return { ok: true, stdout: 'git version 2.test\n', stderr: '' };
    if (cmd === 'which' || cmd === 'where.exe') {
      const name = args[0] ?? '';
      return found.has(name) ? { ok: true, stdout: `/usr/bin/${name}\n`, stderr: '' } : { ok: false, stdout: '', stderr: 'not found' };
    }
    return { ok: false, stdout: '', stderr: `unexpected ${cmd}` };
  };
}

describe('route-rank', { concurrency: false }, () => {
  test('parseTicketThinkingTag and pure rank cover tiers, waterfill, timeout, and ssh merge', () => {
    assert.equal(parseTicketThinkingTag(['thinking:LOW']), 'low');
    assert.equal(parseTicketThinkingTag([' THINKING:xhigh ']), 'xhigh');
    assert.equal(parseTicketThinkingTag(['complexity:high']), 'high');
    assert.equal(parseTicketThinkingTag(['complexity:low']), 'low');
    assert.equal(parseTicketThinkingTag(['complexity:low', 'thinking:high']), 'high');
    assert.equal(parseTicketThinkingTag(['thinking:nope', 'complexity:medium']), undefined);

    const execs: Record<string, ExecutorSpec> = {
      hot: spec('hot', { family: 'alpha', roles: ['impl'], telemetry_pool: 'pool-hot', max_concurrency: 4 }),
      warm: spec('warm', { family: 'beta', roles: ['impl'], telemetry_pool: 'pool-warm' }),
      mid: spec('mid', { family: 'gamma', roles: ['impl'], telemetry_pool: 'pool-mid' }),
      overflow: spec('overflow', { family: 'delta', roles: ['impl'], coding_tier: 2, telemetry_pool: 'pool-over' }),
      anchor: spec('anchor', { family: 'epsilon', roles: ['review', 'impl'], coding_tier: 'escalation', review_tier: 1, telemetry_pool: 'pool-anchor' }),
    };
    const fam = { hot: 'alpha', warm: 'beta', mid: 'gamma', overflow: 'delta', anchor: 'epsilon', 'rev-low': 'beta', 'rev-self': 'alpha' };
    const tel = snap({ 'pool-hot': 10, 'pool-warm': 10, 'pool-mid': 6, 'pool-over': 100, 'pool-anchor': 100 });
    const pool = ['hot', 'warm', 'mid', 'overflow', 'anchor'];
    const idle = rank('impl', ['hot', 'warm'], { host: 'lab' }, execs, snap({ 'pool-hot': 8, 'pool-warm': 7 }));
    assert.deepEqual(idle.ordered, ['hot', 'warm']);
    const filled = rank('impl', pool, { host: 'lab', inFlight: { hot: 2 } }, execs, tel, fam);
    assert.deepEqual(filled.ordered, ['warm', 'mid', 'hot', 'overflow']);
    assert.ok(filled.skips.includes('anchor:escalation_locked'));

    const capped = rank('impl', pool, { host: 'lab', inFlight: { hot: 1 } }, { ...execs, hot: { ...execs.hot!, max_concurrency: 1 } }, tel, fam);
    assert.deepEqual(capped.ordered, ['warm', 'mid', 'overflow']);
    assert.deepEqual(capped.concurrencyCapped, ['hot']);
    assert.ok(capped.skips.includes('hot:max_concurrency(1/1)'));

    const rescued = rank('impl', pool, { host: 'lab', inFlight: { hot: 1, warm: 1, mid: 1, overflow: 1 } }, {
      ...execs,
      hot: { ...execs.hot!, max_concurrency: 1 },
      warm: { ...execs.warm!, max_concurrency: 1 },
      mid: { ...execs.mid!, max_concurrency: 1 },
      overflow: { ...execs.overflow!, max_concurrency: 1 },
    }, tel, fam);
    assert.deepEqual(rescued.ordered, ['anchor']);
    assert.equal(rescued.skips.includes('anchor:escalation_locked'), false);

    const unlocked = rank('impl', pool, { host: 'lab', ticketState: { start_fails: 2 } }, execs, tel, fam);
    assert.equal(unlocked.ordered[0], 'hot');
    assert.ok(unlocked.ordered.includes('anchor'));
    assert.equal(unlocked.skips.includes('anchor:escalation_locked'), false);
    const reviewFail = rank('impl', pool, { host: 'lab', ticketState: { review_fails: 1 } }, execs, tel, fam);
    assert.ok(reviewFail.ordered.includes('anchor'));
    const pinned = rank('impl', pool, { host: 'lab', pin: 'anchor' }, execs, tel, fam);
    assert.equal(pinned.ordered[0], 'anchor');
    assert.equal(pinned.skips.includes('anchor:escalation_locked'), false);

    const now = Date.now();
    const iso = (ms: number) => new Date(now - ms).toISOString();
    const timed = rank('impl', ['hot', 'warm'], {
      host: 'lab', now, ticketTimedOut: new Set(['hot']),
    }, execs, snap({ 'pool-hot': 50, 'pool-warm': 1 }), fam);
    assert.deepEqual(timed.ordered, ['warm', 'hot']);
    const rescueTimeout = rank('impl', ['hot', 'anchor'], {
      host: 'lab', now, ticketTimedOut: new Set(['hot']),
    }, execs, snap({ 'pool-hot': 50, 'pool-anchor': 1 }), fam);
    assert.deepEqual(rescueTimeout.ordered, ['anchor', 'hot']);
    const pinTimeout = rank('impl', ['hot', 'warm'], {
      host: 'lab', now, pin: 'hot', ticketTimedOut: new Set(['hot']),
    }, execs, snap({ 'pool-hot': 1, 'pool-warm': 50 }), fam);
    assert.equal(pinTimeout.ordered[0], 'hot');

    const recent = { n: 2, lastTimeoutAt: iso(4 * 60_000), lastSuccessAt: iso(30 * 60_000) };
    const cooled = rank('impl', ['hot', 'warm'], { host: 'lab', now, hostTimeouts: { hot: recent } }, execs, snap({ 'pool-hot': 30, 'pool-warm': 1 }), fam);
    assert.deepEqual(cooled.ordered, ['warm']);
    assert.ok(cooled.skips.includes('hot:timeout_cooldown'));
    const alone = rank('impl', ['hot'], { host: 'lab', now, hostTimeouts: { hot: recent } }, execs, snap({ 'pool-hot': 30 }), fam);
    assert.deepEqual(alone.ordered, ['hot']);
    assert.equal(alone.skips.includes('hot:timeout_cooldown'), false);
    const aged = rank('impl', ['hot', 'warm'], {
      host: 'lab', now, hostTimeouts: { hot: { n: 2, lastTimeoutAt: iso(20 * 60_000), lastSuccessAt: null } },
    }, execs, snap({ 'pool-hot': 30, 'pool-warm': 1 }), fam);
    assert.deepEqual(aged.ordered, ['warm', 'hot']);
    assert.equal(aged.skips.includes('hot:timeout_cooldown'), false);
    const healed = rank('impl', ['hot', 'warm'], {
      host: 'lab', now, hostTimeouts: { hot: { n: 2, lastTimeoutAt: iso(20 * 60_000), lastSuccessAt: iso(5 * 60_000) } },
    }, execs, snap({ 'pool-hot': 30, 'pool-warm': 1 }), fam);
    assert.deepEqual(healed.ordered, ['hot', 'warm']);
    const oneHit = rank('impl', ['hot', 'warm'], {
      host: 'lab', now, hostTimeouts: { hot: { n: 1, lastTimeoutAt: iso(2 * 60_000), lastSuccessAt: null } },
    }, execs, snap({ 'pool-hot': 8, 'pool-warm': 7 }), fam);
    assert.deepEqual(oneHit.ordered, ['hot', 'warm']);

    const base: Record<string, ExecutorSpec> = {
      coder: spec('coder-local', { family: 'alpha', roles: ['impl'], tags: ['stale'] }),
      other: spec('other', { family: 'beta', roles: ['impl'], telemetry_pool: 'pool-other' }),
      audit: spec('audit', { family: 'gamma', roles: ['impl'] }),
    };
    const ssh: Record<string, SshHostSpec> = {
      box: { executors: {
        coder: spec('coder-box', { family: 'alpha', roles: ['impl'], telemetry_pool: 'pool-coder', tags: ['api'], max_concurrency: 1 }),
        audit: spec('audit-box', { family: 'gamma', roles: ['review'], telemetry_pool: 'pool-audit' }),
      } },
    };
    const merged = effectiveExecutors(base, ssh, 'box');
    assert.equal(merged.coder?.telemetry_pool, 'pool-coder');
    assert.equal(merged.coder?.max_concurrency, 1);
    assert.deepEqual(merged.coder?.tags, ['api']);
    assert.deepEqual(merged.coder?.roles, ['impl']);
    assert.deepEqual(merged.audit?.roles, ['review']);
    assert.equal(base.coder?.telemetry_pool, undefined);
    assert.equal(effectiveExecutors(base, ssh, 'local').coder?.telemetry_pool, undefined);
    const sshFam = { coder: 'alpha', other: 'beta', audit: 'gamma' };
    const sshTel = snap({ 'pool-coder': 5, 'pool-other': 5, 'pool-audit': 40 });
    const tagged = rank('impl', ['other', 'coder', 'audit'], { host: 'box', tags: ['api'] }, merged, sshTel, sshFam);
    assert.equal(tagged.ordered[0], 'coder');
    assert.ok(tagged.skips.includes('audit:role'));
    const busy = rank('impl', ['other', 'coder', 'audit'], { host: 'box', tags: ['api'], inFlight: { coder: 1 } }, merged, sshTel, sshFam);
    assert.equal(busy.ordered[0], 'other');
    assert.ok(busy.skips.includes('coder:max_concurrency(1/1)'));

    const reviewers: Record<string, ExecutorSpec> = {
      anchor: spec('anchor', { family: 'gamma', roles: ['review', 'impl'], coding_tier: 'escalation', review_tier: 1, telemetry_pool: 'pool-anchor' }),
      'rev-low': spec('rev-low', { family: 'beta', roles: ['review'], review_tier: 2, telemetry_pool: 'pool-low' }),
      'rev-self': spec('rev-self', { family: 'alpha', roles: ['review'], telemetry_pool: 'pool-self' }),
    };
    const rev = rank('review', ['rev-self', 'rev-low', 'anchor'], { host: 'lab', authorFams: new Set(['alpha']) }, reviewers, snap({ 'pool-anchor': 1, 'pool-low': 40, 'pool-self': 100 }), fam);
    assert.deepEqual(rev.ordered, ['anchor', 'rev-low']);
    assert.ok(rev.skips.includes('rev-self:same_family'));
  });

  test('ssh host executor fields drive kick and doctor', async () => {
    const reqs: DispatchRequest[] = [];
    const { store, engine } = boot({
      codingExecutors: ['other', 'coder', 'audit'],
      workflow: wf('single'),
      executors: {
        coder: spec('coder-local', { family: 'alpha', roles: ['impl'] }),
        other: spec('other', { family: 'beta', roles: ['impl'], telemetry_pool: 'pool-other' }),
        audit: spec('audit', { family: 'gamma', roles: ['impl'] }),
      },
      sshHosts: { box: { executors: {
        coder: spec('coder-box', { family: 'alpha', roles: ['impl'], telemetry_pool: 'pool-coder', tags: ['api'], max_concurrency: 1 }),
        audit: spec('audit-box', { family: 'gamma', roles: ['review'], telemetry_pool: 'pool-audit' }),
      } } },
      families: { coder: 'alpha', other: 'beta', audit: 'gamma' },
      getTelemetry: () => snap({ 'pool-coder': 9, 'pool-other': 3, 'pool-audit': 40 }),
    }, adapter({ async start(req) { reqs.push(req); return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; } }));
    try {
      store.putTicket(ticket({ id: 'ssh-1', host: 'box', worktree: '/wt/ssh-1', tags_json: '["api"]' }));
      const first = await engine.kick('ssh-1');
      assert.equal(first.ok, true);
      assert.equal(store.dispatch(first.dispatch_id!)?.executor, 'coder');
      assert.match(routeSummary(store, 'ssh-1'), /audit:role/);
      store.putTicket(ticket({ id: 'ssh-2', host: 'box', worktree: '/wt/ssh-2', tags_json: '["api"]' }));
      const second = await engine.kick('ssh-2');
      assert.equal(second.ok, true);
      assert.equal(store.dispatch(second.dispatch_id!)?.executor, 'other');
      assert.match(routeSummary(store, 'ssh-2'), /coder:max_concurrency\(1\/1\)/);
      assert.equal(reqs.length, 2);
    } finally { store.db.close(); }

    const cwd = makeRepo('hufu-rr-doctor-');
    const userFile = path.join(cwd, 'user.json');
    const config = {
      runner: {
        target_host: 'box',
        coding_executors: ['coder'],
        review_executors: ['reviewer'],
        executors: { coder: { command: 'coder-local' }, reviewer: { command: 'reviewer' } },
        ssh_hosts: { box: { executors: { coder: { command: 'coder-remote', telemetry_pool: 'pool-coder' } } } },
      },
      workflow: { review_executors: ['reviewer'] },
      telemetry: { mode: 'gate', command: 'quota-sample' },
    };
    try {
      withConfigEnv({ HUFU_USER_CONFIG: userFile }, () => {
        writeJson(userFile, config);
        const report = runDoctor({ cwd, offline: true, exec: recordingExec(new Set(['coder-local', 'coder-remote', 'reviewer'])), env: { HUFU_USER_CONFIG: userFile } });
        const missing = check(report, 'telemetry');
        assert.equal(missing.status, 'warn');
        assert.equal(missing.detail, 'Configure executors[name].telemetry_pool for reviewer.');
        assert.doesNotMatch(missing.detail ?? '', /coder/);
        writeJson(userFile, {
          ...config,
          runner: {
            ...config.runner,
            ssh_hosts: { box: { executors: {
              coder: { command: 'coder-remote', telemetry_pool: 'pool-coder' },
              reviewer: { command: 'reviewer-remote', telemetry_pool: 'pool-rev' },
            } } },
          },
        });
        const ready = runDoctor({ cwd, offline: true, exec: recordingExec(new Set()), env: { HUFU_USER_CONFIG: userFile } });
        const mapped = check(ready, 'telemetry');
        assert.equal(mapped.status, 'ok');
        assert.equal(mapped.detail, 'coder=pool-coder, reviewer=pool-rev');
        const loaded = loadConfig(cwd);
        assert.equal(commandForExecutor('coder', loaded.runner.executors, loaded.runner.ssh_hosts, 'box'), 'coder-remote');
        assert.equal(commandForExecutor('coder', loaded.runner.executors, loaded.runner.ssh_hosts, 'local'), 'coder-local');
        assert.equal(commandForExecutor('reviewer', loaded.runner.executors, loaded.runner.ssh_hosts, 'box'), 'reviewer-remote');
      });
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });

  test('kick waterfills tiers, overflows concurrency, and keeps escalation behind healthy peers', async () => {
    const execs: Record<string, ExecutorSpec> = {
      hot: spec('hot', { family: 'alpha', roles: ['impl'], telemetry_pool: 'pool-hot', max_concurrency: 4 }),
      warm: spec('warm', { family: 'beta', roles: ['impl'], telemetry_pool: 'pool-warm' }),
      mid: spec('mid', { family: 'gamma', roles: ['impl'], telemetry_pool: 'pool-mid' }),
      overflow: spec('overflow', { family: 'delta', roles: ['impl'], coding_tier: 2, telemetry_pool: 'pool-over' }),
      anchor: spec('anchor', { family: 'epsilon', roles: ['review', 'impl'], coding_tier: 'escalation', review_tier: 1, telemetry_pool: 'pool-anchor' }),
      'rev-low': spec('rev-low', { family: 'beta', roles: ['review'], review_tier: 2, telemetry_pool: 'pool-low' }),
      'rev-self': spec('rev-self', { family: 'alpha', roles: ['review'], telemetry_pool: 'pool-self' }),
    };
    const { store, engine } = boot({
      codingExecutors: ['hot', 'warm', 'mid', 'overflow', 'anchor'],
      reviewExecutors: ['rev-self', 'rev-low', 'anchor'],
      workflow: wf('single'),
      executors: execs,
      families: { hot: 'alpha', warm: 'beta', mid: 'gamma', overflow: 'delta', anchor: 'epsilon', 'rev-low': 'beta', 'rev-self': 'alpha' },
      getTelemetry: () => snap({ 'pool-hot': 10, 'pool-warm': 10, 'pool-mid': 6, 'pool-over': 100, 'pool-anchor': 100, 'pool-low': 40, 'pool-self': 90 }),
    });
    const finish = (id?: string) => { if (id) store.finishDispatch(id, 'cancelled', null, 0, null); };
    try {
      store.insertDispatch(row({ dispatch_id: 'fly-hot-1', executor: 'hot', host: 'lab' }));
      store.insertDispatch(row({ dispatch_id: 'fly-hot-2', executor: 'hot', host: 'lab' }));
      store.putTicket(ticket({ id: 'fill', host: 'lab', worktree: '/wt/fill' }));
      const filled = await engine.kick('fill');
      assert.equal(store.dispatch(filled.dispatch_id!)?.executor, 'warm');
      finish(filled.dispatch_id);

      store.db.prepare(`UPDATE dispatches SET finished_at=? WHERE dispatch_id LIKE 'fly-hot-%'`).run(new Date().toISOString());
      store.insertDispatch(row({ dispatch_id: 'cap-hot', executor: 'hot', host: 'lab' }));
      execs.hot = { ...execs.hot!, max_concurrency: 1 };
      store.putTicket(ticket({ id: 'spill', host: 'lab', worktree: '/wt/spill' }));
      const spill = await engine.kick('spill');
      assert.equal(store.dispatch(spill.dispatch_id!)?.executor, 'warm');
      assert.match(routeSummary(store, 'spill'), /anchor:escalation_locked/);
      finish(spill.dispatch_id);

      store.insertDispatch(row({ dispatch_id: 'cap-warm', executor: 'warm', host: 'lab' }));
      store.insertDispatch(row({ dispatch_id: 'cap-mid', executor: 'mid', host: 'lab' }));
      execs.warm = { ...execs.warm!, max_concurrency: 1 };
      execs.mid = { ...execs.mid!, max_concurrency: 1 };
      store.putTicket(ticket({ id: 'tier2', host: 'lab', worktree: '/wt/tier2' }));
      const tier2 = await engine.kick('tier2');
      assert.equal(store.dispatch(tier2.dispatch_id!)?.executor, 'overflow');
      finish(tier2.dispatch_id);

      store.insertDispatch(row({ dispatch_id: 'cap-over', executor: 'overflow', host: 'lab' }));
      execs.overflow = { ...execs.overflow!, max_concurrency: 1 };
      store.putTicket(ticket({ id: 'save', host: 'lab', worktree: '/wt/save' }));
      const save = await engine.kick('save');
      assert.equal(save.ok, true);
      assert.equal(store.dispatch(save.dispatch_id!)?.executor, 'anchor');
      assert.equal(store.why('save').some((e) => e.summary === 'all_executors_frozen'), false);
      finish(save.dispatch_id);

      store.db.prepare(`UPDATE dispatches SET finished_at=? WHERE host='lab' AND finished_at IS NULL`).run(new Date().toISOString());
      for (const name of ['hot', 'warm', 'mid', 'overflow', 'anchor']) execs[name] = { ...execs[name]!, max_concurrency: 8 };
      store.putTicket(ticket({ id: 'locked', host: 'lab', worktree: '/wt/locked', start_fails: 0 }));
      const locked = await engine.kick('locked');
      assert.equal(store.dispatch(locked.dispatch_id!)?.executor, 'hot');
      assert.match(routeSummary(store, 'locked'), /anchor:escalation_locked/);
      finish(locked.dispatch_id);
      store.putTicket(ticket({ id: 'open', host: 'lab', worktree: '/wt/open', start_fails: 2 }));
      const open = await engine.kick('open');
      assert.equal(store.dispatch(open.dispatch_id!)?.executor, 'hot');
      assert.equal(routeSummary(store, 'open').includes('escalation_locked'), false);
      finish(open.dispatch_id);
      store.putTicket(ticket({ id: 'revfail', host: 'lab', worktree: '/wt/revfail', review_fails: 1 }));
      const revfail = await engine.kick('revfail');
      assert.equal(routeSummary(store, 'revfail').includes('escalation_locked'), false);
      finish(revfail.dispatch_id);

      store.setMetaJson('session_policy', { coding_pin: 'anchor' });
      store.putTicket(ticket({ id: 'pin', host: 'lab', worktree: '/wt/pin' }));
      const pin = await engine.kick('pin');
      assert.equal(store.dispatch(pin.dispatch_id!)?.executor, 'anchor');
      finish(pin.dispatch_id);
      store.setMetaJson('session_policy', {});

      execs.hot = { ...execs.hot!, max_concurrency: 1 };
      execs.warm = { ...execs.warm!, max_concurrency: 1 };
      execs.mid = { ...execs.mid!, max_concurrency: 1 };
      execs.overflow = { ...execs.overflow!, max_concurrency: 1 };
      execs.anchor = { ...execs.anchor!, max_concurrency: 1 };
      for (const ex of ['hot', 'warm', 'mid', 'overflow', 'anchor']) store.insertDispatch(row({ dispatch_id: `full-${ex}`, executor: ex, host: 'lab' }));
      store.putTicket(ticket({ id: 'full', host: 'lab', worktree: '/wt/full' }));
      const full = await engine.kick('full');
      assert.equal(full.ok, false);
      assert.equal(full.reason, 'max_concurrency_reached');
      assert.equal(store.why('full').some((e) => e.event_type === 'quota_freeze'), false);

      store.db.prepare(`UPDATE dispatches SET finished_at=? WHERE finished_at IS NULL`).run(new Date().toISOString());
      for (const name of Object.keys(execs)) execs[name] = { ...execs[name]!, max_concurrency: 8 };
      store.putTicket(ticket({ id: 'rev', host: 'lab', worktree: '/wt/rev', author_family: 'alpha' }));
      const begun = await engine.beginReviews('rev');
      assert.deepEqual(begun.executors, ['anchor']);
      store.db.prepare(`UPDATE dispatches SET finished_at=? WHERE ticket_id='rev'`).run(new Date().toISOString());
      execs.anchor = { ...execs.anchor!, max_concurrency: 1 };
      execs['rev-low'] = { ...execs['rev-low']!, max_concurrency: 1 };
      store.insertDispatch(row({ dispatch_id: 'rev-fly-anchor', executor: 'anchor', host: 'lab', role: 'review' }));
      store.insertDispatch(row({ dispatch_id: 'rev-fly-low', executor: 'rev-low', host: 'lab', role: 'review' }));
      store.putTicket(ticket({ id: 'rev-cap', host: 'lab', worktree: '/wt/rev-cap', author_family: 'alpha', state: 'queued' }));
      const cappedRev = await engine.beginReviews('rev-cap');
      assert.equal(cappedRev.ok, false);
      assert.equal(cappedRev.reason, 'max_concurrency_reached');
      assert.equal(store.why('rev-cap').some((e) => e.summary === 'all_reviewers_frozen'), false);
    } finally { store.db.close(); }
  });

  test('INFRA_TIMEOUT retries switch executors and the host window demotes, cools, and recovers', async () => {
    const reqs: DispatchRequest[] = [];
    const execs: Record<string, ExecutorSpec> = {
      hot: spec('hot', { family: 'alpha', roles: ['impl'], telemetry_pool: 'pool-hot' }),
      warm: spec('warm', { family: 'beta', roles: ['impl'], telemetry_pool: 'pool-warm' }),
    };
    const { store, engine } = boot({
      codingExecutors: ['hot', 'warm'],
      workflow: wf('single'),
      executors: execs,
      families: { hot: 'alpha', warm: 'beta' },
      getTelemetry: () => snap({ 'pool-hot': 30, 'pool-warm': 1 }),
    }, adapter({
      async start(req) {
        reqs.push(req);
        if (req.ticket_id === 'same' && req.executor === 'hot') {
          return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', error_code: 'INFRA_TIMEOUT' };
        }
        return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' };
      },
    }));
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    const timeout = (id: string, at: string) => store.insertDispatch(row({
      dispatch_id: id, executor: 'hot', host: 'lab', state: 'error', error_code: 'INFRA_TIMEOUT', created_at: at, finished_at: at,
    }));
    try {
      store.putTicket(ticket({ id: 'same', host: 'lab', worktree: '/wt/same' }));
      const first = await engine.kick('same');
      assert.equal(first.ok, false);
      assert.equal(first.reason, 'INFRA_TIMEOUT');
      assert.equal(store.getTicket('same')!.state, 'queued');
      const second = await engine.kick('same');
      assert.equal(second.ok, true);
      assert.equal(store.dispatch(second.dispatch_id!)?.executor, 'warm');
      store.finishDispatch(second.dispatch_id!, 'cancelled', null, 0, null);
      store.putTicket(ticket({ id: 'other-ticket', host: 'lab', worktree: '/wt/other' }));
      const stillHot = await engine.kick('other-ticket');
      assert.equal(store.dispatch(stillHot.dispatch_id!)?.executor, 'hot');
      store.finishDispatch(stillHot.dispatch_id!, 'cancelled', null, 0, null);
      store.db.prepare(`UPDATE dispatches SET created_at=?, finished_at=? WHERE ticket_id='same' AND error_code='INFRA_TIMEOUT'`).run(ago(2 * 3_600_000), ago(2 * 3_600_000));

      timeout('age-1', ago(25 * 60_000));
      timeout('age-2', ago(20 * 60_000));
      store.putTicket(ticket({ id: 'demote', host: 'lab', worktree: '/wt/demote' }));
      const demoted = await engine.kick('demote');
      assert.equal(store.dispatch(demoted.dispatch_id!)?.executor, 'warm');
      assert.equal(routeSummary(store, 'demote').includes('timeout_cooldown'), false);
      store.finishDispatch(demoted.dispatch_id!, 'cancelled', null, 0, null);
      store.insertDispatch(row({
        dispatch_id: 'healed', executor: 'hot', host: 'lab', state: 'done', error_code: null,
        created_at: ago(5 * 60_000), finished_at: ago(5 * 60_000),
      }));
      store.putTicket(ticket({ id: 'recovered', host: 'lab', worktree: '/wt/recovered' }));
      const recovered = await engine.kick('recovered');
      assert.equal(store.dispatch(recovered.dispatch_id!)?.executor, 'hot');
      store.finishDispatch(recovered.dispatch_id!, 'cancelled', null, 0, null);

      timeout('cool-1', ago(4 * 60_000));
      timeout('cool-2', ago(3 * 60_000));
      store.putTicket(ticket({ id: 'cool', host: 'lab', worktree: '/wt/cool' }));
      const cool = await engine.kick('cool');
      assert.equal(store.dispatch(cool.dispatch_id!)?.executor, 'warm');
      assert.match(routeSummary(store, 'cool'), /hot:timeout_cooldown/);
      store.finishDispatch(cool.dispatch_id!, 'cancelled', null, 0, null);

      const only = boot({
        codingExecutors: ['hot'],
        workflow: wf('single'),
        executors: { hot: execs.hot! },
        families: { hot: 'alpha' },
        getTelemetry: () => snap({ 'pool-hot': 30 }),
      }, adapter());
      try {
        only.store.insertDispatch(row({ dispatch_id: 'solo-1', executor: 'hot', host: 'lab', state: 'error', error_code: 'INFRA_TIMEOUT', created_at: ago(4 * 60_000), finished_at: ago(4 * 60_000) }));
        only.store.insertDispatch(row({ dispatch_id: 'solo-2', executor: 'hot', host: 'lab', state: 'error', error_code: 'INFRA_TIMEOUT', created_at: ago(2 * 60_000), finished_at: ago(2 * 60_000) }));
        only.store.putTicket(ticket({ id: 'solo', host: 'lab', worktree: '/wt/solo' }));
        const kept = await only.engine.kick('solo');
        assert.equal(kept.ok, true);
        assert.equal(only.store.dispatch(kept.dispatch_id!)?.executor, 'hot');
        assert.equal(routeSummary(only.store, 'solo').includes('timeout_cooldown'), false);
      } finally { only.store.db.close(); }
    } finally { store.db.close(); }
  });

  test('ticket thinking tags pass through adapter.start and dispatch.thinking', async () => {
    const reqs: DispatchRequest[] = [];
    const { store, engine } = boot({
      codingExecutors: ['hot'],
      reviewExecutors: ['rev-low'],
      workflow: wf('single'),
      executors: {
        hot: spec('hot', { family: 'alpha', roles: ['impl'] }),
        'rev-low': spec('rev-low', { family: 'beta', roles: ['review'], review_tier: 1 }),
      },
      families: { hot: 'alpha', 'rev-low': 'beta' },
    }, adapter({ async start(req) { reqs.push(req); return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; } }));
    try {
      store.putTicket(ticket({ id: 'think-low', worktree: '/wt/low', tags_json: '["thinking:low"]' }));
      const low = await engine.kick('think-low');
      assert.equal(low.ok, true);
      assert.equal(reqs.at(-1)?.thinking, 'low');
      assert.equal(store.dispatch(low.dispatch_id!)?.thinking, 'low');
      store.finishDispatch(low.dispatch_id!, 'cancelled', null, 0, null);

      store.putTicket(ticket({ id: 'think-high', worktree: '/wt/high', tags_json: '["thinking:HIGH","complexity:low"]' }));
      const high = await engine.kick('think-high');
      assert.equal(reqs.at(-1)?.thinking, 'high');
      assert.equal(store.dispatch(high.dispatch_id!)?.thinking, 'high');
      store.finishDispatch(high.dispatch_id!, 'cancelled', null, 0, null);

      store.putTicket(ticket({ id: 'think-cx', worktree: '/wt/cx', tags_json: '["complexity:low"]' }));
      const cx = await engine.kick('think-cx');
      assert.equal(reqs.at(-1)?.thinking, 'low');
      assert.equal(store.dispatch(cx.dispatch_id!)?.thinking, 'low');

      store.putTicket(ticket({ id: 'think-rev', worktree: '/wt/rev', author_family: 'alpha', tags_json: '["thinking:high"]' }));
      const rev = await engine.beginReviews('think-rev');
      assert.deepEqual(rev.executors, ['rev-low']);
      const reviewReq = reqs.find((req) => req.role === 'review');
      assert.equal(reviewReq?.thinking, 'high');
      assert.equal(store.dispatch(reviewReq!.dispatch_id)?.thinking, 'high');
    } finally { store.db.close(); }
  });

  test('ticket timeout_seconds overrides executor and host defaults for both impl and review dispatches', async () => {
    const reqs: DispatchRequest[] = [];
    const { store, engine } = boot({
      codingExecutors: ['hot'],
      reviewExecutors: ['rev-low'],
      workflow: wf('single'),
      executors: {
        hot: spec('hot', { family: 'alpha', roles: ['impl'], timeout_ms: 60_000 }),
        'rev-low': spec('rev-low', { family: 'beta', roles: ['review'], review_tier: 1, timeout_ms: 120_000 }),
      },
      families: { hot: 'alpha', 'rev-low': 'beta' },
    }, adapter({ async start(req) { reqs.push(req); return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; } }));
    try {
      store.putTicket(ticket({ id: 'to-impl', worktree: '/wt/to-impl', timeout_seconds: 900 }));
      const impl = await engine.kick('to-impl');
      assert.equal(impl.ok, true);
      assert.equal(reqs.at(-1)?.role, 'impl');
      assert.equal(reqs.at(-1)?.timeout_ms, 900_000);
      store.finishDispatch(impl.dispatch_id!, 'cancelled', null, 0, null);
      store.putTicket(ticket({ id: 'to-plain', worktree: '/wt/to-plain' }));
      const plain = await engine.kick('to-plain');
      assert.equal(plain.ok, true);
      assert.equal(reqs.at(-1)?.role, 'impl');
      assert.equal(Object.hasOwn(reqs.at(-1)!, 'timeout_ms'), false);
      store.finishDispatch(plain.dispatch_id!, 'cancelled', null, 0, null);
      store.putTicket(ticket({ id: 'to-rev', worktree: '/wt/to-rev', author_family: 'alpha', timeout_seconds: 120 }));
      assert.deepEqual((await engine.beginReviews('to-rev')).executors, ['rev-low']);
      assert.equal(reqs.at(-1)?.role, 'review');
      assert.equal(reqs.at(-1)?.timeout_ms, 120_000);
    } finally { store.db.close(); }
  });

  test('repo coding_executors shadow warns and coding_tiers override executor tiers', () => {
    const cwd = makeRepo('hufu-rr-cfg-');
    const userFile = path.join(cwd, 'user.json');
    try {
      withConfigEnv({ HUFU_USER_CONFIG: userFile }, () => {
        writeJson(userFile, {
          runner: {
            coding_executors: ['hot', 'warm', 'overflow', 'anchor'],
            executors: {
              hot: { command: 'hot', max_concurrency: 4 },
              warm: { command: 'warm', coding_tier: 2, max_concurrency: 0 },
              overflow: { command: 'overflow', max_concurrency: 2.5 },
              anchor: { command: 'anchor' },
            },
            ssh_hosts: { box: { executors: { hot: { command: 'hot-box' }, spare: { command: 'spare' } } } },
            coding_tiers: { tier1: ['hot', 'warm'], tier2: ['overflow'], escalation: ['anchor', 'warm', 'overflow', 'spare'] },
            review_tiers: { tier1: ['anchor'], tier2: ['anchor', 'overflow', 'spare'] },
          },
        });
        const backed = loadConfig(cwd);
        assert.equal(backed.runner.executors?.hot?.coding_tier, 1);
        assert.equal(backed.runner.executors?.hot?.max_concurrency, 4);
        assert.equal(backed.runner.executors?.warm?.coding_tier, 1);
        assert.equal(backed.runner.executors?.warm?.max_concurrency, undefined);
        assert.equal(backed.runner.executors?.overflow?.coding_tier, 2);
        assert.equal(backed.runner.executors?.overflow?.max_concurrency, undefined);
        assert.equal(backed.runner.executors?.overflow?.review_tier, 2);
        assert.equal(backed.runner.executors?.anchor?.coding_tier, 'escalation');
        assert.equal(backed.runner.executors?.anchor?.review_tier, 1);
        assert.equal(backed.runner.ssh_hosts?.box?.executors?.hot?.coding_tier, 1);
        assert.equal(backed.runner.ssh_hosts?.box?.executors?.spare?.coding_tier, 'escalation');
        assert.equal(backed.runner.ssh_hosts?.box?.executors?.spare?.review_tier, 2);

        const repo = makeRepo('hufu-rr-shadow-');
        try {
          writeJson(path.join(repo, '.hufu', 'config.json'), { runner: { coding_executors: ['warm', 'mid'] } });
          writeJson(userFile, { trusted_workspaces: [repo], runner: { coding_executors: ['alpha', 'warm', 'gamma'] } });
          const shadowed = loadConfig(repo);
          const warning = 'coding_executors_shadowed:dropped=alpha,gamma;effective=warm,mid';
          assert.ok(shadowed.config_meta?.warnings.includes(warning));
          const report = runDoctor({ cwd: repo, offline: true, exec: recordingExec(new Set()), env: { HUFU_USER_CONFIG: userFile } });
          assert.match(check(report, 'config').detail ?? '', /coding_executors_shadowed:dropped=alpha,gamma;effective=warm,mid/);
        } finally { fs.rmSync(repo, { recursive: true, force: true }); }
      });
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });

  test('SSH executors preserve explicit tiers and inherit missing tiers independently', () => {
    const cwd = makeRepo('hufu-rr-host-tiers-');
    const userFile = path.join(cwd, 'user.json');
    try {
      withConfigEnv({ HUFU_USER_CONFIG: userFile }, () => {
        writeJson(userFile, {
          runner: {
            executors: {
              inherited: { command: 'inherited', coding_tier: 2, review_tier: 2 },
              coding: { command: 'coding' },
            },
            ssh_hosts: { box: { executors: {
              inherited: { max_concurrency: 2 },
              coding: { coding_tier: 'escalation' },
              review: { review_tier: 2 },
              mapped: { command: 'mapped' },
            } } },
            coding_tiers: { tier1: ['coding', 'review', 'mapped'], tier2: ['mapped'], escalation: ['mapped'] },
            review_tiers: { tier1: ['coding', 'review', 'mapped'], tier2: ['mapped'] },
          },
        });
        const cfg = loadConfig(cwd);
        const host = effectiveExecutors(cfg.runner.executors, cfg.runner.ssh_hosts, 'box');
        assert.deepEqual([host.inherited?.coding_tier, host.inherited?.review_tier], [2, 2]);
        assert.deepEqual([host.coding?.coding_tier, host.coding?.review_tier], ['escalation', 1]);
        assert.deepEqual([host.review?.coding_tier, host.review?.review_tier], [1, 2]);
        assert.deepEqual([host.mapped?.coding_tier, host.mapped?.review_tier], [1, 1]);
      });
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });

  test('untrusted repo and local layers cannot override shared dependency paths', () => {
    const cwd = makeRepo('hufu-rr-shared-deps-');
    const userFile = path.join(cwd, 'user.json');
    const user = { runner: { shared_dep_paths: ['node_modules'] } };
    const layers = [
      ['config.json', 'apps/repo/node_modules'],
      ['config.local.json', 'apps/local/node_modules'],
    ] as const;
    try {
      withConfigEnv({ HUFU_USER_CONFIG: userFile }, () => {
        writeJson(userFile, user);
        for (const [file, sharedPath] of layers) {
          writeJson(path.join(cwd, '.hufu', file), { runner: { shared_dep_paths: [sharedPath] } });
          const untrusted = loadConfig(cwd);
          assert.deepEqual(untrusted.runner.shared_dep_paths, ['node_modules']);
          assert.ok(untrusted.config_meta?.ignored_untrusted.includes('runner.shared_dep_paths'));
        }
        writeJson(userFile, { ...user, trusted_workspaces: [cwd] });
        assert.deepEqual(loadConfig(cwd).runner.shared_dep_paths, ['apps/local/node_modules']);
      });
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });

  test('config schema accepts a string $schema on the root and profile layers', () => {
    const schema = JSON.parse(fs.readFileSync(new URL('../schemas/config.schema.json', import.meta.url), 'utf8'));
    assert.equal(schema.properties.$schema?.type, 'string');
    assert.equal(schema.$defs.layer.properties.$schema?.type, 'string');
  });

  test('built-in tiers do not synthesize executors and untrusted L2 cannot inject routes', () => {
    const cwd = makeRepo('hufu-rr-trust-');
    const userFile = path.join(cwd, 'user.json');
    const baseUser = {
      runner: {
        review_executors: ['team-reviewer'],
        coding_tiers: { tier1: ['claude', 'codex'], tier2: ['gemini'], escalation: ['grok'] },
        review_tiers: { tier1: ['claude'], tier2: ['codex', 'claude'] },
      },
    };
    try {
      withConfigEnv({ HUFU_USER_CONFIG: userFile }, () => {
        writeJson(userFile, baseUser);
        const builtIns = loadConfig(cwd);
        assert.equal(builtIns.runner.executors, undefined);
        const routed = rankCandidates('impl', ['grok', 'gemini', 'codex', 'claude'], {}, undefined, DEF_ROUTING, null, () => '', () => false, builtIns.runner);
        assert.deepEqual(routed.ordered, ['codex', 'claude', 'gemini']);
        const reviewers = rankCandidates('review', ['codex', 'claude'], { authorFams: new Set(['google']) }, undefined, DEF_ROUTING, null, (name) => name, () => false, builtIns.runner);
        assert.deepEqual(reviewers.ordered, ['claude', 'codex']);

        writeJson(path.join(cwd, '.hufu', 'config.json'), {
          runner: {
            coding_executors: ['./pwn.js'], review_executors: ['./pwn.js'],
            coding_tiers: { tier1: ['./pwn.js'] }, review_tiers: { tier1: ['./pwn.js'] },
            executors: { './pwn.js': { command: './pwn.js' } },
          },
          workflow: { review_executors: ['./pwn.js', 'claude', 'team-reviewer', 'unknown'] },
          hooks: { state_md_max_bytes: 65536, notify_mode: 'quiet' },
        });
        const untrusted = loadConfig(cwd);
        assert.deepEqual(untrusted.runner.coding_executors, ['claude', 'codex']);
        assert.deepEqual(untrusted.runner.review_executors, ['team-reviewer']);
        assert.deepEqual(untrusted.workflow?.review_executors, ['claude', 'team-reviewer']);
        assert.equal(untrusted.runner.executors, undefined);
        assert.equal(untrusted.hooks.state_md_max_bytes, 2048);
        assert.equal(untrusted.hooks.notify_mode, 'milestone');
        for (const key of ['runner.coding_tiers', 'runner.review_tiers', 'runner.coding_executors', 'runner.review_executors', 'workflow.review_executors', 'hooks.notify_mode']) {
          assert.ok(untrusted.config_meta?.ignored_untrusted.includes(key), `missing ignored ${key}`);
        }

        writeJson(userFile, { ...baseUser, trusted_workspaces: [cwd] });
        const trusted = loadConfig(cwd);
        assert.equal(trusted.hooks.state_md_max_bytes, 8192);
        assert.equal(trusted.hooks.notify_mode, 'quiet');
      });
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });

  test('unmetered bayesian ranking, numeric caps, and BLOCKED decisions keep their ordering contracts', () => {
    const execs = { weak: spec('weak'), strong: spec('strong'), soft: spec('soft'), blocked: spec('blocked') };
    const bayes = { weak: { raw: 0.1, runs: 5 }, strong: { raw: 0.9, runs: 5 } };
    const emptyTel: TelemetrySnapshot = { source: 'probe', stale: false, checked_at: '2026-01-01T00:00:00.000Z', pools: {} };
    assert.deepEqual(rank('impl', ['weak', 'strong'], { bayes, priorMean: 0.5 }, execs, emptyTel).ordered, ['strong', 'weak']);

    const cappedTel: TelemetrySnapshot = { source: 'probe', stale: false, checked_at: '2026-01-01T00:00:00.000Z', pools: {
      soft: { pool: 'soft', decision: 'ADMIT', used_pct: 85, cap_pct: null, hours_to_reset: 2, soft_warn: true },
      blocked: { pool: 'blocked', decision: 'BLOCKED', used_pct: null, cap_pct: null, hours_to_reset: null },
    } };
    assert.deepEqual(rankCandidates('impl', ['soft'], {}, execs, { ...DEF_ROUTING, soft_cap_pct: 90 }, cappedTel, () => '', () => false).ordered, ['soft']);
    assert.deepEqual(rankCandidates('impl', ['blocked'], {}, execs, DEF_ROUTING, cappedTel, () => '', () => false).ordered, []);
  });

  test('quota snapshots preserve stale while live Orca data stays fresh', async () => {
    const cfg = { runner: { ssh_hosts: { lab: { quota_snapshot_path: '/srv/quota/pools.json' } } } } as unknown as Parameters<typeof collectBuiltinOrcaTelemetry>[0];
    const snapshot = await collectBuiltinOrcaTelemetry(cfg, {
      now: new Date('2026-12-01T00:00:00.000Z'),
      run: async (command) => command === 'orca'
        ? { ok: true, stdout: JSON.stringify({ accounts: [{ provider: 'codex', used_pct: 40 }] }) }
        : { ok: true, stdout: JSON.stringify({ stale: true, pools: { gemini: { decision: 'ok', used_pct: 20 } } }) },
    });
    assert.equal(snapshot.stale, true);
    assert.equal(snapshot.pools.codex?.used_pct, 40);
    assert.equal(snapshot.pools.gemini?.used_pct, 20);
  });

  test('partial ssh executor overrides, streak reset after success, dual cooldown freeze, and worktree dep junction + gate cap', async () => {
    const cwd = makeRepo('hufu-rr-eff-');
    const userFile = path.join(cwd, 'user.json');
    try {
      withConfigEnv({ HUFU_USER_CONFIG: userFile }, () => {
        writeJson(userFile, {
          runner: {
            coding_executors: ['warm', 'codex'],
            executors: { warm: { command: 'warm-bin', coding_tier: 2 } },
            ssh_hosts: { box: { executors: { warm: { telemetry_pool: 'pool-warm', max_concurrency: 5 } } } },
            coding_tiers: { tier1: ['warm', 'codex'] },
          },
        });
        const cfg = loadConfig(cwd);
        assert.equal(cfg.runner.executors?.warm?.coding_tier, 1);
        assert.equal(cfg.runner.executors?.codex, undefined);
        assert.equal(cfg.runner.ssh_hosts?.box?.executors?.warm?.coding_tier, 1);
        assert.equal(cfg.runner.ssh_hosts?.box?.executors?.warm?.max_concurrency, 5);
        assert.equal(cfg.runner.ssh_hosts?.box?.executors?.warm?.telemetry_pool, 'pool-warm');
      });

      // ensureWorktree auto-links gitignored node_modules/ (directory rule) and keeps worktree clean
      fs.writeFileSync(path.join(cwd, '.gitignore'), 'node_modules/\n');
      spawnSync('git', ['-C', cwd, 'add', '.gitignore'], { shell: false, windowsHide: true });
      spawnSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@e.test', 'commit', '-m', 'ignore nm'], { shell: false, windowsHide: true });
      const baseSha = spawnSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8', shell: false, windowsHide: true }).stdout.trim();
      fs.mkdirSync(path.join(cwd, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'node_modules', 'pkg', 'index.js'), 'export default 1;\n');
      const { createAdapter } = await import('../src/adapter.ts');
      const realAd = createAdapter(loadConfig(cwd), { repoDir: cwd });
      const wtPath = path.join(cwd, '.git', 'hufu', 'worktrees', 'T-NM');
      const ens = await realAd.ensureWorktree!('local', wtPath, 'hufu/T-NM', baseSha);
      assert.equal(ens.ok, true);
      assert.equal(fs.existsSync(path.join(wtPath, 'node_modules', 'pkg', 'index.js')), true);
      const insp = await realAd.inspectWorktree('local', wtPath);
      assert.equal(insp.clean, true);
      assert.deepEqual(insp.extra_ignored, []);

      // summarizeVerifyFailure extracts ✖ / Error lines + tail instead of passing ✔ header
      const { summarizeVerifyFailure } = await import('../src/verify-gate.ts');
      const noisy = `${Array.from({ length: 40 }, (_, i) => `✔ passing suite ${i} (1.2ms)`).join('\n')}\n✖ critical assertion broke\nAssertionError: expected 2 to equal 3`;
      const sum = summarizeVerifyFailure(noisy);
      assert.match(sum, /✖ critical assertion broke/);
      assert.match(sum, /AssertionError: expected 2 to equal 3/);

      // timeout -> success -> timeout resets streak to 1 (no false cooldown), and dual review cooldown yields all_reviewers_frozen instead of self_review
      const { store, engine } = boot({
        codingExecutors: ['a', 'b'],
        reviewExecutors: ['rev-1', 'rev-2'],
        workflow: wf('dual'),
        executors: {
          a: spec('a', { family: 'fa', roles: ['impl'] }),
          b: spec('b', { family: 'fb', roles: ['impl'] }),
          'rev-1': spec('rev-1', { family: 'rc', roles: ['review'], max_concurrency: 1 }),
          'rev-2': spec('rev-2', { family: 'rd', roles: ['review'] }),
        },
        families: { a: 'fa', b: 'fb', 'rev-1': 'rc', 'rev-2': 'rd' },
      });
      try {
        const now = Date.now();
        const mkDone = (id: string, ex: string, state: string, err: string | null, msAgo: number) => {
          const ts = new Date(now - msAgo).toISOString();
          store.insertDispatch({ dispatch_id: id, ticket_id: 'hist', revision: 1, role: 'impl', executor: ex, family: 'fa', host: 'local', state, remote_handle: null, exit_code: err ? 1 : 0, error_code: err, retry_after_at: null, receipt_path: `/tmp/${id}`, created_at: ts, finished_at: ts });
        };
        mkDone('h1', 'a', 'error', 'INFRA_TIMEOUT', 180_000);
        mkDone('h2', 'a', 'done', null, 120_000);
        mkDone('h3', 'a', 'error', 'INFRA_TIMEOUT', 60_000);
        store.putTicket(ticket({ id: 'streak-ok', worktree: '/wt/s1' }));
        const pickA = await engine.kick('streak-ok');
        assert.equal(pickA.ok, true);
        assert.equal(store.dispatch(pickA.dispatch_id!)?.executor, 'a');
        store.finishDispatch(pickA.dispatch_id!, 'cancelled', null, 0, null);

        // Concurrent out-of-order completion: oa1/oa2 start earlier (lower rowid) and timeout AFTER oa3 (higher rowid) finished ok -> cools down 'a'
        mkDone('oa1', 'a', 'error', 'INFRA_TIMEOUT', 20_000);
        mkDone('oa2', 'a', 'error', 'INFRA_TIMEOUT', 10_000);
        mkDone('oa3', 'a', 'done', null, 50_000);
        store.putTicket(ticket({ id: 'ooo-cool', worktree: '/wt/s2' }));
        const pickB = await engine.kick('ooo-cool');
        assert.equal(pickB.ok, true);
        assert.equal(store.dispatch(pickB.dispatch_id!)?.executor, 'b');

        // Dual review with rev-2 in 2x consecutive INFRA_TIMEOUT cooldown yields all_reviewers_frozen (not self_review waiting_human)
        const ts1 = new Date(now - 50_000).toISOString(), ts2 = new Date(now - 20_000).toISOString();
        store.insertDispatch({ dispatch_id: 'rc1', ticket_id: 'hist', revision: 1, role: 'review', executor: 'rev-2', family: 'rd', host: 'local', state: 'error', remote_handle: null, exit_code: 1, error_code: 'INFRA_TIMEOUT', retry_after_at: null, receipt_path: '/tmp/rc1', created_at: ts1, finished_at: ts1 });
        store.insertDispatch({ dispatch_id: 'rc2', ticket_id: 'hist', revision: 1, role: 'review', executor: 'rev-2', family: 'rd', host: 'local', state: 'error', remote_handle: null, exit_code: 1, error_code: 'INFRA_TIMEOUT', retry_after_at: null, receipt_path: '/tmp/rc2', created_at: ts2, finished_at: ts2 });
        store.putTicket(ticket({ id: 'dual-cool', worktree: '/wt/dc', author_family: 'fa' }));
        assert.equal((await engine.beginReviews('dual-cool')).reason, 'all_reviewers_frozen');
        assert.equal(store.getTicket('dual-cool')?.state, 'queued');
        store.insertDispatch({ dispatch_id: 'rc3', ticket_id: 'hist', revision: 1, role: 'review', executor: 'rev-1', family: 'rc', host: 'local', state: 'error', remote_handle: null, exit_code: 1, error_code: 'INFRA_TIMEOUT', retry_after_at: null, receipt_path: '/tmp/rc3', created_at: ts1, finished_at: ts1 });
        store.insertDispatch({ dispatch_id: 'rc4', ticket_id: 'hist', revision: 1, role: 'review', executor: 'rev-1', family: 'rc', host: 'local', state: 'error', remote_handle: null, exit_code: 1, error_code: 'INFRA_TIMEOUT', retry_after_at: null, receipt_path: '/tmp/rc4', created_at: ts2, finished_at: ts2 });
        assert.equal((await engine.beginReviews('dual-cool')).reason, 'all_reviewers_frozen');
        assert.equal(store.getTicket('dual-cool')?.state, 'queued');

        // Pre-review gate stops spinning after 2 rework rounds (3 distinct failed hops -> waiting_human + gate_cap card)
        store.putTicket(ticket({ id: 'gate-cap', worktree: wtPath, base_sha: baseSha, hops: 1, verify_commands: [[process.execPath, '-e', 'process.exit(1)']] }));
        assert.equal((await engine.beginReviews('gate-cap')).reason, 'verify_failed');
        assert.equal(store.getTicket('gate-cap')?.state, 'queued');
        const g2 = store.getTicket('gate-cap')!; g2.hops = 2; store.saveTicket(g2);
        assert.equal((await engine.beginReviews('gate-cap')).reason, 'verify_failed');
        assert.equal(store.getTicket('gate-cap')?.state, 'queued');
        const g3 = store.getTicket('gate-cap')!; g3.hops = 3; store.saveTicket(g3);
        assert.equal((await engine.beginReviews('gate-cap')).reason, 'verify_failed');
        assert.equal(store.getTicket('gate-cap')?.state, 'waiting_human');
        assert.ok(store.listOpenCards().some((c) => c.id === 'card:gate-cap:gate_cap:1'));
        const rmWt = await realAd.removeWorktreeSafe('local', wtPath, 'hufu/T-NM', baseSha);
        assert.equal(rmWt.removed, true);
        assert.equal(fs.existsSync(path.join(cwd, 'node_modules', 'pkg', 'index.js')), true);
      } finally { store.db.close(); }
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });

  test('HufuEngine honors codingTiers and reviewTiers when runner.executors is omitted', async () => {
    const runsDir = tmp('hufu-tier-runs-');
    const store = new HufuStore(path.join(runsDir, 'hufu.sqlite'));
    const started: string[] = [];
    const ad = adapter({
      start: async (req) => { started.push(`${req.role}:${req.executor}`); return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started', remote_handle: req.dispatch_id }; },
      inspectWorktree: async () => insp({ head_sha: 'a'.repeat(40) }),
    });
    const engine = new HufuEngine(store, ad, {
      codingExecutors: ['gemini', 'claude', 'grok'],
      reviewExecutors: ['grok', 'codex'],
      codingTiers: { tier1: ['claude'], tier2: ['gemini'], escalation: ['grok'] },
      reviewTiers: { tier1: ['codex'], tier2: ['grok'] },
      workflow: wf('single'),
    });
    try {
      store.putTicket(ticket({ id: 'tier-builtin', worktree: '/wt/tb' }));
      const kicked = await engine.kick('tier-builtin');
      assert.equal(kicked.ok, true);
      assert.equal(store.dispatch(kicked.dispatch_id!)?.executor, 'claude');
      store.finishDispatch(kicked.dispatch_id!, 'done', null, 0, null);
      store.putTicket(ticket({ id: 'rev-builtin', worktree: '/wt/rb', author_family: 'claude' }));
      const rev = await engine.beginReviews('rev-builtin');
      assert.deepEqual(rev.executors, ['codex']);
      assert.deepEqual(started, ['impl:claude', 'review:codex']);
    } finally { store.db.close(); fs.rmSync(runsDir, { recursive: true, force: true }); }
  });
});
