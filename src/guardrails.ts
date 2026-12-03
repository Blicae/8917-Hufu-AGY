import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateCapsuleAffinity, normalizeErrorText, readCapsule, type Capsule } from './capsules.ts';
import { attestationMatches, capsuleContentDigest, readCapsulePublicKey, scanAndRedactCapsule } from './capsules-crypto.ts';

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
const quantifierAt = (s: string, at: number): number => {
  if (s[at] === '*' || s[at] === '+' || s[at] === '?') return 1;
  return /^\{\d+(?:,\d*)?\}/.exec(s.slice(at))?.[0].length ?? 0;
};

/** 静态拒绝嵌套量词、重复分支与相邻重复原子；仅使用无多行、无全局状态的原生正则逐行匹配。 */
export const safeGuardrailRegex = (pattern: string): RegExp | null => {
  if (!pattern || pattern.length > 160 || /[\r\n]/.test(pattern)) return null;
  const groups: Array<{ quantified: boolean; alternation: boolean }> = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '[' && !inClass) { inClass = true; continue; }
    if (ch === ']' && inClass) { inClass = false; continue; }
    if (inClass) continue;
    if (ch === '(') { groups.push({ quantified: false, alternation: false }); continue; }
    if (ch === '|' && groups.length) { groups[groups.length - 1]!.alternation = true; continue; }
    if (ch === ')') {
      const group = groups.pop();
      if (!group) return null;
      const n = quantifierAt(pattern, i + 1);
      if (n && (group.quantified || group.alternation)) return null;
      if (n) i += n;
      if (groups.length && (n || group.quantified || group.alternation)) {
        groups[groups.length - 1]!.quantified ||= n > 0;
        groups[groups.length - 1]!.alternation ||= group.alternation;
      }
      continue;
    }
    const n = quantifierAt(pattern, i);
    if (n) { if (groups.length) groups[groups.length - 1]!.quantified = true; i += n - 1; }
  }
  const q = String.raw`(?:[*+?]|\{\d+(?:,\d*)?\})`, atom = String.raw`(?:\\.|\[(?:\\.|[^\\]])*\]|[^\\])`;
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
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const globRe = (glob: string): RegExp => new RegExp(`^${escapeRe(glob).replace(/\\\*\\\*\//g, '(?:.*/)?').replace(/\\\*\\\*/g, '.*').replace(/\\\*/g, '[^/]*')}$`);
const globHit = (globs: readonly string[], files: readonly string[]): boolean => globs.some((g) => files.some((f) => {
  try { return globRe(g).test(f.replace(/\\/g, '/')); } catch { return false; }
}));
const MAX_REGEX_LINE = 4096;
const addedLines = (diff: string): string[] => diff.split(/\r?\n/).filter((l) => l.startsWith('+') && l !== '+++' && !l.startsWith('+++ ')).map((l) => l.slice(1));

function matched(rule: GuardrailRule, context: GuardrailContext): Pick<GuardrailDecision, 'action' | 'reason' | 'fingerprint' | 'exclude_family'> {
  if (rule.predicate === 'requires_check') {
    if (!globHit(rule.file_globs, context.files ?? [])) return { action: 'allow' };
    const ok = context.checks?.some((c) => c.check_id === rule.check_id && c.trusted
      && (c.passed === true || c.status === 'passed' || (context.phase === 'pre_dispatch' && (c.declared === true || c.status === 'declared'))));
    return ok ? { action: 'allow' } : { action: 'advise', reason: `required_check:${rule.check_id}` };
  }
  if (rule.predicate === 'diff_regex_forbid' || rule.predicate === 'verify_output_regex_forbid') {
    const re = safeGuardrailRegex(rule.regex);
    if (!re) return { action: 'unknown', reason: 'unsafe_regex' };
    const source = rule.predicate === 'diff_regex_forbid' ? addedLines(context.diff ?? '') : (context.verify_output ?? '').split(/\r?\n/);
    if (source.some((l) => l.length > MAX_REGEX_LINE)) return { action: 'unknown', reason: 'regex_line_too_long' };
    const line = source.find((l) => re.test(l));
    return line === undefined ? { action: 'allow' } : { action: 'advise', reason: `forbidden_line:${line.slice(0, 160)}` };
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

interface EvidenceIdentity { ticket_id: string; revision: number; head_sha: string; reference: string }
export type GuardrailOutcomeEvidence = EvidenceIdentity & (
  | { kind: 'independent_review'; reviewer_family: string; author_family: string }
  | { kind: 'approve_override'; actor: string }
);
export interface GuardrailOutcome {
  ticket_id: string; revision: number; head_sha: string; capsule_digest: string; gate_id: string;
  result: 'verified_save' | 'false_alarm'; evidence: GuardrailOutcomeEvidence;
}
interface OutcomeLedgerEntry {
  key: string; result: GuardrailOutcome['result']; evidence_kind: string; at: string;
  applied?: boolean; before?: Capsule; after?: Capsule;
}
interface OutcomeLedger { schema_version: 1; entries: OutcomeLedgerEntry[] }
const outcomeKey = (o: GuardrailOutcome): string => JSON.stringify([o.ticket_id, o.revision, o.head_sha, o.capsule_digest, o.gate_id]);
const validEvidence = (e: GuardrailOutcomeEvidence, o: GuardrailOutcome): boolean => Boolean(
  e && e.reference && e.ticket_id === o.ticket_id && e.revision === o.revision && e.head_sha === o.head_sha
  && (e.kind === 'independent_review'
    ? e.reviewer_family && e.author_family && e.reviewer_family !== e.author_family
    : e.kind === 'approve_override' && e.actor),
);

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
export function recordGuardrailOutcome(capsuleFile: string, outcome: GuardrailOutcome, opts: { now?: Date } = {}): { written: boolean; duplicate: boolean; capsule: Capsule } {
  if (!validEvidence(outcome.evidence, outcome)) throw new Error('guardrail outcome requires identity-bound independent review or human approve_override evidence');
  if (!Number.isInteger(outcome.revision) || outcome.revision < 1 || !/^[0-9a-f]{40}$/.test(outcome.head_sha)) throw new Error('invalid guardrail outcome identity');
  const dir = path.dirname(capsuleFile), ledgerFile = path.join(dir, 'guardrail-outcomes.json'), key = outcomeKey(outcome);
  return withOutcomeLock(path.join(dir, 'guardrail-outcomes.lock'), () => {
    const ledger = readLedger(ledgerFile), existing = ledger.entries.find((e) => e.key === key);
    const capsule = readCapsule(capsuleFile);
    if (!capsule) throw new Error('guardrail capsule unavailable');
    if (existing && existing.applied !== false) return { written: false, duplicate: true, capsule };
    if (existing) {
      if (!existing.before || !existing.after) throw new Error('invalid pending guardrail outcome');
      const current = JSON.stringify(capsule);
      if (current !== JSON.stringify(existing.after)) {
        if (current !== JSON.stringify(existing.before)) throw new Error('guardrail outcome recovery conflict');
        writeJsonAtomic(capsuleFile, existing.after);
      }
      existing.applied = true; writeJsonAtomic(ledgerFile, ledger);
      return { written: false, duplicate: true, capsule: existing.after };
    }
    if (!capsule.guardrail || capsule.guardrail.gate_id !== outcome.gate_id || capsuleContentDigest(capsule) !== outcome.capsule_digest) throw new Error('guardrail outcome identity mismatch');
    const fitness = { ...capsule.fitness };
    if (outcome.result === 'verified_save') { fitness.verified_saves += 1; fitness.last_verified_at = (opts.now ?? new Date()).toISOString(); }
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
    const entry: OutcomeLedgerEntry = { key, result: outcome.result, evidence_kind: outcome.evidence.kind, at: (opts.now ?? new Date()).toISOString(), applied: false, before: capsule, after: next };
    ledger.entries.push(entry); writeJsonAtomic(ledgerFile, ledger);
    writeJsonAtomic(capsuleFile, next);
    entry.applied = true; writeJsonAtomic(ledgerFile, ledger);
    return { written: true, duplicate: false, capsule: next };
  });
}

export interface GuardrailReplayRecord extends GuardrailContext {
  ticket_id: string; revision: number; head_sha: string; gate_id: string; actual: 'block' | 'allow' | 'unknown';
}
export interface GuardrailReplayResult {
  tickets: number; tp: number; fp: number; fn: number; unknown: number;
  per_hundred: { tp: number; fp: number; fn: number; unknown: number };
  verified_saves: number; false_alarms: number; affinity: number; promotable: boolean;
}

/** 离线回放只调用同一组纯谓词，不读取实时授权，也不产生任何运行时副作用。 */
export function replayGuardrails(records: readonly GuardrailReplayRecord[], rules: readonly GuardrailRule[]): GuardrailReplayResult {
  const groups = new Map<string, GuardrailReplayRecord[]>();
  for (const r of records) {
    if (!rules.some((rule) => rule.gate_id === r.gate_id && rule.phase === r.phase)) continue;
    const key = JSON.stringify([r.ticket_id, r.revision, r.head_sha, r.gate_id, r.phase]);
    groups.set(key, [...groups.get(key) ?? [], r]);
  }
  const counts = { tp: 0, fp: 0, fn: 0, unknown: 0 };
  for (const rows of groups.values()) {
    const first = rows[0]!;
    const candidates = rules.filter((rule) => rule.gate_id === first.gate_id && rule.phase === first.phase);
    const decisions = rows.flatMap((r) => candidates.map((rule) => evaluateGuardrail(rule, r)));
    const actuals = new Set(rows.map((r) => r.actual));
    const predicted = decisions.some((d) => d.action === 'advise' || d.action === 'block');
    const unknown = candidates.length !== 1 || decisions.some((d) => d.action === 'unknown') || actuals.has('unknown') || actuals.size !== 1;
    if (unknown) counts.unknown++;
    else if (predicted && actuals.has('block')) counts.tp++;
    else if (predicted && actuals.has('allow')) counts.fp++;
    else if (!predicted && actuals.has('block')) counts.fn++;
  }
  const tickets = groups.size, per = (n: number): number => tickets ? n * 100 / tickets : 0;
  const affinity = Math.round((counts.tp + 1) / (counts.tp + counts.fp + 2) * 1000) / 1000;
  return {
    tickets, ...counts,
    per_hundred: { tp: per(counts.tp), fp: per(counts.fp), fn: per(counts.fn), unknown: per(counts.unknown) },
    verified_saves: counts.tp, false_alarms: counts.fp, affinity,
    promotable: counts.tp >= 3 && counts.fp === 0 && affinity >= 0.75,
  };
}
