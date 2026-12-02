import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeLocalHost } from './admission.ts';
import { buildRemoteRunnerEnv, buildWorkerEnv } from './env.ts';
import { isSha40, isValidTrackerProject, SHA40_RE, type DispatchObservation, type DispatchRequest, type ExecutorSpec, type HostHealthSnapshot, type HufuConfig, type MrDetail, type PublishMrResult, type RemoveWorktreeResult, type RunnerAdapter, type Sha40, type TrackerSnapshot, type WorktreeInspection } from './types.ts';
import { codexReviewArgs, dispatchCommandMark, hasDispatchMark, PRESETS, readPidFile, readProcessCommand, redactRunnerText } from './runner-shared.ts';
import { remoteHost } from './workspace.ts';
export { buildWorkerEnv } from './env.ts';
export { CODEX_REVIEW_ARGS_POSIX, CODEX_REVIEW_ARGS_WINDOWS, codexReviewArgs, dispatchCommandMark } from './runner-shared.ts';
const CI_MAP: Record<string, TrackerSnapshot['ci_state']> = { created: 'pending', pending: 'pending', waiting_for_resource: 'pending', preparing: 'pending', scheduled: 'pending', manual: 'pending', running: 'running', success: 'success', failed: 'failed', canceled: 'failed', cancelled: 'failed' };
const LOCK_RE = /EPERM|EBUSY|EACCES|being used|Permission denied|resource busy|cannot access/i;
const KINDS = new Set(['started', 'ask', 'done', 'error']), CODES = new Set(['QUOTA_FREEZE', 'SPAWN_FAIL', 'UNSUPPORTED', 'CANCEL_UNKNOWN', 'INFRA_TIMEOUT', 'INFRA_SLOTS_FULL', 'INFRA_MAX_TURNS']);
export type RunResult = { code: number | null; stdout: string; stderr: string; timedOut?: boolean };
export type RunnerExec = (bin: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<RunResult>;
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
function defaultProbePid(pid: number): boolean | 'unknown' {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH' ? false : 'unknown'; }
}
const shaOf = (v: unknown): Sha40 | null => (isSha40(v) ? v : null), parseJson = (t: string): any => { try { return JSON.parse(t); } catch { return undefined; } };
export function parseGlabMrOutput(jsonText: string, targetTip?: string): TrackerSnapshot {
  const doc = parseJson(jsonText), pipe = doc?.head_pipeline ?? doc?.pipeline ?? {}, st = doc?.state;
  return {
    schema_version: 1, kind: 'gitlab', project: String(doc?.references?.full ?? doc?.project_path ?? ''), iid: Number(doc?.iid ?? 0), url: String(doc?.web_url ?? ''),
    state: st === 'opened' || st === 'merged' || st === 'closed' ? st : 'unknown',
    source_sha: doc ? shaOf(doc.diff_refs?.head_sha) ?? shaOf(doc.sha) : null, result_sha: doc ? shaOf(doc.squash_commit_sha) ?? shaOf(doc.merge_commit_sha) ?? shaOf(doc.rebase_commit_sha) : null,
    target_tip: shaOf(targetTip) ?? shaOf(doc?.target_tip) ?? shaOf(doc?.target_branch_sha), ci_state: doc ? CI_MAP[String(pipe.status ?? '')] ?? 'unknown' : 'unknown', ci_head_sha: doc ? shaOf(pipe.sha) : null,
  };
}
const GH_FAIL = new Set(['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED']);
const GH_RUN = new Set(['PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED', 'WAITING']);
const GH_OK = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const GH_MR: Record<string, TrackerSnapshot['state']> = { OPEN: 'opened', MERGED: 'merged', CLOSED: 'closed' };
const ghUp = (v: unknown) => typeof v === 'string' ? v.trim().toUpperCase() : '';
function ghCi(doc: any, source: Sha40 | null): Pick<TrackerSnapshot, 'ci_state' | 'ci_head_sha'> {
  const roll = Array.isArray(doc?.statusCheckRollup) ? doc.statusCheckRollup as any[] : [];
  const rank = (item: any): TrackerSnapshot['ci_state'] => {
    const primary = [ghUp(item?.conclusion), ghUp(item?.state)].filter(Boolean);
    const vals = primary.length ? primary : [ghUp(item?.status)].filter(Boolean);
    if (vals.some((v) => GH_FAIL.has(v))) return 'failed';
    if (vals.some((v) => GH_RUN.has(v))) return 'running';
    if (vals.length > 0 && vals.every((v) => GH_OK.has(v))) return 'success';
    return 'unknown';
  };
  const marks = roll.map(rank);
  const ci_state: TrackerSnapshot['ci_state'] = !doc || marks.length === 0 ? 'unknown' : marks.some((m) => m === 'failed') ? 'failed' : marks.some((m) => m === 'running') ? 'running' : marks.every((m) => m === 'success') ? 'success' : 'unknown';
  return { ci_state, ci_head_sha: ci_state === 'unknown' ? null : source };
}
export function parseGhPrOutput(jsonText: string, targetTip?: string): TrackerSnapshot {
  const doc = parseJson(jsonText), source_sha = shaOf(doc?.headRefOid);
  return {
    schema_version: 1, kind: 'github', project: '', iid: Number(doc?.number ?? 0), url: String(doc?.url ?? ''),
    state: GH_MR[typeof doc?.state === 'string' ? doc.state : ''] ?? 'unknown', source_sha, result_sha: shaOf(doc?.mergeCommit?.oid),
    target_tip: shaOf(targetTip) ?? shaOf(doc?.baseRefOid), ...ghCi(doc, source_sha),
  };
}
export function defaultExec(bin: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', done = false; const finish = (r: RunResult) => { if (!done) { done = true; resolve(r); } };
    const child = spawn(bin, args, { shell: false, windowsHide: true, cwd: opts.cwd, env: opts.env });
    const timer = opts.timeoutMs ? setTimeout(() => { try { child.kill(); } catch {} finish({ code: null, stdout, stderr, timedOut: true }); }, opts.timeoutMs) : undefined;
    child.stdout?.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr?.setEncoding('utf8').on('data', (c) => { stderr += c; });
    child.on('error', (err) => { if (timer) clearTimeout(timer); finish({ code: null, stdout, stderr: stderr + String((err as Error).message) }); });
    child.on('close', (code) => { if (timer) clearTimeout(timer); finish({ code, stdout, stderr }); });
  });
}
const cliOf = (cli: string, args: string[]): [string, string[]] => /\.(?:mjs|cjs|js)$/i.test(cli) ? [process.execPath, [cli, ...args]] : [cli, args];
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
function extraIgnored(payload: string, allow: readonly string[], root: string): string[] {
  const found: string[] = [], allowBuildInfo = ['dist', 'build', '.cache'].some((name) => allow.includes(name));
  for (const rec of payload.split('\0')) {
    if (!rec.startsWith('!! ')) continue;
    const raw = rec.slice(3), clean = raw.replace(/\/+$/, '');
    if (!clean) continue;
    const parts = clean.split('/'), name = parts.pop()!;
    if (parts.some((p) => allow.includes(p)) || (allowBuildInfo && raw.endsWith('.tsbuildinfo'))) continue;
    if (allow.includes(name)) {
      if (raw.endsWith('/') || (!parts.length && (name === '.coverage' || name === '.eslintcache'))) continue;
      // Git can report a directory symlink or junction without a trailing slash.
      try { if (fs.statSync(path.join(root, clean)).isDirectory()) continue; } catch { /* keep unverifiable entries */ }
    }
    found.push(clean);
  }
  return found;
}
function normWtPath(p: string): string {
  const abs = path.resolve(p);
  let real = abs;
  try { real = fs.realpathSync.native(abs); } catch { /* path may not exist yet */ }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}
function parseWtEntry(porcelain: string, target: string): { registered: boolean; isMain: boolean; branch: string | null } {
  const want = normWtPath(target), blocks = porcelain.trim().split(/\r?\n\r?\n/);
  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i]!.split(/\r?\n/), wtLine = lines.find((l) => l.startsWith('worktree '));
    if (wtLine && normWtPath(wtLine.slice(9)) === want) { const b = lines.find((l) => l.startsWith('branch ')); return { registered: true, isMain: i === 0, branch: b ? b.slice(7).replace(/^refs\/heads\//, '') : null }; }
  }
  return { registered: false, isMain: false, branch: null };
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
const HUFU_DIRTY_OK = /^\?\? \.hufu\/(?:(?:STATE|HANDOFF)\.md|handoffs\/[0-9a-f]{6,24}\.md|states\/[A-Za-z0-9._-]{1,48}\.md)$/;
const BAD_BRANCH = /^$|^[-/]|[\s\x00-\x20\x7f~^:?*\\\[]|\.\.|@\{|\/\/|[/.]$|(?:^|\/)\.|\.lock(?:\/|$)/;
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
export class LocalRunnerAdapter implements RunnerAdapter {
  private readonly receipts = new Map<string, string>(); private readonly pendingDrop = new Map<string, { common: string; branch: string; head: string }>();
  private readonly ownReqFiles = new Set<string>();
  private reqDir: string | null = null;
  private readonly cfg: HufuConfig; private readonly exec: RunnerExec; private readonly timeoutMs: number | undefined; private readonly baseEnv: NodeJS.ProcessEnv; private readonly repoDir: string;
  private readonly platform: NodeJS.Platform; private readonly readProcessCommand: (pid: number) => string | null; private readonly probePid: (pid: number) => boolean | 'unknown';
  constructor(cfg: HufuConfig, deps: AdapterDeps = {}) {
    this.cfg = cfg; this.exec = deps.exec ?? defaultExec; this.timeoutMs = deps.timeoutMs; this.baseEnv = deps.baseEnv ?? {}; this.repoDir = deps.repoDir ?? process.cwd();
    this.platform = deps.platform ?? process.platform; this.readProcessCommand = deps.readProcessCommand ?? readProcessCommand; this.probePid = deps.probePid ?? defaultProbePid;
  }
  private wEnv() { return buildWorkerEnv({ ...process.env, ...this.baseEnv }); }
  private gitReadEnv() { return { ...process.env, ...this.baseEnv, GIT_TERMINAL_PROMPT: '0' }; }
  private roEnv(passthrough?: readonly string[]) { return buildRemoteRunnerEnv({ ...process.env, ...this.baseEnv }, passthrough); }
  private tRun(args: string[], cli = this.cfg.tracker.cli, timeoutMs?: number, cwd?: string) { const [bin, full] = cliOf(cli, args); return this.exec(bin, full, { cwd, env: { ...process.env, ...this.baseEnv }, timeoutMs: timeoutMs ?? this.timeoutMs ?? 20000 }); }
  private trackerCli(kind: 'gitlab' | 'github') { const cli = this.cfg.tracker.cli, custom = cli && cli !== 'auto' && cli !== 'git'; return kind === 'github' ? (custom ? cli : 'gh') : (custom ? cli : 'glab'); }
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
  private encProject(project: string): string {
    return project.split('/').map((seg) => encodeURIComponent(seg)).join('/');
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
  private async runner(op: string, payload: Record<string, unknown>, cwd?: string): Promise<RunResult> {
    const file = path.join(this.reqTmpDir(), `hufu-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const host = typeof payload.host === 'string' ? payload.host : '';
    const remote = Boolean(host && host !== 'local');
    const { bin, baseArgs, builtin } = this.resolveRunner(host);
    const extraEnv: NodeJS.ProcessEnv = {};
    if (builtin && this.cfg.runner.families) extraEnv.HUFU_RUNNER_FAMILIES_JSON = JSON.stringify(this.cfg.runner.families);
    if (builtin && remote && this.cfg.runner.ssh_hosts) extraEnv.HUFU_SSH_HOSTS_JSON = JSON.stringify(this.cfg.runner.ssh_hosts);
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
    const timeoutMs = this.timeoutMs ?? (op === 'publish-branch' ? 140_000 : remote && op === 'start' ? 45_000 : 20_000);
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
  async detectTracker(cwd: string): Promise<'gitlab' | 'github' | 'local'> {
    const configured = this.cfg.tracker.kind;
    if (configured !== 'auto') return configured;
    const res = await this.exec('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { env: this.gitReadEnv(), timeoutMs: this.timeoutMs });
    const url = res.code === 0 ? res.stdout.trim() : '';
    if (!url || (!url.includes('://') && !url.includes('@'))) return 'local';
    const hostName = remoteHost(url).split('/')[0] ?? '';
    return /github/i.test(hostName) ? 'github' : /gitlab/i.test(hostName) ? 'gitlab' : 'local';
  }
  async resolveRef(host: string, worktree: string, ref: string): Promise<Sha40 | null> {
    if (!ref) return null;
    if (host !== 'local') {
      const run = await this.runner('resolve-ref', { host, worktree, ref });
      if (run.timedOut || run.code !== 0) return null;
      return shaOf(parseJson(run.stdout)?.sha);
    }
    const dir = fs.existsSync(worktree) ? worktree : this.repoDir;
    if (!fs.existsSync(dir)) return null;
    const cands = (SHA40_RE.test(ref) || ref.startsWith('refs/') || ref === 'HEAD') ? [`${ref}^{commit}`] : [`refs/heads/${ref}^{commit}`, `${ref}^{commit}`];
    for (const target of cands) {
      const r = await this.exec('git', ['-C', dir, 'rev-parse', '--verify', target], { env: this.wEnv(), timeoutMs: this.timeoutMs });
      if (r.code === 0) return shaOf(r.stdout.trim());
    }
    return null;
  }
  async hostProbe(host: string): Promise<HostHealthSnapshot | null> {
    if (host === 'local') return probeLocalHost(this.repoDir, 'local');
    try {
      const run = await this.runner('host-probe', { host });
      if (run.timedOut || run.code !== 0) return null;
      return asHealth(host, parseJson(run.stdout));
    } catch { return null; }
  }
  private async linkSharedDeps(worktree: string): Promise<void> {
    for (const name of ['node_modules', '.venv']) {
      const src = path.join(this.repoDir, name), dst = path.join(worktree, name);
      try { if (!fs.statSync(src).isDirectory() || fs.lstatSync(dst, { throwIfNoEntry: false })) continue; } catch { continue; }
      const ig = await this.exec('git', ['-C', worktree, 'check-ignore', '-q', '--', `${name}/`], { env: this.wEnv(), timeoutMs: 5000 });
      if (ig.code === 0) { try { fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir'); } catch { /* ignore fs restriction */ } }
    }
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
  async probeTracker(project: string, iid: number): Promise<TrackerSnapshot> {
    const kind = await this.detectTracker(this.repoDir);
    if (kind === 'local') return { schema_version: 1, kind: 'local', project, iid, url: '', state: 'unknown', source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null };
    if (kind === 'github') {
      if (!isValidTrackerProject(project)) return { ...parseGhPrOutput(''), project, iid };
      const cli = this.trackerCli('github');
      const view = await this.tRun(['pr', 'view', String(iid), '-R', project, '--json', 'number,url,state,headRefOid,headRefName,baseRefOid,baseRefName,mergeCommit,statusCheckRollup'], cli);
      if (view.code !== 0) return { ...parseGhPrOutput(''), project, iid };
      const doc = parseJson(view.stdout);
      let snap = parseGhPrOutput(view.stdout); const base = String(doc?.baseRefName ?? '');
      if (!snap.target_tip && base) { const br = await this.tRun(['api', `repos/${this.encProject(project)}/branches/${encodeURIComponent(base)}`], cli); const tip = br.code === 0 ? shaOf(parseJson(br.stdout)?.commit?.sha) : null; if (tip) snap = parseGhPrOutput(view.stdout, tip); }
      return { ...snap, project, iid, target_branch: base || null, source_branch: String(doc?.headRefName ?? '') || null };
    }
    if (!isValidTrackerProject(project)) return { ...parseGlabMrOutput(''), project, iid };
    const cli = this.trackerCli('gitlab');
    const mr = await this.tRun(['mr', 'view', String(iid), '-R', project, '-F', 'json'], cli);
    if (mr.code !== 0) return { ...parseGlabMrOutput(''), project, iid };
    const doc = parseJson(mr.stdout);
    let snap = parseGlabMrOutput(mr.stdout); const rawMrTarget = String(doc?.target_branch ?? ''), mrTarget = rawMrTarget || this.cfg.tracker.target_branch;
    if (!snap.target_tip && mrTarget) { const br = await this.tRun(['api', `projects/${encodeURIComponent(project)}/repository/branches/${encodeURIComponent(mrTarget)}`], cli); const tip = br.code === 0 ? shaOf(parseJson(br.stdout)?.commit?.id) : null; if (tip) snap = parseGlabMrOutput(mr.stdout, tip); }
    return { ...snap, project, iid, target_branch: rawMrTarget || null, source_branch: String(doc?.source_branch ?? '') || null };
  }
  async findMrByBranch(project: string, sourceBranch: string, targetBranch: string) {
    const kind = await this.detectTracker(this.repoDir);
    if (kind === 'local' || !isValidTrackerProject(project) || !sourceBranch) return null;
    const gh = kind === 'github', cli = this.trackerCli(gh ? 'github' : 'gitlab');
    const pick = (stdout: string) => {
      const arr = parseJson(stdout);
      if (!Array.isArray(arr) || arr.length !== 1) return null;
      const x = arr[0];
      return gh
        ? { iid: Number(x.number), url: String(x.url ?? ''), source_sha: shaOf(x.headRefOid), target_branch: String(x.baseRefName ?? '') || null }
        : { iid: Number(x.iid), url: String(x.web_url ?? ''), source_sha: shaOf(x.diff_refs?.head_sha) ?? shaOf(x.sha), target_branch: String(x.target_branch ?? '') || null };
    };
    const argSets = gh
      ? [
          ['pr', 'list', '-R', project, '--state', 'open', '--head', sourceBranch, '--base', targetBranch, '--json', 'number,url,headRefOid,baseRefName'],
          ['pr', 'list', '-R', project, '--state', 'merged', '--head', sourceBranch, '--base', targetBranch, '--json', 'number,url,headRefOid,baseRefName'],
        ]
      : [
          ['mr', 'list', '-R', project, '--source-branch', sourceBranch, '--target-branch', targetBranch, '-F', 'json'],
          ['mr', 'list', '--merged', '-R', project, '--source-branch', sourceBranch, '--target-branch', targetBranch, '-F', 'json'],
        ];
    for (const args of argSets) {
      const r = await this.tRun(args, cli, 8000, this.repoDir);
      const hit = r.code === 0 ? pick(r.stdout) : null;
      if (hit) return hit;
    }
    return null;
  }
  private pushFailure(stderr: string, stdout: string): string {
    const hooks = new Set<string>(), diagnostics: string[] = [];
    let refused = false;
    // Git reports a silent pre-push failure as a generic push error on stderr.
    for (const line of stderr.split(/\r?\n/)) {
      const event = line.startsWith('{"event":') ? parseJson(line) : null;
      if (typeof event?.sid !== 'string') { diagnostics.push(line); continue; }
      if (!Number.isInteger(event.child_id)) continue;
      const child = `${event.sid}:${event.child_id}`;
      if (event.event === 'child_start' && event.hook_name === 'pre-push') hooks.add(child);
      if (event.event === 'child_exit' && hooks.has(child) && Number.isInteger(event.code) && event.code !== 0) refused = true;
    }
    const message = diagnostics.join('\n').trim() || stdout.trim();
    return refused ? `pre-push hook declined${message ? `\n${message}` : ''}` : message;
  }
  async publishMr(host: string, worktree: string, project: string, branch: string, targetBranch: string, expectedSha: Sha40, title: string, body: string, guard?: () => boolean): Promise<PublishMrResult> {
    const revoked = { ok: false, code: 'failed', error: 'auth_revoked' } as const;
    const kind = await this.detectTracker(this.repoDir);
    if (kind === 'local') return { ok: false, code: 'unsupported', error: 'local tracker does not support merge requests' };
    if (!isValidTrackerProject(project) || BAD_BRANCH.test(branch) || BAD_BRANCH.test(targetBranch) || !isSha40(expectedSha)) {
      return { ok: false, code: 'failed', error: 'invalid project, branch or expected_sha' };
    }
    if (guard && !guard()) return revoked;
    const view = await this.inspectWorktree(host, worktree);
    if (!view.clean) return { ok: false, code: 'dirty', error: 'worktree is not clean' };
    if (view.head_sha !== expectedSha) return { ok: false, code: 'head_mismatch', error: 'worktree HEAD differs from reviewed SHA' };

    let pushError = '';
    if (host === 'local') {
      const env: NodeJS.ProcessEnv = this.gitReadEnv(), ref = `refs/heads/${branch}`;
      delete env.HUFU_WORKER;
      delete env.HUFU_DISABLE_HOOKS;
      const source = await this.exec('git', ['-C', worktree, 'rev-parse', '--verify', ref], { env, timeoutMs: this.timeoutMs });
      if (source.code !== 0 || source.stdout.trim() !== expectedSha) return { ok: false, code: 'head_mismatch', error: 'branch differs from reviewed SHA' };
      if (guard && !guard()) return revoked;
      const r = await this.exec('git', ['-C', worktree, 'push', '-u', 'origin', `${ref}:${ref}`], { env: { ...env, GIT_TRACE2_EVENT: '2' }, timeoutMs: this.timeoutMs ?? 120_000 });
      if (r.code !== 0) pushError = this.pushFailure(r.stderr, r.stdout) || (r.timedOut ? 'git push timed out' : 'git push failed');
    } else {
      if (guard && !guard()) return revoked;
      const r = await this.runner('publish-branch', { host, worktree, branch, expected_sha: expectedSha });
      const pushed = r.timedOut ? null : parseJson(r.stdout);
      if (r.code === 0 && (pushed?.code === 'dirty' || pushed?.code === 'head_mismatch')) return { ok: false, code: pushed.code, error: pushed.error };
      if (r.code !== 0 || pushed?.ok !== true) pushError = String(pushed?.error || r.stderr || (r.timedOut ? 'remote git push timed out' : 'remote git push failed'));
    }
    if (pushError) {
      const error = redactRunnerText(pushError).slice(0, 500);
      if (/pre-push|hook declined/i.test(pushError)) return { ok: false, code: 'hook_failed', error };
      if (/permission (?:to .* )?denied|authentication failed|could not read username/i.test(pushError)) {
        return { ok: false, code: 'push_auth', error, guidance: '运行 doctor 或 hufu-setup 配置执行主机的 Git 推送权限，或手工推送后调用 hufu_bind_mr。' };
      }
      return { ok: false, code: 'failed', error };
    }

    const mrHeadMismatch = { ok: false, code: 'head_mismatch', error: 'merge request source differs from reviewed SHA' } as const;
    const find = async () => {
      const hit = await this.findMrByBranch(project, branch, targetBranch);
      if (hit?.source_sha && hit.source_sha !== expectedSha) return mrHeadMismatch;
      return hit && Number.isInteger(hit.iid) && hit.iid > 0 && hit.url ? { ok: true, iid: hit.iid, url: hit.url } : null;
    };
    const existing = await find();
    if (existing) return existing;
    if (guard && !guard()) return revoked;
    const gh = kind === 'github';
    const endpoint = gh ? `repos/${this.encProject(project)}/pulls` : `projects/${encodeURIComponent(project)}/merge_requests`;
    const args = gh ? ['-f', `title=${title}`, '-f', `head=${branch}`, '-f', `base=${targetBranch}`, '-f', `body=${body}`]
      : ['-f', `source_branch=${branch}`, '-f', `target_branch=${targetBranch}`, '-f', `title=${title}`, '-f', `description=${body}`];
    const res = await this.tRun(['api', '-X', 'POST', endpoint, ...args], this.trackerCli(kind), undefined, this.repoDir);
    if (res.code === 0) {
      const data = parseJson(res.stdout), iid = gh ? data?.number : data?.iid, url = gh ? data?.html_url : data?.web_url;
      const sourceSha = gh ? shaOf(data?.head?.sha) : shaOf(data?.diff_refs?.head_sha) ?? shaOf(data?.sha);
      if (sourceSha && sourceSha !== expectedSha) return mrHeadMismatch;
      if (Number.isInteger(iid) && iid > 0 && typeof url === 'string' && url) return { ok: true, iid, url };
      return { ok: false, code: 'failed', error: 'invalid tracker response' };
    }
    const failure = [res.stderr, res.stdout].filter(Boolean).join('\n').trim();
    if (/already (?:exists|open|been taken)/i.test(failure)) { const hit = await find(); if (hit) return hit; }
    const error = redactRunnerText(failure).slice(0, 500) || 'tracker API request failed';
    if (/\b(?:401|403|unauthorized|forbidden)\b|bad credentials|authentication failed|auth login/i.test(failure)) {
      return { ok: false, code: 'tracker_auth', error, guidance: `在控制面执行 ${gh ? 'gh' : 'glab'} auth login 后重试。` };
    }
    return { ok: false, code: 'failed', error };
  }
  async fetchMrDetail(project: string, iid: number): Promise<MrDetail | null> {
    const kind = await this.detectTracker(this.repoDir);
    if (kind === 'local' || !isValidTrackerProject(project)) return null;
    if (kind === 'github') {
      const r = await this.tRun(['pr', 'view', String(iid), '-R', project, '--json', 'number,title,state,url,body,headRefName,headRefOid,baseRefName,files,statusCheckRollup'], this.trackerCli('github'), 8000);
      const d = r.code === 0 ? parseJson(r.stdout) : null;
      if (!d || typeof d !== 'object') return null;
      const snap = parseGhPrOutput(r.stdout);
      const files = (Array.isArray(d.files) ? d.files : []).slice(0, 40).map((f: any) => ({ path: String(f.path ?? ''), added: Number(f.additions ?? 0), removed: Number(f.deletions ?? 0) }));
      const jobs = (Array.isArray(d.statusCheckRollup) ? d.statusCheckRollup : []).slice(0, 30).map((j: any) => ({ name: String(j.name ?? j.context ?? 'check'), status: String(j.conclusion ?? j.state ?? j.status ?? 'unknown').toLowerCase() }));
      return { iid, title: String(d.title ?? ''), state: snap.state, description: String(d.body ?? '').slice(0, 2000), web_url: String(d.url ?? ''), source_branch: String(d.headRefName ?? ''), target_branch: String(d.baseRefName ?? ''), head_sha: snap.source_sha, ci_state: snap.ci_state, jobs, files, additions: files.reduce((s: number, f: { added?: number }) => s + (f.added ?? 0), 0), deletions: files.reduce((s: number, f: { removed?: number }) => s + (f.removed ?? 0), 0) };
    }
    const cli = this.trackerCli('gitlab');
    const [mr, ch] = await Promise.all([
      this.tRun(['mr', 'view', String(iid), '-R', project, '-F', 'json'], cli, 8000),
      this.tRun(['api', `projects/${encodeURIComponent(project)}/merge_requests/${iid}/changes`], cli, 8000),
    ]);
    const d = mr.code === 0 ? parseJson(mr.stdout) : null;
    if (!d || typeof d !== 'object') return null;
    const snap = parseGlabMrOutput(mr.stdout), cDoc = ch.code === 0 ? parseJson(ch.stdout) : null;
    const rawFiles = Array.isArray(cDoc?.changes) ? cDoc.changes : [];
    const files = rawFiles.slice(0, 40).map((f: any) => {
      let added = 0, removed = 0;
      for (const ln of String(f.diff ?? '').split(/\r?\n/)) { if (ln.startsWith('+') && !ln.startsWith('+++')) added++; else if (ln.startsWith('-') && !ln.startsWith('---')) removed++; }
      return { path: String(f.new_path ?? f.old_path ?? ''), added, removed, status: f.new_file ? 'added' : f.deleted_file ? 'deleted' : f.renamed_file ? 'renamed' : 'modified' };
    });
    const jobsRaw = Array.isArray(d.head_pipeline?.jobs) ? d.head_pipeline.jobs : [];
    const jobs = jobsRaw.slice(0, 30).map((j: any) => ({ name: String(j.name ?? 'job'), status: String(j.status ?? 'unknown'), stage: typeof j.stage === 'string' ? j.stage : undefined }));
    return { iid, title: String(d.title ?? ''), state: snap.state, description: String(d.description ?? '').slice(0, 2000), web_url: String(d.web_url ?? ''), source_branch: String(d.source_branch ?? ''), target_branch: String(d.target_branch ?? ''), head_sha: snap.source_sha, ci_state: snap.ci_state, jobs, files, additions: files.reduce((s: number, f: { added?: number }) => s + (f.added ?? 0), 0), deletions: files.reduce((s: number, f: { removed?: number }) => s + (f.removed ?? 0), 0) };
  }
  async mergeMr(project: string, iid: number, expectedSha: Sha40, guard?: () => boolean): Promise<{ merged: boolean; error?: string }> {
    const kind = await this.detectTracker(this.repoDir);
    if (kind === 'local') return { merged: false, error: 'local tracker uses mergeLocal' };
    if (!isValidTrackerProject(project)) return { merged: false, error: 'invalid tracker project' };
    if (guard && !guard()) return { merged: false, error: 'auth_revoked' };
    if (kind === 'github') {
      const res = await this.tRun(['pr', 'merge', String(iid), '-R', project, '--match-head-commit', expectedSha, '--merge'], this.trackerCli('github'));
      return res.code === 0 ? { merged: true } : { merged: false, error: (res.stderr || res.stdout || 'merge failed').trim() };
    }
    const res = await this.tRun(['mr', 'merge', String(iid), '-R', project, '--sha', expectedSha, '-y'], this.trackerCli('gitlab'));
    return res.code === 0 ? { merged: true } : { merged: false, error: (res.stderr || res.stdout || 'merge failed').trim() };
  }
  async mergeLocal(host: string, worktree: string, branch: string, targetBranch: string, expectedSha: Sha40, guard?: () => boolean): Promise<{ merged: boolean; error?: string }> {
    if (host !== 'local') {
      if (guard && !guard()) return { merged: false, error: 'auth_revoked' };
      const r = await this.runner('merge-local', { host, worktree, branch, target_branch: targetBranch, expected_sha: expectedSha });
      const d = !r.timedOut ? parseJson(r.stdout) : undefined;
      if (d && typeof d === 'object' && typeof d.merged === 'boolean') {
        if (d.merged === true && r.code === 0) return { merged: true };
        const error = typeof d.error === 'string' && d.error ? d.error : (r.stderr || r.stdout || 'merge-local failed').trim();
        return { merged: false, error: error || 'merge-local failed' };
      }
      return { merged: false, error: (r.stderr || r.stdout || (r.timedOut ? 'merge-local timeout' : 'merge-local failed')).trim() || 'merge-local failed' };
    }
    const git = (args: string[], cwd?: string) => this.exec('git', args, { env: this.wEnv(), timeoutMs: this.timeoutMs, ...(cwd ? { cwd } : {}) });
    const head = await git(['-C', worktree, 'rev-parse', 'HEAD']);
    if (head.code !== 0 || head.stdout.trim() !== expectedSha) return { merged: false, error: 'worktree head mismatch' };
    const commonRun = await git(['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (commonRun.code !== 0) return { merged: false, error: commonRun.stderr.trim() || 'git-common-dir failed' };
    const common = commonRun.stdout.trim();
    const listRun = await git(['--git-dir', common, 'worktree', 'list', '--porcelain'], path.dirname(common));
    if (listRun.code !== 0) return { merged: false, error: listRun.stderr.trim() || 'worktree list failed' };
    const mainLine = (listRun.stdout.trim().split(/\r?\n\r?\n/)[0] ?? '').split(/\r?\n/).find((l) => l.startsWith('worktree '));
    const mainDir = mainLine ? mainLine.slice(9).trim() : '';
    const entry = parseWtEntry(listRun.stdout, worktree);
    if (!mainDir || !entry.registered || entry.isMain) return { merged: false, error: entry.isMain ? 'refuses main worktree' : 'worktree not registered' };
    if (entry.branch !== branch) return { merged: false, error: 'worktree branch mismatch' };
    const brSha = await git(['--git-dir', common, 'rev-parse', '--verify', `refs/heads/${branch}`], path.dirname(common));
    if (brSha.code !== 0 || brSha.stdout.trim() !== expectedSha) return { merged: false, error: 'branch head mismatch' };
    const st = await git(['-C', mainDir, 'status', '--porcelain', '-uall', '--', '.']);
    if (st.code !== 0) return { merged: false, error: st.stderr.trim() || 'status failed' };
    const dirtyLines = st.stdout.split(/\r?\n/).filter((l) => l.trim() !== '' && !HUFU_DIRTY_OK.test(l));
    if (dirtyLines.length > 0) return { merged: false, error: 'main worktree is dirty' };
    const br = await git(['-C', mainDir, 'rev-parse', '--abbrev-ref', 'HEAD']);
    if (br.code !== 0 || br.stdout.trim() !== targetBranch) return { merged: false, error: 'target branch mismatch' };
    if (guard && !guard()) return { merged: false, error: 'auth_revoked' };
    const merged = await git(['-C', mainDir, 'merge', '--no-ff', '-m', `Merge branch '${branch}'`, '--', expectedSha]);
    if (merged.code === 0) return { merged: true };
    if (fs.existsSync(path.join(common, 'MERGE_HEAD'))) await git(['-C', mainDir, 'merge', '--abort']).catch(() => null);
    return { merged: false, error: (merged.stderr || merged.stdout || 'merge failed').trim() };
  }
  async isAncestor(host: string, worktree: string, sha: Sha40, targetRef: string): Promise<boolean> {
    if (host !== 'local') {
      const r = await this.runner('is-ancestor', { host, worktree, sha, target_ref: targetRef });
      const d = !r.timedOut && r.code === 0 ? parseJson(r.stdout) : undefined;
      return d?.is_ancestor === true;
    }
    const dir = fs.existsSync(worktree) ? worktree : this.repoDir;
    if (!fs.existsSync(dir)) return false;
    const cands = SHA40_RE.test(targetRef) || targetRef.startsWith('refs/') || /^(?:HEAD|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD)(?:[~^].*)?$/.test(targetRef)
      ? [targetRef]
      : [`refs/heads/${targetRef}`, `refs/remotes/origin/${targetRef}`];
    for (const ref of cands) {
      const anc = await this.exec('git', ['-C', dir, 'merge-base', '--is-ancestor', sha, ref], { env: this.wEnv(), timeoutMs: this.timeoutMs });
      if (anc.code === 0) return true;
    }
    return false;
  }
  async checkMergeBase(host: string, worktree: string, headSha: Sha40, targetTip: Sha40, mrIid?: number) {
    if (host !== 'local') {
      const r = await this.runner('merge-base', { host, worktree, head_sha: headSha, target_tip: targetTip, ...(mrIid != null ? { mr_iid: mrIid } : {}) });
      const d = !r.timedOut && r.code === 0 ? parseJson(r.stdout) : undefined;
      return { merge_base: shaOf(d?.merge_base), is_ancestor: d?.is_ancestor === true, ...(typeof d?.mr_head_contains === 'boolean' ? { mr_head_contains: d.mr_head_contains } : {}) };
    }
    const mb = await this.exec('git', ['-C', worktree, 'merge-base', headSha, targetTip], { env: this.wEnv() });
    const anc = await this.exec('git', ['-C', worktree, 'merge-base', '--is-ancestor', targetTip, headSha], { env: this.wEnv() });
    let mrContains: boolean | undefined;
    if (mrIid != null) { const f = await this.exec('git', ['-C', worktree, 'fetch', 'origin', `refs/merge-requests/${mrIid}/head`], { env: this.gitReadEnv(), timeoutMs: this.timeoutMs ?? 10000 }); if (f.code === 0) { const a = await this.exec('git', ['-C', worktree, 'merge-base', '--is-ancestor', headSha, 'FETCH_HEAD'], { env: this.wEnv() }); mrContains = a.code === 0; } }
    const mSha = mb.code === 0 ? mb.stdout.trim() : '';
    return { merge_base: isSha40(mSha) ? mSha : null, is_ancestor: anc.code === 0, mr_head_contains: mrContains };
  }
  async changedFilesOverlap(host: string, worktree: string, baseSha: Sha40, headA: Sha40, headB: Sha40): Promise<boolean | null> {
    if (![baseSha, headA, headB].every((sha) => typeof sha === 'string' && /^[0-9a-f]{40}$/i.test(sha))) return null;
    const base = baseSha.toLowerCase(), aHead = headA.toLowerCase(), bHead = headB.toLowerCase();
    if (host !== 'local') {
      const r = await this.runner('diff-overlap', { host, worktree, base_sha: base, head_a: aHead, head_b: bHead });
      const overlap = r.code === 0 && !r.timedOut ? parseJson(r.stdout)?.overlap : null;
      return typeof overlap === 'boolean' ? overlap : null;
    }
    const diff = (head: Sha40) => this.exec('git', ['-C', worktree, 'diff', '--no-renames', '--name-only', '-z', `${base}..${head}`, '--'], { env: this.wEnv(), timeoutMs: this.timeoutMs });
    const [a, b] = await Promise.all([diff(aHead), diff(bHead)]);
    if (a.code !== 0 || b.code !== 0) return null;
    const files = new Set(a.stdout.split('\0').filter(Boolean));
    return b.stdout.split('\0').some((file) => files.has(file));
  }
  async inspectWorktree(host: string, worktree: string, allowedIgnored?: string[]): Promise<WorktreeInspection> {
    const allowed = allowedIgnored ?? this.cfg.gc.allowed_ignored_dirs;
    if (host !== 'local') {
      const r = await this.runner('inspect', { host, worktree, allowed_ignored_dirs: allowed });
      const d = !r.timedOut && r.code === 0 ? parseJson(r.stdout) : undefined;
      if (!d || typeof d !== 'object') return { clean: false, head_sha: null, stash_count: -1, extra_ignored: [], status_text: (r.stderr || (r.timedOut ? 'inspect timeout' : 'inspect failed')).trim() };
      return { clean: d.clean === true, head_sha: shaOf(d.head_sha), stash_count: typeof d.stash_count === 'number' ? d.stash_count : -1, extra_ignored: Array.isArray(d.extra_ignored) ? d.extra_ignored.map(String) : [], status_text: typeof d.status_text === 'string' ? d.status_text : '', ...(d.missing === true ? { missing: true } : {}) };
    }
    if (!fs.existsSync(worktree)) {
      return { clean: false, missing: true, head_sha: null, stash_count: -1, extra_ignored: [], status_text: 'missing worktree' };
    }
    const git = (args: string[]) => this.exec('git', ['-C', worktree, ...args], { env: this.wEnv() });
    const [st, head, br, stash, ign] = await Promise.all([git(['status', '--porcelain', '--untracked-files=all']), git(['rev-parse', 'HEAD']), git(['rev-parse', '--abbrev-ref', 'HEAD']), git(['stash', 'list', '--format=%gs']), git(['status', '--porcelain', '--ignored=matching', '-z'])]);
    const h = head.code === 0 ? head.stdout.trim() : '', curBr = br.code === 0 ? br.stdout.trim() : '', ok = st.code === 0 && head.code === 0 && stash.code === 0 && ign.code === 0;
    const stashLines = stash.code === 0 ? stash.stdout.split(/\r?\n/).filter((l) => l.trim()) : [];
    const stashCnt = stash.code !== 0 ? -1 : curBr && curBr !== 'HEAD' ? stashLines.filter((l) => l.startsWith(`On ${curBr}:`) || l.startsWith(`WIP on ${curBr}:`)).length : stashLines.length;
    return { clean: ok && st.stdout.trim() === '', head_sha: isSha40(h) ? h : null, stash_count: stashCnt, extra_ignored: ign.code === 0 ? extraIgnored(ign.stdout, allowed, worktree) : [], status_text: st.stdout };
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
      const r = await this.runner('gc', { host, worktree, branch, target_branch: this.cfg.tracker.target_branch, ...(expectedSha ? { expected_sha: expectedSha } : {}), ...(forceDirty ? { force_dirty: true } : {}), ...(keepBranch ? { keep_branch: true } : {}), allowed_ignored_dirs: Array.isArray(g0) ? g0 : allowed });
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
    if (!forceDirty && Array.isArray(g2) && extraIgnored(ign.stdout, g2, worktree).length) return { removed: false, error: 'blocked by worktree inspection' };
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
