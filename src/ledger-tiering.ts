import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { parseLedgerLine, type LedgerEntry } from './token-ledger.ts';
import type { HufuStore } from './store.ts';
import type { DispatchRecord, TicketRecord } from './types.ts';

/** 冷热三层账本：当月热 `ledger/YYYY-MM.jsonl` → 跨月 `ledger/YYYY-MM.jsonl.gz` → 可重建月度 `ledger/rollup.json`。 */
export interface RollupTotals { runs: number; input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; pass: number; rework: number }
export interface LedgerRollup {
  generated_at: string;
  months: Record<string, Record<string, Record<string, Record<string, { dispatch: RollupTotals; ticket_summary: RollupTotals }>>>>;
}
export type LedgerEntryKind = 'dispatch' | 'ticket_summary';

export const ledgerMetaKey = {
  dispatch: (dispatchId: string): string => `usage_ledger:${dispatchId}`,
  ticket: (ticketId: string): string => `ticket_summary_ledger:${ticketId}`,
};
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/, SHARD_RE = /^(\d{4}-\d{2})\.jsonl(\.gz)?$/, COMPACTED_AT = new Map<string, number>();
const errorCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;
const isEnoent = (err: unknown): boolean => errorCode(err) === 'ENOENT';
const nonEmpty = (line: string): boolean => line.trim() !== '';

const kindOf = (e: Pick<LedgerEntry, 'entry_kind'>): LedgerEntryKind => e.entry_kind === 'ticket_summary' ? 'ticket_summary' : 'dispatch';
const dedupKey = (e: Pick<LedgerEntry, 'entry_kind' | 'dispatch_id'>): string => `${kindOf(e)}\u0000${e.dispatch_id}`;
const ledgerDir = (dbDir: string): string => path.join(dbDir, 'ledger');
const rollupPath = (dbDir: string): string => path.join(ledgerDir(dbDir), 'rollup.json');
const legacyLedgerPath = (dbDir: string): string => path.join(dbDir, 'usage-ledger.jsonl');
const shardPath = (dbDir: string, month: string): string => path.join(ledgerDir(dbDir), `${month}.jsonl`);

export function ledgerMonth(ts: string, now = new Date()): string {
  const month = ts.slice(0, 7);
  return /^\d{4}-\d{2}/.test(ts) && MONTH_RE.test(month) ? month : `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}
function readText(file: string): string | null {
  try { return fs.readFileSync(file, 'utf8'); } catch (err) { if (isEnoent(err)) return null; throw err; }
}
/** 同月可能同时有 gzip 与迟到条目追加出的明文：先读 gzip 再读明文，由调用方按幂等键去重；都没有返回 null。 */
function readShardLines(dbDir: string, month: string): string[] | null {
  const plain = readText(shardPath(dbDir, month));
  let packed: Buffer | null = null;
  try { packed = fs.readFileSync(`${shardPath(dbDir, month)}.gz`); } catch (err) { if (!isEnoent(err)) throw err; }
  if (plain === null && packed === null) return null;
  return [...(packed ? gunzipSync(packed).toString('utf8').split('\n').filter(nonEmpty) : []), ...(plain ? plain.split('\n').filter(nonEmpty) : [])];
}
function writeAtomic(file: string, data: Buffer | string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } finally { removeTemp(tmp); }
}
function removeTemp(tmp: string): void {
  try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件清理失败时保留原始写入异常。 */ }
}

function ownerExited(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (err) { return errorCode(err) === 'ESRCH'; }
}
function removeLockOwner(dir: string, owner?: string): void {
  if (owner) {
    try { fs.unlinkSync(path.join(dir, owner)); } catch (err) { if (!isEnoent(err)) throw err; }
  }
  // 只删除空目录。迟到的回收者既删不到新所有者的文件，也删不了新锁目录。
  try { fs.rmdirSync(dir); } catch (err) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EBUSY', 'EPERM', 'EACCES'].includes(errorCode(err) ?? '')) throw err; }
}
function reapLedgerLock(lock: string): void {
  let owner: string | undefined;
  try { [owner] = fs.readdirSync(lock); } catch (err) {
    if (isEnoent(err)) return;
    if (errorCode(err) !== 'ENOTDIR') throw err;
    // 兼容升级前的 PID 文件；unlink 不会移除已经发布的新锁目录。
    try {
      const pid = Number(readText(lock));
      if (ownerExited(pid) || (!pid && Date.now() - fs.statSync(lock).mtimeMs > 60_000)) fs.unlinkSync(lock);
    } catch (legacyErr) { if (!['ENOENT', 'EISDIR', 'EPERM'].includes(errorCode(legacyErr) ?? '')) throw legacyErr; }
    return;
  }
  if (!owner || ownerExited(Number(owner.split('-')[0]))) removeLockOwner(lock, owner);
}
function withLedgerLock<T>(dbDir: string, fn: () => T): T {
  const dir = ledgerDir(dbDir), lock = path.join(dir, '.writer.lock');
  fs.mkdirSync(dir, { recursive: true });
  const candidate = fs.mkdtempSync(path.join(dir, '.writer-'));
  const owner = `${process.pid}-${path.basename(candidate)}`, wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 10_000;
  let acquired = false;
  try {
    fs.writeFileSync(path.join(candidate, owner), '');
    // 原子发布非空目录；rename 无法覆盖另一个所有者持有的非空目录。
    for (;;) {
      try { fs.renameSync(candidate, lock); acquired = true; break; } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EPERM', 'EACCES'].includes(errorCode(err) ?? '')) throw err;
      }
      reapLedgerLock(lock);
      if (Date.now() >= deadline) throw new Error('ledger writer lock timeout');
      Atomics.wait(wait, 0, 0, 10);
    }
    return fn();
  } finally {
    removeLockOwner(acquired ? lock : candidate, owner);
  }
}

function appendLocked(dbDir: string, entry: LedgerEntry): void {
  const file = shardPath(dbDir, ledgerMonth(entry.ts)), prev = readText(file);
  fs.appendFileSync(file, `${prev && !prev.endsWith('\n') ? '\n' : ''}${JSON.stringify(entry)}\n`, { flush: true });
  const last = COMPACTED_AT.get(dbDir) ?? 0;
  if (Date.now() - last >= 60_000) { compactClosedMonthFiles(dbDir); COMPACTED_AT.set(dbDir, Date.now()); }
  writeRollup(dbDir, new Date());
}

/** 追加与压缩共用跨进程互斥；fsync 和 rollup 落盘后才算完成。 */
export function appendTieredLedgerEntry(dbDir: string, entry: LedgerEntry): void {
  withLedgerLock(dbDir, () => appendLocked(dbDir, entry));
}

/**
 * 幂等落账：先写账本文件，再提交 SQLite 标记。两步间崩溃时重启会先核查分片再补写或补标，不丢行。
 * mark() 只做数据库写入；文件 I/O 永远发生在 SQLite 事务之外。
 */
export function appendLedgerOnce(dbDir: string, entry: LedgerEntry, mark: () => void): 'written' | 'duplicate' {
  const outcome = withLedgerLock(dbDir, () => {
    const entries = readAllLedgerEntries(dbDir), key = dedupKey(entry);
    if (entries.some((e) => dedupKey(e) === key)) {
      writeRollup(dbDir, new Date(), entries);
      return 'duplicate';
    }
    appendLocked(dbDir, entry);
    return 'written';
  });
  mark();
  return outcome;
}

/** 双读兼容：旧单文件 + 未压缩分片 + gzip 分片，按 (entry_kind, dispatch_id) 去重，先出现者胜。 */
export function readAllLedgerEntries(dbDir: string): LedgerEntry[] {
  const seen = new Set<string>(), out: LedgerEntry[] = [];
  const take = (lines: readonly string[]): void => {
    for (const line of lines) {
      const e = parseLedgerLine(line);
      if (!e || seen.has(dedupKey(e))) continue;
      seen.add(dedupKey(e)); out.push(e);
    }
  };
  take((readText(legacyLedgerPath(dbDir)) ?? '').split('\n'));
  let names: string[] = [];
  try { names = fs.readdirSync(ledgerDir(dbDir)); } catch (err) { if (!isEnoent(err)) throw err; }
  const months = [...new Set(names.map((n) => SHARD_RE.exec(n)?.[1]).filter((m): m is string => m !== undefined))].sort();
  for (const month of months) take(readShardLines(dbDir, month) ?? []);
  return out;
}

const emptyTotals = (): RollupTotals => ({ runs: 0, input_tokens: null, output_tokens: null, cache_read_tokens: null, pass: 0, rework: 0 });
const addToken = (cur: number | null, n: number | null): number | null => (n === null ? cur : cur === null ? n : cur + n);
const mergePassed = (e: LedgerEntry): boolean => e.merge_outcome === 'clean_pass' || e.merge_outcome === 'rework_pass' || e.merge_outcome === 'human_override';

/** 月 × 仓 × 主机 × 执行器预聚合；dispatch 与 ticket_summary 分开统计，可由全量条目随时重建。 */
export function buildLedgerRollup(entries: readonly LedgerEntry[], generatedAt: string): LedgerRollup {
  const months: LedgerRollup['months'] = {};
  for (const e of entries) {
    const kind = kindOf(e), executor = kind === 'ticket_summary' ? e.coding_executor || e.executor : e.executor;
    const cell = (months[ledgerMonth(e.ts)] ??= {})[e.repo] ??= {};
    const byExecutor = (cell[e.host] ??= {});
    const t = (byExecutor[executor] ??= { dispatch: emptyTotals(), ticket_summary: emptyTotals() })[kind];
    t.runs += 1;
    t.input_tokens = addToken(t.input_tokens, e.input_tokens);
    t.output_tokens = addToken(t.output_tokens, e.output_tokens);
    t.cache_read_tokens = addToken(t.cache_read_tokens, e.cache_read_tokens);
    if (kind === 'dispatch') { if (e.state === 'pass' || e.state === 'done') t.pass += 1; if (e.role === 'review' && e.state === 'fail') t.rework += 1; }
    else { if (mergePassed(e)) t.pass += 1; if (e.merge_outcome === 'rework_pass') t.rework += 1; }
  }
  return { generated_at: generatedAt, months };
}
export function readLedgerRollup(dbDir: string): LedgerRollup | null {
  const raw = readText(rollupPath(dbDir));
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return typeof v === 'object' && v !== null && typeof (v as LedgerRollup).generated_at === 'string' && typeof (v as LedgerRollup).months === 'object' && (v as LedgerRollup).months !== null ? v as LedgerRollup : null;
  } catch { return null; }
}

function writeRollup(dbDir: string, now: Date, entries = readAllLedgerEntries(dbDir)): void {
  const rollup = buildLedgerRollup(entries, now.toISOString());
  if (!rollupMatches(dbDir, rollup)) writeAtomic(rollupPath(dbDir), JSON.stringify(rollup));
}
function rollupMatches(dbDir: string, rollup: LedgerRollup): boolean {
  return JSON.stringify(readLedgerRollup(dbDir)?.months) === JSON.stringify(rollup.months);
}

/** 旧库标记只有与实际账本行相符才可跳过，顺带恢复上次未发布的汇总。 */
export function readBackedLedgerMarkers(store: HufuStore): Set<string> {
  const entries = readAllLedgerEntries(store.dbDir), now = new Date();
  if (entries.length && !rollupMatches(store.dbDir, buildLedgerRollup(entries, now.toISOString()))) {
    withLedgerLock(store.dbDir, () => writeRollup(store.dbDir, now));
  }
  const present = new Set(entries.map((e) => kindOf(e) === 'dispatch'
    ? ledgerMetaKey.dispatch(e.dispatch_id)
    : ledgerMetaKey.ticket(e.dispatch_id.slice('ticket_summary:'.length))));
  const stored = store.db.prepare("SELECT key FROM meta WHERE key GLOB 'usage_ledger:*' OR key GLOB 'ticket_summary_ledger:*'").all() as Array<{ key: string }>;
  return new Set(stored.map(({ key }) => key).filter((key) => present.has(key)));
}

/** 跨月收口：临时 gzip → 校验解压行数一致 → rename → 删明文。调用方必须持有写锁。 */
function compactClosedMonthFiles(dbDir: string, now = new Date()): number {
  const current = ledgerMonth(now.toISOString());
  let names: string[];
  try { names = fs.readdirSync(ledgerDir(dbDir)); } catch (err) { if (isEnoent(err)) return 0; throw err; }
  const closed = names.filter((n) => n.endsWith('.jsonl')).map((n) => SHARD_RE.exec(n)?.[1]).filter((m): m is string => m !== undefined && m < current).sort();
  let compacted = 0;
  for (const month of closed) {
    const plain = shardPath(dbDir, month), gz = `${plain}.gz`;
    // 明文与 gzip 并存时合并两边的行再重写 gzip；上次在 rename 与删除明文之间中断也走这里。
    const seen = new Set<string>();
    const lines = (readShardLines(dbDir, month) ?? []).filter((line) => { const e = parseLedgerLine(line); if (!e || seen.has(dedupKey(e))) return false; seen.add(dedupKey(e)); return true; });
    if (!lines.length) continue;
    const tmp = `${gz}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmp, gzipSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8')), { flush: true });
      const restored = gunzipSync(fs.readFileSync(tmp)).toString('utf8').split('\n').filter(nonEmpty);
      if (restored.length !== lines.length) throw new Error(`ledger compaction verify failed: ${month}`);
      fs.renameSync(tmp, gz);
    } finally { removeTemp(tmp); }
    fs.unlinkSync(plain);
    compacted += 1;
  }
  return compacted;
}

export function compactClosedMonths(dbDir: string, now = new Date()): number {
  return withLedgerLock(dbDir, () => {
    const compacted = compactClosedMonthFiles(dbDir, now);
    writeRollup(dbDir, now);
    return compacted;
  });
}

/** 派发终态账本行；调用方负责在 SQLite 事务之外调用。 */
export function dispatchLedgerEntry(row: DispatchRecord, ticket: TicketRecord | undefined, extras: { reasoning_tokens: number | null; post_commit_linger_ms: number | null }, failureKind: LedgerEntry['failure_kind'], repo: string): LedgerEntry {
  return {
    ts: row.finished_at ?? row.created_at, repo, host: row.host,
    ticket_id: row.ticket_id, dispatch_id: row.dispatch_id, role: row.role,
    executor: row.executor, family: row.family, state: row.state, entry_kind: 'dispatch',
    model_version: row.model_version ?? null, thinking: row.thinking ?? null,
    duration_ms: row.duration_ms ?? null, input_tokens: row.input_tokens ?? null,
    output_tokens: row.output_tokens ?? null, cache_read_tokens: row.cache_read_tokens ?? null,
    stream_id: ticket?.stream_id ?? null, allowed_files_count: ticket?.allowed_files?.length ?? null,
    reasoning_tokens: extras.reasoning_tokens, post_commit_linger_ms: extras.post_commit_linger_ms,
    failure_kind: failureKind,
  };
}
