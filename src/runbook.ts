import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HufuStore } from './store.ts';
import { isSha40, type AuditRecord, type DispatchObservation, type DisplayTerms, type RunbookRule, type RunnerAdapter } from './types.ts';
import { trustedSummaryPath } from './review-prompt.ts';
import { redactAuditText } from './verify-gate.ts';

export const DEFAULT_DISPLAY_TERMS: DisplayTerms = { autopilot: '无人值守', report: '战报', capsules: '经验规则', sparks: '灵感匣', counsel: '虎符参谋', runbook: '值守手册' };
const EN_TERMS: DisplayTerms = { autopilot: 'Autopilot', report: 'Report', capsules: 'Capsules', sparks: 'Sparks', counsel: 'Counsel', runbook: 'Runbook' };
const TERM_KEYS = Object.keys(DEFAULT_DISPLAY_TERMS) as Array<keyof DisplayTerms>;
const cleanLabel = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const label = value.trim();
  return label && [...label].length <= 32 && !/[\x00-\x1f\x7f<>]/.test(label) ? label : undefined;
};

export function resolveDisplayTerms(overrides: Partial<DisplayTerms> = {}, locale = 'zh'): DisplayTerms {
  const out = { ...(/^en(?:[-_]|$)/i.test(locale) ? EN_TERMS : DEFAULT_DISPLAY_TERMS) };
  for (const key of TERM_KEYS) out[key] = cleanLabel(overrides?.[key]) ?? out[key];
  return out;
}

export type RedlineCategory = 'credentials' | 'security' | 'destructive';
export type RedlineResult = { blocked: false } | { blocked: true; category: RedlineCategory; reason: string };
const CREDENTIAL_RE = /-----BEGIN [^-]*PRIVATE KEY-----|\b(?:access[ _-]?token|api[ _-]?key|secret[ _-]?key|private[ _-]?key|password|credentials?)\b|凭据|私钥|密钥|访问令牌|密码/i;
const SECURITY_RE = /\b(?:security|bypass|injection|auth|authentication|authorization|signature)\b|安全漏洞|安全风险|越权|权限绕过|注入|签名(?:绕过|伪造)/i;
const DESTRUCTIVE_RE = /\b(?:merge conflict|data loss|destructive operation|force push|rm\s+-rf|reset\s+--hard|drop\s+(?:table|database))\b|破坏性操作|合入冲突|合并冲突|数据丢失|不可恢复|删除[^\n]{0,24}数据/i;

export function isHardRedlineBlocked(input: unknown): RedlineResult {
  const text = typeof input === 'string' ? input : JSON.stringify(input) ?? '';
  if (CREDENTIAL_RE.test(text)) return { blocked: true, category: 'credentials', reason: '凭据或密钥风险必须交人工处置' };
  if (SECURITY_RE.test(text) || (/\[P0\]/i.test(text) && /安全|security/i.test(text))) return { blocked: true, category: 'security', reason: '明确安全漏洞必须交人工处置' };
  if (DESTRUCTIVE_RE.test(text)) return { blocked: true, category: 'destructive', reason: '破坏性操作、合入冲突或数据丢失必须交人工处置' };
  return { blocked: false };
}

export interface RunbookMatchContext {
  trigger: RunbookRule['trigger']; text?: string; paths?: string[]; changed_files?: string[]; tags?: string[];
  counts?: Record<string, number>; used_counts?: Record<string, number>;
}
const normPath = (value: string): string => value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
const nonEmptyStrings = (value: unknown): string[] => Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim()) : [];

export function matchRunbookRule(rules: readonly RunbookRule[], ctx: RunbookMatchContext): RunbookRule | null {
  if (isHardRedlineBlocked(ctx.text ?? '').blocked) return null;
  const paths = (ctx.paths ?? ctx.changed_files ?? []).map(normPath), tags = new Set(ctx.tags ?? []);
  const counts = ctx.counts ?? ctx.used_counts ?? {};
  for (const rule of rules) {
    if (rule.enabled === false || rule.trigger !== ctx.trigger) continue;
    const used = Number(counts[rule.id] ?? 0);
    if (rule.max_auto !== undefined && (!Number.isFinite(used) || used >= Math.max(0, rule.max_auto))) continue;
    const prefixes = nonEmptyStrings(rule.path_prefixes).map(normPath);
    if (prefixes.length && !prefixes.some((prefix) => paths.some((file) => file === prefix || file.startsWith(`${prefix}/`)))) continue;
    const requiredTags = nonEmptyStrings(rule.tags);
    if (requiredTags.length && !requiredTags.some((tag) => tags.has(tag))) continue;
    return rule;
  }
  return null;
}

export interface CardAuditLike { event_type: string; summary: string; payload_json: string | Record<string, unknown>; created_at?: string; }
export function runbookTriggerForCard(cardId: string, text = ''): RunbookRule['trigger'] | null {
  if (/^card:.+:same_head:\d+$/.test(cardId) && /(?:^|[\s/'"(（])tests?\//i.test(text)) return 'test_scope_expand';
  if (/review_cap/i.test(cardId)) return 'review_cap_non_blocker';
  const gateCap = /^card:.+:gate_cap:\d+$/.test(cardId);
  if (gateCap && /scope_violation/i.test(text)) return 'scope_violation';
  if (gateCap && /verify_timeout|verification timed out|timed out|校验超时/i.test(`${cardId}\n${text}`)) return 'verify_timeout';
  if (/review_stuck|review_error/i.test(cardId)) return 'review_error';
  return null;
}
const ACTIONS = new Set<RunbookRule['action']>(['retry_review', 'retry_impl', 'escalate', 'approve_override', 'expand_test_scope']);
const onlyTestPaths = (paths: readonly string[]): boolean => paths.length > 0 && paths.every((p) => /^tests?\//.test(normPath(p)));
function payloadOf(record: CardAuditLike): Record<string, unknown> {
  if (typeof record.payload_json !== 'string') return record.payload_json;
  try { const value = JSON.parse(record.payload_json) as unknown; return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
  catch { return {}; }
}

function currentFailedReviews(records: readonly AuditRecord[]): AuditRecord[] {
  const fails = records.filter((record) => record.event_type === 'review_verdict' && record.summary.endsWith(':fail'));
  const head = fails.length ? payloadOf(fails[fails.length - 1]!).head : undefined;
  if (typeof head === 'string' && isSha40(head)) return fails.filter((record) => payloadOf(record).head === head);
  const out: AuditRecord[] = [];
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i]!;
    if (record.event_type === 'ready' || record.event_type === 'merged' || record.event_type === 'owner_override' || (record.event_type === 'review_verdict' && record.summary.endsWith(':pass'))) break;
    if (record.event_type === 'review_verdict' && record.summary.endsWith(':fail')) out.push(record);
  }
  return out;
}
/** 当前裁决的全部失败审查路径。双审不能只看最后一份，否则生产文件越界会被后一份纯测试摘要盖掉。 */
export function extractRoundFailurePaths(records: readonly AuditRecord[]): string[] {
  const out = new Set<string>();
  for (const record of currentFailedReviews(records)) for (const file of extractIncidentPaths([record], 'review_cap_non_blocker')) out.add(file);
  return [...out];
}

const TRIGGERS = new Set<RunbookRule['trigger']>(['review_error', 'scope_violation', 'verify_timeout', 'review_cap_non_blocker', 'test_scope_expand']);
function coerceRunbookCandidate(value: unknown): RunbookRule | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rule = value as Record<string, unknown>, id = typeof rule.id === 'string' ? rule.id.trim() : '';
  const trigger = String(rule.trigger) as RunbookRule['trigger'], action = String(rule.action) as RunbookRule['action'];
  if (!id || [...id].length > 128 || !TRIGGERS.has(trigger) || !ACTIONS.has(action)) return null;
  const path_prefixes = nonEmptyStrings(rule.path_prefixes).slice(0, 32), tags = nonEmptyStrings(rule.tags).slice(0, 32);
  const maxAuto = typeof rule.max_auto === 'number' && Number.isInteger(rule.max_auto) && rule.max_auto >= 0 ? Math.min(rule.max_auto, 1000) : undefined;
  return { id, trigger, action, ...(maxAuto !== undefined ? { max_auto: maxAuto } : {}), ...(typeof rule.note === 'string' && rule.note.trim() ? { note: rule.note.trim().slice(0, 2000) } : {}), ...(path_prefixes.length ? { path_prefixes } : {}), ...(tags.length ? { tags } : {}), ...(rule.enabled === false ? { enabled: false } : {}), ...(typeof rule.created_at === 'string' ? { created_at: rule.created_at } : {}) };
}
const candidateSignature = (rule: RunbookRule): string => JSON.stringify([rule.trigger, rule.action, (rule.path_prefixes ?? []).map(normPath).sort(), [...(rule.tags ?? [])].sort()]);
/** 跨轮保留尚未写入值守手册的候选。已有同签名规则视为已采纳，不再占待沉淀名额。 */
export function retainPendingRunbookCandidates(carried: unknown, fresh: readonly RunbookRule[], adopted: readonly RunbookRule[]): RunbookRule[] {
  const adoptedKeys = new Set(adopted.map(candidateSignature)), seen = new Set<string>(), out: RunbookRule[] = [];
  const pending = (Array.isArray(carried) ? carried : []).map(coerceRunbookCandidate).filter((rule): rule is RunbookRule => Boolean(rule) && !adoptedKeys.has(candidateSignature(rule!)));
  for (const rule of [...pending, ...fresh]) {
    const key = candidateSignature(rule);
    if (seen.has(key)) continue;
    seen.add(key); out.push(rule);
  }
  return out;
}

export function extractIncidentPaths(records: readonly AuditRecord[], trigger: RunbookRule['trigger'] | null): string[] {
  const event = trigger === 'scope_violation' ? 'scope_violation' : trigger === 'verify_timeout' ? 'verify_failed' : trigger === 'review_cap_non_blocker' ? 'review_verdict' : trigger === 'review_error' ? 'review_error' : '';
  const incident = records.findLast((record) => record.event_type === event && (event !== 'review_verdict' || record.summary.endsWith(':fail')));
  if (!incident) return [];
  const payload = payloadOf(incident), out = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const raw = value.trim().replace(/\\/g, '/').replace(/:\d+(?::\d+)?$/, '').replace(/^[.,;'\"`([{]+|[.,;'\"`)\]}]+$/g, '');
    const normalized = normPath(raw);
    if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized) || normalized.split('/').includes('..') || /^https?:\/\//i.test(normalized)) return;
    out.add(normalized);
  };
  for (const key of ['outside', 'paths', 'files', 'changed_files', 'failed_files']) {
    const value = payload[key];
    if (Array.isArray(value)) for (const item of value) add(item);
  }
  for (const key of ['path', 'file', 'file_path']) add(payload[key]);
  const text = [payload.full_summary, payload.summary, payload.reason, incident.summary].filter((x): x is string => typeof x === 'string').join('\n');
  for (const match of text.matchAll(/(?:^|[\s`'"(（])((?:[\p{L}\p{N}_.@-]+\/)+[\p{L}\p{N}_.@-]+(?::\d+(?::\d+)?)?)/gmu)) add(match[1]);
  return [...out];
}

export function hasExplicitNonBlockerEvidence(records: readonly CardAuditLike[]): boolean {
  const failures = records.filter((record) => record.event_type === 'review_verdict' && record.summary.endsWith(':fail'));
  return failures.length > 0 && failures.every((record) => {
    const payload = payloadOf(record), severity = String(payload.max_severity ?? '');
    return payload.has_blocker === false && ['P2', 'SUGGEST'].includes(severity);
  });
}

export function extractRunbookCandidates(records: readonly CardAuditLike[]): RunbookRule[] {
  const out: RunbookRule[] = [], seen = new Set<string>();
  for (const record of records) {
    if (record.event_type !== 'decide_card' || !ACTIONS.has(record.summary as RunbookRule['action'])) continue;
    const payload = payloadOf(record), id = typeof payload.id === 'string' ? payload.id : typeof payload.card_id === 'string' ? payload.card_id : '';
    const body = [payload.title, payload.body, payload.text].filter((x): x is string => typeof x === 'string').join('\n');
    const evidence = [body, payload.evidence_text].filter((x): x is string => typeof x === 'string').join('\n');
    const baseTrigger = runbookTriggerForCard(id, evidence), path_prefixes = nonEmptyStrings(payload.path_prefixes ?? payload.paths), tags = nonEmptyStrings(payload.tags);
    const testExpand = record.summary === 'retry_impl' && (baseTrigger === 'test_scope_expand' || baseTrigger === 'scope_violation') && onlyTestPaths(path_prefixes);
    const trigger = testExpand ? 'test_scope_expand' as const : baseTrigger;
    if (payload.production_overreach === true && baseTrigger === 'test_scope_expand') continue;
    if (!trigger || isHardRedlineBlocked(evidence).blocked || (trigger === 'review_cap_non_blocker' && payload.non_blocker !== true)) continue;
    const action = testExpand ? 'expand_test_scope' as const : record.summary as RunbookRule['action'];
    const key = JSON.stringify([trigger, action, path_prefixes, tags]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: `candidate:${(id || record.created_at || String(out.length + 1)).replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 96)}`, trigger, action, max_auto: 1, ...(typeof payload.note === 'string' && payload.note.trim() ? { note: payload.note.trim().slice(0, 2000) } : {}), ...(path_prefixes.length ? { path_prefixes } : {}), ...(tags.length ? { tags } : {}), ...(record.created_at ? { created_at: record.created_at } : {}) });
  }
  return out;
}

export function parseRunbookRules(value: unknown): RunbookRule[] {
  const raw = Array.isArray(value) ? value : value && typeof value === 'object' && Array.isArray((value as { rules?: unknown }).rules) ? (value as { rules: unknown[] }).rules : [];
  const out: RunbookRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rule = item as Record<string, unknown>, id = cleanLabel(rule.id), trigger = String(rule.trigger) as RunbookRule['trigger'], action = String(rule.action) as RunbookRule['action'];
    if (!id || !['review_error', 'scope_violation', 'verify_timeout', 'review_cap_non_blocker', 'test_scope_expand'].includes(trigger) || !ACTIONS.has(action)) continue;
    const maxAuto = typeof rule.max_auto === 'number' && Number.isInteger(rule.max_auto) && rule.max_auto >= 0 ? Math.min(rule.max_auto, 1000) : undefined;
    out.push({ id, trigger, action, ...(maxAuto !== undefined ? { max_auto: maxAuto } : {}), ...(typeof rule.note === 'string' && rule.note.trim() ? { note: rule.note.trim().slice(0, 2000) } : {}), ...(nonEmptyStrings(rule.path_prefixes).length ? { path_prefixes: nonEmptyStrings(rule.path_prefixes).slice(0, 32) } : {}), ...(nonEmptyStrings(rule.tags).length ? { tags: nonEmptyStrings(rule.tags).slice(0, 32) } : {}), ...(rule.enabled === false ? { enabled: false } : {}), ...(typeof rule.created_at === 'string' ? { created_at: rule.created_at } : {}) });
  }
  return out;
}

export function readRunbookRules(): RunbookRule[] {
  const file = process.env.HUFU_RUNBOOK_PATH || path.join(os.homedir(), '.hufu', 'runbook.json');
  try {
    if (!fs.lstatSync(file).isFile() || fs.statSync(file).size > 262144) return [];
    return parseRunbookRules(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown);
  } catch { return []; }
}

export function runbookAutoCounts(records: readonly CardAuditLike[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of records) {
    if (record.event_type !== 'runbook_auto') continue;
    const id = payloadOf(record).rule_id;
    if (typeof id === 'string') counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
}

export interface EscalationChartInput {
  ticket_id?: string; objective: string; allowed_files?: string[]; previous_executor: string; previous_family: string;
  diff_stat?: string; gate_failures?: string[]; blocking_reviews: string[];
}
const clip = (value: unknown, max: number): string => [...String(value ?? '').trim()].slice(0, max).join('');
const list = (items: readonly string[] | undefined, max: number): string => items?.length ? items.map((item) => `- ${clip(item, max)}`).join('\n') : '- （无）';

export function buildEscalationChart(input: EscalationChartInput): string {
  return [
    `# 异族专家急诊病历本${input.ticket_id ? ` (${clip(input.ticket_id, 80)})` : ''}`,
    `## 原工单最小目标与边界\n- 目标：${clip(input.objective, 1600)}\n- allowed_files：${input.allowed_files?.length ? input.allowed_files.map((x) => clip(x, 256)).join(', ') : '未额外限制（仍不得扩大工单范围）'}`,
    `## 前任完整病历\n- 前任执行器 / 家族：${clip(input.previous_executor, 120)} / ${clip(input.previous_family, 80)}\n### git diff --stat 摘要\n${clip(input.diff_stat || '（不可用）', 5000)}\n### 门禁失败\n${list(input.gate_failures, 2400)}\n### 完整阻塞评审正文\n${list(input.blocking_reviews, 6000)}`,
    '## 外科手术铁律\n- 禁止推倒重写，直击前任盲区做最小外科修补。\n- 严守原工单 allowed_files，不顺手重构、不扩大范围。\n- 通过定向校验并提交后立即退出，不做全仓回归或额外清理。',
  ].join('\n\n');
}

export function buildArbitrationPrompt(input: { objective: string; blocking_review: string; expert_summary?: string; diff_stat?: string }): string {
  return `# 第二阶只读会审仲裁\n\n- 原目标：${clip(input.objective, 1600)}\n- 专家处置摘要：${clip(input.expert_summary || '（无）', 3000)}\n- diff --stat：${clip(input.diff_stat || '（不可用）', 3000)}\n\n## 待仲裁阻塞原文\n${clip(input.blocking_review, 6000)}\n\n## 仲裁纪律\n- 只读、零改码：不得修改文件、提交代码或放行票据。\n- 核判原阻塞是否属于真实逻辑或安全漏洞（真逻辑/安全洞），还是过度挑刺。\n- 给出证据、结论与最小后续建议；安全红线始终优先，不得静默绕过。`;
}

export function formatRunbookCandidateSection(candidates: readonly RunbookRule[], label = '值守手册'): string {
  if (!candidates.length) return '';
  return [`## ${label}候选规则`, ...candidates.map((rule) => `- ${rule.trigger} → ${rule.action}（最多自动 ${rule.max_auto ?? '不限'} 次${rule.path_prefixes?.length ? `；路径 ${rule.path_prefixes.join(', ')}` : ''}）`)].join('\n');
}


interface ArbitrationState {
  ticket_id: string; dispatch_id: string; arbiter: string; host: string; worktree: string; branch: string;
  revision: number; receipt_path: string; prompt_path: string; status: 'pending' | 'stopping' | 'done' | 'error'; result?: string;
  started_at?: string; unknown_count?: number;
}
const ARBITRATION_TTL_MS = 10 * 60_000, ARBITRATION_UNKNOWN_LIMIT = 3;
const arbitrationKey = (ticketId: string, revision: number): string => `escalation_arbitration:${ticketId}:${revision}`;
const arbitrationExpired = (state: ArbitrationState): boolean => {
  const started = Date.parse(state.started_at ?? '');
  return Number.isFinite(started) && Date.now() - started >= ARBITRATION_TTL_MS;
};
interface ArbitrationEntry { key: string; state: ArbitrationState }
function arbitrationStates(store: HufuStore, ticketIds: readonly string[]): ArbitrationEntry[] {
  const ids = new Set(ticketIds), out: ArbitrationEntry[] = [];
  for (const row of store.db.prepare(`SELECT key,value FROM meta WHERE key LIKE 'escalation_arbitration:%'`).all() as Array<{ key: string; value: string }>) {
    try { const state = JSON.parse(row.value) as ArbitrationState; if (ids.has(state.ticket_id)) out.push({ key: row.key, state }); } catch {}
  }
  return out;
}
export function pendingEscalationArbitrations(store: HufuStore, ticketIds: readonly string[]): number {
  let count = 0;
  for (const id of ticketIds) {
    const t = store.getTicket(id);
    if (t?.state !== 'waiting_human') continue;
    if (arbitrationStates(store, [id]).some(({ state }) => state.revision === t.revision && (state.status === 'pending' || state.status === 'stopping') && !arbitrationExpired(state))) count += 1;
  }
  return count;
}
const arbitrationPayload = (record: AuditRecord): Record<string, unknown> => {
  try { return JSON.parse(record.payload_json) as Record<string, unknown>; } catch { return {}; }
};
function appendArbitrationCard(store: HufuStore, state: ArbitrationState, text: string): void {
  const card = store.db.prepare(`SELECT id,body FROM cards WHERE ticket_id=? AND expected_revision=? AND decision IS NULL ORDER BY rowid DESC LIMIT 1`).get(state.ticket_id, state.revision) as { id: string; body: string } | undefined;
  if (!card || card.body.includes(text)) return;
  store.db.prepare(`UPDATE cards SET body=? WHERE id=? AND decision IS NULL`).run(`${card.body}\n\n${text}`, card.id);
}
function arbitrationObservationText(obs: DispatchObservation, state: ArbitrationState): string {
  let file = '';
  try {
    const trusted = trustedSummaryPath(obs.review?.summary_path, state.receipt_path);
    if (trusted) file = fs.readFileSync(trusted, 'utf8');
  } catch {}
  return redactAuditText(file || obs.summary || obs.error_code || '仲裁器未返回意见').trim().slice(0, 6000);
}
function settleArbitration(store: HufuStore, key: string, state: ArbitrationState, obs: DispatchObservation, cancelled = false): void {
  const result = arbitrationObservationText(obs, state), status = obs.kind === 'error' ? 'error' : 'done';
  store.tx(() => {
    const latest = store.getMetaJson<ArbitrationState>(key);
    if (!latest || latest.dispatch_id !== state.dispatch_id || latest.status !== (cancelled ? 'stopping' : 'pending')) return;
    store.setMetaJson(key, { ...latest, status, result });
    appendArbitrationCard(store, latest, `会审仲裁结果（${latest.arbiter}，只读）：\n${result}`);
    store.audit(latest.ticket_id, 'escalation_arbitrate_result', `${latest.arbiter}: ${result.slice(0, 200)}`, null, { arbiter: latest.arbiter, dispatch_id: latest.dispatch_id, status, result, read_only: true });
  });
}
export function stopEscalationArbitration(store: HufuStore, ticketId: string, reason: string): void {
  store.tx(() => {
    for (const { key, state } of arbitrationStates(store, [ticketId])) {
      if (state.status !== 'pending') continue;
      store.setMetaJson(key, { ...state, status: 'stopping', result: reason, unknown_count: 0 });
      store.audit(ticketId, 'escalation_arbitrate_stop', reason, null, { dispatch_id: state.dispatch_id, revision: state.revision });
    }
  });
}
async function cancelArbitration(store: HufuStore, adapter: RunnerAdapter, entry: ArbitrationEntry, reason: string): Promise<void> {
  const stopping = store.tx(() => {
    const latest = store.getMetaJson<ArbitrationState>(entry.key);
    if (!latest || (latest.status !== 'pending' && latest.status !== 'stopping')) return null;
    const next = { ...latest, status: 'stopping' as const, result: reason, unknown_count: 0 };
    store.setMetaJson(entry.key, next); return next;
  });
  if (!stopping) return;
  const obs = await adapter.cancel(stopping.dispatch_id, stopping.host, stopping.receipt_path).catch(() => ({ remote: 'unknown' as const }));
  if (obs.remote === 'dead') settleArbitration(store, entry.key, stopping, { schema_version: 1, dispatch_id: stopping.dispatch_id, remote: 'dead', kind: 'error', error_code: 'CANCEL_UNKNOWN', summary: reason }, true);
}

export async function startEscalationArbitration(store: HufuStore, adapter: RunnerAdapter, ticketId: string): Promise<void> {
  const t = store.getTicket(ticketId);
  if (!t || arbitrationStates(store, [ticketId]).some(({ state }) => state.revision === t.revision)) return;
  const event = store.why(ticketId).findLast((e) => e.event_type === 'escalation_arbitrate');
  if (t.state !== 'waiting_human' || !event) return;
  const payload = arbitrationPayload(event), arbiter = typeof payload.arbiter === 'string' ? payload.arbiter : '', prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
  if (!arbiter || !prompt) return;
  const safeId = ticketId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64), runDir = path.join(store.dbDir, 'escalations', `${safeId}-${event.seq}`);
  fs.mkdirSync(runDir, { recursive: true });
  const promptPath = path.join(runDir, 'arbitration-prompt.md'), receiptPath = path.join(runDir, 'receipt.json');
  fs.writeFileSync(promptPath, prompt, { encoding: 'utf8', mode: 0o600 });
  const state: ArbitrationState = { ticket_id: ticketId, dispatch_id: `arbitration-${event.seq}`, arbiter, host: t.host, worktree: t.worktree, branch: t.branch, revision: t.revision, receipt_path: receiptPath, prompt_path: promptPath, status: 'pending', started_at: store.now(), unknown_count: 0 };
  store.tx(() => {
    store.setMetaJson(arbitrationKey(ticketId, t.revision), state);
    appendArbitrationCard(store, state, `会审仲裁交接：${arbiter} 已收到只读仲裁请求。Prompt：${promptPath}；回执：${receiptPath}。`);
  });
  let obs: DispatchObservation;
  try {
    obs = await adapter.start({ schema_version: 1, ticket_id: ticketId, dispatch_id: state.dispatch_id, revision: t.revision, host: t.host, worktree: t.worktree, branch: t.branch, prompt_path: promptPath, receipt_path: receiptPath, executor: arbiter, role: 'review', author_family: t.author_family ?? undefined, base_sha: t.base_sha, ...(isSha40(t.head_sha) ? { head_sha: t.head_sha } : {}) });
  } catch (error) {
    obs = { schema_version: 1, dispatch_id: state.dispatch_id, remote: 'dead', kind: 'error', summary: error instanceof Error ? error.message : String(error) };
  }
  if (obs.remote === 'dead') settleArbitration(store, arbitrationKey(ticketId, t.revision), state, obs);
}

export async function syncEscalationArbitrations(store: HufuStore, adapter: RunnerAdapter, ticketIds: readonly string[]): Promise<boolean> {
  let changed = false;
  for (const entry of arbitrationStates(store, ticketIds)) {
    const { key, state } = entry;
    if (state.status !== 'pending' && state.status !== 'stopping') continue;
    if (state.status === 'stopping') { await cancelArbitration(store, adapter, entry, state.result || 'ticket state changed'); changed = true; continue; }
    const t = store.getTicket(state.ticket_id);
    if (!t || t.state !== 'waiting_human' || t.revision !== state.revision || arbitrationExpired(state)) {
      await cancelArbitration(store, adapter, entry, 'arbitration expired or ticket left waiting_human'); changed = true; continue;
    }
    const obs = await adapter.status(state.dispatch_id, state.host, state.receipt_path).catch(() => null);
    if (obs?.remote === 'unknown') {
      const unknownCount = store.tx(() => {
        const latest = store.getMetaJson<ArbitrationState>(key);
        if (latest?.status !== 'pending') return 0;
        const count = (latest.unknown_count ?? 0) + 1;
        store.setMetaJson(key, { ...latest, unknown_count: count }); return count;
      });
      if (unknownCount >= ARBITRATION_UNKNOWN_LIMIT) { await cancelArbitration(store, adapter, entry, 'arbitration status remained unknown'); changed = true; }
      continue;
    }
    store.tx(() => {
      const latest = store.getMetaJson<ArbitrationState>(key);
      if (latest?.status === 'pending' && latest.unknown_count) store.setMetaJson(key, { ...latest, unknown_count: 0 });
    });
    if (obs?.remote !== 'dead') continue;
    settleArbitration(store, key, state, obs); changed = true;
  }
  return changed;
}
