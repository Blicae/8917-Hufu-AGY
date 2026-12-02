import type { DatabaseSync } from 'node:sqlite';
import type { ModelScoreDay, ModelScoreItem } from './types.ts';

const round1 = (x: number) => Math.round(x * 10) / 10;
const SHA_RE = /^[0-9a-f]{40}$/;
const isHead = (v: unknown): v is string => typeof v === 'string' && SHA_RE.test(v);
const BAYES_PRIOR_WEIGHT = 2;

/** 分钟，加到 UTC 上得到本地墙钟。UTC+8 为 480，与 JS getTimezoneOffset 符号相反。 */
export function tzOff(now: Date, tzOffsetMin?: number): number {
  return tzOffsetMin ?? -now.getTimezoneOffset();
}
export function localDayKey(ms: number, offMin: number): string {
  return new Date(ms + offMin * 60_000).toISOString().slice(0, 10);
}
export function localDayStartMs(key: string, offMin: number): number {
  const parts = key.split('-');
  const y = Number(parts[0]), m = Number(parts[1]), d = Number(parts[2]);
  return Date.UTC(y, m - 1, d) - offMin * 60_000;
}

/** 贝叶斯小样本平滑 `(runs * raw + 2 * priorMean) / (runs + 2)`：先验相当于 2 次观测，样本越多越贴近原始分。 */
export function computeBayesianScore(runs: number, raw: number, priorMean: number): number {
  const n = Number.isFinite(runs) && runs > 0 ? runs : 0;
  return round1((n * raw + BAYES_PRIOR_WEIGHT * priorMean) / (n + BAYES_PRIOR_WEIGHT));
}
/** Pass^3：三次独立尝试全部一次通过的概率，输入输出都是百分数。 */
export function computePassK3(firstPassRate: number): number {
  const p = Math.min(100, Math.max(0, Number.isFinite(firstPassRate) ? firstPassRate : 0)) / 100;
  return round1(100 * p * p * p);
}
/** 异族有效拦截率：扣掉被 owner_override 推翻的误报后，占计分复核轮次的百分比。 */
export function computeNetInterceptRate(intercepts: number, overturned: number, reviewRuns: number): number {
  return reviewRuns > 0 ? round1(100 * Math.max(0, intercepts - overturned) / reviewRuns) : 0;
}
export type TokenPricing = { input_per_mtok: number; output_per_mtok: number; cache_read_per_mtok?: number };
export type TokenUsage = { input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null };
/** 单次派发的均摊成本（USD）。账本只有 token 数、没有单价表或用量时诚实返回 null，不臆测价格。 */
export function computeAvgCostUsd(usage: readonly TokenUsage[], pricing?: TokenPricing | null): number | null {
  if (!pricing || !usage.length) return null;
  const cost = (n: number | null | undefined, price?: number) => (n && price ? (n / 1_000_000) * price : 0);
  const total = usage.reduce((sum, u) => sum + cost(u.input_tokens, pricing.input_per_mtok) + cost(u.output_tokens, pricing.output_per_mtok) + cost(u.cache_read_tokens, pricing.cache_read_per_mtok), 0);
  return Math.round((total / usage.length) * 10_000) / 10_000;
}

/** 审查沙箱初始化故障顺延时落库的 error_code（文本型故障没有 runner 结构化码）。 */
export const SANDBOX_INIT = 'SANDBOX_INIT';
export type InfraFailureKind = 'timeout' | 'slots' | 'quota' | 'spawn';
/** 基建故障的唯一分类口径：评分豁免与路由落库都只认这里。`SANDBOX_INIT` 与 `SPAWN_FAIL` 同属环境启动失败，不算模型业务失败。 */
export function infraFailureKind(errorCode: string | null | undefined, state?: string | null): InfraFailureKind | null {
  if (errorCode === 'QUOTA_FREEZE' || state === 'quota') return 'quota';
  if (errorCode === 'INFRA_SLOTS_FULL') return 'slots';
  if (errorCode === 'SPAWN_FAIL' || errorCode === SANDBOX_INIT) return 'spawn';
  if (errorCode === 'INFRA_TIMEOUT' || errorCode === 'CANCEL_UNKNOWN' || state === 'unknown') return 'timeout';
  return null;
}

/** P-02 贝叶斯历史：把评分卡按执行器折成「按轮次加权的原始分（0–1）与轮次」，先验取全体轮次加权均值。零计分轮次的行没有证据，不参与。 */
export function bayesHistory(days: readonly ModelScoreDay[]): { bayes: Record<string, { raw: number; runs: number }>; priorMean: number } {
  const sum: Record<string, number> = {}, runs: Record<string, number> = {};
  let totalRuns = 0, totalSum = 0;
  for (const day of days) for (const m of day.models) {
    if (!m.runs || !m.executor) continue;
    sum[m.executor] = (sum[m.executor] ?? 0) + m.score * m.runs;
    runs[m.executor] = (runs[m.executor] ?? 0) + m.runs;
    totalRuns += m.runs; totalSum += m.score * m.runs;
  }
  const bayes: Record<string, { raw: number; runs: number }> = {};
  for (const ex of Object.keys(runs)) bayes[ex] = { raw: sum[ex]! / runs[ex]! / 100, runs: runs[ex]! };
  return { bayes, priorMean: totalRuns ? totalSum / totalRuns / 100 : 0 };
}

/** 按本地自然日聚合。权重保持可靠 35、低返工 25、复核质量 25、效率 15。基建故障只认 infraFailureKind 的统一口径。 */
export function scorecardHistory(db: DatabaseSync, days = 7, nowDate = new Date(), opts?: { host?: string; tzOffsetMin?: number; pricing?: TokenPricing | null }): ModelScoreDay[] {
  const n = Math.max(0, Math.floor(days));
  const off = tzOff(nowDate, opts?.tzOffsetMin);
  const endKey = localDayKey(nowDate.getTime(), off);
  const endStart = localDayStartMs(endKey, off);
  const startMs = endStart - (n - 1) * 86_400_000;
  const endExMs = endStart + 86_400_000;
  const hostFilter = opts?.host && opts.host !== 'all' ? opts.host : null;
  const startIso = new Date(startMs).toISOString(), endExIso = new Date(endExMs).toISOString();
  type Row = { dispatch_id: string; ticket_id: string; revision: number; role: string; executor: string; state: string; error_code: string | null; created_at: string; finished_at: string; model_version: string | null; thinking: string | null; head_sha: string | null; duration_ms: number | null; host: string; input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null };
  const hostSql = hostFilter ? ' AND host=?' : '';
  const hostArgs = hostFilter ? [hostFilter] : [];
  const rows: Row[] = n ? db.prepare(`SELECT dispatch_id, ticket_id, revision, role, executor, state, error_code, created_at, finished_at, model_version, thinking, head_sha, duration_ms, host, input_tokens, output_tokens, cache_read_tokens
    FROM dispatches WHERE finished_at IS NOT NULL AND state!='cancelled' AND finished_at>=? AND finished_at<?${hostSql}`).all(startIso, endExIso, ...hostArgs) as Row[] : [];
  const implSeq = new Map<string, string[]>();
  for (const x of db.prepare(`SELECT ticket_id, revision, created_at FROM dispatches WHERE role='impl' ORDER BY created_at`).all() as Array<{ ticket_id: string; revision: number; created_at: string }>) {
    const k = `${x.ticket_id}:${x.revision}`, list = implSeq.get(k) ?? [];
    list.push(x.created_at); implSeq.set(k, list);
  }
  const failHeads = new Map<string, Array<{ head: string | null; ts: string }>>();
  const reviewHeads = new Map<string, Set<string>>();
  const completedRev = new Set<string>();
  const verdictInvalidIds = new Set<string>();
  const verdictHead = new Map<string, string>();
  const cleanCommitTickets = new Set<string>();
  const cleanCommitDispatches = new Set<string>();
  type Override = { ticket: string; head: string | null; preRevs: number[] };
  const overrides: Override[] = [];
  const revRevsByHead = new Map<string, Set<number>>();
  const rehabDispatchIds = new Set<string>();
  const addHead = (k: string, head: string) => {
    const set = reviewHeads.get(k) ?? new Set<string>();
    set.add(head); reviewHeads.set(k, set);
  };
  const ticketState = new Map<string, { state: string; rev: number; base: string }>();
  for (const tk of db.prepare(`SELECT id, state, revision, base_sha FROM tickets`).all() as Array<{ id: string; state: string; revision: number; base_sha: string }>) ticketState.set(tk.id, { state: tk.state, rev: tk.revision, base: tk.base_sha });
  type Pay = { head?: unknown; head_sha?: unknown; target_head_sha?: unknown; verdict_invalid?: unknown; revision?: unknown; pre_revision?: unknown; executors?: unknown };
  const boundExecs = new Map<string, string[]>();
  for (const a of db.prepare(`SELECT a.ticket_id, a.dispatch_id, a.event_type, a.summary, a.payload_json, a.created_at, rd.revision AS rev FROM audit_log a LEFT JOIN dispatches rd ON rd.dispatch_id=a.dispatch_id WHERE a.event_type IN ('review_verdict','gate_reject','owner_override','review_error','review_bound')`).all() as Array<{ ticket_id: string; dispatch_id: string | null; event_type: string; summary: string; payload_json: string; created_at: string; rev: number | null }>) {
    let p: Pay = {};
    try { p = JSON.parse(a.payload_json) as Pay; } catch { /* 坏载荷不参与计分 */ }
    const rev = a.rev;
    const k = rev == null ? '' : `${a.ticket_id}:${rev}`;
    if (a.event_type === 'review_verdict' && rev != null) {
      completedRev.add(k);
      if (isHead(p.head)) {
        addHead(k, p.head);
        if (a.dispatch_id) verdictHead.set(a.dispatch_id, p.head);
        const rset = revRevsByHead.get(`${a.ticket_id}:${p.head}`) ?? new Set<number>();
        rset.add(rev); revRevsByHead.set(`${a.ticket_id}:${p.head}`, rset);
      }
      if (a.summary.includes(':fail')) {
        const list = failHeads.get(k) ?? [];
        list.push({ head: isHead(p.head) ? p.head : null, ts: a.created_at }); failHeads.set(k, list);
      }
      if (a.dispatch_id && p.verdict_invalid === true) verdictInvalidIds.add(a.dispatch_id);
    } else if (a.event_type === 'review_error' && a.dispatch_id && p.verdict_invalid === true) {
      verdictInvalidIds.add(a.dispatch_id);
    } else if (a.event_type === 'gate_reject' && a.summary === 'clean_commit') {
      cleanCommitTickets.add(a.ticket_id);
      if (a.dispatch_id) cleanCommitDispatches.add(a.dispatch_id);
    } else if (a.event_type === 'owner_override') {
      const head = isHead(a.summary) ? a.summary : isHead(p.head) ? p.head : isHead(p.head_sha) ? p.head_sha : isHead(p.target_head_sha) ? p.target_head_sha : null;
      const preRevs: number[] = [];
      if (typeof p.pre_revision === 'number' && Number.isFinite(p.pre_revision)) preRevs.push(p.pre_revision);
      if (typeof p.revision === 'number' && Number.isFinite(p.revision)) preRevs.push(p.revision - 1);
      overrides.push({ ticket: a.ticket_id, head, preRevs });
    } else if (a.event_type === 'review_bound') {
      const head = isHead(p.head_sha) ? p.head_sha : isHead(p.head) ? p.head : null;
      const execs = Array.isArray(p.executors) ? p.executors.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
      if (head && execs.length) boundExecs.set(`${a.ticket_id}:${head}`, execs);
    }
  }
  const infraOf = (r: { error_code: string | null; state: string }): InfraFailureKind | null => infraFailureKind(r.error_code, r.state);
  type Seat = { inflight: boolean; latestRid: number; latestState: string | null };
  const seats = new Map<string, Map<string, Seat>>();
  const headSeats = new Map<string, Map<string, Seat>>();
  const touchSeat = (bucket: Map<string, Seat>, executor: string, rid: number, state: string, finishedAt: string | null): void => {
    const seat = bucket.get(executor) ?? { inflight: false, latestRid: -1, latestState: null };
    if (!finishedAt) seat.inflight = true;
    else if (rid >= seat.latestRid) { seat.latestRid = rid; seat.latestState = state; }
    bucket.set(executor, seat);
  };
  for (const r of db.prepare(`SELECT rowid AS rid, dispatch_id, ticket_id, revision, executor, state, error_code, finished_at, head_sha, target_dispatch_id FROM dispatches WHERE role='review'`).all() as Array<{ rid: number; dispatch_id: string; ticket_id: string; revision: number; executor: string; state: string; error_code: string | null; finished_at: string | null; head_sha: string | null; target_dispatch_id: string | null }>) {
    const vHead = verdictHead.get(r.dispatch_id) ?? (isHead(r.head_sha) ? r.head_sha : null);
    if (r.target_dispatch_id && overrides.some((o) => o.ticket === r.ticket_id && (o.head ? o.head === vHead : o.preRevs.includes(r.revision)))) {
      rehabDispatchIds.add(r.target_dispatch_id);
    }
    if (r.state === 'cancelled' || infraOf(r)) continue;
    const k = `${r.ticket_id}:${r.revision}`;
    const bucket = seats.get(k) ?? new Map<string, Seat>();
    touchSeat(bucket, r.executor, r.rid, r.state, r.finished_at);
    if (r.finished_at && (r.state === 'pass' || r.state === 'fail' || r.state === 'ask')) {
      completedRev.add(k);
      if (isHead(r.head_sha)) addHead(k, r.head_sha);
    }
    seats.set(k, bucket);
    if (vHead) {
      const hk = `${k}:${vHead}`;
      const hb = headSeats.get(hk) ?? new Map<string, Seat>();
      touchSeat(hb, r.executor, r.rid, r.state, r.finished_at);
      if (isHead(vHead)) addHead(k, vHead);
      headSeats.set(hk, hb);
    }
  }
  const recoveredRev = new Set<string>();
  for (const [k, bucket] of seats) {
    if (bucket.size <= 1) continue;
    let allPass = true;
    for (const seat of bucket.values()) {
      if (seat.inflight || seat.latestState !== 'pass') { allPass = false; break; }
    }
    if (allPass) recoveredRev.add(k);
  }
  for (const r of rows) {
    const k = `${r.ticket_id}:${r.revision}`;
    if ((seats.get(k)?.size ?? 0) > 1) continue;
    const tk = ticketState.get(r.ticket_id);
    if ((r.role === 'review' && r.state === 'pass') || ((tk?.state === 'ready_to_merge' || tk?.state === 'merged') && r.revision === tk.rev)) recoveredRev.add(k);
  }
  const implFailed = (r: Row): boolean => {
    const k = `${r.ticket_id}:${r.revision}`, fails = failHeads.get(k);
    if (!fails?.length) return false;
    if (r.head_sha) return fails.some((f) => f.head === r.head_sha);
    const nextAt = (implSeq.get(k) ?? []).find((t) => t > r.created_at) ?? '9999';
    return fails.some((f) => f.ts >= r.finished_at && f.ts < nextAt);
  };
  const rehabOf = (r: Row): boolean => {
    if (r.role !== 'impl') return false;
    if (rehabDispatchIds.has(r.dispatch_id)) return true;
    for (const o of overrides) {
      if (o.ticket !== r.ticket_id) continue;
      if (o.head) {
        if (r.head_sha && o.head === r.head_sha) return true;
        if (!isHead(r.head_sha) && (o.preRevs.includes(r.revision) || (revRevsByHead.get(`${r.ticket_id}:${o.head}`)?.has(r.revision) ?? false))) return true;
        continue;
      }
      if (o.preRevs.includes(r.revision)) return true;
    }
    return false;
  };
  const overturned = (r: Row): boolean => {
    if (r.role !== 'review' || r.state !== 'fail') return false;
    const vHead = verdictHead.get(r.dispatch_id) ?? (isHead(r.head_sha) ? r.head_sha : null);
    for (const o of overrides) {
      if (o.ticket !== r.ticket_id) continue;
      if (o.head) {
        if (vHead && o.head === vHead) return true;
        continue;
      }
      if (o.preRevs.includes(r.revision)) return true;
    }
    return false;
  };
  type Agg = { exec: string; host: string; label: string; legacy: boolean; mv: string | null; th: string | null; impl: number; review: number; implRuns: number; reviewRuns: number; total: number; reliable: number; rework: number; quality: number; intercepts: number; overturned: number; passes: number; dur: number[]; tokens: TokenUsage[]; infra: { timeout: number; slots: number; turns: number; quota: number; spawn: number } };
  const byDay = new Map<string, Map<string, Agg>>();
  const dayLabels = new Map<string, Map<string, Set<string>>>();
  const accepted = new Set(['ready_to_merge', 'merged', 'merging']);
  for (const r of rows) {
    const finMs = Date.parse(r.finished_at);
    const day = Number.isFinite(finMs) ? localDayKey(finMs, off) : String(r.finished_at).slice(0, 10);
    let bucket = byDay.get(day);
    if (!bucket) { bucket = new Map(); byDay.set(day, bucket); }
    const mv = r.model_version?.trim() || null, th = r.thinking?.trim() || null;
    const baseLabel = mv ? (th ? `${mv} · ${th}` : mv) : (th ? `${r.executor} · ${th}` : r.executor);
    const host = r.host || 'local';
    const bKey = `${host}\0${r.executor}\0${baseLabel}`;
    let dl = dayLabels.get(day); if (!dl) { dl = new Map(); dayLabels.set(day, dl); }
    const exSet = dl.get(baseLabel) ?? new Set<string>(); exSet.add(r.executor); dl.set(baseLabel, exSet);
    let a = bucket.get(bKey);
    if (!a) { a = { exec: r.executor, host, label: baseLabel, legacy: !mv, mv, th, impl: 0, review: 0, implRuns: 0, reviewRuns: 0, total: 0, reliable: 0, rework: 0, quality: 0, intercepts: 0, overturned: 0, passes: 0, dur: [], tokens: [], infra: { timeout: 0, slots: 0, turns: 0, quota: 0, spawn: 0 } }; bucket.set(bKey, a); }
    if (r.role === 'review') a.review += 1; else a.impl += 1;
    const inf = infraOf(r);
    if (inf) { a.infra[inf] += 1; continue; }
    a.total += 1;
    if (r.role === 'review') a.reviewRuns += 1; else a.implRuns += 1;
    if (r.state !== 'error' && r.state !== 'void' && r.state !== 'unknown') a.reliable += 1;
    const overturn = overturned(r);
    if (r.role === 'review') {
      if (r.state === 'fail') { a.intercepts += 1; if (overturn) a.overturned += 1; }
      else if (r.state === 'pass') a.passes += 1;
    }
    const failed = r.role === 'impl' && implFailed(r);
    const badErr = r.state === 'error' || r.state === 'void';
    const rework = r.role === 'review' ? badErr : failed || badErr;
    if (rework) a.rework += 1;
    const k = `${r.ticket_id}:${r.revision}`, tk = ticketState.get(r.ticket_id), st = tk?.state;
    const revFails = (failHeads.get(k) ?? []).length;
    const rehabbed = rehabOf(r);
    const sameBase = isHead(r.head_sha) && !!tk && r.head_sha === tk.base;
    const zero = r.role === 'impl' && (cleanCommitDispatches.has(r.dispatch_id) || (cleanCommitTickets.has(r.ticket_id) && (!isHead(r.head_sha) || sameBase)) || (sameBase && st !== 'merged'));
    const seen = isHead(r.head_sha) ? (reviewHeads.get(k)?.has(r.head_sha) ?? false) : completedRev.has(k);
    const ticketAccepted = !!tk && r.revision === tk.rev && accepted.has(tk.state);
    const unreviewed = r.role === 'impl' && !rehabbed && !ticketAccepted && !seen;
    const askMid = r.role === 'impl' && r.state === 'ask';
    const hk = isHead(r.head_sha) ? `${k}:${r.head_sha}` : '';
    const headBucket = hk ? headSeats.get(hk) : undefined;
    const headRecovered = headBucket ? [...headBucket.values()].every((s) => !s.inflight && s.latestState === 'pass') : recoveredRev.has(k);
    const multiUnrecovered = headBucket && headBucket.size > 1
      ? !headRecovered
      : (seats.get(k)?.size ?? 0) > 1 && !recoveredRev.has(k);
    const penalized = failed && (st === 'failed' || st === 'stopped' || (!headRecovered && revFails >= 2));
    const expected = isHead(r.head_sha) ? boundExecs.get(`${r.ticket_id}:${r.head_sha}`) : undefined;
    let roundIncomplete = false;
    if (r.role === 'impl' && expected && expected.length > 1 && !rehabbed && !ticketAccepted) {
      const passed = new Set<string>();
      if (headBucket) for (const [ex, seat] of headBucket) if (!seat.inflight && seat.latestState === 'pass') passed.add(ex);
      roundIncomplete = expected.some((ex) => !passed.has(ex));
    }
    const good = r.role === 'review'
      ? (r.state === 'pass' || r.state === 'fail' || r.state === 'ask') && !verdictInvalidIds.has(r.dispatch_id) && !overturn
      : !badErr && !zero && !unreviewed && !askMid && !roundIncomplete && ((!multiUnrecovered && !penalized) || rehabbed);
    if (good) a.quality += 1;
    // 每行只累计本次派发的耗时，旧回执用该派发自己的起止时间兜底。
    const dur = r.duration_ms == null ? (Date.parse(r.finished_at) - Date.parse(r.created_at)) / 1000 : Number(r.duration_ms) / 1000;
    if (Number.isFinite(dur) && dur >= 0) a.dur.push(dur);
    if (r.input_tokens != null || r.output_tokens != null || r.cache_read_tokens != null) a.tokens.push({ input_tokens: r.input_tokens, output_tokens: r.output_tokens, cache_read_tokens: r.cache_read_tokens });
  }
  const out: ModelScoreDay[] = [];
  const prev = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const key = localDayKey(endStart - (n - 1 - i) * 86_400_000, off), label = key.slice(5), live = i === n - 1, execs = byDay.get(key);
    if (!execs?.size) { out.push({ key, label, live, avg: 0, runs: 0, first_pass: 0, models: [] }); continue; }
    const models: ModelScoreItem[] = [];
    let runs = 0, rework = 0, weighted = 0;
    for (const [bKey, a] of execs) {
      const dupExec = (dayLabels.get(key)?.get(a.label)?.size ?? 0) > 1;
      const id = dupExec && !a.legacy ? `${a.label} · ${a.exec}` : a.label;
      const infra_fails = a.infra.timeout + a.infra.slots + a.infra.turns + a.infra.quota + a.infra.spawn;
      const infra_rate = round1(100 * infra_fails / Math.max(1, a.total + infra_fails));
      let score = 0, rel = 0, low_rev = 0, quality = 0, eff = 0, avg_dur_s = 0, delta = 0, first_pass_rate = 0, final_pass_rate = 0;
      if (a.total > 0) {
        rel = round1(35 * (a.reliable / a.total));
        low_rev = round1(25 * Math.max(0, 1 - a.rework / a.total));
        quality = round1(25 * (a.quality / a.total));
        eff = 12;
        if (a.dur.length) {
          avg_dur_s = round1(a.dur.reduce((s, x) => s + x, 0) / a.dur.length);
          // 效率标尺按计入分数的角色选：只有复核轮次计分时用复核 90–480s；混跑角色沿用编码 180–900s，基建失败不参与选尺。
          const [fast, slow] = a.reviewRuns > 0 && a.implRuns === 0 ? [90, 480] : [180, 900];
          eff = avg_dur_s <= fast ? 15 : avg_dur_s >= slow ? 6 : round1(15 - (avg_dur_s - fast) * 9 / (slow - fast));
        }
        score = round1(rel + low_rev + quality + eff);
        const before = prev.get(bKey);
        delta = before === undefined ? 0 : round1(score - before);
        prev.set(bKey, score);
        first_pass_rate = round1(100 * (a.total - a.rework) / a.total);
        final_pass_rate = round1(100 * a.quality / a.total);
        runs += a.total; rework += a.rework; weighted += score * a.total;
      }
      models.push({ id, executor: a.exec, legacy: a.legacy, intercepts: a.intercepts, passes: a.passes, role: a.impl && a.review ? '编码 · 复核' : a.review ? '独立复核' : '编码', score, delta, rel, low_rev, quality, eff, runs: a.total, rework: a.rework, avg_dur_s, host: a.host, model_version: a.mv, thinking: a.th, first_pass_rate, final_pass_rate, bayes_score: 0, pass_k3: computePassK3(first_pass_rate), net_intercept_rate: computeNetInterceptRate(a.intercepts, a.overturned, a.reviewRuns), avg_cost_usd: computeAvgCostUsd(a.tokens, opts?.pricing ?? null), infra_fails, infra_rate, infra_breakdown: a.infra });
    }
    // 贝叶斯平滑向当日按轮次加权的原始分均值收缩；零计分轮次没有证据，保持 0 分不蹭先验。
    const priorMean = runs ? weighted / runs : 0;
    for (const m of models) m.bayes_score = m.runs > 0 ? computeBayesianScore(m.runs, m.score, priorMean) : 0;
    models.sort((x, y) => y.score - x.score || x.id.localeCompare(y.id));
    out.push({ key, label, live, avg: runs ? round1(weighted / runs) : 0, runs, first_pass: runs ? round1(100 * (runs - rework) / runs) : 0, models });
  }
  return out;
}
