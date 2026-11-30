import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { HufuEngine, extractReviewSeverity } from '../src/engine.ts';
import { redactCommandArgv, redactTicketForView } from '../src/env.ts';
import { HufuStore } from '../src/store.ts';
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

test('in-scope diff, missing worktree, non-git dir, and remote host do not block review', async () => {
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

    store.putTicket(ticket({
      id: 'far', host: 'remote-box', worktree: repo.wt, base_sha: repo.base, branch: 'feat/far',
      allowed_files: ['src/ok.ts'], verify_commands: [[process.execPath, '-e', 'process.exit(1)']],
    }));
    const far = await engine.beginReviews('far');
    assert.equal(far.ok, true);
    assert.equal(store.getTicket('far')!.state, 'reviewing');
    assert.equal(store.why('far').some((e) => e.event_type === 'scope_violation' || e.event_type === 'verify_failed'), false);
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

    store.putTicket(ticket({ id: 'sh', worktree: box, verify_commands: [['node -e process.exit(0)']] }));
    const shelled = await engine.beginReviews('sh');
    assert.equal(shelled.reason, 'verify_failed');
    assert.equal(store.getTicket('sh')!.state, 'queued');

    store.putTicket(ticket({ id: 'okv', worktree: box, review_group: 'billing', verify_commands: [[process.execPath, '-e', 'process.exit(0)']] }));
    const ok = await engine.beginReviews('okv');
    assert.equal(ok.ok, true);
    assert.equal(store.getTicket('okv')!.state, 'reviewing');
    assert.ok(ad.starts >= 1);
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
    assert.match(cap!.body, /retry_review/);
    assert.match(cap!.body, /\bstop\b/);
    assert.equal(cap!.body.includes(TOKEN), false);
    assert.match(cap!.body, /REDACTED_SECRET/);
    assert.deepEqual(JSON.parse(cap!.options_json ?? '[]'), ['approve_override', 'retry_review', 'stop']);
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
