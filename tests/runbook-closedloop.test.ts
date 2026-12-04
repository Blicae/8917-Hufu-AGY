import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyRunbookRules } from '../src/autopilot.ts';
import { decideCardAction } from '../src/mcp-cards.ts';
import { boardSummary, openCtx, snapshot } from '../src/mcp-snapshot.ts';
import { submitWarnings } from '../src/mcp-submit.ts';
import { buildReviewPrompt } from '../src/review-prompt.ts';
import { extractRunbookCandidates } from '../src/runbook.ts';
import { autopilotTrace, runbookStats } from '../src/snapshot-views.ts';
import { HufuStore } from '../src/store.ts';
import { HufuEngine } from '../src/engine.ts';
import type { Ctx } from '../src/mcp-snapshot.ts';
import type { DispatchRequest, RunnerAdapter, RunbookRule, TicketRecord, WorkflowConfig } from '../src/types.ts';
import { autopilotBriefHTML, autopilotChrome, type PanelSnap } from '../src/ui/panel-actions.ts';
import type { Snap } from '../src/ui/views.ts';
import { policyHTML } from '../src/ui/views-tabs.ts';

const BASE = 'a'.repeat(40), HEAD = 'b'.repeat(40);
const WORKFLOW: WorkflowConfig = { review_mode: 'single', review_executors: ['codex'], auto_detect_skills: false, enabled_skills: [], extra_instructions: [] };
const git = (cwd: string, args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true }).trim();
function initRepo(root: string): string {
  fs.mkdirSync(root, { recursive: true });
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'closedloop@example.com']); git(root, ['config', 'user.name', 'closedloop']);
  fs.writeFileSync(path.join(root, 'README.md'), 'base\n'); git(root, ['add', 'README.md']); git(root, ['commit', '-m', 'base']);
  return git(root, ['rev-parse', 'HEAD']);
}
function ticket(id: string, worktree: string, patch: Partial<TicketRecord> = {}): TicketRecord {
  return { id, title: `工单 ${id}`, state: 'waiting_human', revision: 1, host: 'local', worktree,
    branch: `feat/${id}`, target_branch: 'main', base_sha: BASE, head_sha: HEAD, reviewed_sha: null,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
    pending_input_json: '[]', allowed_files: ['src/core.ts'], tags_json: '[]', updated_at: '2026-01-01T00:00:00.000Z', ...patch };
}
function adapter(head = HEAD): RunnerAdapter & { requests: DispatchRequest[] } {
  const requests: DispatchRequest[] = [];
  return { requests,
    async start(req) { requests.push(req); return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; },
    async status(dispatch_id) { return { schema_version: 1, dispatch_id, remote: 'alive' }; },
    async cancel() { return { remote: 'dead' }; },
    async probeTracker() { return { schema_version: 1, project: 'p', iid: 1, url: '', state: 'opened', source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null }; },
    async inspectWorktree() { return { clean: true, head_sha: head, stash_count: 0, extra_ignored: [], status_text: '' }; },
    async removeWorktreeSafe() { return { removed: true }; },
    async checkMergeBase() { return { merge_base: BASE, is_ancestor: true }; },
  };
}
function fixture() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-closedloop-'))), repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true }); fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'tests', 'core.test.ts'), "import '../src/core.ts';\n"); fs.writeFileSync(path.join(repo, 'src', 'core.ts'), 'export {};\n');
  const store = new HufuStore(path.join(dir, 'hufu.sqlite')), ad = adapter();
  const engine = new HufuEngine(store, ad, { project: 'p', executors: { codex: { command: 'codex' } }, families: { codex: 'openai' }, workflow: WORKFLOW });
  const c = { store, engine, adapter: ad, cfg: { runner: {} } } as unknown as Ctx;
  return { dir, repo, store, engine, ad, c };
}
function scope(store: HufuStore, id: string) {
  const t = store.getTicket(id)!;
  return { byId: new Map([[id, t]]), dead: new Map([[id, 'waiting_human']]) };
}
function scopeCard(store: HufuStore, id: string, outside: string[], body = 'scope_violation: 请扩白测试') {
  store.audit(id, 'scope_violation', String(outside.length), null, { outside, allowed_files: ['src/core.ts'], base_sha: BASE, head_sha: HEAD, revision: 1, hop: 3 });
  store.putCard({ id: `card:${id}:gate_cap:1`, ticket_id: id, expected_revision: 1, kind: 'ask', title: '门禁越界', body: `${body}\n${outside.join('\n')}`, options_json: JSON.stringify(['retry_impl', 'stop']), decision: null, decided_at: null });
}
const EXPAND: RunbookRule = { id: 'expand-tests', trigger: 'test_scope_expand', action: 'expand_test_scope', max_auto: 2, note: '只补直接受影响的测试' };

test('expand_test_scope appends only real test paths with an atomic annotated retry', async () => {
  const { dir, store, c } = fixture();
  try {
    store.putTicket(ticket('T-expand', path.join(dir, 'repo'))); scopeCard(store, 'T-expand', ['tests/core.test.ts']);
    assert.equal(await applyRunbookRules(c, scope(store, 'T-expand'), [EXPAND]), true);
    const cur = store.getTicket('T-expand')!;
    assert.equal(cur.state, 'queued'); assert.deepEqual(cur.allowed_files, ['src/core.ts', 'tests/core.test.ts']);
    assert.match(cur.pending_input_json, /advisor_note: 只补直接受影响的测试/);
    assert.ok(store.why(cur.id).some((e) => e.event_type === 'runbook_auto' && e.summary === 'expand-tests:expand_test_scope'));
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('expand_test_scope leaves a ticket without an allowlist unrestricted', async () => {
  const { dir, repo, store, c } = fixture();
  try {
    const id = 'T-no-allowlist';
    store.putTicket(ticket(id, repo, { allowed_files: undefined }));
    scopeCard(store, id, ['tests/core.test.ts']);
    assert.equal(await applyRunbookRules(c, scope(store, id), [EXPAND]), false);
    assert.equal(store.getTicket(id)!.allowed_files, undefined);
    assert.equal(store.getTicket(id)!.state, 'waiting_human');
    assert.equal(store.listOpenCards().some((card) => card.ticket_id === id), true);
    assert.equal(store.why(id).some((event) => event.event_type === 'runbook_auto'), false);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('gate_cap expands the new head’s test scope after an older production review failure', async () => {
  const { dir, repo, store, c } = fixture();
  try {
    store.putTicket(ticket('T-new-head', repo, { hops: 3 }));
    store.audit('T-new-head', 'review_verdict', 'codex:fail', null, { head: 'c'.repeat(40), full_summary: '请补改白名单外的 src/extra.ts', has_blocker: true, max_severity: 'P1' });
    scopeCard(store, 'T-new-head', ['tests/core.test.ts']);
    assert.equal(await applyRunbookRules(c, scope(store, 'T-new-head'), [EXPAND]), true);
    const cur = store.getTicket('T-new-head')!;
    assert.equal(cur.state, 'queued');
    assert.deepEqual(cur.allowed_files, ['src/core.ts', 'tests/core.test.ts']);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('same_head reads the failed review to expand only its requested test file', async () => {
  const { dir, repo, store, c } = fixture();
  try {
    store.putTicket(ticket('T-same-head', repo));
    store.audit('T-same-head', 'review_verdict', 'codex:fail', null, { head: 'c'.repeat(40), full_summary: '上一轮曾提到 src/old.ts', has_blocker: true, max_severity: 'P1' });
    store.audit('T-same-head', 'review_verdict', 'codex:fail', null, { head: HEAD, full_summary: '请把直接受影响的 tests/core.test.ts 纳入修复范围', has_blocker: true, max_severity: 'P1' });
    store.putCard({ id: 'card:T-same-head:same_head:1', ticket_id: 'T-same-head', expected_revision: 1, kind: 'ask', title: '同提交禁止复审', body: '请修复并产生新提交', options_json: null, decision: null, decided_at: null });
    assert.equal(await applyRunbookRules(c, scope(store, 'T-same-head'), [EXPAND]), true);
    assert.deepEqual(store.getTicket('T-same-head')!.allowed_files, ['src/core.ts', 'tests/core.test.ts']);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('same_head keeps a human decision when any current failed review touches production files', async () => {
  const { dir, repo, store, c } = fixture();
  try {
    store.putTicket(ticket('T-mixed', repo));
    store.audit('T-mixed', 'review_verdict', 'codex:fail', null, { head: HEAD, full_summary: '请补改白名单外的 src/extra.ts', has_blocker: true, max_severity: 'P1' });
    store.audit('T-mixed', 'review_verdict', 'claude:fail', null, { head: HEAD, full_summary: '请补 tests/core.test.ts', has_blocker: true, max_severity: 'P1' });
    store.putCard({ id: 'card:T-mixed:same_head:1', ticket_id: 'T-mixed', expected_revision: 1, kind: 'ask', title: '同提交禁止复审', body: '请修复并产生新提交', options_json: null, decision: null, decided_at: null });
    assert.equal(await applyRunbookRules(c, scope(store, 'T-mixed'), [EXPAND]), false);
    assert.equal(store.getTicket('T-mixed')!.state, 'waiting_human');
    assert.deepEqual(store.getTicket('T-mixed')!.allowed_files, ['src/core.ts']);
    assert.equal(store.why('T-mixed').some((e) => e.event_type === 'runbook_auto'), false);
    assert.equal((store.db.prepare(`SELECT decision FROM cards WHERE id=?`).get('card:T-mixed:same_head:1') as { decision: string | null }).decision, null);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('expand_test_scope rolls back when retry_impl is rejected', async () => {
  const { dir, store, c } = fixture();
  try {
    store.putTicket(ticket('T-hops', path.join(dir, 'repo'), { hops: 8 }));
    scopeCard(store, 'T-hops', ['tests/core.test.ts']);
    assert.equal(await applyRunbookRules(c, scope(store, 'T-hops'), [EXPAND]), false);
    const cur = store.getTicket('T-hops')!;
    assert.equal(cur.state, 'waiting_human');
    assert.deepEqual(cur.allowed_files, ['src/core.ts']);
    assert.equal(store.why('T-hops').some((e) => e.event_type === 'runbook_auto'), false);
    assert.equal((store.db.prepare(`SELECT decision FROM cards WHERE id=?`).get('card:T-hops:gate_cap:1') as { decision: string | null }).decision, null);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('expand_test_scope fails closed for production paths, traversal, missing parents, redlines and write conflicts', async (t) => {
  const cases: Array<{ name: string; paths: string[]; body?: string; conflict?: boolean }> = [
    { name: 'production', paths: ['src/core.ts'] },
    { name: 'traversal', paths: ['tests/../src/core.ts'] },
    { name: 'missing parent', paths: ['tests/missing/new.test.ts'] },
    { name: 'credential redline', paths: ['tests/core.test.ts'], body: 'scope_violation: access token 凭据' },
    { name: 'security redline', paths: ['tests/core.test.ts'], body: 'scope_violation: security auth bypass' },
    { name: 'destructive redline', paths: ['tests/core.test.ts'], body: 'scope_violation: rm -rf 数据丢失' },
    { name: 'physical write conflict', paths: ['tests/core.test.ts'], conflict: true },
  ];
  for (const item of cases) await t.test(item.name, async () => {
    const { dir, store, c } = fixture();
    try {
      store.putTicket(ticket('T-blocked', path.join(dir, 'repo'))); scopeCard(store, 'T-blocked', item.paths, item.body);
      if (item.conflict) store.putTicket(ticket('T-other', path.join(dir, 'repo'), { state: 'queued', allowed_files: ['tests'] }));
      assert.equal(await applyRunbookRules(c, scope(store, 'T-blocked'), [EXPAND]), false);
      assert.equal(store.getTicket('T-blocked')!.state, 'waiting_human');
      assert.deepEqual(store.getTicket('T-blocked')!.allowed_files, ['src/core.ts']);
      assert.equal(store.why('T-blocked').some((e) => e.event_type === 'runbook_auto'), false);
    } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

test('human same_head and gate_cap test-only retries become expand candidates', () => {
  const records = [
    { event_type: 'decide_card', summary: 'retry_impl', payload_json: JSON.stringify({ id: 'card:T-1:same_head:1', body: '补 tests/core.test.ts', evidence_text: '请扩白 tests/core.test.ts', paths: ['tests/core.test.ts'] }) },
    { event_type: 'decide_card', summary: 'retry_impl', payload_json: JSON.stringify({ id: 'card:T-2:gate_cap:1', body: 'scope_violation', evidence_text: 'scope_violation: tests/other.test.ts', paths: ['tests/other.test.ts'] }) },
    { event_type: 'decide_card', summary: 'retry_impl', payload_json: JSON.stringify({ id: 'card:T-3:gate_cap:1', body: 'scope_violation', evidence_text: 'scope_violation: src/core.ts', paths: ['src/core.ts'] }) },
    { event_type: 'decide_card', summary: 'retry_impl', payload_json: JSON.stringify({ id: 'card:T-4:same_head:1', body: '双审', evidence_text: 'src/extra.ts tests/core.test.ts', paths: ['src/extra.ts', 'tests/core.test.ts'], production_overreach: true }) },
  ];
  const candidates = extractRunbookCandidates(records).filter((rule) => rule.action === 'expand_test_scope');
  assert.equal(candidates.length, 2);
  assert.equal(extractRunbookCandidates(records).some((rule) => rule.id.includes('T-4')), false);
  assert.ok(candidates.every((r) => r.trigger === 'test_scope_expand' && r.action === 'expand_test_scope'));
});

test('autopilot keeps unadopted candidates across a new wave and drops adopted ones', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-closedloop-carry-'))), repo = path.join(dir, 'repo');
  const oldUser = process.env.HUFU_USER_CONFIG, oldRules = process.env.HUFU_RUNBOOK_PATH;
  const kept = { id: 'candidate:wave1-tests', trigger: 'test_scope_expand', action: 'expand_test_scope', max_auto: 1, path_prefixes: ['tests/legacy.test.ts'] };
  const adopted = { id: 'candidate:wave1-adopted', trigger: 'review_error', action: 'retry_review', max_auto: 1 };
  try {
    initRepo(repo);
    const rules = path.join(dir, 'runbook.json');
    fs.writeFileSync(rules, JSON.stringify([{ id: 'retry-transient', trigger: 'review_error', action: 'retry_review', max_auto: 1 }]));
    process.env.HUFU_USER_CONFIG = path.join(dir, 'missing-user.json'); process.env.HUFU_RUNBOOK_PATH = rules;
    const setup = openCtx(repo, '');
    setup.store.putTicket(ticket('T-carry', repo, { state: 'merged', head_sha: HEAD, reviewed_sha: HEAD }));
    setup.store.setMetaJson('autopilot_state', { owner: 'ap:done', pid: 0, status: 'partial_parked', started_at: '2026-01-01T00:00:00.000Z', heartbeat_at: '2026-01-01T00:00:00.000Z', expires_at: 0, deadline_at: '2026-01-01T00:00:00.000Z', ticket_ids: ['T-carry'], merged_count: 1, parked_count: 0, chain_waiting: 0, runbook_candidates: [kept, adopted], runbook_auto_hits: 3 });
    setup.stale = true; setup.store.db.close();
    execFileSync(process.execPath, [path.join(process.cwd(), 'src', 'mcp-server.ts'), 'autopilot', '--cwd', repo, '--tickets', 'T-carry', '--json', '--interval', '250', '--max-minutes', '1'], { encoding: 'utf8', env: { ...process.env }, shell: false, windowsHide: true, timeout: 20_000 });
    const store = new HufuStore(path.join(repo, '.git', 'hufu', 'hufu.sqlite'));
    try {
      const state = store.getMetaJson<{ runbook_candidates: RunbookRule[] }>('autopilot_state')!;
      assert.equal(state.runbook_candidates.some((rule) => rule.id === kept.id), true);
      assert.equal(state.runbook_candidates.some((rule) => rule.id === adopted.id), false);
      assert.equal(state.runbook_candidates.some((rule) => rule.trigger === 'review_error' && rule.action === 'retry_review'), false);
    } finally { store.db.close(); }
  } finally {
    if (oldUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = oldUser;
    if (oldRules === undefined) delete process.env.HUFU_RUNBOOK_PATH; else process.env.HUFU_RUNBOOK_PATH = oldRules;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('autopilot JSON and durable state expose runbook candidates and automatic hit count', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-closedloop-ap-'))), repo = path.join(dir, 'repo');
  const oldUser = process.env.HUFU_USER_CONFIG, oldRules = process.env.HUFU_RUNBOOK_PATH;
  try {
    initRepo(repo);
    const rules = path.join(dir, 'runbook.json'), user = path.join(dir, 'missing-user.json');
    fs.writeFileSync(rules, JSON.stringify([{ id: 'retry-transient', trigger: 'review_error', action: 'retry_review', max_auto: 1 }]));
    process.env.HUFU_USER_CONFIG = user; process.env.HUFU_RUNBOOK_PATH = rules;
    const setup = openCtx(repo, '');
    setup.store.putTicket(ticket('T-auto', repo, { state: 'merged', head_sha: HEAD, reviewed_sha: HEAD }));
    setup.store.putCard({ id: 'card:T-auto:review_stuck:1', ticket_id: 'T-auto', expected_revision: 1, kind: 'error', title: '审查异常', body: 'temporary reviewer crash', options_json: null, decision: 'retry_review', decided_at: new Date(Date.now() + 60_000).toISOString() });
    setup.store.putTicket(ticket('T-manual', repo, { hops: 3 }));
    setup.store.audit('T-manual', 'review_verdict', 'codex:fail', null, { head: 'c'.repeat(40), full_summary: '请补改白名单外的 src/extra.ts', has_blocker: true, max_severity: 'P1' });
    scopeCard(setup.store, 'T-manual', ['tests/core.test.ts']);
    assert.equal(decideCardAction(setup.store, 'card:T-manual:gate_cap:1', 'retry_impl').ok, true);
    setup.store.db.prepare('UPDATE cards SET decided_at=? WHERE id=?').run(new Date(Date.now() + 60_000).toISOString(), 'card:T-manual:gate_cap:1');
    const manual = setup.store.getTicket('T-manual')!;
    setup.store.audit(manual.id, 'scope_violation', '1', null, { outside: ['src/later.ts'], revision: manual.revision, head_sha: 'd'.repeat(40), hop: 4 });
    setup.store.saveTicket({ ...manual, state: 'merged', reviewed_sha: HEAD });
    setup.stale = true; setup.store.db.close();
    const stdout = execFileSync(process.execPath, [path.join(process.cwd(), 'src', 'mcp-server.ts'), 'autopilot', '--cwd', repo, '--tickets', 'T-auto,T-manual', '--json', '--interval', '250', '--max-minutes', '1'], { encoding: 'utf8', env: { ...process.env }, shell: false, windowsHide: true, timeout: 20_000 });
    const payload = JSON.parse(stdout.trim()) as { runbook_candidates: RunbookRule[]; runbook_auto_hits: number };
    const candidate = payload.runbook_candidates.find((rule) => rule.id === 'candidate:card:T-manual:gate_cap:1');
    assert.equal(candidate?.trigger, 'test_scope_expand');
    assert.equal(candidate.action, 'expand_test_scope');
    assert.deepEqual(candidate.path_prefixes, ['tests/core.test.ts']);
    assert.equal(payload.runbook_candidates.length, 2); assert.equal(payload.runbook_auto_hits, 0);
    const store = new HufuStore(path.join(repo, '.git', 'hufu', 'hufu.sqlite'));
    try {
      const state = store.getMetaJson<{ runbook_candidates: unknown[]; runbook_auto_hits: number }>('autopilot_state')!;
      assert.deepEqual(state.runbook_candidates, payload.runbook_candidates); assert.equal(state.runbook_auto_hits, 0);
    } finally { store.db.close(); }
  } finally {
    if (oldUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = oldUser;
    if (oldRules === undefined) delete process.env.HUFU_RUNBOOK_PATH; else process.env.HUFU_RUNBOOK_PATH = oldRules;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('submitWarnings points at an omitted test that imports a module being deleted', () => {
  const { dir, repo, store } = fixture();
  try {
    const record = ticket('T-warning', repo, { state: 'queued', allowed_files: ['src/core.ts'] });
    const prepared = [{ record, deps: [], autoWorktree: false, prompt: '请删除 src/core.ts 并清理引用' }];
    const warnings = submitWarnings({ cwd: repo } as Ctx, prepared);
    assert.ok(warnings?.some((line) => line.includes('T-warning: tests/core.test.ts 引用了 src/core.ts 但未在 allowed_files 中')));
    record.allowed_files = ['src/core.ts', 'tests/core.test.ts'];
    assert.equal(submitWarnings({ cwd: repo } as Ctx, prepared)?.some((line) => line.includes('tests/core.test.ts 引用了')) ?? false, false);
    record.allowed_files = ['src/core.ts']; prepared[0]!.prompt = '请调整 src/core.ts 的接口';
    assert.equal(submitWarnings({ cwd: repo } as Ctx, prepared)?.some((line) => line.includes('tests/core.test.ts 引用了')) ?? false, false);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('review dispatch injects allowed scope and downstream dependents with the selected diff mode', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-closedloop-review-'))), repo = path.join(dir, 'repo');
  const base = initRepo(repo), store = new HufuStore(path.join(dir, 'review.sqlite'));
  try {
    fs.mkdirSync(path.join(repo, 'src')); fs.writeFileSync(path.join(repo, 'src', 'core.ts'), 'export {};\n');
    git(repo, ['add', 'src/core.ts']); git(repo, ['commit', '-m', 'implementation']);
    const head = git(repo, ['rev-parse', 'HEAD']), ad = adapter(head);
    const engine = new HufuEngine(store, ad, { project: 'p', executors: { codex: { command: 'codex' } }, families: { codex: 'openai', 'writer': 'minimax' }, codingExecutors: ['writer'], reviewExecutors: ['codex'], workflow: WORKFLOW });
    store.putTicket(ticket('T-upstream', repo, { state: 'queued', base_sha: base, head_sha: null, author_family: 'writer', allowed_files: ['src/core.ts'] }));
    store.putTicket(ticket('T-downstream', repo, { state: 'queued', title: '前端接线', base_sha: base, head_sha: null, depends_on_json: JSON.stringify(['T-upstream']) }));
    const begun = await engine.beginReviews('T-upstream');
    assert.equal(begun.ok, true, JSON.stringify(begun));
    const request = ad.requests.find((r) => r.role === 'review')!, prompt = fs.readFileSync(request.prompt_path, 'utf8');
    assert.match(prompt, /allowed_files[\s\S]*src\/core\.ts/); assert.match(prompt, /严禁要求编码员修改 `allowed_files` 白名单之外的文件/);
    assert.match(prompt, /下游分工[\s\S]*T-downstream[\s\S]*前端接线/); assert.match(prompt, /git diff/); assert.match(prompt, /不要寻找不存在的 Inline Diff/);
    const d = store.dispatch(request.dispatch_id)!, t = store.getTicket('T-upstream')!;
    const inline = buildReviewPrompt({ maxReview: 2, workflow: WORKFLOW, store }, t, d, '原始需求', '', base, base, null, { reviewDiffMode: 'inline' });
    assert.match(inline, /直接基于提示词附带的 `Inline Diff` 审查/);
    assert.match(fs.readFileSync(path.join(process.cwd(), 'src', 'routing.ts'), 'utf8'), /严禁自起外部审查 CLI、探测其他 CLI 的 --help、拉起子 Agent 或遗留后台进程/);
  } finally { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('snapshot, compact board and policy tab expose runbook growth without writes', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-closedloop-view-'))), repo = path.join(dir, 'repo');
  const oldUser = process.env.HUFU_USER_CONFIG, oldRules = process.env.HUFU_RUNBOOK_PATH;
  try {
    initRepo(repo); process.env.HUFU_USER_CONFIG = path.join(dir, 'missing-user.json');
    const rules = path.join(dir, 'runbook.json'), secret = `sk-${'a'.repeat(24)}`, secretPath = `src/${secret}.ts`, startedAt = '2026-06-01T00:00:00.000Z';
    process.env.HUFU_RUNBOOK_PATH = rules;
    fs.writeFileSync(rules, JSON.stringify([EXPAND, { id: 'retry', trigger: 'review_error', action: 'retry_review', path_prefixes: ['src/core.ts', secretPath], tags: ['backend', secretPath] }]));
    const c = openCtx(repo, '');
    try {
      c.store.putTicket(ticket('T-board', repo, { state: 'waiting_human', head_sha: null }));
      c.store.putTicket(ticket('T-other', repo, { state: 'queued', head_sha: null }));
      c.store.db.prepare(`INSERT INTO audit_log(ticket_id,dispatch_id,event_type,summary,payload_json,created_at) VALUES(?,?,?,?,?,?)`).run('T-board', null, 'merged', `上一轮合入 ${secret}`, '{}', '2026-01-01T00:00:00.000Z');
      c.store.db.prepare(`INSERT INTO audit_log(ticket_id,dispatch_id,event_type,summary,payload_json,created_at) VALUES(?,?,?,?,?,?)`).run('T-board', null, 'merged', '开跑瞬间合入', '{}', startedAt);
      c.store.audit('T-board', 'runbook_auto', `retry:retry_review ${secret}`, null, { rule_id: 'retry', trigger: 'review_error', action: 'retry_review' });
      c.store.audit('T-board', 'merged', `合入 ${secret}`, null, {});
      c.store.audit('T-board', 'append', '噪声事件', null, {});
      c.store.audit('T-other', 'merged', '别的票', null, {});
      c.store.setMetaJson('autopilot_state', { owner: 'ap:done', pid: process.pid, status: 'partial_parked', started_at: startedAt, heartbeat_at: c.store.now(), expires_at: 0, deadline_at: c.store.now(), ticket_ids: ['T-board'], merged_count: 0, parked_count: 1, chain_waiting: 2, summary: `战报 ${secret}`, runbook_auto_hits: 1, runbook_candidates: [EXPAND] });
      const stats = runbookStats(c);
      assert.equal(stats.rules_count, 2); assert.equal(stats.auto_hits, 1); assert.equal(stats.pending_candidates, 1);
      const retry = stats.rules.find((rule) => rule.id === 'retry');
      assert.equal(stats.rules.length, 2); assert.equal(retry?.enabled, true);
      assert.equal(retry?.path_prefixes?.[0], 'src/core.ts'); assert.match(retry?.path_prefixes?.[1] ?? '', /\[REDACTED_SECRET\]/);
      assert.equal(retry?.tags?.[0], 'backend'); assert.equal([...(retry?.path_prefixes ?? []), ...(retry?.tags ?? [])].join(' ').includes(secret), false);
      assert.equal(stats.recent_hits[0]?.ticket_id, 'T-board'); assert.equal(stats.recent_hits[0]?.action, 'retry_review');
      assert.match(stats.recent_hits[0]?.summary ?? '', /\[REDACTED_SECRET\]/); assert.equal((stats.recent_hits[0]?.summary ?? '').includes(secret), false);
      assert.equal(stats.candidates[0]?.id, 'expand-tests'); assert.equal(stats.candidates[0]?.trigger, 'test_scope_expand');
      const trace = autopilotTrace(c);
      assert.deepEqual(trace.map((item) => item.event_type), ['merged', 'runbook_auto', 'merged']);
      assert.equal(trace[0]?.label, '自动合入'); assert.equal(trace[1]?.label, '值守免打断'); assert.equal(trace[2]?.summary, '开跑瞬间合入');
      assert.equal(trace.some((item) => item.summary.includes(secret) || item.summary.includes('上一轮') || item.ticket_id === 'T-other' || item.summary.includes('噪声')), false);
      const s = snapshot(c, []);
      assert.equal(s.runbook_stats.rules_count, 2); assert.equal(s.runbook_stats.auto_hits, 1); assert.equal(s.runbook_stats.pending_candidates, 1);
      assert.equal(s.runbook_stats.rules.length, 2); assert.equal(s.runbook_stats.recent_hits[0]?.ticket_id, 'T-board');
      assert.deepEqual(s.runbook_stats.autopilot_trace, trace); assert.equal(s.terms.runbook, '值守手册');
      assert.match(s.autopilot?.summary ?? '', /\[REDACTED_SECRET\]/);
      const traced = { autopilot: s.autopilot, runbook_stats: s.runbook_stats, terms: s.terms } as PanelSnap;
      const pop = autopilotChrome(traced, true, true);
      assert.match(pop.pop, /部分泊车/); assert.match(pop.pop, /自动合入/); assert.match(pop.pop, /值守免打断/);
      assert.doesNotMatch(pop.pop, new RegExp(secret)); assert.doesNotMatch(pop.pop, /<input\b|<textarea\b|<select\b|<form\b|sendMessage/);
      const brief = autopilotBriefHTML(traced);
      assert.match(brief, /\[REDACTED_SECRET\]/); assert.match(brief, /自动合入/); assert.doesNotMatch(brief, new RegExp(secret));
      const compact = boardSummary(c, { compact: true }, []).content[0]!.text, full = boardSummary(c, { compact: false }, []).content[0]!.text;
      assert.match(compact, /待沉淀候选 1 条/); assert.doesNotMatch(compact, /T-board ·/);
      assert.match(full, /待拍板[\s\S]*T-board/); assert.notEqual(full, compact);
      const policySnap = { runbook_stats: s.runbook_stats, terms: s.terms, counsel_active: s.counsel_active } as Snap;
      const html = policyHTML(policySnap, false, (key) => key);
      assert.equal(s.counsel_active, true);
      assert.match(html, /虎符参谋.*默认开启（用户层可设 display\.counsel_active: false 关闭）/);
      const prevDisplay = c.cfg.display;
      c.cfg.display = undefined;
      const missingSnap = snapshot(c, []);
      assert.equal(missingSnap.counsel_active, true, 'display 缺省时快照应回落为默认开启 true');
      assert.match(policyHTML({ ...policySnap, counsel_active: missingSnap.counsel_active }, false, (key) => key), /默认开启/);
      c.cfg.display = { counsel_active: false };
      const offSnap = snapshot(c, []);
      assert.equal(offSnap.counsel_active, false);
      assert.match(policyHTML({ ...policySnap, counsel_active: offSnap.counsel_active }, false, (key) => key), /已关闭（用户层 display\.counsel_active: false）/);
      c.cfg.display = prevDisplay;
      assert.match(html, /值守手册规则数 2/); assert.match(html, /累计为你自动免打断 1 次/); assert.match(html, /待沉淀候选 1 条/);
      assert.match(html, /data-act="rb-tab"/); assert.doesNotMatch(html, /<input\b|<textarea\b|<select\b|<form\b|sendMessage/);
      const rulesHtml = policyHTML(policySnap, false, (key) => key, false, 'rules');
      assert.match(rulesHtml, /凭据\/安全\/破坏性红线永留人工/); assert.match(rulesHtml, /retry/); assert.match(rulesHtml, /已启用/); assert.match(rulesHtml, /review_error/);
      assert.match(rulesHtml, /路径 src\/core\.ts/); assert.match(rulesHtml, /标签 backend/); assert.match(rulesHtml, /\[REDACTED_SECRET\]/); assert.doesNotMatch(rulesHtml, new RegExp(secret));
      const hitsHtml = policyHTML(policySnap, false, (key) => key, false, 'hits');
      assert.match(hitsHtml, /T-board/); assert.match(hitsHtml, /retry_review/); assert.doesNotMatch(hitsHtml, new RegExp(secret));
      const candHtml = policyHTML(policySnap, false, (key) => key, false, 'cands');
      assert.match(candHtml, /expand-tests/); assert.match(candHtml, /在主对话确认后由虎符参谋写入 ~\/\.hufu\/runbook\.json，看板保持纯只读/);
      for (const file of ['src/snapshot-views.ts', 'src/types.ts', 'src/mcp-snapshot.ts', 'src/ui/panel.ts', 'src/ui/panel-actions.ts', 'src/ui/panel.css', 'src/ui/views.ts', 'src/ui/views-tabs.ts']) {
        const lines = fs.readFileSync(path.join(process.cwd(), file), 'utf8').split(/\r?\n/).length;
        assert.ok(lines <= 650, `${file} lines ${lines}`);
      }
    } finally { c.stale = true; c.store.db.close(); }
  } finally {
    if (oldUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = oldUser;
    if (oldRules === undefined) delete process.env.HUFU_RUNBOOK_PATH; else process.env.HUFU_RUNBOOK_PATH = oldRules;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
