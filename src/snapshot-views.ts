/** 本票只产出快照字段；`src/ui/views.ts` 归下游 T15-W4-UI，`scripts/doctor.ts` 归下游 T15-W4-ONBOARD，消费侧不在此改。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capsuleDraftsDir, capsuleTitle, listCapsuleSummaries, readCapsule } from './capsules.ts';
import { capsulesRoot } from './capsules-crypto.ts';
import { detectMcpDrift, type McpDriftInfo } from './mcp-drift.ts';
import { oneLine, readDocPreview, redactViewText } from './mcp-bulletin.ts';
import { localDayKey, localDayStartMs, tzOff } from './scorecard.ts';
import { isStreamId, type AutopilotState, type AutopilotTraceItem, type CampaignPlan, type CapabilityItem, type HufuConfig, type ModelScoreDay, type RunbookCandidateView, type RunbookHitView, type RunbookRuleView, type RunbookStatsView, type StreamSummary, type TicketRecord, type TicketState } from './types.ts';
import { readRunbookRules } from './runbook.ts';
import type { Ctx } from './mcp-snapshot.ts';

/** 只读面板的派生视图：计划归属、战线进度、胶囊摘要、漂移与当日事件数。全部纯读，不触发任何外部调用。 */

const DONE_STATES = new Set<TicketState>(['merged', 'stopped', 'failed']);
export const emptyCounts = () => ({ total: 0, merged: 0, ready: 0, active: 0, attention: 0, failed: 0 });
type Counts = ReturnType<typeof emptyCounts> & { stopped?: number };
export function countTicket(counts: Counts, state: TicketState): void {
  counts.total += 1;
  if (state === 'merged') counts.merged += 1;
  else if (state === 'ready_to_merge') counts.ready += 1;
  else if (state === 'waiting_human' || state === 'cancel_uncertain') counts.attention += 1;
  else if (state === 'failed') counts.failed += 1;
  else if (state === 'stopped') counts.stopped = (counts.stopped ?? 0) + 1;
  else counts.active += 1;
}

export type PlanScopeBasis = 'ticket_ids' | 'streams' | 'all';
export type PlanScope = { scoped: boolean; basis: PlanScopeBasis; member_ids: string[] };
/**
 * 当前计划的成员归属：`ticket_ids` 非空时以名单为准（旧计划同名战线的票不会被带入）；
 * 旧计划缺名单时不猜测归属、不隔离（`basis: 'streams'` 仅标出计划声明过战线），无计划为 `all`。
 */
export function resolvePlanScope(plan: CampaignPlan | null, tickets: readonly TicketRecord[]): PlanScope {
  const ids = Array.isArray(plan?.ticket_ids) ? plan.ticket_ids.map((s) => String(s ?? '').trim()).filter(Boolean) : [];
  if (ids.length) return { scoped: true, basis: 'ticket_ids', member_ids: [...new Set(ids)] };
  if (plan && Array.isArray(plan.streams) && plan.streams.some((s) => isStreamId(s?.id))) return { scoped: false, basis: 'streams', member_ids: [] };
  return { scoped: false, basis: 'all', member_ids: [] };
}
export const planMembers = (scope: PlanScope, tickets: readonly TicketRecord[]): TicketRecord[] => (scope.scoped ? tickets.filter((t) => memberSet(scope).has(t.id)) : [...tickets]);

export type CampaignWave = { campaign_id: string; wave: number; merged: number; total: number };
/** 按 (campaign_id, wave) 聚合全量票：历史与在途票都进分母，不受 `done.slice(0, 200)` 显示截断影响。 */
export function campaignWaves(tickets: readonly TicketRecord[]): CampaignWave[] {
  const out = new Map<string, CampaignWave>();
  for (const t of tickets) {
    const campaign_id = t.campaign_id ?? '';
    if (!campaign_id) continue;
    const wave = t.wave ?? 1, key = `${campaign_id}\u0000${wave}`, cur = out.get(key) ?? { campaign_id, wave, merged: 0, total: 0 };
    cur.total += 1;
    if (t.state === 'merged') cur.merged += 1;
    out.set(key, cur);
  }
  return [...out.values()].sort((a, b) => a.campaign_id.localeCompare(b.campaign_id) || a.wave - b.wave);
}

export type StateCounts = Partial<Record<TicketState, number>>;
export type PlanProgress = Counts & { stopped: number; basis: PlanScopeBasis; scoped: boolean; finished: number; pct: number; by_state: StateCounts };
const memberSet = (scope: PlanScope): Set<string> => new Set(scope.member_ids);
/** 计划分母：按成员票全量统计（不经过 `done.slice(0, 200)` 截断），历史旧战役不进分母。 */
export function planProgress(plan: CampaignPlan | null, tickets: readonly TicketRecord[]): PlanProgress | null {
  if (!plan) return null;
  const scope = resolvePlanScope(plan, tickets), counts: Counts = emptyCounts(), by_state: StateCounts = {};
  for (const t of planMembers(scope, tickets)) { countTicket(counts, t.state); by_state[t.state] = (by_state[t.state] ?? 0) + 1; }
  const stopped = counts.stopped ?? 0, finished = counts.merged + stopped + counts.failed;
  return { ...counts, stopped, basis: scope.basis, scoped: scope.scoped, finished, pct: counts.total ? Math.round((100 * finished) / counts.total) : 0, by_state };
}

export type StreamView = StreamSummary & { waves: number[]; by_state: StateCounts };
/** 战线进度：声明顺序保留，`waves` 为该战线出现过的波次（去重升序）。 */
export function summarizeStreams(plan: CampaignPlan | null, tickets: readonly TicketRecord[]): StreamView[] {
  const streams = new Map<string, StreamView>();
  for (const spec of Array.isArray(plan?.streams) ? plan.streams : []) {
    if (!isStreamId(spec?.id) || typeof spec.label !== 'string' || streams.has(spec.id)) continue;
    const summary = typeof spec.summary === 'string' ? { summary: spec.summary } : {};
    streams.set(spec.id, { id: spec.id, label: spec.label, ...summary, ...emptyCounts(), waves: [], by_state: {} });
  }
  for (const t of tickets) {
    const id = t.stream_id;
    if (!id) continue;
    const counts = streams.get(id) ?? { id, label: id, ...emptyCounts(), waves: [], by_state: {} };
    countTicket(counts, t.state);
    counts.by_state[t.state] = (counts.by_state[t.state] ?? 0) + 1;
    const wave = t.wave ?? 1;
    if (!counts.waves.includes(wave)) counts.waves.push(wave);
    streams.set(id, counts);
  }
  for (const s of streams.values()) s.waves.sort((a, b) => a - b);
  return [...streams.values()];
}

export type CapsuleDigest = {
  capsule_id: string; title: string; scope: 'worker' | 'orchestrator'; stack_bucket: string | null;
  status: 'active' | 'draft' | 'stale' | 'tripped'; mode: 'advisory' | 'enforce'; gate_kind: string | null;
  summary: string; verified_saves: number; false_alarms: number; bytes: number; updated_at: string;
};
const jsonStamps = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => { const st = fs.statSync(path.join(dir, f)); return `${f}:${st.mtimeMs}:${st.size}`; });
  } catch { return []; }
};
/** 只读摘录规范残页库：活跃、草稿、Stale 与熔断页均过结构校验并透传实时状态；缓存键含逐文件 mtime/大小，结局账本改写残页后立即失效。 */
export function capsuleDigests(c: Ctx): CapsuleDigest[] {
  try {
    const root = capsulesRoot(), dirs = [root, capsuleDraftsDir(root)];
    const key = dirs.map((dir) => jsonStamps(dir).join('|')).join('\n');
    if (c.capsuleCache?.key === key) return c.capsuleCache.value;
    const out: CapsuleDigest[] = [];
    for (const row of listCapsuleSummaries(root)) {
      try {
        const capsule = readCapsule(row.file);
        if (!capsule) continue;
        const fst = fs.statSync(row.file);
        if (!fst.isFile() || fst.size > 65_536) continue;
        out.push({
          capsule_id: oneLine(capsule.capsule_id, 80), title: redactViewText(oneLine(capsuleTitle(capsule), 80)), scope: capsule.scope,
          stack_bucket: oneLine(capsule.stack_bucket, 40), status: row.status, mode: capsule.guardrail?.mode ?? 'advisory', gate_kind: capsule.guardrail?.phase ?? null,
          summary: redactViewText(oneLine(capsule.patch.coder_hint || capsule.patch.reviewer_rule, 200)), verified_saves: capsule.fitness.verified_saves, false_alarms: capsule.fitness.false_alarms,
          bytes: fst.size, updated_at: fst.mtime.toISOString(),
        });
      } catch { /* 一个坏胶囊不拖累其余。 */ }
    }
    c.capsuleCache = { key, value: out.sort((x, y) => y.updated_at.localeCompare(x.updated_at)).slice(0, 50) };
    return c.capsuleCache.value;
  } catch { return []; }
}

/** 插件磁盘版本与入口脚本 mtime 是否偏离当前内存进程；供面板与 `doctor` 提示重载。 */
export const mcpDriftView = (): McpDriftInfo => detectMcpDrift();

type AuditDb = { prepare(sql: string): { get(...args: unknown[]): unknown } };
/** 历史全量 `events_total` 与本地自然日 00:00 起的 `today_events_count` 分离，含噪声事件。 */
export function auditEventCounts(db: AuditDb, now = new Date()): { events_total: number; today_events_count: number } {
  const off = tzOff(now), startMs = localDayStartMs(localDayKey(now.getTime(), off), off);
  const start = new Date(startMs).toISOString(), end = new Date(startMs + 86_400_000).toISOString();
  const total = Number((db.prepare(`SELECT COUNT(*) AS c FROM audit_log`).get() as { c: number } | undefined)?.c ?? 0);
  const today = Number((db.prepare(`SELECT COUNT(*) AS c FROM audit_log WHERE created_at>=? AND created_at<?`).get(start, end) as { c: number } | undefined)?.c ?? 0);
  return { events_total: total, today_events_count: today };
}

/** 主机评分：远端主机当日无样本时返回显式空数组，绝不回退全仓（`all`）样本。 */
export function scoreBundle(c: Ctx, hosts: readonly string[]): { days: ModelScoreDay[]; byHost: Record<string, ModelScoreDay[]> } {
  const sig = `${c.store.scorecardSig()}|${hosts.join(',')}`;
  const hit = c.scorecardCache;
  if (hit?.sig === sig) return { days: hit.days, byHost: hit.byHost };
  const now = new Date();
  const days = c.store.scorecardHistory(7, now);
  const byHost: Record<string, ModelScoreDay[]> = { all: days, local: c.store.scorecardHistory(7, now, { host: 'local' }) };
  for (const h of hosts) {
    const rows = c.store.scorecardHistory(7, now, { host: h });
    byHost[h] = rows.find((day) => day.live)?.runs ? rows : [];
  }
  c.scorecardCache = { sig, days, byHost };
  return { days, byHost };
}

/** 能力探测：本地技能目录 + 追踪/执行底座，按 cwd 与配置签名缓存。 */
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
export function readPanelHtml(_cwd: string, uiToken: string): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const hit = [process.env.HUFU_APP_HTML, path.join(here, 'app.html')].find((p): p is string => Boolean(p && fs.existsSync(p)));
  if (!hit) throw new Error('missing built app.html');
  const inject = `<script>window.__HUFU_UI_TOKEN__=${JSON.stringify(uiToken)};</script>`, html = fs.readFileSync(hit, 'utf8');
  return html.includes('</head>') ? html.replace('</head>', `${inject}</head>`) : `${inject}${html}`;
}

const clipText = (v: unknown, n = 180): string => oneLine(redactViewText(typeof v === 'string' ? v : ''), n);
const optText = (v: unknown, n = 180): string | undefined => { const text = clipText(v, n); return text || undefined; };
const asRecord = (v: unknown): Record<string, unknown> | null => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
const payloadOf = (raw: string): Record<string, unknown> => { try { return asRecord(JSON.parse(raw)) ?? {}; } catch { return {}; } };
const ruleView = (rule: { id: string; trigger: string; action: string; max_auto?: number; enabled?: boolean; note?: string; path_prefixes?: string[]; tags?: string[] }): RunbookRuleView => {
  const paths = (rule.path_prefixes ?? []).map((item) => clipText(item, 160)).filter(Boolean);
  const tags = (rule.tags ?? []).map((item) => clipText(item, 64)).filter(Boolean);
  return {
    id: clipText(rule.id, 128), trigger: clipText(rule.trigger, 64), action: clipText(rule.action, 64), enabled: rule.enabled !== false,
    ...(typeof rule.max_auto === 'number' ? { max_auto: rule.max_auto } : {}), ...(rule.note ? { note: clipText(rule.note, 240) } : {}),
    ...(paths.length ? { path_prefixes: paths } : {}), ...(tags.length ? { tags } : {}),
  };
};
const candidateView = (value: unknown): RunbookCandidateView | null => {
  const rule = asRecord(value); if (!rule) return null;
  const id = optText(rule.id, 128), trigger = optText(rule.trigger, 64), action = optText(rule.action, 64);
  if (!id || !trigger || !action) return null;
  const note = optText(rule.note, 240);
  return { id, trigger, action, ...(typeof rule.max_auto === 'number' && Number.isFinite(rule.max_auto) ? { max_auto: rule.max_auto } : {}), ...(note ? { note } : {}) };
};
type HitRow = { seq: number; ticket_id: string; summary: string; payload_json: string; created_at: string };
export function runbookStats(c: Pick<Ctx, 'store'>): RunbookStatsView {
  const row = c.store.db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE event_type='runbook_auto'`).get() as { n: number | bigint } | undefined;
  const state = c.store.getMetaJson<AutopilotState>('autopilot_state');
  const hits = c.store.db.prepare(`SELECT seq, ticket_id, summary, payload_json, created_at FROM audit_log WHERE event_type='runbook_auto' ORDER BY seq DESC LIMIT 10`).all() as HitRow[];
  const recent_hits: RunbookHitView[] = hits.map((hit) => {
    const payload = payloadOf(hit.payload_json), summary = clipText(hit.summary, 180);
    const action = optText(payload.action, 64) ?? (summary.includes(':') ? summary.slice(summary.indexOf(':') + 1) : undefined);
    return {
      seq: Number(hit.seq), ticket_id: clipText(hit.ticket_id, 80), rule_id: optText(payload.rule_id, 128) ?? null,
      trigger: optText(payload.trigger, 64) ?? null, action: action ?? null, summary, created_at: hit.created_at,
    };
  });
  const carried = Array.isArray(state?.runbook_candidates) ? state.runbook_candidates : [];
  const rules = readRunbookRules().map(ruleView);
  return {
    rules_count: rules.length, auto_hits: Number(row?.n ?? 0), pending_candidates: carried.length,
    rules, recent_hits, candidates: carried.map(candidateView).filter((item): item is RunbookCandidateView => item !== null),
    autopilot_trace: autopilotTrace(c),
  };
}

const TRACE_EVENTS = ['merged', 'runbook_auto', 'claim_merge', 'review_verdict', 'merge_conflict', 'gate_cap', 'review_cap'] as const;
const TRACE_LABEL: Record<string, string> = {
  merged: '自动合入', runbook_auto: '值守免打断', claim_merge: '认领合入', review_verdict: '串审接力',
  merge_conflict: '泊车原因', gate_cap: '泊车原因', review_cap: '泊车原因',
};
/** 只读：本轮 started_at 及之后、ticket_ids 上最近 12 条里程碑。续跑保留已合入票号，旧轮不得占名额。 */
export function autopilotTrace(c: Pick<Ctx, 'store'>): AutopilotTraceItem[] {
  const state = c.store.getMetaJson<AutopilotState>('autopilot_state');
  const startedMs = Date.parse(state?.started_at ?? '');
  if (!Number.isFinite(startedMs)) return [];
  const ids = [...new Set((state?.ticket_ids ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (!ids.length) return [];
  const started = new Date(startedMs).toISOString();
  const rows = c.store.db.prepare(`SELECT seq, ticket_id, event_type, summary, created_at FROM audit_log WHERE ticket_id IN (${ids.map(() => '?').join(',')}) AND event_type IN (${TRACE_EVENTS.map(() => '?').join(',')}) AND created_at >= ? ORDER BY seq DESC LIMIT 12`).all(...ids, ...TRACE_EVENTS, started) as Array<{ seq: number; ticket_id: string; event_type: string; summary: string; created_at: string }>;
  return rows.map((row) => ({ seq: Number(row.seq), ticket_id: clipText(row.ticket_id, 80), event_type: row.event_type, label: TRACE_LABEL[row.event_type] ?? row.event_type, summary: clipText(row.summary, 180), created_at: row.created_at }));
}

export type StateDocSummary = { text: string; lines: string[]; bytes: number; truncated: boolean; version: number | null };
/** 去噪折叠后的 STATE.md 摘要（Wave 1 公告栏已滤掉例行进度）。文件缺失或路径不安全返回 null，绝不阻塞 poll；按 mtime/长度缓存。 */
export function stateDocSummaryOf(c: Ctx): StateDocSummary | null {
  try {
    const file = path.join(c.cwd, '.hufu', 'STATE.md'), st = fs.lstatSync(file);
    const key = `${st.mtimeMs}:${st.size}`;
    if (c.docCache?.key !== key) {
      const doc = readDocPreview(c.cwd, '.hufu/STATE.md');
      const text = doc.text.trim();
      // 首行的版本注释是给钩子游标看的，不进摘要。
      c.docCache = { key, value: { text, lines: text.split(/\r?\n/).filter((line) => line && !line.startsWith('<!--')), bytes: doc.bytes, truncated: doc.truncated, version: Number(text.match(/<!-- hufu:v=(\d+)/)?.[1]) || null } };
    }
    return c.docCache.value;
  } catch { return null; }
}
