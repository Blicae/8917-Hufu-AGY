import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executorPreset, PRESETS } from './runner-shared.ts';
import { DEFAULT_DISPLAY_TERMS } from './runbook.ts';
import { resolveWinShim } from './win-shim.ts';
import { isInsideReal, resolveWorkspace } from './workspace.ts';

type Config = Record<string, unknown>;
type Draft = { file: string; label: string; before: string | null; value: Config; additions: Config };
const isObject = (v: unknown): v is Config => typeof v === 'object' && v !== null && !Array.isArray(v);
const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
export const isUncPath = (file: string): boolean => /^(?:\\\\|\/\/)/.test(file);
export const NODE_SCRIPT = /\.(?:mjs|cjs|js)$/i;
export const explicitPath = (command: string): boolean => /[\\/]/.test(command) || path.isAbsolute(command);
const WIN_EXEC = /\.(?:exe|com)$/i, WIN_BATCH = /\.(?:cmd|bat)$/i;

export interface LocalLaunch {
  spawnable: boolean;
  einval: boolean;
  note: string;
}

function isFile(file: string, executable = false): boolean {
  if (isUncPath(file)) return false;
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (executable) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

/** Resolve launchability without running the CLI or executing the Windows batch file. */
export function resolveLocalLaunch(command: string, platform: string, pathEnv = process.env.PATH, homeDir = os.homedir(), external = false): LocalLaunch {
  const ok = (note: string) => ({ spawnable: true, einval: false, note });
  const miss = () => ({ spawnable: false, einval: false, note: explicitPath(command) ? `explicit path missing: ${command}` : `${command} not on PATH` });
  const blocked = (file: string, code = 'EINVAL') => ({ spawnable: false, einval: true, note: `not spawnable with shell:false (${code}): ${file}` });
  const dirs = (pathEnv ?? '').split(path.delimiter).filter(Boolean);
  if (NODE_SCRIPT.test(command) && !external) return isFile(command) ? ok(`${process.execPath} ${command}`) : miss();
  if (platform !== 'win32') {
    const hit = (explicitPath(command) ? [command] : dirs.map((dir) => path.join(dir, command))).find((file) => isFile(file, true));
    return hit ? ok(hit) : miss();
  }
  if (NODE_SCRIPT.test(command)) return !explicitPath(command) || isFile(command) ? blocked(command, 'EFTYPE') : miss();
  if (explicitPath(command) && !WIN_BATCH.test(command)) return isFile(command) ? ok(command) : miss();
  if (WIN_EXEC.test(command)) {
    const hit = dirs.map((dir) => path.join(dir, command)).find((file) => isFile(file));
    return hit ? ok(hit) : miss();
  }
  if (!explicitPath(command) && !WIN_BATCH.test(command)) {
    const extensions = external ? ['.exe', '.com'] : ['.exe'];
    const hit = dirs.flatMap((dir) => extensions.map((ext) => path.join(dir, command + ext))).find((file) => isFile(file));
    if (hit) return ok(hit);
    if (!external && command.toLowerCase() === 'claude') {
      const claude = path.join(homeDir, '.local', 'bin', 'claude.exe');
      if (isFile(claude)) return ok(claude);
    }
  }
  const batch = explicitPath(command) ? (isFile(command) ? command : undefined) : WIN_BATCH.test(command)
    ? [...dirs.map((dir) => path.join(dir, command)), command].find((file) => isFile(file))
    : dirs.flatMap((dir) => ['.cmd', '.bat'].map((ext) => path.join(dir, command + ext))).find((file) => isFile(file));
  if (!batch) return miss();
  const unwrap = !external && (path.isAbsolute(command) || !explicitPath(command) && !WIN_BATCH.test(command));
  const shim = unwrap ? resolveWinShim(batch, []) : null;
  return shim ? ok([shim.bin, ...shim.args].join(' ')) : blocked(batch);
}

export const userConfigPath = (): string => path.resolve(process.env.HUFU_USER_CONFIG || path.join(os.homedir(), '.hufu', 'config.json'));

function readConfigFile(file: string): string | null {
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error('expected a regular file');
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export function parseConfigObject(text: string): Config {
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!isObject(value)) throw new Error('expected a JSON object');
  return value;
}

function readDraft(file: string, label: string): Draft {
  try {
    const parent = fs.lstatSync(path.dirname(file), { throwIfNoEntry: false });
    if (parent && !parent.isDirectory()) throw new Error('expected a regular config directory');
    const before = readConfigFile(file);
    return { file, label, before, value: before === null ? {} : parseConfigObject(before), additions: {} };
  } catch {
    throw new Error(`${label}: expected a readable JSON object in a regular file`);
  }
}

function missingDefaults(current: Config, defaults: Config): Config {
  const additions: Config = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (!Object.hasOwn(current, key)) additions[key] = value;
    else if (isObject(current[key]) && isObject(value)) {
      const nested = missingDefaults(current[key], value);
      if (Object.keys(nested).length) additions[key] = nested;
    }
  }
  return additions;
}

function applyDefaults(current: Config, additions: Config): Config {
  const result = { ...current };
  for (const [key, value] of Object.entries(additions)) {
    const existing = current[key];
    result[key] = isObject(existing) && isObject(value) ? applyDefaults(existing, value) : value;
  }
  return result;
}

function writeDraft(draft: Draft): void {
  if (!Object.keys(draft.additions).length) return;
  const dir = path.dirname(draft.file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`${draft.label}: expected a regular config directory`);
  const lock = `${draft.file}.init.lock`;
  const tmp = `${draft.file}.tmp.${crypto.randomUUID()}`;
  const fd = fs.openSync(lock, 'wx', 0o600);
  try {
    const next = applyDefaults(draft.value, draft.additions);
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    if (readConfigFile(draft.file) !== draft.before) throw new Error(`${draft.label}: config changed during init`);
    if (draft.before === null) fs.linkSync(tmp, draft.file);
    else fs.renameSync(tmp, draft.file);
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.closeSync(fd);
    fs.rmSync(lock, { force: true });
  }
}

function runnerDefaults(config: Config, installed: string[]): Config {
  if (Object.hasOwn(config, 'runner') || Object.hasOwn(config, 'profiles') || Object.hasOwn(config, 'workspace_bindings')) {
    const runner = config.runner;
    const existing = isObject(runner) && isObject(runner.executors) ? runner.executors : {};
    const pools = installed.filter((name) => {
      const spec = existing[name];
      return isObject(spec) && spec.command === name;
    });
    return pools.length ? { runner: { executors: Object.fromEntries(pools.map((name) => [name, { telemetry_pool: name }])) } } : {};
  }
  if (!installed.length) return {};
  const executors = Object.fromEntries(installed.map((name) => [name, {
    ...executorPreset(name, process.platform), telemetry_pool: name,
  }]));
  return { runner: { coding_executors: installed, review_executors: installed, executors } };
}

export function runInitCli(argv: readonly string[], log = console.log, error = console.error): number {
  try {
    let cwd = process.cwd();
    let mode: '--apply' | '--dry-run' | undefined;
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i];
      if ((arg === '--apply' || arg === '--dry-run') && !mode) mode = arg;
      else if (arg === '--cwd' && argv[i + 1] && !argv[i + 1]!.startsWith('--')) cwd = argv[++i]!;
      else throw new Error('Usage: hooks.mjs init [--dry-run | --apply] [--cwd <repo>]');
    }
    if (!fs.statSync(cwd).isDirectory()) throw new Error('Expected a workspace directory');
    const ws = resolveWorkspace(cwd);
    const userFile = userConfigPath();
    if (ws.isGit && (isInsideReal(ws.worktreeRoot, userFile) || (ws.gitMainRoot && isInsideReal(ws.gitMainRoot, userFile)))) {
      throw new Error('User config must be outside the Git workspace');
    }
    const user = readDraft(userFile, 'User config (~/.hufu/config.json or HUFU_USER_CONFIG)');
    const repo = ws.isGit ? readDraft(path.join(ws.worktreeRoot, '.hufu', 'config.json'), '<repo>/.hufu/config.json') : null;
    const installed = Object.keys(PRESETS).filter((name) => resolveLocalLaunch(name, process.platform).spawnable);
    user.additions = missingDefaults(user.value, {
      schema_version: 1,
      telemetry: { command: 'builtin' },
      display: { terms: { autopilot: DEFAULT_DISPLAY_TERMS.autopilot } },
      ...runnerDefaults(user.value, installed),
    });
    if (repo) repo.additions = missingDefaults(repo.value, { schema_version: 1 });
    const drafts = repo ? [user, repo] : [user];
    log(`Detected local CLIs: ${installed.join(', ') || 'none'} (launch paths only). Check login, reviewer isolation and telemetry pool names before dispatch.`);
    if (installed.length < 2) log('A local coding and review pair needs two distinct CLI families.');
    if (!repo) log('No Git repository found; only the user config is proposed.');
    for (const draft of drafts) {
      log(`${draft.label}\n${Object.keys(draft.additions).length ? JSON.stringify(draft.additions, null, 2) : '(no additions)'}`);
    }
    if (mode === '--apply') {
      for (const draft of drafts) writeDraft(draft);
      log('Applied config additions.');
    } else log('Dry run. Pass --apply to write these additions.');
    return 0;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    error(code ? `hufu init: filesystem operation failed (${code})` : `hufu init: ${(err as Error).message}`);
    return 1;
  }
}
