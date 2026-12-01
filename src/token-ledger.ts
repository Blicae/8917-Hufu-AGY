/** 跨仓跨机 JSONL 用量账本。缺失用量保持 null。 */
import fs from 'node:fs';
import path from 'node:path';

export * from './cli-usage.ts';

export interface TokenLedgerEntry {
  ts: string;
  repo: string;
  host: string;
  ticket_id: string;
  dispatch_id: string;
  role: string;
  executor: string;
  family: string;
  model_version: string | null;
  thinking: string | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  state: string;
}

export interface LedgerFilter {
  sinceIso?: string;
  repo?: string;
  host?: string;
  executor?: string;
}

export interface LedgerTotals {
  runs: number;
  total_input_tokens: number | null;
  total_output_tokens: number | null;
  total_cache_read_tokens: number | null;
}

export interface LedgerSummary extends LedgerTotals {
  by_host: Record<string, LedgerTotals>;
  by_executor: Record<string, LedgerTotals>;
  by_repo: Record<string, LedgerTotals>;
}

interface Slot { sum: number; seen: boolean }

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 只接受有限、非负、安全整数。字符串、布尔、负数和缺失一律是未确认。 */
function nonNegInt(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  const n = Math.floor(v);
  return Number.isSafeInteger(n) ? n : null;
}

function newSlot(): Slot { return { sum: 0, seen: false }; }
function addNum(slot: Slot, n: number | null): void {
  if (n === null) return;
  const next = slot.sum + n;
  if (!Number.isSafeInteger(next)) return;
  slot.seen = true;
  slot.sum = next;
}

function asText(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function asNullableString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function asDuration(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  return v;
}

function canonicalize(entry: TokenLedgerEntry | Record<string, unknown>): TokenLedgerEntry {
  return {
    ts: asText(entry.ts),
    repo: asText(entry.repo),
    host: asText(entry.host),
    ticket_id: asText(entry.ticket_id),
    dispatch_id: asText(entry.dispatch_id),
    role: asText(entry.role),
    executor: asText(entry.executor),
    family: asText(entry.family),
    model_version: asNullableString(entry.model_version),
    thinking: asNullableString(entry.thinking),
    duration_ms: asDuration(entry.duration_ms),
    input_tokens: nonNegInt(entry.input_tokens),
    output_tokens: nonNegInt(entry.output_tokens),
    cache_read_tokens: nonNegInt(entry.cache_read_tokens),
    state: asText(entry.state),
  };
}

const LEDGER_STRINGS = ['ts', 'repo', 'host', 'ticket_id', 'dispatch_id', 'role', 'executor', 'family', 'state'] as const;

function parseLedgerLine(line: string): TokenLedgerEntry | null {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (!isRecord(value)) return null;
  for (const key of LEDGER_STRINGS) if (typeof value[key] !== 'string') return null;
  return canonicalize(value);
}

/** 父目录不存在时递归创建。每次只追加一行，不回读、不改写已有行。路径由调用方传入。 */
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
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const line = `${needLeadingNl ? '\n' : ''}${JSON.stringify(canonicalize(entry))}\n`;
  fs.appendFileSync(filePath, line, { encoding: 'utf8', flag: 'a' });
}

/** 文件不存在时返回空数组。空行、半截行和无法识别的 JSON 跳过，不抛错。 */
export function readLedgerEntries(filePath: string): TokenLedgerEntry[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const out: TokenLedgerEntry[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.replace(/^[ \t\r\uFEFF]+|[ \t\r]+$/g, '');
    if (!trimmed) continue;
    const entry = parseLedgerLine(trimmed);
    if (entry) out.push(entry);
  }
  return out;
}

interface MutableTotals { runs: number; input: Slot; output: Slot; cache: Slot }

function newMutable(): MutableTotals {
  return { runs: 0, input: newSlot(), output: newSlot(), cache: newSlot() };
}

function bump(totals: MutableTotals, entry: TokenLedgerEntry): void {
  totals.runs++;
  addNum(totals.input, nonNegInt(entry.input_tokens));
  addNum(totals.output, nonNegInt(entry.output_tokens));
  addNum(totals.cache, nonNegInt(entry.cache_read_tokens));
}

function freeze(totals: MutableTotals): LedgerTotals {
  return {
    runs: totals.runs,
    total_input_tokens: totals.input.seen ? totals.input.sum : null,
    total_output_tokens: totals.output.seen ? totals.output.sum : null,
    total_cache_read_tokens: totals.cache.seen ? totals.cache.sum : null,
  };
}

function take(map: Map<string, MutableTotals>, key: string): MutableTotals {
  let cur = map.get(key);
  if (!cur) { cur = newMutable(); map.set(key, cur); }
  return cur;
}

function matches(entry: TokenLedgerEntry, filter?: LedgerFilter): boolean {
  if (!filter) return true;
  if (filter.repo !== undefined && entry.repo !== filter.repo) return false;
  if (filter.host !== undefined && entry.host !== filter.host) return false;
  if (filter.executor !== undefined && entry.executor !== filter.executor) return false;
  if (filter.sinceIso !== undefined && filter.sinceIso !== '') {
    const since = Date.parse(filter.sinceIso);
    const ts = Date.parse(entry.ts);
    if (Number.isNaN(since) || Number.isNaN(ts) || ts < since) return false;
  }
  return true;
}

export function summarizeLedger(entries: readonly TokenLedgerEntry[], filter?: LedgerFilter): LedgerSummary {
  const all = newMutable();
  const byHost = new Map<string, MutableTotals>();
  const byExecutor = new Map<string, MutableTotals>();
  const byRepo = new Map<string, MutableTotals>();
  for (const entry of entries) {
    if (!matches(entry, filter)) continue;
    bump(all, entry);
    bump(take(byHost, entry.host), entry);
    bump(take(byExecutor, entry.executor), entry);
    bump(take(byRepo, entry.repo), entry);
  }
  const freezeMap = (map: Map<string, MutableTotals>): Record<string, LedgerTotals> => {
    const out: Record<string, LedgerTotals> = {};
    for (const [key, totals] of map) out[key] = freeze(totals);
    return out;
  };
  return { ...freeze(all), by_host: freezeMap(byHost), by_executor: freezeMap(byExecutor), by_repo: freezeMap(byRepo) };
}
