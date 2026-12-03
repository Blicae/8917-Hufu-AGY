import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildWorkerEnv } from '../src/env.ts';
import { executorPreset, isSubstantiveProgressLine } from '../src/runner-shared.ts';
import { isVerifyInfraFailure } from '../src/shared-deps.ts';

for (const [format, lines] of [
  ['JSON text frames', ['{"type":"text","data":"npm test --token supersecretvalue --api-key xxx"}']],
  ['plain text', ['curl --token supersecretvalue', 'git clone --password xxx']],
] as const) test(format + ' redact space-delimited CLI secrets in live activity', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-worker-isolation-'));
  const runner = fileURLToPath(new URL('../src/local-runner.ts', import.meta.url));
  const prompt = path.join(root, 'prompt.md'), receipt = path.join(root, 'receipt.json');
  const state = path.join(root, 'state.json'), livePath = path.join(root, 'live.json');
  const request = path.join(root, 'request.json'), stop = path.join(root, 'stop');
  const cli = path.join(root, 'stream.mjs');
  fs.writeFileSync(cli, `
import fs from 'node:fs';
fs.readFileSync(0);
console.log(${JSON.stringify(lines.join('\n'))});
const timer = setInterval(() => { if (fs.existsSync('stop')) clearInterval(timer); }, 50);
setTimeout(() => process.exit(1), 10000).unref();
`);
  fs.writeFileSync(prompt, 'run');
  const req = { dispatch_id: 'json-text', receipt_path: receipt, prompt_path: prompt, worktree: root, host: 'local', executor: 'fixture', role: 'impl' };
  fs.writeFileSync(request, JSON.stringify(req));
  fs.writeFileSync(state, JSON.stringify({ req, started_at: new Date().toISOString(), spec: { command: process.execPath, args: [cli] } }));
  const worker = spawn(process.execPath, [runner, 'worker', '--state', state], { shell: false, windowsHide: true, stdio: 'ignore' });
  const closed = once(worker, 'close');
  try {
    for (let i = 0; i < 100 && !fs.existsSync(livePath) && worker.exitCode === null; i++) await delay(50);
    const live = fs.readFileSync(livePath, 'utf8');
    const status = execFileSync(process.execPath, [runner, 'status', '--request', request], { encoding: 'utf8', shell: false, windowsHide: true });
    const expected = format === 'plain text' ? ['curl --token [REDACTED_SECRET]', 'git clone --password [REDACTED_SECRET]'] : ['npm test --token [REDACTED_SECRET] --api-key [REDACTED_SECRET]'];
    assert.doesNotMatch(live + status, /supersecretvalue|\bxxx\b/);
    assert.deepEqual(JSON.parse(live).recent_steps, expected);
    assert.equal(JSON.parse(status).activity, expected.at(-1));
  } finally {
    fs.writeFileSync(stop, '');
    await closed;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('substantive progress distinguishes runner heartbeats from code and tool work', () => {
  for (const line of [
    '', '  ', '\x1b[?25l\x1b[36m⠋\x1b[0m', '[###---] 50%', 'Waiting 56s / 1m', 'waiting 12s',
    'reconnecting', 'Retrying in 3s (attempt 2/5)', 'rate limit', 'Backoff: 10s', 'heartbeat', 'keepalive',
    'skipped (not-due)', '⠋ Reconnecting... 2/5 (Selected model is at capacity...)',
    '{"type":"heartbeat"}', '{"type":"ping","tick":4}', '{"type":"keepalive"}',
    '{"type":"usage","input_tokens":20}', '{"type":"error","message":"Reconnecting... 2/5 (Selected model is at capacity...)"}',
  ]) assert.equal(isSubstantiveProgressLine(line), false, line);
  for (const line of [
    '  \x1b[32mUpdated src/example.ts\x1b[0m', 'waiting for the build to finish', 'heartbeat()', 'rate limit handling now covered',
    'export const ready = true;', 'ok 1 - accepts input', 'VERDICT: PASS',
    '{"type":"tool_call","toolName":"read_file"}', '{"type":"tool_result","content":"ok"}',
  ]) assert.equal(isSubstantiveProgressLine(line), true, line);
});

test('only verifier timeout markers classify a timeout as verify infrastructure failure', () => {
  assert.equal(isVerifyInfraFailure('Error: connect ETIMEDOUT 127.0.0.1:443', 1), false);
  assert.equal(isVerifyInfraFailure('verify command timed out', 1), true);
  assert.equal(isVerifyInfraFailure('verify_patch: verify budget exhausted', 1), true);
});

test('worker env filters nested host context from inherited and explicit env while preserving model credentials', () => {
  const nested = [
    'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_THREAD_ID', 'ANTIGRAVITY_LS_ADDRESS',
    'AGENT_AUTOLOOP_RUN', 'VSCODE_IPC_HOOK_CLI', 'CURSOR_TRACE_ID', 'GEMINI_CLI_IDE_SERVER_PORT',
    'OPENCODE_CLIENT', 'HUFU_RUNNER_EXECUTORS_JSON', 'HUFU_SPEC_ENV_JSON', 'hufu_worker', 'hufu_disable_hooks',
  ];
  const safe = {
    ANTHROPIC_AUTH_TOKEN: 'test-only', CLAUDE_CODE_OAUTH_TOKEN: 'test-only', OPENAI_API_KEY: 'test-only',
    CODEX_API_KEY: 'test-only', CODEX_HOME: 'config-root', CURSOR_API_KEY: 'test-only', GEMINI_API_KEY: 'test-only',
  };
  const host = Object.fromEntries(nested.map((key) => [key, 'host-only']));
  const env = buildWorkerEnv({ ...host, ...safe }, nested, { ...host, HUFU_WORKER: '0', HUFU_DISABLE_HOOKS: '0' });
  for (const key of nested) assert.equal(Object.hasOwn(env, key), false, key);
  for (const [key, value] of Object.entries(safe)) assert.equal(env[key], value, key);
  assert.equal(env.HUFU_WORKER, '1');
  assert.equal(env.HUFU_DISABLE_HOOKS, '1');
  for (const platform of ['win32', 'linux']) {
    const preset = executorPreset('codex', platform)!;
    for (const args of [preset.args, preset.review_args]) assert.ok(!args?.includes('--ignore-user-config'));
  }
});
