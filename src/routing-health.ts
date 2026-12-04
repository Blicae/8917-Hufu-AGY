import fs from 'node:fs';
import path from 'node:path';
import type { HufuEngine } from './engine.ts';
import { buildReviewPrompt, lastFailedReview, skillList, type PromptHost, type ReviewSiblingHint } from './review-prompt.ts';
import { hasReviewFamilies, parseTicketThinkingTag, rankCandidates, type RankContext, type RankResult } from './route-rank.ts';
import { diffCap, executorPreset } from './runner-shared.ts';
import { SANDBOX_INIT, bayesHistory, scorecardHistory } from './scorecard.ts';
import type { HufuStore } from './store.ts';
import { effectiveExecutors, isSha40, type DispatchObservation, type DispatchRecord, type SessionPolicy, type Sha40, type TicketRecord } from './types.ts';

export type RouteHost = Pick<HufuEngine, 'store' | 'adapter' | 'workflow' | 'maxReview' | 'executors' | 'sshHosts' | 'routing' | 'telemetryMode' | 'getTelemetry' | 'policyKey' | 'codingPool' | 'reviewPool' | 'starting' | 'unstarted' | 'codingTiers' | 'reviewTiers' | 'ticketPromptPath' | 'isStopIntentLive' | 'ingest'>;
type RankFn = (role: 'impl' | 'review', rawPool: readonly string[], ctx: RankContext & { ignoreTelemetry?: boolean }, ticket?: Pick<TicketRecord, 'id' | 'start_fails' | 'review_fails'>) => RankResult;
type FamFn = (ex: string, host?: string) => string;
type HostTimeoutStat = { n: number; lastTimeoutAt?: string | null; lastSuccessAt?: string | null };
const BAYES_HISTORY_DAYS = 7, HOST_TIMEOUT_WINDOW_MS = 3_600_000;

export function executorFreezeKey(executor: string, host?: string): string {
  const h = host || 'local';
  if (h === 'local' && !executor.includes(':') && !executor.includes('%')) return `executor_freeze:${executor}`;
  return `executor_freeze_h:${encodeURIComponent(h)}:${encodeURIComponent(executor)}`;
}

/** 底层故障特征：仅出现业务词 sandbox / 沙箱 不算，须带 bwrap / errno / 创建失败等真实故障标记。 */
const SANDBOX_RE = /\b(?:bwrap|bubblewrap|EPERM|EACCES|ENOENT|verdict_invalid)\b|Failed to create|(?:sandbox|沙箱).{0,24}(?:fail|fault|crash|error|broken|失败|故障|初始化)/i;
const SUBSTANTIVE_RE = /\bVERDICT\s*:|\[\s*(?:P[0-3]|BLOCK|SUGGEST)\s*\]|阻塞|必须修/i;
/** 仅识别环境/沙箱初始化故障：`SPAWN_FAIL`，或无实质审查内容（无 VERDICT/严重级标记且很短）的沙箱报错。
 * 真实 FAIL/ASK 以及 INFRA_TIMEOUT、QUOTA_FREEZE 等结构化错误码各有既定链路，绝不在这里截胡。 */
export function isReviewSandboxInitFailure(obs: Pick<DispatchObservation, 'kind' | 'error_code' | 'summary' | 'ask' | 'review'>): boolean {
  if (obs.error_code) return obs.error_code === 'SPAWN_FAIL';
  const verdict = obs.review?.verdict;
  // 审查器给出明确业务裁决（verdict_invalid === false）的 ASK 是真问询卡：文本仅提及 sandbox 业务词时绝不按沙箱故障吞掉。
  if (verdict === 'ask' && obs.review?.verdict_invalid === false) return false;
  if (verdict === 'pass' || verdict === 'fail' || (obs.kind !== 'error' && obs.kind !== 'ask' && verdict !== 'ask')) return false;
  const text = [obs.summary, obs.ask?.text, obs.ask?.title].filter((s): s is string => typeof s === 'string').join('\n').trim();
  return text.length > 0 && text.length <= 600 && !SUBSTANTIVE_RE.test(text) && SANDBOX_RE.test(text);
}
/** 审查收口落库的 error_code：runner 结构化码优先；文本型沙箱初始化故障记 `SANDBOX_INIT`，评分按基建故障豁免，不算审查器的业务失败。 */
export const reviewErrorCode = (obs: Pick<DispatchObservation, 'error_code' | 'kind' | 'summary' | 'ask' | 'review'>): string =>
  obs.error_code ?? (isReviewSandboxInitFailure(obs) ? SANDBOX_INIT : 'review_error');

/** 票级超时覆盖：换算成毫秒后优先于执行器/主机默认超时。 */
export const ticketTimeoutReq = (t: Pick<TicketRecord, 'timeout_seconds'>): { timeout_ms?: number } => {
  const seconds = t.timeout_seconds;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? { timeout_ms: Math.floor(seconds * 1000) } : {};
};

export const validPoolId = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s && /^[a-zA-Z0-9._-]+$/.test(s) ? s : undefined;
};

export function mergePinnedPool(pin: string | undefined, pool: readonly string[]): string[] {
  return [...(pin ? [pin] : []), ...pool];
}

export function freezeUntil(store: HufuStore, ex: string, host?: string): string | null {
  const rec = store.getMetaJson<{ until?: unknown }>(executorFreezeKey(ex, host));
  const ms = typeof rec?.until === 'string' ? Date.parse(rec.until) : NaN;
  return Number.isFinite(ms) && ms > Date.now() ? (rec!.until as string) : null;
}

export function earliestFreezeUntil(untils: ReadonlyArray<string | null>, fallback?: string | null): string {
  return untils.filter((u): u is string => Boolean(u)).sort()[0] ?? fallback ?? new Date(Date.now() + 60_000).toISOString();
}

export function quotaFreezeActive(store: HufuStore, id: string): boolean {
  if (store.lastEvent(id) !== 'quota_freeze') return false;
  const until = store.lastPayload(id, 'quota_freeze')?.until;
  const ms = typeof until === 'string' ? Date.parse(until) : NaN;
  return Number.isFinite(ms) && ms > Date.now();
}

export function executorMaxConc(executors: RouteHost['executors'], sshHosts: RouteHost['sshHosts'], ex: string, host?: string, pin?: string): number | null {
  if (pin && ex === pin) return null;
  const cap = effectiveExecutors(executors, sshHosts, host)[ex]?.max_concurrency;
  return typeof cap === 'number' && Number.isInteger(cap) && cap >= 1 ? cap : null;
}

export function spawnFailObs(dispatchId: string, err: unknown): DispatchObservation {
  return { schema_version: 1, dispatch_id: dispatchId, remote: 'dead', kind: 'error', error_code: 'SPAWN_FAIL', summary: err instanceof Error ? err.message : String(err) };
}

export function slideHostTimeouts(hist: readonly { executor: string; state: string; error_code: string | null; created_at: string; finished_at: string }[], sinceMs: number): Record<string, HostTimeoutStat> {
  const hostTimeouts: Record<string, HostTimeoutStat> = {};
  const closed = new Set<string>();
  for (const r of hist) {
    if (closed.has(r.executor)) continue;
    if ((r.state === 'done' || r.state === 'pass') && !r.error_code) {
      if (hostTimeouts[r.executor]) hostTimeouts[r.executor]!.lastSuccessAt = r.finished_at;
      closed.add(r.executor);
      continue;
    }
    if (r.error_code === 'INFRA_TIMEOUT') {
      const tsMs = Date.parse(r.finished_at || r.created_at);
      if (!Number.isFinite(tsMs) || tsMs < sinceMs) { closed.add(r.executor); continue; }
      const cur = hostTimeouts[r.executor] ?? { n: 0, lastTimeoutAt: r.finished_at || r.created_at, lastSuccessAt: null };
      cur.n += 1;
      hostTimeouts[r.executor] = cur;
    }
  }
  return hostTimeouts;
}

export function collectRouteSignals(db: HufuStore['db'], ticketId: string | undefined, role: 'impl' | 'review', host?: string): Pick<RankContext, 'inFlight' | 'ticketTimedOut' | 'hostTimeouts' | 'bayes' | 'priorMean'> {
  const inFlight: Record<string, number> = {}, ticketTimedOut = new Set<string>();
  let hostTimeouts: Record<string, HostTimeoutStat> = {};
  if (host) {
    const flights = db.prepare(`SELECT executor, COUNT(*) AS n FROM dispatches WHERE host=? AND finished_at IS NULL GROUP BY executor`).all(host) as Array<{ executor: string; n: number }>;
    for (const r of flights) inFlight[r.executor] = Number(r.n);
    const hist = db.prepare(`SELECT executor, state, error_code, created_at, finished_at FROM dispatches WHERE host=? AND finished_at IS NOT NULL ORDER BY finished_at DESC, rowid DESC LIMIT 400`).all(host) as Array<{ executor: string; state: string; error_code: string | null; created_at: string; finished_at: string }>;
    hostTimeouts = slideHostTimeouts(hist, Date.now() - HOST_TIMEOUT_WINDOW_MS);
  }
  if (ticketId) {
    const timed = db.prepare(`SELECT DISTINCT executor FROM dispatches WHERE ticket_id=? AND role=? AND error_code='INFRA_TIMEOUT'`).all(ticketId, role) as Array<{ executor: string }>;
    for (const r of timed) ticketTimedOut.add(r.executor);
  }
  // P-02：主机级信号再带一份近 7 天评分卡折成的贝叶斯历史，编码与复核入口共用；没有历史时 priorMean 为 0，乘子恒为 1。
  return { inFlight, ticketTimedOut, hostTimeouts, ...(host ? bayesHistory(scorecardHistory(db, BAYES_HISTORY_DAYS, new Date(), { host })) : {}) };
}

export function rankPool(engine: RouteHost, fam: FamFn, role: 'impl' | 'review', rawPool: readonly string[], ctx: RankContext & { ignoreTelemetry?: boolean }, ticket?: Pick<TicketRecord, 'id' | 'start_fails' | 'review_fails'>): RankResult {
  const { routing, telemetryMode } = engine;
  const tel = !ctx.ignoreTelemetry && routing.strategy === 'telemetry_aware' && telemetryMode === 'gate' ? (engine.getTelemetry?.() ?? null) : null;
  const signals = collectRouteSignals(engine.store.db, ticket?.id, role, ctx.host);
  return rankCandidates(role, rawPool, { ...signals, ...ctx, epsilon: ctx.epsilon ?? routing.epsilon ?? 0, ticketState: ctx.ticketState ?? (ticket ? { start_fails: ticket.start_fails, review_fails: ticket.review_fails } : undefined) }, effectiveExecutors(engine.executors, engine.sshHosts, ctx.host), routing, tel, (ex) => fam(ex, ctx.host), (ex) => Boolean(freezeUntil(engine.store, ex, ctx.host)), { coding_tiers: engine.codingTiers, review_tiers: engine.reviewTiers });
}

/** none → []；按家族去重并跳过冷却期与超红线执行器后，standard/matt/single 需 1 个、dual 需 2 个异族审查器。 */
export function selectReviewPool(engine: RouteHost, fam: FamFn, normAuthor: (raw: string | null | undefined, host?: string) => string, rank: RankFn, author: string | ReadonlySet<string> | null | undefined, includeFrozen = false, host?: string, tags?: string[], ignoreTelemetry = false, ticket?: TicketRecord, ignoreCooldown = false, diffBytes: number | null = null) {
  const empty = { executors: [] as string[], eligible: [] as string[], concurrencyCapped: [] as string[], cooldownUntil: null as string | null, pin: undefined as string | undefined };
  if (engine.workflow.review_mode === 'none') return empty;
  const pol = engine.store.getMetaJson<SessionPolicy>(engine.policyKey);
  const pin = validPoolId(pol?.review_pin), boost = validPoolId(pol?.review_boost);
  const authorFams = new Set(author && typeof author !== 'string' ? author : [normAuthor(author as string | null | undefined, host)]);
  authorFams.delete('');
  if (!authorFams.size) return empty;
  const ranked = rank('review', mergePinnedPool(pin, engine.reviewPool), { host, tags, pin, boost, authorFams, includeFrozen, ignoreTelemetry, ignoreCooldown }, ticket);
  let cands = ranked.ordered;
  if (!cands.length && ranked.telCapped.length && engine.routing.on_all_capped === 'fallback_lowest') cands = [...ranked.telCapped].sort((a, b) => a.used - b.used).map((x) => x.ex);
  if (diffBytes != null) {
    const specs = effectiveExecutors(engine.executors, engine.sshHosts, host);
    const truncates = (ex: string) => {
      const spec = specs[ex] ?? executorPreset(ex);
      return Number(spec?.review_diff_mode === 'inline' && diffCap(spec) < diffBytes);
    };
    cands = [...cands].sort((a, b) => truncates(a) - truncates(b));
  }
  const seen = new Set<string>(), eligible: string[] = [];
  for (const ex of cands) {
    const family = fam(ex, host);
    if (!family || authorFams.has(family) || seen.has(family)) continue;
    seen.add(family); eligible.push(ex);
  }
  const need = engine.workflow.review_mode === 'dual' ? 2 : 1;
  return { executors: eligible.length < need ? [] : eligible.slice(0, need), eligible, concurrencyCapped: ranked.concurrencyCapped, cooldownUntil: ranked.cooldownUntil ?? null, pin };
}

export function implReviewable(engine: RouteHost, authorsOf: (t: TicketRecord) => Set<string>, fam: FamFn, t: TicketRecord, priorFamily?: string, specs = effectiveExecutors(engine.executors, engine.sshHosts, t.host)): (ex: string) => boolean {
  const authors = authorsOf(t), family = (ex: string) => fam(ex, t.host);
  if (priorFamily) authors.add(priorFamily);
  const mode = engine.workflow.review_mode, need = mode === 'dual' ? 2 : mode === 'none' ? 0 : 1;
  return (ex) => {
    const ef = family(ex);
    return !!ef && hasReviewFamilies(engine.reviewPool, t.host, new Set([...authors, ef]), need, specs, engine.routing, family);
  };
}

export function chooseEscalationExpert(engine: RouteHost, fam: FamFn, authorsOf: (t: TicketRecord) => Set<string>, rank: RankFn, tags: string[], t: TicketRecord, excludeFamily: string): string | undefined {
  const specs = effectiveExecutors(engine.executors, engine.sshHosts, t.host), reviewable = implReviewable(engine, authorsOf, fam, t, excludeFamily, specs);
  const names = new Set<string>(engine.codingTiers?.escalation ?? []);
  for (const [name, spec] of Object.entries(specs)) if (spec.coding_tier === 'escalation') names.add(name);
  const pool = [...names].filter((ex) => (specs[ex]?.roles?.includes('impl') ?? true) && fam(ex, t.host) !== excludeFamily && reviewable(ex));
  return pool.length ? rank('impl', pool, { host: t.host, tags }, t).ordered[0] : undefined;
}

/** 同错跳级换道：escalation 梯队优先，其次任一异族主力；无合格异族时返回 undefined，本次触发不消耗。 */
export function chooseRescueExecutor(engine: RouteHost, fam: FamFn, authorsOf: (t: TicketRecord) => Set<string>, rank: RankFn, tags: string[], t: TicketRecord, excludeFamily: string, current?: string): string | undefined {
  const expert = chooseEscalationExpert(engine, fam, authorsOf, rank, tags, t, excludeFamily);
  if (expert) return expert;
  const reviewable = implReviewable(engine, authorsOf, fam, t, excludeFamily);
  const canRescue = (ex: string) => fam(ex, t.host) !== excludeFamily && reviewable(ex);
  if (current && canRescue(current)) return current;
  const pool = engine.codingPool.filter(canRescue);
  return pool.length ? rank('impl', pool, { host: t.host, tags }, t).ordered[0] : undefined;
}

/** 同轮续派共用的提示词参数：沿用本轮 review_bound 的增量基线、合并基线、轮次与上一轮阻塞摘要。 */
export function reviewRoundContext(prompts: PromptHost, t: TicketRecord, bound: Record<string, unknown> | null) {
  const mergeBase = isSha40(bound?.merge_base) ? String(bound!.merge_base) : null;
  const fallbackBase = mergeBase ?? (isSha40(bound?.target_tip) ? String(bound!.target_tip) : t.base_sha);
  const reviewRound = typeof bound?.review_round === 'number' && Number.isFinite(bound.review_round) ? bound.review_round : (t.review_fails + 1);
  return { reviewBase: isSha40(bound?.diff_base) ? String(bound!.diff_base) : fallbackBase, mergeBase, reviewRound, isIncremental: bound?.is_incremental === true, prevFail: reviewRound >= 2 ? lastFailedReview(prompts, t.id) : null };
}

export async function runReviewDispatches(engine: RouteHost, cancelDispatch: (d: DispatchRecord) => Promise<boolean>, writeRunFile: (file: string, text: string) => string, id: string, rev: number, t: TicketRecord, dispatches: DispatchRecord[], reviewBase: string, headSha: string, mergeBase: string | null, roundMeta?: { reviewRound?: number; isIncremental?: boolean; prevFail?: { head: Sha40 | null; summary: string; executor: string } | null; siblings?: readonly ReviewSiblingHint[] }): Promise<{ ok: boolean; reason?: string }> {
  const { store } = engine;
  const prompts: PromptHost = { maxReview: engine.maxReview, workflow: engine.workflow, store };
  for (const d of dispatches) { engine.starting.add(d.dispatch_id); engine.unstarted.add(d.dispatch_id); }
  try {
    const latestImpl = store.db.prepare(`SELECT dispatch_id, head_sha FROM dispatches WHERE ticket_id=? AND revision=? AND role='impl' AND state='done' ORDER BY rowid DESC LIMIT 1`).get(id, rev) as { dispatch_id: string; head_sha: string | null } | undefined;
    if (latestImpl && headSha && !isSha40(latestImpl.head_sha)) store.patchDispatchMeta(latestImpl.dispatch_id, { head_sha: headSha });
    let base = t.title;
    try { base = fs.existsSync(engine.ticketPromptPath(id)) ? fs.readFileSync(engine.ticketPromptPath(id), 'utf8') : t.title; }
    catch (e) {
      for (const d of dispatches) {
        if (store.dispatch(d.dispatch_id)?.finished_at) continue;
        await engine.ingest(spawnFailObs(d.dispatch_id, e));
      }
      return { ok: false, reason: 'SPAWN_FAIL' };
    }
    const implPay = store.lastPayload(id, 'impl_done');
    const implNote = typeof implPay?.full_summary === 'string' && implPay.full_summary ? implPay.full_summary : (typeof implPay?.summary === 'string' ? implPay.summary : '');
    const downstreamTickets = store.listTickets().filter((ticket) => skillList(ticket.depends_on_json).includes(id)).map((ticket) => ({ id: ticket.id, title: ticket.title }));
    for (const d of dispatches) {
      try {
        if (store.dispatch(d.dispatch_id)?.finished_at) continue;
        if (store.getTicket(id)?.state !== 'reviewing') {
          if (engine.unstarted.has(d.dispatch_id)) await engine.ingest(spawnFailObs(d.dispatch_id, new Error('sibling review left reviewing')));
          continue;
        }
        let prompt_path = '';
        try {
          const spec = effectiveExecutors(engine.executors, engine.sshHosts, t.host)[d.executor] ?? executorPreset(d.executor);
          const reviewDiffMode = spec?.review_diff_mode ?? 'worktree';
          prompt_path = writeRunFile(path.join(path.dirname(d.receipt_path), 'review-prompt.md'), buildReviewPrompt(prompts, t, d, base, implNote, reviewBase, headSha, mergeBase, { ...roundMeta, reviewDiffMode, downstreamTickets }));
        } catch (e) {
          await engine.ingest(spawnFailObs(d.dispatch_id, e));
          continue;
        }
        const canStart = store.tx(() => {
          const curD = store.dispatch(d.dispatch_id);
          const curT = store.getTicket(id);
          if (!curD || curD.finished_at || !curT || curT.revision !== d.revision || curT.state !== 'reviewing' || engine.isStopIntentLive(id)) {
            if (curD && !curD.finished_at) store.finishDispatch(d.dispatch_id, 'cancelled', null, 0, null);
            return false;
          }
          return true;
        });
        engine.unstarted.delete(d.dispatch_id);
        if (!canStart) continue;
        let obs: DispatchObservation;
        const thinkingOverride = parseTicketThinkingTag(skillList(t.tags_json));
        if (thinkingOverride) { d.thinking = thinkingOverride; store.patchDispatchMeta(d.dispatch_id, { thinking: thinkingOverride }); }
        try { obs = await engine.adapter.start({ schema_version: 1, ticket_id: id, dispatch_id: d.dispatch_id, revision: d.revision, host: d.host, worktree: t.worktree, branch: t.branch, prompt_path, receipt_path: d.receipt_path, ...(thinkingOverride ? { thinking: thinkingOverride } : {}), ...ticketTimeoutReq(t), executor: d.executor, role: 'review', author_family: t.author_family ?? undefined, base_sha: reviewBase, head_sha: headSha }); }
        catch (e) { obs = spawnFailObs(d.dispatch_id, e); }
        if (obs.remote === 'alive' && (engine.isStopIntentLive(id) || ['stopped', 'cancel_uncertain'].includes(store.getTicket(id)?.state ?? ''))) {
          await cancelDispatch(d);
          continue;
        }
        if (obs.remote === 'dead' || obs.remote === 'unknown' || obs.review || obs.kind === 'error') await engine.ingest(obs);
      } finally { engine.starting.delete(d.dispatch_id); engine.unstarted.delete(d.dispatch_id); }
    }
  } finally { for (const d of dispatches) { engine.starting.delete(d.dispatch_id); engine.unstarted.delete(d.dispatch_id); } }
  return { ok: true };
}
