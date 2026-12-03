import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { evaluateCapsuleAffinity, matchCapsules, readCapsule, saveCapsule, selectCapsules, type Capsule } from '../src/capsules.ts';
import { attestCapsuleFitness, attestationMatches, capsuleContentDigest, generateCapsuleKeyPair, readCapsulePublicKey, verifyCapsulePayload } from '../src/capsules-crypto.ts';
import { errorFingerprint, evaluateGuardrail, recordGuardrailOutcome, replayGuardrails, validateGuardrailRule, type GuardrailEvidenceRecord, type GuardrailOutcome, type GuardrailOutcomeEvidence,type GuardrailReplayRecord, type GuardrailRule } from '../src/guardrails.ts';

const NOW = new Date('2026-12-03T00:00:00.000Z');
const tmp = (): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-guardrails-')));
const forbid = (mode: 'advisory' | 'enforce' = 'enforce'): Extract<GuardrailRule, { predicate: 'diff_regex_forbid' | 'verify_output_regex_forbid' }> => ({
  schema_version: 1, gate_id: 'gate:no-dangerous-call', phase: 'pre_merge', mode,
  predicate: 'diff_regex_forbid', regex: 'dangerous_call\\(',
});

function capsule(rule: GuardrailRule = forbid(), fitness: Partial<Capsule['fitness']> = {}): Capsule {
  return {
    capsule_id: 'cap_guard', schema_version: 1, scope: 'worker', stack_bucket: 'node-ts', status: 'active', guardrail: rule,
    match: { engines: [], platforms: [], file_globs: ['src/**/*.ts'], error_regex: 'dangerous_call', excludes: [] },
    patch: { coder_hint: '先移除危险调用。再补充回归测试', reviewer_rule: '检查新增 diff 行', verify_guard_regex: 'dangerous_call\\(' },
    fitness: { confidence: 0.8, verified_saves: 3, false_alarms: 0, last_verified_at: NOW.toISOString(), dep_major: null, ...fitness },
    provenance_chain: [{ ticket_id: 'T-history', revision: 1, trigger: 'fix_pass', at: NOW.toISOString() }],
  };
}

function signed(c: Capsule, privateKey: string): Capsule {
  return { ...c, attestation: attestCapsuleFitness(c, c.fitness, privateKey, NOW) };
}

const trustFor = (c: Capsule, publicKey: string, repo = 'repo-a') => ({
  repo, capsule: c, public_key: publicKey,
  authorizations: [{ repo, capsule_digest: capsuleContentDigest(c), mode: 'enforce' as const }],
});
const DIFF = '@@ -1 +1 @@\n-safe_call()\n+dangerous_call()\n';

test('zero-sample, draft, tampered signatures and missing public keys never hard-block or create keys', () => {
  const key = generateCapsuleKeyPair();
  for (const [name, original, reason] of [
    ['zero-sample', capsule(forbid(), { verified_saves: 0, false_alarms: 0 }), 'zero_sample'],
    ['draft', { ...capsule(), status: 'draft' as const }, 'draft_capsule'],
  ] as const) {
    const c = signed(original, key.private_key);
    const verdict = evaluateGuardrail(forbid(), { phase: 'pre_merge', diff: DIFF }, trustFor(c, key.public_key));
    assert.equal(verdict.action, 'advise', name);
    assert.equal(verdict.effective_mode, 'advisory');
    assert.equal(verdict.enforcement_reason, reason);
  }
  const original = signed(capsule(), key.private_key);
  const tampered = { ...original, patch: { ...original.patch, coder_hint: '篡改后的提示' } };
  const verdict = evaluateGuardrail(forbid(), { phase: 'pre_merge', diff: DIFF }, trustFor(tampered, key.public_key));
  assert.equal(verdict.action, 'advise');
  assert.equal(verdict.enforcement_reason, 'content_mismatch');
  const root = tmp(), c = signed(capsule(), key.private_key);
  const missing = evaluateGuardrail(forbid(), { phase: 'pre_merge', diff: DIFF }, { ...trustFor(c, key.public_key), public_key: undefined, root });
  assert.equal(missing.action, 'advise');
  assert.equal(missing.enforcement_reason, 'public_key_unavailable');
  assert.equal(fs.existsSync(path.join(root, 'attestation-key.json')), false);
  assert.equal(readCapsulePublicKey(root), null);
});

test('unsafe regexes fail closed to advisory/unknown; valid rules scan only added or single lines', () => {
  for (const regex of ['(a+)+$', '(?:ab*){2,4}', '(a|aa)+$', '(?:foo|foo)*', 'a*a*b', 'a?a?a?b', 'a'.repeat(161), '[unterminated',
    // 分隔符隔开的多段重叠重复、区间量词、反向引用与后顾：静态一律拒绝，运行时 fail closed。
    '^[a-z]+_[a-z]+_$', '\\w+\\s*\\w+\\s*\\w+x', 'a{1,10}ca{1,10}c$', 'a{2,}', '(.*)\\1', '(?<=a)b', 'a*?*',
  ]) {
    const rule = { ...forbid(), predicate: 'diff_regex_forbid' as const, regex };
    assert.notEqual(validateGuardrailRule(rule), null, regex);
    assert.equal(evaluateGuardrail(rule, { phase: 'pre_merge', diff: `+${'a'.repeat(30)}` }).action, 'unknown');
  }
  assert.equal(validateGuardrailRule(forbid()), null);
  assert.equal(validateGuardrailRule({ ...forbid(), regex: 'dangerous_call\\(.*?\\)' }), null, 'single lazy unbounded quantifier is allowed');
  assert.equal(evaluateGuardrail(forbid('advisory'), { phase: 'pre_merge', diff: '-dangerous_call()\n+safe_call()' }).action, 'allow');
  assert.equal(evaluateGuardrail(forbid('advisory'), { phase: 'pre_merge', diff: '+++ b/dangerous_call()' }).action, 'allow');
  assert.equal(evaluateGuardrail(forbid('advisory'), { phase: 'pre_merge', diff: '+++dangerous_call()' }).action, 'advise');
  // 超长行不切片也不跳过，整行精确求值：明确命中仍是命中，已授权的 enforce 照常硬拦；不短路同批其余行。
  const output = { ...forbid('advisory'), predicate: 'verify_output_regex_forbid' as const };
  assert.equal(evaluateGuardrail(forbid('advisory'), { phase: 'pre_merge', diff: `+${'a'.repeat(5000)}dangerous_call()` }).action, 'advise');
  assert.match(evaluateGuardrail(forbid('advisory'), { phase: 'pre_merge', diff: `+${'a'.repeat(5000)}dangerous_call()` }).reason ?? '', /^forbidden_line:a{150}/);
  assert.equal(evaluateGuardrail(forbid('advisory'), { phase: 'pre_merge', diff: `+${'a'.repeat(5000)}` }).action, 'allow');
  assert.equal(evaluateGuardrail(forbid('advisory'), { phase: 'pre_merge', diff: `+${'a'.repeat(4096)}` }).action, 'allow');
  assert.equal(evaluateGuardrail(output, { phase: 'pre_merge', verify_output: `${'a'.repeat(9000)}dangerous_call()` }).action, 'advise');
  {
    const key = generateCapsuleKeyPair(), c = signed(capsule(), key.private_key);
    const late = { phase: 'pre_merge' as const, diff: `+${'a'.repeat(5000)}dangerous_call()` };
    assert.equal(evaluateGuardrail(forbid(), late, trustFor(c, key.public_key)).action, 'block');
    assert.equal(evaluateGuardrail(forbid(), { ...late, diff: `+${'a'.repeat(5000)}` }, trustFor(c, key.public_key)).action, 'allow');
    // 带锚点规则同样精确：真实行首行尾对齐即命中并硬拦，中段出现或行尾不符则确定放行。
    const anchored = { ...forbid(), regex: '^BEGIN.*END$' }, anchoredTrust = trustFor(signed(capsule(anchored), key.private_key), key.public_key);
    assert.equal(evaluateGuardrail(anchored, { ...late, diff: `+BEGIN ${'a'.repeat(5000)} END` }, anchoredTrust).action, 'block');
    assert.equal(evaluateGuardrail(anchored, { ...late, diff: `+pad BEGIN ${'a'.repeat(5000)} END` }, anchoredTrust).action, 'allow');
    assert.equal(evaluateGuardrail(anchored, { ...late, diff: `+BEGIN ${'a'.repeat(5000)} only` }, anchoredTrust).action, 'allow');
    assert.equal(evaluateGuardrail(anchored, { ...late, diff: '+pad BEGIN ok only' }, anchoredTrust).action, 'allow');
    assert.equal(evaluateGuardrail(anchored, { ...late, diff: '+BEGIN ok END' }, anchoredTrust).action, 'block');
  }
  assert.equal(evaluateGuardrail(output, { phase: 'pre_merge', verify_output: `${'a'.repeat(9000)}\ndangerous_call()\n` }).action, 'advise');
  assert.equal(evaluateGuardrail(output, { phase: 'pre_merge', verify_output: `${'a'.repeat(9000)}\ndangerous_call()\n` }).reason, 'forbidden_line:dangerous_call()');
  assert.equal(evaluateGuardrail(output, { phase: 'pre_merge', verify_output: 'ok\ndangerous_call()\n' }).action, 'advise');
});

test('regex scanning stays bounded: oversized lines and the cumulative cap fail closed without hiding later hits', () => {
  const key = generateCapsuleKeyPair(), trust = trustFor(signed(capsule(), key.private_key), key.public_key);
  const diffRule = forbid(), output = { ...forbid(), predicate: 'verify_output_regex_forbid' as const };
  const run = (rule: GuardrailRule, context: Parameters<typeof evaluateGuardrail>[1]) => evaluateGuardrail(rule, context, trust);
  const at = (rule: GuardrailRule, verify_output: string) => run(rule, { phase: 'pre_merge', verify_output });
  const oversized = (diff: string) => run(diffRule, { phase: 'pre_merge', diff });
  const started = performance.now();
  // (a) 单行超过 16_384：不切片求值，未命中即 unknown；同批后续短行的明确命中仍照常硬拦。
  const tooLong = 'a'.repeat(20_000);
  const skipped = oversized(`+${tooLong}`);
  assert.equal(skipped.action, 'unknown');
  assert.equal(skipped.reason, 'oversized_line');
  assert.equal(at(output, `${tooLong}\n`).reason, 'oversized_line');
  assert.equal(at({ ...output, mode: 'advisory' }, `${tooLong}\n`).reason, 'oversized_line');
  assert.equal(oversized(`+${tooLong}\n+safe_call()\n+dangerous_call()`).action, 'block');
  assert.equal(at({ ...output, mode: 'advisory' }, `+${tooLong}\ndangerous_call()`).action, 'advise');
  // 恰到上限的行仍整行精确求值：带锚点未命中是确定放行，不是 unknown。
  assert.equal(at({ ...output, regex: '^ERROR:' }, 'a'.repeat(16_384)).action, 'allow');
  // (b) 累计超过 262_144：提前截止并 unknown；截止前的命中仍然有效。
  const line = 'a'.repeat(8_192), many = (n: number) => Array.from({ length: n }, () => line).join('\n');
  assert.equal(at(output, many(32)).action, 'allow', 'exactly the cumulative cap is still fully evaluated');
  assert.equal(at(output, many(33)).reason, 'oversized_line');
  const capped = oversized(many(33).replaceAll('\n', '\n+').replace(/^/, '+'));
  assert.equal(capped.action, 'unknown');
  assert.equal(capped.reason, 'oversized_line');
  const added = (n: number) => many(n).replaceAll('\n', '\n+').replace(/^/, '+');
  assert.equal(oversized(`${added(33)}\n+dangerous_call()`).action, 'unknown', 'lines past the cumulative cap are not evaluated');
  assert.equal(oversized(`${added(16)}\n+dangerous_call()\n${added(16)}`).action, 'block');
  // 回放走同一扫描路径，同步回放保持有界。
  const replayed = replayGuardrails([
    { ticket_id: 'T-big', revision: 1, head_sha: 'a'.repeat(40), gate_id: diffRule.gate_id, phase: 'pre_merge', actual: 'allow', diff: `+${tooLong}` },
    { ticket_id: 'T-json', revision: 1, head_sha: 'b'.repeat(40), gate_id: output.gate_id, phase: 'pre_merge', actual: 'allow', verify_output: `${'b'.repeat(500_000)} dangerous_call()` },
  ], [diffRule, output]);
  assert.deepEqual(replayed.rules.map((s) => s.unknown), [1, 1]);
  assert.ok(performance.now() - started < 2_000, 'bounded scan stays fast');
});

test('guardrail regex caps alternations and fixed repeats across groups', () => {
  const validate = (regex: string) => validateGuardrailRule({ ...forbid(), regex });
  assert.equal(validate(String.raw`^[a|b]{64}\|(a|b|c|d|e)$`), null);
  assert.equal(validate('a|b|c|d|e|f'), 'unsafe_regex');
  assert.equal(validate('(a|b|c)(d|e|f)|g|h'), 'unsafe_regex');
  assert.equal(validate('a{65}'), 'unsafe_regex');
  assert.equal(validate('(ab){00065}'), 'unsafe_regex');
  assert.equal(validate(String.raw`\*?a\+?b\*?c\+?d\*?`), 'unsafe_regex');
  assert.equal(validate(String.raw`(?<letter>a)\k<letter>`), 'unsafe_regex');
});

test('anchored regexes keep whole-line semantics: oversized lines neither fake a line start nor hide a span', () => {
  const rule = (regex: string): GuardrailRule => ({ ...forbid('advisory'), predicate: 'verify_output_regex_forbid', regex });
  const at = (regex: string, verify_output: string) => evaluateGuardrail(rule(regex), { phase: 'pre_merge', verify_output });
  const long = `pad ${'a'.repeat(5000)} ERROR: late`;
  // `^ERROR:` 只认真实行首：超长行中段的 ERROR 不是行首，不误停。
  assert.equal(validateGuardrailRule(rule('^ERROR:')), null);
  assert.equal(at('^ERROR:', long).action, 'allow');
  assert.equal(at('^ERROR:', `ERROR: now\n${long}`).action, 'advise');
  assert.equal(at('^ERROR:', `ok ERROR: inline\nfine`).action, 'allow');
  assert.equal(at('^ERROR:', `+${'a'.repeat(4000)} ERROR: late`).action, 'allow');
  assert.equal(at('^ERROR:', `${'a'.repeat(5000)}\nERROR: now`).action, 'advise');
  // `^BEGIN.*END$` 对超长整行同样精确判定：首尾齐备即命中，否则放行，同批短行照常求值。
  assert.equal(validateGuardrailRule(rule('^BEGIN.*END$')), null);
  assert.equal(at('^BEGIN.*END$', `BEGIN ${'a'.repeat(6000)} END`).action, 'advise');
  assert.equal(at('^BEGIN.*END$', `BEGIN ${'a'.repeat(6000)} END\nBEGIN ok END`).action, 'advise');
  assert.equal(at('^BEGIN.*END$', `BEGIN ok END\n${long}`).action, 'advise');
  assert.equal(at('^BEGIN.*END$', `BEGIN short\n${long}`).action, 'allow');
  assert.equal(at('^BEGIN.*END$', `pad BEGIN ${'a'.repeat(6000)} END`).action, 'allow');
  assert.equal(at('^BEGIN.*END$', `BEGIN ${'a'.repeat(4000)} END`).action, 'advise');
  assert.equal(at('^ERROR:.*$', long).action, 'allow');
});

test('explicit repo+digest+mode authorization enables a signed enforce block and revocation unloads it', () => {
  const key = generateCapsuleKeyPair(), original = capsule(), c = signed(original, key.private_key);
  const trust = trustFor(c, key.public_key);
  const verdict = evaluateGuardrail(forbid(), { phase: 'pre_merge', diff: DIFF }, trust);
  assert.equal(verdict.action, 'block');
  assert.equal(verdict.effective_mode, 'enforce');
  assert.equal(verdict.gate_id, forbid().gate_id);
  assert.equal(evaluateGuardrail(forbid(), { phase: 'pre_merge', diff: DIFF }, { ...trust, authorizations: [] }).action, 'advise');
  assert.equal(evaluateGuardrail(forbid(), { phase: 'pre_merge', diff: DIFF }, { ...trust, repo: 'repo-b' }).action, 'advise');
  assert.equal(evaluateGuardrail(forbid(), { phase: 'pre_dispatch', diff: DIFF }, trust).action, 'allow');
  const unsigned = { ...original, attestation: undefined };
  assert.equal(evaluateGuardrail(forbid(), { phase: 'pre_merge', diff: DIFF }, trustFor(unsigned, key.public_key)).action, 'advise');
});

test('requires_check uses matching write sets and trusted host evidence; repeated errors escalate across revisions', () => {
  const check: GuardrailRule = { schema_version: 1, gate_id: 'gate:typecheck', phase: 'pre_review', mode: 'advisory', predicate: 'requires_check', file_globs: ['src/**/*.ts'], check_id: 'typecheck' };
  const base = { phase: 'pre_review' as const, files: ['src/a.ts'] };
  assert.equal(evaluateGuardrail(check, base).action, 'advise');
  assert.equal(evaluateGuardrail(check, { ...base, files: ['docs/a.md'] }).action, 'allow');
  assert.equal(evaluateGuardrail({ ...check, file_globs: ['src'] }, { ...base, files: ['src\\lib\\a.ts'] }).action, 'advise');
  assert.equal(evaluateGuardrail(check, { ...base, files: ['nested/src/a.ts'] }).action, 'allow');
  const deep = { ...check, file_globs: [`src/${'**/'.repeat(16)}x`] };
  assert.equal(evaluateGuardrail(deep, { ...base, files: [`src/${'deep/'.repeat(24)}miss`] }).action, 'allow');
  assert.equal(evaluateGuardrail(deep, { ...base, files: ['src/deep/x'] }).action, 'advise');
  assert.equal(evaluateGuardrail({ ...check, file_globs: ['src/**'] }, { ...base, files: ['src/lib/a.ts'] }).action, 'advise');
  assert.equal(evaluateGuardrail(check, { ...base, checks: [{ check_id: 'typecheck', passed: true, trusted: false }] }).action, 'advise');
  assert.equal(evaluateGuardrail(check, { ...base, checks: [{ check_id: 'typecheck', passed: true, trusted: true }] }).action, 'allow');
  const escalate: GuardrailRule = { schema_version: 1, gate_id: 'gate:same-error', phase: 'pre_dispatch', mode: 'advisory', predicate: 'same_error_fingerprint_escalate', threshold: 3 };
  const current = 'src/a.ts:12:4: error TS2322 at /home/alice/a.ts';
  const history = [
    { revision: 1, error_text: 'src/b.ts:8:1: error TS2322 at /home/bob/b.ts', family: 'alpha' },
    { revision: 2, error_text: current, family: 'alpha' },
  ];
  assert.equal(errorFingerprint(current), errorFingerprint(history[0]!.error_text));
  assert.match(errorFingerprint(current), /^[0-9a-f]{12}$/);
  const verdict = evaluateGuardrail(escalate, { phase: 'pre_dispatch', revision: 3, error_text: current, error_history: history, current_family: 'alpha' });
  assert.equal(verdict.action, 'escalate');
  assert.equal(verdict.exclude_family, 'alpha');
  assert.equal(verdict.fingerprint, errorFingerprint(current));
});

test('selectCapsules returns exactly the rendered attribution set and derives a title without changing legacy digest', () => {
  const root = tmp(), original = capsule(forbid('advisory'));
  delete original.guardrail;
  delete original.title;
  saveCapsule(original, root);
  const selected = selectCapsules({ root, text: 'dangerous_call', files: ['src/a.ts'] });
  assert.equal(selected.capsules.length, 1);
  assert.equal(selected.capsules[0]!.title, 'node-ts: 先移除危险调用。');
  assert.equal(selected.markdown, matchCapsules({ root, text: 'dangerous_call', files: ['src/a.ts'] }));
  assert.match(selected.markdown, /cap_guard/);
  const legacy = crypto.createHash('sha256').update(JSON.stringify([original.scope, original.stack_bucket, original.match, original.patch])).digest('hex');
  assert.equal(capsuleContentDigest(original), legacy);
  assert.notEqual(capsuleContentDigest(capsule()), legacy);
  const key = generateCapsuleKeyPair();
  const env = attestCapsuleFitness(original, original.fitness, key.private_key, NOW);
  assert.equal(verifyCapsulePayload(env, key.public_key).ok, true);
  const rollup = attestCapsuleFitness(original, original.fitness, key.private_key, NOW, 'executor_rollup');
  const verified = verifyCapsulePayload(rollup, key.public_key);
  assert.equal(verified.ok && verified.payload.subject_kind, 'executor_rollup');
  assert.equal(attestationMatches(env, key.public_key, original).ok, true);
});


test('added lines keep in-hunk content that renders as a file header and drop real headers', () => {
  const diff = [
    'diff --git a/src/plus.ts b/src/plus.ts', 'index 1111111..2222222 100644', '--- a/src/plus.ts', '+++ b/src/plus.ts',
    '@@ -1,2 +1,3 @@', ' const a = 1;', '-const b = 2;', '+++ dangerous_call()', '+ safe_call()',
    'diff --git a/src/next.ts b/src/next.ts', '--- /dev/null', '+++ b/src/next.ts', '@@ -0,0 +1,1 @@', '+ok()',
    '',
  ].join('\n');
  assert.equal(evaluateGuardrail(forbid('advisory'), { phase: 'pre_merge', diff }).action, 'advise');
  const headers = '--- a/dangerous_call()\n+++ b/dangerous_call()\n@@ -1 +1 @@\n-safe_call()\n+safe_call()\n';
  assert.equal(evaluateGuardrail(forbid('advisory'), { phase: 'pre_merge', diff: headers }).action, 'allow');
});

const DECIDED = new Date('2026-12-02T10:00:00.000Z').toISOString();
/** 模拟宿主审查/裁决台账的只读投影：证据必须与之逐字段一致才算已落定。 */
const hostRecord = (input: object): GuardrailEvidenceRecord => {
  const e = input as Record<string, unknown>;
  return {
    kind: e.kind as GuardrailEvidenceRecord['kind'], id: String(e.review_dispatch_id ?? e.decided_card_id),
    ticket_id: e.ticket_id as string, revision: e.revision as number, head_sha: e.head_sha as string, decided_at: e.decided_at as string,
    ...(e.kind === 'independent_review' ? { reviewer_family: e.reviewer_family as string, author_family: e.author_family as string, verdict: e.verdict as 'pass' | 'fail' } : { decision: 'approve' as const }),
  };
};
const reviewEvidence = (base: { ticket_id: string; revision: number; head_sha: string }, extra: Record<string, unknown> = {}) => ({
  kind: 'independent_review' as const, review_dispatch_id: 'dispatch-1', reviewer_family: 'beta', author_family: 'alpha', verdict: 'fail' as const,
  decided_at: DECIDED, ticket_id: base.ticket_id, revision: base.revision, head_sha: base.head_sha, ...extra,
});
const overrideEvidence = (base: { ticket_id: string; revision: number; head_sha: string }, extra: Record<string, unknown> = {}) => ({
  kind: 'approve_override' as const, decided_card_id: 'card-1', actor: 'owner', decision: 'approve' as const,
  decided_at: DECIDED, ticket_id: base.ticket_id, revision: base.revision, head_sha: base.head_sha, ...extra,
});

test('outcome attribution accepts only settled evidence confirmed by the host record, is idempotent and drops enforce below affinity floor', () => {
  const root = tmp(), key = generateCapsuleKeyPair();
  const file = path.join(root, 'cap_guard.json');
  const original = signed(capsule(), key.private_key);
  fs.writeFileSync(file, JSON.stringify(original, null, 2));
  const base = { ticket_id: 'T1', revision: 2, head_sha: 'a'.repeat(40), capsule_digest: capsuleContentDigest(original), gate_id: forbid().gate_id };
  const evidence = reviewEvidence(base);
  const settled = { now: NOW, resolveEvidence: (e: GuardrailOutcomeEvidence) => hostRecord(e) };
  const first = recordGuardrailOutcome(file, { ...base, result: 'verified_save', evidence }, settled);
  assert.equal(first.written, true);
  assert.equal(first.capsule.fitness.verified_saves, 4);
  const second = recordGuardrailOutcome(file, { ...base, result: 'verified_save', evidence }, settled);
  assert.equal(second.written, false);
  assert.equal(second.duplicate, true);
  assert.equal(readCapsule(file)!.fitness.verified_saves, 4);
  assert.throws(() => recordGuardrailOutcome(file, { ...base, ticket_id: 'T-merged', result: 'verified_save', evidence: { kind: 'merged' } } as never, settled), /evidence/);
  assert.equal(readCapsule(file)!.fitness.verified_saves, 4);

  // 结构性缺陷：票号/revision/HEAD 与结局不同源、缺稳定 id、未落定（空或未来时间）、同族自审、无结论。
  const structural = [
    { ticket_id: 'T-other' }, { revision: 1 }, { head_sha: 'c'.repeat(40) }, { review_dispatch_id: '' }, { decided_at: '' },
    { decided_at: '2027-01-01T00:00:00.000Z' }, { reviewer_family: 'alpha' }, { verdict: 'maybe' },
  ];
  for (const mismatch of structural) {
    const e = reviewEvidence(base, mismatch);
    assert.throws(() => recordGuardrailOutcome(file, { ...base, result: 'verified_save', evidence: e }, { ...settled, resolveEvidence: () => hostRecord(e) }), /evidence/, JSON.stringify(mismatch));
  }
  // 证据自带全套落定字段，但宿主记录不同意：上一轮审查引用、尚未裁决的卡、查无此记录、结论不符。
  const unconfirmed: Array<[GuardrailOutcomeEvidence, GuardrailEvidenceRecord | null]> = [
    [reviewEvidence(base), hostRecord(reviewEvidence({ ...base, revision: 1 }))],
    [{ ...reviewEvidence(base), review_dispatch_id: 'dispatch-0' }, hostRecord(reviewEvidence(base))],
    [reviewEvidence(base), { ...hostRecord(reviewEvidence(base)), verdict: undefined }],
    [reviewEvidence(base), { ...hostRecord(reviewEvidence(base)), decided_at: '2026-12-01T00:00:00.000Z' }],
    [reviewEvidence(base), null],
    [overrideEvidence(base), { ...hostRecord(overrideEvidence(base)), decision: undefined }],
  ];
  for (const [e, record] of unconfirmed) {
    assert.throws(() => recordGuardrailOutcome(file, { ...base, result: 'verified_save', evidence: e }, { ...settled, resolveEvidence: () => record }), /evidence/);
  }
  assert.throws(() => recordGuardrailOutcome(file, { ...base, result: 'verified_save', evidence }, { now: NOW } as never), /evidence/);
  assert.equal(readCapsule(file)!.fitness.verified_saves, 4);

  // 作者家族以宿主记录为准：宿主记 reviewer 与作者同属 beta 时，证据自称 alpha 不能冒充异族审查。
  const forged = reviewEvidence(base, { review_dispatch_id: 'dispatch-2' });
  const sameFamilyHost = { ...hostRecord(forged), author_family: 'beta' };
  assert.throws(() => recordGuardrailOutcome(file, { ...base, result: 'verified_save', evidence: forged }, { ...settled, resolveEvidence: () => sameFamilyHost }), /evidence/);
  assert.throws(() => recordGuardrailOutcome(file, { ...base, result: 'verified_save', evidence: forged }, { ...settled, resolveEvidence: () => ({ ...hostRecord(forged), author_family: undefined }) }), /evidence/);
  // 已落定的 pass 审查不能记挽救；fail 审查也不能记误报；人工放行只证实误报。
  const inconsistent: Array<[GuardrailOutcome['result'], GuardrailOutcomeEvidence]> = [
    ['verified_save', reviewEvidence(base, { review_dispatch_id: 'dispatch-3', verdict: 'pass' })],
    ['false_alarm', reviewEvidence(base, { review_dispatch_id: 'dispatch-4' })],
    ['verified_save', overrideEvidence(base)],
  ];
  for (const [result, e] of inconsistent) {
    assert.throws(() => recordGuardrailOutcome(file, { ...base, result, evidence: e }, { ...settled, resolveEvidence: () => hostRecord(e) }), /not supported/);
  }
  assert.equal(readCapsule(file)!.fitness.verified_saves, 4);
  assert.equal(readCapsule(file)!.fitness.false_alarms, 0);
  const cleared = recordGuardrailOutcome(file, { ...base, revision: 3, head_sha: 'd'.repeat(40), result: 'false_alarm', evidence: reviewEvidence({ ...base, revision: 3, head_sha: 'd'.repeat(40) }, { review_dispatch_id: 'dispatch-5', verdict: 'pass' }) }, settled);
  assert.equal(cleared.written, true);
  assert.equal(cleared.capsule.fitness.false_alarms, 1);
  assert.equal(cleared.capsule.fitness.verified_saves, 4);

  const weakRule = forbid(), weak = capsule(weakRule, { verified_saves: 1, false_alarms: 2 });
  assert.equal(evaluateCapsuleAffinity(weak).tripped, false);
  const weakSigned = signed(weak, key.private_key), weakFile = path.join(root, 'weak.json');
  fs.writeFileSync(weakFile, JSON.stringify(weakSigned));
  const weakBase = { ticket_id: 'T2', revision: 1, head_sha: 'b'.repeat(40), capsule_digest: capsuleContentDigest(weakSigned), gate_id: weakRule.gate_id };
  const alarm = recordGuardrailOutcome(weakFile, { ...weakBase, result: 'false_alarm', evidence: overrideEvidence(weakBase) }, settled);
  assert.equal(alarm.written, true);
  assert.equal(alarm.capsule.guardrail!.mode, 'advisory');
  assert.equal(evaluateCapsuleAffinity(alarm.capsule).tripped, true);
  assert.equal(alarm.capsule.attestation, undefined, 'mode change invalidates the old content seal');
  assert.equal(recordGuardrailOutcome(weakFile, { ...weakBase, result: 'false_alarm', evidence: overrideEvidence(weakBase) }, settled).duplicate, true);
});

const replay = (rules: GuardrailRule[], rows: Array<Partial<GuardrailReplayRecord>>) => replayGuardrails(
  rows.map(({ gate_id, ...r }) => ({ ticket_id: 'T', revision: 1, head_sha: 'a'.repeat(40), gate_id: gate_id ?? rules[0]!.gate_id, phase: rules[0]!.phase, actual: 'allow', ...r })), rules);

test('offline replay counts TP/FP/FN/unknown per hundred tickets per rule and applies the promotion threshold', () => {
  const rule: GuardrailRule = { schema_version: 1, gate_id: 'gate:check', phase: 'pre_merge', mode: 'advisory', predicate: 'requires_check', file_globs: ['src/**'], check_id: 'tests' };
  const record = (ticket_id: string, actual: 'block' | 'allow' | 'unknown', passed: boolean) => ({
    ticket_id, actual, gate_id: rule.gate_id, phase: 'pre_merge' as const, files: ['src/a.ts'], checks: [{ check_id: 'tests', passed, trusted: true }],
  });
  const mixed = replay([rule], [
    record('TP', 'block', false), record('FP', 'allow', false), record('FN', 'block', true),
    record('UNKNOWN', 'unknown', false), record('TN', 'allow', true),
  ]);
  assert.equal(mixed.tickets, 5);
  const [s] = mixed.rules;
  assert.deepEqual([s!.tp, s!.fp, s!.fn, s!.unknown], [1, 1, 1, 1]);
  assert.deepEqual(s!.per_hundred, { tp: 20, fp: 20, fn: 20, unknown: 20 });
  assert.deepEqual([s!.verified_saves, s!.false_alarms, s!.promotable, mixed.promotable], [1, 1, false, false]);
  const promoted = replay([rule], [record('TP1', 'block', false), record('TP2', 'block', false), record('TP3', 'block', false), record('TN', 'allow', true)]);
  assert.equal(promoted.rules[0]!.affinity, 0.8);
  assert.equal(promoted.promotable, true);
  assert.deepEqual(promoted.rules[0]!.per_hundred, { tp: 75, fp: 0, fn: 0, unknown: 0 });
});

test('offline replay scores each rule over distinct tickets: revisions and sibling rules never accumulate toward promotion', () => {
  const rule: GuardrailRule = { schema_version: 1, gate_id: 'gate:target', phase: 'pre_merge', mode: 'advisory', predicate: 'diff_regex_forbid', regex: 'dangerous_call\\(' };
  const hit = (ticket_id: string, extra: Partial<GuardrailReplayRecord> = {}): GuardrailReplayRecord => ({
    ticket_id, revision: 1, head_sha: 'a'.repeat(40), gate_id: rule.gate_id, phase: 'pre_merge', actual: 'block', diff: '+dangerous_call()', ...extra,
  });
  const otherGate = replay([rule], [hit('T1', { gate_id: 'gate:other' })]);
  assert.deepEqual([otherGate.tickets, otherGate.rules[0]!.tp], [0, 0]);
  // 同一张票三个 revision 各命中一次：只算一张票、一次挽救，不可晋升。
  const revisions = replay([rule], [
    hit('T1', { revision: 1, head_sha: 'a'.repeat(40) }), hit('T1', { revision: 2, head_sha: 'b'.repeat(40) }), hit('T1', { revision: 3, head_sha: 'c'.repeat(40) }),
  ]);
  assert.deepEqual([revisions.tickets, revisions.rules[0]!.tickets, revisions.rules[0]!.tp, revisions.rules[0]!.fp, revisions.rules[0]!.promotable], [1, 1, 1, 0, false]);
  // 跨 revision 错配：rev 1 命中但放行是 FP，rev 2 未命中却被拦是 FN，绝不拼成 TP。
  const mismatch = replay([rule], [hit('T1', { revision: 1, head_sha: 'a'.repeat(40), actual: 'allow' }), hit('T1', { revision: 2, head_sha: 'b'.repeat(40), diff: '+safe' })]);
  assert.deepEqual([mismatch.rules[0]!.tp, mismatch.rules[0]!.fp, mismatch.rules[0]!.fn], [0, 1, 1]);
  assert.equal(mismatch.rules[0]!.promotable, false);
  // 三张票各出现一次错配：没有任何同次命中与拦截，不能晋升。
  const stitched = replay([rule], ['X1', 'X2', 'X3'].flatMap((id) => [
    hit(id, { revision: 1, head_sha: '1'.repeat(40), actual: 'allow' }), hit(id, { revision: 2, head_sha: '2'.repeat(40), diff: '+safe' }),
  ]));
  assert.deepEqual([stitched.rules[0]!.tp, stitched.rules[0]!.fp, stitched.rules[0]!.fn, stitched.rules[0]!.promotable, stitched.promotable], [0, 3, 3, false, false]);
  // 同一 (revision, head_sha) 内命中且实际被拦才是 TP；同次重复投递记录只算一次。
  const sameDelivery = replay([rule], [hit('T1', { revision: 2, head_sha: 'b'.repeat(40) }), hit('T1', { revision: 2, head_sha: 'b'.repeat(40) })]);
  assert.deepEqual([sameDelivery.rules[0]!.tp, sameDelivery.rules[0]!.fp, sameDelivery.rules[0]!.fn, sameDelivery.rules[0]!.tickets], [1, 0, 0, 1]);
  // 同票另有 TP 不抵消错配：挽救与误报并存，仍不可晋升。
  const both = replay([rule], [hit('T1', { revision: 1, head_sha: 'a'.repeat(40), actual: 'allow' }), hit('T1', { revision: 2, head_sha: 'b'.repeat(40) })]);
  assert.deepEqual([both.rules[0]!.tp, both.rules[0]!.fp, both.rules[0]!.promotable], [1, 1, false]);
  // 一票内全程未命中但实际被拦记 FN。
  assert.equal(replay([rule], [hit('T2', { diff: '+safe' })]).rules[0]!.fn, 1);
  // 三条规则各在同一张票上命中一次：每条规则都只有一次挽救，全局不可晋升。
  const rules = (['gate:a', 'gate:b', 'gate:c'] as const).map((gate_id) => ({ ...rule, gate_id }));
  const siblings = replay(rules, [hit('T9', { gate_id: 'gate:a' }), hit('T9', { gate_id: 'gate:b' }), hit('T9', { gate_id: 'gate:c' })]);
  assert.equal(siblings.tickets, 1);
  assert.deepEqual(siblings.rules.map((s) => [s.gate_id, s.tickets, s.verified_saves, s.promotable]), [['gate:a', 1, 1, false], ['gate:b', 1, 1, false], ['gate:c', 1, 1, false]]);
  assert.equal(siblings.promotable, false);
  assert.deepEqual(replay(rules, []).rules.map((s) => s.tickets), [0, 0, 0]);
  const escalate: GuardrailRule = { schema_version: 1, gate_id: 'gate:escalate', phase: 'pre_dispatch', mode: 'advisory', predicate: 'same_error_fingerprint_escalate', threshold: 2 };
  const escalation = replay([escalate], [{ ticket_id: 'T4', revision: 2, head_sha: 'e'.repeat(40), gate_id: escalate.gate_id, phase: 'pre_dispatch', actual: 'block', error_text: 'Error: same', error_history: [{ revision: 1, error_text: 'Error: same' }] }]);
  assert.deepEqual([escalation.rules[0]!.tp, escalation.rules[0]!.fn], [0, 1]);
});

const crashSetup = (ticket_id: string) => {
  const root = tmp(), key = generateCapsuleKeyPair(), file = path.join(root, 'cap_guard.json'), original = signed(capsule(), key.private_key);
  fs.writeFileSync(file, JSON.stringify(original));
  const base = { ticket_id, revision: 1, head_sha: crypto.createHash('sha256').update(ticket_id).digest('hex').slice(0, 40), capsule_digest: capsuleContentDigest(original), gate_id: original.guardrail!.gate_id };
  return { root, file, base, outcome: { ...base, result: 'verified_save' as const, evidence: reviewEvidence(base) }, opts: { now: NOW, resolveEvidence: (e: GuardrailOutcomeEvidence) => hostRecord(e) } };
};

test('an applied outcome can be redelivered after the capsule is archived', () => {
  const { root, file, outcome, opts } = crashSetup('T-archived');
  const original = recordGuardrailOutcome(file, outcome, opts);
  fs.renameSync(file, `${file}.archived`);
  assert.deepEqual(recordGuardrailOutcome(file, outcome, opts), {
    written: false, duplicate: true, capsule: original.capsule,
  });
  const ledgerFile = path.join(root, 'guardrail-outcomes.json');
  const { entries: [{ key, result, evidence_kind, at }] } = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  fs.writeFileSync(ledgerFile, JSON.stringify({ schema_version: 1, entries: [{ key, result, evidence_kind, at }] }));
  assert.deepEqual(recordGuardrailOutcome(file, outcome, opts), { written: false, duplicate: true, capsule: null });
});

test('outcome journal recovers a crash between capsule and ledger writes without double counting', (t) => {
  const { root, file, outcome, opts } = crashSetup('T-crash');
  const rename = fs.renameSync;
  let fail = true;
  const mocked = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
    if (fail && String(to) === file) { fail = false; throw new Error('injected capsule crash'); }
    rename(from, to);
  }) as typeof fs.renameSync);
  assert.throws(() => recordGuardrailOutcome(file, outcome, opts), /injected capsule crash/);
  mocked.mock.restore();
  assert.equal(readCapsule(file)!.fitness.verified_saves, 3);
  const recovered = recordGuardrailOutcome(file, outcome, opts);
  assert.equal(recovered.duplicate, true);
  assert.equal(readCapsule(file)!.fitness.verified_saves, 4);
  assert.equal(recordGuardrailOutcome(file, outcome, opts).capsule?.fitness.verified_saves, 4);
  const ledger = JSON.parse(fs.readFileSync(path.join(root, 'guardrail-outcomes.json'), 'utf8')) as { entries: Array<{ applied: boolean }> };
  assert.deepEqual(ledger.entries.map((e) => e.applied), [true]);
});

test('a newer outcome for the same capsule converges the crashed pending entry first instead of stranding it', (t) => {
  const a = crashSetup('T-A'), b = crashSetup('T-B');
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === a.file) throw new Error('injected capsule crash');
    rename(from, to);
  }) as typeof fs.renameSync);
  assert.throws(() => recordGuardrailOutcome(a.file, a.outcome, a.opts), /injected capsule crash/);
  mocked.mock.restore();
  // B 先到：先补写 A 的结局，再在其上累加 B，两笔都只计一次。
  const delivered = recordGuardrailOutcome(a.file, b.outcome, b.opts);
  assert.equal(delivered.written, true);
  assert.equal(readCapsule(a.file)!.fitness.verified_saves, 5);
  const redelivered = recordGuardrailOutcome(a.file, a.outcome, a.opts);
  assert.equal(redelivered.duplicate, true);
  assert.equal(readCapsule(a.file)!.fitness.verified_saves, 5);
  const ledger = JSON.parse(fs.readFileSync(path.join(a.root, 'guardrail-outcomes.json'), 'utf8')) as { entries: Array<{ applied?: boolean; abandoned?: boolean }> };
  assert.deepEqual(ledger.entries.map((e) => [e.applied, e.abandoned]), [[true, undefined], [true, undefined]]);
});

test('two processes delivering the same outcome serialize on the ledger lock', async (t) => {
  const { file, outcome, opts } = crashSetup('T-concurrent');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const moduleUrl = pathToFileURL(path.resolve('src/guardrails.ts')).href;
  const source = `import { recordGuardrailOutcome } from ${JSON.stringify(moduleUrl)}; const [file, raw, record] = process.argv.slice(1); recordGuardrailOutcome(file, JSON.parse(raw), { resolveEvidence: () => JSON.parse(record) });`;
  const args = [file, JSON.stringify(outcome), JSON.stringify(hostRecord(outcome.evidence))];
  const deliver = (): Promise<void> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', source, ...args], { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = ''; child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', reject); child.once('close', (code) => code === 0 ? resolve() : reject(new Error(stderr || `child exit ${code}`)));
  });
  await Promise.all([deliver(), deliver()]);
  assert.equal(readCapsule(file)!.fitness.verified_saves, 4);
  const ledger = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'guardrail-outcomes.json'), 'utf8')) as { entries: unknown[] };
  assert.equal(ledger.entries.length, 1);
});
