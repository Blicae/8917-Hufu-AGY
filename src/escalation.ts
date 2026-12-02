import fs from 'node:fs';
import path from 'node:path';
import type { HufuStore } from './store.ts';
import { isSha40, type AuditRecord, type DispatchObservation, type RunnerAdapter } from './types.ts';
import { trustedSummaryPath } from './review-prompt.ts';
import { redactAuditText } from './verify-gate.ts';

interface ArbitrationState {
  ticket_id: string; dispatch_id: string; arbiter: string; host: string; worktree: string; branch: string;
  revision: number; receipt_path: string; prompt_path: string; status: 'pending' | 'done' | 'error'; result?: string;
}
const keyOf = (ticketId: string): string => `escalation_arbitration:${ticketId}`;
const payloadOf = (record: AuditRecord): Record<string, unknown> => {
  try { return JSON.parse(record.payload_json) as Record<string, unknown>; } catch { return {}; }
};
function appendCard(store: HufuStore, state: ArbitrationState, text: string): void {
  const card = store.db.prepare(`SELECT id,body FROM cards WHERE ticket_id=? AND expected_revision=? AND decision IS NULL ORDER BY rowid DESC LIMIT 1`).get(state.ticket_id, state.revision) as { id: string; body: string } | undefined;
  if (!card || card.body.includes(text)) return;
  store.db.prepare(`UPDATE cards SET body=? WHERE id=? AND decision IS NULL`).run(`${card.body}\n\n${text}`, card.id);
}
function observationText(obs: DispatchObservation, state: ArbitrationState): string {
  let file = '';
  try {
    const trusted = trustedSummaryPath(obs.review?.summary_path, state.receipt_path);
    if (trusted) file = fs.readFileSync(trusted, 'utf8');
  } catch {}
  return redactAuditText(file || obs.summary || obs.error_code || '仲裁器未返回意见').trim().slice(0, 6000);
}
function settle(store: HufuStore, state: ArbitrationState, obs: DispatchObservation): void {
  if (store.getMetaJson<ArbitrationState>(keyOf(state.ticket_id))?.status !== 'pending') return;
  const result = observationText(obs, state), status = obs.kind === 'error' ? 'error' : 'done';
  store.tx(() => {
    const next = { ...state, status, result };
    store.setMetaJson(keyOf(state.ticket_id), next);
    appendCard(store, state, `会审仲裁结果（${state.arbiter}，只读）：\n${result}`);
    store.audit(state.ticket_id, 'escalation_arbitrate_result', `${state.arbiter}: ${result.slice(0, 200)}`, null, { arbiter: state.arbiter, dispatch_id: state.dispatch_id, status, result, read_only: true });
  });
}

export async function startEscalationArbitration(store: HufuStore, adapter: RunnerAdapter, ticketId: string): Promise<void> {
  if (store.getMetaJson<ArbitrationState>(keyOf(ticketId))) return;
  const t = store.getTicket(ticketId), event = store.why(ticketId).findLast((e) => e.event_type === 'escalation_arbitrate');
  if (!t || t.state !== 'waiting_human' || !event) return;
  const payload = payloadOf(event), arbiter = typeof payload.arbiter === 'string' ? payload.arbiter : '', prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
  if (!arbiter || !prompt) return;
  const safeId = ticketId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64), runDir = path.join(store.dbDir, 'escalations', `${safeId}-${event.seq}`);
  fs.mkdirSync(runDir, { recursive: true });
  const promptPath = path.join(runDir, 'arbitration-prompt.md'), receiptPath = path.join(runDir, 'receipt.json');
  fs.writeFileSync(promptPath, prompt, { encoding: 'utf8', mode: 0o600 });
  const state: ArbitrationState = { ticket_id: ticketId, dispatch_id: `arbitration-${event.seq}`, arbiter, host: t.host, worktree: t.worktree, branch: t.branch, revision: t.revision, receipt_path: receiptPath, prompt_path: promptPath, status: 'pending' };
  store.tx(() => {
    store.setMetaJson(keyOf(ticketId), state);
    appendCard(store, state, `会审仲裁交接：${arbiter} 已收到只读仲裁请求。Prompt：${promptPath}；回执：${receiptPath}。`);
  });
  let obs: DispatchObservation;
  try {
    obs = await adapter.start({ schema_version: 1, ticket_id: ticketId, dispatch_id: state.dispatch_id, revision: t.revision, host: t.host, worktree: t.worktree, branch: t.branch, prompt_path: promptPath, receipt_path: receiptPath, executor: arbiter, role: 'review', author_family: t.author_family ?? undefined, base_sha: t.base_sha, ...(isSha40(t.head_sha) ? { head_sha: t.head_sha } : {}) });
  } catch (error) {
    obs = { schema_version: 1, dispatch_id: state.dispatch_id, remote: 'dead', kind: 'error', summary: error instanceof Error ? error.message : String(error) };
  }
  if (obs.remote === 'dead') settle(store, state, obs);
}

export async function syncEscalationArbitrations(store: HufuStore, adapter: RunnerAdapter, ticketIds: readonly string[]): Promise<boolean> {
  let changed = false;
  for (const ticketId of ticketIds) {
    const state = store.getMetaJson<ArbitrationState>(keyOf(ticketId));
    if (!state || state.status !== 'pending') continue;
    const obs = await adapter.status(state.dispatch_id, state.host, state.receipt_path).catch(() => null);
    if (obs?.remote !== 'dead') continue;
    settle(store, state, obs); changed = true;
  }
  return changed;
}
