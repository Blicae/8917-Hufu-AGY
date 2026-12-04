import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseWtEntry } from '../src/adapter-tracker.ts';
import { buildWorkerEnv, redactInlineDiff, redactSecrets } from '../src/env.ts';
import { parseVerdict } from '../src/runner-shared.ts';
import {
  buildInlinePrompt,
  buildLaunch,
  defaultSshExec,
  finalizeRawResult,
  loadRemoteWorkerSource,
  quotaFromStderrTail,
  runSshOp,
  type SshExecFn,
} from '../src/ssh-runner.ts';
import { dropVerifier, isAlive, procState, runVerifyCommands, seesEndMarker, seesProtocolError } from '../src/remote-worker.ts';
import { extractCliUsage } from '../src/token-ledger.ts';
import { isTestCommand, parseTestAssertionInvariant } from '../src/verify-gate.ts';

const root = process.cwd();
const srcWorker = path.join(root, 'src', 'remote-worker.ts');
const distWorker = path.join(root, 'dist', 'remote-worker.mjs');

/** 把 ssh 命令行里的 Node 引导器交给本机 node 执行、stdin 原样转发，模拟一台远端执行机。 */
const localNodeExec: SshExecFn = async (_bin, args, opts) => {
  const boot = (args.at(-1) ?? '').match(/^node --input-type=module -e "([\s\S]+)"$/)?.[1];
  assert.ok(boot, `unexpected Node bootstrap: ${args.at(-1)}`);
  return defaultSshExec(process.execPath, ['--input-type=module', '-e', boot], opts);
};

type ProcResult = { code: number | null; stdout: string; stderr: string };
function runProcess(args: string[], env: NodeJS.ProcessEnv, input?: string, stdio: Array<'ignore' | 'pipe'> = ['pipe', 'pipe', 'pipe']): Promise<ProcResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { shell: false, windowsHide: true, env, stdio });
    let stdout = '', stderr = '';
    child.stdout?.on('data', (c) => { stdout += c; });
    child.stderr?.on('data', (c) => { stderr += c; });
    child.on('error', (err) => resolve({ code: null, stdout, stderr: stderr + err.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (input !== undefined) child.stdin?.end(input);
  });
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true }).trim();
}

test('worker env disables HTTPS credential helpers and strips injected Git auth', () => {
  const env = buildWorkerEnv({ PATH: 'fixture-path', GIT_CONFIG_PARAMETERS: "'credential.helper=store'", GIT_HTTP_EXTRAHEADER: 'Authorization: fixture' }, [], { GIT_HTTP_EXTRAHEADER: 'Authorization: fixture' });
  assert.equal(env.PATH, 'fixture-path');
  assert.equal(env.GIT_HTTP_EXTRAHEADER, undefined);
  assert.equal(env.GIT_CONFIG_PARAMETERS, "'core.sshCommand=false' 'ssh.forwardAgent=false' 'credential.helper=' 'credential.interactive=never'");
  assert.equal(env.GCM_INTERACTIVE, 'never');
});

test('dist/remote-worker.mjs is the packaged dumb executor', () => {
  assert.equal(fs.existsSync(distWorker), true, 'run npm run build so dist/remote-worker.mjs exists');
  const src = fs.readFileSync(srcWorker, 'utf8');
  const dist = fs.readFileSync(distWorker, 'utf8');
  assert.equal(loadRemoteWorkerSource(), dist);
  assert.doesNotMatch(dist, /node:sqlite/);
  for (const banned of ['INLINE_KV_RE', 'input_tokens', 'QUOTA_RE', 'ghpat-', 'finalize-raw', 'remote-worker.py']) {
    assert.equal(src.includes(banned), false, `src: ${banned}`);
  }
  // 打包产物把控制面同一份收口源码（含用量提取）一并内联，这里只查跨语言双写与旧 Python 产物的残留标记。
  for (const banned of ['INLINE_KV_RE', 'QUOTA_RE', 'finalize-raw', 'remote-worker.py']) {
    assert.equal(dist.includes(banned), false, `dist: ${banned}`);
  }
  assert.match(src, /async function runWorker/);
  assert.match(src, /function handleHostProbe/);
  assert.match(src, /function handleResolveRef/);
  const runner = fs.readFileSync(path.join(root, 'src', 'ssh-runner.ts'), 'utf8');
  assert.match(runner, /shell:\s*false/);
  assert.match(runner, /windowsHide:\s*true/);
  assert.equal(runner.includes('shell: true'), false);
  assert.match(runner, /BatchMode=yes/);
  assert.match(runner, /StrictHostKeyChecking=yes/);
  assert.match(runner, /path\.join\(here, 'remote-worker\.mjs'\)/);
  assert.match(runner, /path\.join\(here, '\.\.', 'dist', 'remote-worker\.mjs'\)/);
  // 远端只认打包产物：不再回退到未打包源码（Python 或 .ts）。
  assert.equal(runner.includes("'..', 'src', 'remote-worker"), false);
});

test('start sends the dumb worker and keeps the BatchMode spawn contract', async () => {
  const calls: Array<{ bin: string; args: string[]; stdinText?: string }> = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-rw-mock-'));
  try {
    const promptPath = path.join(tmp, 'prompt.md');
    fs.writeFileSync(promptPath, 'implement feature safely');
    const started = await runSshOp('start', {
      dispatch_id: 'd1',
      host: 'gpu-box',
      worktree: '/srv/wt',
      branch: 'feat/x',
      prompt_path: promptPath,
      receipt_path: path.join(tmp, 'receipt.json'),
      executor: 'codex',
      role: 'impl',
    }, {
      sshHosts: { 'gpu-box': { ssh_host: 'compute.example.internal', runs_dir: tmp } },
    }, async (bin, args, opts) => {
      calls.push({ bin, args, stdinText: opts.stdinText });
      return { code: 0, stdout: JSON.stringify({ schema_version: 1, dispatch_id: 'd1', remote: 'alive', kind: 'started' }), stderr: '' };
    });
    assert.equal(started.code, 0);
    assert.equal((started.out as { remote: string }).remote, 'alive');
    const call = calls[0];
    assert.ok(call);
    assert.equal(call.bin, 'ssh');
    assert.ok(call.args.includes('BatchMode=yes'));
    assert.ok(call.args.includes('StrictHostKeyChecking=yes'));
    assert.match(call.args.at(-1) ?? '', /^node --input-type=module -e "/);
    assert.ok(call.args.join(' ').length < 512);
    const payload = JSON.parse(call.stdinText ?? '{}') as { script?: string; launch?: { argv?: string[] }; finalize_js?: string };
    assert.equal(payload.script, fs.readFileSync(distWorker, 'utf8'));
    assert.equal((payload.script ?? '').includes('INLINE_KV_RE'), false);
    // 收口不再另传 finalize 脚本：远端回执由同一份打包源码里的 finalizeRawResult 收口。
    assert.equal(Object.hasOwn(payload, 'finalize_js'), false);
    assert.equal(fs.readFileSync(path.join(root, 'src', 'ssh-runner.ts'), 'utf8').includes('--finalize-raw'), false);
    assert.equal(payload.launch?.argv?.[0], 'codex');
    assert.ok(payload.launch?.argv?.includes('--dangerously-bypass-approvals-and-sandbox'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('defaultSshExec survives an early peer exit while writing a large stdin payload', async () => {
  const res = await defaultSshExec(process.execPath, ['-e', "process.stderr.write('Host key verification failed'); process.exit(1)"], {
    stdinText: 'x'.repeat(16 * 1024 * 1024), timeoutMs: 5000,
  });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Host key verification failed/);
});

test('TS single source redacts, classifies 429, parses verdicts, and extracts tokens', () => {
  const secret = 'supersecretvalue';
  const combined = `${'H'.repeat(400)}API_KEY=${secret}\n${'Z'.repeat(1182)}`;
  const done = finalizeRawResult({
    hufu_raw_result: true,
    dispatch_id: 'd-secret',
    stdout: combined,
    stderr: '',
    combined,
    exit_code: 0,
    role: 'impl',
    executor: 'claude',
    family: 'claude',
  });
  assert.equal(done.kind, 'done');
  assert.equal(Object.hasOwn(done, 'usage'), false);
  assert.equal(String(done.summary).includes(secret), false);
  assert.match(String(done.summary), /REDACTED/);
  assert.ok((done.summary ?? '').length <= 1200);
  const pat = `ghp_${'a'.repeat(20)}`;
  assert.equal(redactSecrets(`token ${pat}`).text.includes(pat), false);
  assert.match(redactSecrets(`token ${pat}`).text, /\[REDACTED_SECRET\]/);
  assert.equal(redactInlineDiff(`+API_KEY=${secret}`).includes(secret), false);

  const noise = [
    'not ok 1 - assertion output mentions HTTP 429',
    '# Subtest: rate limit',
    'diff --git a/src/app.ts b/src/app.ts',
    '+ too many requests',
    'AssertionError: quota exceeded while comparing output',
    "  error: 'HTTP 429'",
    '  actual: 429',
    'code discussion: rate limit is not a CLI error header',
    'Error: tests failed',
  ].join('\n');
  assert.equal(quotaFromStderrTail(noise), false);
  assert.equal(quotaFromStderrTail(`HTTP 429 Too Many Requests\n${'x'.repeat(3000)}`), false);
  assert.equal(quotaFromStderrTail('not ok 1 - fixture mentions HTTP 429\nHTTP 429 Too Many Requests'), true);
  assert.equal(quotaFromStderrTail('{"type":"error","error":{"message":"429 rate limit"}}'), true);

  const quota = finalizeRawResult({
    dispatch_id: 'd-quota',
    stdout: '',
    stderr: 'HTTP 429 Too Many Requests',
    combined: 'HTTP 429 Too Many Requests',
    exit_code: 1,
  });
  assert.equal(quota.error_code, 'QUOTA_FREEZE');
  assert.equal(quota.retry_after_sec, 120);
  const buried = finalizeRawResult({
    dispatch_id: 'd-buried',
    stderr: `HTTP 429 Too Many Requests\n${'x'.repeat(3000)}`,
    combined: 'buried',
    exit_code: 1,
  });
  assert.equal(buried.error_code, undefined);
  const ok429 = finalizeRawResult({
    dispatch_id: 'd-ok',
    stdout: 'completed despite log text',
    stderr: 'HTTP 429 Too Many Requests',
    combined: 'completed despite log text\nHTTP 429 Too Many Requests',
    exit_code: 0,
  });
  assert.equal(ok429.kind, 'done');
  assert.equal(ok429.error_code, undefined);

  const head = 'a'.repeat(40);
  const ask = finalizeRawResult({
    dispatch_id: 'd-ask',
    role: 'review',
    stdout: 'need a human\nVERDICT: ASK',
    stderr: '',
    combined: 'need a human\nVERDICT: ASK',
    exit_code: 0,
    head_sha: head,
    want_head: head,
    family: 'openai',
    run_dir: path.join(root, 'runs', 'd-ask'),
  });
  assert.equal(ask.review?.verdict, 'ask');
  assert.equal(ask.review?.verdict_invalid, false);
  assert.deepEqual(parseVerdict('need a human\nVERDICT: ASK'), { verdict: 'ask', verdict_invalid: false });
  const bad = finalizeRawResult({
    dispatch_id: 'd-bad',
    role: 'review',
    stdout: 'ambiguous output without a verdict header',
    stderr: '',
    combined: 'ambiguous output without a verdict header',
    exit_code: 0,
    head_sha: head,
    family: 'gemini',
    run_dir: path.join(root, 'runs', 'd-bad'),
  });
  assert.equal(bad.review?.verdict, 'ask');
  assert.equal(bad.review?.verdict_invalid, true);
  assert.equal(parseVerdict('ambiguous output without a verdict header').verdict_invalid, true);

  const usageText = JSON.stringify({
    type: 'result',
    result: 'from claude',
    usage: { input_tokens: 15, output_tokens: 8, cache_read_input_tokens: 2 },
  });
  const withUsage = finalizeRawResult({
    dispatch_id: 'd-usage',
    stdout: usageText,
    stderr: '',
    combined: usageText,
    exit_code: 0,
    executor: 'claude',
    family: 'claude',
  });
  assert.equal(withUsage.usage?.input_tokens, 15);
  assert.equal(withUsage.usage?.output_tokens, 8);
  assert.equal(withUsage.usage?.cache_read_tokens, 2);
  assert.equal(extractCliUsage('meta ok').usage, null);
  const plain = finalizeRawResult({
    dispatch_id: 'd-plain',
    stdout: 'meta ok',
    stderr: '',
    combined: 'meta ok',
    exit_code: 0,
    model_version: '',
    thinking: '',
  });
  assert.equal(Object.hasOwn(plain, 'usage'), false);
  assert.equal(Object.hasOwn(plain, 'model_version'), false);
  assert.equal(Object.hasOwn(plain, 'thinking'), false);

  const launch = buildLaunch(
    { role: 'impl', dispatch_id: 'd', worktree: '/w' },
    { command: 'mock', args: ['argv', '--', '--model=literal-prompt'], model: 'configured-m', prompt_mode: 'stdin', family: 'openai' },
    'host-tier',
    'openai',
  );
  assert.deepEqual(launch.argv, ['mock', 'argv', '--model', 'configured-m', '--', '--model=literal-prompt']);
  assert.equal(launch.model_version, 'configured-m');
  assert.equal(Object.hasOwn(launch, 'thinking'), false);
  const noThink = buildLaunch(
    { role: 'impl' },
    { command: 'mock', args: ['argv'], prompt_mode: 'stdin', family: 'claude' },
    'host-tier',
    'claude',
  );
  assert.equal(Object.hasOwn(noThink, 'thinking'), false);
  const hostThink = buildLaunch(
    { role: 'impl' },
    { command: 'mock', args: ['argv', '--thinking', '{thinking}'], prompt_mode: 'stdin', family: 'claude' },
    'host-tier',
    'claude',
  );
  assert.deepEqual(hostThink.argv, ['mock', 'argv', '--thinking', 'host-tier']);
  assert.equal(hostThink.thinking, 'host-tier');

  const prompt = buildInlinePrompt(`token=${secret}\n# Review`, '1 file', `+API_KEY=${secret}\n`, 'abc..def', 1024);
  assert.match(prompt, /## Inline Diff/);
  assert.equal(prompt.includes(secret), false);
  assert.match(prompt, /\[REDACTED\]/);
});

test('host-probe and resolve-ref run through the dumb worker', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-rw-ops-'));
  const repo = path.join(tmp, 'repo');
  const runs = path.join(tmp, 'runs');
  fs.mkdirSync(repo, { recursive: true });
  try {
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'runner@example.com']);
    git(repo, ['config', 'user.name', 'runner']);
    fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'init']);
    const base = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['branch', 'feat/中文', base]);
    const envCfg = {
      sshHosts: {
        'gpu-box': { ssh_host: 'compute.example.internal', runs_dir: runs, repo_dir: repo },
      },
    };
    const probe = await runSshOp('host-probe', { host: 'gpu-box' }, envCfg, localNodeExec);
    assert.equal(probe.code, 0);
    const health = probe.out as {
      host: string;
      cpu_cores: number;
      disk_avail_gib: number;
      disk_used_pct: number;
      load1: number | null;
      mem_total_gib: number;
      sampled_at: string;
    };
    assert.equal(health.host, 'gpu-box');
    assert.ok(health.cpu_cores >= 1);
    assert.ok(health.disk_avail_gib > 0);
    assert.ok(health.disk_used_pct >= 0 && health.disk_used_pct <= 100);
    assert.equal(typeof health.mem_total_gib, 'number');
    assert.match(health.sampled_at, /^\d{4}-\d{2}-\d{2}T/);
    if (process.platform !== 'linux') assert.equal(health.load1, null);

    const head = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: repo, ref: 'HEAD' }, envCfg, localNodeExec);
    assert.equal((head.out as { sha: string }).sha, base);
    const branch = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: repo, ref: 'feat/中文' }, envCfg, localNodeExec);
    assert.equal((branch.out as { sha: string }).sha, base);
    const bad = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: repo, ref: 'feat/../x' }, envCfg, localNodeExec);
    assert.equal((bad.out as { sha: string | null }).sha, null);
    const missing = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: repo, ref: 'HEAD' }, {
      sshHosts: { 'gpu-box': { ssh_host: 'compute.example.internal', runs_dir: runs } },
    }, localNodeExec);
    assert.equal((missing.out as { sha: string | null }).sha, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/** 以 stdin 送入 payload 与 worker 脚本文本（默认取打包产物）启动 worker：脚本不走命令行，避开 Windows 命令行长度上限。 */
const WORKER_BOOT = `let s='';process.stdin.setEncoding('utf8').on('data',c=>s+=c).on('end',()=>{const p=JSON.parse(s);globalThis.__HUFU_PAYLOAD__=p.payload;import('data:text/javascript;base64,'+Buffer.from(p.script,'utf8').toString('base64')).catch(e=>{process.stdout.write(JSON.stringify({error:String((e&&e.message)||e).slice(0,300)}));process.exitCode=1})})`;
function runWorker(payload: unknown, env: NodeJS.ProcessEnv, script = fs.readFileSync(distWorker, 'utf8')): Promise<ProcResult> {
  return runProcess(['--input-type=module', '-e', WORKER_BOOT], env, JSON.stringify({ payload, script }));
}

test('inline diff prefetch failure is dead before start and does not keep a partial diff', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-rw-prefetch-'));
  const promptPath = path.join(tmp, 'prompt.md');
  const receiptPath = path.join(tmp, 'receipt.json');
  fs.writeFileSync(promptPath, '# Review\n');
  const secret = 'prefetch-secret-value';
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const envCfg = { sshHosts: { 'gpu-box': { ssh_host: 'compute.example.internal', runs_dir: tmp } } };
  const req = {
    dispatch_id: 'd-pre',
    host: 'gpu-box',
    worktree: '/srv/wt',
    branch: 'feat/x',
    prompt_path: promptPath,
    receipt_path: receiptPath,
    executor: 'codex',
    role: 'review',
    base_sha: base,
    head_sha: head,
  };
  try {
    for (const mode of ['timeout', 'drop'] as const) {
      const calls: Array<{ timeoutMs?: number; phase?: string; op?: string }> = [];
      const started = await runSshOp('start', req, envCfg, async (_bin, _args, opts) => {
        const payload = JSON.parse(opts.stdinText ?? '{}') as { op?: string; phase?: string };
        calls.push({ timeoutMs: opts.timeoutMs, phase: payload.phase, op: payload.op });
        const stdout = JSON.stringify({ ok: true, stat: '1 file', diff: `+API_KEY=${secret}\n`, range: `${base}..${head}` });
        if (mode === 'timeout') return { code: null, stdout, stderr: '', timedOut: true };
        return { code: null, stdout, stderr: 'Connection reset', errCode: 'ECONNRESET' };
      });
      assert.equal(calls.length, 1, mode);
      assert.equal(calls[0]?.op, 'start');
      assert.equal(calls[0]?.phase, 'diff');
      assert.equal(calls[0]?.timeoutMs, 26_000);
      const obs = started.out as { remote?: string; error_code?: string; summary?: string };
      assert.equal(started.code, 0);
      assert.equal(obs.remote, 'dead');
      assert.equal(obs.error_code, 'SPAWN_FAIL');
      assert.match(obs.summary ?? '', /before start/);
      assert.equal((obs.summary ?? '').includes(secret), false);
      const receipt = fs.readFileSync(receiptPath, 'utf8');
      assert.equal(receipt.includes('"remote":"unknown"') || receipt.includes('"remote": "unknown"'), false);
      assert.equal(receipt.includes(secret), false);
      const saved = JSON.parse(receipt) as { remote?: string; error_code?: string };
      assert.equal(saved.remote, 'dead');
      assert.equal(saved.error_code, 'SPAWN_FAIL');
    }

    const calls: Array<{ timeoutMs?: number; phase?: string; inlineReady?: boolean; prompt?: string }> = [];
    const ok = await runSshOp('start', req, envCfg, async (_bin, _args, opts) => {
      const payload = JSON.parse(opts.stdinText ?? '{}') as { phase?: string; inline_ready?: boolean; prompt_text?: string };
      calls.push({ timeoutMs: opts.timeoutMs, phase: payload.phase, inlineReady: payload.inline_ready, prompt: payload.prompt_text });
      if (payload.phase === 'diff') {
        return { code: 0, stdout: JSON.stringify({ ok: true, stat: '1 file', diff: `+API_KEY=${secret}\n+  const ok_keep = 1;\n`, range: `${base}..${head}` }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ schema_version: 1, dispatch_id: 'd-pre', remote: 'alive', kind: 'started' }), stderr: '' };
    });
    assert.equal((ok.out as { remote?: string }).remote, 'alive');
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.timeoutMs, 26_000);
    assert.equal(calls[1]?.phase, undefined);
    assert.equal(calls[1]?.timeoutMs, 40_000);
    assert.equal(calls[1]?.inlineReady, true);
    assert.match(calls[1]?.prompt ?? '', /## Inline Diff/);
    assert.match(calls[1]?.prompt ?? '', /\[REDACTED\]/);
    assert.match(calls[1]?.prompt ?? '', /const ok_keep = 1;/);
    assert.equal((calls[1]?.prompt ?? '').includes(secret), false);

    const wide = buildInlinePrompt('p', '', `${'你'.repeat(20)}END`, 'a..b', 10);
    assert.equal(wide.includes('\uFFFD'), false);
    assert.equal(wide.includes('END'), false);
    assert.match(wide, /diff truncated at 10 bytes/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('diff prefetch runs both git queries without taking the index lock and refuses a hollow start', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-rw-diff-lock-')));
  const logPath = path.join(tmp, 'git-calls.jsonl');
  const runs = path.join(tmp, 'runs');
  const wt = path.join(tmp, 'wt');
  fs.mkdirSync(wt, { recursive: true });
  // 把打包产物对 node:child_process 的导入改指到记录垫片：git 调用记下启动时刻与 GIT_OPTIONAL_LOCKS 后延迟应答，非 git 子进程一律判错。
  const shim = path.join(tmp, 'child-process.mjs');
  fs.writeFileSync(shim, [
    "export * from 'node:child_process';",
    "import { appendFileSync } from 'node:fs';",
    "import { spawn as realSpawn } from 'node:child_process';",
    `const log = ${JSON.stringify(logPath)};`,
    'export const spawn = (bin, args, opts) => {',
    "  if (bin !== 'git') throw new Error('unexpected subprocess: ' + bin + ' ' + args.join(' '));",
    "  appendFileSync(log, JSON.stringify({ at: Date.now(), locks: opts.env?.GIT_OPTIONAL_LOCKS ?? '', shell: opts.shell === true, args }) + '\\n');",
    `  return realSpawn(process.execPath, ['-e', "setTimeout(() => process.stdout.write('ok\\\\n'), 400)"], { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });`,
    '};',
  ].join('\n'));
  const bundle = fs.readFileSync(distWorker, 'utf8');
  const patched = bundle.split('"node:child_process"').join(JSON.stringify(pathToFileURL(shim).href));
  assert.notEqual(patched, bundle, 'the bundle must import node:child_process');
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  try {
    const diff = await runWorker({ op: 'start', phase: 'diff', req: { worktree: wt, base_sha: base, head_sha: head } }, { ...process.env }, patched);
    assert.equal(diff.code, 0, diff.stderr);
    const body = JSON.parse(diff.stdout) as { ok?: boolean; stat?: string; diff?: string };
    assert.equal(body.ok, true, diff.stdout);
    assert.equal(body.stat?.trim(), 'ok');
    assert.equal(body.diff?.trim(), 'ok');
    const logs = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as { at: number; locks: string; shell: boolean; args: string[] });
    assert.equal(logs.length, 2);
    const starts = logs.map((row) => row.at).sort((a, b) => a - b);
    assert.ok((starts[1] ?? 0) - (starts[0] ?? 0) < 250, `git queries ran sequentially: ${starts.join(',')}`);
    for (const row of logs) {
      assert.equal(row.locks, '0');
      assert.ok(row.args.includes('diff.autoRefreshIndex=false'));
      assert.ok(row.args.includes('diff'));
      assert.equal(row.shell, false);
      assert.equal(row.args.includes('shell'), false);
    }
    assert.equal(logs.some((row) => row.args.includes('--stat')), true);
    assert.equal(logs.some((row) => row.args.includes('diff') && !row.args.includes('--stat')), true);

    const hollow = await runWorker({
      op: 'start',
      req: {
        dispatch_id: 'd-hollow',
        executor: 'rev',
        role: 'review',
        worktree: wt,
        base_sha: base,
        head_sha: head,
      },
      host_cfg: { runs_dir: runs },
      executors: { rev: { command: 'fake-cli', review_diff_mode: 'inline', review_args: ['--prompt-file', '{prompt_file}'] } },
    }, { ...process.env });
    assert.equal(hollow.code, 0, hollow.stderr);
    const refused = JSON.parse(hollow.stdout) as { remote?: string; error_code?: string; summary?: string };
    assert.equal(refused.remote, 'dead');
    assert.equal(refused.error_code, 'SPAWN_FAIL');
    assert.match(refused.summary ?? '', /not attached before start/);
    assert.equal(fs.existsSync(runs), false);
  } finally {
  }
});

test('W2B R2 regressions: omit host node_bin with raw fallback, single file arg, streaming UTF-8, and multiline secret order', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-rw-r2-'));
  const wt = path.join(tmp, 'wt');
  const promptFile = path.join(tmp, 'prompt.md');
  const receiptFile = path.join(tmp, 'receipt.json');
  const runs = path.join(tmp, 'runs');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(promptFile, 'run check');
  try {
    // 1. Cross-OS start payload omits local node_bin & missing remote node falls back to hufu_raw_result
    let sentPayload: Record<string, unknown> | null = null;
    const sshEnv = {
      executors: { custom: { command: 'fake-cli', args: ['--prompt-file={prompt_file}'], prompt_mode: 'file' as const } },
      sshHosts: { 'linux-box': { ssh_host: 'compute.example.internal', runs_dir: runs } },
    };
    await runSshOp('start', {
      dispatch_id: 'd-node-check', host: 'linux-box', worktree: wt, branch: 'feat/x',
      prompt_path: promptFile, receipt_path: receiptFile, executor: 'custom', role: 'impl',
    }, sshEnv, async (_bin, _args, opts) => {
      sentPayload = JSON.parse(opts.stdinText ?? '{}') as Record<string, unknown>;
      return { code: 0, stdout: JSON.stringify({ schema_version: 1, dispatch_id: 'd-node-check', remote: 'alive', kind: 'started' }), stderr: '' };
    });
    assert.ok(sentPayload);
    assert.equal(Object.hasOwn(sentPayload, 'node_bin'), false);

    // worker 进程缺席（无存活 pid）时，status 直接回落到已落盘的原始产物，交给控制面收口。
    const fallbackRuns = path.join(tmp, 'fallback-runs'), fallbackDir = path.join(fallbackRuns, 'd-fb');
    fs.mkdirSync(fallbackDir, { recursive: true });
    fs.writeFileSync(path.join(fallbackDir, 'state.json'), JSON.stringify({ req: { dispatch_id: 'd-fb' } }));
    fs.writeFileSync(path.join(fallbackDir, 'receipt.json'), JSON.stringify({ schema_version: 1, dispatch_id: 'd-fb', remote: 'alive', kind: 'started' }));
    fs.writeFileSync(path.join(fallbackDir, 'result.json'), JSON.stringify({ hufu_raw_result: true, dispatch_id: 'd-fb', role: 'impl', stdout: 'all good', stderr: '', combined: 'all good', exit_code: 0 }));
    const fb = await runWorker({ op: 'status', req: { dispatch_id: 'd-fb' }, host_cfg: { runs_dir: fallbackRuns } }, { ...process.env });
    assert.equal(fb.code, 0, fb.stderr);
    const rawGot = JSON.parse(fb.stdout) as Record<string, unknown>;
    assert.equal(rawGot.hufu_raw_result, true);
    const finalized = finalizeRawResult(rawGot);
    assert.equal(finalized.kind, 'done');
    assert.equal(finalized.exit_code, 0);

    // 2. prompt_mode='file' does not duplicate prompt.txt when embedded via @ or --prompt-file=
    for (const specCase of [
      { id: 'd-pi-impl', role: 'impl', executor: 'pi', spec: { command: 'pi', args: ['-p', '@{prompt_file}'], prompt_mode: 'file' }, expectNeedle: '@' },
      { id: 'd-pi-rev', role: 'review', executor: 'pi', spec: { command: 'pi', review_args: ['-p', '--tools', 'read', '@{prompt_file}'], prompt_mode: 'file' }, expectNeedle: '@' },
      { id: 'd-eq-file', role: 'impl', executor: 'custom', spec: { command: 'custom', args: ['--prompt-file={prompt_file}'], prompt_mode: 'file' }, expectNeedle: '--prompt-file=' },
    ] as const) {
      const launch = buildLaunch({ role: specCase.role }, specCase.spec as any, undefined, 'pi');
      // worker 脚本是空操作：start 只落盘 state.json，不拉起 CLI。
      const start = await runWorker({
        op: 'start',
        script: '/* noop */',
        req: { dispatch_id: specCase.id, role: specCase.role, executor: specCase.executor, worktree: wt },
        host_cfg: { runs_dir: runs },
        executors: { [specCase.executor]: specCase.spec },
        families: { [specCase.executor]: 'pi' },
        launch,
        prompt_text: 'hello',
      }, { ...process.env });
      assert.equal(start.code, 0, start.stderr);
      const state = JSON.parse(fs.readFileSync(path.join(runs, `${specCase.id}_${crypto.createHash('sha256').update(specCase.id).digest('hex').slice(0, 16)}`, 'state.json'), 'utf8')) as { launch: { argv: string[] } };
      const boundArgv = state.launch.argv;
      const promptRefs = boundArgv.filter((item) => item.includes('prompt.txt'));
      assert.equal(promptRefs.length, 1, `${specCase.id}: ${JSON.stringify(boundArgv)}`);
      assert.ok(promptRefs[0]!.startsWith(specCase.expectNeedle), `${specCase.id}: ${promptRefs[0]}`);
    }

    // 3. defaultSshExec decodes split multi-byte UTF-8 across >64KB chunks without U+FFFD
    const splitRes = await defaultSshExec(process.execPath, [
      '-e',
      'process.stdout.write(Buffer.concat([Buffer.alloc(65534, 0x61), Buffer.from([0xe4, 0xb8])])); setTimeout(() => process.stdout.write(Buffer.from([0xad, 0x0a])), 30);',
    ], { timeoutMs: 5000 });
    assert.equal(splitRes.code, 0);
    assert.equal(splitRes.stdout.includes('\uFFFD'), false);
    assert.equal(splitRes.stdout.endsWith('中\n'), true);

    // 4. finalizeRawResult redacts multiline secrets cleanly without leaking continuation lines
    const multiSummary = finalizeRawResult({
      dispatch_id: 'd-multi-sec',
      stdout: 'Authorization: Bearer tokLine1_abcdef123456\n  tokLine2_continuationSecret99\nAPI_KEY="first_secret_123456\nsecond_line_secret88"\n',
      stderr: '',
      exit_code: 0,
    });
    for (const leak of ['tokLine1_abcdef123456', 'tokLine2_continuationSecret99', 'first_secret_123456', 'second_line_secret88']) {
      assert.equal((multiSummary.summary ?? '').includes(leak), false, `leaked ${leak} in ${multiSummary.summary}`);
    }

    // 5. remote handle_ensure_worktree sync_from_sha fast-forwards untouched tree and guards dirty/moved trees
    const wtSync = path.join(tmp, 'wt-sync');
    const syncRepo = path.join(tmp, 'sync-repo');
    fs.mkdirSync(syncRepo, { recursive: true });
    git(syncRepo, ['init', '-b', 'main']);
    git(syncRepo, ['config', 'user.email', 'runner@example.com']);
    git(syncRepo, ['config', 'user.name', 'runner']);
    fs.writeFileSync(path.join(syncRepo, 'a.txt'), '1\n');
    git(syncRepo, ['add', 'a.txt']);
    git(syncRepo, ['commit', '-m', 'c1']);
    const sha1 = git(syncRepo, ['rev-parse', 'HEAD']);
    const syncHost = { sshHosts: { 'gpu-box': { ssh_host: 'compute.example.internal', runs_dir: runs, repo_dir: syncRepo, worktrees_root: tmp } } };
    const mk = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wtSync, branch: 'feat/r-sync', base_sha: sha1 }, syncHost, localNodeExec);
    assert.equal((mk.out as { ok: boolean }).ok, true);
    fs.writeFileSync(path.join(syncRepo, 'b.txt'), '2\n');
    git(syncRepo, ['add', 'b.txt']);
    git(syncRepo, ['commit', '-m', 'c2']);
    const sha2 = git(syncRepo, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(wtSync, 'dirty.tmp'), 'x\n');
    const dirtyRemote = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wtSync, branch: 'feat/r-sync', base_sha: sha2, sync_from_sha: sha1 }, syncHost, localNodeExec);
    assert.equal((dirtyRemote.out as { ok: boolean; error?: string }).error, 'worktree_dirty');
    fs.unlinkSync(path.join(wtSync, 'dirty.tmp'));
    const okRemote = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wtSync, branch: 'feat/r-sync', base_sha: sha2, sync_from_sha: sha1 }, syncHost, localNodeExec);
    assert.equal((okRemote.out as { ok: boolean; synced?: boolean }).ok, true);
    assert.equal((okRemote.out as { ok: boolean; synced?: boolean }).synced, true);
    assert.equal(git(wtSync, ['rev-parse', 'HEAD']), sha2);

    fs.writeFileSync(path.join(syncRepo, '.git', 'info', 'exclude'), 'local-ignored.txt\n');
    fs.writeFileSync(path.join(wtSync, 'local-ignored.txt'), 'preserve-me\n');
    fs.writeFileSync(path.join(syncRepo, 'local-ignored.txt'), 'upstream\n');
    git(syncRepo, ['add', '-f', 'local-ignored.txt']);
    git(syncRepo, ['commit', '-m', 'add ignored']);
    const sha3 = git(syncRepo, ['rev-parse', 'HEAD']);
    const ignRemote = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wtSync, branch: 'feat/r-sync', base_sha: sha3, sync_from_sha: sha2 }, syncHost, localNodeExec);
    assert.equal((ignRemote.out as { ok: boolean; error?: string }).ok, false);
    assert.equal((ignRemote.out as { ok: boolean; error?: string }).error, 'worktree_ignored_conflict');
    assert.equal(fs.readFileSync(path.join(wtSync, 'local-ignored.txt'), 'utf8'), 'preserve-me\n');

    fs.writeFileSync(path.join(syncRepo, '.git', 'info', 'exclude'), 'local-ignored.txt\nren-ignored.txt\n');
    fs.writeFileSync(path.join(wtSync, 'ren-ignored.txt'), 'preserve-ren\n');
    git(syncRepo, ['mv', 'a.txt', 'ren-ignored.txt']);
    git(syncRepo, ['commit', '-m', 'rename a.txt']);
    const sha4 = git(syncRepo, ['rev-parse', 'HEAD']);
    const renRemote = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wtSync, branch: 'feat/r-sync', base_sha: sha4, sync_from_sha: sha2 }, syncHost, localNodeExec);
    assert.equal((renRemote.out as { ok: boolean; error?: string }).ok, false);
    assert.equal((renRemote.out as { ok: boolean; error?: string }).error, 'worktree_ignored_conflict');
    assert.equal(fs.readFileSync(path.join(wtSync, 'ren-ignored.txt'), 'utf8'), 'preserve-ren\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function jsonType(line: string): string | null {
  try { const value = JSON.parse(line) as unknown; return value && typeof value === 'object' && !Array.isArray(value) && typeof (value as { type?: unknown }).type === 'string' ? (value as { type: string }).type : null; } catch { return null; }
}
const END_TYPES = ['exec.result', 'result', 'turn.completed', 'end'];

test('remote worker mirrors the TS assertion invariant, zombie state, and generic end frames', () => {
  const NODE_SKIP_SAMPLE = ['✔ passing (0.6602ms)', '﹣ conditional (0.1078ms) # posix only', 'ℹ tests 2', 'ℹ suites 0', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 1', 'ℹ todo 0', 'ℹ duration_ms 182.2451', ''].join('\n');
  // 真实样本（Node 24.18）：仅 todo 的套件退出码恒为 0，ℹ pass 0 / ℹ todo 3；混合套件 1 pass + 1 skip + 3 todo。
  const NODE_TODO_SAMPLE = ['✔ todo-pass (0.175ms) # TODO', '✖ todo-fail (0.13ms) # TODO', '✔ todo-call (0.1369ms) # TODO', 'ℹ tests 3', 'ℹ suites 0', 'ℹ pass 0', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 3', 'ℹ duration_ms 206.7586', ''].join('\n');
  const NODE_MIX_SAMPLE = ['✔ pass (0.9747ms)', '﹣ skipme (0.255ms) # why', '✔ todo-pass (0.175ms) # TODO', '✖ todo-fail (0.1ms) # TODO', '✔ todo-call (0.1369ms) # TODO', 'ℹ tests 5', 'ℹ suites 0', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 1', 'ℹ todo 3', 'ℹ duration_ms 233.9344', ''].join('\n');
  const cases = [
    { argv: ['node', '--test', 'tests/'], output: 'ℹ tests 0\nℹ pass 0\nℹ fail 0\nℹ skipped 0\nℹ todo 0\n' },
    { argv: ['node', '--test', 'tests/skip.test.ts'], output: NODE_SKIP_SAMPLE },
    { argv: ['node', '--test', 'tests/'], output: 'ℹ tests 12\nℹ pass 12\nℹ fail 0\nℹ skipped 0\nℹ todo 0\n' },
    { argv: ['node', '--test', 'tests/'], output: 'build finished\n' },
    { argv: ['node', '--test-only'], output: '' },
    { argv: ['pytest', '-q'], output: '========== no tests ran in 0.01s ==========\n' },
    { argv: ['python3.12', '-m', 'pytest', '-q'], output: '=================== 3 passed, 1 skipped in 0.02s ===================\n' },
    { argv: ['vitest', 'run'], output: '      Tests  10 passed (10)\n' },
    { argv: ['jest', '--ci'], output: 'Tests: 1 skipped, 4 passed, 5 total\n' },
    { argv: ['C:\\tools\\node.exe', '--test', 'a.test.ts'], output: '1..2\n# tests 2\n# pass 2\n# fail 0\n# skipped 0\n# todo 0\n' },
    { argv: ['npm', 'test'], output: 'ℹ tests 0\nℹ pass 0\n' },
    { argv: ['tsc', '--noEmit'], output: '' },
    { argv: ['npm', 'run', 'build'], output: '' },
    { argv: ['node', 'scripts/loc.ts'], output: ' TOTAL 12900' },
    { argv: ['node', 'dist/cli.js', '--test-mode'], output: '' },
    // 只有 node 自身选项里的 --test 才算：脚本参数 `--test` 不是测试命令，选项值（--require tsx）不是脚本。
    { argv: ['node', 'scripts/smoke.js', '--test'], output: '' },
    { argv: ['node', 'smoke.js', '--test'], output: '' },
    { argv: ['node', '--require', 'tsx', '--test', 'a.test.ts'], output: '' },
    { argv: ['node', '--test'], output: '' },
    // 常用测试入口（npm / pnpm / yarn / npx）、仅 todo 套件、pytest -q 无边框终局行、unittest：远端与本地必须同判。
    { argv: ['npm', 'test'], output: 'build finished\n' },
    { argv: ['npm', 'run', 'test:unit'], output: '' },
    { argv: ['npm', '--prefix', './web', 'test', '--', '--grep', 'login'], output: '' },
    { argv: ['npm.cmd', 't'], output: '' },
    { argv: ['pnpm', 'test'], output: '' },
    { argv: ['yarn', 'run', 'test'], output: '      Tests  1 skipped | 4 passed (5)\n' },
    { argv: ['npx', 'vitest', 'run'], output: '  1 skipped | 4 passed (5)\n' },
    { argv: ['pnpm', 'dlx', 'mocha', 'spec/'], output: '  2 passing (9ms)\n  1 pending\n' },
    { argv: ['npm', 'exec', '--', 'playwright', 'test'], output: '  11 passed (2.0m)\n' },
    { argv: ['yarn', 'ava'], output: '  12 tests passed\n' },
    { argv: ['npm', 'install'], output: '' },
    { argv: ['npm', 'install', 'jest'], output: '' },
    { argv: ['npm', 'run', 'build'], output: '' },
    { argv: ['npx', 'playwright', 'install'], output: '' },
    { argv: ['playwright', 'codegen'], output: '' },
    { argv: ['bun', 'test'], output: '' },
    { argv: ['node', '--test', 'todo.test.ts'], output: NODE_TODO_SAMPLE },
    { argv: ['node', '--test', 'mix.test.ts'], output: NODE_MIX_SAMPLE },
    { argv: ['pytest', '-q'], output: '...                                                               [100%]\n3 passed in 0.13s\n' },
    { argv: ['pytest', '-q'], output: '...sxX                                                                   [100%]\n3 passed, 1 skipped, 1 xfailed, 1 xpassed in 0.13s\n' },
    { argv: ['pytest', '-q'], output: 'no tests ran in 0.00s\n' },
    { argv: ['pytest', '-qq'], output: '...sxX   [100%]\n' },
    { argv: ['python3.12', '-m', 'unittest', 'discover'], output: '----------------------------------------------------------------------\nRan 2 tests in 0.000s\n\nOK (skipped=1)\n' },
    { argv: ['python', '-m', 'unittest'], output: 'Ran 0 tests in 0.000s\n\nNO TESTS RAN\n' },
    { argv: ['python', '-m', 'pip', 'install', 'pytest'], output: 'Ran 2 tests in 0.000s\n\nOK\n' },
    { argv: ['mocha', 'spec/'], output: '' },
    { argv: ['npm', 'test'], output: 'Tests for auth\n' },
    { argv: ['vitest', 'run'], output: '\x1b[32mTests  2 passed (2)\x1b[0m\n' },
    { argv: ['node', '--test'], output: 'ℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ skipped 0\nℹ todo 0\nℹ tests 0\nℹ pass 0\nℹ fail 0\nℹ skipped 0\nℹ todo 0\n' },
    { argv: ['pytest'], output: '2 passed in 0.01s\nno tests ran in 0.00s\n' },
    { argv: ['vitest', 'run'], output: 'Tests  2 passed (2)\nTests  3 passed | 1 skipped (4)\n' },
    { argv: ['jest'], output: 'Tests: 2 passed, 2 total\nTests: 1 failed, 3 passed, 4 total\n' },
    { argv: ['vitest', 'run'], output: 'Tests  2 passed (2)\nTests  0 passed (0)\n' },
  ];
  const lines = [
    '{"type":"exec.result","usage":{"input_tokens":7}}', '{"type":"result","is_error":true}', '{"type":"turn.completed"}', '{"type":"end"}',
    'VERDICT: PASS', '{"type":"item.completed"}', '{broken', 'not json', '[1,2]', '{"type":"error"}', '{"type":"result","subtype":"error"}', '',
  ];
  const stats = ['4242 (code (worker) x) Z 1 4241 4241', '7 (a (b) c) R 1 0 0', '77 (node) X 0 0', 'no parens here', ''];
  // 断言计数不变量、测试命令识别、结束帧与协议错误帧现在只有一份 TS 源码：远端打包产物直接内联同一实现，逐例与本地同判。
  const bundle = fs.readFileSync(distWorker, 'utf8');
  for (const needle of ['assertion_invariant: test command executed 0 tests', 'every test must execute', 'exec.result', 'turn.completed']) assert.ok(bundle.includes(needle), `bundle lacks ${needle}`);
  const invariant = cases.map((case_) => parseTestAssertionInvariant(case_.argv, case_.output));
  const testCommand = cases.map((case_) => isTestCommand(case_.argv));
  const failKind = (value: { fail: string | null } | null | undefined): string => value ? String(value.fail) : 'undefined';
  assert.equal(cases.length, 52);
  const kinds = invariant.map(failKind);
  assert.equal(kinds.filter((kind) => kind === 'assertion_invariant: test command executed 0 tests (exit 0 fake green)').length, 9);
  assert.equal(kinds.filter((kind) => kind === 'assertion_invariant: 1 test(s) skipped; every test must execute').length, 9);
  assert.equal(kinds.filter((kind) => kind === 'assertion_invariant: test command exited 0 without any test summary (0 tests ran)').length, 12);
  // 非测试命令不判不变量；正常通过的测试命令为 null。
  assert.equal(kinds.filter((kind) => kind === 'undefined').length, 13);
  assert.equal(kinds.filter((kind) => kind === 'null').length, 9);
  // 逐例锚点：全零汇总、skip、无汇总、pytest 无测试、非测试命令、空输出的 --test。
  assert.deepEqual([0, 1, 3, 5, 11, 21].map((i) => kinds[i]), [
    'assertion_invariant: test command executed 0 tests (exit 0 fake green)',
    'assertion_invariant: 1 test(s) skipped; every test must execute',
    'assertion_invariant: test command exited 0 without any test summary (0 tests ran)',
    'assertion_invariant: test command executed 0 tests (exit 0 fake green)',
    'undefined',
    'assertion_invariant: test command exited 0 without any test summary (0 tests ran)',
  ]);
  assert.equal(testCommand.filter(Boolean).length, 38);
  // 只有 node 自身选项里的 --test 才算测试命令：脚本参数 --test 不算。
  assert.deepEqual(testCommand.slice(16, 22), [false, true, true, true, true, true]);
  assert.equal(isTestCommand(['node', '--test']), true);
  const zombie = stats.map((text) => /^(?:Z|X)$/.test(procState(text)));
  assert.deepEqual(zombie, [true, false, true, false, false]);
  assert.deepEqual(stats.map(procState), ['Z', 'R', 'X', '', '']);
  assert.deepEqual(lines.map((line) => [seesEndMarker(line, 'review'), seesEndMarker(line, 'impl')]), lines.map((line) => [END_TYPES.includes(jsonType(line) ?? '') || /^VERDICT:\s*(?:PASS|FAIL|ASK)\b/i.test(line), END_TYPES.includes(jsonType(line) ?? '')]));
  assert.deepEqual(lines.filter(seesProtocolError), ['{"type":"result","is_error":true}', '{"type":"error"}', '{"type":"result","subtype":"error"}']);
  assert.deepEqual([0, -5, '7', null].map((pid) => isAlive(pid)), [false, false, false, false]);
  assert.equal(isAlive(process.pid), true);
});

/** 独立运行打包产物：`--worker <state.json>` 托管子进程（stdout/stderr 为管道仅为采集诊断）。 */
function runWorkerFile(stateFile: string, env: NodeJS.ProcessEnv): Promise<ProcResult> {
  return runProcess([distWorker, '--worker', stateFile], env, undefined, ['ignore', 'pipe', 'pipe']);
}

function initRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'runner@example.com']);
  git(dir, ['config', 'user.name', 'runner']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['commit', '-m', 'init']);
  return git(dir, ['rev-parse', 'HEAD']);
}

async function workerCase(tmp: string, name: string, repo: string, script: string, req: Record<string, unknown>): Promise<any> {
  const rdir = path.join(tmp, name);
  fs.mkdirSync(rdir, { recursive: true });
  const stateFile = path.join(rdir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ req: { dispatch_id: `hb-${name}`, worktree: repo, executor: 'x', role: 'impl', ...req }, spec: {}, launch: { argv: [process.execPath, script], prompt_mode: 'file' }, host_cfg: {} }));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const ran = await runWorkerFile(stateFile, env);
  assert.equal(ran.code, 0, ran.stderr);
  const resultFile = path.join(rdir, 'result.json');
  assert.equal(fs.existsSync(resultFile), true, ran.stderr || ran.stdout);
  return JSON.parse(fs.readFileSync(resultFile, 'utf8'));
}

test('remote worker fails on a terminal protocol error and clears a recovered error', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-rw-proto-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const script = path.join(tmp, 'fixture.cjs');
  const error = '{"type":"error","message":"stream interrupted"}';
  for (const [name, lines, linger, expected] of [
    ['terminal', [error], false, 1],
    ['recovered', [error, '{"type":"exec.result"}'], true, 0],
    ['retrying', ['{"type":"error","message":"Retrying (1/5)"}'], false, 0],
  ] as const) {
    fs.writeFileSync(script, 'console.log(' + JSON.stringify(lines.join('\n')) + ');\n' + (linger ? 'setInterval(() => {}, 1000);\n' : ''));
    const raw = await workerCase(tmp, name, tmp, script, { tail_grace_ms: 250, timeout_ms: 5000 });
    assert.equal(raw.exit_code, expected, name);
    assert.equal(finalizeRawResult(raw).kind, expected === 0 ? 'done' : 'error', name);
  }
});

test('remote verifier returns a redacted spawn failure with the failed argv', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-rw-spawn-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // POSIX single path component cap is 255 bytes (NAME_MAX); split across two dirs so spawn emits ENOENT (not ENAMETOOLONG) while total path still exceeds the 300-char clip limit.
  const secret = 'fixture-value-' + 'x'.repeat(160);
  const argv = [path.join(tmp, 'pad-' + 'p'.repeat(180), 'missing-tool --token ' + secret), '--check'];
  const hit = await runVerifyCommands(tmp, [argv], null);
  assert.equal(hit.ok, false);
  assert.deepEqual(hit.command, argv);
  assert.match(hit.summary, /Failed to spawn:.*\[REDACTED_SECRET\]/);
  assert.doesNotMatch(hit.summary, /fixture-value/);
  assert.ok(hit.summary.length <= 300);
});

test('remote worker heartbeat counts a late commit, keeps the sliding grace, bounds chatter, and settles on exec.result', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-rw-hb-')));
  const write = (name: string, lines: string[]) => { const file = path.join(tmp, name); fs.writeFileSync(file, `${lines.join('\n')}\n`); return file; };
  try {
    // 1. 临门新提交：timeout_ms 内此后再无输出，但 3000ms 时落了新 commit → HEAD 变化算心跳，滑动宽限续命，不判超时。
    const late = path.join(tmp, 'late');
    const before = initRepo(late);
    const lateScript = write('late.js', [
      "const fs = require('node:fs');",
      "const { execFileSync } = require('node:child_process');",
      "setTimeout(() => process.stdout.write('working\\n'), 1000);",
      "setTimeout(() => { fs.writeFileSync('a.txt', 'late\\n'); execFileSync('git', ['add', 'a.txt']); execFileSync('git', ['commit', '-m', 'late'], { stdio: 'ignore' }); }, 3000);",
      'setTimeout(() => process.exit(0), 4500);',
    ]);
    const lateRes = await workerCase(tmp, 'late', late, lateScript, { timeout_ms: 4000 });
    assert.equal(lateRes.timed_out, false, `late: timed out after ${lateRes.worker_duration_ms}ms`);
    assert.equal(lateRes.exit_code, 0);
    assert.notEqual(lateRes.head_sha, before);
    assert.equal(git(late, ['rev-parse', 'HEAD']), lateRes.head_sha);
    assert.ok(lateRes.worker_duration_ms < 10_000, `late case took ${lateRes.worker_duration_ms}ms`);
    assert.equal(finalizeRawResult(lateRes).kind, 'done');

    // 2. 短促输出后正常退出：滑动宽限内持续有心跳，不误判超时（原有行为不回归）。
    const brief = path.join(tmp, 'brief');
    initRepo(brief);
    const briefScript = write('brief.js', [
      "process.stdout.write('start\\n');",
      "setTimeout(() => process.stdout.write('tick\\n'), 500);",
      "setTimeout(() => process.stdout.write('tock\\n'), 1000);",
      'setTimeout(() => process.exit(0), 1150);',
    ]);
    const briefRes = await workerCase(tmp, 'brief', brief, briefScript, { timeout_ms: 1000 });
    assert.equal(briefRes.timed_out, false, `brief: timed out after ${briefRes.worker_duration_ms}ms`);
    assert.equal(briefRes.exit_code, 0);

    // 3. 持续输出但永不结束：滑动宽限不能无限续命，hard_max 封顶后判 INFRA_TIMEOUT。
    const endless = path.join(tmp, 'endless');
    initRepo(endless);
    const endlessScript = write('endless.js', ["setInterval(() => process.stdout.write('tick\\n'), 100);"]);
    const endlessRes = await workerCase(tmp, 'endless', endless, endlessScript, { timeout_ms: 600 });
    assert.equal(endlessRes.timed_out, true);
    assert.ok(endlessRes.worker_duration_ms < 10_000, `endless case took ${endlessRes.worker_duration_ms}ms`);
    const endlessObs = finalizeRawResult(endlessRes);
    assert.equal(endlessObs.kind, 'error');
    assert.equal(endlessObs.error_code, 'INFRA_TIMEOUT');

    // 4. 通用结束帧 exec.result：输出后进程挂住，tail_grace 到期即收尾并按正常完成处理。
    const frame = path.join(tmp, 'frame');
    initRepo(frame);
    const frameScript = write('frame.js', ['setTimeout(() => process.stdout.write(\'{"type":"exec.result"}\\n\'), 100);']);
    const frameRes = await workerCase(tmp, 'frame', frame, frameScript, { timeout_ms: 60_000, tail_grace_ms: 400 });
    assert.equal(frameRes.timed_out, false);
    assert.equal(frameRes.exit_code, 0);
    assert.ok(frameRes.worker_duration_ms < 10_000, `frame case took ${frameRes.worker_duration_ms}ms`);

    // 5. 结束帧先到、随后进程挂住静默并越过常规超时：尾部宽限内停用普通超时判断（静默心跳宽限 1s 会先于尾部宽限到期），按正常完成收尾。
    //    setInterval 维持事件循环：只打印一次的脚本在帧后自然退出，走不到尾部宽限。
    const silent = path.join(tmp, 'silent');
    initRepo(silent);
    const silentScript = write('silent.js', ['setInterval(() => {}, 1000);', 'setTimeout(() => process.stdout.write(\'{"type":"exec.result"}\\n\'), 200);']);
    const silentRes = await workerCase(tmp, 'silent', silent, silentScript, { timeout_ms: 2000, tail_grace_ms: 1500 });
    assert.equal(silentRes.timed_out, false, `silent: timed out after ${silentRes.worker_duration_ms}ms`);
    assert.equal(silentRes.exit_code, 0);
    assert.ok(silentRes.worker_duration_ms < 5500, `silent case took ${silentRes.worker_duration_ms}ms`);
    assert.equal(finalizeRawResult(silentRes).kind, 'done');

    // 6. 尾部宽限仍受总上限封顶：结束帧后挂死不能无限等。
    const stuck = path.join(tmp, 'stuck');
    initRepo(stuck);
    const stuckScript = write('stuck.js', ['setInterval(() => {}, 1000);', 'setTimeout(() => process.stdout.write(\'{"type":"exec.result"}\\n\'), 100);']);
    const stuckRes = await workerCase(tmp, 'stuck', stuck, stuckScript, { timeout_ms: 1000, tail_grace_ms: 120_000 });
    assert.equal(stuckRes.timed_out, true);
    assert.ok(stuckRes.worker_duration_ms >= 1900 && stuckRes.worker_duration_ms < 5000, `stuck case took ${stuckRes.worker_duration_ms}ms`);
    assert.equal(finalizeRawResult(stuckRes).error_code, 'INFRA_TIMEOUT');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('verify-patch op replays the allowed patch in a detached verifier worktree, enforces scope and the assertion invariant, and cleans up', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-rw-vp-')));
  const repo = path.join(tmp, 'repo');
  const runs = path.join(tmp, 'runs');
  const wtRoot = path.join(tmp, 'wt');
  // 子进程里的真实 `node --test` 需要脱离外层 node:test 上下文，才会打印断言汇总行。
  const savedCtx = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    initRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'));
    fs.mkdirSync(path.join(repo, 'tests'));
    fs.writeFileSync(path.join(repo, 'src', 'ok.ts'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(repo, 'tests', 'skip.test.ts'), "const test = require('node:test');\ntest('runs', () => {});\ntest('posix only', { skip: true }, () => {});\n");
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'base']);
    const base = git(repo, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(repo, 'src', 'ok.ts'), 'export const ok = 2;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'head']);
    const head = git(repo, ['rev-parse', 'HEAD']);
    let sshTimeoutMs = 0;
    const localNodeTimedExec: SshExecFn = async (bin, args, opts) => {
      sshTimeoutMs = opts.timeoutMs ?? 0;
      return localNodeExec(bin, args, opts);
    };
    const envCfg = {
      sshHosts: { 'gpu-box': { ssh_host: 'compute.example.test', runs_dir: runs, repo_dir: repo, worktrees_root: wtRoot, env: { HUFU_VERIFY_HOST: 'from-host', FORCE_COLOR: '1', CLICOLOR_FORCE: '1', GITLAB_TOKEN: 'blocked' } } },
    };
    const verify = (req: Record<string, unknown>) => runSshOp('verify-patch', { host: 'gpu-box', worktree: repo, base_sha: base, head_sha: head, ...req }, envCfg, localNodeTimedExec);
    const strays = () => (fs.existsSync(wtRoot) ? fs.readdirSync(wtRoot).filter((name) => name.startsWith('hufu-verify-')) : []);
    const worktrees = () => git(repo, ['worktree', 'list', '--porcelain']).split('\n\n').filter(Boolean).length;
    const exitWith = (code: number) => [process.execPath, '-e', `process.exit(${code})`];

    const ok = await verify({ allowed_files: ['src/ok.ts'], verify_commands: [exitWith(0)] });
    assert.deepEqual(ok, { code: 0, out: { ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true } });
    assert.ok(sshTimeoutMs > 1_000_000, `verify-patch ssh timeout ${sshTimeoutMs}ms`);
    assert.equal(worktrees(), 1);
    assert.deepEqual(strays(), []);

    const envProbe = [process.execPath, '-e', "if (process.env.HUFU_VERIFY_HOST !== 'from-host' || !process.env.PATH || process.env.NO_COLOR !== '1' || process.env.FORCE_COLOR || process.env.CLICOLOR_FORCE || process.env.GITLAB_TOKEN || process.env.GCM_INTERACTIVE !== 'never') process.exit(9)"];
    const hostEnv = await verify({ allowed_files: ['src/ok.ts'], verify_commands: [envProbe] });
    assert.equal((hostEnv.out as { ok: boolean }).ok, true, JSON.stringify(hostEnv.out));
    const noisy = await verify({ allowed_files: ['src/ok.ts'], verify_commands: [[process.execPath, '-e', "process.stdout.write('x'.repeat(2 * 1024 * 1024))"]] });
    assert.equal((noisy.out as { ok: boolean }).ok, false);
    assert.match((noisy.out as { summary: string }).summary, /output exceeded/);

    // 真实零测试假绿：glob 匹配不到任何文件、exit 0 且无汇总断言 → 拦截。
    const zeroCmd = [process.execPath, '--test', 'none*.test.ts'];
    const zero = await verify({ allowed_files: ['src/ok.ts'], verify_commands: [zeroCmd] });
    assert.deepEqual(zero.out, { ok: false, exit_code: 0, summary: 'assertion_invariant: test command executed 0 tests (exit 0 fake green)', assertions_run: 0, assertions_skipped: 0, command: zeroCmd, verifier_cleaned: true });
    assert.equal(worktrees(), 1);
    // 真实跳过：有 skip 即判失败（每个用例都必须执行）。
    const skippedCmd = [process.execPath, '--test', 'tests/skip.test.ts'];
    const skipped = await verify({ allowed_files: ['src/ok.ts'], verify_commands: [skippedCmd] });
    assert.deepEqual(skipped.out, { ok: false, exit_code: 0, summary: 'assertion_invariant: 1 test(s) skipped; every test must execute', assertions_run: 1, assertions_skipped: 1, command: skippedCmd, verifier_cleaned: true });
    assert.equal(worktrees(), 1);

    const failing = await verify({ allowed_files: ['src/ok.ts'], verify_commands: [exitWith(2)] });
    assert.equal((failing.out as { ok: boolean }).ok, false);
    assert.equal((failing.out as { exit_code: number }).exit_code, 2);
    assert.equal((failing.out as { verifier_cleaned: boolean }).verifier_cleaned, true);
    assert.equal(worktrees(), 1);

    fs.writeFileSync(path.join(repo, 'src', 'other.ts'), 'export const other = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'outside']);
    const wide = git(repo, ['rev-parse', 'HEAD']);
    const scoped = await verify({ head_sha: wide, allowed_files: ['src/ok.ts'], verify_commands: [exitWith(0)] });
    assert.deepEqual(scoped, { code: 0, out: { ok: false, exit_code: 1, summary: 'scope_violation: src/other.ts', code: 'scope_violation', outside: ['src/other.ts'], allowed_files: ['src/ok.ts'], verifier_cleaned: true } });
    assert.equal(worktrees(), 1);
    // allowed_files 为空 = 不限制范围。
    const unrestricted = await verify({ head_sha: wide, allowed_files: [], verify_commands: [exitWith(0)] });
    assert.equal((unrestricted.out as { ok: boolean }).ok, true);
    assert.equal(worktrees(), 1);

    const invalid = await verify({ base_sha: 'deadbeef', allowed_files: ['src/ok.ts'], verify_commands: [] });
    assert.deepEqual(invalid.out, { ok: false, exit_code: 1, summary: 'verify_patch: invalid worktree, base_sha or head_sha', verifier_cleaned: true });

    // 只判范围（空命令）：不建裁判工作树；越界照常拦截。
    const scopeOnly = await verify({ allowed_files: ['src/ok.ts'], verify_commands: [] });
    assert.deepEqual(scopeOnly, { code: 0, out: { ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true } });
    assert.deepEqual(strays(), []);
    assert.equal(worktrees(), 1);
    const scopeWide = await verify({ head_sha: wide, allowed_files: ['src/ok.ts'], verify_commands: [] });
    assert.equal((scopeWide.out as { code?: string }).code, 'scope_violation');
    assert.deepEqual(strays(), []);

    // 引擎剩余预算：写进远端请求并压低 ssh 超时；远端在预算尾部前掐断命令（留出清理余量，须先于 ssh 硬超时收敛），
    // 以 budget_exhausted 收口（不归咎票据），裁判工作树照常清理。
    const capped = await verify({ allowed_files: ['src/ok.ts'], verify_commands: [[process.execPath, '-e', 'setTimeout(() => {}, 30_000)']], timeout_ms: 20_000 });
    assert.equal(sshTimeoutMs, 20_000, 'the remaining budget must cap the ssh call');
    assert.equal((capped.out as { ok: boolean }).ok, false);
    assert.equal((capped.out as { budget_exhausted?: boolean }).budget_exhausted, true, JSON.stringify(capped.out));
    assert.equal((capped.out as { verifier_cleaned: boolean }).verifier_cleaned, true);
    assert.equal(worktrees(), 1);
    assert.deepEqual(strays(), []);
  } finally {
    if (savedCtx !== undefined) process.env.NODE_TEST_CONTEXT = savedCtx;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('remote verifier waits for inherited pipes and cleans up the process group before returning', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-rw-pipes-')));
  const pidFile = path.join(tmp, 'background.pid');
  // 命令进程派生一个继承管道的后台孙进程后自己退出：verifier 须等管道收束，并按进程组把孙进程一并带走。
  const child = `const { spawn } = require('node:child_process');
const fs = require('node:fs');
    const bg = spawn(process.execPath, ['-e', "setTimeout(() => {}, 30000)"], { stdio: 'inherit' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(bg.pid));`;
  let pid = 0;
  try {
    const started = Date.now();
    const result = await runVerifyCommands(tmp, [[process.execPath, '-e', child]], null, {}, 400);
    const elapsed = (Date.now() - started) / 1000;
    for (let i = 0; i < 20 && !fs.existsSync(pidFile); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    pid = Number(fs.readFileSync(pidFile, 'utf8')) || 0;
    for (let i = 0; i < 20 && isAlive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    const orphanAlive = isAlive(pid);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.match(result.summary, /timed out/);
    assert.ok(elapsed < 8, `verifier took ${elapsed}s to settle inherited pipes`);
    // POSIX 上孙进程与命令进程同组，随组一并收束；Windows 无进程组信号，孙进程由下方兜底清理。
    if (process.platform !== 'win32') assert.equal(orphanAlive, false, 'background child must be reaped with its process group');
  } finally {
    if (pid && isAlive(pid)) { try { process.kill(pid); } catch { /* already gone */ } }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('remote verifier cleanup does not report a clean room as cleaned while its worktree registration survives', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-rw-drop-')));
  const repo = path.join(tmp, 'repo');
  const realGit = (args: string[]) => ({ code: 0, stdout: execFileSync('git', args, { encoding: 'utf8', shell: false, windowsHide: true }), stderr: '', timedOut: false });
  const room = (name: string) => {
    const holder = path.join(tmp, name);
    git(repo, ['worktree', 'add', '--detach', path.join(holder, 'wt'), 'HEAD']);
    return holder;
  };
  try {
    initRepo(repo);
    const [stale, unproven, clean] = [room('stale'), room('unproven'), room('clean')];
    // 三种收尾：remove 失败但目录被兜底清掉（登记残留）、remove 成功但登记列表读不到（无法证明）、一切正常。
    const drop = (holder: string, failRemove: boolean, failList: boolean) => dropVerifier(path.join(holder, 'wt'), holder, repo, true, false, (args) => {
      if (args.includes('remove') && failRemove) return { code: 1, stdout: '', stderr: 'simulated remove failure', timedOut: false };
      if (args.includes('list') && failList) return { code: 128, stdout: '', stderr: 'simulated list failure', timedOut: false };
      return realGit(args);
    });
    const listing = git(repo, ['worktree', 'list', '--porcelain']);
    const out = { stale: drop(stale, true, false), unproven: drop(unproven, false, true), clean: drop(clean, false, false) };
    assert.equal(out.stale, false, 'a leftover worktree registration is not a cleaned clean room');
    assert.equal(parseWtEntry(listing, path.join(stale, 'wt')).registered, true, 'the failed remove really left the registration behind');
    assert.equal(out.unproven, false, 'an unreadable worktree list cannot prove the registration is gone');
    assert.equal(out.clean, true);
    assert.deepEqual([stale, unproven, clean].map((holder) => !fs.existsSync(holder)), [true, true, true], 'the directory fallback runs regardless');
    assert.equal(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).length, 2, 'only the stale registration is left');
    git(repo, ['worktree', 'prune']);
    assert.equal(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
