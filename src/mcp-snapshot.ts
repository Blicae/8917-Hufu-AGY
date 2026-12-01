import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRemoteRunnerEnv, redactInlineDiff, redactTicketForView } from './env.ts';
import { evaluateAdmission, probeLocalHost, Recent429Tracker } from './admission.ts';
import { configSignature, isSha40, loadConfigWithSig, normalizeFamilyName, resolveExecutorFamily, type BulletinEntry, type CapabilityItem, type HostHealthSnapshot, type HufuConfig, type MergeGateCheck, type MergeGateView, type ModelScoreDay, type MrDetail, type RunnerAdapter, type SessionGuardSnapshot, type SessionPolicy, type TelemetryPool, type TelemetrySnapshot, type TicketRecord, type TrackerSnapshot, type WaveSummary, type WorkspaceSummary } from './types.ts';
import { HufuStore, resolveDbPath } from './store.ts';
import { HufuEngine } from './engine.ts';
import { createAdapter } from './adapter.ts';
import { inspectHandoff, readSessionHealth, redactSecrets } from './hooks.ts';
import { isInsideReal, normFsPath, pathHash, resolveWorkspace } from './workspace.ts';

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

type HostHealthEntry = { snap: HostHealthSnapshot | null; at: number; pending?: boolean };
export type Ctx = { cwd: string; cfg: HufuConfig; cfgPath: string; cfgSig: string; project: string; maxBytes: number; targetBranch: string; targetHost: string; uiToken: string; sessionId: string; store: HufuStore; adapter: RunnerAdapter; engine: HufuEngine; ops: number; stale: boolean; stateVersion: number; trackers429: Map<string, Recent429Tracker>; waveTimers: Set<ReturnType<typeof setTimeout>>; hostHealthMap: Map<string, HostHealthEntry>; submitTail?: Promise<void>; syncing?: boolean; syncQueued?: boolean; syncPromise?: Promise<void> | null; originHostMemo?: string; originUrlMemo?: string; telemetryCache?: TelemetrySnapshot | null; telemetryAt?: number; telemetryPending?: boolean; probeIdentity?: string; probeCache?: Map<string, { snap: TrackerSnapshot; at: number }>; probePending?: Set<string>; detailCache?: Map<string, { detail: MrDetail | null; at: number }>; mrLookupAt?: Map<string, number>; cuProbeAt?: Map<string, number>; indirectProbeAt?: Map<string, number>; gcHealAt?: Map<string, number>; lastProbe?: Map<string, number>; liveStamp?: Map<string, number>; scorecardCache?: { sig: string; days: ModelScoreDay[]; byHost: Record<string, ModelScoreDay[]> } };

export function maybeReloadConfig(c: Ctx): boolean {
  const sig = configSignature(c.cwd);
  if (sig === c.cfgSig) return false;
  try {
    const { cfg: live, file: f2, sig: s2 } = loadConfigWithSig(c.cwd);
    const runnerChanged = JSON.stringify(c.cfg.runner) !== JSON.stringify(live.runner) || JSON.stringify(c.cfg.tracker) !== JSON.stringify(live.tracker);
    c.cfg = live; c.cfgPath = f2; c.cfgSig = s2;
    c.project = live.tracker.project; c.targetBranch = live.tracker.target_branch; c.targetHost = live.runner.target_host;
    c.originHostMemo = undefined;
    c.originUrlMemo = undefined;
    c.hostHealthMap.clear();
    c.maxBytes = Math.max(256, Math.min(Number(live.hooks.state_md_max_bytes) || 2048, 2048));
    if (runnerChanged) {
      const nextAd = createAdapter(live, { repoDir: c.cwd });
      c.adapter = nextAd;
      c.engine.adapter = nextAd;
    }
    c.engine.project = live.tracker.project;
    c.engine.trackerKind = live.tracker.kind;
    c.engine.maxStart = Math.max(1, Math.min(live.budgets.max_start_fails ?? 3, 3));
    c.engine.maxReview = Math.max(1, Math.min(live.budgets.max_review_fails ?? 2, 2));
    c.engine.maxHops = Math.max(1, Math.min(live.budgets.max_hops ?? 8, 8));
    c.engine.allowedIgnored = new Set(live.gc.allowed_ignored_dirs);
    c.engine.codingPool = live.runner.coding_executors?.length ? live.runner.coding_executors : ['claude', 'codex'];
    c.engine.reviewPool = live.workflow?.review_executors?.length ? live.workflow.review_executors : live.runner.review_executors;
    c.engine.families = live.runner.families;
    c.engine.executors = live.runner.executors;
    c.engine.sshHosts = live.runner.ssh_hosts;
    if (live.routing) c.engine.routing = live.routing;
    c.engine.telemetryMode = live.telemetry?.mode ?? (live.telemetry?.command ? 'gate' : 'off');
    if (live.workflow) c.engine.workflow = live.workflow;
    c.originHostMemo = undefined;
    c.originUrlMemo = undefined;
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
export const oneLine = (s: string, n = 120) => [...s.replace(/\s+/g, ' ').trim()].slice(0, n).join('');
export const depsOf = (t: TicketRecord): string[] => { try { const v = JSON.parse(t.depends_on_json || '[]') as unknown; return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
export const asObj = (v: unknown): Record<string, any> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {};
export const strArr = (v: unknown): string[] | null => Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : null;
function engineOpts(cfg: HufuConfig, starting?: Set<string>, unstarted?: Set<string>, sessionId?: string, getTelemetry?: () => TelemetrySnapshot | null, onQuota429?: (executor: string, host?: string) => void) {
  const wf = cfg.workflow;
  return {
    project: cfg.tracker.project, maxStartFails: cfg.budgets.max_start_fails, maxReviewFails: cfg.budgets.max_review_fails, maxHops: cfg.budgets.max_hops,
    allowedIgnored: cfg.gc.allowed_ignored_dirs, codingExecutors: cfg.runner.coding_executors,
    reviewExecutors: wf?.review_executors?.length ? wf.review_executors : cfg.runner.review_executors,
    families: cfg.runner.families, executors: cfg.runner.executors, sshHosts: cfg.runner.ssh_hosts, routing: cfg.routing,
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
  const root = resolveWorkspace(dir).worktreeRoot;
  const { cfg, file: cfgPath, sig: cfgSig } = loadConfigWithSig(root), dbFile = resolveDbPath(process.env.HUFU_DB_PATH, root), legacyZero = path.join(root, '.hufu', 'hufu.sqlite');
  if (path.resolve(legacyZero) !== path.resolve(dbFile)) { try { if (fs.statSync(legacyZero).size === 0) fs.unlinkSync(legacyZero); } catch {} }
  const store = new HufuStore(dbFile), adapter = createAdapter(cfg, { repoDir: root });
  const sessionId = crypto.randomBytes(8).toString('hex');
  const ctx: Ctx = { cwd: root, cfg, cfgPath, cfgSig, project: cfg.tracker.project, maxBytes: Math.max(256, Math.min(Number(cfg.hooks.state_md_max_bytes) || 2048, 2048)), targetBranch: cfg.tracker.target_branch, targetHost: cfg.runner.target_host, uiToken, sessionId, store, adapter, engine: null as unknown as HufuEngine, ops: 0, stale: false, stateVersion: 0, trackers429: new Map(), waveTimers: new Set(), hostHealthMap: new Map() };
  ctx.engine = new HufuEngine(store, adapter, engineOpts(cfg, undefined, undefined, sessionId, () => ctx.telemetryCache ?? null, (ex, h) => recordHost429(ctx, ex, h)));
  refreshHostHealth(ctx, ctx.targetHost || 'local');
  return ctx;
}
function skillHit(cwd: string, keys: string[]): string {
  const want = new Set(keys), roots = [path.join(cwd, '.agents', 'skills'), path.join(os.homedir(), '.agents', 'skills'), path.join(os.homedir(), '.gemini', 'config', 'plugins')];
  for (const root of roots) {
    const q: Array<[string, number]> = [[root, 0]]; let n = 0;
    while (q.length && n < 200) {
      const [dir, depth] = q.shift()!; let ents: fs.Dirent[];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const ent of ents) {
        if (++n > 200) break;
        const base = ent.name.toLowerCase().replace(/\.(md|json)$/i, '');
        if (want.has(base)) return path.join(dir, ent.name);
        if (depth < 1 && ent.isDirectory() && ent.name !== 'node_modules' && !ent.name.startsWith('.')) q.push([path.join(dir, ent.name), depth + 1]);
      }
    }
  }
  return '';
}
function localSkills(cwd: string): Map<string, string> {
  const out = new Map<string, string>();
  const dir = path.join(cwd, '.agents', 'skills');
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || (!ent.isDirectory() && !ent.name.endsWith('.md'))) continue;
      const base = ent.name.replace(/\.md$/i, '');
      if (base) out.set(base.toLowerCase(), path.join(dir, ent.name));
    }
  } catch {}
  return out;
}
let capMemo: { key: string; items: CapabilityItem[] } | undefined;
export function detectCapabilities(cwd: string, cfg: HufuConfig): CapabilityItem[] {
  const list = cfg.workflow?.enabled_skills ?? [], auto = cfg.workflow?.auto_detect_skills !== false;
  const key = `${cwd}\0${auto}\0${cfg.tracker.kind}\0${cfg.runner.target_host}\0${cfg.runner.command}\0${list.join('\0')}`;
  if (capMemo?.key === key) return capMemo.items;
  const localMap = auto ? localSkills(cwd) : new Map<string, string>();
  const skillIds = new Map<string, string>();
  for (const id of localMap.keys()) skillIds.set(id, id);
  for (const id of list) if (id.trim()) skillIds.set(id.toLowerCase(), id);
  const items: CapabilityItem[] = [];
  for (const [lo, id] of skillIds) {
    const hit = auto ? (localMap.get(lo) ?? skillHit(cwd, [lo])) : '';
    items.push({ id, label: id, detected: Boolean(hit), enabled: list.includes(id), source: hit || (auto ? '' : 'disabled') });
  }
  const builtinName = cfg.runner.target_host && cfg.runner.target_host !== 'local' ? 'ssh-runner' : 'local-runner';
  const runSrc = cfg.runner.command === 'builtin' ? `${cfg.runner.target_host} 内置 ${builtinName}` : `${cfg.runner.target_host} ${cfg.runner.command}`;
  items.push(
    { id: 'tracker', label: `追踪 ${cfg.tracker.kind}`, detected: true, enabled: true, source: cfg.tracker.kind },
    { id: 'runner', label: `执行 ${cfg.runner.target_host} · ${cfg.runner.command === 'builtin' ? builtinName : cfg.runner.command}`, detected: true, enabled: true, source: runSrc },
  );
  capMemo = { key, items }; return items;
}
function bLevel(ev: string, summary: string): BulletinEntry['level'] {
  if ((ev === 'gc' && summary === 'done') || ev === 'gc_self_healed') return 'ok';
  if (ev.includes('fail') || ev.includes('error') || ev === 'fuse' || ev === 'cancel_uncertain' || summary.includes(':fail')) return 'err';
  if (ev === 'merged' || ev === 'reconcile_merge' || ev === 'reconcile_indirect_merge' || ev === 'reconcile_manual' || ev === 'manual_close' || ev === 'ready' || ev === 'impl_done' || ev === 'dep_unlocked' || ev === 'base_synced' || summary.includes(':pass')) return 'ok';
  if (ev === 'dep_wait' || ev === 'quota_freeze' || ev === 'review_void' || ev === 'gate_reject' || ev === 'clean_commit_nudge' || ev === 'base_sync_skip' || ev === 'self_review' || ev.startsWith('gc')) return 'warn';
  return 'info';
}
function payloadSummary(payload: string): string {
  try { const v = JSON.parse(payload) as { summary?: unknown }; return typeof v.summary === 'string' ? v.summary : ''; } catch { return ''; }
}
const NOISE_EV = new Set(['alive', 'claim_worktree', 'claim_merge', 'upsert', 'review_bound', 'reconcile_alive', 'route']);
const REASON_CN: Record<string, string> = {
  clean_commit: '工作树未提交干净或未产生新提交',
  worktree_busy: '工作树忙',
  branch_busy: '目标分支正在合入其他票',
  review_evidence: '等待异族审查完整凭证',
  no_cross_family_reviewer: '缺少非作者家族审查器',
  ci: '等待 CI 门禁通过',
  merge_base: '目标分支已前进，需先同步基准',
  mr_state: '合并请求尚未处于打开状态',
  done: '工作树已清理',
  boot_reconcile: '启动对账重排清理',
};
function cleanSum(raw: string): string {
  return raw
    .replace(/\b[0-9a-f]{40}\b/gi, '')
    .replace(/[`*_]+/g, '')
    .replace(/Reached the maximum number of turns/gi, '已达最大轮次上限')
    .replace(/worker timeout/gi, '执行超时，等待确认')
    .replace(/\s+/g, ' ')
    .trim();
}
function evLabel(ev: string, sum: string): string {
  if (ev === 'impl_done') return '编码完成';
  if (ev === 'review_verdict') return sum.endsWith(':pass') ? '复核通过' : sum.endsWith(':fail') ? '复核打回' : '复核提问';
  if (ev === 'ready') return '待合入';
  if (ev === 'merged') return '已合入';
  if (ev === 'gc') return sum === 'done' ? '已清理' : '清理提醒';
  if (ev === 'start_fail') return '执行受阻';
  if (ev === 'cancel_uncertain') return '停止待确认';
  if (ev === 'quota_freeze') return '限流冷却';
  if (ev === 'ask') return '待拍板';
  if (ev === 'decide_card') return '已解卡';
  if (ev === 'dep_unlocked') return '依赖解锁';
  if (ev === 'base_synced') return '基线已同步';
  if (ev === 'base_sync_skip') return '基线同步跳过';
  if (ev === 'dep_wait') return '等待前置';
  if (ev === 'append') return '追加需求';
  if (ev === 'stop') return '已停止';
  if (ev === 'fuse') return '预算熔断';
  if (ev === 'review_error') return '复核异常';
  if (ev === 'review_void') return '复核作废';
  if (ev === 'gate_reject') return '门禁驳回';
  if (ev === 'clean_commit_nudge') return '自动补提交提醒';
  if (ev === 'retry_impl') return '重试补提交';
  if (ev === 'self_review') return '缺异族审查';
  if (ev === 'auto_merge_skip') return '暂缓合入';
  if (ev === 'auto_gc_skip') return '暂缓清理';
  if (ev === 'reconcile_merge') return '合入对账';
  if (ev === 'reconcile_indirect_merge') return '已间接合入';
  if (ev === 'reconcile_manual') return '手动核销';
  if (ev === 'manual_close') return '人工收口';
  if (ev === 'gc_self_healed') return '清理自愈';
  return ev;
}
function payloadField(payload: string, key: string): string {
  try { const v = (JSON.parse(payload) as Record<string, unknown>)[key]; return typeof v === 'string' ? v : ''; } catch { return ''; }
}
const NOISE_LIST = [...NOISE_EV];
function bulletinOf(c: Ctx, tickets: TicketRecord[]): BulletinEntry[] {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const picked = c.store.recentAudit(200, NOISE_LIST);
  return picked.map((a) => {
    const t = byId.get(a.ticket_id), d = a.dispatch_id ? c.store.dispatch(a.dispatch_id) : undefined;
    const human = cleanSum(redactSecrets(payloadSummary(a.payload_json)).text);
    const rawFull = cleanSum(redactSecrets(payloadField(a.payload_json, 'full_summary')).text || human), label = evLabel(a.event_type, a.summary);
    const safeSum = redactSecrets(a.summary).text;
    const reason = REASON_CN[a.summary] ?? cleanSum(safeSum);
    let fallback = label;
    if (a.event_type === 'start_fail') fallback = `第 ${safeSum} 次执行未完成`;
    else if (a.event_type === 'quota_freeze') fallback = `${safeSum} 触发限流冷却`;
    else if (a.event_type === 'review_verdict') fallback = label;
    else if (a.event_type === 'gc') fallback = a.summary === 'done' ? '工作树已安全清理' : `${label}（${reason || safeSum}）`;
    else if (reason && a.summary !== 'ask' && !reason.includes(':')) fallback = `${label}（${reason}）`;
    const text = oneLine(human || fallback), detail = (rawFull || text).slice(0, 800);
    return { seq: a.seq, ts: a.created_at, ticket_id: a.ticket_id, title: t?.title || a.ticket_id, label, host: d?.host || t?.host || '', executor: d?.executor || t?.author_family || '', model_version: d?.model_version ?? null, thinking: d?.thinking ?? null, dispatch_id: a.dispatch_id ?? null, role: d?.role ?? null, duration_ms: d?.duration_ms ?? null, input_tokens: d?.input_tokens ?? null, output_tokens: d?.output_tokens ?? null, cache_read_tokens: d?.cache_read_tokens ?? null, wave: t?.wave ?? null, mr_iid: t?.mr_iid ?? null, level: bLevel(a.event_type, a.summary), text, ...(detail !== text ? { detail } : {}) };
  });
}
const clipBytes = (s: string, max: number): string => {
  const cap = Math.min(max, 2048), b = Buffer.from(s, 'utf8'); if (b.length <= cap) return s;
  let end = cap; while (end > 0 && (b[end]! & 0xc0) === 0x80) end--; return b.subarray(0, end).toString('utf8');
};
export function readPanelHtml(_cwd: string, uiToken: string): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const hit = [process.env.HUFU_APP_HTML, path.join(here, 'app.html')].find((p): p is string => Boolean(p && fs.existsSync(p)));
  if (!hit) throw new Error('missing built app.html');
  const inject = `<script>window.__HUFU_UI_TOKEN__=${JSON.stringify(uiToken)};</script>`, html = fs.readFileSync(hit, 'utf8');
  return html.includes('</head>') ? html.replace('</head>', `${inject}</head>`) : `${inject}${html}`;
}
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const strOr = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
function parseTelemetry(text: string): TelemetrySnapshot | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const meta = obj.snapshot_meta && typeof obj.snapshot_meta === 'object' && !Array.isArray(obj.snapshot_meta) ? (obj.snapshot_meta as Record<string, unknown>) : {};
  const poolsIn = obj.pools && typeof obj.pools === 'object' && !Array.isArray(obj.pools) ? (obj.pools as Record<string, unknown>) : {};
  const pools: Record<string, TelemetryPool> = {};
  for (const [k, rawPool] of Object.entries(poolsIn)) {
    if (!rawPool || typeof rawPool !== 'object' || Array.isArray(rawPool)) continue;
    const v = rawPool as Record<string, unknown>;
    const row: TelemetryPool = { pool: strOr(v.pool, k), decision: strOr(v.decision), used_pct: numOrNull(v.used_pct), cap_pct: numOrNull(v.cap_pct), hours_to_reset: numOrNull(v.hours_to_reset) };
    if (typeof v.soft_warn === 'boolean') row.soft_warn = v.soft_warn;
    if (v.burn_pressure !== undefined) row.burn_pressure = numOrNull(v.burn_pressure);
    if (typeof v.reason === 'string') row.reason = v.reason;
    pools[k] = row;
  }
  return {
    source: strOr(meta.source) || strOr(obj.source) || 'telemetry',
    stale: meta.stale === true || (meta.stale === undefined && obj.stale === true),
    checked_at: strOr(obj.checked_at) || strOr(obj.checked_at_bj) || new Date().toISOString(),
    pools,
  };
}
function finishTelemetry(c: Ctx, snap: TelemetrySnapshot | null): void {
  c.telemetryPending = false;
  c.telemetryAt = Date.now();
  c.telemetryCache = snap;
}
function resolveTelemetryCmd(c: Ctx): { command: string; args: string[]; ttl_ms: number } | null {
  const t = c.cfg.telemetry;
  return t?.command && t.mode !== 'off' ? t : null;
}
function refreshTelemetry(c: Ctx): void {
  if (c.telemetryPending) return;
  const tel = resolveTelemetryCmd(c);
  if (!tel?.command) { if (c.telemetryCache) c.telemetryCache = null; return; }
  const waitMs = c.telemetryCache ? (tel.ttl_ms ?? 60000) : 15000;
  if (c.telemetryAt != null && Date.now() - c.telemetryAt < waitMs) return;
  c.telemetryPending = true;
  const run = () => {
    const liveTel = resolveTelemetryCmd(c);
    if (!liveTel?.command) { finishTelemetry(c, null); return; }
    try {
      const child = execFile(liveTel.command, liveTel.args, { shell: false, timeout: 10000, windowsHide: true, encoding: 'utf8', env: buildRemoteRunnerEnv(process.env) }, (err, stdout) => {
        if (err) { finishTelemetry(c, null); return; }
        try { finishTelemetry(c, parseTelemetry(typeof stdout === 'string' ? stdout : '')); }
        catch { finishTelemetry(c, null); }
      });
      child.on?.('error', () => finishTelemetry(c, null));
      child.unref?.();
    } catch { finishTelemetry(c, null); }
  };
  const t = setTimeout(run, 50);
  t.unref?.();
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
function cachedScoreBundle(c: Ctx, hosts: string[]): { days: ModelScoreDay[]; byHost: Record<string, ModelScoreDay[]> } {
  const sig = `${c.store.scorecardSig()}|${hosts.join(',')}`;
  const hit = c.scorecardCache;
  if (hit?.sig === sig) return { days: hit.days, byHost: hit.byHost };
  const now = new Date();
  const days = c.store.scorecardHistory(7, now);
  const byHost: Record<string, ModelScoreDay[]> = { all: days, local: c.store.scorecardHistory(7, now, { host: 'local' }) };
  for (const h of hosts) byHost[h] = c.store.scorecardHistory(7, now, { host: h });
  c.scorecardCache = { sig, days, byHost };
  return { days, byHost };
}
const isAutoMergeActive = (cfg: HufuConfig): boolean => cfg.workflow?.auto_merge === true && cfg.workflow?.review_mode !== 'none';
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
  const inFlight = c.store.inflight().filter((d) => d.host === host).length;
  const recent429 = countHost429(c, host);
  const entry = c.hostHealthMap.get(host);
  const cached = entry?.snap && Date.now() - entry.at <= HEALTH_MAX_AGE_MS ? entry.snap : null;
  if (!cached) return null;
  const cfg = admissionCfgFor(c, host);
  const dec = evaluateAdmission({ ...cached, in_flight: inFlight, recent_429_count_60s: recent429 }, cfg, { inFlight, role: 'impl', recent429 });
  return { ...cached, in_flight: inFlight, recent_429_count_60s: recent429, zone: dec.zone, reason: dec.reason };
}
function probeHostPromise(c: Ctx, host: string): Promise<HostHealthSnapshot | null> {
  const inFlight = c.store.inflight().filter((d) => d.host === host).length;
  const recent429 = countHost429(c, host);
  return c.adapter.hostProbe
    ? c.adapter.hostProbe(host)
    : host === 'local'
      ? Promise.resolve(probeLocalHost(c.cwd, 'local', inFlight, recent429))
      : Promise.resolve(null);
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
  const recent429 = countHost429(c, host);
  const entry = c.hostHealthMap.get(host);
  const fresh = entry?.snap && Date.now() - entry.at <= HEALTH_MAX_AGE_MS ? entry.snap : null;
  if (!fresh) refreshHostHealth(c, host);
  const dec = evaluateAdmission(fresh, cfg, { inFlight, role, recent429 });
  const diskOk = Boolean(fresh && fresh.disk_avail_gib >= 15 && fresh.disk_used_pct < 90);
  const loadOk = Boolean(fresh && (fresh.load_ratio == null || fresh.load_ratio < 2.0));
  if (inFlight === 0 && cfg?.enabled !== false && cfg?.mem_reserve_gib === undefined && fresh && fresh.mem_avail_gib >= 2.0 && diskOk && loadOk && recent429 === 0 && ((dec.zone === 'red' && dec.reason === 'mem_low') || (role === 'review' && dec.zone === 'yellow' && dec.reason === 'mem_warm'))) {
    const revMax = cfg?.max_concurrency != null ? Math.min(2, Math.max(0, cfg.max_concurrency)) : 2;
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
  const tickets = c.store.listTickets(), cards = c.store.listOpenCards(), gc_queue = c.store.listGc(), gcMap = new Map(gc_queue.map((g) => [g.ticket_id, g])), known = new Map(tickets.map((t) => [t.id, t.state]));
  const lastImpl = (t: TicketRecord) => c.store.db.prepare(`SELECT executor, model_version, thinking FROM dispatches WHERE ticket_id=? AND revision=? AND role='impl' ORDER BY created_at DESC LIMIT 1`).get(t.id, t.revision) as { executor: string; model_version: string | null; thinking: string | null } | undefined;
  const groups = new Map<string, TicketRecord[]>();
  for (const t of tickets) {
    const key = trackKeyOf(t), list = groups.get(key) ?? [];
    list.push(t); groups.set(key, list);
  }
  const tracks = [];
  for (const [key, list] of groups.entries()) {
    const sorted = [...list].sort((a, b) => (TRACK_RANK[b.state] ?? 0) - (TRACK_RANK[a.state] ?? 0) || b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id));
    const best = sorted[0]!, impl = lastImpl(best);
    tracks.push({ key, wave: best.wave ?? 1, title: best.title, state: best.state, active_id: best.id, attempts: list.length, mr_iid: best.mr_iid, mr_url: best.mr_url, branch: best.branch, target_branch: best.target_branch, executor: impl?.executor ?? best.author_family, model_version: impl?.model_version ?? null, thinking: impl?.thinking ?? null, progress_pct: PCT[best.state] ?? 0, merge_gate: best.state === 'ready_to_merge' ? computeMergeGate(c, best) : null, history: sorted.slice(1).map((x) => ({ id: x.id, state: x.state, title: x.title })) });
  }
  const waveMap = new Map<number, WaveSummary>();
  for (const tr of tracks) {
    const g = waveMap.get(tr.wave) ?? { wave: tr.wave, total: 0, merged: 0, ready: 0, active: 0, attention: 0, failed: 0 };
    g.total += 1;
    if (tr.state === 'merged') g.merged += 1;
    else if (tr.state === 'ready_to_merge') g.ready += 1;
    else if (tr.state === 'waiting_human' || tr.state === 'cancel_uncertain') g.attention += 1;
    else if (tr.state === 'failed') g.failed += 1;
    else if (tr.state === 'stopped') g.stopped = (g.stopped ?? 0) + 1;
    else g.active += 1;
    waveMap.set(tr.wave, g);
  }
  const waves = [...waveMap.values()].sort((a, b) => a.wave - b.wave);
  const revs = (t: TicketRecord) => c.store.db.prepare(`SELECT executor, state FROM dispatches WHERE ticket_id=? AND revision=? AND role='review'`).all(t.id, t.revision) as unknown as { executor: string; state: string }[];
  const row = (t: TicketRecord, extra: Record<string, unknown>): Record<string, any> => {
    const d = c.store.db.prepare(`SELECT role, created_at, live_activity FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(t.id) as { role: string; created_at: string; live_activity: string | null } | undefined;
    const depends_on = depsOf(t), started_at = d?.created_at ?? null, impl = lastImpl(t);
    const liveAct = d?.live_activity ? redactViewText(d.live_activity) : null;
    return { id: t.id, title: t.title, state: t.state, branch: t.branch, target_branch: t.target_branch, host: t.host, executor: impl?.executor ?? t.author_family, model_version: impl?.model_version ?? null, thinking: impl?.thinking ?? null, role: d?.role ?? null, live_activity: liveAct, started_at, updated_at: t.updated_at, elapsed_s: started_at ? Math.max(0, Math.floor((Date.now() - Date.parse(started_at)) / 1000)) : null, wave: t.wave ?? 1, depends_on, blocked_by: depends_on.filter((id) => known.get(id) !== 'merged'), mr_iid: t.mr_iid, mr_url: t.mr_url, tracker_kind: c.cfg.tracker.kind, progress_pct: PCT[t.state] ?? 0, ...extra };
  };
  const ready = tickets.filter((t) => t.state === 'ready_to_merge').map((t) => row(t, { revision: t.revision, reviewed_sha: t.reviewed_sha, reviewers: revs(t).filter((r) => r.state === 'pass').map((r) => r.executor), merge_gate: computeMergeGate(c, t) }));
  const flying = tickets.filter((t) => FLYING.has(t.state)).map((t) => row(t, { hops: t.hops, reviewers: revs(t), events: c.store.why(t.id).slice(-4).map((e) => ({ event_type: e.event_type, summary: redactViewText(e.summary) })) }));
  const done = tickets.filter((t) => DONE.has(t.state)).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 200).map((t) => row(t, { updated_at: t.updated_at, gc: gcMap.get(t.id) ?? null }));
  const executor_pools: Record<string, string> = {};
  for (const id of [...c.cfg.runner.coding_executors, ...c.engine.reviewPool]) {
    const pool = c.cfg.runner.executors?.[id]?.telemetry_pool;
    if (pool) executor_pools[id] = pool;
  }
  const bulletins = bulletinOf(c, tickets);
  const bulletinCounts = c.store.bulletinCounts(NOISE_LIST);
  const busyExecutors = Object.fromEntries(Object.entries(c.store.liveBusyByExecutor()).map(([k, v]) => [k, { ...v, activity: v.activity ? redactViewText(v.activity) : null }]));
  const scored = cachedScoreBundle(c, remoteScoreHosts(tickets, c.store.inflight().map((d) => d.host)));
  return { workspace_id: pathHash(c.cwd), workspaces, state_version: c.stateVersion, synced_at: new Date().toISOString(), server_version: SERVER_VERSION, repo: path.basename(c.cwd) || c.project || 'hufu', target_branch: c.targetBranch, tracker_kind: c.cfg.tracker.kind, workflow: c.cfg.workflow, routing: c.cfg.routing, config_meta: c.cfg.config_meta, capabilities: detectCapabilities(c.cwd, c.cfg), bulletin: bulletins, bulletin_total: bulletinCounts.total, bulletin_today: bulletinCounts.today, cards, ready, flying, gc_queue, done, waves, tracks, plan: c.store.getMetaJson('campaign_plan'), release: c.store.getMetaJson('release_state'), policy: c.store.getMetaJson(`session_policy:${c.sessionId}`), executors: { coding: c.cfg.runner.coding_executors, review: c.engine.reviewPool, pools: executor_pools }, busy_executors: busyExecutors, host_health: liveHostSnapshot(c, c.targetHost || 'local'), guard: computeGuard(c, tickets), scorecard: scored.days, scorecard_by_host: scored.byHost, telemetry: c.telemetryCache ?? null, auto_merge: isAutoMergeActive(c.cfg), gc_auto_delete: Boolean(c.cfg.gc.auto_delete) };
}
function refuseOutside(c: Ctx, p: string, allowMissing = false): void {
  let st: fs.Stats;
  try { st = fs.lstatSync(p); }
  catch (e) {
    if (allowMissing && (e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  if (st.isSymbolicLink()) throw new Error(`refusing symlink: ${p}`);
  if (!isInsideReal(c.cwd, p)) throw new Error(`refusing path outside workspace: ${p}`);
}
export function writeStateMd(c: Ctx): void {
  const tmps: string[] = [];
  try {
    const s = snapshot(c);
    const dir = path.join(c.cwd, '.hufu');
    const target = path.join(dir, 'STATE.md');
    if (s.tracks.length === 0 && s.cards.length === 0 && s.gc_queue.length === 0 && !s.plan && !s.release && !fs.existsSync(target)) return;
    const rawCid = (s.plan as { campaign_id?: unknown } | null)?.campaign_id;
    const cid = typeof rawCid === 'string' && /^[A-Za-z0-9._-]{1,48}$/.test(rawCid.trim()) ? rawCid.trim() : '';
    const sum = `- 待拍板: ${s.cards.length} | 待合入: ${s.ready.length} | 在飞: ${s.flying.length} | 待清理: ${s.gc_queue.length}`;
    const goal = (s.plan as { goal?: string; milestone?: string } | null)?.goal;
    const ms = (s.plan as { milestone?: string } | null)?.milestone;
    const trMerged = s.tracks.filter((x) => x.state === 'merged').length;
    const trReady = s.tracks.filter((x) => x.state === 'ready_to_merge').length;
    const trHold = s.tracks.filter((x) => x.state === 'waiting_human' || x.state === 'cancel_uncertain').length;
    const trActive = s.tracks.filter((x) => !['merged', 'ready_to_merge', 'waiting_human', 'cancel_uncertain', 'failed', 'stopped'].includes(x.state)).length;
    const wStr = s.waves.map((w) => `W${w.wave}:${w.merged}/${w.total}`).join(' ');
    const headExtra = [
      goal ? oneLine(`- 目标: ${goal}${ms ? ` · ${ms}` : ''}`, 120) : '',
      s.tracks.length ? oneLine(`- 方向: ${s.tracks.length}（已合 ${trMerged} · 待合 ${trReady} · 推进 ${trActive} · 待裁 ${trHold}）${wStr ? `| 波次: ${wStr}` : ''}`, 120) : '',
      s.guard.prior_debt > 0 ? oneLine(`- 前轮欠账: ${s.guard.prior_debt} 项未收口（${s.guard.prior_debt_ids.slice(0, 4).join(', ')}）`, 120) : '',
    ].filter(Boolean);
    const activeTracks = s.tracks.filter((x) => !['merged', 'ready_to_merge', 'failed', 'stopped'].includes(x.state));
    const mid = [...s.cards.slice(0, 4).map((x) => oneLine(`- [CARD ${x.kind}] ${x.ticket_id} (${x.id}): ${x.title}`, 120)), ...s.ready.slice(0, 4).map((r) => oneLine(`- [READY] ${r.id} (${String(r.reviewed_sha ?? '').slice(0, 8)}) ${r.title}`, 120)), ...activeTracks.slice(0, 6).map((f) => oneLine(`- [${f.state}] ${f.active_id} (${f.attempts}轮) ${f.title}`, 120)), ...s.gc_queue.slice(0, 3).map((g) => oneLine(`- [GC ${g.state}] ${g.ticket_id}: ${g.worktree}`, 120))];
    const tail = ['## Latest Bulletin', ...(s.bulletin ?? []).slice(-4).map((b) => oneLine(`- ${b.text}`, 125))];
    const header = cid ? `<!-- hufu:v=${c.stateVersion} campaign=${cid} -->` : `<!-- hufu:v=${c.stateVersion} -->`;
    const pack = () => [header, '# Hufu Live State', sum, ...headExtra, ...mid, ...tail].slice(0, 60);
    let lines = pack();
    while (mid.length && Buffer.byteLength(lines.join('\n') + '\n', 'utf8') > Math.min(c.maxBytes, 2048)) { mid.pop(); lines = pack(); }
    const content = clipBytes(redactSecrets(lines.join('\n') + '\n').text, c.maxBytes);
    fs.mkdirSync(dir, { recursive: true });
    refuseOutside(c, dir);
    refuseOutside(c, target, true);
    c.stateVersion += 1;
    const stamped = content.replace(/hufu:v=\d+/, `hufu:v=${c.stateVersion}`);
    const writeAtomicSafe = (dest: string, data: string) => {
      const tmp = `${dest}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
      const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      tmps.push(tmp);
      try { fs.writeFileSync(fd, data, 'utf8'); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, dest);
    };
    writeAtomicSafe(target, stamped);
    if (cid) {
      const cDir = path.join(dir, 'states');
      fs.mkdirSync(cDir, { recursive: true });
      refuseOutside(c, cDir);
      const cTarget = path.join(cDir, `${cid}.md`);
      refuseOutside(c, cTarget, true);
      writeAtomicSafe(cTarget, stamped);
    }
  } catch (e) { process.stderr.write(`[hufu] STATE.md write err: ${(e as Error).message}\n`); }
  finally { for (const tmp of tmps) { try { fs.rmSync(tmp, { force: true }); } catch { /* already renamed */ } } }
}
const PREVIEW_MAX = 16384;
const PREVIEW_OWNER = /^[0-9a-f]{6,24}$/i;
export function docPreviewRel(doc: unknown, ownerRaw: unknown): string {
  if (doc === 'state') {
    if (ownerRaw !== undefined && ownerRaw !== null && String(ownerRaw).trim() !== '') throw new Error('invalid_owner');
    return '.hufu/STATE.md';
  }
  if (doc !== 'handoff') throw new Error('invalid_doc');
  if (typeof ownerRaw === 'string' && ownerRaw.trim()) {
    const owner = ownerRaw.trim();
    if (!PREVIEW_OWNER.test(owner)) throw new Error('invalid_owner');
    return `.hufu/handoffs/${owner.toLowerCase()}.md`;
  }
  return '.hufu/HANDOFF.md';
}
export function readDocPreview(root: string, rel: string): { text: string; rel: string; truncated: boolean; bytes: number } {
  const file = path.resolve(root, ...rel.split('/'));
  const dir = path.dirname(file);
  if (!isInsideReal(root, dir)) throw new Error('unsafe_path');
  let dst: fs.Stats;
  try { dst = fs.lstatSync(dir); }
  catch (e) { throw (e as NodeJS.ErrnoException).code === 'ENOENT' ? new Error('missing_doc') : new Error('unsafe_path'); }
  if (dst.isSymbolicLink() || !dst.isDirectory() || !isInsideReal(root, dir)) throw new Error('unsafe_path');
  let st: fs.Stats;
  try { st = fs.lstatSync(file); }
  catch (e) { throw (e as NodeJS.ErrnoException).code === 'ENOENT' ? new Error('missing_doc') : new Error('unsafe_path'); }
  if (st.isSymbolicLink() || !st.isFile() || !isInsideReal(root, file)) throw new Error('unsafe_path');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const dst2 = fs.lstatSync(dir);
    if (dst2.isSymbolicLink() || !dst2.isDirectory() || !isInsideReal(root, dir)) throw new Error('unsafe_path');
    if ((dst.ino !== 0 && dst2.ino !== dst.ino) || (dst.dev !== 0 && dst2.dev !== dst.dev)) throw new Error('unsafe_path');
    const fst = fs.fstatSync(fd);
    if (fst.isSymbolicLink() || !fst.isFile() || !isInsideReal(root, file)) throw new Error('unsafe_path');
    if ((st.ino !== 0 && fst.ino !== st.ino) || (st.dev !== 0 && fst.dev !== st.dev)) throw new Error('unsafe_path');
    const buf = Buffer.allocUnsafe(Math.min(fst.size, PREVIEW_MAX));
    const n = buf.length ? fs.readSync(fd, buf, 0, buf.length, 0) : 0;
    return { text: redactSecrets(buf.subarray(0, n).toString('utf8')).text, rel, truncated: fst.size > PREVIEW_MAX, bytes: fst.size };
  } finally { fs.closeSync(fd); }
}
export const okRes = (data: unknown, text?: string) => ({ content: [{ type: 'text', text: text ?? JSON.stringify(data) }], structuredContent: data });
export const errRes = (msg: string) => ({ isError: true, content: [{ type: 'text', text: msg }] });
/** 展示用脱敏：先挡键值口令，再挡独立令牌。不写回存储。 */
function redactViewText(v: string): string {
  return redactSecrets(redactInlineDiff(v)).text;
}
/** 回包里的票据副本。title、tips、pending_input_json 与 verify_commands 均只在展示层打码，库内保持原样。 */
export function presentTicket<T extends { title?: string; tips?: string | null; pending_input_json?: string; verify_commands?: string[][] }>(ticket: T | null | undefined): T | null | undefined {
  if (!ticket) return ticket;
  const out = { ...redactTicketForView(ticket) };
  if (typeof out.title === 'string') out.title = redactViewText(out.title);
  if (typeof out.tips === 'string') out.tips = redactViewText(out.tips);
  if (typeof out.pending_input_json === 'string') out.pending_input_json = redactJsonText(out.pending_input_json);
  return out;
}
const redactJsonText = (raw: string): string => {
  try {
    const walk = (v: unknown): unknown => typeof v === 'string'
      ? redactViewText(v)
      : Array.isArray(v)
        ? v.map(walk)
        : v && typeof v === 'object'
          ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, walk(val)]))
          : v;
    return JSON.stringify(walk(JSON.parse(raw)));
  } catch { return redactViewText(raw); }
};
export const redactEvents = (rows: ReturnType<HufuStore['why']>) => rows.map((e) => ({ ...e, summary: redactViewText(e.summary), payload_json: redactJsonText(e.payload_json) }));

const WHY_LABEL: Record<string, string> = {
  upsert: '提交', dep_wait: '等待依赖', dep_unlocked: '依赖已满足', base_synced: '基线已同步', base_sync_skip: '基线同步跳过', impl_done: '编码完成', review_bound: '进入审查',
  review_verdict: '审查结论', review_void: '审查作废', review_group_wait: '等待同组编码', ready: '待合并',
  scope_violation: '越界', verify_failed: '校验失败', quota_freeze: '额度冻结', start_fail: '启动失败',
  append: '追加需求', gate_reject: '门禁拒绝', clean_commit_nudge: '补提交提醒', retry_impl: '重试编码', reconcile_merge: '已核销合入', reconcile_indirect_merge: '间接合入',
  manual_close: '手动收口', decide_card: '卡片裁决', retry_in_place: '原地重试', stop: '停止',
};
/** 审计链的短时间线。已脱敏、只保留最近若干条，并限制总长度。 */
export function formatWhy(events: Array<{ event_type?: string; summary?: string; created_at?: string }>, ticket?: { id?: string; state?: string; title?: string } | null): string {
  const clip = (v: unknown, n: number) => oneLine(redactViewText(typeof v === 'string' ? v : ''), n);
  const id = clip(ticket?.id, 80);
  const state = clip(ticket?.state, 40);
  const title = clip(ticket?.title, 60);
  const head = [id, state ? `[${state}]` : '', title ? `「${title}」` : ''].filter(Boolean).join(' ');
  const recent = events.slice(-10);
  if (!recent.length) return head ? `${head}：尚无审计事件` : '尚无审计事件';
  const bits = recent.map((e) => {
    const type = clip(e.event_type, 40) || 'event';
    const label = WHY_LABEL[type] ?? type;
    const when = typeof e.created_at === 'string' ? (e.created_at.match(/T(\d{2}:\d{2}:\d{2})/)?.[1] ?? '') : '';
    const sum = clip(e.summary, 72);
    const body = sum && sum !== type ? `${label}(${type}): ${sum}` : `${label}(${type})`;
    return when ? `${when} ${body}` : body;
  });
  const omitted = events.length > recent.length ? `（仅最近 ${recent.length} 条）` : '';
  const text = `${head ? `${head}\n` : ''}${bits.join(' → ')}${omitted}`;
  const chars = [...text];
  return chars.length <= 800 ? text : `${chars.slice(0, 799).join('')}…`;
}

function remoteHostname(url: string): string {
  if (url.includes('://')) { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } }
  return (url.match(/^[^@]+@([^:/]+)[:/]/)?.[1] ?? '').toLowerCase();
}
export function repoOriginHost(cwd: string): string {
  try { return remoteHostname(execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()); } catch { return ''; }
}
function mrUrlMatches(url: string, project: string, iid: number, kind: string, originHost: string): boolean {
  if (!project || !originHost) return false;
  try {
    const u = new URL(url);
    if (u.hostname.toLowerCase() !== originHost) return false;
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
  if (bound.project !== undefined || bound.tracker_kind !== undefined) {
    if (bound.project !== cfg.tracker.project || (bound.mr_iid != null && bound.mr_iid !== t.mr_iid) || bound.tracker_kind !== expectedKind) return false;
    if (t.mr_iid != null) {
      if (!originHost) return false;
      if (bound.mr_iid != null && (typeof bound.mr_host !== 'string' || bound.mr_host !== originHost)) return false;
      if (bound.mr_iid == null && (typeof t.mr_url !== 'string' || !t.mr_url)) return false;
      if (typeof t.mr_url === 'string' && t.mr_url && !mrUrlMatches(t.mr_url, cfg.tracker.project, t.mr_iid, expectedKind, originHost)) return false;
    }
  } else if (t.mr_iid == null) {
    if (!(expectedKind === 'local' && !cfg.tracker.project)) return false;
  } else if (typeof t.mr_url !== 'string' || !mrUrlMatches(t.mr_url, cfg.tracker.project, t.mr_iid, expectedKind, originHost)) {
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
export function liveAuthorizedConfig(c: Ctx, field: 'auto_merge' | 'auto_delete'): HufuConfig | null {
  try {
    maybeReloadConfig(c);
    const live = loadConfigWithSig(c.cwd).cfg;
    const on = field === 'auto_merge' ? isAutoMergeActive(live) : live.gc.auto_delete === true;
    return on ? live : null;
  } catch {
    return null;
  }
}

export function unboundSnapshot(workspaces: WorkspaceSummary[] = []) {
  return {
    unbound: true,
    workspace_id: '',
    workspaces,
    state_version: 0,
    synced_at: new Date().toISOString(),
    server_version: SERVER_VERSION,
    repo: '未绑定工作区',
    target_branch: '',
    tracker_kind: 'local' as const,
    bulletin: [],
    bulletin_total: 0,
    bulletin_today: 0,
    cards: [],
    ready: [],
    flying: [],
    gc_queue: [],
    done: [],
    waves: [],
    tracks: [],
    plan: null,
    release: null,
    policy: null,
    executors: { coding: [], review: [], pools: {} },
    busy_executors: {},
    host_health: null,
    guard: null,
    scorecard: [],
    scorecard_by_host: {},
    telemetry: null,
    auto_merge: false,
    gc_auto_delete: false,
  };
}

export function unboundBoardSummary(args: Record<string, any>, workspaces: WorkspaceSummary[] = []) {
  const s = unboundSnapshot(workspaces);
  const brief = `【虎符 · 态势】未绑定项目工作区（检测到 ${workspaces.length} 个历史项目；调用时传入 cwd 或在面板顶部选择工作区）`;
  const body = args.compact === true ? { unbound: true, workspace_id: '', state_version: 0, repo: s.repo, target_branch: '', workspaces, plan: null, release: null, waves: [], tracks: [], cards: [], ready: [], gc_queue: [], guard: null, auto_merge: false, gc_auto_delete: false } : s;
  return okRes(body, brief);
}

export function boardSummary(c: Ctx, args: Record<string, any>, workspaces: WorkspaceSummary[]) {
  const s = snapshot(c, workspaces);
  const trMerged = s.tracks.filter((x) => x.state === 'merged').length;
  const trReady = s.tracks.filter((x) => x.state === 'ready_to_merge').length;
  const trHold = s.tracks.filter((x) => x.state === 'waiting_human' || x.state === 'cancel_uncertain').length;
  const trActive = s.tracks.filter((x) => !['merged', 'ready_to_merge', 'waiting_human', 'cancel_uncertain', 'failed', 'stopped'].includes(x.state)).length;
  const goal = (s.plan as { goal?: string } | null)?.goal;
  const cfgSrc = s.config_meta?.sources?.length ? s.config_meta.sources.join('+') : 'default';
  const runnerLabel = c.cfg.runner.command === 'builtin' ? 'builtin' : path.basename(c.cfg.runner.command);
  const safeCfgMeta = s.config_meta ? { sources: s.config_meta.sources, active_profile: s.config_meta.active_profile ?? null, ignored_untrusted: s.config_meta.ignored_untrusted } : undefined;
  const convTag = s.guard?.active_conv ? ` · 会话=${s.guard.active_conv.slice(0, 8)}` : '';
  const brief = [
    `【虎符 · 态势】${s.repo}${s.target_branch ? ` (${s.target_branch})` : ''}${convTag}`,
    goal ? `目标=${oneLine(goal, 80)}` : '',
    `配置=${cfgSrc} · runner=${runnerLabel}(${c.targetHost})`,
    `方向=${s.tracks.length}(已合${trMerged}/待合${trReady}/推进${trActive}/待裁${trHold}), 待拍板=${s.cards.length}, 待清理=${s.gc_queue.length}`,
    s.waves.length ? `波次=${s.waves.map((w) => { const eff = Math.max(0, w.total - (w.stopped ?? 0)); return eff === 0 ? `W${w.wave}:无有效项` : `W${w.wave}:${w.merged}/${eff}`; }).join(' ')}` : '',
    s.cards.length ? `待处理卡=${s.cards.slice(0, 5).map((x) => `${x.id}(${x.ticket_id}:${x.kind})`).join('; ')}` : '',
  ].filter(Boolean).join('\n');
  const { bulletin_total: _bulletinTotal, bulletin_today: _bulletinToday, scorecard_by_host: _scorecardByHost, ...boardSnap } = s;
  const body = args.compact === true ? { workspace_id: s.workspace_id, state_version: s.state_version, repo: s.repo, target_branch: s.target_branch, ...(safeCfgMeta ? { config_meta: safeCfgMeta } : {}), plan: s.plan, release: s.release, waves: s.waves, tracks: s.tracks, cards: s.cards, ready: s.ready, flying: s.flying, gc_queue: s.gc_queue, guard: s.guard, auto_merge: s.auto_merge, gc_auto_delete: s.gc_auto_delete } : boardSnap;
  return okRes(body, brief);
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
  const dispatches = (c.store.db.prepare(`SELECT dispatch_id, revision, role, executor, family, state, error_code, exit_code, created_at, finished_at, model_version, thinking, head_sha, duration_ms, input_tokens, output_tokens, cache_read_tokens, live_activity FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 30`).all(id) as Array<Record<string, any>>).map((d) => ({ ...d, live_activity: typeof d.live_activity === 'string' ? redactSecrets(d.live_activity).text : d.live_activity }));
  const events = redactEvents(c.store.why(id).slice(-40));
  const tr = t.mr_iid != null ? probeCached(c, t.mr_iid) : null;
  return okRes({ ticket: redactTicketForView(t), merge_gate: t.state === 'ready_to_merge' ? computeMergeGate(c, t, tr) : null, dispatches, events, mr_detail });
}

export function setCampaign(c: Ctx, args: Record<string, any>, flag: { mutated: boolean }) {
  const objOrNull = (v: unknown, label: string): Record<string, unknown> | null => {
    if (v === null) return null;
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    throw new Error(`invalid_${label}`);
  };
  const codingAllow = new Set([...c.cfg.runner.coding_executors, ...c.cfg.runner.review_executors]);
  const reviewAllow = new Set([...c.engine.reviewPool, ...c.cfg.runner.review_executors]);
  const checkPin = (val: unknown, allow: Set<string>): string | null | undefined => {
    if (val === undefined) return undefined;
    if (val === null) return null;
    if (typeof val !== 'string') throw new Error('invalid_policy');
    const s = val.trim();
    if (!s || !/^[a-zA-Z0-9._-]+$/.test(s) || !allow.has(s)) throw new Error('invalid_policy');
    return s;
  };
  const checkOptStr = (val: unknown, label: string): string | undefined => {
    if (val === undefined) return undefined;
    if (typeof val !== 'string') throw new Error(`invalid_${label}`);
    return val;
  };
  let plan: Record<string, unknown> | null | undefined, release: Record<string, unknown> | null | undefined, policy: SessionPolicy | null | undefined;
  try {
    if ('plan' in args) plan = objOrNull(args.plan, 'plan');
    if ('release' in args) release = objOrNull(args.release, 'release');
    if ('policy' in args) {
      const pObj = objOrNull(args.policy, 'policy');
      if (pObj === null) policy = null;
      else {
        policy = {
          ...(pObj.coding_pin !== undefined ? { coding_pin: checkPin(pObj.coding_pin, codingAllow) ?? null } : {}),
          ...(pObj.review_pin !== undefined ? { review_pin: checkPin(pObj.review_pin, reviewAllow) ?? null } : {}),
          ...(pObj.coding_boost !== undefined ? { coding_boost: checkOptStr(pObj.coding_boost, 'policy') } : {}),
          ...(pObj.review_boost !== undefined ? { review_boost: checkOptStr(pObj.review_boost, 'policy') } : {}),
          ...(pObj.note !== undefined ? { note: checkOptStr(pObj.note, 'policy') } : {}),
          session_id: c.sessionId,
        };
      }
    }
  } catch (e) { return errRes((e as Error).message); }
  if (args.auto_merge !== undefined || args.auto_delete !== undefined) return errRes('forbidden: auto_merge and auto_delete require trusted config');
  if (args.enabled_skills !== undefined && !strArr(args.enabled_skills)) return errRes('invalid_enabled_skills');
  if (plan !== undefined) c.store.setMetaJson('campaign_plan', plan);
  if (release !== undefined) c.store.setMetaJson('release_state', release);
  if (policy !== undefined) c.store.setMetaJson(`session_policy:${c.sessionId}`, policy);
  if (args.enabled_skills !== undefined) {
    const dir = path.join(c.cwd, '.hufu'), file = path.join(dir, 'config.json');
    if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) return errRes('unsafe_config_path: symlinked .hufu');
    fs.mkdirSync(dir, { recursive: true });
    const rootReal = normFsPath(fs.realpathSync(c.cwd)), dirReal = normFsPath(fs.realpathSync(dir));
    if (dirReal !== rootReal && !dirReal.startsWith(`${rootReal}${path.sep}`)) return errRes('unsafe_config_path: .hufu escapes workspace');
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) return errRes('unsafe_config_path: symlinked config.json');
    const raw = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any> : { schema_version: 1 };
    raw.workflow = { ...asObj(raw.workflow), enabled_skills: [...args.enabled_skills] };
    const tmpFile = path.join(dir, `config.json.tmp.${process.pid}.${Date.now()}`);
    fs.writeFileSync(tmpFile, `${JSON.stringify(raw, null, 2)}\n`);
    fs.renameSync(tmpFile, file);
    maybeReloadConfig(c);
  }
  flag.mutated = true;
  return okRes({ plan: c.store.getMetaJson('campaign_plan'), release: c.store.getMetaJson('release_state'), policy: c.store.getMetaJson(`session_policy:${c.sessionId}`), auto_merge: isAutoMergeActive(c.cfg), gc_auto_delete: Boolean(c.cfg.gc.auto_delete), workflow: c.cfg.workflow });
}
