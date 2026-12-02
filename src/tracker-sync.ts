import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { oneLine, redactViewText } from './mcp-bulletin.ts';
import { liveAuthorizedConfig, probeIdentityOf, sameTarget, type Ctx } from './mcp-snapshot.ts';
import type { HufuStore } from './store.ts';
import { isSha40, isStreamId, isValidTrackerProject, type CampaignPlan, type DetectedTracker, type HufuConfig, type PublishMrResult, type TicketRecord, type TrackerBinding } from './types.ts';
import { remoteHost } from './workspace.ts';

type ExecSync = (file: string, args: string[], options: {
  encoding: 'utf8'; shell: false; windowsHide: true; timeout: number; cwd?: string; stdio: ['ignore', 'pipe', 'pipe'];
}) => string | Buffer;
const runOptions: Omit<Parameters<ExecSync>[2], 'timeout'> = { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
const cliReadiness = new WeakMap<ExecSync, Map<string, boolean>>();
const origins = new WeakMap<DetectedTracker, { cwd: string; host?: string }>();

function readOrigin(cwd: string, run: ExecSync): { host: string; project: string } {
  try {
    const origin = run('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { ...runOptions, timeout: 4000 }).toString().trim();
    if (/^(?:https?|ssh|git):\/\/|^(?:[^@/\s]+@)?[\w.-]+:/i.test(origin) && !/^[a-z]:[\\/]/i.test(origin)) {
      const [host = '', ...parts] = remoteHost(origin).split('/');
      const project = parts.join('/');
      if (isValidTrackerProject(project)) return { host, project };
    }
  } catch { /* 无 origin 时仍可本地立项。 */ }
  return { host: '', project: '' };
}

const kindOfHost = (host: string) => /(?:^|\.)github\./i.test(host) ? 'github' : /(?:^|\.)gitlab\./i.test(host) ? 'gitlab' : null;

function trackerCommands(detected: DetectedTracker, exec: ExecSync) {
  const origin = origins.get(detected);
  const rawHost = origin ? origin.host ?? readOrigin(origin.cwd, exec).host : '';
  const kind = kindOfHost(rawHost);
  const host = kind && kind !== detected.kind ? '' : rawHost.replace(/^(?:www\.|ssh\.)(github\.com)$|^www\.(gitlab\.com)$/i, '$1$2');
  const run = (args: string[]) => exec(detected.cli, args, { ...runOptions, timeout: 15000, cwd: origin?.cwd }).toString();
  const api = (args: string[]) => run(['api', ...args, ...(host ? ['--hostname', host] : [])]);
  return { host, run, api };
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
  origins.set(detected, { cwd, host: origin?.host });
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

function ticketText(t: IssueTicket) {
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
  const { host, run, api } = trackerCommands(detected, exec);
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
        const repo = host ? `https://${host}/${project}` : project;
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
export function syncBoundTrackerIssuesBestEffort(store: HufuStore, cwd: string, cfg: HufuConfig, mode: 'upsert' | 'close_merged', tickets?: readonly IssueTicket[], execSyncFn: ExecSync = execFileSync): void {
  try {
    const binding = store.getMetaJson<CampaignPlan>('campaign_plan')?.tracker_binding;
    if (!isTrackerBinding(binding) || binding.mode === 'local_only') return;
    const upsert = mode === 'upsert';
    const candidates = (tickets ?? store.listTickets()).filter((t) => upsert || t.state === 'merged');
    if (!candidates.length) return;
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
  } catch { /* 远端 Issue 同步失败不影响本地工单。 */ }
}

export function scopedTickets(c: Ctx): TicketRecord[] {
  const all = c.store.listTickets();
  return c.autopilotScope ? all.filter((t) => c.autopilotScope!.has(t.id)) : all;
}

type ReconcileMrHooks = {
  bindMr: (c: Ctx, id: string, iid: number, url?: string) => Promise<{ ok: boolean }>;
  skipAuditDedup: (c: Ctx, id: string, revision: number, event: string, reason: string) => boolean;
  expired: () => boolean;
};

export async function reconcileReadyTicketMrs(c: Ctx, { bindMr, skipAuditDedup, expired }: ReconcileMrHooks): Promise<boolean> {
  const adapter = c.adapter, cfg = c.cfg, project = trackerProjectForAdapter(cfg, c.detectedTracker);
  if (!project || cfg.tracker.kind === 'local' || !adapter.findMrByBranch) return false;
  const identity = probeIdentityOf(c), lookup = c.mrLookupAt ?? (c.mrLookupAt = new Map());
  let changed = false;
  for (const row of scopedTickets(c)) {
    if (expired() || probeIdentityOf(c) !== identity) break;
    if (row.mr_iid != null || (row.state !== 'ready_to_merge' && row.state !== 'queued')) {
      lookup.delete(row.id);
      continue;
    }
    const sha = row.reviewed_sha, mark = JSON.stringify([row.state, row.revision, sha]);
    const last = lookup.get(row.id);
    if (last?.mark === mark && Date.now() - last.at < 30_000) continue;
    const matchesRow = () => {
      const t = c.store.getTicket(row.id);
      return t && t.mr_iid == null && t.state === row.state && t.revision === row.revision && t.reviewed_sha === sha &&
        t.host === row.host && t.worktree === row.worktree && t.branch === row.branch && t.target_branch === row.target_branch;
    };
    const current = () => !expired() && c.adapter === adapter && probeIdentityOf(c) === identity && !c.store.isStopIntentLive(row.id) && matchesRow();
    if (!current()) continue;
    const hit = await adapter.findMrByBranch(project, row.branch, row.target_branch).catch(() => null);
    if (!current()) continue;
    if (hit?.iid) {
      if ((await bindMr(c, row.id, hit.iid, hit.url)).ok) changed = true;
      continue;
    }
    lookup.set(row.id, { mark, at: Date.now() });
    if (row.state !== 'ready_to_merge' || !isSha40(sha) || !adapter.publishMr) continue;
    const guard = () => {
      const live = liveAuthorizedConfig(c, 'auto_publish_mr');
      return Boolean(live && sameTarget(cfg, live) && current());
    };
    const key = `auto_publish_mr_attempt:${JSON.stringify([row.id, row.revision, sha])}`;
    if (c.store.getMetaJson(key) || !guard()) continue;
    // MCP 与 autopilot 共享库。先认领一次尝试，再在事务外调用执行器。
    const claimed = c.store.tx(() => {
      if (c.store.getMetaJson(key) || !matchesRow()) return false;
      c.store.setMetaJson(key, true);
      return true;
    });
    if (!claimed) continue;
    const { title, body } = ticketText(row);
    let res: PublishMrResult;
    try { res = await adapter.publishMr(row.host, row.worktree, project, row.branch, row.target_branch, sha, title, body, guard); }
    catch { res = { ok: false, code: 'failed' }; }
    if (res.ok && res.iid && res.url) {
      if (current()) await bindMr(c, row.id, res.iid, res.url);
      c.store.audit(row.id, 'auto_publish_mr', `#${res.iid}`);
      changed = true;
    } else if (skipAuditDedup(c, row.id, row.revision, 'auto_publish_skip', oneLine(redactViewText(`${res.code || 'failed'}${res.guidance ? `: ${res.guidance}` : ''}`), 500))) changed = true;
  }
  return changed;
}
