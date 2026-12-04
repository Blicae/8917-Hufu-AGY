import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { redactInlineDiff, redactSecrets, redactTicketForView } from './env.ts';
import { FACTS_FILE, openFailureScope, type BoardFacts } from './hooks-notify.ts';
import type { Ctx, snapshot } from './mcp-snapshot.ts';
import { resolveDbPath, type HufuStore } from './store.ts';
import type { BulletinEntry, GcRecord, TicketRecord, TodayWorkload } from './types.ts';
import { campaignDocPath, isValidCampaignId } from './campaign-store.ts';
import { isInsideReal, normFsPath, resolveWorkspace } from './workspace.ts';

export const oneLine = (s: string, n = 120) => [...s.replace(/\s+/g, ' ').trim()].slice(0, n).join('');

export function computeTodayWorkload(store: HufuStore, tickets: TicketRecord[]): TodayWorkload {
  const now = new Date(), midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = midnight.toISOString(), end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toISOString();
  const merged_tickets = tickets.filter((t) => t.state === 'merged' && t.updated_at >= start && t.updated_at < end).length;
  const usage = store.db.prepare(`SELECT COUNT(*) AS dispatches, COALESCE(SUM(input_tokens), 0) AS input_tokens,
    COALESCE(SUM(output_tokens), 0) AS output_tokens FROM dispatches
    WHERE (created_at >= ? AND created_at < ?) OR (finished_at >= ? AND finished_at < ?)`).get(start, end, start, end) as Omit<TodayWorkload, 'merged_tickets'>;
  return { merged_tickets, ...usage };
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
export const NOISE_LIST = ['alive', 'claim_worktree', 'claim_merge', 'upsert', 'review_bound', 'reconcile_alive', 'route'];
export const REASON_CN: Record<string, string> = {
  clean_commit: '工作树未提交干净或未产生新提交', worktree_busy: '工作树忙', branch_busy: '目标分支正在合入其他票',
  review_evidence: '等待异族审查完整凭证', no_cross_family_reviewer: '缺少非作者家族审查器', ci: '等待 CI 门禁通过',
  merge_base: '目标分支已前进，需先同步基准', mr_state: '合并请求尚未处于打开状态', done: '工作树已清理', boot_reconcile: '启动对账重排清理',
};
const EV_LABEL: Record<string, string> = {
  impl_done: '编码完成', ready: '待合入', merged: '已合入', start_fail: '执行受阻', cancel_uncertain: '停止待确认',
  quota_freeze: '限流冷却', ask: '待拍板', decide_card: '已解卡', dep_unlocked: '依赖解锁', base_synced: '基线已同步',
  base_sync_skip: '基线同步跳过', dep_wait: '等待前置', append: '追加需求', stop: '已停止', fuse: '预算熔断',
  review_error: '复核异常', review_void: '复核作废', gate_reject: '门禁驳回', clean_commit_nudge: '自动补提交提醒',
  retry_impl: '重试补提交', self_review: '缺异族审查', auto_merge_skip: '暂缓合入', auto_gc_skip: '暂缓清理',
  reconcile_merge: '合入对账', reconcile_indirect_merge: '已间接合入', reconcile_manual: '手动核销', manual_close: '人工收口', gc_self_healed: '清理自愈',
};
const cleanSum = (raw: string): string => raw.replace(/\b[0-9a-f]{40}\b/gi, '').replace(/[`*_]+/g, '')
  .replace(/Reached the maximum number of turns/gi, '已达最大轮次上限').replace(/worker timeout/gi, '执行超时，等待确认').replace(/\s+/g, ' ').trim();
const evLabel = (ev: string, sum: string): string => ev === 'review_verdict'
  ? (sum.endsWith(':pass') ? '复核通过' : sum.endsWith(':fail') ? '复核打回' : '复核提问')
  : ev === 'gc' ? (sum === 'done' ? '已清理' : '清理提醒') : (EV_LABEL[ev] ?? ev);
function payloadField(payload: string, key: string): string {
  try { const v = (JSON.parse(payload) as Record<string, unknown>)[key]; return typeof v === 'string' ? v : ''; } catch { return ''; }
}
function actorFlow(event: string, summary: string, executor?: string, target?: string): [string, string] {
  if (event === 'impl_done') return [executor || '编码员', '校验与盲审'];
  if (event === 'review_verdict') return [executor || '盲审官', summary.endsWith(':ask') ? '指挥官' : summary.endsWith(':pass') ? '合入门禁' : '编码返工'];
  if (event === 'ask') return [executor || '执行器', '指挥官'];
  if (event === 'decide_card') return ['指挥官', '虎符引擎'];
  return event === 'merged' || event.startsWith('reconcile_') ? ['虎符引擎', target || 'main'] : ['虎符引擎', '工作流'];
}
function configuredExecIds(c: Ctx): Set<string> {
  const ids = new Set<string>([...c.cfg.runner.coding_executors, ...c.engine.reviewPool, ...Object.keys(c.cfg.runner.executors ?? {})]);
  for (const host of Object.values(c.cfg.runner.ssh_hosts ?? {})) for (const id of Object.keys(host.executors ?? {})) ids.add(id);
  return ids;
}
/** `code` is the raw audit `event_type`: the only bulletin field STATE.md and hooks may repeat. */
export type BulletinRow = BulletinEntry & { code: string };
export function bulletinOf(c: Ctx, tickets: TicketRecord[], implMap?: ReadonlyMap<string, { executor: string }>, knownExecSet?: ReadonlySet<string>): BulletinRow[] {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const knownExec = knownExecSet ?? configuredExecIds(c);
  const latestImpl = implMap
    ? new Map([...implMap.entries()].map(([id, r]) => [id, r.executor]))
    : new Map((c.store.db.prepare(`SELECT ticket_id, executor FROM dispatches WHERE role='impl' AND rowid IN (SELECT MAX(rowid) FROM dispatches WHERE role='impl' GROUP BY ticket_id)`).all() as Array<{ ticket_id: string; executor: string }>).map((r) => [r.ticket_id, r.executor]));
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
    const famOk = t?.author_family && knownExec.has(t.author_family) ? t.author_family : '';
    const executor = d?.executor || (d ? famOk : (latestImpl.get(a.ticket_id) || famOk));
    const [actor_from, actor_to] = actorFlow(a.event_type, a.summary, d?.executor, t?.target_branch);
    return { seq: a.seq, code: a.event_type, ts: a.created_at, ticket_id: a.ticket_id, title: t?.title || a.ticket_id, label, host: d?.host || t?.host || '', executor, model_version: d?.model_version ?? null, thinking: d?.thinking ?? null, dispatch_id: a.dispatch_id ?? null, role: d?.role ?? null, duration_ms: d?.duration_ms ?? null, input_tokens: d?.input_tokens ?? null, output_tokens: d?.output_tokens ?? null, cache_read_tokens: d?.cache_read_tokens ?? null, wave: t?.wave ?? null, mr_iid: t?.mr_iid ?? null, stream_id: t?.stream_id ?? null, actor_from: redactViewText(actor_from), actor_to: redactViewText(actor_to), level: bLevel(a.event_type, a.summary), text, ...(detail !== text ? { detail } : {}) };
  });
}

const clipBytes = (s: string, max: number): string => {
  const cap = Math.min(max, 2048), b = Buffer.from(s, 'utf8'); if (b.length <= cap) return s;
  let end = cap; while (end > 0 && (b[end]! & 0xc0) === 0x80) end--; return b.subarray(0, end).toString('utf8');
};

function refuseOutside(c: Ctx, p: string, allowMissing = false): void {
  let st: fs.Stats;
  try { st = fs.lstatSync(p); } catch (e) { if (allowMissing && (e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
  if (st.isSymbolicLink()) throw new Error(`refusing symlink: ${p}`);
  if (!isInsideReal(c.cwd, p)) throw new Error(`refusing path outside workspace: ${p}`);
}
/** Human-attention events only: routine progress (impl/review/merge/sync/GC reminders) never reaches STATE.md. */
const STATE_EVENTS = new Set(['fuse', 'start_fail', 'verify_failed', 'review_error', 'review_void', 'stop', 'manual_close', 'cancel_uncertain']);
/** Bulletin lines stay `<event code> <ticket id>`: no worker prose, no repeated line. */
function stateBulletin(rows: BulletinRow[], isOpen: (id: string) => boolean = () => true): string[] {
  const out: string[] = [];
  for (const row of rows.slice(-12)) {
    if (!STATE_EVENTS.has(row.code) || !isOpen(row.ticket_id)) continue;
    const line = oneLine(`- ${row.code} ${row.ticket_id}`, 80);
    if (!out.includes(line)) out.push(line);
    if (out.length >= 4) break;
  }
  return out;
}
/** Same-kind GC blockers fold into one ticket-id line: no worktree paths, no per-item repetition. */
function foldGcLines(items: GcRecord[]): string[] {
  const byState = new Map<string, GcRecord[]>();
  for (const g of items) byState.set(g.state, [...(byState.get(g.state) ?? []), g]);
  return [...byState].map(([state, list]) => {
    const reasons = [...new Set(list.map((g) => g.reason || '').filter(Boolean))];
    return oneLine(`- [GC ${state}] ${list.map((g) => g.ticket_id).join(', ')}${reasons.length === 1 ? `（${REASON_CN[reasons[0]!] ?? reasons[0]}）` : ''}`, 120);
  });
}
/** The document below stays folded; these are the same snapshot's signals complete, filed beside it for the hook cursor.
 *  Failures and fuse rows count only for the campaign's open tickets: a merged ticket's old breaker record is history. */
type Snap = ReturnType<typeof snapshot>;
/** 活跃战役（快照缺该字段时为空，兼容旧夹具）；多于一场即进入多战役隔离模式。 */
const activeCampaignsOf = (s: Snap) => (Array.isArray(s.campaigns) ? s.campaigns.filter((x) => x.status === 'active') : []);
const campaignRostersOf = (s: Snap): Map<string, Set<string> | null> => new Map(activeCampaignsOf(s).map((x) => [x.id, Array.isArray(x.plan?.ticket_ids) && x.plan.ticket_ids.length ? new Set(x.plan.ticket_ids.map(String)) : null]));
/**
 * 多活跃战役的统一作用域，正文与完整信号共用同一套过滤：只认活跃战役——
 * 波次键按战役隔离（已归档战役的波次不进 signals），失败/熔断只算活跃战役的账，名单外的孤儿票不算该战役的账。
 * 单活跃战役保持旧口径。
 */
function campaignScopeView(s: Snap): { multi: boolean; actives: ReturnType<typeof activeCampaignsOf>; isOpen: (id: string) => boolean; waves: BoardFacts['waves'] } {
  const actives = activeCampaignsOf(s), multi = actives.length > 1;
  const base = openFailureScope(s.tracks, s.plan, multi ? campaignRostersOf(s) : undefined);
  const ownerOf = new Map<string, string>();
  for (const t of s.tracks) { ownerOf.set(t.active_id, t.campaign_id ?? ''); for (const h of t.history ?? []) ownerOf.set(h.id, t.campaign_id ?? ''); }
  const activeIds = new Set(actives.map((x) => x.id));
  return {
    multi, actives,
    isOpen: multi ? (id) => activeIds.has(ownerOf.get(id) ?? '') && base(id) : base,
    waves: multi
      ? (Array.isArray(s.campaign_waves) ? s.campaign_waves : []).filter((w) => activeIds.has(w.campaign_id)).map((w): BoardFacts['waves'][number] => [w.wave, w.merged, w.total, w.campaign_id])
      : s.waves.map((w): BoardFacts['waves'][number] => [w.wave, w.merged, w.total]),
  };
}
const boardFacts = (s: Snap, v: number, isOpen: (id: string) => boolean, waves: BoardFacts['waves']): BoardFacts => ({
  v, cards: s.cards.map((x) => x.id), failed: s.tracks.filter((x) => x.state === 'failed' && isOpen(x.active_id)).map((x) => x.active_id),
  fuse: [...new Set((s.bulletin ?? []).filter((r) => r.code === 'fuse' && isOpen(r.ticket_id)).map((r) => r.ticket_id))],
  waves,
});
export function writeStateDocument(c: Ctx, readSnapshot: typeof snapshot): void {
  const tmps: string[] = [];
  try {
    const s = readSnapshot(c), dir = path.join(c.cwd, '.hufu'), target = path.join(dir, 'STATE.md');
    if (s.tracks.length === 0 && s.cards.length === 0 && s.gc_queue.length === 0 && !s.plan && !s.release && !fs.existsSync(target)) return;
    const rawCid = (s.plan as { campaign_id?: unknown } | null)?.campaign_id;
    const cid = typeof rawCid === 'string' && /^[A-Za-z0-9._-]{1,48}$/.test(rawCid.trim()) ? rawCid.trim() : '';
    const gcBlocked = s.gc_queue.filter((g) => g.state !== 'ready');
    const sum = `- 待拍板: ${s.cards.length} | 待合入: ${s.ready.length} | 在飞: ${s.flying.length} | 待清理: ${s.gc_queue.length}${gcBlocked.length ? ` | 待清理阻塞: ${gcBlocked.length}` : ''}`;
    const goal = s.plan?.goal, ms = s.plan?.milestone, binding = s.plan?.tracker_binding;
    const trMerged = s.tracks.filter((x) => x.state === 'merged').length, trReady = s.tracks.filter((x) => x.state === 'ready_to_merge').length;
    const trHold = s.tracks.filter((x) => x.state === 'waiting_human' || x.state === 'cancel_uncertain').length;
    const trActive = s.tracks.filter((x) => !['merged', 'ready_to_merge', 'waiting_human', 'cancel_uncertain', 'failed', 'stopped'].includes(x.state)).length;
    const wStr = s.waves.map((w) => `W${w.wave}:${w.merged}/${w.total}`).join(' ');
    const { multi, actives, isOpen, waves: factWaves } = campaignScopeView(s);
    const campaignLines = multi ? actives.map((x) => {
      const waves = (Array.isArray(s.campaign_waves) ? s.campaign_waves : []).filter((w) => w.campaign_id === x.id).map((w) => `W${w.wave}:${w.merged}/${w.total}`).join(' ');
      return oneLine(`- 战役 ${x.id}: 票 ${x.total}（已合 ${x.merged} · 在飞 ${x.active}）${waves ? `| 波次: ${waves}` : ''}`, 160);
    }) : [];
    const headExtra = [
      goal ? oneLine(`- 目标: ${goal}${ms ? ` · ${ms}` : ''}`, 120) : '',
      binding ? oneLine(`- 远端绑定: ${[binding.mode, [binding.kind, binding.project].filter(Boolean).join(':'), binding.milestone].filter(Boolean).join(' · ')}`, 120) : '',
      !multi && s.tracks.length ? oneLine(`- 方向: ${s.tracks.length}（已合 ${trMerged} · 待合 ${trReady} · 推进 ${trActive} · 待裁 ${trHold}）${wStr ? `| 波次: ${wStr}` : ''}`, 120) : '',
      ...campaignLines,
      s.guard.prior_debt > 0 ? oneLine(`- 前轮欠账: ${s.guard.prior_debt} 项未收口（${s.guard.prior_debt_ids.slice(0, 4).join(', ')}）`, 120) : '',
      s.runbook_stats && (s.runbook_stats.auto_hits > 0 || s.runbook_stats.pending_candidates > 0) ? oneLine(`- ${s.terms.runbook}: 自动免打断 ${s.runbook_stats.auto_hits} 次 | 待沉淀候选 ${s.runbook_stats.pending_candidates} 条`, 120) : '',
    ].filter(Boolean);
    const activeTracks = s.tracks.filter((x) => !['merged', 'ready_to_merge', 'failed', 'stopped'].includes(x.state));
    // Priority order matters: the byte-budget loop below drops from the tail (GC first, cards last).
    const mid = [...s.cards.slice(0, 4).map((x) => oneLine(`- [CARD ${x.kind}] ${x.ticket_id} (${x.id}): ${x.title}`, 120)), ...s.ready.slice(0, 4).map((r) => oneLine(`- [READY] ${r.id} (${String(r.reviewed_sha ?? '').slice(0, 8)}) ${r.title}`, 120)), ...s.tracks.filter((x) => x.state === 'failed' && isOpen(x.active_id)).slice(0, 3).map((f) => oneLine(`- [${f.state}] ${f.active_id} (${f.attempts}轮) ${f.title}`, 120)), ...activeTracks.slice(0, 6).map((f) => oneLine(`- [${f.state}] ${f.active_id} (${f.attempts}轮) ${f.title}`, 120)), ...foldGcLines(gcBlocked)];
    // The folded bulletin shows the same open tickets as the facts, so the document fallback never revives a finished ticket's fuse row.
    const tail = ['## Latest Bulletin', ...stateBulletin(s.bulletin ?? [], isOpen)];
    const header = cid ? `<!-- hufu:v=${c.stateVersion} campaign=${cid} -->` : `<!-- hufu:v=${c.stateVersion} -->`;
    const pack = () => [header, '# Hufu Live State', sum, ...headExtra, ...mid, ...tail].slice(0, 60);
    let lines = pack();
    while (mid.length && Buffer.byteLength(lines.join('\n') + '\n', 'utf8') > Math.min(c.maxBytes, 2048)) { mid.pop(); lines = pack(); }
    const content = clipBytes(redactSecrets(lines.join('\n') + '\n').text, c.maxBytes);
    fs.mkdirSync(dir, { recursive: true }); refuseOutside(c, dir); refuseOutside(c, target, true);
    c.stateVersion = Math.max(c.stateVersion, Number(c.store.getMetaJson<number>('state_version') ?? 0) || 0) + 1;
    c.store.setMetaJson('state_version', c.stateVersion);
    const stamped = content.replace(/hufu:v=\d+/, `hufu:v=${c.stateVersion}`);
    const writeAtomicSafe = (dest: string, data: string) => {
      const tmp = `${dest}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
      const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      tmps.push(tmp);
      try { fs.writeFileSync(fd, data, 'utf8'); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, dest);
    };
    // Facts first: a hook landing between the two writes then meets facts for the newer document, never the reverse.
    const factsTarget = path.join(dir, FACTS_FILE);
    refuseOutside(c, factsTarget, true);
    writeAtomicSafe(factsTarget, `${JSON.stringify(boardFacts(s, c.stateVersion, isOpen, factWaves))}\n`);
    writeAtomicSafe(target, stamped);
    if (cid) {
      const cDir = path.join(dir, 'states'), cTarget = path.join(cDir, `${cid}.md`);
      fs.mkdirSync(cDir, { recursive: true }); refuseOutside(c, cDir); refuseOutside(c, cTarget, true);
      writeAtomicSafe(cTarget, stamped);
    }
  } catch (e) { process.stderr.write(`[hufu] STATE.md write err: ${(e as Error).message}\n`); }
  finally { for (const tmp of tmps) { try { fs.rmSync(tmp, { force: true }); } catch {} } }
}

const PREVIEW_MAX = 16384, PREVIEW_OWNER = /^[0-9a-f]{6,24}$/i, PLAN_REL_RE = /^\.hufu\/plans\/([A-Za-z0-9._-]{1,48})\.md$/;
/** 计划书预览闸门：战役必须登记在 campaigns 表，且 doc_path 正是主工作树受控落点——空 doc_path 不算登记。 */
export type PlanDocGate = { mainRoot: string; registered: (campaignId: string) => boolean };
export function planDocGateOf(db: { prepare(sql: string): { get(...args: unknown[]): unknown } }, mainRoot: string): PlanDocGate {
  return {
    mainRoot,
    registered: (id) => {
      try {
        const row = db.prepare(`SELECT doc_path FROM campaigns WHERE id=?`).get(id) as { doc_path?: unknown } | undefined;
        const controlled = campaignDocPath(mainRoot, id);
        if (!row || !controlled) return false;
        const doc = typeof row.doc_path === 'string' ? row.doc_path.trim() : '';
        return Boolean(doc) && normFsPath(doc) === normFsPath(controlled);
      } catch { return false; }
    },
  };
}
/**
 * 面板真实入口（`readDocPreview(cwd, rel)` 两参形态）自带的登记闸门：按 openCtx 同一口径解析工作区库，
 * 只读打开、绝不构造会写库迁表的 store；库缺失、无 campaigns 表或战役未登记一律当作未登记。
 */
function workspacePlanDocRegistered(root: string, id: string): boolean {
  let db: { close(): void } | undefined;
  try {
    const file = resolveDbPath(process.env.HUFU_DB_PATH, root);
    if (!fs.existsSync(file)) return false;
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const handle = new DatabaseSync(file, { readOnly: true, timeout: 200 });
    db = handle;
    return planDocGateOf(handle, root).registered(id);
  } catch { return false; }
  finally { try { db?.close(); } catch {} }
}
export function docPreviewRel(doc: unknown, ownerRaw: unknown): string {
  if (doc === 'state') {
    if (ownerRaw !== undefined && ownerRaw !== null && String(ownerRaw).trim() !== '') throw new Error('invalid_owner');
    return '.hufu/STATE.md';
  }
  if (doc === 'plan') {
    const id = typeof ownerRaw === 'string' ? ownerRaw.trim() : '';
    if (!id) throw new Error('invalid_owner');
    if (id.includes('..') || /[\\/]/.test(id)) throw new Error('unsafe_path');
    if (!isValidCampaignId(id)) throw new Error('invalid_owner');
    return `.hufu/plans/${id}.md`;
  }
  if (doc !== 'handoff') throw new Error('invalid_doc');
  if (typeof ownerRaw === 'string' && ownerRaw.trim()) {
    const owner = ownerRaw.trim();
    if (!PREVIEW_OWNER.test(owner)) throw new Error('invalid_owner');
    return `.hufu/handoffs/${owner.toLowerCase()}.md`;
  }
  return '.hufu/HANDOFF.md';
}
export function readDocPreview(root: string, rel: string, planGate?: PlanDocGate): { text: string; rel: string; truncated: boolean; bytes: number } {
  const planId = PLAN_REL_RE.exec(rel)?.[1];
  if (planId) {
    // 未登记的战役一律当作缺失，绝不回落主活跃战役的计划书；linked worktree 也必须落到实际主工作树校验并读取。
    const ws = resolveWorkspace(root);
    const mainRoot = planGate?.mainRoot ?? ws.gitMainRoot ?? ws.worktreeRoot;
    if (!(planGate ? planGate.registered(planId) : workspacePlanDocRegistered(mainRoot, planId))) throw new Error('missing_doc');
    const controlled = campaignDocPath(mainRoot, planId);
    if (!controlled || normFsPath(controlled) !== normFsPath(path.resolve(mainRoot, ...rel.split('/')))) throw new Error('unsafe_path');
    return readSafePreview(mainRoot, rel);
  }
  return readSafePreview(root, rel);
}
function readSafePreview(root: string, rel: string): { text: string; rel: string; truncated: boolean; bytes: number } {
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

export const redactViewText = (v: string): string => redactSecrets(redactInlineDiff(v)).text;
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
    const walk = (v: unknown): unknown => typeof v === 'string' ? redactViewText(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, walk(val)])) : v;
    return JSON.stringify(walk(JSON.parse(raw)));
  } catch { return redactViewText(raw); }
};
export const redactEvents = (rows: ReturnType<HufuStore['why']>) => rows.map((e) => ({ ...e, summary: redactViewText(e.summary), payload_json: redactJsonText(e.payload_json) }));

const WHY_LABEL: Record<string, string> = {
  upsert: '提交', dep_wait: '等待依赖', dep_unlocked: '依赖已满足', base_synced: '基线已同步', base_sync_skip: '基线同步跳过', impl_done: '编码完成', review_bound: '进入审查',
  review_verdict: '审查结论', review_void: '审查作废', review_group_wait: '等待同组编码', ready: '待合并', scope_violation: '越界', verify_failed: '校验失败', quota_freeze: '额度冻结',
  start_fail: '启动失败', append: '追加需求', gate_reject: '门禁拒绝', clean_commit_nudge: '补提交提醒', retry_impl: '重试编码', reconcile_merge: '已核销合入', reconcile_indirect_merge: '间接合入',
  manual_close: '手动收口', decide_card: '卡片裁决', retry_in_place: '原地重试', stop: '停止',
};
export function formatWhy(events: Array<{ event_type?: string; summary?: string; created_at?: string }>, ticket?: { id?: string; state?: string; title?: string } | null): string {
  const clip = (v: unknown, n: number) => oneLine(redactViewText(typeof v === 'string' ? v : ''), n);
  const id = clip(ticket?.id, 80), state = clip(ticket?.state, 40), title = clip(ticket?.title, 60);
  const head = [id, state ? `[${state}]` : '', title ? `「${title}」` : ''].filter(Boolean).join(' '), recent = events.slice(-10);
  if (!recent.length) return head ? `${head}：尚无审计事件` : '尚无审计事件';
  const bits = recent.map((e) => {
    const type = clip(e.event_type, 40) || 'event', label = WHY_LABEL[type] ?? type;
    const when = typeof e.created_at === 'string' ? (e.created_at.match(/T(\d{2}:\d{2}:\d{2})/)?.[1] ?? '') : '';
    const sum = clip(e.summary, 72), body = sum && sum !== type ? `${label}(${type}): ${sum}` : `${label}(${type})`;
    return when ? `${when} ${body}` : body;
  });
  const text = `${head ? `${head}\n` : ''}${bits.join(' → ')}${events.length > recent.length ? `（仅最近 ${recent.length} 条）` : ''}`;
  const chars = [...text];
  return chars.length <= 800 ? text : `${chars.slice(0, 799).join('')}…`;
}

function boardTicketDetails(s: ReturnType<typeof snapshot>, rawWave: unknown): string {
  const current = s.waves.find((w) => w.total > w.merged + (w.stopped ?? 0))?.wave ?? s.waves.at(-1)?.wave;
  const wave = typeof rawWave === 'number' && Number.isInteger(rawWave) && rawWave > 0 ? rawWave : current;
  if (!wave) return '';
  const rows = s.tracks.filter((track) => track.wave === wave), groups = [
    ['待拍板', new Set(['waiting_human', 'cancel_uncertain'])], ['待合入', new Set(['ready_to_merge'])],
    ['执行中', new Set(['launching', 'running', 'reviewing', 'merging'])], ['排队中', new Set(['queued'])],
  ] as const;
  const lines = groups.flatMap(([label, states]) => {
    const tickets = rows.filter((track) => states.has(track.state)).slice(0, 20);
    if (!tickets.length) return [];
    return [`${label}（W${wave}）`, ...tickets.map((track) => {
      const live = s.flying.find((ticket) => ticket.id === track.active_id), exec = track.executor ? ` · ${track.executor}` : '';
      const host = live?.host ? `@${live.host}` : '', elapsed = typeof live?.elapsed_s === 'number' ? ` · ${Math.max(0, Math.floor(live.elapsed_s))}s` : '';
      return oneLine(`- ${track.active_id} · ${track.title}${exec}${host}${elapsed}`, 180);
    })];
  });
  return lines.join('\n');
}

export function boardPresentation(c: Ctx, args: Record<string, any>, s: ReturnType<typeof snapshot>) {
  const trMerged = s.tracks.filter((x) => x.state === 'merged').length;
  const trReady = s.tracks.filter((x) => x.state === 'ready_to_merge').length;
  const trHold = s.tracks.filter((x) => x.state === 'waiting_human' || x.state === 'cancel_uncertain').length;
  const trActive = s.tracks.filter((x) => !['merged', 'ready_to_merge', 'waiting_human', 'cancel_uncertain', 'failed', 'stopped'].includes(x.state)).length;
  const goal = (s.plan as { goal?: string } | null)?.goal;
  const cfgSrc = s.config_meta?.sources?.length ? s.config_meta.sources.join('+') : 'default';
  const runnerLabel = c.cfg.runner.command === 'builtin' ? 'builtin' : path.basename(c.cfg.runner.command);
  const safeCfgMeta = s.config_meta ? { sources: s.config_meta.sources, active_profile: s.config_meta.active_profile ?? null, ignored_untrusted: s.config_meta.ignored_untrusted } : undefined;
  const convTag = s.guard?.active_conv ? ` · 会话=${s.guard.active_conv.slice(0, 8)}` : '';
  const apNote = s.autopilot?.active ? ` · 无人值守=运行中(已合${s.autopilot.merged_count}/${s.autopilot.ticket_ids.length})` : '';
  const brief = [
    `【虎符 · 态势】${s.repo}${s.target_branch ? ` (${s.target_branch})` : ''}${convTag}${apNote}`,
    goal ? `目标=${oneLine(goal, 80)}` : '',
    `配置=${cfgSrc} · runner=${runnerLabel}(${c.targetHost})`,
    `方向=${s.tracks.length}(已合${trMerged}/待合${trReady}/推进${trActive}/待裁${trHold}), 待拍板=${s.cards.length}, 待清理=${s.gc_queue.length}`,
    s.waves.length ? `波次=${s.waves.map((w) => { const eff = Math.max(0, w.total - (w.stopped ?? 0)); return eff === 0 ? `W${w.wave}:无有效项` : `W${w.wave}:${w.merged}/${eff}`; }).join(' ')}` : '',
    s.cards.length ? `待处理卡=${s.cards.slice(0, 5).map((x) => `${x.id}(${x.ticket_id}:${x.kind})`).join('; ')}` : '',
  ].filter(Boolean).join('\n');
  const { bulletin_total: _bulletinTotal, bulletin_today: _bulletinToday, scorecard_by_host: _scorecardByHost, ...boardSnap } = s;
  const body = args.compact === true ? { workspace_id: s.workspace_id, state_version: s.state_version, repo: s.repo, target_branch: s.target_branch, ...(safeCfgMeta ? { config_meta: safeCfgMeta } : {}), detected_tracker: s.detected_tracker, today_workload: s.today_workload, plan: s.plan, autopilot: s.autopilot, runbook_stats: s.runbook_stats, release: s.release, waves: s.waves, streams: s.streams, tracks: s.tracks, cards: s.cards, ready: s.ready, flying: s.flying, gc_queue: s.gc_queue, guard: s.guard, auto_merge: s.auto_merge, gc_auto_delete: s.gc_auto_delete } : boardSnap;
  const stats = s.runbook_stats, growth = stats && (stats.auto_hits > 0 || stats.pending_candidates > 0) ? `${s.terms.runbook}：累计自动免打断 ${stats.auto_hits} 次 · 待沉淀候选 ${stats.pending_candidates} 条` : '';
  const details = args.compact === true ? '' : boardTicketDetails(s, args.wave);
  return okRes(body, [brief, growth, details].filter(Boolean).join('\n'));
}
