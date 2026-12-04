import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { HufuEngine, executorFreezeKey, extractReviewSeverity } from '../src/engine.ts';
import { redactCommandArgv, redactTicketForView } from '../src/env.ts';
import { decideCardAction } from '../src/mcp-cards.ts';
import { HufuStore } from '../src/store.ts';
import { verifyCmdTimeoutMs, type VerifyPatchCall, type VerifyPatchDetail } from '../src/verify-gate.ts';
import { fileMatchesAllowed, normalizeRepoPath, normalizeTicketSpec, type DispatchRecord, type RunnerAdapter, type TicketRecord, type WorkflowConfig } from '../src/types.ts';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const HEAD2 = 'c'.repeat(40);
const TOKEN = 'ghp_abcdefghij1234567890';
const FAMILIES: Record<string, string> = { 'coder-a': 'minimax', codex: 'openai', claude: 'claude', gemini: 'gemini' };
const SINGLE: WorkflowConfig = { review_mode: 'single', review_executors: ['codex'], auto_detect_skills: false, enabled_skills: [], extra_instructions: [] };

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-guard-')));
}
function ticket(p: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: 't1', title: 'scope ticket', state: 'queued', revision: 1, host: 'local', worktree: '/wt/missing-hufu',
    branch: 'feat/scope', target_branch: 'main', base_sha: BASE, head_sha: null, reviewed_sha: null,
    author_family: 'coder-a', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: '2026-01-01T00:00:00.000Z', ...p,
  };
}
function adapter(head: () => string): RunnerAdapter & { starts: number } {
  const ad: RunnerAdapter & { starts: number } = {
    starts: 0,
    async start(req) {
      ad.starts += 1;
      return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' };
    },
    async status(id) { return { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
    async cancel() { return { remote: 'dead' }; },
    async probeTracker() { return { schema_version: 1, project: 'p', iid: 1, url: 'u', state: 'opened', source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null }; },
    async inspectWorktree() { return { clean: true, head_sha: head(), stash_count: 0, extra_ignored: [], status_text: '' }; },
    async removeWorktreeSafe() { return { removed: true }; },
    async mergeMr() { return { merged: false }; },
    async checkMergeBase() { return { merge_base: BASE, is_ancestor: true }; },
  };
  return ad;
}
function boot(dir: string, head: () => string = () => HEAD) {
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  const ad = adapter(head);
  const engine = new HufuEngine(store, ad, { project: 'p', families: FAMILIES, workflow: SINGLE });
  return { dir, store, engine, ad };
}
function close(store: HufuStore, dir: string): void {
  store.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'safe.directory=*', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', shell: false, windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Hufu Test', GIT_AUTHOR_EMAIL: 'hufu-test@example.com',
      GIT_COMMITTER_NAME: 'Hufu Test', GIT_COMMITTER_EMAIL: 'hufu-test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}
function initRepo(wt: string): void {
  fs.mkdirSync(wt, { recursive: true });
  git(wt, ['init', '-b', 'main']);
  git(wt, ['config', 'core.quotepath', 'true']);
  git(wt, ['config', 'diff.renames', 'true']);
}
function commitAll(wt: string, msg: string): string {
  git(wt, ['add', '-A']);
  git(wt, ['commit', '-m', msg]);
  return git(wt, ['rev-parse', 'HEAD']);
}
function makeRepo(root: string): { wt: string; base: string; head: string } {
  const wt = path.join(root, 'wt');
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wt, 'docs', 'foo'), { recursive: true });
  git(wt, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(wt, 'README.md'), 'base\n');
  git(wt, ['add', '-A']);
  git(wt, ['commit', '-m', 'base']);
  const base = git(wt, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(wt, 'src', 'ok.ts'), 'export const ok = 1;\n');
  fs.writeFileSync(path.join(wt, 'src', 'other.ts'), 'export const other = 1;\n');
  fs.writeFileSync(path.join(wt, 'docs', 'foo', 'a.md'), 'in\n');
  fs.writeFileSync(path.join(wt, 'docs', 'foobar.md'), 'out\n');
  git(wt, ['add', '-A']);
  git(wt, ['commit', '-m', 'head']);
  const head = git(wt, ['rev-parse', 'HEAD']);
  assert.match(base, /^[0-9a-f]{40}$/);
  assert.match(head, /^[0-9a-f]{40}$/);
  return { wt, base, head };
}
function implDispatch(store: HufuStore, id: string): string {
  const dispatch_id = `${id}-impl`;
  const d: DispatchRecord = {
    dispatch_id, ticket_id: id, revision: 1, role: 'impl', executor: 'coder-a', family: 'minimax',
    host: 'local', state: 'inflight', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null,
    receipt_path: path.join(store.dbDir, `${dispatch_id}.json`), created_at: store.now(), finished_at: null,
  };
  store.insertDispatch(d);
  return dispatch_id;
}
function reviewDispatch(store: HufuStore, id: string, head: string, dispatchId: string): void {
  store.insertDispatch({
    dispatch_id: dispatchId, ticket_id: id, revision: 1, role: 'review', executor: 'codex', family: 'openai',
    host: 'local', state: 'inflight', remote_handle: head, exit_code: null, error_code: null, retry_after_at: null,
    receipt_path: path.join(store.dbDir, `${dispatchId}.json`), created_at: store.now(), finished_at: null,
  });
}
function reviewCount(store: HufuStore, id: string): number {
  return Number((store.db.prepare(`SELECT COUNT(*) AS c FROM dispatches WHERE ticket_id=? AND role='review'`).get(id) as { c: number }).c);
}

test('path prefix, argv-only commands, and severity tags normalize without changing VERDICT', () => {
  assert.equal(normalizeRepoPath('src\\ok.ts'), 'src/ok.ts');
  assert.equal(normalizeRepoPath('src/'), 'src');
  assert.equal(normalizeRepoPath('../etc/passwd'), null);
  assert.equal(normalizeRepoPath('/etc/passwd'), null);
  assert.equal(normalizeRepoPath('C:/Windows/x'), null);
  assert.equal(fileMatchesAllowed('src/engine.ts', ['src']), true);
  assert.equal(fileMatchesAllowed('src2/engine.ts', ['src']), false);
  assert.equal(fileMatchesAllowed('docs/foo/a.md', ['docs/foo']), true);
  assert.equal(fileMatchesAllowed('docs/foobar.md', ['docs/foo']), false);
  assert.equal(fileMatchesAllowed('src/ok.ts', ['src/ok.ts']), true);
  assert.equal(fileMatchesAllowed('src/other.ts', ['src/ok.ts']), false);
  const spec = normalizeTicketSpec({
    allowed_files: ['src\\ok.ts', 'src/', '../etc/passwd', '/abs/x', 'docs/foo'],
    verify_commands: ['npm test', ['node', '-e', 'process.exit(0)']] as unknown as string[][],
    review_group: '  billing \nnope',
  });
  assert.deepEqual(spec.allowed_files, ['src/ok.ts', 'src', 'docs/foo']);
  assert.deepEqual(spec.verify_commands, [['node', '-e', 'process.exit(0)']]);
  assert.equal(spec.review_group, null);
  assert.equal(normalizeTicketSpec({ review_group: '  billing  ' }).review_group, 'billing');
  assert.deepEqual(extractReviewSeverity(''), { max_severity: 'none', has_blocker: false });
  assert.deepEqual(extractReviewSeverity('VERDICT: FAIL'), { max_severity: 'none', has_blocker: false });
  assert.deepEqual(extractReviewSeverity('[suggest] rename\n[P2] nit'), { max_severity: 'P2', has_blocker: false });
  assert.deepEqual(extractReviewSeverity('[P1] slow\n[BLOCK] leak'), { max_severity: 'BLOCK', has_blocker: true });
  assert.deepEqual(extractReviewSeverity('[BLOCK] x\n[P0] y\nVERDICT: PASS'), { max_severity: 'P0', has_blocker: true });
});

test('review severity ignores negated blockers and the generated summary path', () => {
  for (const summary of [
    '未发现 P0/P1 阻塞项，仅有 [P2] 建议',
    '未发现 [P0]/[P1] 阻塞',
    '没有任何 [BLOCK] 级别问题',
    'No P0/P1 blockers, only [P2]',
    'No [P0]/[P1] blockers, only [P2]',
    '[P2] nit（完整审查摘要：runs/T-P0-FIX-BLOCK-01/review.md）',
  ]) assert.deepEqual(extractReviewSeverity(summary), { max_severity: summary.includes('[P2]') ? 'P2' : 'none', has_blocker: false }, summary);
  for (const summary of ['[P0] regression', '[P1] regression', '[BLOCK] regression', '发现阻塞项', 'No blockers in tests. [P1] regression', 'No P0 blockers but [P1] still blocks', '未发现 [P0] 问题，但有 [P1] 阻塞']) {
    assert.equal(extractReviewSeverity(summary).has_blocker, true, summary);
  }
});

test('runner replacement preserves the repository freeze at the final start boundary', async (t) => {
  const { dir, store, engine, ad } = boot(tmp());
  t.after(() => close(store, dir));
  const request = { schema_version: 1 as const, ticket_id: 't1', revision: 1, dispatch_id: 'd:freeze', executor: 'codex', role: 'impl' as const,
    host: 'local', worktree: dir, branch: 'feat', prompt_path: path.join(dir, 'prompt.md'), receipt_path: path.join(dir, 'receipt.json') };
  for (const phase of ['cancelling', 'settled']) {
    store.setMetaJson('repo_dispatch_frozen', { phase });
    const replacement = adapter(() => HEAD);
    engine.adapter = replacement;
    await assert.rejects(async () => engine.adapter.start(request), { message: 'repo_frozen' });
    assert.equal(replacement.starts, 0);
  }
  store.db.prepare('DELETE FROM meta WHERE key=?').run('repo_dispatch_frozen');
  engine.adapter = ad;
  assert.equal((await engine.adapter.start(request)).remote, 'alive');
  assert.equal(ad.starts, 1);
});

test('spec columns persist on old databases without bumping schema_version', () => {
  const dir = tmp();
  const dbPath = path.join(dir, 'hufu.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO meta(key,value) VALUES ('schema_version','1');
CREATE TABLE tickets (id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, host TEXT NOT NULL, worktree TEXT NOT NULL, branch TEXT NOT NULL, target_branch TEXT NOT NULL, base_sha TEXT NOT NULL, head_sha TEXT, reviewed_sha TEXT, author_family TEXT, mr_iid INTEGER, mr_url TEXT, start_fails INTEGER NOT NULL, review_fails INTEGER NOT NULL, hops INTEGER NOT NULL, pending_input_json TEXT NOT NULL, updated_at TEXT NOT NULL);
INSERT INTO tickets(id,title,state,revision,host,worktree,branch,target_branch,base_sha,head_sha,reviewed_sha,author_family,mr_iid,mr_url,start_fails,review_fails,hops,pending_input_json,updated_at)
VALUES ('old','legacy','queued',1,'local','/wt/old','feat','main','${BASE}',NULL,NULL,NULL,NULL,NULL,0,0,0,'[]','2026-01-01T00:00:00.000Z');`);
  raw.close();
  const store = new HufuStore(dbPath);
  try {
    const ver = store.db.prepare(`SELECT value FROM meta WHERE key='schema_version'`).get() as { value: string };
    assert.equal(ver.value, '5');
    const names = new Set((store.db.prepare(`PRAGMA table_info(tickets)`).all() as Array<{ name: string }>).map((c) => c.name));
    for (const col of ['wave', 'allowed_files', 'verify_commands', 'review_group']) assert.equal(names.has(col), true);
    const old = store.getTicket('old')!;
    assert.equal(old.title, 'legacy');
    assert.equal(old.wave, 1);
    assert.equal(old.allowed_files, undefined);
    assert.equal(old.verify_commands, undefined);
    assert.equal(old.review_group, null);
    const saved = store.upsertTicket(ticket({
      id: 'spec', worktree: '/wt/spec',
      allowed_files: ['src/', 'docs/foo'],
      verify_commands: [['node', '--version']],
      review_group: 'billing',
    }));
    assert.deepEqual(saved.allowed_files, ['src', 'docs/foo']);
    assert.deepEqual(saved.verify_commands, [['node', '--version']]);
    assert.equal(saved.review_group, 'billing');
    assert.deepEqual(store.getTicket('spec')!.allowed_files, ['src', 'docs/foo']);
  } finally { close(store, dir); }
});

test('impl_done scope guard blocks out-of-scope files and keeps review_fails', async () => {
  const dir = tmp();
  const repo = makeRepo(dir);
  let head = repo.head;
  const { store, engine, ad } = boot(dir, () => head);
  try {
    store.putTicket(ticket({
      id: 'out', state: 'running', worktree: repo.wt, branch: 'feat/out', base_sha: repo.base,
      allowed_files: ['src/ok.ts', 'docs/foo'], review_fails: 1, pending_input_json: JSON.stringify(['stale note']),
    }));
    const did = implDispatch(store, 'out');
    await engine.ingest({ schema_version: 1, dispatch_id: did, remote: 'dead', kind: 'done', exit_code: 0 });
    const t = store.getTicket('out')!;
    assert.equal(t.state, 'queued');
    assert.equal(t.hops, 1);
    assert.equal(t.review_fails, 1);
    assert.equal(t.pending_input_json.includes('stale note'), false);
    const ev = store.why('out').filter((e) => e.event_type === 'scope_violation');
    assert.equal(ev.length, 1);
    assert.ok(store.why('out').some((e) => e.event_type === 'impl_done'));
    assert.deepEqual((JSON.parse(ev[0]!.payload_json) as { outside: string[] }).outside, ['docs/foobar.md', 'src/other.ts']);
    assert.match(t.pending_input_json, /allowed_files/);
    const again = await engine.beginReviews('out');
    assert.deepEqual(again, { ok: false, reason: 'scope_violation' });
    assert.equal(ad.starts, 0);
    assert.equal(reviewCount(store, 'out'), 0);
    assert.equal(store.getTicket('out')!.review_fails, 1);
    assert.equal(store.getTicket('out')!.state, 'queued');
    const lines = JSON.parse(store.getTicket('out')!.pending_input_json) as string[];
    assert.equal(lines.filter((x) => x.startsWith('scope_violation:')).length, 1);
  } finally { close(store, dir); }
});

test('in-scope diff, missing worktree, and non-git dir do not block review; remote verifyPatch gates scope and assertions while old stubs degrade', async () => {
  const dir = tmp();
  const repo = makeRepo(dir);
  const { store, engine, ad } = boot(dir, () => repo.head);
  try {
    store.putTicket(ticket({
      id: 'in', state: 'running', worktree: repo.wt, base_sha: repo.base, branch: 'feat/in',
      allowed_files: ['src/', 'docs/'], review_group: 'billing',
    }));
    await engine.ingest({ schema_version: 1, dispatch_id: implDispatch(store, 'in'), remote: 'dead', kind: 'done', exit_code: 0, head_sha: repo.head });
    assert.equal(store.why('in').some((e) => e.event_type === 'scope_violation'), false);
    assert.equal(store.getTicket('in')!.pending_input_json, '[]');
    const begun = await engine.beginReviews('in');
    assert.equal(begun.ok, true);
    assert.equal(ad.starts, 1);
    const receipt = (store.db.prepare(`SELECT receipt_path FROM dispatches WHERE ticket_id='in' AND role='review'`).get() as { receipt_path: string }).receipt_path;
    assert.match(fs.readFileSync(path.join(path.dirname(receipt), 'review-prompt.md'), 'utf8'), /review_group: billing/);

    store.putTicket(ticket({ id: 'miss', worktree: path.join(dir, 'no-such-wt'), allowed_files: ['src'], verify_commands: [[process.execPath, '-e', 'process.exit(1)']] }));
    const miss = await engine.beginReviews('miss');
    assert.equal(miss.ok, true);
    assert.equal(store.why('miss').some((e) => e.event_type === 'scope_violation' || e.event_type === 'verify_failed'), false);

    const plain = path.join(dir, 'plain');
    fs.mkdirSync(plain);
    store.putTicket(ticket({ id: 'plain', worktree: plain, allowed_files: ['src'] }));
    assert.equal((await engine.beginReviews('plain')).ok, true);

    // 远端票：旧桩适配器没有 verifyPatch → 平滑降级直接放行，不误拦也不误判。
    const farCmd = [[process.execPath, '-e', 'process.exit(1)']];
    store.putTicket(ticket({
      id: 'far', host: 'remote-box', worktree: repo.wt, base_sha: repo.base, branch: 'feat/far',
      allowed_files: ['src/ok.ts'], verify_commands: farCmd,
    }));
    const far = await engine.beginReviews('far');
    assert.equal(far.ok, true);
    assert.equal(store.getTicket('far')!.state, 'reviewing');
    assert.equal(store.why('far').some((e) => e.event_type === 'scope_violation' || e.event_type === 'verify_failed'), false);

    // 适配器提供 verifyPatch：远端不再短路，改走净室重放裁判（每票独立 host 键，避免上一票在审派发占住工作树）。
    const seen: Parameters<VerifyPatchCall>[] = [];
    let verdict: VerifyPatchDetail | null = null;
    ad.verifyPatch = async (...args) => { seen.push(args); return verdict; };
    const remoteTicket = (id: string, verify_commands: string[][]) => store.putTicket(ticket({
      id, host: `remote-${id}`, worktree: repo.wt, base_sha: repo.base, branch: `feat/${id}`, allowed_files: ['src/ok.ts'], verify_commands,
    }));
    const gateEvents = (id: string, eventType: string) => store.why(id).filter((e) => e.event_type === eventType);
    const startsBefore = ad.starts;

    verdict = { ok: false, exit_code: 1, summary: 'scope_violation: src/other.ts', code: 'scope_violation', outside: ['src/other.ts'] };
    remoteTicket('far-scope', farCmd);
    assert.deepEqual(await engine.beginReviews('far-scope'), { ok: false, reason: 'scope_violation' });
    assert.deepEqual(seen.at(-1)!.slice(0, 6), ['remote-far-scope', repo.wt, repo.base, repo.head, ['src/ok.ts'], farCmd]);
    assert.deepEqual(seen.at(-1)![6], { timeoutMs: 1_100_000 }, 'without an engine deadline the adapter gets the full op budget');
    assert.equal(store.getTicket('far-scope')!.state, 'queued');
    assert.deepEqual((JSON.parse(gateEvents('far-scope', 'scope_violation')[0]!.payload_json) as { outside: string[] }).outside, ['src/other.ts']);
    assert.equal(JSON.parse(store.getTicket('far-scope')!.pending_input_json).filter((x: string) => x.startsWith('scope_violation:')).length, 1);

    const zeroCmd = [process.execPath, '--test', 'none*.test.ts'];
    verdict = { ok: false, exit_code: 0, summary: 'assertion_invariant: test command executed 0 tests (exit 0 fake green)', assertions_run: 0, assertions_skipped: 0, command: zeroCmd };
    remoteTicket('far-zero', [zeroCmd]);
    assert.deepEqual(await engine.beginReviews('far-zero'), { ok: false, reason: 'verify_failed' });
    assert.equal(store.getTicket('far-zero')!.state, 'queued');
    const zeroAudit = JSON.parse(gateEvents('far-zero', 'verify_failed')[0]!.payload_json) as { assertions_run: number; assertions_skipped: number };
    assert.deepEqual([zeroAudit.assertions_run, zeroAudit.assertions_skipped], [0, 0]);
    const zeroLines = JSON.parse(store.getTicket('far-zero')!.pending_input_json) as string[];
    assert.equal(zeroLines.length, 1);
    assert.ok(zeroLines[0]!.startsWith(`verify_failed: ${JSON.stringify(redactCommandArgv(zeroCmd))} :: assertion_invariant: test command executed 0 tests`), zeroLines[0]);

    verdict = { ok: false, exit_code: 2, summary: 'Error: boom', command: farCmd[0]! };
    remoteTicket('far-fail', farCmd);
    assert.deepEqual(await engine.beginReviews('far-fail'), { ok: false, reason: 'verify_failed' });
    assert.equal(gateEvents('far-fail', 'scope_violation').length, 0);

    // 远端返回 null：无法证明通过 → 按失败处理，绝不放行。
    verdict = null;
    remoteTicket('far-null', farCmd);
    assert.deepEqual(await engine.beginReviews('far-null'), { ok: false, reason: 'verify_failed' });
    assert.match(store.getTicket('far-null')!.pending_input_json, /remote runner returned no result/);
    assert.equal(ad.starts, startsBefore);

    verdict = { ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true };
    remoteTicket('far-ok', farCmd);
    assert.deepEqual(await engine.beginReviews('far-ok'), { ok: true, executors: ['codex'] });
    assert.equal(store.getTicket('far-ok')!.state, 'reviewing');
    assert.equal(ad.starts, startsBefore + 1);
    assert.equal(seen.length, 5);
    assert.equal(gateEvents('far-ok', 'scope_violation').length + gateEvents('far-ok', 'verify_failed').length, 0);
  } finally { close(store, dir); }
});

test('verify gate spends the engine deadline before dispatching, blocks on a leftover clean room, and scopes remote tickets without commands', async () => {
  const dir = tmp();
  const repo = makeRepo(dir);
  const { store, engine, ad } = boot(dir, () => repo.head);
  const seen: Parameters<VerifyPatchCall>[] = [];
  let verdict: VerifyPatchDetail | null = { ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true };
  ad.verifyPatch = async (...args) => { seen.push(args); return verdict; };
  const cmd = [[process.execPath, '-e', 'process.exit(0)']];
  // 每票独立工作树路径：上一票进审后占住 repo.wt，同路径的下一票会被 worktree_busy 挡在门禁之前。
  const queued = (id: string, p: Partial<TicketRecord> = {}) => store.putTicket(ticket({ id, worktree: path.join(dir, `wt-${id}`), base_sha: repo.base, allowed_files: ['src', 'docs'], verify_commands: cmd, ...p }));
  const auditHas = (id: string, eventType: string) => store.why(id).some((e) => e.event_type === eventType);
  try {
    // 引擎 deadline 已过：不得再派发净室/远端校验（单命令可占 120s，远端整次可达十余分钟），票据原样留在队列。
    queued('spent');
    engine.deadlineMs = Date.now() - 1;
    assert.deepEqual(await engine.beginReviews('spent'), { ok: false, reason: 'stale_or_busy' });
    assert.equal(seen.length, 0, 'an exhausted deadline must not start a clean-room verification');
    assert.equal(store.getTicket('spent')!.state, 'queued');
    assert.equal(auditHas('spent', 'verify_failed') || auditHas('spent', 'scope_violation'), false);

    // 剩余预算原样传给 adapter，且永不超过 op 上限。
    engine.deadlineMs = Date.now() + 60_000;
    const before = Date.now();
    assert.deepEqual(await engine.beginReviews('spent'), { ok: true, executors: ['codex'] });
    const budget = seen.at(-1)![6]!.timeoutMs!;
    assert.ok(budget > 0 && budget <= engine.deadlineMs - before && budget <= 1_100_000, `budget ${budget}`);

    // 校验中途预算耗尽：属引擎截止时间，不记 verify_failed、不追加返修输入。
    verdict = { ok: false, exit_code: 1, summary: 'verify_patch: verify budget exhausted', budget_exhausted: true, verifier_cleaned: true };
    queued('cut');
    assert.deepEqual(await engine.beginReviews('cut'), { ok: false, reason: 'stale_or_busy' });
    assert.equal(store.getTicket('cut')!.pending_input_json, '[]');
    assert.equal(auditHas('cut', 'verify_failed'), false);

    // 裁判工作树没清干净：即使命令全绿也阻断进审并按基础设施故障泊车；缺少清理证明同样不放行。
    verdict = { ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: false };
    queued('leftover');
    assert.deepEqual(await engine.beginReviews('leftover'), { ok: false, reason: 'verify_failed' });
    assert.equal(store.getTicket('leftover')!.state, 'waiting_human');
    assert.equal(store.getTicket('leftover')!.pending_input_json, '[]');
    assert.equal(auditHas('leftover', 'verify_infra'), true);
    assert.match(store.listOpenCards().find((c) => c.ticket_id === 'leftover')?.body ?? '', /verifier clean room was left behind/);
    verdict = { ok: true, exit_code: 0, summary: 'verify_patch: ok' };
    queued('unproven');
    assert.deepEqual(await engine.beginReviews('unproven'), { ok: false, reason: 'verify_failed' });
    assert.equal(store.getTicket('unproven')!.state, 'waiting_human');
    assert.equal(auditHas('unproven', 'verify_infra'), true);
    assert.equal(reviewCount(store, 'unproven'), 0);

    // 只配 allowed_files、未配 verify_commands 的远端票：同样要过范围校验，净室侧按空命令只判越界。
    verdict = { ok: false, exit_code: 1, summary: 'scope_violation: src/other.ts', code: 'scope_violation', outside: ['src/other.ts'] };
    store.putTicket(ticket({ id: 'scope-only', host: 'remote-scope-only', worktree: repo.wt, base_sha: repo.base, branch: 'feat/scope-only', allowed_files: ['src/ok.ts'] }));
    assert.deepEqual(await engine.beginReviews('scope-only'), { ok: false, reason: 'scope_violation' });
    assert.deepEqual(seen.at(-1)!.slice(0, 6), ['remote-scope-only', repo.wt, repo.base, repo.head, ['src/ok.ts'], []]);
    assert.ok(seen.at(-1)![6]!.timeoutMs! <= 90_000, `scope-only budget ${seen.at(-1)![6]!.timeoutMs}`);
    assert.equal(store.getTicket('scope-only')!.state, 'queued');
    // 读不到 diff：等价于本地 scope_unread，不归咎实现。
    verdict = { ok: false, exit_code: 1, summary: 'verify_patch: diff_read_failed: fatal: bad revision', verifier_cleaned: true };
    assert.deepEqual(await engine.beginReviews('scope-only'), { ok: false, reason: 'scope_unread' });
    assert.equal(auditHas('scope-only', 'scope_unread'), true);
    assert.equal(auditHas('scope-only', 'verify_failed'), false);
    // 范围合规：放行进审。
    verdict = { ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true };
    assert.deepEqual(await engine.beginReviews('scope-only'), { ok: true, executors: ['codex'] });
    assert.equal(store.getTicket('scope-only')!.state, 'reviewing');
  } finally { close(store, dir); }
});

test('rename source and quoted unicode paths are scoped from raw diff names', async () => {
  const dir = tmp();
  const wt = path.join(dir, 'wt-ren');
  initRepo(wt);
  fs.mkdirSync(path.join(wt, 'legacy'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'legacy', 'old.txt'), 'same-body\n');
  fs.writeFileSync(path.join(wt, 'README.md'), 'base\n');
  const base = commitAll(wt, 'base');
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  git(wt, ['mv', 'legacy/old.txt', 'src/old.txt']);
  fs.writeFileSync(path.join(wt, 'src', '说明.ts'), 'in\n');
  fs.mkdirSync(path.join(wt, '文档'), { recursive: true });
  fs.writeFileSync(path.join(wt, '文档', '说明.md'), 'out\n');
  const head = commitAll(wt, 'rename-and-zh');
  const { store, engine, ad } = boot(dir, () => head);
  try {
    store.putTicket(ticket({
      id: 'ren', state: 'running', worktree: wt, base_sha: base, branch: 'feat/ren',
      allowed_files: ['src/'], review_fails: 1,
    }));
    await engine.ingest({ schema_version: 1, dispatch_id: implDispatch(store, 'ren'), remote: 'dead', kind: 'done', exit_code: 0, head_sha: head });
    const t = store.getTicket('ren')!;
    assert.equal(t.state, 'queued');
    assert.equal(t.review_fails, 1);
    const ev = store.why('ren').filter((e) => e.event_type === 'scope_violation');
    assert.equal(ev.length, 1);
    assert.deepEqual((JSON.parse(ev[0]!.payload_json) as { outside: string[] }).outside, ['legacy/old.txt', '文档/说明.md']);
    assert.equal(t.pending_input_json.includes('src/说明.ts'), false);
    assert.equal(t.pending_input_json.includes('src/old.txt'), false);
    assert.match(t.pending_input_json, /legacy\/old\.txt/);
    assert.match(t.pending_input_json, /文档\/说明\.md/);
    assert.equal(/\\[0-7]{3}/.test(t.pending_input_json), false);
    const again = await engine.beginReviews('ren');
    assert.deepEqual(again, { ok: false, reason: 'scope_violation' });
    assert.equal(ad.starts, 0);
    assert.equal(reviewCount(store, 'ren'), 0);
    assert.equal(store.getTicket('ren')!.review_fails, 1);
  } finally { close(store, dir); }
});

test('failed diff read on a real local worktree stays queued for another verification pass', async () => {
  const dir = tmp();
  const repo = makeRepo(dir);
  const missing = 'd'.repeat(40);
  const { store, engine, ad } = boot(dir, () => missing);
  try {
    store.putTicket(ticket({
      id: 'unread', state: 'running', worktree: repo.wt, base_sha: repo.base,
      allowed_files: ['src'], review_fails: 1,
    }));
    await engine.ingest({ schema_version: 1, dispatch_id: implDispatch(store, 'unread'), remote: 'dead', kind: 'done', exit_code: 0, head_sha: missing });
    const t = store.getTicket('unread')!;
    assert.equal(t.state, 'queued');
    assert.equal(t.hops, 1);
    assert.equal(t.review_fails, 1);
    assert.equal(t.pending_input_json, '[]');
    assert.equal(store.lastEvent('unread'), 'impl_done');
    assert.equal(store.why('unread').some((e) => e.event_type === 'scope_violation'), false);
    assert.equal(store.why('unread').filter((e) => e.event_type === 'scope_unread').length, 1);
    const again = await engine.beginReviews('unread');
    assert.deepEqual(again, { ok: false, reason: 'scope_unread' });
    assert.equal(ad.starts, 0);
    assert.equal(reviewCount(store, 'unread'), 0);
    assert.equal(store.getTicket('unread')!.state, 'queued');
    assert.equal(store.getTicket('unread')!.pending_input_json, '[]');
    assert.equal(store.getTicket('unread')!.review_fails, 1);
    assert.equal(store.lastEvent('unread'), 'impl_done');
    assert.equal(store.why('unread').filter((e) => e.event_type === 'scope_unread').length, 1);
  } finally { close(store, dir); }
});

test('verify_commands preserves raw executable argv while redacting display, feedback, audit, and split secrets', async () => {
  const dir = tmp();
  const box = path.join(dir, 'box');
  fs.mkdirSync(box);
  const { store, engine, ad } = boot(dir);
  try {
    const splitPass = 'PlainSecretPass99';
    store.putTicket(ticket({
      id: 'vf', worktree: box, review_fails: 1,
      verify_commands: [[process.execPath, '-e', `const token = "x"; process.stdout.write("token ${TOKEN} here"); process.exit(token === "x" ? 1 : 0)`, '--password', splitPass]],
    }));
    // Executable argv stays exact in SQLite/store so scripts referencing "token" keep real exit code 1.
    assert.equal(store.getTicket('vf')!.verify_commands?.[0]?.includes('--password'), true);
    assert.equal(store.getTicket('vf')!.verify_commands?.[0]?.includes(splitPass), true);
    const view = redactTicketForView(store.getTicket('vf')!);
    assert.equal(JSON.stringify(view.verify_commands).includes(TOKEN), false);
    assert.equal(JSON.stringify(view.verify_commands).includes(splitPass), false);
    assert.deepEqual(redactCommandArgv(['tool', '--password', splitPass, '--token=abc']), ['tool', '--password', '[REDACTED_SECRET]', '--token=[REDACTED_SECRET]']);

    const res = await engine.beginReviews('vf');
    assert.deepEqual(res, { ok: false, reason: 'verify_failed' });
    assert.equal(ad.starts, 0);
    assert.equal(reviewCount(store, 'vf'), 0);
    const t = store.getTicket('vf')!;
    assert.equal(t.state, 'queued');
    assert.equal(t.review_fails, 1);
    assert.equal(t.pending_input_json.includes(TOKEN), false);
    assert.equal(t.pending_input_json.includes(splitPass), false);
    assert.match(t.pending_input_json, /verify_failed:/);
    assert.match(t.pending_input_json, /REDACTED_SECRET/);
    const ev = store.why('vf').find((e) => e.event_type === 'verify_failed')!;
    assert.equal(ev.payload_json.includes(TOKEN), false);
    assert.equal(ev.payload_json.includes(splitPass), false);
    assert.match(ev.payload_json, /REDACTED_SECRET/);

    // Verify executable preservation on `const token = "x"` check specifically: if redacted to [REDACTED_SECRET], script would exit 0 instead of 1.
    store.putTicket(ticket({
      id: 'vf-tok-var', worktree: box, review_fails: 0,
      verify_commands: [[process.execPath, '-e', 'const token = "keep"; process.exit(token === "keep" ? 1 : 0)']],
    }));
    assert.deepEqual(await engine.beginReviews('vf-tok-var', 1), { ok: false, reason: 'verify_failed' });
    assert.equal(store.getTicket('vf-tok-var')!.state, 'queued');

    // Live cross-process verify lock prevents stopTicket from claiming stopped while active.
    const boxLock = path.join(dir, 'box-lock');
    fs.mkdirSync(boxLock);
    store.putTicket(ticket({ id: 'vf-lock', worktree: boxLock }));
    store.setMetaJson('verify_lock:vf-lock', { owner: 'other-worker', pid: process.pid, rev: 1, expires_at: Date.now() + 60_000 });
    const blockedStop = await engine.stopTicket('vf-lock');
    assert.equal(blockedStop.state, 'cancel_uncertain');
    assert.ok(store.listOpenCards().some((c) => c.ticket_id === 'vf-lock' && c.kind === 'cancel_uncertain'));
    assert.deepEqual(await engine.beginReviews('vf-lock'), { ok: false, reason: 'invalid_state' });
    store.releaseMetaLock('verify_lock:vf-lock', 'other-worker');

    store.putTicket(ticket({ id: 'sh', worktree: box, verify_commands: [[process.execPath, '-e', 'process.exit(1)']] }));
    const shelled = await engine.beginReviews('sh');
    assert.equal(shelled.reason, 'verify_failed');
    assert.equal(store.getTicket('sh')!.state, 'queued');

    store.putTicket(ticket({ id: 'okv', worktree: box, review_group: 'billing', verify_commands: [[process.execPath, '-e', 'process.exit(0)']] }));
    const ok = await engine.beginReviews('okv');
    assert.equal(ok.ok, true);
    assert.equal(store.getTicket('okv')!.state, 'reviewing');
    assert.ok(ad.starts >= 1);

    // 整段 shell 文本不是可执行文件。ENOENT 归 verify_infra 并停在 waiting_human，不能经 shell 跑成退出码 0 后进审。
    const startsAfterOk = ad.starts;
    const boxMiss = path.join(dir, 'box-miss');
    fs.mkdirSync(boxMiss);
    store.putTicket(ticket({ id: 'sh-miss', worktree: boxMiss, verify_commands: [['node -e process.exit(0)']] }));
    const missingBin = await engine.beginReviews('sh-miss');
    assert.equal(missingBin.reason, 'verify_failed');
    assert.equal(store.getTicket('sh-miss')!.state, 'waiting_human');
    assert.equal(store.why('sh-miss').some((e) => e.event_type === 'verify_infra'), true);
    assert.equal(reviewCount(store, 'sh-miss'), 0);
    assert.equal(ad.starts, startsAfterOk);
  } finally { close(store, dir); }
});

test('stop during worktree inspection does not start verify commands', async () => {
  const dir = tmp();
  const box = path.join(dir, 'box');
  fs.mkdirSync(box);
  const marker = path.join(dir, 'verify-ran.txt');
  const { store, engine, ad } = boot(dir);
  ad.inspectWorktree = async () => {
    await engine.stopTicket('race');
    return { clean: true, head_sha: HEAD, stash_count: 0, extra_ignored: [], status_text: '' };
  };
  try {
    store.putTicket(ticket({
      id: 'race', worktree: box, review_fails: 1,
      verify_commands: [[process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`]],
    }));
    const res = await engine.beginReviews('race');
    assert.deepEqual(res, { ok: false, reason: 'stale_or_busy' });
    assert.equal(fs.existsSync(marker), false);
    assert.equal(ad.starts, 0);
    assert.equal(reviewCount(store, 'race'), 0);
    const t = store.getTicket('race')!;
    assert.equal(t.state, 'stopped');
    assert.equal(t.review_fails, 1);
    assert.equal(t.pending_input_json, '[]');
    assert.equal(store.why('race').some((e) => e.event_type === 'verify_failed' || e.event_type === 'scope_violation'), false);
  } finally { close(store, dir); }
});

test('review verdict keeps PASS|FAIL summary and records severity', async () => {
  const dir = tmp();
  const { store, engine } = boot(dir);
  try {
    store.putTicket(ticket({ id: 'sev', state: 'reviewing', head_sha: HEAD, worktree: '/wt/sev' }));
    reviewDispatch(store, 'sev', HEAD, 'sev-d');
    const pass = await engine.submitReview('sev', 'codex', 'pass', HEAD, 'sev-d', '[P2] nit\n[SUGGEST] rename\nVERDICT: PASS');
    assert.equal(pass.ok, true);
    const ev = store.why('sev').find((e) => e.event_type === 'review_verdict')!;
    assert.equal(ev.summary, 'codex:pass');
    const payload = JSON.parse(ev.payload_json) as { max_severity: string; has_blocker: boolean; verdict_invalid: boolean };
    assert.equal(payload.max_severity, 'P2');
    assert.equal(payload.has_blocker, false);
    assert.equal(payload.verdict_invalid, false);

    store.putTicket(ticket({ id: 'blk', state: 'reviewing', head_sha: HEAD, worktree: '/wt/blk' }));
    reviewDispatch(store, 'blk', HEAD, 'blk-d');
    assert.equal((await engine.submitReview('blk', 'codex', 'fail', HEAD, 'blk-d', '[BLOCK] leak\n[P1] also\nVERDICT: FAIL')).ok, true);
    const failEv = store.why('blk').find((e) => e.event_type === 'review_verdict')!;
    assert.equal(failEv.summary, 'codex:fail');
    const failPay = JSON.parse(failEv.payload_json) as { max_severity: string; has_blocker: boolean };
    assert.equal(failPay.max_severity, 'BLOCK');
    assert.equal(failPay.has_blocker, true);
    assert.equal(store.getTicket('blk')!.review_fails, 1);
    assert.equal(store.getTicket('blk')!.state, 'queued');
  } finally { close(store, dir); }
});

test('an existing same_head card does not abort the waiting_human transition', async (t) => {
  const { dir, store, engine } = boot(tmp());
  t.after(() => close(store, dir));
  store.putTicket(ticket());
  assert.equal((await engine.beginReviews('t1')).ok, true);
  assert.equal((await engine.submitReview('t1', 'codex', 'fail', HEAD, undefined, '[P1] regression\nVERDICT: FAIL')).ok, true);
  assert.equal((await engine.beginReviews('t1')).reason, 'same_head_after_fail');
  const queued = { ...store.getTicket('t1')!, state: 'queued' as const };
  store.saveTicket(queued);
  assert.equal((await engine.beginReviews('t1')).reason, 'same_head_after_fail');
  assert.equal(store.getTicket('t1')!.state, 'waiting_human');
  assert.equal(store.listOpenCards().filter((card) => card.id === 'card:t1:same_head:1').length, 1);
});

test('review_cap and review_stuck cards include head, branch, worktree, excerpt, and actions', async () => {
  const dir = tmp();
  let head = HEAD;
  const { store, engine } = boot(dir, () => head);
  try {
    store.putTicket(ticket({ id: 'cap', worktree: '/wt/cap-missing', branch: 'feat/cap', review_group: 'billing' }));
    assert.equal((await engine.beginReviews('cap')).ok, true);
    assert.equal((await engine.submitReview('cap', 'codex', 'fail', head, undefined, `[P0] auth bypass ${TOKEN}\nVERDICT: FAIL`)).ok, true);
    assert.equal(store.getTicket('cap')!.review_fails, 1);
    head = HEAD2;
    assert.equal((await engine.beginReviews('cap')).ok, true);
    assert.equal((await engine.submitReview('cap', 'codex', 'fail', head, undefined, '[P1] still broken\nVERDICT: FAIL')).ok, true);
    const cap = store.listOpenCards().find((c) => c.id === 'card:cap:review_cap:1');
    assert.ok(cap);
    assert.match(cap!.body, new RegExp(HEAD2));
    assert.match(cap!.body, /feat\/cap/);
    assert.match(cap!.body, /wt\/cap-missing/);
    assert.match(cap!.body, /review_group: billing/);
    assert.match(cap!.body, /最近审查摘要/);
    assert.match(cap!.body, /approve_override/);
    assert.match(cap!.body, /retry_impl/);
    assert.match(cap!.body, /retry_review/);
    assert.match(cap!.body, /\bstop\b/);
    assert.equal(cap!.body.includes(TOKEN), false);
    assert.match(cap!.body, /REDACTED_SECRET/);
    assert.deepEqual(JSON.parse(cap!.options_json ?? '[]'), ['approve_override', 'retry_impl', 'retry_review', 'stop']);
    assert.equal(store.getTicket('cap')!.state, 'waiting_human');

    store.putTicket(ticket({ id: 'stuck', state: 'reviewing', head_sha: HEAD2, branch: 'feat/stuck', worktree: '/wt/stuck', review_group: 'billing' }));
    reviewDispatch(store, 'stuck', HEAD2, 'stuck-d');
    await engine.finishStuckReview('stuck-d', 'boom timeout');
    const stuck = store.listOpenCards().find((c) => c.id === 'card:stuck:review_stuck:1');
    assert.ok(stuck);
    assert.match(stuck!.body, /boom timeout/);
    assert.match(stuck!.body, new RegExp(HEAD2));
    assert.match(stuck!.body, /feat\/stuck/);
    assert.match(stuck!.body, /wt\/stuck/);
    assert.match(stuck!.body, /review_group: billing/);
    assert.match(stuck!.body, /最近审查摘要/);
    assert.match(stuck!.body, /retry_review/);
    assert.match(stuck!.body, /\bstop\b/);
    assert.equal(stuck!.body.includes('approve_override'), false);
    assert.deepEqual(JSON.parse(stuck!.options_json ?? '[]'), ['retry_review', 'stop']);
    assert.equal(store.getTicket('stuck')!.state, 'waiting_human');
  } finally { close(store, dir); }
});

test('clean_commit auto-nudges dirty worktree once, escalates with takeover card, and guidance requires git commit', async () => {
  const dir = tmp();
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  let inspRes = { clean: false, head_sha: HEAD, stash_count: 0, extra_ignored: [] as string[], status_text: ` M src/a.ts\n?? ${TOKEN}.tmp`, missing: false };
  let capturedPrompt = '';
  const ad: RunnerAdapter = {
    async start(req) {
      capturedPrompt = fs.readFileSync(req.prompt_path, 'utf8');
      return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' };
    },
    async status(id) { return { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
    async cancel() { return { remote: 'dead' }; },
    async probeTracker() { return { schema_version: 1, project: 'p', iid: 1, url: 'u', state: 'opened', source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null }; },
    async inspectWorktree() { return inspRes; },
    async removeWorktreeSafe() { return { removed: true }; },
    async mergeMr() { return { merged: false }; },
    async checkMergeBase() { return { merge_base: BASE, is_ancestor: true }; },
  };
  const engine = new HufuEngine(store, ad, { project: 'p', families: FAMILIES, workflow: SINGLE, maxHops: 4 });
  try {
    store.putTicket(ticket({ id: 't-guide', worktree: '/wt/guide', branch: 'feat/guide' }));
    assert.equal((await engine.kick('t-guide', 'coder-a')).ok, true);
    assert.match(capturedPrompt, /git add.*git commit|git commit/);

    store.putTicket(ticket({ id: 't-cc', worktree: '/wt/cc', branch: 'feat/cc', hops: 1, revision: 1, state: 'queued' }));
    store.insertDispatch({
      dispatch_id: 'cc-impl-1', ticket_id: 't-cc', revision: 1, role: 'impl', executor: 'coder-a', family: 'minimax', host: 'local',
      state: 'done', remote_handle: null, exit_code: 0, error_code: null, retry_after_at: null,
      receipt_path: path.join(dir, 'cc-1.json'), created_at: store.now(), finished_at: store.now(),
    });

    // 1st dirty exit on revision 1 auto-nudges once and stays queued
    const r1 = await engine.beginReviews('t-cc');
    assert.deepEqual(r1, { ok: false, reason: 'clean_commit_nudge' });
    const after1 = store.getTicket('t-cc')!;
    assert.equal(after1.state, 'queued');
    assert.ok((JSON.parse(after1.pending_input_json) as string[]).some((x) => x.startsWith('clean_commit_nudge:')));
    const rej1 = store.why('t-cc').find((e) => e.event_type === 'gate_reject' && e.summary === 'clean_commit');
    assert.equal(rej1?.dispatch_id, 'cc-impl-1');
    assert.equal(store.why('t-cc').filter((e) => e.event_type === 'clean_commit_nudge').length, 1);

    // Calling beginReviews before nudge worker runs stays blocked as stale_or_busy (#5)
    assert.deepEqual(await engine.beginReviews('t-cc'), { ok: false, reason: 'stale_or_busy' });

    // Simulate nudge kick finishing while worktree stays dirty -> 2nd dirty exit escalates to takeover card
    const nudgedKick = await engine.kick('t-cc', 'coder-a');
    assert.equal(nudgedKick.ok, true);
    await engine.ingest({ schema_version: 1, dispatch_id: nudgedKick.dispatch_id!, remote: 'dead', kind: 'done', summary: 'still dirty' });

    const r2 = await engine.beginReviews('t-cc');
    assert.deepEqual(r2, { ok: false, reason: 'clean_commit' });
    assert.equal(store.getTicket('t-cc')!.state, 'waiting_human');
    const card = store.listOpenCards().find((c) => c.id === 'card:t-cc:clean_commit:1');
    assert.ok(card);
    assert.equal(card!.body.includes(TOKEN), false);
    assert.match(card!.body, /REDACTED_SECRET/);
    assert.deepEqual(JSON.parse(card!.options_json ?? '[]'), ['retry_impl', 'stop']);

    // Deciding retry_impl bumps revision and re-queues with nudge instruction
    const dec = decideCardAction(store, card!.id, 'retry_impl');
    assert.equal(dec.ok, true);
    const afterDec = store.getTicket('t-cc')!;
    assert.equal(afterDec.state, 'queued');
    assert.equal(afterDec.revision, 2);

    // Clean worktree at base_sha (no new commits) skips nudge and goes directly to takeover card
    inspRes = { clean: true, head_sha: BASE, stash_count: 0, extra_ignored: [], status_text: '', missing: false };
    store.putTicket(ticket({ id: 't-no-commit', worktree: '/wt/nc', branch: 'feat/nc', hops: 1, revision: 1, state: 'queued' }));
    const r3 = await engine.beginReviews('t-no-commit');
    assert.deepEqual(r3, { ok: false, reason: 'clean_commit' });
    assert.equal(store.getTicket('t-no-commit')!.state, 'waiting_human');
    assert.ok(store.listOpenCards().some((c) => c.id === 'card:t-no-commit:clean_commit:1'));
  } finally { close(store, dir); }
});

test('stop_intent persisted before async cancel blocks concurrent kick, beginReviews, and late ingest', async () => {
  const dir = tmp();
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  let releaseCancel!: () => void;
  const cancelGate = new Promise<void>((resolve) => { releaseCancel = resolve; });
  let startCount = 0;
  const ad: RunnerAdapter = {
    async start(req) {
      startCount += 1;
      return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' };
    },
    async status(id) { return { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
    async cancel() { await cancelGate; return { remote: 'dead' }; },
    async probeTracker() { return { schema_version: 1, project: 'p', iid: 1, url: 'u', state: 'opened', source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null }; },
    async inspectWorktree() { return { clean: true, head_sha: HEAD, stash_count: 0, extra_ignored: [], status_text: '' }; },
    async removeWorktreeSafe() { return { removed: true }; },
    async mergeMr() { return { merged: false }; },
    async checkMergeBase() { return { merge_base: BASE, is_ancestor: true }; },
  };
  const engine = new HufuEngine(store, ad, { project: 'p', families: FAMILIES, workflow: SINGLE });
  try {
    store.putTicket(ticket({ id: 't-race-stop', state: 'running', worktree: '/wt/rs', branch: 'feat/rs' }));
    store.insertDispatch({
      dispatch_id: 'rs-d-1', ticket_id: 't-race-stop', revision: 1, role: 'impl', executor: 'coder-a', family: 'minimax', host: 'local',
      state: 'running', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null,
      receipt_path: path.join(dir, 'rs-1.json'), created_at: store.now(), finished_at: null,
    });

    const stopP = engine.stopTicket('t-race-stop');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(engine.isStopIntentLive('t-race-stop'), true);

    // Force ticket state check paths while stop_intent is held across async cancel:
    assert.deepEqual(await engine.kick('t-race-stop', 'coder-a'), { ok: false, reason: 'stopping' });
    // Even direct queued dispatch/review attempts must reject while stop_intent is live
    store.tx(() => { const t = store.getTicket('t-race-stop')!; t.state = 'queued'; store.saveTicket(t); });
    assert.deepEqual(await engine.beginReviews('t-race-stop'), { ok: false, reason: 'stopping' });
    // Even direct ingest of a late completion must cancel the dispatch and avoid promoting to queued/impl_done
    await engine.ingest({ schema_version: 1, dispatch_id: 'rs-d-1', remote: 'dead', kind: 'done', head_sha: HEAD2, summary: 'late' });
    assert.equal(store.dispatch('rs-d-1')?.state, 'cancelled');
    assert.equal(store.why('t-race-stop').some((e) => e.event_type === 'impl_done'), false);
    assert.equal(startCount, 0);

    releaseCancel();
    const finalT = await stopP;
    assert.equal(finalT.state, 'stopped');
    assert.equal(engine.isStopIntentLive('t-race-stop'), false);
    assert.equal(store.inflight().length, 0);
  } finally { close(store, dir); }
});

test('R2 regressions: multi-family review union, concurrent clean_commit nudge, unstarted kick stop, settled cancel, and merge stop guard', async () => {
  const dir = tmp();
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  let inspectCalls = 0;
  let releaseInspect!: () => void;
  let holdInspect = false;
  let inspectGate = Promise.resolve();
  let releaseMergeCheck!: () => void;
  let holdMergeCheck = false;
  let cancelRemote: 'dead' | 'unknown' = 'dead';
  let releaseCancel2!: () => void;
  let holdCancel2 = false;
  let starts = 0;
  let merges = 0;
  let inspDirty = false;

  const ad: RunnerAdapter = {
    async start(req) { starts += 1; return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; },
    async status(id) { return { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
    async cancel() {
      if (holdCancel2) await new Promise<void>((r) => { releaseCancel2 = r; });
      return { remote: cancelRemote };
    },
    async probeTracker() { return { schema_version: 1, project: 'p', iid: 1, url: 'u', state: 'opened', source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null }; },
    async inspectWorktree() {
      inspectCalls += 1;
      if (holdInspect) await inspectGate;
      if (holdMergeCheck) await new Promise<void>((r) => { releaseMergeCheck = r; });
      return { clean: !inspDirty, head_sha: HEAD, stash_count: 0, extra_ignored: [], status_text: inspDirty ? ' M dirty.ts' : '' };
    },
    async removeWorktreeSafe() { return { removed: true }; },
    async mergeMr() { merges += 1; return { merged: true }; },
    async mergeLocal() { merges += 1; return { merged: true }; },
    async checkMergeBase() { return { merge_base: BASE, is_ancestor: true }; },
  };
  const engine = new HufuEngine(store, ad, {
    project: 'p',
    trackerKind: 'local',
    codingExecutors: ['codex', 'claude'],
    reviewExecutors: ['codex', 'claude', 'gemini'],
    families: FAMILIES,
    workflow: { review_mode: 'dual', review_executors: ['codex', 'claude', 'gemini'], auto_detect_skills: false, enabled_skills: [], extra_instructions: [] },
  });

  try {
    // 1. Multi-family impl dispatches block all contributing author families from reviewing (#4)
    store.putTicket(ticket({ id: 't-mf', state: 'queued', hops: 2, author_family: 'claude', worktree: '/wt/mf' }));
    store.insertDispatch({
      dispatch_id: 'mf-impl-1', ticket_id: 't-mf', revision: 1, role: 'impl', executor: 'codex', family: 'openai', host: 'local',
      state: 'done', remote_handle: null, exit_code: 0, error_code: null, retry_after_at: null,
      receipt_path: path.join(dir, 'mf-1.json'), created_at: store.now(), finished_at: store.now(),
    });
    store.insertDispatch({
      dispatch_id: 'mf-impl-2', ticket_id: 't-mf', revision: 1, role: 'impl', executor: 'claude', family: 'claude', host: 'local',
      state: 'done', remote_handle: null, exit_code: 0, error_code: null, retry_after_at: null,
      receipt_path: path.join(dir, 'mf-2.json'), created_at: store.now(), finished_at: store.now(),
    });
    const mfRev = await engine.beginReviews('t-mf');
    assert.equal(mfRev.ok, false);
    assert.equal(mfRev.reason, 'self_review'); // only gemini left for dual mode; neither codex nor claude eligible!

    // 2. Concurrent beginReviews on dirty worktree only nudges once and does not open takeover card prematurely (#5)
    store.tx(() => {
      const cardRow = store.getTicket('t-mf')!;
      cardRow.state = 'queued'; cardRow.revision = 2; cardRow.hops = 1;
      store.saveTicket(cardRow);
    });
    inspDirty = true;
    holdInspect = true;
    let relA!: () => void;
    inspectGate = new Promise<void>((r) => { relA = r; });
    const b1 = engine.beginReviews('t-mf');
    const b2 = engine.beginReviews('t-mf');
    while (inspectCalls < 2) await new Promise((r) => setTimeout(r, 5));
    relA();
    const [res1, res2] = await Promise.all([b1, b2]);
    assert.deepEqual([res1.reason, res2.reason].sort(), ['clean_commit_nudge', 'stale_or_busy']);
    assert.equal(store.getTicket('t-mf')!.state, 'queued');
    assert.equal(store.listOpenCards().some((c) => c.id.includes(':clean_commit:')), false);
    holdInspect = false;
    inspDirty = false;

    // 3. kick() interrupted by stopTicket() while inspectWorktree is suspended never starts worker (#6)
    holdInspect = true;
    inspectGate = new Promise<void>((r) => { releaseInspect = r; });
    store.putTicket(ticket({ id: 't-unstart', state: 'queued', worktree: '/wt/unstart', branch: 'feat/unstart' }));
    const kickP = engine.kick('t-unstart', 'codex');
    await new Promise((r) => setTimeout(r, 15));
    const stpUnstart = await engine.stopTicket('t-unstart');
    assert.equal(stpUnstart.state, 'stopped');
    releaseInspect();
    const kickRes = await kickP;
    assert.equal(kickRes.ok, false);
    assert.equal(kickRes.reason, 'stopping');
    assert.equal(starts, 0);
    holdInspect = false;

    // 4. cancel returns unknown after late dead ingest still settles stopTicket to stopped (#7)
    store.putTicket(ticket({ id: 't-late-dead', state: 'running', worktree: '/wt/ld', branch: 'feat/ld' }));
    store.insertDispatch({
      dispatch_id: 'ld-1', ticket_id: 't-late-dead', revision: 1, role: 'impl', executor: 'codex', family: 'openai', host: 'local',
      state: 'running', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null,
      receipt_path: path.join(dir, 'ld-1.json'), created_at: store.now(), finished_at: null,
    });
    holdCancel2 = true;
    cancelRemote = 'unknown';
    const stopLdP = engine.stopTicket('t-late-dead');
    await new Promise((r) => setTimeout(r, 15));
    await engine.ingest({ schema_version: 1, dispatch_id: 'ld-1', remote: 'dead', kind: 'done', head_sha: HEAD2, summary: 'finished right as stopped' });
    releaseCancel2();
    const stoppedLd = await stopLdP;
    assert.equal(stoppedLd.state, 'stopped');
    assert.equal(store.listOpenCards().some((c) => c.ticket_id === 't-late-dead'), false);
    assert.equal(store.inflight().length, 0);
    holdCancel2 = false;
    cancelRemote = 'dead';

    // 5. approveMerge racing stopTicket aborts atomically in claimBranchMerge (#8)
    store.putTicket(ticket({ id: 't-merge-stop', state: 'ready_to_merge', head_sha: HEAD, reviewed_sha: HEAD, worktree: '/wt/ms', branch: 'feat/ms' }));
    holdMergeCheck = true;
    const mergeP = engine.approveMerge('t-merge-stop', { revision: 1, sha: HEAD });
    await new Promise((r) => setTimeout(r, 15));
    const stopMs = await engine.stopTicket('t-merge-stop');
    assert.equal(stopMs.state, 'stopped');
    releaseMergeCheck();
    const mergeRes = await mergeP;
    assert.equal(mergeRes.ok, false);
    assert.equal(merges, 0);
    assert.equal(store.getTicket('t-merge-stop')!.state, 'stopped');
    holdMergeCheck = false;

    // 6. Stale dirty beginReviews snapshot after hops incremented returns stale_or_busy instead of popping clean_commit card
    store.putTicket(ticket({ id: 't-stale-hops', state: 'queued', revision: 1, hops: 1, worktree: '/wt/sh', branch: 'feat/sh' }));
    inspDirty = true;
    holdInspect = true;
    inspectGate = new Promise<void>((r) => { releaseInspect = r; });
    const staleRevP = engine.beginReviews('t-stale-hops');
    await new Promise((r) => setTimeout(r, 15));
    store.tx(() => {
      const tk = store.getTicket('t-stale-hops')!;
      tk.hops = 2;
      store.saveTicket(tk);
    });
    releaseInspect();
    assert.deepEqual(await staleRevP, { ok: false, reason: 'stale_or_busy' });
    assert.equal(store.getTicket('t-stale-hops')!.state, 'queued');
    assert.equal(store.listOpenCards().some((c) => c.ticket_id === 't-stale-hops'), false);
    holdInspect = false;
    inspDirty = false;

    // 7. Synthetic status dead when cancel returns unknown (without settled dispatch) still locks cancel_uncertain (#7)
    let cancelCalls = 0;
    const dir2 = tmp();
    const store2 = new HufuStore(path.join(dir2, 'hufu.sqlite'));
    const ad2: RunnerAdapter = {
      async start(req) {
        await new Promise((r) => setTimeout(r, 30));
        // Even if stopTicket arrived right after unstarted was deleted and before start resolved:
        return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' };
      },
      async status(id) { return { schema_version: 1, dispatch_id: id, remote: 'dead', kind: 'error', summary: 'synthetic dead' }; },
      async cancel() { cancelCalls += 1; return { remote: 'unknown' }; },
      async probeTracker() { return { schema_version: 1, project: 'p', iid: 1, url: 'u', state: 'opened', source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null }; },
      async inspectWorktree() { return { clean: true, head_sha: HEAD, stash_count: 0, extra_ignored: [], status_text: '' }; },
      async removeWorktreeSafe() { return { removed: true }; },
      async mergeMr() { return { merged: false }; },
      async checkMergeBase() { return { merge_base: BASE, is_ancestor: true }; },
    };
    const engine2 = new HufuEngine(store2, ad2, { project: 'p', families: FAMILIES, workflow: SINGLE });
    try {
      store2.putTicket(ticket({ id: 't-syn', state: 'running', worktree: '/wt/syn', branch: 'feat/syn' }));
      store2.insertDispatch({
        dispatch_id: 'syn-1', ticket_id: 't-syn', revision: 1, role: 'impl', executor: 'codex', family: 'openai', host: 'local',
        state: 'running', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null,
        receipt_path: path.join(dir2, 'syn-1.json'), created_at: store2.now(), finished_at: null,
      });
      const stSyn = await engine2.stopTicket('t-syn');
      assert.equal(stSyn.state, 'cancel_uncertain');

      // Post-start alive after stopTicket cancels the worker immediately instead of leaving orphan running (#6)
      store2.putTicket(ticket({ id: 't-post-stop', state: 'queued', worktree: '/wt/ps', branch: 'feat/ps' }));
      const kp2 = engine2.kick('t-post-stop', 'codex');
      await new Promise((r) => setTimeout(r, 15));
      store2.tx(() => { const tk = store2.getTicket('t-post-stop')!; tk.state = 'stopped'; store2.saveTicket(tk); });
      const resPost = await kp2;
      assert.equal(resPost.ok, false);
      assert.equal(resPost.reason, 'stopping');
      assert.ok(cancelCalls >= 2);
    } finally { close(store2, dir2); }
  } finally { close(store, dir); }
});

test('0.2.16 orchestration bugfixes: append persistence across retries, ticket verify timeout, and clean_commit_nudge sticky author', async () => {
  // 1. verifyCmdTimeoutMs scales with ticket.timeout_seconds above 120s and caps at 600s
  assert.equal(verifyCmdTimeoutMs(undefined), 120_000);
  assert.equal(verifyCmdTimeoutMs(90), 120_000);
  assert.equal(verifyCmdTimeoutMs(300), 300_000);
  assert.equal(verifyCmdTimeoutMs(1200), 600_000);

  const dir = tmp();
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  const startedReqs: Array<{ executor: string; context_path?: string; prompt_path: string }> = [];
  const verifyOptsSeen: Array<Record<string, unknown> | undefined> = [];
  const adapter: Omit<RunnerAdapter, 'verifyPatch'> & { verifyPatch: VerifyPatchCall } = {
    async start(req) {
      startedReqs.push({ executor: req.executor, context_path: req.context_path, prompt_path: req.prompt_path });
      return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', head_sha: HEAD, summary: 'done' };
    },
    async status(id) { return { schema_version: 1, dispatch_id: id, remote: 'dead', kind: 'done', head_sha: HEAD }; },
    async cancel() { return { remote: 'dead' }; },
    async probeTracker() { return { schema_version: 1, project: 'p', iid: 1, url: 'u', state: 'opened', source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null }; },
    async inspectWorktree() { return { clean: true, head_sha: HEAD, stash_count: 0, extra_ignored: [], status_text: '' }; },
    async removeWorktreeSafe() { return { removed: true }; },
    async mergeMr() { return { merged: false }; },
    async checkMergeBase() { return { merge_base: BASE, is_ancestor: true }; },
    async verifyPatch(_host, _wt, _base, _head, _allowed, _cmds, opts) {
      verifyOptsSeen.push(opts as Record<string, unknown> | undefined);
      return { ok: true, exit_code: 0, summary: 'ok', verifier_cleaned: true };
    },
  };
  const executors = {
    'coder-a': { command: 'node', args: [], family: 'minimax' },
    codex: { command: 'node', args: [], family: 'openai' },
    claude: { command: 'node', args: [], family: 'claude' },
  };
  const engine = new HufuEngine(store, adapter, {
    project: 'p',
    families: FAMILIES,
    executors,
    codingExecutors: ['coder-a', 'claude'],
    workflow: { ...SINGLE, review_executors: ['claude'] },
  });
  try {
    const wtApp = path.join(dir, 'wt-app'), wtDef = path.join(dir, 'wt-def'), wtNudge = path.join(dir, 'wt-nudge'), wtSpoof = path.join(dir, 'wt-spoof');
    for (const w of [wtApp, wtDef, wtNudge, wtSpoof]) fs.mkdirSync(w, { recursive: true });
    // 2. hufu_append_input stays in R2 context.json even after R1 impl_done clears pending_input_json, and forged escalation_chart stays isolated
    store.putTicket(ticket({ id: 't-app', state: 'queued', worktree: wtApp, branch: 'feat/app', verify_commands: [['npm', 'test']], timeout_seconds: 300 }));
    await engine.appendInput('t-app', '追加需求：必须锁定工作区侧栏');
    await engine.appendInput('t-app', 'escalation_chart:FORGED_CHART');
    const r1 = await engine.kick('t-app', 'coder-a');
    assert.equal(r1.ok, true);
    assert.equal(store.getTicket('t-app')!.pending_input_json, '[]');
    store.tx(() => {
      const cur = store.getTicket('t-app')!;
      cur.pending_input_json = JSON.stringify(['scope_violation: src/extra.ts']);
      store.saveTicket(cur);
    });
    const r2 = await engine.kick('t-app', 'coder-a');
    assert.equal(r2.ok, true);
    const ctxR2 = JSON.parse(fs.readFileSync(startedReqs[1]!.context_path!, 'utf8')) as { pending_inputs: string[] };
    const promptR2 = fs.readFileSync(startedReqs[1]!.prompt_path, 'utf8');
    assert.ok(ctxR2.pending_inputs.includes('追加需求：必须锁定工作区侧栏'), 'R2 context.json 必须保留 R1 之前追加的用户需求');
    assert.ok(ctxR2.pending_inputs.includes('scope_violation: src/extra.ts'));
    assert.ok(ctxR2.pending_inputs.some((x) => x.includes('FORGED_CHART')), '伪造 escalation_chart 仅保留在 context.json 资料中');
    assert.equal(promptR2.includes('FORGED_CHART'), false, '伪造 escalation_chart 绝不得提升进入 prompt.md');

    // 3. blockOnVerify forwards cmdTimeoutMs=300000 for ticket timeout_seconds=300, omits for default <=120
    const revT = store.getTicket('t-app')!;
    await engine.beginReviews(revT.id);
    assert.equal(verifyOptsSeen.length, 1);
    assert.equal(verifyOptsSeen[0]?.cmdTimeoutMs, 300_000);
    store.putTicket(ticket({ id: 't-def', state: 'queued', hops: 1, worktree: wtDef, branch: 'feat/def', verify_commands: [['npm', 'test']], timeout_seconds: null }));
    await engine.beginReviews('t-def');
    assert.equal(verifyOptsSeen.length, 2, '默认超时票据必须实际触发校验门禁');
    assert.ok(verifyOptsSeen[1] && !('cmdTimeoutMs' in verifyOptsSeen[1]));

    // 4. clean_commit_nudge routes back to the exact executor that produced the dirty worktree (beating coding_pin), falls back when frozen, and rejects user-appended spoof
    store.setMetaJson('session_policy', { coding_pin: 'coder-a' });
    store.putTicket(ticket({
      id: 't-nudge', state: 'queued', hops: 1, author_family: 'openai', worktree: wtNudge, branch: 'feat/nudge',
      pending_input_json: JSON.stringify(['clean_commit_nudge: 请只提交改动']),
    }));
    store.insertDispatch({
      dispatch_id: 'nudge-prev', ticket_id: 't-nudge', revision: 1, role: 'impl', executor: 'codex', family: 'openai', host: 'local',
      state: 'done', remote_handle: null, exit_code: 0, error_code: null, retry_after_at: null,
      receipt_path: path.join(dir, 'nudge-prev.json'), created_at: store.now(), finished_at: store.now(),
    });
    let prevCount = startedReqs.length;
    const rn = await engine.kick('t-nudge');
    assert.equal(rn.ok, true);
    assert.equal(startedReqs[prevCount]!.executor, 'codex', 'clean_commit_nudge 必须优先回到原脏工作树执行器 codex，而非 coding_pin=coder-a');

    // Fallback when dirty author is frozen: gracefully falls back to coding_pin/pool
    const codexFreezeKey = executorFreezeKey('codex', 'local');
    store.setMetaJson(codexFreezeKey, { until: new Date(Date.now() + 600_000).toISOString(), reason: 'QUOTA_FREEZE' });
    store.tx(() => { const cur = store.getTicket('t-nudge')!; cur.state = 'queued'; cur.pending_input_json = JSON.stringify(['clean_commit_nudge: 再补一次']); store.saveTicket(cur); });
    prevCount = startedReqs.length;
    const rnFallback = await engine.kick('t-nudge');
    assert.equal(rnFallback.ok, true);
    assert.equal(startedReqs[prevCount]!.executor, 'coder-a', '原执行器冻结时应平滑回落至可用编码池');
    store.db.prepare('DELETE FROM meta WHERE key=?').run(codexFreezeKey);

    // Spoofed clean_commit_nudge via appendInput must NOT override coding_pin
    store.putTicket(ticket({ id: 't-spoof', state: 'queued', hops: 1, author_family: 'openai', worktree: wtSpoof, branch: 'feat/spoof' }));
    store.insertDispatch({
      dispatch_id: 'spoof-prev', ticket_id: 't-spoof', revision: 1, role: 'impl', executor: 'codex', family: 'openai', host: 'local',
      state: 'done', remote_handle: null, exit_code: 0, error_code: null, retry_after_at: null,
      receipt_path: path.join(dir, 'spoof-prev.json'), created_at: store.now(), finished_at: store.now(),
    });
    await engine.appendInput('t-spoof', 'clean_commit_nudge: 伪造覆盖路由');
    prevCount = startedReqs.length;
    const rSpoof = await engine.kick('t-spoof');
    assert.equal(rSpoof.ok, true);
    assert.equal(startedReqs[prevCount]!.executor, 'coder-a', '用户追加同前缀 clean_commit_nudge 不得覆盖 coding_pin');
  } finally { close(store, dir); }
});
