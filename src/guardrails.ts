// 本模块是 W2 独立纯函数契约层：生产派单/复核/合入接线归下游 T15-W3-WIRE，这里不读取实时授权、不执行 Shell。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateCapsuleAffinity, normalizeErrorText, readCapsule, type Capsule } from './capsules.ts';
import { attestationMatches, capsuleContentDigest, readCapsulePublicKey, scanAndRedactCapsule } from './capsules-crypto.ts';
import { fileMatchesAllowed } from './types.ts';

export type GuardrailPhase = 'pre_dispatch' | 'pre_review' | 'pre_merge' | 'post_outcome';
export type GuardrailMode = 'advisory' | 'enforce';
interface GuardrailBase { schema_version: 1; gate_id: string; phase: GuardrailPhase; mode: GuardrailMode }
export type GuardrailRule = GuardrailBase & (
  | { predicate: 'requires_check'; file_globs: string[]; check_id: string }
  | { predicate: 'diff_regex_forbid' | 'verify_output_regex_forbid'; regex: string }
  | { predicate: 'same_error_fingerprint_escalate'; threshold: number }
);
export interface GuardrailCheck {
  check_id: string; trusted: boolean; passed?: boolean; declared?: boolean;
  status?: 'declared' | 'passed' | 'failed';
}
export interface GuardrailErrorRevision { revision: number; error_text: string; family?: string }
export interface GuardrailContext {
  phase: GuardrailPhase; files?: readonly string[]; diff?: string; verify_output?: string;
  checks?: readonly GuardrailCheck[]; error_text?: string; revision?: number;
  error_history?: readonly GuardrailErrorRevision[]; current_family?: string;
}
export interface GuardrailAuthorization { repo: string; capsule_digest: string; mode: 'enforce' }
export interface GuardrailTrust {
  repo: string; capsule?: Capsule; public_key?: string; root?: string;
  authorizations?: readonly GuardrailAuthorization[];
}
export interface GuardrailDecision {
  gate_id: string; mode: GuardrailMode; effective_mode: GuardrailMode;
  action: 'allow' | 'advise' | 'block' | 'escalate' | 'unknown';
  reason?: string; enforcement_reason?: string; fingerprint?: string; exclude_family?: string;
}

const PHASES = new Set<GuardrailPhase>(['pre_dispatch', 'pre_review', 'pre_merge', 'post_outcome']);
const MODES = new Set<GuardrailMode>(['advisory', 'enforce']);
const BASE_KEYS = ['schema_version', 'gate_id', 'phase', 'mode', 'predicate'];
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const exactKeys = (v: Record<string, unknown>, allowed: readonly string[]): boolean => {
  const keys = Object.keys(v);
  return keys.every((k) => allowed.includes(k)) && allowed.every((k) => BASE_KEYS.includes(k) || k in v);
};
interface Quantifier { length: number; kind: 'unbounded' | 'optional' | 'fixed' | 'ranged'; count?: number }
const quantifierAt = (s: string, at: number): Quantifier | null => {
  const ch = s[at];
  if (ch === '*' || ch === '+') return { length: 1, kind: 'unbounded' };
  if (ch === '?') return { length: 1, kind: 'optional' };
  const brace = /^\{(\d+)(,\d*)?\}/.exec(s.slice(at));
  return brace ? { length: brace[0].length, kind: brace[2] ? 'ranged' : 'fixed', count: Number(brace[1]) } : null;
};
const MAX_UNBOUNDED_QUANTIFIERS = 1, MAX_OPTIONAL_QUANTIFIERS = 4;
const MAX_ALTERNATIONS = 4, MAX_COUNTED_REPEAT = 64;

/**
 * 静态拒绝可致指数回溯的形态：嵌套量词、带量词或重复分支的分组再被量化、相邻重复原子、区间量词 `{n,m}`、反向引用、后顾，
 * 全模式最多 1 个无界量词、4 个可选量词和 4 个分支符，单个定次量词最多重复 64 次。
 * 通过后仅用无多行、无全局状态的原生正则逐行匹配。
 */
export const safeGuardrailRegex = (pattern: string): RegExp | null => {
  if (!pattern || pattern.length > 160 || /[\r\n]/.test(pattern)) return null;
  const groups: Array<{ quantified: boolean; alternation: boolean }> = [];
  let inClass = false, unbounded = 0, optional = 0, alternations = 0;
  let quantifierEnd = -1, lazyUnboundedAt = -1;
  const apply = (q: Quantifier, at: number): boolean => {
    if (at === quantifierEnd || q.kind === 'ranged' || (q.count ?? 0) > MAX_COUNTED_REPEAT) return false;
    if (q.kind === 'unbounded' && ++unbounded > MAX_UNBOUNDED_QUANTIFIERS) return false;
    if (q.kind === 'optional' && ++optional > MAX_OPTIONAL_QUANTIFIERS) return false;
    quantifierEnd = at + q.length;
    if (q.kind === 'unbounded') lazyUnboundedAt = quantifierEnd;
    return true;
  };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      if (/[1-9]/.test(pattern[i + 1] ?? '') || (!inClass && pattern.startsWith('\\k<', i))) return null;
      i++; quantifierEnd = -1; continue;
    }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; quantifierEnd = -1; continue; }
    if (ch === '(') { if (/^\(\?<[=!]/.test(pattern.slice(i, i + 4))) return null; groups.push({ quantified: false, alternation: false }); quantifierEnd = -1; continue; }
    if (ch === '|') {
      if (++alternations > MAX_ALTERNATIONS) return null;
      if (groups.length) groups[groups.length - 1]!.alternation = true;
      continue;
    }
    if (ch === ')') {
      const group = groups.pop();
      if (!group) return null;
      const q = quantifierAt(pattern, i + 1);
      if (q && (group.quantified || group.alternation)) return null;
      if (q && !apply(q, i + 1)) return null;
      if (q) i += q.length;
      if (groups.length && (q || group.quantified || group.alternation)) {
        groups[groups.length - 1]!.quantified ||= !!q || group.quantified;
        groups[groups.length - 1]!.alternation ||= group.alternation;
      }
      continue;
    }
    const q = quantifierAt(pattern, i);
    if (!q) { quantifierEnd = -1; continue; }
    if (ch === '?' && i === lazyUnboundedAt) { quantifierEnd = i + 1; continue; }
    if (!apply(q, i)) return null;
    if (groups.length) groups[groups.length - 1]!.quantified = true;
    i += q.length - 1;
  }
  if (inClass || groups.length) return null;
  const q = String.raw`(?:[*+?]|\{\d+\})`, atom = String.raw`(?:\\.|\[(?:\\.|[^\\]])*\]|[^\\])`;
  if (new RegExp(`${q}${atom}${q}`).test(pattern)) return null;
  try { return new RegExp(pattern, 'i'); } catch { return null; }
};

export function validateGuardrailRule(value: unknown): string | null {
  if (!isRecord(value)) return 'rule_not_object';
  if (value.schema_version !== 1 || typeof value.gate_id !== 'string' || !value.gate_id) return 'invalid_rule_identity';
  if (!PHASES.has(value.phase as GuardrailPhase) || !MODES.has(value.mode as GuardrailMode)) return 'invalid_phase_or_mode';
  if (value.predicate === 'requires_check') {
    if (!exactKeys(value, [...BASE_KEYS, 'file_globs', 'check_id'])) return 'non_closed_rule';
    if (!Array.isArray(value.file_globs) || !value.file_globs.length || !value.file_globs.every((g) => typeof g === 'string' && g)) return 'invalid_file_globs';
    return typeof value.check_id === 'string' && value.check_id ? null : 'invalid_check_id';
  }
  if (value.predicate === 'diff_regex_forbid' || value.predicate === 'verify_output_regex_forbid') {
    if (!exactKeys(value, [...BASE_KEYS, 'regex'])) return 'non_closed_rule';
    return typeof value.regex === 'string' && safeGuardrailRegex(value.regex) ? null : 'unsafe_regex';
  }
  if (value.predicate === 'same_error_fingerprint_escalate') {
    if (!exactKeys(value, [...BASE_KEYS, 'threshold'])) return 'non_closed_rule';
    return Number.isInteger(value.threshold) && Number(value.threshold) >= 2 ? null : 'invalid_threshold';
  }
  return 'unknown_predicate';
}

export const errorFingerprint = (text: string): string => crypto.createHash('sha256').update(normalizeErrorText(text)).digest('hex').slice(0, 12);
/** 两道确定性上限：静态校验仍放行未锚定的单个无界量词，其失败匹配最坏随行长二次增长，故不求值超长行并限制累计扫描量。 */
const MAX_REGEX_LINE = 16_384, MAX_REGEX_TOTAL_CHARS = 262_144;
/**
 * 单行扫描结果：`^`/`$` 始终对齐真实行首行尾，不切片。
 * 超过单行上限或累计上限的行不求值并标记 `oversized`（未命中时 fail closed 为 unknown，不静默放行）；
 * 超长行本身不短路，同批其余可求值的行仍照常求值，明确命中仍是命中。
 */
interface LineScan { hit?: string; oversized: boolean }
const scanLines = (re: RegExp, lines: readonly string[]): LineScan => {
  let oversized = false, scanned = 0;
  for (const line of lines) {
    if (line.length > MAX_REGEX_LINE) { oversized = true; continue; }
    if (scanned + line.length > MAX_REGEX_TOTAL_CHARS) { oversized = true; break; }
    scanned += line.length;
    if (re.test(line)) return { hit: line, oversized };
  }
  return { oversized };
};
/** 只取新增行：`+++ ` 仅在 hunk 外（文件头）才丢弃，hunk 内以 `++ ` 开头的新增代码在 diff 中呈现为 `+++ `，必须保留。 */
const addedLines = (diff: string): string[] => {
  const out: string[] = [];
  let inHunk = false;
  for (const line of diff.split(/\r?\n/)) {
    if (/^(?:diff |Index: |@@ )/.test(line)) inHunk = line.startsWith('@@ ');
    if (line.startsWith('+') && (inHunk || !line.startsWith('+++ '))) out.push(line.slice(1));
  }
  return out;
};

function matched(rule: GuardrailRule, context: GuardrailContext): Pick<GuardrailDecision, 'action' | 'reason' | 'fingerprint' | 'exclude_family'> {
  if (rule.predicate === 'requires_check') {
    if (!context.files?.some((file) => fileMatchesAllowed(file, rule.file_globs))) return { action: 'allow' };
    const ok = context.checks?.some((c) => c.check_id === rule.check_id && c.trusted
      && (c.passed === true || c.status === 'passed' || (context.phase === 'pre_dispatch' && (c.declared === true || c.status === 'declared'))));
    return ok ? { action: 'allow' } : { action: 'advise', reason: `required_check:${rule.check_id}` };
  }
  if (rule.predicate === 'diff_regex_forbid' || rule.predicate === 'verify_output_regex_forbid') {
    const re = safeGuardrailRegex(rule.regex);
    if (!re) return { action: 'unknown', reason: 'unsafe_regex' };
    const source = rule.predicate === 'diff_regex_forbid' ? addedLines(context.diff ?? '') : (context.verify_output ?? '').split(/\r?\n/);
    const scan = scanLines(re, source);
    if (scan.hit !== undefined) return { action: 'advise', reason: `forbidden_line:${scan.hit.slice(0, 160)}` };
    return scan.oversized ? { action: 'unknown', reason: 'oversized_line' } : { action: 'allow' };
  }
  if (rule.predicate !== 'same_error_fingerprint_escalate') return { action: 'unknown', reason: 'unknown_predicate' };
  if (!context.error_text || context.revision === undefined) return { action: 'unknown', reason: 'error_revision_unavailable' };
  const fingerprint = errorFingerprint(context.error_text);
  const revisions = new Set(context.error_history?.filter((e) => errorFingerprint(e.error_text) === fingerprint).map((e) => e.revision) ?? []);
  revisions.add(context.revision);
  if (revisions.size < rule.threshold) return { action: 'allow', fingerprint };
  return { action: 'escalate', reason: 'same_error_across_revisions', fingerprint, exclude_family: context.current_family };
}

function enforcementReason(rule: GuardrailRule, trust: GuardrailTrust): string | null {
  const c = trust.capsule;
  if (!c) return 'capsule_unavailable';
  if (c.status === 'draft') return 'draft_capsule';
  if ((c.fitness.verified_saves ?? 0) + (c.fitness.false_alarms ?? 0) === 0) return 'zero_sample';
  if (evaluateCapsuleAffinity(c).tripped) return 'affinity_tripped';
  if (!c.guardrail || JSON.stringify(c.guardrail) !== JSON.stringify(rule)) return 'guardrail_mismatch';
  if (!c.attestation) return 'missing_attestation';
  const publicKey = trust.public_key ?? readCapsulePublicKey(trust.root);
  if (!publicKey) return 'public_key_unavailable';
  const verified = attestationMatches(c.attestation, publicKey, c);
  if (!verified.ok) return verified.reason;
  const digest = capsuleContentDigest(c);
  const authorized = trust.authorizations?.some((a) => a.repo === trust.repo && a.capsule_digest === digest && a.mode === 'enforce');
  return authorized ? null : 'authorization_missing';
}

export function evaluateGuardrail(rule: GuardrailRule, context: GuardrailContext, trust?: GuardrailTrust): GuardrailDecision {
  const invalid = validateGuardrailRule(rule);
  if (invalid) return { gate_id: String(rule?.gate_id ?? ''), mode: rule?.mode ?? 'advisory', effective_mode: 'advisory', action: 'unknown', reason: invalid };
  if (rule.phase !== context.phase) return { gate_id: rule.gate_id, mode: rule.mode, effective_mode: rule.mode === 'enforce' ? 'advisory' : rule.mode, action: 'allow', reason: 'phase_not_applicable' };
  const enforcement_reason = rule.mode === 'enforce' ? enforcementReason(rule, trust ?? { repo: '' }) : undefined;
  const effective_mode = rule.mode === 'enforce' && !enforcement_reason ? 'enforce' : 'advisory';
  const hit = matched(rule, context);
  const action = hit.action === 'advise' && effective_mode === 'enforce' ? 'block' : hit.action;
  return { gate_id: rule.gate_id, mode: rule.mode, effective_mode, ...hit, action, ...(enforcement_reason ? { enforcement_reason } : {}) };
}

/** 已落定证据：宿主审查派发或人工裁决卡的稳定 id、裁决结论与落定时间；票号、revision 与 HEAD 必须与结局同源。 */
interface EvidenceIdentity { ticket_id: string; revision: number; head_sha: string; decided_at: string }
export type GuardrailOutcomeEvidence = EvidenceIdentity & (
  | { kind: 'independent_review'; review_dispatch_id: string; reviewer_family: string; author_family: string; verdict: 'pass' | 'fail' }
  | { kind: 'approve_override'; decided_card_id: string; actor: string; decision: 'approve' }
);
/** 宿主记录的只读投影：`recordGuardrailOutcome` 以它核对证据确已落定且属于同一张票、同一 revision、同一 HEAD。 */
export interface GuardrailEvidenceRecord {
  kind: GuardrailOutcomeEvidence['kind']; id: string; ticket_id: string; revision: number; head_sha: string; decided_at: string;
  reviewer_family?: string; author_family?: string; verdict?: 'pass' | 'fail'; decision?: 'approve';
}
export interface GuardrailOutcome {
  ticket_id: string; revision: number; head_sha: string; capsule_digest: string; gate_id: string;
  result: 'verified_save' | 'false_alarm'; evidence: GuardrailOutcomeEvidence;
}
interface OutcomeLedgerEntry {
  key: string; capsule_id: string; result: GuardrailOutcome['result']; evidence_kind: string; at: string;
  applied?: boolean; abandoned?: boolean; before?: Capsule; after?: Capsule;
}
interface OutcomeLedger { schema_version: 1; entries: OutcomeLedgerEntry[] }
const outcomeKey = (o: GuardrailOutcome): string => JSON.stringify([o.ticket_id, o.revision, o.head_sha, o.capsule_digest, o.gate_id]);
const evidenceId = (e: GuardrailOutcomeEvidence): string => e.kind === 'independent_review' ? e.review_dispatch_id : e.decided_card_id;
/** 结构校验：证据自带稳定 id、结论与不晚于当前时刻的落定时间，且票号、revision、HEAD 与结局同源，审查者异于作者。 */
const settledEvidence = (e: GuardrailOutcomeEvidence, o: GuardrailOutcome, now: number): boolean => {
  if (!e || e.ticket_id !== o.ticket_id || e.revision !== o.revision || e.head_sha !== o.head_sha) return false;
  if (typeof e.decided_at !== 'string' || !Number.isFinite(Date.parse(e.decided_at)) || Date.parse(e.decided_at) > now) return false;
  if (typeof evidenceId(e) !== 'string' || !evidenceId(e)) return false;
  return e.kind === 'independent_review'
    ? !!e.reviewer_family && !!e.author_family && e.reviewer_family !== e.author_family && (e.verdict === 'pass' || e.verdict === 'fail')
    : e.kind === 'approve_override' && !!e.actor && e.decision === 'approve';
};
/**
 * 落定核验：宿主记录必须与证据同一派发/裁决卡、同一票、同一 revision、同一 HEAD、同一落定时间与同一结论，缺任一即拒。
 * 审查者与作者两个家族都以宿主记录为准，调用方申报的 `author_family` 不作为独立性依据。
 */
const confirmedEvidence = (e: GuardrailOutcomeEvidence, record: GuardrailEvidenceRecord | null): boolean => !!record
  && record.kind === e.kind && record.id === evidenceId(e) && record.ticket_id === e.ticket_id && record.revision === e.revision
  && record.head_sha === e.head_sha && record.decided_at === e.decided_at
  && (e.kind === 'independent_review'
    ? record.verdict === e.verdict && record.reviewer_family === e.reviewer_family && record.author_family === e.author_family
    : record.decision === 'approve');
/** 归因一致性：`verified_save` 只由 `fail` 审查证实；`false_alarm` 由 `pass` 审查或人工放行证实。 */
const outcomeSupported = (o: Pick<GuardrailOutcome, 'result' | 'evidence'>): boolean => o.evidence.kind === 'independent_review'
  ? (o.result === 'verified_save') === (o.evidence.verdict === 'fail')
  : o.result === 'false_alarm';

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' }); fs.renameSync(tmp, file); }
  catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}
function readLedger(file: string): OutcomeLedger {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as OutcomeLedger;
    if (value.schema_version !== 1 || !Array.isArray(value.entries)) throw new Error('invalid guardrail outcome ledger');
    return value;
  } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { schema_version: 1, entries: [] }; throw e; }
}
function withOutcomeLock<T>(file: string, run: () => T): T {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = `${process.pid}:${crypto.randomUUID()}`;
  let fd: number | null = null;
  for (let attempt = 0; attempt < 200 && fd === null; attempt++) {
    try { fd = fs.openSync(file, 'wx'); fs.writeFileSync(fd, token); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(file).mtimeMs > 30_000) fs.unlinkSync(file); } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  if (fd === null) throw new Error('guardrail outcome lock timeout');
  try { return run(); }
  finally {
    fs.closeSync(fd);
    try { if (fs.readFileSync(file, 'utf8') === token) fs.unlinkSync(file); } catch {}
  }
}

/** 台账先登记待应用快照，再写胶囊并确认；进程崩溃后可恢复，并发与重投均不重复计数。 */
export function recordGuardrailOutcome(
  capsuleFile: string, outcome: GuardrailOutcome,
  opts: { now?: Date; resolveEvidence: (evidence: GuardrailOutcomeEvidence) => GuardrailEvidenceRecord | null },
): { written: true; duplicate: false; capsule: Capsule } | { written: false; duplicate: true; capsule: Capsule | null } {
  const now = (opts.now ?? new Date()).getTime();
  if (!settledEvidence(outcome.evidence, outcome, now)) throw new Error('guardrail outcome requires settled identity-bound independent review or human approve_override evidence');
  if (!opts.resolveEvidence || !confirmedEvidence(outcome.evidence, opts.resolveEvidence(outcome.evidence))) throw new Error('guardrail outcome evidence is not confirmed as decided by the host record');
  if (!outcomeSupported(outcome)) throw new Error('guardrail outcome result is not supported by the settled evidence verdict');
  if (!Number.isInteger(outcome.revision) || outcome.revision < 1 || !/^[0-9a-f]{40}$/.test(outcome.head_sha)) throw new Error('invalid guardrail outcome identity');
  const dir = path.dirname(capsuleFile), ledgerFile = path.join(dir, 'guardrail-outcomes.json'), key = outcomeKey(outcome);
  return withOutcomeLock(path.join(dir, 'guardrail-outcomes.lock'), () => {
    const ledger = readLedger(ledgerFile);
    const existing = ledger.entries.find((entry) => entry.key === key);
    if (existing?.abandoned) throw new Error('guardrail outcome abandoned: capsule changed outside the outcome journal');
    if (existing && existing.applied !== false) {
      return { written: false, duplicate: true, capsule: existing.after ?? readCapsule(capsuleFile) };
    }
    let capsule = readCapsule(capsuleFile);
    if (!capsule) throw new Error('guardrail capsule unavailable');
    // 先收敛同一胶囊的全部待应用条目，再处理新结局：B 不会越过崩溃的 A 写入，A 重投时也不会卡在恢复冲突。
    let recovered = false;
    for (const pending of ledger.entries) {
      if (pending.applied !== false || pending.capsule_id !== capsule.capsule_id || !pending.before || !pending.after) continue;
      const state = JSON.stringify(capsule);
      if (state === JSON.stringify(pending.before)) { writeJsonAtomic(capsuleFile, pending.after); capsule = pending.after; }
      else if (state !== JSON.stringify(pending.after)) pending.abandoned = true;
      pending.applied = true; recovered = true;
    }
    if (recovered) writeJsonAtomic(ledgerFile, ledger);
    if (existing?.abandoned) throw new Error('guardrail outcome abandoned: capsule changed outside the outcome journal');
    if (existing) return { written: false, duplicate: true, capsule };
    if (!capsule.guardrail || capsule.guardrail.gate_id !== outcome.gate_id || capsuleContentDigest(capsule) !== outcome.capsule_digest) throw new Error('guardrail outcome identity mismatch');
    const fitness = { ...capsule.fitness };
    if (outcome.result === 'verified_save') { fitness.verified_saves += 1; fitness.last_verified_at = new Date(now).toISOString(); }
    else fitness.false_alarms += 1;
    let next: Capsule = { ...capsule, fitness };
    const affinity = evaluateCapsuleAffinity(next);
    next.fitness.confidence = affinity.score;
    const guardrail = next.guardrail;
    if (affinity.tripped && guardrail?.mode === 'enforce') {
      next = { ...next, guardrail: { ...guardrail, mode: 'advisory' } };
      delete next.attestation;
    }
    next = scanAndRedactCapsule(next).capsule;
    const entry: OutcomeLedgerEntry = { key, capsule_id: capsule.capsule_id, result: outcome.result, evidence_kind: outcome.evidence.kind, at: new Date(now).toISOString(), applied: false, before: capsule, after: next };
    ledger.entries.push(entry); writeJsonAtomic(ledgerFile, ledger);
    writeJsonAtomic(capsuleFile, next);
    entry.applied = true; writeJsonAtomic(ledgerFile, ledger);
    return { written: true, duplicate: false, capsule: next };
  });
}

export interface GuardrailReplayRecord extends GuardrailContext {
  ticket_id: string; revision: number; head_sha: string; gate_id: string; actual: 'block' | 'allow' | 'unknown';
}
export interface GuardrailReplayRuleStats {
  gate_id: string; tickets: number; tp: number; fp: number; fn: number; unknown: number;
  per_hundred: { tp: number; fp: number; fn: number; unknown: number };
  verified_saves: number; false_alarms: number; affinity: number; promotable: boolean;
}
export interface GuardrailReplayResult { tickets: number; rules: GuardrailReplayRuleStats[]; promotable: boolean }

/**
 * 离线回放只调用同一组纯谓词，不读取实时授权，也不产生任何运行时副作用。
 * 统计口径固定为「单条规则 × 单次 (ticket_id, revision, head_sha)」：预测与实际必须在同一次投递配对，
 * 绝不跨 revision 拼接挽救；真实 TP 产生后再按规则对 ticket_id 去重计挽救与误报，FN 与 unknown 按投递次数计。
 */
export function replayGuardrails(records: readonly GuardrailReplayRecord[], rules: readonly GuardrailRule[]): GuardrailReplayResult {
  const stats = rules.map((rule): GuardrailReplayRuleStats => {
    const samples = new Map<string, { ticket_id: string; predicted: boolean; blocked: boolean; unknown: boolean }>();
    if (!validateGuardrailRule(rule)) {
      for (const r of records) {
        if (r.gate_id !== rule.gate_id || r.phase !== rule.phase) continue;
        const key = JSON.stringify([r.ticket_id, r.revision, r.head_sha]);
        const s = samples.get(key) ?? { ticket_id: r.ticket_id, predicted: false, blocked: false, unknown: false };
        const action = evaluateGuardrail(rule, r).action;
        s.predicted ||= action === 'advise' || action === 'block';
        s.blocked ||= r.actual === 'block';
        s.unknown ||= action === 'unknown' || r.actual === 'unknown';
        samples.set(key, s);
      }
    }
    const tickets = new Set([...samples.values()].map((s) => s.ticket_id));
    const saved = new Set<string>(), alarmed = new Set<string>();
    let fn = 0, unknown = 0;
    for (const s of samples.values()) {
      if (s.unknown) unknown++;
      else if (s.predicted && s.blocked) saved.add(s.ticket_id);
      else if (s.predicted) alarmed.add(s.ticket_id);
      else if (s.blocked) fn++;
    }
    const counts = { tp: saved.size, fp: alarmed.size, fn, unknown };
    const size = tickets.size, per = (n: number): number => size ? n * 100 / size : 0;
    const affinity = Math.round((counts.tp + 1) / (counts.tp + counts.fp + 2) * 1000) / 1000;
    return {
      gate_id: rule.gate_id, tickets: size, ...counts,
      per_hundred: { tp: per(counts.tp), fp: per(counts.fp), fn: per(counts.fn), unknown: per(counts.unknown) },
      verified_saves: counts.tp, false_alarms: counts.fp, affinity,
      promotable: counts.tp >= 3 && counts.fp === 0 && affinity >= 0.75,
    };
  });
  return { tickets: new Set(records.filter((r) => stats.some((s) => s.gate_id === r.gate_id)).map((r) => r.ticket_id)).size, rules: stats, promotable: stats.length > 0 && stats.every((s) => s.promotable) };
}
