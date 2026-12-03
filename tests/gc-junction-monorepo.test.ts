import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createAdapter } from '../src/adapter.ts';
import { HufuEngine } from '../src/engine.ts';
import { runGcPrune, syncInflight } from '../src/mcp-reconcile.ts';
import { openCtx } from '../src/mcp-snapshot.ts';
import { HufuStore } from '../src/store.ts';
import type { HufuConfig, TicketRecord } from '../src/types.ts';

process.env.HUFU_USER_CONFIG = path.join(os.tmpdir(), 'hufu-gc-self-heal-nonexistent-user-config.json');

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
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], {
    cwd, encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'Hufu Test', GIT_AUTHOR_EMAIL: 'hufu-test@example.com', GIT_COMMITTER_NAME: 'Hufu Test', GIT_COMMITTER_EMAIL: 'hufu-test@example.com', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}
function ticket(p: Partial<TicketRecord>): TicketRecord {
  return {
    id: 't-gc', title: 'gc self-heal', state: 'merged', revision: 1, host: 'local', worktree: '/wt/none', branch: 'feat/t',
    target_branch: 'main', base_sha: 'a'.repeat(40), head_sha: null, reviewed_sha: null, author_family: 'coder-a', mr_iid: null, mr_url: null,
    start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: '2026-01-01T00:00:00.000Z', ...p,
  };
}
/** 临时真 Git 仓：`feat/t` 已 `--no-ff` 合入 main；共享依赖与哨兵文件放在仓外，任何自愈都不得波及。库落在 `<git-common-dir>/hufu/`，与实盘同位。 */
function scenario(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-gc-heal-')));
  const repo = path.join(root, 'main'), deps = path.join(root, 'shared-deps'), sentinel = path.join(deps, 'node_modules', 'sentinel.txt');
  fs.mkdirSync(repo);
  git(repo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n.venv\n.coverage\n.eslintcache\ndist\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'base']);
  git(repo, ['checkout', '-b', 'feat/t']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'feature\n');
  git(repo, ['commit', '-am', 'feature']);
  const sha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', 'main']);
  git(repo, ['merge', '--no-ff', '-m', 'Merge branch feat/t', 'feat/t']);
  git(repo, ['checkout', '-b', 'feat/unmerged']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'unmerged\n');
  git(repo, ['commit', '-am', 'unmerged']);
  const unmerged = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', 'main']);
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, 'keep-me\n');
  // 与 resolveDbPath 的缺省落点同一布局：`<git-common-dir>/hufu/hufu.sqlite`。
  const dbPath = path.join(repo, '.git', 'hufu', 'hufu.sqlite');
  const store = new HufuStore(dbPath);
  // repoDir 指向一个不存在的目录：模拟引擎从早已删除的工作树里启动，逼 GC 自己另找有效的仓库目录。
  const staleRepoDir = path.join(root, 'vanished-worktree');
  const adapter = createAdapter(cfg(), { repoDir: staleRepoDir });
  const engine = new HufuEngine(store, adapter, { trackerKind: 'local', project: 'p' });
  t.after(() => {
    store.db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const seed = (id: string, worktree: string, reviewedSha: string, reason: string, branch = 'feat/t', host = 'local') => {
    store.putTicket(ticket({ id, host, worktree, branch, reviewed_sha: reviewedSha, head_sha: reviewedSha }));
    store.putGc({ ticket_id: id, host, worktree, branch, state: 'blocked', reason, attempts: 1, updated_at: store.now() });
    store.db.prepare(`INSERT INTO cards(id,ticket_id,expected_revision,kind,title,body,options_json,decision,decided_at) VALUES(?,?,?,?,?,?,?,?,?)`).run(`card:${id}:gc`, id, 1, 'gc_blocked', 'gc blocked', reason, '[]', null, null);
  };
  return { root, repo, deps, sentinel, store, adapter, engine, sha, unmerged, seed };
}

test('confirmed prune preserves a branch without merge SHA and detaches a missing worktree link shell', async (t) => {
  const { root, repo, deps, sentinel, store, sha, unmerged, seed } = scenario(t);
  const worktree = path.join(root, 'unmerged-worktree'), shell = path.join(root, 'leftover-links');
  git(repo, ['worktree', 'add', worktree, 'feat/unmerged']);
  fs.mkdirSync(shell);
  fs.symlinkSync(path.join(deps, 'node_modules'), path.join(shell, 'node_modules'), 'junction');
  seed('unknown-sha', worktree, unmerged, 'not_ancestor', 'feat/unmerged');
  const row = store.getTicket('unknown-sha')!;
  store.saveTicket({ ...row, head_sha: null, reviewed_sha: null });
  seed('links', shell, sha, 'missing_worktree');
  git(repo, ['branch', '-d', 'feat/t']);
  const c = openCtx(repo, '');
  try { await runGcPrune(c, { dry_run: false, confirm: true, prune_missing: true }, { mutated: false }); }
  finally { c.stale = true; c.store.db.close(); }
  assert.equal(fs.existsSync(worktree), true);
  assert.equal(git(repo, ['rev-parse', 'feat/unmerged']), unmerged);
  assert.equal(fs.existsSync(shell), false);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep-me\n');
  assert.equal(store.listGc().find((g) => g.ticket_id === 'unknown-sha')?.state, 'blocked');
  assert.deepEqual({ ...store.db.prepare('SELECT state, reason FROM gc_queue WHERE ticket_id=?').get('links') }, { state: 'done', reason: 'pruned_missing' });
  for (const id of ['unknown-sha', 'links']) assert.equal(store.getMetaJson(`gc_lock:${id}`), null);
});

test('monorepo ignored cache files and dirs under sub-directories pass the allow list', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-gc-mono-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = path.join(root, 'repo'), wt = path.join(root, 'wt');
  fs.mkdirSync(repo);
  git(repo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.coverage\n.eslintcache\n.custom-cache\ndist\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'init']);
  git(repo, ['worktree', 'add', '-b', 'feat/mono', wt]);
  for (const rel of ['.coverage', 'apps/backend/.coverage', 'apps/web/.eslintcache', 'apps/web/.custom-cache', 'apps/api/.coverage/part-0.dat']) {
    fs.mkdirSync(path.dirname(path.join(wt, rel)), { recursive: true });
    fs.writeFileSync(path.join(wt, rel), 'cache\n');
  }
  const baseCfg = cfg();
  const adapter = createAdapter({ ...baseCfg, gc: { ...baseCfg.gc, allowed_ignored_dirs: [...baseCfg.gc.allowed_ignored_dirs, '.custom-cache'], extra_allowed_ignored_dirs: ['.custom-cache'] } }, { repoDir: repo });
  const view = await adapter.inspectWorktree('local', wt);
  assert.equal(view.clean, true);
  assert.deepEqual(view.extra_ignored, []);

  // 同名的普通文件不在放行之列：根级与子目录下的 `dist` 文件照旧拦下。
  fs.writeFileSync(path.join(wt, 'dist'), 'release-notes\n');
  fs.mkdirSync(path.join(wt, 'ordinary'));
  fs.writeFileSync(path.join(wt, 'ordinary', 'dist'), 'notes\n');
  const flagged = await adapter.inspectWorktree('local', wt);
  assert.deepEqual([...flagged.extra_ignored].sort(), ['dist', 'ordinary/dist']);
  assert.deepEqual(await adapter.removeWorktreeSafe('local', wt, 'feat/mono'), { removed: false, error: 'blocked by worktree inspection' });
  for (const rel of ['dist', 'ordinary/dist']) fs.unlinkSync(path.join(wt, rel));
  assert.deepEqual(await adapter.removeWorktreeSafe('local', wt, 'feat/mono'), { removed: true });
  assert.equal(fs.existsSync(wt), false);
});

test('missing_worktree verifies ancestry from the git common dir of the store and self-heals', async (t) => {
  const { repo, root, store, engine, sha, unmerged, seed } = scenario(t);
  git(repo, ['branch', '-d', 'feat/t']);
  const gone = path.join(root, 'wt-gone');
  assert.equal(fs.existsSync(gone), false);
  seed('gone-merged', gone, sha, 'missing_worktree');
  seed('gone-unmerged', gone, unmerged, 'missing_worktree', 'feat/unmerged');

  const healed = await engine.gcWorktree('gone-merged', { worktree: gone });
  assert.equal(healed.state, 'done');
  assert.equal(healed.reason, 'self_healed_missing_worktree');
  assert.ok(store.why('gone-merged').some((e) => e.event_type === 'gc_self_healed'));
  assert.equal(store.listOpenCards().some((c) => c.ticket_id === 'gone-merged'), false);

  const parked = await engine.gcWorktree('gone-unmerged', { worktree: gone });
  assert.equal(parked.state, 'blocked');
  assert.equal(parked.reason, 'missing_worktree');
  git(repo, ['branch', '-D', 'feat/unmerged']);
  const deletedUnmerged = await engine.gcWorktree('gone-unmerged', { worktree: gone });
  assert.equal(deletedUnmerged.state, 'blocked');
  assert.equal(deletedUnmerged.reason, 'missing_worktree');
});

test('remote missing_worktree resolves refs and ancestry from the configured repo_dir', async (t) => {
  const { root, store, sha, sentinel, seed } = scenario(t);
  const gone = path.join(root, 'remote-wt-gone'), repoDir = '/srv/repo';
  const calls: Array<{ op: string; payload: Record<string, unknown> }> = [];
  const remote = createAdapter({
    ...cfg(),
    runner: { ...cfg().runner, ssh_hosts: { 'remote-box': { repo_dir: repoDir } } },
  }, {
    exec: async (_bin, args) => {
      const requestIndex = args.indexOf('--request'), op = args[requestIndex - 1] ?? '';
      const payload = JSON.parse(fs.readFileSync(args[requestIndex + 1]!, 'utf8')) as Record<string, unknown>;
      calls.push({ op, payload });
      if (op === 'inspect') return { code: 0, stdout: JSON.stringify({ clean: false, missing: true, head_sha: null, stash_count: -1, extra_ignored: [], status_text: 'missing worktree' }), stderr: '' };
      if (op === 'resolve-ref') return { code: 0, stdout: JSON.stringify({ sha: null }), stderr: '' };
      if (op === 'is-ancestor') return { code: 0, stdout: JSON.stringify({ is_ancestor: true }), stderr: '' };
      return { code: 1, stdout: '', stderr: `unexpected ${op}` };
    },
  });
  const engine = new HufuEngine(store, remote, { trackerKind: 'local', project: 'p' });
  seed('remote-gone', gone, sha, 'missing_worktree', 'feat/t', 'remote-box');

  const healed = await engine.gcWorktree('remote-gone', { worktree: gone });
  assert.equal(healed.state, 'done');
  assert.equal(healed.reason, 'self_healed_missing_worktree');
  for (const op of ['resolve-ref', 'is-ancestor']) {
    assert.equal(calls.find((call) => call.op === op)?.payload.worktree, repoDir);
  }
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep-me\n');
});

test('a leftover dependency-link shell is unlinked and cleaned once the merged branch and registration are gone', async (t) => {
  const { repo, root, deps, sentinel, store, engine, sha, seed } = scenario(t);
  const wt = path.join(root, 'wt-shell');
  git(repo, ['worktree', 'add', wt, 'feat/t']);
  fs.symlinkSync(path.join(deps, 'node_modules'), path.join(wt, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  // 复现实盘残壳：工作树文件与 `.git` 指针已被清走、登记被 prune、分支已删，只剩共享依赖链接。
  for (const ent of fs.readdirSync(wt)) if (ent !== 'node_modules') fs.rmSync(path.join(wt, ent), { recursive: true, force: true });
  git(repo, ['worktree', 'prune']);
  git(repo, ['branch', '-d', 'feat/t']);
  assert.equal(git(repo, ['worktree', 'list', '--porcelain']).includes('wt-shell'), false);
  seed('shell', wt, sha, 'dirty_or_stash');
  const view = await (engine as unknown as { adapter: { inspectWorktree(h: string, w: string): Promise<{ missing?: boolean; link_shell?: string[] }> } }).adapter.inspectWorktree('local', wt);
  assert.equal(view.missing, true);
  assert.deepEqual(view.link_shell, ['node_modules']);

  const res = await engine.gcWorktree('shell', { worktree: wt }, () => true);
  assert.equal(res.state, 'done');
  assert.equal(res.reason, 'self_healed_missing_worktree');
  assert.equal(fs.existsSync(wt), false);
  assert.equal(fs.existsSync(sentinel), true);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep-me\n');
  assert.equal(fs.existsSync(deps), true);
  assert.equal(store.listOpenCards().some((c) => c.ticket_id === 'shell'), false);
});

test('a dependency-link shell parks safely on revoked auth, unknown files, a linked root, or missing merge evidence', async (t) => {
  const { repo, root, deps, sentinel, engine, sha, unmerged, seed } = scenario(t);
  const wt = path.join(root, 'wt-shell'), linkType = process.platform === 'win32' ? 'junction' : 'dir';
  git(repo, ['worktree', 'add', wt, 'feat/t']);
  fs.symlinkSync(path.join(deps, 'node_modules'), path.join(wt, 'node_modules'), linkType);
  for (const ent of fs.readdirSync(wt)) if (ent !== 'node_modules') fs.rmSync(path.join(wt, ent), { recursive: true, force: true });
  git(repo, ['worktree', 'prune']);
  seed('shell', wt, sha, 'dirty_or_stash');

  // 1. 分支仍存在：即使已合入也不动残壳。
  const branchPresent = await engine.gcWorktree('shell', { worktree: wt }, () => true);
  assert.equal(branchPresent.state, 'blocked');
  assert.equal(branchPresent.reason, 'missing_worktree');
  assert.equal(fs.existsSync(wt), true);
  git(repo, ['branch', '-d', 'feat/t']);

  // 2. 授权撤销：不动盘，回到 ready 等授权恢复。
  const revoked = await engine.gcWorktree('shell', { worktree: wt }, () => false);
  assert.equal(revoked.state, 'ready');
  assert.equal(revoked.reason, 'auth_revoked');
  assert.equal(fs.existsSync(path.join(wt, 'node_modules', 'sentinel.txt')), true);

  // 3. 目录里混进真实未知文件：不是残壳，照旧按脏工作树停车。
  const unknown = path.join(wt, 'notes.txt');
  fs.writeFileSync(unknown, 'mine\n');
  const dirty = await engine.gcWorktree('shell', { worktree: wt }, () => true);
  assert.equal(dirty.state, 'blocked');
  assert.equal(dirty.reason, 'dirty_or_stash');
  assert.equal(fs.readFileSync(unknown, 'utf8'), 'mine\n');
  fs.unlinkSync(unknown);

  // 4. 根目录本身是链接：拒绝视为残壳，链接目标原样保留。
  const target = path.join(root, 'linked-target');
  fs.mkdirSync(target);
  fs.symlinkSync(path.join(deps, 'node_modules'), path.join(target, 'node_modules'), linkType);
  const linkedRoot = path.join(root, 'wt-linked-root');
  fs.symlinkSync(target, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');
  seed('linked', linkedRoot, sha, 'dirty_or_stash');
  const linkedView = await (engine as unknown as { adapter: { inspectWorktree(h: string, w: string): Promise<{ missing?: boolean }> } }).adapter.inspectWorktree('local', linkedRoot);
  assert.notEqual(linkedView.missing, true);
  const linked = await engine.gcWorktree('linked', { worktree: linkedRoot }, () => true);
  assert.equal(linked.state, 'blocked');
  assert.equal(linked.reason, 'dirty_or_stash');
  assert.equal(fs.existsSync(path.join(target, 'node_modules', 'sentinel.txt')), true);

  // 5. 没有可核实的合入证据：无论分支是否被删，残壳都留在原地。
  seed('unproven', wt, unmerged, 'dirty_or_stash', 'feat/unmerged');
  const unproven = await engine.gcWorktree('unproven', { worktree: wt }, () => true);
  assert.equal(unproven.state, 'blocked');
  assert.equal(unproven.reason, 'missing_worktree');
  git(repo, ['branch', '-D', 'feat/unmerged']);
  const deletedUnproven = await engine.gcWorktree('unproven', { worktree: wt }, () => true);
  assert.equal(deletedUnproven.state, 'blocked');
  assert.equal(deletedUnproven.reason, 'missing_worktree');
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep-me\n');
});

test('background reconciliation cleans a blocked link shell only while auto_delete is authorized', async (t) => {
  const { repo, root, deps, sentinel, store, sha, seed } = scenario(t);
  const wt = path.join(root, 'wt-heal-only-shell');
  git(repo, ['worktree', 'add', wt, 'feat/t']);
  fs.symlinkSync(path.join(deps, 'node_modules'), path.join(wt, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const ent of fs.readdirSync(wt)) if (ent !== 'node_modules') fs.rmSync(path.join(wt, ent), { recursive: true, force: true });
  git(repo, ['worktree', 'prune']);
  git(repo, ['branch', '-d', 'feat/t']);
  seed('heal-only-shell', wt, sha, 'dirty_or_stash');

  const config = path.join(root, 'operator.json');
  for (const [key, value] of Object.entries({ HUFU_CONFIG: config, HUFU_DB_PATH: path.join(store.dbDir, 'hufu.sqlite'), HUFU_CAPSULES_DIR: path.join(root, 'capsules') })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const authorize = (auto_delete: boolean) => fs.writeFileSync(config, JSON.stringify({ tracker: { kind: 'local' }, gc: { auto_delete } }));
  authorize(false);
  const c = openCtx(repo, 'test');
  try {
    await syncInflight(c);
    assert.equal(fs.readFileSync(path.join(wt, 'node_modules', 'sentinel.txt'), 'utf8'), 'keep-me\n');
    assert.ok(store.listOpenCards().some((card) => card.ticket_id === 'heal-only-shell'));

    authorize(true);
    const isAncestor = c.adapter.isAncestor!;
    let checked = false;
    c.adapter.isAncestor = async (...args) => {
      const merged = await isAncestor.apply(c.adapter, args);
      checked = true;
      authorize(false);
      return merged;
    };
    await syncInflight(c);
    assert.equal(checked, true);
    assert.equal(fs.readFileSync(path.join(wt, 'node_modules', 'sentinel.txt'), 'utf8'), 'keep-me\n');

    c.adapter.isAncestor = isAncestor;
    authorize(true);
    await syncInflight(c);
    assert.equal(fs.existsSync(wt), false);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep-me\n');
    assert.equal(store.listGc().some((g) => g.ticket_id === 'heal-only-shell'), false);
    assert.equal(store.listOpenCards().some((card) => card.ticket_id === 'heal-only-shell'), false);
  } finally { c.store.db.close(); }
});

test('a local tracker ticket cannot remove a link shell while its branch still exists', async (t) => {
  const { repo, root, deps, sentinel, store, adapter, sha, seed } = scenario(t);
  const engine = new HufuEngine(store, adapter, { trackerKind: 'gitlab', project: 'group/project' });
  const wt = path.join(root, 'wt-tracker-shell');
  git(repo, ['worktree', 'add', wt, 'feat/t']);
  fs.symlinkSync(path.join(deps, 'node_modules'), path.join(wt, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const ent of fs.readdirSync(wt)) if (ent !== 'node_modules') fs.rmSync(path.join(wt, ent), { recursive: true, force: true });
  git(repo, ['worktree', 'prune']);
  seed('tracker-shell', wt, sha, 'dirty_or_stash');
  store.putTicket({ ...store.getTicket('tracker-shell')!, mr_iid: 7 });
  store.audit('tracker-shell', 'merged', sha, null, { revision: 1, sha, merged: true });

  const present = await engine.gcWorktree('tracker-shell', { worktree: wt }, () => true);
  assert.equal(present.state, 'blocked');
  assert.equal(present.reason, 'missing_worktree');
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep-me\n');

  git(repo, ['branch', '-d', 'feat/t']);
  const absent = await engine.gcWorktree('tracker-shell', { worktree: wt }, () => true);
  assert.equal(absent.state, 'done');
  assert.equal(fs.existsSync(wt), false);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep-me\n');
});

test('a local tracker ticket verifies missing_worktree ancestry from the main repository', async (t) => {
  const { repo, root, store, adapter, sha, seed } = scenario(t);
  const ancestorDirs: string[] = [];
  const isAncestor = adapter.isAncestor!.bind(adapter);
  adapter.isAncestor = async (host, dir, sha, target) => { ancestorDirs.push(dir); return isAncestor(host, dir, sha, target); };
  adapter.probeTracker = async () => ({ schema_version: 1, kind: 'gitlab', project: 'group/project', iid: 7, url: '', state: 'unknown', source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null });
  const engine = new HufuEngine(store, adapter, { trackerKind: 'gitlab', project: 'group/project' });
  const gone = path.join(root, 'wt-tracker-gone');
  seed('tracker-gone', gone, sha, 'missing_worktree');
  store.putTicket({ ...store.getTicket('tracker-gone')!, mr_iid: 7 });

  const healed = await engine.gcWorktree('tracker-gone', { worktree: gone });
  assert.equal(healed.state, 'done');
  assert.equal(healed.reason, 'self_healed_missing_worktree');
  assert.deepEqual(ancestorDirs.map((dir) => path.resolve(dir)), [path.resolve(repo)]);
});

test('automatic gcWorktree exempts external runner and runner.hosts while still pruning truly decommissioned hosts', async (t) => {
  const { root, store, sha, seed } = scenario(t);
  const inspected: string[] = [];
  const removed: string[] = [];
  const stub = {
    async start() { throw new Error('unexpected'); },
    async status() { throw new Error('unexpected'); },
    async cancel() { return { remote: 'dead' as const }; },
    async probeTracker() { return { schema_version: 1 as const, project: 'p', iid: 1, url: '', state: 'merged' as const, source_sha: sha, result_sha: sha, target_tip: sha, ci_state: 'success' as const, ci_head_sha: sha }; },
    async inspectWorktree(host: string) { inspected.push(host); return { clean: true, head_sha: sha, stash_count: 0, extra_ignored: [], status_text: '' }; },
    async removeWorktreeSafe(host: string) { removed.push(host); return { removed: true }; },
    async mergeMr() { return { merged: false }; },
    async checkMergeBase() { return { merge_base: sha, is_ancestor: true }; },
    async isAncestor() { return true; },
  };
  const addRemote = (id: string, host: string) => {
    seed(id, path.join(root, id), sha, 'ready');
    store.putTicket({ ...store.getTicket(id)!, host });
    store.audit(id, 'merged', sha, null, { revision: 1, sha, merged: true });
  };

  // 1. 外置 runner（command !== 'builtin'）上的主机绝不能被当成退役主机静默核销，必须真正调用 inspect + remove。
  addRemote('ext-cmd', 'ext-box');
  const extEngine = new HufuEngine(store, stub, { trackerKind: 'local', runner: { command: 'custom-runner' } });
  const extRes = await extEngine.gcWorktree('ext-cmd', { worktree: path.join(root, 'ext-cmd') }, () => true);
  assert.equal(extRes.state, 'done');
  assert.notEqual(extRes.reason, 'decommissioned_host_pruned');
  assert.deepEqual(inspected, ['ext-box']);
  assert.deepEqual(removed, ['ext-box']);

  // 2. builtin runner 下声明在 runner.hosts 中的主机同样豁免，必须走正常远端回收。
  inspected.length = 0; removed.length = 0;
  addRemote('listed-host', 'listed-box');
  const listedEngine = new HufuEngine(store, stub, { trackerKind: 'local', runner: { command: 'builtin', hosts: ['local', 'listed-box'] } });
  const listedRes = await listedEngine.gcWorktree('listed-host', { worktree: path.join(root, 'listed-host') }, () => true);
  assert.equal(listedRes.state, 'done');
  assert.notEqual(listedRes.reason, 'decommissioned_host_pruned');
  assert.deepEqual(inspected, ['listed-box']);
  assert.deepEqual(removed, ['listed-box']);

  // 3. builtin runner 下既不在 sshHosts 也不在 runner.hosts 的已合入旧主机，仍按退役主机安全收口。
  inspected.length = 0; removed.length = 0;
  addRemote('retired-host', 'gone-box');
  const retiredEngine = new HufuEngine(store, stub, { trackerKind: 'local', runner: { command: 'builtin', hosts: ['local'] } });
  const retiredRes = await retiredEngine.gcWorktree('retired-host', { worktree: path.join(root, 'retired-host') }, () => true);
  assert.equal(retiredRes.state, 'done');
  assert.equal(retiredRes.reason, 'decommissioned_host_pruned');
  assert.deepEqual(inspected, []);
  assert.deepEqual(removed, []);
});
