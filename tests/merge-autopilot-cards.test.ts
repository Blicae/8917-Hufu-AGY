import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { LocalRunnerAdapter } from '../src/adapter.ts';
import { classifyPlanScope, runAutopilot } from '../src/autopilot.ts';
import { HufuEngine } from '../src/engine.ts';
import { decideCardAction } from '../src/mcp-cards.ts';
import { bindMr } from '../src/mcp-reconcile.ts';
import { openCtx, probeIdentityOf } from '../src/mcp-snapshot.ts';
import { HufuStore } from '../src/store.ts';
import { loadConfig, type AutopilotState, type RunnerAdapter, type TicketRecord, type TrackerSnapshot } from '../src/types.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true }).trim();

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-merge-')));
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  git(root, 'config', 'user.name', 'fixture');
  fs.writeFileSync(path.join(root, 'shared.txt'), 'base\n');
  git(root, 'add', 'shared.txt');
  git(root, 'commit', '-m', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  const dbPath = path.join(root, '.git', 'hufu', 'hufu.sqlite');
  const store = new HufuStore(dbPath);
  t.after(() => {
    store.db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });
  return { root, base, store, dbPath };
}

function ticket(worktree: string, base: string, head: string, changes: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: 'T-wave', title: 'wave ticket', state: 'ready_to_merge', revision: 1, wave: 1, host: 'local',
    worktree, branch: 'feat/ticket', target_branch: 'main', base_sha: base, head_sha: head, reviewed_sha: head,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: new Date().toISOString(), ...changes,
  };
}

test('target tip advance requires zero changed-file overlap in both merge modes', async (t) => {
  for (const mode of ['local', 'github'] as const) {
    for (const scenario of ['disjoint paths merge', 'overlap blocks', 'target first drifts before claim',
      'rewritten target blocks despite disjoint paths', 'merge base lookup failure blocks'] as const) {
      await t.test(`${mode}: ${scenario}`, async (t) => {
        const { root, base, store } = fixture(t);
        const worktree = path.join(root, '.git', 'ticket');
        git(root, 'worktree', 'add', '-b', 'feat/ticket', worktree);
        git(worktree, 'commit', '--allow-empty', '-m', 'shared ancestor');
        const common = git(worktree, 'rev-parse', 'HEAD');
        const lateAdvance = scenario === 'target first drifts before claim';
        const rewrittenTarget = scenario === 'rewritten target blocks despite disjoint paths';
        if (lateAdvance) git(worktree, 'commit', '--allow-empty', '-m', 'future shared ancestor');
        const futureCommon = git(worktree, 'rev-parse', 'HEAD');
        fs.writeFileSync(path.join(worktree, 'shared.txt'), 'ticket\n');
        git(worktree, 'commit', '-am', 'ticket change');
        const head = git(worktree, 'rev-parse', 'HEAD');
        assert.equal(git(root, 'merge-base', head, 'main'), base);
        git(root, 'merge', '--ff-only', common);
        if (rewrittenTarget) git(root, 'update-ref', 'refs/heads/main', base, common);
        const siblingFile = scenario === 'overlap blocks' ? 'shared.txt' : 'sibling.txt';
        fs.writeFileSync(path.join(root, siblingFile), 'sibling\n');
        git(root, 'add', siblingFile);
        git(root, 'commit', '-m', 'same wave sibling');
        const tip = git(root, 'rev-parse', 'HEAD');
        assert.equal(git(root, 'merge-base', head, tip), rewrittenTarget ? base : common);
        const reviewedBase = lateAdvance || rewrittenTarget ? common : base;
        if (lateAdvance) {
          const claim = store.claimBranchMerge.bind(store);
          t.mock.method(store, 'claimBranchMerge', (id: string, revision: number, sha: string) => {
            git(root, 'merge', '--no-edit', futureCommon);
            fs.writeFileSync(path.join(root, 'shared.txt'), 'sibling\n');
            git(root, 'commit', '-am', 'second advance before merge claim');
            return claim(id, revision, sha);
          });
        }

        const runner = new LocalRunnerAdapter(loadConfig(root), { repoDir: root });
        let mrMerges = 0;
        const adapter: RunnerAdapter = Object.assign(runner, {
          async checkMergeBase(_host: string, wt: string, sha: string, target: string) {
            if (scenario === 'merge base lookup failure blocks') throw new Error('git merge-base unavailable');
            return { merge_base: git(wt, 'merge-base', sha, target), is_ancestor: false };
          },
          async probeTracker(): Promise<TrackerSnapshot> {
            return { schema_version: 1, project: 'fixture/repo', iid: 7, url: '', state: 'opened', source_sha: head,
              result_sha: null, target_tip: git(root, 'rev-parse', 'main'), target_branch: 'main', ci_state: 'success', ci_head_sha: head };
          },
          async mergeMr(_project: string, _iid: number, sha: string) {
            mrMerges += 1;
            assert.equal(sha, head);
            return { merged: true };
          },
        });
        const row = ticket(worktree, base, head, { mr_iid: mode === 'local' ? null : 7 });
        store.putTicket(row);
        store.audit(row.id, 'review_bound', 'single', null, { head_sha: head, merge_base: reviewedBase, target_branch: 'main' });
        const engine = new HufuEngine(store, adapter, { trackerKind: mode, project: mode === 'local' ? '' : 'fixture/repo' });
        const shouldMerge = scenario === 'disjoint paths merge';
        assert.deepEqual(await engine.approveMerge(row.id), shouldMerge ? { ok: true } : { ok: false, reason: 'merge_base' });
        assert.equal(store.getTicket(row.id)?.state, shouldMerge ? 'merged' : 'ready_to_merge');
        assert.equal(mrMerges, mode === 'github' && shouldMerge ? 1 : 0);
        if (mode === 'local') {
          const hasOverlap = scenario === 'overlap blocks' || lateAdvance;
          assert.equal(git(root, 'show', 'main:shared.txt'), shouldMerge ? 'ticket' : hasOverlap ? 'sibling' : 'base');
        }
      });
    }
  }
});

test('local merge blocks when the current target tip cannot be resolved', async (t) => {
  const { root, base, store } = fixture(t);
  const worktree = path.join(root, '.git', 'ticket');
  git(root, 'worktree', 'add', '-b', 'feat/ticket', worktree);
  fs.writeFileSync(path.join(worktree, 'ticket.txt'), 'ticket\n');
  git(worktree, 'add', 'ticket.txt');
  git(worktree, 'commit', '-m', 'ticket change');
  const head = git(worktree, 'rev-parse', 'HEAD');
  git(root, 'commit', '--allow-empty', '-m', 'target advance');
  const tip = git(root, 'rev-parse', 'HEAD');

  const row = ticket(worktree, base, head);
  store.putTicket(row);
  store.audit(row.id, 'review_bound', 'single', null, { head_sha: head, merge_base: base, target_tip: base, target_branch: 'main' });
  const runner = new LocalRunnerAdapter(loadConfig(root), { repoDir: root });
  t.mock.method(runner, 'resolveRef', async () => null);
  const engine = new HufuEngine(store, runner, { trackerKind: 'local' });
  assert.deepEqual(await engine.approveMerge(row.id), { ok: false, reason: 'merge_base' });
  assert.equal(store.getTicket(row.id)?.state, 'ready_to_merge');
  assert.equal(git(root, 'rev-parse', 'main'), tip);
});

function mrCampaign(t: TestContext, options: { bound: boolean; host?: string; explicit?: boolean; dirty?: boolean }) {
  const setup = fixture(t);
  const { root, base, store } = setup;
  const host = options.host ?? 'local';
  const head = 'a'.repeat(40), project = 'fixture/repo', url = 'https://github.com/fixture/repo/pull/7';
  const rerunMarker = path.join(root, '.git', 'verify-reran');
  const verify = [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(rerunMarker)}, 'ran')`];
  git(root, 'remote', 'add', 'origin', 'https://github.com/fixture/repo.git');
  if (options.dirty) fs.writeFileSync(path.join(root, 'untracked.txt'), 'local changes\n');
  const config = path.join(root, '.git', 'user-fixture.json');
  fs.writeFileSync(config, JSON.stringify({
    schema_version: 1, trusted_workspaces: [root],
    tracker: { kind: 'github', project, target_branch: 'main' },
    runner: { target_host: host, admission: { enabled: false, pace_interval_ms: 1000 }, families: { reviewer: 'claude' } },
    workflow: { review_mode: 'single', auto_merge: true, ...(options.explicit ? { final_verify_commands: [verify] } : {}) },
    gc: { auto_delete: false },
  }));
  const prev = { config: process.env.HUFU_USER_CONFIG, db: process.env.HUFU_DB_PATH };
  process.env.HUFU_USER_CONFIG = config;
  delete process.env.HUFU_DB_PATH;
  t.after(() => {
    if (prev.config === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prev.config;
    if (prev.db === undefined) delete process.env.HUFU_DB_PATH; else process.env.HUFU_DB_PATH = prev.db;
  });
  const row = ticket(path.join(root, '.git', 'ticket'), base, head, {
    host, mr_iid: options.bound ? 7 : null, mr_url: options.bound ? url : null, verify_commands: [verify],
  });
  store.putTicket(row);
  store.insertDispatch({
    dispatch_id: 'D-review', ticket_id: row.id, revision: 1, role: 'review', executor: 'reviewer',
    family: 'claude', host, state: 'pass', remote_handle: 'round', exit_code: 0, error_code: null, retry_after_at: null,
    receipt_path: path.join(root, '.git', 'review.json'), created_at: row.updated_at, finished_at: row.updated_at, head_sha: head,
  });
  store.audit(row.id, 'review_bound', 'single', 'D-review', {
    head_sha: head, merge_base: base, target_branch: 'main', review_mode: 'single', executors: ['reviewer'], round_handle: 'round',
    tracker_kind: 'github', project,
  });
  let merged = false;
  t.mock.method(LocalRunnerAdapter.prototype, 'findMrByBranch', async () => null);
  t.mock.method(LocalRunnerAdapter.prototype, 'probeTracker', async (): Promise<TrackerSnapshot> => ({
    schema_version: 1, project, iid: 7, url, state: merged ? 'merged' : 'opened', source_sha: head,
    result_sha: null, target_tip: base, target_branch: 'main', source_branch: row.branch, ci_state: 'success', ci_head_sha: head,
  }));
  t.mock.method(LocalRunnerAdapter.prototype, 'inspectWorktree', async (_targetHost: string, worktree: string) => {
    const ticketTree = worktree === row.worktree;
    const status = ticketTree ? '' : git(worktree, 'status', '--porcelain');
    return { clean: !status, head_sha: ticketTree ? head : git(worktree, 'rev-parse', 'HEAD'), stash_count: 0, extra_ignored: [], status_text: status };
  });
  t.mock.method(LocalRunnerAdapter.prototype, 'checkMergeBase', async () => ({ merge_base: base, is_ancestor: false }));
  const ancestor = t.mock.method(LocalRunnerAdapter.prototype, 'isAncestor', async (targetHost: string, worktree: string, sha: string, ref: string) =>
    merged && targetHost === host && host !== 'local' && worktree === row.worktree && sha === head && ref === 'main');
  const merge = t.mock.method(LocalRunnerAdapter.prototype, 'mergeMr', async () => { merged = true; return { merged: true }; });
  return { ...setup, row, ancestor, merge, rerunMarker };
}

test('autopilot un-parks a not_ready ticket after manual MR binding', async (t) => {
  const { root, store, row, merge, rerunMarker } = mrCampaign(t, { bound: false, dirty: true });
  const external = openCtx(root, '');
  const ap = runAutopilot(['--cwd', root, '--tickets', row.id, '--interval', '250', '--json']);
  let parked = false, bound = false;
  try {
    const parkUntil = Date.now() + 5000;
    while (Date.now() < parkUntil) {
      if (store.getMetaJson<AutopilotState>('autopilot_state')?.parked_count === 1) { parked = true; break; }
      await new Promise((r) => setTimeout(r, 25));
    }
    if (parked) bound = (await bindMr(external, row.id, 7)).ok;
    const mergeUntil = Date.now() + 5000;
    while (bound && Date.now() < mergeUntil && store.getTicket(row.id)?.state !== 'merged') {
      await new Promise((r) => setTimeout(r, 25));
    }
    const stalled = store.getTicket(row.id);
    if (bound && stalled?.state === 'ready_to_merge' && store.getMetaJson<AutopilotState>('autopilot_state')?.status === 'running') {
      store.saveTicket({ ...stalled, state: 'failed' });
    }
    assert.equal(await ap, 0);
    assert.equal(parked && bound, true);
    assert.equal(merge.mock.callCount(), 1);
    assert.equal(store.getTicket(row.id)?.state, 'merged');
    assert.equal(fs.existsSync(rerunMarker), false);
  } finally { external.stale = true; external.store.db.close(); }
});

test('auto_publish_skip after the latest MR bind is a permanent parking reason', (t) => {
  const { root, store, row } = mrCampaign(t, { bound: true });
  const ctx = openCtx(root, '');
  try {
    store.audit(row.id, 'auto_publish_skip', 'old failure');
    store.audit(row.id, 'bind_mr', '#7');
    assert.equal(classifyPlanScope(ctx, [row.id]).dead.has(row.id), false);
    store.audit(row.id, 'auto_publish_skip', 'push_auth');
    assert.equal(classifyPlanScope(ctx, [row.id]).dead.get(row.id), 'push_auth');
  } finally { ctx.stale = true; ctx.store.db.close(); }
});

test('auto_publish_skip is revision-scoped and a later successful publish heals parking', (t) => {
  const { root, base, store, row } = mrCampaign(t, { bound: true });
  const ctx = openCtx(root, '');
  try {
    store.audit(row.id, 'bind_mr', '#7');
    store.audit(row.id, 'auto_publish_skip', 'older revision', null, { rev: row.revision - 1 });
    assert.equal(classifyPlanScope(ctx, [row.id]).dead.has(row.id), false);
    store.audit(row.id, 'auto_publish_skip', 'current failure', null, { revision: row.revision });
    assert.equal(classifyPlanScope(ctx, [row.id]).dead.get(row.id), 'current failure');
    store.audit(row.id, 'auto_publish_mr', '#7');
    assert.equal(classifyPlanScope(ctx, [row.id]).dead.has(row.id), false);
    store.audit(row.id, 'auto_publish_skip', 'waiting for source update', null, { rev: row.revision });
    ctx.probeCache = new Map([[`${probeIdentityOf(ctx)}:7`, { at: Date.now(), snap: {
      schema_version: 1, project: 'fixture/repo', iid: 7, url: row.mr_url!, state: 'opened', source_sha: row.reviewed_sha,
      result_sha: null, target_tip: base, target_branch: 'main', ci_state: 'success', ci_head_sha: row.reviewed_sha,
    } }]]);
    assert.equal(classifyPlanScope(ctx, [row.id]).dead.has(row.id), false, 'a live MR at reviewed_sha heals the skip');
  } finally { ctx.stale = true; ctx.store.db.close(); }
});

test('autopilot honors a recorded publish blocker before its first merge attempt', async (t) => {
  const { root, store, row, merge, base } = mrCampaign(t, { bound: true });
  t.mock.method(LocalRunnerAdapter.prototype, 'probeTracker', async (): Promise<TrackerSnapshot> => ({
    schema_version: 1, project: 'fixture/repo', iid: 7, url: row.mr_url!, state: 'opened', source_sha: null,
    result_sha: null, target_tip: base, target_branch: 'main', source_branch: row.branch, ci_state: 'success', ci_head_sha: null,
  }));
  store.audit(row.id, 'bind_mr', '#7');
  store.audit(row.id, 'auto_publish_skip', 'push_auth');
  assert.equal(await runAutopilot(['--cwd', root, '--tickets', row.id, '--interval', '250', '--json']), 1);
  assert.equal(merge.mock.callCount(), 0);
  assert.equal(store.getTicket(row.id)?.state, 'ready_to_merge');
  const state = store.getMetaJson<AutopilotState>('autopilot_state');
  assert.equal(state?.status, 'partial_parked');
  assert.match(state?.summary ?? '', /push_auth/);
});

test('autopilot trusts remote merge evidence when explicit final verify cannot run locally', async (t) => {
  for (const tc of [
    { name: 'dirty local checkout, remote ancestry', host: 'ssh-fixture', dirty: true },
    { name: 'stale local checkout, merged MR', host: 'local', dirty: false },
    { name: 'no ancestry operation, merged MR', host: 'local', dirty: false, noAncestry: true },
  ]) {
    await t.test(tc.name, async (t) => {
      const { root, base, store, row, ancestor, rerunMarker } = mrCampaign(t, { ...tc, bound: true, explicit: true });
      const prototype = LocalRunnerAdapter.prototype;
      const ancestry = Object.getOwnPropertyDescriptor(prototype, 'isAncestor')!;
      if (tc.noAncestry) {
        t.mock.method(prototype, 'inspectWorktree', async (_host: string, worktree: string) => ({
          clean: true, head_sha: worktree === row.worktree ? row.head_sha : base,
          stash_count: 0, extra_ignored: [], status_text: '',
        }));
        Object.defineProperty(prototype, 'isAncestor', { ...ancestry, value: undefined });
      }
      try {
        assert.equal(await runAutopilot(['--cwd', root, '--tickets', row.id, '--interval', '250', '--json']), 0);
      } finally {
        if (tc.noAncestry) Object.defineProperty(prototype, 'isAncestor', ancestry);
      }
      const state = store.getMetaJson<AutopilotState>('autopilot_state');
      assert.equal(state?.status, 'completed');
      assert.match(state?.summary ?? '', /local_final_verify_skipped\(remote_merged\)/);
      if (!tc.noAncestry) assert.ok(ancestor.mock.calls.some(({ arguments: args }) => args[0] === row.host && args[1] === row.worktree && args[2] === row.head_sha && args[3] === row.target_branch));
      assert.equal(fs.existsSync(rerunMarker), false);
    });
  }
});

function askCard(store: HufuStore, row: TicketRecord, kind: string) {
  const id = `card:${row.id}:${kind}:${row.revision}`;
  store.putTicket(row);
  store.putCard({ id, ticket_id: row.id, expected_revision: row.revision, kind: 'ask',
    title: kind, body: '', options_json: null, decision: null, decided_at: null });
  return id;
}

test('review_cap offers retry_impl, honors max_hops and returns the ticket to coding with the latest review', async (t) => {
  const { root, base, store } = fixture(t);
  const row = ticket(root, base, base, { state: 'reviewing', revision: 3, review_fails: 1, hops: 2,
    pending_input_json: JSON.stringify(['keep this input', 'review_fail: old note']) });
  store.putTicket(row);
  store.audit(row.id, 'review_verdict', 'reviewer:fail', null, { full_summary: 'earlier review' });
  store.audit(row.id, 'review_bound', 'single', null, { head_sha: base, round_handle: 'round' });
  store.insertDispatch({
    dispatch_id: 'D-cap', ticket_id: row.id, revision: row.revision, role: 'review', executor: 'claude', family: 'claude',
    host: row.host, state: 'running', remote_handle: 'round', exit_code: null, error_code: null, retry_after_at: null,
    receipt_path: path.join(root, '.git', 'review.json'), created_at: row.updated_at, finished_at: null, head_sha: base,
  });
  const note = '补齐边界校验'.repeat(110);
  const engine = new HufuEngine(store, new LocalRunnerAdapter(loadConfig(root), { repoDir: root }));
  assert.equal((await engine.submitReview(row.id, 'claude', 'fail', base, 'D-cap', note)).ok, true);
  const card = store.listOpenCards().find((c) => c.id === `card:${row.id}:review_cap:3`);
  assert.ok(card);
  assert.deepEqual(JSON.parse(card.options_json ?? '[]'), ['approve_override', 'retry_impl', 'retry_review', 'stop']);
  assert.match(card.body, /retry_impl.*携带审后意见退回编码/);
  const id = card.id;
  assert.deepEqual(decideCardAction(store, id, 'retry_impl', undefined, 2, 4),
    { ok: false, err: 'max_hops budget exhausted; choose approve_override or stop' });
  assert.equal(store.getTicket(row.id)?.state, 'waiting_human');
  assert.ok(store.listOpenCards().some((c) => c.id === id));

  assert.deepEqual(decideCardAction(store, id, 'retry_impl', undefined, 3, 4), { ok: true });
  const next = store.getTicket(row.id)!;
  assert.equal(next.state, 'queued');
  assert.equal(next.revision, 4);
  assert.equal(next.reviewed_sha, null);
  assert.equal(next.review_fails, 1);
  assert.equal(next.hops, 2);
  assert.deepEqual(JSON.parse(next.pending_input_json), [
    'keep this input',
    `review_fail: ${note} — 请根据上述审查阻塞点修改代码、跑通验证并提交新 commit。`,
  ]);
  assert.ok(store.why(row.id).some((e) => e.event_type === 'retry_impl' && e.summary === id));
});

test('review_cap retry_impl can recover a legacy ticket with no pending input array', (t) => {
  const { root, base, store } = fixture(t);
  const row = ticket(root, base, base, { state: 'waiting_human', pending_input_json: 'null' });
  const id = askCard(store, row, 'review_cap');
  store.audit(row.id, 'review_verdict', 'reviewer:fail', null, { summary: '补齐边界校验' });
  assert.deepEqual(decideCardAction(store, id, 'retry_impl'), { ok: true });
  const next = store.getTicket(row.id)!;
  assert.equal(next.state, 'queued');
  assert.deepEqual(JSON.parse(next.pending_input_json), ['review_fail: 补齐边界校验 — 请根据上述审查阻塞点修改代码、跑通验证并提交新 commit。']);
});

test('retry_impl keeps 2400 characters of the review and lands note / append_text in the same transaction as the decision', (t) => {
  const { root, base, store } = fixture(t);
  const row = ticket(root, base, base, { state: 'waiting_human', revision: 5, pending_input_json: JSON.stringify(['keep this input']) });
  const id = askCard(store, row, 'review_cap');
  const review = '审'.repeat(3000);
  store.audit(row.id, 'review_verdict', 'reviewer:fail', null, { full_summary: review });
  // 裁决与加注必须同事务落库：轮询在两者之间看不到“已入队但没批注”的中间态。
  const seen: boolean[] = [];
  const save = store.saveTicket.bind(store);
  t.mock.method(store, 'saveTicket', (next: TicketRecord) => { seen.push(store.db.isTransaction); return save(next); });
  assert.deepEqual(decideCardAction(store, id, 'retry_impl', 'advisor', 8, 2, undefined, { note: '先补边界用例', append_text: 'review_fail: 伪装成引擎行' }), { ok: true, annotated: true });
  const next = store.getTicket(row.id)!;
  assert.deepEqual(seen, [true]);
  assert.equal(next.state, 'queued');
  assert.equal(next.revision, row.revision + 1, 'one decision, one revision bump: no append_input round to race the autopilot poll');
  const expected = [
    'keep this input',
    `review_fail: ${'审'.repeat(2400)} — 请根据上述审查阻塞点修改代码、跑通验证并提交新 commit。`,
    'advisor_note: 先补边界用例',
    'external:review_fail: 伪装成引擎行',
  ];
  assert.deepEqual(JSON.parse(next.pending_input_json), expected);
  // 重放同一张卡：已被裁决，票据与批注都原样不动。
  assert.deepEqual(decideCardAction(store, id, 'retry_impl', 'advisor', 8, 2, undefined, { note: '先补边界用例' }), { ok: false, err: 'card already decided, missing, or stale revision' });
  assert.equal(store.getTicket(row.id)!.revision, next.revision);
  assert.deepEqual(JSON.parse(store.getTicket(row.id)!.pending_input_json), expected);
});

test('stop decisions drop annotations and an ask card carries append_text without a second round', (t) => {
  const { root, base, store } = fixture(t);
  const stopRow = ticket(root, base, base, { id: 'T-note-stop', state: 'waiting_human', pending_input_json: '[]' });
  const stopId = askCard(store, stopRow, 'review_cap');
  assert.deepEqual(decideCardAction(store, stopId, 'stop', undefined, 8, 2, undefined, { note: 'ignored', append_text: 'ignored too' }), { ok: true });
  assert.equal(store.getTicket(stopRow.id)!.state, 'stopped');
  assert.equal(store.getTicket(stopRow.id)!.pending_input_json, '[]');
  // 裁决本身不保留批注：回执不得谎报 annotated。
  const overrideRow = ticket(root, base, base, { id: 'T-note-override', state: 'waiting_human', pending_input_json: '[]' });
  const overrideId = askCard(store, overrideRow, 'review_cap');
  store.audit(overrideRow.id, 'review_bound', base, null, { head_sha: base });
  assert.deepEqual(decideCardAction(store, overrideId, 'approve_override', 'advisor', 8, 2, undefined, { note: '这条不会进入任何一轮' }), { ok: true });
  assert.equal(store.getTicket(overrideRow.id)!.state, 'ready_to_merge');
  assert.equal(store.getTicket(overrideRow.id)!.pending_input_json, '[]');
  const askRow = ticket(root, base, base, { id: 'T-note-ask', state: 'waiting_human', pending_input_json: '[]' });
  const askId = askCard(store, askRow, 'ask');
  assert.deepEqual(decideCardAction(store, askId, '继续', 'advisor', 8, 2, undefined, { append_text: '顺便补一条日志' }), { ok: true, annotated: true });
  const next = store.getTicket(askRow.id)!;
  assert.equal(next.state, 'queued');
  assert.deepEqual(JSON.parse(next.pending_input_json), [`card:${askId}=继续`, '顺便补一条日志']);
});

test('review_cap retry_review lands the note in the same transaction as the requeue', (t) => {
  const { root, base, store } = fixture(t);
  const row = ticket(root, base, base, { state: 'waiting_human', revision: 4, pending_input_json: JSON.stringify(['keep this input']) });
  const id = askCard(store, row, 'review_cap');
  assert.deepEqual(decideCardAction(store, id, 'retry_review', 'advisor', 8, 2, undefined, { note: '只看并发用例', append_text: '补一条并发用例' }), { ok: true, annotated: true });
  const next = store.getTicket(row.id)!;
  assert.equal(next.state, 'queued');
  assert.equal(next.revision, 5);
  assert.equal(next.reviewed_sha, row.reviewed_sha, 'retry_review keeps the reviewed SHA');
  assert.deepEqual(JSON.parse(next.pending_input_json), ['keep this input', 'advisor_note: 只看并发用例', '补一条并发用例']);
  assert.deepEqual(decideCardAction(store, id, 'retry_review', 'advisor', 8, 2, undefined, { note: '只看并发用例' }), { ok: false, err: 'card already decided, missing, or stale revision' });
  assert.deepEqual(JSON.parse(store.getTicket(row.id)!.pending_input_json), JSON.parse(next.pending_input_json));
});

test('review_stuck retry_review and clean_commit retry_impl report annotated only when a line was added', (t) => {
  const { root, base, store } = fixture(t);
  const stuck = ticket(root, base, base, { id: 'T-note-stuck', state: 'waiting_human', pending_input_json: JSON.stringify(['advisor_note: 已有批注']) });
  const stuckId = askCard(store, stuck, 'review_stuck');
  // 同一行已存在：不重放，也就不算新加注。
  assert.deepEqual(decideCardAction(store, stuckId, 'retry_review', 'advisor', 8, 2, undefined, { note: '已有批注' }), { ok: true });
  assert.deepEqual(JSON.parse(store.getTicket(stuck.id)!.pending_input_json), ['advisor_note: 已有批注']);
  const clean = ticket(root, base, base, { id: 'T-note-clean', state: 'waiting_human', pending_input_json: '[]' });
  const cleanId = askCard(store, clean, 'clean_commit');
  assert.deepEqual(decideCardAction(store, cleanId, 'retry_impl', 'advisor', 8, 2, undefined, { note: '记得提交' }), { ok: true, annotated: true });
  assert.deepEqual(JSON.parse(store.getTicket(clean.id)!.pending_input_json), ['clean_commit_nudge: 请检查 git status 并执行 git add / git commit 提交当前改动（如未完成请先补齐并验证）。', 'advisor_note: 记得提交']);
});

test('card preflight rejects non-waiting tickets and clean/gate retries with inflight dispatches before decideCard', (t) => {
  const { root, base, store } = fixture(t);
  t.mock.method(store, 'decideCard', () => { throw new Error('decideCard must not be entered'); });
  for (const [i, kind] of ['review_cap', 'review_stuck', 'clean_commit', 'merge_conflict', 'gate_cap'].entries()) {
    const row = ticket(root, base, base, { id: `T-preflight-state-${i}`, state: 'queued' });
    const id = askCard(store, row, kind);
    const decision = kind === 'review_stuck' ? 'retry_review' : 'retry_impl';
    assert.equal(decideCardAction(store, id, decision).ok, false, kind);
  }
  for (const kind of ['clean_commit', 'gate_cap']) {
    const row = ticket(root, base, base, { id: `T-preflight-fly-${kind}`, state: 'waiting_human' });
    const id = askCard(store, row, kind);
    store.insertDispatch({
      dispatch_id: `D-${kind}`, ticket_id: row.id, revision: row.revision, role: 'impl', executor: 'codex', family: 'openai', host: 'local',
      state: 'inflight', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null,
      receipt_path: path.join(root, '.git', `${kind}.json`), created_at: row.updated_at, finished_at: null,
    });
    assert.equal(decideCardAction(store, id, 'retry_impl').ok, false, kind);
  }
});

test('the merge gate insists on MR source_sha === ci_head_sha === reviewed_sha before touching the remote', async (t) => {
  const { root, row, merge, base } = mrCampaign(t, { bound: true });
  const c = openCtx(root, '');
  const opened = (patch: Partial<TrackerSnapshot>) => ({
    schema_version: 1, project: 'fixture/repo', iid: 7, url: row.mr_url!, state: merge.mock.callCount() ? 'merged' : 'opened', source_sha: row.reviewed_sha,
    result_sha: null, target_tip: base, target_branch: 'main', source_branch: row.branch, ci_state: 'success', ci_head_sha: row.reviewed_sha, ...patch,
  });
  let gate: Partial<TrackerSnapshot> = {};
  t.mock.method(LocalRunnerAdapter.prototype, 'probeTracker', async () => opened(gate));
  try {
    for (const [patch, reason] of [[{ ci_head_sha: base }, 'ci'], [{ source_sha: base }, 'source_sha'], [{ ci_state: 'running' }, 'ci']] as const) {
      gate = patch;
      assert.deepEqual(await c.engine.approveMerge(row.id), { ok: false, reason });
      assert.equal(c.store.getTicket(row.id)?.state, 'ready_to_merge');
      assert.equal(merge.mock.callCount(), 0);
    }
    gate = {};
    assert.deepEqual(await c.engine.approveMerge(row.id), { ok: true });
    assert.equal(merge.mock.callCount(), 1);
    assert.equal(c.store.getTicket(row.id)?.state, 'merged');
  } finally { c.stale = true; c.store.db.close(); }
});

test('same_head card nudges the worker to commit once and never nudges for stop', (t) => {
  const { root, base, store } = fixture(t);
  const nudge = 'same_head_nudge: 上轮未产生新提交，请实际修改代码并执行 git add / git commit 生成新 HEAD 后交回。';
  const cases = [['继续', []], ['继续', [nudge]], ['继续', null], ['stop', []], ['停止', []]] as const;
  for (const [i, [decision, pending]] of cases.entries()) {
    const row = ticket(root, base, base, { id: `T-same-head-${i}`, state: 'waiting_human',
      pending_input_json: JSON.stringify(pending) });
    const id = askCard(store, row, 'same_head');
    assert.deepEqual(decideCardAction(store, id, decision), { ok: true });
    const expected = [`card:${id}=${decision}`];
    if (pending?.length) expected.unshift(nudge);
    else if (decision === '继续') expected.push(nudge);
    assert.deepEqual(JSON.parse(store.getTicket(row.id)!.pending_input_json), expected);
  }
});
