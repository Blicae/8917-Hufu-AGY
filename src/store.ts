import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { isStreamId, normalizeTicketSpec, streamIdFromTags, type AuditRecord, type CardRecord, type DispatchRecord, type ExecutorLiveStatus, type GcRecord, type GcState, type ModelScoreDay, type ModelScoreItem, type TicketRecord } from './types.ts';
import { isSelfPluginDir, nearestReal, normWtKey, pathHash, resolveWorkspace } from './workspace.ts';

const PROTECTED_STATES = ['launching', 'running', 'reviewing', 'merging', 'waiting_human', 'cancel_uncertain'] as const;
const PROTECTED_SQL = `(${PROTECTED_STATES.map((s) => `'${s}'`).join(',')})`;
const asP = (row: object) => row as Record<string, SQLInputValue>;
const SHA_RE = /^[0-9a-f]{40}$/;
const isHead = (v: unknown): v is string => typeof v === 'string' && SHA_RE.test(v);
/** 分钟，加到 UTC 上得到本地墙钟。UTC+8 为 480，与 JS getTimezoneOffset 符号相反。 */
function tzOff(now: Date, tzOffsetMin?: number): number {
  return tzOffsetMin ?? -now.getTimezoneOffset();
}
function localDayKey(ms: number, offMin: number): string {
  return new Date(ms + offMin * 60_000).toISOString().slice(0, 10);
}
function localDayStartMs(key: string, offMin: number): number {
  const parts = key.split('-');
  const y = Number(parts[0]), m = Number(parts[1]), d = Number(parts[2]);
  return Date.UTC(y, m - 1, d) - offMin * 60_000;
}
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
  private inTx = false;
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
CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, host TEXT NOT NULL, worktree TEXT NOT NULL, branch TEXT NOT NULL, target_branch TEXT NOT NULL, base_sha TEXT NOT NULL, head_sha TEXT, reviewed_sha TEXT, author_family TEXT, mr_iid INTEGER, mr_url TEXT, start_fails INTEGER NOT NULL, review_fails INTEGER NOT NULL, hops INTEGER NOT NULL, pending_input_json TEXT NOT NULL, updated_at TEXT NOT NULL, wave INTEGER NOT NULL DEFAULT 1, depends_on_json TEXT NOT NULL DEFAULT '[]', skills_json TEXT NOT NULL DEFAULT '[]', tags_json TEXT NOT NULL DEFAULT '[]', tips TEXT, allowed_files TEXT, verify_commands TEXT, review_group TEXT);
CREATE TABLE IF NOT EXISTS dispatches (dispatch_id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, revision INTEGER NOT NULL, role TEXT NOT NULL, executor TEXT NOT NULL, family TEXT NOT NULL, host TEXT NOT NULL, state TEXT NOT NULL, remote_handle TEXT, exit_code INTEGER, error_code TEXT, retry_after_at TEXT, receipt_path TEXT NOT NULL, created_at TEXT NOT NULL, finished_at TEXT, model_version TEXT, thinking TEXT, head_sha TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, duration_ms INTEGER, live_activity TEXT, run_id TEXT, parent_dispatch_id TEXT, target_dispatch_id TEXT);
CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, expected_revision INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, options_json TEXT, decision TEXT, decided_at TEXT);
CREATE TABLE IF NOT EXISTS gc_queue (ticket_id TEXT PRIMARY KEY, host TEXT NOT NULL, worktree TEXT NOT NULL, branch TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, attempts INTEGER NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL, dispatch_id TEXT, event_type TEXT NOT NULL, summary TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);`);
      const cols = new Set((this.db.prepare(`PRAGMA table_info(tickets)`).all() as Array<{ name: string }>).map((c) => c.name));
      this.ensureColumn('tickets', cols, 'wave', 'INTEGER NOT NULL DEFAULT 1');
      this.ensureColumn('tickets', cols, 'depends_on_json', `TEXT NOT NULL DEFAULT '[]'`);
      this.ensureColumn('tickets', cols, 'skills_json', `TEXT NOT NULL DEFAULT '[]'`);
      this.ensureColumn('tickets', cols, 'tags_json', `TEXT NOT NULL DEFAULT '[]'`);
      this.ensureColumn('tickets', cols, 'tips', 'TEXT');
      this.ensureColumn('tickets', cols, 'allowed_files', 'TEXT');
      this.ensureColumn('tickets', cols, 'verify_commands', 'TEXT');
      this.ensureColumn('tickets', cols, 'review_group', 'TEXT');
      const hadStreamId = cols.has('stream_id');
      this.ensureColumn('tickets', cols, 'stream_id', 'TEXT');
      if (!hadStreamId) {
        const update = this.db.prepare(`UPDATE tickets SET stream_id=? WHERE id=?`);
        const tagged = this.db.prepare(`SELECT id,tags_json FROM tickets WHERE instr(tags_json,'stream:')>0`).all() as Array<{ id: string; tags_json: string }>;
        for (const { id, tags_json } of tagged) {
          const stream = streamIdFromTagsJson(tags_json);
          if (stream !== null) update.run(stream, id);
        }
      }
      const dCols = new Set((this.db.prepare(`PRAGMA table_info(dispatches)`).all() as Array<{ name: string }>).map((c) => c.name));
      this.ensureColumn('dispatches', dCols, 'model_version', 'TEXT');
      this.ensureColumn('dispatches', dCols, 'thinking', 'TEXT');
      this.ensureColumn('dispatches', dCols, 'head_sha', 'TEXT');
      this.ensureColumn('dispatches', dCols, 'input_tokens', 'INTEGER');
      this.ensureColumn('dispatches', dCols, 'output_tokens', 'INTEGER');
      this.ensureColumn('dispatches', dCols, 'cache_read_tokens', 'INTEGER');
      this.ensureColumn('dispatches', dCols, 'duration_ms', 'INTEGER');
      this.ensureColumn('dispatches', dCols, 'live_activity', 'TEXT');
      this.ensureColumn('dispatches', dCols, 'run_id', 'TEXT');
      this.ensureColumn('dispatches', dCols, 'parent_dispatch_id', 'TEXT');
      this.ensureColumn('dispatches', dCols, 'target_dispatch_id', 'TEXT');
      this.db.prepare(`UPDATE meta SET value='5' WHERE key='schema_version'`).run();
    });
  }
  /** 旧库缺列时补列。decl 只来自本文件字面量，不接受外部字符串。不改 schema_version。 */
  private ensureColumn(table: string, cols: Set<string>, name: string, decl: string): void {
    if (cols.has(name)) return;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`bad column ${table}.${name}`);
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
    cols.add(name);
  }
  tx<T>(fn: () => T): T {
    if (this.inTx) return fn();
    this.db.exec('BEGIN IMMEDIATE'); this.inTx = true;
    try { const v = fn(); this.db.exec('COMMIT'); return v; }
    catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* keep original */ } throw e; }
    finally { this.inTx = false; }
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
    out.stream_id = isStreamId(row.stream_id) ? row.stream_id : null;
    return out;
  }
  getTicket(id: string): TicketRecord | undefined { return this.hydrateTicket(this.db.prepare(`SELECT * FROM tickets WHERE id=?`).get(id) as Record<string, unknown> | undefined); }
  listTickets(): TicketRecord[] { return (this.db.prepare(`SELECT * FROM tickets ORDER BY updated_at DESC`).all() as unknown as Array<Record<string, unknown>>).map((r) => this.hydrateTicket(r)!); }
  listOpenCards(): CardRecord[] { return this.db.prepare(`SELECT * FROM cards WHERE decision IS NULL`).all() as unknown as CardRecord[]; }
  listGc(): GcRecord[] { return this.db.prepare(`SELECT * FROM gc_queue WHERE state!='done' ORDER BY updated_at DESC`).all() as unknown as GcRecord[]; }
  saveTicket(t: TicketRecord): void {
    const spec = normalizeTicketSpec(t);
    const stream_id = t.stream_id === undefined ? streamIdFromTagsJson(t.tags_json) : isStreamId(t.stream_id) ? t.stream_id : null;
    const row = { wave: t.wave ?? 1, depends_on_json: t.depends_on_json ?? '[]', skills_json: t.skills_json ?? '[]', tags_json: t.tags_json ?? '[]', tips: t.tips ?? null, ...t, stream_id, allowed_files: spec.allowed_files.length ? JSON.stringify(spec.allowed_files) : null, verify_commands: spec.verify_commands.length ? JSON.stringify(spec.verify_commands) : null, review_group: spec.review_group, updated_at: this.now() };
    this.db.prepare(`INSERT INTO tickets(id,title,state,revision,host,worktree,branch,target_branch,base_sha,head_sha,reviewed_sha,author_family,mr_iid,mr_url,start_fails,review_fails,hops,pending_input_json,updated_at,wave,depends_on_json,skills_json,tags_json,tips,allowed_files,verify_commands,review_group,stream_id)
      VALUES(@id,@title,@state,@revision,@host,@worktree,@branch,@target_branch,@base_sha,@head_sha,@reviewed_sha,@author_family,@mr_iid,@mr_url,@start_fails,@review_fails,@hops,@pending_input_json,@updated_at,@wave,@depends_on_json,@skills_json,@tags_json,@tips,@allowed_files,@verify_commands,@review_group,@stream_id)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,state=excluded.state,revision=excluded.revision,host=excluded.host,worktree=excluded.worktree,branch=excluded.branch,target_branch=excluded.target_branch,base_sha=excluded.base_sha,head_sha=excluded.head_sha,reviewed_sha=excluded.reviewed_sha,author_family=excluded.author_family,mr_iid=excluded.mr_iid,mr_url=excluded.mr_url,start_fails=excluded.start_fails,review_fails=excluded.review_fails,hops=excluded.hops,pending_input_json=excluded.pending_input_json,updated_at=excluded.updated_at,wave=excluded.wave,depends_on_json=excluded.depends_on_json,skills_json=excluded.skills_json,tags_json=excluded.tags_json,tips=excluded.tips,allowed_files=excluded.allowed_files,verify_commands=excluded.verify_commands,review_group=excluded.review_group,stream_id=excluded.stream_id`).run(asP(row));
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
    return (this.db.prepare(`SELECT ticket_id FROM gc_queue WHERE RTRIM(LOWER(REPLACE(worktree,'\\','/')),'/')=?${hClause}${gExClause} AND state='running'`).get(...args) as { ticket_id: string } | undefined)?.ticket_id;
  }
  worktreeBusy(worktree: string, host?: string, excludeTicketId?: string): string | undefined {
    return this.isWorktreeProtected(worktree, host, excludeTicketId);
  }
  claimWorktreeDispatch(ticketId: string, d: DispatchRecord, authorFamily?: string, maxHostInFlight?: number | null): boolean {
    return this.tx(() => {
      const t = this.getTicket(ticketId);
      if (!t || this.isStopIntentLive(ticketId) || this.isWorktreeProtected(t.worktree, t.host) || t.state !== 'queued') return false;
      if (maxHostInFlight != null && this.hostActiveCount(t.host) >= maxHostInFlight) return false;
      t.state = 'launching'; if (authorFamily) t.author_family = authorFamily;
      this.saveTicket(t); this.insertDispatch(d); this.audit(ticketId, 'claim_worktree', d.dispatch_id, d.dispatch_id);
      return true;
    });
  }
  insertDispatch(d: DispatchRecord): void {
    this.db.prepare(`INSERT INTO dispatches(dispatch_id,ticket_id,revision,role,executor,family,host,state,remote_handle,exit_code,error_code,retry_after_at,receipt_path,created_at,finished_at,model_version,thinking,head_sha,input_tokens,output_tokens,cache_read_tokens,duration_ms,live_activity,run_id,parent_dispatch_id,target_dispatch_id) VALUES(@dispatch_id,@ticket_id,@revision,@role,@executor,@family,@host,@state,@remote_handle,@exit_code,@error_code,@retry_after_at,@receipt_path,@created_at,@finished_at,@model_version,@thinking,@head_sha,@input_tokens,@output_tokens,@cache_read_tokens,@duration_ms,@live_activity,@run_id,@parent_dispatch_id,@target_dispatch_id)`).run(asP({ model_version: null, thinking: null, head_sha: null, input_tokens: null, output_tokens: null, cache_read_tokens: null, duration_ms: null, live_activity: null, run_id: null, parent_dispatch_id: null, target_dispatch_id: null, ...d }));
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
      return true;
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
  hostActiveCount(host: string): number {
    const inf = this.inflight().filter((x) => x.host === host);
    const infDispIds = new Set(inf.map((x) => x.dispatch_id));
    const infTicketIds = new Set(inf.map((x) => x.ticket_id));
    const cuCards = this.db.prepare(`SELECT c.ticket_id, c.body FROM cards c JOIN tickets t ON t.id=c.ticket_id WHERE t.host=? AND t.state='cancel_uncertain' AND c.kind='cancel_uncertain' AND c.decision IS NULL`).all(host) as Array<{ ticket_id: string; body: string }>;
    const cuTicketWithCard = new Set<string>();
    let extraCu = 0;
    for (const c of cuCards) {
      cuTicketWithCard.add(c.ticket_id);
      if (!c.body || !infDispIds.has(c.body)) extraCu += 1;
    }
    const cuNoCard = (this.db.prepare(`SELECT id FROM tickets WHERE host=? AND state='cancel_uncertain'`).all(host) as Array<{ id: string }>)
      .filter((t) => !cuTicketWithCard.has(t.id) && !infTicketIds.has(t.id)).length;
    return inf.length + extraCu + cuNoCard;
  }
  acquireMetaLock(key: string, owner: string, ttlMs = 120_000): boolean {
    return this.tx(() => {
      const now = Date.now();
      const row = this.db.prepare(`SELECT value FROM meta WHERE key=?`).get(key) as { value: string } | undefined;
      if (row) {
        try {
          const parsed = JSON.parse(row.value) as { owner?: string; expires_at?: number };
          if (parsed.owner && parsed.owner !== owner && typeof parsed.expires_at === 'number' && parsed.expires_at > now) return false;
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
      try {
        const parsed = JSON.parse(row.value) as { owner?: string };
        if (parsed.owner === owner) this.db.prepare(`DELETE FROM meta WHERE key=?`).run(key);
      } catch {
        this.db.prepare(`DELETE FROM meta WHERE key=?`).run(key);
      }
    });
  }
  isMetaLockHeld(key: string, owner: string): boolean {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key=?`).get(key) as { value: string } | undefined;
    if (!row) return false;
    try {
      const parsed = JSON.parse(row.value) as { owner?: string; expires_at?: number };
      return parsed.owner === owner && typeof parsed.expires_at === 'number' && parsed.expires_at > Date.now();
    } catch { return false; }
  }
  renewMetaLock(key: string, owner: string, ttlMs = 120_000): boolean {
    return this.tx(() => {
      const now = Date.now();
      const row = this.db.prepare(`SELECT value FROM meta WHERE key=?`).get(key) as { value: string } | undefined;
      if (!row) return false;
      try {
        const parsed = JSON.parse(row.value) as { owner?: string; expires_at?: number };
        if (parsed.owner !== owner || typeof parsed.expires_at !== 'number' || parsed.expires_at <= now) return false;
        this.db.prepare(`UPDATE meta SET value=? WHERE key=?`).run(JSON.stringify({ owner, expires_at: now + ttlMs }), key);
        return true;
      } catch { return false; }
    });
  }
  isProcessLockLive(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const lock = raw as { pid?: unknown; expires_at?: unknown };
    const pid = Number(lock.pid);
    const expiresAt = Number(lock.expires_at);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
  }
  stopIntentKey(ticketId: string): string { return `stop_intent:${ticketId}`; }
  isStopIntentLive(ticketId: string): boolean {
    return this.isProcessLockLive(this.getMetaJson(this.stopIntentKey(ticketId)));
  }
  setWorktreeQuarantine(host: string, worktree: string, branch: string, ttlMs = 90_000): void {
    const wt = normWtKey(worktree);
    const key = `wt_quarantine:${host}:${pathHash(`${wt}\0${branch}`)}`;
    this.tx(() => {
      this.db.prepare(`INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
        .run(key, JSON.stringify({ host, wt, branch, expires_at: Date.now() + ttlMs }));
    });
  }
  hasWorktreeQuarantine(host: string, worktree: string, branch: string): boolean {
    const wt = normWtKey(worktree), now = Date.now();
    const rows = this.db.prepare(`SELECT key, value FROM meta WHERE key LIKE 'wt_quarantine:%'`).all() as Array<{ key: string; value: string }>;
    let blocked = false;
    for (const r of rows) {
      try {
        const p = JSON.parse(r.value) as { host?: string; wt?: string; branch?: string; expires_at?: number };
        if (typeof p.expires_at !== 'number' || p.expires_at <= now) {
          this.db.prepare(`DELETE FROM meta WHERE key=?`).run(r.key);
          continue;
        }
        if (p.host === host && (p.wt === wt || (branch && p.branch === branch))) blocked = true;
      } catch {
        this.db.prepare(`DELETE FROM meta WHERE key=?`).run(r.key);
      }
    }
    return blocked;
  }
  hasInflight(ticketId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 AS x FROM dispatches WHERE ticket_id=? AND finished_at IS NULL AND state IN ('launching','running','inflight') LIMIT 1`).get(ticketId));
  }
  /** 剔除噪声事件后的审计总条数，以及本地自然日（tzOffsetMin 或本机时区）今日条数。 */
  bulletinCounts(noiseEvents: string[], tzOffsetMin?: number): { total: number; today: number } {
    const noise = [...new Set(noiseEvents.filter((e) => typeof e === 'string' && e.length > 0))];
    const clause = noise.length ? ` WHERE event_type NOT IN (${noise.map(() => '?').join(',')})` : '';
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM audit_log${clause}`).get(...noise) as { c: number } | undefined)?.c ?? 0);
    const off = tzOff(new Date(), tzOffsetMin);
    const key = localDayKey(Date.now(), off);
    const startMs = localDayStartMs(key, off);
    const start = new Date(startMs).toISOString();
    const end = new Date(startMs + 86_400_000).toISOString();
    const today = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM audit_log${clause}${clause ? ' AND' : ' WHERE'} created_at>=? AND created_at<?`).get(...noise, start, end) as { c: number } | undefined)?.c ?? 0);
    return { total, today };
  }
  /** 缓存键：本地自然日 + 已完结派发数 + 最大审计序号 + 票据 state/head_sha 摘要。 */
  scorecardSig(opts?: { tzOffsetMin?: number }): string {
    const now = new Date();
    const day = localDayKey(now.getTime(), tzOff(now, opts?.tzOffsetMin));
    const done = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM dispatches WHERE finished_at IS NOT NULL`).get() as { c: number } | undefined)?.c ?? 0);
    const seq = Number((this.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM audit_log`).get() as { s: number } | undefined)?.s ?? 0);
    const tickets = this.db.prepare(`SELECT id, state, head_sha FROM tickets ORDER BY id`).all() as Array<{ id: string; state: string; head_sha: string | null }>;
    const digest = fnv1a(tickets.map((t) => `${t.id}:${t.state}:${t.head_sha ?? ''}`).join('\n'));
    return `${day}:${done}:${seq}:${digest}`;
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
    this.tx(() => { this.db.prepare(`INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, json); });
  }
  /** 按本地自然日聚合。权重保持可靠 35、低返工 25、复核质量 25、效率 15。基建只认结构化 error_code。 */
  scorecardHistory(days = 7, nowDate = new Date(), opts?: { host?: string; tzOffsetMin?: number }): ModelScoreDay[] {
    const n = Math.max(0, Math.floor(days));
    const off = tzOff(nowDate, opts?.tzOffsetMin);
    const endKey = localDayKey(nowDate.getTime(), off);
    const endStart = localDayStartMs(endKey, off);
    const startMs = endStart - (n - 1) * 86_400_000;
    const endExMs = endStart + 86_400_000;
    const hostFilter = opts?.host && opts.host !== 'all' ? opts.host : null;
    const round1 = (x: number) => Math.round(x * 10) / 10;
    const startIso = new Date(startMs).toISOString(), endExIso = new Date(endExMs).toISOString();
    type Row = { dispatch_id: string; ticket_id: string; revision: number; role: string; executor: string; state: string; error_code: string | null; created_at: string; finished_at: string; model_version: string | null; thinking: string | null; head_sha: string | null; duration_ms: number | null; host: string };
    const hostSql = hostFilter ? ' AND host=?' : '';
    const hostArgs = hostFilter ? [hostFilter] : [];
    const rows: Row[] = n ? this.db.prepare(`SELECT dispatch_id, ticket_id, revision, role, executor, state, error_code, created_at, finished_at, model_version, thinking, head_sha, duration_ms, host
      FROM dispatches WHERE finished_at IS NOT NULL AND state!='cancelled' AND finished_at>=? AND finished_at<?${hostSql}`).all(startIso, endExIso, ...hostArgs) as Row[] : [];
    const implSeq = new Map<string, string[]>();
    for (const x of this.db.prepare(`SELECT ticket_id, revision, created_at FROM dispatches WHERE role='impl' ORDER BY created_at`).all() as Array<{ ticket_id: string; revision: number; created_at: string }>) {
      const k = `${x.ticket_id}:${x.revision}`, list = implSeq.get(k) ?? [];
      list.push(x.created_at); implSeq.set(k, list);
    }
    const failHeads = new Map<string, Array<{ head: string | null; ts: string }>>();
    const reviewHeads = new Map<string, Set<string>>();
    const completedRev = new Set<string>();
    const verdictInvalidIds = new Set<string>();
    const verdictHead = new Map<string, string>();
    const cleanCommitTickets = new Set<string>();
    const cleanCommitDispatches = new Set<string>();
    type Override = { ticket: string; head: string | null; preRevs: number[] };
    const overrides: Override[] = [];
    const revRevsByHead = new Map<string, Set<number>>();
    const rehabDispatchIds = new Set<string>();
    const addHead = (k: string, head: string) => {
      const set = reviewHeads.get(k) ?? new Set<string>();
      set.add(head); reviewHeads.set(k, set);
    };
    const ticketState = new Map<string, { state: string; rev: number; base: string }>();
    for (const tk of this.db.prepare(`SELECT id, state, revision, base_sha FROM tickets`).all() as Array<{ id: string; state: string; revision: number; base_sha: string }>) ticketState.set(tk.id, { state: tk.state, rev: tk.revision, base: tk.base_sha });
    type Pay = { head?: unknown; head_sha?: unknown; target_head_sha?: unknown; verdict_invalid?: unknown; revision?: unknown; pre_revision?: unknown; executors?: unknown };
    const boundExecs = new Map<string, string[]>();
    for (const a of this.db.prepare(`SELECT a.ticket_id, a.dispatch_id, a.event_type, a.summary, a.payload_json, a.created_at, rd.revision AS rev FROM audit_log a LEFT JOIN dispatches rd ON rd.dispatch_id=a.dispatch_id WHERE a.event_type IN ('review_verdict','gate_reject','owner_override','review_error','review_bound')`).all() as Array<{ ticket_id: string; dispatch_id: string | null; event_type: string; summary: string; payload_json: string; created_at: string; rev: number | null }>) {
      let p: Pay = {};
      try { p = JSON.parse(a.payload_json) as Pay; } catch { /* 坏载荷不参与计分 */ }
      const rev = a.rev;
      const k = rev == null ? '' : `${a.ticket_id}:${rev}`;
      if (a.event_type === 'review_verdict' && rev != null) {
        completedRev.add(k);
        if (isHead(p.head)) {
          addHead(k, p.head);
          if (a.dispatch_id) verdictHead.set(a.dispatch_id, p.head);
          const rset = revRevsByHead.get(`${a.ticket_id}:${p.head}`) ?? new Set<number>();
          rset.add(rev); revRevsByHead.set(`${a.ticket_id}:${p.head}`, rset);
        }
        if (a.summary.includes(':fail')) {
          const list = failHeads.get(k) ?? [];
          list.push({ head: isHead(p.head) ? p.head : null, ts: a.created_at }); failHeads.set(k, list);
        }
        if (a.dispatch_id && p.verdict_invalid === true) verdictInvalidIds.add(a.dispatch_id);
      } else if (a.event_type === 'review_error' && a.dispatch_id && p.verdict_invalid === true) {
        verdictInvalidIds.add(a.dispatch_id);
      } else if (a.event_type === 'gate_reject' && a.summary === 'clean_commit') {
        cleanCommitTickets.add(a.ticket_id);
        if (a.dispatch_id) cleanCommitDispatches.add(a.dispatch_id);
      } else if (a.event_type === 'owner_override') {
        const head = isHead(a.summary) ? a.summary : isHead(p.head) ? p.head : isHead(p.head_sha) ? p.head_sha : isHead(p.target_head_sha) ? p.target_head_sha : null;
        const preRevs: number[] = [];
        if (typeof p.pre_revision === 'number' && Number.isFinite(p.pre_revision)) preRevs.push(p.pre_revision);
        if (typeof p.revision === 'number' && Number.isFinite(p.revision)) preRevs.push(p.revision - 1);
        overrides.push({ ticket: a.ticket_id, head, preRevs });
      } else if (a.event_type === 'review_bound') {
        const head = isHead(p.head_sha) ? p.head_sha : isHead(p.head) ? p.head : null;
        const execs = Array.isArray(p.executors) ? p.executors.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
        if (head && execs.length) boundExecs.set(`${a.ticket_id}:${head}`, execs);
      }
    }
    const infraOf = (r: { error_code: string | null; state: string }): 'timeout' | 'slots' | 'turns' | 'quota' | 'spawn' | null => {
      if (r.error_code === 'QUOTA_FREEZE' || r.state === 'quota') return 'quota';
      if (r.error_code === 'INFRA_SLOTS_FULL') return 'slots';
      if (r.error_code === 'SPAWN_FAIL') return 'spawn';
      if (r.error_code === 'INFRA_TIMEOUT' || r.error_code === 'CANCEL_UNKNOWN' || r.state === 'unknown') return 'timeout';
      return null;
    };
    type Seat = { inflight: boolean; latestRid: number; latestState: string | null };
    const seats = new Map<string, Map<string, Seat>>();
    const headSeats = new Map<string, Map<string, Seat>>();
    const touchSeat = (bucket: Map<string, Seat>, executor: string, rid: number, state: string, finishedAt: string | null): void => {
      const seat = bucket.get(executor) ?? { inflight: false, latestRid: -1, latestState: null };
      if (!finishedAt) seat.inflight = true;
      else if (rid >= seat.latestRid) { seat.latestRid = rid; seat.latestState = state; }
      bucket.set(executor, seat);
    };
    for (const r of this.db.prepare(`SELECT rowid AS rid, dispatch_id, ticket_id, revision, executor, state, error_code, finished_at, head_sha, target_dispatch_id FROM dispatches WHERE role='review'`).all() as Array<{ rid: number; dispatch_id: string; ticket_id: string; revision: number; executor: string; state: string; error_code: string | null; finished_at: string | null; head_sha: string | null; target_dispatch_id: string | null }>) {
      const vHead = verdictHead.get(r.dispatch_id) ?? (isHead(r.head_sha) ? r.head_sha : null);
      if (r.target_dispatch_id && overrides.some((o) => o.ticket === r.ticket_id && (o.head ? o.head === vHead : o.preRevs.includes(r.revision)))) {
        rehabDispatchIds.add(r.target_dispatch_id);
      }
      if (r.state === 'cancelled' || infraOf(r)) continue;
      const k = `${r.ticket_id}:${r.revision}`;
      const bucket = seats.get(k) ?? new Map<string, Seat>();
      touchSeat(bucket, r.executor, r.rid, r.state, r.finished_at);
      if (r.finished_at && (r.state === 'pass' || r.state === 'fail' || r.state === 'ask')) {
        completedRev.add(k);
        if (isHead(r.head_sha)) addHead(k, r.head_sha);
      }
      seats.set(k, bucket);
      if (vHead) {
        const hk = `${k}:${vHead}`;
        const hb = headSeats.get(hk) ?? new Map<string, Seat>();
        touchSeat(hb, r.executor, r.rid, r.state, r.finished_at);
        if (isHead(vHead)) addHead(k, vHead);
        headSeats.set(hk, hb);
      }
    }
    const recoveredRev = new Set<string>();
    for (const [k, bucket] of seats) {
      if (bucket.size <= 1) continue;
      let allPass = true;
      for (const seat of bucket.values()) {
        if (seat.inflight || seat.latestState !== 'pass') { allPass = false; break; }
      }
      if (allPass) recoveredRev.add(k);
    }
    for (const r of rows) {
      const k = `${r.ticket_id}:${r.revision}`;
      if ((seats.get(k)?.size ?? 0) > 1) continue;
      const tk = ticketState.get(r.ticket_id);
      if ((r.role === 'review' && r.state === 'pass') || ((tk?.state === 'ready_to_merge' || tk?.state === 'merged') && r.revision === tk.rev)) recoveredRev.add(k);
    }
    const implFailed = (r: Row): boolean => {
      const k = `${r.ticket_id}:${r.revision}`, fails = failHeads.get(k);
      if (!fails?.length) return false;
      if (r.head_sha) return fails.some((f) => f.head === r.head_sha);
      const nextAt = (implSeq.get(k) ?? []).find((t) => t > r.created_at) ?? '9999';
      return fails.some((f) => f.ts >= r.finished_at && f.ts < nextAt);
    };
    const rehabOf = (r: Row): boolean => {
      if (r.role !== 'impl') return false;
      if (rehabDispatchIds.has(r.dispatch_id)) return true;
      for (const o of overrides) {
        if (o.ticket !== r.ticket_id) continue;
        if (o.head) {
          if (r.head_sha && o.head === r.head_sha) return true;
          if (!isHead(r.head_sha) && (o.preRevs.includes(r.revision) || (revRevsByHead.get(`${r.ticket_id}:${o.head}`)?.has(r.revision) ?? false))) return true;
          continue;
        }
        if (o.preRevs.includes(r.revision)) return true;
      }
      return false;
    };
    const overturned = (r: Row): boolean => {
      if (r.role !== 'review' || r.state !== 'fail') return false;
      const vHead = verdictHead.get(r.dispatch_id) ?? (isHead(r.head_sha) ? r.head_sha : null);
      for (const o of overrides) {
        if (o.ticket !== r.ticket_id) continue;
        if (o.head) {
          if (vHead && o.head === vHead) return true;
          continue;
        }
        if (o.preRevs.includes(r.revision)) return true;
      }
      return false;
    };
    type Agg = { exec: string; host: string; label: string; legacy: boolean; mv: string | null; th: string | null; impl: number; review: number; total: number; reliable: number; rework: number; quality: number; intercepts: number; passes: number; dur: number[]; infra: { timeout: number; slots: number; turns: number; quota: number; spawn: number } };
    const byDay = new Map<string, Map<string, Agg>>();
    const dayLabels = new Map<string, Map<string, Set<string>>>();
    const accepted = new Set(['ready_to_merge', 'merged', 'merging']);
    for (const r of rows) {
      const finMs = Date.parse(r.finished_at);
      const day = Number.isFinite(finMs) ? localDayKey(finMs, off) : String(r.finished_at).slice(0, 10);
      let bucket = byDay.get(day);
      if (!bucket) { bucket = new Map(); byDay.set(day, bucket); }
      const mv = r.model_version?.trim() || null, th = r.thinking?.trim() || null;
      const baseLabel = mv ? (th ? `${mv} · ${th}` : mv) : (th ? `${r.executor} · ${th}` : r.executor);
      const host = r.host || 'local';
      const bKey = `${host}\0${r.executor}\0${baseLabel}`;
      let dl = dayLabels.get(day); if (!dl) { dl = new Map(); dayLabels.set(day, dl); }
      const exSet = dl.get(baseLabel) ?? new Set<string>(); exSet.add(r.executor); dl.set(baseLabel, exSet);
      let a = bucket.get(bKey);
      if (!a) { a = { exec: r.executor, host, label: baseLabel, legacy: !mv, mv, th, impl: 0, review: 0, total: 0, reliable: 0, rework: 0, quality: 0, intercepts: 0, passes: 0, dur: [], infra: { timeout: 0, slots: 0, turns: 0, quota: 0, spawn: 0 } }; bucket.set(bKey, a); }
      if (r.role === 'review') a.review += 1; else a.impl += 1;
      const inf = infraOf(r);
      if (inf) { a.infra[inf] += 1; continue; }
      a.total += 1;
      if (r.state !== 'error' && r.state !== 'void' && r.state !== 'unknown') a.reliable += 1;
      if (r.role === 'review') {
        if (r.state === 'fail') a.intercepts += 1;
        else if (r.state === 'pass') a.passes += 1;
      }
      const failed = r.role === 'impl' && implFailed(r);
      const badErr = r.state === 'error' || r.state === 'void';
      const rework = r.role === 'review' ? badErr : failed || badErr;
      if (rework) a.rework += 1;
      const k = `${r.ticket_id}:${r.revision}`, tk = ticketState.get(r.ticket_id), st = tk?.state;
      const revFails = (failHeads.get(k) ?? []).length;
      const rehabbed = rehabOf(r);
      const sameBase = isHead(r.head_sha) && !!tk && r.head_sha === tk.base;
      const zero = r.role === 'impl' && (cleanCommitDispatches.has(r.dispatch_id) || (cleanCommitTickets.has(r.ticket_id) && (!isHead(r.head_sha) || sameBase)) || (sameBase && st !== 'merged'));
      const seen = isHead(r.head_sha) ? (reviewHeads.get(k)?.has(r.head_sha) ?? false) : completedRev.has(k);
      const ticketAccepted = !!tk && r.revision === tk.rev && accepted.has(tk.state);
      const unreviewed = r.role === 'impl' && !rehabbed && !ticketAccepted && !seen;
      const askMid = r.role === 'impl' && r.state === 'ask';
      const hk = isHead(r.head_sha) ? `${k}:${r.head_sha}` : '';
      const headBucket = hk ? headSeats.get(hk) : undefined;
      const headRecovered = headBucket ? [...headBucket.values()].every((s) => !s.inflight && s.latestState === 'pass') : recoveredRev.has(k);
      const multiUnrecovered = headBucket && headBucket.size > 1
        ? !headRecovered
        : (seats.get(k)?.size ?? 0) > 1 && !recoveredRev.has(k);
      const penalized = failed && (st === 'failed' || st === 'stopped' || (!headRecovered && revFails >= 2));
      const expected = isHead(r.head_sha) ? boundExecs.get(`${r.ticket_id}:${r.head_sha}`) : undefined;
      let roundIncomplete = false;
      if (r.role === 'impl' && expected && expected.length > 1 && !rehabbed && !ticketAccepted) {
        const passed = new Set<string>();
        if (headBucket) for (const [ex, seat] of headBucket) if (!seat.inflight && seat.latestState === 'pass') passed.add(ex);
        roundIncomplete = expected.some((ex) => !passed.has(ex));
      }
      const good = r.role === 'review'
        ? (r.state === 'pass' || r.state === 'fail' || r.state === 'ask') && !verdictInvalidIds.has(r.dispatch_id) && !overturned(r)
        : !badErr && !zero && !unreviewed && !askMid && !roundIncomplete && ((!multiUnrecovered && !penalized) || rehabbed);
      if (good) a.quality += 1;
      // 每行只累计本次派发的耗时，旧回执用该派发自己的起止时间兜底。
      const dur = r.duration_ms == null ? (Date.parse(r.finished_at) - Date.parse(r.created_at)) / 1000 : Number(r.duration_ms) / 1000;
      if (Number.isFinite(dur) && dur >= 0) a.dur.push(dur);
    }
    const out: ModelScoreDay[] = [];
    const prev = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      const key = localDayKey(endStart - (n - 1 - i) * 86_400_000, off), label = key.slice(5), live = i === n - 1, execs = byDay.get(key);
      if (!execs?.size) { out.push({ key, label, live, avg: 0, runs: 0, first_pass: 0, models: [] }); continue; }
      const models: ModelScoreItem[] = [];
      let runs = 0, rework = 0, weighted = 0;
      for (const [bKey, a] of execs) {
        const dupExec = (dayLabels.get(key)?.get(a.label)?.size ?? 0) > 1;
        const id = dupExec && !a.legacy ? `${a.label} · ${a.exec}` : a.label;
        const infra_fails = a.infra.timeout + a.infra.slots + a.infra.turns + a.infra.quota + a.infra.spawn;
        const infra_rate = round1(100 * infra_fails / Math.max(1, a.total + infra_fails));
        let score = 0, rel = 0, low_rev = 0, quality = 0, eff = 0, avg_dur_s = 0, delta = 0, first_pass_rate = 0, final_pass_rate = 0;
        if (a.total > 0) {
          rel = round1(35 * (a.reliable / a.total));
          low_rev = round1(25 * Math.max(0, 1 - a.rework / a.total));
          quality = round1(25 * (a.quality / a.total));
          eff = 12;
          if (a.dur.length) {
            avg_dur_s = round1(a.dur.reduce((s, x) => s + x, 0) / a.dur.length);
            const [fast, slow] = a.review > 0 && a.impl === 0 ? [90, 480] : [180, 900];
            eff = avg_dur_s <= fast ? 15 : avg_dur_s >= slow ? 6 : round1(15 - (avg_dur_s - fast) * 9 / (slow - fast));
          }
          score = round1(rel + low_rev + quality + eff);
          const before = prev.get(bKey);
          delta = before === undefined ? 0 : round1(score - before);
          prev.set(bKey, score);
          first_pass_rate = round1(100 * (a.total - a.rework) / a.total);
          final_pass_rate = round1(100 * a.quality / a.total);
          runs += a.total; rework += a.rework; weighted += score * a.total;
        }
        models.push({ id, executor: a.exec, legacy: a.legacy, intercepts: a.intercepts, passes: a.passes, role: a.impl && a.review ? '编码 · 复核' : a.review ? '独立复核' : '编码', score, delta, rel, low_rev, quality, eff, runs: a.total, rework: a.rework, avg_dur_s, host: a.host, model_version: a.mv, thinking: a.th, first_pass_rate, final_pass_rate, infra_fails, infra_rate, infra_breakdown: a.infra });
      }
      models.sort((x, y) => y.score - x.score || x.id.localeCompare(y.id));
      out.push({ key, label, live, avg: runs ? round1(weighted / runs) : 0, runs, first_pass: runs ? round1(100 * (runs - rework) / runs) : 0, models });
    }
    return out;
  }
}
