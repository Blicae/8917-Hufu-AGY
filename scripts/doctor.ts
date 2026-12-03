import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_FILES } from './install-plugin.ts';
import { effectiveExecutors, loadConfigWithSig, normalizeFamilyName, type ExecutorSpec, type HufuConfig, type SshHostSpec } from '../src/types.ts';
import { parseOriginTracker, resolveWorkspace } from '../src/workspace.ts';
import { quotaPermissionDenied, remoteQuotaSnapshotProbes } from '../src/orca-telemetry.ts';

export type DoctorStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  id: 'node' | 'git' | 'config' | 'executors' | 'ssh' | 'telemetry' | 'tracker_auth' | 'review_args' | 'migration' | 'plugin';
  status: DoctorStatus;
  summary: string;
  detail?: string;
}

export interface DoctorReport {
  ok: boolean;
  cwd: string;
  offline: boolean;
  checks: DoctorCheck[];
}

export interface DoctorExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export type DoctorExec = (cmd: string, args: readonly string[]) => DoctorExecResult;

interface SpawnLikeResult {
  status: number | null;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
  error?: Error;
}

export interface DoctorSpawnOpts {
  shell: false;
  windowsHide: true;
  encoding: 'utf8';
  timeout: number;
  stdio: ['ignore', 'pipe', 'pipe'];
}

export type DoctorSpawn = (cmd: string, args: readonly string[], opts: DoctorSpawnOpts) => SpawnLikeResult;

export interface DoctorArgs {
  json: boolean;
  cwd: string;
  offline: boolean;
}

export interface DoctorOptions {
  cwd: string;
  offline?: boolean;
  pluginDir?: string;
  exec?: DoctorExec;
  /** Keys applied only for this call. `undefined` removes the variable. */
  env?: Record<string, string | undefined>;
  /** Windows `claude.exe` fallback directory. Defaults to `os.homedir()`. */
  homeDir?: string;
}

const PRESET_COMMANDS: Record<string, string> = {
  claude: 'claude',
  codex: 'codex',
  gemini: 'gemini',
  grok: 'grok',
  pi: 'pi',
};

const SPAWN_TIMEOUT_MS = 8000;

export const DOCTOR_SPAWN_OPTS: DoctorSpawnOpts = {
  shell: false,
  windowsHide: true,
  encoding: 'utf8',
  timeout: SPAWN_TIMEOUT_MS,
  stdio: ['ignore', 'pipe', 'pipe'],
};

const require = createRequire(import.meta.url);

function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/** An installed plugin is `<dir>/dist/hooks.mjs` with no `scripts/` source tree next to it. */
function installedPluginRoot(): string | null {
  const root = repoRoot();
  return !fs.existsSync(path.join(root, 'scripts', 'doctor.ts')) && fs.existsSync(path.join(root, 'dist', 'hooks.mjs')) ? root : null;
}

/** Running from the installed plugin itself: report its own completeness, never source drift. */
export function checkInstalledPlugin(dir: string): DoctorCheck {
  const missing = PLUGIN_FILES.filter((rel) => !fs.existsSync(path.join(dir, rel)));
  if (missing.length) {
    return {
      id: 'plugin',
      status: 'warn',
      summary: `installed plugin incomplete at ${dir} (${PLUGIN_FILES.length - missing.length}/${PLUGIN_FILES.length} present)`,
      detail: missing.join('\n'),
    };
  }
  return { id: 'plugin', status: 'ok', summary: `installed plugin ready at ${dir} (${PLUGIN_FILES.length}/${PLUGIN_FILES.length} present)` };
}

function textOf(value: string | Buffer | null | undefined): string {
  if (typeof value === 'string') return value;
  if (value) return value.toString('utf8');
  return '';
}

const JSON_SNIPPET = /Unexpected token '(?:\\'|[^'])*',\s*\.\.\."[\s\S]*?"\.\.\.\s*is not valid JSON/g;
const JSON_LOC = /at position \d+(?: \(line \d+ column \d+\))?/;

/** V8's JSON.parse message quotes the source. Drop that snippet before anything is printed. */
export function redactDiagnosticText(value: string): string {
  return value.replace(JSON_SNIPPET, 'SyntaxError');
}

/** Keep the file name, SyntaxError, and a position when the loader recorded one. */
export function redactConfigWarning(warning: string): string {
  const cleaned = redactDiagnosticText(warning);
  if (!cleaned.startsWith('parse_error:')) return cleaned;
  const rest = cleaned.slice('parse_error:'.length);
  const split = rest.indexOf(':');
  if (split < 0) return `parse_error:${rest}:SyntaxError`;
  const file = rest.slice(0, split);
  const loc = rest.slice(split + 1).match(JSON_LOC);
  return `parse_error:${file}:SyntaxError${loc ? ` ${loc[0]}` : ''}`;
}

function oneLine(value: string): string {
  return redactDiagnosticText(value).replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
}

function raise(current: DoctorStatus, next: DoctorStatus): DoctorStatus {
  if (next === 'fail' || current === 'fail') return 'fail';
  if (next === 'warn' || current === 'warn') return 'warn';
  return 'ok';
}

export function createDoctorExec(spawn: DoctorSpawn = spawnSync as unknown as DoctorSpawn): DoctorExec {
  return (cmd, args) => {
    try {
      const res = spawn(cmd, args, { ...DOCTOR_SPAWN_OPTS, shell: false, windowsHide: true });
      const stdout = textOf(res.stdout);
      const stderr = textOf(res.stderr);
      if (res.error) return { ok: false, stdout, stderr: stderr || res.error.message };
      return { ok: res.status === 0, stdout, stderr };
    } catch (err) {
      return { ok: false, stdout: '', stderr: (err as Error).message };
    }
  };
}

export function parseDoctorArgs(argv: readonly string[], baseCwd = process.cwd()): DoctorArgs {
  let json = false;
  let offline = false;
  let cwd = baseCwd;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--offline') {
      offline = true;
      continue;
    }
    if (arg === '--cwd') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('Missing path argument after --cwd');
      cwd = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--cwd=')) {
      const value = arg.slice('--cwd='.length);
      if (!value) throw new Error('Missing path value in --cwd=');
      cwd = value;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}\nUsage: node scripts/doctor.ts [--json] [--cwd <path>] [--offline]`);
  }
  return { json, offline, cwd: path.resolve(cwd) };
}

function nodeCheck(): DoctorCheck {
  const major = Number(process.versions.node.split('.')[0]);
  const versionOk = Number.isInteger(major) && major >= 24;
  let sqlite = 'node:sqlite ready';
  let sqliteOk = false;
  try {
    const mod = require('node:sqlite') as { DatabaseSync?: new (location: string) => { close(): void } };
    if (typeof mod.DatabaseSync !== 'function') {
      sqlite = 'node:sqlite has no DatabaseSync';
    } else {
      const db = new mod.DatabaseSync(':memory:');
      db.close();
      sqliteOk = true;
    }
  } catch (err) {
    sqlite = `node:sqlite unavailable (${oneLine((err as Error).message) || 'import failed'})`;
  }
  const summary = versionOk
    ? `Node.js ${process.versions.node}; ${sqlite}`
    : `Node.js ${process.versions.node} is below 24; ${sqlite}`;
  return { id: 'node', status: versionOk && sqliteOk ? 'ok' : 'fail', summary };
}

function gitCheck(exec: DoctorExec): DoctorCheck {
  const res = exec('git', ['--version']);
  const line = oneLine(res.stdout) || oneLine(res.stderr);
  if (!res.ok) {
    return { id: 'git', status: 'fail', summary: line ? `git is not available (${line})` : 'git is not available' };
  }
  return { id: 'git', status: 'ok', summary: line || 'git is available' };
}

function configCheck(cwd: string): DoctorCheck {
  if (!fs.existsSync(cwd)) {
    return { id: 'config', status: 'fail', summary: `cwd does not exist: ${cwd}` };
  }
  let loaded: ReturnType<typeof loadConfigWithSig>;
  try {
    loaded = loadConfigWithSig(cwd);
  } catch (err) {
    return { id: 'config', status: 'fail', summary: `config load failed: ${oneLine((err as Error).message)}` };
  }
  const cfg = loaded.cfg;
  const meta = cfg.config_meta;
  const sources = meta?.sources ?? [];
  const warnings = (meta?.warnings ?? []).map(redactConfigWarning);
  const ignored = meta?.ignored_untrusted ?? [];
  const repoFile = path.join(resolveWorkspace(cwd).worktreeRoot, '.hufu', 'config.json');
  const repoState = fs.existsSync(repoFile) ? 'present' : 'absent';
  let status: DoctorStatus = 'ok';
  if (warnings.length || ignored.length) status = 'warn';
  const profile = meta?.active_profile || 'none';
  const summary = `loaded profile=${profile} target=${cfg.runner.target_host}; repo .hufu/config.json ${repoState}`;
  const detail = [
    sources.length ? `sources: ${sources.join(', ')}` : 'sources: defaults',
    warnings.length ? `warnings: ${warnings.join(', ')}` : '',
    ignored.length ? `ignored: ${ignored.join(', ')}` : '',
  ].filter(Boolean).join('\n');
  return detail ? { id: 'config', status, summary, detail } : { id: 'config', status, summary };
}

export function pathLookupCommand(platform: string = process.platform): string {
  return platform === 'win32' ? 'where.exe' : 'which';
}

function explicitPath(command: string): boolean {
  return path.isAbsolute(command) || command.includes('/') || command.includes('\\');
}

export function commandForExecutor(name: string, executors?: Record<string, ExecutorSpec>, sshHosts?: Record<string, SshHostSpec>, host?: string): string {
  const spec = effectiveExecutors(executors, sshHosts, host)[name];
  if (spec?.command) return spec.command;
  return PRESET_COMMANDS[name.toLowerCase()] ?? name;
}

/** Engine review pool: non-empty `workflow.review_executors`, otherwise `runner.review_executors`. */
export function engineReviewPool(cfg: HufuConfig): string[] {
  const workflow = cfg.workflow?.review_executors;
  if (workflow?.length) return [...workflow];
  return [...(cfg.runner.review_executors ?? [])];
}

function localExecutorNames(cfg: HufuConfig): string[] {
  const host = cfg.runner.target_host || 'local';
  const remote = host !== 'local' && Boolean(cfg.runner.ssh_hosts?.[host]);
  if (remote && cfg.runner.local_fallback !== true) return [];
  return [...new Set([...cfg.runner.coding_executors, ...engineReviewPool(cfg)])];
}

function reviewPoolLine(cfg: HufuConfig): string {
  const workflow = cfg.workflow?.review_executors ?? [];
  const runner = cfg.runner.review_executors ?? [];
  if (workflow.length && workflow.join('\0') !== runner.join('\0')) {
    return `review pool: workflow.review_executors (${workflow.join(', ')})`;
  }
  const pool = engineReviewPool(cfg);
  return `review pool: ${pool.join(', ') || 'none'}`;
}

interface ProbeHit {
  name: string;
  command: string;
  found: boolean;
  unsafe: boolean;
  einval: boolean;
  note: string;
}

export interface LocalLaunch {
  spawnable: boolean;
  einval: boolean;
  note: string;
}

const NODE_SCRIPT = /\.(?:mjs|cjs|js)$/i;
const WIN_EXE = /\.(?:exe|com)$/i;
const WIN_BATCH = /\.(?:cmd|bat)$/i;
const SHIM_DP0 = /"%dp0%\\([^"\r\n]+\.(?:cjs|mjs|js))"/i;
const SHIM_TILDE = /"%~dp0([^"\r\n]+\.(?:cjs|mjs|js))"/i;

function isUncPath(file: string): boolean {
  return /^(?:\\\\|\/\/)/.test(file);
}

function isFile(file: string): boolean {
  if (!file || isUncPath(file)) return false;
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/** npm `.cmd` shim entry, matching `local-runner` `resolveBin`. */
function unwrapNpmShim(cmdFile: string): string | null {
  try {
    const text = fs.readFileSync(cmdFile, 'utf8');
    const match = text.match(SHIM_DP0) ?? text.match(SHIM_TILDE);
    const rel = match?.[1];
    if (!rel) return null;
    const entry = path.resolve(path.dirname(cmdFile), rel.replace(/\\/g, path.sep));
    return isFile(entry) ? entry : null;
  } catch {
    return null;
  }
}

function launchOk(note: string): LocalLaunch {
  return { spawnable: true, einval: false, note };
}

function launchMissing(note: string): LocalLaunch {
  return { spawnable: false, einval: false, note };
}

function launchEinval(cmdFile: string): LocalLaunch {
  return { spawnable: false, einval: true, note: `not spawnable with shell:false (EINVAL): ${cmdFile}` };
}

function shimOrEinval(cmdFile: string): LocalLaunch {
  const entry = unwrapNpmShim(cmdFile);
  if (!entry) return launchEinval(cmdFile);
  return launchOk(`${process.execPath} ${entry}`);
}

/**
 * Mirror `local-runner` `resolveBin`.
 * On Windows a plain `.cmd`/`.bat` is not spawnable: `shell: false` returns EINVAL.
 * An npm shim is spawnable only when it unwraps to an existing `.js`/`.mjs`/`.cjs` entry.
 * `.exe` anywhere on PATH wins over a `.cmd` in an earlier directory.
 */
export function resolveLocalLaunch(command: string, platform: string, pathEnv = process.env.PATH, homeDir = os.homedir()): LocalLaunch {
  if (NODE_SCRIPT.test(command)) {
    return isFile(command) ? launchOk(`${process.execPath} ${command}`) : launchMissing(`explicit path missing: ${command}`);
  }
  if (platform !== 'win32') {
    if (explicitPath(command)) {
      return isFile(command) ? launchOk(command) : launchMissing(`explicit path missing: ${command}`);
    }
    return launchMissing(`${command} not on PATH`);
  }
  const dirs = (pathEnv ?? '').split(path.delimiter).filter(Boolean);
  if (WIN_EXE.test(command)) {
    if (explicitPath(command)) {
      return isFile(command) ? launchOk(command) : launchMissing(`explicit path missing: ${command}`);
    }
    const hit = dirs.map((dir) => path.join(dir, command)).find((file) => isFile(file));
    return hit ? launchOk(hit) : launchMissing(`${command} not on PATH`);
  }
  if (path.isAbsolute(command)) {
    if (isFile(command) && !WIN_BATCH.test(command)) return launchOk(command);
  } else if (!explicitPath(command)) {
    for (const dir of dirs) {
      const exe = path.join(dir, `${command}.exe`);
      if (isFile(exe)) return launchOk(exe);
    }
    if (command.toLowerCase() === 'claude') {
      const localExe = path.join(homeDir, '.local', 'bin', 'claude.exe');
      if (isFile(localExe)) return launchOk(localExe);
    }
  }
  const cmdFile = path.isAbsolute(command)
    ? (WIN_BATCH.test(command) && isFile(command) ? command : '')
    : (!explicitPath(command)
      ? dirs.flatMap((dir) => [path.join(dir, `${command}.cmd`), path.join(dir, `${command}.bat`)]).find((file) => isFile(file)) ?? ''
      : '');
  if (cmdFile) return shimOrEinval(cmdFile);
  // resolveBin unwraps only an absolute batch file, or `<name>.cmd` for a bare name.
  // A command that already ends in `.cmd`/`.bat` is spawned as that file and returns EINVAL.
  if (WIN_BATCH.test(command) && !path.isAbsolute(command)) {
    if (explicitPath(command)) {
      return isFile(command) ? launchEinval(command) : launchMissing(`explicit path missing: ${command}`);
    }
    const hit = dirs.map((dir) => path.join(dir, command)).find((file) => isFile(file));
    if (hit) return launchEinval(hit);
    if (isFile(command)) return launchEinval(command);
    return launchMissing(`${command} not on PATH`);
  }
  if (explicitPath(command)) {
    return isFile(command) ? launchOk(command) : launchMissing(`explicit path missing: ${command}`);
  }
  return launchMissing(`${command} not on PATH`);
}

function resolveExternalRunnerLaunch(command: string, platform: string, pathEnv = process.env.PATH): LocalLaunch {
  if (platform !== 'win32') {
    if (explicitPath(command)) {
      return isFile(command) ? launchOk(command) : launchMissing(`explicit path missing: ${command}`);
    }
    return launchMissing(`${command} not on PATH`);
  }
  const dirs = (pathEnv ?? '').split(path.delimiter).filter(Boolean);
  if (NODE_SCRIPT.test(command)) {
    const label = explicitPath(command) && !isFile(command) ? `explicit path missing: ${command}` : '';
    return label ? launchMissing(label) : { spawnable: false, einval: true, note: `external runner script not directly spawnable with shell:false (EFTYPE): ${command}` };
  }
  if (WIN_BATCH.test(command)) {
    if (explicitPath(command)) return isFile(command) ? launchEinval(command) : launchMissing(`explicit path missing: ${command}`);
    const hit = dirs.map((dir) => path.join(dir, command)).find((file) => isFile(file));
    return hit ? launchEinval(hit) : launchMissing(`${command} not on PATH`);
  }
  if (WIN_EXE.test(command)) {
    if (explicitPath(command)) return isFile(command) ? launchOk(command) : launchMissing(`explicit path missing: ${command}`);
    const hit = dirs.map((dir) => path.join(dir, command)).find((file) => isFile(file));
    return hit ? launchOk(hit) : launchMissing(`${command} not on PATH`);
  }
  if (explicitPath(command)) {
    return isFile(command) ? launchOk(command) : launchMissing(`explicit path missing: ${command}`);
  }
  for (const dir of dirs) {
    for (const ext of ['.exe', '.com']) {
      const exe = path.join(dir, `${command}${ext}`);
      if (isFile(exe)) return launchOk(exe);
    }
  }
  const batchHit = dirs.flatMap((dir) => [path.join(dir, `${command}.cmd`), path.join(dir, `${command}.bat`)]).find((file) => isFile(file));
  if (batchHit) return launchEinval(batchHit);
  return launchMissing(`${command} not on PATH`);
}

function probeCommand(name: string, command: string, exec: DoctorExec, platform: string, homeDir: string, externalRunner = false): ProbeHit {
  if (!command || command.startsWith('-') || /[\u0000-\u001F\u007F]/.test(command) || isUncPath(command)) {
    return { name, command, found: false, unsafe: true, einval: false, note: isUncPath(command) ? 'unsafe UNC path' : 'unsafe command token' };
  }
  if (platform === 'win32' || explicitPath(command) || NODE_SCRIPT.test(command)) {
    const launch = externalRunner
      ? resolveExternalRunnerLaunch(command, platform, process.env.PATH)
      : resolveLocalLaunch(command, platform, process.env.PATH, homeDir);
    return { name, command, found: launch.spawnable, unsafe: false, einval: launch.einval, note: launch.note };
  }
  const lookup = pathLookupCommand(platform);
  const res = exec(lookup, [command]);
  const found = res.ok && res.stdout.trim().length > 0;
  const first = oneLine(res.stdout.split(/\r?\n/).find((line) => line.trim()) ?? '');
  return {
    name,
    command,
    found,
    unsafe: false,
    einval: false,
    note: found ? (first || command) : `${command} not on PATH (${lookup})`,
  };
}

function executorCheck(cfg: HufuConfig, exec: DoctorExec, platform: string, homeDir: string): DoctorCheck {
  const names = localExecutorNames(cfg);
  const extra: Array<{ name: string; command: string }> = [];
  if (cfg.runner.command && cfg.runner.command !== 'builtin') {
    extra.push({ name: 'runner.command', command: cfg.runner.command });
  }
  if (!names.length && !extra.length) {
    const host = cfg.runner.target_host || 'local';
    return {
      id: 'executors',
      status: 'ok',
      summary: `remote target ${host}; local executor PATH not required`,
    };
  }
  const hits = [
    ...extra.map((item) => probeCommand(item.name, item.command, exec, platform, homeDir, true)),
    ...names.map((name) => probeCommand(name, commandForExecutor(name, cfg.runner.executors), exec, platform, homeDir, false)),
  ];
  let status: DoctorStatus = 'ok';
  for (const hit of hits) {
    if (hit.unsafe) status = 'fail';
    else if (!hit.found) status = raise(status, 'warn');
  }
  const missing = hits.filter((hit) => !hit.found && !hit.unsafe && !hit.einval).length;
  const blocked = hits.filter((hit) => hit.einval).length;
  const unsafe = hits.filter((hit) => hit.unsafe).length;
  const summary = status === 'ok'
    ? `${hits.length} local executor command(s) reachable`
    : [unsafe ? `${unsafe} unsafe` : '', missing ? `${missing} missing` : '', blocked ? `${blocked} not spawnable` : ''].filter(Boolean).join(', ');
  return {
    id: 'executors',
    status,
    summary,
    detail: [reviewPoolLine(cfg), ...hits.map((hit) => `${hit.name}: ${hit.note}`)].join('\n'),
  };
}

export function inspectSshTarget(target: string): { ok: true } | { ok: false; reason: string } {
  if (!target) return { ok: false, reason: 'empty target' };
  if (target.startsWith('-')) return { ok: false, reason: 'leading dash' };
  if (/[\s\u0000-\u001F\u007F]/.test(target)) return { ok: false, reason: 'whitespace or control character' };
  return { ok: true };
}

/** `repo_dir` is one `git -C` argument, so internal spaces are valid. Control characters are not. */
export function inspectRepoDir(repoDir: string): { ok: true } | { ok: false; reason: string } {
  if (!repoDir.trim()) return { ok: false, reason: 'empty repo_dir' };
  if (/[\u0000-\u001F\u007F]/.test(repoDir)) return { ok: false, reason: 'control character' };
  return { ok: true };
}

function sshHostLines(alias: string, spec: SshHostSpec): { status: DoctorStatus; line: string }[] {
  const target = spec.ssh_host?.trim() || alias;
  const lines: { status: DoctorStatus; line: string }[] = [];
  const inspected = inspectSshTarget(target);
  if (!inspected.ok) lines.push({ status: 'fail', line: `${alias}: unsafe ssh target (${inspected.reason})` });
  if (!spec.repo_dir?.trim()) lines.push({ status: 'warn', line: `${alias}: missing repo_dir` });
  else {
    const repo = inspectRepoDir(spec.repo_dir);
    if (!repo.ok) lines.push({ status: 'fail', line: `${alias}: unsafe repo_dir (${repo.reason})` });
  }
  for (const arg of spec.ssh_args ?? []) {
    if (/[\u0000-\u001F\u007F]/.test(arg)) {
      lines.push({ status: 'fail', line: `${alias}: control character in ssh_args` });
      break;
    }
  }
  if (!lines.length) lines.push({ status: 'ok', line: `${alias}: target syntax ok` });
  return lines;
}

const SSH_PROBE_OPTS = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5'];

/** Light live probe: one BatchMode round trip running `true`, with the option discipline of ssh-runner. */
export function sshProbeArgs(spec: SshHostSpec, target: string): string[] {
  return [...SSH_PROBE_OPTS, ...(spec.ssh_args ?? []), '--', target, 'true'];
}

/** Syntax and required fields always; online, each sound host additionally gets one live probe. */
function sshCheck(cfg: HufuConfig, exec: DoctorExec, offline: boolean): DoctorCheck {
  const hosts = cfg.runner.ssh_hosts ?? {};
  const aliases = Object.keys(hosts).sort();
  const host = cfg.runner.target_host || 'local';
  const lines: { status: DoctorStatus; line: string }[] = [];
  if (host !== 'local' && !hosts[host]) {
    lines.push({ status: 'warn', line: `target_host ${oneLine(host)} is not a configured ssh host` });
  }
  const targets = new Map<string, string>();
  const probes = new Map<string, { alias: string; spec: SshHostSpec }>();
  for (const alias of aliases) {
    const spec = hosts[alias] ?? {};
    const target = spec.ssh_host?.trim() || alias, repoDir = spec.repo_dir?.trim();
    const probeable = repoDir ? inspectSshTarget(target).ok && inspectRepoDir(repoDir).ok : false;
    // Online, a sound host reports its live result instead of the syntax placeholder.
    lines.push(...sshHostLines(alias, spec).filter((line) => offline || !probeable || !line.line.endsWith('target syntax ok')));
    if (probeable && !probes.has(target)) probes.set(target, { alias, spec });
    if (repoDir && inspectSshTarget(target).ok && inspectRepoDir(repoDir).ok) {
      const key = JSON.stringify([target, repoDir.replace(/\/+$/, '')]);
      const first = targets.get(key);
      if (first) lines.push({ status: 'warn', line: `${first} and ${alias} share a host and repo_dir. Consolidate the aliases to avoid duplicate worktree disk usage.` });
      else targets.set(key, alias);
    }
  }
  if (!offline) {
    for (const [target, { alias, spec }] of probes) {
      const res = exec('ssh', sshProbeArgs(spec, target));
      lines.push(res.ok
        ? { status: 'ok', line: `${alias}: reachable` }
        : { status: 'warn', line: `${alias}: ssh probe failed (${oneLine(res.stderr || res.stdout) || 'ssh client unavailable'})` });
    }
  }
  if (!lines.length) {
    return { id: 'ssh', status: 'ok', summary: 'no ssh_hosts configured' };
  }
  let status: DoctorStatus = 'ok';
  for (const line of lines) status = raise(status, line.status);
  const checked = aliases.length, probed = offline ? 0 : probes.size;
  const summary = status === 'ok'
    ? `${checked} ssh host(s) ${probed ? 'probed' : 'syntax-checked'}`
    : `${checked} ssh host(s); ${lines.filter((line) => line.status === 'fail').length} fail, ${lines.filter((line) => line.status === 'warn').length} warn`;
  return { id: 'ssh', status, summary, detail: lines.map((line) => line.line).join('\n') };
}

function telemetryCheck(cfg: HufuConfig, exec: DoctorExec, offline: boolean): DoctorCheck {
  if (!offline && cfg.telemetry?.command === 'builtin') {
    for (const probe of remoteQuotaSnapshotProbes(cfg)) {
      if (quotaPermissionDenied(exec('ssh', probe.args))) return {
        id: 'telemetry', status: 'warn', summary: 'quota snapshot permission denied',
        detail: 'error_code=permission_denied; grant the SSH user read access to quota_snapshot_path or choose a readable snapshot file.',
      };
    }
  }
  const names = [...new Set([...cfg.runner.coding_executors, ...engineReviewPool(cfg)])];
  const execs = effectiveExecutors(cfg.runner.executors, cfg.runner.ssh_hosts, cfg.runner.target_host);
  const missing = names.filter((name) => !execs[name]?.telemetry_pool);
  if (missing.length) return { id: 'telemetry', status: 'warn', summary: 'active executors missing telemetry_pool', detail: `Configure executors[name].telemetry_pool for ${missing.join(', ')}.` };
  const mapped = names.map((name) => `${name}=${execs[name]?.telemetry_pool ?? ''}`).filter((item) => !item.endsWith('=')).join(', ');
  return { id: 'telemetry', status: 'ok', summary: 'active executors have telemetry pools', ...(mapped ? { detail: mapped } : {}) };
}

function trackerAuthCheck(cfg: HufuConfig, cwd: string, exec: DoctorExec, offline: boolean): DoctorCheck | null {
  const configured = cfg.tracker.kind;
  if ((!cfg.workflow?.auto_publish_mr && !cfg.workflow?.auto_merge) || configured === 'local') return null;
  const remote = exec('git', ['-C', cwd, 'remote', 'get-url', 'origin']);
  const origin = parseOriginTracker(remote.ok ? remote.stdout : '');
  const kind = configured === 'auto' ? origin.kind : configured;
  if (kind === 'local') return null;
  const tool = kind === 'github' ? 'gh' : 'glab', publicHost = `${kind}.com`;
  const host = origin.host && (origin.kind === kind || (origin.kind === 'local' && !/^(?:www\.|ssh\.)?(github|gitlab)\.com$/i.test(origin.host)))
    ? origin.host.replace(/^(?:www\.|ssh\.)(github\.com)$|^www\.(gitlab\.com)$/i, '$1$2') : publicHost;
  const cli = cfg.tracker.cli && !['auto', 'git'].includes(cfg.tracker.cli) ? cfg.tracker.cli : tool;
  const permissions = `auto_publish_mr requires git push permission on the execution host and ${tool} login on the controller.`;
  if (offline) return { id: 'tracker_auth', status: 'ok', summary: `${tool} auth probe skipped (offline)`, detail: permissions };
  const result = exec(cli, ['auth', 'status', '--hostname', host]);
  if (result.ok) return { id: 'tracker_auth', status: 'ok', summary: `${tool} auth status passed`, detail: permissions };
  return {
    id: 'tracker_auth', status: 'warn', summary: `${tool} login unavailable for the tracker`,
    detail: `Install ${tool} if needed and run \`${tool} auth login --hostname ${host === publicHost ? host : '<tracker-host>'}\` on the controller. ${permissions}`,
  };
}

function normForCompare(p: string): string {
  const abs = path.resolve(p);
  let real = abs;
  try { real = fs.realpathSync(abs); } catch { /* dest may not exist yet */ }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

const BYPASS_FLAG = '--dangerously-bypass-approvals-and-sandbox';

/**
 * Reviewers must stay read-only. A jailbreak flag in the arguments a review runs with fails closed; a
 * POSIX-only sandbox flag on a reviewer that can run on Windows only warns (it dies with ACL Error 5 there).
 */
export function reviewArgsCheck(cfg: HufuConfig, platform: string): DoctorCheck | null {
  const pool = engineReviewPool(cfg), bypass: string[] = [], posix: string[] = [];
  const locallyRun = (cfg.runner.target_host || 'local') === 'local' || cfg.runner.local_fallback === true;
  const scan = (label: string, spec: ExecutorSpec | undefined, local: boolean): void => {
    // The runners' rule: a review runs on review_args, or on the plain args when review_args is not set.
    const args = Array.isArray(spec?.review_args) ? spec.review_args : (spec?.args ?? []);
    if (args.includes(BYPASS_FLAG)) bypass.push(label);
    if (local && platform === 'win32' && args.some((arg) => arg === '--sandbox' || arg.startsWith('--sandbox='))) posix.push(label);
  };
  for (const name of pool) scan(name, cfg.runner.executors?.[name], locallyRun);
  for (const [alias, host] of Object.entries(cfg.runner.ssh_hosts ?? {})) {
    for (const name of pool) scan(`${name} (ssh_hosts.${alias})`, host.executors?.[name], false);
  }
  if (!bypass.length && !posix.length) return null;
  return {
    id: 'review_args',
    status: bypass.length ? 'fail' : 'warn',
    summary: bypass.length
      ? `${bypass.length} reviewer executor(s) disable the review sandbox${posix.length ? ` · ${posix.length} POSIX sandbox warning(s)` : ''}`
      : `${posix.length} reviewer executor(s) carry a POSIX-only sandbox flag on Windows`,
    detail: [
      ...bypass.map((label) => `${label}: review arguments carry ${BYPASS_FLAG}; reviewers must stay read-only — use --sandbox read-only on POSIX hosts, or review_diff_mode: "inline" with read-only tools`),
      ...posix.map((label) => `${label}: --sandbox read-only is POSIX-only and fails on Windows; run this reviewer on an SSH host or use review_diff_mode: "inline"`),
    ].join('\n'),
  };
}

const WRAPPER_RE = /\.(?:mjs|cjs|js|sh|py|ps1)$/i, PROBE_SCRIPT_RE = /\.(?:py|sh|ps1)$/i;
const BUILTIN_FAMILIES = new Set(['claude', 'openai', 'gemini', 'grok', 'pi']);

/** Generic migration hints for retired setups. Advice only, worded with public paths and preset ids. */
export function migrationCheck(cfg: HufuConfig): DoctorCheck | null {
  const hints: string[] = [];
  const wrappers = (specs: Record<string, ExecutorSpec> | undefined, where: string): void => {
    for (const [name, spec] of Object.entries(specs ?? {})) {
      const base = path.basename(spec.command.trim());
      const builtin = [name, spec.family ?? ''].some((label) => BUILTIN_FAMILIES.has(normalizeFamilyName(label)));
      if (WRAPPER_RE.test(base) && builtin) {
        hints.push(`executors.${name}${where}: wrapper script ${base} around a built-in CLI family; set command to the preset id and move flags into args / review_args`);
      }
    }
  };
  wrappers(cfg.runner.executors, '');
  for (const [alias, host] of Object.entries(cfg.runner.ssh_hosts ?? {})) wrappers(host.executors, ` (ssh_hosts.${alias})`);
  const tel = cfg.telemetry;
  if (tel?.command && tel.mode !== 'off') {
    const script = [tel.command, ...tel.args].find((part) => PROBE_SCRIPT_RE.test(part.split(/[\\/]/).pop() ?? ''));
    if (script) {
      // Name the replacement, not just the removal: "drop the probe" reads as "lose the quota source".
      hints.push(`telemetry.command: external quota probe ${path.basename(script)}; switch to the built-in collector instead of removing the quota source: set telemetry.command to "builtin" — it reads orca account list --json locally and per ssh_hosts.<host>.orca_command / quota_snapshot_path`);
    }
  }
  return hints.length ? { id: 'migration', status: 'warn', summary: `${hints.length} retired setup(s) to migrate`, detail: hints.join('\n') } : null;
}

function sha256File(filePath: string): string | null {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

export function checkPluginParity(root: string, dest: string): DoctorCheck {
  if (normForCompare(dest) === normForCompare(root)) {
    return { id: 'plugin', status: 'warn', summary: `refusing to treat the source repository as the plugin dir: ${dest}` };
  }
  const missingSrc = PLUGIN_FILES.filter((rel) => !fs.existsSync(path.join(root, rel)));
  if (missingSrc.length) {
    return {
      id: 'plugin',
      status: 'warn',
      summary: `plugin sources missing (${missingSrc.length}/${PLUGIN_FILES.length}); run npm run build`,
      detail: missingSrc.join('\n'),
    };
  }
  if (!fs.existsSync(dest)) {
    return { id: 'plugin', status: 'warn', summary: `plugin directory is not installed: ${dest}` };
  }
  let stat: fs.Stats;
  try { stat = fs.statSync(dest); } catch (err) {
    return { id: 'plugin', status: 'warn', summary: `plugin directory is not readable: ${oneLine((err as Error).message)}` };
  }
  if (!stat.isDirectory()) {
    return { id: 'plugin', status: 'warn', summary: `plugin path is not a directory: ${dest}` };
  }
  const drifted: string[] = [];
  for (const rel of PLUGIN_FILES) {
    const src = sha256File(path.join(root, rel));
    const dst = sha256File(path.join(dest, rel));
    if (!src || !dst || src !== dst) drifted.push(rel);
  }
  if (drifted.length) {
    return {
      id: 'plugin',
      status: 'warn',
      summary: `plugin drift at ${dest} (${drifted.length}/${PLUGIN_FILES.length} differ)`,
      detail: drifted.join('\n'),
    };
  }
  return { id: 'plugin', status: 'ok', summary: `plugin matches ${dest} (${PLUGIN_FILES.length}/${PLUGIN_FILES.length})` };
}

function defaultPluginDir(env: NodeJS.ProcessEnv, override?: string): string {
  const raw = override?.trim() || env.HUFU_PLUGIN_DIR?.trim();
  if (raw) return path.resolve(raw);
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'hufu-agy');
}

function applyEnv(env: Record<string, string | undefined> | undefined): Map<string, string | undefined> | null {
  if (!env) return null;
  const prev = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    prev.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return prev;
}

function restoreEnv(prev: Map<string, string | undefined> | null): void {
  if (!prev) return;
  for (const [key, value] of prev) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** Runs one check; a thrown error becomes a `fail` row instead of aborting the report. */
function safeCheck(id: DoctorCheck['id'], fn: () => DoctorCheck | null): DoctorCheck | null {
  try {
    return fn();
  } catch (err) {
    return { id, status: 'fail', summary: oneLine((err as Error).message) || `${id} check failed` };
  }
}

export function runDoctor(opts: DoctorOptions, platform = process.platform): DoctorReport {
  const prev = applyEnv(opts.env);
  try {
    const cwd = path.resolve(opts.cwd);
    const exec = opts.exec ?? createDoctorExec();
    const homeDir = opts.homeDir ?? os.homedir();
    const checks: DoctorCheck[] = [];
    // Conditional checks (telemetry, review_args, migration, tracker_auth) only appear when they have something to say.
    const add = (id: DoctorCheck['id'], fn: () => DoctorCheck | null): void => {
      const hit = safeCheck(id, fn);
      if (hit) checks.push(hit);
    };
    add('node', () => nodeCheck());
    add('git', () => gitCheck(exec));
    let cfg: HufuConfig | null = null;
    if (!fs.existsSync(cwd)) {
      checks.push({ id: 'config', status: 'fail', summary: `cwd does not exist: ${cwd}` });
    } else {
      try {
        cfg = loadConfigWithSig(cwd).cfg;
        checks.push(configCheck(cwd));
      } catch (err) {
        checks.push({ id: 'config', status: 'fail', summary: `config load failed: ${oneLine((err as Error).message)}` });
      }
    }
    if (!cfg) {
      const why = fs.existsSync(cwd) ? 'config did not load' : 'cwd does not exist';
      checks.push(
        { id: 'executors', status: 'fail', summary: `skipped because ${why}` },
        { id: 'ssh', status: 'fail', summary: `skipped because ${why}` },
      );
    } else {
      const loaded = cfg;
      add('executors', () => executorCheck(loaded, exec, platform, homeDir));
      add('ssh', () => sshCheck(loaded, exec, opts.offline === true));
      add('telemetry', () => (loaded.telemetry && loaded.telemetry.mode !== 'off' ? telemetryCheck(loaded, exec, opts.offline === true) : null));
      add('review_args', () => reviewArgsCheck(loaded, platform));
      add('migration', () => migrationCheck(loaded));
      add('tracker_auth', () => trackerAuthCheck(loaded, cwd, exec, opts.offline === true));
    }
    const pluginDir = defaultPluginDir(process.env, opts.pluginDir);
    add('plugin', () => {
      const installed = installedPluginRoot();
      return installed ? checkInstalledPlugin(installed) : checkPluginParity(repoRoot(), pluginDir);
    });
    return {
      ok: checks.every((check) => check.status !== 'fail'),
      cwd,
      offline: opts.offline === true,
      checks,
    };
  } finally {
    restoreEnv(prev);
  }
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = [
    'hufu doctor',
    `cwd: ${report.cwd}`,
    `offline: ${report.offline ? 'yes' : 'no'}`,
    '',
  ];
  for (const check of report.checks) {
    lines.push(`[${check.status}] ${check.id.padEnd(10, ' ')} ${check.summary}`);
    if (check.detail) {
      for (const line of check.detail.split('\n')) lines.push(`             ${line}`);
    }
  }
  const fails = report.checks.filter((check) => check.status === 'fail').length;
  const warns = report.checks.filter((check) => check.status === 'warn').length;
  lines.push('', `${fails} fail, ${warns} warn`);
  return lines.join('\n');
}

/**
 * The whole doctor CLI with no import-time side effect: `src/hooks.ts` forwards `hooks.mjs doctor`
 * here. Returns the exit code and leaves printing to the injected sinks, so tests never touch stdout.
 */
export function runDoctorCli(argv: readonly string[] = process.argv.slice(2), log: (line: string) => void = console.log, err: (line: string) => void = console.error): number {
  let args: DoctorArgs;
  try {
    args = parseDoctorArgs(argv);
  } catch (error) {
    err((error as Error).message);
    return 2;
  }
  const report = runDoctor({ cwd: args.cwd, offline: args.offline });
  log(args.json ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
  return report.ok ? 0 : 1;
}

/**
 * True only for `node scripts/doctor.ts …`. A bundle such as dist/hooks.mjs inlines this module, so
 * argv[1] and import.meta.url both name the bundle; the raw-source extension is what keeps them apart.
 */
function invokedDirectly(): boolean {
  const invoked = process.argv[1] ? path.resolve(process.argv[1]) : '';
  const self = path.resolve(fileURLToPath(import.meta.url));
  const same = Boolean(invoked) && (process.platform === 'win32' ? invoked.toLowerCase() === self.toLowerCase() : invoked === self);
  return same && self.endsWith('.ts');
}

if (invokedDirectly()) process.exitCode = runDoctorCli();
