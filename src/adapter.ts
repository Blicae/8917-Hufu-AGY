import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeLocalHost } from './admission.ts';
import { buildRemoteRunnerEnv, buildWorkerEnv } from './env.ts';
import { isSha40, SHA40_RE, type DispatchObservation, type DispatchRequest, type ExecutorSpec, type HostHealthSnapshot, type HufuConfig, type RemoveWorktreeResult, type RunnerAdapter, type Sha40, type VerifyPatchResult, type WorktreeInspection } from './types.ts';
import { codexReviewArgs, dispatchCommandMark, hasDispatchMark, PRESETS, readPidFile, readProcessCommand } from './runner-shared.ts';
import { BAD_BRANCH, normWtPath, parseWtEntry, TrackerOps } from './adapter-tracker.ts';
import { appendRepoExclude, discoverSharedDepPaths, linkSharedDepPaths } from './shared-deps.ts';
import { replayVerifyPatch, verifyPatchResponse, VERIFY_GIT_TIMEOUT_MS, VERIFY_PATCH_OP_TIMEOUT_MS } from './verify-gate.ts';
export { buildWorkerEnv } from './env.ts';
export { CODEX_REVIEW_ARGS_POSIX, CODEX_REVIEW_ARGS_WINDOWS, codexReviewArgs, dispatchCommandMark } from './runner-shared.ts';
// Tracker 探针与 MR 解析已拆至 adapter-tracker.ts；此处原样 re-export，既有调用方零破坏。
export { parseGlabMrOutput, parseGhPrOutput } from './adapter-tracker.ts';
const SHARED_DEP_LINKS = new Set(['node_modules', '.venv']);
const LOCK_RE = /EPERM|EBUSY|EACCES|being used|Permission denied|resource busy|cannot access/i;
const KINDS = new Set(['started', 'ask', 'done', 'error']), CODES = new Set(['QUOTA_FREEZE', 'SPAWN_FAIL', 'UNSUPPORTED', 'CANCEL_UNKNOWN', 'INFRA_TIMEOUT', 'INFRA_SLOTS_FULL', 'INFRA_MAX_TURNS']);
export type RunResult = { code: number | null; stdout: string; stderr: string; timedOut?: boolean };
export type RunnerExec = (bin: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; stdinText?: string }) => Promise<RunResult>;
export interface AdapterDeps {
  exec?: RunnerExec; timeoutMs?: number; baseEnv?: NodeJS.ProcessEnv; repoDir?: string;
  platform?: NodeJS.Platform;
  readProcessCommand?: (pid: number) => string | null;
  probePid?: (pid: number) => boolean | 'unknown';
}
const { review_args: _posixReviewArgs, ...codexPreset } = PRESETS.codex;
const CODEX_PRESET_BASE = { ...codexPreset, args: [...codexPreset.args] };
/** 仅在 Windows 上缺省补齐默认 Codex 审查参数；用户显式配置的 review_args 原样保留。 */
export function withDefaultCodexReview(executors: Record<string, ExecutorSpec> | undefined, platform: string = process.platform): Record<string, ExecutorSpec> | undefined {
  if (platform !== 'win32') return executors;
  const review_args = codexReviewArgs('win32');
  const current = executors?.codex;
  if (!current) return { ...(executors ?? {}), codex: { ...CODEX_PRESET_BASE, review_args } };
  if (!current.review_args?.length) return { ...executors, codex: { ...current, review_args } };
  return executors;
}
export interface PidMarkProbe { role: 'worker' | 'child'; alive: boolean | 'unknown'; command: string | null }
export function commandMarksFor(dispatchId: string, receiptPath: string): string[] {
  return [dispatchCommandMark(dispatchId), path.join(path.dirname(receiptPath), 'state.json')];
}
/** 命令行含标记才算活着。Worker 复用而 child 仍可能存活时保守判 unknown，避免误判已死。 */
export function judgeMarkedLiveness(marks: readonly string[], probes: readonly PidMarkProbe[]): 'alive' | 'dead' | 'unknown' {
  let matched = false, reuse = false, childMaybeAlive = false;
  for (const p of probes) {
    if (p.role === 'child' && p.alive !== false) childMaybeAlive = true;
    if (p.alive !== true || p.command == null) continue;
    if (hasDispatchMark(p.command, marks)) matched = true;
    else if (p.role === 'worker') reuse = true;
  }
  if (matched) return 'alive';
  if (reuse && childMaybeAlive) return 'unknown';
  if (reuse) return 'dead';
  return 'unknown';
}
/** `/proc/<pid>/stat` 的调度状态位；comm 可含空格与括号，故取最后一个 `)` 之后的字符。 */
export const procStateOf = (stat: string): string => { const i = stat.lastIndexOf(')'); return i < 0 ? '' : stat.slice(i + 1).trimStart().charAt(0); };
const linuxProcState = (pid: number): string => { try { return procStateOf(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return ''; } };
/** Linux 僵尸（Z）与已死（X）进程对 kill(pid, 0) 仍可见，按 /proc 状态位排除，避免把已退出的 worker 误判为存活。 */
export function defaultProbePid(pid: number, platform: NodeJS.Platform = process.platform, stateOf = linuxProcState): boolean | 'unknown' {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (platform === 'linux' && /^(?:Z|X)$/.test(stateOf(pid))) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH' ? false : 'unknown'; }
}
const shaOf = (v: unknown): Sha40 | null => (isSha40(v) ? v : null), parseJson = (t: string): any => { try { return JSON.parse(t); } catch { return undefined; } };
export function defaultExec(bin: string, args: string[], opts: Parameters<RunnerExec>[2]): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', done = false; const finish = (r: RunResult) => { if (!done) { done = true; resolve(r); } };
    const child = spawn(bin, args, { shell: false, windowsHide: true, cwd: opts.cwd, env: opts.env, stdio: [opts.stdinText === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    const timer = opts.timeoutMs ? setTimeout(() => { try { child.kill(); } catch {} finish({ code: null, stdout, stderr, timedOut: true }); }, opts.timeoutMs) : undefined;
    child.stdout?.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr?.setEncoding('utf8').on('data', (c) => { stderr += c; });
    child.on('error', (err) => { if (timer) clearTimeout(timer); finish({ code: null, stdout, stderr: stderr + String((err as Error).message) }); });
    child.on('close', (code) => { if (timer) clearTimeout(timer); finish({ code, stdout, stderr }); });
    child.stdin?.on('error', () => {}).end(opts.stdinText);
  });
}
function detachLinks(root: string, tracked: Set<string>): string | null {
  let st0: fs.Stats; try { st0 = fs.lstatSync(root); } catch (e) { return `${root}: ${(e as Error).message}`; }
  if (st0.isSymbolicLink() || !st0.isDirectory()) return `${root}: refuses link root`;
  for (const stack = [root]; stack.length;) {
    const dir = stack.pop() as string; let dSt: fs.Stats; try { dSt = fs.lstatSync(dir); } catch (e) { return `${dir}: ${(e as Error).message}`; }
    if (dSt.isSymbolicLink() || !dSt.isDirectory()) return `${dir}: refuses link dir`;
    let ents: fs.Dirent[]; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return `${dir}: ${(e as Error).message}`; }
    for (const ent of ents) {
      const full = path.join(dir, ent.name), rel = path.relative(root, full).replace(/\\/g, '/'); let st: fs.Stats; try { st = fs.lstatSync(full); } catch (e) { return `${full}: ${(e as Error).message}`; }
      if (!st.isSymbolicLink()) { if (st.isDirectory()) stack.push(full); continue; }
      if (tracked.has(rel)) continue;
      try { fs.unlinkSync(full); } catch (err) { const c = (err as NodeJS.ErrnoException).code; if (c !== 'EPERM' && c !== 'EISDIR') return `${full}: ${c ?? 'unlink failed'}`; try { fs.rmdirSync(full); } catch (e2) { return `${full}: ${(e2 as Error).message}`; } }
    }
  }
  return null;
}
/** 内置缓存文件与用户显式追加的名称可为文件；放行后根级与 Monorepo 子目录下的同名路径都算预期缓存。 */
const CACHE_FILE_NAMES = ['.coverage', '.eslintcache'];
function extraIgnored(payload: string, allow: readonly string[], root: string, fileAllow: readonly string[] = []): string[] {
  const found: string[] = [], allowBuildInfo = ['dist', 'build', '.cache'].some((name) => allow.includes(name));
  for (const rec of payload.split('\0')) {
    if (!rec.startsWith('!! ')) continue;
    const raw = rec.slice(3), clean = raw.replace(/\/+$/, '');
    if (!clean) continue;
    const parts = clean.split('/'), name = parts.pop()!;
    if (parts.some((p) => allow.includes(p)) || (allowBuildInfo && raw.endsWith('.tsbuildinfo'))) continue;
    if (allow.includes(name)) {
      if (raw.endsWith('/') || CACHE_FILE_NAMES.includes(name) || fileAllow.includes(name)) continue;
      // Git can report a directory symlink or junction without a trailing slash.
      try { if (fs.statSync(path.join(root, clean)).isDirectory()) continue; } catch { /* keep unverifiable entries */ }
    }
    found.push(clean);
  }
  return found;
}
/** 依赖链接残壳：根目录是真实目录，里面只剩共享依赖链接（`node_modules` / `.venv`）。混进任何其他条目、根目录本身是链接或依赖是实体目录，都返回 null。 */
function linkShell(root: string): string[] | null {
  let st: fs.Stats; try { st = fs.lstatSync(root); } catch { return null; }
  if (!st.isDirectory() || st.isSymbolicLink()) return null;
  let ents: fs.Dirent[]; try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { return null; }
  const names = ents.filter((ent) => SHARED_DEP_LINKS.has(ent.name)).map((ent) => ent.name).sort();
  if (!names.length || names.length !== ents.length) return null;
  for (const name of names) {
    try { if (!fs.lstatSync(path.join(root, name)).isSymbolicLink()) return null; } catch { return null; }
  }
  return names;
}
export function toObs(id: string, raw: unknown, fallback: DispatchObservation['remote']): DispatchObservation | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const row = raw as Record<string, any>;
  if (typeof row.dispatch_id !== 'string' || row.dispatch_id !== id) return undefined;
  const obs: DispatchObservation = { schema_version: 1, dispatch_id: id, remote: row.remote === 'alive' || row.remote === 'dead' || row.remote === 'unknown' ? row.remote : fallback };
  if (KINDS.has(row.kind)) obs.kind = row.kind; if (typeof row.exit_code === 'number' || row.exit_code === null) obs.exit_code = row.exit_code;
  if (CODES.has(row.error_code)) obs.error_code = row.error_code; if (typeof row.retry_after_sec === 'number') obs.retry_after_sec = row.retry_after_sec;
  if (row.ask && typeof row.ask === 'object') obs.ask = row.ask;
  if (row.review && typeof row.review === 'object' && isSha40(row.review.head_sha)) {
    const review = { ...(row.review as NonNullable<DispatchObservation['review']>) };
    if (typeof row.review.verdict_invalid === 'boolean') review.verdict_invalid = row.review.verdict_invalid;
    else delete review.verdict_invalid;
    obs.review = review;
  }
  if (typeof row.summary === 'string') obs.summary = row.summary.slice(0, 1500);
  if (typeof row.worker_duration_ms === 'number' && Number.isFinite(row.worker_duration_ms) && row.worker_duration_ms >= 0) obs.worker_duration_ms = row.worker_duration_ms;
  if (typeof row.duration_ms === 'number' && Number.isFinite(row.duration_ms) && row.duration_ms >= 0) obs.duration_ms = row.duration_ms;
  if (typeof row.model_version === 'string' && row.model_version) obs.model_version = row.model_version.slice(0, 80);
  if (typeof row.thinking === 'string' && row.thinking) obs.thinking = row.thinking.slice(0, 24);
  if (isSha40(row.head_sha)) obs.head_sha = row.head_sha;
  if (typeof row.activity === 'string' && row.activity.trim()) obs.activity = row.activity.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (row.usage && typeof row.usage === 'object') {
    const u = row.usage as Record<string, unknown>;
    const tok = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
    const inT = tok(u.input_tokens), outT = tok(u.output_tokens), cacheT = tok(u.cache_read_tokens);
    if (inT !== null || outT !== null || cacheT !== null) obs.usage = { input_tokens: inT, output_tokens: outT, cache_read_tokens: cacheT };
  }
  return obs;
}
function readObs(id: string, file: string | undefined, fallback: DispatchObservation['remote']): DispatchObservation | undefined {
  if (!file || !fs.existsSync(file)) return undefined;
  try { return toObs(id, parseJson(fs.readFileSync(file, 'utf8')), fallback) ?? { schema_version: 1, dispatch_id: id, remote: 'unknown', kind: 'error', summary: 'receipt parse failure' }; }
  catch { return { schema_version: 1, dispatch_id: id, remote: 'unknown', kind: 'error', summary: 'receipt read failure' }; }
}
const errObs = (id: string, summary: string, error_code?: DispatchObservation['error_code'], exit_code?: number | null): DispatchObservation => ({ schema_version: 1, dispatch_id: id, remote: 'unknown', kind: 'error', summary, error_code, exit_code });
const finiteNum = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;
function asHealth(host: string, raw: unknown): HostHealthSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const doc = raw as Record<string, unknown>;
  const memTotal = finiteNum(doc.mem_total_gib), memAvail = finiteNum(doc.mem_avail_gib), memUsed = finiteNum(doc.mem_used_pct);
  const cores = finiteNum(doc.cpu_cores), diskAvail = finiteNum(doc.disk_avail_gib), diskUsed = finiteNum(doc.disk_used_pct);
  if (memTotal === null || memAvail === null || memUsed === null || cores === null || diskAvail === null || diskUsed === null) return null;
  const zone = doc.zone === 'green' || doc.zone === 'yellow' || doc.zone === 'red' ? doc.zone : 'green';
  return {
    host: typeof doc.host === 'string' && doc.host ? doc.host : host,
    sampled_at: typeof doc.sampled_at === 'string' && doc.sampled_at ? doc.sampled_at : new Date().toISOString(),
    mem_total_gib: memTotal, mem_avail_gib: memAvail, mem_used_pct: memUsed, cpu_cores: Math.max(1, Math.floor(cores)),
    load1: finiteNum(doc.load1), load_ratio: finiteNum(doc.load_ratio),
    disk_avail_gib: diskAvail, disk_used_pct: diskUsed,
    in_flight: finiteNum(doc.in_flight) === null ? 0 : Math.max(0, Math.floor(finiteNum(doc.in_flight)!)),
    recent_429_count_60s: finiteNum(doc.recent_429_count_60s) === null ? 0 : Math.max(0, Math.floor(finiteNum(doc.recent_429_count_60s)!)),
    zone,
    ...(typeof doc.reason === 'string' && doc.reason ? { reason: doc.reason } : {}),
  };
}
export class LocalRunnerAdapter extends TrackerOps implements RunnerAdapter {
  private readonly receipts = new Map<string, string>(); private readonly pendingDrop = new Map<string, { common: string; branch: string; head: string }>();
  private readonly ownReqFiles = new Set<string>();
  private reqDir: string | null = null;
  protected readonly cfg: HufuConfig; protected readonly exec: RunnerExec; protected readonly timeoutMs: number | undefined; protected readonly baseEnv: NodeJS.ProcessEnv; protected readonly repoDir: string;
  private readonly platform: NodeJS.Platform; private readonly readProcessCommand: (pid: number) => string | null; private readonly probePid: (pid: number) => boolean | 'unknown';
  constructor(cfg: HufuConfig, deps: AdapterDeps = {}) {
    super();
    this.cfg = cfg; this.exec = deps.exec ?? defaultExec; this.timeoutMs = deps.timeoutMs; this.baseEnv = deps.baseEnv ?? {}; this.repoDir = deps.repoDir ?? process.cwd();
    this.platform = deps.platform ?? process.platform; this.readProcessCommand = deps.readProcessCommand ?? readProcessCommand; this.probePid = deps.probePid ?? defaultProbePid;
  }
  protected wEnv() { return buildWorkerEnv({ ...process.env, ...this.baseEnv }); }
  protected gitReadEnv() { return { ...process.env, ...this.baseEnv, GIT_TERMINAL_PROMPT: '0' }; }
  private roEnv(passthrough?: readonly string[]) { return buildRemoteRunnerEnv({ ...process.env, ...this.baseEnv }, passthrough); }
  private resolveRunner(host?: string): { bin: string; baseArgs: string[]; builtin: boolean } {
    const cmd = this.cfg.runner.command.trim();
    const remote = Boolean(host && host !== 'local');
    if (!cmd || cmd === 'builtin' || (this.cfg.runner.local_fallback === true && !remote)) {
      const targetName = remote ? 'ssh-runner' : 'local-runner';
      const here = path.dirname(fileURLToPath(import.meta.url));
      const cands = [path.join(here, `${targetName}.mjs`), path.join(here, '..', 'dist', `${targetName}.mjs`), path.join(here, `${targetName}.ts`)];
      const hit = cands.find((p) => fs.existsSync(p));
      if (!hit) throw new Error(`missing builtin ${targetName}`);
      return { bin: process.execPath, baseArgs: [hit, ...(cmd === 'builtin' ? this.cfg.runner.args : [])], builtin: true };
    }
    return { bin: cmd, baseArgs: this.cfg.runner.args, builtin: false };
  }
  private reqTmpDir(): string {
    if (!this.reqDir) this.reqDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-req-'));
    const cutoff = Date.now() - 3600_000;
    for (const file of [...this.ownReqFiles]) {
      try {
        if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
        else continue;
      } catch { /* stale entry */ }
      this.ownReqFiles.delete(file);
    }
    return this.reqDir;
  }
  /** `budgetMs` 是引擎交给本次 op 的剩余预算：只收紧默认时限，不放宽。 */
  protected async runner(op: string, payload: Record<string, unknown>, cwd?: string, budgetMs?: number): Promise<RunResult> {
    const file = path.join(this.reqTmpDir(), `hufu-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const host = typeof payload.host === 'string' ? payload.host : '';
    const remote = Boolean(host && host !== 'local');
    const { bin, baseArgs, builtin } = this.resolveRunner(host);
    const extraEnv: NodeJS.ProcessEnv = {};
    if (builtin && this.cfg.runner.families) extraEnv.HUFU_RUNNER_FAMILIES_JSON = JSON.stringify(this.cfg.runner.families);
    if (builtin && remote && this.cfg.runner.ssh_hosts) extraEnv.HUFU_SSH_HOSTS_JSON = JSON.stringify(this.cfg.runner.ssh_hosts);
    if (builtin && remote && this.cfg.runner.shared_dep_paths?.length) extraEnv.HUFU_SHARED_DEP_PATHS_JSON = JSON.stringify(this.cfg.runner.shared_dep_paths);
    const configured = this.cfg.runner.executors;
    const executors = remote ? configured : withDefaultCodexReview(configured, this.platform);
    const exSpec = typeof payload.executor === 'string' ? (remote ? this.cfg.runner.ssh_hosts?.[host]?.executors?.[payload.executor] : undefined) ?? executors?.[payload.executor] : undefined;
    const runnerEnv = remote
      ? this.roEnv(exSpec?.env_passthrough)
      : buildWorkerEnv({ ...process.env, ...this.baseEnv }, exSpec?.env_passthrough);
    if (builtin && executors && Object.keys(executors).length) extraEnv.HUFU_RUNNER_EXECUTORS_JSON = JSON.stringify(executors);
    fs.writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
    this.ownReqFiles.add(file);
    let timedOut = false;
    const timeoutMs = Math.min(this.timeoutMs ?? (op === 'verify-patch' ? VERIFY_PATCH_OP_TIMEOUT_MS : op === 'publish-branch' ? 140_000 : remote && op === 'start' ? 45_000 : 20_000), budgetMs ?? Infinity);
    try { const res = await this.exec(bin, [...baseArgs, op, '--request', file], { cwd, env: { ...runnerEnv, ...extraEnv }, timeoutMs }); timedOut = Boolean(res.timedOut); return res; }
    finally { if (!timedOut) { this.ownReqFiles.delete(file); try { fs.unlinkSync(file); } catch { /* transport file only */ } } }
  }
  async start(req: DispatchRequest): Promise<DispatchObservation> {
    this.receipts.set(req.dispatch_id, req.receipt_path); const run = await this.runner('start', { ...req }, req.host === 'local' ? req.worktree : undefined);
    if (run.timedOut) return readObs(req.dispatch_id, req.receipt_path, 'unknown') ?? errObs(req.dispatch_id, 'runner timeout');
    if (run.code === null) return errObs(req.dispatch_id, run.stderr.slice(0, 500), 'SPAWN_FAIL');
    if (run.code !== 0 && req.host !== 'local') {
      const rejected = toObs(req.dispatch_id, parseJson(run.stdout), 'unknown');
      if (rejected?.remote === 'dead' && (rejected.error_code === 'SPAWN_FAIL' || rejected.error_code === 'UNSUPPORTED')) return rejected;
    }
    return readObs(req.dispatch_id, req.receipt_path, run.code === 0 ? 'dead' : 'unknown') ?? errObs(req.dispatch_id, 'missing receipt', undefined, run.code);
  }
  async status(id: string, host: string, receiptPath?: string): Promise<DispatchObservation> {
    const receipt = this.receipts.get(id) ?? receiptPath, run = await this.runner('status', { dispatch_id: id, host, receipt_path: receipt ?? '' });
    const obs = (run.timedOut || run.code === null)
      ? (readObs(id, receipt, 'unknown') ?? errObs(id, run.timedOut ? 'status timeout' : 'spawn fail'))
      : (toObs(id, parseJson(run.stdout), run.code === 0 ? 'alive' : 'unknown') ?? readObs(id, receipt, 'unknown') ?? errObs(id, 'missing status'));
    return this.guardAliveCommandMark(id, receipt, obs);
  }
  private guardAliveCommandMark(id: string, receipt: string | undefined, obs: DispatchObservation): DispatchObservation {
    if (obs.remote !== 'alive' || !receipt) return obs;
    const runDir = path.dirname(receipt);
    const tracked: Array<{ role: 'worker' | 'child'; pid: number }> = [];
    for (const [role, name] of [['worker', 'worker.pid'], ['child', 'child.pid']] as const) {
      const pid = readPidFile(path.join(runDir, name));
      if (pid != null) tracked.push({ role, pid });
    }
    if (!tracked.length) return obs;
    const probes: PidMarkProbe[] = tracked.map(({ role, pid }) => {
      const alive = this.probePid(pid);
      return { role, alive, command: alive === true ? this.readProcessCommand(pid) : null };
    });
    const judged = judgeMarkedLiveness(commandMarksFor(id, receipt), probes);
    if (judged === 'alive') return obs;
    if (judged === 'dead') return { schema_version: 1, dispatch_id: id, remote: 'dead', kind: 'error', summary: 'pid reused: command mark mismatch' };
    // readProcessCommand（Windows 下启动 PowerShell 需数百毫秒）期间进程可能已正常退出，复核 PID 是否已全数消失并回读终态回执
    if (tracked.every(({ pid }) => this.probePid(pid) === false)) {
      const settled = readObs(id, receipt, 'unknown');
      if (settled?.remote === 'dead') return { ...settled, ...(obs.activity && !settled.activity ? { activity: obs.activity } : {}) };
    }
    return { schema_version: 1, dispatch_id: id, remote: 'unknown', summary: obs.summary ?? 'command mark unverified; keep inflight' };
  }
  async cancel(id: string, host: string, receiptPath?: string): Promise<{ remote: 'dead' | 'unknown' }> {
    const run = await this.runner('cancel', { dispatch_id: id, host, receipt_path: this.receipts.get(id) ?? receiptPath ?? '' }), obs = toObs(id, parseJson(run.stdout), 'unknown');
    return { remote: !run.timedOut && run.code === 0 && obs?.remote === 'dead' ? 'dead' : 'unknown' };
  }
  async hostProbe(host: string): Promise<HostHealthSnapshot | null> {
    if (host === 'local') return probeLocalHost(this.repoDir, 'local');
    try {
      const run = await this.runner('host-probe', { host });
      if (run.timedOut || run.code !== 0) return null;
      return asHealth(host, parseJson(run.stdout));
    } catch { return null; }
  }
  /** 把主仓里的共享依赖链进工作树。尾斜杠 gitignore 认不出 POSIX 软链时，补写 `/<rel>` 到 info/exclude。 */
  private async linkSharedDeps(worktree: string): Promise<string[]> {
    const ignored = (spec: string) => this.exec('git', ['-C', worktree, 'check-ignore', '-q', '--', spec], { env: this.wEnv(), timeoutMs: 5000 }).then((r) => r.code === 0);
    const ensureExclude = async (rel: string) => {
      const common = await this.exec('git', ['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { env: this.wEnv(), timeoutMs: 5000 });
      if (common.code === 0) appendRepoExclude(common.stdout.trim(), rel);
    };
    return linkSharedDepPaths(this.repoDir, worktree, discoverSharedDepPaths(this.repoDir, this.cfg.runner.shared_dep_paths), ignored, ensureExclude);
  }
  async ensureWorktree(host: string, worktree: string, branch: string, baseSha: string, syncFromSha?: string): Promise<{ ok: boolean; worktree: string; created?: boolean; branch_created?: boolean; synced?: boolean; error?: string }> {
    if (BAD_BRANCH.test(branch) || !SHA40_RE.test(baseSha)) return { ok: false, worktree, error: 'invalid branch or base_sha' };
    if (syncFromSha !== undefined && !SHA40_RE.test(syncFromSha)) return { ok: false, worktree, error: 'invalid sync_from_sha' };
    if (host !== 'local') {
      const run = await this.runner('ensure-worktree', { host, worktree, branch, base_sha: baseSha, ...(syncFromSha ? { sync_from_sha: syncFromSha } : {}) });
      if (run.timedOut || run.code !== 0) return { ok: false, worktree, error: (run.stderr || run.stdout || 'runner failed').trim().slice(0, 400) || 'runner failed' };
      const doc = parseJson(run.stdout) as Record<string, unknown> | undefined;
      if (!doc || typeof doc !== 'object') return { ok: false, worktree, error: 'invalid response' };
      return {
        ok: doc.ok === true,
        worktree: typeof doc.worktree === 'string' && doc.worktree ? doc.worktree : worktree,
        ...(typeof doc.created === 'boolean' ? { created: doc.created } : {}),
        ...(typeof doc.branch_created === 'boolean' ? { branch_created: doc.branch_created } : {}),
        ...(typeof doc.synced === 'boolean' ? { synced: doc.synced } : {}),
        ...(typeof doc.error === 'string' && doc.error ? { error: doc.error } : {}),
      };
    }
    const resolved = path.resolve(worktree);
    if (normWtPath(resolved) === normWtPath(this.repoDir)) return { ok: false, worktree, error: 'refuses main repo root' };
    const wtList = await this.exec('git', ['-C', this.repoDir, 'worktree', 'list', '--porcelain'], { env: this.wEnv(), timeoutMs: this.timeoutMs });
    const entry = wtList.code === 0 ? parseWtEntry(wtList.stdout, resolved) : { registered: false, isMain: false, branch: null };
    if (entry.isMain) return { ok: false, worktree, error: 'refuses main repo root' };
    if (fs.existsSync(resolved)) {
      if (entry.registered && !entry.isMain && entry.branch === branch) {
        if (syncFromSha && syncFromSha !== baseSha) {
          const headRes = await this.exec('git', ['-C', resolved, 'rev-parse', '--verify', 'HEAD'], { env: this.wEnv(), timeoutMs: this.timeoutMs });
          if (headRes.code !== 0 || headRes.stdout.trim() !== syncFromSha) return { ok: false, worktree: resolved, error: 'worktree_head_moved' };
          const stRes = await this.exec('git', ['-C', resolved, 'status', '--porcelain'], { env: this.wEnv(), timeoutMs: this.timeoutMs });
          if (stRes.code !== 0 || stRes.stdout.trim() !== '') return { ok: false, worktree: resolved, error: 'worktree_dirty' };
          const ancRes = await this.exec('git', ['-C', resolved, 'merge-base', '--is-ancestor', syncFromSha, baseSha], { env: this.wEnv(), timeoutMs: this.timeoutMs });
          if (ancRes.code !== 0) return { ok: false, worktree: resolved, error: 'base_not_ancestor' };
          const addedRes = await this.exec('git', ['-C', resolved, 'diff', '--no-renames', '--name-only', '-z', '--diff-filter=A', `${syncFromSha}..${baseSha}`], { env: this.wEnv(), timeoutMs: this.timeoutMs });
          if (addedRes.code !== 0) return { ok: false, worktree: resolved, error: 'diff_check_failed' };
          const resolvedReal = fs.realpathSync(resolved);
          for (const rel of addedRes.stdout.split('\0').filter(Boolean)) {
            const absTarget = path.resolve(resolvedReal, rel);
            if (!absTarget.startsWith(resolvedReal + path.sep) && absTarget !== resolvedReal) {
              return { ok: false, worktree: resolved, error: 'worktree_ignored_conflict' };
            }
            let curPath = resolvedReal;
            const segs = rel.split('/').filter(Boolean);
            for (let idx = 0; idx < segs.length; idx += 1) {
              curPath = path.join(curPath, segs[idx]!);
              if (fs.existsSync(curPath) && (idx === segs.length - 1 || !fs.statSync(curPath).isDirectory())) {
                return { ok: false, worktree: resolved, error: 'worktree_ignored_conflict' };
              }
            }
          }
          const ffRes = await this.exec('git', ['-C', resolved, 'merge', '--ff-only', baseSha], { env: this.wEnv(), timeoutMs: this.timeoutMs });
          if (ffRes.code !== 0) return { ok: false, worktree: resolved, error: 'ff_merge_failed' };
          const afterRes = await this.exec('git', ['-C', resolved, 'rev-parse', '--verify', 'HEAD'], { env: this.wEnv(), timeoutMs: this.timeoutMs });
          if (afterRes.code !== 0 || afterRes.stdout.trim() !== baseSha) return { ok: false, worktree: resolved, error: 'ff_merge_failed' };
          await this.linkSharedDeps(resolved);
          return { ok: true, worktree: resolved, created: false, branch_created: false, synced: true };
        }
        await this.linkSharedDeps(resolved);
        return { ok: true, worktree: resolved, created: false, branch_created: false };
      }
      return { ok: false, worktree, error: 'existing path conflict' };
    }
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const brChk = await this.exec('git', ['-C', this.repoDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { env: this.wEnv(), timeoutMs: this.timeoutMs });
    const branchExists = brChk.code === 0;
    const addArgs = branchExists
      ? (brChk.stdout.trim() === baseSha
          ? ['worktree', 'add', resolved, branch]
          : null)
      : ['worktree', 'add', '-b', branch, resolved, baseSha];
    if (!addArgs) return { ok: false, worktree, error: `branch ${branch} already exists at different commit` };
    const add = await this.exec('git', ['-C', this.repoDir, ...addArgs], { env: this.wEnv(), timeoutMs: this.timeoutMs });
    if (add.code === 0) { await this.linkSharedDeps(resolved); return { ok: true, worktree: resolved, created: true, branch_created: !branchExists }; }
    return { ok: false, worktree, error: (add.stderr || add.stdout || 'worktree add failed').trim().slice(0, 400) || 'worktree add failed' };
  }
  repoDirFor(host: string, worktree: string): string {
    return host === 'local' ? worktree : this.cfg.runner.ssh_hosts?.[host]?.repo_dir?.trim() || worktree;
  }
  async inspectWorktree(host: string, worktree: string, allowedIgnored?: string[]): Promise<WorktreeInspection> {
    const allowed = allowedIgnored ?? this.cfg.gc.allowed_ignored_dirs;
    if (host !== 'local') {
      const r = await this.runner('inspect', { host, worktree, allowed_ignored_dirs: allowed, extra_allowed_ignored_dirs: this.cfg.gc.extra_allowed_ignored_dirs });
      const d = !r.timedOut && r.code === 0 ? parseJson(r.stdout) : undefined;
      if (!d || typeof d !== 'object') return { clean: false, head_sha: null, stash_count: -1, extra_ignored: [], status_text: (r.stderr || (r.timedOut ? 'inspect timeout' : 'inspect failed')).trim() };
      return {
        clean: d.clean === true, head_sha: shaOf(d.head_sha), stash_count: typeof d.stash_count === 'number' ? d.stash_count : -1,
        extra_ignored: Array.isArray(d.extra_ignored) ? d.extra_ignored.map(String) : [],
        status_text: typeof d.status_text === 'string' ? d.status_text : '',
        ...(d.missing === true ? { missing: true } : {}),
        ...(Array.isArray(d.link_shell) && d.link_shell.every((name: unknown) => typeof name === 'string') ? { link_shell: d.link_shell } : {}),
      };
    }
    if (!fs.existsSync(worktree)) {
      return { clean: false, missing: true, head_sha: null, stash_count: -1, extra_ignored: [], status_text: 'missing worktree' };
    }
    const git = (args: string[]) => this.exec('git', ['-C', worktree, ...args], { env: this.wEnv() });
    const [st, head, br, stash, ign] = await Promise.all([git(['status', '--porcelain', '--untracked-files=all']), git(['rev-parse', 'HEAD']), git(['rev-parse', '--abbrev-ref', 'HEAD']), git(['stash', 'list', '--format=%gs']), git(['status', '--porcelain', '--ignored=matching', '-z'])]);
    const h = head.code === 0 ? head.stdout.trim() : '', curBr = br.code === 0 ? br.stdout.trim() : '', ok = st.code === 0 && head.code === 0 && stash.code === 0 && ign.code === 0;
    const stashLines = stash.code === 0 ? stash.stdout.split(/\r?\n/).filter((l) => l.trim()) : [];
    const stashCnt = stash.code !== 0 ? -1 : curBr && curBr !== 'HEAD' ? stashLines.filter((l) => l.startsWith(`On ${curBr}:`) || l.startsWith(`WIP on ${curBr}:`)).length : stashLines.length;
    // Git 已认不出这个目录、里面又只剩共享依赖链接（Windows 上 `worktree remove` 不跟随 junction 会留下这种残壳）：按「工作树缺失 + 残壳清单」上报，解除与否交给 GC 流程凭合入证据裁决。
    const shell = ok ? null : linkShell(worktree);
    if (shell) return { clean: false, missing: true, link_shell: shell, head_sha: null, stash_count: -1, extra_ignored: [], status_text: 'dependency link shell' };
    return { clean: ok && st.stdout.trim() === '', head_sha: isSha40(h) ? h : null, stash_count: stashCnt, extra_ignored: ign.code === 0 ? extraIgnored(ign.stdout, allowed, worktree, this.cfg.gc.extra_allowed_ignored_dirs) : [], status_text: st.stdout };
  }
  /** 解除依赖链接残壳：只摘链接本身（`unlink` / `rmdir` 都不跟随目标，绝不递归删），再删空目录；临删前复核目录内容仍恰为这份清单，任何偏差原样保留。 */
  async clearLinkShell(host: string, worktree: string, names: string[]): Promise<'cleared' | 'kept'> {
    if (host !== 'local') return 'kept';
    const want = [...names].sort().join('/');
    if (linkShell(worktree)?.join('/') !== want) return 'kept';
    try {
      for (const name of names) {
        const link = path.join(worktree, name);
        try { fs.unlinkSync(link); } catch (err) { const c = (err as NodeJS.ErrnoException).code; if (c !== 'EPERM' && c !== 'EACCES' && c !== 'EISDIR') throw err; fs.rmdirSync(link); }
      }
      fs.rmdirSync(worktree);
    } catch { return 'kept'; }
    return fs.existsSync(worktree) ? 'kept' : 'cleared';
  }
  /** 净室/远端补丁校验：本地在独立裁判工作树重放白名单补丁，远端交给 remote-worker 的 verify-patch op；`opts.timeoutMs` 是引擎剩余预算（第 7 参，见 VerifyPatchCall），耗尽即止。空命令只判范围。 */
  async verifyPatch(host: string, worktree: string, baseSha: Sha40, headSha: Sha40, allowedFiles: string[], verifyCommands: string[][], opts: { timeoutMs?: number; cmdTimeoutMs?: number } = {}): Promise<VerifyPatchResult | null> {
    const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? Math.min(VERIFY_PATCH_OP_TIMEOUT_MS, Math.floor(opts.timeoutMs)) : undefined;
    const cmdTimeoutMs = opts.cmdTimeoutMs && opts.cmdTimeoutMs > 0 ? Math.min(600_000, Math.floor(opts.cmdTimeoutMs)) : undefined;
    if (host !== 'local') return verifyPatchResponse(await this.runner('verify-patch', { host, worktree, base_sha: baseSha, head_sha: headSha, allowed_files: allowedFiles, verify_commands: verifyCommands, ...(timeoutMs ? { timeout_ms: timeoutMs } : {}), ...(cmdTimeoutMs ? { cmd_timeout_ms: cmdTimeoutMs } : {}) }, undefined, timeoutMs));
    const git = async (cwd: string, args: string[]) => this.exec('git', ['-C', cwd, ...args], { env: this.wEnv(), timeoutMs: VERIFY_GIT_TIMEOUT_MS });
    return replayVerifyPatch({ git, linkDeps: (wt) => this.linkSharedDeps(wt) }, worktree, baseSha, headSha, allowedFiles, verifyCommands, { timeoutMs, ...(cmdTimeoutMs ? { cmdTimeoutMs } : {}) });
  }
  hasPendingDrop(worktree: string, branch: string, expectedSha?: Sha40): boolean {
    const drop = this.pendingDrop.get(path.resolve(worktree));
    return Boolean(drop && !fs.existsSync(worktree) && drop.branch === branch && (!expectedSha || drop.head === expectedSha));
  }
  restorePendingDrop(worktree: string, drop: { common: string; branch: string; head: Sha40 }): void {
    this.pendingDrop.set(path.resolve(worktree), drop);
  }
  private async dropVerifiedBranch(common: string, branch: string, expectedHead: string, guard?: () => boolean | string[]): Promise<RemoveWorktreeResult> {
    const cwd = path.dirname(common), ref = await this.exec('git', ['--git-dir', common, 'rev-parse', '--verify', `refs/heads/${branch}`], { env: this.wEnv(), cwd });
    if (ref.code !== 0 || ref.stdout.trim() !== expectedHead) return { removed: false, error: 'branch head changed before drop' };
    const listRun = await this.exec('git', ['--git-dir', common, 'worktree', 'list', '--porcelain'], { env: this.wEnv(), cwd });
    if (listRun.code !== 0) return { removed: false, deferred: true, error: listRun.stderr.trim() || 'worktree list failed' };
    if (listRun.stdout.split(/\r?\n/).some((l) => l.trim() === `branch refs/heads/${branch}`)) return { removed: false, error: 'branch checked out in another worktree' };
    if (guard && guard() === false) return { removed: false, deferred: true, error: 'auth_revoked' };
    const dropped = await this.exec('git', ['--git-dir', common, 'update-ref', '-d', `refs/heads/${branch}`, expectedHead], { env: this.wEnv(), cwd });
    if (dropped.code === 0) return { removed: true };
    const after = await this.exec('git', ['--git-dir', common, 'rev-parse', '--verify', `refs/heads/${branch}`], { env: this.wEnv(), cwd });
    if (after.code === 0 && after.stdout.trim() !== expectedHead) return { removed: false, error: 'branch head changed before drop' };
    return { removed: false, deferred: true, error: dropped.stderr.trim() || 'branch drop failed' };
  }
  async removeWorktreeSafe(host: string, worktree: string, branch: string, expectedSha?: Sha40, allowedIgnored?: string[], guard?: () => boolean | string[], onPendingDrop?: (drop: { common: string; branch: string; head: Sha40 }) => void, forceDirty = false, keepBranch = false): Promise<RemoveWorktreeResult> {
    const allowed = allowedIgnored ?? this.cfg.gc.allowed_ignored_dirs;
    if (host !== 'local') {
      if (keepBranch && this.cfg.runner.command !== 'builtin') return { removed: false, error: 'external_runner_keep_branch_unsupported' };
      const g0 = guard ? guard() : true;
      if (g0 === false) return { removed: false, error: 'auth_revoked' };
      const r = await this.runner('gc', { host, worktree, branch, target_branch: this.cfg.tracker.target_branch, ...(expectedSha ? { expected_sha: expectedSha } : {}), ...(forceDirty ? { force_dirty: true } : {}), ...(keepBranch ? { keep_branch: true } : {}), allowed_ignored_dirs: Array.isArray(g0) ? g0 : allowed, extra_allowed_ignored_dirs: this.cfg.gc.extra_allowed_ignored_dirs });
      if (r.timedOut) return { removed: false, deferred: true, error: 'gc timeout' };
      const d = parseJson(r.stdout);
      if (d && typeof d === 'object' && typeof d.removed === 'boolean') return d.removed && r.code === 0 ? { removed: true } : { removed: false, ...(d.deferred ? { deferred: true } : {}), error: typeof d.error === 'string' ? d.error : 'remote gc failed' };
      return { removed: false, error: (r.stderr || r.stdout || 'remote gc failed').trim() };
    }
    const key = path.resolve(worktree), drop = this.pendingDrop.get(key);
    if (!fs.existsSync(worktree)) {
      if (keepBranch) return { removed: true };
      if (drop && drop.branch === branch) {
        if (expectedSha && drop.head !== expectedSha) return { removed: false, error: 'branch head mismatch' };
        const pd = { common: drop.common, branch: drop.branch, head: drop.head as Sha40 };
        if (guard && guard() === false) return { removed: false, deferred: true, error: 'auth_revoked', pending_drop: pd };
        const r = await this.dropVerifiedBranch(drop.common, branch, drop.head, guard);
        if (r.removed) this.pendingDrop.delete(key);
        return r.removed ? r : { ...r, pending_drop: pd };
      }
    }
    const view = await this.inspectWorktree(host, worktree, allowed);
    if (!view.head_sha || (expectedSha && view.head_sha !== expectedSha) || (!forceDirty && (!view.clean || view.stash_count !== 0 || view.extra_ignored.length))) return { removed: false, error: 'blocked by worktree inspection' };
    const commonRun = await this.exec('git', ['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { env: this.wEnv() });
    if (commonRun.code !== 0) { const e = commonRun.stderr.trim(); return LOCK_RE.test(e) ? { removed: false, deferred: true, error: e } : { removed: false, error: e || 'git-common-dir failed' }; }
    const common = commonRun.stdout.trim(), cwd = path.dirname(common);
    const listRun = await this.exec('git', ['--git-dir', common, 'worktree', 'list', '--porcelain'], { env: this.wEnv(), cwd });
    const entry = listRun.code === 0 ? parseWtEntry(listRun.stdout, worktree) : { registered: false, isMain: false, branch: null };
    if (!entry.registered || entry.isMain || entry.branch !== branch) return { removed: false, error: 'worktree or branch mismatch' };
    const trk = await this.exec('git', ['-C', worktree, 'ls-files', '-z'], { env: this.wEnv() });
    if (trk.code !== 0) return { removed: false, error: 'ls-files failed' };
    const ign = await this.exec('git', ['-C', worktree, 'status', '--porcelain', '--ignored=matching', '-z'], { env: this.wEnv() });
    if (ign.code !== 0) return { removed: false, error: 'ignored check failed' };
    const g2 = guard ? guard() : true;
    if (g2 === false) return { removed: false, error: 'auth_revoked' };
    if (!forceDirty && Array.isArray(g2) && extraIgnored(ign.stdout, g2, worktree, this.cfg.gc.extra_allowed_ignored_dirs).length) return { removed: false, error: 'blocked by worktree inspection' };
    const linkError = detachLinks(worktree, new Set(trk.stdout.split('\0').filter(Boolean))); if (linkError) return { removed: false, deferred: true, error: linkError };
    const pd = { common, branch, head: view.head_sha };
    if (!keepBranch) onPendingDrop?.(pd);
    const rmArgs = ['--git-dir', common, 'worktree', 'remove', ...(forceDirty ? ['--force'] : []), '--', worktree];
    const removed = await this.exec('git', rmArgs, { env: this.wEnv(), cwd });
    if (removed.code !== 0) {
      const gone = !fs.existsSync(worktree);
      if (keepBranch && gone) return { removed: true };
      if (!keepBranch && gone) this.pendingDrop.set(key, pd);
      const e = (removed.stderr || removed.stdout || (removed.timedOut ? 'worktree remove timeout' : 'worktree remove failed')).trim();
      return LOCK_RE.test(e) || removed.timedOut || gone ? { removed: false, deferred: true, error: e, ...(!keepBranch && gone ? { pending_drop: pd } : {}) } : { removed: false, error: e };
    }
    if (keepBranch) return { removed: true };
    this.pendingDrop.set(key, pd);
    if (guard && guard() === false) return { removed: false, deferred: true, error: 'auth_revoked', pending_drop: pd };
    const res = await this.dropVerifiedBranch(common, branch, view.head_sha, guard);
    if (res.removed) this.pendingDrop.delete(key);
    return res.removed ? res : { ...res, pending_drop: pd };
  }
}
export function createAdapter(config: HufuConfig, deps?: AdapterDeps): RunnerAdapter { return new LocalRunnerAdapter(config, deps); }
