import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { allowedPatternsOverlap } from './slots.ts';
import type { HufuStore } from './store.ts';
import { fileMatchesAllowed, hasUnsupportedAllowedGlob, normalizeRepoPath, normalizeReviewGroup, normalizeTicketSpec, normalizeTimeoutSeconds, type CampaignPlan, type CampaignStatus, type TicketRecord, type TicketSpec } from './types.ts';
import { normFsPath, readRecentWorkspaces, resolveWorkspace } from './workspace.ts';
import { depsOf, DONE, type Ctx } from './mcp-snapshot.ts';
import type { PreparedTicket } from './mcp-submit.ts';

type OpenCardCounts = { repo: string; open_cards: number };
const countOpenCards = (db: Pick<DatabaseSync, 'prepare'>): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM cards WHERE decision IS NULL`).get() as { n: number }).n);
const positiveInt = (v: unknown): number | null => typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;

/** 配置加载器不认识的新增预算键由派单侧窄读取；显式非法值等同未配置，不阻断旧配置。
 *  已装载的 cfg 优先（配置加载器认识该键后立即生效），原始文件兜底保证同 Ctx 内即时生效。 */
function openCardLimit(c: Ctx): number | null {
  const loaded = positiveInt(c.cfg.budgets?.max_open_cards);
  if (loaded !== null) return loaded;
  try {
    const raw = JSON.parse(fs.readFileSync(c.cfgPath, 'utf8')) as { budgets?: { max_open_cards?: unknown } };
    return positiveInt(raw.budgets?.max_open_cards);
  } catch { return null; }
}

/** 跨仓仅只读打开近期工作区数据库；任何条目失败都只跳过，不影响本仓派发。 */
function foreignOpenCards(selfFile: string): OpenCardCounts[] {
  const out: OpenCardCounts[] = [], seen = new Set<string>([normFsPath(selfFile)]);
  for (const entry of readRecentWorkspaces()) {
    try {
      const common = resolveWorkspace(entry.root).gitCommonDir;
      if (!common) continue;
      const file = path.join(common, 'hufu', 'hufu.sqlite'), key = normFsPath(file);
      if (seen.has(key)) continue;
      seen.add(key);
      const target = !fs.existsSync(`${file}-shm`) ? `${pathToFileURL(file).href}?immutable=1&mode=ro` : file;
      const db = new DatabaseSync(target, { readOnly: true });
      try { out.push({ repo: entry.root, open_cards: countOpenCards(db) }); } finally { db.close(); }
    } catch { /* 跨仓检查不得阻断派单 */ }
  }
  return out;
}

export function exceptionBudgetReached(c: Ctx): string | null {
  const max = openCardLimit(c);
  if (max === null) return null;
  const self = countOpenCards(c.store.db);
  let others: OpenCardCounts[] = [];
  try { others = foreignOpenCards(path.join(c.store.dbDir, 'hufu.sqlite')); } catch { /* 仅忽略跨仓失败 */ }
  const total = self + others.reduce((n, o) => n + o.open_cards, 0);
  if (total < max) return null;
  const foreign = others.filter((o) => o.open_cards > 0).map((o) => `${o.repo}: ${o.open_cards}`).join(', ');
  return `exception_budget_reached: 未决裁决卡 ${total} 张已达上限 ${max}（本仓 ${self}${foreign ? `；其他工作区 ${foreign}` : ''}）。先裁决或停止现有卡片后再派新单；stop / 裁决与查询通道不受影响。`;
}

export const BAD_BRANCH_RE = /(?:^\.|\/\.|\.\.|[\x00-\x20\x7f~^:?*\\\[@]|\/$|\/\/|\.lock(?:\/|$)|^@\{)/;
export function explainAllowed(v: unknown): string | null {
  if (v == null) return null;
  if (!Array.isArray(v)) return 'invalid_allowed_files: expected string[]';
  if (v.length > 200) return 'invalid_allowed_files: too many paths';
  for (const item of v) {
    if (typeof item !== 'string' || !item.trim()) return 'invalid_allowed_files: expected repo-relative paths';
    if (!normalizeRepoPath(item)) return 'invalid_allowed_files: path must stay inside the repo';
    if (hasUnsupportedAllowedGlob(item)) return 'invalid_allowed_files: 仅支持仓库相对路径、目录前缀与带固定前缀的 */**';
  }
  return null;
}
function explainVerify(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === 'string' || !Array.isArray(v)) return 'invalid_verify_commands: expected argv arrays, not a shell command';
  if (v.length > 8) return 'invalid_verify_commands: at most 8 commands';
  for (const cmd of v) {
    if (!Array.isArray(cmd) || cmd.length === 0 || cmd.length > 32 || !cmd.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 4000 && x.trim().length > 0 && !/[\0\r\n]/.test(x))) {
      return 'invalid_verify_commands: each command must be a non-empty string[] argv';
    }
  }
  return null;
}
const explainGroup = (v: unknown): string | null => v == null ? null : typeof v !== 'string' ? 'invalid_review_group' : (!v.trim() || normalizeReviewGroup(v) ? null : 'invalid_review_group');
// 归一化会把非法值吞成 null；显式传了却不合法必须报错，不能静默退化成“未设置”。
const explainTimeout = (v: unknown): string | null => v == null || v === '' ? null : normalizeTimeoutSeconds(v) === null ? 'invalid_timeout_seconds: expected integer seconds >= 30 (max 21600)' : null;
export function parseSubmitSpec(item: { allowed_files?: unknown; verify_commands?: unknown; review_group?: unknown; timeout_seconds?: unknown }): { err: string } | TicketSpec {
  const err = explainAllowed(item.allowed_files) ?? explainVerify(item.verify_commands) ?? explainGroup(item.review_group) ?? explainTimeout(item.timeout_seconds);
  if (err) return { err };
  const spec = normalizeTicketSpec(item);
  return Array.isArray(item.verify_commands) && spec.verify_commands.length !== item.verify_commands.length ? { err: 'invalid_verify_commands: each command must be a non-empty string[] argv' } : spec;
}
function reachesDep(start: string, goal: string, graph: Map<string, string[]>): boolean {
  const seen = new Set<string>(), stack = [...(graph.get(start) ?? [])];
  while (stack.length) {
    const n = stack.pop()!;
    if (n === goal) return true;
    if (!seen.has(n)) { seen.add(n); for (const d of graph.get(n) ?? []) if (!seen.has(d)) stack.push(d); }
  }
  return false;
}
function overlapLabels(a: string[], b: string[]): string[] {
  const out: string[] = [], seen = new Set<string>();
  for (const x of a) for (const y of b) {
    if (!allowedPatternsOverlap(x, y)) continue;
    const nx = normalizeRepoPath(x) ?? x, ny = normalizeRepoPath(y) ?? y, label = nx === ny ? nx : `${nx} ~ ${ny}`;
    if (!seen.has(label)) { seen.add(label); out.push(label); }
  }
  return out;
}
/** 两个战役 id 都能确定且不相等才算跨战役；任一侧未划入战役（NULL）按同战役旧契约处理，绝不误伤历史票。 */
const crossCampaign = (a: string | null | undefined, b: string | null | undefined): boolean => Boolean(a) && Boolean(b) && a !== b;
/** 跨战役空写集＝全仓重叠：不同战役的两张票同时在飞且有一张不限写集，等于整仓互踩。 */
const EMPTY_WRITE_SET_LABEL = '全仓（空 allowed_files）';
/**
 * 单票与批票共用的写集防撞：本批新票 × (本批新票 ∪ 库内所有未终态票)。
 * 只要任一侧已划入战役（多战役写路径），新票就与全部 !DONE 存量票比对——同战役存量票同样互踩；
 * 两侧都未划入战役的历史派单保持旧契约（只查本批内部），空写集仍只在跨战役时视为全仓重叠。
 * 传递 depends_on 依赖豁免与原生 Glob 语义不变。
 *
 * 已知边界（用户裁决放行，不是遗漏）：两侧都无战役归属的纯历史零散派单不参与跨批比对。
 * 收紧它会打破 tests/mcp-e2e.test.ts 的无战役契约（跨批同写集放行），须另开票并同步调整该契约；
 * 锁定用例见 tests/multicampaign-write.test.ts「两侧都未划入战役的历史派单保持旧契约」。
 */
export function allowedFilesCollisionError(store: HufuStore, items: Array<{ record: TicketRecord; deps: string[] }>): string {
  const graph = new Map<string, string[]>();
  const existing = store.listTickets();
  for (const t of existing) graph.set(t.id, depsOf(t));
  for (const it of items) graph.set(it.record.id, it.deps);
  const parts: string[] = [];
  const check = (a: TicketRecord, b: TicketRecord): void => {
    if (reachesDep(a.id, b.id, graph) || reachesDep(b.id, a.id, graph)) return;
    const af = a.allowed_files ?? [], bf = b.allowed_files ?? [];
    if (!af.length || !bf.length) {
      if (crossCampaign(a.campaign_id, b.campaign_id)) parts.push(`${a.id} x ${b.id} [${EMPTY_WRITE_SET_LABEL}]`);
      return;
    }
    const labels = overlapLabels(af, bf);
    if (labels.length) parts.push(`${a.id} x ${b.id} [${labels.join(', ')}]`);
  };
  for (let i = 0; i < items.length; i += 1) {
    const mine = items[i]!.record;
    for (let j = i + 1; j < items.length; j += 1) check(mine, items[j]!.record);
    for (const t of existing) if (!DONE.has(t.state) && (mine.campaign_id || t.campaign_id)) check(mine, t);
  }
  return parts.length ? `allowed_files_collision: ${parts.join('; ')}` : '';
}
/** 归档校验的最终成员：现有成员 ∪ 本次 plan.ticket_ids 里可绑定的票（未归属或已属本战役）；有未终态票即拒绝。 */
export function openTicketsOf(store: HufuStore, campaignId: string, extraIds: readonly string[] = []): string[] {
  const rows = new Map<string, { id: string; state: string }>();
  for (const row of store.db.prepare(`SELECT id,state FROM tickets WHERE campaign_id=?`).all(campaignId) as Array<{ id: string; state: string }>) rows.set(row.id, row);
  if (extraIds.length) {
    const q = store.db.prepare(`SELECT id,state FROM tickets WHERE id=? AND (campaign_id IS NULL OR campaign_id=?)`);
    for (const id of extraIds) if (!rows.has(id)) { const row = q.get(id, campaignId) as { id: string; state: string } | undefined; if (row) rows.set(row.id, row); }
  }
  return [...rows.values()].filter((row) => !DONE.has(row.state)).map((row) => row.id).sort();
}
/**
 * 战役状态写入与归档校验必须同事务：先按最终成员校验未终态票，通过后才落状态与绑定。
 * CampaignStore.upsertCampaign 拒绝在事务内运行，这里内联同一份写入语义，并发归档/派单无法插队。
 */
export function writeCampaignTx(c: Ctx, w: { id: string; plan?: Record<string, unknown>; status: CampaignStatus }): string {
  return c.store.tx(() => {
    const db = c.store.db;
    c.store.assertCampaignIdCase(w.id);
    const prev = db.prepare(`SELECT plan_json,created_at FROM campaigns WHERE id=?`).get(w.id) as { plan_json: string; created_at: string } | undefined;
    let plan: CampaignPlan = { goal: '' };
    if (w.plan) plan = { ...(w.plan as unknown as CampaignPlan), campaign_id: w.id };
    else if (prev) { try { const parsed = JSON.parse(prev.plan_json) as unknown; if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) plan = parsed as CampaignPlan; } catch { /* 坏 plan_json 退化为空计划 */ } }
    const ticketIds = Array.isArray(plan.ticket_ids) ? plan.ticket_ids.filter((t): t is string => typeof t === 'string' && t.length > 0) : [];
    if (w.status === 'archived') {
      const open = openTicketsOf(c.store, w.id, ticketIds);
      if (open.length) return `campaign_has_open_tickets: ${w.id} 仍有未终态票（${open.join(', ')}），不能归档`;
    }
    const now = c.store.campaignStamp();
    db.prepare(`INSERT INTO campaigns(id,status,plan_json,created_at,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, plan_json=excluded.plan_json, updated_at=excluded.updated_at`)
      .run(w.id, w.status, JSON.stringify(plan), prev?.created_at ?? now, now);
    const bind = db.prepare(`UPDATE tickets SET campaign_id=? WHERE id=? AND (campaign_id IS NULL OR campaign_id=?)`);
    for (const tid of ticketIds) bind.run(w.id, tid, w.id);
    if (w.status === 'active') c.store.clearLegacyPlanTombstone();
    c.store.refreshCampaignMeta();
    return '';
  });
}
/** 只取目标战役自己的票：sync_remote 绝不把别的战役的票写进本战役的 Milestone。 */
export const campaignMembers = (store: HufuStore, campaignId: string) => store.db.prepare(`SELECT id,title,state,stream_id FROM tickets WHERE campaign_id=?`).all(campaignId) as Array<Pick<TicketRecord, 'id' | 'title' | 'state' | 'stream_id'>>;
export function hasWaveCycle(store: HufuStore, items: Array<{ id: string; deps: string[] }>): boolean {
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
function readTopLevelTests(cwd: string): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [], deadline = Date.now() + 25;
  try {
    for (const ent of fs.readdirSync(path.join(cwd, 'tests'), { withFileTypes: true })) {
      if (out.length >= 40 || Date.now() >= deadline) break;
      if (!ent.isFile()) continue;
      const file = path.join(cwd, 'tests', ent.name);
      if (fs.statSync(file).size > 131072) continue;
      out.push({ file: `tests/${ent.name}`, text: fs.readFileSync(file, 'utf8') });
    }
  } catch { /* 软提示扫描失败不影响派票 */ }
  return out;
}
/** 软提示：绝不拦截，只在成功回执里提醒主会话。 */
export function submitWarnings(c: Ctx, prepped: readonly PreparedTicket[], readyCount?: number): string[] | undefined {
  const out: string[] = [];
  const impacted = prepped.filter(({ record }) => record.allowed_files?.some((file) => file === 'src' || file.startsWith('src/')));
  const tests = impacted.length ? readTopLevelTests(c.cwd) : [];
  for (const { record, prompt } of prepped) {
    if ((record.allowed_files?.length ?? 0) > 10) out.push(`${record.id}: allowed_files ${record.allowed_files!.length} 项，建议拆票`);
    if ((record.verify_commands ?? []).some((cmd) => cmd.includes('test') && cmd.filter((a) => /(?:^|\/)tests?\//.test(a)).length > 3) || (record.verify_commands ?? []).some((cmd) => /^npm(?:\.cmd)?$/.test(cmd[0] ?? '') && cmd[1] === 'test')) out.push(`${record.id}: verify_commands 打包过多或全量 npm test，建议只跑定向单测`);
    const intent = `${record.title}\n${prompt ?? ''}`;
    if (!/删除|移除|更名|重命名|\b(?:delete|remove|rename)\b/i.test(intent)) continue;
    for (const source of (record.allowed_files ?? []).filter((file) => file.startsWith('src/'))) {
      if (!intent.includes(source)) continue;
      const withoutExt = source.replace(/\.[^./]+$/, '');
      for (const testFile of tests) {
        if (fileMatchesAllowed(testFile.file, record.allowed_files ?? []) || (!testFile.text.includes(source) && !testFile.text.includes(withoutExt))) continue;
        out.push(`${record.id}: ${testFile.file} 引用了 ${source} 但未在 allowed_files 中`);
      }
    }
  }
  if (readyCount != null && readyCount >= 3 && os.freemem() < 6 * 1024 ** 3) out.push(`本机空闲内存 ${(os.freemem() / 1024 ** 3).toFixed(1)}GB < 6GB，本波 ${readyCount} 票同时起跑可能吃紧`);
  return out.length ? [...new Set(out)] : undefined;
}
