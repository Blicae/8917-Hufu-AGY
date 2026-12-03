import fs from 'node:fs';
import path from 'node:path';
import { ledgerMetaKey } from './ledger-tiering.ts';
import type { HufuStore } from './store.ts';
import type { TicketRecord } from './types.ts';

/** 终态票据的 runs 目录收缩与 TTL 清理：永久保留 receipt.json 与 review-summary.md，只动大流日志与临时文件。 */
export interface RunsGcOptions {
  dryRun: boolean;
  ttlDays?: number;
  now?: number;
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
function tailOf(file: string, size: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(size, RUNS_LOG_TAIL_BYTES));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}
function trimLog(file: string, size: number, now: number): number {
  const note = `[hufu runs-gc ${new Date(now).toISOString()}] 前 ${size - RUNS_LOG_TAIL_BYTES} 字节已裁剪，仅保留末尾日志\n`;
  const body = tailOf(file, size).slice(-(RUNS_LOG_TAIL_BYTES - Buffer.byteLength(note)));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${note}${body}`);
  fs.renameSync(tmp, file);
  return fs.statSync(file).size;
}
function listFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(dir, e.name));
  } catch { return []; }
}

/** 票据的派发账本行与（合入票）汇总行都已提交标记，才允许收缩其 runs 日志。 */
export function ledgerSettled(store: HufuStore, ticketId: string, state: string): boolean {
  const has = (key: string): boolean => store.db.prepare('SELECT 1 FROM meta WHERE key=?').get(key) !== undefined;
  const unfinished = store.db.prepare(`SELECT dispatch_id FROM dispatches WHERE ticket_id=? AND finished_at IS NOT NULL`).all(ticketId) as Array<{ dispatch_id: string }>;
  if (unfinished.some((d) => !has(ledgerMetaKey.dispatch(d.dispatch_id)))) return false;
  return state !== 'merged' || has(ledgerMetaKey.ticket(ticketId));
}

export function pruneTerminalRuns(store: HufuStore, opts: RunsGcOptions): RunsGcResult {
  const ttlDays = opts.ttlDays ?? DEFAULT_RUNS_TTL_DAYS, now = opts.now ?? Date.now();
  const res: RunsGcResult = { dry_run: opts.dryRun, ttl_days: ttlDays, reclaimable_bytes: 0, shrunk: [], deleted: [], skipped: [] };
  const runsRoot = path.resolve(store.dbDir, 'runs');
  const runDirs = new Map<string, string[]>();
  for (const d of store.db.prepare('SELECT ticket_id, receipt_path FROM dispatches').all() as Array<{ ticket_id: string; receipt_path: string }>) {
    const dir = path.resolve(path.dirname(d.receipt_path));
    if (dir.startsWith(`${runsRoot}${path.sep}`)) runDirs.set(d.ticket_id, [...(runDirs.get(d.ticket_id) ?? []), dir]);
  }
  const openCards = new Set(store.listOpenCards().map((card) => card.ticket_id));
  const shrinkable = (t: TicketRecord, dirs: string[]): boolean => {
    if (store.hasInflight(t.id)) { res.skipped.push({ ticket_id: t.id, reason: 'in_flight' }); return false; }
    if (openCards.has(t.id)) { res.skipped.push({ ticket_id: t.id, reason: 'open_card' }); return false; }
    if (dirs.some((dir) => PID_FILES.some((f) => sizeOf(path.join(dir, f)) !== null))) { res.skipped.push({ ticket_id: t.id, reason: 'pid_file_present' }); return false; }
    if (!ledgerSettled(store, t.id, t.state)) { res.skipped.push({ ticket_id: t.id, reason: 'ledger_pending' }); return false; }
    return true;
  };
  const expired = (t: TicketRecord): boolean => { const at = Date.parse(t.updated_at); return Number.isFinite(at) && now - at > ttlDays * 86_400_000; };
  const change = (list: RunsGcChange[], c: RunsGcChange): void => { list.push(c); res.reclaimable_bytes += c.bytes; };
  for (const t of store.listTickets()) {
    if (!SHRINKABLE.has(t.state)) continue;
    const dirs = runDirs.get(t.id) ?? [];
    const ticketDir = opts.ticketDirOf?.(t.id) ?? null;
    if (!dirs.length && !ticketDir) continue;
    if (!shrinkable(t, dirs)) continue;
    for (const dir of dirs) {
      for (const file of listFiles(dir)) {
        const name = path.basename(file);
        if (name === 'receipt.json' || name === 'review-summary.md') continue;
        const size = sizeOf(file);
        if (size === null) continue;
        if (STREAM_LOG_RE.test(name) && size > RUNS_LOG_TAIL_BYTES) {
          if (!opts.dryRun) trimLog(file, size, now);
          change(res.shrunk, { ticket_id: t.id, file, bytes: size - Math.min(size, RUNS_LOG_TAIL_BYTES), after_bytes: Math.min(size, RUNS_LOG_TAIL_BYTES) });
        } else if (expired(t) && TEMP_FILE_RE.test(name)) {
          if (!opts.dryRun) fs.unlinkSync(file);
          change(res.deleted, { ticket_id: t.id, file, bytes: size });
        }
      }
    }
    // 票据目录里只清 TTL 到期的临时上下文与大流日志；prompt.md 是票据规格，永久保留。
    for (const file of ticketDir ? listFiles(ticketDir) : []) {
      const name = path.basename(file), size = sizeOf(file);
      if (size !== null && expired(t) && (name === 'context.json' || /\.jsonl$/.test(name) || /\.log$/.test(name))) {
        if (!opts.dryRun) fs.unlinkSync(file);
        change(res.deleted, { ticket_id: t.id, file, bytes: size });
      }
    }
  }
  return res;
}
