import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createAdapter } from '../src/adapter.ts';
import { HufuEngine } from '../src/engine.ts';
import { redactCommandArgv } from '../src/env.ts';
import { computeFolderMerkleSnapshot, computeGitSnapshot } from '../src/snapshot-provider.ts';
import { HufuStore } from '../src/store.ts';
import type { HufuConfig, TicketRecord, WorkflowConfig } from '../src/types.ts';
import { isTestCommand, parseTestAssertionInvariant, parseTestRunnerCounts, replayVerifyPatch, verifyPatchResponse, type VerifyPatchDetail, type VerifyGitPort } from '../src/verify-gate.ts';

const IDENT = { GIT_AUTHOR_NAME: 'Hufu Test', GIT_AUTHOR_EMAIL: 'hufu-test@example.com', GIT_COMMITTER_NAME: 'Hufu Test', GIT_COMMITTER_EMAIL: 'hufu-test@example.com' };
const FAMILIES: Record<string, string> = { 'coder-a': 'minimax', codex: 'openai' };
const SINGLE: WorkflowConfig = { review_mode: 'single', review_executors: ['codex'], auto_detect_skills: false, enabled_skills: [], extra_instructions: [] };
const INVARIANT_ZERO = 'assertion_invariant: test command executed 0 tests (exit 0 fake green)';
const INVARIANT_SKIP = 'assertion_invariant: 1 test(s) skipped; every test must execute';
const INVARIANT_SILENT = 'assertion_invariant: test command exited 0 without any test summary (0 tests ran)';
// 真实 `node --test` 输出样本（Node 24）：一条通过、一条 skip。
const NODE_SKIP_SAMPLE = [
  '✔ passing (0.6602ms)',
  '﹣ conditional (0.1078ms) # posix only',
  'ℹ tests 2', 'ℹ suites 0', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 1', 'ℹ todo 0', 'ℹ duration_ms 182.2451', '',
].join('\n');
const NODE_ZERO_SAMPLE = 'ℹ tests 0\nℹ suites 0\nℹ pass 0\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 5.8705\n';
/** 在 node --test 进程内再 spawn `node --test` 会继承 NODE_TEST_CONTEXT，子进程自认递归调用而跳过运行；校验命令须按生产环境执行。 */
async function outsideTestContext<R>(fn: () => Promise<R>): Promise<R> {
  const prev = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try { return await fn(); } finally { if (prev !== undefined) process.env.NODE_TEST_CONTEXT = prev; }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], {
    cwd, encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...IDENT, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}
function tmp(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-vg-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}
function commitAll(dir: string, msg: string): string {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', msg]);
  return git(dir, ['rev-parse', 'HEAD']);
}
function buildRepo(dir: string): { dir: string; repo: string; base: string; head: string } {
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  fs.writeFileSync(path.join(repo, 'src', 'ok.ts'), 'export const v = 1;\n');
  const base = commitAll(repo, 'base');
  fs.writeFileSync(path.join(repo, 'src', 'ok.ts'), 'export const v = 2;\n');
  const head = commitAll(repo, 'head');
  return { dir, repo, base, head };
}
const makeRepo = (t: TestContext) => buildRepo(tmp(t));
function cfg(): HufuConfig {
  return {
    schema_version: 1,
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    tracker: { kind: 'local', cli: 'auto', project: '', target_branch: 'main' },
    runner: { command: 'builtin', args: [], target_host: 'local', coding_executors: [], review_executors: [] },
    gc: { auto_delete: false, allowed_ignored_dirs: ['node_modules', '.venv'] },
  };
}
function ticket(p: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: 't1', title: 'verify ticket', state: 'queued', revision: 1, host: 'local', worktree: '/wt/missing', branch: 'main',
    target_branch: 'main', base_sha: 'a'.repeat(40), head_sha: null, reviewed_sha: null, author_family: 'coder-a', mr_iid: null, mr_url: null,
    start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: '2026-01-01T00:00:00.000Z', ...p,
  };
}
const worktreeCount = (repo: string) => git(repo, ['worktree', 'list', '--porcelain']).split(/\r?\n\r?\n/).filter((block) => block.trim()).length;
// 在裁判工作树里跑一段自检脚本：任一表达式为假即非零退出并点名原因。
const guard = (checks: Array<[expression: string, why: string]>): string[] => [
  process.execPath, '-e',
  `const fs = require('node:fs');\n${checks.map(([expression, why]) => `if (!(${expression})) { console.error('guard failed: ${why}'); process.exit(9); }`).join('\n')}`,
];
const read = (file: string) => `fs.readFileSync(${JSON.stringify(file)}, 'utf8')`;
const exists = (file: string) => `fs.existsSync(${JSON.stringify(file)})`;
const outsideRepo = (repo: string) => `!fs.realpathSync('.').toLowerCase().startsWith(${JSON.stringify(repo.toLowerCase())})`;

test('assertion invariant flags zero-test and skipped runs for known runners but never judges build commands', () => {
  assert.deepEqual(parseTestRunnerCounts(NODE_ZERO_SAMPLE), { run: 0, skipped: 0 });
  assert.deepEqual(parseTestRunnerCounts(NODE_SKIP_SAMPLE), { run: 1, skipped: 1 });
  assert.deepEqual(parseTestRunnerCounts('1..2\n# tests 2\n# pass 2\n# fail 0\n# skipped 0\n# todo 0\n'), { run: 2, skipped: 0 });
  assert.deepEqual(parseTestRunnerCounts('=========== test session starts ===========\ncollected 0 items\n\n========== no tests ran in 0.01s ==========\n'), { run: 0, skipped: 0 });
  assert.deepEqual(parseTestRunnerCounts('=================== 3 passed, 1 skipped in 0.02s ===================\n'), { run: 3, skipped: 1 });
  assert.deepEqual(parseTestRunnerCounts('======== 2 failed, 5 passed in 1.20s ========\n'), { run: 7, skipped: 0 });
  assert.deepEqual(parseTestRunnerCounts(' Test Files  2 passed (2)\n      Tests  10 passed (10)\n'), { run: 10, skipped: 0 });
  assert.deepEqual(parseTestRunnerCounts('      Tests  1 failed | 9 passed (10)\n'), { run: 10, skipped: 0 });
  assert.deepEqual(parseTestRunnerCounts(' Test Files  1 passed (1)\n      Tests  9 passed | 1 skipped (10)\n'), { run: 9, skipped: 1 });
  assert.deepEqual(parseTestRunnerCounts('Tests: 2 failed, 3 passed, 5 total\nSnapshots: 0 total\n'), { run: 5, skipped: 0 });
  assert.deepEqual(parseTestRunnerCounts('Tests: 1 skipped, 4 passed, 5 total\n'), { run: 4, skipped: 1 });
  assert.equal(parseTestRunnerCounts('tsc: compiled 12 files\n'), null);

  const node = ['node', '--test', 'tests/'];
  assert.deepEqual(parseTestAssertionInvariant(node, NODE_ZERO_SAMPLE), { run: 0, skipped: 0, fail: INVARIANT_ZERO });
  assert.deepEqual(parseTestAssertionInvariant(['node', '--test', 'tests/skip.test.ts'], NODE_SKIP_SAMPLE), { run: 1, skipped: 1, fail: INVARIANT_SKIP });
  assert.deepEqual(parseTestAssertionInvariant(node, 'ℹ tests 12\nℹ pass 12\nℹ fail 0\nℹ skipped 0\nℹ todo 0\n'), { run: 12, skipped: 0, fail: null });
  // 压根没有运行器汇总（如 dot reporter 或零文件静默）：exit 0 不算绿。
  assert.deepEqual(parseTestAssertionInvariant(node, 'build finished\n'), { run: 0, skipped: 0, fail: INVARIANT_SILENT });
  assert.deepEqual(parseTestAssertionInvariant(['pytest', '-q'], '========== no tests ran in 0.01s ==========\n'), { run: 0, skipped: 0, fail: INVARIANT_ZERO });
  assert.deepEqual(parseTestAssertionInvariant(['python', '-m', 'pytest', '-q'], '=================== 3 passed, 1 skipped in 0.02s ===================\n'), { run: 3, skipped: 1, fail: INVARIANT_SKIP });
  assert.deepEqual(parseTestAssertionInvariant(['vitest', 'run'], '      Tests  10 passed (10)\n'), { run: 10, skipped: 0, fail: null });
  assert.deepEqual(parseTestAssertionInvariant(['jest', '--ci'], 'Tests: 1 skipped, 4 passed, 5 total\n'), { run: 4, skipped: 1, fail: INVARIANT_SKIP });
  // 非测试构建命令不误杀：即使输出里什么都没有。
  for (const argv of [['tsc', '--noEmit'], ['npm', 'run', 'build'], ['npm', 'run', 'loc'], ['node', 'scripts/loc.ts'], ['git', 'status']]) {
    assert.equal(parseTestAssertionInvariant(argv, ''), null, argv.join(' '));
    assert.equal(isTestCommand(argv), false, argv.join(' '));
  }
  // 经 npm 触发的测试仍按输出判定：零用例照样拦截。
  assert.deepEqual(parseTestAssertionInvariant(['npm', 'test'], 'ℹ tests 0\nℹ pass 0\n'), { run: 0, skipped: 0, fail: INVARIANT_ZERO });
  assert.equal(isTestCommand(['node', '--test-reporter=tap', '--test', 'tests/']), true);
  assert.equal(isTestCommand(['C:\\tools\\node.exe', '--test', 'a.test.ts']), true);
  assert.equal(isTestCommand(['python3.12', '-m', 'pytest']), true);
  assert.equal(isTestCommand(['node', 'dist/cli.js', '--test-mode']), false);
  // 只有 node 自身选项里的 --test 才算：脚本参数 `--test` 不是测试命令，选项值（--require tsx）不是脚本。
  assert.equal(isTestCommand(['node', 'scripts/smoke.js', '--test']), false);
  assert.equal(isTestCommand(['node', 'smoke.js', '--test']), false);
  assert.equal(isTestCommand(['node', '--require', 'tsx', '--test', 'a.test.ts']), true);
  assert.equal(isTestCommand(['node', '--test']), true);
});

test('verifyPatchResponse normalizes runner receipts and fails closed on transport errors', () => {
  assert.deepEqual(
    verifyPatchResponse({ code: 0, stdout: JSON.stringify({ ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true, assertions_run: 3, assertions_skipped: 0 }), stderr: '' }),
    { ok: true, exit_code: 0, summary: 'verify_patch: ok', assertions_run: 3, assertions_skipped: 0, verifier_cleaned: true },
  );
  assert.deepEqual(
    verifyPatchResponse({ code: 0, stdout: JSON.stringify({ ok: false, exit_code: 1, summary: 'scope_violation: src/other.ts', code: 'scope_violation', outside: ['src/other.ts'], allowed_files: ['src/ok.ts'], verifier_cleaned: true }), stderr: '' }),
    { ok: false, exit_code: 1, summary: 'scope_violation: src/other.ts', verifier_cleaned: true, code: 'scope_violation', outside: ['src/other.ts'], allowed_files: ['src/ok.ts'] },
  );
  assert.deepEqual(
    verifyPatchResponse({ code: 0, stdout: JSON.stringify({ ok: false, exit_code: 0, summary: INVARIANT_ZERO, assertions_run: 0, assertions_skipped: 0, command: ['node', '--test'], verifier_cleaned: false }), stderr: '' }),
    { ok: false, exit_code: 0, summary: INVARIANT_ZERO, assertions_run: 0, assertions_skipped: 0, verifier_cleaned: false, command: ['node', '--test'] },
  );
  for (const run of [{ code: 1, stdout: '', stderr: 'unknown op: verify-patch' }, { code: null, stdout: '', stderr: '', timedOut: true }, { code: 1, stdout: 'not json', stderr: '' }]) {
    const failed = verifyPatchResponse(run);
    assert.equal(failed.ok, false);
    assert.ok(failed.summary.startsWith('verify_patch: '), JSON.stringify(failed));
  }
});

test('replayVerifyPatch replays only the allowed patch into a detached clean room and always cleans up', async (t) => {
  const { repo, base, head } = makeRepo(t);
  fs.writeFileSync(path.join(repo, 'helper.js'), 'module.exports = 1;\n');
  const adapter = createAdapter(cfg(), { repoDir: repo });
  const verify = (headSha: string, allowedFiles: string[], commands: string[][]) => adapter.verifyPatch!('local', repo, base, headSha, allowedFiles, commands) as Promise<VerifyPatchDetail | null>;

  // 净室：实现工作树里的未跟踪 helper.js 不会泄漏进裁判工作树，重放后的内容是 head 版本。
  const clean = await verify(head, ['src'], [guard([
    [`fs.statSync('.git').isFile()`, 'verifier must be a linked worktree'],
    [outsideRepo(repo), 'verifier must live outside the source worktree'],
    [`${read('src/ok.ts')} === 'export const v = 2;\\n'`, 'allowed patch must be replayed'],
    [`!${exists('helper.js')}`, 'untracked impl-worktree junk must not leak into the clean room'],
  ])]);
  assert.deepEqual(clean, { ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true });
  assert.equal(worktreeCount(repo), 1, 'temporary verifier worktree must be unregistered');

  // 越界：先查全量变更（helper.js 被 add -A 一并提交，同样越界），不建裁判工作树、不跑命令。
  fs.appendFileSync(path.join(repo, 'README.md'), 'more\n');
  fs.writeFileSync(path.join(repo, 'src', 'other.ts'), 'export const other = 1;\n');
  const wide = commitAll(repo, 'wide');
  const scope = await verify(wide, ['src/ok.ts'], [guard([['false', 'must not run']])]);
  assert.equal(scope?.code, 'scope_violation');
  assert.deepEqual(scope?.outside, ['README.md', 'helper.js', 'src/other.ts']);
  assert.deepEqual(scope?.allowed_files, ['src/ok.ts']);
  assert.equal(scope?.verifier_cleaned, true, 'nothing was created, so nothing is left behind');
  assert.equal(worktreeCount(repo), 1);

  // 空白名单等价于不限制：整段补丁重放；白名单内的删除同样重放。
  const unrestricted = await verify(wide, [], [guard([[`${read('README.md')} === 'base\\nmore\\n'`, 'unrestricted replay carries every change']])]);
  assert.equal(unrestricted?.ok, true);
  fs.rmSync(path.join(repo, 'src', 'ok.ts'));
  const deleted = commitAll(repo, 'delete');
  const gone = await verify(deleted, [], [guard([[`!${exists('src/ok.ts')}`, 'deleted file must be gone in the clean room'], [exists('helper.js'), 'other changes still replay']])]);
  assert.equal(gone?.ok, true, gone?.summary);
  assert.equal(worktreeCount(repo), 1);
  assert.deepEqual(git(repo, ['status', '--porcelain']), '');
});

test('replayVerifyPatch intercepts exit(0) zero-test fake green, skipped tests, and failing commands', async (t) => {
  const { repo, base, head } = makeRepo(t);
  fs.mkdirSync(path.join(repo, 'tests'));
  fs.writeFileSync(path.join(repo, 'tests', 'skip.test.ts'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('passing', () => { assert.equal(1, 1); });\ntest('conditional', { skip: 'posix only' }, () => {});\n");
  const skipped = commitAll(repo, 'skip');
  const adapter = createAdapter(cfg(), { repoDir: repo });
  const verify = (headSha: string, commands: string[][]) => adapter.verifyPatch!('local', repo, base, headSha, ['src', 'tests'], commands) as Promise<VerifyPatchDetail | null>;

  // 真实样本一：在 node --test 进程内 spawn 的 `node --test` 继承 NODE_TEST_CONTEXT，被 Node 判为递归调用而静默跳过（exit 0、无汇总）。
  if (process.env.NODE_TEST_CONTEXT) {
    const silent = await verify(head, [[process.execPath, '--test', 'none*.test.ts']]);
    assert.equal(silent?.ok, false);
    assert.equal(silent?.summary, INVARIANT_SILENT);
    assert.equal(silent?.verifier_cleaned, true);
  }
  // 真实样本二：生产环境下 `node --test` 零文件匹配——exit 0 且 ℹ tests 0 —— 假绿被不变量拦下。
  const zero = await outsideTestContext(() => verify(head, [[process.execPath, '--test', 'none*.test.ts']]));
  assert.equal(zero?.ok, false);
  assert.equal(zero?.exit_code, 0);
  assert.equal(zero?.summary, INVARIANT_ZERO);
  assert.equal(zero?.assertions_run, 0);
  assert.equal(zero?.assertions_skipped, 0);
  assert.deepEqual(zero?.command, [process.execPath, '--test', 'none*.test.ts']);
  assert.equal(zero?.verifier_cleaned, true);

  // 真实 skip：ℹ tests 2 / skipped 1 —— 仅执行 1 条，skip 视作未执行证据。
  const partial = await outsideTestContext(() => verify(skipped, [[process.execPath, '--test', 'tests/*.test.ts']]));
  assert.equal(partial?.ok, false);
  assert.equal(partial?.summary, INVARIANT_SKIP);
  assert.deepEqual([partial?.assertions_run, partial?.assertions_skipped], [1, 1]);

  // 非测试命令不受影响；失败命令带回原始 argv 与尾部输出。
  const failing = await verify(head, [[process.execPath, '-e', 'process.exit(0)'], [process.execPath, '-e', "console.error('boom detail'); process.exit(2)"]]);
  assert.equal(failing?.ok, false);
  assert.equal(failing?.exit_code, 2);
  assert.deepEqual(failing?.command, [process.execPath, '-e', "console.error('boom detail'); process.exit(2)"]);
  assert.match(failing?.summary ?? '', /boom detail/);
  const built = await verify(head, [[process.execPath, '-e', "require('node:fs').statSync('src/ok.ts')"]]);
  assert.deepEqual(built, { ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true });
  assert.equal(worktreeCount(repo), 1);
  assert.deepEqual(git(repo, ['status', '--porcelain']), '');
});

test('replayVerifyPatch surfaces infra failures without leaving a clean room behind', async (t) => {
  const { repo, base, head } = makeRepo(t);
  const noDeps = { linkDeps: async () => assert.fail('deps must not link') };
  const missing = await replayVerifyPatch({ ...noDeps, git: async () => ({ code: 128, stdout: '', stderr: 'fatal: bad revision' }) }, repo, base, 'f'.repeat(40), ['src'], []);
  assert.equal(missing.summary, 'verify_patch: diff_read_failed: fatal: bad revision');
  assert.equal(missing.verifier_cleaned, true);
  // 模拟 git 传输：按子命令应答并记录调用序列。
  const calls: string[][] = [];
  const blank: VerifyGitPort['git'] = async (_cwd, args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; };
  const noCommon = await replayVerifyPatch({ ...noDeps, git: blank }, repo, base, head, ['src'], []);
  assert.equal(noCommon.summary, 'verify_patch: git_common_dir_failed');
  assert.equal(noCommon.verifier_cleaned, true);
  assert.deepEqual(calls.map((args) => args.slice(0, 2)), [['diff', '--no-renames'], ['rev-parse', '--path-format=absolute']]);
  calls.length = 0;
  const refusing: VerifyGitPort['git'] = async (_cwd, args) => {
    calls.push(args);
    if (args[0] === 'worktree') return { code: 1, stdout: '', stderr: 'cannot create worktree' };
    return { code: 0, stdout: args.includes('--git-common-dir') ? path.join(repo, '.git') : '', stderr: '' };
  };
  const refused = await replayVerifyPatch({ ...noDeps, git: refusing }, repo, base, head, ['src'], []);
  assert.equal(refused.summary, 'verify_patch: worktree_add_failed: cannot create worktree');
  assert.equal(refused.verifier_cleaned, true);
  assert.equal(calls.some((args) => args.includes('remove')), false, 'nothing registered, so no remove call');
  assert.equal(worktreeCount(repo), 1);
});

test('pre-review gate runs local verify commands through the clean room and records assertion counts', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-vg-')));
  const { repo, base, head } = buildRepo(dir);
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  t.after(() => { store.db.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const adapter = createAdapter(cfg(), { repoDir: repo });
  adapter.start = async (req) => ({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' });
  const engine = new HufuEngine(store, adapter, { project: 'p', families: FAMILIES, workflow: SINGLE });
  const spec = { worktree: repo, base_sha: base, head_sha: head, allowed_files: ['src'] };

  const zeroCmd = [process.execPath, '--test', 'none*.test.ts'];
  store.putTicket(ticket({ id: 'zero', ...spec, verify_commands: [zeroCmd] }));
  assert.deepEqual(await outsideTestContext(() => engine.beginReviews('zero')), { ok: false, reason: 'verify_failed' });
  const zero = store.getTicket('zero')!;
  assert.equal(zero.state, 'queued');
  const feedback = `verify_failed: ${JSON.stringify(redactCommandArgv(zeroCmd))} :: `;
  assert.ok((JSON.parse(zero.pending_input_json) as string[]).some((line) => line.startsWith(feedback) && line.includes('executed 0 tests')), zero.pending_input_json);
  const traced = store.why('zero').find((e) => e.event_type === 'verify_failed')!;
  assert.equal((JSON.parse(traced.payload_json) as { assertions_run: number }).assertions_run, 0);

  store.putTicket(ticket({ id: 'scope', ...spec, allowed_files: ['README.md'], verify_commands: [[process.execPath, '-e', 'process.exit(0)']] }));
  assert.deepEqual(await engine.beginReviews('scope'), { ok: false, reason: 'scope_violation' });

  store.putTicket(ticket({ id: 'pass', ...spec, verify_commands: [[process.execPath, '-e', 'process.exit(0)']] }));
  assert.equal((await engine.beginReviews('pass')).ok, true);
  assert.equal(store.getTicket('pass')!.state, 'reviewing');
  assert.equal(worktreeCount(repo), 1);
});

test('dual snapshots are stable across recomputation and sensitive to real changes', (t) => {
  const dir = tmp(t), repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  commitAll(repo, 'base');
  const snap = computeGitSnapshot(repo);
  assert.equal(snap.mode, 'git');
  assert.match(snap.digest, /^[0-9a-f]{40}$/);
  assert.equal(snap.file_count, 2);
  assert.deepEqual(computeGitSnapshot(repo), snap, 'recomputation is stable');
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 2;\n');
  const dirty = computeGitSnapshot(repo);
  assert.notEqual(dirty.digest, snap.digest, 'uncommitted edits must move the git digest');
  commitAll(repo, 'edit');
  const committed = computeGitSnapshot(repo);
  assert.notEqual(committed.digest, dirty.digest, 'committing the same edit must move the git digest again');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'x\n');
  assert.notEqual(computeGitSnapshot(repo).digest, committed.digest, 'untracked files must move the git digest');
  fs.rmSync(path.join(repo, 'untracked.txt'));
  assert.equal(computeGitSnapshot(repo).digest, committed.digest);
  assert.throws(() => computeGitSnapshot(path.join(dir, 'nowhere')), /computeGitSnapshot/);

  const box = path.join(dir, 'box');
  fs.mkdirSync(path.join(box, 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(box, '.git'), { recursive: true });
  fs.mkdirSync(path.join(box, '.hidden'), { recursive: true });
  fs.writeFileSync(path.join(box, 'pkg', 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(box, 'readme.md'), 'hello\n');
  fs.writeFileSync(path.join(box, '.hidden', 'secret.txt'), 'ignored\n');
  fs.writeFileSync(path.join(box, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const folder = computeFolderMerkleSnapshot(box);
  assert.equal(folder.mode, 'folder');
  assert.match(folder.digest, /^[0-9a-f]{40}$/);
  assert.equal(folder.file_count, 2);
  assert.equal('read_only' in folder, false);
  assert.deepEqual(computeFolderMerkleSnapshot(box), folder, 'recomputation is stable');
  fs.writeFileSync(path.join(box, '.hidden', 'another.txt'), 'x\n');
  assert.deepEqual(computeFolderMerkleSnapshot(box), folder, 'hidden entries never affect the digest');
  const twin = path.join(dir, 'twin');
  fs.mkdirSync(path.join(twin, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(twin, 'readme.md'), 'hello\n');
  fs.writeFileSync(path.join(twin, 'pkg', 'index.js'), 'module.exports = 1;\n');
  assert.equal(computeFolderMerkleSnapshot(twin).digest, folder.digest, 'digest depends on content and canonical paths, not creation order or mtimes');
  fs.writeFileSync(path.join(box, 'pkg', 'index.js'), 'module.exports = 2;\n');
  assert.notEqual(computeFolderMerkleSnapshot(box).digest, folder.digest, 'content change must move the digest');
  fs.writeFileSync(path.join(box, 'pkg', 'index.js'), 'module.exports = 1;\n');
  fs.renameSync(path.join(box, 'pkg', 'index.js'), path.join(box, 'pkg', 'renamed.js'));
  assert.notEqual(computeFolderMerkleSnapshot(box).digest, folder.digest, 'renaming a file must move the digest');
  fs.renameSync(path.join(box, 'pkg', 'renamed.js'), path.join(box, 'pkg', 'index.js'));
  assert.deepEqual(computeFolderMerkleSnapshot(box, { readOnly: true }), { ...folder, read_only: true }, 'allowed_files: [] callers stamp read_only without touching the digest');
  assert.deepEqual(computeFolderMerkleSnapshot(box, { readOnly: false }), folder);
  assert.throws(() => computeFolderMerkleSnapshot(path.join(dir, 'nowhere')), /ENOENT|no such file/i);
});
