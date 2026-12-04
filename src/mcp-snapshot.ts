import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRemoteRunnerEnv, redactCommandText, redactTicketForView, redactWorkflowForView as redactWorkflowCommands } from './env.ts';
import { evaluateAdmission, probeLocalHost, Recent429Tracker } from './admission.ts';
import { configSignature, isSha40, loadConfigWithSig, normalizeFamilyName, resolveExecutorFamily, type AutopilotState, type AutopilotView, type CampaignPlan, type HostHealthSnapshot, type HufuConfig, type MergeGateCheck, type MergeGateView, type ModelScoreDay, type MrDetail, type RunnerAdapter, type SessionGuardSnapshot, type SessionPolicy, type StreamSummary, type TelemetryPool, type TelemetrySnapshot, type TicketRecord, type TicketState, type TrackerSnapshot, type WaveSummary, type WorkspaceSummary } from './types.ts';
import { HufuStore, resolveDbPath } from './store.ts';
import { HufuEngine } from './engine.ts';
import { createAdapter } from './adapter.ts';
import { inspectHandoff } from './handoff.ts';
import { readSessionHealth } from './session-health.ts';
import { isInsideReal, normFsPath, normWtKey, pathHash, resolveWorkspace } from './workspace.ts';
import { NOISE_LIST, REASON_CN, boardPresentation, bulletinOf, computeTodayWorkload, okRes, redactEvents, redactViewText, writeStateDocument } from './mcp-bulletin.ts';
import { detectRepoTracker, syncBoundTrackerIssuesBestEffort, trackerProjectForAdapter } from './tracker-sync.ts';
import { collectBuiltinOrcaTelemetry, refreshTelemetry } from './orca-telemetry.ts';
export { detectCapabilities } from './snapshot-views.ts';
import { listGoldenSlots } from './slots.ts';
import { resolveDisplayTerms } from './runbook.ts';
import { auditEventCounts, capsuleDigests, countTicket, detectCapabilities, emptyCounts, mcpDriftView, readPanelHtml as readBuiltPanelHtml, runbookStats, stateDocSummaryOf, type CapsuleDigest, type StateDocSummary, planProgress, resolvePlanScope, scoreBundle, summarizeStreams } from './snapshot-views.ts';
export type { CapsuleDigest } from './snapshot-views.ts';

// Clean-room trees omit gitignored dist/app.html. When that explicit path is missing, use the same file beside the main checkout. Still throw the original error when neither copy exists.
function appHtmlBesideMainCheckout(explicit: string): string | null {
  if (path.basename(explicit) !== 'app.html' || path.basename(path.dirname(explicit)) !== 'dist') return null;
  const root = path.dirname(path.dirname(explicit));
  let main: string | null = null;
  try { main = resolveWorkspace(root).gitMainRoot; } catch { return null; }
  if (!main) return null;
  const candidate = path.join(main, 'dist', 'app.html');
  return path.resolve(candidate) !== path.resolve(explicit) && fs.existsSync(candidate) ? candidate : null;
}
export function readPanelHtml(cwd: string, uiToken: string): string {
  try { return readBuiltPanelHtml(cwd, uiToken); }
  catch (err) {
    const explicit = process.env.HUFU_APP_HTML;
    if (!(err instanceof Error) || err.message !== 'missing built app.html' || !explicit) throw err;
    const fallback = appHtmlBesideMainCheckout(explicit);
    if (!fallback) throw err;
    const prev = process.env.HUFU_APP_HTML;
    process.env.HUFU_APP_HTML = fallback;
    try { return readBuiltPanelHtml(cwd, uiToken); }
    finally { if (prev === undefined) delete process.env.HUFU_APP_HTML; else process.env.HUFU_APP_HTML = prev; }
  }
}

export { docPreviewRel, formatWhy, okRes, oneLine, presentTicket, readDocPreview, redactEvents } from './mcp-bulletin.ts';
export { setCampaign } from './mcp-submit.ts';

export const redactWorkflowForView = (workflow: HufuConfig['workflow']) => ({
  ...redactWorkflowCommands(workflow), auto_publish_mr: Boolean(workflow?.auto_publish_mr),
});

declare const __HUFU_VERSION__: string | undefined;
function bundledVersion(): string {
  if (typeof __HUFU_VERSION__ === 'string' && __HUFU_VERSION__) return __HUFU_VERSION__;
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const root of [path.dirname(here), here]) {
    for (const name of ['package.json', 'plugin.json']) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8')) as { version?: unknown };
        if (typeof raw.version === 'string' && raw.version.trim()) return raw.version.trim();
      } catch { /* next candidate */ }
    }
  }
  return '0.2.7';
}
export const SERVER_VERSION = bundledVersion();

export const FLYING = new Set(['queued', 'launching', 'running', 'reviewing', 'merging', 'waiting_human', 'cancel_uncertain']), DONE = new Set(['merged', 'stopped', 'failed']);

const MODES = new Set(['standard', 'matt', 'single', 'dual', 'none']);
const PCT: Record<string, number> = { queued: 10, launching: 22, running: 48, reviewing: 72, merging: 88, waiting_human: 60, cancel_uncertain: 60, ready_to_merge: 92, merged: 100, stopped: 100, failed: 100 };
const redactActivity = (activity: string | null): string | null => activity === null ? null : redactViewText(redactCommandText(activity));

type HostHealthEntry = { snap: HostHealthSnapshot | null; at: number; pending?: boolean };
export type Ctx = { cwd: string; managedTicketWorktree: boolean; cfg: HufuConfig; cfgPath: string; cfgSig: string; project: string; detectedTracker: ReturnType<typeof detectRepoTracker>; maxBytes: number; targetBranch: string; targetHost: string; uiToken: string; sessionId: string; store: HufuStore; adapter: RunnerAdapter; engine: HufuEngine; ops: number; stale: boolean; stateVersion: number; autopilotScope?: ReadonlySet<string> | null; autopilotParked?: Set<string>; autopilotDeadlineMs?: number; trackers429: Map<string, Recent429Tracker>; waveTimers: Set<ReturnType<typeof setTimeout>>; hostHealthMap: Map<string, HostHealthEntry>; submitTail?: Promise<void>; syncing?: boolean; syncQueued?: boolean; syncPromise?: Promise<void> | null; originHostMemo?: string; originUrlMemo?: string; telemetryCache?: TelemetrySnapshot | null; telemetryAt?: number; telemetryPending?: boolean; probeIdentity?: string; probeCache?: Map<string, { snap: TrackerSnapshot; at: number }>; probePending?: Set<string>; detailCache?: Map<string, { detail: MrDetail | null; at: number }>; mrLookupAt?: Map<string, { mark: string; at: number }>; cuProbeAt?: Map<string, number>; indirectProbeAt?: Map<string, number>; gcHealAt?: Map<string, number>; lastProbe?: Map<string, number>; liveStamp?: Map<string, number>; scorecardCache?: { sig: string; days: ModelScoreDay[]; byHost: Record<string, ModelScoreDay[]> }; builtinTelemetry?: typeof collectBuiltinOrcaTelemetry; docCache?: { key: string; value: StateDocSummary | null }; capsuleCache?: { key: string; value: CapsuleDigest[] } };

export function maybeReloadConfig(c: Ctx): boolean {
  const sig = configSignature(c.cwd);
  if (sig === c.cfgSig) return false;
  try {
    const { cfg: live, file: f2, sig: s2 } = loadConfigWithSig(c.cwd);
    const runnerChanged = JSON.stringify(c.cfg.runner) !== JSON.stringify(live.runner) || JSON.stringify(c.cfg.tracker) !== JSON.stringify(live.tracker);
    if (JSON.stringify(c.cfg.workflow) !== JSON.stringify(live.workflow)) c.mrLookupAt?.clear();
    c.detectedTracker = detectRepoTracker(c.cwd, live);
    c.cfg = live; c.cfgPath = f2; c.cfgSig = s2; c.project = c.detectedTracker.project; c.targetBranch = live.tracker.target_branch; c.targetHost = live.runner.target_host;
    c.originHostMemo = undefined; c.originUrlMemo = undefined; c.hostHealthMap.clear();
    c.maxBytes = Math.max(256, Math.min(Number(live.hooks.state_md_max_bytes) || 2048, 2048));
    if (runnerChanged) { const nextAd = createAdapter(live, { repoDir: c.cwd }); c.adapter = nextAd; c.engine.adapter = nextAd; }
    c.engine.project = trackerProjectForAdapter(live, c.detectedTracker); c.engine.trackerKind = live.tracker.kind;
    c.engine.maxStart = Math.max(1, Math.min(live.budgets.max_start_fails ?? 3, 3));
    c.engine.maxReview = Math.max(1, Math.min(live.budgets.max_review_fails ?? 2, 2));
    c.engine.maxHops = Math.max(1, Math.min(live.budgets.max_hops ?? 8, 8));
    c.engine.allowedIgnored = new Set(live.gc.allowed_ignored_dirs);
    c.engine.codingPool = live.runner.coding_executors?.length ? live.runner.coding_executors : ['claude', 'codex'];
    c.engine.reviewPool = live.workflow?.review_executors?.length ? live.workflow.review_executors : live.runner.review_executors;
    c.engine.families = live.runner.families; c.engine.executors = live.runner.executors; c.engine.sshHosts = live.runner.ssh_hosts; c.engine.runner = live.runner; c.engine.codingTiers = live.runner.coding_tiers; c.engine.reviewTiers = live.runner.review_tiers;
    if (live.routing) c.engine.routing = live.routing;
    c.engine.telemetryMode = live.telemetry?.mode ?? (live.telemetry?.command ? 'gate' : 'off');
    if (live.workflow) c.engine.workflow = live.workflow;
    bindProbeIdentity(c);
    return true;
  } catch { return false; }
}
const repoOriginUrl = (cwd: string): string => {
  try { return execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim().toLowerCase(); } catch { return ''; }
};
export const probeIdentityOf = (c: Ctx): string => {
  const originUrl = c.originUrlMemo ?? (c.originUrlMemo = repoOriginUrl(c.cwd));
  const host = c.originHostMemo ?? (c.originHostMemo = remoteHostname(originUrl));
  const kind = c.cfg.tracker.kind !== 'auto' ? c.cfg.tracker.kind : (!host ? 'local' : /github/i.test(host) ? 'github' : /gitlab/i.test(host) ? 'gitlab' : 'local');
  return `${kind}:${host}:${originUrl}:${c.cfg.tracker.cli}:${c.project}`;
};
function bindProbeIdentity(c: Ctx): void {
  const id = probeIdentityOf(c);
  if (c.probeIdentity === id) return;
  c.probeIdentity = id;
  c.probeCache?.clear();
  c.probePending?.clear();
  c.detailCache?.clear();
  c.mrLookupAt?.clear();
}
export const enter = (c: Ctx): Ctx => { c.ops += 1; return c; };
export const leave = (c: Ctx): void => {
  c.ops = Math.max(0, c.ops - 1);
  if (c.stale && c.ops === 0) {
    for (const t of c.waveTimers) clearTimeout(t);
    c.waveTimers.clear();
    try { c.store.db.close(); } catch {}
  }
};
export const depsOf = (t: TicketRecord): string[] => { try { const v = JSON.parse(t.depends_on_json || '[]') as unknown; return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
export const asObj = (v: unknown): Record<string, any> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {};
export const strArr = (v: unknown): string[] | null => Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : null;
function engineOpts(cfg: HufuConfig, project: string, starting?: Set<string>, unstarted?: Set<string>, sessionId?: string, getTelemetry?: () => TelemetrySnapshot | null, onQuota429?: (executor: string, host?: string) => void) {
  const wf = cfg.workflow;
  return {
    project, maxStartFails: cfg.budgets.max_start_fails, maxReviewFails: cfg.budgets.max_review_fails, maxHops: cfg.budgets.max_hops,
    allowedIgnored: cfg.gc.allowed_ignored_dirs, codingExecutors: cfg.runner.coding_executors,
    reviewExecutors: wf?.review_executors?.length ? wf.review_executors : cfg.runner.review_executors,
    families: cfg.runner.families, executors: cfg.runner.executors, sshHosts: cfg.runner.ssh_hosts, runner: cfg.runner, routing: cfg.routing, codingTiers: cfg.runner.coding_tiers, reviewTiers: cfg.runner.review_tiers,
    telemetryMode: cfg.telemetry?.mode ?? (cfg.telemetry?.command ? 'gate' : 'off'), getTelemetry, onQuota429,
    trackerKind: cfg.tracker.kind, workflow: wf, starting, unstarted, sessionId,
  };
}
function recordHost429(c: Ctx, executor: string, host = c.targetHost || 'local'): void {
  const tr = c.trackers429.get(host) ?? new Recent429Tracker();
  tr.record(executor);
  c.trackers429.set(host, tr);
}
function countHost429(c: Ctx, host: string): number {
  return c.trackers429.get(host)?.totalCount() ?? 0;
}
export function openCtx(dir: string, uiToken: string): Ctx {
  const ws = resolveWorkspace(dir), root = ws.worktreeRoot;
  const managedTicketWorktree = normWtKey(ws.normCwd).includes('/.git/hufu/worktrees/') || Boolean(ws.isLinkedWorktree && ws.gitCommonDir && isInsideReal(path.join(ws.gitCommonDir, 'hufu', 'worktrees'), root));
  const { cfg, file: cfgPath, sig: cfgSig } = loadConfigWithSig(root), dbFile = resolveDbPath(process.env.HUFU_DB_PATH, root), legacyZero = path.join(root, '.hufu', 'hufu.sqlite');
  if (path.resolve(legacyZero) !== path.resolve(dbFile)) { try { if (fs.statSync(legacyZero).size === 0) fs.unlinkSync(legacyZero); } catch {} }
  const store = new HufuStore(dbFile), adapter = createAdapter(cfg, { repoDir: root });
  const sessionId = crypto.randomBytes(8).toString('hex'), initVer = Number(store.getMetaJson<number>('state_version') ?? 0) || 0;
  const detectedTracker = detectRepoTracker(root, cfg);
  const ctx: Ctx = { cwd: root, managedTicketWorktree, cfg, cfgPath, cfgSig, project: detectedTracker.project, detectedTracker, maxBytes: Math.max(256, Math.min(Number(cfg.hooks.state_md_max_bytes) || 2048, 2048)), targetBranch: cfg.tracker.target_branch, targetHost: cfg.runner.target_host, uiToken, sessionId, store, adapter, engine: null as unknown as HufuEngine, ops: 0, stale: false, stateVersion: initVer, trackers429: new Map(), waveTimers: new Set(), hostHealthMap: new Map() };
  ctx.engine = new HufuEngine(store, adapter, engineOpts(cfg, trackerProjectForAdapter(cfg, detectedTracker), undefined, undefined, sessionId, () => ctx.telemetryCache ?? null, (ex, h) => recordHost429(ctx, ex, h)));
  ctx.engine.separateHostSlots = (host) => admissionCfgFor(ctx, host)?.max_review_concurrency != null;
  refreshHostHealth(ctx, ctx.targetHost || 'local');
  return ctx;
}
const TRACK_RANK: Record<string, number> = { merged: 7, merging: 6, ready_to_merge: 5, reviewing: 4, running: 4, launching: 4, queued: 3, waiting_human: 2, cancel_uncertain: 1, failed: 0, stopped: 0 };
const trackKeyOf = (t: TicketRecord): string => t.mr_iid != null ? `mr:${t.mr_iid}` : (t.branch?.trim() ? `h:${t.host || 'local'}:w${t.wave ?? 1}:br:${t.branch.trim()}` : `id:${t.id}`);
function probeKey(c: Ctx, iid: number): string {
  return `${probeIdentityOf(c)}:${iid}`;
}
export function probeCached(c: Ctx, iid: number): TrackerSnapshot | null {
  bindProbeIdentity(c);
  const cache = c.probeCache ?? (c.probeCache = new Map()), pending = c.probePending ?? (c.probePending = new Set());
  const key = probeKey(c, iid), ident = c.probeIdentity ?? probeIdentityOf(c);
  const hit = cache.get(key);
  if ((!hit || Date.now() - hit.at >= 15000) && c.project && c.cfg.tracker.kind !== 'local' && !pending.has(key)) {
    pending.add(key);
    const project = c.project;
    const t = setTimeout(() => {
      void c.adapter.probeTracker(project, iid).then((snap) => {
        if (c.probeIdentity !== ident) return;
        cache.set(key, { snap, at: Date.now() });
      }).catch(() => {}).finally(() => pending.delete(key));
    }, 0);
    t.unref?.();
  }
  return hit?.snap ?? null;
}
function remoteScoreHosts(tickets: TicketRecord[], inflightHosts: string[]): string[] {
  const hot = new Set<string>();
  const rest = new Set<string>();
  const take = (host: string | null | undefined, active: boolean) => {
    if (!host || host === 'local') return;
    if (active) { hot.add(host); rest.delete(host); }
    else if (!hot.has(host)) rest.add(host);
  };
  for (const t of tickets) take(t.host, FLYING.has(t.state) || t.state === 'ready_to_merge');
  for (const h of inflightHosts) take(h, true);
  return [...[...hot].sort(), ...[...rest].sort()].slice(0, 8);
}
export const isAutoMergeActive = (cfg: HufuConfig): boolean => cfg.workflow?.auto_merge === true && cfg.workflow?.review_mode !== 'none';
function computeMergeGate(c: Ctx, t: TicketRecord, tr: TrackerSnapshot | null = t.mr_iid != null ? probeCached(c, t.mr_iid) : null): MergeGateView {
  const auto = isAutoMergeActive(c.cfg), originHost = c.originHostMemo ?? (c.originHostMemo = repoOriginHost(c.cwd)), isLoc = c.cfg.tracker.kind === 'local' || (c.cfg.tracker.kind === 'auto' && !originHost && !c.project);
  const evOk = autoMergeEvidenceOk(c, t, c.cfg), mrBound = isLoc || (t.mr_iid != null && (!tr || tr.state === 'opened'));
  const shaOk = isLoc || !tr || tr.source_sha === t.reviewed_sha, ciOk = isLoc || !tr || (tr.ci_state === 'success' && tr.ci_head_sha === t.reviewed_sha);
  const lastSkip = (c.store.db.prepare(`SELECT summary, payload_json FROM audit_log WHERE ticket_id=? AND event_type='auto_merge_skip' ORDER BY seq DESC LIMIT 1`).get(t.id) as { summary: string; payload_json: string } | undefined);
  let skipRev: number | undefined;
  try { skipRev = (JSON.parse(lastSkip?.payload_json ?? '{}') as { rev?: number }).rev; } catch {}
  const skip = skipRev === t.revision ? lastSkip?.summary : undefined;
  const mbOk = skip !== 'merge_base' && (!tr || isSha40(tr.target_tip)), busy = Boolean(c.store.db.prepare(`SELECT 1 FROM tickets WHERE target_branch=? AND state='merging' AND id!=? LIMIT 1`).get(t.target_branch, t.id));
  const checks: MergeGateCheck[] = [
    { id: 'auto_merge', label: '自动合入开关', ok: auto, detail: auto ? '已预授权' : '关闭' },
    { id: 'review_evidence', label: '异族审查凭证', ok: evOk, detail: evOk ? '完整有效' : '待补齐' },
    { id: 'mr_bound', label: 'MR 绑定', ok: mrBound, detail: isLoc ? '本地模式' : t.mr_iid != null ? `#${t.mr_iid}` : '未绑定' },
    { id: 'remote_sha', label: '远端推送一致', ok: shaOk, detail: shaOk ? '已对齐' : '等待推送' },
    { id: 'ci', label: 'CI 门禁', ok: ciOk, detail: isLoc ? '本地免 CI' : (ciOk ? 'success' : tr?.ci_state === 'success' ? '旧提交已绿（待新提交 CI）' : (tr?.ci_state ?? '待探测')) },
    { id: 'merge_base', label: '基准同步', ok: mbOk, detail: mbOk ? '一致' : '目标已前进' },
    { id: 'branch_idle', label: '目标分支空闲', ok: !busy, detail: busy ? '合入排队' : '空闲' },
  ];
  let substate = '排队自动合入', tone: MergeGateView['tone'] = 'ok';
  const curSha = t.reviewed_sha || t.head_sha;
  if (tr?.state === 'merged' && isSha40(curSha) && tr.source_sha === curSha) { substate = '远端已合入（对账收官中）'; tone = 'ok'; }
  else if (!auto) { substate = '人工门禁暂扣'; tone = 'warn'; }
  else if (!isLoc && t.mr_iid == null) { substate = '缺 MR 绑定（无法自动合）'; tone = 'warn'; }
  else if (!evOk) { substate = '等待异族审查凭证'; tone = 'warn'; }
  else if (!shaOk) { substate = '等待推送远端'; tone = 'warn'; }
  else if (tr?.ci_state === 'failed') { substate = 'CI 失败待修'; tone = 'err'; }
  else if (tr && (tr.ci_state === 'running' || tr.ci_state === 'pending')) { substate = 'CI 运行中'; tone = 'warn'; }
  else if (!ciOk && skip === 'ci') { substate = '等待 CI 绿灯'; tone = 'warn'; }
  else if (!mbOk) { substate = '基准分支已前进'; tone = 'warn'; }
  else if (busy || skip === 'branch_busy') { substate = '排队等待目标分支'; tone = 'ok'; }
  else if (skip) { substate = REASON_CN[skip] ?? `暂缓合入（${skip}）`; tone = 'warn'; }
  return { substate, tone, blocked_step: checks.find((k) => !k.ok)?.id, checks };
}
function computeGuard(c: Ctx, tickets: TicketRecord[]): SessionGuardSnapshot {
  const health = readSessionHealth(c.cwd);
  const handoff = inspectHandoff(c.cwd, c.cfg, health);
  let stateMdBytes = 0;
  try { stateMdBytes = fs.statSync(path.join(c.cwd, '.hufu', 'STATE.md')).size; } catch {}
  let maxActiveWave = 0;
  for (const t of tickets) {
    if (t.state !== 'queued' || t.hops > 0 || t.mr_iid != null) maxActiveWave = Math.max(maxActiveWave, t.wave ?? 1);
  }
  const priorDebtTickets = maxActiveWave > 1
    ? tickets.filter((t) => (t.wave ?? 1) < maxActiveWave && !DONE.has(t.state))
    : [];
  const priorDebtIds = priorDebtTickets.map((t) => t.id);
  const prior_debt_items = priorDebtTickets.map((t) => ({
    id: t.id,
    title: t.title,
    wave: t.wave ?? 1,
    state: t.state,
    ...(t.state === 'ready_to_merge' ? { substate: computeMergeGate(c, t).substate } : {}),
  }));
  const guard: SessionGuardSnapshot = {
    active_conv: health.active_conv ?? null,
    compactions: health.compactions,
    reanchors: health.reanchors,
    transcript_bytes: health.transcript_bytes,
    tx_bytes_since_compaction: health.tx_bytes_since_compaction ?? health.transcript_bytes,
    warn_bytes: c.cfg.hooks.transcript_warn_bytes,
    state_md_bytes: stateMdBytes,
    prior_debt: priorDebtIds.length,
    prior_debt_ids: priorDebtIds,
    prior_debt_items,
    last_reanchor_at: health.last_reanchor_at,
    context_tokens: health.context_tokens ?? null,
    compaction_warn_count: c.cfg.hooks.compaction_warn_count ?? 4,
    handoff,
    observed_compact_tokens: health.observed_compact_tokens ?? null,
    compact_threshold_source: health.compact_threshold_source ?? 'default',
    context_level: health.context_level ?? 'ok',
  };
  return Object.assign(guard, { context_ceiling: health.context_ceiling ?? 512000 });
}
const HEALTH_TTL_MS = 5000, HEALTH_MAX_AGE_MS = 15000;
export function admissionCfgFor(c: Ctx, host: string) {
  const base = c.cfg.runner.admission, perHost = c.cfg.runner.ssh_hosts?.[host]?.admission;
  return base || perHost ? { ...base, ...perHost } : undefined;
}
function liveHostSnapshot(c: Ctx, host: string): HostHealthSnapshot | null {
  const inFlight = c.store.hostActiveCount(host);
  const recent429 = countHost429(c, host);
  const entry = c.hostHealthMap.get(host);
  const cached = entry?.snap && Date.now() - entry.at <= HEALTH_MAX_AGE_MS ? entry.snap : null;
  if (!cached) return null;
  const cfg = admissionCfgFor(c, host);
  const dec = evaluateAdmission({ ...cached, in_flight: inFlight, recent_429_count_60s: recent429 }, cfg, { inFlight, roleInFlight: c.store.hostActiveCount(host, 'impl'), role: 'impl', recent429 });
  return { ...cached, in_flight: inFlight, recent_429_count_60s: recent429, zone: dec.zone, reason: dec.reason };
}
async function probeHostPromise(c: Ctx, host: string): Promise<HostHealthSnapshot | null> {
  if (c.stale || !c.store.db.isOpen) return null;
  const inFlight = c.store.inflight().filter((d) => d.host === host).length;
  const recent429 = countHost429(c, host);
  return c.adapter.hostProbe ? await c.adapter.hostProbe(host) : host === 'local' ? probeLocalHost(c.cwd, 'local', inFlight, recent429) : null;
}
export function refreshHostHealth(c: Ctx, host = c.targetHost || 'local'): void {
  const cur = c.hostHealthMap.get(host);
  if (cur?.pending) return;
  if (cur && Date.now() - cur.at < HEALTH_TTL_MS) return;
  c.hostHealthMap.set(host, { snap: cur?.snap ?? null, at: cur?.at ?? 0, pending: true });
  const run = () => {
    void probeHostPromise(c, host).then((snap) => {
      if (c.stale) return;
      c.hostHealthMap.set(host, { snap, at: snap ? Date.now() : (cur?.at ?? 0), pending: false });
    }).catch(() => {
      const prev = c.hostHealthMap.get(host);
      if (!c.stale) c.hostHealthMap.set(host, { snap: prev?.snap ?? null, at: prev?.at ?? 0, pending: false });
    });
  };
  const t = setTimeout(run, 0);
  t.unref?.();
}
export async function ensureFreshHostHealth(c: Ctx, host: string): Promise<HostHealthSnapshot | null> {
  const cur = c.hostHealthMap.get(host);
  if (cur?.snap && Date.now() - cur.at <= HEALTH_TTL_MS) return cur.snap;
  try {
    const timedOut = Symbol('timeout');
    const res = await Promise.race([
      probeHostPromise(c, host),
      new Promise<typeof timedOut>((r) => setTimeout(() => r(timedOut), 4000)),
    ]);
    if (res === timedOut) return cur?.snap && Date.now() - cur.at <= HEALTH_MAX_AGE_MS ? cur.snap : null;
    if (!c.stale && res) c.hostHealthMap.set(host, { snap: res, at: Date.now(), pending: false });
    return res;
  } catch {
    return cur?.snap && Date.now() - cur.at <= HEALTH_MAX_AGE_MS ? cur.snap : null;
  }
}
export function admissionFor(c: Ctx, role: 'impl' | 'review', host: string) {
  const cfg = admissionCfgFor(c, host);
  const inFlight = c.store.hostActiveCount(host);
  const roleInFlight = c.store.hostActiveCount(host, role);
  const recent429 = countHost429(c, host);
  const entry = c.hostHealthMap.get(host);
  const fresh = entry?.snap && Date.now() - entry.at <= HEALTH_MAX_AGE_MS ? entry.snap : null;
  if (!fresh) refreshHostHealth(c, host);
  const dec = evaluateAdmission(fresh, cfg, { inFlight, roleInFlight, role, recent429 });
  const diskOk = Boolean(fresh && fresh.disk_avail_gib >= 15 && fresh.disk_used_pct < 90);
  const loadOk = Boolean(fresh && (fresh.load_ratio == null || fresh.load_ratio < 2.0));
  if (inFlight === 0 && cfg?.enabled !== false && cfg?.mem_reserve_gib === undefined && fresh && fresh.mem_avail_gib >= 2.0 && diskOk && loadOk && recent429 === 0 && ((dec.zone === 'red' && dec.reason === 'mem_low') || (role === 'review' && dec.zone === 'yellow' && dec.reason === 'mem_warm'))) {
    const revMax = cfg?.max_review_concurrency ?? Math.min(2, cfg?.max_concurrency ?? 2);
    const allow = role === 'review' ? revMax : 1;
    if (allow > 0) return { ...dec, zone: 'yellow' as const, allowCount: allow, reason: 'mem_warm' };
  }
  return dec;
}
export const setKickPending = (c: Ctx, id: string, executor?: string | null, notBeforeMs?: number) => {
  c.store.setMetaJson(`kick_pending:${id}`, { executor: executor ?? null, ...(typeof notBeforeMs === 'number' ? { not_before_ms: notBeforeMs } : {}) });
};
export const setKickPendingDirect = (store: HufuStore, id: string, executor?: string | null, notBeforeMs?: number) => {
  store.db.prepare(`INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(`kick_pending:${id}`, JSON.stringify({ executor: executor ?? null, ...(typeof notBeforeMs === 'number' ? { not_before_ms: notBeforeMs } : {}) }));
};
export const getKickPending = (c: Ctx, id: string): { executor?: string | null; not_before_ms?: number } | null => {
  return c.store.getMetaJson<{ executor?: string | null; not_before_ms?: number }>(`kick_pending:${id}`);
};
export const clearKickPending = (c: Ctx, id: string) => {
  try { c.store.db.prepare(`DELETE FROM meta WHERE key=?`).run(`kick_pending:${id}`); } catch {}
};



export function snapshot(c: Ctx, workspaces: WorkspaceSummary[] = []) {
  maybeReloadConfig(c);
  refreshTelemetry(c);
  refreshHostHealth(c, c.targetHost || 'local');
  const plan = c.store.getMetaJson<CampaignPlan>('campaign_plan');
  const tickets = c.store.listTickets(), cards = c.store.listOpenCards(), gc_queue = c.store.listGc(), gcMap = new Map(gc_queue.map((g) => [g.ticket_id, g])), known = new Map(tickets.map((t) => [t.id, t.state]));
  // 画布默认隔离历史旧战役：名单内的票 + 仍在途的票（在途票不因换计划而从看板消失）。
  const scope = resolvePlanScope(plan, tickets), members = new Set(scope.member_ids), inPlan = (t: TicketRecord): boolean => scope.scoped && members.has(t.id);
  const canvas = scope.scoped ? tickets.filter((t) => inPlan(t) || !DONE.has(t.state)) : tickets;
  type ImplHit = { ticket_id: string; executor: string; model_version: string | null; thinking: string | null };
  const implByTicket = new Map((c.store.db.prepare(`SELECT ticket_id, executor, model_version, thinking FROM dispatches WHERE role='impl' AND rowid IN (SELECT MAX(rowid) FROM dispatches WHERE role='impl' GROUP BY ticket_id)`).all() as ImplHit[]).map((r) => [r.ticket_id, r]));
  const knownExecIds = new Set<string>([...c.cfg.runner.coding_executors, ...c.engine.reviewPool, ...Object.keys(c.cfg.runner.executors ?? {})]);
  for (const host of Object.values(c.cfg.runner.ssh_hosts ?? {})) for (const id of Object.keys(host.executors ?? {})) knownExecIds.add(id);
  const mergedExecs = { ...(c.cfg.runner.executors ?? {}), ...(c.targetHost && c.targetHost !== 'local' ? (c.cfg.runner.ssh_hosts?.[c.targetHost]?.executors ?? {}) : {}) };
  const execView = (t: TicketRecord) => {
    const impl = implByTicket.get(t.id);
    const hostExecs = { ...(c.cfg.runner.executors ?? {}), ...(t.host && t.host !== 'local' ? (c.cfg.runner.ssh_hosts?.[t.host]?.executors ?? {}) : {}) };
    const spec = impl?.executor ? hostExecs[impl.executor] : undefined;
    const executor = impl?.executor ?? (t.author_family && knownExecIds.has(t.author_family) ? t.author_family : null);
    return { executor, model_version: impl?.model_version ?? (impl?.executor ? (spec?.model ?? null) : null), thinking: impl?.thinking ?? (impl?.executor ? (spec?.thinking ?? null) : null) };
  };
  const groups = new Map<string, TicketRecord[]>();
  for (const t of canvas) {
    const key = trackKeyOf(t), list = groups.get(key) ?? [];
    list.push(t); groups.set(key, list);
  }
  const tracks = [];
  for (const [key, list] of groups.entries()) {
    const sorted = [...list].sort((a, b) => (TRACK_RANK[b.state] ?? 0) - (TRACK_RANK[a.state] ?? 0) || b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id));
    const best = sorted[0]!, ev = execView(best);
    tracks.push({ key, wave: best.wave ?? 1, stream_id: best.stream_id ?? null, title: best.title, state: best.state, active_id: best.id, attempts: list.length, mr_iid: best.mr_iid, mr_url: best.mr_url, branch: best.branch, target_branch: best.target_branch, executor: ev.executor, model_version: ev.model_version, thinking: ev.thinking, progress_pct: PCT[best.state] ?? 0, merge_gate: best.state === 'ready_to_merge' ? computeMergeGate(c, best) : null, history: sorted.slice(1).map((x) => ({ id: x.id, state: x.state, title: x.title })) });
  }
  const waveMap = new Map<number, WaveSummary>();
  for (const tr of tracks) {
    const g = waveMap.get(tr.wave) ?? { wave: tr.wave, ...emptyCounts() };
    countTicket(g, tr.state);
    waveMap.set(tr.wave, g);
  }
  const waves = [...waveMap.values()].sort((a, b) => a.wave - b.wave);
  const revs = (t: TicketRecord) => c.store.db.prepare(`SELECT executor, state FROM dispatches WHERE ticket_id=? AND revision=? AND role='review'`).all(t.id, t.revision) as unknown as { executor: string; state: string }[];
  const row = (t: TicketRecord, extra: Record<string, unknown>): Record<string, any> => {
    const d = c.store.db.prepare(`SELECT role, created_at, live_activity FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(t.id) as { role: string; created_at: string; live_activity: string | null } | undefined;
    const depends_on = depsOf(t), started_at = d?.created_at ?? null, ev = execView(t);
    const liveAct = redactActivity(d?.live_activity ?? null);
    return { id: t.id, title: t.title, state: t.state, branch: t.branch, target_branch: t.target_branch, host: t.host, executor: ev.executor, model_version: ev.model_version, thinking: ev.thinking, role: d?.role ?? null, live_activity: liveAct, started_at, updated_at: t.updated_at, elapsed_s: started_at ? Math.max(0, Math.floor((Date.now() - Date.parse(started_at)) / 1000)) : null, wave: t.wave ?? 1, stream_id: t.stream_id ?? null, depends_on, blocked_by: depends_on.filter((id) => known.get(id) !== 'merged'), mr_iid: t.mr_iid, mr_url: t.mr_url, tracker_kind: c.cfg.tracker.kind, progress_pct: PCT[t.state] ?? 0, ...extra };
  };
  const ready = tickets.filter((t) => t.state === 'ready_to_merge').map((t) => row(t, { revision: t.revision, reviewed_sha: t.reviewed_sha, reviewers: revs(t).filter((r) => r.state === 'pass').map((r) => r.executor), merge_gate: computeMergeGate(c, t) }));
  const flying = tickets.filter((t) => FLYING.has(t.state)).map((t) => row(t, { hops: t.hops, reviewers: revs(t), events: c.store.why(t.id).slice(-4).map((e) => ({ event_type: e.event_type, summary: redactViewText(e.summary) })) }));
  const doneAll = tickets.filter((t) => DONE.has(t.state)).sort((a, b) => b.updated_at.localeCompare(a.updated_at)), doneInPlan = doneAll.filter(inPlan), doneOutside = doneAll.filter((t) => !inPlan(t));
  const doneRow = (t: TicketRecord) => row(t, { updated_at: t.updated_at, gc: gcMap.get(t.id) ?? null });
  const done = (scope.scoped ? doneInPlan : doneAll).slice(0, 200).map(doneRow);
  const history_done = scope.scoped ? doneOutside.slice(0, 200).map(doneRow) : [];
  // 有界历史计数与独立历史行：展开开关不依赖当前计划窗口，分母不受 200 条截断影响。
  const plan_scope = { ...scope, history: { done_total: doneAll.length, done_outside: doneAll.length - doneInPlan.length, live_outside: tickets.filter((t) => !inPlan(t) && !DONE.has(t.state)).length } };
  const executor_pools: Record<string, string> = {};
  for (const id of [...c.cfg.runner.coding_executors, ...c.engine.reviewPool]) {
    const pool = mergedExecs[id]?.telemetry_pool;
    if (pool) executor_pools[id] = pool;
  }
  const bulletins = bulletinOf(c, tickets, implByTicket, knownExecIds);
  const bulletinCounts = c.store.bulletinCounts(NOISE_LIST);
  const busyExecutors = Object.fromEntries(Object.entries(c.store.liveBusyByExecutor()).map(([k, v]) => [k, { ...v, activity: redactActivity(v.activity) }]));
  const scored = scoreBundle(c, [...new Set([...remoteScoreHosts(tickets, c.store.inflight().map((d) => d.host)), ...Object.keys(c.cfg.runner.ssh_hosts ?? {})])].slice(0, 16));
  const events = auditEventCounts(c.store.db);
  const apRaw = c.store.getMetaJson<AutopilotState>('autopilot_state');
  let autopilot: AutopilotView | null = null;
  if (apRaw && typeof apRaw.pid === 'number') {
    const running = apRaw.status === 'running' || apRaw.status === 'verifying';
    const live = running && c.store.isProcessLockLive({ pid: apRaw.pid, expires_at: apRaw.expires_at });
    const { owner: _o, expires_at: _e, ...rest } = apRaw;
    autopilot = { ...rest, status: running && !live ? 'stale' : apRaw.status, active: live, ...(rest.summary ? { summary: redactViewText(rest.summary) } : {}) };
    if (!live && apRaw.status === 'running' && Array.isArray(apRaw.ticket_ids)) {
      const states = [...new Set(apRaw.ticket_ids)].map((id) => known.get(id)).filter((state): state is TicketState => state !== undefined);
      const liveMerged = states.filter((state) => state === 'merged').length;
      const liveParked = states.filter((state) => state === 'failed' || state === 'waiting_human' || state === 'cancel_uncertain').length;
      const liveActive = states.length - liveMerged - liveParked - states.filter((state) => state === 'stopped').length;
      autopilot.merged_count = liveMerged;
      if (states.length && liveActive === 0 && liveParked === 0) {
        Object.assign(autopilot, { status: 'completed', parked_count: 0, parked_tickets: [], chain_waiting: 0 });
      }
    }
  }
  c.stateVersion = Math.max(c.stateVersion, Number(c.store.getMetaJson<number>('state_version') ?? 0));
  return { workspace_id: pathHash(c.cwd), workspaces, state_version: c.stateVersion, synced_at: new Date().toISOString(), server_version: SERVER_VERSION, terms: resolveDisplayTerms(c.cfg.display?.terms, process.env.HUFU_LOCALE ?? 'zh'), runbook_stats: runbookStats(c), mcp_drift: mcpDriftView(), telemetry_source_label: c.telemetryCache?.source_label ?? '', events_total: events.events_total, today_events_count: events.today_events_count, repo: path.basename(c.cwd) || c.project || 'hufu', target_branch: c.targetBranch, tracker_kind: c.cfg.tracker.kind, detected_tracker: c.detectedTracker, today_workload: computeTodayWorkload(c.store, tickets), workflow: redactWorkflowForView(c.cfg.workflow), routing: c.cfg.routing, config_meta: c.cfg.config_meta, capabilities: detectCapabilities(c.cwd, c.cfg), bulletin: bulletins, bulletin_total: bulletinCounts.total, bulletin_today: bulletinCounts.today, cards, ready, flying, gc_queue, done, history_done, waves, streams: summarizeStreams(plan, scope.scoped ? tickets.filter(inPlan) : tickets), tracks, plan, plan_progress: planProgress(plan, tickets), plan_scope, autopilot, release: c.store.getMetaJson('release_state'), policy: c.store.getMetaJson(`session_policy:${c.sessionId}`) ?? c.store.getMetaJson('session_policy:active'), executors: { coding: c.cfg.runner.coding_executors, review: c.engine.reviewPool, pools: executor_pools, coding_tiers: c.cfg.runner.coding_tiers ?? null, review_tiers: c.cfg.runner.review_tiers ?? null }, busy_executors: busyExecutors, host_health: liveHostSnapshot(c, c.targetHost || 'local'), guard: computeGuard(c, canvas), scorecard: scored.days, scorecard_by_host: scored.byHost, telemetry: c.telemetryCache ?? null, auto_merge: isAutoMergeActive(c.cfg), gc_auto_delete: Boolean(c.cfg.gc.auto_delete), state_doc: stateDocSummaryOf(c), slots: listGoldenSlots().map(({ id, label, summary, review_mode, max_parallel, overflow_to_ssh }) => ({ id, label, summary, review_mode, max_parallel, overflow_to_ssh })), capsules: capsuleDigests(c) };
}
export function isExternalAutopilotLive(store: HufuStore): boolean {
  const st = store.getMetaJson<AutopilotState>('autopilot_state');
  if (!st || (st.status !== 'running' && st.status !== 'verifying') || st.pid === process.pid) return false;
  return store.isProcessLockLive({ pid: st.pid, expires_at: st.expires_at });
}
export function writeStateMd(c: Ctx): void { writeStateDocument(c, snapshot); }
export const errRes = (msg: string) => ({ isError: true, content: [{ type: 'text', text: msg }] });
function remoteHostname(url: string): string {
  if (url.includes('://')) { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } }
  return (url.match(/^[^@]+@([^:/]+)[:/]/)?.[1] ?? '').toLowerCase();
}
export function repoOriginHost(cwd: string): string {
  try { return remoteHostname(execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()); } catch { return ''; }
}
const canonicalMrHost = (host: string): string => host.toLowerCase().replace(/^(?:www\.|ssh\.)(github\.com)$|^www\.(gitlab\.com)$/, '$1$2');
function mrUrlMatches(url: string, project: string, iid: number, kind: string, originHost: string): boolean {
  if (!project || !originHost) return false;
  try {
    const u = new URL(url);
    if (canonicalMrHost(u.hostname) !== canonicalMrHost(originHost)) return false;
    const proj = project.replace(/^\/+|\/+$/g, '').toLowerCase();
    const p = u.pathname.replace(/\/+$/, '').toLowerCase();
    const gh = p === `/${proj}/pull/${iid}`;
    const gl = p === `/${proj}/-/merge_requests/${iid}` || p === `/${proj}/merge_requests/${iid}`;
    return kind === 'github' ? gh : kind === 'gitlab' ? gl : false;
  } catch { return false; }
}
export function autoMergeEvidenceOk(c: Ctx, t: TicketRecord, cfg: HufuConfig = c.cfg): boolean {
  if (!isSha40(t.reviewed_sha)) return false;
  const bound = c.store.lastPayload(t.id, 'review_bound');
  if (!bound || bound.head_sha !== t.reviewed_sha || typeof bound.review_mode !== 'string' || !MODES.has(bound.review_mode)) return false;
  if (typeof bound.target_branch === 'string' && bound.target_branch !== t.target_branch) return false;
  const originHost = c.originHostMemo ?? (c.originHostMemo = repoOriginHost(c.cwd));
  const expectedKind = cfg.tracker.kind !== 'auto' ? cfg.tracker.kind : (!originHost ? 'local' : /github/i.test(originHost) ? 'github' : /gitlab/i.test(originHost) ? 'gitlab' : 'local');
  const project = trackerProjectForAdapter(cfg, c.detectedTracker);
  if (bound.project !== undefined || bound.tracker_kind !== undefined) {
    if (bound.project !== project || (bound.mr_iid != null && bound.mr_iid !== t.mr_iid) || bound.tracker_kind !== expectedKind) return false;
    if (t.mr_iid != null) {
      if (!originHost) return false;
      if (bound.mr_iid != null && (typeof bound.mr_host !== 'string' || canonicalMrHost(bound.mr_host) !== canonicalMrHost(originHost))) return false;
      if (bound.mr_iid == null && (typeof t.mr_url !== 'string' || !t.mr_url)) return false;
      if (typeof t.mr_url === 'string' && t.mr_url && !mrUrlMatches(t.mr_url, project, t.mr_iid, expectedKind, originHost)) return false;
    }
  } else if (t.mr_iid == null) {
    if (!(expectedKind === 'local' && !project)) return false;
  } else if (typeof t.mr_url !== 'string' || !mrUrlMatches(t.mr_url, project, t.mr_iid, expectedKind, originHost)) {
    return false;
  }
  const rank = (m?: string) => m === 'none' ? 0 : m === 'dual' ? 2 : 1;
  if (rank(bound.review_mode) < rank(cfg.workflow?.review_mode)) return false;
  if (bound.review_mode === 'none') return false;
  const need = bound.review_mode === 'dual' ? 2 : 1;
  const exs = Array.isArray(bound.executors) ? bound.executors.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  if (exs.length < need || typeof bound.round_handle !== 'string' || !bound.round_handle) return false;
  const famOpts = { host: t.host, sshHosts: cfg.runner.ssh_hosts, executors: cfg.runner.executors, families: cfg.runner.families };
  const authorFam = t.author_family ? (normalizeFamilyName(t.author_family) || resolveExecutorFamily(t.author_family, famOpts) || t.author_family.trim().toLowerCase()) : '';
  const fams = new Set(exs.map((e) => resolveExecutorFamily(e, famOpts)));
  if (fams.size !== exs.length || fams.has('') || (authorFam && fams.has(authorFam))) return false;
  const passes = c.store.db.prepare(`SELECT executor FROM dispatches WHERE ticket_id=? AND revision=? AND role='review' AND remote_handle=? AND state='pass'`).all(t.id, t.revision, bound.round_handle) as Array<{ executor: string }>;
  const passed = new Set(passes.map((r) => r.executor));
  if (exs.every((e) => passed.has(e))) return true;
  const ovRow = c.store.db.prepare(`SELECT summary, payload_json FROM audit_log WHERE ticket_id=? AND event_type='owner_override' ORDER BY seq DESC LIMIT 1`).get(t.id) as { summary: string; payload_json: string } | undefined;
  if (!ovRow || ovRow.summary !== t.reviewed_sha) return false;
  try {
    const p = JSON.parse(ovRow.payload_json) as { card_id?: unknown; revision?: unknown };
    if (typeof p.card_id !== 'string' || !/^card:.+:review_cap:\d+$/.test(p.card_id) || p.revision !== t.revision) return false;
    const card = c.store.db.prepare(`SELECT decision FROM cards WHERE id=? AND ticket_id=?`).get(p.card_id, t.id) as { decision: string | null } | undefined;
    return card?.decision === 'approve_override';
  } catch { return false; }
}

export const sameTarget = (a: HufuConfig, b: HufuConfig): boolean => a.tracker.kind === b.tracker.kind && a.tracker.project === b.tracker.project && a.tracker.cli === b.tracker.cli && a.tracker.target_branch === b.tracker.target_branch && a.runner.target_host === b.runner.target_host && a.runner.command === b.runner.command && JSON.stringify(a.runner.args) === JSON.stringify(b.runner.args);
export function liveAuthorizedConfig(c: Ctx, field: 'auto_merge' | 'auto_delete' | 'auto_publish_mr'): HufuConfig | null {
  try {
    maybeReloadConfig(c);
    const live = loadConfigWithSig(c.cwd).cfg;
    const on = field === 'auto_merge' ? isAutoMergeActive(live) : field === 'auto_delete' ? live.gc.auto_delete === true : live.workflow?.auto_publish_mr === true;
    return on ? live : null;
  } catch {
    return null;
  }
}

export function unboundSnapshot(workspaces: WorkspaceSummary[] = []) {
  return {
    unbound: true, workspace_id: '', workspaces, state_version: 0, synced_at: new Date().toISOString(), server_version: SERVER_VERSION,
    telemetry_source_label: '', events_total: 0, today_events_count: 0, plan_progress: null, plan_scope: null,
    repo: '未绑定工作区', target_branch: '', tracker_kind: 'local' as const, bulletin: [], bulletin_total: 0, bulletin_today: 0,
    cards: [], ready: [], flying: [], gc_queue: [], done: [], history_done: [], waves: [], streams: [] as StreamSummary[], tracks: [],
    plan: null, autopilot: null, release: null, policy: null, executors: { coding: [], review: [], pools: {} }, busy_executors: {},
    host_health: null, guard: null, scorecard: [], scorecard_by_host: {}, telemetry: null, auto_merge: false, gc_auto_delete: false,
    state_doc: null, slots: [], capsules: [] as CapsuleDigest[],
  };
}

export function unboundBoardSummary(args: Record<string, any>, workspaces: WorkspaceSummary[] = []) {
  const s = unboundSnapshot(workspaces);
  const brief = `【虎符 · 态势】未绑定项目工作区（检测到 ${workspaces.length} 个历史项目；调用时传入 cwd 或在面板顶部选择工作区）`;
  const body = args.compact === true ? { unbound: true, workspace_id: '', state_version: 0, repo: s.repo, target_branch: '', workspaces, plan: null, release: null, waves: [], streams: s.streams, tracks: [], cards: [], ready: [], gc_queue: [], guard: null, auto_merge: false, gc_auto_delete: false } : s;
  return okRes(body, brief);
}

export function boardSummary(c: Ctx, args: Record<string, any>, workspaces: WorkspaceSummary[]) {
  return boardPresentation(c, args, snapshot(c, workspaces));
}

export async function ticketDetail(c: Ctx, args: Record<string, any>) {
  const id = String(args.ticket_id ?? ''), t = c.store.getTicket(id);
  if (!t) return errRes('missing_ticket');
  bindProbeIdentity(c);
  const cache = c.detailCache ?? (c.detailCache = new Map());
  let mr_detail: MrDetail | null = null;
  if (t.mr_iid != null && c.project && c.cfg.tracker.kind !== 'local' && c.adapter.fetchMrDetail) {
    const ident = probeIdentityOf(c), reqIid = t.mr_iid, cacheKey = `${ident}:${id}:${reqIid}`;
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.at < 15000) mr_detail = hit.detail;
    else {
      const project = c.project;
      const fetched = await c.adapter.fetchMrDetail(project, reqIid).catch(() => null);
      const curT = c.store.getTicket(id);
      if (c.probeIdentity === ident && curT?.mr_iid === reqIid) {
        cache.set(cacheKey, { detail: fetched, at: Date.now() });
        mr_detail = fetched;
      }
    }
  }
  const dispatches = (c.store.db.prepare(`SELECT dispatch_id, revision, role, executor, family, state, error_code, exit_code, created_at, finished_at, model_version, thinking, head_sha, duration_ms, input_tokens, output_tokens, cache_read_tokens, live_activity FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 30`).all(id) as Array<Record<string, any>>).map((d) => ({ ...d, live_activity: redactActivity(d.live_activity) }));
  const events = redactEvents(c.store.why(id).slice(-40));
  const tr = t.mr_iid != null ? probeCached(c, t.mr_iid) : null;
  return okRes({ ticket: redactTicketForView(t), merge_gate: t.state === 'ready_to_merge' ? computeMergeGate(c, t, tr) : null, dispatches, events, mr_detail });
}
