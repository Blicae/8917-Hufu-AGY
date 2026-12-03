import fs from 'node:fs';
import type { GuardrailAudit, GuardrailRun, GuardrailRuntime } from './guardrail-runtime.ts';
import type { HufuStore } from './store.ts';
import type { TicketRecord } from './types.ts';

export interface DispatchGuardrailInput {
  ticket: TicketRecord; chosen: string; promptPath: string; store: HufuStore; runtime: GuardrailRuntime; audit: GuardrailAudit;
  family(executor: string): string; escalationExpert(): string | undefined;
}
export interface DispatchGuardrailPrepared {
  chosen: string; routeSuffix: string; reason?: string; base: string; revPend: string[]; extPend: string[]; capsuleRun: GuardrailRun;
}

export function prepareDispatchGuardrails(input: DispatchGuardrailInput): DispatchGuardrailPrepared {
  const { ticket: t, store, runtime, audit } = input;
  const base = fs.existsSync(input.promptPath) ? fs.readFileSync(input.promptPath, 'utf8') : t.title;
  const pend = JSON.parse(t.pending_input_json || '[]') as string[];
  const appended = new Set(store.why(t.id).filter((e) => e.event_type === 'append').map((e) => {
    try { return String((JSON.parse(e.payload_json) as { text?: string }).text ?? ''); } catch { return ''; }
  }).filter(Boolean));
  const revPend = pend.filter((p) => p.startsWith('review_fail:') && !appended.has(p)), extPend = pend.filter((p) => !revPend.includes(p));
  const text = `${t.title}\n${base}\n${revPend.join('\n')}`;
  let chosen = input.chosen, routeSuffix = '';
  const run = (): GuardrailRun => runtime.run(t, 'pre_dispatch', text, store, audit, { engines: [chosen], current_family: input.family(chosen), error_text: revPend.join('\n') });
  let capsuleRun = run();
  if (capsuleRun.blocked) {
    runtime.park(t, 'pre_dispatch', capsuleRun.blocked, store, audit);
    return { chosen, routeSuffix, reason: `guardrail:${capsuleRun.blocked.gate_id}`, base, revPend, extPend, capsuleRun };
  }
  if (capsuleRun.escalate) {
    const expert = input.escalationExpert();
    if (expert && input.family(expert) !== capsuleRun.escalate.exclude_family) {
      chosen = expert; routeSuffix = `|guardrail_escalate:${capsuleRun.escalate.gate_id}`;
      capsuleRun = run();
    }
  }
  if (capsuleRun.blocked) {
    runtime.park(t, 'pre_dispatch', capsuleRun.blocked, store, audit);
    return { chosen, routeSuffix, reason: `guardrail:${capsuleRun.blocked.gate_id}`, base, revPend, extPend, capsuleRun };
  }
  return { chosen, routeSuffix, base, revPend, extPend, capsuleRun };
}
