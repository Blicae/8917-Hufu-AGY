import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { archiveStaleCapsules, matchCapsules, type Capsule } from '../src/capsules.ts';
import { generateCapsuleKeyPair, recomputeEpochScore, signCapsulePayload, verifyCapsulePayload } from '../src/capsules-crypto.ts';
import { applyBayesianFactor, rankCandidates } from '../src/route-rank.ts';
import { computeBayesianScore, computePassK3 } from '../src/scorecard.ts';
import { computeFolderMerkleSnapshot } from './snapshot-provider-fixture.ts';
import { compileSlotWave } from '../src/slots.ts';
import { DEF_ROUTING } from '../src/routing.ts';
import { extractRunbookCandidates, parseRunbookRules, retainPendingRunbookCandidates } from '../src/runbook.ts';
import type { TicketRecord } from '../src/types.ts';
import { EngineGates, parseTestAssertionInvariant } from '../src/verify-gate.ts';

const NOW = new Date('2026-12-02T00:00:00.000Z');

test('runbook adoption and candidate retention share a 128-character safe ID limit', () => {
  const id = `candidate:${'card.T:123-456_'.repeat(10)}`.slice(0, 128);
  const valid = { id, trigger: 'verify_timeout', action: 'retry_impl', max_auto: 1 };
  const rules = [valid, { ...valid, id: `${id}x`, trigger: 'review_error' }, { ...valid, id: 'other rule', trigger: 'scope_violation' }];
  assert.deepEqual(parseRunbookRules({ rules }), [valid]);
  assert.deepEqual(retainPendingRunbookCandidates(rules, [], []), [valid]);
});

test('gate-cap candidates use the current card trigger and still check historical redlines', () => {
  const timeout = { event_type: 'decide_card', summary: 'retry_impl', payload_json: {
    id: 'card:T-1:gate_cap:1', body: 'verification timed out', evidence_text: 'scope_violation: tests/unit.test.ts', paths: ['tests/unit.test.ts'],
  } };
  const candidates = extractRunbookCandidates([timeout]);
  assert.deepEqual(candidates.map(({ trigger, action }) => [trigger, action]), [['verify_timeout', 'retry_impl']]);
  assert.deepEqual(extractRunbookCandidates([{ ...timeout, payload_json: { ...timeout.payload_json, evidence_text: 'data loss' } }]), []);
});

function capsule(id: string, lastVerifiedAt = '2026-12-01T00:00:00.000Z'): Capsule {
  return {
    capsule_id: id, schema_version: 1, scope: 'worker', stack_bucket: 'node', status: 'active',
    match: { engines: ['codex'], platforms: [], file_globs: ['src/**/*.ts'], error_regex: 'error TS2322', excludes: [] },
    patch: { coder_hint: `核对类型边界 ${id}`, reviewer_rule: '确认错误不再出现', verify_guard_regex: 'error TS2322' },
    fitness: { confidence: 0.8, verified_saves: 4, false_alarms: 0, last_verified_at: lastVerifiedAt, dep_major: null },
    provenance_chain: [],
  };
}

test('P-01: assertion-count invariant rejects fake green and gate cap allows exactly two rework rounds', (t) => {
  assert.deepEqual(parseTestAssertionInvariant(['node', '--test', 'tests/unit.test.ts'], 'ℹ tests 3\nℹ pass 3\nℹ fail 0\nℹ skipped 0\nℹ todo 0\n'), { run: 3, skipped: 0, fail: null });
  assert.match(parseTestAssertionInvariant(['node', '--test', 'tests/unit.test.ts'], 'ℹ tests 0\nℹ pass 0\nℹ fail 0\n')!.fail!, /executed 0 tests/);
  assert.match(parseTestAssertionInvariant(['npm', 'test'], 'build complete\n')!.fail!, /without any test summary/);
  assert.equal(parseTestAssertionInvariant(['npm', 'run', 'build'], ''), null);

  type GateCapContext = {
    gateFailedHopSet: () => Set<number>;
    store: { saveTicket: (ticket: TicketRecord) => void; db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } };
    engine: { project: string };
  };
  const parkOnGateCap = (EngineGates.prototype as unknown as {
    parkOnGateCap: (this: GateCapContext, ticket: TicketRecord, revision: number, title: string, detail: string) => boolean;
  }).parkOnGateCap;
  let failedHops = new Set<number>();
  const saved: TicketRecord[] = [], cards: unknown[][] = [], microtasks: Array<() => void> = [];
  t.mock.method(globalThis, 'queueMicrotask', (callback: () => void) => { microtasks.push(callback); });
  const context: GateCapContext = {
    gateFailedHopSet: () => failedHops,
    store: {
      saveTicket: (ticket) => saved.push({ ...ticket }),
      db: { prepare: (sql) => { assert.match(sql, /INSERT OR IGNORE INTO cards/); return { run: (...args) => { cards.push(args); } }; } },
    },
    engine: { project: 'demo' },
  };
  const ticket = { id: 'P-01', revision: 1, hops: 1, state: 'queued' } as TicketRecord;
  const attempt = (auditHops: number[], currentHop: number) => {
    failedHops = new Set(auditHops);
    ticket.hops = currentHop;
    ticket.state = 'queued';
    return parkOnGateCap.call(context, ticket, 1, 'gate cap', 'verification failed');
  };
  assert.equal(attempt([1], 1), false, 'the first failed attempt triggers rework');
  assert.equal(attempt([1], 2), false, 'the second failed attempt is still within two rework rounds');
  assert.equal(attempt([1, 2], 3), true, 'the next failure parks instead of starting another round');
  assert.equal(ticket.state, 'waiting_human');
  assert.equal(saved.at(-1)?.state, 'waiting_human');
  assert.equal(cards.length, 1);
  assert.equal(microtasks.length, 1);
  assert.equal(attempt([1, 1, 2], 2), false, 'duplicate audit hops do not consume extra rounds');
});

test('P-02: Bayesian smoothing, Pass^3 and deterministic routing use the same evidence', () => {
  assert.equal(computeBayesianScore(1, 100, 50), 66.7);
  assert.equal(computeBayesianScore(10, 100, 50), 91.7);
  assert.equal(computeBayesianScore(0, 100, 50), 50);
  assert.equal(computePassK3(50), 12.5);
  assert.equal(computePassK3(66.7), 29.7);

  const strong = applyBayesianFactor(0.9, 5, 0.5), weak = applyBayesianFactor(0.1, 5, 0.5);
  assert.ok(strong > 1 && weak < 1);
  assert.equal(applyBayesianFactor(0.9, 5, 0.5), strong);
  assert.equal(applyBayesianFactor(0, 0, 0, 0, () => { throw new Error('deterministic path must not sample'); }), 1);

  const executors = {
    weak: { command: 'weak', family: 'family-a' },
    strong: { command: 'strong', family: 'family-b' },
  };
  const ctx = {
    bayes: { weak: { raw: 0.1, runs: 5 }, strong: { raw: 0.9, runs: 5 } }, priorMean: 0.5,
    rng: () => { throw new Error('epsilon=0 must not sample'); },
  };
  const args = ['impl', ['weak', 'strong'], ctx, executors, DEF_ROUTING, null, (ex: string) => ex, () => false] as const;
  assert.deepEqual(rankCandidates(...args).ordered, ['strong', 'weak']);
  assert.deepEqual(rankCandidates(...args).ordered, ['strong', 'weak']);
});

test('P-03: Ed25519 DSSE verifies signed payloads and rejects tampering', () => {
  const key = generateCapsuleKeyPair(), other = generateCapsuleKeyPair();
  const envelope = signCapsulePayload({ capsule_id: 'cap-demo', score: 0.5 }, key.private_key, 'demo');
  const verified = verifyCapsulePayload(envelope, key.public_key);
  assert.deepEqual(verified, { ok: true, payload: { capsule_id: 'cap-demo', score: 0.5 } });
  const changedPayload = { ...envelope, payload: Buffer.from(JSON.stringify({ capsule_id: 'cap-demo', score: 1 })).toString('base64') };
  assert.equal(verifyCapsulePayload(changedPayload, key.public_key).ok, false);
  const signatures = [{ ...envelope.signatures[0]!, sig: envelope.signatures[0]!.sig.replace(/^./, (first) => first === 'A' ? 'B' : 'A') }];
  assert.equal(verifyCapsulePayload({ ...envelope, signatures }, key.public_key).ok, false);
  assert.equal(verifyCapsulePayload(envelope, other.public_key).ok, false);
});

test('P-03: epoch scores are reproducible and capsule matching stays bounded and fast', (t) => {
  assert.deepEqual(recomputeEpochScore({ verified_saves: 4, false_alarms: 1, injections: 7 }), {
    formula_epoch: 'hufu-score/v1', score: 0.429, saves: 4, false_alarms: 1, injections: 7,
  });
  assert.deepEqual(recomputeEpochScore({ verified_saves: -2, false_alarms: 2.8 }), {
    formula_epoch: 'hufu-score/v1', score: -0.5, saves: 0, false_alarms: 2, injections: 2,
  });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-patent-capsules-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(root, `cap-${i}.json`), JSON.stringify(capsule(`cap-${i}`)));
  const query = { dir: root, text: 'error TS2322: type mismatch', engines: ['codex'], files: ['src/example.ts'], stack_bucket: 'node', now: NOW };
  const matched = matchCapsules(query);
  assert.ok(matched.includes('cap-0'));
  assert.ok(Buffer.byteLength(matched, 'utf8') <= 600);
  matchCapsules(query);
  const started = performance.now(), repeated = matchCapsules(query), elapsed = performance.now() - started;
  assert.equal(repeated, matched);
  assert.ok(elapsed < 5, `deterministic capsule matching took ${elapsed.toFixed(3)}ms`);
});

test('P-03: capsules older than 180 days stop matching and move to the archive', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-patent-stale-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'cap-old.json'), JSON.stringify(capsule('cap-old', '2026-06-01T00:00:00.000Z')));
  assert.equal(matchCapsules({ dir: root, text: 'error TS2322', engines: ['codex'], now: NOW }), '');
  assert.deepEqual(archiveStaleCapsules(root, NOW), ['cap-old']);
  assert.equal(fs.existsSync(path.join(root, 'cap-old.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'archive', 'cap-old.json')), true);
  assert.deepEqual(archiveStaleCapsules(root, NOW), []);
});

test('P-04: slot compilation rejects overlapping write sets and assigns staggered ports', () => {
  const conflict = compileSlotWave('std-feature-dual', [
    { id: 'api', allowed_files: ['src/api/handler.ts'] },
    { id: 'tests', allowed_files: ['src/api'] },
  ]);
  assert.deepEqual(conflict, {
    ok: false, error: 'write_set_conflict',
    detail: 'allowed_files overlap within a parallel wave: api×tests', conflicts: [['api', 'tests']],
  });
  const plan = compileSlotWave('parallel-test-fill', [
    { id: 'a', allowed_files: ['tests/a.test.ts'] },
    { id: 'b', allowed_files: ['tests/b.test.ts'] },
    { id: 'c', allowed_files: ['tests/c.test.ts'], depends_on: ['a'] },
  ]);
  assert.ok(plan.ok);
  assert.deepEqual(plan.waves, [{ index: 1, task_ids: ['a', 'b'] }, { index: 2, task_ids: ['c'] }]);
  assert.deepEqual(plan.tasks.map((task) => task.port), [3200, 3207, 3214]);
  assert.equal(new Set(plan.tasks.map((task) => task.port)).size, 3);
});

test('P-04: folder Merkle snapshots are deterministic across creation order and sensitive to content', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-patent-merkle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const left = path.join(root, 'left'), right = path.join(root, 'right');
  fs.mkdirSync(path.join(left, 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(right, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(left, 'z.txt'), 'last\n');
  fs.writeFileSync(path.join(left, 'pkg', 'a.txt'), 'first\n');
  fs.writeFileSync(path.join(right, 'pkg', 'a.txt'), 'first\n');
  fs.writeFileSync(path.join(right, 'z.txt'), 'last\n');
  fs.mkdirSync(path.join(left, '.hidden'));
  fs.writeFileSync(path.join(left, '.hidden', 'ignored.txt'), 'not hashed\n');

  const first = computeFolderMerkleSnapshot(left);
  assert.match(first.digest, /^[0-9a-f]{40}$/);
  assert.equal(first.file_count, 2);
  assert.deepEqual(computeFolderMerkleSnapshot(left), first);
  assert.equal(computeFolderMerkleSnapshot(right).digest, first.digest);
  assert.deepEqual(computeFolderMerkleSnapshot(left, { readOnly: true }), { ...first, read_only: true });
  fs.writeFileSync(path.join(right, 'pkg', 'a.txt'), 'changed\n');
  assert.notEqual(computeFolderMerkleSnapshot(right).digest, first.digest);
});
