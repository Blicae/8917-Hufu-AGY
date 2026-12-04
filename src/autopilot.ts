import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDispatchFrozen, REPO_FREEZE_KEY } from './engine.ts';
import { redactCommandArgv, redactInlineDiff, redactSecrets } from './env.ts';
import type { HufuStore } from './store.ts';
import { implDispatchArmed, isExternalAutopilotLive, quotaFreezeUntilMs, reviewTriggerReady, syncInflight } from './mcp-reconcile.ts';
import { type Ctx, DONE, admissionFor, autoMergeEvidenceOk, depsOf, getKickPending, liveAuthorizedConfig, maybeReloadConfig, oneLine, openCtx, probeCached, writeStateMd } from './mcp-snapshot.ts';
import { isSha40, normalizeRepoPath, normalizeVerifyCommands, resolveExecutorFamily, type AutopilotState, type AutopilotStatus, type CampaignPlan, type CampaignRecord, type SessionPolicy, type TicketRecord } from './types.ts';
import { CampaignStore } from './campaign-store.ts';
import { resolveNotifyMode } from './watch.ts';
import { decideCardAction, verifyApproveOverride } from './mcp-cards.ts';
import { buildEscalationChart, extractIncidentPaths, extractRoundFailurePaths, extractRunbookCandidates, formatRunbookCandidateSection, hasExplicitNonBlockerEvidence, isHardRedlineBlocked, matchRunbookRule, pendingEscalationArbitrations, readRunbookRules, resolveDisplayTerms, retainPendingRunbookCandidates, runbookAutoCounts, runbookTriggerForCard, syncEscalationArbitrations } from './runbook.ts';
import type { AuditRecord, CardRecord, RunbookRule, Sha40 } from './types.ts';
import { pendingLines, runVerifyCommand } from './verify-gate.ts';
import { writeSetsOverlap } from './slots.ts';
import { latestPublishSkip } from './mr-autopublish.ts';

const LEASE_TTL_MS = 30_000, LEASE_RENEW_MS = 5_000;
export { isDispatchFrozen, REPO_FREEZE_KEY };
type RepoFreezeMark = { reason?: string; frozen_at?: string; pid?: number; phase?: 'cancelling' | 'settled'; epoch?: string };
/** 逐票取消未结束（phase=cancelling 且持有者仍在）时拒绝解冻，避免取消名单固定后新派发重新启动。 */
function freezeLiftBlocked(store: HufuStore): boolean {
  const cur = store.getMetaJson<RepoFreezeMark>(REPO_FREEZE_KEY);
  if (cur?.phase !== 'cancelling') return false;
  const pid = Number(cur.pid);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  return store.isProcessLockLive({ pid, expires_at: Date.now() + 60_000 });
}
export function liftRepoDispatch(store: HufuStore): boolean {
  return store.tx(() => {
    if (!isDispatchFrozen(store) || freezeLiftBlocked(store)) return false;
    store.db.prepare('DELETE FROM meta WHERE key=?').run(REPO_FREEZE_KEY);
    return true;
  });
}
const submitLiftDepth = new WeakMap<HufuStore, number>();
export function armSubmitUnfreeze(store: HufuStore): void {
  submitLiftDepth.set(store, (submitLiftDepth.get(store) ?? 0) + 1);
}
export function disarmSubmitUnfreeze(store: HufuStore): void {
  const next = (submitLiftDepth.get(store) ?? 0) - 1;
  if (next > 0) submitLiftDepth.set(store, next);
  else submitLiftDepth.delete(store);
}

type StoredAutopilotState = AutopilotState & { stopped_count?: number };
const dispatchGuarded = new WeakSet<Ctx>();

/** MCP 与 autopilot 共用的仓级冻结护栏，最终派发由引擎在 adapter.start 处复核。 */
export function guardRepoDispatch(c: Ctx): Ctx {
  if (dispatchGuarded.has(c)) return c;
  dispatchGuarded.add(c);
  const kick = c.engine.kick.bind(c.engine), beginReviews = c.engine.beginReviews.bind(c.engine), continueReviewRound = c.engine.continueReviewRound.bind(c.engine);
  c.engine.kick = async (...args) => isDispatchFrozen(c.store) ? { ok: false, reason: 'repo_frozen' } : kick(...args);
  c.engine.beginReviews = async (...args) => isDispatchFrozen(c.store) ? { ok: false, reason: 'repo_frozen' } : beginReviews(...args);
  c.engine.continueReviewRound = async (...args) => isDispatchFrozen(c.store) ? { ok: false, reason: 'repo_frozen', startedCount: 0 } : continueReviewRound(...args);
  const claim = c.store.claimWorktreeDispatch.bind(c.store);
  c.store.claimWorktreeDispatch = (...args) => c.store.tx(() => isDispatchFrozen(c.store) ? false : claim(...args));
  // 新票写入与解冻同一事务：校验失败不会走到 saveTicket；取消阶段 lift 会被 freezeLiftBlocked 拒绝。
  const saveTicket = c.store.saveTicket.bind(c.store);
  c.store.saveTicket = (t) => {
    const fresh = (submitLiftDepth.get(c.store) ?? 0) > 0 && !c.store.getTicket(t.id);
    saveTicket(t);
    if (fresh) liftRepoDispatch(c.store);
  };
  return c;
}

export function renewAutopilotLeaseHeartbeat(saveState: () => boolean, failures: { count: number }): boolean {
  try { if (!saveState()) return false; failures.count = 0; return true; } catch { failures.count += 1; return failures.count < 3; }
}
/** 落进 autopilot_state 的泊车明细：票号 + 脱敏原因，供看板总览展开查看。 */
function parkedList(dead: ReadonlyMap<string, string>): Array<{ id: string; reason: string }> {
  return [...dead].map(([id, reason]) => ({ id, reason: cleanNote(reason, 120) }));
}
const PERM_MERGE_SKIPS = new Set(['review_evidence', 'merge_base', 'head', 'source_sha', 'target_branch', 'mr_state', 'not_ready', 'auth_revoked', 'mergeLocal_unsupported', 'mergeMr_unsupported', 'missing']);
const URI_CRED_RE = /:\/\/[^/\s:@]+:[^/\s@]+@/g;

/** 测试缝：事务外的冻结读已经通过后、领租事务开始前等待门闩。`.ready` 表示外层检查已结束。 */
async function waitAutopilotClaimGate(): Promise<void> {
  const gate = process.env.HUFU_AUTOPILOT_CLAIM_GATE;
  if (!gate) return;
  try { fs.writeFileSync(`${gate}.ready`, String(process.pid)); } catch { /* 只给测试观察窗口 */ }
  const deadline = Date.now() + 8_000;
  while (!fs.existsSync(gate) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
}
function argVal(argv: string[], key: string, fb: string): string {
  const i = argv.indexOf(key), v = i >= 0 ? argv[i + 1] : undefined;
  return v && !v.startsWith('--') ? v : fb;
}
const cleanNote = (s: string, max = 200): string => oneLine(redactSecrets(redactInlineDiff(s.replace(URI_CRED_RE, '://[REDACTED_SECRET]@'))).text, max);
function maskVerifyFail(argv: readonly string[], output: string): string {
  const masked = redactCommandArgv(argv);
  let out = output;
  for (let i = 0; i < argv.length; i++) if (masked[i] !== argv[i] && argv[i]!.length >= 3) out = out.split(argv[i]!).join('[REDACTED_SECRET]');
  return cleanNote(`${masked.map((a) => a.replace(URI_CRED_RE, '://[REDACTED_SECRET]@')).join(' ')} -> ${out}`, 200);
}

function mainWorktreeOf(cwd: string): { dir: string; branch: string; detached: boolean } {
  try {
    const out = execFileSync('git', ['-C', cwd, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const first = (out.trim().split(/\r?\n\r?\n/)[0] ?? '').split(/\r?\n/);
    const dir = first.find((l) => l.startsWith('worktree '))?.slice(9).trim() ?? '';
    const br = first.find((l) => l.startsWith('branch '))?.slice(7).replace(/^refs\/heads\//, '').trim() ?? '';
    const detached = first.some((l) => l.trim() === 'detached');
    if (dir && fs.existsSync(dir)) return { dir, branch: br, detached };
  } catch {}
  return { dir: cwd, branch: '', detached: false };
}

function classifyMergeState(c: Ctx, t: TicketRecord, mergeTries?: Map<string, number>): { blocked: string | null; ciWaiting: boolean } {
  if (!liveAuthorizedConfig(c, 'auto_merge')) return { blocked: 'auto_merge_disabled', ciWaiting: false };
  if (!autoMergeEvidenceOk(c, t)) return { blocked: 'review_evidence', ciWaiting: false };
  const audit = c.store.why(t.id);
  const lastBindSeq = audit.findLast((e) => e.event_type === 'bind_mr')?.seq ?? 0;
  const latestSkip = latestPublishSkip(audit, t.revision, lastBindSeq);
  if (latestSkip && latestSkip.parked !== false) {
    const publishSkip = latestSkip.event;
    const published = audit.some((e) => e.event_type === 'auto_publish_mr' && e.seq > publishSkip.seq);
    const authBlocker = /^(?:push_auth|hook_failed|tracker_auth)\b/i.test(publishSkip.summary || '');
    const caughtUp = Boolean(!authBlocker && t.mr_iid != null && t.reviewed_sha && probeCached(c, t.mr_iid)?.source_sha === t.reviewed_sha);
    if (!published && !caughtUp) return { blocked: publishSkip.summary || 'auto_publish_skip', ciWaiting: false };
  }
  const rows = audit.filter((e) => {
    if (e.event_type !== 'auto_merge_skip') return false;
    if (e.summary === 'not_ready' && (t.mr_iid == null
      ? latestSkip?.parked !== true && liveAuthorizedConfig(c, 'auto_publish_mr')
      : e.seq < lastBindSeq)) return false;
    try { const p = JSON.parse(e.payload_json) as { rev?: unknown; revision?: unknown }; return p.rev === t.revision || p.revision === t.revision; } catch { return true; }
  });
  let ciWaiting = false;
  for (const r of rows) {
    const s = r.summary || 'merge_failed';
    if (s === 'branch_busy' || s === 'review_group_inflight' || s === 'stopping') continue;
    if (s === 'source_sha' && (audit.some((e) => e.event_type === 'auto_publish_mr' && e.seq > r.seq) || Boolean(t.mr_iid != null && t.reviewed_sha && probeCached(c, t.mr_iid)?.source_sha === t.reviewed_sha))) continue;
    if (s === 'ci' || /ci_pending|ci_running/i.test(s)) {
      if ((t.mr_iid != null ? probeCached(c, t.mr_iid)?.ci_state : undefined) === 'failed') return { blocked: 'ci_failed', ciWaiting: false };
      ciWaiting = true; continue;
    }
    if (PERM_MERGE_SKIPS.has(s) || /target branch|mismatch|refuses main/i.test(s)) return { blocked: s, ciWaiting: false };
    const k = `${t.id}:${t.revision}:${s}`, n = (mergeTries?.get(k) ?? 0) + 1;
    mergeTries?.set(k, n);
    if (!mergeTries || n >= 2) return { blocked: s, ciWaiting: false };
  }
  return { blocked: null, ciWaiting };
}

export function classifyPlanScope(c: Ctx, ids: readonly string[], opts?: { deadlineMs?: number; mergeTries?: Map<string, number> }) {
  // 每轮从完整审计重新计数，同一条记录不会因反复查看而消耗重试次数。
  opts?.mergeTries?.clear();
  const now = Date.now(), open = new Set(c.store.listOpenCards().map((x) => x.ticket_id));
  const allById = new Map(c.store.listTickets().map((t) => [t.id, t] as const));
  const extDead = new Set<string>();
  for (const [id, t] of allById) if (t.state === 'stopped' || t.state === 'failed' || t.state === 'waiting_human' || t.state === 'cancel_uncertain') extDead.add(id);
  for (let g = true; g;) {
    g = false;
    for (const [id, t] of allById) if (!DONE.has(t.state) && !extDead.has(id) && depsOf(t).some((d) => !allById.has(d) || extDead.has(d))) { extDead.add(id); g = true; }
  }
  const byId = new Map<string, TicketRecord>(), parked = new Map<string, string>(), frozenUntil = new Map<string, number>();
  let ciWaiting = 0;
  for (const id of ids) { const t = allById.get(id); if (t) byId.set(id, t); }
  for (const [id, t] of byId) {
    if (t.state === 'failed' || t.state === 'waiting_human' || t.state === 'cancel_uncertain') { parked.set(id, t.state); continue; }
    if (t.state === 'queued' && open.has(id)) { parked.set(id, 'open_card'); continue; }
    if (t.state === 'queued' && !depsOf(t).some((d) => allById.get(d)?.state !== 'merged')) {
      const qUntil = quotaFreezeUntilMs(c, t);
      if (qUntil > now) {
        if (qUntil > Math.min(opts?.deadlineMs ?? Infinity, now + 15 * 60_000)) parked.set(id, 'quota_frozen');
        else frozenUntil.set(id, qUntil);
        continue;
      }
      if (!reviewTriggerReady(c, t) && !implDispatchArmed(c, t)) { parked.set(id, 'unarmed_draft'); continue; }
    }
    if (t.state === 'ready_to_merge') {
      if (open.has(id)) parked.set(id, 'open_card');
      else { const ms = classifyMergeState(c, t, opts?.mergeTries); if (ms.blocked) parked.set(id, ms.blocked); else if (ms.ciWaiting) ciWaiting += 1; }
    }
  }
  const dead = new Map<string, string>(parked);
  for (let g = true; g;) {
    g = false;
    for (const [id, t] of byId) {
      if (DONE.has(t.state) || dead.has(id)) continue;
      const badDep = depsOf(t).find((d) => !allById.has(d) || extDead.has(d) || dead.has(d));
      if (badDep) { dead.set(id, `blocked_by:${badDep}`); g = true; }
    }
  }
  const scopeSet = new Set(ids);
  let active = c.store.inflight().filter((d) => scopeSet.has(d.ticket_id)).length + pendingEscalationArbitrations(c.store, ids);
  let runnable = 0, merged = 0, stopped = 0, chainWaiting = 0, maxNotBefore = 0;
  for (const [id, t] of byId) {
    if (t.state === 'merged') { merged += 1; continue; }
    if (t.state === 'stopped') { stopped += 1; continue; }
    if (dead.has(id)) continue;
    if (t.state === 'launching' || t.state === 'running' || t.state === 'reviewing' || t.state === 'merging' || c.engine.isStopIntentLive(id)) active += 1;
    else {
      runnable += 1;
      const nb = Math.max(getKickPending(c, id)?.not_before_ms ?? 0, frozenUntil.get(id) ?? 0);
      if (nb > maxNotBefore) maxNotBefore = nb;
      const lastEv = c.store.why(id).at(-1)?.event_type;
      if (lastEv === 'review_group_wait' || lastEv === 'review_group_chain_wait') chainWaiting += 1;
    }
  }
  const autoGc = Boolean(liveAuthorizedConfig(c, 'auto_delete'));
  const scopedGc = autoGc ? c.store.listGc().filter((g) => scopeSet.has(g.ticket_id) && g.state !== 'done') : [];
  const canRetryGc = (g: (typeof scopedGc)[number]) => g.attempts < 3 && (g.state === 'ready' || (g.state === 'deferred' && g.reason === 'auth_revoked' && Boolean(c.adapter.hasPendingDrop?.(g.worktree, g.branch))));
  const pendingGc = scopedGc.filter(canRetryGc).length;
  const gcIssues = scopedGc.filter((g) => !canRetryGc(g)).map((g) => `${g.ticket_id}:${g.reason || g.state}`);
  return { byId, dead, active, runnable, ciWaiting, merged, stopped, chainWaiting, maxNotBefore, pendingGc, gcIssues };
}

export type AutopilotScope = { ok: true; ticketIds: string[] } | { ok: false; reason: 'missing_autopilot_plan' | 'empty_autopilot_scope' | 'unknown_campaign'; detail?: string };
/**
 * 推进范围：`--tickets` 显式名单 > `--campaign <cid>` 单场 > `--all-campaigns` 全部活跃战役 > 默认主活跃战役 > 过渡期 meta 计划。
 * 默认绝不静默扩大到全部战役，auto_merge 的授权范围只按显式请求放宽。
 */
export function resolveAutopilotScope(c: Ctx, opts: { tickets: string; campaign: string; allCampaigns: boolean }): AutopilotScope {
  const cs = new CampaignStore(c.store, { mainRoot: c.cwd }), records = cs.listCampaigns(), primary = cs.primaryActiveCampaign();
  const picked = opts.campaign ? records.filter((x) => x.id === opts.campaign) : opts.allCampaigns ? records.filter((x) => x.status === 'active') : primary ? [primary] : [];
  if (opts.campaign && !picked.length) return { ok: false, reason: 'unknown_campaign', detail: opts.campaign };
  const plan = picked.length ? null : c.store.getMetaJson<CampaignPlan>('campaign_plan');
  if (!opts.tickets && !picked.length && !plan) return { ok: false, reason: 'missing_autopilot_plan' };
  const openIn = (streams?: CampaignPlan['streams']) => { const ss = streams?.length ? new Set(streams.map((s) => s.id)) : null; return (t: TicketRecord) => !DONE.has(t.state) && (!ss || Boolean(t.stream_id && ss.has(t.stream_id))); };
  // 新表路径只认票的实际战役归属；仅 legacy 过渡战役纳入无归属旧票并尊重 rec.plan.streams。
  const owns = (rec: CampaignRecord, t?: TicketRecord) => Boolean(t && (t.campaign_id === rec.id || (rec.id === 'legacy' && !t.campaign_id)));
  const rosterOf = (rec: CampaignRecord): string[] => (Array.isArray(rec.plan.ticket_ids) ? rec.plan.ticket_ids.map((s) => String(s).trim()).filter(Boolean) : c.store.listTickets().filter((t) => owns(rec, t) && openIn(rec.plan.streams)(t)).map((t) => t.id)).filter((id) => owns(rec, c.store.getTicket(id)));
  const candidateIds = opts.tickets
    ? opts.tickets.split(',').map((s) => s.trim()).filter(Boolean)
    : picked.length
      ? picked.flatMap(rosterOf)
      : plan?.ticket_ids !== undefined
        ? plan.ticket_ids.map((s) => String(s).trim()).filter(Boolean)
        : c.store.listTickets().filter(openIn(plan?.streams)).map((t) => t.id);
  const ticketIds = [...new Set(candidateIds)].filter((id) => Boolean(c.store.getTicket(id)));
  return ticketIds.length ? { ok: true, ticketIds } : { ok: false, reason: 'empty_autopilot_scope' };
}
/** 终验分组：(战役, 目标分支)。A 已全合入不必等 B 泊车，跨分支也不漏验。 */
export function finalVerifyGroups(tickets: readonly TicketRecord[]): Array<{ label: string; branch: string; tickets: TicketRecord[] }> {
  const groups = new Map<string, TicketRecord[]>();
  for (const t of tickets) { const key = `${t.campaign_id ?? ''}\u0000${t.target_branch}`; groups.set(key, [...(groups.get(key) ?? []), t]); }
  return [...groups].map(([key, list]) => { const [cid = '', branch = ''] = key.split('\u0000'); return { label: `${cid || 'unscoped'}@${branch}`, branch, tickets: list }; });
}
/** 仍在推进中的上游态：只有这些会因本轮占住唯一租约而被锁死，已泊车/已终止的上游不算。 */
const LIVE_UPSTREAM = new Set(['queued', 'launching', 'running', 'reviewing', 'ready_to_merge', 'merging']);
/**
 * 拿租约前的上游体检：范围内票（含经由范围内票间接）依赖的、范围外且仍在推进中的上游票。
 * 存在即拒绝占租约——否则下游战役会占住唯一租约，把上游战役锁死在自己手里。
 */
export function upstreamBlockers(c: Ctx, ticketIds: readonly string[]): string[] {
  const scope = new Set(ticketIds), all = new Map(c.store.listTickets().map((t) => [t.id, t] as const)), blockers = new Set<string>();
  const walk = (id: string, seen: Set<string>): void => {
    const t = all.get(id);
    if (!t) return;
    for (const dep of depsOf(t)) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      const d = all.get(dep);
      if (!d || d.state === 'merged') continue;
      if (!scope.has(dep)) { if (LIVE_UPSTREAM.has(d.state)) blockers.add(dep); continue; }
      walk(dep, seen);
    }
  };
  for (const id of ticketIds) walk(id, new Set([id]));
  return [...blockers].sort();
}

/** 该组目标分支的可核验目录：主工作树 → 任一已检出该分支的注册工作树 → 临时只读 detached 检出；分支在本仓不存在时返回 null。 */
function resolveVerifyDir(cwd: string, branch: string): { dir: string; cleanup?: () => void } | null {
  const main = mainWorktreeOf(cwd);
  // 主工作树已确认 detached HEAD 时必须继续按目标分支检出；仅在分支探测失败时保持旧口径。
  if (!branch || main.branch === branch || (!main.branch && !main.detached)) return { dir: main.dir };
  const git = (args: string[], quiet = false) => execFileSync('git', ['-C', main.dir, ...args], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', quiet ? 'ignore' : 'pipe', 'ignore'] });
  try {
    for (const block of git(['worktree', 'list', '--porcelain']).trim().split(/\r?\n\r?\n/)) {
      const lines = block.split(/\r?\n/), dir = lines.find((l) => l.startsWith('worktree '))?.slice(9).trim() ?? '';
      const br = lines.find((l) => l.startsWith('branch '))?.slice(7).replace(/^refs\/heads\//, '').trim() ?? '';
      if (dir && br === branch && fs.existsSync(dir)) return { dir };
    }
    git(['rev-parse', '--verify', `refs/heads/${branch}`]);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-final-verify-'));
    try { git(['worktree', 'add', '--detach', tmp, `refs/heads/${branch}`]); } catch (e) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} throw e; }
    return { dir: tmp, cleanup: () => { try { git(['worktree', 'remove', '--force', tmp], true); } catch {} try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} } };
  } catch { return null; }
}
type VerifyGroups = ReturnType<typeof finalVerifyGroups>;
/** 逐组终验：已验过的组跳过，失败即停并交回结论；单组时结论里不带分组标签。 */
async function verifyGroupsFinal(c: Ctx, groups: VerifyGroups, o: { deadline: number; before: () => boolean; alive: () => boolean }, verified: Set<string>): Promise<{ outcome?: AutopilotStatus; note?: string }> {
  const finalCmds = c.cfg.workflow?.final_verify_commands ?? [], explicitFinalCmds = Boolean(finalCmds.length), multiGroup = groups.length > 1;
  let note = '';
  for (const g of groups) {
    if (verified.has(g.label) || !g.tickets.length) continue;
    verified.add(g.label);
    const res = await verifyGroupFinal(c, g, { finalCmds, explicitFinalCmds, multiGroup, deadline: o.deadline, before: o.before, alive: o.alive });
    if (res.note) note = [note, res.note].filter(Boolean).join(' · ');
    if (!res.ok) return { outcome: res.outcome ?? 'verify_failed', note: res.note ?? note };
  }
  return { note };
}
/** 单组终验：祖先关系与命令都在该组目标分支上核验，结论以返回值给出，绝不抛。 */
async function verifyGroupFinal(c: Ctx, group: { label: string; branch: string; tickets: TicketRecord[] }, o: { finalCmds: string[][]; explicitFinalCmds: boolean; multiGroup: boolean; deadline: number; before: () => boolean; alive: () => boolean }): Promise<{ ok: boolean; outcome?: AutopilotStatus; note?: string }> {
  const list = group.tickets, cmds = o.explicitFinalCmds || c.targetHost !== 'local' || list.every((t) => t.mr_iid != null) ? o.finalCmds : dedupMergedVerify(list);
  if (!cmds.length) return { ok: true };
  const target = resolveVerifyDir(c.cwd, group.branch), dir = target?.dir ?? '';
  try {
    const insp = dir ? await c.adapter.inspectWorktree('local', dir).catch(() => null) : null;
    // 祖先关系一律对该组目标分支的头核验：主工作树在别的分支上时也不会误报缺提交。
    const tip = insp?.clean && isSha40(insp.head_sha) ? insp.head_sha : '';
    let ancOk = Boolean(dir && tip && c.adapter.isAncestor);
    for (const t of ancOk ? list : []) {
      const tr = t.mr_iid != null ? probeCached(c, t.mr_iid) : null, sha = (tr?.state === 'merged' ? tr.result_sha : null) || t.reviewed_sha || t.head_sha;
      if (!isSha40(sha) || !(await c.adapter.isAncestor!('local', dir, sha, tip).catch(() => false))) { ancOk = false; break; }
    }
    if (!ancOk) {
      const remoteFinal = o.explicitFinalCmds && (c.targetHost !== 'local' || list.some((t) => t.mr_iid != null));
      if (remoteFinal && await remoteMergesConfirmed(c, list, dir || mainWorktreeOf(c.cwd).dir)) return { ok: true, note: o.multiGroup ? `local_final_verify_skipped(remote_merged:${group.label})` : 'local_final_verify_skipped(remote_merged)' };
      const reason = remoteFinal ? 'remote_merge_unconfirmed' : !insp?.clean ? 'dirty_main_worktree' : 'target_head_missing_merged_commits';
      return { ok: false, outcome: 'verify_failed', note: o.multiGroup ? `${reason}(${group.label})` : reason };
    }
    if (!o.before()) return { ok: false, outcome: 'stale', note: 'lease_lost' };
    for (const argv of cmds) {
      const rem = o.deadline - Date.now();
      if (rem <= 0) return { ok: false, outcome: 'timeout', note: 'deadline_during_verify' };
      const r = await runVerifyCommand(dir, argv, Math.min(300_000, rem));
      if (!o.alive()) return { ok: false, outcome: 'stale', note: 'lease_lost' };
      if (!r.ok) return { ok: false, outcome: Date.now() >= o.deadline && /timed out/i.test(r.output) ? 'timeout' : 'verify_failed', note: maskVerifyFail(argv, r.output) };
    }
    return { ok: true };
  } finally { target?.cleanup?.(); }
}

function dedupMergedVerify(tickets: TicketRecord[]): string[][] {
  const seen = new Set<string>(), out: string[][] = [];
  for (const t of tickets) for (const argv of normalizeVerifyCommands(t.verify_commands)) { const k = JSON.stringify(argv); if (!seen.has(k)) { seen.add(k); out.push(argv); } }
  return out;
}

async function remoteMergesConfirmed(c: Ctx, tickets: TicketRecord[], verifyDir: string): Promise<boolean> {
  for (const t of tickets) {
    const sha = t.reviewed_sha || t.head_sha;
    if (isSha40(sha) && await c.adapter.isAncestor?.(t.host || c.targetHost, t.worktree || verifyDir, sha, t.target_branch).catch(() => false)) continue;
    const tr = t.mr_iid == null ? null : await c.adapter.probeTracker(c.project, t.mr_iid).catch(() => null);
    if (tr?.state !== 'merged') return false;
  }
  return true;
}

function auditPayload(record: AuditRecord): Record<string, unknown> {
  try { const value = JSON.parse(record.payload_json) as unknown; return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
  catch { return {}; }
}
function runbookEvidence(card: CardRecord, reason: string, logs: readonly AuditRecord[]) {
  const cardText = [reason, card.title, card.body].join('\n');
  const relevant = logs.filter((e) => e.event_type === 'review_verdict' || ['gate_reject', 'verify_failed', 'scope_violation'].includes(e.event_type));
  const details = relevant.map((e) => {
    const p = auditPayload(e);
    return [e.summary, p.full_summary, p.summary, p.reason].filter((x): x is string => typeof x === 'string').join('\n');
  });
  const text = [cardText, ...details].join('\n');
  const gateCap = /^card:.+:gate_cap:\d+$/.test(card.id);
  const baseTrigger = runbookTriggerForCard(card.id, gateCap ? cardText : text);
  // 扩白只采用该门禁卡对应修订的越界记录，历史审查仍参与红线检查。
  const incidentLogs = baseTrigger === 'scope_violation'
    ? logs.filter((e) => e.event_type === 'scope_violation' && auditPayload(e).revision === card.expected_revision)
    : logs;
  const paths = baseTrigger === 'test_scope_expand' ? extractRoundFailurePaths(logs) : extractIncidentPaths(incidentLogs, baseTrigger);
  const testOnly = paths.length > 0 && paths.every((p) => /^tests?\//.test(p));
  const productionOverreach = paths.some((p) => !/^tests?\//.test(p));
  const trigger = testOnly && (baseTrigger === 'test_scope_expand' || baseTrigger === 'scope_violation') ? 'test_scope_expand' as const : baseTrigger === 'test_scope_expand' && productionOverreach ? null : baseTrigger;
  const reviews = logs.filter((e) => e.event_type === 'review_verdict' && e.summary.endsWith(':fail')).map((e) => {
    const p = auditPayload(e); return String(p.full_summary ?? p.summary ?? e.summary);
  });
  const gates = logs.filter((e) => ['gate_reject', 'verify_failed', 'scope_violation'].includes(e.event_type)).map((e) => {
    const p = auditPayload(e); return String(p.full_summary ?? p.summary ?? p.reason ?? e.summary);
  });
  return { text, trigger, paths, productionOverreach, nonBlocker: hasExplicitNonBlockerEvidence(logs), reviews, gates };
}
function durableRunbookCounts(c: Ctx): Record<string, number> {
  return runbookAutoCounts(c.store.db.prepare(`SELECT * FROM audit_log WHERE event_type='runbook_auto'`).all() as unknown as AuditRecord[]);
}
function ticketTags(t: TicketRecord): string[] {
  try { const raw = JSON.parse(t.tags_json || '[]') as unknown; return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []; } catch { return []; }
}
function escalationDiffStat(t: TicketRecord): string {
  if (t.host !== 'local' || !isSha40(t.base_sha) || !isSha40(t.head_sha)) return '';
  try { return execFileSync('git', ['-C', t.worktree, 'diff', '--stat', `${t.base_sha}..${t.head_sha}`], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim().slice(0, 5000); } catch { return ''; }
}
function safeTestExpansion(t: TicketRecord, rawPaths: readonly string[]): string[] | null {
  if (t.host !== 'local' || !t.allowed_files?.length || !rawPaths.length) return null;
  const out: string[] = [];
  try {
    const root = fs.realpathSync(t.worktree);
    for (const raw of rawPaths) {
      const normalized = normalizeRepoPath(raw);
      if (!normalized || !/^tests?\//.test(normalized)) return null;
      const target = path.resolve(root, normalized), stat = fs.existsSync(target) ? fs.lstatSync(target) : null;
      if (stat && !stat.isFile()) return null;
      const realParent = fs.realpathSync(path.dirname(target)), rel = path.relative(root, realParent);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !/^tests?(?:[\\/]|$)/.test(rel)) return null;
      if (stat) {
        const real = fs.realpathSync(target), fileRel = path.relative(root, real);
        if (!fileRel || fileRel.startsWith('..') || path.isAbsolute(fileRel)) return null;
      }
      if (!out.includes(normalized)) out.push(normalized);
    }
  } catch { return null; }
  return out.length ? out : null;
}
function testExpansionConflicts(store: HufuStore, id: string, paths: readonly string[]): boolean {
  return store.listTickets().some((other) => other.id !== id && !DONE.has(other.state) && writeSetsOverlap(paths, other.allowed_files ?? []));
}

export async function applyRunbookRules(c: Ctx, scope: { byId: ReadonlyMap<string, TicketRecord>; dead: ReadonlyMap<string, string> }, rules: readonly RunbookRule[]): Promise<boolean> {
  if (!rules.length || !scope.dead.size) return false;
  const cards = c.store.listOpenCards();
  let changed = false;
  for (const [id, reason] of scope.dead) {
    const t = scope.byId.get(id), card = cards.find((x) => x.ticket_id === id);
    if (!t || !card) continue;
    const logs = c.store.why(id), evidence = runbookEvidence(card, reason, logs), trigger = evidence.trigger;
    if (!trigger || isHardRedlineBlocked(evidence.text).blocked || (trigger === 'review_cap_non_blocker' && !evidence.nonBlocker)) continue;
    const canEscalate = trigger === 'review_cap_non_blocker' && (c.engine.workflow.escalation_rounds ?? 1) >= 1
      && !logs.some((e) => e.event_type === 'escalation_dispatch') && rules.some((rule) => rule.action === 'escalate');
    const expert = canEscalate ? c.engine.selectEscalationExpert(t) : undefined;
    const eligible = expert ? rules : rules.filter((rule) => rule.action !== 'escalate');
    const matchCtx = { trigger, text: evidence.text, paths: evidence.paths, tags: ticketTags(t) };
    const rule = matchRunbookRule(eligible, { ...matchCtx, counts: durableRunbookCounts(c) });
    if (!rule || (rule.action === 'expand_test_scope' && trigger !== 'test_scope_expand')) continue;
    const expansion = rule.action === 'expand_test_scope' ? safeTestExpansion(t, evidence.paths) : null;
    if (rule.action === 'expand_test_scope' && (!expansion || testExpansionConflicts(c.store, id, expansion))) continue;
    let verifiedHead: Sha40 | undefined;
    if (rule.action === 'approve_override') {
      const verified = await verifyApproveOverride(c, card.id, rule.action);
      if (verified.err) continue;
      verifiedHead = verified.verifiedHead;
    }
    const prev = rule.action === 'escalate' ? c.store.db.prepare(`SELECT executor,family FROM dispatches WHERE ticket_id=? AND role='impl' ORDER BY rowid DESC LIMIT 1`).get(id) as { executor: string; family: string } | undefined : undefined;
    const chart = rule.action === 'escalate' ? buildEscalationChart({ ticket_id: id, objective: t.title, allowed_files: t.allowed_files, previous_executor: prev?.executor ?? t.author_family ?? 'unknown', previous_family: prev?.family ?? t.author_family ?? 'unknown', diff_stat: escalationDiffStat(t), gate_failures: evidence.gates, blocking_reviews: evidence.reviews }) : '';
    let result: { ok: boolean };
    try {
      result = c.store.tx(() => {
        const current = matchRunbookRule(eligible, { ...matchCtx, counts: durableRunbookCounts(c) });
        if (current?.id !== rule.id || (expansion && testExpansionConflicts(c.store, id, expansion))) return { ok: false };
        if (expansion) {
          const cur = c.store.getTicket(id);
          if (cur?.state !== 'waiting_human' || !cur.allowed_files?.length) return { ok: false };
        }
        const action = rule.action === 'escalate' || rule.action === 'expand_test_scope' ? 'retry_impl' : rule.action;
        const decided = decideCardAction(c.store, card.id, action, undefined, c.engine.maxHops, c.engine.maxReview, verifiedHead, { note: rule.note });
        if (!decided.ok) return decided;
        if (expansion) {
          const cur = c.store.getTicket(id);
          if (!cur) throw new Error('RUNBOOK_EXPAND_ABORTED');
          cur.allowed_files = [...new Set([...(cur.allowed_files ?? []), ...expansion])];
          c.store.saveTicket(cur);
        }
        if (rule.action === 'escalate' && expert) {
          const cur = c.store.getTicket(id)!;
          cur.pending_input_json = JSON.stringify([...pendingLines(cur.pending_input_json), `escalation_chart:${chart}`]);
          c.store.saveTicket(cur);
          c.store.audit(id, 'escalation_dispatch', expert, null, { executor: expert, family: resolveExecutorFamily(expert, { host: t.host, executors: c.engine.executors, families: c.engine.families, sshHosts: c.engine.sshHosts }), from_family: t.author_family, revision: cur.revision, chart, source: 'runbook' });
        }
        c.store.audit(id, 'runbook_auto', `${rule.id}:${rule.action}`, null, { rule_id: rule.id, card_id: card.id, action: rule.action, trigger, paths: expansion ?? evidence.paths, revision: c.store.getTicket(id)?.revision });
        return decided;
      });
    } catch (error) {
      if ((error as Error).message !== 'RUNBOOK_EXPAND_ABORTED') throw error;
      continue;
    }
    if (!result.ok) continue;
    if (rule.action === 'escalate' && expert) await c.engine.kick(id, expert);
    changed = true;
  }
  return changed;
}

function runbookCandidateRecords(c: Ctx, ticketIds: readonly string[], startedAt: string): ReturnType<typeof extractRunbookCandidates> {
  const ids = new Set(ticketIds);
  const cards = c.store.db.prepare(`SELECT * FROM cards WHERE decision IS NOT NULL AND decided_at>=?`).all(startedAt) as unknown as CardRecord[];
  const automated = new Set((c.store.db.prepare(`SELECT payload_json FROM audit_log WHERE event_type='runbook_auto'`).all() as Array<{ payload_json: string }>).map((row) => {
    try { return String((JSON.parse(row.payload_json) as { card_id?: unknown }).card_id ?? ''); } catch { return ''; }
  }));
  return extractRunbookCandidates(cards.filter((card) => ids.has(card.ticket_id) && card.decision && !automated.has(card.id)).map((card) => {
    const t = c.store.getTicket(card.ticket_id)!, evidence = runbookEvidence(card, 'human_decision', c.store.why(card.ticket_id));
    return { event_type: 'decide_card', summary: card.decision!, created_at: card.decided_at ?? undefined,
      payload_json: JSON.stringify({ id: card.id, title: card.title, body: card.body, evidence_text: evidence.text, non_blocker: evidence.nonBlocker, paths: evidence.paths, production_overreach: evidence.productionOverreach, tags: ticketTags(t) }) };
  }));
}

export async function runAutopilot(argv: string[]): Promise<number> {
  const cwd = path.resolve(argVal(argv, '--cwd', process.cwd()));
  const intervalMs = Math.max(250, Number(argVal(argv, '--interval', '3000')) || 3000);
  const maxMin = Math.max(1, Number(argVal(argv, '--max-minutes', '360')) || 360);
  const jsonOnly = argv.includes('--json'), rawTickets = argVal(argv, '--tickets', '');
  const c = guardRepoDispatch(openCtx(cwd, ''));
  const terms = resolveDisplayTerms(c.cfg.display?.terms, process.env.HUFU_LOCALE ?? 'zh');
  // The final report is itself a milestone: `milestone` keeps the one-line summary plus a compact
  // machine line, `verbose` keeps the legacy payload with the full parked map, `quiet` prints the
  // machine line only. `--notify-mode` overrides `hooks.notify_mode`.
  const notifyMode = resolveNotifyMode(argv, c.cfg.hooks.notify_mode);
  let hbTimer: ReturnType<typeof setInterval> | undefined, leaseLost = false;
  const hbFailures = { count: 0 };
  try {
    if (isExternalAutopilotLive(c.store)) { process.stderr.write('[hufu] autopilot already_running\n'); return 1; }
    if (isDispatchFrozen(c.store)) { process.stderr.write('[hufu] autopilot repo_frozen\n'); return 1; }
    // 默认只推进主活跃战役；--campaign 指定单场；只有显式 --all-campaigns 才扩大到全部活跃战役，绝不静默放宽 auto_merge 范围。
    const scope = resolveAutopilotScope(c, { tickets: rawTickets, campaign: argVal(argv, '--campaign', ''), allCampaigns: argv.includes('--all-campaigns') });
    if (!scope.ok) { process.stderr.write(`[hufu] autopilot ${scope.reason}${scope.detail ? ` ${scope.detail}` : ''}\n`); return 1; }
    const ticketIds = scope.ticketIds;
    // 租约之前先体检上游：有范围外未合入的上游票就退出并点名，绝不先占锁再卡死自己。
    const blocked = upstreamBlockers(c, ticketIds);
    if (blocked.length) { process.stderr.write(`[hufu] autopilot upstream_blocked: ${blocked.join(',')}\n`); return 1; }

    const startedMs = Date.now(), startedAt = new Date(startedMs).toISOString();
    const deadline = startedMs + maxMin * 60_000, deadlineAt = new Date(deadline).toISOString();
    c.autopilotScope = new Set(ticketIds); c.autopilotParked = new Set(); c.autopilotDeadlineMs = deadline; c.engine.deadlineMs = deadline;
    if (!c.store.getMetaJson('session_policy:active')) {
      const prevPol = c.store.db.prepare(`SELECT value FROM meta WHERE key LIKE 'session_policy:%' ORDER BY rowid DESC LIMIT 1`).get() as { value: string } | undefined;
      if (prevPol?.value) { try { c.store.setMetaJson('session_policy:active', JSON.parse(prevPol.value) as SessionPolicy); } catch {} }
    }
    c.engine.policyKey = 'session_policy:active';
    const preMerged = new Set(ticketIds.filter((id) => c.store.getTicket(id)?.state === 'merged'));

    const owner = `ap:${process.pid}:${crypto.randomBytes(4).toString('hex')}`, reportPath = path.join(c.store.dbDir, 'autopilot-report.md');
    const carriedCandidates = retainPendingRunbookCandidates(c.store.getMetaJson<StoredAutopilotState>('autopilot_state')?.runbook_candidates, [], readRunbookRules());
    let state: StoredAutopilotState = { owner, pid: process.pid, status: 'running', started_at: startedAt, heartbeat_at: startedAt, expires_at: startedMs + LEASE_TTL_MS, deadline_at: deadlineAt, ticket_ids: ticketIds, merged_count: preMerged.size, parked_count: 0, chain_waiting: 0, stopped_count: 0, report_path: reportPath, ...(carriedCandidates.length ? { runbook_candidates: carriedCandidates } : {}) };
    const claimDeny = { reason: '' };
    const saveState = (patch: Partial<StoredAutopilotState>, claim = false): boolean => c.store.tx(() => {
      if (claim && isDispatchFrozen(c.store)) { claimDeny.reason = 'repo_frozen'; return false; }
      const cur = c.store.getMetaJson<StoredAutopilotState>('autopilot_state');
      if (claim ? (cur && cur.owner !== owner && c.store.isProcessLockLive({ pid: cur.pid, expires_at: cur.expires_at })) : cur?.owner !== owner) { claimDeny.reason = 'already_running'; return false; }
      state = { ...state, ...patch, heartbeat_at: new Date().toISOString(), expires_at: Date.now() + LEASE_TTL_MS };
      c.store.setMetaJson('autopilot_state', state);
      return true;
    });
    await waitAutopilotClaimGate();
    if (!saveState({}, true)) { process.stderr.write(`[hufu] autopilot ${claimDeny.reason || 'already_running'}\n`); return 1; }
    hbTimer = setInterval(() => { if (!renewAutopilotLeaseHeartbeat(() => saveState({}), hbFailures)) { leaseLost = true; c.stale = true; } }, LEASE_RENEW_MS);
    hbTimer.unref?.();
    await c.engine.reconcileOnBoot(c.autopilotScope);

    // Honor persisted blockers before syncInflight can attempt the first merge.
    c.autopilotParked = new Set(classifyPlanScope(c, ticketIds, { deadlineMs: deadline, mergeTries: new Map() }).dead.keys());
    const mergeTries = new Map<string, number>();
    let lastSeq = -1, quietSince = 0, unchangedCycles = 0, outcome: AutopilotStatus = 'timeout', detailNote = '';
    let lastProgress = '', lastProgressAt = 0;
    // 已终验的组不再重复；收口即验，整轮超时也不会漏掉早已全合入的那一场。
    const verifiedGroups = new Set<string>();
    const markVerifying = (cls: { merged: number; dead: ReadonlyMap<string, string> }): boolean => { if (leaseLost) return false; if (!saveState({ status: 'verifying', merged_count: cls.merged, parked_count: cls.dead.size, chain_waiting: 0 })) { leaseLost = true; return false; } return true; };
    while (Date.now() < deadline) {
      maybeReloadConfig(c);
      if (leaseLost || !saveState({})) { leaseLost = true; break; }
      if (isDispatchFrozen(c.store)) { outcome = 'partial_parked'; detailNote = 'repo_frozen'; break; }
      await syncInflight(c, 'autopilot');
      await syncEscalationArbitrations(c.store, c.adapter, ticketIds);
      if (leaseLost || isDispatchFrozen(c.store)) { if (!leaseLost) { outcome = 'partial_parked'; detailNote = 'repo_frozen'; } break; }
      if (Date.now() >= deadline) { outcome = 'timeout'; break; }
      let cls = classifyPlanScope(c, ticketIds, { deadlineMs: deadline, mergeTries });
      if (cls.dead.size && await applyRunbookRules(c, cls, readRunbookRules())) cls = classifyPlanScope(c, ticketIds, { deadlineMs: deadline, mergeTries });
      c.autopilotParked = new Set(cls.dead.keys());
      const maxSeq = ((c.store.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM audit_log`).get() as { s: number } | undefined)?.s ?? 0);
      const quietNeedMs = Math.max(intervalMs * 2, admissionFor(c, 'impl', c.targetHost || 'local').paceMs || 0);
      if (!saveState({ merged_count: cls.merged, parked_count: cls.dead.size, parked_tickets: parkedList(cls.dead), chain_waiting: cls.chainWaiting })) { leaseLost = true; break; }
      const ready = [...cls.byId.values()].filter((t) => t.state === 'ready_to_merge').length;
      const progress = `${cls.merged}/${ticketIds.length} active=${cls.active} ready=${ready} parked=${cls.dead.size}`;
      if (progress !== lastProgress || Date.now() - lastProgressAt >= 60_000) {
        process.stderr.write(`[${new Date().toISOString()}] [hufu-autopilot] merged=${progress}\n`);
        lastProgress = progress; lastProgressAt = Date.now();
      }

      // 组收口即终验：A 全合入不必等 B 泊车或整轮超时；按该组目标分支核验，收口后不再重复。
      if (c.cfg.config_meta?.repo_trusted === true) {
        const closed = finalVerifyGroups([...cls.byId.values()]).filter((g) => g.tickets.every((t) => t.state === 'merged')).map((g) => ({ ...g, tickets: g.tickets.filter((t) => !preMerged.has(t.id)) }));
        const res = await verifyGroupsFinal(c, closed, { deadline, before: () => markVerifying(cls), alive: () => !leaseLost }, verifiedGroups);
        if (res.note) detailNote = [detailNote, res.note].filter(Boolean).join(' · ');
        if (res.outcome) { outcome = res.outcome; detailNote = res.note ?? detailNote; break; }
        if (!leaseLost) saveState({ status: 'running' });
      }

      if (cls.active === 0 && cls.runnable === 0 && cls.pendingGc === 0 && cls.maxNotBefore <= Date.now()) {
        if (maxSeq === lastSeq) {
          if (!quietSince) quietSince = Date.now();
          if (Date.now() - quietSince >= quietNeedMs) {
            // 通关只认合入数等于原始计划总数；停 1 合 1 不得写成 completed。
            outcome = cls.merged === ticketIds.length && cls.dead.size === 0 && cls.gcIssues.length === 0 ? 'completed' : 'partial_parked';
            if (cls.gcIssues.length) detailNote = `gc_attention(${cls.gcIssues.slice(0, 4).join(',')})`;
            break;
          }
        } else { lastSeq = maxSeq; quietSince = Date.now(); }
      } else {
        quietSince = 0;
        if (cls.active === 0 && cls.ciWaiting === 0 && cls.runnable > 0 && cls.maxNotBefore <= Date.now() && maxSeq === lastSeq) {
          unchangedCycles += 1;
          if (unchangedCycles >= Math.max(12, Math.ceil(45_000 / intervalMs))) { outcome = 'stalled'; detailNote = 'no_progress_fuse'; break; }
        } else { unchangedCycles = 0; lastSeq = maxSeq; }
      }
      await new Promise((r) => setTimeout(r, Math.min(intervalMs, Math.max(25, deadline - Date.now()))));
    }

    const finalCls = classifyPlanScope(c, ticketIds, { deadlineMs: deadline, mergeTries });
    const mergedNow = ticketIds.map((id) => finalCls.byId.get(id)).filter((t): t is TicketRecord => Boolean(t && t.state === 'merged' && !preMerged.has(t.id)));
    // 退出时补验尚未收口核验的组（含只合了一部分的组）；单组保持旧消息逐字节不变。
    if (outcome !== 'timeout' && mergedNow.length > 0 && c.cfg.config_meta?.repo_trusted === true) {
      const res = await verifyGroupsFinal(c, finalVerifyGroups(mergedNow), { deadline, before: () => markVerifying(finalCls), alive: () => !leaseLost }, verifiedGroups);
      if (res.note) detailNote = [detailNote, res.note].filter(Boolean).join(' · ');
      if (res.outcome) { outcome = res.outcome; detailNote = res.note ?? detailNote; }
    }

    if (leaseLost) { c.stale = true; outcome = 'stale'; detailNote = 'lease_lost'; process.stderr.write('[hufu] autopilot lease_lost\n'); }
    const total = ticketIds.length, parkedEntries = [...finalCls.dead.entries()].map(([id, r]) => `${id}(${r})`);
    const summary = () => cleanNote(`${outcome.toUpperCase()} · 已合 ${finalCls.merged}/${total}${finalCls.stopped ? ` · 已停 ${finalCls.stopped}` : ''}${parkedEntries.length ? ` · 泊车 ${parkedEntries.slice(0, 6).join(', ')}` : ''}${detailNote ? ` · ${detailNote}` : ''}`, 220);
    let sumLine = summary();
    const dispStats = c.store.db.prepare(`SELECT COUNT(*) AS runs, COALESCE(SUM(input_tokens),0) AS in_tok, COALESCE(SUM(output_tokens),0) AS out_tok FROM dispatches WHERE ticket_id IN (${ticketIds.map(() => '?').join(',')})`).get(...ticketIds) as { runs: number; in_tok: number; out_tok: number };
    const runbookEvents = c.store.recentAudit(1000).filter((e) => ticketIds.includes(e.ticket_id) && e.created_at >= startedAt && (e.event_type === 'runbook_auto' || e.event_type === 'escalation_arbitrate' || e.event_type === 'escalation_arbitrate_result'));
    const candidates = retainPendingRunbookCandidates(carriedCandidates, runbookCandidateRecords(c, ticketIds, startedAt), readRunbookRules());
    const runbookAutoHits = Number((c.store.db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE event_type='runbook_auto' AND created_at>=? AND ticket_id IN (${ticketIds.map(() => '?').join(',')})`).get(startedAt, ...ticketIds) as { n: number | bigint } | undefined)?.n ?? 0);
    if (!leaseLost && !saveState({ status: outcome, merged_count: finalCls.merged, parked_count: finalCls.dead.size, parked_tickets: parkedList(finalCls.dead), stopped_count: finalCls.stopped, chain_waiting: 0, summary: sumLine, runbook_candidates: candidates, runbook_auto_hits: runbookAutoHits })) {
      leaseLost = true; c.stale = true; outcome = 'stale'; detailNote = 'lease_lost'; sumLine = summary(); process.stderr.write('[hufu] autopilot lease_lost\n');
    }
    const reportMd = redactSecrets(redactInlineDiff([
      `# 虎符${terms.autopilot}${terms.report} (${path.basename(c.cwd)})`, `- 结论: **${outcome.toUpperCase()}**`, `- 起止: ${startedAt} → ${new Date().toISOString()}`,
      `- 推进: 已合入 ${finalCls.merged}/${total}（本轮新合 ${mergedNow.length}） · 泊车/受阻 ${finalCls.dead.size} · 已停止 ${finalCls.stopped}`,
      `- 调用账本: 共 ${dispStats.runs} 次派发 · Token 入 ${dispStats.in_tok} / 出 ${dispStats.out_tok}`,
      parkedEntries.length ? `- 泊车明细: ${parkedEntries.join('；')}` : '- 泊车明细: 无', detailNote ? `- 附注: ${detailNote}` : '',
      ...runbookEvents.map((e) => `- ${e.event_type === 'runbook_auto' ? `${terms.runbook}自动处置` : '只读会审仲裁'}: ${e.ticket_id} · ${e.summary}`),
      formatRunbookCandidateSection(candidates, terms.runbook),
    ].filter(Boolean).join('\n') + '\n')).text;
    if (!leaseLost) {
      const tmp = `${reportPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, reportMd, { mode: 0o600 }); fs.renameSync(tmp, reportPath);
    }
    const growth = { runbook_candidates: candidates, runbook_auto_hits: runbookAutoHits };
    const payload = notifyMode === 'verbose'
      ? { event: 'autopilot_done', outcome, merged: finalCls.merged, merged_in_run: mergedNow.length, total, stopped: finalCls.stopped, parked: Object.fromEntries(finalCls.dead), report_path: reportPath, summary: sumLine, ...growth }
      : { event: 'autopilot_done', outcome, merged: finalCls.merged, merged_in_run: mergedNow.length, total, stopped: finalCls.stopped, parked_count: finalCls.dead.size, report_path: reportPath, summary: sumLine, ...growth };
    writeStateMd(c);
    if (notifyMode !== 'quiet' && !jsonOnly) process.stdout.write(`【虎符 · ${terms.autopilot}${terms.report}】${sumLine}\n`);
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return outcome === 'completed' ? 0 : outcome === 'timeout' ? 2 : 1;
  } finally {
    c.stale = true;
    if (hbTimer) clearInterval(hbTimer);
    try { c.store.db.close(); } catch {}
  }
}
