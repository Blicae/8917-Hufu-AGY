import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PLUGIN_FILES } from '../scripts/install-plugin.ts';
import {
  checkInstalledPlugin,
  checkPluginParity,
  commandForExecutor,
  createDoctorExec,
  formatDoctorReport,
  inspectRepoDir,
  inspectSshTarget,
  migrationCheck,
  parseDoctorArgs,
  pathLookupCommand,
  redactConfigWarning,
  reviewArgsCheck,
  runDoctor,
  runDoctorCli,
  type DoctorExec,
  type DoctorReport,
  type DoctorSpawn,
} from '../scripts/doctor.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(repoRoot, 'scripts', 'doctor.ts');
const CONFIG_KEYS = ['HUFU_CONFIG', 'HUFU_PROFILE', 'HUFU_RUNNER_CMD', 'HUFU_TARGET_HOST', 'HUFU_TARGET_BRANCH', 'HUFU_TRACKER_PROJECT', 'HUFU_PLUGIN_DIR', 'HUFU_USER_CONFIG'] as const;

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function makeRepo(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  execFileSync('git', ['init', '-q'], { cwd: dir, shell: false, windowsHide: true, stdio: 'ignore' });
  return dir;
}

function isolatedEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const key of CONFIG_KEYS) env[key] = undefined;
  return { ...env, ...extra };
}

function childEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of CONFIG_KEYS) delete env[key];
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runCli(args: string[], env: NodeJS.ProcessEnv): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
    shell: false,
    windowsHide: true,
  });
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function recordingExec(found: ReadonlySet<string> = new Set()): { exec: DoctorExec; calls: Array<{ cmd: string; args: readonly string[] }> } {
  const calls: Array<{ cmd: string; args: readonly string[] }> = [];
  const exec: DoctorExec = (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'git') return { ok: true, stdout: 'git version 2.test\n', stderr: '' };
    if (cmd === 'which' || cmd === 'where.exe') {
      const name = args[0] ?? '';
      return found.has(name)
        ? { ok: true, stdout: `/usr/bin/${name}\n`, stderr: '' }
        : { ok: false, stdout: '', stderr: 'not found' };
    }
    return { ok: false, stdout: '', stderr: `unexpected ${cmd}` };
  };
  return { exec, calls };
}

function assertNoSsh(calls: Array<{ cmd: string; args: readonly string[] }>): void {
  for (const call of calls) {
    const base = path.basename(call.cmd).toLowerCase();
    assert.notEqual(base, 'ssh');
    assert.notEqual(base, 'ssh.exe');
    assert.ok(base === 'git' || base === 'which' || base === 'where.exe', `unexpected command ${call.cmd}`);
  }
}

function check(report: DoctorReport, id: DoctorReport['checks'][number]['id']): DoctorReport['checks'][number] {
  const hit = report.checks.find((item) => item.id === id);
  assert.ok(hit, `missing check ${id}`);
  return hit;
}

describe('doctor', { concurrency: false }, () => {
  test('telemetry warns only about unmapped active coding and review executors', (t) => {
    const cwd = makeRepo('hufu-doctor-telemetry-');
    const userFile = path.join(cwd, 'user.json');
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const { exec, calls } = recordingExec(new Set(['coder', 'reviewer']));
    const config = {
      runner: { coding_executors: ['coder'], review_executors: ['inactive'], executors: { coder: { command: 'coder', telemetry_pool: 'coding' } } },
      workflow: { review_executors: ['reviewer'] },
      telemetry: { mode: 'gate', command: 'quota-sample' },
    };
    const run = () => runDoctor({ cwd, offline: true, exec, env: isolatedEnv({ HUFU_USER_CONFIG: userFile }) }, 'linux');
    writeJson(userFile, config);
    const report = run();
    assert.equal(report.ok, true);
    assert.equal(check(report, 'telemetry').status, 'warn');
    assert.match(check(report, 'telemetry').detail ?? '', /reviewer/);
    assert.doesNotMatch(check(report, 'telemetry').detail ?? '', /inactive|coder/);
    writeJson(userFile, { ...config, telemetry: { ...config.telemetry, mode: 'off' } });
    assert.equal(run().checks.some((item) => item.id === 'telemetry'), false);
    assertNoSsh(calls);
  });

  test('builtin telemetry uses preset pool names but still requires explicit pools for custom executors', (t) => {
    const cwd = makeRepo('hufu-doctor-preset-telemetry-');
    const userFile = path.join(cwd, 'user.json');
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const coding = ['claude', 'codex', 'gemini', 'grok', 'kimi', 'zcode', 'mcode'];
    const { exec, calls } = recordingExec(new Set([...coding, 'custom']));
    const run = (review: string[], command: string) => {
      writeJson(userFile, { runner: { coding_executors: coding, review_executors: review }, telemetry: { command } });
      return check(runDoctor({ cwd, offline: true, exec, env: isolatedEnv({ HUFU_USER_CONFIG: userFile }) }, 'linux'), 'telemetry');
    };
    assert.equal(run(['codex'], 'builtin').status, 'ok');
    assert.equal(run(['custom'], 'builtin').detail, 'Configure executors[name].telemetry_pool for custom.');
    assert.match(run(['codex'], 'quota-sample').detail ?? '', /claude, codex, gemini, grok, kimi, zcode, mcode/);
    assertNoSsh(calls);
  });

  test('all user configuration examples set builtin telemetry at the top level', () => {
    for (const example of ['user-config.example.json', 'user-config-local.example.json', 'user-config-remote-ssh.example.json']) {
      const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'examples', example), 'utf8'));
      assert.equal(config.telemetry?.command, 'builtin', example);
    }
  });

  test('SSH warns when aliases share a host and repo directory', (t) => {
    const cwd = makeRepo('hufu-doctor-duplicate-');
    const userFile = path.join(cwd, 'user.json');
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    writeJson(userFile, { runner: { ssh_hosts: {
      first: { ssh_host: 'compute.example', repo_dir: '/srv/repo' },
      second: { ssh_host: 'compute.example', repo_dir: '/srv/repo' },
      other: { ssh_host: 'compute.example', repo_dir: '/srv/other' },
    } } });
    const { exec, calls } = recordingExec();
    const report = runDoctor({ cwd, offline: true, exec, env: isolatedEnv({ HUFU_USER_CONFIG: userFile }) });
    assert.equal(report.ok, true);
    assert.equal(check(report, 'ssh').status, 'warn');
    assert.match(check(report, 'ssh').detail ?? '', /first.*second.*worktree/);
    assertNoSsh(calls);
  });

  test('online SSH probes export each configured PATH as one literal before checking Node', (t) => {
    const cwd = makeRepo('hufu-doctor-ssh-path-');
    const userFile = path.join(cwd, 'user.json');
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const host = { ssh_host: 'compute.example', repo_dir: '/srv/repo' };
    writeJson(userFile, { runner: { ssh_hosts: {
      first: { ...host, env: { PATH: "/opt/team's bin:/opt/$(printf literal):/usr/bin" } },
      other: { ...host, env: { PATH: '/bin' } },
      plain: host,
    } } });
    const { exec: fallback } = recordingExec();
    const commands: string[] = [];
    const exec: DoctorExec = (cmd, args) => {
      if (cmd !== 'ssh') return fallback(cmd, args);
      commands.push(args.at(-1) ?? '');
      return { ok: true, stdout: 'node=v24.0.0\nuser=worker\nLinger=yes\n', stderr: '' };
    };
    runDoctor({ cwd, exec, env: isolatedEnv({ HUFU_USER_CONFIG: userFile }) }, 'linux');
    const nodeProbe = 'printf "node=%s\\n" "$(node --version 2>/dev/null)"';
    assert.equal(commands.length, 3);
    assert.ok(commands[0]?.startsWith(`export PATH='/opt/team'"'"'s bin:/opt/$(printf literal):/usr/bin'; ${nodeProbe}`));
    assert.ok(commands[1]?.startsWith(`export PATH='/bin'; ${nodeProbe}`));
    assert.ok(commands[2]?.startsWith(nodeProbe));
  });

  test('tracker auth warns with login and push guidance online and skips auth offline', (t) => {
    const cwd = makeRepo('hufu-doctor-tracker-');
    const userFile = path.join(cwd, 'user.json');
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const { exec: fallback, calls } = recordingExec();
    const auth: string[] = [];
    const exec: DoctorExec = (cmd, args) => {
      if (cmd === 'gh' || cmd === 'glab') {
        auth.push(`${cmd} ${args.join(' ')}`);
        return { ok: cmd === 'glab', stdout: '', stderr: 'not logged in' };
      }
      return fallback(cmd, args);
    };
    const run = (offline: boolean) => runDoctor({ cwd, offline, exec, env: isolatedEnv({ HUFU_USER_CONFIG: userFile }) });
    writeJson(userFile, { tracker: { kind: 'github' }, workflow: { auto_publish_mr: true } });
    const offline = run(true);
    assert.equal(check(offline, 'tracker_auth').status, 'ok');
    assert.deepEqual(auth, []);
    const online = run(false);
    assert.equal(online.ok, true);
    assert.equal(check(online, 'tracker_auth').status, 'warn');
    assert.match(check(online, 'tracker_auth').detail ?? '', /git push/);
    assert.match(check(online, 'tracker_auth').detail ?? '', /gh auth login --hostname github\.com/);
    writeJson(userFile, { tracker: { kind: 'gitlab' }, workflow: { auto_merge: true } });
    assert.equal(check(run(false), 'tracker_auth').status, 'ok');
    assert.deepEqual(auth, ['gh auth status --hostname github.com', 'glab auth status --hostname gitlab.com']);
    assertNoSsh(calls);
  });

  test('parseDoctorArgs accepts json, cwd, and offline', () => {
    const args = parseDoctorArgs(['--json', '--offline', '--cwd', 'rel-dir'], repoRoot);
    assert.equal(args.json, true);
    assert.equal(args.offline, true);
    assert.equal(args.cwd, path.resolve(repoRoot, 'rel-dir'));
    const eq = parseDoctorArgs(['--cwd=other'], repoRoot);
    assert.equal(eq.cwd, path.resolve(repoRoot, 'other'));
    assert.throws(() => parseDoctorArgs(['--cwd']), /Missing path argument after --cwd/);
    assert.throws(() => parseDoctorArgs(['--weird']), /Unknown argument/);
  });

  test('inspectSshTarget rejects a leading dash, whitespace, and control characters', () => {
    assert.equal(inspectSshTarget('compute.example').ok, true);
    assert.equal(inspectSshTarget('-jump').ok, false);
    assert.equal(inspectSshTarget('bad host').ok, false);
    assert.equal(inspectSshTarget('bad\nhost').ok, false);
    assert.equal(inspectSshTarget('bad\0host').ok, false);
    assert.equal(inspectRepoDir('/srv/team repo').ok, true);
    assert.equal(inspectRepoDir('/srv/team\nrepo').ok, false);
    assert.equal(inspectRepoDir('').ok, false);
  });

  test('redactConfigWarning drops JSON source snippets and keeps a parse location', () => {
    const leaked = 'parse_error:user.json:Unexpected token \'s\', ..."token": sk-live-SECRET"... is not valid JSON';
    const out = redactConfigWarning(leaked);
    assert.equal(out, 'parse_error:user.json:SyntaxError');
    assert.equal(out.includes('sk-live-SECRET'), false);
    const located = 'parse_error:config.json:Expected property name or \'}\' in JSON at position 2 (line 1 column 3)';
    assert.equal(redactConfigWarning(located), 'parse_error:config.json:SyntaxError at position 2 (line 1 column 3)');
    assert.equal(redactConfigWarning('schema_version:2'), 'schema_version:2');
  });

  test('spawn helper forces shell false and windowsHide', () => {
    let seen: { shell?: boolean; windowsHide?: boolean } | undefined;
    const spawn: DoctorSpawn = (_cmd, _args, opts) => {
      seen = opts;
      return { status: 0, stdout: 'git version test\n', stderr: '' };
    };
    const exec = createDoctorExec(spawn);
    const res = exec('git', ['--version']);
    assert.equal(res.ok, true);
    assert.equal(seen?.shell, false);
    assert.equal(seen?.windowsHide, true);
    assert.equal(pathLookupCommand('win32'), 'where.exe');
    assert.equal(pathLookupCommand('linux'), 'which');
    assert.equal(commandForExecutor('Codex'), 'codex');
    assert.equal(commandForExecutor('custom', { custom: { command: 'C:\\tools\\custom.exe' } }), 'C:\\tools\\custom.exe');
  });

  test('missing repo config loads, plugin absence warns, and no ssh binary is spawned', () => {
    const cwd = makeRepo('hufu-doctor-empty-');
    const pluginDir = path.join(cwd, 'plugin-missing');
    const userFile = path.join(cwd, 'user.json');
    writeJson(userFile, { schema_version: 1 });
    const { exec, calls } = recordingExec();
    try {
      const report = runDoctor({
        cwd,
        offline: true,
        pluginDir,
        exec,
        env: isolatedEnv({ HUFU_USER_CONFIG: userFile }),
      });
      assert.equal(report.ok, true);
      assert.equal(report.offline, true);
      assert.equal(check(report, 'config').status, 'ok');
      assert.match(check(report, 'config').summary, /repo \.hufu\/config\.json absent/);
      assert.equal(check(report, 'plugin').status, 'warn');
      assert.match(check(report, 'plugin').summary, /not installed|plugin sources missing/);
      assert.equal(check(report, 'ssh').status, 'ok');
      assert.equal(check(report, 'node').status, 'ok');
      assert.equal(check(report, 'git').summary, 'git version 2.test');
      assertNoSsh(calls);
      const text = formatDoctorReport(report);
      assert.match(text, /\[ok\] node/);
      assert.match(text, /\[warn\] plugin/);
      assert.match(text, /offline: yes/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('untrusted repo ssh_hosts are stripped and an unsafe user target fails closed', () => {
    const cwd = makeRepo('hufu-doctor-ssh-');
    const userFile = path.join(cwd, 'user.json');
    writeJson(path.join(cwd, '.hufu', 'config.json'), {
      schema_version: 1,
      runner: { ssh_hosts: { box: { ssh_host: '-evil', repo_dir: '/repo' } } },
    });
    const { exec, calls } = recordingExec();
    try {
      const stripped = runDoctor({
        cwd,
        offline: true,
        pluginDir: path.join(cwd, 'no-plugin'),
        exec,
        env: isolatedEnv({ HUFU_USER_CONFIG: userFile }),
      });
      assert.equal(check(stripped, 'ssh').status, 'ok');
      assert.match(check(stripped, 'config').detail ?? '', /runner\.ssh_hosts/);
      assert.equal(check(stripped, 'config').status, 'warn');
      assertNoSsh(calls);

      writeJson(userFile, {
        schema_version: 1,
        runner: {
          target_host: 'box',
          ssh_hosts: {
            box: { ssh_host: '-jump', repo_dir: '/srv/repo' },
            spaced: { ssh_host: 'bad host', repo_dir: '/srv/repo' },
            bare: { repo_dir: '' },
          },
        },
      });
      const unsafe = runDoctor({
        cwd,
        pluginDir: path.join(cwd, 'no-plugin'),
        exec,
        env: isolatedEnv({ HUFU_USER_CONFIG: userFile }),
      });
      assert.equal(unsafe.ok, false);
      assert.equal(unsafe.offline, false);
      assert.equal(check(unsafe, 'ssh').status, 'fail');
      assert.match(check(unsafe, 'ssh').detail ?? '', /leading dash/);
      assert.match(check(unsafe, 'ssh').detail ?? '', /whitespace or control character/);
      assert.match(check(unsafe, 'ssh').detail ?? '', /missing repo_dir/);
      assert.equal(check(unsafe, 'executors').status, 'ok');
      assert.match(check(unsafe, 'executors').summary, /local executor PATH not required/);
      assertNoSsh(calls);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('missing repo_dir warns, and local executor lookup uses which or where without launching the CLI', () => {
    const cwd = makeRepo('hufu-doctor-exec-');
    const userFile = path.join(cwd, 'user.json');
    const bin = path.join(cwd, 'bin', 'present-tool');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '', { mode: 0o755 });
    fs.chmodSync(bin, 0o755);
    writeJson(userFile, {
      schema_version: 1,
      runner: {
        target_host: 'box',
        local_fallback: true,
        coding_executors: ['present-bin', 'missing-bin'],
        review_executors: ['present-bin'],
        executors: {
          'present-bin': { command: bin },
          'missing-bin': { command: 'hufu-doctor-missing-bin' },
        },
        ssh_hosts: { box: { ssh_host: 'compute.example', repo_dir: '' } },
      },
    });
    const { exec, calls } = recordingExec();
    try {
      const report = runDoctor({
        cwd,
        offline: true,
        pluginDir: path.join(cwd, 'no-plugin'),
        exec,
        env: isolatedEnv({ HUFU_USER_CONFIG: userFile }),
      }, 'linux');
      assert.equal(report.ok, true);
      assert.equal(check(report, 'ssh').status, 'warn');
      assert.match(check(report, 'ssh').detail ?? '', /missing repo_dir/);
      assert.equal(check(report, 'executors').status, 'warn');
      assert.match(check(report, 'executors').detail ?? '', /present-bin:/);
      assert.match(check(report, 'executors').detail ?? '', /not on PATH \(which\)/);
      assert.ok(calls.some((call) => call.cmd === 'which' && call.args[0] === 'hufu-doctor-missing-bin'));
      assert.equal(calls.some((call) => call.args.includes(bin) || call.cmd === bin), false);
      assertNoSsh(calls);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('invalid repo json warns instead of throwing', () => {
    const cwd = makeRepo('hufu-doctor-badjson-');
    fs.mkdirSync(path.join(cwd, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.hufu', 'config.json'), '{ not json');
    const userFile = path.join(cwd, 'user.json');
    writeJson(userFile, {});
    const { exec, calls } = recordingExec();
    try {
      const report = runDoctor({
        cwd,
        offline: true,
        pluginDir: path.join(cwd, 'no-plugin'),
        exec,
        env: isolatedEnv({ HUFU_USER_CONFIG: userFile }),
      });
      assert.equal(report.ok, true);
      assert.equal(check(report, 'config').status, 'warn');
      assert.match(check(report, 'config').detail ?? '', /parse_error:config\.json:SyntaxError at position 2 \(line 1 column 3\)/);
      assert.equal((check(report, 'config').detail ?? '').includes('not json'), false);
      assertNoSsh(calls);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('plugin parity matches install-plugin files and warns on drift or a missing dir', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-doctor-plugin-'));
    try {
      const source = path.join(tmp, 'source');
      const dest = path.join(tmp, 'plugin');
      for (const rel of PLUGIN_FILES) {
        writeJson(path.join(source, rel), { part: rel });
        writeJson(path.join(dest, rel), { part: rel });
      }
      const missing = checkPluginParity(source, path.join(tmp, 'absent'));
      assert.equal(missing.status, 'warn');
      assert.match(missing.summary, /not installed/);
      const self = checkPluginParity(source, source);
      assert.equal(self.status, 'warn');
      assert.match(self.summary, /source repository/);

      const ok = checkPluginParity(source, dest);
      assert.equal(ok.status, 'ok');
      assert.match(ok.summary, new RegExp(`${PLUGIN_FILES.length}/${PLUGIN_FILES.length}`));
      assert.equal(checkInstalledPlugin(dest).status, 'ok');

      const retired = path.join(dest, 'dist', 'remote-worker.py');
      fs.writeFileSync(retired, 'retired worker');
      for (const result of [checkPluginParity(source, dest), checkInstalledPlugin(dest)]) {
        assert.equal(result.status, 'warn');
        assert.match(result.detail ?? '', /retired file present: dist\/remote-worker\.py/);
      }

      fs.writeFileSync(path.join(dest, 'plugin.json'), '{}\n');
      const drift = checkPluginParity(source, dest);
      assert.equal(drift.status, 'warn');
      assert.match(drift.summary, /differ/);
      assert.match(drift.detail ?? '', /plugin\.json/);
      assert.match(drift.detail ?? '', /retired file present: dist\/remote-worker\.py/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('CLI json and human modes stay local when the cwd has no repo config', () => {
    const cwd = makeRepo('hufu-doctor-cli-');
    const userFile = path.join(cwd, 'user.json');
    const pluginDir = path.join(cwd, 'plugin-missing');
    writeJson(userFile, { schema_version: 1 });
    const env = childEnv({ HUFU_USER_CONFIG: userFile, HUFU_PLUGIN_DIR: pluginDir });
    try {
      const json = runCli(['--json', '--offline', '--cwd', cwd], env);
      assert.equal(json.status, 0, json.stderr);
      const report = JSON.parse(json.stdout) as DoctorReport;
      assert.equal(report.ok, true);
      assert.equal(report.offline, true);
      assert.equal(report.cwd, path.resolve(cwd));
      assert.deepEqual(report.checks.map((item) => item.id), ['node', 'git', 'config', 'executors', 'ssh', 'telemetry', 'plugin', 'mcp_drift']);
      assert.equal(check(report, 'node').status, 'ok');
      assert.equal(check(report, 'git').status, 'ok');
      assert.equal(check(report, 'config').status, 'ok');
      assert.match(check(report, 'config').summary, /absent/);
      assert.equal(check(report, 'plugin').status, 'warn');
      assert.doesNotMatch(json.stdout, /hufu doctor/);

      const human = runCli(['--cwd', cwd, '--offline'], env);
      assert.equal(human.status, 0, human.stderr);
      assert.match(human.stdout, /hufu doctor/);
      assert.match(human.stdout, /\[warn\] plugin/);
      assert.match(human.stdout, /0 fail,/);
      // The exported CLI returns the usage status and reports through the injected sinks only.
      assert.equal(runDoctorCli(['--not-a-flag'], () => {}, () => {}), 2);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('CLI --json reports an unsafe ssh target as failure without a usage error', () => {
    const cwd = makeRepo('hufu-doctor-cli-ssh-');
    const userFile = path.join(cwd, 'user.json');
    writeJson(userFile, {
      schema_version: 1,
      runner: {
        target_host: 'box',
        ssh_hosts: { box: { ssh_host: '-jump', repo_dir: '/srv/repo' } },
      },
    });
    const env = childEnv({ HUFU_USER_CONFIG: userFile, HUFU_PLUGIN_DIR: path.join(cwd, 'plugin-missing') });
    try {
      const res = runCli(['--json', '--offline', '--cwd', cwd], env);
      assert.equal(res.status, 1);
      const report = JSON.parse(res.stdout) as DoctorReport;
      assert.equal(report.ok, false);
      assert.equal(check(report, 'ssh').status, 'fail');
      assert.match(check(report, 'ssh').detail ?? '', /leading dash/);
      const usage = runCli(['--cwd'], env);
      assert.equal(usage.status, 2);
      assert.match(usage.stderr, /Missing path argument after --cwd/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('doctor warns on a plain Windows cmd and does not treat where.exe as proof', () => {
    const cwd = makeRepo('hufu-doctor-cmd-');
    const home = path.join(cwd, 'home');
    fs.mkdirSync(home, { recursive: true });
    const plain = path.join(cwd, 'bin', 'plain.cmd');
    const shimDir = path.join(cwd, 'shim');
    fs.mkdirSync(path.join(shimDir, 'node_modules', 'demo-cli'), { recursive: true });
    fs.mkdirSync(path.dirname(plain), { recursive: true });
    const entry = path.join(shimDir, 'node_modules', 'demo-cli', 'cli.mjs');
    fs.writeFileSync(entry, 'console.log("ok")\n');
    const shim = path.join(shimDir, 'demo-shim.cmd');
    fs.writeFileSync(shim, '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\demo-cli\\cli.mjs" %*\r\n');
    fs.writeFileSync(plain, '@echo off\r\n');
    const userFile = path.join(cwd, 'user.json');
    writeJson(userFile, {
      schema_version: 1,
      runner: {
        coding_executors: ['plain-cmd'],
        review_executors: ['win-shim'],
        executors: {
          'plain-cmd': { command: plain },
          'win-shim': { command: shim },
        },
      },
    });
    const { exec, calls } = recordingExec(new Set(['plain.cmd', 'demo-shim.cmd', 'plain-cmd', 'win-shim']));
    try {
      const report = runDoctor({
        cwd,
        offline: true,
        pluginDir: path.join(cwd, 'no-plugin'),
        exec,
        homeDir: home,
        env: isolatedEnv({ HUFU_USER_CONFIG: userFile, PATH: path.join(cwd, 'empty-path') }),
      }, 'win32');
      assert.equal(report.ok, true);
      assert.equal(check(report, 'executors').status, 'warn');
      assert.match(check(report, 'executors').summary, /not spawnable/);
      assert.match(check(report, 'executors').detail ?? '', /plain-cmd:.*EINVAL/);
      assert.match(check(report, 'executors').detail ?? '', /win-shim:.*cli\.mjs/);
      assert.equal(calls.some((call) => call.cmd === 'where.exe' || call.cmd === 'which'), false);
      assert.equal(calls.some((call) => call.cmd === plain || call.cmd === shim), false);
      assertNoSsh(calls);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('review reachability follows workflow.review_executors, not the runner list', () => {
    const cwd = makeRepo('hufu-doctor-pool-');
    const userFile = path.join(cwd, 'user.json');
    const bin = path.join(cwd, 'bin', 'impl-tool');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '', { mode: 0o755 });
    fs.chmodSync(bin, 0o755);
    writeJson(userFile, {
      schema_version: 1,
      runner: {
        coding_executors: ['impl'],
        review_executors: ['stale-review'],
        executors: {
          impl: { command: bin },
          'stale-review': { command: 'hufu-doctor-stale-review' },
          'live-review': { command: 'hufu-doctor-live-review' },
        },
      },
      workflow: { review_executors: ['live-review'] },
    });
    const { exec, calls } = recordingExec(new Set(['hufu-doctor-live-review']));
    try {
      const report = runDoctor({
        cwd,
        offline: true,
        pluginDir: path.join(cwd, 'no-plugin'),
        exec,
        env: isolatedEnv({ HUFU_USER_CONFIG: userFile }),
      }, 'linux');
      assert.equal(report.ok, true);
      assert.equal(check(report, 'executors').status, 'ok');
      assert.match(check(report, 'executors').detail ?? '', /review pool: workflow\.review_executors \(live-review\)/);
      assert.match(check(report, 'executors').detail ?? '', /live-review:/);
      assert.doesNotMatch(check(report, 'executors').detail ?? '', /stale-review/);
      assert.ok(calls.some((call) => call.cmd === 'which' && call.args[0] === 'hufu-doctor-live-review'));
      assert.equal(calls.some((call) => call.args[0] === 'hufu-doctor-stale-review'), false);
      assertNoSsh(calls);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('repo_dir may contain spaces and a control character still fails closed', () => {
    const cwd = makeRepo('hufu-doctor-repodir-');
    const userFile = path.join(cwd, 'user.json');
    writeJson(userFile, {
      schema_version: 1,
      runner: {
        ssh_hosts: {
          spaced: { ssh_host: 'compute.example', repo_dir: '/srv/team repo' },
          broken: { ssh_host: 'other.example', repo_dir: '/srv/team\nrepo' },
        },
      },
    });
    const { exec, calls } = recordingExec();
    try {
      const mixed = runDoctor({
        cwd,
        offline: true,
        pluginDir: path.join(cwd, 'no-plugin'),
        exec,
        env: isolatedEnv({ HUFU_USER_CONFIG: userFile }),
      });
      assert.equal(mixed.ok, false);
      assert.equal(check(mixed, 'ssh').status, 'fail');
      assert.match(check(mixed, 'ssh').detail ?? '', /spaced: target syntax ok/);
      assert.match(check(mixed, 'ssh').detail ?? '', /broken: unsafe repo_dir \(control character\)/);
      assert.doesNotMatch(check(mixed, 'ssh').detail ?? '', /spaced: unsafe repo_dir/);
      assertNoSsh(calls);

      writeJson(userFile, {
        schema_version: 1,
        runner: { ssh_hosts: { box: { ssh_host: 'compute.example', repo_dir: '/srv/team repo' } } },
      });
      const spaces = runDoctor({
        cwd,
        offline: true,
        pluginDir: path.join(cwd, 'no-plugin'),
        exec,
        env: isolatedEnv({ HUFU_USER_CONFIG: userFile }),
      });
      assert.equal(spaces.ok, true);
      assert.equal(check(spaces, 'ssh').status, 'ok');
      assert.match(check(spaces, 'ssh').detail ?? '', /box: target syntax ok/);
      assert.doesNotMatch(check(spaces, 'ssh').detail ?? '', /whitespace/);
      assertNoSsh(calls);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('a JSON parse snippet with a secret is not printed', () => {
    const cwd = makeRepo('hufu-doctor-secret-');
    const userFile = path.join(cwd, 'user.json');
    const secret = 'sk-live-DOCTORSECRET';
    fs.writeFileSync(userFile, `{\n  "token": ${secret}\n}\n`);
    const { exec, calls } = recordingExec();
    try {
      const report = runDoctor({
        cwd,
        offline: true,
        pluginDir: path.join(cwd, 'no-plugin'),
        exec,
        env: isolatedEnv({ HUFU_USER_CONFIG: userFile }),
      });
      const blob = `${JSON.stringify(report)}\n${formatDoctorReport(report)}`;
      assert.equal(report.ok, true);
      assert.equal(check(report, 'config').status, 'warn');
      assert.match(check(report, 'config').detail ?? '', /parse_error:user\.json:SyntaxError/);
      assert.equal(blob.includes(secret), false);
      assert.equal(blob.includes('DOCTORSECRET'), false);
      assertNoSsh(calls);

      const cli = runCli(['--json', '--offline', '--cwd', cwd], childEnv({ HUFU_USER_CONFIG: userFile, HUFU_PLUGIN_DIR: path.join(cwd, 'no-plugin') }));
      assert.equal(cli.status, 0, cli.stderr);
      assert.equal(cli.stdout.includes(secret), false);
      assert.equal(cli.stderr.includes(secret), false);
      const parsed = JSON.parse(cli.stdout) as DoctorReport;
      assert.match(check(parsed, 'config').detail ?? '', /parse_error:user\.json:SyntaxError/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('offline doctor rejects Windows UNC review executor without statSync and flags .cmd/.mjs external runner on Windows', () => {
    const cwd = makeRepo('hufu-doctor-unc-');
    const shimDir = path.join(cwd, 'bin');
    fs.mkdirSync(shimDir, { recursive: true });
    const shimEntry = path.join(shimDir, 'runner-entry.mjs');
    const shimCmd = path.join(shimDir, 'ext-runner.cmd');
    fs.writeFileSync(shimEntry, 'console.log("ok");\n');
    fs.writeFileSync(shimCmd, '@"%~dp0runner-entry.mjs" %*\n');
    const userFile = path.join(cwd, 'user.json');
    writeJson(path.join(cwd, '.hufu', 'config.json'), {
      schema_version: 1,
      tracker: { kind: 'local', target_branch: 'main' },
    });
    writeJson(userFile, {
      schema_version: 1,
      runner: { command: shimCmd },
      workflow: { review_executors: ['\\\\evil-share\\share\\tool.exe'] },
    });
    const statCalls: string[] = [];
    const origStatSync = fs.statSync;
    const { exec, calls } = recordingExec();
    try {
      (fs as any).statSync = (target: fs.PathLike, opts?: any) => {
        statCalls.push(String(target));
        return origStatSync(target as any, opts);
      };
      const report = runDoctor({
        cwd,
        offline: true,
        pluginDir: path.join(cwd, 'no-plugin'),
        exec,
        env: isolatedEnv({ HUFU_USER_CONFIG: userFile }),
      }, 'win32');
      const exCheck = check(report, 'executors');
      assert.equal(exCheck.status, 'fail');
      assert.match(exCheck.detail ?? '', /unsafe UNC path/);
      assert.match(exCheck.detail ?? '', /not spawnable with shell:false/);
      assert.equal(statCalls.some((p) => p.startsWith('\\\\') || p.startsWith('//')), false);
      assertNoSsh(calls);

      writeJson(userFile, {
        schema_version: 1,
        runner: { command: shimEntry },
      });
      const mjsReport = runDoctor({
        cwd,
        offline: true,
        pluginDir: path.join(cwd, 'no-plugin'),
        exec,
        env: isolatedEnv({ HUFU_USER_CONFIG: userFile }),
      }, 'win32');
      assert.match(check(mjsReport, 'executors').detail ?? '', /EFTYPE/);
    } finally {
      (fs as any).statSync = origStatSync;
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('review_args: a jailbreak flag fails closed, a POSIX-only sandbox flag warns on Windows, clean pools add no check', (t) => {
    const cwd = makeRepo('hufu-doctor-review-args-');
    const userFile = path.join(cwd, 'user.json');
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const { exec, calls } = recordingExec(new Set(['coder', 'reviewer']));
    const run = (platform: NodeJS.Platform) => runDoctor({ cwd, offline: true, pluginDir: path.join(cwd, 'no-plugin'), exec, env: isolatedEnv({ HUFU_USER_CONFIG: userFile }) }, platform);
    const coder = { command: 'coder' }, reviewer = (review_args: string[]) => ({ command: 'reviewer', review_args });
    const config = (reviewArgs: string[], extra: Record<string, unknown> = {}) => ({
      runner: { coding_executors: ['coder'], review_executors: ['reviewer'], executors: { coder, reviewer: reviewer(reviewArgs) }, ...extra },
    });
    const posix = ['exec', '--sandbox', 'read-only', '--ephemeral', '-'];
    const jailbreak = ['exec', '--dangerously-bypass-approvals-and-sandbox', '--ephemeral', '-'];
    const host = { ssh_host: 'compute.example', repo_dir: '/srv/repo' };
    const remote = (reviewArgs: string[]) => ({ target_host: 'box', executors: { coder }, ssh_hosts: { box: { ...host, executors: { reviewer: reviewer(reviewArgs) } } } });
    type Cfg = Parameters<typeof reviewArgsCheck>[0];

    writeJson(userFile, config(['--mode', 'review']));
    assert.equal(run('win32').checks.some((item) => item.id === 'review_args'), false);

    // Only what a review runs with is inspected: a coding executor is the writer and may bypass its own sandbox.
    writeJson(userFile, config(['--mode', 'review'], { executors: { coder: { command: 'coder', args: jailbreak }, reviewer: reviewer(['--mode', 'review']) } }));
    assert.equal(run('linux').checks.some((item) => item.id === 'review_args'), false);

    writeJson(userFile, config(jailbreak));
    for (const platform of ['linux', 'win32'] as const) {
      const report = run(platform);
      assert.equal(report.ok, false, platform);
      assert.equal(check(report, 'review_args').status, 'fail');
      assert.match(check(report, 'review_args').summary, /^1 reviewer executor\(s\) disable the review sandbox$/);
      assert.match(check(report, 'review_args').detail ?? '', /^reviewer: review arguments carry --dangerously-bypass-approvals-and-sandbox; reviewers must stay read-only/);
    }

    // A reviewer without review_args runs on its plain args (the runners' rule), so those are held to the same line.
    writeJson(userFile, config([], { executors: { coder, reviewer: { command: 'reviewer', args: jailbreak } } }));
    const inherited = run('linux');
    assert.equal(inherited.ok, false, 'a jailbreak flag inherited through args fails closed too');
    assert.match(check(inherited, 'review_args').detail ?? '', /^reviewer: review arguments carry --dangerously-bypass-approvals-and-sandbox/);
    writeJson(userFile, config([], { executors: { coder, reviewer: { command: 'reviewer', args: posix } } }));
    assert.match(check(run('win32'), 'review_args').detail ?? '', /^reviewer: --sandbox read-only is POSIX-only/);

    writeJson(userFile, config(posix));
    assert.equal(run('linux').checks.some((item) => item.id === 'review_args'), false);
    const win = run('win32');
    assert.equal(win.ok, true, 'a POSIX-only sandbox flag on Windows degrades to a warning');
    assert.equal(check(win, 'review_args').status, 'warn');
    assert.match(check(win, 'review_args').summary, /^1 reviewer executor\(s\) carry a POSIX-only sandbox flag on Windows$/);
    assert.match(check(win, 'review_args').detail ?? '', /^reviewer: --sandbox read-only is POSIX-only and fails on Windows/);

    // The sandbox warning is for reviewers that can run on this box; a remote-only reviewer keeps the flag.
    writeJson(userFile, config([], remote(posix)));
    assert.equal(run('win32').checks.some((item) => item.id === 'review_args'), false);
    writeJson(userFile, config([], remote(jailbreak)));
    assert.match(check(run('linux'), 'review_args').detail ?? '', /^reviewer \(ssh_hosts\.box\): review arguments carry/);
    assert.equal(reviewArgsCheck({ runner: { command: 'builtin', target_host: 'local', coding_executors: [], review_executors: [] } } as unknown as Cfg, 'win32'), null);
    assertNoSsh(calls);
  });

  test('migration hints name retired wrapper scripts and external quota probes by basename only', (t) => {
    const cwd = makeRepo('hufu-doctor-migrate-');
    const userFile = path.join(cwd, 'user.json');
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const { exec, calls } = recordingExec(new Set(['coder', 'rev-a', 'rev-b', 'gemini']));
    const run = () => runDoctor({ cwd, offline: true, pluginDir: path.join(cwd, 'no-plugin'), exec, env: isolatedEnv({ HUFU_USER_CONFIG: userFile }) }, 'linux');
    type Cfg = Parameters<typeof migrationCheck>[0];
    const runner = { coding_executors: ['coder'], review_executors: ['rev-a', 'rev-b'] };
    writeJson(userFile, { runner: { ...runner, executors: { coder: { command: 'coder' }, 'rev-a': { command: 'rev-a' }, 'rev-b': { command: 'rev-b', family: 'deepseek' } } } });
    assert.equal(run().checks.some((item) => item.id === 'migration'), false, 'a clean setup has nothing to migrate');
    assert.equal(migrationCheck({ runner: { ...runner, executors: { gemini: { command: 'gemini', args: ['--model', 'gemini-test'] } } } } as unknown as Cfg), null, 'a bare preset id with extra flags is the supported form');
    assert.equal(migrationCheck({ runner: { ...runner, executors: { 'rev-b': { command: path.join(cwd, 'tools', 'wrap.mjs'), family: 'deepseek' } } } } as unknown as Cfg), null, 'a custom-family wrapper script is a legitimate alias');

    writeJson(userFile, {
      runner: {
        ...runner,
        executors: {
          coder: { command: 'coder' },
          'rev-a': { command: path.join(cwd, 'tools', 'rev-a.mjs') },
          'rev-b': { command: 'rev-b', family: 'deepseek' },
        },
        ssh_hosts: { box: { ssh_host: 'compute.example', repo_dir: '/srv/repo', executors: { 'rev-a': { command: path.join(cwd, 'remote', 'rev-remote.sh'), family: 'grok' } } } },
      },
      telemetry: { mode: 'gate', command: 'python3', args: [path.join(cwd, 'probes', 'my_quota_probe.py'), 'status'] },
    });
    const report = run();
    assert.equal(report.ok, true, 'migration is advice, never a failure');
    const migration = check(report, 'migration');
    assert.equal(migration.status, 'warn');
    assert.equal(migration.summary, '2 retired setup(s) to migrate');
    assert.deepEqual((migration.detail ?? '').split('\n'), [
      'executors.rev-a (ssh_hosts.box): wrapper script rev-remote.sh around a built-in CLI family; set command to the preset id and move flags into args / review_args',
      'telemetry.command: external quota probe my_quota_probe.py; switch to the built-in collector instead of removing the quota source: set telemetry.command to "builtin" — it reads orca account list --json locally and per ssh_hosts.<host>.orca_command / quota_snapshot_path',
    ]);
    assert.match(migration.detail ?? '', /switch to the built-in collector[^]*telemetry\.command to "builtin"/, 'the hint names the replacement collector, it never just says drop the probe');
    assert.doesNotMatch(migration.detail ?? '', /drop the probe/);
    assert.doesNotMatch(migration.detail ?? '', /[\\/](?:tools|remote|probes)[\\/]/, 'script locations stay private: basenames only');
    const bridge = { command: process.execPath, args: [path.join(repoRoot, 'scripts', 'telemetry-bridge.mjs')], ttl_ms: 1000, mode: 'gate' as const };
    assert.equal(migrationCheck({ runner, telemetry: bridge } as unknown as Cfg), null, 'the bundled bridge is not a legacy probe');
    assert.equal(migrationCheck({ runner, telemetry: { ...bridge, mode: 'off' } } as unknown as Cfg), null, 'a disabled probe needs no migration');
    assertNoSsh(calls);
  });

  test('update_available is a read-only hint: offline or no cache adds nothing, a newer cached version adds one warn with zero network', (t) => {
    const cwd = makeRepo('hufu-doctor-update-');
    const userFile = path.join(cwd, 'user.json');
    const cachePath = path.join(cwd, 'update-check.json');
    const pluginDir = path.join(cwd, 'plugin');
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const { exec, calls } = recordingExec();
    writeJson(userFile, { schema_version: 1 });
    writeJson(path.join(pluginDir, 'plugin.json'), { version: '0.2.15' });
    const run = (offline: boolean, extra: Record<string, string | undefined> = {}) => runDoctor({
      cwd, offline, pluginDir, exec,
      env: isolatedEnv({ HUFU_USER_CONFIG: userFile, HUFU_UPDATE_CACHE_PATH: cachePath, ...extra }),
    }, 'linux');
    const has = (report: DoctorReport): boolean => report.checks.some((item) => item.id === 'update_available');
    let fetches = 0;
    t.mock.method(globalThis, 'fetch', (() => { fetches += 1; throw new Error('doctor must never fetch'); }) as typeof fetch);

    assert.equal(has(run(true)), false, 'offline never reads the cache');
    assert.equal(has(run(false)), false, 'no cache means no hint');

    writeJson(cachePath, { schema_version: 1, checked_at: Date.now(), latest_version: '0.2.15', published_at: null, next_retry_at: null });
    assert.equal(has(run(false)), false, 'the same version is not an update');

    writeJson(cachePath, { schema_version: 1, checked_at: Date.now(), latest_version: '9.9.9', published_at: null, next_retry_at: null });
    const report = run(false);
    assert.equal(typeof (report as unknown as { then?: unknown }).then, 'undefined', 'runDoctor stays synchronous');
    const hint = check(report, 'update_available');
    assert.equal(hint.status, 'warn');
    assert.match(hint.summary, /9\.9\.9/);
    assert.match(hint.detail ?? '', /releases\/tag\/9\.9\.9/);
    assert.equal(report.checks.at(-1)?.id, 'update_available');
    assert.equal(has(run(true)), false, 'offline stays silent even with a cache');
    assert.equal(has(run(false, { HUFU_NO_UPDATE_CHECK: '1' })), false, 'the env opt-out stays silent');
    writeJson(userFile, { schema_version: 1, updates: { check: false } });
    assert.equal(has(run(false)), false, 'updates.check=false stays silent');
    assert.equal(fetches, 0, 'doctor stays 100% zero-network');
    assertNoSsh(calls);
  });

});
