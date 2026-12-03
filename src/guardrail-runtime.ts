import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { capsulesRoot } from './capsules-crypto.ts';
import { detectDepMajor, selectCapsules, type Capsule, type CapsuleQuery } from './capsules.ts';
import { capsuleContentDigest } from './capsules-crypto.ts';
import {
  evaluateGuardrail, recordGuardrailOutcome,
  type GuardrailAuthorization, type GuardrailCheck, type GuardrailContext, type GuardrailDecision,
  type GuardrailErrorRevision, type GuardrailOutcome, type GuardrailPhase, type GuardrailRule,
} from './guardrails.ts';
import type { HufuStore } from './store.ts';
import { isSha40, type TicketRecord } from './types.ts';

export type GuardrailAudit = (ticketId: string, event: string, summary: string, dispatchId?: string | null, payload?: unknown) => void;
export interface GuardrailRuntimeOptions { root?: string; authorizations?: readonly GuardrailAuthorization[] }
export interface GuardrailRun {
  capsules: Capsule[]; markdown: string; decisions: GuardrailDecision[];
  blocked?: GuardrailDecision; escalate?: GuardrailDecision;
}
interface RunExtra {
  head_sha?: string | null; current_family?: string; engines?: readonly string[];
  error_text?: string; verify_output?: string;
}
interface DecisionPayload {
  capsule_id: string; status: string; revision: number; head_sha: string; capsule_digest: string;
  gate_id: string; phase: GuardrailPhase; action: string;
}

const commandCheckIds = (argv: readonly string[]): string[] => {
  const ids = new Set<string>([argv.join(' ')]);
  if ((argv[0] === 'npm' || argv[0] === 'pnpm' || argv[0] === 'yarn') && argv[1] === 'run' && argv[2]) ids.add(argv[2]);
  if ((argv[0] === 'npm' || argv[0] === 'pnpm') && argv[1] === 'test') ids.add('test');
  if (argv.includes('--test') || argv.some((x) => /(?:^|\/)node:test$/.test(x))) ids.add('test');
  if (argv.some((x) => /(?:^|\/)tsc(?:\.cmd)?$/.test(x)) || argv.includes('typecheck')) ids.add('typecheck');
  return [...ids];
};
const ticketChecks = (t: TicketRecord, phase: GuardrailPhase, verified: boolean): GuardrailCheck[] => (t.verify_commands ?? []).flatMap((argv) => commandCheckIds(argv).map((check_id) => ({
  check_id, trusted: true, status: phase === 'pre_dispatch' || !verified ? 'declared' : 'passed',
})));
const git = (worktree: string, args: string[]): string => execFileSync('git', ['-C', worktree, '-c', 'safe.directory=*', ...args], {
  encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024,
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'ignore'],
});
const payloadOf = (text: string): Record<string, unknown> => {
  try { const value = JSON.parse(text) as unknown; return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
  catch { return {}; }
};
const unknown = (rule: GuardrailRule, reason: string): GuardrailDecision => ({
  gate_id: rule.gate_id, mode: rule.mode, effective_mode: 'advisory', action: 'unknown', reason,
});

export class GuardrailRuntime {
  readonly root: string;
  private readonly repo: string;
  private readonly configured: readonly GuardrailAuthorization[];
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
  private errorHistory(store: HufuStore, ticketId: string): GuardrailErrorRevision[] {
    const rows = store.db.prepare(`SELECT a.payload_json,a.summary,d.revision,d.family FROM audit_log a JOIN dispatches d ON d.dispatch_id=a.dispatch_id WHERE a.ticket_id=? AND a.event_type='review_verdict' AND a.summary LIKE '%:fail'`).all(ticketId) as Array<{ payload_json: string; summary: string; revision: number; family: string }>;
    return rows.map((r) => {
      const p = payloadOf(r.payload_json);
      return { revision: r.revision, family: r.family, error_text: String(p.full_summary ?? p.summary ?? r.summary) };
    });
  }
  private context(t: TicketRecord, phase: GuardrailPhase, store: HufuStore, extra: RunExtra): { context: GuardrailContext; gitUnavailable: boolean } {
    const head = extra.head_sha ?? t.head_sha ?? t.reviewed_sha;
    let verifyOutput = extra.verify_output, verified = false;
    if (head) {
      const row = store.db.prepare(`SELECT payload_json FROM audit_log WHERE ticket_id=? AND event_type='verify_passed' ORDER BY seq DESC LIMIT 1`).get(t.id) as { payload_json: string } | undefined;
      const p = row ? payloadOf(row.payload_json) : {};
      verified = p.revision === t.revision && p.head_sha === head;
      if (verified && verifyOutput === undefined && typeof p.verify_output === 'string') verifyOutput = p.verify_output;
    }
    const base: GuardrailContext = {
      phase, revision: t.revision, checks: ticketChecks(t, phase, verified), verify_output: verifyOutput,
      error_text: extra.error_text, error_history: this.errorHistory(store, t.id), current_family: extra.current_family,
    };
    if (phase === 'pre_dispatch') return { context: { ...base, files: t.allowed_files ?? [] }, gitUnavailable: false };
    if (t.host !== 'local' || !isSha40(t.base_sha) || !isSha40(head)) return { context: base, gitUnavailable: true };
    try {
      const range = `${t.base_sha}..${head}`;
      const names = git(t.worktree, ['diff', '--no-renames', '--name-only', '-z', range, '--']);
      const diff = git(t.worktree, ['diff', '--no-renames', '--unified=0', range, '--']);
      return { context: { ...base, files: names.split('\0').filter(Boolean), diff }, gitUnavailable: false };
    } catch { return { context: base, gitUnavailable: true }; }
  }
  run(t: TicketRecord, phase: GuardrailPhase, text: string, store: HufuStore, audit: GuardrailAudit, extra: RunExtra = {}): GuardrailRun {
    const { context, gitUnavailable } = this.context(t, phase, store, extra);
    const query: CapsuleQuery = {
      ...(this.root ? { root: this.root } : {}), text, files: context.files,
      engines: extra.engines, dep_major: detectDepMajor(t.worktree),
    };
    const selected = selectCapsules(query), authorizations = this.authorizations();
    const decisions = selected.capsules.filter((c) => c.guardrail).map((capsule) => {
      const rule = capsule.guardrail!;
      const decision = gitUnavailable && rule.predicate !== 'same_error_fingerprint_escalate'
        ? unknown(rule, 'git_diff_unavailable')
        : evaluateGuardrail(rule, context, { repo: this.repo, root: this.root, capsule, authorizations });
      if (decision.action !== 'allow') {
        const head = extra.head_sha ?? t.head_sha ?? t.reviewed_sha ?? '';
        audit(t.id, 'guardrail_decision', `${rule.gate_id}:${decision.action}`, null, {
          capsule_id: capsule.capsule_id, status: capsule.status, revision: t.revision, head_sha: head,
          capsule_digest: capsuleContentDigest(capsule), gate_id: rule.gate_id, phase,
          action: decision.action, reason: decision.reason, enforcement_reason: decision.enforcement_reason,
          fingerprint: decision.fingerprint, exclude_family: decision.exclude_family,
        });
      }
      return decision;
    });
    return { ...selected, decisions, blocked: decisions.find((d) => d.action === 'block'), escalate: decisions.find((d) => d.action === 'escalate') };
  }
  park(t: TicketRecord, phase: GuardrailPhase, decision: GuardrailDecision, store: HufuStore, audit: GuardrailAudit): boolean {
    return store.tx(() => {
      const cur = store.getTicket(t.id);
      if (!cur || cur.revision !== t.revision || cur.state !== 'queued' || store.isStopIntentLive(t.id)) return false;
      cur.state = 'waiting_human'; store.saveTicket(cur);
      store.putCard({
        id: `card:${t.id}:gate_cap:${cur.revision}`, ticket_id: t.id, expected_revision: cur.revision,
        kind: 'ask', title: '声明式护栏阻止推进',
        body: `护栏 ${decision.gate_id} 在 ${phase} 命中：${decision.reason ?? '变更不符合已授权规则'}。请修复后重试，或由仓主撤销对应授权。`,
        options_json: JSON.stringify(['retry_impl', 'stop']), decision: null, decided_at: null,
      });
      audit(t.id, 'gate_reject', `guardrail:${decision.gate_id}`, null, { gate_id: decision.gate_id, phase, revision: cur.revision, head_sha: t.head_sha });
      return true;
    });
  }
  private outcomeRows(store: HufuStore, ticketId: string, revision: number, headSha: string, phase?: GuardrailPhase): DecisionPayload[] {
    const seen = new Set<string>(), rows: DecisionPayload[] = [];
    for (const event of store.why(ticketId)) {
      if (event.event_type !== 'guardrail_decision') continue;
      const p = payloadOf(event.payload_json);
      if (p.revision !== revision || p.head_sha !== headSha || (phase && p.phase !== phase) || (p.action !== 'advise' && p.action !== 'block')) continue;
      if (typeof p.capsule_id !== 'string' || typeof p.capsule_digest !== 'string' || typeof p.gate_id !== 'string' || typeof p.phase !== 'string') continue;
      const row = p as unknown as DecisionPayload, key = `${row.capsule_digest}:${row.gate_id}`;
      if (!seen.has(key)) { seen.add(key); rows.push(row); }
    }
    return rows;
  }
  private apply(store: HufuStore, ticketId: string, rows: readonly DecisionPayload[], result: GuardrailOutcome['result'], evidence: GuardrailOutcome['evidence']): void {
    for (const row of rows) {
      const file = path.join(this.root ?? '', row.status === 'draft' ? 'drafts' : '', `${row.capsule_id}.json`);
      try {
        const written = recordGuardrailOutcome(file, { ticket_id: ticketId, revision: row.revision, head_sha: row.head_sha, capsule_digest: row.capsule_digest, gate_id: row.gate_id, result, evidence });
        if (written.written) store.audit(ticketId, 'guardrail_outcome', `${row.gate_id}:${result}`, null, { capsule_id: row.capsule_id, revision: row.revision, head_sha: row.head_sha, result });
      } catch (e) {
        store.audit(ticketId, 'guardrail_outcome_error', row.gate_id, null, { capsule_id: row.capsule_id, error: (e as Error).message.slice(0, 160) });
      }
    }
  }
  recordReview(store: HufuStore, t: TicketRecord, dispatchId: string, reviewerFamily: string, verdict: 'fail'): void {
    if (!isSha40(t.head_sha) || !t.author_family || reviewerFamily === t.author_family) return;
    const evidence = store.db.prepare(`SELECT 1 AS ok FROM audit_log WHERE ticket_id=? AND dispatch_id=? AND event_type='review_verdict' AND summary LIKE '%:fail'`).get(t.id, dispatchId);
    if (!evidence) return;
    const rows = this.outcomeRows(store, t.id, t.revision, t.head_sha, 'pre_review');
    this.apply(store, t.id, rows, 'verified_save', {
      kind: 'independent_review', ticket_id: t.id, revision: t.revision, head_sha: t.head_sha,
      reviewer_family: reviewerFamily, author_family: t.author_family, reference: dispatchId,
    });
  }
  recordOverride(store: HufuStore, ticketId: string, cardId: string, actor: string): void {
    const card = store.db.prepare('SELECT expected_revision,decision FROM cards WHERE id=? AND ticket_id=?').get(cardId, ticketId) as { expected_revision: number; decision: string | null } | undefined;
    const t = store.getTicket(ticketId);
    if (!card || card.decision !== 'approve_override' || !t || !isSha40(t.reviewed_sha)) return;
    const override = store.why(ticketId).some((e) => e.event_type === 'owner_override' && e.summary === t.reviewed_sha && payloadOf(e.payload_json).card_id === cardId);
    if (!override) return;
    const rows = this.outcomeRows(store, ticketId, card.expected_revision, t.reviewed_sha, 'pre_review');
    this.apply(store, ticketId, rows, 'false_alarm', {
      kind: 'approve_override', actor, ticket_id: ticketId, revision: card.expected_revision, head_sha: t.reviewed_sha, reference: cardId,
    });
  }
}
