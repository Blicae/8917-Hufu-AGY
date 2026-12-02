import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HufuEngine } from '../src/engine.ts';
import { applyRunbookRules } from '../src/autopilot.ts';
import { loadConfig } from '../src/config.ts';
import {
  buildArbitrationPrompt,
  buildEscalationChart,
  extractRunbookCandidates,
  isHardRedlineBlocked,
  matchRunbookRule,
  resolveDisplayTerms,
} from '../src/runbook.ts';
import { HufuStore } from '../src/store.ts';
import type { DispatchRequest, RunnerAdapter, RunbookRule, TicketRecord, WorkflowConfig } from '../src/types.ts';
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
  store.audit(id, 'review_verdict', 'gemini:fail', null, { full_summary: '缺少空值保护', head: BASE, has_blocker: false, max_severity: 'none' });
  if (priorEscalation) store.audit(id, 'escalation_dispatch', 'kimi-escalation', null, { executor: 'kimi-escalation', family: 'kimi' });
  return ticket;
}

function escalationFixture(rounds: 0 | 1 | 2, priorEscalation = false) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-runbook-')));
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  const requests: DispatchRequest[] = [];
  const adapter: RunnerAdapter = {
    async start(req) {
      requests.push(req);
      if (req.dispatch_id.startsWith('arbitration-')) return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', summary: '仲裁意见：原阻塞属于过度挑刺，建议保留现有断言。' };
      return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' };
    },
    async status(id) { return { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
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
  return { dir, store, engine, requests };
}

test('resolveDisplayTerms merges locale defaults and plain custom labels', () => {
  assert.deepEqual(resolveDisplayTerms(), {
    autopilot: '夜巡', report: '战报', capsules: '兵书残页', sparks: '灵感匣', counsel: '虎符参谋', runbook: '值守手册',
  });
  assert.equal(resolveDisplayTerms({}, 'en').autopilot, 'Autopilot');
  assert.deepEqual(resolveDisplayTerms({ autopilot: '守夜人', report: '简报', unknown: 'ignored' } as never, 'zh'), {
    autopilot: '守夜人', report: '简报', capsules: '兵书残页', sparks: '灵感匣', counsel: '虎符参谋', runbook: '值守手册',
  });
});

test('three hard redlines always block credentials, security holes, and destructive outcomes', () => {
  for (const text of [
    '可能泄露 access token 与私钥',
    '[P0] security auth bypass permits injection',
    'merge conflict may cause data loss after rm -rf',
  ]) assert.equal(isHardRedlineBlocked(text).blocked, true, text);
  assert.equal(isHardRedlineBlocked('普通空值校验反复失败，可重试编码').blocked, false);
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

test('a runbook escalate rule performs a real cross-family surgical handoff', async () => {
  const { dir, store, engine, requests } = escalationFixture(0);
  try {
    await engine.submitReview('T-escalation', 'gemini', 'fail', HEAD, 'T-escalation-review', '[SUGGEST] 普通空值争议');
    const t = store.getTicket('T-escalation')!;
    const c = { store, engine, adapter: engine.adapter } as Ctx;
    const changed = await applyRunbookRules(c, { byId: new Map([[t.id, t]]), dead: new Map([[t.id, 'waiting_human']]) }, [{ id: 'expert-handoff', trigger: 'review_cap_non_blocker', action: 'escalate', max_auto: 1 }]);
    assert.equal(changed, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.executor, 'kimi-escalation');
    assert.match(fs.readFileSync(requests[0]!.prompt_path, 'utf8'), /急诊病历本/);
    assert.ok(store.why(t.id).some((e) => e.event_type === 'escalation_dispatch'));
    assert.ok(store.why(t.id).some((e) => e.event_type === 'runbook_auto' && e.summary === 'expert-handoff:escalate'));
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
