import fs from 'node:fs';
import path from 'node:path';
export * from './cli-usage.ts';

export interface TokenLedgerEntry {
  ts: string; repo: string; host: string; ticket_id: string; dispatch_id: string; role: string; executor: string; family: string;
  model_version: string | null; thinking: string | null; duration_ms: number | null;
  input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; state: string;
}
export interface LedgerFilter { sinceIso?: string; repo?: string; host?: string; executor?: string }
export interface LedgerTotals { runs: number; total_input_tokens: number | null; total_output_tokens: number | null; total_cache_read_tokens: number | null }
export interface LedgerSummary extends LedgerTotals { by_host: Record<string, LedgerTotals>; by_executor: Record<string, LedgerTotals>; by_repo: Record<string, LedgerTotals> }

interface Slot { sum: number; seen: boolean }
interface MutableTotals { runs: number; input: Slot; output: Slot; cache: Slot }
const LEDGER_STRINGS = ['ts', 'repo', 'host', 'ticket_id', 'dispatch_id', 'role', 'executor', 'family', 'state'] as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonNegInt = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && Number.isSafeInteger(Math.floor(v)) ? Math.floor(v) : null);
const asText = (v: unknown): string => (typeof v === 'string' ? v : '');
const addNum = (slot: Slot, n: number | null): void => { if (n !== null && Number.isSafeInteger(slot.sum + n)) { slot.seen = true; slot.sum += n; } };

function canonicalize(e: TokenLedgerEntry | Record<string, unknown>): TokenLedgerEntry {
  return {
    ts: asText(e.ts), repo: asText(e.repo), host: asText(e.host), ticket_id: asText(e.ticket_id),
    dispatch_id: asText(e.dispatch_id), role: asText(e.role), executor: asText(e.executor), family: asText(e.family),
    model_version: typeof e.model_version === 'string' ? e.model_version : null,
    thinking: typeof e.thinking === 'string' ? e.thinking : null,
    duration_ms: typeof e.duration_ms === 'number' && Number.isFinite(e.duration_ms) && e.duration_ms >= 0 ? e.duration_ms : null,
    input_tokens: nonNegInt(e.input_tokens), output_tokens: nonNegInt(e.output_tokens), cache_read_tokens: nonNegInt(e.cache_read_tokens),
    state: asText(e.state),
  };
}

export function appendLedgerEntry(filePath: string, entry: TokenLedgerEntry): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let needLeadingNl = false;
  try {
    const st = fs.statSync(filePath);
    if (st.size > 0) {
      const fd = fs.openSync(filePath, 'r');
      try {
        const tail = Buffer.allocUnsafe(1);
        if (fs.readSync(fd, tail, 0, 1, st.size - 1) === 1 && tail[0] !== 0x0a) needLeadingNl = true;
      } finally { fs.closeSync(fd); }
    }
  } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  fs.appendFileSync(filePath, `${needLeadingNl ? '\n' : ''}${JSON.stringify(canonicalize(entry))}\n`, { encoding: 'utf8', flag: 'a' });
}

export function readLedgerEntries(filePath: string): TokenLedgerEntry[] {
  let raw: string;
  try { raw = fs.readFileSync(filePath, 'utf8'); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; throw err; }
  const out: TokenLedgerEntry[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.replace(/^[ \t\r\uFEFF]+|[ \t\r]+$/g, '');
    if (!trimmed) continue;
    try {
      const val: unknown = JSON.parse(trimmed);
      if (isRecord(val) && LEDGER_STRINGS.every((k) => typeof val[k] === 'string')) out.push(canonicalize(val));
    } catch {}
  }
  return out;
}

const newMutable = (): MutableTotals => ({ runs: 0, input: { sum: 0, seen: false }, output: { sum: 0, seen: false }, cache: { sum: 0, seen: false } });
const freeze = (t: MutableTotals): LedgerTotals => ({
  runs: t.runs, total_input_tokens: t.input.seen ? t.input.sum : null, total_output_tokens: t.output.seen ? t.output.sum : null, total_cache_read_tokens: t.cache.seen ? t.cache.sum : null,
});

export function summarizeLedger(entries: readonly TokenLedgerEntry[], filter?: LedgerFilter): LedgerSummary {
  const all = newMutable(), byHost = new Map<string, MutableTotals>(), byExecutor = new Map<string, MutableTotals>(), byRepo = new Map<string, MutableTotals>();
  const bump = (t: MutableTotals, e: TokenLedgerEntry) => {
    t.runs++; addNum(t.input, nonNegInt(e.input_tokens)); addNum(t.output, nonNegInt(e.output_tokens)); addNum(t.cache, nonNegInt(e.cache_read_tokens));
  };
  const take = (m: Map<string, MutableTotals>, k: string) => { let c = m.get(k); if (!c) { c = newMutable(); m.set(k, c); } return c; };
  for (const e of entries) {
    if (filter) {
      if ((filter.repo !== undefined && e.repo !== filter.repo) || (filter.host !== undefined && e.host !== filter.host) || (filter.executor !== undefined && e.executor !== filter.executor)) continue;
      if (filter.sinceIso) { const s = Date.parse(filter.sinceIso), ts = Date.parse(e.ts); if (Number.isNaN(s) || Number.isNaN(ts) || ts < s) continue; }
    }
    bump(all, e); bump(take(byHost, e.host), e); bump(take(byExecutor, e.executor), e); bump(take(byRepo, e.repo), e);
  }
  const freezeMap = (m: Map<string, MutableTotals>) => Object.fromEntries([...m].map(([k, v]) => [k, freeze(v)]));
  return { ...freeze(all), by_host: freezeMap(byHost), by_executor: freezeMap(byExecutor), by_repo: freezeMap(byRepo) };
}
