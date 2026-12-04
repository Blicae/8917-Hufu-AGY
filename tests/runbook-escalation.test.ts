import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HufuEngine, executorFreezeKey } from '../src/engine.ts';
import { applyRunbookRules, classifyPlanScope } from '../src/autopilot.ts';
import { loadConfig } from '../src/config.ts';
import {
  buildArbitrationPrompt,
  buildEscalationChart,
  extractRunbookCandidates,
  hasExplicitNonBlockerEvidence,
  isHardRedlineBlocked,
  matchRunbookRule,
  pendingEscalationArbitrations,
  resolveDisplayTerms,
  runbookTriggerForCard,
  startEscalationArbitration,
  syncEscalationArbitrations,
} from '../src/runbook.ts';
import { HufuStore } from '../src/store.ts';
import { decideCardAction } from '../src/mcp-cards.ts';
import type { DispatchObservation, DispatchRequest, RunnerAdapter, RunbookRule, TicketRecord, WorkflowConfig } from '../src/types.ts';
import type { Ctx } from '../src/mcp-snapshot.ts';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const FAMILIES = { codex: 'openai', gemini: 'gemini', claude: 'claude', 'kimi-escalation': 'kimi' };

function workflow(escalation_rounds: 0 | 1 | 2): WorkflowConfig {
  return { review_mode: 'single', review_executors: ['gemini', 'claude'], auto_detect_skills: false, enabled_skills: [], extra_instructions: [], escalation_rounds };
}

function seedCap(store: HufuStore, id: string, priorEscalation = false): TicketRecord {
  const ticket: TicketRecord = {
    id, title: '修复空值边界', state: 'reviewing', revision: 1, host: 'local', worktree: path.join(store.dbDir, 'missing-worktree'),
    branch: `feat/${id}`, target_branch: 'main', base_sha: BASE, head_sha: HEAD, reviewed_sha: null,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 1, hops: 1,
    pending_input_json: '[]', allowed_files: ['src/engine.ts', 'src/runbook.ts'], tags_json: JSON.stringify(['backend']), updated_at: store.now(),
  };
  store.putTicket(ticket);
  const base = { ticket_id: id, revision: 1, host: 'local', retry_after_at: null, exit_code: null, error_code: null };
  store.insertDispatch({ ...base, dispatch_id: `${id}-impl`, role: 'impl', executor: 'codex', family: 'openai', state: 'done', remote_handle: null, receipt_path: path.join(store.dbDir, 'impl.json'), created_at: store.now(), finished_at: store.now(), head_sha: HEAD });
  store.insertDispatch({ ...base, dispatch_id: `${id}-review`, role: 'review', executor: 'gemini', family: 'gemini', state: 'inflight', remote_handle: HEAD, receipt_path: path.join(store.dbDir, 'review.json'), created_at: store.now(), finished_at: null });
  store.audit(id, 'review_bound', 'enter', `${id}-review`, { head_sha: HEAD, round_handle: HEAD, executors: ['gemini'] });
  store.audit(id, 'review_verdict', 'gemini:fail', null, { full_summary: '缺少空值保护', head: BASE, has_blocker: false, max_severity: 'SUGGEST' });
  if (priorEscalation) store.audit(id, 'escalation_dispatch', 'kimi-escalation', null, { executor: 'kimi-escalation', family: 'kimi' });
  return ticket;
}

function escalationFixture(rounds: 0 | 1 | 2, priorEscalation = false, asyncArbitration = false) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-runbook-')));
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  const requests: DispatchRequest[] = [];
  let arbitrationObs: DispatchObservation = { schema_version: 1, dispatch_id: '', remote: 'alive' };
  const adapter: RunnerAdapter = {
    async start(req) {
      requests.push(req);
      if (req.dispatch_id.startsWith('arbitration-')) {
        if (asyncArbitration) return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' };
        return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', summary: '仲裁意见：原阻塞属于过度挑刺，建议保留现有断言。' };
      }
      return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' };
    },
    async status(id) { return id.startsWith('arbitration-') ? { ...arbitrationObs, dispatch_id: id } : { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
    async cancel() { return { remote: 'dead' }; },
    async probeTracker() { return { schema_version: 1, project: 'p', iid: 1, url: '', state: 'opened', source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null }; },
    async inspectWorktree() { return { clean: true, head_sha: HEAD, stash_count: 0, extra_ignored: [], status_text: '' }; },
    async removeWorktreeSafe() { return { removed: true }; },
  };
  const engine = new HufuEngine(store, adapter, {
    codingExecutors: ['codex', 'kimi-escalation'], reviewExecutors: ['gemini', 'claude'], families: FAMILIES,
    executors: {
      codex: { command: 'codex', coding_tier: 1 },
      'kimi-escalation': { command: 'kimi', family: 'kimi', coding_tier: 'escalation' },
      gemini: { command: 'gemini', roles: ['review'] },
      claude: { command: 'claude', roles: ['review'] },
    },
    workflow: workflow(rounds),
  });
  seedCap(store, 'T-escalation', priorEscalation);
  const finishArbitration = (summary = '异步仲裁意见：原阻塞属于过度挑刺。') => {
    arbitrationObs = { schema_version: 1, dispatch_id: '', remote: 'dead', kind: 'done', summary };
  };
  return { dir, store, engine, requests, finishArbitration };
}

test('resolveDisplayTerms merges locale defaults and plain custom labels', () => {
  assert.deepEqual(resolveDisplayTerms(), {
    autopilot: '自动推进', report: '战报', capsules: '经验规则', sparks: '灵感匣', counsel: '虎符参谋', runbook: '值守手册',
  });
  assert.equal(resolveDisplayTerms({}, 'en').autopilot, 'Autopilot');
  assert.deepEqual(resolveDisplayTerms({ autopilot: '守夜人', report: '简报', unknown: 'ignored' } as never, 'zh'), {
    autopilot: '守夜人', report: '简报', capsules: '经验规则', sparks: '灵感匣', counsel: '虎符参谋', runbook: '值守手册',
  });
});

test('three hard redlines always block credentials, security holes, and destructive outcomes', () => {
  for (const text of [
    '可能泄露 access token 与私钥',
    '[P0] security auth bypass permits injection',
    '存在 SQL 注入',
    '存在SQL注入',
    '存在 LDAP 注入',
    '发现注入攻击',
    '存在提示词注入风险',
    'merge conflict may cause data loss after rm -rf',
  ]) assert.equal(isHardRedlineBlocked(text).blocked, true, text);
  for (const okText of [
    '普通空值校验反复失败，可重试编码',
    '审查提示会注入战役 B 的专属规则，需要补测隔离',
  ]) assert.equal(isHardRedlineBlocked(okText).blocked, false, okText);
});

test('runbook rules support coarse matching, path/tag refinement, and max_auto', () => {
  const rules: RunbookRule[] = [
    { id: 'coarse', trigger: 'review_error', action: 'retry_review', max_auto: 1 },
    { id: 'fine', trigger: 'review_error', action: 'retry_impl', path_prefixes: ['src/core'], tags: ['backend'], max_auto: 2 },
  ];
  const ctx = { trigger: 'review_error' as const, text: 'temporary reviewer crash', paths: ['src/core/a.ts'], tags: ['backend'], counts: { coarse: 1 } };
  assert.equal(matchRunbookRule(rules, ctx)?.id, 'fine');
  assert.equal(matchRunbookRule(rules, { ...ctx, counts: { coarse: 1 }, paths: ['docs/a.md'] }), null);
  assert.equal(matchRunbookRule(rules, { ...ctx, counts: { coarse: 1 }, tags: ['ui'] }), null);
  assert.equal(matchRunbookRule(rules, { ...ctx, counts: { coarse: 1, fine: 2 } }), null);
  assert.equal(matchRunbookRule([{ id: 'unsafe', trigger: 'review_error', action: 'approve_override' }], { ...ctx, text: 'auth bypass' }), null);
});

test('escalation chart and arbitration prompt preserve scope, history, and surgical/read-only constraints', () => {
  const chart = buildEscalationChart({
    ticket_id: 'T-1', objective: '只修复重试边界', allowed_files: ['src/a.ts'], previous_executor: 'codex', previous_family: 'openai',
    diff_stat: ' src/a.ts | 2 +-', gate_failures: ['typecheck failed'], blocking_reviews: ['缺少回归断言'],
  });
  assert.match(chart, /只修复重试边界/);
  assert.match(chart, /src\/a\.ts/);
  assert.match(chart, /codex.*openai/);
  assert.match(chart, /typecheck failed/);
  assert.match(chart, /缺少回归断言/);
  assert.match(chart, /禁止推倒重写/);
  assert.match(chart, /最小外科/);
  const arbitration = buildArbitrationPrompt({ objective: '只修复重试边界', blocking_review: '是否应保留旧断言', expert_summary: '已做最小修复' });
  assert.match(arbitration, /只读/);
  assert.match(arbitration, /零改码/);
  assert.match(arbitration, /真逻辑\/安全洞|真实逻辑或安全漏洞/);
  assert.match(arbitration, /过度挑刺/);
});

test('extractRunbookCandidates only suggests reusable non-high-risk human decisions', () => {
  const records = [
    { event_type: 'decide_card', summary: 'retry_impl', payload_json: JSON.stringify({ id: 'card:T-1:review_cap:1', body: '普通边界校验仍需修复', non_blocker: true, path_prefixes: ['src'], tags: ['backend'] }), created_at: '2026-01-01T00:00:00.000Z' },
    { event_type: 'decide_card', summary: 'approve_override', payload_json: JSON.stringify({ id: 'card:T-2:review_cap:1', body: '人工卡已隐去正文', non_blocker: true, evidence_text: 'security auth bypass' }), created_at: '2026-01-01T00:00:01.000Z' },
    { event_type: 'decide_card', summary: 'approve_override', payload_json: JSON.stringify({ id: 'card:T-3:review_cap:1', body: '普通争议但缺少机器非阻塞依据' }), created_at: '2026-01-01T00:00:01.500Z' },
    { event_type: 'route', summary: 'retry_impl', payload_json: '{}', created_at: '2026-01-01T00:00:02.000Z' },
  ];
  const candidates = extractRunbookCandidates(records);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]!.trigger, 'review_cap_non_blocker');
  assert.equal(candidates[0]!.action, 'retry_impl');
  assert.deepEqual(candidates[0]!.path_prefixes, ['src']);
  assert.equal(candidates[0]!.max_auto, 1);
});

test('runbook evidence fails closed without P2/SUGGEST and gate triggers require gate_cap cards', () => {
  const failure = (max_severity?: string) => ({ event_type: 'review_verdict', summary: 'gemini:fail', payload_json: JSON.stringify({ has_blocker: false, ...(max_severity ? { max_severity } : {}) }) });
  assert.equal(hasExplicitNonBlockerEvidence([failure()]), false);
  assert.equal(hasExplicitNonBlockerEvidence([failure('none')]), false);
  assert.equal(hasExplicitNonBlockerEvidence([failure('P2')]), true);
  assert.equal(hasExplicitNonBlockerEvidence([failure('SUGGEST')]), true);
  assert.equal(runbookTriggerForCard('card:T-1:ask:1', 'verification timed out'), null);
  assert.equal(runbookTriggerForCard('card:T-1:ask:1', 'scope_violation: src/a.ts'), null);
  assert.equal(runbookTriggerForCard('card:T-1:gate_cap:1', 'verification timed out'), 'verify_timeout');
  assert.equal(runbookTriggerForCard('card:T-1:gate_cap:1', 'scope_violation: src/a.ts'), 'scope_violation');
});

test('escalation_rounds=0 keeps the original human review_cap card', async () => {
  const { dir, store, engine, requests } = escalationFixture(0);
  try {
    assert.equal((await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '空值分支仍会崩溃')).ok, true);
    assert.equal(store.getTicket('T-escalation')!.state, 'waiting_human');
    assert.ok(store.listOpenCards().some((c) => c.id === 'card:T-escalation:review_cap:1'));
    assert.equal(requests.length, 0);
    assert.equal(store.why('T-escalation').some((e) => e.event_type === 'escalation_dispatch'), false);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('escalation_rounds=1 dispatches one cross-family Tier 3 surgical rescue', async () => {
  const { dir, store, engine, requests } = escalationFixture(1);
  try {
    assert.equal((await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '空值分支仍会崩溃')).ok, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.executor, 'kimi-escalation');
    assert.equal(requests[0]!.role, 'impl');
    const prompt = fs.readFileSync(requests[0]!.prompt_path, 'utf8');
    assert.match(prompt, /急诊病历本/);
    assert.match(prompt, /禁止推倒重写/);
    assert.ok(store.why('T-escalation').some((e) => e.event_type === 'escalation_dispatch'));
    assert.equal(store.listOpenCards().length, 0);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('escalation_rounds=2 executes read-only arbitration and backfills the opinion without bypassing the blocker', async () => {
  const { dir, store, engine, requests } = escalationFixture(2, true);
  try {
    assert.equal((await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '专家修复后仍有单一空值争议')).ok, true);
    const arbitration = store.why('T-escalation').find((e) => e.event_type === 'escalation_arbitrate');
    assert.ok(arbitration);
    assert.match(arbitration!.summary, /claude/);
    const card = store.listOpenCards().find((c) => c.id === 'card:T-escalation:review_cap:1');
    assert.match(card!.body, /会审仲裁/);
    assert.match(card!.body, /claude/);
    assert.match(card!.body, /过度挑刺/);
    assert.equal(store.getTicket('T-escalation')!.state, 'waiting_human');
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.role, 'review');
    assert.equal(requests[0]!.executor, 'claude');
    assert.match(fs.readFileSync(requests[0]!.prompt_path, 'utf8'), /只读、零改码/);
    assert.ok(store.why('T-escalation').some((e) => e.event_type === 'escalation_arbitrate_result'));
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('autopilot keeps asynchronous arbitration active until its opinion reaches the parked card', async () => {
  const { dir, store, engine, finishArbitration } = escalationFixture(2, true, true);
  try {
    await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '[SUGGEST] 专家修复后仍有单一命名争议');
    const c = { store, engine, adapter: engine.adapter } as Ctx;
    assert.equal(classifyPlanScope(c, ['T-escalation']).active, 1, 'pending arbitration must hold the quiet-window exit');
    assert.equal(await syncEscalationArbitrations(store, engine.adapter, ['T-escalation']), false);
    assert.equal(store.listOpenCards()[0]!.body.includes('异步仲裁意见'), false);
    finishArbitration();
    assert.equal(await syncEscalationArbitrations(store, engine.adapter, ['T-escalation']), true);
    assert.match(store.listOpenCards()[0]!.body, /异步仲裁意见：原阻塞属于过度挑刺/);
    assert.ok(store.why('T-escalation').some((e) => e.event_type === 'escalation_arbitrate_result'));
    assert.equal(classifyPlanScope(c, ['T-escalation']).active, 0);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('arbitration keys include revision so a later human round can start a fresh arbitration', async () => {
  const { dir, store, engine, requests } = escalationFixture(2, true, true);
  try {
    await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '[SUGGEST] 第一轮争议');
    assert.equal(requests.length, 1);
    const cur = store.getTicket('T-escalation')!;
    cur.revision = 2; cur.state = 'waiting_human'; store.saveTicket(cur);
    store.putCard({ id: 'card:T-escalation:review_cap:2', ticket_id: cur.id, expected_revision: 2, kind: 'ask', title: '第二轮', body: '新的争议', options_json: null, decision: null, decided_at: null });
    store.audit(cur.id, 'escalation_arbitrate', 'gemini→claude', null, { arbiter: 'claude', prompt: '第二轮只读仲裁', read_only: true });
    await startEscalationArbitration(store, engine.adapter, cur.id);
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.revision, 2);
    assert.notEqual(requests[0]?.dispatch_id, requests[1]?.dispatch_id);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('card decisions mark arbitration stopping and reconciliation cancels it outside the transaction', async () => {
  const { dir, store, engine } = escalationFixture(2, true, true);
  try {
    await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '[SUGGEST] 待人工裁决');
    let cancelled = 0;
    const cancel = engine.adapter.cancel.bind(engine.adapter);
    engine.adapter.cancel = async (...args) => { cancelled += 1; return cancel(...args); };
    assert.deepEqual(decideCardAction(store, 'card:T-escalation:review_cap:1', 'retry_review'), { ok: true });
    const pendingKey = store.db.prepare(`SELECT key FROM meta WHERE key LIKE 'escalation_arbitration:%'`).get() as { key: string };
    assert.equal(store.getMetaJson<{ status: string }>(pendingKey.key)?.status, 'stopping');
    assert.equal(pendingEscalationArbitrations(store, ['T-escalation']), 0);
    assert.equal(await syncEscalationArbitrations(store, engine.adapter, ['T-escalation']), true);
    assert.equal(cancelled, 1);
    assert.equal(store.getMetaJson<{ status: string }>(pendingKey.key)?.status, 'error');
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('legacy arbitration keys remain pending, settle in place, and prevent duplicate dispatch after upgrade', async () => {
  const { dir, store, engine, requests, finishArbitration } = escalationFixture(2, true, true);
  try {
    await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '[SUGGEST] 旧版仲裁仍在运行');
    const currentKey = 'escalation_arbitration:T-escalation:1', legacyKey = 'escalation_arbitration:T-escalation';
    store.db.prepare('UPDATE meta SET key=? WHERE key=?').run(legacyKey, currentKey);
    assert.equal(pendingEscalationArbitrations(store, ['T-escalation']), 1);
    await startEscalationArbitration(store, engine.adapter, 'T-escalation');
    assert.equal(requests.length, 1, 'an active legacy arbitration must not be dispatched again');
    finishArbitration('旧版仲裁意见已返回');
    assert.equal(await syncEscalationArbitrations(store, engine.adapter, ['T-escalation']), true);
    assert.equal(store.getMetaJson<{ status: string }>(legacyKey)?.status, 'done');
    assert.equal(store.getMetaJson(currentKey), null, 'completion must not create a parallel revisioned record');
    assert.match(store.listOpenCards()[0]!.body, /旧版仲裁意见已返回/);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('late probes cannot revive stopping arbitration and unknown cancellation keeps the worktree protected', async () => {
  const { dir, store, engine } = escalationFixture(2, true, true);
  try {
    await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '[SUGGEST] 等待人工返修裁决');
    let resolveStatus!: () => void;
    engine.adapter.status = async (id) => new Promise<DispatchObservation>((resolve) => {
      resolveStatus = () => resolve({ schema_version: 1, dispatch_id: id, remote: 'unknown' });
    });
    const probing = syncEscalationArbitrations(store, engine.adapter, ['T-escalation']);
    assert.deepEqual(decideCardAction(store, 'card:T-escalation:review_cap:1', 'retry_impl'), { ok: true });
    resolveStatus();
    await probing;
    const key = 'escalation_arbitration:T-escalation:1';
    assert.equal(store.getMetaJson<{ status: string }>(key)?.status, 'stopping');
    engine.adapter.cancel = async () => ({ remote: 'unknown' });
    await syncEscalationArbitrations(store, engine.adapter, ['T-escalation']);
    assert.equal(store.getMetaJson<{ status: string }>(key)?.status, 'stopping', 'unknown cancellation is not terminal');
    const current = store.getTicket('T-escalation')!;
    const next = engine.blank(current, 'impl', 'codex', 'openai');
    assert.equal(store.claimWorktreeDispatch(current.id, next), false, 'an unconfirmed remote cancellation must block worktree reuse');
    assert.equal(store.dispatch(next.dispatch_id), undefined);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('consecutive unknown arbitration observations converge instead of keeping autopilot active forever', async () => {
  const { dir, store, engine } = escalationFixture(2, true, true);
  try {
    await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '[SUGGEST] 等待仲裁');
    let cancelled = 0;
    engine.adapter.status = async (id) => ({ schema_version: 1, dispatch_id: id, remote: 'unknown' });
    engine.adapter.cancel = async () => { cancelled += 1; return { remote: 'dead' }; };
    for (let i = 0; i < 3; i++) await syncEscalationArbitrations(store, engine.adapter, ['T-escalation']);
    const row = store.db.prepare(`SELECT value FROM meta WHERE key LIKE 'escalation_arbitration:%'`).get() as { value: string };
    assert.equal((JSON.parse(row.value) as { status: string }).status, 'error');
    assert.equal(cancelled, 1);
    assert.equal(pendingEscalationArbitrations(store, ['T-escalation']), 0);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('stopTicket immediately marks its in-flight arbitration for termination', async () => {
  const { dir, store, engine } = escalationFixture(2, true, true);
  try {
    await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '[SUGGEST] 等待仲裁');
    await engine.stopTicket('T-escalation');
    const row = store.db.prepare(`SELECT value FROM meta WHERE key LIKE 'escalation_arbitration:%'`).get() as { value: string };
    assert.equal((JSON.parse(row.value) as { status: string }).status, 'stopping');
    assert.equal(store.getTicket('T-escalation')?.state, 'stopped');
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('coding_tiers.escalation can select a built-in executor omitted from runner.executors', async () => {
  const { dir, store, engine, requests } = escalationFixture(1);
  try {
    const tierEngine = new HufuEngine(store, engine.adapter, {
      codingExecutors: ['codex', 'kimi'], reviewExecutors: ['gemini', 'claude'], families: FAMILIES,
      executors: { codex: { command: 'codex', coding_tier: 1 }, gemini: { command: 'gemini', roles: ['review'] }, claude: { command: 'claude', roles: ['review'] } },
      codingTiers: { escalation: ['kimi'] }, workflow: workflow(1),
    });
    await tierEngine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '普通空值争议');
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.executor, 'kimi');
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hard redlines prevent escalation even when a Tier 3 expert is available', async () => {
  const { dir, store, engine, requests } = escalationFixture(2);
  try {
    await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '[P0] security auth bypass');
    assert.equal(store.getTicket('T-escalation')!.state, 'waiting_human');
    assert.equal(requests.length, 0);
    assert.equal(store.why('T-escalation').some((e) => e.event_type === 'escalation_dispatch' || e.event_type === 'escalation_arbitrate'), false);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});


test('config accepts short display labels and normalizes escalation_rounds', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-display-config-')));
  const file = path.join(dir, 'config.json'), user = path.join(dir, 'user.json');
  const oldConfig = process.env.HUFU_CONFIG, oldUser = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_CONFIG = file; process.env.HUFU_USER_CONFIG = user;
  try {
    fs.writeFileSync(file, JSON.stringify({ schema_version: 1, display: { terms: { autopilot: '守夜人', report: '<b>unsafe</b>' } }, workflow: { escalation_rounds: 9 } }));
    let cfg = loadConfig(dir);
    assert.equal(cfg.display?.terms?.autopilot, '守夜人');
    assert.equal(cfg.display?.terms?.report, undefined);
    assert.equal(cfg.workflow?.escalation_rounds, 2);
    fs.writeFileSync(user, JSON.stringify({ schema_version: 1, runner: { coding_tiers: { escalation: ['kimi'] } } }));
    cfg = loadConfig(dir);
    assert.deepEqual(cfg.runner.coding_tiers?.escalation, ['kimi'], 'normalized config must preserve built-in escalation tier');
    assert.equal(cfg.runner.executors?.kimi, undefined, 'built-in tier must not fabricate an empty ExecutorSpec shell');
    fs.rmSync(user, { force: true });
    fs.writeFileSync(file, JSON.stringify({ schema_version: 1, workflow: { escalation_rounds: 0 } }));
    cfg = loadConfig(dir); assert.equal(cfg.workflow?.escalation_rounds, 0);
    fs.writeFileSync(file, JSON.stringify({ schema_version: 1, workflow: { escalation_rounds: 'invalid' } }));
    cfg = loadConfig(dir); assert.equal(cfg.workflow?.escalation_rounds, 1);
  } finally {
    if (oldConfig === undefined) delete process.env.HUFU_CONFIG; else process.env.HUFU_CONFIG = oldConfig;
    if (oldUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = oldUser;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('autopilot applies a matching non-redline runbook action with one atomic audit', async () => {
  const { dir, store, engine } = escalationFixture(0);
  try {
    const t: TicketRecord = {
      id: 'T-runbook-auto', title: '审查器临时异常', state: 'waiting_human', revision: 2, host: 'local', worktree: path.join(dir, 'wt'),
      branch: 'feat/runbook-auto', target_branch: 'main', base_sha: BASE, head_sha: HEAD, reviewed_sha: null,
      author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
      pending_input_json: '[]', tags_json: '[]', updated_at: store.now(),
    };
    store.putTicket(t);
    store.putCard({ id: 'card:T-runbook-auto:review_stuck:2', ticket_id: t.id, expected_revision: 2, kind: 'error', title: '审查异常', body: 'temporary reviewer crash', options_json: JSON.stringify(['retry_review', 'stop']), decision: null, decided_at: null });
    const c = { store, engine } as Ctx;
    const changed = await applyRunbookRules(c, { byId: new Map([[t.id, t]]), dead: new Map([[t.id, 'waiting_human']]) }, [{ id: 'retry-transient', trigger: 'review_error', action: 'retry_review', max_auto: 1 }]);
    assert.equal(changed, true);
    assert.equal(store.getTicket(t.id)!.state, 'queued');
    assert.equal(store.getTicket(t.id)!.revision, 3);
    assert.ok(store.why(t.id).some((e) => e.event_type === 'runbook_auto' && e.summary === 'retry-transient:retry_review'));
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});


test('review_cap automation reads full review evidence and requires explicit non-blocker verdicts', async () => {
  const { dir, store, engine } = escalationFixture(0);
  try {
    await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '[P0] security auth bypass');
    const card = store.listOpenCards().find((c) => c.id === 'card:T-escalation:review_cap:1')!;
    assert.match(card.body, /security auth bypass/);
    const c = { store, engine, adapter: engine.adapter } as Ctx;
    const scope = { byId: new Map([['T-escalation', store.getTicket('T-escalation')!]]), dead: new Map([['T-escalation', 'waiting_human']]) };
    const changed = await applyRunbookRules(c, scope, [{ id: 'unsafe-override', trigger: 'review_cap_non_blocker', action: 'approve_override' }]);
    assert.equal(changed, false);
    assert.equal(store.getTicket('T-escalation')!.state, 'waiting_human');
    assert.equal(store.getTicket('T-escalation')!.reviewed_sha, null);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('trusted review file prevents a short receipt from hiding security blockers', async () => {
  const { dir, store, engine } = escalationFixture(0);
  try {
    const summaryPath = path.join(dir, 'review-summary.md');
    fs.writeFileSync(summaryPath, '# 完整评审\n\n[P0] security auth bypass permits injection\n\n必须修复后再合入。');
    await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '复核未通过', undefined, false, summaryPath);
    const verdict = store.why('T-escalation').findLast((e) => e.event_type === 'review_verdict')!;
    const payload = JSON.parse(verdict.payload_json) as { full_summary?: string; has_blocker?: boolean; max_severity?: string };
    assert.equal(payload.has_blocker, true);
    assert.equal(payload.max_severity, 'P0');
    assert.match(payload.full_summary ?? '', /security auth bypass/);
    const t = store.getTicket('T-escalation')!;
    const c = { store, engine, adapter: engine.adapter } as Ctx;
    const changed = await applyRunbookRules(c, { byId: new Map([[t.id, t]]), dead: new Map([[t.id, 'waiting_human']]) }, [{ id: 'unsafe-override', trigger: 'review_cap_non_blocker', action: 'approve_override' }]);
    assert.equal(changed, false);
    assert.equal(store.getTicket(t.id)!.state, 'waiting_human');
    assert.equal(store.getTicket(t.id)!.reviewed_sha, null);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('trusted blocker wording without a severity tag still prevents automatic override', async () => {
  const { dir, store, engine } = escalationFixture(0);
  try {
    const summaryPath = path.join(dir, 'review-summary.md');
    fs.writeFileSync(summaryPath, '# 完整评审\n\n阻断合入：改动删除既有验收断言，必须修复后再复核。');
    await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '复核未通过', undefined, false, summaryPath);
    const verdict = store.why('T-escalation').findLast((e) => e.event_type === 'review_verdict')!;
    const payload = JSON.parse(verdict.payload_json) as { has_blocker?: boolean; max_severity?: string };
    assert.equal(payload.has_blocker, true);
    const t = store.getTicket('T-escalation')!;
    const c = { store, engine, adapter: engine.adapter } as Ctx;
    const changed = await applyRunbookRules(c, { byId: new Map([[t.id, t]]), dead: new Map([[t.id, 'waiting_human']]) }, [{ id: 'unsafe-override', trigger: 'review_cap_non_blocker', action: 'approve_override' }]);
    assert.equal(changed, false);
    assert.equal(store.getTicket(t.id)!.state, 'waiting_human');
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('review_cap approve_override is allowed only with machine-checked non-blocker evidence', async () => {
  const { dir, store, engine } = escalationFixture(0);
  try {
    await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '[SUGGEST] 命名风格仍有争议');
    const t = store.getTicket('T-escalation')!;
    const c = { store, engine, adapter: engine.adapter } as Ctx;
    const changed = await applyRunbookRules(c, { byId: new Map([[t.id, t]]), dead: new Map([[t.id, 'waiting_human']]) }, [{ id: 'safe-override', trigger: 'review_cap_non_blocker', action: 'approve_override', max_auto: 1 }]);
    assert.equal(changed, true);
    assert.equal(store.getTicket(t.id)!.state, 'ready_to_merge');
    assert.equal(store.getTicket(t.id)!.reviewed_sha, HEAD);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('runbook path filters use incident paths rather than the ticket allowlist', async () => {
  const { dir, store, engine } = escalationFixture(0);
  try {
    const t: TicketRecord = {
      id: 'T-runbook-path', title: '文档校验超时', state: 'waiting_human', revision: 2, host: 'local', worktree: path.join(dir, 'missing'),
      branch: 'feat/runbook-path', target_branch: 'main', base_sha: BASE, head_sha: HEAD, reviewed_sha: null,
      author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
      pending_input_json: '[]', allowed_files: ['src/core', 'docs'], tags_json: '[]', updated_at: store.now(),
    };
    store.putTicket(t);
    store.audit(t.id, 'scope_violation', '1', null, { outside: ['docs/guide.md'], allowed_files: t.allowed_files, revision: 2 });
    store.putCard({ id: 'card:T-runbook-path:gate_cap:2', ticket_id: t.id, expected_revision: 2, kind: 'ask', title: '门禁越界', body: 'scope_violation: docs/guide.md', options_json: JSON.stringify(['retry_impl', 'stop']), decision: null, decided_at: null });
    const c = { store, engine } as Ctx;
    const scope = { byId: new Map([[t.id, t]]), dead: new Map([[t.id, 'waiting_human']]) };
    assert.equal(await applyRunbookRules(c, scope, [{ id: 'wrong-path', trigger: 'scope_violation', action: 'retry_impl', path_prefixes: ['src/core'] }]), false);
    assert.equal(store.getTicket(t.id)!.state, 'waiting_human');
    assert.equal(await applyRunbookRules(c, scope, [{ id: 'actual-path', trigger: 'scope_violation', action: 'retry_impl', path_prefixes: ['docs'] }]), true);
    assert.equal(store.getTicket(t.id)!.state, 'queued');
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('non-scope path rules fail closed without incident paths and honor explicit review paths', async () => {
  const { dir, store, engine } = escalationFixture(0);
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const git = (args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', shell: false, windowsHide: true }).trim();
    git(['init', '-b', 'main']); git(['config', 'user.email', 'runbook@example.com']); git(['config', 'user.name', 'runbook']);
    fs.writeFileSync(path.join(repo, 'README.md'), 'base\n'); git(['add', 'README.md']); git(['commit', '-m', 'base']);
    const base = git(['rev-parse', 'HEAD']);
    fs.mkdirSync(path.join(repo, 'docs')); fs.writeFileSync(path.join(repo, 'docs', 'guide.md'), 'guide\n');
    git(['add', 'docs/guide.md']); git(['commit', '-m', 'docs']); const head = git(['rev-parse', 'HEAD']);
    const putIncident = (id: string, review: string) => {
      const t: TicketRecord = {
        id, title: '复核命名争议', state: 'waiting_human', revision: 2, host: 'local', worktree: repo,
        branch: `feat/${id}`, target_branch: 'main', base_sha: base, head_sha: head, reviewed_sha: null,
        author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 2, hops: 1,
        pending_input_json: '[]', tags_json: '[]', updated_at: store.now(),
      };
      store.putTicket(t);
      store.audit(id, 'review_verdict', 'gemini:fail', null, { full_summary: review, has_blocker: false, max_severity: 'SUGGEST' });
      store.putCard({ id: `card:${id}:review_cap:2`, ticket_id: id, expected_revision: 2, kind: 'ask', title: '连续复核未通过', body: review, options_json: JSON.stringify(['retry_impl', 'stop']), decision: null, decided_at: null });
      return t;
    };
    const unknown = putIncident('T-path-unknown', '[SUGGEST] 命名风格仍有争议');
    const c = { store, engine } as Ctx;
    const unknownScope = { byId: new Map([[unknown.id, unknown]]), dead: new Map([[unknown.id, 'waiting_human']]) };
    assert.equal(await applyRunbookRules(c, unknownScope, [{ id: 'must-not-match-commit', trigger: 'review_cap_non_blocker', action: 'retry_impl', path_prefixes: ['docs'] }]), false);
    assert.equal(store.getTicket(unknown.id)!.state, 'waiting_human');
    const explicit = putIncident('T-path-explicit', '[SUGGEST] docs/guide.md:12 命名风格仍有争议');
    const explicitScope = { byId: new Map([[explicit.id, explicit]]), dead: new Map([[explicit.id, 'waiting_human']]) };
    assert.equal(await applyRunbookRules(c, explicitScope, [{ id: 'matches-review-path', trigger: 'review_cap_non_blocker', action: 'retry_impl', path_prefixes: ['docs'] }]), true);
    assert.equal(store.getTicket(explicit.id)!.state, 'queued');
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('max_auto counts durable rule audits beyond the recent audit window', async () => {
  const { dir, store, engine } = escalationFixture(0);
  try {
    const t: TicketRecord = {
      id: 'T-runbook-count', title: '审查器临时异常', state: 'waiting_human', revision: 2, host: 'local', worktree: path.join(dir, 'wt'),
      branch: 'feat/runbook-count', target_branch: 'main', base_sha: BASE, head_sha: HEAD, reviewed_sha: null,
      author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
      pending_input_json: '[]', tags_json: '[]', updated_at: store.now(),
    };
    store.putTicket(t);
    store.putCard({ id: 'card:T-runbook-count:review_stuck:2', ticket_id: t.id, expected_revision: 2, kind: 'error', title: '审查异常', body: 'temporary reviewer crash', options_json: JSON.stringify(['retry_review', 'stop']), decision: null, decided_at: null });
    store.audit(t.id, 'runbook_auto', 'durable:retry_review', null, { rule_id: 'durable', card_id: 'old-card' });
    store.db.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<10000) INSERT INTO audit_log(ticket_id,dispatch_id,event_type,summary,payload_json,created_at) SELECT 'T-filler',NULL,'filler','x','{}','2026-01-01T00:00:00.000Z' FROM n`);
    const c = { store, engine } as Ctx;
    const changed = await applyRunbookRules(c, { byId: new Map([[t.id, t]]), dead: new Map([[t.id, 'waiting_human']]) }, [{ id: 'durable', trigger: 'review_error', action: 'retry_review', max_auto: 1 }]);
    assert.equal(changed, false);
    assert.equal(store.getTicket(t.id)!.state, 'waiting_human');
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an unavailable escalate rule does not block the next executable rule', async () => {
  const { dir, store, engine } = escalationFixture(0);
  try {
    const t: TicketRecord = {
      id: 'T-runbook-next', title: '审查器临时异常', state: 'waiting_human', revision: 2, host: 'local', worktree: path.join(dir, 'wt'),
      branch: 'feat/runbook-next', target_branch: 'main', base_sha: BASE, head_sha: HEAD, reviewed_sha: null,
      author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
      pending_input_json: '[]', tags_json: '[]', updated_at: store.now(),
    };
    store.putTicket(t);
    store.putCard({ id: 'card:T-runbook-next:review_stuck:2', ticket_id: t.id, expected_revision: 2, kind: 'error', title: '审查异常', body: 'temporary reviewer crash', options_json: JSON.stringify(['retry_review', 'stop']), decision: null, decided_at: null });
    const c = { store, engine } as Ctx;
    const changed = await applyRunbookRules(c, { byId: new Map([[t.id, t]]), dead: new Map([[t.id, 'waiting_human']]) }, [
      { id: 'handoff-first', trigger: 'review_error', action: 'escalate' },
      { id: 'retry-next', trigger: 'review_error', action: 'retry_review', max_auto: 1 },
    ]);
    assert.equal(changed, true);
    assert.equal(store.getTicket(t.id)!.state, 'queued');
    assert.ok(store.why(t.id).some((e) => e.event_type === 'runbook_auto' && e.summary === 'retry-next:retry_review'));
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('runbook escalation respects the configured rescue limit', async (t) => {
  for (const priorEscalation of [false, true]) await t.test(priorEscalation ? 'one rescue was already used' : 'escalation_rounds=0', async () => {
    const { dir, store, engine, requests } = escalationFixture(priorEscalation ? 1 : 0, priorEscalation);
    try {
      await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '[SUGGEST] 普通空值争议');
      const ticket = store.getTicket('T-escalation')!;
      const c = { store, engine, adapter: engine.adapter } as Ctx;
      const scope = { byId: new Map([[ticket.id, ticket]]), dead: new Map([[ticket.id, 'waiting_human']]) };
      assert.equal(await applyRunbookRules(c, scope, [{ id: 'expert-handoff', trigger: 'review_cap_non_blocker', action: 'escalate', max_auto: 1 }]), false);
      assert.equal(requests.length, 0);
      assert.equal(store.getTicket(ticket.id)!.state, 'waiting_human');
      const audit = store.why(ticket.id);
      assert.equal(audit.filter((event) => event.event_type === 'escalation_dispatch').length, Number(priorEscalation));
      assert.equal(audit.some((event) => event.event_type === 'runbook_auto'), false);
    } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

test('runbook escalation requires an eligible expert with independent review coverage', async (t) => {
  const unavailable = [
    { name: 'expert is frozen', block: (engine: HufuEngine) => engine.store.setMetaJson(executorFreezeKey('kimi-escalation', 'local'), { until: new Date(Date.now() + 60_000).toISOString() }) },
    { name: 'expert leaves no independent reviewer', block: (engine: HufuEngine) => { engine.reviewPool = ['kimi-escalation']; } },
  ];
  for (const item of unavailable) await t.test(item.name, async () => {
    const { dir, store, engine, requests } = escalationFixture(1);
    try {
      item.block(engine);
      await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '[SUGGEST] 普通空值争议');
      const ticket = store.getTicket('T-escalation')!;
      assert.equal(ticket.state, 'waiting_human');
      const c = { store, engine, adapter: engine.adapter } as Ctx;
      const scope = { byId: new Map([[ticket.id, ticket]]), dead: new Map([[ticket.id, 'waiting_human']]) };
      const changed = await applyRunbookRules(c, scope, [{ id: 'expert-handoff', trigger: 'review_cap_non_blocker', action: 'escalate', max_auto: 1 }]);
      assert.equal(changed, false);
      assert.equal(requests.length, 0);
      assert.equal(store.getTicket(ticket.id)!.state, 'waiting_human');
      assert.equal(store.why(ticket.id).some((event) => event.event_type === 'escalation_dispatch' || event.event_type === 'runbook_auto'), false);
    } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
