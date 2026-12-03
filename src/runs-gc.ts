import fs from 'node:fs';
import path from 'node:path';
import { readAllLedgerEntries } from './ledger-tiering.ts';
import type { HufuStore } from './store.ts';
import type { TokenLedgerEntry } from './token-ledger.ts';
import type { TicketRecord } from './types.ts';
import { normFsPath } from './workspace.ts';

/** 终态票据的 runs 目录收缩与 TTL 清理：永久保留 receipt.json 与 review-summary.md，只动大流日志与临时文件。 */
export interface RunsGcOptions {
  dryRun: boolean;
  ttlDays?: number;
  now?: number;
  ticketIds?: readonly string[];
  /** 票据目录定位（含临时 context.json）；未提供则只处理 runs 目录。 */
  ticketDirOf?: (ticketId: string) => string | null;
}
export interface RunsGcChange { ticket_id: string; file: string; bytes: number; after_bytes?: number }
export interface RunsGcResult {
  dry_run: boolean; ttl_days: number; reclaimable_bytes: number;
  shrunk: RunsGcChange[]; deleted: RunsGcChange[]; skipped: Array<{ ticket_id: string; reason: string }>;
}

export const RUNS_LOG_TAIL_BYTES = 64 * 1024;
export const DEFAULT_RUNS_TTL_DAYS = 7;
const SHRINKABLE = new Set(['merged', 'stopped']);
const TEMP_FILE_RE = /^(?:prompt.*\.md|context\.json|.*\.jsonl|raw.*)$/, STREAM_LOG_RE = /(?:\.log|^raw)/, PID_FILES = ['worker.pid', 'child.pid'] as const;

function sizeOf(file: string): number | null {
  try { return fs.statSync(file).size; } catch { return null; }
}
function tailOf(file: string, size: number): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(size, RUNS_LOG_TAIL_BYTES));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf;
  } finally { fs.closeSync(fd); }
}
function trimLog(file: string, size: number, now: number): number {
  const note = Buffer.from(`[hufu runs-gc ${new Date(now).toISOString()}] 前 ${size - RUNS_LOG_TAIL_BYTES} 字节已裁剪，仅保留末尾日志\n`);
  const tail = tailOf(file, size), body = tail.subarray(tail.length - Math.max(0, RUNS_LOG_TAIL_BYTES - note.length));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, Buffer.concat([note, body]));
  fs.renameSync(tmp, file);
  return fs.statSync(file).size;
}
function listFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(dir, e.name));
  } catch { return []; }
}

/** 只有实际账本行齐全才放行，旧版仅有 SQLite 标记的空账不能作为清理依据。 */
export function ledgerSettled(store: HufuStore, ticketId: string, state: string, entries = readAllLedgerEntries(store.dbDir)): boolean {
  const keys = new Set(entries.map((e: TokenLedgerEntry) => `${e.entry_kind === 'ticket_summary' ? 'ticket_summary' : 'dispatch'}\0${e.dispatch_id}`));
  const finished = store.db.prepare(`SELECT dispatch_id FROM dispatches WHERE ticket_id=? AND finished_at IS NOT NULL`).all(ticketId) as Array<{ dispatch_id: string }>;
  if (finished.some((d) => !keys.has(`dispatch\0${d.dispatch_id}`))) return false;
  return state !== 'merged' || keys.has(`ticket_summary\0ticket_summary:${ticketId}`);
}

export function pruneTerminalRuns(store: HufuStore, opts: RunsGcOptions): RunsGcResult {
  const ttlDays = opts.ttlDays ?? DEFAULT_RUNS_TTL_DAYS, now = opts.now ?? Date.now();
  const res: RunsGcResult = { dry_run: opts.dryRun, ttl_days: ttlDays, reclaimable_bytes: 0, shrunk: [], deleted: [], skipped: [] };
  const resolveRunDir = process.platform === 'win32' ? normFsPath : path.resolve;
  const runsRoot = resolveRunDir(path.join(store.dbDir, 'runs'));
  const runDirs = new Map<string, Set<string>>();
  for (const d of store.db.prepare('SELECT ticket_id, receipt_path FROM dispatches').all() as Array<{ ticket_id: string; receipt_path: string }>) {
    const dir = resolveRunDir(path.dirname(d.receipt_path));
    const rel = path.relative(runsRoot, dir);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    let dirs = runDirs.get(d.ticket_id);
    if (!dirs) runDirs.set(d.ticket_id, dirs = new Set());
    dirs.add(dir);
  }
  const openCards = new Set(store.listOpenCards().map((card) => card.ticket_id));
  const ledgerEntries = readAllLedgerEntries(store.dbDir);
  const shrinkable = (t: TicketRecord, dirs: string[]): boolean => {
    if (store.hasInflight(t.id)) { res.skipped.push({ ticket_id: t.id, reason: 'in_flight' }); return false; }
    if (openCards.has(t.id)) { res.skipped.push({ ticket_id: t.id, reason: 'open_card' }); return false; }
    if (dirs.some((dir) => PID_FILES.some((f) => sizeOf(path.join(dir, f)) !== null))) { res.skipped.push({ ticket_id: t.id, reason: 'pid_file_present' }); return false; }
    if (!ledgerSettled(store, t.id, t.state, ledgerEntries)) { res.skipped.push({ ticket_id: t.id, reason: 'ledger_pending' }); return false; }
    return true;
  };
  const expired = (t: TicketRecord): boolean => { const at = Date.parse(t.updated_at); return Number.isFinite(at) && now - at > ttlDays * 86_400_000; };
  const change = (list: RunsGcChange[], c: RunsGcChange): void => { list.push(c); res.reclaimable_bytes += c.bytes; };
  for (const t of store.listTickets()) {
    if (!SHRINKABLE.has(t.state) || (opts.ticketIds && !opts.ticketIds.includes(t.id))) continue;
    const dirs = [...(runDirs.get(t.id) ?? [])];
    const ticketDir = opts.ticketDirOf?.(t.id) ?? null;
    if (!dirs.length && !ticketDir) continue;
    if (!shrinkable(t, dirs)) continue;
    for (const dir of dirs) {
      for (const file of listFiles(dir)) {
        const name = path.basename(file);
        if (name === 'receipt.json' || name === 'review-summary.md') continue;
        const size = sizeOf(file);
        if (size === null) continue;
        if (expired(t) && (TEMP_FILE_RE.test(name) || STREAM_LOG_RE.test(name))) {
          if (!opts.dryRun) fs.rmSync(file, { force: true });
          change(res.deleted, { ticket_id: t.id, file, bytes: size });
        } else if (STREAM_LOG_RE.test(name) && size > RUNS_LOG_TAIL_BYTES) {
          const after = opts.dryRun ? RUNS_LOG_TAIL_BYTES : trimLog(file, size, now);
          change(res.shrunk, { ticket_id: t.id, file, bytes: size - after, after_bytes: after });
        }
      }
    }
    // 票据目录里只清 TTL 到期的临时上下文与大流日志；prompt.md 是票据规格，永久保留。
    for (const file of ticketDir ? listFiles(ticketDir) : []) {
      const name = path.basename(file), size = sizeOf(file);
      if (size !== null && expired(t) && (name === 'context.json' || /\.jsonl$/.test(name) || /\.log$/.test(name))) {
        if (!opts.dryRun) fs.rmSync(file, { force: true });
        change(res.deleted, { ticket_id: t.id, file, bytes: size });
      }
    }
  }
  return res;
}
