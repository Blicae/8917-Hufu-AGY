import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { extractReviewSeverity } from '../src/engine.ts';
import { decideCardAction } from '../src/mcp-cards.ts';
import { implDispatchArmed, reviewTriggerReady, syncInflight } from '../src/mcp-reconcile.ts';
import { openCtx, setKickPending } from '../src/mcp-snapshot.ts';
import type { DispatchRequest, TicketRecord, WorkflowConfig } from '../src/types.ts';

const base = 'a'.repeat(40), head = 'b'.repeat(40);
function fixture(t: TestContext, workflow: Partial<WorkflowConfig> = {}, reviewSlots: number | null = 4) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-sched-')));
  execFileSync('git', ['init', '-q', dir], { shell: false, windowsHide: true });
  const userConfig = path.join(dir, 'config.json');
  fs.writeFileSync(userConfig, JSON.stringify({
    tracker: { kind: 'local' }, budgets: { max_review_fails: 1 },
    runner: {
      admission: { enabled: false, burst_step: 4, max_concurrency: 11, ...(reviewSlots == null ? {} : { max_review_concurrency: reviewSlots }) },
      coding_executors: ['grok'], coding_tiers: { escalation: ['codex'] },
    },
    workflow: { review_mode: 'single', review_executors: ['claude'], ...workflow },
  }));
  for (const [key, value] of Object.entries({
    HUFU_USER_CONFIG: userConfig, HUFU_CONFIG: '', HUFU_PROFILE: '', HUFU_DB_PATH: '',
    HUFU_RUNNER_CMD: 'builtin', HUFU_TARGET_HOST: 'local', HUFU_TRACKER_PROJECT: '',
  })) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; });
  }
  const c = openCtx(dir, 'test');
  t.after(() => {
    c.stale = true;
    c.store.db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const starts: (DispatchRequest & { prompt: string })[] = [];
  t.mock.method(c.adapter, 'inspectWorktree', async () => ({ clean: true, head_sha: head }));
  c.adapter.checkMergeBase = async () => ({ merge_base: base, is_ancestor: true });
  c.adapter.isAncestor = async () => false;
  t.mock.method(c.adapter, 'start', async (req: DispatchRequest) => {
    starts.push({ ...req, prompt: fs.readFileSync(req.prompt_path, 'utf8') });
    return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'running' };
  });
  const ticket = (id: string, fields: Partial<TicketRecord> = {}) => {
    const worktree = path.join(dir, id);
    fs.mkdirSync(worktree);
    const row: TicketRecord = {
      id, worktree, title: id, host: 'local', state: 'queued', revision: 1, branch: `feat/${id}`, target_branch: 'main',
      base_sha: base, head_sha: null, reviewed_sha: null, author_family: 'grok', mr_iid: null, mr_url: null,
      start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: new Date().toISOString(), ...fields,
    };
    c.store.putTicket(row);
    return row;
  };
  const running = (id: string) => {
    const row = ticket(id, { state: 'running', hops: 0 });
    const d = c.engine.blank(row, 'impl', 'grok', 'grok');
    c.store.insertDispatch(d);
    c.engine.starting.add(d.dispatch_id);
    return d;
  };
  const ready = (id: string, fields?: Partial<TicketRecord>) => {
    const row = ticket(id, fields);
    c.store.audit(id, 'impl_done', 'done', null, { head_sha: head });
    return row;
  };
  return { c, ticket, ready, running, starts };
}

test('negated blockers do not shadow real blockers or structured severity tags', () => {
  for (const text of [
    '未发现合并阻塞项', '未见阻塞', '没有阻塞', '不存在阻塞', '不含阻塞', '无任何阻断',
    '零阻塞', '无 P0 / 无P1 / 未发现P0 / 未发现P1', '未发现 P0/P1', '未见明显的合并阻断',
  ]) assert.equal(extractReviewSeverity(text).has_blocker, false, text);
  for (const text of [
    '[P0]', '[P1]', '[BLOCK]', '存在合并阻塞项', '合并阻塞', '阻断发布', '必须修',
    '未发现合并阻塞项，但存在阻断发布的问题', '未发现P0，但 P1 仍存在',
  ]) assert.equal(extractReviewSeverity(text).has_blocker, true, text);
  for (const text of ['No P0/P1 blockers, only [P2]', 'No [P0]/[P1] blocking issues found, only [P2]']) {
    assert.deepEqual(extractReviewSeverity(text), { has_blocker: false, max_severity: 'P2' }, text);
  }
  assert.deepEqual(extractReviewSeverity('No blockers [P1] auth bypass, only [P2]'), { has_blocker: true, max_severity: 'P1' });
});

test('two clean rooms advance independently while all 11 coding slots are occupied', async (t) => {
  const { c, ready, running, starts } = fixture(t);
  const coding = Array.from({ length: 11 }, (_, i) => running(`coding-${i}`));
  const verify_commands = [[process.execPath, '-e', 'console.log("verified")']];
  const slow = ready('a-slow', { verify_commands }), fast = ready('b-fast', { verify_commands });
  const release = Promise.withResolvers<void>();
  const entered = new Set<string>();
  c.adapter.verifyPatch = async (_host, wt) => {
    entered.add(wt);
    if (wt === slow.worktree) await release.promise;
    return { ok: true, exit_code: 0, summary: 'verified', verifier_cleaned: true };
  };
  const drain = syncInflight(c);
  try {
    for (let i = 0; i < 100 && !starts.some((r) => r.ticket_id === fast.id); i++) await delay(10);
    assert.deepEqual([...entered].sort(), [slow.worktree, fast.worktree]);
    assert.deepEqual(starts.map((r) => r.ticket_id), [fast.id]);
    assert.ok(c.store.getMetaJson(`verify_lock:${slow.id}`));
    assert.equal(c.store.hostActiveCount('local', 'impl'), 11);
    assert.equal(c.store.hostActiveCount('local', 'review'), 1);
    assert.equal(c.store.hostActiveCount('local'), 12);
  } finally {
    release.resolve();
    await drain;
  }
  assert.equal(c.store.getTicket(slow.id)?.state, 'reviewing');
  assert.equal(c.store.hostActiveCount('local', 'review'), 2);
  c.store.finishDispatch(coding[0]!.dispatch_id, 'done', null, 0, null);
  const next = ready('z-next-coding', { hops: 0 });
  setKickPending(c, next.id, 'grok');
  await syncInflight(c);
  const prompt = starts.find((r) => r.ticket_id === next.id)?.prompt ?? '';
  assert.equal(c.store.hostActiveCount('local', 'impl'), 11);
  for (const phrase of ['无头自动执行态', '本票 Spec 与仓级规范', '忽略宿主交互式全局流程', '严禁自起外部审查 CLI', '--help', '拉起子 Agent', '遗留后台进程']) {
    assert.ok(prompt.includes(phrase), phrase);
  }
});

for (const mode of [undefined, 'context_only'] as const) {
  test(`review group ${mode ?? 'default serial'} controls scheduling and preserves sibling context`, async (t) => {
    const { c, ticket, ready, running, starts } = fixture(t, { review_group_mode: mode, auto_merge: true });
    const review_group = 'fixture-group';
    const mergeable = ready('mergeable', { review_group });
    assert.equal((await c.engine.beginReviews(mergeable.id)).ok, true);
    assert.equal((await c.engine.submitReview(mergeable.id, 'claude', 'pass', head)).ok, true);
    assert.equal(c.store.getTicket(mergeable.id)?.state, 'ready_to_merge');
    const merged: string[] = [];
    t.mock.method(c.engine, 'approveMerge', async (id: string) => {
      const row = c.store.getTicket(id)!;
      c.store.saveTicket({ ...row, state: 'merged' });
      merged.push(id);
      return { ok: true };
    });
    const coding = running('coding');
    c.store.saveTicket({ ...c.store.getTicket(coding.ticket_id)!, review_group });
    const first = ready('a-first', { review_group }), second = ready('b-second', { review_group });
    if (mode === 'context_only') {
      const queued = ticket('queued-coding', { hops: 0, review_group, updated_at: new Date(Date.now() + 1000).toISOString() });
      setKickPending(c, queued.id, 'grok');
    }
    starts.length = 0;
    await syncInflight(c);
    if (mode === 'context_only') {
      assert.equal(starts.at(-1)?.ticket_id, 'queued-coding');
      const reviews = starts.filter((r) => r.role === 'review');
      assert.deepEqual(reviews.map((r) => r.ticket_id).sort(), [first.id, second.id]);
      for (const row of reviews) {
        assert.match(row.prompt, /同组只读参考/);
        assert.match(row.prompt, row.ticket_id === first.id ? /b-second/ : /a-first/);
      }
      assert.deepEqual(merged, [mergeable.id]);
      return;
    }
    assert.equal(starts.length, 0);
    assert.equal(merged.length, 0);
    assert.ok(c.store.why(first.id).some((e) => e.event_type === 'review_group_wait'));
    c.store.finishDispatch(coding.dispatch_id, 'done', null, 0, null);
    c.store.saveTicket({ ...c.store.getTicket(coding.ticket_id)!, state: 'merged' });
    await syncInflight(c);
    assert.deepEqual(starts.map((r) => r.ticket_id), [first.id]);
    assert.ok(c.store.why(second.id).some((e) => e.event_type === 'review_group_chain_wait'));
    assert.equal(merged.length, 0);
  });
}

test('the shared host cap remains in effect when no review cap is configured', async (t) => {
  const { c, ready, running, starts } = fixture(t, {}, null);
  for (let i = 0; i < 11; i++) running(`coding-${i}`);
  const waiting = ready('waiting');
  await syncInflight(c);
  assert.equal(starts.length, 0);
  assert.equal(c.store.getTicket(waiting.id)?.state, 'queued');
});

test('a split cap also allows the second reviewer to continue while all coding slots are occupied', async (t) => {
  const { c, ready, running, starts } = fixture(t, { review_mode: 'dual', review_executors: ['claude', 'codex'] });
  const row = ready('dual');
  assert.equal((await c.engine.beginReviews(row.id, 1, 4)).ok, true);
  const first = starts[0]!;
  assert.equal((await c.engine.submitReview(row.id, first.executor, 'pass', head)).ok, true);
  for (let i = 0; i < 11; i++) running(`coding-${i}`);
  await syncInflight(c);
  assert.equal(starts.length, 2);
  assert.equal(starts[1]?.ticket_id, row.id);
  assert.notEqual(starts[1]?.executor, first.executor);
});

for (const kind of ['same_head', 'no_reviewer'] as const) {
  test(`requeuing ${kind} permits a fresh card if the same condition recurs`, async (t) => {
    const { c, ready } = fixture(t, { review_executors: kind === 'no_reviewer' ? ['grok'] : ['claude'] });
    const row = ready(kind);
    if (kind === 'same_head') {
      c.store.audit(row.id, 'review_verdict', 'claude:fail', null, { head, summary: '[P1] 必须修断言' });
    }
    const reason = kind === 'same_head' ? 'same_head_after_fail' : 'self_review';
    assert.equal((await c.engine.beginReviews(row.id)).reason, reason);
    const first = c.store.listOpenCards().find((card) => card.ticket_id === row.id);
    assert.equal(first?.id, `card:${row.id}:${kind}:1`);
    assert.deepEqual(decideCardAction(c.store, first!.id, 'retry_impl'), { ok: true });
    assert.equal(c.store.getTicket(row.id)?.state, 'queued');
    assert.equal(c.store.getTicket(row.id)?.revision, 2);
    assert.equal((await c.engine.beginReviews(row.id)).reason, reason);
    assert.deepEqual(c.store.listOpenCards().map((card) => card.id), [`card:${row.id}:${kind}:2`]);
  });
}

for (const mode of ['no input', 'advisor note', 'guardrail advice', 'append only', 'mixed input'] as const) {
  const needsImpl = mode === 'append only' || mode === 'mixed input';
  test(`retrying a stuck review with ${mode} dispatches ${needsImpl ? 'coding' : 'review'}`, async (t) => {
    const { c, ready, starts } = fixture(t);
    const row = ready('stuck');
    const impl = c.engine.blank(row, 'impl', 'grok', 'grok');
    c.store.insertDispatch(impl);
    c.store.finishDispatch(impl.dispatch_id, 'done', null, 0, null);
    assert.equal((await c.engine.beginReviews(row.id)).ok, true);
    await c.engine.finishStuckReview(starts[0]!.dispatch_id, 'SPAWN_FAIL');
    const card = c.store.listOpenCards().find((item) => item.id === `card:${row.id}:review_stuck:1`);
    assert.ok(card);
    const annotation = {
      note: mode === 'no input' || mode === 'append only' ? undefined : '只看并发用例',
      append_text: needsImpl ? '补并发用例' : undefined,
    };
    assert.deepEqual(decideCardAction(c.store, card.id, 'retry_review', 'advisor', 8, 2, undefined, annotation),
      mode === 'no input' ? { ok: true } : { ok: true, annotated: true });
    if (mode === 'guardrail advice') c.store.audit(row.id, 'guardrail_decision', 'fixture:advise', null, { phase: 'pre_review', revision: 2, head_sha: head, action: 'advise' });
    const queued = c.store.getTicket(row.id)!;
    assert.equal(reviewTriggerReady(c, queued), !needsImpl);
    assert.equal(implDispatchArmed(c, queued), needsImpl);
    starts.length = 0;
    await syncInflight(c);
    assert.deepEqual(starts.map(({ role, revision }) => ({ role, revision })), [{ role: needsImpl ? 'impl' : 'review', revision: 2 }]);
    if (needsImpl) {
      const context = JSON.parse(fs.readFileSync(starts[0]!.context_path!, 'utf8'));
      assert.ok(context.pending_inputs.includes('补并发用例'));
    }
  });
}

test('a nonblocking pre-review decision cannot fall through to a pending coding kick', async (t) => {
  const { c, ready, starts } = fixture(t);
  const row = ready('advice', { revision: 2 });
  c.store.audit(row.id, 'guardrail_decision', 'fixture:advise', null, { phase: 'pre_review', revision: 2, head_sha: head, action: 'advise' });
  setKickPending(c, row.id, 'grok');
  await syncInflight(c);
  assert.deepEqual(starts, []);
  assert.equal(c.store.getTicket(row.id)?.state, 'queued');
});

test('dual review waits for an active round but uses the last slot beside an uncertain cancellation', async (t) => {
  const { c, ready, starts } = fixture(t, { review_mode: 'dual', review_executors: ['claude', 'codex'] }, 2);
  const active = ready('active'), waiting = ready('waiting');
  assert.equal((await c.engine.beginReviews(active.id, 1, 2)).ok, true);
  const first = starts[0]!;
  t.mock.method(c.adapter, 'status', async (dispatch_id: string) => ({ schema_version: 1, dispatch_id, remote: 'unknown' }));
  await syncInflight(c);
  assert.deepEqual(starts.map((r) => r.ticket_id), [active.id]);
  c.engine.lockUncertainById(first.dispatch_id, null);
  assert.equal(c.store.hostActiveCount('local', 'review'), 1);
  await syncInflight(c);
  assert.deepEqual(starts.map((r) => r.ticket_id), [active.id, waiting.id]);
  assert.equal(c.store.getTicket(active.id)?.state, 'cancel_uncertain');
  assert.equal(c.store.hostActiveCount('local', 'review'), 2);
});

for (const [reviewers, priorAuthor, rescue] of [
  [['grok', 'codex'], false, false],
  [['grok', 'codex', 'claude'], false, true],
  [['grok', 'codex', 'claude'], true, false],
] as const) {
  test(`escalation preserves an independent review family for pool size ${reviewers.length}, prior author ${priorAuthor}`, async (t) => {
    const { c, ready, starts } = fixture(t, { review_executors: [...reviewers] });
    const row = ready('rescue');
    if (priorAuthor) {
      const prior = c.engine.blank(row, 'impl', 'claude', 'anthropic');
      c.store.insertDispatch(prior);
      c.store.finishDispatch(prior.dispatch_id, 'done', null, 0, null);
    }
    const res = await c.engine.beginReviews(row.id);
    assert.equal(res.ok, true);
    const first = starts[0]!;
    assert.equal((await c.engine.submitReview(row.id, first.executor, 'fail', head, first.dispatch_id, '[P1] 必须修断言')).ok, true);
    assert.deepEqual(starts.filter((r) => r.role === 'impl').map((r) => r.executor), rescue ? ['codex'] : []);
    assert.equal(c.store.why(row.id).some((e) => e.event_type === 'escalation_dispatch'), rescue);
    assert.equal(c.store.listOpenCards().some((card) => card.id.includes(':review_cap:')), !rescue);
  });
}
