import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { archiveStaleCapsules, detectDepMajor, distillCapsuleDraft, distillGateIncident, errorSignature, evaluateCapsuleAffinity, exportCapsuleAsSkillMd, isCapsuleStale, listCapsuleSummaries, matchCapsules, readCapsule, renderCapsules, safeMatchCapsules, saveCapsule, type Capsule } from '../src/capsules.ts';
import { attestCapsuleFitness, attestationMatches, capsuleContentDigest, capsulesRoot, dssePae, ensureCapsuleKeyPair, generateCapsuleKeyPair, recomputeEpochScore, scanAndRedactCapsule, signCapsulePayload, verifyCapsulePayload, CAPSULE_PAYLOAD_TYPE } from '../src/capsules-crypto.ts';
import { HufuEngine } from '../src/engine.ts';
import { isReviewSandboxInitFailure } from '../src/routing.ts';
import { HufuStore } from '../src/store.ts';
import type { DispatchObservation, DispatchRequest, ExecutorSpec, RunnerAdapter, TicketRecord } from '../src/types.ts';
import { parseTestAssertionInvariant, replayVerifyPatch, resolveVerifyBin, runVerifyCommand, type VerifyGitPort } from '../src/verify-gate.ts';

const CAPS = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-capsules-')));
process.env.HUFU_CAPSULES_DIR = CAPS;
const RAW = { verified_saves: 0, false_alarms: 0 };
const BASE = '1'.repeat(40), HEAD = 'b'.repeat(40), HEAD2 = 'c'.repeat(40), TIP = '3'.repeat(40);
const tmp = (): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-cap-')));

function capsule(p: Partial<Capsule> = {}, fitness: Partial<Capsule['fitness']> = {}): Capsule {
  const at = new Date('2026-12-01T00:00:00.000Z').toISOString();
  return {
    capsule_id: `cap_${Math.random().toString(16).slice(2, 10)}`, schema_version: 1, scope: 'worker', stack_bucket: 'node-ts', status: 'active',
    match: { engines: [], platforms: [], file_globs: [], error_regex: 'error TS2322', excludes: [] },
    patch: { coder_hint: '补上 null 收窄后再访问属性', reviewer_rule: '确认联合类型已收窄', verify_guard_regex: 'error TS2322' },
    fitness: { confidence: 0.9, verified_saves: 3, false_alarms: 0, last_verified_at: at, dep_major: null, ...fitness },
    provenance_chain: [{ ticket_id: 'T9', revision: 1, trigger: 'fix_pass', at }], ...p,
  };
}

test('capsules root is physically separated: env override wins, default lives under ~/.hufu/capsules', () => {
  assert.equal(capsulesRoot(), CAPS);
  const saved = process.env.HUFU_CAPSULES_DIR;
  delete process.env.HUFU_CAPSULES_DIR;
  try {
    assert.equal(capsulesRoot(), path.join(os.homedir(), '.hufu', 'capsules'));
    assert.equal(path.basename(capsulesRoot()), 'capsules');
    assert.equal(capsulesRoot().includes('.hufu'), true);
  } finally { process.env.HUFU_CAPSULES_DIR = saved; }
});

test('distill is idempotent per ticket+revision+trigger, skips infra failures and manual overrides, and redacts', () => {
  const dir = path.join(tmp(), 'drafts');
  const input = { ticket_id: 'T-100', revision: 2, trigger: 'fix_pass' as const, title: 'fix types', failure_text: 'src/a.ts:12:5 - error TS2322: Type string is not assignable to number at /home/alice/secret/x.ts', fix_text: '改用 Number() 收窄', dir };
  const first = distillCapsuleDraft(input);
  const second = distillCapsuleDraft(input), third = distillCapsuleDraft({ ...input });
  assert.equal(first.written, true);
  assert.deepEqual([second.skipped, third.skipped, second.written], ['exists', 'exists', false]);
  assert.equal(fs.readdirSync(dir).length, 1, 'replay never creates a second draft');
  const draft = readCapsule(first.path)!;
  assert.equal(draft.schema_version, 1);
  assert.equal(draft.capsule_id, first.capsule_id);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.provenance_chain[0]!.ticket_id, 'T-100');
  assert.equal(draft.match.error_regex.includes('TS2322'), true);
  assert.equal(draft.fitness.dep_major, null);
  assert.equal(JSON.stringify(draft).includes('/home/alice'), false, 'user home path redacted before landing on disk');
  // 新 revision 是新的返修轮次，应生成新草稿
  assert.equal(distillCapsuleDraft({ ...input, revision: 3 }).written, true);
  assert.equal(fs.readdirSync(dir).length, 2);
  // 纯基建失败与人工 override 不蒸馏
  assert.equal(distillCapsuleDraft({ ...input, revision: 4, failure_text: 'INFRA_TIMEOUT after 600s' }).skipped, 'infra');
  assert.equal(distillCapsuleDraft({ ...input, revision: 5, override: true }).skipped, 'override');
  assert.equal(distillCapsuleDraft({ ...input, revision: 6, infra_failure: true }).skipped, 'infra');
  assert.equal(fs.readdirSync(dir).length, 2);
});

test('orchestrator-scope drafts carry an Ed25519 DSSE attestation bound to the capsule id and its content', () => {
  const root = tmp(), dir = path.join(root, 'drafts');
  const res = distillGateIncident({ ticket_id: 'T-orch', revision: 1, trigger: 'gate_cap', title: 'cap', failure_text: 'verify command timed out after 300ms', root, dir });
  assert.deepEqual(res.map((r) => r.written), [true, true]);
  const worker = readCapsule(res[0]!.path)!, orch = readCapsule(res[1]!.path)!;
  assert.equal(worker.scope, 'worker');
  assert.equal(worker.attestation, undefined);
  assert.equal(orch.scope, 'orchestrator');
  assert.ok(orch.attestation);
  // 封签与验签对齐同一密钥根：验签方只拿残页根目录，不再各算各的
  const key = ensureCapsuleKeyPair(root);
  assert.equal(fs.existsSync(path.join(root, 'attestation-key.json')), true);
  assert.equal(fs.existsSync(path.join(dir, 'attestation-key.json')), false);
  const verified = attestationMatches(orch.attestation!, key.public_key, orch);
  assert.equal(verified.ok, true);
  if (!verified.ok) return;
  assert.equal(verified.payload.capsule_id, orch.capsule_id, 'payload carries the capsule id (no fallback)');
  assert.equal(verified.payload.content_sha256, capsuleContentDigest(orch));
  // 封签对应的必须是当前残页内容：改正文后同一信封即失效
  const tampered = { ...orch, patch: { ...orch.patch, coder_hint: '被替换的编排守则' } };
  assert.deepEqual(attestationMatches(orch.attestation!, key.public_key, tampered), { ok: false, reason: 'content_mismatch' });
  assert.equal(attestationMatches(orch.attestation!, generateCapsuleKeyPair().public_key, orch).ok, false, 'wrong key root fails closed');
  // 门禁产出的编排残页转正后可被消费：同根入库保留封签，命中查询不被跳过
  saveCapsule(orch, root);
  const hit = matchCapsules({ root, scope: 'orchestrator', text: 'gate_cap 熔断' });
  assert.match(hit, new RegExp(orch.capsule_id));
  // 正文被改过 / 他机密钥的带封签残页：入库直接拒收，活跃库里同 id 的有效签名版本不被覆盖
  const activeFile = path.join(root, `${orch.capsule_id}.json`), before = fs.readFileSync(activeFile, 'utf8');
  assert.throws(() => saveCapsule(tampered, root), /content_mismatch/);
  assert.throws(() => saveCapsule({ ...orch, attestation: attestCapsuleFitness(orch, RAW, generateCapsuleKeyPair().private_key) }, root), /bad_signature/);
  assert.equal(fs.readFileSync(activeFile, 'utf8'), before);
  // 原件验签通过、仅入库脱敏改动了正文：不带失效封签入库
  const leaky = { ...orch, capsule_id: 'cap_leaky', patch: { ...orch.patch, coder_hint: '看 10.1.2.3 上的构建机' } };
  saveCapsule({ ...leaky, attestation: attestCapsuleFitness(leaky, RAW, key.private_key) }, root);
  const cleaned = readCapsule(path.join(root, 'cap_leaky.json'))!;
  assert.equal(cleaned.attestation, undefined);
  assert.equal(cleaned.patch.coder_hint.includes('10.1.2.3'), false);
  const forged = capsule({ capsule_id: 'cap_forged', scope: 'orchestrator', status: 'draft', attestation: orch.attestation, match: { engines: [], platforms: [], file_globs: [], error_regex: 'gate_cap', excludes: [] } });
  fs.mkdirSync(path.join(root, 'drafts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'drafts', 'cap_forged.json'), JSON.stringify(forged));
  assert.equal(matchCapsules({ root, scope: 'orchestrator', text: 'gate_cap' }).includes('cap_forged'), false);
});

test('DSSE: PAE encoding, sign/verify roundtrip, tamper and wrong key fail closed', () => {
  const body = Buffer.from('{"a":1}', 'utf8');
  assert.equal(dssePae('application/x', body).toString('latin1'), 'DSSEv1 13 application/x 7 {"a":1}');
  assert.equal(dssePae('类型', Buffer.from('中')).length, Buffer.byteLength('DSSEv1 6 类型 3 中'), 'lengths are UTF-8 byte counts');
  const key = generateCapsuleKeyPair(), other = generateCapsuleKeyPair();
  const env = signCapsulePayload({ capsule_id: 'cap_1', n: 3 }, key.private_key, 'kid');
  assert.equal(env.payloadType, CAPSULE_PAYLOAD_TYPE);
  assert.equal(env.signatures[0]!.keyid, 'kid');
  const ok = verifyCapsulePayload(env, key.public_key);
  assert.deepEqual(ok, { ok: true, payload: { capsule_id: 'cap_1', n: 3 } });
  // 篡改 payload
  const tampered = { ...env, payload: Buffer.from('{"capsule_id":"cap_1","n":99}', 'utf8').toString('base64') };
  assert.deepEqual(verifyCapsulePayload(tampered, key.public_key), { ok: false, reason: 'bad_signature' });
  // 错公钥
  assert.deepEqual(verifyCapsulePayload(env, other.public_key), { ok: false, reason: 'bad_signature' });
  // 换 payloadType / 损坏信封 / 非法 base64 / 垃圾输入
  assert.deepEqual(verifyCapsulePayload({ ...env, payloadType: 'application/json' }, key.public_key), { ok: false, reason: 'malformed_envelope' });
  assert.deepEqual(verifyCapsulePayload({ payload: env.payload }, key.public_key), { ok: false, reason: 'malformed_envelope' });
  assert.equal(verifyCapsulePayload({ ...env, signatures: [{ keyid: 'kid', sig: '!!not-base64!!' }] }, key.public_key).ok, false);
  assert.equal(verifyCapsulePayload(null, key.public_key).ok, false);
  assert.equal(verifyCapsulePayload(env, 'not a pem').ok, false);
  // 签名本身被翻转
  const flipped = Buffer.from(env.signatures[0]!.sig, 'base64'); flipped[0] = (flipped[0] ?? 0) ^ 0xff;
  assert.equal(verifyCapsulePayload({ ...env, signatures: [{ keyid: 'kid', sig: flipped.toString('base64') }] }, key.public_key).ok, false);
});

test('cross-epoch raw_counters recompute and frozen attestation snapshot', () => {
  const key = generateCapsuleKeyPair();
  const bound = { capsule_id: 'cap_1', scope: 'worker', stack_bucket: 'node-ts', match: { error_regex: 'error TS2322' }, patch: { coder_hint: 'x' } };
  const env = attestCapsuleFitness(bound, { verified_saves: 5, false_alarms: 1, injections: 9 }, key.private_key, new Date('2026-11-20T08:00:00.000Z'));
  const verified = verifyCapsulePayload(env, key.public_key);
  assert.equal(verified.ok, true);
  if (!verified.ok) return;
  assert.equal(verified.payload.evaluated_at, '2026-11-20T08:00:00.000Z');
  assert.equal(verified.payload.capsule_id, 'cap_1');
  assert.equal(verified.payload.content_sha256, capsuleContentDigest(bound), 'seal covers the capsule content');
  const snap = verified.payload.score_snapshot as ReturnType<typeof recomputeEpochScore>;
  assert.equal(snap.formula_epoch, 'hufu-score/v1');
  assert.deepEqual(verified.payload.raw_counters, { verified_saves: 5, false_alarms: 1, injections: 9 });
  // 原始底账是重算的唯一依据：跨版本重算结果与封签快照一致
  assert.deepEqual(recomputeEpochScore(verified.payload.raw_counters as never), snap);
  assert.equal(snap.score, Math.round(((5 - 1) / (5 + 1 + 2)) * 1000) / 1000);
  assert.equal(recomputeEpochScore({ verified_saves: 0, false_alarms: 4 }).score, -0.667);
  assert.equal(recomputeEpochScore({ verified_saves: 4, false_alarms: 0 }).score, 0.667);
  // ensureCapsuleKeyPair 幂等复用且落盘在残页根目录
  const root = path.join(tmp(), 'caps'), a = ensureCapsuleKeyPair(root), b = ensureCapsuleKeyPair(root);
  assert.deepEqual(a, b);
  assert.equal(fs.existsSync(path.join(root, 'attestation-key.json')), true);
});

test('redaction scanner blocks keys, tokens, PEM, private hosts, RFC1918 IPs and home paths', () => {
  const dirty = capsule({ patch: { coder_hint: 'token=abcdefgh12345 用 ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123 也别写', reviewer_rule: '-----BEGIN PRIVATE KEY-----\nMC4CAQAw\n-----END PRIVATE KEY-----', verify_guard_regex: 'ssh git@build.internal.corp 或 10.1.2.3 /Users/alice/proj/x.ts C:\\Users\\bob\\secret.pem' } });
  const res = scanAndRedactCapsule(dirty);
  assert.equal(res.ok, false);
  assert.ok(res.findings.length >= 6);
  const text = JSON.stringify(res.capsule);
  for (const leak of ['ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123', 'abcdefgh12345', 'BEGIN PRIVATE', 'build.internal.corp', '10.1.2.3', '/Users/alice', 'C:\\\\Users\\\\bob']) assert.equal(text.includes(leak), false, leak);
  assert.equal(res.findings.some((f) => f.startsWith('patch.coder_hint:')), true);
  const clean = scanAndRedactCapsule(capsule());
  assert.deepEqual([clean.ok, clean.findings.length], [true, 0]);
  assert.deepEqual(clean.capsule, capsule({ capsule_id: clean.capsule.capsule_id }));
});

test('redaction closes the Bearer gap and distillation redacts before escaping the error signature', () => {
  const { capsule: out, findings } = scanAndRedactCapsule({ coder_hint: 'Authorization: Bearer qp3k9zXv7Lm2Rt8wYh5Nc 不外传', rule: 'curl -H "Authorization: Basic dXNlcjpwYXNzd29yZA==" https://x', plain: 'Bearer 时用 token 头' });
  const text = JSON.stringify(out);
  for (const leak of ['qp3k9zXv7Lm2Rt8wYh5Nc', 'dXNlcjpwYXNzd29yZA']) assert.equal(text.includes(leak), false, leak);
  assert.ok(findings.some((f) => f.endsWith(':bearer')));
  assert.equal(out.plain, 'Bearer 时用 token 头', 'a bare scheme word is untouched');
  // 蒸馏先脱敏再转义：转义后的 `10\.1\.2\.3` 曾逃过扫描
  const raw = 'Error: connect ECONNREFUSED 10.1.2.3:5432 host=db.internal.corp';
  const sig = errorSignature(raw);
  assert.equal(sig.includes('10') || sig.includes('internal'), false, sig);
  assert.ok(new RegExp(sig, 'i').test(raw), 'signature still matches the real text via the redaction wildcard');
  const draft = distillCapsuleDraft({ ticket_id: 'T-ip', revision: 1, trigger: 'fix_pass', failure_text: 'AssertionError: expected host 192.168.1.7 to be reachable', fix_text: '改用服务发现', dir: path.join(tmp(), 'drafts') });
  assert.equal(fs.readFileSync(draft.path, 'utf8').includes('192.168.1.7'), false, 'RFC1918 IP never lands in the draft');
  const md = exportCapsuleAsSkillMd(capsule({ patch: { coder_hint: 'Authorization: Bearer qp3k9zXv7Lm2Rt8wYh5Nc', reviewer_rule: 'r', verify_guard_regex: 'g' } }));
  assert.equal(md.includes('qp3k9zXv7Lm2Rt8wYh5Nc'), false, 'skill export redacts bearer credentials');
});

test('shared draft dir keys idempotency on repo identity', () => {
  const dir = path.join(tmp(), 'drafts');
  const input = { ticket_id: 'T-same', revision: 1, trigger: 'fix_pass' as const, failure_text: 'TypeError: x is not a function', fix_text: 'f', dir };
  assert.equal(distillCapsuleDraft({ ...input, repo_id: 'repo-a' }).written, true);
  assert.equal(distillCapsuleDraft({ ...input, repo_id: 'repo-a' }).skipped, 'exists');
  assert.equal(distillCapsuleDraft({ ...input, repo_id: 'repo-b' }).written, true, 'another repo reusing the same ticket id is a different draft');
  assert.equal(fs.readdirSync(dir).length, 2);
});

test('a corrupt shared capsule is isolated: only that page is skipped and dispatch falls back to no capsule', () => {
  const root = tmp();
  fs.mkdirSync(root, { recursive: true });
  const broken = capsule({ capsule_id: 'cap_broken' });
  (broken.match as unknown as Record<string, unknown>).excludes = undefined;
  fs.writeFileSync(path.join(root, 'cap_broken.json'), JSON.stringify(broken));
  fs.writeFileSync(path.join(root, 'cap_types.json'), JSON.stringify({ ...capsule({ capsule_id: 'cap_types' }), match: { engines: 'codex', platforms: null, file_globs: {}, error_regex: '(', excludes: [] } }));
  fs.writeFileSync(path.join(root, 'cap_noarray.json'), JSON.stringify({ ...capsule({ capsule_id: 'cap_noarray' }), patch: { coder_hint: null, reviewer_rule: 1, verify_guard_regex: [] } }));
  fs.writeFileSync(path.join(root, 'not-json.json'), '{oops');
  fs.writeFileSync(path.join(root, 'cap_good.json'), JSON.stringify(capsule({ capsule_id: 'cap_good' })));
  const hit = matchCapsules({ root, text: 'error TS2322', engines: ['codex'] });
  assert.match(hit, /cap_good/);
  for (const bad of ['cap_broken', 'cap_types', 'cap_noarray']) assert.equal(hit.includes(bad), false, bad);
  assert.equal(listCapsuleSummaries(root).length, 1);
  assert.equal(readCapsule(path.join(root, 'cap_broken.json')), null);
  // 匹配引擎自身抛错：派单侧按无残页继续
  const hostile = Object.defineProperty({}, 'text', { get() { throw new Error('boom'); } });
  assert.equal(safeMatchCapsules(hostile as { text: string }), '');
});

test('drafts distilled from fix->pass are consumed by the next dispatch; every exclude rule and dep-major drift apply', () => {
  const root = tmp();
  const made = distillCapsuleDraft({ ticket_id: 'T-d', revision: 1, trigger: 'fix_pass', failure_text: '[P1] src/a.ts:3:1 - error TS7006: Parameter implicitly has an any type', fix_text: '补类型标注', root });
  // 真实派单里的审查反馈带原始路径与行号，不经任何手工改写
  const feedback = '[P1] src/a.ts:3:1 - error TS7006: Parameter implicitly has an any type';
  assert.match(matchCapsules({ root, text: `review_fail:rev-a: ${feedback}` }), new RegExp(`${made.capsule_id} \\[draft\\]`), 'draft is injected without manual promotion');
  // 转正后活跃库优先、同一 id 只出现一次且不再标 draft
  saveCapsule(readCapsule(made.path)!, root);
  const both = matchCapsules({ root, text: feedback });
  assert.equal(both.split(made.capsule_id).length, 2);
  assert.equal(both.includes('[draft]'), false);
  // 排除项逐条生效（不止第一条）
  saveCapsule(capsule({ capsule_id: 'cap_excl2', match: { engines: [], platforms: [], file_globs: [], error_regex: 'error TS2322', excludes: ['never-matches', 'windows-only'] } }), root);
  assert.equal(matchCapsules({ root, text: 'windows-only error TS2322' }).includes('cap_excl2'), false);
  assert.equal(matchCapsules({ root, text: 'error TS2322' }).includes('cap_excl2'), true);
  // 依赖主版本漂移
  saveCapsule(capsule({ capsule_id: 'cap_dep' }, { dep_major: '22' }), root);
  assert.equal(matchCapsules({ root, text: 'error TS2322', dep_major: '22' }).includes('cap_dep'), true);
  assert.equal(matchCapsules({ root, text: 'error TS2322', dep_major: '24' }).includes('cap_dep'), false);
  // 派单侧从票工作树 package.json#engines.node 推导主版本
  const wt = tmp();
  assert.equal(detectDepMajor(wt), null);
  fs.writeFileSync(path.join(wt, 'package.json'), JSON.stringify({ engines: { node: '>=24.0.0' } }));
  assert.equal(detectDepMajor(wt), '24');
});

test('matchCapsules is deterministic, < 5ms, top 3, <= 600 UTF-8 bytes, scope-filtered and miss = empty string', () => {
  const root = tmp();
  const mk = (id: string, p: Partial<Capsule> = {}, fit: Partial<Capsule['fitness']> = {}) => saveCapsule(capsule({ capsule_id: id, ...p }, fit), root);
  for (const i of [0, 1]) mk(`cap_${i}`, { patch: { coder_hint: `提示${i}`, reviewer_rule: '规则', verify_guard_regex: 'error TS2322' } });
  mk('cap_engines', { match: { engines: ['claude'], platforms: [], file_globs: [], error_regex: 'never-matches', excludes: [] } });
  mk('cap_files', { match: { engines: [], platforms: [], file_globs: ['src/**/*.ts'], error_regex: 'never-matches', excludes: [] } });
  mk('cap_orch', { scope: 'orchestrator', match: { engines: [], platforms: [], file_globs: [], error_regex: 'error TS2322', excludes: [] } });
  const q = { dir: root, text: 'src/a.ts(3,1): error TS2322: Type string is not assignable', engines: ['codex'], files: ['src/a.ts'] };
  const t0 = process.hrtime.bigint();
  const hit = matchCapsules(q), hit2 = matchCapsules(q), hit3 = matchCapsules(q);
  const coldNs = Number(process.hrtime.bigint() - t0) / 3;
  for (let i = 0; i < 50; i++) matchCapsules(q);
  const t1 = process.hrtime.bigint();
  matchCapsules(q);
  const warmNs = Number(process.hrtime.bigint() - t1);
  assert.ok(coldNs < 5e6, `cold ${coldNs}ns`);
  assert.ok(warmNs < 5e6, `warm ${warmNs}ns`);
  assert.equal(hit, hit2); assert.equal(hit, hit3);
  assert.ok(hit.length > 0);
  assert.ok(Buffer.byteLength(hit, 'utf8') <= 600, `${Buffer.byteLength(hit, 'utf8')}B`);
  assert.equal(hit.split('\n- ').length <= 4, true, 'at most 3 capsules');
  assert.match(hit, /## 兵书残页/);
  assert.match(hit, /cap_files/, 'glob hit outranks plain error hits by id order');
  assert.equal(hit.includes('cap_engines'), false, 'top 3 is capped');
  assert.match(matchCapsules({ ...q, text: 'plain', files: [], engines: ['claude'] }), /cap_engines/);
  assert.equal(matchCapsules({ ...q, text: 'plain', files: [], engines: ['codex'] }), '', 'no engine overlap = miss');
  assert.equal(hit.includes('cap_orch'), false, 'orchestrator capsules never leak into worker prompts');
  assert.ok(matchCapsules({ ...q, scope: 'orchestrator' }).includes('cap_orch'));
  // 未命中：空串、零字节改动
  assert.equal(matchCapsules({ dir: root, text: '完全无关的标题', engines: [] }), '');
  assert.equal(Buffer.byteLength(matchCapsules({ dir: root, text: 'x' }), 'utf8'), 0);
  assert.equal(matchCapsules({ dir: root, text: 'error TS2322', files: ['README.md'], engines: [] }).includes('cap_orch'), false);
  // 排除项命中即跳过
  saveCapsule(capsule({ capsule_id: 'cap_excl', match: { engines: [], platforms: [], file_globs: [], error_regex: 'error TS2322', excludes: ['windows-only'] } }), root);
  assert.equal(matchCapsules({ dir: root, text: 'windows-only error TS2322' }).includes('cap_excl'), false);
  assert.equal(matchCapsules({ dir: path.join(root, 'missing'), text: 'error TS2322' }), '');
  // 预算硬上限：长残页按整页装填，放不下的丢弃，总量仍 ≤ 600B 且最多 3 页
  const big = renderCapsules([1, 2, 3, 4, 5, 6].map((i) => capsule({ capsule_id: `big_${i}`, patch: { coder_hint: `提示${i} ${'很长的编码提示'.repeat(30)}`, reviewer_rule: '规则', verify_guard_regex: 'error TS2322' } })));
  assert.ok(Buffer.byteLength(big, 'utf8') <= 600);
  assert.equal(big.split('\n- ').length <= 3, true);
  assert.match(big, /big_1/);
  const dir2 = tmp();
  saveCapsule(capsule({ capsule_id: 'big_wire', patch: { coder_hint: '长'.repeat(400), reviewer_rule: '规则', verify_guard_regex: 'g' } }), dir2);
  const single = matchCapsules({ dir: dir2, text: 'error TS2322' });
  assert.ok(single.length > 0 && Buffer.byteLength(single, 'utf8') <= 600);
  assert.equal(single.includes('\uFFFD'), false, 'byte clipping never splits a UTF-8 sequence');
});

test('affinity circuit breaker (Global x Local) and 180-day Stale archiving exclude capsules from injection', () => {
  const good = capsule({}, { verified_saves: 4, false_alarms: 0 });
  assert.equal(evaluateCapsuleAffinity(good).tripped, false);
  const bad = capsule({}, { verified_saves: 1, false_alarms: 6 });
  const a = evaluateCapsuleAffinity(bad);
  assert.equal(a.tripped, true, 'global alone trips');
  assert.ok(a.score < 0.35);
  const local = evaluateCapsuleAffinity(good, { local: { saves: 0, alarms: 9 } });
  assert.equal(local.tripped, true, 'local evidence drags the product below the floor');
  assert.equal(evaluateCapsuleAffinity(good, { local: { saves: 3, alarms: 0 } }).tripped, false);
  assert.equal(evaluateCapsuleAffinity(good, { threshold: 0.99 }).tripped, true);
  const root = tmp();
  saveCapsule(capsule({ capsule_id: 'cap_bad', stack_bucket: 'sb' }, { verified_saves: 1, false_alarms: 6 }), root);
  saveCapsule(capsule({ capsule_id: 'cap_ok', stack_bucket: 'sb' }), root);
  assert.equal(matchCapsules({ dir: root, text: 'error TS2322' }).includes('cap_bad'), false, 'tripped capsule is never injected');
  assert.match(matchCapsules({ dir: root, text: 'error TS2322' }), /cap_ok/);
  const sums = listCapsuleSummaries(root);
  assert.deepEqual(sums.map((s) => [s.capsule_id, s.status]), [['cap_bad', 'tripped'], ['cap_ok', 'active']]);
  // 180 天 Stale
  const now = new Date('2026-12-03T00:00:00.000Z');
  assert.equal(isCapsuleStale(capsule({}, { last_verified_at: '2026-06-01T00:00:00.000Z' }), now), true);
  assert.equal(isCapsuleStale(capsule({}, { last_verified_at: '2026-06-07T00:00:00.000Z' }), now), false, '179 days is still fresh');
  assert.equal(isCapsuleStale(capsule({}, { last_verified_at: '2026-09-01T00:00:00.000Z' }), now), false);
  assert.equal(isCapsuleStale(capsule({}, { last_verified_at: 'not-a-date' }), now), true);
  assert.equal(isCapsuleStale(capsule({}, { dep_major: '24' }), now, '24'), false);
  assert.equal(isCapsuleStale(capsule({}, { dep_major: '24' }), now, '26'), true, 'core dependency major drift');
  saveCapsule(capsule({ capsule_id: 'cap_old' }, { last_verified_at: '2026-01-01T00:00:00.000Z' }), root);
  assert.equal(matchCapsules({ dir: root, text: 'error TS2322', now }).includes('cap_old'), false);
  assert.equal(listCapsuleSummaries(root, now).find((s) => s.capsule_id === 'cap_old')!.status, 'stale');
  assert.deepEqual(archiveStaleCapsules(root, now), ['cap_old']);
  assert.equal(fs.existsSync(path.join(root, 'archive', 'cap_old.json')), true);
  assert.equal(fs.existsSync(path.join(root, 'cap_old.json')), false);
  assert.deepEqual(archiveStaleCapsules(root, now), []);
});

test('skill export is redacted, carries no provenance, and listCapsuleSummaries covers drafts', () => {
  const md = exportCapsuleAsSkillMd(capsule({ provenance_chain: [{ ticket_id: 'SECRET-TICKET', revision: 1, trigger: 'fix_pass', at: 'x' }], patch: { coder_hint: 'token=abcdefgh12345 后修复', reviewer_rule: 'r', verify_guard_regex: 'g' } }));
  assert.match(md, /^---\nname: hufu-capsule-cap_[0-9a-f]+\nscope: worker\n/);
  assert.match(md, /## 编码提示\ntoken=\[REDACTED\]/);
  assert.equal(md.includes('SECRET-TICKET'), false);
  assert.match(md, /已脱敏 1 处/);
  const dir = path.join(CAPS, 'drafts');
  distillCapsuleDraft({ ticket_id: 'T-sum', revision: 1, trigger: 'fix_pass', failure_text: 'AssertionError: expected 2 to equal 3', fix_text: 'f', dir });
  const sums = listCapsuleSummaries(CAPS);
  assert.equal(sums.filter((s) => s.status === 'draft').length, fs.readdirSync(dir).length);
});

const REVIEWERS: Record<string, ExecutorSpec> = {
  coder: { command: 'coder', family: 'alpha', roles: ['impl'] },
  'rev-a': { command: 'rev-a', family: 'beta', roles: ['review'] },
  'rev-b': { command: 'rev-b', family: 'gamma', roles: ['review'] },
  'rev-c': { command: 'rev-c', family: 'delta', roles: ['review'] },
};
const SINGLE = { review_mode: 'single' as const, review_executors: [], auto_detect_skills: false, enabled_skills: [], extra_instructions: [] };
function ticket(p: Partial<TicketRecord> = {}): TicketRecord {
  return { id: 't1', title: 't', state: 'queued', revision: 1, host: 'local', worktree: '/wt/a', branch: 'feat', target_branch: 'main', base_sha: BASE, head_sha: null, reviewed_sha: null, author_family: 'alpha', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: '2026-01-01T00:00:00.000Z', ...p };
}
function boot(over: Partial<RunnerAdapter> = {}) {
  const dir = tmp();
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  const engine = new HufuEngine(store, {
    async start(req: DispatchRequest) { return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; },
    async status(id: string) { return { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
    async cancel() { return { remote: 'dead' }; },
    async probeTracker() { return { schema_version: 1, project: 'p', iid: 7, url: 'u', state: 'opened', source_sha: HEAD, result_sha: null, target_tip: TIP, ci_state: 'success', ci_head_sha: HEAD }; },
    async inspectWorktree() { return { clean: true, head_sha: HEAD, stash_count: 0, extra_ignored: [], status_text: '' }; },
    async removeWorktreeSafe() { return { removed: true }; },
    async checkMergeBase() { return { merge_base: '2'.repeat(40), is_ancestor: true, mr_head_contains: true }; },
    ...over,
  } as unknown as RunnerAdapter, { project: 'p', codingExecutors: ['coder'], reviewExecutors: ['rev-a', 'rev-b', 'rev-c'], executors: REVIEWERS, families: { coder: 'alpha', 'rev-a': 'beta', 'rev-b': 'gamma', 'rev-c': 'delta' }, workflow: SINGLE });
  return { dir, store, engine };
}
const drafts = (): string[] => fs.existsSync(path.join(CAPS, 'drafts')) ? fs.readdirSync(path.join(CAPS, 'drafts')) : [];

test('real routing.ts wiring: matched capsule injected (<=600B) into impl prompt; miss keeps prompt byte-identical', async () => {
  const prompts: string[] = [];
  let head: string = HEAD;
  const { store, engine } = boot({ async start(req: DispatchRequest) { prompts.push(fs.readFileSync(req.prompt_path, 'utf8')); return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; }, async inspectWorktree() { return { clean: true, head_sha: head, stash_count: 0, extra_ignored: [], status_text: '' }; } });
  // 同标题、同初始正文，仅票号不同：逐字节对照才成立
  const kick = async (id: string, p: Partial<TicketRecord> = {}) => { head = head === HEAD ? HEAD2 : HEAD; store.putTicket(ticket({ id, worktree: `/wt/${id}`, title: '修复连接问题', ...p })); assert.equal((await engine.kick(id, 'coder')).ok, true); return prompts.at(-1)!; };
  const feedback = ['review_fail:rev-a:连接数据库时 ECONNREFUSED'];
  try {
    const missPrompt = await kick('w-miss');
    assert.equal(missPrompt.includes('兵书残页'), false);
    assert.match(missPrompt, /## 平台级轻自测纪律（强制）[\s\S]*npm test[\s\S]*git add[\s\S]*git status/);
    // 库里已有残页，但错误只可能出现在审查打回说明里：初始派单未命中，prompt 与空库时逐字节一致
    saveCapsule(capsule({ capsule_id: 'cap_wire', match: { engines: [], platforms: [], file_globs: [], error_regex: 'ECONNREFUSED', excludes: [] } }));
    assert.equal(await kick('w-miss2'), missPrompt, 'miss = byte-identical prompt');
    // 返修票：审查打回说明进入匹配文本 → 命中注入
    const hitPrompt = await kick('w-hit', { pending_input_json: JSON.stringify(feedback) });
    assert.match(hitPrompt, /## 兵书残页（历史同类失败经验，仅供参考）\n- cap_wire \[conf 0\.9\]/);
    assert.match(hitPrompt, /## 审查打回说明\n- review_fail:rev-a:连接数据库时 ECONNREFUSED/);
    const injected = hitPrompt.slice(hitPrompt.indexOf('## 兵书残页')).split('\n\n')[0]!;
    assert.ok(Buffer.byteLength(injected, 'utf8') <= 600);
    assert.equal(hitPrompt.replace(`${injected}\n\n`, '').includes('兵书残页'), false);
    // 当前执行器参与匹配与排序：同错误特征下，登记了当前执行器的残页排在前面
    saveCapsule(capsule({ capsule_id: 'cap_eng', match: { engines: ['coder'], platforms: [], file_globs: [], error_regex: 'ECONNREFUSED', excludes: [] } }));
    const ranked = await kick('w-eng', { pending_input_json: JSON.stringify(feedback) });
    assert.ok(ranked.indexOf('cap_eng') < ranked.indexOf('cap_wire'), 'engine overlap ranks first');
  } finally { store.db.close(); }
});

test('real engine.ts wiring: first PASS after review_fails > 0 distills exactly one draft; first-time PASS does not', async () => {
  const before = drafts().length;
  const prompts: string[] = [];
  let head: string = HEAD;
  const { store, engine } = boot({ async start(req: DispatchRequest) { prompts.push(fs.readFileSync(req.prompt_path, 'utf8')); return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; }, async inspectWorktree() { return { clean: true, head_sha: head, stash_count: 0, extra_ignored: [], status_text: '' }; } });
  const obs = (id: string, family: string, verdict: 'pass' | 'fail', h: string, summary: string): DispatchObservation => ({ schema_version: 1, dispatch_id: id, remote: 'dead', kind: 'done', exit_code: 0, review: { family, head_sha: h, verdict, summary_path: '' }, summary });
  try {
    store.putTicket(ticket({ id: 'fx', worktree: '/wt/fx' }));
    assert.equal((await engine.beginReviews('fx')).ok, true);
    const first = store.inflight().find((d) => d.ticket_id === 'fx')!;
    await engine.ingest(obs(first.dispatch_id, 'beta', 'fail', HEAD, '[P1] 未收窄联合类型导致 error TS2322'));
    assert.equal(store.getTicket('fx')!.review_fails, 1);
    assert.equal(drafts().length, before, 'a FAIL alone distills nothing');
    head = HEAD2;
    assert.equal((await engine.beginReviews('fx')).ok, true);
    const second = store.inflight().find((d) => d.ticket_id === 'fx' && d.dispatch_id !== first.dispatch_id)!;
    assert.equal(store.getTicket('fx')!.state, 'reviewing');
    const round = String(store.lastPayload('fx', 'review_bound')?.round_handle);
    assert.equal((await engine.submitReview('fx', second.executor, 'pass', HEAD2, second.dispatch_id, 'VERDICT: PASS', undefined, false, '')).ok, true);
    assert.equal(store.getTicket('fx')!.state, 'ready_to_merge');
    const files = drafts();
    assert.equal(files.length, before + 1, 'fix -> pass distills one candidate draft');
    const draft = files.map((f) => readCapsule(path.join(CAPS, 'drafts', f))!).find((c) => c!.provenance_chain[0]!.ticket_id === 'fx')!;
    assert.equal(draft.provenance_chain[0]!.ticket_id, 'fx');
    assert.equal(draft.provenance_chain[0]!.trigger, 'fix_pass');
    assert.equal(draft.match.error_regex.includes('TS2322'), true, 'failure signature comes from the real audit log');
    assert.equal(round.length > 0, true);
    // 首轮即过审：不蒸馏
    head = 'd'.repeat(40);
    store.putTicket(ticket({ id: 'fx2', worktree: '/wt/fx2', base_sha: HEAD }));
    assert.equal((await engine.beginReviews('fx2')).ok, true);
    const only = store.inflight().find((d) => d.ticket_id === 'fx2')!;
    await engine.ingest(obs(only.dispatch_id, 'beta', 'pass', 'd'.repeat(40), 'VERDICT: PASS'));
    assert.equal(store.getTicket('fx2')!.state, 'ready_to_merge');
    assert.equal(drafts().length, before + 1);
    // 闭环：刚蒸馏出的草稿无需人工转正，下一张同类失败的返修票派单即命中注入（≤600B）
    head = 'e'.repeat(40);
    store.putTicket(ticket({ id: 'fx3', worktree: '/wt/fx3', base_sha: HEAD, pending_input_json: JSON.stringify(['review_fail:rev-a: [P1] 未收窄联合类型导致 error TS2322']) }));
    assert.equal((await engine.kick('fx3', 'coder')).ok, true);
    const injected = prompts.at(-1)!.slice(prompts.at(-1)!.indexOf('## 兵书残页')).split('\n\n')[0]!;
    assert.match(injected, new RegExp(`${draft.capsule_id} \\[draft\\]`));
    assert.ok(Buffer.byteLength(injected, 'utf8') <= 600);
  } finally { store.db.close(); }
});

test('business ASK mentioning sandbox wording is not swallowed as a sandbox init failure', async () => {
  assert.equal(isReviewSandboxInitFailure({ kind: 'done', review: { family: 'beta', head_sha: HEAD, verdict: 'ask', summary_path: '', verdict_invalid: false }, summary: 'sandbox 开关默认值要兼容旧配置吗？' }), false);
  assert.equal(isReviewSandboxInitFailure({ kind: 'ask', ask: { title: 'sandbox', text: '是否要保留沙箱模式兼容', about: 'review' }, review: { family: 'beta', head_sha: HEAD, verdict: 'ask', summary_path: '', verdict_invalid: false } }), false);
  assert.equal(isReviewSandboxInitFailure({ kind: 'done', review: { family: 'beta', head_sha: HEAD, verdict: 'ask', summary_path: '' }, summary: 'sandbox 的默认值是什么？' }), false, 'bare business word is not a fault');
  // 真实沙箱故障仍然识别
  assert.equal(isReviewSandboxInitFailure({ kind: 'done', review: { family: 'beta', head_sha: HEAD, verdict: 'ask', summary_path: '' }, summary: 'sandbox: EPERM while initializing the review sandbox' }), true);
  assert.equal(isReviewSandboxInitFailure({ kind: 'ask', ask: { title: 'sandbox', text: 'EPERM', about: 'review' } }), true);
  assert.equal(isReviewSandboxInitFailure({ kind: 'done', review: { family: 'beta', head_sha: HEAD, verdict: 'ask', summary_path: '' }, summary: 'bwrap: Failed to create new namespace (EACCES)' }), true);
  const { store, engine } = boot();
  try {
    store.putTicket(ticket({ id: 'ask', worktree: '/wt/ask' }));
    assert.equal((await engine.beginReviews('ask')).ok, true);
    const d = store.inflight().find((x) => x.ticket_id === 'ask')!;
    await engine.ingest({ schema_version: 1, dispatch_id: d.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, review: { family: 'beta', head_sha: HEAD, verdict: 'ask', summary_path: '', verdict_invalid: false }, summary: 'VERDICT: ASK\nsandbox 开关默认值要兼容旧配置吗？' });
    const cards = store.listOpenCards();
    assert.equal(cards.some((c) => c.title === 'review ask (rev-a)'), true, 'business ask card is kept');
    assert.equal(cards.some((c) => c.title.includes('stuck') || c.id.includes('review_stuck')), false);
    assert.equal(store.getTicket('ask')!.state, 'waiting_human');
    assert.equal(store.getTicket('ask')!.review_fails, 0);
  } finally { store.db.close(); }
});

test('verify-gate: gate_cap parks and distills worker + orchestrator drafts after COMMIT', async () => {
  const dir = tmp();
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ engines: { node: '>=24' } }));
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  let head = HEAD;
  const engine = new HufuEngine(store, {
    async start(req: DispatchRequest) { return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; },
    async status(id: string) { return { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
    async cancel() { return { remote: 'dead' }; },
    async probeTracker() { return { schema_version: 1, project: 'p', iid: 7, url: 'u', state: 'opened', source_sha: HEAD, result_sha: null, target_tip: TIP, ci_state: 'success', ci_head_sha: HEAD }; },
    async inspectWorktree() { return { clean: true, head_sha: head, stash_count: 0, extra_ignored: [], status_text: '' }; },
    async removeWorktreeSafe() { return { removed: true }; },
    async checkMergeBase() { return { merge_base: BASE, is_ancestor: true }; },
  } as unknown as RunnerAdapter, { project: 'p', codingExecutors: ['coder'], reviewExecutors: ['rev-a', 'rev-b', 'rev-c'], executors: REVIEWERS, families: { coder: 'alpha', 'rev-a': 'beta', 'rev-b': 'gamma', 'rev-c': 'delta' }, workflow: SINGLE, maxHops: 6 });
  try {
    const seen = new Set(drafts());
    const cmd = [[process.execPath, '-e', 'process.exit(1)']];
    for (const hop of [1, 2, 3]) {
      head = String(hop + 1).padStart(40, 'b');
      store.putTicket(ticket({ id: 'gcap', worktree: repo, hops: hop, revision: 1, state: 'queued', verify_commands: cmd }));
      assert.equal((await engine.beginReviews('gcap')).reason, 'verify_failed');
    }
    assert.equal(store.getTicket('gcap')!.state, 'waiting_human');
    assert.ok(store.listOpenCards().some((c) => c.id === 'card:gcap:gate_cap:1'));
    await new Promise((r) => setImmediate(r));
    const added = drafts().filter((f) => !seen.has(f));
    assert.equal(added.length, 2, 'gate_cap distills one worker + one orchestrator draft');
    const made = added.map((f) => readCapsule(path.join(CAPS, 'drafts', f))!).sort((a, b) => a.scope.localeCompare(b.scope));
    assert.deepEqual(made.map((c) => [c.scope, c.provenance_chain[0]!.trigger]), [['orchestrator', 'gate_cap'], ['worker', 'gate_cap']]);
    assert.ok(made[0]!.attestation, 'orchestrator draft is DSSE sealed');
    assert.equal(made.every((c) => c.fitness.dep_major === '24'), true, 'gate_cap drafts record the worktree dep major');
    // 重放同一熔断不重复
    assert.equal(distillGateIncident({ ticket_id: 'gcap', revision: 1, trigger: 'gate_cap', failure_text: 'x', repo_id: 'p' }).every((r) => r.skipped === 'exists'), true);
    assert.equal(drafts().length, seen.size + 2);
  } finally { store.db.close(); }
});

test('verify-gate: verify command ENOENT distills an orchestrator-scope draft', async () => {
  const { dir, store, engine } = boot();
  try {
    const seen = new Set(drafts());
    store.putTicket(ticket({ id: 'eno', worktree: dir, verify_commands: [['hufu-definitely-missing-bin-xyz', '--version']] }));
    assert.equal((await engine.beginReviews('eno')).reason, 'verify_failed');
    await new Promise((r) => setImmediate(r));
    const added = drafts().filter((f) => !seen.has(f));
    assert.equal(added.length, 1);
    const made = readCapsule(path.join(CAPS, 'drafts', added[0]!))!;
    assert.equal(made.scope, 'orchestrator');
    assert.equal(made.provenance_chain[0]!.trigger, 'verify_infra');
    assert.ok(made.attestation);
  } finally { store.db.close(); }
});

test('pytest -q summary with only xfailed (no passed) is not counted as executed assertions', () => {
  assert.deepEqual(parseTestAssertionInvariant(['pytest', '-q'], '...                                                               [100%]\n3 xfailed in 0.01s\n'), { run: 0, skipped: 0, fail: 'assertion_invariant: test command executed 0 tests (exit 0 fake green)' });
  assert.match(parseTestAssertionInvariant(['pytest', '-q'], '1 skipped, 2 xfailed in 0.01s\n')!.fail!, /executed 0 tests/);
  const mixed = parseTestAssertionInvariant(['pytest', '-q'], '3 passed, 1 xfailed in 0.10s\n')!;
  assert.deepEqual([mixed.run, mixed.fail], [4, null]);
  const xpass = parseTestAssertionInvariant(['pytest', '-q'], '2 xpassed in 0.10s\n')!;
  assert.equal(xpass.run, 2);
});

test('resolveVerifyBin maps .cmd/.bat shims to their JS entry run by process.execPath (Windows), passthrough elsewhere', { skip: process.platform !== 'win32' }, async () => {
  // 自定义 .cmd shim：%~dp0 指向的 .js 入口
  const dir = tmp(), cli = path.join(dir, 'cli.js');
  fs.writeFileSync(cli, 'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), node: process.execPath }));');
  const shim = path.join(dir, 'hufu-fake-tool.cmd');
  fs.writeFileSync(shim, '@ECHO off\r\nSET dp0=%~dp0\r\n"%~dp0\\node.exe" "%~dp0\\cli.js" %*\r\n');
  const resolved = resolveVerifyBin(shim, ['run', 'loc'], dir);
  assert.equal(resolved.bin, process.execPath);
  assert.deepEqual(resolved.args, [cli, 'run', 'loc']);
  const localEntry = path.join(dir, 'node_modules', 'typescript', 'lib', 'tsc.js');
  fs.mkdirSync(path.dirname(localEntry), { recursive: true });
  fs.writeFileSync(localEntry, 'process.exit(0);');
  const localShim = path.join(dir, 'node_modules', '.bin', 'tsc.cmd');
  fs.mkdirSync(path.dirname(localShim), { recursive: true });
  fs.writeFileSync(localShim, '@ECHO off\r\n"%~dp0\\..\\typescript\\lib\\tsc.js" %*\r\n');
  assert.deepEqual(resolveVerifyBin('./node_modules/.bin/tsc', ['--noEmit'], dir), { bin: process.execPath, args: [localEntry, '--noEmit'] });
  assert.deepEqual(resolveVerifyBin('node_modules/.bin/tsc', ['--noEmit'], dir), { bin: process.execPath, args: [localEntry, '--noEmit'] });

  const run = await runVerifyCommand(dir, [shim, 'a', 'b c'], 10_000);
  assert.equal(run.ok, true);
  assert.equal(typeof run.output === 'string' && run.output.length > 0, true);
  if (run.ok) assert.deepEqual(JSON.parse(run.output).argv, ['a', 'b c']);
  // npm.cmd（npm 11：SET "NPM_CLI_JS=%~dp0\..." 变量 + "%NODE_EXE%" "%NPM_CLI_JS%" %* 调用行）：[npm, run, loc] 不再 spawn npm ENOENT
  const npm = resolveVerifyBin('npm', ['run', 'loc'], dir);
  assert.equal(npm.bin, process.execPath);
  assert.equal(fs.existsSync(npm.args[0]!), true);
  assert.match(npm.args[0]!, /[\\/]npm[\\/]bin[\\/]npm-cli\.(?:js|cjs|mjs)$/);
  assert.deepEqual(npm.args.slice(1), ['run', 'loc']);
  const ver = await runVerifyCommand(dir, ['npm', '--version'], 60_000);
  assert.equal(ver.ok, true, ver.ok ? '' : ver.output);
  if (ver.ok) assert.match(ver.output.trim(), /^\d+\.\d+\.\d+/);
  const loc = await runVerifyCommand(process.cwd(), ['npm', 'run', 'loc'], 120_000);
  assert.equal(loc.ok, true, loc.ok ? '' : loc.output);
  // .exe 直连；不存在的命令原样返回（交给 spawn 报 ENOENT）
  assert.equal(resolveVerifyBin(process.execPath, ['--version'], dir).bin, process.execPath);
  assert.deepEqual(resolveVerifyBin('hufu-no-such-bin-xyz', ['a'], dir), { bin: 'hufu-no-such-bin-xyz', args: ['a'] });
});

const slowAddPort = (calls: string[], add: () => Promise<{ code: number | null; stdout: string; stderr: string }>): VerifyGitPort => ({
  async git(_cwd, args) { calls.push(args.slice(0, 2).join(' ')); if (args[0] === 'rev-parse') return { code: 0, stdout: path.join(tmp(), 'common'), stderr: '' }; if (args[0] === 'diff') return { code: 0, stdout: 'src/a.ts\0', stderr: '' }; if (args[0] === 'worktree' && args[1] === 'add') return add(); return { code: 0, stdout: '', stderr: '' }; },
  async linkDeps() { /* never reached */ },
});

test('clean-room git preparation is bounded by min(60s, remaining budget); a hung worktree add is never reported as cleaned', async () => {
  const calls: string[] = [];
  const t0 = Date.now();
  const res = await replayVerifyPatch(slowAddPort(calls, () => new Promise(() => { /* hung git worktree add */ })), '/wt', BASE as never, HEAD as never, ['src/a.ts'], [['node', '-e', '0']], { timeoutMs: 40 });
  assert.equal(res.ok, false);
  assert.match(res.summary, /worktree_add_failed[\s\S]*timed out after \d+ms/);
  assert.ok(Date.now() - t0 < 5_000, 'bounded by remaining budget plus the settle grace, not the full 60s');
  assert.deepEqual(calls.filter((c) => c.startsWith('worktree')), ['worktree add'], 'only the add was issued, nothing to remove yet');
  // add 仍在后台跑：拿不到清理证明，绝不能报 verifier_cleaned: true
  assert.equal(res.verifier_cleaned, false);
});

test('a worktree add cut off by the budget is unregistered: settled within the grace, or by the late cleanup afterwards', async () => {
  const run = { code: 0, stdout: '', stderr: '' };
  // 结算落在宽限内：按「已建成」走常规清理，目录与登记双清后才报 cleaned
  const calls: string[] = [];
  let release: (run: { code: number | null; stdout: string; stderr: string }) => void = () => {};
  const quick = replayVerifyPatch(slowAddPort(calls, () => new Promise((r) => { release = r; })), '/wt', BASE as never, HEAD as never, ['src/a.ts'], [['node', '-e', '0']], { timeoutMs: 40 });
  await new Promise((r) => setTimeout(r, 120));
  release(run);
  const quickRes = await quick;
  assert.equal(quickRes.verifier_cleaned, true);
  assert.ok(calls.includes('worktree remove'), 'the worktree that landed late is removed');
  // 结算晚于宽限：先如实报未清理，随后迟到清理补摘登记
  const lateCalls: string[] = [];
  let lateRelease: (run: { code: number | null; stdout: string; stderr: string }) => void = () => {};
  const slow = replayVerifyPatch(slowAddPort(lateCalls, () => new Promise((r) => { lateRelease = r; })), '/wt', BASE as never, HEAD as never, ['src/a.ts'], [['node', '-e', '0']], { timeoutMs: 40 });
  const lateRes = await slow;
  assert.equal(lateRes.verifier_cleaned, false, 'no cleanup proof while the add is still running');
  assert.equal(lateCalls.includes('worktree remove'), false, 'nothing is registered yet');
  lateRelease(run);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(lateCalls.includes('worktree remove'), true, 'late cleanup unregisters the worktree once the add lands');
});
