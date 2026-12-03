import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { commandMarksFor, defaultProbePid, judgeMarkedLiveness, toObs, type PidMarkProbe } from './adapter.ts';
import { closeGcBlocked, isDecommissionedHost, trackerMergedTicket } from './adapter-tracker.ts';
import { readProcessCommand } from './runner-shared.ts';
import { redactSecrets } from './hooks.ts';
import type { HufuStore } from './store.ts';
import { buildTicketSummaryLedger, classifyFailureKind, parseGitShortstat, type LedgerEntry } from './token-ledger.ts';
import { appendLedgerOnce, dispatchLedgerEntry, ledgerMetaKey, readBackedLedgerMarkers } from './ledger-tiering.ts';
import { pruneTerminalRuns } from './runs-gc.ts';
import { autoMergeReadyTickets, bindMr, markClosed, markMerged, reconcileReadyTicketMrs } from './mr-autopublish.ts';
import { scopedTickets, syncBoundTrackerIssuesBestEffort } from './tracker-sync.ts';
import { isSha40, type AutopilotState, type DispatchObservation, type DispatchRecord, type SessionPolicy, type TicketRecord, type TrackerSnapshot } from './types.ts';
import { sameWorktree } from './mcp-submit.ts';
import { decideCardAction } from './mcp-cards.ts';
import { syncEscalationArbitrations } from './runbook.ts';
import { BOOT_ID } from './verify-gate.ts';
import { type Ctx, DONE, clearKickPending, enter, errRes, isExternalAutopilotLive, leave, liveAuthorizedConfig, maybeReloadConfig, okRes, oneLine, presentTicket, probeCached, probeIdentityOf, refreshHostHealth, repoOriginHost, sameTarget, strArr, writeStateMd } from './mcp-snapshot.ts';

import { dispatchReadyTickets, reviewGroupInflight } from './sync-dispatch.ts';

export { implDispatchArmed, quotaFreezeActive, quotaFreezeUntilMs, reviewTriggerReady } from './sync-dispatch.ts';
export { isExternalAutopilotLive };
export { bindMr } from './mr-autopublish.ts';
export { runSubmitTicket, runSubmitWave } from './mcp-submit.ts';

function skipAuditDedup(c: Ctx, ticketId: string, revision: number, event: string, reason: string, payload?: Record<string, unknown>): boolean {
  const rows = c.store.db.prepare(`SELECT payload_json FROM audit_log WHERE ticket_id=? AND event_type=? AND summary=?`).all(ticketId, event, reason) as Array<{ payload_json: string }>;
  const hit = rows.some((r) => {
    try { return (JSON.parse(r.payload_json) as { rev?: number }).rev === revision; } catch { return false; }
  });
  if (hit) return false;
  c.store.audit(ticketId, event, reason, null, { rev: revision, ...payload });
  return true;
}

const RECONCILE_FLYING = new Set(['launching', 'running', 'reviewing', 'merging', 'cancel_uncertain']);
async function reconcileTicketMerge(c: Ctx, row: TicketRecord, opts: { mode: 'sync_tracker' | 'sync_branch' | 'manual'; allowTerminal?: boolean; tracker?: TrackerSnapshot | null; detail?: string }): Promise<'merged' | 'state_changed' | 'no'> {
  const ident = probeIdentityOf(c);
  const sha0 = row.reviewed_sha || row.head_sha;
  if (!isSha40(sha0) || sha0 === row.base_sha) return 'no';
  if (opts.mode !== 'manual' && (c.stale || DONE.has(row.state) || RECONCILE_FLYING.has(row.state))) return 'no';
  const tr = row.mr_iid == null ? null : opts.mode === 'sync_tracker' ? opts.tracker ?? null
    : opts.mode === 'manual' && c.project && c.cfg.tracker.kind !== 'local' ? await c.adapter.probeTracker(c.project, row.mr_iid).catch(() => null) : null;
  const viaTracker = trackerMergedTicket(tr, row), viaDirect = viaTracker && tr?.source_sha === sha0;
  const needsReview = opts.mode === 'sync_tracker' && !viaDirect;
  if (needsReview && (row.state !== 'ready_to_merge' || !isSha40(row.reviewed_sha))) return 'no';
  if (!viaTracker && (opts.mode === 'sync_tracker' || !row.worktree || !await c.adapter.isAncestor?.(row.host, row.worktree, sha0, row.target_branch).catch(() => false))) return 'no';
  if (probeIdentityOf(c) !== ident) return 'state_changed';
  const applied = c.store.tx(() => {
    const cur = c.store.getTicket(row.id);
    const curSha = cur ? (cur.reviewed_sha || cur.head_sha) : null;
    if (!cur || !isSha40(curSha) || cur.branch !== row.branch || c.store.hasInflight(cur.id)) return false;
    if (opts.mode === 'manual') {
      if (cur.state === 'merged' || (!opts.allowTerminal && DONE.has(cur.state)) || RECONCILE_FLYING.has(cur.state)) return false;
      if (cur.revision !== row.revision || cur.mr_iid !== row.mr_iid || cur.target_branch !== row.target_branch || curSha !== sha0) return false;
    } else {
      if (DONE.has(cur.state) || RECONCILE_FLYING.has(cur.state)) return false;
      if (needsReview && (cur.state !== 'ready_to_merge' || cur.reviewed_sha !== row.reviewed_sha)) return false;
      if (cur.revision !== row.revision || cur.target_branch !== row.target_branch || curSha !== sha0) return false;
      if (opts.mode === 'sync_tracker' && cur.mr_iid !== row.mr_iid) return false;
    }
    if (curSha === cur.base_sha) return false;
    const event = opts.mode === 'sync_tracker' && viaDirect ? 'reconcile_merge' : 'reconcile_indirect_merge';
    const detail = viaTracker && !viaDirect ? `MR !${row.mr_iid} 已在远端合入（rebase/squash）` : opts.detail?.trim() || (event === 'reconcile_merge' ? 'merged' : `已间接合入 ${cur.target_branch}`);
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
/** 回执目录里没有仍存活的 worker.pid / child.pid 才算 worker 已结束；存活 PID 还需命令行标记核对。 */
export function workerConfirmedGone(receiptPath: string | null | undefined, dispatchId: string, probePid: (pid: number) => boolean | 'unknown' = defaultProbePid, readCommand: (pid: number) => string | null = readProcessCommand): boolean {
  if (!receiptPath) return false;
  const dir = path.dirname(receiptPath), probes: PidMarkProbe[] = [];
  for (const [role, file] of [['worker', 'worker.pid'], ['child', 'child.pid']] as const) {
    const pid = readPidFile(path.join(dir, file));
    if (pid == null) continue;
    const alive = probePid(pid);
    probes.push({ role, alive, command: alive === true ? readCommand(pid) : null });
  }
  return probes.every((p) => p.alive === false) || judgeMarkedLiveness(commandMarksFor(dispatchId, receiptPath), probes) === 'dead';
}
function consumableTerminal(obs: { remote?: string; kind?: string; review?: { head_sha?: string } } | undefined): boolean {
  if (!obs || obs.remote !== 'dead') return false;
  if (obs.kind === 'done' || obs.kind === 'error' || obs.kind === 'ask') return true;
  return obs.kind === 'started' && isSha40(obs.review?.head_sha);
}
function receiptExtras(row: DispatchRecord, obs?: DispatchObservation): { reasoning_tokens: number | null; post_commit_linger_ms: number | null } {
  let raw: Record<string, unknown> = {};
  try { raw = JSON.parse(fs.readFileSync(row.receipt_path, 'utf8')) as Record<string, unknown>; } catch {}
  const usage = raw.usage && typeof raw.usage === 'object' ? raw.usage as Record<string, unknown> : {};
  const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
  return {
    reasoning_tokens: num(obs?.usage?.reasoning_tokens) ?? num(usage.reasoning_tokens),
    post_commit_linger_ms: num(obs?.post_commit_linger_ms) ?? num(raw.post_commit_linger_ms),
  };
}

/** 以实际账本行为准补写旧版空标记；先落文件再提交标记。 */
function ledgerOnce(c: Ctx, key: string, build: () => LedgerEntry): void {
  const entry = build();
  appendLedgerOnce(c.store.dbDir, entry, () => { c.store.db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)').run(key, JSON.stringify(entry.ts)); });
}
function recordDispatchLedger(c: Ctx, row: DispatchRecord, obs?: DispatchObservation): void {
  ledgerOnce(c, ledgerMetaKey.dispatch(row.dispatch_id), () => dispatchLedgerEntry(
    row, c.store.getTicket(row.ticket_id), receiptExtras(row, obs),
    classifyFailureKind(c.store.why(row.ticket_id), row.state, row.error_code), c.project || path.basename(c.cwd),
  ));
}
/** 补写扫描：以分片实行为准修复终态入库前后的账本中断，包括旧版只有标记的空账。 */
function appendMergedTicketSummaries(c: Ctx): void {
  let settled: Set<string>;
  try {
    settled = readBackedLedgerMarkers(c.store);
    const rows = c.store.db.prepare('SELECT dispatch_id FROM dispatches WHERE finished_at IS NOT NULL ORDER BY rowid').all() as Array<{ dispatch_id: string }>;
    for (const { dispatch_id } of rows) {
      if (settled.has(ledgerMetaKey.dispatch(dispatch_id))) continue;
      const row = c.store.dispatch(dispatch_id);
      if (row?.finished_at) recordDispatchLedger(c, row);
    }
  } catch { return; } // 账本补写失败不阻塞对账，下一轮重试。
  for (const ticket of scopedTickets(c)) {
    if (ticket.state !== 'merged' || settled.has(ledgerMetaKey.ticket(ticket.id))) continue;
    try {
      ledgerOnce(c, ledgerMetaKey.ticket(ticket.id), () => {
        const dispatches = c.store.db.prepare('SELECT * FROM dispatches WHERE ticket_id=? ORDER BY rowid').all(ticket.id) as unknown as DispatchRecord[];
        const head = ticket.reviewed_sha || ticket.head_sha;
        let diffStat: ReturnType<typeof parseGitShortstat> = null;
        if (ticket.worktree && isSha40(ticket.base_sha) && isSha40(head)) {
          try {
            const text = execFileSync('git', ['-C', ticket.worktree, 'diff', '--shortstat', `${ticket.base_sha}..${head}`], {
              encoding: 'utf8', shell: false, windowsHide: true, maxBuffer: 1024 * 1024,
              env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'ignore'],
            });
            diffStat = parseGitShortstat(text);
          } catch { /* 工作树已清理或对象不可读时保留 null。 */ }
        }
        return buildTicketSummaryLedger(ticket, dispatches.map((d) => ({ ...d, ...receiptExtras(d) })), c.store.why(ticket.id), diffStat, c.project || path.basename(c.cwd));
      });
    } catch { /* 账本失败不阻塞合入或后续对账。 */ }
  }
}

async function ingestTerminal(c: Ctx, obs: DispatchObservation): Promise<void> {
  try { await c.engine.ingest(obs); }
  finally {
    // SQLite 已完成终态；账本写入以幂等键串行去重，失败由下一轮补写扫描接管。
    try {
      const row = c.store.dispatch(obs.dispatch_id);
      if (row?.finished_at) recordDispatchLedger(c, row, obs);
    } catch { /* 账本失败不阻塞对账。 */ }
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
    const expired = () => c.stale || Boolean(c.autopilotDeadlineMs && Date.now() >= c.autopilotDeadlineMs) || (driver === 'mcp' && isExternalAutopilotLive(c.store));
    let changed = maybeReloadConfig(c);
    c.engine.settleGuardrailOutcomes(scopedTickets(c).map((t) => t.id));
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
            if (workerConfirmedGone(d.receipt_path, d.dispatch_id)) {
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
          } else if (consumableTerminal(obs) && (workerConfirmedGone(d.receipt_path, d.dispatch_id) || obs.summary?.startsWith('pid reused:'))) {
            await ingestTerminal(c, obs); changed = true;
          }
        }
      }
    }
    if (!expired() && await syncEscalationArbitrations(c.store, c.adapter, scopedTickets(c).map((t) => t.id))) changed = true;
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
    if (await dispatchReadyTickets(c, expired, skipAuditDedup)) changed = true;
    if (await reconcileReadyTicketMrs(c, { bindMr, skipAuditDedup, expired })) changed = true;
    if (c.project && c.cfg.tracker.kind !== 'local') {
      for (const row of scopedTickets(c)) {
        if (expired() || DONE.has(row.state) || RECONCILE_FLYING.has(row.state) || row.mr_iid == null) continue;
        const tr = probeCached(c, row.mr_iid);
        if ((await reconcileTicketMerge(c, row, { mode: 'sync_tracker', tracker: tr })) === 'merged') changed = true;
      }
    }
    if (await autoMergeReadyTickets(c, { skipAuditDedup, expired, groupInflight: (t, blocked) => reviewGroupInflight(c, t, blocked) })) changed = true;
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
    if (!expired()) appendMergedTicketSummaries(c);
    for (const g of c.store.listGc()) {
      if (expired()) break;
      if (!inScope(g.ticket_id)) continue;
      const healAt = c.gcHealAt ?? (c.gcHealAt = new Map());
      const retired = isDecommissionedHost(g.host, c.cfg.runner.ssh_hosts, c.cfg.runner);
      if ((g.state === 'blocked' || g.state === 'deferred' && retired) && Date.now() - (healAt.get(g.ticket_id) ?? 0) >= 60000) {
        healAt.set(g.ticket_id, Date.now());
        try {
          if (retired || (await c.adapter.inspectWorktree(g.host, g.worktree)).missing === true) {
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
      if (!expired()) {
        appendMergedTicketSummaries(c);
        syncBoundTrackerIssuesBestEffort(c.store, c.cwd, c.cfg, 'close_merged', scopedTickets(c));
      }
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
  if (txRes.ticket) {
    appendMergedTicketSummaries(c);
    syncBoundTrackerIssuesBestEffort(c.store, c.cwd, c.cfg, 'close_merged', [txRes.ticket]);
  }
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
      if (isDecommissionedHost(g.host, c.cfg.runner.ssh_hosts, c.cfg.runner) || (await c.adapter.inspectWorktree(g.host, g.worktree)).missing === true) {
        const res = await c.engine.gcWorktree(g.ticket_id, { worktree: g.worktree, healMissingOnly: true });
        if (res.state === 'done') { gc_healed.push(g.ticket_id); flag.mutated = true; }
        else skipped.push({ id: g.ticket_id, reason: res.reason ?? 'gc_heal_skipped' });
      }
    } catch { skipped.push({ id: g.ticket_id, reason: 'gc_heal_error' }); }
  }
  appendMergedTicketSummaries(c);
  syncBoundTrackerIssuesBestEffort(c.store, c.cwd, c.cfg, 'close_merged', wantIds ? c.store.listTickets().filter((t) => wantIds.includes(t.id)) : undefined);
  return okRes({ reconciled_merged, reconciled_closed, gc_healed, skipped });
}

export async function runGcPrune(c: Ctx, args: Record<string, any>, flag: { mutated: boolean }) {
  const wantIds = args.ticket_ids !== undefined ? strArr(args.ticket_ids) : null;
  if (args.ticket_ids !== undefined && !wantIds) return errRes('invalid_ticket_ids');
  const dryRun = args.dry_run !== false;
  const confirmed = args.confirm === true;
  const forceDirty = args.force_dirty === true;
  const pruneMissing = args.prune_missing === true;
  const preview: Array<Record<string, unknown>> = [], pruned: string[] = [], healed: string[] = [], skipped: Array<{ id: string; reason: string }> = [];
  for (const g of c.store.listGc()) {
    if (wantIds && !wantIds.includes(g.ticket_id)) continue;
    const preT = c.store.getTicket(g.ticket_id);
    if (!preT || preT.state !== 'merged') { skipped.push({ id: g.ticket_id, reason: 'ticket_not_merged' }); continue; }
    if (!sameWorktree(preT.host, preT.worktree, g.worktree) || preT.branch !== g.branch || preT.host !== g.host) { skipped.push({ id: g.ticket_id, reason: 'stale_gc_identity' }); continue; }
    if (c.store.hasInflight(g.ticket_id) || c.store.worktreeBusy(preT.worktree, preT.host)) { skipped.push({ id: g.ticket_id, reason: 'in_flight' }); continue; }
    if (dryRun || !confirmed) {
      try {
        const retired = isDecommissionedHost(preT.host, c.cfg.runner.ssh_hosts, c.cfg.runner);
        const insp = retired ? null : await c.adapter.inspectWorktree(preT.host, preT.worktree, c.cfg.gc.allowed_ignored_dirs);
        preview.push({
          ticket_id: g.ticket_id, host: preT.host, worktree: preT.worktree, branch: preT.branch,
          gc_state: g.state, reason: g.reason, missing: Boolean(insp?.missing), decommissioned_host: retired,
          clean: insp?.clean, stash_count: insp?.stash_count, extra_ignored: insp?.extra_ignored,
        });
      } catch { skipped.push({ id: g.ticket_id, reason: 'gc_prune_error' }); }
      continue;
    }
    const lockKey = `gc_lock:${g.ticket_id}`, owner = `${process.pid}:${BOOT_ID}:${c.store.now()}`;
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
      c.store.setMetaJson(lockKey, owner);
      return { cur, prevState, prevReason } as const;
    });
    if ('skip' in claim && claim.skip) { skipped.push({ id: g.ticket_id, reason: claim.skip }); continue; }
    const { cur, prevState, prevReason } = claim;
    const current = () => {
      const live = c.store.getTicket(g.ticket_id);
      return c.store.getMetaJson(lockKey) === owner && live?.state === 'merged' && live.revision === cur.revision &&
        live.host === cur.host && live.worktree === cur.worktree && live.branch === cur.branch &&
        live.head_sha === cur.head_sha && live.reviewed_sha === cur.reviewed_sha;
    };
    const restoreLock = () => {
      c.store.tx(() => {
        if (c.store.getMetaJson(lockKey) !== owner) return;
        if (c.store.getTicket(g.ticket_id)) c.store.patchGc(g.ticket_id, prevState, prevReason);
        else c.store.db.prepare('DELETE FROM meta WHERE key=?').run(lockKey);
      });
    };
    try {
      const retired = isDecommissionedHost(cur.host, c.cfg.runner.ssh_hosts, c.cfg.runner);
      const insp = retired ? null : await c.adapter.inspectWorktree(cur.host, cur.worktree, c.cfg.gc.allowed_ignored_dirs);
      const missing = retired || insp?.missing === true;
      if (!current()) { restoreLock(); skipped.push({ id: g.ticket_id, reason: 'state_changed' }); continue; }
      if (missing && !pruneMissing) {
        restoreLock();
        const res = await c.engine.gcWorktree(g.ticket_id, { worktree: cur.worktree, healMissingOnly: true });
        if (res.state === 'done') { healed.push(g.ticket_id); flag.mutated = true; }
        else skipped.push({ id: g.ticket_id, reason: res.reason ?? 'gc_heal_skipped' });
        continue;
      }
      const expSha = cur.reviewed_sha ?? cur.head_sha ?? undefined;
      if (!missing && !forceDirty && !isSha40(expSha)) { restoreLock(); skipped.push({ id: g.ticket_id, reason: 'missing_sha' }); continue; }
      if (missing && insp?.link_shell?.length && await c.adapter.clearLinkShell?.(cur.host, cur.worktree, insp.link_shell) !== 'cleared') {
        restoreLock();
        skipped.push({ id: g.ticket_id, reason: 'link_shell' });
        continue;
      }
      const rm = missing ? { removed: true, error: undefined } : await c.adapter.removeWorktreeSafe(cur.host, cur.worktree, cur.branch, expSha, c.cfg.gc.allowed_ignored_dirs, current, (pd) => {
        c.store.tx(() => { if (current()) c.store.setMetaJson(`gc_drop:${g.ticket_id}`, pd); });
      }, forceDirty);
      if (rm.removed) {
        const committed = c.store.tx(() => {
          if (!current()) return false;
          closeGcBlocked(c.store, g.ticket_id, 'pruned');
          const reason = missing ? 'pruned_missing' : forceDirty ? 'pruned_force_dirty' : 'pruned';
          c.store.patchGc(g.ticket_id, 'done', reason);
          c.store.audit(g.ticket_id, 'gc_pruned', cur.worktree, null, { force_dirty: !missing && forceDirty, reason });
          return true;
        });
        if (committed) { pruned.push(g.ticket_id); flag.mutated = true; }
        else { restoreLock(); skipped.push({ id: g.ticket_id, reason: 'state_changed' }); }
      } else {
        restoreLock();
        skipped.push({ id: g.ticket_id, reason: rm.error ?? 'prune_failed' });
      }
    } catch { restoreLock(); skipped.push({ id: g.ticket_id, reason: 'gc_prune_error' }); }
  }
  // 终态 runs 日志收缩与 TTL 清理：干跑只统计可回收字节，确认实跑时安全执行。
  const runsGc = pruneTerminalRuns(c.store, { dryRun: dryRun || !confirmed, ticketIds: wantIds ?? undefined, ticketDirOf: (id) => path.dirname(c.engine.ticketPromptPath(id)) });
  if (!runsGc.dry_run && (runsGc.shrunk.length || runsGc.deleted.length)) flag.mutated = true;
  return okRes({ dry_run: dryRun, confirmed, force_dirty: forceDirty, prune_missing: pruneMissing, preview, pruned, healed, skipped, runs_gc: runsGc });
}
