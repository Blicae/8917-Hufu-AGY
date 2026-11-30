import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRemoteRunnerEnv } from './env.ts';
import { evaluateAdmission, probeLocalHost, Recent429Tracker } from './admission.ts';
import { assertSha40, configSignature, isSha40, listUserWorkspaceHints, loadConfig, loadConfigWithSig, normalizeFamilyName, resolveExecutorFamily, type BulletinEntry, type CapabilityItem, type HostHealthSnapshot, type HufuConfig, type MergeGateCheck, type MergeGateView, type ModelScoreDay, type MrDetail, type RunnerAdapter, type SessionGuardSnapshot, type SessionPolicy, type Sha40, type TelemetryPool, type TelemetrySnapshot, type TicketRecord, type TrackerSnapshot, type WaveSummary, type WorkspaceSummary } from './types.ts';
import { HufuStore, resolveDbPath } from './store.ts';
import { HufuEngine, executorFreezeKey } from './engine.ts';
import { createAdapter, toObs } from './adapter.ts';
import { inspectHandoff, readSessionHealth, redactSecrets } from './hooks.ts';
import { isInsideReal, isSelfPluginDir, normFsPath, pathHash, resolveWorkspace } from './workspace.ts';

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
const SERVER_VERSION = bundledVersion();

const UI_URI = 'ui://hufu/panel', UI_MIME = 'text/html;profile=mcp-app', S_OPT = { type: 'string' }, N_OPT = { type: 'number' }, B_OPT = { type: 'boolean' }, S_ARR = { type: 'array', items: S_OPT }, NULL_OBJ = { anyOf: [{ type: 'object' }, { type: 'null' }] };
const APP_ONLY = new Set(['hufu_ui_poll', 'hufu_ui_ticket_detail', 'hufu_ui_doc_preview']);
const PANE_META = { ui: { resourceUri: UI_URI }, 'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: '虎符' }, { type: 'global', title: '虎符 · 看板' }] } }, APP_META = { ui: { visibility: ['app'] } };
const FLYING = new Set(['queued', 'launching', 'running', 'reviewing', 'merging', 'waiting_human', 'cancel_uncertain']), DONE = new Set(['merged', 'stopped', 'failed']);
const PROTO = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']), CANCEL_OK = new Set(['confirmed_dead', '已确认停止']), CANCEL_STOP = new Set(['confirmed_dead_stop', '确认停止并归档']);
const MODES = new Set(['standard', 'matt', 'single', 'dual', 'none']);
const PCT: Record<string, number> = { queued: 10, launching: 22, running: 48, reviewing: 72, merging: 88, waiting_human: 60, cancel_uncertain: 60, ready_to_merge: 92, merged: 100, stopped: 100, failed: 100 };
const TOOLS = [
  { name: 'hufu_board_summary', description: '读取当前虎符看板摘要并打开面板', inputSchema: { type: 'object', properties: { cwd: S_OPT, compact: B_OPT } }, _meta: PANE_META },
  { name: 'hufu_submit_ticket', description: '提交一张单票并可选立即派发（branch/worktree/base_sha 可省略自动派生并确保隔离工作树）', inputSchema: { type: 'object', required: ['title'], properties: { id: S_OPT, title: S_OPT, prompt: S_OPT, worktree: S_OPT, branch: S_OPT, target_branch: S_OPT, base_sha: S_OPT, host: S_OPT, cwd: S_OPT, author_family: S_OPT, mr_iid: N_OPT, mr_url: S_OPT, kick: B_OPT, executor: S_OPT, wave: N_OPT, depends_on: S_ARR, skills: S_ARR, tags: S_ARR, tips: S_OPT } } },
  { name: 'hufu_submit_wave', description: '原子校验 DAG 依赖并批量提交一个波次的多张票据，按主机健康准入平滑起跑', inputSchema: { type: 'object', required: ['tickets'], properties: { cwd: S_OPT, wave: N_OPT, target_branch: S_OPT, host: S_OPT, coding_pin: S_OPT, review_pin: S_OPT, kick: B_OPT, tickets: { type: 'array', items: { type: 'object', required: ['title'], properties: { id: S_OPT, title: S_OPT, prompt: S_OPT, worktree: S_OPT, branch: S_OPT, target_branch: S_OPT, base_sha: S_OPT, host: S_OPT, author_family: S_OPT, mr_iid: N_OPT, mr_url: S_OPT, executor: S_OPT, wave: N_OPT, depends_on: S_ARR, skills: S_ARR, tags: S_ARR, tips: S_OPT } } } } } },
  { name: 'hufu_bind_mr', description: '后补绑定票据的 PR/MR 编号与链接', inputSchema: { type: 'object', required: ['ticket_id', 'mr_iid'], properties: { cwd: S_OPT, ticket_id: S_OPT, mr_iid: N_OPT, mr_url: S_OPT } } },
  { name: 'hufu_append_input', description: '向指定票据软追加需求并递增 revision（传入 retry: true 可将 failed 票据原地重置失败计数并重新入队）', inputSchema: { type: 'object', required: ['ticket_id'], properties: { cwd: S_OPT, ticket_id: S_OPT, text: S_OPT, retry: B_OPT } } },
  { name: 'hufu_answer_card', description: '参谋回答阻塞卡片（单写幂等）', inputSchema: { type: 'object', required: ['card_id', 'decision'], properties: { cwd: S_OPT, card_id: S_OPT, decision: S_OPT } } },
  { name: 'hufu_stop_ticket', description: '停止票据后续派发并取消在飞任务', inputSchema: { type: 'object', required: ['ticket_id'], properties: { cwd: S_OPT, ticket_id: S_OPT } } },
  { name: 'hufu_reconcile', description: '对账核销已通过整合分支间接合入的票据，并清理失联工作树残留记录', inputSchema: { type: 'object', properties: { cwd: S_OPT, ticket_ids: S_ARR, force_close: B_OPT, resolution: S_OPT, reason: S_OPT, include_terminal_non_merged: B_OPT } } },
  { name: 'hufu_close_ticket', description: '手动核销或收口单张非在飞票据（indirect_merged 或 stopped）', inputSchema: { type: 'object', required: ['ticket_id', 'resolution'], properties: { cwd: S_OPT, ticket_id: S_OPT, resolution: S_OPT, reason: S_OPT } } },
  { name: 'hufu_gc_prune', description: '按确认预览并清理已合入票据的工作树残留（默认 dry_run=true 只预览，显式 dry_run=false 且 confirm=true 才执行）', inputSchema: { type: 'object', properties: { cwd: S_OPT, ticket_ids: S_ARR, dry_run: B_OPT, confirm: B_OPT, force_dirty: B_OPT } } },
  { name: 'hufu_why', description: '读取指定票据的审计因果链', inputSchema: { type: 'object', required: ['ticket_id'], properties: { cwd: S_OPT, ticket_id: S_OPT } } },
  { name: 'hufu_set_campaign', description: '记录战役计划（含波次插槽 wave_slots）、发版态势与本会话置顶策略，并可选更新工作流技能', inputSchema: { type: 'object', properties: { cwd: S_OPT, plan: NULL_OBJ, release: NULL_OBJ, policy: NULL_OBJ, enabled_skills: S_ARR } } },
  { name: 'hufu_ui_poll', description: '面板只读轮询', inputSchema: { type: 'object', properties: { force: B_OPT, workspace: S_OPT } }, _meta: APP_META },
  { name: 'hufu_ui_ticket_detail', description: '面板只读读取票据与 MR/CI 详情', inputSchema: { type: 'object', required: ['ticket_id'], properties: { ticket_id: S_OPT, workspace: S_OPT } }, _meta: APP_META },
  { name: 'hufu_ui_doc_preview', description: '面板只读预览当前工作区的 STATE.md 或 HANDOFF 交接文档（脱敏纯文本，不提供写入）', inputSchema: { type: 'object', required: ['doc'], properties: { doc: S_OPT, owner: S_OPT, workspace: S_OPT } }, _meta: APP_META },
];
type HostHealthEntry = { snap: HostHealthSnapshot | null; at: number; pending?: boolean };
type Ctx = { cwd: string; cfg: HufuConfig; cfgPath: string; cfgSig: string; project: string; maxBytes: number; targetBranch: string; targetHost: string; uiToken: string; sessionId: string; store: HufuStore; adapter: RunnerAdapter; engine: HufuEngine; ops: number; stale: boolean; stateVersion: number; trackers429: Map<string, Recent429Tracker>; waveTimers: Set<ReturnType<typeof setTimeout>>; hostHealthMap: Map<string, HostHealthEntry>; submitTail?: Promise<void>; syncing?: boolean; syncQueued?: boolean; syncPromise?: Promise<void> | null; originHostMemo?: string; originUrlMemo?: string; telemetryCache?: TelemetrySnapshot | null; telemetryAt?: number; telemetryPending?: boolean; probeIdentity?: string; probeCache?: Map<string, { snap: TrackerSnapshot; at: number }>; probePending?: Set<string>; detailCache?: Map<string, { detail: MrDetail | null; at: number }>; mrLookupAt?: Map<string, number>; cuProbeAt?: Map<string, number>; indirectProbeAt?: Map<string, number>; gcHealAt?: Map<string, number>; scorecardCache?: { sig: string; days: ModelScoreDay[]; byHost: Record<string, ModelScoreDay[]> } };
function withSubmitLock<T>(c: Ctx, fn: (owner: string, lockAtMs: number) => Promise<T>): Promise<T> {
  const prev = c.submitTail ?? Promise.resolve();
  const run = prev.then(async () => {
    const owner = `${process.pid}:${crypto.randomUUID()}`;
    const deadline = Date.now() + 15_000;
    let acquired = false;
    while (Date.now() <= deadline) {
      if (c.store.acquireMetaLock('submit_lock', owner, 120_000)) { acquired = true; break; }
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!acquired) return errRes('submit_busy: concurrent submit in progress') as unknown as T;
    const lockAtMs = Date.now();
    const hb = setInterval(() => { try { c.store.renewMetaLock('submit_lock', owner, 120_000); } catch {} }, 30_000);
    hb.unref?.();
    try { return await fn(owner, lockAtMs); }
    finally { clearInterval(hb); c.store.releaseMetaLock('submit_lock', owner); }
  });
  c.submitTail = run.then(() => undefined, () => undefined);
  return run;
}
const uriToDir = (u: unknown): string | null => { if (typeof u !== 'string' || !u) return null; try { return u.startsWith('file:') ? fileURLToPath(u) : path.resolve(u); } catch { return null; } };
function maybeReloadConfig(c: Ctx): boolean {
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
const probeIdentityOf = (c: Ctx): string => {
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
const enter = (c: Ctx): Ctx => { c.ops += 1; return c; };
const leave = (c: Ctx): void => {
  c.ops = Math.max(0, c.ops - 1);
  if (c.stale && c.ops === 0) {
    for (const t of c.waveTimers) clearTimeout(t);
    c.waveTimers.clear();
    try { c.store.db.close(); } catch {}
  }
};
const oneLine = (s: string, n = 120) => [...s.replace(/\s+/g, ' ').trim()].slice(0, n).join('');
const depsOf = (t: TicketRecord): string[] => { try { const v = JSON.parse(t.depends_on_json || '[]') as unknown; return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
const asObj = (v: unknown): Record<string, any> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {};
const strArr = (v: unknown): string[] | null => Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : null;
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
function openCtx(dir: string, uiToken: string): Ctx {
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
  if (ev === 'merged' || ev === 'reconcile_merge' || ev === 'reconcile_indirect_merge' || ev === 'reconcile_manual' || ev === 'manual_close' || ev === 'ready' || ev === 'impl_done' || ev === 'dep_unlocked' || summary.includes(':pass')) return 'ok';
  if (ev === 'dep_wait' || ev === 'quota_freeze' || ev === 'review_void' || ev === 'gate_reject' || ev === 'self_review' || ev.startsWith('gc')) return 'warn';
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
  if (ev === 'dep_wait') return '等待前置';
  if (ev === 'append') return '追加需求';
  if (ev === 'stop') return '已停止';
  if (ev === 'fuse') return '预算熔断';
  if (ev === 'review_error') return '复核异常';
  if (ev === 'review_void') return '复核作废';
  if (ev === 'gate_reject') return '门禁驳回';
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
function readPanelHtml(_cwd: string, uiToken: string): string {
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
function probeCached(c: Ctx, iid: number): TrackerSnapshot | null {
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
function admissionCfgFor(c: Ctx, host: string) {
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
function refreshHostHealth(c: Ctx, host = c.targetHost || 'local'): void {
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
async function ensureFreshHostHealth(c: Ctx, host: string): Promise<HostHealthSnapshot | null> {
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
function admissionFor(c: Ctx, role: 'impl' | 'review', host: string) {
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
const setKickPending = (c: Ctx, id: string, executor?: string | null, notBeforeMs?: number) => {
  c.store.setMetaJson(`kick_pending:${id}`, { executor: executor ?? null, ...(typeof notBeforeMs === 'number' ? { not_before_ms: notBeforeMs } : {}) });
};
const setKickPendingDirect = (store: HufuStore, id: string, executor?: string | null, notBeforeMs?: number) => {
  store.db.prepare(`INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(`kick_pending:${id}`, JSON.stringify({ executor: executor ?? null, ...(typeof notBeforeMs === 'number' ? { not_before_ms: notBeforeMs } : {}) }));
};
const getKickPending = (c: Ctx, id: string): { executor?: string | null; not_before_ms?: number } | null => {
  return c.store.getMetaJson<{ executor?: string | null; not_before_ms?: number }>(`kick_pending:${id}`);
};
const clearKickPending = (c: Ctx, id: string) => {
  try { c.store.db.prepare(`DELETE FROM meta WHERE key=?`).run(`kick_pending:${id}`); } catch {}
};
async function rollbackPreSubmit(c: Ctx, wts: Array<{ host: string; worktree: string; branch: string; base_sha: string; created?: boolean; branch_created?: boolean }>, lockOwner?: string) {
  for (const w of wts) {
    if (!w.created) continue;
    const canDrop = () => c.store.tx(() => (!lockOwner || c.store.renewMetaLock('submit_lock', lockOwner, 180_000)) && !c.store.listTickets().some((x) => !DONE.has(x.state) && x.host === w.host && (sameWorktree(w.host, x.worktree, w.worktree) || x.branch === w.branch)));
    if (!canDrop()) continue;
    try {
      const rm = await c.adapter.removeWorktreeSafe(w.host, w.worktree, w.branch, w.base_sha, c.cfg.gc.allowed_ignored_dirs, canDrop, undefined, false, !w.branch_created);
      if (w.host !== 'local' && rm.deferred) c.store.setWorktreeQuarantine(w.host, w.worktree, w.branch, 90_000);
    } catch {
      if (w.host !== 'local') c.store.setWorktreeQuarantine(w.host, w.worktree, w.branch, 90_000);
    }
  }
}
function uniqueSlug(id: string): string {
  const collapsed = id.replace(/\.{2,}/g, '-').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '');
  const base = collapsed.slice(0, 36).replace(/[._-]+$/, '') || 'ticket';
  if (id === base && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes('..') && !/-[0-9a-f]{12}$/i.test(id)) return id;
  return `${base}-${crypto.createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 12)}`;
}
const BAD_BRANCH_RE = /(?:^\.|\/\.|\.\.|[\x00-\x20\x7f~^:?*\\\[@]|\/$|\/\/|\.lock(?:\/|$)|^@\{)/;
const resolveRefDirFor = (c: Ctx, host: string): string => host === 'local' ? c.cwd : (c.cfg.runner.ssh_hosts?.[host]?.repo_dir || '');
async function prepareTicketInput(c: Ctx, item: Record<string, any>, fallback: { wave?: number; host?: string; targetBranch?: string; explicitTarget?: boolean; waveBaseSha?: string; waveBaseFromHead?: boolean; idx?: number }) {
  if (item.id !== undefined && (typeof item.id !== 'string' || !item.id.trim() || /[\r\n]/.test(item.id))) return { err: 'invalid_id' } as const;
  const id = String(item.id ? item.id.trim() : `T-${Date.now()}${fallback.idx != null ? `-${fallback.idx + 1}` : ''}`);
  const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : '';
  if (!title) return { err: 'invalid_title' } as const;
  const wave = item.wave == null ? (fallback.wave ?? 1) : item.wave;
  if (typeof wave !== 'number' || !Number.isInteger(wave) || wave < 1) return { err: 'invalid_wave: expected integer >= 1' } as const;
  const deps = item.depends_on == null ? [] : strArr(item.depends_on);
  const skills = item.skills == null ? [] : strArr(item.skills);
  const tags = item.tags == null ? [] : strArr(item.tags);
  if (!deps) return { err: 'invalid_depends_on' } as const;
  if (!skills) return { err: 'invalid_skills' } as const;
  if (!tags) return { err: 'invalid_tags' } as const;
  if (item.tips != null && typeof item.tips !== 'string') return { err: 'invalid_tips' } as const;
  if (item.mr_iid != null && !c.project) return { err: 'missing_project: configure tracker.project in .hufu/config.json' } as const;
  const reqHost = String(item.host || fallback.host || c.targetHost || 'local');
  if (c.cfg.runner.hosts?.length && !c.cfg.runner.hosts.includes(reqHost)) return { err: `disallowed_host: ${reqHost} not in runner.hosts` } as const;
  const hasExplicitTarget = Boolean(item.target_branch) || Boolean(fallback.explicitTarget);
  const targetBranch = String(item.target_branch || fallback.targetBranch || c.targetBranch || 'main');
  let base_sha = '';
  const sameWaveTarget = reqHost === (fallback.host || reqHost) && targetBranch === (fallback.targetBranch || targetBranch);
  const canReuseWaveSha = sameWaveTarget && fallback.waveBaseSha && isSha40(fallback.waveBaseSha) && !(Boolean(item.target_branch) && fallback.waveBaseFromHead);
  if (item.base_sha != null && String(item.base_sha).trim()) {
    base_sha = assertSha40(String(item.base_sha).trim(), 'base_sha');
  } else if (canReuseWaveSha) {
    base_sha = fallback.waveBaseSha!;
  } else {
    const refDir = resolveRefDirFor(c, reqHost);
    let resolved = await c.adapter.resolveRef?.(reqHost, refDir, targetBranch).catch(() => null);
    if (!isSha40(resolved) && !hasExplicitTarget) resolved = await c.adapter.resolveRef?.(reqHost, refDir, 'HEAD').catch(() => null);
    if (!isSha40(resolved)) return { err: `missing_base_sha: failed to resolve ${targetBranch}` } as const;
    base_sha = resolved;
  }
  const slug = uniqueSlug(id);
  const branch = typeof item.branch === 'string' && item.branch.trim() ? item.branch.trim() : `hufu/${slug}`;
  if (BAD_BRANCH_RE.test(branch)) return { err: `invalid_branch: ${branch}` } as const;
  let worktree = typeof item.worktree === 'string' && item.worktree.trim() ? item.worktree.trim() : '';
  const autoWorktree = !worktree;
  if (!worktree) {
    if (reqHost === 'local') {
      const ws = resolveWorkspace(c.cwd);
      const wtBase = c.cfg.runner.worktrees_root
        ? c.cfg.runner.worktrees_root
        : ws.gitCommonDir
          ? path.join(ws.gitCommonDir, 'hufu', 'worktrees')
          : path.join(c.cwd, '.hufu', 'worktrees');
      const cand = path.resolve(wtBase, slug);
      if (!isInsideReal(wtBase, cand)) return { err: 'invalid_worktree: escapes worktrees root' } as const;
      worktree = cand;
    } else {
      const sshCfg = c.cfg.runner.ssh_hosts?.[reqHost];
      if (sshCfg?.worktrees_root) {
        const wtRoot = sshCfg.worktrees_root.replace(/\/+$/, '');
        const cand = path.posix.join(wtRoot, slug);
        if (!cand.startsWith(`${wtRoot}/`) || cand.includes('..')) return { err: 'invalid_worktree: escapes remote worktrees_root' } as const;
        worktree = cand;
      } else {
        const runsDir = (sshCfg?.runs_dir || '~/.hufu/runs').replace(/\/+$/, '');
        const repoSlug = uniqueSlug(path.basename(sshCfg?.repo_dir || c.cwd) || 'repo');
        worktree = `${runsDir}/worktrees/${repoSlug}/${slug}`;
      }
    }
  }
  const record: TicketRecord = {
    id, title, state: 'queued', revision: 1, host: reqHost, worktree, branch, target_branch: targetBranch, base_sha,
    head_sha: null, reviewed_sha: null, author_family: item.author_family ? String(item.author_family) : null,
    mr_iid: item.mr_iid != null ? Number(item.mr_iid) : null, mr_url: item.mr_url ? String(item.mr_url) : null,
    start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: c.store.now(),
    wave, depends_on_json: JSON.stringify(deps), skills_json: JSON.stringify(skills), tags_json: JSON.stringify(tags),
    tips: item.tips != null ? String(item.tips) : null,
  };
  return { record, deps, autoWorktree, executor: item.executor ? String(item.executor) : undefined, prompt: item.prompt != null ? String(item.prompt) : null } as const;
}
function hasWaveCycle(store: HufuStore, items: Array<{ id: string; deps: string[] }>): boolean {
  const existing = store.listTickets();
  const seenIds = new Set(existing.map((t) => t.id));
  const graph = new Map<string, string[]>();
  for (const t of existing) graph.set(t.id, depsOf(t));
  for (const it of items) {
    if (seenIds.has(it.id)) return true;
    seenIds.add(it.id);
    graph.set(it.id, it.deps);
  }
  const state = new Map<string, 1 | 2>();
  const dfs = (u: string): boolean => {
    const st = state.get(u);
    if (st === 1) return true;
    if (st === 2) return false;
    state.set(u, 1);
    for (const v of graph.get(u) ?? []) {
      if (v === u || dfs(v)) return true;
    }
    state.set(u, 2);
    return false;
  };
  for (const it of items) if (dfs(it.id)) return true;
  return false;
}
function schedulePacedKick(c: Ctx, ids: string[], paceMs: number): void {
  if (!ids.length) return;
  const delay = Math.max(100, Math.min(60000, paceMs));
  const step = (remaining: string[]) => {
    const t = setTimeout(() => {
      c.waveTimers.delete(t);
      if (c.stale || !remaining.length) return;
      const head = remaining[0]!, tail = remaining.slice(1);
      const tk = c.store.getTicket(head);
      if (tk && tk.state === 'queued' && !c.store.hasInflight(head)) {
        void ensureFreshHostHealth(c, tk.host).then(() => {
          if (c.stale) return;
          const cur = c.store.getTicket(head);
          if (!cur || cur.state !== 'queued' || c.store.hasInflight(head)) {
            clearKickPending(c, head);
            if (tail.length) step(tail);
            return;
          }
          const adm = admissionFor(c, 'impl', cur.host);
          if (adm.allowCount > 0) {
            const kp = getKickPending(c, head);
            void c.engine.kick(head, kp?.executor ?? undefined, admissionCfgFor(c, cur.host)?.max_concurrency).then((rk) => {
              const after = c.store.getTicket(head);
              if (rk.ok || !after || after.state !== 'queued' || rk.reason?.startsWith('executor_rejected:')) clearKickPending(c, head);
            }).catch(() => {});
            if (tail.length) step(tail);
          } else {
            step(remaining);
          }
        }).catch(() => { step(remaining); });
        return;
      }
      if (tail.length) step(tail);
    }, delay);
    t.unref?.();
    c.waveTimers.add(t);
  };
  step(ids);
}
function snapshot(c: Ctx, workspaces: WorkspaceSummary[] = []) {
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
    const liveAct = d?.live_activity ? redactSecrets(d.live_activity).text : null;
    return { id: t.id, title: t.title, state: t.state, branch: t.branch, target_branch: t.target_branch, host: t.host, executor: impl?.executor ?? t.author_family, model_version: impl?.model_version ?? null, thinking: impl?.thinking ?? null, role: d?.role ?? null, live_activity: liveAct, started_at, updated_at: t.updated_at, elapsed_s: started_at ? Math.max(0, Math.floor((Date.now() - Date.parse(started_at)) / 1000)) : null, wave: t.wave ?? 1, depends_on, blocked_by: depends_on.filter((id) => known.get(id) !== 'merged'), mr_iid: t.mr_iid, mr_url: t.mr_url, tracker_kind: c.cfg.tracker.kind, progress_pct: PCT[t.state] ?? 0, ...extra };
  };
  const ready = tickets.filter((t) => t.state === 'ready_to_merge').map((t) => row(t, { revision: t.revision, reviewed_sha: t.reviewed_sha, reviewers: revs(t).filter((r) => r.state === 'pass').map((r) => r.executor), merge_gate: computeMergeGate(c, t) }));
  const flying = tickets.filter((t) => FLYING.has(t.state)).map((t) => row(t, { hops: t.hops, reviewers: revs(t), events: c.store.why(t.id).slice(-4).map((e) => ({ event_type: e.event_type, summary: redactSecrets(e.summary).text })) }));
  const done = tickets.filter((t) => DONE.has(t.state)).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 200).map((t) => row(t, { updated_at: t.updated_at, gc: gcMap.get(t.id) ?? null }));
  const executor_pools: Record<string, string> = {};
  for (const id of [...c.cfg.runner.coding_executors, ...c.engine.reviewPool]) {
    const pool = c.cfg.runner.executors?.[id]?.telemetry_pool;
    if (pool) executor_pools[id] = pool;
  }
  const bulletins = bulletinOf(c, tickets);
  const bulletinCounts = c.store.bulletinCounts(NOISE_LIST);
  const busyExecutors = Object.fromEntries(Object.entries(c.store.liveBusyByExecutor()).map(([k, v]) => [k, { ...v, activity: v.activity ? redactSecrets(v.activity).text : null }]));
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
function writeStateMd(c: Ctx): void {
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
function docPreviewRel(doc: unknown, ownerRaw: unknown): string {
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
function readDocPreview(root: string, rel: string): { text: string; rel: string; truncated: boolean; bytes: number } {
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
const okRes = (data: unknown, text?: string) => ({ content: [{ type: 'text', text: text ?? JSON.stringify(data) }], structuredContent: data });
const errRes = (msg: string) => ({ isError: true, content: [{ type: 'text', text: msg }] });
const redactJsonText = (raw: string): string => {
  try {
    const walk = (v: unknown): unknown => typeof v === 'string'
      ? redactSecrets(v).text
      : Array.isArray(v)
        ? v.map(walk)
        : v && typeof v === 'object'
          ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, walk(val)]))
          : v;
    return JSON.stringify(walk(JSON.parse(raw)));
  } catch { return redactSecrets(raw).text; }
};
const redactEvents = (rows: ReturnType<HufuStore['why']>) => rows.map((e) => ({ ...e, summary: redactSecrets(e.summary).text, payload_json: redactJsonText(e.payload_json) }));
function markMerged(store: HufuStore, cur: TicketRecord, auditEvent = 'reconcile_merge', detail = 'merged'): TicketRecord {
  cur.state = 'merged';
  store.saveTicket(cur);
  store.db.prepare(`UPDATE cards SET decision='cancelled', decided_at=? WHERE ticket_id=? AND decision IS NULL AND kind!='cancel_uncertain'`).run(store.now(), cur.id);
  store.putGc({ ticket_id: cur.id, host: cur.host, worktree: cur.worktree, branch: cur.branch, state: cur.worktree ? 'ready' : 'done', reason: cur.worktree ? null : 'no_worktree', attempts: 0, updated_at: store.now() });
  store.audit(cur.id, auditEvent, detail, null, { revision: cur.revision, sha: cur.reviewed_sha || cur.head_sha, merged: true });
  return cur;
}
function markClosed(store: HufuStore, cur: TicketRecord, resolution: 'indirect_merged' | 'stopped', reason: string, auditEvent: string): TicketRecord {
  if (resolution === 'indirect_merged') return markMerged(store, cur, auditEvent, reason || `已间接合入 ${cur.target_branch}`);
  cur.state = 'stopped';
  store.saveTicket(cur);
  store.db.prepare(`UPDATE cards SET decision='stopped', decided_at=? WHERE ticket_id=? AND decision IS NULL AND kind!='cancel_uncertain'`).run(store.now(), cur.id);
  store.audit(cur.id, auditEvent, reason || 'manual_close', null, { summary: reason || '已手动收口停止' });
  return cur;
}
async function bindMr(c: Ctx, ticketId: string, mrIid: number, mrUrl?: string): Promise<{ ok: true; ticket: TicketRecord } | { ok: false; err: string }> {
  const t = c.store.getTicket(ticketId);
  if (!t) return { ok: false, err: 'missing_ticket' };
  if (t.state === 'merging' || t.state === 'merged' || t.state === 'stopped' || t.state === 'cancel_uncertain') return { ok: false, err: `cannot bind mr in state ${t.state}` };
  if (t.mr_iid != null && t.mr_iid !== mrIid) return { ok: false, err: 'mr_already_bound' };
  if (!Number.isInteger(mrIid) || mrIid < 1) return { ok: false, err: 'invalid_mr_iid' };
  const originHost = c.originHostMemo ?? (c.originHostMemo = repoOriginHost(c.cwd));
  const isLoc = c.cfg.tracker.kind === 'local' || (c.cfg.tracker.kind === 'auto' && !c.project && !originHost);
  if (isLoc || !c.project) return { ok: false, err: 'missing_project' };
  const tr = await c.adapter.probeTracker(c.project, mrIid).catch(() => null);
  if (!tr || (tr.state !== 'opened' && tr.state !== 'merged')) return { ok: false, err: 'mr_not_opened' };
  if (tr.source_branch && tr.source_branch !== t.branch) return { ok: false, err: 'source_branch_mismatch' };
  if (tr.target_branch && tr.target_branch !== t.target_branch) return { ok: false, err: 'target_branch_mismatch' };
  if (tr.state === 'merged') {
    const expSha = t.reviewed_sha || t.head_sha;
    if (!isSha40(expSha) || tr.source_sha !== expSha) return { ok: false, err: 'merged_sha_mismatch' };
  }
  const url = (mrUrl || tr.url || '').trim();
  if (!url) return { ok: false, err: 'missing_mr_url' };
  const saved = c.store.tx(() => {
    const cur = c.store.getTicket(ticketId);
    if (!cur || cur.state === 'merging' || cur.state === 'merged' || cur.state === 'stopped' || cur.state === 'cancel_uncertain') return null;
    if (cur.mr_iid != null && cur.mr_iid !== mrIid) return null;
    const expSha = cur.reviewed_sha || cur.head_sha;
    if (tr.state === 'merged' && (!isSha40(expSha) || tr.source_sha !== expSha)) return null;
    cur.mr_iid = mrIid; cur.mr_url = url;
    c.store.saveTicket(cur);
    c.store.audit(ticketId, 'bind_mr', `#${mrIid}`, null, { mr_iid: mrIid, mr_url: url });
    return tr.state === 'merged' ? markMerged(c.store, cur) : cur;
  });
  return saved ? { ok: true, ticket: saved } : { ok: false, err: 'bind_failed' };
}
async function verifyCancelDead(c: Ctx, cardId: string, decision: string): Promise<string | null> {
  if (!CANCEL_OK.has(decision) && !CANCEL_STOP.has(decision)) return null;
  const meta = c.store.db.prepare('SELECT kind, body FROM cards WHERE id=?').get(cardId) as { kind: string; body: string } | undefined;
  if (meta?.kind !== 'cancel_uncertain') return null;
  const d = c.store.dispatch(meta.body);
  if (!d) return null;
  const obs = await c.adapter.status(d.dispatch_id, d.host, d.receipt_path).catch(() => null);
  return obs?.remote === 'alive' ? 'dispatch still alive; stop remote process before confirmed_dead' : null;
}
async function verifyApproveOverride(c: Ctx, cardId: string, decision: string): Promise<{ verifiedHead?: Sha40; err?: string }> {
  if (decision !== 'approve_override' || !/^card:.+:review_cap:\d+$/.test(cardId)) return {};
  const meta = c.store.db.prepare('SELECT ticket_id, decision FROM cards WHERE id=?').get(cardId) as { ticket_id: string; decision: string | null } | undefined;
  if (!meta) return { err: 'card missing' };
  if (meta.decision != null) return { err: 'card already decided' };
  const t = c.store.getTicket(meta.ticket_id);
  if (!t || t.state !== 'waiting_human') return {};
  if (!isSha40(t.head_sha)) return { err: 'cannot approve_override without valid 40-char head_sha' };
  const bound = c.store.lastPayload(t.id, 'review_bound');
  if (!bound || bound.head_sha !== t.head_sha) return { err: 'cannot approve_override: review_bound head_sha mismatch' };
  const insp = await c.adapter.inspectWorktree(t.host, t.worktree).catch(() => null);
  if (!insp || !insp.clean || insp.head_sha !== t.head_sha) {
    return { err: 'cannot approve_override: worktree is dirty or HEAD drifted from reviewed head_sha' };
  }
  return { verifiedHead: t.head_sha };
}
function decideCardAction(store: HufuStore, cardId: string, decision: string, verifiedBy?: 'advisor', maxHops = 8, maxReview = 2, verifiedOverrideHead?: Sha40): { ok: boolean; err?: string } {
  const meta = store.db.prepare('SELECT ticket_id, kind FROM cards WHERE id=?').get(cardId) as { ticket_id: string; kind: string } | undefined;
  const cuStop = CANCEL_STOP.has(decision);
  if (meta?.kind === 'cancel_uncertain' && !CANCEL_OK.has(decision) && !cuStop) return { ok: false, err: 'cancel_uncertain requires confirmed_dead or confirmed_dead_stop after verifying remote exited' };
  const isRevCap = Boolean(meta && /^card:.+:review_cap:\d+$/.test(cardId));
  const isRevStuck = Boolean(meta && /^card:.+:review_stuck:\d+$/.test(cardId));
  if (isRevCap && decision !== 'approve_override' && decision !== 'retry_review' && decision !== 'stop') return { ok: false, err: 'review_cap card requires approve_override, retry_review, or stop' };
  if (isRevStuck && decision !== 'retry_review' && decision !== 'stop') return { ok: false, err: 'review_stuck card requires retry_review or stop' };
  const curTicket = meta ? store.getTicket(meta.ticket_id) : undefined;
  if (curTicket?.state === 'cancel_uncertain' && meta?.kind !== 'cancel_uncertain') return { ok: false, err: 'ticket locked in cancel_uncertain; decide cancel_uncertain card first' };
  if (meta?.kind === 'cancel_uncertain') {
    const inFly = (store.db.prepare(`SELECT COUNT(*) c FROM dispatches WHERE ticket_id=? AND finished_at IS NULL`).get(meta.ticket_id) as { c: number | bigint }).c;
    if (Number(inFly) > 0) return { ok: false, err: 'sibling cancel in progress; retry shortly' };
  }
  if ((isRevCap || isRevStuck) && meta) {
    if (isRevCap && decision === 'retry_review' && curTicket && curTicket.hops >= Math.max(1, maxHops)) return { ok: false, err: 'max_hops budget exhausted; choose approve_override or stop' };
    if (isRevCap && decision === 'approve_override' && curTicket && (!isSha40(curTicket.head_sha) || (verifiedOverrideHead && curTicket.head_sha !== verifiedOverrideHead) || store.lastPayload(curTicket.id, 'review_bound')?.head_sha !== curTicket.head_sha)) {
      return { ok: false, err: 'cannot approve_override: missing valid review_bound head_sha' };
    }
    const revFly = (store.db.prepare(`SELECT COUNT(*) c FROM dispatches WHERE ticket_id=? AND role='review' AND finished_at IS NULL`).get(meta.ticket_id) as { c: number | bigint }).c;
    if (Number(revFly) > 0) return { ok: false, err: 'sibling review cancel in progress; retry shortly' };
  }
  const ok = store.decideCard(cardId, decision, () => {
    const t = meta ? store.getTicket(meta.ticket_id) : undefined;
    if (!t) return false;
    if (meta?.kind !== 'cancel_uncertain' && t.state === 'cancel_uncertain') return false;
    if (isRevCap) {
      const revFly = (store.db.prepare(`SELECT COUNT(*) c FROM dispatches WHERE ticket_id=? AND role='review' AND finished_at IS NULL`).get(t.id) as { c: number | bigint }).c;
      if (Number(revFly) > 0 || t.state !== 'waiting_human') return false;
      if (decision === 'retry_review' && t.hops >= Math.max(1, maxHops)) return false;
      if (decision === 'approve_override') {
        if (!isSha40(t.head_sha) || (verifiedOverrideHead && t.head_sha !== verifiedOverrideHead) || store.lastPayload(t.id, 'review_bound')?.head_sha !== t.head_sha) return false;
        t.revision += 1;
        t.reviewed_sha = t.head_sha;
        t.state = 'ready_to_merge';
        store.saveTicket(t);
        store.audit(t.id, 'owner_override', t.head_sha, null, { card_id: cardId, revision: t.revision, review_fails: t.review_fails });
        return;
      }
      t.revision += 1;
      if (decision === 'stop') { t.state = 'stopped'; store.saveTicket(t); return; }
      t.review_fails = Math.max(0, Math.min(Math.max(1, maxReview), 2) - 1);
      t.state = 'queued';
      store.saveTicket(t);
      return;
    }
    if (isRevStuck) {
      const revFly = (store.db.prepare(`SELECT COUNT(*) c FROM dispatches WHERE ticket_id=? AND role='review' AND finished_at IS NULL`).get(t.id) as { c: number | bigint }).c;
      if (Number(revFly) > 0 || t.state !== 'waiting_human') return false;
      t.revision += 1;
      if (decision === 'stop') {
        t.state = 'stopped';
        store.saveTicket(t);
        store.audit(t.id, 'stop', 'card_stop', null, { card_id: cardId });
        return;
      }
      t.state = 'queued';
      store.saveTicket(t);
      store.audit(t.id, 'retry_review', cardId);
      return;
    }
    if (meta?.kind === 'cancel_uncertain') {
      const inFly = (store.db.prepare(`SELECT COUNT(*) c FROM dispatches WHERE ticket_id=? AND finished_at IS NULL`).get(t.id) as { c: number | bigint }).c;
      if (t.state !== 'cancel_uncertain' || Number(inFly) > 0) return false;
      const openCu = (store.db.prepare(`SELECT COUNT(*) c FROM cards WHERE ticket_id=? AND kind='cancel_uncertain' AND decision IS NULL AND id!=?`).get(t.id, cardId) as { c: number | bigint }).c;
      const priorStop = store.db.prepare(
        `SELECT 1 FROM cards WHERE ticket_id=? AND id!=? AND ((kind='cancel_uncertain' AND decision IN ('confirmed_dead_stop','确认停止并归档')) OR (expected_revision=? AND decision IN ('stop','停止'))) LIMIT 1`,
      ).get(t.id, cardId, t.revision);
      if (cuStop || priorStop) {
        if (Number(openCu) === 0) {
          t.revision += 1; t.state = 'stopped';
          store.db.prepare(`UPDATE cards SET decision='cancelled', decided_at=? WHERE ticket_id=? AND decision IS NULL AND id!=? AND kind!='cancel_uncertain'`).run(store.now(), t.id, cardId);
        }
        store.saveTicket(t);
        return;
      }
    } else if (t.state !== 'waiting_human') {
      return;
    }
    const openCu = (store.db.prepare(`SELECT COUNT(*) c FROM cards WHERE ticket_id=? AND kind='cancel_uncertain' AND decision IS NULL AND id!=?`).get(t.id, cardId) as { c: number | bigint }).c;
    const openOther = (store.db.prepare(`SELECT COUNT(*) c FROM cards WHERE ticket_id=? AND kind!='cancel_uncertain' AND decision IS NULL AND id!=?`).get(t.id, cardId) as { c: number | bigint }).c;
    const arr = JSON.parse(t.pending_input_json || '[]') as string[];
    arr.push(`card:${cardId}=${decision}${verifiedBy === 'advisor' && meta?.kind === 'cancel_uncertain' ? ' (verified_by=advisor)' : ''}`);
    t.pending_input_json = JSON.stringify(arr);
    if (Number(openCu) === 0) t.state = Number(openOther) > 0 ? 'waiting_human' : 'queued';
    store.saveTicket(t);
  });
  return ok ? { ok: true } : { ok: false, err: 'card already decided, missing, or stale revision' };
}
function remoteHostname(url: string): string {
  if (url.includes('://')) { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } }
  return (url.match(/^[^@]+@([^:/]+)[:/]/)?.[1] ?? '').toLowerCase();
}
function repoOriginHost(cwd: string): string {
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
function autoMergeEvidenceOk(c: Ctx, t: TicketRecord, cfg: HufuConfig = c.cfg): boolean {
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
function skipAuditDedup(c: Ctx, ticketId: string, revision: number, event: string, reason: string): boolean {
  const rows = c.store.db.prepare(`SELECT payload_json FROM audit_log WHERE ticket_id=? AND event_type=? AND summary=?`).all(ticketId, event, reason) as Array<{ payload_json: string }>;
  const hit = rows.some((r) => {
    try { return (JSON.parse(r.payload_json) as { rev?: number }).rev === revision; } catch { return false; }
  });
  if (hit) return false;
  c.store.audit(ticketId, event, reason, null, { rev: revision });
  return true;
}
const sameTarget = (a: HufuConfig, b: HufuConfig): boolean => a.tracker.kind === b.tracker.kind && a.tracker.project === b.tracker.project && a.tracker.cli === b.tracker.cli && a.tracker.target_branch === b.tracker.target_branch && a.runner.target_host === b.runner.target_host && a.runner.command === b.runner.command && JSON.stringify(a.runner.args) === JSON.stringify(b.runner.args);
function liveAuthorizedConfig(c: Ctx, field: 'auto_merge' | 'auto_delete'): HufuConfig | null {
  try {
    maybeReloadConfig(c);
    const live = loadConfigWithSig(c.cwd).cfg;
    const on = field === 'auto_merge' ? isAutoMergeActive(live) : live.gc.auto_delete === true;
    return on ? live : null;
  } catch {
    return null;
  }
}
function ticketTags(t: TicketRecord): string[] {
  try {
    const v = JSON.parse(t.tags_json || '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
  } catch { return []; }
}
function quotaCanRetryNow(c: Ctx, t: TicketRecord, isReview: boolean): boolean {
  const payUntil = c.store.lastPayload(t.id, 'quota_freeze')?.until;
  const payMs = typeof payUntil === 'string' ? Date.parse(payUntil) : typeof payUntil === 'number' ? payUntil : NaN;
  if (Number.isFinite(payMs) && payMs > Date.now()) return false;
  if (isReview ? (c.engine.workflow.review_mode === 'none' || c.engine.selectReviewers(t.author_family, false, t.host, ticketTags(t)).length > 0) : c.engine.codingPool.some((ex) => {
    const rec = c.store.getMetaJson<{ until?: unknown }>(executorFreezeKey(ex, t.host));
    const ms = typeof rec?.until === 'string' ? Date.parse(rec.until) : NaN;
    return !Number.isFinite(ms) || ms <= Date.now();
  })) return true;
  const row = c.store.db.prepare(`SELECT retry_after_at FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(t.id) as { retry_after_at: string | null } | undefined;
  const untilMs = row?.retry_after_at ? Date.parse(row.retry_after_at) : NaN;
  return !Number.isFinite(untilMs) || Date.now() >= untilMs;
}
const RECONCILE_FLYING = new Set(['launching', 'running', 'reviewing', 'merging', 'cancel_uncertain']);
async function reconcileTicketMerge(c: Ctx, row: TicketRecord, opts: { mode: 'sync_tracker' | 'sync_branch' | 'manual'; allowTerminal?: boolean; tracker?: TrackerSnapshot | null; detail?: string }): Promise<'merged' | 'state_changed' | 'no'> {
  const ident = probeIdentityOf(c);
  const sha0 = row.reviewed_sha || row.head_sha;
  if (!isSha40(sha0) || sha0 === row.base_sha) return 'no';
  const askAnc = c.adapter.isAncestor ? c.adapter.isAncestor.bind(c.adapter) : undefined;
  const canAnc = Boolean(row.worktree && askAnc);
  let viaDirect = false, viaAncestor = false;
  if (opts.mode === 'sync_tracker') {
    if (c.stale || DONE.has(row.state) || RECONCILE_FLYING.has(row.state) || row.mr_iid == null) return 'no';
    const tr = opts.tracker ?? null;
    const targetOk = !tr?.target_branch || tr.target_branch === row.target_branch;
    viaDirect = Boolean(tr?.state === 'merged' && targetOk && tr.source_sha === sha0);
    if (!viaDirect && tr?.state === 'merged' && targetOk && canAnc && askAnc) viaAncestor = await askAnc(row.host, row.worktree, sha0, tr.target_tip || row.target_branch).catch(() => false);
  } else if (opts.mode === 'sync_branch') {
    if (c.stale || DONE.has(row.state) || RECONCILE_FLYING.has(row.state) || !canAnc || !askAnc) return 'no';
    viaAncestor = await askAnc(row.host, row.worktree, sha0, row.target_branch).catch(() => false);
  } else if (row.mr_iid != null && c.project && c.cfg.tracker.kind !== 'local') {
    const tr = await c.adapter.probeTracker(c.project, row.mr_iid).catch(() => null);
    const targetOk = !tr?.target_branch || tr.target_branch === row.target_branch;
    if (tr?.state === 'merged' && targetOk) {
      if (tr.source_sha === sha0) viaDirect = true;
      else if (canAnc && askAnc) viaAncestor = await askAnc(row.host, row.worktree, sha0, tr.target_tip || row.target_branch).catch(() => false);
    }
  }
  if (opts.mode === 'manual' && !viaDirect && !viaAncestor && canAnc && askAnc) viaAncestor = await askAnc(row.host, row.worktree, sha0, row.target_branch).catch(() => false);
  if (!viaDirect && !viaAncestor) return 'no';
  if (probeIdentityOf(c) !== ident) return 'state_changed';
  const applied = c.store.tx(() => {
    const cur = c.store.getTicket(row.id);
    const curSha = cur ? (cur.reviewed_sha || cur.head_sha) : null;
    if (!cur || !isSha40(curSha) || c.store.hasInflight(cur.id)) return false;
    if (opts.mode === 'manual') {
      if (cur.state === 'merged' || (!opts.allowTerminal && DONE.has(cur.state)) || RECONCILE_FLYING.has(cur.state)) return false;
      if (cur.revision !== row.revision || cur.mr_iid !== row.mr_iid || cur.target_branch !== row.target_branch || curSha !== sha0) return false;
    } else {
      if (DONE.has(cur.state) || RECONCILE_FLYING.has(cur.state)) return false;
      if (cur.revision !== row.revision || cur.target_branch !== row.target_branch || curSha !== sha0) return false;
      if (opts.mode === 'sync_tracker' && cur.mr_iid !== row.mr_iid) return false;
    }
    if (curSha === cur.base_sha) return false;
    if (viaDirect && opts.mode === 'sync_tracker' && opts.tracker?.source_sha !== curSha) return false;
    const event = opts.mode === 'sync_tracker' && viaDirect ? 'reconcile_merge' : 'reconcile_indirect_merge';
    const detail = opts.mode === 'manual' ? ((opts.detail ?? '').trim() || `已间接合入 ${cur.target_branch}`) : (viaDirect ? 'merged' : `已间接合入 ${cur.target_branch}`);
    markMerged(c.store, cur, event, detail);
    return true;
  });
  return applied ? 'merged' : 'state_changed';
}
function sameWorktree(host: string, a: string, b: string): boolean {
  if (host !== 'local') {
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
    return norm(a) === norm(b);
  }
  return normFsPath(a) === normFsPath(b);
}
const liveStamp = new Map<string, number>();
function refreshLocalLive(c: Ctx, d: { dispatch_id: string; receipt_path: string; live_activity?: string | null }): void {
  const livePath = path.join(path.dirname(d.receipt_path), 'live.json');
  let st: fs.Stats;
  try { st = fs.statSync(livePath); } catch { return; }
  if (!(st.mtimeMs > (liveStamp.get(d.dispatch_id) ?? 0)) || st.size <= 0) return;
  let raw = '';
  try { raw = fs.readFileSync(livePath, 'utf8'); } catch { return; }
  if (!raw.trim()) return;
  let activity = '';
  try {
    const obj = JSON.parse(raw) as { activity?: unknown };
    activity = typeof obj.activity === 'string' ? oneLine(redactSecrets(obj.activity).text, 120) : '';
  } catch { liveStamp.set(d.dispatch_id, st.mtimeMs); return; }
  liveStamp.set(d.dispatch_id, st.mtimeMs);
  if (activity && activity !== (d.live_activity ?? '')) c.store.updateDispatchActivity(d.dispatch_id, activity);
}
function pruneRuntimeMaps(c: Ctx): void {
  const live = new Set(c.store.inflight().map((d) => d.dispatch_id));
  for (const id of lastProbe.keys()) if (!live.has(id)) lastProbe.delete(id);
  for (const id of liveStamp.keys()) if (!live.has(id)) liveStamp.delete(id);
  const openTickets = new Set(c.store.listTickets().filter((t) => !DONE.has(t.state)).map((t) => t.id));
  const dropIds = (m?: Map<string, number>) => { if (!m) return; for (const id of [...m.keys()]) if (!openTickets.has(id)) m.delete(id); };
  dropIds(c.mrLookupAt);
  dropIds(c.indirectProbeAt);
  if (c.detailCache) for (const id of [...c.detailCache.keys()]) if (!openTickets.has(id.split(':').pop() ?? id)) c.detailCache.delete(id);
  const openCards = new Set(c.store.listOpenCards().map((x) => x.id));
  if (c.cuProbeAt) for (const id of [...c.cuProbeAt.keys()]) if (!openCards.has(id)) c.cuProbeAt.delete(id);
  const gcIds = new Set(c.store.listGc().map((g) => g.ticket_id));
  if (c.gcHealAt) for (const id of [...c.gcHealAt.keys()]) if (!gcIds.has(id)) c.gcHealAt.delete(id);
}
const lastProbe = new Map<string, number>();
function readPidFile(file: string): number | null {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch { return null; }
}
function pidAlive(pid: number | null): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
/** 回执目录里没有仍存活的 worker.pid / child.pid 才算 worker 已结束。缺文件视为不存活；没有回执路径则无法确认。 */
function workerConfirmedGone(receiptPath: string | null | undefined): boolean {
  if (!receiptPath) return false;
  const dir = path.dirname(receiptPath);
  return !pidAlive(readPidFile(path.join(dir, 'worker.pid'))) && !pidAlive(readPidFile(path.join(dir, 'child.pid')));
}
function consumableTerminal(obs: { remote?: string; kind?: string; review?: { head_sha?: string } } | undefined): boolean {
  if (!obs || obs.remote !== 'dead') return false;
  if (obs.kind === 'done' || obs.kind === 'error' || obs.kind === 'ask') return true;
  return obs.kind === 'started' && isSha40(obs.review?.head_sha);
}
async function syncInflight(c: Ctx): Promise<void> {
  if (c.stale) return;
  if (c.syncing) {
    c.syncQueued = true;
    const p = c.syncPromise;
    if (p) await p;
    if (c.syncQueued && !c.syncing && !c.stale) { c.syncQueued = false; await syncInflight(c); }
    else if (c.syncPromise && c.syncPromise !== p) await c.syncPromise;
    return;
  }
  c.syncing = true; enter(c);
  const run = (async () => {
    try {
    let changed = maybeReloadConfig(c);
    for (const d of c.store.inflight()) {
      if (c.engine.starting.has(d.dispatch_id)) { lastProbe.set(d.dispatch_id, Date.now()); continue; }
      let handled = false;
      let sawDiskTerminal = false;
      if (d.receipt_path && fs.existsSync(d.receipt_path)) {
        try {
          const raw: unknown = JSON.parse(fs.readFileSync(d.receipt_path, 'utf8'));
          const row = raw && typeof raw === 'object' ? raw as { schema_version?: unknown } : null;
          const obs = row?.schema_version === 1 ? toObs(d.dispatch_id, raw, 'unknown') : undefined;
          if (obs && consumableTerminal(obs)) {
            if (workerConfirmedGone(d.receipt_path)) {
              await c.engine.ingest(obs); changed = true; handled = true;
            } else {
              sawDiskTerminal = true;
            }
          }
        } catch {}
      }
      if (!handled && d.host === 'local' && d.receipt_path) refreshLocalLive(c, d);
      if (!handled && (sawDiskTerminal || Date.now() - (lastProbe.get(d.dispatch_id) ?? 0) > 6000)) {
        lastProbe.set(d.dispatch_id, Date.now());
        const obs = await c.adapter.status(d.dispatch_id, d.host, d.receipt_path).catch(() => null);
        if (obs && obs.schema_version === 1 && obs.dispatch_id === d.dispatch_id) {
          if (obs.remote === 'alive') {
            if (obs.activity && obs.activity !== d.live_activity) c.store.updateDispatchActivity(d.dispatch_id, obs.activity);
          } else if (obs.remote === 'unknown') {
            c.engine.noteLivenessUnknown(d, obs);
          } else if (consumableTerminal(obs) && (workerConfirmedGone(d.receipt_path) || obs.summary?.startsWith('pid reused:'))) {
            await c.engine.ingest(obs); changed = true;
          }
        }
      }
    }
    const cuAt = c.cuProbeAt ?? (c.cuProbeAt = new Map());
    for (const card of c.store.listOpenCards()) {
      if (card.kind !== 'cancel_uncertain' || Date.now() - (cuAt.get(card.id) ?? 0) < 15000) continue;
      cuAt.set(card.id, Date.now());
      const d = c.store.dispatch(card.body);
      if (!d) continue;
      const obs = await c.adapter.status(d.dispatch_id, d.host, d.receipt_path).catch(() => null);
      if (obs?.remote === 'dead') {
        const res = decideCardAction(c.store, card.id, 'confirmed_dead', 'advisor', c.engine.maxHops);
        if (res.ok) changed = true;
      }
    }
    refreshHostHealth(c, c.targetHost || 'local');
    const open = new Set(c.store.listOpenCards().map((x) => x.ticket_id));
    const startedByHost = new Map<string, number>();
    const hostBudgetLeft = (host: string, role: 'impl' | 'review'): number => {
      const dec = admissionFor(c, role, host);
      if (dec.zone === 'red') return 0;
      return Math.max(0, dec.allowCount - (startedByHost.get(host) ?? 0));
    };
    const markStartedHost = (host: string, count = 1) => {
      if (count > 0) startedByHost.set(host, (startedByHost.get(host) ?? 0) + count);
    };
    for (const t of c.store.listTickets()) {
      const maxConc = admissionCfgFor(c, t.host)?.max_concurrency;
      if (t.state === 'reviewing' && !open.has(t.id) && !c.store.hasInflight(t.id) && !c.store.worktreeBusy(t.worktree, t.host, t.id)) {
        const left = hostBudgetLeft(t.host, 'review');
        if (left > 0) {
          const cr = await c.engine.continueReviewRound(t.id, left, maxConc);
          if (cr.startedCount > 0) { markStartedHost(t.host, cr.startedCount); changed = true; }
        }
        continue;
      }
      if (t.state !== 'queued' || open.has(t.id) || c.store.worktreeBusy(t.worktree, t.host)) continue;
      const deps = depsOf(t);
      if (deps.some((id) => c.store.getTicket(id)?.state !== 'merged')) continue;
      const pend = JSON.parse(t.pending_input_json || '[]') as unknown[], ev = c.store.lastEvent(t.id);
      const lastDisp = c.store.db.prepare(`SELECT role FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(t.id) as { role: string } | undefined;
      const qfRole = ev === 'quota_freeze' ? c.store.lastPayload(t.id, 'quota_freeze')?.role : undefined;
      const isRevFreeze = ev === 'quota_freeze' && t.hops > 0 && pend.length === 0 && (qfRole === 'review' || (!qfRole && lastDisp?.role === 'review'));
      const kp = getKickPending(c, t.id);
      const isRevStuckRetry = ev === 'decide_card' && /^card:.+:review_stuck:\d+$/.test(String(c.store.lastPayload(t.id, 'decide_card')?.id ?? ''));
      if (t.hops > 0 && pend.length === 0 && (ev === 'impl_done' || isRevStuckRetry || (isRevFreeze && quotaCanRetryNow(c, t, true)))) {
        const left = hostBudgetLeft(t.host, 'review');
        if (left <= 0) continue;
        const needRev = c.engine.workflow.review_mode === 'dual' ? 2 : 1;
        const hostInFlight = c.store.inflight().filter((d) => d.host === t.host).length;
        if (needRev > 1 && left < needRev && hostInFlight > 0 && (maxConc == null || maxConc >= needRev)) continue;
        const br = await c.engine.beginReviews(t.id, Math.min(needRev, left), maxConc);
        if (br.ok && br.executors?.length) markStartedHost(t.host, br.executors.length);
        if (br.ok || br.reason === 'clean_commit' || br.reason === 'all_reviewers_frozen') changed = true;
      } else if (ev === 'append' || ev === 'retry_in_place' || kp != null || ev === 'review_verdict' || ev === 'review_void' || ev === 'decide_card' || (ev === 'start_fail' && t.start_fails < c.engine.maxStart) || (ev === 'quota_freeze' && !isRevFreeze && quotaCanRetryNow(c, t, false)) || (t.hops > 0 && pend.length > 0 && (ev !== 'quota_freeze' || quotaCanRetryNow(c, t, false)))) {
        if (kp?.not_before_ms && Date.now() < kp.not_before_ms && ev !== 'append' && ev !== 'retry_in_place' && ev !== 'decide_card') continue;
        if (hostBudgetLeft(t.host, 'impl') <= 0) continue;
        const rk = await c.engine.kick(t.id, kp?.executor ?? undefined, maxConc);
        if (kp != null) {
          const after = c.store.getTicket(t.id);
          if (rk.ok || !after || after.state !== 'queued' || rk.reason?.startsWith('executor_rejected:')) clearKickPending(c, t.id);
        }
        if (rk.ok) markStartedHost(t.host);
        if (rk.ok || rk.reason) changed = true;
      } else if (deps.length && t.hops === 0) {
        const depEv = (c.store.db.prepare(`SELECT event_type FROM audit_log WHERE ticket_id=? AND event_type IN ('dep_wait','dep_unlocked','impl_done','start_fail','quota_freeze') ORDER BY seq DESC LIMIT 1`).get(t.id) as { event_type: string } | undefined)?.event_type;
        if (depEv === 'dep_wait' || depEv === 'dep_unlocked') {
          if (depEv === 'dep_wait') c.store.audit(t.id, 'dep_unlocked', deps.join(','));
          if (hostBudgetLeft(t.host, 'impl') <= 0) continue;
          const rk = await c.engine.kick(t.id, undefined, maxConc);
          if (rk.ok) markStartedHost(t.host);
          if (rk.ok || rk.reason) changed = true;
        }
      }
    }
    if (c.project && c.cfg.tracker.kind !== 'local' && c.adapter.findMrByBranch) {
      const lookup = c.mrLookupAt ?? (c.mrLookupAt = new Map());
      for (const row of c.store.listTickets()) {
        if (c.stale || row.mr_iid != null || (row.state !== 'ready_to_merge' && row.state !== 'queued')) continue;
        if (Date.now() - (lookup.get(row.id) ?? 0) < 30000) continue;
        lookup.set(row.id, Date.now());
        const ident = probeIdentityOf(c);
        const hit = await c.adapter.findMrByBranch(c.project, row.branch, row.target_branch).catch(() => null);
        if (hit?.iid && probeIdentityOf(c) === ident) { const br = await bindMr(c, row.id, hit.iid, hit.url); if (br.ok) changed = true; }
      }
    }
    if (c.project && c.cfg.tracker.kind !== 'local') {
      for (const row of c.store.listTickets()) {
        if (c.stale || DONE.has(row.state) || RECONCILE_FLYING.has(row.state) || row.mr_iid == null) continue;
        const tr = probeCached(c, row.mr_iid);
        if ((await reconcileTicketMerge(c, row, { mode: 'sync_tracker', tracker: tr })) === 'merged') changed = true;
      }
    }
    const blocked = new Set(c.store.listOpenCards().map((x) => x.ticket_id));
    for (const row of c.store.listTickets()) {
      const liveCfg = liveAuthorizedConfig(c, 'auto_merge');
      if (c.stale || !liveCfg) break;
      const t = c.store.getTicket(row.id);
      if (!t || t.state !== 'ready_to_merge' || blocked.has(t.id)) continue;
      if (!autoMergeEvidenceOk(c, t, liveCfg)) { if (skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', 'review_evidence')) changed = true; continue; }
      try {
        const eng = c.engine, engCfg = c.cfg;
        const m = await eng.approveMerge(t.id, { revision: t.revision, sha: t.reviewed_sha ?? undefined }, () => { const live = liveAuthorizedConfig(c, 'auto_merge'); return Boolean(live && sameTarget(engCfg, live) && autoMergeEvidenceOk(c, c.store.getTicket(t.id) ?? t, live)); });
        if (m.ok) changed = true; else if (skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', m.reason ?? 'merge_failed')) changed = true;
      } catch (e) { if (skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', (e as Error).message || 'merge_failed')) changed = true; }
    }
    if (c.adapter.isAncestor) {
      const indAt = c.indirectProbeAt ?? (c.indirectProbeAt = new Map());
      for (const row of c.store.listTickets()) {
        if (c.stale || DONE.has(row.state) || RECONCILE_FLYING.has(row.state)) continue;
        const sha = row.reviewed_sha || row.head_sha;
        if (!isSha40(sha) || sha === row.base_sha || !row.worktree) continue;
        if (Date.now() - (indAt.get(row.id) ?? 0) < 60000) continue;
        indAt.set(row.id, Date.now());
        if ((await reconcileTicketMerge(c, row, { mode: 'sync_branch' })) === 'merged') changed = true;
      }
    }
    for (const g of c.store.listGc()) {
      if (c.stale) break;
      const healAt = c.gcHealAt ?? (c.gcHealAt = new Map());
      if (g.state === 'blocked' && Date.now() - (healAt.get(g.ticket_id) ?? 0) >= 60000) {
        healAt.set(g.ticket_id, Date.now());
        try {
          const insp = await c.adapter.inspectWorktree(g.host, g.worktree);
          if (insp.missing) {
            const healed = await c.engine.gcWorktree(g.ticket_id, { worktree: g.worktree, healMissingOnly: true });
            if (healed.state === 'done') changed = true;
            continue;
          }
        } catch {}
      }
      if (!liveAuthorizedConfig(c, 'auto_delete')) continue;
      const resumeDrop = g.state === 'deferred' && g.reason === 'auth_revoked' && Boolean(c.adapter.hasPendingDrop?.(g.worktree, g.branch));
      if (g.state !== 'ready' && !resumeDrop) continue;
      const rev = c.store.getTicket(g.ticket_id)?.revision ?? 0;
      try {
        const eng = c.engine, engCfg = c.cfg;
        const res = await eng.gcWorktree(g.ticket_id, { worktree: g.worktree }, () => { const live = liveAuthorizedConfig(c, 'auto_delete'); return live && sameTarget(engCfg, live) ? live.gc.allowed_ignored_dirs : false; });
        if (res.state !== 'ready') changed = true;
        if ((res.state === 'blocked' || res.state === 'deferred' || res.reason === 'auth_revoked') && skipAuditDedup(c, g.ticket_id, rev, 'auto_gc_skip', res.reason ?? res.state)) changed = true;
      } catch (e) {
        if (skipAuditDedup(c, g.ticket_id, rev, 'auto_gc_skip', (e as Error).message || 'gc_failed')) changed = true;
      }
    }
      pruneRuntimeMaps(c);
      if (changed) writeStateMd(c);
    } catch (e) { process.stderr.write(`[hufu] sync err: ${(e as Error).message}\n`); }
    finally { c.syncing = false; c.syncPromise = null; leave(c); }
  })();
  c.syncPromise = run;
  await run;
  if (c.syncQueued && !c.stale) { c.syncQueued = false; await syncInflight(c); }
}

async function main(): Promise<void> {
  const uiToken = crypto.randomBytes(16).toString('hex');
  const pinnedRoot = process.env.HUFU_CWD ? resolveWorkspace(process.env.HUFU_CWD).worktreeRoot : null;
  const ctxPool = new Map<string, Ctx>(), idToRoot = new Map<string, string>();
  const holder = { cur: openCtx(process.env.HUFU_CWD || process.cwd(), uiToken) };
  if (!isSelfPluginDir(holder.cur.cwd)) {
    const initNorm = normFsPath(holder.cur.cwd);
    ctxPool.set(initNorm, holder.cur);
    idToRoot.set(pathHash(initNorm), initNorm);
  }
  let hostRoots: string[] = [];
  let bindTail: Promise<unknown> = Promise.resolve(), canRoots = false, rootsState: 'idle' | 'pending' | 'done' = 'idle', rootsSeq = 0;
  let rootsWait: Promise<void> | null = null, clearRootsTimer: (() => void) | null = null, resolveRoots: (() => void) | null = null;
  const finishRoots = () => { rootsState = 'done'; clearRootsTimer?.(); clearRootsTimer = null; resolveRoots?.(); resolveRoots = null; rootsWait = null; };
  const hasHufuAnchor = (d: string) => fs.existsSync(path.join(d, '.hufu', 'config.json')) || fs.existsSync(path.join(d, '.hufu', 'HANDOFF.md')) || fs.existsSync(path.join(d, '.hufu', 'STATE.md'));
  const hasHufuState = (d: string) => {
    if (hasHufuAnchor(d)) return true;
    const ws = resolveWorkspace(d);
    return Boolean(ws.gitCommonDir && fs.existsSync(path.join(ws.gitCommonDir, 'hufu', 'hufu.sqlite')));
  };
  const resolveRepoDir = (raw: string, strict = false): string | null => {
    const ws = resolveWorkspace(raw);
    const d = ws.isGit ? ws.worktreeRoot : (strict ? (hasHufuAnchor(ws.worktreeRoot) ? ws.worktreeRoot : null) : ws.worktreeRoot);
    return d && fs.existsSync(d) && !isSelfPluginDir(d) ? d : null;
  };
  const getOrOpenCtx = (dir: string, opts: { setDefault?: boolean; onlyIfPlaceholder?: boolean; guard?: () => boolean } = {}): Promise<Ctx> => {
    const run = bindTail.then(async () => {
      if (opts.guard && !opts.guard()) return holder.cur;
      if (opts.onlyIfPlaceholder && !isSelfPluginDir(holder.cur.cwd)) return holder.cur;
      const norm = normFsPath(dir);
      let next = ctxPool.get(norm);
      if (!next) {
        next = openCtx(norm, uiToken);
        ctxPool.set(norm, next);
        idToRoot.set(pathHash(norm), norm);
        if (process.env.HUFU_SKIP_BOOT_RECONCILE !== '1' && !isSelfPluginDir(norm)) {
          enter(next);
          try { await next.engine.reconcileOnBoot(); writeStateMd(next); } catch (e) { process.stderr.write(`[hufu] boot reconcile err: ${(e as Error).message}\n`); } finally { leave(next); }
        }
      }
      if (opts.setDefault || isSelfPluginDir(holder.cur.cwd)) {
        const old = holder.cur;
        holder.cur = next;
        if (old !== next && isSelfPluginDir(old.cwd)) {
          old.stale = true;
          if (old.ops === 0) try { old.store.db.close(); } catch {}
        }
      }
      return next;
    });
    bindTail = run.catch(() => {}); return run;
  };
  const discoverKnownRoots = (): string[] => {
    const seen = new Set<string>(), out: string[] = [];
    const push = (raw: string) => {
      const norm = normFsPath(raw);
      if (seen.has(norm) || !fs.existsSync(norm) || isSelfPluginDir(norm)) return;
      seen.add(norm);
      idToRoot.set(pathHash(norm), norm);
      out.push(norm);
    };
    for (const [k, ctx] of ctxPool.entries()) if (!ctx.stale && !isSelfPluginDir(ctx.cwd)) push(k);
    for (const r of hostRoots) push(r);
    if (!pinnedRoot) {
      for (const hint of listUserWorkspaceHints()) {
        const resolved = resolveRepoDir(hint, true);
        if (resolved && hasHufuState(resolved)) push(resolved);
      }
    }
    return out;
  };
  const listWorkspaceSummaries = (activeRoot: string): WorkspaceSummary[] => {
    const activeNorm = normFsPath(activeRoot);
    return discoverKnownRoots().map((root) => {
      const ctx = ctxPool.get(root);
      let active = 0, attention = 0, ready = 0, targetBranch: string | undefined;
      if (ctx && !ctx.stale) {
        targetBranch = ctx.targetBranch;
        const tickets = ctx.store.listTickets();
        const openSet = new Set(ctx.store.listOpenCards().map((x) => x.ticket_id));
        attention = openSet.size;
        for (const t of tickets) {
          if (t.state === 'ready_to_merge') ready += 1;
          else if ((t.state === 'waiting_human' || t.state === 'cancel_uncertain') && !openSet.has(t.id)) attention += 1;
          else if (FLYING.has(t.state)) active += 1;
        }
      }
      return { id: pathHash(root), name: path.basename(root) || ctx?.project || 'hufu', ...(targetBranch ? { target_branch: targetBranch } : {}), active, attention, ready, current: root === activeNorm };
    });
  };
  const findCtxByTicket = (ticketId: string): Ctx | undefined => {
    if (!ticketId) return undefined;
    if (!isSelfPluginDir(holder.cur.cwd) && holder.cur.store.getTicket(ticketId)) return holder.cur;
    for (const ctx of ctxPool.values()) if (!ctx.stale && ctx !== holder.cur && ctx.store.getTicket(ticketId)) return ctx;
    return undefined;
  };
  const findCtxByCard = (cardId: string): Ctx | undefined => {
    if (!cardId) return undefined;
    const hasCard = (ctx: Ctx) => Boolean(ctx.store.db.prepare('SELECT 1 FROM cards WHERE id=? LIMIT 1').get(cardId));
    if (!isSelfPluginDir(holder.cur.cwd) && hasCard(holder.cur)) return holder.cur;
    for (const ctx of ctxPool.values()) if (!ctx.stale && ctx !== holder.cur && hasCard(ctx)) return ctx;
    return undefined;
  };
  if (process.env.HUFU_SKIP_BOOT_RECONCILE !== '1' && !isSelfPluginDir(holder.cur.cwd)) {
    const c0 = enter(holder.cur);
    try { await c0.engine.reconcileOnBoot(); writeStateMd(c0); } catch (e) { process.stderr.write(`[hufu] boot reconcile err: ${(e as Error).message}\n`); } finally { leave(c0); }
  }
  setInterval(() => {
    for (const ctx of ctxPool.values()) {
      if (ctx.stale || isSelfPluginDir(ctx.cwd)) continue;
      if (ctx !== holder.cur) {
        const needsBg = ctx.store.inflight().length > 0 || ctx.store.listTickets().some((t) => FLYING.has(t.state) || t.state === 'ready_to_merge');
        if (!needsBg) continue;
      }
      void syncInflight(ctx);
    }
  }, 3000).unref();
  let buf = Buffer.alloc(0), lspMode = false;
  const send = (msg: Record<string, unknown>) => { const b = JSON.stringify(msg); process.stdout.write(lspMode ? `Content-Length: ${Buffer.byteLength(b, 'utf8')}\r\n\r\n${b}` : `${b}\n`); };
  const handleTool = async (name: string, args: Record<string, any>, meta: Record<string, any> | undefined) => {
    if (APP_ONLY.has(name)) {
      const tok = typeof args._ui_token === 'string' ? args._ui_token : meta?.ui_token;
      if (meta?.caller === 'model' || args._caller === 'model' || typeof tok !== 'string' || !/^[0-9a-f]{32}$/i.test(tok)) {
        return errRes(`forbidden: ${name} requires valid app ui token`);
      }
      if (tok !== uiToken) {
        return { isError: true, content: [{ type: 'text', text: 'token_stale: MCP 服务已重启，请关闭并重新打开虎符面板' }], structuredContent: { error: 'token_stale', server_version: SERVER_VERSION } };
      }
    }
    let bound: Ctx | undefined;
    try {
      if (name === 'hufu_ui_doc_preview') {
        const wsRaw = typeof args.workspace === 'string' ? args.workspace.trim() : '';
        if (wsRaw) {
          if (!idToRoot.has(wsRaw)) discoverKnownRoots();
          const wsRoot = idToRoot.get(wsRaw);
          const norm = wsRoot ? normFsPath(wsRoot) : '';
          const opened = norm ? ctxPool.get(norm) : undefined;
          if (!opened || opened.stale || (pinnedRoot && norm !== normFsPath(pinnedRoot))) return errRes('unknown_workspace');
          bound = opened;
        } else if (isSelfPluginDir(holder.cur.cwd)) {
          return errRes('unknown_workspace');
        }
      } else if (args.cwd !== undefined && typeof args.cwd === 'string') {
        const raw = args.cwd.trim(), dir = raw ? resolveRepoDir(raw) : null;
        if (!dir) return errRes('invalid_cwd: path does not exist or is a plugin dir');
        if (pinnedRoot && normFsPath(dir) !== normFsPath(pinnedRoot)) return errRes('cwd_conflict: workspace already bound to a different repo');
        rootsState = 'done';
        try {
          bound = pinnedRoot ? holder.cur : await getOrOpenCtx(dir, { setDefault: isSelfPluginDir(holder.cur.cwd) });
        } finally { finishRoots(); }
      } else {
        if (rootsWait) await rootsWait;
        await bindTail;
        if (APP_ONLY.has(name) && typeof args.workspace === 'string' && args.workspace.trim()) {
          const wsId = args.workspace.trim();
          if (!idToRoot.has(wsId)) discoverKnownRoots();
          const wsRoot = idToRoot.get(wsId);
          if (wsRoot && (!pinnedRoot || normFsPath(wsRoot) === normFsPath(pinnedRoot))) {
            bound = await getOrOpenCtx(wsRoot);
          }
        }
        if (!bound && !pinnedRoot && name === 'hufu_submit_ticket' && isSelfPluginDir(holder.cur.cwd) && args.worktree) {
          const dir = resolveRepoDir(String(args.worktree), true);
          if (dir && String(args.host || loadConfig(dir).runner.target_host || 'local') === 'local') { rootsState = 'done'; try { bound = await getOrOpenCtx(dir, { setDefault: true }); } finally { finishRoots(); } }
        }
        if (!bound && !pinnedRoot && ctxPool.size > 1) {
          if (typeof args.card_id === 'string' && args.card_id.trim()) bound = findCtxByCard(args.card_id.trim());
          else if (typeof args.ticket_id === 'string' && args.ticket_id.trim()) bound = findCtxByTicket(args.ticket_id.trim());
        }
        if (!bound && !pinnedRoot && isSelfPluginDir(holder.cur.cwd) && (name === 'hufu_ui_poll' || name === 'hufu_board_summary')) {
          const firstKnown = discoverKnownRoots()[0];
          if (firstKnown) bound = await getOrOpenCtx(firstKnown, { setDefault: true });
        }
      }
    } catch (e) { return errRes((e as Error).message); }
    const c = enter(bound ?? holder.cur); let mutated = false;
    try {
      if (name === 'hufu_board_summary') {
        const s = snapshot(c, listWorkspaceSummaries(c.cwd));
        const trMerged = s.tracks.filter((x) => x.state === 'merged').length;
        const trReady = s.tracks.filter((x) => x.state === 'ready_to_merge').length;
        const trHold = s.tracks.filter((x) => x.state === 'waiting_human' || x.state === 'cancel_uncertain').length;
        const trActive = s.tracks.filter((x) => !['merged', 'ready_to_merge', 'waiting_human', 'cancel_uncertain', 'failed', 'stopped'].includes(x.state)).length;
        const goal = (s.plan as { goal?: string } | null)?.goal;
        const cfgSrc = s.config_meta?.sources?.length ? s.config_meta.sources.join('+') : 'default';
        const runnerLabel = c.cfg.runner.command === 'builtin' ? 'builtin' : path.basename(c.cfg.runner.command);
        const safeCfgMeta = s.config_meta ? { sources: s.config_meta.sources, active_profile: s.config_meta.active_profile ?? null, ignored_untrusted: s.config_meta.ignored_untrusted } : undefined;
        const brief = [
          goal ? `目标=${oneLine(goal, 80)}` : '',
          `配置=${cfgSrc} · runner=${runnerLabel}(${c.targetHost})`,
          `方向=${s.tracks.length}(已合${trMerged}/待合${trReady}/推进${trActive}/待裁${trHold}), 待拍板=${s.cards.length}, 待清理=${s.gc_queue.length}`,
          s.waves.length ? `波次=${s.waves.map((w) => { const eff = Math.max(0, w.total - (w.stopped ?? 0)); return eff === 0 ? `W${w.wave}:无有效项` : `W${w.wave}:${w.merged}/${eff}`; }).join(' ')}` : '',
          s.cards.length ? `待处理卡=${s.cards.slice(0, 5).map((x) => `${x.id}(${x.ticket_id}:${x.kind})`).join('; ')}` : '',
        ].filter(Boolean).join('\n');
        const { bulletin_total: _bulletinTotal, bulletin_today: _bulletinToday, scorecard_by_host: _scorecardByHost, ...boardSnap } = s;
        const body = args.compact === true ? { workspace_id: s.workspace_id, state_version: s.state_version, repo: s.repo, target_branch: s.target_branch, ...(safeCfgMeta ? { config_meta: safeCfgMeta } : {}), plan: s.plan, release: s.release, waves: s.waves, tracks: s.tracks, cards: s.cards, ready: s.ready, gc_queue: s.gc_queue, guard: s.guard, auto_merge: s.auto_merge, gc_auto_delete: s.gc_auto_delete } : boardSnap;
        return okRes(body, brief);
      }
      if (name === 'hufu_ui_poll') {
        if (args.force === true && !isSelfPluginDir(c.cwd)) {
          await Promise.race([syncInflight(c).catch(() => {}), new Promise<void>((r) => setTimeout(r, 4000))]);
        } else {
          const st = setTimeout(() => void syncInflight(c), 0); st.unref?.();
        }
        return okRes(snapshot(c, listWorkspaceSummaries(c.cwd)));
      }
      if (name === 'hufu_ui_ticket_detail') {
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
        return okRes({ ticket: t, merge_gate: t.state === 'ready_to_merge' ? computeMergeGate(c, t, tr) : null, dispatches, events, mr_detail });
      }
      if (name === 'hufu_ui_doc_preview') {
        if (isSelfPluginDir(c.cwd)) return errRes('unknown_workspace');
        const rel = docPreviewRel(args.doc, args.owner);
        const preview = readDocPreview(c.cwd, rel);
        return okRes(preview, preview.text);
      }
      if (name === 'hufu_bind_mr') {
        const res = await bindMr(c, String(args.ticket_id ?? ''), Number(args.mr_iid), args.mr_url ? String(args.mr_url) : undefined);
        if (!res.ok) return errRes(res.err);
        mutated = true; return okRes({ ticket: res.ticket });
      }
      if (name === 'hufu_why') return okRes({ events: redactEvents(c.store.why(String(args.ticket_id ?? ''))) });
      if (name === 'hufu_submit_ticket') {
        if (isSelfPluginDir(c.cwd) && !process.env.HUFU_CWD) return errRes('unbound_workspace: pass local repo cwd or configure HUFU_CWD');
        return await withSubmitLock(c, async (lockOwner, lockAtMs) => {
          const prep = await prepareTicketInput(c, args, {});
          if ('err' in prep && prep.err) return errRes(prep.err);
          const { record, deps, autoWorktree, executor, prompt } = prep;
          const preCheck = c.store.tx(() => {
            if (deps.length && c.store.hasDepCycle(record.id, deps)) return 'dep_cycle: circular dependency';
            if (c.store.getTicket(record.id)) return 'duplicate_ticket';
            if (c.store.hasWorktreeQuarantine(record.host, record.worktree, record.branch)) return 'worktree_rollback_in_progress';
            if (autoWorktree && c.store.listTickets().some((x) => !DONE.has(x.state) && x.host === record.host && (x.branch === record.branch || sameWorktree(x.host, x.worktree, record.worktree)))) return 'worktree_branch_conflict';
            return '';
          });
          if (preCheck) return errRes(preCheck);
          const createdWt: Array<{ host: string; worktree: string; branch: string; base_sha: string; created?: boolean; branch_created?: boolean }> = [];
          if (autoWorktree && c.adapter.ensureWorktree) {
            if (!c.store.renewMetaLock('submit_lock', lockOwner, 120_000)) return errRes('submit_busy: submit lock lost');
            try {
              const ew = await c.adapter.ensureWorktree(record.host, record.worktree, record.branch, record.base_sha);
              if (!ew.ok) { await rollbackPreSubmit(c, createdWt, lockOwner); return errRes(`ensure_worktree_failed: ${ew.error || 'unknown'}`); }
              record.worktree = ew.worktree;
              if (ew.created) createdWt.push({ host: record.host, worktree: record.worktree, branch: record.branch, base_sha: record.base_sha, created: true, branch_created: ew.branch_created === true });
            } catch (e) { await rollbackPreSubmit(c, createdWt, lockOwner); return errRes(`ensure_worktree_failed: ${(e as Error).message}`); }
          }
          let subErr = '';
          try {
            subErr = c.store.tx(() => {
              if (!c.store.renewMetaLock('submit_lock', lockOwner, 120_000)) return 'submit_busy: submit lock lost';
              if (c.store.hasWorktreeQuarantine(record.host, record.worktree, record.branch)) return 'worktree_rollback_in_progress';
              if (deps.includes(record.id) || (deps.length && c.store.hasDepCycle(record.id, deps))) return 'dep_cycle: circular dependency';
              if (c.store.getTicket(record.id)) return 'duplicate_ticket';
              if (autoWorktree && c.store.listTickets().some((x) => !DONE.has(x.state) && x.host === record.host && (x.branch === record.branch || sameWorktree(x.host, x.worktree, record.worktree)))) return 'worktree_branch_conflict';
              let txPromptPath: string | null = null;
              try {
                if (prompt != null) {
                  const saved = c.engine.savePromptExclusive(record.id, prompt, lockAtMs);
                  if (saved.created) txPromptPath = saved.path;
                }
                c.store.saveTicket(record);
                c.store.audit(record.id, 'upsert', record.state);
              } catch (e) {
                if (txPromptPath) { try { fs.unlinkSync(txPromptPath); } catch {} }
                throw e;
              }
              return '';
            });
          } catch (e) { await rollbackPreSubmit(c, createdWt, lockOwner); return errRes((e as Error).message); }
          if (subErr) { await rollbackPreSubmit(c, createdWt, lockOwner); return errRes(subErr); }
          mutated = true;
          const blocked_by = deps.filter((dep) => c.store.getTicket(dep)?.state !== 'merged');
          if (args.kick === true && blocked_by.length) { c.store.audit(record.id, 'dep_wait', blocked_by.join(',')); return okRes({ ticket: c.store.getTicket(record.id), kicked: { ok: false, reason: 'blocked_by_deps' }, blocked_by }); }
          let kicked: { ok: boolean; reason?: string; dispatch_id?: string } | null = null;
          if (args.kick === true) {
            setKickPending(c, record.id, executor);
            await ensureFreshHostHealth(c, record.host);
            const adm = admissionFor(c, 'impl', record.host);
            if (adm.allowCount > 0) {
              kicked = await c.engine.kick(record.id, executor, admissionCfgFor(c, record.host)?.max_concurrency);
              const after = c.store.getTicket(record.id);
              if (kicked.ok || !after || after.state !== 'queued' || kicked.reason?.startsWith('executor_rejected:')) clearKickPending(c, record.id);
            } else {
              const delay = Math.max(100, Math.min(60000, adm.paceMs));
              setKickPending(c, record.id, executor, Date.now() + Math.max(0, delay - 100));
              schedulePacedKick(c, [record.id], adm.paceMs);
              kicked = { ok: false, reason: `admission_${adm.zone}:${adm.reason}` };
            }
          }
          return okRes({ ticket: c.store.getTicket(record.id), kicked, blocked_by });
        });
      }
      if (name === 'hufu_submit_wave') {
        if (isSelfPluginDir(c.cwd) && !process.env.HUFU_CWD) return errRes('unbound_workspace: pass local repo cwd or configure HUFU_CWD');
        if (!Array.isArray(args.tickets) || args.tickets.length === 0) return errRes('invalid_tickets: non-empty array required');
        const waveDefault = args.wave == null ? 1 : args.wave;
        if (typeof waveDefault !== 'number' || !Number.isInteger(waveDefault) || waveDefault < 1) return errRes('invalid_wave: expected integer >= 1');
        const waveHost = args.host ? String(args.host) : c.targetHost;
        const explicitWaveTarget = Boolean(args.target_branch);
        const waveTarget = args.target_branch ? String(args.target_branch) : c.targetBranch;
        if (c.cfg.runner.hosts?.length && !c.cfg.runner.hosts.includes(waveHost)) return errRes(`disallowed_host: ${waveHost} not in runner.hosts`);
        return await withSubmitLock(c, async (lockOwner, lockAtMs) => {
          const codingAllow = new Set([...c.cfg.runner.coding_executors, ...c.cfg.runner.review_executors]);
          const reviewAllow = new Set([...c.engine.reviewPool, ...c.cfg.runner.review_executors]);
          const validatePin = (val: unknown, allow: Set<string>, label: string): string | undefined => {
            if (val === undefined || val === null) return undefined;
            if (typeof val !== 'string' || !val.trim() || !allow.has(val.trim())) throw new Error(`invalid_${label}`);
            return val.trim();
          };
          let codingPin: string | undefined, reviewPin: string | undefined;
          try {
            codingPin = validatePin(args.coding_pin, codingAllow, 'coding_pin');
            reviewPin = validatePin(args.review_pin, reviewAllow, 'review_pin');
          } catch (e) { return errRes((e as Error).message); }
          let waveBaseSha: string | undefined;
          let waveBaseFromHead = false;
          const needsSharedBase = args.tickets.some((it: unknown) => {
            if (!it || typeof it !== 'object') return false;
            const o = it as Record<string, unknown>;
            return !o.base_sha && (!o.host || o.host === waveHost) && (!o.target_branch || o.target_branch === waveTarget);
          });
          if (needsSharedBase) {
            const refDir = resolveRefDirFor(c, waveHost);
            let resolved = await c.adapter.resolveRef?.(waveHost, refDir, waveTarget).catch(() => null);
            if (!isSha40(resolved) && !explicitWaveTarget) {
              resolved = await c.adapter.resolveRef?.(waveHost, refDir, 'HEAD').catch(() => null);
              if (isSha40(resolved)) waveBaseFromHead = true;
            }
            if (!isSha40(resolved)) return errRes(`missing_base_sha: failed to resolve ${waveTarget}`);
            waveBaseSha = resolved;
          }
          const prepped: Array<{ record: TicketRecord; deps: string[]; autoWorktree: boolean; executor?: string; prompt: string | null }> = [];
          const batchIds = new Set<string>();
          const batchBranches = new Set<string>();
          const batchAutoBranches = new Set<string>();
          const batchWts: Array<{ host: string; worktree: string }> = [];
          for (let i = 0; i < args.tickets.length; i += 1) {
            const rawItem = args.tickets[i];
            if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return errRes(`invalid_ticket_item:${i}`);
            const prep = await prepareTicketInput(c, rawItem as Record<string, any>, { wave: waveDefault, host: waveHost, targetBranch: waveTarget, explicitTarget: explicitWaveTarget, waveBaseSha, waveBaseFromHead, idx: i });
            if ('err' in prep && prep.err) return errRes(prep.err);
            const brKey = `${prep.record.host}\0${prep.record.branch}`;
            if (batchIds.has(prep.record.id) || c.store.getTicket(prep.record.id)) return errRes(`duplicate_ticket: ${prep.record.id}`);
            if (batchWts.some((w) => w.host === prep.record.host && sameWorktree(w.host, w.worktree, prep.record.worktree)) || (prep.autoWorktree ? batchBranches.has(brKey) : batchAutoBranches.has(brKey))) return errRes(`duplicate_branch: ${prep.record.branch}`);
            batchIds.add(prep.record.id);
            batchBranches.add(brKey);
            if (prep.autoWorktree) batchAutoBranches.add(brKey);
            batchWts.push({ host: prep.record.host, worktree: prep.record.worktree });
            prepped.push(prep);
          }
          const cycleErr = c.store.tx(() => {
            const active = c.store.listTickets().filter((x) => !DONE.has(x.state));
            for (const it of prepped) {
              if (c.store.getTicket(it.record.id)) return 'duplicate_ticket';
              if (c.store.hasWorktreeQuarantine(it.record.host, it.record.worktree, it.record.branch)) return 'worktree_rollback_in_progress';
              if (it.autoWorktree && active.some((x) => x.host === it.record.host && (x.branch === it.record.branch || sameWorktree(x.host, x.worktree, it.record.worktree)))) return 'worktree_branch_conflict';
            }
            if (hasWaveCycle(c.store, prepped.map((p) => ({ id: p.record.id, deps: p.deps })))) return 'dep_cycle: circular dependency';
            return '';
          });
          if (cycleErr) return errRes(cycleErr);
          const createdWts: Array<{ host: string; worktree: string; branch: string; base_sha: string; created?: boolean; branch_created?: boolean }> = [];
          try {
            for (const p of prepped) {
              if (p.autoWorktree && c.adapter.ensureWorktree) {
                if (!c.store.renewMetaLock('submit_lock', lockOwner, 120_000)) {
                  await rollbackPreSubmit(c, createdWts, lockOwner);
                  return errRes('submit_busy: submit lock lost');
                }
                const ew = await c.adapter.ensureWorktree(p.record.host, p.record.worktree, p.record.branch, p.record.base_sha);
                if (!ew.ok) { await rollbackPreSubmit(c, createdWts, lockOwner); return errRes(`ensure_worktree_failed (${p.record.id}): ${ew.error || 'unknown'}`); }
                p.record.worktree = ew.worktree;
                if (ew.created) createdWts.push({ host: p.record.host, worktree: p.record.worktree, branch: p.record.branch, base_sha: p.record.base_sha, created: true, branch_created: ew.branch_created === true });
              }
            }
          } catch (e) {
            await rollbackPreSubmit(c, createdWts, lockOwner);
            return errRes(`ensure_worktree_failed: ${(e as Error).message}`);
          }
          const doKick = args.kick !== false;
          const leaseUntil = Date.now() + Math.max(90_000, prepped.length * 60_000);
          let txErr = '';
          try {
            txErr = c.store.tx(() => {
              if (!c.store.renewMetaLock('submit_lock', lockOwner, 120_000)) return 'submit_busy: submit lock lost';
              const activeNow = c.store.listTickets().filter((x) => !DONE.has(x.state));
              for (const p of prepped) {
                if (c.store.getTicket(p.record.id)) return 'duplicate_ticket';
                if (c.store.hasWorktreeQuarantine(p.record.host, p.record.worktree, p.record.branch)) return 'worktree_rollback_in_progress';
                if (p.autoWorktree && activeNow.some((x) => x.host === p.record.host && (x.branch === p.record.branch || sameWorktree(x.host, x.worktree, p.record.worktree)))) return 'worktree_branch_conflict';
              }
              if (hasWaveCycle(c.store, prepped.map((p) => ({ id: p.record.id, deps: p.deps })))) return 'dep_cycle: circular dependency';
              const txPrompts: string[] = [];
              try {
                for (const p of prepped) {
                  if (p.prompt != null) {
                    const saved = c.engine.savePromptExclusive(p.record.id, p.prompt, lockAtMs);
                    if (saved.created) txPrompts.push(saved.path);
                  }
                }
                if (codingPin || reviewPin) {
                  const curPol = c.store.getMetaJson<SessionPolicy>(`session_policy:${c.sessionId}`) ?? {};
                  c.store.setMetaJson(`session_policy:${c.sessionId}`, {
                    ...curPol,
                    ...(codingPin ? { coding_pin: codingPin } : {}),
                    ...(reviewPin ? { review_pin: reviewPin } : {}),
                    session_id: c.sessionId,
                  });
                }
                for (const p of prepped) {
                  c.store.putTicket(p.record);
                  c.store.audit(p.record.id, 'upsert', p.record.title);
                  const blocked = p.deps.some((dep) => c.store.getTicket(dep)?.state !== 'merged');
                  if (doKick && !blocked) setKickPendingDirect(c.store, p.record.id, p.executor, leaseUntil);
                }
              } catch (e) {
                for (const fp of txPrompts) { try { fs.unlinkSync(fp); } catch {} }
                throw e;
              }
              return '';
            });
          } catch (e) {
            await rollbackPreSubmit(c, createdWts, lockOwner);
            return errRes((e as Error).message);
          }
          if (txErr) { await rollbackPreSubmit(c, createdWts, lockOwner); return errRes(txErr); }
          mutated = true;
          const readyItems: typeof prepped = [], blockedIds: string[] = [];
          for (const p of prepped) {
            const blocked = p.deps.filter((dep) => c.store.getTicket(dep)?.state !== 'merged');
            if (blocked.length) {
              if (doKick) c.store.audit(p.record.id, 'dep_wait', blocked.join(','));
              blockedIds.push(p.record.id);
            } else readyItems.push(p);
          }
          const kicked: Array<{ id: string; ok: boolean; reason?: string }> = [];
          const queuedForPace: string[] = [];
          if (doKick && readyItems.length) {
            const paceSet = new Set<string>();
            const doneIds = new Set<string>();
            try {
              const hostsSeen = [...new Set(readyItems.map((x) => x.record.host))];
              for (const h of hostsSeen) await ensureFreshHostHealth(c, h);
              const hostUsed = new Map<string, number>();
              let maxPace = 1000;
              for (const p of readyItems) {
                const h = p.record.host;
                const adm = admissionFor(c, 'impl', h);
                maxPace = Math.max(maxPace, adm.paceMs);
                const used = hostUsed.get(h) ?? 0;
                if (used < adm.allowCount) {
                  const rk = await c.engine.kick(p.record.id, p.executor, admissionCfgFor(c, h)?.max_concurrency);
                  const after = c.store.getTicket(p.record.id);
                  if (rk.ok || !after || after.state !== 'queued' || rk.reason?.startsWith('executor_rejected:')) clearKickPending(c, p.record.id);
                  else setKickPending(c, p.record.id, p.executor);
                  doneIds.add(p.record.id);
                  if (rk.ok) hostUsed.set(h, used + 1);
                  kicked.push({ id: p.record.id, ok: rk.ok, ...(rk.reason ? { reason: rk.reason } : {}) });
                } else {
                  queuedForPace.push(p.record.id);
                }
              }
              if (queuedForPace.length) {
                const delay = Math.max(100, Math.min(60000, maxPace));
                const prepById = new Map(readyItems.map((x) => [x.record.id, x]));
                queuedForPace.forEach((qid, idx) => {
                  const p = prepById.get(qid);
                  setKickPending(c, qid, p?.executor, Date.now() + Math.max(0, (idx + 1) * delay - 100));
                });
                schedulePacedKick(c, queuedForPace, maxPace);
                queuedForPace.forEach((qid) => paceSet.add(qid));
              }
            } finally {
              for (const p of readyItems) {
                if (!doneIds.has(p.record.id) && !paceSet.has(p.record.id)) clearKickPending(c, p.record.id);
              }
            }
          }
          return okRes({
            tickets: prepped.map((p) => c.store.getTicket(p.record.id)),
            kicked,
            queued_for_pace: queuedForPace,
            blocked: blockedIds,
            admission: admissionFor(c, 'impl', waveHost),
          });
        });
      }
      if (name === 'hufu_append_input') {
        const tid = String(args.ticket_id ?? '').trim();
        const rawText = typeof args.text === 'string' ? args.text : '';
        if (args.retry === true) {
          const r = c.engine.retryInPlace(tid, rawText || undefined);
          if (!r.ok || !r.ticket) return errRes(r.err || 'retry_failed');
          mutated = true;
          const deps = depsOf(r.ticket);
          const blocked_by = deps.filter((dep) => c.store.getTicket(dep)?.state !== 'merged');
          if (blocked_by.length) {
            c.store.audit(tid, 'dep_wait', blocked_by.join(','));
            return okRes({ ticket: c.store.getTicket(tid), retried: true, kicked: { ok: false, reason: 'blocked_by_deps' }, blocked_by });
          }
          await ensureFreshHostHealth(c, r.ticket.host);
          const adm = admissionFor(c, 'impl', r.ticket.host);
          const kicked = adm.allowCount > 0 ? await c.engine.kick(tid, undefined, admissionCfgFor(c, r.ticket.host)?.max_concurrency) : { ok: false, reason: `admission_${adm.zone}:${adm.reason}` };
          return okRes({ ticket: c.store.getTicket(tid), retried: true, kicked });
        }
        if (!rawText.trim()) return errRes('missing_text: text is required unless retry is true');
        mutated = true;
        return okRes({ ticket: await c.engine.appendInput(tid, rawText) });
      }
      if (name === 'hufu_answer_card') {
        maybeReloadConfig(c);
        const cardId = String(args.card_id ?? '');
        const decision = String(args.decision ?? '');
        const meta = c.store.db.prepare('SELECT kind FROM cards WHERE id=?').get(cardId) as { kind: string } | undefined;
        const isGenericStop = meta && !/^card:.+:(?:review_cap|review_stuck):\d+$/.test(cardId)
          && (meta.kind === 'ask' || meta.kind === 'error' || meta.kind === 'gc_blocked')
          && (decision === 'stop' || decision === '停止');
        if (isGenericStop) {
          const res = await c.engine.answerCard(cardId, decision);
          mutated = res.ok;
          return res.ok ? okRes({ decided: true }) : errRes(res.err!);
        }
        const aliveErr = await verifyCancelDead(c, cardId, decision);
        if (aliveErr) return errRes(aliveErr);
        const ov = await verifyApproveOverride(c, cardId, decision);
        if (ov.err) return errRes(ov.err);
        const res = decideCardAction(c.store, cardId, decision, 'advisor', c.engine.maxHops, c.engine.maxReview, ov.verifiedHead);
        mutated = res.ok;
        return res.ok ? okRes({ decided: true }) : errRes(res.err!);
      }
      if (name === 'hufu_stop_ticket') { const tid = String(args.ticket_id ?? ''); clearKickPending(c, tid); mutated = true; return okRes({ ticket: await c.engine.stopTicket(tid) }); }
      if (name === 'hufu_close_ticket') {
        const tid = String(args.ticket_id ?? '').trim();
        clearKickPending(c, tid);
        const resMode = args.resolution === 'stopped' ? 'stopped' : args.resolution === 'indirect_merged' ? 'indirect_merged' : '';
        if (!tid || !resMode) return errRes('invalid_args: expected ticket_id and resolution (indirect_merged | stopped)');
        const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
        const txRes = c.store.tx(() => {
          const cur = c.store.getTicket(tid);
          if (!cur) return { err: 'missing_ticket' } as const;
          if (c.store.hasInflight(tid) || ['launching', 'running', 'reviewing', 'merging', 'cancel_uncertain'].includes(cur.state)) {
            return { err: `ticket_in_flight: stop or settle ${tid} before closing` } as const;
          }
          return { ticket: markClosed(c.store, { ...cur }, resMode, reason, 'manual_close') } as const;
        });
        if ('err' in txRes && txRes.err) return errRes(txRes.err);
        mutated = true;
        return okRes({ ticket: txRes.ticket });
      }
      if (name === 'hufu_reconcile') {
        const wantIds = args.ticket_ids !== undefined ? strArr(args.ticket_ids) : null;
        if (args.ticket_ids !== undefined && !wantIds) return errRes('invalid_ticket_ids');
        const forceClose = args.force_close === true;
        const includeTerminal = args.include_terminal_non_merged === true;
        const allowTerminal = includeTerminal || Boolean(wantIds?.length && forceClose);
        const resolution: 'indirect_merged' | 'stopped' = args.resolution === 'stopped' ? 'stopped' : 'indirect_merged';
        const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
        const flyingSet = new Set(['launching', 'running', 'reviewing', 'merging', 'cancel_uncertain']);
        const candidates = c.store.listTickets().filter((t) => (!wantIds || wantIds.includes(t.id)) && t.state !== 'merged');
        const reconciled_merged: string[] = [], reconciled_closed: string[] = [], gc_healed: string[] = [], skipped: Array<{ id: string; reason: string; hint?: string }> = [];
        for (const row of candidates) {
          if (c.store.hasInflight(row.id) || flyingSet.has(row.state)) { skipped.push({ id: row.id, reason: 'in_flight' }); continue; }
          if (!allowTerminal && DONE.has(row.state)) {
            if (wantIds?.includes(row.id)) skipped.push({ id: row.id, reason: 'terminal_non_merged', hint: '可传 include_terminal_non_merged: true 对账已终止旧票' });
            continue;
          }
          const mergedRes = await reconcileTicketMerge(c, row, { mode: 'manual', allowTerminal, detail: reason });
          if (mergedRes === 'merged') { reconciled_merged.push(row.id); mutated = true; }
          else if (mergedRes === 'state_changed') skipped.push({ id: row.id, reason: 'state_changed' });
          else if (forceClose) {
            const applied = c.store.tx(() => {
              const cur = c.store.getTicket(row.id);
              if (!cur || cur.state === 'merged' || (!allowTerminal && DONE.has(cur.state)) || flyingSet.has(cur.state) || c.store.hasInflight(cur.id) || cur.revision !== row.revision) return false;
              markClosed(c.store, cur, resolution, reason || 'manual_reconcile', 'reconcile_manual');
              return true;
            });
            if (applied) {
              if (resolution === 'indirect_merged') reconciled_merged.push(row.id);
              else reconciled_closed.push(row.id);
              mutated = true;
            } else skipped.push({ id: row.id, reason: 'state_changed' });
          } else {
            skipped.push({ id: row.id, reason: 'not_merged_yet', hint: '若已变基或通过整合分支合入，可带 force_close: true, resolution: "indirect_merged" 手动核销' });
          }
        }
        for (const g of c.store.listGc()) {
          if (g.state !== 'blocked' && g.state !== 'deferred' && g.state !== 'ready') continue;
          if (wantIds && !wantIds.includes(g.ticket_id)) continue;
          try {
            const insp = await c.adapter.inspectWorktree(g.host, g.worktree);
            if (insp.missing) {
              const res = await c.engine.gcWorktree(g.ticket_id, { worktree: g.worktree, healMissingOnly: true });
              if (res.state === 'done') { gc_healed.push(g.ticket_id); mutated = true; }
              else skipped.push({ id: g.ticket_id, reason: res.reason ?? 'gc_heal_skipped' });
            }
          } catch { skipped.push({ id: g.ticket_id, reason: 'gc_heal_error' }); }
        }
        return okRes({ reconciled_merged, reconciled_closed, gc_healed, skipped });
      }
      if (name === 'hufu_gc_prune') {
        const wantIds = args.ticket_ids !== undefined ? strArr(args.ticket_ids) : null;
        if (args.ticket_ids !== undefined && !wantIds) return errRes('invalid_ticket_ids');
        const dryRun = args.dry_run !== false;
        const confirmed = args.confirm === true;
        const forceDirty = args.force_dirty === true;
        const preview: Array<Record<string, unknown>> = [], pruned: string[] = [], healed: string[] = [], skipped: Array<{ id: string; reason: string }> = [];
        for (const g of c.store.listGc()) {
          if (wantIds && !wantIds.includes(g.ticket_id)) continue;
          const preT = c.store.getTicket(g.ticket_id);
          if (!preT || preT.state !== 'merged') { skipped.push({ id: g.ticket_id, reason: 'ticket_not_merged' }); continue; }
          if (!sameWorktree(preT.host, preT.worktree, g.worktree) || preT.branch !== g.branch || preT.host !== g.host) { skipped.push({ id: g.ticket_id, reason: 'stale_gc_identity' }); continue; }
          if (c.store.hasInflight(g.ticket_id) || c.store.worktreeBusy(preT.worktree, preT.host)) { skipped.push({ id: g.ticket_id, reason: 'in_flight' }); continue; }
          if (dryRun || !confirmed) {
            try {
              const insp = await c.adapter.inspectWorktree(preT.host, preT.worktree, c.cfg.gc.allowed_ignored_dirs);
              preview.push({
                ticket_id: g.ticket_id, host: preT.host, worktree: preT.worktree, branch: preT.branch,
                gc_state: g.state, reason: g.reason, missing: Boolean(insp.missing),
                clean: insp.clean, stash_count: insp.stash_count, extra_ignored: insp.extra_ignored,
              });
            } catch { skipped.push({ id: g.ticket_id, reason: 'gc_prune_error' }); }
            continue;
          }
          const claim = c.store.tx(() => {
            const cur = c.store.getTicket(g.ticket_id);
            const curGc = c.store.db.prepare(`SELECT state, reason FROM gc_queue WHERE ticket_id=?`).get(g.ticket_id) as { state?: string; reason?: string | null } | undefined;
            if (!cur || cur.state !== 'merged') return { skip: 'ticket_not_merged' } as const;
            if (!sameWorktree(cur.host, cur.worktree, g.worktree) || cur.branch !== g.branch || cur.host !== g.host) return { skip: 'stale_gc_identity' } as const;
            if (!curGc || curGc.state === 'done') return { skip: 'already_done' } as const;
            if (curGc.state === 'running' || c.store.hasInflight(g.ticket_id) || c.store.worktreeBusy(cur.worktree, cur.host)) return { skip: 'in_flight' } as const;
            const prevState = curGc.state as 'ready' | 'blocked' | 'deferred' | 'done';
            const prevReason = curGc.reason ?? null;
            c.store.patchGc(g.ticket_id, 'running', null);
            return { cur, prevState, prevReason } as const;
          });
          if ('skip' in claim && claim.skip) { skipped.push({ id: g.ticket_id, reason: claim.skip }); continue; }
          const { cur, prevState, prevReason } = claim;
          const restoreLock = () => {
            c.store.tx(() => {
              const nowGc = c.store.db.prepare(`SELECT state FROM gc_queue WHERE ticket_id=?`).get(g.ticket_id) as { state?: string } | undefined;
              if (nowGc?.state === 'running') c.store.patchGc(g.ticket_id, prevState, prevReason);
            });
          };
          try {
            const insp = await c.adapter.inspectWorktree(cur.host, cur.worktree, c.cfg.gc.allowed_ignored_dirs);
            if (insp.missing) {
              restoreLock();
              const res = await c.engine.gcWorktree(g.ticket_id, { worktree: cur.worktree, healMissingOnly: true });
              if (res.state === 'done') { healed.push(g.ticket_id); mutated = true; }
              else skipped.push({ id: g.ticket_id, reason: res.reason ?? 'gc_heal_skipped' });
              continue;
            }
            const expSha = cur.reviewed_sha ?? cur.head_sha ?? undefined;
            const rm = await c.adapter.removeWorktreeSafe(cur.host, cur.worktree, cur.branch, expSha, c.cfg.gc.allowed_ignored_dirs, undefined, (pd) => { c.store.setMetaJson(`gc_drop:${g.ticket_id}`, pd); }, forceDirty);
            if (rm.removed) {
              const committed = c.store.tx(() => {
                const nowGc = c.store.db.prepare(`SELECT state FROM gc_queue WHERE ticket_id=?`).get(g.ticket_id) as { state?: string } | undefined;
                if (nowGc?.state !== 'running') return false;
                c.store.db.prepare('DELETE FROM meta WHERE key=?').run(`gc_drop:${g.ticket_id}`);
                c.store.db.prepare(`UPDATE cards SET decision='pruned', decided_at=? WHERE ticket_id=? AND kind='gc_blocked' AND decision IS NULL`).run(c.store.now(), g.ticket_id);
                c.store.patchGc(g.ticket_id, 'done', forceDirty ? 'pruned_force_dirty' : 'pruned');
                c.store.audit(g.ticket_id, 'gc_pruned', cur.worktree, null, { force_dirty: forceDirty });
                return true;
              });
              if (committed) { pruned.push(g.ticket_id); mutated = true; }
              else skipped.push({ id: g.ticket_id, reason: 'state_changed' });
            } else {
              restoreLock();
              skipped.push({ id: g.ticket_id, reason: rm.error ?? 'prune_failed' });
            }
          } catch { restoreLock(); skipped.push({ id: g.ticket_id, reason: 'gc_prune_error' }); }
        }
        return okRes({ dry_run: dryRun, confirmed, force_dirty: forceDirty, preview, pruned, healed, skipped });
      }
      if (name === 'hufu_set_campaign') {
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
        mutated = true;
        return okRes({ plan: c.store.getMetaJson('campaign_plan'), release: c.store.getMetaJson('release_state'), policy: c.store.getMetaJson(`session_policy:${c.sessionId}`), auto_merge: isAutoMergeActive(c.cfg), gc_auto_delete: Boolean(c.cfg.gc.auto_delete), workflow: c.cfg.workflow });
      }
      return errRes(`unknown tool: ${name}`);
    } catch (e) { return errRes((e as Error).message); }
    finally { if (mutated) writeStateMd(c); leave(c); }
  };
  const dispatch = async (raw: string) => {
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return send({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
    if ((msg.id === 'hufu-roots' || (typeof msg.id === 'string' && msg.id.startsWith('hufu-roots-chg:'))) && typeof msg.method !== 'string') {
      const isInit = msg.id === 'hufu-roots';
      if (isInit && rootsState !== 'pending') return;
      try {
        const rawRoots = (Array.isArray(msg.result?.roots) ? msg.result.roots : []) as Array<{ uri?: unknown }>;
        const dirs: string[] = [...new Set<string>(rawRoots.map((r) => uriToDir(r?.uri)).map((u) => u ? resolveRepoDir(u, true) : null).filter((d): d is string => Boolean(d)).map(normFsPath))];
        hostRoots = dirs;
        if (!pinnedRoot && dirs[0]) {
          await getOrOpenCtx(dirs[0], isInit ? { onlyIfPlaceholder: true, setDefault: true, guard: () => rootsState === 'pending' && isSelfPluginDir(holder.cur.cwd) } : { setDefault: true });
        }
      } catch (e) { process.stderr.write(`[hufu] roots bind err: ${(e as Error).message}\n`); } finally { if (isInit) finishRoots(); }
      return;
    }
    if (typeof msg.method !== 'string') return send({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
    const id = msg.id, m = msg.method;
    if (m === 'notifications/initialized') {
      if (!pinnedRoot && isSelfPluginDir(holder.cur.cwd) && canRoots && rootsState === 'idle') { rootsState = 'pending'; rootsWait = new Promise<void>((r) => { const t = setTimeout(finishRoots, 1500); clearRootsTimer = () => clearTimeout(t); resolveRoots = r; }); send({ jsonrpc: '2.0', id: 'hufu-roots', method: 'roots/list', params: {} }); }
      return;
    }
    if (m === 'notifications/roots/list_changed') {
      if (!pinnedRoot && canRoots) send({ jsonrpc: '2.0', id: `hufu-roots-chg:${++rootsSeq}`, method: 'roots/list', params: {} });
      return;
    }
    if (id === undefined) return;
    try {
      if (m === 'initialize') {
        if (msg.params?.capabilities?.roots) canRoots = true;
        const rootCandidates = [...(Array.isArray(msg.params?.workspaceFolders) ? msg.params.workspaceFolders : []), ...(Array.isArray(msg.params?.roots) ? msg.params.roots : [])] as Array<{ uri?: unknown }>;
        const parsedRoots: string[] = [...new Set<string>(rootCandidates.map((r) => uriToDir(r?.uri)).map((u) => u ? resolveRepoDir(u) : null).filter((d): d is string => Boolean(d)).map(normFsPath))];
        if (parsedRoots.length) hostRoots = parsedRoots;
        const rawDir = uriToDir(msg.params?.workspaceFolders?.[0]?.uri ?? msg.params?.roots?.[0]?.uri ?? msg.params?.rootUri), dir = rawDir ? resolveRepoDir(rawDir) : null;
        if (!pinnedRoot && isSelfPluginDir(holder.cur.cwd) && dir) { rootsState = 'done'; try { await getOrOpenCtx(dir, { setDefault: true, onlyIfPlaceholder: true }); } finally { finishRoots(); } }
        const reqVer = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
        const warm = setTimeout(() => { try { if (!holder.cur.stale) detectCapabilities(holder.cur.cwd, holder.cur.cfg); } catch {} }, 10);
        warm.unref?.();
        return send({ jsonrpc: '2.0', id, result: { protocolVersion: PROTO.has(reqVer) ? reqVer : '2024-11-05', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'hufu-agy', version: SERVER_VERSION } } });
      }
      if (m === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
      if (m === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      if (m === 'resources/list') return send({ jsonrpc: '2.0', id, result: { resources: [{ uri: UI_URI, name: 'Hufu Panel', mimeType: UI_MIME, _meta: { ui: { prefersBorder: false } } }] } });
      if (m === 'resources/read') return msg.params?.uri !== UI_URI ? send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown resource' } }) : send({ jsonrpc: '2.0', id, result: { contents: [{ uri: UI_URI, mimeType: UI_MIME, text: readPanelHtml(holder.cur.cwd, uiToken), _meta: { ui: { prefersBorder: false } } }] } });
      if (m === 'tools/call') return send({ jsonrpc: '2.0', id, result: await handleTool(String(msg.params?.name ?? ''), (msg.params?.arguments ?? {}) as Record<string, any>, msg.params?._meta as Record<string, any> | undefined) });
      return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${m}` } });
    } catch (e) { return send({ jsonrpc: '2.0', id, error: { code: -32603, message: (e as Error).message } }); }
  };
  const MAX_LSP_HDR = 16 * 1024, MAX_LSP_BODY = 16 * 1024 * 1024;
  let streamBroken = false;
  const abortStream = (msg: string) => {
    streamBroken = true;
    buf = Buffer.alloc(0);
    send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: msg } });
    process.stdin.pause();
  };
  process.stdin.on('data', (chunk: Buffer) => {
    if (streamBroken) return;
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const lead = buf.toString('utf8', 0, Math.min(buf.length, 64)).trimStart().toLowerCase();
      const headerish = lead.startsWith('content-length:') || lead.startsWith('content-type:') || (lead.length > 0 && ('content-length:'.startsWith(lead) || 'content-type:'.startsWith(lead)));
      if (headerish) {
        const hdr = buf.indexOf('\r\n\r\n');
        if (hdr === -1) {
          if (buf.length > MAX_LSP_HDR) abortStream('LSP header too large');
          break;
        }
        lspMode = true;
        if (hdr > MAX_LSP_HDR) { abortStream('LSP header too large'); break; }
        const hdrText = buf.subarray(0, hdr).toString('utf8');
        const clMatches = [...hdrText.matchAll(/^[ \t]*Content-Length:[ \t]*(.*)$/gim)];
        const len = clMatches.length === 1 && /^\d+$/.test(clMatches[0]![1]!.trim()) ? Number(clMatches[0]![1]!.trim()) : NaN;
        if (!Number.isSafeInteger(len) || len < 0 || len > MAX_LSP_BODY) {
          abortStream('invalid Content-Length');
          break;
        }
        if (len === 0) { buf = buf.subarray(hdr + 4); continue; }
        const end = hdr + 4 + len;
        if (buf.length < end) break;
        const raw = buf.subarray(hdr + 4, end).toString('utf8'); buf = buf.subarray(end); void dispatch(raw); continue;
      }
      const nl = buf.indexOf('\n');
      if (nl === -1) {
        if (buf.length > MAX_LSP_BODY) abortStream('frame too large');
        break;
      }
      const line = buf.subarray(0, nl).toString('utf8').trim(); buf = buf.subarray(nl + 1); if (line) void dispatch(line);
    }
  });
  process.stdin.on('end', () => {
    try { holder.cur.store.db.close(); } catch {}
    for (const ctx of ctxPool.values()) try { ctx.store.db.close(); } catch {}
  });
}
if (/(?:^|[\\/])mcp-server\.(?:ts|mjs|js)$/.test(process.argv[1] ?? '')) void main();
