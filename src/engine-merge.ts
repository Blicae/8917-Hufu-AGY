import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { defaultProbePid, type RunResult } from './adapter.ts';
import { detectDepMajor, readCapsule, selectCapsules, type Capsule } from './capsules.ts';
import { capsuleContentDigest, capsulesRoot } from './capsules-crypto.ts';
import { errorFingerprint, evaluateGuardrail, recordGuardrailOutcome, type GuardrailAuthorization, type GuardrailCheck, type GuardrailContext, type GuardrailDecision, type GuardrailEvidenceRecord, type GuardrailErrorRevision, type GuardrailOutcome, type GuardrailOutcomeEvidence, type GuardrailRule } from './guardrails.ts';
import type { HufuStore } from './store.ts';
import { isSha40, normalizeFamilyName, type CardRecord, type DispatchRecord, type DispatchObservation, type GcRecord, type RunnerAdapter, type Sha40, type TicketRecord, type VerifyPatchResult, type WorkflowConfig } from './types.ts';
import { normWtKey } from './workspace.ts';
import { BOOT_ID, cleanRoomOutput, pendingLines, redactAuditText, runVerifyCommand, VERIFY_PATCH_OP_TIMEOUT_MS, verifyCmdTimeoutMs, verifyPatchBudgetMs, verifyPatchResponse, type EngineGates, type VerifyPatchDetail } from './verify-gate.ts';
import { buildArbitrationPrompt, buildEscalationChart, isHardRedlineBlocked, stopEscalationArbitration } from './runbook.ts';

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
    const safeText = /^\s*(?:review_fail|clean_commit_nudge|escalation_chart):/i.test(text) ? `external:${text.trimStart()}` : text;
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


export type GuardrailAudit = (ticketId: string, event: string, summary: string, dispatchId?: string | null, payload?: unknown) => void;
export interface GuardrailRuntimeOptions { root?: string; authorizations?: readonly GuardrailAuthorization[] }
export interface CapsuleInjection { capsules: Capsule[]; capsule_ids: string[]; markdown: string }
export interface SameErrorEscalation { fingerprint: string; revisions: number[]; exclude_family: string }
export interface PreReviewFacts { head_sha: string; verify_output?: string; files?: string[]; diff?: string; verified: boolean }
interface DecisionRow { capsule_id: string; revision: number; head_sha: string; capsule_digest: string; gate_id: string; file: string; enforce: boolean }
const terminalOutcomeError = /^(?:invalid guardrail outcome identity|guardrail capsule unavailable|guardrail outcome (?:abandoned:|identity mismatch|requires |evidence is not |result is not ))/;
const resultOf = (e: GuardrailOutcomeEvidence): GuardrailOutcome['result'] => e.kind === 'approve_override' ? 'false_alarm' : e.verdict === 'fail' ? 'verified_save' : 'false_alarm';
const MAX_AUTO_REWORK = 2, MAX_DIFF_CHARS = 262_144;
const payloadOf = (text: string): Record<string, unknown> => {
  try { const value = JSON.parse(text) as unknown; return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
  catch { return {}; }
};
const norm = (raw: unknown): string => { const s = typeof raw === 'string' ? raw.trim() : ''; return s ? (normalizeFamilyName(s) || s.toLowerCase()) : ''; };
const commandCheckIds = (argv: readonly string[]): string[] => {
  const ids = new Set<string>([argv.join(' ')]);
  if ((argv[0] === 'npm' || argv[0] === 'pnpm' || argv[0] === 'yarn') && argv[1] === 'run' && argv[2]) ids.add(argv[2]);
  if ((argv[0] === 'npm' || argv[0] === 'pnpm') && argv[1] === 'test') ids.add('test');
  if (argv.includes('--test') || argv.some((x) => /(?:^|\/)node:test$/.test(x))) ids.add('test');
  if (argv.some((x) => /(?:^|\/)tsc(?:\.cmd)?$/.test(x)) || argv.includes('typecheck')) ids.add('typecheck');
  return [...ids];
};
const ticketChecks = (t: TicketRecord, verified: boolean): GuardrailCheck[] => (t.verify_commands ?? []).flatMap((argv) => commandCheckIds(argv).map((check_id) => ({ check_id, trusted: true, status: verified ? 'passed' : 'declared' })));
const guardrailGit = (worktree: string, args: string[]): string => execFileSync('git', ['-C', worktree, '-c', 'safe.directory=*', ...args], {
  encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024,
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'ignore'],
});
const unknownDecision = (rule: GuardrailRule, reason: string): GuardrailDecision => ({ gate_id: rule.gate_id, mode: rule.mode, effective_mode: 'advisory', action: 'unknown', reason });

type UnderlyingRunner = (op: string, payload: Record<string, unknown>, cwd?: string, budgetMs?: number) => Promise<RunResult>;
type VerifyCall = (host: string, worktree: string, baseSha: Sha40, headSha: Sha40, allowedFiles: string[], verifyCommands: string[][], opts?: { timeoutMs?: number }) => Promise<VerifyPatchResult | null>;

export class GuardrailRuntime {
  readonly root: string;
  private readonly repo: string;
  private readonly configured: readonly GuardrailAuthorization[];
  /** 远端校验回执里带出的审前事实，按 `host|worktree|head` 暂存，取走即删。 */
  private readonly remoteFacts = new Map<string, Omit<PreReviewFacts, 'head_sha' | 'verified'>>();
  constructor(repo: string, opts: GuardrailRuntimeOptions = {}) {
    this.repo = repo; this.root = opts.root ?? capsulesRoot(); this.configured = opts.authorizations ?? [];
  }
  private authorizations(): GuardrailAuthorization[] {
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(this.root, 'guardrail-authorizations.json'), 'utf8')) as { authorizations?: unknown };
      const loaded = Array.isArray(doc.authorizations) ? doc.authorizations.filter((a): a is GuardrailAuthorization => {
        if (!a || typeof a !== 'object') return false;
        const v = a as Record<string, unknown>;
        return typeof v.repo === 'string' && typeof v.capsule_digest === 'string' && /^[0-9a-f]{64}$/.test(v.capsule_digest) && v.mode === 'enforce';
      }) : [];
      return [...this.configured, ...loaded];
    } catch { return [...this.configured]; }
  }
  private capsuleFile(capsuleId: string, draft = false): string { return path.join(this.root, draft ? 'drafts' : '', `${capsuleId}.json`); }

  inject(t: TicketRecord, text: string, engines: readonly string[]): CapsuleInjection {
    const empty: CapsuleInjection = { capsules: [], capsule_ids: [], markdown: '' };
    try {
      const { capsules, markdown } = selectCapsules({ text, engines, dep_major: detectDepMajor(t.worktree), root: this.root });
      return { capsules, capsule_ids: capsules.map((c) => c.capsule_id), markdown };
    } catch { return empty; }
  }

  injectedCapsules(store: HufuStore, t: TicketRecord, headSha: string): Capsule[] {
    const events = store.why(t.id);
    const done = events.findLast((e) => e.event_type === 'impl_done' && e.dispatch_id && payloadOf(e.payload_json).head_sha === headSha);
    const impl = done?.dispatch_id ?? (store.db.prepare(`SELECT dispatch_id FROM dispatches WHERE ticket_id=? AND revision=? AND role='impl' AND state='done' AND head_sha=? ORDER BY rowid DESC LIMIT 1`).get(t.id, t.revision, headSha) as { dispatch_id: string } | undefined)?.dispatch_id;
    const event = impl ? events.findLast((e) => e.event_type === 'capsules_injected' && e.dispatch_id === impl) : undefined;
    const ids = event ? payloadOf(event.payload_json).capsule_ids : null;
    if (!Array.isArray(ids)) return [];
    const out: Capsule[] = [];
    for (const id of ids) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(id)) continue;
      const capsule = readCapsule(this.capsuleFile(id)) ?? readCapsule(this.capsuleFile(id, true));
      if (capsule) out.push(capsule);
    }
    return out;
  }

  private errorHistory(store: HufuStore, ticketId: string): Array<GuardrailErrorRevision & { fingerprint: string }> {
    const rows = store.db.prepare(`SELECT a.payload_json,a.summary,a.dispatch_id FROM audit_log a WHERE a.ticket_id=? AND ((a.event_type='review_verdict' AND a.summary LIKE '%:fail') OR a.event_type='verify_failed') ORDER BY a.seq`).all(ticketId) as Array<{ payload_json: string; summary: string; dispatch_id: string | null }>;
    return rows.flatMap((r) => {
      const p = payloadOf(r.payload_json);
      const dispatch = r.dispatch_id ? store.dispatch(r.dispatch_id) : undefined;
      const revision = dispatch?.revision ?? (typeof p.revision === 'number' ? p.revision : null);
      const error_text = String(p.full_summary ?? p.summary ?? r.summary ?? '');
      if (revision === null || !error_text.trim()) return [];
      return [{ revision, family: dispatch?.family, error_text, fingerprint: typeof p.error_fingerprint === 'string' && /^[0-9a-f]{12}$/.test(p.error_fingerprint) ? p.error_fingerprint : errorFingerprint(error_text) }];
    });
  }

  sameErrorEscalation(store: HufuStore, t: TicketRecord): SameErrorEscalation | null {
    if (store.why(t.id).some((e) => e.event_type === 'same_error_escalate')) return null;
    const history = this.errorHistory(store, t.id), last = history.at(-1);
    if (!last) return null;
    const revisions = [...new Set(history.filter((h) => h.fingerprint === last.fingerprint).map((h) => h.revision))];
    if (revisions.length < 2) return null;
    const prev = store.db.prepare(`SELECT family FROM dispatches WHERE ticket_id=? AND role='impl' AND state='done' ORDER BY rowid DESC LIMIT 1`).get(t.id) as { family: string } | undefined;
    const exclude_family = norm(prev?.family) || norm(t.author_family);
    return exclude_family ? { fingerprint: last.fingerprint, revisions, exclude_family } : null;
  }

  /** 审前事实入口：远端带 `guardrail_facts` 取回执；本地净室输出由 `replayVerifyPatch` 留在内存。两路都按 HEAD 保留到结局回写，不在求值后丢掉。 */
  wrapVerifyPatch(adapter: RunnerAdapter, store: HufuStore): void {
    const original = (adapter.verifyPatch as VerifyCall | undefined)?.bind(adapter);
    if (!original) return;
    const runner = (adapter as unknown as { runner?: UnderlyingRunner }).runner?.bind(adapter);
    const wrapped: VerifyCall = async (host, worktree, baseSha, headSha, allowedFiles, verifyCommands, opts = {}) => {
      const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? Math.min(VERIFY_PATCH_OP_TIMEOUT_MS, Math.floor(opts.timeoutMs)) : undefined;
      const detail: VerifyPatchDetail | null = host !== 'local' && runner
        ? verifyPatchResponse(await runner('verify-patch', { host, worktree, base_sha: baseSha, head_sha: headSha, allowed_files: allowedFiles, verify_commands: verifyCommands, ...(timeoutMs ? { timeout_ms: timeoutMs } : {}), guardrail_facts: true }, undefined, timeoutMs))
        : await original(host, worktree, baseSha, headSha, allowedFiles, verifyCommands, opts) as VerifyPatchDetail | null;
      this.keepFacts(store, host, worktree, headSha, detail);
      return detail;
    };
    adapter.verifyPatch = wrapped;
  }

  /** 按 `host|worktree|head` 留下脱敏前的内存事实。只在本次注入了审前规则时保留，避免无护栏的票堆积 diff。 */
  private keepFacts(store: HufuStore, host: string, worktree: string, headSha: string, detail: VerifyPatchDetail | null): void {
    if (!detail?.ok || !this.wantsFacts(store, host, worktree, headSha)) return;
    const room = host === 'local' ? cleanRoomOutput(worktree, headSha) : undefined;
    const verify_output = typeof detail.verify_output === 'string' ? detail.verify_output : room;
    const files = Array.isArray(detail.files) ? detail.files.map(String) : undefined;
    const diff = typeof detail.diff === 'string' ? detail.diff : undefined;
    if (verify_output === undefined && !files && diff === undefined) return;
    const key = `${host}|${normWtKey(worktree)}|${headSha}`;
    const prev = this.remoteFacts.get(key) ?? {};
    this.remoteFacts.set(key, {
      ...prev,
      ...(verify_output !== undefined ? { verify_output: verify_output.slice(0, MAX_DIFF_CHARS) } : {}),
      ...(files ? { files } : {}),
      ...(diff !== undefined ? { diff: diff.slice(0, MAX_DIFF_CHARS) } : {}),
    });
  }

  /** 该工作树的票据是否注入过带审前规则的残页（归因按产出当前 HEAD 的派发；审前时票面 head_sha 尚未落，只按工作树找票）：没有就不必为护栏多取一分事实。 */
  wantsFacts(store: HufuStore, host: string, worktree: string, headSha: string): boolean {
    const rows = store.db.prepare(`SELECT id FROM tickets WHERE host=? AND RTRIM(LOWER(REPLACE(worktree,'\\','/')),'/')=?`).all(host, normWtKey(worktree)) as Array<{ id: string }>;
    return rows.some(({ id }) => this.injectedCapsules(store, store.getTicket(id)!, headSha).some((c) => c.guardrail?.phase === 'pre_review'));
  }

  /** 审前评估用的真实事实。远端与本地净室回执按 HEAD 保留（结局回写还要看修复后的 HEAD）。没有净室回执时，才在实现工作树补跑一次输出规则需要的命令。 */
  async preReviewFacts(store: HufuStore, t: TicketRecord, headSha: string, deadlineMs?: number): Promise<PreReviewFacts> {
    const verified = Boolean(t.verify_commands?.length);
    const key = `${t.host}|${normWtKey(t.worktree)}|${headSha}`;
    const kept: Omit<PreReviewFacts, 'head_sha' | 'verified'> = { ...(this.remoteFacts.get(key) ?? {}) };
    if (t.host === 'local' && kept.verify_output === undefined) {
      const room = cleanRoomOutput(t.worktree, headSha);
      if (room !== undefined) kept.verify_output = room.slice(0, MAX_DIFF_CHARS);
    }
    if (kept.verify_output !== undefined || kept.diff !== undefined || kept.files) this.remoteFacts.set(key, kept);
    const needsOutput = t.host === 'local' && verified && kept.verify_output === undefined && this.injectedCapsules(store, t, headSha).some((c) => c.guardrail?.predicate === 'verify_output_regex_forbid');
    if (!needsOutput) return { head_sha: headSha, verified, ...kept };
    const outputs: string[] = [];
    for (const argv of t.verify_commands!) {
      const budget = verifyPatchBudgetMs(deadlineMs);
      if (budget <= 0) return { head_sha: headSha, verified, ...kept };
      const hit = await runVerifyCommand(t.worktree, argv, Math.min(verifyCmdTimeoutMs(t.timeout_seconds), budget));
      if (!hit.ok) return { head_sha: headSha, verified, ...kept };
      outputs.push(hit.output);
    }
    kept.verify_output = outputs.join('\n').slice(0, MAX_DIFF_CHARS);
    this.remoteFacts.set(key, kept);
    return { head_sha: headSha, verified, ...kept };
  }

  preReview(t: TicketRecord, store: HufuStore, audit: GuardrailAudit, facts: PreReviewFacts): { blocked?: GuardrailDecision } {
    const context = this.context(t, store, facts), authorizations = this.authorizations();
    let blocked: GuardrailDecision | undefined;
    for (const capsule of this.injectedCapsules(store, t, facts.head_sha)) {
      const rule = capsule.guardrail;
      if (!rule || rule.phase !== 'pre_review') continue;
      const decision = context.gitUnavailable && rule.predicate === 'diff_regex_forbid' ? unknownDecision(rule, 'git_diff_unavailable')
        : rule.predicate === 'verify_output_regex_forbid' && facts.verify_output === undefined ? unknownDecision(rule, 'verify_output_unavailable')
          : evaluateGuardrail(rule, context.context, { repo: this.repo, root: this.root, capsule, authorizations });
      if (decision.action === 'allow') continue;
      const payload = {
        capsule_id: capsule.capsule_id, status: capsule.status, revision: t.revision, head_sha: facts.head_sha,
        capsule_digest: capsuleContentDigest(capsule), gate_id: rule.gate_id, phase: 'pre_review', mode: rule.mode, action: decision.action,
        reason: decision.reason, enforcement_reason: decision.enforcement_reason,
      };
      const seen = store.why(t.id).some((e) => {
        if (e.event_type !== 'guardrail_decision') return false;
        const p = payloadOf(e.payload_json);
        return p.revision === payload.revision && p.head_sha === payload.head_sha && p.gate_id === payload.gate_id && p.action === payload.action;
      });
      if (!seen) audit(t.id, 'guardrail_decision', `${rule.gate_id}:${decision.action}`, null, payload);
      if (decision.action === 'block') blocked ??= decision;
    }
    return blocked ? { blocked } : {};
  }

  private context(t: TicketRecord, store: HufuStore, facts: PreReviewFacts): { context: GuardrailContext; gitUnavailable: boolean } {
    const base: GuardrailContext = { phase: 'pre_review', revision: t.revision, checks: ticketChecks(t, facts.verified), verify_output: facts.verify_output };
    if (t.host !== 'local') return { context: { ...base, files: facts.files, diff: facts.diff?.slice(0, MAX_DIFF_CHARS) }, gitUnavailable: !facts.files || facts.diff === undefined };
    if (!isSha40(t.base_sha) || !isSha40(facts.head_sha)) return { context: base, gitUnavailable: true };
    try {
      const range = `${t.base_sha}..${facts.head_sha}`;
      const files = guardrailGit(t.worktree, ['diff', '--no-renames', '--name-only', '-z', range, '--']).split('\0').filter(Boolean);
      return { context: { ...base, files, diff: guardrailGit(t.worktree, ['diff', '--no-renames', '--unified=0', range, '--']).slice(0, MAX_DIFF_CHARS) }, gitUnavailable: false };
    } catch { return { context: base, gitUnavailable: true }; }
  }

  blockPreReview(t: TicketRecord, decision: GuardrailDecision, headSha: string, store: HufuStore, audit: GuardrailAudit): string {
    const gate = `guardrail:${decision.gate_id}`, rev = t.revision;
    return store.tx((): string => {
      const cur = store.getTicket(t.id);
      if (!cur || cur.revision !== rev || cur.state !== 'queued' || store.isStopIntentLive(cur.id)) return 'stale_or_busy';
      const strikes = store.why(cur.id).filter((e) => e.event_type === 'gate_reject' && e.summary === gate && payloadOf(e.payload_json).revision === rev);
      const line = `guardrail_block: ${decision.gate_id} 命中仓主授权的护栏：${decision.reason ?? '变更不符合规则'}。请修复后重新提交，或由仓主撤销对应授权。`;
      const capped = strikes.length >= MAX_AUTO_REWORK || strikes.some((e) => payloadOf(e.payload_json).head_sha === headSha);
      if (!capped) {
        cur.pending_input_json = JSON.stringify([...pendingLines(cur.pending_input_json).filter((x) => !x.startsWith('guardrail_block:')), redactAuditText(line)]);
        cur.state = 'queued';
      } else {
        cur.state = 'waiting_human';
        store.db.prepare(`INSERT OR IGNORE INTO cards(id,ticket_id,expected_revision,kind,title,body,options_json,decision,decided_at) VALUES(?,?,?,?,?,?,?,?,?)`)
          .run(`card:${cur.id}:guardrail_cap:${rev}:${strikes.length + 1}`, cur.id, rev, 'ask', '声明式护栏阻止推进', `${redactAuditText(line)}\n\n本 revision 已第 ${strikes.length + 1} 次命中，不再自动返修。可用动作：retry_impl 继续返修；stop 终止。`, JSON.stringify(['retry_impl', 'stop']), null, null);
      }
      store.saveTicket(cur);
      audit(cur.id, 'gate_reject', gate, null, { gate_id: decision.gate_id, phase: 'pre_review', revision: rev, head_sha: headSha, reason: decision.reason, enforcement_reason: decision.enforcement_reason, auto_rework: !capped });
      return capped ? 'guardrail_cap' : gate;
    });
  }

  private outcomeRows(store: HufuStore, ticketId: string, revision: number, headSha: string): DecisionRow[] {
    const settled = new Set<string>(), unavailable = new Set<string>(), decisions = new Map<string, DecisionRow>();
    const keyOf = (capsule: string, gate: string, digest: unknown) => JSON.stringify([capsule, gate, digest ?? null]);
    for (const event of store.why(ticketId)) {
      const p = payloadOf(event.payload_json);
      if (p.revision !== revision || p.head_sha !== headSha || typeof p.capsule_id !== 'string') continue;
      if (event.event_type === 'guardrail_outcome' || (event.event_type === 'guardrail_outcome_error' && p.terminal === true)) {
        const gate = typeof p.gate_id === 'string' ? p.gate_id : event.summary.slice(0, event.summary.lastIndexOf(':'));
        settled.add(keyOf(p.capsule_id, gate, p.capsule_digest));
        continue;
      }
      if (event.event_type === 'guardrail_outcome_error' && p.terminal === undefined && typeof p.error === 'string') {
        const key = keyOf(p.capsule_id, event.summary, p.capsule_digest);
        // 旧版的「胶囊不可用」可以由本版的升格路径回退恢复。
        if (p.error === 'guardrail capsule unavailable') unavailable.add(key);
        else if (terminalOutcomeError.test(p.error)) settled.add(key);
        continue;
      }
      if (event.event_type !== 'guardrail_decision' || p.phase !== 'pre_review') continue;
      if (p.action !== 'advise' && p.action !== 'block') continue;
      if (typeof p.capsule_digest !== 'string' || typeof p.gate_id !== 'string') continue;
      const key = JSON.stringify([p.capsule_digest, p.gate_id]);
      if (decisions.has(key)) continue;
      let file = this.capsuleFile(p.capsule_id, p.status === 'draft');
      if (p.status === 'draft' && !fs.existsSync(file)) file = this.capsuleFile(p.capsule_id);
      decisions.set(key, { capsule_id: p.capsule_id, revision, head_sha: headSha, capsule_digest: p.capsule_digest, gate_id: p.gate_id, file, enforce: p.mode === 'enforce' });
    }
    return [...decisions.values()].filter((row) => {
      const key = keyOf(row.capsule_id, row.gate_id, row.capsule_digest), legacy = keyOf(row.capsule_id, row.gate_id, null);
      if (settled.has(key) || settled.has(legacy)) return false;
      return !(unavailable.has(key) || unavailable.has(legacy)) || fs.existsSync(row.file);
    });
  }

  private reviewRecord(store: HufuStore, dispatchId: string, verdict: 'pass' | 'fail'): GuardrailEvidenceRecord | null {
    const d = store.dispatch(dispatchId);
    if (!d || d.role !== 'review' || !d.finished_at) return null;
    const row = store.db.prepare(`SELECT payload_json FROM audit_log WHERE ticket_id=? AND dispatch_id=? AND event_type='review_verdict' AND summary LIKE ? ORDER BY seq DESC LIMIT 1`).get(d.ticket_id, d.dispatch_id, `%:${verdict}`) as { payload_json: string } | undefined;
    const p = payloadOf(row?.payload_json ?? '');
    if (typeof p.head !== 'string' || !isSha40(p.head) || p.verdict_invalid !== false) return null;
    const author = store.db.prepare(`SELECT family FROM dispatches WHERE ticket_id=? AND role='impl' AND state='done' AND head_sha=? ORDER BY rowid DESC LIMIT 1`).get(d.ticket_id, p.head) as { family: string } | undefined;
    const reviewer_family = norm(d.family), author_family = norm(author?.family) || norm(store.getTicket(d.ticket_id)?.author_family);
    if (!reviewer_family || !author_family || reviewer_family === author_family) return null;
    return { kind: 'independent_review', id: d.dispatch_id, ticket_id: d.ticket_id, revision: d.revision, head_sha: p.head, decided_at: d.finished_at, reviewer_family, author_family, verdict };
  }

  private reviewConfirms(store: HufuStore, dispatchId: string, row: DecisionRow): boolean {
    const event = store.db.prepare(`SELECT payload_json FROM audit_log WHERE dispatch_id=? AND event_type='review_verdict' AND summary LIKE '%:fail' ORDER BY seq DESC LIMIT 1`).get(dispatchId) as { payload_json: string } | undefined;
    const p = payloadOf(event?.payload_json ?? ''), text = String(p.full_summary ?? p.summary ?? '').toLowerCase();
    return text.includes(row.gate_id.toLowerCase()) || text.includes(row.capsule_id.toLowerCase());
  }

  /** 修复后的 HEAD 过审时用的事实：本地 diff 仍现读 Git；校验输出与远端 diff 用审前留下的那一份，缺了就不能把「没看到」当成已修复。 */
  private factsOf(t: TicketRecord, headSha: string): PreReviewFacts {
    const key = `${t.host}|${normWtKey(t.worktree)}|${headSha}`;
    const kept = this.remoteFacts.get(key);
    const room = t.host === 'local' && kept?.verify_output === undefined ? cleanRoomOutput(t.worktree, headSha) : undefined;
    return { head_sha: headSha, verified: true, ...kept, ...(room !== undefined ? { verify_output: room.slice(0, MAX_DIFF_CHARS) } : {}) };
  }

  private resolvedAt(store: HufuStore, ticketId: string, row: DecisionRow, headSha: string): boolean {
    const t = store.getTicket(ticketId), capsule = readCapsule(row.file), rule = capsule?.guardrail;
    if (!t || !rule || rule.phase !== 'pre_review' || rule.gate_id !== row.gate_id) return false;
    const facts = this.factsOf(t, headSha);
    if (rule.predicate === 'verify_output_regex_forbid' && facts.verify_output === undefined) return false;
    const current = this.context(t, store, facts);
    if (rule.predicate === 'diff_regex_forbid' && current.gitUnavailable) return false;
    return evaluateGuardrail(rule, current.context).action === 'allow';
  }

  private apply(store: HufuStore, ticketId: string, rows: readonly DecisionRow[], evidenceOf: (row: DecisionRow) => GuardrailOutcomeEvidence, resolveEvidence: (e: GuardrailOutcomeEvidence) => GuardrailEvidenceRecord | null): void {
    for (const row of rows) {
      const identity = { capsule_id: row.capsule_id, capsule_digest: row.capsule_digest, gate_id: row.gate_id, revision: row.revision, head_sha: row.head_sha };
      try {
        const evidence = evidenceOf(row), result = resultOf(evidence);
        const { written, capsule } = recordGuardrailOutcome(row.file, { ticket_id: ticketId, ...identity, result, evidence }, { resolveEvidence });
        if (written) store.audit(ticketId, 'guardrail_outcome', `${row.gate_id}:${result}`, null, { ...identity, result, evidence_kind: evidence.kind, downgraded: row.enforce && capsule.guardrail?.mode === 'advisory' });
      } catch (e) {
        const error = (e as Error).message.slice(0, 160);
        store.audit(ticketId, 'guardrail_outcome_error', row.gate_id, null, { ...identity, error, terminal: terminalOutcomeError.test(error) });
      }
    }
  }

  recordReview(store: HufuStore, ticketId: string, dispatchId: string, verdict: 'pass' | 'fail', resolvedHead?: string): void {
    try {
      const record = this.reviewRecord(store, dispatchId, verdict);
      if (!record || record.head_sha === resolvedHead) return;
      const rows = this.outcomeRows(store, ticketId, record.revision, record.head_sha).filter((row) => verdict === 'pass'
        || (resolvedHead !== undefined && this.reviewConfirms(store, dispatchId, row) && this.resolvedAt(store, ticketId, row, resolvedHead)));
      const { reviewer_family, author_family } = record;
      this.apply(store, ticketId, rows, (row) => ({ kind: 'independent_review', review_dispatch_id: dispatchId, reviewer_family: reviewer_family!, author_family: author_family!, verdict, ticket_id: ticketId, revision: row.revision, head_sha: row.head_sha, decided_at: record.decided_at }), (e) => e.kind === 'independent_review' ? this.reviewRecord(store, e.review_dispatch_id, e.verdict!) : null);
    } catch { /* 结局回写失败不影响主链路。 */ }
  }

  recordOverride(store: HufuStore, ticketId: string, cardId: string, actor: string): void {
    try {
      const card = store.db.prepare(`SELECT expected_revision,decision,decided_at FROM cards WHERE id=? AND ticket_id=?`).get(cardId, ticketId) as { expected_revision: number; decision: string | null; decided_at: string | null } | undefined;
      const head = store.getTicket(ticketId)?.reviewed_sha;
      if (!card || card.decision !== 'approve_override' || !card.decided_at || !isSha40(head)) return;
      if (!store.why(ticketId).some((e) => e.event_type === 'owner_override' && e.summary === head && payloadOf(e.payload_json).card_id === cardId)) return;
      const record: GuardrailEvidenceRecord = { kind: 'approve_override', id: cardId, ticket_id: ticketId, revision: card.expected_revision, head_sha: head, decided_at: card.decided_at, decision: 'approve' };
      this.apply(store, ticketId, this.outcomeRows(store, ticketId, card.expected_revision, head), (row) => ({ kind: 'approve_override', decided_card_id: cardId, actor, decision: 'approve', ticket_id: ticketId, revision: row.revision, head_sha: row.head_sha, decided_at: record.decided_at }), () => record);
    } catch { /* 结局回写失败不影响主链路。 */ }
  }
}

export function reconcileGuardrailOutcomes(store: HufuStore, guardrails: GuardrailRuntime, ticketIds?: readonly string[]): void {
  const scope = ticketIds ? new Set(ticketIds) : null;
  const rows = store.db.prepare(`SELECT id,ticket_id FROM cards WHERE decision='approve_override' AND decided_at IS NOT NULL ORDER BY rowid`).all() as Array<{ id: string; ticket_id: string }>;
  for (const row of rows) if (!scope || scope.has(row.ticket_id)) guardrails.recordOverride(store, row.ticket_id, row.id, 'repo_owner');
}

type ReviewCapDeps = {
  store: HufuStore; workflow: WorkflowConfig; maxReview: number; audit: GuardrailAudit;
  fam(executor: string, host?: string): string;
  escalationExpert(): string | undefined;
  fallbackReviewer(): string | undefined;
  takeoverCardBody(lead: string, actions: string): string;
};

export function reviewCapDiffStat(t: TicketRecord, workflow: WorkflowConfig): string {
  if ((workflow.escalation_rounds ?? 1) < 1 || t.host !== 'local') return '';
  try {
    return execFileSync('git', ['-C', t.worktree, 'diff', '--stat', `${t.base_sha}..${t.head_sha ?? 'HEAD'}`], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim().slice(0, 5000);
  } catch { return ''; }
}

export function reviewCap(deps: ReviewCapDeps, t: TicketRecord, reviewer: string, diffStat: string): string | null {
  const { store } = deps, logs = store.why(t.id), rounds = deps.workflow.escalation_rounds ?? 1;
  const failures = logs.filter((e) => e.event_type === 'review_verdict' && e.summary.endsWith(':fail')).map((e) => {
    try { const p = JSON.parse(e.payload_json) as { full_summary?: unknown; summary?: unknown }; return String(p.full_summary ?? p.summary ?? e.summary); }
    catch { return e.summary; }
  });
  const gates = logs.filter((e) => ['gate_reject', 'verify_failed', 'scope_violation'].includes(e.event_type)).map((e) => e.summary);
  const redline = isHardRedlineBlocked([...failures, ...gates].join('\n')), prior = logs.findLast((e) => e.event_type === 'escalation_dispatch');
  if (!redline.blocked && rounds >= 1 && !prior) {
    const expert = deps.escalationExpert();
    if (expert) {
      const prev = store.db.prepare(`SELECT executor,family FROM dispatches WHERE ticket_id=? AND role='impl' ORDER BY rowid DESC LIMIT 1`).get(t.id) as { executor: string; family: string } | undefined;
      const chart = buildEscalationChart({ ticket_id: t.id, objective: t.title, allowed_files: t.allowed_files, previous_executor: prev?.executor ?? t.author_family ?? 'unknown', previous_family: prev?.family ?? t.author_family ?? 'unknown', diff_stat: diffStat, gate_failures: gates, blocking_reviews: failures });
      t.pending_input_json = JSON.stringify([...pendingLines(t.pending_input_json), `escalation_chart:${chart}`]);
      t.revision += 1; t.review_fails = Math.max(0, deps.maxReview - 1); t.reviewed_sha = null; t.state = 'queued';
      deps.audit(t.id, 'escalation_dispatch', expert, null, { executor: expert, family: deps.fam(expert, t.host), from_family: t.author_family, revision: t.revision, chart });
      return expert;
    }
  }
  let arbitration = '', arbitrationExecutor = '';
  const afterRescue = prior ? logs.filter((e) => e.seq > prior.seq && e.event_type === 'review_verdict' && e.summary.endsWith(':fail')).length : 0;
  if (!redline.blocked && rounds === 2 && prior && afterRescue === 1) {
    const arbiter = deps.fallbackReviewer();
    if (arbiter) {
      const blockingReview = failures.at(-1) ?? reviewer, implNote = store.lastPayload(t.id, 'impl_done');
      const prompt = buildArbitrationPrompt({ objective: t.title, blocking_review: blockingReview, expert_summary: String(implNote?.full_summary ?? implNote?.summary ?? ''), diff_stat: diffStat });
      deps.audit(t.id, 'escalation_arbitrate', `${reviewer}→${arbiter}`, null, { reviewer, arbiter, family: deps.fam(arbiter, t.host), read_only: true, status: 'pending', prompt, blocking_review: blockingReview });
      arbitration = `\n\n会审仲裁：${arbiter}（只读、零改码，未自动放行，意见将回填本卡）\n${redactAuditText(blockingReview).slice(0, 600)}`;
      arbitrationExecutor = arbiter;
    }
  }
  t.state = 'waiting_human';
  const hist = logs.filter((e) => e.event_type === 'review_verdict' && e.summary.includes(':fail')).slice(-3).map((e) => `- ${e.summary}`);
  const evidence = [...failures.map((x) => `审查：${x}`), ...gates.map((x) => `门禁：${x}`)].slice(-8).join('\n');
  const capLead = `${hist.join('\n') || `${reviewer} 连续 ${t.review_fails} 轮复核未通过。`}\n\n已达 ${deps.maxReview} 轮复核上限，不再自动复审。${arbitration}\n\n## 审查、门禁与红线证据\n${redline.blocked ? `红线判定：${redline.reason}` : '红线判定：未命中出厂硬红线'}\n${redactAuditText(evidence || '（无）')}`;
  const body = deps.takeoverCardBody(capLead, 'approve_override 拍板放行；retry_impl 携带审后意见退回编码再修一轮；retry_review 仅追加 1 轮返修复核；stop 终止。');
  store.putCard({ id: `card:${t.id}:review_cap:${t.revision}`, ticket_id: t.id, expected_revision: t.revision, kind: 'ask', title: '连续复核未通过，请裁决', body, options_json: JSON.stringify(['approve_override', 'retry_impl', 'retry_review', 'stop']), decision: null, decided_at: null });
  return arbitrationExecutor ? `arbitrate:${arbitrationExecutor}` : null;
}
