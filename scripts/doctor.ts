import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_FILES } from './install-plugin.ts';
import { loadConfigWithSig, type ExecutorSpec, type HufuConfig, type SshHostSpec } from '../src/types.ts';
import { resolveWorkspace } from '../src/workspace.ts';

export type DoctorStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  id: 'node' | 'git' | 'config' | 'executors' | 'ssh' | 'plugin';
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

function textOf(value: string | Buffer | null | undefined): string {
  if (typeof value === 'string') return value;
  if (value) return value.toString('utf8');
  return '';
}

function oneLine(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
}

function raise(current: DoctorStatus, next: DoctorStatus): DoctorStatus {
  if (next === 'fail' || current === 'fail') return 'fail';
  if (next === 'warn' || current === 'warn') return 'warn';
  return 'ok';
}

export function createDoctorExec(spawn: DoctorSpawn = spawnSync as unknown as DoctorSpawn): DoctorExec {
  return (cmd, args) => {
    try {
      const res = spawn(cmd, args, DOCTOR_SPAWN_OPTS);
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
  const warnings = meta?.warnings ?? [];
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

export function commandForExecutor(name: string, executors?: Record<string, ExecutorSpec>): string {
  const spec = executors?.[name];
  if (spec?.command) return spec.command;
  return PRESET_COMMANDS[name.toLowerCase()] ?? name;
}

function localExecutorNames(cfg: HufuConfig): string[] {
  const host = cfg.runner.target_host || 'local';
  const remote = host !== 'local' && Boolean(cfg.runner.ssh_hosts?.[host]);
  if (remote && cfg.runner.local_fallback !== true) return [];
  return [...new Set([...cfg.runner.coding_executors, ...cfg.runner.review_executors])];
}

interface ProbeHit {
  name: string;
  command: string;
  found: boolean;
  unsafe: boolean;
  note: string;
}

function probeCommand(name: string, command: string, exec: DoctorExec, platform: string): ProbeHit {
  if (!command || command.startsWith('-') || /[\u0000-\u001F\u007F]/.test(command)) {
    return { name, command, found: false, unsafe: true, note: 'unsafe command token' };
  }
  if (explicitPath(command)) {
    let found = false;
    try { found = fs.statSync(command).isFile(); } catch { found = false; }
    return { name, command, found, unsafe: false, note: found ? command : `explicit path missing: ${command}` };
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
    note: found ? (first || command) : `${command} not on PATH (${lookup})`,
  };
}

function executorCheck(cfg: HufuConfig, exec: DoctorExec, platform: string): DoctorCheck {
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
    ...extra.map((item) => probeCommand(item.name, item.command, exec, platform)),
    ...names.map((name) => probeCommand(name, commandForExecutor(name, cfg.runner.executors), exec, platform)),
  ];
  let status: DoctorStatus = 'ok';
  for (const hit of hits) {
    if (hit.unsafe) status = 'fail';
    else if (!hit.found) status = raise(status, 'warn');
  }
  const missing = hits.filter((hit) => !hit.found && !hit.unsafe).length;
  const unsafe = hits.filter((hit) => hit.unsafe).length;
  const summary = status === 'ok'
    ? `${hits.length} local executor command(s) reachable`
    : [unsafe ? `${unsafe} unsafe` : '', missing ? `${missing} missing` : ''].filter(Boolean).join(', ');
  return {
    id: 'executors',
    status,
    summary,
    detail: hits.map((hit) => `${hit.name}: ${hit.note}`).join('\n'),
  };
}

export function inspectSshTarget(target: string): { ok: true } | { ok: false; reason: string } {
  if (!target) return { ok: false, reason: 'empty target' };
  if (target.startsWith('-')) return { ok: false, reason: 'leading dash' };
  if (/[\s\u0000-\u001F\u007F]/.test(target)) return { ok: false, reason: 'whitespace or control character' };
  return { ok: true };
}

function sshHostLines(alias: string, spec: SshHostSpec): { status: DoctorStatus; line: string }[] {
  const target = spec.ssh_host?.trim() || alias;
  const lines: { status: DoctorStatus; line: string }[] = [];
  const inspected = inspectSshTarget(target);
  if (!inspected.ok) lines.push({ status: 'fail', line: `${alias}: unsafe ssh target (${inspected.reason})` });
  if (!spec.repo_dir?.trim()) lines.push({ status: 'warn', line: `${alias}: missing repo_dir` });
  else {
    const repo = inspectSshTarget(spec.repo_dir);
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

/** Syntax and required fields only. No spawn handle is accepted, so this cannot open SSH. */
function sshCheck(cfg: HufuConfig): DoctorCheck {
  const hosts = cfg.runner.ssh_hosts ?? {};
  const aliases = Object.keys(hosts).sort();
  const host = cfg.runner.target_host || 'local';
  const lines: { status: DoctorStatus; line: string }[] = [];
  if (host !== 'local' && !hosts[host]) {
    lines.push({ status: 'warn', line: `target_host ${oneLine(host)} is not a configured ssh host` });
  }
  for (const alias of aliases) {
    const spec = hosts[alias] ?? {};
    lines.push(...sshHostLines(alias, spec));
  }
  if (!lines.length) {
    return { id: 'ssh', status: 'ok', summary: 'no ssh_hosts configured' };
  }
  let status: DoctorStatus = 'ok';
  for (const line of lines) status = raise(status, line.status);
  const checked = aliases.length;
  const summary = status === 'ok'
    ? `${checked} ssh host(s) syntax-checked`
    : `${checked} ssh host(s); ${lines.filter((line) => line.status === 'fail').length} fail, ${lines.filter((line) => line.status === 'warn').length} warn`;
  return { id: 'ssh', status, summary, detail: lines.map((line) => line.line).join('\n') };
}

function normForCompare(p: string): string {
  const abs = path.resolve(p);
  let real = abs;
  try { real = fs.realpathSync(abs); } catch { /* dest may not exist yet */ }
  return process.platform === 'win32' ? real.toLowerCase() : real;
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

function safeCheck(id: DoctorCheck['id'], fn: () => DoctorCheck): DoctorCheck {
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
    const checks: DoctorCheck[] = [
      safeCheck('node', () => nodeCheck()),
      safeCheck('git', () => gitCheck(exec)),
    ];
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
      checks.push(
        safeCheck('executors', () => executorCheck(loaded, exec, platform)),
        safeCheck('ssh', () => sshCheck(loaded)),
      );
    }
    const pluginDir = defaultPluginDir(process.env, opts.pluginDir);
    checks.push(safeCheck('plugin', () => checkPluginParity(repoRoot(), pluginDir)));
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

export function main(argv: readonly string[] = process.argv.slice(2), log: (line: string) => void = console.log, err: (line: string) => void = console.error): number {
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

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : '';
const self = fileURLToPath(import.meta.url);
const isMain = Boolean(invoked) && (process.platform === 'win32' ? invoked.toLowerCase() === self.toLowerCase() : invoked === self);
if (isMain) process.exitCode = main();
