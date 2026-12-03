import fs from 'node:fs';
import path from 'node:path';
import { extractCliUsage as extractBaseUsage, type CliUsageFormat, type CliUsageHint, type CliTokenUsage as BaseCliTokenUsage } from './cli-usage.ts';
import { readAllLedgerEntries } from './ledger-tiering.ts';
import type { AuditRecord, DispatchRecord, TicketRecord } from './types.ts';
export type { CliUsageFormat, CliUsageHint } from './cli-usage.ts';

export interface CliTokenUsage extends BaseCliTokenUsage { reasoning_tokens?: number | null }
export interface CliUsageExtract { usage: CliTokenUsage | null; assistant_text: string | null; format: CliUsageFormat }
export interface TokenLedgerEntry {
  ts: string; repo: string; host: string; ticket_id: string; dispatch_id: string; role: string; executor: string; family: string;
  model_version: string | null; thinking: string | null; duration_ms: number | null;
  input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; state: string;
  entry_kind?: 'dispatch' | 'ticket_summary';
  stream_id?: string | null; allowed_files_count?: number | null; diff_files?: number | null; diff_ins?: number | null; diff_del?: number | null;
  impl_ms?: number | null; verify_ms?: number | null; review_ms?: number | null; human_wait_ms?: number | null; rework_rounds?: number | null;
  failure_kind?: 'scope_violation' | 'typecheck_fail' | 'test_fail' | 'verify_timeout' | 'verify_fail' | 'review_blocker' | 'infra' | null;
  reasoning_tokens?: number | null; post_commit_linger_ms?: number | null;
  merge_outcome?: 'clean_pass' | 'rework_pass' | 'human_override' | 'stopped' | 'failed' | null;
  coding_executor?: string | null; review_executor?: string | null;
  policy_hash?: string | null; capsule_ids?: string[] | null;
}
export type LedgerEntry = TokenLedgerEntry;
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

function jsonObjects(raw: string): Record<string, unknown>[] {
  const values: unknown[] = [];
  let start = -1, depth = 0, quoted = false, escaped = false, lineStart = true;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (start < 0) {
      if ((c === '{' || c === '[') && lineStart) { start = i; depth = 1; quoted = false; escaped = false; }
      else if (c === '\n') lineStart = true;
      else if (c !== ' ' && c !== '\t' && c !== '\r') lineStart = false;
      continue;
    }
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') { quoted = true; continue; }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
    if (depth !== 0) continue;
    try { values.push(JSON.parse(raw.slice(start, i + 1)) as unknown); } catch {}
    start = -1;
  }
  return values.flatMap((v) => Array.isArray(v) ? v : [v]).filter(isRecord);
}

function reasoningOf(u: unknown): number | null {
  if (!isRecord(u)) return null;
  const details = isRecord(u.completion_tokens_details) ? u.completion_tokens_details : null;
  return nonNegInt(u.reasoning_output_tokens) ?? nonNegInt(u.reasoning_tokens) ?? nonNegInt(u.thinking_tokens) ?? nonNegInt(details?.reasoning_tokens);
}
function sumReasoning(rows: Array<{ o: Record<string, unknown>; u: unknown }>): number | null {
  let sum = 0, seen = false;
  for (const row of rows) {
    const n = reasoningOf(row.u);
    if (n !== null && Number.isSafeInteger(sum + n)) { seen = true; sum += n; }
  }
  return seen ? sum : null;
}
function reasoningTokens(raw: string, format: CliUsageFormat): number | null {
  const rows = jsonObjects(raw).flatMap((o) => {
    const msg = isRecord(o.message) ? o.message : null;
    const carrier = isRecord(o.msg) ? o.msg : isRecord(o.payload) ? o.payload : null;
    const info = carrier && isRecord(carrier.info) ? carrier.info : null;
    if (info && isRecord(info.total_token_usage)) return [{ o, u: info.total_token_usage, snapshot: true }];
    if (isRecord(o.usage)) return [{ o, u: o.usage, snapshot: false }];
    if (msg && isRecord(msg.usage)) return [{ o, u: msg.usage, snapshot: false }];
    return [];
  });
  if (!rows.length) return null;
  if (format === 'codex') {
    const turns = rows.filter((r) => r.o.type === 'turn.completed');
    if (turns.length) return sumReasoning(turns);
    const snapshots = rows.filter((r) => r.snapshot);
    return snapshots.length ? reasoningOf(snapshots.at(-1)?.u) : sumReasoning(rows);
  }
  if (format === 'claude') {
    const results = rows.filter((r) => r.o.type === 'result');
    return results.length ? reasoningOf(results.at(-1)?.u) : sumReasoning(rows);
  }
  if (format === 'openai_compat') {
    const finals = rows.filter((r) => r.o.type === 'end' || r.o.type === 'error' || (r.o.type === undefined && r.o.object === undefined && (typeof r.o.text === 'string' || typeof r.o.stopReason === 'string')));
    if (finals.length) return reasoningOf(finals.at(-1)?.u);
  }
  return sumReasoning(rows);
}

export function extractCliUsage(rawText: string, hint?: CliUsageHint): CliUsageExtract {
  const got = extractBaseUsage(rawText, hint), reasoning_tokens = reasoningTokens(rawText, got.format);
  if (reasoning_tokens === null) return got;
  return { ...got, usage: { input_tokens: got.usage?.input_tokens ?? null, output_tokens: got.usage?.output_tokens ?? null, cache_read_tokens: got.usage?.cache_read_tokens ?? null, reasoning_tokens } };
}

export function parseGitShortstat(text: string): { diff_files: number; diff_ins: number; diff_del: number } | null {
  const files = text.match(/(\d+)\s+files?\s+changed/i);
  if (!files) return null;
  const ins = text.match(/(\d+)\s+insertions?\(\+\)/i), del = text.match(/(\d+)\s+deletions?\(-\)/i);
  return { diff_files: Number(files[1]), diff_ins: ins ? Number(ins[1]) : 0, diff_del: del ? Number(del[1]) : 0 };
}

const eventText = (e: AuditRecord): string => `${e.event_type} ${e.summary} ${e.payload_json}`.toLowerCase();
export function classifyFailureKind(auditEvents: readonly AuditRecord[], dispatchState?: string | null, errorCode?: string | null): LedgerEntry['failure_kind'] {
  if (errorCode && /^(?:INFRA_|QUOTA_|SPAWN_|UNSUPPORTED|CANCEL_)/.test(errorCode)) return 'infra';
  for (const e of [...auditEvents].reverse()) {
    const text = eventText(e);
    if (e.event_type === 'scope_violation') return 'scope_violation';
    if (e.event_type === 'verify_failed') {
      if (/timeout|timed out|deadline|超时/.test(text)) return 'verify_timeout';
      if (/typecheck|tsc\b|typescript/.test(text)) return 'typecheck_fail';
      if (/node\s+--test|npm\s+(?:run\s+)?test|vitest|jest|pytest|test_fail/.test(text)) return 'test_fail';
      return 'verify_fail';
    }
    if (e.event_type === 'review_error' || (e.event_type === 'review_verdict' && /:fail\b/.test(e.summary))) return 'review_blocker';
    if ((dispatchState === 'done' && e.event_type === 'impl_done') || (dispatchState === 'error' && e.event_type === 'start_fail')) break;
    if ((dispatchState === 'pass' || dispatchState === 'fail') && e.event_type === 'review_verdict') break;
  }
  if (dispatchState === 'fail' || dispatchState === 'review_error') return 'review_blocker';
  if (dispatchState && /^(?:error|failed|quota|cancelled|unknown)$/.test(dispatchState)) return 'infra';
  return null;
}

const ms = (iso: unknown): number | null => { const n = typeof iso === 'string' ? Date.parse(iso) : NaN; return Number.isFinite(n) ? n : null; };
const between = (from: unknown, to: unknown): number | null => { const a = ms(from), b = ms(to); return a === null || b === null ? null : Math.max(0, b - a); };
const dispatchMs = (d: DispatchRecord): number | null => nonNegInt(d.duration_ms) ?? between(d.created_at, d.finished_at);
const sumMapped = <T>(rows: readonly T[], map: (row: T) => number | null): number | null => {
  let sum = 0, seen = false;
  for (const row of rows) { const n = map(row); if (n !== null && Number.isSafeInteger(sum + n)) { seen = true; sum += n; } }
  return seen ? sum : null;
};

export function buildTicketSummaryLedger(ticket: TicketRecord, dispatches: readonly DispatchRecord[], auditEvents: readonly AuditRecord[], diffStat: ReturnType<typeof parseGitShortstat>, repo: string): LedgerEntry {
  const ordered = [...dispatches].sort((a, b) => (ms(a.created_at) ?? 0) - (ms(b.created_at) ?? 0));
  const impls = ordered.filter((d) => d.role === 'impl'), reviews = ordered.filter((d) => d.role === 'review');
  const events = [...auditEvents].sort((a, b) => a.seq - b.seq || (ms(a.created_at) ?? 0) - (ms(b.created_at) ?? 0));
  let verifyMs = 0, verifyStart: number | null = null, humanWaitMs = 0, humanStart: number | null = null;
  for (const e of events) {
    const at = ms(e.created_at);
    if (e.event_type === 'verify_started') verifyStart = at;
    else if (['verify_failed', 'scope_violation', 'review_bound'].includes(e.event_type) && verifyStart !== null && at !== null) {
      verifyMs += Math.max(0, at - verifyStart); verifyStart = null;
    }
    const humanBegin = e.event_type === 'ask' || e.event_type === 'merge_conflict' || (e.event_type === 'review_verdict' && /:(?:ask|fail)\b/.test(e.summary));
    if (humanBegin) humanStart = at;
    else if (e.event_type === 'decide_card' && humanStart !== null && at !== null) { humanWaitMs += Math.max(0, at - humanStart); humanStart = null; }
  }
  const reworkRounds = Math.max(0, impls.filter((d) => d.state === 'done').length - 1);
  const humanOverride = events.some((e) => e.event_type === 'decide_card' && eventText(e).includes('approve_override'));
  const hadRework = reworkRounds > 0 || events.some((e) => e.event_type === 'scope_violation' || e.event_type === 'verify_failed' || (e.event_type === 'review_verdict' && /:fail\b/.test(e.summary)));
  const mergeOutcome: LedgerEntry['merge_outcome'] = ticket.state === 'stopped' ? 'stopped' : ticket.state === 'failed' ? 'failed' : humanOverride ? 'human_override' : hadRework ? 'rework_pass' : 'clean_pass';
  const mergedEvent = [...events].reverse().find((e) => e.event_type === 'merged' || e.event_type === 'reconcile_merge' || e.event_type === 'reconcile_indirect_merge');
  const passedReview = [...reviews].reverse().find((d) => d.state === 'pass') ?? reviews.at(-1);
  const reasoning = sumMapped(ordered, (d) => nonNegInt((d as DispatchRecord & { reasoning_tokens?: unknown }).reasoning_tokens));
  const linger = sumMapped(impls, (d) => nonNegInt((d as DispatchRecord & { post_commit_linger_ms?: unknown }).post_commit_linger_ms));
  return {
    ts: mergedEvent?.created_at ?? ticket.updated_at, repo, host: ticket.host, ticket_id: ticket.id, dispatch_id: `ticket_summary:${ticket.id}`,
    role: 'ticket_summary', executor: impls.at(-1)?.executor ?? '', family: '', model_version: null, thinking: null, duration_ms: null,
    input_tokens: sumMapped(ordered, (d) => nonNegInt(d.input_tokens)), output_tokens: sumMapped(ordered, (d) => nonNegInt(d.output_tokens)),
    cache_read_tokens: sumMapped(ordered, (d) => nonNegInt(d.cache_read_tokens)), state: ticket.state, entry_kind: 'ticket_summary',
    stream_id: ticket.stream_id ?? null, allowed_files_count: ticket.allowed_files?.length ?? null,
    diff_files: diffStat?.diff_files ?? null, diff_ins: diffStat?.diff_ins ?? null, diff_del: diffStat?.diff_del ?? null,
    impl_ms: sumMapped(impls, dispatchMs), verify_ms: verifyMs, review_ms: sumMapped(reviews, dispatchMs), human_wait_ms: humanWaitMs,
    rework_rounds: reworkRounds, failure_kind: classifyFailureKind(events, ticket.state, null), reasoning_tokens: reasoning, post_commit_linger_ms: linger,
    merge_outcome: mergeOutcome, coding_executor: impls.at(-1)?.executor ?? null, review_executor: passedReview?.executor ?? null,
  };
}

function canonicalize(e: TokenLedgerEntry | Record<string, unknown>): TokenLedgerEntry {
  const out: TokenLedgerEntry = {
    ts: asText(e.ts), repo: asText(e.repo), host: asText(e.host), ticket_id: asText(e.ticket_id),
    dispatch_id: asText(e.dispatch_id), role: asText(e.role), executor: asText(e.executor), family: asText(e.family),
    model_version: typeof e.model_version === 'string' ? e.model_version : null,
    thinking: typeof e.thinking === 'string' ? e.thinking : null,
    duration_ms: typeof e.duration_ms === 'number' && Number.isFinite(e.duration_ms) && e.duration_ms >= 0 ? e.duration_ms : null,
    input_tokens: nonNegInt(e.input_tokens), output_tokens: nonNegInt(e.output_tokens), cache_read_tokens: nonNegInt(e.cache_read_tokens),
    state: asText(e.state), entry_kind: e.entry_kind === 'ticket_summary' ? 'ticket_summary' : 'dispatch',
  };
  const nums = ['allowed_files_count', 'diff_files', 'diff_ins', 'diff_del', 'impl_ms', 'verify_ms', 'review_ms', 'human_wait_ms', 'rework_rounds', 'reasoning_tokens', 'post_commit_linger_ms'] as const;
  for (const key of nums) if (e[key] !== undefined) out[key] = nonNegInt(e[key]);
  for (const key of ['stream_id', 'coding_executor', 'review_executor'] as const) if (e[key] !== undefined) out[key] = typeof e[key] === 'string' ? e[key] : null;
  const failures = ['scope_violation', 'typecheck_fail', 'test_fail', 'verify_timeout', 'verify_fail', 'review_blocker', 'infra'];
  if (e.failure_kind !== undefined) out.failure_kind = typeof e.failure_kind === 'string' && failures.includes(e.failure_kind) ? e.failure_kind as TokenLedgerEntry['failure_kind'] : null;
  const outcomes = ['clean_pass', 'rework_pass', 'human_override', 'stopped', 'failed'];
  if (e.merge_outcome !== undefined) out.merge_outcome = typeof e.merge_outcome === 'string' && outcomes.includes(e.merge_outcome) ? e.merge_outcome as TokenLedgerEntry['merge_outcome'] : null;
  if (e.policy_hash !== undefined) out.policy_hash = typeof e.policy_hash === 'string' ? e.policy_hash : null;
  if (e.capsule_ids !== undefined) out.capsule_ids = Array.isArray(e.capsule_ids) && e.capsule_ids.every((x) => typeof x === 'string') ? [...e.capsule_ids] : null;
  // 未登记字段原样保留，账本冷热分层与未来扩展字段往返不丢。
  const wide = out as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(e)) if (!(key in wide) && value !== undefined) wide[key] = value;
  return out;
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

export function parseLedgerLine(line: string): TokenLedgerEntry | null {
  const trimmed = line.replace(/^[ \t\r\uFEFF]+|[ \t\r]+$/g, '');
  if (!trimmed) return null;
  try {
    const val: unknown = JSON.parse(trimmed);
    return isRecord(val) && LEDGER_STRINGS.every((k) => typeof val[k] === 'string') ? canonicalize(val) : null;
  } catch { return null; }
}

export function readLedgerEntries(filePath: string): TokenLedgerEntry[] {
  if (path.basename(filePath) === 'usage-ledger.jsonl') return readAllLedgerEntries(path.dirname(filePath));
  let raw: string;
  try { raw = fs.readFileSync(filePath, 'utf8'); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; throw err; }
  const out: TokenLedgerEntry[] = [];
  for (const line of raw.split('\n')) { const parsed = parseLedgerLine(line); if (parsed) out.push(parsed); }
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
    if (e.entry_kind === 'ticket_summary') continue;
    if (filter) {
      if ((filter.repo !== undefined && e.repo !== filter.repo) || (filter.host !== undefined && e.host !== filter.host) || (filter.executor !== undefined && e.executor !== filter.executor)) continue;
      if (filter.sinceIso) { const s = Date.parse(filter.sinceIso), ts = Date.parse(e.ts); if (Number.isNaN(s) || Number.isNaN(ts) || ts < s) continue; }
    }
    bump(all, e); bump(take(byHost, e.host), e); bump(take(byExecutor, e.executor), e); bump(take(byRepo, e.repo), e);
  }
  const freezeMap = (m: Map<string, MutableTotals>) => Object.fromEntries([...m].map(([k, v]) => [k, freeze(v)]));
  return { ...freeze(all), by_host: freezeMap(byHost), by_executor: freezeMap(byExecutor), by_repo: freezeMap(byRepo) };
}
