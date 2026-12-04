import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CampaignStore } from '../src/campaign-store.ts';
import { autoMergeEvidenceOk, maybeReloadConfig, openCtx, probeIdentityOf, SERVER_VERSION, snapshot, ticketDetail } from '../src/mcp-snapshot.ts';
import { collectBuiltinOrcaTelemetry } from '../src/orca-telemetry.ts';
import type { TicketRecord } from '../src/types.ts';

const BASE = 'a'.repeat(40), SHA = (n: number) => String(n % 10).repeat(40);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function ticket(overrides: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: 'T-1', title: '测试票据', state: 'running', revision: 1, host: 'local', worktree: '/test/worktree',
    branch: 'test/domain', target_branch: 'main', base_sha: BASE, head_sha: null, reviewed_sha: SHA(1),
    author_family: 'alpha', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: '2026-12-02T03:00:00.000Z', ...overrides,
  };
}
function isolate(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hufu-plan-scope-'));
  const env = { HUFU_DB_PATH: path.join(dir, 'hufu.sqlite'), HUFU_USER_CONFIG: path.join(dir, 'absent-user.json') };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const c = openCtx(dir, 'test');
  t.after(() => { c.store.db.close(); rmSync(dir, { recursive: true, force: true }); });
  return c;
}
const STREAMS = [{ id: 'core', label: '新核心战线' }];
const CURRENT = ['P-1', 'P-2', 'P-3'];
const seedCurrent = (c: ReturnType<typeof isolate>) => {
  c.store.putTicket(ticket({ id: 'P-1', state: 'merged', branch: 'feat/p1', stream_id: 'core', wave: 1, updated_at: '2026-12-03T01:00:00.000Z' }));
  c.store.putTicket(ticket({ id: 'P-2', state: 'running', branch: 'feat/p2', stream_id: 'core', wave: 2, updated_at: '2026-12-03T02:00:00.000Z' }));
  c.store.putTicket(ticket({ id: 'P-3', state: 'queued', branch: 'feat/p3', stream_id: 'core', wave: 2, updated_at: '2026-12-03T03:00:00.000Z' }));
};

test('轨道折叠键带战役 id：同主机同波次同名分支的两场战役各占一条轨道，归属不被胜出者覆盖', (t) => {
  const c = isolate(t), cs = new CampaignStore(c.store, { mainRoot: c.cwd });
  // 两场战役同主机、同波次、同名分支：旧战役的已合票不得压掉另一场的在途票。
  c.store.putTicket(ticket({ id: 'A-OLD', state: 'merged', branch: 'shared/branch', wave: 1, updated_at: '2026-12-01T00:00:00.000Z' }));
  c.store.putTicket(ticket({ id: 'B-LIVE', state: 'running', branch: 'shared/branch', wave: 1, updated_at: '2026-12-03T00:00:00.000Z' }));
  cs.upsertCampaign({ id: 'camp-a', plan: { goal: '战役 A', ticket_ids: ['A-OLD'] } });
  cs.upsertCampaign({ id: 'camp-b', plan: { goal: '战役 B', ticket_ids: ['A-OLD', 'B-LIVE'] } });
  const shared = snapshot(c).tracks.filter((x) => x.branch === 'shared/branch');
  assert.deepEqual(shared.map((x) => [x.active_id, x.campaign_id, x.state]).sort(), [['A-OLD', 'camp-a', 'merged'], ['B-LIVE', 'camp-b', 'running']]);
});

test('auto merge binds to the detected project and accepts public tracker host aliases', (t) => {
  const c = isolate(t);
  assert.equal(c.cfg.tracker.kind, 'auto');
  assert.equal(c.cfg.tracker.project, '');
  c.cfg.workflow = { ...c.engine.workflow, review_mode: 'single' };
  const row = ticket({ state: 'ready_to_merge', author_family: 'openai', mr_iid: 42 });
  c.store.putTicket(row);
  const round = `${row.reviewed_sha}#1`;
  c.store.insertDispatch({ dispatch_id: 'D-42', ticket_id: row.id, revision: 1, role: 'review', executor: 'gemini', family: 'google', host: 'local', state: 'pass', remote_handle: round, exit_code: 0, error_code: null, retry_after_at: null, receipt_path: 'review.json', created_at: c.store.now(), finished_at: c.store.now() });
  for (const [kind, origin, urlHost, mrPath] of [
    ['github', 'ssh.github.com', 'github.com', 'pull'],
    ['github', 'github.com', 'www.github.com', 'pull'],
    ['gitlab', 'www.gitlab.com', 'gitlab.com', '-/merge_requests'],
  ] as const) {
    c.detectedTracker = { kind, project: 'example/demo', cli: kind === 'github' ? 'gh' : 'glab', cli_ready: true };
    c.originHostMemo = origin;
    c.store.audit(row.id, 'review_bound', 'enter', null, { head_sha: row.reviewed_sha, round_handle: round, executors: ['gemini'], review_mode: 'single', project: 'example/demo', tracker_kind: kind, mr_iid: 42, mr_host: urlHost, target_branch: 'main' });
    assert.equal(autoMergeEvidenceOk(c, { ...row, mr_url: `https://${urlHost}/example/demo/${mrPath}/42` }), true, origin);
    assert.equal(autoMergeEvidenceOk(c, { ...row, mr_url: `https://${urlHost}/example/other/${mrPath}/42` }), false);
    assert.equal(autoMergeEvidenceOk(c, { ...row, mr_url: `https://${urlHost}.example/example/demo/${mrPath}/42` }), false);
  }
});

test('workflow-only config reload invalidates MR lookup backoff', (t) => {
  const c = isolate(t);
  c.probeIdentity = probeIdentityOf(c);
  c.mrLookupAt = new Map([['T-1', { mark: 'same', at: Date.now() }]]);
  writeFileSync(process.env.HUFU_USER_CONFIG!, JSON.stringify({ workflow: { auto_publish_mr: true } }));
  assert.equal(maybeReloadConfig(c), true);
  assert.equal(c.cfg.workflow?.auto_publish_mr, true);
  assert.equal(c.mrLookupAt.size, 0);
});

test('ticket detail redacts sensitive command arguments in live activity', async (t) => {
  const c = isolate(t), row = ticket();
  c.store.putTicket(row);
  const id = 'D-live';
  c.store.insertDispatch({ dispatch_id: id, ticket_id: row.id, revision: 1, role: 'impl', executor: 'codex', family: 'openai', host: 'local', state: 'running', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: 'live.json', created_at: c.store.now(), finished_at: null });
  c.store.updateDispatchActivity(id, 'demo --credential "fixture only" status');
  const result = await ticketDetail(c, { ticket_id: row.id });
  assert.match(result.content[0]!.text, /demo --credential \[REDACTED_SECRET\] status/);
  assert.doesNotMatch(result.content[0]!.text, /fixture only/);
  assert.equal(snapshot(c).flying.find((item) => item.id === row.id)?.live_activity, 'demo --credential [REDACTED_SECRET] status');
});

test('stale running autopilot refreshes actual progress and completes when the last ticket stops', (t) => {
  const c = isolate(t);
  seedCurrent(c);
  c.store.putTicket(ticket({ id: 'P-3', state: 'waiting_human' }));
  const old = { owner: 'fixture', pid: process.pid, status: 'running', expires_at: Date.now() - 1, ticket_ids: CURRENT, merged_count: 0, parked_count: 1, parked_tickets: [{ id: 'P-3', reason: 'waiting_human' }], chain_waiting: 1 };
  c.store.setMetaJson('autopilot_state', old);
  const stale = snapshot(c).autopilot;
  assert.deepEqual([stale?.status, stale?.merged_count, stale?.parked_count], ['stale', 1, 1]);
  c.store.putTicket(ticket({ id: 'P-2', state: 'merged' }));
  c.store.putTicket(ticket({ id: 'P-3', state: 'stopped' }));
  const done = snapshot(c).autopilot;
  assert.deepEqual([done?.status, done?.merged_count, done?.parked_count, done?.chain_waiting, done?.active], ['completed', 2, 0, 0, false]);
  assert.deepEqual(done?.parked_tickets, []);
  assert.deepEqual(c.store.getMetaJson('autopilot_state'), old);
  c.store.setMetaJson('autopilot_state', { ...old, status: 'verifying' });
  assert.equal(snapshot(c).autopilot?.status, 'stale');
});

test('current plan reusing a stream name from an old campaign keeps its own denominator', (t) => {
  const c = isolate(t);
  for (let i = 0; i < 4; i += 1) c.store.putTicket(ticket({ id: `OLD-${i}`, state: 'merged', stream_id: 'core', wave: 7, branch: `old/${i}`, updated_at: `2026-11-0${i + 1}T00:00:00.000Z` }));
  seedCurrent(c);
  c.store.setMetaJson('campaign_plan', { goal: '新战役', ticket_ids: CURRENT, streams: STREAMS });
  const s = snapshot(c);
  assert.equal(s.plan_progress?.total, 3);
  assert.equal(s.plan_progress?.merged, 1);
  assert.equal(s.plan_progress?.active, 2);
  assert.equal(s.plan_progress?.pct, 33);
  const core = s.streams.find((x) => x.id === 'core');
  assert.deepEqual([core?.total, core?.merged, core?.active, core?.waves], [3, 1, 2, [1, 2]]);
  assert.deepEqual(s.done.map((x) => x.id), ['P-1']);
  assert.deepEqual(s.history_done.map((x) => x.id).sort(), ['OLD-0', 'OLD-1', 'OLD-2', 'OLD-3']);
  assert.deepEqual(s.plan_scope, { scoped: true, basis: 'ticket_ids', member_ids: CURRENT, history: { done_total: 5, done_outside: 4, live_outside: 0 } });
  // 旧战役的终态票不再占据画布波次。
  assert.deepEqual(s.waves.map((w) => w.wave).sort(), [1, 2]);
  assert.deepEqual(s.tracks.map((x) => x.active_id).sort(), CURRENT);
});

test('more than 200 historical done tickets never truncate the current plan denominator', (t) => {
  const c = isolate(t);
  for (let i = 0; i < 205; i += 1) c.store.putTicket(ticket({ id: `HIST-${i}`, state: i % 5 ? 'merged' : 'failed', branch: `hist/${i}`, updated_at: `2026-10-01T00:00:00.000Z` }));
  seedCurrent(c);
  c.store.setMetaJson('campaign_plan', { goal: '新战役', ticket_ids: CURRENT, streams: STREAMS });
  const s = snapshot(c);
  assert.equal(s.plan_progress?.total, 3);
  assert.equal(s.plan_progress?.merged, 1);
  assert.equal(s.plan_progress?.pct, 33);
  assert.equal(s.done.length, 1);
  assert.equal(s.history_done.length, 200);
  assert.equal(s.plan_scope?.history.done_total, 206);
  assert.equal(s.plan_scope?.history.done_outside, 205);
});

test('current-plan summary uses all members beyond the 200-row done window', (t) => {
  const c = isolate(t), ids = Array.from({ length: 201 }, (_, i) => `CUR-${i}`);
  for (const id of ids) c.store.putTicket(ticket({ id, state: 'merged', branch: `cur/${id}`, stream_id: 'core', updated_at: '2026-12-03T01:00:00.000Z' }));
  c.store.putTicket(ticket({ id: 'CUR-LIVE', state: 'running', branch: 'cur/live', stream_id: 'core', updated_at: '2026-12-03T02:00:00.000Z' }));
  c.store.setMetaJson('campaign_plan', { goal: '长战役', ticket_ids: [...ids, 'CUR-LIVE'], streams: STREAMS });
  const s = snapshot(c);
  assert.equal(s.done.length, 200);
  assert.equal(s.plan_progress?.total, 202);
  assert.equal(s.plan_progress?.merged, 201);
  assert.equal(s.streams.find((stream) => stream.id === 'core')?.total, 202);
  assert.equal(s.plan_scope?.history.done_outside, 0);
});

test('plans without a roster degrade: legacy stream roster, then no isolation at all', (t) => {
  const c = isolate(t);
  seedCurrent(c);
  c.store.putTicket(ticket({ id: 'LOOSE', state: 'running', updated_at: '2026-12-03T04:00:00.000Z' }));
  c.store.setMetaJson('campaign_plan', { goal: '旧计划', streams: STREAMS });
  let s = snapshot(c);
  // 旧计划缺名单：标出声明过战线，但不猜测归属、不隔离，免得把在途票藏出看板。
  assert.equal(s.plan_progress?.basis, 'streams');
  assert.equal(s.plan_progress?.scoped, false);
  assert.deepEqual([s.plan_progress?.total, s.plan_progress?.merged], [4, 1]);
  assert.deepEqual(s.plan_scope?.member_ids, []);
  c.store.setMetaJson('campaign_plan', { goal: '空名单', ticket_ids: [], streams: [] });
  s = snapshot(c);
  assert.equal(s.plan_progress?.basis, 'all');
  assert.equal(s.plan_progress?.scoped, false);
  assert.equal(s.plan_progress?.total, 4);
  c.store.setMetaJson('campaign_plan', null);
  s = snapshot(c);
  assert.equal(s.plan_progress, null);
  assert.equal(s.plan_scope?.basis, 'all');
});

test('live tickets of a previous campaign stay on the canvas while history is hidden', (t) => {
  const c = isolate(t);
  seedCurrent(c);
  c.store.putTicket(ticket({ id: 'OLD-LIVE', state: 'reviewing', stream_id: 'core', wave: 6, updated_at: '2026-12-03T05:00:00.000Z' }));
  c.store.setMetaJson('campaign_plan', { goal: '新战役', ticket_ids: CURRENT, streams: STREAMS });
  const s = snapshot(c);
  assert.equal(s.plan_progress?.total, 3);
  assert.equal(s.plan_scope?.history.live_outside, 1);
  assert.ok(s.flying.some((x) => x.id === 'OLD-LIVE'));
  assert.ok(s.tracks.some((x) => x.active_id === 'OLD-LIVE'));
  assert.ok(s.waves.some((w) => w.wave === 6));
});

test('snapshot projects campaigns[] with full member counts and stamps every ticket row with its campaign', (t) => {
  const c = isolate(t);
  seedCurrent(c);
  c.store.setMetaJson('campaign_plan', { goal: '新战役', ticket_ids: CURRENT, streams: STREAMS });
  const s = snapshot(c);
  assert.deepEqual(s.campaigns.map((x) => [x.id, x.status, x.total, x.merged, x.active]), [['legacy', 'active', 3, 1, 1]]);
  assert.deepEqual(s.campaign_waves, [{ campaign_id: 'legacy', wave: 1, merged: 1, total: 1 }, { campaign_id: 'legacy', wave: 2, merged: 0, total: 2 }]);
  assert.deepEqual([...s.ready, ...s.flying, ...s.done, ...s.history_done, ...s.tracks].map((x) => x.campaign_id), Array.from({ length: s.done.length + s.flying.length + s.tracks.length }, () => 'legacy'));
});

test('snapshot passes through mcp_drift, coding tiers, today events and empty remote scorecards', (t) => {
  const c = isolate(t);
  seedCurrent(c);
  c.cfg.runner.coding_tiers = { tier1: ['alpha'], tier2: ['beta'], escalation: ['gamma'] };
  c.cfg.runner.review_tiers = { tier1: ['rev-a'] };
  c.cfg.runner.ssh_hosts = { 'idle-remote': { ssh_host: 'compute.example' } };
  c.store.setMetaJson('campaign_plan', { goal: '新战役', ticket_ids: CURRENT });
  const s = snapshot(c);
  assert.equal(typeof s.mcp_drift?.stale, 'boolean');
  assert.equal(s.mcp_drift?.running_version, SERVER_VERSION);
  assert.equal(s.telemetry_source_label, '');
  assert.deepEqual(s.executors.coding_tiers, { tier1: ['alpha'], tier2: ['beta'], escalation: ['gamma'] });
  assert.deepEqual(s.executors.review_tiers, { tier1: ['rev-a'] });
  // 已配置但当日零样本的远端主机：显式空数组，不混用全仓样本。
  assert.deepEqual(s.scorecard_by_host['idle-remote'], []);
  assert.equal(s.events_total, (c.store.db.prepare(`SELECT COUNT(*) AS c FROM audit_log`).get() as { c: number }).c);
  const todayStart = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
  assert.equal(s.today_events_count, (c.store.db.prepare(`SELECT COUNT(*) AS c FROM audit_log WHERE created_at>=?`).get(todayStart) as { c: number }).c);
});

test('today_events_count stays inside the local day while events_total keeps older audit rows', (t) => {
  const c = isolate(t);
  const before = snapshot(c);
  const insert = c.store.db.prepare(`INSERT INTO audit_log(ticket_id,dispatch_id,event_type,summary,payload_json,created_at) VALUES(?,?,?,?,?,?)`);
  insert.run('T-old', null, 'note', 'yesterday', '{}', new Date(Date.now() - 36 * 3_600_000).toISOString());
  insert.run('T-new', null, 'note', 'today', '{}', new Date().toISOString());
  const s = snapshot(c);
  assert.equal(s.today_events_count, before.today_events_count + 1);
  assert.equal(s.events_total, before.events_total + 2);
  assert.ok(s.events_total > s.today_events_count);
});

test('capsule digest carries title, mode and fitness, and the cache drops once an outcome rewrites the page', (t) => {
  const c = isolate(t), rootDir = mkdtempSync(path.join(os.tmpdir(), 'hufu-capsule-view-'));
  const previous = process.env.HUFU_CAPSULES_DIR;
  process.env.HUFU_CAPSULES_DIR = rootDir;
  t.after(() => {
    if (previous === undefined) delete process.env.HUFU_CAPSULES_DIR; else process.env.HUFU_CAPSULES_DIR = previous;
    rmSync(rootDir, { recursive: true, force: true });
  });
  const page = (saves: number) => ({
    capsule_id: 'cap-gate', schema_version: 1, scope: 'orchestrator', stack_bucket: 'general', status: 'active',
    guardrail: { schema_version: 1, gate_id: 'g1', phase: 'pre_merge', mode: 'enforce', predicate: {} },
    match: { engines: [], platforms: [], file_globs: [], error_regex: '', excludes: [] },
    patch: { coder_hint: '合入前必须跑类型检查。其余从略', reviewer_rule: '确认门禁', verify_guard_regex: '' },
    fitness: { confidence: 0.8, verified_saves: saves, false_alarms: 1, last_verified_at: new Date().toISOString(), dep_major: null }, provenance_chain: [],
  });
  const file = path.join(rootDir, 'cap-gate.json');
  writeFileSync(file, JSON.stringify(page(2)));
  const first = snapshot(c).capsules;
  assert.deepEqual(first.map((x) => [x.capsule_id, x.title, x.status, x.mode, x.gate_kind, x.verified_saves, x.false_alarms]), [['cap-gate', 'general: 合入前必须跑类型检查。', 'active', 'enforce', 'pre_merge', 2, 1]]);
  // 结局账本原地改写残页（目录 mtime 不变）：缓存必须按文件内容失效。
  writeFileSync(file, JSON.stringify(page(9)));
  utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  assert.equal(snapshot(c).capsules[0]?.verified_saves, 9);
  const stale = page(2);
  stale.capsule_id = 'cap-stale';
  stale.fitness.last_verified_at = '2020-01-01T00:00:00.000Z';
  const tripped = page(0);
  tripped.capsule_id = 'cap-tripped';
  tripped.fitness.false_alarms = 20;
  writeFileSync(path.join(rootDir, 'cap-stale.json'), JSON.stringify(stale));
  writeFileSync(path.join(rootDir, 'cap-tripped.json'), JSON.stringify(tripped));
  mkdirSync(path.join(rootDir, 'drafts'), { recursive: true });
  writeFileSync(path.join(rootDir, 'drafts', 'cap-draft.json'), JSON.stringify({ ...page(2), capsule_id: 'cap-draft', status: 'draft' }));
  const statuses = new Map(snapshot(c).capsules.map((x) => [x.capsule_id, x.status]));
  assert.equal(statuses.get('cap-stale'), 'stale');
  assert.equal(statuses.get('cap-tripped'), 'tripped');
  assert.equal(statuses.get('cap-draft'), 'draft');
});

test('SSH quota snapshot denied with Permission denied records permission_denied and no host or path', async () => {
  const cfg = { runner: { ssh_hosts: { 'secret-alias': { ssh_host: 'box.internal', quota_snapshot_path: '/opt/quota/snap.json' } } } } as unknown as Parameters<typeof collectBuiltinOrcaTelemetry>[0];
  const run = (cmd: string) => Promise.resolve(cmd === 'ssh' ? { ok: false, stdout: '', stderr: 'cat: /opt/quota/snap.json: Permission denied', code: null } : { ok: false, stdout: '' });
  const denied = await collectBuiltinOrcaTelemetry(cfg, { run });
  assert.equal(denied.error_code, 'permission_denied');
  assert.equal(denied.source_label, '');
  assert.doesNotMatch(JSON.stringify(denied), /secret-alias|box\.internal|snap\.json/);
  const localDenied = await collectBuiltinOrcaTelemetry(cfg, { run: (cmd) => Promise.resolve(cmd === 'ssh' ? { ok: false, stdout: '', code: 'EACCES' } : { ok: false, stdout: '' }) });
  assert.equal(localDenied.error_code, 'permission_denied');
  const other = await collectBuiltinOrcaTelemetry(cfg, { run: () => Promise.resolve({ ok: false, stdout: '', stderr: 'ssh: connect timed out' }) });
  assert.equal(other.error_code, undefined);
});

test('telemetry source_label is Orca for the built-in collector and Custom for an external command', async (t) => {
  const orca = await collectBuiltinOrcaTelemetry({ runner: {} } as unknown as Parameters<typeof collectBuiltinOrcaTelemetry>[0], { run: () => Promise.resolve({ ok: true, stdout: JSON.stringify([{ pool: 'shared', used_pct: 40 }]) }) });
  assert.equal(orca.source_label, 'Orca');
  const c = isolate(t);
  c.cfg.telemetry = { command: process.execPath, args: ['-e', 'process.stdout.write(JSON.stringify({source:"quota",pools:{}}))'], ttl_ms: 60000, mode: 'display' };
  for (let i = 0; i < 40 && !c.telemetryCache; i += 1) { snapshot(c); await sleep(25); }
  assert.equal(c.telemetryCache?.source_label, 'Custom');
  assert.equal(snapshot(c).telemetry_source_label, 'Custom');
});
