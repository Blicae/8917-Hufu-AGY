import type { ExecutorSpec, HufuConfig, RoutingConfig, TelemetryPool, TelemetrySnapshot } from './types.ts';

export interface RankContext {
  host?: string; tags?: readonly string[]; pin?: string; boost?: string;
  authorFams?: ReadonlySet<string>; includeFrozen?: boolean; ignoreCooldown?: boolean;
  inFlight?: Readonly<Record<string, number>>;
  ticketTimedOut?: ReadonlySet<string>;
  hostTimeouts?: Readonly<Record<string, { n: number; lastTimeoutAt?: string | null; lastSuccessAt?: string | null }>>;
  ticketState?: { start_fails?: number; review_fails?: number };
  /** P-02 贝叶斯适配：执行器历史（raw ∈ [0,1]、runs）与先验均值；缺省不改变排序。 */
  bayes?: Readonly<Record<string, { raw: number; runs: number }>>; priorMean?: number;
  /** 探索扰动强度（0 为纯确定性）与可注入随机源。 */
  epsilon?: number; rng?: () => number;
  now?: number;
}
export interface RankResult {
  ordered: string[]; telCapped: Array<{ ex: string; used: number }>; frozen: string[];
  skips: string[]; concurrencyCapped: string[]; cooldownUntil?: string | null;
}
const CAP_DEC = new Set(['DENY', 'BLOCK', 'BLOCKED', 'FREEZE', 'EXHAUSTED']);
const COOLDOWN_MS = 600_000;
const BAYES_PRIOR_WEIGHT = 2;

/** P-02 贝叶斯适配因子：小样本按 `(runs·raw + 2·prior)/(runs + 2)` 向先验收缩，再折成相对先验的乘子；
 *  无历史（先验为 0）时恒为 1。`epsilon > 0` 才叠加 `±epsilon` 的 rng 探索扰动，默认 0 完全确定性且不调用 rng。 */
export function applyBayesianFactor(raw: number, runs: number, priorMean: number, epsilon = 0, rng: () => number = Math.random): number {
  const prior = Number.isFinite(priorMean) && priorMean > 0 ? priorMean : 0, n = Number.isFinite(runs) && runs > 0 ? runs : 0;
  const shrunk = (n * (Number.isFinite(raw) ? raw : prior) + BAYES_PRIOR_WEIGHT * prior) / (n + BAYES_PRIOR_WEIGHT);
  const noise = epsilon > 0 ? Math.max(0, 1 + epsilon * (2 * Math.min(1, Math.max(0, rng())) - 1)) : 1;
  return (prior > 0 ? shrunk / prior : 1) * noise;
}

/** 票据标签覆盖 thinking。`thinking:<tier>` 优先于 `complexity:high|low`。 */
export function parseTicketThinkingTag(tags: readonly string[]): string | undefined {
  let complexity: string | undefined, thinking: string | undefined;
  for (const raw of tags) {
    const s = raw.trim().toLowerCase();
    const th = /^thinking:(minimal|low|medium|high|xhigh)$/.exec(s)?.[1];
    if (th) thinking = th;
    else if (s === 'complexity:high' || s === 'complexity:low') complexity = s.slice('complexity:'.length);
  }
  return thinking ?? complexity;
}

export function lookupPool(ex: string, tel: TelemetrySnapshot | null, executors?: Record<string, ExecutorSpec> | null): TelemetryPool | null {
  if (!tel?.pools) return null;
  const poolKey = executors?.[ex]?.telemetry_pool ?? ex;
  if (tel.pools[poolKey]) return tel.pools[poolKey]!;
  const low = poolKey.toLowerCase();
  for (const [k, v] of Object.entries(tel.pools)) if (k.toLowerCase() === low || v.pool.toLowerCase() === low) return v;
  return null;
}
export function poolPressure(pool: TelemetryPool | null, routing: RoutingConfig): number {
  if (!pool) return -1;
  if (typeof pool.burn_pressure === 'number' && Number.isFinite(pool.burn_pressure)) return pool.burn_pressure;
  if (pool.used_pct != null && pool.hours_to_reset != null && pool.hours_to_reset > 0) {
    const cap = pool.cap_pct ?? routing.soft_cap_pct;
    return Math.max(0, cap - pool.used_pct) / Math.pow(Math.max(pool.hours_to_reset / 24, 0.25), routing.urgent_weight_exp);
  }
  return 0;
}
function baseTier(ex: string, role: 'impl' | 'review', spec?: ExecutorSpec, tiers?: Pick<HufuConfig['runner'], 'coding_tiers' | 'review_tiers'>): number {
  const has = (list: readonly string[] | undefined) => Boolean(list?.includes(ex)), coding = tiers?.coding_tiers;
  if (role === 'review') return spec?.review_tier === 2 || (spec?.review_tier == null && has(tiers?.review_tiers?.tier2)) ? 2 : 1;
  if (spec?.coding_tier === 2 || (spec?.coding_tier == null && !has(coding?.tier1) && has(coding?.tier2))) return 2;
  if (spec?.coding_tier === 'escalation' || (spec?.coding_tier == null && !has(coding?.tier1) && !has(coding?.tier2) && has(coding?.escalation))) return 3;
  return 1;
}
function hostPenalty(ex: string, ctx: RankContext, now: number): { pen: number; cool: boolean; untilMs: number | null } {
  const row = ctx.hostTimeouts?.[ex];
  if (!row || row.n < 2) return { pen: 0, cool: false, untilMs: null };
  const lastT = row.lastTimeoutAt ? Date.parse(row.lastTimeoutAt) : NaN;
  const lastS = row.lastSuccessAt ? Date.parse(row.lastSuccessAt) : NaN;
  if (!Number.isFinite(lastT) || (Number.isFinite(lastS) && lastS >= lastT)) return { pen: 0, cool: false, untilMs: null };
  const cool = now - lastT < COOLDOWN_MS;
  return { pen: row.n, cool, untilMs: cool ? lastT + COOLDOWN_MS : null };
}
type Cand = { ex: string; idx: number; prio: number; tagHits: number; effPressure: number; pressure: number; bayes: number; effTier: number; base: number; timedOut: boolean; cool: boolean; untilMs: number | null };

/** 只检查固定的角色、主机和家族资格，额度与暂时占用不影响可复审性。 */
export function hasReviewFamilies(pool: readonly string[], host: string, authorFams: ReadonlySet<string>, need: number, executors: Record<string, ExecutorSpec>, routing: RoutingConfig, family: (ex: string) => string): boolean {
  if (need === 0) return true;
  const { ordered } = rankCandidates('review', pool, { host, authorFams, includeFrozen: true, ignoreCooldown: true }, executors, routing, null, family, () => false);
  return new Set(ordered.map(family)).size >= need;
}

/** 纯排序：梯队、注水压力、并发上限、同票超时与主机冷却。调用方负责查库。 */
export function rankCandidates(role: 'impl' | 'review', rawPool: readonly string[], ctx: RankContext, executors: Record<string, ExecutorSpec> | undefined, routing: RoutingConfig, tel: TelemetrySnapshot | null, family: (ex: string) => string, isFrozen: (ex: string) => boolean, tiers?: Pick<HufuConfig['runner'], 'coding_tiers' | 'review_tiers'>): RankResult {
  const skips: string[] = [], telCapped: Array<{ ex: string; used: number }> = [], frozen: string[] = [], concurrencyCapped: string[] = [], rows: Cand[] = [];
  const tagSet = new Set((ctx.tags ?? []).map((s) => s.toLowerCase()));
  const blocked = ctx.authorFams ?? new Set<string>();
  const now = ctx.now ?? Date.now();
  [...new Set(rawPool)].forEach((ex, idx) => {
    const spec = executors?.[ex];
    const base = baseTier(ex, role, spec, tiers);
    if (spec?.roles?.length && !spec.roles.includes(role)) { skips.push(`${ex}:role`); return; }
    if (ctx.host && ((spec?.hosts?.length && !spec.hosts.includes(ctx.host)) || (spec?.host && spec.host !== ctx.host))) { skips.push(`${ex}:host`); return; }
    if (role === 'review') {
      const fam = family(ex);
      if (!blocked.size || !fam || blocked.has(fam)) { skips.push(`${ex}:${!blocked.size ? 'unknown_author' : !fam ? 'unknown_family' : 'same_family'}`); return; }
    }
    if (!ctx.includeFrozen && isFrozen(ex)) { frozen.push(ex); skips.push(`${ex}:frozen`); return; }
    const pool = lookupPool(ex, tel, executors);
    if (tel && pool) {
      if (tel.stale) { if (routing.stale_policy === 'strict') { skips.push(`${ex}:stale`); return; } }
      else {
        const dec = pool.decision.toUpperCase(), cap = pool.cap_pct ?? routing.soft_cap_pct;
        if (CAP_DEC.has(dec) || (pool.used_pct != null ? pool.used_pct >= cap : pool.soft_warn === true)) {
          telCapped.push({ ex, used: pool.used_pct ?? 999 }); skips.push(`${ex}:cap(${pool.used_pct ?? dec})`); return;
        }
      }
    }
    const inFlight = ctx.inFlight?.[ex] ?? 0;
    if (!ctx.ignoreCooldown && spec?.max_concurrency != null && inFlight >= spec.max_concurrency && ex !== ctx.pin) {
      concurrencyCapped.push(ex); skips.push(`${ex}:max_concurrency(${inFlight}/${spec.max_concurrency})`); return;
    }
    const timedOut = Boolean(ctx.ticketTimedOut?.has(ex) && ex !== ctx.pin);
    const { pen, cool, untilMs } = hostPenalty(ex, ctx, now);
    const raw = tel && !tel.stale ? poolPressure(pool, routing) : 0;
    const effPressure = raw > 0 ? (raw / (1 + 0.35 * inFlight)) / (1 + pen) : raw;
    const prio = ex === ctx.pin ? 3 : (!timedOut && ex === ctx.boost ? 2 : 0);
    const tagHits = (spec?.tags ?? []).reduce((n, tg) => n + (tagSet.has(tg.toLowerCase()) ? 1 : 0), 0);
    rows.push({ ex, idx, prio, tagHits, effPressure, pressure: effPressure, bayes: 1, effTier: (timedOut ? 10 : base) + (pen > 0 ? 1 : 0), base, timedOut, cool, untilMs });
  });
  const cooling = ctx.ignoreCooldown ? [] : rows.filter((r) => r.cool && r.ex !== ctx.pin);
  const cooldownUntil = cooling.length
    ? new Date(Math.min(...cooling.map((r) => r.untilMs ?? (now + COOLDOWN_MS)))).toISOString()
    : null;
  const untriedStay = rows.filter((r) => !r.timedOut && (!r.cool || r.ex === ctx.pin || ctx.ignoreCooldown));
  const hasUntriedAny = rows.some((r) => !r.timedOut);
  let kept: Cand[];
  if (role === 'review' || untriedStay.length > 0) {
    kept = rows.filter((r) => !r.cool || r.ex === ctx.pin || ctx.ignoreCooldown);
    for (const r of cooling) skips.push(`${r.ex}:timeout_cooldown`);
  } else if (hasUntriedAny) {
    kept = rows;
  } else {
    const nonCool = rows.filter((r) => !r.cool || r.ex === ctx.pin || ctx.ignoreCooldown);
    kept = nonCool.length ? nonCool : rows;
    if (nonCool.length) for (const r of cooling) skips.push(`${r.ex}:timeout_cooldown`);
  }
  const fails = ctx.ticketState;
  const unlockFail = (fails?.start_fails ?? 0) >= 2 || (fails?.review_fails ?? 0) >= 1;
  const tier12Open = kept.some((r) => r.base < 3 && !r.timedOut);
  const eligible = kept.filter((r) => {
    if (role !== 'impl' || r.base !== 3 || r.ex === ctx.pin || unlockFail) return true;
    if (tier12Open) { skips.push(`${r.ex}:escalation_locked`); return false; }
    if (!r.timedOut) r.effTier = 3 + (r.effTier - r.base);
    return true;
  });
  // P-02 乘子只缩放同梯队内的注水压力，不跨梯队、不碰 pin/boost；先按稳定顺序逐个取随机数再排序，保证比较器一致。
  // 没有遥测时压力恒为 0，乘子再作为压力相平时的决胜项，历史评分才会真正影响排序；无历史且 epsilon 为 0 时全员为 1，等价于原排序。
  for (const r of eligible) { r.bayes = applyBayesianFactor(ctx.bayes?.[r.ex]?.raw ?? 0, ctx.bayes?.[r.ex]?.runs ?? 0, ctx.priorMean ?? 0, ctx.epsilon ?? 0, ctx.rng ?? Math.random); r.pressure = r.effPressure > 0 ? r.effPressure * r.bayes : r.effPressure; }
  eligible.sort((a, b) => (b.prio - a.prio) || (a.effTier - b.effTier) || (b.tagHits - a.tagHits) || (b.pressure - a.pressure) || (b.bayes - a.bayes) || (a.idx - b.idx));
  return { ordered: eligible.map((x) => x.ex), telCapped, frozen, skips, concurrencyCapped, cooldownUntil };
}
