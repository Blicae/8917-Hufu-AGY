import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { redactInlineDiff, redactSecrets } from '../src/env.ts';
import { parseVerdict } from '../src/runner-io.ts';
import {
  buildInlinePrompt,
  buildLaunch,
  defaultSshExec,
  finalizeRawResult,
  loadRemoteWorkerSource,
  quotaFromStderrTail,
  runSshOp,
} from '../src/ssh-runner.ts';
import { extractCliUsage } from '../src/token-ledger.ts';

const root = process.cwd();
const srcPy = path.join(root, 'src', 'remote-worker.py');
const distPy = path.join(root, 'dist', 'remote-worker.py');

function findPython(): string {
  const pyBin = (['python3', 'python'] as const).find((bin) => {
    try {
      execFileSync(bin, ['--version'], { stdio: 'ignore', shell: false, windowsHide: true });
      return true;
    } catch {
      return false;
    }
  });
  assert.ok(pyBin, 'python3/python required for remote-worker verification');
  return pyBin;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true }).trim();
}

test('dist/remote-worker.py is the packaged dumb executor', () => {
  assert.equal(fs.existsSync(distPy), true, 'run npm run build so dist/remote-worker.py exists');
  const src = fs.readFileSync(srcPy, 'utf8');
  const dist = fs.readFileSync(distPy, 'utf8');
  assert.equal(dist, src);
  assert.equal(loadRemoteWorkerSource(), src);
  for (const banned of ['PRESETS', 'INLINE_KV_RE', 'VERDICT:', 'input_tokens', 'QUOTA_RE', 'ghpat-']) {
    assert.equal(src.includes(banned), false, banned);
  }
  assert.match(src, /def run_worker/);
  assert.match(src, /def handle_host_probe/);
  assert.match(src, /def handle_resolve_ref/);
  const runner = fs.readFileSync(path.join(root, 'src', 'ssh-runner.ts'), 'utf8');
  assert.match(runner, /shell:\s*false/);
  assert.match(runner, /windowsHide:\s*true/);
  assert.equal(runner.includes('shell: true'), false);
  assert.match(runner, /BatchMode=yes/);
  assert.match(runner, /StrictHostKeyChecking=yes/);
  assert.match(runner, /path\.join\(here, 'remote-worker\.py'\)/);
  assert.match(runner, /path\.join\(here, '\.\.', 'dist', 'remote-worker\.py'\)/);
  assert.match(runner, /path\.join\(here, '\.\.', 'src', 'remote-worker\.py'\)/);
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
    assert.match(call.args.at(-1) ?? '', /python3 -u -c /);
    assert.ok(call.args.join(' ').length < 512);
    const payload = JSON.parse(call.stdinText ?? '{}') as { script?: string; launch?: { argv?: string[] }; finalize_js?: string };
    assert.equal(payload.script, fs.readFileSync(distPy, 'utf8'));
    assert.match(payload.script ?? '', /def run_worker/);
    assert.equal((payload.script ?? '').includes('INLINE_KV_RE'), false);
    assert.match(payload.finalize_js ?? '', /--finalize-raw/);
    assert.equal(payload.launch?.argv?.[0], 'codex');
    assert.ok(payload.launch?.argv?.includes('--dangerously-bypass-approvals-and-sandbox'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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
  const py = findPython();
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
    const localPyExec = async (_bin: string, args: string[], opts: { stdinText?: string; timeoutMs?: number }) => {
      const remoteCmd = args.at(-1) ?? '';
      const matched = remoteCmd.match(/-c\s+"([^"]+)"/);
      assert.ok(matched?.[1], 'expected inline -c bootstrap');
      return defaultSshExec(py, ['-u', '-c', matched[1]], opts);
    };
    const probe = await runSshOp('host-probe', { host: 'gpu-box' }, envCfg, localPyExec);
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

    const head = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: repo, ref: 'HEAD' }, envCfg, localPyExec);
    assert.equal((head.out as { sha: string }).sha, base);
    const branch = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: repo, ref: 'feat/中文' }, envCfg, localPyExec);
    assert.equal((branch.out as { sha: string }).sha, base);
    const bad = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: repo, ref: 'feat/../x' }, envCfg, localPyExec);
    assert.equal((bad.out as { sha: string | null }).sha, null);
    const missing = await runSshOp('resolve-ref', { host: 'gpu-box', worktree: repo, ref: 'HEAD' }, {
      sshHosts: { 'gpu-box': { ssh_host: 'compute.example.internal', runs_dir: runs } },
    }, localPyExec);
    assert.equal((missing.out as { sha: string | null }).sha, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const WORKER_BOOT = "import json,sys;getattr(sys.stdout,'reconfigure',lambda **k:None)(encoding='utf-8');p=json.loads(sys.stdin.buffer.read().decode('utf-8'));exec(p['script'],{'__name__':'__main__','_P':p})";

function runWorker(py: string, payload: unknown, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(py, ['-u', '-c', WORKER_BOOT], { shell: false, windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout?.on('data', (c) => { stdout += c; });
    child.stderr?.on('data', (c) => { stderr += c; });
    child.on('error', (err) => resolve({ code: null, stdout, stderr: stderr + err.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin?.end(JSON.stringify(payload));
  });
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
  const py = findPython();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-rw-diff-lock-'));
  const logPath = path.join(tmp, 'git-calls.jsonl');
  const runs = path.join(tmp, 'runs');
  const wt = path.join(tmp, 'wt');
  fs.mkdirSync(wt, { recursive: true });
  const logLiteral = JSON.stringify(logPath);
  const patched = `import json as _json, subprocess as _subprocess, threading as _threading, time as _time
_log = ${logLiteral}
_lock = _threading.Lock()
def _run(args, **kwargs):
    cmd = [str(x) for x in args]
    if cmd and cmd[0] == "git":
        env = kwargs.get("env") or {}
        rec = {"at": _time.time(), "locks": env.get("GIT_OPTIONAL_LOCKS", ""), "args": cmd}
        with _lock:
            with open(_log, "a", encoding="utf-8") as fh:
                fh.write(_json.dumps(rec) + "\\n")
        _time.sleep(0.4)
        return _subprocess.CompletedProcess(cmd, 0, stdout="ok\\n", stderr="")
    raise AssertionError("unexpected subprocess: " + " ".join(cmd))
_subprocess.run = _run
${fs.readFileSync(srcPy, 'utf8')}`;
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  try {
    const diff = await runWorker(py, {
      script: patched,
      op: 'start',
      phase: 'diff',
      req: { worktree: wt, base_sha: base, head_sha: head },
    }, { ...process.env });
    assert.equal(diff.code, 0, diff.stderr);
    const body = JSON.parse(diff.stdout) as { ok?: boolean; stat?: string; diff?: string };
    assert.equal(body.ok, true, diff.stdout);
    assert.equal(body.stat?.trim(), 'ok');
    assert.equal(body.diff?.trim(), 'ok');
    const logs = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as { at: number; locks: string; args: string[] });
    assert.equal(logs.length, 2);
    const starts = logs.map((row) => row.at).sort((a, b) => a - b);
    assert.ok((starts[1] ?? 0) - (starts[0] ?? 0) < 0.25, `git queries ran sequentially: ${starts.join(',')}`);
    for (const row of logs) {
      assert.equal(row.locks, '0');
      assert.ok(row.args.includes('diff.autoRefreshIndex=false'));
      assert.ok(row.args.includes('diff'));
      assert.equal(row.args.includes('shell'), false);
    }
    assert.equal(logs.some((row) => row.args.includes('--stat')), true);
    assert.equal(logs.some((row) => row.args.includes('diff') && !row.args.includes('--stat')), true);

    const hollow = await runWorker(py, {
      script: fs.readFileSync(srcPy, 'utf8'),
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
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('W2B R2 regressions: omit host node_bin with raw fallback, single file arg, streaming UTF-8, and multiline secret order', async () => {
  const py = findPython();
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

    const probePy = `
import json, os, shutil, sys
from pathlib import Path
ns = {'__name__': 'rw_mod'}
exec(Path(${JSON.stringify(srcPy)}).read_text(encoding='utf-8'), ns)
os.environ['HUFU_NODE'] = r'C:\\nonexistent\\win\\node.exe'
orig_which = shutil.which
shutil.which = lambda _name: None
host_cfg = {'runs_dir': ${JSON.stringify(runs)}}
rdir = ns['run_dir_for'](host_cfg, 'd-fb')
ns['atomic_write'](rdir / 'state.json', {'req': {'dispatch_id': 'd-fb'}})
ns['atomic_write'](rdir / 'receipt.json', {'schema_version': 1, 'dispatch_id': 'd-fb', 'remote': 'alive', 'kind': 'started'})
ns['_write_raw'](rdir, {'hufu_raw_result': True, 'dispatch_id': 'd-fb', 'role': 'impl', 'stdout': 'all good', 'stderr': '', 'combined': 'all good', 'exit_code': 0})
shutil.which = orig_which
got = ns['handle_status']({'req': {'dispatch_id': 'd-fb'}, 'host_cfg': host_cfg})
print(json.dumps(got))
`;
    const fbOut = execFileSync(py, ['-c', probePy], { encoding: 'utf8', shell: false, windowsHide: true });
    const rawGot = JSON.parse(fbOut.trim()) as Record<string, unknown>;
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
      const startPy = `
import json, subprocess
from pathlib import Path
class _P:
    pid = 999999
subprocess.Popen = lambda *a, **kw: _P()
_P_IN = ${JSON.stringify({
  op: 'start',
  script: 'print("noop")',
  req: { dispatch_id: specCase.id, role: specCase.role, executor: specCase.executor, worktree: wt },
  host_cfg: { runs_dir: runs },
  executors: { [specCase.executor]: specCase.spec },
  families: { [specCase.executor]: 'pi' },
  launch,
  prompt_text: 'hello',
})}
ns = {'__name__': 'rw_start'}
src = Path(${JSON.stringify(srcPy)}).read_text(encoding='utf-8')
exec(src.split('def main(', 1)[0], ns)
ns['handle_start'](_P_IN)
rdir = ns['run_dir_for'](_P_IN['host_cfg'], ${JSON.stringify(specCase.id)})
print(json.dumps(ns['read_json'](rdir / 'state.json')['launch']['argv']))
`;
      const argvOut = execFileSync(py, ['-c', startPy], { encoding: 'utf8', shell: false, windowsHide: true });
      const boundArgv = JSON.parse(argvOut.trim()) as string[];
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
    const localPyExec = async (_bin: string, args: string[], opts: { stdinText?: string; timeoutMs?: number }) => {
      const remoteCmd = args.at(-1) ?? '';
      const matched = remoteCmd.match(/-c\s+"([^"]+)"/);
      assert.ok(matched?.[1]);
      return defaultSshExec(py, ['-u', '-c', matched[1]], opts);
    };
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
    const mk = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wtSync, branch: 'feat/r-sync', base_sha: sha1 }, syncHost, localPyExec);
    assert.equal((mk.out as { ok: boolean }).ok, true);
    fs.writeFileSync(path.join(syncRepo, 'b.txt'), '2\n');
    git(syncRepo, ['add', 'b.txt']);
    git(syncRepo, ['commit', '-m', 'c2']);
    const sha2 = git(syncRepo, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(wtSync, 'dirty.tmp'), 'x\n');
    const dirtyRemote = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wtSync, branch: 'feat/r-sync', base_sha: sha2, sync_from_sha: sha1 }, syncHost, localPyExec);
    assert.equal((dirtyRemote.out as { ok: boolean; error?: string }).error, 'worktree_dirty');
    fs.unlinkSync(path.join(wtSync, 'dirty.tmp'));
    const okRemote = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wtSync, branch: 'feat/r-sync', base_sha: sha2, sync_from_sha: sha1 }, syncHost, localPyExec);
    assert.equal((okRemote.out as { ok: boolean; synced?: boolean }).ok, true);
    assert.equal((okRemote.out as { ok: boolean; synced?: boolean }).synced, true);
    assert.equal(git(wtSync, ['rev-parse', 'HEAD']), sha2);

    fs.writeFileSync(path.join(syncRepo, '.git', 'info', 'exclude'), 'local-ignored.txt\n');
    fs.writeFileSync(path.join(wtSync, 'local-ignored.txt'), 'preserve-me\n');
    fs.writeFileSync(path.join(syncRepo, 'local-ignored.txt'), 'upstream\n');
    git(syncRepo, ['add', '-f', 'local-ignored.txt']);
    git(syncRepo, ['commit', '-m', 'add ignored']);
    const sha3 = git(syncRepo, ['rev-parse', 'HEAD']);
    const ignRemote = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wtSync, branch: 'feat/r-sync', base_sha: sha3, sync_from_sha: sha2 }, syncHost, localPyExec);
    assert.equal((ignRemote.out as { ok: boolean; error?: string }).ok, false);
    assert.equal((ignRemote.out as { ok: boolean; error?: string }).error, 'worktree_ignored_conflict');
    assert.equal(fs.readFileSync(path.join(wtSync, 'local-ignored.txt'), 'utf8'), 'preserve-me\n');

    fs.writeFileSync(path.join(syncRepo, '.git', 'info', 'exclude'), 'local-ignored.txt\nren-ignored.txt\n');
    fs.writeFileSync(path.join(wtSync, 'ren-ignored.txt'), 'preserve-ren\n');
    git(syncRepo, ['mv', 'a.txt', 'ren-ignored.txt']);
    git(syncRepo, ['commit', '-m', 'rename a.txt']);
    const sha4 = git(syncRepo, ['rev-parse', 'HEAD']);
    const renRemote = await runSshOp('ensure-worktree', { host: 'gpu-box', worktree: wtSync, branch: 'feat/r-sync', base_sha: sha4, sync_from_sha: sha2 }, syncHost, localPyExec);
    assert.equal((renRemote.out as { ok: boolean; error?: string }).ok, false);
    assert.equal((renRemote.out as { ok: boolean; error?: string }).error, 'worktree_ignored_conflict');
    assert.equal(fs.readFileSync(path.join(wtSync, 'ren-ignored.txt'), 'utf8'), 'preserve-ren\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
