import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as SqliteDatabaseSync } from 'node:sqlite';
import { loadConfig } from './config.ts';
import { resolveDbPath } from './store.ts';
import type { NotifyMode } from './types.ts';

let sqliteMod: typeof import('node:sqlite') | undefined;
const loadSqlite = (): typeof import('node:sqlite') => sqliteMod ?? (sqliteMod = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite'));
const FLYING = new Set(['queued', 'launching', 'running', 'reviewing', 'ready_to_merge', 'merging']);
const ALERT_STATES = new Set(['waiting_human', 'ready_to_merge', 'failed', 'merged']);
/** `milestone`: a single ticket reaching `ready_to_merge`/`merged` is progress, not a reason to wake the main session. */
const MILESTONE_ALERT_STATES = new Set(['failed']);
const FINAL_STATES = new Set(['merged', 'stopped']);
const GIT_PINS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE'];
export const NOTIFY_MODES = new Set<NotifyMode>(['quiet', 'milestone', 'verbose']);

export type WatchCard = { id: string; ticket_id: string; title: string };
/** `waveOf` is filled from the `wave` column and `scoped` is set when the watcher follows the campaign plan only. */
export type WatchSnapshot = { tickets: Map<string, string>; waveOf: Map<string, number>; campaignOf: Map<string, string>; scoped: boolean; openCards: Set<string>; flying: number; failed: number; merged: number; done: number; total: number; cards: WatchCard[] };
/** `campaign` is set only when more than one campaign is in play, so the single-campaign payload stays byte-identical. */
export type WatchEvent =
  | { type: 'new_card'; id: string }
  | { type: 'state_change'; id: string; from: string | null; to: string }
  | { type: 'all_idle'; flying: number }
  | { type: 'wave_done'; wave: number; total: number; campaign?: string }
  | { type: 'campaign_done'; total: number; campaign?: string };
export type WatchDetectOpts = { alertStates?: ReadonlySet<string>; finalStates?: boolean };
type ExistingWake = { cards: string[]; ready: string[] };
type WatchRunOpts = { cwd: string; intervalMs: number; timeoutSec: number; ignoreExisting: boolean; jsonOnly: boolean; notifyMode: NotifyMode };

const emptySnapshot = (): WatchSnapshot => ({ tickets: new Map(), waveOf: new Map(), campaignOf: new Map(), scoped: false, openCards: new Set(), flying: 0, failed: 0, merged: 0, done: 0, total: 0, cards: [] });
const text = (v: unknown): string => (v == null ? '' : String(v));
const isLockError = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false;
  const r = err as { errcode?: unknown; code?: unknown; message?: unknown };
  return r.errcode === 5 || r.errcode === 6 || r.code === 'ERR_SQLITE_BUSY' || r.code === 'ERR_SQLITE_LOCKED' || (typeof r.message === 'string' && /busy|locked/i.test(r.message));
};
const arg = (argv: readonly string[], key: string, fb: string): string => {
  const i = argv.indexOf(key), next = i >= 0 ? argv[i + 1] : undefined;
  return next && !next.startsWith('--') ? next : fb;
};

/** `--notify-mode` wins, then `hooks.notify_mode` of the workspace config, then the default `milestone`. */
export function resolveNotifyMode(argv: readonly string[], cfgMode?: NotifyMode): NotifyMode {
  const flag = arg(argv, '--notify-mode', '');
  if (NOTIFY_MODES.has(flag as NotifyMode)) return flag as NotifyMode;
  return NOTIFY_MODES.has(cfgMode as NotifyMode) ? (cfgMode as NotifyMode) : 'milestone';
}
const cfgNotifyMode = (cwd: string): NotifyMode | undefined => {
  try { return loadConfig(cwd).hooks.notify_mode; } catch { return undefined; }
};

function resolveWatchDb(cwd: string): string | null {
  const envDb = process.env.HUFU_DB_PATH?.trim();
  if (envDb) return path.resolve(envDb);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_PINS) delete env[key];
  try {
    const common = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env, cwd }).trim();
    if (common) return path.join(path.resolve(cwd, common), 'hufu', 'hufu.sqlite');
  } catch {}
  return resolveDbPath(undefined, cwd);
}

type CampaignScope = { ids: Set<string> | null; campaignOf: Map<string, string>; strict: boolean };
/** 过渡期降级：无 campaigns 表或空表时读 meta['campaign_plan']，口径与旧版一致。 */
function legacyScope(db: SqliteDatabaseSync): CampaignScope {
  const campaignOf = new Map<string, string>();
  try {
    const row = db.prepare(`SELECT value FROM meta WHERE key='campaign_plan'`).get() as { value?: unknown } | undefined;
    const plan = JSON.parse(String(row?.value ?? 'null')) as { ticket_ids?: unknown; campaign_id?: unknown } | null;
    const ids = plan?.ticket_ids;
    if (!Array.isArray(ids) || !ids.length) return { ids: null, campaignOf, strict: false };
    const list = ids.filter((id): id is string => typeof id === 'string');
    if (typeof plan?.campaign_id === 'string' && plan.campaign_id) for (const id of list) campaignOf.set(id, plan.campaign_id);
    return { ids: list.length ? new Set(list) : null, campaignOf, strict: false };
  } catch { return { ids: null, campaignOf, strict: false }; }
}
/**
 * 只读定范围：优先 campaigns 表（默认全部活跃战役，`--campaign <cid>` 只跟那一场）。
 * 范围 = 计划名单 ∪ 票上实际归属该战役的票：计划不带名单的战役不会退化成读全仓，也不会被默认多战役监视漏掉。
 * 显式 `--campaign` 是严格范围（那一场没票就只跟那一场的空范围，绝不因别的战役的卡被提前唤醒）；
 * 表缺失/为空/损坏，或指定的战役不存在时，优雅降级读 meta['campaign_plan']，绝不因读库失败静音值守。
 */
function campaignScope(db: SqliteDatabaseSync, filter: string | undefined, owned: ReadonlyMap<string, string>): CampaignScope {
  try {
    const has = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaigns'`).get();
    const rows = has ? (db.prepare(`SELECT id, status, plan_json FROM campaigns`).all() as Array<Record<string, unknown>>) : [];
    const picked = rows.filter((row) => (filter ? text(row['id']) === filter : text(row['status']) === 'active'));
    if (rows.length && (!filter || picked.length)) {
      const ids = new Set<string>(), campaignOf = new Map<string, string>(), campaigns = new Set(picked.map((row) => text(row['id'])));
      for (const [id, cid] of owned) if (campaigns.has(cid)) { ids.add(id); campaignOf.set(id, cid); }
      for (const row of picked) {
        const cid = text(row['id']);
        let list: unknown;
        try { list = (JSON.parse(String(row['plan_json'])) as { ticket_ids?: unknown } | null)?.ticket_ids; } catch { list = undefined; }
        if (!Array.isArray(list)) continue;
        for (const id of list) {
          if (typeof id !== 'string' || !id) continue;
          const actual = owned.get(id);
          // 已有真实战役归属的票不准被另一场战役的名单拉走；计划名单仅兜底无归属旧票。
          if (actual && actual !== cid) continue;
          ids.add(id);
          if (!campaignOf.has(id)) campaignOf.set(id, cid);
        }
      }
      const hasScoped = Boolean(filter) || picked.length > 0;
      return { ids: ids.size ? ids : hasScoped ? new Set<string>() : null, campaignOf, strict: hasScoped };
    }
  } catch { /* 表缺失或结构异常：走过渡期降级 */ }
  return legacyScope(db);
}

function readOpen(db: SqliteDatabaseSync, filter?: string): WatchSnapshot {
  const snap = emptySnapshot();
  const cols = (db.prepare(`PRAGMA table_info(tickets)`).all() as Array<{ name: unknown }>).map((col) => text(col.name));
  const hasWave = cols.includes('wave'), hasCampaign = cols.includes('campaign_id');
  const rows = db.prepare(`SELECT id, state${hasWave ? ', wave' : ''}${hasCampaign ? ', campaign_id' : ''} FROM tickets`).all() as Array<Record<string, unknown>>;
  const owned = new Map<string, string>();
  for (const row of rows) if (hasCampaign && text(row['id'])) owned.set(text(row['id']), text(row['campaign_id']));
  const scope = campaignScope(db, filter, owned), plan = scope.ids;
  const scoped = new Map<string, string>();
  for (const row of rows) {
    const id = text(row['id']), state = text(row['state']);
    if (!id) continue;
    snap.tickets.set(id, state);
    snap.waveOf.set(id, Number(row['wave']) || 1);
    // 票上已有的实际战役归属优先，计划名单仅兜底无归属旧票。
    const actualCampaign = hasCampaign ? text(row['campaign_id']) : '';
    snap.campaignOf.set(id, actualCampaign || scope.campaignOf.get(id) || '');
    if (plan?.has(id)) scoped.set(id, state);
  }
  // With a campaign plan only its tickets decide waves and the final state: a queued later wave or a failed
  // ticket left by the previous campaign never hides that this campaign's lowest wave just finished.
  // A plan naming no known ticket scopes nothing (that would mute the watcher) — unless the caller asked for
  // one campaign explicitly, where widening to the whole library would wake on another campaign's business.
  if (plan && (scoped.size || scope.strict)) { snap.tickets = scoped; snap.scoped = true; }
  for (const [id, state] of snap.tickets) {
    snap.total += 1;
    if (FLYING.has(state)) snap.flying += 1;
    else if (state === 'failed') snap.failed += 1;
    if (state === 'merged') snap.merged += 1;
    if (FINAL_STATES.has(state)) snap.done += 1;
  }
  for (const row of db.prepare('SELECT id, ticket_id, title FROM cards WHERE decision IS NULL').all()) {
    const id = text(row['id']), ticketId = text(row['ticket_id']);
    // 卡与票同一战役范围：别的战役的待裁决卡不会进入本场的 openCards 把值守提前唤醒。
    if (!id || (snap.scoped && !snap.tickets.has(ticketId))) continue;
    snap.openCards.add(id); snap.cards.push({ id, ticket_id: ticketId, title: text(row['title']) });
  }
  return snap;
}

/** (campaign, wave) keys whose every ticket of the snapshot landed in a final state (merged / stopped). */
const doneWaves = (s: WatchSnapshot): Map<string, Set<number>> => {
  const done = new Map<string, Set<number>>(), open = new Map<string, Set<number>>();
  for (const [id, state] of s.tickets) {
    const key = s.campaignOf.get(id) ?? '', wave = s.waveOf.get(id) ?? 1, target = FINAL_STATES.has(state) ? done : open;
    const set = target.get(key) ?? new Set<number>();
    set.add(wave); target.set(key, set);
  }
  for (const [key, waves] of open) for (const w of waves) done.get(key)?.delete(w);
  return done;
};
/** 某场战役在快照里的票数与终态票数。 */
const keyStats = (s: WatchSnapshot, key: string): { total: number; done: number; waves: number[] } => {
  let total = 0, done = 0;
  const waves = new Set<number>();
  for (const [id, state] of s.tickets) {
    if ((s.campaignOf.get(id) ?? '') !== key) continue;
    total += 1;
    if (FINAL_STATES.has(state)) done += 1;
    waves.add(s.waveOf.get(id) ?? 1);
  }
  return { total, done, waves: [...waves] };
};
export function readWatchSnapshot(dbPath: string, campaign?: string): WatchSnapshot | null {
  if (!dbPath || !fs.existsSync(dbPath)) return emptySnapshot();
  const { DatabaseSync } = loadSqlite();
  for (let attempt = 0; attempt < 3; attempt++) {
    let db: SqliteDatabaseSync | undefined;
    try { db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 }); return readOpen(db, campaign); }
    catch (err) { if (!isLockError(err) || attempt === 2) return null; }
    finally { try { db?.close(); } catch {} }
  }
  return null;
}

export function detectWatchEvents(base: WatchSnapshot, cur: WatchSnapshot, opts: WatchDetectOpts = {}): WatchEvent[] {
  const alert = opts.alertStates ?? ALERT_STATES, events: WatchEvent[] = [];
  for (const id of cur.openCards) if (!base.openCards.has(id)) events.push({ type: 'new_card', id });
  for (const [id, state] of cur.tickets) {
    const prev = base.tickets.get(id);
    if (state !== prev && alert.has(state)) events.push({ type: 'state_change', id, from: prev ?? null, to: state });
  }
  if (base.flying > 0 && cur.flying === 0) events.push({ type: 'all_idle', flying: 0 });
  // 整波完成: only the lowest wave that was still open counts, whether or not later waves are still queued.
  // A later wave landing first (W1 running, every W2 ticket stopped early) is not a milestone and never ends the watch.
  // 波次键按 (campaign_id, wave) 隔离：两场战役各自的 W1 互不冒充对方的里程碑。
  if (opts.finalStates) {
    const before = doneWaves(base), after = doneWaves(cur);
    for (const key of [...new Set([...base.tickets].map(([id]) => base.campaignOf.get(id) ?? ''))].sort()) {
      const openWaves = keyStats(base, key).waves.filter((w) => !before.get(key)?.has(w));
      const lowest = openWaves.length ? Math.min(...openWaves) : null;
      if (lowest != null && after.get(key)?.has(lowest)) {
        const total = [...cur.tickets].filter(([id]) => (cur.campaignOf.get(id) ?? '') === key && (cur.waveOf.get(id) ?? 1) === lowest).length;
        events.push(key ? { type: 'wave_done', wave: lowest, total, campaign: key } : { type: 'wave_done', wave: lowest, total });
      }
    }
    // 终局: every ticket of that campaign just landed in a final state (merged / stopped).
    for (const key of [...new Set([...cur.tickets].map(([id]) => cur.campaignOf.get(id) ?? ''))].sort()) {
      const now = keyStats(cur, key), was = keyStats(base, key);
      if (now.total > 0 && now.done === now.total && was.done < was.total) events.push(key ? { type: 'campaign_done', total: now.total, campaign: key } : { type: 'campaign_done', total: now.total });
    }
  }
  return events;
}

/** Wake reason for tickets that were already waiting when the watcher started. `milestone` only counts open cards. */
function existingWake(snap: WatchSnapshot, mode: NotifyMode): ExistingWake | null {
  const cards = [...snap.openCards];
  const ready = mode === 'verbose' ? [...snap.tickets].filter(([, s]) => s === 'ready_to_merge').map(([id]) => id) : [];
  return cards.length || ready.length ? { cards, ready } : null;
}
const detect = (base: WatchSnapshot, cur: WatchSnapshot, mode: NotifyMode): WatchEvent[] =>
  mode === 'milestone' ? detectWatchEvents(base, cur, { alertStates: MILESTONE_ALERT_STATES, finalStates: true }) : detectWatchEvents(base, cur);

const emit = (human: string, json: unknown, jsonOnly: boolean) => { if (!jsonOnly) console.log(human); console.log(JSON.stringify(json)); };
const emitExisting = (hit: ExistingWake, jsonOnly: boolean) => emit(`【虎符 · 到态唤醒】[hufu-watch] IMMEDIATE cards=${hit.cards.length} ready=${hit.ready.length}`, { event: 'existing', cards: hit.cards, ready_to_merge: hit.ready }, jsonOnly);
const emitWake = (events: WatchEvent[], cur: WatchSnapshot, jsonOnly: boolean) => emit(`【虎符 · 到态唤醒】[hufu-watch] WAKEUP ${events.map((e) => (e.type === 'all_idle' ? 'all_idle:' : wakeTag(e))).join(', ')}`, { event: 'transition', events, flying: cur.flying, openCards: [...cur.openCards] }, jsonOnly);
const emitTimeout = (jsonOnly: boolean) => { console.log(jsonOnly ? JSON.stringify({ event: 'timeout' }) : '[hufu-watch] TIMEOUT'); };
/** 唤醒标签带上战役 id：默认里程碑输出里两场战役各自的 W1 也分得清（单战役无战役 id 时逐字节不变）。 */
export const wakeTag = (e: WatchEvent): string => {
  if (e.type === 'all_idle') return 'all_idle';
  if (e.type === 'campaign_done') return `campaign_done:${e.campaign ? `${e.campaign}:` : ''}${e.total}`;
  if (e.type === 'wave_done') return `wave_done:${e.campaign ? `${e.campaign}:` : ''}W${e.wave}`;
  return `${e.type}:${e.id}`;
};

/**
 * `milestone` shapes the human wake line: only new cards, cleared waves, failures and the final state
 * wake the main session, as exactly three short lines with no raw JSON appended. `--json` is the machine
 * feed (scripts, IDE integrations) and keeps the complete legacy stream — every transition, legacy
 * payload — so a milestone watcher never hides an event from a program. `verbose` keeps the old output.
 */
function emitMilestone(reason: string, cur: WatchSnapshot): void {
  console.log(`【虎符 · 里程碑唤醒】[hufu-watch] MILESTONE ${reason}`);
  console.log(`待拍板 ${cur.openCards.size} · 在飞 ${cur.flying} · 失败 ${cur.failed} · 已合 ${cur.merged}/${cur.total}`);
  console.log('下一步：调用 hufu_board_summary({ compact: true }) 查看详情');
}
const signalReady = () => { const f = process.env.HUFU_WATCH_READY_FILE; if (f) { try { fs.writeFileSync(f, 'ready\n'); } catch {} } };

export async function runWatch(argv: string[]): Promise<number> {
  try {
    const cwd = path.resolve(arg(argv, '--cwd', process.cwd()));
    const jsonOnly = argv.includes('--json');
    const requested = resolveNotifyMode(argv, cfgNotifyMode(cwd));
    if (requested === 'quiet') return 0;
    const opts: WatchRunOpts = {
      cwd,
      notifyMode: requested === 'milestone' && jsonOnly ? 'verbose' : requested,
      intervalMs: Math.max(1000, Number(arg(argv, '--interval', '3000')) || 3000),
      timeoutSec: Math.max(10, Number(arg(argv, '--timeout', '3600')) || 3600),
      ignoreExisting: argv.includes('--ignore-existing'),
      jsonOnly,
    };
    const dbPath = resolveWatchDb(opts.cwd), campaign = arg(argv, '--campaign', '') || undefined;
    const read = (): WatchSnapshot | null => (dbPath ? readWatchSnapshot(dbPath, campaign) : emptySnapshot());
    const milestone = opts.notifyMode === 'milestone';
    const announce = (events: WatchEvent[], cur: WatchSnapshot): void => {
      if (!milestone) { emitWake(events, cur, opts.jsonOnly); return; }
      emitMilestone(events.map(wakeTag).join(' '), cur);
    };
    const announceExisting = (hit: ExistingWake, snap: WatchSnapshot): void => {
      if (!milestone) { emitExisting(hit, opts.jsonOnly); return; }
      emitMilestone(`existing_cards cards=${hit.cards.length}`, snap);
    };
    let base = read();
    if (base && !opts.ignoreExisting) { const hit = existingWake(base, opts.notifyMode); if (hit) { announceExisting(hit, base); return 0; } }
    let armed = base !== null;
    if (armed) signalReady();
    const deadline = Date.now() + opts.timeoutSec * 1000;
    return await new Promise((resolve) => {
      const finish = (fn: () => void) => { clearInterval(timer); try { fn(); } catch {} resolve(0); };
      const timer = setInterval(() => {
        try {
          const cur = read();
          if (cur) {
            if (!base) {
              base = cur;
              if (!opts.ignoreExisting) { const hit = existingWake(base, opts.notifyMode); if (hit) { finish(() => announceExisting(hit, base!)); return; } }
              if (!armed) { armed = true; signalReady(); }
            } else {
              const events = detect(base, cur, opts.notifyMode);
              if (events.length) { finish(() => announce(events, cur)); return; }
              base = cur;
            }
          }
          if (Date.now() >= deadline) finish(() => emitTimeout(opts.jsonOnly));
        } catch { if (Date.now() >= deadline) finish(() => emitTimeout(opts.jsonOnly)); }
      }, opts.intervalMs);
    });
  } catch { return 0; }
}
