import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { appendTieredLedgerEntry, ledgerMetaKey, readAllLedgerEntries } from '../src/ledger-tiering.ts';
import { pruneTerminalRuns, RUNS_LOG_TAIL_BYTES } from '../src/runs-gc.ts';
import { HufuStore } from '../src/store.ts';
import type { CardRecord, DispatchRecord, TicketRecord } from '../src/types.ts';

const BASE = 'a'.repeat(40), DAY = 86_400_000;
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const OLD = new Date(NOW - 8 * DAY).toISOString(), FRESH = new Date(NOW - DAY).toISOString();
const KIB = 1024;

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-runs-gc-')));
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  t.after(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const runDir = (slug: string): string => path.join(store.dbDir, 'runs', slug);
  const add = (id: string, state: TicketRecord['state'], opts: { updatedAt?: string; slug?: string; settled?: boolean; markerOnly?: boolean; logBytes?: number; logText?: string; temp?: boolean } = {}): string => {
    const slug = opts.slug ?? id.toLowerCase();
    store.putTicket({
      id, title: `票据 ${id}`, state, revision: 1, host: 'local', worktree: path.join(dir, id), branch: `test/${id}`,
      target_branch: 'main', base_sha: BASE, head_sha: null, reviewed_sha: null, author_family: 'coder', mr_iid: null, mr_url: null,
      start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: opts.updatedAt ?? FRESH,
    } satisfies TicketRecord);
    // putTicket 总是盖当前时间戳；TTL 以票据终态时间为准，这里直接落库。
    store.db.prepare('UPDATE tickets SET updated_at=? WHERE id=?').run(opts.updatedAt ?? FRESH, id);
    const finished = state !== 'running' && state !== 'waiting_human' && state !== 'cancel_uncertain';
    store.insertDispatch({
      dispatch_id: `D-${id}`, ticket_id: id, revision: 1, role: 'impl', executor: 'coder', family: 'coder', host: 'local', state: finished ? 'done' : 'running',
      remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: path.join(runDir(slug), 'receipt.json'),
      created_at: opts.updatedAt ?? FRESH, finished_at: finished ? opts.updatedAt ?? FRESH : null,
    } satisfies DispatchRecord);
    if (finished && opts.settled !== false) store.setMetaJson(ledgerMetaKey.dispatch(`D-${id}`), FRESH);
    if (state === 'merged' && opts.settled !== false) store.setMetaJson(ledgerMetaKey.ticket(id), FRESH);
    if (finished && opts.settled !== false && !opts.markerOnly) {
      const base = {
        ts: opts.updatedAt ?? FRESH, repo: 'acme/widgets', host: 'local', ticket_id: id, role: 'impl', executor: 'coder', family: 'coder',
        model_version: null, thinking: null, duration_ms: 1, input_tokens: 1, output_tokens: 1, cache_read_tokens: null, state: 'done',
      };
      appendTieredLedgerEntry(store.dbDir, { ...base, dispatch_id: `D-${id}`, entry_kind: 'dispatch' });
      if (state === 'merged') appendTieredLedgerEntry(store.dbDir, {
        ...base, dispatch_id: `ticket_summary:${id}`, role: 'ticket_summary', state, entry_kind: 'ticket_summary', merge_outcome: 'clean_pass',
      });
    }
    fs.mkdirSync(runDir(slug), { recursive: true });
    fs.writeFileSync(path.join(runDir(slug), 'receipt.json'), JSON.stringify({ schema_version: 1, dispatch_id: `D-${id}` }));
    fs.writeFileSync(path.join(runDir(slug), 'review-summary.md'), '# review\n');
    fs.writeFileSync(path.join(runDir(slug), 'output.log'), opts.logText ?? Buffer.alloc(opts.logBytes ?? 3 * KIB, 0x61));
    if (opts.temp) {
      fs.writeFileSync(path.join(runDir(slug), 'prompt-inline.md'), 'prompt');
      fs.writeFileSync(path.join(runDir(slug), 'context.json'), '{}');
      fs.writeFileSync(path.join(runDir(slug), 'stdout.jsonl'), '{}\n');
    }
    return runDir(slug);
  };
  return { dir, store, runDir, add };
}
const size = (file: string): number => fs.statSync(file).size;

test('a settled merged ticket has its 8MB output.log trimmed to the tail while receipts and review summaries survive', (t) => {
  const { store, add } = fixture(t);
  const runDir = add('T-MERGED', 'merged', { logBytes: 8 * 1024 * KIB });
  const log = path.join(runDir, 'output.log');
  const before = size(log);
  assert.equal(before, 8 * 1024 * KIB);

  // 干跑只统计可回收字节，不动磁盘。
  const preview = pruneTerminalRuns(store, { dryRun: true, now: NOW });
  assert.equal(preview.dry_run, true);
  assert.equal(preview.reclaimable_bytes, before - RUNS_LOG_TAIL_BYTES);
  assert.equal(size(log), before);

  const done = pruneTerminalRuns(store, { dryRun: false, now: NOW });
  assert.equal(done.dry_run, false);
  assert.equal(done.shrunk.length, 1);
  assert.equal(done.shrunk[0]!.ticket_id, 'T-MERGED');
  assert.equal(done.reclaimable_bytes, before - RUNS_LOG_TAIL_BYTES);
  assert.ok(size(log) <= RUNS_LOG_TAIL_BYTES, `trimmed log is ${size(log)} bytes`);
  assert.match(fs.readFileSync(log, 'utf8'), /^\[hufu runs-gc [^\]]+\] 前 \d+ 字节已裁剪/);
  assert.equal(fs.readFileSync(path.join(runDir, 'receipt.json'), 'utf8'), JSON.stringify({ schema_version: 1, dispatch_id: 'D-T-MERGED' }));
  assert.equal(fs.readFileSync(path.join(runDir, 'review-summary.md'), 'utf8'), '# review\n');
  assert.deepEqual(fs.readdirSync(runDir).sort(), ['output.log', 'receipt.json', 'review-summary.md']);
  // 已收缩的日志不重复处理。
  assert.equal(pruneTerminalRuns(store, { dryRun: false, now: NOW }).shrunk.length, 0);
});

test('UTF-8 logs are trimmed by bytes and previews report the exact reclaimable size', (t) => {
  const { store, add } = fixture(t);
  const runDir = add('T-UTF8', 'merged', { logText: '尾'.repeat(40 * KIB) });
  const log = path.join(runDir, 'output.log');
  const before = size(log);
  const preview = pruneTerminalRuns(store, { dryRun: true, now: NOW });
  assert.equal(preview.reclaimable_bytes, before - RUNS_LOG_TAIL_BYTES);
  const done = pruneTerminalRuns(store, { dryRun: false, now: NOW });
  assert.ok(size(log) <= RUNS_LOG_TAIL_BYTES, `trimmed UTF-8 log is ${size(log)} bytes`);
  assert.equal(done.reclaimable_bytes, before - size(log));
  assert.equal(done.shrunk[0]!.after_bytes, size(log));
});

test('TTL removes temp prompts, context and stream logs only for expired terminal tickets', (t) => {
  const { store, add, runDir } = fixture(t);
  const oldDir = add('T-OLD', 'merged', { updatedAt: OLD, temp: true, logBytes: 1024 * KIB });
  const freshDir = add('T-FRESH', 'merged', { updatedAt: FRESH, temp: true });
  const stoppedDir = add('T-STOPPED', 'stopped', { updatedAt: OLD, temp: true, logBytes: 1024 * KIB });
  const preview = pruneTerminalRuns(store, { dryRun: true, ttlDays: 7, now: NOW });
  assert.deepEqual(preview.deleted.map((d) => d.ticket_id).sort(), ['T-OLD', 'T-OLD', 'T-OLD', 'T-OLD', 'T-STOPPED', 'T-STOPPED', 'T-STOPPED', 'T-STOPPED']);
  assert.equal(fs.existsSync(path.join(oldDir, 'prompt-inline.md')), true);

  const done = pruneTerminalRuns(store, { dryRun: false, ttlDays: 7, now: NOW });
  assert.equal(done.ttl_days, 7);
  for (const dir of [oldDir, stoppedDir]) {
    assert.equal(fs.existsSync(path.join(dir, 'prompt-inline.md')), false);
    assert.equal(fs.existsSync(path.join(dir, 'context.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'stdout.jsonl')), false);
    assert.ok(fs.existsSync(path.join(dir, 'receipt.json')) && fs.existsSync(path.join(dir, 'review-summary.md')));
    assert.equal(fs.existsSync(path.join(dir, 'output.log')), false);
  }
  for (const name of ['prompt-inline.md', 'context.json', 'stdout.jsonl']) assert.equal(fs.existsSync(path.join(freshDir, name)), true, `${name} kept before TTL`);
  assert.equal(size(path.join(freshDir, 'output.log')), 3 * KIB, 'fresh ticket below the shrink threshold is untouched');
  // 自定义 TTL 缩短后新鲜票才被清理。
  assert.equal(pruneTerminalRuns(store, { dryRun: false, ttlDays: 7, now: NOW }).deleted.length, 0);
  const shorter = pruneTerminalRuns(store, { dryRun: false, ttlDays: 0, now: NOW + 1 });
  assert.deepEqual(shorter.deleted.map((d) => d.ticket_id), ['T-FRESH', 'T-FRESH', 'T-FRESH', 'T-FRESH']);
});

test('ticket-scoped GC previews and changes only the requested runs', (t) => {
  const { store, add } = fixture(t);
  const selected = add('T-SELECTED', 'merged', { logBytes: 512 * KIB });
  const other = add('T-OTHER', 'merged', { updatedAt: OLD, logBytes: 512 * KIB, temp: true });
  const preview = pruneTerminalRuns(store, { dryRun: true, now: NOW, ticketIds: ['T-SELECTED'] });
  assert.deepEqual(preview.shrunk.map((c) => c.ticket_id), ['T-SELECTED']);
  assert.equal(preview.deleted.length, 0);
  assert.equal(preview.reclaimable_bytes, 512 * KIB - RUNS_LOG_TAIL_BYTES);
  const done = pruneTerminalRuns(store, { dryRun: false, now: NOW, ticketIds: ['T-SELECTED'] });
  assert.deepEqual(done.shrunk.map((c) => c.ticket_id), ['T-SELECTED']);
  assert.equal(done.deleted.length, 0);
  assert.equal(size(path.join(selected, 'output.log')), RUNS_LOG_TAIL_BYTES);
  assert.equal(size(path.join(other, 'output.log')), 512 * KIB);
  assert.equal(fs.existsSync(path.join(other, 'context.json')), true);
});

test('two dispatches sharing a run directory count an expired log only once', (t) => {
  const { store, add } = fixture(t);
  const runDir = add('T-SHARED', 'stopped', { updatedAt: OLD });
  store.insertDispatch({ ...store.dispatch('D-T-SHARED')!, dispatch_id: 'D-RETRY', receipt_path: path.join(runDir, 'retry.json') });
  appendTieredLedgerEntry(store.dbDir, { ...readAllLedgerEntries(store.dbDir)[0]!, dispatch_id: 'D-RETRY' });

  const preview = pruneTerminalRuns(store, { dryRun: true, now: NOW });
  assert.equal(preview.deleted.length, 1);
  assert.equal(preview.reclaimable_bytes, 3 * KIB);
  assert.deepEqual(pruneTerminalRuns(store, { dryRun: false, now: NOW }).deleted, preview.deleted);
});

test('Windows run paths match across drive and directory casing', { skip: process.platform !== 'win32' }, (t) => {
  const { store, add } = fixture(t);
  const runDir = add('T-CASE', 'stopped', { updatedAt: OLD });
  const changedCase = runDir.toUpperCase().replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
  const update = store.db.prepare('UPDATE dispatches SET receipt_path=? WHERE dispatch_id=?');
  update.run(path.join(changedCase, 'receipt.json'), 'D-T-CASE');
  assert.equal(pruneTerminalRuns(store, { dryRun: true, now: NOW }).reclaimable_bytes, 3 * KIB);

  store.insertDispatch({ ...store.dispatch('D-T-CASE')!, dispatch_id: 'D-CASE-RETRY', receipt_path: path.join(runDir, 'retry.json') });
  appendTieredLedgerEntry(store.dbDir, { ...readAllLedgerEntries(store.dbDir)[0]!, dispatch_id: 'D-CASE-RETRY' });
  const preview = pruneTerminalRuns(store, { dryRun: true, now: NOW });
  assert.equal(preview.deleted.length, 1);
  assert.equal(preview.reclaimable_bytes, 3 * KIB);
});

test('TTL deletion tolerates a log removed after its size was read', (t) => {
  const { store, add } = fixture(t);
  const runDir = add('T-VANISHED', 'stopped', { updatedAt: OLD });
  const log = path.join(runDir, 'output.log');
  const stat = fs.statSync;
  let vanished = false;
  t.mock.method(fs, 'statSync', (file: fs.PathLike) => {
    const result = stat(file);
    if (String(file).toLowerCase() === log.toLowerCase() && !vanished) {
      fs.unlinkSync(log);
      vanished = true;
    }
    return result;
  });
  pruneTerminalRuns(store, { dryRun: false, now: NOW });
  assert.ok(vanished);
  assert.equal(fs.existsSync(log), false);
});

test('active, parked, cancel-uncertain and guarded tickets are never touched', (t) => {
  const { store, add } = fixture(t);
  const guards: Array<[string, TicketRecord['state'], Record<string, unknown>, string]> = [
    ['T-RUN', 'running', { updatedAt: OLD, logBytes: 512 * KIB }, 'in_flight'],
    ['T-WAIT', 'waiting_human', { updatedAt: OLD, logBytes: 512 * KIB }, 'in_flight'],
    ['T-CU', 'cancel_uncertain', { updatedAt: OLD, logBytes: 512 * KIB }, 'in_flight'],
    ['T-PENDING', 'merged', { updatedAt: OLD, logBytes: 512 * KIB, settled: false }, 'ledger_pending'],
    ['T-LEGACY', 'merged', { updatedAt: OLD, logBytes: 512 * KIB, markerOnly: true }, 'ledger_pending'],
    ['T-PID', 'merged', { updatedAt: OLD, logBytes: 512 * KIB }, 'pid_file_present'],
  ];
  const dirs = new Map<string, string>();
  for (const [id, state, opts] of guards) dirs.set(id, add(id, state, opts as never));
  fs.writeFileSync(path.join(dirs.get('T-PID')!, 'worker.pid'), '4242');
  dirs.set('T-QUEUED', add('T-QUEUED', 'queued', { updatedAt: OLD, logBytes: 512 * KIB }));
  // 未决卡：合入票仍有待裁决卡时不得收缩。
  add('T-CARD', 'merged', { updatedAt: OLD, logBytes: 512 * KIB });
  store.putCard({ id: 'card:T-CARD:ask:1', ticket_id: 'T-CARD', expected_revision: 1, kind: 'ask', title: '待裁决', body: 'D-CARD', options_json: null, decision: null, decided_at: null } satisfies CardRecord);

  const done = pruneTerminalRuns(store, { dryRun: false, ttlDays: 7, now: NOW });
  assert.equal(done.shrunk.length, 0);
  assert.equal(done.deleted.length, 0);
  assert.equal(done.reclaimable_bytes, 0);
  const reasons = Object.fromEntries(done.skipped.map((s) => [s.ticket_id, s.reason]));
  assert.deepEqual(reasons, { 'T-PENDING': 'ledger_pending', 'T-LEGACY': 'ledger_pending', 'T-PID': 'pid_file_present', 'T-CARD': 'open_card' });
  for (const id of guards.map(([id]) => id)) assert.equal(size(path.join(dirs.get(id)!, 'output.log')), 512 * KIB, `${id} log untouched`);
});

test('ticket directory cleanup only removes expired context and stream logs, never the prompt spec', (t) => {
  const { store, add, dir } = fixture(t);
  add('T-OLD', 'merged', { updatedAt: OLD, logBytes: 1024 });
  const ticketDir = path.join(store.dbDir, 'tickets', 'v2', 'T-OLD');
  fs.mkdirSync(ticketDir, { recursive: true });
  for (const name of ['prompt.md', 'context.json', 'verify.log', 'receipt.json']) fs.writeFileSync(path.join(ticketDir, name), 'x'.repeat(2048));
  const ticketDirOf = (id: string): string | null => (id === 'T-OLD' ? ticketDir : path.join(dir, 'missing'));
  const preview = pruneTerminalRuns(store, { dryRun: true, now: NOW, ticketDirOf });
  assert.equal(preview.reclaimable_bytes, 5120);
  assert.deepEqual(fs.readdirSync(ticketDir).sort(), ['context.json', 'prompt.md', 'receipt.json', 'verify.log']);
  const done = pruneTerminalRuns(store, { dryRun: false, now: NOW, ticketDirOf });
  assert.deepEqual(done.deleted.map((d) => path.basename(d.file)).sort(), ['context.json', 'output.log', 'verify.log']);
  assert.deepEqual(fs.readdirSync(ticketDir).sort(), ['prompt.md', 'receipt.json']);
});
