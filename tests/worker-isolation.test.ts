import assert from 'node:assert/strict';
import test from 'node:test';
import { buildWorkerEnv } from '../src/env.ts';
import { executorPreset, isSubstantiveProgressLine } from '../src/runner-shared.ts';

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
