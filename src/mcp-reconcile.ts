import fs from 'node:fs';
import path from 'node:path';
import { executorFreezeKey, type ReviewSiblingHint } from './engine.ts';
import { toObs } from './adapter.ts';
import { redactSecrets } from './hooks.ts';
import type { HufuStore } from './store.ts';
import { appendLedgerEntry } from './token-ledger.ts';
import { reconcileReadyTicketMrs, scopedTickets, syncBoundTrackerIssuesBestEffort } from './tracker-sync.ts';
import { isSha40, type AutopilotState, type DispatchObservation, type SessionPolicy, type TicketRecord, type TrackerSnapshot } from './types.ts';
import { resolveRefDirFor, sameWorktree } from './mcp-submit.ts';
import { decideCardAction } from './mcp-cards.ts';
import { type Ctx, DONE, admissionCfgFor, admissionFor, autoMergeEvidenceOk, clearKickPending, depsOf, enter, errRes, getKickPending, isExternalAutopilotLive, leave, liveAuthorizedConfig, maybeReloadConfig, okRes, oneLine, presentTicket, probeCached, probeIdentityOf, refreshHostHealth, repoOriginHost, sameTarget, setKickPending, strArr, writeStateMd } from './mcp-snapshot.ts';

export { isExternalAutopilotLive };
export { runSubmitTicket, runSubmitWave } from './mcp-submit.ts';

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
/** 与 syncInflight 的实现派发条件对齐：只把即将或正在编码的同组票当成阻塞。仅 upsert、未 kick 或已冻结的排队票不阻塞同组。 */
export function implDispatchArmed(c: Ctx, p: TicketRecord): boolean {
  if (p.hops >= c.engine.maxHops || p.start_fails >= c.engine.maxStart) return false;
  const kp = getKickPending(c, p.id);
  if (kp) {
    if (kp.executor) return !executorFreezeActive(c, kp.executor, p.host);
    if (c.engine.codingPool.length && c.engine.codingPool.every((ex) => executorFreezeActive(c, ex, p.host))) return false;
    return true;
  }
  const pend = pendingOf(p);
  const ev = c.store.lastEvent(p.id);
  if (ev === 'append' || ev === 'retry_in_place' || ev === 'review_verdict' || ev === 'review_void' || ev === 'decide_card') return true;
  if (ev === 'start_fail') return p.start_fails < c.engine.maxStart;
  if (ev === 'quota_freeze') {
    const role = c.store.lastPayload(p.id, 'quota_freeze')?.role;
    const lastDisp = c.store.db.prepare(`SELECT role FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(p.id) as { role: string } | undefined;
    const reviewFreeze = p.hops > 0 && pend.length === 0 && (role === 'review' || (!role && lastDisp?.role === 'review'));
    return !reviewFreeze && !quotaFreezeActive(c, p);
  }
  if (p.hops > 0 && pend.length > 0) return true;
  if (p.hops === 0 && depsOf(p).length) {
    const depEv = (c.store.db.prepare(`SELECT event_type FROM audit_log WHERE ticket_id=? AND event_type IN ('dep_wait','dep_unlocked','impl_done','start_fail','quota_freeze') ORDER BY seq DESC LIMIT 1`).get(p.id) as { event_type: string } | undefined)?.event_type;
    if (depEv === 'dep_wait' || depEv === 'dep_unlocked') return true;
  }
  return false;
}
export function reviewTriggerReady(c: Ctx, t: TicketRecord): boolean {
  const pend = pendingOf(t);
  if (t.hops <= 0 || pend.length > 0) return false;
  const ev = c.store.lastEvent(t.id);
  if (ev === 'impl_done') return true;
  if (ev === 'decide_card' && /^card:.+:review_stuck:\d+$/.test(String(c.store.lastPayload(t.id, 'decide_card')?.id ?? ''))) return true;
  if (ev === 'quota_freeze') {
    const lastDisp = c.store.db.prepare(`SELECT role FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(t.id) as { role: string } | undefined;
    const qfRole = c.store.lastPayload(t.id, 'quota_freeze')?.role;
    return (qfRole === 'review' || (!qfRole && lastDisp?.role === 'review')) && quotaCanRetryNow(c, t, true);
  }
  return false;
}
/** 同组仍在编码：launching/running 且尚未 impl_done，或 queued 且真有派发意图。失败、停止、待人、取消未定、额度冻结、依赖阻塞、以及只登记未 kick 的票不等。 */
function peerStillCoding(c: Ctx, self: TicketRecord, open: Set<string>): boolean {
  const group = self.review_group?.trim();
  if (!group) return false;
  for (const p of scopedTickets(c)) {
    if (p.id === self.id || p.review_group !== group) continue;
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
  if (!group) return false;
  const cmp = (a: TicketRecord, b: TicketRecord) => ((a.wave ?? 1) - (b.wave ?? 1)) || a.id.localeCompare(b.id);
  for (const p of scopedTickets(c)) {
    if (p.id === self.id || p.review_group !== group || c.engine.isStopIntentLive(p.id)) continue;
    if (p.state === 'reviewing') return true;
    if (p.state === 'queued' && !open.has(p.id) && !depBlocked(c, p) && reviewTriggerReady(c, p) && cmp(p, self) < 0) return true;
  }
  return false;
}
function reviewGroupInflight(c: Ctx, self: TicketRecord, open: Set<string>): boolean {
  const group = self.review_group?.trim();
  if (!group) return false;
  for (const p of scopedTickets(c)) {
    if (p.id === self.id || p.review_group !== group || c.engine.isStopIntentLive(p.id)) continue;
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
    if (p.id === self.id || p.review_group !== group) continue;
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

function markMerged(store: HufuStore, cur: TicketRecord, auditEvent = 'reconcile_merge', detail = 'merged'): TicketRecord {
  cur.state = 'merged';
  store.saveTicket(cur);
  store.db.prepare(`UPDATE cards SET decision='cancelled', decided_at=? WHERE ticket_id=? AND decision IS NULL AND kind!='cancel_uncertain'`).run(store.now(), cur.id);
  store.putGc({ ticket_id: cur.id, host: cur.host, worktree: cur.worktree, branch: cur.branch, state: cur.worktree ? 'ready' : 'done', reason: cur.worktree ? null : 'no_worktree', attempts: 0, updated_at: store.now() });
  store.audit(cur.id, auditEvent, detail, null, { revision: cur.revision, sha: cur.reviewed_sha || cur.head_sha, merged: true });
  return cur;
}
function markClosed(store: HufuStore, cur: TicketRecord, resolution: 'indirect_merged' | 'stopped', reason: string, auditEvent: string): TicketRecord {
  if (resolution === 'indirect_merged') return markMerged(store, cur, auditEvent, reason || `已间接合入 ${cur.target_branch}`);
  cur.state = 'stopped';
  store.saveTicket(cur);
  store.db.prepare(`UPDATE cards SET decision='stopped', decided_at=? WHERE ticket_id=? AND decision IS NULL AND kind!='cancel_uncertain'`).run(store.now(), cur.id);
  store.audit(cur.id, auditEvent, reason || 'manual_close', null, { summary: reason || '已手动收口停止' });
  return cur;
}
export async function bindMr(c: Ctx, ticketId: string, mrIid: number, mrUrl?: string): Promise<{ ok: true; ticket: TicketRecord } | { ok: false; err: string }> {
  const t = c.store.getTicket(ticketId);
  if (!t) return { ok: false, err: 'missing_ticket' };
  if (t.state === 'merging' || t.state === 'merged' || t.state === 'stopped' || t.state === 'cancel_uncertain') return { ok: false, err: `cannot bind mr in state ${t.state}` };
  if (t.mr_iid != null && t.mr_iid !== mrIid) return { ok: false, err: 'mr_already_bound' };
  if (!Number.isInteger(mrIid) || mrIid < 1) return { ok: false, err: 'invalid_mr_iid' };
  const originHost = c.originHostMemo ?? (c.originHostMemo = repoOriginHost(c.cwd));
  const isLoc = c.cfg.tracker.kind === 'local' || (c.cfg.tracker.kind === 'auto' && !c.project && !originHost);
  if (isLoc || !c.project) return { ok: false, err: 'missing_project' };
  const tr = await c.adapter.probeTracker(c.project, mrIid).catch(() => null);
  if (!tr || (tr.state !== 'opened' && tr.state !== 'merged')) return { ok: false, err: 'mr_not_opened' };
  if (tr.source_branch && tr.source_branch !== t.branch) return { ok: false, err: 'source_branch_mismatch' };
  if (tr.target_branch && tr.target_branch !== t.target_branch) return { ok: false, err: 'target_branch_mismatch' };
  if (tr.state === 'merged') {
    const expSha = t.reviewed_sha || t.head_sha;
    if (!isSha40(expSha) || tr.source_sha !== expSha) return { ok: false, err: 'merged_sha_mismatch' };
  }
  const url = (mrUrl || tr.url || '').trim();
  if (!url) return { ok: false, err: 'missing_mr_url' };
  const saved = c.store.tx(() => {
    const cur = c.store.getTicket(ticketId);
    if (!cur || cur.state === 'merging' || cur.state === 'merged' || cur.state === 'stopped' || cur.state === 'cancel_uncertain') return null;
    if (cur.mr_iid != null && cur.mr_iid !== mrIid) return null;
    const expSha = cur.reviewed_sha || cur.head_sha;
    if (tr.state === 'merged' && (!isSha40(expSha) || tr.source_sha !== expSha)) return null;
    cur.mr_iid = mrIid; cur.mr_url = url;
    c.store.saveTicket(cur);
    c.store.audit(ticketId, 'bind_mr', `#${mrIid}`, null, { mr_iid: mrIid, mr_url: url });
    return tr.state === 'merged' ? markMerged(c.store, cur) : cur;
  });
  return saved ? { ok: true, ticket: saved } : { ok: false, err: 'bind_failed' };
}

function skipAuditDedup(c: Ctx, ticketId: string, revision: number, event: string, reason: string): boolean {
  const rows = c.store.db.prepare(`SELECT payload_json FROM audit_log WHERE ticket_id=? AND event_type=? AND summary=?`).all(ticketId, event, reason) as Array<{ payload_json: string }>;
  const hit = rows.some((r) => {
    try { return (JSON.parse(r.payload_json) as { rev?: number }).rev === revision; } catch { return false; }
  });
  if (hit) return false;
  c.store.audit(ticketId, event, reason, null, { rev: revision });
  return true;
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
const RECONCILE_FLYING = new Set(['launching', 'running', 'reviewing', 'merging', 'cancel_uncertain']);
async function reconcileTicketMerge(c: Ctx, row: TicketRecord, opts: { mode: 'sync_tracker' | 'sync_branch' | 'manual'; allowTerminal?: boolean; tracker?: TrackerSnapshot | null; detail?: string }): Promise<'merged' | 'state_changed' | 'no'> {
  const ident = probeIdentityOf(c);
  const sha0 = row.reviewed_sha || row.head_sha;
  if (!isSha40(sha0) || sha0 === row.base_sha) return 'no';
  const askAnc = c.adapter.isAncestor ? c.adapter.isAncestor.bind(c.adapter) : undefined;
  const canAnc = Boolean(row.worktree && askAnc);
  let viaDirect = false, viaAncestor = false;
  if (opts.mode === 'sync_tracker') {
    if (c.stale || DONE.has(row.state) || RECONCILE_FLYING.has(row.state) || row.mr_iid == null) return 'no';
    const tr = opts.tracker ?? null;
    const targetOk = !tr?.target_branch || tr.target_branch === row.target_branch;
    viaDirect = Boolean(tr?.state === 'merged' && targetOk && tr.source_sha === sha0);
    if (!viaDirect && tr?.state === 'merged' && targetOk && canAnc && askAnc) viaAncestor = await askAnc(row.host, row.worktree, sha0, tr.target_tip || row.target_branch).catch(() => false);
  } else if (opts.mode === 'sync_branch') {
    if (c.stale || DONE.has(row.state) || RECONCILE_FLYING.has(row.state) || !canAnc || !askAnc) return 'no';
    viaAncestor = await askAnc(row.host, row.worktree, sha0, row.target_branch).catch(() => false);
  } else if (row.mr_iid != null && c.project && c.cfg.tracker.kind !== 'local') {
    const tr = await c.adapter.probeTracker(c.project, row.mr_iid).catch(() => null);
    const targetOk = !tr?.target_branch || tr.target_branch === row.target_branch;
    if (tr?.state === 'merged' && targetOk) {
      if (tr.source_sha === sha0) viaDirect = true;
      else if (canAnc && askAnc) viaAncestor = await askAnc(row.host, row.worktree, sha0, tr.target_tip || row.target_branch).catch(() => false);
    }
  }
  if (opts.mode === 'manual' && !viaDirect && !viaAncestor && canAnc && askAnc) viaAncestor = await askAnc(row.host, row.worktree, sha0, row.target_branch).catch(() => false);
  if (!viaDirect && !viaAncestor) return 'no';
  if (probeIdentityOf(c) !== ident) return 'state_changed';
  const applied = c.store.tx(() => {
    const cur = c.store.getTicket(row.id);
    const curSha = cur ? (cur.reviewed_sha || cur.head_sha) : null;
    if (!cur || !isSha40(curSha) || c.store.hasInflight(cur.id)) return false;
    if (opts.mode === 'manual') {
      if (cur.state === 'merged' || (!opts.allowTerminal && DONE.has(cur.state)) || RECONCILE_FLYING.has(cur.state)) return false;
      if (cur.revision !== row.revision || cur.mr_iid !== row.mr_iid || cur.target_branch !== row.target_branch || curSha !== sha0) return false;
    } else {
      if (DONE.has(cur.state) || RECONCILE_FLYING.has(cur.state)) return false;
      if (cur.revision !== row.revision || cur.target_branch !== row.target_branch || curSha !== sha0) return false;
      if (opts.mode === 'sync_tracker' && cur.mr_iid !== row.mr_iid) return false;
    }
    if (curSha === cur.base_sha) return false;
    if (viaDirect && opts.mode === 'sync_tracker' && opts.tracker?.source_sha !== curSha) return false;
    const event = opts.mode === 'sync_tracker' && viaDirect ? 'reconcile_merge' : 'reconcile_indirect_merge';
    const detail = opts.mode === 'manual' ? ((opts.detail ?? '').trim() || `已间接合入 ${cur.target_branch}`) : (viaDirect ? 'merged' : `已间接合入 ${cur.target_branch}`);
    markMerged(c.store, cur, event, detail);
    return true;
  });
  return applied ? 'merged' : 'state_changed';
}

function refreshLocalLive(c: Ctx, d: { dispatch_id: string; receipt_path: string; live_activity?: string | null }): void {
  const liveStamp = c.liveStamp ?? (c.liveStamp = new Map());
  const livePath = path.join(path.dirname(d.receipt_path), 'live.json');
  let st: fs.Stats;
  try { st = fs.statSync(livePath); } catch { return; }
  if (!(st.mtimeMs > (liveStamp.get(d.dispatch_id) ?? 0)) || st.size <= 0) return;
  let raw = '';
  try { raw = fs.readFileSync(livePath, 'utf8'); } catch { return; }
  if (!raw.trim()) return;
  let activity = '';
  try {
    const obj = JSON.parse(raw) as { activity?: unknown };
    activity = typeof obj.activity === 'string' ? oneLine(redactSecrets(obj.activity).text, 120) : '';
  } catch { liveStamp.set(d.dispatch_id, st.mtimeMs); return; }
  liveStamp.set(d.dispatch_id, st.mtimeMs);
  if (activity && activity !== (d.live_activity ?? '')) c.store.updateDispatchActivity(d.dispatch_id, activity);
}
function pruneRuntimeMaps(c: Ctx): void {
  const live = new Set(c.store.inflight().map((d) => d.dispatch_id));
  if (c.lastProbe) for (const id of [...c.lastProbe.keys()]) if (!live.has(id)) c.lastProbe.delete(id);
  if (c.liveStamp) for (const id of [...c.liveStamp.keys()]) if (!live.has(id)) c.liveStamp.delete(id);
  const openTickets = new Set(c.store.listTickets().filter((t) => !DONE.has(t.state)).map((t) => t.id));
  const dropIds = (m?: Map<string, number>) => { if (!m) return; for (const id of [...m.keys()]) if (!openTickets.has(id)) m.delete(id); };
  if (c.mrLookupAt) for (const id of c.mrLookupAt.keys()) if (!openTickets.has(id)) c.mrLookupAt.delete(id);
  dropIds(c.indirectProbeAt);
  if (c.detailCache) for (const id of [...c.detailCache.keys()]) if (!openTickets.has(id.split(':').pop() ?? id)) c.detailCache.delete(id);
  const openCards = new Set(c.store.listOpenCards().map((x) => x.id));
  if (c.cuProbeAt) for (const id of [...c.cuProbeAt.keys()]) if (!openCards.has(id)) c.cuProbeAt.delete(id);
  const gcIds = new Set(c.store.listGc().map((g) => g.ticket_id));
  if (c.gcHealAt) for (const id of [...c.gcHealAt.keys()]) if (!gcIds.has(id)) c.gcHealAt.delete(id);
}
function readPidFile(file: string): number | null {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch { return null; }
}
function pidAlive(pid: number | null): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
/** 回执目录里没有仍存活的 worker.pid / child.pid 才算 worker 已结束。缺文件视为不存活；没有回执路径则无法确认。 */
function workerConfirmedGone(receiptPath: string | null | undefined): boolean {
  if (!receiptPath) return false;
  const dir = path.dirname(receiptPath);
  return !pidAlive(readPidFile(path.join(dir, 'worker.pid'))) && !pidAlive(readPidFile(path.join(dir, 'child.pid')));
}
function consumableTerminal(obs: { remote?: string; kind?: string; review?: { head_sha?: string } } | undefined): boolean {
  if (!obs || obs.remote !== 'dead') return false;
  if (obs.kind === 'done' || obs.kind === 'error' || obs.kind === 'ask') return true;
  return obs.kind === 'started' && isSha40(obs.review?.head_sha);
}
async function maybeSyncDepBase(c: Ctx, t: TicketRecord): Promise<boolean> {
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
async function ingestTerminal(c: Ctx, obs: DispatchObservation): Promise<void> {
  try { await c.engine.ingest(obs); }
  finally {
    try {
      const row = c.store.dispatch(obs.dispatch_id);
      if (row?.finished_at) {
        const file = path.join(c.store.dbDir, 'usage-ledger.jsonl');
        const key = `usage_ledger:${row.dispatch_id}`;
        // 两个 MCP 进程可能同时拿到同一条在飞记录。只有一个进程能领取写入权。
        if (c.store.db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)').run(key, JSON.stringify(row.finished_at)).changes) {
          try {
            appendLedgerEntry(file, {
              ts: row.finished_at, repo: c.project || path.basename(c.cwd), host: row.host,
              ticket_id: row.ticket_id, dispatch_id: row.dispatch_id, role: row.role,
              executor: row.executor, family: row.family, state: row.state,
              model_version: row.model_version ?? null, thinking: row.thinking ?? null,
              duration_ms: row.duration_ms ?? null, input_tokens: row.input_tokens ?? null,
              output_tokens: row.output_tokens ?? null, cache_read_tokens: row.cache_read_tokens ?? null,
            });
          } catch { c.store.db.prepare('DELETE FROM meta WHERE key=?').run(key); }
        }
      }
    } catch { /* SQLite 已完成终态，账本失败不阻塞对账。 */ }
  }
}

export async function syncInflight(c: Ctx, driver: 'mcp' | 'autopilot' = 'mcp'): Promise<void> {
  if (c.stale || (driver === 'mcp' && c.managedTicketWorktree)) return;
  if (driver !== 'autopilot' && isExternalAutopilotLive(c.store)) return;
  if (c.syncing) {
    c.syncQueued = true;
    const p = c.syncPromise;
    if (p) await p;
    if (c.syncQueued && !c.syncing && !c.stale) { c.syncQueued = false; await syncInflight(c, driver); }
    else if (c.syncPromise && c.syncPromise !== p) await c.syncPromise;
    return;
  }
  c.syncing = true; enter(c);
  const run = (async () => {
    try {
    const inScope = (tid: string) => !c.autopilotScope || c.autopilotScope.has(tid);
    const expired = () => c.stale || Boolean(c.autopilotDeadlineMs && Date.now() >= c.autopilotDeadlineMs);
    let changed = maybeReloadConfig(c);
    const lastProbe = c.lastProbe ?? (c.lastProbe = new Map());
    for (const d of c.store.inflight()) {
      if (expired()) break;
      if (!inScope(d.ticket_id)) continue;
      if (c.engine.starting.has(d.dispatch_id)) { lastProbe.set(d.dispatch_id, Date.now()); continue; }
      let handled = false;
      let sawDiskTerminal = false;
      if (d.receipt_path && fs.existsSync(d.receipt_path)) {
        try {
          const raw: unknown = JSON.parse(fs.readFileSync(d.receipt_path, 'utf8'));
          const row = raw && typeof raw === 'object' ? raw as { schema_version?: unknown } : null;
          const obs = row?.schema_version === 1 ? toObs(d.dispatch_id, raw, 'unknown') : undefined;
          if (obs && consumableTerminal(obs)) {
            if (workerConfirmedGone(d.receipt_path)) {
              await ingestTerminal(c, obs); changed = true; handled = true;
            } else {
              sawDiskTerminal = true;
            }
          }
        } catch {}
      }
      if (!handled && d.host === 'local' && d.receipt_path) refreshLocalLive(c, d);
      if (!handled && (sawDiskTerminal || Date.now() - (lastProbe.get(d.dispatch_id) ?? 0) > 6000)) {
        lastProbe.set(d.dispatch_id, Date.now());
        const obs = await c.adapter.status(d.dispatch_id, d.host, d.receipt_path).catch(() => null);
        if (obs && obs.schema_version === 1 && obs.dispatch_id === d.dispatch_id) {
          if (obs.remote === 'alive') {
            if (obs.activity && obs.activity !== d.live_activity) c.store.updateDispatchActivity(d.dispatch_id, obs.activity);
          } else if (obs.remote === 'unknown') {
            c.engine.noteLivenessUnknown(d, obs);
          } else if (consumableTerminal(obs) && (workerConfirmedGone(d.receipt_path) || obs.summary?.startsWith('pid reused:'))) {
            await ingestTerminal(c, obs); changed = true;
          }
        }
      }
    }
    const cuAt = c.cuProbeAt ?? (c.cuProbeAt = new Map());
    for (const card of c.store.listOpenCards()) {
      if (expired()) break;
      if (!inScope(card.ticket_id) || card.kind !== 'cancel_uncertain' || Date.now() - (cuAt.get(card.id) ?? 0) < 15000) continue;
      cuAt.set(card.id, Date.now());
      const d = c.store.dispatch(card.body);
      if (!d) continue;
      const obs = await c.adapter.status(d.dispatch_id, d.host, d.receipt_path).catch(() => null);
      if (obs?.remote === 'dead') {
        const res = decideCardAction(c.store, card.id, 'confirmed_dead', 'advisor', c.engine.maxHops);
        if (res.ok) changed = true;
      }
    }
    refreshHostHealth(c, c.targetHost || 'local');
    const open = new Set(c.store.listOpenCards().map((x) => x.ticket_id));
    const startedByHost = new Map<string, number>();
    const hostBudgetLeft = (host: string, role: 'impl' | 'review'): number => {
      const dec = admissionFor(c, role, host);
      if (dec.zone === 'red') return 0;
      return Math.max(0, dec.allowCount - (startedByHost.get(host) ?? 0));
    };
    const markStartedHost = (host: string, count = 1) => {
      if (count > 0) startedByHost.set(host, (startedByHost.get(host) ?? 0) + count);
    };
    for (const t of scopedTickets(c)) {
      if (expired()) break;
      if (c.engine.isStopIntentLive(t.id)) continue;
      const admission = admissionCfgFor(c, t.host), maxConc = admission?.max_concurrency, reviewMax = admission?.max_review_concurrency ?? maxConc;
      if (t.state === 'reviewing' && !open.has(t.id) && !c.store.hasInflight(t.id) && !c.store.worktreeBusy(t.worktree, t.host, t.id)) {
        const left = hostBudgetLeft(t.host, 'review');
        if (left > 0) {
          const cr = await c.engine.continueReviewRound(t.id, left, reviewMax, t.review_group ? reviewSiblingHints(c, t) : undefined);
          if (cr.startedCount > 0) { markStartedHost(t.host, cr.startedCount); changed = true; }
        }
        continue;
      }
      if (t.state !== 'queued' || open.has(t.id) || c.store.worktreeBusy(t.worktree, t.host)) continue;
      const deps = depsOf(t);
      if (deps.some((id) => c.store.getTicket(id)?.state !== 'merged')) continue;
      const pend = JSON.parse(t.pending_input_json || '[]') as unknown[], ev = c.store.lastEvent(t.id);
      const lastDisp = c.store.db.prepare(`SELECT role FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(t.id) as { role: string } | undefined;
      const qfRole = ev === 'quota_freeze' ? c.store.lastPayload(t.id, 'quota_freeze')?.role : undefined;
      const isRevFreeze = ev === 'quota_freeze' && t.hops > 0 && pend.length === 0 && (qfRole === 'review' || (!qfRole && lastDisp?.role === 'review'));
      const kp = getKickPending(c, t.id);
      if (reviewTriggerReady(c, t)) {
        const left = hostBudgetLeft(t.host, 'review');
        if (left <= 0) continue;
        const needRev = c.engine.workflow.review_mode === 'dual' ? 2 : 1;
        const hostInFlight = c.store.inflight().filter((d) => d.host === t.host).length;
        if (needRev > 1 && left < needRev && hostInFlight > 0 && (reviewMax == null || reviewMax >= needRev)) continue;
        if (t.review_group && peerStillCoding(c, t, open)) {
          if (skipAuditDedup(c, t.id, t.revision, 'review_group_wait', t.review_group)) changed = true;
          continue;
        }
        if (t.review_group && peerAheadInReview(c, t, open)) {
          if (skipAuditDedup(c, t.id, t.revision, 'review_group_chain_wait', t.review_group)) changed = true;
          continue;
        }
        const siblings = t.review_group ? reviewSiblingHints(c, t) : undefined;
        const br = await c.engine.beginReviews(t.id, Math.min(needRev, left), reviewMax, siblings);
        if (br.ok && br.executors?.length) markStartedHost(t.host, br.executors.length);
        if (br.reason === 'clean_commit_nudge') { changed = true; c.syncQueued = true; }
        else if (br.ok || br.reason === 'clean_commit' || br.reason === 'all_reviewers_frozen') changed = true;
      } else if (ev === 'append' || ev === 'retry_in_place' || kp != null || ev === 'review_verdict' || ev === 'review_void' || ev === 'decide_card' || (ev === 'start_fail' && t.start_fails < c.engine.maxStart) || (ev === 'quota_freeze' && !isRevFreeze && quotaCanRetryNow(c, t, false)) || (t.hops > 0 && pend.length > 0 && (ev !== 'quota_freeze' || quotaCanRetryNow(c, t, false)))) {
        if (kp?.not_before_ms && Date.now() < kp.not_before_ms && ev !== 'append' && ev !== 'retry_in_place' && ev !== 'decide_card') continue;
        if (hostBudgetLeft(t.host, 'impl') <= 0) continue;
        if (deps.length && t.hops === 0 && await maybeSyncDepBase(c, t)) changed = true;
        const rk = await c.engine.kick(t.id, kp?.executor ?? undefined, maxConc);
        if (kp != null) {
          const after = c.store.getTicket(t.id);
          if (rk.ok || !after || after.state !== 'queued' || rk.reason?.startsWith('executor_rejected:')) clearKickPending(c, t.id);
        }
        if (rk.ok) markStartedHost(t.host);
        if (rk.ok || rk.reason) changed = true;
      } else if (deps.length && t.hops === 0) {
        const depEv = (c.store.db.prepare(`SELECT event_type FROM audit_log WHERE ticket_id=? AND event_type IN ('dep_wait','dep_unlocked','impl_done','start_fail','quota_freeze') ORDER BY seq DESC LIMIT 1`).get(t.id) as { event_type: string } | undefined)?.event_type;
        if (depEv === 'dep_wait' || depEv === 'dep_unlocked') {
          if (depEv === 'dep_wait') c.store.audit(t.id, 'dep_unlocked', deps.join(','));
          if (hostBudgetLeft(t.host, 'impl') <= 0) continue;
          if (await maybeSyncDepBase(c, t)) changed = true;
          const rk = await c.engine.kick(t.id, undefined, maxConc);
          if (rk.ok) markStartedHost(t.host);
          if (rk.ok || rk.reason) changed = true;
        }
      }
    }
    if (await reconcileReadyTicketMrs(c, { bindMr, skipAuditDedup, expired })) changed = true;
    if (c.project && c.cfg.tracker.kind !== 'local') {
      for (const row of scopedTickets(c)) {
        if (expired() || DONE.has(row.state) || RECONCILE_FLYING.has(row.state) || row.mr_iid == null) continue;
        const tr = probeCached(c, row.mr_iid);
        if ((await reconcileTicketMerge(c, row, { mode: 'sync_tracker', tracker: tr })) === 'merged') changed = true;
      }
    }
    const blocked = new Set(c.store.listOpenCards().map((x) => x.ticket_id));
    for (const row of scopedTickets(c)) {
      const liveCfg = liveAuthorizedConfig(c, 'auto_merge');
      if (expired() || !liveCfg) break;
      if (c.autopilotParked?.has(row.id)) continue;
      const t = c.store.getTicket(row.id);
      if (!t || t.state !== 'ready_to_merge' || blocked.has(t.id) || c.engine.isStopIntentLive(t.id)) continue;
      if (t.review_group && reviewGroupInflight(c, t, blocked)) { if (skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', 'review_group_inflight')) changed = true; continue; }
      if (!autoMergeEvidenceOk(c, t, liveCfg)) { if (skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', 'review_evidence')) changed = true; continue; }
      try {
        const eng = c.engine, engCfg = c.cfg;
        const m = await eng.approveMerge(t.id, { revision: t.revision, sha: t.reviewed_sha ?? undefined }, () => { const live = liveAuthorizedConfig(c, 'auto_merge'); return Boolean(live && sameTarget(engCfg, live) && autoMergeEvidenceOk(c, c.store.getTicket(t.id) ?? t, live)); });
        if (m.ok) changed = true; else if (skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', m.reason ?? 'merge_failed')) changed = true;
      } catch (e) { if (skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', (e as Error).message || 'merge_failed')) changed = true; }
    }
    if (c.adapter.isAncestor) {
      const indAt = c.indirectProbeAt ?? (c.indirectProbeAt = new Map());
      for (const row of scopedTickets(c)) {
        if (expired() || DONE.has(row.state) || RECONCILE_FLYING.has(row.state) || c.engine.isStopIntentLive(row.id)) continue;
        const sha = row.reviewed_sha || row.head_sha;
        if (!isSha40(sha) || sha === row.base_sha || !row.worktree) continue;
        if (Date.now() - (indAt.get(row.id) ?? 0) < 60000) continue;
        indAt.set(row.id, Date.now());
        if ((await reconcileTicketMerge(c, row, { mode: 'sync_branch' })) === 'merged') changed = true;
      }
    }
    for (const g of c.store.listGc()) {
      if (expired()) break;
      if (!inScope(g.ticket_id)) continue;
      const healAt = c.gcHealAt ?? (c.gcHealAt = new Map());
      if (g.state === 'blocked' && Date.now() - (healAt.get(g.ticket_id) ?? 0) >= 60000) {
        healAt.set(g.ticket_id, Date.now());
        try {
          const insp = await c.adapter.inspectWorktree(g.host, g.worktree);
          if (insp.missing) {
            const healed = await c.engine.gcWorktree(g.ticket_id, { worktree: g.worktree, healMissingOnly: true });
            if (healed.state === 'done') changed = true;
            continue;
          }
        } catch {}
      }
      if (!liveAuthorizedConfig(c, 'auto_delete')) continue;
      const resumeDrop = g.state === 'deferred' && g.reason === 'auth_revoked' && Boolean(c.adapter.hasPendingDrop?.(g.worktree, g.branch));
      if (g.state !== 'ready' && !resumeDrop) continue;
      const rev = c.store.getTicket(g.ticket_id)?.revision ?? 0;
      try {
        const eng = c.engine, engCfg = c.cfg;
        const res = await eng.gcWorktree(g.ticket_id, { worktree: g.worktree }, () => { const live = liveAuthorizedConfig(c, 'auto_delete'); return live && sameTarget(engCfg, live) ? live.gc.allowed_ignored_dirs : false; });
        if (res.state !== 'ready') changed = true;
        if ((res.state === 'blocked' || res.state === 'deferred' || res.reason === 'auth_revoked') && skipAuditDedup(c, g.ticket_id, rev, 'auto_gc_skip', res.reason ?? res.state)) changed = true;
      } catch (e) {
        if (skipAuditDedup(c, g.ticket_id, rev, 'auto_gc_skip', (e as Error).message || 'gc_failed')) changed = true;
      }
    }
      if (!expired()) syncBoundTrackerIssuesBestEffort(c.store, c.cwd, c.cfg, 'close_merged', scopedTickets(c));
      pruneRuntimeMaps(c);
      if (changed) writeStateMd(c);
    } catch (e) { process.stderr.write(`[hufu] sync err: ${(e as Error).message}\n`); }
    finally { c.syncing = false; c.syncPromise = null; leave(c); }
  })();
  c.syncPromise = run;
  await run;
  if (c.syncQueued && !c.stale) { c.syncQueued = false; await syncInflight(c, driver); }
}

export function runCloseTicket(c: Ctx, args: Record<string, any>, flag: { mutated: boolean }) {
  const tid = String(args.ticket_id ?? '').trim();
  clearKickPending(c, tid);
  const resMode = args.resolution === 'stopped' ? 'stopped' : args.resolution === 'indirect_merged' ? 'indirect_merged' : '';
  if (!tid || !resMode) return errRes('invalid_args: expected ticket_id and resolution (indirect_merged | stopped)');
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  const txRes = c.store.tx(() => {
    const cur = c.store.getTicket(tid);
    if (!cur) return { err: 'missing_ticket' } as const;
    if (c.store.hasInflight(tid) || ['launching', 'running', 'reviewing', 'merging', 'cancel_uncertain'].includes(cur.state)) {
      return { err: `ticket_in_flight: stop or settle ${tid} before closing` } as const;
    }
    return { ticket: markClosed(c.store, { ...cur }, resMode, reason, 'manual_close') } as const;
  });
  if ('err' in txRes && txRes.err) return errRes(txRes.err);
  if (txRes.ticket) syncBoundTrackerIssuesBestEffort(c.store, c.cwd, c.cfg, 'close_merged', [txRes.ticket]);
  flag.mutated = true;
  return okRes({ ticket: presentTicket(txRes.ticket) });
}

export async function runReconcile(c: Ctx, args: Record<string, any>, flag: { mutated: boolean }) {
  const wantIds = args.ticket_ids !== undefined ? strArr(args.ticket_ids) : null;
  if (args.ticket_ids !== undefined && !wantIds) return errRes('invalid_ticket_ids');
  const forceClose = args.force_close === true;
  const includeTerminal = args.include_terminal_non_merged === true;
  const allowTerminal = includeTerminal || Boolean(wantIds?.length && forceClose);
  const resolution: 'indirect_merged' | 'stopped' = args.resolution === 'stopped' ? 'stopped' : 'indirect_merged';
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  const flyingSet = new Set(['launching', 'running', 'reviewing', 'merging', 'cancel_uncertain']);
  const candidates = c.store.listTickets().filter((t) => (!wantIds || wantIds.includes(t.id)) && t.state !== 'merged');
  const reconciled_merged: string[] = [], reconciled_closed: string[] = [], gc_healed: string[] = [], skipped: Array<{ id: string; reason: string; hint?: string }> = [];
  for (const row of candidates) {
    if (c.store.hasInflight(row.id) || flyingSet.has(row.state)) { skipped.push({ id: row.id, reason: 'in_flight' }); continue; }
    if (!allowTerminal && DONE.has(row.state)) {
      if (wantIds?.includes(row.id)) skipped.push({ id: row.id, reason: 'terminal_non_merged', hint: '可传 include_terminal_non_merged: true 对账已终止旧票' });
      continue;
    }
    const mergedRes = await reconcileTicketMerge(c, row, { mode: 'manual', allowTerminal, detail: reason });
    if (mergedRes === 'merged') { reconciled_merged.push(row.id); flag.mutated = true; }
    else if (mergedRes === 'state_changed') skipped.push({ id: row.id, reason: 'state_changed' });
    else if (forceClose) {
      const applied = c.store.tx(() => {
        const cur = c.store.getTicket(row.id);
        if (!cur || cur.state === 'merged' || (!allowTerminal && DONE.has(cur.state)) || flyingSet.has(cur.state) || c.store.hasInflight(cur.id) || cur.revision !== row.revision) return false;
        markClosed(c.store, cur, resolution, reason || 'manual_reconcile', 'reconcile_manual');
        return true;
      });
      if (applied) {
        if (resolution === 'indirect_merged') reconciled_merged.push(row.id);
        else reconciled_closed.push(row.id);
        flag.mutated = true;
      } else skipped.push({ id: row.id, reason: 'state_changed' });
    } else {
      skipped.push({ id: row.id, reason: 'not_merged_yet', hint: '若已变基或通过整合分支合入，可带 force_close: true, resolution: "indirect_merged" 手动核销' });
    }
  }
  for (const g of c.store.listGc()) {
    if (g.state !== 'blocked' && g.state !== 'deferred' && g.state !== 'ready') continue;
    if (wantIds && !wantIds.includes(g.ticket_id)) continue;
    try {
      const insp = await c.adapter.inspectWorktree(g.host, g.worktree);
      if (insp.missing) {
        const res = await c.engine.gcWorktree(g.ticket_id, { worktree: g.worktree, healMissingOnly: true });
        if (res.state === 'done') { gc_healed.push(g.ticket_id); flag.mutated = true; }
        else skipped.push({ id: g.ticket_id, reason: res.reason ?? 'gc_heal_skipped' });
      }
    } catch { skipped.push({ id: g.ticket_id, reason: 'gc_heal_error' }); }
  }
  syncBoundTrackerIssuesBestEffort(c.store, c.cwd, c.cfg, 'close_merged', wantIds ? c.store.listTickets().filter((t) => wantIds.includes(t.id)) : undefined);
  return okRes({ reconciled_merged, reconciled_closed, gc_healed, skipped });
}

export async function runGcPrune(c: Ctx, args: Record<string, any>, flag: { mutated: boolean }) {
  const wantIds = args.ticket_ids !== undefined ? strArr(args.ticket_ids) : null;
  if (args.ticket_ids !== undefined && !wantIds) return errRes('invalid_ticket_ids');
  const dryRun = args.dry_run !== false;
  const confirmed = args.confirm === true;
  const forceDirty = args.force_dirty === true;
  const preview: Array<Record<string, unknown>> = [], pruned: string[] = [], healed: string[] = [], skipped: Array<{ id: string; reason: string }> = [];
  for (const g of c.store.listGc()) {
    if (wantIds && !wantIds.includes(g.ticket_id)) continue;
    const preT = c.store.getTicket(g.ticket_id);
    if (!preT || preT.state !== 'merged') { skipped.push({ id: g.ticket_id, reason: 'ticket_not_merged' }); continue; }
    if (!sameWorktree(preT.host, preT.worktree, g.worktree) || preT.branch !== g.branch || preT.host !== g.host) { skipped.push({ id: g.ticket_id, reason: 'stale_gc_identity' }); continue; }
    if (c.store.hasInflight(g.ticket_id) || c.store.worktreeBusy(preT.worktree, preT.host)) { skipped.push({ id: g.ticket_id, reason: 'in_flight' }); continue; }
    if (dryRun || !confirmed) {
      try {
        const insp = await c.adapter.inspectWorktree(preT.host, preT.worktree, c.cfg.gc.allowed_ignored_dirs);
        preview.push({
          ticket_id: g.ticket_id, host: preT.host, worktree: preT.worktree, branch: preT.branch,
          gc_state: g.state, reason: g.reason, missing: Boolean(insp.missing),
          clean: insp.clean, stash_count: insp.stash_count, extra_ignored: insp.extra_ignored,
        });
      } catch { skipped.push({ id: g.ticket_id, reason: 'gc_prune_error' }); }
      continue;
    }
    const claim = c.store.tx(() => {
      const cur = c.store.getTicket(g.ticket_id);
      const curGc = c.store.db.prepare(`SELECT state, reason FROM gc_queue WHERE ticket_id=?`).get(g.ticket_id) as { state?: string; reason?: string | null } | undefined;
      if (!cur || cur.state !== 'merged') return { skip: 'ticket_not_merged' } as const;
      if (!sameWorktree(cur.host, cur.worktree, g.worktree) || cur.branch !== g.branch || cur.host !== g.host) return { skip: 'stale_gc_identity' } as const;
      if (!curGc || curGc.state === 'done') return { skip: 'already_done' } as const;
      if (curGc.state === 'running' || c.store.hasInflight(g.ticket_id) || c.store.worktreeBusy(cur.worktree, cur.host)) return { skip: 'in_flight' } as const;
      const prevState = curGc.state as 'ready' | 'blocked' | 'deferred' | 'done';
      const prevReason = curGc.reason ?? null;
      c.store.patchGc(g.ticket_id, 'running', null);
      return { cur, prevState, prevReason } as const;
    });
    if ('skip' in claim && claim.skip) { skipped.push({ id: g.ticket_id, reason: claim.skip }); continue; }
    const { cur, prevState, prevReason } = claim;
    const restoreLock = () => {
      c.store.tx(() => {
        const nowGc = c.store.db.prepare(`SELECT state FROM gc_queue WHERE ticket_id=?`).get(g.ticket_id) as { state?: string } | undefined;
        if (nowGc?.state === 'running') c.store.patchGc(g.ticket_id, prevState, prevReason);
      });
    };
    try {
      const insp = await c.adapter.inspectWorktree(cur.host, cur.worktree, c.cfg.gc.allowed_ignored_dirs);
      if (insp.missing) {
        restoreLock();
        const res = await c.engine.gcWorktree(g.ticket_id, { worktree: cur.worktree, healMissingOnly: true });
        if (res.state === 'done') { healed.push(g.ticket_id); flag.mutated = true; }
        else skipped.push({ id: g.ticket_id, reason: res.reason ?? 'gc_heal_skipped' });
        continue;
      }
      const expSha = cur.reviewed_sha ?? cur.head_sha ?? undefined;
      const rm = await c.adapter.removeWorktreeSafe(cur.host, cur.worktree, cur.branch, expSha, c.cfg.gc.allowed_ignored_dirs, undefined, (pd) => { c.store.setMetaJson(`gc_drop:${g.ticket_id}`, pd); }, forceDirty);
      if (rm.removed) {
        const committed = c.store.tx(() => {
          const nowGc = c.store.db.prepare(`SELECT state FROM gc_queue WHERE ticket_id=?`).get(g.ticket_id) as { state?: string } | undefined;
          if (nowGc?.state !== 'running') return false;
          c.store.db.prepare('DELETE FROM meta WHERE key=?').run(`gc_drop:${g.ticket_id}`);
          c.store.db.prepare(`UPDATE cards SET decision='pruned', decided_at=? WHERE ticket_id=? AND kind='gc_blocked' AND decision IS NULL`).run(c.store.now(), g.ticket_id);
          c.store.patchGc(g.ticket_id, 'done', forceDirty ? 'pruned_force_dirty' : 'pruned');
          c.store.audit(g.ticket_id, 'gc_pruned', cur.worktree, null, { force_dirty: forceDirty });
          return true;
        });
        if (committed) { pruned.push(g.ticket_id); flag.mutated = true; }
        else skipped.push({ id: g.ticket_id, reason: 'state_changed' });
      } else {
        restoreLock();
        skipped.push({ id: g.ticket_id, reason: rm.error ?? 'prune_failed' });
      }
    } catch { restoreLock(); skipped.push({ id: g.ticket_id, reason: 'gc_prune_error' }); }
  }
  return okRes({ dry_run: dryRun, confirmed, force_dirty: forceDirty, preview, pruned, healed, skipped });
}
