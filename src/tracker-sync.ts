import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { isStreamId, isValidTrackerProject, type CampaignPlan, type DetectedTracker, type HufuConfig, type TrackerBinding } from './types.ts';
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
  const { kind, project, cli, cli_ready } = detected;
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
  const origin = origins.get(detected);
  const originHost = origin ? origin.host ?? readOrigin(origin.cwd, execSyncFn).host : '';
  const originKind = kindOfHost(originHost), host = originKind && originKind !== kind ? '' : originHost;
  const run = (args: string[]) => execSyncFn(cli, args, { ...runOptions, timeout: 15000, cwd: origin?.cwd }).toString();
  const api = (args: string[]) => run(host ? ['api', ...args, '--hostname', host] : ['api', ...args]);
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
