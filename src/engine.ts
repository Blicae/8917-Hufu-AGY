import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { collectFixPass, distillCapsuleDraft } from './capsules.ts';
import { toObs } from './adapter.ts';
import { redactSecrets } from './env.ts';
import { SANDBOX_INIT } from './scorecard.ts';
import { slotPortReq } from './slots.ts';
import { HufuStore } from './store.ts';
import { DEFAULT_ALLOWED_IGNORED_DIRS, isSha40, normalizeFamilyName, type CodingTierMap, type DispatchObservation, type DispatchRecord, type ExecutorSpec, type GcRecord, type ReviewSeverity, type ReviewSeverityInfo, type ReviewTierMap, type RoutingConfig, type RunnerAdapter, type Sha40, type SshHostSpec, type TelemetrySnapshot, type TicketRecord, type TrackerKind, type WorkflowConfig } from './types.ts';
import { DEF_CODE_POOL, DEF_REV_POOL, DEF_ROUTING, EngineRouting, executorFreezeKey, FULL_SUMMARY_MAX, extractReviewBlockers, isReviewSandboxInitFailure, reviewErrorCode, trustedSummaryPath, writeRunFile, type ReviewSiblingHint } from './routing.ts';
import { EngineGates, clipNote, pay, redactAuditText } from './verify-gate.ts';
import { appendInput, answerCard, approveMerge, gcWorktree, GuardrailRuntime, reconcileGuardrailOutcomes, reconcileOnBoot, retryInPlace, stopTicket, type GuardrailRuntimeOptions, type MergeHost } from './engine-merge.ts';
import { errorFingerprint } from './guardrails.ts';

export { executorFreezeKey, familyOf, reviewExecutors, type ReviewSiblingHint } from './routing.ts';

const explicitReviewAsk = (summary?: string, summaryPath?: string | null): boolean => {
  const chunks = [summary ?? ''];
  if (summaryPath) {
    try { if (fs.existsSync(summaryPath)) chunks.push(fs.readFileSync(summaryPath, 'utf8')); } catch { /* 摘要文件不可读则只看回执摘要 */ }
  }
  const text = chunks.join('\n');
  if (/^VERDICT:\s*ASK\s*$/im.test(text)) return true;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const obj = JSON.parse(t) as { verdict?: unknown };
      if (obj?.verdict === 'ask') return true;
    } catch { /* 非 JSON 行 */ }
  }
  return false;
};
const SEV_RANK: Record<Exclude<ReviewSeverity, 'none'>, number> = { P0: 5, BLOCK: 4, P1: 3, P2: 2, SUGGEST: 1 };
const blockerTag = String.raw`(?:\[(?:P[01]|BLOCK)\]|\b(?:P[01]|BLOCK)\b)`;
const enBlocker = String.raw`(?:${blockerTag}|\b(?:blocking|blockers?|critical)\b)`;
const enNegatedBlocker = new RegExp(
  String.raw`\bno[ \t]+${enBlocker}(?:[ \t]*(?:/|\bor\b|\band\b)[ \t]*${enBlocker})*` +
  String.raw`(?:[ \t]+(?:blocking[ \t]+)?(?:issues?|bugs?|defects?|findings?|items?|blockers?)\b)?(?:[ \t]+(?:found|detected|remaining)\b)?`, 'gi',
);
const zhNegatedBlocker = new RegExp(
  String.raw`(?:未发现|未见|没有|不存在|不含|无|非|零)[ \t]*(?:(?:任何|明显|新)的?[ \t]*)?(?:合并[ \t]*)?` +
  String.raw`(?:${blockerTag}(?:[ \t]*[/／、][ \t]*${blockerTag})*(?:[ \t]*(?:级别?)?[ \t]*(?:阻塞|阻断|问题|项)(?:问题|项)?)?|(?:阻塞|阻断)(?:问题|项)?)`, 'gi',
);
/** 从审查摘要提取最高严重级。[P0]/[P1]/[BLOCK] 算阻塞，[P2]/[SUGGEST] 只作建议。不改写 VERDICT。 */
export function extractReviewSeverity(text: string | null | undefined): ReviewSeverityInfo {
  const assertions = String(text ?? '')
    .replace(/（完整审查摘要：[^\r\n]*）[ \t]*(?=\r?$)/gm, '')
    .replace(zhNegatedBlocker, '')
    .replace(enNegatedBlocker, '');
  const re = /\[(P0|P1|P2|BLOCK|SUGGEST)\]/gi;
  let max: ReviewSeverity = 'none', rank = 0, has_blocker = false;
  for (const m of assertions.matchAll(re)) {
    const tag = (m[1] ?? '').toUpperCase() as Exclude<ReviewSeverity, 'none'>;
    if (!(tag in SEV_RANK)) continue;
    if (tag === 'P0' || tag === 'P1' || tag === 'BLOCK') has_blocker = true;
    const r = SEV_RANK[tag];
    if (r > rank) { rank = r; max = tag; }
  }
  return { max_severity: max, has_blocker: has_blocker || /\b(?:P0|P1|BLOCK)\b|阻断|阻塞|必须修/i.test(assertions) };
}

export const REPO_FREEZE_KEY = 'repo_dispatch_frozen';
export function isDispatchFrozen(store: HufuStore): boolean {
  const phase = store.getMetaJson<{ phase?: string }>(REPO_FREEZE_KEY)?.phase;
  return phase === 'cancelling' || phase === 'settled';
}

const DUAL_WORKFLOW: WorkflowConfig = { review_mode: 'dual', review_executors: [], auto_detect_skills: false, enabled_skills: [], extra_instructions: [] };
export interface EngineOpts {
  project?: string; maxStartFails?: number; maxReviewFails?: number; maxHops?: number; allowedIgnored?: string[];
  codingExecutors?: string[]; reviewExecutors?: string[]; families?: Record<string, string>;
  executors?: Record<string, ExecutorSpec>; sshHosts?: Record<string, SshHostSpec>; runner?: { command?: string; hosts?: readonly string[] }; routing?: RoutingConfig; codingTiers?: CodingTierMap; reviewTiers?: ReviewTierMap;
  getTelemetry?: () => TelemetrySnapshot | null; telemetryMode?: 'off' | 'display' | 'gate';
  trackerKind?: TrackerKind; workflow?: WorkflowConfig; starting?: Set<string>; unstarted?: Set<string>; sessionId?: string;
  onQuota429?: (executor: string, host?: string) => void; guardrails?: GuardrailRuntimeOptions;
}

export class HufuEngine {
  project: string; maxStart: number; maxReview: number; maxHops: number;
  allowedIgnored: Set<string>; codingPool: string[]; reviewPool: string[]; families?: Record<string, string>;
  executors?: Record<string, ExecutorSpec>; sshHosts?: Record<string, SshHostSpec>; runner?: { command?: string; hosts?: readonly string[] }; routing: RoutingConfig; codingTiers?: CodingTierMap; reviewTiers?: ReviewTierMap;
  getTelemetry?: () => TelemetrySnapshot | null; telemetryMode: 'off' | 'display' | 'gate';
  trackerKind: TrackerKind; workflow: WorkflowConfig;
  separateHostSlots?: (host: string) => boolean;
  store: HufuStore; private runnerAdapter!: RunnerAdapter; private readonly portAdapters = new WeakSet<RunnerAdapter>(); readonly starting: Set<string>; readonly unstarted: Set<string>; policyKey: string; deadlineMs?: number; onQuota429?: (executor: string, host?: string) => void; private seq = 0; private readonly gates: EngineGates; private readonly routes: EngineRouting; readonly guardrails: GuardrailRuntime;
  get adapter(): RunnerAdapter { return this.runnerAdapter; }
  set adapter(adapter: RunnerAdapter) {
    if (!this.portAdapters.has(adapter)) {
      // 最后一道派发守卫随适配器重载一起安装，覆盖准备过程中发生的全停。
      if (typeof adapter.start === 'function') {
        const start = adapter.start.bind(adapter);
        adapter.start = async (req) => {
          if (isDispatchFrozen(this.store)) throw new Error('repo_frozen');
          return start({ ...req, ...slotPortReq(this.store, req.ticket_id) });
        };
      }
      this.guardrails.wrapVerifyPatch(adapter, this.store);
      this.portAdapters.add(adapter);
    }
    this.runnerAdapter = adapter;
  }
  constructor(store: HufuStore, adapter: RunnerAdapter, opts: EngineOpts = {}) {
    this.store = store; this.project = opts.project ?? '';
    this.guardrails = new GuardrailRuntime(this.project, opts.guardrails);
    this.adapter = adapter;
    this.maxStart = Math.max(1, Math.min(opts.maxStartFails ?? 3, 3));
    this.maxReview = Math.max(1, Math.min(opts.maxReviewFails ?? 2, 2));
    this.maxHops = Math.max(1, Math.min(opts.maxHops ?? 8, 8));
    this.allowedIgnored = new Set(opts.allowedIgnored ?? DEFAULT_ALLOWED_IGNORED_DIRS);
    this.codingPool = opts.codingExecutors?.length ? opts.codingExecutors : [...DEF_CODE_POOL];
    this.reviewPool = opts.reviewExecutors?.length ? opts.reviewExecutors : opts.workflow?.review_executors?.length ? opts.workflow.review_executors : [...DEF_REV_POOL];
    this.families = opts.families;
    this.executors = opts.executors;
    this.sshHosts = opts.sshHosts;
    this.runner = opts.runner;
    this.routing = opts.routing ?? DEF_ROUTING;
    this.codingTiers = opts.codingTiers; this.reviewTiers = opts.reviewTiers;
    this.getTelemetry = opts.getTelemetry;
    this.telemetryMode = opts.telemetryMode ?? 'gate';
    this.trackerKind = opts.trackerKind ?? 'auto';
    this.workflow = { ...DUAL_WORKFLOW, ...opts.workflow, review_mode: opts.workflow?.review_mode ?? 'dual' };
    this.starting = opts.starting ?? new Set<string>();
    this.unstarted = opts.unstarted ?? new Set<string>();
    this.policyKey = opts.sessionId ? `session_policy:${opts.sessionId}` : 'session_policy';
    this.onQuota429 = opts.onQuota429;
    const audit = this.audit.bind(this);
    this.gates = new EngineGates(this, audit);
    this.routes = new EngineRouting(this, this.gates, audit, this.cancelDispatch.bind(this), () => ++this.seq);
  }
  /** 合入审批与终态收尾搬到 `engine-merge.ts`，这里只交出绑定闭包的窄切面，私有成员不外露。 */
  private mergeHost(): MergeHost {
    const { store, adapter, gates, project, deadlineMs } = this;
    return {
      project, store, adapter, gates, deadlineMs, audit: this.audit.bind(this), cancelDispatch: this.cancelDispatch.bind(this), ingest: this.ingest.bind(this),
      lockUncertainById: this.lockUncertainById.bind(this), maybeReady: this.maybeReady.bind(this), noteLivenessUnknown: this.noteLivenessUnknown.bind(this),
      acquireStopIntent: this.acquireStopIntent.bind(this), releaseStopIntent: this.releaseStopIntent.bind(this),
    };
  }
  private ticketDirName(id: string): { dir: string; oldSan: string } {
    const sha8 = crypto.createHash('sha256').update(id).digest('hex').slice(0, 8);
    const cleaned = id.replace(/[^A-Za-z0-9._-]/g, '').replace(/^[^A-Za-z0-9]+/, '').replace(/[._-]+$/, '');
    const prefix = (cleaned || 'ticket').slice(0, 48);
    const oldSan = id.replace(/[^a-zA-Z0-9._-]/g, '_');
    return { dir: `${prefix}_${sha8}`, oldSan };
  }
  private hasUniqueLegacyPromptOwner(oldSan: string): boolean {
    if (!oldSan) return false;
    let count = 0;
    for (const tk of this.store.listTickets()) {
      if (tk.id.replace(/[^a-zA-Z0-9._-]/g, '_') === oldSan) {
        count += 1;
        if (count > 1) return false;
      }
    }
    return true;
  }
  private nextPromptPath(id: string): string {
    return path.join(this.store.dbDir, 'tickets', 'v2', this.ticketDirName(id).dir, 'prompt.md');
  }
  ticketPromptPath(id: string): string {
    const { dir, oldSan } = this.ticketDirName(id);
    const next = this.nextPromptPath(id);
    if (fs.existsSync(next)) return next;
    const flatHashed = path.join(this.store.dbDir, 'tickets', dir, 'prompt.md');
    if (fs.existsSync(flatHashed)) return flatHashed;
    const old = path.join(this.store.dbDir, 'tickets', oldSan, 'prompt.md');
    if (old !== flatHashed && fs.existsSync(old) && this.hasUniqueLegacyPromptOwner(oldSan)) return old;
    return next;
  }
  savePrompt(id: string, text: string): string { return writeRunFile(this.nextPromptPath(id), text); }
  savePromptExclusive(id: string, text: string, lockAtMs?: number): { path: string; created: boolean } {
    const file = this.nextPromptPath(id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' });
      return { path: file, created: true };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (this.store.getTicket(id)) throw new Error('duplicate_ticket');
      if (lockAtMs != null) {
        try { if (fs.statSync(file).mtimeMs >= lockAtMs - 5_000) throw new Error('duplicate_ticket'); } catch (stErr) {
          if ((stErr as Error).message === 'duplicate_ticket') throw stErr;
        }
      }
      fs.writeFileSync(file, text, 'utf8');
      return { path: file, created: false };
    }
  }
  fail(t: TicketRecord, reason: string): { ok: false; reason: string } {
    t.state = 'failed'; this.store.tx(() => { this.store.saveTicket(t); this.audit(t.id, 'fuse', reason); }); return { ok: false, reason };
  }
  async kick(id: string, executor?: string, maxHostInFlight?: number | null): Promise<{ ok: boolean; reason?: string; dispatch_id?: string }> {
    return this.routes.kick(id, executor, maxHostInFlight);
  }
  selectReviewers(author: string | ReadonlySet<string> | null | undefined, includeFrozen = false, host?: string, tags?: string[], ignoreTelemetry = false): string[] {
    return this.routes.selectReviewers(author, includeFrozen, host, tags, ignoreTelemetry);
  }
  selectEscalationExpert(t: TicketRecord): string | undefined { return this.routes.selectEscalationExpert(t); }
  async beginReviews(id: string, maxParallel?: number, maxHostInFlight?: number | null, siblings?: readonly ReviewSiblingHint[]): Promise<{ ok: boolean; reason?: string; executors?: string[] }> {
    return this.routes.beginReviews(id, maxParallel, maxHostInFlight, siblings);
  }
  async continueReviewRound(id: string, maxParallel = 1, maxHostInFlight?: number | null, siblings?: readonly ReviewSiblingHint[]): Promise<{ ok: boolean; reason?: string; executors?: string[]; startedCount: number }> {
    return this.routes.continueReviewRound(id, maxParallel, maxHostInFlight, siblings);
  }
  isStopIntentLive(id: string): boolean { return this.store.isStopIntentLive(id); }
  private acquireStopIntent(id: string, owner: string): void {
    this.store.setMetaJson(this.store.stopIntentKey(id), { owner, pid: process.pid, expires_at: Date.now() + 120_000 });
  }
  private releaseStopIntent(id: string, owner: string): void {
    this.store.releaseMetaLock(this.store.stopIntentKey(id), owner);
  }
  private ledgerRich(obs?: DispatchObservation): boolean {
    if (!obs) return false;
    const ok = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    return ok(obs.worker_duration_ms) || ok(obs.duration_ms) || ok(obs.usage?.input_tokens) || ok(obs.usage?.output_tokens) || ok(obs.usage?.cache_read_tokens);
  }
  private preferLedger(primary?: DispatchObservation, fallback?: DispatchObservation): DispatchObservation | undefined {
    if (this.ledgerRich(primary)) return primary;
    if (this.ledgerRich(fallback)) return fallback;
    return primary ?? fallback;
  }
  private async cancelDispatch(s: { dispatch_id: string; host: string; receipt_path: string }): Promise<boolean> {
    const prior = this.readReceiptObs(s.dispatch_id, s.receipt_path);
    const ledgerOf = (obs?: DispatchObservation) => {
      const d0 = this.store.dispatch(s.dispatch_id);
      return d0 ? this.obsLedger(d0, obs) : undefined;
    };
    if (this.unstarted.delete(s.dispatch_id)) {
      const ledger = ledgerOf(prior);
      this.store.tx(() => this.store.finishDispatch(s.dispatch_id, 'cancelled', null, 0, null, ledger));
      return true;
    }
    const c = await this.adapter.cancel(s.dispatch_id, s.host, s.receipt_path).catch(() => ({ remote: 'unknown' as const }));
    let after = this.readReceiptObs(s.dispatch_id, s.receipt_path) ?? prior;
    if (!this.ledgerRich(after)) {
      const harvested = await this.adapter.status(s.dispatch_id, s.host, s.receipt_path).catch(() => undefined);
      const disk = this.readReceiptObs(s.dispatch_id, s.receipt_path);
      after = this.preferLedger(disk, this.preferLedger(harvested, after));
    }
    after = this.preferLedger(after, prior);
    if (c.remote === 'dead') {
      const ledger = ledgerOf(after);
      this.store.tx(() => this.store.finishDispatch(s.dispatch_id, 'cancelled', null, 0, null, ledger));
      return true;
    }
    const settled = this.store.tx(() => {
      const curD = this.store.dispatch(s.dispatch_id);
      return Boolean(curD?.finished_at && curD.state !== 'unknown');
    });
    if (settled) return true;
    this.lockUncertainById(s.dispatch_id, null, 'CANCEL_UNKNOWN', after);
    return false;
  }
  private roundQuotaFrozen(id: string, rev: number, roundHandle: string): boolean {
    return Boolean(roundHandle && this.store.db.prepare(`SELECT 1 FROM dispatches WHERE ticket_id=? AND revision=? AND role='review' AND remote_handle=? AND state='quota' LIMIT 1`).get(id, rev, roundHandle));
  }
  /** 审查若弄脏工作树则作废；退出审查态时收拢同轮在飞兄弟 review。 */
  async submitReview(id: string, executor: string, verdict: 'pass' | 'fail' | 'ask', head: string, dispatchId?: string, note?: string, ledger?: { duration_ms?: number | null; input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null }, verdictInvalid = false, summaryPath?: string | null): Promise<{ ok: boolean; voided?: boolean }> {
    const t = this.store.getTicket(id);
    const revFam = t ? this.routes.fam(executor, t.host) : '';
    if (!t || t.state !== 'reviewing' || t.head_sha !== head || !revFam || this.routes.implAuthorFamilies(t).has(revFam)) return { ok: false };
    const rev = t.revision, roundHandle = String(this.store.lastPayload(id, 'review_bound')?.round_handle ?? head);
    const insp = await this.adapter.inspectWorktree(t.host, t.worktree), dirty = !insp.clean || insp.head_sha !== head;
    let siblings: Array<{ dispatch_id: string; host: string; receipt_path: string }> = [], superseded = false, failsBefore = 0, escalationExecutor = '';
    // 摘要文件只认本次派发运行目录内的 review-summary.md（解析软链后仍在目录内），读文件放在事务外。
    const feedback = verdict === 'fail' ? extractReviewBlockers(note ?? head.slice(0, 8), trustedSummaryPath(summaryPath, dispatchId ? this.store.dispatch(dispatchId)?.receipt_path : null)) : '';
    const capDiff = verdict === 'fail' && t.review_fails + 1 >= this.maxReview ? this.routes.reviewCapDiffStat(t) : '';
    const matched = this.store.tx(() => {
      const cur = this.store.getTicket(id);
      if (!cur || cur.revision !== rev || cur.state !== 'reviewing' || cur.head_sha !== head) return false;
      const row = dispatchId
        ? this.store.db.prepare(`SELECT dispatch_id FROM dispatches WHERE dispatch_id=? AND ticket_id=? AND executor=? AND revision=? AND role='review' AND remote_handle=? AND finished_at IS NULL`).get(dispatchId, id, executor, rev, roundHandle) as { dispatch_id: string } | undefined
        : this.store.db.prepare(`SELECT dispatch_id FROM dispatches WHERE ticket_id=? AND executor=? AND revision=? AND role='review' AND remote_handle=? AND finished_at IS NULL`).get(id, executor, rev, roundHandle) as { dispatch_id: string } | undefined;
      if (!row) return false;
      if (this.roundQuotaFrozen(id, rev, roundHandle)) { this.store.finishDispatch(row.dispatch_id, 'cancelled', 'QUOTA_FREEZE_SIBLING', 0, null, ledger); superseded = true; return false; }
      if (!this.store.finishDispatch(row.dispatch_id, dirty ? 'void' : verdict, dirty ? 'DIRTY' : null, 0, null, ledger)) return false;
      if (dirty || verdict === 'fail' || verdict === 'ask') {
        siblings = this.store.db.prepare(`SELECT dispatch_id, host, receipt_path FROM dispatches WHERE ticket_id=? AND revision=? AND role='review' AND remote_handle=? AND dispatch_id!=? AND finished_at IS NULL`).all(id, rev, roundHandle, row.dispatch_id) as unknown as typeof siblings;
      }
      if (dirty) { cur.state = 'queued'; this.store.saveTicket(cur); this.audit(id, 'review_void', executor, row.dispatch_id, { head }); return true; }
      failsBefore = cur.review_fails;
      const fullRevNote = verdict === 'fail' ? redactAuditText(feedback).replace(/\s+/g, ' ').trim().slice(0, FULL_SUMMARY_MAX) : '';
      const sev = extractReviewSeverity(verdict === 'fail' ? feedback : note);
      this.audit(id, 'review_verdict', `${executor}:${verdict}`, row.dispatch_id, pay({ head, family: this.routes.fam(executor, cur.host), verdict_invalid: verdictInvalid === true, max_severity: sev.max_severity, has_blocker: sev.has_blocker, ...(fullRevNote ? { full_summary: fullRevNote } : {}), ...(verdict === 'fail' ? { error_fingerprint: errorFingerprint(feedback) } : {}) }, note));
      if (verdict === 'fail') {
        const arr = JSON.parse(cur.pending_input_json || '[]') as string[];
        arr.push(`review_fail:${executor}:${feedback}`);
        cur.pending_input_json = JSON.stringify(arr);
        cur.review_fails += 1;
        if (cur.review_fails >= this.maxReview) {
          escalationExecutor = this.routes.reviewCap(cur, executor, capDiff) ?? '';
        } else {
          cur.state = 'queued';
        }
        this.store.saveTicket(cur);
      } else if (verdict === 'ask') { cur.state = 'waiting_human'; this.store.saveTicket(cur); this.store.putCard({ id: `card:${row.dispatch_id}`, ticket_id: id, expected_revision: rev, kind: 'ask', title: `review ask (${executor})`, body: note || head, options_json: null, decision: null, decided_at: null }); }
      return true;
    });
    if (superseded) return { ok: false, voided: true };
    if (!matched) return { ok: false };
    for (const s of siblings) await this.cancelDispatch(s);
    if (escalationExecutor.startsWith('arbitrate:')) await this.routes.arbitrate(id);
    else if (escalationExecutor) await this.kick(id, escalationExecutor);
    // 返修后首次过审（review_fails > 0 后 PASS）：事务已提交，此处同步落盘候选兵书残页草稿；失败只吞不影响主链路。
    if (!dirty && verdict === 'pass' && failsBefore > 0) { try { distillCapsuleDraft(collectFixPass(this.store.db, { id, revision: rev, title: t.title, tags: this.routes.ticketTags(t), repo_id: this.project, worktree: t.worktree })); } catch { /* 蒸馏失败不影响主链路 */ } }
    if (!dirty && verdict === 'pass') await this.maybeReady(id, head, rev, roundHandle);
    return { ok: !dirty, voided: dirty };
  }
  async maybeReady(id: string, head: string, rev: number, roundHandle: string): Promise<void> {
    const t = this.store.getTicket(id);
    if (!t || t.state !== 'reviewing' || t.head_sha !== head || t.revision !== rev) return;
    const bound = this.store.lastPayload(id, 'review_bound');
    const need = bound?.round_handle === roundHandle && Array.isArray(bound.executors) ? (bound.executors as string[]) : this.selectReviewers(t.author_family, false, t.host, this.routes.ticketTags(t));
    if (!need.length) return;
    const authorFam = this.routes.normAuthorFam(t.author_family, t.host);
    const rows = this.store.db.prepare(`SELECT dispatch_id, executor, family, state FROM dispatches WHERE ticket_id=? AND role='review' AND revision=? AND remote_handle=?`).all(id, rev, roundHandle) as unknown as { dispatch_id: string; executor: string; family: string; state: string }[];
    const passedFams = new Set<string>();
    const allPass = need.every((e) => {
      const hit = rows.find((r) => {
        if (r.executor !== e || r.state !== 'pass') return false;
        const rf = this.routes.normAuthorFam(r.family, t.host) || this.routes.fam(r.executor, t.host);
        return Boolean(rf && authorFam && rf !== authorFam);
      });
      if (!hit) return false;
      passedFams.add(this.routes.normAuthorFam(hit.family, t.host) || this.routes.fam(hit.executor, t.host));
      return true;
    });
    if (!allPass || passedFams.size < need.length) return;
    const insp = await this.adapter.inspectWorktree(t.host, t.worktree);
    let passed: Array<{ dispatch_id: string }> = [];
    this.store.tx(() => {
      const cur = this.store.getTicket(id);
      if (!cur || cur.revision !== rev || cur.state !== 'reviewing' || cur.head_sha !== head) return;
      if (!insp.clean || insp.head_sha !== head) { cur.state = 'queued'; this.store.saveTicket(cur); this.audit(id, 'review_void', 'post_pass_dirty'); return; }
      cur.state = 'ready_to_merge'; cur.reviewed_sha = head; cur.head_sha = head; this.store.saveTicket(cur); this.audit(id, 'ready', head);
      passed = rows.filter((r) => r.state === 'pass');
    });
    // 事务外回写护栏结局：整票过审这一次定账——过审提交上的 advise 记误报，本 revision 内被 FAIL 证实并已返修的旧提交记止损。
    for (const r of passed) this.guardrails.recordReview(this.store, id, r.dispatch_id, 'pass');
    if (passed.length) for (const f of this.store.db.prepare(`SELECT dispatch_id FROM dispatches WHERE ticket_id=? AND role='review' AND revision=? AND state='fail'`).all(id, rev) as Array<{ dispatch_id: string }>) this.guardrails.recordReview(this.store, id, f.dispatch_id, 'fail', head);
  }
  private audit(ticketId: string, event: string, summary: string, dispatchId: string | null = null, payload: unknown = {}): void {
    const safeSummary = redactAuditText(String(summary ?? ''));
    let body: unknown = payload;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const src = payload as Record<string, unknown>;
      const next: Record<string, unknown> = { ...src };
      for (const key of ['summary', 'full_summary', 'text', 'reason'] as const) {
        if (typeof next[key] === 'string') next[key] = redactAuditText(next[key]);
      }
      if (event === 'review_verdict') next.verdict_invalid = next.verdict_invalid === true;
      body = next;
    } else if (event === 'review_verdict') body = { verdict_invalid: false };
    this.store.audit(ticketId, event, safeSummary, dispatchId, body);
  }
  private obsLedger(d: DispatchRecord, obs?: DispatchObservation) {
    const startMs = Date.parse(d.created_at);
    const wall = Number.isFinite(startMs) ? Math.max(0, Date.now() - startMs) : null;
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
    const duration_ms = num(obs?.worker_duration_ms) ?? num(obs?.duration_ms) ?? wall;
    return { duration_ms, input_tokens: num(obs?.usage?.input_tokens), output_tokens: num(obs?.usage?.output_tokens), cache_read_tokens: num(obs?.usage?.cache_read_tokens) };
  }
  private readReceiptObs(dispatchId: string, receiptPath: string): DispatchObservation | undefined {
    try {
      if (!receiptPath || !fs.existsSync(receiptPath)) return undefined;
      return toObs(dispatchId, JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as unknown, 'dead');
    } catch { return undefined; }
  }
  async ingest(obs: DispatchObservation): Promise<void> {
    const d0 = this.store.dispatch(obs.dispatch_id);
    if (!d0 || d0.finished_at) return;
    const ledger = this.obsLedger(d0, obs);
    if (obs.model_version || obs.thinking || obs.head_sha) {
      this.store.patchDispatchMeta(d0.dispatch_id, { model_version: obs.model_version ?? null, thinking: obs.thinking ?? null, head_sha: obs.head_sha ?? null });
    }
    if (obs.remote === 'alive') {
      if (obs.activity) this.store.updateDispatchActivity(d0.dispatch_id, obs.activity);
      this.store.tx(() => {
        const d = this.store.dispatch(obs.dispatch_id), t = d ? this.store.getTicket(d.ticket_id) : undefined;
        if (!d || d.finished_at || !t || t.revision !== d.revision || this.isStopIntentLive(t.id) || t.state === 'stopped' || t.state === 'cancel_uncertain') return;
        if (obs.kind === 'ask' && obs.ask) {
          if (d.role === 'review' && this.roundQuotaFrozen(t.id, d.revision, d.remote_handle ?? '')) return;
          const cardId = `card:${d.dispatch_id}`;
          const seen = this.store.db.prepare(`SELECT 1 FROM cards WHERE id=?`).get(cardId);
          if (!seen) {
            t.state = 'waiting_human'; this.store.saveTicket(t);
            this.store.putCard({ id: cardId, ticket_id: t.id, expected_revision: t.revision, kind: 'ask', title: obs.ask.title, body: obs.ask.text, options_json: obs.ask.options ? JSON.stringify(obs.ask.options) : null, decision: null, decided_at: null });
            this.audit(t.id, 'ask', 'ask', d.dispatch_id, pay({ dispatch_id: d.dispatch_id }, obs.summary));
          }
          return;
        }
        if (t.state === 'launching') { t.state = 'running'; this.store.saveTicket(t); }
        this.audit(t.id, 'alive', d.dispatch_id, d.dispatch_id);
      });
      return;
    }
    if (obs.remote === 'unknown') { this.lockUncertainById(obs.dispatch_id, obs.exit_code ?? null, obs.error_code ?? 'CANCEL_UNKNOWN', obs); return; }
    if (d0.role === 'review') {
      const stopAborted = this.store.tx(() => {
        const d = this.store.dispatch(obs.dispatch_id), t = d ? this.store.getTicket(d.ticket_id) : undefined;
        if (!d || d.finished_at || !t) return true;
        if (this.isStopIntentLive(t.id) || t.state === 'stopped' || t.state === 'cancel_uncertain') {
          this.store.finishDispatch(d.dispatch_id, 'cancelled', null, obs.exit_code ?? 0, null, ledger);
          return true;
        }
        return false;
      });
      if (stopAborted) return;
    }
    if (d0.role === 'review' && obs.review && !obs.error_code && obs.kind !== 'error' && (obs.exit_code == null || obs.exit_code === 0)) {
      const rawObsFam = typeof obs.review.family === 'string' ? obs.review.family.trim() : '';
      const obsFam = rawObsFam ? (normalizeFamilyName(rawObsFam) || rawObsFam.toLowerCase()) : '';
      const expFam = this.routes.fam(d0.executor, d0.host);
      if (!obsFam || !expFam || obsFam !== expFam) { await this.finishStuckReview(d0.dispatch_id, 'family_mismatch', obs); return; }
      const verdictInvalid = typeof obs.review.verdict_invalid === 'boolean'
        ? obs.review.verdict_invalid
        : (obs.review.verdict === 'ask' && !explicitReviewAsk(obs.summary, trustedSummaryPath(obs.review.summary_path, d0.receipt_path)));
      // 沙箱初始化故障导致的异常 ASK：有合格备选就原地顺延；没有就按审查异常挂 review_stuck 卡，不进普通问询卡。
      if (obs.review.verdict === 'ask' && isReviewSandboxInitFailure(obs)) {
        if (await this.routes.reviewFallback(d0.dispatch_id, obs, ledger)) return;
        await this.finishStuckReview(d0.dispatch_id, SANDBOX_INIT, obs);
        return;
      }
      const ok = await this.submitReview(d0.ticket_id, d0.executor, obs.review.verdict, obs.review.head_sha, d0.dispatch_id, obs.summary, ledger, verdictInvalid, obs.review.summary_path);
      if (!ok.ok && !ok.voided) await this.finishStuckReview(d0.dispatch_id, 'review_mismatch', obs);
      return;
    }
    if (d0.role === 'review' && obs.error_code === 'QUOTA_FREEZE') {
      const until = this.freezeUntil(obs.retry_after_sec);
      let effUntil = until;
      let siblings: Array<{ dispatch_id: string; host: string; receipt_path: string }> = [];
      let recorded = false;
      this.store.tx(() => {
        const d = this.store.dispatch(d0.dispatch_id), cur = d ? this.store.getTicket(d.ticket_id) : undefined;
        if (!d || d.finished_at || !this.store.finishDispatch(d.dispatch_id, 'quota', 'QUOTA_FREEZE', obs.exit_code ?? null, until, ledger)) return;
        effUntil = this.recordFreeze(d.executor, until, obs.summary, d.host);
        recorded = true;
        if (cur && cur.state === 'reviewing' && cur.revision === d.revision) {
          siblings = this.store.db.prepare(`SELECT dispatch_id, host, receipt_path FROM dispatches WHERE ticket_id=? AND revision=? AND role='review' AND remote_handle=? AND dispatch_id!=? AND finished_at IS NULL`).all(cur.id, cur.revision, d.remote_handle ?? '', d.dispatch_id) as unknown as typeof siblings;
        }
      });
      if (!recorded) return;
      this.onQuota429?.(d0.executor, d0.host);
      const frozenRh = d0.remote_handle ?? '';
      for (const s of siblings) await this.cancelDispatch(s);
      this.store.tx(() => {
        const cur = this.store.getTicket(d0.ticket_id);
        const curRh = String(this.store.lastPayload(d0.ticket_id, 'review_bound')?.round_handle ?? '');
        const hasOpen = this.store.db.prepare(`SELECT 1 FROM dispatches WHERE ticket_id=? AND revision=? AND role='review' AND remote_handle=? AND finished_at IS NULL LIMIT 1`).get(d0.ticket_id, d0.revision, curRh);
        if (cur && cur.revision === d0.revision && cur.state === 'reviewing' && (!frozenRh || curRh === frozenRh) && !hasOpen) {
          cur.state = 'queued'; this.store.saveTicket(cur);
          this.audit(cur.id, 'quota_freeze', d0.executor, d0.dispatch_id, pay({ executor: d0.executor, until: effUntil, role: 'review' }, obs.summary));
        }
      });
      return;
    }
    if (d0.role === 'review') { await this.finishStuckReview(d0.dispatch_id, reviewErrorCode(obs), obs); return; }
    let quotaExecutor: string | undefined;
    const scopeAfter: { id?: string; head: string | null } = { head: null };
    this.store.tx(() => {
      const d = this.store.dispatch(obs.dispatch_id), t = d ? this.store.getTicket(d.ticket_id) : undefined;
      if (!d || d.finished_at || !t) return;
      if (this.isStopIntentLive(t.id) || t.state === 'stopped' || t.state === 'cancel_uncertain') { this.store.finishDispatch(d.dispatch_id, 'cancelled', null, obs.exit_code ?? 0, null, ledger); return; }
      const stale = t.revision !== d.revision;
      if (obs.error_code === 'QUOTA_FREEZE') {
        const until = this.freezeUntil(obs.retry_after_sec);
        if (this.store.finishDispatch(d.dispatch_id, 'quota', 'QUOTA_FREEZE', obs.exit_code ?? null, until, ledger)) {
          const effUntil = this.recordFreeze(d.executor, until, obs.summary, d.host);
          if (!stale || t.state === 'launching' || t.state === 'running') { t.state = 'queued'; this.store.saveTicket(t); }
          this.audit(t.id, 'quota_freeze', d.executor, d.dispatch_id, pay({ executor: d.executor, until: effUntil }, obs.summary));
          quotaExecutor = d.executor;
        }
        return;
      }
      if (obs.kind === 'ask' && obs.ask) {
        if (this.store.finishDispatch(d.dispatch_id, 'ask', null, obs.exit_code ?? 0, null, ledger)) {
          if (!stale) { t.state = 'waiting_human'; this.store.saveTicket(t); this.store.putCard({ id: `card:${d.dispatch_id}`, ticket_id: t.id, expected_revision: t.revision, kind: 'ask', title: obs.ask.title, body: obs.ask.text, options_json: obs.ask.options ? JSON.stringify(obs.ask.options) : null, decision: null, decided_at: null }); this.audit(t.id, 'ask', 'ask', d.dispatch_id, pay({}, obs.summary)); }
          else if (t.state === 'launching' || t.state === 'running') { t.state = 'queued'; this.store.saveTicket(t); }
        }
        return;
      }
      if (obs.error_code || obs.kind === 'error' || (obs.exit_code != null && obs.exit_code !== 0)) {
        if (this.store.finishDispatch(d.dispatch_id, 'error', obs.error_code ?? null, obs.exit_code ?? 1, null, ledger)) {
          if (!stale) { t.start_fails += 1; t.state = t.start_fails >= this.maxStart ? 'failed' : 'queued'; } else if (t.state === 'launching' || t.state === 'running') t.state = 'queued';
          this.store.saveTicket(t); this.audit(t.id, 'start_fail', String(t.start_fails), d.dispatch_id, pay({}, obs.summary));
        }
        return;
      }
      if (this.store.finishDispatch(d.dispatch_id, 'done', null, obs.exit_code ?? 0, null, ledger)) {
        const fk = executorFreezeKey(d.executor, d.host);
        const fr = this.store.getMetaJson<{ since?: unknown }>(fk);
        if (!fr?.since || (typeof fr.since === 'string' && Date.parse(fr.since) < Date.parse(d.created_at))) {
          this.store.db.prepare(`DELETE FROM meta WHERE key=?`).run(fk);
        }
        if (!stale) {
          t.hops += 1; t.pending_input_json = '[]'; t.state = 'queued';
          scopeAfter.id = t.id;
          scopeAfter.head = isSha40(obs.head_sha) ? obs.head_sha : (isSha40(t.head_sha) ? t.head_sha : null);
        } else if (t.state === 'launching' || t.state === 'running') t.state = 'queued';
        const fullSum = typeof obs.summary === 'string' ? redactAuditText(obs.summary).replace(/\s+/g, ' ').trim().slice(0, FULL_SUMMARY_MAX) : '';
        this.store.saveTicket(t); this.audit(t.id, 'impl_done', String(t.hops), d.dispatch_id, pay({ ...(obs.head_sha ? { head_sha: obs.head_sha } : {}), ...(fullSum ? { full_summary: fullSum } : {}) }, obs.summary));
      }
    });
    if (quotaExecutor) this.onQuota429?.(quotaExecutor, d0.host);
    if (scopeAfter.id) this.gates.guardScopeAfterImpl(scopeAfter.id, scopeAfter.head);
  }
  private freezeUntil(retryAfterSec?: number): string {
    const rawSec = Number(retryAfterSec);
    const sec = Number.isFinite(rawSec) && rawSec > 0 ? Math.min(Math.ceil(rawSec), 8 * 86400) : 300;
    return new Date(Date.now() + sec * 1000).toISOString();
  }
  private recordFreeze(executor: string, until: string, summary?: string, host?: string): string {
    const fk = executorFreezeKey(executor, host);
    const prev = this.store.getMetaJson<{ until?: unknown; reason?: unknown }>(fk);
    const prevMs = typeof prev?.until === 'string' ? Date.parse(prev.until) : NaN, nextMs = Date.parse(until);
    const keepPrev = Number.isFinite(prevMs) && Number.isFinite(nextMs) && prevMs > nextMs;
    const effUntil = keepPrev ? String(prev!.until) : until;
    const reason = keepPrev && typeof prev?.reason === 'string' && prev.reason ? prev.reason : (clipNote(summary) ?? 'QUOTA_FREEZE');
    this.store.setMetaJson(fk, { until: effUntil, since: this.store.now(), reason });
    return effUntil;
  }
  private reviewStuckCardId(ticketId: string, rev: number): string {
    return `card:${ticketId}:review_stuck:${rev}`;
  }
  private putReviewStuckCard(t: TicketRecord, err: string, dispatchId: string, rev = t.revision): void {
    const cardId = this.reviewStuckCardId(t.id, rev);
    if (this.store.db.prepare(`SELECT 1 FROM cards WHERE id=?`).get(cardId)) return;
    const body = this.routes.takeoverCardBody(t, `审查异常：${err}`, 'retry_review 重试审查；stop 终止。');
    this.store.putCard({
      id: cardId, ticket_id: t.id, expected_revision: rev, kind: 'ask', title: '审查异常，请裁决', body,
      options_json: JSON.stringify(['retry_review', 'stop']), decision: null, decided_at: null,
    });
    this.audit(t.id, 'review_error', err, dispatchId);
  }
  private sealStuckReview(t: TicketRecord, err: string, dispatchId: string): void {
    if (t.state !== 'reviewing') return;
    t.state = 'waiting_human';
    this.store.saveTicket(t);
    this.putReviewStuckCard(t, err, dispatchId);
  }
  async finishStuckReview(dispatchId: string, err: string, obs?: DispatchObservation): Promise<void> {
    const d0 = this.store.dispatch(dispatchId);
    const ledger = d0 ? this.obsLedger(d0, obs) : undefined;
    if (obs && await this.routes.reviewFallback(dispatchId, obs, ledger)) return;
    const plan = this.store.tx(() => {
      const d = this.store.dispatch(dispatchId), t = d ? this.store.getTicket(d.ticket_id) : undefined;
      const none = { siblings: [] as Array<{ dispatch_id: string; host: string; receipt_path: string }>, ticketId: '', rev: 0, armed: false };
      if (!d || d.finished_at) return none;
      if (d.role === 'review' && this.roundQuotaFrozen(d.ticket_id, d.revision, d.remote_handle ?? '')) {
        this.store.finishDispatch(dispatchId, 'cancelled', 'QUOTA_FREEZE_SIBLING', 0, null, ledger);
        return none;
      }
      if (!this.store.finishDispatch(dispatchId, 'error', err, 1, null, ledger) || !t || t.state !== 'reviewing' || t.revision !== d.revision) return none;
      const handle = d.remote_handle;
      const siblings = d.role === 'review'
        ? this.store.db.prepare(`SELECT dispatch_id, host, receipt_path FROM dispatches WHERE ticket_id=? AND revision=? AND role='review' AND dispatch_id!=? AND finished_at IS NULL AND ((? IS NOT NULL AND remote_handle=?) OR (? IS NULL AND remote_handle IS NULL))`).all(d.ticket_id, d.revision, d.dispatch_id, handle, handle, handle) as Array<{ dispatch_id: string; host: string; receipt_path: string }>
        : [];
      // 裁决卡必须和本次收口在同一事务里落库，取消兄弟在事务外 await。否则轮询看见进程退出会按通用失败重新排队，retry_review / stop 补不回来。
      this.sealStuckReview(t, err, dispatchId);
      return { siblings, ticketId: t.id, rev: t.revision, armed: true };
    });
    for (const s of plan.siblings) await this.cancelDispatch(s);
    if (!plan.armed) return;
    this.store.tx(() => {
      const t = this.store.getTicket(plan.ticketId);
      if (!t || t.revision !== plan.rev) return;
      if (this.store.db.prepare(`SELECT 1 FROM cards WHERE id=?`).get(this.reviewStuckCardId(t.id, plan.rev))) return;
      if (t.state === 'reviewing') { this.sealStuckReview(t, err, dispatchId); return; }
      if (t.state === 'waiting_human' || t.state === 'cancel_uncertain') this.putReviewStuckCard(t, err, dispatchId, plan.rev);
    });
  }
  async reconcileOnBoot(scope?: ReadonlySet<string>): Promise<void> { await reconcileOnBoot(this.mergeHost(), scope); }
  settleGuardrailOutcomes(ticketIds?: readonly string[]): void { reconcileGuardrailOutcomes(this.store, this.guardrails, ticketIds); }
  /** status 观测到 unknown 时只留痕，不结束在飞 dispatch，等下一次观测。 */
  noteLivenessUnknown(d: DispatchRecord, obs?: DispatchObservation): void {
    this.store.tx(() => {
      const cur = this.store.dispatch(d.dispatch_id);
      if (!cur || cur.finished_at) return;
      this.audit(cur.ticket_id, 'liveness_unknown', cur.dispatch_id, cur.dispatch_id, { remote: 'unknown', summary: obs?.summary ?? 'status unknown; keep inflight' });
    });
  }
  lockUncertainById(dispatchId: string, exitCode: number | null, errorCode = 'CANCEL_UNKNOWN', obs?: DispatchObservation): void {
    const d0 = this.store.dispatch(dispatchId);
    const ledger = d0 ? this.obsLedger(d0, obs) : undefined;
    this.store.tx(() => {
      const d = this.store.dispatch(dispatchId), t = d ? this.store.getTicket(d.ticket_id) : undefined;
      if (!d || !t || !this.store.finishDispatch(d.dispatch_id, 'unknown', errorCode, exitCode, null, ledger)) return;
      t.state = 'cancel_uncertain'; this.store.saveTicket(t);
      this.store.db.prepare(`INSERT OR IGNORE INTO cards(id,ticket_id,expected_revision,kind,title,body,options_json,decision,decided_at) VALUES(?,?,?,?,?,?,?,?,?)`).run(`card:${d.dispatch_id}:cu`, t.id, t.revision, 'cancel_uncertain', 'cancel uncertain', d.dispatch_id, JSON.stringify(['confirmed_dead']), null, null);
      this.audit(t.id, 'cancel_uncertain', d.dispatch_id, d.dispatch_id);
    });
  }
  retryInPlace(id: string, note?: string): { ok: boolean; ticket?: TicketRecord; err?: string } { return retryInPlace(this.mergeHost(), id, note); }
  async appendInput(id: string, text: string): Promise<TicketRecord> { return appendInput(this.mergeHost(), id, text); }
  /** 通用待裁决卡选 stop：落到 stopped，并清掉在飞标记。取消结果未知时保持 cancel_uncertain，不把票放回排队。 */
  async answerCard(cardId: string, decision: string): Promise<{ ok: boolean; err?: string }> { return answerCard(this.mergeHost(), cardId, decision); }
  async stopTicket(id: string): Promise<TicketRecord> { return stopTicket(this.mergeHost(), id); }
  async approveMerge(id: string, exp?: { revision?: number; sha?: string }, guard?: () => boolean): Promise<{ ok: boolean; reason?: string }> { return approveMerge(this.mergeHost(), id, exp, guard); }
  async gcWorktree(id: string, exp?: { worktree?: string; healMissingOnly?: boolean }, guard?: () => boolean | string[]): Promise<GcRecord> { return gcWorktree(this.mergeHost(), id, exp, guard); }
  private dispatchTicketKey(id: string): string {
    if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return id;
    const sha8 = crypto.createHash('sha256').update(id).digest('hex').slice(0, 8);
    const cleaned = id.replace(/[^A-Za-z0-9._-]/g, '').replace(/^[^A-Za-z0-9]+/, '').replace(/[._-]+$/, '');
    const prefix = (cleaned || 't').slice(0, 24);
    const head = /^[A-Za-z0-9]/.test(prefix) ? prefix : `t${prefix}`.replace(/^[^A-Za-z0-9]+/, 't').slice(0, 24);
    return `${head || 't'}_${sha8}`;
  }
  blank(t: TicketRecord, role: 'impl' | 'review', executor: string, family: string, handle: string | null = null): DispatchRecord {
    const dispatch_id = `${this.dispatchTicketKey(t.id)}:${role}:${executor}:${t.revision}:${Date.now()}-${++this.seq}`, safe = dispatch_id.replace(/[^a-zA-Z0-9._-]/g, '_');
    const run_id = crypto.randomUUID();
    let parent_dispatch_id: string | null = null;
    let target_dispatch_id: string | null = null;
    if (role === 'review') {
      const head = isSha40(t.head_sha) ? t.head_sha : null;
      if (head) {
        const matched = this.store.db.prepare(`SELECT dispatch_id FROM dispatches WHERE ticket_id=? AND role='impl' AND state='done' AND head_sha=? ORDER BY rowid DESC LIMIT 1`).get(t.id, head) as { dispatch_id: string } | undefined;
        let implId: string | null = matched?.dispatch_id ?? null;
        if (!implId) {
          const latest = this.store.db.prepare(`SELECT dispatch_id, head_sha FROM dispatches WHERE ticket_id=? AND role='impl' AND state='done' ORDER BY rowid DESC LIMIT 1`).get(t.id) as { dispatch_id: string; head_sha: string | null } | undefined;
          if (latest && !isSha40(latest.head_sha)) implId = latest.dispatch_id;
        }
        parent_dispatch_id = implId;
        target_dispatch_id = implId;
      }
    } else {
      const pend = (() => { try { const v = JSON.parse(t.pending_input_json || '[]') as unknown; return Array.isArray(v) ? v.map(String) : []; } catch { return []; } })();
      const hasReviewFail = pend.some((x) => x.startsWith('review_fail:'));
      const lastFail = this.store.db.prepare(`SELECT dispatch_id, seq FROM audit_log WHERE ticket_id=? AND event_type='review_verdict' AND summary LIKE '%:fail' AND dispatch_id IS NOT NULL ORDER BY seq DESC LIMIT 1`).get(t.id) as { dispatch_id: string; seq: number } | undefined;
      if (lastFail) {
        const closed = this.store.db.prepare(`SELECT 1 AS x FROM audit_log WHERE ticket_id=? AND seq>? AND (event_type IN ('ready','owner_override','merged') OR (event_type='review_verdict' AND summary LIKE '%:pass')) LIMIT 1`).get(t.id, lastFail.seq);
        const reworkDone = !hasReviewFail && Boolean(this.store.db.prepare(`SELECT 1 AS x FROM audit_log WHERE ticket_id=? AND seq>? AND event_type='impl_done' LIMIT 1`).get(t.id, lastFail.seq));
        if (!closed && !reworkDone) parent_dispatch_id = lastFail.dispatch_id;
      }
    }
    return { dispatch_id, ticket_id: t.id, revision: t.revision, role, executor, family, host: t.host, state: 'inflight', remote_handle: handle, exit_code: null, error_code: null, retry_after_at: null, receipt_path: path.join(this.store.dbDir, 'runs', safe, 'receipt.json'), created_at: this.store.now(), finished_at: null, run_id, parent_dispatch_id, target_dispatch_id };
  }
}
