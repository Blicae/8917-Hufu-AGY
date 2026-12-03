import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAdapter, LocalRunnerAdapter, type RunnerExec } from '../src/adapter.ts';
import { HufuEngine } from '../src/engine.ts';
import { redactInlineDiff } from '../src/env.ts';
import { HufuStore } from '../src/store.ts';
import { loadConfig, type DispatchObservation, type DispatchRequest, type HufuConfig, type RunnerAdapter } from '../src/types.ts';
import { REMOTE_BOOT, defaultSshExec, runSshOp, type SshExecFn } from '../src/ssh-runner.ts';

// 经 runSshOp('start') 的用例断言的是远端侧收尾产物，而远端收尾脚本就是打包产物 dist/ssh-runner.mjs 本身；
// 净室裁判工作树（基于 base 的 detached 检出）里没有 dist（被 gitignore），缺失时先按项目构建脚本自建一次（约 1s，产物同样落在被忽略的 dist/）。
if (!fs.existsSync(path.join(process.cwd(), 'dist', 'ssh-runner.mjs'))) {
  execFileSync(process.execPath, [path.join(process.cwd(), 'scripts', 'build.ts')], { stdio: 'ignore', shell: false, windowsHide: true });
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', shell: false }).trim();
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('waitUntil timeout');
}

/** 回执文件里的 remote；文件缺失或损坏时返回空串。 */
function receiptRemote(receiptPath: string | undefined): string {
  try { const remote = (JSON.parse(fs.readFileSync(receiptPath ?? '', 'utf8')) as { remote?: unknown }).remote; return typeof remote === 'string' ? remote : ''; } catch { return ''; }
}
const STATUS_POLL_MS = 2500;
/** status 节流：回执文件仍标存活时每 2.5s 才真问一次（兜住 worker 无回执退出的情形），回执落定后立即问；跳过时返回 null。
 *  Windows 上存活态 status 要起 PowerShell 读进程命令行（单次约 2.5s），逐 80ms 轮询会把本文件拖过门禁单命令 120s 上限。 */
function statusThrottle(adapter: Pick<RunnerAdapter, 'status'>) {
  const last = new Map<string, number>();
  return async (id: string, host: string, receiptPath: string | undefined): Promise<DispatchObservation | null> => {
    const now = Date.now(), at = last.get(id) ?? now;
    last.set(id, at);
    if (receiptRemote(receiptPath) === 'alive' && now - at < STATUS_POLL_MS) return null;
    last.set(id, now);
    return adapter.status(id, host, receiptPath);
  };
}
/** 等到 status 给出终态观测：等待期只读回执文件，不逐 80ms 拉进程；观测仍由 adapter.status 产生。 */
async function settleStatus(adapter: Pick<RunnerAdapter, 'status'>, id: string, receiptPath: string, done: (remote: DispatchObservation['remote']) => boolean = (remote) => remote !== 'alive', timeoutMs = 10000): Promise<DispatchObservation> {
  const status = statusThrottle(adapter);
  let obs: DispatchObservation = { schema_version: 1, dispatch_id: id, remote: 'alive' };
  await waitUntil(async () => { const got = await status(id, 'local', receiptPath); if (!got) return false; obs = got; return done(obs.remote); }, timeoutMs);
  return obs;
}
/** 有界并发：立即登记任务，超出 limit 的排队；返回的 Promise 与直接调用 task 行为一致（错误原样抛出）。 */
function pooled(limit: number) {
  const waiting: Array<() => void> = [];
  let active = 0;
  return <R>(task: () => Promise<R>): Promise<R> => new Promise<R>((resolve, reject) => {
    const run = () => { active += 1; task().then(resolve, reject).finally(() => { active -= 1; waiting.shift()?.(); }); };
    if (active < limit) run(); else waiting.push(run);
  });
}

function setupRepo(root: string): { repo: string; wt: string; baseSha: string } {
  const repo = path.join(root, 'repo'), wt = path.join(root, 'wt-local');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'runner@example.com']);
  git(repo, ['config', 'user.name', 'runner']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  git(repo, ['add', 'README.md', '.gitignore']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-b', 'feat/local', wt]);
  return { repo, wt, baseSha };
}

test('builtin local-runner completes full local impl -> review -> merge -> gc lifecycle', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-lr-e2e-'));
  const prevUserCfg = process.env.HUFU_USER_CONFIG;
  try {
    const { repo, wt, baseSha } = setupRepo(root);
    const mockCli = path.join(root, 'mock-cli.mjs');
    fs.writeFileSync(mockCli, `
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
const role = process.argv[2];
const prompt = fs.readFileSync(0, 'utf8');
if (role === 'impl') {
  fs.writeFileSync('feature.txt', 'promptLen=' + prompt.length + '\\n');
  execFileSync('git', ['add', 'feature.txt'], { stdio: 'inherit' });
  execFileSync('git', ['commit', '-m', 'feat: builtin runner'], { stdio: 'inherit' });
  console.log('implemented feature.txt');
} else {
  console.log('checked diff\\nVERDICT: PASS');
}
`);
    const userCfg = path.join(root, 'user-config.json');
    fs.writeFileSync(userCfg, JSON.stringify({
      schema_version: 1,
      runner: {
        command: 'builtin',
        coding_executors: ['my-claude'],
        review_executors: ['my-codex'],
        executors: {
          'my-claude': { command: mockCli, args: ['impl'], family: 'claude', prompt_mode: 'stdin' },
          'my-codex': { command: mockCli, args: ['review'], review_args: ['review'], family: 'openai', prompt_mode: 'stdin' },
        },
      },
      workflow: { review_mode: 'single', auto_merge: true },
      gc: { auto_delete: true },
    }));
    process.env.HUFU_USER_CONFIG = userCfg;
    fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
      schema_version: 1,
      tracker: { kind: 'local', target_branch: 'main' },
    }));

    const cfg = loadConfig(repo);
    assert.equal(cfg.runner.command, 'builtin');
    assert.equal(cfg.runner.families?.['my-codex'], 'openai');
    const store = new HufuStore(path.join(root, 'hufu.sqlite'));
    const adapter = createAdapter(cfg, { repoDir: repo });
    const engine = new HufuEngine(store, adapter, {
      trackerKind: 'local',
      codingExecutors: cfg.runner.coding_executors,
      reviewExecutors: cfg.runner.review_executors,
      families: cfg.runner.families,
      executors: cfg.runner.executors,
      workflow: cfg.workflow,
    });
    store.putTicket({
      id: 'T-LR-1', title: 'local builtin test', state: 'queued', revision: 1, host: 'local', worktree: wt,
      branch: 'feat/local', target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null,
      author_family: null, mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
      pending_input_json: '[]', updated_at: store.now(),
    });
    engine.savePrompt('T-LR-1', 'Add feature.txt and commit cleanly');
    const kicked = await engine.kick('T-LR-1');
    assert.equal(kicked.ok, true);
    const status = statusThrottle(adapter);
    const ingestSettled = async () => {
      for (const d of store.inflight()) {
        const obs = await status(d.dispatch_id, d.host, d.receipt_path);
        if (obs && obs.remote !== 'alive') await engine.ingest(obs);
      }
    };

    await waitUntil(async () => {
      await ingestSettled();
      return store.getTicket('T-LR-1')?.state === 'queued' && store.lastEvent('T-LR-1') === 'impl_done';
    });

    const rev = await engine.beginReviews('T-LR-1');
    assert.deepEqual(rev.executors, ['my-codex']);
    await waitUntil(async () => {
      await ingestSettled();
      return store.getTicket('T-LR-1')?.state === 'ready_to_merge';
    });

    const merged = await engine.approveMerge('T-LR-1');
    assert.equal(merged.ok, true, merged.reason);
    const gc = await engine.gcWorktree('T-LR-1');
    assert.equal(gc.state, 'done');
    assert.equal(fs.existsSync(path.join(repo, 'feature.txt')), true);
    assert.equal(fs.existsSync(wt), false);
    store.db.close();
  } finally {
    if (prevUserCfg === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUserCfg;
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('builtin local-runner handles FAIL/ASK verdicts, SPAWN_FAIL, QUOTA_FREEZE, exact presets, model positioning, status and cancel', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-lr-edge-'));
  const prevUserCfg = process.env.HUFU_USER_CONFIG;
  try {
    const { repo, wt, baseSha } = setupRepo(root);
    const edgeCli = path.join(root, 'edge-cli.mjs');
    fs.writeFileSync(edgeCli, `
import fs from 'node:fs';
const mode = process.argv[2];
fs.readFileSync(0, 'utf8');
if (mode === 'fail') { console.log('found bug\\nVERDICT: FAIL'); }
else if (mode === 'contradict') { console.log('VERDICT: PASS\\nWait, found a blocker on second thought'); }
else if (mode === 'stderr_pass') { console.error('VERDICT: PASS'); }
else if (mode === 'ask') { console.log('ambiguous output without verdict marker'); }
else if (mode === 'quota') { console.error('HTTP 429 Too Many Requests'); process.exit(1); }
else if (mode === 'sleep') { setTimeout(() => {}, 30000); }
else if (mode === 'argv') { console.log(JSON.stringify({ argv: process.argv.slice(2), ant: process.env.ANTHROPIC_AUTH_TOKEN, gl: process.env.GITLAB_TOKEN, hw: process.env.HUFU_WORKER })); }
`);
    const userCfg = path.join(root, 'user-config.json');
    fs.writeFileSync(userCfg, JSON.stringify({
      schema_version: 1,
      runner: {
        command: 'builtin',
        executors: {
          'rev-fail': { command: edgeCli, review_args: ['fail'], family: 'openai', prompt_mode: 'stdin' },
          'rev-contradict': { command: edgeCli, review_args: ['contradict'], family: 'openai', prompt_mode: 'stdin' },
          'rev-stderr': { command: edgeCli, review_args: ['stderr_pass'], family: 'openai', prompt_mode: 'stdin' },
          'rev-ask': { command: edgeCli, review_args: ['ask'], family: 'gemini', prompt_mode: 'stdin' },
          'code-quota': { command: edgeCli, args: ['quota'], family: 'claude', prompt_mode: 'stdin' },
          'code-sleep': { command: edgeCli, args: ['sleep'], family: 'claude', prompt_mode: 'stdin' },
          'code-model-dash': { command: edgeCli, args: ['argv', '-'], model: 'gpt-test', family: 'openai', prompt_mode: 'stdin', env_passthrough: ['ANTHROPIC_AUTH_TOKEN'] },
          'code-missing': { command: 'nonexistent-hufu-cli-binary-xyz', args: [], family: 'claude', prompt_mode: 'stdin' },
        },
      },
    }));
    process.env.HUFU_USER_CONFIG = userCfg;
    fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
      schema_version: 1,
      tracker: { kind: 'local', target_branch: 'main' },
    }));

    const cfg = loadConfig(repo);
    const adapter = createAdapter(cfg, { repoDir: repo });
    const promptPath = path.join(root, 'prompt.md');
    fs.writeFileSync(promptPath, 'run test');

    // 独立派发先经并发池发出，原位置只等待与断言；依赖临时环境变量或配置切换的几段（d-mod、win shim、d-sleep、d-live、d-grace）在文末并发执行。
    const launch = pooled(4), launched = new Map<string, Promise<unknown>>();
    const fire = (id: string, req: DispatchRequest) => { launched.set(id, launch(() => adapter.start(req))); };
    const pollReceipt = async (id: string, receiptPath: string): Promise<DispatchObservation> => { await launched.get(id); return settleStatus(adapter, id, receiptPath, (remote) => remote === 'dead'); };

    const rFail = path.join(root, 'r-fail', 'receipt.json');
    fire('d-fail', { schema_version: 1, ticket_id: 'T1', dispatch_id: 'd-fail', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rFail, executor: 'rev-fail', role: 'review', head_sha: baseSha });
    const rContra = path.join(root, 'r-contra', 'receipt.json');
    fire('d-contra', { schema_version: 1, ticket_id: 'T1b', dispatch_id: 'd-contra', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rContra, executor: 'rev-contradict', role: 'review', head_sha: baseSha });
    const rStderr = path.join(root, 'r-stderr', 'receipt.json');
    fire('d-stderr', { schema_version: 1, ticket_id: 'T1c', dispatch_id: 'd-stderr', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rStderr, executor: 'rev-stderr', role: 'review', head_sha: baseSha });
    const rAsk = path.join(root, 'r-ask', 'receipt.json');
    fire('d-ask', { schema_version: 1, ticket_id: 'T2', dispatch_id: 'd-ask', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rAsk, executor: 'rev-ask', role: 'review', head_sha: baseSha });
    const rNoPrompt = path.join(root, 'r-noprompt', 'receipt.json');
    fire('d-noprompt', { schema_version: 1, ticket_id: 'T2c', dispatch_id: 'd-noprompt', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: path.join(root, 'does-not-exist.md'), receipt_path: rNoPrompt, executor: 'code-sleep', role: 'impl' });
    const rMiss = path.join(root, 'r-miss', 'receipt.json');
    fire('d-miss', { schema_version: 1, ticket_id: 'T3', dispatch_id: 'd-miss', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rMiss, executor: 'code-missing', role: 'impl' });
    const rQuota = path.join(root, 'r-quota', 'receipt.json');
    fire('d-quota', { schema_version: 1, ticket_id: 'T4', dispatch_id: 'd-quota', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rQuota, executor: 'code-quota', role: 'impl' });

    // FAIL, contradicting last-line -> ASK, & missing verdict -> ASK; openai stays openai
    const obsFail = await pollReceipt('d-fail', rFail);
    assert.equal(obsFail.review?.verdict, 'fail');
    assert.equal(obsFail.review?.family, 'openai');

    // Exact preset matching only: unregistered 'claude-plan' must NOT match 'claude' prefix and grant acceptEdits!
    const rUnreg = path.join(root, 'r-unreg', 'receipt.json');
    const obsUnreg = await adapter.start({ schema_version: 1, ticket_id: 'T1u', dispatch_id: 'd-unreg', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rUnreg, executor: 'claude-plan', role: 'impl' });
    assert.equal(obsUnreg.error_code, 'UNSUPPORTED');

    const obsContra = await pollReceipt('d-contra', rContra);
    assert.equal(obsContra.review?.verdict, 'ask');

    // Empty stdout + PASS on stderr -> fail-closed 'ask'
    const obsStderr = await pollReceipt('d-stderr', rStderr);
    assert.equal(obsStderr.review?.verdict, 'ask');

    // Custom aliases omitting family pointing to same CLI cannot bypass cross-family review
    const aliasDir = path.join(root, 'alias-repo');
    const aliasUser = path.join(root, 'alias-user.json');
    fs.mkdirSync(path.join(aliasDir, '.hufu'), { recursive: true });
    fs.writeFileSync(aliasUser, JSON.stringify({
      runner: {
        command: 'builtin',
        coding_executors: ['alias-a'],
        review_executors: ['alias-b'],
        executors: { 'alias-a': { command: 'claude' }, 'alias-b': { command: 'claude' } },
      },
    }));
    process.env.HUFU_USER_CONFIG = aliasUser;
    const aliasCfg = loadConfig(aliasDir);
    assert.equal(aliasCfg.runner.families?.['alias-a'], 'claude');
    assert.equal(aliasCfg.runner.families?.['alias-b'], 'claude');
    process.env.HUFU_USER_CONFIG = userCfg;

    // status() must never downgrade 'unknown' receipt to 'dead'
    const rUnk = path.join(root, 'r-unk', 'receipt.json');
    fs.mkdirSync(path.dirname(rUnk), { recursive: true });
    fs.writeFileSync(rUnk, JSON.stringify({ schema_version: 1, dispatch_id: 'd-unk', remote: 'unknown', kind: 'error', error_code: 'INFRA_TIMEOUT' }));
    assert.equal((await adapter.status('d-unk', 'local', rUnk)).remote, 'unknown');

    const obsAsk = await pollReceipt('d-ask', rAsk);
    assert.equal(obsAsk.review?.verdict, 'ask');

    // Direct local-runner invocation refuses non-local host with UNSUPPORTED; builtin routes remote to ssh-runner
    const localRunnerOnly = path.join(process.cwd(), 'src', 'local-runner.ts');
    const directRemoteCfg = loadConfig(repo);
    directRemoteCfg.runner = { ...directRemoteCfg.runner, command: process.execPath, args: [localRunnerOnly] };
    const rRemote = path.join(root, 'r-remote', 'receipt.json');
    const obsRemote = await createAdapter(directRemoteCfg, { repoDir: repo }).start({ schema_version: 1, ticket_id: 'T2b', dispatch_id: 'd-remote', revision: 1, host: 'box-remote', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rRemote, executor: 'rev-fail', role: 'review', head_sha: baseSha });
    assert.equal(obsRemote.error_code, 'UNSUPPORTED');

    // Missing prompt_path fails cleanly with SPAWN_FAIL
    const obsNoPrompt = await pollReceipt('d-noprompt', rNoPrompt);
    assert.equal(obsNoPrompt.error_code, 'SPAWN_FAIL');

    // External runner stays neutral open-source defaults without private aliases
    const extRepo = path.join(root, 'ext-repo');
    const extUser = path.join(root, 'ext-user.json');
    fs.mkdirSync(path.join(extRepo, '.hufu'), { recursive: true });
    fs.writeFileSync(extUser, JSON.stringify({ runner: { command: 'python', args: ['runner.py'] } }));
    process.env.HUFU_USER_CONFIG = extUser;
    const extCfg = loadConfig(extRepo);
    assert.equal(extCfg.workflow?.review_mode, 'single');
    assert.deepEqual(extCfg.runner.coding_executors, ['claude', 'codex']);
    assert.deepEqual(extCfg.runner.review_executors, ['codex', 'claude', 'gemini']);
    process.env.HUFU_USER_CONFIG = userCfg;

    // Missing binary -> SPAWN_FAIL, 429 -> QUOTA_FREEZE
    const obsMiss = await pollReceipt('d-miss', rMiss);
    assert.equal(obsMiss.error_code, 'SPAWN_FAIL', JSON.stringify(obsMiss));
    assert.equal(fs.existsSync(path.join(path.dirname(rMiss), 'worker.pid')), false);

    const obsQuota = await pollReceipt('d-quota', rQuota);
    assert.equal(obsQuota.error_code, 'QUOTA_FREEZE');
    assert.equal(fs.existsSync(path.join(path.dirname(rQuota), 'worker.pid')), false);

    // 以下五段互不依赖，并发执行：Windows 上存活态询问与取消都要等 PowerShell 读进程命令行（单次约 3s），串行会把本用例拖到 20s 以上。
    await Promise.all([
      // --model inserted BEFORE trailing '-' & LLM tokens preserved while GITLAB_TOKEN stripped
      async () => {
        const prevAnt = process.env.ANTHROPIC_AUTH_TOKEN, prevGl = process.env.GITLAB_TOKEN;
        process.env.ANTHROPIC_AUTH_TOKEN = 'ant-token-live';
        process.env.GITLAB_TOKEN = 'gl-secret-block';
        try {
          const rMod = path.join(root, 'r-mod', 'receipt.json');
          await adapter.start({ schema_version: 1, ticket_id: 'T1m', dispatch_id: 'd-mod', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rMod, executor: 'code-model-dash', role: 'impl' });
          const obsMod = await pollReceipt('d-mod', rMod);
          const parsedArgv = JSON.parse(obsMod.summary ?? '{}') as { argv: string[]; ant?: string; gl?: string; hw?: string };
          assert.deepEqual(parsedArgv.argv, ['argv', '--model', 'gpt-test', '-']);
          assert.equal(parsedArgv.ant, 'ant-token-live');
          assert.equal(parsedArgv.gl, undefined);
          assert.equal(parsedArgv.hw, '1');
        } finally {
          if (prevAnt === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN; else process.env.ANTHROPIC_AUTH_TOKEN = prevAnt;
          if (prevGl === undefined) delete process.env.GITLAB_TOKEN; else process.env.GITLAB_TOKEN = prevGl;
        }
      },
      // Windows .cmd npm shim resolution test
      async () => {
        if (process.platform === 'win32') {
          const shimDir = path.join(root, 'shim-bin');
          fs.mkdirSync(path.join(shimDir, 'node_modules', 'demo-cli'), { recursive: true });
          fs.writeFileSync(path.join(shimDir, 'node_modules', 'demo-cli', 'cli.mjs'), `import fs from 'node:fs'; fs.readFileSync(0,'utf8'); console.log('VERDICT: PASS');\n`);
          fs.writeFileSync(path.join(shimDir, 'demo-shim.cmd'), `@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\demo-cli\\cli.mjs" %*\r\n`);
          const shimCfg = loadConfig(repo);
          shimCfg.runner.executors = { 'win-shim': { command: path.join(shimDir, 'demo-shim.cmd'), review_args: [], family: 'openai', prompt_mode: 'stdin' } };
          const shimAd = createAdapter(shimCfg, { repoDir: repo });
          const rShim = path.join(root, 'r-shim', 'receipt.json');
          await shimAd.start({ schema_version: 1, ticket_id: 'T-SHIM', dispatch_id: 'd-shim', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rShim, executor: 'win-shim', role: 'review', head_sha: baseSha });
          const obsShim = await pollReceipt('d-shim', rShim);
          assert.equal(obsShim.review?.verdict, 'pass');
        }
      },
      // Live sleep process -> status alive -> cancel dead writes terminal cancelled receipt
      async () => {
        const rSleep = path.join(root, 'r-sleep', 'receipt.json');
        const stStart = await adapter.start({ schema_version: 1, ticket_id: 'T5', dispatch_id: 'd-sleep', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rSleep, executor: 'code-sleep', role: 'impl' });
        assert.equal(stStart.remote, 'alive');
        await new Promise((r) => setTimeout(r, 250));
        assert.equal((await adapter.status('d-sleep', 'local', rSleep)).remote, 'alive');
        assert.equal((await adapter.cancel('d-sleep', 'local', rSleep)).remote, 'dead');
        const obsCancelled = await adapter.status('d-sleep', 'local', rSleep);
        assert.equal(obsCancelled.remote, 'dead');
        assert.equal(obsCancelled.summary, 'cancelled');
      },
      // Live activity streaming + JSON usage extraction + live.json cleanup
      async () => {
        const liveBin = path.join(root, 'mock-live.mjs');
        fs.writeFileSync(liveBin, `
import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
console.log('step 1: scanning workspace files');
setTimeout(() => {
  console.log(JSON.stringify({ usage: { input_tokens: 4200, output_tokens: 600, cache_read_input_tokens: 2100 } }));
  process.exit(0);
}, 350);
`);
        const liveCfg = loadConfig(repo);
        liveCfg.runner.executors = { 'code-live': { command: liveBin, args: [], family: 'claude', prompt_mode: 'stdin' } };
        const liveAd = createAdapter(liveCfg, { repoDir: repo });
        const rLive = path.join(root, 'r-live', 'receipt.json');
        await liveAd.start({ schema_version: 1, ticket_id: 'T6', dispatch_id: 'd-live', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rLive, executor: 'code-live', role: 'impl' });
        let sawAct = '';
        for (let i = 0; i < 15; i++) {
          const st = await liveAd.status('d-live', 'local', rLive);
          if (st.remote === 'alive' && st.activity) { sawAct = st.activity; break; }
          if (st.remote === 'dead') break;
          await new Promise((r) => setTimeout(r, 40));
        }
        const obsLive = await pollReceipt('d-live', rLive);
        assert.equal(obsLive.kind, 'done');
        assert.equal(obsLive.usage?.input_tokens, 4200);
        assert.equal(obsLive.usage?.output_tokens, 600);
        assert.equal(obsLive.usage?.cache_read_tokens, 2100);
        assert.equal(fs.existsSync(path.join(path.dirname(rLive), 'live.json')), false);
        if (sawAct) assert.match(sawAct, /scanning workspace/);
      },
      // Worker liveness grace: outputting worker past timeout_ms=800 extends instead of premature INFRA_TIMEOUT kill
      async () => {
        const graceBin = path.join(root, 'mock-grace.mjs');
        fs.writeFileSync(graceBin, `
import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
let ticks = 0;
const iv = setInterval(() => {
  ticks++;
  console.log('still testing batch ' + ticks);
  if (ticks >= 4) {
    clearInterval(iv);
    console.log('all directed tests green');
    process.exit(0);
  }
}, 240);
`);
        const graceCfg = loadConfig(repo);
        graceCfg.runner.executors = { 'code-grace': { command: graceBin, args: [], family: 'claude', prompt_mode: 'stdin', timeout_ms: 800 } };
        const graceAd = createAdapter(graceCfg, { repoDir: repo });
        const rGrace = path.join(root, 'r-grace', 'receipt.json');
        await graceAd.start({ schema_version: 1, ticket_id: 'T-GRACE', dispatch_id: 'd-grace', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rGrace, executor: 'code-grace', role: 'impl' });
        const obsGrace = await pollReceipt('d-grace', rGrace);
        assert.equal(obsGrace.kind, 'done');
        assert.match(obsGrace.summary ?? '', /all directed tests green/);
      },
    ]);
  } finally {
    if (prevUserCfg === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUserCfg;
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('v0.2.4 ssh-runner builds short BatchMode stdin bootstrap, enforces safety, and forwards ops', async () => {
  const calls: Array<{ bin: string; args: string[]; stdinText?: string }> = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ssh-test-'));
  try {
    const promptPath = path.join(root, 'prompt.md');
    const receiptPath = path.join(root, 'runs', 'd1', 'receipt.json');
    fs.writeFileSync(promptPath, 'implement feature safely', 'utf8');
    const envCfg = { sshHosts: { 'gpu-box': { ssh_host: 'compute.example.internal', ssh_args: ['-p', '2222'], runs_dir: '~/.hufu/runs', timeout_ms: 1500 } } };
    const mockExec = async (bin: string, args: string[], opts: { stdinText?: string }) => {
      calls.push({ bin, args, stdinText: opts.stdinText });
      const payload = JSON.parse(opts.stdinText ?? '{}') as { op: string; script?: string };
      assert.ok((payload.script ?? '').includes('hufu_raw_result'), 'the pushed script is the bundled TS worker');
      if (payload.op === 'start') return { code: 0, stdout: JSON.stringify({ schema_version: 1, dispatch_id: 'd1', remote: 'alive', kind: 'started' }), stderr: '' };
      if (payload.op === 'inspect') return { code: 0, stdout: JSON.stringify({ clean: false, missing: true, head_sha: null, stash_count: -1, extra_ignored: [], status_text: 'missing worktree' }), stderr: '' };
      if (payload.op === 'is-ancestor') return { code: 0, stdout: JSON.stringify({ is_ancestor: true }), stderr: '' };
      if (payload.op === 'cancel') return { code: 0, stdout: JSON.stringify({ schema_version: 1, dispatch_id: 'd1', remote: 'dead' }), stderr: '' };
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    };
    const rStart = await runSshOp('start', { dispatch_id: 'd1', host: 'gpu-box', worktree: '/srv/wt1', branch: 'feat/x', prompt_path: promptPath, receipt_path: receiptPath, executor: 'codex', role: 'impl' }, envCfg, mockExec);
    assert.equal(rStart.code, 0);
    assert.equal((rStart.out as { remote: string }).remote, 'alive');
    assert.equal(calls[0]!.bin, 'ssh');
    assert.ok(calls[0]!.args.includes('StrictHostKeyChecking=yes'));
    assert.ok(calls[0]!.args.includes('-p') && calls[0]!.args.includes('2222'));
    const hostAt = calls[0]!.args.indexOf('compute.example.internal');
    assert.ok(hostAt > 0);
    assert.equal(calls[0]!.args[hostAt - 1], '--');
    assert.equal((JSON.parse(calls[0]!.stdinText ?? '{}') as { host_cfg?: { timeout_ms?: number } }).host_cfg?.timeout_ms, 1500);
    assert.ok(calls[0]!.args.join(' ').length < 512);
    assert.equal(fs.existsSync(receiptPath), true);

    const ctxPath = path.join(root, 'context.md');
    fs.writeFileSync(ctxPath, 'bounce notes', 'utf8');
    const rCtx = await runSshOp('start', { dispatch_id: 'd-ctx', host: 'gpu-box', worktree: '/srv/wt1', branch: 'feat/x', prompt_path: promptPath, context_path: ctxPath, receipt_path: path.join(root, 'runs', 'd-ctx', 'receipt.json'), executor: 'codex', role: 'review' }, envCfg, mockExec);
    assert.equal(rCtx.code, 0);
    assert.equal((JSON.parse(calls.at(-1)!.stdinText ?? '{}') as { context_text?: string }).context_text, 'bounce notes');

    const rInsp = await runSshOp('inspect', { host: 'gpu-box', worktree: '/srv/missing', allowed_ignored_dirs: [] }, { ...envCfg, executors: { secretExec: { command: 'codex', env: { SECRET: '1' } } } }, mockExec);
    assert.equal((rInsp.out as { missing: boolean }).missing, true);
    assert.equal(JSON.parse(calls.at(-1)!.stdinText ?? '{}').executors, undefined);

    const rAnc = await runSshOp('is-ancestor', { host: 'gpu-box', worktree: '/srv/wt1', sha: 'a'.repeat(40), target_ref: 'main' }, envCfg, mockExec);
    assert.equal((rAnc.out as { is_ancestor: boolean }).is_ancestor, true);

    // Unregistered hosts are refused before any ssh spawn. A registered host whose target starts with '-' is still rejected.
    const rMystery = await runSshOp('status', { dispatch_id: 'd9', host: 'mystery-box' }, envCfg, mockExec);
    assert.equal((rMystery.out as { remote: string }).remote, 'unknown');
    assert.match(String((rMystery.out as { summary?: string }).summary), /unregistered ssh host/);
    const rDash = await runSshOp('status', { dispatch_id: 'd2b', host: 'evil-box' }, { sshHosts: { 'evil-box': { ssh_host: '-oProxyCommand=evil' } } }, mockExec);
    assert.equal((rDash.out as { remote: string }).remote, 'unknown');
    assert.match(String((rDash.out as { summary?: string }).summary), /invalid ssh target/);
    const rBad = await runSshOp('status', { dispatch_id: 'd2', host: '-oProxyCommand=evil' }, {}, mockExec);
    assert.equal((rBad.out as { remote: string }).remote, 'unknown');
    assert.match(String((rBad.out as { summary?: string }).summary), /unregistered ssh host/);
    const rLoc = await runSshOp('start', { dispatch_id: 'd3', host: 'local' }, {}, mockExec);
    assert.equal((rLoc.out as { error_code: string }).error_code, 'UNSUPPORTED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v0.2.5 REMOTE_TS handles colon dispatch_id across start, status, and cancel', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-py-colon-'));
  try {
    const wt = path.join(root, 'wt');
    const runsDir = path.join(root, 'runs');
    const promptPath = path.join(root, 'prompt.md');
    const receiptPath = path.join(root, 'local-receipt.json');
    fs.mkdirSync(wt, { recursive: true });
    const ctxPath = path.join(root, 'context.md');
    fs.writeFileSync(ctxPath, 'remote bounce', 'utf8');
    fs.writeFileSync(promptPath, `read ${ctxPath} then implement\n`, 'utf8');

    const did = 'TICKET-201:impl:coder-b:1:1795967937932-1';
    const envCfg = {
      sshHosts: { 'gpu-box': { ssh_host: 'compute.example.internal', runs_dir: runsDir, timeout_ms: 1500 } },
      executors: { 'coder-b': { command: process.execPath, args: ['-e', 'setTimeout(()=>{}, 30000)'], prompt_mode: 'stdin' as const, env: { LEAK_PROBE: 'probe-secret-value' } } },
    };

    const st = await runSshOp('start', { dispatch_id: did, host: 'gpu-box', worktree: wt, branch: 'feat/x', prompt_path: promptPath, context_path: ctxPath, receipt_path: receiptPath, executor: 'coder-b', role: 'impl' }, envCfg, localNodeExec);
    assert.equal(st.code, 0);
    assert.equal((st.out as { remote: string }).remote, 'alive');
    const hash16 = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
    const prefix = did.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 64);
    const safeRunDir = path.join(runsDir, `${prefix}_${hash16(did)}`);
    const stateRaw = fs.readFileSync(path.join(safeRunDir, 'state.json'), 'utf8');
    const state = JSON.parse(stateRaw) as { req?: { context_path?: string }; spec?: { env?: unknown }; host_cfg?: { timeout_ms?: number } };
    assert.equal(state.spec?.env, undefined);
    assert.equal(stateRaw.includes('probe-secret-value'), false);
    assert.equal(state.host_cfg?.timeout_ms, 1500);
    assert.equal(state.req?.context_path, path.join(fs.realpathSync.native(safeRunDir), 'context.json'));
    assert.equal(fs.readFileSync(path.join(safeRunDir, 'context.json'), 'utf8'), 'remote bounce');
    const promptOut = fs.readFileSync(path.join(safeRunDir, 'prompt.txt'), 'utf8');
    assert.match(promptOut, /context\.json/);
    assert.equal(promptOut.includes(ctxPath), false);
    assert.notEqual(hash16('A:B'), hash16('A_B'));

    const probe = await runSshOp('status', { dispatch_id: did, host: 'gpu-box', receipt_path: receiptPath }, envCfg, localNodeExec);
    assert.equal(probe.code, 0);
    assert.equal(['alive', 'dead'].includes((probe.out as { remote: string }).remote), true);

    const can = await runSshOp('cancel', { dispatch_id: did, host: 'gpu-box', receipt_path: receiptPath }, envCfg, localNodeExec);
    assert.equal(can.code, 0);
    assert.equal((can.out as { remote: string }).remote, 'dead');

    // review_diff_mode: 'inline' appends bounded diff into remote prompt.txt without requiring sandbox git access
    const gitWt = path.join(root, 'git-wt');
    fs.mkdirSync(gitWt, { recursive: true });
    execFileSync('git', ['-C', gitWt, 'init', '-b', 'feat/x']);
    execFileSync('git', ['-C', gitWt, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', gitWt, 'config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(gitWt, 'README.md'), 'init\n');
    execFileSync('git', ['-C', gitWt, 'add', 'README.md']);
    execFileSync('git', ['-C', gitWt, 'commit', '-m', 'init']);
    const baseRev = execFileSync('git', ['-C', gitWt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(gitWt, 'README.md'), `${'line-a\n'.repeat(300)}INLINE_END_MARKER\n`);
    execFileSync('git', ['-C', gitWt, 'add', 'README.md']);
    execFileSync('git', ['-C', gitWt, 'commit', '-m', 'inline diff change']);
    const headRev = execFileSync('git', ['-C', gitWt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const revDid = 'TICKET-201:review:reviewer-a:1:1795967937932-2';
    const inlineCfg: NonNullable<Parameters<typeof runSshOp>[2]> = {
      ...envCfg,
      executors: { 'reviewer-a': { command: process.execPath, args: ['-e', 'setTimeout(()=>{}, 30000)'], review_diff_mode: 'inline', review_diff_max_bytes: 1024, prompt_mode: 'file' } },
    };
    const revPrompt = path.join(root, 'rev-prompt.md');
    fs.writeFileSync(revPrompt, '# Review Ticket\n');
    const stRev = await runSshOp('start', { dispatch_id: revDid, host: 'gpu-box', worktree: gitWt, branch: 'feat/x', prompt_path: revPrompt, receipt_path: receiptPath, executor: 'reviewer-a', role: 'review', base_sha: baseRev, head_sha: headRev }, inlineCfg, localNodeExec);
    assert.equal(stRev.code, 0);
    const revDir = path.join(runsDir, `${revDid.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 64)}_${hash16(revDid)}`);
    const inlinePrompt = fs.readFileSync(path.join(revDir, 'prompt.txt'), 'utf8');
    assert.match(inlinePrompt, /## Inline Diff/);
    assert.match(inlinePrompt, /diff truncated at 1024 bytes/);
    assert.equal(inlinePrompt.includes('INLINE_END_MARKER'), false);
    await runSshOp('cancel', { dispatch_id: revDid, host: 'gpu-box', receipt_path: receiptPath }, inlineCfg, localNodeExec);

    // Inline review fails closed if base_sha object does not exist on remote worktree
    const badInline = await runSshOp('start', { dispatch_id: `${revDid}-bad`, host: 'gpu-box', worktree: gitWt, branch: 'feat/x', prompt_path: revPrompt, receipt_path: receiptPath, executor: 'reviewer-a', role: 'review', base_sha: '0'.repeat(40), head_sha: headRev }, inlineCfg, localNodeExec);
    assert.equal(badInline.code, 0);
    assert.equal((badInline.out as { remote: string; error_code?: string }).remote, 'dead');
    assert.equal((badInline.out as { error_code?: string }).error_code, 'SPAWN_FAIL');

    // Simulate Windows backslash context_path passed in prompt_text -> rewritten cleanly to remote path
    const winCtx = 'D:\\Code\\proj\\.git\\hufu\\runs\\r1\\context.json';
    const winRes = await localNodeExec('ssh', ['--', 'gpu-box', REMOTE_BOOT], {
      stdinText: JSON.stringify({
        script: JSON.parse(await (async () => {
          let captured = '';
          await runSshOp('status', { dispatch_id: did, host: 'gpu-box', receipt_path: receiptPath }, envCfg, async (_b, _a, o) => { captured = o.stdinText ?? ''; return { code: 0, stdout: '{"remote":"dead"}', stderr: '' }; });
          return captured;
        })()).script,
        op: 'start',
        req: { dispatch_id: `${did}-win`, host: 'gpu-box', worktree: wt, branch: 'feat/x', context_path: winCtx, receipt_path: receiptPath, executor: 'coder-b', role: 'impl' },
        host_cfg: { runs_dir: runsDir, timeout_ms: 500 },
        executors: envCfg.executors,
        families: {},
        prompt_text: `写入 \`${winCtx}\` 与正斜杠 \`${winCtx.replace(/\\/g, '/')}\``,
        context_text: '{"pending_inputs":["rework"]}',
      }),
    });
    const winRunDir = path.join(runsDir, `${`${did}-win`.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 64)}_${hash16(`${did}-win`)}`);
    assert.equal(winRes.code, 0);
    const realWinRunDir = fs.realpathSync.native(winRunDir);
    assert.equal(fs.readFileSync(path.join(realWinRunDir, 'context.json'), 'utf8'), '{"pending_inputs":["rework"]}');
    const winPromptOut = fs.readFileSync(path.join(realWinRunDir, 'prompt.txt'), 'utf8');
    assert.equal(winPromptOut.includes(winCtx), false);
    assert.equal(winPromptOut.includes(winCtx.replace(/\\/g, '/')), false);
    assert.equal(winPromptOut.includes(path.join(realWinRunDir, 'context.json')), true);
    const winStateOut = JSON.parse(fs.readFileSync(path.join(realWinRunDir, 'state.json'), 'utf8')) as { req: { context_path: string } };
    assert.equal(winStateOut.req.context_path, path.join(realWinRunDir, 'context.json'));
    await runSshOp('cancel', { dispatch_id: `${did}-win`, host: 'gpu-box', receipt_path: receiptPath }, envCfg, localNodeExec);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('local-runner timeout, cancel.flag, missing review sha, and spec.env redaction', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-lr-guard-'));
  const prevUserCfg = process.env.HUFU_USER_CONFIG;
  try {
    const { repo, wt } = setupRepo(root);
    const bare = path.join(root, 'not-a-repo');
    fs.mkdirSync(bare, { recursive: true });
    const hangBin = path.join(root, 'hang.mjs');
    const passBin = path.join(root, 'pass.mjs');
    const leakBin = path.join(root, 'leak.mjs');
    const leakOut = path.join(root, 'leak-out.txt');
    fs.writeFileSync(hangBin, 'setInterval(() => {}, 1000);\n');
    fs.writeFileSync(passBin, "import fs from 'node:fs'; fs.readFileSync(0, 'utf8'); console.log('VERDICT: PASS');\n");
    fs.writeFileSync(leakBin, `import fs from 'node:fs'; fs.readFileSync(0, 'utf8'); fs.writeFileSync(${JSON.stringify(leakOut)}, process.env.LEAK_PROBE ?? '', 'utf8'); console.log('ok');\n`);
    const userCfg = path.join(root, 'user.json');
    fs.writeFileSync(userCfg, JSON.stringify({
      schema_version: 1,
      runner: {
        command: 'builtin',
        executors: {
          'code-hang': { command: hangBin, args: [], family: 'claude', prompt_mode: 'stdin', timeout_ms: 1000 },
          'code-cancel': { command: hangBin, args: [], family: 'claude', prompt_mode: 'stdin', timeout_ms: 4000 },
          'rev-nosha': { command: passBin, review_args: [], family: 'openai', prompt_mode: 'stdin' },
          'code-leak': { command: leakBin, args: [], family: 'claude', prompt_mode: 'stdin', env: { LEAK_PROBE: 'probe-secret-value' } },
        },
      },
    }));
    process.env.HUFU_USER_CONFIG = userCfg;
    fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({ schema_version: 1, tracker: { kind: 'local', target_branch: 'main' } }));
    const loaded = loadConfig(repo);
    if (prevUserCfg === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUserCfg;
    const adapter = createAdapter(loaded, { repoDir: repo });
    const promptPath = path.join(root, 'prompt.md');
    fs.writeFileSync(promptPath, 'run');
    const waitDead = (id: string, receiptPath: string): Promise<DispatchObservation> => settleStatus(adapter, id, receiptPath, (remote) => remote !== 'alive', 20000);

    const rHang = path.join(root, 'r-hang', 'receipt.json');
    const started = await adapter.start({ schema_version: 1, ticket_id: 'T-HANG', dispatch_id: 'd-hang', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rHang, executor: 'code-hang', role: 'impl' });
    assert.equal(started.remote, 'alive');
    const obsHang = await waitDead('d-hang', rHang);
    assert.equal(obsHang.remote, 'dead');
    assert.equal(obsHang.error_code, 'INFRA_TIMEOUT');

    const rCancel = path.join(root, 'r-cancel', 'receipt.json');
    const cancelStart = await adapter.start({ schema_version: 1, ticket_id: 'T-CAN', dispatch_id: 'd-can', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rCancel, executor: 'code-cancel', role: 'impl' });
    assert.equal(cancelStart.remote, 'alive');
    fs.writeFileSync(path.join(path.dirname(rCancel), 'cancel.flag'), '{}\n');
    const obsCancel = await waitDead('d-can', rCancel);
    assert.equal(obsCancel.remote, 'dead');
    assert.match(obsCancel.summary ?? '', /cancelled/);
    assert.notEqual(obsCancel.error_code, 'INFRA_TIMEOUT');

    const rSha = path.join(root, 'r-sha', 'receipt.json');
    await adapter.start({ schema_version: 1, ticket_id: 'T-SHA', dispatch_id: 'd-sha', revision: 1, host: 'local', worktree: bare, branch: 'feat/local', prompt_path: promptPath, receipt_path: rSha, executor: 'rev-nosha', role: 'review', head_sha: 'a'.repeat(40) });
    const obsSha = await waitDead('d-sha', rSha);
    assert.equal(obsSha.remote, 'dead');
    assert.equal(obsSha.review, undefined);
    assert.match(obsSha.summary ?? '', /missing 40-char head_sha for review/);

    const rLeak = path.join(root, 'r-leak', 'receipt.json');
    await adapter.start({ schema_version: 1, ticket_id: 'T-LEAK', dispatch_id: 'd-leak', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: rLeak, executor: 'code-leak', role: 'impl' });
    const obsLeak = await waitDead('d-leak', rLeak);
    assert.equal(obsLeak.kind, 'done');
    const stateRaw = fs.readFileSync(path.join(path.dirname(rLeak), 'state.json'), 'utf8');
    assert.equal(stateRaw.includes('probe-secret-value'), false);
    assert.equal(stateRaw.includes('LEAK_PROBE'), false);
    assert.equal(fs.readFileSync(leakOut, 'utf8'), 'probe-secret-value');
  } finally {
    if (prevUserCfg === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUserCfg;
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

function bareCfg(): HufuConfig {
  return {
    schema_version: 1,
    tracker: { kind: 'local', cli: 'auto', project: '', target_branch: 'main' },
    runner: { command: 'builtin', args: [], target_host: 'local', coding_executors: ['claude'], review_executors: ['codex'] },
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    gc: { auto_delete: false, allowed_ignored_dirs: [] },
  };
}

/** 把 ssh 命令行里的 Node 引导器交给本机 node 执行、stdin 原样转发，模拟一台远端执行机。 */
const localNodeExec: SshExecFn = async (_bin, args, opts) => {
  const boot = (args[args.length - 1] ?? '').match(/^node --input-type=module -e "([\s\S]+)"$/)?.[1];
  assert.ok(boot, 'expected inline Node bootstrap');
  return defaultSshExec(process.execPath, ['--input-type=module', '-e', boot], opts);
};

test('v0.2.8 host env merges under spec env and neither is written to state.json', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-env-merge-'));
  try {
    const wt = path.join(root, 'wt');
    const runsDir = path.join(root, 'runs');
    const outFile = path.join(root, 'env-out.json');
    const script = path.join(root, 'show-env.mjs');
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(script, `import fs from 'node:fs';\nfs.readFileSync(0);\nfs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({\n  HOST_ONLY: process.env.HUFU_TEST_HOST_ONLY || '',\n  SHARED: process.env.HUFU_TEST_SHARED || '',\n  EXEC_ONLY: process.env.HUFU_TEST_EXEC_ONLY || '',\n  GITLAB_TOKEN: process.env.GITLAB_TOKEN || '',\n}));\n`);
    const envCfg = {
      sshHosts: {
        'gpu-box': {
          ssh_host: 'compute.example.internal',
          runs_dir: runsDir,
          env: { HUFU_TEST_HOST_ONLY: 'from-host', HUFU_TEST_SHARED: 'host-val', GITLAB_TOKEN: 'should-not-leak' },
        },
      },
      executors: {
        'coder-b': {
          command: process.execPath,
          args: [script],
          prompt_mode: 'stdin' as const,
          env: { HUFU_TEST_SHARED: 'exec-val', HUFU_TEST_EXEC_ONLY: 'from-exec' },
        },
      },
    };
    const promptPath = path.join(root, 'prompt.md');
    const receiptPath = path.join(root, 'receipt.json');
    fs.writeFileSync(promptPath, 'implement\n');
    const did = 'TICKET-ENV:impl:coder-b:1';
    const started = await runSshOp('start', {
      dispatch_id: did, host: 'gpu-box', worktree: wt, branch: 'feat/x', prompt_path: promptPath,
      receipt_path: receiptPath, executor: 'coder-b', role: 'impl',
    }, envCfg, localNodeExec);
    assert.equal(started.code, 0);
    assert.equal((started.out as { remote?: string }).remote, 'alive');
    const hash16 = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
    const prefix = did.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 64);
    const statePath = path.join(runsDir, `${prefix}_${hash16(did)}`, 'state.json');
    const stateRaw = fs.readFileSync(statePath, 'utf8');
    const state = JSON.parse(stateRaw) as { spec?: { env?: unknown }; host_cfg?: { env?: unknown } };
    assert.equal(state.spec?.env, undefined);
    assert.equal(state.host_cfg?.env, undefined);
    for (const secret of ['from-host', 'host-val', 'exec-val', 'from-exec', 'should-not-leak', 'GITLAB_TOKEN', 'HUFU_TEST_HOST_ONLY']) {
      assert.equal(stateRaw.includes(secret), false, secret);
    }
    await waitUntil(() => fs.existsSync(outFile), 15000);
    const got = JSON.parse(fs.readFileSync(outFile, 'utf8')) as Record<string, string>;
    assert.equal(got.HOST_ONLY, 'from-host');
    assert.equal(got.SHARED, 'exec-val');
    assert.equal(got.EXEC_ONLY, 'from-exec');
    assert.equal(got.GITLAB_TOKEN, '');
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('v0.2.8 REMOTE_TS host-probe, resolve-ref, and ensure-worktree', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-wt-ops-'));
  const repo = path.join(root, 'repo');
  const wts = path.join(root, 'wts');
  const runsDir = path.join(root, 'runs');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(wts, { recursive: true });
  try {
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'runner@example.com']);
    git(repo, ['config', 'user.name', 'runner']);
    fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'init']);
    const baseSha = git(repo, ['rev-parse', 'HEAD']);
    const envCfg = {
      sshHosts: {
        'gpu-box': {
          ssh_host: 'compute.example.internal',
          runs_dir: runsDir,
          repo_dir: repo,
          worktrees_root: path.resolve(wts),
        },
      },
    };
    const probe = await runSshOp('host-probe', { host: 'gpu-box' }, envCfg, localNodeExec);
    assert.equal(probe.code, 0);
    const health = probe.out as { host: string; cpu_cores: number; mem_total_gib: number; disk_avail_gib: number; disk_used_pct: number; load1: number | null; load_ratio: number | null };
    assert.equal(health.host, 'gpu-box');
    assert.ok(health.cpu_cores >= 1);
    assert.equal(typeof health.mem_total_gib, 'number');
    assert.ok(health.disk_avail_gib > 0);
    assert.ok(health.disk_used_pct >= 0 && health.disk_used_pct <= 100);
    if (process.platform !== 'linux') {
      assert.equal(health.load1, null);
      assert.equal(health.load_ratio, null);
    } else {
      assert.equal(typeof health.load1, 'number');
      assert.equal(typeof health.load_ratio, 'number');
    }

    const head = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: repo, ref: 'HEAD' }, envCfg, localNodeExec);
    assert.equal((head.out as { sha: string }).sha, baseSha);
    const byBranch = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: repo, ref: 'main' }, envCfg, localNodeExec);
    assert.equal((byBranch.out as { sha: string }).sha, baseSha);
    const bySha = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: repo, ref: baseSha }, envCfg, localNodeExec);
    assert.equal((bySha.out as { sha: string }).sha, baseSha);
    for (const ref of ['../HEAD', '-main', 'bad ref']) {
      const bad = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: repo, ref }, envCfg, localNodeExec);
      assert.equal(bad.code, 0);
      assert.equal((bad.out as { sha: string | null }).sha, null);
    }

    const wt = path.join(wts, 'feat-a');
    const add = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wt, branch: 'feat/a', base_sha: baseSha }, envCfg, localNodeExec);
    assert.equal(add.code, 0, JSON.stringify(add.out));
    assert.equal((add.out as { ok: boolean }).ok, true, JSON.stringify(add.out));
    assert.equal(git(wt, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feat/a');
    const again = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wt, branch: 'feat/a', base_sha: baseSha }, envCfg, localNodeExec);
    assert.equal((again.out as { ok: boolean }).ok, true, JSON.stringify(again.out));
    const norm = (p: string) => { const abs = path.resolve(p); let r = abs; try { r = fs.realpathSync.native(abs); } catch {} return process.platform === 'win32' ? r.toLowerCase() : r; };
    assert.equal(norm((again.out as { worktree: string }).worktree), norm(wt));
    const clash = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wt, branch: 'feat/b', base_sha: baseSha }, envCfg, localNodeExec);
    assert.equal((clash.out as { ok: boolean }).ok, false);
    assert.match(String((clash.out as { error?: string }).error), /existing path conflict/);
    const decoyWt = path.join(wts, 'decoy');
    fs.mkdirSync(decoyWt, { recursive: true });
    git(decoyWt, ['init', '-b', 'feat/a']);
    const decoyRes = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: decoyWt, branch: 'feat/a', base_sha: baseSha }, envCfg, localNodeExec);
    assert.equal((decoyRes.out as { ok: boolean }).ok, false);
    assert.match(String((decoyRes.out as { error?: string }).error), /existing path conflict/);
    git(wt, ['commit', '--allow-empty', '-m', 'advance feat/a']);
    const staleBranch = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: path.join(wts, 'feat-a-dup'), branch: 'feat/a', base_sha: baseSha }, envCfg, localNodeExec);
    assert.equal((staleBranch.out as { ok: boolean }).ok, false);
    assert.match(String((staleBranch.out as { error?: string }).error), /different commit/);
    const escape = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: path.join(root, 'escaped'), branch: 'feat/z', base_sha: baseSha }, envCfg, localNodeExec);
    assert.equal((escape.out as { ok: boolean }).ok, false);
    assert.match(String((escape.out as { error?: string }).error), /escapes allowed root/);
    const dotdot = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: path.join(wts, '..', 'escaped2'), branch: 'feat/z', base_sha: baseSha }, envCfg, localNodeExec);
    assert.equal((dotdot.out as { ok: boolean }).ok, false);
    assert.match(String((dotdot.out as { error?: string }).error), /escapes allowed root/);
    const badBranch = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: path.join(wts, 'other'), branch: '../x', base_sha: baseSha }, envCfg, localNodeExec);
    assert.equal((badBranch.out as { ok: boolean; error?: string }).ok, false);
    assert.match(String((badBranch.out as { error?: string }).error), /invalid branch/);
    const badSha = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: path.join(wts, 'other'), branch: 'feat/c', base_sha: 'abc' }, envCfg, localNodeExec);
    assert.equal((badSha.out as { ok: boolean }).ok, false);
    assert.match(String((badSha.out as { error?: string }).error), /invalid base_sha/);
  } finally {
    try { git(repo, ['worktree', 'remove', '--force', path.join(wts, 'feat-a')]); } catch { /* already gone */ }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('adapter hostProbe and ensureWorktree cover local git and remote runner JSON', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-adapter-admit-'));
  try {
    const { repo, baseSha } = setupRepo(root);
    const local = new LocalRunnerAdapter(bareCfg(), { repoDir: repo });
    const snap = await local.hostProbe('local');
    assert.ok(snap);
    assert.equal(snap.host, 'local');
    assert.ok(snap.mem_total_gib > 0);
    assert.ok(snap.cpu_cores >= 1);
    if (process.platform === 'win32') {
      assert.equal(snap.load1, null);
      assert.equal(snap.load_ratio, null);
    }
    const wt = path.join(root, 'ensured');
    const made = await local.ensureWorktree('local', wt, 'feat/ensured', baseSha);
    assert.equal(made.ok, true, made.error);
    assert.equal(made.created, true);
    const again = await local.ensureWorktree('local', wt, 'feat/ensured', baseSha);
    assert.equal(again.ok, true, again.error);
    assert.equal(again.created, false);
    assert.equal(again.branch_created, false);
    git(repo, ['branch', 'feat/preexisting', baseSha]);
    const attachPre = await local.ensureWorktree('local', path.join(root, 'wt-preexisting'), 'feat/preexisting', baseSha);
    assert.equal(attachPre.ok, true, attachPre.error);
    assert.equal(attachPre.created, true);
    assert.equal(attachPre.branch_created, false);
    const clash = await local.ensureWorktree('local', wt, 'feat/other', baseSha);
    assert.equal(clash.ok, false);
    assert.match(clash.error ?? '', /conflict/);
    const decoyDir = path.join(root, 'decoy-local');
    fs.mkdirSync(decoyDir, { recursive: true });
    git(decoyDir, ['init', '-b', 'feat/ensured']);
    const decoyRes = await local.ensureWorktree('local', decoyDir, 'feat/ensured', baseSha);
    assert.equal(decoyRes.ok, false);
    git(wt, ['commit', '--allow-empty', '-m', 'advance local']);
    const staleBranch = await local.ensureWorktree('local', path.join(root, 'ensured-dup'), 'feat/ensured', baseSha);
    assert.equal(staleBranch.ok, false);
    assert.equal((await local.ensureWorktree('local', repo, 'feat/ensured', baseSha)).ok, false);
    assert.equal((await local.ensureWorktree('local', path.join(root, 'nope'), '../nope', baseSha)).error, 'invalid branch or base_sha');

    const seen: string[] = [];
    const exec: RunnerExec = async (_bin, args) => {
      const i = args.indexOf('--request');
      const op = i > 0 ? (args[i - 1] ?? '') : '';
      const payload = JSON.parse(fs.readFileSync(args[i + 1] ?? '', 'utf8')) as { host?: string; worktree?: string; branch?: string; base_sha?: string; ref?: string };
      seen.push(op);
      if (op === 'host-probe') {
        if (payload.host === 'down') return { code: null, stdout: '', stderr: 'timeout', timedOut: true };
        return { code: 0, stdout: JSON.stringify({ host: payload.host, sampled_at: '2026-01-01T00:00:00Z', mem_total_gib: 32, mem_avail_gib: 20, mem_used_pct: 37.5, cpu_cores: 8, load1: 0.4, load_ratio: 0.05, disk_avail_gib: 120, disk_used_pct: 40 }), stderr: '' };
      }
      if (op === 'resolve-ref') return { code: 0, stdout: JSON.stringify({ sha: 'ab'.repeat(20) }), stderr: '' };
      if (op === 'ensure-worktree') {
        assert.equal(payload.base_sha, 'c'.repeat(40));
        return { code: 0, stdout: JSON.stringify({ ok: true, worktree: payload.worktree }), stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };
    const remote = new LocalRunnerAdapter(bareCfg(), { exec, repoDir: repo });
    const remoteSnap = await remote.hostProbe('gpu-box');
    assert.equal(remoteSnap?.mem_total_gib, 32);
    assert.equal(remoteSnap?.zone, 'green');
    assert.equal(remoteSnap?.load_ratio, 0.05);
    assert.equal(await remote.hostProbe('down'), null);
    assert.equal(await remote.resolveRef('gpu-box', '/srv/repo', 'main'), 'ab'.repeat(20));
    assert.equal(await local.resolveRef('local', wt, 'f'.repeat(40)), null);
    const extRunner = new LocalRunnerAdapter({ ...bareCfg(), runner: { ...bareCfg().runner, command: 'custom-runner' } }, { exec, repoDir: repo });
    const extKeep = await extRunner.removeWorktreeSafe('gpu-box', '/srv/wt/a', 'feat/a', baseSha, [], undefined, undefined, false, true);
    assert.equal(extKeep.removed, false);
    assert.equal(extKeep.error, 'external_runner_keep_branch_unsupported');
    const ensured = await remote.ensureWorktree('gpu-box', '/srv/wt/a', 'feat/ok', 'c'.repeat(40));
    assert.equal(ensured.ok, true);
    assert.equal(ensured.worktree, '/srv/wt/a');
    assert.deepEqual(seen, ['host-probe', 'host-probe', 'resolve-ref', 'ensure-worktree']);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('v0.2.8 local-runner supports review_diff_mode inline and Orca-aligned 5-CLI presets symmetrically', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-028-presets-'));
  const origUserCfg = process.env.HUFU_USER_CONFIG;
  const origPath = process.env.PATH;
  try {
    const { repo, baseSha } = setupRepo(root);
    const wt = path.join(root, 'wt-inline');
    git(repo, ['worktree', 'add', '-b', 'feat/inline', wt, baseSha]);
    const leakInDiff = `ghp_${'z'.repeat(24)}`;
    const localJsonSecret = 'local-json-\\"secret-5566';
    const localBearerSecret = 'LocalBearerWrappedTokenValue99';
    const localBearerTail = 'LocalBearerSecondLineTail88';
    const localPemBody = 'LOCAL_PEM_BODY_SECRET_AABBCC';
    fs.writeFileSync(
      path.join(wt, 'app.txt'),
      `secret=${leakInDiff}\n{"api_key": "${localJsonSecret}"}\nAuthorization: Bearer\n  ${localBearerSecret}\n  ${localBearerTail}\n-----BEGIN RSA PRIVATE KEY-----\n${localPemBody}\n-----END RSA PRIVATE KEY-----\n${'row\n'.repeat(300)}END_MARKER\n`,
    );
    git(wt, ['add', 'app.txt']);
    git(wt, ['commit', '-m', 'inline payload']);
    const headSha = git(wt, ['rev-parse', 'HEAD']);

    const captureCli = path.join(root, 'capture-cli.mjs');
    fs.writeFileSync(captureCli, `
import fs from 'node:fs';
const args = process.argv.slice(2);
const mode = args[0];
const stdinData = mode === 'stdin' ? fs.readFileSync(0, 'utf8') : '';
const fileIdx = args.indexOf('--prompt-file');
const fileData = fileIdx >= 0 && args[fileIdx + 1] ? fs.readFileSync(args[fileIdx + 1], 'utf8') : '';
const rec = { argv: args, stdinData, fileData };
fs.writeFileSync(process.env.CAPTURE_OUT, JSON.stringify(rec));
console.log('VERDICT: PASS');
`);
    const userCfg = path.join(root, 'user.json');
    fs.writeFileSync(userCfg, JSON.stringify({
      schema_version: 1,
      runner: {
        command: 'builtin',
        executors: {
          'loc-inline-stdin': { command: captureCli, review_args: ['stdin'], family: 'openai', prompt_mode: 'stdin', review_diff_mode: 'inline', review_diff_max_bytes: 1024, env_passthrough: ['CAPTURE_OUT'] },
          'loc-inline-file': { command: captureCli, review_args: ['file', '--prompt-file', '{prompt_file}'], family: 'grok', prompt_mode: 'file', review_diff_mode: 'inline', review_diff_max_bytes: 1024, env_passthrough: ['CAPTURE_OUT'] },
        },
      },
    }));
    process.env.HUFU_USER_CONFIG = userCfg;
    const cfg = loadConfig(repo);
    const adapter = createAdapter(cfg, { repoDir: repo });
    const promptPath = path.join(root, 'rev.md');
    fs.writeFileSync(promptPath, '# Review Prompt\n', 'utf8');
    const poll = (id: string, receipt: string): Promise<DispatchObservation> => settleStatus(adapter, id, receipt, (remote) => remote === 'dead');

    const outStdin = path.join(root, 'cap-stdin.json');
    process.env.CAPTURE_OUT = outStdin;
    const recStdin = path.join(root, 'r1', 'receipt.json');
    await adapter.start({ schema_version: 1, ticket_id: 'T-IN', dispatch_id: 'd-in-stdin', revision: 1, host: 'local', worktree: wt, branch: 'feat/inline', prompt_path: promptPath, receipt_path: recStdin, executor: 'loc-inline-stdin', role: 'review', base_sha: baseSha, head_sha: headSha });
    const obsStdin = await poll('d-in-stdin', recStdin);
    assert.equal(obsStdin.review?.verdict, 'pass');
    const cap1 = JSON.parse(fs.readFileSync(outStdin, 'utf8')) as { stdinData: string };
    assert.match(cap1.stdinData, /## Inline Diff/);
    assert.match(cap1.stdinData, /diff truncated at 1024 bytes/);
    assert.equal(cap1.stdinData.includes('END_MARKER'), false);
    assert.equal(cap1.stdinData.includes(leakInDiff), false);
    assert.equal(cap1.stdinData.includes('secret-5566'), false);
    assert.equal(cap1.stdinData.includes(localBearerSecret), false);
    assert.equal(cap1.stdinData.includes(localBearerTail), false);
    assert.equal(cap1.stdinData.includes(localPemBody), false);

    const outFile = path.join(root, 'cap-file.json');
    process.env.CAPTURE_OUT = outFile;
    const recFile = path.join(root, 'r2', 'receipt.json');
    await adapter.start({ schema_version: 1, ticket_id: 'T-IN', dispatch_id: 'd-in-file', revision: 1, host: 'local', worktree: wt, branch: 'feat/inline', prompt_path: promptPath, receipt_path: recFile, executor: 'loc-inline-file', role: 'review', base_sha: baseSha, head_sha: headSha });
    const obsFile = await poll('d-in-file', recFile);
    assert.equal(obsFile.review?.verdict, 'pass');
    const cap2 = JSON.parse(fs.readFileSync(outFile, 'utf8')) as { fileData: string };
    assert.match(cap2.fileData, /## Inline Diff/);
    assert.equal(cap2.fileData.includes(leakInDiff), false);

    const recBad = path.join(root, 'r3', 'receipt.json');
    await adapter.start({ schema_version: 1, ticket_id: 'T-IN', dispatch_id: 'd-in-bad', revision: 1, host: 'local', worktree: wt, branch: 'feat/inline', prompt_path: promptPath, receipt_path: recBad, executor: 'loc-inline-stdin', role: 'review', base_sha: '0'.repeat(40), head_sha: headSha });
    const obsBad = await poll('d-in-bad', recBad);
    assert.equal(obsBad.error_code, 'SPAWN_FAIL');

    const sharedSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'runner-shared.ts'), 'utf8');
    const localSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'local-runner.ts'), 'utf8');
    const sshSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'ssh-runner.ts'), 'utf8');
    assert.match(sharedSrc, /--dangerously-bypass-approvals-and-sandbox/);
    assert.match(sharedSrc, /--ephemeral/);
    assert.match(sharedSrc, /--dangerously-skip-permissions/);
    assert.match(sharedSrc, /@\{prompt_file\}/);
    for (const src of [localSrc, sshSrc]) {
      assert.match(src, /executorPreset/);
      assert.match(src, /review_diff_mode.*inline/);
    }
  } finally {
    delete process.env.CAPTURE_OUT;
    if (origUserCfg === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = origUserCfg;
    if (origPath === undefined) delete process.env.PATH; else process.env.PATH = origPath;
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('v0.2.8 REMOTE_TS redacts quoted/JSON secrets before inline truncation and resolves UTF-8 refs from repo_dir', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-remote-inline-'));
  try {
    const { repo, baseSha } = setupRepo(root);
    const wt = path.join(root, 'wt-remote');
    const runsDir = path.join(root, 'runs');
    const unrelatedDir = path.join(root, 'unrelated');
    fs.mkdirSync(unrelatedDir, { recursive: true });
    git(repo, ['worktree', 'add', '-b', 'feat/中文', wt, baseSha]);
    const qSecret = 'quoted-\\"secret-1234';
    const sqSecret = 'single-quoted-9876';
    const glToken = `glpat_${'x'.repeat(20)}`.replace('glpat_', 'glpat-');
    const bearerBody = 'RemoteBearerWrappedTokenValue88';
    const bearerTail = 'RemoteBearerSecondLineTail77';
    const pemBody = 'REMOTE_PEM_BODY_SECRET_112233';
    const slackTok = 'xoxb-123456789012-1234567890123-AbCdEfGhIjKlMnOp';
    fs.writeFileSync(
      path.join(wt, 'secrets.json'),
      `{\n  "api_key": "${qSecret}",\n  "note": "TOKEN='${sqSecret}'",\n  "pat": "${glToken}",\n  "slack": "${slackTok}"\n}\nAuthorization: Bearer ShOrT1234\n  continue\n  const ok_keep = 1;\nAuthorization: Bearer ShOrT1234\ncontinue\nAuthorization: Bearer\n  sampletail\nAPI_KEY=\n  sshKvNextLine\nAPI_KEY=\n  ssh7\nAuthorization: Bearer ${glToken}\n  remWrapTail88\nAPI_KEY=${glToken}\n  remKvTail99\nAuthorization: Bearer\n  ${bearerBody}\n  ${bearerTail}\n-----BEGIN RSA PRIVATE KEY-----\n${pemBody}\n-----END RSA PRIVATE KEY-----\n${'pad_line\n'.repeat(120)}END_MARKER\n`,
    );
    git(wt, ['add', 'secrets.json']);
    git(wt, ['commit', '-m', 'add inline secrets']);
    const headSha = git(wt, ['rev-parse', 'HEAD']);

    const outFile = path.join(root, 'remote-stdin.txt');
    const captureScript = path.join(root, 'cap-remote.mjs');
    fs.writeFileSync(
      captureScript,
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(outFile)}, fs.readFileSync(0, 'utf8'));\nconsole.log('VERDICT: PASS');\n`,
    );
    const envCfg = {
      sshHosts: {
        'gpu-box': { ssh_host: 'compute.example.internal', runs_dir: runsDir, repo_dir: repo, worktrees_root: root },
      },
      executors: {
        'rev-inline': {
          command: process.execPath,
          args: [captureScript],
          review_args: [captureScript],
          prompt_mode: 'stdin' as const,
          review_diff_mode: 'inline' as const,
          review_diff_max_bytes: 1024,
        },
      },
    };

    const utf8Ref = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: unrelatedDir, ref: 'feat/中文' }, envCfg, localNodeExec);
    assert.equal(utf8Ref.code, 0);
    assert.equal((utf8Ref.out as { sha: string | null }).sha, headSha);

    // Branch priority over same-named lightweight tag
    git(repo, ['tag', 'same-ref', baseSha]);
    git(repo, ['branch', 'same-ref', headSha]);
    const branchFirst = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: unrelatedDir, ref: 'same-ref' }, envCfg, localNodeExec);
    assert.equal((branchFirst.out as { sha: string | null }).sha, headSha);

    // ensure-worktree (created+branch_created, reuse, attach existing branch) and gc keep_branch
    const wtNew = path.join(root, 'wt-ssh-new');
    const ew1 = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wtNew, branch: 'feat/ssh-new', base_sha: baseSha }, envCfg, localNodeExec);
    assert.deepEqual(ew1.out, { ok: true, worktree: fs.realpathSync.native(wtNew), created: true, branch_created: true });
    const ew2 = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wtNew, branch: 'feat/ssh-new', base_sha: baseSha }, envCfg, localNodeExec);
    assert.deepEqual(ew2.out, { ok: true, worktree: fs.realpathSync.native(wtNew), created: false, branch_created: false });
    const gcDrop = await runSshOp('gc', { host: 'gpu-box', worktree: wtNew, branch: 'feat/ssh-new', expected_sha: baseSha, target_branch: 'main', allowed_ignored_dirs: [] }, envCfg, localNodeExec);
    assert.equal((gcDrop.out as { removed: boolean }).removed, true);

    git(repo, ['branch', 'feat/pre-branch', baseSha]);
    const wtAttach = path.join(root, 'wt-ssh-attach');
    const ew3 = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wtAttach, branch: 'feat/pre-branch', base_sha: baseSha }, envCfg, localNodeExec);
    assert.deepEqual(ew3.out, { ok: true, worktree: fs.realpathSync.native(wtAttach), created: true, branch_created: false });
    const gcKeep = await runSshOp('gc', { host: 'gpu-box', worktree: wtAttach, branch: 'feat/pre-branch', expected_sha: baseSha, target_branch: 'main', keep_branch: true, allowed_ignored_dirs: [] }, envCfg, localNodeExec);
    assert.equal((gcKeep.out as { removed: boolean }).removed, true);
    assert.equal(fs.existsSync(wtAttach), false);
    assert.equal(git(repo, ['rev-parse', '--verify', 'refs/heads/feat/pre-branch']), baseSha);

    const promptPath = path.join(root, 'rev-prompt.md');
    const receiptPath = path.join(root, 'receipt.json');
    fs.writeFileSync(promptPath, '# Remote Review\n', 'utf8');
    const started = await runSshOp('start', {
      dispatch_id: 'T-REM:review:rev-inline:1',
      host: 'gpu-box',
      worktree: wt,
      branch: 'feat/中文',
      prompt_path: promptPath,
      receipt_path: receiptPath,
      executor: 'rev-inline',
      role: 'review',
      base_sha: baseSha,
      head_sha: headSha,
    }, envCfg, localNodeExec);
    assert.equal(started.code, 0, JSON.stringify(started.out));
    await waitUntil(() => fs.existsSync(outFile), 15000);
    const captured = fs.readFileSync(outFile, 'utf8');
    assert.match(captured, /## Inline Diff/);
    assert.match(captured, /diff truncated at 1024 bytes/);
    assert.match(captured, /\[REDACTED\]/);
    assert.equal(captured.includes('secret-1234'), false);
    assert.equal(captured.includes(sqSecret), false);
    assert.equal(captured.includes(glToken), false);
    assert.equal(captured.includes(bearerBody), false);
    assert.equal(captured.includes(bearerTail), false);
    assert.equal(captured.includes('sampletail'), false);
    assert.equal(captured.includes('sshKvNextLine'), false);
    assert.equal(captured.includes('ssh7'), false);
    assert.equal(captured.includes('remWrapTail88'), false);
    assert.equal(captured.includes('remKvTail99'), false);
    assert.equal(captured.includes(pemBody), false);
    assert.equal(captured.includes(slackTok), false);
    assert.equal(captured.includes('const ok_keep = 1;'), true);
    assert.equal(captured.includes('continue'), true);
    assert.equal(captured.includes('END_MARKER'), false);

    // SSH `-Bearer` deletion side + `-API_KEY="unclosed` cross-side regression
    fs.writeFileSync(path.join(wt, 'del_test.txt'), 'Bearer sshDeletedBearer99\nAPI_KEY="sshUnclosedDel1\nfoo-Bearer keepNotHeader\n', 'utf8');
    git(wt, ['add', 'del_test.txt']);
    git(wt, ['commit', '-m', 'add del_test']);
    const delBase = git(wt, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(wt, 'del_test.txt'), 'keptAfterDelBearer\nAPI_KEY="sshAddedSec2"\nfoo-Bearer keepNotHeader\n', 'utf8');
    git(wt, ['add', 'del_test.txt']);
    git(wt, ['commit', '-m', 'replace del_test']);
    const delHead = git(wt, ['rev-parse', 'HEAD']);
    const outDel = path.join(root, 'remote-del.txt');
    const capDelScript = path.join(root, 'cap-del.mjs');
    fs.writeFileSync(capDelScript, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(outDel)}, fs.readFileSync(0, 'utf8'));\nconsole.log('VERDICT: PASS');\n`);
    const envDel = { ...envCfg, executors: { 'rev-inline': { ...envCfg.executors['rev-inline'], args: [capDelScript], review_args: [capDelScript] } } };
    const stDel = await runSshOp('start', { dispatch_id: 'T-REM:review:rev-inline:2', host: 'gpu-box', worktree: wt, branch: 'feat/中文', prompt_path: promptPath, receipt_path: path.join(root, 'receipt-del.json'), executor: 'rev-inline', role: 'review', base_sha: delBase, head_sha: delHead }, envDel, localNodeExec);
    assert.equal(stDel.code, 0, JSON.stringify(stDel.out));
    await waitUntil(() => fs.existsSync(outDel), 15000);
    const capDel = fs.readFileSync(outDel, 'utf8');
    assert.equal(capDel.includes('sshDeletedBearer99'), false);
    assert.equal(capDel.includes('sshUnclosedDel1'), false);
    assert.equal(capDel.includes('sshAddedSec2'), false);
    assert.equal(capDel.includes('keptAfterDelBearer'), true);
    assert.equal(capDel.includes('foo-Bearer keepNotHeader'), true);

    // SSH resolve-ref strictly requires host_cfg.repo_dir
    const missingRepoDir = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: repo, ref: 'HEAD' }, { sshHosts: { 'gpu-box': { ssh_host: 'compute.example.internal', runs_dir: runsDir } }, executors: envCfg.executors }, localNodeExec);
    assert.equal((missingRepoDir.out as { sha: string | null }).sha, null);

    // Safe multi-line inline redaction parity: -Bearer line-start, `<8` char KV_NEXT_LINE, single-line unclosed quotes, +continue & opposite-sign preservation
    const sampleDiff = [
      '-Bearer deletedSecretToken99',
      '+keptCodeLine',
      '+foo-Bearer keepNotHeader',
      '+Authorization: Bearer AbCdEf123456',
      '+continue',
      '+  const x = 1;',
      '+Authorization: Bearer',
      '+  sampletail',
      '+API_KEY=',
      '+short5',
      '+API_KEY=',
      '+  kvNextLineOnly',
      '-API_KEY="unclosedDel1',
      '+API_KEY="addedRealSec2"',
      '-API_KEY=oldSecret1',
      '+newlowercase',
      '-API_KEY=',
      '+keptaddedline',
      '+API_KEY=partOne\\',
      '\\ No newline at end of file',
      '+partTwoSecret99',
      `+API_KEY=${glToken}\\`,
      '+  kvTailAfterGlpat77',
      `+Authorization: Bearer ${glToken}`,
      '+  bearerTailAfterGlpat66',
      '+SLACK_HDR=xoxb-123456789012-1234567890123-AbCdEfGhIjKlMnOp',
      '+NEXT_VAR=public_ok_value',
    ].join('\n');
    const localRedacted = redactInlineDiff(sampleDiff);
    assert.equal(localRedacted.includes('deletedSecretToken99'), false);
    assert.match(localRedacted, /\r?\n\+keptCodeLine(?:\r?\n|$)/);
    assert.match(localRedacted, /\+foo-Bearer keepNotHeader/);
    assert.match(localRedacted, /\r?\n\+continue(?:\r?\n|$)/);
    assert.match(localRedacted, /\+\s+const x = 1;/);
    assert.equal(localRedacted.includes('sampletail'), false);
    assert.equal(localRedacted.includes('short5'), false);
    assert.equal(localRedacted.includes('kvNextLineOnly'), false);
    assert.equal(localRedacted.includes('unclosedDel1'), false);
    assert.equal(localRedacted.includes('addedRealSec2'), false);
    assert.equal(localRedacted.includes('oldSecret1'), false);
    assert.match(localRedacted, /\r?\n\+newlowercase(?:\r?\n|$)/);
    assert.match(localRedacted, /\r?\n\+keptaddedline(?:\r?\n|$)/);
    assert.equal(localRedacted.includes('partOne'), false);
    assert.equal(localRedacted.includes('partTwoSecret99'), false);
    assert.equal(localRedacted.includes('kvTailAfterGlpat77'), false);
    assert.equal(localRedacted.includes('bearerTailAfterGlpat66'), false);
    assert.equal(localRedacted.includes('xoxb-123456789012'), false);
    assert.match(localRedacted, /NEXT_VAR=public_ok_value/);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

type RawReceipt = {
  worker_duration_ms?: number;
  model_version?: string;
  thinking?: string;
  error_code?: string;
  retry_after_sec?: number;
  kind?: string;
  exit_code?: number | null;
  remote?: string;
  summary?: string;
  review?: { verdict?: string; verdict_invalid?: boolean };
};

test('runner receipt records real duration and model metadata, ignores non-header 429, and marks invalid verdicts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-lr-meta-'));
  const prevUserCfg = process.env.HUFU_USER_CONFIG;
  try {
    const { repo, wt, baseSha } = setupRepo(root);
    const mockCli = path.join(root, 'mock-meta.mjs');
    fs.writeFileSync(mockCli, `
import fs from 'node:fs';
const mode = process.argv[2];
try { fs.readFileSync(0, 'utf8'); } catch {}
if (mode === 'meta') {
  const until = Date.now() + 200;
  while (Date.now() < until) {}
  console.log('meta ok');
} else if (mode === 'fast') {
  console.log('fast ok');
} else if (mode === 'noise') {
  console.log('stdout test log HTTP 429 and rate limit discussion');
  console.error([
    'not ok 1 - assertion output mentions HTTP 429',
    '# Subtest: rate limit',
    'diff --git a/src/app.ts b/src/app.ts',
    '+ too many requests',
    'AssertionError: quota exceeded while comparing output',
    '  error: \\'HTTP 429\\'',
    '  actual: 429',
    'code discussion: rate limit is not a CLI error header',
    'Error: tests failed',
  ].join('\\n'));
  process.exit(1);
} else if (mode === 'quota-tail') {
  console.log('stdout test log still mentions HTTP 429');
  console.error('not ok 1 - fixture mentions HTTP 429\\nHTTP 429 Too Many Requests');
  process.exit(1);
} else if (mode === 'quota-buried') {
  console.error('HTTP 429 Too Many Requests\\n' + 'x'.repeat(3000));
  process.exit(1);
} else if (mode === 'quota-json') {
  console.error('{"type":"error","error":{"message":"429 rate limit"}}');
  process.exit(1);
} else if (mode === 'ok429') {
  console.error('HTTP 429 Too Many Requests');
  console.log('completed despite log text');
} else if (mode === 'ask') {
  console.log('need a human\\nVERDICT: ASK');
} else if (mode === 'ask-json') {
  console.log('{"verdict":"ask"}');
} else if (mode === 'ask-bad') {
  console.log('ambiguous output without a verdict header');
} else if (mode === 'pass') {
  console.log('looks good\\nVERDICT: PASS');
} else if (mode === 'secret-tail') {
  const secret = 'supersecretvalue';
  const tail = 'Z'.repeat(1182);
  process.stdout.write('H'.repeat(400) + 'API_KEY=' + secret + '\\n' + tail);
  } else if (mode === 'argv') {
  console.log(JSON.stringify({ argv: process.argv.slice(2) }));
} else if (mode === 'longline') {
  console.log('a'.repeat(16000) + ' ok');
} else {
  console.error('unknown mode ' + mode);
  process.exit(2);
}
`);
    const userCfg = path.join(root, 'user-config.json');
    fs.writeFileSync(userCfg, JSON.stringify({
      schema_version: 1,
      runner: {
        command: 'builtin',
        executors: {
          'meta-over': { command: mockCli, args: ['meta'], model: 'fixture-runner-model', thinking: 'low', family: 'claude', prompt_mode: 'stdin' },
          'meta-arg': { command: mockCli, args: ['fast', '--model', 'fixture-arg-model'], thinking: 'med', family: 'claude', prompt_mode: 'stdin' },
          'meta-flag': { command: mockCli, args: ['argv', '--model', 'actual-m'], model: 'default-m', thinking: 'low', family: 'claude', prompt_mode: 'stdin' },
          'meta-eq': { command: mockCli, args: ['argv', '--model=actual-m'], model: 'default-m', family: 'claude', prompt_mode: 'stdin' },
          'meta-req': { command: mockCli, args: ['argv'], model: 'actual-m', family: 'claude', prompt_mode: 'stdin' },
          'meta-dd': { command: mockCli, args: ['argv', '--', '--model=literal-prompt'], model: 'configured-m', family: 'openai', prompt_mode: 'stdin' },
          'long-local': { command: mockCli, args: ['longline'], family: 'claude', prompt_mode: 'stdin' },
          'code-noise': { command: mockCli, args: ['noise'], family: 'claude', prompt_mode: 'stdin' },
          'code-quota-tail': { command: mockCli, args: ['quota-tail'], family: 'claude', prompt_mode: 'stdin' },
          'code-quota-buried': { command: mockCli, args: ['quota-buried'], family: 'claude', prompt_mode: 'stdin' },
          'code-quota-json': { command: mockCli, args: ['quota-json'], family: 'claude', prompt_mode: 'stdin' },
          'code-ok429': { command: mockCli, args: ['ok429'], family: 'claude', prompt_mode: 'stdin' },
          'rev-ask': { command: mockCli, review_args: ['ask'], model: 'fixture-review-model', thinking: 'low', family: 'openai', prompt_mode: 'stdin' },
          'rev-ask-json': { command: mockCli, review_args: ['ask-json'], family: 'openai', prompt_mode: 'stdin' },
          'rev-ask-bad': { command: mockCli, review_args: ['ask-bad'], family: 'gemini', prompt_mode: 'stdin' },
          'rev-pass': { command: mockCli, review_args: ['pass'], family: 'openai', prompt_mode: 'stdin' },
          'code-secret': { command: mockCli, args: ['secret-tail'], family: 'claude', prompt_mode: 'stdin' },
        },
      },
    }));
    process.env.HUFU_USER_CONFIG = userCfg;
    fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({ schema_version: 1, tracker: { kind: 'local', target_branch: 'main' } }));
    const cfg = loadConfig(repo);
    const adapter = createAdapter(cfg, { repoDir: repo });
    const promptPath = path.join(root, 'prompt.md');
    fs.writeFileSync(promptPath, 'run test');
    const readRaw = (p: string): RawReceipt => JSON.parse(fs.readFileSync(p, 'utf8')) as RawReceipt;
    const argvOf = (raw: RawReceipt): string[] => (JSON.parse(raw.summary ?? '{}') as { argv?: string[] }).argv ?? [];
    // 独立派发先一并登记（有界并发），原位置只负责等待与断言；等待前必须先确认该派发已发出。
    const launch = pooled(4), launched = new Map<string, Promise<unknown>>();
    const poll = async (id: string, receipt: string): Promise<DispatchObservation> => { await launched.get(id); return settleStatus(adapter, id, receipt, (remote) => remote !== 'alive', 15000); };
    const start = (id: string, executor: string, role: 'impl' | 'review', extra: { thinking?: string; head_sha?: string; model?: string } = {}) => {
      const receipt = path.join(root, id, 'receipt.json');
      launched.set(id, launch(() => adapter.start({
        schema_version: 1, ticket_id: 'T-META', dispatch_id: id, revision: 1, host: 'local', worktree: wt, branch: 'feat/local',
        prompt_path: promptPath, receipt_path: receipt, executor, role, ...extra,
      })));
      return receipt;
    };

    // 以下派发互不依赖（纯输出型夹具、各自独立的回执目录），先全部发出；带计时断言的 d-longlocal 保持原位串行。
    const rMeta = start('d-meta', 'meta-over', 'impl', { thinking: 'high' });
    const rArg = start('d-arg', 'meta-arg', 'impl');
    const rFlag = start('d-flag', 'meta-flag', 'impl', { model: 'default-m' });
    const rEq = start('d-eq', 'meta-eq', 'impl', { model: 'default-m' });
    const rReq = start('d-reqm', 'meta-req', 'impl', { model: 'default-m' });
    const rNoise = start('d-noise', 'code-noise', 'impl');
    const rBuried = start('d-buried', 'code-quota-buried', 'impl');
    const rOk = start('d-ok429', 'code-ok429', 'impl');
    const rQuota = start('d-quota', 'code-quota-tail', 'impl');
    const rJson = start('d-qjson', 'code-quota-json', 'impl');
    const rAsk = start('d-ask', 'rev-ask', 'review', { thinking: 'max', head_sha: baseSha });
    const rAskJson = start('d-ask-json', 'rev-ask-json', 'review', { head_sha: baseSha });
    const rBad = start('d-ask-bad', 'rev-ask-bad', 'review', { head_sha: baseSha });
    const rPass = start('d-pass', 'rev-pass', 'review', { head_sha: baseSha });
    const rSecret = start('d-secret', 'code-secret', 'impl');

    const obsMeta = await poll('d-meta', rMeta);
    const rawMeta = readRaw(rMeta);
    assert.equal(obsMeta.kind, 'done');
    assert.equal(obsMeta.model_version, 'fixture-runner-model');
    assert.equal(obsMeta.thinking, 'high');
    assert.equal(rawMeta.model_version, 'fixture-runner-model');
    assert.equal(rawMeta.thinking, 'high');
    assert.equal(Number.isInteger(rawMeta.worker_duration_ms), true);
    assert.ok((rawMeta.worker_duration_ms ?? -1) >= 100, `worker_duration_ms=${rawMeta.worker_duration_ms}`);

    const obsArg = await poll('d-arg', rArg);
    const rawArg = readRaw(rArg);
    assert.equal(obsArg.kind, 'done');
    assert.equal(rawArg.model_version, 'fixture-arg-model');
    assert.equal(rawArg.thinking, 'med');
    assert.equal(obsArg.model_version, 'fixture-arg-model');
    assert.equal(obsArg.thinking, 'med');
    assert.equal(Number.isInteger(rawArg.worker_duration_ms), true);
    assert.ok((rawArg.worker_duration_ms ?? -1) >= 0);

    const obsFlag = await poll('d-flag', rFlag);
    const rawFlag = readRaw(rFlag);
    assert.equal(obsFlag.kind, 'done');
    assert.equal(obsFlag.model_version, 'actual-m');
    assert.equal(rawFlag.model_version, 'actual-m');
    assert.equal(rawFlag.thinking, 'low');
    assert.deepEqual(argvOf(rawFlag), ['argv', '--model', 'actual-m']);

    const rawEq = readRaw(await poll('d-eq', rEq).then(() => rEq));
    assert.equal(rawEq.model_version, 'actual-m');
    assert.deepEqual(argvOf(rawEq), ['argv', '--model=actual-m']);

    const obsReq = await poll('d-reqm', rReq);
    const rawReq = readRaw(rReq);
    assert.equal(obsReq.model_version, 'actual-m');
    assert.equal(rawReq.model_version, 'actual-m');
    assert.deepEqual(argvOf(rawReq), ['argv', '--model', 'actual-m']);

    const obsNoise = await poll('d-noise', rNoise);
    const rawNoise = readRaw(rNoise);
    assert.equal(obsNoise.remote, 'dead');
    assert.equal(obsNoise.error_code, undefined, JSON.stringify(rawNoise));
    assert.equal(rawNoise.error_code, undefined);
    assert.equal(rawNoise.exit_code, 1);
    assert.equal(Object.hasOwn(rawNoise, 'model_version'), false);
    assert.equal(Object.hasOwn(rawNoise, 'thinking'), false);

    const obsBuried = await poll('d-buried', rBuried);
    assert.equal(obsBuried.error_code, undefined, JSON.stringify(readRaw(rBuried)));

    const obsOk = await poll('d-ok429', rOk);
    const rawOk = readRaw(rOk);
    assert.equal(obsOk.kind, 'done');
    assert.equal(obsOk.error_code, undefined);
    assert.equal(rawOk.error_code, undefined);

    const obsQuota = await poll('d-quota', rQuota);
    const rawQuota = readRaw(rQuota);
    assert.equal(obsQuota.error_code, 'QUOTA_FREEZE');
    assert.equal(obsQuota.retry_after_sec, 120);
    assert.equal(rawQuota.error_code, 'QUOTA_FREEZE');
    assert.equal(rawQuota.retry_after_sec, 120);

    const obsJson = await poll('d-qjson', rJson);
    assert.equal(obsJson.error_code, 'QUOTA_FREEZE');
    assert.equal(readRaw(rJson).retry_after_sec, 120);

    const obsAsk = await poll('d-ask', rAsk);
    const rawAsk = readRaw(rAsk);
    assert.equal(obsAsk.review?.verdict, 'ask');
    assert.equal(rawAsk.review?.verdict, 'ask');
    assert.equal(rawAsk.review?.verdict_invalid, false);
    assert.equal((obsAsk.review as { verdict_invalid?: boolean } | undefined)?.verdict_invalid, false);
    assert.equal(rawAsk.model_version, 'fixture-review-model');
    assert.equal(rawAsk.thinking, 'max');
    assert.equal(obsAsk.thinking, 'max');

    const obsAskJson = await poll('d-ask-json', rAskJson);
    const rawAskJson = readRaw(rAskJson);
    assert.equal(obsAskJson.review?.verdict, 'ask');
    assert.equal(rawAskJson.review?.verdict_invalid, false);

    const obsBad = await poll('d-ask-bad', rBad);
    const rawBad = readRaw(rBad);
    assert.equal(obsBad.review?.verdict, 'ask');
    assert.equal(rawBad.review?.verdict, 'ask');
    assert.equal(rawBad.review?.verdict_invalid, true);
    assert.equal((obsBad.review as { verdict_invalid?: boolean } | undefined)?.verdict_invalid, true);

    const rawPass = readRaw(await poll('d-pass', rPass).then(() => rPass));
    assert.equal(rawPass.review?.verdict, 'pass');
    assert.equal(rawPass.review?.verdict_invalid, false);

    const obsSecret = await poll('d-secret', rSecret);
    const rawSecret = readRaw(rSecret);
    const secretLog = fs.readFileSync(path.join(root, 'd-secret', 'output.log'), 'utf8');
    assert.equal(obsSecret.kind, 'done');
    assert.equal(secretLog.trim().slice(-1200).includes('supersecretvalue'), true);
    assert.equal(String(rawSecret.summary).includes('supersecretvalue'), false);
    assert.match(String(rawSecret.summary), /REDACTED/);
    assert.ok((rawSecret.summary ?? '').length <= 1200);

    const runsDir = path.join(root, 'ssh-runs');
    const sshEnv = {
      sshHosts: {
        'gpu-box': { ssh_host: 'compute.example.internal', runs_dir: runsDir },
        'think-box': { ssh_host: 'compute.example.internal', runs_dir: runsDir, thinking: 'host-tier' },
      },
      executors: {
        'meta-ssh': { command: process.execPath, args: [mockCli, 'meta'], model: 'fixture-spec-model', thinking: 'low', prompt_mode: 'stdin' as const, family: 'claude' },
        'noise-ssh': { command: process.execPath, args: [mockCli, 'noise'], prompt_mode: 'stdin' as const, family: 'claude' },
        'quota-ssh': { command: process.execPath, args: [mockCli, 'quota-tail'], prompt_mode: 'stdin' as const, family: 'claude' },
        'ask-ssh': { command: process.execPath, args: [mockCli, 'ask'], review_args: [mockCli, 'ask'], model: 'fixture-spec-model', thinking: 'low', prompt_mode: 'stdin' as const, family: 'openai' },
        'bad-ssh': { command: process.execPath, args: [mockCli, 'ask-bad'], review_args: [mockCli, 'ask-bad'], thinking: 'med', prompt_mode: 'stdin' as const, family: 'gemini' },
        'secret-ssh': { command: process.execPath, args: [mockCli, 'secret-tail'], prompt_mode: 'stdin' as const, family: 'claude' },
        'flag-ssh': { command: process.execPath, args: [mockCli, 'argv', '--model', 'actual-m'], model: 'default-m', prompt_mode: 'stdin' as const, family: 'claude' },
        'eq-ssh': { command: process.execPath, args: [mockCli, 'argv', '--model=actual-m'], model: 'default-m', prompt_mode: 'stdin' as const, family: 'claude' },
        'inject-ssh': { command: process.execPath, args: [mockCli, 'argv'], model: 'actual-m', prompt_mode: 'stdin' as const, family: 'claude' },
        'host-think': { command: process.execPath, args: [mockCli, 'argv', '--thinking', '{thinking}'], prompt_mode: 'stdin' as const, family: 'claude' },
        'host-spec': { command: process.execPath, args: [mockCli, 'argv', '--thinking', '{thinking}'], thinking: 'spec-tier', prompt_mode: 'stdin' as const, family: 'claude' },
        'dd-ssh': { command: process.execPath, args: [mockCli, 'argv', '--', '--model=literal-prompt'], model: 'configured-m', prompt_mode: 'stdin' as const, family: 'openai' },
        'effort-ssh': { command: process.execPath, args: [mockCli, 'argv', '--effort', 'low'], prompt_mode: 'stdin' as const, family: 'claude' },
        'no-think-ssh': { command: process.execPath, args: [mockCli, 'argv'], prompt_mode: 'stdin' as const, family: 'claude' },
        'long-ssh': { command: process.execPath, args: [mockCli, 'longline'], prompt_mode: 'stdin' as const, family: 'claude' },
      },
    };
    const sshRun = (did: string) => {
      const prefix = (did.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[._]+|[._]+$/g, '') || 'dispatch').slice(0, 64);
      const digest = crypto.createHash('sha256').update(did, 'utf8').digest('hex').slice(0, 16);
      return path.join(runsDir, `${prefix}_${digest}`);
    };
    const waitRemote = async (did: string): Promise<RawReceipt> => {
      const file = path.join(sshRun(did), 'receipt.json');
      let raw: RawReceipt = {};
      await waitUntil(() => {
        try { raw = readRaw(file); } catch { return false; }
        return raw.remote === 'dead' || raw.remote === 'unknown';
      }, 20000);
      return raw;
    };
    // 远端派发同样互不依赖：先经并发池发出，原位置只等待并断言；带 5s 计时断言的 dlongssh 保持原位串行。
    const sshLaunch = pooled(4);
    const sshStart = (did: string, executor: string, role: 'impl' | 'review', extra: Record<string, unknown> = {}, host = 'gpu-box') => sshLaunch(() => runSshOp('start', {
      dispatch_id: did, host, worktree: wt, branch: 'feat/local', prompt_path: promptPath,
      receipt_path: path.join(root, `${did}-local.json`), executor, role, ...extra,
    }, sshEnv, localNodeExec));
    const metaStartP = sshStart('dmeta', 'meta-ssh', 'impl', { model: 'fixture-req-model', thinking: 'high' });
    const noiseStartP = sshStart('dnoise', 'noise-ssh', 'impl');
    const quotaStartP = sshStart('dquota', 'quota-ssh', 'impl');
    const askStartP = sshStart('dask', 'ask-ssh', 'review', { model: 'fixture-req-model', thinking: 'high', head_sha: baseSha });
    const badStartP = sshStart('dbad', 'bad-ssh', 'review', { head_sha: baseSha });
    const flagStartP = sshStart('dflag', 'flag-ssh', 'impl', { model: 'default-m' });
    const eqStartP = sshStart('deq', 'eq-ssh', 'impl', { model: 'default-m' });
    const injectStartP = sshStart('dinject', 'inject-ssh', 'impl', { model: 'default-m' });
    const hostStartP = sshStart('dhost', 'host-think', 'impl', {}, 'think-box');
    const hostSpecStartP = sshStart('dhostspec', 'host-spec', 'impl', {}, 'think-box');
    const secretSshStartP = sshStart('dsecret', 'secret-ssh', 'impl');
    const ddSshStartP = sshStart('dddssh', 'dd-ssh', 'impl');
    const effortSshStartP = sshStart('deffort', 'effort-ssh', 'impl', {}, 'think-box');
    const noThinkSshStartP = sshStart('dnothink', 'no-think-ssh', 'impl', {}, 'think-box');

    const metaStart = await metaStartP;
    assert.equal(metaStart.code, 0, JSON.stringify(metaStart.out));
    const rawSshMeta = await waitRemote('dmeta');
    assert.equal(rawSshMeta.kind, 'done', JSON.stringify(rawSshMeta));
    assert.equal(rawSshMeta.model_version, 'fixture-spec-model');
    assert.equal(rawSshMeta.thinking, 'high');
    assert.equal(Number.isInteger(rawSshMeta.worker_duration_ms), true);
    assert.ok((rawSshMeta.worker_duration_ms ?? -1) >= 100, `ssh worker_duration_ms=${rawSshMeta.worker_duration_ms}`);
    const metaDir = sshRun('dmeta');
    assert.equal(fs.existsSync(runsDir), true);
    assert.equal(fs.existsSync(path.join(metaDir, 'worker.mjs')), true);
    assert.equal(fs.existsSync(path.join(metaDir, 'output.log')), true);
    assert.equal(fs.existsSync(path.join(metaDir, 'receipt.json')), true);
    if (process.platform !== 'win32') {
      const modeOf = (p: string) => fs.statSync(p).mode & 0o777;
      assert.equal(modeOf(runsDir), 0o700);
      assert.equal(modeOf(path.join(metaDir, 'worker.mjs')), 0o600);
      assert.equal(modeOf(path.join(metaDir, 'output.log')), 0o600);
      assert.equal(modeOf(path.join(metaDir, 'receipt.json')), 0o600);
    }

    const noiseStart = await noiseStartP;
    assert.equal(noiseStart.code, 0, JSON.stringify(noiseStart.out));
    const rawSshNoise = await waitRemote('dnoise');
    assert.equal(rawSshNoise.error_code, undefined, JSON.stringify(rawSshNoise));
    assert.equal(rawSshNoise.exit_code, 1);
    assert.equal(Object.hasOwn(rawSshNoise, 'model_version'), false);

    const quotaStart = await quotaStartP;
    assert.equal(quotaStart.code, 0, JSON.stringify(quotaStart.out));
    const rawSshQuota = await waitRemote('dquota');
    assert.equal(rawSshQuota.error_code, 'QUOTA_FREEZE', JSON.stringify(rawSshQuota));
    assert.equal(rawSshQuota.retry_after_sec, 120);

    const askStart = await askStartP;
    assert.equal(askStart.code, 0, JSON.stringify(askStart.out));
    const rawSshAsk = await waitRemote('dask');
    assert.equal(rawSshAsk.review?.verdict, 'ask', JSON.stringify(rawSshAsk));
    assert.equal(rawSshAsk.review?.verdict_invalid, false);
    assert.equal(rawSshAsk.model_version, 'fixture-spec-model');
    assert.equal(rawSshAsk.thinking, 'high');
    assert.equal(fs.existsSync(path.join(sshRun('dask'), 'review-summary.md')), true);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(sshRun('dask'), 'review-summary.md')).mode & 0o777, 0o600);

    const badStart = await badStartP;
    assert.equal(badStart.code, 0, JSON.stringify(badStart.out));
    const rawSshBad = await waitRemote('dbad');
    assert.equal(rawSshBad.review?.verdict, 'ask', JSON.stringify(rawSshBad));
    assert.equal(rawSshBad.review?.verdict_invalid, true);
    assert.equal(rawSshBad.thinking, 'med');
    assert.equal(Object.hasOwn(rawSshBad, 'model_version'), false);

    const flagStart = await flagStartP;
    assert.equal(flagStart.code, 0, JSON.stringify(flagStart.out));
    const rawSshFlag = await waitRemote('dflag');
    assert.equal(rawSshFlag.kind, 'done', JSON.stringify(rawSshFlag));
    assert.equal(rawSshFlag.model_version, 'actual-m');
    assert.deepEqual(argvOf(rawSshFlag), ['argv', '--model', 'actual-m']);

    const eqStart = await eqStartP;
    assert.equal(eqStart.code, 0, JSON.stringify(eqStart.out));
    const rawSshEq = await waitRemote('deq');
    assert.equal(rawSshEq.model_version, 'actual-m', JSON.stringify(rawSshEq));
    assert.deepEqual(argvOf(rawSshEq), ['argv', '--model=actual-m']);

    const injectStart = await injectStartP;
    assert.equal(injectStart.code, 0, JSON.stringify(injectStart.out));
    const rawSshInject = await waitRemote('dinject');
    assert.equal(rawSshInject.model_version, 'actual-m', JSON.stringify(rawSshInject));
    assert.deepEqual(argvOf(rawSshInject), ['argv', '--model', 'actual-m']);

    const hostStart = await hostStartP;
    assert.equal(hostStart.code, 0, JSON.stringify(hostStart.out));
    const rawSshHost = await waitRemote('dhost');
    assert.equal(rawSshHost.thinking, 'host-tier', JSON.stringify(rawSshHost));
    assert.equal(Object.hasOwn(rawSshHost, 'model_version'), false);
    assert.deepEqual(argvOf(rawSshHost), ['argv', '--thinking', 'host-tier']);

    const hostSpecStart = await hostSpecStartP;
    assert.equal(hostSpecStart.code, 0, JSON.stringify(hostSpecStart.out));
    const rawSshHostSpec = await waitRemote('dhostspec');
    assert.equal(rawSshHostSpec.thinking, 'spec-tier', JSON.stringify(rawSshHostSpec));
    assert.deepEqual(argvOf(rawSshHostSpec), ['argv', '--thinking', 'spec-tier']);

    const secretSshStart = await secretSshStartP;
    assert.equal(secretSshStart.code, 0, JSON.stringify(secretSshStart.out));
    const rawSshSecret = await waitRemote('dsecret');
    const sshSecretLog = fs.readFileSync(path.join(sshRun('dsecret'), 'output.log'), 'utf8');
    assert.equal(rawSshSecret.kind, 'done', JSON.stringify(rawSshSecret));
    assert.equal(sshSecretLog.trim().slice(-1200).includes('supersecretvalue'), true);
    assert.equal(String(rawSshSecret.summary).includes('supersecretvalue'), false);
    assert.match(String(rawSshSecret.summary), /REDACTED/);
    assert.ok((rawSshSecret.summary ?? '').length <= 1200);

    // End-of-options '--' must not block model injection, and --effort/host thinking must match actual argv
    const t0Redact = performance.now();
    const fastLong = redactInlineDiff(`${'a'.repeat(64000)} token=secret123456`);
    assert.ok(performance.now() - t0Redact < 500, '64KB single-line redaction should be fast');
    assert.equal(fastLong.includes('secret123456'), false);

    const rDd = await start('d-dd', 'meta-dd', 'impl', { model: 'req-ignored' });
    const rawDd = readRaw(await poll('d-dd', rDd).then(() => rDd));
    assert.equal(rawDd.model_version, 'configured-m');
    assert.deepEqual(argvOf(rawDd), ['argv', '--model', 'configured-m', '--', '--model=literal-prompt']);

    const t0LocalLong = Date.now();
    const rLongLocal = await start('d-longlocal', 'long-local', 'impl');
    const rawLongLocal = readRaw(await poll('d-longlocal', rLongLocal).then(() => rLongLocal));
    assert.equal(rawLongLocal.kind, 'done');
    assert.ok(Date.now() - t0LocalLong < 5000);

    const ddSshStart = await ddSshStartP;
    assert.equal(ddSshStart.code, 0);
    const rawDdSsh = await waitRemote('dddssh');
    assert.equal(rawDdSsh.model_version, 'configured-m');
    assert.deepEqual(argvOf(rawDdSsh), ['argv', '--model', 'configured-m', '--', '--model=literal-prompt']);

    const effortSshStart = await effortSshStartP;
    assert.equal(effortSshStart.code, 0);
    const rawEffortSsh = await waitRemote('deffort');
    assert.equal(rawEffortSsh.thinking, 'low', JSON.stringify(rawEffortSsh));

    const noThinkSshStart = await noThinkSshStartP;
    assert.equal(noThinkSshStart.code, 0);
    const rawNoThinkSsh = await waitRemote('dnothink');
    assert.equal(Object.hasOwn(rawNoThinkSsh, 'thinking'), false, JSON.stringify(rawNoThinkSsh));

    const t0SshLong = Date.now();
    const longSshStart = await sshStart('dlongssh', 'long-ssh', 'impl');
    assert.equal(longSshStart.code, 0);
    const rawLongSsh = await waitRemote('dlongssh');
    assert.equal(rawLongSsh.kind, 'done');
    assert.ok(Date.now() - t0SshLong < 5000);
  } finally {
    if (prevUserCfg === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUserCfg;
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('local-runner observation filters base64, records steps, reuses token usage, and settles on end markers', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-lr-obs-'));
  const prevUserCfg = process.env.HUFU_USER_CONFIG;
  try {
    const { repo, wt, baseSha } = setupRepo(root);
    const blob = Buffer.from('hufu-base64-blob-marker'.repeat(6)).toString('base64');
    const stepsBin = path.join(root, 'steps.mjs');
    const longBin = path.join(root, 'long.mjs');
    const filesBin = path.join(root, 'files.mjs');
    const hardBin = path.join(root, 'hard.mjs');
    const tailBin = path.join(root, 'tail.mjs');
    const verdictBin = path.join(root, 'verdict.mjs');
    const usageBin = path.join(root, 'usage.mjs');
    const wtFiles = path.join(root, 'wt-files');
    git(repo, ['worktree', 'add', '-b', 'feat/files', wtFiles]);
    const touchFile = path.join(wtFiles, 'hufu-touch.txt');
    fs.writeFileSync(stepsBin, `
import fs from 'node:fs';
fs.readFileSync(0);
for (let i = 1; i <= 10; i++) console.log('step ' + i + ': edit module ' + i);
const buf = Buffer.from('步骤：核对调用方\\n', 'utf8');
process.stdout.write(buf.subarray(0, 5));
setTimeout(() => {
  process.stdout.write(buf.subarray(5));
  console.log('模拟配置诊断');
  console.log('API_KEY=');
  console.log('supersecretvalue');
  console.log('  "api_key": "quotedsecret99",');
  console.log('Authorization: Bearer');
  console.log('ShOrT1234');
  console.log(${JSON.stringify(blob)});
  setTimeout(() => {
    console.log('step: resume after quiet');
    process.exit(0);
  }, 2500);
}, 50);
`);
    fs.writeFileSync(longBin, `
import fs from 'node:fs';
fs.readFileSync(0);
let n = 0;
const iv = setInterval(() => {
  n += 1;
  console.log('still editing batch ' + n);
  if (n >= 12) {
    clearInterval(iv);
    console.log('finished long edit');
    process.exit(0);
  }
}, 250);
`);
    fs.writeFileSync(filesBin, `
import fs from 'node:fs';
fs.readFileSync(0);
const file = process.argv[2];
let n = 0;
const iv = setInterval(() => {
  n += 1;
  fs.writeFileSync(file, String(n));
  try { fs.utimesSync(file, new Date(), new Date()); } catch {}
  if (n >= 12) { clearInterval(iv); process.exit(0); }
}, 200);
`);
    fs.writeFileSync(hardBin, `
import fs from 'node:fs';
fs.readFileSync(0);
setInterval(() => console.log('still editing under hard cap'), 80);
`);
    fs.writeFileSync(tailBin, `
import fs from 'node:fs';
fs.readFileSync(0);
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 9, output_tokens: 3, cached_input_tokens: 1 } }));
setInterval(() => {}, 1000);
`);
    fs.writeFileSync(verdictBin, `
import fs from 'node:fs';
fs.readFileSync(0);
console.log('review notes stay readable');
console.log('VERDICT: PASS');
setInterval(() => {}, 1000);
`);
    fs.writeFileSync(usageBin, `
import fs from 'node:fs';
fs.readFileSync(0);
console.log(JSON.stringify({ type: 'result', result: 'checked the diff\\nVERDICT: FAIL', usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 4 } }));
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ignore me' }], usage: { input_tokens: 2, output_tokens: 2, cache_read_input_tokens: 1 } } }));
`);
    const userCfg = path.join(root, 'user.json');
    fs.writeFileSync(userCfg, JSON.stringify({
      schema_version: 1,
      runner: {
        command: 'builtin',
        executors: {
          'code-steps': { command: stepsBin, args: [], family: 'claude', prompt_mode: 'stdin' },
          'code-long': { command: longBin, args: [], family: 'claude', prompt_mode: 'stdin', timeout_ms: 2000 },
          'code-files': { command: filesBin, args: [touchFile], family: 'claude', prompt_mode: 'stdin', timeout_ms: 1500 },
          'code-hard': { command: hardBin, args: [], family: 'claude', prompt_mode: 'stdin' },
          'code-tail': { command: tailBin, args: [], family: 'openai', prompt_mode: 'stdin' },
          'rev-verdict': { command: verdictBin, review_args: [], family: 'openai', prompt_mode: 'stdin' },
          'rev-usage': { command: usageBin, review_args: [], family: 'claude', prompt_mode: 'stdin' },
        },
      },
    }));
    process.env.HUFU_USER_CONFIG = userCfg;
    fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({ schema_version: 1, tracker: { kind: 'local', target_branch: 'main' } }));
    const adapter = createAdapter(loadConfig(repo), { repoDir: repo });
    const promptPath = path.join(root, 'prompt.md');
    fs.writeFileSync(promptPath, 'observe the runner');
    // 独立派发先经并发池发出，原位置只等待与断言；等待前必须先确认该派发已发出。
    const launch = pooled(4), launched = new Map<string, Promise<unknown>>();
    const start = (dispatchId: string, executor: string, role: 'impl' | 'review', extra: Record<string, unknown> = {}) => {
      const receipt = path.join(root, dispatchId, 'receipt.json');
      launched.set(dispatchId, launch(() => adapter.start({
        schema_version: 1, ticket_id: 'T-OBS', dispatch_id: dispatchId, revision: 1, host: 'local', worktree: wt, branch: 'feat/local',
        prompt_path: promptPath, receipt_path: receipt, executor, role, ...extra,
      } as DispatchRequest)));
      return receipt;
    };
    const waitDead = async (id: string, receiptPath: string): Promise<DispatchObservation> => { await launched.get(id); return settleStatus(adapter, id, receiptPath, (remote) => remote !== 'alive', 15000); };

    const rSteps = start('d-steps', 'code-steps', 'impl', { silence_ms: 400 });
    // 其余 6 个派发只看各自的输出与硬上限，互不影响：随 d-steps 一并发出（hufu-touch.txt 的文件事件只被 d-files 自己用作心跳）。
    const longStarted = Date.now();
    const rLong = start('d-long', 'code-long', 'impl', { silence_ms: 300 });
    // 12 次定时写入跨过 1.5s 软上限，给并发 Windows 子进程启动留足硬上限余量。
    const rFiles = start('d-files', 'code-files', 'impl', { silence_ms: 300, hard_timeout_ms: 6000, worktree: wtFiles, branch: 'feat/files' });
    const rHard = start('d-hard', 'code-hard', 'impl', { hard_timeout_ms: 900 });
    const rTail = start('d-tail', 'code-tail', 'impl', { tail_grace_ms: 700 });
    const rVerdict = start('d-verdict', 'rev-verdict', 'review', { tail_grace_ms: 700, head_sha: baseSha });
    const rUsage = start('d-usage', 'rev-usage', 'review', { head_sha: baseSha });
    let steps: string[] = [];
    let sawActivity = '';
    let sawStatus = '';
    let liveTrace = '';
    let sawLogWhileLive = false;
    await waitUntil(async () => {
      const dir = path.dirname(rSteps);
      const logPath = path.join(dir, 'output.log');
      if (fs.existsSync(logPath) && fs.readFileSync(logPath, 'utf8').includes('step 1: edit module 1')) sawLogWhileLive = true;
      if (!fs.existsSync(path.join(dir, 'live.json'))) return false;
      const live = JSON.parse(fs.readFileSync(path.join(dir, 'live.json'), 'utf8')) as { activity?: unknown; recent_steps?: unknown; stalled?: unknown; last_output_at?: unknown };
      const nowSteps = Array.isArray(live.recent_steps) ? live.recent_steps.filter((item): item is string => typeof item === 'string') : [];
      if (typeof live.activity === 'string') sawActivity = live.activity;
      liveTrace += `\n${typeof live.activity === 'string' ? live.activity : ''}\n${nowSteps.join('\n')}`;
      if (!Array.isArray(live.recent_steps) || live.stalled !== true || typeof live.last_output_at !== 'string' || !Number.isFinite(Date.parse(live.last_output_at))) return false;
      if (!nowSteps.includes('步骤：核对调用方')) return false;
      steps = nowSteps;
      const st = await adapter.status('d-steps', 'local', rSteps);
      sawStatus = st.activity ?? '';
      return true;
    }, 8000);
    const obsSteps = await waitDead('d-steps', rSteps);
    assert.equal(obsSteps.kind, 'done', JSON.stringify(obsSteps));
    assert.equal(obsSteps.error_code, undefined);
    assert.equal(sawLogWhileLive, true);
    assert.equal(steps.length, 8);
    assert.equal(steps.includes('步骤：核对调用方'), true);
    assert.equal(steps.some((step) => step.startsWith('step 1:')), false);
    assert.equal(steps.some((step) => step.includes(blob.slice(0, 48))), false);
    assert.equal(steps.some((step) => /^[A-Za-z0-9+/]{64,}={0,2}$/.test(step)), false);
    assert.equal(sawActivity.includes(blob.slice(0, 48)), false);
    assert.equal(sawActivity.includes('\uFFFD'), false);
    for (const secret of ['supersecretvalue', 'quotedsecret99', 'ShOrT1234']) {
      assert.equal(liveTrace.includes(secret), false, secret);
      assert.equal(sawActivity.includes(secret), false, secret);
      assert.equal(sawStatus.includes(secret), false, secret);
      assert.equal(steps.some((step) => step.includes(secret)), false, secret);
    }
    assert.equal(steps.some((step) => step.includes('API_KEY=[REDACTED_SECRET]')), true);
    assert.equal(steps.some((step) => step.includes('"api_key": "[REDACTED_SECRET]"')), true);
    assert.equal(steps.some((step) => step.includes('Bearer [REDACTED_SECRET]')), true);
    assert.match(sawActivity, /\[REDACTED_SECRET\]/);
    assert.match(sawStatus, /\[REDACTED_SECRET\]/);
    const stepsLog = fs.readFileSync(path.join(path.dirname(rSteps), 'output.log'), 'utf8');
    assert.equal(stepsLog.includes('step 1: edit module 1'), true);
    assert.equal(stepsLog.includes(blob), true);
    assert.equal(stepsLog.includes('API_KEY='), true);
    assert.equal(stepsLog.includes('supersecretvalue'), true);
    assert.equal(String(obsSteps.summary).includes('supersecretvalue'), false);
    assert.equal(String(obsSteps.summary).includes('quotedsecret99'), false);
    assert.equal(String(obsSteps.summary).includes('ShOrT1234'), false);
    assert.equal(fs.existsSync(path.join(path.dirname(rSteps), 'live.json')), false);

    const obsLong = await waitDead('d-long', rLong);
    assert.equal(obsLong.kind, 'done', JSON.stringify(obsLong));
    assert.equal(obsLong.error_code, undefined);
    assert.match(obsLong.summary ?? '', /finished long edit/);
    assert.ok(Date.now() - longStarted >= 2500, `active worker ended too soon: ${Date.now() - longStarted}ms`);

    const obsFiles = await waitDead('d-files', rFiles);
    assert.equal(obsFiles.kind, 'done', JSON.stringify(obsFiles));
    assert.equal(obsFiles.error_code, undefined);
    assert.equal(fs.readFileSync(touchFile, 'utf8'), '12');

    const obsHard = await waitDead('d-hard', rHard);
    assert.equal(obsHard.remote, 'dead');
    assert.equal(obsHard.error_code, 'INFRA_TIMEOUT');
    assert.match(obsHard.summary ?? '', /worker timeout after 900ms/);

    const obsTail = await waitDead('d-tail', rTail);
    assert.equal(obsTail.kind, 'done', JSON.stringify(obsTail));
    assert.equal(obsTail.error_code, undefined);
    assert.equal(obsTail.usage?.input_tokens, 9);
    assert.equal(obsTail.usage?.output_tokens, 3);
    assert.equal(obsTail.usage?.cache_read_tokens, 1);
    assert.ok((obsTail.worker_duration_ms ?? 0) >= 500);

    const obsVerdict = await waitDead('d-verdict', rVerdict);
    assert.equal(obsVerdict.kind, 'done', JSON.stringify(obsVerdict));
    assert.equal(obsVerdict.review?.verdict, 'pass');
    assert.equal(obsVerdict.review?.verdict_invalid, false);
    assert.equal(obsVerdict.error_code, undefined);

    const obsUsage = await waitDead('d-usage', rUsage);
    assert.equal(obsUsage.kind, 'done', JSON.stringify(obsUsage));
    assert.equal(obsUsage.review?.verdict, 'fail');
    assert.equal(obsUsage.review?.verdict_invalid, false);
    assert.equal(obsUsage.usage?.input_tokens, 20);
    assert.equal(obsUsage.usage?.output_tokens, 5);
    assert.equal(obsUsage.usage?.cache_read_tokens, 4);
  } finally {
    if (prevUserCfg === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUserCfg;
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('obs-stream fixes: config limits, silence-only wait, is_error/grok end, stdout-only verdict, quoted/wrapped secrets, and >2MiB multi-turn usage', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-lr-obs2-'));
  const prevUserCfg = process.env.HUFU_USER_CONFIG;
  try {
    const { repo, wt, baseSha } = setupRepo(root);
    const stallOnlyBin = path.join(root, 'stall-only.mjs');
    const errResultBin = path.join(root, 'err-result.mjs');
    const grokEndBin = path.join(root, 'grok-end.mjs');
    const stderrSpoofBin = path.join(root, 'stderr-spoof.mjs');
    const ndjsonSecretsBin = path.join(root, 'ndjson-secrets.mjs');
    const hugeCodexBin = path.join(root, 'huge-codex.mjs');

    fs.writeFileSync(stallOnlyBin, `
import fs from 'node:fs'; fs.readFileSync(0);
console.log('thinking before quiet window');
setTimeout(() => { console.log('recovered cleanly'); process.exit(0); }, 1100);
`);
    fs.writeFileSync(errResultBin, `
import fs from 'node:fs'; fs.readFileSync(0);
console.log(JSON.stringify({ type: 'result', is_error: true, result: 'boom' }));
setInterval(() => {}, 1000);
`);
    fs.writeFileSync(grokEndBin, `
import fs from 'node:fs'; fs.readFileSync(0);
console.log(JSON.stringify({ type: 'end' }));
setInterval(() => {}, 1000);
`);
    fs.writeFileSync(stderrSpoofBin, `
import fs from 'node:fs'; fs.readFileSync(0);
console.log('audit failed\\nVERDICT: FAIL');
console.error(JSON.stringify({ type: 'result', result: 'VERDICT: PASS' }));
`);
    const b64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const b64Tail = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/==';
    fs.writeFileSync(ndjsonSecretsBin, `
import fs from 'node:fs'; fs.readFileSync(0);
console.log(JSON.stringify({ type: 'turn.started' }));
setTimeout(() => {
  console.log('API_KEY="');
  console.log('quotedmultilinesecret88"');
  console.log('${b64}');
  console.log('${b64}');
  console.log('${b64Tail}');
  setTimeout(() => { console.log('done secrets'); process.exit(0); }, 800);
}, 300);
`);
    fs.writeFileSync(hugeCodexBin, `
import fs from 'node:fs'; fs.readFileSync(0);
console.log('HEAD_MARKER_FIRST_LINE');
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 10 } }));
const line = 'A'.repeat(1023) + '\\n';
for (let i = 0; i < 2300; i++) process.stdout.write(line);
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 5, cached_input_tokens: 2 } }));
console.log('TAIL_MARKER_LAST_LINE');
`);

    const userCfg = path.join(root, 'user.json');
    fs.writeFileSync(userCfg, JSON.stringify({
      schema_version: 1,
      runner: {
        command: 'builtin',
        executors: {
          'code-stall': { command: stallOnlyBin, args: [], family: 'claude', prompt_mode: 'stdin', silence_ms: 350, hard_timeout_ms: 15000, tail_grace_ms: 500 },
          'code-err': { command: errResultBin, args: [], family: 'claude', prompt_mode: 'stdin', tail_grace_ms: 400 },
          'code-grok-end': { command: grokEndBin, args: [], family: 'grok', prompt_mode: 'stdin', tail_grace_ms: 400 },
          'rev-spoof': { command: stderrSpoofBin, review_args: [], family: 'openai', prompt_mode: 'stdin' },
          'code-ndjson': { command: ndjsonSecretsBin, args: [], family: 'openai', prompt_mode: 'stdin' },
          'code-huge': { command: hugeCodexBin, args: [], family: 'openai', prompt_mode: 'stdin' },
        },
      },
    }));
    process.env.HUFU_USER_CONFIG = userCfg;
    fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({ schema_version: 1, tracker: { kind: 'local', target_branch: 'main' } }));
    const loaded = loadConfig(repo);
    assert.equal(loaded.runner.executors?.['code-stall']?.hard_timeout_ms, 15000);
    assert.equal(loaded.runner.executors?.['code-stall']?.silence_ms, 350);
    assert.equal(loaded.runner.executors?.['code-stall']?.tail_grace_ms, 500);

    const adapter = createAdapter(loaded, { repoDir: repo });
    const promptPath = path.join(root, 'prompt.md');
    fs.writeFileSync(promptPath, 'verify');
    const run = (id: string, executor: string, role: 'impl' | 'review', extra: Record<string, unknown> = {}) =>
      adapter.start({ schema_version: 1, ticket_id: 'T-OBS2', dispatch_id: id, revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: path.join(root, id, 'receipt.json'), executor, role, ...extra } as DispatchRequest);
    const waitDead = (id: string, rPath: string): Promise<DispatchObservation> => settleStatus(adapter, id, rPath, (remote) => remote === 'dead', 15000);

    // 1. Default without timeout_ms never kills on silence_ms; only marks stalled
    const rStall = path.join(root, 'd-stall', 'receipt.json');
    await run('d-stall', 'code-stall', 'impl');
    let sawStalled = false;
    await waitUntil(async () => {
      const lp = path.join(path.dirname(rStall), 'live.json');
      if (!fs.existsSync(lp)) return false;
      const live = JSON.parse(fs.readFileSync(lp, 'utf8')) as { stalled?: boolean };
      if (live.stalled) { sawStalled = true; return true; }
      return false;
    }, 5000);
    const obsStall = await waitDead('d-stall', rStall);
    assert.equal(sawStalled, true);
    assert.equal(obsStall.kind, 'done');

    // 2. Claude is_error: true lagging process is error; Grok type: end triggers graceful settle
    const rErr = path.join(root, 'd-err', 'receipt.json');
    await run('d-err', 'code-err', 'impl');
    const obsErr = await waitDead('d-err', rErr);
    assert.equal(obsErr.kind, 'error');
    const rGrok = path.join(root, 'd-grok', 'receipt.json');
    await run('d-grok', 'code-grok-end', 'impl');
    const obsGrok = await waitDead('d-grok', rGrok);
    assert.equal(obsGrok.kind, 'done');

    // 3. stderr JSON verdict does not overwrite stdout verdict
    const rSpoof = path.join(root, 'd-spoof', 'receipt.json');
    await run('d-spoof', 'rev-spoof', 'review', { head_sha: baseSha });
    const obsSpoof = await waitDead('d-spoof', rSpoof);
    assert.equal(obsSpoof.review?.verdict, 'fail');

    // 4. pure NDJSON creates live.json immediately; quoted multiline API_KEY & 64+64+40 base64 tail never leak
    const rNd = path.join(root, 'd-nd', 'receipt.json');
    await run('d-nd', 'code-ndjson', 'impl');
    let ndLiveTrace = '';
    let sawNdLive = false;
    await waitUntil(async () => {
      const lp = path.join(path.dirname(rNd), 'live.json');
      if (!fs.existsSync(lp)) return false;
      const raw = fs.readFileSync(lp, 'utf8');
      ndLiveTrace += raw;
      const parsed = JSON.parse(raw) as { last_output_at?: unknown };
      if (typeof parsed.last_output_at === 'string') sawNdLive = true;
      return sawNdLive && ndLiveTrace.length > 0;
    }, 5000);
    await waitDead('d-nd', rNd);
    const finalStatus = await adapter.status('d-nd', 'local', rNd);
    assert.equal(sawNdLive, true);
    assert.equal(ndLiveTrace.includes('quotedmultilinesecret88'), false);
    assert.equal(ndLiveTrace.includes(b64Tail), false);
    assert.equal((finalStatus.activity ?? '').includes('quotedmultilinesecret88'), false);
    assert.equal((finalStatus.activity ?? '').includes(b64Tail), false);

    // 5. > 2MiB ASCII prose preserves output.log head and sums both Codex turn.completed events
    const rHuge = path.join(root, 'd-huge', 'receipt.json');
    await run('d-huge', 'code-huge', 'impl');
    const obsHuge = await waitDead('d-huge', rHuge);
    assert.equal(obsHuge.kind, 'done');
    assert.equal(obsHuge.usage?.input_tokens, 150);
    assert.equal(obsHuge.usage?.output_tokens, 25);
    assert.equal(obsHuge.usage?.cache_read_tokens, 12);
    const hugeLog = fs.readFileSync(path.join(path.dirname(rHuge), 'output.log'), 'utf8');
    assert.equal(hugeLog.includes('HEAD_MARKER_FIRST_LINE'), true);
    assert.equal(hugeLog.includes('TAIL_MARKER_LAST_LINE'), true);
  } finally {
    if (prevUserCfg === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUserCfg;
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('local-runner cancel ignores recycled worker PID without killing unrelated live process', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-lr-cancel-reuse-'));
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, shell: false });
  try {
    assert.ok(unrelated.pid && unrelated.pid > 0);
    const runDir = path.join(root, 'd-reuse');
    fs.mkdirSync(runDir, { recursive: true });
    const receiptPath = path.join(runDir, 'receipt.json');
    const statePath = path.join(runDir, 'state.json');
    const reqPath = path.join(runDir, 'cancel-req.json');
    fs.writeFileSync(statePath, JSON.stringify({
      req: { dispatch_id: 'd-reuse', role: 'impl', executor: 'claude', host: 'local', worktree: root, prompt_path: path.join(root, 'p.md'), receipt_path: receiptPath },
      spec: { command: 'node', args: [] },
      started_at: new Date().toISOString(),
    }));
    fs.writeFileSync(receiptPath, JSON.stringify({ schema_version: 1, dispatch_id: 'd-reuse', remote: 'alive', kind: 'started' }));
    fs.writeFileSync(path.join(runDir, 'worker.pid'), String(unrelated.pid));
    fs.writeFileSync(reqPath, JSON.stringify({ dispatch_id: 'd-reuse', receipt_path: receiptPath }));
    // 与 adapter.resolveRunner 同序：优先构建产物；净室裁判工作树里没有 dist（被 gitignore）时回退源码入口。
    const runner = ['dist/local-runner.mjs', 'src/local-runner.ts'].map((p) => path.join(process.cwd(), p)).find((p) => fs.existsSync(p));
    assert.ok(runner, 'local-runner entry (dist or src) must exist');
    const out = execFileSync(process.execPath, [runner, 'cancel', '--request', reqPath], { encoding: 'utf8', shell: false, windowsHide: true });
    const parsed = JSON.parse(out.trim()) as { remote: string };
    assert.equal(parsed.remote, 'dead');
    assert.equal(unrelated.exitCode, null);
    process.kill(unrelated.pid, 0);
  } finally {
    try { if (unrelated.pid && unrelated.exitCode === null) unrelated.kill('SIGKILL'); } catch {}
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('a late HEAD commit renews the heartbeat grace, exec.result is a generic end frame, and the hard cap still bounds renewal', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-lr-head-'));
  const prevUserCfg = process.env.HUFU_USER_CONFIG;
  try {
    const { repo, wt, baseSha } = setupRepo(root);
    // 临门提交：3.5s 后停止输出，4.8s 才提交，6.3s 后才收尾。timeout_ms=4000 的滑动宽限在 6.0s 的判定点已耗尽（输出静默 2.5s），
    // 只有把 HEAD 变化计入心跳才能续命；工作树里的改动在派发前就已就位，子进程只执行 git，不产生任何非 .git 文件事件。
    const lateCommitBin = path.join(root, 'late-commit.mjs');
    const execResultBin = path.join(root, 'exec-result.mjs');
    const chatterBin = path.join(root, 'chatter.mjs');
    fs.writeFileSync(lateCommitBin, `
import fs from 'node:fs'; import { spawnSync } from 'node:child_process';
fs.readFileSync(0);
setTimeout(() => console.log('preparing the fix'), 3500);
setTimeout(() => {
  const git = (...args) => spawnSync('git', args, { encoding: 'utf8', shell: false, windowsHide: true });
  git('add', '-A'); git('commit', '-m', 'late commit');
  setTimeout(() => {
    console.log('finished after commit');
    console.log(JSON.stringify({ usage: { input_tokens: 9, output_tokens: 2, reasoning_tokens: 5 } }));
    process.exit(0);
  }, 1500);
}, 4800);
`);
    fs.writeFileSync(execResultBin, `
import fs from 'node:fs'; fs.readFileSync(0);
console.log(JSON.stringify({ type: 'exec.result', usage: { input_tokens: 7, output_tokens: 3, cached_input_tokens: 2 } }));
setInterval(() => {}, 1000);
`);
    fs.writeFileSync(chatterBin, `
import fs from 'node:fs'; fs.readFileSync(0);
setInterval(() => console.log('still talking'), 150);
setTimeout(() => process.exit(0), 3500);
`);
    fs.writeFileSync(path.join(wt, 'late.txt'), 'late\n');
    const userCfg = path.join(root, 'user.json');
    fs.writeFileSync(userCfg, JSON.stringify({
      schema_version: 1,
      runner: {
        command: 'builtin',
        executors: {
          'code-late-commit': { command: lateCommitBin, args: [], family: 'claude', prompt_mode: 'stdin', timeout_ms: 4000, hard_timeout_ms: 30000 },
          'code-exec-result': { command: execResultBin, args: [], family: 'openai', prompt_mode: 'stdin', tail_grace_ms: 400 },
          'code-chatter': { command: chatterBin, args: [], family: 'claude', prompt_mode: 'stdin', timeout_ms: 1000 },
        },
      },
    }));
    process.env.HUFU_USER_CONFIG = userCfg;
    fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({ schema_version: 1, tracker: { kind: 'local', target_branch: 'main' } }));
    const adapter = createAdapter(loadConfig(repo), { repoDir: repo });
    const promptPath = path.join(root, 'prompt.md');
    fs.writeFileSync(promptPath, 'verify');
    const run = (id: string, executor: string, worktree = wt, branch = 'feat/local') => adapter.start({
      schema_version: 1, ticket_id: 'T-HEAD', dispatch_id: id, revision: 1, host: 'local', worktree, branch,
      prompt_path: promptPath, receipt_path: path.join(root, id, 'receipt.json'), executor, role: 'impl',
    } as DispatchRequest);
    const waitDead = (id: string, rPath: string): Promise<DispatchObservation> => settleStatus(adapter, id, rPath, (remote) => remote === 'dead', 40000);

    // 三个场景互不依赖，一并发出（回执目录各自独立；场景 3 另用一个工作树，场景 1 的临门提交不会替它续心跳），再按序等待并断言。
    const wtChatter = path.join(root, 'wt-chatter');
    git(repo, ['worktree', 'add', '-b', 'feat/chatter', wtChatter]);
    const rLate = path.join(root, 'd-late', 'receipt.json'), rExec = path.join(root, 'd-exec', 'receipt.json'), rChatter = path.join(root, 'd-chatter', 'receipt.json');
    const execStarted = Date.now();
    await Promise.all([run('d-late', 'code-late-commit'), run('d-exec', 'code-exec-result'), run('d-chatter', 'code-chatter', wtChatter, 'feat/chatter')]);
    // 先等最快的 exec.result：计时断言只量它自己的收尾，不掺旁边场景的耗时。
    const obsExec = await waitDead('d-exec', rExec);
    const execElapsed = Date.now() - execStarted;
    const obsLate = await waitDead('d-late', rLate);
    const obsChatter = await waitDead('d-chatter', rChatter);

    // 1. 临门提交续上心跳：不被 INFRA_TIMEOUT 误杀，提交落地后正常收尾。
    assert.equal(obsLate.kind, 'done', JSON.stringify(obsLate));
    assert.equal(obsLate.error_code, undefined);
    assert.match(obsLate.summary ?? '', /finished after commit/);
    assert.notEqual(git(wt, ['rev-parse', 'HEAD']), baseSha, 'the late commit must have landed');
    assert.equal(git(wt, ['status', '--porcelain']), '', 'the worker exits on its own after committing');
    const rawLate = JSON.parse(fs.readFileSync(rLate, 'utf8')) as DispatchObservation;
    assert.equal(rawLate.usage?.reasoning_tokens, 5);
    assert.ok((rawLate.post_commit_linger_ms ?? -1) >= 0, `post_commit_linger_ms=${rawLate.post_commit_linger_ms}`);

    // 2. 通用结束帧 exec.result：进程赖着不退出，尾部宽限到期后按正常完成收尾。
    assert.equal(obsExec.kind, 'done', JSON.stringify(obsExec));
    assert.equal(obsExec.error_code, undefined);
    assert.ok(execElapsed < 10_000, `exec.result must settle via tail grace, not the safety cap (${execElapsed}ms)`);

    // 3. 持续输出只能续到默认硬封顶（1000ms × 2）。
    assert.equal(obsChatter.remote, 'dead');
    assert.equal(obsChatter.error_code, 'INFRA_TIMEOUT');
    assert.match(obsChatter.summary ?? '', /worker timeout after 2000ms/);
  } finally {
    if (prevUserCfg === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUserCfg;
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('heartbeat-only workers still stall and hit the soft timeout', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-lr-heartbeat-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const { repo, wt } = setupRepo(root);
  const cli = path.join(root, 'heartbeat.mjs');
  fs.writeFileSync(cli, `
import fs from 'node:fs';
fs.readFileSync(0);
setInterval(() => {
  console.log('Waiting 56s / 1m');
  console.log(JSON.stringify({ type: 'heartbeat' }));
  console.error(JSON.stringify({ type: 'error', message: 'Reconnecting... 2/5 (Selected model is at capacity...)' }));
}, 80);
setTimeout(() => process.exit(0), 3000);
`);
  const cfg = bareCfg();
  cfg.runner.executors = { 'code-heartbeat': { command: cli, args: [], family: 'openai', timeout_ms: 2000, silence_ms: 400 } };
  const adapter = createAdapter(cfg, { repoDir: repo });
  const promptPath = path.join(root, 'prompt.md'), receiptPath = path.join(root, 'receipt.json');
  fs.writeFileSync(promptPath, 'run');
  await adapter.start({
    schema_version: 1, ticket_id: 'T-HEARTBEAT', dispatch_id: 'd-heartbeat', revision: 1, host: 'local',
    worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: receiptPath, executor: 'code-heartbeat', role: 'impl',
  });
  const livePath = path.join(root, 'live.json');
  let stalledOutputAt = '';
  let rawOutputAdvanced = false;
  await waitUntil(() => {
    if (fs.existsSync(livePath)) {
      const live = JSON.parse(fs.readFileSync(livePath, 'utf8')) as { stalled: boolean; last_output_at: string };
      if (live.stalled) {
        stalledOutputAt ||= live.last_output_at;
        rawOutputAdvanced ||= live.last_output_at > stalledOutputAt;
      }
    }
    return rawOutputAdvanced || receiptRemote(receiptPath) === 'dead';
  });
  const obs = await settleStatus(adapter, 'd-heartbeat', receiptPath);
  assert.equal(obs.error_code, 'INFRA_TIMEOUT');
  assert.equal(obs.summary, 'worker timeout after 2000ms');
  assert.ok(rawOutputAdvanced, 'raw output should keep updating while the worker stays stalled');
});

test('JSON stream frames publish redacted live activity for tools, commands, and assistant text', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-lr-json-live-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const { repo, wt } = setupRepo(root);
  const cli = path.join(root, 'stream.mjs'), stop = path.join(root, 'stop');
  const secret = 'fixture-value-for-redaction', blob = Buffer.from('signature marker'.repeat(16)).toString('base64');
  const frames = [
    { type: 'tool_call', toolCallId: 'call_1', toolName: 'read_file', input: { file_path: 'src/one.ts' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/two.ts' } }] } },
    { type: 'item.started', item: { id: 'item-cmd', type: 'command_execution', command: 'npm run check --token ' + secret } },
    { type: 'item.completed', item: { id: 'item-msg', type: 'agent_message', text: 'Checked the diff.' } },
    { type: 'text', data: 'Reviewed configuration API_KEY=' + secret },
    { type: 'heartbeat', text: 'heartbeat marker' },
    { type: 'usage', text: 'usage marker', input_tokens: 20 },
    { type: 'signature', text: 'signature marker' },
    { type: 'text', data: blob },
    { type: 'tool_use', name: blob, input: { path: blob } },
  ];
  fs.writeFileSync(cli, `
import fs from 'node:fs';
fs.readFileSync(0);
const frames = ${JSON.stringify(frames)};
const stream = setInterval(() => {
  const frame = frames.shift();
  if (frame) console.log(JSON.stringify(frame)); else clearInterval(stream);
}, 60);
const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(stop)})) clearInterval(timer); }, 80);
setTimeout(() => process.exit(0), 15000).unref();
`);
  const cfg = bareCfg();
  cfg.runner.executors = { 'code-stream': { command: cli, args: [], family: 'grok' } };
  const adapter = createAdapter(cfg, { repoDir: repo });
  const promptPath = path.join(root, 'prompt.md'), receiptPath = path.join(root, 'receipt.json');
  fs.writeFileSync(promptPath, 'run');
  await adapter.start({
    schema_version: 1, ticket_id: 'T-JSON', dispatch_id: 'd-json', revision: 1, host: 'local',
    worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: receiptPath, executor: 'code-stream', role: 'impl',
  });
  const livePath = path.join(root, 'live.json');
  try {
    await waitUntil(() => fs.existsSync(livePath));
    // 等完整流进盘后再读取侧车，避免在首帧处提前取样。
    await waitUntil(() => fs.readFileSync(path.join(root, 'output.log'), 'utf8').includes(JSON.stringify(frames.at(-1))));
    const obs = await adapter.status('d-json', 'local', receiptPath);
    const live = fs.readFileSync(livePath, 'utf8');
    assert.equal(obs.activity, 'Reviewed configuration API_KEY=[REDACTED_SECRET]', live);
    assert.deepEqual(JSON.parse(live).recent_steps, [
      '[tool] read_file src/one.ts', '[tool] Read src/two.ts', '[cmd] npm run check --token [REDACTED_SECRET]',
      'Checked the diff.', 'Reviewed configuration API_KEY=[REDACTED_SECRET]',
    ]);
    for (const marker of [secret, blob, 'heartbeat marker', 'usage marker', 'signature marker']) assert.equal(live.includes(marker), false);
  } finally {
    fs.writeFileSync(stop, '');
    await settleStatus(adapter, 'd-json', receiptPath);
  }
});

test('local-runner recovers from transient reconnect errors before a passing review end frame', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-lr-reconnect-'));
  const prevUserCfg = process.env.HUFU_USER_CONFIG;
  try {
    const { repo, wt, baseSha } = setupRepo(root);
    const cli = path.join(root, 'reconnect.mjs');
    fs.writeFileSync(cli, `
import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({ type: 'error', message: 'Reconnecting... 2/5 (Selected model is at capacity...)' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'VERDICT: PASS' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 3, output_tokens: 1, reasoning_output_tokens: 2 } }));
`);
    const userCfg = path.join(root, 'user.json');
    fs.writeFileSync(userCfg, JSON.stringify({
      schema_version: 1,
      runner: { command: 'builtin', executors: { 'rev-reconnect': { command: cli, review_args: [], family: 'openai', prompt_mode: 'stdin' } } },
    }));
    process.env.HUFU_USER_CONFIG = userCfg;
    fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({ schema_version: 1, tracker: { kind: 'local', target_branch: 'main' } }));
    const adapter = createAdapter(loadConfig(repo), { repoDir: repo });
    const promptPath = path.join(root, 'prompt.md'), receiptPath = path.join(root, 'receipt.json');
    fs.writeFileSync(promptPath, 'review');
    await adapter.start({ schema_version: 1, ticket_id: 'T-RECONNECT', dispatch_id: 'd-reconnect', revision: 1, host: 'local', worktree: wt, branch: 'feat/local', prompt_path: promptPath, receipt_path: receiptPath, executor: 'rev-reconnect', role: 'review', head_sha: baseSha });
    const obs = await settleStatus(adapter, 'd-reconnect', receiptPath, (remote) => remote === 'dead');
    assert.equal(obs.kind, 'done', JSON.stringify(obs));
    assert.equal(obs.review?.verdict, 'pass');
    const raw = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as DispatchObservation;
    assert.equal(raw.usage?.reasoning_tokens, 2);
  } finally {
    if (prevUserCfg === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUserCfg;
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});
