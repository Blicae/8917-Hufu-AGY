import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createAdapter } from '../src/adapter.ts';
import { HufuEngine } from '../src/engine.ts';
import { redactCommandArgv } from '../src/env.ts';
import { isAlive } from '../src/remote-worker.ts';
import { computeFolderMerkleSnapshot, computeGitSnapshot } from './snapshot-provider-fixture.ts';
import { HufuStore } from '../src/store.ts';
import { setTimeout as delay } from 'node:timers/promises';
import type { HufuConfig, TicketRecord, WorkflowConfig } from '../src/types.ts';
import { isTestCommand, parseTestAssertionInvariant, parseTestRunnerCounts, replayVerifyPatch, resolveVerifyBin, runVerifyCommand, verifyPatchBudgetMs, verifyPatchDiffArgs, verifyPatchResponse, type VerifyBudget, type VerifyPatchCall, type VerifyPatchDetail, type VerifyGitPort } from '../src/verify-gate.ts';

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
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-vg-')));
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
const outsideRepo = (repo: string) => `!fs.realpathSync.native('.').toLowerCase().startsWith(${JSON.stringify(repo.toLowerCase())})`;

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

test('test summaries strip ANSI, ignore prose and aggregate every suite without hiding a zero-run segment', () => {
  assert.equal(parseTestRunnerCounts('Tests for auth\n'), null);
  assert.deepEqual(parseTestAssertionInvariant(['npm', 'test'], 'Tests for auth\n'), { run: 0, skipped: 0, fail: INVARIANT_SILENT });
  assert.deepEqual(parseTestRunnerCounts('\x1b[32mTests  2 passed (2)\x1b[0m\n'), { run: 2, skipped: 0 });

  const node = 'ℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ skipped 0\nℹ todo 0\nℹ tests 0\nℹ pass 0\nℹ fail 0\nℹ skipped 0\nℹ todo 0\n';
  assert.deepEqual(parseTestRunnerCounts(node), { run: 2, skipped: 0 });
  assert.deepEqual(parseTestAssertionInvariant(['node', '--test'], node), { run: 2, skipped: 0, fail: INVARIANT_ZERO });
  const pytest = '2 passed in 0.01s\nno tests ran in 0.00s\n';
  assert.deepEqual(parseTestRunnerCounts(pytest), { run: 2, skipped: 0 });
  assert.equal(parseTestAssertionInvariant(['pytest'], pytest)?.fail, INVARIANT_ZERO);
  const vitest = 'Tests  2 passed (2)\nTests  3 passed | 1 skipped (4)\n';
  assert.deepEqual(parseTestRunnerCounts(vitest), { run: 5, skipped: 1 });
  const jest = 'Tests: 2 passed, 2 total\nTests: 1 failed, 3 passed, 4 total\n';
  assert.deepEqual(parseTestRunnerCounts(jest), { run: 6, skipped: 0 });
  const zeroTail = 'Tests  2 passed (2)\nTests  0 passed (0)\n';
  assert.deepEqual(parseTestAssertionInvariant(['vitest', 'run'], zeroTail), { run: 2, skipped: 0, fail: INVARIANT_ZERO });
});

test('assertion invariant recognizes common test entries and judges by the tests that actually executed', () => {
  // 真实样本（Node 24.18）：仅含 todo 的套件无论成败退出码恒为 0，ℹ pass 0 / ℹ todo 3 —— 没有任何用例真正执行过。
  const NODE_TODO_SAMPLE = ['✔ todo-pass (0.175ms) # TODO', '✖ todo-fail (0.13ms) # TODO', '✔ todo-call (0.1369ms) # TODO', 'ℹ tests 3', 'ℹ suites 0', 'ℹ pass 0', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 3', 'ℹ duration_ms 206.7586', ''].join('\n');
  // 真实样本：1 条通过 + 1 条 skip + 3 条 todo（其中一条断言失败）→ 实际执行 1 条。
  const NODE_MIX_SAMPLE = ['✔ pass (0.9747ms)', '﹣ skipme (0.255ms) # why', '✔ todo-pass (0.175ms) # TODO', '✖ todo-fail (0.1ms) # TODO', '✔ todo-call (0.1369ms) # TODO', 'ℹ tests 5', 'ℹ suites 0', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 1', 'ℹ todo 3', 'ℹ duration_ms 233.9344', ''].join('\n');
  assert.deepEqual(parseTestRunnerCounts(NODE_TODO_SAMPLE), { run: 0, skipped: 0 });
  assert.deepEqual(parseTestAssertionInvariant(['node', '--test', 'todo.test.ts'], NODE_TODO_SAMPLE), { run: 0, skipped: 0, fail: INVARIANT_ZERO });
  assert.deepEqual(parseTestAssertionInvariant(['node', '--test', 'mix.test.ts'], NODE_MIX_SAMPLE), { run: 1, skipped: 1, fail: INVARIANT_SKIP });
  assert.deepEqual(parseTestAssertionInvariant(['node', '--test', 'a.test.ts'], 'ℹ tests 5\nℹ pass 4\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 1\n'), { run: 4, skipped: 0, fail: null });
  // jest / vitest 的 todo 同样未执行：`Tests: 1 todo, 4 passed, 5 total` 只算 4 条。
  assert.deepEqual(parseTestRunnerCounts('Tests: 1 todo, 4 passed, 5 total\n'), { run: 4, skipped: 0 });

  // 票据常用入口 `npm test`：exit 0 却没有任何测试汇总（test 脚本只是 echo）即零执行，不得放行。
  const silent = 'exit 0, nothing ran\n';
  for (const argv of [
    ['npm', 'test'], ['npm.cmd', 'test'], ['npm', 't'], ['npm', 'run', 'test'], ['npm', 'run', 'test:unit'], ['npm', '--silent', 'test'], ['npm', '--prefix', './web', 'test'],
    ['npm', 'test', '--', '--grep', 'login'], ['pnpm', 'test'], ['pnpm', 'run', 'test'], ['yarn', 'test'], ['yarn', 'run', 'test'],
    ['npx', 'jest'], ['npx.cmd', '--yes', 'vitest', 'run'], ['pnpm', 'dlx', 'mocha', 'spec/'], ['npm', 'exec', '--', 'playwright', 'test'], ['yarn', 'ava'],
    ['mocha', 'spec/'], ['playwright', 'test'], ['ava'], ['python', '-m', 'unittest'], ['python3.12', '-m', 'unittest', 'discover'],
  ]) {
    assert.equal(isTestCommand(argv), true, argv.join(' '));
    assert.deepEqual(parseTestAssertionInvariant(argv, silent), { run: 0, skipped: 0, fail: INVARIANT_SILENT }, argv.join(' '));
  }
  // 非测试入口不误杀：装包、构建、lint、装浏览器等即使 exit 0 且无汇总也放行。
  for (const argv of [
    ['npm', 'install'], ['npm', 'ci'], ['npm', 'install', 'jest'], ['npm', 'run', 'build'], ['npm', 'run', 'lint'], ['npm', '--prefix', './web', 'run', 'build'], ['npm', 'publish'],
    ['pnpm', 'add', 'vitest'], ['pnpm', 'run', 'build'], ['yarn', 'build'], ['npx', 'playwright', 'install'], ['npx', 'tsc', '--noEmit'], ['npm', 'exec', '--', 'tsc'],
    ['playwright', 'install'], ['playwright', 'codegen'], ['python', '-m', 'pip', 'install', 'pytest'], ['bun', 'test'], ['deno', 'test'],
  ]) {
    assert.equal(isTestCommand(argv), false, argv.join(' '));
    assert.equal(parseTestAssertionInvariant(argv, silent), null, argv.join(' '));
  }

  // 真实样本（pytest 9.1）：-q 的终局行没有等号边框，正常通过不能被判成零执行。
  const PYTEST_Q_PASS = '...                                                               [100%]\n3 passed in 0.13s\n';
  const PYTEST_Q_MIX = '...sxX                                                                   [100%]\n3 passed, 1 skipped, 1 xfailed, 1 xpassed in 0.13s\n';
  assert.deepEqual(parseTestRunnerCounts(PYTEST_Q_PASS), { run: 3, skipped: 0 });
  assert.deepEqual(parseTestAssertionInvariant(['pytest', '-q'], PYTEST_Q_PASS), { run: 3, skipped: 0, fail: null });
  assert.deepEqual(parseTestAssertionInvariant(['pytest', '-q'], PYTEST_Q_MIX), { run: 5, skipped: 1, fail: INVARIANT_SKIP });
  assert.deepEqual(parseTestAssertionInvariant(['pytest', '-q', '-rs'], '...sxX   [100%]\n=========================== short test summary info ===========================\nSKIPPED [1] test_sample.py:7: posix only\n3 passed, 1 skipped, 1 xfailed, 1 xpassed in 0.10s\n'), { run: 5, skipped: 1, fail: INVARIANT_SKIP });
  assert.deepEqual(parseTestAssertionInvariant(['pytest', '-q'], 'no tests ran in 0.00s\n'), { run: 0, skipped: 0, fail: INVARIANT_ZERO });
  // -qq 连终局行都不打印：没有执行证据。
  assert.deepEqual(parseTestAssertionInvariant(['pytest', '-qq'], '...sxX   [100%]\n'), { run: 0, skipped: 0, fail: INVARIANT_SILENT });

  // 真实样本（Python 3.12 unittest）：`Ran N tests` 含 skip，实际执行数要减掉 skipped。
  const UNITTEST_SKIP = '----------------------------------------------------------------------\nRan 2 tests in 0.000s\n\nOK (skipped=1)\n';
  assert.deepEqual(parseTestRunnerCounts(UNITTEST_SKIP), { run: 1, skipped: 1 });
  assert.deepEqual(parseTestAssertionInvariant(['python', '-m', 'unittest', '-q'], UNITTEST_SKIP), { run: 1, skipped: 1, fail: INVARIANT_SKIP });
  assert.deepEqual(parseTestAssertionInvariant(['python', '-m', 'unittest'], 'Ran 2 tests in 0.001s\n\nOK\n'), { run: 2, skipped: 0, fail: null });
  assert.deepEqual(parseTestAssertionInvariant(['python', '-m', 'unittest'], 'Ran 2 tests in 0.001s\n\nFAILED (failures=1)\n'), { run: 2, skipped: 0, fail: null });
  assert.deepEqual(parseTestAssertionInvariant(['python', '-m', 'unittest'], 'Ran 0 tests in 0.000s\n\nNO TESTS RAN\n'), { run: 0, skipped: 0, fail: INVARIANT_ZERO });

  // npm test 常见的下游运行器：mocha / playwright / ava 的汇总行同样按实际执行数判定。
  const MOCHA_MIX = '  Array\n    #indexOf()\n      ✓ should return -1 when the value is not present\n\n\n  2 passing (9ms)\n  1 pending\n';
  assert.deepEqual(parseTestRunnerCounts(MOCHA_MIX), { run: 2, skipped: 1 });
  assert.deepEqual(parseTestAssertionInvariant(['npm', 'test'], MOCHA_MIX), { run: 2, skipped: 1, fail: INVARIANT_SKIP });
  assert.deepEqual(parseTestAssertionInvariant(['npm', 'test'], '  3 passing (12ms)\n'), { run: 3, skipped: 0, fail: null });
  assert.deepEqual(parseTestAssertionInvariant(['npm', 'test'], '  2 pending\n  0 passing (1ms)\n'), { run: 0, skipped: 2, fail: INVARIANT_ZERO });
  assert.deepEqual(parseTestAssertionInvariant(['npx', 'playwright', 'test'], '  11 passed (2.0m)\n  1 flaky\n  1 skipped\n'), { run: 11, skipped: 1, fail: INVARIANT_SKIP });
  assert.deepEqual(parseTestAssertionInvariant(['npx', 'playwright', 'test'], '  11 passed (2.0m)\n  1 flaky\n'), { run: 11, skipped: 0, fail: null });
  assert.deepEqual(parseTestAssertionInvariant(['yarn', 'ava'], '  12 tests passed\n'), { run: 12, skipped: 0, fail: null });
  // 终局行之外的普通日志（`1 failed, 1 passed in 0.11s` 属 pytest；`Compiled in 1.5s` 不是汇总）不能冒充汇总。
  assert.deepEqual(parseTestAssertionInvariant(['npm', 'test'], 'Compiled in 1.5s\n      Tests  10 passed (10)\n'), { run: 10, skipped: 0, fail: null });
  assert.deepEqual(parseTestAssertionInvariant(['npm', 'test'], 'Compiled in 1.5s\n'), { run: 0, skipped: 0, fail: INVARIANT_SILENT });
});

test('resolveVerifyBin resolves Windows relative shims against the verify cwd', async (t) => {
  if (process.platform !== 'win32') { t.skip('Windows shim behavior'); return; }
  const dir = tmp(t), entry = path.join(dir, 'node_modules', 'typescript', 'lib', 'tsc.js'), shim = path.join(dir, 'node_modules', '.bin', 'tsc.cmd');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  fs.writeFileSync(entry, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  fs.writeFileSync(shim, '@ECHO off\r\nSET "dp0=%~dp0"\r\nSET "ENTRY=%dp0%\\..\\typescript\\lib\\tsc.js"\r\n"%_prog%" "%ENTRY%" %*\r\n');
  for (const bin of ['./node_modules/.bin/tsc', 'node_modules/.bin/tsc']) {
    assert.deepEqual(resolveVerifyBin(bin, ['--noEmit'], dir), { bin: process.execPath, args: [entry, '--noEmit'] });
  }
  const run = await runVerifyCommand(dir, ['./node_modules/.bin/tsc', '--noEmit']);
  assert.equal(run.ok, true, run.ok ? '' : run.output);
  if (run.ok) assert.deepEqual(JSON.parse(run.output), ['--noEmit']);
});

test('runVerifyCommand disables inherited color overrides', async () => {
  const saved = { FORCE_COLOR: process.env.FORCE_COLOR, CLICOLOR_FORCE: process.env.CLICOLOR_FORCE, NO_COLOR: process.env.NO_COLOR };
  process.env.FORCE_COLOR = '1';
  process.env.CLICOLOR_FORCE = '1';
  delete process.env.NO_COLOR;
  try {
    const hit = await runVerifyCommand(process.cwd(), [process.execPath, '-e', "if (process.env.NO_COLOR !== '1' || process.env.FORCE_COLOR || process.env.CLICOLOR_FORCE) process.exit(9)"]);
    assert.equal(hit.ok, true, hit.ok ? '' : hit.output);
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test('runVerifyCommand reaps descendants on timeout and output overflow', async (t) => {
  const dir = tmp(t);
  const fixture = [
    "const fs = require('node:fs'), { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { shell: false, windowsHide: true, detached: process.platform === 'win32', stdio: 'inherit' });",
    "fs.writeFileSync('child.pid', String(child.pid));",
    "if (process.argv[1] === 'overflow') console.log('x'.repeat(1024 * 1024 + 1));",
    "setInterval(() => {}, 1000);",
  ].join('\n');
  for (const mode of ['timeout', 'overflow']) {
    const hit = await runVerifyCommand(dir, [process.execPath, '-e', fixture, mode], mode === 'timeout' ? 1500 : 10_000);
    const pid = Number(fs.readFileSync(path.join(dir, 'child.pid'), 'utf8'));
    try {
      assert.equal(hit.ok, false);
      assert.match(hit.output.slice(-200), mode === 'timeout' ? /verify command timed out/ : /maxBuffer exceeded/);
      for (let i = 0; i < 10 && isAlive(pid); i++) await delay(50);
      assert.equal(isAlive(pid), false, mode + ' left a verifier descendant running');
    } finally {
      if (isAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    }
  }
});

test('verifyPatch replays a literal bracketed path into the clean room', async (t) => {
  const { repo, head: base } = makeRepo(t);
  const rel = 'src/[id].ts';
  fs.writeFileSync(path.join(repo, rel), 'literal patch\n');
  const head = commitAll(repo, 'add literal path');
  assert.deepEqual(verifyPatchDiffArgs(base, head, 'patch.diff', [rel], [rel]).slice(0, 2), ['--literal-pathspecs', 'diff']);
  const adapter = createAdapter(cfg(), { repoDir: repo });
  const detail = await adapter.verifyPatch!('local', repo, base, head, [rel], [guard([[`${read(rel)}.replace(/\\r\\n/g, '\\n') === "literal patch\\n"`, 'missing bracketed path']])]);
  assert.equal(detail?.ok, true, JSON.stringify(detail));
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
    [`${read('src/ok.ts')}.replace(/\\r\\n/g, '\\n') === 'export const v = 2;\\n'`, 'allowed patch must be replayed'],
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
  const unrestricted = await verify(wide, [], [guard([[`${read('README.md')}.replace(/\\r\\n/g, '\\n') === 'base\\nmore\\n'`, 'unrestricted replay carries every change']])]);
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
  // 模拟 git 传输：按子命令应答并记录调用序列。空命令只判范围（见下一个用例），带上命令才会走到建裁判工作树。
  const noop = [[process.execPath, '-e', 'process.exit(0)']];
  const calls: string[][] = [];
  const blank: VerifyGitPort['git'] = async (_cwd, args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; };
  const noCommon = await replayVerifyPatch({ ...noDeps, git: blank }, repo, base, head, ['src'], noop);
  assert.equal(noCommon.summary, 'verify_patch: git_common_dir_failed');
  assert.equal(noCommon.verifier_cleaned, true);
  assert.deepEqual(calls.map((args) => args.slice(0, 2)), [['diff', '--no-renames'], ['rev-parse', '--path-format=absolute']]);
  calls.length = 0;
  const refusing: VerifyGitPort['git'] = async (_cwd, args) => {
    calls.push(args);
    if (args[0] === 'worktree') return { code: 1, stdout: '', stderr: 'cannot create worktree' };
    return { code: 0, stdout: args.includes('--git-common-dir') ? path.join(repo, '.git') : '', stderr: '' };
  };
  const refused = await replayVerifyPatch({ ...noDeps, git: refusing }, repo, base, head, ['src'], noop);
  assert.equal(refused.summary, 'verify_patch: worktree_add_failed: cannot create worktree');
  assert.equal(refused.verifier_cleaned, true);
  assert.equal(calls.some((args) => args.includes('remove')), false, 'nothing registered, so no remove call');
  assert.equal(worktreeCount(repo), 1);
});

test('replayVerifyPatch stops at the engine budget, checks scope only when no command is configured, and never calls a registered clean room cleaned', async (t) => {
  const { repo, base, head } = makeRepo(t);
  const adapter = createAdapter(cfg(), { repoDir: repo });
  const verify = (commands: string[][], opts?: VerifyBudget) => (adapter.verifyPatch as VerifyPatchCall)('local', repo, base, head, ['src'], commands, opts) as Promise<VerifyPatchDetail | null>;
  // 预算口径：无 deadline 取 op 上限；有 deadline 绝不超过剩余部分。
  assert.equal(verifyPatchBudgetMs(undefined), 1_100_000);
  assert.equal(verifyPatchBudgetMs(1000 + 500, 1000), 500);
  assert.equal(verifyPatchBudgetMs(999, 1000), -1);

  // 空命令 = 只判范围：不建裁判工作树、不跑任何东西。
  assert.deepEqual(await verify([]), { ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true });
  assert.deepEqual(await verify([], { timeoutMs: 1 }), { ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true });
  assert.equal(worktreeCount(repo), 1);

  // 预算内跑不完的命令：按预算耗尽收口（引擎截止时间，不归咎票据），后续命令不再执行，裁判工作树照常清理。
  const cut = await verify([[process.execPath, '-e', 'setTimeout(() => {}, 30_000)'], [process.execPath, '-e', 'process.exit(0)']], { timeoutMs: 6000 });
  assert.equal(cut?.ok, false);
  assert.equal(cut?.budget_exhausted, true, JSON.stringify(cut));
  assert.equal(cut?.verifier_cleaned, true, JSON.stringify(cut));
  assert.equal(worktreeCount(repo), 1);
  // 被时限掐断的命令带回 timedOut，区别于真实的非零退出。
  const slow = await runVerifyCommand(repo, [process.execPath, '-e', 'setTimeout(() => {}, 5000)'], 300);
  assert.equal(slow.ok, false);
  assert.equal(slow.ok === false && slow.timedOut, true, 'budget-limited timeouts are distinguishable from real failures');
  const failed = await runVerifyCommand(repo, [process.execPath, '-e', 'process.exit(2)'], 5000);
  assert.equal(failed.ok === false && failed.timedOut, undefined);

  // git worktree remove 失败后目录虽被兜底删除，Git 登记仍在：不算清理干净。
  const realGit = (cwd: string, args: string[]): { code: number; stdout: string; stderr: string } => {
    try {
      return { code: 0, stdout: execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }), stderr: '' };
    } catch (e) {
      const err = e as { status?: number | null; stdout?: string; stderr?: string };
      return { code: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
    }
  };
  const noop = [[process.execPath, '-e', 'process.exit(0)']];
  const refusingRemove: VerifyGitPort = { git: async (cwd, args) => (args[0] === 'worktree' && args[1] === 'remove' ? { code: 1, stdout: '', stderr: 'simulated remove failure' } : realGit(cwd, args)), linkDeps: async () => {} };
  const stale = await replayVerifyPatch(refusingRemove, repo, base, head, ['src'], noop);
  assert.equal(stale?.ok, true);
  assert.equal(stale?.verifier_cleaned, false, 'a leftover worktree registration is not a cleaned clean room');
  assert.match(git(repo, ['worktree', 'list', '--porcelain']), /hufu-verify-/);
  git(repo, ['worktree', 'prune']);
  assert.equal(worktreeCount(repo), 1);
  // 登记列表读不到：无法证明已移除，同样按未清理处理（目录本身确实已删）。
  const blindList: VerifyGitPort = { git: async (cwd, args) => (args[0] === 'worktree' && args[1] === 'list' ? { code: 128, stdout: '', stderr: 'simulated list failure' } : realGit(cwd, args)), linkDeps: async () => {} };
  const unproven = await replayVerifyPatch(blindList, repo, base, head, ['src'], noop);
  assert.equal(unproven?.ok, true);
  assert.equal(unproven?.verifier_cleaned, false);
  assert.equal(worktreeCount(repo), 1);
  assert.deepEqual(git(repo, ['status', '--porcelain']), '');
});

test('pre-review gate runs local verify commands through the clean room and records assertion counts', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-vg-')));
  const { repo, base, head } = buildRepo(dir);
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  const oldCapsules = process.env.HUFU_CAPSULES_DIR;
  process.env.HUFU_CAPSULES_DIR = path.join(dir, 'capsules');
  t.after(() => {
    if (oldCapsules === undefined) delete process.env.HUFU_CAPSULES_DIR; else process.env.HUFU_CAPSULES_DIR = oldCapsules;
    store.db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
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

  for (const ok of [true, false]) {
    const id = 'leftover-' + ok;
    const worktree = path.join(dir, id);
    git(repo, ['worktree', 'add', '--detach', worktree, head]);
    adapter.verifyPatch = async () => ({ ok, exit_code: ok ? 0 : 1, summary: 'Error: ENOENT opening fixture', verifier_cleaned: false });
    store.putTicket(ticket({ id, ...spec, worktree, verify_commands: [[process.execPath, '-e', 'process.exit(0)']] }));
    assert.deepEqual(await engine.beginReviews(id), { ok: false, reason: 'verify_failed' });
    assert.equal(store.getTicket(id)!.state, 'waiting_human');
    assert.ok(store.why(id).some((event) => event.event_type === 'verify_infra'));
  }
});

test('tracker GC requires matching merge evidence when the reviewed SHA was rewritten', async (t) => {
  const { dir, repo, base, head } = makeRepo(t);
  const wt = path.join(dir, 'ticket-wt'), branch = 'ticket/rebased';
  git(repo, ['worktree', 'add', '-b', branch, wt, head]);
  git(repo, ['reset', '--hard', base]);
  fs.writeFileSync(path.join(repo, 'README.md'), 'changed upstream\n');
  commitAll(repo, 'advance main');
  git(repo, ['cherry-pick', head]);
  const tip = git(repo, ['rev-parse', 'HEAD']);
  assert.notEqual(tip, head);
  const store = new HufuStore(':memory:');
  t.after(() => store.db.close());
  const adapter = createAdapter(cfg(), { repoDir: repo });
  adapter.probeTracker = async () => ({
    schema_version: 1, project: 'p', iid: 1, url: '', state: 'merged', source_sha: tip, result_sha: tip, target_tip: tip,
    source_branch: branch, target_branch: 'main', ci_state: 'unknown', ci_head_sha: null,
  });
  const engine = new HufuEngine(store, adapter, { project: 'p', trackerKind: 'github', families: FAMILIES, workflow: SINGLE });
  const record = ticket({ worktree: wt, branch, state: 'merged', head_sha: head, reviewed_sha: head, base_sha: base, mr_iid: 1 });
  store.putTicket(record);
  assert.equal((await engine.gcWorktree(record.id)).reason, 'not_ancestor');
  assert.equal(fs.existsSync(wt), true);
  store.audit(record.id, 'reconcile_indirect_merge', 'MR !1 已在远端合入（rebase/squash）', null, { revision: record.revision, sha: tip, merged: true });
  assert.equal((await engine.gcWorktree(record.id)).reason, 'not_ancestor');
  store.audit(record.id, 'reconcile_indirect_merge', 'MR !1 已在远端合入（rebase/squash）', null, { revision: record.revision, sha: head, merged: true });
  assert.equal((await engine.gcWorktree(record.id)).state, 'done');
  assert.equal(fs.existsSync(wt), false);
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
  // 同一脏文件再次改内容：porcelain 状态行不变，摘要也必须跟着变；改回原内容则摘要复原。
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 3;\n');
  const dirtier = computeGitSnapshot(repo);
  assert.equal(git(repo, ['status', '--porcelain']), 'M src/a.ts');
  assert.notEqual(dirtier.digest, dirty.digest, 'changing the content of an already-dirty file must move the git digest');
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 2;\n');
  assert.equal(computeGitSnapshot(repo).digest, dirty.digest, 'restoring the content restores the digest');
  commitAll(repo, 'edit');
  const committed = computeGitSnapshot(repo);
  assert.notEqual(committed.digest, dirty.digest, 'committing the same edit must move the git digest again');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'x\n');
  const untracked = computeGitSnapshot(repo).digest;
  assert.notEqual(untracked, committed.digest, 'untracked files must move the git digest');
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'y\n');
  assert.notEqual(computeGitSnapshot(repo).digest, untracked, 'editing an untracked file must move the git digest');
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
