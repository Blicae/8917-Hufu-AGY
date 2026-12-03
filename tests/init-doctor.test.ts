import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { checkInstalledPlugin, formatDoctorReport, resolveLocalLaunch, runDoctor, type DoctorExec, type DoctorReport } from '../scripts/doctor.ts';
import { PLUGIN_FILES } from '../scripts/install-plugin.ts';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-init-doctor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const userFile = path.join(dir, 'private', 'config.json');
  const repoFile = path.join(repo, '.hufu', 'config.json');
  return { dir, repo, userFile, repoFile };
}

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

test('hooks init previews additions, applies atomically, and preserves custom settings', (t) => {
  const { dir, repo, userFile, repoFile } = setup(t);
  const run = (...args: string[]) => spawnSync(process.execPath, [
    path.join(root, 'src', 'hooks.ts'), 'init', '--cwd', repo, ...args,
  ], { encoding: 'utf8', env: { ...process.env, PATH: dir, HUFU_USER_CONFIG: userFile }, shell: false, timeout: 10_000 });

  const preview = run();
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /"command": "builtin"/);
  assert.match(preview.stdout, /"autopilot": "无人值守"/);
  assert.match(preview.stdout, /<repo>\/\.hufu\/config\.json/);
  assert.equal(fs.existsSync(path.dirname(userFile)), false);
  assert.equal(fs.existsSync(path.dirname(repoFile)), false);

  writeJson(userFile, { runner: { target_host: 'my-host' }, display: { terms: { autopilot: 'My name' } }, custom: { token: 'test-secret-marker' } });
  writeJson(repoFile, { custom: { revision: 9 } });
  const applied = run('--apply');
  assert.equal(applied.status, 0, applied.stderr);
  assert.doesNotMatch(applied.stdout + applied.stderr, /test-secret-marker|My name/);
  assert.deepEqual(JSON.parse(fs.readFileSync(userFile, 'utf8')), {
    runner: { target_host: 'my-host' },
    display: { terms: { autopilot: 'My name' } },
    custom: { token: 'test-secret-marker' },
    schema_version: 1,
    telemetry: { command: 'builtin' },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(repoFile, 'utf8')), { custom: { revision: 9 }, schema_version: 1 });
  const before = fs.readFileSync(userFile, 'utf8');
  assert.equal(run('--apply').status, 0);
  assert.equal(fs.readFileSync(userFile, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.dirname(userFile)), ['config.json']);

  fs.writeFileSync(repoFile, '{"test-secret-marker":');
  const invalid = run('--apply');
  assert.notEqual(invalid.status, 0);
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /test-secret-marker/);
  assert.equal(fs.readFileSync(repoFile, 'utf8'), '{"test-secret-marker":');
  assert.equal(fs.readFileSync(userFile, 'utf8'), before);
  assert.notEqual(run('--dry-run', '--apply').status, 0);
});

test('doctor accepts remote Node 20, diagnoses linger and quota permissions, and checks user-layer telemetry', (t) => {
  const { repo, userFile } = setup(t);
  writeJson(userFile, {
    active_profile: 'default',
    profiles: { default: { telemetry: { command: 'builtin' } } },
    runner: { ssh_hosts: { sample: { ssh_host: 'worker.example', repo_dir: '/srv/repo', quota_snapshot_path: '/srv/quota/pools.json' } } },
  });
  const commands: string[] = [];
  let version = 'v20.0.0';
  const exec: DoctorExec = (cmd, args) => {
    if (cmd !== 'ssh') return { ok: true, stdout: 'git version 2.test', stderr: '' };
    commands.push(args.at(-1) ?? '');
    return { ok: true, stdout: `node=${version}\nuser=worker\nLinger=no\nquota=unreadable\n`, stderr: '' };
  };
  const run = (offline = false) => runDoctor({ cwd: repo, offline, exec, env: { HUFU_USER_CONFIG: userFile, HUFU_CONFIG: undefined } });
  assert.match(run(true).checks.find((check) => check.id === 'telemetry')?.detail ?? '', /top-level telemetry/);
  assert.equal(commands.length, 0);
  const ssh = run().checks.find((check) => check.id === 'ssh');
  assert.equal(ssh?.status, 'warn');
  assert.match(ssh?.detail ?? '', /Node v20\.0\.0/);
  assert.match(ssh?.detail ?? '', /sudo loginctl enable-linger worker/);
  assert.match(ssh?.detail ?? '', /0640/);
  assert.match(ssh?.detail ?? '', /quota_snapshot_path/);
  assert.match(commands[0] ?? '', /\[ -r '\/srv\/quota\/pools\.json' \]/);
  assert.doesNotMatch(commands[0] ?? '', /\bcat\b/);
  version = 'v19.9.0';
  assert.match(run().checks.find((check) => check.id === 'ssh')?.detail ?? '', /Node >= 20/);
});

test('init detects an installed CLI without launching it and writes its preset pool', (t) => {
  const { dir, repo, userFile } = setup(t);
  const entry = path.join(dir, process.platform === 'win32' ? 'gemini.exe' : 'gemini');
  fs.writeFileSync(entry, '', { mode: 0o700 });
  const res = spawnSync(process.execPath, [path.join(root, 'src', 'hooks.ts'), 'init', '--cwd', repo, '--apply'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: dir, HUFU_USER_CONFIG: userFile }, shell: false, timeout: 10_000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Detected local CLIs: .*gemini/);
  const cfg = JSON.parse(fs.readFileSync(userFile, 'utf8'));
  assert.ok(cfg.runner.coding_executors.includes('gemini'));
  assert.ok(cfg.runner.review_executors.includes('gemini'));
  assert.equal(cfg.runner.executors.gemini.telemetry_pool, 'gemini');
  assert.deepEqual(cfg.runner.executors.gemini.review_args, []);
});

test('doctor uses MCP runtime evidence for version changes and same-version rebuilds', (t) => {
  const { dir, repo, userFile } = setup(t);
  const pluginDir = path.join(dir, 'plugin');
  const state = path.join(dir, 'mcp-state.json');
  writeJson(path.join(pluginDir, 'plugin.json'), { version: '0.2.14' });
  const run = (mcpStateFile?: string) => check(runDoctor({
    cwd: repo, offline: true, pluginDir, mcpStateFile, env: { HUFU_USER_CONFIG: userFile },
  }), 'mcp_drift');
  assert.match(run().summary, /unverified/);
  writeJson(state, { running_version: '0.2.13', mtime_changed: false });
  assert.match(run(state).detail ?? '', /0\.2\.14.*0\.2\.13.*Customizations/);
  writeJson(state, { running_version: '0.2.14', mtime_changed: true });
  assert.match(run(state).summary, /drift detected/);
  writeJson(state, { running_version: '0.2.14', mtime_changed: false });
  assert.equal(run(state).status, 'ok');
});

function check(report: DoctorReport, id: DoctorReport['checks'][number]['id']) {
  const hit = report.checks.find((item) => item.id === id);
  assert.ok(hit, `missing check ${id}`);
  return hit;
}

test('Windows launch rules reject a plain cmd and accept an npm shim or exe', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-doctor-win-'));
  const home = path.join(root, 'home');
  const earlier = path.join(root, 'earlier');
  const later = path.join(root, 'later');
  const shimDir = path.join(root, 'shim');
  fs.mkdirSync(path.join(shimDir, 'node_modules', 'demo-cli'), { recursive: true });
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  fs.mkdirSync(earlier, { recursive: true });
  fs.mkdirSync(later, { recursive: true });
  const entry = path.join(shimDir, 'node_modules', 'demo-cli', 'cli.mjs');
  fs.writeFileSync(entry, 'console.log("ok")\n');
  const shim = path.join(shimDir, 'demo-shim.cmd');
  fs.writeFileSync(shim, '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\demo-cli\\cli.mjs" %*\r\n');
  const plain = path.join(root, 'plain.cmd');
  fs.writeFileSync(plain, '@echo off\r\n');
  const plainOnPath = path.join(earlier, 'tool.cmd');
  fs.writeFileSync(plainOnPath, '@echo off\r\n');
  const exe = path.join(later, 'tool.exe');
  fs.writeFileSync(exe, '');
  fs.writeFileSync(path.join(shimDir, 'shimmed.cmd'), '@ECHO off\r\nSET "entry=%~dp0\\node_modules\\demo-cli\\cli.mjs"\r\n"%_prog%" "%entry%" %*\r\n');
  fs.writeFileSync(path.join(home, '.local', 'bin', 'claude.exe'), '');
  const pathEnv = `${earlier}${path.delimiter}${later}${path.delimiter}${shimDir}`;
  try {
    const plainHit = resolveLocalLaunch(plain, 'win32', pathEnv, home);
    assert.equal(plainHit.spawnable, false);
    assert.equal(plainHit.einval, true);
    assert.match(plainHit.note, /EINVAL/);
    assert.match(plainHit.note, /plain\.cmd/);

    const shimHit = resolveLocalLaunch(shim, 'win32', pathEnv, home);
    assert.equal(shimHit.spawnable, true);
    assert.equal(shimHit.einval, false);
    assert.equal(shimHit.note.includes(process.execPath), true);
    assert.equal(shimHit.note.includes(entry), true);

    const exeWins = resolveLocalLaunch('tool', 'win32', pathEnv, home);
    assert.equal(exeWins.spawnable, true);
    assert.equal(exeWins.note, exe);

    const pathShim = resolveLocalLaunch('shimmed', 'win32', pathEnv, home);
    assert.equal(pathShim.spawnable, true);
    assert.match(pathShim.note, /cli\.mjs/);

    const bareCmd = resolveLocalLaunch('tool.cmd', 'win32', pathEnv, home);
    assert.equal(bareCmd.spawnable, false);
    assert.equal(bareCmd.einval, true);
    assert.match(bareCmd.note, /tool\.cmd/);

    const claude = resolveLocalLaunch('claude', 'win32', path.join(root, 'empty-path'), home);
    assert.equal(claude.spawnable, true);
    assert.match(claude.note, /claude\.exe/);

    const relativeShim = path.join('rel', 'demo-shim.cmd');
    const relativeAbs = path.join(root, relativeShim);
    fs.mkdirSync(path.dirname(relativeAbs), { recursive: true });
    fs.writeFileSync(relativeAbs, fs.readFileSync(shim));
    const cwd = process.cwd();
    process.chdir(root);
    try {
      const relative = resolveLocalLaunch(relativeShim, 'win32', pathEnv, home);
      assert.equal(relative.spawnable, false);
      assert.equal(relative.einval, true);
    } finally {
      process.chdir(cwd);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bundled hooks route init and doctor without installing the plugin', async (t) => {
  const { dir, repo, userFile } = setup(t);
  const sourceDir = path.join(dir, 'source');
  const pluginDir = path.join(dir, 'plugin');
  const bundle = path.join(sourceDir, 'dist', 'hooks.mjs');
  await build({ entryPoints: [path.join(root, 'src', 'hooks.ts')], outfile: bundle, bundle: true, platform: 'node', target: 'node24', format: 'esm' });
  writeJson(path.join(sourceDir, 'plugin.json'), { version: '0.2.14' });
  writeJson(path.join(sourceDir, 'scripts', 'doctor.ts'), {});
  const env: NodeJS.ProcessEnv = { ...process.env, HUFU_USER_CONFIG: userFile, HUFU_PLUGIN_DIR: pluginDir };
  delete env.HUFU_WORKER;
  delete env.HUFU_DISABLE_HOOKS;
  const run = (entry: string, args: string[], input = '') =>
    spawnSync(process.execPath, [entry, ...args], { cwd: repo, env, input, encoding: 'utf8', shell: false, windowsHide: true, timeout: 15_000 });

  const stop = run(bundle, ['--event', 'Stop'], JSON.stringify({ cwd: repo }));
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(stop.stdout + stop.stderr, '');

  const init = run(bundle, ['init', '--dry-run']);
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /Dry run/);
  assert.equal(fs.existsSync(userFile), false);

  const args = ['doctor', '--offline', '--json'];
  const source = run(bundle, args);
  assert.equal(source.status, 0, source.stderr);
  const sourceReport = JSON.parse(source.stdout) as DoctorReport;
  assert.equal(sourceReport.offline, true);
  assert.match(check(sourceReport, 'plugin').summary, /sources missing/);

  for (const rel of PLUGIN_FILES) writeJson(path.join(pluginDir, rel), { version: '0.2.14' });
  const installedEntry = path.join(pluginDir, 'dist', 'hooks.mjs');
  fs.copyFileSync(bundle, installedEntry);
  const installed = run(installedEntry, args);
  assert.equal(installed.status, 0, installed.stderr);
  const report = JSON.parse(installed.stdout) as DoctorReport;
  assert.equal(report.ok, true);
  assert.match(check(report, 'plugin').summary, new RegExp(`installed plugin ready.*${PLUGIN_FILES.length}/${PLUGIN_FILES.length}`));
  assert.equal(checkInstalledPlugin(path.join(dir, 'missing')).status, 'warn');

  fs.rmSync(path.join(pluginDir, 'dist', 'app.html'));
  const incomplete = JSON.parse(run(installedEntry, args).stdout) as DoctorReport;
  assert.equal(check(incomplete, 'plugin').status, 'warn');
  assert.equal(check(incomplete, 'plugin').detail, 'dist/app.html');
});


test('online SSH probe: reachable hosts report ok, failures degrade to warn, offline never opens ssh', (t) => {
  const { repo: cwd, userFile } = setup(t);
  const sshCalls: string[][] = [];
  const exec: DoctorExec = (cmd, args) => {
    if (cmd === 'ssh') {
      sshCalls.push([...args]);
      return args.includes('down.example')
        ? { ok: false, stdout: '', stderr: 'ssh: connect to host down.example port 22: Connection timed out' }
        : { ok: true, stdout: 'node=v20.0.0\nuser=worker\nLinger=yes\n', stderr: '' };
    }
    return { ok: true, stdout: 'git version 2.test\n', stderr: '' };
  };
  const run = (offline: boolean) => runDoctor({ cwd, offline, pluginDir: path.join(cwd, 'no-plugin'), exec, env: { HUFU_USER_CONFIG: userFile, HUFU_CONFIG: undefined } });
  const box = { ssh_host: 'compute.example', repo_dir: '/srv/repo', ssh_args: ['-p', '2222', '-i', '/keys/id_test'] };
  writeJson(userFile, { runner: { ssh_hosts: { box, other: { ssh_host: 'compute2.example', repo_dir: '/srv/other' }, broken: { ssh_host: 'down.example', repo_dir: '/srv/down' }, unsafe: { ssh_host: '-oProxyCommand=evil', repo_dir: '/srv/x' } } } });

  const offline = run(true);
  assert.equal(sshCalls.length, 0);
  assert.equal(check(offline, 'ssh').status, 'fail');
  assert.match(check(offline, 'ssh').summary, /^4 ssh host\(s\); 1 fail, 0 warn$/);
  assert.match(check(offline, 'ssh').detail ?? '', /^box: target syntax ok$/m);

  const online = run(false);
  assert.equal(online.ok, false, 'the unsafe target still fails the report');
  assert.equal(sshCalls.length, 3, 'one probe per distinct sound target');
  assert.equal(sshCalls.some((args) => args.includes('-oProxyCommand=evil')), false, 'an unsafe target is never probed');
  assert.ok(sshCalls.every((args) => args.at(-1)?.includes('node --version')));
  assert.deepEqual(sshCalls.find((args) => args.includes('compute.example'))?.slice(0, -1), ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5', '-p', '2222', '-i', '/keys/id_test', '--', 'compute.example']);
  assert.equal(check(online, 'ssh').status, 'fail');
  assert.match(check(online, 'ssh').summary, /^4 ssh host\(s\); 1 fail, 1 warn$/);
  assert.match(check(online, 'ssh').detail ?? '', /^box: reachable, Node v20\.0\.0$/m);
  assert.match(check(online, 'ssh').detail ?? '', /^other: reachable, Node v20\.0\.0$/m);
  assert.match(check(online, 'ssh').detail ?? '', /^broken: ssh probe failed \(ssh: connect to host down\.example port 22: Connection timed out\)$/m);
  assert.doesNotMatch(check(online, 'ssh').detail ?? '', /box: target syntax ok/, 'a probed host reports its live result instead of the syntax placeholder');

  writeJson(userFile, { runner: { ssh_hosts: { broken: { ssh_host: 'down.example', repo_dir: '/srv/down' } } } });
  const degraded = run(false);
  assert.equal(degraded.ok, true, 'an unreachable host is a warning, not a failure');
  assert.equal(check(degraded, 'ssh').status, 'warn');
  assert.equal(check(degraded, 'ssh').summary, '1 ssh host(s); 0 fail, 1 warn');

  writeJson(userFile, { runner: { ssh_hosts: { box } } });
  const allGood = run(false);
  assert.equal(check(allGood, 'ssh').status, 'ok');
  assert.equal(check(allGood, 'ssh').summary, '1 ssh host(s) probed');
  assert.equal(check(allGood, 'ssh').detail, 'box: reachable, Node v20.0.0');
  assert.match(formatDoctorReport(allGood), /\[ok\] ssh\s+1 ssh host\(s\) probed/);
});
