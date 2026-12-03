import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readCapsule, saveCapsule, type Capsule } from '../src/capsules.ts';
import { attestCapsuleFitness, capsuleContentDigest, ensureCapsuleKeyPair } from '../src/capsules-crypto.ts';
import { errorFingerprint, type GuardrailRule } from '../src/guardrails.ts';
import { HufuEngine } from '../src/engine.ts';
import { decideCardAction } from '../src/mcp-cards.ts';
import { implDispatchArmed, reviewTriggerReady } from '../src/mcp-reconcile.ts';
import { replayVerifyPatch, type VerifyGitPort } from '../src/verify-gate.ts';
import { defaultSshExec, runSshOp, type SshExecFn } from '../src/ssh-runner.ts';
import { HufuStore } from '../src/store.ts';
import type { DispatchObservation, DispatchRequest, RunnerAdapter, TicketRecord, WorkflowConfig } from '../src/types.ts';

const SLOT_PORT = 3100;
const REPO = 'repo-guardrail-loop';
const FAMILIES = { codex: 'openai', claude: 'claude', 'kimi-escalation': 'kimi', gemini: 'gemini' };
const FORBID = 'dangerous_call\\(';
const SAME_ERROR = 'TypeError: cannot read properties of undefined';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], {
    cwd, encoding: 'utf8', shell: false, windowsHide: true,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Hufu Test', GIT_AUTHOR_EMAIL: 'hufu-test@example.com', GIT_COMMITTER_NAME: 'Hufu Test', GIT_COMMITTER_EMAIL: 'hufu-test@example.com', GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function capsule(id: string, rule: GuardrailRule, fitness: Partial<Capsule['fitness']> = {}): Capsule {
  const now = new Date().toISOString();
  return {
    capsule_id: id, schema_version: 1, scope: 'worker', stack_bucket: 'node-ts', status: 'active', guardrail: rule,
    match: { engines: ['codex'], platforms: [], file_globs: [], error_regex: 'dangerous_call', excludes: [] },
    patch: { coder_hint: 'dangerous_call 已废弃，改用 safe_call。', reviewer_rule: '检查新增 diff 行不得出现 dangerous_call', verify_guard_regex: FORBID },
    fitness: { confidence: 0.8, verified_saves: 3, false_alarms: 0, last_verified_at: now, dep_major: null, ...fitness },
    provenance_chain: [{ ticket_id: 'T-history', revision: 1, trigger: 'fix_pass', at: now }],
  };
}
const diffRule = (mode: 'advisory' | 'enforce'): GuardrailRule => ({ schema_version: 1, gate_id: 'gate:no-dangerous-call', phase: 'pre_review', mode, predicate: 'diff_regex_forbid', regex: FORBID });

/** 落一页封签残页：本机密钥 DSSE 封签；`authorize` 决定仓主是否按内容摘要显式授予 enforce。 */
function armEnforce(root: string, cap: Capsule, opts: { authorize?: boolean } = {}): { file: string; digest: string } {
  const key = ensureCapsuleKeyPair(root);
  const file = saveCapsule({ ...cap, attestation: attestCapsuleFitness(cap, cap.fitness, key.private_key) }, root);
  const digest = capsuleContentDigest(readCapsule(file)!);
  if (opts.authorize !== false) fs.writeFileSync(path.join(root, 'guardrail-authorizations.json'), JSON.stringify({ authorizations: [{ repo: REPO, capsule_digest: digest, mode: 'enforce' }] }, null, 2));
  return { file, digest };
}

/** 真实远端 Worker 产物就绪后再测：缺构建就先构建一次。 */
function ensureRemoteWorker(): void {
  if (!fs.existsSync(path.join(process.cwd(), 'dist', 'remote-worker.mjs'))) execFileSync(process.execPath, ['scripts/build.ts'], { stdio: 'ignore', shell: false, windowsHide: true });
}
/** 把 ssh 命令行里的 Node 引导器交给本机 node 执行、stdin 原样转发，模拟一台远端执行机。 */
/** 净室 git：非零退出不抛，把 stdout/stderr 交回裁判。 */
const gitPort = (): VerifyGitPort => ({
  async git(cwd, args) {
    try {
      return { code: 0, stdout: execFileSync('git', ['-c', 'safe.directory=*', '-C', cwd, ...args], { encoding: 'utf8', shell: false, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }), stderr: '' };
    } catch (e) {
      const err = e as { status?: number | null; stdout?: unknown; stderr?: unknown };
      return { code: typeof err.status === 'number' ? err.status : 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') };
    }
  },
  async linkDeps() {},
});
const localNodeExec: SshExecFn = async (_bin, args, opts) => {
  const match = (args.at(-1) ?? '').match(/^node --input-type=module -e "([\s\S]+)"$/);
  assert.ok(match?.[1], `unexpected Node bootstrap: ${args.at(-1)}`);
  return defaultSshExec(process.execPath, ['--input-type=module', '-e', match[1]], opts);
};

function workspace(t: { after(fn: () => void): void }, tuneAdapter?: (adapter: RunnerAdapter, dir: string) => void) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-guardrail-loop-')));
  const repo = path.join(dir, 'repo'), root = path.join(dir, 'capsules');
  fs.mkdirSync(repo); fs.mkdirSync(root);
  git(repo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, ['add', '.']); git(repo, ['commit', '-m', 'init']);
  const base = git(repo, ['rev-parse', 'HEAD']);
  const store = new HufuStore(path.join(dir, 'hufu', 'hufu.sqlite'));
  // Windows 下先关库再删目录，否则句柄未释放会让清理报 EPERM。
  t.after(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const starts: DispatchRequest[] = [];
  // 工作树检查走真 Git：净树、HEAD 都以仓库实际状态为准。
  const adapter: RunnerAdapter = {
    async start(req) { starts.push(req); return { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }; },
    async status(id) { return { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
    async cancel() { return { remote: 'dead' }; },
    async probeTracker() { return { schema_version: 1, project: REPO, iid: 1, url: '', state: 'opened', source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null }; },
    async inspectWorktree(_host, worktree) {
      const status = git(worktree, ['status', '--porcelain']);
      return { clean: status === '', head_sha: git(worktree, ['rev-parse', 'HEAD']), stash_count: 0, extra_ignored: [], status_text: status };
    },
    async removeWorktreeSafe() { return { removed: true }; },
  };
  tuneAdapter?.(adapter, dir);
  const workflow: WorkflowConfig = { review_mode: 'single', review_executors: ['gemini'], auto_detect_skills: false, enabled_skills: [], extra_instructions: [], escalation_rounds: 0 };
  const engine = new HufuEngine(store, adapter, {
    project: REPO, codingExecutors: ['codex', 'claude', 'kimi-escalation'], reviewExecutors: ['gemini'], families: FAMILIES, workflow, guardrails: { root },
    executors: { codex: { command: 'codex', coding_tier: 1 }, claude: { command: 'claude', coding_tier: 1 }, 'kimi-escalation': { command: 'kimi', family: 'kimi', coding_tier: 'escalation' }, gemini: { command: 'gemini', roles: ['review'] } },
  });
  const ticket = (id: string, extra: Partial<TicketRecord> = {}): TicketRecord => store.putTicket({
    id, title: '移除 dangerous_call 并补回归测试', state: 'queued', revision: 1, host: 'local', worktree: repo, branch: 'main', target_branch: 'main',
    base_sha: base, head_sha: null, reviewed_sha: null, author_family: null, mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: store.now(), ...extra,
  });
  const head = () => git(repo, ['rev-parse', 'HEAD']);
  const commit = (name: string, body: string) => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', name), body);
    git(repo, ['add', '.']); git(repo, ['commit', '-m', `add ${name}`]);
    return head();
  };
  /** 走真实链路跑完一次实现派发：kick → Worker 正常退出 → 票据回到 queued。 */
  const implRound = async (id: string) => {
    const kicked = await engine.kick(id);
    assert.equal(kicked.ok, true, kicked.reason);
    await engine.ingest({ schema_version: 1, dispatch_id: kicked.dispatch_id!, remote: 'dead', kind: 'done', exit_code: 0, summary: 'impl finished', head_sha: head() });
    assert.equal(store.getTicket(id)!.state, 'queued');
  };
  const openReview = (id: string) => (store.db.prepare(`SELECT dispatch_id FROM dispatches WHERE ticket_id=? AND role='review' AND finished_at IS NULL`).get(id) as { dispatch_id: string } | undefined)?.dispatch_id;
  const events = (id: string, type: string) => store.why(id).filter((e) => e.event_type === type).map((e) => ({ ...e, payload: JSON.parse(e.payload_json) as Record<string, unknown> }));
  const cards = (id: string) => store.db.prepare(`SELECT id, decision FROM cards WHERE ticket_id=? ORDER BY rowid`).all(id) as Array<{ id: string; decision: string | null }>;
  return { dir, repo, root, base, store, engine, adapter, starts, ticket, commit, head, implRound, openReview, events, cards };
}

test('observation mode lets the ticket through to review and only records the advisory decision', async (t) => {
  const w = workspace(t);
  const advised = capsule('cap_advise000001', diffRule('advisory'));
  advised.match.error_regex = 'first-round-only-error';
  const file = saveCapsule(advised, w.root);
  w.ticket('T-ADVISE');
  const head = w.commit('bad.ts', 'export const bad = dangerous_call(1);\n');
  await w.implRound('T-ADVISE');
  // 派单归因：实际注入的残页 id 落在审计 payload 里，prompt 里也确有这一页。
  const injected = w.events('T-ADVISE', 'capsules_injected');
  assert.equal(injected.length, 1);
  assert.deepEqual(injected[0]!.payload.capsule_ids, ['cap_advise000001']);
  assert.match(fs.readFileSync(w.starts[0]!.prompt_path!, 'utf8'), /cap_advise000001/);
  // 审查器暂时占满时 advisory 是最后事件；腾出容量后仍必须能再次触发进审。
  w.engine.executors!.gemini!.max_concurrency = 1;
  w.ticket('T-REVIEW-BUSY', { worktree: path.join(w.dir, 'other') });
  const busy = w.engine.blank(w.store.getTicket('T-REVIEW-BUSY')!, 'review', 'gemini', 'gemini');
  w.store.insertDispatch(busy);
  assert.equal((await w.engine.beginReviews('T-ADVISE')).reason, 'max_concurrency_reached');
  const adviseCtx = { store: w.store, engine: w.engine } as Parameters<typeof reviewTriggerReady>[0];
  assert.equal(reviewTriggerReady(adviseCtx, w.store.getTicket('T-ADVISE')!), true);
  assert.equal(implDispatchArmed(adviseCtx, w.store.getTicket('T-ADVISE')!), false);
  w.store.finishDispatch(busy.dispatch_id, 'pass', null, 0, null);
  const begun = await w.engine.beginReviews('T-ADVISE');
  assert.equal(begun.ok, true, begun.reason);
  assert.equal(w.store.getTicket('T-ADVISE')!.state, 'reviewing');
  const decisions = w.events('T-ADVISE', 'guardrail_decision');
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]!.payload.action, 'advise');
  assert.equal(decisions[0]!.payload.head_sha, head);
  // 独立审查 FAIL：先不记账，等整票过审时再定账（单次 FAIL 不能证明护栏救了什么）。
  await w.engine.submitReview('T-ADVISE', 'gemini', 'fail', head, w.openReview('T-ADVISE'), 'gate:no-dangerous-call：dangerous_call 必须移除');
  assert.equal(readCapsule(file)!.fitness.verified_saves, 3);
  assert.equal(w.events('T-ADVISE', 'guardrail_outcome').length, 0);
  // 第二轮换到不匹配胶囊的异族，必须显式记录空注入，不得拿上一轮胶囊评估新 HEAD。
  w.store.setMetaJson('session_policy', { coding_pin: 'claude' });
  w.commit('bad.ts', 'export const bad = safe_call(1);\n');
  await w.implRound('T-ADVISE');
  assert.equal(w.starts.at(-1)!.executor, 'claude');
  assert.deepEqual(w.events('T-ADVISE', 'capsules_injected').at(-1)!.payload.capsule_ids, []);
  assert.equal((await w.engine.beginReviews('T-ADVISE')).ok, true);
  await w.engine.submitReview('T-ADVISE', 'gemini', 'pass', w.head(), w.openReview('T-ADVISE'));
  assert.equal(w.store.getTicket('T-ADVISE')!.state, 'ready_to_merge');
  assert.equal(readCapsule(file)!.fitness.false_alarms, 0);
  assert.equal(readCapsule(file)!.fitness.verified_saves, 4);
  assert.deepEqual(w.events('T-ADVISE', 'guardrail_outcome').map((e) => [e.payload.result, e.payload.evidence_kind]), [['verified_save', 'independent_review']]);
  assert.equal(w.events('T-ADVISE', 'guardrail_decision').length, 1);
});

test('an unrelated FAIL earns no save; PASS on a still-matching advisory head records one false alarm', async (t) => {
  const w = workspace(t);
  const file = saveCapsule(capsule('cap_passalarm001', diffRule('advisory')), w.root);
  w.ticket('T-PASS-ALARM');
  w.commit('bad.ts', 'export const bad = dangerous_call(1);\n');
  await w.implRound('T-PASS-ALARM');
  assert.equal((await w.engine.beginReviews('T-PASS-ALARM')).ok, true);
  await w.engine.submitReview('T-PASS-ALARM', 'gemini', 'fail', w.head(), w.openReview('T-PASS-ALARM'), 'unrelated reviewer failure');
  w.commit('fix.ts', 'export const fixed = safe_call(1);\n');
  await w.implRound('T-PASS-ALARM');
  assert.equal((await w.engine.beginReviews('T-PASS-ALARM')).ok, true);
  await w.engine.submitReview('T-PASS-ALARM', 'gemini', 'pass', w.head(), w.openReview('T-PASS-ALARM'));
  assert.equal(readCapsule(file)!.fitness.verified_saves, 3, '旧违规仍在且 FAIL 与规则无关，不得记止损');
  assert.equal(readCapsule(file)!.fitness.false_alarms, 1);
  const outcomes = w.events('T-PASS-ALARM', 'guardrail_outcome');
  assert.deepEqual(outcomes.map((e) => e.payload.result), ['false_alarm']);
  const dispatch = w.store.db.prepare(`SELECT dispatch_id FROM dispatches WHERE ticket_id='T-PASS-ALARM' AND role='review' AND state='pass'`).get() as { dispatch_id: string };
  w.engine.guardrails.recordReview(w.store, 'T-PASS-ALARM', dispatch.dispatch_id, 'pass');
  assert.equal(readCapsule(file)!.fitness.false_alarms, 1);
});

test('authorized enforce consumes successful verify output and SSH diff facts', async (t) => {
  const w = workspace(t);
  const outputRule: GuardrailRule = { schema_version: 1, gate_id: 'gate:verify-output', phase: 'pre_review', mode: 'enforce', predicate: 'verify_output_regex_forbid', regex: 'forbidden diagnostic' };
  armEnforce(w.root, capsule('cap_verifyoutput', outputRule));
  w.ticket('T-VERIFY-OUTPUT', { verify_commands: [[process.execPath, '-e', "console.log('forbidden diagnostic')"]] });
  w.commit('safe.ts', 'export const safe = safe_call(1);\n');
  await w.implRound('T-VERIFY-OUTPUT');
  assert.equal((await w.engine.beginReviews('T-VERIFY-OUTPUT')).reason, 'guardrail:gate:verify-output');
  assert.match(String(w.events('T-VERIFY-OUTPUT', 'guardrail_decision')[0]!.payload.reason), /forbidden diagnostic/);

  // SSH：底层 runner 把 verify-patch 交给真实远端 Worker（本机 Node 引导器执行），变更文件与 diff 随同一份回执带回。
  ensureRemoteWorker();
  const v = workspace(t, (adapter, dir) => {
    const remote = { sshHosts: { box: { ssh_host: 'compute.example.test', runs_dir: path.join(dir, 'remote-runs'), worktrees_root: path.join(dir, 'remote-wt'), repo_dir: path.join(dir, 'repo') } } };
    Object.assign(adapter, {
      runner: async (op: string, payload: Record<string, unknown>) => { const run = await runSshOp(op, payload, remote, localNodeExec); return { code: run.code, stdout: JSON.stringify(run.out), stderr: '' }; },
      verifyPatch: async () => null,
    });
  });
  armEnforce(v.root, capsule('cap_sshdiff00001', diffRule('enforce')));
  v.ticket('T-SSH-DIFF', { host: 'box', verify_commands: [[process.execPath, '--version']] });
  v.commit('bad.ts', 'export const bad = dangerous_call(1);\n');
  await v.implRound('T-SSH-DIFF');
  assert.equal((await v.engine.beginReviews('T-SSH-DIFF')).reason, 'guardrail:gate:no-dangerous-call');
  assert.match(String(v.events('T-SSH-DIFF', 'guardrail_decision')[0]!.payload.reason), /dangerous_call/);
});

test('authorized enforce blocks clean-room index output that the committed worktree does not show', async (t) => {
  const w = workspace(t, (adapter) => {
    adapter.verifyPatch = (host, worktree, baseSha, headSha, allowedFiles, commands) => host === 'local'
      ? replayVerifyPatch(gitPort(), worktree, baseSha, headSha, allowedFiles, commands) : Promise.resolve(null);
  });
  const outputRule: GuardrailRule = { schema_version: 1, gate_id: 'gate:cached-name', phase: 'pre_review', mode: 'enforce', predicate: 'verify_output_regex_forbid', regex: 'leak\\.ts' };
  armEnforce(w.root, capsule('cap_cleanroom001', outputRule));
  w.ticket('T-CLEAN-ROOM', { allowed_files: ['src/leak.ts'], verify_commands: [['git', 'diff', '--cached', '--name-only']] });
  w.commit('leak.ts', 'export const leak = 1;\n');
  await w.implRound('T-CLEAN-ROOM');
  assert.equal(git(w.repo, ['diff', '--cached', '--name-only']), '');
  assert.equal((await w.engine.beginReviews('T-CLEAN-ROOM')).reason, 'guardrail:gate:cached-name');
  assert.match(String(w.events('T-CLEAN-ROOM', 'guardrail_decision')[0]!.payload.reason), /leak\.ts/);
});

test('a confirmed verify-output hit and a confirmed SSH diff hit both count as verified saves once the fix passes review', async (t) => {
  const w = workspace(t, (adapter) => {
    adapter.verifyPatch = (host, worktree, baseSha, headSha, allowedFiles, commands) => host === 'local'
      ? replayVerifyPatch(gitPort(), worktree, baseSha, headSha, allowedFiles, commands) : Promise.resolve(null);
  });
  const outputRule: GuardrailRule = { schema_version: 1, gate_id: 'gate:verify-output', phase: 'pre_review', mode: 'advisory', predicate: 'verify_output_regex_forbid', regex: 'forbidden diagnostic' };
  const file = saveCapsule(capsule('cap_outputsave01', outputRule), w.root);
  w.ticket('T-OUTPUT-SAVE', { allowed_files: ['src/mark.ts'], verify_commands: [[process.execPath, '-e', "process.stdout.write(require('fs').readFileSync('src/mark.ts','utf8'))"]] });
  w.commit('mark.ts', 'forbidden diagnostic\n');
  await w.implRound('T-OUTPUT-SAVE');
  assert.equal((await w.engine.beginReviews('T-OUTPUT-SAVE')).ok, true);
  await w.engine.submitReview('T-OUTPUT-SAVE', 'gemini', 'fail', w.head(), w.openReview('T-OUTPUT-SAVE'), 'gate:verify-output：forbidden diagnostic 必须消失');
  assert.equal(readCapsule(file)!.fitness.verified_saves, 3);
  w.commit('mark.ts', 'export const mark = 1;\n');
  await w.implRound('T-OUTPUT-SAVE');
  assert.equal((await w.engine.beginReviews('T-OUTPUT-SAVE')).ok, true);
  await w.engine.submitReview('T-OUTPUT-SAVE', 'gemini', 'pass', w.head(), w.openReview('T-OUTPUT-SAVE'));
  assert.equal(readCapsule(file)!.fitness.verified_saves, 4);
  assert.deepEqual(w.events('T-OUTPUT-SAVE', 'guardrail_outcome').map((e) => e.payload.result), ['verified_save']);

  ensureRemoteWorker();
  const v = workspace(t, (adapter, dir) => {
    const remote = { sshHosts: { box: { ssh_host: 'compute.example.test', runs_dir: path.join(dir, 'remote-runs'), worktrees_root: path.join(dir, 'remote-wt'), repo_dir: path.join(dir, 'repo') } } };
    Object.assign(adapter, {
      runner: async (op: string, payload: Record<string, unknown>) => { const run = await runSshOp(op, payload, remote, localNodeExec); return { code: run.code, stdout: JSON.stringify(run.out), stderr: '' }; },
      verifyPatch: async () => null,
    });
  });
  const sshFile = saveCapsule(capsule('cap_sshdiffsave1', diffRule('advisory')), v.root);
  v.ticket('T-SSH-SAVE', { host: 'box', allowed_files: ['src/bad.ts'], verify_commands: [[process.execPath, '--version']] });
  v.commit('bad.ts', 'export const bad = dangerous_call(1);\n');
  await v.implRound('T-SSH-SAVE');
  assert.equal((await v.engine.beginReviews('T-SSH-SAVE')).ok, true);
  await v.engine.submitReview('T-SSH-SAVE', 'gemini', 'fail', v.head(), v.openReview('T-SSH-SAVE'), 'gate:no-dangerous-call：dangerous_call 必须移除');
  v.commit('bad.ts', 'export const bad = safe_call(1);\n');
  await v.implRound('T-SSH-SAVE');
  assert.equal((await v.engine.beginReviews('T-SSH-SAVE')).ok, true);
  await v.engine.submitReview('T-SSH-SAVE', 'gemini', 'pass', v.head(), v.openReview('T-SSH-SAVE'));
  assert.equal(readCapsule(sshFile)!.fitness.verified_saves, 4);
  assert.deepEqual(v.events('T-SSH-SAVE', 'guardrail_outcome').map((e) => e.payload.result), ['verified_save']);
});

test('authorized enforce blocks before review, returns the ticket to coding once, then parks idempotently', async (t) => {
  const w = workspace(t);
  const { file, digest } = armEnforce(w.root, capsule('cap_enforce00001', diffRule('enforce')));
  assert.match(digest, /^[0-9a-f]{64}$/);
  w.ticket('T-ENFORCE', { verify_commands: [['node', '--version']] });
  w.commit('bad.ts', 'export const bad = dangerous_call(1);\n');
  await w.implRound('T-ENFORCE');
  const first = await w.engine.beginReviews('T-ENFORCE');
  assert.equal(first.reason, 'guardrail:gate:no-dangerous-call');
  const after = w.store.getTicket('T-ENFORCE')!;
  assert.equal(after.state, 'queued');
  assert.match(after.pending_input_json, /guardrail_block: gate:no-dangerous-call/);
  const reject = w.events('T-ENFORCE', 'gate_reject');
  assert.equal(reject.length, 1);
  assert.equal(reject[0]!.payload.auto_rework, true);
  assert.equal(w.events('T-ENFORCE', 'guardrail_decision')[0]!.payload.action, 'block');
  assert.equal(w.openReview('T-ENFORCE'), undefined);
  assert.equal(readCapsule(file)!.guardrail!.mode, 'enforce');
  // 重复轮询：同一提交再犯不再追加返修，挂一张卡后停在 waiting_human，决策事件不重复。
  const second = await w.engine.beginReviews('T-ENFORCE');
  assert.equal(second.reason, 'guardrail_cap');
  assert.equal(w.store.getTicket('T-ENFORCE')!.state, 'waiting_human');
  assert.equal((await w.engine.beginReviews('T-ENFORCE')).reason, 'invalid_state');
  assert.equal(w.events('T-ENFORCE', 'guardrail_decision').length, 1);
  assert.equal(w.events('T-ENFORCE', 'gate_reject').length, 2);
  assert.equal(w.cards('T-ENFORCE').length, 1);
  assert.equal(w.cards('T-ENFORCE')[0]!.decision, null);
});

test('enforce without owner authorization, or with a broken seal, degrades to advisory or drops out entirely', async (t) => {
  const w = workspace(t);
  armEnforce(w.root, capsule('cap_unauth000001', diffRule('enforce')), { authorize: false });
  w.ticket('T-UNAUTH');
  w.commit('bad.ts', 'export const bad = dangerous_call(1);\n');
  await w.implRound('T-UNAUTH');
  const begun = await w.engine.beginReviews('T-UNAUTH');
  assert.equal(begun.ok, true, begun.reason);
  const decision = w.events('T-UNAUTH', 'guardrail_decision')[0]!;
  assert.equal(decision.payload.action, 'advise');
  assert.equal(decision.payload.enforcement_reason, 'authorization_missing');
  // 篡改正文后封签失配：这一页连注入资格都没有，自然也不会评估（另起工作区，避免同工作树在审互锁）。
  const v = workspace(t);
  armEnforce(v.root, capsule('cap_unauth000001', diffRule('enforce')), { authorize: false });
  const file = path.join(v.root, 'cap_unauth000001.json'), raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Capsule;
  fs.writeFileSync(file, JSON.stringify({ ...raw, patch: { ...raw.patch, coder_hint: '被改过的提示' } }, null, 2));
  v.ticket('T-TAMPER');
  v.commit('worse.ts', 'export const worse = dangerous_call(2);\n');
  await v.implRound('T-TAMPER');
  assert.deepEqual(v.events('T-TAMPER', 'capsules_injected').at(-1)!.payload.capsule_ids, []);
  assert.equal((await v.engine.beginReviews('T-TAMPER')).ok, true);
  assert.equal(v.events('T-TAMPER', 'guardrail_decision').length, 0);
});

test('a false alarm confirmed by approve_override trips the affinity floor and drops the rule to advisory', async (t) => {
  const w = workspace(t);
  w.ticket('T-OVERRIDE');
  // 首轮实现发生在残页入库前：这一轮没有护栏决策，样本只来自后面的那一页。
  w.commit('bad.ts', 'export const bad = dangerous_call(1);\n');
  await w.implRound('T-OVERRIDE');
  assert.equal((await w.engine.beginReviews('T-OVERRIDE')).ok, true);
  await w.engine.submitReview('T-OVERRIDE', 'gemini', 'fail', w.head(), w.openReview('T-OVERRIDE'));
  // 1 止损 / 2 误报 => 0.4，仍可注入；未获授权所以只剩 advisory。
  const { file } = armEnforce(w.root, capsule('cap_override0001', diffRule('enforce'), { verified_saves: 1, false_alarms: 2 }), { authorize: false });
  const draftDir = path.join(w.root, 'drafts');
  fs.mkdirSync(draftDir);
  const drafts = ['promoted', 'missing'].map((name) => ({ ...capsule(`cap_${name}000001`, { ...diffRule('advisory'), gate_id: `gate:${name}` }), status: 'draft' as const, title: name, patch: { coder_hint: '', reviewer_rule: '', verify_guard_regex: '' } }));
  const draftFile = (cap: Capsule) => path.join(draftDir, `${cap.capsule_id}.json`);
  for (const cap of drafts) fs.writeFileSync(draftFile(cap), JSON.stringify(cap));
  w.commit('still.ts', 'export const still = dangerous_call(3);\n');
  await w.implRound('T-OVERRIDE');
  assert.equal((await w.engine.beginReviews('T-OVERRIDE')).ok, true);
  const head = w.head();
  await w.engine.submitReview('T-OVERRIDE', 'gemini', 'fail', head, w.openReview('T-OVERRIDE'));
  const card = w.cards('T-OVERRIDE').find((c) => /:review_cap:\d+$/.test(c.id));
  assert.ok(card, 'second FAIL must raise the review_cap card');
  assert.equal(w.store.getTicket('T-OVERRIDE')!.state, 'waiting_human');
  // 整票没有过审，审查 FAIL 不记账：样本仍是 1 止损 / 2 误报 => 0.4。
  assert.equal(readCapsule(file)!.fitness.false_alarms, 2);
  assert.equal(w.events('T-OVERRIDE', 'guardrail_outcome').length, 0);
  const decided = decideCardAction(w.store, card!.id, 'approve_override', 'advisor', w.engine.maxHops, w.engine.maxReview, head);
  assert.equal(decided.ok, true, decided.err);
  assert.equal(readCapsule(file)!.fitness.false_alarms, 2, '裁决事务内不得做胶囊文件 IO');
  const promoted = saveCapsule(drafts[0]!, w.root);
  for (const cap of drafts) fs.unlinkSync(draftFile(cap));
  w.engine.settleGuardrailOutcomes();
  // 对账在裁决事务提交后只记一次误报：1 / 3 => 2 / 6 ≈ 0.333，跌破 0.35，规则自动降回 advisory、封签摘除。
  const after = readCapsule(file)!;
  assert.equal(after.fitness.verified_saves, 1);
  assert.equal(after.fitness.false_alarms, 3);
  assert.equal(after.guardrail!.mode, 'advisory');
  assert.equal(after.attestation, undefined);
  const alarms = w.events('T-OVERRIDE', 'guardrail_outcome').filter((e) => e.payload.capsule_id === after.capsule_id && e.payload.result === 'false_alarm');
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0]!.payload.evidence_kind, 'approve_override');
  assert.equal(alarms[0]!.payload.downgraded, true);
  assert.equal(readCapsule(promoted)!.fitness.false_alarms, 1);
  assert.deepEqual(w.events('T-OVERRIDE', 'guardrail_outcome_error').map((e) => e.summary), ['gate:missing']);
  // 幂等：重投同一裁决不重复计数。
  w.engine.guardrails.recordOverride(w.store, 'T-OVERRIDE', card!.id, 'advisor');
  assert.equal(readCapsule(file)!.fitness.false_alarms, 3);
  fs.unlinkSync(promoted);
  w.engine.settleGuardrailOutcomes();
  assert.deepEqual(w.events('T-OVERRIDE', 'guardrail_outcome_error').map((e) => e.summary), ['gate:missing']);
  assert.equal(w.store.getTicket('T-OVERRIDE')!.state, 'ready_to_merge');
});

test('the same 12-char error fingerprint across revisions switches the coding family once per ticket within the hop budget', async (t) => {
  const w = workspace(t);
  const seed = (id: string, hops: number) => {
    w.ticket(id, { revision: 3, hops, review_fails: 1 });
    w.store.insertDispatch({ ...w.engine.blank(w.store.getTicket(id)!, 'impl', 'codex', 'openai'), dispatch_id: `${id}-impl`, revision: 2, state: 'done', finished_at: w.store.now(), head_sha: 'b'.repeat(40) });
    // 旧行没有落盘指纹：路径与行号不同、错误正文相同，必须归一到同一个 12 位指纹。
    for (const [rev, text] of [[1, `src/one.ts:12:3 ${SAME_ERROR}`], [2, `src/two.ts:90:1 ${SAME_ERROR}`]] as const) {
      const dispatch_id = `${id}-review-${rev}`;
      w.store.insertDispatch({ ...w.engine.blank(w.store.getTicket(id)!, 'review', 'gemini', 'gemini'), dispatch_id, revision: rev, state: 'fail', finished_at: w.store.now() });
      w.store.audit(id, 'review_verdict', 'gemini:fail', dispatch_id, { head: 'b'.repeat(40), verdict_invalid: false, full_summary: text });
    }
  };
  seed('T-SAME', 1);
  const fingerprint = errorFingerprint(`src/one.ts:12:3 ${SAME_ERROR}`);
  assert.equal(errorFingerprint(`src/two.ts:90:1 ${SAME_ERROR}`), fingerprint);
  assert.match(fingerprint, /^[0-9a-f]{12}$/);
  const kicked = await w.engine.kick('T-SAME');
  assert.equal(kicked.ok, true, kicked.reason);
  assert.equal(w.starts.at(-1)!.executor, 'kimi-escalation');
  const escalations = w.events('T-SAME', 'same_error_escalate');
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0]!.summary, fingerprint);
  assert.deepEqual(escalations[0]!.payload.revisions, [1, 2]);
  assert.equal(escalations[0]!.payload.from_family, 'openai');
  assert.equal(escalations[0]!.payload.to, 'kimi-escalation');
  assert.match(w.events('T-SAME', 'route')[0]!.summary, /same_error:/);
  // 每票至多 1 次：下一轮派发不再改道，也不再记触发。
  await w.engine.ingest({ schema_version: 1, dispatch_id: kicked.dispatch_id!, remote: 'dead', kind: 'done', exit_code: 0, summary: 'impl finished', head_sha: 'c'.repeat(40) });
  const repeat = await w.engine.kick('T-SAME');
  assert.equal(repeat.ok, true);
  assert.equal(w.events('T-SAME', 'same_error_escalate').length, 1);
  assert.doesNotMatch(w.events('T-SAME', 'route').at(-1)!.summary, /same_error:/);
  await w.engine.ingest({ schema_version: 1, dispatch_id: repeat.dispatch_id!, remote: 'dead', kind: 'done', exit_code: 0, summary: 'impl finished', head_sha: 'c'.repeat(40) });
  // 预算上限：hops 耗尽的票在入口就被熔断，不消耗跳级。
  seed('T-HOPS', w.engine.maxHops);
  const capped = await w.engine.kick('T-HOPS');
  assert.equal(capped.ok, false);
  assert.equal(capped.reason, 'hops');
  assert.equal(w.events('T-HOPS', 'same_error_escalate').length, 0);
  // Both ordinary fallbacks consume a required review family. Retain the original coder.
  w.engine.reviewPool = ['claude', 'gemini'];
  w.engine.workflow.review_mode = 'dual';
  w.engine.codingPool = ['claude', 'codex'];
  w.engine.executors!['kimi-escalation']!.coding_tier = 1;
  seed('T-DUAL-FALLBACK', 1);
  const retained = await w.engine.kick('T-DUAL-FALLBACK');
  assert.equal(retained.ok, true, retained.reason);
  assert.equal(w.starts.at(-1)!.executor, 'codex');
  assert.equal(w.events('T-DUAL-FALLBACK', 'same_error_escalate').length, 0);
  await w.engine.ingest({ schema_version: 1, dispatch_id: retained.dispatch_id!, remote: 'dead', kind: 'done', exit_code: 0, head_sha: 'c'.repeat(40) });
  w.engine.reviewPool = ['gemini'];
  w.engine.workflow.review_mode = 'single';
  w.engine.codingPool = ['codex', 'claude', 'kimi-escalation'];
  w.engine.executors!['kimi-escalation']!.coding_tier = 'escalation';
  // 常规池全部并发占满时，只要票据仍有余量且 escalation 可用，就不能在救场选择前提前返回。
  seed('T-SAME-BUSY', 1);
  for (const executor of ['codex', 'claude']) {
    w.engine.executors![executor]!.max_concurrency = 1;
    w.ticket(`T-BUSY-${executor}`, { worktree: path.join(w.dir, `other-${executor}`) });
    w.store.insertDispatch(w.engine.blank(w.store.getTicket(`T-BUSY-${executor}`)!, 'impl', executor, FAMILIES[executor as 'codex' | 'claude']));
  }
  const rescued = await w.engine.kick('T-SAME-BUSY');
  assert.equal(rescued.ok, true, rescued.reason);
  assert.equal(w.starts.at(-1)!.executor, 'kimi-escalation');
  assert.equal(w.events('T-SAME-BUSY', 'same_error_escalate').length, 1);
});

test('HUFU_SLOT_PORT travels from SQLite meta through the engine and ssh-runner into the remote worker env', async (t) => {
  ensureRemoteWorker();
  const w = workspace(t);
  const runs = path.join(w.dir, 'remote-runs'), prompt = path.join(w.dir, 'prompt.md');
  fs.writeFileSync(prompt, 'hello');
  const program = "process.stdout.write(JSON.stringify({slot:process.env.HUFU_SLOT_PORT??'unset'})+String.fromCharCode(10));setTimeout(()=>process.exit(0),150)";
  const env = { executors: { node: { command: process.execPath, args: ['-e', program], prompt_mode: 'stdin' as const, env: {} } }, sshHosts: { box: { ssh_host: 'compute.example.test', runs_dir: runs, repo_dir: w.repo } } };
  const seen: Array<DispatchRequest & { slot_port?: unknown }> = [];
  const adapter: RunnerAdapter = {
    async start(req) {
      seen.push(req);
      return (await runSshOp('start', req, env, localNodeExec)).out as DispatchObservation;
    },
    async status(id) { return { schema_version: 1, dispatch_id: id, remote: 'alive' }; },
    async cancel() { return { remote: 'dead' }; },
    async probeTracker() { throw new Error('not used'); },
    async inspectWorktree() { throw new Error('not used'); },
    async removeWorktreeSafe() { return { removed: true }; },
  };
  const engine = new HufuEngine(w.store, adapter, { guardrails: { root: w.root } });
  const request = (ticket_id: string, dispatch_id: string): DispatchRequest => ({ schema_version: 1, ticket_id, dispatch_id, revision: 1, host: 'box', worktree: w.repo, branch: 'feat/x', prompt_path: prompt, receipt_path: path.join(w.dir, `${dispatch_id.replace(/[^A-Za-z0-9._-]/g, '_')}-receipt.json`), executor: 'node', role: 'impl' });
  w.store.setMetaJson('slot_port:SLOT-A', SLOT_PORT);
  w.store.setMetaJson('slot_port:SLOT-B', 70000);
  w.store.setMetaJson('slot_port:SLOT-C', '3100');
  const runDirOf = (dispatchId: string) => path.join(runs, fs.readdirSync(runs).find((name) => (JSON.parse(fs.readFileSync(path.join(runs, name, 'state.json'), 'utf8')) as { req: { dispatch_id?: string } }).req.dispatch_id === dispatchId)!);
  /** 等 Worker 收口后读它自己落盘的原始产物与请求快照。 */
  const remoteResult = async (req: DispatchRequest) => {
    const end = Date.now() + 15_000;
    while (Date.now() < end) {
      if (((await runSshOp('status', req, env, localNodeExec)).out as DispatchObservation).remote === 'dead') {
        const dir = runDirOf(req.dispatch_id);
        return { stdout: ((JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')) as { stdout: string }).stdout).trim(), req: (JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) as { req: { slot_port?: unknown } }).req };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('remote worker did not settle');
  };
  const first = await engine.adapter.start(request('SLOT-A', 'd:slot-a'));
  assert.equal(first.remote, 'alive', JSON.stringify(first));
  const ported = await remoteResult(request('SLOT-A', 'd:slot-a'));
  assert.equal(ported.stdout, JSON.stringify({ slot: String(SLOT_PORT) }));
  assert.equal(ported.req.slot_port, SLOT_PORT);
  assert.equal(seen[0]!.slot_port, SLOT_PORT);
  // 非法端口不落进请求，也不进远端环境；宿主残留的 HUFU_SLOT_PORT 不会漏给无端口的 Worker。
  process.env.HUFU_SLOT_PORT = '1';
  t.after(() => { delete process.env.HUFU_SLOT_PORT; });
  await engine.adapter.start(request('SLOT-B', 'd:slot-b'));
  assert.equal((await remoteResult(request('SLOT-B', 'd:slot-b'))).stdout, JSON.stringify({ slot: 'unset' }));
  assert.equal(seen[1]!.slot_port, undefined);
  await engine.adapter.start(request('SLOT-C', 'd:slot-c'));
  assert.equal((await remoteResult(request('SLOT-C', 'd:slot-c'))).stdout, JSON.stringify({ slot: 'unset' }));
  assert.equal(seen[2]!.slot_port, undefined);
  // 绕过引擎直接塞脏值：ssh-runner 出发前摘掉，远端请求快照里也没有它。
  delete process.env.HUFU_SLOT_PORT;
  const dirty = await runSshOp('start', { ...request('SLOT-D', 'd:slot-d'), slot_port: '3100' }, env, localNodeExec);
  assert.equal((dirty.out as DispatchObservation).remote, 'alive', JSON.stringify(dirty.out));
  const scrubbed = await remoteResult(request('SLOT-D', 'd:slot-d'));
  assert.equal(scrubbed.stdout, JSON.stringify({ slot: 'unset' }));
  assert.equal(scrubbed.req.slot_port, undefined);
  assert.equal(w.store.getMetaJson('slot_port:PLAIN'), null);
});
