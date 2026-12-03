import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isDispatchFrozen, liftRepoDispatch, REPO_FREEZE_KEY } from '../src/engine-merge.ts';
import { isExternalAutopilotLive } from '../src/mcp-reconcile.ts';
import { openCtx, snapshot } from '../src/mcp-snapshot.ts';
import { HufuStore } from '../src/store.ts';
import type { AutopilotState, TicketRecord, TicketState } from '../src/types.ts';

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true }).trim();

const serverEntry = path.join(process.cwd(), 'dist', 'mcp-server.mjs');

function runCli(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 60_000): { child: import('node:child_process').ChildProcess; done: Promise<{ code: number | null; stdout: string; stderr: string }> } {
  const child = spawn(process.execPath, [serverEntry, 'autopilot', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
  return { child, done: new Promise((resolve) => {
    let stdout = '', stderr = '', settled = false;
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const done = (code: number | null) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ code, stdout, stderr }); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done(null); }, timeoutMs);
    child.on('error', () => done(null));
    child.on('close', done);
  }) };
}

function ticket(c: { store: HufuStore }, id: string, state: TicketState, worktree: string, extra: Partial<TicketRecord> = {}): TicketRecord {
  const base = git(worktree, ['rev-parse', 'HEAD']);
  const rec: TicketRecord = {
    id, title: id, state, revision: 1, host: 'local', worktree, branch: `feat/${id}`, target_branch: 'main', base_sha: base,
    head_sha: null, reviewed_sha: null, author_family: null, mr_iid: null, mr_url: null,
    start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: c.store.now(), ...extra,
  };
  c.store.putTicket(rec);
  return rec;
}

/** 真实形态的本地夹具：带 worktree 的临时仓 + 回放 status/cancel 语义的 mock runner。 */
function makeRepo(t: { after(fn: () => void): void }, prefix: string, worktrees: string[], runnerBody: string, extraCfg: Record<string, unknown> = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {} });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'stop-all@example.com']); git(repo, ['config', 'user.name', 'stop-all']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'line1\n');
  git(repo, ['add', '.']); git(repo, ['commit', '-m', 'init']);
  for (const name of worktrees) git(repo, ['worktree', 'add', '-b', `feat/${name}`, path.join(root, name)]);
  const runnerScript = path.join(root, 'mock-runner.mjs');
  fs.writeFileSync(runnerScript, `import fs from 'node:fs';
const op = process.argv[2];
const req = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--request') + 1], 'utf8'));
${runnerBody}
`);
  const userConfig = path.join(root, 'user.json');
  fs.writeFileSync(userConfig, JSON.stringify({
    schema_version: 1, trusted_workspaces: [repo],
    runner: {
      command: process.execPath, args: [runnerScript], target_host: 'local',
      coding_executors: ['codex'], review_executors: ['grok-rev'],
      families: { codex: 'openai', 'grok-rev': 'xai' }, admission: { enabled: false },
    },
    workflow: { review_mode: 'single', review_executors: ['grok-rev'], auto_merge: false },
    ...extraCfg,
  }));
  const previousUser = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = userConfig;
  t.after(() => { if (previousUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = previousUser; });
  const env: NodeJS.ProcessEnv = { ...process.env, HUFU_USER_CONFIG: userConfig };
  delete env.HUFU_DB_PATH;
  return { root, repo, env, store: () => new HufuStore(path.join(repo, '.git', 'hufu', 'hufu.sqlite')) };
}

const readState = (store: HufuStore): AutopilotState | null => store.getMetaJson<AutopilotState>('autopilot_state');

test('hufu_stop_all freezes dispatch, revokes the live autopilot lease and stops tickets per-ticket without leftover locks', async (t) => {
  // mock runner 回放：status 永远 alive（在飞任务查不透），cancel 退出非 0（取消结果未知）。
  const fx = makeRepo(t, 'hufu-stop-all-', ['run', 'draft'], `
if (op === 'status') { process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' })); }
else if (op === 'cancel') { process.exit(3); }
else { process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error' })); }
`);
  const { repo, env, root } = fx;
  const now = new Date().toISOString();
  {
    const c = openCtx(repo, '');
    try {
      ticket(c, 'T-RUN', 'running', path.join(root, 'run'), { hops: 1 });
      c.store.insertDispatch({
        dispatch_id: 'D-RUN', ticket_id: 'T-RUN', revision: 1, role: 'impl', executor: 'codex', family: 'openai', host: 'local',
        state: 'running', remote_handle: 'h-run', exit_code: null, error_code: null, retry_after_at: null,
        receipt_path: path.join(root, 'run.json'), created_at: now, finished_at: null, head_sha: null,
      });
      // 未武装草稿：只泊车不派发，保证 autopilot 不会真的起 worker。
      ticket(c, 'T-DRAFT', 'queued', path.join(root, 'draft'));
      ticket(c, 'T-DONE', 'merged', path.join(root, 'run'), { hops: 1, head_sha: git(path.join(root, 'run'), ['rev-parse', 'HEAD']) });
    } finally { c.stale = true; c.store.db.close(); }
  }

  // 轮询用一条只读连接：不与 autopilot 进程抢写锁。
  const poll = fx.store();
  t.after(() => { try { poll.db.close(); } catch {} });
  const running = runCli(['--cwd', repo, '--tickets', 'T-RUN,T-DRAFT,T-DONE', '--interval', '250', '--max-minutes', '2'], env);
  let leaseSeen = false;
  for (let i = 0; i < 100 && !leaseSeen && running.child.exitCode === null; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    const st = readState(poll);
    leaseSeen = st?.status === 'running' && st.pid === running.child.pid;
  }
  assert.ok(leaseSeen, 'autopilot must publish its live lease before stop_all');
  let stopped: Awaited<ReturnType<ReturnType<typeof openCtx>['engine']['stopAll']>>;
  {
    const c = openCtx(repo, '');
    try {
      assert.equal(isExternalAutopilotLive(c.store), true);
      // ① 冻结 + 废止租约是同步短事务；② 逐票 stopTicket → adapter.cancel 在事务外。
      stopped = await c.engine.stopAll('manual halt token=ghp_abcdefghijklmnopqrstuvwxyz0123456789');
      assert.equal(isDispatchFrozen(c.store), true);
      assert.equal(isExternalAutopilotLive(c.store), false, 'lease must be revoked synchronously');
      const st = readState(c.store)!;
      assert.equal(st.status, 'stale');
      assert.ok(st.owner.startsWith('revoked:'), 'owner is rewritten so the running autopilot fails its next renew');
      assert.equal(c.store.inflight().length, 0, 'no dispatch may stay inflight');
      const leftovers = (c.store.db.prepare("SELECT key FROM meta WHERE key LIKE 'stop_intent:%' OR key LIKE 'verify_lock:%'").all() as Array<{ key: string }>).map((x) => x.key);
      assert.deepEqual(leftovers, [], 'no stop-intent / verify lock residue');
      // 冻结后新派发被双驱动拒绝。
      ticket(c, 'T-NEW', 'queued', path.join(root, 'draft'));
      assert.deepEqual(await c.engine.kick('T-NEW'), { ok: false, reason: 'repo_frozen' });
    } finally { c.stale = true; c.store.db.close(); }
  }
  assert.equal(stopped.frozen, true);
  assert.equal(stopped.lease_revoked, true);
  assert.deepEqual(stopped.stopped_ids, ['T-DRAFT']);
  assert.deepEqual(stopped.uncertain_ids, ['T-RUN'], 'cancel outcome unknown is reported honestly, never as stopped');
  assert.deepEqual(stopped.skipped, {}, 'merged tickets are left alone and not reported as skipped');
  const freeze = fx.store();
  try {
    assert.equal(freeze.getMetaJson<{ reason: string }>(REPO_FREEZE_KEY)!.reason.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), false, 'freeze reason is persisted redacted');
  } finally { freeze.db.close(); }

  // 运行中的 autopilot 自行失租退出（不杀进程），并如实上报 stale。
  const ended = await running.done;
  assert.equal(ended.code, 1, `stdout=${ended.stdout}\nstderr=${ended.stderr}`);
  assert.match(ended.stderr, /lease_lost/);
  const payload = JSON.parse(ended.stdout.trimEnd().split(/\r?\n/).at(-1)!) as { outcome: string; total: number; stopped: number };
  assert.equal(payload.outcome, 'stale');
  assert.equal(payload.total, 3, 'machine line keeps the original plan size as denominator');

  const after = fx.store();
  try {
    assert.equal(after.getTicket('T-RUN')?.state, 'cancel_uncertain');
    assert.equal(after.getTicket('T-DRAFT')?.state, 'stopped');
    assert.equal(after.getTicket('T-NEW')?.state, 'queued', 'frozen dispatch never launched the new ticket');
    assert.equal(after.inflight().length, 0);
    assert.equal((after.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'stop_intent:%'").get() as { n: number }).n, 0);
    assert.equal(readState(after)?.status, 'stale');
  } finally { after.db.close(); }
  assert.equal(git(repo, ['status', '--porcelain']), '');

  // 冻结期间 autopilot 驱动拒绝启动；解冻后可重新接手。
  const refused = await runCli(['--cwd', repo, '--tickets', 'T-NEW', '--interval', '250', '--max-minutes', '1'], env, 20_000).done;
  assert.equal(refused.code, 1, `stdout=${refused.stdout}\nstderr=${refused.stderr}`);
  assert.match(refused.stderr, /repo_frozen/);
  assert.equal(refused.stdout, '', 'a frozen repo must not dispatch anything');
  {
    const c = openCtx(repo, '');
    try {
      assert.equal(liftRepoDispatch(c.store), true);
      assert.equal(liftRepoDispatch(c.store), false, 'lift is idempotent');
      assert.equal(isDispatchFrozen(c.store), false);
      assert.notDeepEqual(await c.engine.kick('T-NEW'), { ok: false, reason: 'repo_frozen' });
    } finally { c.stale = true; c.store.db.close(); }
  }
});

test('autopilot keeps the plan denominator for stopped tickets, persists parked_tickets and honors display.terms.autopilot', async (t) => {
  const fx = makeRepo(t, 'hufu-stop-den-', ['s1', 's2', 's3'], `
process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error' }));
`, { display: { terms: { autopilot: '护航推进' } } });
  const { repo, env, root } = fx;
  {
    const c = openCtx(repo, '');
    try {
      ticket(c, 'T-S1', 'stopped', path.join(root, 's1'));
      ticket(c, 'T-S2', 'failed', path.join(root, 's2'));
      ticket(c, 'T-S3', 'queued', path.join(root, 's3'), { depends_on_json: JSON.stringify(['T-S2']) });
    } finally { c.stale = true; c.store.db.close(); }
  }

  const res = (await runCli(['--cwd', repo, '--tickets', 'T-S1,T-S2,T-S3', '--interval', '250', '--max-minutes', '1'], env).done);
  assert.equal(res.code, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  const lines = res.stdout.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 2, `milestone prints exactly two lines:\n${res.stdout}`);
  assert.match(lines[0]!, /^【虎符 · 护航推进战报】PARTIAL_PARKED · 已合 0\/3 · 已停 1 · 泊车 T-S2\(failed\), T-S3\(blocked_by:T-S2\)$/);
  assert.doesNotMatch(lines[0]!, /已合 0\/2/, 'a stopped ticket must not shrink the merged/total denominator');
  const payload = JSON.parse(lines[1]!) as { outcome: string; total: number; stopped: number; parked_count: number };
  assert.deepEqual([payload.outcome, payload.total, payload.stopped, payload.parked_count], ['partial_parked', 3, 1, 2]);
  const report = fs.readFileSync(path.join(repo, '.git', 'hufu', 'autopilot-report.md'), 'utf8');
  assert.match(report, /^# 虎符护航推进战报 \(repo\)/);
  assert.match(report, /- 推进: 已合入 0\/3（本轮新合 0） · 泊车\/受阻 2 · 已停止 1/);
  assert.match(report, /- 泊车明细: T-S2\(failed\)；T-S3\(blocked_by:T-S2\)/);

  {
    const c = openCtx(repo, '');
    try {
      const st = readState(c.store)!;
      assert.deepEqual(st.parked_tickets, [{ id: 'T-S2', reason: 'failed' }, { id: 'T-S3', reason: 'blocked_by:T-S2' }]);
      assert.equal(st.stopped_count, 1);
      assert.deepEqual([st.merged_count, st.ticket_ids.length], [0, 3]);
      assert.equal(snapshot(c).autopilot?.parked_tickets?.length, 2, 'board snapshot exposes parked tickets for the overview');
    } finally { c.stale = true; c.store.db.close(); }
  }
  assert.equal(git(repo, ['status', '--porcelain']), '');
});
