import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HufuEngine } from '../src/engine.ts';
import { collectBuiltinOrcaTelemetry, remoteOrcaProbes, type OrcaDeps, type OrcaRun } from '../src/orca-telemetry.ts';
import type { HufuConfig, TelemetrySnapshot } from '../src/types.ts';

const SECRET_EMAIL = 'person@example.com';
const SECRET_TOKEN = 'sk-test-fixture';
const now = new Date('2026-12-01T00:00:00.000Z');
const root = fileURLToPath(new URL('..', import.meta.url));
const bridgePath = path.join(root, 'scripts', 'telemetry-bridge.mjs');
const bridgeHref = new URL('../scripts/telemetry-bridge.mjs', import.meta.url).href;

interface Pool {
  pool: string;
  decision: string;
  used_pct: number | null;
  cap_pct: number | null;
  hours_to_reset: number | null;
  soft_warn?: boolean;
  burn_pressure?: number | null;
  reason?: string;
}
interface Snapshot {
  source: string;
  stale: boolean;
  checked_at: string;
  pools: Record<string, Pool>;
}
interface RunOpts { timeout: number; shell: false; windowsHide: true }
interface RunResult { code: number | null; stdout: string; stderr?: string }
type Runner = (command: string, args: string[], opts: RunOpts) => Promise<RunResult> | RunResult;

const bridge = await import(bridgeHref) as {
  collectTelemetry: (opts?: { runner?: Runner; argv?: string[]; env?: Record<string, string | undefined>; now?: Date }) => Promise<Snapshot>;
  normalizeOrcaAccounts: (raw: unknown, now?: Date) => Record<string, Pool>;
};
const { collectTelemetry, normalizeOrcaAccounts } = bridge;

function assertRedacted(text: string): void {
  assert.equal(text.includes(SECRET_EMAIL), false);
  assert.equal(text.includes(SECRET_TOKEN), false);
  assert.equal(text.includes('fixture-api-key'), false);
  assert.equal(text.includes('"email"'), false);
  assert.equal(text.includes('"token"'), false);
  assert.equal(text.includes('"api_key"'), false);
}

function isolatedEnv(): { env: NodeJS.ProcessEnv; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-tel-'));
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'hufu_telemetry_fallback_cmd') delete env[key];
  }
  env.PATH = dir;
  env.Path = dir;
  return { env, dir };
}

function exitCode(err: Error | null): number {
  if (!err) return 0;
  const bag = err as Error & { status?: unknown; code?: unknown };
  if (typeof bag.status === 'number') return bag.status;
  if (typeof bag.code === 'number') return bag.code;
  return 1;
}

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [bridgePath, ...args], {
      cwd: root,
      env,
      windowsHide: true,
      shell: false,
      timeout: 12_000,
      encoding: 'utf8',
      maxBuffer: 1_048_576,
    }, (err, stdout, stderr) => {
      resolve({
        code: exitCode(err),
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
      });
    });
  });
}

function parseLine(stdout: string): Snapshot {
  const lines = stdout.split(/\r?\n/).filter((line) => line.length > 0);
  assert.equal(lines.length, 1);
  const line = lines[0];
  assert.ok(line);
  return JSON.parse(line) as Snapshot;
}

test('normalizeOrcaAccounts parses pools and strips email and token', () => {
  const wrapped = normalizeOrcaAccounts({
    email: SECRET_EMAIL,
    token: SECRET_TOKEN,
    accounts: [
      { provider: 'codex', used_pct: 10, cap_pct: 100, hours_to_reset: 9, email: SECRET_EMAIL, token: SECRET_TOKEN },
      {
        provider: 'codex',
        email: SECRET_EMAIL,
        token: SECRET_TOKEN,
        api_key: 'fixture-api-key',
        used_pct: 96,
        cap_pct: 100,
        hours_to_reset: 3,
        burn_pressure: 4.5,
      },
      { pool: 'grok', provider: 'xai', used_pct: '82', cap_pct: 80, reset_at: '2026-12-01T06:30:00.000Z', email: SECRET_EMAIL },
      { provider: 'cursor', used_pct: 10, cap_pct: null },
      { provider: SECRET_EMAIL, used_pct: 99, token: SECRET_TOKEN },
    ],
  }, now);
  const codex = wrapped.codex;
  const grok = wrapped.grok;
  const cursor = wrapped.cursor;
  assert.ok(codex);
  assert.equal(codex.pool, 'codex');
  assert.equal(codex.decision, 'blocked');
  assert.equal(codex.soft_warn, true);
  assert.equal(codex.used_pct, 96);
  assert.equal(codex.cap_pct, 100);
  assert.equal(codex.hours_to_reset, 3);
  assert.equal(codex.burn_pressure, 4.5);
  assert.equal(codex.reason, 'used_pct>=95');
  assert.ok(grok);
  assert.equal(grok.decision, 'caution');
  assert.equal(grok.soft_warn, true);
  assert.equal(grok.used_pct, 82);
  assert.equal(grok.hours_to_reset, 6.5);
  assert.equal(grok.reason, 'used_pct>=80');
  assert.ok(cursor);
  assert.equal(cursor.decision, 'ok');
  assert.equal(cursor.soft_warn, false);
  assert.equal(cursor.cap_pct, null);
  assert.equal(cursor.hours_to_reset, null);
  assert.equal(Object.hasOwn(wrapped, SECRET_EMAIL), false);
  assertRedacted(JSON.stringify(wrapped));

  const fromArray = normalizeOrcaAccounts([
    { provider: 'claude', used_pct: 79, cap_pct: 80, reset_at: '2026-12-01T04:00:00.000Z', email: SECRET_EMAIL, token: SECRET_TOKEN },
    { provider: 'edge80', used_pct: 80 },
    { provider: 'edge95', used_pct: 95 },
  ], now);
  assert.equal(fromArray.claude?.decision, 'ok');
  assert.equal(fromArray.claude?.soft_warn, false);
  assert.equal(fromArray.claude?.hours_to_reset, 4);
  assert.equal(fromArray.edge80?.decision, 'caution');
  assert.equal(fromArray.edge80?.soft_warn, true);
  assert.equal(fromArray.edge95?.decision, 'blocked');
  assert.equal(fromArray.kimi, undefined);
  const kimi = normalizeOrcaAccounts({ accounts: [{ provider: 'kimi' }] }, now).kimi;
  assert.ok(kimi);
  assert.equal(kimi.used_pct, null);
  assert.equal(kimi.cap_pct, null);
  assert.equal(kimi.hours_to_reset, null);
  assert.equal(kimi.decision, 'ok');
  assertRedacted(JSON.stringify(fromArray));
  assert.deepEqual(normalizeOrcaAccounts({ token: SECRET_TOKEN, email: SECRET_EMAIL }, now), {});
  assert.deepEqual(normalizeOrcaAccounts(null, now), {});
});

test('normalizeOrcaAccounts reads live rateLimits windows and strips account secrets', () => {
  const weeklyReset = Date.parse('2026-12-01T03:00:00.000Z');
  const monthlyReset = '2026-12-01T06:30:00.000Z';
  const sessionReset = Date.parse('2026-12-01T02:00:00.000Z');
  const parsed = normalizeOrcaAccounts({
    ok: true,
    _meta: { email: SECRET_EMAIL, token: SECRET_TOKEN },
    result: {
      codex: { accounts: [{ email: SECRET_EMAIL, token: SECRET_TOKEN, api_key: 'fixture-api-key' }] },
      inactiveCodexAccounts: [{ email: SECRET_EMAIL, token: SECRET_TOKEN }],
      rateLimits: {
        codex: {
          provider: 'codex',
          status: 'ok',
          email: SECRET_EMAIL,
          token: SECRET_TOKEN,
          session: null,
          weekly: { usedPercent: 96, windowMinutes: 10080, resetsAt: weeklyReset, resetDescription: `owner ${SECRET_EMAIL}` },
          planType: 'plan-should-not-leak',
          error: `Bearer ${SECRET_TOKEN}`,
        },
        claude: { status: 'unavailable', weekly: { usedPercent: 99, resetsAt: weeklyReset }, error: SECRET_EMAIL },
        cursor: {
          status: 'ok',
          weekly: { usedPercent: 10, resetsAt: weeklyReset },
          monthly: { usedPercent: 82, resetsAt: monthlyReset },
          buckets: [{ name: SECRET_EMAIL, usedPercent: 40, resetsAt: monthlyReset, token: SECRET_TOKEN }],
        },
        acmecoder: {
          status: 'ok',
          weekly: { usedPercent: 10, resetsAt: weeklyReset },
          buckets: [{ name: 'Auto', usedPercent: 88, resetsAt: sessionReset }],
        },
        grok: {
          status: 'ok',
          session: { usedPercent: 99, resetsAt: Date.parse('2026-11-01T00:00:00.000Z') },
          weekly: { usedPercent: 12, resetsAt: '2026-12-01T12:00:00.000Z' },
        },
        muse: { status: 'ok', weekly: { usedPercent: 90, resetsAt: Date.parse('2026-11-01T00:00:00.000Z') } },
        kimi: { status: 'ok', weekly: null, session: null },
        minimaxApiKeyConfigured: true,
        inactiveClaudeAccounts: [{ email: SECRET_EMAIL }],
      },
    },
  }, now);
  const codex = parsed.codex;
  const cursor = parsed.cursor;
  const acmecoder = parsed.acmecoder;
  const grok = parsed.grok;
  assert.ok(codex);
  assert.equal(codex.decision, 'blocked');
  assert.equal(codex.soft_warn, true);
  assert.equal(codex.used_pct, 96);
  assert.equal(codex.cap_pct, null);
  assert.equal(codex.hours_to_reset, 3);
  assert.equal(codex.reason, 'used_pct>=95');
  assert.equal(codex.burn_pressure, undefined);
  assert.ok(cursor);
  assert.equal(cursor.decision, 'caution');
  assert.equal(cursor.used_pct, 82);
  assert.equal(cursor.hours_to_reset, 6.5);
  assert.ok(acmecoder);
  assert.equal(acmecoder.used_pct, 88);
  assert.equal(acmecoder.decision, 'caution');
  assert.equal(acmecoder.hours_to_reset, 2);
  assert.ok(grok);
  assert.equal(grok.used_pct, 12);
  assert.equal(grok.decision, 'ok');
  assert.equal(grok.soft_warn, false);
  assert.equal(grok.hours_to_reset, 12);
  assert.equal(parsed.claude, undefined);
  assert.equal(parsed.muse, undefined);
  assert.equal(parsed.kimi, undefined);
  assert.equal(Object.hasOwn(parsed, 'minimaxApiKeyConfigured'), false);
  const encoded = JSON.stringify(parsed);
  assertRedacted(encoded);
  assert.equal(encoded.includes('plan-should-not-leak'), false);
  assert.equal(encoded.includes('resetDescription'), false);
  assert.equal(encoded.includes('inactive'), false);
  assert.equal(encoded.includes('ApiKey'), false);
});

test('collectTelemetry returns an orca snapshot and does not call fallback', async () => {
  const calls: string[] = [];
  const snap = await collectTelemetry({
    now,
    argv: ['--fallback-cmd', 'should-not-run'],
    env: { HUFU_TELEMETRY_FALLBACK_CMD: 'should-not-run' },
    runner: async (command, args, opts) => {
      calls.push(command);
      assert.equal(command, 'orca');
      assert.deepEqual(args, ['account', 'list', '--json']);
      assert.equal(opts.shell, false);
      assert.equal(opts.windowsHide, true);
      assert.ok(opts.timeout <= 4000);
      return {
        code: 0,
        stdout: JSON.stringify({
          accounts: [{ provider: 'codex', used_pct: 96, cap_pct: 100, hours_to_reset: 3, email: SECRET_EMAIL, token: SECRET_TOKEN, api_key: 'fixture-api-key' }],
        }),
        stderr: `leak ${SECRET_EMAIL} ${SECRET_TOKEN}`,
      };
    },
  });
  assert.deepEqual(calls, ['orca']);
  assert.equal(snap.source, 'orca');
  assert.equal(snap.stale, false);
  assert.equal(snap.checked_at, '2026-12-01T00:00:00.000Z');
  assert.equal(snap.pools.codex?.decision, 'blocked');
  assert.equal(snap.pools.codex?.soft_warn, true);
  const encoded = JSON.stringify(snap);
  assertRedacted(encoded);
  assert.equal(encoded.includes('should-not-run'), false);
  assert.equal(encoded.includes('leak'), false);
});

test('collectTelemetry uses fallback JSON when orca returns nothing', async () => {
  const fallbackSnap = {
    source: 'custom',
    stale: false,
    checked_at: '2026-12-01T03:00:00.000Z',
    email: SECRET_EMAIL,
    token: SECRET_TOKEN,
    pools: {
      [SECRET_EMAIL]: { pool: SECRET_EMAIL, decision: 'DENY', used_pct: 99, cap_pct: 80, hours_to_reset: 1, token: SECRET_TOKEN },
      grok: {
        pool: 'grok',
        decision: 'ADMIT',
        used_pct: 90,
        cap_pct: 80,
        hours_to_reset: 24,
        soft_warn: false,
        email: SECRET_EMAIL,
        token: SECRET_TOKEN,
        reason: `owner ${SECRET_EMAIL} ${SECRET_TOKEN}`,
      },
    },
  };
  const calls: string[][] = [];
  const runner: Runner = async (command, args) => {
    calls.push([command, ...args]);
    if (command === 'orca') return { code: 0, stdout: JSON.stringify({ accounts: [] }), stderr: SECRET_TOKEN };
    return { code: 0, stdout: JSON.stringify(fallbackSnap), stderr: '' };
  };
  const byArgv = await collectTelemetry({
    now,
    argv: ['--fallback-cmd', 'probe', '--fallback-arg', '--json', '--fallback-arg', 'pools'],
    env: {},
    runner,
  });
  assert.equal(byArgv.source, 'custom');
  assert.equal(byArgv.stale, false);
  assert.equal(byArgv.checked_at, '2026-12-01T03:00:00.000Z');
  assert.equal(byArgv.pools.grok?.decision, 'ADMIT');
  assert.equal(byArgv.pools.grok?.soft_warn, false);
  assert.equal(byArgv.pools.grok?.used_pct, 90);
  assert.equal(byArgv.pools.grok?.reason?.includes(SECRET_EMAIL), false);
  assert.equal(byArgv.pools.grok?.reason?.includes(SECRET_TOKEN), false);
  assert.equal(byArgv.pools.grok?.reason?.includes('[redacted]'), true);
  assert.equal(Object.hasOwn(byArgv.pools, SECRET_EMAIL), false);
  assertRedacted(JSON.stringify(byArgv));
  assert.deepEqual(calls[0], ['orca', 'account', 'list', '--json']);
  assert.deepEqual(calls[1], ['probe', '--json', 'pools']);

  calls.length = 0;
  const byEnv = await collectTelemetry({
    now,
    argv: [],
    env: { HUFU_TELEMETRY_FALLBACK_CMD: 'env-probe' },
    runner,
  });
  assert.equal(byEnv.pools.grok?.decision, 'ADMIT');
  assert.deepEqual(calls[1], ['env-probe']);
  assertRedacted(JSON.stringify(byEnv));
});

test('collectTelemetry reads an Orca rateLimits envelope and skips fallback', async () => {
  const calls: string[] = [];
  const snap = await collectTelemetry({
    now,
    argv: ['--fallback-cmd', 'should-not-run'],
    env: { HUFU_TELEMETRY_FALLBACK_CMD: 'should-not-run' },
    runner: async (command, args, opts) => {
      calls.push(command);
      assert.equal(opts.shell, false);
      assert.equal(opts.windowsHide, true);
      assert.ok(opts.timeout <= 4000);
      assert.deepEqual(args, ['account', 'list', '--json']);
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            codex: { accounts: [{ email: SECRET_EMAIL, token: SECRET_TOKEN }] },
            rateLimits: {
              codex: {
                status: 'ok',
                email: SECRET_EMAIL,
                token: SECRET_TOKEN,
                weekly: { usedPercent: 96, resetsAt: Date.parse('2026-12-01T03:00:00.000Z'), resetDescription: SECRET_EMAIL },
              },
            },
          },
        }),
        stderr: SECRET_TOKEN,
      };
    },
  });
  assert.deepEqual(calls, ['orca']);
  assert.equal(snap.source, 'orca');
  assert.equal(snap.stale, false);
  assert.equal(snap.checked_at, '2026-12-01T00:00:00.000Z');
  assert.equal(snap.pools.codex?.decision, 'blocked');
  assert.equal(snap.pools.codex?.used_pct, 96);
  assert.equal(snap.pools.codex?.hours_to_reset, 3);
  const encoded = JSON.stringify(snap);
  assertRedacted(encoded);
  assert.equal(encoded.includes('should-not-run'), false);
});

test('fallback redacts bearer tokens and jwt text on a valid snapshot', async () => {
  const marker = 'fixtureopaquecredentialecho';
  const jwt = 'aaaa-bbbb.cccc-dddd.eeee-ffff';
  const snap = await collectTelemetry({
    now,
    argv: ['--fallback-cmd', 'probe'],
    env: {},
    runner: async (command) => {
      if (command === 'orca') return { code: 0, stdout: '[]', stderr: '' };
      return {
        code: 0,
        stdout: JSON.stringify({
          source: 'custom',
          stale: false,
          checked_at: '2026-12-01T03:00:00.000Z',
          pools: {
            codex: {
              pool: 'codex',
              decision: 'ADMIT',
              used_pct: 19,
              cap_pct: 80,
              hours_to_reset: 1,
              soft_warn: false,
              reason: `Authorization: Bearer ${marker}; signed diagnostic ${jwt}`,
            },
          },
        }),
        stderr: '',
      };
    },
  });
  assert.equal(snap.source, 'custom');
  assert.equal(snap.pools.codex?.decision, 'ADMIT');
  assert.equal(snap.pools.codex?.used_pct, 19);
  assert.equal(snap.pools.codex?.reason?.includes(marker), false);
  assert.equal(snap.pools.codex?.reason?.includes(jwt), false);
  assert.equal(snap.pools.codex?.reason?.includes('[redacted]'), true);
  assertRedacted(JSON.stringify(snap));
});

test('incomplete fallback DENY fail-opens and keeps both reviewers', async () => {
  const runner: Runner = async (command) => ({
    code: 0,
    stdout: command === 'orca' ? '[]' : JSON.stringify({ pools: { codex: { decision: 'DENY' } } }),
    stderr: '',
  });
  const snap = await collectTelemetry({ now, argv: ['--fallback-cmd', 'probe'], env: {}, runner });
  assert.equal(snap.source, 'unmetered');
  assert.equal(snap.stale, false);
  assert.equal(snap.checked_at, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(snap.pools, {});
  const engine = new HufuEngine(
    { getMetaJson: () => null } as never,
    {} as never,
    { reviewExecutors: ['codex', 'gemini'], telemetryMode: 'gate', getTelemetry: () => snap },
  );
  assert.deepEqual(engine.selectReviewers('claude'), ['codex', 'gemini']);

  const explicit = await collectTelemetry({
    now,
    argv: ['--fallback-cmd', 'probe'],
    env: {},
    runner: async (command) => ({
      code: 0,
      stdout: command === 'orca'
        ? '[]'
        : JSON.stringify({
          source: 'custom',
          stale: false,
          checked_at: '2026-12-01T00:00:00.000Z',
          pools: { codex: { pool: 'codex', decision: 'DENY', used_pct: null, cap_pct: null, hours_to_reset: null } },
        }),
      stderr: '',
    }),
  });
  assert.equal(explicit.source, 'custom');
  assert.equal(explicit.pools.codex?.decision, 'DENY');
  assert.equal(explicit.pools.codex?.used_pct, null);
});

test('collectTelemetry returns unmetered when fallback is not a snapshot', async () => {
  const snap = await collectTelemetry({
    now,
    argv: ['--fallback-cmd', 'probe'],
    env: {},
    runner: async (command) => {
      if (command === 'orca') {
        return { code: 1, stdout: JSON.stringify({ accounts: [{ provider: 'codex', used_pct: 10, email: SECRET_EMAIL }] }), stderr: SECRET_TOKEN };
      }
      return { code: 1, stdout: JSON.stringify({ source: 'custom', pools: [SECRET_EMAIL] }), stderr: SECRET_EMAIL };
    },
  });
  assert.equal(snap.source, 'unmetered');
  assert.equal(snap.stale, false);
  assert.equal(snap.checked_at, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(snap.pools, {});
  assertRedacted(JSON.stringify(snap));
});

test('CLI exits 0 with unmetered JSON when orca and fallback fail', async () => {
  const isolated = isolatedEnv();
  try {
    const result = await runCli(['--fallback-cmd', 'hufu-telemetry-missing-probe'], isolated.env);
    assert.equal(result.code, 0);
    const snap = parseLine(result.stdout);
    assert.equal(snap.source, 'unmetered');
    assert.equal(snap.stale, false);
    assert.deepEqual(snap.pools, {});
    assert.equal(Number.isNaN(Date.parse(snap.checked_at)), false);
    assert.ok(Math.abs(Date.now() - Date.parse(snap.checked_at)) < 60_000);
    assertRedacted(result.stdout);
    assertRedacted(result.stderr);
    assert.equal(result.stderr.trim(), '');
  } finally {
    fs.rmSync(isolated.dir, { recursive: true, force: true });
  }
});

test('CLI smoke test emits one redacted snapshot line', async () => {
  const isolated = isolatedEnv();
  const payload = {
    source: 'custom',
    stale: false,
    checked_at: '2026-12-01T00:00:00.000Z',
    email: SECRET_EMAIL,
    token: SECRET_TOKEN,
    pools: {
      grok: {
        pool: 'grok',
        decision: 'ADMIT',
        used_pct: 12,
        cap_pct: 80,
        hours_to_reset: 24,
        soft_warn: false,
        email: SECRET_EMAIL,
        token: SECRET_TOKEN,
      },
    },
  };
  const script = `process.stdout.write(${JSON.stringify(JSON.stringify(payload))})`;
  try {
    const result = await runCli([
      '--fallback-cmd', process.execPath,
      '--fallback-arg', '-e',
      '--fallback-arg', script,
    ], isolated.env);
    assert.equal(result.code, 0);
    const snap = parseLine(result.stdout);
    assert.equal(snap.source, 'custom');
    assert.equal(snap.stale, false);
    assert.equal(snap.checked_at, '2026-12-01T00:00:00.000Z');
    assert.equal(snap.pools.grok?.decision, 'ADMIT');
    assert.equal(snap.pools.grok?.used_pct, 12);
    assert.equal(snap.pools.grok?.cap_pct, 80);
    assert.equal(snap.pools.grok?.hours_to_reset, 24);
    assert.equal(snap.pools.grok?.soft_warn, false);
    assertRedacted(result.stdout);
    assertRedacted(result.stderr);
  } finally {
    fs.rmSync(isolated.dir, { recursive: true, force: true });
  }
});

test('CLI smoke test drops bearer markers from source, pool, decision, and reason', async () => {
  const isolated = isolatedEnv();
  const markers = {
    source: 'fixtureopaquecredentialalpha',
    key: 'fixtureopaquecredentialbravo',
    pool: 'fixtureopaquecredentialcharlie',
    decision: 'fixtureopaquecredentialdelta',
    reason: 'fixtureopaquecredentialecho',
    jwt: 'aaaa-bbbb.cccc-dddd.eeee-ffff',
  };
  const payload = {
    source: markers.source,
    stale: false,
    checked_at: '2026-12-01T00:00:00.000Z',
    pools: {
      [markers.key]: {
        pool: markers.pool,
        decision: markers.decision,
        used_pct: 19,
        cap_pct: 80,
        hours_to_reset: 1,
        reason: `Authorization: Bearer ${markers.reason}; signed diagnostic ${markers.jwt}`,
      },
    },
  };
  const script = `process.stdout.write(${JSON.stringify(JSON.stringify(payload))})`;
  try {
    const result = await runCli([
      '--fallback-cmd', process.execPath,
      '--fallback-arg', '-e',
      '--fallback-arg', script,
    ], isolated.env);
    assert.equal(result.code, 0);
    for (const marker of Object.values(markers)) {
      assert.equal(result.stdout.includes(marker), false);
      assert.equal(result.stderr.includes(marker), false);
    }
    const snap = parseLine(result.stdout);
    assert.equal(snap.source === 'fallback' || snap.source === 'unmetered', true);
    assert.equal(Object.hasOwn(snap.pools, markers.key), false);
    assertRedacted(result.stdout);
  } finally {
    fs.rmSync(isolated.dir, { recursive: true, force: true });
  }
});

test('pool aliases keep working while malformed fallback snapshots fail-open', async () => {
  const aliasSnap = await collectTelemetry({
    now,
    argv: ['--fallback-cmd', 'probe'],
    env: {},
    runner: async (command) => ({
      code: 0,
      stdout: command === 'orca'
        ? JSON.stringify({ accounts: [{ provider: 'codex-business-review', used_pct: 96, cap_pct: 95, hours_to_reset: 2 }] })
        : 'null',
      stderr: '',
    }),
  });
  assert.equal(aliasSnap.source, 'orca');
  assert.equal(aliasSnap.pools['codex-business-review']?.pool, 'codex-business-review');
  assert.equal(aliasSnap.pools['codex-business-review']?.decision, 'blocked');

  const malformed = [
    { source: 'custom', checked_at: '2026-12-01T00:00:00.000Z', pools: { codex: { pool: 'codex', decision: 'DENY', used_pct: 96, cap_pct: 95, hours_to_reset: 1 } } },
    { source: 'custom', stale: false, pools: { codex: { pool: 'codex', decision: 'DENY', used_pct: 96, cap_pct: 95, hours_to_reset: 1 } } },
    { source: 'custom', stale: false, checked_at: '2026-12-01T00:00:00.000Z', pools: { codex: { decision: 'DENY', used_pct: 96, cap_pct: 95, hours_to_reset: 1 } } },
    { source: 'custom', stale: false, checked_at: '2026-12-01T00:00:00.000Z', pools: { codex: { pool: 'codex', used_pct: 96, cap_pct: 95, hours_to_reset: 1 } } },
    { source: 'custom', stale: false, checked_at: '2026-12-01T00:00:00.000Z', pools: { codex: { pool: 'codex', decision: 'DENY', used_pct: '96', cap_pct: 95, hours_to_reset: 1 } } },
  ];
  for (const bad of malformed) {
    const res = await collectTelemetry({
      now,
      argv: ['--fallback-cmd', 'probe'],
      env: {},
      runner: async (command) => ({ code: 0, stdout: command === 'orca' ? '[]' : JSON.stringify(bad), stderr: '' }),
    });
    assert.equal(res.source, 'unmetered');
    assert.deepEqual(res.pools, {});
  }
});

type HostSpec = NonNullable<HufuConfig['runner']['ssh_hosts']>[string];
const cfgWithHosts = (hosts: Record<string, HostSpec>): HufuConfig => ({ runner: { ssh_hosts: hosts } } as unknown as HufuConfig);
const cfgNoHosts = (): HufuConfig => cfgWithHosts({});
const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5'];
const UNMETERED: TelemetrySnapshot = { source: 'builtin-orca', source_label: '', stale: false, checked_at: '2026-12-01T00:00:00.000Z', pools: {} };
const RESET_AT = Date.parse('2026-12-01T03:00:00.000Z');

test('collectBuiltinOrcaTelemetry merges local Orca and remote hosts on the highest water level', async () => {
  const calls: Array<[string, string[]]> = [];
  const run: OrcaRun = async (command, args) => {
    calls.push([command, [...args]]);
    if (command === 'orca') {
      return { ok: true, stdout: JSON.stringify({ accounts: [{ provider: 'codex', used_pct: 40, cap_pct: 100, hours_to_reset: 5, email: SECRET_EMAIL, token: SECRET_TOKEN }] }) };
    }
    if (args.at(-1)?.endsWith(' account list --json')) {
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          _meta: { email: SECRET_EMAIL },
          result: {
            rateLimits: {
              codex: { status: 'ok', email: SECRET_EMAIL, token: SECRET_TOKEN, weekly: { usedPercent: 96, resetsAt: RESET_AT } },
              gemini: { status: 'ok', weekly: { usedPercent: 12, resetsAt: RESET_AT } },
            },
          },
        }),
      };
    }
    return {
      ok: true,
      stdout: JSON.stringify({
        source: 'custom', stale: true, checked_at: '2000-01-01T00:00:00.000Z', email: SECRET_EMAIL, token: SECRET_TOKEN,
        pools: { gemini: { pool: 'gemini', decision: 'blocked', used_pct: 84, cap_pct: 80, hours_to_reset: 9, soft_warn: true, reason: `owner ${SECRET_EMAIL} ${SECRET_TOKEN}` } },
      }),
    };
  };
  const cfg = cfgWithHosts({
    gpu: { ssh_host: 'gpu-box.example', orca_command: '/opt/tools/orca', ssh_args: ['-p', '2222'] },
    lab: { quota_snapshot_path: '/srv/quota/pools.json' },
    idle: {},
  });
  const snap = await collectBuiltinOrcaTelemetry(cfg, { run, now });
  assert.equal(snap.source, 'builtin-orca');
  assert.equal(snap.stale, true);
  assert.equal(snap.checked_at, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(calls, [
    ['orca', ['account', 'list', '--json']],
    ['ssh', [...SSH_OPTS, '-p', '2222', '--', 'gpu-box.example', '/opt/tools/orca account list --json']],
    ['ssh', [...SSH_OPTS, '--', 'lab', 'cat -- /srv/quota/pools.json']],
  ]);
  assert.deepEqual(Object.keys(snap.pools).sort(), ['codex', 'gemini']);
  // Remote 96 beats local 40 for the same pool; the snapshot file's 84 beats the live window's 12.
  assert.equal(snap.pools.codex?.used_pct, 96);
  assert.equal(snap.pools.codex?.decision, 'blocked');
  assert.equal(snap.pools.codex?.soft_warn, true);
  assert.equal(snap.pools.codex?.hours_to_reset, 3);
  assert.equal(snap.pools.gemini?.used_pct, 84);
  assert.equal(snap.pools.gemini?.decision, 'blocked');
  assert.equal(snap.pools.gemini?.soft_warn, true);
  assert.equal(snap.pools.gemini?.hours_to_reset, 9);
  // Free text never leaves the collector: the snapshot's reason is dropped, Orca's email/token never copied.
  assert.equal(snap.pools.gemini?.reason, undefined);
  assertRedacted(JSON.stringify(snap));
  assert.equal(JSON.stringify(snap).includes('owner'), false);
});

test('collectBuiltinOrcaTelemetry degrades to an unmetered snapshot and never throws', async () => {
  const cfg = cfgWithHosts({ box: { orca_command: 'orca' } });
  assert.deepEqual(await collectBuiltinOrcaTelemetry(cfg, { now, run: async () => { throw new Error(SECRET_TOKEN); } }), UNMETERED);
  assert.deepEqual(await collectBuiltinOrcaTelemetry(cfg, { now, run: () => { throw new Error('spawn failed'); } }), UNMETERED);
  assert.deepEqual(await collectBuiltinOrcaTelemetry(cfg, { now, run: async () => ({ ok: false, stdout: JSON.stringify({ accounts: [{ provider: 'codex', used_pct: 99 }] }) }) }), UNMETERED);
  for (const stdout of ['', 'not json', 'null', '[]', '42', '"codex"', JSON.stringify({ accounts: [{ provider: SECRET_EMAIL, token: SECRET_TOKEN, used_pct: 99 }] }), JSON.stringify({ pools: { [SECRET_EMAIL]: { used_pct: 99 } } })]) {
    assert.deepEqual(await collectBuiltinOrcaTelemetry(cfgNoHosts(), { now, run: async () => ({ ok: true, stdout }) }), UNMETERED, stdout);
  }
  // The real clock is used when `now` is not injected.
  const live = await collectBuiltinOrcaTelemetry(cfg, { run: async () => ({ ok: false, stdout: '' }) });
  assert.equal(live.source, 'builtin-orca');
  assert.equal(Number.isNaN(Date.parse(live.checked_at)), false);
  // A malformed config is no reason to throw either: a broken host spec is skipped and the sound probes still run.
  const seen: string[] = [];
  const off: OrcaDeps = { now, run: async (command, args) => { seen.push(`${command} ${args.at(-1)}`); return { ok: false, stdout: '' }; } };
  assert.deepEqual(await collectBuiltinOrcaTelemetry(cfgWithHosts({ bad: null as unknown as HostSpec, ok: { orca_command: 'orca' } }), off), UNMETERED);
  assert.deepEqual(seen, ['orca --json', 'ssh orca account list --json']);
  assert.deepEqual(await collectBuiltinOrcaTelemetry({ runner: null } as unknown as HufuConfig, off), UNMETERED);
  assert.deepEqual(await collectBuiltinOrcaTelemetry(null as unknown as HufuConfig, off), UNMETERED);
});

test('remoteOrcaProbes only builds read-only probes for sound host specs', () => {
  assert.deepEqual(remoteOrcaProbes(cfgNoHosts()), []);
  const probes = remoteOrcaProbes(cfgWithHosts({
    ok: { orca_command: '/opt/tools/orca' },
    snap: { ssh_host: 'snap-box.example', quota_snapshot_path: '/srv/quota/pools.json' },
    dash: { ssh_host: '-oProxyCommand=never', orca_command: 'orca' },
    space: { ssh_host: 'two words', orca_command: 'orca' },
    cmdSemicolon: { orca_command: 'orca; id' },
    cmdDash: { orca_command: '-oProxyCommand=never' },
    cmdExpansion: { orca_command: 'orca $(cat key)' },
    relSnap: { quota_snapshot_path: 'etc/passwd' },
    dotDotSnap: { quota_snapshot_path: '/srv/../etc/passwd' },
    both: { orca_command: 'tools/orca', quota_snapshot_path: '/x.json' },
  }));
  assert.deepEqual(probes, [
    { host: 'ok', args: [...SSH_OPTS, '--', 'ok', '/opt/tools/orca account list --json'] },
    { host: 'snap', args: [...SSH_OPTS, '--', 'snap-box.example', 'cat -- /srv/quota/pools.json'] },
    { host: 'both', args: [...SSH_OPTS, '--', 'both', 'tools/orca account list --json'] },
  ]);
  // A malformed entry never throws: it is skipped and its sound neighbours keep their probes.
  assert.deepEqual(remoteOrcaProbes(cfgWithHosts({ bad: null as unknown as HostSpec, ok: { orca_command: 'orca' } })), [{ host: 'ok', args: [...SSH_OPTS, '--', 'ok', 'orca account list --json'] }]);
  assert.deepEqual(remoteOrcaProbes({ runner: { ssh_hosts: 'box' } } as unknown as HufuConfig), []);
  assert.deepEqual(remoteOrcaProbes({ runner: null } as unknown as HufuConfig), []);
  assert.deepEqual(remoteOrcaProbes(null as unknown as HufuConfig), []);
});

test('the default runner fails open when neither orca nor ssh is resolvable', async () => {
  const isolated = isolatedEnv();
  const prevPath = process.env.PATH, prevWindowsPath = process.env.Path;
  try {
    process.env.PATH = isolated.dir;
    process.env.Path = isolated.dir;
    const snap = await collectBuiltinOrcaTelemetry(cfgWithHosts({ box: { orca_command: 'orca' }, lab: { quota_snapshot_path: '/srv/quota/pools.json' } }));
    assert.equal(snap.source, 'builtin-orca');
    assert.equal(snap.stale, false);
    assert.deepEqual(snap.pools, {});
    assert.ok(Math.abs(Date.now() - Date.parse(snap.checked_at)) < 60_000);
    // Not even a null deps object throws: the real clock is used and nothing is measured.
    const noDeps = await collectBuiltinOrcaTelemetry(cfgNoHosts(), null as unknown as OrcaDeps);
    assert.deepEqual([noDeps.source, noDeps.stale, noDeps.pools], ['builtin-orca', false, {}]);
    assert.ok(Math.abs(Date.now() - Date.parse(noDeps.checked_at)) < 60_000);
  } finally {
    process.env.PATH = prevPath;
    process.env.Path = prevWindowsPath;
    fs.rmSync(isolated.dir, { recursive: true, force: true });
  }
});
