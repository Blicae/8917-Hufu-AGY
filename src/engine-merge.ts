import crypto from 'node:crypto';
import { defaultProbePid } from './adapter.ts';
import { redactInlineDiff, redactSecrets } from './env.ts';
import type { HufuStore } from './store.ts';
import { isSha40, type CardRecord, type AutopilotState, type DispatchRecord, type DispatchObservation, type GcRecord, type RunnerAdapter, type TicketRecord } from './types.ts';
import { normWtKey } from './workspace.ts';
import { BOOT_ID, type EngineGates } from './verify-gate.ts';
import { stopEscalationArbitration } from './runbook.ts';

/** 合入审批与终态收尾所需的引擎切面：只暴露这些职责真正用到的成员，`engine.ts` 以绑定闭包的方式提供。 */
export interface MergeHost {
  project: string; store: HufuStore; adapter: RunnerAdapter; gates: EngineGates; deadlineMs?: number;
  audit(ticketId: string, event: string, summary: string, dispatchId?: string | null, payload?: unknown): void;
  cancelDispatch(s: { dispatch_id: string; host: string; receipt_path: string }): Promise<boolean>;
  ingest(obs: DispatchObservation): Promise<void>;
  lockUncertainById(dispatchId: string, exitCode: number | null, errorCode?: string, obs?: DispatchObservation): void;
  maybeReady(id: string, head: string, rev: number, roundHandle: string): Promise<void>;
  noteLivenessUnknown(d: DispatchRecord, obs?: DispatchObservation): void;
  acquireStopIntent(id: string, owner: string): void;
  releaseStopIntent(id: string, owner: string): void;
}

const MERGE_LOCK_TTL_MS = 10 * 60_000;
function mergeLockLive(store: HufuStore, t: TicketRecord): boolean {
  const lock = store.getMetaJson<{ pid?: unknown; ticket_id?: unknown; ts?: unknown }>(`merge_lock:${t.target_branch}`);
  const pid = Number(lock?.pid), ts = Number(lock?.ts);
  return lock?.ticket_id === t.id && Number.isInteger(pid) && pid > 0 && Number.isFinite(ts) && Date.now() - ts < MERGE_LOCK_TTL_MS && defaultProbePid(pid) !== false;
}

/** 启动对账：释放陈旧 GC 锁、按分支合入锁回收 `merging` 票、逐条观测在飞派发，并补齐审查轮的配额冻结与过审推进。 */
export async function reconcileOnBoot(h: MergeHost, scope?: ReadonlySet<string>): Promise<void> {
  const { store, adapter, gates } = h;
  gates.releaseStaleGcLocks(scope);
  for (const g of store.listGc().filter((x) => (!scope || scope.has(x.ticket_id)) && (x.state === 'deferred' || x.state === 'ready'))) {
    const tk = store.getTicket(g.ticket_id);
    if (tk) gates.restoreGcDrop(tk);
  }
  for (const r of store.db.prepare(`SELECT id FROM tickets WHERE state='merging'`).all() as { id: string }[]) {
    if (scope && !scope.has(r.id)) continue;
    const t = store.getTicket(r.id); if (!t) continue;
    if (mergeLockLive(store, t)) continue;
    const observedLock = JSON.stringify(store.getMetaJson(`merge_lock:${t.target_branch}`));
    let isMerged = false;
    if (await gates.isLocalMode(t)) {
      isMerged = isSha40(t.reviewed_sha) && Boolean(adapter.isAncestor && await adapter.isAncestor(t.host, t.worktree, t.reviewed_sha, t.target_branch).catch(() => false));
    } else {
      const tr = t.mr_iid != null ? await adapter.probeTracker(h.project, t.mr_iid).catch(() => null) : null;
      isMerged = Boolean(tr?.state === 'merged' && tr.source_sha === t.reviewed_sha);
    }
    store.tx(() => {
      const cur = store.getTicket(r.id); if (!cur || cur.state !== 'merging') return;
      if (JSON.stringify(store.getMetaJson(`merge_lock:${cur.target_branch}`)) !== observedLock || mergeLockLive(store, cur)) return;
      cur.state = isMerged ? 'merged' : 'ready_to_merge'; store.saveTicket(cur); h.audit(r.id, 'reconcile_merge', cur.state);
      store.releaseBranchMerge(r.id, cur.target_branch);
      if (isMerged) store.putGc({ ticket_id: r.id, host: cur.host, worktree: cur.worktree, branch: cur.branch, state: 'ready', reason: null, attempts: 0, updated_at: store.now() });
    });
  }
  for (const d of store.inflight()) {
    if (scope && !scope.has(d.ticket_id)) continue;
    if (h.deadlineMs && Date.now() >= h.deadlineMs) return;
    const obs = await adapter.status(d.dispatch_id, d.host, d.receipt_path), before = store.inflight().length;
    if (obs.remote === 'alive') {
      store.tx(() => {
        const cur = store.dispatch(d.dispatch_id), t = cur ? store.getTicket(cur.ticket_id) : undefined;
        if (!cur || cur.finished_at || !t || t.state === 'stopped' || t.state === 'cancel_uncertain' || t.state === 'reviewing') return;
        if (t.state === 'launching') { t.state = 'running'; store.saveTicket(t); }
        h.audit(t.id, 'reconcile_alive', cur.dispatch_id, cur.dispatch_id);
      });
      if (store.inflight().length > before) throw new Error('reconcile alive must not add a dispatch');
      continue;
    }
    if (obs.remote === 'unknown') h.noteLivenessUnknown(d, obs);
    else await h.ingest(obs);
  }
  for (const t of store.listTickets().filter((x) => (!scope || scope.has(x.id)) && x.state === 'reviewing')) {
    const roundHandle = String(store.lastPayload(t.id, 'review_bound')?.round_handle ?? t.head_sha ?? '');
    const q = roundHandle ? store.db.prepare(`SELECT executor, retry_after_at FROM dispatches WHERE ticket_id=? AND revision=? AND role='review' AND remote_handle=? AND state='quota' ORDER BY rowid DESC LIMIT 1`).get(t.id, t.revision, roundHandle) as { executor: string; retry_after_at: string | null } | undefined : undefined;
    if (q) {
      for (const s of store.inflight().filter((d) => d.ticket_id === t.id && d.revision === t.revision && d.role === 'review' && (d.remote_handle ?? '') === roundHandle)) {
        await h.cancelDispatch(s);
      }
      store.tx(() => {
        const cur = store.getTicket(t.id);
        const curRh = cur ? String(store.lastPayload(cur.id, 'review_bound')?.round_handle ?? cur.head_sha ?? '') : '';
        const hasOpen = cur ? store.db.prepare(`SELECT 1 FROM dispatches WHERE ticket_id=? AND revision=? AND role='review' AND remote_handle=? AND finished_at IS NULL LIMIT 1`).get(cur.id, cur.revision, curRh) : true;
        if (cur && cur.state === 'reviewing' && cur.revision === t.revision && curRh === roundHandle && !hasOpen) {
          cur.state = 'queued'; store.saveTicket(cur);
          h.audit(cur.id, 'quota_freeze', q.executor, null, { executor: q.executor, ...(q.retry_after_at ? { until: q.retry_after_at } : {}), role: 'review', recovered: true });
        }
      });
      continue;
    }
    if (!isSha40(t.head_sha) || store.inflight().some((d) => d.ticket_id === t.id)) continue;
    await h.maybeReady(t.id, t.head_sha, t.revision, roundHandle);
  }
}

export async function approveMerge(h: MergeHost, id: string, exp?: { revision?: number; sha?: string }, guard?: () => boolean): Promise<{ ok: boolean; reason?: string }> {
  return h.gates.approveMerge(id, exp, guard);
}
export async function gcWorktree(h: MergeHost, id: string, exp?: { worktree?: string; healMissingOnly?: boolean }, guard?: () => boolean | string[]): Promise<GcRecord> {
  return h.gates.gcWorktree(id, exp, guard);
}

export function retryInPlace(h: MergeHost, id: string, note?: string): { ok: boolean; ticket?: TicketRecord; err?: string } {
  const { store } = h;
  return store.tx(() => {
    const cur = store.getTicket(id);
    if (!cur) return { ok: false, err: 'missing_ticket' };
    if (cur.state !== 'failed') return { ok: false, err: `ticket state is ${cur.state}, expected failed` };
    if (store.hasInflight(id)) return { ok: false, err: 'ticket has inflight dispatch' };
    if (store.isWorktreeProtected(cur.worktree, cur.host)) return { ok: false, err: 'worktree_busy' };
    const wtKey = normWtKey(cur.worktree);
    const conflict = store.listTickets().find((x) =>
      x.id !== id && x.host === cur.host &&
      x.state !== 'merged' && x.state !== 'stopped' && x.state !== 'failed' &&
      (normWtKey(x.worktree) === wtKey || (Boolean(cur.branch) && x.branch === cur.branch)),
    );
    if (conflict) return { ok: false, err: `worktree_branch_conflict: occupied by ${conflict.id}` };
    cur.start_fails = 0; cur.review_fails = 0; cur.hops = 0; cur.revision += 1; cur.state = 'queued';
    const trimmed = note?.trim() ?? '';
    if (trimmed) {
      let arr: string[] = [];
      try {
        const parsed = JSON.parse(cur.pending_input_json || '[]') as unknown;
        if (Array.isArray(parsed)) arr = parsed.filter((x): x is string => typeof x === 'string');
      } catch { arr = []; }
      arr.push(trimmed);
      cur.pending_input_json = JSON.stringify(arr);
    }
    store.saveTicket(cur);
    store.db.prepare(`UPDATE cards SET decision='retried', decided_at=? WHERE ticket_id=? AND decision IS NULL AND kind!='cancel_uncertain'`).run(store.now(), id);
    h.audit(id, 'retry_in_place', trimmed || 'manual_retry', null, { revision: cur.revision });
    return { ok: true, ticket: store.getTicket(id) ?? cur };
  });
}

export function appendInput(h: MergeHost, id: string, text: string): TicketRecord {
  const { store } = h;
  return store.tx(() => {
    const t = store.getTicket(id)!;
    if (t.state === 'merging' || t.state === 'merged' || t.state === 'cancel_uncertain') throw new Error(`cannot appendInput in state ${t.state}`);
    const hasOpen = store.db.prepare(`SELECT 1 FROM cards WHERE ticket_id=? AND decision IS NULL LIMIT 1`).get(id);
    if (hasOpen) throw new Error('cannot appendInput while open card pending; decide card first');
    const pending = JSON.parse(t.pending_input_json || '[]') as string[];
    const safeText = /^\s*review_fail:/i.test(text) ? `external:${text.trimStart()}` : text;
    pending.push(safeText); t.pending_input_json = JSON.stringify(pending); t.revision += 1;
    if (t.state === 'ready_to_merge' || t.state === 'reviewing' || t.state === 'waiting_human') { t.reviewed_sha = null; t.state = 'queued'; }
    store.saveTicket(t); h.audit(id, 'append', String(t.revision), null, { text: safeText });
    return t;
  });
}

async function cancelTicketInflightPass(h: MergeHost, id: string): Promise<boolean> {
  let uncertain = false;
  const seen = new Set<string>();
  for (let pass = 0; pass < 3; pass += 1) {
    const batch = h.store.inflight().filter((x) => x.ticket_id === id && !seen.has(x.dispatch_id));
    if (!batch.length) break;
    for (const d of batch) {
      seen.add(d.dispatch_id);
      if (!(await h.cancelDispatch(d))) uncertain = true;
    }
  }
  return uncertain;
}

/** 通用待裁决卡选 stop：落到 stopped，并清掉在飞标记。取消结果未知时保持 cancel_uncertain，不把票放回排队。 */
export async function answerCard(h: MergeHost, cardId: string, decision: string): Promise<{ ok: boolean; err?: string }> {
  const { store, gates } = h;
  const owner = `${process.pid}:${BOOT_ID}:${crypto.randomBytes(4).toString('hex')}`;
  const pre = store.tx(() => {
    const meta = store.db.prepare(`SELECT * FROM cards WHERE id=?`).get(cardId) as CardRecord | undefined;
    if (!meta || meta.decision) return { err: 'card already decided, missing, or stale revision' } as const;
    const t0 = store.getTicket(meta.ticket_id);
    if (!t0 || t0.revision !== meta.expected_revision) return { err: 'card already decided, missing, or stale revision' } as const;
    const isRevCap = /^card:.+:review_cap:\d+$/.test(cardId);
    const generic = meta.kind === 'ask' || meta.kind === 'error' || meta.kind === 'gc_blocked';
    const stop = decision === 'stop' || decision === '停止';
    if (!stop || !generic || isRevCap) return { err: 'unsupported_decision' } as const;
    if (t0.state === 'merged' || t0.state === 'merging') return { err: `cannot stop in state ${t0.state}` } as const;
    if (t0.state === 'cancel_uncertain') return { err: 'ticket locked in cancel_uncertain; decide cancel_uncertain card first' } as const;
    h.acquireStopIntent(t0.id, owner);
    return { meta } as const;
  });
  if ('err' in pre) return { ok: false, err: pre.err };
  const { meta } = pre;
  try {
    const uncertain = await cancelTicketInflightPass(h, meta.ticket_id);
    const ok = store.decideCard(cardId, decision, () => {
      const t = store.getTicket(meta.ticket_id);
      if (!t || t.revision !== meta.expected_revision || t.state === 'merged' || t.state === 'merging') return false;
      stopEscalationArbitration(store, t.id, 'card stopped');
      const rows = store.db.prepare(`SELECT dispatch_id FROM dispatches WHERE ticket_id=? AND finished_at IS NULL`).all(t.id) as Array<{ dispatch_id: string }>;
      for (const row of rows) store.finishDispatch(row.dispatch_id, 'cancelled', 'stopped', 0, null);
      if (uncertain || t.state === 'cancel_uncertain') return;
      if (gates.verifyLockActive(t.id)) {
        gates.lockVerifyCancelUncertain(t);
        return;
      }
      t.state = 'stopped';
      store.saveTicket(t);
      store.db.prepare(`UPDATE cards SET decision='cancelled', decided_at=? WHERE ticket_id=? AND decision IS NULL AND id!=? AND kind!='cancel_uncertain'`).run(store.now(), t.id, cardId);
      h.audit(t.id, 'stop', 'card_stop', null, { card_id: cardId });
    });
    return ok ? { ok: true } : { ok: false, err: 'card already decided, missing, or stale revision' };
  } finally {
    h.releaseStopIntent(meta.ticket_id, owner);
  }
}

export async function stopTicket(h: MergeHost, id: string): Promise<TicketRecord> {
  const { store, gates } = h;
  const owner = `${process.pid}:${BOOT_ID}:${crypto.randomBytes(4).toString('hex')}`;
  const early = store.tx(() => {
    const t0 = store.getTicket(id)!;
    if (t0.state === 'cancel_uncertain' || t0.state === 'merging' || t0.state === 'merged') { stopEscalationArbitration(store, id, 'ticket stopped'); return t0; }
    h.acquireStopIntent(id, owner);
    return null;
  });
  if (early) return early;
  try {
    const uncertain = await cancelTicketInflightPass(h, id);
    return store.tx(() => {
      const cur = store.getTicket(id)!;
      stopEscalationArbitration(store, id, 'ticket stopped');
      if (!uncertain && cur.state !== 'cancel_uncertain' && cur.state !== 'merging' && cur.state !== 'merged') {
        if (gates.verifyLockActive(id)) {
          gates.lockVerifyCancelUncertain(cur);
          return cur;
        }
        const left = store.inflight().filter((x) => x.ticket_id === id);
        if (left.length) {
          h.lockUncertainById(left[0]!.dispatch_id, null, 'CANCEL_UNKNOWN');
          return store.getTicket(id)!;
        }
        cur.state = 'stopped'; store.saveTicket(cur);
        store.db.prepare(`UPDATE cards SET decision='cancelled', decided_at=? WHERE ticket_id=? AND decision IS NULL AND kind!='cancel_uncertain'`).run(store.now(), id);
        h.audit(id, 'stop', 'no_more_dispatch');
      }
      return cur;
    });
  } finally {
    h.releaseStopIntent(id, owner);
  }
}

/** 仓级派发冻结标记（`meta['repo_dispatch_frozen']`）：存在即拒绝一切新派发，直到新提交或手动恢复解冻。 */
export const REPO_FREEZE_KEY = 'repo_dispatch_frozen';
export function isDispatchFrozen(store: HufuStore): boolean { return store.getMetaJson(REPO_FREEZE_KEY) !== null; }

/** 解除仓级冻结；幂等，返回本次是否真的解了冻。 */
export function liftRepoDispatch(store: HufuStore): boolean {
  return store.tx(() => {
    if (!isDispatchFrozen(store)) return false;
    store.db.prepare('DELETE FROM meta WHERE key=?').run(REPO_FREEZE_KEY);
    return true;
  });
}

/**
 * 仓库级全量停止，严格两步：① 短事务内落冻结标记并废止 autopilot 租约（改写 owner 使其下次续租即失败、自行退出，
 * 不碰进程）；② 事务外逐票走 `stopTicket` → `adapter.cancel()` 安全取消。取消结果未知的票如实进 `uncertain_ids`。
 */
export async function stopAllTickets(h: MergeHost, reason?: string): Promise<{ frozen: boolean; lease_revoked: boolean; stopped_ids: string[]; uncertain_ids: string[]; skipped: Record<string, string> }> {
  const frozenNote = redactSecrets(redactInlineDiff(String(reason ?? ''))).text.replace(/\s+/g, ' ').trim().slice(0, 200);
  const plan = h.store.tx(() => {
    h.store.setMetaJson(REPO_FREEZE_KEY, { reason: frozenNote, frozen_at: h.store.now(), pid: process.pid });
    const cur = h.store.getMetaJson<AutopilotState>('autopilot_state');
    const lease_revoked = Boolean(cur && (cur.status === 'running' || cur.status === 'verifying'));
    if (cur && lease_revoked) h.store.setMetaJson('autopilot_state', { ...cur, owner: `revoked:${cur.owner}`, pid: 0, expires_at: 0, status: 'stale' });
    const skipped: Record<string, string> = {};
    const targets: string[] = [];
    for (const t of h.store.listTickets()) {
      if (t.state === 'stopped' || t.state === 'cancel_uncertain' || t.state === 'merging') skipped[t.id] = t.state;
      else if (t.state !== 'merged' && t.state !== 'failed') targets.push(t.id);
    }
    return { lease_revoked, skipped, targets };
  });
  const stopped_ids: string[] = [], uncertain_ids: string[] = [];
  for (const id of plan.targets) {
    const t = await stopTicket(h, id).catch(() => null);
    if (!t || t.state === 'cancel_uncertain') uncertain_ids.push(id);
    else if (t.state === 'stopped') stopped_ids.push(id);
    else plan.skipped[id] = t.state;
  }
  return { frozen: true, lease_revoked: plan.lease_revoked, stopped_ids, uncertain_ids, skipped: plan.skipped };
}
