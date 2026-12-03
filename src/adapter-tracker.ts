import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { isSha40, isValidTrackerProject, SHA40_RE, type HufuConfig, type MergeBaseResult, type MrDetail, type PublishMrCode, type PublishMrResult, type Sha40, type TrackerSnapshot, type WorktreeInspection, type RunnerAdapter, type SshHostSpec, type TicketRecord } from './types.ts';
import { redactRunnerText } from './runner-shared.ts';
import { redactInlineDiff } from './env.ts';
import { parseOriginTracker, remoteHost } from './workspace.ts';
import type { RunResult, RunnerExec } from './adapter.ts';
import type { HufuStore } from './store.ts';

// Tracker 与 MR/合入操作：GitHub/GitLab 探针、MR 发布/合入、本地 tracker 合入，以及合入门禁依赖的 git 祖先关系查询。
const CI_MAP: Record<string, TrackerSnapshot['ci_state']> = { created: 'pending', pending: 'pending', waiting_for_resource: 'pending', preparing: 'pending', scheduled: 'pending', manual: 'pending', running: 'running', success: 'success', failed: 'failed', canceled: 'failed', cancelled: 'failed' };
/** probeTracker 的来源补充：源仓库路径与是否来自 fork；tracker 未回报时为 undefined / null。 */
export type TrackerProbe = TrackerSnapshot & { source_project?: string | null; forked?: boolean };
const shaOf = (v: unknown): Sha40 | null => (isSha40(v) ? v : null);
function parseJson(t: string): any {
  try { return JSON.parse(t); } catch { /* glab may prepend warnings */ }
  for (const { index } of t.matchAll(/^[\t ]*[{\[]/gm)) {
    try { return JSON.parse(t.slice(index)); } catch { /* skip warning prefixes */ }
  }
  return undefined;
}
export function parseGlabMrOutput(jsonText: string, targetTip?: string): TrackerSnapshot {
  const doc = parseJson(jsonText), pipe = doc?.head_pipeline ?? doc?.pipeline ?? {}, st = doc?.state, mergeStatus = doc?.detailed_merge_status ?? doc?.merge_status;
  return {
    schema_version: 1, kind: 'gitlab', project: String(doc?.references?.full ?? doc?.project_path ?? ''), iid: Number(doc?.iid ?? 0), url: String(doc?.web_url ?? ''),
    state: st === 'opened' || st === 'merged' || st === 'closed' ? st : 'unknown', merge_status: typeof mergeStatus === 'string' ? mergeStatus : null,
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
const cliOf = (cli: string, args: string[]): [string, string[]] => /\.(?:mjs|cjs|js)$/i.test(cli) ? [process.execPath, [cli, ...args]] : [cli, args];
// 以下三个 git 小工具由 adapter.ts（建/删工作树）与本地 tracker 合入共用，单一出处避免漂移。
export const BAD_BRANCH = /^$|^[-/]|[\s\x00-\x20\x7f~^:?*\\\[]|\.\.|@\{|\/\/|[/.]$|(?:^|\/)\.|\.lock(?:\/|$)/;
export function normWtPath(p: string): string {
  const abs = path.resolve(p);
  let real = abs;
  try { real = fs.realpathSync.native(abs); } catch { /* path may not exist yet */ }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}
export function parseWtEntry(porcelain: string, target: string): { registered: boolean; isMain: boolean; branch: string | null } {
  const want = normWtPath(target), blocks = porcelain.trim().split(/\r?\n\r?\n/);
  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i]!.split(/\r?\n/), wtLine = lines.find((l) => l.startsWith('worktree '));
    if (wtLine && normWtPath(wtLine.slice(9)) === want) { const b = lines.find((l) => l.startsWith('branch ')); return { registered: true, isMain: i === 0, branch: b ? b.slice(7).replace(/^refs\/heads\//, '') : null }; }
  }
  return { registered: false, isMain: false, branch: null };
}
/** 引擎自己落在仓库里的状态文件不算脏：STATE.md 旁的 signals.json 是同一写入方一并归档的看板事实。 */
const HUFU_DIRTY_OK = /^\?\? \.hufu\/(?:(?:STATE|HANDOFF)\.md|signals\.json|handoffs\/[0-9a-f]{6,24}\.md|states\/[A-Za-z0-9._-]{1,48}\.md)$/;
/** 分支同步回执：`aligned` 远端已是 reviewed 提交（未推）、`fast_forward` 同源快进补推、`created` 远端分支新建。 */
export type PushBranchResult = { ok: true; sync: 'aligned' | 'fast_forward' | 'created' } | { ok: false; code: PublishMrCode | 'diverged'; error?: string; guidance?: string; exit_code?: number | null; timedOut?: boolean };
const NON_FAST_FORWARD = /non-fast-forward|fetch first|stale info/i;
const TRACKER_AUTH = /\b(?:401|403|unauthorized|forbidden)\b|bad credentials|authentication failed|auth login/i;
const MR_EXISTS = /\b409\b|already (?:exists|open|been taken)/i;
export const redactPublishDiagnostic = (text: string): string => redactRunnerText(text.replace(/:\/\/[^/\s@]+@/g, '://[REDACTED_SECRET]@'));
const DIVERGED: Extract<PushBranchResult, { ok: false }> = { ok: false, code: 'diverged', error: 'remote branch is not an ancestor of the reviewed SHA', guidance: '远端分支与审查提交已分叉：请在工作树 rebase 后重新走审查，或手工处理远端分支后调用 hufu_bind_mr。' };

/** Tracker/MR 操作所需的执行底座，由 LocalRunnerAdapter 提供；方法体原样迁入，调用链不变。 */
export abstract class TrackerOps {
  protected abstract readonly cfg: HufuConfig;
  protected abstract readonly exec: RunnerExec;
  protected abstract readonly timeoutMs: number | undefined;
  protected abstract readonly baseEnv: NodeJS.ProcessEnv;
  protected abstract readonly repoDir: string;
  protected abstract wEnv(): NodeJS.ProcessEnv;
  protected abstract gitReadEnv(): NodeJS.ProcessEnv;
  protected abstract runner(op: string, payload: Record<string, unknown>, cwd?: string): Promise<RunResult>;
  abstract inspectWorktree(host: string, worktree: string, allowedIgnored?: string[]): Promise<WorktreeInspection>;
  private readonly originRoutes = new Map<string, { host: string; protocol: string }>();
  private originRoute(cwd: string): { host: string; protocol: string } {
    const cached = this.originRoutes.get(cwd);
    if (cached) return cached;
    let host = '', protocol = 'https:';
    try {
      const url = execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] });
      host = parseOriginTracker(url).host;
      if (url.includes('://')) {
        try {
          const parsed = new URL(url.trim());
          const web = parsed.protocol === 'http:' || parsed.protocol === 'https:';
          host = (web ? parsed.host : parsed.hostname).toLowerCase() || host;
          if (web) protocol = parsed.protocol;
        } catch {}
      }
      host = host.replace(/^(?:www\.|ssh\.)(github\.com)$|^www\.(gitlab\.com)$/i, '$1$2');
    } catch { /* 无 origin 时保持 CLI 默认路由。 */ }
    const route = { host, protocol };
    this.originRoutes.set(cwd, route);
    return route;
  }
  private tRun(args: string[], cli = this.cfg.tracker.cli, timeoutMs?: number, cwd = this.repoDir, routeHost = true) {
    const route = routeHost ? this.originRoute(cwd) : undefined;
    const host = route?.host, routed = host && host !== 'github.com' && host !== 'gitlab.com';
    const repoHost = args[0] === 'mr' && args[1] === 'create' ? `${route?.protocol}//${host}` : host;
    const fullArgs = routed ? args.map((arg, i) => i > 0 && args[i - 1] === '-R' ? `${repoHost}/${arg}` : arg) : [...args];
    if (routed && args[0] === 'api') fullArgs.push('--hostname', host);
    const [bin, full] = cliOf(cli, fullArgs);
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.baseEnv, NO_COLOR: '1' };
    delete env.FORCE_COLOR;
    delete env.CLICOLOR_FORCE;
    return this.exec(bin, full, { cwd, env, timeoutMs: timeoutMs ?? this.timeoutMs ?? 20000 });
  }
  private trackerCli(kind: 'gitlab' | 'github') { const cli = this.cfg.tracker.cli, custom = cli && cli !== 'auto' && cli !== 'git'; return kind === 'github' ? (custom ? cli : 'gh') : (custom ? cli : 'glab'); }
  private encProject(project: string): string {
    return project.split('/').map((seg) => encodeURIComponent(seg)).join('/');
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
  async probeTracker(project: string, iid: number): Promise<TrackerProbe> {
    const kind = await this.detectTracker(this.repoDir);
    if (kind === 'local') return { schema_version: 1, kind: 'local', project, iid, url: '', state: 'unknown', source_sha: null, result_sha: null, target_tip: null, ci_state: 'unknown', ci_head_sha: null };
    if (kind === 'github') {
      if (!isValidTrackerProject(project)) return { ...parseGhPrOutput(''), project, iid };
      const cli = this.trackerCli('github');
      const view = await this.tRun(['pr', 'view', String(iid), '-R', project, '--json', 'number,url,state,headRefOid,headRefName,baseRefOid,baseRefName,mergeCommit,statusCheckRollup,isCrossRepository,headRepository,headRepositoryOwner'], cli);
      if (view.code !== 0) return { ...parseGhPrOutput(''), project, iid };
      const doc = parseJson(view.stdout);
      let snap = parseGhPrOutput(view.stdout); const base = String(doc?.baseRefName ?? '');
      if (!snap.target_tip && base) { const br = await this.tRun(['api', `repos/${this.encProject(project)}/branches/${encodeURIComponent(base)}`], cli); const tip = br.code === 0 ? shaOf(parseJson(br.stdout)?.commit?.sha) : null; if (tip) snap = parseGhPrOutput(view.stdout, tip); }
      // fork 判定优先看 GitHub 的 isCrossRepository；回报了头仓库路径时再按路径兜底。
      const headRepo = String(doc?.headRepository?.nameWithOwner ?? ''), headOwner = String(doc?.headRepositoryOwner?.login ?? ''), headName = String(doc?.headRepository?.name ?? '');
      const sourceProject = headRepo || (headOwner && headName ? `${headOwner}/${headName}` : '') || null;
      const forked = typeof doc?.isCrossRepository === 'boolean' ? doc.isCrossRepository : sourceProject ? sourceProject.toLowerCase() !== project.toLowerCase() : undefined;
      return { ...snap, project, iid, target_branch: base || null, source_branch: String(doc?.headRefName ?? '') || null, source_project: sourceProject, forked };
    }
    if (!isValidTrackerProject(project)) return { ...parseGlabMrOutput(''), project, iid };
    const cli = this.trackerCli('gitlab');
    const mr = await this.tRun(['mr', 'view', String(iid), '-R', project, '-F', 'json'], cli);
    if (mr.code !== 0) return { ...parseGlabMrOutput(''), project, iid };
    const doc = parseJson(mr.stdout);
    let snap = parseGlabMrOutput(mr.stdout); const rawMrTarget = String(doc?.target_branch ?? ''), mrTarget = rawMrTarget || this.cfg.tracker.target_branch;
    if (!snap.target_tip && mrTarget) { const br = await this.tRun(['api', `projects/${encodeURIComponent(project)}/repository/branches/${encodeURIComponent(mrTarget)}`], cli); const tip = br.code === 0 ? shaOf(parseJson(br.stdout)?.commit?.id) : null; if (tip) snap = parseGlabMrOutput(mr.stdout, tip); }
    // GitLab 的 fork 只能靠源/目标项目 id 判定；id 缺失时不猜，回报 undefined。
    const srcId = Number(doc?.source_project_id), tgtId = Number(doc?.target_project_id);
    const forked = Number.isInteger(srcId) && srcId > 0 && Number.isInteger(tgtId) && tgtId > 0 ? srcId !== tgtId : undefined;
    const sourceProject = forked ? String(srcId) : String(doc?.references?.full ?? doc?.project_path ?? '') || null;
    return { ...snap, project, iid, target_branch: rawMrTarget || null, source_branch: String(doc?.source_branch ?? '') || null, source_project: sourceProject, forked };
  }
  async findMrByBranch(project: string, sourceBranch: string, targetBranch: string) {
    const kind = await this.detectTracker(this.repoDir);
    if (kind === 'local' || !isValidTrackerProject(project) || !sourceBranch) return null;
    const gh = kind === 'github', cli = this.trackerCli(gh ? 'github' : 'gitlab');
    const pick = (stdout: string, state: 'opened' | 'merged') => {
      const arr = parseJson(stdout);
      if (!Array.isArray(arr) || arr.length !== 1) return null;
      const x = arr[0];
      return gh
        ? { state, iid: Number(x.number), url: String(x.url ?? ''), source_sha: shaOf(x.headRefOid), target_branch: String(x.baseRefName ?? '') || null }
        : { state, iid: Number(x.iid), url: String(x.web_url ?? ''), source_sha: shaOf(x.diff_refs?.head_sha) ?? shaOf(x.sha), target_branch: String(x.target_branch ?? '') || null };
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
    for (const [index, args] of argSets.entries()) {
      const r = await this.tRun(args, cli, 8000, this.repoDir);
      const hit = r.code === 0 ? pick(r.stdout, index === 0 ? 'opened' : 'merged') : null;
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
  private pushFailureResult(pushError: string, exit_code: number | null, timedOut?: boolean): Extract<PushBranchResult, { ok: false }> {
    const error = redactPublishDiagnostic(pushError).slice(0, 500);
    const run = { exit_code, timedOut };
    if (timedOut) return { ok: false, code: 'failed', error, ...run };
    if (/pre-push|hook declined/i.test(pushError)) return { ok: false, code: 'hook_failed', error, ...run };
    if (/permission (?:to .* )?denied|authentication failed|could not read username/i.test(pushError)) {
      return { ok: false, code: 'push_auth', error, ...run, guidance: '运行 doctor 或 hufu-setup 配置执行主机的 Git 推送权限，或手工推送后调用 hufu_bind_mr。' };
    }
    return NON_FAST_FORWARD.test(pushError) ? { ...DIVERGED, error, ...run } : { ok: false, code: 'failed', error, ...run };
  }
  /** 标准推送 `refs/heads/<branch>`（绝不 --force / --no-verify）。本机直推，远端交给执行底座的 publish-branch。 */
  private async pushReviewedBranch(host: string, worktree: string, branch: string, expectedSha: Sha40, guard?: () => boolean): Promise<{ pushed: true } | { pushed: false; result: Extract<PushBranchResult, { ok: false }> }> {
    const env: NodeJS.ProcessEnv = this.gitReadEnv(), ref = `refs/heads/${branch}`;
    delete env.HUFU_WORKER;
    delete env.HUFU_DISABLE_HOOKS;
    if (host === 'local') {
      const source = await this.exec('git', ['-C', worktree, 'rev-parse', '--verify', ref], { env, timeoutMs: this.timeoutMs });
      if (source.timedOut) return { pushed: false, result: this.pushFailureResult(source.stderr || 'git rev-parse timed out', source.code, true) };
      if (source.code !== 0 || source.stdout.trim() !== expectedSha) return { pushed: false, result: { ok: false, code: 'head_mismatch', exit_code: source.code, error: source.stderr || 'branch differs from reviewed SHA' } };
    }
    if (guard && !guard()) return { pushed: false, result: { ok: false, code: 'auth_revoked' } };
    if (host !== 'local') {
      const r = await this.runner('publish-branch', { host, worktree, branch, expected_sha: expectedSha });
      const pushed = r.timedOut ? null : parseJson(r.stdout);
      if (r.code === 0 && (pushed?.code === 'dirty' || pushed?.code === 'head_mismatch')) return { pushed: false, result: { ok: false, code: pushed.code, error: pushed.error } };
      if (r.code === 0 && pushed?.ok === true) return { pushed: true };
      const timedOut = r.timedOut || pushed?.timed_out === true;
      const exit = pushed?.exit_code === null || Number.isInteger(pushed?.exit_code) ? pushed.exit_code : r.code;
      return { pushed: false, result: this.pushFailureResult(String(pushed?.error || r.stderr || (timedOut ? 'remote git push timed out' : 'remote git push failed')), exit, timedOut) };
    }
    const r = await this.exec('git', ['-C', worktree, 'push', '-u', 'origin', `${ref}:${ref}`], { env: { ...env, GIT_TRACE2_EVENT: '2' }, timeoutMs: this.timeoutMs ?? 120_000 });
    return r.code === 0 && !r.timedOut ? { pushed: true } : { pushed: false, result: this.pushFailureResult(this.pushFailure(r.stderr, r.stdout) || (r.timedOut ? 'git push timed out' : 'git push failed'), r.code, r.timedOut) };
  }
  /** 落后 MR 补推：把远端分支同步到已审查提交。已一致则不推；远端头不是 reviewed 祖先即分叉冲突，绝不强推。 */
  async pushMrBranch(host: string, worktree: string, branch: string, expectedSha: Sha40, guard?: () => boolean): Promise<PushBranchResult> {
    const revoked = { ok: false, code: 'auth_revoked' } as const;
    if (BAD_BRANCH.test(branch) || !isSha40(expectedSha)) return { ok: false, code: 'failed', error: 'invalid branch or expected_sha' };
    if (guard && !guard()) return revoked;
    const view = await this.inspectWorktree(host, worktree);
    if (!view.clean) return { ok: false, code: 'dirty', error: 'worktree is not clean' };
    if (view.head_sha !== expectedSha) return { ok: false, code: 'head_mismatch', error: 'worktree HEAD differs from reviewed SHA' };
    if (host !== 'local') {
      const remote = await this.pushReviewedBranch(host, worktree, branch, expectedSha, guard);
      return remote.pushed ? { ok: true, sync: 'fast_forward' } : remote.result;
    }
    const env: NodeJS.ProcessEnv = this.gitReadEnv(), ref = `refs/heads/${branch}`;
    delete env.HUFU_WORKER;
    delete env.HUFU_DISABLE_HOOKS;
    const git = (args: string[]) => this.exec('git', ['-C', worktree, ...args], { env, timeoutMs: this.timeoutMs });
    const source = await git(['rev-parse', '--verify', ref]);
    if (source.code !== 0 || source.stdout.trim() !== expectedSha) return { ok: false, code: 'head_mismatch', error: 'branch differs from reviewed SHA' };
    const remote = await git(['ls-remote', '--exit-code', 'origin', ref]);
    const remoteSha = remote.code === 0 ? shaOf(remote.stdout.trim().split(/\s+/)[0]) : remote.code === 2 ? null : undefined;
    if (remoteSha === undefined) return { ok: false, code: 'failed', error: redactRunnerText(remote.stderr || 'git ls-remote failed').slice(0, 500) };
    if (remoteSha === expectedSha) return { ok: true, sync: 'aligned' };
    // 远端头本地可见却不是 reviewed 的祖先：分叉。本地看不到该对象（他处推送）时交给标准推送让 git 裁决。
    if (remoteSha && (await git(['cat-file', '-e', `${remoteSha}^{commit}`])).code === 0 && !(await this.isAncestor(host, worktree, remoteSha, expectedSha).catch(() => false))) return { ...DIVERGED };
    const pushed = await this.pushReviewedBranch(host, worktree, branch, expectedSha, guard);
    if (!pushed.pushed) return pushed.result;
    const settled = await git(['ls-remote', '--exit-code', 'origin', ref]);
    return settled.code === 0 && settled.stdout.trim().split(/\s+/)[0] === expectedSha
      ? { ok: true, sync: remoteSha ? 'fast_forward' : 'created' }
      : { ok: false, code: 'failed', error: 'remote branch did not settle on the reviewed SHA' };
  }
  async publishMr(host: string, worktree: string, project: string, branch: string, targetBranch: string, expectedSha: Sha40, title: string, body: string, guard?: () => boolean): Promise<PublishMrResult> {
    const revoked = { ok: false, code: 'auth_revoked', error: 'push: authorization revoked' } as const;
    const kind = await this.detectTracker(this.repoDir);
    if (kind === 'local') return { ok: false, code: 'unsupported', error: 'api_create: local tracker does not support merge requests' };
    if (!isValidTrackerProject(project) || BAD_BRANCH.test(branch) || BAD_BRANCH.test(targetBranch) || !isSha40(expectedSha)) {
      return { ok: false, code: 'failed', error: 'push: invalid project, branch or expected_sha' };
    }
    if (guard && !guard()) return revoked;
    const view = await this.inspectWorktree(host, worktree);
    if (!view.clean) return { ok: false, code: 'dirty', error: 'push: worktree is not clean' };
    if (view.head_sha !== expectedSha) return { ok: false, code: 'head_mismatch', error: 'push: worktree HEAD differs from reviewed SHA' };
    const push = await this.pushReviewedBranch(host, worktree, branch, expectedSha, guard);
    // publishMr 的对外回执不扩码：分叉在首发语境下仍是普通失败。
    if (!push.pushed) {
      const { code, error, timedOut, ...details } = push.result;
      return { ...details, code: code === 'diverged' ? 'failed' : code, error: `${timedOut ? 'timeout: push:' : 'push:'} ${redactPublishDiagnostic(error ?? code).slice(0, 500)}` };
    }

    const mrHeadMismatch = { ok: false, code: 'head_mismatch', error: 'parse_response: merge request source differs from reviewed SHA' } as const;
    const find = async () => {
      const hit = await this.findMrByBranch(project, branch, targetBranch);
      if (hit?.state === 'merged' && hit.source_sha !== expectedSha) return null;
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
    const cli = this.trackerCli(kind), api = ['api', '-X', 'POST', endpoint, ...args];
    const create = ['mr', 'create', '-R', project, '--source-branch', branch, '--target-branch', targetBranch, '--title', title, '--description', body, '--yes'];
    const { host: origin } = this.originRoute(this.repoDir);
    const attempts: Array<[string[], boolean]> = [[api, true]];
    if (!gh) {
      if (origin && origin !== 'gitlab.com') attempts.push([api, false], [create, true]);
      attempts.push([create, false]);
    }
    let duplicateChecked = false, failed: PublishMrResult = revoked;
    for (const [index, [argv, routeHost]] of attempts.entries()) {
      if (guard && !guard()) return { ...revoked, error: 'api_create: authorization revoked' };
      const res = await this.tRun(argv, cli, undefined, this.repoDir, routeHost);
      const failure = stripVTControlCharacters([res.stderr, res.stdout].filter(Boolean).join('\n')).trim();
      if (res.code === 0 && !res.timedOut) {
        const data = parseJson(res.stdout);
        const link = argv === create ? failure.match(/(https?:\/\/[^\s<>]+\/merge_requests\/(\d+))(?=\s|$)/) : null;
        const iid = gh ? data?.number : data?.iid ?? Number(link?.[2]), url = gh ? data?.html_url : data?.web_url ?? link?.[1];
        const sourceSha = gh ? shaOf(data?.head?.sha) : shaOf(data?.diff_refs?.head_sha) ?? shaOf(data?.sha);
        if (sourceSha && sourceSha !== expectedSha) return { ...mrHeadMismatch, exit_code: res.code };
        if (Number.isInteger(iid) && iid > 0 && typeof url === 'string' && url) return { ok: true, iid, url };
        return { ok: false, code: 'failed', exit_code: res.code, error: `parse_response: ${redactPublishDiagnostic(res.stderr).trim().slice(0, 500) || 'invalid tracker response'}` };
      }
      const diagnostic = redactPublishDiagnostic(failure).slice(0, 500) || (res.timedOut ? 'tracker request timed out' : 'tracker request failed');
      const error = `${res.timedOut ? 'timeout: api_create:' : 'api_create:'} ${diagnostic}`;
      if (TRACKER_AUTH.test(failure)) return { ok: false, code: 'tracker_auth', exit_code: res.code, error, guidance: `在控制面执行 ${cli} auth login 后重试。` };
      const duplicate = MR_EXISTS.test(failure);
      const transient = res.timedOut || /\b5\d\d\b/.test(failure);
      if ((!gh && index < attempts.length - 1) || transient || (duplicate && !duplicateChecked)) {
        duplicateChecked ||= duplicate;
        if (duplicate || transient) await delay(150);
        const hit = await find();
        if (hit) return hit;
      }
      failed = { ok: false, code: 'failed', exit_code: res.code, error };
    }
    return failed;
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
  async checkMergeBase(host: string, worktree: string, headSha: Sha40, targetTip: Sha40, mrIid?: number, targetBranch = this.cfg.tracker?.target_branch ?? 'main'): Promise<MergeBaseResult> {
    const unavailable: MergeBaseResult = { merge_base: null, is_ancestor: false, error: 'merge_base_unavailable' };
    if (!isSha40(headSha) || !isSha40(targetTip)) return unavailable;
    const rawTarget = targetBranch.replace(/^(?:refs\/heads\/|origin\/)/, '');
    if (host !== 'local') {
      const r = await this.runner('merge-base', { host, worktree, head_sha: headSha, target_tip: targetTip, target_branch: rawTarget, ...(mrIid != null ? { mr_iid: mrIid } : {}) });
      const d = !r.timedOut && r.code === 0 ? parseJson(r.stdout) : undefined;
      if (d?.error === 'merge_base_fetch_failed') return { ...unavailable, error: d.error };
      if (d?.error === 'merge_base_unavailable' || typeof d?.is_ancestor !== 'boolean') return unavailable;
      return { merge_base: shaOf(d.merge_base), is_ancestor: d.is_ancestor, ...(typeof d.mr_head_contains === 'boolean' ? { mr_head_contains: d.mr_head_contains } : {}) };
    }
    const git = (args: string[], fetch = false) => this.exec('git', ['-C', worktree, ...args], { env: fetch ? this.gitReadEnv() : this.wEnv(), timeoutMs: this.timeoutMs ?? (fetch ? 8_000 : 4_000) });
    const fetchRef = (ref: string, flags: string[] = []) => git(['-c', 'gc.auto=0', 'fetch', '--no-tags', ...flags, 'origin', ref], true);
    const hasTip = async () => (await git(['cat-file', '-e', `${targetTip}^{commit}`])).code === 0;
    if (!await hasTip()) {
      // An empty refmap keeps remote-tracking refs intact while fetching the target object.
      if (BAD_BRANCH.test(rawTarget)) return { ...unavailable, error: 'merge_base_fetch_failed' };
      const ref = `refs/heads/${rawTarget}`;
      let fetch = await fetchRef(ref, ['--refmap=', '--no-write-fetch-head']);
      if (fetch.code !== 0 && !fetch.timedOut && /unknown option.*write-fetch-head/i.test(fetch.stderr)) fetch = await fetchRef(ref, ['--refmap=']);
      if (fetch.code !== 0 || fetch.timedOut || !await hasTip()) return { ...unavailable, error: 'merge_base_fetch_failed' };
    }
    const mb = await git(['merge-base', headSha, targetTip]);
    if (mb.timedOut || (mb.code !== 0 && mb.code !== 1)) return unavailable;
    const anc = await git(['merge-base', '--is-ancestor', targetTip, headSha]);
    if (anc.timedOut || (anc.code !== 0 && anc.code !== 1)) return unavailable;
    let mrContains: boolean | undefined;
    if (mrIid != null) {
      const kind = await this.detectTracker(worktree);
      const namespaces = kind === 'github' ? ['pull'] : kind === 'gitlab' ? ['merge-requests'] : ['merge-requests', 'pull'];
      for (const ns of namespaces) {
        const fetch = await fetchRef(`refs/${ns}/${mrIid}/head`);
        if (fetch.code !== 0 || fetch.timedOut) continue;
        mrContains = (await git(['merge-base', '--is-ancestor', headSha, 'FETCH_HEAD'])).code === 0;
        break;
      }
    }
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
  async reviewDiffBytes(host: string, worktree: string, base: Sha40, head: Sha40): Promise<number | null> {
    if (host === 'local') return readReviewDiffBytes(worktree, base, head);
    const r = await this.runner('diff-overlap', { host, worktree, base_sha: base, head_a: head, measure_only: true });
    const bytes = r.code === 0 && !r.timedOut ? parseJson(r.stdout)?.diff_bytes : null;
    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
  }
}

export function readReviewDiffBytes(worktree: string, base: Sha40, head: Sha40): number | null {
  if (!isSha40(base) || !isSha40(head)) return null;
  const maxBuffer = 1024 * 1024;
  const result = spawnSync('git', ['-C', worktree, '-c', 'diff.autoRefreshIndex=false', 'diff', '--no-ext-diff', '--no-textconv', `${base}..${head}`], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }, shell: false, windowsHide: true, timeout: 4_000, maxBuffer });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS' && result.stdout?.length >= maxBuffer) return maxBuffer;
  return result.status === 0 ? Buffer.byteLength(redactInlineDiff(result.stdout.toString('utf8'))) : null;
}

/** Re-read the target under the merge claim and require a confirmed disjoint diff for a changed merge base. */
export async function mergeBaseBlocker(adapter: RunnerAdapter, t: TicketRecord, base: unknown, head: Sha40, tip: Sha40): Promise<string | null> {
  const mb = await adapter.checkMergeBase?.(t.host, t.worktree, head, tip, undefined, t.target_branch).catch(() => null);
  if (!mb || mb.error) return mb?.error ?? 'merge_base_unavailable';
  if (!isSha40(mb.merge_base)) return 'merge_base';
  if (base == null || mb.merge_base === base) return null;
  if (!isSha40(base) || !adapter.isAncestor || !adapter.changedFilesOverlap) return 'merge_base_unavailable';
  const ancestor = await adapter.isAncestor(t.host, t.worktree, base, tip).catch(() => null);
  if (ancestor !== true) return ancestor === false ? 'merge_base' : 'merge_base_unavailable';
  const overlap = await adapter.changedFilesOverlap(t.host, t.worktree, base, head, tip).catch(() => null);
  return overlap === false ? null : overlap === true ? 'merge_base' : 'merge_base_unavailable';
}

export function isDecommissionedHost(host: string, hosts?: Record<string, SshHostSpec>, runner?: { command?: string; hosts?: readonly string[] }): boolean {
  return host !== 'local' && !(runner?.command && runner.command !== 'builtin') && !runner?.hosts?.includes(host) && !Object.hasOwn(hosts ?? {}, host);
}

export function recordedMerge(store: HufuStore, t: TicketRecord): boolean {
  const ev = store.db.prepare(`SELECT event_type, summary, payload_json FROM audit_log WHERE ticket_id=? AND event_type IN ('merged','reconcile_merge','reconcile_indirect_merge','reconcile_manual','manual_close','upsert','append','impl_done','review_bound') ORDER BY seq DESC LIMIT 1`).get(t.id) as { event_type: string; summary: string; payload_json: string } | undefined;
  if (!ev || ev.summary === 'manual_close' || ['upsert', 'append', 'impl_done', 'review_bound'].includes(ev.event_type)) return false;
  try {
    const p = JSON.parse(ev.payload_json || '{}') as { revision?: number; sha?: string | null; merged?: boolean };
    const sha = t.reviewed_sha || t.head_sha;
    return (p.revision === undefined || p.revision === t.revision) && (!p.sha || !sha || p.sha === sha) && p.merged !== false
      && (ev.event_type !== 'manual_close' || p.merged === true);
  } catch { return false; }
}

export function trackerMergedTicket(tr: TrackerSnapshot | null, t: TicketRecord): boolean {
  return tr?.state === 'merged' && (!tr.target_branch || tr.target_branch === t.target_branch) && (!tr.source_branch || tr.source_branch === t.branch);
}

export function closeGcBlocked(store: HufuStore, id: string, decision: 'pruned' | 'self_healed'): void {
  store.db.prepare('DELETE FROM meta WHERE key=?').run(`gc_drop:${id}`);
  store.db.prepare(`UPDATE cards SET decision=?, decided_at=? WHERE ticket_id=? AND kind='gc_blocked' AND decision IS NULL`).run(decision, store.now(), id);
}
