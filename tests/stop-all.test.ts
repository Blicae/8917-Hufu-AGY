import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isDispatchFrozen, liftRepoDispatch, REPO_FREEZE_KEY } from '../src/autopilot.ts';
import { isExternalAutopilotLive } from '../src/mcp-reconcile.ts';
import { openCtx, snapshot } from '../src/mcp-snapshot.ts';
import { HufuStore } from '../src/store.ts';
import type { AutopilotState, TicketRecord, TicketState } from '../src/types.ts';

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true }).trim();

const serverEntry = path.join(process.cwd(), 'src', 'mcp-server.ts');

function runAutopilot(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 60_000): { child: import('node:child_process').ChildProcess; done: Promise<{ code: number | null; stdout: string; stderr: string }> } {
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

class McpClient {
  private seq = 0;
  private buf = Buffer.alloc(0);
  private waiters = new Map<number, (msg: any) => void>();
  private proc: ReturnType<typeof spawn>;

  constructor(env: NodeJS.ProcessEnv) {
    this.proc = spawn(process.execPath, [serverEntry], { env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    this.proc.stdout!.on('data', (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      for (;;) {
        const nl = this.buf.indexOf('\n');
        if (nl < 0) break;
        const line = this.buf.subarray(0, nl).toString('utf8').trim();
        this.buf = this.buf.subarray(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const cb = this.waiters.get(msg.id);
        if (cb) { this.waiters.delete(msg.id); cb(msg); }
      }
    });
  }

  request(method: string, params: unknown = {}, timeoutMs = 15_000): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(id); reject(new Error(`RPC timeout: ${method}`)); }, timeoutMs);
      this.waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async tool(name: string, args: Record<string, unknown>, timeoutMs = 15_000): Promise<any> {
    const res = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    assert.equal(res.result?.isError ?? false, false, JSON.stringify(res));
    return res.result.structuredContent;
  }

  async close(): Promise<void> {
    if (this.proc.exitCode !== null) return;
    this.proc.stdin!.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { this.proc.kill('SIGKILL'); resolve(); }, 5000);
      this.proc.on('close', () => { clearTimeout(timer); resolve(); });
    });
  }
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

/** 真实本地仓与 worktree，mock runner 回放 status/cancel 协议。 */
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
  const env: NodeJS.ProcessEnv = { ...process.env, HUFU_USER_CONFIG: userConfig, HUFU_CWD: repo, HUFU_SKIP_BOOT_RECONCILE: '1' };
  delete env.HUFU_DB_PATH;
  return { root, repo, env, store: () => new HufuStore(path.join(repo, '.git', 'hufu', 'hufu.sqlite')) };
}

type StateWithStopped = AutopilotState & { stopped_count?: number };
const readState = (store: HufuStore): StateWithStopped | null => store.getMetaJson<StateWithStopped>('autopilot_state');

test('hufu_stop_all freezes MCP/autopilot, revokes the lease and cancels per ticket without leftover locks', async (t) => {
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
      ticket(c, 'T-DRAFT', 'queued', path.join(root, 'draft'));
      ticket(c, 'T-DONE', 'merged', path.join(root, 'run'), { hops: 1, head_sha: git(path.join(root, 'run'), ['rev-parse', 'HEAD']) });
      ticket(c, 'T-FAIL', 'failed', path.join(root, 'draft'));
    } finally { c.stale = true; c.store.db.close(); }
  }

  const poll = fx.store();
  t.after(() => { try { poll.db.close(); } catch {} });
  const running = runAutopilot(['--cwd', repo, '--tickets', 'T-RUN,T-DRAFT,T-DONE', '--interval', '250', '--max-minutes', '2'], env);
  let leaseSeen = false;
  for (let i = 0; i < 100 && !leaseSeen && running.child.exitCode === null; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    const st = readState(poll);
    leaseSeen = st?.status === 'running' && st.pid === running.child.pid;
  }
  assert.ok(leaseSeen, 'autopilot must publish its live lease before stop_all');

  const mcp = new McpClient(env);
  t.after(() => { void mcp.close(); });
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stop-all-test', version: '1' } });
  const listed = await mcp.request('tools/list');
  assert.ok((listed.result.tools as Array<{ name: string }>).some((tool) => tool.name === 'hufu_stop_all'));
  const stopped = await mcp.tool('hufu_stop_all', { reason: 'manual halt token=ghp_abcdefghijklmnopqrstuvwxyz0123456789' }) as { frozen: boolean; lease_revoked: boolean; stopped_ids: string[]; uncertain_ids: string[] };
  assert.equal(stopped.frozen, true);
  assert.equal(stopped.lease_revoked, true);
  assert.deepEqual(stopped.stopped_ids, ['T-DRAFT']);
  assert.deepEqual(stopped.uncertain_ids, ['T-RUN'], 'unknown cancel outcome must not be reported as stopped');
  {
    const c = openCtx(repo, '');
    try {
      assert.equal(isDispatchFrozen(c.store), true);
      assert.equal(isExternalAutopilotLive(c.store), false);
      const st = readState(c.store)!;
      assert.equal(st.status, 'stale');
      assert.ok(st.owner.startsWith('revoked:'));
      assert.equal(c.store.inflight().length, 0);
      const leftovers = (c.store.db.prepare("SELECT key FROM meta WHERE key LIKE 'stop_intent:%' OR key LIKE 'verify_lock:%'").all() as Array<{ key: string }>).map((x) => x.key);
      assert.deepEqual(leftovers, [], 'no stop-intent / verify lock residue');
      assert.equal(c.store.getMetaJson<{ reason: string }>(REPO_FREEZE_KEY)!.reason.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), false);
    } finally { c.stale = true; c.store.db.close(); }
  }

  const retry = await mcp.tool('hufu_append_input', { ticket_id: 'T-FAIL', retry: true, text: 'retry while frozen' });
  assert.deepEqual(retry.kicked, { ok: false, reason: 'repo_frozen' }, 'the MCP driver must not dispatch while frozen');
  const refused = await runAutopilot(['--cwd', repo, '--tickets', 'T-FAIL', '--interval', '250', '--max-minutes', '1'], env, 20_000).done;
  assert.equal(refused.code, 1, `stdout=${refused.stdout}\nstderr=${refused.stderr}`);
  assert.match(refused.stderr, /repo_frozen/);
  assert.equal(refused.stdout, '');

  const ended = await running.done;
  assert.equal(ended.code, 1, `stdout=${ended.stdout}\nstderr=${ended.stderr}`);
  assert.match(ended.stderr, /lease_lost/);
  const payload = JSON.parse(ended.stdout.trimEnd().split(/\r?\n/).at(-1)!) as { outcome: string; total: number; stopped: number };
  assert.equal(payload.outcome, 'stale');
  assert.equal(payload.total, 3, 'the original plan size remains the denominator');

  const after = fx.store();
  try {
    assert.equal(after.getTicket('T-RUN')?.state, 'cancel_uncertain');
    assert.equal(after.getTicket('T-DRAFT')?.state, 'stopped');
    assert.equal(after.getTicket('T-FAIL')?.state, 'queued');
    assert.equal(after.inflight().length, 0);
    assert.equal((after.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'stop_intent:%'").get() as { n: number }).n, 0);
    assert.equal(readState(after)?.status, 'stale');
  } finally { after.db.close(); }
  assert.equal(git(repo, ['status', '--porcelain']), '');

  const resumed = await mcp.tool('hufu_stop_all', { resume: true });
  assert.equal(resumed.frozen, false);
  const unfrozen = fx.store();
  try {
    assert.equal(isDispatchFrozen(unfrozen), false);
    assert.equal(liftRepoDispatch(unfrozen), false, 'manual resume is idempotent');
  } finally { unfrozen.db.close(); }
  await mcp.close();
});

test('autopilot keeps stopped tickets in the denominator, persists parked details and honors display terms', async (t) => {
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

  const res = await runAutopilot(['--cwd', repo, '--tickets', 'T-S1,T-S2,T-S3', '--interval', '250', '--max-minutes', '1'], env).done;
  assert.equal(res.code, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  const lines = res.stdout.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 2, `milestone prints exactly two lines:\n${res.stdout}`);
  assert.match(lines[0]!, /^【虎符 · 护航推进战报】PARTIAL_PARKED · 已合 0\/3 · 已停 1 · 泊车 T-S2\(failed\), T-S3\(blocked_by:T-S2\)$/);
  assert.doesNotMatch(lines[0]!, /已合 0\/2/);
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
      assert.equal(snapshot(c).autopilot?.parked_tickets?.length, 2, 'the overview snapshot exposes expandable parked details');
    } finally { c.stale = true; c.store.db.close(); }
  }
  assert.equal(git(repo, ['status', '--porcelain']), '');
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred: () => boolean, ms = 8_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return true; await sleep(30); }
  return pred();
}
const freezeOf = (store: HufuStore) => store.getMetaJson<{ phase?: string; epoch?: string }>(REPO_FREEZE_KEY);

test('stop_all refuses unfreeze until cancels finish, then a successful submit lifts it', async (t) => {
  const gate = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-stop-gate-'))), 'cancel-gate');
  t.after(() => { try { fs.rmSync(path.dirname(gate), { recursive: true, force: true }); } catch {} });
  const fx = makeRepo(t, 'hufu-stop-race-', ['run', 'draft', 'next'], `
if (op === 'cancel') {
  const deadline = Date.now() + 12_000;
  const ia = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(${JSON.stringify(gate)}) && Date.now() < deadline) Atomics.wait(ia, 0, 0, 40);
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead' }));
} else process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error' }));
`);
  const { repo, env, root } = fx;
  const base = (name: string) => git(path.join(root, name), ['rev-parse', 'HEAD']);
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
      ticket(c, 'T-QUEUED', 'queued', path.join(root, 'draft'));
      c.store.db.prepare('UPDATE tickets SET updated_at=? WHERE id=?').run(new Date(Date.now() + 60_000).toISOString(), 'T-RUN');
    } finally { c.stale = true; c.store.db.close(); }
  }
  const watch = fx.store();
  t.after(() => { try { watch.db.close(); } catch {} });
  const mcp = new McpClient(env);
  t.after(() => { void mcp.close(); });
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stop-all-race', version: '1' } });
  const stopping = mcp.tool('hufu_stop_all', { reason: 'race halt' }, 30_000);
  assert.ok(await waitFor(() => freezeOf(watch)?.phase === 'cancelling'), 'freeze must stay in cancelling while cancel is in flight');

  const claimed = freezeOf(watch);
  const concurrent = await mcp.request('tools/call', { name: 'hufu_stop_all', arguments: {} });
  assert.equal(concurrent.result?.isError, true);
  assert.match(concurrent.result.content[0].text, /stop_all_in_progress/);
  assert.deepEqual(freezeOf(watch), claimed);
  const resume = await mcp.request('tools/call', { name: 'hufu_stop_all', arguments: { resume: true } });
  assert.equal(resume.result?.isError, true);
  assert.match(resume.result.content[0].text, /stop_all_in_progress/);
  const rejected = await mcp.request('tools/call', { name: 'hufu_submit_ticket', arguments: { title: '' } });
  assert.equal(rejected.result?.isError, true);
  assert.match(rejected.result.content[0].text, /invalid_title/);
  const wave = await mcp.request('tools/call', { name: 'hufu_submit_wave', arguments: { tickets: [] } });
  assert.equal(wave.result?.isError, true);
  const live = await mcp.tool('hufu_submit_ticket', {
    id: 'T-NEW', title: 'submitted while cancelling', kick: true,
    worktree: path.join(root, 'next'), branch: 'feat/next', base_sha: base('next'),
  });
  assert.deepEqual(live.kicked, { ok: false, reason: 'repo_frozen' });
  assert.equal(freezeOf(watch)?.phase, 'cancelling', 'a submit or resume during cancel must not lift the freeze');
  assert.equal(watch.getTicket('T-NEW')?.state, 'queued');
  assert.equal(watch.inflight().some((d) => d.ticket_id === 'T-NEW'), false);

  const queued = watch.getTicket('T-QUEUED')!;
  watch.saveTicket({ ...queued, state: 'merged' });
  fs.writeFileSync(gate, 'go');
  const stopped = await stopping as { frozen: boolean; stopped_ids: string[]; uncertain_ids: string[] };
  assert.equal(stopped.frozen, true);
  assert.deepEqual(stopped.uncertain_ids, []);
  assert.deepEqual(stopped.stopped_ids, ['T-RUN']);
  assert.equal(watch.getTicket('T-QUEUED')?.state, 'merged');
  assert.equal(freezeOf(watch)?.phase, 'settled');
  assert.equal(isDispatchFrozen(watch), true);
  assert.equal(watch.getTicket('T-NEW')?.state, 'queued', 'tickets created after the cancel snapshot stay queued and frozen');

  const rejectedAfter = await mcp.request('tools/call', { name: 'hufu_submit_ticket', arguments: { title: '   ' } });
  assert.equal(rejectedAfter.result?.isError, true);
  assert.equal(isDispatchFrozen(watch), true, 'a rejected submit must not unfreeze');
  const recovered = await mcp.tool('hufu_submit_ticket', {
    id: 'T-RECOVER', title: 'manual recovery', kick: false,
    worktree: path.join(root, 'draft'), branch: 'feat/recover', base_sha: base('draft'),
  });
  assert.equal(recovered.ticket?.id, 'T-RECOVER');
  assert.equal(recovered.ticket?.state, 'queued');
  assert.equal(isDispatchFrozen(watch), false, 'a committed new ticket unfreezes at the submit boundary');
  assert.equal(watch.inflight().length, 0);
  assert.equal(git(repo, ['status', '--porcelain']), '');
  await mcp.close();
});

test('one merged and one stopped ticket is not a completed autopilot run', async (t) => {
  const fx = makeRepo(t, 'hufu-stop-half-', ['m', 's'], `
process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error' }));
`);
  const { repo, env, root } = fx;
  const head = git(path.join(root, 'm'), ['rev-parse', 'HEAD']);
  {
    const c = openCtx(repo, '');
    try {
      ticket(c, 'T-M', 'merged', path.join(root, 'm'), { hops: 1, head_sha: head, reviewed_sha: head });
      ticket(c, 'T-S', 'stopped', path.join(root, 's'));
    } finally { c.stale = true; c.store.db.close(); }
  }
  const res = await runAutopilot(['--cwd', repo, '--tickets', 'T-M,T-S', '--interval', '250', '--max-minutes', '1'], { ...env, HUFU_LOCALE: 'zh' }).done;
  assert.equal(res.code, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  const lines = res.stdout.trimEnd().split(/\r?\n/);
  assert.match(lines[0]!, /^【虎符 · 自动推进战报】PARTIAL_PARKED · 已合 1\/2 · 已停 1$/);
  assert.doesNotMatch(res.stdout, /已合 1\/1/);
  const payload = JSON.parse(lines.at(-1)!) as { outcome: string; total: number; merged: number; stopped: number; parked_count: number };
  assert.deepEqual([payload.outcome, payload.total, payload.merged, payload.stopped, payload.parked_count], ['partial_parked', 2, 1, 1, 0]);
  const report = fs.readFileSync(path.join(repo, '.git', 'hufu', 'autopilot-report.md'), 'utf8');
  assert.match(report, /^# 虎符自动推进战报 \(repo\)/);
  assert.match(report, /- 推进: 已合入 1\/2（本轮新合 0） · 泊车\/受阻 0 · 已停止 1/);
  {
    const c = openCtx(repo, '');
    try {
      const st = readState(c.store)!;
      assert.equal(st.status, 'partial_parked');
      assert.notEqual(st.status, 'completed');
      assert.equal(st.stopped_count, 1);
      assert.deepEqual([st.merged_count, st.ticket_ids.length, st.parked_tickets?.length ?? 0], [1, 2, 0]);
    } finally { c.stale = true; c.store.db.close(); }
  }
  assert.equal(git(repo, ['status', '--porcelain']), '');
});

test('autopilot lease claim rechecks the freeze inside the transaction', async (t) => {
  const fx = makeRepo(t, 'hufu-stop-claim-', ['c1'], `
process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error' }));
`);
  const { repo, env, root } = fx;
  {
    const c = openCtx(repo, '');
    try { ticket(c, 'T-C1', 'queued', path.join(root, 'c1')); }
    finally { c.stale = true; c.store.db.close(); }
  }
  const gate = path.join(root, 'claim-gate');
  const child = runAutopilot(['--cwd', repo, '--tickets', 'T-C1', '--interval', '250', '--max-minutes', '1'], { ...env, HUFU_AUTOPILOT_CLAIM_GATE: gate, HUFU_LOCALE: 'zh' }, 20_000);
  assert.ok(await waitFor(() => fs.existsSync(`${gate}.ready`)), 'outer freeze check must complete before the claim gate');
  const store = fx.store();
  try {
    store.setMetaJson(REPO_FREEZE_KEY, { reason: 'race', frozen_at: new Date().toISOString(), pid: process.pid, phase: 'settled' });
    fs.writeFileSync(gate, '1');
    const done = await child.done;
    assert.equal(done.code, 1, `stdout=${done.stdout}\nstderr=${done.stderr}`);
    assert.match(done.stderr, /repo_frozen/);
    assert.equal(done.stdout, '');
    assert.equal(readState(store), null, 'a freeze that lands before the claim transaction must not publish a lease');
    assert.equal(isDispatchFrozen(store), true);
  } finally { store.db.close(); }
});
