import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createAdapter } from '../src/adapter.ts';
import { loadConfig } from '../src/config.ts';
import { HufuEngine } from '../src/engine.ts';
import { decideCardAction } from '../src/mcp-cards.ts';
import { implDispatchArmed, reviewTriggerReady, syncInflight } from '../src/mcp-reconcile.ts';
import { openCtx } from '../src/mcp-snapshot.ts';
import { runSshOp, type SshExecFn } from '../src/ssh-runner.ts';
import { discoverSharedDepPaths, isVerifyInfraFailure, linkSharedDepPaths, unlinkSharedDepPaths } from '../src/shared-deps.ts';
import { HufuStore } from '../src/store.ts';
import type { HufuConfig, TicketRecord, WorkflowConfig } from '../src/types.ts';

const FAMILIES: Record<string, string> = { 'coder-a': 'minimax', codex: 'openai', claude: 'claude', gemini: 'gemini' };
const SINGLE: WorkflowConfig = { review_mode: 'single', review_executors: ['codex'], auto_detect_skills: false, enabled_skills: [], extra_instructions: [] };
const capsuleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-capsules-'));
process.env.HUFU_CAPSULES_DIR = capsuleDir;

function cfg(): HufuConfig {
  return {
    schema_version: 1,
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    tracker: { kind: 'local', cli: 'auto', project: '', target_branch: 'main' },
    runner: { command: 'builtin', args: [], target_host: 'local', coding_executors: [], review_executors: [] },
    gc: { auto_delete: true, allowed_ignored_dirs: ['.venv', 'node_modules', 'dist', 'build', '.cache', '.coverage', '.eslintcache'] },
  };
}
function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'safe.directory=*', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], {
    cwd, encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'Hufu Test', GIT_AUTHOR_EMAIL: 'hufu-test@example.com', GIT_COMMITTER_NAME: 'Hufu Test', GIT_COMMITTER_EMAIL: 'hufu-test@example.com', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}
function gitOk(cwd: string, args: string[]): boolean {
  try { git(cwd, args); return true; } catch { return false; }
}
function isLink(target: string): boolean {
  let st: fs.Stats;
  try { st = fs.lstatSync(target); } catch { return false; }
  if (st.isSymbolicLink()) return true;
  if (process.platform !== 'win32' || !st.isDirectory()) return false;
  try { fs.readlinkSync(target); return true; } catch { return false; }
}
function ticket(p: Partial<TicketRecord>): TicketRecord {
  return {
    id: 't1', title: 'shared deps', state: 'queued', revision: 1, host: 'local', worktree: '/wt/none',
    branch: 'feat/deps', target_branch: 'main', base_sha: 'a'.repeat(40), head_sha: null, reviewed_sha: null,
    author_family: 'coder-a', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: '2026-01-01T00:00:00.000Z', ...p,
  };
}
function makeMono(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-monodep-')));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.venv/\n');
  for (const rel of ['apps/backend/README.md', 'apps/web/README.md', 'packages/ui/README.md', 'services/group/api/README.md', 'src/a.ts']) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), rel.endsWith('.ts') ? 'export const a = 1;\n' : 'base\n');
  }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'base']);
  const base = git(repo, ['rev-parse', 'HEAD']);
  const writeDep = (rel: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), body);
  };
  writeDep('apps/backend/.venv/pyvenv.cfg', 'home = py\n');
  writeDep('apps/web/node_modules/pkg/keep.txt', 'web\n');
  writeDep('packages/ui/node_modules/pkg/keep.txt', 'ui\n');
  writeDep('services/group/api/.venv/pyvenv.cfg', 'deep\n');
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 2;\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'head']);
  const head = git(repo, ['rev-parse', 'HEAD']);
  const store = new HufuStore(path.join(root, 'hufu.sqlite'));
  t.after(() => {
    store.db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, repo, base, head, store };
}
const SENTINELS = ['apps/backend/.venv/pyvenv.cfg', 'apps/web/node_modules/pkg/keep.txt', 'packages/ui/node_modules/pkg/keep.txt', 'services/group/api/.venv/pyvenv.cfg'];
const sentinelCmd = [process.execPath, '-e', `const fs=require('node:fs'); for (const rel of ${JSON.stringify(SENTINELS)}) { if (!fs.existsSync(rel)) { process.stderr.write('missing '+rel); process.exit(2); } }`];

test('isVerifyInfraFailure matches a missing toolchain and ignores user-code errors', () => {
  assert.equal(fs.readFileSync(new URL('../src/shared-deps.ts', import.meta.url), 'utf8').includes('node:sqlite'), false);
  assert.equal(isVerifyInfraFailure('vitest: not found\n', 1), true);
  assert.equal(isVerifyInfraFailure('Failed to spawn: pytest\n', 1), true);
  assert.equal(isVerifyInfraFailure('spawn vitest ENOENT\n', 1), true);
  assert.equal(isVerifyInfraFailure('/bin/dash: 1: vitest: not found\n', 1), true);
  assert.equal(isVerifyInfraFailure('ENOENT: process could not be started\n', null), true);
  assert.equal(isVerifyInfraFailure('Error: ENOENT: no such file or directory, open /tmp/x\n', 1), false);
  assert.equal(isVerifyInfraFailure('expected 200, received 404: not found\n', 1), false);
  assert.equal(isVerifyInfraFailure('Error: user: not found\n', 1), false);
  assert.equal(isVerifyInfraFailure('user: not found\n', 1), false);
  assert.equal(isVerifyInfraFailure('sh: pytest: command not found\n', 1), true);
  assert.equal(isVerifyInfraFailure("Command 'vitest' not found\n", 1), true);
  assert.equal(isVerifyInfraFailure("'vitest' is not recognized as an internal or external command\n", 1), true);
  assert.equal(isVerifyInfraFailure('ModuleNotFoundError: No module named pkg\n', 127), true);
  assert.equal(isVerifyInfraFailure('exit 127\n', 1), true);
  assert.equal(isVerifyInfraFailure('ModuleNotFoundError: No module named pkg\n', 1), false);
  assert.equal(isVerifyInfraFailure('ImportError: cannot import name App\n', 1), false);
  assert.equal(isVerifyInfraFailure('AssertionError: expected 1 to equal 2\n', 1), false);
  assert.equal(isVerifyInfraFailure('AssertionError: expected stderr to contain "command not found"\n', 1), false);
  assert.equal(isVerifyInfraFailure('AssertionError: expected spawn ENOENT\n', 1), false);
  assert.equal(isVerifyInfraFailure('src/a.ts(1,1): error TS2322: Type number is not assignable\n', 1), false);
});

test('isVerifyInfraFailure identifies offline uv and verify timeouts without swallowing code failures', () => {
  const messages = [
    'error: No virtual environment found; run `uv venv` to create one',
    'error: Failed to inspect Python interpreter from virtual environment',
    'error: Virtual environment at: .venv does not exist',
    'error: Failed to download python; network access is disabled in offline mode',
    'verify_patch: verify command timed out after 120000ms',
    'verify_patch: verify budget exhausted',
  ];
  for (const message of messages) assert.equal(isVerifyInfraFailure(message, 1), true, message);
  for (const error of ['ModuleNotFoundError', 'ImportError', 'AssertionError', 'error TS2322']) {
    for (const message of messages) assert.equal(isVerifyInfraFailure(`${error}: ${message}`, 1), false, error);
  }
  assert.equal(isVerifyInfraFailure('error: Failed to download python\nOffline mode selected', 1), false);
});

test('zero-config discovery links nested deps and the clean room leaves no junction', async (t) => {
  const { root, repo, base, head } = makeMono(t);
  const outside = path.join(root, 'outside-deps');
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(repo, 'apps', 'external'));
  fs.symlinkSync(outside, path.join(repo, 'apps', 'external', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const auto = discoverSharedDepPaths(repo);
  for (const rel of ['apps/backend/.venv', 'apps/web/node_modules', 'packages/ui/node_modules']) assert.ok(auto.includes(rel), rel);
  assert.equal(auto.includes('apps/external/node_modules'), false);
  assert.equal(discoverSharedDepPaths(repo, ['apps/external/node_modules']).includes('apps/external/node_modules'), false);
  const manualWt = path.join(root, 'manual-wt');
  fs.mkdirSync(path.join(manualWt, 'apps', 'external'), { recursive: true });
  assert.deepEqual(await linkSharedDepPaths(repo, manualWt, ['apps/external/node_modules'], async () => true, async () => {}), []);
  assert.equal(auto.includes('services/group/api/.venv'), false);
  const merged = discoverSharedDepPaths(repo, ['services/group/api/.venv', '../outside', path.resolve(repo, 'apps'), '.git/objects', 'apps//web', '', 'apps/missing/node_modules']);
  assert.ok(merged.includes('services/group/api/.venv'));
  assert.equal(merged.some((rel) => rel.split('/').includes('..') || rel.includes('.git')), false);
  assert.equal(merged.includes('apps/missing/node_modules'), false);

  const baseCfg = cfg();
  const adapter = createAdapter({
    ...baseCfg,
    runner: { ...baseCfg.runner, shared_dep_paths: ['services/group/api/.venv', '../outside', 'C:/Windows'] },
  }, { repoDir: repo });
  const feat = path.join(root, 'feat');
  const made = await adapter.ensureWorktree!('local', feat, 'feat/deps', base);
  assert.equal(made.ok, true, made.error);
  for (const rel of ['apps/backend/.venv', 'apps/web/node_modules', 'packages/ui/node_modules', 'services/group/api/.venv']) {
    assert.equal(isLink(path.join(feat, rel)), true, rel);
    assert.equal(gitOk(feat, ['check-ignore', '-q', '--', rel]), true, rel);
  }
  assert.equal(git(feat, ['status', '--porcelain']), '');
  assert.equal(isLink(path.join(repo, 'apps/backend/.venv')), false);

  const replay = await adapter.verifyPatch!('local', repo, base, head, ['src/a.ts'], [sentinelCmd]);
  assert.equal(replay?.ok, true, JSON.stringify(replay));
  assert.equal(replay && 'verifier_cleaned' in replay ? replay.verifier_cleaned : false, true);
  assert.equal(git(repo, ['worktree', 'list', '--porcelain']).includes('hufu-verify'), false);
  for (const rel of SENTINELS) assert.equal(fs.readFileSync(path.join(repo, rel), 'utf8').length > 0, true);
  assert.equal(isLink(path.join(repo, 'apps/web/node_modules')), false);
  unlinkSharedDepPaths(feat, merged);
  for (const rel of ['apps/backend/.venv', 'apps/web/node_modules', 'packages/ui/node_modules', 'services/group/api/.venv']) {
    assert.equal(fs.existsSync(path.join(feat, rel)), false, rel);
  }
  assert.equal(fs.existsSync(path.join(repo, 'apps/web/node_modules/pkg/keep.txt')), true);
  git(repo, ['worktree', 'remove', '--force', feat]);
});

test('verify infra parks on the first miss and retry_verify reenters review', async (t) => {
  const { root, repo, base, head, store } = makeMono(t);
  const baseCfg = cfg();
  const adapter = createAdapter({ ...baseCfg, runner: { ...baseCfg.runner, shared_dep_paths: ['services/group/api/.venv'] } }, { repoDir: repo });
  const engine = new HufuEngine(store, adapter, { project: 'p', families: FAMILIES, workflow: SINGLE });
  const ctx = { store, engine } as Parameters<typeof reviewTriggerReady>[0];
  const cases = [
    ['T-VITEST', 'vitest: not found', 127],
    ['T-PYTEST', 'Failed to spawn: pytest', 1],
    ['T-ENOENT', 'spawn vitest ENOENT', 1],
    ['T-EXIT', 'exit 127', 127],
    ['T-UV', 'error: No virtual environment found; run `uv venv` to create one', 1],
    ['T-VERIFY-TIMEOUT', 'verify_patch: verify command timed out', 1],
  ] as const;
  for (const [id, text, code] of cases) {
    const wt = path.join(root, id);
    git(repo, ['worktree', 'add', '-b', `feat/${id}`, wt, 'HEAD']);
    store.putTicket(ticket({ id, worktree: wt, base_sha: base, branch: `feat/${id}`, allowed_files: ['src/a.ts'], verify_commands: [[process.execPath, '-e', `process.stderr.write(${JSON.stringify(text + '\n')}); process.exit(${code})`]] }));
    const hops = store.getTicket(id)!.hops;
    const begun = await engine.beginReviews(id);
    assert.equal(begun.reason, 'verify_failed', id);
    const cur = store.getTicket(id)!;
    assert.equal(cur.state, 'waiting_human', id);
    assert.equal(cur.hops, hops, id);
    assert.equal(cur.pending_input_json.includes('verify_failed:'), false, id);
    const card = store.db.prepare('SELECT title, options_json, decision FROM cards WHERE id=?').get(`card:${id}:verify_infra:1`) as { title: string; options_json: string; decision: string | null };
    assert.equal(card.title, '校验环境异常（非代码错误）');
    assert.deepEqual(JSON.parse(card.options_json), ['retry_verify', 'retry_impl', 'stop']);
    assert.equal(card.decision, null);
    assert.equal(store.why(id).some((e) => e.event_type === 'verify_infra'), true, id);
    assert.equal(store.why(id).some((e) => e.event_type === 'verify_failed'), false, id);
    assert.equal(Number((store.db.prepare(`SELECT COUNT(*) c FROM dispatches WHERE ticket_id=? AND role='impl'`).get(id) as { c: number }).c), 0);
    assert.equal(implDispatchArmed(ctx, cur), false, id);
  }
  const codeWt = path.join(root, 'T-MOD');
  git(repo, ['worktree', 'add', '-b', 'feat/T-MOD', codeWt, 'HEAD']);
  store.putTicket(ticket({ id: 'T-MOD', worktree: codeWt, base_sha: base, branch: 'feat/T-MOD', allowed_files: ['src/a.ts'], verify_commands: [[process.execPath, '-e', 'process.stderr.write("ModuleNotFoundError: No module named pkg\\n"); process.exit(1)']] }));
  assert.equal((await engine.beginReviews('T-MOD')).reason, 'verify_failed');
  const mod = store.getTicket('T-MOD')!;
  assert.equal(mod.state, 'queued');
  assert.match(mod.pending_input_json, /verify_failed:/);
  assert.equal(store.why('T-MOD').some((e) => e.event_type === 'verify_failed'), true);
  assert.equal(store.db.prepare('SELECT 1 x FROM cards WHERE id=?').get('card:T-MOD:verify_infra:1'), undefined);

  const retried = decideCardAction(store, 'card:T-VITEST:verify_infra:1', 'retry_verify');
  assert.equal(retried.ok, true, retried.err);
  const again = store.getTicket('T-VITEST')!;
  assert.equal(again.state, 'queued');
  assert.equal(again.revision, 2);
  assert.equal(again.hops, 1);
  assert.equal(again.pending_input_json.includes('verify_failed:'), false);
  assert.equal(store.why('T-VITEST').some((e) => e.event_type === 'retry_verify'), true);
  assert.equal(reviewTriggerReady(ctx, again), true);
  assert.equal(implDispatchArmed(ctx, again), false);

  assert.equal(decideCardAction(store, 'card:T-PYTEST:verify_infra:1', 'retry_impl').ok, true);
  const impl = store.getTicket('T-PYTEST')!;
  assert.equal(impl.state, 'queued');
  assert.equal(impl.hops, 1);
  assert.match(impl.pending_input_json, /verify_failed:/);
  assert.equal(store.why('T-PYTEST').some((e) => e.event_type === 'retry_impl'), true);
  assert.equal(reviewTriggerReady(ctx, impl), false);
  assert.equal(implDispatchArmed(ctx, impl), true);

  assert.equal(decideCardAction(store, 'card:T-ENOENT:verify_infra:1', 'stop').ok, true);
  assert.equal(store.getTicket('T-ENOENT')!.state, 'stopped');
  assert.equal(head.length, 40);
});

test('retry_verify survives review-group waits and never dispatches implementation', async (t) => {
  const { root, repo } = makeMono(t);
  const c = openCtx(repo, 'test');
  try {
    c.store.putTicket(ticket({ id: 'T-RETRY', state: 'waiting_human', worktree: path.join(root, 'retry-wt'), review_group: 'serial' }));
    c.store.putCard({ id: 'card:T-RETRY:verify_infra:1', ticket_id: 'T-RETRY', expected_revision: 1, kind: 'ask', title: '校验环境异常（非代码错误）', body: 'vitest: not found', options_json: JSON.stringify(['retry_verify', 'retry_impl', 'stop']), decision: null, decided_at: null });
    c.store.putTicket(ticket({ id: 'T-PEER', state: 'launching', hops: 0, worktree: path.join(root, 'peer-wt'), review_group: 'serial' }));
    assert.equal(decideCardAction(c.store, 'card:T-RETRY:verify_infra:1', 'retry_verify').ok, true);
    let kicks = 0, reviews = 0;
    t.mock.method(c.engine, 'kick', async () => { kicks += 1; return { ok: true }; });
    t.mock.method(c.engine, 'beginReviews', async () => { reviews += 1; return { ok: true }; });
    await syncInflight(c);
    assert.ok(c.store.why('T-RETRY').some((e) => e.event_type === 'review_group_wait'));
    assert.equal(kicks, 0);
    assert.equal(reviews, 0);
    c.store.audit('T-RETRY', 'review_group_chain_wait', 'serial', null, { rev: 2 });
    const waiting = c.store.getTicket('T-RETRY')!;
    assert.equal(reviewTriggerReady(c, waiting), true);
    assert.equal(implDispatchArmed(c, waiting), false);
    const peer = c.store.getTicket('T-PEER')!;
    peer.state = 'merged';
    c.store.saveTicket(peer);
    await syncInflight(c);
    assert.equal(kicks, 0, 'group wait must not turn retry_verify into coding');
    assert.equal(reviews, 1, 'the released ticket must reenter review');
  } finally { c.stale = true; c.store.db.close(); }
});

test('ssh verify and ensure-worktree forward merged shared_dep_paths', async () => {
  const stub = path.join(process.cwd(), 'dist', 'remote-worker.mjs');
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  if (!fs.existsSync(stub)) fs.writeFileSync(stub, 'export {};\n');
  const seen: string[] = [];
  const exec: SshExecFn = async (_bin, _args, opts) => { seen.push(opts.stdinText ?? ''); return { code: 0, stdout: '{}', stderr: '' }; };
  const env = {
    sshHosts: { box: { ssh_host: 'box.example', repo_dir: '/repo', shared_dep_paths: ['apps/web/node_modules', '../x'] } },
    sharedDepPaths: ['packages/ui/node_modules', 'apps/web/node_modules'],
  };
  await runSshOp('verify-patch', { host: 'box' }, env, exec);
  await runSshOp('ensure-worktree', { host: 'box' }, env, exec);
  await runSshOp('status', { host: 'box', dispatch_id: 'd1' }, env, exec);
  const hostCfg = (raw: string) => (JSON.parse(raw) as { host_cfg: { shared_dep_paths?: string[] } }).host_cfg;
  assert.deepEqual(hostCfg(seen[0]!).shared_dep_paths, ['packages/ui/node_modules', 'apps/web/node_modules']);
  assert.deepEqual(hostCfg(seen[1]!).shared_dep_paths, ['packages/ui/node_modules', 'apps/web/node_modules']);
  assert.equal(hostCfg(seen[2]!).shared_dep_paths, undefined);
});

test('loadConfig drops absolute and parent shared_dep_paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-cfg-'));
  const file = path.join(dir, 'user.json');
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, runner: { shared_dep_paths: ['apps/web/node_modules', 'ok/dep', '../escape', '/etc/passwd', 'C:/Windows', 'apps//web', '.git/objects', ''] } }));
  const prev = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = file;
  try {
    assert.deepEqual(loadConfig(dir).runner.shared_dep_paths, ['apps/web/node_modules', 'ok/dep']);
    const ver = new HufuStore(path.join(dir, 'hufu.sqlite'));
    try { assert.equal((ver.db.prepare(`SELECT value FROM meta WHERE key='schema_version'`).get() as { value: string }).value, '5'); }
    finally { ver.db.close(); }
  } finally {
    if (prev === undefined) delete process.env.HUFU_USER_CONFIG;
    else process.env.HUFU_USER_CONFIG = prev;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
