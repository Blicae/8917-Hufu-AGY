import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as SqliteDatabaseSync } from 'node:sqlite';
import { resolveDbPath } from './store.ts';

let sqliteMod: typeof import('node:sqlite') | undefined;
function loadSqlite(): typeof import('node:sqlite') {
  return sqliteMod ?? (sqliteMod = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite'));
}

const FLYING = new Set(['queued', 'launching', 'running', 'reviewing', 'ready_to_merge', 'merging']);
const ALERT_STATES = new Set(['waiting_human', 'ready_to_merge', 'failed', 'merged']);
const OPEN_ATTEMPTS = 3;
const OPEN_TIMEOUT_MS = 200;
const GIT_PINS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE'];

export type WatchCard = { id: string; ticket_id: string; title: string };

export type WatchSnapshot = {
  tickets: Map<string, string>;
  openCards: Set<string>;
  flying: number;
  cards: WatchCard[];
};

export type WatchEvent =
  | { type: 'new_card'; id: string }
  | { type: 'state_change'; id: string; from: string | null; to: string }
  | { type: 'all_idle'; flying: number };

export type WatchDetectOpts = {
  alertStates?: ReadonlySet<string>;
};

type ExistingWake = { cards: string[]; ready: string[] };

type WatchRunOpts = {
  cwd: string;
  intervalMs: number;
  timeoutSec: number;
  ignoreExisting: boolean;
  jsonOnly: boolean;
};

function emptySnapshot(): WatchSnapshot {
  return { tickets: new Map(), openCards: new Set(), flying: 0, cards: [] };
}

function text(value: unknown): string {
  return value == null ? '' : String(value);
}

function isLockError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { errcode?: unknown; code?: unknown; message?: unknown };
  if (rec.errcode === 5 || rec.errcode === 6) return true;
  const code = typeof rec.code === 'string' ? rec.code : '';
  if (code === 'ERR_SQLITE_BUSY' || code === 'ERR_SQLITE_LOCKED') return true;
  return typeof rec.message === 'string' && /busy|locked/i.test(rec.message);
}

function arg(argv: string[], key: string, fallback: string): string {
  const i = argv.indexOf(key);
  if (i < 0) return fallback;
  const next = argv[i + 1];
  if (!next || next.startsWith('--')) return fallback;
  return next;
}

function parseArgs(argv: string[]): WatchRunOpts {
  return {
    cwd: path.resolve(arg(argv, '--cwd', process.cwd())),
    intervalMs: Math.max(1000, Number(arg(argv, '--interval', '3000')) || 3000),
    timeoutSec: Math.max(10, Number(arg(argv, '--timeout', '3600')) || 3600),
    ignoreExisting: argv.includes('--ignore-existing'),
    jsonOnly: argv.includes('--json'),
  };
}

/** `--cwd` selects the repo. Drop inherited GIT_* pins so rev-parse cannot follow the parent process. A non-git cwd uses the same user-dir database as MCP. */
function resolveWatchDb(cwd: string): string | null {
  const envDb = process.env.HUFU_DB_PATH?.trim();
  if (envDb) return path.resolve(envDb);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_PINS) delete env[key];
  try {
    const common = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
      cwd,
    }).trim();
    if (common) return path.join(path.resolve(cwd, common), 'hufu', 'hufu.sqlite');
  } catch { /* non-git, or git is unavailable */ }
  return resolveDbPath(undefined, cwd);
}

function readOpen(db: SqliteDatabaseSync): WatchSnapshot {
  const tickets = new Map<string, string>();
  let flying = 0;
  for (const row of db.prepare('SELECT id, state FROM tickets').all()) {
    const id = text(row['id']);
    const state = text(row['state']);
    if (!id) continue;
    tickets.set(id, state);
    if (FLYING.has(state)) flying += 1;
  }
  const cards: WatchCard[] = [];
  const openCards = new Set<string>();
  for (const row of db.prepare('SELECT id, ticket_id, title FROM cards WHERE decision IS NULL').all()) {
    const id = text(row['id']);
    if (!id) continue;
    openCards.add(id);
    cards.push({ id, ticket_id: text(row['ticket_id']), title: text(row['title']) });
  }
  return { tickets, openCards, flying, cards };
}

/** Read-only snapshot. A missing file is an empty board. A WAL lock returns null instead of throwing. */
export function readWatchSnapshot(dbPath: string): WatchSnapshot | null {
  if (!dbPath || !fs.existsSync(dbPath)) return emptySnapshot();
  const { DatabaseSync } = loadSqlite();
  for (let attempt = 0; attempt < OPEN_ATTEMPTS; attempt++) {
    let db: SqliteDatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: OPEN_TIMEOUT_MS });
      return readOpen(db);
    } catch (err) {
      if (!isLockError(err) || attempt === OPEN_ATTEMPTS - 1) return null;
    } finally {
      try { db?.close(); } catch { /* read-only handle */ }
    }
  }
  return null;
}

export function detectWatchEvents(base: WatchSnapshot, cur: WatchSnapshot, opts: WatchDetectOpts = {}): WatchEvent[] {
  const alert = opts.alertStates ?? ALERT_STATES;
  const events: WatchEvent[] = [];
  for (const id of cur.openCards) {
    if (!base.openCards.has(id)) events.push({ type: 'new_card', id });
  }
  for (const [id, state] of cur.tickets) {
    const prev = base.tickets.get(id);
    if (state !== prev && alert.has(state)) events.push({ type: 'state_change', id, from: prev ?? null, to: state });
  }
  if (base.flying > 0 && cur.flying === 0) events.push({ type: 'all_idle', flying: 0 });
  return events;
}

function existingWake(snap: WatchSnapshot): ExistingWake | null {
  const cards = [...snap.openCards];
  const ready: string[] = [];
  for (const [id, state] of snap.tickets) if (state === 'ready_to_merge') ready.push(id);
  if (!cards.length && !ready.length) return null;
  return { cards, ready };
}

function emit(human: string, json: unknown, jsonOnly: boolean): void {
  if (jsonOnly) console.log(JSON.stringify(json));
  else {
    console.log(human);
    console.log(JSON.stringify(json));
  }
}

function emitExisting(hit: ExistingWake, jsonOnly: boolean): void {
  emit(`【虎符 · 到态唤醒】[hufu-watch] IMMEDIATE cards=${hit.cards.length} ready=${hit.ready.length}`, {
    event: 'existing', cards: hit.cards, ready_to_merge: hit.ready,
  }, jsonOnly);
}

function emitWake(events: WatchEvent[], cur: WatchSnapshot, jsonOnly: boolean): void {
  const body = events.map((e) => (e.type === 'all_idle' ? 'all_idle:' : `${e.type}:${e.id}`)).join(', ');
  emit(`【虎符 · 到态唤醒】[hufu-watch] WAKEUP ${body}`, {
    event: 'transition', events, flying: cur.flying, openCards: [...cur.openCards],
  }, jsonOnly);
}

function emitTimeout(jsonOnly: boolean): void {
  if (jsonOnly) console.log(JSON.stringify({ event: 'timeout' }));
  else console.log('[hufu-watch] TIMEOUT');
}

function signalReady(): void {
  const file = process.env.HUFU_WATCH_READY_FILE;
  if (!file) return;
  try { fs.writeFileSync(file, 'ready\n'); } catch { /* optional supervisor handshake */ }
}

async function watchLoop(opts: WatchRunOpts): Promise<number> {
  const dbPath = resolveWatchDb(opts.cwd);
  const read = (): WatchSnapshot | null => (dbPath ? readWatchSnapshot(dbPath) : emptySnapshot());
  let base = read();
  if (base && !opts.ignoreExisting) {
    const hit = existingWake(base);
    if (hit) {
      emitExisting(hit, opts.jsonOnly);
      return 0;
    }
  }
  let armed = base !== null;
  if (armed) signalReady();
  const deadline = Date.now() + opts.timeoutSec * 1000;
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const finish = (fn: () => void): void => {
      if (timer) clearInterval(timer);
      try { fn(); } catch { /* output closed */ }
      resolve(0);
    };
    timer = setInterval(() => {
      try {
        const cur = read();
        if (cur) {
          if (!base) {
            base = cur;
            if (!opts.ignoreExisting) {
              const hit = existingWake(base);
              if (hit) {
                finish(() => emitExisting(hit, opts.jsonOnly));
                return;
              }
            }
            if (!armed) {
              armed = true;
              signalReady();
            }
          } else {
            const events = detectWatchEvents(base, cur);
            if (events.length) {
              finish(() => emitWake(events, cur, opts.jsonOnly));
              return;
            }
            // Quiet polls move the baseline so a later return to an earlier state stays visible.
            base = cur;
          }
        }
        if (Date.now() >= deadline) finish(() => emitTimeout(opts.jsonOnly));
      } catch {
        if (Date.now() >= deadline) finish(() => emitTimeout(opts.jsonOnly));
      }
    }, opts.intervalMs);
  });
}

export async function runWatch(argv: string[]): Promise<number> {
  try {
    return await watchLoop(parseArgs(argv));
  } catch {
    return 0;
  }
}
