import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  appendLedgerOnce, appendTieredLedgerEntry, buildLedgerRollup, compactClosedMonths, ledgerMetaKey, ledgerMonth,
  readAllLedgerEntries, readLedgerRollup,
} from '../src/ledger-tiering.ts';
import { syncInflight } from '../src/mcp-reconcile.ts';
import { openCtx } from '../src/mcp-snapshot.ts';
import { readLedgerEntries, type TokenLedgerEntry } from '../src/token-ledger.ts';
import type { DispatchRecord, TicketRecord } from '../src/types.ts';

const BASE = 'a'.repeat(40);
// 以真实时钟为基准取“前月 / 上月 / 当月 / 下个月”，追加时的自动收口不受测试运行日期影响。
const NOW = new Date();
const CURRENT = ledgerMonth(NOW.toISOString());
const monthAt = (offset: number): Date => new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() + offset, 1));
const PREV = ledgerMonth(monthAt(-1).toISOString());
const EARLIER = ledgerMonth(monthAt(-2).toISOString());
const NEXT_AT = monthAt(1);

function entry(over: Partial<TokenLedgerEntry> = {}): TokenLedgerEntry {
  return {
    ts: `${CURRENT}-02T00:00:00.000Z`, repo: 'acme/widgets', host: 'build-a', ticket_id: 'T-1', dispatch_id: 'd-1',
    role: 'impl', executor: 'claude', family: 'claude', model_version: null, thinking: null, duration_ms: 100,
    input_tokens: 10, output_tokens: 5, cache_read_tokens: null, state: 'done', entry_kind: 'dispatch', ...over,
  };
}
const inMonth = (month: string, over: Partial<TokenLedgerEntry>): TokenLedgerEntry => entry({ ts: `${month}-15T08:00:00.000Z`, ...over });
function tmpDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-tier-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const ledgerFiles = (dir: string): string[] => (fs.existsSync(path.join(dir, 'ledger')) ? fs.readdirSync(path.join(dir, 'ledger')).sort() : []);
const ids = (dir: string): string[] => readAllLedgerEntries(dir).map((e) => e.dispatch_id);

test('entries shard by event month and roll into verified gzip once the month closes', (t) => {
  const dir = tmpDir(t);
  const closed = [inMonth(PREV, { dispatch_id: 'p-1' }), inMonth(PREV, { dispatch_id: 'p-2', input_tokens: 7 })];
  const open = [entry({ dispatch_id: 'c-1' }), entry({ ts: `${CURRENT}-28T12:00:00.000Z`, dispatch_id: 'c-2' })];
  for (const e of [...closed, ...open]) appendTieredLedgerEntry(dir, e);
  // 跨月分片落盘即触发收口；同进程 60s 内不再重复收口，所以第二条迟到行留在明文里等待下次。
  assert.deepEqual(ledgerFiles(dir), [`${PREV}.jsonl`, `${PREV}.jsonl.gz`, `${CURRENT}.jsonl`, 'rollup.json']);
  assert.deepEqual(ids(dir), ['p-1', 'p-2', 'c-1', 'c-2']);
  assert.ok(!ledgerFiles(dir).some((n) => n.includes('.tmp-')));

  assert.equal(compactClosedMonths(dir, NOW), 1);
  assert.deepEqual(ledgerFiles(dir), [`${PREV}.jsonl.gz`, `${CURRENT}.jsonl`, 'rollup.json']);
  assert.deepEqual(readAllLedgerEntries(dir), [...closed, ...open]);
  // 当月分片不压缩；重复收口幂等。
  assert.equal(compactClosedMonths(dir, NOW), 0);
  assert.deepEqual(ledgerFiles(dir), [`${PREV}.jsonl.gz`, `${CURRENT}.jsonl`, 'rollup.json']);
  // 月末翻页后当月也收口，gzip + 明文双读与原始条目零误差。
  assert.equal(compactClosedMonths(dir, NEXT_AT), 1);
  assert.deepEqual(ledgerFiles(dir), [`${PREV}.jsonl.gz`, `${CURRENT}.jsonl.gz`, 'rollup.json']);
  assert.deepEqual(readAllLedgerEntries(dir), [...closed, ...open]);
});

test('a late entry for an already compacted month is merged, never dropped', (t) => {
  const dir = tmpDir(t);
  const first = inMonth(PREV, { dispatch_id: 'p-1' }), late = inMonth(PREV, { dispatch_id: 'p-2' }), dup = inMonth(PREV, { dispatch_id: 'p-1', state: 'stale' });
  appendTieredLedgerEntry(dir, first);
  assert.deepEqual(ledgerFiles(dir), [`${PREV}.jsonl.gz`, 'rollup.json']);
  appendTieredLedgerEntry(dir, late);
  appendTieredLedgerEntry(dir, dup);
  assert.deepEqual(ledgerFiles(dir), [`${PREV}.jsonl`, `${PREV}.jsonl.gz`, 'rollup.json']);
  assert.deepEqual(readAllLedgerEntries(dir), [first, late]);
  assert.equal(compactClosedMonths(dir, NOW), 1);
  assert.deepEqual(ledgerFiles(dir), [`${PREV}.jsonl.gz`, 'rollup.json']);
  assert.deepEqual(readAllLedgerEntries(dir), [first, late]);
  // 模拟 rename 之后、删除明文之前中断：gzip 已就位时补删残留明文。
  fs.writeFileSync(path.join(dir, 'ledger', `${PREV}.jsonl`), `${JSON.stringify(late)}\n`);
  compactClosedMonths(dir, NOW);
  assert.deepEqual(ledgerFiles(dir), [`${PREV}.jsonl.gz`, 'rollup.json']);
  assert.deepEqual(readAllLedgerEntries(dir), [first, late]);
});

for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
  test(`an empty writer lock blocked by ${code} does not fail a committed append`, (t) => {
    const dir = tmpDir(t), lock = path.join(dir, 'ledger', '.writer.lock');
    const rmdir = fs.rmdirSync;
    const fault = t.mock.method(fs, 'rmdirSync', (file: fs.PathLike) => {
      if (file === lock) throw Object.assign(new Error('writer lock busy'), { code });
      rmdir(file);
    });
    let marked = false;
    assert.equal(appendLedgerOnce(dir, entry(), () => { marked = true; }), 'written');
    fault.mock.restore();
    assert.ok(marked);
    assert.deepEqual(fs.readdirSync(lock), []);

    assert.equal(appendLedgerOnce(dir, entry(), () => {}), 'duplicate');
    assert.equal(fs.existsSync(lock), false);
    assert.deepEqual(ids(dir), ['d-1']);
  });
}

test('failed gzip publication removes its temporary file and keeps the plain shard', (t) => {
  const dir = tmpDir(t);
  appendTieredLedgerEntry(dir, entry());
  const error = new Error('interrupted before publishing gzip');
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith('.jsonl.gz')) throw error;
    rename(from, to);
  });
  assert.throws(() => compactClosedMonths(dir, NEXT_AT), error);
  fault.mock.restore();
  assert.deepEqual(ledgerFiles(dir), [`${CURRENT}.jsonl`, 'rollup.json']);
  assert.deepEqual(ids(dir), ['d-1']);

  assert.equal(compactClosedMonths(dir, NEXT_AT), 1);
  assert.deepEqual(ledgerFiles(dir), [`${CURRENT}.jsonl.gz`, 'rollup.json']);
  assert.deepEqual(ids(dir), ['d-1']);
});

test('two processes recovering an abandoned lock cannot lose a late row during compaction', async (t) => {
  const dir = tmpDir(t), ledger = path.join(dir, 'ledger');
  fs.mkdirSync(ledger, { recursive: true });
  const first = inMonth(PREV, { dispatch_id: 'first' }), late = inMonth(PREV, { dispatch_id: 'late' });
  fs.writeFileSync(path.join(ledger, `${PREV}.jsonl`), `${JSON.stringify(first)}\n`);
  const moduleUrl = pathToFileURL(path.resolve('src/ledger-tiering.ts')).href;
  const launch = (source: string) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', `
      import fs from 'node:fs';
      import path from 'node:path';
      import { appendLedgerOnce, compactClosedMonths } from ${JSON.stringify(moduleUrl)};
      const dir = ${JSON.stringify(dir)};
      const compact = () => compactClosedMonths(dir, new Date(${JSON.stringify(NOW.toISOString())}));
      const signal = (name) => fs.writeFileSync(path.join(dir, name), '');
      const pause = (until) => {
        const end = Date.now() + 5000;
        while (!fs.existsSync(path.join(dir, until))) {
          if (Date.now() >= end) throw new Error('timed out waiting for ' + until);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
      };
      ${source}
    `], { stdio: ['ignore', 'ignore', 'pipe'] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    return { exit: new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); }), stderr: () => stderr };
  };
  const crashed = launch(`
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, ...args) => {
      if (String(file).includes('.jsonl.gz.tmp-')) process.exit(42);
      return write(file, ...args);
    };
    compact();
  `);
  assert.equal(await crashed.exit, 42, crashed.stderr());
  const writer = launch(`
    const unlink = fs.unlinkSync;
    fs.unlinkSync = (file) => {
      if (String(file).includes('.writer.lock')) {
        fs.unlinkSync = unlink;
        signal('saw-stale');
        pause('resume-reap');
        const wait = Atomics.wait;
        Atomics.wait = (...args) => { signal('writer-waiting'); return wait(...args); };
      }
      return unlink(file);
    };
    appendLedgerOnce(dir, ${JSON.stringify(late)}, () => signal('marked'));
  `);
  const waitFor = async (...names: string[]) => {
    const found = () => names.some((name) => fs.existsSync(path.join(dir, name)));
    const end = Date.now() + 5000;
    while (!found() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(found(), `timed out waiting for ${names.join(' or ')}`);
  };
  await waitFor('saw-stale');
  const compactor = launch(`
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (String(to).endsWith('.jsonl.gz')) { signal('snapshot-taken'); pause('publish'); }
      return rename(from, to);
    };
    compact();
  `);
  await waitFor('snapshot-taken');
  fs.writeFileSync(path.join(dir, 'resume-reap'), '');
  await waitFor('writer-waiting', 'marked');
  fs.writeFileSync(path.join(dir, 'publish'), '');
  assert.equal(await compactor.exit, 0, compactor.stderr());
  assert.equal(await writer.exit, 0, writer.stderr());
  assert.ok(fs.existsSync(path.join(dir, 'marked')));
  assert.deepEqual(ids(dir), ['first', 'late']);
});

test('legacy single file, plain shard and gzip shard merge with idempotent dedup', (t) => {
  const dir = tmpDir(t);
  const old = inMonth(EARLIER, { dispatch_id: 'old-1' }), stale = inMonth(EARLIER, { dispatch_id: 'd-1', state: 'stale-copy' });
  fs.writeFileSync(path.join(dir, 'usage-ledger.jsonl'), [JSON.stringify(old), '{"ts":"broken"', JSON.stringify(stale), ''].join('\n'));
  const packed = inMonth(PREV, { dispatch_id: 'g-1' }), lateDup = inMonth(PREV, { dispatch_id: 'old-1', state: 'late-dup' });
  appendTieredLedgerEntry(dir, packed);
  appendTieredLedgerEntry(dir, lateDup);
  compactClosedMonths(dir, NOW);
  appendTieredLedgerEntry(dir, inMonth(EARLIER, { dispatch_id: 'd-1', state: 'fresh' }));
  assert.equal(fs.existsSync(path.join(dir, 'ledger', `${PREV}.jsonl`)), false);
  const expected = [['old-1', 'done'], ['d-1', 'stale-copy'], ['g-1', 'done']];
  assert.deepEqual(readAllLedgerEntries(dir).map((e) => [e.dispatch_id, e.state]), expected);
  assert.deepEqual(readLedgerEntries(path.join(dir, 'usage-ledger.jsonl')).map((e) => [e.dispatch_id, e.state]), expected, 'legacy readers also see tiered shards');
  assert.equal(readLedgerEntries(path.join(dir, 'ledger', `${PREV}.jsonl.gz`)).length, 0, 'gzip shards are not parseable as plain text');
});

test('monthly rollup aggregates month × repo × host × executor and separates dispatch from ticket_summary', (t) => {
  const dir = tmpDir(t);
  const summary = (over: Partial<TokenLedgerEntry>): TokenLedgerEntry => inMonth(PREV, { entry_kind: 'ticket_summary', role: 'ticket_summary', ...over });
  const rows = [
    inMonth(PREV, { dispatch_id: 'a-1', input_tokens: 100, output_tokens: 10, cache_read_tokens: 50 }),
    inMonth(PREV, { dispatch_id: 'a-2', state: 'fail', role: 'review', executor: 'gpt', host: 'build-b', input_tokens: null, output_tokens: 4 }),
    inMonth(PREV, { dispatch_id: 'a-3', state: 'error', failure_kind: 'infra', input_tokens: 5 }),
    summary({ dispatch_id: 'ticket_summary:T-1', executor: '', coding_executor: 'claude', review_executor: 'gpt', merge_outcome: 'rework_pass', rework_rounds: 2, input_tokens: 90, cache_read_tokens: 20 }),
    summary({ dispatch_id: 'ticket_summary:T-2', executor: 'claude', merge_outcome: 'stopped', repo: 'acme/other', input_tokens: 30 }),
    entry({ dispatch_id: 'b-1', state: 'pass', input_tokens: 1000 }),
  ];
  const zero = { runs: 0, input_tokens: null, output_tokens: null, cache_read_tokens: null, pass: 0, rework: 0 };
  const rollup = buildLedgerRollup(rows, NOW.toISOString());
  assert.deepEqual(rollup.months[PREV]!['acme/widgets']!['build-a'], {
    claude: {
      dispatch: { runs: 2, input_tokens: 105, output_tokens: 15, cache_read_tokens: 50, pass: 1, rework: 0 },
      ticket_summary: { runs: 1, input_tokens: 90, output_tokens: 5, cache_read_tokens: 20, pass: 1, rework: 1 },
    },
  });
  assert.deepEqual(rollup.months[PREV]!['acme/widgets']!['build-b'], { gpt: { dispatch: { runs: 1, input_tokens: null, output_tokens: 4, cache_read_tokens: null, pass: 0, rework: 1 }, ticket_summary: zero } });
  assert.deepEqual(rollup.months[PREV]!['acme/other']!['build-a']!['claude'], { dispatch: zero, ticket_summary: { runs: 1, input_tokens: 30, output_tokens: 5, cache_read_tokens: null, pass: 0, rework: 0 } });
  assert.deepEqual(rollup.months[CURRENT]!['acme/widgets']!['build-a']!['claude'], {
    dispatch: { runs: 1, input_tokens: 1000, output_tokens: 5, cache_read_tokens: null, pass: 1, rework: 0 }, ticket_summary: zero,
  });
  assert.equal(rollup.generated_at, NOW.toISOString());
  // 落盘 rollup 可由全量条目精确重建。
  for (const e of rows) appendTieredLedgerEntry(dir, e);
  compactClosedMonths(dir, NOW);
  const disk = readLedgerRollup(dir);
  assert.ok(disk);
  assert.deepEqual(disk, buildLedgerRollup(readAllLedgerEntries(dir), disk.generated_at));
  assert.deepEqual(ids(dir), rows.map((e) => e.dispatch_id));
  assert.equal(readLedgerRollup(tmpDir(t)), null);
});

test('rollup stays current when all appends belong to the open month', (t) => {
  const dir = tmpDir(t);
  appendTieredLedgerEntry(dir, entry({ dispatch_id: 'current-1' }));
  const first = readLedgerRollup(dir);
  assert.equal(first?.months[CURRENT]?.['acme/widgets']?.['build-a']?.claude?.dispatch.runs, 1);
  appendTieredLedgerEntry(dir, entry({ dispatch_id: 'current-2', input_tokens: 20 }));
  const second = readLedgerRollup(dir);
  assert.deepEqual(second, buildLedgerRollup(readAllLedgerEntries(dir), second!.generated_at));
  assert.equal(second?.months[CURRENT]?.['acme/widgets']?.['build-a']?.claude?.dispatch.runs, 2);
  assert.equal(second?.months[CURRENT]?.['acme/widgets']?.['build-a']?.claude?.dispatch.input_tokens, 30);
});

test('unknown and reserved fields survive the jsonl → gzip round trip', (t) => {
  const dir = tmpDir(t);
  const rich = {
    ...entry({ dispatch_id: 'x-1' }), policy_hash: 'sha256:' + 'b'.repeat(64), capsule_ids: ['cap-1', 'cap-2'],
    future_hint: { source: 'capsule', weight: 0.5, tags: ['a', 'b'] }, extra_flag: true, extra_count: 3,
  };
  const nulls = { ...inMonth(PREV, { dispatch_id: 'x-2' }), policy_hash: null, capsule_ids: null };
  appendTieredLedgerEntry(dir, rich);
  appendTieredLedgerEntry(dir, nulls);
  assert.deepEqual(readAllLedgerEntries(dir), [nulls, rich]);
  assert.equal(compactClosedMonths(dir, NEXT_AT) >= 1, true);
  assert.deepEqual(readAllLedgerEntries(dir), [nulls, rich]);
  assert.equal(ledgerMonth('not-a-date', NOW), CURRENT);
});

test('appendLedgerOnce writes the file before the marker and only restores the marker for a row already on disk', (t) => {
  const dir = tmpDir(t);
  const shard = path.join(dir, 'ledger', `${CURRENT}.jsonl`);
  // 崩溃窗口：账本行已落盘、标记未提交。重启后只补标，不重复写行。
  fs.mkdirSync(path.dirname(shard), { recursive: true });
  fs.appendFileSync(shard, `${JSON.stringify(entry({ dispatch_id: 'D-GAP' }))}\n`);
  let marks = 0;
  assert.equal(appendLedgerOnce(dir, entry({ dispatch_id: 'D-GAP' }), () => { marks += 1; }), 'duplicate');
  assert.equal(marks, 1);
  assert.equal(readAllLedgerEntries(dir).length, 1);
  // 两步都未发生：先写文件，标记在文件落盘之后才提交。
  const order: string[] = [];
  assert.equal(appendLedgerOnce(dir, entry({ dispatch_id: 'D-LOST' }), () => { order.push(`mark:${readLedgerEntries(shard).length}`); }), 'written');
  assert.deepEqual(order, ['mark:2']);
  // 标记提交失败（抛出）时文件已写好，下次按分片核查补标，不会永久丢行也不会重复写行。
  assert.throws(() => appendLedgerOnce(dir, entry({ dispatch_id: 'D-LOST' }), () => { throw new Error('sqlite busy'); }), /sqlite busy/);
  assert.equal(appendLedgerOnce(dir, entry({ dispatch_id: 'D-LOST' }), () => { marks += 1; }), 'duplicate');
  assert.equal(marks, 2);
  assert.equal(readAllLedgerEntries(dir).length, 2);
});

test('retry repairs a stale rollup before restoring the SQLite marker', (t) => {
  const dir = tmpDir(t), second = entry({ dispatch_id: 'after-crash' });
  appendTieredLedgerEntry(dir, entry());
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith('rollup.json')) throw new Error('interrupted before publishing rollup');
    rename(from, to);
  });
  assert.throws(() => appendLedgerOnce(dir, second, () => assert.fail('premature marker')), /interrupted before publishing rollup/);
  fault.mock.restore();
  assert.deepEqual(ledgerFiles(dir), [`${CURRENT}.jsonl`, 'rollup.json']);
  assert.deepEqual(ids(dir), ['d-1', 'after-crash']);
  const stale = readLedgerRollup(dir)!;
  assert.notDeepEqual(stale.months, buildLedgerRollup(readAllLedgerEntries(dir), stale.generated_at).months);
  let marked = false;
  assert.equal(appendLedgerOnce(dir, second, () => {
    const disk = readLedgerRollup(dir)!;
    assert.deepEqual(disk, buildLedgerRollup(readAllLedgerEntries(dir), disk.generated_at));
    marked = true;
  }), 'duplicate');
  assert.ok(marked);
  assert.equal(readLedgerEntries(path.join(dir, 'ledger', `${CURRENT}.jsonl`)).length, 2);
});

function workspace(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-tier-ctx-'));
  const env = { HUFU_DB_PATH: path.join(dir, 'hufu.sqlite'), HUFU_USER_CONFIG: path.join(dir, 'user.json') };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const c = openCtx(dir, 'test');
  t.after(() => { c.store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { c, dir };
}
const receipt = (id: string) => ({
  schema_version: 1 as const, dispatch_id: id, remote: 'dead' as const, kind: 'ask' as const,
  ask: { title: '待裁决', text: '测试问题' }, usage: { input_tokens: 22, output_tokens: 7, cache_read_tokens: 0 },
});
function runningTicket(c: ReturnType<typeof openCtx>, dir: string, id: string): void {
  const at = new Date().toISOString();
  c.store.putTicket({
    id, title: '测试票据', state: 'running', revision: 1, host: 'local', worktree: path.join(dir, id), branch: `test/${id}`,
    target_branch: 'main', base_sha: BASE, head_sha: null, reviewed_sha: null, author_family: 'coder', mr_iid: null, mr_url: null,
    start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: at,
  } satisfies TicketRecord);
  c.store.insertDispatch({
    dispatch_id: id, ticket_id: id, revision: 1, role: 'impl', executor: 'coder', family: 'coder', host: 'local', state: 'inflight',
    remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: path.join(dir, `${id}.json`),
    created_at: at, finished_at: null,
  } satisfies DispatchRecord);
}

test('restart backfills a terminal dispatch whose ledger write was lost, and heals a torn trailing line', async (t) => {
  const { c, dir } = workspace(t);
  const shard = path.join(dir, 'ledger', `${CURRENT}.jsonl`);
  const marker = ledgerMetaKey.dispatch('D-LOST');
  for (const id of ['D-LOST', 'D-TORN']) { runningTicket(c, dir, id); fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(receipt(id))); }
  t.mock.method(c.adapter, 'status', async (id: string) => receipt(id));
  await syncInflight(c);
  assert.equal(c.store.getTicket('D-LOST')?.state, 'waiting_human');
  const healthy = ids(dir).sort();
  assert.deepEqual(healthy, ['D-LOST', 'D-TORN']);

  // 窗口 A：SQLite 已终态、账本行与标记都没写（进程在 ingest 之后、写账本之前崩溃）。
  const before = fs.readFileSync(shard, 'utf8').split('\n').filter((line) => line.includes('"dispatch_id":"D-LOST"'));
  assert.equal(before.length, 1);
  c.store.db.prepare('DELETE FROM meta WHERE key=?').run(marker);
  fs.writeFileSync(shard, fs.readFileSync(shard, 'utf8').replace(`${before[0]}\n`, ''));
  assert.deepEqual(ids(dir), ['D-TORN']);
  await syncInflight(c);
  assert.deepEqual(ids(dir).sort(), healthy, 'lost row is backfilled exactly once');
  assert.ok(c.store.db.prepare('SELECT 1 FROM meta WHERE key=?').get(marker), 'marker committed after the row is on disk');

  const markedLine = fs.readFileSync(shard, 'utf8').split('\n').find((line) => line.includes('"dispatch_id":"D-LOST"'));
  assert.ok(markedLine);
  fs.writeFileSync(shard, fs.readFileSync(shard, 'utf8').replace(`${markedLine}\n`, ''));
  assert.ok(c.store.db.prepare('SELECT 1 FROM meta WHERE key=?').get(marker));
  assert.deepEqual(ids(dir), ['D-TORN']);
  await syncInflight(c);
  assert.deepEqual(ids(dir).sort(), healthy, 'a legacy marker without its ledger row is repaired');

  // 窗口 B：标记丢失且账本末行被截断成残行（写到一半崩溃）。
  c.store.db.prepare('DELETE FROM meta WHERE key=?').run(marker);
  const full = fs.readFileSync(shard, 'utf8');
  fs.writeFileSync(shard, full.slice(0, full.length - 12));
  assert.deepEqual(ids(dir), ['D-TORN']);
  await syncInflight(c);
  assert.deepEqual(ids(dir).sort(), healthy);
  assert.ok(fs.readFileSync(shard, 'utf8').endsWith('\n'));
  assert.ok(c.store.db.prepare('SELECT 1 FROM meta WHERE key=?').get(marker), 'marker restored');
});

test('reconciliation repairs marked and unmarked gaps behind 200 newer terminal dispatches', async (t) => {
  const { c, dir } = workspace(t);
  const at = NOW.toISOString();
  runningTicket(c, dir, 'old-marked');
  const base = c.store.dispatch('old-marked')!;
  c.store.db.prepare("UPDATE dispatches SET state='done', finished_at=? WHERE dispatch_id=?").run(at, base.dispatch_id);
  c.store.insertDispatch({ ...base, dispatch_id: 'old-unmarked', state: 'done', finished_at: at });
  const mark = c.store.db.prepare('INSERT INTO meta(key,value) VALUES (?,?)');
  mark.run(ledgerMetaKey.dispatch(base.dispatch_id), JSON.stringify(at));
  const newer = Array.from({ length: 200 }, (_, i) => entry({ dispatch_id: `newer-${i}` }));
  c.store.tx(() => {
    for (const row of newer) {
      c.store.insertDispatch({ ...base, dispatch_id: row.dispatch_id, state: 'done', finished_at: at });
      mark.run(ledgerMetaKey.dispatch(row.dispatch_id), JSON.stringify(at));
    }
  });
  fs.writeFileSync(path.join(dir, 'usage-ledger.jsonl'), newer.map((row) => `${JSON.stringify(row)}\n`).join(''));
  await syncInflight(c);
  assert.deepEqual(ids(dir), [...newer.map((row) => row.dispatch_id), 'old-marked', 'old-unmarked']);
});
