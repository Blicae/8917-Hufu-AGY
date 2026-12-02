import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as SqliteDatabaseSync } from 'node:sqlite';
import { resolveDbPath } from './store.ts';

let sqliteMod: typeof import('node:sqlite') | undefined;
const loadSqlite = (): typeof import('node:sqlite') => sqliteMod ?? (sqliteMod = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite'));
const FLYING = new Set(['queued', 'launching', 'running', 'reviewing', 'ready_to_merge', 'merging']);
const ALERT_STATES = new Set(['waiting_human', 'ready_to_merge', 'failed', 'merged']);
const GIT_PINS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE'];

export type WatchCard = { id: string; ticket_id: string; title: string };
export type WatchSnapshot = { tickets: Map<string, string>; openCards: Set<string>; flying: number; cards: WatchCard[] };
export type WatchEvent = { type: 'new_card'; id: string } | { type: 'state_change'; id: string; from: string | null; to: string } | { type: 'all_idle'; flying: number };
export type WatchDetectOpts = { alertStates?: ReadonlySet<string> };
type ExistingWake = { cards: string[]; ready: string[] };
type WatchRunOpts = { cwd: string; intervalMs: number; timeoutSec: number; ignoreExisting: boolean; jsonOnly: boolean };

const emptySnapshot = (): WatchSnapshot => ({ tickets: new Map(), openCards: new Set(), flying: 0, cards: [] });
const text = (v: unknown): string => (v == null ? '' : String(v));
const isLockError = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false;
  const r = err as { errcode?: unknown; code?: unknown; message?: unknown };
  return r.errcode === 5 || r.errcode === 6 || r.code === 'ERR_SQLITE_BUSY' || r.code === 'ERR_SQLITE_LOCKED' || (typeof r.message === 'string' && /busy|locked/i.test(r.message));
};
const arg = (argv: string[], key: string, fb: string): string => {
  const i = argv.indexOf(key), next = i >= 0 ? argv[i + 1] : undefined;
  return next && !next.startsWith('--') ? next : fb;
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

function readOpen(db: SqliteDatabaseSync): WatchSnapshot {
  const tickets = new Map<string, string>(), cards: WatchCard[] = [], openCards = new Set<string>();
  let flying = 0;
  for (const row of db.prepare('SELECT id, state FROM tickets').all()) {
    const id = text(row['id']), state = text(row['state']);
    if (!id) continue;
    tickets.set(id, state);
    if (FLYING.has(state)) flying += 1;
  }
  for (const row of db.prepare('SELECT id, ticket_id, title FROM cards WHERE decision IS NULL').all()) {
    const id = text(row['id']);
    if (id) { openCards.add(id); cards.push({ id, ticket_id: text(row['ticket_id']), title: text(row['title']) }); }
  }
  return { tickets, openCards, flying, cards };
}

export function readWatchSnapshot(dbPath: string): WatchSnapshot | null {
  if (!dbPath || !fs.existsSync(dbPath)) return emptySnapshot();
  const { DatabaseSync } = loadSqlite();
  for (let attempt = 0; attempt < 3; attempt++) {
    let db: SqliteDatabaseSync | undefined;
    try { db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 }); return readOpen(db); }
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
  return events;
}

function existingWake(snap: WatchSnapshot): ExistingWake | null {
  const cards = [...snap.openCards], ready = [...snap.tickets].filter(([, s]) => s === 'ready_to_merge').map(([id]) => id);
  return cards.length || ready.length ? { cards, ready } : null;
}

const emit = (human: string, json: unknown, jsonOnly: boolean) => { if (!jsonOnly) console.log(human); console.log(JSON.stringify(json)); };
const emitExisting = (hit: ExistingWake, jsonOnly: boolean) => emit(`【虎符 · 到态唤醒】[hufu-watch] IMMEDIATE cards=${hit.cards.length} ready=${hit.ready.length}`, { event: 'existing', cards: hit.cards, ready_to_merge: hit.ready }, jsonOnly);
const emitWake = (events: WatchEvent[], cur: WatchSnapshot, jsonOnly: boolean) => emit(`【虎符 · 到态唤醒】[hufu-watch] WAKEUP ${events.map((e) => (e.type === 'all_idle' ? 'all_idle:' : `${e.type}:${e.id}`)).join(', ')}`, { event: 'transition', events, flying: cur.flying, openCards: [...cur.openCards] }, jsonOnly);
const emitTimeout = (jsonOnly: boolean) => { console.log(jsonOnly ? JSON.stringify({ event: 'timeout' }) : '[hufu-watch] TIMEOUT'); };
const signalReady = () => { const f = process.env.HUFU_WATCH_READY_FILE; if (f) { try { fs.writeFileSync(f, 'ready\n'); } catch {} } };

export async function runWatch(argv: string[]): Promise<number> {
  try {
    const opts: WatchRunOpts = {
      cwd: path.resolve(arg(argv, '--cwd', process.cwd())),
      intervalMs: Math.max(1000, Number(arg(argv, '--interval', '3000')) || 3000),
      timeoutSec: Math.max(10, Number(arg(argv, '--timeout', '3600')) || 3600),
      ignoreExisting: argv.includes('--ignore-existing'),
      jsonOnly: argv.includes('--json'),
    };
    const dbPath = resolveWatchDb(opts.cwd);
    const read = (): WatchSnapshot | null => (dbPath ? readWatchSnapshot(dbPath) : emptySnapshot());
    let base = read();
    if (base && !opts.ignoreExisting) { const hit = existingWake(base); if (hit) { emitExisting(hit, opts.jsonOnly); return 0; } }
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
              if (!opts.ignoreExisting) { const hit = existingWake(base); if (hit) { finish(() => emitExisting(hit, opts.jsonOnly)); return; } }
              if (!armed) { armed = true; signalReady(); }
            } else {
              const events = detectWatchEvents(base, cur);
              if (events.length) { finish(() => emitWake(events, cur, opts.jsonOnly)); return; }
              base = cur;
            }
          }
          if (Date.now() >= deadline) finish(() => emitTimeout(opts.jsonOnly));
        } catch { if (Date.now() >= deadline) finish(() => emitTimeout(opts.jsonOnly)); }
      }, opts.intervalMs);
    });
  } catch { return 0; }
}
