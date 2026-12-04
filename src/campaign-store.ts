import fs from 'node:fs';
import path from 'node:path';
import type { HufuStore } from './store.ts';
import type { CampaignPlan, CampaignRecord, CampaignStatus, CampaignView } from './types.ts';
import { inspectSafeFile, isInsideReal, normFsPath, resolveWorkspace } from './workspace.ts';

/** 与 .hufu/states/<cid>.md 同一条 48 字符上限，避免两套战役 id 规则割裂。 */
export const CAMPAIGN_ID_RE = /^[A-Za-z0-9._-]{1,48}$/;
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const CAMPAIGN_STATUSES: readonly CampaignStatus[] = ['active', 'completed', 'archived'];
const ACTIVE_TICKET_STATES: readonly string[] = ['launching', 'running', 'reviewing', 'merging', 'waiting_human', 'cancel_uncertain'];
/** 计划书读写共用的字节上限：写入拒绝超限，读取对已存在的超限文件明确报错，绝不静默截断。 */
export const PLAN_DOC_MAX_BYTES = 1_048_576;

/**
 * 统一 campaign_id 校验：字符集/长度、路径穿越、Windows 保留设备名（含 CON.md 形态）、
 * 尾随点与空格；给出 mainRoot 时再经 isInsideReal 校核计划书落点仍在主工作树内。
 */
export function isValidCampaignId(id: unknown, mainRoot?: string): id is string {
  if (typeof id !== 'string' || !CAMPAIGN_ID_RE.test(id)) return false;
  if (id.includes('..') || /[\\/]/.test(id)) return false;
  if (id !== id.trim() || id.endsWith('.')) return false;
  if (WIN_RESERVED_RE.test(id.split('.')[0] ?? '')) return false;
  if (mainRoot !== undefined && !isInsideReal(mainRoot, path.join(mainRoot, '.hufu', 'plans', `${id}.md`))) return false;
  return true;
}

/** 主工作树计划书落点；id 非法或落点越界时返回 null。 */
export function campaignDocPath(mainRoot: string, id: unknown): string | null {
  if (!isValidCampaignId(id, mainRoot)) return null;
  return path.join(mainRoot, '.hufu', 'plans', `${id}.md`);
}

export interface CampaignUpsertInput {
  id: string;
  plan: CampaignPlan;
  status?: CampaignStatus;
  /** 省略则保留库内既有 doc_path；显式 null 清空。 */
  doc_path?: string | null;
}

/**
 * 多战役存储层。DB 读写走 store.tx；计划书文件读写一律在事务外（store.db.isTransaction 为真即拒绝），
 * 绝不把文件 IO 夹进 BEGIN IMMEDIATE。
 */
export class CampaignStore {
  readonly mainRoot: string;
  private readonly store: HufuStore;
  constructor(store: HufuStore, opts: { mainRoot?: string; cwd?: string } = {}) {
    this.store = store;
    if (opts.mainRoot) { this.mainRoot = normFsPath(opts.mainRoot); return; }
    const ws = resolveWorkspace(opts.cwd ?? process.cwd());
    this.mainRoot = normFsPath(ws.gitMainRoot ?? ws.worktreeRoot);
  }

  /** 与过渡期桥共用同一个单调时钟，避免两套时间戳把主活跃战役判反。 */
  private stamp(): string { return this.store.campaignStamp(); }
  private assertOutsideTx(op: string): void {
    if (this.store.db.isTransaction) throw new Error(`${op} must run outside a transaction`);
  }
  private toRecord(row: Record<string, unknown> | undefined): CampaignRecord | undefined {
    if (!row) return undefined;
    let plan: CampaignPlan = { goal: '' };
    try {
      const parsed = JSON.parse(String(row.plan_json)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) plan = parsed as CampaignPlan;
    } catch { /* 坏 plan_json 退化为空计划，读路径不炸 */ }
    const status = CAMPAIGN_STATUSES.find((s) => s === row.status) ?? 'archived';
    return {
      id: String(row.id), status, plan,
      doc_path: typeof row.doc_path === 'string' && row.doc_path ? row.doc_path : null,
      created_at: String(row.created_at), updated_at: String(row.updated_at),
    };
  }

  listCampaigns(): CampaignRecord[] {
    return (this.store.db.prepare(`SELECT * FROM campaigns ORDER BY updated_at DESC, id ASC`).all() as Array<Record<string, unknown>>)
      .map((row) => this.toRecord(row)!);
  }
  getCampaign(id: string): CampaignRecord | undefined {
    return this.toRecord(this.store.db.prepare(`SELECT * FROM campaigns WHERE id=?`).get(id) as Record<string, unknown> | undefined);
  }
  activeCampaigns(): CampaignRecord[] { return this.listCampaigns().filter((c) => c.status === 'active'); }
  /** 单/主活跃战役：唯一活跃即它，多个活跃取最近写入的那个。口径与 store.primaryActiveCampaignRow 同一份 SQL。 */
  primaryActiveCampaign(): CampaignRecord | undefined { return this.toRecord(this.store.primaryActiveCampaignRow()); }

  campaignIdOfTicket(ticketId: string): string | null {
    const row = this.store.db.prepare(`SELECT campaign_id FROM tickets WHERE id=?`).get(ticketId) as { campaign_id: string | null } | undefined;
    return typeof row?.campaign_id === 'string' && row.campaign_id ? row.campaign_id : null;
  }
  campaignOfTicket(ticketId: string): CampaignRecord | undefined {
    const id = this.campaignIdOfTicket(ticketId);
    return id ? this.getCampaign(id) : undefined;
  }

  /** 过渡期活动指针。兼容裸文本与 JSON 字符串两种写法。 */
  getActiveCampaignId(): string | null {
    const row = this.store.db.prepare(`SELECT value FROM meta WHERE key='active_campaign_id'`).get() as { value: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value) as unknown;
      if (typeof parsed === 'string') return parsed;
    } catch { /* 裸文本 id */ }
    return row.value;
  }
  /**
   * 有效计划书：显式 id 只认那条记录，查无记录即缺失——绝不回落另一场战役的旧槽镜像；
   * 不带 id 才走 主活跃战役 → 过渡期 meta['campaign_plan'] 镜像，旧入口确认清空后一律缺失。
   */
  getEffectiveCampaignPlan(id?: string): CampaignPlan | null {
    if (id !== undefined) {
      const rec = this.getCampaign(id);
      return rec ? { ...rec.plan, campaign_id: rec.id } : null;
    }
    if (this.store.legacyPlanCleared()) return null;
    const rec = this.primaryActiveCampaign();
    if (rec) return { ...rec.plan, campaign_id: rec.id };
    return this.store.getMetaJson<CampaignPlan>('campaign_plan');
  }

  view(id: string): CampaignView | undefined {
    const rec = this.getCampaign(id);
    if (!rec) return undefined;
    const ticket_counts: Record<string, number> = {};
    for (const row of this.store.db.prepare(`SELECT state, COUNT(*) AS c FROM tickets WHERE campaign_id=? GROUP BY state`).all(id) as Array<{ state: string; c: number | bigint }>) ticket_counts[row.state] = Number(row.c);
    const total = Object.values(ticket_counts).reduce((a, b) => a + b, 0);
    const active = ACTIVE_TICKET_STATES.reduce((a, s) => a + (ticket_counts[s] ?? 0), 0);
    return {
      id: rec.id, status: rec.status, plan: rec.plan, doc_path: rec.doc_path, ticket_counts,
      active, merged: ticket_counts.merged ?? 0, total, created_at: rec.created_at, updated_at: rec.updated_at,
    };
  }
  listViews(): CampaignView[] { return this.listCampaigns().map((c) => this.view(c.id)!); }

  /**
   * 建/改战役。plan.ticket_ids 里的显式名单只绑现存且未被别的战役占有的票，
   * 绝不静默抢票，也绝不把名单外的历史票划进来。
   */
  upsertCampaign(input: CampaignUpsertInput): CampaignRecord {
    this.assertOutsideTx('upsertCampaign');
    const id = input.id;
    if (!isValidCampaignId(id, this.mainRoot)) throw new Error(`invalid campaign_id: ${String(id)}`);
    const status = input.status ?? 'active';
    if (!CAMPAIGN_STATUSES.includes(status)) throw new Error(`invalid campaign status: ${String(status)}`);
    const hit = this.findCaseCollision(id);
    if (hit) throw new Error(`campaign_id collides with an existing campaign or plan doc: ${hit}`);
    const plan: CampaignPlan = { ...input.plan, campaign_id: id };
    const ticketIds = Array.isArray(plan.ticket_ids) ? plan.ticket_ids.filter((t): t is string => typeof t === 'string' && t.length > 0) : [];
    this.store.tx(() => {
      const prev = this.getCampaign(id);
      const now = this.stamp();
      this.store.db.prepare(`INSERT INTO campaigns(id,status,plan_json,doc_path,created_at,updated_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status, plan_json=excluded.plan_json, doc_path=excluded.doc_path, updated_at=excluded.updated_at`)
        .run(id, status, JSON.stringify(plan), input.doc_path === undefined ? (prev?.doc_path ?? null) : (input.doc_path ?? null), prev?.created_at ?? now, now);
      const bind = this.store.db.prepare(`UPDATE tickets SET campaign_id=? WHERE id=? AND (campaign_id IS NULL OR campaign_id=?)`);
      for (const tid of ticketIds) bind.run(id, tid, id);
      this.refreshActiveMeta();
    });
    return this.getCampaign(id)!;
  }
  setCampaignStatus(id: string, status: CampaignStatus): CampaignRecord | undefined {
    if (!CAMPAIGN_STATUSES.includes(status)) throw new Error(`invalid campaign status: ${String(status)}`);
    const changed = this.store.tx(() => {
      const res = this.store.db.prepare(`UPDATE campaigns SET status=?, updated_at=? WHERE id=?`).run(status, this.stamp(), id);
      if (Number(res.changes) !== 1) return false;
      this.refreshActiveMeta();
      return true;
    });
    return changed ? this.getCampaign(id) : undefined;
  }

  /** 过渡期单向只读镜像：活动指针 + 主活跃战役 plan 回写 meta['campaign_plan']，旧读路径零断线。 */
  private refreshActiveMeta(): void { this.store.refreshCampaignMeta(); }

  private plansDir(): string { return path.join(this.mainRoot, '.hufu', 'plans'); }
  /** 大小写不敏感文件系统上，camp-1.md 与 Camp-1.md 是同一个文件，必须当成碰撞拒绝。 */
  private findCaseCollision(id: string): string | undefined {
    const name = `${id}.md`;
    const dbHit = this.listCampaigns().find((c) => c.id !== id && c.id.toLowerCase() === id.toLowerCase());
    if (dbHit) return dbHit.id;
    try { return fs.readdirSync(this.plansDir()).find((entry) => entry !== name && entry.toLowerCase() === name.toLowerCase()); }
    catch { return undefined; }
  }

  planDocPath(id: unknown): string | null { return campaignDocPath(this.mainRoot, id); }
  /**
   * 事务外读主工作树计划书。缺文件返回 null；符号链接/越界视为不安全；
   * 读路径同样执行大小写碰撞检查（否则 Windows 上 CAMP-1 会直接读出 camp-1.md）；
   * 已存在的超限文件明确报错，绝不静默返回被截断的正文。
   */
  readPlanDoc(id: string): string | null {
    this.assertOutsideTx('readPlanDoc');
    const file = this.planDocPath(id);
    if (!file) throw new Error(`invalid campaign_id: ${String(id)}`);
    const hit = this.findCaseCollision(id);
    if (hit) throw new Error(`campaign_id collides with an existing campaign or plan doc: ${hit}`);
    const res = inspectSafeFile(this.mainRoot, file, PLAN_DOC_MAX_BYTES);
    if (res.kind === 'missing') return null;
    if (res.kind === 'unsafe') throw new Error(`unsafe plan doc: ${file}`);
    if (res.size > PLAN_DOC_MAX_BYTES) throw new Error(`plan doc exceeds the ${PLAN_DOC_MAX_BYTES}-byte limit: ${file} (${res.size} bytes)`);
    return res.buf.toString('utf8');
  }
  /** 事务外原子写：同目录临时文件 + rename，失败不留半截文件。超限文本在落盘前就被拒。 */
  writePlanDoc(id: string, text: string): string {
    this.assertOutsideTx('writePlanDoc');
    const file = this.planDocPath(id);
    if (!file) throw new Error(`invalid campaign_id: ${String(id)}`);
    const hit = this.findCaseCollision(id);
    if (hit) throw new Error(`campaign_id collides with an existing campaign or plan doc: ${hit}`);
    const size = Buffer.byteLength(text, 'utf8');
    if (size > PLAN_DOC_MAX_BYTES) throw new Error(`plan doc exceeds the ${PLAN_DOC_MAX_BYTES}-byte limit: ${file} (${size} bytes)`);
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
    try {
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 保留原始错误 */ }
      throw e;
    }
    return file;
  }
}
