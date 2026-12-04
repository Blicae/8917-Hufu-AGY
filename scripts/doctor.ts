import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_FILES, retiredPluginFiles } from './install-plugin.ts';
import { explicitPath, isUncPath, NODE_SCRIPT, parseConfigObject, resolveLocalLaunch, userConfigPath } from '../src/init-scaffold.ts';
import { detectMcpDrift, mcpDriftReloadText } from '../src/mcp-drift.ts';
import { remoteQuotaSnapshotProbes } from '../src/orca-telemetry.ts';
import { effectiveExecutors, loadConfigWithSig, normalizeFamilyName, type ExecutorSpec, type HufuConfig, type SshHostSpec } from '../src/types.ts';
import { RELEASE_TAG_BASE, isRemoteNewer, readUpdateCache, resolveUpdateCachePath } from '../src/update-check.ts';
import { parseOriginTracker, resolveWorkspace } from '../src/workspace.ts';

export { resolveLocalLaunch };

export type DoctorStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  id: 'node' | 'git' | 'config' | 'executors' | 'ssh' | 'telemetry' | 'tracker_auth' | 'review_args' | 'migration' | 'plugin' | 'mcp_drift' | 'update_available';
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
  mcpStateFile?: string;
}

export interface DoctorOptions {
  cwd: string;
  offline?: boolean;
  pluginDir?: string;
  mcpStateFile?: string;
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

const retiredPluginDetails = (dir: string): string[] => retiredPluginFiles(dir).map((rel) => `retired file present: ${rel}`);

/** Running from the installed plugin itself: report its own completeness, never source drift. */
export function checkInstalledPlugin(dir: string): DoctorCheck {
  const missing = PLUGIN_FILES.filter((rel) => !fs.existsSync(path.join(dir, rel)));
  const retired = retiredPluginDetails(dir);
  if (missing.length || retired.length) {
    return {
      id: 'plugin',
      status: 'warn',
      summary: missing.length ? `installed plugin incomplete at ${dir} (${PLUGIN_FILES.length - missing.length}/${PLUGIN_FILES.length} present)` : `retired files remain in installed plugin at ${dir}`,
      detail: [...missing, ...retired].join('\n'),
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
  let mcpStateFile: string | undefined;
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
    if (arg === '--mcp-state' && argv[i + 1] && !argv[i + 1]!.startsWith('--')) {
      mcpStateFile = path.resolve(argv[++i]!);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}\nUsage: node scripts/doctor.ts [--json] [--cwd <path>] [--offline] [--mcp-state <json>]`);
  }
  return { json, offline, cwd: path.resolve(cwd), ...(mcpStateFile ? { mcpStateFile } : {}) };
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

function configCheck(cwd: string, cfg: HufuConfig): DoctorCheck {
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

function probeCommand(name: string, command: string, exec: DoctorExec, platform: string, homeDir: string, externalRunner = false): ProbeHit {
  if (!command || command.startsWith('-') || /[\u0000-\u001F\u007F]/.test(command) || isUncPath(command)) {
    return { name, command, found: false, unsafe: true, einval: false, note: isUncPath(command) ? 'unsafe UNC path' : 'unsafe command token' };
  }
  if (platform === 'win32' || explicitPath(command) || NODE_SCRIPT.test(command)) {
    const launch = resolveLocalLaunch(command, platform, process.env.PATH, homeDir, externalRunner);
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
const quoteSh = (value: string): string => `'${value.replaceAll("'", "'\"'\"'")}'`;

/** One read-only round trip; the quota probe tests permissions without reading the snapshot. */
export function sshProbeArgs(spec: SshHostSpec, target: string, snapshot?: string): string[] {
  const remotePath = spec.env?.PATH;
  const probe = [
    ...(remotePath ? [`export PATH=${quoteSh(remotePath)}`] : []),
    'printf "node=%s\\n" "$(node --version 2>/dev/null)"',
    'printf "user=%s\\n" "$(id -un)"',
    'loginctl show-user "$(id -u)" --property=Linger 2>/dev/null || true',
  ];
  if (snapshot) {
    const quoted = quoteSh(snapshot);
    probe.push(`if [ -f ${quoted} ] && [ -r ${quoted} ]; then echo quota=readable; else echo quota=unreadable; fi`);
  }
  return [...SSH_PROBE_OPTS, ...(spec.ssh_args ?? []), '--', target, probe.join('; ')];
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
  const probes = new Map<string, { alias: string; target: string; spec: SshHostSpec; snapshot?: string }>();
  const snapshots = new Map(remoteQuotaSnapshotProbes(cfg).map(({ host, args }) => [host, args.at(-1)?.slice('cat -- '.length)]));
  for (const alias of aliases) {
    const spec = hosts[alias] ?? {};
    const target = spec.ssh_host?.trim() || alias, repoDir = spec.repo_dir?.trim();
    const syntax = sshHostLines(alias, spec);
    const probeable = syntax.every((hit) => hit.status === 'ok');
    const snapshot = snapshots.get(alias);
    // Online, a sound host reports its live result instead of the syntax placeholder.
    if (offline || !probeable) lines.push(...syntax);
    if (spec.quota_snapshot_path && !snapshot) lines.push({ status: 'warn', line: `${alias}: quota_snapshot_path must be an absolute Linux path using letters, digits, ".", "_", "-", and "/", with no ".."` });
    if (probeable) {
      const key = JSON.stringify([target, spec.ssh_args ?? [], snapshot, spec.env?.PATH]);
      if (!probes.has(key)) probes.set(key, { alias, target, spec, snapshot });
    }
    if (repoDir && inspectSshTarget(target).ok && inspectRepoDir(repoDir).ok) {
      const key = JSON.stringify([target, repoDir.replace(/\/+$/, '')]);
      const first = targets.get(key);
      if (first) lines.push({ status: 'warn', line: `${first} and ${alias} share a host and repo_dir. Consolidate the aliases to avoid duplicate worktree disk usage.` });
      else targets.set(key, alias);
    }
  }
  if (!offline) {
    for (const { alias, target, spec, snapshot } of probes.values()) {
      const res = exec('ssh', sshProbeArgs(spec, target, snapshot));
      if (!res.ok) {
        lines.push({ status: 'warn', line: `${alias}: ssh probe failed (${oneLine(res.stderr || res.stdout) || 'ssh client unavailable'})` });
        continue;
      }
      const fields = res.stdout.split(/\r?\n/);
      const node = fields.find((line) => /^node=v\d+\.\d+\.\d+$/.test(line))?.slice(5);
      lines.push(node && Number(node.slice(1).split('.')[0]) >= 20
        ? { status: 'ok', line: `${alias}: reachable, Node ${node}` }
        : { status: 'fail', line: `${alias}: Node ${node ?? 'unavailable'}; install Node >= 20 on the SSH host and expose it on the non-login PATH` });
      const user = fields.find((line) => /^user=[a-z_][a-z0-9_.-]*\$?$/i.test(line))?.slice(5) ?? '<user>';
      if (fields.includes('Linger=no')) lines.push({ status: 'warn', line: `${alias}: Linger=no; on the SSH host run sudo loginctl enable-linger ${user}` });
      if (snapshot && fields.includes('quota=unreadable')) lines.push({
        status: 'warn',
        line: `${alias}: quota_snapshot_path is missing or unreadable (EACCES). Check the file, then have its owner grant a dedicated group read access (chgrp <quota-group> <snapshot>, chmod 0640 <snapshot>), add ${user} to that group, and allow directory traversal for the group only where needed.`,
      });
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

const BUILTIN_TELEMETRY_POOLS = new Set(['claude', 'codex', 'gemini', 'grok', 'kimi', 'zcode', 'mcode']);

function telemetryCheck(cfg: HufuConfig): DoctorCheck | null {
  const hasTopLevel = (() => {
    try { return Object.hasOwn(parseConfigObject(fs.readFileSync(userConfigPath(), 'utf8')), 'telemetry'); }
    catch { return false; }
  })();
  const setup = !hasTopLevel || !cfg.telemetry
    ? 'Set top-level telemetry to {"command":"builtin"} in the user config (~/.hufu/config.json or HUFU_USER_CONFIG), or preview with hooks.mjs init.'
    : '';
  if (cfg.telemetry?.mode === 'off' && !setup) return null;
  const names = [...new Set([...cfg.runner.coding_executors, ...engineReviewPool(cfg)])];
  const execs = effectiveExecutors(cfg.runner.executors, cfg.runner.ssh_hosts, cfg.runner.target_host);
  const builtin = cfg.telemetry?.command === 'builtin';
  const poolFor = (name: string): string | undefined => execs[name]?.telemetry_pool ?? (builtin && BUILTIN_TELEMETRY_POOLS.has(name) ? name : undefined);
  const missing = cfg.telemetry && cfg.telemetry.mode !== 'off' ? names.filter((name) => !poolFor(name)) : [];
  if (setup) return { id: 'telemetry', status: 'warn', summary: 'top-level telemetry missing or incomplete', detail: [setup, missing.length ? `Configure executors[name].telemetry_pool for ${missing.join(', ')}.` : ''].filter(Boolean).join('\n') };
  if (missing.length) return { id: 'telemetry', status: 'warn', summary: 'active executors missing telemetry_pool', detail: `Configure executors[name].telemetry_pool for ${missing.join(', ')}.` };
  const mapped = names.map((name) => `${name}=${poolFor(name) ?? ''}`).filter((item) => !item.endsWith('=')).join(', ');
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
  const retired = retiredPluginDetails(dest);
  if (drifted.length || retired.length) {
    return {
      id: 'plugin',
      status: 'warn',
      summary: drifted.length ? `plugin drift at ${dest} (${drifted.length}/${PLUGIN_FILES.length} differ)` : `retired files remain in installed plugin at ${dest}`,
      detail: [...drifted, ...retired].join('\n'),
    };
  }
  return { id: 'plugin', status: 'ok', summary: `plugin matches ${dest} (${PLUGIN_FILES.length}/${PLUGIN_FILES.length})` };
}

function defaultPluginDir(env: NodeJS.ProcessEnv, override?: string): string {
  const raw = override?.trim() || env.HUFU_PLUGIN_DIR?.trim();
  if (raw) return path.resolve(raw);
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'hufu-agy');
}

function mcpDriftCheck(dir: string, stateFile?: string): DoctorCheck {
  let running: string | undefined;
  let mtimeChanged = false;
  if (stateFile) {
    try {
      const evidence = parseConfigObject(fs.readFileSync(stateFile, 'utf8'));
      if (typeof evidence.running_version !== 'string' || !/^\d+\.\d+\.\d+$/.test(evidence.running_version)
        || typeof evidence.mtime_changed !== 'boolean') throw new Error();
      running = evidence.running_version;
      mtimeChanged = evidence.mtime_changed;
    } catch {
      return { id: 'mcp_drift', status: 'warn', summary: 'invalid MCP state evidence', detail: 'Save only the fresh hufu_board_summary structuredContent.mcp_drift object as JSON and pass --mcp-state <file>.' };
    }
  }
  const info = detectMcpDrift({
    manifest_path: path.join(dir, 'plugin.json'),
    baseline_mtime_ms: null,
    running_version: running,
  });
  if (running && (info.stale || mtimeChanged)) {
    return { id: 'mcp_drift', status: 'warn', summary: 'MCP disk/memory drift detected', detail: mcpDriftReloadText(info) };
  }
  if (running && info.disk_version) return { id: 'mcp_drift', status: 'ok', summary: `MCP state matches installed manifest (${running})` };
  const detail = 'Call hufu_board_summary and pass its fresh structuredContent.mcp_drift object via --mcp-state <file>.';
  return { id: 'mcp_drift', status: 'warn', summary: info.stale ? 'installed manifest differs from the doctor build; live MCP state unverified' : 'live MCP disk/memory match unverified', detail };
}

function manifestVersion(file: string): string | null {
  try {
    const v = (JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown }).version;
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  } catch { return null; }
}

/** 只读建议项：只读本机缓存与磁盘清单，绝不发网络；离线 / 已禁用 / 无缓存 / 无新版一律不加项。 */
function updateAvailableCheck(pluginDir: string, offline: boolean, disabled: boolean): DoctorCheck | null {
  if (offline || disabled || process.env.HUFU_NO_UPDATE_CHECK === '1') return null;
  const latest = readUpdateCache(resolveUpdateCachePath())?.latest_version ?? null;
  const current = manifestVersion(path.join(pluginDir, 'plugin.json')) ?? manifestVersion(path.join(repoRoot(), 'plugin.json'));
  if (!latest || !current || !isRemoteNewer(latest, current)) return null;
  return { id: 'update_available', status: 'warn', summary: `update available: ${current} -> ${latest}`, detail: `${RELEASE_TAG_BASE}${latest}` };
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
        checks.push(configCheck(cwd, cfg));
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
      add('telemetry', () => telemetryCheck(loaded));
      add('review_args', () => reviewArgsCheck(loaded, platform));
      add('migration', () => migrationCheck(loaded));
      add('tracker_auth', () => trackerAuthCheck(loaded, cwd, exec, opts.offline === true));
    }
    const installed = installedPluginRoot();
    const pluginDir = installed ?? defaultPluginDir(process.env, opts.pluginDir);
    add('plugin', () => installed ? checkInstalledPlugin(pluginDir) : checkPluginParity(repoRoot(), pluginDir));
    add('mcp_drift', () => mcpDriftCheck(pluginDir, opts.mcpStateFile));
    add('update_available', () => updateAvailableCheck(pluginDir, opts.offline === true, cfg?.updates?.check === false));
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
  const report = runDoctor(args);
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
