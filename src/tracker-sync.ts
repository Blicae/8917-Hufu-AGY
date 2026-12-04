import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { oneLine, redactViewText } from './mcp-bulletin.ts';
import type { Ctx } from './mcp-snapshot.ts';
import type { HufuStore } from './store.ts';
import { isStreamId, isValidTrackerProject, type CampaignPlan, type DetectedTracker, type HufuConfig, type TicketRecord, type TrackerBinding } from './types.ts';
import { remoteHost } from './workspace.ts';

type ExecSync = (file: string, args: string[], options: {
  encoding: 'utf8'; shell: false; windowsHide: true; timeout: number; cwd?: string; stdio: ['ignore', 'pipe', 'pipe'];
}) => string | Buffer;
const runOptions: Omit<Parameters<ExecSync>[2], 'timeout'> = { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
const cliReadiness = new WeakMap<ExecSync, Map<string, boolean>>();
type TrackerOrigin = { host: string; project: string; protocol?: 'http:' | 'https:' };
const origins = new WeakMap<DetectedTracker, { cwd: string; origin?: TrackerOrigin }>();

export function readOrigin(cwd: string, run: ExecSync): TrackerOrigin {
  try {
    const origin = run('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { ...runOptions, timeout: 4000 }).toString().trim();
    if (/^(?:https?|ssh|git):\/\/|^(?:[^@/\s]+@)?[\w.-]+:/i.test(origin) && !/^[a-z]:[\\/]/i.test(origin)) {
      const [host = '', ...parts] = remoteHost(origin).split('/');
      const project = parts.join('/');
      if (isValidTrackerProject(project)) {
        if (/^https?:\/\//i.test(origin)) {
          const web = new URL(origin);
          return { host: web.host.toLowerCase(), project, protocol: web.protocol === 'http:' ? 'http:' : 'https:' };
        }
        return { host, project };
      }
    }
  } catch { /* 无 origin 时仍可本地立项。 */ }
  return { host: '', project: '' };
}

const kindOfHost = (host: string) => /(?:^|\.)github\./i.test(host) ? 'github' : /(?:^|\.)gitlab\./i.test(host) ? 'gitlab' : null;

function trackerCommands(detected: DetectedTracker, exec: ExecSync) {
  const source = origins.get(detected);
  const origin = source && (source.origin ?? readOrigin(source.cwd, exec));
  const rawHost = origin?.host ?? '';
  const kind = kindOfHost(rawHost);
  const host = kind && kind !== detected.kind ? '' : rawHost.replace(/^(?:www\.|ssh\.)(github\.com)$|^www\.(gitlab\.com)$/i, '$1$2');
  const run = (args: string[]) => exec(detected.cli, args, { ...runOptions, timeout: 15000, cwd: source?.cwd }).toString();
  const api = (args: string[]) => run(['api', ...args, ...(host ? ['--hostname', host] : [])]);
  return { host, protocol: origin?.protocol ?? 'https:', run, api };
}

export function detectRepoTracker(cwd: string, cfg: HufuConfig, execSyncFn: ExecSync = execFileSync): DetectedTracker {
  const { kind: configuredKind, cli: configuredCli } = cfg.tracker;
  const customCli = typeof configuredCli === 'string' && !['auto', 'git'].includes(configuredCli) ? configuredCli.trim() : '';
  const cliName = path.win32.basename(customCli).replace(/\.exe$/i, '').toLowerCase();
  const configuredRemote = configuredKind === 'github' || configuredKind === 'gitlab' ? configuredKind : null;
  const configuredProject = typeof cfg.tracker.project === 'string' ? cfg.tracker.project.trim() : '';
  const origin = configuredProject && configuredRemote ? undefined : readOrigin(cwd, execSyncFn);
  const project = configuredProject || origin?.project || '', hostKind = kindOfHost(origin?.host ?? '');
  const kind = !project ? 'local' : hostKind ?? configuredRemote ?? (cliName === 'gh' ? 'github' : cliName === 'glab' ? 'gitlab' : 'local');
  const cli = kind === 'local' ? 'git' : customCli || (kind === 'github' ? 'gh' : 'glab');
  const cached = cliReadiness.get(execSyncFn) ?? new Map<string, boolean>();
  cliReadiness.set(execSyncFn, cached);
  let ready = cached.get(cli);
  if (ready === undefined) {
    try { execSyncFn(cli, ['--version'], { ...runOptions, timeout: 4000 }); ready = true; }
    catch { ready = false; }
    cached.set(cli, ready);
  }
  const detected: DetectedTracker = { kind, project, cli, cli_ready: ready };
  origins.set(detected, { cwd, origin });
  return detected;
}

export function trackerProjectForAdapter(cfg: HufuConfig, detected: DetectedTracker): string {
  const kind = cfg.tracker.kind;
  return kind === 'auto' || kind === detected.kind ? detected.project : cfg.tracker.project;
}

export function isTrackerBinding(value: unknown): value is TrackerBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const b = value as Record<string, unknown>;
  if (b.mode !== 'local_only' && b.mode !== 'bound_plan' && b.mode !== 'bound_mr') return false;
  if (b.kind !== undefined && b.kind !== 'github' && b.kind !== 'gitlab' && b.kind !== 'local') return false;
  if (b.project !== undefined && !(b.mode === 'local_only' && b.project === '') && !isValidTrackerProject(b.project)) return false;
  if (b.milestone !== undefined && typeof b.milestone !== 'string') return false;
  if (b.milestone_number != null && (typeof b.milestone_number !== 'number' || !Number.isSafeInteger(b.milestone_number) || b.milestone_number <= 0)) return false;
  if (b.milestone_url != null && (typeof b.milestone_url !== 'string' || !URL.canParse(b.milestone_url) || !/^https?:\/\//i.test(b.milestone_url))) return false;
  if (b.synced_at !== undefined && (typeof b.synced_at !== 'string' || !Number.isFinite(Date.parse(b.synced_at)))) return false;
  return b.labels === undefined || (Array.isArray(b.labels) && b.labels.every((label) => typeof label === 'string'));
}

type RemoteMilestone = { title: string; number?: number; iid?: number; id?: number; html_url?: string; web_url?: string };

function labelAlreadyExists(error: unknown): boolean {
  const e = error as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string } | null;
  return /\blabel[^\r\n]*\balready exists\b|\bname\b[^\r\n]*\bhas already been taken\b/i.test(`${e?.stdout ?? ''}\n${e?.stderr ?? ''}\n${e?.message ?? ''}`);
}

export function syncPlanTracker(detected: DetectedTracker, plan: CampaignPlan, execSyncFn: ExecSync = execFileSync): TrackerBinding {
  const { kind, project, cli_ready } = detected;
  const binding = plan.tracker_binding;
  if (!binding || binding.mode === 'local_only' || kind === 'local') return { mode: 'local_only', kind, project, synced_at: new Date().toISOString() };
  if (!isValidTrackerProject(project)) throw new Error('invalid_tracker_project');
  if ((binding.kind !== undefined && binding.kind !== kind) || (binding.project !== undefined && binding.project !== project)) throw new Error('tracker_binding_target_mismatch');
  if (!cli_ready) throw new Error('tracker_cli_unavailable');
  const title = binding.milestone || plan.milestone || plan.campaign_id;
  if (typeof title !== 'string' || !title.trim() || typeof plan.goal !== 'string') throw new Error('invalid_tracker_milestone');
  const streams = plan.streams ?? [];
  if (!Array.isArray(streams) || !streams.every((s) => s && isStreamId(s.id) && typeof s.label === 'string')) throw new Error('invalid_tracker_streams');

  const github = kind === 'github', endpoint = github ? `repos/${project}` : `projects/${encodeURIComponent(project)}`;
  const ms = `${endpoint}/milestones`, labels: string[] = [];
  const { host, run, api } = trackerCommands(detected, execSyncFn);
  const post = (url: string, ...fields: string[]) => api(['-X', 'POST', url, ...fields.flatMap((field) => ['-f', field])]);
  try {
    const pages = JSON.parse(api(github ? [`${ms}?state=all`, '--paginate', '--slurp'] : [ms, '--paginate'])) as RemoteMilestone[];
    const milestones = pages.flat();
    const milestone = milestones.find((m) => m.title === title)
      ?? JSON.parse(post(ms, `title=${title}`, `description=${plan.goal}`)) as RemoteMilestone;
    for (const stream of streams) {
      const name = `stream:${stream.id}`;
      if (github) run(['label', 'create', name, '--repo', host ? `${host}/${project}` : project, '--color', '1D76DB', '--description', stream.label, '--force']);
      else {
        try { post(`${endpoint}/labels`, `name=${name}`, 'color=#1D76DB', `description=${stream.label}`); }
        catch (e) { if (!labelAlreadyExists(e)) throw e; }
      }
      labels.push(name);
    }
    return {
      mode: binding.mode, kind, project, milestone: title, milestone_number: (github ? milestone.number : milestone.iid ?? milestone.id) ?? null,
      milestone_url: (github ? milestone.html_url : milestone.web_url) ?? null, labels, synced_at: new Date().toISOString(),
    };
  } catch { throw new Error('tracker_sync_failed'); }
}

type IssueTicket = Pick<TicketRecord, 'id' | 'title' | 'state' | 'stream_id'>;
type IssueState = 'open' | 'closed';
type RemoteIssue = { title: string; number?: number; iid?: number; state: string; pull_request?: unknown };
type IssueSyncOptions = { createMissing?: boolean };

function issueMilestone(kind: DetectedTracker['kind'], binding: TrackerBinding): string {
  if (kind === 'github') return Number.isSafeInteger(binding.milestone_number) && binding.milestone_number! > 0 ? String(binding.milestone_number) : '';
  return kind === 'gitlab' && binding.milestone?.trim() ? binding.milestone : '';
}

export function ticketText(t: IssueTicket) {
  const stream = isStreamId(t.stream_id) ? t.stream_id : null;
  return {
    title: `[${t.id}] ${oneLine(redactViewText(t.title), 160)}`.trimEnd(),
    body: `Hufu ticket \`${t.id}\`${stream ? ` · stream \`${stream}\`` : ''}`,
    label: stream ? `stream:${stream}` : '',
  };
}

function syncTicketRows(detected: DetectedTracker, binding: TrackerBinding, tickets: readonly IssueTicket[], exec: ExecSync, opts: IssueSyncOptions | undefined, seen: Record<string, IssueState>) {
  const { kind, project, cli_ready } = detected;
  const created: string[] = [], closed: string[] = [];
  const milestone = issueMilestone(kind, binding);
  if ((binding.mode !== 'bound_plan' && binding.mode !== 'bound_mr') || !cli_ready || !milestone || !tickets.length) return { created, closed };
  if (!isValidTrackerProject(project) || (binding.kind !== undefined && binding.kind !== kind) || (binding.project !== undefined && binding.project !== project)) throw new Error('tracker_binding_target_mismatch');
  const github = kind === 'github', endpoint = github ? `repos/${project}/issues` : `projects/${encodeURIComponent(project)}/issues`;
  const { host, protocol, run, api } = trackerCommands(detected, exec);
  const list = `${endpoint}?milestone=${encodeURIComponent(milestone)}&state=all&per_page=100`;
  const pages = JSON.parse(api([list, '--paginate', ...(github ? ['--slurp'] : [])])) as Array<RemoteIssue | RemoteIssue[]>;
  const issues = pages.flat().filter((issue) => typeof issue?.title === 'string' && (!github || !('pull_request' in issue)));
  for (const t of tickets) {
    if (Object.hasOwn(seen, t.id)) continue;
    const prefix = `[${t.id}]`;
    const issue = issues.find((item) => item.title === prefix || item.title.startsWith(`${prefix} `));
    let iid = github ? issue?.number : issue?.iid;
    if (issue) seen[t.id] = issue.state === 'closed' ? 'closed' : 'open';
    else if (opts?.createMissing !== false) {
      const { title, body, label } = ticketText(t);
      const syncedLabel = label && binding.labels?.includes(label) ? label : '';
      if (github) {
        const result = api(['-X', 'POST', endpoint, '-f', `title=${title}`, '-f', `body=${body}`, '-F', `milestone=${milestone}`, ...(syncedLabel ? ['-f', `labels[]=${syncedLabel}`] : [])]);
        iid = (JSON.parse(result) as RemoteIssue).number;
      } else {
        const repo = host ? `${protocol}//${host}/${project}` : project;
        const result = run(['issue', 'create', '-R', repo, '-t', title, '-d', body, '-m', milestone, '-y', ...(syncedLabel ? ['-l', syncedLabel] : [])]);
        iid = Number(result.match(/\/-\/issues\/(\d+)\b/)?.[1]);
      }
      seen[t.id] = 'open';
      created.push(t.id);
    }
    if (t.state === 'merged' && seen[t.id] === 'open' && typeof iid === 'number' && Number.isSafeInteger(iid) && iid > 0) {
      api(['-X', github ? 'PATCH' : 'PUT', `${endpoint}/${iid}`, '-f', github ? 'state=closed' : 'state_event=close']);
      seen[t.id] = 'closed';
      closed.push(t.id);
    }
  }
  return { created, closed };
}

export function syncTrackerTickets(detected: DetectedTracker, binding: TrackerBinding, tickets: readonly IssueTicket[], execSyncFn: ExecSync = execFileSync, opts?: IssueSyncOptions): { created: string[]; closed: string[] } {
  return syncTicketRows(detected, binding, tickets, execSyncFn, opts, Object.create(null));
}

const issueCloseRetry = new WeakMap<HufuStore, Map<string, number>>();
/** 票所属战役：优先用调用方带来的记录字段，缺失时按票号查库；查不到即未划入任何战役。 */
function campaignOfTicket(store: HufuStore, t: IssueTicket): string | null {
  const inline = (t as { campaign_id?: unknown }).campaign_id;
  if (typeof inline === 'string' && inline) return inline;
  if (inline === null) return null;
  const row = store.db.prepare(`SELECT campaign_id FROM tickets WHERE id=?`).get(t.id) as { campaign_id: string | null } | undefined;
  return typeof row?.campaign_id === 'string' && row.campaign_id ? row.campaign_id : null;
}
/** 战役自己的 tracker_binding：只认 campaigns 表里那一条记录，绝不回落别的战役或旧槽镜像。 */
function campaignBinding(store: HufuStore, campaignId: string | null): TrackerBinding | null {
  if (!campaignId) return null;
  const row = store.db.prepare(`SELECT plan_json FROM campaigns WHERE id=?`).get(campaignId) as { plan_json: string } | undefined;
  if (!row) return null;
  try {
    const plan = JSON.parse(row.plan_json) as { tracker_binding?: unknown };
    return isTrackerBinding(plan.tracker_binding) ? plan.tracker_binding : null;
  } catch { return null; }
}
/** 未显式给成员时只按战役逐个取自己的票，绝不退回遍历全库把 A 战役的票写进 B 战役的 Milestone。 */
function boundMembers(store: HufuStore): IssueTicket[] {
  const out: IssueTicket[] = [];
  for (const { id } of store.db.prepare(`SELECT id FROM campaigns`).all() as Array<{ id: string }>) {
    if (!campaignBinding(store, id)) continue;
    out.push(...store.db.prepare(`SELECT id,title,state,stream_id FROM tickets WHERE campaign_id=?`).all(id) as unknown as IssueTicket[]);
  }
  return out;
}
function syncCampaignGroup(store: HufuStore, cwd: string, cfg: HufuConfig, upsert: boolean, binding: TrackerBinding, candidates: readonly IssueTicket[], execSyncFn: ExecSync): void {
  let detected: DetectedTracker | undefined;
    const kind = binding.kind ?? (detected ??= detectRepoTracker(cwd, cfg, execSyncFn)).kind;
    const project = binding.project ?? (detected ??= detectRepoTracker(cwd, cfg, execSyncFn)).project;
    const milestone = issueMilestone(kind, binding);
    if (!milestone || !project) return;
    const key = `tracker_issue_sync:${kind}:${project}:${milestone}`;
    const cache = () => Object.assign(Object.create(null) as Record<string, IssueState>, store.getMetaJson(key));
    const retries = issueCloseRetry.get(store) ?? new Map<string, number>();
    issueCloseRetry.set(store, retries);
    const now = Date.now();
    for (const [id, at] of retries) if (at <= now) retries.delete(id);
    const retryKey = (t: IssueTicket) => JSON.stringify([key, t.id]);
    const pending = (states: Record<string, IssueState>) => candidates.filter((t) => states[t.id] !== 'closed' && (upsert ? t.state === 'merged' || states[t.id] !== 'open' : !retries.has(retryKey(t))));
    if (!pending(cache()).length) return;
    const lock = `lock:${key}`, owner = randomUUID();
    if (!store.acquireMetaLock(lock, owner)) return;
    try {
      const before = cache(), rows = pending(before);
      if (!rows.length) return;
      for (const row of rows) if (!upsert) retries.set(retryKey(row), now + 30_000);
      detected ??= detectRepoTracker(cwd, cfg, execSyncFn);
      const seen: Record<string, IssueState> = Object.create(null);
      try {
        syncTicketRows(detected, binding, rows, (file, args, opts) => {
          if (!store.renewMetaLock(lock, owner)) throw new Error('tracker_issue_sync_lock_lost');
          return execSyncFn(file, args, opts);
        }, { createMissing: upsert }, seen);
      } finally {
        if (Object.keys(seen).some((id) => before[id] !== seen[id])) store.setMetaJson(key, Object.assign(before, seen));
      }
    } finally { store.releaseMetaLock(lock, owner); }
}
/** 按票所属 campaign_id 分组，各自查自己的 tracker_binding；空成员列表零次远端写。 */
export function syncBoundTrackerIssuesBestEffort(store: HufuStore, cwd: string, cfg: HufuConfig, mode: 'upsert' | 'close_merged', tickets?: readonly IssueTicket[], execSyncFn: ExecSync = execFileSync): void {
  try {
    const upsert = mode === 'upsert';
    const members = (tickets ?? boundMembers(store)).filter((t) => upsert || t.state === 'merged');
    if (!members.length) return;
    const groups = new Map<string, IssueTicket[]>();
    for (const t of members) {
      const cid = campaignOfTicket(store, t);
      if (!cid) continue;
      const rows = groups.get(cid);
      if (rows) rows.push(t); else groups.set(cid, [t]);
    }
    for (const [cid, rows] of groups) {
      try {
        const binding = campaignBinding(store, cid);
        if (!binding || binding.mode === 'local_only') continue;
        syncCampaignGroup(store, cwd, cfg, upsert, binding, rows, execSyncFn);
      } catch { /* 单个战役远端同步失败不影响其他战役与本地工单。 */ }
    }
  } catch { /* 远端 Issue 同步失败不影响本地工单。 */ }
}

export function scopedTickets(c: Ctx): TicketRecord[] {
  const all = c.store.listTickets();
  return c.autopilotScope ? all.filter((t) => c.autopilotScope!.has(t.id)) : all;
}

export type CatchUpTarget = { url?: string | null; forked?: boolean | null; source_branch?: string | null };
const siteHost = (host: string) => host.toLowerCase().replace(/^(?:www|ssh)\./, '');
/** 落后 MR 补推的目标核对：推送固定写入工作树的 `origin`，绑定 MR 必须确实以该仓库（同主机、同项目）为家，且不来自 fork。
 *  任何一项未知都不推——`forked` 未回报、MR 地址不可解析、origin 不是远端仓库时一律拒绝，宁可留待人工处理。 */
export function catchUpTargetError(tr: CatchUpTarget, origin: TrackerOrigin, project: string): string {
  if (tr.forked !== false) return tr.forked === true ? 'fork_source' : 'fork_source_unknown';
  if (!origin.host || !origin.project || origin.project.toLowerCase() !== project.toLowerCase()) return `origin_project_mismatch: ${origin.project || 'unknown'}`;
  let url: URL;
  try { url = new URL(String(tr.url ?? '')); } catch { return 'mr_url_unknown'; }
  if (!/^https?:$/.test(url.protocol) || (origin.protocol && url.protocol !== origin.protocol) || siteHost(url.host) !== siteHost(origin.host)) return `mr_host_mismatch: ${url.host || 'unknown'}`;
  const mrProject = url.pathname.replace(/^\/+/, '').split('/').slice(0, -2).join('/').replace(/\/-$|\.git$/i, '');
  return mrProject.toLowerCase() === project.toLowerCase() ? '' : `mr_project_mismatch: ${mrProject || 'unknown'}`;
}
