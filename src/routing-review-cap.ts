import { execFileSync } from 'node:child_process';
import { buildArbitrationPrompt, buildEscalationChart, isHardRedlineBlocked } from './runbook.ts';
import type { HufuStore } from './store.ts';
import { pendingLines, redactAuditText } from './verify-gate.ts';
import type { TicketRecord, WorkflowConfig } from './types.ts';

type Audit = (ticketId: string, event: string, summary: string, dispatchId?: string | null, payload?: unknown) => void;
interface ReviewCapDeps {
  store: HufuStore; workflow: WorkflowConfig; maxReview: number; audit: Audit;
  fam(executor: string, host?: string): string;
  escalationExpert(): string | undefined;
  fallbackReviewer(): string | undefined;
  takeoverCardBody(lead: string, actions: string): string;
}

export function reviewCapDiffStat(t: TicketRecord, workflow: WorkflowConfig): string {
  if ((workflow.escalation_rounds ?? 1) < 1 || t.host !== 'local') return '';
  try {
    return execFileSync('git', ['-C', t.worktree, 'diff', '--stat', `${t.base_sha}..${t.head_sha ?? 'HEAD'}`], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim().slice(0, 5000);
  } catch { return ''; }
}

/** 首次满轮优先一次异族外科救场；第二阶在事务外执行只读仲裁并回填意见。无合格通道时保持原人工卡。 */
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
