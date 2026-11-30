#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const arg = (k, def) => {
  const i = args.indexOf(k);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const cwd = path.resolve(arg('--cwd', process.cwd()));
const intervalMs = Math.max(1000, Number(arg('--interval', '3000')) || 3000);
const timeoutSec = Math.max(10, Number(arg('--timeout', '3600')) || 3600);
const ignoreExisting = args.includes('--ignore-existing');

const dbPath = (() => {
  if (process.env.HUFU_DB_PATH) return path.resolve(process.env.HUFU_DB_PATH);
  const g = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', shell: false, windowsHide: true }).trim();
  return path.join(path.resolve(cwd, g), 'hufu', 'hufu.sqlite');
})();

const FLYING = new Set(['queued', 'launching', 'running', 'reviewing', 'ready_to_merge', 'merging']);
const ALERT_STATES = new Set(['waiting_human', 'ready_to_merge', 'failed', 'merged']);

function snapshot() {
  if (!fs.existsSync(dbPath)) return { tickets: new Map(), openCards: new Set(), flying: 0 };
  let db;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const rows = db.prepare('SELECT id, state FROM tickets').all();
    const cards = db.prepare('SELECT id, ticket_id, title FROM cards WHERE decision IS NULL').all();
    const tickets = new Map(rows.map((r) => [String(r.id), String(r.state)]));
    const openCards = new Set(cards.map((c) => String(c.id)));
    const flying = rows.filter((r) => FLYING.has(String(r.state))).length;
    return { tickets, openCards, flying, cards };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function detectEvent(base, cur) {
  const events = [];
  for (const c of cur.openCards) {
    if (!base.openCards.has(c)) events.push({ type: 'new_card', id: c });
  }
  for (const [id, st] of cur.tickets) {
    const prev = base.tickets.get(id);
    if (st !== prev && ALERT_STATES.has(st)) events.push({ type: 'state_change', id, from: prev ?? null, to: st });
  }
  if (base.flying > 0 && cur.flying === 0) events.push({ type: 'all_idle', flying: 0 });
  return events;
}

const base = snapshot() ?? { tickets: new Map(), openCards: new Set(), flying: 0, cards: [] };
if (!ignoreExisting) {
  const existingCards = [...base.openCards];
  const ready = [...base.tickets.entries()].filter(([, s]) => s === 'ready_to_merge').map(([id]) => id);
  if (existingCards.length || ready.length) {
    console.log(`[hufu-watch] IMMEDIATE cards=${existingCards.length} ready=${ready.length}`);
    console.log(JSON.stringify({ event: 'existing', cards: existingCards, ready_to_merge: ready }));
    process.exit(0);
  }
}

const deadline = Date.now() + timeoutSec * 1000;
const timer = setInterval(() => {
  const cur = snapshot();
  if (cur) {
    const events = detectEvent(base, cur);
    if (events.length) {
      clearInterval(timer);
      console.log(`[hufu-watch] WAKEUP ${events.map((e) => `${e.type}:${e.id ?? ''}`).join(', ')}`);
      console.log(JSON.stringify({ event: 'transition', events, flying: cur.flying, openCards: [...cur.openCards] }));
      process.exit(0);
    }
  }
  if (Date.now() >= deadline) {
    clearInterval(timer);
    console.log('[hufu-watch] TIMEOUT');
    process.exit(0);
  }
}, intervalMs);
