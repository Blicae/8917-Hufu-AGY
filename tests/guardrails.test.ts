import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { evaluateCapsuleAffinity, matchCapsules, readCapsule, saveCapsule, selectCapsules, type Capsule } from '../src/capsules.ts';
import { attestCapsuleFitness, attestationMatches, capsuleContentDigest, generateCapsuleKeyPair, readCapsulePublicKey, verifyCapsulePayload } from '../src/capsules-crypto.ts';
import { errorFingerprint, evaluateGuardrail, recordGuardrailOutcome, replayGuardrails, validateGuardrailRule, type GuardrailRule } from '../src/guardrails.ts';
import { GuardrailRuntime } from '../src/guardrail-runtime.ts';
import { HufuEngine } from '../src/engine.ts';
import { HufuStore } from '../src/store.ts';
import type { DispatchRecord, RunnerAdapter, TicketRecord } from '../src/types.ts';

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
  for (const regex of ['(a+)+$', '(?:ab*){2,4}', '(a|aa)+$', '(?:foo|foo)*', 'a*a*b', 'a?a?a?b', 'a'.repeat(161), '[unterminated']) {
    const rule = { ...forbid(), predicate: 'diff_regex_forbid' as const, regex };
    assert.notEqual(validateGuardrailRule(rule), null, regex);
    assert.equal(evaluateGuardrail(rule, { phase: 'pre_merge', diff: `+${'a'.repeat(30)}` }).action, 'unknown');
  }
  assert.equal(validateGuardrailRule(forbid()), null);
  assert.equal(evaluateGuardrail(forbid('advisory'), { phase: 'pre_merge', diff: '-dangerous_call()\n+safe_call()' }).action, 'allow');
  assert.equal(evaluateGuardrail(forbid('advisory'), { phase: 'pre_merge', diff: '+++ b/dangerous_call()' }).action, 'allow');
  assert.equal(evaluateGuardrail(forbid('advisory'), { phase: 'pre_merge', diff: '+++dangerous_call()' }).action, 'advise');
  assert.equal(evaluateGuardrail(forbid('advisory'), { phase: 'pre_merge', diff: `+${'a'.repeat(5000)}dangerous_call()` }).action, 'unknown');
  const output = { ...forbid('advisory'), predicate: 'verify_output_regex_forbid' as const };
  assert.equal(evaluateGuardrail(output, { phase: 'pre_merge', verify_output: 'ok\ndangerous_call()\n' }).action, 'advise');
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

test('outcome attribution is evidence-gated, idempotent and drops enforce to advisory below affinity floor', () => {
  const root = tmp(), key = generateCapsuleKeyPair();
  const file = path.join(root, 'cap_guard.json');
  const original = signed(capsule(), key.private_key);
  fs.writeFileSync(file, JSON.stringify(original, null, 2));
  const base = { ticket_id: 'T1', revision: 2, head_sha: 'a'.repeat(40), capsule_digest: capsuleContentDigest(original), gate_id: forbid().gate_id };
  const evidence = { kind: 'independent_review' as const, reviewer_family: 'beta', author_family: 'alpha', reference: 'review:T1:2', ticket_id: base.ticket_id, revision: base.revision, head_sha: base.head_sha };
  const first = recordGuardrailOutcome(file, { ...base, result: 'verified_save', evidence }, { now: NOW });
  assert.equal(first.written, true);
  assert.equal(first.capsule.fitness.verified_saves, 4);
  const second = recordGuardrailOutcome(file, { ...base, result: 'verified_save', evidence }, { now: NOW });
  assert.equal(second.written, false);
  assert.equal(second.duplicate, true);
  assert.equal(readCapsule(file)!.fitness.verified_saves, 4);
  assert.throws(() => recordGuardrailOutcome(file, { ...base, ticket_id: 'T-merged', result: 'verified_save', evidence: { kind: 'merged' } } as never), /evidence/);
  for (const mismatch of [{ ticket_id: 'T-other' }, { revision: 1 }, { head_sha: 'c'.repeat(40) }]) {
    assert.throws(() => recordGuardrailOutcome(file, {
      ...base, ticket_id: `T-mismatch-${Object.keys(mismatch)[0]}`, result: 'verified_save', evidence: { ...evidence, ...mismatch },
    }), /evidence/);
  }

  const weakRule = forbid(), weak = capsule(weakRule, { verified_saves: 1, false_alarms: 2 });
  assert.equal(evaluateCapsuleAffinity(weak).tripped, false);
  const weakSigned = signed(weak, key.private_key), weakFile = path.join(root, 'weak.json');
  fs.writeFileSync(weakFile, JSON.stringify(weakSigned));
  const alarm = recordGuardrailOutcome(weakFile, {
    ticket_id: 'T2', revision: 1, head_sha: 'b'.repeat(40), capsule_digest: capsuleContentDigest(weakSigned), gate_id: weakRule.gate_id,
    result: 'false_alarm', evidence: { kind: 'approve_override', actor: 'owner', reference: 'card:T2', ticket_id: 'T2', revision: 1, head_sha: 'b'.repeat(40) },
  }, { now: NOW });
  assert.equal(alarm.capsule.guardrail!.mode, 'advisory');
  assert.equal(evaluateCapsuleAffinity(alarm.capsule).tripped, true);
  assert.equal(alarm.capsule.attestation, undefined, 'mode change invalidates the old content seal');
  assert.equal(recordGuardrailOutcome(weakFile, {
    ticket_id: 'T2', revision: 1, head_sha: 'b'.repeat(40), capsule_digest: capsuleContentDigest(weakSigned), gate_id: weakRule.gate_id,
    result: 'false_alarm', evidence: { kind: 'approve_override', actor: 'owner', reference: 'card:T2', ticket_id: 'T2', revision: 1, head_sha: 'b'.repeat(40) },
  }, { now: NOW }).duplicate, true);
});

test('offline replay counts TP/FP/FN/unknown per hundred tickets and applies the promotion threshold', () => {
  const rule: GuardrailRule = { schema_version: 1, gate_id: 'gate:check', phase: 'pre_merge', mode: 'advisory', predicate: 'requires_check', file_globs: ['src/**'], check_id: 'tests' };
  const record = (ticket_id: string, actual: 'block' | 'allow' | 'unknown', passed: boolean) => ({
    ticket_id, revision: 1, head_sha: 'a'.repeat(40), gate_id: rule.gate_id, phase: 'pre_merge' as const, actual,
    files: ['src/a.ts'], checks: [{ check_id: 'tests', passed, trusted: true }],
  });
  const replay = replayGuardrails([
    record('TP', 'block', false), record('FP', 'allow', false), record('FN', 'block', true),
    record('UNKNOWN', 'unknown', false), record('TN', 'allow', true),
  ], [rule]);
  assert.deepEqual([replay.tp, replay.fp, replay.fn, replay.unknown], [1, 1, 1, 1]);
  assert.deepEqual(replay.per_hundred, { tp: 20, fp: 20, fn: 20, unknown: 20 });
  assert.deepEqual([replay.verified_saves, replay.false_alarms, replay.promotable], [1, 1, false]);
  const promoted = replayGuardrails([
    record('TP1', 'block', false), record('TP2', 'block', false), record('TP3', 'block', false), record('TN', 'allow', true),
  ], [rule]);
  assert.equal(promoted.affinity, 0.8);
  assert.equal(promoted.promotable, true);
  assert.deepEqual(promoted.per_hundred, { tp: 75, fp: 0, fn: 0, unknown: 0 });
});


test('offline replay binds outcomes to gate, phase, revision and HEAD instead of ticket-level blocks', () => {
  const rule: GuardrailRule = { schema_version: 1, gate_id: 'gate:target', phase: 'pre_merge', mode: 'advisory', predicate: 'diff_regex_forbid', regex: 'dangerous_call\\(' };
  const row = (ticket_id: string, revision: number, head_sha: string, gate_id: string, actual: 'block' | 'allow') => ({
    ticket_id, revision, head_sha, gate_id, phase: 'pre_merge' as const, actual, diff: '+dangerous_call()',
  });
  const otherGates = replayGuardrails([
    row('T1', 1, 'a'.repeat(40), 'gate:other', 'block'),
    row('T2', 1, 'b'.repeat(40), 'gate:other', 'block'),
    row('T3', 1, 'c'.repeat(40), 'gate:other', 'block'),
  ], [rule]);
  assert.deepEqual([otherGates.tickets, otherGates.tp, otherGates.promotable], [0, 0, false]);
  const revisions = replayGuardrails([
    row('T1', 1, 'a'.repeat(40), rule.gate_id, 'block'),
    row('T1', 2, 'd'.repeat(40), rule.gate_id, 'allow'),
  ], [rule]);
  assert.deepEqual([revisions.tickets, revisions.tp, revisions.fp, revisions.unknown], [2, 1, 1, 0]);
  const escalate: GuardrailRule = { schema_version: 1, gate_id: 'gate:escalate', phase: 'pre_dispatch', mode: 'advisory', predicate: 'same_error_fingerprint_escalate', threshold: 2 };
  const escalation = replayGuardrails([{ ticket_id: 'T4', revision: 2, head_sha: 'e'.repeat(40), gate_id: escalate.gate_id, phase: 'pre_dispatch', actual: 'block', error_text: 'Error: same', error_history: [{ revision: 1, error_text: 'Error: same' }] }], [escalate]);
  assert.deepEqual([escalation.tp, escalation.fn], [0, 1]);
});


function runtimeTicket(p: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: 'T-runtime', title: 'dangerous_call 修复', state: 'queued', revision: 1, host: 'local', worktree: '/wt/missing',
    branch: 'feat', target_branch: 'main', base_sha: 'a'.repeat(40), head_sha: null, reviewed_sha: null,
    author_family: 'alpha', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: NOW.toISOString(), allowed_files: ['src/lib/a.ts'], ...p,
  };
}
function runtimeAdapter(head: string, onMerge: () => void = () => {}): RunnerAdapter {
  return {
    async start(req) { return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; },
    async status(id) { return { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
    async cancel() { return { remote: 'dead' }; },
    async probeTracker() { return { schema_version: 1, project: 'repo-a', iid: 1, url: '', state: 'opened', source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null }; },
    async inspectWorktree() { return { clean: true, head_sha: head, stash_count: 0, extra_ignored: [], status_text: '' }; },
    async removeWorktreeSafe() { return { removed: true }; },
    async mergeMr() { return { merged: false }; },
    async mergeLocal() { onMerge(); return { merged: true }; },
    async detectTracker() { return 'local'; },
    async checkMergeBase() { return { merge_base: 'a'.repeat(40), is_ancestor: true }; },
  };
}
function installRuntimeCapsule(root: string, original: Capsule, key: ReturnType<typeof generateCapsuleKeyPair>): Capsule {
  const c = signed(original, key.private_key);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'attestation-key.json'), JSON.stringify(key));
  fs.writeFileSync(path.join(root, `${c.capsule_id}.json`), JSON.stringify(c, null, 2));
  fs.writeFileSync(path.join(root, 'guardrail-authorizations.json'), JSON.stringify({ schema_version: 1, authorizations: [{ repo: 'repo-a', capsule_digest: capsuleContentDigest(c), mode: 'enforce' }] }));
  return c;
}
function gitFixture(root: string): { worktree: string; base: string; head: string } {
  const worktree = path.join(root, 'wt');
  fs.mkdirSync(path.join(worktree, 'src', 'lib'), { recursive: true });
  const git = (args: string[]): string => execFileSync('git', args, {
    cwd: worktree, encoding: 'utf8', shell: false,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Hufu Test', GIT_AUTHOR_EMAIL: 'hufu-test@example.com', GIT_COMMITTER_NAME: 'Hufu Test', GIT_COMMITTER_EMAIL: 'hufu-test@example.com' },
  }).trim();
  git(['init', '-b', 'main']);
  fs.writeFileSync(path.join(worktree, 'src', 'lib', 'a.ts'), 'export const safe = 1;\n');
  git(['add', '-A']); git(['commit', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(worktree, 'src', 'lib', 'a.ts'), 'export const safe = 1;\ndangerous_call();\n');
  git(['add', '-A']); git(['commit', '-m', 'dangerous']);
  return { worktree, base, head: git(['rev-parse', 'HEAD']) };
}

test('real dispatch path applies a signed owner-authorized pre_dispatch block before starting a worker', async (t) => {
  const root = tmp(), key = generateCapsuleKeyPair();
  const rule: GuardrailRule = { schema_version: 1, gate_id: 'gate:dispatch-check', phase: 'pre_dispatch', mode: 'enforce', predicate: 'requires_check', file_globs: ['src/**'], check_id: 'typecheck' };
  const c = installRuntimeCapsule(root, capsule(rule), key), store = new HufuStore(path.join(root, 'hufu.sqlite'));
  t.after(() => { store.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const ad = runtimeAdapter('a'.repeat(40));
  const engine = new HufuEngine(store, ad, {
    project: 'repo-a', codingExecutors: ['coder'], reviewExecutors: ['reviewer'], families: { coder: 'alpha', reviewer: 'beta' },
    workflow: { review_mode: 'single', review_executors: ['reviewer'], auto_detect_skills: false, enabled_skills: [], extra_instructions: [] },
    guardrails: { root, authorizations: [{ repo: 'repo-a', capsule_digest: capsuleContentDigest(c), mode: 'enforce' }] },
  });
  store.putTicket(runtimeTicket({ verify_commands: [] }));
  const result = await engine.kick('T-runtime', 'coder');
  assert.equal(result.reason, 'guardrail:gate:dispatch-check');
  assert.equal(store.getTicket('T-runtime')!.state, 'waiting_human');
  assert.equal(store.inflight().length, 0);
  assert.ok(store.why('T-runtime').some((e) => e.event_type === 'guardrail_decision' && e.summary.endsWith(':block')));
});

test('real review and merge paths enforce the same capsule against actual Git diff', async (t) => {
  const root = tmp(), key = generateCapsuleKeyPair(), fixture = gitFixture(root), store = new HufuStore(path.join(root, 'hufu.sqlite'));
  t.after(() => { store.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let merges = 0;
  const engine = new HufuEngine(store, runtimeAdapter(fixture.head, () => { merges++; }), {
    project: 'repo-a', trackerKind: 'local', codingExecutors: ['coder'], reviewExecutors: ['reviewer'], families: { coder: 'alpha', reviewer: 'beta' },
    workflow: { review_mode: 'single', review_executors: ['reviewer'], auto_detect_skills: false, enabled_skills: [], extra_instructions: [] }, guardrails: { root },
  });
  const reviewRule = { ...forbid(), gate_id: 'gate:review-diff', phase: 'pre_review' as const };
  installRuntimeCapsule(root, capsule(reviewRule), key);
  store.putTicket(runtimeTicket({ worktree: fixture.worktree, base_sha: fixture.base, head_sha: null }));
  const review = await engine.beginReviews('T-runtime');
  assert.equal(review.reason, 'guardrail:gate:review-diff');
  assert.equal(store.getTicket('T-runtime')!.state, 'waiting_human');
  assert.equal(store.inflight().length, 0);

  const mergeRule = { ...forbid(), gate_id: 'gate:merge-diff' };
  installRuntimeCapsule(root, capsule(mergeRule), key);
  store.saveTicket({ ...store.getTicket('T-runtime')!, state: 'ready_to_merge', head_sha: fixture.head, reviewed_sha: fixture.head });
  const merge = await engine.approveMerge('T-runtime');
  assert.equal(merge.reason, 'guardrail:gate:merge-diff');
  assert.equal(merges, 0);
  assert.ok(store.why('T-runtime').some((e) => e.event_type === 'guardrail_decision' && e.summary === 'gate:merge-diff:block'));
});

test('runtime outcome attribution verifies the persisted independent review before counting a save', (t) => {
  const root = tmp(), key = generateCapsuleKeyPair(), fixture = gitFixture(root), store = new HufuStore(path.join(root, 'hufu.sqlite'));
  t.after(() => { store.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const runtime = new GuardrailRuntime('repo-a', { root });
  installRuntimeCapsule(root, capsule({ ...forbid('advisory'), phase: 'pre_review' }), key);
  const ticket = runtimeTicket({ worktree: fixture.worktree, base_sha: fixture.base, head_sha: fixture.head, state: 'reviewing' });
  store.putTicket(ticket);
  const audit = (id: string, event: string, summary: string, dispatchId?: string | null, payload?: unknown): void => store.audit(id, event, summary, dispatchId, payload);
  const run = runtime.run(ticket, 'pre_review', ticket.title, store, audit, { head_sha: fixture.head, current_family: 'alpha' });
  assert.equal(run.decisions[0]!.action, 'advise');
  const dispatch: DispatchRecord = {
    dispatch_id: 'review-1', ticket_id: ticket.id, revision: 1, role: 'review', executor: 'reviewer', family: 'beta', host: 'local',
    state: 'inflight', remote_handle: 'round-1', exit_code: null, error_code: null, retry_after_at: null,
    receipt_path: path.join(root, 'review.json'), created_at: store.now(), finished_at: null,
  };
  store.insertDispatch(dispatch);
  runtime.recordReview(store, ticket, dispatch.dispatch_id, 'beta', 'fail');
  assert.equal(readCapsule(path.join(root, 'cap_guard.json'))!.fitness.verified_saves, 3, 'unpersisted review evidence is rejected');
  store.audit(ticket.id, 'review_verdict', 'reviewer:fail', dispatch.dispatch_id, { head: fixture.head, family: 'beta' });
  runtime.recordReview(store, ticket, dispatch.dispatch_id, 'beta', 'fail');
  assert.equal(readCapsule(path.join(root, 'cap_guard.json'))!.fitness.verified_saves, 4);
  runtime.recordReview(store, ticket, dispatch.dispatch_id, 'beta', 'fail');
  assert.equal(readCapsule(path.join(root, 'cap_guard.json'))!.fitness.verified_saves, 4, 'replay remains idempotent');
  const checkRule: GuardrailRule = { schema_version: 1, gate_id: 'gate:trusted-check', phase: 'pre_review', mode: 'advisory', predicate: 'requires_check', file_globs: ['src/**'], check_id: 'typecheck' };
  installRuntimeCapsule(root, capsule(checkRule), key);
  const checkedTicket = { ...ticket, verify_commands: [['npm', 'run', 'typecheck']] };
  assert.equal(runtime.run(checkedTicket, 'pre_review', ticket.title, store, audit, { head_sha: fixture.head }).decisions[0]!.action, 'advise', 'configured is not passed');
  store.audit(ticket.id, 'verify_passed', fixture.head, null, { revision: 1, head_sha: fixture.head, verify_output: 'ok\ndangerous_call()\n' });
  assert.equal(runtime.run(checkedTicket, 'pre_review', ticket.title, store, audit, { head_sha: fixture.head }).decisions[0]!.action, 'allow');
  const outputRule: GuardrailRule = { schema_version: 1, gate_id: 'gate:verify-output', phase: 'pre_review', mode: 'advisory', predicate: 'verify_output_regex_forbid', regex: 'dangerous_call\\(' };
  installRuntimeCapsule(root, capsule(outputRule), key);
  assert.equal(runtime.run(ticket, 'pre_review', ticket.title, store, audit, { head_sha: fixture.head }).decisions[0]!.action, 'advise');
});


test('outcome journal recovers a crash between capsule and ledger writes without double counting', (t) => {
  const root = tmp(), key = generateCapsuleKeyPair(), file = path.join(root, 'cap_guard.json'), original = signed(capsule(), key.private_key);
  fs.writeFileSync(file, JSON.stringify(original));
  const outcome = {
    ticket_id: 'T-crash', revision: 1, head_sha: 'a'.repeat(40), capsule_digest: capsuleContentDigest(original), gate_id: original.guardrail!.gate_id,
    result: 'verified_save' as const,
    evidence: { kind: 'independent_review' as const, reviewer_family: 'beta', author_family: 'alpha', reference: 'review-crash', ticket_id: 'T-crash', revision: 1, head_sha: 'a'.repeat(40) },
  };
  const rename = fs.renameSync;
  let fail = true;
  const mocked = t.mock.method(fs, 'renameSync', ((from: fs.PathLike, to: fs.PathLike) => {
    if (fail && String(to) === file) { fail = false; throw new Error('injected capsule crash'); }
    rename(from, to);
  }) as typeof fs.renameSync);
  assert.throws(() => recordGuardrailOutcome(file, outcome), /injected capsule crash/);
  mocked.mock.restore();
  assert.equal(readCapsule(file)!.fitness.verified_saves, 3);
  const recovered = recordGuardrailOutcome(file, outcome);
  assert.equal(recovered.duplicate, true);
  assert.equal(readCapsule(file)!.fitness.verified_saves, 4);
  assert.equal(recordGuardrailOutcome(file, outcome).capsule.fitness.verified_saves, 4);
  const ledger = JSON.parse(fs.readFileSync(path.join(root, 'guardrail-outcomes.json'), 'utf8')) as { entries: Array<{ applied: boolean }> };
  assert.deepEqual(ledger.entries.map((e) => e.applied), [true]);
});

test('two processes delivering the same outcome serialize on the ledger lock', async (t) => {
  const root = tmp(), key = generateCapsuleKeyPair(), file = path.join(root, 'cap_guard.json'), original = signed(capsule(), key.private_key);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(file, JSON.stringify(original));
  const outcome = {
    ticket_id: 'T-concurrent', revision: 1, head_sha: 'b'.repeat(40), capsule_digest: capsuleContentDigest(original), gate_id: original.guardrail!.gate_id,
    result: 'verified_save',
    evidence: { kind: 'independent_review', reviewer_family: 'beta', author_family: 'alpha', reference: 'review-concurrent', ticket_id: 'T-concurrent', revision: 1, head_sha: 'b'.repeat(40) },
  };
  const moduleUrl = pathToFileURL(path.resolve('src/guardrails.ts')).href;
  const source = `import { recordGuardrailOutcome } from ${JSON.stringify(moduleUrl)}; const [file, raw] = process.argv.slice(1); recordGuardrailOutcome(file, JSON.parse(raw));`;
  const deliver = (): Promise<void> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', source, file, JSON.stringify(outcome)], { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = ''; child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', reject); child.once('close', (code) => code === 0 ? resolve() : reject(new Error(stderr || `child exit ${code}`)));
  });
  await Promise.all([deliver(), deliver()]);
  assert.equal(readCapsule(file)!.fitness.verified_saves, 4);
  const ledger = JSON.parse(fs.readFileSync(path.join(root, 'guardrail-outcomes.json'), 'utf8')) as { entries: unknown[] };
  assert.equal(ledger.entries.length, 1);
});
