import fs from 'node:fs';
import { executorFreezeKey, type ReviewSiblingHint } from './engine.ts';
import { type Ctx, admissionCfgFor, admissionFor, clearKickPending, depsOf, getKickPending, oneLine } from './mcp-snapshot.ts';
import { resolveRefDirFor, sameWorktree } from './mcp-submit.ts';
import { scopedTickets } from './tracker-sync.ts';
import { isSha40, type TicketRecord } from './types.ts';

type AuditOnce = (c: Ctx, id: string, revision: number, event: string, reason: string) => boolean;

function pendingOf(t: TicketRecord): string[] {
  try {
    const v = JSON.parse(t.pending_input_json || '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}
function depBlocked(c: Ctx, t: TicketRecord): boolean {
  return depsOf(t).some((id) => c.store.getTicket(id)?.state !== 'merged');
}
function executorFreezeActive(c: Ctx, ex: string, host: string): boolean {
  const rec = c.store.getMetaJson<{ until?: unknown }>(executorFreezeKey(ex, host));
  const ms = typeof rec?.until === 'string' ? Date.parse(rec.until) : NaN;
  return Number.isFinite(ms) && ms > Date.now();
}
export function quotaFreezeActive(c: Ctx, p: TicketRecord): boolean {
  if (c.store.lastEvent(p.id) !== 'quota_freeze') return false;
  const until = c.store.lastPayload(p.id, 'quota_freeze')?.until;
  const ms = typeof until === 'string' ? Date.parse(until) : typeof until === 'number' ? until : NaN;
  return Number.isFinite(ms) && ms > Date.now();
}
export function quotaFreezeUntilMs(c: Ctx, p: TicketRecord): number {
  let max = 0;
  if (c.store.lastEvent(p.id) === 'quota_freeze') {
    const until = c.store.lastPayload(p.id, 'quota_freeze')?.until;
    const ms = typeof until === 'string' ? Date.parse(until) : typeof until === 'number' ? until : NaN;
    if (Number.isFinite(ms) && ms > Date.now()) max = ms;
    const row = c.store.db.prepare(`SELECT retry_after_at FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(p.id) as { retry_after_at: string | null } | undefined;
    const rMs = row?.retry_after_at ? Date.parse(row.retry_after_at) : NaN;
    if (Number.isFinite(rMs) && rMs > Date.now() && rMs > max) max = rMs;
  }
  const exUntil = (ex: string) => {
    const u = c.store.getMetaJson<{ until?: unknown }>(executorFreezeKey(ex, p.host))?.until;
    const ms = typeof u === 'string' ? Date.parse(u) : NaN;
    return Number.isFinite(ms) && ms > Date.now() ? ms : 0;
  };
  const kp = getKickPending(c, p.id);
  if (kp) {
    if (kp.executor) max = Math.max(max, exUntil(kp.executor));
    else if (c.engine.codingPool.length) {
      const us = c.engine.codingPool.map(exUntil);
      if (us.every((x) => x > 0)) max = Math.max(max, Math.min(...us));
    }
  }
  return max;
}
function latestGuardrail(c: Ctx, id: string): Record<string, unknown> | null {
  const raw = c.store.db.prepare(`SELECT event_type FROM audit_log WHERE ticket_id=? ORDER BY seq DESC LIMIT 1`).get(id) as { event_type: string } | undefined;
  return raw?.event_type === 'guardrail_decision' ? c.store.lastPayload(id, 'guardrail_decision') : null;
}
function verifyInfraRetry(c: Ctx, id: string): boolean {
  const row = c.store.db.prepare(`SELECT event_type FROM audit_log WHERE ticket_id=? AND event_type IN ('retry_verify','retry_impl','append','retry_in_place','review_verdict','review_void','decide_card','impl_done','verify_infra','quota_freeze','start_fail','stop') AND (event_type!='decide_card' OR summary!='retry_verify') ORDER BY seq DESC LIMIT 1`).get(id) as { event_type: string } | undefined;
  return row?.event_type === 'retry_verify';
}
function stuckReviewRetry(c: Ctx, id: string, event: string | null, pending: string[]): boolean {
  if (event !== 'decide_card' && event !== 'quota_freeze') return false;
  if (pending.some((line) => !line.startsWith('advisor_note:'))) return false;
  // 审查重试继续保护排队票，直到新的审前失败需要返修。
  const last = c.store.db.prepare(`
    SELECT event_type, summary FROM audit_log WHERE ticket_id=?
      AND (event_type IN ('decide_card','clean_commit_nudge','verify_failed','scope_violation')
        OR (event_type='gate_reject' AND summary LIKE 'guardrail:%'))
    ORDER BY seq DESC LIMIT 1
  `).get(id) as { event_type: string; summary: string } | undefined;
  return last?.event_type === 'decide_card' && last.summary === 'retry_review'
    && /^card:.+:review_stuck:\d+$/.test(String(c.store.lastPayload(id, 'decide_card')?.id ?? ''));
}
/** 与 syncInflight 的实现派发条件对齐：只把即将或正在编码的同组票当成阻塞。仅 upsert、未 kick 或已冻结的排队票不阻塞同组。`retry_verify` 直接重进审查，不当编码触发。 */
export function implDispatchArmed(c: Ctx, p: TicketRecord): boolean {
  if (p.hops >= c.engine.maxHops || p.start_fails >= c.engine.maxStart) return false;
  const pend = pendingOf(p);
  if (verifyInfraRetry(c, p.id) && pend.length === 0) return false;
  const ev = c.store.lastEvent(p.id);
  if (stuckReviewRetry(c, p.id, ev, pend)) return false;
  // 观察模式的审前决策不是返修信号：审查槽位腾出后进审，不能因此再派一轮编码。
  const guardrail = latestGuardrail(c, p.id);
  if (guardrail && guardrail.action !== 'block') return false;
  const kp = getKickPending(c, p.id);
  if (kp) {
    if (kp.executor) return !executorFreezeActive(c, kp.executor, p.host);
    if (c.engine.codingPool.length && c.engine.codingPool.every((ex) => executorFreezeActive(c, ex, p.host))) return false;
    return true;
  }
  if (ev === 'append' || ev === 'retry_in_place' || ev === 'review_verdict' || ev === 'review_void' || (ev === 'decide_card' && !verifyInfraRetry(c, p.id))) return true;
  if (ev === 'start_fail') return p.start_fails < c.engine.maxStart;
  if (ev === 'quota_freeze') {
    const role = c.store.lastPayload(p.id, 'quota_freeze')?.role;
    const lastDisp = c.store.db.prepare(`SELECT role FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(p.id) as { role: string } | undefined;
    const reviewFreeze = p.hops > 0 && pend.length === 0 && (role === 'review' || (!role && lastDisp?.role === 'review'));
    return !reviewFreeze && !quotaFreezeActive(c, p);
  }
  if (pend.length > 0) return true;
  if (p.hops === 0 && depsOf(p).length) {
    const depEv = (c.store.db.prepare(`SELECT event_type FROM audit_log WHERE ticket_id=? AND event_type IN ('dep_wait','dep_unlocked','impl_done','start_fail','quota_freeze') ORDER BY seq DESC LIMIT 1`).get(p.id) as { event_type: string } | undefined)?.event_type;
    if (depEv === 'dep_wait' || depEv === 'dep_unlocked') return true;
  }
  return false;
}
export function reviewTriggerReady(c: Ctx, t: TicketRecord): boolean {
  const pend = pendingOf(t);
  if (t.hops <= 0) return false;
  const ev = c.store.lastEvent(t.id);
  const stuckRetry = stuckReviewRetry(c, t.id, ev, pend);
  if (pend.length > 0 && !stuckRetry) return false;
  // 同组等待等调度事件不覆盖尚未执行的重验意图。
  if (pend.length === 0 && verifyInfraRetry(c, t.id)) return true;
  const guardrail = latestGuardrail(c, t.id);
  if (guardrail) {
    if (guardrail.action === 'block' || guardrail.revision !== t.revision) return false;
    const open = c.store.db.prepare(`SELECT 1 AS x FROM cards WHERE ticket_id=? AND decision IS NULL LIMIT 1`).get(t.id);
    return !open && Boolean(c.store.db.prepare(`SELECT 1 FROM dispatches WHERE ticket_id=? AND revision<=? AND role='impl' AND state='done' LIMIT 1`).get(t.id, t.revision));
  }
  if (ev === 'impl_done') return true;
  if (ev === 'decide_card' && stuckRetry) return true;
  if (ev === 'quota_freeze') {
    const lastDisp = c.store.db.prepare(`SELECT role FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(t.id) as { role: string } | undefined;
    const qfRole = c.store.lastPayload(t.id, 'quota_freeze')?.role;
    return (qfRole === 'review' || (!qfRole && lastDisp?.role === 'review')) && quotaCanRetryNow(c, t, true);
  }
  return false;
}
/** 同组判定按 (campaign_id, review_group) 作用域：两场战役巧用同名分组既不互锁，也不互送兄弟上下文。 */
const sameGroup = (self: TicketRecord, p: TicketRecord, group: string): boolean => p.id !== self.id && p.review_group === group && (p.campaign_id ?? '') === (self.campaign_id ?? '');
/** 同组仍在编码：launching/running 且尚未 impl_done，或 queued 且真有派发意图。失败、停止、待人、取消未定、额度冻结、依赖阻塞、以及只登记未 kick 的票不等。 */
function peerStillCoding(c: Ctx, self: TicketRecord, open: Set<string>): boolean {
  const group = self.review_group?.trim();
  if (!group || c.engine.workflow.review_group_mode === 'context_only') return false;
  for (const p of scopedTickets(c)) {
    if (!sameGroup(self, p, group)) continue;
    const pend = pendingOf(p);
    if (p.hops > 0 && pend.length === 0) continue;
    if (p.state === 'launching' || p.state === 'running') return true;
    if (p.state !== 'queued' || open.has(p.id) || depBlocked(c, p) || quotaFreezeActive(c, p)) continue;
    if (implDispatchArmed(c, p)) return true;
  }
  return false;
}
/** 同领域偏序串审：同组已有票在 reviewing，或存在排序键 (wave, id) 更小且已就绪进审的兄弟票时排队等候。 */
function peerAheadInReview(c: Ctx, self: TicketRecord, open: Set<string>): boolean {
  const group = self.review_group?.trim();
  if (!group || c.engine.workflow.review_group_mode === 'context_only') return false;
  const cmp = (a: TicketRecord, b: TicketRecord) => ((a.wave ?? 1) - (b.wave ?? 1)) || a.id.localeCompare(b.id);
  for (const p of scopedTickets(c)) {
    if (!sameGroup(self, p, group) || c.engine.isStopIntentLive(p.id)) continue;
    if (p.state === 'reviewing') return true;
    if (p.state === 'queued' && !open.has(p.id) && !depBlocked(c, p) && reviewTriggerReady(c, p) && cmp(p, self) < 0) return true;
  }
  return false;
}
export function reviewGroupInflight(c: Ctx, self: TicketRecord, open: Set<string>): boolean {
  const group = self.review_group?.trim();
  if (!group || c.engine.workflow.review_group_mode === 'context_only') return false;
  for (const p of scopedTickets(c)) {
    if (!sameGroup(self, p, group) || c.engine.isStopIntentLive(p.id)) continue;
    if (p.state === 'launching' || p.state === 'running' || p.state === 'reviewing') return true;
    if (p.state === 'queued' && !open.has(p.id) && !depBlocked(c, p) && !quotaFreezeActive(c, p) && (reviewTriggerReady(c, p) || implDispatchArmed(c, p))) return true;
  }
  return false;
}
function shaOrNull(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return isSha40(s) ? s : null;
}
/** 票据 head_sha 要到进审才更新，返工后可能仍指向上一轮。优先读最新成功 impl 派发与 impl_done 的 SHA，最后才兜底票据字段。 */
function siblingHeadSha(c: Ctx, p: TicketRecord): string | null {
  const row = c.store.db.prepare(`SELECT head_sha, receipt_path FROM dispatches WHERE ticket_id=? AND role='impl' AND state='done' ORDER BY rowid DESC LIMIT 1`).get(p.id) as { head_sha: string | null; receipt_path: string } | undefined;
  const dispatched = shaOrNull(row?.head_sha);
  if (dispatched) return dispatched;
  const audited = shaOrNull(c.store.lastPayload(p.id, 'impl_done')?.head_sha);
  if (audited) return audited;
  if (row?.receipt_path) {
    try {
      const raw = JSON.parse(fs.readFileSync(row.receipt_path, 'utf8')) as { head_sha?: unknown };
      const fromReceipt = shaOrNull(raw.head_sha);
      if (fromReceipt) return fromReceipt;
    } catch {}
  }
  return shaOrNull(p.head_sha);
}
function reviewSiblingHints(c: Ctx, self: TicketRecord): ReviewSiblingHint[] {
  const group = self.review_group?.trim();
  if (!group) return [];
  const out: ReviewSiblingHint[] = [];
  for (const p of scopedTickets(c)) {
    if (!sameGroup(self, p, group)) continue;
    const pend = pendingOf(p);
    const ready = p.state === 'queued' && p.hops > 0 && pend.length === 0;
    if (!ready && p.state !== 'reviewing' && p.state !== 'ready_to_merge' && p.state !== 'merged') continue;
    const sHead = siblingHeadSha(c, p);
    const rv = c.store.db.prepare(`SELECT summary, payload_json FROM audit_log WHERE ticket_id=? AND event_type='review_verdict' ORDER BY seq DESC LIMIT 1`).get(p.id) as { summary: string; payload_json: string } | undefined;
    let verdict: string | null = null;
    if (rv) {
      let note = '', vHead: string | null = null;
      try { const pay = JSON.parse(rv.payload_json) as { summary?: unknown; head?: unknown }; note = String(pay.summary ?? ''); vHead = shaOrNull(pay.head); } catch {}
      if (!vHead || !sHead || vHead === sHead) verdict = oneLine(`${rv.summary}${note ? ` (${note})` : ''}`, 140);
    }
    out.push({ ticket_id: p.id, branch: p.branch, head_sha: sHead, verdict, allowed_files: p.allowed_files ?? null });
    if (out.length >= 12) break;
  }
  return out;
}

function ticketTags(t: TicketRecord): string[] {
  try {
    const v = JSON.parse(t.tags_json || '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
  } catch { return []; }
}
function quotaCanRetryNow(c: Ctx, t: TicketRecord, isReview: boolean): boolean {
  const payUntil = c.store.lastPayload(t.id, 'quota_freeze')?.until;
  const payMs = typeof payUntil === 'string' ? Date.parse(payUntil) : typeof payUntil === 'number' ? payUntil : NaN;
  if (Number.isFinite(payMs) && payMs > Date.now()) return false;
  if (isReview ? (c.engine.workflow.review_mode === 'none' || c.engine.selectReviewers(t.author_family, false, t.host, ticketTags(t)).length > 0) : c.engine.codingPool.some((ex) => !executorFreezeActive(c, ex, t.host))) {
    const isCooled = Boolean(payUntil && Number.isFinite(payMs));
    if (!isReview && isCooled && Date.now() < payMs) return false;
    return true;
  }
  const row = c.store.db.prepare(`SELECT retry_after_at FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(t.id) as { retry_after_at: string | null } | undefined;
  const untilMs = row?.retry_after_at ? Date.parse(row.retry_after_at) : NaN;
  return !Number.isFinite(untilMs) || Date.now() >= untilMs;
}
async function maybeSyncDepBase(c: Ctx, t: TicketRecord, skipAuditDedup: AuditOnce): Promise<boolean> {
  if (!depsOf(t).length || t.hops !== 0 || t.state !== 'queued' || !t.worktree || !t.branch || !t.target_branch) return false;
  if (c.engine.isStopIntentLive(t.id) || c.store.worktreeBusy(t.worktree, t.host)) return false;
  if (!c.adapter.resolveRef || !c.adapter.ensureWorktree) return false;
  const refDir = resolveRefDirFor(c, t.host);
  let latestTip = await c.adapter.resolveRef(t.host, refDir, t.target_branch).catch(() => null);
  if (c.cfg.tracker.kind !== 'local' && !t.target_branch.startsWith('origin/')) {
    const remoteTip = await c.adapter.resolveRef(t.host, refDir, `origin/${t.target_branch}`).catch(() => null);
    if (isSha40(remoteTip) && (!isSha40(latestTip) || (remoteTip !== latestTip && c.adapter.isAncestor && await c.adapter.isAncestor(t.host, t.worktree, latestTip, remoteTip).catch(() => false)))) {
      latestTip = remoteTip;
    }
  }
  if (!isSha40(latestTip) || latestTip === t.base_sha) return false;
  const ew = await c.adapter.ensureWorktree(t.host, t.worktree, t.branch, latestTip, t.base_sha).catch((e): { ok: boolean; worktree: string; synced?: boolean; error?: string } => ({ ok: false, worktree: t.worktree, error: (e as Error).message }));
  if (ew.ok && ew.synced) {
    return c.store.tx(() => {
      const cur = c.store.getTicket(t.id);
      if (!cur || cur.base_sha !== t.base_sha) return false;
      const oldBase = cur.base_sha;
      cur.base_sha = latestTip!;
      c.store.saveTicket(cur);
      c.store.audit(t.id, 'base_synced', `${oldBase.slice(0, 8)}->${latestTip!.slice(0, 8)}`, null, { old_base_sha: oldBase, base_sha: latestTip });
      return true;
    });
  }
  if (!ew.ok) {
    skipAuditDedup(c, t.id, t.revision, 'base_sync_skip', ew.error || 'sync_failed');
  }
  return false;
}

/** 审查续派与审前校验先用槽，随后才派编码。校验占位随单票完成释放。 */
export async function dispatchReadyTickets(c: Ctx, expired: () => boolean, auditOnce: AuditOnce): Promise<boolean> {
  let changed = false;
  const open = new Set(c.store.listOpenCards().map((x) => x.ticket_id));
  const startedByHost = new Map<string, number>(), burstByHost = new Map<string, number>();
  const hostBudgetLeft = (host: string, role: 'impl' | 'review'): number => {
    const key = `${host}:${role}`, { allowCount } = admissionFor(c, role, host);
    if (!burstByHost.has(key)) burstByHost.set(key, allowCount);
    return Math.max(0, Math.min(allowCount, burstByHost.get(key)! - (startedByHost.get(key) ?? 0)));
  };
  const markStarted = (host: string, role: 'impl' | 'review', count: number) => {
    const key = `${host}:${role}`;
    startedByHost.set(key, (startedByHost.get(key) ?? 0) + count);
  };
  const reviewMaxFor = (host: string) => {
    const cfg = admissionCfgFor(c, host);
    return cfg?.max_review_concurrency ?? cfg?.max_concurrency;
  };
  const siblingsFor = (t: TicketRecord) => t.review_group ? reviewSiblingHints(c, t) : undefined;
  for (const t of scopedTickets(c)) {
    if (expired()) break;
    if (t.state !== 'reviewing' || open.has(t.id) || c.engine.isStopIntentLive(t.id) ||
        c.store.hasInflight(t.id) || c.store.worktreeBusy(t.worktree, t.host, t.id)) continue;
    const left = hostBudgetLeft(t.host, 'review');
    if (left <= 0) continue;
    const res = await c.engine.continueReviewRound(t.id, left, reviewMaxFor(t.host), siblingsFor(t));
    if (res.startedCount > 0) {
      markStarted(t.host, 'review', res.startedCount);
      changed = true;
    }
  }

  const attempted = new Set<string>();
  const active = new Map<TicketRecord, { slots: number; done: Promise<void> }>();
  const jobs: Promise<void>[] = [];
  const need = c.engine.workflow.review_mode === 'dual' ? 2 : 1;
  const begin = async (t: TicketRecord, slots: number, max: number | null | undefined) => {
    const siblings = siblingsFor(t);
    if (t.verify_commands?.length || (t.host !== 'local' && t.allowed_files?.length)) {
      c.store.audit(t.id, 'verify_started', String(t.hops), null, { revision: t.revision, hop: t.hops });
      changed = true;
    }
    const res = await c.engine.beginReviews(t.id, slots, max, siblings);
    if (res.ok && res.executors?.length) markStarted(t.host, 'review', res.executors.length);
    if (res.reason === 'clean_commit_nudge') { changed = true; c.syncQueued = true; }
    else if (res.ok || res.reason === 'clean_commit' || res.reason === 'all_reviewers_frozen') changed = true;
  };
  while (!expired()) {
    for (const t of scopedTickets(c)) {
      if (expired() || active.size >= 4) break;
      if (t.state !== 'queued' || attempted.has(t.id) || open.has(t.id) || c.engine.isStopIntentLive(t.id) ||
          c.store.worktreeBusy(t.worktree, t.host) || depBlocked(c, t) || !reviewTriggerReady(c, t)) continue;
      const reservations = [...active].filter(([peer]) => peer.host === t.host);
      if (reservations.some(([peer]) => sameWorktree(t.host, peer.worktree, t.worktree))) continue;
      const left = hostBudgetLeft(t.host, 'review') - reservations.reduce((sum, [, job]) => sum + job.slots, 0);
      if (left <= 0) continue;
      const max = reviewMaxFor(t.host);
      if (left < need && (max == null || max >= need)) {
        const activeReview = c.store.db.prepare(`
          SELECT 1 FROM dispatches d JOIN tickets p ON p.id=d.ticket_id
          WHERE d.host=? AND d.role='review' AND d.finished_at IS NULL
            AND d.state IN ('launching','running','inflight') AND p.state!='cancel_uncertain'
          LIMIT 1
        `).get(t.host);
        if (activeReview) continue;
      }
      if (t.review_group && peerStillCoding(c, t, open)) {
        if (auditOnce(c, t.id, t.revision, 'review_group_wait', t.review_group)) changed = true;
        continue;
      }
      if (t.review_group && peerAheadInReview(c, t, open)) {
        if (auditOnce(c, t.id, t.revision, 'review_group_chain_wait', t.review_group)) changed = true;
        continue;
      }
      const slots = Math.min(need, left);
      attempted.add(t.id);
      const job = begin(t, slots, max);
      jobs.push(job);
      const done = job.then(() => { active.delete(t); }, () => { active.delete(t); });
      active.set(t, { slots, done });
    }
    if (!active.size) break;
    await Promise.race([...active.values()].map(({ done }) => done));
  }
  for (const result of await Promise.allSettled(jobs)) {
    if (result.status === 'rejected') process.stderr.write(`[hufu] review dispatch err: ${oneLine(String(result.reason), 300)}\n`);
  }

  for (const t of scopedTickets(c)) {
    if (expired()) break;
    if (t.state !== 'queued' || attempted.has(t.id) || open.has(t.id) || c.engine.isStopIntentLive(t.id) ||
        c.store.worktreeBusy(t.worktree, t.host) || depBlocked(c, t) || reviewTriggerReady(c, t)) continue;
    const guardrail = latestGuardrail(c, t.id);
    if (guardrail && guardrail.action !== 'block') continue;
    const deps = depsOf(t), pend = pendingOf(t), ev = c.store.lastEvent(t.id), kp = getKickPending(c, t.id);
    if (stuckReviewRetry(c, t.id, ev, pend)) continue;
    const lastDisp = c.store.db.prepare(`SELECT role FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(t.id) as { role: string } | undefined;
    const qfRole = ev === 'quota_freeze' ? c.store.lastPayload(t.id, 'quota_freeze')?.role : undefined;
    const isRevFreeze = ev === 'quota_freeze' && t.hops > 0 && pend.length === 0 && (qfRole === 'review' || (!qfRole && lastDisp?.role === 'review'));
    const retryQuota = ev === 'quota_freeze' && !isRevFreeze && quotaCanRetryNow(c, t, false);
    const armed = ev === 'append' || ev === 'retry_in_place' || kp != null || ev === 'review_verdict' || ev === 'review_void' ||
      ev === 'decide_card' || (ev === 'start_fail' && t.start_fails < c.engine.maxStart) || retryQuota || (pend.length > 0 && ev !== 'quota_freeze');
    if (armed) {
      if (kp?.not_before_ms && Date.now() < kp.not_before_ms && ev !== 'append' && ev !== 'retry_in_place' && ev !== 'decide_card') continue;
    } else {
      if (!deps.length || t.hops !== 0) continue;
      const depEv = (c.store.db.prepare(`SELECT event_type FROM audit_log WHERE ticket_id=? AND event_type IN ('dep_wait','dep_unlocked','impl_done','start_fail','quota_freeze') ORDER BY seq DESC LIMIT 1`).get(t.id) as { event_type: string } | undefined)?.event_type;
      if (depEv !== 'dep_wait' && depEv !== 'dep_unlocked') continue;
      if (depEv === 'dep_wait') c.store.audit(t.id, 'dep_unlocked', deps.join(','));
    }
    if (hostBudgetLeft(t.host, 'impl') <= 0) continue;
    if (deps.length && t.hops === 0 && await maybeSyncDepBase(c, t, auditOnce)) changed = true;
    const rk = await c.engine.kick(t.id, kp?.executor ?? undefined, admissionCfgFor(c, t.host)?.max_concurrency);
    if (kp != null) {
      const after = c.store.getTicket(t.id);
      if (rk.ok || !after || after.state !== 'queued' || rk.reason?.startsWith('executor_rejected:')) clearKickPending(c, t.id);
    }
    if (rk.ok) markStarted(t.host, 'impl', 1);
    if (rk.ok || rk.reason) changed = true;
  }
  return changed;
}
