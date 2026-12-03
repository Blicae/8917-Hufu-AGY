import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { oneLine, redactViewText } from './mcp-bulletin.ts';
import { autoMergeEvidenceOk, liveAuthorizedConfig, probeIdentityOf, repoOriginHost, sameTarget, type Ctx } from './mcp-snapshot.ts';
import type { HufuStore } from './store.ts';
import { catchUpTargetError, readOrigin, scopedTickets, ticketText, trackerProjectForAdapter } from './tracker-sync.ts';
import { redactPublishDiagnostic, TrackerOps, type PushBranchResult } from './adapter-tracker.ts';
import { isSha40, type AuditRecord, type HufuConfig, type PublishMrResult, type TicketRecord } from './types.ts';

/** MR 协作段单一出处：绑定、缺 MR 自动发布、落后 MR 补推、就绪票自动合入。推送权只认 `workflow.auto_publish_mr`，`auto_merge` 单开不授予。 */
export type MrHooks = {
  bindMr: typeof bindMr;
  skipAuditDedup: (c: Ctx, id: string, revision: number, event: string, reason: string, payload?: Record<string, unknown>) => boolean;
  expired: () => boolean;
};

export function markMerged(store: HufuStore, cur: TicketRecord, auditEvent = 'reconcile_merge', detail = 'merged'): TicketRecord {
  cur.state = 'merged';
  store.saveTicket(cur);
  store.db.prepare(`UPDATE cards SET decision='cancelled', decided_at=? WHERE ticket_id=? AND decision IS NULL AND kind!='cancel_uncertain'`).run(store.now(), cur.id);
  store.putGc({ ticket_id: cur.id, host: cur.host, worktree: cur.worktree, branch: cur.branch, state: cur.worktree ? 'ready' : 'done', reason: cur.worktree ? null : 'no_worktree', attempts: 0, updated_at: store.now() });
  store.audit(cur.id, auditEvent, detail, null, { revision: cur.revision, sha: cur.reviewed_sha || cur.head_sha, merged: true });
  return cur;
}
export function markClosed(store: HufuStore, cur: TicketRecord, resolution: 'indirect_merged' | 'stopped', reason: string, auditEvent: string): TicketRecord {
  if (resolution === 'indirect_merged') return markMerged(store, cur, auditEvent, reason || `已间接合入 ${cur.target_branch}`);
  cur.state = 'stopped';
  store.saveTicket(cur);
  store.db.prepare(`UPDATE cards SET decision='stopped', decided_at=? WHERE ticket_id=? AND decision IS NULL AND kind!='cancel_uncertain'`).run(store.now(), cur.id);
  store.audit(cur.id, auditEvent, reason || 'manual_close', null, { summary: reason || '已手动收口停止' });
  return cur;
}
const MR_FROZEN = new Set(['merging', 'merged', 'stopped', 'cancel_uncertain']);
export async function bindMr(c: Ctx, ticketId: string, mrIid: number, mrUrl?: string, current?: () => boolean): Promise<{ ok: true; ticket: TicketRecord } | { ok: false; err: string }> {
  const t = c.store.getTicket(ticketId);
  if (!t) return { ok: false, err: 'missing_ticket' };
  if (MR_FROZEN.has(t.state)) return { ok: false, err: `cannot bind mr in state ${t.state}` };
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
    if (current && !current()) return null;
    const cur = c.store.getTicket(ticketId);
    if (!cur || MR_FROZEN.has(cur.state)) return null;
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

/** 推送权复核：只读实时配置的 `auto_publish_mr`，且目标未漂移、票据仍停在调用方看到的版本。 */
function pushAuthorized(c: Ctx, cfg: HufuConfig, current: () => unknown): () => boolean {
  return () => {
    const live = liveAuthorizedConfig(c, 'auto_publish_mr');
    return Boolean(live && sameTarget(cfg, live) && current() === true);
  };
}

const PERM_PUBLISH_SKIPS = new Set(['auth_revoked', 'dirty', 'head_mismatch', 'tracker_auth', 'unsupported', 'push_auth', 'hook_failed']);
const MAX_PUBLISH_ATTEMPTS = 3;
const publishClaimKey = (t: TicketRecord) => `auto_publish_mr_attempt:${JSON.stringify([t.id, t.revision, t.reviewed_sha])}`;

export function latestPublishSkip(audit: AuditRecord[], revision: number, lastBindSeq = audit.findLast((e) => e.event_type === 'bind_mr')?.seq ?? 0) {
  for (let i = audit.length - 1; i >= 0; i--) {
    const event = audit[i]!;
    if (event.seq <= lastBindSeq || event.event_type !== 'auto_publish_skip') continue;
    try {
      const p = JSON.parse(event.payload_json) as { rev?: unknown; revision?: unknown; code?: string; parked?: boolean };
      if ((typeof p.rev === 'number' || typeof p.revision === 'number') && p.rev !== revision && p.revision !== revision) continue;
      return { event, parked: PERM_PUBLISH_SKIPS.has(p.code ?? '') ? true : p.parked };
    } catch { return { event, parked: undefined }; }
  }
}

/** 缺 MR 自动发布 + 落后 MR 补推。同一 reviewed SHA 共享认领，重试也在事务外。 */
export async function reconcileReadyTicketMrs(c: Ctx, { bindMr, skipAuditDedup, expired }: MrHooks): Promise<boolean> {
  const adapter = c.adapter, cfg = c.cfg, project = trackerProjectForAdapter(cfg, c.detectedTracker);
  if (!project || cfg.tracker.kind === 'local' || !adapter.findMrByBranch) return false;
  const identity = probeIdentityOf(c), lookup = c.mrLookupAt ?? (c.mrLookupAt = new Map());
  let changed = false;
  for (const row of scopedTickets(c)) {
    if (expired() || probeIdentityOf(c) !== identity) break;
    const sha = row.reviewed_sha;
    if (row.mr_iid != null) { await catchUpBehindMr(c, { skipAuditDedup, expired }, row, identity, project) && (changed = true); continue; }
    if (row.state !== 'ready_to_merge' && row.state !== 'queued') { lookup.delete(row.id); continue; }
    const mark = JSON.stringify([row.state, row.revision, sha]);
    const last = lookup.get(row.id);
    if (last?.mark === mark && c.autopilotParked?.has(row.id)) continue;
    const coolingDown = last?.mark === mark && Date.now() - last.at < 30_000;
    const skip = row.state === 'ready_to_merge' ? latestPublishSkip(c.store.why(row.id), row.revision) : undefined;
    if (coolingDown && skip?.parked !== false) continue;
    const matchesRow = () => {
      const t = c.store.getTicket(row.id);
      return !!t && t.mr_iid == null && t.state === row.state && t.revision === row.revision && t.reviewed_sha === sha &&
        t.host === row.host && t.worktree === row.worktree && t.branch === row.branch && t.target_branch === row.target_branch;
    };
    const current = () => !expired() && c.adapter === adapter && c.originUrlMemo !== undefined && probeIdentityOf(c) === identity && !c.store.isStopIntentLive(row.id) && matchesRow();
    if (!current()) continue;
    const hit = await adapter.findMrByBranch(project, row.branch, row.target_branch).catch(() => null);
    if (!current()) continue;
    if (hit?.iid && (hit.state !== 'merged' || hit.source_sha === (sha ?? row.head_sha))) {
      if ((await bindMr(c, row.id, hit.iid, hit.url, current)).ok) changed = true;
      continue;
    }
    if (coolingDown) continue;
    if (row.state !== 'ready_to_merge' || skip?.parked === true || !isSha40(sha) || !adapter.publishMr) {
      lookup.set(row.id, { mark, at: Date.now() });
      continue;
    }
    const guard = pushAuthorized(c, cfg, current);
    const key = publishClaimKey(row);
    if (isClaimed(c.store, key) || !guard()) continue;
    // MCP 与 autopilot 共享库。TTL 认领在事务内，推送在事务外；瞬时失败释放后允许恢复重试。
    const release = claimAttempt(c.store, key, current);
    if (!release) continue;
    lookup.set(row.id, { mark, at: Date.now() });
    const { title, body } = ticketText(row);
    let res: PublishMrResult = { ok: false, code: 'auth_revoked' };
    let attempts = 0;
    while (attempts < MAX_PUBLISH_ATTEMPTS && guard()) {
      attempts++;
      try { res = await adapter.publishMr(row.host, row.worktree, project, row.branch, row.target_branch, sha, title, body, guard); }
      catch (e) { res = { ok: false, code: 'failed', error: e instanceof Error ? e.message : String(e) }; }
      if (res.ok || PERM_PUBLISH_SKIPS.has(res.code ?? '') || res.error === 'auth_revoked') break;
      if (attempts < MAX_PUBLISH_ATTEMPTS) await delay(200 * attempts);
    }
    const exhausted = !res.ok && attempts === MAX_PUBLISH_ATTEMPTS;
    let boundOk = false;
    if (res.ok && res.iid && res.url && current()) {
      const result = await bindMr(c, row.id, res.iid, res.url, current).catch((e) => ({ ok: false as const, err: e instanceof Error ? e.message : String(e) }));
      boundOk = result.ok;
      if (!result.ok) res = { ok: false, code: 'failed', error: `parse_response: ${result.err}` };
    }
    if (boundOk) {
      c.store.audit(row.id, 'auto_publish_mr', `#${res.iid}`);
      changed = true;
    } else {
      release();
      if (!current()) { lookup.delete(row.id); continue; }
      const code = res.error === 'auth_revoked' ? 'auth_revoked' : res.code ?? 'failed';
      const exit_code = res.exit_code ?? null;
      const error = oneLine(redactPublishDiagnostic(res.error || code), 400);
      const parked = PERM_PUBLISH_SKIPS.has(code) || exhausted;
      // 审计按摘要去重，同一错误的待重试和终态必须各自可见。
      const summary = oneLine(`${code}${parked ? '' : ' (retry pending)'} exit_code=${exit_code}: ${error}${res.guidance ? ` · ${redactViewText(res.guidance)}` : ''}`, 500);
      if (skipAuditDedup(c, row.id, row.revision, 'auto_publish_skip', summary, { code, exit_code, error, parked })) changed = true;
    }
  }
  return changed;
}

const catchupProbeAt = new WeakMap<Ctx, Map<string, { mark: string; at: number }>>();
/** 落后 MR 补推：已绑定 MR 的 source_sha 落后于 reviewed_sha 时，重核 `auto_publish_mr` 授权后做一次标准快进推送。
 *  工作树必须干净且 HEAD === reviewed_sha（由 pushMrBranch 核验）；远端已一致不推，分叉不强推，补推后以 MR 源提交对齐确认为准。
 *  推送只会写入工作树的 `origin`：动手前先核对绑定 MR 就属于这个仓库（见 catchUpTargetError），远端主机上的 origin 本机看不到，同样不推。 */
async function catchUpBehindMr(c: Ctx, hooks: Pick<MrHooks, 'skipAuditDedup' | 'expired'>, row: TicketRecord, identity: string, project: string): Promise<boolean> {
  const adapter = c.adapter, sha = row.reviewed_sha, iid = row.mr_iid;
  if (row.state !== 'ready_to_merge' || iid == null || !isSha40(sha) || !(adapter instanceof TrackerOps)) return false;
  const marks = catchupProbeAt.get(c) ?? new Map<string, { mark: string; at: number }>();
  catchupProbeAt.set(c, marks);
  const mark = JSON.stringify([row.revision, sha, row.mr_iid]);
  const last = marks.get(row.id);
  if (last?.mark === mark && Date.now() - last.at < 30_000) return false;
  const current = () => {
    const t = c.store.getTicket(row.id);
    return Boolean(t && !hooks.expired() && c.adapter === adapter && c.originUrlMemo !== undefined && probeIdentityOf(c) === identity && !c.store.isStopIntentLive(row.id) && !c.store.hasInflight(row.id)
      && t.state === 'ready_to_merge' && t.revision === row.revision && t.reviewed_sha === sha && t.mr_iid === iid && t.worktree === row.worktree && t.branch === row.branch);
  };
  if (!current()) return false;
  marks.set(row.id, { mark, at: Date.now() });
  const tr = await adapter.probeTracker(project, iid).catch(() => null);
  if (!current() || tr?.state !== 'opened' || (tr.target_branch && tr.target_branch !== row.target_branch) || !isSha40(tr.source_sha) || tr.source_sha === sha) return false;
  // 推送只会更新 origin 上的票据分支：绑定 MR 必须确实以它为源，且不来自 fork，否则补推成了而 MR 仍落后。
  const sourceErr = tr.source_branch == null ? 'source_branch_unknown' : tr.source_branch !== row.branch ? `source_branch_mismatch: ${tr.source_branch}` : '';
  // 目标核对只读本机工作树的 origin：`tracker.project` 指向上游而 origin 是 fork 时，推成了 MR 也不会动。
  // 票据工作树与仓库根共用同一份 remote 配置；工作树尚不存在时退回仓库根。
  const origin = row.host === 'local' ? (readOrigin(row.worktree, execFileSync).project ? readOrigin(row.worktree, execFileSync) : readOrigin(c.cwd, execFileSync)) : { host: '', project: '' };
  const targetErr = sourceErr || (row.host === 'local' ? '' : 'push_target_unverified') || catchUpTargetError(tr, origin, project);
  if (targetErr) return hooks.skipAuditDedup(c, row.id, row.revision, 'auto_publish_skip', `behind_mr: ${targetErr}`);
  const cfg = c.cfg, guard = pushAuthorized(c, cfg, current), key = `auto_catchup_mr_attempt:${JSON.stringify([row.id, row.revision, sha, tr.source_sha])}`;
  if (isClaimed(c.store, key)) return false;
  if (!guard()) return hooks.skipAuditDedup(c, row.id, row.revision, 'auto_publish_skip', 'behind_mr: auto_publish_mr is not authorized');
  // 与缺 MR 发布共用认领纪律：认领在事务内，推送在事务外。
  const release = claimAttempt(c.store, key, current);
  if (!release) return false;
  let res: PushBranchResult;
  try { res = await adapter.pushMrBranch(row.host, row.worktree, row.branch, sha, guard); }
  catch { res = { ok: false, code: 'failed' }; }
  // 分叉对同一远端头不会自愈，认领保留；其余失败（脏工作树、网络、撤权）在条件恢复后允许再试。
  if (!res.ok && res.code !== 'diverged') release();
  if (res.ok) {
    // 以绑定 MR 的源提交对齐为准；tracker 异步刷新时短退避复核，仍不对齐则释放认领且不留永久阻断标记。
    let after = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      after = await adapter.probeTracker(project, iid).catch(() => null);
      if (!current() || after?.source_sha === sha) break;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
    if (!current() || after?.source_sha !== sha) { release(); return false; }
    c.store.audit(row.id, 'auto_publish_mr', `catch-up #${iid} ${res.sync} ${tr.source_sha.slice(0, 8)}->${sha.slice(0, 8)}`, null, { mr_iid: iid, from_sha: tr.source_sha, sha, sync: res.sync });
    // 合入门禁的 15s 探测缓存仍指向旧头：作废后下一轮轮询按新提交重取 CI。
    for (const k of [...(c.probeCache?.keys() ?? [])]) if (k.endsWith(`:${iid}`)) c.probeCache!.delete(k);
    return true;
  }
  if (res.code === 'auth_revoked') return false;
  return hooks.skipAuditDedup(c, row.id, row.revision, 'auto_publish_skip', oneLine(redactViewText(`${res.code || 'failed'}${res.error ? `: ${res.error}` : ''}`), 500));
}

const CLAIM_TTL_MS = 10 * 60_000;
type Claim = { at: number; owner?: string };
/** 一次性尝试认领：同一键只允许一个在途尝试（MCP 与 autopilot 共享库），进程崩溃遗留的认领过期后可重新认领。 */
function isClaimed(store: HufuStore, key: string): boolean {
  const held = store.getMetaJson<Claim>(key);
  return Boolean(held && Date.now() - held.at < CLAIM_TTL_MS);
}
function claimAttempt(store: HufuStore, key: string, current: () => boolean): (() => void) | null {
  const owner = randomUUID();
  const claimed = store.tx(() => {
    if (isClaimed(store, key) || !current()) return false;
    store.setMetaJson(key, { at: Date.now(), owner } satisfies Claim);
    return true;
  });
  return claimed ? () => store.tx(() => {
    if (store.getMetaJson<Claim>(key)?.owner === owner) store.db.prepare('DELETE FROM meta WHERE key=?').run(key);
  }) : null;
}

/** 就绪票自动合入。三 SHA 对齐（MR source === ci_head === reviewed）由引擎门禁以实时探测裁决，这里只管同领域串行与审查凭证。 */
export async function autoMergeReadyTickets(c: Ctx, hooks: Pick<MrHooks, 'skipAuditDedup' | 'expired'> & { groupInflight: (t: TicketRecord, blocked: Set<string>) => boolean }): Promise<boolean> {
  const blocked = new Set(c.store.listOpenCards().map((x) => x.ticket_id));
  let changed = false;
  for (const row of scopedTickets(c)) {
    const liveCfg = liveAuthorizedConfig(c, 'auto_merge');
    if (hooks.expired() || !liveCfg) break;
    if (c.autopilotParked?.has(row.id)) continue;
    const t = c.store.getTicket(row.id);
    if (!t || t.state !== 'ready_to_merge' || blocked.has(t.id) || c.engine.isStopIntentLive(t.id)) continue;
    const isLocal = c.cfg.tracker.kind === 'local' || (c.cfg.tracker.kind === 'auto' && c.detectedTracker.kind === 'local');
    if (!isLocal && t.mr_iid == null && liveCfg.workflow?.auto_publish_mr === true && isClaimed(c.store, publishClaimKey(t))) continue;
    if (hooks.groupInflight(t, blocked)) { if (hooks.skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', 'review_group_inflight')) changed = true; continue; }
    if (!autoMergeEvidenceOk(c, t, liveCfg)) { if (hooks.skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', 'review_evidence')) changed = true; continue; }
    try {
      const eng = c.engine, engCfg = c.cfg;
      const m = await eng.approveMerge(t.id, { revision: t.revision, sha: t.reviewed_sha ?? undefined }, () => { const live = liveAuthorizedConfig(c, 'auto_merge'); return Boolean(live && sameTarget(engCfg, live) && autoMergeEvidenceOk(c, c.store.getTicket(t.id) ?? t, live)); });
      if (m.ok) changed = true; else if (hooks.skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', m.reason ?? 'merge_failed')) changed = true;
    } catch (e) { if (hooks.skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', (e as Error).message || 'merge_failed')) changed = true; }
  }
  return changed;
}
