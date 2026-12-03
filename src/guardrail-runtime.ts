import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { detectDepMajor, readCapsule, selectCapsules, type Capsule } from './capsules.ts';
import { capsuleContentDigest, capsulesRoot } from './capsules-crypto.ts';
import { errorFingerprint, evaluateGuardrail, recordGuardrailOutcome, type GuardrailAuthorization, type GuardrailCheck, type GuardrailContext, type GuardrailDecision, type GuardrailEvidenceRecord, type GuardrailErrorRevision, type GuardrailOutcome, type GuardrailOutcomeEvidence, type GuardrailRule } from './guardrails.ts';
import type { HufuStore } from './store.ts';
import { isSha40, normalizeFamilyName, type TicketRecord } from './types.ts';
import { pendingLines, redactAuditText } from './verify-gate.ts';

export type GuardrailAudit = (ticketId: string, event: string, summary: string, dispatchId?: string | null, payload?: unknown) => void;
export interface GuardrailRuntimeOptions { root?: string; authorizations?: readonly GuardrailAuthorization[] }
/** 派单时真正装进 prompt 的残页：`capsule_ids` 原样进审计，供审前评估与结局归因回查同一批残页。 */
export interface CapsuleInjection { capsules: Capsule[]; capsule_ids: string[]; markdown: string }
export interface SameErrorEscalation { fingerprint: string; revisions: number[]; exclude_family: string }
/** 审前评估透出的宿主事实：已核验通过的校验命令输出，以及远端无 diff 可读时的降级标记。 */
export interface PreReviewFacts { head_sha: string; verify_output?: string; verified: boolean }
interface DecisionRow { capsule_id: string; status: string; revision: number; head_sha: string; capsule_digest: string; gate_id: string; file: string; enforce: boolean }
/** 归因口径与契约层一致：人工放行与审查 PASS 记误报，独立审查 FAIL 记止损。 */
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
const git = (worktree: string, args: string[]): string => execFileSync('git', ['-C', worktree, '-c', 'safe.directory=*', ...args], {
  encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024,
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'ignore'],
});
const unknown = (rule: GuardrailRule, reason: string): GuardrailDecision => ({ gate_id: rule.gate_id, mode: rule.mode, effective_mode: 'advisory', action: 'unknown', reason });

/**
 * 护栏契约的运行时接线：只做三件事——派单时把实际注入的残页记进审计、进审前评估这批残页的 `pre_review` 规则、
 * 审查/人工裁决落定后在事务外回写结局。谓词与授权判定全部委托 `guardrails.ts`，这里不复制任何规则逻辑。
 */
export class GuardrailRuntime {
  readonly root: string;
  private readonly repo: string;
  private readonly configured: readonly GuardrailAuthorization[];
  constructor(repo: string, opts: GuardrailRuntimeOptions = {}) {
    this.repo = repo; this.root = opts.root ?? capsulesRoot(); this.configured = opts.authorizations ?? [];
  }
  /** 仓主显式授权：`<root>/guardrail-authorizations.json` 按仓库名 + 胶囊内容摘要逐页授予 `enforce`。 */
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

  /** 派单前确定性匹配；残页库整体不可读时按无残页继续，绝不让异常变成启动失败。 */
  inject(t: TicketRecord, text: string, engines: readonly string[]): CapsuleInjection {
    const empty: CapsuleInjection = { capsules: [], capsule_ids: [], markdown: '' };
    try {
      const { capsules, markdown } = selectCapsules({ text, engines, dep_major: detectDepMajor(t.worktree), root: this.root });
      return { capsules, capsule_ids: capsules.map((c) => c.capsule_id), markdown };
    } catch { return empty; }
  }

  /** 本票最近一次实现派发实际注入的残页：审计里的 `capsules_injected` 是唯一清单，读不到页文件的条目跳过。 */
  injectedCapsules(store: HufuStore, ticketId: string): Capsule[] {
    const event = store.why(ticketId).findLast((e) => e.event_type === 'capsules_injected');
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

  /** 跨 rev 落盘的结构化错误史：审查打回与校验失败各带 revision，优先读落盘的 12 位指纹，旧行现场归一补算。 */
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

  /**
   * 同错指纹跳级：最近一次失败的指纹已在 ≥2 个 revision 复现时，给出要跳过的编码家族（上次落败的实现家族）。
   * 每票至多触发 1 次；`hops` / `start_fails` 预算由派单入口先行校验，这里不另开预算。
   */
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

  /** 进审前评估：默认 advisory 只记仓级观察事件；只有授权、验签通过且未熔断的 enforce 命中才返回 `blocked`。重复轮询按 (revision, head, gate, action) 去重。 */
  preReview(t: TicketRecord, store: HufuStore, audit: GuardrailAudit, facts: PreReviewFacts): { blocked?: GuardrailDecision } {
    const context = this.context(t, store, facts), authorizations = this.authorizations();
    let blocked: GuardrailDecision | undefined;
    for (const capsule of this.injectedCapsules(store, t.id)) {
      const rule = capsule.guardrail;
      if (!rule || rule.phase !== 'pre_review') continue;
      const decision = context.gitUnavailable && rule.predicate === 'diff_regex_forbid' ? unknown(rule, 'git_diff_unavailable') : evaluateGuardrail(rule, context.context, { repo: this.repo, root: this.root, capsule, authorizations });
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
    if (t.host !== 'local' || !isSha40(t.base_sha) || !isSha40(facts.head_sha)) return { context: base, gitUnavailable: true };
    try {
      const range = `${t.base_sha}..${facts.head_sha}`;
      const files = git(t.worktree, ['diff', '--no-renames', '--name-only', '-z', range, '--']).split('\0').filter(Boolean);
      return { context: { ...base, files, diff: git(t.worktree, ['diff', '--no-renames', '--unified=0', range, '--']).slice(0, MAX_DIFF_CHARS) }, gitUnavailable: false };
    } catch { return { context: base, gitUnavailable: true }; }
  }

  /**
   * enforce 命中后的处置：首次退回编码返修并把原因写进 pending；同 revision 第 3 次或同提交再犯则挂卡交人。
   * 事务内只有 SQLite 写入；卡号带命中序号，重试后再犯总能挂出新卡。
   */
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

  /** 本票在指定 (revision, head) 上进审前被判 advise / block 的护栏，按胶囊内容摘要去重。 */
  private outcomeRows(store: HufuStore, ticketId: string, revision: number, headSha: string): DecisionRow[] {
    const seen = new Set<string>(), rows: DecisionRow[] = [];
    for (const event of store.why(ticketId)) {
      const p = payloadOf(event.payload_json);
      if (event.event_type !== 'guardrail_decision' || p.phase !== 'pre_review' || p.revision !== revision || p.head_sha !== headSha) continue;
      if (p.action !== 'advise' && p.action !== 'block') continue;
      if (typeof p.capsule_id !== 'string' || typeof p.capsule_digest !== 'string' || typeof p.gate_id !== 'string') continue;
      const key = `${p.capsule_digest}:${p.gate_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ capsule_id: p.capsule_id, status: String(p.status), revision, head_sha: headSha, capsule_digest: p.capsule_digest, gate_id: p.gate_id, file: this.capsuleFile(p.capsule_id, p.status === 'draft'), enforce: p.mode === 'enforce' });
    }
    return rows;
  }

  /** 宿主台账的只读投影：以落库的审查派发、审计 HEAD 与实现派发家族为准，调用方申报的家族不作独立性依据。 */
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

  /** 事务外逐页回写：台账先登记再写胶囊，重投不重复计数；跌破亲和度下限时由契约层自动降回 advisory。 */
  private apply(store: HufuStore, ticketId: string, rows: readonly DecisionRow[], evidenceOf: (row: DecisionRow) => GuardrailOutcomeEvidence, resolveEvidence: (e: GuardrailOutcomeEvidence) => GuardrailEvidenceRecord | null): void {
    for (const row of rows) {
      try {
        const evidence = evidenceOf(row), result = resultOf(evidence);
        const { written, capsule } = recordGuardrailOutcome(row.file, { ticket_id: ticketId, revision: row.revision, head_sha: row.head_sha, capsule_digest: row.capsule_digest, gate_id: row.gate_id, result, evidence }, { resolveEvidence });
        if (written) store.audit(ticketId, 'guardrail_outcome', `${row.gate_id}:${result}`, null, { capsule_id: row.capsule_id, revision: row.revision, head_sha: row.head_sha, result, evidence_kind: evidence.kind, downgraded: row.enforce && capsule.guardrail?.mode === 'advisory' });
      } catch (e) {
        store.audit(ticketId, 'guardrail_outcome_error', row.gate_id, null, { capsule_id: row.capsule_id, revision: row.revision, head_sha: row.head_sha, error: (e as Error).message.slice(0, 160) });
      }
    }
  }

  /**
   * 独立审查证据回写：FAIL 记 verified_save，PASS 记 false_alarm；证据必须与宿主台账同票、同 revision、同 HEAD。
   * 整票过审时一次定账：过审提交上的 PASS 记误报，`notHead` 用来只取已被返修掉的旧提交上的 FAIL。
   */
  recordReview(store: HufuStore, ticketId: string, dispatchId: string, verdict: 'pass' | 'fail', notHead?: string): void {
    try {
      const record = this.reviewRecord(store, dispatchId, verdict);
      if (!record || record.head_sha === notHead) return;
      const rows = this.outcomeRows(store, ticketId, record.revision, record.head_sha);
      const { reviewer_family, author_family } = record;
      this.apply(store, ticketId, rows, (row) => ({ kind: 'independent_review', review_dispatch_id: dispatchId, reviewer_family: reviewer_family!, author_family: author_family!, verdict, ticket_id: ticketId, revision: row.revision, head_sha: row.head_sha, decided_at: record.decided_at }), (e) => e.kind === 'independent_review' ? this.reviewRecord(store, e.review_dispatch_id, e.verdict!) : null);
    } catch { /* 结局回写失败不影响主链路。 */ }
  }

  /** 人工 approve_override 落定：误报记 false_alarm；授权生效的 enforce 页跌破 0.35 即降回 advisory（封签随之失效摘除）。 */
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

