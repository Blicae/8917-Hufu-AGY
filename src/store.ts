import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { isStreamId, normalizeTicketSpec, streamIdFromTags, type AuditRecord, type CampaignPlan, type CardRecord, type DispatchRecord, type ExecutorLiveStatus, type GcRecord, type GcState, type ModelScoreDay, type TicketRecord } from './types.ts';
import { localDayKey, localDayStartMs, scorecardHistory as scorecardDays, tzOff, type TokenPricing } from './scorecard.ts';
import { isSelfPluginDir, nearestReal, normWtKey, pathHash, resolveWorkspace } from './workspace.ts';
import { isValidCampaignId } from './campaign-store.ts';

const PROTECTED_STATES = ['launching', 'running', 'reviewing', 'merging', 'waiting_human', 'cancel_uncertain'] as const;
const PROTECTED_SQL = `(${PROTECTED_STATES.map((s) => `'${s}'`).join(',')})`;
const asP = (row: object) => row as Record<string, SQLInputValue>;
/** INSERT 语句声明的列，也是具名参数的白名单（语句与绑定共用同一份列清单）。 */
const TICKET_COLS = 'id,title,state,revision,host,worktree,branch,target_branch,base_sha,head_sha,reviewed_sha,author_family,mr_iid,mr_url,start_fails,review_fails,hops,pending_input_json,updated_at,wave,depends_on_json,skills_json,tags_json,tips,allowed_files,verify_commands,review_group,stream_id,timeout_seconds,campaign_id';
const DISPATCH_COLS = 'dispatch_id,ticket_id,revision,role,executor,family,host,state,remote_handle,exit_code,error_code,retry_after_at,receipt_path,created_at,finished_at,model_version,thinking,head_sha,input_tokens,output_tokens,cache_read_tokens,duration_ms,live_activity,run_id,parent_dispatch_id,target_dispatch_id';
const colList = (cols: string) => cols.split(',');
/** 只绑定语句声明的列：`SELECT *` 读出的行会带着未来版本新增的列，node:sqlite 对未声明的具名参数抛
 *  `Unknown named parameter`，旧引擎读写新库（跨版本热升级）就会崩。行里没有的列照旧不传。 */
const bindCols = (cols: string, row: object): Record<string, SQLInputValue> => Object.fromEntries(
  colList(cols).filter((c) => c in row).map((c) => [c, (row as Record<string, unknown>)[c]]),
) as Record<string, SQLInputValue>;
const placeholders = (cols: string) => colList(cols).map((c) => `@${c}`).join(',');
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function resolveDbPath(dbPath?: string, cwd = process.cwd()): string {
  if (dbPath) {
    const abs = path.resolve(dbPath);
    for (let d = path.dirname(nearestReal(abs)), prev = ''; d !== prev; prev = d, d = path.dirname(d)) {
      const g = path.join(d, '.git');
      if ((fs.existsSync(g) && fs.statSync(g).isFile()) || isSelfPluginDir(d))
        throw new Error('refusing sqlite inside worktree or plugin dir');
    }
    return abs;
  }
  const common = resolveWorkspace(cwd).gitCommonDir;
  if (common) return path.join(common, 'hufu', 'hufu.sqlite');
  return path.join(os.homedir(), '.hufu', 'w', pathHash(cwd), 'hufu.sqlite');
}

function streamIdFromTagsJson(json?: string): string | null {
  try { return streamIdFromTags(JSON.parse(json ?? '[]')); } catch { return null; }
}

export class HufuStore {
  db: DatabaseSync;
  readonly dbDir: string;
  private txDepth = 0;
  private lastCampaignStampMs = 0;
  constructor(dbPath: string) {
    this.dbDir = path.dirname(dbPath);
    fs.mkdirSync(this.dbDir, { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
    this.tx(() => {
      const hasMeta = this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'`).get();
      if (hasMeta) {
        const ver = (this.db.prepare(`SELECT value FROM meta WHERE key='schema_version'`).get() as { value: string } | undefined)?.value;
        if (ver !== '1' && ver !== '2' && ver !== '3' && ver !== '4' && ver !== '5') throw new Error(`schema_version mismatch: ${ver ?? 'none'} (expected 1..5)`);
      }
      this.db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT OR IGNORE INTO meta(key,value) VALUES ('schema_version','5');
CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, host TEXT NOT NULL, worktree TEXT NOT NULL, branch TEXT NOT NULL, target_branch TEXT NOT NULL, base_sha TEXT NOT NULL, head_sha TEXT, reviewed_sha TEXT, author_family TEXT, mr_iid INTEGER, mr_url TEXT, start_fails INTEGER NOT NULL, review_fails INTEGER NOT NULL, hops INTEGER NOT NULL, pending_input_json TEXT NOT NULL, updated_at TEXT NOT NULL, wave INTEGER NOT NULL DEFAULT 1, depends_on_json TEXT NOT NULL DEFAULT '[]', skills_json TEXT NOT NULL DEFAULT '[]', tags_json TEXT NOT NULL DEFAULT '[]', tips TEXT, allowed_files TEXT, verify_commands TEXT, review_group TEXT, timeout_seconds INTEGER, campaign_id TEXT);
CREATE TABLE IF NOT EXISTS dispatches (dispatch_id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, revision INTEGER NOT NULL, role TEXT NOT NULL, executor TEXT NOT NULL, family TEXT NOT NULL, host TEXT NOT NULL, state TEXT NOT NULL, remote_handle TEXT, exit_code INTEGER, error_code TEXT, retry_after_at TEXT, receipt_path TEXT NOT NULL, created_at TEXT NOT NULL, finished_at TEXT, model_version TEXT, thinking TEXT, head_sha TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, duration_ms INTEGER, live_activity TEXT, run_id TEXT, parent_dispatch_id TEXT, target_dispatch_id TEXT);
CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, expected_revision INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, options_json TEXT, decision TEXT, decided_at TEXT);
CREATE TABLE IF NOT EXISTS gc_queue (ticket_id TEXT PRIMARY KEY, host TEXT NOT NULL, worktree TEXT NOT NULL, branch TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, attempts INTEGER NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL, dispatch_id TEXT, event_type TEXT NOT NULL, summary TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS campaigns (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active', plan_json TEXT NOT NULL, doc_path TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
      const cols = new Set((this.db.prepare(`PRAGMA table_info(tickets)`).all() as Array<{ name: string }>).map((c) => c.name));
      for (const [n, d] of [['wave', 'INTEGER NOT NULL DEFAULT 1'], ['depends_on_json', `TEXT NOT NULL DEFAULT '[]'`], ['skills_json', `TEXT NOT NULL DEFAULT '[]'`], ['tags_json', `TEXT NOT NULL DEFAULT '[]'`], ['tips', 'TEXT'], ['allowed_files', 'TEXT'], ['verify_commands', 'TEXT'], ['review_group', 'TEXT'], ['timeout_seconds', 'INTEGER'], ['campaign_id', 'TEXT']] as const) this.ensureColumn('tickets', cols, n, d);
      const hadStreamId = cols.has('stream_id');
      this.ensureColumn('tickets', cols, 'stream_id', 'TEXT');
      if (!hadStreamId) {
        const update = this.db.prepare(`UPDATE tickets SET stream_id=? WHERE id=?`);
        for (const { id, tags_json } of this.db.prepare(`SELECT id,tags_json FROM tickets WHERE tags_json<>'[]'`).all() as Array<{ id: string; tags_json: string }>) {
          const stream = streamIdFromTagsJson(tags_json);
          if (stream !== null) update.run(stream, id);
        }
      }
      const dCols = new Set((this.db.prepare(`PRAGMA table_info(dispatches)`).all() as Array<{ name: string }>).map((c) => c.name));
      for (const [n, d] of [['model_version', 'TEXT'], ['thinking', 'TEXT'], ['head_sha', 'TEXT'], ['input_tokens', 'INTEGER'], ['output_tokens', 'INTEGER'], ['cache_read_tokens', 'INTEGER'], ['duration_ms', 'INTEGER'], ['live_activity', 'TEXT'], ['run_id', 'TEXT'], ['parent_dispatch_id', 'TEXT'], ['target_dispatch_id', 'TEXT']] as const) this.ensureColumn('dispatches', dCols, n, d);
      this.migrateLegacyCampaignPlan();
      this.db.prepare(`UPDATE meta SET value='5' WHERE key='schema_version'`).run();
    });
  }
  /**
   * 幂等无损迁移旧 meta['campaign_plan']：仅当 campaigns 为空且旧槽是合法对象时落一行；
   * 坏 JSON 原样保留旧槽绝不清槽。只回填显式名单与现存票的交集，其余票保持 NULL，
   * 绝不把全仓历史票划进活跃战役。schema_version 不动。
   */
  private migrateLegacyCampaignPlan(): void {
    if (this.legacyPlanCleared()) return;
    if (Number((this.db.prepare(`SELECT COUNT(*) AS c FROM campaigns`).get() as { c: number | bigint }).c) > 0) return;
    const slot = this.db.prepare(`SELECT value FROM meta WHERE key='campaign_plan'`).get() as { value: string } | undefined;
    if (!slot) return;
    let parsed: unknown;
    try { parsed = JSON.parse(slot.value); } catch { return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const plan = parsed as CampaignPlan;
    const id = isValidCampaignId(plan.campaign_id) ? plan.campaign_id : 'legacy';
    const now = this.now();
    this.db.prepare(`INSERT INTO campaigns(id,status,plan_json,doc_path,created_at,updated_at) VALUES(?,?,?,?,?,?)`)
      .run(id, 'active', JSON.stringify({ ...plan, campaign_id: id }), null, now, now);
    const bind = this.db.prepare(`UPDATE tickets SET campaign_id=? WHERE id=?`);
    for (const tid of Array.isArray(plan.ticket_ids) ? plan.ticket_ids : []) if (typeof tid === 'string' && tid) bind.run(id, tid);
    this.db.prepare(`INSERT INTO meta(key,value) VALUES('active_campaign_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(id);
  }
  /** 战役写入共用的单调时间戳：同一毫秒内的多次写入仍保持先后，主活跃战役判定不靠运气。 */
  campaignStamp(): string {
    const now = Date.parse(this.now());
    const ms = now > this.lastCampaignStampMs ? now : this.lastCampaignStampMs + 1;
    this.lastCampaignStampMs = ms;
    return new Date(ms).toISOString();
  }
  /** 主活跃战役行：活跃集合里最近写入的那个。CampaignStore 与过渡期桥共用同一口径。 */
  primaryActiveCampaignRow(): Record<string, unknown> | undefined {
    return this.db.prepare(`SELECT * FROM campaigns WHERE status='active' ORDER BY updated_at DESC, id ASC LIMIT 1`).get() as Record<string, unknown> | undefined;
  }
  /** 新旧写入口在写事务内共用同一大小写检查，避免并发插入别名。 */
  assertCampaignIdCase(id: string): void {
    const hit = this.db.prepare(`SELECT id FROM campaigns WHERE id COLLATE NOCASE=? AND id<>?`).get(id, id) as { id: string } | undefined;
    if (hit) throw new Error(`campaign_id collides with an existing campaign: ${hit.id}`);
  }
  /** 旧入口确认清空后的墓碑：立起期间镜像回写与有效计划都不得复活旧值，直到有新计划写入。 */
  legacyPlanCleared(): boolean {
    return this.db.prepare(`SELECT 1 FROM meta WHERE key='campaign_plan_legacy_cleared'`).get() !== undefined;
  }
  clearLegacyPlanTombstone(): void {
    this.db.prepare(`DELETE FROM meta WHERE key='campaign_plan_legacy_cleared'`).run();
  }
  /**
   * 只维护活动指针，不重写旧槽：旧入口刚写下的 meta['campaign_plan'] 必须保持调用方原样，
   * 否则按原样读回旧槽的主干读路径会被镜像塞进额外字段。
   */
  private refreshCampaignPointer(): void {
    const del = this.db.prepare(`DELETE FROM meta WHERE key=?`);
    if (this.legacyPlanCleared()) { del.run('campaign_plan'); del.run('active_campaign_id'); return; }
    const primary = this.primaryActiveCampaignRow();
    if (!primary) { del.run('active_campaign_id'); return; }
    this.db.prepare(`INSERT INTO meta(key,value) VALUES('active_campaign_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(primary.id));
  }
  /**
   * 过渡期只读镜像：活动指针 + 主活跃战役 plan 回写 meta['campaign_plan']，旧读路径零断线。
   * 只用裸 SQL，绝不回调 setMetaJson（否则会反过来再触发过渡期桥）。
   */
  refreshCampaignMeta(): void {
    this.refreshCampaignPointer();
    if (this.legacyPlanCleared()) return;
    const primary = this.primaryActiveCampaignRow();
    if (!primary) return;
    let plan: CampaignPlan = { goal: '' };
    try {
      const parsed = JSON.parse(String(primary.plan_json)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) plan = parsed as CampaignPlan;
    } catch { /* 坏 plan_json 退化为空计划，镜像不炸 */ }
    this.db.prepare(`INSERT INTO meta(key,value) VALUES('campaign_plan',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .run(JSON.stringify({ ...plan, campaign_id: String(primary.id) }));
  }
  /**
   * 过渡期桥：旧入口（setCampaign）对 meta['campaign_plan'] 的确认写入必须同步进 campaigns，
   * 否则读路径与镜像回写会拿回迁移时的旧值。更新落到被镜像的战役并让它成为主活跃战役；
   * 清空只归档被镜像的战役并立墓碑，历史行与票归属都保留。
   */
  private applyLegacyCampaignPlan(value: unknown): void {
    const plan = value && typeof value === 'object' && !Array.isArray(value) ? value as CampaignPlan : null;
    const stamp = this.campaignStamp();
    if (!plan) {
      const primary = this.primaryActiveCampaignRow();
      if (primary) this.db.prepare(`UPDATE campaigns SET status='archived', updated_at=? WHERE id=?`).run(stamp, String(primary.id));
      this.db.prepare(`INSERT INTO meta(key,value) VALUES('campaign_plan_legacy_cleared','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run();
      this.refreshCampaignPointer();
      return;
    }
    const id = isValidCampaignId(plan.campaign_id) ? plan.campaign_id : (this.primaryActiveCampaignRow()?.id as string | undefined) ?? 'legacy';
    this.assertCampaignIdCase(id);
    this.clearLegacyPlanTombstone();
    const json = JSON.stringify({ ...plan, campaign_id: id });
    if (this.db.prepare(`SELECT id FROM campaigns WHERE id=?`).get(id)) {
      this.db.prepare(`UPDATE campaigns SET status='active', plan_json=?, updated_at=? WHERE id=?`).run(json, stamp, id);
    } else {
      this.db.prepare(`INSERT INTO campaigns(id,status,plan_json,doc_path,created_at,updated_at) VALUES(?,?,?,?,?,?)`).run(id, 'active', json, null, stamp, stamp);
    }
    const bind = this.db.prepare(`UPDATE tickets SET campaign_id=? WHERE id=? AND (campaign_id IS NULL OR campaign_id=?)`);
    for (const tid of Array.isArray(plan.ticket_ids) ? plan.ticket_ids : []) if (typeof tid === 'string' && tid) bind.run(id, tid, id);
    this.refreshCampaignPointer();
  }
  /** 旧库缺列时补列。decl 只来自本文件字面量，不接受外部字符串。不改 schema_version。 */
  private ensureColumn(table: string, cols: Set<string>, name: string, decl: string): void {
    if (cols.has(name)) return;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`bad column ${table}.${name}`);
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
    cols.add(name);
  }
  tx<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const depth = this.txDepth, savepoint = `sp_${depth}`;
      this.db.exec(`SAVEPOINT ${savepoint}`); this.txDepth += 1;
      try { const v = fn(); this.db.exec(`RELEASE SAVEPOINT ${savepoint}`); return v; }
      catch (e) {
        try { this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`); this.db.exec(`RELEASE SAVEPOINT ${savepoint}`); } catch { /* keep original */ }
        throw e;
      } finally { this.txDepth = depth; }
    }
    this.db.exec('BEGIN IMMEDIATE'); this.txDepth = 1;
    try { const v = fn(); this.db.exec('COMMIT'); return v; }
    catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* keep original */ } throw e; }
    finally { this.txDepth = 0; }
  }
  now(): string { return new Date().toISOString(); }
  audit(ticketId: string, event: string, summary: string, dispatchId: string | null = null, payload: unknown = {}): void {
    this.db.prepare(`INSERT INTO audit_log(ticket_id,dispatch_id,event_type,summary,payload_json,created_at) VALUES(?,?,?,?,?,?)`)
      .run(ticketId, dispatchId, event, summary, JSON.stringify(payload), this.now());
  }
  private hydrateTicket(row: Record<string, unknown> | undefined): TicketRecord | undefined {
    if (!row) return undefined;
    const spec = normalizeTicketSpec(row);
    const out = { ...row } as unknown as TicketRecord;
    if (spec.allowed_files.length) out.allowed_files = spec.allowed_files;
    else delete out.allowed_files;
    if (spec.verify_commands.length) out.verify_commands = spec.verify_commands;
    else delete out.verify_commands;
    out.review_group = spec.review_group;
    out.timeout_seconds = spec.timeout_seconds ?? null;
    out.stream_id = isStreamId(row.stream_id) ? row.stream_id : null;
    out.campaign_id = typeof row.campaign_id === 'string' && row.campaign_id ? row.campaign_id : null;
    return out;
  }
  getTicket(id: string): TicketRecord | undefined { return this.hydrateTicket(this.db.prepare(`SELECT * FROM tickets WHERE id=?`).get(id) as Record<string, unknown> | undefined); }
  listTickets(): TicketRecord[] { return (this.db.prepare(`SELECT * FROM tickets ORDER BY updated_at DESC`).all() as unknown as Array<Record<string, unknown>>).map((r) => this.hydrateTicket(r)!); }
  listOpenCards(): CardRecord[] { return this.db.prepare(`SELECT * FROM cards WHERE decision IS NULL`).all() as unknown as CardRecord[]; }
  listGc(): GcRecord[] { return this.db.prepare(`SELECT * FROM gc_queue WHERE state!='done' ORDER BY updated_at DESC`).all() as unknown as GcRecord[]; }
  saveTicket(t: TicketRecord): void {
    const spec = normalizeTicketSpec(t);
    const stream_id = t.stream_id === undefined ? streamIdFromTagsJson(t.tags_json) : isStreamId(t.stream_id) ? t.stream_id : null;
    /** 缺字段（undefined）保留库内值，显式 null 才清空——saveTicket 绝不冲丢战役归属。 */
    const campaign_id = t.campaign_id === undefined
      ? ((this.db.prepare(`SELECT campaign_id FROM tickets WHERE id=?`).get(t.id) as { campaign_id: string | null } | undefined)?.campaign_id ?? null)
      : (t.campaign_id ?? null);
    const row = { wave: t.wave ?? 1, depends_on_json: t.depends_on_json ?? '[]', skills_json: t.skills_json ?? '[]', tags_json: t.tags_json ?? '[]', tips: t.tips ?? null, ...t, campaign_id, stream_id, allowed_files: spec.allowed_files.length ? JSON.stringify(spec.allowed_files) : null, verify_commands: spec.verify_commands.length ? JSON.stringify(spec.verify_commands) : null, review_group: spec.review_group, timeout_seconds: spec.timeout_seconds ?? null, updated_at: this.now() };
    this.db.prepare(`INSERT INTO tickets(${TICKET_COLS})
      VALUES(${placeholders(TICKET_COLS)})
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,state=excluded.state,revision=excluded.revision,host=excluded.host,worktree=excluded.worktree,branch=excluded.branch,target_branch=excluded.target_branch,base_sha=excluded.base_sha,head_sha=excluded.head_sha,reviewed_sha=excluded.reviewed_sha,author_family=excluded.author_family,mr_iid=excluded.mr_iid,mr_url=excluded.mr_url,start_fails=excluded.start_fails,review_fails=excluded.review_fails,hops=excluded.hops,pending_input_json=excluded.pending_input_json,updated_at=excluded.updated_at,wave=excluded.wave,depends_on_json=excluded.depends_on_json,skills_json=excluded.skills_json,tags_json=excluded.tags_json,tips=excluded.tips,allowed_files=excluded.allowed_files,verify_commands=excluded.verify_commands,review_group=excluded.review_group,stream_id=excluded.stream_id,timeout_seconds=excluded.timeout_seconds,campaign_id=excluded.campaign_id`).run(bindCols(TICKET_COLS, row));
    if (t.state !== 'merging') {
      const key = `merge_lock:${t.target_branch}`, lock = this.getMetaJson<{ ticket_id?: unknown }>(key);
      if (lock?.ticket_id === t.id) this.db.prepare(`DELETE FROM meta WHERE key=?`).run(key);
    }
  }
  putTicket(t: TicketRecord): TicketRecord { return this.tx(() => { this.saveTicket(t); this.audit(t.id, 'upsert', t.state); return t; }); }
  /** 与 putTicket 相同的 upsert，返回读回后的规范化票据。 */
  upsertTicket(t: TicketRecord): TicketRecord { this.putTicket(t); return this.getTicket(t.id) ?? t; }
  submitTicket(t: TicketRecord, deps: string[]): { ok: true; ticket: TicketRecord } | { ok: false; reason: 'duplicate_ticket' | 'dep_cycle' } {
    return this.tx(() => {
      if (deps.includes(t.id) || this.hasDepCycle(t.id, deps)) return { ok: false, reason: 'dep_cycle' };
      if (this.getTicket(t.id)) return { ok: false, reason: 'duplicate_ticket' };
      this.saveTicket(t); this.audit(t.id, 'upsert', t.state);
      return { ok: true, ticket: this.getTicket(t.id)! };
    });
  }
  /** 工作树占用的唯一判定：waiting_human 与 cancel_uncertain 跟在飞态一样受保护，不能当空闲，也不能被 GC 删掉。 */
  isWorktreeProtected(worktree: string, host?: string, excludeTicketId?: string): string | undefined {
    const key = normWtKey(worktree), hClause = host ? ' AND host=?' : '', exClause = excludeTicketId ? ' AND id!=?' : '';
    const args = [...(host ? [key, host] : [key]), ...(excludeTicketId ? [excludeTicketId] : [])];
    const t = this.db.prepare(`SELECT id FROM tickets WHERE RTRIM(LOWER(REPLACE(worktree,'\\','/')),'/')=?${hClause}${exClause} AND state IN ${PROTECTED_SQL}`).get(...args) as { id: string } | undefined;
    if (t) return t.id;
    const dExClause = excludeTicketId ? ' AND d.ticket_id!=?' : '';
    const d = this.db.prepare(`SELECT d.ticket_id FROM dispatches d JOIN tickets t ON t.id=d.ticket_id WHERE RTRIM(LOWER(REPLACE(t.worktree,'\\','/')),'/')=?${host ? ' AND d.host=?' : ''}${dExClause} AND d.finished_at IS NULL LIMIT 1`).get(...args) as { ticket_id: string } | undefined;
    if (d) return d.ticket_id;
    const gExClause = excludeTicketId ? ' AND ticket_id!=?' : '';
    const gc = (this.db.prepare(`SELECT ticket_id FROM gc_queue WHERE RTRIM(LOWER(REPLACE(worktree,'\\','/')),'/')=?${hClause}${gExClause} AND state='running'`).get(...args) as { ticket_id: string } | undefined)?.ticket_id;
    if (gc) return gc;
    for (const row of this.db.prepare(`SELECT value FROM meta WHERE key LIKE 'escalation_arbitration:%'`).all() as Array<{ value: string }>) {
      try {
        const a = JSON.parse(row.value) as { ticket_id?: string; host?: string; worktree?: string; status?: string };
        if (a.ticket_id && a.ticket_id !== excludeTicketId && (a.status === 'pending' || a.status === 'stopping') && normWtKey(a.worktree ?? '') === key && (!host || a.host === host)) return a.ticket_id;
      } catch {}
    }
    return undefined;
  }
  worktreeBusy(worktree: string, host?: string, excludeTicketId?: string): string | undefined {
    return this.isWorktreeProtected(worktree, host, excludeTicketId);
  }
  executorActiveCount(executor: string, host: string): number {
    return Number((this.db.prepare(`SELECT COUNT(*) c FROM dispatches WHERE host=? AND executor=? AND finished_at IS NULL`).get(host, executor) as { c: number | bigint }).c);
  }
  claimWorktreeDispatch(ticketId: string, d: DispatchRecord, authorFamily?: string, maxHostInFlight?: number | null, maxExecInFlight?: number | null, separateSlots = false): boolean {
    return this.tx(() => {
      const t = this.getTicket(ticketId);
      if (!t || this.isStopIntentLive(ticketId) || this.isWorktreeProtected(t.worktree, t.host) || t.state !== 'queued') return false;
      if (maxHostInFlight != null && this.hostActiveCount(t.host, separateSlots ? d.role : undefined) >= maxHostInFlight) return false;
      if (maxExecInFlight != null && this.executorActiveCount(d.executor, t.host) >= maxExecInFlight) return false;
      t.state = 'launching'; if (authorFamily) t.author_family = authorFamily;
      this.saveTicket(t); this.insertDispatch(d); this.audit(ticketId, 'claim_worktree', d.dispatch_id, d.dispatch_id);
      return true;
    });
  }
  insertDispatch(d: DispatchRecord): void {
    this.db.prepare(`INSERT INTO dispatches(${DISPATCH_COLS}) VALUES(${placeholders(DISPATCH_COLS)})`).run(bindCols(DISPATCH_COLS, { model_version: null, thinking: null, head_sha: null, input_tokens: null, output_tokens: null, cache_read_tokens: null, duration_ms: null, live_activity: null, run_id: null, parent_dispatch_id: null, target_dispatch_id: null, ...d }));
  }
  patchDispatchMeta(id: string, meta: { model_version?: string | null; thinking?: string | null; head_sha?: string | null }): void {
    this.db.prepare(`UPDATE dispatches SET model_version=COALESCE(?,model_version), thinking=COALESCE(?,thinking), head_sha=COALESCE(?,head_sha) WHERE dispatch_id=?`).run(meta.model_version ?? null, meta.thinking ?? null, meta.head_sha ?? null, id);
  }
  updateDispatchActivity(id: string, activity: string | null): void {
    const val = activity ? activity.replace(/\s+/g, ' ').trim().slice(0, 120) : null;
    this.db.prepare(`UPDATE dispatches SET live_activity=? WHERE dispatch_id=? AND finished_at IS NULL`).run(val, id);
  }
  liveBusyByExecutor(): Record<string, ExecutorLiveStatus> {
    const out: Record<string, ExecutorLiveStatus> = {};
    const rows = this.db.prepare(`SELECT executor, ticket_id, role, host, created_at, live_activity FROM dispatches WHERE finished_at IS NULL AND state IN ('launching','running','inflight') ORDER BY created_at DESC`).all() as Array<{ executor: string; ticket_id: string; role: string; host: string; created_at: string; live_activity: string | null }>;
    const nowMs = Date.now();
    for (const r of rows) {
      if (out[r.executor]) continue;
      const ms = Date.parse(r.created_at);
      out[r.executor] = { busy: true, ticket_id: r.ticket_id, role: r.role, host: r.host, elapsed_s: Number.isFinite(ms) ? Math.max(0, Math.floor((nowMs - ms) / 1000)) : 0, activity: r.live_activity ?? null };
    }
    return out;
  }
  claimBranchMerge(ticketId: string, expectedRev?: number, expectedSha?: string): boolean {
    return this.tx(() => {
      const t = this.getTicket(ticketId);
      if (!t || t.state !== 'ready_to_merge' || this.isStopIntentLive(ticketId)) return false;
      if ((expectedRev !== undefined && t.revision !== expectedRev) || (expectedSha !== undefined && t.reviewed_sha !== expectedSha)) return false;
      const other = this.db.prepare(`SELECT id FROM tickets WHERE target_branch=? AND state='merging' AND id!=?`).get(t.target_branch, ticketId) as { id: string } | undefined;
      if (other) return false;
      t.state = 'merging'; this.saveTicket(t); this.audit(ticketId, 'claim_merge', t.target_branch);
      this.setMetaJson(`merge_lock:${t.target_branch}`, { pid: process.pid, ticket_id: ticketId, ts: Date.now() });
      return true;
    });
  }
  releaseBranchMerge(ticketId: string, targetBranch: string): void {
    const key = `merge_lock:${targetBranch}`;
    this.tx(() => {
      const lock = this.getMetaJson<{ ticket_id?: unknown }>(key);
      if (!lock || lock.ticket_id === ticketId) this.db.prepare(`DELETE FROM meta WHERE key=?`).run(key);
    });
  }
  decideCard(id: string, decision: string, apply?: () => boolean | void): boolean {
    try {
      return this.tx(() => {
        const r = this.db.prepare(`UPDATE cards SET decision=?, decided_at=? WHERE id=? AND decision IS NULL AND EXISTS (SELECT 1 FROM tickets WHERE tickets.id=cards.ticket_id AND tickets.revision=cards.expected_revision)`).run(decision, this.now(), id);
        if (Number(r.changes) !== 1) return false;
        if (apply?.() === false) throw new Error('CARD_DECIDE_REJECTED');
        const card = this.db.prepare(`SELECT * FROM cards WHERE id=?`).get(id) as unknown as CardRecord;
        this.audit(card.ticket_id, 'decide_card', decision, null, { id });
        return true;
      });
    } catch (e) {
      if ((e as Error).message === 'CARD_DECIDE_REJECTED') return false;
      throw e;
    }
  }
  putCard(c: CardRecord): void { this.tx(() => { this.db.prepare(`INSERT INTO cards(id,ticket_id,expected_revision,kind,title,body,options_json,decision,decided_at) VALUES(@id,@ticket_id,@expected_revision,@kind,@title,@body,@options_json,@decision,@decided_at)`).run(asP(c)); }); }
  why(ticketId: string): AuditRecord[] { return this.db.prepare(`SELECT * FROM audit_log WHERE ticket_id=? ORDER BY seq`).all(ticketId) as unknown as AuditRecord[]; }
  recentAudit(limit = 80, excludeTypes: readonly string[] = []): AuditRecord[] {
    if (!excludeTypes.length) return (this.db.prepare(`SELECT * FROM audit_log ORDER BY seq DESC LIMIT ?`).all(limit) as unknown as AuditRecord[]).reverse();
    const qs = excludeTypes.map(() => '?').join(',');
    return (this.db.prepare(`SELECT * FROM audit_log WHERE event_type NOT IN (${qs}) ORDER BY seq DESC LIMIT ?`).all(...excludeTypes, limit) as unknown as AuditRecord[]).reverse();
  }
  hasDepCycle(ticketId: string, deps: string[]): boolean {
    const graph = new Map<string, string[]>();
    for (const t of this.listTickets()) {
      try { const parsed = JSON.parse(t.depends_on_json || '[]') as unknown; graph.set(t.id, Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []); }
      catch { graph.set(t.id, []); }
    }
    graph.set(ticketId, deps);
    const seen = new Set<string>(), stack = [...deps];
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === ticketId) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const next of graph.get(cur) ?? []) stack.push(next);
    }
    return false;
  }
  lastEvent(ticketId: string): string | null { return (this.db.prepare(`SELECT event_type FROM audit_log WHERE ticket_id=? AND event_type IN ('impl_done','append','retry_in_place','review_verdict','review_void','decide_card','start_fail','quota_freeze','upsert') ORDER BY seq DESC LIMIT 1`).get(ticketId) as { event_type: string } | undefined)?.event_type ?? null; }
  inflight(): DispatchRecord[] { return this.db.prepare(`SELECT * FROM dispatches WHERE finished_at IS NULL AND state IN ('launching','running','inflight')`).all() as unknown as DispatchRecord[]; }
  hostActiveCount(host: string, role?: 'impl' | 'review'): number {
    const inf = this.inflight().filter((x) => x.host === host);
    const infDispIds = new Set(inf.map((x) => x.dispatch_id));
    const infTicketIds = new Set(inf.map((x) => x.ticket_id));
    const cuCards = this.db.prepare(`SELECT c.ticket_id, c.body FROM cards c JOIN tickets t ON t.id=c.ticket_id WHERE t.host=? AND t.state='cancel_uncertain' AND c.kind='cancel_uncertain' AND c.decision IS NULL`).all(host) as Array<{ ticket_id: string; body: string }>;
    const cuTicketWithCard = new Set<string>();
    let extraCu = 0;
    for (const c of cuCards) {
      cuTicketWithCard.add(c.ticket_id);
      if (!c.body || !infDispIds.has(c.body)) {
        // 无派发引用的校验停票占审查槽；无法识别的旧卡两边都保留安全占位。
        const kind = role && (c.body ? this.dispatch(c.body)?.role : 'review');
        if (!kind || kind === role) extraCu += 1;
      }
    }
    const cuNoCard = (this.db.prepare(`SELECT id FROM tickets WHERE host=? AND state='cancel_uncertain'`).all(host) as Array<{ id: string }>)
      .filter((t) => !cuTicketWithCard.has(t.id) && !infTicketIds.has(t.id))
      .filter((t) => {
        if (!role) return true;
        const last = this.db.prepare('SELECT role FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1').get(t.id) as { role: string } | undefined;
        return !last || last.role === role;
      }).length;
    return (role ? inf.filter((d) => d.role === role).length : inf.length) + extraCu + cuNoCard;
  }
  acquireMetaLock(key: string, owner: string, ttlMs = 120_000): boolean {
    return this.tx(() => {
      const now = Date.now(), row = this.db.prepare(`SELECT value FROM meta WHERE key=?`).get(key) as { value: string } | undefined;
      if (row) {
        try {
          const p = JSON.parse(row.value) as { owner?: string; expires_at?: number };
          if (p.owner && p.owner !== owner && typeof p.expires_at === 'number' && p.expires_at > now) return false;
        } catch {}
      }
      this.db.prepare(`INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, JSON.stringify({ owner, expires_at: now + ttlMs }));
      return true;
    });
  }
  releaseMetaLock(key: string, owner: string): void {
    this.tx(() => {
      const row = this.db.prepare(`SELECT value FROM meta WHERE key=?`).get(key) as { value: string } | undefined;
      if (!row) return;
      try { if ((JSON.parse(row.value) as { owner?: string }).owner === owner) this.db.prepare(`DELETE FROM meta WHERE key=?`).run(key); }
      catch { this.db.prepare(`DELETE FROM meta WHERE key=?`).run(key); }
    });
  }
  isMetaLockHeld(key: string, owner: string): boolean {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key=?`).get(key) as { value: string } | undefined;
    if (!row) return false;
    try { const p = JSON.parse(row.value) as { owner?: string; expires_at?: number }; return p.owner === owner && typeof p.expires_at === 'number' && p.expires_at > Date.now(); }
    catch { return false; }
  }
  renewMetaLock(key: string, owner: string, ttlMs = 120_000): boolean {
    return this.tx(() => {
      const now = Date.now(), row = this.db.prepare(`SELECT value FROM meta WHERE key=?`).get(key) as { value: string } | undefined;
      if (!row) return false;
      try {
        const p = JSON.parse(row.value) as { owner?: string; expires_at?: number };
        if (p.owner !== owner || typeof p.expires_at !== 'number' || p.expires_at <= now) return false;
        this.db.prepare(`UPDATE meta SET value=? WHERE key=?`).run(JSON.stringify({ owner, expires_at: now + ttlMs }), key);
        return true;
      } catch { return false; }
    });
  }
  isProcessLockLive(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const lock = raw as { pid?: unknown; expires_at?: unknown }, pid = Number(lock.pid), expiresAt = Number(lock.expires_at);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
  }
  stopIntentKey(ticketId: string): string { return `stop_intent:${ticketId}`; }
  isStopIntentLive(ticketId: string): boolean { return this.isProcessLockLive(this.getMetaJson(this.stopIntentKey(ticketId))); }
  setWorktreeQuarantine(host: string, worktree: string, branch: string, ttlMs = 90_000): void {
    const wt = normWtKey(worktree), key = `wt_quarantine:${host}:${pathHash(`${wt}\0${branch}`)}`;
    this.tx(() => { this.db.prepare(`INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, JSON.stringify({ host, wt, branch, expires_at: Date.now() + ttlMs })); });
  }
  hasWorktreeQuarantine(host: string, worktree: string, branch: string): boolean {
    const wt = normWtKey(worktree), now = Date.now();
    let blocked = false;
    for (const r of this.db.prepare(`SELECT key, value FROM meta WHERE key LIKE 'wt_quarantine:%'`).all() as Array<{ key: string; value: string }>) {
      try {
        const p = JSON.parse(r.value) as { host?: string; wt?: string; branch?: string; expires_at?: number };
        if (typeof p.expires_at !== 'number' || p.expires_at <= now) { this.db.prepare(`DELETE FROM meta WHERE key=?`).run(r.key); continue; }
        if (p.host === host && (p.wt === wt || (branch && p.branch === branch))) blocked = true;
      } catch { this.db.prepare(`DELETE FROM meta WHERE key=?`).run(r.key); }
    }
    return blocked;
  }
  hasInflight(ticketId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 AS x FROM dispatches WHERE ticket_id=? AND finished_at IS NULL AND state IN ('launching','running','inflight') LIMIT 1`).get(ticketId));
  }
  bulletinCounts(noiseEvents: string[], tzOffsetMin?: number): { total: number; today: number } {
    const noise = [...new Set(noiseEvents.filter((e) => typeof e === 'string' && e.length > 0))];
    const clause = noise.length ? ` WHERE event_type NOT IN (${noise.map(() => '?').join(',')})` : '';
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM audit_log${clause}`).get(...noise) as { c: number } | undefined)?.c ?? 0);
    const off = tzOff(new Date(), tzOffsetMin), startMs = localDayStartMs(localDayKey(Date.now(), off), off);
    const start = new Date(startMs).toISOString(), end = new Date(startMs + 86_400_000).toISOString();
    const today = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM audit_log${clause}${clause ? ' AND' : ' WHERE'} created_at>=? AND created_at<?`).get(...noise, start, end) as { c: number } | undefined)?.c ?? 0);
    return { total, today };
  }
  scorecardSig(opts?: { tzOffsetMin?: number }): string {
    const now = new Date(), day = localDayKey(now.getTime(), tzOff(now, opts?.tzOffsetMin));
    const done = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM dispatches WHERE finished_at IS NOT NULL`).get() as { c: number } | undefined)?.c ?? 0);
    const seq = Number((this.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM audit_log`).get() as { s: number } | undefined)?.s ?? 0);
    const tickets = this.db.prepare(`SELECT id, state, head_sha FROM tickets ORDER BY id`).all() as Array<{ id: string; state: string; head_sha: string | null }>;
    return `${day}:${done}:${seq}:${fnv1a(tickets.map((t) => `${t.id}:${t.state}:${t.head_sha ?? ''}`).join('\n'))}`;
  }
  dispatch(id: string): DispatchRecord | undefined { return this.db.prepare(`SELECT * FROM dispatches WHERE dispatch_id=?`).get(id) as DispatchRecord | undefined; }
  finishDispatch(id: string, state: string, error: string | null, exitCode: number | null, retryAfterAt: string | null = null, ledger?: { duration_ms?: number | null; input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null }): boolean {
    const r = this.db.prepare(`UPDATE dispatches SET state=?, error_code=?, exit_code=?, retry_after_at=?, finished_at=?, duration_ms=?, input_tokens=?, output_tokens=?, cache_read_tokens=?, live_activity=NULL WHERE dispatch_id=? AND finished_at IS NULL`).run(state, error, exitCode, retryAfterAt, this.now(), ledger?.duration_ms ?? null, ledger?.input_tokens ?? null, ledger?.output_tokens ?? null, ledger?.cache_read_tokens ?? null, id);
    return Number(r.changes) === 1;
  }
  putGc(g: GcRecord): GcRecord { return this.tx(() => { this.db.prepare(`INSERT INTO gc_queue(ticket_id,host,worktree,branch,state,reason,attempts,updated_at) VALUES(@ticket_id,@host,@worktree,@branch,@state,@reason,@attempts,@updated_at) ON CONFLICT(ticket_id) DO UPDATE SET state=excluded.state,reason=excluded.reason,attempts=excluded.attempts,updated_at=excluded.updated_at`).run(asP(g)); if ((g.state as string) !== 'running') { this.audit(g.ticket_id, 'gc', g.state, null, { reason: g.reason }); this.db.prepare(`DELETE FROM meta WHERE key=?`).run(`gc_lock:${g.ticket_id}`); } return g; }); }
  patchGc(ticketId: string, state: GcState | 'running', reason: string | null): GcRecord {
    const t = this.getTicket(ticketId)!;
    const prev = this.db.prepare(`SELECT attempts FROM gc_queue WHERE ticket_id=?`).get(ticketId) as { attempts: number } | undefined;
    return this.putGc({ ticket_id: ticketId, host: t.host, worktree: t.worktree, branch: t.branch, state: state as GcState, reason, attempts: state === 'running' ? (prev?.attempts ?? 0) : (prev?.attempts ?? 0) + 1, updated_at: this.now() });
  }
  clearRunningGc(): number {
    return Number(this.db.prepare(`UPDATE gc_queue SET state='deferred', reason='boot_reconcile', updated_at=? WHERE state='running'`).run(this.now()).changes);
  }
  lastPayload(ticketId: string, event: string): Record<string, unknown> | null {
    const row = this.db.prepare(`SELECT payload_json FROM audit_log WHERE ticket_id=? AND event_type=? ORDER BY seq DESC LIMIT 1`).get(ticketId, event) as { payload_json: string } | undefined;
    return row ? JSON.parse(row.payload_json) as Record<string, unknown> : null;
  }
  getMetaJson<T>(key: string): T | null {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key=?`).get(key) as { value: string } | undefined;
    if (!row) return null;
    try { return JSON.parse(row.value) as T; } catch { return null; }
  }
  setMetaJson(key: string, value: unknown): void {
    if (key === 'schema_version') throw new Error('schema_version is immutable');
    const json = JSON.stringify(value ?? null);
    this.tx(() => {
      this.db.prepare(`INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, json);
      if (key === 'campaign_plan') this.applyLegacyCampaignPlan(value);
    });
  }
  /** 计分聚合的纯数学在 scorecard.ts；这里只保留读库入口。 */
  scorecardHistory(days = 7, nowDate = new Date(), opts?: { host?: string; tzOffsetMin?: number; pricing?: TokenPricing | null }): ModelScoreDay[] {
    return scorecardDays(this.db, days, nowDate, opts);
  }
}
