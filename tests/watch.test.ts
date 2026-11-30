import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { detectWatchEvents, readWatchSnapshot, type WatchEvent, type WatchSnapshot } from '../src/watch.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const hooksEntry = fileURLToPath(new URL('../src/hooks.ts', import.meta.url));
const scriptEntry = fileURLToPath(new URL('../scripts/hufu-watch.mjs', import.meta.url));
const GIT_PINS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE'];

type Run = { code: number | null; stdout: string; stderr: string };
type WakeBody = {
  event?: string;
  events?: Array<{ type?: string; id?: string; from?: string | null; to?: string; flying?: number }>;
  cards?: string[];
  ready_to_merge?: string[];
  flying?: number;
  openCards?: string[];
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rm(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }); } catch { /* temp dir */ }
}

function schema(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, title TEXT NOT NULL, decision TEXT);`);
  return db;
}

function mustSnap(dbPath: string): WatchSnapshot {
  const snap = readWatchSnapshot(dbPath);
  assert.ok(snap, 'snapshot should read');
  return snap;
}

function gitDb(): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-watch-'));
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_PINS) delete env[key];
  execFileSync('git', ['init', '-q', dir], { shell: false, windowsHide: true, stdio: 'ignore', env });
  const common = execFileSync('git', ['-C', dir, 'rev-parse', '--git-common-dir'], {
    encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env,
  }).trim();
  const dbPath = path.join(path.resolve(dir, common), 'hufu', 'hufu.sqlite');
  const db = schema(dbPath);
  db.close();
  return { dir, dbPath };
}

function childEnv(readyFile?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.HUFU_DB_PATH;
  delete env.HUFU_DISABLE_HOOKS;
  delete env.HUFU_WORKER;
  delete env.HUFU_WATCH_READY_FILE;
  for (const key of GIT_PINS) delete env[key];
  if (readyFile) env.HUFU_WATCH_READY_FILE = readyFile;
  return env;
}

function startWatch(entry: string, args: string[], env: NodeJS.ProcessEnv): { child: ChildProcess; done: Promise<Run> } {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
  const done = new Promise<Run>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}

async function waitDone(child: ChildProcess, done: Promise<Run>, ms: number): Promise<Run> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      child.kill();
      reject(new Error('watch timed out'));
    }, ms);
  });
  try {
    return await Promise.race([done, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitForReady(file: string, child: ChildProcess, ms = 10000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (child.exitCode !== null) throw new Error(`watcher exited early (${child.exitCode})`);
    if (fs.existsSync(file)) return;
    await delay(40);
  }
  throw new Error('watcher did not arm');
}

function jsonLine(stdout: string): WakeBody {
  const line = stdout.trim().split(/\r?\n/).find((item) => item.startsWith('{'));
  assert.ok(line, `missing json line in ${stdout}`);
  return JSON.parse(line) as WakeBody;
}

function eventOf(events: WatchEvent[], type: WatchEvent['type']): WatchEvent {
  const found = events.find((event) => event.type === type);
  assert.ok(found, `missing ${type}`);
  return found;
}

test('detectWatchEvents reports new_card, state_change, and all_idle from a temp sqlite db', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-watch-unit-'));
  const dbPath = path.join(dir, 'hufu.sqlite');
  const db = schema(dbPath);
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T1', 'running');
  db.close();
  const base = mustSnap(dbPath);
  assert.equal(base.flying, 1);
  assert.equal(base.openCards.size, 0);

  const next = schema(dbPath);
  next.prepare('UPDATE tickets SET state=? WHERE id=?').run('merged', 'T1');
  next.prepare('INSERT INTO cards(id, ticket_id, title, decision) VALUES (?, ?, ?, ?)').run('C1', 'T1', 'need a decision', null);
  next.close();
  const cur = mustSnap(dbPath);
  assert.equal(cur.flying, 0);
  assert.equal(cur.cards[0]?.title, 'need a decision');

  const events = detectWatchEvents(base, cur);
  assert.deepEqual(events.map((event) => event.type), ['new_card', 'state_change', 'all_idle']);
  const card = eventOf(events, 'new_card');
  assert.equal(card.type === 'new_card' ? card.id : '', 'C1');
  const change = eventOf(events, 'state_change');
  assert.ok(change.type === 'state_change');
  assert.equal(change.from, 'running');
  assert.equal(change.to, 'merged');
  const idle = eventOf(events, 'all_idle');
  assert.ok(idle.type === 'all_idle');
  assert.equal(idle.flying, 0);

  const runningDb = schema(dbPath);
  runningDb.prepare('UPDATE tickets SET state=? WHERE id=?').run('running', 'T1');
  runningDb.prepare('DELETE FROM cards').run();
  runningDb.close();
  const running = mustSnap(dbPath);
  const stoppedDb = schema(dbPath);
  stoppedDb.prepare('UPDATE tickets SET state=? WHERE id=?').run('stopped', 'T1');
  stoppedDb.prepare('INSERT INTO cards(id, ticket_id, title, decision) VALUES (?, ?, ?, ?)').run('C-done', 'T1', 'done', 'stop');
  stoppedDb.close();
  const stopped = mustSnap(dbPath);
  assert.equal(stopped.openCards.size, 0);
  assert.deepEqual(detectWatchEvents(running, stopped).map((event) => event.type), ['all_idle']);
  assert.deepEqual(detectWatchEvents(stopped, stopped), []);

  const custom = detectWatchEvents(running, stopped, { alertStates: new Set(['stopped']) });
  const customChange = eventOf(custom, 'state_change');
  assert.ok(customChange.type === 'state_change');
  assert.equal(customChange.to, 'stopped');

  const countDb = schema(dbPath);
  const insert = countDb.prepare('INSERT INTO tickets(id, state) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET state=excluded.state');
  for (const state of ['queued', 'launching', 'running', 'reviewing', 'ready_to_merge', 'merging', 'waiting_human', 'failed', 'merged', 'stopped', 'cancel_uncertain']) {
    insert.run(state, state);
  }
  countDb.close();
  assert.equal(mustSnap(dbPath).flying, 6);
  rm(dir);
});

test('readWatchSnapshot survives an exclusive WAL lock and then reads the committed row', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-watch-lock-'));
  const dbPath = path.join(dir, 'hufu.sqlite');
  const db = schema(dbPath);
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T-lock', 'running');
  db.exec('BEGIN EXCLUSIVE');
  try {
    const locked = readWatchSnapshot(dbPath);
    assert.ok(locked === null || locked.tickets.get('T-lock') === 'running');
  } finally {
    db.exec('ROLLBACK');
    db.close();
  }
  const snap = mustSnap(dbPath);
  assert.equal(snap.tickets.get('T-lock'), 'running');
  assert.equal(snap.flying, 1);
  rm(dir);
});

test('--ignore-existing skips the baseline and a later card wakes the script', { timeout: 20_000 }, async () => {
  const { dir, dbPath } = gitDb();
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T-ready', 'ready_to_merge');
  db.prepare('INSERT INTO cards(id, ticket_id, title, decision) VALUES (?, ?, ?, NULL)').run('C-old', 'T-ready', 'already open');
  db.close();
  const immediate = startWatch(scriptEntry, ['--cwd', dir, '--interval', '1000', '--timeout', '30'], childEnv());
  try {
    const now = await waitDone(immediate.child, immediate.done, 10000);
    assert.equal(now.code, 0, `${now.stderr}\n${now.stdout}`);
    assert.match(now.stdout, /\[hufu-watch\] IMMEDIATE cards=1 ready=1/);
    const body = jsonLine(now.stdout);
    assert.equal(body.event, 'existing');
    assert.deepEqual(body.cards, ['C-old']);
    assert.deepEqual(body.ready_to_merge, ['T-ready']);

    const jsonChild = startWatch(hooksEntry, ['watch', '--cwd', dir, '--json', '--interval', '1000', '--timeout', '30'], childEnv());
    try {
      const jsonRun = await waitDone(jsonChild.child, jsonChild.done, 10000);
      assert.equal(jsonRun.code, 0, `${jsonRun.stderr}\n${jsonRun.stdout}`);
      assert.doesNotMatch(jsonRun.stdout, /\[hufu-watch\]/);
      assert.equal(jsonLine(jsonRun.stdout).event, 'existing');
    } finally {
      if (jsonChild.child.exitCode === null) jsonChild.child.kill();
    }

    const readyFile = path.join(dir, 'ready');
    const held = startWatch(scriptEntry, ['--cwd', dir, '--ignore-existing', '--interval', '1000', '--timeout', '30'], childEnv(readyFile));
    try {
      await waitForReady(readyFile, held.child);
      assert.equal(held.child.exitCode, null);
      const writer = new DatabaseSync(dbPath);
      writer.prepare('INSERT INTO cards(id, ticket_id, title, decision) VALUES (?, ?, ?, NULL)').run('C-new', 'T-ready', 'new card');
      writer.close();
      const woke = await waitDone(held.child, held.done, 8000);
      assert.equal(woke.code, 0, `${woke.stderr}\n${woke.stdout}`);
      assert.doesNotMatch(woke.stdout, /IMMEDIATE/);
      assert.match(woke.stdout, /\[hufu-watch\] WAKEUP .*new_card:C-new/);
      const wake = jsonLine(woke.stdout);
      assert.equal(wake.event, 'transition');
      assert.ok(wake.events?.some((event) => event.type === 'new_card' && event.id === 'C-new'));
      assert.ok(!wake.events?.some((event) => event.type === 'new_card' && event.id === 'C-old'));
    } finally {
      if (held.child.exitCode === null) held.child.kill();
    }
  } finally {
    if (immediate.child.exitCode === null) immediate.child.kill();
    rm(dir);
  }
});

test('runWatch child exits on state_change and prints the wake summary', { timeout: 20_000 }, async () => {
  const { dir, dbPath } = gitDb();
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T-1', 'running');
  db.close();
  const readyFile = path.join(dir, 'ready');
  const { child, done } = startWatch(hooksEntry, ['watch', '--cwd', dir, '--interval', '1000', '--timeout', '30'], childEnv(readyFile));
  try {
    await waitForReady(readyFile, child);
    const started = Date.now();
    const writer = new DatabaseSync(dbPath);
    writer.prepare('UPDATE tickets SET state=? WHERE id=?').run('waiting_human', 'T-1');
    writer.close();
    const result = await waitDone(child, done, 8000);
    assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /\[hufu-watch\] WAKEUP .*state_change:T-1/);
    const body = jsonLine(result.stdout);
    assert.equal(body.event, 'transition');
    const change = body.events?.find((event) => event.type === 'state_change');
    assert.equal(change?.id, 'T-1');
    assert.equal(change?.from, 'running');
    assert.equal(change?.to, 'waiting_human');
    assert.ok(body.events?.some((event) => event.type === 'all_idle'));
    assert.ok(Date.now() - started < 5000, `wake took ${Date.now() - started}ms`);
  } finally {
    if (child.exitCode === null) child.kill();
    rm(dir);
  }
});

/** Hold a non-alert state long enough for at least one poll to adopt it as the baseline. */
async function holdQuiet(child: ChildProcess, done: Promise<Run>, dbPath: string, id: string, state: string): Promise<void> {
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET state=excluded.state').run(id, state);
  db.close();
  await delay(3500);
  if (child.exitCode !== null) {
    const result = await done;
    assert.fail(`${state} should stay quiet:\n${result.stderr}\n${result.stdout}`);
  }
}

test('quiet polls advance the baseline across failed → queued → running → failed', { timeout: 40_000 }, async () => {
  const { dir, dbPath } = gitDb();
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T-loop', 'failed');
  db.close();
  const readyFile = path.join(dir, 'ready');
  const { child, done } = startWatch(hooksEntry, ['watch', '--cwd', dir, '--interval', '1000', '--timeout', '30'], childEnv(readyFile));
  try {
    await waitForReady(readyFile, child);
    await holdQuiet(child, done, dbPath, 'T-loop', 'queued');
    await holdQuiet(child, done, dbPath, 'T-loop', 'running');
    const writer = new DatabaseSync(dbPath);
    writer.prepare('UPDATE tickets SET state=? WHERE id=?').run('failed', 'T-loop');
    writer.close();
    const result = await waitDone(child, done, 8000);
    assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
    assert.doesNotMatch(result.stdout, /TIMEOUT/);
    assert.match(result.stdout, /\[hufu-watch\] WAKEUP .*state_change:T-loop/);
    const body = jsonLine(result.stdout);
    const change = body.events?.find((event) => event.type === 'state_change');
    assert.equal(change?.id, 'T-loop');
    assert.equal(change?.from, 'running');
    assert.equal(change?.to, 'failed');
    assert.ok(body.events?.some((event) => event.type === 'all_idle'));
  } finally {
    if (child.exitCode === null) child.kill();
    rm(dir);
  }
});

test('quiet polls advance the baseline so idle → flying → stopped reports all_idle', { timeout: 40_000 }, async () => {
  const { dir, dbPath } = gitDb();
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO tickets(id, state) VALUES (?, ?)').run('T-idle', 'stopped');
  db.close();
  const readyFile = path.join(dir, 'ready');
  const { child, done } = startWatch(hooksEntry, ['watch', '--cwd', dir, '--interval', '1000', '--timeout', '30'], childEnv(readyFile));
  try {
    await waitForReady(readyFile, child);
    await holdQuiet(child, done, dbPath, 'T-idle', 'running');
    const writer = new DatabaseSync(dbPath);
    writer.prepare('UPDATE tickets SET state=? WHERE id=?').run('stopped', 'T-idle');
    writer.close();
    const result = await waitDone(child, done, 8000);
    assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
    assert.doesNotMatch(result.stdout, /TIMEOUT/);
    assert.match(result.stdout, /\[hufu-watch\] WAKEUP all_idle:/);
    const body = jsonLine(result.stdout);
    assert.deepEqual(body.events?.map((event) => event.type), ['all_idle']);
    assert.equal(body.flying, 0);
  } finally {
    if (child.exitCode === null) child.kill();
    rm(dir);
  }
});
